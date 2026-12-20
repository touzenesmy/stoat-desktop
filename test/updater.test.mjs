// The launch-time updater's pure half (src/native/updaterCore.ts) and the
// window markup (src/updater.html), against the real shapes it will see:
// Squirrel RELEASES files, Range-capable local servers and the loopback feed
// handed to Electron's autoUpdater. No Electron here — the module is bundled
// by esbuild and exercised against real local servers.

import { build } from "esbuild";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const { outputFiles } = await build({
  entryPoints: ["src/native/updaterCore.ts"],
  bundle: true,
  format: "esm",
  write: false,
  platform: "node",
  target: "node20",
});
const {
  channelFeedUrl,
  compareVersions,
  downloadPackage,
  fetchReleaseEntries,
  isNewer,
  latestRelease,
  MAIN_UPDATE_FEED,
  normalizeChannel,
  parseReleases,
  pendingMarkerStatus,
  releaseRelation,
  relaunchInfoFromMarker,
  resolveFeedUrl,
  selectUpdate,
  startLocalFeed,
  UPDATE_RELAUNCH_MAX_AGE_MS,
} = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].text).toString("base64")
);

let checks = 0;
const is = (label, actual, expected) => {
  assert.deepEqual(actual, expected, label);
  checks += 1;
};
const rejects = async (label, promise, re) => {
  await assert.rejects(promise, re);
  checks += 1;
};

const sha1 = (buf) => crypto.createHash("sha1").update(buf).digest("hex");
const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "updater-test-"));

// --- feed URL ---------------------------------------------------------------

const feedDefault = "https://feed.example/stoat-updates";
const warns = [];
const realWarn = console.warn;
console.warn = (...args) => warns.push(args.join(" "));

is("no switch falls back", resolveFeedUrl(undefined, feedDefault), feedDefault);
is("empty switch falls back", resolveFeedUrl("", feedDefault), feedDefault);
is(
  "whitespace switch falls back",
  resolveFeedUrl("   ", feedDefault),
  feedDefault,
);
is("empty values warn nothing", warns.length, 0);
is(
  "https override kept as-is",
  resolveFeedUrl("https://feed.example/stoat-updates", feedDefault),
  "https://feed.example/stoat-updates",
);
is(
  "trailing slash trimmed",
  resolveFeedUrl("https://feed.example/stoat-updates/", feedDefault),
  feedDefault,
);
is(
  "trailing slashes trimmed",
  resolveFeedUrl("https://feed.example/stoat-updates///", feedDefault),
  feedDefault,
);
is(
  "http with port accepted",
  resolveFeedUrl("http://127.0.0.1:8080/feed", feedDefault),
  "http://127.0.0.1:8080/feed",
);
is(
  "query kept on accepted url",
  resolveFeedUrl("https://feed.example/?token=1", feedDefault),
  "https://feed.example/?token=1",
);
is(
  "port 443 kept from raw text",
  resolveFeedUrl("https://feed.example:443/stoat-updates/", feedDefault),
  "https://feed.example:443/stoat-updates",
);
is(
  "file scheme falls back",
  resolveFeedUrl("file:///srv/feed", feedDefault),
  feedDefault,
);
is(
  "javascript scheme falls back",
  resolveFeedUrl("javascript:alert(1)", feedDefault),
  feedDefault,
);
is(
  "ftp scheme falls back",
  resolveFeedUrl("ftp://feed.example/x", feedDefault),
  feedDefault,
);
is(
  "garbage falls back",
  resolveFeedUrl("garbage?token=secret", feedDefault),
  feedDefault,
);
is(
  "unparseable creds fall back",
  resolveFeedUrl("http://user:pass@", feedDefault),
  feedDefault,
);
is("five bad values warn", warns.length, 5);
is(
  "warn shows the raw value",
  warns[0],
  'updater: --updater-feed "file:///srv/feed" is not an http(s) origin — using the default feed',
);
is(
  "warn strips query",
  warns[3],
  'updater: --updater-feed "garbage" is not an http(s) origin — using the default feed',
);
is(
  "warn strips credentials",
  warns[4],
  'updater: --updater-feed "http://" is not an http(s) origin — using the default feed',
);
console.warn = realWarn;

