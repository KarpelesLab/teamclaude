import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';

// server.js reads the absorb cap once, at load, and these tests assume its 60 s
// default: a cap from the shell at or above a test's Retry-After turns a relayed
// 429 into a real inline wait of that many seconds.
for (const prefix of ['TEAMCLAUDE_', 'TEAMROUTER_']) delete process.env[`${prefix}RATE_LIMIT_ABSORB_MAX_SECONDS`];
const { createProxyServer, exhaustedLimitHeaders, retryWait } = await import('../src/server.js');

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// Drive one request through the proxy against an upstream that always 429s with
// the given Retry-After header, and report how the request terminated.
async function runAgainstThrottlingUpstream(retryAfterHeader) {
  let upstreamHits = 0;
  const upstream = http.createServer((_req, res) => {
    upstreamHits++;
    res.writeHead(429, { 'retry-after': retryAfterHeader, 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error' } }));
  });
  const upstreamPort = await listen(upstream);

  const am = new AccountManager(
    [{ name: 'a', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 }],
    0.98,
  );
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'k' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [] }),
    });
    await res.text();
    return {
      status: res.status, upstreamHits,
      accountStatus: am.accounts[0].status,
      paused: am.accounts[0].pausedUntil != null && am.accounts[0].pausedUntil > Date.now(),
    };
  } finally {
    proxy.close();
    upstream.close();
  }
}

// Regression: a persistently rate-limited upstream must terminate (bounded
// retries), not loop forever tying up the client connection. A rate-limit 429
// does NOT rotate/throttle the account (#84) — it pauses it (so concurrent
// requests wait) and retries the same account, then surfaces a 429.
test('persistent upstream 429 terminates with a bounded number of retries', async () => {
  const { status, upstreamHits, accountStatus, paused } = await runAgainstThrottlingUpstream('1');
  assert.equal(status, 429);                                   // returns 429 instead of hanging
  assert.ok(upstreamHits >= 1 && upstreamHits <= 4, `expected bounded retries, got ${upstreamHits}`);
  assert.equal(accountStatus, 'active');                       // NOT throttled — no rotation on a rate-limit 429
  assert.ok(paused, 'account should be paused, so concurrent requests wait');
});

// A negative (or otherwise out-of-range) Retry-After must not bypass the cap:
// it would make setTimeout return immediately (and previously mark the account
// rate-limited in the past, reactivating it instantly).
test('negative Retry-After is clamped and still terminates', async () => {
  const { status, upstreamHits, accountStatus, paused } = await runAgainstThrottlingUpstream('-1');
  assert.equal(status, 429);
  assert.ok(upstreamHits >= 1 && upstreamHits <= 4, `expected bounded retries, got ${upstreamHits}`);
  assert.equal(accountStatus, 'active');
  assert.ok(paused);
});

test('long upstream Retry-After is surfaced without sleeping in client request', async () => {
  let upstreamHits = 0;
  const upstream = http.createServer((_req, res) => {
    upstreamHits++;
    res.writeHead(429, { 'retry-after': '300', 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error' } }));
  });
  const upstreamPort = await listen(upstream);

  const am = new AccountManager(
    [{ name: 'a', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 }],
    0.98,
  );
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'k' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
  });
  const proxyPort = await listen(proxy);

  try {
    // The bound is the 300 s retry window the proxy must NOT sleep through,
    // not a measure of speed: a signal at a fraction of that window fails a
    // proxy that absorbed it and nothing that merely ran on a busy machine.
    const started = Date.now();
    let res;
    try {
      res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'x', messages: [] }),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (err) {
      assert.fail(`request should return 429 without waiting out the retry window, got ${err.name}`);
    }

    await res.text();
    assert.equal(res.status, 429);
    assert.equal(upstreamHits, 1, 'long Retry-After should not be retried inline');
    assert.ok(Date.now() - started < 150_000, 'request should not sleep for upstream retry window');
    assert.equal(am.accounts[0].status, 'active', 'rate-limit 429 must not throttle/rotate the account');
    assert.ok(am.accounts[0].pausedUntil > Date.now(), 'account should be paused so concurrent requests wait');
  } finally {
    proxy.close();
    upstream.close();
  }
});

