// A held shared reading with no known reset ends one window after it was seen.
// These pin that end: where it comes from, where it is read, and what its
// passing does and does not do.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { normalizeCodexUsagePayload } from '../src/codex-usage.js';
import { NOW, DAY, STALE_MS, oauth, codex } from '../test-helpers/quota-table.js';
import { normalizeUsagePayload } from '../src/oauth.js';

const MIN = 60_000;
const STALE = { familyStaleMs: STALE_MS, statusStaleMs: STALE_MS };
const roundTrip = (/** @type {unknown} */ v) => JSON.parse(JSON.stringify(v));

test('a Codex window length survives a restart, and one outside its bucket restores as absent', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const entry = () => ({ ...codex, id: 'id-a' });
  const am1 = new AccountManager([entry()], 0.98, STALE);
  am1.updateQuota(0, {
    'x-codex-primary-used-percent': '50', 'x-codex-primary-window-minutes': '330',
    'x-codex-secondary-used-percent': '10', 'x-codex-secondary-window-minutes': '10000',
  }, null, 200);
  const restored = (/** @type {any} */ state) => {
    const am = new AccountManager([entry()], 0.98, STALE);
    am.restoreQuotaState(state);
    const q = am.accounts[0].quota;
    return { fiveHour: q.unified5hWindowMs, weekly: q.unified7dWindowMs };
  };
  const saved = roundTrip(am1.exportQuotaState());
  const damaged = roundTrip(saved);
  damaged[0].quota.unified5hWindowMs = 10080 * MIN;
  damaged[0].quota.unified7dWindowMs = 'n/a';
  assert.deepEqual(
    { saved: restored(saved), damaged: restored(damaged) },
    { saved: { fiveHour: 330 * MIN, weekly: 10000 * MIN }, damaged: { fiveHour: null, weekly: null } },
  );
});

test('the length of each window a Codex usage probe reads is recorded', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([{ ...codex, id: 'id-a' }], 0.98, STALE);
  am.applyCodexUsageData(0, normalizeCodexUsagePayload({ rate_limit: {
    primary_window: { used_percent: 50, limit_window_seconds: 280 * 60 },
    secondary_window: { used_percent: 10, limit_window_seconds: 10080 * 60, reset_at: (NOW + DAY) / 1000 },
  } }));
  const q = am.accounts[0].quota;
  assert.deepEqual({ fiveHour: q.unified5hWindowMs, weekly: q.unified7dWindowMs }, { fiveHour: 280 * MIN, weekly: 10080 * MIN });
});

const H = 3600_000;
const WINDOW = { unified5h: 5 * H, unified7d: 7 * DAY };
const SHORT = { unified5h: '5h', unified7d: '7d' };
const PAYLOAD_KEY = { unified5h: 'five_hour', unified7d: 'seven_day' };
const LONG_STALE = { familyStaleMs: 30 * DAY, statusStaleMs: 30 * DAY };
const claude = (/** @type {string} */ name, extra = {}) => ({ ...oauth, name, id: `id-${name}`, accountUuid: `p-${name}`, expiresAt: NOW + 60 * DAY, ...extra });
/** @type {Record<string, (am: AccountManager, field: 'unified5h'|'unified7d', pct: number) => void>} */
const resetless = {
  updateQuota: (am, field, pct) => am.updateQuota(0, { [`anthropic-ratelimit-unified-${SHORT[field]}-utilization`]: String(pct / 100) }, null, 200),
  applyUsageData: (am, field, pct) => am.applyUsageData(0, normalizeUsagePayload({ [PAYLOAD_KEY[field]]: { utilization: pct, resets_at: null } })),
};
const heldThenReleased = (/** @type {number} */ reading) => ({
  before: { reading, reason: 'quota' },
  atEnd: { reading: null, reason: null },
});

test('a Codex reading is held for its stated window, or the longest its bucket accepts when none was saved', t => {
  const got = {};
  for (const [field, minutes, saved] of /** @type {const} */ ([
    ['unified5h', 330, true], ['unified5h', 330, false], ['unified5h', 280, true],
    ['unified7d', 11088, false], ['unified7d', 9500, true],
  ])) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = new AccountManager([{ ...codex, id: 'id-a' }], 0.98, LONG_STALE);
    const a = am.accounts[0];
    if (saved) {
      am.updateQuota(0, { 'x-codex-primary-used-percent': '99', 'x-codex-primary-window-minutes': String(minutes) }, null, 200);
    } else {
      am.restoreQuotaState(roundTrip([{ id: 'id-a', provider: 'codex', accountId: codex.accountId, quota: { [field]: 0.99, [`${field}SeenAt`]: NOW } }]));
    }
    const at = (/** @type {number} */ ms) => { t.mock.timers.setTime(ms); const reason = am.unavailableReason(a); return { reading: a.quota[field], reason }; };
    got[`${field} ${minutes} min, ${saved ? 'stated' : 'not saved'}`] = { before: at(NOW + minutes * MIN - 1), atEnd: at(NOW + minutes * MIN) };
  }
  assert.deepEqual(got, {
    'unified5h 330 min, stated': heldThenReleased(0.99),
    'unified5h 330 min, not saved': heldThenReleased(0.99),
    'unified5h 280 min, stated': heldThenReleased(0.99),
    'unified7d 11088 min, not saved': heldThenReleased(0.99),
    'unified7d 9500 min, stated': heldThenReleased(0.99),
  });
});

// The session-reset switch acts on a fresh 5-hour allowance. A reading that ends
// at an inferred end shows none, so it moves no traffic.
test('an inferred window end raises no session reset and moves no cursor, where a reset would', t => {
  const got = {};
  for (const ending of ['reset', 'inferred']) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = new AccountManager([claude('a'), claude('b')], 0.98, LONG_STALE);
    const [a, b] = am.accounts;
    Object.assign(a.quota, { unified5h: 0.2, unified5hReset: NOW + 4 * H, unified7d: 0.1, unified7dReset: NOW + 5 * DAY });
    Object.assign(b.quota, { unified5h: 0.99, unified5hSeenAt: NOW, unified7d: 0.1, unified7dReset: NOW + DAY });
    if (ending === 'reset') b.quota.unified5hReset = NOW + 5 * H;
    am.currentIndex = 0;
    t.mock.timers.setTime(NOW + 5 * H);
    am.sweepExpiredQuotas();
    const sessionReset = Boolean(b.sessionResetPending);
    am.refreshExpiredQuotas();
    got[ending] = { reading: b.quota.unified5h, sessionReset, current: am.accounts[am.currentIndex].name };
  }
  assert.deepEqual(got, {
    reset: { reading: null, sessionReset: true, current: 'b' },
    inferred: { reading: null, sessionReset: false, current: 'a' },
  });
});

// An idle probe reads 0% with no reset when no session window is running. It
// gates nothing, so it has nothing to release and never ages out.
test('an idle 0% resetless 5-hour reading does not age out', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([claude('a')], 0.98, LONG_STALE);
  const a = am.accounts[0];
  am.applyUsageData(0, normalizeUsagePayload({ five_hour: { utilization: 0, resets_at: null }, seven_day: { utilization: 10, resets_at: new Date(NOW + 3 * DAY).toISOString() } }));
  t.mock.timers.setTime(NOW + 6 * H);
  am.refreshExpiredQuotas();
  assert.deepEqual({ reading: a.quota.unified5h, sessionReset: Boolean(a.sessionResetPending) }, { reading: 0, sessionReset: false });
});

// No reset stated the inferred end, so a rejection seen before it can still hold,
// and one seen after it is about the next window.
test('an inferred window end ends no rejection, whether seen before or after it', t => {
  const got = {};
  for (const [when, seenAt] of /** @type {const} */ ([['before', NOW + H], ['after', NOW + 5 * H + MIN]])) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = new AccountManager([claude('a')], 0.98, LONG_STALE);
    const a = am.accounts[0];
    Object.assign(a.quota, { unified5h: 0.99, unified5hSeenAt: NOW, unified7d: 0.1, unified7dReset: NOW + 3 * DAY });
    Object.assign(a.quota, { unifiedStatus: 'rejected', unifiedStatusSeenAt: seenAt, unifiedStatusWindows: ['5h'] });
    t.mock.timers.setTime(NOW + 5 * H + 2 * MIN);
    am.refreshExpiredQuotas();
    got[when] = { reading: a.quota.unified5h, status: a.quota.unifiedStatus };
  }
  assert.deepEqual(got, { before: { reading: null, status: 'rejected' }, after: { reading: null, status: 'rejected' } });
});

