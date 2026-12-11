import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { getStatePath } from '../src/config.js';
import { buildQuotaSummary } from '../src/quota-summary.js';
import { answerApiCall, claudeUsagePayload, codexUsagePayload } from '../src/cliproxy-api.js';
import { scopedWeeklyRows } from '../src/dashboard.js';
import { ClaudeResetRedeemer } from '../src/claude-resets.js';

function oauth(name, extra = {}) {
  return { name, type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000, ...extra };
}

test('exportQuotaState carries only persistable fields and identity, no credentials', () => {
  const am = new AccountManager([oauth('a', { accountUuid: 'p1', orgUuid: 'o1', orgName: 'Acme' })], 0.98);
  am.accounts[0].quota.unified7d = 0.42;
  const [entry] = am.exportQuotaState();

  // `provider` and `accountId` are identity, not credentials: they are what
  // identifies an account that has no Anthropic uuid to be matched by.
  assert.deepEqual(
    Object.keys(entry).sort(),
    // `outsideSpend` is learned state like `adaptive` (#475): per-window sums,
    // never a token or an activity stamp.
    ['id', 'accountUuid', 'accountId', 'userId', 'provider', 'name', 'orgName', 'orgUuid', 'profile', 'quota', 'adaptive', 'outsideSpend'].sort(),
  );
  assert.equal(entry.accountUuid, 'p1');
  assert.equal(entry.provider, 'anthropic');
  assert.equal(entry.quota.unified7d, 0.42);
  // Transient/credential fields must not leak.
  assert.ok(!('probing' in entry.quota));
  assert.ok(!('rateLimitedUntil' in entry.quota));
  assert.ok(!('credential' in entry));
  assert.ok(!('accessToken' in entry));
});

test('adaptive burn and concurrency learning survive an identity-matched restart', () => {
  const am1 = new AccountManager([oauth('a', { accountUuid: 'p1' })], 0.98);
  const t0 = Date.now();
  am1.burnRateLearner.observeUtilization(0, 'unified7d', 0.10, t0);
  am1.burnRateLearner.observeUtilization(0, 'unified7d', 0.20, t0 + 5 * 60_000);
  am1.concurrencyLearner.caps.set(0, 3.5);
  const reserve = am1.burnRateLearner.reserve(0, 'unified7d');

  const am2 = new AccountManager([oauth('a', { accountUuid: 'p1' })], 0.98);
  am2.restoreQuotaState(am1.exportQuotaState());

  assert.equal(am2.burnRateLearner.reserve(0, 'unified7d'), reserve);
  assert.equal(am2.concurrencyLearner.cap(0), 3.5);
});

test('quota survives an export → restore round-trip', () => {
  const am1 = new AccountManager([oauth('a', { accountUuid: 'p1', orgUuid: 'o1' })], 0.98);
  const future = Date.now() + 3600_000;
  Object.assign(am1.accounts[0].quota, { unified5h: 0.3, unified7d: 0.6, unified7dReset: future, sessionWindowStated: true, weeklyWindowStated: false });

  const am2 = new AccountManager([oauth('a', { accountUuid: 'p1', orgUuid: 'o1' })], 0.98);
  am2.restoreQuotaState(am1.exportQuotaState());

  assert.equal(am2.accounts[0].quota.unified5h, 0.3);
  assert.equal(am2.accounts[0].quota.unified7d, 0.6);
  assert.equal(am2.accounts[0].quota.unified7dReset, future);
  assert.equal(am2.accounts[0].quota.sessionWindowStated, true);
  assert.equal(am2.accounts[0].quota.weeklyWindowStated, false);
  assert.equal(am2.accounts[0].probing, false); // weekly window known → not probing
});

test('quota tier metadata survives an export → restore round-trip', () => {
  const am1 = new AccountManager([oauth('a', {
    accountUuid: 'p1', organizationType: 'claude_team',
    rateLimitTier: 'default_raven', seatTier: 'team_standard',
  })], 0.98);
  const saved = am1.exportQuotaState();
  const am2 = new AccountManager([oauth('a', { accountUuid: 'p1' })], 0.98);

  am2.restoreQuotaState(saved);

  assert.equal(am2.accounts[0].organizationType, 'claude_team');
  assert.equal(am2.accounts[0].rateLimitTier, 'default_raven');
  assert.equal(am2.accounts[0].seatTier, 'team_standard');
});

