import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { KeyMatcher } from "./backends/matcher.ts";
import { normaliseKey } from "./keys.ts";
import type { VoiceKeyEvent } from "./types.ts";

describe("normaliseKey", () => {
  it("passes codes through and guesses old event.key values", () => {
    assert.equal(normaliseKey("KeyM"), "KeyM");
    assert.equal(normaliseKey("m"), "KeyM");
    assert.equal(normaliseKey("M"), "KeyM");
    assert.equal(normaliseKey("`"), "Backquote");
    assert.equal(normaliseKey("5"), "Digit5");
    assert.equal(normaliseKey(" "), "Space");
    assert.equal(normaliseKey("Control"), "Control");
    assert.equal(normaliseKey("ArrowUp"), "ArrowUp");
  });
});

function setup(bindings: Parameters<KeyMatcher["setBindings"]>[0]) {
  const events: VoiceKeyEvent[] = [];
  const matcher = new KeyMatcher((e) => events.push(e));
  matcher.setBindings(bindings);
  return { matcher, events };
}

describe("KeyMatcher", () => {
  it("holds push to talk while the key is down, ignoring repeats", () => {
    const { matcher, events } = setup({ voice_push_to_talk: ["Backquote"] });
    matcher.keyDown("Backquote");
    matcher.keyDown("Backquote");
    matcher.keyDown("KeyW");
    matcher.keyUp("KeyW");
    matcher.keyUp("Backquote");
    assert.deepEqual(events, [
      { action: "voice_push_to_talk", pressed: true },
      { action: "voice_push_to_talk", pressed: false },
    ]);
  });

  it("lets push to talk work with other modifiers held", () => {
    const { matcher, events } = setup({ voice_push_to_talk: ["KeyV"] });
    matcher.keyDown("ShiftLeft");
    matcher.keyDown("KeyV");
    assert.deepEqual(events, [{ action: "voice_push_to_talk", pressed: true }]);
  });

  it("matches generic modifiers on either side", () => {
    const { matcher, events } = setup({
      voice_toggle_mute: ["Control", "Shift", "KeyM"],
    });
    matcher.keyDown("ControlRight");
    matcher.keyDown("ShiftLeft");
    matcher.keyDown("KeyM");
    matcher.keyUp("ShiftLeft");
    assert.deepEqual(events, [
      { action: "voice_toggle_mute", pressed: true },
      { action: "voice_toggle_mute", pressed: false },
    ]);
  });

  it("keeps sided modifiers strict", () => {
    const { matcher, events } = setup({ voice_push_to_talk: ["ControlRight"] });
    matcher.keyDown("ControlLeft");
    assert.deepEqual(events, []);
    matcher.keyDown("ControlRight");
    assert.deepEqual(events, [{ action: "voice_push_to_talk", pressed: true }]);
  });

  it("doesn't fire toggles with extra modifiers held", () => {
    const { matcher, events } = setup({ voice_toggle_mute: ["Shift", "KeyM"] });
    matcher.keyDown("ControlLeft");
    matcher.keyDown("ShiftLeft");
    matcher.keyDown("KeyM");
    assert.deepEqual(events, []);
  });

  it("only fires when the last key of a combo goes down", () => {
    const { matcher, events } = setup({ voice_toggle_deafen: ["Alt", "KeyD"] });
    matcher.keyDown("KeyD");
    matcher.keyDown("AltLeft");
    assert.deepEqual(events, [
      { action: "voice_toggle_deafen", pressed: true },
    ]);
  });

  it("lets a longer toggle win over a hold key inside it", () => {
    const { matcher, events } = setup({
      voice_push_to_mute: ["KeyM"],
      voice_toggle_mute: ["Shift", "KeyM"],
    });
    matcher.keyDown("ShiftLeft");
    matcher.keyDown("KeyM");
    assert.deepEqual(events, [{ action: "voice_toggle_mute", pressed: true }]);
    matcher.keyUp("KeyM");
    matcher.keyUp("ShiftLeft");
    matcher.keyDown("KeyM");
    assert.deepEqual(events.at(-1), {
      action: "voice_push_to_mute",
      pressed: true,
    });
  });

  it("lets push to talk and push to mute share a key", () => {
    const { matcher, events } = setup({
      voice_push_to_talk: ["F13"],
      voice_push_to_mute: ["F13"],
    });
    matcher.keyDown("F13");
    assert.equal(events.filter((e) => e.pressed).length, 2);
  });

  it("releases held actions and clears stale modifiers on reset and rebind", () => {
    const { matcher, events } = setup({ voice_push_to_talk: ["KeyV"] });
    matcher.keyDown("ControlLeft");
    matcher.keyDown("KeyV");
    matcher.reset();
    assert.deepEqual(events.at(-1), {
      action: "voice_push_to_talk",
      pressed: false,
    });

    matcher.keyDown("KeyV");
    matcher.setBindings({ voice_toggle_mute: ["KeyD"] });
    assert.deepEqual(events.at(-1), {
      action: "voice_push_to_talk",
      pressed: false,
    });
    assert.equal(events.length, 4);
    // the old held modifier is gone, so the new bind fires
    matcher.keyDown("KeyD");
    assert.deepEqual(events.at(-1), {
      action: "voice_toggle_mute",
      pressed: true,
    });
  });

  it("accepts old event.key binds", () => {
    const { matcher, events } = setup({ voice_toggle_mute: ["Control", "m"] });
    matcher.keyDown("ControlLeft");
    matcher.keyDown("KeyM");
    assert.deepEqual(events, [{ action: "voice_toggle_mute", pressed: true }]);
  });
});
