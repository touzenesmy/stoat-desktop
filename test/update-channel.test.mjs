// Update channel switching + staged rollback in src/native/update.ts.
// Bundles the real module with electron/config/quitState stubbed and a local
// HTTP feed, then drives setChannel()/restartForUpdate() through an upgrade, a
// no-op same-channel call, and a rollback from 1.7.5 to a staged 1.7.4 package.

import { build } from "esbuild";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const repoRoot = process.cwd();
let checks = 0;
const is = (label, actual, expected) => {
  assert.deepEqual(actual, expected, label);
  checks += 1;
};

const tmpRoot = await fsp.mkdtemp(
  path.join(os.tmpdir(), "update-channel-test-"),
);
const installRoot = path.join(tmpRoot, "install");
const exePath = path.join(installRoot, "app-1.7.4", "stoat-desktop.exe");
const updateExePath = path.join(installRoot, "Update.exe");
const userDataDir = path.join(tmpRoot, "userdata");
fs.mkdirSync(path.dirname(exePath), { recursive: true });
fs.mkdirSync(userDataDir, { recursive: true });
fs.writeFileSync(exePath, "MZ");
fs.writeFileSync(updateExePath, "MZ");

// --- tiny stored-ZIP .nupkg fixture -----------------------------------------
function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let k = 0; k < 8; k += 1)
      crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function buildZip(entries) {
  let offset = 0;
  const parts = [];
  const offsets = [];
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const raw = Buffer.from(data);
    offsets.push(offset);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(0x0014, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(raw.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    parts.push(local, nameBuf, raw);
    offset += local.length + nameBuf.length + raw.length;
  }
  const cdParts = [];
  entries.forEach(({ name }, i) => {
    const nameBuf = Buffer.from(name, "utf8");
    const raw = Buffer.from(entries[i].data);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(0x0014, 4);
    cd.writeUInt16LE(0x0014, 6);
    cd.writeUInt32LE(crc32(raw), 16);
    cd.writeUInt32LE(raw.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offsets[i], 42);
    cdParts.push(cd, nameBuf);
  });
  const cdSize = cdParts.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...cdParts, end]);
}

const pkgName = "Stoat-1.7.4-full.nupkg";
const pkgBuf = buildZip([
  { name: "lib/net45/resources/app.asar", data: "rollback app" },
  { name: "lib/net45/stoat-desktop_ExecutionStub.exe", data: "stub 1.7.4" },
]);
// Standard-signature regression: pin the fixture's PK signatures so a
// malformed constant on either side of the builder/reader pair fails.
const sigHex = (off) => pkgBuf.subarray(off, off + 4).toString("hex");
const eocdOff = pkgBuf.length - 22;
is(
  "the fixture carries the standard local, central and EOCD signatures",
  [sigHex(0), sigHex(pkgBuf.readUInt32LE(eocdOff + 16)), sigHex(eocdOff)],
  ["504b0304", "504b0102", "504b0506"],
);
const pkgSha = crypto.createHash("sha1").update(pkgBuf).digest("hex");
const releases174 = `${pkgSha} ${pkgName} ${pkgBuf.length}\n`;
const releases175 = `${"b".repeat(40)} Stoat-1.7.5-full.nupkg 999\n`;

