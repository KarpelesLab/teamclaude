import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { getStatePath } from '../src/config.js';
import { buildQuotaSummary } from '../src/quota-summary.js';
import { answerApiCall, claudeUsagePayload, codexUsagePayload } from '../src/cliproxy-api.js';
import { scopedWeeklyRows } from '../src/dashboard.js';
import { ClaudeResetRedeemer, parseResetStatus } from '../src/claude-resets.js';
import { normalizeUsagePayload } from '../src/oauth.js';
import { NOW, DAY, secs, STALE_MS } from '../test-helpers/quota-table.js';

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

test('restored with no weekly window, the first response naming one ends probing once', () => {
  const fleet = () => [oauth('a', { accountUuid: 'p1' }), oauth('b', { accountUuid: 'p2' })];
  const am1 = new AccountManager(fleet(), 0.98);
  am1.accounts[0].quota.unified5h = 0.3;
  Object.assign(am1.accounts[1].quota, { unified7d: 0.2, unified7dReset: Date.now() + 30 * 60_000 });
  const am2 = new AccountManager(fleet(), 0.98);
  am2.restoreQuotaState(am1.exportQuotaState());
  const a = am2.accounts[0];
  assert.equal(a.quota.unified5h, 0.3);
  const flags = () => ({ probing: a.probing, requalify: !!a.requalify });
  assert.deepEqual(flags(), { probing: true, requalify: false }, 'restore keeps probing an unknown weekly window');
  assert.equal(am2.selectActiveAccount()?.name, 'a', 'startup probes the unknown window first');
  assert.deepEqual(flags(), { probing: true, requalify: false }, 'startup selection probes it');

  // a's window resets after b's, so the re-rank moves traffic to b.
  const reset = String(Math.floor((Date.now() + 3600_000) / 1000));
  am2.updateQuota(0, { 'anthropic-ratelimit-unified-7d-utilization': '0.4', 'anthropic-ratelimit-unified-7d-reset': reset });
  assert.deepEqual(flags(), { probing: false, requalify: true }, 'the learned window asks for one re-rank');
  assert.equal(am2.getActiveAccount()?.name, 'b', 'the re-rank picks the sooner reset');
  assert.equal(a.requalify, false, 'selection consumes the re-rank');
  am2.updateQuota(0, { 'anthropic-ratelimit-unified-7d-utilization': '0.5', 'anthropic-ratelimit-unified-7d-reset': reset });
  assert.deepEqual(flags(), { probing: false, requalify: false }, 'a later reading does not re-rank again');
  assert.equal(am2.getActiveAccount()?.name, 'b', 'b stays the active account');
});