// A rate-limit 429 (no quota-rejected status) must NOT rotate to another
// account — every retry stays on the same one (#84: rotating just moves the
// burst and drops the KV cache).
test('a rate-limit 429 rotates at most once, never into a carousel', async () => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    res.writeHead(429, { 'retry-after': '1', 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error' } }));
  });
  const upstreamPort = await listen(upstream);

  const am = new AccountManager([
    { name: 'a', type: 'oauth', accessToken: 't-a', refreshToken: 'r', expiresAt: Date.now() + 3600_000 },
    { name: 'b', type: 'oauth', accessToken: 't-b', refreshToken: 'r', expiresAt: Date.now() + 3600_000 },
  ], 0.98);
  const proxy = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: `http://127.0.0.1:${upstreamPort}` });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [] }),
    });
    await res.text();
    assert.equal(res.status, 429);
    // The invariant changed deliberately. #84 argued that rotating on a
    // rate-limit 429 moves the burst and discards the KV cache, and this test
    // used to assert no rotation at all. That was too strong: it also stalled a
    // fleet whose sibling was idle, which is what #137, #165 and #156 reported.
    //
    // What has to hold now is the bounded version — ONE hop, not a walk of the
    // fleet. When the second account is throttled too the limit is scoped to
    // the egress IP, not the accounts, so continuing would pay a cold cache per
    // attempt to learn nothing.
    // One hop means two DISTINCT accounts. The attempt count is higher than two
    // on purpose: this upstream answers `retry-after: 1`, inside the inline
    // absorb cap, so after the hop the same-account wait-and-retry still runs —
    // pre-existing behaviour that the hop does not replace. What must not happen
    // is a third account being drawn in.
    const accounts = new Set(seen);
    assert.equal(accounts.size, 2, `expected one hop, saw ${accounts.size} accounts`);
    // Still no throttling: a rate-limit 429 is not quota exhaustion, so neither
    // account is marked, and both stay selectable once their pause lapses.
    assert.equal(am.accounts[0].status, 'active', 'a rate limit must not throttle the account');
    assert.equal(am.accounts[1].status, 'active');
  } finally {
    proxy.close();
    upstream.close();
  }
});

// A quota-rejection 429 (unified status "rejected") is durable exhaustion, so it
// DOES rotate — account a is throttled and the request succeeds on account b.
test('a quota-rejection 429 rotates to the next account', async () => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    if (req.headers.authorization === 'Bearer t-a') {
      res.writeHead(429, {
        'retry-after': '60',
        'anthropic-ratelimit-unified-5h-status': 'rejected',
        'content-type': 'application/json',
      });
      res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error' } }));
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'message', role: 'assistant', content: [] }));
    }
  });
  const upstreamPort = await listen(upstream);

  const am = new AccountManager([
    { name: 'a', type: 'oauth', accessToken: 't-a', refreshToken: 'r', expiresAt: Date.now() + 3600_000 },
    { name: 'b', type: 'oauth', accessToken: 't-b', refreshToken: 'r', expiresAt: Date.now() + 3600_000 },
  ], 0.98);
  const proxy = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: `http://127.0.0.1:${upstreamPort}` });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [] }),
    });
    await res.text();
    assert.equal(res.status, 200, 'should succeed on the second account');
    assert.equal(am.accounts[0].status, 'throttled', 'exhausted account is throttled (rotated away)');
    assert.ok(seen.includes('Bearer t-b'), 'request rotated to account b');
  } finally {
    proxy.close();
    upstream.close();
  }
});

