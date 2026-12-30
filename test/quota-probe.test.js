import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeUsageBucket, findScopedWeeklyLimit, normalizeUsagePayload, fetchUsage } from '../src/oauth.js';
import { AccountManager, isFableModel, parseRequestModel } from '../src/account-manager.js';
import { Prober, MAX_PROBE_INTERVAL_MS, probeApplicable } from '../src/prober.js';
import * as qt from '../test-helpers/quota-table.js';

function oauth(name, extra = {}) {
  return { name, type: 'oauth', accessToken: 't-' + name, expiresAt: Date.now() + 3600_000, ...extra };
}

// ── normalizeUsageBucket ──────────────────────────────────────

test('normalizeUsageBucket converts OAuth usage percentages to 0-1', () => {
  assert.equal(normalizeUsageBucket({ used_percentage: 42 }).utilization, 0.42);
  assert.equal(normalizeUsageBucket({ utilization: 1 }).utilization, 0.01);
  assert.equal(normalizeUsageBucket({ utilization: 2 }).utilization, 0.02);
  assert.equal(normalizeUsageBucket({ utilization: 100 }).utilization, 1);
  assert.equal(normalizeUsageBucket({ used_percentage: '30' }).utilization, 0.3);
  assert.equal(normalizeUsageBucket({ used_percentage: 1 }).utilization, 0.01);
  assert.equal(normalizeUsageBucket({ used_percentage: '1' }).utilization, 0.01);
  assert.equal(normalizeUsageBucket({ usedPercentage: '1' }).utilization, 0.01);
  assert.equal(normalizeUsageBucket({ utilization: '1' }).utilization, 0.01);
  assert.equal(normalizeUsageBucket(null), null);
  assert.equal(normalizeUsageBucket({}).utilization, null);
});

test('normalizeUsageBucket normalizes resets to ms epoch', () => {
  assert.equal(normalizeUsageBucket({ resets_at: 1700000000 }).resetAt, 1700000000000);     // seconds → ms
  assert.equal(normalizeUsageBucket({ resets_at: 1700000000000 }).resetAt, 1700000000000);  // already ms
  assert.equal(normalizeUsageBucket({ resets_at: '2026-01-01T00:00:00Z' }).resetAt, Date.parse('2026-01-01T00:00:00Z'));
});

// ── findScopedWeeklyLimit ─────────────────────────────────────

test('findScopedWeeklyLimit pulls a per-model weekly bucket from limits[]', () => {
  // Shape mirrors the real /api/oauth/usage payload: model-scoped weekly quota
  // lives in limits[] (the legacy seven_day_<model> top-level keys read null).
  const data = { limits: [
    { kind: 'session', group: 'session', percent: 47, scope: null },
    { kind: 'weekly_all', group: 'weekly', percent: 8, scope: null },
    { kind: 'weekly_scoped', group: 'weekly', percent: 100,
      resets_at: '2026-07-03T17:00:00Z', scope: { model: { display_name: 'Fable' } } },
  ]};
  const b = normalizeUsageBucket(findScopedWeeklyLimit(data, /fable/i));
  assert.equal(b.utilization, 1);
  assert.equal(b.resetAt, Date.parse('2026-07-03T17:00:00Z'));

  assert.equal(findScopedWeeklyLimit(data, /sonnet/i), null);   // no Sonnet-scoped entry
  assert.equal(findScopedWeeklyLimit({}, /fable/i), null);      // no limits[] at all
  assert.equal(findScopedWeeklyLimit({ limits: [] }, /fable/i), null);
});

// ── applyUsageData ────────────────────────────────────────────

test('applyUsageData populates 5h/7d/sonnet/fable without counting a request', () => {
  const am = new AccountManager([oauth('a')], 0.98);
  am.applyUsageData(0, {
    fiveHour: { utilization: 0.2, resetAt: 111 },
    sevenDay: { utilization: 0.4, resetAt: 222 },
    sevenDaySonnet: { utilization: 0.6, resetAt: 333 },
    sevenDayFable: { utilization: 0.5, resetAt: 444 },
  });
  const a = am.accounts[0];
  assert.equal(a.quota.unified5h, 0.2);
  assert.equal(a.quota.unified7d, 0.4);
  assert.equal(a.quota.unified7dSonnet, 0.6);
  assert.equal(a.quota.unified7dSonnetReset, 333);
  assert.equal(a.quota.unified7dFable, 0.5);
  assert.equal(a.quota.unified7dFableReset, 444);
  assert.equal(a.usage.totalRequests, 0);   // a probe is not real traffic
  assert.equal(a.probing, false);            // learned the weekly window…
  assert.equal(a.requalify, true);           // …so re-evaluate selection
});

test('sonnet + fable quota survive the persistence round-trip', () => {
  const am1 = new AccountManager([oauth('a', { accountUuid: 'p1' })], 0.98);
  am1.applyUsageData(0, {
    sevenDaySonnet: { utilization: 0.7, resetAt: 999 },
    sevenDayFable: { utilization: 0.3, resetAt: 888 },
  });
  const am2 = new AccountManager([oauth('a', { accountUuid: 'p1' })], 0.98);
  am2.restoreQuotaState(am1.exportQuotaState());
  assert.equal(am2.accounts[0].quota.unified7dSonnet, 0.7);
  assert.equal(am2.accounts[0].quota.unified7dSonnetReset, 999);
  assert.equal(am2.accounts[0].quota.unified7dFable, 0.3);
  assert.equal(am2.accounts[0].quota.unified7dFableReset, 888);
});

