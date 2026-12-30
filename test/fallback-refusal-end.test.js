// With every account out, the fallback serves one whose own refusal has ended
// by a reset. These pin which resets end a refusal: another window's, or one
// from before the refusal, leaves the account refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { retryWait } from '../src/server.js';
import { NOW, DAY, oauth } from '../test-helpers/quota-table.js';

const MIN = 60_000;
const H = 60 * MIN;
const LONG_STALE = { familyStaleMs: 30 * DAY, statusStaleMs: 30 * DAY };
const X = 'anthropic-ratelimit-unified-';
const secs = (/** @type {number} */ ms) => String(ms / 1000);

/** @param {any} t @param {Record<string, any>} [quota] @param {{ familyStaleMs: number, statusStaleMs: number }} [stale] */
function oneAccount(t, quota = {}, stale = LONG_STALE) {
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const am = new AccountManager([{ ...oauth, name: 'a', id: 'id-a', accountUuid: 'p-a', expiresAt: NOW + 60 * DAY }], 0.98, stale);
  Object.assign(am.accounts[0].quota, quota);
  return am;
}
/** A 429 rejecting `windows`, each with the reset given for it. @param {AccountManager} am @param {Record<string, number|null>} windows */
function reject(am, windows) {
  /** @type {Record<string, string>} */
  const headers = { [`${X}status`]: 'rejected' };
  for (const [w, reset] of Object.entries(windows)) {
    headers[`${X}${w}-status`] = 'rejected';
    if (reset) headers[`${X}${w}-reset`] = secs(reset);
  }
  am.updateQuota(0, headers, null, 429);
}
/** @param {AccountManager} am @param {string} w @param {number} reset */
const loneReset = (am, w, reset) => am.updateQuota(0, { [`${X}${w}-reset`]: secs(reset) }, null, 200);
/** The fallback's pick, with the exhausted-fleet probe's turn spent. @param {any} t @param {AccountManager} am @param {number} at */
function pick(t, am, at) {
  t.mock.timers.setTime(at);
  am._nextProbeAt = at + DAY;
  return am.getActiveAccount()?.name ?? null;
}

test('the fallback does not serve a refused account on a passed reset of another window', t => {
  const am = oneAccount(t);
  loneReset(am, '5h', NOW + MIN);
  t.mock.timers.setTime(NOW + 2 * MIN);
  reject(am, { '7d': null });
  assert.deepEqual({ picked: pick(t, am, NOW + 5 * MIN), reason: am.unavailableReason(am.accounts[0]) },
    { picked: null, reason: 'upstream-rejected' });
});

// A reading that gates nothing outlives its inferred end, so that end says
// nothing about the account.
test('the fallback does not serve a refused account on a passed inferred end', t => {
  const am = oneAccount(t);
  am.updateQuota(0, { [`${X}5h-utilization`]: '0.3' }, null, 200);
  t.mock.timers.setTime(NOW + 4 * H);
  reject(am, { '5h': null });
  assert.equal(pick(t, am, NOW + 5 * H + MIN), null);
});

test('on a plan with no session window a passed 5-hour reset does not let the fallback serve a refused account', t => {
  const am = oneAccount(t, { sessionWindowStated: false });
  reject(am, {});
  loneReset(am, '5h', NOW + 2 * MIN);
  assert.equal(pick(t, am, NOW + 3 * MIN), null);
});

test('the fallback serves an account once the reset its own refusal stated has passed', t => {
  const am = oneAccount(t);
  reject(am, { '5h': NOW + H });
  assert.deepEqual([pick(t, am, NOW + H - 1), pick(t, am, NOW + H)], [null, 'a']);
});

test('the fallback does not serve an account that cannot serve the advisor while another can', t => {
  const FABLE = 'claude-fable-5';
  /** @param {boolean} bothSpent  whether b's advisor window is spent too */
  const picked = bothSpent => {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = new AccountManager(['a', 'b'].map(name => ({ ...oauth, name, id: `id-${name}`, accountUuid: `p-${name}`, expiresAt: NOW + 60 * DAY })),
      0.98, { ...LONG_STALE, statusStaleMs: 30 * MIN });
    const spent = { [`${X}7d_oi-utilization`]: '1', [`${X}7d_oi-reset`]: secs(NOW + 25 * MIN) };
    am.updateQuota(0, { [`${X}5h-utilization`]: '0.2', [`${X}5h-reset`]: secs(NOW + 25 * MIN), ...spent }, FABLE, 200);
    if (bothSpent) am.updateQuota(1, spent, FABLE, 200);
    t.mock.timers.setTime(NOW + MIN);
    for (const i of [0, 1]) {
      am.updateQuota(i, { [`${X}status`]: rejected, [`${X}7d-status`]: rejected, [`${X}7d-reset`]: secs(NOW + (5 + i) * MIN) }, null, 429);
      am.markRateLimited(i, 60);
    }
    t.mock.timers.setTime(NOW + 7 * MIN);
    am._nextProbeAt = NOW + DAY;
    return am.getActiveAccount(null, 'claude-opus-4-8', FABLE)?.name ?? null;
  };
  assert.deepEqual({ one: picked(false), both: picked(true) }, { one: 'b', both: 'a' });
});

test('a refusal naming no window ends at the first shared window to reset', t => {
  const am = oneAccount(t);
  reject(am, {});
  loneReset(am, '7d', NOW + 2 * H);
  loneReset(am, '5h', NOW + H);
  assert.deepEqual([pick(t, am, NOW + H - 1), pick(t, am, NOW + H)], [null, 'a']);
});

