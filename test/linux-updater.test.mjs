// Linux AppImage updater: src/native/linuxUpdater.ts (pure feed parsing,
// verified/resumable downloads, install/rollback marker transitions) and its
// wiring in src/native/update.ts (AppImage detection, feed check, download,
// install, health confirm, channel switch) on a Linux process with
// process.env.APPIMAGE pointing at a local file.
//
// Part A bundles linuxUpdater.ts alone and drives it against local files and
// two local HTTP servers (a feed server and a Range-aware file server).
// Part B bundles update.ts on linux (electron/config/quitState/child_process
// stubbed) and drives startUpdateChecks()/checkNow()/setChannel()/
// restartForUpdate() through the same feed.

import { build } from "esbuild";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

// AppImage files and POSIX modes only — chmod(0o755) yields 0o666 on win32,
// and the updater only ever activates on linux, so skip the suite elsewhere.
if (process.platform !== "linux") {
  console.log("linux-updater: skipped (not linux)");
  process.exit(0);
}

const repoRoot = process.cwd();
let checks = 0;
const is = (label, actual, expected) => {
  assert.deepEqual(actual, expected, label);
  checks += 1;
};
const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

const tmpRoot = await fsp.mkdtemp(
  path.join(os.tmpdir(), "linux-updater-test-"),
);

// --- Part A: linuxUpdater.ts against local files and servers ----------------

const FILE = "Stoat-1.7.5-x86_64.AppImage";
const bodyBytes = Buffer.from("AppImage payload 0123456789");
const bodySha = sha(bodyBytes);
const goodFeed = {
  version: "1.7.5",
  file: FILE,
  size: bodyBytes.length,
  sha256: bodySha,
};

// the feed server: latest.json per channel, plus a route that never ends
const aServer = http.createServer((req, res) => {
  if (
    req.url === "/linux/latest.json" ||
    req.url === "/linux/prerelease/latest.json"
  ) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(goodFeed));
    return;
  }
  if (req.url === "/stall") {
    res.writeHead(200, { "Content-Type": "application/json" });
    // headers only: fetch must abort on the timeout, never finish
    return;
  }
  if (req.url === "/stall-body") {
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": "100",
    });
    res.write(Buffer.from("abcd"));
    // a few bytes and then nothing more, ever: the transfer must abort
    return;
  }
  res.writeHead(404);
  res.end("not found\n");
});
await new Promise((resolve) => aServer.listen(0, "127.0.0.1", resolve));
const aBase = `http://127.0.0.1:${aServer.address().port}`;

// the file server: Range-aware for resume tests, records every range request
const ranges = [];
const rServer = http.createServer((req, res) => {
  const range = req.headers.range ?? null;
  ranges.push({ url: req.url, range });
  if (req.url === "/range" || req.url === "/range416") {
    if (range) {
      const m = /^bytes=(\d+)-$/.exec(range);
      const start = m ? Number(m[1]) : NaN;
      if (req.url === "/range416" || start >= bodyBytes.length) {
        res.writeHead(416, { "Content-Range": `bytes */${bodyBytes.length}` });
        res.end("range not satisfiable\n");
        return;
      }
      res.writeHead(206, {
        "Content-Range": `bytes ${start}-${bodyBytes.length - 1}/${bodyBytes.length}`,
        "Content-Length": bodyBytes.length - start,
      });
      res.end(bodyBytes.subarray(start));
      return;
    }
    res.writeHead(200, { "Content-Length": bodyBytes.length });
    res.end(bodyBytes);
    return;
  }
  res.writeHead(404);
  res.end("not found\n");
});
await new Promise((resolve) => rServer.listen(0, "127.0.0.1", resolve));
const rBase = `http://127.0.0.1:${rServer.address().port}`;

const { outputFiles: luOut } = await build({
  entryPoints: [path.join(repoRoot, "src/native/linuxUpdater.ts")],
  bundle: true,
  format: "esm",
  write: false,
  platform: "node",
  target: "node20",
});
const lu = await import(
  "data:text/javascript;base64," +
    Buffer.from(luOut[0].text).toString("base64")
);

// --- feed URLs ---------------------------------------------------------------

is(
  "linuxFeedJsonUrl: main channel",
  lu.linuxFeedJsonUrl("https://feed.example.test/stoat-assets", "main"),
  "https://feed.example.test/stoat-assets/linux/latest.json",
);
is(
  "linuxFeedJsonUrl: prerelease channel, trailing slash trimmed",
  lu.linuxFeedJsonUrl("https://feed.example.test/stoat-assets/", "prerelease"),
  "https://feed.example.test/stoat-assets/linux/prerelease/latest.json",
);
is(
  "linuxDownloadUrl: main channel serves next to the json",
  lu.linuxDownloadUrl("https://feed.example.test/stoat-assets/linux/latest.json", FILE),
  `https://feed.example.test/stoat-assets/linux/${FILE}`,
);
is(
  "linuxDownloadUrl: prerelease channel serves next to the json",
  lu.linuxDownloadUrl(
    "https://feed.example.test/stoat-assets/linux/prerelease/latest.json",
    FILE,
  ),
  `https://feed.example.test/stoat-assets/linux/prerelease/${FILE}`,
);

// --- feed parsing ------------------------------------------------------------

