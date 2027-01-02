// Update checking, installing and reporting for our fork.
//
// One source, carrying no token or key: our own Squirrel feed (UPDATE_FEED)
// through Electron's `autoUpdater`. Only Windows builds are published, so no
// check runs anywhere else — and nothing is fetched from GitHub.
//
// What `update-downloaded` actually means on Windows (this drives everything
// below): Electron emits it only after `Update.exe --update` has finished, i.e.
// the new version is ALREADY on disk and the shim points at it. The only thing
// left is to restart the app. That is why "failed" never means "nothing to
// retry": it means the restart did not happen, and the retry is a restart — not
// another feed query (the feed has nothing left to apply, so a re-check would
// report "up to date" and stall the UI on a false reason).
//
// Phases, all pushed to the renderer (patch-web/patch-update.js):
//   idle       nothing on screen
//   downloaded installed on disk     -> green pill, click restarts into it
//   installing overlay while quitting
//   failed     the last restart did not happen -> red pill, click restarts again
//   updated    the last attempt worked          -> green pill, fades
//   checking   a manual check is running        -> grey pill
//   downloading Squirrel is pulling the package -> grey pill, not clickable
//   uptodate   a manual check found nothing     -> grey pill, fades
//   checkerror the feed could not be reached    -> red pill, fades, log in tooltip
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { app, autoUpdater, BrowserWindow, ipcMain, shell } from "electron";

import { config } from "./config";
import {
  type LinuxFeed,
  confirmInstalledUpdate,
  downloadAppImage,
  fetchLinuxFeed,
  installAppImage,
  linuxDownloadUrl,
  linuxFeedJsonUrl,
  readPendingMarker,
  rollbackInstalledUpdate,
} from "./linuxUpdater";
import { extractNupkg } from "./nupkg";
import { beginQuit, cancelQuit } from "./quitState";
import { UPDATE_RELAUNCH_FLAG } from "./relaunchLock";
import { commitRollbackStage, verifyRollbackCleanup } from "./rollback";
import {
  hasErrorLine,
  lastSection,
  logRank,
  ourLogText,
  parseLogLine,
  pickLog,
  reasonLine,
  squirrelLogIsOurs,
} from "./squirrelLog";
import {
  type ReleaseEntry,
  type UpdateChannel,
  type UpdateRelaunchInfo,
  channelFeedUrl,
  downloadPackage,
  fetchReleaseEntries,
  latestRelease,
  MAIN_UPDATE_FEED,
  normalizeChannel,
  pendingMarkerStatus,
  relaunchInfoFromMarker,
  releaseRelation,
  resolveFeedUrl,
} from "./updaterCore";

// Self-hosted Squirrel feed: the directory that holds RELEASES and the newest
// .nupkg (published from the same build that produced this app). The
// prerelease channel publishes one level down, under `<feed>/prerelease`.
export const UPDATE_FEED = MAIN_UPDATE_FEED;

export function updateFeedFor(channel: UpdateChannel): string {
  return channelFeedUrl(channel, UPDATE_FEED);
}

export type UpdatePhase =
  | "idle"
  | "downloaded"
  | "installing"
  | "failed"
  | "updated"
  | "checking"
  | "downloading"
  | "uptodate"
  | "checkerror";

export interface UpdateState {
  phase: UpdatePhase;
  current: string;
  latest?: string;
  /** one line from the Squirrel log / feed, for `failed` and `checkerror` */
  error?: string;
  /** the feed channel the state was produced on */
  channel?: UpdateChannel;
  /** true while this is a staged rollback, not a Squirrel update */
  rollback?: boolean;
}

let state: UpdateState = {
  phase: "idle",
  current: "",
  channel: config.updateChannel,
};
let feedStarted = false;
// Set when this build can update itself (Squirrel install with Update.exe).
let updatesSupported = false;

export function canUpdate(): boolean {
  return updatesSupported;
}
let restarting = false;
let lastFeedError: string | undefined;
let manualCheck = false;
// --- Linux AppImage updater -------------------------------------------------

/**
 * An AppImage build updates itself: `process.env.APPIMAGE` is the path the
 * desktop launcher starts, and swapping that file over is a whole install.
 * Read at startup only — the env var never changes underneath a running app.
 */
function linuxUpdaterActive(): boolean {
  return process.platform === "linux" && Boolean(process.env.APPIMAGE);
}

/** The AppImage the app was launched from (the file an update swaps). */
function appimagePath(): string {
  return process.env.APPIMAGE ?? "";
}

/** The verified AppImage waiting for the user's click, if any. */
let linuxDownloaded: { version: string; file: string; path: string } | null =
  null;

/** Bumped whenever the channel changes or a rollback starts: a fetch that
 * carries a stale generation is discarded. */
let channelGen = 0;
/** A staged rollback waiting for the user's restart. */
let pendingRollback: {
  entry: ReleaseEntry;
  stageDir: string;
  nupkgPath: string;
  stubPath: string;
} | null = null;
let installTimer: NodeJS.Timeout | undefined;
let transientTimer: NodeJS.Timeout | undefined;
let checkTimer: NodeJS.Timeout | undefined;

let onChange: (() => void) | undefined;

// --- outcome marker -------------------------------------------------------

function markerPath(): string {
  return path.join(app.getPath("userData"), "update-pending.json");
}

interface Marker {
  from: string;
  to: string;
  at: number;
}

function readMarker(): Marker | null {
  try {
    const raw = JSON.parse(fs.readFileSync(markerPath(), "utf8")) as Marker;
    return raw && typeof raw.to === "string" && raw.to.trim() ? raw : null;
  } catch (_) {
    return null;
  }
}

/** Returns false when userData is not writable: the outcome report is then lost. */
function writeMarker(to: string): boolean {
  try {
    fs.mkdirSync(path.dirname(markerPath()), { recursive: true });
    fs.writeFileSync(
      markerPath(),
      JSON.stringify({ from: app.getVersion(), to, at: Date.now() }),
    );
    return true;
  } catch (e) {
    console.warn(
      "update: cannot write the pending marker —",
      String(e).slice(0, 120),
    );
    return false;
  }
}

function clearMarker(): void {
  try {
    fs.unlinkSync(markerPath());
  } catch (_) {
    /* best effort */
  }
}

