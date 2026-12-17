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
  releaseLine,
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

fs.rmSync(tmpRoot, { recursive: true, force: true });

console.log(`rollback: ${checks} checks OK`);