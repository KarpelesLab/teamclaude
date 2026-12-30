import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCodexQuota, parseCodexPlanType } from '../src/codex-quota.js';
import { normalizeCodexUsagePayload } from '../src/codex-usage.js';
import { AccountManager } from '../src/account-manager.js';
import * as qt from '../test-helpers/quota-table.js';

// The exact header SET from a live Codex response, with the values replaced by
// synthetic ones. The shape is what matters here and is not invented: the
// account-wide family really does carry a 7-day window in `primary`, and the
// named family really does carry a 5-hour one.
const LIVE = {
  'x-codex-active-limit': 'premium',
  'x-codex-plan-type': 'pro',
  'x-codex-primary-used-percent': '42',
  'x-codex-secondary-used-percent': '0',
  'x-codex-primary-window-minutes': '10080',
  'x-codex-primary-over-secondary-limit-percent': '0',
  'x-codex-secondary-window-minutes': '0',
  'x-codex-primary-reset-after-seconds': '300000',
  'x-codex-secondary-reset-after-seconds': '0',
  'x-codex-primary-reset-at': '1900000000',
  'x-codex-secondary-reset-at': '',
  'x-codex-credits-has-credits': 'False',
  'x-codex-credits-balance': '0',
  'x-codex-credits-unlimited': 'False',
  'x-codex-bengalfox-primary-used-percent': '0',
  'x-codex-bengalfox-secondary-used-percent': '0',
  'x-codex-bengalfox-primary-window-minutes': '300',
  'x-codex-bengalfox-primary-over-secondary-limit-percent': '0',
  'x-codex-bengalfox-secondary-window-minutes': '10080',
  'x-codex-bengalfox-primary-reset-at': '1900001111',
  'x-codex-bengalfox-secondary-reset-at': '1900002222',
  'x-codex-bengalfox-limit-name': 'GPT-5.3-Codex-Spark',
};

// The account-wide family puts its SEVEN-DAY window in `primary`. Reading
// position instead of duration would file this as a 5h reading.
test('the account-wide weekly window is read from its duration, not its position', () => {
  const q = parseCodexQuota(LIVE);
  assert.equal(q.unified7d, 0.42);
  assert.equal(q.unified7dReset, 1900000000 * 1000);
  // 42% weekly used must never appear as a 5h reading. The only 5h window this
  // response states is the model family's own, and it reads 0%.
  assert.equal(q.unified5h, 0);
});

// A zero-length window is how this API says "not applicable"; treating it as
// 0% used would read as full headroom.
test('a zero-length window is dropped rather than read as empty', () => {
  const q = parseCodexQuota({
    'x-codex-primary-used-percent': '42',
    'x-codex-primary-window-minutes': '10080',
    'x-codex-secondary-used-percent': '0',
    'x-codex-secondary-window-minutes': '0',
  });
  assert.ok(!('unified5h' in q), 'secondary window-minutes=0 must not produce a bucket');
});

// The bug this file's LIVE fixture already described but did not gate on: on a
// real ChatGPT account the 5-hour window is stated ONLY by the model family, so
// dropping it left `unified5h` null for the account's whole life and every
// rule keyed on it — rotation, expiry clearing, the session-reset switch —
// silently never fired.
test("a model family's five-hour window becomes the account's 5h reading", () => {
  const q = parseCodexQuota(LIVE);
  assert.equal(q.unified5h, 0);
  assert.equal(q.unified5hReset, 1900001111 * 1000);
});

test("a spent model-family five-hour window rotates the account off", () => {
  const am = new AccountManager(
    [{ name: 'c', type: 'oauth', provider: 'codex', accountId: 'acct-c', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 }],
    0.98,
  );
  am.updateQuota(0, {
    ...LIVE,
    'x-codex-bengalfox-primary-used-percent': '99',
    // Derived, never pinned: a fixed epoch would stop gating the day it passes.
    'x-codex-bengalfox-primary-reset-at': String(Math.floor(Date.now() / 1000) + 3600),
  });
  assert.equal(am.accounts[0].quota.unified5h, 0.99);
  assert.equal(am._isAvailable(am.accounts[0], 'gpt-5.3-codex'), false);
});

