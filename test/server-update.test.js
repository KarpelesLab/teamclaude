import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnServer } from '../test-helpers/spawn-server.js';
import { updateFiles } from '../src/host-update.js';

// The dashboard's Update button, against the real server. The proxy in a
// container only asks: POST /teamclaude/update writes a request file beside the
// config, and GET reads back what the host's updater left there. Every config
// here is a throwaway in its own temp directory, so the files the routes touch
// are the test's own.

const OPERATOR_KEY = 'tc-operator';
const LAPTOP_KEY = 'tc-laptop';
const T = { timeout: 60_000 };
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const NO_UPDATER = "No updater is set up on this machine's host. On the host, in the checkout docker compose builds, run: teamclaude update compose install";

async function start({ env = {}, proxy = {}, peers } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-update-'));
  const server = await spawnServer({
    dir,
    env,
    config: () => ({
      upstream: 'http://127.0.0.1:9',
      upstreamProxy: false,
      autoUpdate: false,
      accounts: [{ name: 'test', type: 'apikey', apiKey: 'sk-test' }],
      proxy: { apiKey: OPERATOR_KEY, clientKeys: [{ name: 'laptop', key: LAPTOP_KEY }, { name: 'agent', key: 'tc-agent', scope: 'inference' }], ...proxy },
      ...(peers ? { peers } : {}),
    }),
  });
  return { ...server, files: updateFiles(server.configPath), cleanup: async () => { await server.stop(); await rm(dir, { recursive: true, force: true }); } };
}

async function call(server, method, path, { key = OPERATOR_KEY, headers = {} } = {}) {
  const res = await fetch(`http://127.0.0.1:${server.port}${path}`, { method, headers: { 'x-api-key': key, ...headers } });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, headers: res.headers, body, text };
}

const installUpdater = (server, extra = {}) => writeFile(server.files.updater, JSON.stringify({ kind: 'systemd', every: '1d', installedAt: new Date().toISOString(), ...extra }));

test('with no updater on the host the card is unavailable, and a click says how to set one up', T, async () => {
  const server = await start();
  try {
    const got = await call(server, 'GET', '/teamclaude/update');
    assert.equal(got.status, 200);
    assert.equal(got.body.ok, true);
    assert.equal(got.body.phase, 'unavailable');
    assert.equal(got.body.stuck, false);
    assert.equal(got.body.updater, null);
    assert.equal(got.body.requestedAt, null);
    assert.equal(got.body.run, null);
    assert.deepEqual(got.body.log, []);
    assert.equal(got.headers.get('cache-control'), 'no-store');

    const click = await call(server, 'POST', '/teamclaude/update');
    assert.equal(click.status, 409);
    assert.deepEqual(click.body, { ok: false, error: NO_UPDATER });
    assert.equal(existsSync(server.files.request), false, 'nothing was written for the host to act on');
  } finally {
    await server.cleanup();
  }
});

test('a click writes the request for the host, and the card then shows it as requested', T, async () => {
  const server = await start();
  try {
    await installUpdater(server);
    const idle = await call(server, 'GET', '/teamclaude/update');
    assert.equal(idle.body.phase, 'idle');
    assert.equal(idle.body.updater.kind, 'systemd');
    assert.equal(idle.body.updater.every, '1d');

    const click = await call(server, 'POST', '/teamclaude/update');
    assert.equal(click.status, 202);
    assert.equal(click.body.ok, true);
    assert.ok(!Number.isNaN(Date.parse(click.body.requestedAt)));

    assert.deepEqual(JSON.parse(await readFile(server.files.request, 'utf8')), { requestedAt: click.body.requestedAt });
    if (process.platform !== 'win32') assert.equal((await stat(server.files.request)).mode & 0o777, 0o600);

    const waiting = await call(server, 'GET', '/teamclaude/update');
    assert.equal(waiting.body.phase, 'requested');
    assert.equal(waiting.body.stuck, false);
    assert.equal(waiting.body.requestedAt, click.body.requestedAt);

    const again = await call(server, 'POST', '/teamclaude/update');
    assert.equal(again.status, 202, 'a second click while one waits is fine');
    assert.deepEqual(JSON.parse(await readFile(server.files.request, 'utf8')), { requestedAt: again.body.requestedAt });
  } finally {
    await server.cleanup();
  }
});

test('the card shows the host\'s report and the end of its log, and nothing in the log can forge a line', T, async () => {
  const server = await start();
  try {
    await installUpdater(server);
    await writeFile(server.files.status, JSON.stringify({
      state: 'running', step: 'build', mode: 'handoff', from: SHA_A, to: SHA_B,
      startedAt: new Date().toISOString(), finishedAt: null, message: 'building the image',
    }));
    await writeFile(server.files.log, 'pulling\n\u001b[2Jbuilding\nforged\r\nline\n');
    const got = await call(server, 'GET', '/teamclaude/update');
    assert.equal(got.body.phase, 'running');
    assert.equal(got.body.stuck, false);
    assert.equal(got.body.run.step, 'build');
    assert.equal(got.body.run.mode, 'handoff');
    assert.equal(got.body.run.from, SHA_A);
    assert.equal(got.body.run.to, SHA_B);
    assert.equal(got.body.run.message, 'building the image');
    assert.deepEqual(got.body.log, ['pulling', 'building', 'forged', 'line']);

    await writeFile(server.files.status, '{"state":"upd');   // half written
    const torn = await call(server, 'GET', '/teamclaude/update');
    assert.equal(torn.status, 200, 'a half-written status file does not break the route');
    assert.equal(torn.body.phase, 'idle');
    assert.equal(torn.body.run, null);
  } finally {
    await server.cleanup();
  }
});