// ── normalizeUsagePayload: what a probe can conclude ──────────

// Shape copied from a real Max payload: the account has a Fable cap it has not
// touched (percent 0, no window started) and no Sonnet cap at all.
const USAGE_PAYLOAD = {
  five_hour: { utilization: 15, resets_at: '2026-09-02T13:59:59Z' },
  seven_day: { utilization: 6, resets_at: '2026-09-04T03:59:59Z' },
  seven_day_sonnet: null,
  limits: [
    { kind: 'session', group: 'session', percent: 15, scope: null },
    { kind: 'weekly_all', group: 'weekly', percent: 6, scope: null },
    { kind: 'weekly_scoped', group: 'weekly', percent: 0, resets_at: null,
      scope: { model: { id: null, display_name: 'Fable' } } },
  ],
};

test('a listed-but-unused family reads as zero with no window', () => {
  const u = normalizeUsagePayload(USAGE_PAYLOAD);
  assert.equal(u.sevenDayFable.utilization, 0);
  assert.equal(u.sevenDayFable.resetAt, null);   // the window has not started
  assert.equal(u.sevenDaySonnet, null);          // this account has no Sonnet cap
  assert.equal(u.scopedWeeklyListed, true);      // …and upstream said so explicitly
});

test('Sonnet is read from the enumeration too, not only the legacy key', () => {
  const u = normalizeUsagePayload({ limits: [
    { kind: 'weekly_scoped', group: 'weekly', percent: 40, resets_at: '2026-09-04T03:59:59Z',
      scope: { model: { display_name: 'Sonnet' } } },
  ]});
  assert.equal(u.sevenDaySonnet.utilization, 0.4);
  // The legacy top-level key still wins where a plan still reports it.
  assert.equal(normalizeUsagePayload({ seven_day_sonnet: { utilization: 70 }, limits: [] }).sevenDaySonnet.utilization, 0.7);
});

test('a payload with no enumeration concludes nothing about families', () => {
  const u = normalizeUsagePayload({ five_hour: { utilization: 3 } });
  assert.equal(u.sevenDayFable, null);
  assert.equal(u.sevenDaySonnet, null);
  assert.equal(u.scopedWeeklyListed, false);
});

// ── applyUsageData: the probe revalidates family buckets ──────

// Put an account in the state #167 described: a spent family reading whose own
// reset is days out, so nothing expires it and selection refuses the family.
function sealFable(am, { utilization = 0.99 } = {}) {
  const q = am.accounts[0].quota;
  q.unified7dFable = utilization;
  q.unified7dFableReset = Date.now() + 7 * 24 * 3600_000;
  q.unified7dFableSeenAt = Date.now() - 60_000;
  return q;
}

test('a probe that reports the family available breaks the seal', () => {
  const am = new AccountManager([oauth('a')], 0.98);
  const q = sealFable(am);
  assert.equal(am.getActiveAccount(null, 'claude-fable-5'), null);   // refusing Fable

  am.applyUsageData(0, normalizeUsagePayload(USAGE_PAYLOAD));

  assert.equal(q.unified7dFable, 0);
  // The stale reset went with it: it was the shared weekly window, copied in by
  // the header path, and keeping it would misdate the bar and misrank selection.
  assert.equal(q.unified7dFableReset, null);
  assert.ok(q.unified7dFableSeenAt > Date.now() - 5000);             // freshly confirmed
  assert.equal(am.getActiveAccount(null, 'claude-fable-5').name, 'a');
});

test('a family missing from an enumeration is cleared, not kept', () => {
  const am = new AccountManager([oauth('a')], 0.98);
  const q = sealFable(am);
  // Upstream listed this account's scoped weekly caps and Fable was not among
  // them — the cap is gone, so the family falls back to the shared weekly gate.
  am.applyUsageData(0, normalizeUsagePayload({ limits: [
    { kind: 'weekly_all', group: 'weekly', percent: 6, scope: null },
  ]}));
  assert.equal(q.unified7dFable, null);
  assert.equal(q.unified7dFableReset, null);
  assert.equal(q.unified7dFableSeenAt, null);
  assert.equal(am.getActiveAccount(null, 'claude-fable-5').name, 'a');
});

test('a payload that enumerates nothing leaves the reading alone', () => {
  const am = new AccountManager([oauth('a')], 0.98);
  const q = sealFable(am);
  const reset = q.unified7dFableReset;
  // No enumeration: the family is missing because we cannot see it, not because
  // upstream says it is gone. Clearing here would drop a real cap and overspend.
  am.applyUsageData(0, normalizeUsagePayload({ five_hour: { utilization: 3 } }));
  assert.equal(q.unified7dFable, 0.99);
  assert.equal(q.unified7dFableReset, reset);
  // The staleness floor still frees it later; that path is unchanged.
});

test('a failed probe is not evidence', () => {
  const am = new AccountManager([oauth('a')], 0.98);
  const q = sealFable(am);
  am.applyUsageData(0, { error: 'HTTP 503', status: 503 });
  assert.equal(q.unified7dFable, 0.99);
  assert.equal(am.getActiveAccount(null, 'claude-fable-5'), null);
});

test('a probe that reports the family still spent keeps it spent', () => {
  const am = new AccountManager([oauth('a')], 0.98);
  const q = sealFable(am);
  const at = Math.floor((Date.now() + 48 * 3600_000) / 1000) * 1000;
  am.applyUsageData(0, normalizeUsagePayload({ limits: [
    { kind: 'weekly_scoped', group: 'weekly', percent: 99, resets_at: new Date(at).toISOString(),
      scope: { model: { display_name: 'Fable' } } },
  ]}));
  assert.equal(q.unified7dFable, 0.99);
  assert.equal(q.unified7dFableReset, at);        // now dated by its OWN window
  assert.equal(am.getActiveAccount(null, 'claude-fable-5'), null);
});

