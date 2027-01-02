// The elevation-warning quit path in src/main.ts: main.ts is bundled by esbuild
// with its electron / native-module / squirrel imports stubbed onto fakes, then
// the "ready" event is emitted to boot the app against a fake BrowserWindow and
// a fake app, and the elevation dialog's "Quit now" is exercised — the dialog
// shows once per launch (isElevated() → "yes"), and "Quit now" must quit the app
// even while Squirrel is applying an update. That second case is the regression:
// the dialog used to call raw app.quit(), which re-entered the before-quit hold
// (main.ts "hold a quit while Squirrel is applying a package") — the hold
// swallowed the quit, hid the window and deferred it to the install-settles
// callback, so a "Quit now" during an update left a hidden window the user could
// not see and the process would not die until the 3-minute cap (or the settle
// callback) fired. quitApp() closes the window first, so window-all-closed drives
// the quit and the hold only defers its final step.
//
// Scenarios: "Continue anyway" shows the dialog with the documented buttons and
// leaves the window up and the app running; "Quit now" with no update installing
// destroys the window and exits through the quit path (not app.exit); "Quit now"
// while an update is installing destroys the window (the regression assertion —
// pre-fix the window stayed alive and hidden), arms the settle callback and the
// 3-minute cap, and only exits once the install settles; and a launch that loses
// the single-instance lock while its argv carries --stoat-update-relaunch (the
// AppImage updater spawns the new build before this process lets go of the lock)
// retries until the lock frees up and then becomes the primary, while a lost lock
// without that flag still quits at once; and a relaunch whose retry wins the lock
// after electron already emitted "ready" still becomes the primary.

import { build } from "esbuild";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

let checks = 0;
const is = (label, actual, expected) => {
  assert.deepEqual(actual, expected, label);
  checks += 1;
};

const DEFAULT_STATE = {
  x: 0,
  y: 0,
  width: 1280,
  height: 720,
  isMaximised: false,
};

// --- fixtures ------------------------------------------------------------------

const tmpRoot = fs.mkdtempSync(
  path.join(os.tmpdir(), "stoat-main-elevation-quit-"),
);
const createdWindows = [];
const switches = new Set();
const quitState = { quitting: false };
const updateState = { installing: false, onQuitReady: null };
const dialogState = { response: 0, calls: 0, options: null };
const appState = {
  isQuitting: false,
  exited: false,
  exitCode: null,
  exitedByExit: false,
  windows: [],
};
const configState = {
  hardwareAcceleration: true,
  firstLaunch: false,
  startMinimisedToTray: false,
  customFrame: false,
  minimiseToTray: true,
  spellchecker: true,
  syncs: 0,
  windowState: { ...DEFAULT_STATE },
};

const win = () => createdWindows.at(-1);

function resetLaunch() {
  appState.windows.length = 0;
  appState.isQuitting = false;
  appState.exited = false;
  appState.exitCode = null;
  appState.exitedByExit = false;
  quitState.quitting = false;
  updateState.installing = false;
  updateState.onQuitReady = null;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

const appEvents = emitter();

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
  liveTimers.add({ _id: id, _ms: ms });
  return id;
};
globalThis.clearTimeout = (id) => {
  for (const entry of liveTimers) {
    if (entry._id === id) liveTimers.delete(entry);
  }
  return realClearTimeout(id);
};
const delayMultiset = () =>
  [...liveTimers].map((t) => t._ms).sort((a, b) => a - b);
function clearAllTimers() {
  for (const entry of [...liveTimers]) {
    realClearTimeout(entry._id);
    liveTimers.delete(entry);
  }
}

// --- fakes ----------------------------------------------------------------------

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

function notifyAndShutdown() {
  let prevented = false;
  appEvents.emit("will-quit", {
    preventDefault: () => {
      prevented = true;
    },
  });
  if (prevented) {
    appState.isQuitting = false;
    return;
  }
  appState.exited = true;
}

