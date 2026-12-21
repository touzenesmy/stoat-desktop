// Tray icon + context menu behaviour (src/native/tray.ts), bundled by esbuild
// with the Electron Tray/Menu/nativeImage imports stubbed onto fakes:
//   - updateTrayMenu() before initTray() is a no-op (window show/hide events can
//     fire before the tray exists; the old code threw on `tray!`)
//   - init order: constructor image, then tooltip, then the context menu; no
//     redundant setImage after setContextMenu
//   - the built Menu is retained by the module across setContextMenu() calls
//     (proved with WeakRef + --expose-gc: the tray stub only stores WeakRefs, so
//     an inline menu would be collected, and right-clicking would show nothing
//     on Windows)
//   - menu content follows window visibility, update phase/rollback/errors and
//     the installing/Quit-disabled guard; Check for updates is present
//   - no duplicate menu handling: one click listener, no right-click/popUp
//     handler, one setContextMenu per update

import { build } from "esbuild";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(
  fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"),
);

let checks = 0;
const is = (label, actual, expected) => {
  assert.deepEqual(actual, expected, label);
  checks += 1;
};

// --- fakes ----------------------------------------------------------------------

const state = {
  visible: true,
  alive: true,
  updateChannel: "prerelease",
  canUpdate: true,
  installing: false,
  phase: "idle",
  latest: undefined,
  rollback: false,
  lastError: undefined,
  calls: [],
};

const createdTrays = [];
const menuRefs = [];
const trayEvents = new Map();
const trayLog = [];

class FakeTray {
  constructor(image) {
    this.image = image;
    this.destroyed = false;
    this.tooltip = undefined;
    this.contextMenuCalls = 0;
    this.setImageCalls = 0;
    this.popUpCalls = 0;
    createdTrays.push(this);
    trayLog.push(["new", image]);
  }
  setToolTip(text) {
    this.tooltip = text;
    trayLog.push(["tooltip", text]);
  }
  setImage(image) {
    this.setImageCalls += 1;
    this.image = image;
    trayLog.push(["image", image]);
  }
  setContextMenu(menu) {
    this.contextMenuCalls += 1;
    // deliberately retain only a WeakRef: the module must keep the real menu
    menuRefs.push(new WeakRef(menu));
    trayLog.push(["contextMenu"]);
  }
  popUpContextMenu() {
    this.popUpCalls += 1;
  }
  isDestroyed() {
    return this.destroyed;
  }
  on(name, fn) {
    const list = trayEvents.get(name) ?? [];
    list.push(fn);
    trayEvents.set(name, list);
    return this;
  }
  emit(name, ...args) {
    for (const fn of [...(trayEvents.get(name) ?? [])]) fn(...args);
  }
}

class FakeMenu {
  constructor(template) {
    this.template = template;
  }
  items() {
    return this.template.filter((entry) => entry.type !== "separator");
  }
  find(label) {
    return this.items().find((entry) => entry.label === label);
  }
  labels() {
    return this.items().map((entry) => entry.label);
  }
}

const Menu = {
  buildFromTemplate(template) {
    const menu = new FakeMenu(template);
    menuRefs.push(new WeakRef(menu));
    return menu;
  },
};

const nativeImage = {
  createFromDataURL: (dataUrl) => ({ dataUrl }),
};

globalThis.__TRAY_STUB__ = {
  electron: { Tray: FakeTray, Menu, nativeImage },
  state,
  window: {
    focusMainWindow: () => state.calls.push(["focusMainWindow"]),
    quitApp: () => state.calls.push(["quitApp"]),
  },
  update: {
    canUpdate: () => state.canUpdate,
    checkNow: () => state.calls.push(["checkNow"]),
    isInstallingUpdate: () => state.installing,
    openUpdateLog: () => state.calls.push(["openUpdateLog"]),
    restartForUpdate: () => state.calls.push(["restartForUpdate"]),
    updateLastError: () => state.lastError,
    updateState: () => ({
      phase: state.phase,
      latest: state.latest,
      rollback: state.rollback,
    }),
  },
};