// The account-wide family is the authority on the account-wide bucket. A named
// family only meters the models it names, so letting a spent one overwrite an
// account reading would bar models it never metered — the one-way ratchet the
// weekly buckets are written to avoid. Without this the fill-the-gap rule would
// quietly drift into a tightest-of-all rule the first time upstream reports
// both.
test('a named family never overwrites an account-wide five-hour reading', () => {
  const q = parseCodexQuota({
    'x-codex-primary-used-percent': '10',
    'x-codex-primary-window-minutes': '300',
    'x-codex-primary-reset-at': '1900003333',
    'x-codex-bengalfox-primary-used-percent': '99',
    'x-codex-bengalfox-primary-window-minutes': '300',
    'x-codex-bengalfox-primary-reset-at': '1900004444',
  });
  assert.equal(q.unified5h, 0.1);
  assert.equal(q.unified5hReset, 1900003333 * 1000);
});

test('a named family becomes a model-scoped weekly bucket', () => {
  const q = parseCodexQuota(LIVE);
  assert.equal(q.modelBuckets.length, 1);
  const [bucket] = q.modelBuckets;
  assert.equal(bucket.slug, 'bengalfox');
  assert.equal(bucket.name, 'GPT-5.3-Codex-Spark');
  assert.equal(bucket.utilization, 0);
  // Its WEEKLY window (10080) is carried, not its 5h one (300).
  assert.equal(bucket.resetAt, 1900002222 * 1000);
});

test('percentages become 0-1 utilization, matching the Anthropic path', () => {
  const q = parseCodexQuota({
    'x-codex-primary-used-percent': '98',
    'x-codex-primary-window-minutes': '10080',
  });
  assert.equal(q.unified7d, 0.98);
});

test('a 5-hour account window lands in the 5h bucket', () => {
  const q = parseCodexQuota({
    'x-codex-primary-used-percent': '50',
    'x-codex-primary-window-minutes': '300',
    'x-codex-primary-reset-at': '1900001111',
  });
  assert.equal(q.unified5h, 0.5);
  assert.equal(q.unified5hReset, 1900001111 * 1000);
  assert.equal(q.unified7d, undefined);
});

test('an unrecognised window duration is ignored rather than guessed at', () => {
  const q = parseCodexQuota({
    'x-codex-primary-used-percent': '50',
    'x-codex-primary-window-minutes': '42',
  });
  assert.deepEqual(q, {});
});

// The catalog fetch carries no quota; that must not look like 0% used.
test('a response with no quota headers yields nothing', () => {
  assert.deepEqual(parseCodexQuota({}), {});
  assert.deepEqual(parseCodexQuota(undefined), {});
  assert.deepEqual(parseCodexQuota({ 'content-type': 'application/json' }), {});
});

test('an empty reset value is treated as absent, not as epoch zero', () => {
  const q = parseCodexQuota({
    'x-codex-primary-used-percent': '10',
    'x-codex-primary-window-minutes': '10080',
    'x-codex-primary-reset-at': '',
  });
  assert.equal(q.unified7d, 0.1);
  assert.ok(!('unified7dReset' in q));
});

test('header casing does not matter', () => {
  const q = parseCodexQuota({
    'X-Codex-Primary-Used-Percent': '20',
    'X-Codex-Primary-Window-Minutes': '10080',
  });
  assert.equal(q.unified7d, 0.2);
});

test('the plan type is surfaced when present', () => {
  assert.equal(parseCodexPlanType(LIVE), 'pro');
  assert.equal(parseCodexPlanType({}), null);
});

