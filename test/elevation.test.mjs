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
const { classifyProbeError } = await import(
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

console.log(`elevation: ${checks} checks OK`);