test('a refusal naming both windows ends at the later one, once both are known', t => {
  const am = oneAccount(t);
  am.updateQuota(0, {
    [`${X}status`]: 'rejected', [`${X}5h-status`]: 'rejected', [`${X}7d-status`]: 'rejected',
    [`${X}5h-utilization`]: '1', [`${X}5h-reset`]: secs(NOW + 10 * MIN),
  }, null, 429);
  const unknown = pick(t, am, NOW + 12 * MIN);
  loneReset(am, '7d', NOW + 20 * MIN);
  assert.deepEqual([unknown, pick(t, am, NOW + 20 * MIN - 1), pick(t, am, NOW + 20 * MIN)], [null, null, 'a']);
});

test('a refusal stating an end for both windows ends at the later one', t => {
  const am = oneAccount(t);
  reject(am, { '5h': NOW + H, '7d': NOW + 72 * H });
  assert.deepEqual([pick(t, am, NOW + H), pick(t, am, NOW + 72 * H - 1), pick(t, am, NOW + 72 * H)], [null, null, 'a']);
});

test('the order of the two windows does not change when a refusal of both ends', t => {
  const am = oneAccount(t);
  reject(am, { '5h': NOW + 20 * MIN, '7d': NOW + 10 * MIN });
  assert.deepEqual([pick(t, am, NOW + 20 * MIN - 1), pick(t, am, NOW + 20 * MIN)], [null, 'a']);
});

test('a refusal naming both windows does not end at the only end it stated', t => {
  const am = oneAccount(t);
  reject(am, { '5h': NOW + 5 * MIN, '7d': null });
  assert.equal(pick(t, am, NOW + 6 * MIN), null);
});

test('with a long staleness a refusal ends at a stated reset more than one window after it', t => {
  const am = oneAccount(t, {}, { ...LONG_STALE, statusStaleMs: DAY });
  reject(am, { '5h': null });
  t.mock.timers.setTime(NOW + 100 * MIN);
  loneReset(am, '5h', NOW + 360 * MIN);
  assert.deepEqual([pick(t, am, NOW + 360 * MIN - 1), pick(t, am, NOW + 360 * MIN)], [null, 'a']);
});

// A passed reset stated after the refusal disputes the window's stored reset,
// which dates readings. The refusal keeps the end it was given.
test('a disputed stored reset leaves a refusal its own end', t => {
  const am = oneAccount(t, {}, { ...LONG_STALE, statusStaleMs: 30 * MIN });
  reject(am, { '5h': NOW + 15 * MIN });
  t.mock.timers.setTime(NOW + 5 * MIN);
  loneReset(am, '5h', NOW + 3 * MIN);
  assert.deepEqual([pick(t, am, NOW + 15 * MIN - 1), pick(t, am, NOW + 15 * MIN)], [null, 'a']);
});

test('the sweep ends no refusal at a disputed reset', t => {
  const am = oneAccount(t, {}, { ...LONG_STALE, statusStaleMs: 30 * MIN });
  am.updateQuota(0, { [`${X}7d-utilization`]: '0.3', [`${X}7d-reset`]: secs(NOW + 2 * H) }, null, 200);
  t.mock.timers.setTime(NOW + H);
  loneReset(am, '7d', NOW + 30 * MIN);
  t.mock.timers.setTime(NOW + 105 * MIN);
  reject(am, { '7d': null });
  const reason = (/** @type {number} */ at) => { t.mock.timers.setTime(at); return am.unavailableReason(am.accounts[0]); };
  assert.deepEqual([reason(NOW + 2 * H), reason(NOW + 135 * MIN - 1), reason(NOW + 135 * MIN)], ['upstream-rejected', 'upstream-rejected', null]);
});

test('the line for an expired rate limit names the inferred end of a resetless reading', t => {
  const am = oneAccount(t, { unified5h: 0.99, unified5hSeenAt: NOW });
  Object.assign(am.accounts[0], { status: 'throttled', rateLimitedUntil: NOW + H, throttledAt: NOW });
  t.mock.timers.setTime(NOW + H);
  /** @type {string[]} */
  const lines = [];
  t.mock.method(console, 'log', (/** @type {string} */ line) => { lines.push(line); });
  am.unavailableReason(am.accounts[0]);
  assert.deepEqual(lines, [`[TeamClaude] Account "a" rate limit expired, marking active (still barred by its unified5h quota until ${new Date(NOW + 5 * H).toISOString()})`]);
});

// A refusal has its own end, so no change to a window's reading or stored reset
// moves it earlier or removes it.
const SHORT_STALE = { ...LONG_STALE, statusStaleMs: 30 * MIN };
/** The account's unavailable reason at each time, in order. @param {any} t @param {AccountManager} am @param {number[]} times */
const reasons = (t, am, times) => times.map(at => { t.mock.timers.setTime(at); return am.unavailableReason(am.accounts[0]); });
const REFUSED = 'upstream-rejected';

test('a resetless reading ending does not end a refusal with its own end', t => {
  const am = oneAccount(t, {}, SHORT_STALE);
  am.updateQuota(0, { [`${X}5h-utilization`]: '0.5' }, null, 200);
  t.mock.timers.setTime(NOW + 290 * MIN);
  reject(am, { '5h': NOW + 299 * MIN });
  t.mock.timers.setTime(NOW + 295 * MIN);
  loneReset(am, '5h', NOW + 319 * MIN);
  am.accounts[0].maxUsage = 0.4;
  const got = [NOW + 5 * H, NOW + 319 * MIN - 1, NOW + 319 * MIN].map(at => [reasons(t, am, [at])[0] != null, am.accounts[0].quota.unifiedStatus]);
  assert.deepEqual(got, [[true, 'rejected'], [true, 'rejected'], [false, null]]);
});

