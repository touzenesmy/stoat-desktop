import { ipcMain, powerMonitor } from "electron";

import { isWayland } from "./virtualMic";

// System idle time, for the client's AFK reporter.
//
// The web client can only see input inside its own window, so a muted user
// working in another application looked idle and was moved to AFK. Electron's
// `powerMonitor` knows how long the *machine* has been idle; this exposes that one
// number and nothing else — no keystrokes, no window titles, no content.
//
// `getSystemIdleState` is preferred over `getSystemIdleTime`: it returns
// active | idle | locked | unknown, and the renderer ignores `unknown`. That
// matters on Wayland, where desktop environments have shipped idle timers stuck
// at 0 (KDE), which reads as "always active" and would silently disable the
// feature for everyone. Constant input and a stuck counter are indistinguishable
// from the readings alone, so the decision is made by platform, not by sampling.
// Chromium never produces `unknown` on its own, so this is the one path that
// gives that state its meaning.

// How soon without input the machine counts as idle. The client decides what to
// do with the answer; the AFK timeout lives on the server.
const IDLE_THRESHOLD_SEC = 60;

export function registerIdleIpc(): void {
  ipcMain.handle("system:idle", () => {
    // Wayland idle timers are not trustworthy (see above): say so instead of
    // pretending the machine is active, and the client falls back to its own
    // in-page signal.
    if (isWayland) return { state: "unknown", seconds: 0 };
    try {
      const state = powerMonitor.getSystemIdleState(IDLE_THRESHOLD_SEC);
      const seconds = Math.max(0, Math.floor(powerMonitor.getSystemIdleTime()));
      return { state, seconds };
    } catch (e) {
      return { state: "unknown", seconds: 0, error: String(e).slice(0, 120) };
    }
  });
}