test('a run that says running from long ago is stuck', T, async () => {
  const server = await start();
  try {
    await installUpdater(server);
    const old = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
    await writeFile(server.files.status, JSON.stringify({ state: 'running', step: 'pull', mode: null, from: null, to: null, startedAt: old, finishedAt: null, message: '' }));
    const got = await call(server, 'GET', '/teamclaude/update');
    assert.equal(got.body.phase, 'running');
    assert.equal(got.body.stuck, true);
  } finally {
    await server.cleanup();
  }
});

test('a client key can neither read nor ask for an update, and a refused click writes nothing', T, async () => {
  const server = await start();
  try {
    await installUpdater(server);
    for (const key of [LAPTOP_KEY, 'tc-agent']) {
      const read = await call(server, 'GET', '/teamclaude/update', { key });
      assert.equal(read.status, 403, `GET with ${key}`);
      assert.equal(read.body.ok, false);
      const click = await call(server, 'POST', '/teamclaude/update', { key });
      assert.equal(click.status, 403, `POST with ${key}`);
    }
    const laptopRead = await call(server, 'GET', '/teamclaude/update', { key: LAPTOP_KEY });
    assert.equal(laptopRead.body.error, 'a client key cannot update the proxy');
    const laptopClick = await call(server, 'POST', '/teamclaude/update', { key: LAPTOP_KEY });
    assert.equal(laptopClick.body.error, 'a client key cannot update the proxy');
    assert.equal(existsSync(server.files.request), false, 'no request was written for a client key');

    const status = await call(server, 'GET', '/teamclaude/status', { key: LAPTOP_KEY });
    assert.ok(status.body.caller.refused.includes('/teamclaude/update'), 'the dashboard is told to hide the button from this caller');
  } finally {
    await server.cleanup();
  }
});

test('a web page cannot start an update', T, async () => {
  const server = await start();
  try {
    await installUpdater(server);
    const page = await call(server, 'POST', '/teamclaude/update', { headers: { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' } });
    assert.equal(page.status, 403);
    assert.match(page.body.error, /cross-origin/);
    assert.equal(existsSync(server.files.request), false);
  } finally {
    await server.cleanup();
  }
});

test('the new route prefix reaches the same routes', T, async () => {
  const server = await start();
  try {
    await installUpdater(server);
    assert.equal((await call(server, 'GET', '/teamrouter/update')).body.phase, 'idle');
    assert.equal((await call(server, 'POST', '/teamrouter/update')).status, 202);
    assert.equal((await call(server, 'GET', '/teamclaude/update')).body.phase, 'requested');
  } finally {
    await server.cleanup();
  }
});

test('a request the proxy cannot write is a 500 that says to look at the log, not why', { ...T, skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const server = await start();
  try {
    await installUpdater(server);
    await chmod(server.dir, 0o500);   // the config's directory is read-only
    const click = await call(server, 'POST', '/teamclaude/update');
    assert.equal(click.status, 500);
    assert.equal(click.body.ok, false);
    assert.doesNotMatch(click.text, /EACCES|\/tmp|teamclaude-update-/, 'the reply names no path');
    assert.equal(existsSync(server.files.request), false);
  } finally {
    await chmod(server.dir, 0o700);
    await server.cleanup();
  }
});

test('the running version and revision are the same in /teamclaude/update and /teamclaude/status', T, async () => {
  const server = await start({ env: { TEAMCLAUDE_REVISION: SHA_A } });
  try {
    const status = await call(server, 'GET', '/teamclaude/status');
    const update = await call(server, 'GET', '/teamclaude/update');
    assert.equal(status.body.server.revision, SHA_A);
    assert.deepEqual(update.body.running, {
      version: status.body.server.version,
      revision: SHA_A,
      startedAt: status.body.server.startedAt,
    });
    assert.match(update.body.running.version, /^\d+\.\d+\.\d+/);
  } finally {
    await server.cleanup();
  }
});

test('a revision that is not a commit id is no revision', T, async () => {
  // The image's build default is the word "unknown".
  const server = await start({ env: { TEAMCLAUDE_REVISION: 'unknown' } });
  try {
    assert.equal((await call(server, 'GET', '/teamclaude/status')).body.server.revision, null);
    assert.equal((await call(server, 'GET', '/teamclaude/update')).body.running.revision, null);
  } finally {
    await server.cleanup();
  }
});

// The dashboard reaches a linked machine through this one. The relay forwards
// any method, and the update routes are not on its refused list.
test('the relay to a linked instance carries both the read and the click', T, async () => {
  const far = await start({ proxy: { apiKey: 'tc-far' } });
  let near = null;
  try {
    await installUpdater(far);
    near = await start({ peers: [{ name: 'far', url: `http://127.0.0.1:${far.port}`, apiKey: 'tc-far' }] });

    const read = await call(near, 'GET', '/teamclaude/peers/far/update');
    assert.equal(read.status, 200);
    assert.equal(read.body.phase, 'idle', 'this is the far machine\'s card, not the near one\'s (which has no updater)');
    assert.equal((await call(near, 'GET', '/teamclaude/update')).body.phase, 'unavailable');

    const click = await call(near, 'POST', '/teamclaude/peers/far/update');
    assert.equal(click.status, 202);
    assert.deepEqual(JSON.parse(await readFile(far.files.request, 'utf8')), { requestedAt: click.body.requestedAt });
    assert.equal(existsSync(near.files.request), false, 'the near machine was not asked');

    const refused = await call(near, 'POST', '/teamclaude/peers/far/update', { key: LAPTOP_KEY });
    assert.equal(refused.status, 403, 'a client key cannot reach a linked instance');
  } finally {
    if (near) await near.cleanup();
    await far.cleanup();
  }
});
