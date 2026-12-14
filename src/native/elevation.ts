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

/**
 * What a failed `net session` means. Killed at the timeout, or net.exe not found at
 * all, measured nothing and must not be reported as "no". A plain failure is a
 * best-effort "no": the Server (LanmanServer) service can be stopped, and the dialog
 * is a warning, not a gate.
 */
export function classifyProbeError(
  error: { killed?: boolean; code?: string | number | null } | null,
): Elevation {
  if (error && (error.killed || error.code === "ENOENT")) return "unknown";
  return "no";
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
          resolve(classifyProbeError(error));
        },
      );
    } catch {
      resolve("unknown");
    }
  });
}
