// What was stated beside a stored reset (with a reading, alone, before a
// redemption, beside a lost reading) decides when its window ends, so it is
// saved with the quota. Each row is one sequence of upstream statements and the instant
// the account is free again. A restart after any step, or after all of them,
// does not change it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { NOW, DAY, oauth, codex } from '../test-helpers/quota-table.js';

const H = 3600_000;
const FABLE = 'claude-fable-5';
const X = 'anthropic-ratelimit-unified-';
const STALE = { familyStaleMs: H, statusStaleMs: 60 * DAY };
const secs = (/** @type {number} */ ms) => String(ms / 1000);
const roundTrip = (/** @type {unknown} */ v) => JSON.parse(JSON.stringify(v));

/** @typedef {(sim: Sim) => void} Step */
/** @typedef {{ name: string, steps: [number, Step][], end: number }} Row
 *   times in fifths of the window's length, so in hours for a 5-hour one */

/** @type {Record<string, { short: string, length: number, usageKey: string, model?: string, entry: Record<string, any> }>} */
const WINDOWS = {
  unified5h: { short: '5h', length: 5 * H, usageKey: 'fiveHour', entry: oauth },
  unified7d: { short: '7d', length: 7 * DAY, usageKey: 'sevenDay', entry: oauth },
  unified7dFable: { short: '7d_oi', length: 7 * DAY, usageKey: 'sevenDayFable', model: FABLE, entry: { ...oauth, maxUsage: { unified7dFable: 0.9 } } },
};

class Sim {
  /** @param {any} t @param {any} window @param {string} key @param {'headers'|'probe'} [path] */
  constructor(t, window, key, path = 'headers') {
    this.window = window;
    this.key = key;
    this.path = path;
    this.maxUsage = window.entry.maxUsage;
    this.timers = t.mock.timers;
    this.timers.reset();
    this.timers.enable({ apis: ['Date'], now: NOW });
    this.am = this.fresh();
  }

  fresh() {
    return new AccountManager([{ ...this.window.entry, maxUsage: this.maxUsage, name: 'a', id: 'id-a', expiresAt: NOW + 90 * DAY }], 0.98, STALE);
  }

  /** @param {(quota: Record<string, any>) => void} [edit]  a change made to the saved file */
  restart(edit) {
    const saved = roundTrip(this.am.exportQuotaState());
    edit?.(saved[0].quota);
    this.am = this.fresh();
    this.am.restoreQuotaState(saved);
  }

  /** @param {number} units */
  at(units) { return NOW + units * this.window.length / 5; }

  /** @param {{ pct?: number, reset?: number, rejected?: boolean }} stated */
  state({ pct, reset, rejected = false }) {
    const { short, usageKey, model, length } = this.window;
    const resetAt = reset == null ? null : this.at(reset);
    if (this.window.entry === codex) {
      this.am.applyCodexUsageData(0, { [usageKey]: { utilization: pct, resetAt, windowMs: length } });
    } else if (this.path === 'probe' && !rejected) {
      this.am.applyUsageData(0, { [usageKey]: { utilization: pct ?? null, resetAt } });
    } else {
      this.am.updateQuota(0, {
        ...(pct != null ? { [`${X}${short}-utilization`]: String(pct) } : {}),
        ...(resetAt != null ? { [`${X}${short}-reset`]: secs(resetAt) } : {}),
        ...(rejected ? { [`${X}status`]: 'rejected', [`${X}${short}-status`]: 'rejected' } : {}),
      }, model ?? null, rejected ? 429 : 200);
    }
  }

  held() { return this.am.unavailableReason(this.am.accounts[0], this.window.model ?? null) != null; }

  /** @param {Row} row @param {(step: number) => boolean} restartAfter */
  run(row, restartAfter) {
    row.steps.forEach(([units, step], i) => {
      this.timers.setTime(this.at(units));
      step(this);
      if (restartAfter(i)) this.restart();
    });
    this.timers.setTime(this.at(row.end) - 1);
    const before = this.held();
    if (restartAfter(row.steps.length)) this.restart();
    this.timers.setTime(this.at(row.end));
    return { before, atEnd: this.held() };
  }
}

/** @type {(pct: number, reset?: number) => Step} */
const reads = (pct, reset) => sim => sim.state({ pct, reset });
/** @type {(reset: number) => Step} */
const lone = reset => sim => sim.state({ reset });

