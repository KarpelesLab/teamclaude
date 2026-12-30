import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { normalizeUsagePayload } from '../src/oauth.js';
import { resetCohort, shareCapVerdict } from '../src/codex-reset-policy.js';
import { Warmer } from '../src/warmer.js';
import { NOW } from '../test-helpers/quota-table.js';

// Most tests here restore a saved row whose utilization is not a number but
// whose reset is valid, and pin what routing, the expiry sweep, keep-warm and
// the Codex reset cohort do with that reset, before and after it passes. The
// others run the same reset paths on readings that are not damaged. The
// staleness timeouts are 30 days, longer than any clock advance here.

const H = 3600_000;
const DAY = 24 * H;
const FABLE = 'claude-fable-5';
const STALE = { familyStaleMs: 30 * DAY, statusStaleMs: 30 * DAY };
const roundTrip = value => JSON.parse(JSON.stringify(value));
const secs = ms => String(Math.floor(ms / 1000));

function oauth(name, extra = {}) {
  return { name, type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000, ...extra };
}
function codex(name, extra = {}) {
  return oauth(name, { provider: 'codex', accountId: `w-${name}`, userId: `u-${name}`, ...extra });
}
// NOW is a whole second, so a reset header for start + H parses back to
// exactly start + H.
function clock(t) {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  return NOW;
}

for (const window of ['session', 'weekly']) {
  test(`an idle probe after a rejected ${window} window resets keeps traffic off a paid account`, t => {
    const start = clock(t);
    const am = new AccountManager([
      oauth('a', { id: 'id-a', accountUuid: 'p1', priority: 1 }),
      oauth('b', { id: 'id-b', accountUuid: 'p2', priority: 0, allowExtraUsage: true }),
    ], 0.98, STALE);
    const soon = secs(start + 60_000);
    const later = secs(start + 100 * H);
    const session = window === 'session';
    am.updateQuota(0, {
      'anthropic-ratelimit-unified-status': 'rejected',
      'anthropic-ratelimit-unified-5h-status': session ? 'rejected' : 'allowed',
      'anthropic-ratelimit-unified-7d-status': session ? 'allowed' : 'rejected',
      'anthropic-ratelimit-unified-5h-utilization': session ? '1.0' : '0.1', 'anthropic-ratelimit-unified-5h-reset': session ? soon : later,
      'anthropic-ratelimit-unified-7d-utilization': session ? '0.5' : '1.0', 'anthropic-ratelimit-unified-7d-reset': session ? later : soon,
    }, null, 200);
    assert.equal(am.accounts[0].quota.unifiedStatus, 'rejected');
    am.updateQuota(1, {
      'anthropic-ratelimit-unified-5h-utilization': '0.1', 'anthropic-ratelimit-unified-5h-reset': later,
      'anthropic-ratelimit-unified-7d-utilization': '1.0', 'anthropic-ratelimit-unified-7d-reset': later,
    }, null, 200);
    t.mock.timers.tick(30_000);
    am.getActiveAccount();
    t.mock.timers.tick(31_000);
    const farIso = new Date(start + 100 * H).toISOString();
    am.applyUsageData(0, normalizeUsagePayload(session
      ? { five_hour: { utilization: 0, resets_at: null }, seven_day: { utilization: 50, resets_at: farIso } }
      : { five_hour: { utilization: 10, resets_at: farIso }, seven_day: { utilization: 50, resets_at: null } }));
    // Read before any sweep: the saved reading alone would also reach the
    // routing below if the probe were dropped.
    assert.equal(am.accounts[0].quota[session ? 'unified5h' : 'unified7d'], session ? 0 : 0.5, 'the probe was applied');
    assert.equal(am.getActiveAccount()?.name, 'a');
    assert.equal(am.accounts[0].quota.unifiedStatus, null);
  });
}

