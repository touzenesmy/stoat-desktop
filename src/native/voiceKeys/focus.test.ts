import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { FocusGate } from "./focus.ts";
import type { VoiceKeyAction, VoiceKeyEvent } from "./types.ts";

const press = (action: VoiceKeyAction): VoiceKeyEvent => ({
  action,
  pressed: true,
});
const release = (action: VoiceKeyAction): VoiceKeyEvent => ({
  action,
  pressed: false,
});

describe("FocusGate", () => {
  it("delivers a press and its release while focused", () => {
    const gate = new FocusGate();
    gate.focus();
    assert.equal(gate.isFocused, true);
    assert.equal(gate.filter(press("voice_push_to_talk")), true);
    assert.equal(gate.filter(release("voice_push_to_talk")), true);
  });

  it("drops a press and its release while unfocused", () => {
    const gate = new FocusGate();
    assert.equal(gate.filter(press("voice_push_to_talk")), false);
    assert.equal(gate.filter(release("voice_push_to_talk")), false);
  });

  it("delivers the blur release once and drops the second", () => {
    const gate = new FocusGate();
    gate.focus();
    assert.equal(gate.filter(press("voice_push_to_talk")), true);
    gate.blur();
    assert.equal(gate.filter(release("voice_push_to_talk")), true);
    assert.equal(gate.filter(release("voice_push_to_talk")), false);
  });

  it("drops a release that followed a suppressed press", () => {
    const gate = new FocusGate();
    assert.equal(gate.filter(press("voice_push_to_talk")), false);
    gate.focus();
    assert.equal(gate.filter(release("voice_push_to_talk")), false);
  });

  it("delivers a fresh press after refocus", () => {
    const gate = new FocusGate();
    gate.focus();
    assert.equal(gate.filter(press("voice_push_to_talk")), true);
    gate.blur();
    assert.equal(gate.filter(release("voice_push_to_talk")), true);
    gate.focus();
    assert.equal(gate.filter(press("voice_push_to_talk")), true);
    assert.equal(gate.filter(release("voice_push_to_talk")), true);
  });

  it("reset forgets focus and held actions", () => {
    const gate = new FocusGate();
    gate.focus();
    assert.equal(gate.filter(press("voice_push_to_talk")), true);
    gate.reset();
    assert.equal(gate.isFocused, false);
    // the held action's release no longer passes
    assert.equal(gate.filter(release("voice_push_to_talk")), false);
    gate.focus();
    assert.equal(gate.filter(press("voice_toggle_mute")), true);
    assert.equal(gate.filter(release("voice_toggle_mute")), true);
  });

  it("tracks actions independently", () => {
    const gate = new FocusGate();
    gate.focus();
    assert.equal(gate.filter(press("voice_push_to_talk")), true);
    gate.blur();
    // pressed while the gate was open, released after it closed
    assert.equal(gate.filter(release("voice_push_to_talk")), true);
    // a second action pressed while unfocused stays dropped
    assert.equal(gate.filter(press("voice_toggle_mute")), false);
    assert.equal(gate.filter(release("voice_toggle_mute")), false);
    gate.focus();
    assert.equal(gate.filter(press("voice_toggle_mute")), true);
    assert.equal(gate.filter(release("voice_toggle_mute")), true);
  });

  it("delivers every press while focused", () => {
    const gate = new FocusGate();
    gate.focus();
    assert.equal(gate.filter(press("voice_push_to_talk")), true);
    assert.equal(gate.filter(press("voice_push_to_talk")), true);
    assert.equal(gate.filter(release("voice_push_to_talk")), true);
  });
});