// --- local feed --------------------------------------------------------------
let feedText = releases175;
const requests = [];
const server = http.createServer((req, res) => {
  requests.push(req.url);
  if (req.url === "/RELEASES") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(feedText);
    return;
  }
  if (req.url === `/${pkgName}`) {
    res.writeHead(200, { "Content-Type": "application/octet-stream" });
    res.end(pkgBuf);
    return;
  }
  res.writeHead(404);
  res.end("not found\n");
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const feedUrl = `http://127.0.0.1:${server.address().port}`;

// --- fakes -------------------------------------------------------------------
let appVersion = "1.7.4";
let currentChannel = "main";
const switchValues = new Map([["updater-feed", feedUrl]]);
const feedUrls = [];
const relaunches = [];
const quits = [];
let checkCount = 0;
const ipcHandlers = new Map();
const listeners = new Map();
const appListeners = new Map();
const emitter = {
  on(name, fn) {
    const list = listeners.get(name) ?? [];
    list.push(fn);
    listeners.set(name, list);
  },
  removeListener(name, fn) {
    const list = listeners.get(name) ?? [];
    listeners.set(
      name,
      list.filter((x) => x !== fn),
    );
  },
};
const autoUpdater = {
  ...emitter,
  setFeedURL(opts) {
    feedUrls.push(opts.url);
  },
  checkForUpdates() {
    checkCount += 1;
  },
};
const appFake = {
  getVersion: () => appVersion,
  getPath: (name) =>
    name === "exe" ? exePath : name === "userData" ? userDataDir : tmpRoot,
  commandLine: { getSwitchValue: (k) => switchValues.get(k) || "" },
  relaunch: (opts) => {
    relaunches.push(opts);
  },
  quit: () => {
    quits.push(1);
  },
  exit: () => {},
  on: (name, fn) => {
    appListeners.set(name, fn);
  },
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
    b.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({
      loader: "js",
      contents:
        args.path === "stub:electron"
          ? `export const app = globalThis.__S.app;
export const autoUpdater = globalThis.__S.autoUpdater;
export const BrowserWindow = { getAllWindows: () => [] };
export const ipcMain = { handle: (n, f) => globalThis.__S.ipcHandlers.set(n, f) };
export const shell = {};`
          : args.path === "stub:config"
            ? `export const config = {
  get updateChannel() { return globalThis.__S.channel; },
  set updateChannel(v) { globalThis.__S.channel = v; },
};`
            : `export const beginQuit = () => {};
export const cancelQuit = () => {};`,
    }));
  },
};
globalThis.__S = {
  app: appFake,
  autoUpdater,
  ipcHandlers,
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
  value: "win32",
  configurable: true,
});
Object.defineProperty(process, "execPath", {
  value: exePath,
  configurable: true,
});
const mod = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].text).toString("base64")
);

// Fresh module instance for scenarios that need their own launch state
// (relaunch capture, reconcile, feed listeners); stubPlugin and the fakes on
// globalThis.__S are shared.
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
    value: "win32",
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
  timers.push({ id, ms });
  return id;
};
globalThis.setInterval = (fn, ms, ...rest) => {
  const id = realSetInterval(fn, ms, ...rest);
  intervals.push({ id, ms });
  return id;
};

// --- run ---------------------------------------------------------------------
// A marker from the previous launch that matches the running version is an
// update/rollback relaunch: capture it before reconcile clears the file, keep
// it for this launch, and let reconcile report/clear as before.
const seedAt = Date.now() - 2000;
fs.writeFileSync(
  path.join(userDataDir, "update-pending.json"),
  JSON.stringify({ from: "1.7.3", to: "1.7.4", at: seedAt }),
);
is(
  "relaunch: pre-capture reads the pending marker",
  await (async () => {
    mod.captureUpdateRelaunch();
    return mod.updateRelaunchInfo();
  })(),
  { relaunchedForUpdate: true, at: seedAt, from: "1.7.3", to: "1.7.4" },
);
mod.startUpdateChecks();
is(
  "relaunch: reconcile clears the marker",
  fs.existsSync(path.join(userDataDir, "update-pending.json")),
  false,
);
is(
  "relaunch: launch-scoped info survives the clear and repeated reads",
  [mod.updateRelaunchInfo(), mod.updateRelaunchInfo()],
  [
    { relaunchedForUpdate: true, at: seedAt, from: "1.7.3", to: "1.7.4" },
    { relaunchedForUpdate: true, at: seedAt, from: "1.7.3", to: "1.7.4" },
  ],
);
is("feed configured at start", feedUrls.at(-1), feedUrl);

let r = await mod.setChannel("prerelease");
is(
  "upgrade relation",
  { channel: r.channel, latest: r.latest, relation: r.relation },
  {
    channel: "prerelease",
    latest: "1.7.5",
    relation: "upgrade",
  },
);
is("config persisted to prerelease", currentChannel, "prerelease");
is("autoUpdater check started for upgrade", checkCount > 0, true);
is("state carries prerelease channel", mod.updateState().channel, "prerelease");

r = await mod.setChannel("prerelease");
is("same channel is a no-op", r.relation, "same");

