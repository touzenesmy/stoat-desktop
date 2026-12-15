import path from "node:path";

import { app, ipcMain } from "electron";

import { config } from "./config";
import { isQuitting } from "./quitState";
import { createMainWindow, mainWindow, windowAlive } from "./window";

/**
 * Link scheme (stoat://)
 */
export const PROTOCOL = "stoat";

/**
 * In-app path for a `stoat://` link.
 * They are 1:1, so `stoat://a/b?c` opens `/a/b?c`
 *
 * Any website can open these links, so they only ever navigate and never take an action on the user's behalf.
 */
export function deepLinkPath(link: string): string | null {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (url.protocol !== `${PROTOCOL}:` || link.length > 2048) return null;

  // the first segment will parse as the host due to how URLs work
  const path = `/${url.host}${url.pathname === "/" ? "" : url.pathname}${url.search}`;

  // no other sites
  return path.startsWith("//") || path.includes("\\") ? null : path;
}

/**
 * Find a `stoat://` link among command line arguments, as Windows and Linux
 * pass it when opening the app
 */
export function findDeepLink(argv: string[]): string | undefined {
  return argv.find((arg) => arg.startsWith(`${PROTOCOL}://`));
}

/**
 * Latest link the page hasn't confirmed following yet
 *
 * This is kept separate from the page because the page may be thrown away
 * at multiple points in the app lifecycle, particularly on macOS. The id lets
 * a confirmation clear only the link it was for, never a newer one.
 */
let pending: { id: number; target: string } | undefined;
let nextId = 0;

/**
 * Bring the window forward, recreating it if it was closed, and follow a
 * `stoat://` link in it
 */
export function openDeepLink(link: string) {
  // never resurrect a window while the app is quitting (an update restart
  // closes windows as part of the quit)
  if (isQuitting()) return;
  // A recreated window may start hidden (start minimised), so show it too
  if (!windowAlive()) createMainWindow();
  mainWindow.show();
  // only a minimised window needs restoring: on Windows, restore() also
  // un-maximises a maximised window (same reason as focusMainWindow)
  if (mainWindow.isMinimized()) mainWindow.restore();
  // apply the saved maximised state once shown (same as focusMainWindow)
  if (config.windowState.isMaximised && !mainWindow.isMaximized()) {
    mainWindow.maximize();
  }
  mainWindow.focus();

  const target = deepLinkPath(link);
  if (!target) return;

  // Only the latest link matters; the page takes it when it's ready to
  // navigate, and this tells a page that already is
  pending = { id: ++nextId, target };
  mainWindow.webContents.send("navigate");
}

/**
 * Let the page fetch the waiting link, and confirm once it has followed it
 *
 * A page reloaded before confirming fetches the same link again; following
 * it twice only opens the same page.
 */
export function initDeepLinks() {
  ipcMain.handle("takeNavigation", () => pending ?? null);
  ipcMain.on("navigationDone", (_, id: number) => {
    if (pending?.id === id) pending = undefined;
  });
}

/**
 * Make this app the handler for `stoat://` links
 */
export function registerProtocol() {
  if (process.defaultApp && process.argv.length >= 2) {
    // `electron .` in development
    app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [
      path.resolve(process.argv[1]),
    ]);
  } else {
    app.setAsDefaultProtocolClient(PROTOCOL);
  }
}
