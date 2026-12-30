// Diagnostic log upload (`--log-upload [DIR]`).
//
// The request logger (server.js openRequestLog) writes one file per request to
// the log directory. With log upload on, those files are not kept: every so
// often the closed ones are packed into a zip, deleted, and the zip is sent to
// callback.net (`AI/LogProxy/Bundle:upload`), then deleted too. A bundle is
// made as soon as the first of these holds:
//
//   - the closed logs add up to `maxBytes` (256 MiB),
//   - there are `maxFiles` of them,
//   - nothing has been logged for `idleMs` and at least one log is waiting.
//
// and, once, at start: whatever logs an earlier run left are bundled then (as
// many bundles as the limits make of them), and every zip it left is sent.
//
// A file still being written is never touched: the logger registers every file
// it opens here (markLogOpen/markLogClosed), and a file another process may be
// writing is caught by its mtime (QUIET_MS). The order of the steps is what
// makes a crash safe: the zip is written as `.part` and renamed only when
// complete, the logs are deleted only after the rename, and the zip only after
// the upload completed. A zip left over by an earlier run is sent at the next
// start; a `.part` is an unfinished bundle whose logs were never deleted, so it
// is simply removed.
//
// The upload is anonymous and follows the platform's direct-PUT protocol: the
// endpoint answers with a `PUT` URL and a `Complete` endpoint; the whole file
// goes in one PUT (a bundle is far below the 5 GB single-PUT limit), or in
// `Blocksize` pieces if the server asks for that.
//
// Only the command line turns this on: it sends full prompts and responses off
// the machine, so a config file must not be able to enable it.

import { createReadStream } from 'node:fs';
import { open, readdir, rename, stat, unlink } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { homedir, hostname as osHostname } from 'node:os';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as zlib from 'node:zlib';
import { crc32 as crc32Js } from './archive-extract.js';
import { callbackApi, callbackBase } from './callback-auth.js';
import { safeLine } from './safe-text.js';

export const LOG_UPLOAD_ENDPOINT = 'AI/LogProxy/Bundle:upload';

/** The names openRequestLog writes, and nothing else (see sweepRequestLogs). */
export const REQUEST_LOG_NAME_RE = /^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})\.(\d{3})_\d{5,}\.log$/;
// What a finished bundle is called, and an unfinished one.
// The stamp sorts them in the order they were made; the sequence keeps two
// made in one millisecond (a start flushing a backlog) apart.
const BUNDLE_RE = /^teamclaude-logs-\d{8}_\d{6}\.\d{3}-\d+\.zip$/;
const PART_RE = /^teamclaude-logs-\d{8}_\d{6}\.\d{3}-\d+\.zip\.part$/;
let bundleSeq = 0;

export const DEFAULT_LOG_UPLOAD_LIMITS = Object.freeze({
  maxBytes: 256 * 1024 * 1024,
  maxFiles: 5000,
  idleMs: 10 * 60_000,
});
// How often the directory is looked at.
const CHECK_INTERVAL_MS = 30_000;
// A file not opened by this process is taken only once it has been quiet this
// long: another instance pointed at the same directory may be writing it.
const QUIET_MS = 60_000;
// Bundles waiting to be sent, at most; past that the oldest is dropped, so an
// unreachable server cannot fill the disk with zips.
const MAX_PENDING_BUNDLES = 16;
// Retry delays after a failed upload: doubling from one minute to one hour.
const RETRY_MIN_MS = 60_000;
const RETRY_MAX_MS = 3600_000;
// The bound on one PUT.
const PUT_TIMEOUT_MS = 30 * 60_000;
// Plain zip (no zip64): every offset and size has to fit in 32 bits, and the
// entry count in 16. A bundle stops taking files well before either.
const ZIP_MAX_BYTES = 0xf0000000;
const ZIP_MAX_ENTRIES = 0xffff;

const crc32 = typeof (/** @type {any} */ (zlib).crc32) === 'function'
  ? /** @type {(buf: Uint8Array, crc?: number) => number} */ ((/** @type {any} */ (zlib).crc32))
  : crc32Js;

/**
 * Where `--log-upload` keeps the logs when no directory is named: a private
 * directory in the user's cache, the same across restarts, so whatever one
 * run left (logs not bundled yet, zips not sent yet) is sent by the next.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function defaultLogUploadDir(env = process.env) {
  return join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'teamclaude', 'log-upload');
}

// ── files still being written ─────────────────────────────────────────────

/** Full paths of the request logs this process has open. */
const openLogs = new Set();
/** @param {string} path */
export function markLogOpen(path) { openLogs.add(path); }
/** @param {string} path */
export function markLogClosed(path) { openLogs.delete(path); }
/** @param {string} path */
export function isLogOpen(path) { return openLogs.has(path); }

// ── zip ───────────────────────────────────────────────────────────────────

