// Update checking, installing and reporting for our fork.
//
// Two sources, neither of which carries a token or a key:
//   - Windows: our own Squirrel feed (UPDATE_FEED) through Electron's
//     `autoUpdater`.
//   - everything else: the public GitHub releases API of our repository (the
//     fork must stay public for this to work anonymously).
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
//   available  newer build exists   -> amber pill, click opens the releases page
//   downloaded installed on disk     -> green pill, click restarts into it
//   installing overlay while quitting
//   failed     the last restart did not happen -> red pill, click restarts again
//   updated    the last attempt worked          -> green pill, fades
//   checking   a manual check is running        -> grey pill
//   uptodate   a manual check found nothing     -> grey pill, fades
//   checkerror the feed could not be reached    -> red pill, fades, log in tooltip
import fs from "node:fs";
import path from "node:path";

import { BrowserWindow, app, autoUpdater, ipcMain, shell } from "electron";

import { beginQuit, cancelQuit } from "./quitState";

export const UPDATE_REPO = "touzenesmy/stoat-desktop";

// Self-hosted Squirrel feed: the directory that holds RELEASES and the newest
// .nupkg (published from the same build that produced this app).
export const UPDATE_FEED =
  "https://discord.boukouro.com/stoat-assets/stoat-updates";

export type UpdatePhase =
  | "idle"
  | "available"
  | "downloaded"
  | "installing"
  | "failed"
  | "updated"
  | "checking"
  | "uptodate"
  | "checkerror";

export interface UpdateState {
  phase: UpdatePhase;
  current: string;
  latest?: string;
  url?: string;
  /** one line from the Squirrel log / feed, for `failed` and `checkerror` */
  error?: string;
}

let state: UpdateState = { phase: "idle", current: "" };
let feedStarted = false;
let restarting = false;
let failedVersion: string | null = null;
let lastFeedError: string | undefined;
let manualCheck = false;
let installTimer: NodeJS.Timeout | undefined;
let transientTimer: NodeJS.Timeout | undefined;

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
function logFiles(): string[] {
  const files: string[] = [];
  const root = installRoot();
  if (root) {
    try {
      for (const entry of fs.readdirSync(root)) {
        // Shortcut/ProcessStart logs are routine and would show an ordinary
        // line as the reason a restart failed
        if (/^Squirrel-(CheckForUpdate|Update|Install)[^.]*\.log$/i.test(entry))
          files.push(path.join(root, entry));
      }
    } catch (_) {
      /* best effort */
    }
  }
  const local = process.env.LOCALAPPDATA || "";
  if (local) {
    files.push(path.join(local, "SquirrelTemp", "Squirrel.log"));
  }
  return files;
}

function newestLog(): string | null {
  let best: { file: string; mtime: number } | null = null;
  for (const file of logFiles()) {
    try {
      const st = fs.statSync(file);
      if (!best || st.mtimeMs > best.mtime) best = { file, mtime: st.mtimeMs };
    } catch (_) {
      /* best effort */
    }
  }
  return best?.file ?? null;
}

/** Strip both Squirrel timestamp formats from a log line. */
function stripStamp(line: string): string {
  return (
    line
      .replace(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d> /, "")
      // Update.exe writes the stamp with the machine's regional separators
      // (09/12/26, 09.12.26, …), so match the bracket, not the format
      .replace(/^\[[^\]]+\]\s*(?:info|warn|error|debug|fatal|verbose)?:?\s*/i, "")
      .trim()
  );
}