// --- RELEASES parsing ---------------------------------------------------------

const ONE = "A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4E5F6A1B2";
const ONE_UPPER = "B1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4E5F6A1B2";
const bodyBytes = Buffer.from("nupkg bytes 0123456789", "utf8");
const goodSha = sha1(bodyBytes);

is(
  "a plain line parses",
  parseReleases(`${ONE} stoat-desktop-1.6.77-full.nupkg 1000\n`).length,
  1,
);
is(
  "the entry keeps every field",
  parseReleases(`${ONE} stoat-desktop-1.6.77-full.nupkg 1000\n`),
  [
    {
      sha1: ONE,
      filename: "stoat-desktop-1.6.77-full.nupkg",
      size: 1000,
      version: "1.6.77",
    },
  ],
);
is(
  "a BOM is tolerated",
  parseReleases(`\uFEFF${ONE} stoat-desktop-1.6.77-full.nupkg 1000\n`).length,
  1,
);
is(
  "CRLF line endings parse",
  parseReleases(
    `${ONE} stoat-desktop-1.6.77-full.nupkg 1000\r\n${ONE} stoat-desktop-1.6.78-full.nupkg 2000\r\n`,
  ).map((e) => e.version),
  ["1.6.77", "1.6.78"],
);
is(
  "a malformed line is dropped, not fatal",
  parseReleases(
    `${ONE} stoat-desktop-1.6.77-full.nupkg 1000\nbroken line here\n${ONE} stoat-desktop-1.6.78-full.nupkg 2000\n`,
  ).length,
  2,
);
is(
  "a zero-byte line is dropped",
  parseReleases(`${ONE} stoat-desktop-1.6.77-full.nupkg 0\n`).length,
  0,
);
is(
  "duplicate file names collapse to the last line",
  parseReleases(
    `${ONE} stoat-desktop-1.6.77-full.nupkg 1000\n${ONE_UPPER} stoat-desktop-1.6.77-full.nupkg 2000\n`,
  ).map((e) => e.sha1),
  [ONE_UPPER],
);
is(
  "a traversal filename is rejected by the line regex",
  parseReleases(`${ONE} ..%2f..%2fstoat-desktop-1.6.77-full.nupkg 1000\n`)
    .length,
  0,
);
is(
  "a name with no version keeps version ''",
  parseReleases(`${ONE} stoat-desktop-full.nupkg 1000\n`)[0].version,
  "",
);
is(
  "a four-component version parses",
  parseReleases(`${ONE} stoat-desktop-1.6.77.1-full.nupkg 1000\n`)[0].version,
  "1.6.77.1",
);

// --- selection ---------------------------------------------------------------

is("1.6.78 beats 1.6.77", isNewer("1.6.78", "1.6.77"), true);
is("1.6.77 does not beat 1.6.77", isNewer("1.6.77", "1.6.77"), false);
is("1.6.70 loses to 1.6.77", isNewer("1.6.70", "1.6.77"), false);
is("a v prefix is ignored", isNewer("v1.6.78", "1.6.77"), true);
is("the first differing part wins", isNewer("1.7.0", "1.6.99"), true);
is("a prerelease tail is ignored", isNewer("1.6.78-beta.1", "1.6.77"), true);

const entries = parseReleases(
  `${ONE} stoat-desktop-1.6.76-full.nupkg 1000\n${ONE} stoat-desktop-1.6.78-full.nupkg 2000\n${ONE} stoat-desktop-1.6.79-full.nupkg 3000\n`,
);
is(
  "the newest newer entry is chosen",
  selectUpdate(entries, "1.6.77")?.version,
  "1.6.79",
);
is("an up-to-date feed selects nothing", selectUpdate(entries, "1.6.79"), null);
is(
  "a feed older than current selects nothing",
  selectUpdate(entries, "1.6.80"),
  null,
);
is(
  "entries without versions are skipped",
  selectUpdate(
    parseReleases(`${ONE} stoat-desktop-full.nupkg 1000\n`),
    "1.6.77",
  ),
  null,
);

