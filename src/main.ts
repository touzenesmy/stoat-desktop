import fs from "node:fs";
import path from "node:path";

import {
  type Display,
  BrowserWindow,
  app,
  dialog,
  screen,
  shell,
} from "electron";
import started from "electron-squirrel-startup";

import { initAutoLaunch } from "./native/autoLaunch";
import { initBadges } from "./native/badges";
import { config } from "./native/config";
import {
  findDeepLink,
  initDeepLinks,
  openDeepLink,
  registerProtocol,
} from "./native/deepLink";
import { initDiscordRpc } from "./native/discordRpc";
import { isElevated } from "./native/elevation";
import { registerIdleIpc } from "./native/idle";
import {
  isPopoutRequest,
  parsePopoutFeatures,
  popoutWindowOptions,
} from "./native/popout";
import {
  acquireInstanceLock,
  isUpdateRelaunchArgv,
} from "./native/relaunchLock";
import { writeStartupLog } from "./native/startupLog";
import { initTray, refreshTrayMenu } from "./native/tray";
import {
  captureUpdateRelaunch,
  isInstallingUpdate,
  registerUpdateIpc,
  startUpdateChecks,
  whenInstallSettles,
} from "./native/update";
import {
  focusUpdaterWindow,
  isUpdaterActive,
  isUpdaterWindow,
  runStartupUpdater,
} from "./native/updater";
import { destroyVirtualMic, initVirtualMic } from "./native/virtualMic";
import { destroyVoiceKeys } from "./native/voiceKeys";
import {
  BUILD_URL,
  createMainWindow,
  focusMainWindow,
  mainWindow,
  quitApp,
} from "./native/window";

// In Flatpak, we have to update the temp dir to a shared directory across host and sandbox;
// otherwise, the icon will not show up in the tray when using app indicators.
if (process.platform === "linux" && process.env.FLATPAK_ID) {
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  if (runtimeDir) {
    try {
      const sharedTmpDir = path.join(runtimeDir, "app", process.env.FLATPAK_ID);
      fs.mkdirSync(sharedTmpDir, { recursive: true });
      process.env.TMPDIR = sharedTmpDir;
    } catch (error) {
      console.error("Failed to set up host-visible TMPDIR:", error);
    }
  }
}

// Chromium hides the local IP during calls by listening for mDNS name lookups,
// which makes Windows Firewall ask for access *per program path* — and Squirrel
// installs every update into a new app-x.y.z folder, so the prompt came back after
// each one. Disabling that removes the listener entirely; the trade-off is that
// the LAN address is visible to our own voice server during calls.
app.commandLine.appendSwitch("disable-features", "WebRtcHideLocalIpsWithMdns");

// Squirrel-specific logic
// create/remove shortcuts on Windows when installing / uninstalling
// we just need to close out of the app immediately
if (started) {
  app.quit();
}

// disable hw-accel if so requested
if (!config.hardwareAcceleration) {
  app.disableHardwareAcceleration();
}

// Ensure only one copy of the application can run.
//
// `started` is true for the runs Squirrel launches while it applies an update
// (`--squirrel-updated`, `--squirrel-obsolete`): electron-squirrel-startup quits
// them, but taking the lock first would signal the running app and (before 1.6.14
// learned to ignore it) pull a hidden window to the front mid-update.
//
// The AppImage updater spawns the new build detached and then quits, so that
// build starts while this process still holds the lock. Its argv carries
// --stoat-update-relaunch, so a relaunch that loses the first try retries for a
// few seconds instead of quitting; one that never gets the lock exits quietly.
const acquiredLock = !started && app.requestSingleInstanceLock();

if (acquiredLock) {
  setupPrimary();
} else if (!started && isUpdateRelaunchArgv(process.argv)) {
  void acquireInstanceLock({
    argv: process.argv,
    requestLock: () => app.requestSingleInstanceLock(),
  }).then((acquired) => {
    if (acquired) {
      setupPrimary();
      return;
    }
    console.warn("update: the relaunch could not take the instance lock");
    app.quit();
  });
} else {
  app.quit();
}

