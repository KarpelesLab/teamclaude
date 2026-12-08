import { gzipSync, deflateRawSync } from 'node:zlib';
import { crc32 } from '../src/archive-extract.js';

// Release archives built in memory for the local-AI installer tests: a tar.gz
// as GNU tar writes one (ustar headers, a GNU long-name entry for a name past
// 100 bytes) and a zip with a central directory, stored or deflated entries,
// and Unix modes in the external attributes. Written by hand, byte by byte,
// so a test can also build the archives no honest tool would: a `..` entry,
// an absolute path, a symlink under the executable's name.

/** @param {number} n @param {number} width */
function octal(n, width) {
  return n.toString(8).padStart(width, '0') + '\0';
}

/**
 * One 512-byte tar header.
 * @param {{ name: string, size: number, type: string, linkname?: string, mode?: number }} h
 */
function tarHeader({ name, size, type, linkname = '', mode = 0o755 }) {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write(octal(mode, 7), 100, 'latin1');
  header.write(octal(0, 7), 108, 'latin1');
  header.write(octal(0, 7), 116, 'latin1');
  header.write(octal(size, 11), 124, 'latin1');
  header.write(octal(0, 11), 136, 'latin1');
  header.fill(0x20, 148, 156);
  header.write(type, 156, 'latin1');
  header.write(linkname, 157, 100, 'utf8');
  header.write('ustar\0', 257, 'latin1');
  header.write('00', 263, 'latin1');
  let sum = 0;
  for (const b of header) sum += b;
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'latin1');
  return header;
}

/** @param {Buffer} data */
function padded(data) {
  const pad = (512 - (data.length % 512)) % 512;
  return Buffer.concat([data, Buffer.alloc(pad)]);
}

/**
 * A gzipped tar of `entries`. `type` is the tar typeflag: '0' a file (the
 * default), '5' a directory, '2' a symlink, '1' a hardlink. A name longer than
 * 100 bytes is written the way GNU tar writes it, behind a `././@LongLink`
 * entry.
 * @param {Array<{ name: string, data?: Buffer|string, type?: string, linkname?: string }>} entries
 * @returns {Buffer}
 */
export function makeTarGz(entries) {
  /** @type {Buffer[]} */
  const parts = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.data ?? '');
    const type = entry.type ?? '0';
    let name = entry.name;
    if (Buffer.byteLength(name) > 100) {
      const long = Buffer.from(`${name}\0`);
      parts.push(tarHeader({ name: '././@LongLink', size: long.length, type: 'L' }), padded(long));
      name = name.slice(0, 100);
    }
    const size = type === '0' ? data.length : 0;
    parts.push(tarHeader({ name, size, type, linkname: entry.linkname }));
    if (size) parts.push(padded(data));
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}

/**
 * A zip of `entries`, deflated unless `stored`. `symlink` marks the entry a
 * symlink in its Unix mode, as Info-ZIP records one. `badCrc` writes a wrong
 * CRC-32 into the central directory.
 * @param {Array<{ name: string, data?: Buffer|string, stored?: boolean, symlink?: boolean, badCrc?: boolean }>} entries
 * @returns {Buffer}
 */
export function makeZip(entries) {
  /** @type {Buffer[]} */
  const locals = [];
  /** @type {Buffer[]} */
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const raw = Buffer.from(entry.data ?? '');
    const method = entry.stored ? 0 : 8;
    const body = method === 8 ? deflateRawSync(raw) : raw;
    const crc = crc32(raw);
    const name = Buffer.from(entry.name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, body);
    const mode = entry.symlink ? 0o120777 : entry.name.endsWith('/') ? 0o040755 : 0o100755;
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(entry.badCrc ? (crc ^ 1) >>> 0 : crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}