// Read the pending marker once per process, before reconcileLastAttempt clears
// it. The result stays for this launch only (a normal restart starts a fresh
// process with no marker); updateRelaunchInfo() is additive for the renderer.
let relaunchCaptured = false;
let launchRelaunchInfo: UpdateRelaunchInfo = { relaunchedForUpdate: false };

function captureRelaunchInfo(): void {
  if (relaunchCaptured) return;
  relaunchCaptured = true;
  try {
    launchRelaunchInfo = relaunchInfoFromMarker(readMarker(), app.getVersion());
  } catch {
    launchRelaunchInfo = { relaunchedForUpdate: false };
  }
}

/** Capture the update marker before anything reconciles/clears it. */
export function captureUpdateRelaunch(): void {
  captureRelaunchInfo();
}

/** Launch-scoped update-relaunch signal for the preload/web client. */
export function updateRelaunchInfo(): UpdateRelaunchInfo {
  captureRelaunchInfo();
  return launchRelaunchInfo;
}

// --- Squirrel logs --------------------------------------------------------

/** `%LOCALAPPDATA%\Stoat` — where Update.exe lives and logs. */
function installRoot(): string | null {
  try {
    const exeDir = path.dirname(app.getPath("exe"));
    // Squirrel runs from %LOCALAPPDATA%\Stoat\app-1.6.14\stoat-desktop.exe; the
    // zip build is flat and must not be climbed out of (it would open Downloads)
    return /^app-/i.test(path.basename(exeDir)) ? path.dirname(exeDir) : exeDir;
  } catch (_) {
    return null;
  }
}

/**
 * Logs this app owns by location. Update.exe 2.0.1 names each log after the action
 * it ran — `Squirrel-CheckForUpdate.log`, `Squirrel-Update.log`, … — in the install
 * root; older Squirrel builds wrote a bare `Squirrel.log` there, so that is read too.
 * Shared SquirrelTemp logs are handled separately, below.
 */
function ownLogFiles(): string[] {
  const files: string[] = [];
  const root = installRoot();
  if (root) {
    try {
      for (const entry of fs.readdirSync(root)) {
        // ProcessStart is collected too: when the relaunch is what failed, its log
        // is the only place the reason exists (logRank below ranks it with Update)
        // A bare Squirrel.log is what older Squirrel builds wrote next to the app;
        // version-specific ones name the action.
        if (
          /^(?:Squirrel|Squirrel-(?:CheckForUpdate|Update|Install|ProcessStart))(?:\.\d+)?\.log$/i.test(
            entry,
          )
        )
          files.push(path.join(root, entry));
      }
    } catch (_) {
      /* best effort */
    }
  }
  return files;
}

/** Logs in the shared SquirrelTemp folder, kept only when one of the runs is ours. */
function sharedLogFiles(): string[] {
  const files: string[] = [];
  const local = process.env.LOCALAPPDATA || "";
  if (!local) return files;
  // Squirrel 2.x runs setup.exe from SquirrelTemp, so our install runs land in
  // SquirrelTemp\Squirrel-Install.log — shared with every other Squirrel 2.x app.
  // SquirrelSetup.log belongs to Squirrel 1.x apps (classic Teams) and is only opened
  // by their own "Open Setup Log" button; reading it here would show a foreign log.
  for (const name of ["Squirrel-Install.log", "Squirrel-Install.1.log"]) {
    const shared = path.join(local, "SquirrelTemp", name);
    try {
      // The whole file: Squirrel appends, so our run can be at the end.
      const text = fs.readFileSync(shared, "utf8");
      if (squirrelLogIsOurs(text)) files.push(shared);
    } catch (_) {
      /* absent or unreadable: nothing to add */
    }
  }
  return files;
}

function newestOf(files: string[]): string | null {
  let best: { file: string; mtime: number } | null = null;
  for (const file of files) {
    try {
      const st = fs.statSync(file);
      if (!best || st.mtimeMs > best.mtime) best = { file, mtime: st.mtimeMs };
    } catch (_) {
      /* best effort */
    }
  }
  return best?.file ?? null;
}

/**
 * Our own per-app log when there is one, otherwise a shared log that contains one
 * of our runs. Never ranked by mtime across both: another app writing to the
 * shared file later would otherwise make it "the newest" and be quoted or shown.
 */
function newestLog(): string | null {
  const own = ownLogFiles();
  if (own.length) {
    // Rank by what the file is about, then prefer one that holds an error, then
    // newest: Squirrel writes a healthy Squirrel-ProcessStart.log on every relaunch,
    // and a scheduled check writes a healthy CheckForUpdate log, so time alone picks
    // a file with nothing to say.
    // Squirrel rotates: Squirrel-Update.log and its .1.log are the same action, and a
    // .1.log can hold runs that the .log no longer does. One candidate per action, the
    // most recently modified file of the group, so an old error in a rotation cannot
    // outrank the current run.
    const byAction = new Map<string, { file: string; mtime: number }>();
    for (const file of own) {
      const base = path
        .basename(file)
        .replace(/\.\d+\.log$/i, ".log")
        .toLowerCase();
      let mtime = 0;
      try {
        mtime = fs.statSync(file).mtimeMs;
      } catch (_) {
        /* unreadable */
      }
      const current = byAction.get(base);
      if (!current || mtime > current.mtime)
        byAction.set(base, { file, mtime });
    }
    const chosen = pickLog(
      [...byAction.values()].map(({ file, mtime }) => {
        let hasError = false;
        try {
          // The LAST section: an error from an old relaunch must not keep the file
          // "interesting" for ever.
          hasError = hasErrorLine(lastSection(fs.readFileSync(file, "utf8")));
        } catch (_) {
          /* unreadable: not a candidate for an error */
        }
        return { file, rank: logRank(file), mtime, hasError };
      }),
    );
    if (chosen) return chosen.file;
  }
  return newestOf(sharedLogFiles());
}

function isSharedLog(file: string): boolean {
  return /[\\/]SquirrelTemp[\\/]/i.test(file);
}

