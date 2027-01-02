// Pure Node side of the Linux AppImage updater. No electron import — this
// module is bundled by esbuild in test/linux-updater.test.mjs and exercised
// against real local files and servers, exactly like updaterCore.ts.
//
// The AppImage is the whole install: `process.env.APPIMAGE` is the path the
// desktop launcher (and every `exec` of the binary) starts, so an update is a
// file swap under that path — no Squirrel, no Update.exe:
//   1. fetch the feed json (`latest.json`) for the channel, compare its
//      `version` against the running version (releaseRelation)
//   2. downloadAppImage the declared file next to the json, verified against
//      the declared size and sha256 (Range resume, like downloadPackage)
//   3. installAppImage swaps it over the running AppImage: the new file lands
//      as `<name>.new`, the old one moves aside as `<name>.prev`, then the
//      marker (`update-pending.json` in userData) says "the next launch is the
//      new build". The next launch confirms it (confirmInstalledUpdate) or
//      rolls the `.prev` back (rollbackInstalledUpdate).
//
// Feed layout (same base as the Windows Squirrel feed, one level down):
//   main:        <base>/linux/latest.json
//   prerelease:  <base>/linux/prerelease/latest.json
//   json:        { version, file, size, sha256 } — `file` is the AppImage,
//   served next to the json (same directory as the json itself).

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

export interface LinuxFeed {
  version: string;
  /** AppImage file name, validated: no separators, ends in .AppImage */
  file: string;
  /** byte size the feed declares */
  size: number;
  /** hex SHA-256 the feed declares (lowercase) */
  sha256: string;
}

// --- feed URLs --------------------------------------------------------------

/**
 * The feed json for a channel under the base feed (the same base as the
 * Windows RELEASES feed): `<base>/linux/latest.json`, or
 * `<base>/linux/prerelease/latest.json`. Trailing slashes on the base are
 * trimmed; `channel` is already normalized by the caller.
 */
export function linuxFeedJsonUrl(
  baseFeed: string,
  channel: "main" | "prerelease",
): string {
  const trimmed = baseFeed.replace(/\/+$/, "");
  return channel === "prerelease"
    ? `${trimmed}/linux/prerelease/latest.json`
    : `${trimmed}/linux/latest.json`;
}

/**
 * The AppImage URL for a feed json URL: the AppImage is served next to the
 * json, so the json's directory is the AppImage's directory.
 */
export function linuxDownloadUrl(jsonUrl: string, filename: string): string {
  const dir = jsonUrl.replace(/\/+$/, "").replace(/\/[^/]+$/, "");
  return `${dir}/${filename}`;
}

// --- feed parsing -----------------------------------------------------------

const SAFE_APPIMAGE = /^[A-Za-z0-9._-]+\.AppImage$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Parse and validate the feed json. Tolerates a leading BOM. Throws a
 * descriptive error for a missing/blank version, a bad file name, a non-positive
 * size, or a non-64-hex sha256.
 */
export function parseLinuxFeed(text: string): LinuxFeed {
  let data: unknown;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (e) {
    throw new Error(`linux feed: invalid JSON — ${String(e).slice(0, 80)}`);
  }
  if (!data || typeof data !== "object") {
    throw new Error("linux feed: not an object");
  }
  const raw = data as {
    version?: unknown;
    file?: unknown;
    size?: unknown;
    sha256?: unknown;
  };
  const version = typeof raw.version === "string" ? raw.version.trim() : "";
  if (!version) throw new Error("linux feed: missing version");
  const file = typeof raw.file === "string" ? raw.file.trim() : "";
  if (!SAFE_APPIMAGE.test(file)) {
    throw new Error(`linux feed: unsafe file name "${file.slice(0, 80)}"`);
  }
  const size = typeof raw.size === "number" ? raw.size : NaN;
  if (!(Number.isInteger(size) && size > 0)) {
    throw new Error(`linux feed: bad size ${String(raw.size)}`);
  }
  const sha256 = typeof raw.sha256 === "string" ? raw.sha256.trim() : "";
  if (!SHA256_HEX.test(sha256)) {
    throw new Error(`linux feed: bad sha256 "${sha256.slice(0, 80)}"`);
  }
  return { version, file, size, sha256: sha256.toLowerCase() };
}

/**
 * GET the feed json and parse it. Aborts after `timeoutMs` (default 5000); a
 * non-OK status throws `linux feed returned HTTP <status>`.
 */
