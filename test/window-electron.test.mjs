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
//
// Sections 12–22 cover the screen-share picker's two-phase enumeration: phase 1
// sends the picker payload with no thumbnails (it is what removes the ~3 s
// screenshot delay), phase 2 re-enumerates with real thumbnails and sends one
// batch the page matches on requestId + id + name + isFullScreen. The scenarios
// check the payload shape and registration, exact-match mapping (a renamed or
// newly-appeared source keeps its placeholder), the empty-batch skip, the
// single-source shortcut, the settled drop after submit and cancel, the
// superseded drop when a second picker opens, and the destroyed-window drop.
// Sections 18–21 cover the request lifecycle: a superseded request's callback
// answers cancelled and its listener is removed, one answer completes only the
// latest request, a phase-1 failure answers cancelled, and closing the window
// settles its open request. Section 22 covers the out-of-order case: an earlier
// request whose phase-1 enumeration is still in flight when a newer one opens is
// superseded before it registers, so its late answer must not register, show a
// stale picker, or shortcut-share a stale source list.
// Sections 23–24 cover a window closing or being destroyed while phase 1 is
// still enumerating: the request has not registered yet, settleAll on "closed"
// cannot reach it and no newer request supersedes it, so the late answer fails
// open to cancelled.
// Section 25 covers the macOS recreation case: window A closes while phase 1 is
// still enumerating and createMainWindow() creates window B before it resolves.
// The request belongs to the window whose page opened it — the owner captured at
// invocation — so A's late answer fails open to cancelled even though B is
// alive, nothing of A's reaches B (no payload, thumbnails, virtual mic or
// listener), and a fresh request on B still works end to end.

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
const virtualMicState = { starts: 0 };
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
  virtualMicState.starts = 0;
  configState.startMinimisedToTray = false;
  configState.customFrame = false;
  configState.minimiseToTray = false;
  configState.spellchecker = true;
  configState.syncs = 0;
  configState.windowState = { ...DEFAULT_STATE };
  createdWindows.length = 0;
  capturer.calls.length = 0;
  capturer.plan = () => Promise.resolve([]);
  ipcListeners.clear();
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
      sentArgs: [],
      send(channel, ...args) {
        this.sent.push(channel);
        this.sentArgs.push({ channel, args });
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
const ipcListeners = new Map();
const addListener = (name, fn, once) => {
  const list = ipcListeners.get(name) ?? [];
  list.push({ fn, once });
  ipcListeners.set(name, list);
};
// same semantics as emitter.emit: a copy is iterated and once-entries are
// spliced out before the first call, so a listener may re-register during emit
const fireIpc = (name, ...args) => {
  const list = ipcListeners.get(name) ?? [];
  for (const entry of [...list]) {
    if (entry.once) {
      const idx = list.indexOf(entry);
      if (idx !== -1) list.splice(idx, 1);
    }
    entry.fn(...args);
  }
};
const ipcListenerCount = (name) => (ipcListeners.get(name) ?? []).length;
const ipcMain = {
  on(name, fn) {
    addListener(name, fn, false);
  },
  once(name, fn) {
    addListener(name, fn, true);
  },
  removeListener(name, fn) {
    const list = ipcListeners.get(name) ?? [];
    const idx = list.findIndex((entry) => entry.fn === fn);
    if (idx !== -1) list.splice(idx, 1);
  },
  handle(name, fn) {
    ipcHandlers.set(name, fn);
  },
};
const nativeImage = {
  createFromDataURL: (dataUrl) => ({ dataUrl }),
};
const displayMedia = { handler: null, options: null };
const session = {
  defaultSession: {
    setDisplayMediaRequestHandler(handler, options) {
      displayMedia.handler = handler;
      displayMedia.options = options;
    },
  },
};
const capturer = { calls: [], plan: () => Promise.resolve([]) };
const desktopCapturer = {
  getSources: (options) => {
    capturer.calls.push(options);
    return capturer.plan(options);
  },
};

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
  virtualMic: virtualMicState,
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
    "stub:virtualMic": `export const startVirtualMic = async () => {
  globalThis.__STOAT_STUB__.virtualMic.starts += 1;
};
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

// --- 12. the screen-share picker: two-phase enumeration ------------------------------------

const flush = () => new Promise((resolve) => setImmediate(resolve));

const pickerCapturer = ({ phase1, phase2 }) => {
  capturer.plan = (options) =>
    options.thumbnailSize.width === 0
      ? Promise.resolve(phase1)
      : Promise.resolve(phase2);
};

const thumbFake = (jpeg) => ({
  isEmpty: () => jpeg === null,
  toJPEG: () => Buffer.from(jpeg ?? ""),
});

const capSource = ({ id, name, appIcon = null, thumbnail = null }) => ({
  id,
  name,
  appIcon,
  thumbnail: thumbFake(thumbnail),
});

const screenSources = [
  capSource({ id: "screen:1", name: "S1" }),
  capSource({ id: "screen:2", name: "S2" }),
  capSource({ id: "window:abc", name: "Firefox" }),
];

const jpegUrl = (jpeg) =>
  `data:image/jpeg;base64,${Buffer.from(jpeg).toString("base64")}`;

const openPicker = async () => {
  const result = {};
  displayMedia.handler(
    { audioRequested: false },
    (streams) => {
      result.streams = streams;
    },
  );
  await flush();
  return result;
};

const pickerPayloads = (w) =>
  w.webContents.sentArgs
    .filter((entry) => entry.channel === "screenPicker")
    .map((entry) => entry.args[0]);

const thumbnailBatches = (w) =>
  w.webContents.sentArgs
    .filter((entry) => entry.channel === "screenPickerThumbnails")
    .map((entry) => entry.args[0]);

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};

reset();
pickerCapturer({ phase1: screenSources, phase2: screenSources });
windowMod.createMainWindow();
{
  const w = win();
  is(
    "picker: display media options",
    displayMedia.options,
    { useSystemPicker: true },
  );
  const result = await openPicker();
  is(
    "picker: phase 1 enumeration",
    capturer.calls[0],
    {
      types: ["screen", "window"],
      fetchWindowIcons: true,
      thumbnailSize: { width: 0, height: 0 },
    },
  );
  const payloads = pickerPayloads(w);
  is("picker: one payload", payloads.length, 1);
  is(
    "picker: payload entries",
    payloads[0].map((s) => [s.idx, s.name, s.isFullScreen, s.id, s.audio]),
    [
      [0, "S1", true, "screen:1", "none"],
      [1, "S2", true, "screen:2", "none"],
      [2, "Firefox", false, "window:abc", "none"],
    ],
  );
  is(
    "picker: one requestId across the payload",
    new Set(payloads[0].map((s) => s.requestId)).size,
    1,
  );
  is("picker: requestId is a number", typeof payloads[0][0].requestId, "number");
  is(
    "picker: no icons without appIcon",
    payloads[0].every((s) => s.image === undefined),
    true,
  );
  is("picker: no streams before an answer", result.streams, undefined);
}

// --- 13. phase 2 maps thumbnails by exact match ------------------------------------------------

reset();
pickerCapturer({
  phase1: screenSources,
  phase2: [
    capSource({ id: "screen:1", name: "S1", thumbnail: "jpeg1" }),
    capSource({ id: "screen:2", name: "S2-renamed", thumbnail: "jpeg2" }),
    capSource({ id: "window:abc", name: "Firefox", thumbnail: "jpeg3" }),
    capSource({ id: "window:new", name: "New app", thumbnail: "jpeg4" }),
    capSource({ id: "screen:3", name: "S3", thumbnail: null }),
  ],
});
windowMod.createMainWindow();
{
  const w = win();
  await openPicker();
  const batches = thumbnailBatches(w);
  is("picker: one thumbnail batch", batches.length, 1);
  is(
    "picker: batch matches the payload requestId",
    batches[0].requestId,
    pickerPayloads(w)[0][0].requestId,
  );
  is(
    "picker: thumbnails mapped by exact match",
    batches[0].thumbnails.map((t) => [
      t.id,
      t.name,
      t.isFullScreen,
      t.image,
    ]),
    [
      ["screen:1", "S1", true, jpegUrl("jpeg1")],
      ["window:abc", "Firefox", false, jpegUrl("jpeg3")],
    ],
  );
}

// --- 14. an empty thumbnail batch is never sent ---------------------------------------------------

reset();
pickerCapturer({ phase1: screenSources, phase2: screenSources });
windowMod.createMainWindow();
{
  const w = win();
  await openPicker();
  is("picker: empty thumbnails send no batch", thumbnailBatches(w).length, 0);
}

// --- 15. a single source skips the picker entirely ---------------------------------------------------

reset();
pickerCapturer({
  phase1: [capSource({ id: "screen:1", name: "S1" })],
  phase2: screenSources,
});
windowMod.createMainWindow();
{
  const w = win();
  const result = await openPicker();
  is("picker shortcut: streams", result.streams.video.id, "screen:1");
  is("picker shortcut: no audio streams", result.streams.audio, undefined);
  is("picker shortcut: phase 2 never runs", capturer.calls.length, 1);
  is("picker shortcut: no batches", thumbnailBatches(w).length, 0);
}

// --- 16. submit and cancel settle the request -------------------------------------------------------

reset();
const submitDeferred = deferred();
pickerCapturer({ phase1: screenSources, phase2: submitDeferred.promise });
windowMod.createMainWindow();
{
  const w = win();
  const result = await openPicker();
  fireIpc("screenPickerCallback", {}, 0, true);
  await flush();
  is("picker submit: streams", result.streams.video.id, "screen:1");
  submitDeferred.resolve([capSource({ id: "screen:1", name: "S1", thumbnail: "jpeg1" })]);
  await flush();
  is("picker submit: late batch dropped", thumbnailBatches(w).length, 0);
}

reset();
const cancelDeferred = deferred();
pickerCapturer({ phase1: screenSources, phase2: cancelDeferred.promise });
windowMod.createMainWindow();
{
  const w = win();
  const result = await openPicker();
  fireIpc("screenPickerCallback", {}, -1, false);
  await flush();
  is("picker cancel: null streams", result.streams, null);
  cancelDeferred.resolve([capSource({ id: "screen:1", name: "S1", thumbnail: "jpeg1" })]);
  await flush();
  is("picker cancel: late batch dropped", thumbnailBatches(w).length, 0);
}

// --- 17. a second picker supersedes the first ---------------------------------------------------------

reset();
const superseded = deferred();
pickerCapturer({ phase1: screenSources, phase2: superseded.promise });
windowMod.createMainWindow();
{
  const w = win();
  const first = await openPicker();
  const oldRequestId = pickerPayloads(w)[0][0].requestId;
  pickerCapturer({
    phase1: screenSources,
    phase2: screenSources.map((s) => ({ ...s, thumbnail: thumbFake("jpeg") })),
  });
  await openPicker();
  is("picker supersede: old callback answered cancelled", first.streams, null);
  is(
    "picker supersede: only the newest listener remains",
    ipcListenerCount("screenPickerCallback"),
    1,
  );
  const payloads = pickerPayloads(w);
  is("picker supersede: two payloads", payloads.length, 2);
  is(
    "picker supersede: requestIds differ",
    payloads[0][0].requestId !== payloads[1][0].requestId,
    true,
  );
  superseded.resolve([capSource({ id: "screen:1", name: "S1", thumbnail: "jpeg1" })]);
  await flush();
  const batches = thumbnailBatches(w);
  is("picker supersede: only the newest batch sends", batches.length, 1);
  is(
    "picker supersede: batch is the newest request",
    batches[0].requestId,
    payloads.at(-1)[0].requestId,
  );
}

// --- 18. one answer completes only the latest request -----------------------------------------------------

reset();
const answerDeferred = deferred();
pickerCapturer({ phase1: screenSources, phase2: answerDeferred.promise });
windowMod.createMainWindow();
{
  const w = win();
  const first = await openPicker();
  const second = await openPicker();
  is("picker two opens: first answered cancelled", first.streams, null);
  is("picker two opens: second pending", second.streams, undefined);
  is(
    "picker two opens: one listener",
    ipcListenerCount("screenPickerCallback"),
    1,
  );
  fireIpc("screenPickerCallback", {}, 1, false);
  await flush();
  is("picker one answer: latest acts", second.streams.video.id, "screen:2");
  is("picker one answer: first stays cancelled", first.streams, null);
  answerDeferred.resolve([]);
  await flush();
  is("picker one answer: late batch dropped", thumbnailBatches(w).length, 0);
}

// --- 19. a phase-1 failure answers the request cancelled --------------------------------------------------

reset();
pickerCapturer({ phase1: screenSources, phase2: screenSources });
windowMod.createMainWindow();
{
  const first = await openPicker();
  is("picker phase-1 failure: first pending", first.streams, undefined);
  capturer.plan = () => Promise.reject(new Error("boom"));
  const second = await openPicker();
  is(
    "picker phase-1 failure: second answered cancelled",
    second.streams,
    null,
  );
  is(
    "picker phase-1 failure: no listener remains",
    ipcListenerCount("screenPickerCallback"),
    0,
  );
}

// --- 20. closing the window settles its open request ------------------------------------------------------

reset();
pickerCapturer({ phase1: screenSources, phase2: screenSources });
windowMod.createMainWindow();
{
  const w = win();
  const result = await openPicker();
  is(
    "picker window close: listener registered",
    ipcListenerCount("screenPickerCallback"),
    1,
  );
  w.close();
  is(
    "picker window close: listener removed",
    ipcListenerCount("screenPickerCallback"),
    0,
  );
  is("picker window close: callback answered cancelled", result.streams, null);
}

// --- 21. a destroyed window drops the batch too ---------------------------------------------------------

reset();
const deadDeferred = deferred();
pickerCapturer({ phase1: screenSources, phase2: deadDeferred.promise });
windowMod.createMainWindow();
{
  const w = win();
  await openPicker();
  w.destroyed = true;
  deadDeferred.resolve([capSource({ id: "screen:1", name: "S1", thumbnail: "jpeg1" })]);
  await flush();
  is("picker dead window: batch dropped", thumbnailBatches(w).length, 0);
}

// --- 22. a late phase-1 answer is superseded before it registers --------------------------------------------------

reset();
windowMod.createMainWindow();
{
  const w = win();
  const raceA = deferred();
  const raceB = deferred();
  let phase1Calls = 0;
  capturer.plan = (options) => {
    if (options.thumbnailSize.width !== 0) return Promise.resolve([]);
    phase1Calls += 1;
    return phase1Calls === 1 ? raceA.promise : raceB.promise;
  };
  const resultA = {};
  const resultB = {};
  displayMedia.handler(
    { audioRequested: false },
    (streams) => {
      resultA.streams = streams;
    },
  );
  displayMedia.handler(
    { audioRequested: false },
    (streams) => {
      resultB.streams = streams;
    },
  );
  raceB.resolve(screenSources);
  await flush();
  const payloads = pickerPayloads(w);
  is(
    "picker race: only the latest request sends a payload",
    payloads.length,
    1,
  );
  is("picker race: earlier request still pending", resultA.streams, undefined);
  is(
    "picker race: latest request pending an answer",
    resultB.streams,
    undefined,
  );
  raceA.resolve(screenSources);
  await flush();
  is(
    "picker race: superseded phase 1 answers cancelled",
    resultA.streams,
    null,
  );
  is(
    "picker race: latest request stays pending",
    resultB.streams,
    undefined,
  );
  is(
    "picker race: superseded request sends no payload",
    payloads.length,
    1,
  );
  is(
    "picker race: superseded request registers nothing",
    ipcListenerCount("screenPickerCallback"),
    1,
  );
}

reset();
windowMod.createMainWindow();
{
  const w = win();
  const raceA2 = deferred();
  const raceB2 = deferred();
  let phase1Calls2 = 0;
  capturer.plan = (options) => {
    if (options.thumbnailSize.width !== 0) return Promise.resolve([]);
    phase1Calls2 += 1;
    return phase1Calls2 === 1 ? raceA2.promise : raceB2.promise;
  };
  const resultA2 = {};
  const resultB2 = {};
  displayMedia.handler(
    { audioRequested: false },
    (streams) => {
      resultA2.streams = streams;
    },
  );
  displayMedia.handler(
    { audioRequested: false },
    (streams) => {
      resultB2.streams = streams;
    },
  );
  raceB2.resolve([capSource({ id: "screen:1", name: "S1" })]);
  await flush();
  is(
    "picker race single: latest shortcut answers directly",
    resultB2.streams.video.id,
    "screen:1",
  );
  raceA2.resolve(screenSources);
  await flush();
  is(
    "picker race single: superseded phase 1 answers cancelled",
    resultA2.streams,
    null,
  );
  is("picker race single: no payload is sent", pickerPayloads(w).length, 0);
  is(
    "picker race single: no listener is registered",
    ipcListenerCount("screenPickerCallback"),
    0,
  );
}

// --- 23. the window closes during phase 1 -------------------------------------------------------------

reset();
const closingDeferred = deferred();
capturer.plan = (options) =>
  options.thumbnailSize.width === 0
    ? closingDeferred.promise
    : Promise.resolve(screenSources);
windowMod.createMainWindow();
{
  const w = win();
  const result = {};
  displayMedia.handler(
    { audioRequested: false },
    (streams) => {
      result.streams = streams;
    },
  );
  w.close();
  closingDeferred.resolve([capSource({ id: "screen:1", name: "S1" })]);
  await flush();
  is("picker closing: callback answered cancelled", result.streams, null);
  is("picker closing: no virtual mic", virtualMicState.starts, 0);
  is("picker closing: no payload", pickerPayloads(w).length, 0);
  is(
    "picker closing: no listener",
    ipcListenerCount("screenPickerCallback"),
    0,
  );
  is("picker closing: phase 2 never runs", capturer.calls.length, 1);
}

// --- 24. the window is destroyed during phase 1 --------------------------------------------------------

reset();
const deadPhase1 = deferred();
capturer.plan = (options) =>
  options.thumbnailSize.width === 0
    ? deadPhase1.promise
    : Promise.resolve(screenSources);
windowMod.createMainWindow();
{
  const w = win();
  const result = {};
  displayMedia.handler(
    { audioRequested: false },
    (streams) => {
      result.streams = streams;
    },
  );
  w.destroyed = true;
  deadPhase1.resolve(screenSources);
  await flush();
  is("picker destroyed: callback answered cancelled", result.streams, null);
  is("picker destroyed: no virtual mic", virtualMicState.starts, 0);
  is("picker destroyed: no payload", pickerPayloads(w).length, 0);
  is(
    "picker destroyed: no listener",
    ipcListenerCount("screenPickerCallback"),
    0,
  );
  is("picker destroyed: phase 2 never runs", capturer.calls.length, 1);
}

// --- 25. the window is recreated during phase 1 ---------------------------------------------------

reset();
const recreatedPhase1 = deferred();
capturer.plan = (options) =>
  options.thumbnailSize.width === 0
    ? recreatedPhase1.promise
    : Promise.resolve(screenSources);
windowMod.createMainWindow();
{
  const a = win();
  const oldResult = {};
  displayMedia.handler(
    { audioRequested: false },
    (streams) => {
      oldResult.streams = streams;
    },
  );
  a.close();
  windowMod.createMainWindow();
  const b = win();
  recreatedPhase1.resolve([capSource({ id: "screen:1", name: "S1" })]);
  await flush();
  is(
    "picker recreated: old callback answered cancelled",
    oldResult.streams,
    null,
  );
  is("picker recreated: no virtual mic", virtualMicState.starts, 0);
  is(
    "picker recreated: no payload on the old window",
    pickerPayloads(a).length,
    0,
  );
  is(
    "picker recreated: no payload on the new window",
    pickerPayloads(b).length,
    0,
  );
  is(
    "picker recreated: no listener",
    ipcListenerCount("screenPickerCallback"),
    0,
  );
  is("picker recreated: phase 2 never runs", capturer.calls.length, 1);

  // a fresh request on the new window still works end to end
  capturer.plan = (options) =>
    options.thumbnailSize.width === 0
      ? Promise.resolve(screenSources)
      : Promise.resolve(
          screenSources.map((s) => ({ ...s, thumbnail: thumbFake("jpeg") })),
        );
  const freshResult = {};
  displayMedia.handler(
    { audioRequested: false },
    (streams) => {
      freshResult.streams = streams;
    },
  );
  await flush();
  is(
    "picker recreated: fresh request sends a payload",
    pickerPayloads(b).length,
    1,
  );
  is(
    "picker recreated: fresh request registers",
    ipcListenerCount("screenPickerCallback"),
    1,
  );
  fireIpc("screenPickerCallback", {}, 0, false);
  await flush();
  is(
    "picker recreated: fresh request shares",
    freshResult.streams.video.id,
    "screen:1",
  );
  const batches = thumbnailBatches(b);
  is("picker recreated: fresh thumbnails send", batches.length, 1);
  is(
    "picker recreated: fresh batch is the fresh request",
    batches[0].requestId,
    pickerPayloads(b)[0][0].requestId,
  );
}

reset();
const recreatedPhase1Multi = deferred();
capturer.plan = (options) =>
  options.thumbnailSize.width === 0
    ? recreatedPhase1Multi.promise
    : Promise.resolve(screenSources);
windowMod.createMainWindow();
{
  const a = win();
  const oldResult = {};
  displayMedia.handler(
    { audioRequested: false },
    (streams) => {
      oldResult.streams = streams;
    },
  );
  a.close();
  windowMod.createMainWindow();
  const b = win();
  recreatedPhase1Multi.resolve(screenSources);
  await flush();
  is(
    "picker recreated multi: old callback answered cancelled",
    oldResult.streams,
    null,
  );
  is(
    "picker recreated multi: no payload on the new window",
    pickerPayloads(b).length,
    0,
  );
  is(
    "picker recreated multi: no thumbnail batch",
    thumbnailBatches(b).length,
    0,
  );
  is("picker recreated multi: no virtual mic", virtualMicState.starts, 0);
  is(
    "picker recreated multi: no listener",
    ipcListenerCount("screenPickerCallback"),
    0,
  );
  is("picker recreated multi: phase 2 never runs", capturer.calls.length, 1);
}

// --- cleanup -------------------------------------------------------------------------------

fs.rmSync(tmpRoot, { recursive: true, force: true });

console.log(`window-electron: ${checks} checks OK`);