function stubPlugin() {
  const stubs = {
    "stub:electron": `const e = globalThis.__TRAY_STUB__.electron;
export const Tray = e.Tray;
export const Menu = e.Menu;
export const nativeImage = e.nativeImage;
`,
    "stub:config": `export const config = {
  get updateChannel() {
    return globalThis.__TRAY_STUB__.state.updateChannel;
  },
};
`,
    "stub:update": `const u = globalThis.__TRAY_STUB__.update;
export const canUpdate = () => u.canUpdate();
export const checkNow = () => u.checkNow();
export const isInstallingUpdate = () => u.isInstallingUpdate();
export const openUpdateLog = () => u.openUpdateLog();
export const restartForUpdate = () => u.restartForUpdate();
export const updateLastError = () => u.updateLastError();
export const updateState = () => u.updateState();
`,
    "stub:updaterCore": `export const normalizeChannel = (value) =>
  value === "prerelease" ? "prerelease" : "main";
`,
    "stub:window": `const w = globalThis.__TRAY_STUB__.window;
export const focusMainWindow = () => w.focusMainWindow();
export const quitApp = () => w.quitApp();
export const windowAlive = () => Boolean(globalThis.__TRAY_STUB__.state.alive);
export const mainWindow = {
  isVisible: () => Boolean(globalThis.__TRAY_STUB__.state.visible),
  hide: () => globalThis.__TRAY_STUB__.state.calls.push(["hide"]),
};
`,
    "stub:asset": `export default "data:image/png;base64,AA==";
`,
  };
  return {
    name: "stoat-tray-stubs",
    setup(buildApi) {
      const map = {
        electron: "stub:electron",
        "./config": "stub:config",
        "./update": "stub:update",
        "./updaterCore": "stub:updaterCore",
        "./window": "stub:window",
      };
      buildApi.onResolve({ filter: /.*/ }, (args) => {
        if (map[args.path]) {
          return { path: map[args.path], namespace: "stub" };
        }
        if (/\?asset$/.test(args.path)) {
          return { path: "stub:asset", namespace: "stub" };
        }
        return null;
      });
      buildApi.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({
        contents: stubs[args.path],
        loader: "js",
      }));
    },
  };
}

const { outputFiles } = await build({
  stdin: {
    contents: `import * as trayModule from "./tray";
export const trayMod = trayModule;
`,
    resolveDir: path.join(repoRoot, "src/native"),
  },
  bundle: true,
  format: "esm",
  write: false,
  platform: "node",
  target: "node20",
  plugins: [stubPlugin()],
});

const { trayMod } = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].text).toString("base64")
);

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const collectGarbage = async () => {
  assert.equal(typeof globalThis.gc, "function", "run with --expose-gc");
  await tick(5);
  globalThis.gc();
  await tick(5);
  globalThis.gc();
  await tick(5);
};

// --- 1. pre-init update is a no-op ---------------------------------------------

{
  trayMod.updateTrayMenu();
  trayMod.refreshTrayMenu();
  is("pre-init update: no tray created", createdTrays.length, 0);
  is("pre-init update: no menu built", menuRefs.length, 0);
}

// Helper: run fn against the latest menu without keeping a strong reference in
// the calling scope (the retention proof below relies on it being collectable).
const withLatestMenu = (fn) => fn(menuRefs.at(-1).deref());

// --- 2. init order and initial menu --------------------------------------------

{
  trayMod.initTray();
  is("init: one tray created", createdTrays.length, 1);
  const tray = createdTrays[0];
  is(
    "init: image, tooltip, then context menu (no redundant setImage)",
    trayLog.map((entry) => entry[0]),
    ["new", "tooltip", "contextMenu"],
  );
  is("init: tray tooltip text", tray.tooltip, "Stoat for Desktop");
  is("init: setImage not called again", tray.setImageCalls, 0);
  is("init: context menu set once", tray.contextMenuCalls, 1);
  is(
    "init: click listener registered once",
    (trayEvents.get("click") ?? []).length,
    1,
  );
  is(
    "init: no right-click listener (native menu handles right-click)",
    (trayEvents.get("right-click") ?? []).length,
    0,
  );
  is(
    "init: menu set",
    withLatestMenu((menu) => menu instanceof FakeMenu),
    true,
  );
  is(
    "init: initial labels",
    withLatestMenu((menu) => menu.labels()),
    [
      "Stoat for Desktop",
      "Version",
      "Check for updates…",
      "Hide App",
      "Quit App",
    ],
  );
  is(
    "init: Version submenu shows channel",
    withLatestMenu((menu) => menu.find("Version").submenu.labels()),
    [`${pkg.version} (Prerelease)`],
  );
  is(
    "init: Quit enabled when not installing",
    withLatestMenu((menu) => menu.find("Quit App").enabled),
    true,
  );
  is("init: no duplicate popUp handling", tray.popUpCalls, 0);
}

