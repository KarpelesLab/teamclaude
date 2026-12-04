import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { Prober, PROFILE_RECHECK_MS, PROFILE_429_FALLBACK_MS } from '../src/prober.js';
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
  const prober = new Prober(am, { intervalMs: 0, probeFn: usage, profileFn: async () => { reads++; return MAX; }, log: () => {} });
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
  const prober = new Prober(am, { intervalMs: 0, probeFn: usage, profileFn: async (token) => { seen.push(token); return MAX; }, log: () => {} });
  await prober.probeAll();
  assert.deepEqual(seen.sort(), ['t-other', 't-same']);
});

test('a plan that turns free is reported with when it was seen, and the account stays in rotation', async () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  const prober = new Prober(am, { intervalMs: 0, probeFn: usage, profileFn: async () => FREE, log: () => {} });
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
  const prober = new Prober(am, { intervalMs: 0, probeFn: async () => ({ error: 'HTTP 403', status: 403 }), profileFn: async () => FREE, log: () => {} });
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
// the probe: the usage read can answer such a token 429 rather than 401, and a
// 401 from the profile read was dropped as an error. The account kept its place
// in rotation until a request routed to it took the 401.
const REJECTED = { error: 'HTTP 401: OAuth access token has been revoked.', status: 401 };
const LIMITED = { error: 'HTTP 429: Rate limited. Please try again later.', status: 429 };

test('a 401 from the profile read takes a token with nothing to refresh out of rotation', async () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  const prober = new Prober(am, { intervalMs: 0, probeFn: async () => LIMITED, profileFn: async () => REJECTED, log: () => {} });
  await prober.probeAll();
  const row = am.getStatus().accounts[0];
  assert.equal(row.status, 'error');
  assert.equal(row.errorReason.code, 'credential_rejected');
});

test('a 401 from the usage read does the same', async () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  const prober = new Prober(am, { intervalMs: 0, probeFn: async () => REJECTED, profileFn: async () => MAX, log: () => {} });
  await prober.probeAll();
  assert.equal(am.getStatus().accounts[0].errorReason?.code, 'credential_rejected');
});

test('an account with a refresh token is left to the refresh, not marked by the probe', async () => {
  const am = new AccountManager([oauth('a', { ...MAX, refreshToken: 'r-a' })], 0.98, { refreshFn: async () => { throw Object.assign(new Error('Token refresh failed (503)'), { status: 503 }); } });
  const prober = new Prober(am, { intervalMs: 0, probeFn: async () => LIMITED, profileFn: async () => REJECTED, log: () => {} });
  await prober.probeAll();
  assert.equal(am.getStatus().accounts[0].status, 'active');
});

test('a rejected token is not sent again by the probe until it changes', async () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  let reads = 0;
  const prober = new Prober(am, { intervalMs: 0, probeFn: async () => { reads++; return LIMITED; }, profileFn: async () => REJECTED, log: () => {} });
  await prober.probeAll();
  const { since } = am.getStatus().accounts[0].errorReason;
  await prober.probeAll();
  assert.equal(reads, 1);
  assert.equal(am.getStatus().accounts[0].errorReason.since, since);
  am.updateAccountTokens(0, { accessToken: 't-new', expiresAt: Date.now() + 3600_000 });
  await prober.probeAll();
  assert.equal(reads, 2, 'a new token is probed again');
});

test('forceProfile re-reads the profile inside the hourly interval and picks up a tier upgrade', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const MAX5 = { organizationType: 'claude_max', rateLimitTier: 'default_claude_max_5x', hasClaudeMax: true, hasClaudePro: false };
  const am = new AccountManager([oauth('a', MAX5)], 0.98);
  let plan = MAX5;
  let reads = 0;
  const prober = new Prober(am, {
    intervalMs: 0,
    probeFn: usage,
    profileFn: async () => { reads++; return plan; },
    log: () => {},
  });

  await prober.probeAll();
  assert.equal(reads, 1);
  assert.equal(am.accounts[0].rateLimitTier, 'default_claude_max_5x');

  plan = MAX;
  t.mock.timers.setTime(START + 60_000);
  await prober.probeAll();
  assert.equal(reads, 1, 'scheduled probe inside interval keeps cached tier');

  await prober.probeAll({ forceProfile: true });
  assert.equal(reads, 2, 'manual probe bypasses the hourly cache');
  assert.equal(am.accounts[0].rateLimitTier, 'default_claude_max_20x');
});

