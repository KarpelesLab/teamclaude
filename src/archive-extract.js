// Pull ONE file out of a release archive: the oxinfer executable.
//
// The local-AI installer (oxinfer-install.js) downloads a .tar.gz (Linux,
// macOS) or a .zip (Windows) and needs the executable inside it and nothing
// else. TeamClaude has no runtime dependencies, so these are minimal readers
// written for exactly that job, not general extractors:
//
//   - Nothing but the one wanted entry is ever written to disk, and it is
//     written to a path the CALLER chose, never to a path the archive names.
//   - Every entry name in the archive is checked, the ones skipped included:
//     an absolute path, a `..` segment, a drive letter or a backslash fails the
//     whole archive. A release archive has no reason to carry one, so one that
//     does is not trusted for its other entries either.
//   - The wanted entry must be a regular file. A symlink, a hardlink or a
//     device under the executable's name fails the archive.
//   - Sizes are capped while decompressing, so a small archive that inflates
//     to something huge stops at the cap rather than filling the disk.
//
// Both read from a file on disk as a stream: the executable runs to hundreds
// of megabytes, so neither holds the archive in memory.

import { createReadStream, openSync, writeSync, closeSync, unlinkSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { createGunzip, createInflateRaw } from 'node:zlib';

/** Thrown for an archive this reader refuses; the message says why. */
export class ArchiveError extends Error {}

/** The largest executable accepted, by default (1 GiB). */
export const DEFAULT_MAX_ENTRY_BYTES = 1024 * 1024 * 1024;
/** The most a tar.gz may inflate to in all, by default (4 GiB). */
export const DEFAULT_MAX_TOTAL_BYTES = 4 * 1024 * 1024 * 1024;

/**
 * The entry name as a list of path segments, or an ArchiveError when the name
 * could point outside the directory it is extracted into. A leading `./` is
 * dropped; a trailing `/` (a directory) leaves no empty last segment.
 * @param {string} name
 * @returns {string[]}
 */
export function safeEntrySegments(name) {
  if (typeof name !== 'string') throw new ArchiveError('an entry has no name');
  if (name.includes('\0')) throw new ArchiveError('an entry name holds a NUL byte');
  if (name.includes('\\')) throw new ArchiveError(`entry "${printable(name)}" uses a backslash`);
  if (name.startsWith('/')) throw new ArchiveError(`entry "${printable(name)}" is an absolute path`);
  if (/^[A-Za-z]:/.test(name)) throw new ArchiveError(`entry "${printable(name)}" names a drive`);
  const parts = name.split('/');
  if (parts.length > 1 && parts[parts.length - 1] === '') parts.pop();
  const segments = parts.filter((s) => s !== '.');
  for (const s of segments) {
    if (s === '..') throw new ArchiveError(`entry "${printable(name)}" climbs out of the archive (..)`);
    if (s === '') throw new ArchiveError(`entry "${printable(name)}" has an empty path segment`);
  }
  return segments;
}

/**
 * Whether the entry at `segments` is the wanted executable: the file itself at
 * the top of the archive, or inside one top-level directory.
 * @param {string[]} segments
 * @param {string} wanted
 */
function isWanted(segments, wanted) {
  return (segments.length === 1 || segments.length === 2) && segments[segments.length - 1] === wanted;
}

/** @param {string} s */
function printable(s) {
  return s.replace(/[^\x20-\x7e]/g, '?').slice(0, 120);
}

/** @param {string} path */
function removeQuietly(path) {
  try { unlinkSync(path); } catch { /* never written, or already gone */ }
}

// ── tar.gz ──────────────────────────────────────────────────

/**
 * A tar header's numeric field: octal text, or base-256 when the high bit of
 * the first byte is set (GNU's form for large values).
 * @param {Buffer} field
 * @returns {number}
 */
function tarNumber(field) {
  if (field.length && (field[0] & 0x80)) {
    let n = field[0] & 0x7f;
    for (let i = 1; i < field.length; i++) n = n * 256 + field[i];
    if (!Number.isSafeInteger(n)) throw new ArchiveError('a tar size is out of range');
    return n;
  }
  const raw = field.toString('latin1');
  const nul = raw.indexOf('\0');
  const text = (nul < 0 ? raw : raw.slice(0, nul)).trim();
  if (text === '') return 0;
  if (!/^[0-7]+$/.test(text)) throw new ArchiveError('a tar header holds a malformed number');
  const n = parseInt(text, 8);
  if (!Number.isSafeInteger(n)) throw new ArchiveError('a tar number is out of range');
  return n;
}

/**
 * @param {Buffer} buf
 * @param {number} start
 * @param {number} end
 */
function tarString(buf, start, end) {
  const field = buf.subarray(start, end);
  const nul = field.indexOf(0);
  return field.subarray(0, nul < 0 ? field.length : nul).toString('utf8');
}

/**
 * Whether the header's checksum matches its bytes. A mismatch means this is
 * not a header (or a corrupt one), and reading on would misparse everything.
 * @param {Buffer} header
 */
function tarChecksumOk(header) {
  /** @type {number} */
  let stored = -1;
  try { stored = tarNumber(header.subarray(148, 156)); } catch { return false; }
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += (i >= 148 && i < 156) ? 0x20 : header[i];
  return sum === stored;
}

/**
 * Pax extended header records ("<len> <key>=<value>\n"), as a map.
 * @param {Buffer} data
 * @returns {Map<string, string>}
 */
function parsePax(data) {
  /** @type {Map<string, string>} */
  const out = new Map();
  let pos = 0;
  while (pos < data.length) {
    const space = data.indexOf(0x20, pos);
    if (space < 0) break;
    const len = Number(data.subarray(pos, space).toString('latin1'));
    if (!Number.isSafeInteger(len) || len <= 0 || pos + len > data.length) throw new ArchiveError('a pax header is malformed');
    const record = data.subarray(space + 1, pos + len - 1).toString('utf8');
    const eq = record.indexOf('=');
    if (eq > 0) out.set(record.slice(0, eq), record.slice(eq + 1));
    pos += len;
  }
  return out;
}

// Pax and GNU long-name headers hold a name or a few records, never more.
const MAX_META_BYTES = 64 * 1024;

/**
 * Extract the entry named `wanted` (at the top of the archive or inside one
 * top-level directory) from the gzipped tar at `archivePath` into `destPath`,
 * created new with mode 0700. Every other entry is read past and checked, and
 * never written. Resolves with the size written.
 * @param {string} archivePath
 * @param {string} wanted the executable's file name, e.g. "oxinfer"
 * @param {string} destPath where to write it (must not exist)
 * @param {{ maxEntryBytes?: number, maxTotalBytes?: number }} [opts]
 * @returns {Promise<number>}
 */
export async function extractTarGzEntry(archivePath, wanted, destPath, { maxEntryBytes = DEFAULT_MAX_ENTRY_BYTES, maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES } = {}) {
  const source = createReadStream(archivePath);
  const gunzip = createGunzip();
  source.on('error', (err) => gunzip.destroy(err));
  source.pipe(gunzip);

  /** @type {Buffer[]} */
  let pending = [];
  let pendingBytes = 0;
  let total = 0;
  // What the parser is reading: a 512-byte header, or `remaining` bytes of an
  // entry's data (plus its padding up to the next 512-byte boundary).
  /** @type {'header'|'data'|'end'} */
  let state = 'header';
  let remaining = 0;
  let padding = 0;
  /** @type {'extract'|'skip'|'meta'} */
  let mode = 'skip';
  /** @type {Buffer[]} */
  let meta = [];
  let metaKind = '';
  /** @type {string|null} */
  let nextName = null;
  /** @type {number|null} */
  let nextSize = null;
  let found = false;
  let created = false;
  let written = 0;
  let zeroBlocks = 0;
  /** @type {number|null} */
  let fd = null;

  const closeFd = () => {
    if (fd != null) closeSync(fd);
    fd = null;
  };

  /** @param {number} n */
  const take = (n) => {
    const all = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingBytes);
    const out = all.subarray(0, n);
    const rest = all.subarray(n);
    pending = rest.length ? [rest] : [];
    pendingBytes = rest.length;
    return out;
  };

  /**
   * Read one header and move to its data. True when the header opens an
   * entry (whose data may be empty), false for an end-of-archive block.
   * @param {Buffer} header
   * @returns {boolean}
   */
  const onHeader = (header) => {
    if (header.every((b) => b === 0)) {
      zeroBlocks++;
      if (zeroBlocks >= 2) state = 'end';
      return false;
    }
    zeroBlocks = 0;
    if (!tarChecksumOk(header)) throw new ArchiveError('a tar header fails its checksum (not a tar archive, or a corrupt one)');
    const type = String.fromCharCode(header[156] || 0x30);
    let size = tarNumber(header.subarray(124, 136));
    const magic = header.subarray(257, 263).toString('latin1');
    let name = tarString(header, 0, 100);
    if (magic === 'ustar\0') {
      const prefix = tarString(header, 345, 500);
      if (prefix) name = `${prefix}/${name}`;
    }
    if (type === 'x' || type === 'L' || type === 'g' || type === 'K') {
      if (size > MAX_META_BYTES) throw new ArchiveError('a tar metadata header is too large');
      mode = 'meta';
      metaKind = type;
      meta = [];
    } else {
      if (nextName != null) name = nextName;
      if (nextSize != null) size = nextSize;
      nextName = null;
      nextSize = null;
      const segments = safeEntrySegments(name);
      mode = 'skip';
      if (isWanted(segments, wanted)) {
        if (type !== '0' && type !== '7') {
          const what = type === '2' ? 'a symlink' : type === '1' ? 'a hardlink' : type === '5' ? 'a directory' : 'not a regular file';
          throw new ArchiveError(`the archive's "${printable(name)}" is ${what}`);
        }
        if (found) throw new ArchiveError(`the archive holds more than one "${wanted}"`);
        found = true;
        if (size === 0) throw new ArchiveError(`the archive's "${printable(name)}" is empty`);
        if (size > maxEntryBytes) throw new ArchiveError(`the archive's "${printable(name)}" is larger than ${maxEntryBytes} bytes`);
        fd = openSync(destPath, 'wx', 0o700);
        created = true;
        mode = 'extract';
      }
    }
    remaining = size;
    padding = (512 - (size % 512)) % 512;
    state = 'data';
    return true;
  };

  /** @param {Buffer} chunk */
  const onData = (chunk) => {
    if (mode === 'extract' && fd != null) {
      writeSync(fd, chunk);
      written += chunk.length;
    } else if (mode === 'meta') {
      meta.push(chunk);
    }
  };

  const onEntryEnd = () => {
    if (mode === 'meta') {
      const data = Buffer.concat(meta);
      if (metaKind === 'L') nextName = tarString(data, 0, data.length);
      else if (metaKind === 'x') {
        const records = parsePax(data);
        const path = records.get('path');
        if (path != null) nextName = path;
        const size = records.get('size');
        if (size != null) {
          if (!/^\d+$/.test(size)) throw new ArchiveError('a pax size is malformed');
          nextSize = Number(size);
        }
      }
      meta = [];
    }
    closeFd();
    mode = 'skip';
    state = 'header';
  };

  /**
   * One parsing step over what is buffered.
   * @returns {boolean} whether the step consumed anything
   */
  const step = () => {
    if (state === 'end') return false;
    if (state === 'header') {
      if (pendingBytes < 512) return false;
      if (onHeader(take(512)) && remaining === 0 && padding === 0) onEntryEnd();
      return true;
    }
    if (remaining > 0) {
      if (pendingBytes === 0) return false;
      const n = Math.min(remaining, pendingBytes);
      onData(take(n));
      remaining -= n;
      return true;
    }
    if (padding > 0) {
      if (pendingBytes === 0) return false;
      const n = Math.min(padding, pendingBytes);
      take(n);
      padding -= n;
      return true;
    }
    onEntryEnd();
    return true;
  };
  const ended = () => state === 'end';
  const inEntry = () => state === 'data';

  try {
    for await (const raw of gunzip) {
      const chunk = /** @type {Buffer} */ (raw);
      total += chunk.length;
      if (total > maxTotalBytes) throw new ArchiveError(`the archive inflates past ${maxTotalBytes} bytes`);
      pending.push(chunk);
      pendingBytes += chunk.length;
      while (step()) { /* parse what is buffered */ }
      if (ended()) break;
    }
    // An entry whose data and padding ran exactly to the end of the stream is
    // complete once this step closes it; only one cut short is truncated.
    while (step()) { /* finish the last entry */ }
    if (inEntry()) throw new ArchiveError('the archive ends inside an entry (truncated)');
    if (!found) throw new ArchiveError(`the archive holds no "${wanted}"`);
  } catch (err) {
    // A refused archive leaves nothing behind, not even the part written.
    closeFd();
    if (created) removeQuietly(destPath);
    throw err;
  } finally {
    closeFd();
    source.destroy();
    gunzip.destroy();
  }
  return written;
}

