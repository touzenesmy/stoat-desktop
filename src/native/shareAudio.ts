// What sound a share can carry, and the capture device id that delivers it.
//
// Two device ids matter:
//   "loopback"                    Electron's system capture: every app on the
//                                 output device plus system sounds.
//   "applicationLoopback:<pid>"   Chromium's per-app loopback on Windows, opened
//                                 with AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK
//                                 + INCLUDE_TARGET_PROCESS_TREE. No feature flag,
//                                 Windows 10 2004 (build 19041) and later.
//
// Electron hands any string to Chromium as the device id; it only rewrites the
// exact "loopback" (to "loopbackWithoutChrome" when the page asks
// restrictOwnAudio, which is how a full-screen share stays out of its own call
// audio). Everything else passes through untouched, so a malformed id reaches
// Chromium's CHECK and takes the audio service down for the whole call — the id
// is therefore built only from a validated integer.
//
// Kept free of Electron imports: test/share-audio.test.mjs runs this file
// directly.

export type ShareAudioKind = "system" | "app" | "none";

/** Windows 10 2004 (20H1) is where process loopback starts working. */
export const MIN_PROCESS_LOOPBACK_BUILD = 19041;

export type AudioDevice = "loopback" | `applicationLoopback:${number}`;

export interface AudioDecision {
  kind: ShareAudioKind;
  /** Only for "system" and "app"; "none" must capture no audio at all. */
  device?: AudioDevice;
}

export interface AudioContext {
  /** process.platform */
  platform: string;
  /** Windows build number, 0 elsewhere (see windowsBuildNumber). */
  build: number;
  /** The shell's own pid: sharing a Stoat window must never carry the call. */
  selfPid: number;
  pidOfWindow: (hwnd: number) => number | null;
}

/** "10.0.22631" -> 22631. Anything unparseable is 0, i.e. "too old". */
export function windowsBuildNumber(release: string): number {
  const build = Number(release.split(".")[2]);
  return Number.isSafeInteger(build) && build > 0 ? build : 0;
}

export function shareAudioFor(
  sourceId: string,
  ctx: AudioContext,
): AudioDecision {
  // A whole screen can offer the computer's sound — where Electron provides the
  // loopback device, which is Windows only. Elsewhere the honest kind is "none":
  // promising "system" would leave the box ticked and the share silent.
  if (sourceId.startsWith("screen")) {
    return ctx.platform === "win32"
      ? { kind: "system", device: "loopback" }
      : { kind: "none" };
  }

  // Per-app loopback needs a window handle and Windows.
  if (!sourceId.startsWith("window:")) return { kind: "none" };
  if (ctx.platform !== "win32") return { kind: "none" };
  if (ctx.build < MIN_PROCESS_LOOPBACK_BUILD) return { kind: "none" };

  const hwnd = Number(sourceId.split(":")[1]);
  if (!Number.isSafeInteger(hwnd) || hwnd <= 0) return { kind: "none" };

  let pid: number | null;
  try {
    pid = ctx.pidOfWindow(hwnd);
  } catch {
    // A failed lookup must cost this one source its sound, never the picker:
    // this runs for every source before the dialog opens, and a throw here
    // cancels the display-media request (no share at all, screens included).
    return { kind: "none" };
  }
  // Chromium parses the id as a DWORD and its CHECK fires above UINT_MAX, which
  // would take the audio service down for the whole call.
  if (pid === null || !Number.isSafeInteger(pid) || pid <= 0)
    return { kind: "none" };
  if (pid > 0xffffffff) return { kind: "none" };
  if (pid === ctx.selfPid) return { kind: "none" };

  return { kind: "app", device: `applicationLoopback:${pid}` };
}