/** The one line worth showing: the last error Update.exe wrote. */
function lastSquirrelError(): string | undefined {
  const file = newestLog();
  if (!file) return undefined;
  try {
    // A file in our install root is ours by location; a shared file is filtered to
    // our runs. Then the first line of the last error entry, not a stack frame.
    const fileText = fs.readFileSync(file, "utf8");
    const text = isSharedLog(file) ? ourLogText(fileText) : fileText;
    const line = reasonLine(text);
    if (!line) return undefined;
    const message = parseLogLine(line).message;
    return message ? message.slice(0, 200) : undefined;
  } catch (_) {
    return undefined;
  }
}

// --- state plumbing -------------------------------------------------------

/** Push the state to every window; the web patch re-renders from it. */
function publish(next: UpdateState): void {
  // every state carries the channel it belongs to, unless the caller pinned one
  state = { channel: config.updateChannel, ...next };
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send("update:state", state);
    } catch (_) {
      /* best effort */
    }
  }
  try {
    onChange?.();
  } catch (_) {
    /* best effort */
  }
}

/** Publish something the user only needs to read, then go back to idle. */
function publishTransient(next: UpdateState, ms: number): void {
  if (transientTimer) clearTimeout(transientTimer);
  publish(next);
  transientTimer = setTimeout(() => {
    transientTimer = undefined;
    if (state.phase === next.phase) {
      publish({ phase: "idle", current: app.getVersion() });
    }
  }, ms);
}

export function updateState(): UpdateState {
  return state;
}

/**
 * Is Squirrel downloading/applying a package right now?
 *
 * Electron runs `Update.exe --update` as a child of this process, and Windows
 * kills such a child when the parent exits — quitting here leaves a truncated
 * exe in the newest app-x.y.z folder, which the launcher then starts and fails
 * to run (that is exactly how 1.6.48 ended up refusing to start).
 */
export function isInstallingUpdate(): boolean {
  // only the download/apply phase: "installing" is the restart into an
  // already-installed build, where nothing is writing files
  return state.phase === "downloading";
}

/**
 * A staged rollback owns the screen while it downloads and while its restart
 * is pending. Squirrel's feed updater knows nothing about it, so its events
 * and background checks must not replace those phases with feed state.
 */
function rollbackPending(): boolean {
  return (
    state.rollback === true &&
    (state.phase === "downloading" ||
      state.phase === "downloaded" ||
      state.phase === "installing" ||
      state.phase === "failed")
  );
}

let onQuitReady: (() => void) | undefined;

/** Called by main so a held quit can resume once the install has finished. */
export function whenInstallSettles(cb: () => void): void {
  onQuitReady = cb;
}

function installSettled(): void {
  const cb = onQuitReady;
  onQuitReady = undefined;
  try {
    cb?.();
  } catch (_) {
    /* best effort */
  }
}

export function updateLastError(): string | undefined {
  return lastFeedError;
}

/** Numeric comparison of the first three semver components (tags may have `v`). */
function parts(v: string): number[] {
  return String(v)
    .replace(/^v/i, "")
    .split(/[.+-]/)
    .slice(0, 3)
    .map((n) => parseInt(n, 10) || 0);
}

