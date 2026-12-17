// Unit test for src/native/popout.ts (no Electron, no display needed).
//
//   node test/popout.test.mjs
//
// The module is compiled in memory with esbuild (already a vite dependency), so
// the test exercises the same code the shell ships.

import { build } from "esbuild";
import assert from "node:assert/strict";

const { outputFiles } = await build({
  entryPoints: ["src/native/popout.ts"],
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
const {
  POPOUT_FRAME_PREFIX,
  isPopoutFrameName,
  isPopoutRequest,
  parsePopoutFeatures,
  popoutWindowOptions,
} = mod;

let checks = 0;
function is(name, actual, expected) {
  assert.deepEqual(actual, expected, name);
  checks += 1;
}

// --- frame names --------------------------------------------------------------
is("prefix", POPOUT_FRAME_PREFIX, "stoat-popout-");
is("prefix length", POPOUT_FRAME_PREFIX.length, 13);

const name = (sid) => POPOUT_FRAME_PREFIX + sid;

is("session id", isPopoutFrameName(name("abc")), true);
is(
  "digits, dashes and underscores",
  isPopoutFrameName(name("a_b-c0123")),
  true,
);
is("64 character id", isPopoutFrameName(name("a".repeat(64))), true);
is("65 character id", isPopoutFrameName(name("a".repeat(65))), false);
is("empty id", isPopoutFrameName(POPOUT_FRAME_PREFIX), false);
is("space", isPopoutFrameName(name("abc def")), false);
is("slash", isPopoutFrameName(name("a/b")), false);
is("dot", isPopoutFrameName(name("abc.def")), false);
is("no prefix", isPopoutFrameName("abc"), false);
is("prefix case", isPopoutFrameName("Stoat-popout-abc"), false);
is("empty frame name", isPopoutFrameName(""), false);

// --- requests ------------------------------------------------------------------
is(
  "main window, about:blank, pop-out name",
  isPopoutRequest("about:blank", name("abc"), true),
  true,
);
is("main window, empty url", isPopoutRequest("", name("abc"), true), true);
is(
  "main window, 64 character id",
  isPopoutRequest("about:blank", name("a".repeat(64)), true),
  true,
);
is(
  "external url",
  isPopoutRequest("https://app.stoat.io", name("abc"), true),
  false,
);
is(
  "65 character id",
  isPopoutRequest("about:blank", name("a".repeat(65)), true),
  false,
);
is("no frame name", isPopoutRequest("about:blank", "", true), false);
is(
  "a pop-out's own window",
  isPopoutRequest("about:blank", name("abc"), false),
  false,
);

// --- features ------------------------------------------------------------------
is("empty request", parsePopoutFeatures(""), { width: 960, height: 540 });
is("width and height", parsePopoutFeatures("width=1200,height=800"), {
  width: 1200,
  height: 800,
});
is("space after the comma", parsePopoutFeatures("width=1200, height=800"), {
  width: 1200,
  height: 800,
});
is("upper case keys", parsePopoutFeatures("WIDTH=1200,Height=800"), {
  width: 1200,
  height: 800,
});
is(
  "left and top",
  parsePopoutFeatures("width=1000,height=600,left=100,top=50"),
  {
    width: 1000,
    height: 600,
    x: 100,
    y: 50,
  },
);
is("x and y", parsePopoutFeatures("width=1000,height=600,x=100,y=50"), {
  width: 1000,
  height: 600,
  x: 100,
  y: 50,
});
is(
  "negative position",
  parsePopoutFeatures("width=1000,height=600,left=-1920,top=-100"),
  { width: 1000, height: 600, x: -1920, y: -100 },
);
is(
  "fractional left is dropped",
  parsePopoutFeatures("width=1000,height=600,left=1.5"),
  { width: 1000, height: 600 },
);
is(
  "fractional top is dropped",
  parsePopoutFeatures("width=1000,height=600,top=40.5"),
  { width: 1000, height: 600 },
);
is("width without a value", parsePopoutFeatures("width,height=800"), {
  width: 960,
  height: 800,
});
is("text width", parsePopoutFeatures("width=abc,height=800"), {
  width: 960,
  height: 800,
});
is("zero width", parsePopoutFeatures("width=0,height=800"), {
  width: 960,
  height: 800,
});
is("negative height", parsePopoutFeatures("width=1200,height=-5"), {
  width: 1200,
  height: 540,
});
is("NaN width", parsePopoutFeatures("width=NaN,height=800"), {
  width: 960,
  height: 800,
});
is("infinite width", parsePopoutFeatures("width=Infinity,height=800"), {
  width: 960,
  height: 800,
});
is("clamped to the minimum", parsePopoutFeatures("width=100,height=50"), {
  width: 320,
  height: 180,
});
is("clamped to the maximum", parsePopoutFeatures("width=20000,height=9000"), {
  width: 7680,
  height: 4320,
});
is(
  "popup=yes is ignored",
  parsePopoutFeatures("popup=yes,width=1000,height=600"),
  { width: 1000, height: 600 },
);

// --- window options -------------------------------------------------------------

const WORK_AREA = { x: 0, y: 0, width: 1920, height: 1080 };
const SECONDARY = { x: 1920, y: 0, width: 2560, height: 1440 };
const TINY_WORK_AREA = { x: 40, y: 30, width: 200, height: 100 };
const NEGATIVE_WORK_AREA = { x: -100, y: -50, width: 200, height: 100 };
const SHORT_WORK_AREA = { x: 0, y: 0, width: 1000, height: 100 };

function options(features, workArea = WORK_AREA) {
  return popoutWindowOptions(features, workArea);
}

is("defaults", options(""), {
  width: 960,
  height: 540,
  minWidth: 320,
  minHeight: 180,
  alwaysOnTop: true,
  frame: false,
  resizable: true,
  fullscreenable: false,
  autoHideMenuBar: true,
  backgroundColor: "#000000",
  show: true,
});
is("no position without a request", "x" in options(""), false);
is("no position without a request (y)", "y" in options(""), false);
is("clamped to the work area", options("width=3000,height=2000").width, 1920);
is(
  "clamped to the work area (height)",
  options("width=3000,height=2000").height,
  1080,
);
is(
  "floored at the minimum",
  options("", { x: 0, y: 0, width: 200, height: 100 }).width,
  320,
);
is(
  "floored at the minimum (height)",
  options("", { x: 0, y: 0, width: 200, height: 100 }).height,
  180,
);
is(
  "x stays on the work area narrower than the minimum",
  options("width=960,height=540,left=1900,top=100", TINY_WORK_AREA).x,
  TINY_WORK_AREA.x,
);
is(
  "y stays on the work area shorter than the minimum",
  options("width=960,height=540,left=1900,top=100", TINY_WORK_AREA).y,
  TINY_WORK_AREA.y,
);
is(
  "x stays on a work area at a negative origin",
  options("left=10,top=10", NEGATIVE_WORK_AREA).x,
  NEGATIVE_WORK_AREA.x,
);
is(
  "y stays on a work area at a negative origin",
  options("left=10,top=10", NEGATIVE_WORK_AREA).y,
  NEGATIVE_WORK_AREA.y,
);
is(
  "y stays on the work area when only the height is short",
  options("left=900,top=100", SHORT_WORK_AREA).y,
  SHORT_WORK_AREA.y,
);
is(
  "off-screen x is pulled back",
  options("width=960,height=540,left=1900").x,
  960,
);
is(
  "off-screen y is pulled back",
  options("width=960,height=540,top=1000").y,
  540,
);
is("negative x is pulled back", options("left=-100").x, 0);
is("negative y is pulled back", options("top=-50").y, 0);
is("in-bounds x is kept", options("left=100").x, 100);
is("in-bounds y is kept", options("top=50").y, 50);
is(
  "second monitor",
  options("width=960,height=540,left=2000,top=100", SECONDARY).x,
  2000,
);
is(
  "second monitor y",
  options("width=960,height=540,left=2000,top=100", SECONDARY).y,
  100,
);

console.log(`popout: ${checks} checks OK`);