test('restore matches by identity, not array position', () => {
  const am1 = new AccountManager([
    oauth('a@x.com (Acme)', { accountUuid: 'p1', orgUuid: 'o1' }),
    oauth('a@x.com (Personal)', { accountUuid: 'p1', orgUuid: 'o2' }),
  ], 0.98);
  am1.accounts[0].quota.unified7d = 0.1; // Acme
  am1.accounts[1].quota.unified7d = 0.9; // Personal
  const saved = am1.exportQuotaState();

  // Reverse the order in the new manager — restore must still match by org.
  const am2 = new AccountManager([
    oauth('a@x.com (Personal)', { accountUuid: 'p1', orgUuid: 'o2' }),
    oauth('a@x.com (Acme)', { accountUuid: 'p1', orgUuid: 'o1' }),
  ], 0.98);
  am2.restoreQuotaState(saved);

  assert.equal(am2.accounts[0].quota.unified7d, 0.9); // Personal
  assert.equal(am2.accounts[1].quota.unified7d, 0.1); // Acme
});

const H = 3600_000;
const OPUS = 'claude-opus-5';
const roundTrip = value => JSON.parse(JSON.stringify(value));
const freeze = t => t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 21, 12) });
// Entries with config ids and no upstream ids, so only the id or the name can pair a row.
const entries = list => list.map(([id, name]) => oauth(name, { id }));
function serve(am, sessionId, exclude = null) {
  am.beginSession(sessionId);
  const account = am.getActiveAccount(exclude, OPUS, null, sessionId);
  if (account) am.recordSession(sessionId, account.index, OPUS);
  am.endSession(sessionId);
  return account;
}

test('two entries that swap names each restore the quota their own entry saved, and a pin stays', t => {
  freeze(t);
  const opts = { distributeSessions: true, expiryRouting: { enabled: true, preempt: true } };
  const resets = { a: Date.now() + 8 * H, b: Date.now() + 155 * H };
  const source = new AccountManager(entries([['a', 'alice'], ['b', 'bob']]), 0.98, opts);
  for (const account of source.accounts) {
    Object.assign(account.quota, { unified7d: 0.4, unified7dReset: resets[account.id] });
    account.probing = false;
  }
  assert.equal(serve(source, 'alpha', new Set([1])).id, 'a');
  const restored = new AccountManager(entries([['a', 'bob'], ['b', 'alice']]), 0.98, opts);
  restored.restoreQuotaState(roundTrip(source.exportQuotaState()));
  restored.restoreAffinityState(roundTrip(source.exportAffinityState()));
  for (const account of restored.accounts) assert.equal(account.quota.unified7dReset, resets[account.id], account.id);
  const live = serve(source, 'alpha').id;
  assert.equal(live, 'a');
  assert.equal(serve(restored, 'alpha').id, live, 'the pin is read against its own entry reset');
});

test('a renamed entry restores its own row, and a new entry under its old name takes nothing', t => {
  freeze(t);
  const source = new AccountManager(entries([['a', 'alice'], ['b', 'bob']]), 0.98);
  source.accounts[0].quota.unified7d = 0.1;
  source.accounts[1].quota.unified7d = 0.9;
  const restored = new AccountManager(entries([['a', 'alice'], ['b', 'carol'], ['c', 'bob']]), 0.98);
  restored.restoreQuotaState(roundTrip(source.exportQuotaState()));
  assert.deepEqual(restored.accounts.map(a => a.quota.unified7d), [0.1, 0.9, null]);
});

test('a removed entry\'s row does not pass to a new namesake', t => {
  freeze(t);
  const source = new AccountManager(entries([['a', 'alice'], ['b', 'bob']]), 0.98);
  source.accounts[0].quota.unified7d = 0.1;
  source.accounts[1].quota.unified7d = 0.9;
  const restored = new AccountManager(entries([['a', 'alice'], ['c', 'bob']]), 0.98);
  restored.restoreQuotaState(roundTrip(source.exportQuotaState()));
  assert.deepEqual(restored.accounts.map(a => a.quota.unified7d), [0.1, null]);
});