// A saved weekly reset that has passed is swept at startup, so only startup
// selection can arm the probe that re-ranks on the account's next window.
test('restored with a weekly window that has since reset, startup selection probes it again', () => {
  const am1 = new AccountManager([oauth('a', { accountUuid: 'p1' })], 0.98);
  Object.assign(am1.accounts[0].quota, { unified7d: 0.4, unified7dReset: Date.now() - 3600_000 });
  const am2 = new AccountManager([oauth('a', { accountUuid: 'p1' })], 0.98);
  am2.restoreQuotaState(am1.exportQuotaState());
  const a = am2.accounts[0];
  assert.equal(a.probing, false, 'restore takes a saved window as known');
  am2.selectActiveAccount();
  assert.deepEqual({ reset: a.quota.unified7dReset, probing: a.probing }, { reset: null, probing: true });

  const reset = String(Math.floor((Date.now() + 6 * 86400_000) / 1000));
  am2.updateQuota(0, { 'anthropic-ratelimit-unified-7d-utilization': '0.1', 'anthropic-ratelimit-unified-7d-reset': reset });
  assert.equal(a.requalify, true, 'the new window asks for a re-rank');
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

test('an older row whose spent reading came in after its reset passed restores as held', () => {
  // Saved by a version with no reset records, with no sweep between the reset
  // passing and the reading: that reading belongs to the next week (#855).
  const now = Date.now();
  const am = new AccountManager([oauth('a', { accountUuid: 'p1' })], 0.98);
  am.restoreQuotaState([
    { accountUuid: 'p1', quota: { unified7d: 0.99, unified7dReset: now - 2 * 3600_000, unified7dSeenAt: now - 3600_000 } },
  ]);
  am.refreshExpiredQuotas();
  assert.equal(am.accounts[0].quota.unified7d, 0.99, 'the passed reset does not erase the later reading');
  assert.equal(am.unavailableReason(am.accounts[0]), 'quota');
});

test('restating an older row\'s passed reset does not free its reading early', () => {
  const now = Math.floor(Date.now() / 1000) * 1000;
  const am = new AccountManager([oauth('a', { accountUuid: 'p1' })], 0.98);
  am.restoreQuotaState([
    { accountUuid: 'p1', quota: { unified5h: 0.99, unified5hReset: now - 60_900, unified5hSeenAt: now - 60_500 } },
  ]);
  for (const reset of [now + 4 * 3600_000, now - 60_000]) {
    am.updateQuota(0, { 'anthropic-ratelimit-unified-5h-reset': String(reset / 1000) });
  }
  am.refreshExpiredQuotas();
  assert.equal(am.accounts[0].quota.unified5h, 0.99);
});

test('an older row\'s refusal ends with the reset that passed before a later reading', () => {
  const now = Date.now();
  const am = new AccountManager([oauth('a', { accountUuid: 'p1' })], 0.98);
  am.restoreQuotaState([
    { accountUuid: 'p1', quota: {
      unified5h: 0.1, unified5hReset: now - 60_000, unified5hSeenAt: now - 30_000,
      unifiedStatus: 'rejected', unifiedStatusSeenAt: now - 90_000,
    } },
  ]);
  assert.equal(am.accounts[0].quota.unified5h, 0.1);
  assert.equal(am.unavailableReason(am.accounts[0]), null);
});

test('an older row\'s refusal outlasts the passed reset of a window the plan does not meter', () => {
  const now = Date.now();
  const am = new AccountManager([oauth('a', { accountUuid: 'p1' })], 0.98);
  am.restoreQuotaState([
    { accountUuid: 'p1', quota: {
      unified5h: 0.2, unified5hReset: now + 3600_000, unified5hSeenAt: now - 60_000,
      unified7d: 0.1, unified7dReset: now - 120_000, unified7dSeenAt: now - 60_000, weeklyWindowStated: false,
      unifiedStatus: 'rejected', unifiedStatusSeenAt: now - 180_000,
    } },
  ]);
  assert.equal(am.accounts[0].quota.unifiedStatus, 'rejected');
});

test('an older row\'s refusal does not end at restore with a reset still ahead of the clock', () => {
  const now = Date.now();
  const am = new AccountManager([oauth('a', { accountUuid: 'p1' })], 0.98);
  am.restoreQuotaState([
    { accountUuid: 'p1', quota: {
      unified5h: 0.1, unified5hReset: now + 60_000, unified5hSeenAt: now + 90_000,
      unifiedStatus: 'rejected', unifiedStatusSeenAt: now - 30_000, unifiedStatusWindows: ['5h'],
    } },
  ]);
  assert.equal(am.accounts[0].quota.unifiedStatus, 'rejected');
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
  test(`a saved ${field} ${label} restores as absent`, t => {
    // A restore dates a refusal that has no time, so both take place at one time.
    t.mock.timers.enable({ apis: ['Date'], now });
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

// A stored reset that has already passed, whether it sits alone (its reading
// absent) or beside a reading no sweep has reached yet, must not erase the next
// reading that arrives without a reset, revive a spent account, or clear a
// later rejection.
const MONTH_STALE = { familyStaleMs: 30 * DAY, statusStaleMs: 30 * DAY };
const SHORT = { unified5h: '5h', unified7d: '7d' };
const PAYLOAD_KEY = { unified5h: 'five_hour', unified7d: 'seven_day' };
const resetless = {
  updateQuota: (am, field) => am.updateQuota(0, { [`anthropic-ratelimit-unified-${SHORT[field]}-utilization`]: '0.99' }, null, 200),
  applyUsageData: (am, field) => am.applyUsageData(0, normalizeUsagePayload({ [PAYLOAD_KEY[field]]: { utilization: 99, resets_at: null } })),
};
// Account a (maxUsage 0.9) and a backup b with quota left, at NOW.
function cappedPair(t) {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([
    oauth('a', { id: 'id-a', accountUuid: 'p1', maxUsage: 0.9, priority: 0, expiresAt: NOW + 30 * DAY }),
    oauth('b', { id: 'id-b', accountUuid: 'p2', priority: 1, expiresAt: NOW + 30 * DAY }),
  ], 0.98, MONTH_STALE);
  Object.assign(am.accounts[1].quota, { unified5h: 0.1, unified5hReset: NOW + 4 * H, unified7d: 0.1, unified7dReset: NOW + 100 * H });
  return am;
}
// What a resetless 0.99 reading leaves on a: the reading, who is picked, and
// the cap it trips. The pick and the cap check both sweep passed resets, so
// the pick runs first, as on a request: a cap check first could repair the
// state the pick is meant to be judged on.
function afterResetless(am, path, field) {
  resetless[path](am, field);
  const a = am.accounts[0];
  const reading = a.quota[field];
  const picked = am.getActiveAccount()?.name;
  return { reading, cap: am.capExceeded(a), picked };
}
const capped = field => ({ reading: 0.99, cap: field, picked: 'b' });
// Every field and path, each on a fresh pair: `arrange` leaves a passed reset
// on a; the table names each combination where a 0.99 reading was erased and a
// was picked past its cap over b.
function passedResetTable(t, fields, arrange) {
  const got = {}, want = {};
  for (const field of fields) {
    for (const path of Object.keys(resetless)) {
      t.mock.timers.reset();
      const am = cappedPair(t);
      arrange(am, field);
      got[`${field} via ${path}`] = afterResetless(am, path, field);
      want[`${field} via ${path}`] = capped(field);
    }
  }
  assert.deepEqual(got, want);
}

for (const path of Object.keys(resetless)) {
  test(`a damaged row restored as absent beside a reset that passes still caps a resetless 0.99 reading from ${path}`, t => {
    const got = {}, want = {};
    for (const field of ['unified7d', 'unified5h']) {
      t.mock.timers.reset();
      const am = cappedPair(t);
      am.restoreQuotaState(roundTrip([{ id: 'id-a', accountUuid: 'p1', quota: { [field]: 'n/a', [`${field}Reset`]: NOW + H } }]));
      t.mock.timers.tick(2 * H);
      am.sweepExpiredQuotas();
      got[field] = afterResetless(am, path, field);
      want[field] = capped(field);
    }
    assert.deepEqual(got, want);
  });
}

test('a live reading whose reset passes before any sweep does not erase the resetless 0.99 reading that follows', t => {
  passedResetTable(t, ['unified7d', 'unified5h'], (am, field) => {
    am.updateQuota(0, {
      [`anthropic-ratelimit-unified-${SHORT[field]}-utilization`]: '0.5',
      [`anthropic-ratelimit-unified-${SHORT[field]}-reset`]: secs(NOW + H),
    }, null, 200);
    t.mock.timers.tick(2 * H);
  });
});

test('a saved null reading beside a reset that passes does not erase a resetless 0.99 reading', t => {
  passedResetTable(t, ['unified7d', 'unified5h'], (am, field) => {
    am.restoreQuotaState(roundTrip([{ id: 'id-a', accountUuid: 'p1', quota: { [field]: null, [`${field}Reset`]: NOW + H } }]));
    t.mock.timers.tick(2 * H);
    am.sweepExpiredQuotas();
  });
});

test('a header reset with no reading, once passed, does not erase a resetless 0.99 reading', t => {
  passedResetTable(t, ['unified7d', 'unified5h'], (am, field) => {
    am.updateQuota(0, { [`anthropic-ratelimit-unified-${SHORT[field]}-reset`]: secs(NOW + H) }, null, 200);
    t.mock.timers.tick(2 * H);
    am.sweepExpiredQuotas();
  });
});

test('a resetless 0.99 Codex reading after a live reading whose reset passed before any sweep caps the account', t => {
  const codexEntry = (name, extra) => oauth(name, { provider: 'codex', accountId: `w-${name}`, userId: `u-${name}`, expiresAt: NOW + 30 * DAY, ...extra });
  const got = {}, want = {};
  for (const [field, minutes] of [['unified7d', '10080'], ['unified5h', '300']]) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = new AccountManager([codexEntry('a', { id: 'id-a', maxUsage: 0.9, priority: 0 }), codexEntry('b', { id: 'id-b', priority: 1 })], 0.98, MONTH_STALE);
    Object.assign(am.accounts[1].quota, { unified7d: 0.1, unified7dReset: NOW + 100 * H });
    Object.assign(am.accounts[0].quota, { [field]: 0.5, [`${field}Reset`]: NOW + H, [`${field}SeenAt`]: NOW });
    t.mock.timers.tick(2 * H);
    am.updateQuota(0, { 'x-codex-primary-used-percent': '99', 'x-codex-primary-window-minutes': minutes }, 'gpt-5.6-sol', 200);
    const a = am.accounts[0];
    const reading = a.quota[field];
    const picked = am.getActiveAccount(null, null, null, null, 'codex')?.name;
    got[field] = { reading, cap: am.capExceeded(a), picked };
    want[field] = capped(field);
  }
  assert.deepEqual(got, want);
});

test('a passed weekly reset with no reading does not offer a Fable-exhausted account for Fable', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1', expiresAt: NOW + 30 * DAY })], 0.98, MONTH_STALE);
  am.restoreQuotaState(roundTrip([{ id: 'id-a', accountUuid: 'p1', quota: {
    unified7d: 'n/a', unified7dReset: NOW + 60_000,
    unified7dFable: 1, unified7dFableReset: NOW + H, unified7dFableSeenAt: NOW,
  } }]));
  t.mock.timers.tick(61_000);
  const picks = [0, 1, 2].map(() => am.getActiveAccount(null, FABLE)?.name);
  assert.deepEqual(picks, [undefined, undefined, undefined], 'a Fable request is routed to an account whose Fable bucket is spent');
});

// A weekly reading saved as null carries no damage marker, which is the state
// a second restart leaves the damaged row above in, so its passed reset still
// reads as the soonest reset.
test('a weekly reading saved as null beside a reset that passes does not offer a Fable-exhausted account for Fable', t => {
  const row = unified7d => [{ id: 'id-a', accountUuid: 'p1', quota: {
    unified7d, unified7dReset: NOW + 60_000,
    unified7dFable: 1, unified7dFableReset: NOW + H, unified7dFableSeenAt: NOW,
  } }];
  const manager = () => new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1', expiresAt: NOW + 30 * DAY })], 0.98, MONTH_STALE);
  const got = {};
  for (const saved of ['null', 'restartedDamaged']) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    let state = roundTrip(row(null));
    if (saved === 'restartedDamaged') {
      const first = manager();
      first.restoreQuotaState(roundTrip(row('n/a')));
      state = roundTrip(first.exportQuotaState());
    }
    const am = manager();
    am.restoreQuotaState(state);
    t.mock.timers.tick(61_000);
    got[saved] = [0, 1, 2].map(() => am.getActiveAccount(null, FABLE)?.name);
  }
  const none = [undefined, undefined, undefined];
  assert.deepEqual(got, { null: none, restartedDamaged: none }, 'a Fable request is routed to an account whose Fable bucket is spent');
});

// The soonest-reset fallback revives a weekly-rejected account on its lapsed
// weekly reset by design, and that reset says nothing about a Fable bucket.
// Account a alone, Fable spent, after a weekly 429 whose reset has lapsed.
function weekly429FableSpent(t) {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1', expiresAt: NOW + 30 * DAY })], 0.98, MONTH_STALE);
  Object.assign(am.accounts[0].quota, { unified7dFable: 1, unified7dFableReset: NOW + H, unified7dFableSeenAt: NOW });
  am.updateQuota(0, {
    'anthropic-ratelimit-unified-status': 'rejected',
    'anthropic-ratelimit-unified-7d-status': 'rejected',
    'anthropic-ratelimit-unified-7d-reset': secs(NOW + 60_000),
  }, null, 429);
  am.markRateLimited(0, 30);
  t.mock.timers.tick(61_000);
  return am;
}

test('a weekly 429 whose reset lapses does not offer a Fable-exhausted account for Fable', t => {
  const am = weekly429FableSpent(t);
  const picks = [0, 1, 2].map(() => am.getActiveAccount(null, FABLE)?.name);
  assert.deepEqual(picks, [undefined, undefined, undefined], 'a Fable request is routed to an account whose Fable bucket is spent');
});

test('a weekly 429 whose reset lapses still revives a Fable-exhausted account for other models', t => {
  const am = weekly429FableSpent(t);
  // With the probe spent only the soonest-reset fallback can answer.
  am._nextProbeAt = Date.now() + 60_000;
  assert.equal(am.getActiveAccount(null, OPUS)?.name, 'a');
});

// Refusing Fable must not spend the lapsed reset that revives the account for
// the models it can still serve.
test('a Fable request on a Fable-exhausted account leaves it revivable for other models', t => {
  const am = weekly429FableSpent(t);
  am._nextProbeAt = Date.now() + 60_000;
  am.getActiveAccount(null, FABLE);
  assert.equal(am.getActiveAccount(null, OPUS)?.name, 'a');
});

test('a resetless spent Fable reading after its passed 7d_oi reset keeps barring Fable', t => {
  const am = cappedPair(t);
  am.updateQuota(0, {
    'anthropic-ratelimit-unified-7d_oi-utilization': '0.5', 'anthropic-ratelimit-unified-7d_oi-reset': secs(NOW + H),
  }, FABLE, 200);
  t.mock.timers.tick(2 * H);
  am.updateQuota(0, { 'anthropic-ratelimit-unified-7d_oi-utilization': '0.99' }, FABLE, 200);
  const q = am.accounts[0].quota;
  assert.deepEqual({ reading: q.unified7dFable, picked: am.getActiveAccount(null, FABLE)?.name }, { reading: 0.99, picked: 'b' });
});

// A lapsed 5-hour reset does not end a weekly window still spent until its own
// reset, so the soonest-reset fallback must not revive the account on it.
test('a lapsed 5-hour reset with no reading does not revive an account whose week is spent', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1', expiresAt: NOW + 30 * DAY })], 0.98, MONTH_STALE);
  Object.assign(am.accounts[0].quota, { unified7d: 0.99, unified7dReset: NOW + 100 * H, unified7dSeenAt: NOW });
  am.updateQuota(0, { 'anthropic-ratelimit-unified-5h-reset': secs(NOW + 60_000) }, null, 200);
  t.mock.timers.tick(61_000);
  // The revalidation probe is spent, so only the soonest-reset fallback could pick.
  am._nextProbeAt = Date.now() + 60_000;
  assert.equal(am.getActiveAccount()?.name, undefined, 'an account whose week is spent is revived on a lapsed 5-hour reset');
});

// A rejection on the same response comes from upstream, so it stands whatever
// happened to the passed reset.
test('a resetless reading on a response that says rejected keeps the rejection', t => {
  const got = {}, want = {};
  for (const status of [200, 429]) {
    t.mock.timers.reset();
    const am = cappedPair(t);
    am.updateQuota(0, { 'anthropic-ratelimit-unified-7d-utilization': '0.5', 'anthropic-ratelimit-unified-7d-reset': secs(NOW + H) }, null, 200);
    t.mock.timers.tick(2 * H);
    am.updateQuota(0, {
      'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-7d-status': 'rejected',
      'anthropic-ratelimit-unified-7d-utilization': '0.99',
    }, null, status);
    const q = am.accounts[0].quota;
    const onResponse = { reading: q.unified7d, status: q.unifiedStatus };
    // The next request sweeps too, so both must survive it, past a 429's hold.
    if (status === 429) am.markRateLimited(0, 30);
    t.mock.timers.tick(31_000);
    const picked = am.getActiveAccount()?.name;
    const next = { reading: am.accounts[0].quota.unified7d, status: am.accounts[0].quota.unifiedStatus, picked };
    got[status] = { onResponse, next };
    want[status] = { onResponse: { reading: 0.99, status: 'rejected' }, next: { reading: 0.99, status: 'rejected', picked: 'b' } };
  }
  assert.deepEqual(got, want);
});

// A rejection seen after a window ended is about a later window, so that
// window's passed reset must not clear it.
test('a resetless reading that drops a passed shared reset keeps a rejection seen after that reset', t => {
  const got = {}, want = {};
  for (const path of ['updateQuota', 'applyUsageData']) {
    t.mock.timers.reset();
    const am = cappedPair(t);
    am.updateQuota(0, {
      'anthropic-ratelimit-unified-7d-reset': secs(NOW + H),
      'anthropic-ratelimit-unified-5h-utilization': '0.85', 'anthropic-ratelimit-unified-5h-reset': secs(NOW + 4 * H),
    }, null, 200);
    t.mock.timers.tick(2 * H);
    am.updateQuota(0, { 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-5h-status': 'rejected' }, null, 200);
    t.mock.timers.tick(1000);
    if (path === 'updateQuota') am.updateQuota(0, { 'anthropic-ratelimit-unified-7d-utilization': '0.4' }, null, 200);
    else am.applyUsageData(0, normalizeUsagePayload({ seven_day: { utilization: 40, resets_at: null }, five_hour: { utilization: null, resets_at: new Date(NOW + 4 * H).toISOString() } }));
    // Picked first: the pick sweeps, and the reading must survive it as well.
    const picked = am.getActiveAccount()?.name;
    const q = am.accounts[0].quota;
    got[path] = { status: q.unifiedStatus, reading: q.unified7d, picked };
    want[path] = { status: 'rejected', reading: 0.4, picked: 'b' };
  }
  assert.deepEqual(got, want);
});

// A window ends at its reset, so a rejection seen at that instant is already
// about the next window, just as one seen a millisecond later is.
test('a rejection seen exactly at the reset that ends its window is kept', t => {
  const got = {}, want = {};
  for (const after of [0, 1]) {
    t.mock.timers.reset();
    const am = cappedPair(t);
    const reset = NOW + 2 * H;
    const week = { 'anthropic-ratelimit-unified-7d-utilization': '0.2', 'anthropic-ratelimit-unified-7d-reset': secs(NOW + 3 * DAY) };
    am.updateQuota(0, { 'anthropic-ratelimit-unified-5h-utilization': '0.5', 'anthropic-ratelimit-unified-5h-reset': secs(reset), ...week }, null, 200);
    t.mock.timers.tick(reset + after - Date.now());
    am.updateQuota(0, { 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-5h-status': 'rejected', ...week }, null, 200);
    const q = am.accounts[0].quota;
    const onResponse = q.unifiedStatus;
    t.mock.timers.tick(31_000);
    am._nextProbeAt = Date.now() + DAY;
    const picked = am.getActiveAccount()?.name;
    got[after] = { onResponse, status: q.unifiedStatus, picked };
    want[after] = { onResponse: 'rejected', status: 'rejected', picked: 'b' };
  }
  assert.deepEqual(got, want);
});

// A spent shared-window reading seen a minute ago keeps the soonest-reset
// fallback from picking the account, whether or not the reading has a reset.
test('a lapsed 5-hour reset does not revive an account whose resetless weekly reading is still held', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1', expiresAt: NOW + 30 * DAY })], 0.98, MONTH_STALE);
  Object.assign(am.accounts[0].quota, { unified7d: 0.99, unified7dReset: null, unified7dSeenAt: NOW });
  am.updateQuota(0, { 'anthropic-ratelimit-unified-5h-reset': secs(NOW + 60_000) }, null, 200);
  t.mock.timers.tick(61_000);
  am._nextProbeAt = Date.now() + 60_000;
  const picks = [0, 1, 2].map(() => am.getActiveAccount()?.name);
  assert.deepEqual(picks, [undefined, undefined, undefined], 'a held spent week is revived on a lapsed 5-hour reset');
});

// Like _nearQuotaBucket, the fallback checks the shared weekly bucket
// against the threshold of the bucket that applies to the model. Account a
// alone, its shared week at 0.9, after a 5-hour 429 whose reset has lapsed:
// the Fable pick the fallback makes under `thresholds`.
function fallbackFablePick(t, thresholds) {
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1', expiresAt: NOW + 30 * DAY })], { default: 0.98, ...thresholds }, MONTH_STALE);
  Object.assign(am.accounts[0].quota, {
    unified7d: 0.9, unified7dReset: NOW + 100 * H, unified7dSeenAt: NOW,
    unified7dFable: 0.1, unified7dFableReset: NOW + 100 * H, unified7dFableSeenAt: NOW,
  });
  am.updateQuota(0, {
    'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-5h-status': 'rejected',
    'anthropic-ratelimit-unified-5h-reset': secs(NOW + 60_000),
  }, null, 429);
  t.mock.timers.tick(61_000);
  am._nextProbeAt = Date.now() + 60_000;
  return am.getActiveAccount(null, FABLE)?.name;
}

test('the soonest-reset fallback judges the shared week by the threshold that governs the model', t => {
  const run = thresholds => fallbackFablePick(t, thresholds);
  assert.deepEqual({
    fableLooser: run({ unified7d: 0.85, unified7dFable: 0.98 }),
    fableTighter: run({ unified7d: 0.98, unified7dFable: 0.85 }),
  }, { fableLooser: 'a', fableTighter: undefined });
});

// Guards the looser case apart from the two-case row above. The fleet default
// sits under the shared reading too, so only the Fable threshold admits a.
test('the soonest-reset fallback revives an account whose shared week is under the Fable threshold', t => {
  assert.equal(fallbackFablePick(t, { default: 0.85, unified7d: 0.85, unified7dFable: 0.98 }), 'a');
});

test('the synthetic retry-after names the weekly reset an account threshold holds it to', async t => {
  const { retryWait } = await import('../src/server.js');
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1', expiresAt: NOW + 30 * DAY, switchThreshold: { unified7d: 0.85 } })], 0.98, MONTH_STALE);
  const weekly = NOW + 72 * H;
  Object.assign(am.accounts[0].quota, { unified7d: 0.9, unified7dReset: weekly, unified7dSeenAt: NOW });
  am.updateQuota(0, { 'anthropic-ratelimit-unified-5h-reset': secs(NOW + 30_000) }, null, 200);
  t.mock.timers.tick(60_000);
  am._nextProbeAt = Date.now() + 60_000;
  assert.equal(am.getActiveAccount()?.name, undefined);
  assert.deepEqual(retryWait(am, am.accounts), { seconds: (weekly - Date.now()) / 1000, resetAt: weekly, window: 'seven_day' });
});

// A reset that arrives alone after the held reading, but is dated before that
// reading was seen, ended a window before it.
test('a late reset with no reading does not end a resetless 0.99 reading seen after it', t => {
  const late = {
    updateQuota: am => am.updateQuota(0, { 'anthropic-ratelimit-unified-7d-reset': secs(NOW + H) }, null, 200),
    applyUsageData: am => am.applyUsageData(0, normalizeUsagePayload({ seven_day: { utilization: null, resets_at: new Date(NOW + H).toISOString() } })),
  };
  const got = {}, want = {};
  for (const [path, arrive] of Object.entries(late)) {
    t.mock.timers.reset();
    const am = cappedPair(t);
    t.mock.timers.tick(2 * H);
    const a = am.accounts[0];
    const state = () => {
      const reading = a.quota.unified7d;
      const picked = am.getActiveAccount()?.name;
      return { reading, cap: am.capExceeded(a), picked };
    };
    resetless.updateQuota(am, 'unified7d');
    const before = state();
    t.mock.timers.tick(1000);
    arrive(am);
    got[path] = { before, after: state() };
    want[path] = { before: capped('unified7d'), after: capped('unified7d') };
  }
  assert.deepEqual(got, want);
});

const lowResetless = {
  updateQuota: (am, field) => am.updateQuota(0, { [`anthropic-ratelimit-unified-${SHORT[field]}-utilization`]: '0.1' }, null, 200),
  applyUsageData: (am, field) => am.applyUsageData(0, normalizeUsagePayload({ [PAYLOAD_KEY[field]]: { utilization: 10, resets_at: null } })),
};
// Which window a `rejected` was about is not recorded, so the end of one
// window must not clear a rejection that may be about the other.
test('a resetless reading that drops a passed reset keeps a rejection of the other shared window', t => {
  const got = {}, want = {};
  for (const [dropped, rejected] of [['unified5h', 'unified7d'], ['unified7d', 'unified5h']]) {
    for (const path of Object.keys(lowResetless)) {
      t.mock.timers.reset();
      const am = cappedPair(t);
      am.updateQuota(0, {
        'anthropic-ratelimit-unified-status': 'rejected', [`anthropic-ratelimit-unified-${SHORT[rejected]}-status`]: 'rejected',
        [`anthropic-ratelimit-unified-${SHORT[rejected]}-reset`]: secs(NOW + 3 * H),
        [`anthropic-ratelimit-unified-${SHORT[dropped]}-reset`]: secs(NOW + H),
      }, null, 429);
      t.mock.timers.tick(2 * H);
      // A probe naming no session window says the plan meters none, which
      // clears a session rejection on its own; this one names it.
      if (path === 'applyUsageData' && rejected === 'unified5h') {
        am.applyUsageData(0, normalizeUsagePayload({
          seven_day: { utilization: 10, resets_at: null },
          five_hour: { utilization: 50, resets_at: new Date(NOW + 3 * H).toISOString() },
        }));
      } else lowResetless[path](am, dropped);
      // The rejection alone keeps a out, so the dropped window's new reading
      // is checked too, after the pick has swept.
      const picked = am.getActiveAccount()?.name;
      const q = am.accounts[0].quota;
      got[`${dropped} via ${path}`] = { status: q.unifiedStatus, reading: q[dropped], picked };
      want[`${dropped} via ${path}`] = { status: 'rejected', reading: 0.1, picked: 'b' };
    }
  }
  assert.deepEqual(got, want);
});

test('a lapsed weekly reset does not revive an account whose resetless 5-hour reading is still held', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1', expiresAt: NOW + 30 * DAY })], 0.98, MONTH_STALE);
  Object.assign(am.accounts[0].quota, { unified5h: 0.99, unified5hReset: null, unified5hSeenAt: NOW });
  am.updateQuota(0, { 'anthropic-ratelimit-unified-7d-reset': secs(NOW + 60_000) }, null, 200);
  t.mock.timers.tick(61_000);
  am._nextProbeAt = Date.now() + 60_000;
  assert.deepEqual([0, 1, 2].map(() => am.getActiveAccount()?.name), [undefined, undefined, undefined]);
});

test('the soonest-reset fallback judges the 5-hour reading by the account threshold', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1', expiresAt: NOW + 30 * DAY, switchThreshold: { unified5h: 0.85 } })], 0.98, MONTH_STALE);
  Object.assign(am.accounts[0].quota, { unified5h: 0.9, unified5hReset: null, unified5hSeenAt: NOW });
  am.updateQuota(0, { 'anthropic-ratelimit-unified-7d-reset': secs(NOW + 60_000) }, null, 200);
  t.mock.timers.tick(61_000);
  am._nextProbeAt = Date.now() + 60_000;
  assert.deepEqual([0, 1, 2].map(() => am.getActiveAccount()?.name), [undefined, undefined, undefined]);
});

test('the synthetic retry-after names the 5-hour reset an account threshold holds it to', async t => {
  const { retryWait } = await import('../src/server.js');
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1', expiresAt: NOW + 30 * DAY, switchThreshold: { unified5h: 0.85 } })], 0.98, MONTH_STALE);
  const session = NOW + 3 * H;
  Object.assign(am.accounts[0].quota, { unified5h: 0.9, unified5hReset: session, unified5hSeenAt: NOW });
  am.updateQuota(0, { 'anthropic-ratelimit-unified-7d-reset': secs(NOW + 30_000) }, null, 200);
  t.mock.timers.tick(60_000);
  am._nextProbeAt = Date.now() + 60_000;
  assert.equal(am.getActiveAccount()?.name, undefined);
  assert.deepEqual(retryWait(am, am.accounts), { seconds: (session - Date.now()) / 1000, resetAt: session, window: 'five_hour' });
});

// A response can carry a reset that has already passed for a reading kept from
// before it; the sweep that ends that reading must not clear the rejection the
// same response stated.
test('a passed reset that ends a held reading keeps the rejection on the response that carried it', t => {
  const got = {}, want = {};
  for (const [dropped, rejected] of [['unified5h', 'unified7d'], ['unified7d', 'unified5h']]) {
    t.mock.timers.reset();
    const am = cappedPair(t);
    t.mock.timers.tick(2 * H);
    lowResetless.updateQuota(am, dropped);
    t.mock.timers.tick(H);
    const held = am.accounts[0].quota[dropped];
    am.updateQuota(0, {
      'anthropic-ratelimit-unified-status': 'rejected', [`anthropic-ratelimit-unified-${SHORT[rejected]}-status`]: 'rejected',
      [`anthropic-ratelimit-unified-${SHORT[rejected]}-reset`]: secs(Date.now() + 3 * H),
      [`anthropic-ratelimit-unified-${SHORT[dropped]}-reset`]: secs(Date.now() - 1000),
    }, null, 429);
    am.markRateLimited(0, 30);
    t.mock.timers.tick(31_000);
    const picks = [0, 1, 2].map(() => am.getActiveAccount()?.name);
    // Ignoring the passed reset would also keep the rejection, but would leave
    // the reading it ends in force.
    got[dropped] = { held, status: am.accounts[0].quota.unifiedStatus, picks, reading: am.accounts[0].quota[dropped] };
    want[dropped] = { held: 0.1, status: 'rejected', picks: ['b', 'b', 'b'], reading: null };
  }
  assert.deepEqual(got, want);
});

// Ending a window a write restates with no reset ends that window only: the
// session window this write restates with its own reset raises no reset event.
test('a resetless weekly reading beside a 5-hour reading with its own reset raises no session reset', t => {
  const got = {}, want = {};
  for (const path of ['updateQuota', 'applyUsageData']) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1', expiresAt: NOW + 30 * DAY })], 0.98, MONTH_STALE);
    Object.assign(am.accounts[0].quota, {
      unified5h: 0.5, unified5hReset: NOW + 60_000, unified5hSeenAt: NOW,
      unified7d: 0.5, unified7dReset: NOW + 60_000, unified7dSeenAt: NOW,
    });
    t.mock.timers.tick(61_000);
    const session = NOW + 5 * H;
    if (path === 'updateQuota') {
      am.updateQuota(0, {
        'anthropic-ratelimit-unified-5h-utilization': '0.15', 'anthropic-ratelimit-unified-5h-reset': secs(session),
        'anthropic-ratelimit-unified-7d-utilization': '0.1',
      }, null, 200);
    } else {
      am.applyUsageData(0, normalizeUsagePayload({
        five_hour: { utilization: 15, resets_at: new Date(session).toISOString() },
        seven_day: { utilization: 10, resets_at: null },
      }));
    }
    const q = am.accounts[0].quota;
    got[path] = { event: am.accounts[0].sessionResetPending === true, u5h: q.unified5h, u7d: q.unified7d };
    want[path] = { event: false, u5h: 0.15, u7d: 0.1 };
  }
  assert.deepEqual(got, want);
});

// Nor does it run the rest of a sweep. A spent Fable reading the same response
// restates keeps the reset it still has, which is what releases a capped one.
test('a resetless weekly reading does not clear a future Fable reset before the Fable reading it carries', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1', expiresAt: NOW + 30 * DAY })], 0.98, { familyStaleMs: H, statusStaleMs: 30 * DAY });
  const fable = NOW + 48 * H;
  Object.assign(am.accounts[0].quota, {
    unified7dFable: 1.0, unified7dFableReset: fable, unified7dFableSeenAt: NOW,
    unified7d: 0.5, unified7dReset: NOW + 60_000, unified7dSeenAt: NOW,
  });
  t.mock.timers.tick(2 * H);
  am.updateQuota(0, {
    'anthropic-ratelimit-unified-7d-utilization': '0.3', 'anthropic-ratelimit-unified-7d_oi-utilization': '1.0',
  }, null, 200);
  const q = am.accounts[0].quota;
  assert.deepEqual({ fable: q.unified7dFable, reset: q.unified7dFableReset, u7d: q.unified7d }, { fable: 1.0, reset: fable, u7d: 0.3 });
});

// Nor does it end the session window the same probe extends with a reset alone:
// the held session reading takes that reset, and no session reset is raised.
test('a resetless weekly reading beside a reset-only session extension keeps the session reading', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1', expiresAt: NOW + 30 * DAY })], 0.98, MONTH_STALE);
  Object.assign(am.accounts[0].quota, {
    unified5h: 0.99, unified5hReset: NOW + 60_000, unified5hSeenAt: NOW,
    unified7d: 0.8, unified7dReset: NOW + 60_000, unified7dSeenAt: NOW,
  });
  t.mock.timers.tick(61_000);
  const session = NOW + 2 * H;
  am.applyUsageData(0, normalizeUsagePayload({
    five_hour: { utilization: null, resets_at: new Date(session).toISOString() },
    seven_day: { utilization: 10, resets_at: null },
  }));
  const a = am.accounts[0];
  assert.deepEqual(
    { u5h: a.quota.unified5h, r5h: a.quota.unified5hReset, u7d: a.quota.unified7d, event: a.sessionResetPending === true },
    { u5h: 0.99, r5h: session, u7d: 0.1, event: false });
});

