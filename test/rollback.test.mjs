// The staged rollback half (src/native/rollback.ts) against a real install
// root: the RELEASES line format, commitRollbackStage swapping the stage
// directory in, marking stale app directories, rewriting RELEASES, copying
// the package and stub, and the startup cleanup sweep. commitRollbackStage
// is synchronous, so the assertions use sync fs.

import { build } from "esbuild";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const { outputFiles } = await build({
  entryPoints: ["src/native/rollback.ts"],
  bundle: true,
  format: "esm",
  write: false,
  platform: "node",
  target: "node20",
});
const {
  cleanupRollbackLeftovers,
  commitRollbackStage,
  compareAppDirs,
  newerAppDirs,
  releaseLine,
  verifyRollbackCleanup,
} = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].text).toString("base64")
);

let checks = 0;
const is = (label, actual, expected) => {
  assert.deepEqual(actual, expected, label);
  checks += 1;
};

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "rollback-test-"));

const write = async (file, content) => {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, content);
};

const ENTRY = {
  sha1: "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0",
  filename: "stoat-desktop-1.7.3-full.nupkg",
  size: 456,
  version: "1.7.3",
};
const RELEASE_LINE =
  "A1B2C3D4E5F6A7B8C9D0E1F2A3B4C5D6E7F8A9B0 stoat-desktop-1.7.3-full.nupkg 456\n";

// --- releaseLine ---------------------------------------------------------------

is("releaseLine uppercases the sha1", releaseLine(ENTRY), RELEASE_LINE);

// --- commitRollbackStage ----------------------------------------------------------

const root = path.join(tmpRoot, "commit");
const stageDir = path.join(root, ".stoat-rollback-app-1.7.3");
const finalDir = path.join(root, "app-1.7.3");
const packagesDir = path.join(root, "packages");
const nupkgPath = path.join(root, "downloads", ENTRY.filename);
const stubPath = path.join(root, "downloads", "stoat-desktop_ExecutionStub.exe");

await write(nupkgPath, "rollback package bytes");
await write(stubPath, "execution stub bytes");
await write(path.join(stageDir, "resources", "app.js"), "rolled back bytes");
await write(path.join(stageDir, ".not-finished"), "");
await write(
  path.join(root, "app-1.7.5", "current", "stoat-desktop.exe"),
  "current app bytes",
);
await write(
  path.join(finalDir, "current", "stoat-desktop.exe"),
  "old app bytes",
);
await write(path.join(finalDir, ".not-finished"), "");
await write(
  path.join(packagesDir, "RELEASES"),
  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA stoat-desktop-1.7.3-full.nupkg 111\nBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB stoat-desktop-1.7.5-full.nupkg 222\n",
);
await write(path.join(packagesDir, "stoat-desktop-1.7.5-full.nupkg"), "new");
await write(path.join(packagesDir, "stoat-desktop-1.7.4-full.nupkg"), "stray");

commitRollbackStage({
  rootDir: root,
  stageDir,
  entry: ENTRY,
  nupkgPath,
  stubPath,
  stubName: "stoat-desktop.exe",
});

is(
  "RELEASES is rewritten to the single rollback line",
  fs.readFileSync(path.join(packagesDir, "RELEASES"), "utf8"),
  RELEASE_LINE,
);
is(
  "the staged files land in the app directory",
  fs.readFileSync(path.join(finalDir, "resources", "app.js"), "utf8"),
  "rolled back bytes",
);
is(
  "the replaced app directory takes the staged contents wholesale",
  fs.existsSync(path.join(finalDir, "current")),
  false,
);
is(
  "the rolled-back directory loses its marker",
  fs.existsSync(path.join(finalDir, ".not-finished")),
  false,
);
is(
  "every other app directory is marked stale",
  fs.existsSync(path.join(root, "app-1.7.5", ".not-finished")),
  true,
);
is(
  "packages/ keeps only the rollback package",
  fs.readdirSync(packagesDir).sort(),
  ["RELEASES", ENTRY.filename],
);
is(
  "the execution stub lands at the install root",
  fs.readFileSync(path.join(root, "stoat-desktop.exe"), "utf8"),
  "execution stub bytes",
);

// A retry after a crashed commit finds the stage directory already moved:
// no throw, RELEASES still one line, the app contents intact.
assert.doesNotThrow(() =>
  commitRollbackStage({
    rootDir: root,
    stageDir,
    entry: ENTRY,
    nupkgPath,
  }),
);
checks += 1;
is(
  "the retry keeps RELEASES at one line",
  fs.readFileSync(path.join(packagesDir, "RELEASES"), "utf8"),
  RELEASE_LINE,
);
is(
  "the retry keeps the rolled-back files",
  fs.readFileSync(path.join(finalDir, "resources", "app.js"), "utf8"),
  "rolled back bytes",
);

