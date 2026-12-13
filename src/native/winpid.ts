// HWND -> owning process id, for per-app share audio.
//
// Chromium's "applicationLoopback:<pid>" needs the pid, and desktopCapturer only
// gives us the window handle ("window:<hwnd>:<n>"). user32's
// GetWindowThreadProcessId is the one call that maps one to the other; koffi
// loads it at runtime, so there is no build step and no compiler on the release
// runners. The module is Windows-only and required lazily below: on Linux and
// macOS the require never runs, so those builds neither ship nor load koffi and
// every window share stays silent.
//
// Only the pid is read. Nothing about the window — title, contents, keystrokes —
// is touched.

type PidLookup = (hwnd: number) => number | null;

let lookup: PidLookup | null | undefined;

export function pidOfWindow(hwnd: number): number | null {
  if (lookup === undefined) lookup = createLookup();
  return lookup ? lookup(hwnd) : null;
}

/**
 * Whether the native lookup can work at all — what the startup log records, so a
 * packaged app that lost koffi says so instead of silently having no window sound.
 */
export function winpidStatus(): "ok" | "missing" | "not-windows" {
  if (process.platform !== "win32") return "not-windows";
  if (lookup === undefined) lookup = createLookup();
  return lookup ? "ok" : "missing";
}

function createLookup(): PidLookup | null {
  if (process.platform !== "win32") return null;
  try {
    // Required lazily: koffi is a native module and only Windows builds ship it
    // (scripts/share-audio-pack.ts). A top-level import would make every other
    // platform fail to start the shell.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const koffi = require("koffi") as typeof import("koffi");
    const user32 = koffi.load("user32.dll");
    // Registered before the prototype below refers to it by name.
    koffi.pointer("stoatHwnd", koffi.opaque());
    const getWindowThreadProcessId = user32.func(
      "uint32 __stdcall GetWindowThreadProcessId(stoatHwnd hWnd, _Out_ uint32_t *pid)",
    );
    return (hwnd) => {
      const pid = [0];
      getWindowThreadProcessId(BigInt(hwnd), pid);
      return pid[0] > 0 ? pid[0] : null;
    };
  } catch (e) {
    console.error(
      "share audio: user32 unavailable, window shares carry no sound",
      e,
    );
    return null;
  }
}