// --- channels ------------------------------------------------------------------

is(
  "the main feed is the shared one",
  MAIN_UPDATE_FEED,
  "https://discord.boukouro.com/stoat-assets/stoat-updates",
);
is(
  "the main channel keeps the feed as-is",
  channelFeedUrl("main", feedDefault),
  feedDefault,
);
is(
  "the main channel trims trailing slashes",
  channelFeedUrl("main", `${feedDefault}///`),
  feedDefault,
);
is(
  "the prerelease channel nests one level down",
  channelFeedUrl("prerelease", feedDefault),
  `${feedDefault}/prerelease`,
);
is(
  "the prerelease channel trims the base first",
  channelFeedUrl("prerelease", `${feedDefault}///`),
  `${feedDefault}/prerelease`,
);

is(
  "normalizeChannel passes prerelease",
  normalizeChannel("prerelease"),
  "prerelease",
);
is("normalizeChannel keeps main", normalizeChannel("main"), "main");
is("normalizeChannel falls back to main", normalizeChannel("beta"), "main");
is(
  "normalizeChannel is case sensitive",
  normalizeChannel("Prerelease"),
  "main",
);
is("normalizeChannel falls back on empty", normalizeChannel(""), "main");

// --- relations -----------------------------------------------------------------

is(
  "compareVersions sees 1.6.78 above 1.6.77",
  compareVersions("1.6.78", "1.6.77"),
  1,
);
is(
  "compareVersions sees 1.6.78 below 1.6.79",
  compareVersions("1.6.78", "1.6.79"),
  -1,
);
is("compareVersions sees a tie", compareVersions("1.6.78", "1.6.78"), 0);

is(
  "releaseRelation reports an upgrade",
  releaseRelation("1.6.77", "1.6.78"),
  "upgrade",
);
is(
  "releaseRelation reports a tie",
  releaseRelation("1.6.77", "1.6.77"),
  "same",
);
is(
  "releaseRelation reports a rollback",
  releaseRelation("1.6.79", "1.6.78"),
  "rollback",
);

// --- update relaunch marker interpretation ------------------------------------

const relaunchNow = 1_800_000_000_000;
is(
  "no marker is not an update relaunch",
  relaunchInfoFromMarker(null, "1.7.10", relaunchNow),
  { relaunchedForUpdate: false },
);
is(
  "a fresh marker matching the running version is an update relaunch",
  relaunchInfoFromMarker(
    { from: "1.7.9", to: "1.7.10", at: relaunchNow - 5000 },
    "1.7.10",
    relaunchNow,
  ),
  {
    relaunchedForUpdate: true,
    at: relaunchNow - 5000,
    from: "1.7.9",
    to: "1.7.10",
  },
);
is(
  "a fresh marker cannot claim a different running version",
  relaunchInfoFromMarker(
    { from: "1.7.9", to: "1.7.11", at: relaunchNow - 5000 },
    "1.7.10",
    relaunchNow,
  ),
  { relaunchedForUpdate: false },
);
is(
  "a stale update marker is ignored",
  relaunchInfoFromMarker(
    {
      from: "1.7.9",
      to: "1.7.10",
      at: relaunchNow - UPDATE_RELAUNCH_MAX_AGE_MS - 1,
    },
    "1.7.10",
    relaunchNow,
  ),
  { relaunchedForUpdate: false },
);
is(
  "the freshness boundary is inclusive",
  relaunchInfoFromMarker(
    {
      from: "1.7.9",
      to: "1.7.10",
      at: relaunchNow - UPDATE_RELAUNCH_MAX_AGE_MS,
    },
    "1.7.10",
    relaunchNow,
  ).relaunchedForUpdate,
  true,
);
is(
  "a future timestamp is ignored",
  relaunchInfoFromMarker(
    { from: "1.7.9", to: "1.7.10", at: relaunchNow + 1 },
    "1.7.10",
    relaunchNow,
  ),
  { relaunchedForUpdate: false },
);
is(
  "a rollback relaunch matches its lower running version",
  relaunchInfoFromMarker(
    { from: "1.7.10", to: "1.7.4", at: relaunchNow - 1000 },
    "1.7.4",
    relaunchNow,
  ),
  {
    relaunchedForUpdate: true,
    at: relaunchNow - 1000,
    from: "1.7.10",
    to: "1.7.4",
  },
);
is(
  "a malformed marker without at is ignored",
  relaunchInfoFromMarker(
    { from: "1.7.9", to: "1.7.10", at: "now" },
    "1.7.10",
    relaunchNow,
  ),
  { relaunchedForUpdate: false },
);
is(
  "the first marker from version bump is parsed",
  relaunchInfoFromMarker(
    { from: "1.6.77", to: "1.7.10", at: relaunchNow - 250 },
    "1.7.10",
    relaunchNow,
  ),
  {
    relaunchedForUpdate: true,
    at: relaunchNow - 250,
    from: "1.6.77",
    to: "1.7.10",
  },
);

