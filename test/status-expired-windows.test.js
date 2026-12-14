import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import * as qt from '../test-helpers/quota-table.js';

// getStatus copied each account's quota verbatim and nothing on the read path
// swept expired windows, so an idle server reported a window whose reset had
// passed at its old percentage with a timestamp in the past — to `status
// --json`, to anything scripted against /teamclaude/status, and to the attached
// TUI, whose own refresh is a no-op because it trusts the server to do this
// (#237).

const HOUR = 3600_000;
const acct = (name) => ({ name, type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + HOUR });

function withExpiredSession() {
  const am = new AccountManager([acct('a'), acct('b')], 0.98);
  const q = am.accounts[0].quota;
  q.unified5h = 0.97;
  q.unified5hReset = Date.now() - HOUR;      // already rolled
  return am;
}

test('getStatus does not report a window whose reset has passed', () => {
  const am = withExpiredSession();
  const status = am.getStatus();
  const a = status.accounts.find(x => x.name === 'a');
  assert.notEqual(a.quota.unified5h, 0.97, 'the expired window was reported at its old percentage');
  assert.ok(a.quota.unified5hReset == null || a.quota.unified5hReset > Date.now(),
    'a reset timestamp in the past was reported as current');
});

test('a live window is left alone', () => {
  const am = new AccountManager([acct('a')], 0.98);
  const q = am.accounts[0].quota;
  q.unified5h = 0.42;
  q.unified5hReset = Date.now() + HOUR;
  const status = am.getStatus();
  assert.equal(status.accounts[0].quota.unified5h, 0.42);
});

// The part that makes this safe: reading status must not rotate the fleet.
// refreshExpiredQuotas() also runs _switchOnSessionReset, so wiring that into
// getStatus would let a polling dashboard drive routing.
test('reading status never moves the current account', () => {
  const am = withExpiredSession();
  // Give the current account a later weekly reset than the other, which is the
  // shape _switchOnSessionReset acts on.
  am.accounts[0].quota.unified7dReset = Date.now() + 6 * 24 * HOUR;
  am.accounts[1].quota.unified7dReset = Date.now() + HOUR;
  am.accounts[1].quota.unified7d = 0.1;
  const before = am.currentIndex;

  for (let i = 0; i < 5; i++) am.getStatus();

  assert.equal(am.currentIndex, before, 'a status read rotated the fleet');
});

test('sweepExpiredQuotas clears without switching; refreshExpiredQuotas may switch', () => {
  const am = withExpiredSession();
  am.sweepExpiredQuotas();
  assert.notEqual(am.accounts[0].quota.unified5h, 0.97);
  // The mutating form still exists for the request path.
  assert.equal(typeof am.refreshExpiredQuotas, 'function');
});