// A reset stated with a reading or a rejection is upstream's end for the
// window it holds. A reset arriving alone after it, later than the reading's
// inferred end, would otherwise replace it and then be set aside as a later
// window's, serving the account at the inferred end, before its stated reset.
test('a reset arriving alone does not replace a stated reset still ahead', async t => {
  const sec = (/** @type {number} */ ms) => String(ms / 1000);
  /** @type {Record<string, {field: 'unified5h'|'unified7d', steps: [number, Record<string, string>, number][], inferred: number, honored: number}>} */
  const rows = {
    'a 5-hour rejection': { field: 'unified5h', steps: [
      [NOW + H, { 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-5h-status': 'rejected', 'anthropic-ratelimit-unified-5h-utilization': '1', 'anthropic-ratelimit-unified-5h-reset': sec(NOW + 8 * H) }, 429],
      [NOW + 2 * H, { 'anthropic-ratelimit-unified-5h-reset': sec(NOW + 10 * H) }, 200],
    ], inferred: NOW + 6 * H, honored: NOW + 8 * H },
    'a reading whose reset lies past its inferred end': { field: 'unified5h', steps: [
      [NOW, { 'anthropic-ratelimit-unified-5h-utilization': '0.99', 'anthropic-ratelimit-unified-5h-reset': sec(NOW + 6.5 * H) }, 200],
      [NOW + MIN, { 'anthropic-ratelimit-unified-5h-reset': sec(NOW + 8 * H) }, 200],
    ], inferred: NOW + 5 * H, honored: NOW + 6.5 * H },
    'a weekly rejection': { field: 'unified7d', steps: [
      [NOW, { 'anthropic-ratelimit-unified-7d-utilization': '0.99' }, 200],
      [NOW + H, { 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-7d-status': 'rejected', 'anthropic-ratelimit-unified-7d-reset': sec(NOW + 7 * DAY + 6 * H) }, 429],
      [NOW + 2 * H, { 'anthropic-ratelimit-unified-7d-reset': sec(NOW + 9 * DAY) }, 200],
    ], inferred: NOW + 7 * DAY, honored: NOW + 7 * DAY + 6 * H },
  };
  for (const [name, { field, steps, inferred, honored }] of Object.entries(rows)) {
    await t.test(name, t => {
      t.mock.timers.enable({ apis: ['Date'], now: steps[0][0] });
      const am = new AccountManager([claude('a')], 0.98, LONG_STALE);
      const a = am.accounts[0];
      for (const [at, headers, status] of steps) { t.mock.timers.setTime(at); am.updateQuota(0, headers, null, status); }
      const at = (/** @type {number} */ ms) => { t.mock.timers.setTime(ms); return { held: am.unavailableReason(a) != null, end: am.windowEnd(a, field)?.at }; };
      assert.deepEqual(
        { pastInferred: at(inferred + 1000), beforeReset: at(honored - 1) },
        { pastInferred: { held: true, end: honored }, beforeReset: { held: true, end: honored } },
      );
    });
  }
});

// A stated reset short of the inferred end would release the account before
// that end, so a later window's reset stated alone still gives way to it.
test('a reset arriving alone past a stated reset short of the inferred end holds to the inferred end', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([claude('a')], 0.98, LONG_STALE);
  const a = am.accounts[0];
  am.updateQuota(0, { 'anthropic-ratelimit-unified-5h-utilization': '0.99', 'anthropic-ratelimit-unified-5h-reset': String((NOW + 4 * H) / 1000) }, null, 200);
  t.mock.timers.setTime(NOW + H);
  am.updateQuota(0, { 'anthropic-ratelimit-unified-5h-reset': String((NOW + 6 * H) / 1000) }, null, 200);
  const at = (/** @type {number} */ ms) => { t.mock.timers.setTime(ms); return am.unavailableReason(a) != null; };
  assert.deepEqual({ pastStated: at(NOW + 4 * H + 1000), atInferred: at(NOW + 5 * H) }, { pastStated: true, atInferred: false });
});

// A rejection that states no reset says nothing about the stored one, so a
// later window's reset kept alone stays set aside once a reading gates.
test('a rejection stating no reset does not adopt a reset kept alone', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([claude('a')], 0.98, LONG_STALE);
  const a = am.accounts[0];
  am.updateQuota(0, { 'anthropic-ratelimit-unified-5h-utilization': '0.5' }, null, 200);
  t.mock.timers.setTime(NOW + H);
  am.updateQuota(0, { 'anthropic-ratelimit-unified-5h-reset': String((NOW + 10 * H) / 1000) }, null, 200);
  t.mock.timers.setTime(NOW + 90 * MIN);
  am.updateQuota(0, { 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-5h-status': 'rejected' }, null, 429);
  t.mock.timers.setTime(NOW + 2 * H);
  am.updateQuota(0, { 'anthropic-ratelimit-unified-5h-utilization': '0.99' }, null, 200);
  assert.deepEqual(am.windowEnd(a, 'unified5h'), { at: NOW + 7 * H, inferred: true });
});

// With every account held, by a reset still to come or a resetless reading
// still inside its window, the fallback has nothing to offer, though a's 429
// hold has lapsed.
test('the fallback offers no account a resetless reading still holds', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([claude('a'), claude('b')], 0.98, LONG_STALE);
  const [a, b] = am.accounts;
  Object.assign(a, { status: 'throttled', rateLimitedUntil: NOW + H, throttledAt: NOW });
  Object.assign(a.quota, { unified7d: 0.99, unified7dSeenAt: NOW });
  Object.assign(b.quota, { unified7d: 0.99, unified7dReset: NOW + 8 * DAY, unified7dSeenAt: NOW });
  t.mock.timers.setTime(NOW + 6 * DAY);
  // The first pick is the exhausted-fleet probe; with it spent only the
  // fallback can answer.
  assert.deepEqual([0, 1, 2].map(() => am.getActiveAccount()?.name), ['a', undefined, undefined]);
});

// A write that restates the window ends the old one first, as the sweep would,
// whether or not a sweep ran in between.
test('a resetless write past an inferred end ends that window, but no rejection seen inside it', t => {
  const got = {};
  for (const path of Object.keys(resetless)) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = new AccountManager([claude('a')], 0.98, LONG_STALE);
    const a = am.accounts[0];
    Object.assign(a.quota, { unified5h: 0.99, unified5hSeenAt: NOW, unified7d: 0.1, unified7dReset: NOW + 3 * DAY });
    Object.assign(a.quota, { unifiedStatus: 'rejected', unifiedStatusSeenAt: NOW + H, unifiedStatusWindows: ['5h'] });
    t.mock.timers.setTime(NOW + 5 * H + MIN);
    resetless[path](am, 'unified5h', 50);
    got[path] = { reading: a.quota.unified5h, status: a.quota.unifiedStatus };
  }
  assert.deepEqual(got, { updateQuota: { reading: 0.5, status: 'rejected' }, applyUsageData: { reading: 0.5, status: 'rejected' } });
});

/** @type {Record<string, (am: AccountManager, field: 'unified5h'|'unified7d', reset: number) => void>} */
const resetOnly = {
  updateQuota: (am, field, reset) => am.updateQuota(0, { [`anthropic-ratelimit-unified-${SHORT[field]}-reset`]: String(Math.floor(reset / 1000)) }, null, 200),
  applyUsageData: (am, field, reset) => am.applyUsageData(0, normalizeUsagePayload({ [PAYLOAD_KEY[field]]: { utilization: null, resets_at: new Date(reset).toISOString() } })),
};

// A reading under every threshold and cap holds nothing to lengthen, so a later
// window's reset beside it is kept, and a spent reading that follows inherits it.
test('a reset arriving alone beside a resetless reading that gates nothing is kept', t => {
  const got = {}, want = {};
  for (const path of Object.keys(resetOnly)) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = new AccountManager([claude('a')], 0.98, LONG_STALE);
    const a = am.accounts[0];
    Object.assign(a.quota, { unified7d: 0.1, unified7dReset: NOW + 3 * DAY });
    resetless.updateQuota(am, 'unified5h', 10);
    t.mock.timers.setTime(NOW + 4 * H);
    resetOnly[path](am, 'unified5h', NOW + 8 * H);
    t.mock.timers.setTime(NOW + 6 * H);
    resetless.updateQuota(am, 'unified5h', 99);
    got[path] = { reset: a.quota.unified5hReset, reason: am.unavailableReason(a) };
    want[path] = { reset: NOW + 8 * H, reason: 'quota' };
  }
  assert.deepEqual(got, want);
});

// Past its window end the old reading is over, so the next window's reset is
// kept and the old reading does not take it as its own.
test('a reset arriving alone after a held reading has passed its window end ends that reading and is kept', t => {
  const got = {}, want = {};
  for (const path of Object.keys(resetOnly)) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = new AccountManager([claude('a')], 0.98, LONG_STALE);
    const a = am.accounts[0];
    resetless.updateQuota(am, 'unified7d', 99);
    t.mock.timers.setTime(NOW + 7 * DAY + H);
    resetOnly[path](am, 'unified7d', NOW + 14 * DAY);
    got[path] = { reading: a.quota.unified7d, reset: a.quota.unified7dReset, sessionReset: Boolean(a.sessionResetPending) };
    want[path] = { reading: null, reset: NOW + 14 * DAY, sessionReset: false };
  }
  assert.deepEqual(got, want);
});

// With no reading held, a passed reset stated alone says only that some
// window ended then, not that the one a stored rejection refused did.
test('a passed reset arriving alone with no reading held does not end a rejection', t => {
  const got = {}, want = {};
  for (const path of Object.keys(resetOnly)) {
    for (const field of /** @type {const} */ (['unified5h', 'unified7d'])) {
      t.mock.timers.reset();
      t.mock.timers.enable({ apis: ['Date'], now: NOW });
      const am = new AccountManager([claude('a')], 0.98, LONG_STALE);
      const a = am.accounts[0];
      am.updateQuota(0, { 'anthropic-ratelimit-unified-status': 'rejected', [`anthropic-ratelimit-unified-${SHORT[field]}-status`]: 'rejected' }, null, 429);
      t.mock.timers.setTime(NOW + 4 * H);
      resetOnly[path](am, field, NOW + 3 * H);
      got[`${path} ${field}`] = { status: a.quota.unifiedStatus, reason: am.unavailableReason(a) };
      want[`${path} ${field}`] = { status: 'rejected', reason: 'upstream-rejected' };
    }
  }
  assert.deepEqual(got, want);
});

// A reset kept alone and restored from a file with no marks could have come with
// a reading, so a resetless reading that follows is held to it. A saved mark
// says it was stated alone, and the reading ends at its inferred end.
test('a restored reset of unknown source holds a resetless reading that follows to it', t => {
  const got = {};
  for (const path of Object.keys(resetOnly)) for (const marked of [false, true]) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    let am = new AccountManager([claude('a')], 0.98, LONG_STALE);
    Object.assign(am.accounts[0].quota, { unified7d: 0.1, unified7dReset: NOW + 9 * DAY });
    resetless.updateQuota(am, 'unified5h', 50);
    t.mock.timers.setTime(NOW + H);
    resetOnly[path](am, 'unified5h', NOW + 10 * H);
    t.mock.timers.setTime(NOW + 90 * MIN);
    const saved = roundTrip(am.exportQuotaState());
    if (!marked) delete saved[0].quota.resetMarks;
    am = new AccountManager([claude('a')], 0.98, LONG_STALE);
    am.restoreQuotaState(saved);
    const a = am.accounts[0];
    t.mock.timers.setTime(NOW + 2 * H);
    resetless[path](am, 'unified5h', 99);
    const at = (/** @type {number} */ ms) => { t.mock.timers.setTime(ms); const reason = am.unavailableReason(a); return { reading: a.quota.unified5h, reason }; };
    const end = marked ? NOW + 7 * H : NOW + 10 * H;
    got[`${path}, ${marked ? 'marked' : 'unmarked'}`] = { before: at(end - 1), atEnd: at(end) };
  }
  assert.deepEqual(got, Object.fromEntries(['updateQuota', 'applyUsageData'].flatMap(path => [`${path}, unmarked`, `${path}, marked`])
    .map(row => [row, heldThenReleased(0.99)])));
});

// A passed reset stated after a reading was taken ended that reading's window,
// so the reset stored for it no longer dates the window a later resetless
// reading is about: that reading ends one window after it was seen.
test('a passed reset stated after a reading keeps its stored reset from a later resetless reading', t => {
  const got = {}, want = {};
  /** @type {Record<string, (am: AccountManager, field: 'unified5h'|'unified7d', reset: number) => void>} */
  const passed = {
    ...resetOnly,
    rejection: (am, field, reset) => am.updateQuota(0, {
      'anthropic-ratelimit-unified-status': 'rejected', [`anthropic-ratelimit-unified-${SHORT[field]}-status`]: 'rejected',
      [`anthropic-ratelimit-unified-${SHORT[field]}-reset`]: String(Math.floor(reset / 1000)),
    }, null, 429),
  };
  const unit = { unified5h: H, unified7d: DAY };
  for (const path of Object.keys(passed)) {
    for (const field of /** @type {const} */ (['unified5h', 'unified7d'])) {
      t.mock.timers.reset();
      t.mock.timers.enable({ apis: ['Date'], now: NOW });
      const am = new AccountManager([claude('a')], 0.98, LONG_STALE);
      const a = am.accounts[0];
      const u = unit[field];
      const stored = NOW + 4 * u;
      Object.assign(a.quota, { unified5h: 0.1, unified5hReset: NOW + 9 * DAY, unified7d: 0.1, unified7dReset: NOW + 9 * DAY });
      Object.assign(a.quota, { [field]: 0.5, [`${field}Reset`]: stored, [`${field}SeenAt`]: NOW });
      t.mock.timers.setTime(NOW + 2 * u);
      passed[path](am, field, NOW + u);
      const seen = NOW + 2 * u + MIN;
      t.mock.timers.setTime(seen);
      resetless[path === 'applyUsageData' ? path : 'updateQuota'](am, field, 99);
      const at = (/** @type {number} */ ms) => { t.mock.timers.setTime(ms); const reason = am.unavailableReason(a); return { reading: a.quota[field], reason }; };
      got[`${path} ${field}`] = { end: am.windowEnd(a, field), pastStored: at(stored + MIN), before: at(seen + WINDOW[field] - 1), atEnd: at(seen + WINDOW[field]) };
      want[`${path} ${field}`] = { end: { at: seen + WINDOW[field], inferred: true }, pastStored: { reading: 0.99, reason: 'quota' }, ...heldThenReleased(0.99), ...(path === 'rejection' ? { atEnd: { reading: null, reason: 'upstream-rejected' } } : {}) };
    }
  }
  assert.deepEqual(got, want);
});

// The synthetic 429 names when the hold lifts. For a reading with no reset that
// is its window end, not the untimed 60 s.
test('the synthetic retry-after names a resetless hold\'s window end, at a threshold and at a cap', async t => {
  const { retryWait } = await import('../src/server.js');
  const got = {}, want = {};
  for (const field of /** @type {const} */ (['unified5h', 'unified7d'])) {
    for (const [gate, extra, pct] of /** @type {const} */ ([['threshold', {}, 99], ['cap', { maxUsage: 0.9 }, 95]])) {
      t.mock.timers.reset();
      t.mock.timers.enable({ apis: ['Date'], now: NOW });
      const am = new AccountManager([claude('a', extra)], 0.98, LONG_STALE);
      resetless.updateQuota(am, field, pct);
      t.mock.timers.setTime(NOW + H);
      got[`${field} at its ${gate}`] = retryWait(am, am.accounts).resetAt;
      want[`${field} at its ${gate}`] = NOW + WINDOW[field];
    }
  }
  assert.deepEqual(got, want);
});

// The pool headers pair the lowest reading with its own account's end, so a
// reading with no reset names its window end rather than dropping out.
test('the pool headers carry a resetless reading with its window end', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([claude('a'), claude('b')], 0.98, LONG_STALE);
  const [a, b] = am.accounts;
  Object.assign(a.quota, { unified5h: 0.9, unified5hReset: NOW + 2 * H, unified7d: 0.9, unified7dReset: NOW + 2 * DAY });
  Object.assign(b.quota, { unified5h: 0.3, unified5hSeenAt: NOW - H, unified7d: 0.4, unified7dSeenAt: NOW - DAY });
  assert.deepEqual(am.poolQuotaReadings(a), {
    '5h': { utilization: 0.3, resetAt: NOW + 4 * H },
    '7d': { utilization: 0.4, resetAt: NOW + 6 * DAY },
  });
});

