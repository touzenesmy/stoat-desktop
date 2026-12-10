import { Menu, Tray, nativeImage } from "electron";

import trayIconAsset from "../../assets/desktop/icon.png?asset";
import macOsTrayIconAsset from "../../assets/desktop/iconTemplate.png?asset";
import { version } from "../../package.json";

import {
  checkNow,
  openUpdateLog,
  openUpdatePage,
  restartForUpdate,
  updateLastError,
  updateState,
} from "./update";
import { focusMainWindow, mainWindow, quitApp, windowAlive } from "./window";

// internal tray state
let tray: Tray | undefined;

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
  tray = new Tray(trayIcon);
  updateTrayMenu();
  tray.setToolTip("Stoat for Desktop");
  tray.setImage(trayIcon);
  tray.on("click", () => {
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
  tray!.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Stoat for Desktop", type: "normal", enabled: false },
      {
        label: "Version",
        type: "submenu",
        submenu: Menu.buildFromTemplate([
          {
            label: version,
            type: "normal",
            enabled: false,
          },
        ]),
      },
      { type: "separator" },
      // our fork: the same action as the in-app button, plus the two outcomes
      // that used to be silent (an install that failed, one that worked). Only
      // Windows has updates to offer, so nothing is shown elsewhere.
      ...(process.platform !== "win32"
        ? []
        : (() => {
            const { phase, latest } = updateState();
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
                  label: `Restart to update (${latest || "new version"})`,
                  type: "normal" as const,
                  click: restartForUpdate,
                },
              ];
            if (phase === "available")
              return [
                {
                  label: `Update available (${latest})`,
                  type: "normal" as const,
                  click: openUpdatePage,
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
      {
        label:
          windowAlive() && mainWindow.isVisible() ? "Hide App" : "Show App",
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
        click: quitApp,
      },
    ]),
  );
}