test('an upstream account added back as a new entry starts with no readings', t => {
  freeze(t);
  const source = new AccountManager([oauth('alice', { id: 'a', accountUuid: 'p1' }), oauth('bob', { id: 'b', accountUuid: 'p2' })], 0.98);
  source.accounts[0].quota.unified7d = 0.1;
  source.accounts[1].quota.unified7d = 0.9;
  const restored = new AccountManager([oauth('alice', { id: 'a', accountUuid: 'p1' }), oauth('robert', { id: 'c', accountUuid: 'p2' })], 0.98);
  restored.restoreQuotaState(roundTrip(source.exportQuotaState()));
  assert.deepEqual(restored.accounts.map(a => a.quota.unified7d), [0.1, null]);
});

test('a Codex account added back as a new entry starts with no readings', t => {
  freeze(t);
  const source = new AccountManager([oauth('bob', { id: 'b', provider: 'codex', accountId: 'w1', userId: 'u1' })], 0.98);
  source.accounts[0].quota.unified7d = 0.9;
  const restored = new AccountManager([oauth('robert', { id: 'c', provider: 'codex', accountId: 'w1', userId: 'u1' })], 0.98);
  restored.restoreQuotaState(roundTrip(source.exportQuotaState()));
  assert.equal(restored.accounts[0].quota.unified7d, null);
});

test('a new Codex entry takes no removed entry\'s row, by name or by workspace', t => {
  freeze(t);
  const source = new AccountManager([oauth('ann', { id: 'a', provider: 'codex' }), oauth('bob', { id: 'b', provider: 'codex', accountId: 'w1' })], 0.98);
  source.accounts[0].quota.unified7d = 0.1;
  source.accounts[1].quota.unified7d = 1;
  const restored = new AccountManager([oauth('ann', { id: 'c', provider: 'codex', accountId: 'w1', userId: 'u1' })], 0.98);
  restored.restoreQuotaState(roundTrip(source.exportQuotaState()));
  assert.equal(restored.accounts[0].quota.unified7d, null);
});

test('a removed entry\'s row does not pass to a new namesake whose upstream id is not known yet', t => {
  freeze(t);
  const source = new AccountManager([oauth('alice', { id: 'a', accountUuid: 'p1' }), oauth('bob', { id: 'b', accountUuid: 'p2' })], 0.98);
  source.accounts[0].quota.unified7d = 0.1;
  source.accounts[1].quota.unified7d = 0.9;
  const restored = new AccountManager([oauth('alice', { id: 'a', accountUuid: 'p1' }), oauth('bob', { id: 'c' })], 0.98);
  restored.restoreQuotaState(roundTrip(source.exportQuotaState()));
  assert.deepEqual(restored.accounts.map(a => a.quota.unified7d), [0.1, null]);
});

test('a removed entry\'s row with no organization does not pass to a new entry in an organization', t => {
  freeze(t);
  const source = new AccountManager([oauth('bob', { id: 'w' }), oauth('bob', { id: 'p', accountUuid: 'p1' })], 0.98);
  source.accounts[0].quota.unified7d = 0.08;
  source.accounts[1].quota.unified7d = 1;
  const restored = new AccountManager([oauth('bob', { id: 'n', accountUuid: 'p1', orgUuid: 'o1' })], 0.98);
  restored.restoreQuotaState(roundTrip(source.exportQuotaState()));
  assert.equal(restored.accounts[0].quota.unified7d, null);
});

test('a live entry\'s row does not pass to a new entry of the same upstream account', t => {
  freeze(t);
  const source = new AccountManager([oauth('bob', { id: 'a', accountUuid: 'p1' })], 0.98);
  source.accounts[0].quota.unified7d = 0.9;
  const restored = new AccountManager([oauth('bob', { id: 'a', accountUuid: 'p1' }), oauth('bob2', { id: 'c', accountUuid: 'p1' })], 0.98);
  restored.restoreQuotaState(roundTrip(source.exportQuotaState()));
  assert.deepEqual(restored.accounts.map(a => a.quota.unified7d), [0.9, null]);
});

test('a row saved without an entry id restores by identity', t => {
  freeze(t);
  const source = new AccountManager(entries([['a', 'alice'], ['b', 'bob']]), 0.98);
  source.accounts[0].quota.unified7d = 0.1;
  source.accounts[1].quota.unified7d = 0.9;
  const legacy = roundTrip(source.exportQuotaState()).map(({ id: _id, ...row }) => row);
  const restored = new AccountManager(entries([['b', 'bob'], ['a', 'alice']]), 0.98);
  restored.restoreQuotaState(legacy);
  assert.deepEqual(restored.accounts.map(a => a.quota.unified7d), [0.9, 0.1]);
});

