// The startup updater's Electron orchestration (src/native/updater.ts): the
// whole module is bundled by esbuild with its electron / ./config / ./update /
// ?raw imports stubbed onto fakes, then runStartupUpdater() is exercised
// against a real local RELEASES feed and package, a fake BrowserWindow and a
// fake autoUpdater — skip gates, the uptodate and failure beats, the
// install → relaunch → quit lifecycle, and the window-cleanup guarantees
// around every path.

import { build } from "esbuild";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

let checks = 0;
const is = (label, actual, expected) => {
  assert.deepEqual(actual, expected, label);
  checks += 1;
};

const CHECKING = {
  title: "Checking for updates…",
  sub: "Reading the secure update feed",
  progress: null,
  phase: "checking",
};
const FINAL_SUBS = {
  complete: "Update complete · opening Stoat",
  uptodate: "You're up to date · opening Stoat",
  failed: "Update failed · opening current version",
};
const uptodateFinal = {
  title: "Launching Stoat",
  sub: FINAL_SUBS.uptodate,
  progress: 100,
  phase: "uptodate",
};
const completeFinal = {
  title: "Launching Stoat",
  sub: FINAL_SUBS.complete,
  progress: 100,
  phase: "launching",
};
const failedFinal = {
  title: "Launching Stoat",
  sub: FINAL_SUBS.failed,
  progress: null,
  phase: "error",
};
const UPDATER_DELAYS = [100, 400, 800, 2000, 3000, 5000, 600000];

// --- fixtures ---------------------------------------------------------------

const tmpRoot = fs.mkdtempSync(
  path.join(os.tmpdir(), "stoat-updater-electron-"),
);
const exePath = path.join(
  tmpRoot,
  "install",
  "app-1.6.77",
  "stoat-desktop.exe",
);
const updateExePath = path.join(tmpRoot, "install", "Update.exe");
const updateExeBak = updateExePath + ".bak";
fs.mkdirSync(path.dirname(exePath), { recursive: true });
fs.writeFileSync(exePath, "MZ");
fs.writeFileSync(updateExePath, "MZ");
const userDataDir = path.join(tmpRoot, "userdata");
fs.mkdirSync(userDataDir, { recursive: true });
const markerPath = path.join(userDataDir, "update-pending.json");
const errorLogPath = path.join(userDataDir, "update-error.log");
const downloadDir = path.join(userDataDir, "update-download");

const PACKAGE = Buffer.from("nupkg bytes 0123456789", "utf8");
const PKG_SHA1 = crypto.createHash("sha1").update(PACKAGE).digest("hex");
const PKG_NAME = "stoat-desktop-1.6.78-full.nupkg";
const OLD_SHA = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
const releasesOk = `${PKG_SHA1} ${PKG_NAME} ${PACKAGE.length}\n`;
const releasesUptodate = `${OLD_SHA} stoat-desktop-1.6.77-full.nupkg 20\n`;

const REAL_PLATFORM = process.platform;
Object.defineProperty(process, "platform", {
  value: "win32",
  configurable: true,
});
Object.defineProperty(process, "execPath", {
  value: exePath,
  configurable: true,
});

// --- timer tracking ---------------------------------------------------------

const liveTimers = new Set();
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
globalThis.setTimeout = (fn, ms, ...rest) => {
  const id = realSetTimeout(
    (...args) => {
      for (const entry of liveTimers) {
        if (entry._id === id) liveTimers.delete(entry);
      }
      return typeof fn === "function" ? fn(...args) : fn;
    },
    ms,
    ...rest,
  );
  const entry = { _id: id, _ms: ms, _stack: new Error("timer").stack };
  liveTimers.add(entry);
  return id;
};
globalThis.clearTimeout = (id) => {
  for (const entry of liveTimers) {
    if (entry._id === id) liveTimers.delete(entry);
  }
  return realClearTimeout(id);
};
const liveIntervals = new Set();
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
globalThis.setInterval = (fn, ms, ...rest) => {
  const id = realSetInterval(fn, ms, ...rest);
  liveIntervals.add(id);
  return id;
};
globalThis.clearInterval = (id) => {
  liveIntervals.delete(id);
  return realClearInterval(id);
};
function clearAllIntervals() {
  for (const id of [...liveIntervals]) realClearInterval(id);
  liveIntervals.clear();
}
const delayMultiset = () =>
  [...liveTimers].map((t) => t._ms).sort((a, b) => a - b);
const extrasOf = (before) => {
  const after = [...liveTimers];
  const counts = new Map();
  for (const d of before) counts.set(d, (counts.get(d) || 0) + 1);
  const extras = [];
  for (const entry of after) {
    const n = counts.get(entry._ms) || 0;
    if (n > 0) counts.set(entry._ms, n - 1);
    else extras.push(entry);
  }
  return extras;
};
function clearAllTimers() {
  for (const entry of [...liveTimers]) {
    realClearTimeout(entry._id);
    liveTimers.delete(entry);
  }
}

// --- the remote feed (UPDATE_FEED) ------------------------------------------

