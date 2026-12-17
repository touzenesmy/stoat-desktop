// Pure Node side of the staged rollback. Squirrel keeps one app directory per
// installed version (app-<version>) plus packages/ (RELEASES + the .nupkg)
// under the install root. A rollback stages the older package's files into a
// staging directory, then commitRollbackStage() swaps it in, marks every other
// app directory with .not-finished, copies the package into packages/ and
// rewrites RELEASES to a single line — so Update.exe (relaunched by the
// updater) starts the older version and the next startup sees latest < current.
//
// commitRollbackStage() is synchronous and idempotent: a retry after a crashed
// commit finds the stage directory already moved and finishes the rest.

import fs from "node:fs";
import path from "node:path";

export interface RollbackEntry {
  sha1: string;
  filename: string;
  size: number;
  version: string;
}

export function releaseLine(entry: RollbackEntry): string {
  return `${entry.sha1.toUpperCase()} ${entry.filename} ${entry.size}\n`;
}

export interface CommitRollbackStageOptions {
  rootDir: string;
  stageDir: string;
  entry: RollbackEntry;
  nupkgPath: string;
  /** execution stub downloaded next to the package; copied best-effort */
  stubPath?: string;
  stubName?: string;
}

export function commitRollbackStage(options: CommitRollbackStageOptions): void {
  const { rootDir, stageDir, entry, nupkgPath } = options;
  const finalDir = path.join(rootDir, `app-${entry.version}`);
  const finalName = path.basename(finalDir);

  if (fs.existsSync(stageDir)) {
    fs.rmSync(finalDir, { recursive: true, force: true });
    fs.renameSync(stageDir, finalDir);
  } else if (!fs.existsSync(finalDir)) {
    throw new Error(
      `rollback: nothing to commit — neither "${stageDir}" nor "${finalDir}" exists`,
    );
  }

  // the rolled-back-to app directory is the finished one — clear its marker
  try {
    fs.rmSync(path.join(finalDir, ".not-finished"), { force: true });
  } catch (_) {
    // best effort — a stale marker only costs one cleanup pass
  }

  // every other app directory is stale: mark it so the next startup's
  // cleanupRollbackLeftovers() can drop it
  for (const name of fs.readdirSync(rootDir)) {
    if (!name.startsWith("app-") || name === finalName) continue;
    const dir = path.join(rootDir, name);
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
      fs.writeFileSync(path.join(dir, ".not-finished"), "");
    } catch (_) {
      // best effort
    }
  }

  const packagesDir = path.join(rootDir, "packages");
  fs.mkdirSync(packagesDir, { recursive: true });
  const packagePath = path.join(packagesDir, entry.filename);
  fs.copyFileSync(nupkgPath, packagePath);
  for (const name of fs.readdirSync(packagesDir)) {
    if (!name.endsWith(".nupkg") || name === entry.filename) continue;
    try {
      fs.rmSync(path.join(packagesDir, name), { force: true });
    } catch (_) {
      // best effort
    }
  }

  const releasesPath = path.join(packagesDir, "RELEASES");
  const tempPath = `${releasesPath}.tmp`;
  fs.writeFileSync(tempPath, releaseLine(entry));
  fs.renameSync(tempPath, releasesPath);

  if (options.stubPath && options.stubName) {
    try {
      if (fs.existsSync(options.stubPath)) {
        fs.copyFileSync(options.stubPath, path.join(rootDir, options.stubName));
      }
    } catch (_) {
      // best effort — a missing stub must not fail the commit
    }
  }
}

/**
 * Best-effort startup sweep: drop app directories other than the current one
 * that still carry .not-finished, and any leftover rollback staging directories.
 */
export function cleanupRollbackLeftovers(
  rootDir: string,
  currentAppDirName: string,
): void {
  let names: string[];
  try {
    names = fs.readdirSync(rootDir);
  } catch (_) {
    return;
  }
  for (const name of names) {
    if (name.startsWith(".stoat-rollback-app-")) {
      try {
        fs.rmSync(path.join(rootDir, name), { recursive: true, force: true });
      } catch (_) {
        // best effort
      }
      continue;
    }
    if (!name.startsWith("app-") || name === currentAppDirName) continue;
    const dir = path.join(rootDir, name);
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
      if (!fs.existsSync(path.join(dir, ".not-finished"))) continue;
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (_) {
      // best effort
    }
  }
}