/** The one line worth showing: the last error Update.exe wrote. */
function lastSquirrelError(): string | undefined {
  const file = newestLog();
  if (!file) return undefined;
  try {
    const tail = fs.readFileSync(file, "utf8").slice(-12000);
    // `stripStamp` removes the level, so judge the RAW line: "Couldn't acquire
    // update lock" has no keyword of its own
    const raw = tail
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const startRaw = raw
      .map((l) => /Starting Squirrel|Starting CheckForUpdate|Starting Update/i.test(l))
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

function stateUrl(latest?: string): string {
  return latest
    ? `https://github.com/${UPDATE_REPO}/releases/tag/${latest}`
    : `https://github.com/${UPDATE_REPO}/releases`;
}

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
    const releases = fs.readFileSync(path.join(root, "packages", "RELEASES"), "utf8");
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
        url: `${UPDATE_FEED}/`,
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
  failedVersion = marker.to;
  publish({
    phase: "failed",
    current,
    latest: marker.to,
    error:
      lastSquirrelError() || "the app did not restart into the new version",
  });
  clearMarker();
}

// --- GitHub check (non-Windows, and the manual check everywhere) ----------

export async function checkForUpdates(): Promise<{
  available: boolean;
  current: string;
  latest?: string;
  url?: string;
}> {
  const current = app.getVersion();
  try {
    const res = await fetch(
      `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`,
      {
        headers: {
          "User-Agent": `stoat-desktop/${current}`,
          Accept: "application/vnd.github+json",
        },
      },
    );
    let latest = "";
    if (res.ok) {
      const rel = (await res.json()) as { tag_name?: string; name?: string };
      latest = String(rel.tag_name || rel.name || "").trim();
      if (/^ci-log/i.test(latest)) latest = "";
    }
    if (!latest) {
      const tagRes = await fetch(
        `https://api.github.com/repos/${UPDATE_REPO}/tags?per_page=20`,
        {
          headers: {
            "User-Agent": `stoat-desktop/${current}`,
            Accept: "application/vnd.github+json",
          },
        },
      );
      if (!tagRes.ok) return { available: false, current };
      // the API returns tags in creation order, not version order
      const tags = (await tagRes.json()) as { name?: string }[];
      const names = tags
        .map((t) => String(t?.name || "").trim())
        .filter((n) => /^v?\d+\.\d+\.\d+$/i.test(n));
      for (const n of names) if (!latest || isNewer(n, latest)) latest = n;
    }
    if (!latest || !isNewer(latest, current)) {
      return { available: false, current, latest };
    }
    return { available: true, current, latest, url: stateUrl(latest) };
  } catch {
    return { available: false, current };
  }
}

export function openUpdatePage(): void {
  void shell.openExternal(state.url || stateUrl(state.latest));
}

/**
 * The log, if there is one. Never a URL: the failed state's url is the feed
 * folder, which a browser cannot render, so that "fallback" only showed an
 * error page.
 */
export function openUpdateLog(): void {
  const file = newestLog();
  if (file) {
    void shell.openPath(file);
    return;
  }
  const root = installRoot();
  if (root) {
    void shell.openPath(root);
    return;
  }
  openUpdatePage();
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
  if (latest) failedVersion = latest;
  publish({
    phase: "failed",
    current: app.getVersion(),
    latest,
    url: `${UPDATE_FEED}/`,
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
 * Quit so the already-installed version can start, keeping the window up long
 * enough for the renderer to paint the "installing" overlay, and hard-exiting if
 * the quit sequence is held up (a lingering process is exactly what stalled
 * 1.6.9: `quitAndInstall` closes windows first, and with minimise-to-tray the
 * close handler only hid the window, so app.quit() never ran).
 */
function startInstall(latest?: string): void {
  if (restarting) return;
  restarting = true;

  const target = String(latest || state.latest || "").trim();
  if (target && !writeMarker(target)) {
    console.warn("update: restarting without an outcome marker");
  }
  publish({ phase: "installing", current: app.getVersion(), latest: target });
  armInstallTimeout(target);

  setTimeout(() => {
    beginQuit();
    // On Windows this does not throw: failures surface as 'error' events, which
    // the handler below turns into the red pill.
    try {
      autoUpdater.quitAndInstall();
    } catch (e) {
      clearMarker();
      revertToFailed(`quitAndInstall: ${String(e).slice(0, 160)}`, target);
      return;
    }
    // Still alive a few seconds later means something held the quit: exit anyway.
    // Update.exe is already waiting on this process.
    setTimeout(() => {
      app.exit(0);
    }, 5000);
  }, 1200);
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
    // a zip build: no Squirrel, nothing to relaunch through — re-check instead
    autoUpdater.checkForUpdates();
    return;
  }

  restarting = true;
  const latest = String(target || state.latest || "").trim();
  if (latest) writeMarker(latest);
  publish({ phase: "installing", current: app.getVersion(), latest });
  armInstallTimeout(latest);

  // let the "installing" overlay paint before the window goes away; quitting in
  // the same tick as the publish means the user never sees it (1.2 s, as the
  // startInstall path above)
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
    // when the newer build is already installed (and not just downloaded by
    // autoUpdater), a restart is all that is left
    if (pendingInstalled()) relaunchInstalled(state.latest);
    else startInstall(state.latest);
    return;
  }
  if (state.phase === "failed") {
    relaunchInstalled(state.latest);
    return;
  }
  if (state.phase === "checkerror") {
    openUpdateLog();
    return;
  }
  openUpdatePage();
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
      url: `${UPDATE_FEED}/`,
    });
    return;
  }
  if (process.platform === "win32") {
    manualCheck = true;
    lastFeedError = undefined;
    publish({ phase: "checking", current: app.getVersion() });
    // the outcome arrives as 'update-not-available', 'update-downloaded' or 'error'
    try {
      autoUpdater.checkForUpdates();
    } catch (e) {
      manualCheck = false;
      publishTransient(
        {
          phase: "checkerror",
          current: app.getVersion(),
          error: `checkForUpdates: ${String(e).slice(0, 160)}`,
        },
        10000,
      );
    }
    return;
  }
  publish({ phase: "checking", current: app.getVersion() });
  void checkForUpdates().then((info) => {
    if (!info.available) {
      publishTransient({ phase: "uptodate", current: info.current }, 6000);
      return;
    }
    publish({
      phase: "available",
      current: info.current,
      latest: info.latest,
      url: info.url,
    });
  });
}

