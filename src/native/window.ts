import fs from "node:fs";
import { release as osRelease } from "node:os";
import { join } from "node:path";

import {
  BrowserWindow,
  Menu,
  MenuItem,
  app,
  clipboard,
  desktopCapturer,
  ipcMain,
  nativeImage,
  session,
  shell,
} from "electron";

import windowIconAsset from "../../assets/desktop/icon.png?asset";

import { config } from "./config";
import { beginQuit, isQuitting } from "./quitState";
import {
  beginScreenPickerRequest,
  noteScreenPickerRequestLatest,
  screenPickerRequestActive,
  screenPickerRequestSuperseded,
  settleAllScreenPickerRequests,
  settleScreenPickerRequest,
} from "./screenPickerState";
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

// Screen-picker request epoch (see the display-media handler below). Phase 2
// sends progressive thumbnail batches for the picker that is open (screens,
// window low-res, then a window high-res upgrade), so every late batch/stage has
// to be suppressed when the picker already answered (submit or cancel, any idx)
// or a newer picker superseded it. Each open request is registered in
// screenPickerState with its answer listener and its cancelled answer, and is
// settled when the picker answers, when a newer request supersedes it, or when
// the window closes. Phase 1 is asynchronous, so a slow request can still be
// enumerating when a newer one arrives — settleAll cannot reach a request that
// has not registered yet — and every invocation notes itself the latest request;
// its phase-1 result checks it is still the latest before registering, showing
// or sharing anything. The phase-1 result also checks the owner captured at
// invocation is still alive: the owning window can close, be destroyed, or be
// recreated while phase 1 enumerates, and settleAll on "closed" cannot reach a
// request that has not registered yet — so the late answer fails open to
// cancelled before any shortcut, registration or payload. Checks and sends use
// the owner, never the module-global mainWindow: on macOS the window can be
// closed and recreated mid-enumeration, and a late answer from the closed owner
// must cancel even though a newer window already lives.
let screenPickerRequestEpoch = 0;

/** How long a resume hint stays valid for the next display-media request. */
export const SCREEN_PICKER_RESUME_MAX_AGE_MS = 30_000;

interface ScreenPickerResumeHint {
  id: string;
  name: string;
  isFullScreen: boolean;
  audio: boolean;
  at: number;
}

interface LastSharedSource {
  id: string;
  name: string;
  isFullScreen: boolean;
  at: number;
}

let pendingScreenPickerResume: ScreenPickerResumeHint | null = null;

// The shell remembers the last source the user actually shared (id + name +
// fullscreen + timestamp), persisted in userData so an update relaunch keeps
// it. A page-supplied resume hint is only accepted if it matches this record,
// which limits a forged preselection to re-sharing the source the user already
// shared (and the 30 s hint window still applies). The renderer cannot write
// this file (it is not a renderer-writable config field).
const LAST_SHARED_FILE = "last-shared-source.json";

function lastSharedPath(): string | null {
  try {
    return join(app.getPath("userData"), LAST_SHARED_FILE);
  } catch (_) {
    return null;
  }
}

function parseLastSharedSource(raw: unknown): LastSharedSource | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (
    typeof value.id !== "string" ||
    value.id.length === 0 ||
    value.id.length > 512
  ) {
    return null;
  }
  if (typeof value.name !== "string" || value.name.length > 1024) return null;
  if (typeof value.isFullScreen !== "boolean") return null;
  if (typeof value.at !== "number" || !Number.isFinite(value.at)) return null;
  return {
    id: value.id,
    name: value.name,
    isFullScreen: value.isFullScreen,
    at: value.at,
  };
}

function readLastSharedSource(): LastSharedSource | null {
  try {
    const file = lastSharedPath();
    if (!file) return null;
    return parseLastSharedSource(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch (_) {
    return null;
  }
}

function recordLastSharedSource(video: { id?: unknown; name?: unknown }): void {
  try {
    const id = typeof video?.id === "string" ? video.id : "";
    if (!id) return;
    const file = lastSharedPath();
    if (!file) return;
    const record: LastSharedSource = {
      id,
      name: typeof video.name === "string" ? video.name : "",
      isFullScreen: id.startsWith("screen"),
      at: Date.now(),
    };
    fs.mkdirSync(join(file, ".."), { recursive: true });
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(record));
    fs.renameSync(temp, file);
  } catch (_) {
    /* best effort: a missing record only means the next hint is rejected */
  }
}

function hintMatchesLastShared(
  hint: Pick<ScreenPickerResumeHint, "id" | "name" | "isFullScreen">,
): boolean {
  const last = readLastSharedSource();
  return (
    !!last &&
    last.id === hint.id &&
    last.name === hint.name &&
    last.isFullScreen === hint.isFullScreen
  );
}

function parseScreenPickerResume(
  raw: unknown,
): Omit<ScreenPickerResumeHint, "at"> | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (
    typeof value.id !== "string" ||
    value.id.length === 0 ||
    value.id.length > 512
  ) {
    return null;
  }
  if (typeof value.name !== "string" || value.name.length > 1024) return null;
  if (typeof value.isFullScreen !== "boolean") return null;
  if (typeof value.audio !== "boolean") return null;
  return {
    id: value.id,
    name: value.name,
    isFullScreen: value.isFullScreen,
    audio: value.audio,
  };
}