export async function fetchLinuxFeed(
  url: string,
  options?: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<LinuxFeed> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = options?.timeoutMs ?? 5000;
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetchImpl(url, { signal: controller.signal });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`linux feed returned HTTP ${response.status}`);
    }
    return parseLinuxFeed(await response.text());
  } finally {
    clearTimeout(timer);
  }
}

// --- hashing ----------------------------------------------------------------

async function sha256File(filePath: string): Promise<string> {
  const hash = crypto.createHash("sha256");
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

// --- downloads --------------------------------------------------------------

export interface AppImageDownloadOptions {
  url: string;
  destDir: string;
  filename: string;
  /** byte size the feed declares */
  size: number;
  /** hex SHA-256 the feed declares */
  sha256: string;
  /** injectable fetch (tests use a local server); defaults to global fetch */
  fetchImpl?: typeof fetch;
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface AppImageDownloadResult {
  path: string;
  bytes: number;
  resumed: boolean;
  sha256: string;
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

/**
 * Download one AppImage into `destDir`, verified against the feed json.
 *
 * The bytes land in `<filename>.part` next to the final file (destDir is
 * created on demand); a previous `.part` resumes with a Range request (206
 * appends, 200 restarts from zero). A `.part` that already carries at least
 * the declared size is stale — dropped and restarted from zero — and a server
 * that 416s a range gets one plain retry from zero. Size and SHA-256 are
 * checked before the `.part` is renamed into place, so a bad file never counts
 * as ready — a mismatch deletes the `.part`, a transient abort keeps it for
 * the next attempt. The final file is made executable (0755) so the swapped-in
 * AppImage runs directly.
 */
export async function downloadAppImage(
  options: AppImageDownloadOptions,
): Promise<AppImageDownloadResult> {
  const { url, destDir, filename, size, sha256 } = options;
  if (!SAFE_APPIMAGE.test(filename)) {
    throw new Error(`linux updater: unsafe AppImage filename "${filename}"`);
  }
  const partPath = path.join(destDir, `${filename}.part`);
  const finalPath = path.join(destDir, filename);
  const fetchImpl = options.fetchImpl ?? fetch;

  // a fresh install has no userData/update-download yet
  await fsp.mkdir(destDir, { recursive: true });

  let resumedFrom = await existingSize(partPath);
  if (size > 0 && resumedFrom >= size) {
    await removeIfExists(partPath);
    resumedFrom = 0;
  }
  const headers: Record<string, string> = {};
  if (resumedFrom > 0) headers.Range = `bytes=${resumedFrom}-`;

  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  if (options.timeoutMs && options.timeoutMs > 0) {
    timer = setTimeout(
      () =>
        controller.abort(
          new Error(
            `linux updater: download timed out after ${options.timeoutMs}ms`,
          ),
        ),
      options.timeoutMs,
    );
  }
  const external = options.signal;
  const onExternalAbort = () => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener("abort", onExternalAbort, { once: true });
  }

  try {
    let response = await fetchImpl(url, {
      headers,
      signal: controller.signal,
    });
    if (response.status === 416 && headers.Range) {
      await response.body?.cancel().catch(() => undefined);
      await removeIfExists(partPath);
      resumedFrom = 0;
      response = await fetchImpl(url, { signal: controller.signal });
    }
    if (response.status !== 200 && response.status !== 206) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(
        `linux updater: feed answered HTTP ${response.status} for ${filename}`,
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
              `linux updater: feed sent more bytes than the feed declares for ${filename}`,
            );
          }
        }
      }
    } finally {
      await handle.close();
    }

    const stat = await fsp.stat(partPath);
    if (stat.size !== size) {
      await removeIfExists(partPath);
      throw new Error(
        `linux updater: size mismatch for ${filename}: got ${stat.size}, feed declares ${size}`,
      );
    }
    const digest = await sha256File(partPath);
    if (digest !== sha256) {
      await removeIfExists(partPath);
      throw new Error(
        `linux updater: sha256 mismatch for ${filename}: got ${digest}, feed declares ${sha256}`,
      );
    }
    await fsp.rename(partPath, finalPath);
    await fsp.chmod(finalPath, 0o755);
    return {
      path: finalPath,
      bytes: stat.size,
      resumed: appending,
      sha256: digest,
    };
  } finally {
    if (timer) clearTimeout(timer);
    if (external) external.removeEventListener("abort", onExternalAbort);
  }
}

// --- install / rollback -----------------------------------------------------