/** Window, tray, ipc and quit handling for the instance owning the lock. */
function setupPrimary(): void {
  if (process.platform === "linux") {
    app.setDesktopName("chat.stoat.StoatDesktop");
  }

  /**
   * The display a pop-out belongs to: the one the request named when it carried
   * coordinates, otherwise the one the main window is on. Bounds are in DIPs,
   * the unit `screen` reports.
   */
  function popoutDisplay(features: string): Display {
    const parsed = parsePopoutFeatures(features);
    if (parsed.x !== undefined && parsed.y !== undefined) {
      return screen.getDisplayNearestPoint({ x: parsed.x, y: parsed.y });
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      const bounds = mainWindow.getBounds();
      return screen.getDisplayNearestPoint({
        x: bounds.x + bounds.width / 2,
        y: bounds.y + bounds.height / 2,
      });
    }
    return screen.getPrimaryDisplay();
  }

  // facilitate stoat:// links
  registerProtocol();

  // necessary macOS glue
  let pendingDeepLink = findDeepLink(process.argv);
  app.on("open-url", (event, url) => {
    event.preventDefault();
    // openDeepLink recreates the window if macOS closed it
    if (app.isReady()) {
      openDeepLink(url);
    } else {
      pendingDeepLink = url;
    }
  });

  // true from the start of the ready handler until createMainWindow() has
  // run: window-all-closed must not quit during the updater flow, nor in the
  // gap between the updater closing its window and the main window appearing
  let startupGuard = true;

  // create and configure the app when electron is ready. The relaunch-retry
  // path reaches setupPrimary() from a promise that resolves only after
  // Electron emitted "ready" (once, after the main script loaded), so dispatch
  // on the readiness instead of registering the listener too late.
  const onReady = () => {
    void (async () => {
      // create window and application contexts
      initDeepLinks();

      // Remember whether this launch is an update/rollback relaunch before
      // anything reconciles or clears update-pending.json.
      captureUpdateRelaunch();

      // installed Windows build: show the updater window FIRST, check the
      // feed, download + verify + install, then launch Stoat. "exit" means the
      // relaunch helper takes over from here — no main window is created.
      const outcome = await runStartupUpdater();
      if (outcome === "exit") return;

      createMainWindow();

      // the main window exists: window-all-closed may now quit the app
      startupGuard = false;

      // one line per launch in userData/startup.log: version, platform, the native
      // share-audio state, and whether we were started elevated. After the window,
      // because the elevation probe spawns a process.
      writeStartupLog();

      // An elevated Stoat cannot be replaced by Squirrel (the next install or
      // update dies with -1) and is invisible to Quit from another session. Say so
      // once, and let the user leave without fighting it.
      void isElevated().then((elevated) => {
        if (elevated !== "yes") return;
        void dialog
          .showMessageBox({
            type: "warning",
            title: "Stoat is running as administrator",
            message: "Stoat was started as administrator.",
            detail:
              "Windows will not let an installer or update replace a running elevated app, " +
              "so the next update can fail without a message. Close Stoat and start it normally " +
              '(double-click its shortcut), not with "Run as administrator".',
            // "Continue anyway" is the default: on a PC with UAC disabled every launch
            // is elevated, and a default "Quit" would quit on Enter for no reason.
            buttons: ["Quit now", "Continue anyway"],
            defaultId: 1,
            // Esc, the title-bar X and Alt+F4 all return cancelId; it must not quit.
            cancelId: 1,
            noLink: true,
          })
          .then(({ response }) => {
            // quitApp(), not app.quit(): the before-quit hold below swallows
            // app.quit() while Squirrel is applying an update — the window hides
            // and the quit waits for the install to settle. quitApp() closes the
            // window first, so window-all-closed drives the quit and the hold
            // only defers its final step instead of stranding a hidden window.
            if (response === 0) quitApp();
          });
      });

      // save first launch state
      if (config.firstLaunch) {
        // Doesn't do anything right now. Used to enable auto start, but that behaviour was removed.
        // Left in case it gets used in the future.
        config.firstLaunch = false;
      }

      initTray();
      initDiscordRpc();
      initVirtualMic();
      initAutoLaunch();
      initBadges();

      // follow the link the app was started with; after the tray exists, as
      // showing the window updates the tray menu
      if (pendingDeepLink) {
        openDeepLink(pendingDeepLink);
        pendingDeepLink = undefined;
      }

      // Windows taskbar/notification identity: do NOT override it. Electron sets the
      // Squirrel ID (com.squirrel.Stoat.stoat-desktop) before any app code runs, and
      // Squirrel writes that same ID on the Start menu shortcut and on every pin it
      // re-creates. Overriding it here gave one process two identities, which is how a
      // pinned shortcut and the running window end up as two taskbar buttons until
      // explorer.exe restarts.

      // our fork: announce a newer release and keep checking while the app runs
      registerUpdateIpc();
      // the client asks this one number for AFK detection (see native/idle.ts)
      registerIdleIpc();
      // the tray carries "Check for updates…" and, once one is found, a pending entry
      startUpdateChecks(() => refreshTrayMenu());
      refreshTrayMenu();
    })();
  };

  if (app.isReady()) onReady();
  else app.on("ready", onReady);

  // Focus the window if we try to launch again, following any stoat:// link
  // it was launched with (Windows and Linux).
  //
  // The window can already be gone when this fires — a Squirrel update relaunch
  // racing the outgoing instance, or a launch while the app is quitting — and
  // touching a destroyed BrowserWindow throws "Object has been destroyed" as an
  // uncaught main-process exception (the dialog that greeted 1.6.6). Recreate
  // instead.
  app.on("second-instance", (_event, argv) => {
    // Older builds sent this while Squirrel applied a background update; newer
    // ones never take the lock for those runs (see acquiredLock). Kept for builds
    // that still do, so a hidden window is not yanked forward mid-update.
    if (
      argv.some(
        (a) =>
          a.startsWith("--squirrel-updated") ||
          a.startsWith("--squirrel-obsolete"),
      )
    ) {
      return;
    }

    // the startup updater is running: its window is up (or about to be) and
    // no main window exists yet — focus the updater, never drag a new one
    // forward mid-update
    if (isUpdaterActive()) {
      focusUpdaterWindow();
      return;
    }

    const link = findDeepLink(argv);
    if (link) {
      openDeepLink(link);
      return;
    }

    focusMainWindow();
  });

  // macOS specific behaviour to keep app active in dock:
  // (irrespective of the minimise-to-tray option)

  app.on("window-all-closed", () => {
    // no window of ours yet: the startup updater is running (it closes its
    // own window at the end), or it just finished and the main window is being
    // created — quitting here would kill the app before createMainWindow()
    if (startupGuard) return;
    if (process.platform !== "darwin") {
      app.quit();
    }
  });

  app.on("activate", () => {
    // same guard as second-instance: a re-activate while updating must not
    // create a main window next to the updater window
    if (isUpdaterActive()) {
      focusUpdaterWindow();
      return;
    }
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    } else {
      focusMainWindow();
    }
  });

  // ensure URLs launch in external context
  app.on("web-contents-created", (_, contents) => {
    // prevent navigation out of build URL origin
    contents.on("will-navigate", (event, navigationUrl) => {
      // the updater window loads its page from a data: URL: its origin is
      // "null" and the guard below would block it into a blank window. The
      // updater window loads exactly one data: URL and nothing navigates it.
      if (isUpdaterWindow(BrowserWindow.fromWebContents(contents))) return;
      // a pop-out screen-share window is an about:blank document the renderer
      // filled in itself: Chromium navigates it to about:blank while the opener
      // finishes, and `new URL("about:blank").origin` is "null" like the updater
      // window's, so the origin check below would blank it
      if (navigationUrl === "about:blank") return;
      if (new URL(navigationUrl).origin !== BUILD_URL.origin) {
        event.preventDefault();
      }
    });

    // handle links externally
    contents.setWindowOpenHandler((details) => {
      const { url, frameName, features } = details;
      // a pop-out screen-share window, opened by the main renderer for a stream
      // it is already sharing: allow it, sized to the request. A pop-out of its
      // own asks from a child webContents, so only the main window's requests
      // are honoured.
      if (
        mainWindow &&
        !mainWindow.isDestroyed() &&
        contents === mainWindow.webContents &&
        isPopoutRequest(url, frameName, true)
      ) {
        const display = popoutDisplay(features);
        return {
          action: "allow",
          outlivesOpener: false,
          overrideBrowserWindowOptions: popoutWindowOptions(
            features,
            display.workArea,
          ),
        };
      }

      if (
        url.startsWith("http:") ||
        url.startsWith("https:") ||
        url.startsWith("mailto:")
      ) {
        setImmediate(() => {
          shell.openExternal(url);
        });
      }

      return { action: "deny" };
    });
  });

  // Hold a quit while Squirrel is applying a package: Windows kills the updater
  // child when this process exits, and the half-written app-x.y.z folder then
  // becomes the one every shortcut starts — the 1.6.48 "refuses to launch" bug.
  // The window hides, the quit resumes as soon as the install settles, and a
  // three-minute cap keeps a stuck updater from trapping the user.
  let deferredQuit = false;
  app.on("before-quit", (e) => {
    // Hold every quit while Squirrel writes the package — including a second one
    // from the tray, which used to kill the installer exactly like the first.
    if (!isInstallingUpdate()) return;
    e.preventDefault();
    if (deferredQuit) return; // already held; nothing more to do
    deferredQuit = true;
    console.info("update: holding quit until the install finishes");
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
    refreshTrayMenu();
    whenInstallSettles(() => {
      if (!deferredQuit) return;
      deferredQuit = false;
      try {
        refreshTrayMenu();
      } catch (_) {
        /* best effort */
      }
      app.quit();
    });
    setTimeout(
      () => {
        if (!deferredQuit) return;
        deferredQuit = false;
        console.warn("update: install did not settle, exiting anyway");
        // exit(), not quit(): a quit would be held again by the handler above
        app.exit(0);
      },
      3 * 60 * 1000,
    );
  });

  let readyToQuit = false;
  app.on("will-quit", (e) => {
    if (readyToQuit) return;
    e.preventDefault();
    // a stuck cleanup shouldn't stop the app quitting
    const giveUp = new Promise((resolve) => setTimeout(resolve, 3000).unref());
    Promise.race([
      Promise.allSettled([destroyVirtualMic(), destroyVoiceKeys()]),
      giveUp,
    ]).finally(() => {
      readyToQuit = true;
      app.quit();
    });
  });
}
