import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { Prober, PROFILE_RECHECK_MS } from '../src/prober.js';
import { renderStatus } from '../src/status-renderer.js';

// The probe read the OAuth profile only until the tier was known, so a Max or
// Pro plan that lapsed later went unnoticed. It is now read again on a slow
// cadence, and a plan that disappears is reported in status.

function oauth(name, extra = {}) {
  return { name, type: 'oauth', accessToken: 't-' + name, expiresAt: Date.now() + 3600_000, ...extra };
}

const MAX = { organizationType: 'claude_max', rateLimitTier: 'default_claude_max_20x', hasClaudeMax: true, hasClaudePro: false };
const PRO = { organizationType: 'claude_pro', rateLimitTier: 'default_claude_pro', hasClaudeMax: false, hasClaudePro: true };
const FREE = { organizationType: 'claude_free', rateLimitTier: 'default_claude_ai', hasClaudeMax: false, hasClaudePro: false };
const usage = async () => ({ fiveHour: { utilization: 0.1, resetAt: 1000 } });
const START = Date.parse('2026-01-01T00:00:00Z');

test('the probe reads a known plan again once per profile interval', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  let reads = 0;
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn: usage, profileFn: async () => { reads++; return { ...MAX, email: 'a@example.com' }; }, log: () => {} });
  await prober.probeAll();
  assert.equal(reads, 1, 'read on the first cycle');
  t.mock.timers.setTime(START + PROFILE_RECHECK_MS - 1);
  await prober.probeAll();
  assert.equal(reads, 1, 'not again inside the interval');
  t.mock.timers.setTime(START + PROFILE_RECHECK_MS);
  await prober.probeAll();
  assert.equal(reads, 2, 'again once it has passed');
});

test('accounts that share a name keep their own profile schedule', async () => {
  const am = new AccountManager([oauth('same', MAX), oauth('same', { ...MAX, accessToken: 't-other' })], 0.98);
  const seen = [];
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn: usage, profileFn: async (token) => { seen.push(token); return MAX; }, log: () => {} });
  await prober.probeAll();
  assert.deepEqual(seen.sort(), ['t-other', 't-same']);
});

test('a plan that turns free is reported with when it was seen, and the account stays in rotation', async () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn: usage, profileFn: async () => FREE, log: () => {} });
  const before = Date.now();
  await prober.probeAll();
  const row = am.getStatus().accounts[0];
  assert.equal(row.subscriptionLost.plan, 'Max');
  assert.ok(row.subscriptionLost.since >= before);
  assert.equal(row.status, 'active');
  assert.equal(row.unavailable, null);
  assert.equal(am.accounts[0].hasClaudeMax, false, 'the profile fields still take the new values');
  assert.equal(am.accounts[0].rateLimitTier, 'default_claude_ai');
});

test('the loss is found even when the usage read is refused', async () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn: async () => ({ error: 'HTTP 403', status: 403 }), profileFn: async () => FREE, log: () => {} });
  await prober.probeAll();
  assert.equal(am.getStatus().accounts[0].subscriptionLost?.plan, 'Max');
});

test('the first time the loss was seen is kept, also when a reload puts the signed-in plan back', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  am.applyProfileData(0, FREE);
  t.mock.timers.setTime(START + PROFILE_RECHECK_MS);
  am.applyProfileData(0, FREE);
  // What syncAccountsFromDisk does with the config row's profile fields.
  Object.assign(am.accounts[0], { hasClaudeMax: true, hasClaudePro: false });
  t.mock.timers.setTime(START + 2 * PROFILE_RECHECK_MS);
  am.applyProfileData(0, FREE);
  assert.deepEqual(am.getStatus().accounts[0].subscriptionLost, { plan: 'Max', since: START });
});