/** Marker path shared with update.ts (userData/update-pending.json). */
export function pendingMarkerPath(userDataDir: string): string {
  return path.join(userDataDir, "update-pending.json");
}

export interface PendingMarker {
  from: string;
  to: string;
  at: number;
}

/** Read update-pending.json; null when absent or malformed. */
export function readPendingMarker(userDataDir: string): PendingMarker | null {
  try {
    const raw = JSON.parse(
      fs.readFileSync(pendingMarkerPath(userDataDir), "utf8"),
    ) as PendingMarker;
    return raw && typeof raw.to === "string" && raw.to.trim() ? raw : null;
  } catch (_) {
    return null;
  }
}

export interface InstallResult {
  prevPath: string;
  appimagePath: string;
}

/**
 * Swap the downloaded AppImage over the running one, then record the pending
 * marker. `downloadedPath` is the verified file from downloadAppImage; it is
 * copied into `<name>.new` in the AppImage's own directory (the directory may
 * be read-only at the rename target even when the copy source is elsewhere —
 * a copy keeps the rename atomic on the same filesystem). The old AppImage is
 * kept as `<name>.prev` so the next launch can roll back.
 */
export async function installAppImage(options: {
  appimagePath: string;
  downloadedPath: string;
  userDataDir: string;
  from: string;
  to: string;
}): Promise<InstallResult> {
  const { appimagePath, downloadedPath, userDataDir, from, to } = options;
  const dir = path.dirname(appimagePath);
  const name = path.basename(appimagePath);
  const prevPath = path.join(dir, `${name}.prev`);
  const newPath = path.join(dir, `${name}.new`);

  await removeIfExists(prevPath);
  await fsp.copyFile(downloadedPath, newPath);
  await fsp.chmod(newPath, 0o755);
  await fsp.rename(appimagePath, prevPath);
  try {
    await fsp.rename(newPath, appimagePath);
  } catch (e) {
    // the swap failed: put the old build back so the path still works
    await fsp.rename(prevPath, appimagePath).catch(() => undefined);
    throw e;
  }
  await fsp.chmod(appimagePath, 0o755);

  // best effort: the outcome report is lost if userData is not writable
  try {
    await fsp.mkdir(userDataDir, { recursive: true });
    await fsp.writeFile(
      pendingMarkerPath(userDataDir),
      JSON.stringify({ from, to, at: Date.now() }),
    );
  } catch (e) {
    console.warn(
      "linux updater: cannot write the pending marker —",
      String(e).slice(0, 120),
    );
  }
  return { prevPath, appimagePath };
}

export interface RollbackResult {
  ok: boolean;
  error?: string;
}

/**
 * Restore the previous AppImage after an unconfirmed update relaunch. If
 * `<name>.prev` exists it replaces the (sick) new build and the marker is
 * cleared; otherwise only the marker is cleared and `ok: false` is returned.
 * Bounded one-shot: the marker is cleared either way, so the next start is clean.
 */
export async function rollbackInstalledUpdate(options: {
  appimagePath: string;
  userDataDir: string;
}): Promise<RollbackResult> {
  const { appimagePath, userDataDir } = options;
  const dir = path.dirname(appimagePath);
  const name = path.basename(appimagePath);
  const prevPath = path.join(dir, `${name}.prev`);
  let restored = false;
  try {
    const stat = await fsp.stat(prevPath);
    if (stat.isFile()) {
      await fsp.rename(prevPath, appimagePath);
      await fsp.chmod(appimagePath, 0o755);
      restored = true;
    }
  } catch (_) {
    // no .prev — fall through to the marker-only clear below
  }
  await removeIfExists(pendingMarkerPath(userDataDir));
  return restored
    ? { ok: true }
    : { ok: false, error: "no previous AppImage next to the running one" };
}

/**
 * Confirm a healthy update relaunch: drop the `.prev`, a stale `.new` (a swap
 * that died mid-rename can leave one next to the running build) and the marker.
 */
export async function confirmInstalledUpdate(options: {
  appimagePath: string;
  userDataDir: string;
}): Promise<void> {
  const { appimagePath, userDataDir } = options;
  const dir = path.dirname(appimagePath);
  const name = path.basename(appimagePath);
  const prevPath = path.join(dir, `${name}.prev`);
  const newPath = path.join(dir, `${name}.new`);
  await removeIfExists(prevPath);
  await removeIfExists(newPath);
  await removeIfExists(pendingMarkerPath(userDataDir));
}