function removeWindow(w) {
  const idx = appState.windows.indexOf(w);
  if (idx === -1) return;
  appState.windows.splice(idx, 1);
  if (appState.windows.length === 0) appEvents.emit("window-all-closed");
  if (appState.windows.length === 0 && appState.isQuitting) {
    notifyAndShutdown();
  }
}

class FakeWindow {
  constructor(options) {
    this.options = options;
    this.events = emitter();
    this.normal = {
      x: 0,
      y: 0,
      width: options.width ?? 1280,
      height: options.height ?? 720,
    };
    this.maximized = false;
    this.minimized = false;
    this.shown = false;
    this.focused = false;
    this.destroyed = false;
    this.restoreCalls = 0;
    this.loadedUrl = null;
    this.webContents = Object.assign(emitter(), {
      sent: [],
      send(channel) {
        this.sent.push(channel);
      },
      reload() {},
      setZoomLevel() {},
      getZoomLevel: () => 0,
      session: {
        addWordToSpellCheckerDictionary: () => Promise.resolve(),
      },
    });
    createdWindows.push(this);
    appState.windows.push(this);
    this.events.on("closed", () => removeWindow(this));
  }
  static getAllWindows() {
    return appState.windows.filter((w) => !w.isDestroyed());
  }
  static fromWebContents() {
    return undefined;
  }
  on(name, fn) {
    this.events.on(name, fn);
  }
  once(name, fn) {
    this.events.once(name, fn);
  }
  setMenu() {}
  setPosition(x, y) {
    this.normal.x = x;
    this.normal.y = y;
    this.events.emit("moved");
  }
  setSize(width, height) {
    this.normal.width = width;
    this.normal.height = height;
    this.events.emit("resized");
  }
  maximize() {
    if (!this.shown) this.show();
    if (!this.maximized) {
      this.maximized = true;
      this.events.emit("maximize");
    }
  }
  unmaximize() {
    if (this.maximized) {
      this.maximized = false;
      this.events.emit("unmaximize");
    }
  }
  getPosition() {
    return this.maximized ? [0, 0] : [this.normal.x, this.normal.y];
  }
  getSize() {
    return this.maximized
      ? [1920, 1080]
      : [this.normal.width, this.normal.height];
  }
  getNormalBounds() {
    return { ...this.normal };
  }
  restore() {
    this.restoreCalls += 1;
    this.minimized = false;
    if (this.maximized) this.unmaximize();
  }
  show() {
    this.shown = true;
  }
  hide() {
    this.shown = false;
  }
  focus() {
    this.focused = true;
  }
  minimize() {
    this.minimized = true;
  }
  close() {
    let prevented = false;
    this.events.emit("close", {
      preventDefault: () => {
        prevented = true;
      },
    });
    if (!prevented) {
      this.destroyed = true;
      this.events.emit("closed");
    }
  }
  isDestroyed() {
    return this.destroyed;
  }
  loadURL(url) {
    this.loadedUrl = url;
    return Promise.resolve();
  }
  isMinimized() {
    return this.minimized;
  }
  isMaximized() {
    return this.maximized;
  }
}

// Every requestSingleInstanceLock() attempt, answered from a queue of booleans.
// An empty queue means the lock is free; a queued false makes the attempt fail,
// which is what the update relaunch retries.
const lockState = { calls: 0, queue: null };

// Whether the fake app considers electron ready. The relaunch retry resolves
// from a promise that settles ~250 ms after import — after Electron already
// emitted "ready" — so the flag lets one scenario import with the app already
// ready and "ready" never emitted again.
const readyFlag = { isReady: false };