const feedState = { mode: "ok" };
const feedRequests = [];
const feedSockets = new Set();
const feedServer = http.createServer((req, res) => {
  feedRequests.push(req.url);
  let url = req.url;
  if (url.startsWith("/prerelease/")) url = url.slice("/prerelease".length);
  if (url.startsWith("/feed/")) url = url.slice(5);
  if (feedState.mode === "down") {
    req.socket.destroy();
    return;
  }
  if (url === "/RELEASES") {
    const body = Buffer.from(
      feedState.mode === "uptodate" ? releasesUptodate : releasesOk,
      "utf8",
    );
    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": body.length,
    });
    res.end(body);
    return;
  }
  if (url === `/${PKG_NAME}`) {
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": PACKAGE.length,
    });
    res.end(PACKAGE);
    return;
  }
  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("not found\n");
});
feedServer.on("connection", (socket) => {
  feedSockets.add(socket);
  socket.on("close", () => feedSockets.delete(socket));
});
await new Promise((resolve, reject) => {
  feedServer.once("error", reject);
  feedServer.listen(0, "127.0.0.1", () => {
    feedServer.off("error", reject);
    resolve();
  });
});
const feedBaseUrl = `http://127.0.0.1:${feedServer.address().port}`;

// --- electron fakes ----------------------------------------------------------

const createdWindows = [];
const sequence = [];
const relaunchCalls = [];
const quitCalls = [];
const exitCalls = [];
const feedUrls = [];
let checkCount = 0;
const switches = new Set();
const switchValues = new Map();
const appState = { isPackaged: true, relaunchThrows: false, version: "1.6.77" };
const stubConfig = { minimised: false, updateChannel: "main" };
const installState = { mode: "downloaded", hook: null };

function emitter() {
  const listeners = new Map();
  return {
    on(name, fn) {
      const list = listeners.get(name) ?? [];
      list.push({ fn, once: false });
      listeners.set(name, list);
    },
    once(name, fn) {
      const list = listeners.get(name) ?? [];
      list.push({ fn, once: true });
      listeners.set(name, list);
    },
    removeListener(name, fn) {
      const list = listeners.get(name) ?? [];
      for (let i = list.length - 1; i >= 0; i -= 1) {
        if (list[i].fn === fn) list.splice(i, 1);
      }
    },
    listenerCount(name) {
      return (listeners.get(name) ?? []).length;
    },
    emit(name, ...args) {
      const list = listeners.get(name) ?? [];
      for (const entry of [...list]) {
        if (entry.once) {
          const idx = list.indexOf(entry);
          if (idx !== -1) list.splice(idx, 1);
        }
        entry.fn(...args);
      }
    },
  };
}

// close() semantics for FakeWindow: delayMs null → the synchronous close
// every existing case assumes; set → Windows WM_CLOSE (close() returns while
// the window is still alive; `closed` lands delayMs later, or never when
// firesClosed is false — the close was swallowed)
const windowClose = { delayMs: null, firesClosed: true };

class FakeWindow {
  constructor(options) {
    this.options = options;
    this.events = emitter();
    this.closePrevented = 0;
    this.destroyed = false;
    this.hidden = false;
    this.shown = false;
    this.minimized = false;
    this.restored = false;
    this.focused = false;
    this.loadedUrl = null;
    this.executed = [];
    this.webContents = Object.assign(emitter(), {
      isDestroyed: () => this.destroyed,
      executeJavaScript: (code) => {
        this.executed.push(code);
        return Promise.resolve();
      },
    });
    createdWindows.push(this);
  }
  on(name, fn) {
    this.events.on(name, fn);
  }
  once(name, fn) {
    this.events.once(name, fn);
  }
  loadURL(url) {
    this.loadedUrl = url;
    setImmediate(() => {
      this.events.emit("ready-to-show");
      this.webContents.emit("did-finish-load");
    });
    return Promise.resolve();
  }
  close() {
    let prevented = false;
    this.events.emit("close", {
      preventDefault: () => {
        prevented = true;
        this.closePrevented += 1;
      },
    });
    if (prevented) return;
    if (windowClose.delayMs !== null) {
      sequence.push("window.close");
      globalThis.setTimeout(() => {
        if (windowClose.firesClosed === false) return;
        this.destroyed = true;
        this.events.emit("closed");
        sequence.push("window.closed");
      }, windowClose.delayMs);
      return;
    }
    this.destroyed = true;
    this.events.emit("closed");
    sequence.push("window.close");
  }
  hide() {
    this.hidden = true;
    sequence.push("window.hide");
  }
  destroy() {
    this.destroyed = true;
    sequence.push("window.destroy");
    this.events.emit("closed");
  }
  show() {
    this.shown = true;
  }
  focus() {
    this.focused = true;
  }
  isMinimized() {
    return this.minimized;
  }
  restore() {
    this.restored = true;
    this.minimized = false;
  }
  isDestroyed() {
    return this.destroyed;
  }
}
FakeWindow.getAllWindows = () => [];