test('a resetless reading of another window does not end a refusal naming none', t => {
  const am = oneAccount(t, {}, SHORT_STALE);
  am.updateQuota(0, { [`${X}5h-utilization`]: '0.1', [`${X}7d-utilization`]: '0.9' }, null, 200);
  am.accounts[0].maxUsage = 0.8;
  t.mock.timers.setTime(NOW + 7 * DAY - 10 * MIN);
  am.updateQuota(0, { [`${X}status`]: 'rejected', [`${X}5h-reset`]: secs(NOW + 7 * DAY + 10 * MIN) }, null, 429);
  assert.deepEqual(reasons(t, am, [NOW + 7 * DAY, NOW + 7 * DAY + 10 * MIN - 1, NOW + 7 * DAY + 10 * MIN]), [REFUSED, REFUSED, null]);
});

test('a 0% reading with no reset leaves a refusal its end', t => {
  const am = oneAccount(t, {}, SHORT_STALE);
  reject(am, { '5h': NOW + 5 * MIN });
  t.mock.timers.setTime(NOW + MIN);
  am.applyUsageData(0, { fiveHour: { utilization: 0, resetAt: null } });
  assert.deepEqual(reasons(t, am, [NOW + 5 * MIN - 1, NOW + 5 * MIN]), [REFUSED, null]);
});

test('a passed reset stated alone after a 0% reading leaves a refusal its end', t => {
  const am = oneAccount(t, {}, SHORT_STALE);
  reject(am, { '5h': NOW + 20 * MIN });
  t.mock.timers.setTime(NOW + 5 * MIN);
  am.applyUsageData(0, { fiveHour: { utilization: 0, resetAt: null } });
  t.mock.timers.setTime(NOW + 6 * MIN);
  loneReset(am, '5h', NOW + 3 * MIN);
  assert.deepEqual(reasons(t, am, [NOW + 7 * MIN, NOW + 20 * MIN]), [REFUSED, null]);
});

test('a later reset stated alone does not extend a refusal that is over', t => {
  const am = oneAccount(t, {}, SHORT_STALE);
  reject(am, { '5h': NOW + 5 * MIN });
  t.mock.timers.setTime(NOW + 6 * MIN);
  loneReset(am, '5h', NOW + 20 * MIN);
  assert.equal(pick(t, am, NOW + 7 * MIN), 'a');
});

test('a refusal ends at a passed reset that the next one replaces', t => {
  const am = oneAccount(t, {}, SHORT_STALE);
  reject(am, { '5h': null });
  loneReset(am, '5h', NOW + 5 * MIN);
  t.mock.timers.setTime(NOW + 6 * MIN);
  loneReset(am, '5h', NOW + 20 * MIN);
  assert.equal(pick(t, am, NOW + 7 * MIN), 'a');
});

test('a refusal keeps its session end once the plan states no session window', t => {
  const am = oneAccount(t);
  am.updateQuota(0, { [`${X}status`]: 'rejected', [`${X}5h-utilization`]: '0.3', [`${X}5h-reset`]: secs(NOW + H) }, null, 429);
  t.mock.timers.setTime(NOW + MIN);
  am.updateQuota(0, { [`${X}7d-utilization`]: '0.1' }, null, 200);
  assert.deepEqual([am.accounts[0].quota.sessionWindowStated, ...reasons(t, am, [NOW + H - 1, NOW + H])], [false, REFUSED, null]);
});

// Read before its end, the refusal is held no longer than it takes to go stale.
test("a reading with the next window's reset does not end a refusal still ahead of its end", t => {
  /** @type {Record<string, any>} */
  const got = {};
  for (const [name, readAt] of /** @type {const} */ ([['before the end', 4 * MIN], ['after the end', 6 * MIN]])) {
    const am = oneAccount(t, {}, SHORT_STALE);
    reject(am, { '5h': NOW + 5 * MIN });
    t.mock.timers.setTime(NOW + readAt);
    am.applyUsageData(0, { fiveHour: { utilization: 0.01, resetAt: NOW + 5 * H } });
    got[name] = reasons(t, am, [NOW + Math.max(5 * MIN, readAt), NOW + 30 * MIN]);
  }
  assert.deepEqual(got, { 'before the end': [REFUSED, null], 'after the end': [null, null] });
});

test('a second refusal moves the end later and never sooner', t => {
  /** @type {Record<string, any>} */
  const got = {};
  for (const [name, second] of /** @type {[string, number|null][]} */ ([['later', NOW + 20 * MIN], ['sooner', NOW + 5 * MIN], ['unstated', null]])) {
    const am = oneAccount(t, {}, SHORT_STALE);
    reject(am, { '5h': NOW + 10 * MIN });
    t.mock.timers.setTime(NOW + MIN);
    reject(am, { '5h': second });
    got[name] = [NOW + 10 * MIN - 1, NOW + 10 * MIN, NOW + 20 * MIN].map(at => pick(t, am, at));
  }
  assert.deepEqual(got, { later: [null, null, 'a'], sooner: [null, 'a', 'a'], unstated: [null, 'a', 'a'] });
});

/** @typedef {{ status?: string, read?: number, reset?: number|null }} Said  what a response says of one window */
/** A response with an overall rejection, saying `windows` of each window. @param {AccountManager} am @param {Record<string, Said>} windows @param {number} [status] */
function refuse(am, windows, status = 429) {
  /** @type {Record<string, string>} */
  const headers = { [`${X}status`]: 'rejected' };
  for (const [w, { status, read, reset }] of Object.entries(windows)) {
    if (status) headers[`${X}${w}-status`] = status;
    if (read != null) headers[`${X}${w}-utilization`] = String(read);
    if (reset) headers[`${X}${w}-reset`] = secs(reset);
  }
  am.updateQuota(0, headers, null, status);
}
const rejected = 'rejected';