export function registerUpdateIpc(): void {
  ipcMain.handle("update:check", () => checkForUpdates());
  ipcMain.handle("update:open", () => openUpdatePage());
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
    const message = String(e).slice(0, 160);
    lastFeedError = message;
    console.warn("update: feed error —", message);
    if (state.phase === "installing") {
      revertToFailed(`feed: ${message}`);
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
    if (failedVersion && latest === failedVersion && state.phase === "failed") {
      // keep the failure visible; a click restarts into it
      return;
    }
    lastFeedError = undefined;
    publish({
      phase: "downloaded",
      current: app.getVersion(),
      latest,
      url: `${UPDATE_FEED}/`,
    });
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
        url: `${UPDATE_FEED}/`,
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
    if (state.phase === "installing" || state.phase === "downloaded") return;
    try {
      autoUpdater.checkForUpdates();
    } catch (_) {
      /* best effort */
    }
  };
  setTimeout(check, 10000);
  setInterval(check, 6 * 60 * 60 * 1000);
}

/** Windows: Squirrel feed (downloads and installs). Elsewhere: GitHub tags. */
export function startUpdateChecks(onChangeCallback?: () => void): void {
  onChange = onChangeCallback;
  try {
    reconcileLastAttempt();
  } catch (_) {
    /* best effort */
  }

  if (process.platform === "win32") {
    startFeedUpdater();
    return;
  }
  const run = () => {
    void checkForUpdates().then((info) => {
      if (!info.available) return;
      publish({
        phase: "available",
        current: info.current,
        latest: info.latest,
        url: info.url,
      });
    });
  };
  setTimeout(run, 6000);
  setInterval(run, 6 * 60 * 60 * 1000);
}
