// The main window and deep-link Electron behaviour (src/native/window.ts and
// src/native/deepLink.ts): both modules are bundled by esbuild with their
// electron / config / quitState / shareAudio / tray / virtualMic / winpid /
// ?asset imports stubbed onto fakes, then createMainWindow(), focusMainWindow()
// and openDeepLink() are exercised against a fake BrowserWindow that models the
// Windows maximise/restore semantics this bug lives in — restore() un-maximises
// a maximised window even when it is not minimised, getPosition()/getSize()
// report the maximised bounds while maximised, so generateState() must save the
// normal bounds instead, and Maximize() shows a window that is not visible yet
// (NativeWindowViews::Maximize() → Show(kMaximized)), so a hidden window must
// not be maximised at startup.
//
// Scenarios: focusing a maximised window must not restore it, focusing a normal
// window must not restore it — including one the user unmaximised — and focusing
// a minimised one must; openDeepLink() behaves the same way; the saved window
// state keeps normal bounds while maximised; startup applies the saved bounds
// and maximises only when the state says so; a window created hidden stays
// hidden and the focus paths apply the saved maximised state after showing it;
// a closed window is recreated; the quit guard stops both focus paths; and the
// popout:focusMain handler behind the pop-out's Return button shows, restores,
// recreates (or, when quitting, leaves) the main window the same way. The main
// window is created with background throttling disabled and its remaining
// webPreferences kept as configured.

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
  path.join(os.tmpdir(), "stoat-window-electron-"),
);
const createdWindows = [];
const switches = new Set();
const quitState = { quitting: false };
const configState = {
  startMinimisedToTray: false,
  customFrame: false,
  minimiseToTray: false,
  spellchecker: true,
  syncs: 0,
  windowState: { ...DEFAULT_STATE },
};

const win = () => createdWindows.at(-1);
const setWindowState = (overrides) => {
  configState.windowState = { ...DEFAULT_STATE, ...overrides };
};

