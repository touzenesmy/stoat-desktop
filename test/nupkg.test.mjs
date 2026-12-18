// The rollback extraction half (src/native/nupkg.ts), exercised against real
// .nupkg-shaped ZIP archives built byte-by-byte in the test: the Squirrel
// lib/<tfm>/ layout, stored and deflated entries, duplicate names, the
// execution-stub redirect, and every rejection path the parser advertises.

import { build } from "esbuild";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const { outputFiles } = await build({
  entryPoints: ["src/native/nupkg.ts"],
  bundle: true,
  format: "esm",
  write: false,
  platform: "node",
  target: "node20",
});
const { extractNupkg } = await import(
  "data:text/javascript;base64," +
    Buffer.from(outputFiles[0].text).toString("base64")
);

let checks = 0;
const is = (label, actual, expected) => {
  assert.deepEqual(actual, expected, label);
  checks += 1;
};
const rejects = async (label, promise, re) => {
  await assert.rejects(promise, re);
  checks += 1;
};

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "nupkg-test-"));

const writeZip = async (name, buf) => {
  const file = path.join(tmpRoot, name);
  await fsp.writeFile(file, buf);
  return file;
};
const outDir = (name) => path.join(tmpRoot, `out-${name}`);
const stubPath = (name) => path.join(tmpRoot, `stub-${name}`, "stub.exe");

// --- fixture builder ----------------------------------------------------------

// Same inline table the source uses (Node's zlib.crc32 is version-dependent).
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();
const crc32 = (buf) => {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ byte) & 0xff];
  }
  return (crc ^ 0xffffffff) >>> 0;
};