const app = {
  get isPackaged() {
    return appState.isPackaged;
  },
  getPath(kind) {
    if (kind === "exe") return exePath;
    if (kind === "userData") return userDataDir;
    throw new Error(`unhandled getPath(${kind})`);
  },
  getVersion() {
    return appState.version;
  },
  commandLine: {
    hasSwitch: (name) => switches.has(name),
    getSwitchValue: (name) => switchValues.get(name) ?? "",
  },
  relaunch(opts) {
    relaunchCalls.push(opts);
    sequence.push("app.relaunch");
    if (appState.relaunchThrows) throw new Error("relaunch boom");
  },
  quit() {
    quitCalls.push(null);
    sequence.push("app.quit");
  },
  exit(code) {
    exitCalls.push(code);
  },
};

const autoUpdater = Object.assign(emitter(), {
  setFeedURL(opts) {
    feedUrls.push(opts.url);
  },
  checkForUpdates() {
    checkCount += 1;
    setImmediate(() => {
      installState.hook?.();
      if (installState.mode === "downloaded") {
        autoUpdater.emit("update-downloaded", {});
      } else if (installState.mode === "not-available") {
        autoUpdater.emit("update-not-available", {});
      } else {
        autoUpdater.emit("error", new Error("autoUpdater error event"));
      }
    });
  },
});

globalThis.__STOAT_STUB__ = {
  updateFeed: feedBaseUrl,
  electron: {
    app,
    autoUpdater,
    BrowserWindow: FakeWindow,
    ipcMain: { handle() {} },
    shell: {},
  },
  config: stubConfig,
};

// --- bundle the module under test -------------------------------------------

function stubPlugin() {
  const stubs = {
    "stub:electron": `const e = globalThis.__STOAT_STUB__.electron;
export const app = e.app;
export const autoUpdater = e.autoUpdater;
export const BrowserWindow = e.BrowserWindow;
export const ipcMain = e.ipcMain;
export const shell = e.shell ?? {};
`,
    "stub:config": `export const config = {
  get startMinimisedToTray() {
    return Boolean(globalThis.__STOAT_STUB__.config.minimised);
  },
  get updateChannel() {
    return globalThis.__STOAT_STUB__.config.updateChannel || "main";
  },
  set updateChannel(value) {
    globalThis.__STOAT_STUB__.config.updateChannel = value;
  },
};
`,
    "stub:update": `export const UPDATE_FEED = globalThis.__STOAT_STUB__.updateFeed;
`,
  };
  return {
    name: "stoat-electron-stubs",
    setup(build) {
      build.onResolve({ filter: /^electron$/ }, () => ({
        namespace: "stub",
        path: "stub:electron",
      }));
      build.onResolve({ filter: /^\.\/config$/ }, () => ({
        namespace: "stub",
        path: "stub:config",
      }));
      build.onResolve({ filter: /^\.\/update$/ }, () => ({
        namespace: "stub",
        path: "stub:update",
      }));
      build.onResolve({ filter: /\?raw$/ }, (args) => ({
        namespace: "stubraw",
        path: path.resolve(args.resolveDir, args.path.replace(/\?raw$/, "")),
      }));
      build.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({
        contents: stubs[args.path],
        loader: "js",
      }));
      build.onLoad({ filter: /.*/, namespace: "stubraw" }, (args) => ({
        contents: `export default ${JSON.stringify(
          fs.readFileSync(args.path, "utf8"),
        )};`,
        loader: "js",
      }));
    },
  };
}

// esbuild picks its native binary by reading process.platform, so the fake
// win32 platform must not be visible while the bundle is being built.
Object.defineProperty(process, "platform", {
  value: REAL_PLATFORM,
  configurable: true,
});
const { outputFiles } = await build({
  entryPoints: [path.join(repoRoot, "src/native/updater.ts")],
  bundle: true,
  format: "esm",
  write: false,
  platform: "node",
  target: "node20",
  plugins: [stubPlugin()],
});
Object.defineProperty(process, "platform", {
  value: "win32",
  configurable: true,
});
const {
  runStartupUpdater,
  isUpdaterActive,
  isUpdaterWindow,
  focusUpdaterWindow,
} = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].text).toString("base64")
);

// --- helpers ------------------------------------------------------------------

const parsePush = (code) =>
  JSON.parse(code.slice(code.indexOf("(") + 1, code.lastIndexOf(")")));
const statesOf = (w) => w.executed.map(parsePush);
const lastState = (w) => statesOf(w).at(-1);
const errorLogText = () =>
  fs.existsSync(errorLogPath) ? fs.readFileSync(errorLogPath, "utf8") : "";
const errorDelta = (snap) => errorLogText().slice(snap.errText.length);
const deltaLines = (text) => text.split("\n").filter(Boolean);
const decodedHtml = (w) =>
  decodeURIComponent(w.loadedUrl.slice("data:text/html;charset=utf-8,".length));

