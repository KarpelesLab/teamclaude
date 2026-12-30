// When an account held by a quota window is free again, for what the sequence
// table cannot state through the account manager: rows damaged more than once,
// or changed where no statement of upstream does. Each row is what upstream
// stated, by the minute, and the first minute from the last statement on at
// which nothing holds the account. Only src/quota-window.js is called. A save
// and restore after every step must change no answer.
//
// The 5-hour window is 300 minutes and a weekly one 10080. A refusal is held 30 minutes at most.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QuotaWindows, WINDOW_FIELDS, WINDOW_KEYS } from '../src/quota-window.js';

/** @typedef {import('../src/quota-window.js').WindowEvent} WindowEvent */
/** @typedef {import('../src/quota-window.js').WindowKey} WindowKey */
/** @typedef {(row: Record<string, any>) => Record<string, any>} Damage  a restart whose saved row was changed */
/** @typedef {{ threshold?: number, sessionWindowStated?: boolean }} Settings  what else decides which windows hold the account */
/** @typedef {[title: string, free: number, ...steps: [minute: number, said: WindowEvent|Damage|Settings][]]} Row */

const MIN = 60_000;
const START = Date.UTC(2026, 10, 2, 12);
const DAY = 24 * 60;
const at = (/** @type {number} */ minute) => START + minute * MIN;
const SPENT = 0.98;
const WEEK = 'unified7d';

// What upstream can say, times in minutes.
/** @param {number} pct @param {number} reset @param {WindowKey} [key] @returns {WindowEvent} */
const reads = (pct, reset, key = 'unified5h') => ({ kind: 'reading', key, utilization: pct / 100, reset: at(reset) });
/** A response header that leaves the reset out. @param {number} pct @param {WindowKey} [key] @returns {WindowEvent} */
const omitsReset = (pct, key = 'unified5h') => ({ kind: 'reading-omits-reset', key, utilization: pct / 100 });
/** A usage probe that says there is no reset. @param {number} pct @param {WindowKey} [key] @returns {WindowEvent} */
const hasNoReset = (pct, key = 'unified5h') => ({ kind: 'reading-without-reset', key, utilization: pct / 100 });
/** A reading that states its window's length. @param {number} minutes @param {WindowEvent} reading @returns {WindowEvent} */
const lasting = (minutes, reading) => /** @type {WindowEvent} */ ({ ...reading, windowMs: minutes * MIN });
/** @param {number} reset @param {WindowKey} [key] @returns {WindowEvent} */
const resetAlone = (reset, key = 'unified5h') => ({ kind: 'lone-reset', key, reset: at(reset) });
/** @param {string[]|null} windows  those it names @param {Record<string, number>} [resets] @param {string[]} [allowed] @returns {WindowEvent} */
const refused = (windows, resets = {}, allowed = []) => ({
  kind: 'refused', windows, allowed, resets: Object.fromEntries(Object.entries(resets).map(([w, minute]) => [w, at(minute)])),
});
/** @param {string[]} windows @returns {WindowEvent} */
const allows = (...windows) => ({ kind: 'allowed', windows });
/** @type {WindowEvent} */
const redeemed = { kind: 'redeemed' };
/** @type {WindowEvent} */
const polled = { kind: 'sweep' };

/** @type {Settings} */
const noSessionWindow = { sessionWindowStated: false };
/** @type {Settings} */
const lowerThreshold = { threshold: 0.8 };

/** @type {Damage} */
const recordUnreadable = row => ({ ...row, resetMarks: 'unreadable' });
/** @type {Damage} */
const readingTimeInRecordLost = row => ({ ...row, resetMarks: { unified5h: { own: row.unified5hReset, high: null } } });
/** @type {Damage} */
const resetFarAhead = row => ({ ...row, unified5hReset: at(10_000 * DAY) });
/** @type {Damage} */
const statusNotText = row => ({ ...row, unifiedStatus: 1 });
/** @type {Damage} */
const resetLost = row => ({ ...row, unified5hReset: null });
/** @type {Damage} */
const resetAndTimeLost = row => ({ ...row, unified5hReset: null, unified5hSeenAt: null });
/** @type {Damage} */
const noTimeAndRecordUnreadable = row => ({ ...row, resetMarks: 'unreadable', unified5hSeenAt: null });
/** @type {Damage} */
const noReadingTime = row => ({ ...row, unified5hSeenAt: null, resetMarks: null });
/** @type {Damage} */
const noRecord = row => ({ ...row, resetMarks: null });

/** @param {Record<string, any>} q */
const ownerOf = q => new QuotaWindows(q, {
  lengthMs: key => q[`${key}WindowMs`] ?? (key === 'unified5h' ? 300 : 7 * DAY) * MIN,
  gates: key => q[key] != null && q[key] >= (q.threshold ?? SPENT),
  capped: () => false,
  familyStaleMs: 30 * MIN,
  statusStaleMs: 30 * MIN,
  ended: () => {},
});

/** A row as a state file holds it, read back. @param {Record<string, any>} q @param {number} now @param {Damage} [damage] */
function restarted(q, now, damage = row => row) {
  const row = damage(JSON.parse(JSON.stringify(q)));
  /** @type {Record<string, any>} */
  const restored = { ...Object.fromEntries(WINDOW_FIELDS.map(f => [f, null])), threshold: q.threshold, sessionWindowStated: q.sessionWindowStated };
  ownerOf(restored).restore(row, (_field, value) => value ?? null, now);
  return restored;
}

