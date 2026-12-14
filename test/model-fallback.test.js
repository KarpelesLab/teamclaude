// modelFallback: a request whose model family has no quota left in the pool is
// served on another model instead of waiting for the family's reset (#798).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { resolveModelFallback, modelFallbackFor, modelFallbackHeader, ModelFallbackState, DEFAULT_RETURN_BELOW } from '../src/model-fallback.js';

const H = 3600_000, DAY = 24 * H;
const FABLE = 'claude-fable-5-2';
const OPUS = 'claude-opus-5-5';
const oauth = (/** @type {string} */ name) => ({ name, type: 'oauth', accessToken: 't-' + name, refreshToken: 'r', expiresAt: Date.now() + H, orgUuid: 'org-' + name });

/** @param {Record<string, any>} account @param {number} [fable] */
function fableAt(account, fable = 1) {
  Object.assign(account.quota, { unified5h: 0.1, unified7d: 0.5, unified7dFable: fable, unified7dFableReset: Date.now() + 3 * DAY });
}

/** @param {Record<string, any>} account */
function weeklySpent(account) {
  Object.assign(account.quota, { unified5h: 0.1, unified7d: 1, unified7dReset: Date.now() + 3 * DAY, unified7dFable: 1, unified7dFableReset: Date.now() + 3 * DAY });
}

/**
 * One Fable request through a proxy whose accounts all point at one mock
 * upstream, which records the credential and the model of what it was sent.
 * `prepare` sets the accounts' quota before the request.
 * @param {{ accounts?: Record<string, any>[], modelFallback?: any, prepare?: (am: Record<string, any>) => void, hooks?: Record<string, any>, path?: string, body?: Record<string, any> }} opts
 */
