// Update checking, installing and reporting for our fork.
//
// Two sources, neither of which carries a token or a key:
//   - Windows: our own Squirrel feed (UPDATE_FEED) through Electron's
//     `autoUpdater`, which downloads and installs in place.
//   - everything else: the public GitHub releases API of our repository (the
//     fork must stay public for this to work anonymously).
//
// There is deliberately **no native dialog** here. The state is pushed to the
// renderer, which draws the button injected by patch-web/patch-update.js:
//
//   idle        no update            -> no UI
//   available   newer build exists   -> amber pill, click opens the page
//   downloaded  package on disk      -> green pill, click installs + restarts
//   installing  quit sequence running-> overlay, "Stoat will reopen"
//   failed      the last attempt did not take -> red pill, click retries
//   updated     the last attempt did take     -> green pill for 10 s
//
// `failed` and `updated` come from a marker file written before quitting, so an
// install that silently does nothing can never look like success again.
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
  | "updated";

export interface UpdateState {
  phase: UpdatePhase;
  current: string;
  latest?: string;
  url?: string;
  /** one line from the Squirrel log, only for `failed` */
  error?: string;
}

let state: UpdateState = { phase: "idle", current: "" };
let feedStarted = false;
let restarting = false;
// watchdog for "installing" when the install has not even started (feed dead)
let installTimer: NodeJS.Timeout | undefined;
// set when the user clicks retry: the next `update-downloaded` installs at once
let installRequested = false;
// a version that failed to install; the feed must not overwrite `failed` with
// its own `downloaded` for the same target
let failedVersion: string | null = null;

let onChange: (() => void) | undefined;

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
    console.warn("update: cannot write the pending marker —", String(e).slice(0, 120));
    return false;
  }
}

function clearMarker(): void {
  try {
    fs.unlinkSync(markerPath());
  } catch (_) {}
}

/** Squirrel/Update.exe logs, newest first in practice; null when none exist. */
function logCandidates(): string[] {
  const local = process.env.LOCALAPPDATA || "";
  const candidates = [
    path.join(path.dirname(app.getPath("exe")), "..", "Squirrel.log"),
    local ? path.join(local, "Stoat", "Squirrel.log") : "",
    local ? path.join(local, "SquirrelTemp", "Squirrel.log") : "",
  ];
  return candidates.filter(Boolean);
}

function newestLog(): string | null {
  let best: { file: string; mtime: number } | null = null;
  for (const file of logCandidates()) {
    try {
      const st = fs.statSync(file);
      if (!best || st.mtimeMs > best.mtime) best = { file, mtime: st.mtimeMs };
    } catch (_) {}
  }
  return best?.file ?? null;
}

/** The one line worth showing: the last error Squirrel wrote, if any. */
function lastSquirrelError(): string | undefined {
  const file = newestLog();
  if (!file) return undefined;
  try {
    const tail = fs.readFileSync(file, "utf8").slice(-8000);
    const lines = tail
      .split(/\r?\n/)
      .map((l) => l.replace(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d> /, "").trim())
      .filter(Boolean);
    // the log is shared between apps and runs: only the last section counts
    const start = lines.map((l) => /Starting Squirrel Updater/i.test(l)).lastIndexOf(true);
    const section = start >= 0 ? lines.slice(start) : lines;
    const bad = section.filter((l) => /error|exception|failed|could not|denied/i.test(l));
    const line = (bad[bad.length - 1] || section[section.length - 1] || "").replace(
      /^\s+at\s+.*$/,
      "",
    );
    return line ? line.slice(0, 200) : undefined;
  } catch (_) {
    return undefined;
  }
}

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
    } catch (_) {}
  }
  try {
    onChange?.();
  } catch (_) {}
}