is("parseLinuxFeed: good feed", lu.parseLinuxFeed(JSON.stringify(goodFeed)), goodFeed);
is(
  "parseLinuxFeed: a leading BOM is tolerated",
  lu.parseLinuxFeed("\uFEFF" + JSON.stringify(goodFeed)).version,
  "1.7.5",
);
const msgOf = (fn) => {
  try {
    fn();
    return "(no throw)";
  } catch (e) {
    return String(e.message);
  }
};
is(
  "parseLinuxFeed: invalid JSON",
  msgOf(() => lu.parseLinuxFeed("nope")) .startsWith("linux feed: invalid JSON"),
  true,
);
is("parseLinuxFeed: not an object", msgOf(() => lu.parseLinuxFeed("3")), "linux feed: not an object");
is(
  "parseLinuxFeed: missing version",
  msgOf(() =>
    lu.parseLinuxFeed(JSON.stringify({ ...goodFeed, version: "  " })),
  ),
  "linux feed: missing version",
);
is(
  "parseLinuxFeed: unsafe file name",
  msgOf(() =>
    lu.parseLinuxFeed(JSON.stringify({ ...goodFeed, file: "../evil.AppImage" })),
  ).includes("unsafe file name"),
  true,
);
is(
  "parseLinuxFeed: bad size",
  msgOf(() => lu.parseLinuxFeed(JSON.stringify({ ...goodFeed, size: 0 }))),
  "linux feed: bad size 0",
);
is(
  "parseLinuxFeed: bad sha256",
  msgOf(() =>
    lu.parseLinuxFeed(JSON.stringify({ ...goodFeed, sha256: "a".repeat(63) })),
  ).includes("bad sha256"),
  true,
);

// --- fetch ---------------------------------------------------------------------

is(
  "fetchLinuxFeed: parses the served json",
  await lu.fetchLinuxFeed(`${aBase}/linux/latest.json`),
  goodFeed,
);
is(
  "fetchLinuxFeed: a 404 throws",
  await lu.fetchLinuxFeed(`${aBase}/nope.json`).then(() => null).catch((e) => e.message),
  "linux feed returned HTTP 404",
);
is(
  "fetchLinuxFeed: the timeout aborts a stalled feed",
  await lu
    .fetchLinuxFeed(`${aBase}/stall`, { timeoutMs: 50 })
    .then(() => null)
    .catch((e) => e.name),
  "AbortError",
);
is(
  "fetchLinuxFeed: an injected fetch is used",
  await lu.fetchLinuxFeed("https://feed.example.test/linux/latest.json", {
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify(goodFeed),
      body: null,
    }),
  }),
  goodFeed,
);

// --- downloads -----------------------------------------------------------------

const dlDir = (name) => path.join(tmpRoot, "dl", name);

{
  const destDir = dlDir("fresh");
  const result = await lu.downloadAppImage({
    url: `${rBase}/range`,
    destDir,
    filename: FILE,
    size: bodyBytes.length,
    sha256: bodySha,
  });
  is(
    "download: a fresh download writes the file",
    [
      result.path,
      fs.readFileSync(result.path, "utf8"),
      result.resumed,
      result.sha256,
      fs.existsSync(path.join(destDir, `${FILE}.part`)),
    ],
    [path.join(destDir, FILE), "AppImage payload 0123456789", false, bodySha, false],
  );
  is("download: the final file is executable", fs.statSync(result.path).mode & 0o777, 0o755);
}

{
  const destDir = dlDir("resume");
  fs.mkdirSync(destDir, { recursive: true });
  fs.writeFileSync(path.join(destDir, `${FILE}.part`), bodyBytes.subarray(0, 8));
  const mark = ranges.length;
  const result = await lu.downloadAppImage({
    url: `${rBase}/range`,
    destDir,
    filename: FILE,
    size: bodyBytes.length,
    sha256: bodySha,
  });
  is(
    "download: a stale .part resumes with a Range request",
    [
      ranges.slice(mark).map((r) => r.range),
      result.resumed,
      fs.readFileSync(result.path, "utf8"),
    ],
    [["bytes=8-"], true, "AppImage payload 0123456789"],
  );
}

{
  const destDir = dlDir("stale");
  fs.mkdirSync(destDir, { recursive: true });
  fs.writeFileSync(path.join(destDir, `${FILE}.part`), bodyBytes);
  const mark = ranges.length;
  const result = await lu.downloadAppImage({
    url: `${rBase}/range`,
    destDir,
    filename: FILE,
    size: bodyBytes.length,
    sha256: bodySha,
  });
  is(
    "download: a .part already at the declared size restarts from zero",
    [ranges.slice(mark).map((r) => r.range), result.resumed],
    [[null], false],
  );
}

{
  const destDir = dlDir("416");
  fs.mkdirSync(destDir, { recursive: true });
  fs.writeFileSync(path.join(destDir, `${FILE}.part`), bodyBytes.subarray(0, 8));
  const mark = ranges.length;
  const result = await lu.downloadAppImage({
    url: `${rBase}/range416`,
    destDir,
    filename: FILE,
    size: bodyBytes.length,
    sha256: bodySha,
  });
  is(
    "download: a 416 range retries from zero",
    [
      ranges.slice(mark).map((r) => r.range),
      result.resumed,
      fs.readFileSync(result.path, "utf8"),
    ],
    [["bytes=8-", null], false, "AppImage payload 0123456789"],
  );
}

{
  const destDir = dlDir("size-mismatch");
  const error = await lu
    .downloadAppImage({
      url: `${rBase}/range`,
      destDir,
      filename: FILE,
      size: bodyBytes.length + 2,
      sha256: bodySha,
    })
    .then(() => null)
    .catch((e) => e.message);
  is(
    "download: a short body fails the size check",
    [
      error,
      fs.existsSync(path.join(destDir, `${FILE}.part`)),
    ],
    [
      `linux updater: size mismatch for ${FILE}: got ${bodyBytes.length}, feed declares ${bodyBytes.length + 2}`,
      false,
    ],
  );
}

{
  const destDir = dlDir("over-send");
  const error = await lu
    .downloadAppImage({
      url: `${rBase}/range`,
      destDir,
      filename: FILE,
      size: bodyBytes.length - 5,
      sha256: bodySha,
    })
    .then(() => null)
    .catch((e) => e.message);
  is(
    "download: an over-long body fails mid-stream",
    error,
    `linux updater: feed sent more bytes than the feed declares for ${FILE}`,
  );
}

{
  const destDir = dlDir("sha-mismatch");
  const error = await lu
    .downloadAppImage({
      url: `${rBase}/range`,
      destDir,
      filename: FILE,
      size: bodyBytes.length,
      sha256: "b".repeat(64),
    })
    .then(() => null)
    .catch((e) => e.message);
  is(
    "download: a bad sha256 fails and drops the .part",
    [
      error,
      fs.existsSync(path.join(destDir, `${FILE}.part`)),
    ],
    [
      `linux updater: sha256 mismatch for ${FILE}: got ${bodySha}, feed declares ${"b".repeat(64)}`,
      false,
    ],
  );
}