// ── updateQuota: Fable weekly from response headers ───────────

test('updateQuota records the Fable weekly bucket from the 7d_oi header', () => {
  const am = new AccountManager([oauth('a')], 0.98);
  const reset = Math.floor((Date.now() + 3600_000) / 1000);
  am.updateQuota(0, {
    'anthropic-ratelimit-unified-7d-utilization': '0.56',
    'anthropic-ratelimit-unified-7d-reset': String(reset),
    'anthropic-ratelimit-unified-7d_oi-utilization': '1.01',   // Fable, in overage
    'anthropic-ratelimit-unified-7d_oi-reset': String(reset),
  });
  const q = am.accounts[0].quota;
  assert.equal(q.unified7d, 0.56);
  assert.equal(q.unified7dFable, 1.01);                        // stored as a 0-1 fraction, can exceed 1
  assert.equal(q.unified7dFableReset, reset * 1000);           // seconds → ms
});

// ── model-aware selection: Fable exhaustion is model-scoped ───

test('isFableModel / parseRequestModel', () => {
  assert.equal(isFableModel('claude-fable-5'), true);
  assert.equal(isFableModel('claude-opus-4-8'), false);
  assert.equal(isFableModel(null), false);
  assert.equal(parseRequestModel(Buffer.from('{"model":"claude-fable-5","max_tokens":1}')), 'claude-fable-5');
  assert.equal(parseRequestModel('{ "model" : "claude-opus-4-8" }'), 'claude-opus-4-8');
  assert.equal(parseRequestModel('{"max_tokens":1}'), null);
  assert.equal(parseRequestModel(null), null);
});

test('a Fable-exhausted account is skipped for Fable but used for other models', () => {
  const am = new AccountManager([oauth('a'), oauth('b')], 0.98);
  // Account a: Fable weekly spent (from a prior 429's 7d_oi header); everything else fine.
  am.updateQuota(0, {
    'anthropic-ratelimit-unified-7d_oi-utilization': '1.01',
    'anthropic-ratelimit-unified-7d_oi-reset': String(Math.floor((Date.now() + 3600_000) / 1000)),
  });
  am.currentIndex = 0;

  // A Fable request must NOT land on the exhausted account…
  const forFable = am.getActiveAccount(null, 'claude-fable-5');
  assert.equal(forFable.name, 'b');

  // …but a non-Fable request still uses it (its Fable cap is irrelevant).
  am.currentIndex = 0;
  const forOpus = am.getActiveAccount(null, 'claude-opus-4-8');
  assert.equal(forOpus.name, 'a');

  // No model context → behaves as before (account a is available).
  am.currentIndex = 0;
  assert.equal(am.getActiveAccount().name, 'a');
});

test('all accounts Fable-exhausted → no account for a Fable request', () => {
  const am = new AccountManager([oauth('a'), oauth('b')], 0.98);
  const reset = String(Math.floor((Date.now() + 3600_000) / 1000));
  for (const i of [0, 1]) am.updateQuota(i, {
    'anthropic-ratelimit-unified-7d_oi-utilization': '1.0',
    'anthropic-ratelimit-unified-7d_oi-reset': reset,
  });
  // Probe is throttled off by default here, so a Fable request finds nothing…
  assert.equal(am.getActiveAccount(null, 'claude-fable-5'), null);
  // …while an Opus request is unaffected.
  assert.ok(am.getActiveAccount(null, 'claude-opus-4-8'));
});

// ── Prober ────────────────────────────────────────────────────

test('prober probes oauth accounts and applies the usage data', async () => {
  const am = new AccountManager([oauth('a')], 0.98);
  let calls = 0;
  const probeFn = async () => { calls++; return { fiveHour: { utilization: 0.1, resetAt: 1000 }, sevenDay: { utilization: 0.2, resetAt: 2000 } }; };
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn, log: () => {} });
  await prober.probeAll();
  assert.equal(calls, 1);
  assert.equal(am.accounts[0].quota.unified5h, 0.1);
  assert.equal(am.accounts[0].quota.unified7d, 0.2);
});

test('prober learns missing quota tier metadata with the first quota refresh', async () => {
  const am = new AccountManager([oauth('a')], 0.98);
  const prober = new Prober(am, {
    jitterMs: () => 0,
    intervalMs: 0,
    probeFn: async () => ({ sevenDay: { utilization: 0.2, resetAt: 2000 } }),
    profileFn: async () => ({
      organizationType: 'claude_team', rateLimitTier: 'default_raven',
      seatTier: 'team_standard', hasClaudeMax: true, hasClaudePro: false,
    }),
    log: () => {},
  });

  await prober.probeAll();

  assert.equal(am.accounts[0].organizationType, 'claude_team');
  assert.equal(am.accounts[0].rateLimitTier, 'default_raven');
  assert.equal(am.accounts[0].seatTier, 'team_standard');
  assert.equal(am.getQuotaSummary().accounts[0].tier.weight, 1);
});

