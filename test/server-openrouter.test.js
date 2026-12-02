import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';

// /teamclaude/openrouter is the OpenRouter page's data, and
// /teamclaude/openrouter-key saves the management key it is read with. Every
// test points the config at a throwaway file and injects the fetch, so neither
// the real config nor openrouter.ai is reached.

const listen = (s) => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const ACCTS = [{ name: 'alice@example.com', type: 'apikey', apiKey: 'k1' }];
const PROXY = { apiKey: 'tc-local', clientKeys: [{ name: 'laptop', key: 'tc-client' }] };
const KEY = 'sk-or-v1-test-key-123';
const OPERATOR = { 'x-api-key': 'tc-local' };
const CLIENT = { 'x-api-key': 'tc-client' };

async function withServer(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-openrouter-'));
  const path = join(dir, 'config.json');
  await writeFile(path, JSON.stringify({ proxy: { port: 3, ...PROXY }, accounts: ACCTS }));
  const saved = { tc: process.env.TEAMCLAUDE_CONFIG, tr: process.env.TEAMROUTER_CONFIG };
  process.env.TEAMCLAUDE_CONFIG = path;
  process.env.TEAMROUTER_CONFIG = path;
  const config = { proxy: JSON.parse(JSON.stringify(PROXY)), upstream: 'https://api.anthropic.com' };
  const fetched = [];
  const hooks = {
    reload: async () => {
      const disk = JSON.parse(await readFile(path, 'utf-8'));
      if (disk.openRouter === undefined) delete config.openRouter;
      else config.openRouter = disk.openRouter;
      return {};
    },
    openRouterFetch: async (url, opts) => {
      fetched.push({ url, auth: opts.headers.Authorization });
      const body = url.endsWith('/credits') ? { data: { total_credits: 10, total_usage: 4 } } : { data: [] };
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => body };
    },
  };
  const logs = [];
  const log = console.log;
  console.log = (...a) => { logs.push(a.join(' ')); };
  const server = createProxyServer(new AccountManager(ACCTS, 0.98), config, hooks);
  const port = await listen(server);
  try {
    await fn({ port, path, fetched, logs });
  } finally {
    console.log = log;
    server.closeAllConnections?.();
    server.close();
    for (const [name, value] of [['TEAMCLAUDE_CONFIG', saved.tc], ['TEAMROUTER_CONFIG', saved.tr]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

const get = (port, headers = OPERATOR) => fetch(`http://127.0.0.1:${port}/teamclaude/openrouter`, { headers });
const post = (port, body, headers = OPERATOR) => fetch(`http://127.0.0.1:${port}/teamclaude/openrouter-key`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body),
});

test('with no key the operator reads configured:false and nothing is fetched', async () => {
  await withServer(async ({ port, fetched }) => {
    const res = await get(port);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { configured: false });
    assert.equal(fetched.length, 0);
  });
});

test('a client key may neither read the account nor change its key', async () => {
  await withServer(async ({ port, path, fetched }) => {
    const read = await get(port, CLIENT);
    assert.equal(read.status, 403);
    assert.deepEqual(await read.json(), { ok: false, error: 'a client key cannot read the OpenRouter account' });
    const write = await post(port, { key: KEY }, CLIENT);
    assert.equal(write.status, 403);
    assert.equal((await write.json()).error, 'a client key cannot change settings');
    assert.equal(JSON.parse(await readFile(path, 'utf-8')).openRouter, undefined);
    assert.equal(fetched.length, 0);
  });
});

test('a key is validated before it is saved', async () => {
  await withServer(async ({ port, path }) => {
    for (const body of [{ key: 'has space' }, { key: 7 }, {}, { key: 'x'.repeat(300) }]) {
      const res = await post(port, body);
      assert.equal(res.status, 400);
      assert.equal((await res.json()).ok, false);
    }
    assert.equal(JSON.parse(await readFile(path, 'utf-8')).openRouter, undefined);
  });
});

test('a saved key applies at once, reaches only OpenRouter, and is never echoed or logged', async () => {
  await withServer(async ({ port, path, fetched, logs }) => {
    const saved = await post(port, { key: ` ${KEY} ` });
    assert.equal(saved.status, 200);
    const savedText = await saved.text();
    assert.deepEqual(JSON.parse(savedText), { ok: true, configured: true });
    assert.equal(JSON.parse(await readFile(path, 'utf-8')).openRouter.managementKey, KEY);

    const stats = await (await get(port)).json();
    assert.equal(stats.configured, true);
    assert.deepEqual(stats.credits, { purchased: 10, used: 4, remaining: 6 });
    assert.equal(stats.activity.days.length, 30);
    assert.ok(fetched.length > 0 && fetched.every((f) => f.auth === `Bearer ${KEY}` && f.url.startsWith('https://openrouter.ai/')));

    const status = await (await fetch(`http://127.0.0.1:${port}/teamclaude/status`, { headers: OPERATOR })).text();
    assert.ok(!status.includes(KEY), 'the status does not carry the key');
    assert.ok(!savedText.includes(KEY));
    assert.ok(logs.some((l) => l.includes('OpenRouter key saved (dashboard)')));
    assert.ok(!logs.some((l) => l.includes(KEY)));

    const removed = await post(port, { key: '' });
    assert.deepEqual(await removed.json(), { ok: true, configured: false });
    assert.equal(JSON.parse(await readFile(path, 'utf-8')).openRouter, undefined);
    assert.deepEqual(await (await get(port)).json(), { configured: false });
    assert.ok(logs.some((l) => l.includes('OpenRouter key removed (dashboard)')));
  });
});
