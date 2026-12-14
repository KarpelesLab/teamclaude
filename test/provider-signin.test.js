import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ProviderSignIns, ProviderSignInError, MAX_BACKEND_KEY_LENGTH, LOCAL_PLACEHOLDER_KEY, BACKEND_PRIORITY,
  checkBackendKey, checkBackendUpstream, backendAccountEntry, backendNamePicker, backendNameKeeper,
} from '../src/provider-signin.js';
import { PROVIDER_CATALOG, CUSTOM_BACKEND_ID } from '../src/provider-catalog.js';
import { admitUnderCap, accountLimitGroup } from '../src/account-limit.js';
import { applyAuthHeaders, upstreamFor } from '../src/provider.js';
import { AccountManager } from '../src/account-manager.js';

// Adding an account with a pasted API key. The key goes into the same config
// entry a hand-written backend account has, through the same cap every other
// way of adding an account goes through, and it is never sent back.

const KEY = 'sk-demo-backend-key-1';

const refusal = (/** @type {number} */ status, /** @type {RegExp} */ why) => (/** @type {unknown} */ err) => {
  assert.ok(err instanceof ProviderSignInError, `expected a ProviderSignInError, got ${err}`);
  assert.equal(err.status, status);
  assert.match(err.message, why);
  return true;
};

/**
 * The key sign-in over the real cap check, an in-memory config file and a
 * stand-in for the running pool.
 * @param {{ accounts?: Array<Record<string, any>>, selfPort?: number|null, acp?: any, found?: (program: string) => string|null }} [opts]
 */
function harness({ accounts = [], selfPort = null, acp = null, found = () => null } = {}) {
  const config = { accounts: accounts.map((a) => ({ ...a })) };
  const disk = { accounts: accounts.map((a) => ({ ...a })) };
  const pool = {
    accounts: /** @type {Array<Record<string, any>>} */ ([...config.accounts]),
    /** @param {Record<string, any>} entry */
    addAccount(entry) { this.accounts.push(entry); return this.accounts.length - 1; },
  };
  /** @type {Array<{ type: string, message: string }>} */
  const events = [];
  const signIns = new ProviderSignIns({
    admit: (entry, { pickName }) => admitUnderCap({ entry, config, accountManager: pool, update: async (fn) => { fn(disk); }, pickName }),
    acp,
    find: async (program) => found(program),
    selfPort: () => selfPort,
    log: (event) => events.push(event),
  });
  return { signIns, config, disk, pool, events };
}

test('a key is trimmed and otherwise kept exactly', () => {
  assert.equal(checkBackendKey(`  ${KEY}\n`), KEY);
  assert.equal(checkBackendKey('x'.repeat(MAX_BACKEND_KEY_LENGTH)).length, 512);
  assert.equal(checkBackendKey('!~+/=_-.:'), '!~+/=_-.:');
});

