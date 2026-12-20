// Pure Node side of the launch-time updater: feed parsing, version selection,
// verified+resumable downloads and the loopback feed server handed to
// Electron's autoUpdater. No electron import — this module is bundled by
// esbuild in test/updater.test.mjs and exercised against real local servers.
//
// The startup flow (src/native/updater.ts):
//   1. fetch RELEASES from UPDATE_FEED, parse it, pick the newest full
//      package newer than the running version (parseReleases/selectUpdate)
//   2. download that package with downloadPackage (Range resume, size+SHA1
//      verification, atomic rename of the .part file)
//   3. serve RELEASES + the package from startLocalFeed on 127.0.0.1 and let
//      Squirrel's Update.exe install from there — the local feed makes the
//      install resumable and keeps the remote feed out of the install path

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";

// --- shared types ----------------------------------------------------------

export type UpdaterPhase =
  | "checking"
  | "downloading"
  | "verifying"
  | "installing"
  | "launching"
  | "uptodate"
  | "error";

export interface UpdaterState {
  title: string;
  sub: string;
  /** 0..1 when known, null for the indeterminate shimmer */
  progress: number | null;
  phase: UpdaterPhase;
}

export const LAUNCHING_TITLE = "Launching Stoat";

export const FINAL_SUBS = {
  complete: "Update complete · opening Stoat",
  uptodate: "You're up to date · opening Stoat",
  failed: "Update failed · opening current version",
} as const;

// --- feed URL --------------------------------------------------------------

export function resolveFeedUrl(
  raw: string | undefined,
  fallback: string,
): string {
  const text = (raw ?? "").trim();
  if (!text) return fallback;
  let parsed: URL | null = null;
  try {
    parsed = new URL(text);
  } catch {
    /* unparseable — warned below */
  }
  if (
    !parsed ||
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    !parsed.hostname
  ) {
    const safe = text.replace(/([?#]).*$/, "").replace(/(\/\/)[^/?#]*@/, "$1");
    console.warn(
      `updater: --updater-feed "${safe}" is not an http(s) origin — using the default feed`,
    );
    return fallback;
  }
  return text.replace(/\/+$/, "");
}

// --- channels --------------------------------------------------------------

export type UpdateChannel = "main" | "prerelease";

export const MAIN_UPDATE_FEED =
  "https://discord.boukouro.com/stoat-assets/stoat-updates";

export function normalizeChannel(value: string): UpdateChannel {
  return value === "prerelease" ? "prerelease" : "main";
}

export function channelFeedUrl(
  channel: UpdateChannel,
  mainFeed: string,
): string {
  const trimmed = mainFeed.replace(/\/+$/, "");
  return channel === "prerelease" ? `${trimmed}/prerelease` : trimmed;
}

// --- RELEASES parsing ------------------------------------------------------

export interface ReleaseEntry {
  /** hex SHA-1 from RELEASES (uppercase by Squirrel convention) */
  sha1: string;
  /** package file name, validated: no separators, must end in .nupkg */
  filename: string;
  size: number;
  /** semver extracted from the file name; "" when the name does not carry one */
  version: string;
}

const RELEASES_LINE =
  /^([0-9A-Fa-f]{40})[ \t]+([A-Za-z0-9._-]+\.nupkg)[ \t]+(\d+)[ \t]*$/;

const VERSION_IN_FILENAME = /-(\d+(?:\.\d+){1,3})-full\.nupkg$/;

/**
 * Parse a RELEASES file into entries. Tolerates a leading BOM, CRLF or LF
 * line endings, and silently drops malformed lines. Duplicate file names
 * collapse to the last line that carries one.
 */
export function parseReleases(text: string): ReleaseEntry[] {
  const clean = text.replace(/^\uFEFF/, "");
  const byName = new Map<string, ReleaseEntry>();
  for (const line of clean.split(/\r?\n/)) {
    const match = RELEASES_LINE.exec(line);
    if (!match) continue;
    const size = Number(match[3]);
    if (!(size > 0)) continue;
    const version = VERSION_IN_FILENAME.exec(match[2]);
    byName.set(match[2], {
      sha1: match[1],
      filename: match[2],
      size,
      version: version ? version[1] : "",
    });
  }
  return [...byName.values()];
}

/**
 * GET `<feed>/RELEASES` and parse it. Aborts after `timeoutMs` (default 5000);
 * a non-OK status throws `feed returned HTTP <status>`.
 */
export async function fetchReleaseEntries(
  feedUrl: string,
  options?: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<ReleaseEntry[]> {
  const url = `${feedUrl.replace(/\/+$/, "")}/RELEASES`;
  const fetchImpl = options?.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = options?.timeoutMs ?? 5000;
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetchImpl(url, { signal: controller.signal });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`feed returned HTTP ${response.status}`);
    }
    return parseReleases(await response.text());
  } finally {
    clearTimeout(timer);
  }
}

/** Numeric comparison of the first three semver components (tags may have `v`). */
function parts(v: string): number[] {
  return String(v)
    .replace(/^v/i, "")
    .split(/[.+-]/)
    .slice(0, 3)
    .map((n) => parseInt(n, 10) || 0);
}

export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const left = parts(a);
  const right = parts(b);
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
  }
  return 0;
}