for (const order of ['probe first', 'sweep first']) for (const u of [0.99, 'n/a']) {
  test(`the session-reset switch runs when an idle probe lands at a saved 5h reset, reading ${u}, ${order}`, t => {
    const start = clock(t);
    const am = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1' }), oauth('b', { id: 'id-b', accountUuid: 'p2' })], 0.98, STALE);
    am.restoreQuotaState(roundTrip([
      { id: 'id-a', accountUuid: 'p1', quota: { unified5h: u, unified5hReset: start + H, unified7d: 0.5, unified7dReset: start + 6 * H } },
      { id: 'id-b', accountUuid: 'p2', quota: { unified5h: 0.2, unified5hReset: start + 4 * H, unified7d: 0.1, unified7dReset: start + 58 * H } },
    ]));
    am.currentIndex = 1;
    // A sweep just before the reset must leave the cursor on `b`, so the
    // switch below comes from the reset and not from the damaged reading.
    t.mock.timers.tick(H - 1);
    am.refreshExpiredQuotas();
    assert.equal(am.currentIndex, 1);
    t.mock.timers.tick(1);
    const probe = () => {
      am.applyUsageData(0, normalizeUsagePayload({
        five_hour: { utilization: 0, resets_at: null }, seven_day: { utilization: 50, resets_at: new Date(start + 6 * H).toISOString() },
      }));
      assert.equal(am.accounts[0].quota.unified5h, 0, 'the probe was applied');
    };
    if (order === 'probe first') probe();
    am.refreshExpiredQuotas();
    assert.equal(am.currentIndex, 0);
    if (order === 'sweep first') probe();
    assert.equal(am.getActiveAccount()?.name, 'a');
  });
}

for (const [field, minutes] of [['unified7d', '10080'], ['unified5h', '300']]) {
  test(`a resetless 0.99 Codex header caps the account after a selection clears the damaged row's past ${field} reset`, t => {
    const start = clock(t);
    const am = new AccountManager([
      codex('a', { id: 'id-a', maxUsage: 0.9, priority: 0 }),
      codex('b', { id: 'id-b', priority: 1 }),
    ], 0.98, STALE);
    am.restoreQuotaState(roundTrip([
      { id: 'id-a', provider: 'codex', accountId: 'w-a', userId: 'u-a', quota: { [field]: 'n/a', [`${field}Reset`]: start + H } },
      { id: 'id-b', provider: 'codex', accountId: 'w-b', userId: 'u-b', quota: { unified7d: 0.1, unified7dReset: start + 100 * H } },
    ]));
    const a = am.accounts[0];
    assert.equal(a.quota[`${field}Reset`], start + H, 'the damaged row was restored');
    t.mock.timers.tick(2 * H);
    assert.equal(am.getActiveAccount(null, null, null, null, 'codex')?.name, 'a');
    assert.equal(a.quota[`${field}Reset`], null, 'selection cleared the passed reset');
    am.updateQuota(0, { 'x-codex-primary-used-percent': '99', 'x-codex-primary-window-minutes': minutes }, 'gpt-5.6-sol', 200);
    assert.equal(a.quota[field], 0.99);
    assert.equal(am.capExceeded(a), field);
    assert.equal(am.getActiveAccount(null, null, null, null, 'codex')?.name, 'b');
  });
}

// The stored reset ends its window at that instant, so the reading is the next
// window's, which nothing dates.
test('a Fable reading at its cap, arriving with no reset as the stored one passes, caps the family for one window', t => {
  const start = clock(t);
  const am = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1', maxUsage: { unified7dFable: 0.9 } })], 0.98, { ...STALE, familyStaleMs: 7 * DAY });
  am.updateQuota(0, {
    'anthropic-ratelimit-unified-7d_oi-utilization': '0.5', 'anthropic-ratelimit-unified-7d_oi-reset': secs(start + H),
  }, FABLE, 200);
  t.mock.timers.tick(H - 1000);
  assert.equal(am.getActiveAccount(null, FABLE)?.name, 'a');
  t.mock.timers.tick(1000);
  am.updateQuota(0, { 'anthropic-ratelimit-unified-7d_oi-utilization': '0.95' }, FABLE, 200);
  t.mock.timers.tick(7 * DAY - 1);
  assert.equal(am.getActiveAccount(null, FABLE)?.name, undefined);
  t.mock.timers.tick(1);
  assert.equal(am.getActiveAccount(null, FABLE)?.name, 'a');
});

