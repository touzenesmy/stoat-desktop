import { release as osRelease } from "node:os";
import { join } from "node:path";

import {
  BrowserWindow,
  Menu,
  MenuItem,
  app,
  desktopCapturer,
  ipcMain,
  nativeImage,
  session,
} from "electron";

import windowIconAsset from "../../assets/desktop/icon.png?asset";

import { config } from "./config";
import { beginQuit, isQuitting } from "./quitState";
import {
  type AudioDecision,
  shareAudioFor,
  windowsBuildNumber,
} from "./shareAudio";
import { updateTrayMenu } from "./tray";
import { startVirtualMic } from "./virtualMic";
import { pidOfWindow } from "./winpid";

// global reference to main window
export let mainWindow: BrowserWindow;

// currently in-use build
/** True when --force-server was given but unusable; the startup log records it. */
export let BUILD_URL_FALLBACK = false;

function buildUrl(): URL {
  const fallback = "https://discord.boukouro.com/app";
  const raw = app.commandLine.hasSwitch("force-server")
    ? app.commandLine.getSwitchValue("force-server")
    : /*MAIN_WINDOW_VITE_DEV_SERVER_URL ??*/ fallback;
  try {
    return new URL(raw);
  } catch {
    // A malformed switch must not stop the app before the startup log can record
    // anything: fall back to the default server instead of throwing at module load,
    // and remember that it happened so the log does not read like a clean launch.
    BUILD_URL_FALLBACK = true;
    return new URL(fallback);
  }
}

export const BUILD_URL = buildUrl();

// load the window icon
const windowIcon = nativeImage.createFromDataURL(windowIconAsset);

// windowIcon.setTemplateImage(true);

/**
 * Create the main application window
 */