test('a failed or timed-out profile read is retried on the next probe cycle', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  const answers = [
    { error: 'HTTP 503', status: 503 },
    null,
    PRO,
    PRO,
  ];
  let reads = 0;
  const prober = new Prober(am, {
    intervalMs: 0,
    probeFn: usage,
    profileFn: async () => answers[reads++],
    log: () => {},
  });

  await prober.probeAll();
  assert.equal(reads, 1);
  assert.equal(am.accounts[0].rateLimitTier, 'default_claude_max_20x');

  t.mock.timers.setTime(START + 5 * 60_000);
  await prober.probeAll();
  assert.equal(reads, 2, 'retries immediately after HTTP error');

  t.mock.timers.setTime(START + 10 * 60_000);
  await prober.probeAll();
  assert.equal(reads, 3, 'retries immediately after timeout');
  assert.equal(am.accounts[0].rateLimitTier, 'default_claude_pro');

  t.mock.timers.setTime(START + 15 * 60_000);
  await prober.probeAll();
  assert.equal(reads, 3, 'once a read succeeds, the hourly interval applies');
});

test('profile interval is anchored to cycle start so usage latency does not drift it', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  let latency = 300;
  let reads = 0;
  const prober = new Prober(am, {
    intervalMs: 0,
    probeFn: async () => {
      t.mock.timers.tick(latency);
      return { fiveHour: { utilization: 0.1, resetAt: 1000 } };
    },
    profileFn: async () => { reads++; return MAX; },
    log: () => {},
  });

  await prober.probeAll();
  assert.equal(reads, 1);

  latency = 50;
  t.mock.timers.setTime(START + PROFILE_RECHECK_MS);
  await prober.probeAll();
  assert.equal(reads, 2, 'cycle at START + PROFILE_RECHECK_MS is not skipped due to first cycle usage latency');
});

test('manual forceProfile waits for an in-flight scheduled probe without re-running usage probes and coalesces concurrent forced probes', async () => {
  const MAX5 = { organizationType: 'claude_max', rateLimitTier: 'default_claude_max_5x', hasClaudeMax: true, hasClaudePro: false };
  const am = new AccountManager([oauth('a', MAX5)], 0.98);
  /** @type {(v: any) => void} */
  let releaseUsage;
  let usageGate = new Promise(resolve => { releaseUsage = resolve; });
  let usageCalls = 0;
  let profileCalls = 0;
  let plan = MAX5;

  const prober = new Prober(am, {
    intervalMs: 0,
    probeFn: async () => { usageCalls++; return usageGate; },
    profileFn: async () => { profileCalls++; return plan; },
    log: () => {},
  });

  // Prime profile cache at t0
  releaseUsage({ fiveHour: { utilization: 0.1, resetAt: 1000 } });
  await prober.probeAll();
  assert.equal(usageCalls, 1);
  assert.equal(profileCalls, 1);

  // Start a scheduled cycle that blocks on probeFn; upgrade happens meanwhile.
  usageGate = new Promise(resolve => { releaseUsage = resolve; });
  plan = MAX;
  const scheduled = prober.probeAll();
  // Fire two manual forced probes while the scheduled one is in flight.
  const manual1 = prober.probeAll({ forceProfile: true });
  const manual2 = prober.probeAll({ forceProfile: true });

  releaseUsage({ fiveHour: { utilization: 0.1, resetAt: 1000 } });
  await Promise.all([scheduled, manual1, manual2]);

  assert.equal(usageCalls, 2, 'waiting forced probes do not re-run usage after the in-flight cycle');
  assert.equal(profileCalls, 2, 'both forced probes share one forced profile refresh after the scheduled cycle');
  assert.equal(am.accounts[0].rateLimitTier, 'default_claude_max_20x');
});

