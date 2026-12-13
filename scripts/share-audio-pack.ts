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
    fs.cpSync(path.join(root, source), path.join(buildPath, source), {
      recursive: true,
      // With pnpm, node_modules entries are links into the store; copying the link
      // would ship a package that cannot load. npm's flat tree hides this, and the
      // existence/version checks above read through the link and pass either way.
      dereference: true,
    });
  }
}
