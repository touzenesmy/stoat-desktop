// Is this process running as administrator?
//
// A Stoat started elevated is a dead end on Windows: Squirrel cannot replace a
// running executable, so the next install or update exits -1 without a useful
// message, and the tray's Quit cannot stop it from another session. Verified on
// a player's machine on 2026-12-13: an elevated `app-1.6.0` blocked every install
// until it was killed from an Administrator shell.
//
// `net session` succeeds only for an elevated token, fails with "access denied"
// otherwise. One short-lived process at startup, Windows only.

import { execFileSync } from "node:child_process";

// Cached: the answer cannot change during a run, and the probe spawns a process.
let cached: boolean | undefined;

export function isElevated(): boolean {
  if (cached === undefined) cached = probe();
  return cached;
}

function probe(): boolean {
  if (process.platform !== "win32") return false;
  try {
    execFileSync("net", ["session"], { stdio: "ignore", timeout: 5000, windowsHide: true });
    return true;
  } catch {
    // "net session" also fails when the Server (LanmanServer) service is stopped,
    // so an elevated process can read as not-elevated. The dialog is a warning, not
    // a gate: a false negative costs the warning, never the app.
    return false;
  }
}