/** @param {Date} d */
function dosDateTime(d) {
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

/**
 * Write a deflated zip of `files` to `destPath`, streaming each file through:
 * nothing is held whole in memory. Entries use a data descriptor (flag bit 3),
 * so a CRC and sizes need not be known before the data. The caller keeps the
 * total under the plain-zip limits.
 *
 * @param {string} destPath
 * @param {{ name: string, path: string, mtimeMs: number }[]} files
 */
export async function writeZip(destPath, files) {
  if (files.length > ZIP_MAX_ENTRIES) throw new Error('too many entries for a zip');
  const fh = await open(destPath, 'wx', 0o600);
  try {
    let offset = 0;
    const put = async (/** @type {Buffer} */ buf) => {
      let done = 0;
      while (done < buf.length) {
        const { bytesWritten } = await fh.write(buf, done, buf.length - done, offset + done);
        done += bytesWritten;
      }
      offset += buf.length;
    };
    /** @type {Buffer[]} */
    const central = [];
    for (const file of files) {
      const name = Buffer.from(file.name, 'utf8');
      const { time, date } = dosDateTime(new Date(file.mtimeMs));
      const localOffset = offset;
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4); // version needed: 2.0 (deflate)
      local.writeUInt16LE(0x0008, 6); // data descriptor follows
      local.writeUInt16LE(8, 8); // deflate
      local.writeUInt16LE(time, 10);
      local.writeUInt16LE(date, 12);
      // CRC and sizes (14..25) are zero here and given in the descriptor.
      local.writeUInt16LE(name.length, 26);
      await put(Buffer.concat([local, name]));

      let crc = 0;
      let size = 0;
      let compressed = 0;
      const tally = new Transform({
        transform(chunk, _enc, cb) { crc = crc32(chunk, crc); size += chunk.length; cb(null, chunk); },
      });
      await pipeline(createReadStream(file.path), tally, zlib.createDeflateRaw({ level: 6 }), /** @param {AsyncIterable<Buffer>} source */ async function* (source) {
        for await (const chunk of source) { compressed += chunk.length; await put(chunk); }
      });
      if (offset >= ZIP_MAX_BYTES || size >= ZIP_MAX_BYTES) throw new Error('bundle too large for a plain zip');

      const desc = Buffer.alloc(16);
      desc.writeUInt32LE(0x08074b50, 0);
      desc.writeUInt32LE(crc >>> 0, 4);
      desc.writeUInt32LE(compressed, 8);
      desc.writeUInt32LE(size, 12);
      await put(desc);

      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(0x0314, 4); // made by: Unix, 2.0
      cd.writeUInt16LE(20, 6);
      cd.writeUInt16LE(0x0008, 8);
      cd.writeUInt16LE(8, 10);
      cd.writeUInt16LE(time, 12);
      cd.writeUInt16LE(date, 14);
      cd.writeUInt32LE(crc >>> 0, 16);
      cd.writeUInt32LE(compressed, 20);
      cd.writeUInt32LE(size, 24);
      cd.writeUInt16LE(name.length, 28);
      // extra, comment, disk, internal attrs: 0
      cd.writeUInt32LE((0o100600 << 16) >>> 0, 38); // a regular file, 0600
      cd.writeUInt32LE(localOffset, 42);
      central.push(cd, name);
    }
    const cdStart = offset;
    const cdBuf = Buffer.concat(central);
    await put(cdBuf);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(files.length, 8);
    eocd.writeUInt16LE(files.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(cdStart, 16);
    await put(eocd);
    await fh.sync();
  } finally {
    await fh.close();
  }
}

// ── upload ────────────────────────────────────────────────────────────────

// The `PUT` URL the server hands back must be https (http for loopback only,
// for a test server), as for every other endpoint this proxy talks to.
/** @param {unknown} raw */
function uploadUrl(raw) {
  let u = null;
  try { u = new URL(String(raw)); } catch { /* refused below */ }
  const loopback = u && /^(localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\])$/.test(u.hostname);
  if (u && (u.protocol === 'https:' || (u.protocol === 'http:' && loopback))) return u;
  throw new Error('the upload endpoint answered with an upload URL that is not https');
}

// `Complete` is an API path such as `Blob/Source/Binary/Upload/<id>:handleComplete`,
// called on the same API. Anything else (a URL, a `..` segment) is refused.
/** @param {unknown} raw */
function completePath(raw) {
  const s = String(raw ?? '');
  if (/^[\w-]+(\/[\w-]+)*:\w+$/.test(s)) return s;
  throw new Error('the upload endpoint answered with an unusable Complete endpoint');
}

/**
 * PUT bytes `start..end` (inclusive) of `path` to `url`.
 * @param {URL} url
 * @param {string} path
 * @param {{ start: number, end: number, total: number, ranged: boolean, contentType: string, timeoutMs?: number }} opts
 */