test('temporarily exhausted fleet waits and retries instead of surfacing synthetic 429', async () => {
  let upstreamHits = 0;
  const upstream = http.createServer((_req, res) => {
    upstreamHits++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'message', role: 'assistant', content: [] }));
  });
  const upstreamPort = await listen(upstream);

  const am = new AccountManager(
    [{ name: 'a', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 }],
    0.98,
  );
  am.markRateLimited(0, 1);

  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'k' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
  });
  const proxyPort = await listen(proxy);

  try {
    const started = Date.now();
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [] }),
    });
    const text = await res.text();

    assert.equal(res.status, 200, text);
    assert.equal(upstreamHits, 1, 'request should reach upstream after throttle expires');
    assert.ok(Date.now() - started >= 900, 'request should wait for retry window');
  } finally {
    proxy.close();
    upstream.close();
  }
});

// Regression for #46: a stale/poisoned cached quota (e.g. 0.98 from before a
// plan upgrade, with a reset still in the future) must NOT pin the proxy in a
// permanent synthetic 429. The next request should probe upstream, succeed, and
// refresh the cached quota — rather than refusing locally without any call.
test('stale over-threshold quota is re-probed, not refused forever', async () => {
  let upstreamHits = 0;
  const upstream = http.createServer((_req, res) => {
    upstreamHits++;
    res.writeHead(200, {
      'content-type': 'application/json',
      // Real headroom: the upgraded account is nowhere near its limit.
      'anthropic-ratelimit-unified-7d-utilization': '0.10',
    });
    res.end(JSON.stringify({ type: 'message', role: 'assistant', content: [] }));
  });
  const upstreamPort = await listen(upstream);

  const am = new AccountManager(
    [{ name: 'a', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 }],
    0.98,
  );
  // Simulate restoring a poisoned snapshot from teamclaude.state.json.
  am.restoreQuotaState([
    { name: 'a', quota: { unified7d: 0.98, unified7dReset: Date.now() + 7 * 24 * 3600_000 } },
  ]);

  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'k' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
  });
  const proxyPort = await listen(proxy);

  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [] }),
    });
    await res.text();
    assert.equal(res.status, 200, 'request should be proxied, not refused with a synthetic 429');
    assert.equal(upstreamHits, 1, 'a real upstream probe should have been made');
    assert.equal(am.accounts[0].quota.unified7d, 0.10, 'cached quota should be refreshed from the probe');
  } finally {
    proxy.close();
    upstream.close();
  }
});

// ── the all-exhausted refusal says it is pool exhaustion ──────
//
// Both the synthetic refusal and an upstream rate limit reach the client as
// `rate_limit_error`, so a client that wants to tell them apart has to read the
// message. `details.error_code` is the machine-readable answer: `pool_exhausted`
// on the proxy's own refusal, with the retry-after it sent and `resets_at` set
// only to a real reset clock. A fleet with nothing eligible at all is
// `no_eligible_account`, a configuration problem rather than exhaustion. The
// upstream's 429 is relayed without details.

/**
 * Drive one request through a proxy whose upstream counts its hits and answers
 * `upstreamStatus`. Returns the response, the account manager, the bracket of
 * local time the request was made in, and account a's hold as upstream received
 * the request.
 */
async function requestThroughProxy({ setup, upstreamStatus = 200, upstreamRetryAfter = null, signal = undefined }) {
  let upstreamHits = 0;
  /** @type {{ status: string, rateLimitedUntil: number|null }|null} */
  let holdAtUpstream = null;
  const upstream = http.createServer((_req, res) => {
    upstreamHits++;
    holdAtUpstream = { status: am.accounts[0].status, rateLimitedUntil: am.accounts[0].rateLimitedUntil };
    const headers = { 'content-type': 'application/json' };
    if (upstreamRetryAfter != null) headers['retry-after'] = upstreamRetryAfter;
    res.writeHead(upstreamStatus, headers);
    res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error' } }));
  });
  const upstreamPort = await listen(upstream);

  const am = new AccountManager(
    [{ name: 'a', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 }],
    0.98,
  );
  /** @type {http.Server|undefined} */
  let proxy;

  try {
    setup(am);
    proxy = createProxyServer(am, {
      proxy: { apiKey: 'k' },
      upstream: `http://127.0.0.1:${upstreamPort}`,
    });
    const proxyPort = await listen(proxy);
    const before = Date.now();
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-opus-5', messages: [] }),
      signal,
    });
    const body = await res.json();
    const after = Date.now();
    return { res, body, am, before, after, upstreamHits, holdAtUpstream };
  } finally {
    proxy?.close();
    upstream.close();
  }
}

