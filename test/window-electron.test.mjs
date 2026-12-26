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
// screenshot delay), phase 2 captures screens at 640x360 and windows at 320x180
// in parallel, sends each exact-key batch as it lands, then one 640x360 window
// upgrade only while the request is active. The scenarios check the payload
// shape and registration, exact-match mapping per batch (a renamed or
// newly-appeared source keeps its placeholder), the empty-batch skip, the
// single-source shortcut, the settled drop after submit and cancel, the
// superseded drop when a second picker opens, and the destroyed-window drop.
// Sections 18–21 cover the request lifecycle: a superseded request's callback
// answers cancelled and its listener is removed, one answer completes only the
// latest request, a phase-1 failure answers cancelled, and closing the window
// settles its open request. Section 22 covers the out-of-order case: an earlier
// request whose phase-1 enumeration is still in flight when a newer one opens is
// superseded before it registers, so its late answer must not register, show a
// stale picker, or shortcut-share a stale source list. Sections 26–27 cover the
// progressive batches: screens-first/window-low order, the delayed high-res
// upgrade while active, one compact timing log line without source names, and
// dropping late progressive stages after cancel, supersede or owner destruction.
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
// Section 28 covers the one-click resume hint: exact id+name+isFullScreen match
// shares without picker payload/thumbnails, saved audio is honored only when
// the shell's per-source decision allows it, mismatches/malformed/expired/
// one-shot/superseded/destroyed cases fall back or cancel, and the single-source
// shortcut/normal picker flows stay unchanged.
// Sections 30–33 cover the native context menu: the edit actions a right-click
// offers (Undo / Redo / Cut / Copy / Paste / Paste as Plain Text / Delete / Select
// All, each gated on its edit flag, history separated from the clipboard actions),
// Copy / Select All for selected read-only text, Copy Link / Open Link for http(s)
// links, the spelling entries (suggestions and Add to dictionary for a misspelling,
// Toggle spellcheck on any editable target or on a read-only misspelling) and their
// order behind the edit actions, including an editable target with no misspelling,
// and the custom-menu case — a context the page draws its own menu for has nothing
// native to add, so it still asks the page about the point and exactly one menu is
// built per right-click that does show one.
// Section 34 covers the coordination with the page's own menu. A selected Stoat
// message still carries selectionText and a message link still carries linkURL, so
// the native menu asks the page whether the point sits inside a custom-menu root
// before it pops: the ownership script text is evaluated against a fake document
// here, so the marker selector, the viewport hit test, the frame/timer race and the
// settled-once guard are all exercised. The scenarios cover a menu drawn over a
// selected message, over a message link, a menu drawn elsewhere leaving the native
// edit actions alone, a custom-web context with nothing native to add that still asks
// the page about the point, a query that fails or throws, viewport coordinates that no
// scroll offset moves, and two right-clicks whose checks are in flight together — only
// the latest one may pop a menu.
// Section 35 covers the composer's formatting actions. The page marks the composer's
// editor root, so a right-click on the composer asks whether the point is in the
// composer and appends Bold / Italic / Strikethrough / Inline Code / Code Block /
// Quote / Spoiler after the native items; each item calls back into the page's
// composer-format API. The scenarios cover the appended items and order, the click
// round-trip, a point outside the composer, a root carrying both markers leaving the
// page's menu the only one, and a formatting-only menu with no leading separator.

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
const menusBuilt = [];
const poppedMenus = [];
const addedWords = [];
// the custom-menu roots the page draws for a right-click, in viewport coordinates
const pageMenus = [];
// the actions the native menu applied through the page's composer-format API
const formatApplications = [];
const pageQueries = {
  scripts: [],
  pending: [],
  hold: false,
  fail: false,
  throwInQuery: false,
};
const switches = new Set();
const quitState = { quitting: false };
const virtualMicState = { starts: 0 };
const shareAudioState = { plan: null };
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
  shareAudioState.plan = null;
  configState.startMinimisedToTray = false;
  configState.customFrame = false;
  configState.minimiseToTray = false;
  configState.spellchecker = true;
  configState.syncs = 0;
  configState.windowState = { ...DEFAULT_STATE };
  createdWindows.length = 0;
  menusBuilt.length = 0;
  poppedMenus.length = 0;
  addedWords.length = 0;
  pageMenus.length = 0;
  formatApplications.length = 0;
  pageQueries.scripts.length = 0;
  pageQueries.pending.length = 0;
  pageQueries.hold = false;
  pageQueries.fail = false;
  pageQueries.throwInQuery = false;
  clipboard.writes.length = 0;
  shell.opened.length = 0;
  capturer.calls.length = 0;
  capturer.plan = () => Promise.resolve([]);
  ipcListeners.clear();
  try {
    fs.rmSync(path.join(tmpRoot, "userdata", "last-shared-source.json"), {
      force: true,
    });
  } catch {
    /* no prior record */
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

/**
 * Run the ownership script the native side built against a fake page: the
 * script text is evaluated as it would be in the page, with the roots the page
 * draws, the frame callback and the timer callback injected. `elementFromPoint`
 * hit-tests the drawn rects the way the browser does: the viewport coordinates of
 * the point pick a root, and the root answers `closest` for each marker it
 * carries. The `window` argument carries the composer-format API the menu items
 * call back into. Both callbacks are flushed, so a probe that races the other
 * one settles once.
 */
function runPageScript(script) {
  const frames = [];
  const timers = [];
  const value = new Function(
    "document",
    "requestAnimationFrame",
    "setTimeout",
    "window",
    `return (${script});`,
  )(
    {
      elementFromPoint(x, y) {
        if (pageQueries.throwInQuery) throw new Error("elementFromPoint broke");
        for (const menu of pageMenus) {
          if (
            x >= menu.left && x <= menu.left + menu.width &&
            y >= menu.top && y <= menu.top + menu.height
          ) {
            const markers = menu.markers ?? ["data-stoat-context-menu"];
            return {
              closest: (selector) =>
                markers.some((marker) => selector === `[${marker}]`)
                  ? menu
                  : null,
            };
          }
        }
        return null;
      },
    },
    (fn) => frames.push(fn),
    (fn) => timers.push(fn),
    {
      __stoatComposerFormat: {
        apply: (action) => {
          formatApplications.push(action);
          return true;
        },
      },
    },
  );
  for (const fn of frames) fn();
  for (const fn of timers) fn();
  return value;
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
      replacedMisspellings: [],
      send(channel, ...args) {
        this.sent.push(channel);
        this.sentArgs.push({ channel, args });
      },
      reload() {},
      setZoomLevel() {},
      getZoomLevel: () => 0,
      replaceMisspelling(text) {
        this.replacedMisspellings.push(text);
      },
      executeJavaScript(script, userGesture) {
        pageQueries.scripts.push({ script, userGesture });
        if (pageQueries.fail) return Promise.reject(new Error("frame gone"));
        if (pageQueries.hold) {
          return new Promise((resolve) => pageQueries.pending.push(resolve));
        }
        return runPageScript(script);
      },
      session: {
        addWordToSpellCheckerDictionary: (word) => {
          addedWords.push(word);
          return Promise.resolve();
        },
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
  getPath: (name) =>
    path.join(tmpRoot, "userdata", name === "userData" ? "" : String(name)),
  on() {},
  quit() {},
};

class Menu {
  constructor() {
    this.items = [];
    this.popups = 0;
    menusBuilt.push(this);
  }
  append(item) {
    this.items.push(item);
  }
  popup() {
    this.popups += 1;
    poppedMenus.push(this);
  }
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
const clipboard = {
  writes: [],
  writeText(text) {
    clipboard.writes.push(text);
  },
};
const shell = {
  opened: [],
  openExternal(url) {
    shell.opened.push(url);
    return Promise.resolve();
  },
};

globalThis.__STOAT_STUB__ = {
  electron: {
    app,
    BrowserWindow: FakeWindow,
    Menu,
    MenuItem,
    clipboard,
    desktopCapturer,
    ipcMain,
    nativeImage,
    session,
    shell,
  },
  config: configState,
  quitState,
  virtualMic: virtualMicState,
  shareAudio: shareAudioState,
};

// --- bundle the modules under test ---------------------------------------------

function stubPlugin() {
  const stubs = {
    "stub:electron": `const e = globalThis.__STOAT_STUB__.electron;
export const app = e.app;
export const BrowserWindow = e.BrowserWindow;
export const Menu = e.Menu;
export const MenuItem = e.MenuItem;
export const clipboard = e.clipboard;
export const desktopCapturer = e.desktopCapturer;
export const ipcMain = e.ipcMain;
export const nativeImage = e.nativeImage;
export const session = e.session;
export const shell = e.shell;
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
    "stub:shareAudio": `export const shareAudioFor = (id, options) => {
  const state = globalThis.__STOAT_STUB__.shareAudio;
  const decision = typeof state.plan === "function" ? state.plan(id, options) : null;
  return {
    id,
    kind: decision?.kind ?? "none",
    device: decision?.device ?? null,
    options,
  };
};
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

const isScreenSource = (source) => String(source.id).startsWith("screen:");
const pickerCapturer = ({
  phase1,
  phase2,
  screens,
  windowsLow,
  windowsHigh,
}) => {
  const capture = (raw, types) => {
    const filter = (list) => {
      const rows = list ?? [];
      if (types.length !== 1) return rows;
      return rows.filter((source) =>
        types[0] === "screen"
          ? isScreenSource(source)
          : !isScreenSource(source),
      );
    };
    if (raw && typeof raw.then === "function") return raw.then(filter);
    return Promise.resolve(filter(raw));
  };
  capturer.plan = (options) => {
    if (options.thumbnailSize.width === 0) return Promise.resolve(phase1);
    const types = options.types ?? ["screen", "window"];
    if (types.length === 1 && types[0] === "screen") {
      return capture(screens !== undefined ? screens : phase2, types);
    }
    if (types.length === 1 && types[0] === "window") {
      if (options.thumbnailSize.width >= 640) {
        return capture(
          windowsHigh !== undefined
            ? windowsHigh
            : windowsLow !== undefined
              ? windowsLow
              : phase2,
          types,
        );
      }
      return capture(
        windowsLow !== undefined ? windowsLow : phase2,
        types,
      );
    }
    return capture(phase2, types);
  };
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

const openPicker = async (audioRequested = false) => {
  const result = {};
  displayMedia.handler(
    { audioRequested },
    (streams) => {
      result.streams = streams;
    },
  );
  await flush();
  return result;
};

const LAST_SHARED_PATH = path.join(tmpRoot, "userdata", "last-shared-source.json");

// Perform one real picker share so the shell records the last actually-shared
// source, then clear the picker trace so the following resume assertions see
// only the request under test.
const seedLastShared = async (w, idx = 0) => {
  const seeded = await openPicker();
  fireIpc("screenPickerCallback", {}, idx, false);
  await flush();
  await flush();
  w.webContents.sent.length = 0;
  w.webContents.sentArgs.length = 0;
  capturer.calls.length = 0;
  return seeded;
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
  is("picker: three progressive thumbnail batches", batches.length, 3);
  is(
    "picker: every batch matches the payload requestId",
    batches.every((b) => b.requestId === pickerPayloads(w)[0][0].requestId),
    true,
  );
  is(
    "picker: screen batch maps exact matches at 640x360",
    batches[0].thumbnails.map((t) => [
      t.id,
      t.name,
      t.isFullScreen,
      t.image,
    ]),
    [["screen:1", "S1", true, jpegUrl("jpeg1")]],
  );
  is(
    "picker: window low batch maps exact matches at 320x180",
    batches[1].thumbnails.map((t) => [
      t.id,
      t.name,
      t.isFullScreen,
      t.image,
    ]),
    [["window:abc", "Firefox", false, jpegUrl("jpeg3")]],
  );
  is(
    "picker: window high batch repeats exact matches (upgrade)",
    batches[2].thumbnails.map((t) => [
      t.id,
      t.name,
      t.isFullScreen,
      t.image,
    ]),
    [["window:abc", "Firefox", false, jpegUrl("jpeg3")]],
  );
  is(
    "picker: capture sequence (phase 1, screen high, window low, window high)",
    capturer.calls.map((call) => ({
      types: call.types,
      width: call.thumbnailSize.width,
      height: call.thumbnailSize.height,
      icons: call.fetchWindowIcons,
    })),
    [
      { types: ["screen", "window"], width: 0, height: 0, icons: true },
      { types: ["screen"], width: 640, height: 360, icons: false },
      { types: ["window"], width: 320, height: 180, icons: false },
      { types: ["window"], width: 640, height: 360, icons: false },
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
  is(
    "picker: empty windows low skips the 640x360 upgrade",
    capturer.calls.length,
    3,
  );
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
  is("picker supersede: only newest request batches send", batches.length, 3);
  is(
    "picker supersede: every batch is the newest request",
    batches.every((b) => b.requestId === payloads.at(-1)[0].requestId),
    true,
  );
  is(
    "picker supersede: no old-request batch sends",
    batches.every((b) => b.requestId !== oldRequestId),
    true,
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
  is("picker recreated: fresh thumbnails send", batches.length, 3);
  is(
    "picker recreated: every fresh batch is the fresh request",
    batches.every((entry) => entry.requestId === pickerPayloads(b)[0][0].requestId),
    true,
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

// --- 26. progressive thumbnails: screens first, window low, then high upgrade ---

reset();
const progPhase1 = deferred();
const progScreens = deferred();
const progLow = deferred();
const progHigh = deferred();
capturer.plan = (options) => {
  if (options.thumbnailSize.width === 0) return progPhase1.promise;
  if (options.types.length === 1 && options.types[0] === "screen") {
    return progScreens.promise;
  }
  if (
    options.types.length === 1 &&
    options.types[0] === "window" &&
    options.thumbnailSize.width === 320
  ) {
    return progLow.promise;
  }
  if (
    options.types.length === 1 &&
    options.types[0] === "window" &&
    options.thumbnailSize.width === 640
  ) {
    return progHigh.promise;
  }
  return Promise.reject(new Error(`unexpected capture ${JSON.stringify(options)}`));
};
windowMod.createMainWindow();
{
  const w = win();
  const logs = [];
  const originalLog = console.log;
  console.log = (...args) => {
    logs.push(args.join(" "));
  };
  try {
    displayMedia.handler({ audioRequested: false }, () => {});
    progPhase1.resolve(screenSources);
    await flush();
    is(
      "picker progressive: payload opens before thumbnails",
      pickerPayloads(w).length,
      1,
    );
    is(
      "picker progressive: screen high and window low start in parallel",
      capturer.calls.map((call) => [
        call.types.join(","),
        call.thumbnailSize.width,
      ]),
      [
        ["screen,window", 0],
        ["screen", 640],
        ["window", 320],
      ],
    );
    is(
      "picker progressive: no high upgrade before window low resolves",
      capturer.calls.some(
        (call) =>
          call.types[0] === "window" && call.thumbnailSize.width === 640,
      ),
      false,
    );
    progScreens.resolve([
      capSource({ id: "screen:1", name: "S1", thumbnail: "screen-shot" }),
      capSource({ id: "screen:new", name: "S3", thumbnail: "screen-new" }),
    ]);
    await flush();
    let batches = thumbnailBatches(w);
    is(
      "picker progressive: screens send first at full preview size",
      batches.length,
      1,
    );
    is(
      "picker progressive: screen batch keeps exact matches only",
      batches[0].thumbnails.map((t) => [t.id, t.image]),
      [["screen:1", jpegUrl("screen-shot")]],
    );
    is(
      "picker progressive: high upgrade still waits for window low",
      capturer.calls.some(
        (call) =>
          call.types[0] === "window" && call.thumbnailSize.width === 640,
      ),
      false,
    );
    progLow.resolve([
      capSource({ id: "window:abc", name: "Firefox", thumbnail: "low-shot" }),
      capSource({ id: "window:new", name: "New app", thumbnail: "low-new" }),
    ]);
    await flush();
    batches = thumbnailBatches(w);
    is(
      "picker progressive: window low batch sends before the upgrade",
      batches.length,
      2,
    );
    is(
      "picker progressive: window low batch keeps exact matches only",
      batches[1].thumbnails.map((t) => [t.id, t.image]),
      [["window:abc", jpegUrl("low-shot")]],
    );
    is(
      "picker progressive: low batch triggers one 640x360 window upgrade",
      capturer.calls.filter(
        (call) =>
          call.types[0] === "window" && call.thumbnailSize.width === 640,
      ).length,
      1,
    );
    progHigh.resolve([
      capSource({ id: "window:abc", name: "Firefox", thumbnail: "high-shot" }),
      capSource({
        id: "window:renamed",
        name: "Elsewhere",
        thumbnail: "high-new",
      }),
    ]);
    await flush();
    batches = thumbnailBatches(w);
    is(
      "picker progressive: high-res batch replaces the same-key card",
      batches.length,
      3,
    );
    is(
      "picker progressive: high-res batch maps the exact key",
      batches[2].thumbnails.map((t) => [t.id, t.image]),
      [["window:abc", jpegUrl("high-shot")]],
    );
    is(
      "picker progressive: all batches share the payload requestId",
      batches.every(
        (batch) => batch.requestId === pickerPayloads(w)[0][0].requestId,
      ),
      true,
    );
    const timingLines = logs.filter((line) =>
      line.startsWith("[screen-picker] "),
    );
    is("picker progressive: timing line emitted once", timingLines.length, 1);
    is(
      "picker progressive: timing line has phases and counts, no names",
      timingLines.every(
        (line) =>
          !/S1|S3|Firefox|Elsewhere|window:/.test(line) &&
          /phase1=\d+ms first=\d+ms full=\d+ms sources=3/.test(line),
      ),
      true,
    );
    fireIpc("screenPickerCallback", {}, -1, false);
  } finally {
    console.log = originalLog;
  }
}

// --- 27. progressive stages stay gated by request settlement / supersede / owner ---

reset();
const cancelPhase1 = deferred();
const cancelScreens = deferred();
const cancelLow = deferred();
let cancelHighCalled = false;
capturer.plan = (options) => {
  if (options.thumbnailSize.width === 0) return cancelPhase1.promise;
  if (options.types.length === 1 && options.types[0] === "screen") {
    return cancelScreens.promise;
  }
  if (
    options.types.length === 1 &&
    options.types[0] === "window" &&
    options.thumbnailSize.width === 320
  ) {
    return cancelLow.promise;
  }
  if (options.thumbnailSize.width === 640) cancelHighCalled = true;
  return Promise.resolve([]);
};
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
  cancelPhase1.resolve(screenSources);
  await flush();
  fireIpc("screenPickerCallback", {}, -1, false);
  await flush();
  cancelScreens.resolve([
    capSource({ id: "screen:1", name: "S1", thumbnail: "late-screen" }),
  ]);
  cancelLow.resolve([
    capSource({ id: "window:abc", name: "Firefox", thumbnail: "late-low" }),
  ]);
  await flush();
  is("picker progressive cancel: callback cancelled", result.streams, null);
  is(
    "picker progressive cancel: late progressive batches dropped",
    thumbnailBatches(w).length,
    0,
  );
  is("picker progressive cancel: high upgrade never starts", cancelHighCalled, false);
}

reset();
const lateHigh = deferred();
let phase1Opens = 0;
let lowCaptures = 0;
let highCaptures = 0;
capturer.plan = (options) => {
  if (options.thumbnailSize.width === 0) {
    phase1Opens += 1;
    return Promise.resolve(screenSources);
  }
  if (options.types.length === 1 && options.types[0] === "screen") {
    return Promise.resolve([
      capSource({
        id: "screen:1",
        name: "S1",
        thumbnail: `screen-${phase1Opens}`,
      }),
    ]);
  }
  if (
    options.types.length === 1 &&
    options.types[0] === "window" &&
    options.thumbnailSize.width === 320
  ) {
    lowCaptures += 1;
    return Promise.resolve(
      lowCaptures === 1
        ? [
            capSource({
              id: "window:abc",
              name: "Firefox",
              thumbnail: "old-low",
            }),
          ]
        : [],
    );
  }
  if (
    options.types.length === 1 &&
    options.types[0] === "window" &&
    options.thumbnailSize.width === 640
  ) {
    highCaptures += 1;
    return highCaptures === 1 ? lateHigh.promise : Promise.resolve([]);
  }
  return Promise.resolve([]);
};
windowMod.createMainWindow();
{
  const w = win();
  await openPicker();
  const oldRequestId = pickerPayloads(w)[0][0].requestId;
  is(
    "picker upgrade supersede: first request sends screen and low batches",
    thumbnailBatches(w).length,
    2,
  );
  await openPicker();
  const beforeLate = thumbnailBatches(w).length;
  const newRequestId = pickerPayloads(w).at(-1)[0].requestId;
  lateHigh.resolve([
    capSource({ id: "window:abc", name: "Firefox", thumbnail: "old-high" }),
  ]);
  await flush();
  const afterLate = thumbnailBatches(w);
  is(
    "picker upgrade supersede: late old high-res batch dropped",
    afterLate.length,
    beforeLate,
  );
  is(
    "picker upgrade supersede: old high-res image never sent",
    afterLate.some(
      (batch) =>
        batch.requestId === oldRequestId &&
        batch.thumbnails.some((t) => t.image === jpegUrl("old-high")),
    ),
    false,
  );
  is(
    "picker upgrade supersede: old request kept only its screen and low batches",
    afterLate.filter((batch) => batch.requestId === oldRequestId).length,
    2,
  );
  is(
    "picker upgrade supersede: newest request batch is present",
    afterLate.some((batch) => batch.requestId === newRequestId),
    true,
  );
  fireIpc("screenPickerCallback", {}, -1, false);
  await flush();
}

reset();
const destroyHigh = deferred();
capturer.plan = (options) => {
  if (options.thumbnailSize.width === 0) return Promise.resolve(screenSources);
  if (options.types.length === 1 && options.types[0] === "screen") {
    return Promise.resolve([]);
  }
  if (
    options.types.length === 1 &&
    options.types[0] === "window" &&
    options.thumbnailSize.width === 320
  ) {
    return Promise.resolve([
      capSource({ id: "window:abc", name: "Firefox", thumbnail: "low-only" }),
    ]);
  }
  if (
    options.types.length === 1 &&
    options.types[0] === "window" &&
    options.thumbnailSize.width === 640
  ) {
    return destroyHigh.promise;
  }
  return Promise.resolve([]);
};
windowMod.createMainWindow();
{
  const w = win();
  await openPicker();
  is("picker upgrade destroyed: low batch sent", thumbnailBatches(w).length, 1);
  w.destroyed = true;
  destroyHigh.resolve([
    capSource({ id: "window:abc", name: "Firefox", thumbnail: "late-high" }),
  ]);
  await flush();
  is(
    "picker upgrade destroyed: late high batch dropped",
    thumbnailBatches(w).length,
    1,
  );
}

// --- 28. one-click resume hint: exact match bypasses the picker -----------------------------

const resumeHandler = ipcHandlers.get("screenPickerResume");
const resumeEvent = (w) => ({ sender: w.webContents });

reset();
pickerCapturer({ phase1: screenSources, phase2: screenSources });
windowMod.createMainWindow();
{
  const w = win();
  is("resume: handler registered", typeof resumeHandler, "function");
  is(
    "resume: wrong sender rejected",
    resumeHandler(
      { sender: {} },
      { id: "screen:1", name: "S1", isFullScreen: true, audio: false },
    ),
    false,
  );
  const result = await openPicker();
  is("resume: wrong sender did not arm", pickerPayloads(w).length, 1);
  is("resume: normal picker still pending", result.streams, undefined);
  fireIpc("screenPickerCallback", {}, -1, false);
  await flush();
}

reset();
shareAudioState.plan = (id) =>
  id === "screen:1"
    ? { kind: "system", device: "loopback" }
    : { kind: "none", device: null };
pickerCapturer({ phase1: screenSources, phase2: screenSources });
windowMod.createMainWindow();
{
  const w = win();
  await seedLastShared(w);
  is(
    "resume: hint accepted",
    resumeHandler(resumeEvent(w), {
      id: "screen:1",
      name: "S1",
      isFullScreen: true,
      audio: true,
    }),
    true,
  );
  const result = await openPicker(true);
  is("resume: exact match shares source", result.streams.video.id, "screen:1");
  is(
    "resume: system audio honored when allowed",
    result.streams.audio,
    "loopback",
  );
  is("resume: no picker payload", pickerPayloads(w).length, 0);
  is("resume: no thumbnail batches", thumbnailBatches(w).length, 0);
  is("resume: enumeration skips icons and thumbnails", capturer.calls, [
    {
      types: ["screen", "window"],
      fetchWindowIcons: false,
      thumbnailSize: { width: 0, height: 0 },
    },
  ]);
}

for (const c of [
  {
    label: "saved audio false",
    hintAudio: false,
    audioRequested: true,
    decision: { kind: "system", device: "loopback" },
    want: undefined,
  },
  {
    label: "request audio false",
    hintAudio: true,
    audioRequested: false,
    decision: { kind: "app", device: "applicationLoopback:42" },
    want: undefined,
  },
  {
    label: "source audio none",
    hintAudio: true,
    audioRequested: true,
    decision: { kind: "none", device: null },
    want: undefined,
  },
  {
    label: "app audio allowed",
    hintAudio: true,
    audioRequested: true,
    decision: { kind: "app", device: "applicationLoopback:42" },
    want: "applicationLoopback:42",
  },
]) {
  reset();
  shareAudioState.plan = () => c.decision;
  pickerCapturer({ phase1: screenSources, phase2: screenSources });
  windowMod.createMainWindow();
  {
    const w = win();
    await seedLastShared(w);
    resumeHandler(resumeEvent(w), {
      id: "screen:1",
      name: "S1",
      isFullScreen: true,
      audio: c.hintAudio,
    });
    const result = await openPicker(c.audioRequested);
    is(
      `resume audio (${c.label}): source`,
      result.streams.video.id,
      "screen:1",
    );
    is(
      `resume audio (${c.label}): streams.audio`,
      result.streams.audio,
      c.want,
    );
    is(`resume audio (${c.label}): no picker`, pickerPayloads(w).length, 0);
  }
}

reset();
pickerCapturer({ phase1: screenSources, phase2: screenSources });
windowMod.createMainWindow();
{
  const w = win();
  await seedLastShared(w);
  const accepted = resumeHandler(resumeEvent(w), {
    id: "screen:2",
    name: "S2-renamed",
    isFullScreen: true,
    audio: true,
  });
  is("resume fallback: hint for a source other than the last shared is rejected", accepted, false);
  const result = await openPicker();
  is("resume fallback: picker payload sent", pickerPayloads(w).length, 1);
  is("resume fallback: waits for picker answer", result.streams, undefined);
  fireIpc("screenPickerCallback", {}, 0, false);
  await flush();
  is(
    "resume fallback: picked source shares",
    result.streams.video.id,
    "screen:1",
  );
}

reset();
pickerCapturer({ phase1: screenSources, phase2: screenSources });
windowMod.createMainWindow();
{
  const w = win();
  await seedLastShared(w);
  resumeHandler(resumeEvent(w), {
    id: "screen:1",
    name: "S1",
    isFullScreen: false,
    audio: false,
  });
  const result = await openPicker();
  is(
    "resume fallback: fullscreen mismatch uses picker",
    pickerPayloads(w).length,
    1,
  );
  is("resume fallback: mismatch pending", result.streams, undefined);
  fireIpc("screenPickerCallback", {}, -1, false);
  await flush();
}

reset();
pickerCapturer({ phase1: screenSources, phase2: screenSources });
windowMod.createMainWindow();
{
  const w = win();
  is(
    "resume malformed: rejected",
    resumeHandler(resumeEvent(w), {
      id: "",
      name: "S1",
      isFullScreen: true,
      audio: true,
    }),
    false,
  );
  const result = await openPicker();
  is("resume malformed: normal picker used", pickerPayloads(w).length, 1);
  is("resume malformed: pending", result.streams, undefined);
  fireIpc("screenPickerCallback", {}, -1, false);
  await flush();
}

reset();
pickerCapturer({ phase1: screenSources, phase2: screenSources });
windowMod.createMainWindow();
{
  const w = win();
  await seedLastShared(w);
  is(
    "resume clear: matching hint accepted before clear",
    resumeHandler(resumeEvent(w), {
      id: "screen:1",
      name: "S1",
      isFullScreen: true,
      audio: false,
    }),
    true,
  );
  is(
    "resume clear: null clears hint",
    resumeHandler(resumeEvent(w), null),
    true,
  );
  const result = await openPicker();
  is("resume clear: normal picker used", pickerPayloads(w).length, 1);
  is("resume clear: pending", result.streams, undefined);
  fireIpc("screenPickerCallback", {}, -1, false);
  await flush();
}

reset();
pickerCapturer({ phase1: screenSources, phase2: screenSources });
windowMod.createMainWindow();
{
  const w = win();
  await seedLastShared(w);
  resumeHandler(resumeEvent(w), {
    id: "screen:1",
    name: "S1",
    isFullScreen: true,
    audio: false,
  });
  const first = await openPicker();
  is(
    "resume one-shot: first request shares",
    first.streams.video.id,
    "screen:1",
  );
  const second = await openPicker();
  is(
    "resume one-shot: second request opens picker",
    pickerPayloads(w).length,
    1,
  );
  is("resume one-shot: second waits for answer", second.streams, undefined);
  fireIpc("screenPickerCallback", {}, -1, false);
  await flush();
}

reset();
pickerCapturer({ phase1: screenSources, phase2: screenSources });
windowMod.createMainWindow();
{
  const w = win();
  await seedLastShared(w);
  resumeHandler(resumeEvent(w), {
    id: "screen:1",
    name: "S1",
    isFullScreen: true,
    audio: false,
  });
  const realNow = Date.now;
  Date.now = () => realNow() + 60_000;
  let result;
  try {
    result = await openPicker();
  } finally {
    Date.now = realNow;
  }
  is("resume expired: hint ignored", pickerPayloads(w).length, 1);
  is("resume expired: normal picker pending", result.streams, undefined);
  fireIpc("screenPickerCallback", {}, -1, false);
  await flush();
}

reset();
{
  const w = await (async () => {
    capturer.plan = () => Promise.resolve(screenSources);
    windowMod.createMainWindow();
    const w = win();
    await seedLastShared(w);
    const d = deferred();
    capturer.plan = (options) =>
      options.thumbnailSize.width === 0
        ? d.promise
        : Promise.resolve(screenSources);
    resumeHandler(resumeEvent(w), {
      id: "screen:1",
      name: "S1",
      isFullScreen: true,
      audio: true,
    });
    const result = {};
    displayMedia.handler({ audioRequested: true }, (streams) => {
      result.streams = streams;
    });
    w.destroyed = true;
    d.resolve(screenSources);
    await flush();
    is("resume destroyed: callback cancelled", result.streams, null);
    is("resume destroyed: no picker payload", pickerPayloads(w).length, 0);
    is(
      "resume destroyed: no listener",
      ipcListenerCount("screenPickerCallback"),
      0,
    );
    return w;
  })();
  void w;
}

reset();
{
  const first = deferred();
  const second = deferred();
  capturer.plan = () => Promise.resolve(screenSources);
  windowMod.createMainWindow();
  const w = win();
  await seedLastShared(w);
  let calls = 0;
  capturer.plan = (options) =>
    options.thumbnailSize.width === 0
      ? (calls += 1) === 1
        ? first.promise
        : second.promise
      : Promise.resolve(screenSources);
  resumeHandler(resumeEvent(w), {
    id: "screen:1",
    name: "S1",
    isFullScreen: true,
    audio: false,
  });
  const firstResult = {};
  const secondResult = {};
  displayMedia.handler({ audioRequested: false }, (streams) => {
    firstResult.streams = streams;
  });
  displayMedia.handler({ audioRequested: false }, (streams) => {
    secondResult.streams = streams;
  });
  second.resolve(screenSources);
  await flush();
  is(
    "resume superseded: second request opens picker",
    pickerPayloads(w).length,
    1,
  );
  first.resolve(screenSources);
  await flush();
  is("resume superseded: first answered cancelled", firstResult.streams, null);
  is(
    "resume superseded: second stays pending",
    secondResult.streams,
    undefined,
  );
  is("resume superseded: no extra picker payload", pickerPayloads(w).length, 1);
  fireIpc("screenPickerCallback", {}, -1, false);
  await flush();
}

reset();
pickerCapturer({
  phase1: [capSource({ id: "screen:1", name: "S1" })],
  phase2: screenSources,
});
windowMod.createMainWindow();
{
  const w = win();
  resumeHandler(resumeEvent(w), {
    id: "screen:9",
    name: "Nope",
    isFullScreen: true,
    audio: false,
  });
  const result = await openPicker();
  is(
    "resume single-source: shortcut still shares",
    result.streams.video.id,
    "screen:1",
  );
  is("resume single-source: no picker payload", pickerPayloads(w).length, 0);
  is(
    "resume single-source: no listener",
    ipcListenerCount("screenPickerCallback"),
    0,
  );
}

// --- 29. preselect hints are bound to the last actually-shared source ----------------------

reset();
pickerCapturer({ phase1: screenSources, phase2: screenSources });
windowMod.createMainWindow();
{
  const w = win();
  is(
    "preselect forged: hint before any share is rejected",
    resumeHandler(resumeEvent(w), {
      id: "screen:1",
      name: "S1",
      isFullScreen: true,
      audio: true,
    }),
    false,
  );
  const result = await openPicker();
  is("preselect forged: normal picker opens", pickerPayloads(w).length, 1);
  is("preselect forged: waits for picker answer", result.streams, undefined);
  fireIpc("screenPickerCallback", {}, -1, false);
  await flush();
}

reset();
pickerCapturer({ phase1: screenSources, phase2: screenSources });
windowMod.createMainWindow();
{
  const w = win();
  await seedLastShared(w, 0);
  is(
    "preselect forged: hint for a different source than the last shared is rejected",
    resumeHandler(resumeEvent(w), {
      id: "screen:2",
      name: "S2",
      isFullScreen: true,
      audio: true,
    }),
    false,
  );
  const result = await openPicker();
  is("preselect forged: different source opens the picker", pickerPayloads(w).length, 1);
  is("preselect forged: different source pending", result.streams, undefined);
  fireIpc("screenPickerCallback", {}, -1, false);
  await flush();
}

// Persistence across a window recreation (the update-relaunch path): the last
// shared source is in userData, not per-window memory.
reset();
pickerCapturer({ phase1: screenSources, phase2: screenSources });
windowMod.createMainWindow();
{
  const w1 = win();
  await seedLastShared(w1, 0);
  const stored = JSON.parse(fs.readFileSync(LAST_SHARED_PATH, "utf8"));
  is(
    "preselect persistence: last shared source recorded with id/name/fullscreen/timestamp",
    [
      stored.id,
      stored.name,
      stored.isFullScreen,
      typeof stored.at === "number" && Date.now() - stored.at < 10000,
    ],
    ["screen:1", "S1", true, true],
  );
  windowMod.createMainWindow();
  const w2 = win();
  capturer.calls.length = 0;
  is(
    "preselect persistence: matching hint accepted after window recreation",
    resumeHandler(resumeEvent(w2), {
      id: "screen:1",
      name: "S1",
      isFullScreen: true,
      audio: false,
    }),
    true,
  );
  const result = await openPicker();
  is("preselect persistence: shares the last source after recreation", result.streams.video.id, "screen:1");
  is("preselect persistence: no picker payload after recreation", pickerPayloads(w2).length, 0);
  is("preselect persistence: no capturer calls after recreation", capturer.calls.length, 1);
}

// --- 30. the native context menu: edit actions for what the right-click hit ---------------

const EDIT_FLAGS = {
  canUndo: false,
  canRedo: false,
  canCut: false,
  canCopy: false,
  canPaste: false,
  canDelete: false,
  canSelectAll: false,
  canEditRichly: false,
};

/** A right-click with nothing hit: no link, no selection, no spelling, no edit flags. */
const contextParams = (overrides = {}) => ({
  x: 10,
  y: 20,
  linkURL: "",
  linkText: "",
  pageURL: "https://stg.chat/app",
  frameURL: "https://stg.chat/app",
  srcURL: "",
  mediaType: "none",
  hasImageContents: false,
  isEditable: false,
  selectionText: "",
  titleText: "",
  altText: "",
  suggestedFilename: "",
  misspelledWord: "",
  dictionarySuggestions: [],
  spellcheckEnabled: false,
  menuSourceType: "mouse",
  editFlags: { ...EDIT_FLAGS },
  ...overrides,
});

/** What a built menu holds, separators included. */
const entries = (menu) =>
  menu.items.map((item) =>
    item.type === "separator"
      ? { separator: true }
      : { role: item.role ?? null, label: item.label },
  );

/** Fire one right-click and return the menu the handler popped, or null. The
 *  ownership check the handler runs is asynchronous, so it is awaited. */
const rightClick = async (window, params) => {
  const before = poppedMenus.length;
  window.webContents.emit(
    "context-menu",
    { preventDefault() {} },
    contextParams(params),
  );
  await flush();
  const popped = poppedMenus.slice(before);
  return popped.length === 0 ? null : popped.at(-1);
};

/** Draw the page's own context-menu roots, in viewport coordinates. */
const drawPageMenus = (menus) => {
  pageMenus.length = 0;
  pageMenus.push(...menus);
};

/** Click a menu item by its label, the way the native menu does. */
const clickItem = (menu, label) => {
  const item = menu.items.find((entry) => entry.label === label);
  item.click({}, item);
};

reset();
windowMod.createMainWindow();
{
  const w = win();
  const menu = await rightClick(w, {
    isEditable: true,
    selectionText: "a draft message",
    editFlags: {
      ...EDIT_FLAGS,
      ...Object.fromEntries(
        Object.keys(EDIT_FLAGS).map((flag) => [flag, flag !== "canEditRichly"]),
      ),
    },
  });
  is(
    "context menu: an editable target offers every edit action in menu order",
    entries(menu),
    [
      { role: "undo", label: "Undo" },
      { role: "redo", label: "Redo" },
      { separator: true },
      { role: "cut", label: "Cut" },
      { role: "copy", label: "Copy" },
      { role: "paste", label: "Paste" },
      { role: "pasteAsPlainText", label: "Paste as Plain Text" },
      { role: "delete", label: "Delete" },
      { role: "selectAll", label: "Select All" },
      { separator: true },
      { role: null, label: "Toggle spellcheck" },
    ],
  );
  is(
    "context menu: Copy is offered once for an editable target",
    entries(menu).filter((entry) => entry.role === "copy").length,
    1,
  );
  is(
    "context menu: exactly one menu is built and popped per right-click",
    [menusBuilt.length, poppedMenus.length, menu.popups],
    [1, 1, 1],
  );
}

reset();
windowMod.createMainWindow();
{
  const w = win();
  const menu = await rightClick(w, {
    isEditable: true,
    editFlags: { ...EDIT_FLAGS, canUndo: true, canPaste: true },
  });
  is(
    "context menu: only the supported edit actions are offered",
    entries(menu),
    [
      { role: "undo", label: "Undo" },
      { role: "paste", label: "Paste" },
      { role: "pasteAsPlainText", label: "Paste as Plain Text" },
      { separator: true },
      { role: null, label: "Toggle spellcheck" },
    ],
  );
}

reset();
windowMod.createMainWindow();
{
  const w = win();
  const menu = await rightClick(w, {
    selectionText: "a selected message",
    editFlags: { ...EDIT_FLAGS, canCopy: true, canSelectAll: true },
  });
  is("context menu: selected read-only text is copyable", entries(menu), [
    { role: "copy", label: "Copy" },
    { role: "selectAll", label: "Select All" },
  ]);
}

reset();
windowMod.createMainWindow();
{
  const w = win();
  const menu = await rightClick(w, { selectionText: "a selected message" });
  is(
    "context menu: read-only selection without copy flags still offers Copy",
    entries(menu),
    [
      { role: "copy", label: "Copy" },
      { role: "selectAll", label: "Select All" },
    ],
  );
}

// --- 31. links -----------------------------------------------------------------------------

reset();
windowMod.createMainWindow();
{
  const w = win();
  const menu = await rightClick(w, {
    linkURL: "https://stg.chat/app/message/1",
    linkText: "message link",
  });
  is("context menu: a link offers copy and open", entries(menu), [
    { role: null, label: "Copy Link" },
    { role: null, label: "Open Link" },
  ]);
  clickItem(menu, "Copy Link");
  is("context menu: Copy Link writes the link", clipboard.writes, [
    "https://stg.chat/app/message/1",
  ]);
  is("context menu: no Open Link ran yet", shell.opened, []);
  clickItem(menu, "Open Link");
  is("context menu: Open Link opens the link", shell.opened, [
    "https://stg.chat/app/message/1",
  ]);
}

reset();
windowMod.createMainWindow();
{
  const w = win();
  const menu = await rightClick(w, {
    linkURL: "file:///etc/hosts",
    isEditable: true,
    editFlags: { ...EDIT_FLAGS, canCopy: true },
  });
  is("context menu: a non-http link is not offered", entries(menu), [
    { role: "copy", label: "Copy" },
    { separator: true },
    { role: null, label: "Toggle spellcheck" },
  ]);
}

reset();
windowMod.createMainWindow();
{
  const w = win();
  const menu = await rightClick(w, {
    linkURL: "https://stg.chat/app/message/1",
    isEditable: true,
    misspelledWord: "teh",
    dictionarySuggestions: ["the"],
    editFlags: { ...EDIT_FLAGS, canUndo: true },
  });
  is(
    "context menu: edit actions, spelling and links are separated",
    entries(menu),
    [
      { role: "undo", label: "Undo" },
      { separator: true },
      { role: null, label: "the" },
      { role: null, label: "Add to dictionary" },
      { role: null, label: "Toggle spellcheck" },
      { separator: true },
      { role: null, label: "Copy Link" },
      { role: null, label: "Open Link" },
    ],
  );
}

// --- 32. spelling -----------------------------------------------------------------------------

reset();
windowMod.createMainWindow();
{
  const w = win();
  const menu = await rightClick(w, {
    isEditable: true,
    misspelledWord: "teh",
    dictionarySuggestions: ["the", "tea"],
  });
  is(
    "context menu: a misspelling offers suggestions, dictionary and toggle",
    entries(menu),
    [
      { role: null, label: "the" },
      { role: null, label: "tea" },
      { role: null, label: "Add to dictionary" },
      { role: null, label: "Toggle spellcheck" },
    ],
  );
  clickItem(menu, "the");
  is(
    "context menu: a suggestion replaces the misspelling",
    w.webContents.replacedMisspellings,
    ["the"],
  );
  clickItem(menu, "Add to dictionary");
  is("context menu: the word is added to the dictionary", addedWords, ["teh"]);
  is(
    "context menu: toggle spellcheck starts from the setting",
    configState.spellchecker,
    true,
  );
  clickItem(menu, "Toggle spellcheck");
  is(
    "context menu: toggle spellcheck turns it off",
    configState.spellchecker,
    false,
  );
  clickItem(menu, "Toggle spellcheck");
  is(
    "context menu: toggle spellcheck turns it back on",
    configState.spellchecker,
    true,
  );
}

reset();
windowMod.createMainWindow();
{
  const w = win();
  const menu = await rightClick(w, {
    misspelledWord: "teh",
    dictionarySuggestions: [],
  });
  is(
    "context menu: a misspelling without suggestions still offers dictionary and toggle",
    entries(menu),
    [
      { role: null, label: "Add to dictionary" },
      { role: null, label: "Toggle spellcheck" },
    ],
  );
}

reset();
windowMod.createMainWindow();
{
  const w = win();
  const menu = await rightClick(w, { isEditable: true });
  is(
    "context menu: an editable target without a misspelling offers only the toggle",
    entries(menu),
    [{ role: null, label: "Toggle spellcheck" }],
  );
  clickItem(menu, "Toggle spellcheck");
  is(
    "context menu: the toggle flips the setting without a misspelling",
    configState.spellchecker,
    false,
  );
  // the same right-click on a read-only target offers nothing, so no toggle
  const readOnly = await rightClick(w, {});
  is(
    "context menu: a read-only target without a misspelling offers no toggle",
    readOnly,
    null,
  );
}

// --- 33. a context the page draws its own menu for ------------------------------------------

reset();
windowMod.createMainWindow();
{
  const w = win();
  // Stoat's message, channel, user and notification menus are DOM menus: the
  // native menu has nothing to add, so it must stay out of the way
  const menu = await rightClick(w, {});
  is("context menu: a custom-menu context shows no native menu", menu, null);
  is(
    "context menu: no menu is built for a custom-menu context",
    menusBuilt.length,
    0,
  );
  is(
    "context menu: a context with nothing native to add still asks the page about the point",
    pageQueries.scripts.length,
    1,
  );
  const editable = await rightClick(w, {
    isEditable: true,
    editFlags: { ...EDIT_FLAGS, canCopy: true },
  });
  is(
    "context menu: an editable context builds exactly one menu",
    [
      menusBuilt.length,
      poppedMenus.length,
      editable.popups,
      editable.items.length,
    ],
    [1, 1, 1, 3],
  );
}

// --- 34. coordination with the page's own menu ------------------------------------------------

reset();
windowMod.createMainWindow();
{
  const w = win();
  // a selected Stoat message carries selectionText, so the native menu would
  // otherwise offer Copy next to the page's own menu drawn over the point
  drawPageMenus([{ left: 0, top: 0, width: 400, height: 120 }]);
  const menu = await rightClick(w, {
    selectionText: "a selected message",
    editFlags: { ...EDIT_FLAGS, canCopy: true },
  });
  is(
    "coordination: a menu drawn over a selected message wins the point",
    [menu, menusBuilt.length, pageQueries.scripts.length],
    [null, 0, 1],
  );
  is(
    "coordination: the query asks the page about the marker",
    [
      pageQueries.scripts[0].userGesture,
      pageQueries.scripts[0].script.includes("[data-stoat-context-menu]"),
    ],
    [true, true],
  );
}

reset();
windowMod.createMainWindow();
{
  const w = win();
  // a message link carries linkURL, and Stoat's message menu offers copy link too
  drawPageMenus([{ left: 0, top: 0, width: 400, height: 120 }]);
  const menu = await rightClick(w, {
    linkURL: "https://stg.chat/app/message/1",
    linkText: "message link",
  });
  is(
    "coordination: a menu drawn over a message link wins the point",
    [menu, menusBuilt.length],
    [null, 0],
  );
}

reset();
windowMod.createMainWindow();
{
  const w = win();
  // the page's menu is drawn over the message body, not over the point that was
  // right-clicked: the native edit actions still belong to the right-click
  drawPageMenus([{ left: 200, top: 0, width: 400, height: 120 }]);
  const menu = await rightClick(w, {
    isEditable: true,
    editFlags: { ...EDIT_FLAGS, canUndo: true, canPaste: true },
  });
  is(
    "coordination: edit actions survive a menu drawn elsewhere",
    entries(menu),
    [
      { role: "undo", label: "Undo" },
      { role: "paste", label: "Paste" },
      { role: "pasteAsPlainText", label: "Paste as Plain Text" },
      { separator: true },
      { role: null, label: "Toggle spellcheck" },
    ],
  );
  const spelling = await rightClick(w, {
    misspelledWord: "teh",
    dictionarySuggestions: ["the"],
  });
  is(
    "coordination: spelling survives a menu drawn elsewhere",
    entries(spelling),
    [
      { role: null, label: "the" },
      { role: null, label: "Add to dictionary" },
      { role: null, label: "Toggle spellcheck" },
    ],
  );
  is(
    "coordination: two right-clicks query the page twice",
    pageQueries.scripts.length,
    2,
  );
}

reset();
windowMod.createMainWindow();
{
  const w = win();
  // a right-click on bare page content: no menu is drawn, so nothing owns the point
  drawPageMenus([{ left: 0, top: 0, width: 400, height: 120 }]);
  const menu = await rightClick(w, {
    x: 10,
    y: 200,
    selectionText: "a selected message",
    editFlags: { ...EDIT_FLAGS, canCopy: true },
  });
  is(
    "coordination: a point outside every drawn menu keeps the native menu",
    [menu?.popups ?? 0, menusBuilt.length],
    [1, 1],
  );
  is("coordination: the native menu offers Copy", entries(menu), [
    { role: "copy", label: "Copy" },
  ]);
}

reset();
windowMod.createMainWindow();
{
  const w = win();
  // the click coordinates are viewport coordinates, the same space the drawn rects
  // live in: no scroll offset moves either one, so a point inside the drawn menu
  // wins and a point beside it keeps the native menu
  drawPageMenus([{ left: 100, top: 200, width: 200, height: 100 }]);
  const menu = await rightClick(w, {
    x: 150,
    y: 250,
    selectionText: "a selected message",
    editFlags: { ...EDIT_FLAGS, canCopy: true },
  });
  is(
    "coordination: a viewport point inside the drawn menu wins",
    menu,
    null,
  );
  const beside = await rightClick(w, {
    x: 350,
    y: 250,
    selectionText: "a selected message",
    editFlags: { ...EDIT_FLAGS, canCopy: true },
  });
  is(
    "coordination: a viewport point beside the drawn menu keeps the native menu",
    entries(beside),
    [{ role: "copy", label: "Copy" }],
  );
}

reset();
windowMod.createMainWindow();
{
  const w = win();
  // the query can fail: a destroyed frame, or a page that rejects the script
  pageQueries.fail = true;
  const menu = await rightClick(w, {
    selectionText: "a selected message",
    editFlags: { ...EDIT_FLAGS, canCopy: true },
  });
  is(
    "coordination: a failing query falls back to the native menu",
    [menu?.popups ?? 0, menusBuilt.length],
    [1, 1],
  );
  is("coordination: the fallback offers Copy", entries(menu), [
    { role: "copy", label: "Copy" },
  ]);
}

reset();
windowMod.createMainWindow();
{
  const w = win();
  // the probe itself throws inside the page: it must answer, not leave the check
  // unsettled and the native menu unshown forever
  pageQueries.throwInQuery = true;
  const menu = await rightClick(w, {
    selectionText: "a selected message",
    editFlags: { ...EDIT_FLAGS, canCopy: true },
  });
  is(
    "coordination: a query that throws in the page falls back to the native menu",
    [menu?.popups ?? 0, menusBuilt.length],
    [1, 1],
  );
}

reset();
windowMod.createMainWindow();
{
  const w = win();
  // two right-clicks in quick succession: the first check is still in flight when
  // the second arrives, so only the latest click may pop a menu
  pageQueries.hold = true;
  const first = contextParams({
    linkURL: "https://stg.chat/app/message/1",
    linkText: "message link",
  });
  const second = contextParams({
    isEditable: true,
    editFlags: { ...EDIT_FLAGS, canCopy: true },
  });
  w.webContents.emit("context-menu", { preventDefault() {} }, first);
  w.webContents.emit("context-menu", { preventDefault() {} }, second);
  is(
    "coordination: no menu pops while the ownership checks are in flight",
    [poppedMenus.length, menusBuilt.length, pageQueries.pending.length],
    [0, 0, 2],
  );

  // the second click's page does not own the point
  pageQueries.pending[1]({ menu: false, composer: false });
  await flush();
  is(
    "coordination: the latest click pops its own menu",
    [poppedMenus.length, menusBuilt.length, entries(poppedMenus[0])],
    [
      1,
      1,
      [
        { role: "copy", label: "Copy" },
        { separator: true },
        { role: null, label: "Toggle spellcheck" },
      ],
    ],
  );

  // the superseded click answers late: it must not pop a menu of its own
  pageQueries.pending[0]({ menu: false, composer: false });
  await flush();
  is(
    "coordination: a superseded check does not pop a second menu",
    [poppedMenus.length, poppedMenus[0].popups],
    [1, 1],
  );
}

// --- 35. the composer's formatting actions --------------------------------------------------

reset();
windowMod.createMainWindow();
{
  const w = win();
  // the right-click landed on the composer, whose marked root the page draws:
  // the formatting actions follow the native edit actions, separated from them
  drawPageMenus([
    {
      left: 0,
      top: 0,
      width: 400,
      height: 120,
      markers: ["data-stoat-composer"],
    },
  ]);
  const menu = await rightClick(w, {
    isEditable: true,
    editFlags: { ...EDIT_FLAGS, canUndo: true, canPaste: true },
  });
  is(
    "composer: a right-click on the composer appends the formatting actions",
    entries(menu),
    [
      { role: "undo", label: "Undo" },
      { role: "paste", label: "Paste" },
      { role: "pasteAsPlainText", label: "Paste as Plain Text" },
      { separator: true },
      { role: null, label: "Toggle spellcheck" },
      { separator: true },
      { role: null, label: "Bold" },
      { role: null, label: "Italic" },
      { role: null, label: "Strikethrough" },
      { role: null, label: "Inline Code" },
      { role: null, label: "Code Block" },
      { role: null, label: "Quote" },
      { role: null, label: "Spoiler" },
    ],
  );
  is(
    "composer: the ownership script asks about the composer marker",
    pageQueries.scripts[0].script.includes("[data-stoat-composer]"),
    true,
  );
  clickItem(menu, "Bold");
  is(
    "composer: clicking an item applies the action through the page's API",
    formatApplications,
    ["bold"],
  );
}

reset();
windowMod.createMainWindow();
{
  const w = win();
  // the drawn composer only covers the top of the viewport: a right-click below
  // it keeps the native menu and offers no formatting actions
  drawPageMenus([
    {
      left: 0,
      top: 0,
      width: 400,
      height: 120,
      markers: ["data-stoat-composer"],
    },
  ]);
  const menu = await rightClick(w, {
    x: 10,
    y: 200,
    selectionText: "a selected message",
    editFlags: { ...EDIT_FLAGS, canCopy: true },
  });
  is(
    "composer: a point outside the composer offers no formatting actions",
    entries(menu),
    [{ role: "copy", label: "Copy" }],
  );
}

reset();
windowMod.createMainWindow();
{
  const w = win();
  // the page's own menu is drawn over the point inside the composer: the page's
  // menu stays the only one, the formatting actions do not join it
  drawPageMenus([
    {
      left: 0,
      top: 0,
      width: 400,
      height: 120,
      markers: ["data-stoat-context-menu", "data-stoat-composer"],
    },
  ]);
  const menu = await rightClick(w, {
    isEditable: true,
    editFlags: { ...EDIT_FLAGS, canUndo: true, canPaste: true },
  });
  is(
    "composer: a root carrying both markers leaves the page's menu the only one",
    [menu, menusBuilt.length],
    [null, 0],
  );
}

reset();
windowMod.createMainWindow();
{
  const w = win();
  // nothing the native side can offer on its own: the formatting actions stand
  // alone, without a leading separator
  drawPageMenus([
    {
      left: 0,
      top: 0,
      width: 400,
      height: 120,
      markers: ["data-stoat-composer"],
    },
  ]);
  const menu = await rightClick(w, {});
  is(
    "composer: a formatting-only menu leads with Bold, not a separator",
    entries(menu),
    [
      { role: null, label: "Bold" },
      { role: null, label: "Italic" },
      { role: null, label: "Strikethrough" },
      { role: null, label: "Inline Code" },
      { role: null, label: "Code Block" },
      { role: null, label: "Quote" },
      { role: null, label: "Spoiler" },
    ],
  );
}

// --- cleanup -------------------------------------------------------------------------------

fs.rmSync(tmpRoot, { recursive: true, force: true });

console.log(`window-electron: ${checks} checks OK`);