// A probe's reset of 0 names no time. Beside a reading it is a reading with no
// reset, so a stored reset that has passed ends its own window first and is
// not taken as the new reading's.
test('a probe reading whose reset is 0 is not ended by a passed stored reset', t => {
  const got = {}, want = {};
  for (const field of /** @type {const} */ (['unified5h', 'unified7d'])) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = new AccountManager([claude('a')], 0.98, LONG_STALE);
    const a = am.accounts[0];
    Object.assign(a.quota, { [field]: 0.5, [`${field}Reset`]: NOW + H, [`${field}SeenAt`]: NOW });
    t.mock.timers.setTime(NOW + 2 * H);
    am.applyUsageData(0, normalizeUsagePayload({ [PAYLOAD_KEY[field]]: { utilization: 99, resets_at: 0 } }));
    const reason = am.unavailableReason(a);
    got[field] = { reading: a.quota[field], reason };
    want[field] = { reading: 0.99, reason: 'quota' };
  }
  assert.deepEqual(got, want);
});

const FABLE = 'claude-fable-5';
const fableCapped = () => claude('a', { maxUsage: { unified7dFable: 0.9 } });

// A Fable cap under the switch threshold: the reading gates Fable by the cap
// alone, and with no reset it is held one weekly window after it was seen.
test('a resetless Fable reading at a cap under the switch threshold is held one week, then released', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([fableCapped()], 0.98, STALE);
  const a = am.accounts[0];
  Object.assign(a.quota, { unified7d: 0.1, unified7dReset: NOW + 30 * DAY });
  am.updateQuota(0, { 'anthropic-ratelimit-unified-7d_oi-utilization': '0.95' }, FABLE, 200);
  const at = (/** @type {number} */ ms) => { t.mock.timers.setTime(ms); const reason = am.unavailableReason(a, FABLE); return { reading: a.quota.unified7dFable, reason }; };
  assert.deepEqual({ before: at(NOW + 7 * DAY - 1), atEnd: at(NOW + 7 * DAY) }, {
    before: { reading: 0.95, reason: 'capped' },
    atEnd: { reading: null, reason: null },
  });
});

// docs/quota.md: a capped family reading with no reset is held "for a week
// after it was seen (or for `TEAMCLAUDE_FAMILY_STALE_MS`, if that is longer)".
test('a resetless capped Fable reading is held for the family staleness interval when that is longer than a week', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([fableCapped()], 0.98, { familyStaleMs: 10 * DAY, statusStaleMs: STALE_MS });
  const a = am.accounts[0];
  Object.assign(a.quota, { unified7d: 0.1, unified7dReset: NOW + 30 * DAY });
  am.updateQuota(0, { 'anthropic-ratelimit-unified-7d_oi-utilization': '0.95' }, FABLE, 200);
  const at = (/** @type {number} */ ms) => { t.mock.timers.setTime(ms); return am.unavailableReason(a, FABLE); };
  assert.deepEqual({ pastWeek: at(NOW + 7 * DAY + MIN), before: at(NOW + 10 * DAY - 1), atEnd: at(NOW + 10 * DAY) }, {
    pastWeek: 'capped', before: 'capped', atEnd: null,
  });
});

// A family stamp of 0 or below is damage, as for the shared windows: the
// capped reading is dated from the first sweep after the restart and held one
// week from then, neither released at once nor held forever.
test('a restored capped Fable reading stamped 0 or below is dated from the restart, not held forever', t => {
  const got = {}, want = {};
  for (const stamp of [0, -5]) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = new AccountManager([fableCapped()], 0.98, STALE);
    const a = am.accounts[0];
    am.restoreQuotaState(roundTrip([{ id: 'id-a', accountUuid: 'p-a', quota: {
      unified7d: 0.1, unified7dReset: NOW + 30 * DAY, unified7dFable: 0.95, unified7dFableSeenAt: stamp,
    } }]));
    const at = (/** @type {number} */ ms) => { t.mock.timers.setTime(ms); const reason = am.unavailableReason(a, FABLE); return { reading: a.quota.unified7dFable, reason }; };
    got[`stamped ${stamp}`] = { restart: at(NOW), before: at(NOW + 7 * DAY - 1), atEnd: at(NOW + 7 * DAY) };
    want[`stamped ${stamp}`] = { restart: { reading: 0.95, reason: 'capped' }, before: { reading: 0.95, reason: 'capped' }, atEnd: { reading: null, reason: null } };
  }
  assert.deepEqual(got, want);
});

// A usage probe lists each family, so one that states no reset for it withdraws
// the reset stored, also where that is more than one window ahead.
test('a usage probe with no family reset withdraws the one stored', t => {
  const got = {}, want = {};
  for (const [family, probe, model] of [['unified7dFable', 'sevenDayFable', FABLE], ['unified7dSonnet', 'sevenDaySonnet', 'claude-sonnet-4-5']]) {
    for (const cap of [null, 0.1]) {
      t.mock.timers.reset();
      t.mock.timers.enable({ apis: ['Date'], now: NOW });
      const am = new AccountManager([claude('a', cap == null ? {} : { maxUsage: { [family]: cap } })], 0.98, STALE);
      const a = am.accounts[0];
      am.applyUsageData(0, { [probe]: { utilization: 0.2, resetAt: NOW + 10.5 * DAY } });
      const stated = a.quota[`${family}Reset`];
      t.mock.timers.setTime(NOW + H);
      am.applyUsageData(0, { [probe]: { utilization: 0.2, resetAt: null } });
      const row = `${family}, ${cap == null ? 'no cap' : 'over its cap'}`;
      const after = a.quota[`${family}Reset`];
      const reasons = [NOW + H + 7 * DAY - 1, NOW + H + 7 * DAY].map(ms => { t.mock.timers.setTime(ms); return am.unavailableReason(a, model); });
      got[row] = { stated, after, reasons };
      want[row] = { stated: NOW + 10.5 * DAY, after: null, reasons: cap == null ? [null, null] : ['capped', null] };
    }
  }
  assert.deepEqual(got, want);
});

// Nor does one lengthen a capped Fable hold: a Fable reset eight days out is
// from a later window than a capped reading seen now.
test('a Fable reset arriving alone from a later window does not lengthen a capped resetless hold', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([fableCapped()], 0.98, STALE);
  const a = am.accounts[0];
  Object.assign(a.quota, { unified7d: 0.1, unified7dReset: NOW + 30 * DAY });
  am.updateQuota(0, { 'anthropic-ratelimit-unified-7d_oi-utilization': '0.95' }, FABLE, 200);
  t.mock.timers.setTime(NOW + MIN);
  am.updateQuota(0, { 'anthropic-ratelimit-unified-7d_oi-reset': String(Math.floor((NOW + 8 * DAY) / 1000)) }, FABLE, 200);
  const at = (/** @type {number} */ ms) => { t.mock.timers.setTime(ms); const reason = am.unavailableReason(a, FABLE); return { reading: a.quota.unified7dFable, reason }; };
  assert.deepEqual({ before: at(NOW + 7 * DAY - 1), atEnd: at(NOW + 7 * DAY) }, {
    before: { reading: 0.95, reason: 'capped' },
    atEnd: { reading: null, reason: null },
  });
});

// A probe that restates a Fable reset with a reading makes it that reading's
// end, so a header that first stated the same reset alone no longer sets it
// aside for the reading's inferred end.
test('a Fable reset a probe restates with a reading holds the reading to it', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([fableCapped()], 0.98, { statusStaleMs: 30 * DAY });
  const a = am.accounts[0];
  Object.assign(a.quota, { unified7d: 0.1, unified7dReset: NOW + 30 * DAY });
  const reset = NOW + 8 * DAY;
  am.updateQuota(0, { 'anthropic-ratelimit-unified-7d_oi-reset': String(reset / 1000) }, null, 200);
  t.mock.timers.setTime(NOW + MIN);
  am.applyUsageData(0, { sevenDayFable: { utilization: 0.95, resetAt: reset } });
  const at = (/** @type {number} */ ms) => { t.mock.timers.setTime(ms); const reason = am.unavailableReason(a, FABLE); return { reading: a.quota.unified7dFable, reason }; };
  assert.deepEqual({ pastInferredEnd: at(NOW + 7 * DAY + 2 * MIN), before: at(reset - 1), atReset: at(reset) }, {
    pastInferredEnd: { reading: 0.95, reason: 'capped' },
    before: { reading: 0.95, reason: 'capped' },
    atReset: { reading: null, reason: null },
  });
});

// A Fable 429's reset is upstream's end for that rejection, as a shared
// window's is: it holds a capped reading past its inferred end, whichever came
// first, and is not set aside as a later window's reset stated alone.
test('a Fable rejection\'s reset holds a capped reading to it', t => {
  const got = {}, want = {};
  const reset = NOW + 9 * DAY;
  /** @type {(extra?: Record<string, string>) => (am: AccountManager) => void} */
  const reject = (extra = {}) => am => am.updateQuota(0, {
    'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-5h-status': 'allowed', 'anthropic-ratelimit-unified-7d-status': 'allowed',
    'anthropic-ratelimit-unified-7d_oi-status': 'rejected', ...extra,
  }, FABLE, 429);
  const withReset = reject({ 'anthropic-ratelimit-unified-7d_oi-reset': String(reset / 1000) });
  const read = (/** @type {AccountManager} */ am) => am.updateQuota(0, { 'anthropic-ratelimit-unified-7d_oi-utilization': '0.99' }, FABLE, 200);
  /** @type {Record<string, ((am: AccountManager) => void)[]>} */
  const cases = {
    'reading, then a 429 stating the reset': [read, withReset],
    'a 429 stating the reset, then a reading': [withReset, read],
    'a spent 429 with no reset, then one stating it': [reject({ 'anthropic-ratelimit-unified-7d_oi-utilization': '1' }), withReset],
    'reading with an earlier reset, then a 429 stating a later one': [
      am => am.updateQuota(0, { 'anthropic-ratelimit-unified-7d_oi-utilization': '0.97', 'anthropic-ratelimit-unified-7d_oi-reset': String((NOW + 3 * DAY) / 1000) }, FABLE, 200),
      withReset,
    ],
  };
  for (const [name, steps] of Object.entries(cases)) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = new AccountManager([fableCapped()], 0.98, { statusStaleMs: 30 * DAY });
    const a = am.accounts[0];
    Object.assign(a.quota, { unified7d: 0.1, unified7dReset: NOW + 30 * DAY });
    steps.forEach((step, i) => { t.mock.timers.setTime(NOW + i * H); step(am); });
    const at = (/** @type {number} */ ms) => { t.mock.timers.setTime(ms); return am.unavailableReason(a, FABLE); };
    got[name] = { pastInferredEnd: at(NOW + 8 * DAY), before: at(reset - 1), atReset: at(reset) };
    want[name] = { pastInferredEnd: 'capped', before: 'capped', atReset: null };
  }
  assert.deepEqual(got, want);
});

// The synthetic 429 for a Fable request names when the family hold lifts: the
// capped week, or for an uncapped spent reading with no reset the point it is
// revalidated.
test('the synthetic retry-after for Fable names the family reading\'s end', async t => {
  const { retryWait } = await import('../src/server.js');
  const got = {};
  for (const [row, entry, reading] of /** @type {const} */ ([
    ['capped, no reset', fableCapped(), { 'anthropic-ratelimit-unified-7d_oi-utilization': '0.95' }],
    ['uncapped, no reset', claude('a'), { 'anthropic-ratelimit-unified-7d_oi-utilization': '1.0' }],
  ])) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = new AccountManager([entry], 0.98, STALE);
    Object.assign(am.accounts[0].quota, { unified7d: 0.1, unified7dReset: NOW + 30 * DAY });
    am.updateQuota(0, reading, FABLE, 200);
    t.mock.timers.setTime(NOW + MIN);
    got[row] = retryWait(am, am.accounts, FABLE).resetAt;
  }
  assert.deepEqual(got, { 'capped, no reset': NOW + 7 * DAY, 'uncapped, no reset': NOW + STALE_MS });
});

// The shared week gates a Fable request too. Its hold is the usage window the
// refusal names, and with no reset it lifts one window after it was seen.
test('a Fable request held by a resetless shared week waits for that week\'s end', async t => {
  const { retryWait } = await import('../src/server.js');
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([claude('a')], 0.98, STALE);
  Object.assign(am.accounts[0].quota, { unified7dFable: 0.2, unified7dFableReset: NOW + 3 * DAY, unified7dFableSeenAt: NOW });
  am.updateQuota(0, { 'anthropic-ratelimit-unified-7d-utilization': '0.99' }, null, 200);
  t.mock.timers.setTime(NOW + MIN);
  const { resetAt, window } = retryWait(am, am.accounts, FABLE);
  assert.deepEqual({ resetAt, window }, { resetAt: NOW + 7 * DAY, window: 'seven_day' });
});