// A 429 can name its window with a reset and no reading. Once that reset
// passes, a resetless reading of the window is about the next one, so the
// rejection seen before the reset ends with the window it named.
test('a resetless reading after a reset-only rejection passes ends that rejection', t => {
  const got = {}, want = {};
  for (const [field, other] of [['unified5h', 'unified7d'], ['unified7d', 'unified5h']]) {
    t.mock.timers.reset();
    const am = cappedPair(t);
    am.updateQuota(0, {
      'anthropic-ratelimit-unified-status': 'rejected', [`anthropic-ratelimit-unified-${SHORT[field]}-status`]: 'rejected',
      [`anthropic-ratelimit-unified-${SHORT[field]}-reset`]: secs(NOW + 60_000),
    }, null, 429);
    t.mock.timers.tick(61_000);
    am.applyUsageData(0, normalizeUsagePayload({
      [PAYLOAD_KEY[field]]: { utilization: 0, resets_at: null },
      [PAYLOAD_KEY[other]]: { utilization: 20, resets_at: new Date(NOW + 48 * H).toISOString() },
    }));
    am.sweepExpiredQuotas();
    const a = am.accounts[0];
    got[field] = { status: a.quota.unifiedStatus, reason: am.unavailableReason(a), reading: a.quota[field], session: a.sessionResetPending === true };
    want[field] = { status: null, reason: null, reading: 0, session: field === 'unified5h' };
  }
  assert.deepEqual(got, want);
});