test('a failed manual profile read clears the cached timestamp so the next cycle retries', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const MAX5 = { organizationType: 'claude_max', rateLimitTier: 'default_claude_max_5x', hasClaudeMax: true, hasClaudePro: false };
  const am = new AccountManager([oauth('a', MAX5)], 0.98);
  const answers = [MAX5, { error: 'HTTP 503', status: 503 }, MAX];
  let reads = 0;
  const prober = new Prober(am, {
    intervalMs: 0,
    probeFn: usage,
    profileFn: async () => answers[reads++],
    log: () => {},
  });

  await prober.probeAll();
  assert.equal(reads, 1);

  t.mock.timers.setTime(START + 60_000);
  await prober.probeAll({ forceProfile: true });
  assert.equal(reads, 2);
  assert.equal(am.accounts[0].rateLimitTier, 'default_claude_max_5x');

  t.mock.timers.setTime(START + 5 * 60_000);
  await prober.probeAll();
  assert.equal(reads, 3, 'scheduled cycle retries right away after a failed manual read');
  assert.equal(am.accounts[0].rateLimitTier, 'default_claude_max_20x');
});

test('manual forceProfile still reads the profile when the usage read times out', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const MAX5 = { organizationType: 'claude_max', rateLimitTier: 'default_claude_max_5x', hasClaudeMax: true, hasClaudePro: false };
  const am = new AccountManager([oauth('a', MAX5)], 0.98);
  let profileReads = 0;
  let plan = MAX5;
  const prober = new Prober(am, {
    intervalMs: 0,
    probeFn: async () => null,
    profileFn: async () => { profileReads++; return plan; },
    log: () => {},
  });

  // First scheduled cycle reads the profile (never read yet) even on usage timeout.
  await prober.probeAll();
  assert.equal(profileReads, 1);

  plan = MAX;
  t.mock.timers.setTime(START + 60_000);
  await prober.probeAll();
  assert.equal(profileReads, 1, 'scheduled cycle inside the hourly interval skips profile on usage timeout');

  await prober.probeAll({ forceProfile: true });
  assert.equal(profileReads, 2, 'forced probe reads profile despite usage timeout');
  assert.equal(am.accounts[0].rateLimitTier, 'default_claude_max_20x');
  assert.equal(prober.getStatus().accounts[0].status, 'timeout', 'usage timeout status is preserved');
});

test('a failed profile read is still retried on the next scheduled cycle even if usage times out', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const MAX5 = { organizationType: 'claude_max', rateLimitTier: 'default_claude_max_5x', hasClaudeMax: true, hasClaudePro: false };
  const am = new AccountManager([oauth('a', MAX5)], 0.98);
  let usageResult = { fiveHour: { utilization: 0.1, resetAt: 1000 } };
  const answers = [MAX5, { error: 'HTTP 503', status: 503 }, MAX];
  let reads = 0;
  const prober = new Prober(am, {
    intervalMs: 0,
    probeFn: async () => usageResult,
    profileFn: async () => answers[reads++],
    log: () => {},
  });

  await prober.probeAll();
  t.mock.timers.setTime(START + 60_000);
  await prober.probeAll({ forceProfile: true });
  assert.equal(reads, 2);

  usageResult = null;
  t.mock.timers.setTime(START + 5 * 60_000);
  await prober.probeAll();
  assert.equal(reads, 3, 'scheduled retry runs even when usage timed out');
  assert.equal(am.accounts[0].rateLimitTier, 'default_claude_max_20x');
});

