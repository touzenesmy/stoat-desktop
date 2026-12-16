// Focus gating for voice keybinds (src/native/voiceKeys/index.ts): the module
// is bundled by esbuild with Electron stubbed onto fakes, then setBindings()
// and Electron `before-input-event` presses are driven against fake windows
// that model focus — a press only reaches the renderer while its window is
// focused, blur releases still deliver so the mic never sticks, and stale
// releases from suppressed presses are dropped.
//
// Why before-input-event and not uiohook: on Windows, uiohook-napi stops
// delivering key events while WebRTC holds the microphone and the Electron app
// is focused (upstream issue #54 / #42), which is exactly while voice keybinds
// are used. Focused input from Electron itself is unaffected and is inherently
// focus-only.
//
// Scenarios: a focused window delivers presses and releases without starting
// uiohook; blur suppresses until refocus; blur during a hold delivers the
// release once; a stale release after refocus is dropped; a keyup after refocus
// is dropped; status still goes out while unfocused; switching targets flushes
// the old window's hold and detaches its listeners; window destruction drops
// the flush release and detaches; destroyVoiceKeys() detaches; blur with
// nothing held emits nothing; and hide/show without focus keeps the gate
// closed; rawKeyDown/auto-repeat/char filtering; rebinding while held releases
// the old hold; lock-screen and suspend release a held push-to-talk.

import { build } from "esbuild";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

let checks = 0;
const is = (label, actual, expected) => {
  assert.deepEqual(actual, expected, label);
  checks += 1;
};

const ev = (action, pressed) => ({ action, pressed });
const CTRL = "ControlLeft";
const M = "KeyM";
const BINDS = {
  voice_push_to_talk: ["ControlLeft"],
  voice_toggle_mute: ["KeyM"],
};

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
    off(name, fn) {
      this.removeListener(name, fn);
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

const FOCUS_EVENTS = ["focus", "blur", "hide", "minimize", "show"];

function makeWindow() {
  const events = emitter();
  const win = {
    focused: false,
    events,
    on: (name, fn) => events.on(name, fn),
    off: (name, fn) => events.off(name, fn),
    listenerCount: (name) => events.listenerCount(name),
    isFocused: () => win.focused,
    focus() {
      win.focused = true;
      events.emit("focus");
    },
    blur() {
      win.focused = false;
      events.emit("blur");
    },
    hide() {
      win.focused = false;
      events.emit("hide");
    },
    minimize() {
      win.focused = false;
      events.emit("minimize");
    },
    // a shown window is not necessarily the focused one
    show() {
      events.emit("show");
    },
  };
  return win;
}

function makeContents() {
  const contents = Object.assign(emitter(), {
    sent: [],
    send(channel, payload) {
      this.sent.push({ channel, payload });
    },
    isDestroyed() {
      return Boolean(this.destroyed);
    },
    destroyed: false,
    window: undefined,
    mainFrame: null,
  });
  contents.mainFrame = contents;
  return contents;
}

const eventsOf = (contents) =>
  contents.sent
    .filter((e) => e.channel === "voiceKeys:event")
    .map((e) => e.payload);

const statusOf = (contents) =>
  contents.sent.filter((e) => e.channel === "voiceKeys:status").at(-1)?.payload;

const listenersOf = (win) =>
  FOCUS_EVENTS.map((name) => win.listenerCount(name));

const handlers = new Map();

globalThis.__STOAT_STUB__ = {
  electron: {
    app: { whenReady: () => Promise.resolve() },
    BrowserWindow: {
      fromWebContents: (contents) => contents.window ?? undefined,
    },
    globalShortcut: { register: () => true, unregister: () => true },
    ipcMain: {
      handle: (name, fn) => handlers.set(name, fn),
    },
    powerMonitor: {
      events: {},
      on(name, fn) {
        (this.events[name] ??= []).push(fn);
      },
      off(name, fn) {
        const list = this.events[name] ?? [];
        const i = list.indexOf(fn);
        if (i !== -1) list.splice(i, 1);
      },
    },
    shell: { openExternal: async () => {} },
    systemPreferences: { isTrustedAccessibilityClient: () => true },
  },
  uiohook: {
    events: {},
    started: false,
    stopCount: 0,
    on(name, fn) {
      (this.events[name] ??= []).push(fn);
    },
    start() {
      this.started = true;
    },
    stop() {
      this.stopCount += 1;
    },
  },
};

const stub = globalThis.__STOAT_STUB__.uiohook;

let lastContents;
const setBindings = (contents, binds) => {
  lastContents = contents;
  return handlers.get("voiceKeys:setBindings")(
    { sender: contents, senderFrame: contents },
    binds,
  );
};

const keydown = (code, contents = lastContents) => {
  contents.emit(
    "before-input-event",
    {},
    { type: "keyDown", code, isAutoRepeat: false },
  );
};

const keyup = (code, contents = lastContents) => {
  contents.emit(
    "before-input-event",
    {},
    { type: "keyUp", code, isAutoRepeat: false },
  );
};

// --- bundle the module under test ------------------------------------------------

function stubPlugin() {
  const stubs = {
    "stub:electron": `const e = globalThis.__STOAT_STUB__.electron;
export const app = e.app;
export const BrowserWindow = e.BrowserWindow;
export const globalShortcut = e.globalShortcut;
export const ipcMain = e.ipcMain;
export const powerMonitor = e.powerMonitor;
export const shell = e.shell;
export const systemPreferences = e.systemPreferences;
`,
    "stub:virtualMic": `export const isWayland = false;
export const startVirtualMic = async () => {};
`,
    "stub:dbus": `export const variantValue = (type, value) => [type, value];
`,
    "stub:uiohook": `export const uIOhook = globalThis.__STOAT_STUB__.uiohook;
`,
  };
  return {
    name: "stoat-voicekeys-stubs",
    setup(build) {
      build.onResolve({ filter: /^electron$/ }, () => ({
        namespace: "stub",
        path: "stub:electron",
      }));
      build.onResolve({ filter: /^\.\.\/virtualMic(\.ts)?$/ }, () => ({
        namespace: "stub",
        path: "stub:virtualMic",
      }));
      build.onResolve({ filter: /^dbus-native$/ }, () => ({
        namespace: "stub",
        path: "stub:dbus",
      }));
      build.onResolve({ filter: /^uiohook-napi$/ }, () => ({
        namespace: "stub",
        path: "stub:uiohook",
      }));
      build.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({
        contents: stubs[args.path],
        loader: "js",
      }));
    },
  };
}

