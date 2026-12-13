// Pure helpers for the startup log: no Electron import, so the test can run them
// without a shell. See startupLog.ts for what writes the file.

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
  elevated: boolean;
}): string {
  return [
    info.at,
    `v${info.version}`,
    `${info.platform}/${info.arch}`,
    `os=${info.osRelease}`,
    `server=${info.buildUrl}`,
    `koffi=${info.koffi}`,
    `elevated=${info.elevated ? "yes" : "no"}`,
  ].join(" ");
}

export function trimLines(text: string, max = MAX_LINES): string {
  const lines = text.split("\n").filter(Boolean);
  return lines.length <= max ? lines.join("\n") + "\n" : lines.slice(-max).join("\n") + "\n";
}

/** Origin + path only: a `--force-server` value may carry credentials or a query. */
export function safeServerUrl(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "unknown";
  }
}