export function isNewer(latest: string, current: string): boolean {
  const a = parts(latest);
  const b = parts(current);
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

/**
 * Versions Squirrel considers installed.
 *
 * `app-<version>` folders are created before extraction and only registered in
 * `packages/RELEASES` when the install finished, so the folder list alone can
 * offer a restart into a half-written build. Squirrel's own list wins; the folder
 * scan is only the fallback for when that file is missing.
 */
function installedVersions(): string[] {
  const root = installRoot();
  if (!root) return [];
  try {
    const releases = fs.readFileSync(
      path.join(root, "packages", "RELEASES"),
      "utf8",
    );
    const fromReleases = releases
      .split(/\r?\n/)
      .map((line) => /-(\d+(?:\.\d+){1,3})-full\.nupkg/i.exec(line)?.[1] || "")
      .filter(Boolean);
    if (fromReleases.length) return fromReleases;
  } catch (_) {
    /* no packages/RELEASES: fall back to the folder scan */
  }
  try {
    return fs
      .readdirSync(root)
      .filter((entry) => /^app-/i.test(entry))
      .map((entry) => entry.slice(4).trim())
      .filter(Boolean);
  } catch (_) {
    /* best effort */
  }
  return [];
}

/**
 * A build newer than the running one is already installed. Squirrel compares the
 * feed against the newest *installed* version, so in this state every check says
 * "up to date" while the user is running an old process (a taskbar pin or a
 * shortcut pointing at app-1.6.14\stoat-desktop.exe does this after one update).
 * The only thing missing is a restart.
 */
function pendingInstalled(): string | null {
  let newest: string | null = null;
  for (const version of installedVersions()) {
    if (!newest || isNewer(version, newest)) newest = version;
  }
  return newest && isNewer(newest, app.getVersion()) ? newest : null;
}

/**
 * Did the restart we started before quitting actually happen? A marker means
 * "we asked to come back on X"; only running exactly X counts as applied. Still
 * running an older version means an upgrade restart failed; still running a
 * newer one means a rollback restart failed — either way the files are usually
 * already installed, so the fix is a restart.
 */
function reconcileLastAttempt(): void {
  const marker = readMarker();
  if (!marker) {
    const installed = pendingInstalled();
    if (installed) {
      publish({
        phase: "downloaded",
        current: app.getVersion(),
        latest: installed,
      });
    }
    return;
  }
  const current = app.getVersion();
  if (pendingMarkerStatus(marker, current) === "applied") {
    publish({ phase: "updated", current, latest: marker.to });
    clearMarker();
    return;
  }
  publish({
    phase: "failed",
    current,
    latest: marker.to,
    error:
      lastSquirrelError() || "the app did not restart into the new version",
  });
  clearMarker();
}

/** The Squirrel log, or the install folder when there is none. */
export function openUpdateLog(): void {
  const file = newestLog();
  if (file) {
    // A shared file can hold another app's runs; show our runs only, from a copy
    // in our own folder, rather than the raw file.
    if (isSharedLog(file)) {
      try {
        const copy = path.join(app.getPath("userData"), "squirrel-last.log");
        fs.writeFileSync(copy, ourLogText(fs.readFileSync(file, "utf8")));
        void shell.openPath(copy);
        return;
      } catch (_) {
        /* fall through and open the raw file rather than nothing */
      }
    }
    void shell.openPath(file);
    return;
  }
  const root = installRoot();
  if (root) void shell.openPath(root);
}

// --- installing -----------------------------------------------------------

/** Back out of "installing" — the overlay must never be a dead end. */
function revertToFailed(reason: string, target?: string): void {
  if (installTimer) {
    clearTimeout(installTimer);
    installTimer = undefined;
  }
  restarting = false;
  cancelQuit();
  const latest = String(target || state.latest || "").trim();
  publish({
    phase: "failed",
    current: app.getVersion(),
    latest,
    error: reason.slice(0, 200),
  });
}

/** If the quit has not happened after this long, it is not going to. */
function armInstallTimeout(target?: string): void {
  if (installTimer) clearTimeout(installTimer);
  installTimer = setTimeout(() => {
    installTimer = undefined;
    if (state.phase !== "installing") return;
    revertToFailed(
      "the app did not restart — the update is on disk, so click Retry to restart into it",
      target,
    );
  }, 10000);
}

/**
 * Restart into the version that is already installed. `Update.exe` resolves the
 * current install (the shim already points at it), so this works even when the
 * feed has nothing left to offer.
 */
function relaunchInstalled(target?: string): void {
  if (restarting) return;
  const root = installRoot();
  const updateExe = root ? path.join(root, "Update.exe") : "";
  const exeName = path.basename(process.execPath);

  if (!updateExe || !fs.existsSync(updateExe)) {
    // a zip build has no Squirrel and no updater configured: nothing to do
    return;
  }

  restarting = true;
  const latest = String(target || state.latest || "").trim();
  if (latest) writeMarker(latest);
  publish({ phase: "installing", current: app.getVersion(), latest });
  armInstallTimeout(latest);

  // let the "installing" overlay paint before the window goes away: quitting in
  // the same tick as the publish means the user never sees it
  setTimeout(() => {
    beginQuit();
    // Electron starts a helper for this straight away; it waits for us to exit
    // and then runs `Update.exe --processStart`, so the new build comes up by
    // itself.
    app.relaunch({ execPath: updateExe, args: ["--processStart", exeName] });

    // Quit the normal way (1.6.15 did exactly this and it worked): the quit flag
    // is already set, so the close handler really closes the window,
    // window-all-closed fires, and the before-quit/will-quit chain runs. Relying
    // on a timer alone is what made 1.6.16 open the new build only when the user
    // closed Stoat by hand — the app never exited on its own.
    app.quit();

    // last resort, deliberately NOT unref'd: if some handler stalls the quit, die
    // anyway so the waiting relaunch helper can start the new version
    setTimeout(() => app.exit(0), 2000);
  }, 1200);
}

/** Click on the button: restart into the new build (no confirmation). */
export async function restartForUpdate(): Promise<void> {
  if (state.phase === "downloaded" || state.phase === "failed") {
    if (state.rollback && pendingRollback) {
      // the older build is staged in a folder, not applied by Squirrel yet:
      // commit it, and the restart below brings it up
      await commitRollback();
      return;
    }
    if (linuxUpdaterActive()) {
      await installLinuxUpdate();
      return;
    }
    // `update-downloaded` fires only after Squirrel applied the package, so the
    // build is already on disk and a restart is the whole job
    relaunchInstalled(state.latest);
    return;
  }
  if (state.phase === "checkerror") openUpdateLog();
}

/** Tray "Check for updates…": say something whatever the outcome. */
export async function checkNow(): Promise<void> {
  if (state.phase === "downloaded" || state.phase === "installing") return;
  if (rollbackPending()) return;
  if (linuxUpdaterActive()) {
    await checkLinuxFeed(true);
    return;
  }
  const installed = pendingInstalled();
  if (installed) {
    publish({
      phase: "downloaded",
      current: app.getVersion(),
      latest: installed,
    });
    return;
  }
  if (process.platform === "win32") {
    if (state.phase === "downloading") return;
    // the feed answers first: a manual check is also the moment a rolled-back
    // feed is noticed. A fetch error must not hide the manual check — the
    // fall-through reports it exactly the way it does today.
    let older: ReleaseEntry | null = null;
    try {
      const entries = await fetchReleaseEntries(resolveFeed());
      const latest = latestRelease(entries);
      if (
        latest &&
        releaseRelation(app.getVersion(), latest.version) === "rollback"
      ) {
        older = latest;
      }
    } catch (_) {
      older = null;
    }
    if (older) {
      void beginRollback(
        older,
        config.updateChannel,
        resolveFeed(),
        ++channelGen,
      );
      return;
    }
    manualCheck = true;
    lastFeedError = undefined;
    publish({ phase: "checking", current: app.getVersion() });
    // The outcome arrives as 'update-not-available', 'update-downloaded' or
    // 'error'; Electron's Windows updater does not throw from here. If none of
    // them ever arrives, do not leave the pill sitting on "checking".
    autoUpdater.checkForUpdates();
    if (checkTimer) clearTimeout(checkTimer);
    checkTimer = setTimeout(() => {
      checkTimer = undefined;
      if (!manualCheck) return;
      manualCheck = false;
      publish({ phase: "idle", current: app.getVersion() });
    }, 30000);
    return;
  }
  // other platforms: nothing is published for them, so there is nothing to ask
}

// --- channels and staged rollback ----------------------------------------

/** ~3s after startup: a feed whose newest package is older than the running
 * build means this install should roll back. Best effort — the feed updater
 * reports a dead feed on its own schedule. */
function scheduleRollbackProbe(): void {
  setTimeout(() => {
    void probeRollback();
  }, 3000);
}

async function probeRollback(): Promise<void> {
  if (!updatesSupported) return;
  if (
    rollbackPending() ||
    state.phase === "downloading" ||
    state.phase === "downloaded" ||
    state.phase === "installing"
  ) {
    return; // an update, or its restart, is already pending
  }
  let entries: ReleaseEntry[];
  try {
    entries = await fetchReleaseEntries(resolveFeed());
  } catch (_) {
    return;
  }
  const latest = latestRelease(entries);
  if (!latest) return;
  if (releaseRelation(app.getVersion(), latest.version) !== "rollback") {
    return;
  }
  void beginRollback(latest, config.updateChannel, resolveFeed(), ++channelGen);
}

async function beginRollback(
  target: ReleaseEntry,
  channel: UpdateChannel,
  feedUrl: string,
  generation: number,
): Promise<void> {
  pendingRollback = null;
  // no `latest` here: the pill reads "Downloading…" until staging finishes
  publish({
    phase: "downloading",
    current: app.getVersion(),
    channel,
    rollback: true,
  });
  let stagePath: string | null = null;
  try {
    const root = installRoot();
    if (!root) throw new Error("rollback: no install root next to the exe");
    const downloadDir = path.join(app.getPath("userData"), "rollback-download");
    const download = await downloadPackage({
      url: `${feedUrl.replace(/\/+$/, "")}/${target.filename}`,
      destDir: downloadDir,
      filename: target.filename,
      size: target.size,
      sha1: target.sha1,
    });
    if (generation !== channelGen || config.updateChannel !== channel) {
      // the channel moved underneath this download: nothing staged
      await fs.promises.rm(download.path, { force: true }).catch(() => {});
      return;
    }
    stagePath = path.join(root, `.stoat-rollback-app-${target.version}`);
    await fs.promises.rm(stagePath, { recursive: true, force: true });
    const stubPath = path.join(downloadDir, "stoat-desktop_ExecutionStub.exe");
    await extractNupkg(download.path, stagePath, stubPath);
    if (generation !== channelGen || config.updateChannel !== channel) {
      await fs.promises
        .rm(stagePath, { recursive: true, force: true })
        .catch(() => {});
      await fs.promises.rm(download.path, { force: true }).catch(() => {});
      return;
    }
    pendingRollback = {
      entry: target,
      stageDir: stagePath,
      nupkgPath: download.path,
      stubPath,
    };
    publish({
      phase: "downloaded",
      current: app.getVersion(),
      latest: target.version,
      channel,
      rollback: true,
    });
  } catch (e) {
    const message = String(e).slice(0, 160);
    console.warn("update: rollback staging failed —", message);
    const staged = pendingRollback;
    pendingRollback = null;
    try {
      if (staged) fs.rmSync(staged.stageDir, { recursive: true, force: true });
      else if (stagePath)
        fs.rmSync(stagePath, { recursive: true, force: true });
    } catch (_) {
      /* best effort */
    }
    publishTransient(
      { phase: "checkerror", current: app.getVersion(), error: message },
      10000,
    );
  }
}

/** The restart button on a staged rollback: swap the stage folder in, rewrite
 * packages/RELEASES, then relaunch through Update.exe like any other update. */
async function commitRollback(): Promise<void> {
  const pending = pendingRollback;
  if (!pending) return;
  try {
    commitRollbackStage({
      rootDir: installRoot() ?? "",
      stageDir: pending.stageDir,
      entry: pending.entry,
      nupkgPath: pending.nupkgPath,
      stubPath: pending.stubPath,
      stubName: path.basename(process.execPath),
    });
  } catch (e) {
    // keep pendingRollback so the failed pill's Retry can finish an idempotent
    // commit after the filesystem problem (locked file, disk full) is fixed
    publish({
      phase: "failed",
      current: app.getVersion(),
      latest: pending.entry.version,
      rollback: true,
      error: String(e).slice(0, 200),
    });
    return;
  }
  pendingRollback = null;
  relaunchInstalled(pending.entry.version);
}

export interface SetChannelResult {
  channel: UpdateChannel;
  current: string;
  latest?: string;
  relation?: "same" | "upgrade" | "rollback" | "none" | "error";
  error?: string;
}

export async function setChannel(raw: string): Promise<SetChannelResult> {
  const next = normalizeChannel(raw);
  const current = app.getVersion();
  if (!updatesSupported) {
    return {
      channel: config.updateChannel,
      current,
      relation: "error",
      error: "Updates are not supported on this build",
    };
  }
  if (
    state.phase === "downloading" ||
    state.phase === "installing" ||
    state.phase === "downloaded"
  ) {
    return {
      channel: config.updateChannel,
      current,
      relation: "error",
      error: "Finish the current update first",
    };
  }
  if (next === config.updateChannel) {
    return { channel: next, current, relation: "same" };
  }
  // the old channel's staging is stale: drop it before anything else
  const stale = pendingRollback;
  pendingRollback = null;
  if (stale) {
    try {
      fs.rmSync(stale.stageDir, { recursive: true, force: true });
    } catch (_) {
      /* best effort */
    }
  }
  const generation = ++channelGen;
  config.updateChannel = next;
  if (transientTimer) {
    clearTimeout(transientTimer);
    transientTimer = undefined;
  }
  if (checkTimer) {
    clearTimeout(checkTimer);
    checkTimer = undefined;
  }
  manualCheck = false;
  lastFeedError = undefined;
  if (linuxUpdaterActive()) {
    return setLinuxChannel(next);
  }
  try {
    autoUpdater.setFeedURL({ url: resolveFeed() });
  } catch (e) {
    const message = String(e).slice(0, 160);
    lastFeedError = message;
    publishTransient({ phase: "checkerror", current, error: message }, 10000);
    return { channel: next, current, relation: "error", error: message };
  }
  let entries: ReleaseEntry[];
  try {
    entries = await fetchReleaseEntries(resolveFeed());
  } catch (e) {
    const message = String(e).slice(0, 160);
    lastFeedError = message;
    publishTransient({ phase: "checkerror", current, error: message }, 10000);
    return { channel: next, current, relation: "error", error: message };
  }
  const target = latestRelease(entries);
  if (!target) return { channel: next, current, relation: "none" };
  const relation = releaseRelation(current, target.version);
  if (relation === "same") {
    publishTransient({ phase: "uptodate", current, channel: next }, 6000);
    return { channel: next, current, latest: target.version, relation };
  }
  if (relation === "upgrade") {
    // the feed updater will pick the package up; say "checking" meanwhile
    manualCheck = true;
    publish({ phase: "checking", current, channel: next });
    autoUpdater.checkForUpdates();
    if (checkTimer) clearTimeout(checkTimer);
    checkTimer = setTimeout(() => {
      checkTimer = undefined;
      if (!manualCheck) return;
      manualCheck = false;
      publish({ phase: "idle", current: app.getVersion() });
    }, 30000);
    return { channel: next, current, latest: target.version, relation };
  }
  void beginRollback(target, next, resolveFeed(), generation);
  return {
    channel: next,
    current,
    latest: target.version,
    relation: "rollback",
  };
}

export function registerUpdateIpc(): void {
  ipcMain.handle("update:openLog", () => openUpdateLog());
  ipcMain.handle("update:state", () => updateState());
  ipcMain.handle("update:relaunchInfo", () => updateRelaunchInfo());
  ipcMain.handle("update:restart", () => restartForUpdate());
  ipcMain.handle("update:check", () => checkNow());
  ipcMain.handle("update:channel", () => ({
    channel: normalizeChannel(config.updateChannel),
    supported: updatesSupported,
  }));
  ipcMain.handle("update:setChannel", (_event, raw: unknown) =>
    setChannel(String(raw ?? "")),
  );
}

// --- Linux AppImage feed ---------------------------------------------------

/**
 * An AppImage build updates itself: checks run off `linux/latest.json` instead
 * of Squirrel events, and an install is a verified file swap under
 * `process.env.APPIMAGE` — no Update.exe, no app- folders.
 */
function startLinuxUpdateChecks(): void {
  const current = app.getVersion();
  const userDataDir = app.getPath("userData");
  const marker = readPendingMarker(userDataDir);
  const status = pendingMarkerStatus(marker, current);
  if (status === "applied" && marker) {
    // We came back on the version the marker asked for. Confirm the new build
    // actually starts before clearing the marker: a window must load (or focus)
    // within 60 s, or the sick build is rolled back from the `.prev`.
    scheduleHealthConfirm(marker.to);
  } else if (status === "failed") {
    // We came back on something else — the restart did not land on the marked
    // version. Restore the previous AppImage over this one and say so.
    void rollbackInstalledUpdate({
      appimagePath: appimagePath(),
      userDataDir,
    }).then((result) => {
      if (result.ok) {
        console.info(
          "update: restored the previous AppImage after an unconfirmed update",
        );
      } else {
        console.warn("update: linux rollback —", result.error);
      }
      publish({
        phase: "failed",
        current,
        latest: marker?.to,
        error: result.ok
          ? "the update did not start cleanly — the previous AppImage was restored"
          : "the update did not start cleanly, and no previous AppImage was kept",
      });
    });
  }
  const check = () => {
    void checkLinuxFeed(false);
  };
  setTimeout(check, 10000);
  // every 6 hours: an AppImage check is one small json GET. (The Windows feed
  // checks every 5 minutes because every check spawns Update.exe and appends
  // to a log Squirrel never trims.)
  setInterval(check, 6 * 60 * 60 * 1000);
}

/** The first start of a freshly installed AppImage: healthy within 60 s? */
function scheduleHealthConfirm(target: string): void {
  let settled = false;
  const watched: BrowserWindow[] = [];

  /** Drop every watch: whichever path settles, the next launch starts clean. */
  const stopWatching = () => {
    app.off("browser-window-created", onCreated);
    app.off("browser-window-focus", confirm);
    for (const win of watched) {
      if (win.isDestroyed()) continue;
      win.webContents.off("did-finish-load", confirm);
    }
  };

  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    stopWatching();
    void rollbackInstalledUpdate({
      appimagePath: appimagePath(),
      userDataDir: app.getPath("userData"),
    }).then((result) => {
      if (!result.ok)
        console.warn("update: linux health confirm —", result.error);
      publish({
        phase: "failed",
        current: app.getVersion(),
        latest: target,
        error:
          "the update did not start cleanly — the previous AppImage was restored",
      });
    });
  }, 60000);

  /** A window that actually loaded is healthy too — not only a focused one. */
  const confirm = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    stopWatching();
    void confirmInstalledUpdate({
      appimagePath: appimagePath(),
      userDataDir: app.getPath("userData"),
    });
    publish({ phase: "updated", current: app.getVersion(), latest: target });
  };
  const onCreated = (_event: unknown, win: BrowserWindow) => {
    watched.push(win);
    win.webContents.once("did-finish-load", confirm);
  };
  app.on("browser-window-created", onCreated);
  app.once("browser-window-focus", confirm);
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    watched.push(win);
    win.webContents.once("did-finish-load", confirm);
  }
}