test('a probe with no session window clears a stale session reading; headers never do', () => {
  const codex = () => new AccountManager(
    [{ name: 'c', type: 'oauth', provider: 'codex', accountId: 'acct-c', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 }],
    0.98,
  );
  const sessionReset = Date.now() + 3600_000;
  const seenAt = Date.now() - 60_000;
  const stale = { unified5h: 0.99, unified5hReset: sessionReset, unified5hSeenAt: seenAt, sessionWindowStated: true };
  const week = { utilization: 0.1, resetAt: Date.now() + 86_400_000 };

  const weeklyOnlyProbe = codex();
  Object.assign(weeklyOnlyProbe.accounts[0].quota, stale);
  weeklyOnlyProbe.applyPlanUsageData(0, { fiveHour: null, sevenDay: week });
  assert.equal(weeklyOnlyProbe.accounts[0].quota.unified5h, null);
  assert.equal(weeklyOnlyProbe.accounts[0].quota.unified5hReset, null);
  assert.equal(weeklyOnlyProbe.accounts[0].quota.unified5hSeenAt, null, 'no reading, no age');

  const bothProbe = codex();
  Object.assign(bothProbe.accounts[0].quota, stale);
  const freshReset = Date.now() + 7200_000;
  bothProbe.applyPlanUsageData(0, { fiveHour: { utilization: 0.4, resetAt: freshReset }, sevenDay: week });
  assert.equal(bothProbe.accounts[0].quota.unified5h, 0.4, 'a probe stating the window keeps it');
  assert.equal(bothProbe.accounts[0].quota.unified5hReset, freshReset);

  const weeklyOnlyHeaders = codex();
  Object.assign(weeklyOnlyHeaders.accounts[0].quota, stale);
  weeklyOnlyHeaders.updateQuota(0, {
    'x-codex-primary-used-percent': '10',
    'x-codex-primary-window-minutes': '10080',
    'x-codex-primary-reset-at': String(Math.floor(Date.now() / 1000) + 86400),
  });
  assert.equal(weeklyOnlyHeaders.accounts[0].quota.unified5h, 0.99, 'a spent session window still gates');
  assert.equal(weeklyOnlyHeaders.accounts[0].quota.unified5hReset, sessionReset);
  assert.equal(weeklyOnlyHeaders.accounts[0].quota.unified5hSeenAt, seenAt);
});

// What one Codex response stores. A weekly window with no 5-hour one is a plan
// that meters no session window
// (docs/quota.md#accounts-without-a-5-hour-window). A model-scoped bucket
// rides only on that model's responses, so each keeps its own stamp and the
// others stay as they were.
test('a Codex response: headers in, stored fields out', (t) => {
  const r5h = qt.NOW + 2 * qt.HOUR;
  const r7d = qt.NOW + 3 * qt.DAY;
  const weekly = { 'x-codex-primary-used-percent': '35', 'x-codex-primary-window-minutes': '10080' };
  const weeklyReset = { ...weekly, 'x-codex-primary-reset-at': qt.secs(r7d) };
  const session = { 'x-codex-secondary-used-percent': '5', 'x-codex-secondary-window-minutes': '300', 'x-codex-secondary-reset-at': qt.secs(r5h) };
  const owl = () => ({ name: 'Owl', utilization: 0.5, resetAt: r7d, seenAt: qt.NOW - qt.HOUR });
  qt.quotaTable(t, {
    config: qt.codex,
    read: (am, headers) => am.updateQuota(0, headers),
    rows: [
      { row: 'both windows', input: { ...weeklyReset, ...session },
        want: { unified5h: 0.05, unified5hReset: r5h, unified7d: 0.35, unified7dReset: r7d, sessionWindowStated: true, learned: [['unified5h', 0.05], ['unified7d', 0.35]], outside: [['unified7d', 0.35, r7d]] } },
      { row: 'a weekly window alone meters no session window', input: weekly, want: { sessionWindowStated: false } },
      { row: 'a weekly reading with no reset keeps the stored reset', quota: { unified7dReset: r7d }, input: weekly,
        want: { unified7d: 0.35, unified7dReset: r7d } },
      { row: 'a response stating no window or plan changes neither', quota: { sessionWindowStated: true, planType: 'pro' }, input: {},
        want: { sessionWindowStated: true, planType: 'pro', learned: [], outside: [] } },
      { row: 'learning the weekly reset ends probing', account: { probing: true, requalify: false }, input: weeklyReset,
        want: { probing: false, requalify: true } },
      { row: 'probing goes on without a weekly reset', account: { probing: true, requalify: false }, input: session,
        want: { probing: true, requalify: false } },
      { row: 'an account not probing is not re-evaluated', account: { probing: false, requalify: false }, input: weeklyReset,
        want: { probing: false, requalify: false } },
      { row: 'a family bucket is stored beside the others', quota: { codexModelBuckets: { owl: owl() } },
        input: { 'x-codex-fox-primary-used-percent': '10', 'x-codex-fox-primary-window-minutes': '10080', 'x-codex-fox-primary-reset-at': qt.secs(r7d), 'x-codex-fox-limit-name': 'Spark' },
        want: { codexModelBuckets: { owl: owl(), fox: { name: 'Spark', utilization: 0.1, resetAt: r7d, seenAt: qt.NOW } } } },
    ],
  });
});

