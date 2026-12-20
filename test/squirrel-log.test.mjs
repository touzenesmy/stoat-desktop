// Reading Squirrel logs (src/native/squirrelLog.ts), against the real format.
//
// Squirrel 2.0.1 writes "[dd/MM/yy HH:mm:ss] level: message" with a UTF-8 BOM, and a
// run always begins with "Program: Starting Squirrel Updater: ...".

import { build } from "esbuild";
import assert from "node:assert/strict";

const { outputFiles } = await build({
  entryPoints: ["src/native/squirrelLog.ts"],
  bundle: true,
  format: "esm",
  write: false,
  platform: "node",
  target: "node20",
});
const {
  OUR_EXE,
  hasErrorLine,
  lastSection,
  logRank,
  logSections,
  ourLogText,
  parseLogLine,
  pickLog,
  reasonLine,
  squirrelLogIsOurs,
} = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].text).toString("base64")
);

let checks = 0;
const is = (label, actual, expected) => {
  assert.deepEqual(actual, expected, label);
  checks += 1;
};

// --- the envelope -----------------------------------------------------------
is(
  "bracket, level and Program are stripped",
  parseLogLine(
    "[14/12/26 03:50:14] info: Program: Starting Squirrel Updater: --update x",
  ),
  {
    message: "Starting Squirrel Updater: --update x",
    level: "info",
    entry: true,
    bracketed: true,
  },
);
is(
  "a BOM is not part of the line",
  parseLogLine("\uFEFF[14/12/26 03:50:14] warn: Program: careful").message,
  "careful",
);
is(
  "an error level is kept",
  parseLogLine("[14/12/26 03:50:14] error: Program: boom").level,
  "error",
);
is(
  "the legacy pid/timestamp shape still parses",
  parseLogLine(
    "38480> 2026-08-03 22:52:52> Program: Starting Squirrel Updater: --install .",
  ),
  {
    message: "Starting Squirrel Updater: --install .",
    level: undefined,
    entry: true,
    bracketed: false,
  },
);

// --- runs -------------------------------------------------------------------
const ours = `\uFEFF[14/12/26 03:50:14] info: Program: Starting Squirrel Updater: --update https://feed.example
[14/12/26 03:50:15] info: Program: Starting update, downloading from https://feed.example
[14/12/26 03:50:16] info: Program: Applying 1.6.76
[14/12/26 03:50:17] info: Program: Finished`;
is("one run", logSections(ours).length, 1);
is(
  "the download line does not split a run",
  logSections(ours)[0].includes("download"),
  true,
);

const twoRuns = `${ours}
[14/12/26 04:10:00] info: Program: Starting Squirrel Updater: --processStart stoat-desktop.exe
[14/12/26 04:10:01] info: Program: Done`;
is("two runs split", logSections(twoRuns).length, 2);
is("last section is the newest run", /Done/.test(lastSection(twoRuns)), true);

const foreign = String.raw`[14/12/26 04:00:00] info: Program: Starting Squirrel Updater: --install . --exeName=MSTeamsSetup.exe
[14/12/26 04:00:01] info: Program: Starting install, writing to C:\Users\me\AppData\Local\SquirrelTemp`;
is("a foreign run is not ours", squirrelLogIsOurs(foreign), false);
// Setup.exe passes no --exeName; the install path it prints is the evidence.
const pathOnly = String.raw`[14/12/26 04:00:00] info: Program: Starting Squirrel Updater: --install .
[14/12/26 04:00:02] info: Program: About to install to: C:\Users\me\AppData\Local\Stoat`;
is(
  "a run with no exeName is ours by its path",
  squirrelLogIsOurs(pathOnly),
  true,
);
is(
  "a spaced --exeName is ours",
  squirrelLogIsOurs(
    "[1/1/26 1:00:00] info: Program: Starting Squirrel Updater: --install . --exeName stoat-desktop.exe",
  ),
  true,
);

// --- quoting ----------------------------------------------------------------
const failed = `[14/12/26 03:50:14] info: Program: Starting Squirrel Updater: --update x
[14/12/26 03:50:15] error: Program: Really couldn't apply updates!: System.IO.IOException: denied
--- End of stack trace from previous location where exception was thrown ---`;
is(
  "an error level is an error",
  hasErrorLine("[14/12/26 03:50:15] error: Program: boom"),
  true,
);
is(
  "a fatal level is an error",
  hasErrorLine("[14/12/26 03:50:15] fatal: Program: boom"),
  true,
);
is(
  "a routine line is not",
  hasErrorLine("[14/12/26 03:50:15] info: Program: Applying"),
  false,
);
is(
  "the quoted reason is the error line, not the stack frame",
  reasonLine(failed),
  "[14/12/26 03:50:15] error: Program: Really couldn't apply updates!: System.IO.IOException: denied",
);