/** One check: fetch the channel's feed json, compare, download when newer. */
async function checkLinuxFeed(manual: boolean): Promise<void> {
  if (
    state.phase === "downloading" ||
    state.phase === "installing" ||
    state.phase === "downloaded"
  )
    return;
  if (manual) {
    lastFeedError = undefined;
    publish({ phase: "checking", current: app.getVersion() });
  }
  const jsonUrl = linuxFeedJson(config.updateChannel);
  let feed: LinuxFeed;
  try {
    feed = await fetchLinuxFeed(jsonUrl);
  } catch (e) {
    const message = String(e).slice(0, 160);
    lastFeedError = message;
    console.warn("update: linux feed error —", message);
    if (manual) {
      publishTransient(
        { phase: "checkerror", current: app.getVersion(), error: message },
        10000,
      );
    }
    return;
  }
  const relation = releaseRelation(app.getVersion(), feed.version);
  if (relation === "upgrade") {
    await linuxDownload(feed);
    return;
  }
  if (relation === "rollback") {
    console.info(
      `update: linux feed offers ${feed.version} — older than ${app.getVersion()}, not downgrading`,
    );
  }
  if (!manual) {
    try {
      onChange?.();
    } catch (_) {
      /* best effort */
    }
    return;
  }
  publishTransient({ phase: "uptodate", current: app.getVersion() }, 6000);
}