{
  const destDir = dlDir("unsafe-name");
  const mark = ranges.length;
  const error = await lu
    .downloadAppImage({
      url: `${rBase}/range`,
      destDir,
      filename: "../evil.AppImage",
      size: bodyBytes.length,
      sha256: bodySha,
    })
    .then(() => null)
    .catch((e) => e.message);
  is(
    "download: an unsafe file name is refused before any request",
    [error, ranges.slice(mark).length],
    [`linux updater: unsafe AppImage filename "../evil.AppImage"`, 0],
  );
}

{
  const destDir = dlDir("timeout");
  const error = await lu
    .downloadAppImage({
      url: `${aBase}/stall-body`,
      destDir,
      filename: FILE,
      size: 100,
      sha256: bodySha,
      timeoutMs: 50,
    })
    .then(() => null)
    .catch((e) => e.message);
  is(
    "download: a stalled transfer aborts on the timeout and keeps the .part",
    [error, fs.readFileSync(path.join(destDir, `${FILE}.part`), "utf8")],
    ["linux updater: download timed out after 50ms", "abcd"],
  );
}

{
  // fetch rejecting at the headers phase: everything between arming the timeout
  // and attaching the abort listener must clean up after itself, or a failed
  // download leaves a 15-minute timer armed and a listener attached. Part A runs
  // before the timers spy below, so track arming with a local spy.
  // undici also routes its internal timers through globalThis.setTimeout, so
  // only track the timeout the download itself arms (timeoutMs: 1000).
  const armedTimers = [];
  const realTimeout = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => {
    const id = realTimeout(fn, ms, ...rest);
    if (ms === 1000) armedTimers.push(id);
    return id;
  };
  globalThis.clearTimeout = (id) => {
    const idx = armedTimers.indexOf(id);
    if (idx !== -1) armedTimers.splice(idx, 1);
    return realClear(id);
  };
  const aborts = { added: 0, removed: 0 };
  const external = {
    aborted: false,
    addEventListener() {
      aborts.added += 1;
    },
    removeEventListener() {
      aborts.removed += 1;
    },
  };
  let error = "(no throw)";
  try {
    await lu.downloadAppImage({
      url: "https://feed.example.test/linux/x",
      destDir: dlDir("headers-reject"),
      filename: FILE,
      size: bodyBytes.length,
      sha256: bodySha,
      timeoutMs: 1000,
      fetchImpl: async () => {
        throw new TypeError("fetch failed");
      },
      signal: external,
    });
  } catch (e) {
    error = e.message;
  }
  globalThis.setTimeout = realTimeout;
  globalThis.clearTimeout = realClear;
  is(
    "download: a headers-phase fetch failure clears the timeout and the listener",
    [error, armedTimers.length, aborts],
    ["fetch failed", 0, { added: 1, removed: 1 }],
  );
}

// --- install / rollback / confirm ---------------------------------------------

const appDirA = path.join(tmpRoot, "appdir-a");
const appimageA = path.join(appDirA, FILE);
const userDataA = path.join(tmpRoot, "userdata-a");
fs.mkdirSync(appDirA, { recursive: true });
fs.mkdirSync(userDataA, { recursive: true });
fs.writeFileSync(appimageA, "old bytes");
const downloadedA = path.join(tmpRoot, "downloaded-a");
fs.writeFileSync(downloadedA, "new bytes");

const install = await lu.installAppImage({
  appimagePath: appimageA,
  downloadedPath: downloadedA,
  userDataDir: userDataA,
  from: "1.7.4",
  to: "1.7.5",
});
is(
  "install: the new build takes the AppImage path",
  [
    install,
    fs.readFileSync(appimageA, "utf8"),
    fs.readFileSync(install.prevPath, "utf8"),
  ],
  [
    { prevPath: path.join(appDirA, `${FILE}.prev`), appimagePath: appimageA },
    "new bytes",
    "old bytes",
  ],
);
is(
  "install: the marker names from/to",
  JSON.parse(fs.readFileSync(path.join(userDataA, "update-pending.json"), "utf8")).to,
  "1.7.5",
);
is(
  "install: the swapped file is executable",
  fs.statSync(appimageA).mode & 0o777,
  0o755,
);

const rollback1 = await lu.rollbackInstalledUpdate({
  appimagePath: appimageA,
  userDataDir: userDataA,
});
is(
  "rollback: the .prev replaces the sick build and clears the marker",
  [
    rollback1,
    fs.readFileSync(appimageA, "utf8"),
    fs.existsSync(path.join(appDirA, `${FILE}.prev`)),
    fs.existsSync(path.join(userDataA, "update-pending.json")),
  ],
  [
    { ok: true },
    "old bytes",
    false,
    false,
  ],
);

await lu.installAppImage({
  appimagePath: appimageA,
  downloadedPath: downloadedA,
  userDataDir: userDataA,
  from: "1.7.4",
  to: "1.7.5",
});
fs.rmSync(path.join(appDirA, `${FILE}.prev`));
const rollback2 = await lu.rollbackInstalledUpdate({
  appimagePath: appimageA,
  userDataDir: userDataA,
});
is(
  "rollback: no .prev clears the marker anyway",
  [
    rollback2,
    fs.existsSync(path.join(userDataA, "update-pending.json")),
  ],
  [
    { ok: false, error: "no previous AppImage next to the running one" },
    false,
  ],
);