// Resets less than a second apart are one, so the one stated last counts.
// From a second on, a sooner one stated alone would release the reading early.
test('a reset stated alone a second sooner ends no reading sooner, one less than a second sooner is the same reset', t => {
  const T = NOW + 4 * H;
  /** @type {(utilization: number|null, resetAt: number|null) => any} */
  const five = (utilization, resetAt) => ({ fiveHour: { utilization, resetAt } });
  const before = {
    'a stated reset': [five(0.99, T)],
    'a stated reset a later lone one extended': [five(0.5, T), five(null, T + H)],
  };
  /** @type {Record<string, any>} */
  const got = {}, want = {};
  for (const [name, writes] of Object.entries(before)) {
    for (const sooner of [999, 1000]) {
      t.mock.timers.reset();
      t.mock.timers.enable({ apis: ['Date'], now: NOW });
      const am = new AccountManager([{ ...oauth, name: 'a', expiresAt: NOW + 90 * DAY }], 0.98, STALE);
      for (const usage of writes) am.applyUsageData(0, usage);
      const held = am.statedEnd(am.accounts[0], 'unified5h');
      am.applyUsageData(0, five(null, T - sooner));
      got[`${name}, ${sooner} ms`] = am.statedEnd(am.accounts[0], 'unified5h');
      want[`${name}, ${sooner} ms`] = sooner < 1000 ? T - sooner : held;
    }
  }
  assert.deepEqual(got, want);
});

// A file from a version that saved no records: its reset is held to as one
// stated with a reading. One beside a record that cannot be read holds a later
// reading whose own window ends before it.
test('a saved reset past the window of the reading that follows ends it, with no record or a damaged one', t => {
  /** @type {Record<string, any>} */
  const marks = {
    absent: undefined, 'not a map': 'lone', 'not a record': { unified5h: true }, 'part of a record': { unified5h: { own: NOW + 10 * H, ownAt: null } },
    'a record of other fields': { unified5h: { reset: NOW + 10 * H, statedAt: NOW, lone: true } },
    'an unknown window': { unified9h: { own: NOW + 10 * H, ownAt: null, high: null } },
  };
  for (const [name, saved] of Object.entries(marks)) {
    const sim = new Sim(t, WINDOWS.unified5h, 'unified5h');
    const row = { name, steps: /** @type {[number, Step][]} */ ([[0, lone(10)], [1, s => s.restart(q => { q.resetMarks = saved; })], [2, reads(0.99)]]), end: 10 };
    assert.deepEqual(sim.run(row, () => false), { before: true, atEnd: false }, name);
  }
});

