// Update checking for our fork.
//
// Two sources, neither of which carries a token or a key:
//   - Windows: our own Squirrel feed (UPDATE_FEED) through Electron's
//     `autoUpdater`, which downloads and installs in place.
//   - everything else: the public GitHub releases API of our repository (the
//     fork must stay public for this to work anonymously).
//
// There is deliberately **no native dialog** anywhere here. The state is pushed
// to the renderer, which draws the small "update" button injected by
// patch-web/patch-update.js; clicking it restarts straight into the new build,
// with no confirmation step.
import { BrowserWindow, app, autoUpdater, ipcMain, shell } from "electron";

export const UPDATE_REPO = "touzenesmy/stoat-desktop";

// Self-hosted Squirrel feed: the directory that holds RELEASES and the newest
// .nupkg (published from the same build that produced this app).
export const UPDATE_FEED =
  "https://discord.boukouro.com/stoat-assets/stoat-updates";

// What the button renders. `downloaded` can be installed and restarted right
// away; `available` only exists off Windows, where the button opens the page.
export type UpdatePhase = "idle" | "downloaded" | "available";

export interface UpdateState {
  phase: UpdatePhase;
  current: string;
  latest?: string;
  url?: string;
}

let state: UpdateState = { phase: "idle", current: "" };
let feedStarted = false;
let restarting = false;

// Set by startUpdateChecks: lets the tray rebuild its menu when state changes.
let onFound: (() => void) | undefined;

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
    onFound?.();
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
    // Releases are the rich path (notes, direct page). If there is no release
    // yet, a plain tag is enough — tags come with a push, so the whole pipeline
    // needs no API token.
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

/** Click on the button: install and come back up (no confirmation). */
export function restartForUpdate(): void {
  if (state.phase === "downloaded") {
    // the button disables itself, but the tray item and a second IPC call can
    // still arrive: quitAndInstall twice would relaunch twice
    if (restarting) return;
    restarting = true;
    try {
      autoUpdater.quitAndInstall();
    } catch (e) {
      restarting = false;
      console.warn("update: quitAndInstall failed —", String(e).slice(0, 160));
    }
    return;
  }
  // nothing downloaded here (non-Windows): the page is the only path
  openUpdatePage();
}

/** Ask the feed now — the tray's "Check for updates…" entry. */
export function checkNow(): void {
  if (process.platform === "win32") {
    if (state.phase === "downloaded") return; // already waiting for a restart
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
  autoUpdater.on("error", (e) =>
    console.warn("update: feed error —", String(e).slice(0, 160)),
  );
  // Squirrel has the package on disk: say so and let the button do the rest.
  autoUpdater.on(
    "update-downloaded",
    (_ev: unknown, _notes: unknown, version: string) => {
      const latest = String(version || "").trim() || undefined;
      publish({
        phase: "downloaded",
        current: app.getVersion(),
        latest,
        url: `${UPDATE_FEED}/`,
      });
    },
  );
  const check = () => {
    try {
      autoUpdater.checkForUpdates();
    } catch (_) {}
  };
  setTimeout(check, 10000);
  setInterval(check, 6 * 60 * 60 * 1000);
}

/** Windows: Squirrel feed (downloads and installs). Elsewhere: GitHub tags. */
export function startUpdateChecks(onChange?: () => void): void {
  onFound = onChange;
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
