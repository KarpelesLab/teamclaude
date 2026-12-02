import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LOG_LINES, REQUEST_STUCK_MS, RUN_STUCK_MS,
  parseRequest, parseRun, parseUpdater, readUpdateView, readUpdater, runningRevision, tailLines,
  updateFiles, updatePhase, writeUpdateRequest,
} from '../src/host-update.js';

// What the dashboard's Update card is told, from the files the host's updater
// leaves beside the config. The decision is pure and takes the clock as an
// argument, so every threshold here is asserted at its edge without waiting.

const NOW = Date.now();
const ago = (ms) => new Date(NOW - ms).toISOString();
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

const updater = { kind: 'systemd', every: '1d', installedAt: ago(86_400_000) };
const run = (state, extra = {}) => ({
  state, step: null, mode: 'handoff', from: SHA_A, to: SHA_B, startedAt: ago(60_000), finishedAt: null, message: 'ok', ...extra,
});

test('updateFiles names the four files beside the config the way the state file is named', () => {
  assert.deepEqual(updateFiles('/data/teamclaude.json'), {
    request: '/data/teamclaude.update-request.json',
    updater: '/data/teamclaude.updater.json',
    status: '/data/teamclaude.update.json',
    log: '/data/teamclaude.update.log',
  });
  assert.equal(updateFiles('/data/config').updater, '/data/config.updater.json');
});

// ---- the phase decision ------------------------------------------------

test('without an updater nothing can be asked, whatever else is on disk', () => {
  const request = { requestedAt: ago(1) };
  assert.deepEqual(updatePhase({ updater: null, request, run: run('running') }, NOW), { phase: 'unavailable', stuck: false });
  assert.deepEqual(updatePhase({ updater: null, request: null, run: null }, NOW), { phase: 'unavailable', stuck: false });
});

test('with an updater and nothing else the card is idle', () => {
  assert.deepEqual(updatePhase({ updater, request: null, run: null }, NOW), { phase: 'idle', stuck: false });
});

test('a finished run is shown as the phase it ended in, and is never stuck', () => {
  for (const state of ['updated', 'current', 'failed', 'rolled-back']) {
    const finishedAt = ago(1);
    // Years old: an old result is still the last thing that happened.
    const old = run(state, { startedAt: ago(400 * 86_400_000), finishedAt });
    assert.deepEqual(updatePhase({ updater, request: null, run: old }, NOW), { phase: state, stuck: false }, state);
  }
});

test('a request that is waiting is requested, and stuck once it has waited more than two minutes', () => {
  assert.deepEqual(updatePhase({ updater, request: { requestedAt: ago(0) }, run: null }, NOW), { phase: 'requested', stuck: false });
  assert.deepEqual(updatePhase({ updater, request: { requestedAt: ago(REQUEST_STUCK_MS) }, run: null }, NOW), { phase: 'requested', stuck: false }, 'exactly two minutes is not over');
  assert.deepEqual(updatePhase({ updater, request: { requestedAt: ago(REQUEST_STUCK_MS + 1) }, run: null }, NOW), { phase: 'requested', stuck: true });
});

test('a request outranks the finished run before it: a click after a failure shows requested', () => {
  const request = { requestedAt: ago(1_000) };
  for (const state of ['updated', 'current', 'failed', 'rolled-back']) {
    assert.deepEqual(updatePhase({ updater, request, run: run(state, { finishedAt: ago(5_000) }) }, NOW), { phase: 'requested', stuck: false }, state);
  }
});

test('a run in progress is running, and stuck once it has been running more than two hours', () => {
  assert.deepEqual(updatePhase({ updater, request: null, run: run('running', { startedAt: ago(RUN_STUCK_MS) }) }, NOW), { phase: 'running', stuck: false }, 'exactly two hours is not over');
  assert.deepEqual(updatePhase({ updater, request: null, run: run('running', { startedAt: ago(RUN_STUCK_MS + 1) }) }, NOW), { phase: 'running', stuck: true });
});

test('a run in progress outranks a request, which is for the next run', () => {
  assert.deepEqual(
    updatePhase({ updater, request: { requestedAt: ago(REQUEST_STUCK_MS * 10) }, run: run('running') }, NOW),
    { phase: 'running', stuck: false },
    'the old request does not make a live run look stuck',
  );
});

test('a start time in the future (clock skew between host and container) is not stuck', () => {
  assert.equal(updatePhase({ updater, request: null, run: run('running', { startedAt: ago(-3_600_000) }) }, NOW).stuck, false);
  assert.equal(updatePhase({ updater, request: { requestedAt: ago(-3_600_000) }, run: null }, NOW).stuck, false);
});

// ---- parsing at the boundary ------------------------------------------

