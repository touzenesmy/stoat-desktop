// Is this process running as administrator?
//
// A Stoat started elevated is a dead end on Windows: Squirrel cannot replace a
// running executable, so the next install or update exits -1 without a useful
// message, and the tray's Quit cannot stop it from another session. Verified on
// a player's machine on 2026-12-13: an elevated `app-1.6.0` blocked every install
// until it was killed from an Administrator shell.
//
// `net session` succeeds only for an elevated token and fails with "access
// denied" otherwise. It is a child process, so it runs asynchronously: the window
// is already on screen by then and must not stall behind a probe that can take up
// to the timeout on a machine where net.exe is scanned or slow.

import { execFile } from "node:child_process";

let cached: Promise<boolean> | undefined;

export function isElevated(): Promise<boolean> {
  cached ??= probe();
  return cached;
}

function probe(): Promise<boolean> {
  if (process.platform !== "win32") return Promise.resolve(false);
  return new Promise((resolve) => {
    try {
      execFile(
        "net",
        ["session"],
        { timeout: 5000, windowsHide: true },
        (error) => {
          // "net session" also fails when the Server (LanmanServer) service is
          // stopped, so an elevated process can read as not-elevated. The dialog is
          // a warning, not a gate: a false negative costs the warning, never the app.
          resolve(!error);
        },
      );
    } catch {
      resolve(false);
    }
  });
}
