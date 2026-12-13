// Is a Squirrel log ours?
//
// Squirrel writes `%LOCALAPPDATA%\SquirrelTemp\Squirrel.log` for every
// Squirrel-based installer on the machine — Microsoft Teams' bootstrapper
// (MSTeamsSetup.exe) writes there too. Showing that file to a Stoat user, or
// quoting its last error as the reason a Stoat update failed, is how a Teams
// install log ended up in a Stoat support report.
//
// Squirrel's first line names the app it is installing:
//   Program: Starting Squirrel Updater: --install . --exeName=<app>.exe ...
// so a log is ours only when that name is ours. Kept free of Electron imports so
// test/squirrel-log.test.mjs can run it directly.

/** The executable name Squirrel records for this app (forge.config.ts, execName). */
export const OUR_EXE = "stoat-desktop.exe";

/** True when the text is a Squirrel log belonging to this app. */
export function squirrelLogIsOurs(text: string): boolean {
  if (!text) return false;

  // Judge each "Starting Squirrel Updater" section: a shared file can hold several
  // runs, and any of them naming another app makes the file unsafe to quote.
  const sections = text.split(/(?=Starting Squirrel Updater)/i).filter(Boolean);
  for (const section of sections) {
    const named = section.match(/--exeName=([^\s"]+)/i);
    if (named) {
      if (named[1].toLowerCase() === OUR_EXE) return true;
      continue;
    }
    // Older Squirrel logs omit --exeName entirely; fall back to the app name in the
    // install paths they print (%LOCALAPPDATA%\Stoat\app-1.6.x\…).
    if (/\bStoat\b|stoat-desktop/i.test(section)) return true;
  }
  return false;
}