test('the loss is restored after a restart from the saved quota state', () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  am.applyProfileData(0, FREE);
  const lost = am.accounts[0].subscriptionLost;
  assert.equal(lost?.plan, 'Max');
  // The config row still carries what login saw.
  const restarted = new AccountManager([oauth('a', MAX)], 0.98);
  restarted.restoreQuotaState(JSON.parse(JSON.stringify(am.exportQuotaState())));
  assert.deepEqual(restarted.getStatus().accounts[0].subscriptionLost, lost);
});

test('new tokens drop a restored loss until a profile read says it again', () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  am.applyProfileData(0, FREE);
  const restarted = new AccountManager([oauth('a', MAX)], 0.98);
  restarted.restoreQuotaState(JSON.parse(JSON.stringify(am.exportQuotaState())));
  assert.ok(restarted.accounts[0].subscriptionLost);
  // A `teamclaude login` reaches the running proxy by a reload: the plan the
  // login saw (sync-accounts copies it from the config row), then new tokens.
  Object.assign(restarted.accounts[0], MAX);
  restarted.updateAccountTokens(0, { accessToken: 't-new', refreshToken: 'r-new', expiresAt: Date.now() + 3600_000 });
  assert.equal(restarted.getStatus().accounts[0].subscriptionLost, null);
  restarted.applyProfileData(0, FREE);
  assert.equal(restarted.getStatus().accounts[0].subscriptionLost?.plan, 'Max', 'a profile still without the plan reports it again');
});

test('a profile showing a plan again clears the report', () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  am.applyProfileData(0, FREE);
  assert.ok(am.accounts[0].subscriptionLost);
  am.applyProfileData(0, PRO);
  assert.equal(am.getStatus().accounts[0].subscriptionLost, null);
  assert.equal(am.accounts[0].hasClaudePro, true);
});

test('only a profile that shows a plan clears the report, not one that omits the flags', () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  am.applyProfileData(0, FREE);
  Object.assign(am.accounts[0], { hasClaudeMax: true }); // a reload, as above
  am.applyProfileData(0, { organizationType: 'claude_max' });
  assert.equal(am.accounts[0].subscriptionLost?.plan, 'Max');
});

test('a failed or empty profile read changes nothing', () => {
  const am = new AccountManager([oauth('a', MAX), oauth('b', MAX)], 0.98);
  am.applyProfileData(1, FREE);
  const lost = { ...am.accounts[1].subscriptionLost };
  for (const failed of [{ error: 'HTTP 503', status: 503 }, { error: 'fetch failed', status: null }, null]) {
    am.applyProfileData(0, failed);
    am.applyProfileData(1, failed);
  }
  assert.equal(am.accounts[0].subscriptionLost, null);
  assert.equal(am.accounts[0].hasClaudeMax, true);
  assert.deepEqual(am.accounts[1].subscriptionLost, lost);
});

test('a profile that omits the plan flags is not a loss', () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  am.applyProfileData(0, { organizationType: 'claude_max', rateLimitTier: 'default_claude_max_5x' });
  assert.equal(am.accounts[0].rateLimitTier, 'default_claude_max_5x');
  assert.equal(am.accounts[0].hasClaudeMax, true);
  assert.equal(am.accounts[0].subscriptionLost, null);
});

test('a plan change that keeps a plan is logged, not reported as a loss', (t) => {
  const logged = [];
  t.mock.method(console, 'log', (/** @type {string} */ line) => { logged.push(line); });
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  logged.length = 0;
  am.applyProfileData(0, PRO);
  assert.equal(am.accounts[0].subscriptionLost, null);
  assert.equal(am.accounts[0].hasClaudePro, true);
  assert.deepEqual(logged, ['[TeamClaude] Account "a": plan changed from Claude Max (default_claude_max_20x) to Claude Pro (default_claude_pro)']);
});

test('an account that never showed Max or Pro is not reported', () => {
  const am = new AccountManager([oauth('a', { organizationType: 'claude_team', seatTier: 'team_standard', hasClaudeMax: false, hasClaudePro: false })], 0.98);
  am.applyProfileData(0, { organizationType: 'claude_team', seatTier: 'team_premium', hasClaudeMax: false, hasClaudePro: false });
  assert.equal(am.accounts[0].seatTier, 'team_premium');
  assert.equal(am.accounts[0].subscriptionLost, null);
});