// --- pending marker direction/equality ---------------------------------------

is(
  "no marker is not a pending attempt",
  pendingMarkerStatus(null, "1.7.5"),
  "none",
);
is(
  "a marker without a string target is ignored",
  pendingMarkerStatus({ from: "1.7.5", to: "" }, "1.7.5"),
  "none",
);
is(
  "a non-string target is ignored",
  pendingMarkerStatus({ from: "1.7.5", to: 174 }, "1.7.4"),
  "none",
);
is(
  "running the marker target marks an applied upgrade",
  pendingMarkerStatus({ from: "1.7.6", to: "1.7.7" }, "1.7.7"),
  "applied",
);
is(
  "running a newer version with a rollback marker marks it applied",
  pendingMarkerStatus({ from: "1.7.5", to: "1.7.4" }, "1.7.4"),
  "applied",
);
is(
  "running the old version marks a failed upgrade",
  pendingMarkerStatus({ from: "1.7.6", to: "1.7.7" }, "1.7.6"),
  "failed",
);
is(
  "running the newer version marks a failed rollback",
  pendingMarkerStatus({ from: "1.7.5", to: "1.7.4" }, "1.7.5"),
  "failed",
);
is(
  "a v-prefixed marker target matches the bare running version",
  pendingMarkerStatus({ from: "1.7.5", to: "v1.7.4" }, "1.7.4"),
  "applied",
);

is(
  "latestRelease picks the highest full package",
  latestRelease(entries)?.version,
  "1.6.79",
);
is("latestRelease of an empty feed is null", latestRelease([]), null);
is(
  "latestRelease skips entries without a version",
  latestRelease(parseReleases(`${ONE} stoat-desktop-full.nupkg 1000\n`)),
  null,
);
is(
  "latestRelease skips delta packages even with a version",
  latestRelease([
    {
      sha1: ONE,
      filename: "stoat-desktop-1.6.79-delta.nupkg",
      size: 10,
      version: "1.6.79",
    },
    {
      sha1: ONE,
      filename: "stoat-desktop-1.6.78-full.nupkg",
      size: 10,
      version: "1.6.78",
    },
  ])?.version,
  "1.6.78",
);
is(
  "latestRelease ties keep the first seen",
  latestRelease([
    {
      sha1: ONE,
      filename: "stoat-desktop-1.6.79-full.nupkg",
      size: 10,
      version: "1.6.79",
    },
    {
      sha1: ONE_UPPER,
      filename: "stoat-desktop-1.6.79-full.nupkg",
      size: 10,
      version: "1.6.79",
    },
  ])?.sha1,
  ONE,
);