test('a probe reads the profile once for an account with a tier but no email, and the email survives a restart', async () => {
  const am = new AccountManager([oauth('work', { rateLimitTier: 'default_claude_max_20x' })], 0.98);
  let profileReads = 0;
  const prober = new Prober(am, {
    jitterMs: () => 0,
    intervalMs: 0,
    probeFn: async () => ({ sevenDay: { utilization: 0.2, resetAt: 2000 } }),
    profileFn: async () => { profileReads++; return { email: 'me@example.com', rateLimitTier: 'default_claude_max_20x' }; },
    log: () => {},
  });

  await prober.probeAll();
  await prober.probeAll();

  assert.equal(am.accounts[0].email, 'me@example.com');
  assert.equal(profileReads, 1, 'with the email known there is nothing left to read');

  const restarted = new AccountManager([oauth('work', { rateLimitTier: 'default_claude_max_20x' })], 0.98);
  restarted.restoreQuotaState(am.exportQuotaState());
  assert.equal(restarted.accounts[0].email, 'me@example.com');
  // The config's email is the latest sign-in's, so it beats the state file's.
  const relogged = new AccountManager([oauth('work', { email: 'new@example.com' })], 0.98);
  relogged.restoreQuotaState(am.exportQuotaState());
  assert.equal(relogged.accounts[0].email, 'new@example.com');
});

// A third-party backend account is typed `oauth` with a static token (the
// documented DeepSeek/GLM pattern), so a type check alone sends THAT provider's
// key to api.anthropic.com every cycle — which answers 429, leaving a permanent
// probe error on an account that is serving traffic normally.
test('prober never sends a third-party key to the Anthropic usage endpoint', async () => {
  const am = new AccountManager([
    oauth('claude'),
    { ...oauth('deepseek'), upstream: 'https://api.deepseek.com/anthropic' },
  ], 0.98);
  const probed = [];
  const probeFn = async (token) => { probed.push(token); return { fiveHour: { utilization: 0.1, resetAt: 1 } }; };
  // The DeepSeek backend publishes its own quota, so it IS a probe target now —
  // of the backend read, which must go to its own host and never to Anthropic.
  // Stubbed: the real read would leave the test suite for the network.
  const backendRead = [];
  const backendFn = async (account) => { backendRead.push(account.name); return { error: 'stub' }; };
  await new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn, backendFn, log: () => {} }).probeAll();

  assert.deepEqual(probed, ['t-claude']);
  assert.deepEqual(backendRead, ['deepseek']);
  // …and the backend's own quota is left untouched rather than recorded as an error.
  assert.equal(am.accounts[1].quota.unified5h, null);
});

test('a third-party backend reads not-applicable, not a pending probe', () => {
  // A backend whose provider publishes nothing (see backend-quota.js). One that
  // DOES publish is probeable and reads `never` until its first cycle — covered
  // in backend-quota.test.js.
  const am = new AccountManager([
    oauth('claude'),
    { ...oauth('other'), upstream: 'https://api.example.invalid/anthropic' },
  ], 0.98);
  const rows = new Prober(am, { jitterMs: () => 0, intervalMs: 300_000, log: () => {} }).getStatus().accounts;
  assert.equal(rows[0].status, 'never');            // probed, just not yet
  assert.equal(rows[1].status, 'not-applicable');   // nothing to probe, ever
});

// #512: the status a server reports before its Prober exists is built from
// probeApplicable, so it has to give the Prober's own answer for every kind of
// account — a backend with a quota provider included, which the old copy of the
// rule in index.js called not-applicable.
test('probeApplicable agrees with the Prober for every kind of account', () => {
  const am = new AccountManager([
    oauth('claude'),
    { ...oauth('codex'), provider: 'codex', accountId: 'acct-1' },
    { name: 'deepseek', type: 'apikey', apiKey: 'sk', upstream: 'https://api.deepseek.com/anthropic' },
    { name: 'silent', type: 'apikey', apiKey: 'sk', upstream: 'https://api.example.invalid/anthropic' },
    { name: 'key', type: 'apikey', apiKey: 'sk' },
  ], 0.98);
  const rows = new Prober(am, { jitterMs: () => 0, intervalMs: 300_000, log: () => {} }).getStatus().accounts;
  assert.deepEqual(rows.map(r => r.status), ['never', 'never', 'never', 'not-applicable', 'not-applicable']);
  assert.deepEqual(am.accounts.map(a => probeApplicable(a)), [true, true, true, false, false]);
});

test('prober skips API-key accounts', async () => {
  const am = new AccountManager([{ name: 'k', type: 'apikey', apiKey: 'sk' }], 0.98);
  let calls = 0;
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn: async () => { calls++; return {}; }, log: () => {} });
  await prober.probeAll();
  assert.equal(calls, 0);
});

test('prober sends Codex accounts only to the Codex usage endpoint', async () => {
  const am = new AccountManager([oauth('codex', { provider: 'codex', accountId: 'acct-codex' })], 0.98);
  let anthropicCalls = 0;
  let codexCalls = 0;
  const prober = new Prober(am, {
    jitterMs: () => 0,
    intervalMs: 0,
    probeFn: async () => { anthropicCalls++; return { error: 'HTTP 401', status: 401 }; },
    codexProbeFn: async account => { codexCalls++; assert.equal(account.accountId, 'acct-codex'); return { sevenDay: { utilization: 0.2, resetAt: 123 } }; },
    log: () => {},
  });
  await prober.probeAll();
  assert.equal(anthropicCalls, 0);
  assert.equal(codexCalls, 1);
  assert.equal(prober.getStatus().accounts[0].status, 'ok');
  assert.equal(am.accounts[0].quota.unified7d, 0.2);
});

