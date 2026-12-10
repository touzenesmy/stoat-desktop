// System idle time, for the client's AFK reporter.
//
// The web client can only see input inside its own window, so a muted user
// working in another application looked idle and was moved to AFK. Electron's
// `powerMonitor` knows how long the *machine* has been idle; this exposes that one
// number and nothing else — no keystrokes, no window titles, no content.
//
// `getSystemIdleState` is preferred over `getSystemIdleTime`: it returns
// active | idle | locked | unknown, so a platform whose idle timer is stuck at 0
// is reported as `unknown`-ish instead of "always active". The renderer still
// guards against a never-moving 0.
import { ipcMain, powerMonitor } from "electron";

// How soon without input the machine counts as idle. The client decides what to
// do with the answer; the AFK timeout lives on the server.
const IDLE_THRESHOLD_SEC = 60;

export function registerIdleIpc(): void {
  ipcMain.handle("system:idle", () => {
    try {
      const state = powerMonitor.getSystemIdleState(IDLE_THRESHOLD_SEC);
      const seconds = Math.max(0, Math.floor(powerMonitor.getSystemIdleTime()));
      return { state, seconds };
    } catch (e) {
      return { state: "unknown", seconds: 0, error: String(e).slice(0, 120) };
    }
  });
}
