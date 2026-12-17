// Pop-out screen-share windows.
//
// A call can be shared into the main window and into a small frameless window
// the user drags onto a second monitor. The renderer opens that window itself:
//
//   window.open(
//     "about:blank",
//     "stoat-popout-<sid>",
//     "popup=yes,width=960,height=540,left=1920,top=40",
//   )
//
// so it is a same-process window with no page of its own — the renderer writes
// the MediaStreamTrack into the child document afterwards. There is no IPC and
// no shell window of its own: the shell only recognises the request, sizes the
// window and keeps it from navigating away. `about:blank` is the target because
// the document starts blank; Electron resolves an empty URL to `about:blank`
// too, so both spellings are accepted.
//
// Kept free of Electron imports (only a type import): test/popout.test.mjs
// bundles this file with esbuild and runs it in plain Node.
import type { BrowserWindowConstructorOptions } from "electron";

export const POPOUT_FRAME_PREFIX = "stoat-popout-";

/**
 * The session id after the prefix. Windows may append `.`-separated segments to
 * a frame name, but the renderer never uses one, and an id that is not a plain
 * token cannot be trusted to name one pop-out. Up to 64 characters: the request
 * spec capped the whole frame name at 80 characters, and the prefix plus a 64
 * character id lands at 77, inside both readings.
 */
const POPOUT_FRAME_NAME = /^stoat-popout-[A-Za-z0-9_-]{1,64}$/;

const DEFAULT_WIDTH = 960;
const DEFAULT_HEIGHT = 540;

/** Chromium refuses to place a window narrower or shorter than this. */
const MIN_WIDTH = 320;
const MIN_HEIGHT = 180;
const MAX_WIDTH = 7680;
const MAX_HEIGHT = 4320;

export function isPopoutFrameName(frameName: string): boolean {
  return POPOUT_FRAME_NAME.test(frameName);
}

export function isPopoutRequest(
  url: string,
  frameName: string,
  fromMainWindow: boolean,
): boolean {
  return (
    fromMainWindow &&
    (url === "about:blank" || url === "") &&
    isPopoutFrameName(frameName)
  );
}

export interface PopoutFeatures {
  width: number;
  height: number;
  /** Only when the request carried one; otherwise the display decides. */
  x?: number;
  y?: number;
}

export interface PopoutWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/**
 * A coordinate along one axis of the work area. When the window is larger than
 * the work area the far edge sits before the near edge, and `clamp` returns the
 * far edge — placing the window outside the work area. The near edge wins
 * instead, so an oversized window overflows the far edge rather than escaping.
 */
function place(
  value: number,
  start: number,
  extent: number,
  size: number,
): number {
  return clamp(value, start, Math.max(start, start + extent - size));
}

/** Comma/space separated `key=value` pairs, keys matched case-insensitively. */
function featureFields(features: string): Map<string, string> {
  const fields = new Map<string, string>();
  for (const part of features.split(/[\s,]+/)) {
    const equals = part.indexOf("=");
    if (equals === -1) continue;
    fields.set(
      part.slice(0, equals).toLowerCase(),
      part.slice(equals + 1).trim(),
    );
  }
  return fields;
}

/** A size: ignored unless it is finite and positive, so garbage falls back. */
function sizeField(
  fields: Map<string, string>,
  key: string,
  fallback: number,
): number {
  const raw = fields.get(key);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** A position: kept only as a finite integer, so `left=1.5` is dropped. */
function positionField(
  fields: Map<string, string>,
  keys: string[],
): number | undefined {
  for (const key of keys) {
    const raw = fields.get(key);
    if (raw === undefined) continue;
    const value = Number(raw);
    if (Number.isInteger(value)) return value;
  }
  return undefined;
}

export function parsePopoutFeatures(features: string): PopoutFeatures {
  const fields = featureFields(features);
  const parsed: PopoutFeatures = {
    width: sizeField(fields, "width", DEFAULT_WIDTH),
    height: sizeField(fields, "height", DEFAULT_HEIGHT),
  };
  const x = positionField(fields, ["left", "x"]);
  const y = positionField(fields, ["top", "y"]);
  parsed.width = clamp(parsed.width, MIN_WIDTH, MAX_WIDTH);
  parsed.height = clamp(parsed.height, MIN_HEIGHT, MAX_HEIGHT);
  if (x !== undefined) parsed.x = x;
  if (y !== undefined) parsed.y = y;
  return parsed;
}

/**
 * The constructor options for a pop-out, sized and placed inside `workArea` so
 * a request cannot straddle two monitors or land off-screen. A work area smaller
 * than the minimum still floors at 320x180 rather than shrinking below what
 * Chromium will place; the window then starts on the near edge and overflows the
 * far edge instead of landing outside the work area. No webPreferences: an
 * `about:blank` child inherits them from the window that opened it.
 */
export function popoutWindowOptions(
  features: string,
  workArea: PopoutWorkArea,
): BrowserWindowConstructorOptions {
  const parsed = parsePopoutFeatures(features);
  const width = Math.max(MIN_WIDTH, Math.min(parsed.width, workArea.width));
  const height = Math.max(MIN_HEIGHT, Math.min(parsed.height, workArea.height));
  const options: BrowserWindowConstructorOptions = {
    width,
    height,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    alwaysOnTop: true,
    frame: false,
    resizable: true,
    fullscreenable: false,
    autoHideMenuBar: true,
    backgroundColor: "#000000",
    show: true,
  };
  if (parsed.x !== undefined) {
    options.x = place(parsed.x, workArea.x, workArea.width, width);
  }
  if (parsed.y !== undefined) {
    options.y = place(parsed.y, workArea.y, workArea.height, height);
  }
  return options;
}
