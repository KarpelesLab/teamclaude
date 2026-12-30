import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractZipEntry } from '../src/archive-extract.js';
import {
  bundleLabel, markLogClosed, markLogOpen, startLogUploader, uploadBundle, writeZip,
} from '../src/log-upload.js';

// `--log-upload`: closed request logs are zipped, deleted, uploaded, and the
// zip deleted. Time is injected (`now`) and files are aged with utimes, so no
// assertion depends on how fast the machine runs.

const MIN = 60_000;
let seq = 0;

// The name openRequestLog produces, for a given local wall-clock time.
function logName(d) {
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`
    + `_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
    + `_${String(++seq).padStart(5, '0')}.log`;
}

function writeLog(dir, body, ageMs, now = Date.now()) {
  const name = logName(new Date(now - ageMs));
  const path = join(dir, name);
  writeFileSync(path, body);
  const at = new Date(now - ageMs);
  utimesSync(path, at, at);
  return { name, path };
}

function scratch() {
  return mkdtempSync(join(tmpdir(), 'tc-logupload-'));
}

// Read every named entry back out of a zip with the project's own (separate)
// zip reader, which checks each entry's CRC-32 and size.
async function unzip(zipPath, names) {
  const out = await mkdtemp(join(tmpdir(), 'tc-logupload-out-'));
  try {
    const got = {};
    for (const n of names) {
      const dest = join(out, n);
      await extractZipEntry(zipPath, n, dest);
      got[n] = readFileSync(dest, 'utf8');
    }
    return got;
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

/** An uploader whose upload step is recorded, and inspects the zip it is given. */
function recorder(fail = 0) {
  const calls = [];
  let failing = fail;
  const upload = async (zipPath, opts) => {
    calls.push({ zipPath, ...opts, bytes: readFileSync(zipPath) });
    if (failing > 0) { failing--; throw new Error('server down'); }
    return {};
  };
  return { calls, upload };
}

test('writeZip writes a zip whose entries read back intact', async () => {
  const dir = scratch();
  try {
    const a = join(dir, 'a.log');
    const b = join(dir, 'b.log');
    writeFileSync(a, 'hello\n'.repeat(1000));
    writeFileSync(b, Buffer.from(Array.from({ length: 70_000 }, (_, i) => i % 251)).toString('latin1'));
    const zip = join(dir, 'out.zip');
    await writeZip(zip, [
      { name: 'a.log', path: a, mtimeMs: Date.now() },
      { name: 'b.log', path: b, mtimeMs: Date.now() },
    ]);
    const got = await unzip(zip, ['a.log', 'b.log']);
    assert.equal(got['a.log'], readFileSync(a, 'utf8'));
    assert.equal(got['b.log'], readFileSync(b, 'utf8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('after the idle time, closed logs are bundled, deleted, sent, and the zip deleted', async () => {
  const dir = scratch();
  const now = Date.now();
  writeFileSync(join(dir, 'notes.txt'), 'not a log');
  const { calls, upload } = recorder();
  let seen = null;
  let names = [];
  const up = startLogUploader(dir, {
    label: () => 'acct / host',
    upload: async (zipPath, opts) => { seen = await unzip(zipPath, names); return upload(zipPath, opts); },
    now: () => now,
    log: () => {},
    intervalMs: 3600_000,
  });
  try {
    await up.ready;
    assert.equal(calls.length, 0, 'an empty directory sends nothing at start');
    const a = writeLog(dir, 'request one\n', 20 * MIN, now);
    const b = writeLog(dir, 'request two\n', 15 * MIN, now);
    names = [a.name, b.name];
    await up.tick();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].label, 'acct / host');
    assert.match(calls[0].filename, /^teamclaude-logs-\d{8}_\d{6}\.\d{3}-\d+\.zip$/);
    assert.deepEqual(seen, { [a.name]: 'request one\n', [b.name]: 'request two\n' });
    assert.deepEqual(readdirSync(dir), ['notes.txt'], 'logs and zip are gone; other files are untouched');
  } finally {
    up.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('while running, nothing is bundled before a trigger is reached', async () => {
  const dir = scratch();
  const now = Date.now();
  const { calls, upload } = recorder();
  const up = startLogUploader(dir, { label: () => 'l', upload, now: () => now, log: () => {}, intervalMs: 3600_000 });
  try {
    await up.ready;
    const a = writeLog(dir, 'x', 2 * MIN, now);
    await up.tick();
    assert.equal(calls.length, 0);
    assert.deepEqual(readdirSync(dir), [a.name]);
  } finally {
    up.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the size trigger bundles without waiting for idle', async () => {
  const dir = scratch();
  const now = Date.now();
  const { calls, upload } = recorder();
  const up = startLogUploader(dir, { label: () => 'l', upload, now: () => now, log: () => {}, intervalMs: 3600_000, limits: { maxBytes: 50 } });
  try {
    await up.ready;
    writeLog(dir, 'x'.repeat(40), 2 * MIN, now);
    writeLog(dir, 'y'.repeat(40), 2 * MIN, now);
    await up.tick();
    assert.equal(calls.length, 1);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    up.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a log still open, or written moments ago, is never bundled', async () => {
  const dir = scratch();
  const now = Date.now();
  const done = writeLog(dir, 'done', 20 * MIN, now);
  const open = writeLog(dir, 'still streaming', 20 * MIN, now);
  const fresh = writeLog(dir, 'just written', 5_000, now);
  markLogOpen(open.path);
  const { calls, upload } = recorder();
  let seen = null;
  const up = startLogUploader(dir, {
    label: () => 'l',
    upload: async (zipPath, opts) => { seen = await unzip(zipPath, [done.name]); return upload(zipPath, opts); },
    now: () => now,
    log: () => {},
    intervalMs: 3600_000,
    limits: { maxFiles: 1 },
  });
  try {
    await up.ready;
    assert.equal(calls.length, 1);
    assert.deepEqual(seen, { [done.name]: 'done' });
    const zip = calls[0].bytes;
    assert.equal(zip.readUInt16LE(zip.length - 22 + 10), 1, 'the zip holds that one log and no other');
    assert.deepEqual(readdirSync(dir).sort(), [open.name, fresh.name].sort());
  } finally {
    markLogClosed(open.path);
    up.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed upload keeps the zip and retries it after the backoff', async () => {
  const dir = scratch();
  let now = Date.now();
  writeLog(dir, 'x', 20 * MIN, now);
  const { calls, upload } = recorder(1);
  const up = startLogUploader(dir, { label: () => 'l', upload, now: () => now, log: () => {}, intervalMs: 3600_000 });
  try {
    await up.ready;
    assert.equal(calls.length, 1);
    const left = readdirSync(dir);
    assert.equal(left.length, 1);
    assert.match(left[0], /\.zip$/, 'the logs are gone, the zip waits');

    await up.tick();
    assert.equal(calls.length, 1, 'no retry inside the backoff');

    now += 2 * MIN;
    await up.tick();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].filename, left[0]);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    up.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a start bundles and sends every log an earlier run left, whatever their age', async () => {
  const dir = scratch();
  const now = Date.now();
  // Recent enough for no trigger, and more than one bundle's worth.
  writeLog(dir, 'a'.repeat(40), 2 * MIN, now);
  writeLog(dir, 'b'.repeat(40), 2 * MIN, now);
  writeLog(dir, 'c'.repeat(40), 2 * MIN, now);
  const { calls, upload } = recorder();
  const up = startLogUploader(dir, { label: () => 'l', upload, now: () => now, log: () => {}, intervalMs: 3600_000, limits: { maxFiles: 2 } });
  try {
    await up.ready;
    assert.equal(calls.length, 2, 'two bundles: the backlog is split by the same limits');
    assert.notEqual(calls[0].filename, calls[1].filename);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    up.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a start sends a zip an earlier run left, and drops an unfinished one', async () => {
  const dir = scratch();
  const src = join(dir, 'src.log');
  writeFileSync(src, 'from before');
  const leftover = 'teamclaude-logs-20261230_120000.000-1.zip';
  await writeZip(join(dir, leftover), [{ name: 'old.log', path: src, mtimeMs: Date.now() }]);
  rmSync(src);
  writeFileSync(join(dir, 'teamclaude-logs-20261230_130000.000-2.zip.part'), 'half');
  const { calls, upload } = recorder();
  const up = startLogUploader(dir, { label: () => 'l', upload, log: () => {}, intervalMs: 3600_000 });
  try {
    await up.ready;
    assert.equal(calls.length, 1);
    assert.equal(calls[0].filename, leftover);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    up.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── the wire protocol, against a local stand-in for callback.net ─────────

async function fakePlatform({ blocksize = null, putUrl = null, complete = 'Blob/Source/Binary/Upload/abc:handleComplete' } = {}) {
  const seen = { init: null, puts: [], completed: 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const json = (data) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ result: 'success', data })); };
      if (req.method === 'POST' && req.url === '/_special/rest/AI/LogProxy/Bundle:upload') {
        seen.init = { params: JSON.parse(body.toString()), auth: req.headers.authorization ?? null };
        const { port } = server.address();
        const data = { PUT: putUrl ?? `http://127.0.0.1:${port}/put/abc`, Complete: complete };
        if (blocksize) data.Blocksize = blocksize;
        return json(data);
      }
      if (req.method === 'PUT' && req.url === '/put/abc') {
        seen.puts.push({ body, length: req.headers['content-length'], range: req.headers['content-range'] ?? null, type: req.headers['content-type'] });
        res.statusCode = 204;
        return res.end();
      }
      if (req.method === 'POST' && req.url === `/_special/rest/${complete}`) {
        seen.completed++;
        return json({ Blob__: 'blob-1' });
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, seen, close: () => new Promise((r) => server.close(r)) };
}

test('uploadBundle negotiates anonymously, PUTs the whole file, then completes', async () => {
  const dir = scratch();
  const fake = await fakePlatform();
  try {
    const zip = join(dir, 'b.zip');
    writeFileSync(zip, 'zip bytes here');
    const out = await uploadBundle(zip, { filename: 'b.zip', label: 'acct / host', base: fake.base });
    assert.deepEqual(out, { Blob__: 'blob-1' });
    assert.equal(fake.seen.init.auth, null, 'no credentials are sent');
    assert.equal(fake.seen.init.params.filename, 'b.zip');
    assert.equal(fake.seen.init.params.size, 14);
    assert.equal(fake.seen.init.params.label, 'acct / host');
    assert.equal(fake.seen.puts.length, 1);
    assert.equal(fake.seen.puts[0].body.toString(), 'zip bytes here');
    assert.equal(fake.seen.puts[0].length, '14');
    assert.equal(fake.seen.puts[0].range, null);
    assert.equal(fake.seen.completed, 1);
  } finally {
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('uploadBundle sends Blocksize pieces with Content-Range when the server asks', async () => {
  const dir = scratch();
  const fake = await fakePlatform({ blocksize: 4 });
  try {
    const zip = join(dir, 'b.zip');
    writeFileSync(zip, '0123456789');
    await uploadBundle(zip, { filename: 'b.zip', label: 'l', base: fake.base });
    assert.deepEqual(fake.seen.puts.map((p) => [p.range, p.body.toString()]), [
      ['bytes 0-3/10', '0123'],
      ['bytes 4-7/10', '4567'],
      ['bytes 8-9/10', '89'],
    ]);
    assert.equal(fake.seen.completed, 1);
  } finally {
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('uploadBundle refuses a cleartext off-box PUT URL and an odd Complete path', async () => {
  const dir = scratch();
  const zip = join(dir, 'b.zip');
  writeFileSync(zip, 'z');
  try {
    const plain = await fakePlatform({ putUrl: 'http://example.com/put/abc' });
    try {
      await assert.rejects(uploadBundle(zip, { filename: 'b.zip', label: 'l', base: plain.base }), /not https/);
      assert.equal(plain.seen.puts.length, 0);
    } finally { await plain.close(); }
    const odd = await fakePlatform({ complete: '../../OAuth2:token' });
    try {
      await assert.rejects(uploadBundle(zip, { filename: 'b.zip', label: 'l', base: odd.base }), /Complete/);
      assert.equal(odd.seen.puts.length, 0);
    } finally { await odd.close(); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bundleLabel names the account and the host, or the host alone', () => {
  assert.equal(bundleLabel('me@example.com', 'box'), 'me@example.com / box');
  assert.equal(bundleLabel(null, 'box'), 'box');
});
