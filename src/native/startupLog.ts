// A one-line-per-launch record in the user data dir.
//
// The packaged Windows app has no console: a broken native module or a failed
// startup leaves nothing behind but "it doesn't work". This gives support a file
// to ask for, and it answers the one question the share-audio code cannot answer
// from the outside — did koffi load at all, so a window share can carry sound?
//
// Only versions and state words are written: no window titles, no channel names,
// no user data.

import fs from "node:fs";
import path from "node:path";

import { app } from "electron";

import { isElevated } from "./elevation";
import { safeServerUrl, startupLine, trimLines } from "./startupLogLine";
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
    // Append, do not read-modify-write: an elevated instance and a normal one can
    // start at the same moment (the dialog invites exactly that), and the rewrite
    // would drop one line. Trim rarely, when the file has grown.
    fs.appendFileSync(file, `${line}\n`);
    try {
      if (fs.statSync(file).size > 64 * 1024) {
        fs.writeFileSync(file, trimLines(fs.readFileSync(file, "utf8")));
      }
    } catch (_) {
      /* trimming is housekeeping */
    }
  } catch (_) {
    /* best effort: the app must start even when the profile is read-only */
  }
}
