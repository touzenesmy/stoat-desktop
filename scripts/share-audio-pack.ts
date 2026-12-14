import fs from "node:fs";
import path from "node:path";

// koffi is a runtime native module: @electron-forge/plugin-vite packages only
// .vite, so node_modules never reaches the app unless it is copied here. koffi
// loads its binary from a SIBLING package (@koromix/koffi-<os>-<arch>) and
// refuses to run when the two versions differ, so both must be copied together.
//
// Missing either one is silent at build time and at runtime: require("koffi")
// throws, winpid degrades to "none", and every window share in the release has
// no sound. Both are therefore a build error here. Windows only: winpid never
// loads koffi elsewhere, so Linux and macOS packages stay as they are.

export function shareAudioSources(platform: string, arch: string): string[] {
  // The module is Windows-only; a silent Windows target for any other platform would
  // be a lie the caller cannot see.
  if (platform !== "win32") {
    throw new Error(
      `share audio is Windows-only (asked for ${platform}/${arch})`,
    );
  }
  const target = `win32-${arch}`;
  return [
    path.join("node_modules", "koffi"),
    path.join("node_modules", "@koromix", `koffi-${target}`),
  ];
}

export function copyShareAudio(
  buildPath: string,
  platform: string,
  arch: string,
  root: string = process.cwd(),
): void {
  const sources = shareAudioSources(platform, arch);
  // Check everything before copying anything: a half-populated package is not a
  // state anyone should have to reason about.
  for (const source of sources) {
    if (!fs.existsSync(path.join(root, source))) {
      throw new Error(
        `${source} is missing: the packaged app would lose per-app share audio. ` +
          `Run npm install on ${platform}/${arch} first.`,
      );
    }
  }
  // koffi refuses to run when the two versions differ ("Mismatched native Koffi
  // modules"), and that failure is as silent as a missing package: the share
  // simply has no sound. Same class, so the same answer — fail the build.
  const versionOf = (source: string) =>
    JSON.parse(fs.readFileSync(path.join(root, source, "package.json"), "utf8"))
      .version as string;
  const [koffi, platformPackage] = sources.map(versionOf);
  if (koffi !== platformPackage) {
    throw new Error(
      `koffi ${koffi} and ${sources[1]} ${platformPackage} differ; the loader ` +
        `rejects that pair and window share audio would be silent.`,
    );
  }
  for (const source of sources) {
    const into = path.join(buildPath, source);
    fs.cpSync(path.join(root, source), into, {
      recursive: true,
      // With pnpm, node_modules entries are links into the store; copying the link
      // would ship a package that cannot load. npm's flat tree hides this, and the
      // existence/version checks above read through the link and pass either way.
      dereference: true,
    });
    // dereference behaves differently across Node versions for links INSIDE the
    // package (Node 22 can leave them, and rewrite them to absolute build-machine
    // paths). koffi 3.5.0 has none, but a future version could, and the result
    // would be a dangling reference shipped silently.
    assertNoLinks(into);
  }
}

/** Throw if the copied tree contains any symbolic link. */
export function assertNoLinks(dir: string): void {
  // Explicit stack, checking each entry before descending: readdir's own recursion
  // would enumerate a linked directory's target before this could stop it.
  const pending: string[] = [dir];
  while (pending.length) {
    const here = pending.pop() as string;
    for (const entry of fs.readdirSync(here, { withFileTypes: true })) {
      const full = path.join(here, entry.name);
      // isSymbolicLink() is not enough on Windows: a junction is a reparse point that
      // Dirent may report as a directory. readlink succeeding is the positive test for
      // any link kind, so it decides.
      let links = entry.isSymbolicLink();
      if (!links) {
        try {
          fs.readlinkSync(full);
          links = true;
        } catch (_) {
          /* not a link */
        }
      }
      if (links) {
        throw new Error(
          `${full} is a link (symlink or junction): the package would ship a link ` +
            `instead of a file. Copy from a link-free tree or extend the hook.`,
        );
      }
      if (entry.isDirectory()) pending.push(full);
    }
  }
}