await lu.installAppImage({
  appimagePath: appimageA,
  downloadedPath: downloadedA,
  userDataDir: userDataA,
  from: "1.7.4",
  to: "1.7.5",
});
// a swap that died mid-rename can leave a .new next to the running build
fs.writeFileSync(path.join(appDirA, `${FILE}.new`), "half swapped bytes");
await lu.confirmInstalledUpdate({ appimagePath: appimageA, userDataDir: userDataA });
is(
  "confirm: a healthy relaunch drops the .prev, a stale .new and the marker",
  [
    fs.existsSync(path.join(appDirA, `${FILE}.prev`)),
    fs.existsSync(path.join(appDirA, `${FILE}.new`)),
    fs.existsSync(path.join(userDataA, "update-pending.json")),
  ],
  [false, false, false],
);

is(
  "marker reads: absent, malformed, valid",
  [
    lu.readPendingMarker(path.join(tmpRoot, "no-such-dir")),
    (() => {
      const dir = path.join(tmpRoot, "bad-marker");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "update-pending.json"), "hello");
      return lu.readPendingMarker(dir);
    })(),
    (() => {
      const dir = path.join(tmpRoot, "good-marker");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "update-pending.json"),
        JSON.stringify({ from: "1.7.4", to: "1.7.5", at: 1 }),
      );
      return lu.readPendingMarker(dir)?.to;
    })(),
  ],
  [null, null, "1.7.5"],
);
is(
  "pendingMarkerPath is userData/update-pending.json",
  lu.pendingMarkerPath(path.join(tmpRoot, "mk")),
  path.join(tmpRoot, "mk", "update-pending.json"),
);

// --- relaunchLock.ts: the update relaunch retries for the instance lock -------

const { outputFiles: lockOut } = await build({
  entryPoints: [path.join(repoRoot, "src/native/relaunchLock.ts")],
  bundle: true,
  format: "esm",
  write: false,
  platform: "node",
  target: "node20",
});
const rl = await import(
  "data:text/javascript;base64," +
    Buffer.from(lockOut[0].text).toString("base64")
);

/** Options wired to a fake clock, recording every lock attempt and every wait. */
const lockHarness = (argv, requestLock, extra) => {
  const sleeps = [];
  const at = [];
  let clock = 0;
  let calls = 0;
  return {
    sleeps,
    at,
    options: {
      argv,
      requestLock: () => {
        at.push(clock);
        calls += 1;
        return requestLock(calls);
      },
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      now: () => clock,
      ...extra,
    },
  };
};

is(
  "relaunchLock: only the relaunch argv retries",
  [
    rl.UPDATE_RELAUNCH_FLAG,
    rl.isUpdateRelaunchArgv(["/opt/stoat/stoat"]),
    rl.isUpdateRelaunchArgv(["/opt/stoat/stoat", rl.UPDATE_RELAUNCH_FLAG]),
  ],
  ["--stoat-update-relaunch", false, true],
);
{
  const plain = lockHarness(["/opt/stoat/stoat"], () => false);
  is(
    "relaunchLock: a plain second instance quits without retrying",
    [
      await rl.acquireInstanceLock(plain.options),
      plain.at.length,
      plain.sleeps,
    ],
    [false, 1, []],
  );
}
{
  const relaunch = lockHarness(["--stoat-update-relaunch"], (n) => n === 3);
  is(
    "relaunchLock: a relaunch retries until the lock frees up",
    [
      await rl.acquireInstanceLock(relaunch.options),
      relaunch.at.length,
      relaunch.sleeps,
    ],
    [true, 3, [250, 250]],
  );
}
{
  const hopeless = lockHarness(["--stoat-update-relaunch"], () => false, {
    timeoutMs: 1000,
    retryMs: 250,
  });
  is(
    "relaunchLock: a relaunch that never gets the lock gives up at the cap",
    [
      await rl.acquireInstanceLock(hopeless.options),
      hopeless.at.length,
      hopeless.at,
      hopeless.sleeps,
    ],
    [false, 5, [0, 250, 500, 750, 1000], [250, 250, 250, 250]],
  );
}

// --- Part B: update.ts on linux with APPIMAGE set ------------------------------

const appDir = path.join(tmpRoot, "appdir");
const appimagePath = path.join(appDir, "Stoat-1.7.4-x86_64.AppImage");
const userDataDir = path.join(tmpRoot, "userdata");
fs.mkdirSync(appDir, { recursive: true });
fs.mkdirSync(userDataDir, { recursive: true });
fs.writeFileSync(appimagePath, "old appimage bytes");
const markerPath = path.join(userDataDir, "update-pending.json");
const prevPath = path.join(appDir, "Stoat-1.7.4-x86_64.AppImage.prev");

const v5Bytes = Buffer.from("new appimage bytes v5");
const v5Feed = {
  version: "1.7.5",
  file: FILE,
  size: v5Bytes.length,
  sha256: sha(v5Bytes),
};

let appVersion = "1.7.4";
let currentChannel = "main";
let mainFeed = JSON.stringify(v5Feed);
let preFeed = JSON.stringify({ ...v5Feed, version: "1.7.3" });
/** flip this while a pull is in flight: headers sent, 4 bytes, then silence */
let stallDownload = false;
let feedStatus = 200;
const feedRequests = [];
const bServer = http.createServer((req, res) => {
  feedRequests.push(req.url);
  if (req.url === "/linux/latest.json") {
    if (feedStatus !== 200) {
      res.writeHead(feedStatus);
      res.end("not found\n");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(mainFeed);
    return;
  }
  if (req.url === "/linux/prerelease/latest.json") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(preFeed);
    return;
  }
  if (req.url === `/linux/${FILE}`) {
    if (stallDownload) {
      res.writeHead(200, { "Content-Length": v5Bytes.length });
      res.write(v5Bytes.subarray(0, 4));
      return;
    }
    res.writeHead(200, { "Content-Length": v5Bytes.length });
    res.end(v5Bytes);
    return;
  }
  res.writeHead(404);
  res.end("not found\n");
});
await new Promise((resolve) => bServer.listen(0, "127.0.0.1", resolve));
const feedUrl = `http://127.0.0.1:${bServer.address().port}`;
const stagedPath = path.join(userDataDir, "update-download", FILE);

process.env.APPIMAGE = appimagePath;

