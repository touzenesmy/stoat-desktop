// A one-line-per-launch record in the user data dir.
//
// The packaged Windows app has no console: a broken native module or a failed
// startup leaves nothing behind but "it doesn't work". This gives support a file
// to ask for, and it answers the one question the share-audio code cannot answer
// from the outside — did koffi load at all, so a window share can carry sound?
//
// Only versions and state words are written: no window titles, no channel names,
// no user data.

import path from "node:path";

import { app } from "electron";

import { isElevated } from "./elevation";
import { appendLogLine, safeServerUrl, startupLine } from "./startupLogLine";
import { BUILD_URL, BUILD_URL_FALLBACK } from "./window";
import { winpidStatus } from "./winpid";

/** Append this launch to `startup.log`; never throws, never blocks the window. */
export async function writeStartupLog(): Promise<void> {
  try {
    const file = path.join(app.getPath("userData"), "startup.log");
    const line = startupLine({
      at: new Date().toISOString(),
      version: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      osRelease: `${process.getSystemVersion?.() ?? ""}`,
      buildUrl: safeServerUrl(BUILD_URL.toString()),
      koffi: winpidStatus(),
      elevated: await isElevated(),
      serverFallback: BUILD_URL_FALLBACK,
    });
    // Append only: an elevated instance and a normal one can start at the same
    // moment (the dialog invites exactly that), and any read-modify-write trim would
    // drop one of their lines. ~100 bytes per launch, so growth is not a problem;
    // trimLines stays exported for anyone who wants to shrink it by hand.
    appendLogLine(file, line);
  } catch (_) {
    /* best effort: the app must start even when the profile is read-only */
  }
}