/**
 * The whole-transfer bound on an AppImage pull: a feed server that answers 200
 * and then stalls would otherwise hold the "downloading" pill forever. The
 * abort keeps the `.part`, so the next check resumes from where it stopped.
 */
export const LINUX_DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;

/** Pull the declared AppImage down, verified, ready for the user's click. */
async function linuxDownload(feed: LinuxFeed): Promise<void> {
  publish({ phase: "downloading", current: app.getVersion() });
  try {
    const result = await downloadAppImage({
      url: linuxDownloadUrl(linuxFeedJson(config.updateChannel), feed.file),
      destDir: path.join(app.getPath("userData"), "update-download"),
      filename: feed.file,
      size: feed.size,
      sha256: feed.sha256,
      timeoutMs: LINUX_DOWNLOAD_TIMEOUT_MS,
    });
    linuxDownloaded = {
      version: feed.version,
      file: feed.file,
      path: result.path,
    };
    lastFeedError = undefined;
    publish({
      phase: "downloaded",
      current: app.getVersion(),
      latest: feed.version,
    });
    installSettled();
  } catch (e) {
    const message = String(e).slice(0, 160);
    lastFeedError = message;
    console.warn("update: linux AppImage download failed —", message);
    publishTransient(
      { phase: "checkerror", current: app.getVersion(), error: message },
      10000,
    );
    installSettled();
  }
}