// A reset stated late, with no reading, still ends the reading taken before
// it, but not a rejection seen after it: that rejection is about a later window.
test('a late reset-only write ends the reading before it and keeps a rejection seen after it', t => {
  const got = {}, want = {};
  for (const via of ['probe', 'rejection']) {
    t.mock.timers.reset();
    const am = cappedPair(t);
    am.updateQuota(0, { 'anthropic-ratelimit-unified-5h-utilization': '0.5', 'anthropic-ratelimit-unified-5h-reset': secs(NOW + 60_000) }, null, 200);
    t.mock.timers.tick(61_000);
    am.updateQuota(0, { 'anthropic-ratelimit-unified-5h-utilization': '0.1' }, null, 200);
    t.mock.timers.tick(5 * H);
    const rejectedAt = Date.now();
    const late = rejectedAt - 1000;
    am.updateQuota(0, {
      'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-5h-status': 'rejected',
      ...(via === 'rejection' ? { 'anthropic-ratelimit-unified-5h-reset': secs(late) } : {}),
    }, null, 429);
    t.mock.timers.tick(1000);
    if (via === 'probe') am.applyUsageData(0, normalizeUsagePayload({ five_hour: { utilization: null, resets_at: new Date(late).toISOString() } }));
    am.sweepExpiredQuotas();
    const q = am.accounts[0].quota;
    got[via] = { reading: q.unified5h, status: q.unifiedStatus, windows: q.unifiedStatusWindows };
    want[via] = { reading: null, status: 'rejected', windows: ['5h'] };
  }
  assert.deepEqual(got, want);
});