// --- 3. the built menu is retained across setContextMenu (GC proof) ------------

{
  await collectGarbage();
  is("retention: latest menu alive after GC", !!menuRefs.at(-1).deref(), true);

  // A second update replaces the retained menu: the new one must stay alive and
  // the previous one must be collectable (proves the weak stub really lets old
  // menus go and the module holds exactly the current one).
  const first = menuRefs.at(-1);
  state.visible = false;
  trayMod.updateTrayMenu();
  const second = menuRefs.at(-1);
  is("retention: new menu built on update", second !== first, true);
  await collectGarbage();
  is("retention: new menu alive after GC", !!second.deref(), true);
  is("retention: previous menu released", first.deref(), undefined);
  is(
    "retention: tray still points at the latest menu",
    createdTrays[0].contextMenuCalls,
    2,
  );
}

// --- 4. menu follows window hide/show and click actions ------------------------

{
  is(
    "hide state: label is Show App",
    withLatestMenu((menu) => menu.labels().includes("Show App")),
    true,
  );
  is(
    "hide state: no Hide App label",
    withLatestMenu((menu) => menu.labels().includes("Hide App")),
    false,
  );
  withLatestMenu((menu) => menu.find("Show App").click());
  is("Show App click focuses the window", state.calls.at(-1), [
    "focusMainWindow",
  ]);

  state.visible = true;
  state.calls.length = 0;
  trayMod.updateTrayMenu();
  is(
    "show state: label is Hide App",
    withLatestMenu((menu) => menu.labels().includes("Hide App")),
    true,
  );
  withLatestMenu((menu) => menu.find("Hide App").click());
  is("Hide App click hides the window", state.calls.at(-1), ["hide"]);

  // Tray left-click toggles the window the same way.
  state.visible = true;
  state.calls.length = 0;
  createdTrays[0].emit("click");
  is("tray click while visible hides", state.calls.at(-1), ["hide"]);
  state.visible = false;
  createdTrays[0].emit("click");
  is("tray click while hidden focuses", state.calls.at(-1), [
    "focusMainWindow",
  ]);
  state.visible = true;
}

// --- 5. update phases and the installing guard ---------------------------------

const phaseCases = [
  {
    label: "canUpdate false hides update entries",
    mutate: () => {
      state.canUpdate = false;
      state.phase = "idle";
    },
    wantLabel: undefined,
    wantCheck: false,
  },
  {
    label: "idle shows Check for updates",
    mutate: () => {
      state.canUpdate = true;
      state.phase = "idle";
      state.lastError = undefined;
    },
    wantLabel: "Check for updates…",
    wantCheck: true,
  },
  {
    label: "idle with lastError shows failure + Check",
    mutate: () => {
      state.lastError = "feed 500";
    },
    wantLabel: "Last update check failed — open log",
    wantCheck: true,
  },
  {
    label: "checking",
    mutate: () => {
      state.lastError = undefined;
      state.phase = "checking";
    },
    wantLabel: "Checking for updates…",
    wantCheck: false,
  },
  {
    label: "downloading",
    mutate: () => {
      state.phase = "downloading";
      state.latest = "1.7.14";
    },
    wantLabel: "Downloading 1.7.14…",
    wantCheck: false,
  },
  {
    label: "downloaded upgrade",
    mutate: () => {
      state.phase = "downloaded";
      state.latest = "1.7.14";
      state.rollback = false;
    },
    wantLabel: "Restart to update (1.7.14)",
    wantCheck: false,
    click: "restartForUpdate",
  },
  {
    label: "downloaded rollback",
    mutate: () => {
      state.phase = "downloaded";
      state.latest = "1.7.13";
      state.rollback = true;
    },
    wantLabel: "Restart to roll back (1.7.13)",
    wantCheck: false,
  },
  {
    label: "failed",
    mutate: () => {
      state.phase = "failed";
      state.latest = "1.7.14";
      state.rollback = false;
    },
    wantLabel: "Update failed (1.7.14) — open log",
    wantCheck: false,
    click: "openUpdateLog",
  },
  {
    label: "checkerror",
    mutate: () => {
      state.phase = "checkerror";
      state.latest = undefined;
      state.lastError = undefined;
    },
    wantLabel: "Update check failed — open log",
    wantCheck: false,
    click: "openUpdateLog",
  },
  {
    label: "uptodate",
    mutate: () => {
      state.phase = "uptodate";
    },
    wantLabel: "Up to date",
    wantCheck: false,
  },
  {
    label: "installing",
    mutate: () => {
      state.phase = "installing";
      state.latest = "1.7.14";
      state.installing = true;
    },
    wantLabel: "Installing 1.7.14…",
    wantCheck: false,
  },
];