export function isNewer(latest: string, current: string): boolean {
  return compareVersions(latest, current) > 0;
}

export type PendingMarkerStatus = "none" | "applied" | "failed";

/**
 * Evaluate update-pending.json against the running version. Only a marker
 * whose target equals the running version counts as applied: an upgrade that
 * did not restart still runs the old version, and a rollback that did not
 * happen still runs the newer one — both are failed, not applied. Malformed
 * markers (missing/blank/non-string `to`) are ignored.
 */
export function pendingMarkerStatus(
  marker: unknown,
  currentVersion: string,
): PendingMarkerStatus {
  if (!marker || typeof marker !== "object") return "none";
  const raw = marker as { to?: unknown };
  const to = typeof raw.to === "string" ? raw.to.trim() : "";
  if (!to) return "none";
  return compareVersions(to, currentVersion) === 0 ? "applied" : "failed";
}

/** How fresh update-pending.json must be to mean "this launch is the relaunch". */
export const UPDATE_RELAUNCH_MAX_AGE_MS = 10 * 60 * 1000;

export interface UpdateRelaunchInfo {
  relaunchedForUpdate: boolean;
  at?: number;
  from?: string;
  to?: string;
}

/**
 * Interpret the previous launch's update-pending.json for this launch. Only a
 * marker written for the running version within the freshness window counts:
 * a leftover marker from a failed restart (to differs) or an old/clock-skewed
 * one must not make a normal launch look like an update relaunch. Covers
 * in-app restarts, the startup updater and staged rollback (marker.to equals the
 * relaunched version in all three).
 */
export function relaunchInfoFromMarker(
  marker: unknown,
  currentVersion: string,
  now = Date.now(),
): UpdateRelaunchInfo {
  if (!marker || typeof marker !== "object")
    return { relaunchedForUpdate: false };
  const raw = marker as { from?: unknown; to?: unknown; at?: unknown };
  const to = typeof raw.to === "string" ? raw.to.trim() : "";
  const from = typeof raw.from === "string" ? raw.from.trim() : "";
  const at = typeof raw.at === "number" ? raw.at : NaN;
  if (!to || compareVersions(to, currentVersion) !== 0)
    return { relaunchedForUpdate: false };
  if (!Number.isFinite(at) || at <= 0) return { relaunchedForUpdate: false };
  const age = now - at;
  if (age < 0 || age > UPDATE_RELAUNCH_MAX_AGE_MS)
    return { relaunchedForUpdate: false };
  const info: UpdateRelaunchInfo = { relaunchedForUpdate: true, at, to };
  if (from) info.from = from;
  return info;
}

/** Highest-version full package across the feed; ties keep the first seen. */
export function latestRelease(entries: ReleaseEntry[]): ReleaseEntry | null {
  let best: ReleaseEntry | null = null;
  for (const entry of entries) {
    if (!entry.version) continue;
    if (/-delta\.nupkg$/.test(entry.filename)) continue;
    if (!best || compareVersions(entry.version, best.version) > 0) {
      best = entry;
    }
  }
  return best;
}

export function releaseRelation(
  current: string,
  latest: string,
): "same" | "upgrade" | "rollback" {
  const cmp = compareVersions(latest, current);
  if (cmp > 0) return "upgrade";
  if (cmp < 0) return "rollback";
  return "same";
}

/** Newest full package strictly newer than `current`, or null when up to date. */
export function selectUpdate(
  entries: ReleaseEntry[],
  current: string,
): ReleaseEntry | null {
  let best: ReleaseEntry | null = null;
  for (const entry of entries) {
    if (!entry.version) continue;
    if (!isNewer(entry.version, current)) continue;
    if (!best || isNewer(entry.version, best.version)) best = entry;
  }
  return best;
}

// --- downloads -------------------------------------------------------------

const SAFE_FILENAME = /^[A-Za-z0-9._-]+\.nupkg$/;