// A reset stated late, with no reading, that falls before the held reading but
// after a rejection does not date the reading, which already belongs to the
// next window. It still ends the rejection seen before it.
test('a late reset-only write before the held reading still ends a rejection seen before it', t => {
  const got = {}, want = {};
  for (const field of ['unified5h', 'unified7d']) {
    t.mock.timers.reset();
    const am = cappedPair(t);
    am.updateQuota(0, { 'anthropic-ratelimit-unified-status': 'rejected', [`anthropic-ratelimit-unified-${SHORT[field]}-status`]: 'rejected' }, null, 429);
    am.markRateLimited(0, 30);
    t.mock.timers.tick(61_000);
    am.updateQuota(0, { [`anthropic-ratelimit-unified-${SHORT[field]}-utilization`]: '0.1' }, null, 200);
    t.mock.timers.tick(1000);
    am.applyUsageData(0, normalizeUsagePayload({ [PAYLOAD_KEY[field]]: { utilization: null, resets_at: new Date(NOW + 60_000).toISOString() } }));
    am.sweepExpiredQuotas();
    const a = am.accounts[0];
    got[field] = { status: a.quota.unifiedStatus, reason: am.unavailableReason(a), reading: a.quota[field], reset: am.statedEnd(a, field) };
    want[field] = { status: null, reason: null, reading: 0.1, reset: null };
  }
  assert.deepEqual(got, want);
});