const app = {
  commandLine: {
    appendSwitch: (name) => switches.add(name),
    hasSwitch: (name) => switches.has(name),
    getSwitchValue: () => "",
  },
  disableHardwareAcceleration() {},
  on(name, fn) {
    appEvents.on(name, fn);
  },
  requestSingleInstanceLock() {
    lockState.calls += 1;
    if (lockState.queue === null) return true;
    const next = lockState.queue.shift();
    return next === undefined ? false : Boolean(next);
  },
  setDesktopName() {},
  isReady: () => readyFlag.isReady,
  isPackaged: false,
  quit() {
    if (appState.isQuitting) return;
    appState.isQuitting = true;
    let prevented = false;
    appEvents.emit("before-quit", {
      preventDefault: () => {
        prevented = true;
      },
    });
    if (prevented) {
      appState.isQuitting = false;
      return;
    }
    if (appState.windows.length === 0) {
      notifyAndShutdown();
      return;
    }
    for (const w of [...appState.windows]) w.close();
  },
  exit(code) {
    appState.exited = true;
    appState.exitCode = code;
    appState.exitedByExit = true;
  },
};

const dialog = {
  showMessageBox(options) {
    dialogState.options = options;
    dialogState.calls += 1;
    return Promise.resolve({ response: dialogState.response });
  },
};

class Menu {
  constructor() {
    this.items = [];
  }
  append(item) {
    this.items.push(item);
  }
  popup() {}
}

class MenuItem {
  constructor(options) {
    Object.assign(this, options);
  }
}

const ipcMain = { on() {}, once() {}, handle() {} };
const nativeImage = {
  createFromDataURL: (dataUrl) => ({ dataUrl }),
};
const session = {
  defaultSession: { setDisplayMediaRequestHandler() {} },
};
const desktopCapturer = { getSources: async () => [] };
const clipboard = { writeText() {} };
const shell = { openExternal() {} };
const screen = {
  getDisplayNearestPoint: () => ({
    workArea: { x: 0, y: 0, width: 1920, height: 1080 },
  }),
  getPrimaryDisplay: () => ({
    workArea: { x: 0, y: 0, width: 1920, height: 1080 },
  }),
};

globalThis.__STOAT_STUB__ = {
  electron: {
    app,
    BrowserWindow: FakeWindow,
    Menu,
    MenuItem,
    clipboard,
    desktopCapturer,
    dialog,
    ipcMain,
    nativeImage,
    screen,
    session,
    shell,
  },
  config: configState,
  quitState,
  updateState,
};

// --- bundle the modules under test ---------------------------------------------

const STUBS = new Set([
  "autoLaunch",
  "badges",
  "config",
  "deepLink",
  "discordRpc",
  "elevation",
  "idle",
  "startupLog",
  "tray",
  "update",
  "updater",
  "virtualMic",
  "voiceKeys",
  "quitState",
  "shareAudio",
  "winpid",
]);