async function run() {
  const snap = {
    windows: createdWindows.length,
    reqs: feedRequests.length,
    seq: sequence.length,
    relaunch: relaunchCalls.length,
    quit: quitCalls.length,
    exit: exitCalls.length,
    feedUrl: feedUrls.length,
    check: checkCount,
    errText: errorLogText(),
    timers: delayMultiset(),
  };
  const outcome = await runStartupUpdater();
  // undici's h1 parser arms its own 3000 ms resume timer on every fetched
  // response; only the updater's own delays (minus undici internals) count.
  const extras = extrasOf(snap.timers)
    .filter((entry) => UPDATER_DELAYS.includes(entry._ms))
    .filter((entry) => !/undici/.test(entry._stack))
    .map((entry) => entry._ms);
  return { outcome, snap, extras };
}

function resetFlow() {
  Object.defineProperty(process, "platform", {
    value: "win32",
    configurable: true,
  });
  appState.isPackaged = true;
  appState.relaunchThrows = false;
  appState.version = "1.6.77";
  switches.clear();
  switchValues.clear();
  stubConfig.minimised = false;
  stubConfig.updateChannel = "main";
  fs.rmSync(markerPath, { force: true });
  if (!fs.existsSync(updateExePath) && fs.existsSync(updateExeBak)) {
    fs.renameSync(updateExeBak, updateExePath);
  }
}

async function expectSkipped(label) {
  const windowsBefore = createdWindows.length;
  const reqsBefore = feedRequests.length;
  const { outcome } = await run();
  is(`${label}: continue`, outcome, "continue");
  is(`${label}: no window`, createdWindows.length, windowsBefore);
  is(`${label}: no feed request`, feedRequests.length, reqsBefore);
}

// --- 1. skip conditions -------------------------------------------------------

resetFlow();
Object.defineProperty(process, "platform", {
  value: "linux",
  configurable: true,
});
await expectSkipped("skip: non-win32 platform");
Object.defineProperty(process, "platform", {
  value: "win32",
  configurable: true,
});

resetFlow();
appState.isPackaged = false;
await expectSkipped("skip: unpackaged");

resetFlow();
switches.add("hidden");
await expectSkipped("skip: --hidden");

resetFlow();
switches.add("skip-updater");
await expectSkipped("skip: --skip-updater");

resetFlow();
stubConfig.minimised = true;
await expectSkipped("skip: startMinimisedToTray");

resetFlow();
fs.renameSync(updateExePath, updateExeBak);
await expectSkipped("skip: portable build (no Update.exe)");

resetFlow();
fs.writeFileSync(
  markerPath,
  JSON.stringify({ from: "1.6.77", to: "1.6.77", at: 0 }),
);
await expectSkipped("skip: marker already applied");

resetFlow();
appState.version = "1.7.7";
fs.writeFileSync(
  markerPath,
  JSON.stringify({ from: "1.7.6", to: "1.7.7", at: 0 }),
);
await expectSkipped("skip: applied upgrade marker");

resetFlow();
appState.version = "1.7.4";
fs.writeFileSync(
  markerPath,
  JSON.stringify({ from: "1.7.5", to: "1.7.4", at: 0 }),
);
await expectSkipped("skip: applied rollback marker");

resetFlow();
appState.version = "1.7.5";
fs.writeFileSync(
  markerPath,
  JSON.stringify({ from: "1.7.5", to: "1.7.4", at: 0 }),
);
{
  const { outcome, snap, extras } = await run();
  const w = createdWindows.at(-1);
  is("failed rollback marker: outcome", outcome, "continue");
  is(
    "failed rollback marker: window opened",
    createdWindows.length,
    snap.windows + 1,
  );
  is("failed rollback marker: feed requested", feedRequests.slice(snap.reqs), [
    "/RELEASES",
  ]);
  is("failed rollback marker: states", statesOf(w), [CHECKING, uptodateFinal]);
  is("failed rollback marker: no timers", extras, []);
  clearAllTimers();
}

resetFlow();
appState.version = "1.7.6";
fs.writeFileSync(
  markerPath,
  JSON.stringify({ from: "1.7.6", to: "1.7.7", at: 0 }),
);
{
  const { outcome, snap, extras } = await run();
  const w = createdWindows.at(-1);
  is("failed upgrade marker: outcome", outcome, "continue");
  is(
    "failed upgrade marker: window opened",
    createdWindows.length,
    snap.windows + 1,
  );
  is("failed upgrade marker: feed requested", feedRequests.slice(snap.reqs), [
    "/RELEASES",
  ]);
  is("failed upgrade marker: states", statesOf(w), [CHECKING, uptodateFinal]);
  is("failed upgrade marker: no timers", extras, []);
  clearAllTimers();
}

// --- 2. feed says up to date --------------------------------------------------