for (const c of phaseCases) {
  c.mutate();
  state.calls.length = 0;
  trayMod.refreshTrayMenu();
  const labels = withLatestMenu((menu) => menu.labels());
  if (c.wantLabel) {
    is(
      `${c.label}: expected label present`,
      labels.includes(c.wantLabel),
      true,
    );
    if (c.click) {
      const enabled = withLatestMenu(
        (menu) => menu.find(c.wantLabel).enabled !== false,
      );
      is(`${c.label}: item enabled`, enabled, true);
      withLatestMenu((menu) => menu.find(c.wantLabel).click());
      is(`${c.label}: click action`, state.calls.at(-1)[0], c.click);
    }
  } else {
    is(
      `${c.label}: no update action labels`,
      labels.some((label) =>
        /update|Downloading|Checking|Up to date|Restart/i.test(label || ""),
      ),
      false,
    );
  }
  if (c.wantCheck) {
    is(
      `${c.label}: Check for updates present`,
      labels.includes("Check for updates…"),
      true,
    );
    state.calls.length = 0;
    withLatestMenu((menu) => menu.find("Check for updates…").click());
    is(`${c.label}: Check click action`, state.calls.at(-1)[0], "checkNow");
  }
  if (
    ["idle with lastError shows failure + Check", "installing"].includes(
      c.label,
    )
  ) {
    is(
      `${c.label}: Quit item disabled flag`,
      withLatestMenu((menu) => menu.find("Quit App").enabled),
      c.label === "installing" ? false : true,
    );
  }
  if (c.label === "idle with lastError shows failure + Check") {
    state.calls.length = 0;
    withLatestMenu((menu) =>
      menu.find("Last update check failed — open log").click(),
    );
    is(
      "idle with lastError: failure entry clicks open log",
      state.calls.at(-1)[0],
      "openUpdateLog",
    );
  }
}

// --- 6. Quit disabled while installing, and click still routes to quitApp ----

{
  state.installing = true;
  state.phase = "installing";
  state.canUpdate = true;
  state.latest = "1.7.14";
  state.calls.length = 0;
  trayMod.refreshTrayMenu();
  is(
    "installing: Quit disabled",
    withLatestMenu((menu) => menu.find("Quit App").enabled),
    false,
  );
  is(
    "installing: disabled notice present",
    withLatestMenu((menu) =>
      menu
        .labels()
        .includes("Downloading update — Quit is disabled until it finishes"),
    ),
    true,
  );
  is(
    "installing: no Check for updates while installing",
    withLatestMenu((menu) => menu.labels().includes("Check for updates…")),
    false,
  );

  state.installing = false;
  state.phase = "idle";
  state.latest = undefined;
  trayMod.refreshTrayMenu();
  is(
    "after install: Quit enabled",
    withLatestMenu((menu) => menu.find("Quit App").enabled),
    true,
  );
  state.calls.length = 0;
  withLatestMenu((menu) => menu.find("Quit App").click());
  is("Quit click calls quitApp", state.calls.at(-1), ["quitApp"]);
}

// --- 7. one menu handling path, one setContextMenu per update -----------------

{
  const tray = createdTrays[0];
  const before = tray.contextMenuCalls;
  const logBefore = trayLog.length;
  trayMod.updateTrayMenu();
  is("update: one setContextMenu call", tray.contextMenuCalls, before + 1);
  is(
    "update: no image/tooltip side effects on refresh",
    trayLog.slice(logBefore).map((entry) => entry[0]),
    ["contextMenu"],
  );
  is(
    "no right-click listener added",
    (trayEvents.get("right-click") ?? []).length,
    0,
  );
  is("no popUpContextMenu calls", tray.popUpCalls, 0);
  is("still one click listener", (trayEvents.get("click") ?? []).length, 1);
}

console.log(`tray: ${checks} checks OK`);