test('status names the lost plan, since when, and what to do', () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  am.applyProfileData(0, FREE);
  const text = renderStatus(am.getStatus(), { color: false });
  assert.match(text, /Plan\s+its OAuth profile no longer shows the Claude Max plan \(since .+ ago\) — renew the plan or disable the account/);
});

// A token with nothing to refresh it, rejected upstream, stayed `active` under
// the probe: the usage read can answer such a token 403 rather than 401, and a
// 401 from the profile read was dropped as an error. The account kept its place
// in rotation until a request routed to it took the 401.
const REJECTED = { error: 'HTTP 401: OAuth access token has been revoked.', status: 401 };
const UNAVAILABLE = { error: 'HTTP 403: Usage unavailable.', status: 403 };

test('a 401 from the profile read takes a token with nothing to refresh out of rotation', async () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn: async () => UNAVAILABLE, profileFn: async () => REJECTED, log: () => {} });
  await prober.probeAll();
  const row = am.getStatus().accounts[0];
  assert.equal(row.status, 'error');
  assert.equal(row.errorReason.code, 'credential_rejected');
});

test('a 401 from the usage read does the same', async () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn: async () => REJECTED, profileFn: async () => MAX, log: () => {} });
  await prober.probeAll();
  assert.equal(am.getStatus().accounts[0].errorReason?.code, 'credential_rejected');
});

test('an account with a refresh token is left to the refresh, not marked by the probe', async () => {
  const am = new AccountManager([oauth('a', { ...MAX, refreshToken: 'r-a' })], 0.98, { refreshFn: async () => { throw Object.assign(new Error('Token refresh failed (503)'), { status: 503 }); } });
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn: async () => UNAVAILABLE, profileFn: async () => REJECTED, log: () => {} });
  await prober.probeAll();
  assert.equal(am.getStatus().accounts[0].status, 'active');
});

test('a rejected token is not sent again by the probe until it changes', async () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  let reads = 0;
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn: async () => { reads++; return UNAVAILABLE; }, profileFn: async () => REJECTED, log: () => {} });
  await prober.probeAll();
  const { since } = am.getStatus().accounts[0].errorReason;
  await prober.probeAll();
  assert.equal(reads, 1);
  assert.equal(am.getStatus().accounts[0].errorReason.since, since);
  am.updateAccountTokens(0, { accessToken: 't-new', expiresAt: Date.now() + 3600_000 });
  await prober.probeAll();
  assert.equal(reads, 2, 'a new token is probed again');
});

// ── when the profile is read (#816) ───────────────────────────
// An on-demand probe re-reads the profile at once; a failed read is tried again
// on the next cycle instead of an hour later; the hourly recheck is measured
// from the cycle's start; an answer about a token replaced mid-read is dropped.

/** A promise with its resolve handle, for a read the test lets finish. */
function deferred() {
  /** @type {(v?: any) => void} */
  let resolve = () => {};
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

test('a forced probe re-reads the profile inside the recheck interval', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const am = new AccountManager([oauth('a', { ...MAX, email: 'a@example.com' })], 0.98);
  let reads = 0;
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn: usage, profileFn: async () => { reads++; return MAX; }, log: () => {} });
  await prober.probeAll();
  await prober.probeAll();
  assert.equal(reads, 1, 'a scheduled cycle waits for the interval');
  await prober.probeAll({ forceProfile: true });
  assert.equal(reads, 2, 'a forced one does not');
});