/** The click on a downloaded AppImage: swap it over, relaunch, quit. */
async function installLinuxUpdate(): Promise<void> {
  if (restarting) return;
  const downloaded = linuxDownloaded;
  const appimage = appimagePath();
  if (!downloaded) {
    // nothing staged in this process (a failed restart, or a rollback):
    // re-check the feed so the download happens again
    await checkLinuxFeed(true);
    return;
  }
  if (!appimage) {
    publish({
      phase: "failed",
      current: app.getVersion(),
      latest: downloaded.version,
      error: "no AppImage path to swap over — relaunch manually",
    });
    return;
  }
  restarting = true;
  publish({
    phase: "installing",
    current: app.getVersion(),
    latest: downloaded.version,
  });
  armInstallTimeout(downloaded.version);
  try {
    await installAppImage({
      appimagePath: appimage,
      downloadedPath: downloaded.path,
      userDataDir: app.getPath("userData"),
      from: app.getVersion(),
      to: downloaded.version,
    });
  } catch (e) {
    // the swap failed (read-only directory, disk full): stay failed and keep
    // linuxDownloaded so Retry can re-attempt the swap
    restarting = false;
    publish({
      phase: "failed",
      current: app.getVersion(),
      latest: downloaded.version,
      error: String(e).slice(0, 200),
    });
    installSettled();
    return;
  }
  // let the "installing" overlay paint before the window goes away: quitting in
  // the same tick as the publish means the user never sees it
  setTimeout(() => {
    beginQuit();
    // The new AppImage is a fresh executable: spawn it detached so it outlives
    // this process (an exec of it would replace this image), then quit. Its
    // first start confirms the update — or rolls the `.prev` back. The flag
    // says so in its argv: this process is still quitting and holds the
    // single-instance lock for another second or two, and the new build needs
    // to retry that lock rather than quit when it loses.
    const child = spawn(appimage, [UPDATE_RELAUNCH_FLAG], {
      detached: true,
      stdio: "ignore",
    });
    // a spawn that fails right away (ENOENT, EACCES) emits "error" on the
    // child — without a handler it would surface as an uncaught error during
    // the quit
    child.on("error", (err) =>
      console.warn("update: could not launch the new AppImage —", err),
    );
    child.unref();
    app.quit();
    // last resort, deliberately NOT unref'd: if some handler stalls the quit,
    // die anyway so the waiting new build comes up
    setTimeout(() => app.exit(0), 2000);
  }, 1200);
}

/** The channel switch: the new channel's feed json decides the pill. */
async function setLinuxChannel(next: UpdateChannel): Promise<SetChannelResult> {
  const current = app.getVersion();
  let feed: LinuxFeed;
  try {
    feed = await fetchLinuxFeed(linuxFeedJson(next), {
      timeoutMs: 8000,
    });
  } catch (e) {
    const message = String(e).slice(0, 160);
    lastFeedError = message;
    publishTransient({ phase: "checkerror", current, error: message }, 10000);
    return { channel: next, current, relation: "error", error: message };
  }
  const relation = releaseRelation(current, feed.version);
  if (relation === "same") {
    publishTransient({ phase: "uptodate", current, channel: next }, 6000);
    return { channel: next, current, latest: feed.version, relation };
  }
  if (relation === "upgrade") {
    await linuxDownload(feed);
    return { channel: next, current, latest: feed.version, relation };
  }
  // the feed offers an older build: an AppImage never downgrades, say "up to date"
  publishTransient({ phase: "uptodate", current, channel: next }, 6000);
  return { channel: next, current, latest: feed.version, relation: "rollback" };
}

// --- Windows feed ---------------------------------------------------------

function resolveFeed(): string {
  return resolveFeedUrl(
    app.commandLine.getSwitchValue("updater-feed"),
    updateFeedFor(config.updateChannel),
  );
}

/**
 * The Linux feed json for a channel: the un-channelized feed base — the
 * `--updater-feed` override verbatim, or the main feed — with
 * `/linux[/prerelease]/latest.json` appended. resolveFeed() must NOT be used
 * here: on the prerelease channel it already ends in `/prerelease`, which
 * would double the suffix.
 */
function linuxFeedJson(channel: UpdateChannel): string {
  return linuxFeedJsonUrl(
    resolveFeedUrl(
      app.commandLine.getSwitchValue("updater-feed"),
      MAIN_UPDATE_FEED,
    ),
    channel,
  );
}

