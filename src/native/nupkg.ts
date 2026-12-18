// Pure Node side of the rollback extraction: unzip one Squirrel .nupkg into
// the app directory, without electron or external zip tooling. Squirrel puts
// every payload under lib/<tfm>/ — the first such prefix is stripped and the
// rest lands under the app directory; an inner name ending in
// _ExecutionStub.exe goes to stubOutPath (next to the downloaded package)
// instead. Methods 0 (stored) and 8 (deflate) only; the declared uncompressed
// size and CRC-32 are verified per entry (the CRC table is computed inline —
// Node's zlib.crc32 is version-dependent).
//
// The parser walks the central directory, never the local headers (those may
// carry data descriptors with zeroed sizes). zip64 and multi-disk archives are
// rejected — Squirrel only writes the classic format at package sizes.

import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";

// --- zip constants -----------------------------------------------------------

const EOCD_SIG = Buffer.from("PK\x05\x06").readUInt32LE(0);
const CENTRAL_SIG = Buffer.from("PK\x01\x02").readUInt32LE(0);
const LOCAL_SIG = Buffer.from("PK\x03\x04").readUInt32LE(0);
const ZIP64_EOCDSIG = Buffer.from("PK\x06\x06").readUInt32LE(0);
const ZIP64_LOCATOR = Buffer.from("PK\x06\x07").readUInt32LE(0);

const LIB_PREFIX = /^lib\/[^/]+\//;

// --- crc32 --------------------------------------------------------------------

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

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ byte) & 0xff];
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// --- archive layout -----------------------------------------------------------

interface CentralEntry {
  name: string;
  method: number;
  crc: number;
  sizeCompressed: number;
  sizeUncompressed: number;
  localOffset: number;
}

function findEocd(buf: Buffer): number {
  const floor = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= floor; i -= 1) {
    if (buf.readUInt32LE(i) !== EOCD_SIG) continue;
    const commentLen = buf.readUInt16LE(i + 20);
    if (i + 22 + commentLen === buf.length) return i;
  }
  return -1;
}

function readEocd(buf: Buffer): { cdOffset: number; count: number } {
  const eocd = findEocd(buf);
  if (eocd === -1) {
    throw new Error("nupkg: no end-of-central-directory record");
  }
  // The zip64 record (56 bytes) and locator (20 bytes) sit immediately before
  // the classic EOCD; only those adjacent slots are checked, because scanning
  // the whole archive for the signatures could match compressed payload bytes.
  if (
    (eocd >= 20 && buf.readUInt32LE(eocd - 20) === ZIP64_LOCATOR) ||
    (eocd >= 76 && buf.readUInt32LE(eocd - 76) === ZIP64_EOCDSIG)
  ) {
    throw new Error("nupkg: zip64 archives are not supported");
  }
  const diskNumber = buf.readUInt16LE(eocd + 4);
  const count = buf.readUInt16LE(eocd + 8);
  const totalEntries = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (
    diskNumber !== 0 ||
    count === 0xffff ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new Error("nupkg: zip64 or multi-disk archives are not supported");
  }
  return { cdOffset, count };
}

function readCentralDirectory(
  buf: Buffer,
  cdOffset: number,
  count: number,
): CentralEntry[] {
  const entries: CentralEntry[] = [];
  let offset = cdOffset;
  for (let i = 0; i < count; i += 1) {
    if (offset + 46 > buf.length) {
      throw new Error("nupkg: truncated central directory");
    }
    if (buf.readUInt32LE(offset) !== CENTRAL_SIG) {
      throw new Error("nupkg: central directory entry missing");
    }
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    entries.push({
      name: buf.toString("utf8", offset + 46, offset + 46 + nameLen),
      method: buf.readUInt16LE(offset + 10),
      crc: buf.readUInt32LE(offset + 16),
      sizeCompressed: buf.readUInt32LE(offset + 20),
      sizeUncompressed: buf.readUInt32LE(offset + 24),
      localOffset: buf.readUInt32LE(offset + 42),
    });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

// --- entry payloads ------------------------------------------------------------

function inflateEntry(buf: Buffer, entry: CentralEntry): Buffer {
  const local = entry.localOffset;
  if (local + 30 > buf.length || buf.readUInt32LE(local) !== LOCAL_SIG) {
    throw new Error("nupkg: local file header missing");
  }
  const nameLen = buf.readUInt16LE(local + 26);
  const extraLen = buf.readUInt16LE(local + 28);
  const start = local + 30 + nameLen + extraLen;
  if (start + entry.sizeCompressed > buf.length) {
    throw new Error(`nupkg: truncated data for "${entry.name}"`);
  }
  const compressed = buf.subarray(start, start + entry.sizeCompressed);
  if (entry.method === 0) return compressed;
  if (entry.method === 8) return zlib.inflateRawSync(compressed);
  throw new Error(
    `nupkg: unsupported compression method ${entry.method} for "${entry.name}"`,
  );
}

function checkEntryPath(normalized: string): void {
  if (normalized.startsWith("/")) {
    throw new Error(`nupkg: absolute entry path "${normalized}"`);
  }
  if (normalized.includes(":")) {
    throw new Error(`nupkg: entry path "${normalized}" carries a drive letter`);
  }
  for (const segment of normalized.split("/")) {
    if (segment === "..") {
      throw new Error(
        `nupkg: entry path "${normalized}" carries a ".." segment`,
      );
    }
  }
}

// --- extraction ---------------------------------------------------------------

export interface NupkgExtractResult {
  files: number;
  directories: number;
  stub?: { name: string; bytes: number };
}

/**
 * Extract one .nupkg: `lib/<tfm>/` payloads land under outDir, an inner name
 * ending in `_ExecutionStub.exe` lands at stubOutPath (its parent is created
 * on demand). Duplicate entry names are overwritten — last one wins.
 */
export async function extractNupkg(
  nupkgPath: string,
  outDir: string,
  stubOutPath: string,
): Promise<NupkgExtractResult> {
  const buf = await fsp.readFile(nupkgPath);
  const { cdOffset, count } = readEocd(buf);
  const entries = readCentralDirectory(buf, cdOffset, count);

  let files = 0;
  let directories = 0;
  let stub: NupkgExtractResult["stub"];

  for (const entry of entries) {
    const normalized = entry.name.replace(/\\/g, "/");
    checkEntryPath(normalized);
    const prefix = LIB_PREFIX.exec(normalized)?.[0];
    if (!prefix) continue;
    const inner = normalized.slice(prefix.length);
    if (inner === "" || inner.endsWith("/")) {
      const target = path.join(outDir, inner.slice(0, -1));
      await fsp.mkdir(target, { recursive: true });
      directories += 1;
      continue;
    }
    const raw = inflateEntry(buf, entry);
    if (raw.length !== entry.sizeUncompressed) {
      throw new Error(
        `nupkg: size mismatch for "${entry.name}": got ${raw.length}, expected ${entry.sizeUncompressed}`,
      );
    }
    const actual = crc32(raw);
    if (actual !== entry.crc) {
      throw new Error(
        `nupkg: crc mismatch for "${entry.name}": got ${actual.toString(16)}, expected ${entry.crc.toString(16)}`,
      );
    }
    const base = inner.slice(inner.lastIndexOf("/") + 1);
    if (base.endsWith("_ExecutionStub.exe")) {
      await fsp.mkdir(path.dirname(stubOutPath), { recursive: true });
      await fsp.writeFile(stubOutPath, raw);
      stub = { name: base, bytes: raw.length };
      continue;
    }
    const target = path.join(outDir, inner);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, raw);
    files += 1;
  }

  return { files, directories, stub };
}