// A family cap below the switch threshold is the only gate that binds here.
test('a Fable request held by a family cap under the threshold waits for that family\'s week', async t => {
  const { retryWait } = await import('../src/server.js');
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([fableCapped()], 0.98, STALE);
  Object.assign(am.accounts[0].quota, { unified7d: 0.1, unified7dReset: NOW + 30 * DAY });
  am.updateQuota(0, { 'anthropic-ratelimit-unified-7d_oi-utilization': '0.95' }, FABLE, 200);
  t.mock.timers.setTime(NOW + MIN);
  const { resetAt, window } = retryWait(am, am.accounts, FABLE);
  assert.deepEqual({ resetAt, window }, { resetAt: NOW + 7 * DAY, window: 'seven_day' });
});

// The Models row says when a block clears. For a reading with no reset that is
// its window end, carried on the status row.
test('the Models row names a resetless weekly hold\'s window end', async t => {
  const { renderStatus } = await import('../src/status-renderer.js');
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([claude('a')], 0.98, LONG_STALE);
  Object.assign(am.accounts[0].quota, {
    unified5h: 0.1, unified5hReset: NOW + 4 * H,
    unified7d: 0.99, unified7dSeenAt: NOW - DAY,
    unified7dFable: 0.2, unified7dFableReset: NOW + 3 * DAY, unified7dFableSeenAt: NOW,
  });
  const out = renderStatus(am.getStatus(), { color: false, now: NOW });
  assert.match(out, /Models\s+Opus ✗ 6d/);
});

// The reading is let go once stale, but only to be read again.
test('the Models row names the stated reset of a spent family, not when its reading goes stale', async t => {
  const { renderStatus } = await import('../src/status-renderer.js');
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([claude('a')], 0.98, STALE);
  Object.assign(am.accounts[0].quota, {
    unified5h: 0.1, unified5hReset: NOW + 4 * H,
    unified7d: 0.5, unified7dReset: NOW + 4 * DAY,
    unified7dFable: 1, unified7dFableReset: NOW + 3 * DAY, unified7dFableSeenAt: NOW,
  });
  const out = renderStatus(am.getStatus(), { color: false, now: NOW });
  assert.match(out, /Models\s+Opus ✓\s+Fable ✗ 3d/);
});

// A family reading at its cap under the switch threshold holds the family too,
// so its end is among those the recovery time waits for.
test('the Models row names the end of a capped family hold that outlasts the shared one', async t => {
  const { renderStatus } = await import('../src/status-renderer.js');
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([claude('a', { maxUsage: { unified7dFable: 0.9 } })], 0.98, { familyStaleMs: DAY, statusStaleMs: 30 * DAY });
  Object.assign(am.accounts[0].quota, {
    unified5h: 0.1, unified5hReset: NOW + 4 * H,
    unified7d: 0.99, unified7dSeenAt: NOW - 6 * DAY,
    unified7dFable: 0.95, unified7dFableSeenAt: NOW,
  });
  const out = renderStatus(am.getStatus(), { color: false, now: NOW });
  assert.match(out, /Models\s+Opus ✗ 1d\s+Fable ✗ 7d/);
});

// A shared weekly at its cap holds every family too, so a capped family's
// earlier end is not when its cell recovers.
test('the Models row waits for a shared weekly cap beside a capped family hold', async t => {
  const { renderStatus } = await import('../src/status-renderer.js');
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([claude('a', { maxUsage: { unified7d: 0.9, unified7dFable: 0.9 } })], 0.98, LONG_STALE);
  Object.assign(am.accounts[0].quota, {
    unified5h: 0.1, unified5hReset: NOW + 4 * H,
    unified7d: 0.95, unified7dSeenAt: NOW,
    unified7dFable: 0.95, unified7dFableReset: NOW + DAY, unified7dFableSeenAt: NOW,
  });
  const out = renderStatus(am.getStatus(), { color: false, now: NOW });
  assert.match(out, /Models\s+Opus ✗ 7d\s+Fable ✗ 7d/);
});

// Only Codex states a window length. One restored onto an Anthropic account is
// damage, and the fixed length still applies.
test('a window length restored onto an Anthropic account does not lengthen its hold', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([claude('a')], 0.98, LONG_STALE);
  const a = am.accounts[0];
  am.restoreQuotaState(roundTrip([{ id: 'id-a', accountUuid: 'p-a', quota: {
    unified5h: 0.99, unified5hSeenAt: NOW, unified5hWindowMs: 330 * MIN, unified7d: 0.1, unified7dReset: NOW + 3 * DAY,
  } }]));
  const at = (/** @type {number} */ ms) => { t.mock.timers.setTime(ms); const reason = am.unavailableReason(a); return { reading: a.quota.unified5h, reason }; };
  assert.deepEqual({ before: at(NOW + 5 * H - 1), atEnd: at(NOW + 5 * H) }, heldThenReleased(0.99));
});

// Keep-warm skips an account whose session window is running. A reading with
// no reset is running until its window end, so warming it would open nothing.
test('keep-warm does not warm an account whose resetless 5-hour reading is inside its window', async t => {
  const { Warmer } = await import('../src/warmer.js');
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const got = {};
  for (const [row, quota] of /** @type {const} */ ([
    ['resetless, inside its window', { unified5h: 0.5, unified5hSeenAt: NOW - H }],
    ['resetless, past its window', { unified5h: 0.5, unified5hSeenAt: NOW - 5 * H }],
    ['idle 0%', { unified5h: 0, unified5hSeenAt: NOW - H }],
  ])) {
    const am = new AccountManager([claude('a')], 0.98, LONG_STALE);
    Object.assign(am.accounts[0].quota, quota);
    const warmer = new Warmer(am, { intervalMs: 0, port: 3456, apiKey: 'tc-key', spawnFn: async () => 0, log: () => {}, nowFn: () => NOW });
    got[row] = warmer._isWarmTarget(am.accounts[0], NOW);
  }
  assert.deepEqual(got, { 'resetless, inside its window': false, 'resetless, past its window': true, 'idle 0%': true });
});

// A rolling slot defers an account whose session window ends just after it,
// and a resetless reading's window end is that end: skipped as running and not
// deferred, it would be warmed by neither.
test('a rolling slot defers an account whose resetless 5-hour window ends just after it', async () => {
  const { Warmer } = await import('../src/warmer.js');
  const slot = Date.parse('2030-09-01T07:30:00.001Z');
  let now = slot - MIN;
  const am = new AccountManager([claude('near'), claude('idle')], 0.98, LONG_STALE);
  Object.assign(am.accounts[0].quota, { unified5h: 0.3, unified5hSeenAt: slot + MIN - 5 * H });
  /** @type {{fn: () => any, delay: number}[]} */
  const timers = [];
  const warmer = new Warmer(am, {
    intervalMs: 0, port: 3456, apiKey: 'tc-key', spawnFn: async () => 0, log: () => {},
    schedule: { mode: 'rolling', resetTime: '15:30', timezone: 'Europe/Moscow', anchorResetAt: '2030-09-01T12:30:00.000Z' },
    nowFn: () => now,
    setTimeoutFn: (/** @type {() => any} */ fn, /** @type {number} */ delay) => { const timer = { fn, delay, unref() {} }; timers.push(timer); return timer; },
    clearTimeoutFn: () => {},
  });
  warmer.start();
  now = slot;
  await timers[0].fn();
  assert.ok(timers.some(timer => timer.delay === 70_000), `deferrals: ${timers.map(timer => timer.delay)}`);
});

// The tiebreak spends the window that ends soonest first. A reading with no
// reset has an end too, so it is not ranked as an unknown reset.
test('selection ranks a resetless weekly reading by its window end, not first as unknown', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([claude('b'), claude('a')], 0.98, LONG_STALE);
  const [b, a] = am.accounts;
  Object.assign(b.quota, { unified5h: 0.1, unified5hReset: NOW + 4 * H, unified7d: 0.5, unified7dSeenAt: NOW });
  Object.assign(a.quota, { unified5h: 0.1, unified5hReset: NOW + 4 * H, unified7d: 0.5, unified7dReset: NOW + 3 * DAY, unified7dSeenAt: NOW });
  assert.equal(am.selectActiveAccount()?.name, 'a');
});

// A later window's reset stated alone does not extend a gating weekly reading,
// but accounts are ranked by it, with expiry routing on or off and for each
// model the reading governs.
test('ranking reads a later weekly reset stated alone, while the hold ends with its window', t => {
  const got = {}, want = {};
  for (const expiry of [true, false]) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const threshold = { switchThreshold: { unified7d: 0.98, unified7dFable: 0.45 } };
    const am = new AccountManager([claude('a', threshold), claude('b', threshold)], 0.98,
      { ...LONG_STALE, ...(expiry ? { expiryRouting: { enabled: true, tolerance: 1, preempt: true } } : { preferSoonestWeeklyReset: true }) });
    const a = am.accounts[0];
    am.updateQuota(0, { 'anthropic-ratelimit-unified-7d-utilization': '0.5', 'anthropic-ratelimit-unified-7d-reset': String((NOW + 3 * DAY) / 1000) }, null, 200);
    t.mock.timers.setTime(NOW + 2.5 * DAY);
    am.updateQuota(0, { 'anthropic-ratelimit-unified-7d-reset': String((NOW + 9 * DAY) / 1000) }, null, 200);
    const now = NOW + 2.5 * DAY + MIN;
    t.mock.timers.setTime(now);
    const end = am.windowEnd(a, 'unified7d');
    for (const model of ['claude-opus-5', 'claude-fable-5']) {
      const row = `${model}, expiry routing ${expiry ? 'on' : 'off'}`;
      got[row] = am._rankingReset(a, model, now);
      want[row] = NOW + 9 * DAY;
    }
    got[`end, expiry routing ${expiry ? 'on' : 'off'}`] = end;
    want[`end, expiry routing ${expiry ? 'on' : 'off'}`] = { at: NOW + 7 * DAY, inferred: true };

    // The reset stated alone comes first, then the resetless reading.
    t.mock.timers.setTime(NOW);
    const am2 = new AccountManager([claude('a', { switchThreshold: { default: 0.98, unified7dFable: 0.5 } })], 0.98,
      { ...LONG_STALE, ...(expiry ? { expiryRouting: { enabled: true } } : { preferSoonestWeeklyReset: true }) });
    const a2 = am2.accounts[0];
    am2.updateQuota(0, { 'anthropic-ratelimit-unified-7d-reset': String((NOW + 7 * DAY + H) / 1000) }, 'claude-opus-5', 200);
    t.mock.timers.setTime(NOW + MIN);
    am2.updateQuota(0, { 'anthropic-ratelimit-unified-7d-utilization': '0.6' }, 'claude-opus-5', 200);
    const row = `reset first, expiry routing ${expiry ? 'on' : 'off'}`;
    got[row] = { end: am2.windowEnd(a2, 'unified7d'), ranking: am2._rankingReset(a2, 'claude-opus-5', NOW + MIN) };
    want[row] = { end: { at: NOW + MIN + 7 * DAY, inferred: true }, ranking: NOW + 7 * DAY + H };
  }
  assert.deepEqual(got, want);
});

test('the status shows when a held reading ends, not a later reset stated alone', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([claude('a')], 0.98, LONG_STALE);
  resetless.updateQuota(am, 'unified5h', 99);
  t.mock.timers.setTime(NOW + 2 * MIN);
  am.updateQuota(0, { 'anthropic-ratelimit-unified-5h-reset': String((NOW + 310 * MIN) / 1000) }, null, 200);
  assert.equal(am.getStatus().accounts[0].quota.unified5hReset, NOW + 300 * MIN);
});

// A reading restored unstamped while it gated nothing keeps its unknown age.
// Once a live cap or threshold edit makes it gate, it is dated then, so it
// still ends one window later rather than holding forever.
test('a restored unstamped reading that starts gating after a live edit ends one window after it first gated', t => {
  const got = {}, want = {};
  for (const field of /** @type {const} */ (['unified5h', 'unified7d'])) {
    for (const edit of ['cap', 'threshold']) {
      t.mock.timers.reset();
      t.mock.timers.enable({ apis: ['Date'], now: NOW - H });
      const am = new AccountManager([claude('a')], 0.98, LONG_STALE);
      const a = am.accounts[0];
      am.restoreQuotaState(roundTrip([{ id: 'id-a', accountUuid: 'p-a', quota: {
        [field]: 0.91, unified7d: field === 'unified7d' ? 0.91 : 0.1, unified7dReset: field === 'unified7d' ? null : NOW + 30 * DAY,
      } }]));
      am.unavailableReason(a);
      const restored = a.quota[`${field}SeenAt`];
      t.mock.timers.setTime(NOW);
      if (edit === 'cap') a.maxUsage = 0.9;
      else a.switchThreshold = 0.9;
      am.unavailableReason(a);
      const at = (/** @type {number} */ ms) => {
        t.mock.timers.setTime(ms);
        const reason = am.unavailableReason(a);
        return { reading: a.quota[field], reason: reason === 'capped' ? 'quota' : reason };
      };
      got[`${field} after a ${edit} edit`] = { restored, before: at(NOW + WINDOW[field] - 1), atEnd: at(NOW + WINDOW[field]) };
      want[`${field} after a ${edit} edit`] = { restored: null, ...heldThenReleased(0.91) };
    }
  }
  assert.deepEqual(got, want);
});

