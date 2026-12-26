// Pure Node side of the staged rollback. Squirrel keeps one app directory per
// installed version (app-<version>) plus packages/ (RELEASES + the .nupkg)
// under the install root. A rollback stages the older package's files into a
// staging directory, then commitRollbackStage() swaps it in, copies the package
// into packages/ and rewrites RELEASES to a single line.
//
// Squirrel 2.0.1's StubExecutable starts the highest-numbered app-* directory
// and reads no marker: the `.not-finished` marker is only a hint for our own
// startup sweep (cleanupRollbackLeftovers), never for the stub. The rollback
// actually holds once the older build's first start (Update.exe --processStart
// reading RELEASES) deletes the newer app directories; that cleanup is
// best-effort and can fail on locked files, so startup also verifies no app-*
// folder newer than the running build remains (retrying with bounded backoff
// and logging loudly if one persists).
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

  // every other app directory is stale: mark it for our own startup sweep
  // (cleanupRollbackLeftovers). Squirrel's stub ignores the marker — the
  // rewritten RELEASES is what makes it start the older app again.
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

/** Minimal fs surface used by the cleanup sweep (injectable for hermetic tests). */
export type RollbackFs = {
  readdirSync(path: string): string[];
  statSync(path: string): { isDirectory(): boolean };
  existsSync(path: string): boolean;
  rmSync(
    path: string,
    options?: { recursive?: boolean; force?: boolean },
  ): void;
};

const defaultFs = fs as unknown as RollbackFs;

export type RollbackCleanupLogger = {
  info: (message: string) => void;
  error: (message: string) => void;
};

const defaultLogger: RollbackCleanupLogger = {
  info: (message) => console.info(message),
  error: (message) => console.error(message),
};

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function cleanupWithFs(
  rootDir: string,
  currentAppDirName: string,
  fsLike: RollbackFs,
  onError?: (message: string, error: unknown) => void,
): void {
  let names: string[];
  try {
    names = fsLike.readdirSync(rootDir);
  } catch (error) {
    onError?.(`rollback cleanup: cannot list ${rootDir}`, error);
    return;
  }
  for (const name of names) {
    if (name.startsWith(".stoat-rollback-app-")) {
      try {
        fsLike.rmSync(path.join(rootDir, name), {
          recursive: true,
          force: true,
        });
      } catch (error) {
        onError?.(
          `rollback cleanup: cannot remove staging leftover ${name}`,
          error,
        );
      }
      continue;
    }
    if (!name.startsWith("app-") || name === currentAppDirName) continue;
    const dir = path.join(rootDir, name);
    try {
      if (!fsLike.statSync(dir).isDirectory()) continue;
      if (!fsLike.existsSync(path.join(dir, ".not-finished"))) continue;
      fsLike.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      onError?.(`rollback cleanup: cannot remove ${name}`, error);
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
  onError?: (message: string, error: unknown) => void,
): void {
  cleanupWithFs(rootDir, currentAppDirName, defaultFs, onError);
}

/** Compare two `app-<major>.<minor>.<patch>` directory names. Unparseable names
 * compare as equal (never considered newer). */
export function compareAppDirs(a: string, b: string): number {
  const parse = (name: string): number[] | null => {
    const match = /^app-(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(name);
    return match
      ? [Number(match[1]), Number(match[2]), Number(match[3])]
      : null;
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

/** app-* directory names newer than currentAppDirName that still exist. */
export function newerAppDirs(
  rootDir: string,
  currentAppDirName: string,
  fsLike: RollbackFs = defaultFs,
): string[] {
  let names: string[];
  try {
    names = fsLike.readdirSync(rootDir);
  } catch (_) {
    return [];
  }
  const out: string[] = [];
  for (const name of names) {
    if (!name.startsWith("app-") || name === currentAppDirName) continue;
    if (compareAppDirs(name, currentAppDirName) <= 0) continue;
    try {
      if (!fsLike.statSync(path.join(rootDir, name)).isDirectory()) continue;
    } catch (_) {
      continue;
    }
    out.push(name);
  }
  return out;
}

export interface VerifyRollbackCleanupOptions {
  delaysMs?: number[];
  fs?: RollbackFs;
  sleep?: (ms: number) => Promise<void>;
  log?: RollbackCleanupLogger;
}

export interface VerifyRollbackCleanupResult {
  ok: boolean;
  remaining: string[];
  attempts: number;
  errors: string[];
}

/** Default bounded backoff between cleanup attempts (total ~7 s). */
export const ROLLBACK_VERIFY_DELAYS_MS = [1000, 2000, 4000];

/**
 * Startup verification for a staged rollback: run the cleanup sweep, then check
 * that no app-* directory newer than the running build remains. If one does,
 * retry with a small bounded backoff; log every removal failure and log loudly
 * if a newer directory still remains after the final attempt.
 */
export async function verifyRollbackCleanup(
  rootDir: string,
  currentAppDirName: string,
  options: VerifyRollbackCleanupOptions = {},
): Promise<VerifyRollbackCleanupResult> {
  const fsLike = options.fs ?? defaultFs;
  const delays = options.delaysMs ?? ROLLBACK_VERIFY_DELAYS_MS;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = options.log ?? defaultLogger;
  const errors: string[] = [];

  const runAttempt = (label: string): string[] => {
    cleanupWithFs(rootDir, currentAppDirName, fsLike, (message, error) => {
      const text = `${message}: ${errText(error)}`;
      errors.push(text);
      log.error(`update: ${label} — ${text}`);
    });
    return newerAppDirs(rootDir, currentAppDirName, fsLike);
  };

  let remaining = runAttempt("rollback cleanup");
  let attempts = 1;
  if (!remaining.length) {
    return { ok: true, remaining: [], attempts, errors };
  }
  log.error(
    `update: rollback cleanup left newer app directories: ${remaining.join(", ")} — retrying`,
  );
  for (let i = 0; i < delays.length; i += 1) {
    await sleep(delays[i]);
    attempts += 1;
    remaining = runAttempt(`rollback cleanup retry ${i + 1}/${delays.length}`);
    if (!remaining.length) {
      log.info(
        `update: rollback cleanup verified after ${attempts} attempt(s)`,
      );
      return { ok: true, remaining: [], attempts, errors };
    }
    if (i < delays.length - 1) {
      log.error(
        `update: newer app directories still present after retry ${i + 1}: ${remaining.join(", ")}`,
      );
    }
  }
  const detail = errors.length ? ` (${errors[errors.length - 1]})` : "";
  log.error(
    `update: rollback cleanup FAILED — newer app directory still present after ${attempts} attempts: ${remaining.join(", ")}${detail}`,
  );
  return { ok: false, remaining, attempts, errors };
}
