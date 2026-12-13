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
const { OUR_EXE, squirrelLogIsOurs } = await import(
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
    "2026-01-01> Program: Starting Squirrel Updater: --install .\n" +
      "2026-01-01> Program: Starting Install, writing to C:\\Users\\me\\AppData\\Local\\Stoat",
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

console.log(`squirrel-log: ${checks} checks OK`);
