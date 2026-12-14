// Is a Squirrel log ours? (src/native/squirrelLog.ts)
//
//   node test/squirrel-log.test.mjs
//
// %LOCALAPPDATA%\SquirrelTemp\Squirrel.log is shared by every Squirrel app on the
// machine, Microsoft Teams included. The app must never quote another app's log
// as the reason a Stoat update failed.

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
  isErrorLine,
  lastSection,
  logRank,
  logSections,
  ourLogText,
  pickLog,
  squirrelLogIsOurs,
  stripLogPrefix,
} = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].text).toString("base64")
);

let checks = 0;
const is = (label, actual, expected) => {
  assert.equal(actual, expected, label);
  checks += 1;
};

const teams = `2025-04-11 15:25:01> Program: Starting Squirrel Updater: --install . --exeName=MSTeamsSetup.exe --bootstrapperMode
2025-04-11 15:25:01> RegistryService: TryDeleteRegKey: HKEY_CURRENT_USER\\Software\\Microsoft\\Office\\Teams not found
2025-04-11 15:25:01> BootstrapperInstallManager: Use next gen work app
2025-04-11 15:25:05> Program: T2.2 StagePackageAsync progress: 0`;

const ours = `2026-12-13 09:00:00> Program: Starting Squirrel Updater: --install . --exeName=stoat-desktop.exe
2026-12-13 09:00:00> Program: Starting Install, writing to C:\\Users\\me\\AppData\\Local\\Stoat
2026-12-13 09:00:01> CheckForUpdateImpl: Reading RELEASES`;

is("our exe name", OUR_EXE, "stoat-desktop.exe");
is("Teams log is not ours", squirrelLogIsOurs(teams), false);
is("our log is ours", squirrelLogIsOurs(ours), true);
// The setup bootstrapper writes SquirrelSetup.log with the same header shape.
is(
  "setup bootstrapper log",
  squirrelLogIsOurs(
    "2026-12-13 09:00:00> Program: Starting Squirrel Updater: --install . --exeName=stoat-desktop.exe\n" +
      "2026-12-13 09:00:00> Program: Starting Install, writing to C:\\Users\\me\\AppData\\Local\\Stoat",
  ),
  true,
);
is("empty text", squirrelLogIsOurs(""), false);
is("unrelated text", squirrelLogIsOurs("[15:25:01] info: hello"), false);

// Older Squirrel logs omit --exeName: fall back to the install path they print.
is(
  "no exeName, Stoat path",
  squirrelLogIsOurs(
    "Program: Starting Squirrel Updater: --install .\n" +
      "Program: Starting Install, writing to C:\\Users\\me\\AppData\\Local\\Stoat",
  ),
  true,
);

// A shared file with a Teams run and then ours: ours is enough.
is("mixed file, ours present", squirrelLogIsOurs(`${teams}\n${ours}`), true);
// Ours first, Teams after: still ours (the file holds a Stoat run).
is("mixed file, Teams after", squirrelLogIsOurs(`${ours}\n${teams}`), true);
// Case-insensitive, as Squirrel writes whatever the installer was named.
is(
  "case-insensitive",
  squirrelLogIsOurs(
    "Program: Starting Squirrel Updater: --exeName=STOAT-DESKTOP.EXE",
  ),
  true,
);

// Quoted exeName (Squirrel writes either form) must not fall through to the loose
// "mentions Stoat" path — nor may a foreign quoted name plus a Stoat mention.
is(
  "quoted own name",
  squirrelLogIsOurs(
    'Program: Starting Squirrel Updater: --install . --exeName="stoat-desktop.exe"',
  ),
  true,
);
is(
  "quoted foreign name with a Stoat mention",
  squirrelLogIsOurs(
    'Program: Starting Squirrel Updater: --install . --exeName="MSTeams.exe"\n' +
      "writing to C:\\Users\\me\\AppData\\Local\\Stoat\\app-1.6.0",
  ),
  false,
);

// A shared file that ends with another app's run: quoting must skip that section.
const teamsError = `${teams}\n2025-04-11 15:25:09> ERROR: Teams stage failed`;
const mixed = `${ours}\n${teamsError}`;
is("mixed file is ours", squirrelLogIsOurs(mixed), true);
is(
  "our text keeps our run only",
  /stoat-desktop\.exe/.test(ourLogText(mixed)),
  true,
);
is(
  "our text drops the foreign run",
  /MSTeams|Teams stage failed/.test(ourLogText(mixed)),
  false,
);
is(
  "sections are split per run",
  logSections(`${ours}\n${teamsError}`).length,
  2,
);

// Squirrel appends: our run can sit at the end after a lot of another app's text.
const longForeign = Array.from(
  { length: 900 },
  (_, i) =>
    `2025-04-11 15:25:0${i % 10}> filler line ${i} for another installer`,
).join("\n");
is(
  "our run at the end of a long shared file",
  squirrelLogIsOurs(`${longForeign}\n${ours}`),
  true,
);
is("only foreign text", squirrelLogIsOurs(longForeign), false);