export function updateState(): UpdateState {
  return state;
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
 * Did the install we started before quitting actually happen? This is what turns
 * a silent failure into a red button: the marker says which version we tried.
 */
function reconcileLastAttempt(): void {
  const marker = readMarker();
  if (!marker) return;
  const current = app.getVersion();
  if (!isNewer(marker.to, current)) {
    // we came back up on (or past) the target: report it, then let it fade
    publish({ phase: "updated", current, latest: marker.to });
    clearMarker();
    return;
  }
  failedVersion = marker.to;
  publish({
    phase: "failed",
    current,
    latest: marker.to,
    url: `${UPDATE_FEED}/`,
    error: lastSquirrelError(),
  });
  clearMarker();
}

/** GitHub check — the whole updater off Windows, a fallback elsewhere. */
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
    }
    if (!latest) {
      const tagRes = await fetch(
        `https://api.github.com/repos/${UPDATE_REPO}/tags?per_page=1`,
        {
          headers: {
            "User-Agent": `stoat-desktop/${current}`,
            Accept: "application/vnd.github+json",
          },
        },
      );
      if (!tagRes.ok) return { available: false, current };
      const tags = (await tagRes.json()) as { name?: string }[];
      latest = String(tags?.[0]?.name || "").trim();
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

export function openUpdateLog(): void {
  const file = newestLog();
  if (file) void shell.openPath(file);
  else openUpdatePage();
}

/** Back out of "installing" — the overlay must never be a dead end. */
function revertToFailed(reason: string, target?: string): void {
  if (installTimer) {
    clearTimeout(installTimer);
    installTimer = undefined;
  }
  installRequested = false;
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

/** If nothing has happened after this long, the install is not going to. */
function armInstallTimeout(target?: string): void {
  if (installTimer) clearTimeout(installTimer);
  installTimer = setTimeout(() => {
    installTimer = undefined;
    if (state.phase !== "installing") return;
    revertToFailed("the update did not start — the feed did not answer", target);
  }, 20000);
  installTimer.unref?.();
}

/**
 * Quit so Squirrel can replace the files, keeping the window up long enough for
 * the renderer to paint the "installing" overlay, and hard-exiting if the quit
 * sequence is held up (a lingering process is exactly what stalled 1.6.9).
 */
function startInstall(latest?: string): void {
  if (restarting) return;
  restarting = true;
  installRequested = false;

  const target = String(latest || state.latest || "").trim();
  if (target && !writeMarker(target)) {
    // without the marker the next launch cannot report the outcome; say so now
    console.warn("update: installing without an outcome marker");
  }
  publish({ phase: "installing", current: app.getVersion(), latest: target });
  armInstallTimeout(target);

  // let the overlay paint before the window goes away
  setTimeout(() => {
    // the close handler turns "quit" into "hide to tray" unless this is set
    beginQuit();
    try {
      autoUpdater.quitAndInstall();
    } catch (e) {
      clearMarker();
      revertToFailed(`quitAndInstall: ${String(e).slice(0, 160)}`, target);
      return;
    }
    if (installTimer) {
      clearTimeout(installTimer);
      installTimer = undefined;
    }
    // If we are still running a few seconds later, the window hid instead of
    // closing or some other handler stalled the quit: exit anyway. Update.exe is
    // already waiting on this process, and leaving it alive blocks the install.
    setTimeout(() => {
      app.exit(0);
    }, 5000).unref?.();
  }, 1200);
}

/** Click on the button: install and come back up (no confirmation). */
export function restartForUpdate(): void {
  if (state.phase === "downloaded") {
    startInstall(state.latest);
    return;
  }
  if (state.phase === "failed") {
    // the package may or may not still be cached: ask the feed, and install the
    // moment it hands us one again (see the update-downloaded handler). A dead
    // feed must not leave the UI on "Installing…" forever, hence the timeout.
    installRequested = true;
    restarting = false;
    publish({ phase: "installing", current: app.getVersion(), latest: state.latest });
    armInstallTimeout(state.latest);
    try {
      autoUpdater.checkForUpdates();
    } catch (e) {
      revertToFailed(`checkForUpdates: ${String(e).slice(0, 160)}`, state.latest);
    }
    return;
  }
  openUpdatePage();
}

/** Ask the feed now — the tray's "Check for updates…" entry. */
export function checkNow(): void {
  if (process.platform === "win32") {
    if (state.phase === "downloaded" || state.phase === "installing") return;
    try {
      autoUpdater.checkForUpdates();
    } catch (_) {}
    return;
  }
  void checkForUpdates().then((info) => {
    if (!info.available) return;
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

function startFeedUpdater(): void {
  if (feedStarted) return;
  feedStarted = true;
  try {
    autoUpdater.setFeedURL({ url: UPDATE_FEED });
  } catch (e) {
    console.warn("update: cannot set feed", String(e).slice(0, 120));
    return;
  }
  autoUpdater.on("error", (e) => {
    const message = String(e).slice(0, 160);
    console.warn("update: feed error —", message);
    // a retry that never gets an answer used to stay on "Installing…" for good
    if (state.phase === "installing" || installRequested) {
      revertToFailed(`feed: ${message}`);
    }
  });
  autoUpdater.on(
    "update-downloaded",
    (_ev: unknown, _notes: unknown, version: string) => {
      const latest = String(version || "").trim() || undefined;
      if (installRequested) {
        if (installTimer) {
          clearTimeout(installTimer);
          installTimer = undefined;
        }
        startInstall(latest);
        return;
      }
      // do not paper over an attempt that failed for this same target
      if (failedVersion && latest === failedVersion && state.phase === "failed") {
        return;
      }
      publish({
        phase: "downloaded",
        current: app.getVersion(),
        latest,
        url: `${UPDATE_FEED}/`,
      });
    },
  );
  const check = () => {
    if (state.phase === "installing") return;
    try {
      autoUpdater.checkForUpdates();
    } catch (_) {}
  };
  setTimeout(check, 10000);
  setInterval(check, 6 * 60 * 60 * 1000);
}

/** Windows: Squirrel feed (downloads and installs). Elsewhere: GitHub tags. */
export function startUpdateChecks(onChangeCallback?: () => void): void {
  onChange = onChangeCallback;
  // before anything can overwrite it: what did the last attempt do?
  try {
    reconcileLastAttempt();
  } catch (_) {}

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