function takeScreenPickerResume(): ScreenPickerResumeHint | null {
  const hint = pendingScreenPickerResume;
  pendingScreenPickerResume = null;
  if (hint && Date.now() - hint.at > SCREEN_PICKER_RESUME_MAX_AGE_MS) {
    return null;
  }
  return hint;
}

/** Drops a pending resume hint (window closed / explicit cancel). */
export function clearScreenPickerResume(): void {
  pendingScreenPickerResume = null;
}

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

// The native context menu is built from what the right-click actually hit.
// Electron fires `context-menu` for every right-click on the page, and Stoat draws
// its own menus in the DOM for messages, channels, users and notifications, so the
// native menu has to earn its place: it shows the actions the target supports and
// stays silent when it has none to add, which leaves the page's own menu as the only
// one on a message body, an avatar or a sidebar channel — except on the composer,
// whose marked root adds the formatting actions on top of whatever the right-click
// supports.

/** Edit actions in menu order; each is offered only when the target supports it. */
type EditRole =
  NonNullable<Electron.MenuItemConstructorOptions["role"]> | "pasteAsPlainText";

const EDIT_ACTIONS: {
  role: EditRole;
  label: string;
  flag?: keyof Electron.EditFlags;
}[] = [
  { role: "undo", label: "Undo", flag: "canUndo" },
  { role: "redo", label: "Redo", flag: "canRedo" },
  { role: "cut", label: "Cut", flag: "canCut" },
  { role: "copy", label: "Copy", flag: "canCopy" },
  { role: "paste", label: "Paste", flag: "canPaste" },
  // pasteAsPlainText is a runtime role the typings no longer list
  { role: "pasteAsPlainText", label: "Paste as Plain Text", flag: "canPaste" },
  { role: "delete", label: "Delete", flag: "canDelete" },
  { role: "selectAll", label: "Select All", flag: "canSelectAll" },
];

/** A role item: the label keeps the menu readable, the role carries the action. */
const roleItem = (label: string, role: EditRole) =>
  new MenuItem({ label, role } as Electron.MenuItemConstructorOptions);

/**
 * The link a menu can act on. `linkURL` is set only for a hit on an anchor, and
 * only http/https links are offered — anything else (a `file:` or `data:` link)
 * would otherwise be handed to the OS shell.
 */
function linkHref(raw: string): string | null {
  try {
    const { protocol } = new URL(raw);
    if (protocol !== "http:" && protocol !== "https:") return null;
    return raw;
  } catch {
    return null;
  }
}

/**
 * The items the native context menu shows for a right-click, in menu order: the
 * edit actions the target supports, then the spelling entries — suggestions and
 * Add to dictionary when the hit found a misspelling, and Toggle spellcheck on any
 * editable target or on a read-only misspelling — then Copy Link / Open Link for a
 * link. An empty result means the right-click added nothing of its own; the caller
 * may still append the composer's formatting actions, or leave the menu unshown so
 * the page's own menu stays the only one.
 */
