// A one-line-per-launch record in the user data dir.
//
// The packaged Windows app has no console: a broken native module or a failed
// startup leaves nothing behind but "it doesn't work". This gives support a file
// to ask for, and it answers the one question the share-audio code cannot answer
// from the outside — did koffi load at all, so a window share can carry sound?
//
// Only versions and state words are written: no window titles, no channel names,
// no user data.

import { app } from "electron";

import { isElevated } from "./elevation";
import { writeStartupLogWith } from "./startupLogLine";
import { BUILD_URL, BUILD_URL_FALLBACK } from "./window";
import { winpidStatus } from "./winpid";

/** Append this launch to `startup.log`; never throws, never blocks the window. */
export async function writeStartupLog(): Promise<void> {
  try {
    writeStartupLogWith({
      userDataDir: app.getPath("userData"),
      version: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      osRelease: `${process.getSystemVersion?.() ?? ""}`,
      buildUrl: BUILD_URL.toString(),
      koffi: winpidStatus(),
      elevated: await isElevated(),
      serverFallback: BUILD_URL_FALLBACK,
    });
  } catch (_) {
    /* best effort: the app must start even when the profile is read-only */
  }
}