test('an all-exhausted refusal carries error_code pool_exhausted, the retry-after it sent, and the real reset', async () => {
  const { res, body, am, upstreamHits } = await requestThroughProxy({
    // Throttled for five minutes: nothing is servable and the proxy refuses
    // locally, so the upstream must never be reached.
    setup: m => m.markRateLimited(0, 300),
  });

  assert.equal(res.status, 429);
  assert.equal(upstreamHits, 0, 'the refusal is synthetic: no upstream attempt');
  const details = body.error.details;
  assert.equal(details.error_code, 'pool_exhausted');
  assert.ok(Number.isInteger(details.retry_after_seconds) && details.retry_after_seconds > 0);
  assert.equal(res.headers.get('retry-after'), String(details.retry_after_seconds),
    'the header and the body name the same wait');

  // resets_at is the account's own reset clock, not a figure derived from the
  // retry-after: the two match to the millisecond, with no clock tolerance.
  assert.equal(details.resets_at, new Date(am.accounts[0].rateLimitedUntil).toISOString());
});

test('the all-exhausted refusal keeps its type and message', async () => {
  const { body } = await requestThroughProxy({ setup: m => m.markRateLimited(0, 300) });

  assert.equal(body.type, 'error');
  assert.equal(body.error.type, 'rate_limit_error', 'Claude Code keys its retry behaviour on this');
  assert.match(body.error.message, /^No account can serve this request for claude-opus-5: all 1 account/);
  assert.match(body.error.message, /at their quota or rate limit\./);
});

test('an eligible account with no reset clock is pool_exhausted with resets_at null', async () => {
  // A dead credential: the wait falls back to the untimed interval, and no
  // reset exists to name. A downstream system must not read that 60s as a reset.
  const { res, body, upstreamHits } = await requestThroughProxy({
    setup: m => { m.accounts[0].status = 'error'; },
  });

  assert.equal(res.status, 429);
  assert.equal(upstreamHits, 0);
  const details = body.error.details;
  assert.equal(details.error_code, 'pool_exhausted');
  assert.equal(details.resets_at, null, 'an untimed wait is not a reset');
  assert.equal(details.retry_after_seconds, Number(res.headers.get('retry-after')));
});

// ── the all-exhausted refusal states a usage limit only when it is one ──────
//
// Claude Code reads a usage limit's reset off the unified headers, and only
// reports one (with `resetsAt`) when `representative-claim` is present. Without
// them a host that resumes a turn at the reset never learns when that is. With
// them on a pool that is not at a usage limit, Claude Code tells the user they
// hit one. So they go out only when a usage window is what holds the pool, and
// name that window.

const UNIFIED_HEADERS = ['status', 'reset', 'representative-claim']
  .map(h => `anthropic-ratelimit-unified-${h}`);

/** @param {Response} res */
function unifiedHeaders(res) {
  return Object.fromEntries(UNIFIED_HEADERS.map(h => [h, res.headers.get(h)]));
}

