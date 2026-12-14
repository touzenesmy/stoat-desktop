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
  output = "",
): Elevation {
  // A missing error is not evidence of anything: only an actual failure of the
  // command is a (best-effort) "no". Success is judged by the caller.
  if (!error) return "unknown";
  if (error.killed) return "unknown";
  // A string code is a spawn failure (ENOENT, EACCES, EPERM, UNKNOWN): the command
  // never ran, so nothing was measured.
  if (typeof error.code === "string") return "unknown";
  // net words its failures in the output, not in the exit code: system error 5 is
  // access denied (the non-elevated answer), 2114 is a Server service that is not
  // running (measured nothing).
  if (/\b(?:system error )?2114\b|service.*not (?:been )?started/i.test(output))
    return "unknown";
  if (/\bsystem error 5\b|access is denied/i.test(output)) return "no";
  // No usable text: fall back to the exit code, where 2 or 5 is access denied.
  if (error.code === 2 || error.code === 5) return "no";
  return "unknown";
}

/** The execFile shape the probe needs, so the wiring can be tested with stubs. */
export type ProbeRunner = (
  file: string,
  args: string[],
  options: { timeout: number; windowsHide: boolean },
  callback: (
    error: { killed?: boolean; code?: string | number | null } | null,
    stdout?: string,
    stderr?: string,
  ) => void,
) => void;

/** The full path of net.exe: a bare name is resolved from the working folder first. */
export const NET_EXE = `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\net.exe`;

export function probeWith(
  run: ProbeRunner,
  platform: string = process.platform,
): Promise<Elevation> {
  // Elevation is a Windows concept; elsewhere the honest answer is that we did not
  // measure anything.
  if (platform !== "win32") return Promise.resolve("unknown");
  return new Promise((resolve) => {
    try {
      run(
        NET_EXE,
        ["session"],
        { timeout: 2500, windowsHide: true },
        (error, stdout, stderr) => {
          // No error means the command succeeded — the only evidence of an elevated
          // token. Otherwise the classifier reads net's output, because the exit code
          // does not carry the reason.
          resolve(
            error
              ? classifyProbeError(error, `${stdout ?? ""}${stderr ?? ""}`)
              : "yes",
          );
        },
      );
    } catch {
      resolve("unknown");
    }
  });
}

export function probe(): Promise<Elevation> {
  return probeWith(execFile as unknown as ProbeRunner);
}
