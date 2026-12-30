import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchCodexUsage, normalizeCodexUsagePayload } from '../src/codex-usage.js';

const payload = {
  plan_type: 'pro',
  rate_limit: {
    primary_window: { used_percent: 25, limit_window_seconds: 18000, reset_at: 1700000000 },
    secondary_window: { used_percent: 40, limit_window_seconds: 604800, reset_at: 1700604800 },
  },
  additional_rate_limits: {
    code_review: { primary_window: { used_percent: 10, limit_window_seconds: 604800, reset_at: 1700604800 } },
  },
};

test('normalizes Codex wham usage windows and model buckets', () => {
  const usage = normalizeCodexUsagePayload(payload);
  assert.deepEqual(usage.fiveHour, { utilization: 0.25, resetAt: 1700000000000, windowMs: 18_000_000 });
  assert.deepEqual(usage.sevenDay, { utilization: 0.4, resetAt: 1700604800000, windowMs: 604_800_000 });
  assert.deepEqual(usage.modelBuckets, [{ slug: 'code_review', name: 'code_review', utilization: 0.1, resetAt: 1700604800000 }]);
  assert.equal(usage.planType, 'pro');
});

// Plans differ in which windows they carry, so a window is filed by its own
// length, with the same tolerance the header path uses — never by "anything
// long is weekly". A monthly window is not a weekly one, and must not land in
// the weekly bucket the selection gates on.
test('a window that is neither five hours nor seven days is dropped, not misfiled', () => {
  const monthly = normalizeCodexUsagePayload({
    rate_limit: { primary_window: { used_percent: 40, limit_window_seconds: 2592000, reset_at: 1702000000 }, secondary_window: null },
  });
  assert.equal(monthly.sevenDay, null, 'a 30-day window is not weekly');
  assert.equal(monthly.fiveHour, null);

  const hourly = normalizeCodexUsagePayload({
    rate_limit: { primary_window: { used_percent: 40, limit_window_seconds: 3600, reset_at: 1700000000 } },
  });
  assert.equal(hourly.fiveHour, null, 'a one-hour window is not the five-hour one');

  // A monthly window listed first must not shadow the weekly one behind it.
  const both = normalizeCodexUsagePayload({
    rate_limit: {
      primary_window: { used_percent: 90, limit_window_seconds: 2592000, reset_at: 1702000000 },
      secondary_window: { used_percent: 40, limit_window_seconds: 604800, reset_at: 1700604800 },
    },
  });
  assert.deepEqual(both.sevenDay, { utilization: 0.4, resetAt: 1700604800000, windowMs: 604_800_000 });
});

test('a weekly-only plan reads as weekly with no five-hour window', () => {
  const usage = normalizeCodexUsagePayload({
    rate_limit: { primary_window: { used_percent: 40, limit_window_seconds: 604800, reset_at: 1700604800 }, secondary_window: null },
  });
  assert.equal(usage.fiveHour, null);
  assert.deepEqual(usage.sevenDay, { utilization: 0.4, resetAt: 1700604800000, windowMs: 604_800_000 });
});

// The shape a live subscription actually sends: a LIST whose entries name
// themselves. `Object.entries` over it yields array indices, so before this was
// handled every bucket was filed as "0" and "1" — names that identify nothing,
// collide across accounts, and sit beside the header path's name for the same
// bucket instead of replacing it. `metered_feature` is the header's own slug
// with a `codex_` prefix, so stripping it makes the two paths agree on one key.
test('a list of extra limits is named from its entries, not their indices', () => {
  const usage = normalizeCodexUsagePayload({
    plan_type: 'pro',
    rate_limit: { primary_window: { used_percent: 7, limit_window_seconds: 604800, reset_at: 1700604800 } },
    additional_rate_limits: [
      {
        limit_name: 'GPT-5.3-Codex-Spark',
        metered_feature: 'codex_bengalfox',
        rate_limit: {
          primary_window: { used_percent: 0, limit_window_seconds: 18000, reset_at: 1700018000 },
          secondary_window: { used_percent: 3, limit_window_seconds: 604800, reset_at: 1700604800 },
        },
      },
      {
        limit_name: 'gpt-reserve',
        metered_feature: 'base_model_inference',
        rate_limit: { primary_window: { used_percent: 1, limit_window_seconds: 604800, reset_at: 1700604800 } },
      },
    ],
  });
  assert.deepEqual(usage.modelBuckets, [
    { slug: 'bengalfox', name: 'GPT-5.3-Codex-Spark', utilization: 0.03, resetAt: 1700604800000 },
    { slug: 'base_model_inference', name: 'gpt-reserve', utilization: 0.01, resetAt: 1700604800000 },
  ]);
});

// An entry that names itself no way at all is dropped rather than filed under a
// number, which would be indistinguishable from the bug this replaced.
test('an unnamed extra limit is dropped rather than filed under its index', () => {
  const usage = normalizeCodexUsagePayload({
    additional_rate_limits: [
      { rate_limit: { primary_window: { used_percent: 5, limit_window_seconds: 604800, reset_at: 1700604800 } } },
    ],
  });
  assert.deepEqual(usage.modelBuckets, []);
});