test('a spent 5-hour window is stated as a usage limit, at the hold its rejection armed', async () => {
  // The shape a real rejection leaves: the window is recorded spent, and the
  // 429 hold armed from upstream's retry-after lifts a moment after it, since
  // that retry-after was counted from when the response arrived.
  const { res, body, am, upstreamHits } = await requestThroughProxy({
    setup: m => {
      Object.assign(m.accounts[0].quota, { unified5h: 1, unified5hReset: Date.now() + 298_000, unified7d: 0.2 });
      m.markRateLimited(0, 300);
    },
  });

  assert.equal(res.status, 429);
  assert.equal(upstreamHits, 0);
  assert.equal(res.headers.get('anthropic-ratelimit-unified-status'), 'rejected');
  assert.equal(res.headers.get('anthropic-ratelimit-unified-representative-claim'), 'five_hour');
  // The reset named is when the account frees, the later of the two.
  assert.equal(body.error.details.resets_at, new Date(am.accounts[0].rateLimitedUntil).toISOString());
  assert.equal(Number(res.headers.get('anthropic-ratelimit-unified-reset')),
    Math.ceil(Date.parse(body.error.details.resets_at) / 1000),
    'the header names the reset the body does, in epoch seconds');
});

test('a spent weekly window past its rejection\'s hour-long hold is stated as seven_day', async () => {
  const weeklyReset = Date.now() + 3 * 86400_000;
  const { res, body } = await requestThroughProxy({
    setup: m => {
      Object.assign(m.accounts[0].quota, { unified5h: 0.3, unified7d: 1, unified7dReset: weeklyReset });
      m.markRateLimited(0, 3600);
    },
  });

  assert.equal(res.status, 429);
  assert.equal(res.headers.get('anthropic-ratelimit-unified-representative-claim'), 'seven_day');
  assert.equal(res.headers.get('anthropic-ratelimit-unified-reset'), String(Math.ceil(weeklyReset / 1000)));
  assert.equal(body.error.details.resets_at, new Date(weeklyReset).toISOString());
});

test('a pool held by a 429 pause or an entitlement denial states no usage limit, and still names its wait', async () => {
  for (const [label, setup, until] of /** @type {const} */ ([
    ['429 pause', (/** @type {any} */ m) => m.markRateLimited(0, 300), (/** @type {any} */ a) => a.rateLimitedUntil],
    ['entitlement denial', (/** @type {any} */ m) => m.markEntitlementDenied(0, { seconds: 600 }), (/** @type {any} */ a) => a.entitlementDeniedUntil],
  ])) {
    const { res, body, am, upstreamHits } = await requestThroughProxy({ setup });
    assert.equal(res.status, 429, label);
    assert.equal(upstreamHits, 0, label);
    assert.deepEqual(unifiedHeaders(res), Object.fromEntries(UNIFIED_HEADERS.map(h => [h, null])), `${label}: not a usage limit`);
    assert.equal(body.error.details.error_code, 'pool_exhausted', label);
    assert.equal(body.error.details.resets_at, new Date(until(am.accounts[0])).toISOString(), `${label}: the wait is still named`);
  }
});

test('an untimed wait or no eligible account states no usage-limit reset', async () => {
  for (const setup of [
    (/** @type {any} */ m) => { m.accounts[0].status = 'error'; },
    (/** @type {any} */ m) => { m.accounts[0].disabled = true; },
  ]) {
    const { res } = await requestThroughProxy({ setup });
    assert.equal(res.status, 429);
    assert.deepEqual(unifiedHeaders(res), Object.fromEntries(UNIFIED_HEADERS.map(h => [h, null])));
  }
});

test('the window is read off the bucket that is spent, not off how long the wait is', () => {
  const am = new AccountManager(
    [{ name: 'a', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 }],
    0.98,
  );
  // A weekly bucket at its threshold that rolls in two hours.
  const resetAt = Date.now() + 2 * 3600_000;
  Object.assign(am.accounts[0].quota, { unified5h: 0.2, unified7d: 1, unified7dReset: resetAt });
  const wait = retryWait(am, am.accounts, 'claude-opus-5');
  assert.equal(wait.resetAt, resetAt);
  assert.equal(wait.window, 'seven_day');

  // And a spent session window, for symmetry, is the session window.
  Object.assign(am.accounts[0].quota, { unified5h: 1, unified5hReset: resetAt, unified7d: 0.2 });
  assert.equal(retryWait(am, am.accounts, 'claude-opus-5').window, 'five_hour');
});