// A window is cleared at its reset (docs/quota.md#how-quota-is-observed),
// Tok/Req when theirs passes (docs/quota.md#prepaid-api-credit); a spent family
// reading is dropped after 30 minutes
// (docs/quota.md#revalidating-a-spent-family-bucket) unless it is at its cap,
// which holds it to its reset or, with none known, for a week
// (docs/quota.md#per-account-usage-caps).
test('the expiry sweep: stored fields at and around each clearing time', (t) => {
  const R = qt.NOW + qt.HOUR;
  const at = (/** @type {string} */ row, /** @type {object} */ quota, /** @type {object} */ before, /** @type {object} */ after, extra = {}) => [
    { row: `${row}, 1 ms before`, quota, at: R - qt.NOW - 1, want: before, ...extra },
    { row: `${row}, at`, quota, at: R - qt.NOW, want: after, ...extra },
    { row: `${row}, 1 ms after`, quota, at: R - qt.NOW + 1, want: after, ...extra },
  ];
  const stale = qt.STALE_MS;
  const week = 7 * qt.DAY;
  const capped = { ...qt.oauth, maxUsage: { unified7dFable: 1 } };
  const apikey = { name: 'k', type: 'apikey', apiKey: 'sk-test' };
  qt.quotaTable(t, {
    config: qt.oauth,
    read: am => am.sweepExpiredQuotas(),
    rows: [
      ...at('5-hour reading', { unified5h: 0.5, unified5hReset: R, sessionWindowStated: true },
        { unified5h: 0.5, unified5hReset: R, sessionReset: false },
        { unified5h: null, unified5hReset: null, sessionReset: true }),
      // Seen recently, so the verdict's own staleness cannot clear it here.
      ...at('5-hour reset with no reading', { unified5h: null, unified5hReset: R, unifiedStatus: 'rejected', unifiedStatusSeenAt: R - 60_000 },
        { unifiedStatus: 'rejected', sessionReset: false },
        { unifiedStatus: 'rejected', sessionReset: false }),
      ...at('weekly reading', { unified7d: 0.5, unified7dReset: R },
        { unified7d: 0.5, unified7dReset: R }, { unified7d: null, unified7dReset: null }),
      ...at('Sonnet weekly reading', { unified7dSonnet: 0.5, unified7dSonnetReset: R, unified7dSonnetSeenAt: qt.NOW },
        { unified7dSonnet: 0.5, unified7dSonnetReset: R }, { unified7dSonnet: null, unified7dSonnetReset: null, unified7dSonnetSeenAt: null }),
      ...at('Fable weekly reading', { unified7dFable: 0.5, unified7dFableReset: R, unified7dFableSeenAt: qt.NOW },
        { unified7dFable: 0.5, unified7dFableReset: R }, { unified7dFable: null, unified7dFableReset: null, unified7dFableSeenAt: null }),
      ...at('learned scoped weekly reading', { scopedWeekly: { mythos: { utilization: 0.5, resetAt: R } } },
        { scopedWeekly: { mythos: { utilization: 0.5, resetAt: R } } }, { scopedWeekly: {} }),
      ...at('API-key Tok/Req', { tokensRemaining: 10, tokensLimit: 100, requestsRemaining: 1, requestsLimit: 5, resetsAt: new Date(R).toISOString() },
        { tokensRemaining: 10, tokensLimit: 100, requestsRemaining: 1, requestsLimit: 5 },
        { tokensRemaining: null, tokensLimit: null, requestsRemaining: null, requestsLimit: null, resetsAt: null },
        { config: apikey }),
      { row: 'spent family reading, 1 ms before stale', quota: { unified7dFable: 0.99, unified7dFableReset: qt.NOW + qt.DAY, unified7dFableSeenAt: qt.NOW },
        at: stale - 1, want: { unified7dFable: 0.99 } },
      { row: 'spent family reading, at stale', quota: { unified7dFable: 0.99, unified7dFableReset: qt.NOW + qt.DAY, unified7dFableSeenAt: qt.NOW },
        at: stale, want: { unified7dFable: null, unified7dFableReset: null, unified7dFableSeenAt: null } },
      { row: 'stale family reading under its cap is revalidated', config: capped,
        quota: { unified7dFable: 0.99, unified7dFableReset: qt.NOW + qt.DAY, unified7dFableSeenAt: qt.NOW - stale }, want: { unified7dFable: null } },
      ...at('capped family reading seen 6 days before its reset', { unified7dFable: 1, unified7dFableReset: R, unified7dFableSeenAt: R - 6 * qt.DAY },
        { unified7dFable: 1, unified7dFableReset: R }, { unified7dFable: null, unified7dFableReset: null, unified7dFableSeenAt: null },
        { config: capped }),
      { row: 'capped family reading with no reset, 1 ms before a week', config: capped,
        quota: { unified7dFable: 1, unified7dFableSeenAt: qt.NOW - week + 1 }, want: { unified7dFable: 1 } },
      { row: 'capped family reading with no reset, at a week', config: capped,
        quota: { unified7dFable: 1, unified7dFableSeenAt: qt.NOW - week }, want: { unified7dFable: null } },
    ],
  });
});
