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

/**
 * Squirrel writes logLevel.ToString().ToLower(), which is culture-sensitive —
 * Turkish/Azerbaijani turn "Info" into "ınfo". So the level is matched loosely and
 * normalised; the known spellings are listed for the legacy shape, where a message
 * can also start with a word and a colon ("Denied: ...") that is not a level.
 */
const LEVEL = /^(\S+?):\s*/;
const KNOWN_LEVELS = new Set([
  "info",
  "warn",
  "warning",
  "error",
  "fatal",
  "debug",
  "verbose",
]);

function normaliseLevel(word: string): string {
  return word.toLowerCase().replace(/\u0131/g, "i");
}

/**
 * Is this bracket a date/time stamp? Squirrel formats it with the machine's regional
 * settings, and some cultures use a word as the time separator (fr-CA writes
 * "13-12-26 22 h 20 h 05"), so a fixed ":" or "." test is not enough. "[13,0]" must
 * not qualify.
 */
function looksLikeStamp(inner: string): boolean {
  if (!/\d/.test(inner)) return false;
  if (/\d{1,2}[:.]\d{2}/.test(inner)) return true;
  return /\d{1,2}\s*[hH]\s*\d{2}/.test(inner) && inner.length >= 8;
}

export interface LogLine {
  /** The message with the envelope removed. */
  message: string;
  /** The level word, normalised, when the line carries one. */
  level?: string;
  /** True when this line starts a log entry (it carries a stamp, pid or level). */
  entry: boolean;
  /** True for the bracketed shape Squirrel 2.x writes ("[stamp] level: ..."). */
  bracketed: boolean;
}

/** Remove the envelope: BOM, bracket or pid/timestamp stamp, level, "Program: ". */
export function parseLogLine(raw: string): LogLine {
  let text = raw.replace(/^\uFEFF/, "").trimStart();
  let level: string | undefined;
  let entry = false;
  let bracketed = false;

  const bracket = text.match(/^\[([^\]]+)\]\s*(?:(\S+?):\s*)?(.*)$/);
  if (bracket) {
    // Only a stamp-shaped bracket proves entry-hood: "[13,0] error: ..." is message
    // text that happens to start with a bracket.
    bracketed = looksLikeStamp(bracket[1]);
    // The stamp proves it is an entry; the word is a level unless it is "Program:"
    // (a level-less line) or absent.
    entry = true;
    const word = bracket[2] ? normaliseLevel(bracket[2]) : "";
    if (word && word !== "program") level = word;
    text = bracket[3];
  } else {
    // Older shape: "38480> 2026-08-03 22:52:52> Program: message"
    const pid = text.match(/^\d+>\s*/);
    if (pid) {
      entry = true;
      text = text.slice(pid[0].length);
    }
    const stamp = text.match(
      /^\d{4}-\d{2}-\d{2}[ T][\d:.,]+\s*>?\s*|^\d{1,4}[/.]\d{1,2}[/.]\d{1,4}[ T][\d:.,]+\s*>?\s*/,
    );
    if (stamp) {
      entry = true;
      text = text.slice(stamp[0].length);
    }
    // In the legacy shape the message itself starts with "Program: "; that is not a
    // level word. A level, when present, comes before it.
    if (/^Program:\s*/i.test(text)) {
      text = text.replace(/^Program:\s*/i, "");
    } else {
      const lvl = text.match(LEVEL);
      if (lvl && KNOWN_LEVELS.has(normaliseLevel(lvl[1]))) {
        entry = true;
        level = normaliseLevel(lvl[1]);
        text = text.slice(lvl[0].length);
      }
    }
  }
  text = text.replace(/^Program:\s*/i, "");
  return { message: text.trim(), level, entry, bracketed };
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

/**
 * True when the text holds a line worth quoting as a failure. When the log carries
 * level words, only an error/fatal entry counts — a warning that was recovered from
 * (Squirrel logs those with a stack trace) must not outrank a healthy log.
 */
export function hasErrorLine(text: string): boolean {
  const lines = text.split(/\r?\n/).map(parseLogLine);
  // The bracketed (Squirrel 2.x) shape is recognised by its own headers, not by "any
  // level word": a pid-stamped legacy log can carry level words too and must keep the
  // legacy rules.
  const bracketedLevels = lines.some((line) => line.bracketed && line.level);
  if (bracketedLevels) {
    // Only a bracketed line is an entry here; a stack line beginning "Error:" is text.
    return lines.some(
      (line) =>
        line.bracketed && (line.level === "error" || line.level === "fatal"),
    );
  }
  return lines.some(
    (line) =>
      line.level === "error" ||
      line.level === "fatal" ||
      (line.entry && ERRORISH.test(line.message)),
  );
}

/**
 * The line that explains a failure: the FIRST line of the last error-level entry in
 * the last run. Stack-trace lines after it are continuation, not the reason.
 */
export function reasonLine(text: string): string | null {
  const all = lastSection(text)
    .split(/\r?\n/)
    .map((line) => ({ line, ...parseLogLine(line) }));
  // Mode is decided the same way hasErrorLine does: by bracketed level headers, not by
  // "any level word" (a pid-stamped legacy log can carry level words too).
  const bracketedLevels = all.some((line) => line.bracketed && line.level);
  if (bracketedLevels) {
    // The entry's own header line, never the stack frames under it; a warn entry is a
    // recovered failure, not the reason a restart did not happen.
    const entries = all.filter(
      (line) =>
        line.bracketed && (line.level === "error" || line.level === "fatal"),
    );
    if (!entries.length) return null;
    // Squirrel logs the cause and then re-throws it, so a run usually ends with a
    // generic "Finished with unhandled exception". Quote the last entry that is not
    // that catch-all; if the run has only the catch-all, quote it.
    const cause = [...entries]
      .reverse()
      .find(
        (line) => !/^Finished with unhandled exception/i.test(line.message),
      );
    return (cause ?? entries[entries.length - 1]).line;
  }
  // Legacy logs (pid/stamp shape, with or without level words): the last entry that is
  // an error level or error-ish text, so a stack-trace line is never the reason.
  for (let i = all.length - 1; i >= 0; i -= 1) {
    const line = all[i];
    if (line.level === "error" || line.level === "fatal") return line.line;
    if (line.entry && line.message && ERRORISH.test(line.message))
      return line.line;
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
  if (
    name.includes("-update") ||
    name.includes("-install") ||
    name.includes("-processstart")
  )
    return 0;
  // A bare Squirrel.log (or its rotation) is an older build's log: ours, but less
  // specific than an action-named one.
  if (/^squirrel(?:\.\d+)?\.log$/.test(name)) return 1;
  return 2; // Squirrel-CheckForUpdate.log — runs every 15 min, rarely the reason
}