resetFlow();
feedState.mode = "uptodate";
{
  const { outcome, snap, extras } = await run();
  const w = createdWindows.at(-1);
  is("uptodate: outcome", outcome, "continue");
  is("uptodate: window title", w.options.title, "Stoat Updater");
  is("uptodate: frameless", w.options.frame, false);
  is("uptodate: shown", w.shown, true);
  is("uptodate: destroyed", w.destroyed, true);
  is("uptodate: data url", w.loadedUrl.startsWith("data:text/html"), true);
  is(
    "uptodate: html defines the state hook",
    decodedHtml(w).includes("window.__setUpdaterState"),
    true,
  );
  is("uptodate: states", statesOf(w), [CHECKING, uptodateFinal]);
  is("uptodate: feed requests", feedRequests.slice(snap.reqs), ["/RELEASES"]);
  is("uptodate: no marker", fs.existsSync(markerPath), false);
  is("uptodate: no error log", errorDelta(snap), "");
  is("uptodate: no timers", extras, []);
  clearAllTimers();
}

// --- 3. feed unreachable -------------------------------------------------------

resetFlow();
feedState.mode = "down";
{
  const warns = [];
  const realWarn = console.warn;
  console.warn = (...args) => warns.push(args.join(" "));
  const { outcome, snap, extras } = await run();
  console.warn = realWarn;
  const w = createdWindows.at(-1);
  is("feed down: outcome", outcome, "continue");
  is("feed down: one warning", warns.length, 1);
  is("feed down: warning prefix", warns[0].startsWith("updater: "), true);
  is("feed down: one error line", deltaLines(errorDelta(snap)).length, 1);
  is("feed down: error line", / error: /.test(errorDelta(snap)), true);
  is("feed down: states", statesOf(w), [CHECKING, failedFinal]);
  is("feed down: destroyed", w.destroyed, true);
  is("feed down: no timers", extras, []);
  clearAllTimers();
}

// --- 4. update available --------------------------------------------------------

resetFlow();
feedState.mode = "ok";
installState.mode = "downloaded";
fs.mkdirSync(downloadDir, { recursive: true });
fs.writeFileSync(path.join(downloadDir, "stale-old.nupkg"), "stale");
{
  const { outcome, snap, extras } = await run();
  const w = createdWindows.at(-1);
  is("update: outcome", outcome, "exit");
  is("update: shown", w.shown, true);
  is("update: destroyed", w.destroyed, true);
  is("update: data url", w.loadedUrl.startsWith("data:text/html"), true);
  is(
    "update: html defines the state hook",
    decodedHtml(w).includes("window.__setUpdaterState"),
    true,
  );
  is("update: first state", statesOf(w)[0], CHECKING);
  is("update: final state", lastState(w), completeFinal);
  is("update: feed requests", feedRequests.slice(snap.reqs), [
    "/RELEASES",
    `/${PKG_NAME}`,
  ]);
  const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
  is("update: marker from", marker.from, "1.6.77");
  is("update: marker to", marker.to, "1.6.78");
  is("update: marker at", typeof marker.at, "number");
  is(
    "update: startup relaunch marker is fresh for the next launch",
    Date.now() - marker.at >= 0 && Date.now() - marker.at < 10000,
    true,
  );
  is("update: relaunch", relaunchCalls.slice(snap.relaunch), [
    {
      execPath: updateExePath,
      args: ["--processStart", "stoat-desktop.exe"],
    },
  ]);
  is("update: quit", quitCalls.length - snap.quit, 1);
  is("update: no exit yet", exitCalls.length - snap.exit, 0);
  is("update: sequence", sequence.slice(snap.seq), [
    "app.relaunch",
    "window.hide",
    "window.close",
    "app.quit",
  ]);
  is("update: download dir cleaned", fs.readdirSync(downloadDir), []);
  is(
    "update: autoUpdater listeners detached",
    [
      autoUpdater.listenerCount("update-downloaded"),
      autoUpdater.listenerCount("error"),
      autoUpdater.listenerCount("update-not-available"),
    ],
    [0, 0, 0],
  );
  is(
    "update: webContents listeners detached",
    w.webContents.listenerCount("did-finish-load"),
    0,
  );
  const feedUrlDelta = feedUrls.slice(snap.feedUrl);
  is("update: one feed url", feedUrlDelta.length, 1);
  is(
    "update: feed url is loopback",
    /^http:\/\/127\.0\.0\.1:\d+$/.test(feedUrlDelta[0]),
    true,
  );
  is("update: check count", checkCount - snap.check, 1);
  is("update: timers", extras, [2000]);
  clearAllTimers();
}

// --- 5a. Update.exe vanishes before relaunch -----------------------------------

resetFlow();
feedState.mode = "ok";
installState.mode = "downloaded";
installState.hook = () => fs.renameSync(updateExePath, updateExeBak);
{
  const { outcome, snap, extras } = await run();
  installState.hook = null;
  const w = createdWindows.at(-1);
  is("relaunch gone: outcome", outcome, "continue");
  is("relaunch gone: no relaunch", relaunchCalls.length - snap.relaunch, 0);
  is("relaunch gone: marker absent", fs.existsSync(markerPath), false);
  is("relaunch gone: no quit", quitCalls.length - snap.quit, 0);
  is("relaunch gone: sequence", sequence.slice(snap.seq), [
    "window.hide",
    "window.close",
  ]);
  is(
    "relaunch gone: error line",
    /relaunch impossible for stoat-desktop-1\.6\.78-full\.nupkg \(1\.6\.78\): no Update\.exe/.test(
      errorDelta(snap),
    ),
    true,
  );
  is("relaunch gone: failed final", lastState(w), failedFinal);
  is("relaunch gone: dir cleaned", fs.readdirSync(downloadDir), []);
  is("relaunch gone: no timers", extras, []);
  clearAllTimers();
}

