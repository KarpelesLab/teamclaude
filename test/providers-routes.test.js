import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { AcpAgents } from '../src/acp-agents.js';
import { ProviderSignIns } from '../src/provider-signin.js';
import { setUpstreamProxy, resetUpstreamProxy, resolveUpstreamProxy } from '../src/upstream-proxy.js';
import { spawnServer } from '../test-helpers/spawn-server.js';
import { fakeAcpCommand } from '../test-helpers/fake-acp-agent.js';

// The sign-in popup's routes, against the real server. A pasted key becomes an
// account whose requests reach a fake vendor with the right header; a coding
// agent is registered and started only by the operator, on this machine, after
// the confirmation step; and nothing a client key, another machine or another
// web page sends gets a program started.

test.beforeEach(() => { setUpstreamProxy(resolveUpstreamProxy({ upstreamProxy: false }, {})); });
test.afterEach(() => { resetUpstreamProxy(); });

const KEY = 'tc-operator-key';
const CLIENT_KEY = 'tc-client-key';
const VENDOR_KEY = 'sk-demo-vendor-key-1';
const VENDOR_KEY_2 = 'sk-demo-vendor-key-2';
const REMOTE = { 'x-forwarded-for': '203.0.113.5' };
const ACP_STEPS = ['prepare', 'confirm', 'remove', 'run', 'status', 'cancel'];

/** @param {import('node:http').Server} server @returns {Promise<number>} */
function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(/** @type {import('node:net').AddressInfo} */ (server.address()).port)));
}

/**
 * One JSON request to the control plane.
 * @param {number} port
 * @param {string} path
 * @param {{ body?: unknown, headers?: Record<string, string>, method?: string }} [opts]
 * @returns {Promise<{ status: number, json: any, text: string, cache: string|null }>}
 */
async function call(port, path, { body, headers = {}, method = body === undefined ? 'GET' : 'POST' } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON: the caller reads `text` */ }
  return { status: res.status, json, text, cache: res.headers.get('cache-control') };
}

/**
 * A server built in this process with stand-ins behind the hooks, for the
 * gates in front of them.
 * @param {(ctx: { port: number, state: { disk: Record<string, any> }, started: string[], admitted: Array<Record<string, any>> }) => Promise<void>} fn
 * @param {{ hooks?: boolean, disk?: Record<string, any> }} [opts]
 */
async function withServer(fn, { hooks = true, disk = {} } = {}) {
  const state = { disk };
  /** @type {string[]} */ const started = [];
  /** @type {Array<Record<string, any>>} */ const admitted = [];
  const acpAgents = new AcpAgents({
    config: async () => state.disk,
    update: async (updater) => { updater(state.disk); },
    // Never a real program: a start is only recorded.
    probe: async ({ command }) => { started.push(command.join(' ')); return { ok: true, failure: null, message: null, agent: null, protocolVersion: 1, authMethods: [], signedIn: true, authenticated: false, stderr: '' }; },
    find: async () => null,
    version: '0',
    log: () => {},
  });
  const providerSignIns = new ProviderSignIns({
    admit: async (entry, { pickName }) => { entry.name = pickName(new Set()); admitted.push(entry); return { added: true, idx: 0, reason: null }; },
    acp: acpAgents,
    find: async () => null,
    selfPort: () => null,
    log: () => {},
  });
  const am = new AccountManager([{ name: 'demo-a@example.com', type: 'apikey', apiKey: 'sk-demo-1' }], 0.98);
  const config = { proxy: { apiKey: KEY, clientKeys: [{ name: 'laptop', key: CLIENT_KEY }] }, upstream: 'https://api.anthropic.com' };
  const proxy = createProxyServer(am, config, hooks ? { acpAgents, providerSignIns } : {});
  const port = await listen(proxy);
  try {
    await fn({ port, state, started, admitted });
  } finally {
    await acpAgents.stopAll();
    proxy.close();
  }
}