// Only the first restart dates a reading that gates, and one that gates nothing
// waits for the edit that makes it gate, over any number of restarts.
test('a second restart does not move the end of a reading restored with neither a time nor a reset', t => {
  const got = {}, want = {};
  for (const field of /** @type {const} */ (['unified5h', 'unified7d'])) {
    for (const gating of [true, false]) {
      t.mock.timers.reset();
      t.mock.timers.enable({ apis: ['Date'], now: NOW });
      const restart = (/** @type {any} */ saved) => {
        const am = new AccountManager([claude('a')], 0.98, LONG_STALE);
        if (gating) am.accounts[0].maxUsage = 0.9;
        am.restoreQuotaState(roundTrip(saved));
        am.unavailableReason(am.accounts[0]);
        return am;
      };
      const first = restart([{ id: 'id-a', accountUuid: 'p-a', quota: { unified7d: 0.1, unified7dReset: field === 'unified7d' ? null : NOW + 30 * DAY, [field]: 0.91 } }]);
      t.mock.timers.setTime(NOW + H);
      const am = restart(first.exportQuotaState());
      const a = am.accounts[0];
      t.mock.timers.setTime(NOW + 2 * H);
      a.maxUsage = 0.9;
      am.unavailableReason(a);
      const end = (gating ? NOW : NOW + 2 * H) + WINDOW[field];
      const row = `${field}, ${gating ? 'gating' : 'gating later'}`;
      got[row] = [end - 1, end].map(ms => { t.mock.timers.setTime(ms); return am.unavailableReason(a) != null; });
      want[row] = [true, false];
    }
  }
  assert.deepEqual(got, want);
});

// The mark a restart leaves is about the reading restored, not a later one.
test('a reading that replaces one restored undated is dated from when it was read', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([claude('a')], 0.98, LONG_STALE);
  const a = am.accounts[0];
  am.restoreQuotaState(roundTrip([{ id: 'id-a', accountUuid: 'p-a', quota: { unified5h: 0.5 } }]));
  t.mock.timers.setTime(NOW + H);
  resetless.updateQuota(am, 'unified5h', 99);
  t.mock.timers.setTime(NOW + 2 * H);
  am.unavailableReason(a);
  const held = [NOW + 6 * H - 1, NOW + 6 * H].map(ms => { t.mock.timers.setTime(ms); return am.unavailableReason(a) != null; });
  assert.deepEqual(held, [true, false]);
});

// The reset had passed when it was stated, so none is stored.
test('a late reset inside a resetless reading\'s window is not left to revive the account', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([claude('a')], 0.98, LONG_STALE);
  const a = am.accounts[0];
  Object.assign(a.quota, { unified5h: 0.99, unified5hSeenAt: NOW, unified7d: 0.5, unified7dReset: NOW + 3 * DAY });
  const end = NOW + 5 * H;
  t.mock.timers.setTime(end + 1000);
  am.updateQuota(0, {
    'anthropic-ratelimit-unified-status': 'rejected',
    'anthropic-ratelimit-unified-7d-status': 'rejected',
    'anthropic-ratelimit-unified-5h-reset': String(Math.floor((end - MIN) / 1000)),
  }, null, 429);
  am.markRateLimited(0, 30);
  const stored = { reading: a.quota.unified5h, reset: a.quota.unified5hReset, sessionReset: Boolean(a.sessionResetPending) };
  t.mock.timers.setTime(end + 40_000);
  // The first pick is the exhausted-fleet probe; after it only the fallback answers.
  const picks = [0, 1].map(() => am.getActiveAccount()?.name ?? null);
  assert.deepEqual({ stored, reason: am.unavailableReason(a), picks }, {
    stored: { reading: null, reset: null, sessionReset: false },
    reason: 'upstream-rejected',
    picks: ['a', null],
  });
});

// A rejection that names no window is about every shared window, so a reset
// its response states is upstream's end for it, as one beside a named
// window's status is, and holds the account past a resetless reading's end.
test('an overall rejection naming no window holds the account to the reset its response states', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([claude('a'), claude('b')], 0.98, LONG_STALE);
  const a = am.accounts[0];
  resetless.updateQuota(am, 'unified5h', 99);
  const reset = NOW + 8 * H;
  t.mock.timers.setTime(NOW + 4 * H + 58 * MIN);
  am.updateQuota(0, { 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-5h-reset': String(reset / 1000) }, null, 429);
  am.markRateLimited(0, 60);
  const at = (/** @type {number} */ ms) => { t.mock.timers.setTime(ms); return { held: am.unavailableReason(a) != null, picked: am.getActiveAccount()?.name }; };
  assert.deepEqual({ pastInferredEnd: at(NOW + 6 * H), before: at(reset - MIN), after: at(reset + MIN).held }, {
    pastInferredEnd: { held: true, picked: 'b' },
    before: { held: true, picked: 'b' },
    after: false,
  });
});

// A plan that meters no session window has no 5-hour quota for a rejection to
// be about, so a passed 5-hour reset stated alone leaves a rejection naming no
// window in place, as the sweep does.
test('on a plan with no session window a passed lone 5-hour reset does not end a rejection', t => {
  const got = {}, want = {};
  for (const path of Object.keys(resetOnly)) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = new AccountManager([claude('a')], 0.98, LONG_STALE);
    const a = am.accounts[0];
    Object.assign(a.quota, {
      unified7d: 0.3, unified7dReset: NOW + 3 * DAY, unified7dSeenAt: NOW, sessionWindowStated: false,
      unifiedStatus: 'rejected', unifiedStatusSeenAt: NOW + MIN, unifiedStatusWindows: null,
    });
    t.mock.timers.setTime(NOW + 3 * MIN);
    resetOnly[path](am, 'unified5h', NOW + 2 * MIN);
    got[path] = { status: a.quota.unifiedStatus, reason: am.unavailableReason(a) };
    want[path] = { status: 'rejected', reason: 'upstream-rejected' };
  }
  assert.deepEqual(got, want);
});

// A rejection naming the 5-hour window is about that window even after a
// weekly-only response marks the plan as metering none: the window's known
// reset ends both the reading and the rejection.
test('a rejection naming the 5-hour window ends at its known reset after a weekly-only response', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([claude('a')], 0.98, { familyStaleMs: STALE_MS, statusStaleMs: 2 * H });
  const a = am.accounts[0];
  am.updateQuota(0, {
    'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-5h-status': 'rejected',
    'anthropic-ratelimit-unified-5h-utilization': '1', 'anthropic-ratelimit-unified-5h-reset': String((NOW + 5 * MIN) / 1000),
    'anthropic-ratelimit-unified-7d-status': 'allowed', 'anthropic-ratelimit-unified-7d-utilization': '0.3', 'anthropic-ratelimit-unified-7d-reset': String((NOW + 3 * DAY) / 1000),
  }, null, 429);
  t.mock.timers.setTime(NOW + 1000);
  am.updateQuota(0, { 'anthropic-ratelimit-unified-7d-utilization': '0.3', 'anthropic-ratelimit-unified-7d-reset': String((NOW + 3 * DAY) / 1000) }, null, 200);
  const before = { stated: a.quota.sessionWindowStated, windows: a.quota.unifiedStatusWindows };
  t.mock.timers.setTime(NOW + 6 * MIN);
  const reason = am.unavailableReason(a);
  assert.deepEqual({ before, reason, reading: a.quota.unified5h, status: a.quota.unifiedStatus ?? null }, {
    before: { stated: false, windows: ['5h'] }, reason: null, reading: null, status: null,
  });
});

// A write acts as if a sweep had run just before it: a resetless reading past
// its window end is over first, without a session reset, whether the write
// states that window with a reset of its own or not at all.
test('a write past a resetless reading\'s window end ends it first, whether it states that window with a reset or not at all', t => {
  const got = {};
  for (const payload of ['session with a reset', 'weekly only']) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = new AccountManager([claude('a'), claude('b')], 0.98, LONG_STALE);
    const [a, b] = am.accounts;
    Object.assign(a.quota, { unified5h: 0.1, unified5hReset: NOW + 4 * H, unified7d: 0.1, unified7dReset: NOW + 4 * DAY });
    Object.assign(b.quota, { unified5h: 0.99, unified5hSeenAt: NOW, unified7d: 0.1, unified7dReset: NOW + DAY });
    am.currentIndex = 0;
    const end = NOW + 5 * H;
    t.mock.timers.setTime(end - 2 * MIN);
    am.updateQuota(1, { 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-5h-status': 'rejected' }, null, 429);
    t.mock.timers.setTime(end + MIN);
    am.applyUsageData(1, normalizeUsagePayload({
      ...(payload === 'weekly only' ? {} : { five_hour: { utilization: 10, resets_at: new Date(end + 4 * H).toISOString() } }),
      seven_day: { utilization: 10, resets_at: new Date(NOW + DAY).toISOString() },
    }));
    got[payload] = { status: b.quota.unifiedStatus, sessionReset: Boolean(b.sessionResetPending), current: am.getActiveAccount()?.name };
  }
  assert.deepEqual(got, {
    'session with a reset': { status: 'rejected', sessionReset: false, current: 'a' },
    'weekly only': { status: 'rejected', sessionReset: false, current: 'a' },
  });
});

const codexWeekly = { 'x-codex-secondary-used-percent': '10', 'x-codex-secondary-window-minutes': '10080', 'x-codex-secondary-reset-at': String(Math.floor((NOW + 3 * DAY) / 1000)) };
/** @type {Record<string, (am: AccountManager, pct: number) => void>} */
const codexResetless5h = {
  headers: (am, pct) => am.updateQuota(0, { 'x-codex-primary-used-percent': String(pct), 'x-codex-primary-window-minutes': '300', ...codexWeekly }, null, 200),
  'usage probe': (am, pct) => am.applyCodexUsageData(0, normalizeCodexUsagePayload({ rate_limit: {
    primary_window: { used_percent: pct, limit_window_seconds: 300 * 60 },
    secondary_window: { used_percent: 10, limit_window_seconds: 10080 * 60, reset_at: (NOW + 3 * DAY) / 1000 },
  } })),
};

// A resetless reading that drops a gating 5-hour reset already passed
// raises the session reset the sweep would have, on the Codex probe as on its headers.
test('a Codex resetless 5-hour reading past a passed gating reset raises the session reset on either path', t => {
  const got = {};
  for (const path of Object.keys(codexResetless5h)) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = new AccountManager([{ ...codex, id: 'id-a' }], 0.98, LONG_STALE);
    const a = am.accounts[0];
    am.updateQuota(0, { 'x-codex-primary-used-percent': '99', 'x-codex-primary-window-minutes': '300', 'x-codex-primary-reset-at': String(Math.floor((NOW + H) / 1000)), ...codexWeekly }, null, 200);
    t.mock.timers.setTime(NOW + 2 * H);
    codexResetless5h[path](am, 5);
    got[path] = { reading: a.quota.unified5h, sessionReset: Boolean(a.sessionResetPending) };
  }
  assert.deepEqual(got, { headers: { reading: 0.05, sessionReset: true }, 'usage probe': { reading: 0.05, sessionReset: true } });
});

// A reading that states the next window's reset replaces one whose reset has
// passed, seen or not, and the session reset switch does not run on it.
test('a reading with the next window\'s reset raises no session reset for the one it replaces', t => {
  const got = {}, want = {};
  for (const path of /** @type {const} */ (['updateQuota', 'applyUsageData'])) for (const pct of [61, 99]) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = new AccountManager([claude('a')], 0.98, LONG_STALE);
    const read = (/** @type {number} */ p, /** @type {number} */ reset) => (path === 'updateQuota'
      ? am.updateQuota(0, { 'anthropic-ratelimit-unified-5h-utilization': String(p / 100), 'anthropic-ratelimit-unified-5h-reset': String(reset / 1000) }, null, 200)
      : am.applyUsageData(0, normalizeUsagePayload({ five_hour: { utilization: p, resets_at: new Date(reset).toISOString() } })));
    read(pct, NOW + H);
    t.mock.timers.setTime(NOW + 2 * H);
    read(10, NOW + 6 * H);
    got[`${path}, ${pct}%`] = { reading: am.accounts[0].quota.unified5h, sessionReset: Boolean(am.accounts[0].sessionResetPending) };
    want[`${path}, ${pct}%`] = { reading: 0.1, sessionReset: false };
  }
  assert.deepEqual(got, want);
});