test('a row whose entry id now names another upstream account is dropped alone', t => {
  freeze(t);
  const source = new AccountManager([oauth('alice', { id: 'a', accountUuid: 'p1' }), oauth('bob', { id: 'b', accountUuid: 'p2' })], 0.98);
  source.accounts[0].quota.unified7d = 0.1;
  source.accounts[1].quota.unified7d = 0.9;
  const restored = new AccountManager([oauth('alice', { id: 'a', accountUuid: 'p3' }), oauth('bob', { id: 'b', accountUuid: 'p2' })], 0.98);
  restored.restoreQuotaState(roundTrip(source.exportQuotaState()));
  assert.deepEqual(restored.accounts.map(a => a.quota.unified7d), [null, 0.9]);
});

test('a restored window whose reset already passed is cleared on first use', () => {
  const am = new AccountManager([oauth('a', { accountUuid: 'p1' })], 0.98);
  am.restoreQuotaState([
    { accountUuid: 'p1', quota: { unified7d: 0.5, unified7dReset: 1000 } }, // reset far in the past
  ]);
  assert.equal(am.accounts[0].quota.unified7d, 0.5); // restored...
  am.refreshExpiredQuotas();
  assert.equal(am.accounts[0].quota.unified7d, null); // ...then cleared as stale
});

test('a limit of 0 in a state file is not restored, nor its remaining; a positive pair is', () => {
  // Written by a version that stored any limit upstream sent: restored as-is, it
  // handed 1 - 0/0 = NaN back to every standard-quota reader.
  const am = new AccountManager([oauth('a', { accountUuid: 'p1' }), oauth('b', { accountUuid: 'p2' }), oauth('c', { accountUuid: 'p3' })], 0.98);
  const resetsAt = new Date(Date.now() + 3600_000).toISOString();
  am.restoreQuotaState([
    { accountUuid: 'p1', quota: { tokensLimit: 0, tokensRemaining: 0, requestsLimit: 0, requestsRemaining: 0, resetsAt } },
    { accountUuid: 'p2', quota: { tokensLimit: 1000, tokensRemaining: 100, requestsLimit: 50, requestsRemaining: 5, resetsAt } },
    { accountUuid: 'p3', quota: { tokensRemaining: 7, requestsRemaining: 3, resetsAt } },
  ]);
  const [a, b, c] = am.accounts;
  assert.equal(am._maxUtilization(a), 0);
  assert.equal(a.quota.tokensLimit, null);
  assert.equal(a.quota.requestsLimit, null);
  assert.equal(a.quota.tokensRemaining, null, 'a refused pair is dropped whole');
  assert.equal(a.quota.requestsRemaining, null, 'a refused pair is dropped whole');
  assert.equal(a.quota.resetsAt, resetsAt, 'the rest of the entry is restored as before');
  assert.equal(b.quota.tokensLimit, 1000);
  assert.equal(b.quota.requestsLimit, 50);
  assert.equal(b.quota.tokensRemaining, 100);
  assert.equal(b.quota.requestsRemaining, 5);
  assert.equal(am._maxUtilization(b), 0.9);
  assert.equal(c.quota.tokensRemaining, 7, 'a remaining saved without a limit is restored as before');
  assert.equal(c.quota.requestsRemaining, 3, 'a remaining saved without a limit is restored as before');
});

const SONNET = 'claude-sonnet-4-5';
const FABLE = 'claude-fable-5';

// One account restored from `quota`, as a state file would restore it.
function restoredWith(quota, extra = {}) {
  const am = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1', ...extra })], 0.98);
  am.restoreQuotaState([{ accountUuid: 'p1', quota }]);
  return am;
}