test('a forced probe during a running cycle runs one forced cycle after it, and its caller waits for that', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const am = new AccountManager([oauth('a', { ...MAX, email: 'a@example.com' })], 0.98);
  const gate = deferred();
  const called = deferred();
  let usageReads = 0;
  let reads = 0;
  const probeFn = async () => {
    usageReads++;
    if (usageReads === 1) { called.resolve(); await gate.promise; }
    return usage();
  };
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn, profileFn: async () => { reads++; return MAX; }, log: () => {} });
  const first = prober.probeAll();
  await called.promise;
  assert.equal(prober.getStatus().running, true);
  await prober.probeAll(); // a scheduled tick: skipped, as before
  let forcedDone = false;
  const forced = [prober.probeAll({ forceProfile: true }), prober.probeAll({ forceProfile: true })]
    .map(p => p.then(() => { forcedDone = true; }));
  gate.resolve();
  await first;
  await Promise.all(forced);
  assert.ok(forcedDone);
  assert.equal(usageReads, 2, 'the skipped tick ran nothing, the two forced asks ran one cycle');
  assert.equal(reads, 2, 'the forced cycle read the profile inside the interval');
  assert.equal(prober.getStatus().running, false);
});

test('the recheck is timed from the cycle start, not from when the usage read returned', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const am = new AccountManager([oauth('a', { ...MAX, email: 'a@example.com' })], 0.98);
  let reads = 0;
  let usageReads = 0;
  // Only the first usage read is slow: the read an hour later must be due at
  // the cycle's own start, before its usage read returns.
  const slowUsage = async () => { if (usageReads++ === 0) t.mock.timers.setTime(Date.now() + 30_000); return usage(); };
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn: slowUsage, profileFn: async () => { reads++; return MAX; }, log: () => {} });
  await prober.probeAll();
  t.mock.timers.setTime(START + PROFILE_RECHECK_MS);
  await prober.probeAll();
  assert.equal(reads, 2, 'the cycle an hour after the last one reads again');
});

test('a failed profile read is tried again on the next cycle, and shows on an ok row', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const am = new AccountManager([oauth('a', { ...MAX, email: 'a@example.com' })], 0.98);
  const answers = [{ error: 'HTTP 503', status: 503 }, MAX, MAX];
  let reads = 0;
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn: usage, profileFn: async () => answers[reads++], log: () => {} });
  await prober.probeAll();
  let row = prober.getStatus().accounts[0];
  assert.equal(row.status, 'ok');
  assert.equal(row.error, 'profile: HTTP 503');
  await prober.probeAll();
  assert.equal(reads, 2, 'retried on the next cycle');
  row = prober.getStatus().accounts[0];
  assert.equal(row.error, null);
  await prober.probeAll();
  assert.equal(reads, 2, 'a successful read waits for the interval again');
});

test('a timed-out profile read is tried again on the next cycle', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  const am = new AccountManager([oauth('a', { ...MAX, email: 'a@example.com' })], 0.98);
  const called = deferred();
  let reads = 0;
  const profileFn = () => {
    reads++;
    if (reads === 1) { called.resolve(); return new Promise(() => {}); }
    return Promise.resolve(MAX);
  };
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, timeoutMs: 1000, probeFn: usage, profileFn, log: () => {} });
  const run = prober.probeAll();
  await called.promise;
  t.mock.timers.tick(1000);
  await run;
  assert.equal(prober.getStatus().accounts[0].error, 'profile: timed out');
  await prober.probeAll();
  assert.equal(reads, 2);
});

test('a profile answer about a token replaced mid-read is dropped', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const am = new AccountManager([oauth('a', { ...MAX, email: 'a@example.com' })], 0.98);
  let reads = 0;
  const profileFn = async () => {
    reads++;
    if (reads === 1) {
      am.updateAccountTokens(0, { accessToken: 't-new', expiresAt: Date.now() + 3600_000 });
      return REJECTED;
    }
    return MAX;
  };
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn: usage, profileFn, log: () => {} });
  await prober.probeAll();
  assert.equal(am.getStatus().accounts[0].status, 'active', "the old token's 401 does not mark the new one");
  assert.equal(prober.getStatus().accounts[0].error, null);
  await prober.probeAll();
  assert.equal(reads, 2, 'the new token is read on the next cycle');
});
