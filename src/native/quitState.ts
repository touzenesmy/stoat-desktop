// One flag, one meaning: are we on our way out?
//
// Upstream used a module-private `shouldQuit` inside `window.ts` to stop the
// close handler from turning a quit into a hide-to-tray. The update path needs
// the same flag from a different module, and getting it wrong is not cosmetic:
// `autoUpdater.quitAndInstall()` closes the window, the close handler hides it
// instead, `window-all-closed` never fires, the process lives on and Squirrel
// waits for it forever — the app vanishes and the update never applies.
let quitting = false;

export function isQuitting(): boolean {
  return quitting;
}

export function beginQuit(): void {
  quitting = true;
}

/** Undo `beginQuit()` when the thing we were quitting for did not happen. */
export function cancelQuit(): void {
  quitting = false;
}