// The same facts from a read-only `/wham/usage` reading
// (docs/quota.md#quota-probe), whose bucket list is the whole set and so
// replaces the stored one. Payloads go through normalizeCodexUsagePayload, as
// the probe's do, so every read carries a bucket list, empty or not.
test('a Codex usage read: payload in, stored fields out', (t) => {
  const r5h = qt.NOW + 2 * qt.HOUR;
  const r7d = qt.NOW + 3 * qt.DAY;
  const win = (/** @type {number} */ percent, /** @type {number} */ seconds, /** @type {number|null} */ reset) =>
    ({ used_percent: percent, limit_window_seconds: seconds, reset_at: reset && Math.floor(reset / 1000) });
  const weekly = { rate_limit: { primary_window: win(35, 604800, r7d) } };
  const owl = () => ({ name: 'Owl', utilization: 0.5, resetAt: r7d, seenAt: qt.NOW - qt.HOUR });
  qt.quotaTable(t, {
    config: qt.codex,
    read: (am, payload) => am.applyPlanUsageData(0, normalizeCodexUsagePayload(payload)),
    rows: [
      { row: 'both windows', input: { rate_limit: { primary_window: win(5, 18000, r5h), secondary_window: win(35, 604800, r7d) } },
        want: { unified5h: 0.05, unified5hReset: r5h, unified7d: 0.35, unified7dReset: r7d, sessionWindowStated: true, outside: [['unified7d', 0.35, r7d]] } },
      { row: 'a payload with no plan keeps the plan', quota: { planType: 'pro' }, input: weekly, want: { planType: 'pro' } },
      { row: 'learning the weekly reset ends probing', account: { probing: true, requalify: false }, input: weekly,
        want: { probing: false, requalify: true } },
      { row: 'probing goes on without a weekly reset', account: { probing: true, requalify: false }, input: { rate_limit: { primary_window: win(35, 604800, null) } },
        want: { probing: true, requalify: false } },
      { row: 'an account not probing is not re-evaluated', account: { probing: false, requalify: false }, input: weekly,
        want: { probing: false, requalify: false } },
      { row: 'the bucket list replaces the stored buckets', quota: { codexModelBuckets: { owl: owl() } },
        input: { additional_rate_limits: [{ metered_feature: 'codex_fox', limit_name: 'Spark', rate_limit: { primary_window: win(10, 604800, r7d) } }] },
        want: { codexModelBuckets: { fox: { name: 'Spark', utilization: 0.1, resetAt: r7d, seenAt: qt.NOW } } } },
      { row: 'a read listing no model limit clears the stored buckets', quota: { codexModelBuckets: { owl: { ...owl(), utilization: 1 } } },
        input: weekly, want: { codexModelBuckets: {} } },
    ],
  });
});