test('profile timeout aborts the in-flight request signal and stale 401 does not reject a rotated token', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START });
  const MAX5 = { organizationType: 'claude_max', rateLimitTier: 'default_claude_max_5x', hasClaudeMax: true, hasClaudePro: false };
  const am = new AccountManager([oauth('a', MAX5)], 0.98);
  let aborted = false;
  /** @type {() => void} */
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const prober = new Prober(am, {
    intervalMs: 0,
    timeoutMs: 25,
    probeFn: usage,
    profileFn: (_token, _routing, opts) => new Promise((resolve) => {
      markStarted();
      opts?.signal?.addEventListener('abort', () => {
        aborted = true;
        resolve(null);
      });
    }),
    log: () => {},
  });

  const run1 = prober.probeAll({ forceProfile: true });
  await started;
  await Promise.resolve();
  t.mock.timers.tick(25);
  await run1;
  assert.equal(aborted, true, 'timeout aborts AbortSignal passed to profileFn');

  // Prime profile cache, then rotate token while a slow 401 answer from the old token is in flight:
  // the stale 401 must not reject the new token, and the next scheduled cycle must profile the new token.
  let plan = MAX5;
  let reads = 0;
  const prober2 = new Prober(am, {
    intervalMs: 0,
    timeoutMs: 1000,
    probeFn: usage,
    profileFn: async () => {
      reads++;
      if (reads === 1) return plan;
      if (reads === 2) {
        am.updateAccountTokens(0, { accessToken: 't-rotated', expiresAt: Date.now() + 3600_000 });
        return REJECTED;
      }
      return MAX;
    },
    log: () => {},
  });
  await prober2.probeAll();
  assert.equal(reads, 1);

  t.mock.timers.setTime(START + 60_000);
  await prober2.probeAll({ forceProfile: true });
  assert.equal(reads, 2);
  assert.equal(am.accounts[0].status, 'active', 'stale 401 for old token does not mark rotated token rejected');

  t.mock.timers.setTime(START + 5 * 60_000);
  await prober2.probeAll();
  assert.equal(reads, 3, 'scheduled cycle after token rotation re-reads profile instead of keeping old token timestamp');
  assert.equal(am.accounts[0].rateLimitTier, 'default_claude_max_20x');
});

test('profile read re-checks account eligibility after usage read so a backend swap never hits Anthropic', async () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  let profileCalled = false;
  const prober = new Prober(am, {
    intervalMs: 0,
    probeFn: async () => {
      // Simulate reload turning this entry into a third-party backend while usage read was in flight.
      am.accounts[0].upstream = 'https://api.deepseek.com/anthropic';
      am.accounts[0].credential = 'backend-secret-key';
      return null;
    },
    profileFn: async () => { profileCalled = true; return MAX; },
    log: () => {},
  });

  await prober.probeAll({ forceProfile: true });
  assert.equal(profileCalled, false, 'third-party backend key is never sent to Anthropic profile endpoint');
});

test('aborted 401 body from profile read is treated as timeout, not credential_rejected, and profile error surfaces in status', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START });
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  /** @type {() => void} */
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const prober = new Prober(am, {
    intervalMs: 0,
    timeoutMs: 25,
    probeFn: usage,
    profileFn: (_token, _routing, opts) => new Promise((resolve) => {
      markStarted();
      opts?.signal?.addEventListener('abort', () => {
        resolve({ error: 'HTTP 401', status: 401 });
      });
    }),
    log: () => {},
  });

  const run = prober.probeAll({ forceProfile: true });
  await started;
  await Promise.resolve();
  t.mock.timers.tick(25);
  await run;

  assert.equal(am.accounts[0].status, 'active', 'aborted 401 body must not take account out of rotation');
  assert.equal(prober.getStatus().accounts[0].status, 'ok');
  assert.equal(prober.getStatus().accounts[0].error, 'profile: profile read timed out');
});