// Two refusals whose ends differ: each row's second one says nothing that ends
// the first, unless its name says so. `ends` is when the account comes back.
test('a new refusal ends no sooner than the one it replaces, unless that one is over or its window allowed', t => {
  const at = (/** @type {number} */ min) => NOW + min * MIN;
  /** @type {Record<string, { steps: [number, Record<string, Said>][], ends: number }>} */
  const rows = {
    'the other window named, no reading': {
      steps: [[0, { '5h': { status: rejected, reset: at(20) } }], [0.25, { '7d': { status: rejected, reset: at(5) } }]], ends: 20,
    },
    'the other window named, with readings': {
      steps: [[0, { '7d': { status: rejected, read: 0.5, reset: at(20) } }], [1, { '5h': { status: rejected, read: 0.5, reset: at(6) } }]], ends: 20,
    },
    'no window named after a weekly refusal': {
      steps: [[0, { '5h': { read: 0.2, reset: at(10) }, '7d': { status: rejected, read: 0.4, reset: at(25) } }], [1, { '7d': { read: 0.4, reset: at(25) } }]], ends: 25,
    },
    'one of two refused windows named again, sooner': {
      steps: [[0, { '5h': { status: rejected, reset: at(20) }, '7d': { status: rejected, reset: at(10) } }], [1, { '7d': { status: rejected, reset: at(5) } }]], ends: 20,
    },
    'one end of two unknown': {
      steps: [[0, { '5h': { status: rejected, reset: at(20) }, '7d': { status: rejected } }], [1, { '7d': { status: rejected, reset: at(5) } }]], ends: 20,
    },
    'the refused window said allowed': {
      steps: [[0, { '5h': { status: rejected, reset: at(20) } }], [1, { '5h': { status: 'allowed' }, '7d': { status: rejected, reset: at(5) } }]], ends: 5,
    },
    'one of two refused windows said allowed': {
      steps: [[0, { '5h': { status: rejected, reset: at(20) }, '7d': { status: rejected, reset: at(10) } }], [1, { '5h': { status: 'allowed' }, '7d': { status: rejected, reset: at(5) } }]], ends: 10,
    },
    'after a refusal naming none that is over, a named one': {
      steps: [[0, { '5h': { read: 0.1, reset: at(0.25) }, '7d': { read: 0.1, reset: at(20) } }], [0.35, { '7d': { status: rejected, read: 0.2, reset: at(10) } }]], ends: 10,
    },
    'after a refusal gone stale before its end': {
      steps: [[0, { '5h': { status: rejected, reset: at(50) } }], [40, { '7d': { status: rejected, reset: at(45) } }]], ends: 45,
    },
    'after a refusal naming none that is over, another naming none': {
      steps: [[0, { '5h': { reset: at(25) }, '7d': { reset: at(4) } }], [5, { '5h': { reset: at(7) }, '7d': { reset: at(10084) } }]], ends: 25,
    },
  };
  /** @type {Record<string, any>} */
  const got = {};
  /** @type {Record<string, any>} */
  const want = {};
  for (const [name, { steps, ends }] of Object.entries(rows)) {
    for (const restarted of [false, true]) {
      let am = oneAccount(t, {}, SHORT_STALE);
      for (const [min, windows] of steps) {
        t.mock.timers.setTime(at(min));
        refuse(am, windows);
        if (!restarted) continue;
        const saved = JSON.parse(JSON.stringify(am.exportQuotaState()));
        am = oneAccount(t, {}, SHORT_STALE);
        t.mock.timers.setTime(at(min));
        am.restoreQuotaState(saved);
      }
      const row = restarted ? `${name}, restarted` : name;
      got[row] = [at(ends) - 1, at(ends)].map(when => pick(t, am, when));
      want[row] = [null, 'a'];
    }
  }
  assert.deepEqual(got, want);
});

// Each window still refused holds the account, whichever refusal named it.
test('a refusal of one window leaves the other window refused until its own end', t => {
  const at = (/** @type {number} */ min) => NOW + min * MIN;
  /** @type {Record<string, { steps: [number, (am: AccountManager) => void][], ends: number }>} */
  const rows = {
    'the other window, sooner': { steps: [[0, am => reject(am, { '5h': at(20) })], [0.25, am => reject(am, { '7d': at(5) })]], ends: 20 },
    'one of two again, sooner': { steps: [[0, am => reject(am, { '5h': at(20), '7d': at(10) })], [1, am => reject(am, { '7d': at(5) })]], ends: 20 },
    'one of two again, its first end unknown': { steps: [[0, am => reject(am, { '5h': at(20), '7d': null })], [1, am => reject(am, { '7d': at(5) })]], ends: 20 },
    'the other window, its end stated by a third refusal': { steps: [
      [0, am => reject(am, { '5h': at(20) })], [1, am => reject(am, { '7d': null })], [5, am => reject(am, { '7d': at(10) })],
    ], ends: 20 },
    'the other window, its end stated alone': { steps: [
      [0, am => reject(am, { '5h': at(20) })], [1, am => reject(am, { '7d': null })], [2, am => loneReset(am, '7d', at(10))],
    ], ends: 20 },
    'the other window, with the end of the first': { steps: [
      [0, am => reject(am, { '5h': null })], [1, am => refuse(am, { '7d': { status: rejected, reset: at(5) }, '5h': { reset: at(8) } })],
    ], ends: 8 },
    'a refusal naming none': { steps: [[0, am => reject(am, { '7d': at(25) })], [1, am => refuse(am, { '5h': { reset: at(3) } })]], ends: 25 },
  };
  /** @type {Record<string, any>} */
  const got = {};
  /** @type {Record<string, any>} */
  const want = {};
  for (const [name, { steps, ends }] of Object.entries(rows)) {
    for (const restarted of [false, true]) {
      let am = oneAccount(t, {}, SHORT_STALE);
      for (const [min, step] of steps) {
        t.mock.timers.setTime(at(min));
        step(am);
        if (!restarted) continue;
        const saved = JSON.parse(JSON.stringify(am.exportQuotaState()));
        am = oneAccount(t, {}, SHORT_STALE);
        t.mock.timers.setTime(at(min));
        am.restoreQuotaState(saved);
      }
      const row = restarted ? `${name}, restarted` : name;
      got[row] = [at(ends) - 1, at(ends)].map(when => pick(t, am, when));
      want[row] = [null, 'a'];
    }
  }
  assert.deepEqual(got, want);
});