// A stubPath that does not exist is skipped, not fatal.
const root2 = path.join(tmpRoot, "stub");
await write(path.join(root2, "app-1.7.3", "current", "file.txt"), "app");
await write(path.join(root2, "pkg.nupkg"), "pkg");
assert.doesNotThrow(() =>
  commitRollbackStage({
    rootDir: root2,
    stageDir: path.join(root2, ".stoat-rollback-app-1.7.3"),
    entry: ENTRY,
    nupkgPath: path.join(root2, "pkg.nupkg"),
    stubPath: path.join(root2, "missing-stub.exe"),
    stubName: "stoat-desktop.exe",
  }),
);
checks += 1;
is(
  "a missing stub is skipped",
  fs.existsSync(path.join(root2, "stoat-desktop.exe")),
  false,
);

// Neither a stage nor a final directory: nothing to commit.
const root3 = path.join(tmpRoot, "empty");
await fsp.mkdir(root3, { recursive: true });
assert.throws(
  () =>
    commitRollbackStage({
      rootDir: root3,
      stageDir: path.join(root3, ".stoat-rollback-app-1.7.3"),
      entry: ENTRY,
      nupkgPath: path.join(root3, "pkg.nupkg"),
    }),
  /nothing to commit/,
);
checks += 1;

// --- cleanupRollbackLeftovers ---------------------------------------------------------

const cleanRoot = path.join(tmpRoot, "cleanup");
await write(path.join(cleanRoot, "app-1.7.5", "current", "file.txt"), "cur");
await write(path.join(cleanRoot, "app-1.7.3", "current", "file.txt"), "old");
await write(path.join(cleanRoot, "app-1.7.3", ".not-finished"), "");
await write(path.join(cleanRoot, "app-1.7.4", "current", "file.txt"), "mid");
await write(path.join(cleanRoot, ".stoat-rollback-app-1.7.3", "leftover.txt"), "");
await write(path.join(cleanRoot, "packages", "RELEASES"), RELEASE_LINE);

cleanupRollbackLeftovers(cleanRoot, "app-1.7.5");

is(
  "the marked old app directory is dropped",
  fs.existsSync(path.join(cleanRoot, "app-1.7.3")),
  false,
);
is(
  "the current app directory survives",
  fs.existsSync(path.join(cleanRoot, "app-1.7.5")),
  true,
);
is(
  "an unmarked app directory survives",
  fs.existsSync(path.join(cleanRoot, "app-1.7.4")),
  true,
);
is(
  "the staging leftover is dropped",
  fs.existsSync(path.join(cleanRoot, ".stoat-rollback-app-1.7.3")),
  false,
);
is(
  "packages survive the sweep",
  fs.existsSync(path.join(cleanRoot, "packages", "RELEASES")),
  true,
);

cleanupRollbackLeftovers(path.join(tmpRoot, "missing"), "app-1.7.5");
is(
  "a missing root directory returns quietly",
  fs.existsSync(path.join(tmpRoot, "missing")),
  false,
);

// --- verifyRollbackCleanup: newer app dirs, retries, locked files, logging ----------------

is("app version compare: newer patch", compareAppDirs("app-1.7.5", "app-1.7.3") > 0, true);
is("app version compare: numeric minor", compareAppDirs("app-1.10.0", "app-1.9.9") > 0, true);
is("app version compare: older", compareAppDirs("app-1.7.3", "app-1.7.5") < 0, true);
is("app version compare: unparseable names are equal", compareAppDirs("app-junk", "app-1.7.5"), 0);

const VROOT = "/vroot";
// The fake fs stores one canonical path form: forward slashes, no trailing
// separator. The product joins paths with the platform path module, so on
// Windows its calls arrive as \vroot\app-1.7.5 — every path entering or
// leaving the fake passes through normPath so the fake never depends on the
// host separator.
const normPath = (p) => {
  const fwd = path.normalize(String(p)).replace(/\\/g, "/");
  return fwd.length > 1 && fwd.endsWith("/") ? fwd.slice(0, -1) : fwd;
};
const vrootPath = (...parts) => normPath(path.join(VROOT, ...parts));

const makeFakeRollbackFs = ({ appDirs, marked = [], locked = null, failFirst = 0 }) => {
  const paths = new Set([normPath(VROOT)]);
  for (const name of appDirs) {
    paths.add(vrootPath(name));
    if (marked.includes(name)) paths.add(vrootPath(name, ".not-finished"));
  }
  const calls = { rm: [], readdir: 0 };
  let failuresLeft = failFirst;
  const isDir = (p) => paths.has(p) && !p.endsWith("/.not-finished");
  const busy = () => Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
  return {
    paths,
    calls,
    fs: {
      readdirSync(raw) {
        calls.readdir += 1;
        const p = normPath(raw);
        if (!paths.has(p)) throw new Error("ENOENT");
        const names = new Set();
        for (const x of paths) {
          if (!x.startsWith(p + "/")) continue;
          names.add(x.slice(p.length + 1).split("/")[0]);
        }
        return [...names];
      },
      statSync(raw) {
        const p = normPath(raw);
        if (!isDir(p)) throw new Error("ENOENT");
        return { isDirectory: () => true };
      },
      existsSync(raw) {
        return paths.has(normPath(raw));
      },
      rmSync(raw) {
        const p = normPath(raw);
        calls.rm.push(p);
        if (locked && p.endsWith(locked)) throw busy();
        if (failuresLeft > 0) { failuresLeft -= 1; throw busy(); }
        for (const x of [...paths]) if (x === p || x.startsWith(p + "/")) paths.delete(x);
      },
    },
  };
};