// A probe can report an unset reset as 0. The sweep reads that as no reset,
// and so does the window end before a resetless reading.
test('a zero session reset is no reset to an idle probe that follows', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1', expiresAt: NOW + 30 * DAY })], 0.98, MONTH_STALE);
  const week = new Date(NOW + 6 * H).toISOString();
  am.applyUsageData(0, normalizeUsagePayload({ five_hour: { utilization: 0, resets_at: 0 }, seven_day: { utilization: 10, resets_at: week } }));
  t.mock.timers.tick(60_000);
  am.applyUsageData(0, normalizeUsagePayload({ five_hour: { utilization: 0, resets_at: null }, seven_day: { utilization: 10, resets_at: week } }));
  assert.equal(am.accounts[0].sessionResetPending === true, false);
});

// The tests below pass today and pin behavior a fix for the passed-reset
// cases above must keep.

// A reading that carries its own reset, already passed when it arrives (a
// probe lagging the rollover, a clock ahead of upstream's), describes the
// window that just ended, and the next sweep clears it with that reset.
const withPassedReset = {
  'Claude header': (am, field, reset) => am.updateQuota(0, {
    [`anthropic-ratelimit-unified-${SHORT[field]}-utilization`]: '0.99',
    [`anthropic-ratelimit-unified-${SHORT[field]}-reset`]: secs(reset),
  }, null, 200),
  'Claude probe': (am, field, reset) => am.applyUsageData(0, normalizeUsagePayload({
    [PAYLOAD_KEY[field]]: { utilization: 99, resets_at: new Date(reset).toISOString() },
  })),
  'Codex header': (am, field, reset) => am.updateQuota(0, {
    'x-codex-primary-used-percent': '99',
    'x-codex-primary-window-minutes': field === 'unified7d' ? '10080' : '300',
    'x-codex-primary-reset-at': secs(reset),
  }, 'gpt-5.6-sol', 200),
};
test('a reading that arrives with a reset already passed is cleared with it at the next sweep', t => {
  const got = {}, want = {};
  for (const field of ['unified7d', 'unified5h']) {
    for (const [path, read] of Object.entries(withPassedReset)) {
      t.mock.timers.reset();
      t.mock.timers.enable({ apis: ['Date'], now: NOW });
      const extra = path.startsWith('Codex') ? { provider: 'codex', accountId: 'w-a', userId: 'u-a' } : {};
      const am = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1', expiresAt: NOW + 30 * DAY, ...extra })], 0.98, MONTH_STALE);
      t.mock.timers.tick(2 * H);
      read(am, field, NOW + H);
      am.sweepExpiredQuotas();
      const q = am.accounts[0].quota;
      got[`${field} via ${path}`] = [q[field], q[`${field}Reset`]];
      want[`${field} via ${path}`] = [null, null];
    }
  }
  assert.deepEqual(got, want);
});

// A reset still to come, or a fresh one carried by the reading, is kept.
test('a resetless 0.99 reading keeps a stored reset still to come, and clears with it', t => {
  const am = cappedPair(t);
  am.updateQuota(0, { 'anthropic-ratelimit-unified-7d-utilization': '0.5', 'anthropic-ratelimit-unified-7d-reset': secs(NOW + 3 * H) }, null, 200);
  t.mock.timers.tick(2 * H);
  assert.deepEqual(afterResetless(am, 'updateQuota', 'unified7d'), capped('unified7d'));
  assert.equal(am.accounts[0].quota.unified7dReset, NOW + 3 * H);
  t.mock.timers.tick(H);
  am.sweepExpiredQuotas();
  assert.deepEqual([am.accounts[0].quota.unified7d, am.accounts[0].quota.unified7dReset], [null, null]);
});

test('a reading that carries a fresh reset replaces a passed one and keeps both', t => {
  const am = cappedPair(t);
  am.updateQuota(0, { 'anthropic-ratelimit-unified-7d-utilization': '0.5', 'anthropic-ratelimit-unified-7d-reset': secs(NOW + H) }, null, 200);
  t.mock.timers.tick(2 * H);
  const fresh = NOW + 50 * H;
  am.updateQuota(0, { 'anthropic-ratelimit-unified-7d-utilization': '0.99', 'anthropic-ratelimit-unified-7d-reset': secs(fresh) }, null, 200);
  const a = am.accounts[0];
  assert.deepEqual([am.capExceeded(a), a.quota.unified7d, a.quota.unified7dReset], ['unified7d', 0.99, fresh]);
});

test('a resetless 5-hour reading that runs out on the response carrying a weekly rejection keeps that rejection', t => {
  const got = {}, want = {};
  for (const status of [200, 429]) {
    t.mock.timers.reset();
    const am = cappedPair(t);
    am.updateQuota(0, { 'anthropic-ratelimit-unified-5h-utilization': '0.1' }, null, 200);
    t.mock.timers.tick(5 * H);
    am.updateQuota(0, {
      'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-7d-status': 'rejected',
      'anthropic-ratelimit-unified-7d-reset': secs(NOW + 72 * H),
    }, null, status);
    const q = am.accounts[0].quota;
    const after = q.unifiedStatus;
    if (status === 429) am.markRateLimited(0, 30);
    t.mock.timers.tick(31_000);
    got[status] = { status: after, picked: am.getActiveAccount()?.name };
    want[status] = { status: 'rejected', picked: 'b' };
  }
  assert.deepEqual(got, want);
});

test('a resetless 5-hour reading that ages out after a weekly rejection keeps that rejection', t => {
  const am = cappedPair(t);
  am.applyUsageData(0, normalizeUsagePayload({ five_hour: { utilization: 10, resets_at: null } }));
  t.mock.timers.tick(5 * H - 1000);
  am.updateQuota(0, {
    'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-7d-status': 'rejected',
    'anthropic-ratelimit-unified-7d-reset': secs(NOW + 72 * H),
  }, null, 429);
  am.markRateLimited(0, 30);
  t.mock.timers.tick(31_000);
  const picks = [0, 1, 2].map(() => am.getActiveAccount()?.name);
  assert.deepEqual({ status: am.accounts[0].quota.unifiedStatus, picks }, { status: 'rejected', picks: ['b', 'b', 'b'] });
});

// The usage window a cap on each field holds the account to, as the refusal
// names it: the block is that window's, cap or threshold.
const WINDOW_OF = { unified5h: 'five_hour', unified7d: 'seven_day' };

test('the synthetic retry-after names the reset of a usage cap under a looser account threshold', async t => {
  const { retryWait } = await import('../src/server.js');
  const got = {}, want = {};
  for (const [field, reset] of [['unified5h', NOW + 3 * H], ['unified7d', NOW + 72 * H]]) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = new AccountManager([oauth('a', {
      id: 'id-a', accountUuid: 'p1', expiresAt: NOW + 30 * DAY, maxUsage: 0.9, switchThreshold: { unified5h: 1, unified7d: 1 },
    })], 0.98, MONTH_STALE);
    Object.assign(am.accounts[0].quota, { [field]: 0.99, [`${field}Reset`]: reset, [`${field}SeenAt`]: NOW });
    am._nextProbeAt = NOW + 60_000;
    got[field] = { picked: am.getActiveAccount()?.name, wait: retryWait(am, am.accounts) };
    want[field] = { picked: undefined, wait: { seconds: (reset - NOW) / 1000, resetAt: reset, window: WINDOW_OF[field] } };
  }
  assert.deepEqual(got, want);
});

// 0.95 sits past the cap and under both the fleet and the account thresholds,
// so only the cap can name the reset here.
for (const [field, reset] of [['unified5h', NOW + 3 * H], ['unified7d', NOW + 72 * H]]) {
  test(`the synthetic retry-after names the ${field} reset of a usage cap under both switch thresholds`, async t => {
    const { retryWait } = await import('../src/server.js');
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = new AccountManager([oauth('a', {
      id: 'id-a', accountUuid: 'p1', expiresAt: NOW + 30 * DAY, maxUsage: 0.9, switchThreshold: { unified5h: 1, unified7d: 1 },
    })], 0.98, MONTH_STALE);
    Object.assign(am.accounts[0].quota, { [field]: 0.95, [`${field}Reset`]: reset, [`${field}SeenAt`]: NOW });
    am._nextProbeAt = NOW + 60_000;
    const picked = am.getActiveAccount()?.name;
    assert.deepEqual({ picked, wait: retryWait(am, am.accounts) }, { picked: undefined, wait: { seconds: (reset - NOW) / 1000, resetAt: reset, window: WINDOW_OF[field] } });
  });
}

