import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { retryWait } from '../src/server.js';
import { blockedFamilies } from '../src/tui.js';

// A third-party backend that publishes its plan windows (backend-quota.js) is
// held out of rotation by them as a Claude account is by its own: a window at
// or over the switch threshold, or the account's maxUsage cap, holds it until
// that window resets.

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const K3 = 'k3';

function kimi(extra = {}) {
  return { name: 'kimi', type: 'apikey', apiKey: 'k', upstream: 'https://api.kimi.com/coding', ...extra };
}

/** One backend account with `windows` as its reading. */
function withWindows(windows, account = kimi(), threshold = 0.98) {
  const am = new AccountManager([account], threshold);
  am.applyBackendQuota(0, { label: 'Plan', text: 'x', utilization: 0, at: Date.now(), windows });
  return { am, acct: am.accounts[0] };
}

test('a spent weekly window holds the account until that window resets', () => {
  const resetAt = Date.now() + 4 * DAY;
  const spent = withWindows({ weekly: { utilization: 1, resetAt } });
  assert.equal(spent.am.unavailableReason(spent.acct, K3), 'quota');
  const under = withWindows({ weekly: { utilization: 0.5, resetAt } });
  assert.equal(under.am.unavailableReason(under.acct, K3), null);
  const rolled = withWindows({ weekly: { utilization: 1, resetAt: Date.now() - 1000 } });
  assert.equal(rolled.am.unavailableReason(rolled.acct, K3), null, 'a window past its reset no longer applies');
});

test('the five-hour and monthly windows hold it too, each judged at its own bucket\'s threshold', () => {
  const soon = Date.now() + HOUR;
  const fiveHour = withWindows({ fiveHour: { utilization: 0.99, resetAt: soon } });
  assert.equal(fiveHour.am.unavailableReason(fiveHour.acct, K3), 'quota');
  const monthly = withWindows({ monthly: { utilization: 0.99, resetAt: Date.now() + 20 * DAY } });
  assert.equal(monthly.am.unavailableReason(monthly.acct, K3), 'quota');
  // A per-bucket table: the weekly window answers to the weekly threshold.
  const table = withWindows({ weekly: { utilization: 0.6, resetAt: soon }, fiveHour: { utilization: 0.6, resetAt: soon } }, kimi(), { unified7d: 0.5, default: 0.98 });
  assert.equal(table.am.unavailableReason(table.acct, K3), 'quota');
  const fiveOnly = withWindows({ fiveHour: { utilization: 0.6, resetAt: soon } }, kimi(), { unified7d: 0.5, default: 0.98 });
  assert.equal(fiveOnly.am.unavailableReason(fiveOnly.acct, K3), null, 'the five-hour window answers to the five-hour threshold');
  // The account's own switchThreshold binds as it does for its other buckets.
  const own = withWindows({ weekly: { utilization: 0.6, resetAt: soon } }, kimi({ switchThreshold: 0.5 }));
  assert.equal(own.am.unavailableReason(own.acct, K3), 'quota');
});

test('a window with no reset clock holds nothing', () => {
  const { am, acct } = withWindows({ weekly: { utilization: 1, resetAt: null } });
  assert.equal(am.unavailableReason(acct, K3), null, 'nothing would ever say it freed the account');
});

test('a unified reading of the same window wins over the backend one', () => {
  const { am, acct } = withWindows({ weekly: { utilization: 1, resetAt: Date.now() + DAY } });
  Object.assign(acct.quota, { unified7d: 0.2, unified7dReset: Date.now() + DAY });
  assert.equal(am.unavailableReason(acct, K3), null);
  // The month has no unified counterpart, so a weekly reading does not cover it.
  const month = withWindows({ monthly: { utilization: 1, resetAt: Date.now() + DAY } });
  Object.assign(month.acct.quota, { unified7d: 0.2, unified7dReset: Date.now() + DAY });
  assert.equal(month.am.unavailableReason(month.acct, K3), 'quota');
});

test('a maxUsage cap binds a backend window as it binds a unified one', () => {
  const { am, acct } = withWindows({ weekly: { utilization: 0.6, resetAt: Date.now() + DAY } }, kimi({ maxUsage: 0.5 }));
  assert.equal(am.unavailableReason(acct, K3), 'capped');
});

