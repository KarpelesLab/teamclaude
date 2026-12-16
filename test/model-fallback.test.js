// modelFallback: a request whose model family has no quota left in the pool is
// served on another model instead of waiting for the family's reset (#798).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer, bindThinking } from '../src/server.js';
import { resolveModelFallback, modelFallbackFor, modelFallbackHeader, modelFallbackStatus, fallbackBody, bindingBody, lastResortKeepsOwnModel, ModelFallbackState, DEFAULT_RETURN_BELOW, THINKING_BINDING_BETA } from '../src/model-fallback.js';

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
 * `prepare` sets the accounts' quota before the request. `refuse` names the
 * attempts the upstream turns away as a spent weekly window (by credential and
 * model); those are recorded in `refused`, not in `served`. `throttle` names
 * the ones it rate-limits instead: a 429 with a retry-after and no word on the
 * account's windows, as a backend that limits each model apart sends.
 * @param {{ accounts?: Record<string, any>[], modelFallback?: any, prepare?: (am: Record<string, any>) => void, hooks?: Record<string, any>, path?: string, body?: Record<string, any>, refuse?: (by: string, model: string) => boolean, throttle?: (by: string, model: string) => boolean }} opts
 */
async function oneRequest({ accounts, modelFallback, prepare, hooks = {}, path = '/v1/messages', body, refuse, throttle }) {
  /** @type {{ by: string, model: string }[]} */
  const served = [];
  /** @type {{ by: string, model: string }[]} */
  const refused = [];
  const upstream = http.createServer((req, res) => {
    /** @type {Buffer[]} */
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const sent = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const by = String(req.headers['x-api-key'] || req.headers.authorization || '').replace(/^Bearer /, '');
      if (throttle?.(by, sent.model)) {
        refused.push({ by, model: sent.model });
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '30' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'Too many requests for this model' } }));
        return;
      }
      if (refuse?.(by, sent.model)) {
        refused.push({ by, model: sent.model });
        const reset = String(Math.floor((Date.now() + 3 * DAY) / 1000));
        res.writeHead(429, {
          'content-type': 'application/json',
          'anthropic-ratelimit-unified-status': 'rejected',
          'anthropic-ratelimit-unified-7d-status': 'rejected',
          'anthropic-ratelimit-unified-7d-utilization': '1',
          'anthropic-ratelimit-unified-7d-reset': reset,
          'anthropic-ratelimit-unified-reset': reset,
        });
        res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'weekly limit reached' } }));
        return;
      }
      served.push({ by, model: sent.model });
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
    return { status: res.status, served, refused, header: res.headers.get('x-teamclaude-model-fallback'), retryAfter: res.headers.get('retry-after'), text };
  } finally { proxy.close(); upstream.close(); }
}

const bothFableSpent = (/** @type {Record<string, any>} */ am) => { for (const a of am.accounts) if (a.type === 'oauth') fableAt(a); };

