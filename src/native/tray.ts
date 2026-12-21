import { Menu, Tray, nativeImage } from "electron";

import trayIconAsset from "../../assets/desktop/icon.png?asset";
import macOsTrayIconAsset from "../../assets/desktop/iconTemplate.png?asset";
import { version } from "../../package.json";

import { config } from "./config";
import {
  canUpdate,
  checkNow,
  isInstallingUpdate,
  openUpdateLog,
  restartForUpdate,
  updateLastError,
  updateState,
} from "./update";
import { normalizeChannel } from "./updaterCore";
import { focusMainWindow, mainWindow, quitApp, windowAlive } from "./window";

// Internal tray state. The built context menu is retained for the whole
// process: an inline Menu handed to setContextMenu has historically been
// collected on Windows/Electron, after which right-clicking the tray icon
// silently does nothing. Keeping the latest menu also makes each refresh
// replace the previous one deterministically.
const trayState: { tray?: Tray; menu?: Menu } = {};

// Create and resize tray icon for macOS
function createTrayIcon() {
  if (process.platform === "darwin") {
    const image = nativeImage.createFromDataURL(macOsTrayIconAsset);
    const resized = image.resize({ width: 20, height: 20 });
    resized.setTemplateImage(true);
    return resized;
  } else {
    return nativeImage.createFromDataURL(trayIconAsset);
  }
}

export function initTray() {
  const trayIcon = createTrayIcon();
  // The constructor sets the image (a second setImage after setContextMenu is
  // redundant and on Windows can race the menu registration). Tooltip first,
  // then the context menu once, with the menu retained below.
  trayState.tray = new Tray(trayIcon);
  trayState.tray.setToolTip("Stoat for Desktop");
  updateTrayMenu();
  trayState.tray.on("click", () => {
    if (windowAlive() && mainWindow.isVisible()) {
      mainWindow.hide();
    } else {
      focusMainWindow();
    }
  });
}

export function refreshTrayMenu() {
  updateTrayMenu();
}

export function updateTrayMenu() {
  // A main-window show/hide event can fire before initTray() creates the tray
  // (createMainWindow() runs first in main.ts); initTray() builds the current
  // menu as soon as the tray exists, so a pre-init refresh is a no-op.
  const tray = trayState.tray;
  if (!tray || tray.isDestroyed()) return;
  const menu = Menu.buildFromTemplate([
    { label: "Stoat for Desktop", type: "normal", enabled: false },
    {
      label: "Version",
      type: "submenu",
      submenu: Menu.buildFromTemplate([
        {
          label: `${version} (${
            normalizeChannel(config.updateChannel) === "prerelease"
              ? "Prerelease"
              : "Main"
          })`,
          type: "normal",
          enabled: false,
        },
      ]),
    },
    { type: "separator" },
    // our fork: the same action as the in-app button, plus the two outcomes
    // that used to be silent (an install that failed, one that worked). Only an
    // installed Windows build has updates to offer, so nothing is shown on a
    // portable build or on another platform.
    ...(!canUpdate()
      ? []
      : (() => {
          const { phase, latest, rollback } = updateState();
          if (phase === "installing")
            return [
              {
                label: `Installing ${latest || "update"}…`,
                type: "normal" as const,
                enabled: false,
              },
            ];
          if (phase === "failed")
            return [
              {
                label: `Update failed (${latest || "unknown"}) — open log`,
                type: "normal" as const,
                click: openUpdateLog,
              },
            ];
          if (phase === "downloaded")
            return [
              {
                label: rollback
                  ? `Restart to roll back (${latest || "new version"})`
                  : `Restart to update (${latest || "new version"})`,
                type: "normal" as const,
                click: restartForUpdate,
              },
            ];
          if (phase === "checking")
            return [
              {
                label: "Checking for updates…",
                type: "normal" as const,
                enabled: false,
              },
            ];
          if (phase === "downloading")
            return [
              {
                label: `Downloading ${latest || "update"}…`,
                type: "normal" as const,
                enabled: false,
              },
            ];
          if (phase === "uptodate")
            return [
              {
                label: "Up to date",
                type: "normal" as const,
                enabled: false,
              },
            ];
          if (phase === "checkerror")
            return [
              {
                label: "Update check failed — open log",
                type: "normal" as const,
                click: openUpdateLog,
              },
            ];
          // a background feed failure used to be console-only; it must not hide
          // the manual check for the rest of the session
          return [
            ...(updateLastError()
              ? [
                  {
                    label: "Last update check failed — open log",
                    type: "normal" as const,
                    click: openUpdateLog,
                  },
                ]
              : []),
            {
              label: "Check for updates…",
              type: "normal" as const,
              click: checkNow,
            },
          ];
        })()),
    ...(isInstallingUpdate()
      ? [
          {
            label: "Downloading update — Quit is disabled until it finishes",
            type: "normal" as const,
            enabled: false,
          },
        ]
      : []),
    {
      label: windowAlive() && mainWindow.isVisible() ? "Hide App" : "Show App",
      type: "normal",
      click() {
        if (windowAlive() && mainWindow.isVisible()) {
          mainWindow.hide();
        } else {
          focusMainWindow();
        }
      },
    },
    {
      label: "Quit App",
      type: "normal",
      enabled: !isInstallingUpdate(),
      click: quitApp,
    },
  ]);
  trayState.menu = menu;
  tray.setContextMenu(menu);
}