test('prober retries once on a 401', async () => {
  const am = new AccountManager([oauth('a')], 0.98); // no refreshToken → ensureTokenFresh is a no-op
  let calls = 0;
  const probeFn = async () => {
    calls++;
    if (calls === 1) return { error: 'HTTP 401', status: 401 };
    return { sevenDay: { utilization: 0.3, resetAt: 5000 } };
  };
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn, log: () => {} });
  await prober.probeAll();
  assert.equal(calls, 2);
  assert.equal(am.accounts[0].quota.unified7d, 0.3);
});
test('prober status records account probe results', async () => {
  const am = new AccountManager([oauth('a'), { name: 'k', type: 'apikey', apiKey: 'sk' }], 0.98);
  const prober = new Prober(am, {
    jitterMs: () => 0,
    intervalMs: 300_000,
    probeFn: async () => ({ sevenDay: { utilization: 0.3, resetAt: 5000 } }),
    log: () => {},
  });

  await prober.probeAll();
  const status = prober.getStatus();
  assert.equal(status.enabled, true);
  assert.equal(status.intervalSeconds, 300);
  assert.equal(status.accounts[0].name, 'a');
  assert.equal(status.accounts[0].status, 'ok');
  assert.equal(typeof status.accounts[0].lastProbedAt, 'string');
  assert.equal(status.accounts[1].status, 'not-applicable');
});

test('prober refreshes expired token before probing', async () => {
  const am = new AccountManager(
    [oauth('a', { refreshToken: 'refresh', expiresAt: Date.now() - 1000 })],
    0.98,
    { refreshFn: async () => ({ accessToken: 'fresh', refreshToken: 'refresh2', expiresAt: Date.now() + 3600_000 }) },
  );
  let token = null;
  const prober = new Prober(am, {
    jitterMs: () => 0,
    intervalMs: 0,
    probeFn: async credential => {
      token = credential;
      return { sevenDay: { utilization: 0.3, resetAt: 5000 } };
    },
    log: () => {},
  });

  await prober.probeAll();
  assert.equal(token, 'fresh');
});

// A probe forces a refresh and sends the token upstream. Neither belongs to an
// account the operator disabled, nor to one whose refresh token upstream has
// already rejected: re-sending it just rotates the family once more.
test('prober skips disabled accounts', async () => {
  const am = new AccountManager([oauth('a'), oauth('b')], 0.98);
  am.setDisabled(0, true);
  const probed = [];
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn: async cred => { probed.push(cred); return {}; }, log: () => {} });
  await prober.probeAll();
  assert.deepEqual(probed, ['t-b']);
});

// The operator can opt disabled accounts back in, and the prober reads the
// switch off the shared config per cycle, so a toggle needs no reschedule.
test('prober reads disabled accounts while probeDisabledAccounts is on', async () => {
  const am = new AccountManager([oauth('a'), oauth('b')], 0.98);
  am.setDisabled(0, true);
  const config = { probeDisabledAccounts: true };
  const probed = [];
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, config, probeFn: async cred => { probed.push(cred); return {}; }, log: () => {} });
  await prober.probeAll();
  assert.deepEqual(probed.sort(), ['t-a', 't-b']);

  config.probeDisabledAccounts = false;
  probed.length = 0;
  await prober.probeAll();
  assert.deepEqual(probed, ['t-b']);
});

test('probeDisabledAccounts does not lift the skip for a rejected refresh token', async () => {
  const am = new AccountManager(
    [oauth('a', { refreshToken: 'rt-dead', expiresAt: Date.now() - 1000 })],
    0.98,
    { refreshFn: async () => { const e = new Error('invalid_grant'); e.status = 400; throw e; } },
  );
  am.setDisabled(0, true);
  let probes = 0;
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, config: { probeDisabledAccounts: true }, probeFn: async () => { probes++; return {}; }, log: () => {} });
  await prober.probeAll();                 // the refresh is tried once and rejected
  const probesAfterRejection = probes;
  await prober.probeAll();
  assert.equal(probes, probesAfterRejection);
});

test('prober skips an account holding a rejected refresh token, until a new one arrives', async () => {
  let refreshes = 0;
  const am = new AccountManager(
    [oauth('a', { refreshToken: 'rt-dead', expiresAt: Date.now() - 1000 })],
    0.98,
    { refreshFn: async () => { refreshes++; const e = new Error('invalid_grant'); e.status = 400; throw e; } },
  );
  let probes = 0;
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn: async () => { probes++; return {}; }, log: () => {} });

  await prober.probeAll();                 // first cycle: the refresh is tried once and rejected
  assert.equal(refreshes, 1);
  assert.equal(am.accounts[0]._deadRefreshToken, 'rt-dead');
  const probesAfterRejection = probes;

  await prober.probeAll();
  await prober.probeAll();
  assert.equal(probes, probesAfterRejection, 'no token is sent for an account that needs a re-login');
  assert.equal(refreshes, 1);

  // A re-login lifts the skip: the manager's guard is keyed on the token value.
  am.updateAccountTokens(0, { accessToken: 'at-new', refreshToken: 'rt-new', expiresAt: Date.now() + 3600_000 });
  await prober.probeAll();
  assert.equal(probes, probesAfterRejection + 1);
});

// ── probeOne: a dashboard card's refresh ─────────────────────

test('probeOne refreshes only the account it is given', async () => {
  const am = new AccountManager([oauth('a'), oauth('b')], 0.98);
  const probed = [];
  const probeFn = async cred => { probed.push(cred); return { fiveHour: { utilization: 0.3, resetAt: 1000 } }; };
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn, log: () => {} });
  const result = await prober.probeOne(am.accounts[1]);
  assert.deepEqual(probed, ['t-b']);
  assert.equal(result.probed, true);
  assert.equal(result.status.status, 'ok');
  assert.equal(am.accounts[1].quota.unified5h, 0.3);
  assert.equal(am.accounts[0].quota.unified5h ?? null, null);
});