// now pretend we are running the prerelease 1.7.5 and switch back to main
appVersion = "1.7.5";
fs.mkdirSync(path.join(installRoot, "app-1.7.5"), { recursive: true });
feedText = releases174;
r = await mod.setChannel("main");
is(
  "rollback relation",
  { channel: r.channel, latest: r.latest, relation: r.relation },
  {
    channel: "main",
    latest: "1.7.4",
    relation: "rollback",
  },
);
is("config persisted to main", currentChannel, "main");

let state = mod.updateState();
for (
  let i = 0;
  i < 100 && !(state.phase === "downloaded" && state.rollback);
  i += 1
) {
  await new Promise((res) => setTimeout(res, 50));
  state = mod.updateState();
}
is(
  "rollback reaches downloaded",
  {
    phase: state.phase,
    latest: state.latest,
    rollback: state.rollback,
    channel: state.channel,
  },
  {
    phase: "downloaded",
    latest: "1.7.4",
    rollback: true,
    channel: "main",
  },
);

const blocked = await mod.setChannel("prerelease");
is(
  "channel lock while rollback pending",
  {
    relation: blocked.relation,
    error: blocked.error,
  },
  { relation: "error", error: "Finish the current update first" },
);

await mod.restartForUpdate();
is("restart publishes installing", mod.updateState().phase, "installing");
const rollbackMarker = JSON.parse(
  fs.readFileSync(path.join(userDataDir, "update-pending.json"), "utf8"),
);
is(
  "marker written for rollback target",
  { from: rollbackMarker.from, to: rollbackMarker.to },
  { from: "1.7.5", to: "1.7.4" },
);
is(
  "rollback marker is fresh for the next launch",
  typeof rollbackMarker.at === "number" &&
    Date.now() - rollbackMarker.at < 10000,
  true,
);
is(
  "rolled-back app dir extracted",
  fs.readFileSync(
    path.join(installRoot, "app-1.7.4", "resources", "app.asar"),
    "utf8",
  ),
  "rollback app",
);
is(
  "old app dir marked not-finished",
  fs.existsSync(path.join(installRoot, "app-1.7.5", ".not-finished")),
  true,
);
is(
  "root stub replaced",
  fs.readFileSync(path.join(installRoot, "stoat-desktop.exe"), "utf8"),
  "stub 1.7.4",
);
is(
  "local RELEASES is the target line",
  fs.readFileSync(path.join(installRoot, "packages", "RELEASES"), "utf8"),
  releases174
    .toUpperCase()
    .replace("STOAT-", "Stoat-")
    .replace("-FULL.NUPKG", "-full.nupkg"),
);
await new Promise((res) => setTimeout(res, 1400));
is(
  "relaunch goes through Update.exe",
  {
    execPath: relaunches.at(-1)?.execPath,
    args: relaunches.at(-1)?.args,
    quits: quits.length > 0,
  },
  {
    execPath: updateExePath,
    args: ["--processStart", "stoat-desktop.exe"],
    quits: true,
  },
);

