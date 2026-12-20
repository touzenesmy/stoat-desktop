// Startup updater for the installed Windows build: show the updater window
// FIRST, check the feed, download + verify + install, then launch Stoat — the
// visible title ends on "Launching Stoat" before the main window opens.
//
// This runs once, at the very start of the ready handler, before any main
// window is created. update.ts keeps its background flow untouched: it only
// starts checking after this returns, and its permanent autoUpdater listeners
// can never collide with ours because ours are registered (and removed)
// inside a single await.
//
// Invariants the rest of the app owes this flow:
// - window-all-closed must not quit while the updater window is the only one:
//   main.ts guards on startupGuard — true from the ready handler until
//   createMainWindow() has run, covering the updater flow and the gap between
//   the updater closing its window and the main window appearing.
// - activate / second-instance must focus the updater window, never create a
//   main window mid-update: main.ts guards on isUpdaterActive() too.
// - The updater window loads its page from a data: URL, so main.ts exempts it
//   from the will-navigate origin guard via isUpdaterWindow().
// - Every path cleans up: listeners, loopback feed server, flush timer,
//   the downloaded package (the feed serves it once, then it is deleted),
//   the .part file (updaterCore owns that one) and the window — which the
//   finally takes down with hide → close → await `closed` (bounded), so the
//   main window never opens over a still-visible updater splash.
//
// Skipped entirely (Stoat just launches, as before) when: non-win32, portable
// zip (no Update.exe), !app.isPackaged, --hidden / config.startMinimisedToTray,
// --skip-updater, or the marker says the update was already applied —
// update.ts reconciles the marker after the upgraded launch.
import fs from "node:fs";
import path from "node:path";

import { app, autoUpdater, BrowserWindow } from "electron";

import updaterHtml from "../updater.html?raw";
import { config } from "./config";
import { beginQuit } from "./quitState";
import { UPDATE_FEED } from "./update";
import type {
  LocalFeedServer,
  UpdaterPhase,
  UpdaterState,
} from "./updaterCore";
import {
  channelFeedUrl,
  downloadPackage,
  FINAL_SUBS,
  LAUNCHING_TITLE,
  normalizeChannel,
  parseReleases,
  pendingMarkerStatus,
  resolveFeedUrl,
  selectUpdate,
  startLocalFeed,
} from "./updaterCore";

export type UpdaterOutcome = "continue" | "exit";

let updaterWindow: BrowserWindow | null = null;
let active = false;
// True only while the flow closes its own window (never a user close) — held
// across the whole close wait: close() posts WM_CLOSE on Windows and returns
// while the window is still visible, so `close` can land after it.
let updaterClosing = false;
// Throttling: one executeJavaScript per ~100ms, latest state wins.
let lastPushAt = 0;
let pendingState: UpdaterState | null = null;
let flushTimer: NodeJS.Timeout | null = null;

const CHECKING: UpdaterState = {
  title: "Checking for updates…",
  sub: "Reading the secure update feed",
  progress: null,
  phase: "checking",
};
const DOWNLOADING: UpdaterState = {
  title: "Updating stoat",
  sub: "Downloading update package…",
  progress: null,
  phase: "downloading",
};
const VERIFYING: UpdaterState = {
  title: "Updating stoat",
  sub: "Verifying package integrity…",
  progress: 88,
  phase: "verifying",
};
const INSTALLING: UpdaterState = {
  title: "Updating stoat",
  sub: "Installing update safely…",
  progress: 96,
  phase: "installing",
};

const FEED_TIMEOUT_MS = 5000;
const FINAL_SHOW_MS = 800;
/**
 * The sha1 runs inside downloadPackage and the feed starts the moment it
 * returns; hold "verifying" briefly so the bar does not jump download →
 * install with no beat in between.
 */
const VERIFY_BEAT_MS = 400;
/**
 * Generous on purpose: this must not cut off a truncated `Update.exe --update`
 * apply. A timeout only walks the flow to the failed path — it never kills
 * Update.exe itself. When it fires mid-install Update.exe may still be
 * writing: the finally closes the feed server under it (its in-flight read
 * aborts, so the install completes or fails on its own), and update.ts
 * re-checks in the background after the current version launches — the update
 * still lands.
 */
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;

// --- window ---------------------------------------------------------------

function createUpdaterWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 620,
    height: 540,
    backgroundColor: "#251f33",
    title: "Stoat Updater",
    frame: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    show: false,
  });
  // The only window while updating: a close from anywhere else is swallowed
  // while the flow is still running (the flow closes it at the end itself).
  win.on("close", (event) => {
    if (active && !updaterClosing) event.preventDefault();
  });
  win.once("ready-to-show", () => {
    if (!win.isDestroyed()) win.show();
  });
  win.once("closed", () => {
    if (updaterWindow === win) updaterWindow = null;
  });
  // assigned BEFORE loadURL so the will-navigate exemption (isUpdaterWindow)
  // can never miss the window's first navigation
  updaterWindow = win;
  void win
    .loadURL("data:text/html;charset=utf-8," + encodeURIComponent(updaterHtml))
    .catch(() => {});
  return win;
}

