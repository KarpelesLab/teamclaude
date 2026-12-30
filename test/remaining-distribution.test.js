// One conversation must keep its account until that account runs out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { setUpstreamProxy, resolveUpstreamProxy, resetUpstreamProxy } from '../src/upstream-proxy.js';

test.beforeEach(() => setUpstreamProxy(resolveUpstreamProxy({ upstreamProxy: false }, {})));
test.afterEach(() => resetUpstreamProxy());

for (const [provider, path] of [
  ['anthropic', '/v1/messages'], ['codex', '/backend-api/codex/responses'],
  ['grok', '/grok/v1/responses'], ['apikey', '/v1/messages'],
]) {
  test(`${provider}: most remaining first, then two refusals and a success`, async t => {
    const seen = [];
    const upstream = http.createServer((req, res) => {
      seen.push(req.headers.authorization ?? req.headers['x-api-key']);
      const billing = provider === 'apikey';
      res.writeHead(seen.length === 3 ? 200 : billing ? 402 : 429, { 'content-type': 'application/json' });
      res.end(seen.length === 3 ? '{}' : JSON.stringify({ error: billing
        ? { code: 402, message: 'Insufficient credits' }
        : { type: 'usage_limit_reached', message: 'Usage limit reached' } }));
    });
    t.after(() => upstream.close());
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + upstream.address().port;
    const am = new AccountManager(['a', 'b', 'c'].map(name => provider === 'apikey'
      ? { name, type: 'apikey', apiKey: name, upstream: url }
      : { name, type: 'oauth', provider, accessToken: name, refreshToken: 'r', expiresAt: Date.now() + 3600000, upstream: url }),
    1, { distributeSessions: 'remaining' });
    for (const [i, utilization] of [0.8, 0.1, 0.4].entries()) {
      if (provider === 'apikey') am.applyBackendQuota(i, { utilization });
      else am.accounts[i].quota.unified7d = utilization;
    }
    const pool = provider === 'apikey' ? 'anthropic' : provider;
    assert.equal(am.getActiveAccount(null, null, null, 'new', pool)?.index, 1);
    assert.equal(am.previewRouteIndex(null, pool), 1);
    am.recordSession('old', 0);
    assert.equal(am.getActiveAccount(null, null, null, 'old', pool)?.index, 0);
    assert.equal(am.pickAlternate(new Set([1]), null, null, pool)?.index, 2);
    const proxy = createProxyServer(am, { proxy: { apiKey: 'k' } });
    t.after(() => proxy.close());
    await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
    const res = await fetch('http://127.0.0.1:' + proxy.address().port + path, {
      method: 'POST', headers: { authorization: 'Bearer k', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'demo' }), signal: t.signal,
    });
    const body = await res.text();
    assert.equal(res.status, 200, body);
    assert.deepEqual(seen.map(value => value.replace(/^Bearer /, '')), ['b', 'c', 'a']);
  });
}

test('remaining compares the entire priority tier before expiry pressure', () => {
  const am = new AccountManager(['a', 'b'].map(name => ({ name, type: 'apikey', apiKey: name })),
    1, { distributeSessions: 'remaining', expiryRouting: { enabled: true } });
  Object.assign(am.accounts[0].quota, { unified7d: 0.8, unified7dReset: Date.now() + 3600000 });
  Object.assign(am.accounts[1].quota, { unified7d: 0.1, unified7dReset: Date.now() + 6 * 86400000 });
  assert.equal(am.getActiveAccount(null, null, null, 'new')?.index, 1);
  am.recordSession('new', 1);
  assert.equal(am.affinityPinnedElsewhere('new', 0), true);
  am.markRateLimited(1, 600);
  assert.equal(am.affinityPinnedElsewhere('new', 0), false);
});

test('remaining counts the active Codex model bucket only for its model', () => {
  const am = new AccountManager(['a', 'b'].map(name => ({ name, provider: 'codex', type: 'oauth' })),
    1, { distributeSessions: 'remaining' });
  for (const a of am.accounts) {
    a.quota.unified7d = a.index ? 0.4 : 0.1;
    a.quota.codexModelLimits = { demo: 'premium' };
    a.quota.codexModelBuckets = { premium: { utilization: a.index ? 0.5 : 0.97, resetAt: Date.now() + 3600000 } };
  }
  assert.equal(am.previewRouteIndex('demo', 'codex'), 1);
  assert.equal(am.previewRouteIndex('other', 'codex'), 0);
});