function stubPlugin() {
  const stubs = {
    "stub:electron": `const e = globalThis.__STOAT_STUB__.electron;
export const app = e.app;
export const BrowserWindow = e.BrowserWindow;
export const Menu = e.Menu;
export const MenuItem = e.MenuItem;
export const clipboard = e.clipboard;
export const desktopCapturer = e.desktopCapturer;
export const dialog = e.dialog;
export const ipcMain = e.ipcMain;
export const nativeImage = e.nativeImage;
export const screen = e.screen;
export const session = e.session;
export const shell = e.shell;
`,
    "stub:squirrel": `export default false;
`,
    "stub:asset": `export default "data:image/png;base64,AA==";
`,
    "stub:config": `export const config = {
  get hardwareAcceleration() {
    return globalThis.__STOAT_STUB__.config.hardwareAcceleration;
  },
  get firstLaunch() {
    return globalThis.__STOAT_STUB__.config.firstLaunch;
  },
  get startMinimisedToTray() {
    return globalThis.__STOAT_STUB__.config.startMinimisedToTray;
  },
  get customFrame() {
    return globalThis.__STOAT_STUB__.config.customFrame;
  },
  get minimiseToTray() {
    return globalThis.__STOAT_STUB__.config.minimiseToTray;
  },
  get spellchecker() {
    return globalThis.__STOAT_STUB__.config.spellchecker;
  },
  set spellchecker(value) {
    globalThis.__STOAT_STUB__.config.spellchecker = value;
  },
  get windowState() {
    return globalThis.__STOAT_STUB__.config.windowState;
  },
  set windowState(value) {
    globalThis.__STOAT_STUB__.config.windowState = value;
  },
  sync() {
    globalThis.__STOAT_STUB__.config.syncs += 1;
  },
};
`,
    "stub:quitState": `export function isQuitting() {
  return Boolean(globalThis.__STOAT_STUB__.quitState.quitting);
}
export function beginQuit() {
  globalThis.__STOAT_STUB__.quitState.quitting = true;
}
export function cancelQuit() {
  globalThis.__STOAT_STUB__.quitState.quitting = false;
}
`,
    "stub:tray": `export const initTray = () => {};
export const refreshTrayMenu = () => {};
export const updateTrayMenu = () => {};
`,
    "stub:virtualMic": `export const startVirtualMic = async () => {};
export const destroyVirtualMic = async () => {};
export const initVirtualMic = () => {};
`,
    "stub:voiceKeys": `export const destroyVoiceKeys = async () => {};
`,
    "stub:shareAudio": `export const shareAudioFor = (id, options) => ({
  id,
  kind: "none",
  device: null,
  options,
});
export const windowsBuildNumber = () => 0;
`,
    "stub:winpid": `export const pidOfWindow = () => 0;
`,
    "stub:deepLink": `export const findDeepLink = () => undefined;
export const openDeepLink = () => {};
export const registerProtocol = () => {};
export const initDeepLinks = () => {};
`,
    "stub:startupLog": `export const writeStartupLog = async () => {};
`,
    "stub:elevation": `export const isElevated = () => Promise.resolve("yes");
`,
    "stub:updater": `export const isUpdaterActive = () => false;
export const focusUpdaterWindow = () => {};
export const isUpdaterWindow = () => false;
export const runStartupUpdater = () => Promise.resolve("continue");
`,
    "stub:update": `export const isInstallingUpdate = () =>
  Boolean(globalThis.__STOAT_STUB__.updateState.installing);
export const registerUpdateIpc = () => {};
export const startUpdateChecks = () => {};
export const captureUpdateRelaunch = () => {};
export const whenInstallSettles = (cb) => {
  globalThis.__STOAT_STUB__.updateState.onQuitReady = cb;
};
`,
    "stub:badges": `export const setBadgeCount = () => {};
export const initBadges = () => {};
`,
    "stub:autoLaunch": `export const autoLaunch = () => {};
export const initAutoLaunch = () => {};
`,
    "stub:discordRpc": `export const initDiscordRpc = () => {};
export const destroyDiscordRpc = () => {};
`,
    "stub:idle": `export const registerIdleIpc = () => {};
`,
  };
  return {
    name: "stoat-main-stubs",
    setup(build) {
      build.onResolve({ filter: /^electron$/ }, () => ({
        namespace: "stub",
        path: "stub:electron",
      }));
      build.onResolve({ filter: /^electron-squirrel-startup$/ }, () => ({
        namespace: "stub",
        path: "stub:squirrel",
      }));
      build.onResolve({ filter: /\?asset$/ }, () => ({
        namespace: "stub",
        path: "stub:asset",
      }));
      build.onResolve({ filter: /^\.\/(?:native\/)?[A-Za-z]+$/ }, (args) => {
        const name = args.path.slice(args.path.lastIndexOf("/") + 1);
        if (STUBS.has(name)) {
          return { namespace: "stub", path: "stub:" + name };
        }
        return undefined;
      });
      build.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({
        contents: stubs[args.path],
        loader: "js",
      }));
    },
  };
}

// one entry importing both modules, so main's `./native/window` import is the
// same instance window.ts exports (mainWindow is a live binding the hold reads)
const { outputFiles } = await build({
  stdin: {
    contents: `import * as mainModule from "./main";
import * as windowModule from "./native/window";
export const mainMod = mainModule;
export const windowMod = windowModule;
`,
    resolveDir: path.join(repoRoot, "src"),
  },
  bundle: true,
  format: "esm",
  write: false,
  platform: "node",
  target: "node20",
  define: { __dirname: JSON.stringify(tmpRoot) },
  plugins: [stubPlugin()],
});