export interface DownloadOptions {
  url: string;
  destDir: string;
  filename: string;
  /** byte size the RELEASES line declares */
  size: number;
  /** hex SHA-1 the RELEASES line declares */
  sha1: string;
  /** injectable fetch (tests use a local server); defaults to global fetch */
  fetchImpl?: typeof fetch;
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface DownloadResult {
  path: string;
  bytes: number;
  resumed: boolean;
  sha1: string;
}

async function existingSize(filePath: string): Promise<number> {
  try {
    const stat = await fsp.stat(filePath);
    return stat.isFile() ? stat.size : 0;
  } catch (_) {
    return 0;
  }
}

async function removeIfExists(filePath: string): Promise<void> {
  try {
    await fsp.unlink(filePath);
  } catch (_) {
    // best effort — a leftover .part is harmless, the next run overwrites it
  }
}

async function sha1File(filePath: string): Promise<string> {
  const hash = crypto.createHash("sha1");
  const handle = await fsp.open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(1024 * 256);
    for (;;) {
      const res = await handle.read(buf, 0, buf.length, null);
      if (res.bytesRead === 0) break;
      hash.update(buf.subarray(0, res.bytesRead));
    }
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

/**
 * Download one package into `destDir`, verified against the RELEASES line.
 *
 * The bytes land in `<filename>.part` next to the final file (destDir is
 * created on demand); a previous `.part` resumes with a Range request (206
 * appends, 200 restarts from zero). A `.part` that already carries at least
 * the declared size is stale — dropped and restarted from zero — and a server
 * that 416s a range gets one plain retry from zero. Size and SHA-1 are checked
 * before the `.part` is renamed into place, so a bad file never counts as
 * ready — a mismatch deletes the `.part`, a transient abort keeps it for the
 * next attempt.
 */
export async function downloadPackage(
  options: DownloadOptions,
): Promise<DownloadResult> {
  const { url, destDir, filename, size, sha1 } = options;
  if (!SAFE_FILENAME.test(filename)) {
    throw new Error(`updater: unsafe package filename "${filename}"`);
  }
  const partPath = path.join(destDir, `${filename}.part`);
  const finalPath = path.join(destDir, filename);
  const fetchImpl = options.fetchImpl ?? fetch;

  // a fresh install has no userData/update-download yet
  await fsp.mkdir(destDir, { recursive: true });

  let resumedFrom = await existingSize(partPath);
  // a .part already carrying at least the declared size is stale (a crash
  // landed after the last byte but before the rename, or a feed swapped the
  // package under us) — drop it so the download restarts from zero instead of
  // asking for a range that can never be satisfied
  if (size > 0 && resumedFrom >= size) {
    await removeIfExists(partPath);
    resumedFrom = 0;
  }
  const headers: Record<string, string> = {};
  if (resumedFrom > 0) headers.Range = `bytes=${resumedFrom}-`;

  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  if (options.timeoutMs && options.timeoutMs > 0) {
    timer = setTimeout(() => controller.abort(), options.timeoutMs);
  }
  const external = options.signal;
  const onExternalAbort = () => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener("abort", onExternalAbort, { once: true });
  }

  let response = await fetchImpl(url, { headers, signal: controller.signal });
  if (response.status === 416 && headers.Range) {
    // a server that 416s a range it should have been able to serve (a stale
    // .part larger than a rewritten package, or a feed that always 416s):
    // drop the .part and fetch the whole package once more, from zero
    await response.body?.cancel().catch(() => undefined);
    await removeIfExists(partPath);
    resumedFrom = 0;
    response = await fetchImpl(url, { signal: controller.signal });
  }
  if (response.status !== 200 && response.status !== 206) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(
      `updater: feed answered HTTP ${response.status} for ${filename}`,
    );
  }
  const appending = response.status === 206 && resumedFrom > 0;
  const handle = await fsp.open(partPath, appending ? "a" : "w");
  let written = 0;
  try {
    const contentLength = Number(response.headers.get("content-length")) || 0;
    const total = size > 0 ? size : contentLength;
    const body = response.body;
    if (body) {
      for await (const chunk of body as AsyncIterable<Uint8Array>) {
        await handle.write(chunk);
        written += chunk.byteLength;
        const done = (appending ? resumedFrom : 0) + written;
        if (total > 0) options.onProgress?.(Math.min(done, total), total);
        if (total > 0 && done > total) {
          throw new Error(
            `updater: feed sent more bytes than RELEASES declares for ${filename}`,
          );
        }
      }
    }
  } finally {
    await handle.close();
    if (timer) clearTimeout(timer);
    if (external) external.removeEventListener("abort", onExternalAbort);
  }