const switchValues = new Map([["updater-feed", feedUrl]]);
const quits = [];
const spawns = [];
const children = [];
const states = [];
const ipcHandlers = new Map();
/** A window stub whose webContents can fire did-finish-load and friends. */
const makeWindow = () => {
  const listeners = new Map();
  return {
    isDestroyed: () => false,
    webContents: {
      send: (_ch, s) => states.push(s),
      once: (name, fn) => {
        const list = listeners.get(name) ?? [];
        list.push({ fn, once: true });
        listeners.set(name, list);
      },
      off: (name, fn) => {
        const list = listeners.get(name) ?? [];
        const idx = list.findIndex((entry) => entry.fn === fn);
        if (idx !== -1) list.splice(idx, 1);
        if (list.length) listeners.set(name, list);
        else listeners.delete(name);
      },
      fire: (name) => {
        const list = listeners.get(name) ?? [];
        const keep = [];
        for (const entry of list) {
          entry.fn();
          if (!entry.once) keep.push(entry);
        }
        if (keep.length) listeners.set(name, keep);
        else listeners.delete(name);
      },
    },
  };
};
const windows = [makeWindow()];
const appListeners = new Map();
const appFake = {
  getVersion: () => appVersion,
  getPath: (name) =>
    name === "exe"
      ? appimagePath
      : name === "userData"
        ? userDataDir
        : tmpRoot,
  commandLine: { getSwitchValue: (k) => switchValues.get(k) || "" },
  relaunch: () => {
    quits.push("relaunch");
  },
  quit: () => {
    quits.push("quit");
  },
  exit: () => {},
  on: (name, fn) => {
    const list = appListeners.get(name) ?? [];
    list.push({ fn, once: false });
    appListeners.set(name, list);
  },
  once: (name, fn) => {
    const list = appListeners.get(name) ?? [];
    list.push({ fn, once: true });
    appListeners.set(name, list);
  },
  off: (name, fn) => {
    const list = appListeners.get(name) ?? [];
    const idx = list.findIndex((entry) => entry.fn === fn);
    if (idx !== -1) list.splice(idx, 1);
    if (list.length) appListeners.set(name, list);
    else appListeners.delete(name);
  },
};
const autoUpdater = {
  on: () => {},
  setFeedURL: () => {},
  checkForUpdates: () => {},
};

const stubPlugin = {
  name: "stubs",
  setup(b) {
    b.onResolve({ filter: /^electron$/ }, () => ({
      path: "stub:electron",
      namespace: "stub",
    }));
    b.onResolve({ filter: /^\.\/config$/ }, () => ({
      path: "stub:config",
      namespace: "stub",
    }));
    b.onResolve({ filter: /^\.\/quitState$/ }, () => ({
      path: "stub:quit",
      namespace: "stub",
    }));
    b.onResolve({ filter: /^node:child_process$/ }, () => ({
      path: "stub:cp",
      namespace: "stub",
    }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({
      loader: "js",
      contents:
        args.path === "stub:electron"
          ? `export const app = globalThis.__S.app;
export const autoUpdater = globalThis.__S.autoUpdater;
export const BrowserWindow = { getAllWindows: () => globalThis.__S.windows };
export const ipcMain = { handle: (n, f) => globalThis.__S.ipcHandlers.set(n, f) };
export const shell = {};`
          : args.path === "stub:config"
            ? `export const config = {
  get updateChannel() { return globalThis.__S.channel; },
  set updateChannel(v) { globalThis.__S.channel = v; },
};`
            : args.path === "stub:quit"
              ? `export const beginQuit = () => {};
export const cancelQuit = () => {};`
              : `export const spawn = (cmd, args, opts) => {
  globalThis.__S.spawns.push({ cmd, args, opts });
  const listeners = new Map();
  const child = {
    unref() {},
    on(name, fn) {
      const list = listeners.get(name) ?? [];
      list.push(fn);
      listeners.set(name, list);
    },
    emit(name, ...rest) {
      for (const fn of listeners.get(name) ?? []) fn(...rest);
    },
  };
  globalThis.__S.children.push(child);
  return child;
};`,
    }));
  },
};
globalThis.__S = {
  app: appFake,
  autoUpdater,
  ipcHandlers,
  windows,
  spawns,
  children,
  get channel() {
    return currentChannel;
  },
  set channel(v) {
    currentChannel = v;
  },
};

const realPlatform = process.platform;
Object.defineProperty(process, "platform", {
  value: realPlatform,
  configurable: true,
});
const { outputFiles } = await build({
  entryPoints: [path.join(repoRoot, "src/native/update.ts")],
  bundle: true,
  format: "esm",
  write: false,
  platform: "node",
  target: "node20",
  plugins: [stubPlugin],
});
Object.defineProperty(process, "platform", {
  value: "linux",
  configurable: true,
});
const mod = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].text).toString("base64")
);

async function loadUpdateModule(tag) {
  Object.defineProperty(process, "platform", {
    value: realPlatform,
    configurable: true,
  });
  const { outputFiles: fresh } = await build({
    entryPoints: [path.join(repoRoot, "src/native/update.ts")],
    bundle: true,
    format: "esm",
    write: false,
    platform: "node",
    target: "node20",
    plugins: [stubPlugin],
  });
  Object.defineProperty(process, "platform", {
    value: "linux",
    configurable: true,
  });
  return import(
    "data:text/javascript;base64," +
      Buffer.from(fresh[0].text + `\n// scenario: ${tag}`).toString("base64")
  );
}

const timers = [];
const intervals = [];
const realSetTimeout = globalThis.setTimeout;
const realSetInterval = globalThis.setInterval;
const realClearTimeout = globalThis.clearTimeout;
globalThis.setTimeout = (fn, ms, ...rest) => {
  const id = realSetTimeout(fn, ms, ...rest);
  timers.push({ id, ms, fn });
  return id;
};
globalThis.setInterval = (fn, ms, ...rest) => {
  const id = realSetInterval(fn, ms, ...rest);
  intervals.push({ id, ms });
  return id;
};