// --- 5b. app.relaunch throws ------------------------------------------------------

resetFlow();
feedState.mode = "ok";
installState.mode = "downloaded";
appState.relaunchThrows = true;
{
  const { outcome, snap, extras } = await run();
  appState.relaunchThrows = false;
  const w = createdWindows.at(-1);
  is("relaunch throws: outcome", outcome, "continue");
  is(
    "relaunch throws: relaunch recorded",
    relaunchCalls.length - snap.relaunch,
    1,
  );
  is("relaunch throws: marker erased", fs.existsSync(markerPath), false);
  is("relaunch throws: no quit", quitCalls.length - snap.quit, 0);
  is("relaunch throws: sequence", sequence.slice(snap.seq), [
    "app.relaunch",
    "window.hide",
    "window.close",
  ]);
  is(
    "relaunch throws: error line",
    /relaunch failed after install of/.test(errorDelta(snap)),
    true,
  );
  is("relaunch throws: failed final", lastState(w), failedFinal);
  is("relaunch throws: dir cleaned", fs.readdirSync(downloadDir), []);
  is("relaunch throws: no timers", extras, []);
  clearAllTimers();
}

// --- 6a. feed changed under us: not available --------------------------------------

resetFlow();
feedState.mode = "ok";
installState.mode = "not-available";
{
  const { outcome, snap, extras } = await run();
  const w = createdWindows.at(-1);
  is("not-available: outcome", outcome, "continue");
  is("not-available: uptodate final", lastState(w), uptodateFinal);
  is("not-available: no error log", errorDelta(snap), "");
  is("not-available: no quit", quitCalls.length - snap.quit, 0);
  is("not-available: no timers", extras, []);
  clearAllTimers();
}

// --- 6b. autoUpdater error event -----------------------------------------------------

resetFlow();
feedState.mode = "ok";
installState.mode = "error";
{
  const { outcome, snap, extras } = await run();
  const w = createdWindows.at(-1);
  is("install error: outcome", outcome, "continue");
  is("install error: one error line", deltaLines(errorDelta(snap)).length, 1);
  is(
    "install error: error line",
    /install error for/.test(errorDelta(snap)),
    true,
  );
  is("install error: failed final", lastState(w), failedFinal);
  is("install error: no quit", quitCalls.length - snap.quit, 0);
  is("install error: no timers", extras, []);
  clearAllTimers();
}

// --- 7. lifecycle: close guard, focus, cleanup ----------------------------------------

resetFlow();
feedState.mode = "ok";
installState.mode = "downloaded";
const probes = [];
const focusProbe = [];
installState.hook = () => {
  const w = createdWindows.at(-1);
  w.minimized = true;
  w.close();
  probes.push({
    active: isUpdaterActive(),
    isW: isUpdaterWindow(w),
    isNull: isUpdaterWindow(null),
    destroyed: w.isDestroyed(),
    prevented: w.closePrevented,
  });
  focusUpdaterWindow();
  focusProbe.push({
    restored: w.restored,
    minimized: w.minimized,
    shown: w.shown,
    focused: w.focused,
  });
};
{
  const { outcome, snap, extras } = await run();
  installState.hook = null;
  const w = createdWindows.at(-1);
  is("lifecycle: probe", probes, [
    {
      active: true,
      isW: true,
      isNull: false,
      destroyed: false,
      prevented: 1,
    },
  ]);
  is("lifecycle: focus probe", focusProbe, [
    {
      restored: true,
      minimized: false,
      shown: true,
      focused: true,
    },
  ]);
  is("lifecycle: outcome", outcome, "exit");
  is("lifecycle: inactive after run", isUpdaterActive(), false);
  is("lifecycle: window detached", isUpdaterWindow(w), false);
  is(
    "lifecycle: webContents listeners detached",
    w.webContents.listenerCount("did-finish-load"),
    0,
  );
  is(
    "lifecycle: autoUpdater listeners detached",
    [
      autoUpdater.listenerCount("update-downloaded"),
      autoUpdater.listenerCount("error"),
      autoUpdater.listenerCount("update-not-available"),
    ],
    [0, 0, 0],
  );
  is("lifecycle: destroyed", w.destroyed, true);
  is("lifecycle: sequence", sequence.slice(snap.seq), [
    "app.relaunch",
    "window.hide",
    "window.close",
    "app.quit",
  ]);
  is(
    "lifecycle: marker to",
    JSON.parse(fs.readFileSync(markerPath, "utf8")).to,
    "1.6.78",
  );
  is("lifecycle: timers", extras, [2000]);
  clearAllTimers();
}