// Success path: a marked newer directory is removed on the first attempt.
{
  const fake = makeFakeRollbackFs({ appDirs: ["app-1.7.3", "app-1.7.5"], marked: ["app-1.7.5"] });
  const sleeps = [];
  const logs = { info: [], error: [] };
  const result = await verifyRollbackCleanup("/vroot", "app-1.7.3", {
    fs: fake.fs,
    delaysMs: [5, 10],
    sleep: async (ms) => { sleeps.push(ms); },
    log: { info: (m) => logs.info.push(m), error: (m) => logs.error.push(m) },
  });
  is("verify cleanup success: ok on first attempt",
    [result.ok, result.attempts, result.remaining, result.errors], [true, 1, [], []]);
  is("verify cleanup success: newer dir removed, current kept",
    [fake.paths.has(vrootPath("app-1.7.5")), fake.paths.has(vrootPath("app-1.7.3"))], [false, true]);
  is("verify cleanup success: no retry sleeps or errors", [sleeps, logs.error], [[], []]);
}

// Leftover newer folder detected + retried: first removal fails (locked for a
// moment), the bounded retry succeeds and logs the failure + recovery.
{
  const fake = makeFakeRollbackFs({ appDirs: ["app-1.7.3", "app-1.7.5"], marked: ["app-1.7.5"], failFirst: 1 });
  const sleeps = [];
  const logs = { info: [], error: [] };
  const result = await verifyRollbackCleanup("/vroot", "app-1.7.3", {
    fs: fake.fs,
    delaysMs: [7, 14],
    sleep: async (ms) => { sleeps.push(ms); },
    log: { info: (m) => logs.info.push(m), error: (m) => logs.error.push(m) },
  });
  is("verify cleanup retried: succeeds on second attempt",
    [result.ok, result.attempts, result.remaining], [true, 2, []]);
  is("verify cleanup retried: one bounded backoff sleep", sleeps, [7]);
  is("verify cleanup retried: newer dir gone", fake.paths.has(vrootPath("app-1.7.5")), false);
  is("verify cleanup retried: failure and recovery logged",
    [logs.error.some((m) => /cannot remove app-1\.7\.5/.test(m)),
      logs.error.some((m) => /left newer app directories/.test(m)),
      logs.info.some((m) => /verified after 2 attempt/.test(m))],
    [true, true, true]);
}

// Locked file path: every removal attempt fails; all bounded retries run and the
// final failure is logged loudly (not swallowed).
{
  const fake = makeFakeRollbackFs({ appDirs: ["app-1.7.3", "app-1.7.5"], marked: ["app-1.7.5"], locked: "app-1.7.5" });
  const sleeps = [];
  const logs = { info: [], error: [] };
  const result = await verifyRollbackCleanup("/vroot", "app-1.7.3", {
    fs: fake.fs,
    delaysMs: [3, 6, 9],
    sleep: async (ms) => { sleeps.push(ms); },
    log: { info: (m) => logs.info.push(m), error: (m) => logs.error.push(m) },
  });
  is("verify cleanup locked: reports failure after bounded retries",
    [result.ok, result.attempts, result.remaining], [false, 4, ["app-1.7.5"]]);
  is("verify cleanup locked: all backoffs used", sleeps, [3, 6, 9]);
  is("verify cleanup locked: directory still present", fake.paths.has(vrootPath("app-1.7.5")), true);
  is("verify cleanup locked: loud final error includes path and cause",
    logs.error.some((m) => /FAILED/.test(m) && /app-1\.7\.5/.test(m) && /EBUSY/.test(m)), true);
  is("verify cleanup locked: each failed removal recorded", result.errors.length, 4);
}

// newerAppDirs lists only newer app-* directories that exist.
{
  const fake = makeFakeRollbackFs({ appDirs: ["app-1.7.3", "app-1.7.5", "app-1.7.4", "packages"] });
  is("newerAppDirs lists only directories newer than the current build",
    newerAppDirs("/vroot", "app-1.7.3", fake.fs).sort(), ["app-1.7.4", "app-1.7.5"]);
}

fs.rmSync(tmpRoot, { recursive: true, force: true });

console.log(`rollback: ${checks} checks OK`);