test('probeOne reports an upstream failure as the probe recorded it', async () => {
  const am = new AccountManager([oauth('a')], 0.98);
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn: async () => ({ error: 'usage endpoint said no' }), log: () => {} });
  const result = await prober.probeOne(am.accounts[0]);
  assert.equal(result.probed, true);
  assert.equal(result.status.status, 'error');
  assert.equal(result.status.error, 'usage endpoint said no');
});

test('probeOne refuses what a fleet cycle would skip, and says why', async () => {
  const am = new AccountManager([
    { name: 'key', type: 'api_key', apiKey: 'sk-x' },
    oauth('off'),
  ], 0.98);
  am.setDisabled(1, true);
  let probes = 0;
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn: async () => { probes++; return {}; }, log: () => {} });
  const apiKey = await prober.probeOne(am.accounts[0]);
  assert.equal(apiKey.probed, false);
  assert.match(apiKey.reason, /no quota/);
  const disabled = await prober.probeOne(am.accounts[1]);
  assert.equal(disabled.probed, false);
  assert.match(disabled.reason, /disabled/);
  assert.equal(probes, 0);
});

test('probeOne joins a probe of the same account already in flight', async () => {
  const am = new AccountManager([oauth('a')], 0.98);
  let probes = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const probeFn = async () => { probes++; await gate; return { fiveHour: { utilization: 0.4, resetAt: 1000 } }; };
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn, log: () => {} });
  const cycle = prober.probeAll();
  const single = prober.probeOne(am.accounts[0]);
  release();
  const [, result] = await Promise.all([cycle, single]);
  assert.equal(probes, 1, 'one read of the endpoint for both callers');
  assert.equal(result.status.status, 'ok');
  // Once it settles, the next refresh is a fresh read rather than the old answer.
  await prober.probeOne(am.accounts[0]);
  assert.equal(probes, 2);
});

test('probeOne returns its own result when a namesake is probed at the same moment', async () => {
  // One email, two logins: the status map is keyed by name, so a result read
  // back from it would be whichever namesake finished last.
  const am = new AccountManager([
    oauth('me'),
    oauth('me', { provider: 'codex', accountId: 'acct' }),
  ], 0.98);
  let releaseClaude;
  const claudeGate = new Promise(resolve => { releaseClaude = resolve; });
  const prober = new Prober(am, {
    jitterMs: () => 0,
    intervalMs: 0, log: () => {},
    probeFn: async () => { await claudeGate; return { error: 'usage endpoint said no' }; },
    codexProbeFn: async () => ({ fiveHour: { utilization: 0.2, resetAt: 1000 } }),
  });
  const claude = prober.probeOne(am.accounts[0]);
  // The Codex probe records its row synchronously, so starting it in the same
  // tick the Claude read is released puts it in the shared row first.
  releaseClaude();
  const codex = prober.probeOne(am.accounts[1]);
  const [claudeResult, codexResult] = await Promise.all([claude, codex]);
  assert.equal(codexResult.status.status, 'ok');
  assert.equal(claudeResult.status.status, 'error');
  assert.equal(claudeResult.status.error, 'usage endpoint said no');
});

// ── Fleet cycle concurrency (#73) ─────────────────────────────

// A usage read that stays open until the test releases it, counting how many
// are open at once. `settle` lets every queued callback run, so a cycle that
// could start another read has started it before the count is checked.
function heldReads() {
  const held = { open: 0, peak: 0, read: /** @type {string[]} */ ([]), pending: /** @type {Array<() => void>} */ ([]) };
  // A read stays open until released or until its signal aborts it, as the
  // real request does when the probe gives up on it.
  held.probeFn = async (/** @type {string} */ credential, _routing, /** @type {{ signal?: AbortSignal }} */ { signal } = {}) => {
    held.read.push(credential);
    held.open++;
    held.peak = Math.max(held.peak, held.open);
    const aborted = await new Promise(resolve => {
      held.pending.push(() => { held.open--; resolve(false); });
      signal?.addEventListener('abort', () => { held.open--; resolve(true); }, { once: true });
    });
    return aborted ? { error: 'aborted' } : { fiveHour: { utilization: 0.1, resetAt: 1000 } };
  };
  return held;
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('a fleet cycle keeps at most three usage reads open, and reads every account once', async () => {
  const names = Array.from({ length: 20 }, (_, i) => 'acct-' + i);
  const am = new AccountManager(names.map(name => oauth(name)), 0.98);
  const held = heldReads();
  let jitters = 0;
  const prober = new Prober(am, { jitterMs: () => { jitters++; return 0; }, intervalMs: 0, probeFn: held.probeFn, log: () => {} });
  const cycle = prober.probeAll();
  await settle();
  assert.equal(held.open, 3, 'three reads start together');
  for (let released = 0; released < names.length; released++) {
    await settle();
    assert.ok(held.open <= 3, `${held.open} reads open at once`);
    assert.ok(held.pending.length > 0, 'a read is waiting to be released');
    held.pending.shift()();
  }
  await cycle;
  assert.equal(held.peak, 3);
  assert.deepEqual([...held.read].sort(), names.map(n => 't-' + n).sort(), 'each account read exactly once');
  assert.equal(jitters, names.length, 'one wait before each read');
  assert.ok(am.accounts.every(a => a.quota.unified5h === 0.1));
});

test('a read the probe gives up on is cancelled before the cycle moves on', async (t) => {
  // Without the cancel, a timed-out read freed its place in the cycle while
  // its request stayed open, so six hung reads became six open at once.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const names = ['a', 'b', 'c', 'd', 'e', 'f'];
  const am = new AccountManager(names.map(name => oauth(name)), 0.98);
  const held = heldReads();
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, timeoutMs: 10_000, probeFn: held.probeFn, log: () => {} });
  const cycle = prober.probeAll();
  await settle();
  assert.equal(held.open, 3);
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(held.read.length, 6, 'the cycle moved on to the next three');
  assert.equal(held.open, 3, 'the three it gave up on are closed');
  t.mock.timers.tick(10_000);
  await cycle;
  assert.equal(held.peak, 3);
  assert.equal(held.open, 0);
  assert.ok(names.every(name => prober.accountStatus.get(name)?.status === 'timeout'));
});

