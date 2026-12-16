import {
  type Event,
  type Input,
  type WebContents,
  BrowserWindow,
  app,
  ipcMain,
  powerMonitor,
} from "electron";

import { KeyMatcher } from "./backends/matcher.ts";
import { FocusGate } from "./focus.ts";
import {
  type VoiceKeyAction,
  type VoiceKeyBindings,
  type VoiceKeyEvent,
  type VoiceKeyStatus,
  HOLD_ACTIONS,
  TOGGLE_ACTIONS,
} from "./types.ts";

/** Every action the renderer can bind */
const ACTIONS: readonly string[] = [...HOLD_ACTIONS, ...TOGGLE_ACTIONS];

// current binds, last status sent and the window that asked
let bindings: VoiceKeyBindings = {};
let status: VoiceKeyStatus = { backend: "off", active: [] };
let target: WebContents | undefined;

/** Gates voice events on the focus of the target window */
const gate = new FocusGate();

/** Send a pressed/released event to the window */
function send(event: VoiceKeyEvent) {
  if (!gate.filter(event)) return;
  if (target && !target.isDestroyed()) target.send("voiceKeys:event", event);
}

// focused key presses only: Windows drops uiohook events while WebRTC holds
// the mic and the app is focused, and the requirement is focus-only anyway
const matcher = new KeyMatcher(send);

/** Remember the status and tell the window */
function setStatus(next: VoiceKeyStatus) {
  status = next;
  if (target && !target.isDestroyed()) target.send("voiceKeys:status", status);
}

/** Applies the current binds to the focused-key matcher */
function apply(): VoiceKeyStatus {
  matcher.setBindings(bindings);
  const active = matcher.actions;
  setStatus({ backend: active.length ? "focused" : "off", active });
  return status;
}

// keep updates in order
let queue: Promise<unknown> = Promise.resolve();
/** Queue an apply and resolve with the status after it */
function update() {
  queue = queue.then(apply).catch((err) => {
    console.error("[voiceKeys] update failed", err);
  });
  return queue.then(() => status);
}

/** Keep known actions with a few short string keys */
function sanitise(input: unknown): VoiceKeyBindings {
  const out: VoiceKeyBindings = {};
  if (!input || typeof input !== "object") return out;

  for (const [action, keys] of Object.entries(input)) {
    if (!ACTIONS.includes(action) || !Array.isArray(keys)) continue;
    const clean = keys
      .filter((k): k is string => typeof k === "string" && k.length < 32)
      .slice(0, 8);
    if (clean.length) out[action as VoiceKeyAction] = clean;
  }
  return out;
}

// the window the target lives in, so its focus can gate the events
let focusWindow: BrowserWindow | undefined;

const onFocus = () => gate.focus();

/** Focus left the window, so let go of whatever was held */
const loseFocus = () => {
  gate.blur();
  matcher.reset();
};

/** A shown window is not necessarily the focused one */
const onShow = () => {
  if (focusWindow?.isFocused()) gate.focus();
};

/** Track the given window's focus, forgetting the previous one */
function trackWindow(win: BrowserWindow | undefined) {
  if (focusWindow) {
    focusWindow.off("focus", onFocus);
    focusWindow.off("blur", loseFocus);
    focusWindow.off("hide", loseFocus);
    focusWindow.off("minimize", loseFocus);
    focusWindow.off("show", onShow);
  }
  focusWindow = win;
  if (win) {
    win.on("focus", onFocus);
    win.on("blur", loseFocus);
    win.on("hide", loseFocus);
    win.on("minimize", loseFocus);
    win.on("show", onShow);
    if (win.isFocused()) gate.focus();
  } else {
    gate.reset();
  }
}

// removes listeners from the current target
let inputDetach: (() => void) | undefined;
let targetDetach: (() => void) | undefined;

/** Send events to this window, and stop when it reloads or closes */
function watchTarget(contents: WebContents) {
  if (target === contents) return;
  if (target) {
    // the old window won't receive more events, so let go of what it held
    loseFocus();
    inputDetach?.();
    targetDetach?.();
  }
  target = contents;
  trackWindow(BrowserWindow.fromWebContents(contents) ?? undefined);

  // before-input-event only fires while this webContents has focus, so the
  // window is focused by construction; it reports KeyboardEvent.code directly
  const onInput = (_event: Event, input: Input) => {
    if (target !== contents) return;
    const code = input.code;
    if (!code || input.type === "char") return;
    const kind = input.type.toLowerCase();
    if (kind.endsWith("down")) {
      if (!input.isAutoRepeat) matcher.keyDown(code);
    } else if (kind.endsWith("up")) {
      matcher.keyUp(code);
    }
  };
  contents.on("before-input-event", onInput);
  inputDetach = () => {
    contents.off("before-input-event", onInput);
  };

  // a reload or crash leaves nobody to send events to, so stop listening
  const clear = () => {
    if (target !== contents) return;
    // the new renderer doesn't know what was held, so let it go
    matcher.reset();
    bindings = {};
    void update();
  };
  contents.on("did-navigate", clear);
  contents.on("render-process-gone", clear);
  const onDestroyed = () => {
    clear();
    inputDetach?.();
    inputDetach = undefined;
    targetDetach?.();
    targetDetach = undefined;
    if (target === contents) target = undefined;
    trackWindow(undefined);
  };
  contents.once("destroyed", onDestroyed);
  targetDetach = () => {
    contents.off("did-navigate", clear);
    contents.off("render-process-gone", clear);
    contents.off("destroyed", onDestroyed);
  };
}

ipcMain.handle("voiceKeys:setBindings", (event, input: unknown) => {
  // only the app itself, not something embedded in it
  if (event.senderFrame && event.senderFrame !== event.sender.mainFrame)
    return status;
  watchTarget(event.sender);
  bindings = sanitise(input);
  return update();
});

ipcMain.handle("voiceKeys:getStatus", () => status);

// focused input needs no OS permission, but the web bridge still asks
ipcMain.handle("voiceKeys:requestPermission", async () => true);

/** Stop everything before quitting */
export async function destroyVoiceKeys() {
  bindings = {};
  // through the queue, so an update that's mid way can't start things again
  await update();
  inputDetach?.();
  inputDetach = undefined;
  targetDetach?.();
  targetDetach = undefined;
  trackWindow(undefined);
  powerMonitor.off("lock-screen", releaseHeld);
  powerMonitor.off("suspend", releaseHeld);
}

// key ups can go missing while the screen is locked or the machine sleeps
const releaseHeld = () => matcher.reset();

app.whenReady().then(() => {
  powerMonitor.on("lock-screen", releaseHeld);
  powerMonitor.on("suspend", releaseHeld);
});