test('a spent window outlasted by a longer hold of another kind is not the reason', () => {
  const am = new AccountManager(
    [{ name: 'a', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 }],
    0.98,
  );
  Object.assign(am.accounts[0].quota, { unified5h: 1, unified5hReset: Date.now() + 3600_000 });
  am.markEntitlementDenied(0, { seconds: 3 * 3600 });

  const wait = retryWait(am, am.accounts, 'claude-opus-5');
  assert.equal(wait.resetAt, am.accounts[0].entitlementDeniedUntil, 'the account frees when the denial lifts');
  assert.equal(wait.window, null, 'and that is not a usage limit');
  assert.deepEqual(exhaustedLimitHeaders(wait.resetAt, wait.window), {});
});

test('the soonest account decides, window or not', () => {
  const am = new AccountManager(
    ['a', 'b'].map(name => ({ name, type: 'oauth', accessToken: 't-' + name, refreshToken: 'r', expiresAt: Date.now() + 3600_000 })),
    0.98,
  );
  // a: a spent session window, 20 minutes out. b: a 5-minute 429 pause. The
  // pool is back in five minutes, through b, and that is no usage limit.
  Object.assign(am.accounts[0].quota, { unified5h: 1, unified5hReset: Date.now() + 20 * 60_000 });
  am.markRateLimited(1, 300);
  assert.equal(retryWait(am, am.accounts, 'claude-opus-5').window, null);

  // b's pause outlasting a's window: a frees first, on its window.
  am.markRateLimited(1, 3600);
  assert.equal(retryWait(am, am.accounts, 'claude-opus-5').window, 'five_hour');
});