// One naming no window ends with the window whose reset is first, so that window
// is the one still refused when the next refusal comes.
test('a refusal naming none, and one after it, hold the account until the stated end of the first', t => {
  const at = (/** @type {number} */ min) => NOW + min * MIN;
  /** @type {Record<string, [number, Record<string, Said>][]>} */
  const rows = {};
  for (const [first, second] of [['5h', '7d'], ['7d', '5h']]) {
    rows[`${first}, then ${second} refused`] = [[0, { [first]: { reset: at(20) } }], [1, { [second]: { status: rejected, reset: at(5) } }]];
    rows[`${first}, then ${second} and none named`] = [[0, { [first]: { reset: at(20) } }], [1, { [second]: { reset: at(5) } }]];
    rows[`${first}, restated sooner`] = [[0, { [first]: { reset: at(20) } }], [1, { [first]: { reset: at(5) } }]];
  }
  /** @type {Record<string, any>} */
  const got = {};
  /** @type {Record<string, any>} */
  const want = {};
  for (const [name, steps] of Object.entries(rows)) {
    for (const restarted of [false, true]) {
      let am = oneAccount(t, {}, SHORT_STALE);
      for (const [min, windows] of steps) {
        t.mock.timers.setTime(at(min));
        refuse(am, windows);
        if (!restarted) continue;
        const saved = JSON.parse(JSON.stringify(am.exportQuotaState()));
        am = oneAccount(t, {}, SHORT_STALE);
        t.mock.timers.setTime(at(min));
        am.restoreQuotaState(saved);
      }
      const row = restarted ? `${name}, restarted` : name;
      got[row] = [at(20) - 1, at(20)].map(when => pick(t, am, when));
      want[row] = [null, 'a'];
    }
  }
  assert.deepEqual(got, want);
});

// A refusal naming no window is about the one whose reset its response states
// first, or where it states none, the one whose stored reset is first. Neither a
// reset stated elsewhere nor a later refusal of the other window ends it.
test('a refusal naming none holds the account beside what is said of the other window', t => {
  const at = (/** @type {number} */ min) => NOW + min * MIN;
  /** @type {Record<string, any>} */
  const got = {};
  /** @type {Record<string, any>} */
  const want = {};
  for (const [stated, other] of [['5h', '7d'], ['7d', '5h']]) {
    const none = (/** @type {AccountManager} */ am) => refuse(am, { [stated]: { reset: at(20) } });
    const nothing = (/** @type {AccountManager} */ am) => refuse(am, {});
    const alone = (/** @type {AccountManager} */ am) => loneReset(am, stated, at(20));
    /** @type {Record<string, [((am: AccountManager) => void)[], number]>} */
    const rows = {
      'the other stated alone after it': [[none, am => loneReset(am, other, at(15))], 20],
      'the other stated alone before it': [[am => loneReset(am, other, at(15)), none], 20],
      'the other refused before it, sooner': [[am => reject(am, { [other]: at(10) }), none], 20],
      'the other refused before it, later': [[am => reject(am, { [other]: at(25) }), none], 25],
      'its reset stated alone after it, then the other refused': [[nothing, alone, am => reject(am, { [other]: at(8) })], 20],
      'its reset stated alone before it, then the other refused': [[alone, nothing, am => reject(am, { [other]: at(8) })], 20],
      'then one stating both resets': [[
        am => loneReset(am, stated, at(8)), am => refuse(am, { [other]: { reset: at(8) } }), am => refuse(am, { [stated]: { reset: at(20) }, [other]: { reset: at(12) } }),
      ], 12],
    };
    for (const [name, [steps, ends]] of Object.entries(rows)) {
      for (const restarted of [false, true]) {
        for (const polled of [false, true]) {
          let am = oneAccount(t, {}, SHORT_STALE);
          for (const [i, step] of steps.entries()) {
            t.mock.timers.setTime(at(i + 1));
            step(am);
            if (polled) am.unavailableReason(am.accounts[0]);
            if (!restarted) continue;
            const saved = JSON.parse(JSON.stringify(am.exportQuotaState()));
            am = oneAccount(t, {}, SHORT_STALE);
            t.mock.timers.setTime(at(i + 1));
            am.restoreQuotaState(saved);
          }
          for (let min = steps.length + 1; polled && min < ends; min++) {
            t.mock.timers.setTime(at(min));
            am.unavailableReason(am.accounts[0]);
          }
          const row = `${stated} stated, ${name}${restarted ? ', restarted' : ''}${polled ? ', polled' : ''}`;
          got[row] = [at(ends) - 1, at(ends)].map(when => pick(t, am, when));
          want[row] = [null, 'a'];
        }
      }
    }
  }
  assert.deepEqual(got, want);
});