test('a damaged weekly row whose reset passes does not offer a Fable-exhausted account for Fable', t => {
  const start = clock(t);
  const am = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1' })], 0.98, STALE);
  am.restoreQuotaState(roundTrip([{ id: 'id-a', accountUuid: 'p1', quota: {
    unified7d: 'n/a', unified7dReset: start + 60_000,
    unified7dFable: 1, unified7dFableReset: start + H, unified7dFableSeenAt: start,
  } }]));
  t.mock.timers.tick(61_000);
  for (let i = 0; i < 3; i++) assert.equal(am.getActiveAccount(null, FABLE)?.name, undefined, `call ${i + 1}`);
});

// A header reading, or a Claude probe of the shared weekly window, that arrives
// without a reset before the damaged row's reset takes that reset, so the cap
// it sets ends there, also after a restart. A Codex 5-hour header, a Codex usage
// probe or a Claude family probe replaces the reset instead, with null when it
// states none.
const replacements = [
  { path: 'Claude header', field: 'unified7d', accounts: () => [oauth('a', { id: 'id-a', accountUuid: 'p1', maxUsage: 0.9 })],
    row: { id: 'id-a', accountUuid: 'p1' },
    read: am => am.updateQuota(0, { 'anthropic-ratelimit-unified-7d-utilization': '0.99' }, null, 200) },
  { path: 'Claude probe', field: 'unified7d', accounts: () => [oauth('a', { id: 'id-a', accountUuid: 'p1', maxUsage: 0.9 })],
    row: { id: 'id-a', accountUuid: 'p1' },
    read: am => am.applyUsageData(0, normalizeUsagePayload({ seven_day: { utilization: 99, resets_at: null } })) },
  { path: 'Codex header', field: 'unified7d', accounts: () => [codex('a', { id: 'id-a', maxUsage: 0.9 })],
    row: { id: 'id-a', provider: 'codex', accountId: 'w-a', userId: 'u-a' }, select: [null, null, null, null, 'codex'],
    read: am => am.updateQuota(0, { 'x-codex-primary-used-percent': '99', 'x-codex-primary-window-minutes': '10080' }, 'gpt-5.6-sol', 200) },
  { path: 'Fable header', field: 'unified7dFable', accounts: () => [oauth('a', { id: 'id-a', accountUuid: 'p1', maxUsage: { unified7dFable: 0.9 } })],
    row: { id: 'id-a', accountUuid: 'p1' }, select: [null, FABLE],
    read: am => am.updateQuota(0, { 'anthropic-ratelimit-unified-7d_oi-utilization': '0.95' }, FABLE, 200) },
];
for (const { path, field, accounts, row, read, select = [] } of replacements) {
  test(`a cap set by a ${path} reading on a restored damaged row ends at the saved reset`, t => {
    const start = clock(t);
    const am = new AccountManager(accounts(), 0.98, STALE);
    am.restoreQuotaState(roundTrip([{ ...row, quota: { [field]: 'n/a', [`${field}Reset`]: start + H } }]));
    t.mock.timers.tick(H / 2);
    assert.equal(am.getActiveAccount(...select)?.name, 'a');
    read(am);
    const a = am.accounts[0];
    assert.equal(am.capExceeded(a, select[1] ?? null), field);
    assert.equal(a.quota[`${field}Reset`], start + H);
    const again = new AccountManager(accounts(), 0.98, STALE);
    again.restoreQuotaState(roundTrip(am.exportQuotaState()));
    assert.equal(again.accounts[0].quota[`${field}Reset`], start + H);
    t.mock.timers.tick(H / 2 - 1);
    for (const m of [am, again]) assert.equal(m.getActiveAccount(...select)?.name, undefined);
    t.mock.timers.tick(1);
    for (const m of [am, again]) {
      assert.equal(m.getActiveAccount(...select)?.name, 'a');
      assert.equal(m.capExceeded(m.accounts[0], select[1] ?? null), null);
    }
  });
}