const olderError = `[14/12/26 03:00:00] info: Program: Starting Squirrel Updater: --update x
[14/12/26 03:00:01] error: Program: old failure
[14/12/26 03:10:00] info: Program: Starting Squirrel Updater: --checkForUpdate x
[14/12/26 03:10:01] info: Program: up to date`;
is(
  "an old error does not stick to the newest run",
  reasonLine(olderError),
  null,
);

// --- selection --------------------------------------------------------------
const healthy = (file, rank, mtime) => ({ file, rank, mtime, hasError: false });
const broken = (file, rank, mtime) => ({ file, rank, mtime, hasError: true });
is(
  "an older error outranks a newer healthy ProcessStart log",
  pickLog([
    healthy("/r/Squirrel-ProcessStart.log", 0, 2000),
    broken("/r/Squirrel-Update.log", 0, 1000),
  ]).file,
  "/r/Squirrel-Update.log",
);
is(
  "kind beats error",
  pickLog([
    broken("/r/Squirrel-CheckForUpdate.log", 2, 2000),
    healthy("/r/Squirrel-Install.log", 0, 1000),
  ]).file,
  "/r/Squirrel-Install.log",
);
is("no candidates", pickLog([]), null);

is(
  "update/install/processStart explain a failure",
  logRank("/r/Squirrel-Update.log"),
  0,
);
is("a routine check is last", logRank("/r/Squirrel-CheckForUpdate.log"), 2);
is("hasErrorLine finds an error level", hasErrorLine(failed), true);
is("OUR_EXE is the packaged name", OUR_EXE, "stoat-desktop.exe");

// --- ourLogText -------------------------------------------------------------
// A shared file holds runs from several apps: only the ones we can claim survive.
const mixed = `${pathOnly}
${foreign}`;
is(
  "mixed file drops the foreign run",
  /MSTeams/.test(ourLogText(mixed)),
  false,
);
is(
  "mixed file keeps our run",
  /About to install to/.test(ourLogText(mixed)),
  true,
);

// Case W: a recovered failure is a warn with a stack trace, not the reason. Its
// stack lines must not become "has an error", nor the quoted line.
const recovered = String.raw`[14/12/26 03:50:14] info: Program: Starting Squirrel Updater: --update x
[14/12/26 03:50:15] warn: Program: Failed to apply updates, falling back to full updates: System.IO.IOException: denied
   at System.Runtime.ExceptionServices.ExceptionDispatchInfo.Throw()
--- End of stack trace from previous location where exception was thrown ---
[14/12/26 03:50:20] info: Program: Writing files to app directory`;
is("a recovered failure is not an error", hasErrorLine(recovered), false);
is("a recovered failure is not quoted", reasonLine(recovered), null);

// Case T: Squirrel lowercases the level with the machine's culture; Turkish "ınfo".
const turkish = `[14/12/26 03:50:14] ınfo: Program: Starting Squirrel Updater: --update x
[14/12/26 03:50:15] error: Program: boom
[14/12/26 04:10:00] ınfo: Program: Starting Squirrel Updater: --processStart stoat-desktop.exe
[14/12/26 04:10:01] ınfo: Program: Done`;
is("a Turkish level word still starts a run", logSections(turkish).length, 2);
is(
  "the Turkish header is parsed as info",
  parseLogLine("[14/12/26 03:50:14] ınfo: Program: x").level,
  "info",
);

// Legacy logs: a stack-trace line never becomes the quoted reason.
const legacy = String.raw`38480> 2026-08-03 22:52:52> Program: Starting Squirrel Updater: --update x
38480> 2026-08-03 22:52:53> Program: Really couldn't apply updates!: System.IO.IOException: denied
   at System.Runtime.ExceptionServices.ExceptionDispatchInfo.Throw()`;
is(
  "a legacy stack line is not quoted",
  reasonLine(legacy),
  "38480> 2026-08-03 22:52:53> Program: Really couldn't apply updates!: System.IO.IOException: denied",
);