/** @param {Record<string, any>} q @param {number} now */
function isHeld(q, now) {
  const owner = ownerOf(q);
  const refusal = q.unifiedStatus === 'rejected' && (owner.wholeRefusalEnd()?.at ?? Infinity) > now;
  return refusal || WINDOW_KEYS.some(key => owner.rules.gates(key) && (owner.readingEnd(key)?.at ?? Infinity) > now);
}

/** @param {Row} row @param {boolean} restarts @returns {number|null} */
function freeAt([, , ...steps], restarts) {
  /** @type {Record<string, any>} */
  let q = Object.fromEntries(WINDOW_FIELDS.map(f => [f, null]));
  let last = 0;
  for (const [minute, said] of steps) {
    last = minute;
    if (typeof said === 'function') q = restarted(q, at(minute), said);
    else if ('kind' in said) ownerOf(q).apply(said, at(minute));
    else Object.assign(q, said);
    if (restarts) q = restarted(q, at(minute));
  }
  for (let minute = last; minute <= 21 * DAY; minute++) if (!isHeld(q, at(minute))) return minute;
  return null;
}

/** @param {Row[]} rows */
function table(rows) {
  for (const row of rows) {
    test(row[0], () => {
      const got = { free: freeAt(row, false), restarted: freeAt(row, true) };
      assert.deepEqual(got, { free: row[1], restarted: row[1] });
    });
  }
}

table([
  ['a refusal naming none is also of a window it read that the plan does not meter', 30,
    [0, noSessionWindow], [0, reads(20, 240)], [0, refused(null)], [5, allows('7d')]],
  ['a redeemed reset stated alone after the next reading does not date it', 7 * DAY + 3,
    [0, reads(99, 3 * DAY, WEEK)], [1, redeemed], [2, omitsReset(1, WEEK)], [3, omitsReset(99, WEEK)], [4, resetAlone(3 * DAY, WEEK)]],
  ['a saved reading whose record is unreadable holds for one window', 300, [0, reads(99, 40)], [10, recordUnreadable]],
  ['nor does it end before a reset stated for a longer window', 330, [0, reads(99, 330)], [10, hasNoReset(99)], [11, recordUnreadable]],
  ['a saved reset further ahead than any window reaches does not hold the account to it', 300, [0, reads(99, 240)], [10, resetFarAhead]],
  ['nor before the reset its record still states, where the separate one is lost', 330,
    [0, reads(99, 330)], [10, hasNoReset(99)], [11, resetLost]],
  ['nor does a shorter limit read after the restart, where only the time in the record is lost', 330,
    [0, lowerThreshold], [0, lasting(330, reads(40, 330))], [1, readingTimeInRecordLost], [10, lasting(300, omitsReset(95))]],
  ['nor one read later, after a longer limit that states no reset', 331,
    [0, lowerThreshold], [0, lasting(330, reads(40, 330))], [1, lasting(330, omitsReset(45))], [1, readingTimeInRecordLost], [10, lasting(300, omitsReset(95))]],
  ['nor where a reset stated alone is left in the record only', 330,
    [0, lowerThreshold], [0, lasting(330, omitsReset(40))], [1, resetAlone(330)], [2, resetLost], [10, lasting(300, omitsReset(95))]],
  ['nor where the record is damaged twice before that shorter limit is read', 330,
    [0, lowerThreshold], [0, lasting(330, reads(40, 330))], [1, readingTimeInRecordLost], [2, recordUnreadable], [10, lasting(300, omitsReset(95))]],
  ['a refusal that states a sooner reset after such a restart ends the reading at its own', 74,
    [0, reads(99, 173)], [6, recordUnreadable], [8, refused(['5h'], { '5h': 74 })]],
  ['nor at the reset stated with it, where only the record still states that', 300, [0, reads(99, 240)], [10, resetLost]],
  ['nor where its time is lost too', 330, [0, reads(99, 330)], [10, hasNoReset(99)], [11, resetAndTimeLost]],
  ['a saved reset outlasts an unreadable record and a lost time', 400, [0, reads(99, 400)], [10, noTimeAndRecordUnreadable]],
  ['a saved refusal whose record is unreadable holds until it is stale', 30, [0, refused(['5h'], { '5h': 20 })], [10, recordUnreadable]],
  ['a saved refusal whose status is not text holds until it is stale', 30, [0, refused(null)], [10, statusNotText]],
  ['a saved reading with no record ends at its reset', 40, [0, reads(99, 40)], [10, noRecord]],
  ['a saved reading with no time and a passed reset has ended', 60, [0, reads(99, 40)], [60, noReadingTime]],
  ['a saved reading with no time and no reset that holds the account is dated from the restart', 360, [0, omitsReset(99)], [60, noReadingTime]],
  ['a saved reading with no time and no reset is dated from when it first holds the account', 400,
    [0, omitsReset(90)], [60, noReadingTime], [100, lowerThreshold], [100, polled]],
]);

test('an unknown kind of statement is refused', () => {
  assert.throws(() => ownerOf({}).apply(/** @type {any} */ ({ kind: 'other' }), START), TypeError);
});