test('profile 429 Retry-After pauses both scheduled and manual profile retries until retryAt', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const MAX5 = { organizationType: 'claude_max', rateLimitTier: 'default_claude_max_5x', hasClaudeMax: true, hasClaudePro: false };
  const am = new AccountManager([oauth('a', MAX5)], 0.98);
  let reads = 0;
  const prober = new Prober(am, {
    intervalMs: 0,
    probeFn: usage,
    profileFn: async () => {
      reads++;
      if (reads === 1) return { error: 'HTTP 429', status: 429, retryAt: START + 10 * 60_000 };
      return MAX;
    },
    log: () => {},
  });

  await prober.probeAll();
  assert.equal(reads, 1);
  assert.equal(prober.getStatus().accounts[0].error, 'profile: HTTP 429');

  t.mock.timers.setTime(START + 5 * 60_000);
  await prober.probeAll();
  await prober.probeAll({ forceProfile: true });
  assert.equal(reads, 1, 'Retry-After holds back both scheduled and manual retries');
  assert.match(prober.getStatus().accounts[0].error ?? '', /^profile: rate limited until /, 'surfaces hold reason instead of clearing error');

  t.mock.timers.setTime(START + 10 * 60_000);
  await prober.probeAll();
  assert.equal(reads, 2, 'retries once Retry-After expires');
  assert.equal(am.accounts[0].rateLimitTier, 'default_claude_max_20x');
  assert.equal(prober.getStatus().accounts[0].error, null);
});

test('profile 429 without Retry-After applies fallback backoff and aborted 429 preserves retryAt', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START });
  const MAX5 = { organizationType: 'claude_max', rateLimitTier: 'default_claude_max_5x', hasClaudeMax: true, hasClaudePro: false };
  const am = new AccountManager([oauth('a', MAX5)], 0.98);
  let reads = 0;
  /** @type {() => void} */
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const prober = new Prober(am, {
    intervalMs: 0,
    timeoutMs: 25,
    probeFn: usage,
    profileFn: async (_token, _routing, opts) => {
      reads++;
      if (reads === 1) return { error: 'HTTP 429', status: 429, retryAt: null };
      if (reads === 2) {
        return new Promise((resolve) => {
          markStarted();
          opts?.signal?.addEventListener('abort', () => {
            resolve({ error: 'HTTP 429', status: 429, retryAt: Date.now() + 8 * 60_000 });
          });
        });
      }
      return MAX;
    },
    log: () => {},
  });

  await prober.probeAll();
  assert.equal(reads, 1);

  // Inside 5m fallback backoff -> held back even for manual probe.
  t.mock.timers.setTime(START + 60_000);
  await prober.probeAll({ forceProfile: true });
  assert.equal(reads, 1);

  // Past 5m fallback -> runs read #2, which aborts while carrying retryAt (+8m).
  t.mock.timers.setTime(START + PROFILE_429_FALLBACK_MS);
  const run2 = prober.probeAll();
  await started;
  await Promise.resolve();
  t.mock.timers.tick(25);
  await run2;
  assert.equal(reads, 2);

  // Inside +8m Retry-After from aborted read #2 -> held back.
  t.mock.timers.setTime(START + PROFILE_429_FALLBACK_MS + 4 * 60_000);
  await prober.probeAll({ forceProfile: true });
  assert.equal(reads, 2, 'aborted 429 still preserves Retry-After');

  // Past +8m -> retries and updates tier.
  t.mock.timers.setTime(START + PROFILE_429_FALLBACK_MS + 8 * 60_000 + 25);
  await prober.probeAll();
  assert.equal(reads, 3);
  assert.equal(am.accounts[0].rateLimitTier, 'default_claude_max_20x');
});

test('aborted 401 carrying Retry-After still does not mark token rejected', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START });
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  /** @type {() => void} */
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const prober = new Prober(am, {
    intervalMs: 0,
    timeoutMs: 25,
    probeFn: usage,
    profileFn: (_token, _routing, opts) => new Promise((resolve) => {
      markStarted();
      opts?.signal?.addEventListener('abort', () => {
        resolve({ error: 'HTTP 401', status: 401, retryAt: START + 60_000 });
      });
    }),
    log: () => {},
  });

  const run = prober.probeAll({ forceProfile: true });
  await started;
  await Promise.resolve();
  t.mock.timers.tick(25);
  await run;

  assert.equal(am.accounts[0].status, 'active', 'aborted 401 with Retry-After must not mark token rejected');
  assert.equal(prober.getStatus().accounts[0].error, 'profile: profile read timed out');
});