test('traffic does not move to an account whose passed session reading is replaced by the next window\'s', t => {
  const got = {}, want = {};
  for (const path of /** @type {const} */ (['updateQuota', 'applyUsageData'])) for (const pct of [50, 99]) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = new AccountManager([claude('d'), claude('c')], 0.98, LONG_STALE);
    Object.assign(am.accounts[0].quota, { unified7d: 0.1, unified7dReset: NOW + 5 * DAY, unified7dSeenAt: NOW });
    Object.assign(am.accounts[1].quota, { unified7d: 0.1, unified7dReset: NOW + 2 * DAY, unified7dSeenAt: NOW });
    const read = (/** @type {number} */ p, /** @type {number} */ reset) => (path === 'updateQuota'
      ? am.updateQuota(1, { 'anthropic-ratelimit-unified-5h-utilization': String(p / 100), 'anthropic-ratelimit-unified-5h-reset': String(reset / 1000) }, null, 200)
      : am.applyUsageData(1, normalizeUsagePayload({ five_hour: { utilization: p, resets_at: new Date(reset).toISOString() } })));
    read(pct, NOW + H);
    t.mock.timers.setTime(NOW + 2 * H);
    read(10, NOW + 6 * H);
    am.refreshExpiredQuotas();
    got[`${path}, ${pct}%`] = am.getActiveAccount()?.name;
    want[`${path}, ${pct}%`] = 'd';
  }
  assert.deepEqual(got, want);
});

// Which limit stated the stored reset makes no difference, nor does a restart.
test('a Codex resetless 5-hour reading shows no earlier reset, whichever limit stated it', t => {
  const got = {};
  /** @type {(aPct: number, bPct: number) => Record<string, string>} */
  const headers = (aPct, bPct) => ({
    'x-codex-aaa-primary-used-percent': String(aPct), 'x-codex-aaa-primary-window-minutes': '300', 'x-codex-aaa-primary-reset-at': String((NOW + 10 * MIN) / 1000),
    'x-codex-bbb-primary-used-percent': String(bPct), 'x-codex-bbb-primary-window-minutes': '330',
    ...codexWeekly,
  });
  /** @type {(aPct: number, bPct: number) => any} */
  const probe = (aPct, bPct) => normalizeCodexUsagePayload({
    rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 10080 * 60, reset_at: (NOW + 3 * DAY) / 1000 } },
    additional_rate_limits: [
      { metered_feature: 'codex_aaa', limit_name: 'A', rate_limit: { primary_window: { used_percent: aPct, limit_window_seconds: 300 * 60, reset_at: (NOW + 10 * MIN) / 1000 } } },
      { metered_feature: 'codex_bbb', limit_name: 'B', rate_limit: { primary_window: { used_percent: bPct, limit_window_seconds: 330 * 60 } } },
    ],
  });
  const paths = {
    headers: (/** @type {AccountManager} */ am, /** @type {number} */ a, /** @type {number} */ b) => am.updateQuota(0, headers(a, b), null, 200),
    'usage probe': (/** @type {AccountManager} */ am, /** @type {number} */ a, /** @type {number} */ b) => am.applyCodexUsageData(0, probe(a, b)),
  };
  for (const [path, write] of Object.entries(paths)) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = new AccountManager([{ ...codex, id: 'id-a' }], 0.98, LONG_STALE);
    const a = am.accounts[0];
    write(am, 40, 20);
    t.mock.timers.setTime(NOW + MIN);
    write(am, 40, 99);
    const at = (/** @type {number} */ ms) => { t.mock.timers.setTime(ms); const reason = am.unavailableReason(a); return { reading: a.quota.unified5h, reason }; };
    got[`${path}, limit changed`] = { pastOldReset: at(NOW + 11 * MIN), atEnd: at(NOW + MIN + 330 * MIN), sessionReset: Boolean(a.sessionResetPending) };
  }
  for (const restart of [false, true]) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    let am = new AccountManager([{ ...codex, id: 'id-a' }], 0.98, LONG_STALE);
    am.updateQuota(0, { 'x-codex-primary-used-percent': '99', 'x-codex-primary-window-minutes': '300', 'x-codex-primary-reset-at': String((NOW + 20 * MIN) / 1000), ...codexWeekly }, null, 200);
    if (restart) {
      const saved = roundTrip(am.exportQuotaState());
      am = new AccountManager([{ ...codex, id: 'id-a' }], 0.98, LONG_STALE);
      am.restoreQuotaState(saved);
    }
    t.mock.timers.setTime(NOW + MIN);
    codexResetless5h.headers(am, 99);
    got[restart ? 'same limit after a restart' : 'same limit'] = { reset: am.quotaView(am.accounts[0]).unified5hReset };
  }
  const changed = { pastOldReset: { reading: 0.99, reason: 'quota' }, atEnd: { reading: null, reason: null }, sessionReset: false };
  assert.deepEqual(got, {
    'headers, limit changed': changed,
    'usage probe, limit changed': changed,
    'same limit': { reset: null },
    'same limit after a restart': { reset: null },
  });
});

// A session reset already passed when a response from another limit arrives
// ends the window at it, as a sweep before the response would have: the reset
// is raised, and the new reading is held for its own window.
test('a Codex header reading from another limit ends a session window whose reset has passed', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([{ ...codex, id: 'id-a' }], 0.98, LONG_STALE);
  const a = am.accounts[0];
  am.updateQuota(0, { 'x-codex-primary-used-percent': '99', 'x-codex-primary-window-minutes': '300', 'x-codex-primary-reset-at': String((NOW + H) / 1000), ...codexWeekly }, null, 200);
  Object.assign(a.quota, { unifiedStatus: 'rejected', unifiedStatusSeenAt: NOW + 10 * MIN, unifiedStatusWindows: ['5h'] });
  t.mock.timers.setTime(NOW + 2 * H);
  am.updateQuota(0, { 'x-codex-bbb-primary-used-percent': '99', 'x-codex-bbb-primary-window-minutes': '300', ...codexWeekly }, null, 200);
  const q = a.quota;
  assert.deepEqual(
    { sessionReset: Boolean(a.sessionResetPending), reading: q.unified5h, reset: q.unified5hReset, status: q.unifiedStatus ?? null, end: am.windowEnd(a, 'unified5h'), reason: am.unavailableReason(a) },
    { sessionReset: true, reading: 0.99, reset: null, status: null, end: { at: NOW + 7 * H, inferred: true }, reason: 'quota' },
  );
});

// The session reading is the most spent of the named 5-hour limits, but each
// limit that has drawn anything may still gate past the tightest one's end, so
// a resetless reading is held for the longest of their windows.
test('a Codex resetless session reading is held for the longest window of any limit that has been drawn on', t => {
  const got = {}, want = {};
  /** @type {(limits: [string, number, number][]) => Record<string, string>} */
  const headers = limits => Object.fromEntries(limits.flatMap(([n, m, p]) => [
    [`x-codex-${n}-primary-used-percent`, String(p)], [`x-codex-${n}-primary-window-minutes`, String(m)],
    [`x-codex-${n}-secondary-window-minutes`, '0'], [`x-codex-${n}-limit-name`, n.toUpperCase()]]));
  /** @type {(limits: [string, number, number][]) => any} */
  const probe = limits => normalizeCodexUsagePayload({
    additional_rate_limits: limits.map(([n, m, p]) => ({ metered_feature: `codex_${n}`, limit_name: n.toUpperCase(), rate_limit: { primary_window: { used_percent: p, limit_window_seconds: m * 60 } } })),
  });
  const paths = {
    headers: (/** @type {AccountManager} */ am, /** @type {[string, number, number][]} */ l) => am.updateQuota(0, headers(l), null, 200),
    'usage probe': (/** @type {AccountManager} */ am, /** @type {[string, number, number][]} */ l) => am.applyCodexUsageData(0, probe(l)),
  };
  for (const [path, write] of Object.entries(paths)) {
    for (const [name, limits] of /** @type {[string, [string, number, number][]][]} */ ([
      ['tied', [['aaa', 300, 99], ['bbb', 330, 99]]],
      ['shorter one tighter', [['aaa', 300, 99.5], ['bbb', 330, 99]]],
    ])) {
      for (const order of [limits, [...limits].reverse()]) {
        t.mock.timers.reset();
        t.mock.timers.enable({ apis: ['Date'], now: NOW });
        const am = new AccountManager([{ ...codex, id: 'id-a', maxUsage: { unified5h: 0.9 } }], 0.98, LONG_STALE);
        const a = am.accounts[0];
        write(am, order);
        const at = (/** @type {number} */ ms) => { t.mock.timers.setTime(ms); return am.unavailableReason(a) != null; };
        const row = `${path}, ${name}, ${order.map(l => l[1]).join(' then ')}`;
        got[row] = { before: at(NOW + 330 * MIN - 1), atEnd: at(NOW + 330 * MIN) };
        want[row] = { before: true, atEnd: false };
      }
    }
  }
  assert.deepEqual(got, want);
});

// A probe that states no session window clears the reading and its reset, and
// the next session reading is held for its own window.
test('a Codex session reset does not outlive a probe that states no session window', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([{ ...codex, id: 'id-a' }], 0.98, LONG_STALE);
  const a = am.accounts[0];
  const reset = NOW + 8 * H + 55 * MIN;
  /** @type {(weekly: number, extras: any[]) => any} */
  const probe = (weekly, extras) => normalizeCodexUsagePayload({
    rate_limit: { primary_window: { used_percent: weekly, limit_window_seconds: 10080 * 60, reset_at: (NOW + 5 * DAY) / 1000 } },
    additional_rate_limits: extras,
  });
  /** @type {(slug: string, pct: number, minutes: number, resetAt?: number) => any} */
  const limit = (slug, pct, minutes, resetAt) => ({ metered_feature: `codex_${slug}`, limit_name: slug.toUpperCase(),
    rate_limit: { primary_window: { used_percent: pct, limit_window_seconds: minutes * 60, ...(resetAt ? { reset_at: resetAt / 1000 } : {}) } } });
  am.applyCodexUsageData(0, probe(0, [limit('aaa', 100, 330, reset)]));
  t.mock.timers.setTime(NOW + 26 * MIN);
  am.applyCodexUsageData(0, probe(50, []));
  t.mock.timers.setTime(NOW + 28 * MIN);
  am.applyCodexUsageData(0, probe(50, [limit('aaa', 100, 300), limit('bbb', 97, 300)]));
  const at = (/** @type {number} */ ms) => { t.mock.timers.setTime(ms); return am.unavailableReason(a); };
  const end = NOW + 28 * MIN + 5 * H;
  assert.deepEqual({ before: at(end - 1), atEnd: at(end) }, { before: 'quota', atEnd: null });
});

// A reading of 0% with no reset says no window is running, so on every write
// path a reset stored before it is over, and a spent resetless reading that
// follows is held one window from when it was seen rather than to that reset.
test('a 0% reading with no reset drops a stored reset on every write path', t => {
  const got = {}, want = {};
  /** @type {Record<string, {entry: () => any, field: 'unified5h'|'unified7d', reset: number, first: (am: AccountManager) => void, write: (am: AccountManager, pct: number) => void}>} */
  const cases = {};
  for (const field of /** @type {const} */ (['unified5h', 'unified7d'])) {
    const reset = NOW + (field === 'unified5h' ? 2 * H : 3 * DAY);
    const first = (/** @type {AccountManager} */ am) => am.updateQuota(0, { [`anthropic-ratelimit-unified-${SHORT[field]}-utilization`]: '0.5', [`anthropic-ratelimit-unified-${SHORT[field]}-reset`]: String(reset / 1000) }, null, 200);
    for (const path of Object.keys(resetless)) {
      cases[`${field} via ${path}`] = { entry: () => claude('a'), field, reset, first, write: (am, pct) => resetless[path](am, field, pct) };
    }
  }
  cases['Codex unified7d via headers'] = {
    entry: () => ({ ...codex, id: 'id-a' }), field: 'unified7d', reset: NOW + 3 * DAY,
    first: am => am.updateQuota(0, { 'x-codex-secondary-used-percent': '50', 'x-codex-secondary-window-minutes': '10080', 'x-codex-secondary-reset-at': String((NOW + 3 * DAY) / 1000) }, null, 200),
    write: (am, pct) => am.updateQuota(0, { 'x-codex-secondary-used-percent': String(pct), 'x-codex-secondary-window-minutes': '10080' }, null, 200),
  };
  cases['Codex unified5h via headers'] = {
    entry: () => ({ ...codex, id: 'id-a' }), field: 'unified5h', reset: NOW + 2 * H,
    first: am => am.updateQuota(0, { 'x-codex-primary-used-percent': '50', 'x-codex-primary-window-minutes': '300', 'x-codex-primary-reset-at': String((NOW + 2 * H) / 1000), ...codexWeekly }, null, 200),
    write: (am, pct) => am.updateQuota(0, { 'x-codex-primary-used-percent': String(pct), 'x-codex-primary-window-minutes': '300', ...codexWeekly }, null, 200),
  };
  for (const [name, { entry, field, reset, first, write }] of Object.entries(cases)) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = new AccountManager([entry()], 0.98, LONG_STALE);
    const a = am.accounts[0];
    first(am);
    t.mock.timers.setTime(NOW + MIN);
    write(am, 0);
    t.mock.timers.setTime(NOW + H);
    write(am, 99);
    const end = NOW + H + WINDOW[field];
    const at = (/** @type {number} */ ms) => { t.mock.timers.setTime(ms); return am.unavailableReason(a); };
    got[name] = { pastOldReset: at(reset + MIN), before: at(end - 1), atEnd: at(end) };
    want[name] = { pastOldReset: 'quota', before: 'quota', atEnd: null };
  }
  assert.deepEqual(got, want);
});