Object.defineProperty(process, "platform", {
  value: "win32",
  configurable: true,
});
const { mainMod, windowMod } = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].text).toString("base64")
);

const boot = async () => {
  appEvents.emit("ready");
  await flush();
  await flush();
};

// --- 1. "Continue anyway": the dialog shows, nothing quits ----------------------

resetLaunch();
dialogState.response = 1;
await boot();
{
  const w = win();
  const options = dialogState.options;
  is("continue: dialog shown", dialogState.calls, 1);
  is("dialog: type", options.type, "warning");
  is(
    "dialog: title",
    options.title,
    "Stoat is running as administrator",
  );
  is("dialog: message", options.message, "Stoat was started as administrator.");
  is("dialog: buttons", options.buttons, ["Quit now", "Continue anyway"]);
  is("dialog: defaultId", options.defaultId, 1);
  is("dialog: cancelId", options.cancelId, 1);
  is("dialog: noLink", options.noLink, true);
  is(
    "dialog: detail",
    typeof options.detail === "string" && options.detail.length > 0,
    true,
  );
  is("continue: window created visible", w.options.show, true);
  is("continue: window alive", w.destroyed, false);
  is("continue: no exit", appState.exited, false);
  is("continue: quit flag", quitState.quitting, false);
  is("continue: window still listed", appState.windows.length, 1);
}

// --- 2. "Quit now" with the update idle: window destroyed, quit path ---------------

resetLaunch();
dialogState.response = 0;
await boot();
await flush();
await flush();
{
  const w = win();
  is("idle quit: dialog shown twice", dialogState.calls, 2);
  is("idle quit: window destroyed", w.destroyed, true);
  is("idle quit: app exited", appState.exited, true);
  is("idle quit: quit path", appState.exitedByExit, false);
  is("idle quit: quit flag", quitState.quitting, true);
  is("idle quit: app quit flag", appState.isQuitting, true);
}

// --- 3. "Quit now" while the update is installing: the regression --------------------

resetLaunch();
updateState.installing = true;
dialogState.response = 0;
await boot();
await flush();
await flush();
{
  const w = win();
  is("installing quit: dialog shown thrice", dialogState.calls, 3);
  is("installing quit: window destroyed", w.destroyed, true);
  is("installing quit: quit deferred", appState.exited, false);
  is(
    "installing quit: settle callback stored",
    typeof updateState.onQuitReady,
    "function",
  );
  is(
    "installing quit: three-minute cap armed",
    delayMultiset().includes(180000),
    true,
  );
  updateState.installing = false;
  updateState.onQuitReady();
  await flush();
  await flush();
  is("installing quit: exit after settle", appState.exited, true);
  is("installing quit: quit path after settle", appState.exitedByExit, false);
}

// --- 4. the update relaunch retries for the instance lock ---------------------------

// A second import of main.ts, because the lock is taken once at module scope: the
// first bundle above took it on the first try, so this one is the relaunch that
// races the outgoing instance and has to retry. relaunchLock is not in STUBS, so
// the resolver above leaves it pointing at the real module. Every launch carries
// its own marker so the bundle text — and with it the data: URL — differs; Node
// serves the same URL from its module map without running it again.
const importRelaunchedMain = async (marker) => {
  const relaunched = await build({
    stdin: {
      contents: `import * as mainModule from "./main";
export const mainMod = mainModule;
export const launch = "${marker}";
`,
      resolveDir: path.join(repoRoot, "src"),
    },
    bundle: true,
    format: "esm",
    write: false,
    platform: "node",
    target: "node20",
    define: { __dirname: JSON.stringify(tmpRoot) },
    plugins: [stubPlugin()],
  });
  await import(
    "data:text/javascript;base64," +
      Buffer.from(relaunched.outputFiles[0].text).toString("base64")
  );
};

