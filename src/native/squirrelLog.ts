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

import path from "node:path";

/** The executable name Squirrel records for this app (forge.config.ts, execName). */
export const OUR_EXE = "stoat-desktop.exe";

// Squirrel's own markers differ by action: the updater says "Starting Squirrel
// Updater", Update.exe's per-action logs say "Starting CheckForUpdate" / "Starting
// Update". Selection and quoting must agree on where a run begins, so one pattern.
const START = /Starting (?:Squirrel(?: Updater)?|CheckForUpdate|Update|ProcessStart)\b/i;

/** Split a log into per-run sections, keeping each section's own text. */
export function logSections(text: string): string[] {
  if (!text) return [];
  // Split on the same marker START matches; a literal here was a second definition
  // of "section" that drifted from the quoting path.
  const split = new RegExp(`(?=${START.source})`, START.flags);
  const parts = text.split(split).filter((p) => p.trim() !== "");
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

export interface LogCandidate {
  file: string;
  /** 0 = explains a failed install/relaunch, 2 = routine check. */
  rank: number;
  mtime: number;
  /** The file contains an error-ish line. A healthy log is the wrong thing to quote. */
  hasError: boolean;
}

/**
 * Pick the log worth quoting: most explanatory kind first, then one that actually
 * contains an error, then the newest. Squirrel writes a ProcessStart log on every
 * relaunch, so ranking by time alone quotes a healthy file after a failed update.
 */
export function pickLog<T extends LogCandidate>(candidates: T[]): T | null {
  if (!candidates.length) return null;
  return candidates
    .slice()
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        Number(b.hasError) - Number(a.hasError) ||
        b.mtime - a.mtime,
    )[0];
}

const ERRORISH =
  /\b(?:errors?|fatal)\b|exception|failed|could not|cannot|denied|refus/i;

/** True for a line worth quoting as a failure. One rule, used by selection and quoting. */
export function isErrorLine(line: string): boolean {
  return ERRORISH.test(line);
}

/** True when the text holds a line worth quoting as a failure. */
export function hasErrorLine(text: string): boolean {
  return text.split(/\r?\n/).some(isErrorLine);
}

/** The most recent run in a file: Squirrel appends, so an old error must not stick. */
export function lastSection(text: string): string {
  return logSections(text).pop() ?? text;
}

/** 0 = explains a failed install/relaunch, 2 = routine check. */
export function logRank(file: string): number {
  const name = path.basename(file).toLowerCase();
  // ProcessStart is Update.exe relaunching the app: when that is what failed, its log
  // is the only place the reason exists.
  if (
    name.includes("-update") ||
    name.includes("-install") ||
    name.includes("-processstart")
  )
    return 0;
  if (name === "squirrel.log") return 1;
  return 2; // Squirrel-CheckForUpdate.log — runs every 15 min, rarely the reason
}

/** Only our runs, concatenated — what the shell may quote or show. */
export function ourLogText(text: string): string {
  return logSections(text).filter(isOurSection).join("");
}