test('fetchUsage hands the caller\'s signal to the request, so the probe can cancel it', async () => {
  const abort = new AbortController();
  let seen;
  await fetchUsage('t-a', null, { signal: abort.signal, fetchImpl: async (_url, opts) => { seen = opts.signal; return { ok: true, json: async () => ({}) }; } });
  assert.equal(seen, abort.signal);
});

test('an account disabled while it waits in a fleet cycle is not read', async () => {
  const names = ['a', 'b', 'c', 'd', 'e'];
  const am = new AccountManager(names.map(name => oauth(name)), 0.98);
  const held = heldReads();
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn: held.probeFn, log: () => {} });
  const cycle = prober.probeAll();
  await settle();
  am.accounts[3].disabled = true;
  held.pending.splice(0).forEach(release => release());
  await settle();
  held.pending.splice(0).forEach(release => release());
  await cycle;
  assert.deepEqual(held.read, ['t-a', 't-b', 't-c', 't-e']);
});

test('an account rate limited while it waits in a fleet cycle is not read again', async () => {
  const names = ['a', 'b', 'c', 'd', 'e'];
  const am = new AccountManager(names.map(name => oauth(name)), 0.98);
  const held = heldReads();
  const probeFn = async (/** @type {string} */ credential, /** @type {any} */ routing, /** @type {any} */ opts) => {
    if (credential === 't-e') { held.read.push(credential); return { error: 'HTTP 429', status: 429 }; }
    return held.probeFn(credential, routing, opts);
  };
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn, log: () => {} });
  const cycle = prober.probeAll();
  await settle();
  // 'e' is still queued; a card's refresh reads it now and gets a 429.
  await prober.probeOne(am.accounts[4]);
  held.pending.splice(0).forEach(release => release());
  await settle();
  held.pending.splice(0).forEach(release => release());
  await cycle;
  assert.deepEqual(held.read, ['t-a', 't-b', 't-c', 't-e', 't-d'], "the cycle left 'e' to its backoff");
});

test('probeDisabledAccounts still reads an account disabled while it waits in a fleet cycle', async () => {
  const names = ['a', 'b', 'c', 'd'];
  const am = new AccountManager(names.map(name => oauth(name)), 0.98);
  const held = heldReads();
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, config: { probeDisabledAccounts: true }, probeFn: held.probeFn, log: () => {} });
  const cycle = prober.probeAll();
  await settle();
  am.accounts[3].disabled = true;
  held.pending.splice(0).forEach(release => release());
  await settle();
  held.pending.splice(0).forEach(release => release());
  await cycle;
  assert.deepEqual(held.read, ['t-a', 't-b', 't-c', 't-d']);
});

test('a fleet cycle still in flight skips the next one', async () => {
  const am = new AccountManager([oauth('a'), oauth('b')], 0.98);
  const held = heldReads();
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn: held.probeFn, log: () => {} });
  const first = prober.probeAll();
  await settle();
  await prober.probeAll();
  assert.equal(held.read.length, 2, 'the second cycle started no reads');
  held.pending.splice(0).forEach(release => release());
  await first;
  assert.equal(prober.getStatus().running, false);
});

test('a refresh of an account still queued in a fleet cycle is joined when the cycle reaches it', async () => {
  const names = ['a', 'b', 'c', 'd', 'e'];
  const am = new AccountManager(names.map(name => oauth(name)), 0.98);
  const held = heldReads();
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn: held.probeFn, log: () => {} });
  const cycle = prober.probeAll();
  await settle();
  // 'e' is fifth in line, so the card's refresh starts its read now.
  const single = prober.probeOne(am.accounts[4]);
  await settle();
  assert.equal(held.read.length, 4);
  // Release the cycle's first three; it moves on to 'd', then joins 'e'.
  for (let i = 0; i < 3; i++) held.pending.shift()();
  await settle();
  held.pending.splice(0).forEach(release => release());
  await Promise.all([cycle, single]);
  assert.deepEqual([...held.read].sort(), names.map(n => 't-' + n), 'no account read twice');
});

