import { contextBridge, ipcRenderer } from "electron";

import { version } from "../../package.json";

// mirrors UpdateState in src/native/update.ts (kept local: the preload must not
// pull main-process modules into its bundle)
interface DesktopUpdateState {
  phase:
    | "idle"
    | "available"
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
  url?: string;
  error?: string;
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
  //   idle | available | downloaded | installing | failed | updated
  update: {
    state: () =>
      ipcRenderer.invoke("update:state") as Promise<DesktopUpdateState>,
    check: () =>
      ipcRenderer.invoke("update:check") as Promise<{
        available: boolean;
        current: string;
        latest?: string;
        url?: string;
      }>,
    onState: (callback: (state: DesktopUpdateState) => void) => {
      ipcRenderer.on("update:state", (_event, next: DesktopUpdateState) =>
        callback(next),
      );
    },
    restart: () => ipcRenderer.invoke("update:restart"),
    openPage: () => ipcRenderer.invoke("update:open"),
    openLog: () => ipcRenderer.invoke("update:openLog"),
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
        image?: string;
      }[],
    ) => void,
  ) => {
    const eventName = "screenPicker";
    ipcRenderer.removeAllListeners(eventName);
    ipcRenderer.once(eventName, (_, sources) => onScreenPick(sources));
  },
  screenPickerCallback: (idx: number, audio: boolean) =>
    ipcRenderer.send("screenPickerCallback", idx, audio),

  isWayland: () => ipcRenderer.invoke("getIsWayland"),
  destroyVirtualMic: () => ipcRenderer.invoke("destroyVirtualMic"),

  onNavigate: (callback: (path: string) => void) => {
    onNavigate = callback;
    void takeNavigation();
  },
});