test('a non-number saved 5-hour reading restores as none: free quota is not tiered paid', () => {
  const now = Date.now();
  const row = (id, extra = {}) => oauth(id, { id, accountUuid: `uuid-${id}`, allowExtraUsage: true, ...extra });
  const fleet = fiveA => {
    const am = new AccountManager([row('a'), row('b')], 0.9);
    const weekly = { unified7dReset: now + 48 * H };
    am.restoreQuotaState(roundTrip([
      { id: 'a', accountUuid: 'uuid-a', quota: { ...weekly, unified7d: 0.95, unified5h: fiveA, unified5hReset: now + 2 * H } },
      { id: 'b', accountUuid: 'uuid-b', quota: { ...weekly, unified7d: 0.97, unified5h: 0.1, unified5hReset: now + 2 * H } },
    ]));
    return am;
  };
  const damaged = fleet('n/a');
  const twin = fleet(null);
  assert.equal(damaged.accounts[0].quota.unified5h, null);
  for (const am of [damaged, twin]) {
    assert.equal(am.fallbackTier(am.accounts[0], OPUS), 'free');
    const pick = am._pickFallback(null, OPUS);
    assert.deepEqual([pick?.account.id, pick?.paid], ['a', false]);
  }

  // The probe goes to the least used account wherever the damaged one sits.
  for (const order of [['a', 'b', 'c'], ['b', 'c', 'a']]) {
    const quotas = {
      a: { unified5h: 'n/a', unified5hReset: now + 2 * H, unified7d: 0.8, unified7dReset: now + 48 * H },
      b: { unified5h: 0.1, unified5hReset: now + 2 * H, unified7d: 0.2, unified7dReset: now + 48 * H },
      c: { unified5h: 0.5, unified5hReset: now + 2 * H, unified7d: 0.5, unified7dReset: now + 48 * H },
    };
    const am = new AccountManager(order.map(id => row(id, { allowExtraUsage: false })), 0.9);
    am.restoreQuotaState(roundTrip(order.map(id => ({ id, accountUuid: `uuid-${id}`, quota: quotas[id] }))));
    for (const a of am.accounts) { am.markRateLimited(a.index, 600); a.throttledAt = 0; }
    am._nextProbeAt = 0;
    assert.equal(am._selectProbe(null, OPUS)?.id, 'b', `pool order ${order.join('')}`);
  }
});

