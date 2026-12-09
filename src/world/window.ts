import { contextBridge, ipcRenderer } from "electron";

import { version } from "../../package.json";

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
  // `phase` is "downloaded" (click = install + restart), "available" (click =
  // open the releases page) or "idle".
  update: {
    state: () =>
      ipcRenderer.invoke("update:state") as Promise<{
        phase: "idle" | "downloaded" | "available";
        current: string;
        latest?: string;
        url?: string;
      }>,
    check: () =>
      ipcRenderer.invoke("update:check") as Promise<{
        available: boolean;
        current: string;
        latest?: string;
        url?: string;
      }>,
    onState: (
      callback: (state: {
        phase: "idle" | "downloaded" | "available";
        current: string;
        latest?: string;
        url?: string;
      }) => void,
    ) => {
      const handler = (
        _event: unknown,
        next: {
          phase: "idle" | "downloaded" | "available";
          current: string;
          latest?: string;
          url?: string;
        },
      ) => callback(next);
      ipcRenderer.on("update:state", handler);
    },
    restart: () => ipcRenderer.invoke("update:restart"),
    openPage: () => ipcRenderer.invoke("update:open"),
  },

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