// On a live subscription the shared `rate_limit` states a 7-day window and a
// null secondary, so it yields no 5-hour reading at all. The only one the
// payload states sits in an extra limit. Without this fallback the probe could
// never learn a session window, and every rule keyed on it — preemptive
// rotation, expiry clearing, the session-reset switch — stayed unreachable on
// an account the probe was the only reader of.
test("a shared reading with no five-hour window falls back to an extra limit's", () => {
  const usage = normalizeCodexUsagePayload({
    rate_limit: {
      primary_window: { used_percent: 7, limit_window_seconds: 604800, reset_at: 1700604800 },
      secondary_window: null,
    },
    additional_rate_limits: [
      {
        limit_name: 'GPT-5.3-Codex-Spark',
        metered_feature: 'codex_bengalfox',
        rate_limit: {
          primary_window: { used_percent: 40, limit_window_seconds: 18000, reset_at: 1700018000 },
          secondary_window: { used_percent: 3, limit_window_seconds: 604800, reset_at: 1700604800 },
        },
      },
    ],
  });
  assert.deepEqual(usage.fiveHour, { utilization: 0.4, resetAt: 1700018000000, windowMs: 18_000_000 });
  assert.deepEqual(usage.sevenDay, { utilization: 0.07, resetAt: 1700604800000, windowMs: 604_800_000 });
});

// The shared window is the account-wide authority. An extra limit meters the
// models it names, so letting a spent one replace the shared reading would bar
// models it never metered — the one-way ratchet the weekly buckets avoid.
test('an extra limit never replaces a shared five-hour reading', () => {
  const usage = normalizeCodexUsagePayload({
    rate_limit: {
      primary_window: { used_percent: 10, limit_window_seconds: 18000, reset_at: 1700018000 },
      secondary_window: { used_percent: 7, limit_window_seconds: 604800, reset_at: 1700604800 },
    },
    additional_rate_limits: [
      {
        limit_name: 'GPT-5.3-Codex-Spark',
        metered_feature: 'codex_bengalfox',
        rate_limit: { primary_window: { used_percent: 99, limit_window_seconds: 18000, reset_at: 1700099000 } },
      },
    ],
  });
  assert.deepEqual(usage.fiveHour, { utilization: 0.1, resetAt: 1700018000000, windowMs: 18_000_000 });
});

// The weekly guard builds the model bucket; it must not also decide whether the
// 5-hour reading survives, or an extra limit that states only a session window
// is thrown away along with it.
test('an extra limit stating only a five-hour window still contributes it', () => {
  const usage = normalizeCodexUsagePayload({
    rate_limit: { primary_window: { used_percent: 7, limit_window_seconds: 604800, reset_at: 1700604800 } },
    additional_rate_limits: [
      {
        limit_name: 'GPT-5.3-Codex-Spark',
        metered_feature: 'codex_bengalfox',
        rate_limit: { primary_window: { used_percent: 55, limit_window_seconds: 18000, reset_at: 1700018000 } },
      },
    ],
  });
  assert.deepEqual(usage.fiveHour, { utilization: 0.55, resetAt: 1700018000000, windowMs: 18_000_000 });
  assert.deepEqual(usage.modelBuckets, []);
});

test('fetchCodexUsage sends the account-scoped read-only request', async () => {
  let request;
  const usage = await fetchCodexUsage({ credential: 'secret', accountId: 'acct-1' }, {
    url: 'https://example.test/wham/usage',
    fetchImpl: async (url, options) => {
      request = { url, options };
      return { ok: true, json: async () => payload };
    },
  });
  assert.equal(request.url, 'https://example.test/wham/usage');
  assert.equal(request.options.headers.Authorization, 'Bearer secret');
  assert.equal(request.options.headers['ChatGPT-Account-Id'], 'acct-1');
  assert.equal(usage.sevenDay.utilization, 0.4);
});

test('fetchCodexUsage preserves HTTP status for refresh-on-401', async () => {
  const result = await fetchCodexUsage({ credential: 'secret', accountId: 'acct-1' }, {
    fetchImpl: async () => ({ ok: false, status: 401 }),
  });
  assert.deepEqual(result, { error: 'HTTP 401', status: 401 });
});

// The free rate-limit reset credits ride on this very payload, so reporting
// what an account holds costs no request of its own. Two counts, kept apart:
// `available` is the holdings, `applicable` is upstream's view of how many
// would reset a window right now.
test('reset-credit counts are read from the usage payload', () => {
  const usage = normalizeCodexUsagePayload({
    ...payload,
    rate_limit_reset_credits: { available_count: 1, applicable_available_count: 0 },
  });
  assert.deepEqual(usage.resetCredits, { available: 1, applicable: 0 });
});

test('a payload that mentions no reset credits reports none rather than zero', () => {
  assert.equal(normalizeCodexUsagePayload(payload).resetCredits, null);
  assert.equal(normalizeCodexUsagePayload({ rate_limit_reset_credits: { available_count: 'lots' } }).resetCredits, null);
});

test('an unstated applicable count is null, not zero', () => {
  const usage = normalizeCodexUsagePayload({ rate_limit_reset_credits: { available_count: 2 } });
  assert.deepEqual(usage.resetCredits, { available: 2, applicable: null });
});

// The count is drawn as `RC<n>` on a width-budgeted TUI row, and it comes from a
// private endpoint: whatever arrives has to leave as a small whole number.
test('reset-credit counts are truncated and capped at two digits', () => {
  const read = (available_count, applicable_available_count) =>
    normalizeCodexUsagePayload({ rate_limit_reset_credits: { available_count, applicable_available_count } }).resetCredits;
  assert.deepEqual(read(1.9, 1.2), { available: 1, applicable: 1 });
  assert.deepEqual(read(1e9, 250), { available: 99, applicable: 99 });
  assert.deepEqual(read('3', '0'), { available: 3, applicable: 0 });
  // Not a count at all: dropped, never clamped into one.
  assert.equal(read(Infinity, 1), null);
  assert.equal(read(NaN, 1), null);
  assert.equal(read(-1, 1), null);
  assert.deepEqual(read(2, Infinity), { available: 2, applicable: null });
});