test('deferred manual profile run refreshes expired tokens on newly enabled accounts and does not re-read profiles fetched after queueing', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const MAX5 = { organizationType: 'claude_max', rateLimitTier: 'default_claude_max_5x', hasClaudeMax: true, hasClaudePro: false };
  let refreshed = false;
  const am = new AccountManager([
    oauth('a', MAX5),
    oauth('b', { ...MAX5, disabled: true, refreshToken: 'r-b', expiresAt: START - 1000 }),
  ], 0.98, {
    refreshFn: async () => {
      refreshed = true;
      return { accessToken: 't-b-fresh', refreshToken: 'r-b2', expiresAt: START + 3600_000 };
    },
  });

  /** @type {(v: any) => void} */
  let releaseUsage;
  let usageGate = new Promise(resolve => { releaseUsage = resolve; });
  /** @type {string[]} */
  const profileTokens = [];

  const prober = new Prober(am, {
    intervalMs: 0,
    probeFn: async () => usageGate,
    profileFn: async (token) => { profileTokens.push(token); return MAX; },
    log: () => {},
  });

  // Start scheduled cycle (probes `a` only since `b` is disabled; `a`'s profile has never been read so it will read during this cycle).
  const scheduled = prober.probeAll();
  // Enable `b` and request manual forceProfile while scheduled cycle is waiting on `a`'s usage read.
  t.mock.timers.setTime(START + 100);
  am.accounts[1].disabled = false;
  const manual = prober.probeAll({ forceProfile: true });

  // Advance clock slightly so `a`'s profile read during scheduled cycle starts after `requestedAt`.
  t.mock.timers.setTime(START + 200);
  releaseUsage({ fiveHour: { utilization: 0.1, resetAt: 1000 } });
  await Promise.all([scheduled, manual]);

  assert.equal(refreshed, true, 'newly enabled account refreshes expired token before deferred profile read');
  assert.deepEqual(profileTokens, ['t-a', 't-b-fresh'], 'a is not double-fetched and b uses its refreshed token');
  assert.equal(am.accounts[0].rateLimitTier, 'default_claude_max_20x');
  assert.equal(am.accounts[1].rateLimitTier, 'default_claude_max_20x');
});

test('a full probe arriving during a profiles-only pass runs quotas next, rotated tokens are re-read, and same-name accounts isolate errors', async () => {
  const MAX5 = { organizationType: 'claude_max', rateLimitTier: 'default_claude_max_5x', hasClaudeMax: true, hasClaudePro: false };
  const am = new AccountManager([
    oauth('same', MAX5),
    oauth('same', { ...MAX5, accessToken: 't-second' }),
  ], 0.98);

  /** @type {(v: any) => void} */
  let releaseUsage;
  let usageGate = new Promise(resolve => { releaseUsage = resolve; });
  /** @type {() => void} */
  let markProfileBlocking;
  const profileBlocking = new Promise(resolve => { markProfileBlocking = resolve; });
  /** @type {(v: any) => void} */
  let releaseProfile;
  const profileGate = new Promise(resolve => { releaseProfile = resolve; });

  let usageCalls = 0;
  const seenProfileTokens = [];

  const prober = new Prober(am, {
    intervalMs: 0,
    probeFn: async () => {
      usageCalls++;
      if (usageCalls <= 2) return usageGate;
      return { fiveHour: { utilization: 0.2, resetAt: 2000 } };
    },
    profileFn: async (token) => {
      seenProfileTokens.push(token);
      if (token === 't-same') {
        // After scheduled cycle reads t-same, rotate token on account[0] before deferred run.
        am.updateAccountTokens(0, { accessToken: 't-same-rotated', expiresAt: Date.now() + 3600_000 });
        return MAX5;
      }
      if (token === 't-same-rotated') {
        markProfileBlocking();
        return profileGate;
      }
      if (token === 't-second') return { error: 'HTTP 503', status: 503 };
      return MAX;
    },
    log: () => {},
  });

  // 1) Scheduled pass blocks on usageGate; queue a manual forceProfile.
  const scheduled = prober.probeAll();
  const manual1 = prober.probeAll({ forceProfile: true });
  releaseUsage({ fiveHour: { utilization: 0.1, resetAt: 1000 } });
  await scheduled;

  // 2) _runProfilesOnly starts and blocks on t-same-rotated.
  await profileBlocking;

  // 3) While _runProfilesOnly is running, a new scheduled probeAll() arrives (wants quotas!).
  const nextScheduled = prober.probeAll();
  releaseProfile(MAX);
  await Promise.all([manual1, nextScheduled]);

  assert.equal(usageCalls, 4, 'scheduled probe arriving during profiles-only pass runs a full quota pass after it');
  assert.ok(seenProfileTokens.includes('t-same-rotated'), 'rotated token is not skipped in deferred profile pass');
  assert.equal(am.accounts[0].rateLimitTier, 'default_claude_max_20x');

  // Verify same-name accounts isolate probe error status: second account failed with 503, first succeeded.
  const statuses = prober.getStatus().accounts;
  assert.equal(statuses[0].error, null);
  assert.equal(statuses[1].error, 'profile: HTTP 503');
});