// A Codex session reading is the tightest of several limits, and a restored
// reset does not say which limit stated it, so a resetless one that follows is
// held to its own window end rather than to that reset.
test('a cap set by a Codex 5-hour header reading on a restored damaged row ends one window after it', t => {
  const start = clock(t);
  const accounts = () => [codex('a', { id: 'id-a', maxUsage: 0.9 })];
  const select = [null, null, null, null, 'codex'];
  const am = new AccountManager(accounts(), 0.98, STALE);
  am.restoreQuotaState(roundTrip([{ id: 'id-a', provider: 'codex', accountId: 'w-a', userId: 'u-a', quota: { unified5h: 'n/a', unified5hReset: start + H } }]));
  t.mock.timers.tick(H / 2);
  assert.equal(am.getActiveAccount(...select)?.name, 'a');
  am.updateQuota(0, { 'x-codex-primary-used-percent': '99', 'x-codex-primary-window-minutes': '300' }, 'gpt-5.6-sol', 200);
  const a = am.accounts[0];
  assert.equal(am.capExceeded(a, null), 'unified5h');
  assert.equal(am.statedEnd(a, 'unified5h'), null);
  t.mock.timers.tick(5 * H - 1);
  assert.equal(am.getActiveAccount(...select)?.name, undefined);
  t.mock.timers.tick(1);
  assert.equal(am.getActiveAccount(...select)?.name, 'a');
});

for (const probed of [false, true]) {
  test(`a rejection saved with a damaged weekly row ends at its weekly reset${probed ? ', after an idle probe' : ''}`, t => {
    const start = clock(t);
    const am = new AccountManager([
      oauth('a', { id: 'id-a', accountUuid: 'p1', priority: 1 }),
      oauth('b', { id: 'id-b', accountUuid: 'p2', priority: 0, allowExtraUsage: true }),
    ], 0.98, STALE);
    am.restoreQuotaState(roundTrip([
      { id: 'id-a', accountUuid: 'p1', quota: {
        unified5h: 0.1, unified5hReset: start + 3 * H, unified7d: 'n/a', unified7dReset: start + 60_000,
        unifiedStatus: 'rejected', unifiedStatusSeenAt: start,
      } },
      { id: 'id-b', accountUuid: 'p2', quota: { unified5h: 0.1, unified5hReset: start + 3 * H, unified7d: 1, unified7dReset: start + 100 * H } },
    ]));
    t.mock.timers.tick(60_000 - 1);
    assert.equal(am.accounts[0].quota.unifiedStatus, 'rejected');
    assert.notEqual(am.unavailableReason(am.accounts[0]), null);
    t.mock.timers.tick(1);
    if (probed) {
      am.applyUsageData(0, normalizeUsagePayload({
        five_hour: { utilization: 10, resets_at: new Date(start + 3 * H).toISOString() }, seven_day: { utilization: 0, resets_at: null },
      }));
      assert.equal(am.accounts[0].quota.unified7d, 0, 'the probe was applied');
    }
    for (let i = 0; i < 2; i++) assert.equal(am.getActiveAccount(null, 'claude-opus-5')?.name, 'a', `call ${i + 1}`);
    assert.equal(am.accounts[0].quota.unifiedStatus, null);
  });
}

test('a damaged Codex weekly row stays in the cohort of its saved reset', t => {
  const start = clock(t);
  const reset = start + 3 * DAY;
  const am = new AccountManager([codex('a', { id: 'id-a' }), codex('b', { id: 'id-b' })], 0.98, STALE);
  am.restoreQuotaState(roundTrip([
    { id: 'id-a', provider: 'codex', accountId: 'w-a', userId: 'u-a', quota: { unified7d: 1, unified7dReset: reset } },
    { id: 'id-b', provider: 'codex', accountId: 'w-b', userId: 'u-b', quota: { unified7d: 'n/a', unified7dReset: reset } },
  ]));
  const [a, b] = am.accounts;
  assert.equal(resetCohort(b), Math.floor(reset / DAY));
  am.updateQuota(1, { 'x-codex-primary-used-percent': '100', 'x-codex-primary-window-minutes': '10080' }, 'gpt-5.6-sol', 200);
  assert.equal(resetCohort(b), resetCohort(a));
  const ledger = [{ account: a, name: 'a', cohort: resetCohort(a), at: start, manual: false }];
  const verdict = shareCapVerdict({ account: b, members: [a, b], ledger, maxShare: 0.5, now: start });
  assert.equal(verdict.ok, false);
});