// --- 8. startup feed override ------------------------------------------------

resetFlow();
feedState.mode = "ok";
installState.mode = "downloaded";
switchValues.set("updater-feed", `${feedBaseUrl}/feed`);
{
  const { outcome, snap, extras } = await run();
  clearAllTimers();
  is("feed override: outcome", outcome, "exit");
  is("feed override: feed requests", feedRequests.slice(snap.reqs), [
    "/feed/RELEASES",
    `/feed/${PKG_NAME}`,
  ]);
  is(
    "feed override: marker to",
    JSON.parse(fs.readFileSync(markerPath, "utf8")).to,
    "1.6.78",
  );
  is("feed override: relaunch", relaunchCalls.length - snap.relaunch, 1);
  is("feed override: timers", extras, [2000]);
}

resetFlow();
feedState.mode = "ok";
installState.mode = "downloaded";
switchValues.set("updater-feed", `${feedBaseUrl}/feed/`);
{
  const { outcome, snap, extras } = await run();
  clearAllTimers();
  is("feed override slash: outcome", outcome, "exit");
  is("feed override slash: feed requests", feedRequests.slice(snap.reqs), [
    "/feed/RELEASES",
    `/feed/${PKG_NAME}`,
  ]);
  is(
    "feed override slash: marker to",
    JSON.parse(fs.readFileSync(markerPath, "utf8")).to,
    "1.6.78",
  );
  is("feed override slash: timers", extras, [2000]);
}

resetFlow();
feedState.mode = "ok";
installState.mode = "downloaded";
switchValues.set("updater-feed", "file:///srv/feed");
{
  const warns = [];
  const realWarn = console.warn;
  console.warn = (...args) => warns.push(args.join(" "));
  const { outcome, snap, extras } = await run();
  console.warn = realWarn;
  clearAllTimers();
  is("feed override invalid: outcome", outcome, "exit");
  is("feed override invalid: feed requests", feedRequests.slice(snap.reqs), [
    "/RELEASES",
    `/${PKG_NAME}`,
  ]);
  is("feed override invalid: warnings", warns.length, 2);
  is(
    "feed override invalid: warning",
    warns[0],
    'updater: --updater-feed "file:///srv/feed" is not an http(s) origin — using the default feed',
  );
  is("feed override invalid: timers", extras, [2000]);
}

// --- 9. background feed ------------------------------------------------------

// the data-URL import is cached by URL, and update.ts guards its feed against
// a second startUpdateChecks call — the banner keeps every bundle's text (and
// therefore its module instance) distinct per case
let bundleSeq = 0;
async function bundleUpdateModule() {
  Object.defineProperty(process, "platform", {
    value: REAL_PLATFORM,
    configurable: true,
  });
  const { outputFiles } = await build({
    entryPoints: [path.join(repoRoot, "src/native/update.ts")],
    banner: { js: `// feed case ${bundleSeq++}` },
    bundle: true,
    format: "esm",
    write: false,
    platform: "node",
    target: "node20",
    plugins: [stubPlugin()],
  });
  Object.defineProperty(process, "platform", {
    value: "win32",
    configurable: true,
  });
  return await import(
    "data:text/javascript;base64," +
      Buffer.from(outputFiles[0].text).toString("base64")
  );
}

resetFlow();
{
  const mod = await bundleUpdateModule();
  const before = feedUrls.length;
  mod.startUpdateChecks();
  is("background feed: default", feedUrls.slice(before), [mod.UPDATE_FEED]);
  clearAllTimers();
  clearAllIntervals();
}

resetFlow();
{
  const mod = await bundleUpdateModule();
  switchValues.set("updater-feed", `${feedBaseUrl}/feed`);
  const before = feedUrls.length;
  mod.startUpdateChecks();
  is("background feed: override", feedUrls.slice(before), [
    `${feedBaseUrl}/feed`,
  ]);
  switchValues.clear();
  clearAllTimers();
  clearAllIntervals();
}

resetFlow();
{
  const mod = await bundleUpdateModule();
  switchValues.set("updater-feed", "file:///srv/feed");
  const warns = [];
  const realWarn = console.warn;
  console.warn = (...args) => warns.push(args.join(" "));
  const before = feedUrls.length;
  mod.startUpdateChecks();
  console.warn = realWarn;
  is("background feed: invalid", feedUrls.slice(before), [mod.UPDATE_FEED]);
  is("background feed: invalid warning", warns, [
    'updater: --updater-feed "file:///srv/feed" is not an http(s) origin — using the default feed',
  ]);
  clearAllTimers();
  clearAllIntervals();
}

resetFlow();
{
  const mod = await bundleUpdateModule();
  stubConfig.updateChannel = "prerelease";
  const before = feedUrls.length;
  mod.startUpdateChecks();
  is("background feed: prerelease channel", feedUrls.slice(before), [
    `${mod.UPDATE_FEED}/prerelease`,
  ]);
  clearAllTimers();
  clearAllIntervals();
}

