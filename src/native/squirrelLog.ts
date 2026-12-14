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
// Update" / "Starting ProcessStart". A run begins when the marker is the START of a
// log message — after the timestamp/pid prefix — never where the phrase merely
// appears inside one, or prose in a log line would split a run in half.
const MARKER =
  /^(?:Program:\s*)?Starting (?:Squirrel(?: Updater)?|CheckForUpdate|Update|ProcessStart)\b/i;

/** The message part of a Squirrel log line: everything after the last "> ". */
function messageOf(line: string): string {
  const cut = line.lastIndexOf("> ");
  return (cut >= 0 ? line.slice(cut + 2) : line).trim();
}

// Update.exe writes the stamp with the machine's regional separators (09/12/26,
// 09.12.26), the updater writes ISO; accept both or a whole regional log fuses.
// Date and time families match separately (09.12.26 22.52.52 or 2026-08-03
// 22:52:52), never mixed, and the stamp must end at a boundary so a longer number
// cannot prefix-match it.
const STAMP =
  /(?:\d{4}-\d{2}-\d{2}[ T]\d{1,2}:\d{2}(?::\d{2})?|\d{1,4}\.\d{1,2}\.\d{1,4}[ T]\d{1,2}\.\d{2}(?:\.\d{2})?|\d{1,4}\/\d{1,2}\/\d{1,4}[ T]\d{1,2}:\d{2}(?::\d{2})?)(?=\s|>|$)/;

// A line that BEGINS with the stamp (optionally after Update.exe's pid): what a real
// run header looks like. A timestamp quoted inside an error is indented or prefixed.
const HEADER_STAMP = new RegExp(`^(?:\\d+>\\s*)?${STAMP.source}`);

function startsRun(line: string, hasStamps: boolean): boolean {
  // A quoted log line inside an error message can begin with the marker verbatim;
  // a real header either carries the stamp or starts the line.
  if (hasStamps) return HEADER_STAMP.test(line) && MARKER.test(messageOf(line));
  return MARKER.test(line);
}

/** Split a log into per-run sections, keeping each section's own text. */
export function logSections(text: string): string[] {
  if (!text) return [];
  const sections: string[] = [];
  let current: string[] = [];
  // The mode is set by the FIRST run header, not by any line: a stamped header
  // quoted verbatim inside a later error must not flip it and reject every genuine
  // (unstamped) header after the quote. Known limit: a log that quotes another run's
  // header verbatim at column 0 is indistinguishable from a real header by shape
  // alone; no captured Squirrel log in this repo demonstrates one, and no column-0
  // rule could tell them apart without escaping.
  const firstHeader = text
    .split(/\r?\n/)
    .find((line) => MARKER.test(messageOf(line)));
  const stampedHeaders =
    firstHeader !== undefined && HEADER_STAMP.test(firstHeader);
  for (const line of text.split(/\r?\n/)) {
    if (startsRun(line, stampedHeaders) && current.length) {
      sections.push(current.join("\n"));
      current = [];
    }
    if (current.length || startsRun(line, stampedHeaders)) current.push(line);
    else if (/\S/.test(line)) {
      // text before the first marker is a truncated head, not a run
    }
  }
  if (current.length) sections.push(current.join("\n"));
  return sections;
}

function isOurSection(section: string): boolean {
  // Quoted and unquoted forms both occur: --exeName=x.exe and --exeName="x.exe".
  const named = section.match(/--exeName(?:=|\s+)"?([^\s"]+)"?/i);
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

/** Drop a Squirrel line prefix: "38480> 2026-08-03 22:52:52> Program: " and friends. */
export function stripLogPrefix(line: string): string {
  return line
    .replace(/^\s*\d+>\s*/, "") // Update.exe's pid stamp
    .replace(/^\[[^\]]+\]\s*/, "") // [timestamp]
    .replace(/^\d{4}-\d{2}-\d{2}[ T][\d:.,]+\s*>?\s*/, "")
    .replace(/^\d{1,4}[/.]\d{1,2}[/.]\d{1,4}[ T][\d:.,]+\s*>?\s*/, "") // regional
    .replace(/^(?:info|warn|error|debug|fatal|verbose):?\s*/i, "")
    .replace(/^Program:\s*/i, "")
    .trim();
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
export function lastSection(text: string, fallbackLines = 200): string {
  const sections = logSections(text);
  if (sections.length) return sections[sections.length - 1];
  // No run header anywhere (old or truncated log): the newest lines are the best
  // guess, bounded so a very old error cannot keep the file "interesting" for ever.
  return text.split(/\r?\n/).slice(-fallbackLines).join("\n");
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
  // Newline, not "": sections carry no trailing newline of their own, and without a
  // separator the boundary is fused in the copy the user is shown.
  return logSections(text).filter(isOurSection).join("\n");
}
