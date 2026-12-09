// Update checking for our fork.
//
// Reads the *public* GitHub releases API of our repository. No token, no key and
// nothing account-specific is embedded here: the request is anonymous, which is
// why the fork must stay a public repository. A newer release pops a dialog with
// a Download button (and a tray entry while the update is pending). Seamless
// in-place updating stays with `update-electron-app` (Squirrel) in main.ts.
import { app, autoUpdater, dialog, ipcMain, shell } from "electron";

export const UPDATE_REPO = "touzenesmy/stoat-desktop";

// Self-hosted Squirrel feed: the directory that holds RELEASES and the newest
// .nupkg (published from the same build that produced this app).
export const UPDATE_FEED = "https://discord.boukouro.com/stoat-assets/stoat-updates";

let readyVersion: string | null = null;
let feedStarted = false;

export interface UpdateInfo {
  available: boolean;
  current: string;
  latest?: string;
  url?: string;
  notes?: string;
}

let pending: UpdateInfo | null = null;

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

export async function checkForUpdates(): Promise<UpdateInfo> {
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
    // Releases are the rich path (assets, notes). If there is no release yet, a
    // plain tag is enough to announce a new version — tags are pushed with git,
    // so the whole pipeline needs no API token.
    let latest = "";
    let url = `https://github.com/${UPDATE_REPO}/releases`;
    let notes = "";
    if (res.ok) {
      const rel = (await res.json()) as {
        tag_name?: string;
        name?: string;
        html_url?: string;
        body?: string;
      };
      latest = String(rel.tag_name || rel.name || "").trim();
      url = rel.html_url || `https://github.com/${UPDATE_REPO}/releases/latest`;
      notes = rel.body || "";
    }
    if (!latest) {
      const tagRes = await fetch(`https://api.github.com/repos/${UPDATE_REPO}/tags?per_page=1`, {
        headers: {
          "User-Agent": `stoat-desktop/${current}`,
          Accept: "application/vnd.github+json",
        },
      });
      if (!tagRes.ok) return { available: false, current };
      const tags = (await tagRes.json()) as { name?: string }[];
      latest = String(tags?.[0]?.name || "").trim();
      if (latest) url = `https://github.com/${UPDATE_REPO}/releases/tag/${latest}`;
    }
    if (!latest || !isNewer(latest, current)) {
      pending = null;
      return { available: false, current, latest, url };
    }
    pending = { available: true, current, latest, url, notes: notes.slice(0, 600) };
    return pending;
  } catch {
    return { available: false, current };
  }
}

/** The update we already know about, for the tray menu. */
export function pendingUpdate(): UpdateInfo | null {
  return pending;
}

export function openUpdatePage(): void {
  const url = pending?.url || `https://github.com/${UPDATE_REPO}/releases/latest`;
  void shell.openExternal(url);
}

/** The visible "button": a dialog the user cannot miss, once per discovery. */
export function promptUpdate(info: UpdateInfo): void {
  if (!info.available) return;
  void dialog
    .showMessageBox({
      type: "info",
      title: "Update available",
      message: `Stoat ${info.latest} is available`,
      detail:
        `You are running ${info.current}. Download the new version from our releases page?` +
        (info.notes ? `\n\n${info.notes}` : ""),
      buttons: ["Download", "Later"],
      defaultId: 0,
      cancelId: 1,
    })
    .then(({ response }) => {
      if (response === 0) openUpdatePage();
    });
}

/** Ask the feed now (used by the tray item). */
export function checkNow(): void {
  if (process.platform === "win32") {
    if (readyVersion) { promptRestart(readyVersion); return; }
    try { autoUpdater.checkForUpdates(); } catch (_) {
      void dialog.showMessageBox({ type: "info", title: "No updates", message: `Stoat ${app.getVersion()} is up to date.`, buttons: ["OK"] });
    }
    return;
  }
  void checkForUpdates().then((info) => {
    if (info.available) promptUpdate(info);
    else {
      void dialog.showMessageBox({ type: "info", title: "No updates", message: `Stoat ${app.getVersion()} is up to date.`, buttons: ["OK"] });
    }
  });
}

export function registerUpdateIpc(): void {
  ipcMain.handle("update:check", () => checkForUpdates());
  ipcMain.handle("update:open", () => openUpdatePage());
}

function startFeedUpdater(onFound?: () => void): void {
  if (feedStarted) return;
  feedStarted = true;
  try {
    autoUpdater.setFeedURL({ url: UPDATE_FEED });
  } catch (e) {
    console.warn("update: cannot set feed", String(e).slice(0, 120));
    return;
  }
  autoUpdater.on("error", (e) => console.warn("update: feed error —", String(e).slice(0, 160)));
  autoUpdater.on("update-downloaded", (_ev, _notes, version) => {
    readyVersion = String(version || "new version");
    pending = { available: true, current: app.getVersion(), latest: readyVersion, url: `${UPDATE_FEED}/` };
    try { onFound?.(); } catch (_) {}
    promptRestart(readyVersion);
  });
  const check = () => {
    try { autoUpdater.checkForUpdates(); } catch (_) {}
  };
  setTimeout(check, 10000);
  setInterval(check, 6 * 60 * 60 * 1000);
}

function promptRestart(version: string): void {
  void dialog
    .showMessageBox({
      type: "info",
      title: "Update ready",
      message: `Stoat ${version} has been downloaded`,
      detail: "Restart the app to finish installing it.",
      buttons: ["Restart now", "Later"],
      defaultId: 0,
      cancelId: 1,
    })
    .then(({ response }) => {
      if (response === 0) {
        try { autoUpdater.quitAndInstall(); } catch (_) {}
      }
    });
}

/** Windows: Squirrel feed (downloads and installs). Elsewhere: GitHub tags. */
export function startUpdateChecks(onFound?: () => void): void {
  if (process.platform === "win32") {
    startFeedUpdater(onFound);
    return;
  }
  const run = () => {
    checkForUpdates()
      .then((info) => {
        if (!info.available) return;
        promptUpdate(info);
        // the tray menu is built from pendingUpdate(), so let it know
        try { onFound?.(); } catch (_) {}
      })
      .catch(() => {});
  };
  setTimeout(run, 6000);
  setInterval(run, 6 * 60 * 60 * 1000);
}