async function fireTimers(ms) {
  for (const t of timers) {
    if (t.ms === ms) {
      realClearTimeout(t.id);
      t.fn();
    }
  }
}
async function sweep() {
  for (const t of timers) realClearTimeout(t.id);
  for (const i of intervals) clearInterval(i.id);
  timers.length = 0;
  intervals.length = 0;
}
async function poll(cond, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((res) => realSetTimeout(res, 50));
  }
  return cond();
}
function fireAppEvent(name) {
  const list = appListeners.get(name) ?? [];
  const keep = [];
  for (const entry of list) {
    entry.fn();
    if (!entry.once) keep.push(entry);
  }
  if (keep.length) appListeners.set(name, keep);
  else appListeners.delete(name);
}
const appListenerCounts = (names) =>
  Object.fromEntries(names.map((n) => [n, (appListeners.get(n) ?? []).length]));

// --- scenarios ------------------------------------------------------------------

{
  // S1: fresh launch -> 10 s check -> download -> install -> relaunch
  mod.startUpdateChecks();
  is("S1: linux builds can update", mod.canUpdate(), true);
  is("S1: the periodic check is every 6 hours", intervals.map((i) => i.ms), [6 * 60 * 60 * 1000]);
  is("S1: the first check runs at 10 s", timers.some((t) => t.ms === 10000), true);
  await fireTimers(10000);
  is(
    "S1: the first check downloads the feed build",
    await poll(() => mod.updateState().phase === "downloaded"),
    true,
  );
  is(
    "S1: the state carries the feed version",
    mod.updateState().latest,
    "1.7.5",
  );
  is(
    "S1: the AppImage lands in userData/update-download",
    fs.readFileSync(stagedPath),
    v5Bytes,
  );
  const beforeRefused = feedRequests.length;
  await mod.checkNow();
  is("S1: a manual check while downloaded is refused", feedRequests.length, beforeRefused);
  await mod.restartForUpdate();
  is("S1: the click installs", mod.updateState().phase, "installing");
  is(
    "S1: the marker names the swap",
    [
      JSON.parse(fs.readFileSync(markerPath, "utf8")).from,
      JSON.parse(fs.readFileSync(markerPath, "utf8")).to,
    ],
    ["1.7.4", "1.7.5"],
  );
  is(
    "S1: the swap replaces the AppImage and keeps the old one",
    [
      fs.readFileSync(appimagePath),
      fs.readFileSync(prevPath, "utf8"),
      fs.statSync(appimagePath).mode & 0o777,
    ],
    [v5Bytes, "old appimage bytes", 0o755],
  );
  await fireTimers(1200);
  is(
    "S1: the new AppImage is spawned detached and the app quits",
    [spawns, quits.length > 0],
    [
      [
        {
          cmd: appimagePath,
          args: ["--stoat-update-relaunch"],
          opts: { detached: true, stdio: "ignore" },
        },
      ],
      true,
    ],
  );
  const child = globalThis.__S.children.at(-1);
  const warns = [];
  const realWarn = console.warn;
  console.warn = (...args) => warns.push(args);
  try {
    child.emit(
      "error",
      Object.assign(new Error("spawn failed"), { code: "ENOENT" }),
    );
  } finally {
    console.warn = realWarn;
  }
  is(
    "S1: a child error is logged instead of crashing the quit",
    [warns.length, String(warns[0][0])],
    [1, "update: could not launch the new AppImage —"],
  );
  await sweep();
}

{
  // S2: applied marker -> the relaunch confirms on focus
  appVersion = "1.7.5";
  fs.writeFileSync(appimagePath, v5Bytes);
  fs.writeFileSync(prevPath, "old appimage bytes");
  fs.writeFileSync(
    markerPath,
    JSON.stringify({ from: "1.7.4", to: "1.7.5", at: Date.now() }),
  );
  const watchBefore = appListenerCounts([
    "browser-window-created",
    "browser-window-focus",
  ]);
  const m = await loadUpdateModule("applied");
  m.startUpdateChecks();
  is("S2: the applied marker confirms instead of failing", m.updateState().phase, "idle");
  fireAppEvent("browser-window-focus");
  is(
    "S2: the focus confirms: .prev and marker cleared",
    await poll(
      () =>
        !fs.existsSync(prevPath) &&
        !fs.existsSync(markerPath),
    ),
    true,
  );
  is(
    "S2: the state reports the update",
    states.some((s) => s.phase === "updated" && s.latest === "1.7.5"),
    true,
  );
  is(
    "S2: the confirming focus leaves no watch listeners behind",
    appListenerCounts(["browser-window-created", "browser-window-focus"]),
    watchBefore,
  );
  await sweep();
}

{
  // S3: failed marker -> the relaunch rolls the .prev back
  appVersion = "1.7.4";
  fs.writeFileSync(appimagePath, v5Bytes);
  fs.writeFileSync(prevPath, "old appimage bytes");
  fs.writeFileSync(
    markerPath,
    JSON.stringify({ from: "1.7.4", to: "1.7.5", at: Date.now() }),
  );
  const m = await loadUpdateModule("failed");
  m.startUpdateChecks();
  is(
    "S3: the failed relaunch restores the old AppImage",
    await poll(() => fs.readFileSync(appimagePath).toString() === "old appimage bytes"),
    true,
  );
  is("S3: the failed relaunch clears the marker", !fs.existsSync(markerPath), true);
  is(
    "S3: the state reports the failure",
    await poll(() =>
      m.updateState().phase === "failed" && m.updateState().latest === "1.7.5"
    ),
    true,
  );
  await sweep();
}