test('parseUpdater accepts what the installer writes and reads everything else as no updater', () => {
  assert.deepEqual(parseUpdater(JSON.stringify(updater)), updater);
  assert.deepEqual(parseUpdater(JSON.stringify({ ...updater, every: null })), { ...updater, every: null });
  // A field of the wrong shape: `every` only decorates, the file is still an updater.
  assert.deepEqual(parseUpdater(JSON.stringify({ ...updater, every: 5 })), { ...updater, every: null });
  for (const text of [null, '', '{', 'null', '[]', '"systemd"', '42', '{}',
    JSON.stringify({ kind: 'systemd' }),
    JSON.stringify({ kind: 'systemd', installedAt: 'yesterday' }),
    JSON.stringify({ kind: 7, installedAt: updater.installedAt }),
    JSON.stringify({ kind: '', installedAt: updater.installedAt })]) {
    assert.equal(parseUpdater(text), null, String(text));
  }
});

test('parseRequest needs a timestamp and nothing else', () => {
  assert.deepEqual(parseRequest(JSON.stringify({ requestedAt: ago(5) })), { requestedAt: ago(5) });
  for (const text of [null, '', '{', '[]', '{}', JSON.stringify({ requestedAt: 5 }), JSON.stringify({ requestedAt: 'soon' })]) {
    assert.equal(parseRequest(text), null, String(text));
  }
});

test('parseRun keeps a well-formed report whole', () => {
  const report = run('failed', { step: 'build', mode: 'restart', finishedAt: ago(10), message: 'docker build failed' });
  assert.deepEqual(parseRun(JSON.stringify(report)), report);
  assert.deepEqual(parseRun(JSON.stringify({ ...report, step: null, mode: null, from: null, to: null })), { ...report, step: null, mode: null, from: null, to: null });
});

test('parseRun without a known state or a start time is no report', () => {
  for (const text of [null, '', 'not json', '[]', '7', '{}',
    JSON.stringify({ ...run('running'), state: 'exploded' }),
    JSON.stringify({ ...run('running'), state: undefined }),
    JSON.stringify({ ...run('running'), startedAt: undefined }),
    JSON.stringify({ ...run('running'), startedAt: 'a while ago' }),
    JSON.stringify({ ...run('running'), startedAt: 12345 })]) {
    assert.equal(parseRun(text), null, String(text));
  }
});

test('parseRun reads a field of the wrong shape as absent without dropping the report', () => {
  const parsed = parseRun(JSON.stringify({
    state: 'failed', step: 'compile', mode: 'teleport', from: 'main', to: SHA_B.toUpperCase(),
    startedAt: ago(30), finishedAt: 'never', message: { not: 'a string' },
  }));
  assert.deepEqual(parsed, {
    state: 'failed', step: null, mode: null, from: null, to: null, startedAt: ago(30), finishedAt: null, message: '',
  });
});

test('parseRun keeps the message to one safe line', () => {
  const parsed = parseRun(JSON.stringify({ ...run('failed'), message: 'step one\n[2024-01-01] forged\u001b[2J line' }));
  assert.equal(parsed.message, 'step one [2024-01-01] forged line');
});

test('tailLines gives the last lines, each cleaned, and none for an empty log', () => {
  assert.deepEqual(tailLines(null), []);
  assert.deepEqual(tailLines(''), []);
  assert.deepEqual(tailLines('one\ntwo\nthree\n', 2), ['two', 'three']);
  assert.deepEqual(tailLines('a\r\nb\r\n'), ['a', 'b'], 'a Windows line ending is a line ending');
  assert.deepEqual(tailLines('\u001b[32mgreen\u001b[0m\nbell\u0007here'), ['green', 'bell here'], 'escape sequences and control characters are stripped');
  const many = Array.from({ length: LOG_LINES + 10 }, (_, i) => `line ${i}`).join('\n');
  const tail = tailLines(many);
  assert.equal(tail.length, LOG_LINES);
  assert.equal(tail.at(-1), `line ${LOG_LINES + 9}`);
  assert.ok(tailLines('x'.repeat(5000))[0].length < 1000, 'a very long line is bounded');
});

test('runningRevision is the commit the image says, or null', () => {
  assert.equal(runningRevision({ TEAMCLAUDE_REVISION: SHA_A }), SHA_A);
  assert.equal(runningRevision({ TEAMCLAUDE_REVISION: 'abcdef0' }), 'abcdef0', 'a short sha is a revision');
  assert.equal(runningRevision({ TEAMROUTER_REVISION: SHA_B, TEAMCLAUDE_REVISION: SHA_A }), SHA_B, 'the renamed variable wins');
  for (const value of ['unknown', '', 'abc123', 'ABCDEF0', `${SHA_A}0`, 'main', 'abcdef0\n']) {
    assert.equal(runningRevision({ TEAMCLAUDE_REVISION: value }), null, JSON.stringify(value));
  }
  assert.equal(runningRevision({}), null);
});