// --- feed fetching -------------------------------------------------------------

let feedApiStatus = 200;
const feedApiBody = `${ONE} stoat-desktop-1.6.77-full.nupkg 1000\n${ONE} stoat-desktop-1.6.78-full.nupkg 2000\n`;
const apiServer = await new Promise((resolve, reject) => {
  const s = http.createServer((req, res) => {
    if (req.url === "/stall/RELEASES") {
      setTimeout(() => {
        res.writeHead(200, { "Content-Length": 0 });
        res.end("");
      }, 400);
      return;
    }
    if (req.url !== "/RELEASES") {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(feedApiStatus, {
      "Content-Length": Buffer.byteLength(feedApiBody),
    });
    res.end(feedApiBody);
  });
  s.listen(0, "127.0.0.1", () => resolve(s));
  s.on("error", reject);
});
const apiBase = `http://127.0.0.1:${apiServer.address().port}`;

const fetched = await fetchReleaseEntries(apiBase);
is(
  "the feed fetch parses the body",
  fetched.map((e) => e.version),
  ["1.6.77", "1.6.78"],
);
is("the feed fetch keeps the sha1", fetched[0].sha1, ONE);

feedApiStatus = 404;
await rejects(
  "a 404 feed throws",
  fetchReleaseEntries(apiBase),
  /feed returned HTTP 404/,
);
feedApiStatus = 200;

await rejects(
  "a stalled feed aborts on timeout",
  fetchReleaseEntries(`${apiBase}/stall`, { timeoutMs: 50 }),
  (err) => err?.name === "AbortError",
);

await apiServer.close();

// --- downloads ----------------------------------------------------------------

const feed = await new Promise((resolve, reject) => {
  const s = http.createServer((req, res) => {
    const body = Buffer.from("nupkg bytes 0123456789", "utf8");
    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d+)-$/.exec(range);
      if (match) {
        const start = Number(match[1]);
        if (start >= body.length) {
          res.writeHead(416, { "Content-Range": `bytes */${body.length}` });
          res.end();
          return;
        }
        res.writeHead(206, {
          "Content-Range": `bytes ${start}-${body.length - 1}/${body.length}`,
          "Content-Length": body.length - start,
        });
        res.end(body.subarray(start));
        return;
      }
    }
    res.writeHead(200, { "Content-Length": body.length });
    res.end(body);
  });
  s.listen(0, "127.0.0.1", () => resolve(s));
  s.on("error", reject);
});
const feedPort = feed.address().port;
const feedUrl = `http://127.0.0.1:${feedPort}/stoat-desktop-1.6.78-full.nupkg`;

const destDir = path.join(tmpRoot, "dest");
await fsp.mkdir(destDir, { recursive: true });

const result = await downloadPackage({
  url: feedUrl,
  destDir,
  filename: "stoat-desktop-1.6.78-full.nupkg",
  size: bodyBytes.length,
  sha1: goodSha,
});
is("bytes on disk match", result.bytes, bodyBytes.length);
is(
  "the file lands next to the .part",
  result.path,
  path.join(destDir, "stoat-desktop-1.6.78-full.nupkg"),
);
is("a fresh download does not resume", result.resumed, false);
is("the sha1 matches the RELEASES line", result.sha1, goodSha);
is(
  "the final file is in place",
  fs.readFileSync(result.path).equals(bodyBytes),
  true,
);
is(
  "no .part survives a good download",
  fs.existsSync(path.join(destDir, "stoat-desktop-1.6.78-full.nupkg.part")),
  false,
);

// a fresh install has no userData/update-download: the directory is created on
// demand, however deep
const deepDir = path.join(tmpRoot, "nested", "deep");
const deepResult = await downloadPackage({
  url: feedUrl,
  destDir: deepDir,
  filename: "stoat-desktop-1.6.78-full.nupkg",
  size: bodyBytes.length,
  sha1: goodSha,
});
is("the deep destination is created", path.dirname(deepResult.path), deepDir);
is(
  "the deep destination has the bytes",
  fs.readFileSync(deepResult.path).equals(bodyBytes),
  true,
);