function startFeedUpdater(): void {
  if (feedStarted) return;
  feedStarted = true;
  try {
    autoUpdater.setFeedURL({ url: resolveFeed() });
  } catch (e) {
    lastFeedError = String(e).slice(0, 160);
    console.warn("update: cannot set feed", lastFeedError);
    return;
  }

  autoUpdater.on("error", (e) => {
    const full = String((e && e.message) || e);
    const message = full.slice(0, 160);
    console.warn("update: feed error —", message);
    // A check that lands while Squirrel is downloading is refused with "already
    // running". That is not a failure: the real download carries on. Test the
    // whole message, not the 160-character copy.
    if (/already running|already in progress/i.test(full)) {
      if (state.phase === "checking") {
        manualCheck = false;
        publish({ phase: "idle", current: app.getVersion() });
      }
      return;
    }
    lastFeedError = message;
    if (rollbackPending()) {
      // the staged rollback owns the screen; keep its phases and record the
      // feed failure in the tray only
      try {
        onChange?.();
      } catch (_) {
        /* best effort */
      }
      return;
    }
    if (state.phase === "installing") {
      revertToFailed(`feed: ${message}`);
      return;
    }
    // A download that fails used to leave the pill and the tray on
    // "Downloading…" for the rest of the session (and the manual check was
    // refused in that phase). Any failure now leaves it.
    const wasDownloading = state.phase === "downloading";
    if (wasDownloading) {
      if (checkTimer) {
        clearTimeout(checkTimer);
        checkTimer = undefined;
      }
      publishTransient(
        { phase: "checkerror", current: app.getVersion(), error: message },
        10000,
      );
      installSettled(); // the phase has changed; release a held quit
      return;
    }
    if (manualCheck) {
      manualCheck = false;
      publishTransient(
        { phase: "checkerror", current: app.getVersion(), error: message },
        10000,
      );
      return;
    }
    // background failure: keep it visible in the tray, do not shout on screen
    try {
      onChange?.();
    } catch (_) {
      /* best effort */
    }
  });

  autoUpdater.on("update-downloaded", (_ev, _notes, version) => {
    // a staged rollback downloads its own package; Squirrel finishing one is
    // not it
    if (rollbackPending()) {
      installSettled();
      return;
    }
    const latest = String(version || "").trim() || undefined;
    manualCheck = false;
    lastFeedError = undefined;
    publish({
      phase: "downloaded",
      current: app.getVersion(),
      latest,
    });
    installSettled();
  });

  // Squirrel downloads before it reports anything else; without this the 30 s
  // "checking" timeout would quietly return the pill to idle mid-download, and a
  // second manual click would collide with the running Update.exe.
  autoUpdater.on("update-available", () => {
    if (rollbackPending()) return;
    if (checkTimer) {
      clearTimeout(checkTimer);
      checkTimer = undefined;
    }
    manualCheck = false;
    // No version here: Squirrel's Windows event carries none, and reusing the
    // previous state's target showed a stale number ("Downloading 1.6.29" while
    // 1.6.31 arrives). The name appears when update-downloaded reports it.
    publish({ phase: "downloading", current: app.getVersion() });
  });

  autoUpdater.on("update-not-available", () => {
    // the feed answered: whatever failed before is over
    lastFeedError = undefined;
    if (rollbackPending()) return;
    const installed = pendingInstalled();
    if (installed) {
      manualCheck = false;
      publish({
        phase: "downloaded",
        current: app.getVersion(),
        latest: installed,
      });
      return;
    }
    if (!manualCheck) {
      try {
        onChange?.();
      } catch (_) {
        /* best effort */
      }
      return;
    }
    manualCheck = false;
    publishTransient({ phase: "uptodate", current: app.getVersion() }, 6000);
  });

  const check = () => {
    // never run a check while a restart is pending: Squirrel allows one Update.exe
    // at a time and a refused --processStart would close the app without relaunching
    if (
      state.phase === "installing" ||
      state.phase === "downloaded" ||
      state.phase === "downloading" || // one Update.exe at a time
      rollbackPending()
    ) {
      return;
    }
    // failures arrive as 'error' events (handled above), not as exceptions
    autoUpdater.checkForUpdates();
  };
  setTimeout(check, 10000);
  // every 5 minutes, not every 6 hours: waiting six hours looked like "no
  // updates until you restart", and 15 minutes still left the app blind for a
  // quarter of an hour at a time. A check is a small RELEASES request; the
  // package is only downloaded when it is actually newer.
  setInterval(check, 5 * 60 * 1000);
  // and when the window comes back to the foreground, so a long-running app
  // notices a release shortly after you look at it — throttled to once a
  // minute, because every check starts Update.exe and appends to a log
  // Squirrel never trims
  let lastFocusCheck = 0;
  try {
    app.on("browser-window-focus", () => {
      const now = Date.now();
      if (now - lastFocusCheck < 60 * 1000) return;
      lastFocusCheck = now;
      check();
    });
  } catch (_) {
    /* best effort */
  }
}

/** Windows Squirrel install: the feed. Every other build: no updates. */
export function startUpdateChecks(onChangeCallback?: () => void): void {
  onChange = onChangeCallback;
  // Capture before reconcileLastAttempt() clears update-pending.json.
  captureRelaunchInfo();

  if (process.platform === "win32") {
    // The Squirrel package has Update.exe next to the app- folders; the portable
    // zip does not, and every check there fails with "Can not find Squirrel",
    // leaving a permanent error in the tray. Treat it like another platform.
    const root = installRoot();
    if (root && fs.existsSync(path.join(root, "Update.exe"))) {
      updatesSupported = true;
      // Squirrel 2.0.1's StubExecutable starts the highest-numbered app-*
      // folder and reads no marker; the rollback holds once the older build's
      // first start (Update.exe --processStart reading RELEASES) removes the
      // newer folders, and that cleanup is best-effort. Markers are only for
      // this sweep. Verify no newer app-* folder remains (bounded retries,
      // loud log if it persists) instead of silently swallowing failures.
      try {
        const currentAppDirName = path.basename(
          path.dirname(app.getPath("exe")),
        );
        verifyRollbackCleanup(root, currentAppDirName).catch((e) => {
          console.error(
            "update: rollback cleanup verification failed —",
            e instanceof Error ? e.message : String(e),
          );
        });
      } catch (e) {
        console.error(
          "update: rollback cleanup failed —",
          e instanceof Error ? e.message : String(e),
        );
      }
      // Only a build that can act on the marker reconciles it: a zip copy shares
      // the profile folder, and reporting (then clearing) the installed app's
      // pending update there turned a red pill into an unhandled updater error.
      try {
        reconcileLastAttempt();
      } catch (_) {
        /* best effort */
      }
      startFeedUpdater();
      scheduleRollbackProbe();
      return;
    }
    console.info(
      "update: no Update.exe in",
      root || "(unknown)",
      "- portable build, updates are off",
    );
    return;
  }
  if (linuxUpdaterActive()) {
    // An AppImage build updates itself: latest.json for the channel, and a
    // verified file swap under process.env.APPIMAGE is the whole install.
    updatesSupported = true;
    startLinuxUpdateChecks();
    return;
  }
  // Every other build: nothing is published for it, so announcing a release
  // would send the user to a page with nothing they can install.
  console.info("update: no updates are published for this platform");
}