/**
 * The data: URL page defines __setUpdaterState when its script runs; pushing
 * before that would executeJavaScript-reject and lose the state. Capped: if
 * the page never finishes loading, push states anyway — they just do nothing.
 */
function waitForLoad(win: BrowserWindow): Promise<void> {
  return new Promise((resolve) => {
    const settle = () => {
      win.webContents.removeListener("did-finish-load", settle);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(settle, 3000);
    win.webContents.once("did-finish-load", settle);
  });
}

function pushState(state: UpdaterState): void {
  if (Date.now() - lastPushAt >= 100) {
    lastPushAt = Date.now();
    pendingState = null;
    sendState(state);
    return;
  }
  pendingState = state;
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    flushTimer = null;
    const queued = pendingState;
    pendingState = null;
    if (queued) {
      lastPushAt = Date.now();
      sendState(queued);
    }
  }, 100);
}

function sendState(state: UpdaterState): void {
  const win = updaterWindow;
  if (!win || win.isDestroyed()) return;
  const wc = win.webContents;
  if (wc.isDestroyed()) return;
  void wc
    .executeJavaScript(`window.__setUpdaterState(${JSON.stringify(state)})`)
    .catch(() => {});
}

async function showFinal(sub: string, phase: UpdaterPhase): Promise<void> {
  pushState({
    title: LAUNCHING_TITLE,
    sub,
    // the error beat has no number: an indeterminate bar beats a full bar
    // drawn over "Update failed"
    progress: phase === "error" ? null : 100,
    phase,
  });
  await sleep(FINAL_SHOW_MS);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Bound on the `closed` wait in closeUpdaterWindow(): close() only posts
 * WM_CLOSE on Windows — the native window stays visible until it processes
 * the message. If `closed` has not landed by then, destroy() so a stuck
 * window cannot strand startup behind it.
 */
const CLOSE_FALLBACK_MS = 750;

/**
 * Takes the updater window down: hide first (the native frame survives
 * close() until WM_CLOSE is processed), then close and wait for `closed`.
 * The wait is bounded by CLOSE_FALLBACK_MS; past that, destroy(). updaterClosing
 * stays true across the whole wait so the close guard does not swallow a
 * late `close` event.
 */
async function closeUpdaterWindow(win: BrowserWindow | null): Promise<void> {
  if (!win || win.isDestroyed()) return;
  try {
    win.hide();
  } catch {
    /* best effort */
  }
  if (win.isDestroyed()) return;
  const closed = new Promise<boolean>((resolve) => {
    win.once("closed", () => resolve(true));
  });
  updaterClosing = true;
  try {
    win.close();
  } catch {
    /* best effort */
  }
  let fallbackTimer: NodeJS.Timeout | undefined;
  const raced = await Promise.race([
    closed,
    new Promise<boolean>((resolve) => {
      fallbackTimer = setTimeout(() => resolve(false), CLOSE_FALLBACK_MS);
    }),
  ]);
  if (fallbackTimer) clearTimeout(fallbackTimer);
  if (!raced && !win.isDestroyed()) {
    try {
      win.destroy();
    } catch {
      /* best effort */
    }
  }
  updaterClosing = false;
}

// --- install root / outcome marker (mirrors update.ts) --------------------

/** `%LOCALAPPDATA%\Stoat` — climbs out of `app-<version>` when needed. */
function installRoot(): string | null {
  try {
    const exeDir = path.dirname(app.getPath("exe"));
    return /^app-/i.test(path.basename(exeDir)) ? path.dirname(exeDir) : exeDir;
  } catch (_) {
    return null;
  }
}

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

function writeMarker(to: string): void {
  try {
    fs.mkdirSync(path.dirname(markerPath()), { recursive: true });
    fs.writeFileSync(
      markerPath(),
      JSON.stringify({ from: app.getVersion(), to, at: Date.now() }),
    );
  } catch (_) {
    /* best effort: skipping the window next boot is a nicety, not a need */
  }
}

// --- download cleanup -------------------------------------------------------

function downloadDir(): string {
  return path.join(app.getPath("userData"), "update-download");
}

function appendErrorLog(line: string): void {
  try {
    fs.appendFileSync(
      path.join(app.getPath("userData"), "update-error.log"),
      `${new Date().toISOString()} ${line}\n`,
    );
  } catch (_) {
    /* best effort */
  }
}

function sweepDownloadDir(dir: string, keep: string[]): void {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (_) {
    return;
  }
  for (const name of names) {
    if (keep.includes(name)) continue;
    try {
      fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    } catch (_) {
      /* best effort */
    }
  }
}

function removeDownloadedPackage(pkgPath: string | null): void {
  if (!pkgPath) return;
  try {
    fs.rmSync(pkgPath, { force: true });
  } catch (_) {
    /* best effort */
  }
}

function startupUpdaterEligible(): boolean {
  if (process.platform !== "win32") return false;
  if (!app.isPackaged) return false;
  if (app.commandLine.hasSwitch("hidden")) return false;
  if (app.commandLine.hasSwitch("skip-updater")) return false;
  if (config.startMinimisedToTray) return false;
  const root = installRoot();
  if (!root) return false;
  // a portable zip build has no Squirrel: no Update.exe, nothing to run
  if (!fs.existsSync(path.join(root, "Update.exe"))) return false;
  // an update was already applied: the marker says `to` equals the current
  // version (update.ts clears it when it reconciles the next boot). A marker
  // whose target differs — a failed upgrade restart OR a failed rollback
  // restart — means this launch still needs the startup updater.
  const marker = readMarker();
  if (pendingMarkerStatus(marker, app.getVersion()) === "applied") return false;
  return true;
}

// --- feed -------------------------------------------------------------------

function resolveFeed(): string {
  return resolveFeedUrl(
    app.commandLine.getSwitchValue("updater-feed"),
    channelFeedUrl(normalizeChannel(config.updateChannel), UPDATE_FEED),
  );
}

async function fetchReleases(): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FEED_TIMEOUT_MS);
  try {
    const res = await fetch(`${resolveFeed()}/RELEASES`, {
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`feed returned HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

type InstallOutcome = "downloaded" | "not-available" | "error" | "timeout";

/**
 * Hands the local feed URL to Electron's autoUpdater and waits for the install
 * verdict. The listeners are one-shot and detached through `detach` on every
 * path (update.ts's permanent listeners are not registered yet — it only runs
 * after this flow returns).
 */
function waitForAutoUpdate(
  feedUrl: string,
  detach: Array<() => void>,
): Promise<InstallOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: InstallOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish("timeout"), INSTALL_TIMEOUT_MS);
    const onDownloaded = () => finish("downloaded");
    const onError = () => finish("error");
    const onNotAvailable = () => finish("not-available");
    detach.push(
      () => autoUpdater.removeListener("update-downloaded", onDownloaded),
      () => autoUpdater.removeListener("error", onError),
      () => autoUpdater.removeListener("update-not-available", onNotAvailable),
    );
    autoUpdater.on("update-downloaded", onDownloaded);
    autoUpdater.on("error", onError);
    autoUpdater.on("update-not-available", onNotAvailable);
    try {
      autoUpdater.setFeedURL({ url: feedUrl });
      // failures arrive as 'error' events (update.ts relies on this too),
      // not as exceptions — but a throw is still possible pre-check
      autoUpdater.checkForUpdates();
    } catch (_) {
      finish("error");
    }
  });
}

// --- relaunch ---------------------------------------------------------------

function relaunchUpdateExe(): boolean {
  const root = installRoot();
  const updateExe = root ? path.join(root, "Update.exe") : "";
  const exeName = path.basename(process.execPath);
  if (!updateExe || !fs.existsSync(updateExe)) return false;
  const win = updaterWindow;
  try {
    app.relaunch({ execPath: updateExe, args: ["--processStart", exeName] });
  } catch (_) {
    return false;
  }
  // hide before the close dance: on Windows close() posts WM_CLOSE and the
  // window stays visible until it processes the message — the quit below
  // races it, so hide it up front
  if (win && !win.isDestroyed()) {
    try {
      win.hide();
    } catch {
      /* best effort */
    }
  }
  // close the updater window cleanly BEFORE quitting: its close handler holds
  // every close while the flow is active
  updaterClosing = true;
  if (win && !win.isDestroyed()) win.close();
  updaterClosing = false;
  beginQuit();
  // Electron starts a helper for this straight away; it waits for us to exit
  // and then runs `Update.exe --processStart`, so the new build comes up by
  // itself.
  app.quit();

  // last resort, deliberately NOT unref'd (mirrors update.ts): if some
  // handler stalls the quit, die anyway so the waiting relaunch helper can
  // start the new version
  setTimeout(() => app.exit(0), 2000);
  return true;
}

// --- public surface ---------------------------------------------------------

export function isUpdaterActive(): boolean {
  return active;
}

export function focusUpdaterWindow(): void {
  const win = updaterWindow;
  if (!win || win.isDestroyed()) return;
  // mid-close: the flow is waiting for this window to vanish — leave it be
  if (updaterClosing) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

export function isUpdaterWindow(
  win: BrowserWindow | null | undefined,
): boolean {
  return !!win && win === updaterWindow;
}

export async function runStartupUpdater(): Promise<UpdaterOutcome> {
  if (!startupUpdaterEligible()) return "continue";

  // win must stay visible to the finally so it can still close it, and the
  // whole body sits inside the try: a throw from window creation or load must
  // not reject the ready IIFE and strand the app without a main window
  let win: BrowserWindow | null = null;
  let downloaded: string | null = null;
  let outcome: UpdaterOutcome = "continue";
  let server: LocalFeedServer | null = null;
  const detach: Array<() => void> = [];
  try {
    win = createUpdaterWindow();
    active = true;
    await waitForLoad(win);
    pushState(CHECKING);
    const releasesText = await fetchReleases();
    const entry = selectUpdate(parseReleases(releasesText), app.getVersion());
    if (!entry) {
      await showFinal(FINAL_SUBS.uptodate, "uptodate");
    } else {
      // drop leftovers of earlier runs first — the flow serves one package
      // per run and deletes it at the end; anything else here is stale
      sweepDownloadDir(downloadDir(), [
        entry.filename,
        `${entry.filename}.part`,
      ]);
      const result = await downloadPackage({
        url: `${resolveFeed()}/${entry.filename}`,
        destDir: downloadDir(),
        filename: entry.filename,
        size: entry.size,
        sha1: entry.sha1,
        onProgress: (done, total) => {
          if (total <= 0) return;
          pushState({
            ...DOWNLOADING,
            progress: Math.round(Math.min(1, done / total) * 75),
            phase: "downloading",
          });
        },
      });
      downloaded = result.path;
      pushState(VERIFYING);
      await sleep(VERIFY_BEAT_MS);
      server = await startLocalFeed({
        releasesText,
        packagePath: result.path,
      });
      pushState(INSTALLING);
      const install = await waitForAutoUpdate(server.baseUrl, detach);
      if (install === "downloaded") {
        // the marker asks the NEXT launch to skip this window — only write it
        // when a restart can actually start: one backed by an Update.exe that
        // relaunchUpdateExe() can really launch
        const root = installRoot();
        const updateExe = root ? path.join(root, "Update.exe") : "";
        const canRelaunch = !!updateExe && fs.existsSync(updateExe);
        if (canRelaunch) writeMarker(entry.version);
        await showFinal(FINAL_SUBS.complete, "launching");
        if (relaunchUpdateExe()) {
          outcome = "exit";
        } else {
          if (canRelaunch) {
            // Update.exe is there but app.relaunch threw: erase the marker
            // just written so the next launch does not skip this window
            try {
              fs.rmSync(markerPath(), { force: true });
            } catch (_) {
              /* best effort */
            }
          }
          appendErrorLog(
            canRelaunch
              ? `relaunch failed after install of ${entry.filename} (${entry.version})`
              : `relaunch impossible for ${entry.filename} (${entry.version}): no Update.exe`,
          );
          await showFinal(FINAL_SUBS.failed, "error");
        }
      } else if (install === "not-available") {
        // the feed changed under us: nothing left to install
        await showFinal(FINAL_SUBS.uptodate, "uptodate");
      } else {
        appendErrorLog(
          `install ${install} for ${entry.filename} (${entry.version})`,
        );
        await showFinal(FINAL_SUBS.failed, "error");
      }
    }
  } catch (e) {
    console.warn("updater: " + String(e).slice(0, 200));
    appendErrorLog(`error: ${String(e).slice(0, 200)}`);
    await showFinal(FINAL_SUBS.failed, "error");
  } finally {
    for (const off of detach) off();
    if (server) {
      try {
        await server.close();
      } catch (_) {
        /* best effort */
      }
    }
    // the feed served this package once; deleting it here keeps the download
    // dir from hoarding 150 MB. Update.exe may still hold a handle mid-install
    // (a timeout path) — best effort, the next run's sweep cleans it.
    removeDownloadedPackage(downloaded);
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    pendingState = null;
    // hide → close → wait for `closed` (bounded by CLOSE_FALLBACK_MS): on
    // Windows close() posts WM_CLOSE and returns while the window is still
    // visible, and main.ts creates the main window the moment this returns —
    // waiting here is what keeps the two splashes from overlapping
    await closeUpdaterWindow(win);
    // LAST: window-all-closed fires while the window goes away, and main.ts's
    // startupGuard must still see the updater flow alive
    active = false;
  }
  return outcome;
}
