// Unit test for src/native/shareAudio.ts (no Electron, no Windows needed).
//
//   npm run test:share-audio
//
// The module is compiled in memory with esbuild (already a vite dependency), so
// the test exercises the same code the shell ships.

import { build } from "esbuild";
import assert from "node:assert/strict";

const { outputFiles } = await build({
  entryPoints: ["src/native/shareAudio.ts"],
  bundle: true,
  format: "esm",
  write: false,
  platform: "node",
  target: "node20",
});
const mod = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].text).toString("base64")
);
const { MIN_PROCESS_LOOPBACK_BUILD, shareAudioFor, windowsBuildNumber } = mod;

let checks = 0;
function is(name, actual, expected) {
  assert.deepEqual(actual, expected, name);
  checks += 1;
}

// --- Windows build parsing ---------------------------------------------------
is("10.0.22631", windowsBuildNumber("10.0.22631"), 22631);
is("10.0.19041", windowsBuildNumber("10.0.19041"), 19041);
is("6.1.7601 (win7)", windowsBuildNumber("6.1.7601"), 7601);
is("garbage", windowsBuildNumber("nope"), 0);
is("empty", windowsBuildNumber(""), 0);

// --- helpers -----------------------------------------------------------------
const win11 = {
  platform: "win32",
  build: 22631,
  selfPid: 100,
  pidOfWindow: (hwnd) => ({ 111: 1000, 222: 100, 333: 0 })[hwnd] ?? null,
};
const win10 = { ...win11, build: MIN_PROCESS_LOOPBACK_BUILD };
const win10old = { ...win11, build: MIN_PROCESS_LOOPBACK_BUILD - 1 };
const linux = { ...win11, platform: "linux", build: 0 };

// --- screens ----------------------------------------------------------------
is("screen -> system", shareAudioFor("screen:0:0", win11), {
  kind: "system",
  device: "loopback",
});
is(
  "screen on linux -> none (loopback is Windows-only)",
  shareAudioFor("screen:0:0", linux),
  {
    kind: "none",
  },
);
is(
  "screen on macOS -> none",
  shareAudioFor("screen:0:0", { ...linux, platform: "darwin" }),
  {
    kind: "none",
  },
);

// --- windows ----------------------------------------------------------------
is("window on win11 -> that app", shareAudioFor("window:111:0", win11), {
  kind: "app",
  device: "applicationLoopback:1000",
});
is("window at the 19041 boundary", shareAudioFor("window:111:0", win10), {
  kind: "app",
  device: "applicationLoopback:1000",
});
is("window below 19041 -> none", shareAudioFor("window:111:0", win10old), {
  kind: "none",
});
is("window on linux -> none", shareAudioFor("window:111:0", linux), {
  kind: "none",
});
is(
  "window on macOS -> none",
  shareAudioFor("window:111:0", { ...linux, platform: "darwin" }),
  {
    kind: "none",
  },
);
is("Stoat's own window -> none", shareAudioFor("window:222:0", win11), {
  kind: "none",
});
is("pid 0 -> none", shareAudioFor("window:333:0", win11), { kind: "none" });
is("unknown hwnd -> none", shareAudioFor("window:999:0", win11), {
  kind: "none",
});
is("malformed window id -> none", shareAudioFor("window::0", win11), {
  kind: "none",
});
is("window id without a number -> none", shareAudioFor("window:", win11), {
  kind: "none",
});
is("neither screen nor window -> none", shareAudioFor("camera:0", win11), {
  kind: "none",
});

// A pid that is not a usable integer must never reach Chromium: a malformed
// device id trips Chromium's CHECK and takes the audio service down.
for (const bad of [
  Number.NaN,
  Number.POSITIVE_INFINITY,
  1.5,
  -3,
  0x100000000,
]) {
  is(
    `pid ${String(bad)} -> none`,
    shareAudioFor("window:111:0", { ...win11, pidOfWindow: () => bad }),
    { kind: "none" },
  );
}

// A lookup that throws must cost that one source its sound, not the picker.
is(
  "throwing pid lookup -> none",
  shareAudioFor("window:111:0", {
    ...win11,
    pidOfWindow: () => {
      throw new Error("user32 went away");
    },
  }),
  { kind: "none" },
);

// The device id is built only from a validated integer.
const decision = shareAudioFor("window:111:0", win11);
assert.match(decision.device, /^applicationLoopback:\d+$/);
checks += 1;

console.log(`share-audio: ${checks} checks OK`);
