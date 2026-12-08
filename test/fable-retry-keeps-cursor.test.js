import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';

function oauth(name, extra = {}) {
  return { name, type: 'oauth', accessToken: 't-' + name, refreshToken: 'r', expiresAt: Date.now() + 3600_000, ...extra };
}

const OPUS = 'claude-opus-4-6';
const FABLE = 'claude-fable-5';

function fleet() {
  const am = new AccountManager([oauth('main'), oauth('spare')], 0.98);
  for (const a of am.accounts) {
    a.quota.unified5h = 0.1;
    a.quota.unified7d = 0.2;
    a.quota.unified5hReset = Date.now() + 3600_000;
    a.quota.unified7dReset = Date.now() + 5 * 86400_000;
  }
  return am;
}

test('a Fable 429 retried off the current account diverts Fable alone, the cursor stays', () => {
  const am = fleet();
  const main = am.accounts[0];
  assert.equal(am.getActiveAccount(null, FABLE), main, 'Fable first lands on main (its Fable bucket is unknown)');

  // Upstream refuses the Fable request: 7d_oi spent, shared buckets allowed.
  am.updateQuota(main.index, {
    'anthropic-ratelimit-unified-status': 'rejected',
    'anthropic-ratelimit-unified-5h-status': 'allowed',
    'anthropic-ratelimit-unified-7d-status': 'allowed',
    'anthropic-ratelimit-unified-7d_oi-status': 'rejected',
    'anthropic-ratelimit-unified-7d_oi-utilization': '1.0',
    'anthropic-ratelimit-unified-7d_oi-reset': String(Math.floor(Date.now() / 1000) + 86400),
  }, FABLE, 429);

  // server.js retries with the refused account in the request's tried set.
  const retry = am.getActiveAccount(new Set([main.index]), FABLE);
  assert.equal(retry.name, 'spare', 'the Fable retry goes to the spare account');
  assert.equal(am.currentIndex, main.index, 'the global cursor stays on main');
  assert.equal(am.getActiveAccount(null, OPUS), main, 'Opus traffic stays on main');
  assert.equal(am.getActiveAccount(null, FABLE).name, 'spare', 'later Fable requests keep the diversion');
});

test('a transport-error retry off the current account still moves the cursor', () => {
  const am = fleet();
  const main = am.accounts[0];
  assert.equal(am.getActiveAccount(null, OPUS), main);
  // Excluded for a reason that is not model-scoped: the account still reads as
  // able to serve Opus, so this is not a per-family diversion.
  const retry = am.getActiveAccount(new Set([main.index]), OPUS);
  assert.equal(retry.name, 'spare');
});

test('a Fable request that ends on the exhausted-fleet probe does not move the cursor', () => {
  const am = fleet();
  const [main, spare] = am.accounts;
  main.quota.unified7dFable = 1.0;
  main.quota.unified7dFableSeenAt = Date.now();
  // Spare is held by a rate limit, long enough ago to be probed.
  spare.status = 'throttled';
  spare.rateLimitedUntil = Date.now() + 600_000;
  spare.throttledAt = 0;
  const picked = am.getActiveAccount(null, FABLE);
  assert.equal(picked?.name, 'spare', 'Fable probes the throttled spare');
  assert.equal(am.currentIndex, main.index, 'the cursor stays on main');
  assert.equal(am.getActiveAccount(null, OPUS), main, 'Opus traffic stays on main');
});
