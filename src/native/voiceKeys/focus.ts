import type { VoiceKeyAction, VoiceKeyEvent } from "./types.ts";

/**
 * Gates voice key events on the focus of the target window.
 *
 * Presses only reach the renderer while it is focused. An action is only
 * remembered once its press was delivered, so a release from a suppressed
 * press is dropped too — including stale ones after refocus.
 *
 * Blur releases flow through the same filter: the window just lost focus,
 * but the actions held were delivered while it had focus, so their releases
 * pass. The caller releases held keys after flipping the gate off.
 */
export class FocusGate {
  private focused = false;
  /** Actions whose press reached the renderer, waiting on a release */
  private held = new Set<VoiceKeyAction>();

  /** Whether the target window currently holds focus */
  get isFocused() {
    return this.focused;
  }

  /** Whether an event should be delivered to the renderer */
  filter(event: VoiceKeyEvent): boolean {
    if (event.pressed) {
      if (!this.focused) return false;
      this.held.add(event.action);
      return true;
    }
    return this.held.delete(event.action);
  }

  /** The target window took focus */
  focus() {
    this.focused = true;
  }

  /** The target window lost focus; the caller releases held keys */
  blur() {
    this.focused = false;
  }

  /** Forget everything held, for when the target changes or is destroyed */
  reset() {
    this.focused = false;
    this.held.clear();
  }
}
