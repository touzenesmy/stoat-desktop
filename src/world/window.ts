import { contextBridge, ipcRenderer } from "electron";

import { version } from "../../package.json";
import type {
  VoiceKeyBindings,
  VoiceKeyEvent,
  VoiceKeyStatus,
} from "../native/voiceKeys/types";

// mirrors UpdateState in src/native/update.ts (kept local: the preload must not
// pull main-process modules into its bundle)
interface DesktopUpdateState {
  phase:
    | "idle"
    | "downloaded"
    | "installing"
    | "failed"
    | "updated"
    | "checking"
    | "downloading"
    | "uptodate"
    | "checkerror";
  current: string;
  latest?: string;
  error?: string;
  channel?: "main" | "prerelease";
  rollback?: boolean;
}

// stoat:// links wait in the main process until the app is ready for them,
// so a reload before then loses nothing
let onNavigate: ((path: string) => void) | undefined;
async function takeNavigation() {
  const pending: { id: number; target: string } | null =
    await ipcRenderer.invoke("takeNavigation");
  if (pending && onNavigate) {
    onNavigate(pending.target);
    ipcRenderer.send("navigationDone", pending.id);
  }
}
ipcRenderer.on("navigate", () => {
  if (onNavigate) void takeNavigation();
});

contextBridge.exposeInMainWorld("native", {
  versions: {
    node: () => process.versions.node,
    chrome: () => process.versions.chrome,
    electron: () => process.versions.electron,
    desktop: () => version,
  },

  // fork: the in-app update button (patch-web/patch-update.js). The shell never
  // shows a dialog: it publishes its state here and the renderer draws a button.
  //   idle | downloaded | installing | failed | updated | checking |
  //   downloading | uptodate | checkerror
  update: {
    state: () =>
      ipcRenderer.invoke("update:state") as Promise<DesktopUpdateState>,
    onState: (callback: (state: DesktopUpdateState) => void) => {
      ipcRenderer.on("update:state", (_event, next: DesktopUpdateState) =>
        callback(next),
      );
    },
    restart: () => ipcRenderer.invoke("update:restart"),
    // One-shot launch fact for the update-relaunch auto-rejoin: true only when
    // this process was started by an update/rollback restart, false otherwise.
    relaunchInfo: () =>
      ipcRenderer.invoke("update:relaunchInfo") as Promise<{
        relaunchedForUpdate: boolean;
        at?: number;
        from?: string;
        to?: string;
      }>,
    openLog: () => ipcRenderer.invoke("update:openLog"),
    check: () => ipcRenderer.invoke("update:check"),
    channel: () =>
      ipcRenderer.invoke("update:channel") as Promise<{
        channel: "main" | "prerelease";
        supported: boolean;
      }>,
    setChannel: (channel: "main" | "prerelease") =>
      ipcRenderer.invoke("update:setChannel", channel) as Promise<{
        channel: "main" | "prerelease";
        current: string;
        latest?: string;
        relation?: "same" | "upgrade" | "rollback" | "none" | "error";
        error?: string;
      }>,
  },

  // fork: system idle time for the AFK reporter (see native/idle.ts). Only a
  // duration and a state word leave the shell — no input content.
  systemIdle: () =>
    ipcRenderer.invoke("system:idle") as Promise<{
      state: "active" | "idle" | "locked" | "unknown";
      seconds: number;
    }>,

  minimise: () => ipcRenderer.send("minimise"),
  maximise: () => ipcRenderer.send("maximise"),
  close: () => ipcRenderer.send("close"),

  setBadgeCount: (count: number) => ipcRenderer.send("setBadgeCount", count),

  onceScreenPicker: (
    onScreenPick: (
      sources: {
        idx: number;
        name: string;
        isFullScreen: boolean;
        // What the sound box means for this source: the whole computer
        // ("system"), this one app ("app", Windows per-app loopback), or nothing
        // ("none"). Absent on older shells.
        audio?: "system" | "app" | "none";
        image?: string;
        // Stable per-source id (the desktopCapturer id) and the picker-request
        // epoch, so a thumbnail batch can be matched back to the entry it
        // enriches. Absent on older shells.
        id?: string;
        requestId?: number;
      }[],
    ) => void,
  ) => {
    const eventName = "screenPicker";
    ipcRenderer.removeAllListeners(eventName);
    ipcRenderer.once(eventName, (_, sources) => onScreenPick(sources));
  },
  screenPickerCallback: (idx: number, audio: boolean) =>
    ipcRenderer.send("screenPickerCallback", idx, audio),

  // fork: one-shot hint for resuming the last screen-share source without
  // reopening the picker. The shell accepts it only when it matches the last
  // source the user actually shared (persisted across an update relaunch) and
  // consumes it on the next display-media request (exact id + name + isFullScreen
  // match) or drops it on cancel/expiry; `null` clears it. Resolves false on
  // invalid input, wrong window, or a hint for any other source. Absent on older
  // shells.
  screenPickerResume: (
    hint: {
      id: string;
      name: string;
      isFullScreen: boolean;
      audio: boolean;
    } | null,
  ) => ipcRenderer.invoke("screenPickerResume", hint) as Promise<boolean>,

  // fork: phase-2 picker thumbnails. Progressive batches per picker open, sent
  // after the picker is already on screen, carrying JPEG data URLs for the
  // sources that still enumerate (screens at 640x360, windows at 320x180 first,
  // then a 640x360 window upgrade). The page matches on requestId + id + name +
  // isFullScreen and keeps placeholders for anything unmatched; later batches
  // overwrite earlier previews, and a batch is dropped when stale or after
  // close. Returns the cleanup: unsubscribe on submit, cancel, close. Absent on
  // older shells.
  onScreenPickerThumbnails: (
    onThumbnails: (batch: {
      requestId: number;
      thumbnails: {
        id: string;
        name: string;
        isFullScreen: boolean;
        image: string;
      }[];
    }) => void,
  ) => {
    const listener = (_: unknown, batch: Parameters<typeof onThumbnails>[0]) =>
      onThumbnails(batch);
    ipcRenderer.on("screenPickerThumbnails", listener);
    return () => void ipcRenderer.off("screenPickerThumbnails", listener);
  },

  // fork: pop-out screen-share windows. The renderer opens its own
  // same-origin `stoat-popout-<sid>` about:blank window per stream and writes
  // the MediaStreamTrack into it, so no IPC is needed — the shell only has to
  // allow those windows and size them. Absent on older shells.
  pip: {
    supported: true,
    focusMain: () => ipcRenderer.invoke("popout:focusMain") as Promise<boolean>,
  },

  isWayland: () => ipcRenderer.invoke("getIsWayland"),
  destroyVirtualMic: () => ipcRenderer.invoke("destroyVirtualMic"),

  onNavigate: (callback: (path: string) => void) => {
    onNavigate = callback;
    void takeNavigation();
  },

  voiceKeys: {
    /** pass the binds while in a call, `null` when leaving to stop listening */
    setBindings: (bindings: VoiceKeyBindings | null) =>
      ipcRenderer.invoke(
        "voiceKeys:setBindings",
        bindings,
      ) as Promise<VoiceKeyStatus>,
    getStatus: () =>
      ipcRenderer.invoke("voiceKeys:getStatus") as Promise<VoiceKeyStatus>,
    /** Kept for the web bridge; focused input needs no OS permission */
    requestPermission: () =>
      ipcRenderer.invoke("voiceKeys:requestPermission") as Promise<boolean>,
    onEvent: (callback: (event: VoiceKeyEvent) => void) => {
      const listener = (_: unknown, event: VoiceKeyEvent) => callback(event);
      ipcRenderer.on("voiceKeys:event", listener);
      return () => void ipcRenderer.off("voiceKeys:event", listener);
    },
    onStatus: (callback: (status: VoiceKeyStatus) => void) => {
      const listener = (_: unknown, status: VoiceKeyStatus) => callback(status);
      ipcRenderer.on("voiceKeys:status", listener);
      return () => void ipcRenderer.off("voiceKeys:status", listener);
    },
  },
});
