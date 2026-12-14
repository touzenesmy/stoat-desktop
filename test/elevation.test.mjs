// What a failed elevation probe means (src/native/elevation.ts).

import { build } from "esbuild";
import assert from "node:assert/strict";

const { outputFiles } = await build({
  entryPoints: ["src/native/elevation.ts"],
  bundle: true,
  format: "esm",
  write: false,
  platform: "node",
  target: "node20",
  external: ["node:child_process"],
});
const { classifyProbeError, probeWith } = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].text).toString("base64")
);

let checks = 0;
const is = (label, actual, expected) => {
  assert.equal(actual, expected, label);
  checks += 1;
};

is("success", classifyProbeError(null), "no");
is(
  "killed at the timeout measured nothing",
  classifyProbeError({ killed: true }),
  "unknown",
);
is(
  "net.exe absent measured nothing",
  classifyProbeError({ code: "ENOENT" }),
  "unknown",
);
is("access denied is a best-effort no", classifyProbeError({ code: 5 }), "no");
is("other failures are no", classifyProbeError({}), "no");

// The wiring, not just the classifier: a regression that drops the argument, or
// resolves a killed probe as "no", must fail here.
const runner = (outcome) => (file, args, options, cb) => {
  if (outcome === "throw") throw new Error("spawn failed");
  cb(outcome);
};
is("success means elevated", await probeWith(runner(null), "win32"), "yes");
is(
  "killed means unknown",
  await probeWith(runner({ killed: true }), "win32"),
  "unknown",
);
is(
  "ENOENT means unknown",
  await probeWith(runner({ code: "ENOENT" }), "win32"),
  "unknown",
);
is(
  "access denied means no",
  await probeWith(runner({ code: 5 }), "win32"),
  "no",
);
is(
  "a throw means unknown",
  await probeWith(runner("throw"), "win32"),
  "unknown",
);
is(
  "other platforms are not elevated",
  await probeWith(runner(null), "linux"),
  "no",
);

console.log(`elevation: ${checks} checks OK`);