// progress: fresh download reports every chunk up to the declared total
const progressDir = path.join(tmpRoot, "progress");
await fsp.mkdir(progressDir, { recursive: true });
const seen = [];
await downloadPackage({
  url: feedUrl,
  destDir: progressDir,
  filename: "stoat-desktop-1.6.78-full.nupkg",
  size: bodyBytes.length,
  sha1: goodSha,
  onProgress: (done, total) => seen.push([done, total]),
});
is("progress ends at the declared total", seen[seen.length - 1], [
  bodyBytes.length,
  bodyBytes.length,
]);
is(
  "progress never exceeds the total",
  seen.every(([done, total]) => done <= total),
  true,
);

// resume: a half-written .part continues from where it stopped
const resumeDir = path.join(tmpRoot, "resume");
await fsp.mkdir(resumeDir, { recursive: true });
const partFile = path.join(resumeDir, "stoat-desktop-1.6.78-full.nupkg.part");
await fsp.writeFile(partFile, bodyBytes.subarray(0, 8));
const resumed = await downloadPackage({
  url: feedUrl,
  destDir: resumeDir,
  filename: "stoat-desktop-1.6.78-full.nupkg",
  size: bodyBytes.length,
  sha1: goodSha,
});
is("the resumed download is flagged", resumed.resumed, true);
is(
  "the resumed file has every byte",
  fs.readFileSync(resumed.path).equals(bodyBytes),
  true,
);

// a .part already carrying the full size is stale (a crash after the last
// byte): the Range request could never be satisfied — drop it and restart from
// zero instead of throwing
const staleDir = path.join(tmpRoot, "stale-full");
await fsp.mkdir(staleDir, { recursive: true });
await fsp.writeFile(
  path.join(staleDir, "stoat-desktop-1.6.78-full.nupkg.part"),
  bodyBytes,
);
const staleResult = await downloadPackage({
  url: feedUrl,
  destDir: staleDir,
  filename: "stoat-desktop-1.6.78-full.nupkg",
  size: bodyBytes.length,
  sha1: goodSha,
});
is("a stale full .part restarts from zero", staleResult.resumed, false);
is(
  "the stale .part is replaced",
  fs.readFileSync(staleResult.path).equals(bodyBytes),
  true,
);

// a .part larger than the declared size (a feed swapped the package under us):
// same recovery — drop it, restart from zero
const bigDir = path.join(tmpRoot, "oversized");
await fsp.mkdir(bigDir, { recursive: true });
await fsp.writeFile(
  path.join(bigDir, "stoat-desktop-1.6.78-full.nupkg.part"),
  Buffer.concat([bodyBytes, Buffer.from("extra")]),
);
const bigResult = await downloadPackage({
  url: feedUrl,
  destDir: bigDir,
  filename: "stoat-desktop-1.6.78-full.nupkg",
  size: bodyBytes.length,
  sha1: goodSha,
});
is("an oversized .part restarts from zero", bigResult.resumed, false);
is(
  "the oversized .part is replaced",
  fs.readFileSync(bigResult.path).equals(bodyBytes),
  true,
);