resetLaunch();
lockState.calls = 0;
lockState.queue = [false, false, true];
dialogState.response = 1;
process.argv.push("--stoat-update-relaunch");
{
  const readyListeners = appEvents.listenerCount("ready");
  const windowsBefore = createdWindows.length;
  await importRelaunchedMain("relaunched");
  is(
    "relaunch: no window before the lock frees",
    createdWindows.length,
    windowsBefore,
  );
  is(
    "relaunch: no primary handlers before the lock frees",
    appEvents.listenerCount("ready"),
    readyListeners,
  );
  is("relaunch: two attempts so far", lockState.calls, 2);
  await new Promise((resolve) => realSetTimeout(resolve, 300));
  is("relaunch: lock taken on the third attempt", lockState.calls, 3);
  is(
    "relaunch: primary set up after the retry",
    appEvents.listenerCount("ready"),
    readyListeners + 1,
  );
  appEvents.emit("ready");
  await flush();
  await flush();
  const w = win();
  is("relaunch: window created", createdWindows.length > windowsBefore, true);
  is("relaunch: window alive", w.destroyed, false);
}
process.argv.pop("--stoat-update-relaunch");

// --- 5. a lost lock without the relaunch flag quits at once ---------------------------

resetLaunch();
lockState.calls = 0;
lockState.queue = [false];
{
  const readyListeners = appEvents.listenerCount("ready");
  const windowsBefore = createdWindows.length;
  await importRelaunchedMain("lost-lock");
  is("lost lock: one attempt, no retry", lockState.calls, 1);
  is(
    "lost lock: no primary handlers registered",
    appEvents.listenerCount("ready"),
    readyListeners,
  );
  is("lost lock: no window", createdWindows.length, windowsBefore);
}

// --- 6. the relaunch retry wins the lock after electron already emitted ready ----------

// Scenario 4 retries before "ready" is emitted. The AppImage updater spawns the
// new build while this process still holds the lock, and the retry sleeps 250 ms
// — by the time it wins, Electron has already fired "ready" (once, after the main
// script loaded). Registering the listener then would never see the event: no
// window, no tray. Import with the app already ready and "ready" never emitted
// again: the retry must dispatch the ready work itself.
resetLaunch();
lockState.calls = 0;
// the retry loop's first attempt fires immediately and fails like scenario 4's;
// the winning attempt lands ~250 ms after import, after "ready" would have fired
lockState.queue = [false, false, true];
readyFlag.isReady = true;
dialogState.response = 1;
process.argv.push("--stoat-update-relaunch");
{
  const readyListeners = appEvents.listenerCount("ready");
  const windowsBefore = createdWindows.length;
  const dialogsBefore = dialogState.calls;
  await importRelaunchedMain("relaunched-after-ready");
  is(
    "relaunch after ready: no window before the lock frees",
    createdWindows.length,
    windowsBefore,
  );
  await new Promise((resolve) => realSetTimeout(resolve, 300));
  is(
    "relaunch after ready: lock taken on the third attempt",
    lockState.calls,
    3,
  );
  await flush();
  await flush();
  const w = win();
  is(
    "relaunch after ready: window created",
    createdWindows.length > windowsBefore,
    true,
  );
  is("relaunch after ready: window alive", w.destroyed, false);
  is("relaunch after ready: window still listed", appState.windows.length, 1);
  is(
    "relaunch after ready: the elevation dialog ran",
    dialogState.calls,
    dialogsBefore + 1,
  );
  is(
    "relaunch after ready: ready work dispatched, not registered",
    appEvents.listenerCount("ready"),
    readyListeners,
  );
}
process.argv.pop("--stoat-update-relaunch");

// --- cleanup ------------------------------------------------------------------------

clearAllTimers();
fs.rmSync(tmpRoot, { recursive: true, force: true });

console.log(`main-elevation-quit: ${checks} checks OK`);