// Each row holds a session reading with no reset, spent unless said otherwise,
// so its window end is inferred, then a refusal. One with an unknown end can
// hold until it goes stale at 30 minutes, so a window that resets sooner is not
// the wait.
test('the stated wait is the end of the refusal, and none that an unknown end can outlast', t => {
  /** @type {Record<string, any>} */
  const got = {};
  /** @type {Record<string, [number, Record<string, number|null>, number?]>} */
  const rows = {
    'the session reading ends first': [NOW + 5 * MIN, { '5h': null, '7d': NOW + 20 * MIN }],
    'the session alone': [NOW + 5 * MIN, { '5h': null }],
    'a session reading that holds nothing': [NOW + 5 * MIN, { '5h': null, '7d': NOW + 20 * MIN }, 0.5],
    'the weekly end unknown': [NOW + 5 * MIN, { '5h': null, '7d': null }],
    'the weekly end unknown, the session stated': [NOW + 5 * MIN, { '5h': NOW + 6 * MIN, '7d': null }],
    'the weekly end unknown, the session later than stale': [NOW + 4 * H, { '5h': null, '7d': null }],
  };
  for (const [name, [sessionEnd, windows, read = 0.99]] of Object.entries(rows)) {
    const am = oneAccount(t, {}, SHORT_STALE);
    t.mock.timers.setTime(sessionEnd - 5 * H);
    am.updateQuota(0, { [`${X}5h-utilization`]: String(read) }, null, 200);
    t.mock.timers.setTime(NOW);
    reject(am, windows);
    t.mock.timers.setTime(NOW + MIN);
    const { resetAt, window } = retryWait(am, am.accounts);
    got[name] = [resetAt, window];
  }
  assert.deepEqual(got, {
    'the session reading ends first': [null, null],
    'the session alone': [null, null],
    'a session reading that holds nothing': [null, null],
    'the weekly end unknown': [null, null],
    'the weekly end unknown, the session stated': [null, null],
    'the weekly end unknown, the session later than stale': [NOW + 4 * H, 'five_hour'],
  });
});

// Nothing said the second refusal ends with the first, so it holds until it
// goes stale, 30 minutes after it was seen, and that is not stated as a reset.
// Once its own end is stated, both windows end at their resets.
test('a refusal of unknown end that follows another holds until it goes stale or its end is stated', t => {
  const at = (/** @type {number} */ min) => NOW + min * MIN;
  /** @type {Record<string, any>} */
  const got = {};
  /** @type {Record<string, any>} */
  const want = {};
  for (const [first, second] of [['5h', '7d'], ['7d', '5h']]) {
    /** @type {Record<string, [[number, (am: AccountManager) => void][], number]>} */
    const rows = {
      'alone': [[], 31],
      'then one with a sooner end': [[[5, am => reject(am, { [second]: at(10) })]], 20],
      'then a sooner reset alone': [[[2, am => loneReset(am, second, at(10))]], 20],
      'then a later reset alone': [[[2, am => loneReset(am, second, at(40))]], 31],
    };
    for (const [name, [after, ends]] of Object.entries(rows)) {
      for (const restarted of [false, true]) {
        let am = oneAccount(t, {}, SHORT_STALE);
        /** @type {[number, (am: AccountManager) => void][]} */
        const steps = [[0, a => reject(a, { [first]: at(20) })], [1, a => reject(a, { [second]: null })], ...after];
        for (const [min, step] of steps) {
          t.mock.timers.setTime(at(min));
          step(am);
          if (!restarted) continue;
          const saved = JSON.parse(JSON.stringify(am.exportQuotaState()));
          am = oneAccount(t, {}, SHORT_STALE);
          t.mock.timers.setTime(at(min));
          am.restoreQuotaState(saved);
        }
        t.mock.timers.setTime(at(6));
        const { resetAt, window } = retryWait(am, am.accounts);
        const row = `${first} then ${second}, ${name}${restarted ? ', restarted' : ''}`;
        got[row] = [resetAt, window, pick(t, am, at(20) - 1), pick(t, am, at(ends) - 1), pick(t, am, at(ends))];
        // A window known to end later than that still states the staleness time.
        const stated = ends === 20;
        want[row] = [stated || name === 'then a later reset alone' ? at(ends) : null, stated ? (first === '5h' ? 'five_hour' : 'seven_day') : null, null, null, 'a'];
      }
    }
  }
  assert.deepEqual(got, want);
});

// The first refusal can hold until it goes stale, 30 minutes after the later
// one, which was seen with it in force. Only a statement about its own window
// ends it sooner.
test('a refusal of unknown end is not cut short by the one that replaces it', t => {
  const at = (/** @type {number} */ min) => NOW + min * MIN;
  /** @type {Record<string, any>} */
  const got = {};
  /** @type {Record<string, any>} */
  const want = {};
  for (const [first, second] of [['5h', '7d'], ['7d', '5h']]) {
    const sooner = { [second]: { status: rejected, reset: at(5) } };
    /** @type {Record<string, [Record<string, Said>, Record<string, Said>, number]>} */
    const rows = {
      'sooner': [{ [first]: { status: rejected } }, sooner, 31],
      'sooner, one of the first two known': [{ [first]: { status: rejected }, [second]: { status: rejected, reset: at(10) } }, sooner, 31],
      'the first window allowed': [{ [first]: { status: rejected } }, { ...sooner, [first]: { status: 'allowed' } }, 5],
      'the first window given its end': [{ [first]: { status: rejected } }, { ...sooner, [first]: { reset: at(8) } }, 8],
    };
    for (const [name, [one, two, ends]] of Object.entries(rows)) {
      for (const restarted of [false, true]) {
        let am = oneAccount(t, {}, SHORT_STALE);
        for (const [min, windows] of /** @type {const} */ ([[0, one], [1, two]])) {
          t.mock.timers.setTime(at(min));
          refuse(am, windows);
          if (!restarted) continue;
          const saved = JSON.parse(JSON.stringify(am.exportQuotaState()));
          am = oneAccount(t, {}, SHORT_STALE);
          t.mock.timers.setTime(at(min));
          am.restoreQuotaState(saved);
        }
        const row = `${first} then ${second}, ${name}${restarted ? ', restarted' : ''}`;
        got[row] = [at(ends) - 1, at(ends)].map(when => pick(t, am, when));
        want[row] = [null, 'a'];
      }
    }
  }
  assert.deepEqual(got, want);
});

