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
import fs from "node:fs";
import path from "node:path";

import { BrowserWindow, app, autoUpdater, ipcMain, shell } from "electron";

import { beginQuit, cancelQuit } from "./quitState";
import {
  hasErrorLine,
  ourLogText,
  pickLog,
  squirrelLogIsOurs,
} from "./squirrelLog";

// Self-hosted Squirrel feed: the directory that holds RELEASES and the newest
// .nupkg (published from the same build that produced this app).
export const UPDATE_FEED =
  "https://discord.boukouro.com/stoat-assets/stoat-updates";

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
}

let state: UpdateState = { phase: "idle", current: "" };
let feedStarted = false;
// Set when this build can update itself (Squirrel install with Update.exe).
let updatesSupported = false;

export function canUpdate(): boolean {
  return updatesSupported;
}
let restarting = false;
let lastFeedError: string | undefined;
let manualCheck = false;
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
    return raw && raw.to ? raw : null;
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
 * Update.exe 2.0.1 names its log after the action it ran —
 * `Squirrel-CheckForUpdate.log`, `Squirrel-Update.log`, … — all in the install
 * root. Older Squirrel builds wrote `Squirrel.log` next to the app or in
 * SquirrelTemp, so those are kept as fallbacks.
 */
/** Logs this app owns by location: Update.exe's own files in the install root. */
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
          /^(?:Squirrel\.log|Squirrel-(?:CheckForUpdate|Update|Install|ProcessStart)[^.]*\.log)$/i.test(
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
  for (const name of ["SquirrelSetup.log", "Squirrel.log"]) {
    const shared = path.join(local, "SquirrelTemp", name);
    try {
      // The whole file, not its head: Squirrel appends, so our run can be at the
      // end after kilobytes of another app's installs.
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
/** Update/Install logs explain a failed restart; a routine check must not win. */
function logRank(file: string): number {
  const name = path.basename(file).toLowerCase();
  // ProcessStart is Update.exe relaunching the app: when that is what failed, its log
  // is the only place the reason exists.
  if (
    name.includes("-update") ||
    name.includes("-install") ||
    name.includes("-processstart")
  )
    return 0;
  if (name === "squirrel.log") return 1;
  return 2; // Squirrel-CheckForUpdate.log — runs every 15 min, rarely the reason
}

function newestLog(): string | null {
  const own = ownLogFiles();
  if (own.length) {
    // Rank by what the file is about, then prefer one that holds an error, then
    // newest: Squirrel writes a healthy Squirrel-ProcessStart.log on every relaunch,
    // and a scheduled check writes a healthy CheckForUpdate log, so time alone picks
    // a file with nothing to say.
    const chosen = pickLog(
      own.map((file) => {
        let mtime = 0;
        let hasError = false;
        try {
          const st = fs.statSync(file);
          mtime = st.mtimeMs;
          const text = fs.readFileSync(file, "utf8");
          hasError = hasErrorLine(isSharedLog(file) ? ourLogText(text) : text);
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

/** Strip both Squirrel timestamp formats from a log line. */
function stripStamp(line: string): string {
  return (
    line
      .replace(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d> /, "")
      // Update.exe writes the stamp with the machine's regional separators
      // (09/12/26, 09.12.26, …), so match the bracket, not the format
      .replace(
        /^\[[^\]]+\]\s*(?:info|warn|error|debug|fatal|verbose)?:?\s*/i,
        "",
      )
      .trim()
  );
}

/** The one line worth showing: the last error Update.exe wrote. */
function lastSquirrelError(): string | undefined {
  const file = newestLog();
  if (!file) return undefined;
  try {
    // A file in our install root is ours by location, and its early failures may
    // never print a Stoat path, so no section filtering there. A shared file may end
    // with another app's section; only that case is filtered.
    const fileText = fs.readFileSync(file, "utf8");
    const text = isSharedLog(file) ? ourLogText(fileText) : fileText;
    const tail = text.slice(-12000);
    // `stripStamp` removes the level, so judge the RAW line: "Couldn't acquire
    // update lock" has no keyword of its own
    const raw = tail
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const startRaw = raw
      .map((l) =>
        /Starting Squirrel|Starting CheckForUpdate|Starting Update/i.test(l),
      )
      .lastIndexOf(true);
    const sectionRaw = startRaw >= 0 ? raw.slice(startRaw) : raw;
    const bad = sectionRaw
      .filter(
        (l) =>
          /\b(?:error|fatal)\b/i.test(l) ||
          /error|exception|failed|could not|cannot|denied|refus/i.test(l),
      )
      .map(stripStamp);
    if (!bad.length) return undefined;
    const line = bad[bad.length - 1].replace(/^\s+at\s+.*$/, "");
    return line ? line.slice(0, 200) : undefined;
  } catch (_) {
    return undefined;
  }
}

// --- state plumbing -------------------------------------------------------

/** Push the state to every window; the web patch re-renders from it. */
function publish(next: UpdateState): void {
  state = next;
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
 * "we asked to come back on X"; still running older than X means the restart did
 * not happen — the files are usually already installed, so the fix is a restart.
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
  if (!isNewer(marker.to, current)) {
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
export function restartForUpdate(): void {
  if (state.phase === "downloaded") {
    // `update-downloaded` fires only after Squirrel applied the package, so the
    // build is already on disk and a restart is the whole job
    relaunchInstalled(state.latest);
    return;
  }
  if (state.phase === "failed") {
    relaunchInstalled(state.latest);
    return;
  }
  if (state.phase === "checkerror") openUpdateLog();
}

/** Tray "Check for updates…": say something whatever the outcome. */
export function checkNow(): void {
  if (state.phase === "downloaded" || state.phase === "installing") return;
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

export function registerUpdateIpc(): void {
  ipcMain.handle("update:openLog", () => openUpdateLog());
  ipcMain.handle("update:state", () => updateState());
  ipcMain.handle("update:restart", () => restartForUpdate());
}

// --- Windows feed ---------------------------------------------------------

function startFeedUpdater(): void {
  if (feedStarted) return;
  feedStarted = true;
  try {
    autoUpdater.setFeedURL({ url: UPDATE_FEED });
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
      state.phase === "downloading" // one Update.exe at a time
    ) {
      return;
    }
    // failures arrive as 'error' events (handled above), not as exceptions
    autoUpdater.checkForUpdates();
  };
  setTimeout(check, 10000);
  // every 15 minutes, not every 6 hours: waiting six hours looked like "no
  // updates until you restart". A check is a small RELEASES request; the package
  // is only downloaded when it is actually newer.
  setInterval(check, 15 * 60 * 1000);
  // and when the window comes back to the foreground, so a long-running app
  // notices a release shortly after you look at it — throttled, because every
  // check starts Update.exe and appends to a log Squirrel never trims
  let lastFocusCheck = 0;
  try {
    app.on("browser-window-focus", () => {
      const now = Date.now();
      if (now - lastFocusCheck < 5 * 60 * 1000) return;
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

  if (process.platform === "win32") {
    // The Squirrel package has Update.exe next to the app- folders; the portable
    // zip does not, and every check there fails with "Can not find Squirrel",
    // leaving a permanent error in the tray. Treat it like another platform.
    const root = installRoot();
    if (root && fs.existsSync(path.join(root, "Update.exe"))) {
      updatesSupported = true;
      // Only a build that can act on the marker reconciles it: a zip copy shares
      // the profile folder, and reporting (then clearing) the installed app's
      // pending update there turned a red pill into an unhandled updater error.
      try {
        reconcileLastAttempt();
      } catch (_) {
        /* best effort */
      }
      startFeedUpdater();
      return;
    }
    console.info(
      "update: no Update.exe in",
      root || "(unknown)",
      "- portable build, updates are off",
    );
    return;
  }
  // Windows is the only platform we ship: every release carries Windows files,
  // so announcing a release to a Linux/macOS build would send the user to a page
  // with nothing they can install. No check is run here at all.
  console.info("update: no updates are published for this platform");
}