function reset() {
  switches.clear();
  quitState.quitting = false;
  configState.startMinimisedToTray = false;
  configState.customFrame = false;
  configState.minimiseToTray = false;
  configState.spellchecker = true;
  configState.syncs = 0;
  configState.windowState = { ...DEFAULT_STATE };
  createdWindows.length = 0;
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
  // Electron: Maximize() on a window that is not visible shows it first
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
  // Windows: restore() un-maximises a maximised window even when it is not
  // minimised — the semantics the bug is about.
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

const app = {
  commandLine: {
    hasSwitch: (name) => switches.has(name),
  },
  on() {},
  quit() {},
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

const ipcHandlers = new Map();
const ipcMain = {
  on() {},
  once() {},
  handle(name, fn) {
    ipcHandlers.set(name, fn);
  },
};
const nativeImage = {
  createFromDataURL: (dataUrl) => ({ dataUrl }),
};
const session = {
  defaultSession: { setDisplayMediaRequestHandler() {} },
};
const desktopCapturer = { getSources: async () => [] };

globalThis.__STOAT_STUB__ = {
  electron: {
    app,
    BrowserWindow: FakeWindow,
    Menu,
    MenuItem,
    desktopCapturer,
    ipcMain,
    nativeImage,
    session,
  },
  config: configState,
  quitState,
};

// --- bundle the modules under test ---------------------------------------------

function stubPlugin() {
  const stubs = {
    "stub:electron": `const e = globalThis.__STOAT_STUB__.electron;
export const app = e.app;
export const BrowserWindow = e.BrowserWindow;
export const Menu = e.Menu;
export const MenuItem = e.MenuItem;
export const desktopCapturer = e.desktopCapturer;
export const ipcMain = e.ipcMain;
export const nativeImage = e.nativeImage;
export const session = e.session;
`,
    "stub:config": `export const config = {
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
    "stub:shareAudio": `export const shareAudioFor = (id, options) => ({
  id,
  kind: "none",
  device: null,
  options,
});
export const windowsBuildNumber = () => 0;
`,
    "stub:tray": `export const updateTrayMenu = () => {};
`,
    "stub:virtualMic": `export const startVirtualMic = async () => {};
`,
    "stub:winpid": `export const pidOfWindow = () => 0;
`,
    "stub:asset": `export default "data:image/png;base64,AA==";
`,
  };
  return {
    name: "stoat-window-stubs",
    setup(build) {
      build.onResolve({ filter: /^electron$/ }, () => ({
        namespace: "stub",
        path: "stub:electron",
      }));
      build.onResolve({ filter: /^\.\/config$/ }, () => ({
        namespace: "stub",
        path: "stub:config",
      }));
      build.onResolve({ filter: /^\.\/quitState$/ }, () => ({
        namespace: "stub",
        path: "stub:quitState",
      }));
      build.onResolve({ filter: /^\.\/shareAudio$/ }, () => ({
        namespace: "stub",
        path: "stub:shareAudio",
      }));
      build.onResolve({ filter: /^\.\/tray$/ }, () => ({
        namespace: "stub",
        path: "stub:tray",
      }));
      build.onResolve({ filter: /^\.\/virtualMic$/ }, () => ({
        namespace: "stub",
        path: "stub:virtualMic",
      }));
      build.onResolve({ filter: /^\.\/winpid$/ }, () => ({
        namespace: "stub",
        path: "stub:winpid",
      }));
      build.onResolve({ filter: /\?asset$/ }, () => ({
        namespace: "stub",
        path: "stub:asset",
      }));
      build.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({
        contents: stubs[args.path],
        loader: "js",
      }));
    },
  };
}

// one entry importing both modules, so deepLink's `./window` import is the same
// instance window.ts created mainWindow on (the live binding must be shared)
const { outputFiles } = await build({
  stdin: {
    contents: `import * as windowModule from "./window";
import * as deepLinkModule from "./deepLink";
export const windowMod = windowModule;
export const deepLinkMod = deepLinkModule;
`,
    resolveDir: path.join(repoRoot, "src/native"),
  },
  bundle: true,
  format: "esm",
  write: false,
  platform: "node",
  target: "node20",
  define: { __dirname: JSON.stringify(tmpRoot) },
  plugins: [stubPlugin()],
});
const { windowMod, deepLinkMod } = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].text).toString("base64")
);

// --- 1. focusMainWindow on a maximised window (the core bug) ---------------------

reset();
windowMod.createMainWindow();
{
  const w = win();
  w.maximize();
  windowMod.focusMainWindow();
  is("maximized focus: no restore", w.restoreCalls, 0);
  is("maximized focus: still maximised", w.maximized, true);
  is("maximized focus: shown", w.shown, true);
  is("maximized focus: focused", w.focused, true);
  is(
    "main window: background throttling disabled",
    w.options.webPreferences.backgroundThrottling,
    false,
  );
  is(
    "main window: other webPreferences kept",
    [
      w.options.webPreferences.contextIsolation,
      w.options.webPreferences.nodeIntegration,
      w.options.webPreferences.spellcheck,
    ],
    [true, false, true],
  );
}

// --- 2. focusMainWindow on a normal window ------------------------------------------

reset();
windowMod.createMainWindow();
{
  const w = win();
  windowMod.focusMainWindow();
  is("normal focus: no restore", w.restoreCalls, 0);
  is("normal focus: not maximised", w.maximized, false);
  is("normal focus: shown", w.shown, true);
  is("normal focus: focused", w.focused, true);
  // a window the user unmaximised: focus must not re-maximise it
  w.maximize();
  w.unmaximize();
  windowMod.focusMainWindow();
  is("normal focus after unmaximise: still un-maximised", w.maximized, false);
  is("normal focus after unmaximise: no restore", w.restoreCalls, 0);
}

// --- 3. focusMainWindow on a minimised window ------------------------------------------

reset();
windowMod.createMainWindow();
{
  const w = win();
  w.minimize();
  windowMod.focusMainWindow();
  is("minimized focus: restore", w.restoreCalls, 1);
  is("minimized focus: no longer minimised", w.minimized, false);
  is("minimized focus: shown", w.shown, true);
  is("minimized focus: focused", w.focused, true);
}

// --- 4. openDeepLink ------------------------------------------------------------------------

reset();
windowMod.createMainWindow();
{
  const w = win();
  w.maximize();
  deepLinkMod.openDeepLink("stoat://channel/42");
  is("deep link: no restore", w.restoreCalls, 0);
  is("deep link: still maximised", w.maximized, true);
  is("deep link: shown", w.shown, true);
  is("deep link: focused", w.focused, true);
  is("deep link: navigate sent", w.webContents.sent.includes("navigate"), true);
}

reset();
windowMod.createMainWindow();
{
  const w = win();
  w.minimize();
  deepLinkMod.openDeepLink("stoat://channel/42");
  is("deep link minimized: restore", w.restoreCalls, 1);
  is("deep link minimized: no longer minimised", w.minimized, false);
}

// --- 5. generateState saves normal bounds ---------------------------------------------------

reset();
setWindowState({ x: 100, y: 60, width: 900, height: 600 });
windowMod.createMainWindow();
{
  const w = win();
  is("state: restored position", [w.normal.x, w.normal.y], [100, 60]);
  is("state: restored size", [w.normal.width, w.normal.height], [900, 600]);
  w.maximize();
  is("state: maximised keeps normal bounds", configState.windowState, {
    x: 100,
    y: 60,
    width: 900,
    height: 600,
    isMaximised: true,
  });
  w.unmaximize();
  is("state: unmaximised", configState.windowState, {
    x: 100,
    y: 60,
    width: 900,
    height: 600,
    isMaximised: false,
  });
  w.setPosition(200, 80);
  is("state: moved", configState.windowState, {
    x: 200,
    y: 80,
    width: 900,
    height: 600,
    isMaximised: false,
  });
  w.setSize(800, 700);
  is("state: resized", configState.windowState, {
    x: 200,
    y: 80,
    width: 800,
    height: 700,
    isMaximised: false,
  });
}

// --- 6. startup applies the saved bounds ---------------------------------------------------

reset();
setWindowState({
  x: 100,
  y: 60,
  width: 900,
  height: 600,
  isMaximised: true,
});
windowMod.createMainWindow();
{
  const w = win();
  is("startup maximised: normal bounds kept", w.normal, {
    x: 100,
    y: 60,
    width: 900,
    height: 600,
  });
  is("startup maximised: maximised", w.maximized, true);
}

reset();
setWindowState({
  x: 100,
  y: 60,
  width: 900,
  height: 600,
  isMaximised: false,
});
windowMod.createMainWindow();
{
  const w = win();
  is("startup normal: not maximised", w.maximized, false);
}

// --- 7. a window created hidden stays hidden until shown --------------------------------------

reset();
switches.add("hidden");
setWindowState({
  x: 100,
  y: 60,
  width: 900,
  height: 600,
  isMaximised: true,
});
windowMod.createMainWindow();
{
  const w = win();
  is("start-hidden: created hidden", w.options.show, false);
  is("start-hidden: not shown at start", w.shown, false);
  is("start-hidden: not maximised while hidden", w.maximized, false);
  windowMod.focusMainWindow();
  is("start-hidden: shown on focus", w.shown, true);
  is("start-hidden: maximised on focus", w.maximized, true);
  is("start-hidden: no restore", w.restoreCalls, 0);
}

// --- 8. a closed window is recreated ---------------------------------------------------------

reset();
windowMod.createMainWindow();
{
  const w = win();
  w.close();
  is("recreate: destroyed", w.destroyed, true);
  windowMod.focusMainWindow();
  is("recreate: second window", createdWindows.length, 2);
  const w2 = win();
  is("recreate: shown", w2.shown, true);
  is("recreate: focused", w2.focused, true);
  is("recreate: no restore", w2.restoreCalls, 0);
}

// --- 9. the quit guard -------------------------------------------------------------------------

reset();
windowMod.createMainWindow();
{
  const w = win();
  quitState.quitting = true;
  windowMod.focusMainWindow();
  is("quit guard: no new window", createdWindows.length, 1);
  is("quit guard: no restore", w.restoreCalls, 0);
}

// --- 10. a deep link on a window recreated hidden with saved maximised state --------------------

reset();
switches.add("hidden");
setWindowState({
  x: 100,
  y: 60,
  width: 900,
  height: 600,
  isMaximised: true,
});
windowMod.createMainWindow();
{
  const w = win();
  is("hidden deep link: created hidden", w.options.show, false);
  is("hidden deep link: not shown", w.shown, false);
  deepLinkMod.openDeepLink("stoat://channel/42");
  is("hidden deep link: shown", w.shown, true);
  is("hidden deep link: maximised", w.maximized, true);
  is("hidden deep link: no restore", w.restoreCalls, 0);
  is(
    "hidden deep link: navigate sent",
    w.webContents.sent.includes("navigate"),
    true,
  );
}

// --- 11. Return from a popped-out stream asks the shell to focus the main window ------------

const popoutFocus = ipcHandlers.get("popout:focusMain");

reset();
windowMod.createMainWindow();
{
  const w = win();
  w.shown = false;
  w.focused = false;
  is("popout focus: handler registered", typeof popoutFocus, "function");
  is("popout focus: returns true", popoutFocus(), true);
  is("popout focus: main window shown", w.shown, true);
  is("popout focus: main window focused", w.focused, true);
}
{
  const w = win();
  w.minimize();
  w.focused = false;
  is("popout focus (minimised): returns true", popoutFocus(), true);
  is("popout focus (minimised): restored once", w.restoreCalls, 1);
  is("popout focus (minimised): focused", w.focused, true);
}
{
  const w = win();
  w.close();
  is("popout focus (destroyed): destroyed", w.destroyed, true);
  is("popout focus (destroyed): returns true", popoutFocus(), true);
  is("popout focus (destroyed): recreated", createdWindows.length, 2);
  const w2 = win();
  is("popout focus (destroyed): second window shown", w2.shown, true);
  is("popout focus (destroyed): second window focused", w2.focused, true);
}
reset();
switches.add("hidden");
windowMod.createMainWindow();
{
  const w = win();
  is("popout focus (hidden): created hidden", w.options.show, false);
  is("popout focus (hidden): returns true", popoutFocus(), true);
  is("popout focus (hidden): shown", w.shown, true);
  is("popout focus (hidden): focused", w.focused, true);
}
reset();
windowMod.createMainWindow();
{
  const w = win();
  quitState.quitting = true;
  w.shown = false;
  is("popout focus (quitting): returns true", popoutFocus(), true);
  is("popout focus (quitting): no new window", createdWindows.length, 1);
  is("popout focus (quitting): not shown", w.shown, false);
}

// --- cleanup -------------------------------------------------------------------------------

fs.rmSync(tmpRoot, { recursive: true, force: true });

console.log(`window-electron: ${checks} checks OK`);