// A legacy message that starts with a word and a colon is not a level.
const legacyWord = String.raw`38480> 2026-08-03 22:52:52> Program: Starting Squirrel Updater: --update x
38480> 2026-08-03 22:52:53> Denied: something went wrong
38480> 2026-08-03 22:52:54> Program: could not open the file`;
is(
  "a message word before a colon is not a level",
  parseLogLine("38480> 2026-08-03 22:52:53> Denied: something went wrong")
    .level,
  undefined,
);
is(
  "the legacy keyword rule still finds the error",
  hasErrorLine(legacyWord),
  true,
);
is(
  "and still quotes the entry",
  /could not open the file/.test(reasonLine(legacyWord) || ""),
  true,
);

// A bracket line with no level word is still an entry, and its message is the line.
is(
  "a level-less bracket line parses",
  parseLogLine("[14/12/26 03:50:14] Program: boom").level,
  undefined,
);
is(
  "its message keeps the text",
  parseLogLine("[14/12/26 03:50:14] Program: boom").message,
  "boom",
);
is(
  "a bracket line with no level still starts a run",
  logSections(
    "[14/12/26 03:50:14] Program: Starting Squirrel Updater: --update x",
  )[0].includes("--update x"),
  true,
);

// An error entry with an empty message is an error, even though nothing can be quoted.
is(
  "an empty error entry is still an error",
  hasErrorLine("[14/12/26 03:50:14] error:"),
  true,
);
is(
  "it quotes its own line",
  reasonLine("[14/12/26 03:50:14] error:"),
  "[14/12/26 03:50:14] error:",
);

// A follow-on stack line that happens to begin "Error:" is message text, not an entry.
const fakeEntry = `[14/12/26 03:50:14] info: Program: Starting Squirrel Updater: --update x
[14/12/26 03:50:15] warn: Program: Failed to apply updates, falling back
Error: this is quoted text inside the message
   at Something.Throw()`;
is(
  "an unbracketed Error: line is not an entry",
  hasErrorLine(fakeEntry),
  false,
);
is("and is not quoted", reasonLine(fakeEntry), null);

// A pid-stamped legacy log that DOES carry level words keeps the legacy rules.
const legacyLevels = String.raw`38480> 2026-08-03 22:52:52> Program: Starting Squirrel Updater: --update x
38480> 2026-08-03 22:52:53> error: Program: Really couldn't apply updates!: denied`;
is(
  "a legacy log with a level word is still an error",
  hasErrorLine(legacyLevels),
  true,
);
is(
  "and its level word is quoted",
  /Really couldn't apply updates/.test(reasonLine(legacyLevels) || ""),
  true,
);

// A bracket that is not a stamp ("[13,0] Error: ...") is message text.
const fakeBracket = `[14/12/26 03:50:14] info: Program: Starting Squirrel Updater: --update x
[14/12/26 03:50:15] warn: Program: Failed to apply updates
[13,0] error: this is quoted text`;
is("a non-stamp bracket is not an entry", hasErrorLine(fakeBracket), false);
is("and is not quoted", reasonLine(fakeBracket), null);

// Squirrel logs the cause and then re-throws it: the run ends with a generic fatal,
// which must not be what the pill quotes.
const catchAll = `[14/12/26 03:50:14] info: Program: Starting Squirrel Updater: --processStart stoat-desktop.exe
[14/12/26 03:50:15] error: Program: File C:\\Users\\me\\AppData\\Local\\Stoat\\app-1.6.76\\stoat-desktop.exe doesn't exist in current release
[14/12/26 03:50:16] fatal: Finished with unhandled exception: System.ArgumentException: Value does not fall within the expected range.`;
is(
  "the cause wins over the catch-all",
  /doesn't exist in current release/.test(reasonLine(catchAll) || ""),
  true,
);
is(
  "the catch-all is not quoted",
  /Finished with unhandled exception/.test(reasonLine(catchAll) || ""),
  false,
);

// A regional time separator that is a word (fr-CA writes "22 h 20 h 05").
const frCa = `[13-12-26 22 h 20 h 05] info: Program: Starting Squirrel Updater: --update x
[13-12-26 22 h 20 h 06] info: Program: Applying
[13-12-26 22 h 20 h 07] info: Program: Starting Squirrel Updater: --processStart stoat-desktop.exe
[13-12-26 22 h 20 h 08] warn: Program: Failed to apply updates, falling back to full updates
[13-12-26 22 h 20 h 09] info: Program: Done`;
is("a word-separated stamp still splits runs", logSections(frCa).length, 2);
// The warning is in the LAST run, so this only passes when the stamp is recognised
// and the bracketed mode applies: the recovered warning must not be quoted.
is("a recovered warning in the last run is not quoted", reasonLine(frCa), null);

console.log(`squirrel-log: ${checks} checks OK`);