test('the exhausted answer waits for the window\'s own reset, not the untimed default', () => {
  const resetAt = Date.now() + 4 * DAY;
  const { am } = withWindows({ weekly: { utilization: 1, resetAt } });
  const wait = retryWait(am, am.accounts, K3);
  assert.equal(wait.resetAt, resetAt);
  assert.ok(wait.seconds > 3 * 24 * 3600, `waits days, not a minute: ${wait.seconds}s`);
  assert.equal(wait.window, 'seven_day', 'a spent weekly window is a usage limit, and is named as one');
  const month = withWindows({ monthly: { utilization: 1, resetAt } });
  assert.deepEqual([retryWait(month.am, month.am.accounts, K3).resetAt, retryWait(month.am, month.am.accounts, K3).window], [resetAt, null],
    'the month has no claim of its own: its reset is named in the body, and no usage-limit header is sent');
  const capped = withWindows({ weekly: { utilization: 0.6, resetAt } }, kimi({ maxUsage: 0.5 }));
  assert.equal(retryWait(capped.am, capped.am.accounts, K3).resetAt, resetAt, 'a capped window names its reset too');
  const stopped = withWindows({ weekly: { utilization: 0.6, resetAt } }, kimi({ maxUsage: 0 }));
  assert.deepEqual(retryWait(stopped.am, stopped.am.accounts, K3), { seconds: 60, resetAt: null, window: null, quota: false }, 'a cap of 0 never lifts, so no reset speaks for it');
});

test('a lapsed rate-limit hold names the backend window still holding the account', (t) => {
  const resetAt = Date.now() + 4 * DAY;
  const { am, acct } = withWindows({ weekly: { utilization: 1, resetAt } });
  Object.assign(acct, { status: 'throttled', rateLimitedUntil: Date.now() - 1000 });
  /** @type {string[]} */
  const lines = [];
  t.mock.method(console, 'log', (/** @type {string} */ line) => { lines.push(line); });
  assert.equal(am.unavailableReason(acct, K3), 'quota');
  assert.equal(am._bucketPct(acct, 'backendWeekly'), 100, 'the percent beside the name is the window\'s own');
  assert.ok(lines.some(l => l.includes(`still barred by its backendWeekly quota until ${new Date(resetAt).toISOString()}`)), lines.join('\n'));
});

test('the TUI marks the weekly slot, or the monthly one, that holds a backend account', () => {
  const live = Date.now() + DAY;
  assert.deepEqual(blockedFamilies({ backend: { windows: { weekly: { utilization: 1, resetAt: live } } } }, 0.98), ['Wk']);
  assert.deepEqual(blockedFamilies({ backend: { windows: { weekly: { utilization: 0.5, resetAt: live } } } }, 0.98), []);
  assert.deepEqual(blockedFamilies({ backend: { windows: { monthly: { utilization: 1, resetAt: live } } } }, 0.98), ['Mon']);
  // A spent five-hour window is the Ses bar's to show, as a unified one is.
  assert.deepEqual(blockedFamilies({ backend: { windows: { fiveHour: { utilization: 1, resetAt: live } } } }, 0.98), []);
  assert.deepEqual(blockedFamilies({ backend: { windows: { weekly: { utilization: 1, resetAt: null } } } }, 0.98), [], 'no reset clock, no hold, no mark');
});

test('the exhausted-fleet fallback reads a spent backend window as spent, not as headroom', () => {
  const resetAt = Date.now() + DAY;
  const am = new AccountManager([kimi(),
    { name: 'max', type: 'oauth', accessToken: 't', expiresAt: Date.now() + HOUR, allowExtraUsage: true }], 0.98);
  const read = (/** @type {number} */ utilization) => am.applyBackendQuota(0,
    { label: 'Plan', text: 'x', utilization: 0, at: Date.now(), windows: { weekly: { utilization, resetAt } } });
  read(1);
  assert.equal(am.fallbackTier(am.accounts[0], K3), null);
  read(0.99);
  assert.equal(am.fallbackTier(am.accounts[0], K3), 'free', 'past the threshold and short of 100% is still free quota');
});