  const stat = await fsp.stat(partPath);
  if (stat.size !== size) {
    await removeIfExists(partPath);
    throw new Error(
      `updater: size mismatch for ${filename}: got ${stat.size}, RELEASES declares ${size}`,
    );
  }
  const digest = await sha1File(partPath);
  if (digest.toLowerCase() !== sha1.toLowerCase()) {
    await removeIfExists(partPath);
    throw new Error(
      `updater: sha1 mismatch for ${filename}: got ${digest}, RELEASES declares ${sha1}`,
    );
  }
  await fsp.rename(partPath, finalPath);
  return {
    path: finalPath,
    bytes: stat.size,
    resumed: appending,
    sha1: digest,
  };
}

// --- loopback feed server --------------------------------------------------

export interface LocalFeedOptions {
  releasesText: string;
  packagePath: string;
}

export interface LocalFeedServer {
  baseUrl: string;
  close: () => Promise<void>;
}

type RangeSpec =
  { start: number; end: number } | "invalid" | "unsatisfiable" | null;

function parseRange(header: string | undefined, length: number): RangeSpec {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match) return "invalid";
  const first = match[1] ? parseInt(match[1], 10) : null;
  const last = match[2] ? parseInt(match[2], 10) : null;
  if (first === null && last === null) return "invalid";
  if (first === null) {
    // suffix range: the last `last` bytes
    return { start: Math.max(0, length - (last ?? 0)), end: length - 1 };
  }
  if (first >= length) return "unsatisfiable";
  const end = last === null ? length - 1 : Math.min(last, length - 1);
  if (end < first) return "invalid";
  return { start: first, end };
}

function respond(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  status: number,
  contentType: string,
  length: number,
  extra?: Record<string, string>,
): void {
  res.writeHead(
    status,
    Object.assign(
      { "Content-Type": contentType, "Content-Length": length },
      extra,
    ),
  );
  if ((req.method ?? "GET").toUpperCase() === "HEAD") res.end();
}

function routeRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  releasesText: string,
  packagePath: string,
): void {
  let pathname = "/";
  try {
    pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
  } catch (_) {
    // unparseable URL — fall through to the 404 below
  }
  let name = "";
  try {
    name = decodeURIComponent(pathname.slice(1));
  } catch (_) {
    // bad percent escapes — fall through to the 404 below
  }
  const isHead = (req.method ?? "GET").toUpperCase() === "HEAD";

  if (name === "RELEASES") {
    const body = Buffer.from(releasesText, "utf8");
    respond(req, res, 200, "text/plain; charset=utf-8", body.length);
    if (!isHead) res.end(body);
    return;
  }
  if (name !== path.basename(packagePath)) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    if (!isHead) res.end("not found\n");
    return;
  }

  void (async () => {
    let length: number;
    try {
      length = (await fsp.stat(packagePath)).size;
    } catch (_) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      if (!isHead) res.end("not found\n");
      return;
    }
    const range = parseRange(req.headers.range, length);
    if (range === "invalid" || range === null) {
      respond(req, res, 200, "application/octet-stream", length);
      if (isHead) return;
      const stream = fs.createReadStream(packagePath);
      stream.on("error", () => res.destroy());
      res.on("close", () => stream.destroy());
      stream.pipe(res);
      return;
    }
    if (range === "unsatisfiable") {
      respond(req, res, 416, "application/octet-stream", 0, {
        "Content-Range": `bytes */${length}`,
      });
      if (!isHead) res.end();
      return;
    }
    const sliceLength = range.end - range.start + 1;
    respond(req, res, 206, "application/octet-stream", sliceLength, {
      "Content-Range": `bytes ${range.start}-${range.end}/${length}`,
    });
    if (isHead) return;
    const stream = fs.createReadStream(packagePath, {
      start: range.start,
      end: range.end,
    });
    stream.on("error", () => res.destroy());
    res.on("close", () => stream.destroy());
    stream.pipe(res);
  })();
}

/**
 * Serve RELEASES + one package on 127.0.0.1 (ephemeral port) with HEAD and
 * byte-Range support, so Squirrel's Update.exe can install — and resume —
 * from the loopback feed. `close()` destroys lingering keep-alive sockets and
 * resolves when the server is fully closed.
 */
export async function startLocalFeed(
  options: LocalFeedOptions,
): Promise<LocalFeedServer> {
  const sockets = new Set<net.Socket>();
  const server = http.createServer((req, res) => {
    routeRequest(req, res, options.releasesText, options.packagePath);
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("error", onError);
      reject(err);
    };
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        for (const socket of sockets) socket.destroy();
        sockets.clear();
        if (!server.listening) {
          resolve();
          return;
        }
        server.close((err?: Error) => (err ? reject(err) : resolve()));
      }),
  };
}