test('a server without the sign-in hooks says so instead of failing', async () => {
  await withServer(async ({ port }) => {
    const list = await call(port, '/teamclaude/providers');
    assert.equal(list.status, 501);
    assert.equal(list.json.ok, false);
    assert.equal((await call(port, '/teamclaude/providers/backend', { body: { provider: 'deepseek', key: VENDOR_KEY } })).status, 501);
    for (const step of ACP_STEPS) {
      const res = await call(port, `/teamclaude/acp/${step}`, { body: {} });
      assert.equal(res.status, 501, step);
      assert.match(res.json.error, /coding agents are not supported/);
    }
  }, { hooks: false });
});

test('the provider list is for the operator, is not cached, and says whether agents can be started from here', async () => {
  await withServer(async ({ port }) => {
    const local = await call(port, '/teamclaude/providers');
    assert.equal(local.status, 200);
    assert.equal(local.cache, 'no-store');
    assert.equal(local.json.ok, true);
    assert.equal(local.json.acpLocal, true);
    assert.equal(local.json.customCommands, false);
    assert.deepEqual(local.json.agents, []);
    assert.deepEqual(local.json.providers.filter((/** @type {any} */ p) => p.tile).map((/** @type {any} */ p) => p.id), ['claude', 'codex', 'grok', 'opencode', 'antigravity', 'muse', 'pi']);
    assert.ok(!local.text.includes('sk-demo-1'));

    // Through a forwarder, a key is needed, and even with it agents are not startable.
    assert.equal((await call(port, '/teamclaude/providers', { headers: REMOTE })).status, 401);
    const remote = await call(port, '/teamclaude/providers', { headers: { ...REMOTE, 'x-api-key': KEY } });
    assert.equal(remote.status, 200);
    assert.equal(remote.json.acpLocal, false);

    const client = await call(port, '/teamclaude/providers', { headers: { 'x-api-key': CLIENT_KEY } });
    assert.equal(client.status, 403);
    assert.match(client.json.error, /a client key cannot sign accounts in/);
  });
});

test('a client key cannot add a key or touch a coding agent', async () => {
  await withServer(async ({ port, state, started, admitted }) => {
    const add = await call(port, '/teamclaude/providers/backend', { body: { provider: 'deepseek', key: VENDOR_KEY }, headers: { 'x-api-key': CLIENT_KEY } });
    assert.equal(add.status, 403);
    assert.match(add.json.error, /a client key cannot sign accounts in/);
    for (const step of ACP_STEPS) {
      const res = await call(port, `/teamclaude/acp/${step}`, { body: { catalogId: 'opencode' }, headers: { 'x-api-key': CLIENT_KEY } });
      assert.equal(res.status, 403, step);
      assert.match(res.json.error, /a client key cannot manage coding agents/);
    }
    assert.deepEqual(admitted, []);
    assert.deepEqual(state.disk, {});
    assert.deepEqual(started, []);
  });
});

