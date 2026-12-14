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
const { classifyProbeError, probe, probeWith } = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].text).toString("base64")
);

let checks = 0;
const is = (label, actual, expected) => {
  assert.equal(actual, expected, label);
  checks += 1;
};

is(
  "no error is not evidence of not-elevated",
  classifyProbeError(null),
  "unknown",
);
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
is(
  "access denied (an exit status) is a best-effort no",
  classifyProbeError({ code: 5 }),
  "no",
);
is(
  "a spawn failure measured nothing (EACCES)",
  classifyProbeError({ code: "EACCES" }),
  "unknown",
);
is(
  "a spawn failure measured nothing (EPERM)",
  classifyProbeError({ code: "EPERM" }),
  "unknown",
);
is(
  "an unknown spawn failure measured nothing",
  classifyProbeError({ code: "UNKNOWN" }),
  "unknown",
);
is(
  "a failure with no code measured nothing",
  classifyProbeError({}),
  "unknown",
);

// The wiring, not just the classifier: a regression that drops the argument, or
// resolves a killed probe as "no", must fail here.
const runner =
  (outcome, output = "") =>
  (file, args, options, cb) => {
    // The command wiring is part of the contract: a probe that runs the wrong command
    // or without its timeout is the failure this test exists to catch.
    assert.ok(file.endsWith("net.exe"), `runs net.exe (${file})`);
    assert.ok(
      /System32/i.test(file),
      "by its absolute path, not from the working folder",
    );
    assert.deepEqual(
      args,
      ["session"],
      "asks for sessions (elevation evidence)",
    );
    assert.equal(options.windowsHide, true, "no console flash");
    assert.ok(options.timeout > 0 && options.timeout <= 5000, "bounded probe");
    if (outcome === "throw") throw new Error("spawn failed");
    cb(outcome, output, "");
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
  "a stopped service through the wiring",
  await probeWith(runner({ code: 2 }, "System error 2114"), "win32"),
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
  "other platforms measured nothing",
  await probeWith(runner(null), "linux"),
  "unknown",
);

// The production probe. Off Windows the platform gate decides; on Windows the answer
// depends on the runner (CI is windows-latest, whose token may be elevated), so only
// "a definite answer, never a throw" is asserted there.
if (process.platform === "win32") {
  const answer = await probe();
  is(
    "probe() answers on Windows",
    ["yes", "no", "unknown"].includes(answer),
    true,
  );
} else {
  is("probe() on a non-Windows host says unknown", await probe(), "unknown");
}

console.log(`elevation: ${checks} checks OK`);
