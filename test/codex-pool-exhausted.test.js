// The proxy's own "every account is out" answer, as the Codex CLI reads it.
//
// It used to be Anthropic-shaped for every client. Codex does not know that
// body as a usage limit: it slept on the retry-after, hours of it, with the turn
// open. T3 Code gave that turn up after ten minutes and took the reset from the
// last x-codex-* reading it had, which was one account's weekly window, so a
// thread was snoozed for six days when the other account was back in two hours.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { parseCodexQuota } from '../src/codex-quota.js';
import { setUpstreamProxy, resolveUpstreamProxy, resetUpstreamProxy } from '../src/upstream-proxy.js';

test.beforeEach(() => setUpstreamProxy(resolveUpstreamProxy({ upstreamProxy: false }, {})));
test.afterEach(() => resetUpstreamProxy());

const HOUR = 3600_000;
const DAY = 24 * HOUR;

/** @param {http.Server} server @returns {Promise<number>} */
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => {
  resolve(/** @type {import('node:net').AddressInfo} */ (server.address()).port);
}));

/**
 * One request to a two-account pool that must be refused without going upstream.
 * @param {{ provider?: string, path?: string, setup: (am: AccountManager) => void }} options
 */
async function refusal({ provider = 'codex', path = '/backend-api/codex/responses', setup }) {
  let hits = 0;
  const upstream = http.createServer((_req, res) => { hits++; res.end('{}'); });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(['pro', 'plus'].map(name => ({
    name, type: 'oauth', provider, accountId: `acct-${name}`, accessToken: `t-${name}`, refreshToken: 'r',
    expiresAt: Date.now() + HOUR, upstream: `http://127.0.0.1:${upstreamPort}`,
  })), 1);
  setup(am);
  // The one probe a spent pool allows itself is not what these tests are about.
  am._selectProbe = () => null;
  const proxy = createProxyServer(am, { proxy: {}, upstreamProxy: false });
  const port = await listen(proxy);
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6-astra', input: [], stream: true }),
    });
    const body = await res.json();
    assert.equal(res.status, 429);
    assert.equal(hits, 0, 'the refusal is the proxy\'s own');
    return { res, error: body.error };
  } finally {
    proxy.closeAllConnections();
    proxy.close();
    upstream.closeAllConnections();
    upstream.close();
  }
}

/** Pro is out for the week, Plus for its session window. */
function bothSpent(/** @type {AccountManager} */ am) {
  const [pro, plus] = am.accounts;
  const plusReset = Date.now() + 2 * HOUR;
  Object.assign(pro.quota, { unified7d: 1, unified7dReset: Date.now() + 6 * DAY });
  Object.assign(plus.quota, { unified5h: 1, unified5hReset: plusReset, unified7d: 0.3, unified7dReset: Date.now() + 5 * DAY });
  return plusReset;
}

test('a spent Codex pool answers in the shape Codex knows as a usage limit, with the first reset', async () => {
  let plusReset = 0;
  const { error, res } = await refusal({ setup: am => { plusReset = bothSpent(am); } });
  assert.equal(error.type, 'usage_limit_reached', 'the only type Codex ends the turn on');
  assert.equal(error.resets_at, Math.ceil(plusReset / 1000), 'Plus frees first, so its reset is the pool\'s');
  assert.ok(Math.abs(error.resets_in_seconds - Number(res.headers.get('retry-after'))) <= 1);
  assert.equal(error.details.error_code, 'pool_exhausted', 'the machine-readable half stays');
});

test('its headers replace both windows of the last reading, so no stale reset outlives it', async () => {
  let plusReset = 0;
  const { res } = await refusal({ setup: am => { plusReset = bothSpent(am); } });
  const headers = Object.fromEntries(res.headers);
  const quota = parseCodexQuota(headers);
  assert.equal(quota.unified5h, 1);
  assert.equal(quota.unified5hReset, Math.ceil(plusReset / 1000) * 1000);
  // Stated and zeroed is how this API says "not applicable". Left out, a client
  // that merges readings keeps the weekly window it saw last.
  assert.equal(headers['x-codex-secondary-window-minutes'], '0');
  assert.equal(quota.unified7d, undefined);
});

test('a pool that is out for longer than a session window is reported as a weekly one', async () => {
  const reset = Date.now() + 3 * DAY;
  const { res, error } = await refusal({
    setup: am => { for (const a of am.accounts) Object.assign(a.quota, { unified7d: 1, unified7dReset: reset }); },
  });
  const quota = parseCodexQuota(Object.fromEntries(res.headers));
  assert.equal(quota.unified7d, 1);
  assert.equal(quota.unified7dReset, Math.ceil(reset / 1000) * 1000);
  assert.equal(error.resets_at, Math.ceil(reset / 1000));
});

test('with no reset known the answer stays retryable and claims no usage limit', async () => {
  const { res, error } = await refusal({ setup: am => { for (const a of am.accounts) a.status = 'error'; } });
  assert.equal(error.type, 'rate_limit_error');
  assert.equal(error.resets_at, undefined);
  assert.equal([...res.headers.keys()].some(k => k.startsWith('x-codex-')), false);
});

test('a spent Claude pool keeps the Anthropic shape', async () => {
  const { res, error } = await refusal({ provider: 'anthropic', path: '/v1/messages', setup: bothSpent });
  assert.equal(error.type, 'rate_limit_error');
  assert.equal([...res.headers.keys()].some(k => k.startsWith('x-codex-')), false);
});

test('a plan without this model cannot shorten the compatible account reset', async () => {
  const reset = Date.now() + 2 * HOUR;
  const { error } = await refusal({ setup: am => {
    am.markModelDenied(0, 'gpt-6-astra');
    Object.assign(am.accounts[1].quota, { unified5h: 1, unified5hReset: reset });
  } });
  assert.equal(error.type, 'usage_limit_reached');
  assert.equal(error.resets_at, Math.ceil(reset / 1000));
});

test('routing cooldowns do not report a spent Codex subscription', async () => {
  const { res, error } = await refusal({ setup: am => {
    for (const a of am.accounts) a.routingFailedUntil = Date.now() + 120000;
  } });
  assert.equal(error.type, 'rate_limit_error');
  assert.equal(res.headers.has('x-codex-primary-used-percent'), false);
});

test('only windows above the account threshold delay the pool reset', async () => {
  const reset = Date.now() + 2 * HOUR;
  const { error } = await refusal({ setup: am => {
    am.switchThreshold = 0.98;
    for (const a of am.accounts) {
      a.switchThreshold = 1;
      Object.assign(a.quota, { unified5h: 1, unified5hReset: reset, unified7d: 0.99, unified7dReset: Date.now() + 5 * DAY });
    }
  } });
  assert.equal(error.resets_at, Math.ceil(reset / 1000));
});