// ---- the files on disk ------------------------------------------------

async function withDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-host-update-'));
  try {
    return await fn(dir, updateFiles(join(dir, 'config.json')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('with no files at all the view is unavailable and empty', async () => {
  await withDir(async (_dir, files) => {
    assert.deepEqual(await readUpdateView(files, NOW), {
      phase: 'unavailable', stuck: false, updater: null, requestedAt: null, run: null, log: [],
    });
    assert.equal(await readUpdater(files), null);
  });
});

test('a view assembled from every file', async () => {
  await withDir(async (_dir, files) => {
    await writeFile(files.updater, JSON.stringify(updater));
    await writeFile(files.status, JSON.stringify(run('running', { step: 'build' })));
    await writeFile(files.log, 'pulling\nbuilding\n');
    const view = await readUpdateView(files, NOW);
    assert.equal(view.phase, 'running');
    assert.equal(view.stuck, false);
    assert.deepEqual(view.updater, updater);
    assert.equal(view.run.step, 'build');
    assert.equal(view.requestedAt, null);
    assert.deepEqual(view.log, ['pulling', 'building']);
    assert.deepEqual(await readUpdater(files), updater);
  });
});

test('the view reports a waiting request and its age decides stuck', async () => {
  await withDir(async (_dir, files) => {
    await writeFile(files.updater, JSON.stringify(updater));
    await writeFile(files.request, JSON.stringify({ requestedAt: ago(REQUEST_STUCK_MS + 5_000) }));
    const view = await readUpdateView(files, NOW);
    assert.equal(view.phase, 'requested');
    assert.equal(view.stuck, true);
    assert.equal(view.requestedAt, ago(REQUEST_STUCK_MS + 5_000));
  });
});

test('files that cannot be read, or are not what the host writes, read as absent and never throw', async () => {
  await withDir(async (_dir, files) => {
    await writeFile(files.updater, JSON.stringify(updater));
    await writeFile(files.request, '{"requestedAt": ');                      // half written
    await writeFile(files.status, JSON.stringify({ state: 'on fire' }));      // unknown state
    await mkdir(files.log);                                                   // a directory where the log should be
    const view = await readUpdateView(files, NOW);
    assert.deepEqual(view, { phase: 'idle', stuck: false, updater, requestedAt: null, run: null, log: [] });
  });
});

test('a binary or oversized updater file is no updater', async () => {
  await withDir(async (_dir, files) => {
    await writeFile(files.updater, Buffer.concat([Buffer.from(JSON.stringify(updater).slice(0, -1)), Buffer.alloc(200 * 1024, 0x20), Buffer.from('}')]));
    assert.equal(await readUpdater(files), null, 'bigger than the host would write: truncated, so not JSON');
    await writeFile(files.updater, Buffer.from([0xff, 0xfe, 0x00, 0x80]));
    assert.equal(await readUpdater(files), null);
  });
});

test('only the end of a long log is read, and it starts on a whole line', async () => {
  await withDir(async (_dir, files) => {
    const lines = Array.from({ length: 20_000 }, (_, i) => `build step ${i}`);
    await writeFile(files.log, `${lines.join('\n')}\n`);
    const view = await readUpdateView(files, NOW);
    assert.equal(view.log.length, LOG_LINES);
    assert.equal(view.log.at(-1), 'build step 19999');
    assert.equal(view.log[0], `build step ${20_000 - LOG_LINES}`);
  });
});

// ---- writing the request ----------------------------------------------

test('writeUpdateRequest leaves the request where the host looks, readable only by its owner', async () => {
  await withDir(async (dir, files) => {
    const out = await writeUpdateRequest(files, NOW);
    assert.equal(out.requestedAt, new Date(NOW).toISOString());
    assert.deepEqual(JSON.parse(await readFile(files.request, 'utf8')), { requestedAt: out.requestedAt });
    if (process.platform !== 'win32') assert.equal((await stat(files.request)).mode & 0o777, 0o600);
    assert.deepEqual(await readdir(dir), ['config.update-request.json'], 'no temporary file is left beside it');
  });
});

test('writeUpdateRequest replaces a request that is waiting', async () => {
  await withDir(async (_dir, files) => {
    await writeUpdateRequest(files, NOW - 60_000);
    const second = await writeUpdateRequest(files, NOW);
    assert.deepEqual(parseRequest(await readFile(files.request, 'utf8')), { requestedAt: second.requestedAt });
  });
});

test('writeUpdateRequest into a directory that is not there fails and leaves nothing behind', async () => {
  await withDir(async (dir) => {
    const files = updateFiles(join(dir, 'missing', 'config.json'));
    await assert.rejects(() => writeUpdateRequest(files, NOW), { code: 'ENOENT' });
    assert.deepEqual(await readdir(dir), []);
  });
});
