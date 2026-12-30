import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { unavailableLine } from '../src/status-renderer.js';

// Upstream reports its own verdict in `anthropic-ratelimit-unified-status`.
// TeamClaude stored and displayed it but never acted on it, so an operator could
// see `allowed` next to an account the proxy was refusing to use, with no way to
// tell whose decision that was (issue #166).

function oauth(name) {
  return { name, type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 };
}
const STALE_MS = 1000;
const manager = (names = ['a']) => new AccountManager(names.map(oauth), 0.98, { statusStaleMs: STALE_MS });

// Healthy local counters: nothing but the upstream signal can bar the account.
function healthy(account) {
  account.quota.unified5h = 0.1;
  account.quota.unified7d = 0.2;
  account.quota.unified7dReset = Date.now() + 3 * 24 * 3600_000;
}

test('a fresh upstream rejection takes the account out of rotation', () => {
  const am = manager();
  healthy(am.accounts[0]);
  am.updateQuota(0, { 'anthropic-ratelimit-unified-status': 'rejected' });

  assert.equal(am._isAvailable(am.accounts[0]), false);
  assert.equal(am.unavailableReason(am.accounts[0]), 'upstream-rejected');
});

test('allowed and allowed_warning do not bar anything', () => {
  for (const status of ['allowed', 'allowed_warning']) {
    const am = manager();
    healthy(am.accounts[0]);
    am.updateQuota(0, { 'anthropic-ratelimit-unified-status': status });
    assert.equal(am.unavailableReason(am.accounts[0]), null, status);
  }
});

test('a stale rejection is dropped rather than barring the account forever', () => {
  const am = manager();
  healthy(am.accounts[0]);
  am.updateQuota(0, { 'anthropic-ratelimit-unified-status': 'rejected' });
  assert.equal(am._isAvailable(am.accounts[0]), false);

  // The signal is a snapshot of one response; nothing revalidates it while the
  // account idles, so it must not outlive its window.
  am.accounts[0].quota.unifiedStatusSeenAt -= STALE_MS + 1;

  assert.equal(am._isAvailable(am.accounts[0]), true, 'local counters decide again');
  assert.equal(am.accounts[0].quota.unifiedStatus, null, 'and the stale verdict is dropped');
});

test('a rejection restored with no timestamp starts the clock, it is not trusted forever', () => {
  const am = manager();
  healthy(am.accounts[0]);
  am.accounts[0].quota.unifiedStatus = 'rejected';   // e.g. a pre-upgrade state file

  assert.equal(am._isAvailable(am.accounts[0]), false, 'trusted for one window');
  const seenAt = am.accounts[0].quota.unifiedStatusSeenAt;
  assert.ok(seenAt, 'the clock is started on first use');

  am.accounts[0].quota.unifiedStatusSeenAt = seenAt - STALE_MS - 1;
  assert.equal(am._isAvailable(am.accounts[0]), true, 'and it expires a window later');
});

test('a later response supersedes the rejection', () => {
  const am = manager();
  healthy(am.accounts[0]);
  am.updateQuota(0, { 'anthropic-ratelimit-unified-status': 'rejected' });
  assert.equal(am._isAvailable(am.accounts[0]), false);

  am.updateQuota(0, { 'anthropic-ratelimit-unified-status': 'allowed' });
  assert.equal(am._isAvailable(am.accounts[0]), true);
});

test('rotation still finds a sibling when one account is upstream-rejected', () => {
  const am = manager(['a', 'b']);
  am.accounts.forEach(healthy);
  am.updateQuota(0, { 'anthropic-ratelimit-unified-status': 'rejected' });

  const picked = am.getActiveAccount();
  assert.ok(picked, 'a rejected account must not empty the fleet');
  assert.equal(picked.name, 'b');
});

test('the reason names WHOSE decision it was', () => {
  const am = manager(['a', 'b', 'c']);
  am.accounts.forEach(healthy);
  am.updateQuota(0, { 'anthropic-ratelimit-unified-status': 'rejected' });
  am.accounts[1].quota.unified5h = 0.99;              // local threshold, upstream silent
  am.accounts[2].disabled = true;

  assert.equal(am.unavailableReason(am.accounts[0]), 'upstream-rejected');
  assert.equal(am.unavailableReason(am.accounts[1]), 'quota');
  assert.equal(am.unavailableReason(am.accounts[2]), 'disabled');
});

test('getStatus reports the reason per account', () => {
  const am = manager(['a', 'b']);
  am.accounts.forEach(healthy);
  am.updateQuota(0, { 'anthropic-ratelimit-unified-status': 'rejected' });

  const status = am.getStatus();
  assert.equal(status.accounts[0].unavailable, 'upstream-rejected');
  assert.equal(status.accounts[1].unavailable, null);
});

test('the status view spells the reason out for an operator', () => {
  const paint = { dim: s => s, yellow: s => s };
  assert.match(unavailableLine({ unavailable: 'upstream-rejected' }, paint), /upstream reports quota rejected/);
  assert.match(unavailableLine({ unavailable: 'quota' }, paint), /local switch threshold/);
  assert.equal(unavailableLine({ unavailable: null }, paint), null, 'a healthy account gets no line');
});