const { outputFiles } = await build({
  stdin: {
    contents: `import * as voiceKeys from "./voiceKeys/index";
export const mod = voiceKeys;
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
const { mod } = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].text).toString("base64")
);

// --- 1. a focused window delivers presses and releases ---------------------------

const winA = makeWindow();
winA.focused = true;
const a = makeContents();
a.window = winA;
{
  await setBindings(a, BINDS);
  is("s1: focused backend", statusOf(a).backend, "focused");
  is("s1: active actions", statusOf(a).active, [
    "voice_push_to_talk",
    "voice_toggle_mute",
  ]);
  is("s1: uiohook not started", stub.started, false);
  keydown(CTRL);
  keyup(CTRL);
  keydown(M);
  keyup(M);
  is("s1: focused delivers press and release", eventsOf(a), [
    ev("voice_push_to_talk", true),
    ev("voice_push_to_talk", false),
    ev("voice_toggle_mute", true),
    ev("voice_toggle_mute", false),
  ]);
}

// --- 2. blur suppresses until refocus -----------------------------------------------

{
  winA.blur();
  keydown(M);
  keyup(M);
  is("s2: unfocused press and release dropped", eventsOf(a).length, 4);
  winA.focus();
  keydown(M);
  keyup(M);
  is("s2: refocus delivers", eventsOf(a).slice(4), [
    ev("voice_toggle_mute", true),
    ev("voice_toggle_mute", false),
  ]);
}

// --- 3. blur during a hold delivers the release once ------------------------------------

{
  keydown(CTRL);
  is("s3: held press delivered", eventsOf(a).length, 7);
  winA.blur();
  is("s3: blur release delivered", eventsOf(a).length, 8);
  is(
    "s3: blur release is the ptt release",
    eventsOf(a).at(-1),
    ev("voice_push_to_talk", false),
  );
  keyup(CTRL);
  is("s3: keyup after blur emits nothing", eventsOf(a).length, 8);
  winA.focus();
  keydown(CTRL);
  keyup(CTRL);
  is("s3: refocus pair", eventsOf(a).slice(8), [
    ev("voice_push_to_talk", true),
    ev("voice_push_to_talk", false),
  ]);
  winA.blur();
  is("s3: idle blur emits nothing", eventsOf(a).length, 10);
}

// --- 4. a stale release after refocus is dropped -------------------------------------------

{
  keydown(M);
  keyup(M);
  is("s4: stale pair dropped", eventsOf(a).length, 10);
  winA.focus();
  keydown(M);
  keyup(M);
  is("s4: fresh pair after refocus", eventsOf(a).slice(10), [
    ev("voice_toggle_mute", true),
    ev("voice_toggle_mute", false),
  ]);
}

// --- 5. a keyup after refocus is dropped --------------------------------------------------------

{
  winA.blur();
  keydown(M);
  winA.focus();
  keyup(M);
  is("s5: keyup after refocus dropped", eventsOf(a).length, 12);
}

// --- 6. status still goes out while unfocused --------------------------------------------------

{
  const winB = makeWindow();
  const b = makeContents();
  b.window = winB;
  await setBindings(b, BINDS);
  is("s6: status while unfocused", statusOf(b).backend, "focused");
  is("s6: active actions", statusOf(b).active, [
    "voice_push_to_talk",
    "voice_toggle_mute",
  ]);
  is("s6: no events", eventsOf(b).length, 0);
}

// --- 7. switching targets flushes the hold and detaches listeners --------------------------------

{
  const winC1 = makeWindow();
  winC1.focused = true;
  const c1 = makeContents();
  c1.window = winC1;
  await setBindings(c1, BINDS);
  keydown(CTRL);
  is("s7: hold delivered to first window", eventsOf(c1), [
    ev("voice_push_to_talk", true),
  ]);
  const winC2 = makeWindow();
  winC2.focused = true;
  const c2 = makeContents();
  c2.window = winC2;
  await setBindings(c2, BINDS);
  is("s7: target switch flushes the hold", eventsOf(c1), [
    ev("voice_push_to_talk", true),
    ev("voice_push_to_talk", false),
  ]);
  is("s7: old window detached", listenersOf(winC1), [0, 0, 0, 0, 0]);
  is("s7: old input detached", c1.listenerCount("before-input-event"), 0);
  keydown(M, c1);
  is("s7: old contents ignored", eventsOf(c1).length, 2);
  keydown(M, c2);
  winC2.blur();
  winC2.focus();
  keyup(M, c2);
  is("s7: new window gated", eventsOf(c2), [
    ev("voice_toggle_mute", true),
    ev("voice_toggle_mute", false),
  ]);
}

// --- 14. lock-screen and suspend release a held push-to-talk --------------------------------

{
  const winJ = makeWindow();
  winJ.focused = true;
  const j = makeContents();
  j.window = winJ;
  await setBindings(j, BINDS);
  await Promise.resolve();
  await Promise.resolve();
  const power = globalThis.__STOAT_STUB__.electron.powerMonitor;
  keydown(CTRL, j);
  for (const fn of [...(power.events["lock-screen"] ?? [])]) fn();
  is("s14: lock-screen releases the hold", eventsOf(j), [
    ev("voice_push_to_talk", true),
    ev("voice_push_to_talk", false),
  ]);
  keyup(CTRL, j);
  keydown(CTRL, j);
  for (const fn of [...(power.events.suspend ?? [])]) fn();
  is("s14: suspend releases the hold", eventsOf(j).slice(2), [
    ev("voice_push_to_talk", true),
    ev("voice_push_to_talk", false),
  ]);
}

// --- 8. window destruction drops the flush release and detaches -----------------------------------

{
  const winD = makeWindow();
  winD.focused = true;
  const d = makeContents();
  d.window = winD;
  await setBindings(d, BINDS);
  keydown(CTRL);
  is("s8: hold delivered before destroy", eventsOf(d), [
    ev("voice_push_to_talk", true),
  ]);
  d.destroyed = true;
  d.emit("destroyed");
  is("s8: destroy flush dropped", eventsOf(d).length, 1);
  is("s8: destroyed window detached", listenersOf(winD), [0, 0, 0, 0, 0]);
}

// a fresh target after the destroyed one, which scenario 9 then tears down
const winE = makeWindow();
winE.focused = true;
const e = makeContents();
e.window = winE;
await setBindings(e, BINDS);
keydown(M);
keyup(M);
is("s8: new target works", eventsOf(e), [
  ev("voice_toggle_mute", true),
  ev("voice_toggle_mute", false),
]);

// --- 9. destroyVoiceKeys detaches and stops ----------------------------------------------------------------

{
  await mod.destroyVoiceKeys();
  is("s9: window detached", listenersOf(winE), [0, 0, 0, 0, 0]);
  is("s9: input detached", e.listenerCount("before-input-event"), 0);
  is("s9: status off", statusOf(e).backend, "off");
  is("s9: no active actions", statusOf(e).active, []);
}

// --- 10. blur with nothing held emits nothing ---------------------------------------------------------------

{
  const winF = makeWindow();
  winF.focused = true;
  const f = makeContents();
  f.window = winF;
  await setBindings(f, BINDS);
  winF.blur();
  is("s10: blur with nothing held emits nothing", eventsOf(f).length, 0);
}

// --- 11. hide/show without focus -----------------------------------------------------------------------------

{
  const winG = makeWindow();
  winG.focus();
  const g = makeContents();
  g.window = winG;
  await setBindings(g, BINDS);
  winG.hide();
  keydown(M);
  winG.show();
  keyup(M);
  is("s11: hidden window drops pair", eventsOf(g).length, 0);
  winG.focus();
  keydown(M);
  keyup(M);
  is("s11: refocus delivers", eventsOf(g), [
    ev("voice_toggle_mute", true),
    ev("voice_toggle_mute", false),
  ]);
}

// --- 12. rawKeyDown, auto-repeat and char events ---------------------------------------------

{
  const winH = makeWindow();
  winH.focused = true;
  const h = makeContents();
  h.window = winH;
  await setBindings(h, BINDS);
  const rawDown = (code, repeat = false) =>
    h.emit(
      "before-input-event",
      {},
      { type: "rawKeyDown", code, isAutoRepeat: repeat },
    );
  const rawUp = (code) =>
    h.emit(
      "before-input-event",
      {},
      { type: "rawKeyUp", code, isAutoRepeat: false },
    );
  rawDown(CTRL);
  rawDown(CTRL, true);
  h.emit(
    "before-input-event",
    {},
    { type: "char", code: CTRL, isAutoRepeat: false },
  );
  rawUp(CTRL);
  is("s12: rawKeyDown delivers one press, repeat/char ignored", eventsOf(h), [
    ev("voice_push_to_talk", true),
    ev("voice_push_to_talk", false),
  ]);
  winH.blur();
}

// --- 13. rebinding while a key is held releases the old action -------------------------------

{
  const winI = makeWindow();
  winI.focused = true;
  const i = makeContents();
  i.window = winI;
  await setBindings(i, BINDS);
  keydown(CTRL, i);
  is("s13: old hold pressed", eventsOf(i), [ev("voice_push_to_talk", true)]);
  await setBindings(i, { voice_toggle_mute: ["KeyD"] });
  is("s13: rebind releases the old hold", eventsOf(i), [
    ev("voice_push_to_talk", true),
    ev("voice_push_to_talk", false),
  ]);
  keydown(M, i);
  keyup(M, i);
  is("s13: old bind no longer fires", eventsOf(i).length, 2);
  keydown("KeyD", i);
  keyup("KeyD", i);
  is("s13: new bind works", eventsOf(i).slice(2), [
    ev("voice_toggle_mute", true),
    ev("voice_toggle_mute", false),
  ]);
}

console.log(`voicekeys-focus: ${checks} checks OK`);