test('another web page cannot add a key or register an agent', async () => {
  await withServer(async ({ port, state, admitted }) => {
    for (const headers of [{ Origin: 'https://evil.example' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
      const add = await call(port, '/teamclaude/providers/backend', { body: { provider: 'deepseek', key: VENDOR_KEY }, headers });
      assert.equal(add.status, 403);
      assert.match(add.json.error, /cross-origin/);
      for (const step of ACP_STEPS) {
        const res = await call(port, `/teamclaude/acp/${step}`, { body: { catalogId: 'opencode' }, headers });
        assert.equal(res.status, 403, step);
        assert.match(res.json.error, /cross-origin/);
      }
    }
    assert.deepEqual(admitted, []);
    assert.deepEqual(state.disk, {});
  });
});

test('a caller on another machine cannot register or start an agent, even with the proxy key', async () => {
  await withServer(async ({ port, state, started }) => {
    const local = await call(port, '/teamclaude/acp/prepare', { body: { catalogId: 'opencode' } });
    assert.equal(local.status, 200);
    assert.equal((await call(port, '/teamclaude/acp/confirm', { body: { token: local.json.token } })).status, 200);
    const id = state.disk.acpAgents[0].id;

    for (const forwarded of [REMOTE, { 'x-real-ip': '203.0.113.5' }, { forwarded: 'for=203.0.113.5' }]) {
      const headers = { ...forwarded, 'x-api-key': KEY };
      for (const [step, body] of /** @type {Array<[string, any]>} */ ([['prepare', { catalogId: 'gemini' }], ['confirm', { token: 'x' }], ['remove', { id }], ['run', { id }], ['status', { run: 'x' }], ['cancel', { run: 'x' }]])) {
        const res = await call(port, `/teamclaude/acp/${step}`, { body, headers });
        assert.equal(res.status, 403, step);
        assert.match(res.json.error, /only be added or started from a browser on the machine the proxy runs on/);
      }
    }
    assert.equal(state.disk.acpAgents.length, 1, 'the agent is still registered');
    assert.deepEqual(started, [], 'and nothing was started');

    // The same key from another machine may still add a backend key: that
    // starts no program.
    const add = await call(port, '/teamclaude/providers/backend', { body: { provider: 'deepseek', key: VENDOR_KEY }, headers: { ...REMOTE, 'x-api-key': KEY } });
    assert.equal(add.status, 200);
  });
});

test('a typed command is refused over HTTP until it is allowed on the machine, and there is no route that allows it', async () => {
  await withServer(async ({ port, state, started }) => {
    const typed = await call(port, '/teamclaude/acp/prepare', { body: { command: ['/bin/echo', 'hi'], name: 'Echo' } });
    assert.equal(typed.status, 403);
    assert.match(typed.json.error, /^Custom commands are turned off\. To allow them, run "teamclaude acp custom on"/);
    // Settings sent along with a built-in agent are dropped, not saved: the
    // built-in list decides what a built-in agent runs with.
    const env = await call(port, '/teamclaude/acp/prepare', { body: { catalogId: 'opencode', command: ['/bin/echo', 'hi'], env: { DEMO: '1' } } });
    assert.equal(env.status, 200);
    assert.equal(env.json.custom, false);
    assert.deepEqual(env.json.command, ['opencode', 'acp']);
    assert.deepEqual(env.json.envNames, []);
    assert.ok(!env.text.includes('DEMO'));

    // Asking for the switch in a request does nothing.
    const sneaky = await call(port, '/teamclaude/acp/prepare', { body: { command: ['/bin/echo', 'hi'], name: 'Echo', acpCustomCommands: true, custom: true } });
    assert.equal(sneaky.status, 403);
    for (const path of ['/teamclaude/acp/custom', '/teamclaude/acp/custom/on', '/teamclaude/acp']) {
      const res = await call(port, path, { body: { on: true } });
      assert.ok(res.status === 404 || res.status === 405, `${path} is not a route (${res.status})`);
    }
    assert.deepEqual(state.disk, {});
    assert.deepEqual(started, []);
  });
});

test('a command with shell characters is refused, and so is a body that is not JSON', async () => {
  await withServer(async ({ port, state, started }) => {
    for (const commandLine of ['echo hi; rm -rf ~', 'agent | tee log', 'agent $(whoami)', 'agent `id`', 'agent > out', 'agent && other']) {
      const res = await call(port, '/teamclaude/acp/prepare', { body: { commandLine, name: 'Bad' } });
      assert.equal(res.status, 400, commandLine);
      assert.equal(res.json.ok, false);
    }
    const res = await fetch(`http://127.0.0.1:${port}/teamclaude/acp/prepare`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{not json' });
    assert.equal(res.status, 400);
    await res.arrayBuffer();
    assert.deepEqual(state.disk, { acpCustomCommands: true });
    assert.deepEqual(started, []);
  }, { disk: { acpCustomCommands: true } });
});

test('an agent from the built-in list is registered in two steps and a token works once', async () => {
  await withServer(async ({ port, state, started }) => {
    // Step one saves nothing.
    const held = await call(port, '/teamclaude/acp/prepare', { body: { catalogId: 'muse' } });
    assert.equal(held.status, 200);
    assert.equal(held.cache, 'no-store');
    assert.deepEqual(held.json.command, ['muse', 'acp']);
    assert.equal(held.json.commandText, 'muse acp');
    assert.equal(held.json.custom, false);
    assert.deepEqual(state.disk, {});

    const wrong = await call(port, '/teamclaude/acp/confirm', { body: { token: 'not-the-token' } });
    assert.equal(wrong.status, 400);
    assert.match(wrong.json.error, /expired or was already used/);
    assert.deepEqual(state.disk, {});

    const saved = await call(port, '/teamclaude/acp/confirm', { body: { token: held.json.token } });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.agent.name, 'Muse Code');
    assert.equal(state.disk.acpAgents.length, 1);
    assert.equal((await call(port, '/teamclaude/acp/confirm', { body: { token: held.json.token } })).status, 400);
    assert.equal(state.disk.acpAgents.length, 1);
    assert.deepEqual(started, [], 'registering starts nothing');

    const listed = await call(port, '/teamclaude/providers');
    assert.equal(listed.json.agents.length, 1);
    assert.equal(listed.json.agents[0].id, saved.json.agent.id);

    const run = await call(port, '/teamclaude/acp/run', { body: { id: saved.json.agent.id } });
    assert.equal(run.status, 200);
    assert.deepEqual(started, ['muse acp']);
    assert.equal((await call(port, '/teamclaude/acp/run', { body: { id: 'no-such-agent' } })).status, 404);
    assert.equal((await call(port, '/teamclaude/acp/run', { body: { id: saved.json.agent.id, action: 'delete-everything' } })).status, 400);
    assert.equal((await call(port, '/teamclaude/acp/status', { body: { run: 'no-such-run' } })).status, 404);

    const removed = await call(port, '/teamclaude/acp/remove', { body: { id: saved.json.agent.id } });
    assert.equal(removed.status, 200);
    assert.equal(state.disk.acpAgents, undefined);
  });
});

test('a bad key or address is refused with its reason and nothing is saved', async () => {
  await withServer(async ({ port, admitted }) => {
    /** @type {Array<[any, number, RegExp]>} */
    const cases = [
      [{ provider: 'no-such', key: VENDOR_KEY }, 400, /unknown provider/],
      [{ provider: 'groq', key: VENDOR_KEY }, 400, /does not translate formats/],
      [{ provider: 'deepseek' }, 400, /paste the API key/],
      [{ provider: 'deepseek', key: 'two words' }, 400, /no spaces/],
      [{ provider: 'custom', upstream: 'http://vendor.example.com', key: VENDOR_KEY }, 400, /must start with https/],
      [{ provider: 'custom', upstream: 'https://user:pw@vendor.example.com', key: VENDOR_KEY }, 400, /user name or password/],
    ];
    for (const [body, status, why] of cases) {
      const res = await call(port, '/teamclaude/providers/backend', { body });
      assert.equal(res.status, status, JSON.stringify(body));
      assert.match(res.json.error, why);
      assert.ok(!res.text.includes(VENDOR_KEY));
    }
    assert.deepEqual(admitted, []);
  });
});

test('end to end: pasted keys reach a fake vendor with the right header, and a fake agent is registered, checked and signed in', { timeout: 120_000 }, async () => {
  /** @type {Array<{ authorization: string|undefined, key: string|undefined, url: string|undefined }>} */
  const served = [];
  const vendor = http.createServer((req, res) => {
    served.push({ authorization: req.headers.authorization, key: /** @type {string|undefined} */ (req.headers['x-api-key']), url: req.url });
    req.resume();
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
  });
  const vendorPort = await listen(vendor);
  const server = await spawnServer({
    config: () => ({
      proxy: { apiKey: KEY },
      upstreamProxy: false,
      autoUpdate: false,
      acpCustomCommands: true,
      accounts: [{ name: 'demo-a@example.com', type: 'apikey', apiKey: 'sk-demo-1', upstream: `http://127.0.0.1:${vendorPort}/first` }],
    }),
  });
  const { port, configPath } = server;
  const disk = async () => JSON.parse(await readFile(configPath, 'utf8'));
  /** @param {string} account @param {string} session */
  const ask = async (account, session) => {
    assert.equal((await call(port, '/teamclaude/switch', { body: { account } })).status, 200);
    const res = await call(port, '/v1/messages', {
      body: { model: 'claude-opus-5', messages: [{ role: 'user', content: `hello ${account}` }] },
      headers: { 'x-api-key': KEY, 'x-claude-code-session-id': session },
    });
    assert.equal(res.status, 200);
    return served.at(-1);
  };
  try {
    // ── A pasted key, two ways of sending it ──
    const bearer = await call(port, '/teamclaude/providers/backend', { body: { provider: 'custom', upstream: `http://127.0.0.1:${vendorPort}/bearer/`, key: VENDOR_KEY, name: 'fake-bearer' } });
    assert.equal(bearer.status, 200);
    assert.deepEqual(bearer.json, { ok: true, added: true, account: { name: 'fake-bearer', provider: 'custom', upstream: `http://127.0.0.1:${vendorPort}/bearer`, auth: 'bearer' } });
    const xKey = await call(port, '/teamclaude/providers/backend', { body: { provider: 'custom', upstream: `http://127.0.0.1:${vendorPort}/xkey`, key: VENDOR_KEY_2, auth: 'x-api-key', name: 'fake-xkey' } });
    assert.equal(xKey.status, 200);
    const taken = await call(port, '/teamclaude/providers/backend', { body: { provider: 'custom', upstream: `http://127.0.0.1:${vendorPort}/again`, key: VENDOR_KEY, name: 'fake-bearer' } });
    assert.equal(taken.status, 409);
    assert.match(taken.json.error, /named "fake-bearer" is in the pool already/);
    const own = await call(port, '/teamclaude/providers/backend', { body: { provider: 'custom', upstream: `http://127.0.0.1:${port}`, key: VENDOR_KEY } });
    assert.equal(own.status, 400);
    assert.match(own.json.error, /this proxy's own address/);

    const saved = (await disk()).accounts;
    assert.deepEqual(saved.map((/** @type {any} */ a) => a.name), ['demo-a@example.com', 'fake-bearer', 'fake-xkey']);
    assert.equal(saved[1].type, 'oauth');
    assert.equal(saved[1].accessToken, VENDOR_KEY);
    assert.equal(saved[2].type, 'apikey');
    assert.equal(saved[2].apiKey, VENDOR_KEY_2);

    // Live, with no restart: the new accounts are in the status and serve.
    const status = await call(port, '/teamclaude/status');
    assert.deepEqual(status.json.accounts.map((/** @type {any} */ a) => a.name), ['demo-a@example.com', 'fake-bearer', 'fake-xkey']);
    assert.ok(!status.text.includes(VENDOR_KEY) && !status.text.includes(VENDOR_KEY_2));

    assert.deepEqual(await ask('fake-bearer', '11111111-1111-4111-8111-111111111111'), { authorization: `Bearer ${VENDOR_KEY}`, key: undefined, url: '/bearer/v1/messages' });
    assert.deepEqual(await ask('fake-xkey', '22222222-2222-4222-8222-222222222222'), { authorization: undefined, key: VENDOR_KEY_2, url: '/xkey/v1/messages' });

    // ── A coding agent: the fake one, as a typed command ──
    const command = fakeAcpCommand('needs-login');
    const held = await call(port, '/teamclaude/acp/prepare', { body: { command, name: 'Fake agent', env: { DEMO_AGENT_SETTING: 'demo-secret-value' } } });
    assert.equal(held.status, 200);
    assert.deepEqual(held.json.command, command, 'the reply carries the exact argument list to show');
    assert.equal(held.json.custom, true);
    assert.deepEqual(held.json.envNames, ['DEMO_AGENT_SETTING']);
    assert.ok(!held.text.includes('demo-secret-value'), 'a typed setting is shown by name only');
    assert.equal((await disk()).acpAgents, undefined, 'nothing is saved before the confirmation');

    const confirmed = await call(port, '/teamclaude/acp/confirm', { body: { token: held.json.token } });
    assert.equal(confirmed.status, 200);
    const id = confirmed.json.agent.id;
    assert.deepEqual((await disk()).acpAgents.map((/** @type {any} */ a) => [a.name, a.command]), [['Fake agent', command]]);

    /** @param {any} body */
    const runToEnd = async (body) => {
      const started = await call(port, '/teamclaude/acp/run', { body });
      assert.equal(started.status, 200);
      for (;;) {
        const state = await call(port, '/teamclaude/acp/status', { body: { run: started.json.run } });
        assert.equal(state.status, 200);
        if (state.json.state === 'done') return state.json.result;
      }
    };
    const check = await runToEnd({ id });
    assert.equal(check.ok, true);
    assert.equal(check.signedIn, false);
    assert.deepEqual(check.authMethods.map((/** @type {any} */ m) => m.id), ['login']);

    const signIn = await runToEnd({ id, action: 'signin', methodId: 'login' });
    assert.equal(signIn.ok, true);
    assert.equal(signIn.authenticated, true);
    assert.equal(signIn.signedIn, true);

    const listed = await call(port, '/teamclaude/providers');
    assert.equal(listed.json.customCommands, true);
    assert.equal(listed.json.agents[0].last.signedIn, true);
    assert.ok(!listed.text.includes('demo-secret-value'));

    // ── On record, and without a secret ──
    const events = await call(port, '/teamclaude/logs');
    const lines = events.text;
    assert.match(lines, /account \\?"fake-bearer\\?" added with an API key/);
    assert.match(lines, /Coding agent \\?"Fake agent\\?" registered: /);
    assert.match(lines, /Coding agent \\?"Fake agent\\?" started \(sign-in\): /);

    assert.equal((await call(port, '/teamclaude/acp/remove', { body: { id } })).status, 200);
    assert.equal((await disk()).acpAgents, undefined);
    for (const text of [events.text, server.output()]) {
      for (const secret of [VENDOR_KEY, VENDOR_KEY_2, 'demo-secret-value']) assert.ok(!text.includes(secret), 'no key or setting value in the log or the output');
    }
  } finally {
    await server.stop();
    vendor.close();
  }
});

test('a client key reading the event log never sees a credential that sits among an agent\'s arguments', async () => {
  const VALUE = 'plain demo value';
  // Registration refuses such a command, so the only way in is a hand edit of
  // the config file, which is what this is.
  const edited = { id: 'dddddddddddddddd', name: 'Edited agent', command: [...fakeAcpCommand('echoes-args'), '--api-key', VALUE, '--acp'] };
  const server = await spawnServer({
    config: () => ({
      proxy: { apiKey: KEY, clientKeys: [{ name: 'demo-client', key: CLIENT_KEY }] },
      upstreamProxy: false,
      autoUpdate: false,
      acpCustomCommands: true,
      acpAgents: [edited],
      accounts: [{ name: 'demo-a@example.com', type: 'apikey', apiKey: 'sk-demo-1' }],
    }),
  });
  const { port } = server;
  try {
    const refusedAdd = await call(port, '/teamclaude/acp/prepare', { body: { command: ['agent', '--api-key', VALUE] } });
    assert.equal(refusedAdd.status, 400);
    assert.match(refusedAdd.json.error, /looks like a password, key or token/);
    assert.ok(!refusedAdd.text.includes(VALUE));

    const started = await call(port, '/teamclaude/acp/run', { body: { id: edited.id } });
    assert.equal(started.status, 200, started.text);
    let result;
    for (;;) {
      const state = await call(port, '/teamclaude/acp/status', { body: { run: started.json.run } });
      assert.equal(state.status, 200);
      if (state.json.state === 'done') { result = state; break; }
    }
    assert.equal(result.json.result.ok, true, result.text);
    assert.match(result.json.result.stderr, /arguments --api-key \[hidden\] --acp/, 'the agent really was given the argument');

    const listed = await call(port, '/teamclaude/providers');
    assert.deepEqual(listed.json.agents[0].command.slice(-3), ['--api-key', '[hidden]', '--acp']);

    // The log is the one page a client key may read.
    const events = await call(port, '/teamclaude/logs', { headers: { 'x-api-key': CLIENT_KEY, ...REMOTE } });
    assert.equal(events.status, 200, events.text);
    assert.match(events.text, /Coding agent \\?"Edited agent\\?" started \(check\): .* --api-key \[hidden\] --acp/);
    for (const text of [events.text, listed.text, result.text, started.text, server.output()]) {
      assert.ok(!text.includes(VALUE), 'the argument value is nowhere a reader can see it');
    }
  } finally {
    await server.stop();
  }
});
