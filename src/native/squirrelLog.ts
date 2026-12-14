// Is a Squirrel log ours, and which parts of it are?
//
// Squirrel writes `%LOCALAPPDATA%\SquirrelTemp\SquirrelSetup.log` (its installer)
// and older Squirrel apps write `Squirrel.log` in the same folder — Microsoft
// Teams' bootstrapper and Discord's installer both do. Showing that file to a
// Stoat user, or quoting its last error as the reason a Stoat update failed, is
// how a Teams install log ended up in a Stoat support report.
//
// Squirrel's Setup.exe writes only "--install ." — it never passes --exeName;
// Update.exe does. So the install path a run prints is the primary rule, and
// --exeName is checked when it is there. A log is ours per SECTION, not per file:
// a shared file can hold a Teams run and then ours, or the reverse. Everything
// that quotes the file goes through ourLogText(), so the last section considered
// is always one of ours.
//
// Kept free of Electron imports so test/squirrel-log.test.mjs can run it.

/** The executable name Squirrel records for this app (forge.config.ts, execName). */
export const OUR_EXE = "stoat-desktop.exe";

const START = /Starting Squirrel Updater/i;

/** Split a log into per-run sections, keeping each section's own text. */
export function logSections(text: string): string[] {
  if (!text) return [];
  const parts = text
    .split(/(?=Starting Squirrel Updater)/i)
    .filter((p) => p.trim() !== "");
  // Text before the first marker (a truncated head) is not a section of its own.
  return parts.filter((p) => START.test(p));
}

function isOurSection(section: string): boolean {
  // Quoted and unquoted forms both occur: --exeName=x.exe and --exeName="x.exe".
  const named = section.match(/--exeName="?([^\s"]+)"?/i);
  if (named) return named[1].toLowerCase() === OUR_EXE;
  // No --exeName in this run (every Setup.exe run, and older Squirrel): the key
  // is the install path it prints (%LOCALAPPDATA%\Stoat\app-1.6.x\...), never a
  // bare mention of the name.
  return /[\\/]Stoat\b/i.test(section);
}

/** True when at least one run in this file is ours. */
export function squirrelLogIsOurs(text: string): boolean {
  return logSections(text).some(isOurSection);
}

/** Only our runs, concatenated — what the shell may quote or show. */
export function ourLogText(text: string): string {
  return logSections(text).filter(isOurSection).join("");
}