// ── zip ─────────────────────────────────────────────────────

/** @type {Uint32Array|null} */
let crcTable = null;

/**
 * CRC-32 (the zip one), continued from `crc`. zlib.crc32 needs Node 22, and
 * package.json admits 20.
 * @param {Uint8Array} buf
 * @param {number} [crc]
 * @returns {number}
 */
export function crc32(buf, crc = 0) {
  let table = crcTable;
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      table[n] = c >>> 0;
    }
    crcTable = table;
  }
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * @typedef {{
 *   name: string,
 *   segments: string[],
 *   method: number,
 *   flags: number,
 *   crc: number,
 *   compressedSize: number,
 *   size: number,
 *   localOffset: number,
 *   link: boolean,
 *   directory: boolean,
 * }} ZipEntry
 */

/**
 * The entries of the zip's central directory, every name checked.
 * @param {import('node:fs/promises').FileHandle} handle
 * @param {number} fileSize
 * @returns {Promise<{ entries: ZipEntry[], cdOffset: number }>}
 */
async function readCentralDirectory(handle, fileSize) {
  const tailLen = Math.min(fileSize, 22 + 0xffff);
  if (tailLen < 22) throw new ArchiveError('not a zip archive (too short)');
  const tail = Buffer.alloc(tailLen);
  await handle.read(tail, 0, tailLen, fileSize - tailLen);
  let eocd = -1;
  for (let i = tailLen - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new ArchiveError('not a zip archive (no end of central directory)');
  const disk = tail.readUInt16LE(eocd + 4);
  const cdDisk = tail.readUInt16LE(eocd + 6);
  const count = tail.readUInt16LE(eocd + 10);
  const cdSize = tail.readUInt32LE(eocd + 12);
  const cdOffset = tail.readUInt32LE(eocd + 16);
  if (disk !== 0 || cdDisk !== 0) throw new ArchiveError('a multi-disk zip is not supported');
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new ArchiveError('a zip64 archive is not supported');
  if (cdSize > 16 * 1024 * 1024) throw new ArchiveError('the zip central directory is too large');
  if (cdOffset + cdSize > fileSize) throw new ArchiveError('the zip central directory lies outside the file');
  const cd = Buffer.alloc(cdSize);
  await handle.read(cd, 0, cdSize, cdOffset);
  /** @type {ZipEntry[]} */
  const entries = [];
  let pos = 0;
  for (let i = 0; i < count; i++) {
    if (pos + 46 > cd.length || cd.readUInt32LE(pos) !== 0x02014b50) throw new ArchiveError('the zip central directory is malformed');
    const madeBy = cd.readUInt16LE(pos + 4);
    const flags = cd.readUInt16LE(pos + 8);
    const method = cd.readUInt16LE(pos + 10);
    const crc = cd.readUInt32LE(pos + 16);
    const compressedSize = cd.readUInt32LE(pos + 20);
    const size = cd.readUInt32LE(pos + 24);
    const nameLen = cd.readUInt16LE(pos + 28);
    const extraLen = cd.readUInt16LE(pos + 30);
    const commentLen = cd.readUInt16LE(pos + 32);
    const external = cd.readUInt32LE(pos + 38);
    const localOffset = cd.readUInt32LE(pos + 42);
    if (pos + 46 + nameLen > cd.length) throw new ArchiveError('the zip central directory is malformed');
    const name = cd.subarray(pos + 46, pos + 46 + nameLen).toString((flags & 0x800) ? 'utf8' : 'latin1');
    const segments = safeEntrySegments(name);
    const unixMode = (madeBy >> 8) === 3 ? (external >>> 16) & 0o170000 : 0;
    entries.push({
      name,
      segments,
      method,
      flags,
      crc,
      compressedSize,
      size,
      localOffset,
      link: unixMode === 0o120000,
      directory: name.endsWith('/') || unixMode === 0o040000,
    });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return { entries, cdOffset };
}

/**
 * The wanted entry of the zip at `archivePath` and where its data starts,
 * after every entry name has been checked.
 * @param {string} archivePath
 * @param {string} wanted
 * @param {number} maxEntryBytes
 * @returns {Promise<{ entry: ZipEntry, dataStart: number }>}
 */
async function locateZipEntry(archivePath, wanted, maxEntryBytes) {
  const handle = await open(archivePath, 'r');
  try {
    const { size: fileSize } = await handle.stat();
    const { entries, cdOffset } = await readCentralDirectory(handle, fileSize);
    const matches = entries.filter((e) => isWanted(e.segments, wanted));
    if (matches.length === 0) throw new ArchiveError(`the archive holds no "${wanted}"`);
    if (matches.length > 1) throw new ArchiveError(`the archive holds more than one "${wanted}"`);
    const entry = matches[0];
    if (entry.link) throw new ArchiveError(`the archive's "${printable(entry.name)}" is a symlink`);
    if (entry.directory) throw new ArchiveError(`the archive's "${printable(entry.name)}" is a directory`);
    if (entry.flags & 1) throw new ArchiveError(`the archive's "${printable(entry.name)}" is encrypted`);
    if (entry.method !== 0 && entry.method !== 8) throw new ArchiveError(`the archive's "${printable(entry.name)}" uses an unsupported compression method (${entry.method})`);
    if (entry.size === 0) throw new ArchiveError(`the archive's "${printable(entry.name)}" is empty`);
    if (entry.size > maxEntryBytes) throw new ArchiveError(`the archive's "${printable(entry.name)}" is larger than ${maxEntryBytes} bytes`);
    if (entry.compressedSize === 0) throw new ArchiveError(`the archive's "${printable(entry.name)}" has no data`);
    const local = Buffer.alloc(30);
    await handle.read(local, 0, 30, entry.localOffset);
    if (local.readUInt32LE(0) !== 0x04034b50) throw new ArchiveError('a zip local header is malformed');
    const dataStart = entry.localOffset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
    if (dataStart + entry.compressedSize > cdOffset) throw new ArchiveError('a zip entry overlaps the central directory');
    return { entry, dataStart };
  } finally {
    await handle.close();
  }
}

/**
 * Extract the entry named `wanted` (at the top of the archive or inside one
 * top-level directory) from the zip at `archivePath` into `destPath`, created
 * new with mode 0700. Every entry name is checked; only that one is written.
 * Stored and deflated entries are read, and its CRC-32 is checked. Resolves
 * with the size written.
 * @param {string} archivePath
 * @param {string} wanted the executable's file name, e.g. "oxinfer.exe"
 * @param {string} destPath where to write it (must not exist)
 * @param {{ maxEntryBytes?: number }} [opts]
 * @returns {Promise<number>}
 */
export async function extractZipEntry(archivePath, wanted, destPath, { maxEntryBytes = DEFAULT_MAX_ENTRY_BYTES } = {}) {
  const { entry, dataStart } = await locateZipEntry(archivePath, wanted, maxEntryBytes);
  const source = createReadStream(archivePath, { start: dataStart, end: dataStart + entry.compressedSize - 1 });
  /** @type {AsyncIterable<any>} */
  let stream = source;
  if (entry.method === 8) {
    const inflate = createInflateRaw();
    source.on('error', (err) => inflate.destroy(err));
    source.pipe(inflate);
    stream = inflate;
  }
  const fd = openSync(destPath, 'wx', 0o700);
  let written = 0;
  let crc = 0;
  try {
    for await (const raw of stream) {
      const chunk = /** @type {Buffer} */ (raw);
      written += chunk.length;
      if (written > entry.size || written > maxEntryBytes) throw new ArchiveError(`the archive's "${printable(entry.name)}" inflates past its stated size`);
      crc = crc32(chunk, crc);
      writeSync(fd, chunk);
    }
    if (written !== entry.size) throw new ArchiveError(`the archive's "${printable(entry.name)}" is shorter than its stated size`);
    if (crc !== entry.crc) throw new ArchiveError(`the archive's "${printable(entry.name)}" fails its CRC-32 check`);
  } catch (err) {
    // A refused archive leaves nothing behind, not even the part written.
    closeSync(fd);
    source.destroy();
    removeQuietly(destPath);
    throw err;
  }
  closeSync(fd);
  source.destroy();
  return written;
}