test('modelFallback entries are read as a model id or { to, maxPriority, returnBelow }', () => {
  const rules = resolveModelFallback({ modelFallback: { Fable: OPUS, sonnet: { to: 'claude-haiku-5-5', maxPriority: 0, returnBelow: 0.2 }, opus: 'claude-opus-5', haiku: { maxPriority: 1 }, other: 42 } });
  const off = { resetFirst: false, ownOnLastResort: false, advisor: false };
  assert.deepEqual(rules.get('fable'), { to: OPUS, maxPriority: null, returnBelow: DEFAULT_RETURN_BELOW, ...off });
  assert.deepEqual(rules.get('sonnet'), { to: 'claude-haiku-5-5', maxPriority: 0, returnBelow: 0.2, ...off });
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

// resetFirst, ownOnLastResort, advisor: each off unless literally true.

test('the three rule switches are read only from a literal true', () => {
  const on = resolveModelFallback({ modelFallback: { fable: { to: OPUS, resetFirst: true, ownOnLastResort: true, advisor: true } } }).get('fable');
  assert.deepEqual([on?.resetFirst, on?.ownOnLastResort, on?.advisor], [true, true, true]);
  const off = resolveModelFallback({ modelFallback: { fable: { to: OPUS, resetFirst: 'true', ownOnLastResort: 1, advisor: 'yes' } } }).get('fable');
  assert.deepEqual([off?.resetFirst, off?.ownOnLastResort, off?.advisor], [false, false, false]);
});

// ownOnLastResort: a last-resort account past maxPriority serves the family
// itself, once the fallback model has nowhere left to go.

const withReserve = () => [{ ...oauth('a'), priority: 0 }, { name: 'bk', type: 'apikey', apiKey: 'k-bk', backend: true, priority: 9, afterResets: true }];
const allSpent = (/** @type {Record<string, any>} */ am) => { for (const a of am.accounts) if (a.type === 'oauth') weeklySpent(a); };

test('past maxPriority a last-resort account is sent the fallback model', async () => {
  const r = await oneRequest({ modelFallback: { fable: { to: OPUS, maxPriority: 0 } }, accounts: withReserve(), prepare: allSpent });
  assert.equal(r.status, 200);
  assert.deepEqual(r.served, [{ by: 'k-bk', model: OPUS }]);
});

test('ownOnLastResort: the last-resort account serves the family itself', async () => {
  const r = await oneRequest({ modelFallback: { fable: { to: OPUS, maxPriority: 0, ownOnLastResort: true } }, accounts: withReserve(), prepare: allSpent });
  assert.equal(r.status, 200);
  assert.deepEqual(r.served, [{ by: 'k-bk', model: FABLE }]);
  assert.equal(r.header, null, 'the request was never moved');
});

test('ownOnLastResort: the fallback model on the other accounts still comes first', async () => {
  const r = await oneRequest({ modelFallback: { fable: { to: OPUS, maxPriority: 0, ownOnLastResort: true } }, accounts: withReserve(), prepare: bothFableSpent });
  assert.equal(r.status, 200);
  assert.deepEqual(r.served, [{ by: 't-a', model: OPUS }]);
});

test('ownOnLastResort: a request the fallback model then turns away goes back to its own for the reserve', async () => {
  // The subscription reads as able to serve Opus, so the request moves; its
  // upstream then says the week is spent. The reserve gets what the client sent.
  const r = await oneRequest({
    modelFallback: { fable: { to: OPUS, maxPriority: 0, ownOnLastResort: true } }, accounts: withReserve(), prepare: bothFableSpent,
    refuse: (by, model) => by === 't-a' && model === OPUS,
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.refused, [{ by: 't-a', model: OPUS }]);
  assert.deepEqual(r.served, [{ by: 'k-bk', model: FABLE }]);
  assert.equal(r.header, null);
});

test('ownOnLastResort: a last-resort account that cannot serve the family gets the fallback model', async () => {
  const r = await oneRequest({
    modelFallback: { fable: { to: OPUS, maxPriority: 0, ownOnLastResort: true } }, accounts: withReserve(),
    prepare: am => { allSpent(am); am.markFamilyRefused(1, FABLE); },
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.served, [{ by: 'k-bk', model: OPUS }]);
});

test('ownOnLastResort: a last-resort account that rate-limits the family serves the fallback model in its place', async () => {
  const r = await oneRequest({
    modelFallback: { fable: { to: OPUS, maxPriority: 0, ownOnLastResort: true } }, accounts: withReserve(), prepare: allSpent,
    throttle: (by, model) => by === 'k-bk' && model === FABLE,
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.refused, [{ by: 'k-bk', model: FABLE }]);
  assert.deepEqual(r.served, [{ by: 'k-bk', model: OPUS }]);
  assert.equal(r.header, `${FABLE}; to=${OPUS}`);
});

test('throttleFamily holds one family on an account, and lapses by itself', () => {
  const am = new AccountManager([oauth('a'), { name: 'bk', type: 'apikey', apiKey: 'k', upstream: 'http://127.0.0.1:9', afterResets: true }], 0.98);
  am._nextProbeAt = Date.now() + H;
  const bk = am.accounts[1];
  const until = am.throttleFamily(1, FABLE, 30);
  assert.ok(until > Date.now() + 29_000 && until <= Date.now() + 30_000);
  assert.equal(am.unavailableReason(bk, FABLE), 'throttled');
  assert.equal(am._isAvailable(bk, 'claude-fable-5-1'), false, 'the family, not the one model');
  assert.equal(am._isAvailable(bk, OPUS), true, 'its other models are unaffected');
  assert.equal(am.throttleFamily(1, FABLE, 5), until, 'a shorter hold does not shorten it');
  assert.equal(am._familyThrottled(bk, FABLE, until - 1), true);
  assert.equal(am._familyThrottled(bk, FABLE, until), false);
  assert.equal(am._isAvailable(bk, FABLE), true, 'and the hold is gone once it has lapsed');
  for (const bad of [0, -1, NaN, Infinity]) assert.equal(am.throttleFamily(1, FABLE, bad), null);
  assert.equal(am.throttleFamily(9, FABLE, 30), null);
  assert.equal(am.throttleFamily(1, null, 30), null);
});

test('lastResortKeepsOwnModel asks the rule, the reserve and what the request tried', () => {
  const am = new AccountManager([oauth('a'), { name: 'bk', type: 'apikey', apiKey: 'k', upstream: 'http://127.0.0.1:9', afterResets: true }], 0.98);
  am._nextProbeAt = Date.now() + H;
  const on = resolveModelFallback({ modelFallback: { fable: { to: OPUS, ownOnLastResort: true } } });
  const off = resolveModelFallback({ modelFallback: { fable: OPUS } });
  assert.equal(lastResortKeepsOwnModel(am, on, { fallbackFrom: FABLE, tried: new Set() }), true);
  assert.equal(lastResortKeepsOwnModel(am, off, { fallbackFrom: FABLE, tried: new Set() }), false);
  assert.equal(lastResortKeepsOwnModel(am, on, { fallbackFrom: null, tried: new Set() }), false, 'a request that never moved has nothing to go back to');
  assert.equal(lastResortKeepsOwnModel(am, on, { fallbackFrom: FABLE, tried: new Set([am.accounts[1]]) }), false);
  // Asked of a model by name: a request kept on its own model has no fallbackFrom.
  assert.equal(lastResortKeepsOwnModel(am, on, { tried: new Set() }, FABLE), true);
  assert.equal(lastResortKeepsOwnModel(am, on, { tried: new Set() }, OPUS), false, 'a family with no such rule');
  am.accounts[1].disabled = true;
  assert.equal(lastResortKeepsOwnModel(am, on, { fallbackFrom: FABLE, tried: new Set() }), false);
});

// resetFirst: a banked reset for the family alone goes ahead of the fallback.

/** @param {Record<string, any>} account @param {number} fable */
const holdsFableReset = (account, fable) => { account.quota.resetCredits = { available: fable, applicable: fable, expiresAt: null, fable, fableExpiresAt: null }; };

test('resetFirst: the family reset is offered before the request moves, and keeps it on its model', async () => {
  /** @type {any[]} */
  const offers = [];
  const r = await oneRequest({
    modelFallback: { fable: { to: OPUS, maxPriority: 0, resetFirst: true } }, accounts: withKey(),
    prepare: am => { bothFableSpent(am); holdsFableReset(am.accounts[0], 1); },
    hooks: { redeemClaudeResetForPool: async (/** @type {Record<string, any>[]} */ cands, /** @type {any} */ opts) => {
      offers.push({ names: cands.map(c => c.name), ...opts });
      Object.assign(cands[0].quota, { unified7dFable: 0 });
      return { redeemed: true };
    } },
  });
  assert.equal(r.status, 200);
  assert.deepEqual(offers, [{ names: ['a'], model: FABLE, familyOnly: true }]);
  assert.deepEqual(r.served, [{ by: 't-a', model: FABLE }]);
  assert.equal(r.header, null);
});

test('resetFirst: a reset that is not spent leaves the fallback as it was', async () => {
  let offers = 0;
  const r = await oneRequest({
    modelFallback: { fable: { to: OPUS, maxPriority: 0, resetFirst: true } }, accounts: withKey(),
    prepare: am => { bothFableSpent(am); holdsFableReset(am.accounts[0], 1); },
    hooks: { redeemClaudeResetForPool: async () => { offers++; return { redeemed: false, reason: 'declined' }; } },
  });
  assert.equal(offers, 1);
  assert.deepEqual(r.served, [{ by: 't-a', model: OPUS }]);
});

test('resetFirst: no account whose reading shows a family reset, no offer', async () => {
  let offers = 0;
  const r = await oneRequest({
    modelFallback: { fable: { to: OPUS, maxPriority: 0, resetFirst: true } }, accounts: withKey(),
    prepare: am => { bothFableSpent(am); holdsFableReset(am.accounts[0], 0); },
    hooks: { redeemClaudeResetForPool: async () => { offers++; return { redeemed: false }; } },
  });
  assert.equal(offers, 0);
  assert.deepEqual(r.served, [{ by: 't-a', model: OPUS }]);
});

test('without resetFirst a rule with maxPriority moves the request without asking the redeemer', async () => {
  let offers = 0;
  const r = await oneRequest({
    modelFallback: { fable: { to: OPUS, maxPriority: 0 } }, accounts: withKey(),
    prepare: am => { bothFableSpent(am); holdsFableReset(am.accounts[0], 1); },
    hooks: { redeemClaudeResetForPool: async () => { offers++; return { redeemed: false }; } },
  });
  assert.equal(offers, 0);
  assert.deepEqual(r.served, [{ by: 't-a', model: OPUS }]);
});

test('resetFirst: the unrestricted offer at a dry pool is still made afterwards', async () => {
  // Fable and the shared week are both spent, so there is nothing to fall back
  // to and no family offer: the request reaches the dry-pool offer as before.
  /** @type {any[]} */
  const offers = [];
  const r = await oneRequest({
    modelFallback: { fable: { to: OPUS, maxPriority: 0, resetFirst: true } }, accounts: [{ ...oauth('a'), priority: 0 }],
    prepare: am => { allSpent(am); holdsFableReset(am.accounts[0], 1); },
    hooks: { redeemClaudeResetForPool: async (/** @type {any} */ _c, /** @type {any} */ opts) => { offers.push(opts); return { redeemed: false }; } },
  });
  assert.equal(r.status, 429);
  assert.deepEqual(offers, [{ model: FABLE }]);
});

// advisor: the advisor moves with the request, and the thinking blocks that
// unbinds are dropped by the API instead of failing the request.

const withAdvisor = (/** @type {Record<string, any>} */ extra = {}) => ({
  model: FABLE, max_tokens: 1, thinking: { type: 'adaptive' },
  messages: [{ role: 'user', content: 'hi' }],
  tools: [{ name: 'Bash', input_schema: { type: 'object' } }, { type: 'advisor_20260301', name: 'advisor', model: FABLE }],
  ...extra,
});

test('advisor: the moved request names the fallback model for its advisor too', async () => {
  const body = withAdvisor();
  const r = await oneRequest({ modelFallback: { fable: { to: OPUS, advisor: true } }, prepare: bothFableSpent, body });
  assert.equal(r.status, 200);
  const sent = JSON.parse(r.text).sent;
  assert.equal(sent.model, OPUS);
  assert.deepEqual(sent.tools, [body.tools[0], { ...body.tools[1], model: OPUS }]);
});

test('advisor: an advisor of another family is left alone', () => {
  const body = Buffer.from(JSON.stringify(withAdvisor({ tools: [{ type: 'advisor_20260301', name: 'advisor', model: 'claude-mythos-5-2' }] })));
  const moved = fallbackBody(body, FABLE, OPUS, { advisorFamily: 'fable' });
  assert.equal(moved?.advisorMoved, false);
  assert.equal(JSON.parse(String(moved?.body)).tools[0].model, 'claude-mythos-5-2');
  assert.equal(fallbackBody(body, OPUS, 'claude-sonnet-5-5'), null, 'a body naming another model is not moved');
  assert.equal(fallbackBody(Buffer.from('not json'), FABLE, OPUS), null);
});

test('bindingBody asks for dropped blocks only where thinking is adaptive and nothing is said yet', () => {
  const body = (/** @type {any} */ thinking) => Buffer.from(JSON.stringify({ model: FABLE, ...(thinking === undefined ? {} : { thinking }) }));
  const out = bindingBody(body({ type: 'adaptive', display: 'summarized' }));
  assert.deepEqual(JSON.parse(String(out)).thinking, { type: 'adaptive', display: 'summarized', block_binding: { prefix_mismatch_behavior: 'drop_block' } });
  for (const thinking of [undefined, { type: 'disabled' }, { type: 'enabled', budget_tokens: 1024 }, { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'error' } }, 'adaptive']) {
    const same = body(thinking);
    assert.equal(bindingBody(same), same, JSON.stringify(thinking));
  }
  const junk = Buffer.from('{');
  assert.equal(bindingBody(junk), junk);
});

test('bindThinking: Anthropic-hosted attempts of an opted-in family, moved or not', () => {
  const rules = resolveModelFallback({ modelFallback: { fable: { to: OPUS, advisor: true } } });
  const plain = resolveModelFallback({ modelFallback: { fable: OPUS } });
  const body = Buffer.from(JSON.stringify(withAdvisor()));
  const anthropic = 'https://api.anthropic.com';
  /** @param {Record<string, any>} ctx @param {Record<string, any>} [account] @param {string} [url] */
  const run = (ctx, account = { type: 'oauth' }, url = anthropic) => {
    /** @type {Record<string, any>} */
    const headers = { 'anthropic-beta': 'advisor-tool-2026-03-01' };
    const out = bindThinking(body, headers, ctx, account, url);
    return { changed: out !== body, beta: headers['anthropic-beta'], thinking: JSON.parse(String(out)).thinking };
  };
  const own = { model: FABLE, advisorModel: FABLE, modelFallback: { rules } };
  assert.deepEqual(run(own), { changed: true, beta: `advisor-tool-2026-03-01,${THINKING_BINDING_BETA}`, thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } } });
  assert.equal(run({ model: OPUS, advisorModel: OPUS, advisorMoved: true, modelFallback: { rules } }).changed, true, 'the moved request itself');
  assert.equal(run({ ...own, modelFallback: { rules: plain } }).changed, false, 'a rule that leaves the advisor alone');
  assert.equal(run({ ...own, advisorModel: null }).changed, false, 'no advisor of the family, nothing to have moved');
  assert.equal(run({ model: 'claude-sonnet-5-5', advisorModel: FABLE, modelFallback: { rules } }).changed, false, 'another family');
  assert.equal(run(own, { type: 'apikey' }, 'https://relay.example/anthropic').changed, false, 'another backend is not sent the setting');
  assert.equal(run(own, { type: 'apikey', stripRequestFields: ['tools.advisor'] }).changed, false, 'nor an account that runs no advisor');
  assert.equal(run(own, { type: 'oauth' }, anthropic).beta.split(',').filter(t => t === THINKING_BINDING_BETA).length, 1);
});

test('modelFallbackStatus reports each rule and whether it is in use', () => {
  const rules = resolveModelFallback({ modelFallback: { fable: { to: OPUS, maxPriority: 2, resetFirst: true } } });
  const state = new ModelFallbackState();
  const row = { family: 'fable', to: OPUS, maxPriority: 2, resetFirst: true, ownOnLastResort: false, advisor: false };
  assert.deepEqual(modelFallbackStatus(rules, state), [{ ...row, active: false, conversations: 0 }]);
  state.enter('c1', 'fable', OPUS);
  state.enter('c2', 'fable', OPUS);
  assert.deepEqual(modelFallbackStatus(rules, state), [{ ...row, active: true, conversations: 2 }]);
  assert.deepEqual(modelFallbackStatus(new Map(), state), []);
});