test('keep-warm skips an account whose damaged session row still has a future reset', async t => {
  const start = clock(t);
  // The token outlives the advance below, so no refresh is attempted.
  const am = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1', expiresAt: start + 30 * DAY })], 0.98, STALE);
  am.restoreQuotaState(roundTrip([{ id: 'id-a', accountUuid: 'p1', quota: {
    sessionWindowStated: true, unified5h: 'n/a', unified5hReset: start + 2 * H,
  } }]));
  // Startup selection sweeps before the warmer starts.
  am.selectActiveAccount();
  const calls = [];
  const warmer = new Warmer(am, { intervalMs: 0, port: 3456, apiKey: 'tc-key', spawnFn: async spec => { calls.push(spec); return 0; }, log: () => {} });
  await warmer.warmAll();
  assert.equal(calls.length, 0);
  t.mock.timers.tick(2 * H);
  await warmer.warmAll();
  assert.equal(calls.length, 1, 'the account is warmed once its reset passes');
});

// A response or probe can restate a damaged row's reset at another precision;
// the window it names is the same one and still ends there.
test('a damaged weekly row ends at its reset after a probe restates it rounded', t => {
  const start = clock(t);
  const am = new AccountManager([
    oauth('a', { id: 'id-a', accountUuid: 'p1', priority: 1 }),
    oauth('b', { id: 'id-b', accountUuid: 'p2', priority: 0, allowExtraUsage: true }),
  ], 0.98, STALE);
  am.restoreQuotaState(roundTrip([
    { id: 'id-a', accountUuid: 'p1', quota: {
      unified5h: 0.1, unified5hReset: start + 3 * H, unified7d: 'n/a', unified7dReset: start + 60_500,
      unifiedStatus: 'rejected', unifiedStatusSeenAt: start,
    } },
    { id: 'id-b', accountUuid: 'p2', quota: { unified5h: 0.1, unified5hReset: start + 3 * H, unified7d: 1, unified7dReset: start + 100 * H } },
  ]));
  t.mock.timers.tick(30_000);
  am.applyUsageData(0, normalizeUsagePayload({ seven_day: { utilization: null, resets_at: new Date(start + 60_000).toISOString() } }));
  t.mock.timers.tick(30_000 - 1);
  assert.equal(am.getActiveAccount(null, 'claude-opus-5')?.name, 'b');
  assert.equal(am.accounts[0].quota.unifiedStatus, 'rejected');
  t.mock.timers.tick(1);
  for (let i = 0; i < 3; i++) assert.equal(am.getActiveAccount(null, 'claude-opus-5')?.name, 'a', `call ${i + 1}`);
  assert.equal(am.accounts[0].quota.unified7dReset, null);
  assert.equal(am.accounts[0].quota.unifiedStatus, null);
});

test('the session-reset switch runs at the 5h reset of a damaged row that a header restated in whole seconds', t => {
  const start = clock(t);
  const am = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1' }), oauth('b', { id: 'id-b', accountUuid: 'p2' })], 0.98, STALE);
  am.restoreQuotaState(roundTrip([
    { id: 'id-a', accountUuid: 'p1', quota: { unified5h: 'n/a', unified5hReset: start + H + 500, unified7d: 0.5, unified7dReset: start + 6 * H } },
    { id: 'id-b', accountUuid: 'p2', quota: { unified5h: 0.2, unified5hReset: start + 4 * H, unified7d: 0.1, unified7dReset: start + 58 * H } },
  ]));
  am.currentIndex = 1;
  am.updateQuota(0, { 'anthropic-ratelimit-unified-5h-reset': secs(start + H) }, null, 200);
  assert.equal(am.accounts[0].quota.unified5hReset, start + H);
  // The header's sweep runs at once, so a reset it ended early shows only here.
  t.mock.timers.tick(H - 1);
  am.refreshExpiredQuotas();
  assert.equal(am.currentIndex, 1);
  t.mock.timers.tick(1);
  am.refreshExpiredQuotas();
  assert.equal(am.currentIndex, 0);
});

