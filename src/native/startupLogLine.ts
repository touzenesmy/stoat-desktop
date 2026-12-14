// Pure helpers for the startup log: no Electron import, so the test can run them
// without a shell. See startupLog.ts for what writes the file.

import fs from "node:fs";

/** Append one line. Append-only on purpose: two instances can start together. */
export function appendLogLine(file: string, line: string): void {
  fs.appendFileSync(file, `${line}\n`);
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