// --- 10. async window close (Windows WM_CLOSE) --------------------------------

// Windows close() posts WM_CLOSE and returns while the native window is still
// visible. runStartupUpdater() must not return until the window is really
// gone (hidden, closed, `closed` awaited and bounded) — main.ts creates the
// main window the moment it does.
{
  resetFlow();
  feedState.mode = "uptodate";
  windowClose.delayMs = 50;
  {
    const { outcome, snap, extras } = await run();
    windowClose.delayMs = null;
    const w = createdWindows.at(-1);
    sequence.push("resolved");
    is("async close: sequence", sequence.slice(snap.seq), [
      "window.hide",
      "window.close",
      "window.closed",
      "resolved",
    ]);
    is("async close: hidden", w.hidden, true);
    is("async close: destroyed", w.destroyed, true);
    is("async close: outcome", outcome, "continue");
    is("async close: no timers", extras, []);
    clearAllTimers();
  }
}

{
  resetFlow();
  feedState.mode = "uptodate";
  windowClose.delayMs = 50;
  windowClose.firesClosed = false;
  {
    const { outcome, snap, extras } = await run();
    windowClose.delayMs = null;
    windowClose.firesClosed = true;
    const w = createdWindows.at(-1);
    sequence.push("resolved");
    is("fallback close: sequence", sequence.slice(snap.seq), [
      "window.hide",
      "window.close",
      "window.destroy",
      "resolved",
    ]);
    is("fallback close: hidden", w.hidden, true);
    is("fallback close: destroyed", w.destroyed, true);
    is("fallback close: outcome", outcome, "continue");
    is("fallback close: no timers", extras, []);
    clearAllTimers();
  }
}

{
  resetFlow();
  feedState.mode = "uptodate";
  windowClose.delayMs = 50;
  const focusProbe = [];
  const realClose = FakeWindow.prototype.close;
  FakeWindow.prototype.close = function (...args) {
    realClose.apply(this, args);
    if (this.destroyed) return;
    this.minimized = true;
    focusUpdaterWindow();
    focusProbe.push({
      restored: this.restored,
      minimized: this.minimized,
      focused: this.focused,
    });
  };
  const { outcome } = await run();
  FakeWindow.prototype.close = realClose;
  is("async focus: probe", focusProbe, [
    { restored: false, minimized: true, focused: false },
  ]);
  is("async focus: outcome", outcome, "continue");
  clearAllTimers();
}

// --- startup updater: prerelease channel -----------------------------------------------
{
  resetFlow();
  feedState.mode = "uptodate";
  stubConfig.updateChannel = "prerelease";
  const { outcome, snap, extras } = await run();
  is("startup channel: outcome", outcome, "continue");
  is("startup channel: prerelease RELEASES requested", feedRequests.slice(snap.reqs), [
    "/prerelease/RELEASES",
  ]);
  is("startup channel: no timers", extras, []);
  clearAllTimers();
}

// --- update relaunch launch info ---------------------------------------------------------
resetFlow();
{
  const mod = await bundleUpdateModule();
  is("relaunch info: no marker", mod.updateRelaunchInfo(), {
    relaunchedForUpdate: false,
  });
}

resetFlow();
{
  fs.writeFileSync(
    markerPath,
    JSON.stringify({
      from: "1.6.76",
      to: "1.6.77",
      at: Date.now() - 1000,
    }),
  );
  const mod = await bundleUpdateModule();
  const info = mod.updateRelaunchInfo();
  is("relaunch info: fresh marker flag", info.relaunchedForUpdate, true);
  is("relaunch info: fresh marker version", info.to, "1.6.77");
  is("relaunch info: fresh marker from", info.from, "1.6.76");
  is(
    "relaunch info: fresh marker kept before reconcile",
    fs.existsSync(markerPath),
    true,
  );
  mod.captureUpdateRelaunch();
  is("relaunch info: launch-scoped", mod.updateRelaunchInfo(), info);
}

resetFlow();
{
  fs.writeFileSync(
    markerPath,
    JSON.stringify({
      from: "1.6.76",
      to: "1.6.77",
      at: Date.now() - 11 * 60 * 1000,
    }),
  );
  const mod = await bundleUpdateModule();
  is("relaunch info: stale marker", mod.updateRelaunchInfo(), {
    relaunchedForUpdate: false,
  });
}

resetFlow();
{
  fs.writeFileSync(
    markerPath,
    JSON.stringify({
      from: "1.6.76",
      to: "1.9.9",
      at: Date.now() - 1000,
    }),
  );
  const mod = await bundleUpdateModule();
  is("relaunch info: other version marker", mod.updateRelaunchInfo(), {
    relaunchedForUpdate: false,
  });
}

// --- cleanup -----------------------------------------------------------------------------

for (const socket of feedSockets) socket.destroy();
feedSockets.clear();
feedServer.closeAllConnections?.();
await new Promise((resolve) => feedServer.close(resolve));
fs.rmSync(tmpRoot, { recursive: true, force: true });

console.log(`updater-electron: ${checks} checks OK`);
