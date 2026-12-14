// Reading Squirrel's logs: which runs are ours, and which line explains a failure.
//
// Squirrel 2.0.1 (the Update.exe inside our installer) writes one line as
//   [dd/MM/yy HH:mm:ss] level: message
// (src/Update/Program.cs, SetupLogLogger.Write), with:
//   - a UTF-8 BOM at the start of a fresh file,
//   - the level word from Squirrel's logger (info/warn/error/fatal/debug),
//   - "Program: " in front of messages from the Program type,
//   - one run per invocation, its first line always
//     "Program: Starting Squirrel Updater: <args>",
//   - rotated files named Squirrel-<Action>.1.log and so on.
// Older Squirrel builds wrote a pid/timestamp prefix with "> " separators; both
// shapes are understood here, because a log copied off a machine may be either.
//
// Runs are ours per SECTION, not per file: the install-time log in SquirrelTemp is
// shared with every other Squirrel app on the machine (the setup bootstrapper there
// belongs to whichever app ran last). Everything that quotes a file goes through
// ourLogText(), so the last section considered is always one of ours.
//
// Kept free of Electron imports so test/squirrel-log.test.mjs can run it.

import path from "node:path";

/** The executable name Squirrel records for this app (forge.config.ts, execName). */
export const OUR_EXE = "stoat-desktop.exe";

/** A run begins with this message, in every Squirrel version. */
const RUN_START = /^Starting Squirrel Updater\b/i;

const LEVELS = /^(info|warn|warning|error|fatal|debug|verbose):\s*/i;

export interface LogLine {
  /** The message with the envelope removed. */
  message: string;
  /** The level word, lower-cased, when the line carries one. */
  level?: string;
}

/** Remove the envelope: BOM, bracket or pid/timestamp stamp, level, "Program: ". */
export function parseLogLine(raw: string): LogLine {
  let text = raw.replace(/^\uFEFF/, "").trimStart();
  let level: string | undefined;

  const bracket = text.match(/^\[([^\]]+)\]\s*([a-z]+):\s*(.*)$/i);
  if (bracket) {
    level = bracket[2].toLowerCase();
    text = bracket[3];
  } else {
    // Older shape: "38480> 2026-08-03 22:52:52> Program: message"
    text = text.replace(/^\d+>\s*/, "");
    text = text.replace(/^\d{4}-\d{2}-\d{2}[ T][\d:.,]+\s*>?\s*/, "");
    text = text.replace(/^\d{1,4}[/.]\d{1,2}[/.]\d{1,4}[ T][\d:.,]+\s*>?\s*/, "");
    const lvl = text.match(LEVELS);
    if (lvl) {
      level = lvl[1].toLowerCase();
      text = text.slice(lvl[0].length);
    }
  }
  text = text.replace(/^Program:\s*/i, "");
  return { message: text.trim(), level };
}

/** Split a log into per-run sections, keeping each section's own text. */
export function logSections(text: string): string[] {
  if (!text) return [];
  const sections: string[] = [];
  let current: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const { message } = parseLogLine(line);
    if (RUN_START.test(message) && current.length) {
      sections.push(current.join("\n"));
      current = [];
    }
    if (current.length || RUN_START.test(message)) current.push(line);
    // Text before the first run header is a truncated head, not a run.
  }
  if (current.length) sections.push(current.join("\n"));
  return sections;
}

function isOurSection(section: string): boolean {
  // Quoted and unquoted forms both occur: --exeName=x.exe, --exeName="x.exe" and
  // "--exeName x.exe"; Update.exe writes the install path either way.
  const named = section.match(/--exeName(?:=|\s+)"?([^\s"]+)"?/i);
  if (named) return named[1].toLowerCase() === OUR_EXE;
  // No --exeName in this run (Setup.exe never passes one): the install path it
  // prints (%LOCALAPPDATA%\Stoat\app-1.6.x\...) is the evidence.
  return /[\\/]Stoat\b/i.test(section);
}

/** True when at least one run in this file is ours. */
export function squirrelLogIsOurs(text: string): boolean {
  return logSections(text).some(isOurSection);
}

/** Only our runs, concatenated. */
export function ourLogText(text: string): string {
  return logSections(text).filter(isOurSection).join("\n");
}

export interface LogCandidate {
  file: string;
  /** 0 = explains a failed install/relaunch, 2 = routine check. */
  rank: number;
  mtime: number;
  /** The last run contains an error or fatal line. */
  hasError: boolean;
}

/** Pick the log worth quoting: kind first, then one that holds an error, then time. */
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

/** True for a line worth quoting as a failure: an error level, or error-ish text. */
export function isErrorLine(line: string): boolean {
  const { message, level } = parseLogLine(line);
  if (level === "error" || level === "fatal") return true;
  return ERRORISH.test(message);
}

/** True when the text holds a line worth quoting as a failure. */
export function hasErrorLine(text: string): boolean {
  return text.split(/\r?\n/).some(isErrorLine);
}

/**
 * The line that explains a failure: the FIRST line of the last error-level entry in
 * the last run. Stack-trace lines after it are continuation, not the reason.
 */
export function reasonLine(text: string): string | null {
  const lines = lastSection(text)
    .split(/\r?\n/)
    .map((line) => ({ line, ...parseLogLine(line) }))
    .filter((entry) => entry.message);

  // Prefer an explicit error/fatal entry, and take its first line.
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const level = lines[i].level;
    if (level === "error" || level === "fatal") return lines[i].line;
  }
  // Legacy logs have no level word: fall back to the last error-ish line.
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (ERRORISH.test(lines[i].message)) return lines[i].line;
  }
  return null;
}

/** The most recent run in a file, or its newest lines when no header survived. */
export function lastSection(text: string, fallbackLines = 200): string {
  const sections = logSections(text);
  if (sections.length) return sections[sections.length - 1];
  return text.split(/\r?\n/).slice(-fallbackLines).join("\n");
}

/** 0 = explains a failed install/relaunch, 2 = routine check. */
export function logRank(file: string): number {
  const name = path.basename(file).toLowerCase();
  // ProcessStart is Update.exe relaunching the app: when that is what failed, its log
  // is the only place the reason exists.
  if (name.includes("-update") || name.includes("-install") || name.includes("-processstart"))
    return 0;
  // A bare Squirrel.log (or its rotation) is an older build's log: ours, but less
  // specific than an action-named one.
  if (/^squirrel(?:\.\d+)?\.log$/.test(name)) return 1;
  return 2; // Squirrel-CheckForUpdate.log — runs every 15 min, rarely the reason
}