// A 403 page in front of the token endpoint is not its refusal: the token is
// kept and its renewal held for a short while, from the probe too, including
// the forced renewal after the usage read's 401. The hold is that token's: a
// new one (a sign-in, an import) is renewed by the next probe.
test('the probe leaves a kept token alone inside its hold, and renews a new one at once', async () => {
  const sent = [];
  const am = new AccountManager(
    [oauth('a', { refreshToken: 'rt-kept', expiresAt: Date.now() - 1000 })],
    0.98,
    {
      refreshFn: async (rt) => {
        sent.push(rt);
        if (rt === 'rt-kept') throw Object.assign(new Error('Token refresh failed (403): <html>Access denied</html>'), { status: 403, grantRefused: false });
        return { accessToken: 'at-renewed', refreshToken: 'rt-renewed', expiresAt: Date.now() + 3600_000 };
      },
    },
  );
  const read = [];
  const prober = new Prober(am, { intervalMs: 0, probeFn: async (credential) => { read.push(credential); return { status: 401 }; }, log: () => {} });
  await prober.probeAll();
  await prober.probeAll();
  assert.deepEqual(sent, ['rt-kept'], 'one renewal, not one per probe and per 401');
  am.updateAccountTokens(0, { accessToken: 'at-new', refreshToken: 'rt-new', expiresAt: Date.now() - 1000 });
  await prober.probeAll();
  assert.deepEqual(sent, ['rt-kept', 'rt-new']);
  assert.equal(read.at(-1), 'at-renewed');
});

// setInterval coerces a delay above 2^31-1 ms to 1 ms, which would turn an
// interval meant as "practically never" into a tight probing loop.
test('prober clamps its interval so the timer cannot overflow', () => {
  const am = new AccountManager([oauth('a')], 0.98);
  const prober = new Prober(am, { jitterMs: () => 0, intervalMs: 0, probeFn: async () => ({}), log: () => {} });
  try {
    prober.reschedule(365 * 24 * 3600 * 1000);
    assert.equal(prober.intervalMs, MAX_PROBE_INTERVAL_MS);
    assert.ok(prober.intervalMs <= 2 ** 31 - 1);
    assert.equal(prober.getStatus().intervalSeconds, MAX_PROBE_INTERVAL_MS / 1000);
    assert.ok(prober.nextRunAt - Date.now() <= MAX_PROBE_INTERVAL_MS);
  } finally {
    prober.stop();
  }
  const huge = new Prober(am, { jitterMs: () => 0, intervalMs: Number.MAX_SAFE_INTEGER, probeFn: async () => ({}), log: () => {} });
  assert.equal(huge.intervalMs, MAX_PROBE_INTERVAL_MS, 'the constructor clamps too');
  assert.equal(new Prober(am, { jitterMs: () => 0, intervalMs: NaN, log: () => {} }).intervalMs, 0, 'a non-number is off');
});

// What one usage-probe payload stores. Session and weekly facts follow the
// header path (docs/quota.md#accounts-without-a-5-hour-window); a family is
// cleared only when an enumeration leaves it out
// (docs/quota.md#revalidating-a-spent-family-bucket); every fresh weekly
// reading, scoped ones included, feeds the burn-rate learner
// (docs/routing.md#adaptive-distribution). Payloads go through
// normalizeUsagePayload, as every caller's do, so a Fable reading arrives both
// as its own field and in the scoped map.
test('applyUsageData: payload in, stored fields out', (t) => {
  const r5h = qt.NOW + 2 * qt.HOUR;
  const r7d = qt.NOW + 3 * qt.DAY;
  const at = (/** @type {number} */ ms) => new Date(ms).toISOString();
  const scoped = (/** @type {string} */ name, /** @type {number|null} */ percent, /** @type {number|null} */ reset) =>
    ({ kind: 'weekly_scoped', group: 'weekly', percent, resets_at: reset && at(reset), scope: { model: { display_name: name } } });
  const spentFable = { unified7dFable: 0.99, unified7dFableReset: r7d, unified7dFableSeenAt: qt.NOW - 60_000 };
  qt.quotaTable(t, {
    config: qt.oauth,
    read: (am, payload) => am.applyUsageData(0, normalizeUsagePayload(payload, qt.NOW)),
    rows: [
      { row: 'both windows', input: { five_hour: { utilization: 20, resets_at: at(r5h) }, seven_day: { utilization: 40, resets_at: at(r7d) } },
        want: { unified5h: 0.2, unified5hReset: r5h, unified7d: 0.4, unified7dReset: r7d, weeklyWindowStated: true, sessionWindowStated: true } },
      { row: 'a weekly reading with no reset keeps the stored reset', quota: { unified7dReset: r7d }, input: { seven_day: { utilization: 40, resets_at: null } },
        want: { unified7d: 0.4, unified7dReset: r7d } },
      { row: 'a 5-hour reading alone is a Team seat', input: { five_hour: { utilization: 20, resets_at: at(r5h) } },
        want: { weeklyWindowStated: false } },
      { row: 'a 5-hour reset with no utilization says nothing', quota: { weeklyWindowStated: true }, input: { five_hour: { utilization: null, resets_at: at(r5h) } },
        want: { weeklyWindowStated: true } },
      { row: 'a listed family with no reading keeps its spent reading', quota: spentFable,
        input: { limits: [scoped('Fable', null, null)] },
        want: spentFable },
      { row: 'every fresh weekly reading reaches the learner',
        input: { seven_day: { utilization: 40, resets_at: at(r7d) }, limits: [scoped('Fable', 50, r7d), scoped('Mythos', 30, r7d)] },
        want: { learned: [['scoped:fable', 0.5], ['scoped:mythos', 0.3], ['unified7d', 0.4], ['unified7dFable', 0.5]] } },
      { row: 'a gating session reading that is still reported is no session reset',
        quota: { unified5h: 0.99, unified5hReset: r5h, sessionWindowStated: true }, input: { five_hour: { utilization: 99, resets_at: at(r5h) } },
        want: { unified5h: 0.99, sessionReset: false } },
    ],
  });
});