test('a resetless weekly reading that ages out after a 5-hour rejection keeps that rejection', t => {
  const am = cappedPair(t);
  am.applyUsageData(0, normalizeUsagePayload({ seven_day: { utilization: 10, resets_at: null } }));
  t.mock.timers.tick(7 * DAY - 1000);
  am.updateQuota(0, {
    'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-5h-status': 'rejected',
    'anthropic-ratelimit-unified-5h-reset': secs(Date.now() + 3 * H),
  }, null, 429);
  am.markRateLimited(0, 30);
  t.mock.timers.tick(31_000);
  const picks = [0, 1, 2].map(() => am.getActiveAccount()?.name);
  assert.deepEqual({ status: am.accounts[0].quota.unifiedStatus, picks }, { status: 'rejected', picks: ['b', 'b', 'b'] });
});

test('a reset with no reading replaces a stored reset still to come, however far out', t => {
  const late = {
    updateQuota: (am, at) => am.updateQuota(0, { 'anthropic-ratelimit-unified-5h-reset': secs(at) }, null, 200),
    applyUsageData: (am, at) => am.applyUsageData(0, normalizeUsagePayload({ five_hour: { utilization: null, resets_at: new Date(at).toISOString() } })),
  };
  const got = {}, want = {};
  for (const [path, arrive] of Object.entries(late)) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1', expiresAt: NOW + 30 * DAY })], 0.98, MONTH_STALE);
    am.updateQuota(0, { 'anthropic-ratelimit-unified-5h-utilization': '0.3', 'anthropic-ratelimit-unified-5h-reset': secs(NOW + 4 * H) }, null, 200);
    t.mock.timers.tick(30 * 60_000);
    arrive(am, NOW + 6 * H);
    const q = am.accounts[0].quota;
    const stored = q.unified5hReset;
    // Past the replaced reset and the reading's five hours, the new reset alone ends it.
    t.mock.timers.setTime(NOW + 6 * H - 1);
    am.sweepExpiredQuotas();
    const kept = q.unified5h;
    t.mock.timers.setTime(NOW + 6 * H);
    am.sweepExpiredQuotas();
    got[path] = { stored, kept, atReset: q.unified5h };
    want[path] = { stored: NOW + 6 * H, kept: 0.3, atReset: null };
  }
  assert.deepEqual(got, want);
});

test('a session reading that gates nothing raises its reset at the end stated for it, not one window on', t => {
  const got = {}, want = {};
  for (const polled of [false, true]) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1', expiresAt: NOW + 30 * DAY })], 0.98, MONTH_STALE);
    am.updateQuota(0, { 'anthropic-ratelimit-unified-5h-utilization': '0.3', 'anthropic-ratelimit-unified-5h-reset': secs(NOW + 4 * H) }, null, 200);
    t.mock.timers.tick(30 * 60_000);
    am.updateQuota(0, { 'anthropic-ratelimit-unified-5h-reset': secs(NOW + 6 * H) }, null, 200);
    const eventAt = (at) => { t.mock.timers.setTime(at); am.sweepExpiredQuotas(); return am.accounts[0].sessionResetPending === true; };
    got[polled] = [...(polled ? [NOW + 4 * H, NOW + 5 * H] : []), NOW + 6 * H - 1, NOW + 6 * H].map(eventAt);
    want[polled] = [...(polled ? [false, false] : []), false, true];
  }
  assert.deepEqual(got, want);
});

// The stated reset falls between the first reading's window and the later one's,
// and the lone reset past both, so neither ends the later reading.
test('a spent reading outlasts a stated reset sooner than its window, whatever later reset arrived alone', t => {
  const MIN = 60_000;
  const state = {
    headers: (am, pct, at) => am.updateQuota(0, {
      ...(pct != null ? { 'anthropic-ratelimit-unified-5h-utilization': String(pct) } : {}),
      ...(at != null ? { 'anthropic-ratelimit-unified-5h-reset': secs(at) } : {}),
    }, null, 200),
    probe: (am, pct, at) => am.applyUsageData(0, { fiveHour: { utilization: pct, resetAt: at } }),
  };
  const got = {}, want = {};
  for (const [path, say] of Object.entries(state)) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1', expiresAt: NOW + 30 * DAY, maxUsage: 0.62 })], 0.98, MONTH_STALE);
    say(am, 0.36, NOW + 5 * H + 55_000);
    t.mock.timers.setTime(NOW + 15 * MIN + 45_000);
    say(am, null, NOW + 9.5 * H + 55_000);
    t.mock.timers.setTime(NOW + 32 * MIN);
    say(am, 0.73, null);
    const heldAt = (at) => { t.mock.timers.setTime(at); return am.unavailableReason(am.accounts[0]) != null; };
    got[path] = [NOW + 5 * H + 55_000, NOW + 5 * H + 32 * MIN - 1, NOW + 5 * H + 32 * MIN].map(heldAt);
    want[path] = [true, true, false];
  }
  assert.deepEqual(got, want);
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

// Preferred account a and a backup b, both restored from `rows` at the
// current mocked time, with staleness periods the environment cannot move,
// then the startup selection that follows a restore.
const MIN = 60_000;
const iso = ms => new Date(ms).toISOString();
function restoredPair(rows, extraA = {}) {
  const am = new AccountManager([
    oauth('a', { id: 'id-a', accountUuid: 'p1', priority: 0, expiresAt: NOW + 30 * DAY, ...extraA }),
    oauth('b', { id: 'id-b', accountUuid: 'p2', priority: 1, expiresAt: NOW + 30 * DAY }),
  ], 0.98, { familyStaleMs: STALE_MS, statusStaleMs: STALE_MS });
  am.restoreQuotaState(roundTrip([
    { id: 'id-a', accountUuid: 'p1', quota: rows.a },
    { id: 'id-b', accountUuid: 'p2', quota: rows.b ?? { unified7d: 0.1, unified7dReset: NOW + 6 * DAY } },
  ]));
  am.selectActiveAccount();
  return am;
}
const threePicks = (am, model = null) => [0, 1, 2].map(() => am.getActiveAccount(null, model)?.name);

// A usage probe can report a window's reset as 0. That reset says nothing about
// when the window ends, so the window of a damaged saved reading, restated by a
// later probe, still ends at that reset and takes its rejection with it.
// At master a damaged window never ends at its reset at all, so this row fails
// there with or without the 0-reset probe. On top of the fix "a damaged saved
// reading's window still ends at its reset" it fails only because the 0 reset
// retires the damaged window early.
test('a damaged weekly reading restored as absent ends its rejection at its reset after a probe reports that reset as 0', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const deadline = NOW + 5 * MIN;
  const am = restoredPair({
    a: { weeklyWindowStated: true, unified7d: 'n/a', unified7dReset: deadline, unifiedStatus: 'rejected', unifiedStatusSeenAt: NOW },
  });
  t.mock.timers.tick(2 * MIN);
  am.applyUsageData(0, normalizeUsagePayload({ seven_day: { utilization: null, resets_at: 0 } }));
  t.mock.timers.tick(2 * MIN);
  am.applyUsageData(0, normalizeUsagePayload({ seven_day: { utilization: null, resets_at: iso(deadline) } }));
  const at = ms => { t.mock.timers.setTime(ms); return threePicks(am); };
  assert.deepEqual({ before: at(deadline - 1), atReset: at(deadline) }, { before: ['b', 'b', 'b'], atReset: ['a', 'a', 'a'] });
});