test('something that is not a key is refused, and the refusal does not quote it', () => {
  for (const bad of ['', '   ', undefined, null, 7, {}, ['k']]) assert.throws(() => checkBackendKey(bad), refusal(400, /paste the API key/));
  assert.throws(() => checkBackendKey('x'.repeat(MAX_BACKEND_KEY_LENGTH + 1)), refusal(400, /too long to be an API key \(over 512/));
  for (const bad of ['sk-demo one', 'sk-demo\nX-Injected: 1', 'sk-demo\u0000', 'sk-démö', 'Bearer\tsk-demo']) {
    assert.throws(() => checkBackendKey(bad), (err) => {
      refusal(400, /no spaces or special characters/)(err);
      assert.ok(!/** @type {Error} */ (err).message.includes('sk-d'));
      return true;
    });
  }
});

test('a server on this machine may go without a key', () => {
  assert.equal(checkBackendKey('', { optional: true }), LOCAL_PLACEHOLDER_KEY);
  assert.equal(checkBackendKey(undefined, { optional: true }), 'local');
  assert.equal(checkBackendKey(KEY, { optional: true }), KEY);
  assert.throws(() => checkBackendKey('two words', { optional: true }), refusal(400, /no spaces/));
});

test('a backend address is https, or http on this machine only, and is tidied', () => {
  assert.equal(checkBackendUpstream(' https://api.example.com/anthropic/ '), 'https://api.example.com/anthropic');
  assert.equal(checkBackendUpstream('https://API.Example.com'), 'https://api.example.com');
  assert.equal(checkBackendUpstream('https://api.example.com:8443/v1//'), 'https://api.example.com:8443/v1');
  assert.equal(checkBackendUpstream('http://localhost:11434'), 'http://localhost:11434');
  assert.equal(checkBackendUpstream('http://127.0.0.1:1234/'), 'http://127.0.0.1:1234');
  assert.equal(checkBackendUpstream('http://[::1]:1234'), 'http://[::1]:1234');
});

test('an address that could leak the key or loop back into the proxy is refused', () => {
  for (const bad of ['', '  ', undefined, 7]) assert.throws(() => checkBackendUpstream(bad), refusal(400, /enter the address/));
  assert.throws(() => checkBackendUpstream('api.example.com'), refusal(400, /not a web address/));
  assert.throws(() => checkBackendUpstream('http://api.example.com'), refusal(400, /must start with https/));
  assert.throws(() => checkBackendUpstream('http://192.168.1.10:8080'), refusal(400, /must start with https/));
  assert.throws(() => checkBackendUpstream('http://127.0.0.2:8080'), refusal(400, /must start with https/));
  assert.throws(() => checkBackendUpstream('http://localhost.example.com'), refusal(400, /must start with https/));
  assert.throws(() => checkBackendUpstream('file:///etc/passwd'), refusal(400, /must start with https/));
  assert.throws(() => checkBackendUpstream('ftp://localhost/x'), refusal(400, /must start with https/));
  assert.throws(() => checkBackendUpstream('https://user:pw@api.example.com'), refusal(400, /user name or password/));
  assert.throws(() => checkBackendUpstream('https://api.example.com/?key=1'), refusal(400, /"\?" or "#"/));
  assert.throws(() => checkBackendUpstream('https://api.example.com/#x'), refusal(400, /"\?" or "#"/));
  assert.throws(() => checkBackendUpstream(`https://api.example.com/${'a'.repeat(300)}`), refusal(400, /too long/));
  for (const own of ['http://127.0.0.1:3456', 'http://localhost:3456/v1', 'http://[::1]:3456']) {
    assert.throws(() => checkBackendUpstream(own, { selfPort: 3456 }), refusal(400, /this proxy's own address/));
  }
  assert.equal(checkBackendUpstream('http://127.0.0.1:3457', { selfPort: 3456 }), 'http://127.0.0.1:3457');
  assert.equal(checkBackendUpstream('https://api.example.com:3456', { selfPort: 3456 }), 'https://api.example.com:3456');
});

test('the saved entry is the shape the request path already sends correctly', () => {
  const bearer = backendAccountEntry({ name: 'deepseek', key: KEY, upstream: 'https://api.deepseek.com/anthropic', auth: 'bearer' });
  assert.deepEqual(bearer, { name: 'deepseek', type: 'oauth', accessToken: KEY, upstream: 'https://api.deepseek.com/anthropic', priority: BACKEND_PRIORITY });
  const xApiKey = backendAccountEntry({ name: 'kimi-code', key: KEY, upstream: 'https://api.kimi.com/coding', auth: 'x-api-key' });
  assert.deepEqual(xApiKey, { name: 'kimi-code', type: 'apikey', apiKey: KEY, upstream: 'https://api.kimi.com/coding', priority: 100 });

  // The headers the proxy builds once the pool has taken each entry in: this
  // is what the vendor receives.
  const pool = new AccountManager([], 0.98);
  /** @type {Record<string, string>} */
  const asBearer = {};
  applyAuthHeaders(asBearer, pool.accounts[pool.addAccount(bearer)]);
  assert.equal(asBearer.authorization, `Bearer ${KEY}`);
  assert.ok(!('x-api-key' in asBearer));
  /** @type {Record<string, string>} */
  const asKey = {};
  applyAuthHeaders(asKey, pool.accounts[pool.addAccount(xApiKey)]);
  assert.equal(asKey['x-api-key'], KEY);
  assert.ok(!('authorization' in asKey));
  assert.equal(upstreamFor(pool.accounts[0], 'https://api.anthropic.com'), 'https://api.deepseek.com/anthropic');
});

test('a new account is named after its provider, with a number when that is taken', () => {
  const pick = backendNamePicker('deepseek');
  assert.equal(pick(new Set()), 'deepseek');
  assert.equal(pick(new Set(['deepseek'])), 'deepseek-2');
  assert.equal(pick(new Set(['deepseek', 'deepseek-2', 'deepseek-4'])), 'deepseek-3');
  const keep = backendNameKeeper('work');
  assert.equal(keep(new Set(['home'])), 'work');
  assert.throws(() => keep(new Set(['work'])), refusal(409, /named "work" is in the pool already/));
});

test('the catalog lists every provider with what can be done for it, and no secret', async () => {
  const { signIns } = harness({ accounts: [{ name: 'demo-a@example.com', type: 'apikey', apiKey: 'sk-demo-1' }], found: (p) => (p === 'claude-agent-acp' ? '/usr/bin/claude-agent-acp' : null) });
  const view = await signIns.catalog();
  assert.equal(view.customBackendId, CUSTOM_BACKEND_ID);
  assert.deepEqual(view.agents, []);
  assert.equal(view.customCommands, false);
  assert.deepEqual(view.providers.map((p) => p.id), PROVIDER_CATALOG.map((e) => e.id));
  assert.ok(!JSON.stringify(view).includes('sk-demo-1'), 'the catalog says nothing about the accounts in the pool');

  const by = Object.fromEntries(view.providers.map((p) => [p.id, p]));
  assert.deepEqual(by.claude.kinds, ['signin', 'acp']);
  assert.equal(by.claude.tile, true);
  assert.equal(by.claude.signin, 'claude');
  assert.equal(by.claude.acp?.installed, true, 'its program is on this (pretend) machine');
  assert.equal(by.claude.acp?.commandText, 'claude-agent-acp');
  assert.match(String(by.claude.acp?.install), /^npm install -g @agentclientprotocol\/claude-agent-acp@\d+\.\d+\.\d+$/);
  assert.equal(by.gemini.acp?.installed, false);
  assert.equal(by.gemini.acp?.install, 'npm install -g @google/gemini-cli@0.73.0', 'a missing program comes with how to get it');
  assert.equal(by.opencode.acp?.installed, false);
  assert.equal(by.opencode.acp?.install, null);
  assert.equal(by.opencode.acp?.commandText, 'opencode acp');
  assert.equal(by.opencode.acp?.login, 'opencode auth login');
  assert.deepEqual(by.muse.acp?.env, { MUSE_EXPERIMENTAL_ACP: 'on' });
  assert.deepEqual(by.deepseek.kinds, ['backend']);
  assert.equal(by.deepseek.backend?.auth, 'bearer');
  assert.equal(by.deepseek.backend?.keyOptional, false);
  assert.equal(by['kimi-code'].backend?.auth, 'x-api-key');
  assert.equal(by.ollama.backend?.keyOptional, true);
  assert.equal(by.deepseek.acp, null);
  assert.deepEqual(by.groq.kinds, []);
  assert.match(String(by.groq.unsupported), /does not translate formats/);
  assert.equal(by.deepseek.unsupported, null);
});

test('the catalog shows the spelling of a command that this machine has', async () => {
  const { signIns } = harness({ found: (p) => (p === 'antigravity' ? '/opt/antigravity' : null) });
  const antigravity = (await signIns.catalog()).providers.find((p) => p.id === 'antigravity');
  assert.equal(antigravity?.acp?.command[0], 'antigravity');
  assert.equal(antigravity?.acp?.installed, true);
});

test('the catalog carries the registered agents and the typed-command switch', async () => {
  const agent = { id: 'aaaaaaaaaaaaaaaa', name: 'Gemini CLI' };
  const { signIns } = harness({ acp: { view: async () => [agent], customAllowed: async () => true } });
  const view = await signIns.catalog();
  assert.deepEqual(view.agents, [agent]);
  assert.equal(view.customCommands, true);
});

test('a key for a bearer vendor is saved, joins the running pool, and is not in the reply or the log', async () => {
  const { signIns, config, disk, pool, events } = harness();
  const reply = await signIns.addBackend({ provider: 'deepseek', key: ` ${KEY} ` });
  assert.deepEqual(reply, { added: true, account: { name: 'deepseek', provider: 'deepseek', upstream: 'https://api.deepseek.com/anthropic', auth: 'bearer' } });
  assert.ok(!JSON.stringify(reply).includes(KEY));
  assert.deepEqual(events, [{ type: 'backend_added', message: 'DeepSeek account "deepseek" added with an API key' }]);
  assert.ok(!JSON.stringify(events).includes(KEY));

  assert.equal(disk.accounts.length, 1);
  const saved = disk.accounts[0];
  assert.match(saved.id, /\S/);
  assert.deepEqual({ ...saved, id: undefined }, { name: 'deepseek', type: 'oauth', accessToken: KEY, upstream: 'https://api.deepseek.com/anthropic', priority: 100, id: undefined });
  assert.equal(pool.accounts.at(-1), config.accounts.at(-1));
  assert.equal(pool.accounts.at(-1)?.accessToken, KEY);
});

test('a key for an x-api-key vendor is saved as an API-key account, counted by its own host', async () => {
  const { signIns, disk } = harness();
  const reply = await signIns.addBackend({ provider: 'kimi-code', key: KEY });
  assert.equal(reply.account.auth, 'x-api-key');
  const saved = disk.accounts[0];
  assert.equal(saved.type, 'apikey');
  assert.equal(saved.apiKey, KEY);
  assert.ok(!('accessToken' in saved));
  assert.match(accountLimitGroup(saved).key, /^backend:/);
});

test('a second key for one vendor gets a numbered name; a chosen name is kept', async () => {
  const { signIns, disk } = harness();
  assert.equal((await signIns.addBackend({ provider: 'deepseek', key: KEY })).account.name, 'deepseek');
  assert.equal((await signIns.addBackend({ provider: 'deepseek', key: 'sk-demo-backend-key-2' })).account.name, 'deepseek-2');
  assert.equal((await signIns.addBackend({ provider: 'deepseek', key: 'sk-demo-backend-key-3', name: '  Work DeepSeek ' })).account.name, 'Work DeepSeek');
  assert.equal((await signIns.addBackend({ provider: 'deepseek', key: 'sk-demo-backend-key-4', name: '' })).account.name, 'deepseek-3');
  assert.deepEqual(disk.accounts.map((a) => a.name), ['deepseek', 'deepseek-2', 'Work DeepSeek', 'deepseek-3']);
});

test('a chosen name any account already holds is refused and nothing is saved', async () => {
  const held = [
    { name: 'demo-a@example.com', type: 'apikey', apiKey: 'sk-demo-1' },
    { name: 'my-codex', type: 'oauth', provider: 'codex', accessToken: 'demo-token', accountId: 'demo-account' },
  ];
  const { signIns, disk, pool, events } = harness({ accounts: held });
  // Same kind of account, and a different provider's: both names are taken.
  for (const name of ['demo-a@example.com', 'my-codex']) {
    await assert.rejects(signIns.addBackend({ provider: 'kimi-code', key: KEY, name }), refusal(409, /is in the pool already\. Choose another name/));
  }
  assert.equal(disk.accounts.length, 2);
  assert.equal(pool.accounts.length, 2);
  assert.deepEqual(events, []);
});

test('a name that is not one plain line is refused', async () => {
  const { signIns, disk } = harness();
  for (const name of ['two\nlines', 'x'.repeat(65), 7, {}, 'tab\there', '\u001b[31mred']) {
    await assert.rejects(signIns.addBackend({ provider: 'deepseek', key: KEY, name }), refusal(400, /one line of plain text, up to 64/));
  }
  assert.equal(disk.accounts.length, 0);
});

test('the twenty-account cap applies, with its own words', async () => {
  const full = Array.from({ length: 20 }, (_, i) => ({ name: `demo-${i}@example.com`, type: 'oauth', accessToken: `demo-token-${i}`, accountUuid: `demo-uuid-${i}` }));
  const { signIns, disk, events } = harness({ accounts: full });
  await assert.rejects(signIns.addBackend({ provider: 'deepseek', key: KEY }), refusal(409, /^Account limit reached: 20\/20 Claude accounts\. Remove one to add another\.$/));
  assert.equal(disk.accounts.length, 20);
  assert.deepEqual(events, []);
  // An x-api-key backend counts under its own host, so it still fits.
  assert.equal((await signIns.addBackend({ provider: 'kimi-code', key: KEY })).added, true);
});

test('a provider that cannot take a key says why', async () => {
  const { signIns, disk } = harness();
  await assert.rejects(signIns.addBackend({ provider: 'no-such', key: KEY }), refusal(400, /unknown provider/));
  await assert.rejects(signIns.addBackend({ key: KEY }), refusal(400, /unknown provider/));
  await assert.rejects(signIns.addBackend({ provider: 'groq', key: KEY }), refusal(400, /does not translate formats/));
  await assert.rejects(signIns.addBackend({ provider: 'gemini', key: KEY }), refusal(400, /Gemini API answers OpenAI's format only/));
  await assert.rejects(signIns.addBackend({ provider: 'opencode', key: KEY }), refusal(400, /OpenCode does not take an API key here/));
  await assert.rejects(signIns.addBackend({ provider: 'claude', key: KEY }), refusal(400, /does not take an API key here/));
  await assert.rejects(signIns.addBackend({ provider: 'deepseek' }), refusal(400, /paste the API key/));
  await assert.rejects(signIns.addBackend({ provider: 'deepseek', key: 'has space' }), refusal(400, /no spaces/));
  assert.equal(disk.accounts.length, 0);
});

test('a local server is added without a key', async () => {
  const { signIns, disk } = harness();
  const reply = await signIns.addBackend({ provider: 'ollama' });
  assert.equal(reply.account.upstream, 'http://localhost:11434');
  assert.equal(disk.accounts[0].accessToken ?? disk.accounts[0].apiKey, 'local');
});

test('any other Anthropic-format address can be added by hand', async () => {
  const { signIns, disk, events } = harness({ selfPort: 3456 });
  const reply = await signIns.addBackend({ provider: 'custom', upstream: 'https://llm.example.com:8443/anthropic/', key: KEY });
  assert.deepEqual(reply.account, { name: 'llm.example.com', provider: 'custom', upstream: 'https://llm.example.com:8443/anthropic', auth: 'bearer' });
  assert.equal(disk.accounts[0].type, 'oauth');
  assert.deepEqual(events, [{ type: 'backend_added', message: 'llm.example.com:8443 account "llm.example.com" added with an API key' }]);

  const second = await signIns.addBackend({ provider: 'custom', upstream: 'http://[::1]:9000', key: KEY, auth: 'x-api-key' });
  assert.equal(second.account.name, '--1');
  assert.equal(disk.accounts[1].type, 'apikey');

  await assert.rejects(signIns.addBackend({ provider: 'custom', upstream: 'https://llm.example.com', key: KEY, auth: 'basic' }), refusal(400, /"auth" must be/));
  await assert.rejects(signIns.addBackend({ provider: 'custom', upstream: 'http://llm.example.com', key: KEY }), refusal(400, /must start with https/));
  await assert.rejects(signIns.addBackend({ provider: 'custom', upstream: 'http://127.0.0.1:3456', key: KEY }), refusal(400, /this proxy's own address/));
  await assert.rejects(signIns.addBackend({ provider: 'custom', key: KEY }), refusal(400, /enter the address/));
  await assert.rejects(signIns.addBackend({ provider: 'custom', upstream: 'https://llm.example.com' }), refusal(400, /paste the API key/));
  assert.equal(disk.accounts.length, 2);
});

test('a catalog backend on this machine is refused when the proxy itself listens on its port', async () => {
  for (const [provider, port] of /** @type {Array<[string, number]>} */ ([['ollama', 11434], ['lmstudio', 1234]])) {
    const { signIns, disk, pool, events } = harness({ selfPort: port });
    await assert.rejects(signIns.addBackend({ provider }), (err) => {
      refusal(409, /this proxy's own address/)(err);
      assert.match(/** @type {Error} */ (err).message, new RegExp(`localhost:${port}`));
      assert.match(/** @type {Error} */ (err).message, /another port|custom backend/);
      return true;
    });
    assert.equal(disk.accounts.length, 0, 'nothing is saved');
    assert.equal(pool.accounts.length, 0, 'nothing joins the pool');
    assert.deepEqual(events, []);

    // One port along, the same provider is added as before.
    const other = harness({ selfPort: port + 1 });
    const reply = await other.signIns.addBackend({ provider });
    assert.equal(reply.account.upstream, `http://localhost:${port}`);
  }
});

test('every catalog backend address passes the check a typed address gets', () => {
  for (const entry of PROVIDER_CATALOG) {
    if (!entry.backend) continue;
    assert.equal(checkBackendUpstream(entry.backend.upstream), entry.backend.upstream, entry.id);
  }
});