// a server that 416s every range (a stale .part larger than a rewritten
// package): drop the .part and retry once from zero
const misRanges = [];
const misServer = await new Promise((resolve, reject) => {
  const s = http.createServer((req, res) => {
    misRanges.push(req.headers.range ?? null);
    if (req.headers.range) {
      res.writeHead(416, { "Content-Range": "bytes */22" });
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Length": bodyBytes.length });
    res.end(bodyBytes);
  });
  s.listen(0, "127.0.0.1", () => resolve(s));
  s.on("error", reject);
});
const misDir = path.join(tmpRoot, "mis416");
await fsp.mkdir(misDir, { recursive: true });
await fsp.writeFile(
  path.join(misDir, "stoat-desktop-1.6.78-full.nupkg.part"),
  bodyBytes.subarray(0, 10),
);
const misResult = await downloadPackage({
  url: `http://127.0.0.1:${misServer.address().port}/stoat-desktop-1.6.78-full.nupkg`,
  destDir: misDir,
  filename: "stoat-desktop-1.6.78-full.nupkg",
  size: bodyBytes.length,
  sha1: goodSha,
});
is("a 416 retry recovers", misResult.resumed, false);
is(
  "the 416 retry lands the bytes",
  fs.readFileSync(misResult.path).equals(bodyBytes),
  true,
);
is(
  "the retry sends exactly one ranged request then a plain one",
  misRanges,
  ["bytes=10-", null], // prettier: one element per line is fine here
);
misServer.close();
misServer.closeAllConnections();

// a server that 416s everything: the retry also 416s — the error surfaces
const permRanges = [];
const permServer = await new Promise((resolve, reject) => {
  const s = http.createServer((req, res) => {
    permRanges.push(req.headers.range ?? null);
    res.writeHead(416, { "Content-Range": "bytes */22" });
    res.end();
  });
  s.listen(0, "127.0.0.1", () => resolve(s));
  s.on("error", reject);
});
const permDir = path.join(tmpRoot, "perm416");
await fsp.mkdir(permDir, { recursive: true });
await fsp.writeFile(
  path.join(permDir, "stoat-desktop-1.6.78-full.nupkg.part"),
  bodyBytes.subarray(0, 10),
);
await rejects(
  "a permanent 416 is an error",
  downloadPackage({
    url: `http://127.0.0.1:${permServer.address().port}/stoat-desktop-1.6.78-full.nupkg`,
    destDir: permDir,
    filename: "stoat-desktop-1.6.78-full.nupkg",
    size: bodyBytes.length,
    sha1: goodSha,
  }),
  /HTTP 416/,
);
is(
  "the permanent 416 retried once",
  permRanges,
  ["bytes=10-", null], // prettier: one element per line is fine here
);
permServer.close();
permServer.closeAllConnections();

// sha1 mismatch: the .part is deleted, never renamed into place
const badDir = path.join(tmpRoot, "badsha");
await fsp.mkdir(badDir, { recursive: true });
await rejects(
  "a sha1 mismatch throws",
  downloadPackage({
    url: feedUrl,
    destDir: badDir,
    filename: "stoat-desktop-1.6.78-full.nupkg",
    size: bodyBytes.length,
    sha1: "0".repeat(40),
  }),
  /sha1 mismatch/,
);
is(
  "a sha1 mismatch deletes the .part",
  fs.existsSync(path.join(badDir, "stoat-desktop-1.6.78-full.nupkg.part")),
  false,
);

// size mismatch: the feed declares more bytes than it sends
const sizeDir = path.join(tmpRoot, "badsize");
await fsp.mkdir(sizeDir, { recursive: true });
await rejects(
  "a size mismatch throws",
  downloadPackage({
    url: feedUrl,
    destDir: sizeDir,
    filename: "stoat-desktop-1.6.78-full.nupkg",
    size: bodyBytes.length + 5,
    sha1: goodSha,
  }),
  /size mismatch/,
);

// an unsafe filename never touches the disk
await rejects(
  "an unsafe filename throws",
  downloadPackage({
    url: feedUrl,
    destDir,
    filename: "sub/escape.nupkg",
    size: 1,
    sha1: goodSha,
  }),
  /unsafe package filename/,
);

// --- loopback feed ------------------------------------------------------------

const pkgDir = path.join(tmpRoot, "feed");
await fsp.mkdir(pkgDir, { recursive: true });
const packagePath = path.join(pkgDir, "stoat-desktop-1.6.78-full.nupkg");
await fsp.writeFile(packagePath, bodyBytes);
const releasesText = `${ONE} stoat-desktop-1.6.78-full.nupkg ${bodyBytes.length}\n`;

const server = await startLocalFeed({ releasesText, packagePath });
const base = server.baseUrl;

const releasesRes = await fetch(`${base}/RELEASES`);
is("RELEASES is served", releasesRes.status, 200);
is(
  "RELEASES is text",
  releasesRes.headers.get("content-type"),
  "text/plain; charset=utf-8",
);
is("RELEASES body matches", await releasesRes.text(), releasesText);

const headRes = await fetch(`${base}/RELEASES`, { method: "HEAD" });
is("HEAD on RELEASES is 200", headRes.status, 200);
is("HEAD on RELEASES has no body", await headRes.text(), "");

const packageRes = await fetch(`${base}/stoat-desktop-1.6.78-full.nupkg`);
is("the package is served", packageRes.status, 200);
is(
  "the package is octet-stream",
  packageRes.headers.get("content-type"),
  "application/octet-stream",
);
is(
  "the package bytes match",
  Buffer.from(await packageRes.arrayBuffer()).equals(bodyBytes),
  true,
);

const rangeRes = await fetch(`${base}/stoat-desktop-1.6.78-full.nupkg`, {
  headers: { Range: "bytes=4-9" },
});
is("a range is 206", rangeRes.status, 206);
is(
  "the range header is echoed",
  rangeRes.headers.get("content-range"),
  `bytes 4-9/${bodyBytes.length}`,
);
is(
  "the range bytes match",
  Buffer.from(await rangeRes.arrayBuffer()).equals(bodyBytes.subarray(4, 10)),
  true,
);

const suffixRes = await fetch(`${base}/stoat-desktop-1.6.78-full.nupkg`, {
  headers: { Range: "bytes=-4" },
});
is("a suffix range is 206", suffixRes.status, 206);
is(
  "the suffix bytes match",
  Buffer.from(await suffixRes.arrayBuffer()).equals(
    bodyBytes.subarray(bodyBytes.length - 4),
  ),
  true,
);

const missingRes = await fetch(`${base}/nope.nupkg`);
is("an unknown name is 404", missingRes.status, 404);

const unsatRes = await fetch(`${base}/stoat-desktop-1.6.78-full.nupkg`, {
  headers: { Range: "bytes=999999-" },
});
is("an unsatisfiable range is 416", unsatRes.status, 416);
is(
  "416 carries the total size",
  unsatRes.headers.get("content-range"),
  `bytes */${bodyBytes.length}`,
);

const invalidRes = await fetch(`${base}/stoat-desktop-1.6.78-full.nupkg`, {
  headers: { Range: "bytes=abc" },
});
is("an invalid range is ignored (200)", invalidRes.status, 200);

await server.close();
is("close resolves", true, true);
is(
  "the server socket is gone (a second close still resolves)",
  await server.close().then(
    () => true,
    () => false,
  ),
  true,
);

// --- the updater window markup ----------------------------------------------

const html = await fsp.readFile("src/updater.html", "utf8");
is(
  "the window exposes __setUpdaterState",
  html.includes("__setUpdaterState"),
  true,
);
is("the blink keyframes exist", html.includes("stoat-blink"), true);
is("the blink runs on a 3s loop", html.includes("stoat-blink 3s"), true);
is("the title element exists", html.includes('id="title"'), true);
is("the sub element exists", html.includes('id="sub"'), true);
is("the bar element exists", html.includes('id="bar"'), true);
is("the fill element exists", html.includes('id="fill"'), true);
is("the dots element exists", html.includes('id="dots"'), true);
is("there are five dots", (html.match(/<i/g) || []).length, 5);
is("the panel is dark", html.includes("--panel: #251f33"), true);
is(
  "no external asset is referenced",
  /(?:src|href)\s*=\s*"(?:https?:)?\/\//.test(html),
  false,
);
is(
  "the launch title is hardcoded nowhere in the markup",
  html.includes("Launching Stoat"),
  false,
);

await feed.close();

fs.rmSync(tmpRoot, { recursive: true, force: true });

console.log(`updater: ${checks} checks OK`);