// `ends` is when the account comes back.
test('one window said allowed does not lift a refusal of the other', t => {
  const at = (/** @type {number} */ min) => NOW + min * MIN;
  const allowed = { status: 'allowed' };
  /** @type {Record<string, any>} */
  const got = {};
  /** @type {Record<string, any>} */
  const want = {};
  for (const [first, second] of [['5h', '7d'], ['7d', '5h']]) {
    const one = { [second]: allowed };
    /** @type {Record<string, [[number, Record<string, Said>, number?][], number]>} */
    const rows = {
      'the other refused': [[[0, { [first]: { status: rejected, reset: at(20) } }], [1, one]], 20],
      'the other refused, on a 200': [[[0, { [first]: { status: rejected, reset: at(20) } }], [1, one, 200]], 20],
      'the other refused, no end known': [[[0, { [first]: { status: rejected } }], [1, one]], 30],
      'both refused': [[[0, { [first]: { status: rejected, reset: at(20) }, [second]: { status: rejected, reset: at(25) } }], [1, one]], 20],
      'none named': [[[0, { [first]: { reset: at(20) }, [second]: { reset: at(10) } }], [1, one]], 1],
      'the other refused, both allowed': [[[0, { [first]: { status: rejected, reset: at(20) } }], [1, { ...one, [first]: allowed }]], 1],
      'none named, both allowed': [[[0, {}], [1, { ...one, [first]: allowed }]], 1],
      'the other refused, and over': [[[0, { [first]: { status: rejected, reset: at(5) } }], [6, one]], 6],
      'both refused, the other over': [[[0, { [first]: { status: rejected, reset: at(5) }, [second]: { status: rejected, reset: at(25) } }], [6, one]], 6],
      'the other refused, and stale': [[[0, { [first]: { status: rejected } }], [30, one]], 30],
      'no refusal': [[[1, one]], 1],
    };
    for (const [name, [steps, ends]] of Object.entries(rows)) {
      for (const restarted of [false, true]) {
        let am = oneAccount(t, {}, SHORT_STALE);
        for (const [min, windows, status] of steps) {
          t.mock.timers.setTime(at(min));
          refuse(am, windows, status);
          if (!restarted) continue;
          const saved = JSON.parse(JSON.stringify(am.exportQuotaState()));
          am = oneAccount(t, {}, SHORT_STALE);
          t.mock.timers.setTime(at(min));
          am.restoreQuotaState(saved);
        }
        const last = steps[steps.length - 1][0];
        const row = `${second} allowed, ${name}${restarted ? ', restarted' : ''}`;
        const times = ends > last ? [at(last), at(ends) - 1, at(ends)] : [at(ends)];
        got[row] = times.map(when => pick(t, am, when));
        want[row] = times.map(when => (when < at(ends) ? null : 'a'));
      }
    }
  }
  assert.deepEqual(got, want);
});

test('with no session window, the week said allowed lifts a refusal naming none', t => {
  const am = oneAccount(t, { sessionWindowStated: false }, SHORT_STALE);
  refuse(am, {});
  t.mock.timers.setTime(NOW + MIN);
  refuse(am, { '7d': { status: 'allowed' } });
  assert.deepEqual(reasons(t, am, [NOW + MIN]), [null]);
});

// A Team seat: its responses read the session window and never the week.
test('with no weekly window, the session said allowed lifts a refusal naming none', t => {
  const am = oneAccount(t, {}, SHORT_STALE);
  am.updateQuota(0, { [`${X}5h-utilization`]: '0.2', [`${X}5h-reset`]: secs(NOW + 25 * MIN) }, null, 200);
  t.mock.timers.setTime(NOW + MIN);
  refuse(am, {});
  const refusedAt = am.unavailableReason(am.accounts[0]);
  t.mock.timers.setTime(NOW + 2 * MIN);
  am.updateQuota(0, {
    [`${X}status`]: rejected, [`${X}5h-status`]: 'allowed',
    [`${X}7d_oi-status`]: rejected, [`${X}7d_oi-utilization`]: '1', [`${X}7d_oi-reset`]: secs(NOW + 3 * DAY),
  }, 'claude-fable-5', 429);
  assert.deepEqual([refusedAt, ...reasons(t, am, [NOW + 2 * MIN])], [REFUSED, null]);
});

// The first refusal named no window, so it ended with the week, whether or not
// a sweep ran before the second one.
test('a refusal that is over holds nothing, though its other window has no known end', t => {
  /** @type {Record<string, any>} */
  const got = {};
  for (const swept of [false, true]) {
    const am = oneAccount(t, {}, SHORT_STALE);
    refuse(am, { '7d': { read: 0.2, reset: NOW + 5 * MIN } });
    t.mock.timers.setTime(NOW + 10 * MIN);
    if (swept) am.unavailableReason(am.accounts[0]);
    refuse(am, { '5h': { status: rejected, read: 0.5, reset: NOW + 25 * MIN }, '7d': { status: 'allowed' } });
    got[swept ? 'swept' : 'not swept'] = reasons(t, am, [NOW + 25 * MIN - 1, NOW + 25 * MIN]);
  }
  assert.deepEqual(got, { 'not swept': [REFUSED, null], swept: [REFUSED, null] });
});

