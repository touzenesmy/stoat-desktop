// Pure helpers for the startup log: no Electron import, so the test can run them
// without a shell. See startupLog.ts for what writes the file.

import fs from "node:fs";
import path from "node:path";

/**
 * Append one line, then trim to MAX_LINES once the file grows past `trimAfterBytes`.
 * The writer runs under the single-instance lock, so the rewrite cannot race another
 * launch; the append keeps the common case cheap.
 */
export function appendLogLine(
  file: string,
  line: string,
  trimAfterBytes = 256 * 1024,
): void {
  fs.appendFileSync(file, `${line}\n`);
  try {
    if (fs.statSync(file).size > trimAfterBytes) {
      fs.writeFileSync(file, trimLines(fs.readFileSync(file, "utf8")));
    }
  } catch (_) {
    /* trimming is housekeeping */
  }
}

/** Keep the file small: about a month of launches. */
export const MAX_LINES = 200;

export function startupLine(info: {
  at: string;
  version: string;
  platform: string;
  arch: string;
  osRelease: string;
  buildUrl: string;
  koffi: string;
  elevated: "yes" | "no" | "unknown";
  serverFallback: boolean;
}): string {
  return [
    info.at,
    `v${info.version}`,
    `${info.platform}/${info.arch}`,
    `os=${info.osRelease}`,
    `server=${info.buildUrl}`,
    `koffi=${info.koffi}`,
    `elevated=${info.elevated}`,
    `serverFallback=${info.serverFallback ? "yes" : "no"}`,
  ].join(" ");
}

export function trimLines(text: string, max = MAX_LINES): string {
  const lines = text.split("\n").filter(Boolean);
  return lines.length <= max
    ? lines.join("\n") + "\n"
    : lines.slice(-max).join("\n") + "\n";
}

/**
 * Origin only: `--force-server` is user-supplied and its path can carry an invite,
 * a channel id or a token, which must not reach a file support asks users to share.
 */
export function safeServerUrl(raw: string): string {
  try {
    return new URL(raw).origin;
  } catch {
    return "unknown";
  }
}

export interface StartupDeps {
  userDataDir: string;
  version: string;
  platform: string;
  arch: string;
  osRelease: string;
  buildUrl: string;
  koffi: string;
  elevated: "yes" | "no" | "unknown";
  serverFallback: boolean;
  now?: Date;
}

/** Compose one line and append it. Separated from the Electron wiring so it is testable. */
export function writeStartupLogWith(deps: StartupDeps): void {
  const line = startupLine({
    at: (deps.now ?? new Date()).toISOString(),
    version: deps.version,
    platform: deps.platform,
    arch: deps.arch,
    osRelease: deps.osRelease,
    buildUrl: safeServerUrl(deps.buildUrl),
    koffi: deps.koffi,
    elevated: deps.elevated,
    serverFallback: deps.serverFallback,
  });
  appendLogLine(path.join(deps.userDataDir, "startup.log"), line);
}