async function oneRequest({ accounts, modelFallback, prepare, hooks = {}, path = '/v1/messages', body }) {
  /** @type {{ by: string, model: string }[]} */
  const served = [];
  const upstream = http.createServer((req, res) => {
    /** @type {Buffer[]} */
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const sent = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      served.push({ by: String(req.headers['x-api-key'] || req.headers.authorization || '').replace(/^Bearer /, ''), model: sent.model });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, sent }));
    });
  });
  const port = await new Promise(r => upstream.listen(0, '127.0.0.1', () => r(/** @type {any} */ (upstream.address()).port)));
  const url = `http://127.0.0.1:${port}`;
  const am = new AccountManager((accounts ?? [oauth('a'), oauth('b')]).map(a => (a.backend ? { ...a, backend: undefined, upstream: url } : a)), 0.98);
  am._nextProbeAt = Date.now() + H;
  prepare?.(am);
  const proxy = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: url, modelFallback }, hooks);
  const pport = await new Promise(r => proxy.listen(0, '127.0.0.1', () => r(/** @type {any} */ (proxy.address()).port)));
  try {
    const res = await fetch(`http://127.0.0.1:${pport}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? { model: FABLE, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'advisor_20260301', name: 'advisor', model: FABLE }] }),
    });
    const text = await res.text();
    return { status: res.status, served, header: res.headers.get('x-teamclaude-model-fallback'), retryAfter: res.headers.get('retry-after'), text };
  } finally { proxy.close(); upstream.close(); }
}

const bothFableSpent = (/** @type {Record<string, any>} */ am) => { for (const a of am.accounts) if (a.type === 'oauth') fableAt(a); };

test('modelFallback entries are read as a model id or { to, maxPriority, returnBelow }', () => {
  const rules = resolveModelFallback({ modelFallback: { Fable: OPUS, sonnet: { to: 'claude-haiku-5-5', maxPriority: 0, returnBelow: 0.2 }, opus: 'claude-opus-5', haiku: { maxPriority: 1 }, other: 42 } });
  assert.deepEqual(rules.get('fable'), { to: OPUS, maxPriority: null, returnBelow: DEFAULT_RETURN_BELOW });
  assert.deepEqual(rules.get('sonnet'), { to: 'claude-haiku-5-5', maxPriority: 0, returnBelow: 0.2 });
  assert.equal(rules.has('opus'), false, 'a fallback inside the same family moves nothing');
  assert.equal(rules.has('haiku'), false);
  assert.equal(rules.has('other'), false);
  assert.equal(resolveModelFallback({}).size, 0);
  assert.equal(resolveModelFallback({ modelFallback: [OPUS] }).size, 0);
  assert.equal(resolveModelFallback({ modelFallback: { fable: { to: OPUS, returnBelow: 7 } } }).get('fable')?.returnBelow, DEFAULT_RETURN_BELOW);
});

test('without modelFallback a family-dry pool answers 429 with the family reset', async () => {
  const r = await oneRequest({ prepare: bothFableSpent });
  assert.equal(r.status, 429);
  assert.deepEqual(r.served, []);
  assert.ok(Number(r.retryAfter) > 2 * 24 * 3600, 'the wait runs to the Fable reset');
});

test('a family-dry pool serves the request on the fallback model', async () => {
  const r = await oneRequest({ modelFallback: { fable: OPUS }, prepare: bothFableSpent });
  assert.equal(r.status, 200);
  assert.deepEqual(r.served, [{ by: 't-a', model: OPUS }]);
  assert.equal(r.header, `${FABLE}; to=${OPUS}`);
});

test('only the model is rewritten: the rest of the body goes out as sent', async () => {
  const body = {
    model: FABLE, max_tokens: 1,
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'sig-from-fable' }, { type: 'text', text: 'hello' }] },
      { role: 'user', content: 'again' },
    ],
    tools: [{ type: 'advisor_20260301', name: 'advisor', model: FABLE }],
  };
  const r = await oneRequest({ modelFallback: { fable: OPUS }, prepare: bothFableSpent, body });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(r.text).sent, { ...body, model: OPUS });
});

test('a pool that can serve the family is left on it', async () => {
  const r = await oneRequest({ modelFallback: { fable: OPUS }, prepare: am => fableAt(am.accounts[0]) });
  assert.equal(r.status, 200);
  assert.deepEqual(r.served, [{ by: 't-b', model: FABLE }]);
  assert.equal(r.header, null);
});

test('a pool the fallback model cannot be served from either keeps the model and its wait', async () => {
  const r = await oneRequest({ modelFallback: { fable: OPUS }, prepare: am => am.accounts.forEach(weeklySpent) });
  assert.equal(r.status, 429);
  assert.deepEqual(r.served, []);
  assert.match(r.text, /Fable|fable/);
});

test('a banked reset is spent before the model is changed', async () => {
  const r = await oneRequest({
    modelFallback: { fable: OPUS }, prepare: bothFableSpent,
    hooks: { redeemClaudeResetForPool: async (/** @type {Record<string, any>[]} */ cands) => {
      Object.assign(cands[0].quota, { unified7dFable: 0 });
      return { redeemed: true };
    } },
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.served, [{ by: 't-a', model: FABLE }]);
});

test('the afterResets reserve serves the family before the model is changed', async () => {
  const r = await oneRequest({
    modelFallback: { fable: OPUS }, prepare: bothFableSpent,
    accounts: [oauth('a'), oauth('b'), { name: 'bk', type: 'apikey', apiKey: 'k-bk', backend: true, priority: 9, afterResets: true }],
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.served, [{ by: 'k-bk', model: FABLE }]);
});

test('a pinned request keeps its model', async () => {
  const r = await oneRequest({ modelFallback: { fable: OPUS }, prepare: bothFableSpent, path: '/tc-acct/a/v1/messages' });
  assert.deepEqual(r.served.map(s => s.model).filter(m => m !== FABLE), []);
  assert.equal(r.header, null);
});

// maxPriority: the family is served only by accounts at that priority or
// better; past them the request falls back, before a metered key is spent.

const withKey = () => [{ ...oauth('a'), priority: 0 }, { name: 'key', type: 'apikey', apiKey: 'k-key', priority: 1 }];

test('without maxPriority an API key past the subscriptions serves the family', async () => {
  const r = await oneRequest({ modelFallback: { fable: OPUS }, accounts: withKey(), prepare: bothFableSpent });
  assert.equal(r.status, 200);
  assert.deepEqual(r.served, [{ by: 'k-key', model: FABLE }]);
});

test('with maxPriority the request falls back before the key, on the subscription', async () => {
  const r = await oneRequest({ modelFallback: { fable: { to: OPUS, maxPriority: 0 } }, accounts: withKey(), prepare: bothFableSpent });
  assert.equal(r.status, 200);
  assert.deepEqual(r.served, [{ by: 't-a', model: OPUS }]);
  assert.equal(r.header, `${FABLE}; to=${OPUS}`);
});

test('with maxPriority a subscription with family quota still serves the family', async () => {
  const r = await oneRequest({ modelFallback: { fable: { to: OPUS, maxPriority: 0 } }, accounts: withKey() });
  assert.equal(r.status, 200);
  assert.deepEqual(r.served, [{ by: 't-a', model: FABLE }]);
});

// The decision and its hysteresis, asked directly.

test('a conversation that fell back returns only once an account has real headroom', () => {
  const am = new AccountManager([oauth('a')], 0.98);
  am._nextProbeAt = Date.now() + H;
  const rules = resolveModelFallback({ modelFallback: { fable: OPUS } });
  const state = new ModelFallbackState();
  const ctx = { model: FABLE, pinKey: 'conv-1', tried: new Set() };
  const [a] = am.accounts;

  fableAt(a);
  assert.equal(modelFallbackFor(am, rules, state, ctx), null, 'a dry-pool rule has no arrival check for a conversation on its own model');
  assert.deepEqual(modelFallbackFor(am, rules, state, ctx, { poolDry: true }), { family: 'fable', to: OPUS });
  state.enter(ctx.pinKey, 'fable', OPUS);

  // Under the switch threshold again, but only just: the conversation stays.
  fableAt(a, 0.9);
  assert.deepEqual(modelFallbackFor(am, rules, state, ctx), { family: 'fable', to: OPUS });
  assert.equal(modelFallbackFor(am, rules, state, { ...ctx, pinKey: 'conv-2' }), null, 'a conversation that never fell back takes what is left');

  // A window that reset: back on its own model.
  fableAt(a, 0.05);
  assert.equal(modelFallbackFor(am, rules, state, ctx), null);
  state.leave(ctx.pinKey, 'fable');
  assert.equal(state.fellBack(ctx.pinKey, 'fable'), false);
});

test('an episode opens on the first fallback and closes when a fallen-back conversation returns', () => {
  const state = new ModelFallbackState();
  state.enter('c1', 'fable', OPUS);
  state.enter('c2', 'fable', OPUS);
  assert.deepEqual([...state.episodes], ['fable']);
  state.leave('c3', 'fable');
  assert.deepEqual([...state.episodes], ['fable'], 'a conversation that never fell back closes nothing');
  state.leave('c1', 'fable');
  assert.deepEqual([...state.episodes], []);
  assert.equal(state.fellBack('c2', 'fable'), true);
});

test('other providers, other families and requests with no model are never moved', () => {
  const am = new AccountManager([oauth('a')], 0.98);
  am._nextProbeAt = Date.now() + H;
  fableAt(am.accounts[0]);
  const rules = resolveModelFallback({ modelFallback: { fable: OPUS } });
  const state = new ModelFallbackState();
  assert.equal(modelFallbackFor(am, rules, state, { model: 'claude-sonnet-5-5' }, { poolDry: true }), null);
  assert.equal(modelFallbackFor(am, rules, state, { model: null }, { poolDry: true }), null);
  assert.equal(modelFallbackFor(am, rules, state, { model: FABLE, provider: 'codex' }, { poolDry: true }), null);
  assert.equal(modelFallbackFor(am, rules, state, { model: FABLE, pinnedIndex: 0 }, { poolDry: true }), null);
  assert.equal(modelFallbackFor(am, new Map(), state, { model: FABLE }, { poolDry: true }), null);
});

test('the response header carries only what a header value may hold', () => {
  assert.equal(modelFallbackHeader('claude-fable-5-2', 'claude-opus-5-5'), 'claude-fable-5-2; to=claude-opus-5-5');
  // The requested name is the client's text: a line break or a character
  // outside Latin-1 would make writeHead throw after upstream answered.
  const value = modelFallbackHeader('claude-fable\r\nx-injected: 1;\u{1F600}', 'claude-opus-5-5');
  assert.match(value, /^[\x20-\x7e]+$/);
  assert.equal(value.split(';').length, 2);
  assert.ok(modelFallbackHeader('fable-' + 'x'.repeat(500), 'o').length < 150);
});