{
  // S4: applied marker but no focus within 60 s -> the timer rolls back
  appVersion = "1.7.5";
  fs.writeFileSync(appimagePath, v5Bytes);
  fs.writeFileSync(prevPath, "old appimage bytes");
  fs.writeFileSync(
    markerPath,
    JSON.stringify({ from: "1.7.4", to: "1.7.5", at: Date.now() }),
  );
  const watchBefore = appListenerCounts([
    "browser-window-created",
    "browser-window-focus",
  ]);
  const m = await loadUpdateModule("timeout");
  m.startUpdateChecks();
  const t = timers.find((x) => x.ms === 60000);
  is("S4: the health-confirm timer is 60 s", Boolean(t), true);
  realClearTimeout(t.id);
  t.fn();
  is(
    "S4: the timeout rolls the old build back",
    await poll(() => fs.readFileSync(appimagePath).toString() === "old appimage bytes"),
    true,
  );
  is("S4: the timeout clears the marker", !fs.existsSync(markerPath), true);
  is(
    "S4: the state reports the failure",
    await poll(() =>
      m.updateState().phase === "failed" && m.updateState().latest === "1.7.5"
    ),
    true,
  );
  is(
    "S4: the 60 s timeout leaves no watch listeners behind",
    appListenerCounts(["browser-window-created", "browser-window-focus"]),
    watchBefore,
  );
  await sweep();
}

{
  // S5: channel switch -> the new channel's feed json decides
  appVersion = "1.7.4";
  fs.writeFileSync(appimagePath, "old appimage bytes");
  fs.rmSync(markerPath, { force: true });
  fs.rmSync(prevPath, { force: true });
  const m = await loadUpdateModule("channel");
  m.startUpdateChecks();
  await sweep();
  const r1 = await m.setChannel("prerelease");
  is(
    "S5: an older feed on the new channel rolls back (no downgrade)",
    [r1.relation, r1.latest],
    ["rollback", "1.7.3"],
  );
  const sameMark = feedRequests.length;
  const r2 = await m.setChannel("prerelease");
  is(
    "S5: the same channel is a no-op before any fetch",
    [r2.relation, feedRequests.length],
    ["same", sameMark],
  );
  const r3 = await m.setChannel("main");
  is(
    "S5: a newer feed on the new channel upgrades",
    [r3.relation, r3.latest],
    ["upgrade", "1.7.5"],
  );
  is(
    "S5: the upgrade is downloaded before setChannel returns",
    m.updateState().phase,
    "downloaded",
  );
  is("S5: the state carries the channel", m.updateState().channel, "main");
  await sweep();
}

{
  // S6: checkerror -> recovery -> failed swap -> retry
  appVersion = "1.7.4";
  fs.writeFileSync(appimagePath, "old appimage bytes");
  fs.rmSync(markerPath, { force: true });
  fs.rmSync(prevPath, { force: true });
  const m = await loadUpdateModule("retry");
  m.startUpdateChecks();
  await sweep();
  feedStatus = 404;
  await m.checkNow();
  is(
    "S6: a dead feed reports checkerror",
    [m.updateState().phase, m.updateState().error],
    ["checkerror", "Error: linux feed returned HTTP 404"],
  );
  feedStatus = 200;
  await m.checkNow();
  is("S6: a recovered feed downloads", m.updateState().phase, "downloaded");
  fs.rmSync(appimagePath);
  await m.restartForUpdate();
  is(
    "S6: a failed swap reports failed and keeps the download",
    [m.updateState().phase, m.updateState().latest],
    ["failed", "1.7.5"],
  );
  fs.writeFileSync(appimagePath, "old appimage bytes");
  await m.restartForUpdate();
  is("S6: Retry re-attempts the swap", m.updateState().phase, "installing");
  const spawnCount = spawns.length;
  await fireTimers(1200);
  is(
    "S6: the retry spawns the new AppImage",
    [spawns.length > spawnCount, fs.readFileSync(appimagePath)],
    [true, v5Bytes],
  );
  await sweep();
}

{
  // S7: no --updater-feed switch -> the feed json URL is built from the
  // un-channelized base, on both channels
  const savedSwitch = switchValues.get("updater-feed");
  switchValues.delete("updater-feed");
  appVersion = "1.7.5";
  fs.writeFileSync(appimagePath, "old appimage bytes");
  fs.rmSync(markerPath, { force: true });
  fs.rmSync(prevPath, { force: true });
  const m = await loadUpdateModule("feedbase");
  const seenUrls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const text = String(url);
    seenUrls.push(text);
    return {
      ok: true,
      text: async () =>
        text.endsWith("/linux/prerelease/latest.json") ? preFeed : mainFeed,
    };
  };
  currentChannel = "prerelease";
  m.startUpdateChecks();
  await sweep();
  const rMain = await m.setChannel("main");
  const rPre = await m.setChannel("prerelease");
  is(
    "S7: the feed json URLs come from the un-channelized base, both channels",
    [rMain.relation, rPre.relation, rPre.latest, seenUrls],
    [
      "same",
      "rollback",
      "1.7.3",
      [
        "https://discord.boukouro.com/stoat-assets/stoat-updates/linux/latest.json",
        "https://discord.boukouro.com/stoat-assets/stoat-updates/linux/prerelease/latest.json",
      ],
    ],
  );
  globalThis.fetch = realFetch;
  currentChannel = "main";
  switchValues.set("updater-feed", savedSwitch);
  await sweep();
}

{
  // S8: applied marker + hidden start -> the window loading confirms, not the timer
  appVersion = "1.7.5";
  fs.writeFileSync(appimagePath, v5Bytes);
  fs.writeFileSync(prevPath, "old appimage bytes");
  fs.writeFileSync(
    markerPath,
    JSON.stringify({ from: "1.7.4", to: "1.7.5", at: Date.now() }),
  );
  const win = makeWindow();
  windows.push(win);
  const createdBefore = (appListeners.get("browser-window-created") ?? [])
    .length;
  const watchBefore = appListenerCounts([
    "browser-window-created",
    "browser-window-focus",
  ]);
  const m = await loadUpdateModule("hidden");
  m.startUpdateChecks();
  // the applied marker registered a browser-window-created listener: the
  // hidden window loads without ever being focused, and the load is enough
  const created = appListeners.get("browser-window-created") ?? [];
  is(
    "S8: the applied marker registers a browser-window-created listener",
    created.length - createdBefore,
    1,
  );
  created.at(-1).fn(undefined, win);
  win.webContents.fire("did-finish-load");
  is(
    "S8: the load confirms: .prev and marker cleared",
    await poll(() => !fs.existsSync(prevPath) && !fs.existsSync(markerPath)),
    true,
  );
  is(
    "S8: the state reports the update",
    states.some((s) => s.phase === "updated" && s.latest === "1.7.5"),
    true,
  );
  is(
    "S8: the load confirms and the watch listeners are removed",
    appListenerCounts(["browser-window-created", "browser-window-focus"]),
    watchBefore,
  );
  await sweep();
}

