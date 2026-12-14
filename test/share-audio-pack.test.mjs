// The packaging hook for koffi, tested without a Windows machine:
//
//   npm run test:share-audio
//
// A fake node_modules tree stands in for the Windows runner; the hook has to copy
// both halves (koffi and @koromix/koffi-<target>) and refuse to ship when either
// is absent, because a missing module only shows up as silent window shares.

import { build } from "esbuild";
import assert from "node:assert/strict";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const { outputFiles } = await build({
  entryPoints: ["scripts/share-audio-pack.ts"],
  bundle: true,
  format: "esm",
  write: false,
  platform: "node",
  target: "node20",
  external: ["node:fs", "node:path"],
});
const { assertNoLinks, copyShareAudio, shareAudioSources } = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].text).toString("base64")
);

let checks = 0;
const is = (label, actual, expected) => {
  assert.deepEqual(actual, expected, label);
  checks += 1;
};

// Fake runner root
// Every fixture root goes away even when an assert throws mid-file, and a failed
// removal is reported rather than swallowed.
const fixtureRoots = [];
process.on("exit", () => {
  for (const dir of fixtureRoots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      console.error("share-audio-pack: could not remove", dir, String(e));
    }
  }
});
const root = mkdtempSync(path.join(tmpdir(), "stoat-pack-"));
fixtureRoots.push(root);
const write = (rel, body) => {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body);
};
write("node_modules/koffi/package.json", '{"version":"3.5.0"}');
write("node_modules/koffi/src/koffi/index.cjs", "module.exports = 1;");
write(
  "node_modules/@koromix/koffi-win32-x64/package.json",
  '{"version":"3.5.0"}',
);
write("node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node", "ELF");

const buildPath = path.join(root, "out");
mkdirSync(buildPath, { recursive: true });
copyShareAudio(buildPath, "win32", "x64", root);
is(
  "koffi copied",
  readFileSync(path.join(buildPath, "node_modules/koffi/package.json"), "utf8"),
  '{"version":"3.5.0"}',
);
is(
  "platform package copied",
  readFileSync(
    path.join(
      buildPath,
      "node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node",
    ),
    "utf8",
  ),
  "ELF",
);
assert.throws(
  () => shareAudioSources("linux", "x64"),
  /Windows-only/,
  "non-Windows must throw",
);
checks += 1;
is("both halves listed", shareAudioSources("win32", "x64"), [
  path.join("node_modules", "koffi"),
  path.join("node_modules", "@koromix", "koffi-win32-x64"),
]);

// A missing platform package must fail the build, not ship silent shares — and it
// must fail before copying anything.
const emptyBuild = path.join(root, "out-arm64");
mkdirSync(emptyBuild, { recursive: true });
assert.throws(
  () => copyShareAudio(emptyBuild, "win32", "arm64", root),
  /koffi-win32-arm64 is missing/,
  "missing package must throw",
);
is("nothing copied on a failed check", readdirSync(emptyBuild), []);
checks += 1;

// A version mismatch is rejected the same way (koffi refuses the pair at runtime
// and the share goes silent).
write(
  "node_modules/@koromix/koffi-win32-x64/package.json",
  '{"version":"3.4.0"}',
);
assert.throws(
  () => copyShareAudio(emptyBuild, "win32", "x64", root),
  /differ/,
  "version mismatch must throw",
);
is("nothing copied on a version mismatch", readdirSync(emptyBuild), []);
checks += 1;

// pnpm keeps node_modules entries as links into its store; the copy must follow
// them (dereference), or the packaged app gets a link that cannot resolve.
const linkRoot = mkdtempSync(path.join(tmpdir(), "stoat-pack-link-"));
fixtureRoots.push(linkRoot);
const store = path.join(linkRoot, "store", "koffi");
mkdirSync(store, { recursive: true });
writeFileSync(path.join(store, "package.json"), '{"version":"3.5.0"}');
writeFileSync(path.join(store, "index.cjs"), "module.exports = 1;");
const platStore = path.join(linkRoot, "store", "koromix");
mkdirSync(path.join(platStore, "win32_x64"), { recursive: true });
writeFileSync(path.join(platStore, "package.json"), '{"version":"3.5.0"}');
writeFileSync(path.join(platStore, "win32_x64", "koffi.node"), "ELF");
mkdirSync(path.join(linkRoot, "node_modules", "@koromix"), { recursive: true });
symlinkSync(store, path.join(linkRoot, "node_modules", "koffi"), "dir");
symlinkSync(
  platStore,
  path.join(linkRoot, "node_modules", "@koromix", "koffi-win32-x64"),
  "dir",
);
const linkBuild = path.join(linkRoot, "out");
mkdirSync(linkBuild, { recursive: true });
copyShareAudio(linkBuild, "win32", "x64", linkRoot);
is(
  "symlinked package copied as real files",
  lstatSync(path.join(linkBuild, "node_modules", "koffi")).isSymbolicLink(),
  false,
);
is(
  "contents came through the link",
  readFileSync(
    path.join(linkBuild, "node_modules", "koffi", "package.json"),
    "utf8",
  ),
  '{"version":"3.5.0"}',
);

// A shipped link resolves to the build machine's path, so any link in the copied
// tree must fail the build. Tested on the guard itself: Node 20 dereferences nested
// links in cpSync and Node 22 can leave them, so an end-to-end fixture would pass
// on one runtime and fail on the other for reasons unrelated to our code.
const linkDir = mkdtempSync(path.join(tmpdir(), "stoat-pack-links-"));
fixtureRoots.push(linkDir);
writeFileSync(path.join(linkDir, "real.txt"), "x");
symlinkSync(path.join(linkDir, "real.txt"), path.join(linkDir, "alias.txt"));
assert.throws(
  () => assertNoLinks(linkDir),
  /is a link/,
  "a link must fail the build",
);
checks += 1;
const cleanDir = mkdtempSync(path.join(tmpdir(), "stoat-pack-clean-"));
fixtureRoots.push(cleanDir);
writeFileSync(path.join(cleanDir, "real.txt"), "x");
assert.doesNotThrow(() => assertNoLinks(cleanDir), "a clean tree passes");
checks += 1;

// Every fixture root this file created goes away with it.
for (const dir of [root, linkRoot, linkDir, cleanDir]) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (_) {
    /* already gone */
  }
}

console.log(`share-audio-pack: ${checks} checks OK`);