export function createMainWindow() {
  // (CLI arg --hidden or config)
  const startHidden =
    app.commandLine.hasSwitch("hidden") || config.startMinimisedToTray;
  const isMacOS = process.platform === "darwin";

  // create the window
  mainWindow = new BrowserWindow({
    minWidth: 300,
    minHeight: 300,
    width: 1280,
    height: 720,
    backgroundColor: "#191919",
    frame: isMacOS ? true : !config.customFrame,
    titleBarStyle: isMacOS ? "hidden" : "default",
    trafficLightPosition: isMacOS ? { x: 8, y: 8 } : undefined,
    icon: windowIcon,
    show: !startHidden,
    webPreferences: {
      // relative to `.vite/build`
      preload: join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: true,
      // renderer timers (AFK activity report, deafen re-report, reconnect
      // ladder, sound gate) keep their real rate while minimized/occluded
      backgroundThrottling: false,
    },
  });

  // hide the options
  mainWindow.setMenu(null);

  // restore last position if it was moved previously
  if (config.windowState.x > 0 || config.windowState.y > 0) {
    mainWindow.setPosition(
      config.windowState.x ?? 0,
      config.windowState.y ?? 0,
    );
  }

  // restore last size if it was resized previously
  if (config.windowState.width > 0 && config.windowState.height > 0) {
    mainWindow.setSize(
      config.windowState.width ?? 1280,
      config.windowState.height ?? 720,
    );
  }

  // maximise the window if it was maximised before, unless it was created
  // hidden: Electron's Maximize() shows a non-visible window immediately,
  // which would defeat start-hidden startup — focusMainWindow() maximises it
  // once it is shown instead
  if (config.windowState.isMaximised && !startHidden) {
    mainWindow.maximize();
  }

  // load the entrypoint
  // (`isDestroyed` matters: the window can be closed before the load resolves,
  // and touching its webContents then throws "Object has been destroyed")
  const created = mainWindow;
  created
    .loadURL(BUILD_URL.toString())
    .then(() => {
      if (!created.isDestroyed()) created.webContents.reload();
    })
    .catch((error) => {
      // do not hide this: a blank window with no log is impossible to diagnose
      console.error("window: failed to load", BUILD_URL.toString(), error);
    });

  // minimise window to tray
  mainWindow.on("close", (event) => {
    if (!isQuitting() && config.minimiseToTray) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  // update tray menu when window is shown/hidden
  mainWindow.on("show", updateTrayMenu);
  mainWindow.on("hide", updateTrayMenu);

  // keep track of window state
  function generateState() {
    // normal bounds, not the maximised ones: getPosition()/getSize() report the
    // maximised bounds while maximised, and those would be restored as the
    // window's position and size on the next launch
    const normal = mainWindow.getNormalBounds();
    config.windowState = {
      x: normal.x,
      y: normal.y,
      width: normal.width,
      height: normal.height,
      isMaximised: mainWindow.isMaximized(),
    };
  }

  mainWindow.on("maximize", generateState);
  mainWindow.on("unmaximize", generateState);
  mainWindow.on("moved", generateState);
  mainWindow.on("resized", generateState);

  // rebind zoom controls to be more sensible
  mainWindow.webContents.on("before-input-event", (event, input) => {
    if (input.control && (input.key === "=" || input.key === "+")) {
      // zoom in (+)
      event.preventDefault();
      mainWindow.webContents.setZoomLevel(
        mainWindow.webContents.getZoomLevel() + 1,
      );
    } else if (input.control && input.key === "-") {
      // zoom out (-)
      event.preventDefault();
      mainWindow.webContents.setZoomLevel(
        mainWindow.webContents.getZoomLevel() - 1,
      );
    } else if (input.control && input.key === "0") {
      // reset zoom to default.
      event.preventDefault();
      mainWindow.webContents.setZoomLevel(0);
    } else if (
      input.key === "F5" ||
      ((input.control || input.meta) && input.key.toLowerCase() === "r")
    ) {
      event.preventDefault();
      mainWindow.webContents.reload();
    }
  });

  // send the config
  mainWindow.webContents.on("did-finish-load", () => config.sync());

  // configure spellchecker context menu
  mainWindow.webContents.on("context-menu", (_, params) => {
    const menu = new Menu();

    // add all suggestions
    for (const suggestion of params.dictionarySuggestions) {
      menu.append(
        new MenuItem({
          label: suggestion,
          click: () => mainWindow.webContents.replaceMisspelling(suggestion),
        }),
      );
    }

    // allow users to add the misspelled word to the dictionary
    if (params.misspelledWord) {
      menu.append(
        new MenuItem({
          label: "Add to dictionary",
          click: () =>
            mainWindow.webContents.session.addWordToSpellCheckerDictionary(
              params.misspelledWord,
            ),
        }),
      );
    }

    // add an option to toggle spellchecker
    menu.append(
      new MenuItem({
        label: "Toggle spellcheck",
        click() {
          config.spellchecker = !config.spellchecker;
        },
      }),
    );

    // show menu if we've generated enough entries
    if (menu.items.length > 0) {
      menu.popup();
    }
  });

  // Create display media request handler
  session.defaultSession.setDisplayMediaRequestHandler(
    (request, originalCallback) => {
      const callback = async (streams: Electron.Streams) => {
        try {
          if (streams.video) await startVirtualMic();
        } catch (e) {
          console.error("Virtual mic setup error", e);
        } finally {
          originalCallback(streams);
        }
      };
      // No thumbnails: without this Electron captures a 150x150 screenshot of
      // every screen and every open window (which the picker never shows) before
      // it can answer, which is the ~3 s delay before the picker appears.
      desktopCapturer
        .getSources({
          types: ["screen", "window"],
          fetchWindowIcons: true,
          thumbnailSize: { width: 0, height: 0 },
        })
        .then((sources) => {
          // One decision per source, made here and never by the page: the page
          // only reports whether the user ticked the sound box. A screen gets
          // Electron's system loopback, a window gets its own app's audio through
          // Chromium's applicationLoopback:<pid> (Windows 10 2004+), anything
          // else captures no audio at all.
          const audio: AudioDecision[] = sources.map((source) =>
            shareAudioFor(source.id, {
              platform: process.platform,
              build: windowsBuildNumber(osRelease()),
              selfPid: process.pid,
              pidOfWindow,
            }),
          );
          // Electron's types only allow "loopback"/"loopbackWithMute", but the
          // runtime hands any string to Chromium as the capture device id, which
          // is how applicationLoopback works at all.
          const streamsFor = (idx: number): Electron.Streams =>
            audio[idx]?.device
              ? {
                  video: sources[idx],
                  audio: audio[idx].device as Electron.Streams["audio"],
                }
              : { video: sources[idx] };
          // Shortcut for linux wayland.
          if (sources.length == 1) {
            callback(
              request.audioRequested ? streamsFor(0) : { video: sources[0] },
            );
            return;
          }
          ipcMain.once(
            "screenPickerCallback",
            (_, idx: number, wantsAudio: boolean) => {
              if (idx < 0 || idx >= sources.length) {
                // Electron's documented cancel: null, not an empty object
                originalCallback(null);
              } else {
                // The page's flag can only withhold sound, never choose a source:
                // a window share cannot be turned into system audio, and the
                // device id below is the one computed above, not a page value.
                callback(
                  wantsAudio ? streamsFor(idx) : { video: sources[idx] },
                );
              }
            },
          );
          mainWindow.webContents.send(
            "screenPicker",
            sources.map((source, idx) => {
              // resize() returns a new image; the old code discarded it and sent
              // full-size icons
              let image = source.appIcon;
              if (image) {
                image =
                  image.getAspectRatio() > 1
                    ? image.resize({ width: 256 })
                    : image.resize({ height: 256 });
              }
              return {
                idx: idx,
                name: source.name,
                isFullScreen: source.id.startsWith("screen"),
                // What the sound box means for this source. The page labels it
                // and decides whether to submit the box value (the page-side patch
                // is patch-web/patch-screenshare.js in the deployment, not in this
                // fork); "none" makes it submit false.
                audio: audio[idx].kind,
                image: image?.toDataURL(),
              };
            }),
          );
        })
        .catch(() => originalCallback(null));
    },
    { useSystemPicker: true },
  );

  // mainWindow.webContents.openDevTools();

  // let i = 0;
  // setInterval(() => {
  //   console.log(i);
  //   setBadgeCount((++i % 30) + 1);
  // }, 1000);
}

// Push world events to the window
//
// The window can in theory be recreated, and this is done in practice on macOS,
// so this is registered app-wide
ipcMain.on(
  "minimise",
  () => mainWindow?.isDestroyed() === false && mainWindow.minimize(),
);
ipcMain.on(
  "maximise",
  () =>
    mainWindow?.isDestroyed() === false &&
    (mainWindow.isMaximized()
      ? mainWindow.unmaximize()
      : mainWindow.maximize()),
);
ipcMain.on(
  "close",
  () => mainWindow?.isDestroyed() === false && mainWindow.close(),
);

// Returning from a popped-out stream window: bring the main app back in front
// (it may be hidden in the tray or behind the always-on-top popup).
ipcMain.handle("popout:focusMain", () => {
  focusMainWindow();
  return true;
});

/**
 * Whether the main window exists and can still be touched. A BrowserWindow that
 * was closed stays truthy, so every use has to check `isDestroyed()` — calling a
 * method on one throws "Object has been destroyed" as an uncaught exception.
 */
export function windowAlive(): boolean {
  return Boolean(mainWindow) && !mainWindow.isDestroyed();
}

/**
 * Show and focus the window, recreating it if it is already gone (a relaunch
 * racing the outgoing instance used to crash here). Does nothing once the app is
 * quitting — that race is exactly how the window ends up destroyed.
 */
export function focusMainWindow() {
  if (isQuitting()) return;
  if (!windowAlive()) {
    // recreate, then show it: createMainWindow() honours startMinimisedToTray
    // and --hidden, which would leave the user with a tray icon and no window
    createMainWindow();
  }
  if (!windowAlive()) return;
  mainWindow.show();
  // only a minimised window needs restoring: on Windows, restore() also
  // un-maximises a maximised window, shrinking it back to its normal bounds
  if (mainWindow.isMinimized()) mainWindow.restore();
  // a window created hidden was never maximised at startup — Electron's
  // Maximize() would have shown it — so apply the saved state now that it is
  // shown; config.windowState tracks unmaximise events, so a window the user
  // unmaximised stays unmaximised
  if (config.windowState.isMaximised && !mainWindow.isMaximized()) {
    mainWindow.maximize();
  }
  mainWindow.focus();
}

/**
 * Quit the entire app
 */
export function quitApp() {
  beginQuit();
  if (windowAlive()) mainWindow.close();
  else app.quit();
}

// Ensure global app quit works properly
app.on("before-quit", () => {
  beginQuit();
});