// The reset of a damaged session row ends its window once. A later response
// or probe that repeats the old reset with no reading does not end it again.
for (const path of ['header', 'probe']) {
  test(`a ${path} repeating the spent session reset of a damaged row does not switch again`, t => {
    const start = clock(t);
    const am = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1' }), oauth('b', { id: 'id-b', accountUuid: 'p2' })], 0.98, STALE);
    am.restoreQuotaState(roundTrip([
      { id: 'id-a', accountUuid: 'p1', quota: { unified5h: 'n/a', unified5hReset: start + 60_000, unified7d: 0.5, unified7dReset: start + 6 * H } },
      { id: 'id-b', accountUuid: 'p2', quota: { unified5h: 0.2, unified5hReset: start + 4 * H, unified7d: 0.1, unified7dReset: start + 58 * H } },
    ]));
    am.currentIndex = 1;
    t.mock.timers.tick(60_000);
    am.refreshExpiredQuotas();
    assert.equal(am.currentIndex, 0);
    am.currentIndex = 1;
    t.mock.timers.tick(1000);
    if (path === 'header') am.updateQuota(0, { 'anthropic-ratelimit-unified-5h-reset': secs(start + 60_000) }, null, 200);
    else am.applyUsageData(0, normalizeUsagePayload({ five_hour: { utilization: null, resets_at: new Date(start + 60_000).toISOString() } }));
    am.refreshExpiredQuotas();
    assert.equal(am.currentIndex, 1);
  });
}

// A probe that says the account has no session window ends the window of a
// damaged session row at once. Restating the old reset in a response before
// any sweep must not end it again and drop the rejection in that response.
test('a weekly rejection restating the session reset a probe cleared from a damaged row keeps the account out', t => {
  const start = clock(t);
  const am = new AccountManager([
    oauth('a', { id: 'id-a', accountUuid: 'p1', priority: 0 }),
    oauth('b', { id: 'id-b', accountUuid: 'p2', priority: 1 }),
  ], 0.98, STALE);
  am.restoreQuotaState(roundTrip([
    { id: 'id-a', accountUuid: 'p1', quota: { unified5h: 'n/a', unified5hReset: start + 60_000, unified7d: 0.5, unified7dReset: start + 3 * DAY } },
    { id: 'id-b', accountUuid: 'p2', quota: { unified5h: 0.1, unified5hReset: start + 3 * H, unified7d: 0.1, unified7dReset: start + 100 * H } },
  ]));
  t.mock.timers.tick(12_000);
  am.applyUsageData(0, normalizeUsagePayload({ seven_day: { utilization: 50, resets_at: new Date(start + 3 * DAY).toISOString() } }));
  assert.equal(am.accounts[0].quota.unified5hReset, null);
  t.mock.timers.tick(1000);
  am.updateQuota(0, {
    'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-5h-status': 'allowed',
    'anthropic-ratelimit-unified-7d-status': 'rejected', 'anthropic-ratelimit-unified-7d-reset': secs(start + 3 * DAY),
    'anthropic-ratelimit-unified-5h-reset': secs(start + 60_000),
  }, null, 429);
  t.mock.timers.tick(48_000);
  assert.equal(am.getActiveAccount()?.name, 'b');
  assert.equal(am.accounts[0].quota.unifiedStatus, 'rejected');
});

// The stored length is the shorter window's, so the saved reset is all that
// still says how long the account is held.
for (const [field, first, second] of /** @type {const} */ ([['high', 330, 300], ['own', 300, 280]])) {
  test(`a Codex session record with an unreadable ${field} keeps a reset stated for a window of ${first} minutes after one of ${second}`, t => {
    const MIN = 60_000;
    const start = clock(t);
    const accounts = () => [codex('a', { id: 'id-a', maxUsage: 0.9 })];
    const select = [null, null, null, null, 'codex'];
    const read = (/** @type {number} */ minutes, reset = {}) => am.updateQuota(0, { 'x-codex-primary-used-percent': '99', 'x-codex-primary-window-minutes': String(minutes), ...reset }, 'gpt-5.6-sol', 200);
    const am = new AccountManager(accounts(), 0.98, STALE);
    read(first, { 'x-codex-primary-reset-at': String((start + first * MIN) / 1000) });
    t.mock.timers.tick(10 * MIN);
    read(second);
    t.mock.timers.tick(MIN);
    const saved = roundTrip(am.exportQuotaState());
    saved[0].quota.resetMarks.unified5h[field] = 'n/a';
    const again = new AccountManager(accounts(), 0.98, STALE);
    again.restoreQuotaState(saved);
    t.mock.timers.tick((first - 11) * MIN - 1);
    for (const m of [am, again]) assert.equal(m.getActiveAccount(...select)?.name, undefined);
    t.mock.timers.tick(1);
    for (const m of [am, again]) assert.equal(m.getActiveAccount(...select)?.name, 'a');
  });
}