test('a Codex request is never sent the Anthropic usage-limit headers', async () => {
  const upstream = http.createServer((_req, res) => { res.writeHead(500); res.end(); });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager([{
    name: 'c', type: 'oauth', provider: 'codex', accountId: 'acct-c',
    accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000,
    upstream: `http://127.0.0.1:${upstreamPort}`,
  }], 0.98);
  Object.assign(am.accounts[0].quota, { unified5h: 1, unified5hReset: Date.now() + 298_000 });
  am.markRateLimited(0, 300);
  const proxy = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: `http://127.0.0.1:${upstreamPort}` });
  try {
    const proxyPort = await listen(proxy);
    const res = await fetch(`http://127.0.0.1:${proxyPort}/backend-api/codex/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.6-sol', input: [], stream: true }),
    });
    const body = await res.json();
    assert.equal(res.status, 429);
    assert.equal(body.error.details.error_code, 'pool_exhausted');
    assert.ok(body.error.details.resets_at, 'the wait is still named in the body');
    assert.deepEqual(unifiedHeaders(res), Object.fromEntries(UNIFIED_HEADERS.map(h => [h, null])));
  } finally {
    proxy.close();
    upstream.close();
  }
});

test('exhaustedLimitHeaders states a window it is given, and nothing else', () => {
  const now = 1_000_000_000_000;
  assert.deepEqual(exhaustedLimitHeaders(now + 60_000, null, now), {}, 'no window, no usage limit');
  assert.deepEqual(exhaustedLimitHeaders(null, 'five_hour', now), {});
  assert.deepEqual(exhaustedLimitHeaders(now - 1, 'five_hour', now), {}, 'a lapsed reset is not stated');
  assert.deepEqual(exhaustedLimitHeaders(now + 3 * 86400_000 + 500, 'seven_day', now), {
    'anthropic-ratelimit-unified-status': 'rejected',
    'anthropic-ratelimit-unified-reset': String(Math.ceil((now + 3 * 86400_000 + 500) / 1000)),
    'anthropic-ratelimit-unified-representative-claim': 'seven_day',
  });
});

test('no eligible account is no_eligible_account with resets_at null, since it is a configuration problem', async () => {
  const { res, body, upstreamHits } = await requestThroughProxy({
    setup: m => { m.accounts[0].disabled = true; },
  });

  assert.equal(res.status, 429);
  assert.equal(upstreamHits, 0);
  assert.equal(body.error.type, 'rate_limit_error');
  assert.match(body.error.message, /every account eligible for it is disabled/);
  const details = body.error.details;
  assert.equal(details.error_code, 'no_eligible_account');
  assert.equal(details.resets_at, null, 'nothing will reset');
  assert.equal(details.retry_after_seconds, Number(res.headers.get('retry-after')));
});

test('an upstream 429 relayed to the client does not claim pool exhaustion', async () => {
  const { res, body, upstreamHits } = await requestThroughProxy({
    setup: () => {},
    upstreamStatus: 429,
    upstreamRetryAfter: '300',
  });

  assert.equal(res.status, 429);
  assert.equal(upstreamHits, 1, 'a long upstream retry-after is relayed, not retried inline');
  assert.equal(body.error.type, 'rate_limit_error');
  assert.equal(body.error.details, undefined, 'only the proxy\'s own refusal carries details');
});

// ── the hold a 429 leaves on the account ──────

const OPUS = 'claude-opus-5';
const FABLE = 'claude-fable-5';

/**
 * Send one `model` request to a two-account fleet whose upstream answers account
 * a with a 429 carrying `headers` and account b with a 200. Returns the response
 * status, the accounts upstream saw, every markRateLimited call, and account a's
 * hold state when b's request reached upstream. Both servers close when `t`
 * ends, so a failure before or during the request leaks neither.
 */
async function rejectOnFirstAccount(t, headers, { setup = () => {}, model = OPUS } = {}) {
  const seen = [];
  let holdAtRetry = null;
  const upstream = http.createServer((req, res) => {
    req.resume();
    seen.push(req.headers.authorization);
    if (req.headers.authorization === 'Bearer t-a') {
      res.writeHead(429, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error' } }));
    } else {
      holdAtRetry = { status: am.accounts[0].status, rateLimitedUntil: am.accounts[0].rateLimitedUntil };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'message', role: 'assistant', content: [] }));
    }
  });
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const upstreamPort = await listen(upstream);

  const am = new AccountManager([
    { name: 'a', type: 'oauth', accessToken: 't-a', refreshToken: 'r', expiresAt: Date.now() + 3600_000 },
    { name: 'b', type: 'oauth', accessToken: 't-b', refreshToken: 'r', expiresAt: Date.now() + 3600_000 },
  ], 0.98);
  setup(am);
  const holds = t.mock.method(am, 'markRateLimited');
  const proxy = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: `http://127.0.0.1:${upstreamPort}` });
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const proxyPort = await listen(proxy);

  const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [] }), signal: t.signal,
  });
  await res.text();
  return { status: res.status, seen, am, holdAtRetry, holds: holds.mock.calls.map(c => c.arguments) };
}