// Each saved value that readers mishandle restores as if it were absent: at
// the readers that went wrong on the bad value, which `observe` reads, the
// account behaves exactly as its twin saved with that field null.
const now = Date.now();
const capHold = 7 * 24 * H + 60_000;
const quotaRows = [
  { field: 'unified5h', quota: { unified5hReset: now + 2 * H, unified5hSeenAt: now - 60_000, unified7d: 0.95, unified7dReset: now + 48 * H },
    extra: { allowExtraUsage: true }, observe: (am, a) => [am._maxUtilization(a, OPUS), am.fallbackTier(a, OPUS)] },
  { field: 'unified7d', quota: { unified7dReset: now + 48 * H }, extra: { allowExtraUsage: true },
    observe: (am, a) => [am._maxUtilization(a, OPUS), am.fallbackTier(a, OPUS)] },
  { field: 'unified7dSonnet', quota: { unified7d: 0.3 }, observe: (am, a) => [am._maxUtilization(a, SONNET)] },
  { field: 'unified7dFable', quota: { unified7d: 0.3 }, observe: (am, a) => [am._maxUtilization(a, FABLE)] },
  // A session reading on a plan with no session window clears unless a reset is pending.
  { field: 'unified5hReset', quota: { unified5h: 0.3, sessionWindowStated: false },
    observe: (am, a) => { am.sweepExpiredQuotas(); return [a.quota.unified5h]; } },
  { field: 'unified7dReset', quota: { unified7d: 0.3 },
    observe: (am, a) => [a.probing, am._governingWeeklyReset(a, OPUS)] },
  // A capped family reading with no reset is released one weekly window after it was seen.
  ...[['unified7dSonnet', SONNET], ['unified7dFable', FABLE]].map(([key, model]) => ({
    field: `${key}Reset`, extra: { maxUsage: 0.9 },
    quota: { [key]: 0.99, [`${key}SeenAt`]: now - capHold, unified7d: 0.3, unified7dReset: now + 48 * H },
    observe: (am, a) => { const reset = am._governingWeeklyReset(a, model); am.sweepExpiredQuotas(); return [reset, a.quota[key]]; },
  })),
  // A spent family reading of unknown age starts its staleness clock now.
  ...['unified7dSonnet', 'unified7dFable'].map(key => ({
    field: `${key}SeenAt`, quota: { [key]: 0.99, [`${key}Reset`]: now + 48 * H },
    observe: (am, a) => { am.sweepExpiredQuotas(); return [a.quota[key]]; },
  })),
  // A forecast runs from when the reading was taken: its stamp, else the learner's last reading.
  // An account with no stamp is left out of the quota series.
  { field: 'unified5hSeenAt', quota: { unified5h: 0.3, unified5hReset: now + 2 * H, unified7d: 0.3, unified7dReset: now + 48 * H },
    observe: am => [am.sampleQuotaSeries(now)] },
  { field: 'unified7dSeenAt', quota: { unified7d: 0.2, unified7dReset: now + 48 * H },
    observe: (am, a) => {
      am.burnRateLearner.observeUtilization(a.index, 'unified7d', 0.1, now - 15 * 60_000);
      am.burnRateLearner.observeUtilization(a.index, 'unified7d', 0.2, now - 10 * 60_000);
      return [am.forecastStatus(a, now)];
    } },
  { field: 'unifiedStatusSeenAt', quota: { unifiedStatus: 'rejected' },
    observe: (am, a) => { am.statusStaleMs = 0; am.sweepExpiredQuotas(); am.sweepExpiredQuotas(); return [a.quota.unifiedStatus]; } },
  ...['tokens', 'requests'].map(dim => ({
    field: `${dim}Remaining`, quota: { [`${dim}Limit`]: 1000 },
    observe: (am, a) => [am._maxUtilization(a), a.quota[`${dim}Limit`]],
  })),
  { field: 'resetsAt', bad: 1e12, quota: { tokensLimit: 1000, tokensRemaining: 100 },
    observe: (am, a) => [buildQuotaSummary([a]).accounts[0].buckets.tokens?.resetAt] },
  { field: 'sessionWindowStated', bad: 'yes', quota: { unified5h: 0.3 },
    observe: (am, a) => [codexUsagePayload(a.quota)] },
  { field: 'weeklyWindowStated', bad: 'yes', quota: {},
    observe: am => [JSON.parse(answerApiCall(am, { auth_index: 'id-a', method: 'GET', url: 'https://api.anthropic.com/api/oauth/usage' }).body.body).error ?? 'read'] },
  { field: 'scopedWeekly', bad: 'fable', quota: {},
    observe: (am, a) => [scopedWeeklyRows(a.quota)] },
  // The usage probe can store this reset, but a Date cannot hold it, so
  // rendering it throws.
  { field: 'unified5hReset', label: 'past the Date range', bad: 8.64e15 + 1, quota: { unified5h: 0.2, unified7d: 0.3 },
    observe: am => {
      try {
        return [JSON.parse(answerApiCall(am, { auth_index: 'id-a', method: 'GET', url: 'https://api.anthropic.com/api/oauth/usage' }).body.body)];
      } catch (err) { return [String(err)]; }
    } },
  // A hold past the Date range also throws when rendered.
  ...[['that is not of its type', 'soon'], ['past the Date range', 8.64e15 + 1]].map(([label, bad]) => ({
    field: 'claudeResetHoldUntil', label, bad, quota: {},
    observe: am => [new ClaudeResetRedeemer(am, { now: () => now }).fleetHoldUntil],
  })),
];

for (const { field, quota, extra, observe, bad = 'n/a', label = 'that is not of its type' } of quotaRows) {
  test(`a saved ${field} ${label} restores as absent`, () => {
    const damaged = restoredWith({ ...quota, [field]: bad }, extra);
    const twin = restoredWith({ ...quota, [field]: null }, extra);
    assert.deepEqual(damaged.accounts[0].quota[field], twin.accounts[0].quota[field]);
    assert.deepEqual(observe(damaged, damaged.accounts[0]), observe(twin, twin.accounts[0]));
  });
}

test('a scopedWeekly bucket that is not an object is dropped, and a bad value in one alone', () => {
  const resetAt = now + 48 * H;
  const restore = scoped => restoredWith({ scopedWeekly: scoped });
  const damaged = restore({ fable: 'x', opus: { utilization: 'n/a', resetAt }, haiku: { utilization: 0.4, resetAt: 'soon' } });
  const twin = restore({ opus: { utilization: null, resetAt }, haiku: { utilization: 0.4, resetAt: null } });
  assert.deepEqual(damaged.accounts[0].quota.scopedWeekly, twin.accounts[0].quota.scopedWeekly);
  const observe = am => {
    const a = am.accounts[0];
    return [scopedWeeklyRows(a.quota), am._scopedWeekly(a, FABLE), am._maxUtilization(a, OPUS), am._governingWeeklyReset(a, 'claude-haiku-4-5')];
  };
  assert.deepEqual(observe(damaged), observe(twin));
});