function contextMenuItems(params: Electron.ContextMenuParams): MenuItem[] {
  const sections: MenuItem[][] = [];

  const edit: MenuItem[] = [];
  for (const action of EDIT_ACTIONS) {
    if (action.flag && !params.editFlags[action.flag]) continue;
    // the history actions are separated from the clipboard actions, as the Edit
    // menu separates them
    if (action.role === "cut" && edit.some((item) => item.role === "redo")) {
      edit.push(new MenuItem({ type: "separator" }));
    }
    edit.push(roleItem(action.label, action.role));
  }
  if (edit.length > 0) sections.push(edit);

  // a selection outside an editable element still has to be copyable: the edit
  // flags normally carry Copy / Select All there, so this only fires when they do not
  if (
    !params.isEditable &&
    params.selectionText &&
    !edit.some((item) => item.role === "copy")
  ) {
    sections.push([
      roleItem("Copy", "copy"),
      roleItem("Select All", "selectAll"),
    ]);
  }

  const spelling: MenuItem[] = [];
  for (const suggestion of params.dictionarySuggestions) {
    spelling.push(
      new MenuItem({
        label: suggestion,
        click: () => mainWindow.webContents.replaceMisspelling(suggestion),
      }),
    );
  }

  // allow users to add the misspelled word to the dictionary
  if (params.misspelledWord) {
    spelling.push(
      new MenuItem({
        label: "Add to dictionary",
        click: () =>
          mainWindow.webContents.session.addWordToSpellCheckerDictionary(
            params.misspelledWord,
          ),
      }),
    );
  }

  // the toggle rides along with the spelling entries: any editable target offers it,
  // misspelling or not, while the suggestions and Add to dictionary above stay
  // conditional on what the hit found
  if (params.isEditable || spelling.length > 0) {
    spelling.push(
      new MenuItem({
        label: "Toggle spellcheck",
        click() {
          config.spellchecker = !config.spellchecker;
        },
      }),
    );
    sections.push(spelling);
  }

  const link = linkHref(params.linkURL);
  if (link) {
    sections.push([
      new MenuItem({
        label: "Copy Link",
        click: () => clipboard.writeText(link),
      }),
      new MenuItem({
        label: "Open Link",
        click: () => void shell.openExternal(link),
      }),
    ]);
  }

  const items: MenuItem[] = [];
  for (const section of sections) {
    if (items.length > 0) items.push(new MenuItem({ type: "separator" }));
    items.push(...section);
  }
  return items;
}

/**
 * The attribute every custom context menu root in the page carries, so a
 * right-click landing on the page's own menu can be recognised. Stoat draws those
 * menus in the DOM for messages, channels, users and notifications; the attribute
 * is the single stable marker for that root (and for the submenus it renders),
 * which leaves the native menu to consult the page instead of guessing from the
 * click's edit flags — a selected message still carries `selectionText` and a
 * message link still carries `linkURL`, so those flags do not say whether the page
 * already drew a menu over the point.
 */
export const CONTEXT_MENU_MARKER = "data-stoat-context-menu";

/**
 * The attribute the composer editor's root carries, so a right-click landing on
 * the composer can be recognised and offered the formatting actions. The page
 * sets it when it creates the composer's editor, the same stable marker
 * contract as the context-menu root.
 */
export const COMPOSER_MARKER = "data-stoat-composer";

/** Composer formatting actions in menu order; each applies to the focused
 *  composer, the one the page considers focused when the item is clicked. */
const COMPOSER_FORMAT_ACTIONS: { action: string; label: string }[] = [
  { action: "bold", label: "Bold" },
  { action: "italic", label: "Italic" },
  { action: "strikethrough", label: "Strikethrough" },
  { action: "inlineCode", label: "Inline Code" },
  { action: "codeBlock", label: "Code Block" },
  { action: "quote", label: "Quote" },
  { action: "spoiler", label: "Spoiler" },
];

/**
 * The formatting items a right-click on the composer appends after the native
 * items: each one asks the page to apply the action through
 * `window.__stoatComposerFormat`, which the page installs on import and the
 * focused composer's editor view carries the edit.
 */
function composerFormatItems(): MenuItem[] {
  return COMPOSER_FORMAT_ACTIONS.map(
    ({ action, label }) =>
      new MenuItem({
        label,
        click: () =>
          void mainWindow.webContents.executeJavaScript(
            `window.__stoatComposerFormat?.apply(${JSON.stringify(action)}) ?? false`,
          ),
      }),
  );
}

/** The generation of the latest right-click, so a late ownership answer from a
 *  superseded click cannot pop a second menu. */
let contextMenuGeneration = 0;

/** A finite coordinate, so a missing or NaN axis cannot poison the script text. */
const coordinate = (value: number): string =>
  Number.isFinite(value) ? String(value) : "0";

/**
 * The page-side ownership check, as script text: whether the point the right-click
 * hit sits inside a custom context menu root, and inside the composer. `params.x/y`
 * are relative to the window, the same viewport coordinate space `elementFromPoint`
 * answers in, so the point compares directly — a hit anywhere inside a marked root,
 * or one of its children (`closest` walks up), answers both questions at once. The
 * roots are drawn by the page in response to the same right-click, so the probe waits
 * a frame before reading them, with a timer racing it: a window that is hidden or
 * occluded may never paint, and an unsettled check would leave the native menu
 * unshown forever.
 */