// The real Setup.exe header carries no --exeName, so the path rule must carry it.
const setupHeader = `2026-12-13 09:00:00> Program: Starting Squirrel Updater: --install .
2026-12-13 09:00:00> Program: Starting install, writing to C:\\Users\\me\\AppData\\Local\\SquirrelTemp
2026-12-13 09:00:00> Program: About to install to: C:\\Users\\me\\AppData\\Local\\Stoat`;
is(
  "setup header without --exeName is ours",
  squirrelLogIsOurs(setupHeader),
  true,
);

// Selection: a healthy log must never outrank one that explains the failure.
const healthy = (file, rank, mtime) => ({ file, rank, mtime, hasError: false });
const broken = (file, rank, mtime) => ({ file, rank, mtime, hasError: true });

is(
  "an older error outranks a newer healthy ProcessStart log",
  pickLog([
    healthy("/root/Squirrel-ProcessStart.log", 0, 2000),
    broken("/root/Squirrel-Update.log", 0, 1000),
  ]).file,
  "/root/Squirrel-Update.log",
);
is(
  "kind beats error: a routine check with an error loses to an install log",
  pickLog([
    broken("/root/Squirrel-CheckForUpdate.log", 2, 2000),
    healthy("/root/Squirrel-Install.log", 0, 1000),
  ]).file,
  "/root/Squirrel-Install.log",
);
is(
  "newest wins when both are healthy and of the same kind",
  pickLog([healthy("/a.log", 0, 1000), healthy("/b.log", 0, 2000)]).file,
  "/b.log",
);
is("no candidates", pickLog([]), null);

is(
  "an error line is recognised",
  hasErrorLine("2026-01-01> ERROR: could not install"),
  true,
);
is(
  "routine lines are not errors",
  hasErrorLine("2026-01-01> Program: Starting Squirrel Updater"),
  false,
);

// The ranking decides which file is quoted; it is pure, so it is covered here.
is(
  "update/install/processStart explain a failure",
  logRank("/root/Squirrel-Update.log"),
  0,
);
is(
  "ProcessStart ranks with them",
  logRank("/root/Squirrel-ProcessStart.log"),
  0,
);
is("a bare root Squirrel.log is second", logRank("/root/Squirrel.log"), 1);
is("a routine check is last", logRank("/root/Squirrel-CheckForUpdate.log"), 2);

// Appended logs: only the newest run counts, so an old error cannot keep a file
// "interesting" for ever.
const appended = `${ours}\n2026-12-14 10:00:00> Program: Starting Squirrel Updater: --install .\n2026-12-14 10:00:01> Program: Done`;
is("last section is the newest run", /Done/.test(lastSection(appended)), true);
// Update.exe's per-action markers must split the same way as the updater's.
const perAction = `2026-12-14 10:00:00> Program: Starting Update
2026-12-14 10:00:01> ERROR: could not acquire update lock
2026-12-14 10:00:02> Program: Starting ProcessStart
2026-12-14 10:00:03> Program: Done`;
is("per-action markers split runs", logSections(perAction).length, 2);
is(
  "an old error is not the last section (per-action)",
  isErrorLine(lastSection(perAction)),
  false,
);
is("plural errors count", isErrorLine("2026-01-01> 3 errors, retrying"), true);
// A marker phrase inside prose must not split a run: the boundary is a message that
// BEGINS with it.
const prose = `2026-12-14 10:00:00> Program: Starting Update
2026-12-14 10:00:01> ERROR: could not acquire update lock
2026-12-14 10:00:02> Program: the next Update needs Starting Update check`;
is("a mid-line marker is not a boundary", logSections(prose).length, 1);
is("the error stays in the run", isErrorLine(lastSection(prose)), true);

// The real line shape carries a pid and timestamp prefix.
const prefixed = `38480> 2026-08-03 22:52:52> Program: Starting Squirrel Updater: --install .
38480> 2026-08-03 22:52:52> Program: Starting install, writing to C:\\Users\\me\\AppData\\Local\\SquirrelTemp
38480> 2026-08-03 22:53:52> Program: Starting Squirrel Updater: --install .
38480> 2026-08-03 22:53:52> Program: Starting install, writing to C:\\Users\\me\\AppData\\Local\\SquirrelTemp`;
is("prefixed runs split", logSections(prefixed).length, 2);
is(
  "an old error is not the last section",
  isErrorLine(lastSection(appended)),
  false,
);

// Two of our runs in one shared file stay two sections (no fused boundary).
const twoOurs =
  `2026-12-13 09:00:00> Program: Starting Squirrel Updater: --install .\n` +
  `2026-12-13 09:00:01> Program: Starting install, writing to C:\\Users\\me\\AppData\\Local\\Stoat\n` +
  `2025-04-11 15:25:01> Program: Starting Squirrel Updater: --install . --exeName=MSTeamsSetup.exe\n` +
  `2026-12-13 09:10:00> Program: Starting Squirrel Updater: --install .\n` +
  `2026-12-13 09:10:01> Program: Starting install, writing to C:\\Users\\me\\AppData\\Local\\Stoat`;
is(
  "two our-runs stay separated",
  ourLogText(twoOurs).includes("Stoat\n2026-12-13 09:10:00"),
  true,
);
is(
  "the foreign run is still dropped",
  /MSTeams/.test(ourLogText(twoOurs)),
  false,
);