test('a rejection does not outlive the 5-hour window that produced it', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const am = manager();
  healthy(am.accounts[0]);
  am.accounts[0].quota.unified5hReset = Date.now() + 500;
  am.updateQuota(0, { 'anthropic-ratelimit-unified-status': 'rejected' });
  assert.equal(am._isAvailable(am.accounts[0]), false);
  // The session window rolls over while the rejection is still younger than
  // the staleness limit, so only the window's end can clear it.
  t.mock.timers.tick(501);
  assert.equal(am._isAvailable(am.accounts[0]), true, 'the rejection went with the window');
  assert.equal(am.accounts[0].quota.unifiedStatus, null);
  assert.equal(am.accounts[0].quota.unified5h, null);
});

// A rejection names the window(s) that refused it in the per-window status
// headers. The sweep ends a rejection only with a window it was about: the
// other shared window rolling over says nothing about the one still refusing.
const H = 3600_000;
const NOW = Date.UTC(2026, 10, 2, 12);
const pooled = (name, priority) => ({ name, id: name, accountUuid: name, priority,
  type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: NOW + 30 * 24 * H });
const pool = () => new AccountManager([pooled('a', 0), pooled('b', 1)], 0.98);
const healthyB = { id: 'b', accountUuid: 'b',
  quota: { unified5h: 0.1, unified5hReset: NOW + 3 * H, unified7d: 0.1, unified7dReset: NOW + 100 * H } };
const rejected = (window, resetMs) => ({
  'anthropic-ratelimit-unified-status': 'rejected',
  [`anthropic-ratelimit-unified-${window}-status`]: 'rejected',
  [`anthropic-ratelimit-unified-${window}-reset`]: String(Math.floor(resetMs / 1000)),
});

for (const [label, before, after] of [['while the request is in flight', 61_000, 61_000], ['after it is stored', 30_000, 31_000]]) {
  test(`a weekly rejection outlives a 5-hour reset that passes ${label}`, t => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = pool();
    am.restoreQuotaState([
      { id: 'a', accountUuid: 'a', quota: { unified5h: 0.5, unified5hReset: NOW + 60_000, unified7d: 0.5, unified7dReset: NOW + 72 * H } },
      healthyB,
    ]);
    t.mock.timers.tick(before);
    am.updateQuota(0, rejected('7d', NOW + 72 * H), null, 429);
    am.markRateLimited(0, 10);
    t.mock.timers.tick(after);
    assert.equal(am.accounts[0].quota.unifiedStatus, 'rejected');
    assert.equal(am.getActiveAccount()?.name, 'b');
  });
}

test('a 5-hour rejection outlives a weekly reset that passes before it', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = pool();
  am.restoreQuotaState([
    { id: 'a', accountUuid: 'a', quota: { unified5h: 0.5, unified5hReset: NOW + 3 * H, unified7d: 0.5, unified7dReset: NOW + 120_000 } },
    healthyB,
  ]);
  t.mock.timers.tick(1000);
  am.updateQuota(0, rejected('5h', NOW + 3 * H), null, 429);
  am.markRateLimited(0, 60);
  t.mock.timers.tick(119_000);
  assert.equal(am.getActiveAccount()?.name, 'b');
  assert.equal(am.accounts[0].quota.unified7d, null, 'the weekly window ended');
  assert.equal(am.accounts[0].quota.unifiedStatus, 'rejected');
});

test('a 5-hour rejection outlives the end of a weekly window whose saved reading was unreadable', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = pool();
  am.restoreQuotaState([
    { id: 'a', accountUuid: 'a', quota: { unified5h: 0.5, unified5hReset: NOW + 3 * H, unified7d: 'n/a', unified7dReset: NOW + 120_000 } },
    healthyB,
  ]);
  t.mock.timers.tick(1000);
  am.updateQuota(0, rejected('5h', NOW + 3 * H), null, 429);
  am.markRateLimited(0, 60);
  t.mock.timers.tick(119_000);
  assert.equal(am.getActiveAccount()?.name, 'b');
  assert.equal(am.accounts[0].quota.unifiedStatus, 'rejected');
});

test('a rejection attributed to both windows holds until both have ended', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = pool();
  am.restoreQuotaState([
    { id: 'a', accountUuid: 'a', quota: { unified5h: 1, unified5hReset: NOW + 60_000, unified7d: 1, unified7dReset: NOW + 72 * H } },
    healthyB,
  ]);
  am.updateQuota(0, { ...rejected('5h', NOW + 60_000), ...rejected('7d', NOW + 72 * H) }, null, 429);
  t.mock.timers.tick(61_000);
  am.refreshExpiredQuotas();
  assert.equal(am.accounts[0].quota.unifiedStatus, 'rejected', 'the weekly window still refuses');
  t.mock.timers.tick(72 * H);
  am.refreshExpiredQuotas();
  assert.equal(am.accounts[0].quota.unifiedStatus, null);
});

test('a saved weekly rejection keeps its window across a restart', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = pool();
  am.restoreQuotaState([
    { id: 'a', accountUuid: 'a', quota: { unified5h: 0.5, unified5hReset: NOW + 60_000, unified7d: 0.5, unified7dReset: NOW + 72 * H } },
    healthyB,
  ]);
  am.updateQuota(0, rejected('7d', NOW + 72 * H), null, 429);
  const restarted = pool();
  restarted.restoreQuotaState(JSON.parse(JSON.stringify(am.exportQuotaState())));
  t.mock.timers.tick(61_000);
  assert.equal(restarted.getActiveAccount()?.name, 'b');
  assert.equal(restarted.accounts[0].quota.unifiedStatus, 'rejected');
});