function contextMenuOwnershipScript(
  params: Electron.ContextMenuParams,
): string {
  const x = coordinate(params.x);
  const y = coordinate(params.y);

  return `new Promise((resolve) => {
  let settled = false;
  const done = (value) => {
    if (settled) return;
    settled = true;
    resolve(value);
  };
  const probe = () => {
    try {
      const hit = document.elementFromPoint(${x}, ${y});
      done({
        menu: !!hit && !!hit.closest("[${CONTEXT_MENU_MARKER}]"),
        composer: !!hit && !!hit.closest("[${COMPOSER_MARKER}]"),
      });
    } catch (_) {
      done({ menu: false, composer: false });
    }
  };
  requestAnimationFrame(probe);
  setTimeout(probe, 50);
})`;
}

/**
 * The page's answer to the script above — which roots the point sits in — or the
 * fallback when the query itself fails (a destroyed frame, a page that rejects the
 * script), so an unavailable answer falls back to the native menu rather than to
 * silence.
 */
async function pageContextMenuOwnership(
  window: BrowserWindow,
  params: Electron.ContextMenuParams,
): Promise<{ menu: boolean; composer: boolean }> {
  try {
    const owned = await window.webContents.executeJavaScript(
      contextMenuOwnershipScript(params),
      true,
    );
    return {
      menu: owned?.menu === true,
      composer: owned?.composer === true,
    };
  } catch (_) {
    return { menu: false, composer: false };
  }
}

/**
 * Create the main application window
 */