function putRange(url, path, { start, end, total, ranged, contentType, timeoutMs = PUT_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    /** @type {Record<string, string>} */
    const headers = { 'Content-Type': contentType, 'Content-Length': String(end - start + 1) };
    if (ranged) headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
    /** @param {http.IncomingMessage} res */
    const onResponse = (res) => {
      res.resume();
      res.on('end', () => {
        const status = res.statusCode ?? 0;
        if (status >= 200 && status < 300) resolve(undefined);
        else reject(new Error(`upload PUT answered HTTP ${status}`));
      });
      res.on('error', reject);
    };
    const options = { method: 'PUT', headers, timeout: timeoutMs };
    const req = url.protocol === 'https:' ? https.request(url, options, onResponse) : http.request(url, options, onResponse);
    req.on('timeout', () => req.destroy(new Error('upload PUT timed out')));
    req.on('error', reject);
    const src = createReadStream(path, { start, end });
    src.on('error', (err) => req.destroy(err));
    src.pipe(req);
  });
}

/**
 * Send one bundle: negotiate, PUT, complete. Resolves with what `Complete`
 * returned; the caller deletes the file.
 *
 * @param {string} zipPath
 * @param {{ filename: string, label: string, base?: string, fetchImpl?: typeof fetch }} opts
 */
export async function uploadBundle(zipPath, { filename, label, base = callbackBase(), fetchImpl = fetch }) {
  const { size, mtimeMs } = await stat(zipPath);
  const contentType = 'application/zip';
  const info = await callbackApi('POST', LOG_UPLOAD_ENDPOINT, {
    filename, size, type: contentType, lastModified: Math.floor(mtimeMs / 1000), label,
  }, { base, fetchImpl });
  if (!info?.PUT) throw new Error('the upload endpoint did not offer a direct PUT upload');
  const url = uploadUrl(info.PUT);
  const complete = completePath(info.Complete);
  const block = Number(info.Blocksize);
  const ranged = Number.isFinite(block) && block > 0 && size > block;
  const step = ranged ? block : Math.max(size, 1);
  if (size === 0) {
    await putRange(url, zipPath, { start: 0, end: -1, total: 0, ranged: false, contentType });
  } else {
    for (let start = 0; start < size; start += step) {
      const end = Math.min(size, start + step) - 1;
      await putRange(url, zipPath, { start, end, total: size, ranged, contentType });
    }
  }
  return callbackApi('POST', complete, {}, { base, fetchImpl });
}

// ── the bundler ───────────────────────────────────────────────────────────