test('a scopedWeekly reset past the Date range restores as none', () => {
  const restore = resetAt => restoredWith({ scopedWeekly: { opus: { utilization: 0.3, resetAt } } });
  const observe = am => {
    try { return claudeUsagePayload(am.accounts[0].quota); } catch (err) { return String(err); }
  };
  assert.deepEqual(observe(restore(8.64e15 + 1)), observe(restore(null)));
});

test('a scopedWeekly family named __proto__ restores as absent', () => {
  // JSON.parse makes `__proto__` an own key, which no reading can produce.
  for (const bucket of ['{"opus": {"utilization": 1, "resetAt": 9e15}}', '{"opus": {"utilization": "n/a"}}']) {
    const damaged = restoredWith(JSON.parse(`{"unified7d": 0.3, "scopedWeekly": {"__proto__": ${bucket}}}`));
    const twin = restoredWith({ unified7d: 0.3, scopedWeekly: {} });
    assert.deepEqual(damaged.accounts[0].quota.scopedWeekly, twin.accounts[0].quota.scopedWeekly);
    const observe = am => {
      const a = am.accounts[0];
      return [am._scopedWeekly(a, OPUS), am._maxUtilization(a, OPUS), am._isAvailable(a, OPUS), am._governingWeeklyReset(a, OPUS),
        roundTrip(am.exportQuotaState())[0].quota.scopedWeekly];
    };
    assert.deepEqual(observe(damaged), observe(twin));
  }
});

test('a reset of 0 or below, as the usage probe can store, restores unchanged and expires as before', () => {
  const quota = {
    unified5h: 0.4, unified5hReset: 0, unified7d: 0.3, unified7dReset: -1000,
    unified7dSonnet: 0.99, unified7dSonnetReset: -1000, unified7dSonnetSeenAt: now,
    scopedWeekly: { haiku: { utilization: 0.99, resetAt: -1000 } },
  };
  // The same readings held live, which the sweep reads as unset or passed.
  const live = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1', maxUsage: 0.9 })], 0.98);
  Object.assign(live.accounts[0].quota, roundTrip(quota));
  const restored = restoredWith(roundTrip(live.exportQuotaState()[0].quota), { maxUsage: 0.9 });
  for (const [field, value] of Object.entries(quota)) assert.deepEqual(restored.accounts[0].quota[field], value, field);
  const observe = am => {
    const a = am.accounts[0];
    am.sweepExpiredQuotas();
    return [a.quota.unified7d, a.quota.unified7dSonnet, a.quota.scopedWeekly, am._maxUtilization(a, 'claude-haiku-4-5'), am.capBars(a, 'claude-haiku-4-5')];
  };
  assert.deepEqual(observe(restored), observe(live));
});

test('a reset before the Date range, as the usage probe can store, expires as before and renders', () => {
  const quota = {
    unified7d: 0.3, unified7dReset: -1e16,
    unified7dSonnet: 0.99, unified7dSonnetReset: -1e16, unified7dSonnetSeenAt: now,
    scopedWeekly: { haiku: { utilization: 0.99, resetAt: -1e16 } },
  };
  const live = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1', maxUsage: 0.9 })], 0.98);
  Object.assign(live.accounts[0].quota, roundTrip(quota));
  const restored = restoredWith(roundTrip(live.exportQuotaState()[0].quota), { maxUsage: 0.9 });
  assert.doesNotThrow(() => claudeUsagePayload(restored.accounts[0].quota));
  const observe = am => {
    const a = am.accounts[0];
    am.sweepExpiredQuotas();
    return [a.quota.unified7d, a.quota.unified7dSonnet, a.quota.scopedWeekly, am._maxUtilization(a, 'claude-haiku-4-5'), am.capBars(a, 'claude-haiku-4-5')];
  };
  assert.deepEqual(observe(restored), observe(live));
});