export function createMainWindow() {
  // a new window never inherits an unconsumed hint from a previous one
  pendingScreenPickerResume = null;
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

  // configure the context menu: the native actions for what the right-click hit
  mainWindow.webContents.on("context-menu", (_, params) => {
    const items = contextMenuItems(params);

    // the page may have drawn its own menu over the point, and the right-click may
    // have landed on the composer: the ownership answer decides whether the page's
    // menu stays the only one and whether the formatting actions join the menu. The
    // answer arrives a frame later, so a right-click in between supersedes this one
    // and its stale answer has to be dropped instead of popping a second menu
    const generation = ++contextMenuGeneration;
    void (async () => {
      const ownership = await pageContextMenuOwnership(mainWindow, params);
      if (ownership.menu) return;
      if (generation !== contextMenuGeneration) return;

      // the composer's formatting actions follow the native items, separated from
      // them; with neither the right-click's own items nor the formatting actions to
      // offer there is nothing to show, so the page's menu stays the only one
      const menuItems = ownership.composer
        ? [
            ...items,
            ...(items.length > 0 ? [new MenuItem({ type: "separator" })] : []),
            ...composerFormatItems(),
          ]
        : items;
      if (menuItems.length === 0) return;

      const menu = new Menu();
      for (const item of menuItems) menu.append(item);
      menu.popup();
    })();
  });

  // A picker request belongs to the window whose picker it opened: when that
  // window closes, its unanswered requests are settled (callbacks answer
  // cancelled, listeners removed) instead of leaking into the next window.
  mainWindow.on("closed", () => {
    clearScreenPickerResume();
    settleAllScreenPickerRequests();
  });

  // Create display media request handler
  session.defaultSession.setDisplayMediaRequestHandler(
    (request, originalCallback) => {
      // The request belongs to the window whose page opened it. On macOS the main
      // window can be closed and recreated while phase 1 is enumerating — the
      // module-global mainWindow then points at the new window — so capture the
      // owner now: every liveness check and every picker or thumbnail send below
      // uses it, and a late answer from a closed owner fails open to cancelled
      // instead of registering or sharing against the window that outlived it.
      const ownerWindow = mainWindow;
      const callback = async (streams: Electron.Streams) => {
        try {
          if (streams.video) await startVirtualMic();
        } catch (e) {
          console.error("Virtual mic setup error", e);
        } finally {
          if (streams.video) recordLastSharedSource(streams.video);
          originalCallback(streams);
        }
      };
      // One-shot resume hint: consumed at invocation so a cancelled/superseded
      // or failed request cannot leave it armed for a later normal share.
      const resumeHint = takeScreenPickerResume();
      // No thumbnails: without this Electron captures a 150x150 screenshot of
      // every screen and every open window (which the picker never shows) before
      // it can answer, which is the ~3 s delay before the picker appears.
      const pickerStartedAt = Date.now();
      const requestId = ++screenPickerRequestEpoch;
      // Invocation order defines "latest": phase 1 is asynchronous and an older
      // request may still be enumerating when this one opens — settleAll below
      // only reaches requests that already registered, so the older request is
      // still superseded here even though settleAll cannot see it.
      noteScreenPickerRequestLatest(requestId);
      // A new request supersedes any earlier one whose thumbnails are still in
      // flight: settle the earlier request so its late batch is dropped and its
      // display-media callback answers cancelled instead of lingering.
      settleAllScreenPickerRequests();
      desktopCapturer
        .getSources({
          types: ["screen", "window"],
          fetchWindowIcons: !resumeHint,
          thumbnailSize: { width: 0, height: 0 },
        })
        .then((sources) => {
          // Phase 1 can land after a newer invocation superseded this request:
          // answer only this request's own display-media callback — no
          // registration, no picker payload, and no single-source shortcut that
          // would share a stale source list.
          if (screenPickerRequestSuperseded(requestId)) {
            originalCallback(null);
            return;
          }
          // The owner can close, be destroyed, or be recreated while phase 1 was
          // enumerating: settleAll on "closed" cannot reach a request that has
          // not registered yet, and no newer request supersedes this one, so
          // fail open to cancelled before any shortcut, registration or
          // payload — the single-source shortcut below would otherwise share
          // after the window is gone, the multi-source path would register and
          // settle against a dead window, and on a macOS recreation the check
          // must read the owner, not the global mainWindow (already the new one).
          if (ownerWindow.isDestroyed()) {
            originalCallback(null);
            return;
          }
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
            // No picker grid is shown, so no thumbnails are ever sent and no
            // listener is registered: answer directly.
            callback(
              request.audioRequested ? streamsFor(0) : { video: sources[0] },
            );
            return;
          }
          if (
            resumeHint &&
            Date.now() - resumeHint.at <= SCREEN_PICKER_RESUME_MAX_AGE_MS &&
            hintMatchesLastShared(resumeHint)
          ) {
            // Exact match on the same key conventions as thumbnails/cards:
            // id + name + isFullScreen. Found -> share immediately, no picker
            // payload, no thumbnails. Sound follows the page's saved preference
            // only when the shell's real per-source decision allows it.
            const idx = sources.findIndex(
              (source) =>
                source.id === resumeHint.id &&
                source.name === resumeHint.name &&
                source.id.startsWith("screen") === resumeHint.isFullScreen,
            );
            if (idx !== -1) {
              const decision = audio[idx];
              const canAudio =
                resumeHint.audio &&
                request.audioRequested &&
                Boolean(decision) &&
                (decision.kind === "system" || decision.kind === "app") &&
                Boolean(decision.device);
              callback(canAudio ? streamsFor(idx) : { video: sources[idx] });
              return;
            }
          }
          // One compact timing line per picker open, for Windows measurements:
          // timings and counts only, never source titles or names.
          const timing = {
            phase1: 0,
            first: null as number | null,
            full: null as number | null,
          };
          let timingLogged = false;
          const logTiming = (fullState?: string) => {
            if (timingLogged) return;
            timingLogged = true;
            const first = timing.first === null ? "-" : `${timing.first}ms`;
            const full =
              fullState ?? (timing.full === null ? "-" : `${timing.full}ms`);
            console.log(
              `[screen-picker] phase1=${timing.phase1}ms first=${first} full=${full} sources=${sources.length}`,
            );
          };
          beginScreenPickerRequest(
            requestId,
            (_, idx: number, wantsAudio: boolean) => {
              // The picker answered — submit or cancel: the request is settled
              // (its listener removed) and any thumbnail batch still in flight
              // is dropped before it sends.
              logTiming("skipped");
              settleScreenPickerRequest(requestId, () => {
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
              });
            },
            () => {
              logTiming("skipped");
              originalCallback(null);
            },
          );
          ownerWindow.webContents.send(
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
                // Stable id and epoch so the page can match a thumbnail batch
                // back to this exact entry (id + name + isFullScreen) and drop
                // batches left over from an earlier picker open.
                id: source.id,
                requestId,
              };
            }),
          );
          timing.phase1 = Date.now() - pickerStartedAt;
          // Phase 2: progressive previews for the picker grid. The picker is
          // already open by now (phase 1 skipped thumbnails), so these captures
          // only ever enrich cards. Screens are few and fast, so capture them at
          // the final 640x360 size immediately. Windows capture first at 320x180
          // (a quarter of the pixels — fast enough for cards to appear promptly
          // when many windows are open) and upgrade once to 640x360 only while
          // this request is still active; a fast submit/cancel skips the upgrade.
          // Every send is exact-match only: a source that vanished, closed or was
          // renamed keeps its placeholder — keyed on id + name + isFullScreen,
          // never guessed by index. No polling, caching or captures while closed.
          const phase1Keys = new Set(
            sources.map(
              (source) =>
                `${source.id}
${source.name}
${source.id.startsWith("screen")}`,
            ),
          );
          const active = () =>
            screenPickerRequestActive(requestId) && !ownerWindow.isDestroyed();
          const sendThumbnails = (
            captured: Electron.DesktopCapturerSource[],
          ): number => {
            if (!active()) return 0;
            const thumbnails: {
              id: string;
              name: string;
              isFullScreen: boolean;
              image: string;
            }[] = [];
            for (const source of captured) {
              if (source.thumbnail.isEmpty()) continue;
              const key = `${source.id}
${source.name}
${source.id.startsWith("screen")}`;
              if (!phase1Keys.has(key)) continue;
              // toDataURL() is PNG; toJPEG() returns a Buffer (the ~1-2 MB
              // budget for ~20 sources is JPEG, not PNG).
              const image = `data:image/jpeg;base64,${source.thumbnail
                .toJPEG(85)
                .toString("base64")}`;
              thumbnails.push({
                id: source.id,
                name: source.name,
                isFullScreen: source.id.startsWith("screen"),
                image,
              });
            }
            if (thumbnails.length === 0) return 0;
            if (timing.first === null)
              timing.first = Date.now() - pickerStartedAt;
            ownerWindow.webContents.send("screenPickerThumbnails", {
              requestId,
              thumbnails,
            });
            return thumbnails.length;
          };
          if (!active()) return; // settled or closed between payload and captures
          const hasScreens = sources.some((s) => s.id.startsWith("screen"));
          const hasWindows = sources.some((s) => s.id.startsWith("window"));
          const screensDone = hasScreens
            ? desktopCapturer
                .getSources({
                  types: ["screen"],
                  fetchWindowIcons: false,
                  thumbnailSize: { width: 640, height: 360 },
                })
                .then((captured) => {
                  sendThumbnails(captured);
                })
                .catch(() => {})
            : Promise.resolve();
          const windowsDone = hasWindows
            ? desktopCapturer
                .getSources({
                  types: ["window"],
                  fetchWindowIcons: false,
                  thumbnailSize: { width: 320, height: 180 },
                })
                .then((captured) => {
                  const sent = sendThumbnails(captured);
                  if (sent === 0 || !active()) return;
                  return desktopCapturer
                    .getSources({
                      types: ["window"],
                      fetchWindowIcons: false,
                      thumbnailSize: { width: 640, height: 360 },
                    })
                    .then((full) => {
                      sendThumbnails(full);
                    })
                    .catch(() => {});
                })
                .catch(() => {})
            : Promise.resolve();
          Promise.all([screensDone, windowsDone]).then(() => {
            if (timing.full === null) {
              timing.full = Date.now() - pickerStartedAt;
              logTiming();
            }
          });
        })
        .catch(() =>
          settleScreenPickerRequest(requestId, () => originalCallback(null)),
        );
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

// One-shot screen-share resume hint from the main window's renderer. The next
// display-media request consumes it; valid only for the owner window, a small
// shape, and the last source the user actually shared (persisted across an
// update relaunch). A hint for any other source — e.g. a forged preselection of
// the primary screen — is rejected and the normal picker opens. Cleared by
// null/cancel/expiry.
ipcMain.handle(
  "screenPickerResume",
  (event: Electron.IpcMainInvokeEvent, raw: unknown) => {
    const owner = mainWindow;
    if (!owner || owner.isDestroyed() || event?.sender !== owner.webContents) {
      return false;
    }
    if (raw === null) {
      pendingScreenPickerResume = null;
      return true;
    }
    const parsed = parseScreenPickerResume(raw);
    if (!parsed || !hintMatchesLastShared(parsed)) {
      pendingScreenPickerResume = null;
      return false;
    }
    pendingScreenPickerResume = { ...parsed, at: Date.now() };
    return true;
  },
);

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