// One field of a saved row damaged. The hold it dates then ends one window after
// the reading, or when the refusal is stale: never sooner than undamaged, and
// never without end.
test('a saved record or refusal with one damaged part holds to its bound', t => {
  const M = 60_000;
  const FULL_STALE = { familyStaleMs: 30 * M, statusStaleMs: 30 * M };
  /** @type {(windows: Record<string, { pct?: number, reset?: number, status?: string }>, status?: string) => Record<string, string>} */
  const headers = (windows, status) => ({
    ...(status ? { [`${X}status`]: status } : {}),
    ...Object.fromEntries(Object.entries(windows).flatMap(([w, { pct, reset, status: own }]) => [
      ...(pct != null ? [[`${X}${w}-utilization`, String(pct)]] : []), ...(reset != null ? [[`${X}${w}-reset`, secs(NOW + reset * M)]] : []),
      ...(own ? [[`${X}${w}-status`, own]] : []),
    ])),
  });
  /** The first minute with no hold. @param {Record<string, string>[]} said @param {(quota: Record<string, any>) => void} edit */
  const freeAt = (said, edit) => {
    const fresh = () => new AccountManager([{ ...oauth, name: 'a', id: 'id-a', expiresAt: NOW + 90 * DAY }], 0.98, FULL_STALE);
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const am = fresh();
    for (const h of said) am.updateQuota(0, h, null, 200);
    const saved = roundTrip(am.exportQuotaState());
    edit(saved[0].quota);
    const back = fresh();
    back.restoreQuotaState(saved);
    for (let minute = 0; minute <= 8 * 24 * 60; minute += 5) {
      t.mock.timers.setTime(NOW + minute * M);
      if (back.unavailableReason(back.accounts[0]) == null) return minute;
    }
    return null;
  };
  const refusal = [headers({ '5h': { pct: 0.5, reset: 20, status: 'rejected' } }, 'rejected')];
  const refusedBoth = [headers({ '5h': { pct: 0.5, reset: 10, status: 'rejected' }, '7d': { pct: 0.5, reset: 25, status: 'rejected' } }, 'rejected')];
  const times = [-5, 0, 1e9, (NOW + 240 * M) / 1000, 1e300, NOW + 31 * 365 * DAY, 'x'];
  /** @type {[string, Record<string, string>[], number, number, (q: Record<string, any>, v: any) => void, any[]][]} */
  const rows = [
    ['own of a reading', [headers({ '5h': { pct: 0.99, reset: 240 } })], 240, 300, (q, v) => { q.resetMarks.unified5h.own = v; }, [...times, null]],
    ['own of a weekly reading', [headers({ '7d': { pct: 0.99, reset: 5000 } })], 5000, 10080, (q, v) => { q.resetMarks.unified7d.own = v; }, [...times, null]],
    ['own of a reading a sooner reset followed', [headers({ '5h': { pct: 0.99, reset: 240 } }), headers({ '5h': { reset: 60 } })], 240, 300,
      (q, v) => { q.resetMarks.unified5h.own = v; }, times],
    ['a missing own', [headers({ '5h': { pct: 0.99, reset: 240 } }), headers({ '5h': { reset: 60 } })], 240, 300, q => { delete q.resetMarks.unified5h.own; }, ['none']],
    ['high of a reading', [headers({ '5h': { pct: 0.99 } }), headers({ '5h': { reset: 240 } })], 240, 300, (q, v) => { q.resetMarks.unified5h.high = v; }, [...times, null]],
    ['own of a refusal', refusal, 20, 30, (q, v) => { q.resetMarks.unified5h.own = v; }, [...times, null]],
    ['the redeemed reset', [headers({ '5h': { pct: 0.99, reset: 240 } })], 240, 300, (q, v) => { q.resetMarks.unified5h.redeemed = v; }, ['x', 1e9, 1e300]],
    ['the windows refused', refusedBoth, 25, 25, (q, v) => { q.unifiedStatusWindows = v; }, ['both', [], ['x'], ['5h', 'x'], {}, 7]],
    ['the status', refusal, 20, 20, (q, v) => { q.unifiedStatus = v; }, [7, true, {}, null]],
  ];
  /** @type {Record<string, any>} */
  const got = {}, want = {};
  for (const [name, said, whole, bound, damage, values] of rows) {
    got[name] = [freeAt(said, () => {}), ...values.map(v => freeAt(said, q => damage(q, v)))];
    want[name] = [whole, ...values.map(() => bound)];
  }
  assert.deepEqual(got, want);
});

test('a reset stated in another unit is saved as a restart reads it', t => {
  for (const restarts of [false, true]) {
    const sim = new Sim(t, WINDOWS.unified5h, 'unified5h', 'probe');
    sim.am.applyUsageData(0, { fiveHour: { utilization: 0.99, resetAt: NOW / 1000 } });
    const row = { name: 'then alone', steps: /** @type {[number, Step][]} */ ([[1, lone(3)]]), end: 3 };
    assert.deepEqual(sim.run(row, () => restarts), { before: true, atEnd: false });
  }
});

// A record whose time cannot be right does not say what its reset dates, so the
// readings beside it and after it hold to one window.
test('a record marked later than the restoring clock dates no reading', t => {
  const ahead = (/** @type {Sim} */ s) => s.restart(q => { q.resetMarks.unified5h.ownAt = NOW + DAY; });
  const held = new Sim(t, WINDOWS.unified5h, 'unified5h');
  assert.deepEqual(held.run({ name: 'held', steps: [[0, reads(0.99, 3)], [1, ahead]], end: 5 }, () => false), { before: true, atEnd: false });
  const next = new Sim(t, WINDOWS.unified5h, 'unified5h');
  assert.deepEqual(next.run({ name: 'next', steps: [[0, reads(0.5, 3)], [1, ahead], [2, reads(0.99)]], end: 7 }, () => false), { before: true, atEnd: false });
});

test('an account added again starts with no marks, and status shows none', t => {
  const sim = new Sim(t, WINDOWS.unified5h, 'unified5h');
  sim.state({ reset: 10 });
  assert.deepEqual(Object.keys(sim.am.accounts[0].quota.resetMarks ?? {}), ['unified5h']);
  assert.equal(roundTrip(sim.am.getStatus()).accounts[0].quota.resetMarks, undefined);
  sim.am.removeAccount(0);
  sim.am.addAccount({ ...oauth, name: 'a', id: 'id-a', expiresAt: NOW + 90 * DAY });
  assert.equal(sim.am.accounts[0].quota.resetMarks, null);
});
