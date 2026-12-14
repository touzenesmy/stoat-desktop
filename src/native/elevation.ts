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
// is already on screen and must not stall behind a probe that can take seconds on
// a machine where net.exe is scanned. When the probe is killed by its timeout the
// answer is "unknown", never "no": the startup log must not claim something it
// did not measure.

import { execFile } from "node:child_process";

export type Elevation = "yes" | "no" | "unknown";

let cached: Promise<Elevation> | undefined;

export function isElevated(): Promise<Elevation> {
  cached ??= probe();
  return cached;
}

function probe(): Promise<Elevation> {
  if (process.platform !== "win32") return Promise.resolve("no");
  return new Promise((resolve) => {
    try {
      execFile(
        "net",
        ["session"],
        { timeout: 2500, windowsHide: true },
        (error) => {
          if (!error) return resolve("yes");
          // Killed at the timeout: unknown. "net session" also fails when the
          // Server (LanmanServer) service is stopped, so a plain failure is a
          // best-effort "no"; the dialog is a warning, not a gate.
          // Killed at the timeout, or net.exe not found at all: the probe did not
          // measure anything, and the log must not claim it did.
          const code = (error as { code?: string }).code;
          if ((error as { killed?: boolean }).killed || code === "ENOENT") {
            return resolve("unknown");
          }
          return resolve("no");
        },
      );
    } catch {
      resolve("unknown");
    }
  });
}