// One classic archive: local headers, central directory, EOCD. options.zip64
// writes a spec-compliant zip64 EOCD (record + locator adjacent, 0xffff
// markers); options.zip64Markers writes the markers without the record.
function buildZip(fileEntries, options = {}) {
  const prepared = fileEntries.map((e) => {
    const raw = Buffer.from(e.data);
    const method = e.method ?? 8;
    const comp = method === 8 ? zlib.deflateRawSync(raw) : raw;
    return {
      nameBuf: Buffer.from(e.name, "utf8"),
      method,
      crc: e.crc ?? crc32(raw),
      size: e.size ?? raw.length,
      comp,
      brokenLocalSig: e.brokenLocalSig ?? false,
    };
  });
  let offset = 0;
  const parts = [];
  const offsets = [];
  for (const e of prepared) {
    offsets.push(offset);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(e.brokenLocalSig ? 0x04034b51 : 0x04034b50, 0);
    local.writeUInt16LE(0x0014, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(e.method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(e.crc, 14);
    local.writeUInt32LE(e.comp.length, 18);
    local.writeUInt32LE(e.size, 22);
    local.writeUInt16LE(e.nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    parts.push(local, e.nameBuf, e.comp);
    offset += local.length + e.nameBuf.length + e.comp.length;
  }
  const cdOffset = offset;
  const cdParts = [];
  prepared.forEach((e, i) => {
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(0x0014, 4);
    cd.writeUInt16LE(0x0014, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(e.method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(e.crc, 16);
    cd.writeUInt32LE(e.comp.length, 20);
    cd.writeUInt32LE(e.size, 24);
    cd.writeUInt16LE(e.nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(offsets[i], 42);
    cdParts.push(cd, e.nameBuf);
  });
  const comment = options.comment ?? Buffer.alloc(0);
  const cdSize = cdParts.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  if (options.zip64 || options.zip64Markers) {
    end.writeUInt16LE(0xffff, 4);
    end.writeUInt16LE(0xffff, 6);
    end.writeUInt16LE(0xffff, 8);
    end.writeUInt16LE(0xffff, 10);
    end.writeUInt32LE(0xffffffff, 12);
    end.writeUInt32LE(0xffffffff, 16);
  } else {
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(prepared.length, 8);
    end.writeUInt16LE(prepared.length, 10);
    end.writeUInt32LE(cdSize, 12);
    end.writeUInt32LE(cdOffset, 16);
  }
  end.writeUInt16LE(comment.length, 20);
  const zip64Parts = [];
  if (options.zip64) {
    // Spec-compliant zip64 EOCD: the 56-byte zip64 record and 20-byte locator
    // sit immediately before the classic EOCD, which carries 0xffff markers.
    const rec = Buffer.alloc(56);
    rec.writeUInt32LE(0x06064b50, 0); // "PK\x06\x06"
    rec.writeBigUInt64LE(BigInt(44), 4);
    rec.writeUInt16LE(0x002d, 12);
    rec.writeUInt16LE(0x002d, 14);
    rec.writeUInt32LE(0, 16);
    rec.writeUInt32LE(0, 20);
    rec.writeBigUInt64LE(BigInt(prepared.length), 24);
    rec.writeBigUInt64LE(BigInt(prepared.length), 32);
    rec.writeBigUInt64LE(BigInt(cdSize), 40);
    rec.writeBigUInt64LE(BigInt(cdSize), 48);
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0); // "PK\x06\x07"
    loc.writeUInt32LE(0, 4);
    loc.writeBigUInt64LE(BigInt(cdOffset + cdSize), 8);
    loc.writeUInt32LE(0, 16);
    zip64Parts.push(rec, loc);
  }
  return Buffer.concat([...parts, ...cdParts, ...zip64Parts, end, comment]);
}

// --- happy paths ---------------------------------------------------------------

const basicsBuf = buildZip([
  { name: "lib/net472/", data: "", method: 0 },
  { name: "lib/net472/stoat-desktop.exe", data: "app bytes" },
  { name: "lib/net472/sub/dir/file.txt", data: "nested bytes" },
  { name: "lib/net472/stored.txt", data: "stored bytes", method: 0 },
  { name: "lib/net472/_ExecutionStub.exe", data: "stub bytes" },
  { name: "resources/app/package.json", data: "{}" },
]);
const basicsPkg = await writeZip("basics.nupkg", basicsBuf);
const basics = await extractNupkg(
  basicsPkg,
  outDir("basics"),
  stubPath("basics"),
);
is("the lib payloads, the nested dir and the stub are counted", basics, {
  files: 3,
  directories: 1,
  stub: { name: "_ExecutionStub.exe", bytes: 10 },
});
is(
  "the executable lands under the app directory",
  await fsp.readFile(path.join(outDir("basics"), "stoat-desktop.exe"), "utf8"),
  "app bytes",
);
is(
  "the nested entry keeps its inner path",
  await fsp.readFile(path.join(outDir("basics"), "sub/dir/file.txt"), "utf8"),
  "nested bytes",
);
is(
  "the stored entry survives verbatim",
  await fsp.readFile(path.join(outDir("basics"), "stored.txt"), "utf8"),
  "stored bytes",
);
is(
  "the execution stub lands next to the package",
  await fsp.readFile(stubPath("basics"), "utf8"),
  "stub bytes",
);
is(
  "entries outside lib/ are skipped",
  fs.existsSync(path.join(outDir("basics"), "resources")),
  false,
);

// Standard-signature regression: the fixture must carry the real PK signatures
// byte-for-byte, so a malformed constant on either the builder or the reader
// side fails here or in the extraction above.
const eocdOff = basicsBuf.length - 22;
const cdOff = basicsBuf.readUInt32LE(eocdOff + 16);
is(
  "the fixture local headers carry PK\\x03\\x04",
  basicsBuf.subarray(0, 4),
  Buffer.from("PK\x03\x04"),
);
is(
  "the fixture central directory carries PK\\x01\\x02",
  basicsBuf.subarray(cdOff, cdOff + 4),
  Buffer.from("PK\x01\x02"),
);
is(
  "the fixture EOCD carries PK\\x05\\x06",
  basicsBuf.subarray(eocdOff, eocdOff + 4),
  Buffer.from("PK\x05\x06"),
);

const dupPkg = await writeZip(
  "dup.nupkg",
  buildZip([
    { name: "lib/net472/dup.txt", data: "first" },
    { name: "lib/net472/dup.txt", data: "second" },
  ]),
);
const dup = await extractNupkg(dupPkg, outDir("dup"), stubPath("dup"));
is("duplicate names are still counted as files", dup, {
  files: 2,
  directories: 0,
  stub: undefined,
});
is(
  "the last duplicate wins",
  await fsp.readFile(path.join(outDir("dup"), "dup.txt"), "utf8"),
  "second",
);

const bsPkg = await writeZip(
  "backslash.nupkg",
  buildZip([{ name: "lib\\net472\\back.txt", data: "bs bytes" }]),
);
const bs = await extractNupkg(
  bsPkg,
  outDir("backslash"),
  stubPath("backslash"),
);
is("the backslash entry is normalized and counted", bs, {
  files: 1,
  directories: 0,
  stub: undefined,
});
is(
  "the backslash name lands with forward slashes",
  await fsp.readFile(path.join(outDir("backslash"), "back.txt"), "utf8"),
  "bs bytes",
);

// --- rejection paths -------------------------------------------------------------

const crcPkg = await writeZip(
  "crc.nupkg",
  buildZip([{ name: "lib/net472/a.txt", data: "crc bytes", crc: 0xdeadbeef }]),
);
await rejects(
  "a wrong CRC fails the extraction",
  extractNupkg(crcPkg, outDir("crc"), stubPath("crc")),
  /crc mismatch/,
);

const sizePkg = await writeZip(
  "size.nupkg",
  buildZip([{ name: "lib/net472/a.txt", data: "size bytes", size: 3 }]),
);
await rejects(
  "a wrong declared size fails the extraction",
  extractNupkg(sizePkg, outDir("size"), stubPath("size")),
  /size mismatch/,
);

const upPkg = await writeZip(
  "up.nupkg",
  buildZip([{ name: "lib/net472/../escape.txt", data: "escape" }]),
);
await rejects(
  "a .. segment fails the extraction",
  extractNupkg(upPkg, outDir("up"), stubPath("up")),
  /carries a "\.\." segment/,
);

const absPkg = await writeZip(
  "abs.nupkg",
  buildZip([{ name: "/lib/net472/abs.txt", data: "abs" }]),
);
await rejects(
  "an absolute entry path fails the extraction",
  extractNupkg(absPkg, outDir("abs"), stubPath("abs")),
  /absolute entry path/,
);

const drivePkg = await writeZip(
  "drive.nupkg",
  buildZip([{ name: "lib/net472/C:file.txt", data: "drive" }]),
);
await rejects(
  "a drive-letter entry path fails the extraction",
  extractNupkg(drivePkg, outDir("drive"), stubPath("drive")),
  /carries a drive letter/,
);

const plainFile = await writeZip("plain.nupkg", Buffer.from("hello nupkg"));
await rejects(
  "a file without an EOCD fails the extraction",
  extractNupkg(plainFile, outDir("plain"), stubPath("plain")),
  /no end-of-central-directory record/,
);

const strayPkg = await writeZip(
  "stray-sig.nupkg",
  buildZip([{ name: "lib/net472/a.txt", data: "stray" }], {
    comment: Buffer.from("PK\x06\x06 stray PK\x06\x07 in the comment"),
  }),
);
const stray = await extractNupkg(strayPkg, outDir("stray"), stubPath("stray"));
is(
  "zip64 signatures in the trailing comment do not trigger the rejection",
  stray,
  { files: 1, directories: 0, stub: undefined },
);

const zip64Pkg = await writeZip(
  "zip64.nupkg",
  buildZip([{ name: "lib/net472/a.txt", data: "zip64" }], { zip64: true }),
);
await rejects(
  "an adjacent zip64 record and locator fail the extraction",
  extractNupkg(zip64Pkg, outDir("zip64"), stubPath("zip64")),
  /zip64 archives are not supported/,
);

const zip64MarkersPkg = await writeZip(
  "zip64-markers.nupkg",
  buildZip([{ name: "lib/net472/a.txt", data: "zip64" }], {
    zip64Markers: true,
  }),
);
await rejects(
  "0xffff markers without a zip64 structure fail the extraction",
  extractNupkg(
    zip64MarkersPkg,
    outDir("zip64-markers"),
    stubPath("zip64-markers"),
  ),
  /zip64 or multi-disk archives are not supported/,
);

const truncBuf = buildZip([{ name: "lib/net472/a.txt", data: "truncated" }]);
truncBuf.writeUInt32LE(truncBuf.length, truncBuf.length - 6);
const truncPkg = await writeZip("trunc.nupkg", truncBuf);
await rejects(
  "a central directory pointing past the end fails the extraction",
  extractNupkg(truncPkg, outDir("trunc"), stubPath("trunc")),
  /truncated central directory/,
);

const methodPkg = await writeZip(
  "method.nupkg",
  buildZip([{ name: "lib/net472/u.txt", data: "method", method: 99 }]),
);
await rejects(
  "an unsupported compression method fails the extraction",
  extractNupkg(methodPkg, outDir("method"), stubPath("method")),
  /unsupported compression method 99/,
);

const brokenPkg = await writeZip(
  "broken.nupkg",
  buildZip([
    { name: "lib/net472/b.txt", data: "broken", brokenLocalSig: true },
  ]),
);
await rejects(
  "a broken local header fails the extraction",
  extractNupkg(brokenPkg, outDir("broken"), stubPath("broken")),
  /local file header missing/,
);

fs.rmSync(tmpRoot, { recursive: true, force: true });

console.log(`nupkg: ${checks} checks OK`);
