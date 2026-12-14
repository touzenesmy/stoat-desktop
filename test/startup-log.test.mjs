// The startup log line and its trimming (src/native/startupLog.ts).

import { build } from "esbuild";
import assert from "node:assert/strict";

const { outputFiles } = await build({
  entryPoints: ["src/native/startupLogLine.ts"],
  bundle: true,
  format: "esm",
  write: false,
  platform: "node",
  target: "node20",
});
const {
  appendLogLine,
  startupLine,
  trimLines,
  safeServerUrl,
  writeStartupLogWith,
  MAX_LINES,
} = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].text).toString("base64")
);

let checks = 0;
const is = (label, actual, expected) => {
  assert.equal(actual, expected, label);
  checks += 1;
};

const line = startupLine({
  at: "2026-12-13T20:00:00.000Z",
  version: "1.6.57",
  platform: "win32",
  arch: "x64",
  osRelease: "10.0.19045",
  buildUrl: "https://example.test/app",
  koffi: "ok",
  elevated: "no",
  serverFallback: false,
});

is(
  "one line, versions and state only",
  line,
  "2026-12-13T20:00:00.000Z v1.6.57 win32/x64 os=10.0.19045 server=https://example.test/app koffi=ok elevated=no serverFallback=no",
);
is(
  "no user data in the line",
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(line),
  false,
);

is("short files are kept whole", trimLines("a\nb\n"), "a\nb\n");
is("empty stays empty", trimLines(""), "\n");
const many = Array.from({ length: MAX_LINES + 5 }, (_, i) => `line${i}`).join(
  "\n",
);
const trimmed = trimLines(many).split("\n").filter(Boolean);
is("keeps only the last MAX_LINES", trimmed.length, MAX_LINES);
is("drops the oldest", trimmed[0], `line${5}`);

// The logged server is the one the window loads, with no credentials or query.
is(
  "credentials, path and query are stripped",
  safeServerUrl("https://user:pass@example.test:8443/app?tok=secret#x"),
  "https://example.test:8443",
);
is(
  "the origin only, so an invite path cannot leak",
  safeServerUrl("https://discord.boukouro.com/app"),
  "https://discord.boukouro.com",
);
is(
  "an invite path cannot leak",
  safeServerUrl("https://x.example/invite/SECRET"),
  "https://x.example",
);
is("garbage", safeServerUrl("not a url"), "unknown");

// The writer must actually write: an earlier edit removed the append and only the
// pure formatter was tested, so nothing noticed the file stopped being created.
const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const path = await import("node:path");
const dir = mkdtempSync(path.join(tmpdir(), "stoat-startup-"));
const log = path.join(dir, "startup.log");
appendLogLine(log, "line one", 1 << 20);
appendLogLine(log, "line two", 1 << 20);
is(
  "appended lines are on disk",
  readFileSync(log, "utf8"),
  "line one\nline two\n",
);
// Past the size threshold the file is trimmed to MAX_LINES, so it cannot grow for ever.
for (let i = 0; i < 600; i += 1) appendLogLine(log, `filler ${i}`, 1024);
is(
  "the file is trimmed past the threshold",
  readFileSync(log, "utf8").split("\n").filter(Boolean).length <= MAX_LINES,
  true,
);
rmSync(dir, { recursive: true, force: true });

// The writer's composition, not just its parts: a line with the launch's state and
// the origin-only server, appended to the right file.
const dir2 = mkdtempSync(path.join(tmpdir(), "stoat-startup2-"));
writeStartupLogWith({
  userDataDir: dir2,
  version: "9.9.9",
  platform: "win32",
  arch: "x64",
  osRelease: "10.0.19045",
  buildUrl: "https://user:pass@x.example/app?tok=1",
  koffi: "ok",
  elevated: "unknown",
  serverFallback: true,
  now: new Date("2026-12-14T00:00:00.000Z"),
});
const written = readFileSync(path.join(dir2, "startup.log"), "utf8");
is(
  "the writer composes the launch line",
  written.includes("v9.9.9 win32/x64 os=10.0.19045"),
  true,
);
is(
  "the server is origin-only",
  written.includes("server=https://x.example"),
  true,
);
is(
  "the state words are recorded",
  written.includes("koffi=ok elevated=unknown serverFallback=yes"),
  true,
);
rmSync(dir2, { recursive: true, force: true });

console.log(`startup-log: ${checks} checks OK`);