// A plan that meters no session window (sessionWindowStated false) has no
// 5-hour quota, so a damaged 5-hour reading and its passing reset must not end
// a weekly rejection: past its money cap, the account would be picked again.
// At master there is no damaged-window state for this to protect, so it passes
// there trivially; it fails a fix to the row above that only treats a 0 reset
// as absent. A rejection that names the weekly window outlasts a session reset
// on its own, so the overall-only rejection is the case that fix would end.
test('a spend-capped account with no session window stays out after a 0-reset probe and a weekly rejection', t => {
  const rejections = {
    weekly: { 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-7d-status': 'rejected' },
    overallOnly: { 'anthropic-ratelimit-unified-status': 'rejected' },
  };
  const seen = {}, want = {};
  for (const [label, rejection] of Object.entries(rejections)) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const sessionReset = NOW + 90_000;
    const am = restoredPair({
      a: { sessionWindowStated: false, unified5h: 'n/a', unified5hReset: sessionReset, unified7d: 0.5, unified7dReset: NOW + 3 * DAY },
    }, { maxSpend: 10, allowExtraUsage: true });
    am.applyUsageData(0, normalizeUsagePayload({
      five_hour: { utilization: null, resets_at: 0 },
      seven_day: { utilization: 50, resets_at: iso(NOW + 3 * DAY) },
      extra_usage: { is_enabled: true },
      spend: { used: { amount_minor: 1000, currency: 'USD', exponent: 2 } },
    }));
    t.mock.timers.tick(2000);
    am.updateQuota(0, { ...rejection, 'anthropic-ratelimit-unified-5h-reset': secs(sessionReset) }, null, 429);
    const a = am.accounts[0];
    seen[label] = {};
    for (const at of [63_000, 90_000, 91_000]) {
      t.mock.timers.setTime(NOW + at);
      // Picked before capExceeded is read: capExceeded sweeps the quota first.
      // The rejection and the stated absence are read after both sweeps: a
      // session window wrongly taken as metered caps the account on its own and
      // would hide a lost rejection.
      seen[label][at] = {
        picked: am.getActiveAccount()?.name, capped: am.capExceeded(a) != null,
        status: a.quota.unifiedStatus, sessionWindowStated: a.quota.sessionWindowStated,
      };
    }
    const out = { picked: 'b', capped: true, status: 'rejected', sessionWindowStated: false };
    want[label] = { 63000: out, 90000: out, 91000: out };
  }
  assert.deepEqual(seen, want);
});

// The live path stamps a reading or rejection with the time it saw it, and arms
// a Claude reset hold for at most an hour. A saved stamp or hold far in the
// future cannot have come from it, and must not hold anything for good. A day
// past restore is far longer than any hold the live path arms.
const FAR = [['1e15', 1e15], ['1e300', 1e300]];

test('a saved rejection stamped far in the future expires once restored', t => {
  const got = {}, want = {};
  for (const [label, seenAt] of [['null', null], ...FAR]) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    // No weekly reset: one would bound the lockout, so a fix could lean on it.
    const am = restoredPair({ a: { unifiedStatus: 'rejected', unifiedStatusSeenAt: seenAt, unified7d: 0.2 } });
    am.getActiveAccount();
    t.mock.timers.tick(DAY);
    got[label] = am.getActiveAccount()?.name;
    want[label] = 'a';
  }
  assert.deepEqual(got, want);
});

test('a saved spent family reading stamped far in the future is revalidated once restored', t => {
  const got = {}, want = {};
  for (const [key, model] of [['unified7dSonnet', SONNET], ['unified7dFable', FABLE]]) {
    for (const [label, seenAt] of [['null', null], ...FAR]) {
      t.mock.timers.reset();
      t.mock.timers.enable({ apis: ['Date'], now: NOW });
      const am = restoredPair({ a: { [key]: 1, [`${key}SeenAt`]: seenAt, unified7d: 0.2, unified7dReset: NOW + 6 * DAY } });
      am.getActiveAccount(null, model);
      t.mock.timers.tick(DAY);
      got[`${key} ${label}`] = am.getActiveAccount(null, model)?.name;
      want[`${key} ${label}`] = 'a';
    }
  }
  assert.deepEqual(got, want);
});

// Account a is spent for the week, holds a usable weekly reset and is the
// whole pool. The redeemer is built at restore, as startup builds it, and the
// claim is declined so a claim arms no hold of its own. `claimed` says whether
// a redemption reached the claim.
const WEEKLY_RESET = {
  eligible: true, at_limit: true, exhausted: ['seven_day'], next_grant_id: 'weekly', cooldown_until: null,
  grants: [{ id: 'weekly', resets_total: 1, resets_left: 1, clears: ['five_hour', 'seven_day'], usable_now: true, paused: false,
    use_requires_limit: false, ends_at: iso(NOW + 30 * DAY) }],
};
function restoredRedeemer(hold) {
  const am = restoredPair({ a: { claudeResetHoldUntil: hold, unified7d: 1, unified7dReset: NOW + 6 * DAY } }, { orgUuid: 'org-a' });
  am.ensureTokenFresh = async () => {};
  let claims = 0;
  const redeemer = new ClaudeResetRedeemer(am, {
    config: { autoRedeemResets: true }, now: () => Date.now(), log: () => {},
    statusFn: async () => ({ reset: parseResetStatus(WEEKLY_RESET) }),
    claimFn: async () => { claims++; return { result: 'declined' }; },
  });
  const claimed = async () => { const before = claims; await redeemer.maybeRedeemForPool([am.accounts[0]]); return claims > before; };
  return { am, claimed };
}

// A saved stamp later than the clock cannot say whether a reset came before or
// after what it stamps, so a reset before the stamp ends neither a spent reading
// nor a rejection: each holds to its own bound.
test('a saved stamp later than the clock keeps a rejection to its staleness limit and a reading to its window', t => {
  const got = {}, want = {};
  for (const [label, seenAt] of [...FAR, ['an hour ahead', NOW + H]]) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const rejected = restoredPair({ a: { unified7d: 0.1, unified7dReset: NOW + 60_000, unifiedStatus: 'rejected', unifiedStatusSeenAt: seenAt, unifiedStatusWindows: ['7d'] } });
    const spent = restoredPair({ a: { unified7d: 0.99, unified7dSeenAt: seenAt } });
    spent.applyUsageData(0, normalizeUsagePayload({ seven_day: { utilization: null, resets_at: new Date(NOW + 60_000).toISOString() } }));
    t.mock.timers.tick(61_000);
    got[label] = { rejected: rejected.getActiveAccount()?.name, spent: spent.getActiveAccount()?.name };
    // A far stamp restores as none, so the reset ends both. One an hour ahead
    // may be about a later window.
    const ahead = label === 'an hour ahead';
    want[label] = { rejected: ahead ? 'b' : 'a', spent: ahead ? 'b' : 'a' };
    if (label === 'an hour ahead') {
      t.mock.timers.setTime(seenAt + STALE_MS + 1);
      got[`${label}, once stale`] = rejected.getActiveAccount()?.name;
      want[`${label}, once stale`] = 'a';
      t.mock.timers.setTime(seenAt + 7 * DAY);
      got[`${label}, a week on`] = spent.getActiveAccount()?.name;
      want[`${label}, a week on`] = 'a';
    }
  }
  assert.deepEqual(got, want);
});

test('a saved Claude reset hold far in the future ends once restored', async t => {
  const got = {}, want = {};
  for (const [label, hold] of [['null', null], ...FAR, ['8.64e15', 8.64e15], ['a year out', NOW + 365 * DAY]]) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const { claimed } = restoredRedeemer(hold);
    t.mock.timers.tick(DAY);
    got[label] = await claimed();
    want[label] = true;
  }
  assert.deepEqual(got, want);
});

// A restart under a clock that runs behind sees saved stamps and holds in the
// future. These rows tolerate a boot clock up to two hours slow: a stamp up to
// two hours ahead, or a hold up to three (two plus the longest the live path
// arms), still counts for the time left of it as saved. Each row sits inside
// that bound, not on it.
test('a reset hold restored under a slow clock still holds once the clock is corrected', async t => {
  const claimedAt = NOW, until = claimedAt + 30 * MIN;
  t.mock.timers.enable({ apis: ['Date'], now: claimedAt - 2 * H });
  const { am, claimed } = restoredRedeemer(until);
  am.getActiveAccount();
  const seen = { atBoot: await claimed() };
  t.mock.timers.setTime(until - 1);
  seen.beforeExpiry = await claimed();
  t.mock.timers.setTime(until);
  seen.atExpiry = await claimed();
  assert.deepEqual(seen, { atBoot: false, beforeExpiry: false, atExpiry: true });
});

test('a rejection restored under a slow clock still bars the account once the clock is corrected', t => {
  const rejectedAt = NOW;
  t.mock.timers.enable({ apis: ['Date'], now: rejectedAt - 90 * MIN });
  const am = restoredPair({ a: { unifiedStatus: 'rejected', unifiedStatusSeenAt: rejectedAt, unified7d: 0.2, unified7dReset: NOW + 6 * DAY } });
  const atBoot = am.getActiveAccount()?.name;
  t.mock.timers.setTime(rejectedAt + 5 * MIN);
  assert.deepEqual({ atBoot, corrected: am.getActiveAccount()?.name }, { atBoot: 'b', corrected: 'b' });
});