{
  // S9: a channel switch downloads the build the new channel points at, so the
  // download URL must come from the channel just switched to, not the one that
  // was just left
  appVersion = "1.7.4";
  fs.writeFileSync(appimagePath, "old appimage bytes");
  fs.rmSync(markerPath, { force: true });
  fs.rmSync(prevPath, { force: true });
  const m = await loadUpdateModule("channel-switch");
  m.startUpdateChecks();
  await sweep();
  const r1 = await m.setChannel("prerelease");
  is(
    "S9: the prerelease feed offers an older build",
    [r1.relation, r1.latest],
    ["rollback", "1.7.3"],
  );
  const mark = feedRequests.length;
  const r2 = await m.setChannel("main");
  is(
    "S9: the switch back offers the newer build",
    [r2.relation, r2.latest],
    ["upgrade", "1.7.5"],
  );
  is(
    "S9: the switch back downloads from the main channel, not the prerelease one",
    [
      feedRequests.slice(mark),
      fs.readFileSync(stagedPath).toString(),
      m.updateState().phase,
    ],
    [
      ["/linux/latest.json", `/linux/${FILE}`],
      "new appimage bytes v5",
      "downloaded",
    ],
  );
  await sweep();
}

{
  // S10: the feed answers and then stalls -> the deadline aborts the pull
  appVersion = "1.7.4";
  fs.writeFileSync(appimagePath, "old appimage bytes");
  fs.rmSync(markerPath, { force: true });
  fs.rmSync(prevPath, { force: true });
  const partPath = path.join(userDataDir, "update-download", `${FILE}.part`);
  fs.rmSync(partPath, { force: true });
  const m = await loadUpdateModule("stall");
  m.startUpdateChecks();
  await sweep();
  stallDownload = true;
  const pending = m.checkNow();
  await poll(() => {
    const size = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
    return size > 0;
  });
  const t = timers.find((x) => x.ms === m.LINUX_DOWNLOAD_TIMEOUT_MS);
  is(
    "S10: the download carries the whole-transfer deadline",
    [Boolean(t), m.LINUX_DOWNLOAD_TIMEOUT_MS],
    [true, 15 * 60 * 1000],
  );
  realClearTimeout(t.id);
  t.fn();
  await pending;
  is(
    "S10: the deadline aborts the stalled pull",
    [m.updateState().phase, m.updateState().error],
    [
      "checkerror",
      "Error: linux updater: download timed out after 900000ms",
    ],
  );
  is(
    "S10: the stalled pull keeps its .part for the next resume",
    fs.readFileSync(partPath, "utf8"),
    v5Bytes.subarray(0, 4).toString(),
  );
  stallDownload = false;
  await sweep();
}

{
  // S11: the 60 s timeout with a watched window destroyed before it fires —
  // stopWatching() must skip it instead of reading its webContents, which real
  // Electron throws "Object has been destroyed" on. Left throwing, it aborts
  // the timer callback before rollbackInstalledUpdate() ever runs
  appVersion = "1.7.5";
  fs.writeFileSync(appimagePath, v5Bytes);
  fs.writeFileSync(prevPath, "old appimage bytes");
  fs.writeFileSync(
    markerPath,
    JSON.stringify({ from: "1.7.4", to: "1.7.5", at: Date.now() }),
  );
  const doomed = makeWindow();
  let destroyed = false;
  const watchedNames = [];
  const liveWebContents = doomed.webContents;
  const guarded = {
    once: (name, fn) => {
      watchedNames.push(name);
      liveWebContents.once(name, fn);
    },
    off: (name, fn) => liveWebContents.off(name, fn),
  };
  Object.defineProperty(doomed, "isDestroyed", { value: () => destroyed });
  Object.defineProperty(doomed, "webContents", {
    get: () => {
      if (destroyed) throw new TypeError("Object has been destroyed");
      return guarded;
    },
  });
  const watchBefore = appListenerCounts([
    "browser-window-created",
    "browser-window-focus",
  ]);
  const m = await loadUpdateModule("destroyed-window");
  m.startUpdateChecks();
  const created = appListeners.get("browser-window-created") ?? [];
  created.at(-1).fn(undefined, doomed);
  is("S11: the created window is watched", watchedNames, ["did-finish-load"]);
  destroyed = true;
  const t = timers.find((x) => x.ms === 60000);
  let threw = null;
  try {
    t.fn();
  } catch (err) {
    threw = String(err);
  }
  is("S11: the timeout does not throw on a destroyed window", threw, null);
  is(
    "S11: the timeout still rolls the old build back",
    await poll(
      () => fs.readFileSync(appimagePath).toString() === "old appimage bytes",
    ),
    true,
  );
  is("S11: the timeout clears the marker", !fs.existsSync(markerPath), true);
  is(
    "S11: the state reports the failure",
    await poll(
      () =>
        m.updateState().phase === "failed" &&
        m.updateState().latest === "1.7.5",
    ),
    true,
  );
  is(
    "S11: the destroyed watch leaves no listeners behind",
    appListenerCounts(["browser-window-created", "browser-window-focus"]),
    watchBefore,
  );
  await sweep();
}

// --- cleanup ---------------------------------------------------------------------

bServer.closeAllConnections?.();
await new Promise((resolve) => bServer.close(resolve));
rServer.closeAllConnections?.();
await new Promise((resolve) => rServer.close(resolve));
aServer.closeAllConnections?.();
await new Promise((resolve) => aServer.close(resolve));
fs.rmSync(tmpRoot, { recursive: true, force: true });
console.log(`linux-updater: ${checks} checks OK`);
process.exit(0);