// The Codex probe reads 0% with no reset when no window is running, so the
// learned reset belongs to a window that is over: kept, its passing would read
// as a session reset on an idle account.
test('a Codex probe reading 0% with no reset drops a learned reset and raises no session reset', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([{ ...codex, id: 'id-a' }], 0.98, LONG_STALE);
  const a = am.accounts[0];
  am.updateQuota(0, {
    'x-codex-primary-used-percent': '20', 'x-codex-primary-window-minutes': '300', 'x-codex-primary-reset-at': String(Math.floor((NOW + 2 * H) / 1000)),
    'x-codex-secondary-used-percent': '10', 'x-codex-secondary-window-minutes': '10080', 'x-codex-secondary-reset-at': String(Math.floor((NOW + 5 * DAY) / 1000)),
  }, null, 200);
  t.mock.timers.setTime(NOW + MIN);
  am.applyCodexUsageData(0, normalizeCodexUsagePayload({ rate_limit: {
    primary_window: { used_percent: 0, limit_window_seconds: 300 * 60 },
    secondary_window: { used_percent: 0, limit_window_seconds: 10080 * 60 },
  } }));
  const stored = { fiveHour: a.quota.unified5hReset, weekly: a.quota.unified7dReset };
  t.mock.timers.setTime(NOW + 2 * H + 1000);
  const reason = am.unavailableReason(a);
  assert.deepEqual({ stored, reason, reading: a.quota.unified5h, sessionReset: Boolean(a.sessionResetPending) }, {
    stored: { fiveHour: null, weekly: null },
    reason: null,
    reading: 0,
    sessionReset: false,
  });
});

// A reading under every threshold outlives its inferred end. That end has
// passed and dates no window running now, so it is not a deadline sooner than
// another account's real reset.
test('a passed inferred weekly end does not win the session-reset switch', t => {
  const got = {};
  for (const expiry of [false, true]) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = new AccountManager([claude('a'), claude('b')], 0.98, LONG_STALE);
    const [a, b] = am.accounts;
    am.expiryRouting.enabled = expiry;
    Object.assign(a.quota, { unified5h: 0.1, unified5hReset: NOW + 4 * H, unified7d: 0.3, unified7dReset: NOW + 4 * DAY });
    Object.assign(b.quota, { unified5h: 0.99, unified5hReset: NOW + 2 * H, unified5hSeenAt: NOW, unified7d: 0.3, unified7dSeenAt: NOW - 6 * DAY - 23 * H });
    am.currentIndex = 0;
    t.mock.timers.setTime(NOW + 2 * H);
    am.refreshExpiredQuotas();
    got[`expiry routing ${expiry ? 'on' : 'off'}`] = am.accounts[am.currentIndex].name;
  }
  assert.deepEqual(got, { 'expiry routing off': 'a', 'expiry routing on': 'a' });
});

// Expiry pressure prices the same deadline the tiebreak ranks by. For a resetless
// weekly reading that is its window end while it is ahead, and none once it has
// passed.
test('expiry pressure prices a resetless weekly reading by its window end while it is ahead', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([claude('a'), claude('b')], 0.98, LONG_STALE);
  const [a, b] = am.accounts;
  am.expiryRouting.enabled = true;
  Object.assign(a.quota, { unified7d: 0.5, unified7dSeenAt: NOW - 6 * DAY });
  Object.assign(b.quota, { unified7d: 0.5, unified7dSeenAt: NOW - 8 * DAY });
  const [ahead, passed] = am._bandSnapshot([a, b], null, NOW).accounts.map(s => s.resetAt);
  assert.deepEqual({ ahead, passed }, { ahead: NOW + DAY, passed: null });
});

test('the weekly end an account is ranked by is read at the time the caller ranks at', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([claude('a')], 0.98, LONG_STALE);
  weekly(am, 0, '0.5', null);
  const at = (/** @type {number} */ now) => am._governingWeeklyReset(am.accounts[0], TIE_MODEL, now);
  assert.deepEqual([at(NOW + 7 * DAY - 1), at(NOW + 7 * DAY)], [NOW + 7 * DAY, null]);
});

// Where the shared week and a family's scoped window are equally spent, the one
// that ends sooner governs, and a shared reading with no reset has an end too.
const TIE_MODEL = 'claude-opus-5';
const TIE_SPLIT = { switchThreshold: { unified7d: 0.98, unified7dFable: 0.45 } };
const tieFleet = (extra = {}, account = {}) => new AccountManager([claude('a', account), claude('b', account)], 0.98,
  { ...LONG_STALE, expiryRouting: { enabled: true, tolerance: 1, preempt: true }, ...extra });
const weekly = (/** @type {AccountManager} */ am, /** @type {number} */ idx, /** @type {string|null} */ pct, /** @type {number|null} */ reset) => am.updateQuota(idx, {
  ...(pct != null ? { 'anthropic-ratelimit-unified-7d-utilization': pct } : {}),
  ...(reset != null ? { 'anthropic-ratelimit-unified-7d-reset': String(reset / 1000) } : {}),
}, null, 200);

test('an equally spent scoped window does not hide a resetless shared week that ends sooner', t => {
  const got = {}, want = {};
  for (const restarted of [false, true]) {
    for (const distributeSessions of [false, true]) {
      t.mock.timers.reset();
      t.mock.timers.enable({ apis: ['Date'], now: NOW });
      let am = tieFleet({ distributeSessions });
      weekly(am, 0, '0.5', null);
      am.accounts[0].quota.scopedWeekly = { opus: { utilization: 0.5, resetAt: NOW + 9 * DAY } };
      t.mock.timers.setTime(NOW + DAY);
      weekly(am, 1, '0.5', null);
      if (restarted) {
        const saved = roundTrip(am.exportQuotaState());
        am = tieFleet({ distributeSessions });
        am.restoreQuotaState(saved);
      }
      t.mock.timers.setTime(NOW + 5 * DAY);
      const row = `${restarted ? 'restarted' : 'running'}, distribution ${distributeSessions ? 'on' : 'off'}`;
      got[row] = {
        end: am._rankingReset(am.accounts[0], TIE_MODEL),
        band: am._topPressureBand(am.accounts, TIE_MODEL).map((/** @type {any} */ a) => a.name),
        newSession: am.getActiveAccount(null, TIE_MODEL, null, 'session-new')?.name,
        selected: am.selectActiveAccount(null, TIE_MODEL)?.name,
      };
      want[row] = { end: NOW + 7 * DAY, band: ['a'], newSession: 'a', selected: 'a' };
    }
  }
  assert.deepEqual(got, want);
});

test('an equal split between the shared and a scoped window is governed by the known end that comes first', t => {
  const cases = /** @type {const} */ ({
    'scoped sooner': { scoped: 6, at: 5, end: 6, window: 'scoped:opus' },
    'scoped at the same end': { scoped: 7, at: 5, end: 7, window: 'unified7d' },
    'scoped with no reset': { scoped: null, at: 5, end: 7, window: 'unified7d' },
    'the shared end has passed': { scoped: 9, at: 8, end: 9, window: 'scoped:opus' },
    'neither end known': { scoped: null, at: 8, end: null, window: 'scoped:opus' },
  });
  const got = {}, want = {};
  for (const [name, c] of Object.entries(cases)) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = tieFleet();
    const a = am.accounts[0];
    weekly(am, 0, '0.5', null);
    a.quota.scopedWeekly = { opus: { utilization: 0.5, resetAt: c.scoped == null ? null : NOW + c.scoped * DAY } };
    t.mock.timers.setTime(NOW + c.at * DAY);
    got[name] = { end: am._rankingReset(a, TIE_MODEL), window: am._governingWindow(a, TIE_MODEL).window };
    want[name] = { end: c.end == null ? null : NOW + c.end * DAY, window: c.window };
  }
  assert.deepEqual(got, want);
});

// The other account ranks first throughout, so a false rollover would move the
// request onto it.
test('an equal split governed by an inferred end reads as no rollover', t => {
  const got = {}, want = {};
  const pick = (/** @type {AccountManager} */ am) => am.getActiveAccount(null, TIE_MODEL)?.name;

  // The end moves two days with each reading.
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const moving = tieFleet();
  weekly(moving, 1, '0.5', NOW + 5 * DAY);
  moving.setCurrentAccount(0);
  const picks = [], ends = [];
  for (const day of [0, 2, 4]) {
    t.mock.timers.setTime(NOW + day * DAY);
    weekly(moving, 0, '0.5', null);
    moving.accounts[0].quota.scopedWeekly = { opus: { utilization: 0.5, resetAt: NOW + 12 * DAY } };
    picks.push(pick(moving));
    ends.push(moving._rankingReset(moving.accounts[0], TIE_MODEL));
  }
  got.moving = { picks, ends };
  want.moving = { picks: ['a', 'a', 'a'], ends: [NOW + 7 * DAY, NOW + 9 * DAY, NOW + 11 * DAY] };

  // A lower Fable threshold makes the shared reading gate, so a later reset
  // stated alone does not extend it. The scoped window then ends first.
  t.mock.timers.setTime(NOW);
  const aside = tieFleet({}, TIE_SPLIT);
  weekly(aside, 0, '0.5', NOW + 3 * DAY);
  aside.accounts[0].quota.scopedWeekly = { opus: { utilization: 0.5, resetAt: NOW + 8 * DAY } };
  weekly(aside, 1, '0.5', NOW + 5 * DAY);
  const first = [pick(aside), pick(aside)];
  t.mock.timers.setTime(NOW + 2.5 * DAY);
  weekly(aside, 0, null, NOW + 9 * DAY);
  got.aside = { first, stored: aside.accounts[0].quota.unified7dReset, end: aside._rankingReset(aside.accounts[0], TIE_MODEL), after: [pick(aside), pick(aside)] };
  want.aside = { first: ['a', 'a'], stored: NOW + 9 * DAY, end: NOW + 8 * DAY, after: ['a', 'a'] };
  assert.deepEqual(got, want);
});

// A reset stated alone lies past one window of the reading before it and within
// one of the reading after it. It is the same reset, so no window has rolled.
test('a reset stated alone past a reading\'s window reads as no rollover once the next reading is in', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const pick = () => am.getActiveAccount(null, TIE_MODEL)?.name;
  const am = tieFleet();
  weekly(am, 0, '0.5', null);
  t.mock.timers.setTime(NOW + 2.5 * DAY);
  weekly(am, 0, null, NOW + 9 * DAY);
  weekly(am, 1, '0.5', NOW + 5 * DAY);
  am.setCurrentAccount(0);
  const picks = [pick(), pick()];
  t.mock.timers.setTime(NOW + 2.6 * DAY);
  weekly(am, 0, '0.5', null);
  assert.deepEqual([...picks, pick()], ['a', 'a', 'a']);
});

test('taking off a Fable cap after a reset stated alone past the window reads as no rollover', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = tieFleet(STALE);
  am.accounts[0].maxUsage = { unified7dFable: 0.9 };
  for (const idx of [0, 1]) weekly(am, idx, '0.5', NOW + 6 * DAY);
  const fable = (/** @type {number} */ idx, /** @type {string|null} */ used, /** @type {number|null} */ day) => am.updateQuota(idx, {
    ...(used ? { 'anthropic-ratelimit-unified-7d_oi-utilization': used } : {}),
    ...(day ? { 'anthropic-ratelimit-unified-7d_oi-reset': String((NOW + day * DAY) / 1000) } : {}),
  }, 'claude-fable-5', 200);
  fable(0, '0.95', null);
  fable(1, '0.5', 4);
  am.setCurrentAccount(0);
  t.mock.timers.setTime(NOW + 2.5 * DAY);
  fable(0, null, 9);
  const picks = [am.getActiveAccount(null, TIE_MODEL)?.name, am.getActiveAccount(null, TIE_MODEL)?.name];
  t.mock.timers.setTime(NOW + 2.6 * DAY);
  am.accounts[0].maxUsage = undefined;
  picks.push(am.getActiveAccount(null, 'claude-fable-5')?.name);
  assert.deepEqual(picks, ['a', 'a', 'a']);
});