function stamp(d = new Date()) {
  const pad = (/** @type {number} */ n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/**
 * The label a bundle is sent with: the account in use and this machine.
 * @param {string|null|undefined} account
 * @param {string} [host]
 */
export function bundleLabel(account, host = osHostname()) {
  const a = account ? safeLine(String(account), 120) : '';
  const h = safeLine(host || 'unknown-host', 120);
  return a ? `${a} / ${h}` : h;
}

/**
 * Start shipping the request logs in `logDir`. Returns a handle whose `stop()`
 * clears the timer; an upload in flight is left to finish or to be retried at
 * the next start.
 *
 * @param {string} logDir
 * @param {{
 *   label: () => string,
 *   limits?: Partial<typeof DEFAULT_LOG_UPLOAD_LIMITS>,
 *   upload?: (zipPath: string, opts: { filename: string, label: string }) => Promise<unknown>,
 *   now?: () => number,
 *   log?: (msg: string) => void,
 *   intervalMs?: number,
 * }} opts
 */
export function startLogUploader(logDir, {
  label,
  limits = {},
  upload = uploadBundle,
  now = Date.now,
  log = (msg) => console.log(`[TeamClaude] ${msg}`),
  intervalMs = CHECK_INTERVAL_MS,
}) {
  const lim = { ...DEFAULT_LOG_UPLOAD_LIMITS, ...limits };
  /** @type {Map<string, { size: number, mtimeMs: number }>} closed logs already stat'd */
  const known = new Map();
  let busy = false;
  let stopped = false;
  let failures = 0;
  let retryAt = 0;
  // Until the first look has bundled: logs already in the directory at start
  // are an earlier run's, done with, and are sent without waiting for a trigger.
  let startup = true;

  /** Closed logs, oldest first, and whether any log is still open. */
  async function scan() {
    const entries = await readdir(logDir, { withFileTypes: true });
    const seen = new Set();
    /** @type {{ name: string, path: string, size: number, mtimeMs: number }[]} */
    const closed = [];
    /** @type {string[]} */ const bundles = [];
    let open = false;
    for (const e of entries) {
      if (!e.isFile()) continue;
      if (BUNDLE_RE.test(e.name)) { bundles.push(e.name); continue; }
      if (!REQUEST_LOG_NAME_RE.test(e.name)) continue;
      const path = join(logDir, e.name);
      seen.add(e.name);
      if (isLogOpen(path)) { open = true; continue; }
      let st = known.get(e.name);
      if (!st) {
        try {
          const s = await stat(path);
          st = { size: s.size, mtimeMs: s.mtimeMs };
        } catch { continue; }
        // Remembered only once quiet: until then it may still grow.
        if (now() - st.mtimeMs >= QUIET_MS) known.set(e.name, st);
      }
      if (now() - st.mtimeMs < QUIET_MS) { open = true; continue; }
      closed.push({ name: e.name, path, ...st });
    }
    for (const name of known.keys()) if (!seen.has(name)) known.delete(name);
    closed.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    bundles.sort();
    return { closed, bundles, open };
  }

  /** @param {{ size: number, mtimeMs: number }[]} closed @param {boolean} open */
  function due(closed, open) {
    if (!closed.length) return false;
    // The first look after a start takes whatever an earlier run left.
    if (startup) return true;
    const bytes = closed.reduce((s, f) => s + f.size, 0);
    if (bytes >= lim.maxBytes || closed.length >= lim.maxFiles) return true;
    if (open) return false;
    const newest = Math.max(...closed.map((f) => f.mtimeMs));
    return now() - newest >= lim.idleMs;
  }

  /** @param {{ name: string, path: string, size: number, mtimeMs: number }[]} closed */
  async function bundle(closed) {
    /** @type {typeof closed} */
    const take = [];
    let bytes = 0;
    for (const f of closed) {
      if (take.length >= lim.maxFiles || take.length >= ZIP_MAX_ENTRIES) break;
      if (take.length && bytes >= lim.maxBytes) break;
      // One file too big for a plain zip on its own is left where it is.
      if (bytes + f.size >= ZIP_MAX_BYTES * 0.9) {
        if (!take.length) log(`Log upload: ${f.name} is too large to bundle; left in ${logDir}`);
        continue;
      }
      take.push(f);
      bytes += f.size;
    }
    if (!take.length) return null;
    const name = `teamclaude-logs-${stamp(new Date(now()))}-${++bundleSeq}.zip`;
    const part = join(logDir, `${name}.part`);
    try {
      await writeZip(part, take);
      await rename(part, join(logDir, name));
    } catch (err) {
      await unlink(part).catch(() => {});
      throw err;
    }
    for (const f of take) {
      await unlink(f.path).catch(() => {});
      known.delete(f.name);
    }
    log(`Log upload: bundled ${take.length} log(s), ${bytes} bytes, into ${name}`);
    return { name, taken: new Set(take.map((f) => f.name)) };
  }

  /** @param {string[]} bundles */
  async function send(bundles) {
    // Too many waiting: the oldest go, so a dead server cannot fill the disk.
    while (bundles.length > MAX_PENDING_BUNDLES) {
      const drop = /** @type {string} */ (bundles.shift());
      await unlink(join(logDir, drop)).catch(() => {});
      log(`Log upload: dropped ${drop}, ${MAX_PENDING_BUNDLES} bundles are already waiting`);
    }
    if (now() < retryAt) return;
    for (const name of bundles) {
      if (stopped) return;
      const path = join(logDir, name);
      try {
        await upload(path, { filename: name, label: label() });
      } catch (/** @type {any} */ err) {
        failures++;
        const wait = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** (failures - 1));
        retryAt = now() + wait;
        log(`Log upload: sending ${name} failed (${safeLine(err?.message || String(err), 200)}); retrying in ${Math.round(wait / 60_000)} min`);
        return;
      }
      failures = 0;
      retryAt = 0;
      await unlink(path).catch(() => {});
      log(`Log upload: sent ${name}`);
    }
  }

  async function tick() {
    if (busy || stopped) return;
    busy = true;
    try {
      const { closed, bundles, open } = await scan();
      // At most one bundle a look while running; at start, everything left.
      let rest = closed;
      while (due(rest, open)) {
        const made = await bundle(rest);
        if (!made) break;
        bundles.push(made.name);
        if (!startup) break;
        rest = rest.filter((f) => !made.taken.has(f.name));
      }
      startup = false;
      if (bundles.length) await send(bundles);
    } catch (/** @type {any} */ err) {
      log(`Log upload: ${safeLine(err?.message || String(err), 200)}`);
    } finally {
      busy = false;
    }
  }

  // An unfinished bundle from an earlier run: its logs were never deleted, so
  // the zip is just thrown away and they go into the next one.
  const ready = readdir(logDir).then(async (names) => {
    for (const n of names) if (PART_RE.test(n)) await unlink(join(logDir, n)).catch(() => {});
  }).catch(() => {}).then(tick);

  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return {
    ready,
    tick,
    stop() { stopped = true; clearInterval(timer); },
  };
}