// --- update:check --------------------------------------------------------------
for (const t of timers) {
  if (t.ms === 10000 || t.ms === 3000) realClearTimeout(t.id);
}
mod.registerUpdateIpc();
is(
  "the update:check handler is registered",
  ipcHandlers.has("update:check"),
  true,
);
is(
  "the update:relaunchInfo handler is registered",
  ipcHandlers.has("update:relaunchInfo"),
  true,
);
is(
  "the update:relaunchInfo handler returns the captured launch info",
  await ipcHandlers.get("update:relaunchInfo")(),
  { relaunchedForUpdate: true, at: seedAt, from: "1.7.3", to: "1.7.4" },
);
const beforeInstalling = checkCount;
await ipcHandlers.get("update:check")();
is("update:check while installing is refused", checkCount, beforeInstalling);
is(
  "update:check while installing keeps the phase",
  mod.updateState().phase,
  "installing",
);
for (const fn of listeners.get("error") ?? []) fn(new Error("feed down"));
is(
  "feed error while installing reverts to failed",
  mod.updateState().phase,
  "failed",
);
feedText = releases175;
await ipcHandlers.get("update:check")();
is("update:check asks the feed updater", checkCount, beforeInstalling + 1);
is("update:check publishes checking", mod.updateState().phase, "checking");
const realDateNow = Date.now;
let fakeNow = 1_700_000_000_000;
Date.now = () => fakeNow;
appListeners.get("browser-window-focus")();
is("focus runs a check past the throttle window", checkCount, 3);
fakeNow += 59 * 1000;
appListeners.get("browser-window-focus")();
is("focus throttle holds 59 seconds", checkCount, 3);
fakeNow += 2 * 1000;
appListeners.get("browser-window-focus")();
is("focus throttle expires at 60 seconds", checkCount, 4);
Date.now = realDateNow;
for (const fn of listeners.get("update-available") ?? []) fn();
is(
  "update-available publishes downloading",
  mod.updateState().phase,
  "downloading",
);
await ipcHandlers.get("update:check")();
is("update:check while downloading is refused", checkCount, 4);
for (const fn of listeners.get("update-downloaded") ?? []) fn({}, {}, "1.7.5");
is(
  "update-downloaded publishes downloaded",
  mod.updateState().phase,
  "downloaded",
);
await ipcHandlers.get("update:check")();
is("update:check while downloaded is refused", checkCount, 4);
is(
  "the feed updater checks every 5 minutes",
  intervals.map((i) => i.ms),
  [5 * 60 * 1000],
);

// --- reconcileLastAttempt: marker direction/equality -------------------------
async function reconcileScenario(label, version, marker) {
  const beforeTimers = timers.length;
  const beforeIntervals = intervals.length;
  appVersion = version;
  const markerFile = path.join(userDataDir, "update-pending.json");
  fs.writeFileSync(markerFile, JSON.stringify(marker));
  const scenarioMod = await loadUpdateModule(label);
  scenarioMod.startUpdateChecks();
  const state = scenarioMod.updateState();
  const markerCleared = !fs.existsSync(markerFile);
  for (const t of timers.slice(beforeTimers)) realClearTimeout(t.id);
  for (const i of intervals.slice(beforeIntervals)) clearInterval(i.id);
  return { state, markerCleared };
}

{
  const { state, markerCleared } = await reconcileScenario(
    "failed-rollback",
    "1.7.5",
    { from: "1.7.5", to: "1.7.4", at: Date.now() },
  );
  is(
    "failed rollback restart publishes failed, not updated",
    { phase: state.phase, current: state.current, latest: state.latest },
    { phase: "failed", current: "1.7.5", latest: "1.7.4" },
  );
  is("failed rollback restart clears the marker", markerCleared, true);
}

{
  const { state, markerCleared } = await reconcileScenario(
    "applied-rollback",
    "1.7.4",
    { from: "1.7.5", to: "1.7.4", at: Date.now() },
  );
  is(
    "applied rollback restart publishes updated",
    { phase: state.phase, current: state.current, latest: state.latest },
    { phase: "updated", current: "1.7.4", latest: "1.7.4" },
  );
  is("applied rollback restart clears the marker", markerCleared, true);
}

{
  const { state, markerCleared } = await reconcileScenario(
    "failed-upgrade",
    "1.7.6",
    { from: "1.7.6", to: "1.7.7", at: Date.now() },
  );
  is(
    "failed upgrade restart publishes failed",
    { phase: state.phase, current: state.current, latest: state.latest },
    { phase: "failed", current: "1.7.6", latest: "1.7.7" },
  );
  is("failed upgrade restart clears the marker", markerCleared, true);
}

{
  const { state, markerCleared } = await reconcileScenario(
    "applied-upgrade",
    "1.7.7",
    { from: "1.7.6", to: "1.7.7", at: Date.now() },
  );
  is(
    "applied upgrade restart publishes updated",
    { phase: state.phase, current: state.current, latest: state.latest },
    { phase: "updated", current: "1.7.7", latest: "1.7.7" },
  );
  is("applied upgrade restart clears the marker", markerCleared, true);
}

for (const socket of []) socket.destroy();
server.closeAllConnections?.();
await new Promise((resolve) => server.close(resolve));
fs.rmSync(tmpRoot, { recursive: true, force: true });
console.log(`update-channel: ${checks} checks OK`);
process.exit(0);