// The reading outlasts the sooner reset, and nothing new was stated as that one
// passed, so neither the current account nor a session leaves for it.
test('a sooner weekly reset stated alone reads as no rollover once it has passed', t => {
  const got = {}, want = {};
  /** @type {[string, number, number, number, number][]} */
  const rows = [['hours', 3, 2, 10 * MIN, 2 * H], ['days', 6, 4, H, 2 * DAY]];
  for (const [name, own, other, statedAt, sooner] of rows) for (const session of [null, 's1']) for (const polled of [false, true]) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = tieFleet({ distributeSessions: session != null });
    const serve = () => {
      if (session) am.beginSession(session);
      const picked = am.getActiveAccount(null, TIE_MODEL, null, session);
      if (session && picked) am.recordSession(session, picked.index, TIE_MODEL);
      if (session) am.endSession(session);
      return picked?.name;
    };
    weekly(am, 0, '0.5', NOW + own * DAY);
    weekly(am, 1, '0.5', NOW + other * DAY);
    am.setCurrentAccount(0);
    t.mock.timers.setTime(NOW + statedAt);
    weekly(am, 0, null, NOW + sooner);
    const picks = [serve(), serve()];
    for (const minute of [-1, 0, 1, 60]) {
      t.mock.timers.setTime(NOW + sooner + minute * MIN);
      if (polled) am.getStatus();
      picks.push(serve());
    }
    const row = `${name}, ${session ? 'session' : 'current account'}${polled ? ', polled' : ''}`;
    got[row] = picks.join(' ');
    want[row] = 'a a a a a a';
  }
  assert.deepEqual(got, want);
});

test('a weekly reading that outlasts a sooner reset is ranked by its own once that has passed, and recorded with the last one stated', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([{ ...claude('a'), id: 'id-a' }], 0.98, LONG_STALE);
  weekly(am, 0, '0.5', NOW + 3 * DAY);
  t.mock.timers.setTime(NOW + MIN);
  weekly(am, 0, null, NOW + DAY);
  am.sampleQuotaSeries();
  const recorded = am.quotaSeries.samples('id-a').at(-1)?.weeklyResetAt;
  const ranks = [DAY - 1, DAY].map(ms => { t.mock.timers.setTime(NOW + ms); return am._rankingReset(am.accounts[0], TIE_MODEL); });
  assert.deepEqual({ recorded, ranks }, { recorded: NOW + DAY, ranks: [NOW + DAY, NOW + 3 * DAY] });
});

test('the account whose stated weekly reset comes first starts, though a later one is past the other reading\'s window', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = tieFleet();
  weekly(am, 0, '0.5', null);
  t.mock.timers.setTime(NOW + 2.5 * DAY);
  weekly(am, 0, null, NOW + 9 * DAY);
  weekly(am, 1, '0.5', NOW + 8 * DAY);
  const ends = ['claude-opus-5', 'claude-fable-5'].map(model => am._rankingReset(am.accounts[0], model));
  assert.deepEqual({ ends, start: am.selectActiveAccount()?.name }, { ends: [NOW + 9 * DAY, NOW + 9 * DAY], start: 'b' });
});

test('the rollover of a spent Fable window moves its requests, though the reading was held only while fresh', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = tieFleet(STALE);
  const fable = (/** @type {number} */ idx, /** @type {string} */ pct, /** @type {number} */ day) => am.updateQuota(idx, {
    'anthropic-ratelimit-unified-7d-utilization': '0.5', 'anthropic-ratelimit-unified-7d-reset': String((NOW + 6 * DAY) / 1000),
    'anthropic-ratelimit-unified-7d_oi-utilization': pct, 'anthropic-ratelimit-unified-7d_oi-reset': String((NOW + day * DAY) / 1000),
  }, 'claude-fable-5', 200);
  fable(0, '0.99', 3);
  fable(1, '0.5', 4);
  am.setCurrentAccount(0);
  const picks = [am.getActiveAccount(null, TIE_MODEL)?.name];
  t.mock.timers.setTime(NOW + 3.1 * DAY);
  fable(0, '0.5', 10);
  picks.push(am.getActiveAccount(null, 'claude-fable-5')?.name);
  assert.deepEqual(picks, ['a', 'b']);
});

// The 5-hour soft margin reads the window the account is in now. A resetless
// reading inside its window end is that window, as keep-warm reads it; one past
// it says nothing about the window running now.
test('the 5-hour soft margin reads a resetless reading while its window end is ahead', async t => {
  const { validateAdaptiveConfig } = await import('../src/adaptive-distribution.js');
  const got = {};
  for (const [row, seenAt] of /** @type {const} */ ([['inside its window', NOW - H], ['past its window', NOW - 6 * H]])) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = new AccountManager([claude('a', { maxUsage: { unified5h: 0.7, unified7d: 0.7 } }), claude('b')], 0.98, {
      ...LONG_STALE,
      distributeSessions: 'adaptive',
      adaptive: validateAdaptiveConfig({ scoring: 'pressure', fiveHourSoftMargin: 0.15 }),
      expiryRouting: { enabled: true, tolerance: 100, preempt: false },
    });
    const [a, b] = am.accounts;
    Object.assign(a.quota, { unified5h: 0.56, unified5hSeenAt: seenAt, unified7d: 0.4, unified7dReset: NOW + 10 * H });
    Object.assign(b.quota, { unified7d: 0.5, unified7dReset: NOW + 40 * H });
    got[row] = am.getActiveAccount(null, 'claude-opus-5', null, 'new-session')?.name;
  }
  assert.deepEqual(got, { 'inside its window': 'b', 'past its window': 'a' });
});

// Adaptive scoring times its window by the same end: a resetless weekly
// reading's window end while it is ahead, for the shared window and for a
// family request it bounds.
test('adaptive scoring times a resetless weekly reading by its window end', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([claude('a')], 0.98, LONG_STALE);
  const a = am.accounts[0];
  Object.assign(a.quota, { unified7d: 0.5, unified7dSeenAt: NOW - DAY, unified7dFable: 0.2, unified7dFableReset: NOW + 3 * DAY });
  assert.deepEqual(
    { shared: am._adaptiveWindow(a, null), fable: am._adaptiveWindow(a, FABLE) },
    {
      shared: { bucket: 'unified7d', utilization: 0.5, resetAt: NOW + 6 * DAY },
      fable: { bucket: 'unified7d', utilization: 0.5, resetAt: NOW + 6 * DAY },
    },
  );
});

// A window whose reset has passed has ended, whether or not a sweep ran before
// the next write, so both orders give one answer.
test('a write after a passed reset answers as it would after a sweep', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const X = 'anthropic-ratelimit-unified-';
  const secs = (/** @type {number} */ ms) => String(ms / 1000);
  /** @type {(w: string, u: number|null, reset: number|null, rejected?: boolean) => (am: AccountManager) => void} */
  const says = (w, u, reset, rejected) => am => am.updateQuota(0, {
    ...(u != null ? { [`${X}${w}-utilization`]: String(u) } : {}),
    ...(reset != null ? { [`${X}${w}-reset`]: secs(reset) } : {}),
    ...(rejected ? { [`${X}status`]: 'rejected', [`${X}${w}-status`]: 'rejected' } : {}),
  }, null, rejected ? 429 : 200);
  /** @type {Record<string, { steps: [number, (am: AccountManager) => void][], write: [number, (am: AccountManager) => void], at: number, want: string|null }>} */
  const rows = {
    'a later week stated alone': {
      steps: [[0, says('7d', 0.5, NOW + 4 * DAY)], [3 * DAY, says('7d', 0.99, null)]],
      write: [4 * DAY + MIN, says('7d', null, NOW + 11 * DAY)], at: 4 * DAY + 2 * MIN, want: null,
    },
    'a later session stated alone': {
      steps: [[0, says('5h', 0.5, NOW + 5 * H)], [4 * H, says('5h', 0.99, null)]],
      write: [5 * H + MIN, says('5h', null, NOW + 10 * H)], at: 5 * H + 2 * MIN, want: null,
    },
    'a fresh reading after a refusal with no end of its own': {
      steps: [[4 * H, says('5h', null, null, true)], [4 * H + MIN, says('5h', 0.5, NOW + 5 * H)]],
      write: [5 * H + MIN, says('5h', 0.01, NOW + 10 * H)], at: 5 * H + 2 * MIN, want: null,
    },
    'a session stated alone after a refusal with no end of its own': {
      steps: [[4 * H, says('5h', null, null, true)], [4 * H + MIN, says('5h', 0, NOW + 5 * H)]],
      write: [5 * H + MIN, says('5h', null, NOW + 10 * H)], at: 5 * H + 2 * MIN, want: null,
    },
    'a spent reading at the very instant of the reset': {
      steps: [[0, says('5h', 0.3, NOW + H)]],
      write: [H, says('5h', 0.99, null)], at: H + MIN, want: 'quota',
    },
  };
  const got = {}, want = {};
  for (const [name, row] of Object.entries(rows)) {
    for (const sweep of [false, true]) {
      t.mock.timers.setTime(NOW);
      const am = new AccountManager([{ ...oauth, id: 'id-a', accountUuid: 'p1', expiresAt: NOW + 60 * DAY }], 0.98, LONG_STALE);
      for (const [at, step] of row.steps) { t.mock.timers.setTime(NOW + at); step(am); }
      t.mock.timers.setTime(NOW + row.write[0]);
      if (sweep) am.sweepExpiredQuotas();
      row.write[1](am);
      t.mock.timers.setTime(NOW + row.at);
      got[`${name}, sweep ${sweep}`] = am.unavailableReason(am.accounts[0]);
      want[`${name}, sweep ${sweep}`] = row.want;
    }
  }
  assert.deepEqual(got, want);
});

// A reset stated alone past the reading's window is a later window's, so the
// reading ends at its own end however late the first sweep after it runs.
test('a late sweep ends a reading at its window end, not at a later window\'s reset', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([{ ...oauth, id: 'id-a', accountUuid: 'p1', expiresAt: NOW + 60 * DAY }], 0.98, LONG_STALE);
  const a = am.accounts[0];
  Object.assign(a.quota, {
    unified5h: 0.99, unified5hSeenAt: NOW, unified5hReset: NOW + 6 * H,
    resetMarks: { unified5h: { own: null, ownAt: null, high: NOW + 6 * H } },
  });
  t.mock.timers.setTime(NOW + 6 * H);
  am.sweepExpiredQuotas();
  assert.deepEqual({ reading: a.quota.unified5h, sessionReset: Boolean(a.sessionResetPending) }, { reading: null, sessionReset: false });
});

test('a stamp saved in seconds restores as unknown, so its reading is held from the restart', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([{ ...oauth, id: 'id-a', accountUuid: 'p1', expiresAt: NOW + 60 * DAY }], 0.98, LONG_STALE);
  const a = am.accounts[0];
  am.restoreQuotaState([{ id: 'id-a', accountUuid: 'p1', quota: { unified5h: 0.99, unified5hSeenAt: NOW / 1000 } }]);
  const reasons = [NOW, NOW + 5 * H - 1, NOW + 5 * H].map(at => { t.mock.timers.setTime(at); return am.unavailableReason(a); });
  assert.deepEqual(reasons, ['quota', 'quota', null]);
});

test('a refusal that goes stale is no session reset', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([claude('a')], 0.98, STALE);
  am.updateQuota(0, { 'anthropic-ratelimit-unified-status': 'rejected' }, null, 429);
  t.mock.timers.setTime(NOW + STALE_MS);
  am.updateQuota(0, { 'anthropic-ratelimit-unified-5h-utilization': '0.1' }, null, 200);
  const a = am.accounts[0];
  assert.deepEqual({ status: a.quota.unifiedStatus, sessionReset: Boolean(a.sessionResetPending) }, { status: null, sessionReset: false });
});

test('status shows the reset stated last for a window with no reading', t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([claude('a')], 0.98, STALE);
  for (const days of [3, 1]) am.updateQuota(0, { 'anthropic-ratelimit-unified-7d-reset': String((NOW + days * DAY) / 1000) }, null, 200);
  assert.equal(am.getStatus().accounts[0].quota.unified7dReset, NOW + DAY);
});