// With no reading to release, only the fallback brings the account back.
test('a refusal that kept the end before it is still left to the fallback', t => {
  const am = oneAccount(t, {}, SHORT_STALE);
  reject(am, { '5h': NOW + 20 * MIN });
  t.mock.timers.setTime(NOW + MIN);
  reject(am, { '7d': NOW + 5 * MIN });
  assert.deepEqual([...reasons(t, am, [NOW + 20 * MIN]), pick(t, am, NOW + 20 * MIN)], [REFUSED, 'a']);
});

test('a reset still ahead ends the refusal after the one that stated it', t => {
  const am = oneAccount(t, {}, SHORT_STALE);
  reject(am, { '5h': NOW + 50 * MIN });
  am.applyUsageData(0, { fiveHour: { utilization: 0, resetAt: null } });
  t.mock.timers.setTime(NOW + 40 * MIN);
  reject(am, { '5h': null });
  assert.deepEqual(reasons(t, am, [NOW + 50 * MIN - 1, NOW + 50 * MIN]), [REFUSED, null]);
});

test('a restart keeps the end of a refusal, and a damaged one ends nothing', t => {
  /** @type {Record<string, any>} */
  const got = {};
  const stated = NOW + 10 * MIN;
  const record = { own: stated, ownAt: null, high: null };
  for (const [name, damage] of /** @type {[string, Record<string, any>][]} */ ([
    ['saved', {}], ['no reset', { unified5hReset: undefined }], ['a reset that is a string', { unified5hReset: 'x' }],
    ['a reset past the date range', { unified5hReset: 1e300 }], ['a record that is a string', { resetMarks: { unified5h: 'x' } }],
    ['a record that is a list', { resetMarks: { unified5h: [stated] } }], ['a record with no time', { resetMarks: { unified5h: { ...record, own: 'x' } } }],
    ['part of a record', { resetMarks: { unified5h: { own: stated, ownAt: null } } }],
  ])) {
    const am = oneAccount(t, {}, SHORT_STALE);
    reject(am, { '5h': stated });
    am.applyUsageData(0, { fiveHour: { utilization: 0, resetAt: null } });
    const saved = JSON.parse(JSON.stringify(am.exportQuotaState()));
    Object.assign(saved[0].quota, damage);
    const back = oneAccount(t, {}, SHORT_STALE);
    back.restoreQuotaState(saved);
    got[name] = reasons(t, back, [stated - 1, stated, NOW + 30 * MIN]);
  }
  const untilStale = [REFUSED, REFUSED, null];
  assert.deepEqual(got, {
    saved: [REFUSED, null, null], 'no reset': untilStale, 'a reset that is a string': untilStale, 'a reset past the date range': untilStale,
    'a record that is a string': untilStale, 'a record that is a list': untilStale, 'a record with no time': untilStale, 'part of a record': untilStale,
  });
});

test('a damaged end does not reach the next refusal, nor end one whose stamp is lost', t => {
  /** @param {Record<string, any>} quota  the saved fields to damage @param {number} at  when the state is loaded */
  const loaded = (quota, at) => {
    const am = oneAccount(t, {}, SHORT_STALE);
    reject(am, { '5h': NOW + 10 * MIN });
    am.applyUsageData(0, { fiveHour: { utilization: 0, resetAt: null } });
    const saved = JSON.parse(JSON.stringify(am.exportQuotaState()));
    Object.assign(saved[0].quota, quota);
    const back = oneAccount(t, {}, SHORT_STALE);
    t.mock.timers.setTime(at);
    back.restoreQuotaState(saved);
    return back;
  };
  const far = loaded({ unifiedStatusEnds: { '5h': 1e300 } }, NOW + MIN);
  reject(far, { '5h': NOW + 15 * MIN });
  const next = [pick(t, far, NOW + 15 * MIN - 1), pick(t, far, NOW + 15 * MIN)];
  const unstamped = loaded({ unifiedStatusSeenAt: 'x' }, NOW + 12 * MIN);
  assert.deepEqual({ next, unstamped: reasons(t, unstamped, [NOW + 12 * MIN, NOW + 42 * MIN]) },
    { next: [null, 'a'], unstamped: [REFUSED, null] });
});

test('a restored refusal that lost its time is dated at the restart, not when first asked about', t => {
  /** @param {Record<string, any>} damage @param {number} first  when the account is first asked for */
  const at = (damage, first) => {
    const am = oneAccount(t, {}, SHORT_STALE);
    t.mock.timers.setTime(NOW + 8 * MIN);
    reject(am, {});
    const saved = JSON.parse(JSON.stringify(am.exportQuotaState()));
    Object.assign(saved[0].quota, damage);
    const back = oneAccount(t, {}, SHORT_STALE);
    t.mock.timers.setTime(NOW + 8 * MIN);
    back.restoreQuotaState(saved);
    return reasons(t, back, [first])[0];
  };
  const lost = { unifiedStatusSeenAt: undefined };
  const asked = [38 * MIN - 1, 38 * MIN, 100 * MIN].map(ms => NOW + ms);
  assert.deepEqual({ saved: asked.map(ms => at({}, ms)), lost: asked.map(ms => at(lost, ms)) },
    { saved: [REFUSED, null, null], lost: [REFUSED, null, null] });
});