// A quoted marker line inside an error does not split when the file carries stamps.
const quoted = `2026-12-14 10:00:00> Program: Starting Squirrel Updater: --install . --exeName=stoat-desktop.exe
2026-12-14 10:00:01> ERROR: cannot copy the file, log said
  Starting Update
2026-12-14 10:00:02> Program: Done`;
is("a quoted marker line does not split", logSections(quoted).length, 1);
is("the quoted line stays in the run", /Done/.test(lastSection(quoted)), true);

// Marker-less file: bounded, so an ancient error is not "the latest run" for ever.
const noMarkers = Array.from({ length: 500 }, (_, i) => `line ${i}`).join("\n");
is(
  "marker-less fallback is bounded",
  lastSection(noMarkers).split("\n").length,
  200,
);

is(
  "the pid and timestamp prefix is stripped",
  stripLogPrefix("38480> 2026-08-03 22:52:52> Program: FAILED to copy"),
  "FAILED to copy",
);
is(
  "a spaced --exeName is still ours",
  squirrelLogIsOurs(
    "Program: Starting Squirrel Updater: --install . --exeName stoat-desktop.exe",
  ),
  true,
);

// Regional stamps are what Update.exe writes; a whole file must not fuse because of
// them, even with one ISO date inside an error message.
const regional = `09/12/26 22:52:52> Program: Starting Update
09/12/26 22:52:53> ERROR: could not acquire update lock (2026-08-03 22:52:52)
09/12/26 22:52:54> Program: Starting ProcessStart
09/12/26 22:52:55> Program: Done`;
is("regional stamps split runs", logSections(regional).length, 2);
is(
  "the error stays in its own run",
  isErrorLine(logSections(regional)[0]),
  true,
);

// A regional stamp is stripped from the quoted line, not left in front of it.
is(
  "a regional stamp is stripped",
  stripLogPrefix(
    "09/12/26 22:52:53> Program: ERROR: could not acquire update lock",
  ),
  "ERROR: could not acquire update lock",
);
// A stamp quoted inside a message must not make every real header "stamped".
const unstampedHeaders = `Program: Starting Update
Program: ERROR: failed at 2026-08-03 22:52:52
Program: Done`;
is("unstamped headers still split", logSections(unstampedHeaders).length, 1);
is("the run is not dropped", /Done/.test(lastSection(unstampedHeaders)), true);

// A stamped marker line QUOTED inside an error (indented) must not flip the file
// into "headers carry stamps" mode and then reject the real, unstamped headers.
const quotedStamped = `Program: Starting Update
Program: ERROR: the previous log said
  2026-08-03 22:52:52> Program: Starting Update
Program: Done`;
is(
  "a quoted stamped header does not flip the mode",
  logSections(quotedStamped).length,
  1,
);
is("its error stays in the run", isErrorLine(lastSection(quotedStamped)), true);

// The same quoted header at COLUMN 0: the mode is decided by the first real header,
// so this must not flip it and fuse the runs (the indented case alone would pass
// against the old whole-file probe too).
const quotedColumn0 = `Program: Starting Update
Program: Starting install, writing to C:\\Users\\me\\AppData\\Local\\Stoat
Program: ERROR: the previous log said
2026-08-03 22:52:52> Program: Starting Update
Program: Done`;
is(
  "a column-0 quoted header does not flip the mode",
  logSections(quotedColumn0).length,
  1,
);
// The old whole-file probe also returned one section, but dropped the head lines;
// the surviving run must still hold them, and the error.
const onlyRun = logSections(quotedColumn0)[0];
is(
  "the head lines stay in the run (column 0)",
  /Program: Starting install/.test(onlyRun),
  true,
);
is("the error stays in the run (column 0)", isErrorLine(onlyRun), true);

// Some locales write the time with dots: the header must still be recognised.
const dotTime = `09.12.26 22.52.52> Program: Starting Update
09.12.26 22.52.53> ERROR: could not acquire update lock
09.12.26 22.52.54> Program: Starting ProcessStart
09.12.26 22.52.55> Program: Done`;
is("dot-time stamps split runs", logSections(dotTime).length, 2);
is(
  "the dot-time run holds its error",
  isErrorLine(logSections(dotTime)[0]),
  true,
);

// Leniency guards: mixed separators and version-ish strings are not stamps.
const mixedTime = `09.12.26 22.52:52> Program: Starting Update
09.12.26 22.52:53> ERROR: boom
09.12.26 22.52:54> Program: Done`;
is("a mixed-separator time is not a header", logSections(mixedTime).length, 0);
// A three-part dotted stamp is indistinguishable from a version string; the marker
// requirement is what keeps it from mattering (documented leniency, not a defect).
const versionish = `1.2.3 4.56> Program: Starting Update
1.2.3 4.57> Program: Starting ProcessStart
1.2.3 4.58> Program: Done`;
is(
  "a version-ish stamp is accepted (documented leniency)",
  logSections(versionish).length,
  2,
);

console.log(`squirrel-log: ${checks} checks OK`);