test('disabling or stopping the prober cancels a queued scheduled pass without disturbing manual runs', async () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  /** @type {() => void} */
  let markProfileBlocking;
  const profileBlocking = new Promise(resolve => { markProfileBlocking = resolve; });
  /** @type {(v: any) => void} */
  let releaseProfile;
  const profileGate = new Promise(resolve => { releaseProfile = resolve; });

  let usageCalls = 0;
  const prober = new Prober(am, {
    intervalMs: 60_000,
    probeFn: async () => { usageCalls++; return { fiveHour: { utilization: 0.1, resetAt: 1000 } }; },
    profileFn: async () => {
      if (usageCalls === 1) {
        markProfileBlocking();
        return profileGate;
      }
      return MAX;
    },
    log: () => {},
  });

  // Start a manual pass that blocks on profileFn, queue a scheduled pass during it, then turn probe off.
  const manual = prober.probeAll({ forceProfile: true });
  await profileBlocking;
  const scheduled = prober.probeAll();
  prober.reschedule(0);
  releaseProfile(MAX);
  await Promise.all([manual, scheduled]);

  assert.equal(usageCalls, 1, 'queued scheduled pass does not run after prober is turned off');
});

test('consecutive non-429 profile errors retry once immediately then back off for scheduled cycles while allowing manual probes', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const MAX5 = { organizationType: 'claude_max', rateLimitTier: 'default_claude_max_5x', hasClaudeMax: true, hasClaudePro: false };
  const am = new AccountManager([oauth('a', MAX5)], 0.98);
  let reads = 0;
  let answer = { error: 'HTTP 403', status: 403 };
  const prober = new Prober(am, {
    intervalMs: 0,
    probeFn: usage,
    profileFn: async () => { reads++; return answer; },
    log: () => {},
  });

  // 1st failure -> retries right away on next scheduled cycle.
  await prober.probeAll();
  assert.equal(reads, 1);

  t.mock.timers.setTime(START + 30_000);
  await prober.probeAll();
  assert.equal(reads, 2, 'first failure retries on the very next cycle');

  // 2nd failure arms 5m backoff -> scheduled cycle at +60s is skipped, manual still runs.
  t.mock.timers.setTime(START + 90_000);
  await prober.probeAll();
  assert.equal(reads, 2, 'consecutive failure backs off scheduled cycles');
  assert.equal(prober.getStatus().accounts[0].error, 'profile: HTTP 403');

  answer = MAX;
  await prober.probeAll({ forceProfile: true });
  assert.equal(reads, 3, 'manual probe bypasses non-429 failure backoff');
  assert.equal(am.accounts[0].rateLimitTier, 'default_claude_max_20x');
  assert.equal(prober.getStatus().accounts[0].error, null);
});