// The cut at 64 characters can fall just after a space or inside a surrogate
// pair, and the stored text keeps what the cut left.
const longHeaderCuts = [
  ['after a space', ' z', / $/], ['through a surrogate pair', '\u{1F600}z', /\uD83D$/],
  ['through the pair of U+12F90', '\u{12F90}z', /\uD80B$/],
];
for (const [label, tail, end] of longHeaderCuts) {
  test(`a resetsAt cut from a long header ${label} restores as the live path stored it`, t => {
    freeze(t);
    const header = `Thu, 31 Dec 2026 10:00:00 GMT (${'x'.repeat(32)}${tail}`;
    const live = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1' })], 0.98);
    live.updateQuota(0, {
      'anthropic-ratelimit-tokens-limit': '1000', 'anthropic-ratelimit-tokens-remaining': '0', 'anthropic-ratelimit-tokens-reset': header,
    });
    const saved = roundTrip(live.exportQuotaState()[0].quota);
    assert.match(saved.resetsAt, end);
    const restored = restoredWith(saved);
    assert.equal(restored.accounts[0].quota.resetsAt, saved.resetsAt);
    const summary = am => buildQuotaSummary([am.accounts[0]]).accounts[0].buckets.tokens?.resetAt;
    assert.deepEqual(summary(restored), summary(live));
    t.mock.timers.setTime(Date.UTC(2027, 0, 1));
    const observe = am => { am.sweepExpiredQuotas(); return [am.accounts[0].quota.tokensRemaining, am.accounts[0].quota.tokensLimit]; };
    assert.deepEqual(observe(restored), observe(live));
    assert.deepEqual(observe(live), [null, null]);
  });
}

test('a resetsAt saved verbatim from a header with a double space clears its spent counter once it passes', t => {
  freeze(t);
  const resetsAt = 'Sat Jan  2 10:00:00 2027';
  const am = restoredWith({ tokensLimit: 1000, tokensRemaining: 0, resetsAt }, { maxUsage: 0.9 });
  const a = am.accounts[0];
  assert.equal(am._isAvailable(a), false);
  t.mock.timers.setTime(Date.UTC(2027, 0, 3));
  am.sweepExpiredQuotas();
  assert.deepEqual([a.quota.tokensRemaining, a.quota.tokensLimit, a.quota.resetsAt], [null, null, null]);
  assert.equal(am._isAvailable(a), true);
});

test('a valid saved reading restores unchanged, 0 and readings over 1 included', () => {
  const quota = {
    unified5h: 0, unified7d: 1.2, unified7dSonnet: 0.5, unified7dFable: 1,
    unified5hReset: now + H, unified7dReset: now + 48 * H, unified7dSonnetReset: now + 48 * H, unified7dFableReset: now + 48 * H,
    unified5hSeenAt: now - 1, unified7dSeenAt: now - 2, unified7dSonnetSeenAt: now - 3, unified7dFableSeenAt: now - 4,
    unifiedStatus: 'allowed', unifiedStatusSeenAt: now - 5,
    tokensLimit: 1000, tokensRemaining: 0, requestsLimit: 50, requestsRemaining: 50, resetsAt: new Date(now + H).toISOString(),
    scopedWeekly: { opus: { utilization: 0.3, resetAt: now + 48 * H }, haiku: { utilization: null, resetAt: null } },
    sessionWindowStated: true, weeklyWindowStated: false,
  };
  const am = restoredWith(roundTrip(quota));
  for (const [field, value] of Object.entries(quota)) assert.deepEqual(am.accounts[0].quota[field], value, field);
});

test('a dropped field keeps its reset and stamp, and the next save writes it as null', () => {
  const am = restoredWith({ unified5h: 'n/a', unified5hReset: now + H, unified5hSeenAt: now - 60_000, unified7d: 0.4 });
  const q = am.accounts[0].quota;
  assert.equal(q.unified5hReset, now + H);
  assert.equal(q.unified5hSeenAt, now - 60_000);
  const [entry] = roundTrip(am.exportQuotaState());
  assert.equal(entry.quota.unified5h, null);
  assert.equal(entry.quota.unified7d, 0.4);
});

test('restoreQuotaState ignores a non-array / missing payload', () => {
  const am = new AccountManager([oauth('a', { accountUuid: 'p1' })], 0.98);
  am.restoreQuotaState(undefined);
  am.restoreQuotaState(null);
  assert.equal(am.accounts[0].quota.unified7d, null); // unchanged, no throw
});

test('getStatePath sits beside the config as a .state.json sibling', () => {
  const prev = process.env.TEAMCLAUDE_CONFIG;
  process.env.TEAMCLAUDE_CONFIG = '/tmp/teamclaude-xyz.json';
  try {
    assert.equal(getStatePath(), '/tmp/teamclaude-xyz.state.json');
  } finally {
    if (prev === undefined) delete process.env.TEAMCLAUDE_CONFIG;
    else process.env.TEAMCLAUDE_CONFIG = prev;
  }
});
