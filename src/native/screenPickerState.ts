import { ipcMain } from "electron";

const SCREEN_PICKER_CALLBACK = "screenPickerCallback";

type ScreenPickerRequest = {
  listener: (
    event: Electron.IpcMainEvent,
    idx: number,
    wantsAudio: boolean,
  ) => void;
  /** Answers this request's display-media callback as cancelled. */
  answerCancelled: () => void;
};

/**
 * Live screen-picker requests, keyed by the epoch requestId sent with the picker
 * payload. Registering a request keeps its answer listener addressable, so a
 * superseding request, a phase-1 failure or the window closing can settle it:
 * the listener is removed — one answer can no longer complete two requests — and
 * the display-media callback answers cancelled (Electron's documented cancel).
 */
const screenPickerRequests = new Map<number, ScreenPickerRequest>();

/** Whether the request with this id is still waiting for an answer. */
export function screenPickerRequestActive(requestId: number): boolean {
  return screenPickerRequests.has(requestId);
}

/** Registers the request: its answer listener plus how to answer its display-
 * media callback as cancelled when it settles without a picker answer. */
export function beginScreenPickerRequest(
  requestId: number,
  listener: ScreenPickerRequest["listener"],
  answerCancelled: () => void,
): void {
  screenPickerRequests.set(requestId, { listener, answerCancelled });
  ipcMain.once(SCREEN_PICKER_CALLBACK, listener);
}

/**
 * Settles the request: removes its listener and runs `answer`, or the stored
 * `answerCancelled` when none is given. When the request was never registered
 * (phase 1 failed before the listener existed), an `answer` is still run — the
 * display-media request gets answered exactly once either way.
 */
export function settleScreenPickerRequest(
  requestId: number,
  answer?: () => void,
): void {
  const entry = screenPickerRequests.get(requestId);
  if (entry) {
    screenPickerRequests.delete(requestId);
    ipcMain.removeListener(SCREEN_PICKER_CALLBACK, entry.listener);
    (answer ?? entry.answerCancelled)();
    return;
  }
  if (answer) answer();
}

/** Settles every live request (a superseding open, or the window closing). */
export function settleAllScreenPickerRequests(): void {
  for (const requestId of [...screenPickerRequests.keys()]) {
    settleScreenPickerRequest(requestId);
  }
}

/** The newest request id opened, in handler-invocation order. Phase 1 is
 * asynchronous: an older request can still be enumerating when a newer one
 * arrives, and settleAll cannot reach it — it has not registered yet. */
let latestRequestId = 0;

/** Notes this id as the request opened last. */
export function noteScreenPickerRequestLatest(requestId: number): void {
  latestRequestId = requestId;
}

/** Whether a newer request superseded this one: its enumeration landed after
 * the newer open, so it must not register, show or share a stale picker. */
export function screenPickerRequestSuperseded(requestId: number): boolean {
  return latestRequestId !== requestId;
}