// A quota rejection holds the account for its Retry-After, clamped to [1 s, 1 h]:
// a hold armed at or before now would hand the spent account straight back, and
// one past an hour would last longer than the revalidation the hold relies on.
// The clock is frozen so a 1-second hold cannot lapse before it is read.
test('a quota-rejection 429 holds the account for its clamped Retry-After, and a Fable one holds nothing', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const [status, retryAfter, hold] of [
    ['5h', '120', 120],
    ['5h', '7200', 3600],
    ['7d', '0', 1],
    ['7d', '-5', 1],
  ]) {
    const r = await rejectOnFirstAccount(t, {
      'retry-after': retryAfter, [`anthropic-ratelimit-unified-${status}-status`]: 'rejected',
    });
    const label = `${status} rejected, retry-after ${retryAfter}`;
    assert.equal(r.status, 200, `${label}: served by account b`);
    assert.deepEqual(r.seen, ['Bearer t-a', 'Bearer t-b'], label);
    assert.deepEqual(r.holds, [[0, hold]], label);
    // Set before the retry is sent, so requests arriving meanwhile skip a.
    assert.deepEqual(r.holdAtRetry, { status: 'throttled', rateLimitedUntil: Date.now() + hold * 1000 }, label);
    assert.equal(r.am.accounts[0].status, 'throttled', label);
    assert.equal(r.am.accounts[0].rateLimitedUntil, Date.now() + hold * 1000, label);
  }

  // A Fable-only rejection holds and pauses nothing: the account still serves
  // every other model, and its recorded Fable reading bars it from Fable.
  const r = await rejectOnFirstAccount(t, {
    'retry-after': '60',
    'anthropic-ratelimit-unified-status': 'rejected',
    'anthropic-ratelimit-unified-5h-status': 'allowed',
    'anthropic-ratelimit-unified-7d-status': 'allowed',
    'anthropic-ratelimit-unified-7d_oi-status': 'rejected',
    'anthropic-ratelimit-unified-7d_oi-utilization': '1.0',
    'anthropic-ratelimit-unified-7d_oi-reset': String(Math.floor(Date.now() / 1000) + 86400),
  }, { model: FABLE });
  const a = r.am.accounts[0];
  assert.equal(r.status, 200, 'Fable rejected: served by account b');
  assert.deepEqual(r.seen, ['Bearer t-a', 'Bearer t-b']);
  assert.deepEqual(r.holds, []);
  assert.deepEqual({ status: a.status, rateLimitedUntil: a.rateLimitedUntil, paused: r.am.isPaused(0) },
    { status: 'active', rateLimitedUntil: null, paused: false });
  assert.equal(r.am.unavailableReason(a, OPUS), null, 'a still serves Opus');
  assert.equal(r.am.unavailableReason(a, FABLE), 'quota', 'a is barred from Fable');
});

// The hop skips a sibling inside its own 429 pause: selection still offers a
// paused account, and sending the request there only meets the same limit.
test('a rate-limit 429 does not hop onto a paused sibling', async (t) => {
  // The frozen clock keeps the pause from lapsing before the hop reads it; the admit
  // spy ends the pause if the hop admits b, so a broken hop is served, not hung.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const r = await rejectOnFirstAccount(t, { 'retry-after': '300' }, {
    setup: am => {
      am.pauseAccount(1, 5);
      const admit = am.admit.bind(am);
      t.mock.method(am, 'admit', (/** @type {number} */ index, /** @type {() => boolean} */ isAborted) => {
        if (index === 1) t.mock.timers.tick(5_000);
        return admit(index, isAborted);
      });
    },
  });
  assert.equal(r.status, 429);
  assert.deepEqual(r.seen, ['Bearer t-a']);
  assert.deepEqual(r.holds, []);
});

// Any non-429 answer proves the hold no longer binds. Without the clear, a
// revalidation probe that succeeds would leave its account held for the hour.
test('a successful revalidation probe clears the rate-limit hold', async (t) => {
  let until = null;
  const { res, am, upstreamHits, holdAtUpstream } = await requestThroughProxy({
    setup: m => {
      m.markRateLimited(0, 3600);
      m.accounts[0].throttledAt = Date.now() - m.throttleProbeFloorMs - 1;
      until = m.accounts[0].rateLimitedUntil;
    },
    signal: t.signal,
  });
  assert.equal(res.status, 200);
  assert.equal(upstreamHits, 1);
  // Cleared on the probe's answer, not on its dispatch: until then other requests
  // must still see the account held.
  assert.deepEqual(holdAtUpstream, { status: 'throttled', rateLimitedUntil: until });
  assert.equal(am.accounts[0].status, 'active');
  assert.equal(am.accounts[0].rateLimitedUntil, null);
});
