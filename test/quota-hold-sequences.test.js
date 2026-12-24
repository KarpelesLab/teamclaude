// What an account answers after a sequence of upstream statements: when it is
// selectable again, what a reset credit spent on it is worth, and which account
// the next request goes to. Everything goes in through AccountManager, as a
// response header, a usage probe, or a saved row read back, so the rows hold
// whatever the quota windows store.
//
// Times are minutes. The 5-hour window is 300 and a weekly one 10080. A refusal,
// and a spent family reading under no cap, are held 30 at most. Each row runs
// plain, with a save and restore after every step and halfway to the next, and
// polled in between; where one of those may answer differently, the row says so.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { normalizeUsagePayload } from '../src/oauth.js';
import { normalizeCodexUsagePayload } from '../src/codex-usage.js';
import { daysToReset } from '../src/codex-reset-policy.js';

/** @typedef {import('node:test').TestContext} TestContext */
/** @typedef {Record<string, any>} Obj */
/** @typedef {(am: AccountManager) => void} Said  a statement, or an edit of the settings */
/** @typedef {{ damage: (saved: Obj) => void }} Damage  a restart from a saved quota changed on disk */
/** @typedef {[minute: number, step: Said|Damage]} Step */
/** @typedef {number|{ free: number, polled?: number, restarted?: number, orAt?: number }} Ends  orAt: the latest minute that is as good */
/** @typedef {number|{ free: number, polled?: number, restarted?: number, orAt?: number, beside?: Ends }} Free  beside: where other accounts can serve */
/** @typedef {{ codex?: boolean, cap?: any, model?: string, statusStale?: number }} Settings */
/** @typedef {[title: string, free: Free, steps: Step[], settings?: Settings]} Row */
/** @typedef {[pct: number|null, reset?: number|null, detail?: any]} Reading  the detail is a status, or a window length */

const MIN = 60_000;
const HOUR = 60;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const START = Date.UTC(2026, 10, 2, 12);
const time = (/** @type {number} */ minute) => START + minute * MIN;
const OPUS = 'claude-opus-4-8', FABLE = 'claude-fable-5', GPT = 'gpt-5.6-sol';

// --- What upstream can say

const PREFIX = 'anthropic-ratelimit-unified-';
/** Claude response headers. @param {Record<string, Reading>} windows @param {string} [overall] @param {number} [account] @returns {Said} */
const answers = (windows, overall, account = 0) => am => {
  /** @type {Record<string, string>} */
  const headers = overall ? { [`${PREFIX}status`]: overall } : {};
  for (const [w, [pct, reset, status]] of Object.entries(windows)) {
    if (pct != null) headers[`${PREFIX}${w}-utilization`] = String(pct / 100);
    if (reset != null) headers[`${PREFIX}${w}-reset`] = String(time(reset) / 1000);
    if (status) headers[`${PREFIX}${w}-status`] = status;
  }
  am.updateQuota(account, headers, '7d_oi' in windows ? FABLE : OPUS, overall === 'rejected' ? 429 : 200);
};
/** @param {number} pct @param {number|null} [reset] */
const reads = (pct, reset) => answers({ '5h': [pct, reset] });
/** @param {number} reset @param {string} [w] */
const resetAlone = (reset, w = '5h') => answers({ [w]: [null, reset] });
/** @param {Record<string, Reading>} [windows] */
const refused = (windows = {}) => answers(windows, 'rejected');
const NO = 'rejected', OK = 'allowed';
/** @param {number|null} [reset] */
const refused5h = reset => refused({ '5h': [null, reset, NO] });

/** The Claude usage endpoint. @param {{ '5h'?: Reading, '7d'?: Reading }} windows @param {Obj[]} [limits] @returns {Said} */
const probe = (windows, limits) => am => {
  const said = (/** @type {Reading|undefined} */ r) => (r ? { utilization: r[0], resets_at: r[1] == null ? null : new Date(time(r[1])).toISOString() } : null);
  am.applyUsageData(0, normalizeUsagePayload({ five_hour: said(windows['5h']), seven_day: said(windows['7d']), limits }));
};
/** One that lists no 5-hour window. */
const weekOnly = probe({ '7d': [12] });

/** Codex response headers. @param {{ '5h'?: Reading, '7d'?: Reading }} windows @returns {Said} */
const codex = windows => am => {
  /** @type {Record<string, string>} */
  const headers = {};
  for (const [w, name, length] of /** @type {const} */ ([['5h', 'primary', 300], ['7d', 'secondary', WEEK]])) {
    const [pct, reset, len] = windows[w] ?? [];
    if (pct == null) continue;
    headers[`x-codex-${name}-used-percent`] = String(pct);
    headers[`x-codex-${name}-window-minutes`] = String(len ?? length);
    if (reset != null) headers[`x-codex-${name}-reset-at`] = String(time(reset) / 1000);
  }
  am.updateQuota(0, headers, GPT, 200);
};
/** @param {number|null} pct @param {number|null|undefined} reset @param {number} length */
const codexWindow = (pct, reset, length) => ({ used_percent: pct, limit_window_seconds: length * 60, reset_at: reset == null ? null : time(reset) / 1000 });
/** The Codex usage endpoint. @param {{ '5h'?: Reading, '7d'?: Reading }} windows @param {Obj[]} [limits] @returns {Said} */
const codexProbe = (windows, limits) => am => {
  const { '5h': five, '7d': week } = windows;
  am.applyCodexUsageData(0, normalizeCodexUsagePayload({
    rate_limit: { primary_window: five && codexWindow(five[0], five[1], five[2] ?? 300), secondary_window: week && codexWindow(week[0], week[1], WEEK) },
    ...(limits && { additional_rate_limits: limits }),
  }));
};
/** A limit upstream names beside the account's own. @param {string} name @param {number} pct @param {number|null} reset @param {number} [length] */
const limit = (name, pct, reset, length = 300) => ({ metered_feature: `codex_${name}`, limit_name: name, rate_limit: { primary_window: codexWindow(pct, reset, length) } });
/** A reset credit spent. @type {Said} */
const redeemed = am => am.forgetCodexResets(0);

/** @param {any} maxUsage @returns {Said} */
const cap = maxUsage => am => { am.accounts[0].maxUsage = maxUsage; };
/** @type {Said} */
const polled = am => { am.getStatus(); };

// --- Saved rows that were damaged

// What a version without `resetMarks` saved of the windows. Anything else in a
// saved quota is what a later version added, whatever it is called.
const PLAIN = ['unified5h', 'unified7d', 'unified7dFable'].flatMap(key => [key, `${key}Reset`, `${key}SeenAt`])
  .concat('unified5hWindowMs', 'unified7dWindowMs', 'unifiedStatus', 'unifiedStatusSeenAt', 'unifiedStatusWindows');
/** @type {string[]} */
let added = [];
/** @param {Obj} fields @returns {Damage} */
const damaged = fields => ({ damage: saved => { Object.assign(saved, fields); } });
/** The added fields made unreadable, and others with them. @param {Obj} [fields] @returns {Damage} */
const unreadable = (fields = {}) => ({ damage: saved => { for (const key of added) saved[key] = 'x'; Object.assign(saved, fields); } });
/** The added fields gone, as in a row a version without `resetMarks` wrote. @param {Obj} [fields] @returns {Damage} */
const asBefore = (fields = {}) => ({ damage: saved => { for (const key of added) delete saved[key]; Object.assign(saved, fields); } });

/** The times in the added fields gone: when something was stated, not when it ends. @type {Damage} */
const statedTimesLost = {
  damage: saved => {
    const lose = (/** @type {Obj} */ at) => {
      for (const [key, v] of Object.entries(at)) {
        if (typeof v === 'number' && v >= START && v <= Date.now()) at[key] = null;
        else if (v && typeof v === 'object') lose(v);
      }
    };
    lose(Object.fromEntries(added.map(key => [key, saved[key]])));
  },
};

// --- The replay

const oauth = { type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: START + 400 * DAY * MIN };
/** @param {Settings} settings @param {number} [accounts] */
function manager({ codex: isCodex, cap: maxUsage, statusStale = 30 }, accounts = 1) {
  const config = Array.from({ length: accounts }, (_, i) => ({
    ...oauth, name: 'ab'[i], id: `id-${i}`, accountUuid: `u-${i}`, ...(isCodex && { provider: 'codex', accountId: `c-${i}` }), ...(maxUsage && { maxUsage }),
  }));
  // Both pinned, so that no variable in the shell moves a boundary.
  const am = new AccountManager(config, 0.98, { familyStaleMs: 30 * MIN, statusStaleMs: statusStale * MIN });
  // The one request that tries an account past its quota is not its release.
  am._selectProbe = () => null;
  return am;
}

/** @param {AccountManager} am @param {Settings} settings @param {(saved: Obj) => void} [damage] */
function restarted(am, settings, damage) {
  const saved = JSON.parse(JSON.stringify(am.exportQuotaState()));
  damage?.(saved[0].quota);
  const again = manager(settings, am.accounts.length);
  again.accounts.forEach((account, i) => { account.maxUsage = am.accounts[i].maxUsage; });
  again.restoreQuotaState(saved);
  return again;
}

/** @typedef {{ polls?: boolean, restarts?: boolean }} Mode */
/** @type {Record<string, Mode>} */
const MODES = { free: {}, restarted: { restarts: true }, polled: { polls: true } };

/** The minutes at which a poll falls: each one for half a day, then each hour. @param {number} from @param {number} to */
function* pollsBetween(from, to) {
  for (let m = Math.ceil(from); m < to; m += m < from + DAY / 2 ? 1 : HOUR) yield m;
}

/** @param {TestContext} t @param {Step[]} steps @param {Settings} settings @param {Mode} mode */
function replay(t, steps, settings, { polls, restarts }) {
  let am = manager(settings);
  steps.forEach(([minute, step], i) => {
    const before = steps[i - 1]?.[0];
    if (polls && before != null) for (const m of pollsBetween(before, minute)) { t.mock.timers.setTime(time(m)); am.getStatus(); }
    if (restarts && before < minute) { t.mock.timers.setTime(time((before + minute) / 2)); am = restarted(am, settings); }
    t.mock.timers.setTime(time(minute));
    if (typeof step === 'function') step(am);
    else am = restarted(am, settings, step.damage);
    if (restarts) am = restarted(am, settings);
  });
  return am;
}

/** @typedef {(am: AccountManager, settings: Settings) => boolean} Asked */
/** Whether the account serves where it is the only one, so also where the fallback for a spent fleet picks it. @type {Asked} */
const alone = (am, { codex: isCodex, model = isCodex ? GPT : OPUS }) => am.getActiveAccount(null, model, null, null, isCodex ? 'codex' : 'anthropic') != null;
/** Whether it serves beside others that can. @type {Asked} */
const beside = (am, { codex: isCodex, model = isCodex ? GPT : OPUS }) => am.unavailableReason(am.accounts[0], model) == null;

/**
 * The first minute from the last step on at which the account is selectable, or
 * null for never. Asking can end a hold, so an account that is not polled is
 * asked once, and each minute tried is a replay of its own. Those are the
 * minutes at which something said can end, then every one between the first that
 * serves and the one before it.
 * @param {TestContext} t @param {Step[]} steps @param {number[]} ends @param {Settings} settings @param {Mode} mode @param {Asked} selectable
 */
function freeAt(t, steps, ends, settings, mode, selectable) {
  const last = steps[steps.length - 1][0];
  const tries = [...new Set([...ends, ...ends.map(m => m - 1), ...steps.flatMap(([m]) => [m + 30, m + 300, m + WEEK]), last])].filter(m => m >= last).sort((a, b) => a - b);
  tries.push(tries[tries.length - 1] + 2 * WEEK);
  if (mode.polls) {
    const am = replay(t, steps, settings, mode);
    const asked = new Set([...pollsBetween(last, tries[tries.length - 1]), ...tries]);
    for (const m of [...asked].sort((a, b) => a - b)) {
      t.mock.timers.setTime(time(m));
      am.getStatus();
      if (selectable(am, settings)) return m;
    }
    return null;
  }
  const isFree = (/** @type {number} */ m) => {
    const am = replay(t, steps, settings, mode);
    t.mock.timers.setTime(time(m));
    return selectable(am, settings);
  };
  const i = tries.findIndex(isFree);
  if (i < 0) return null;
  let held = tries[i - 1] ?? tries[i] - 1, free = tries[i];
  while (free - held > 1) {
    const middle = Math.floor((held + free) / 2);
    if (isFree(middle)) free = middle; else held = middle;
  }
  return free;
}

/** An answer up to the latest accepted one stands for the wanted one. @param {number|null} got @param {Ends} ends @param {number} want */
const accepted = (got, ends, want) => (typeof ends === 'object' && ends.orAt != null && got != null && got > want && got <= ends.orAt ? want : got);

/** @param {Ends} ends */
const byMode = ends => {
  const { free, restarted: again = free, polled: watched = free } = typeof ends === 'number' ? { free: ends } : ends;
  return { free, restarted: again, polled: watched };
};

/** @param {TestContext} t */
function startClock(t) {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  t.mock.method(console, 'log', () => {});
  const am = manager({});
  reads(99, 240)(am);
  resetAlone(60)(am);
  added = Object.keys(am.exportQuotaState()[0].quota).filter(key => /^(unified|reset|window|quotaWindow|statement)/i.test(key) && !PLAIN.includes(key));
}

/** @param {Row[]} rows */
function table(rows) {
  for (const [title, free, steps, settings = {}] of rows) {
    test(title, t => {
      startClock(t);
      const given = { alone: free, beside: (typeof free === 'object' && free.beside) || free };
      const want = { alone: byMode(given.alone), beside: byMode(given.beside) };
      const ends = Object.values(want).flatMap(w => Object.values(w));
      const answer = (/** @type {'alone'|'beside'} */ where, /** @type {Asked} */ asked) => Object.fromEntries(Object.entries(MODES).map(([name, mode]) => [name,
        accepted(freeAt(t, steps, ends, settings, mode, asked), given[where], want[where][/** @type {'free'} */ (name)])]));
      const got = { alone: answer('alone', alone), beside: answer('beside', beside) };
      assert.deepEqual(got, want);
    });
  }
}

// --- Readings and the resets that end them

table([
  ['a spent reading ends at the largest reset stated within its window', 80, [[0, reads(99, 60)], [1, resetAlone(80)], [2, resetAlone(15)], [3, resetAlone(20)]]],
  ['one that has passed does not shorten it', 80, [[0, reads(99, 60)], [3, resetAlone(80)], [5, resetAlone(4)]]],
  ['nor does one stated as a time in 1970', 240, [[0, reads(99, 240)], [1, resetAlone(1 - START / MIN)]]],
  ['nor do two resets stated alone, the later one first', 250, [[20, reads(95)], [60, resetAlone(250)], [70, resetAlone(150)]], { cap: 0.9 }],
  ['a reset stated a second time to the next minute is the same one', 301, [[0, reads(99, 300.75)], [1, resetAlone(301)]]],
  ['a reset stated with room left, past the window, outlasts a later one stated alone', 360, [[0, reads(70, 360)], [15, resetAlone(390)], [30, reads(99)]]],
  ['a reading with no reset holds for one window', 300, [[0, reads(99)]]],
  ['a reset stated alone past the window leaves the reading its window', 301, [[0, reads(99)], [1, reads(99)], [2, resetAlone(310)]]],
  ['a reset that has passed does not date a later reading', 480, [[0, reads(99, 120)], [180, reads(99)]]],
  ['a reset stated for a later window, after a passed one, is cut to the window', 311,
    [[0, reads(50, 25)], [1, resetAlone(10)], [11, reads(99)], [16, resetAlone(315)], [31, resetAlone(30)]]],
  ['a reset stated alone before the reading is cut to its window too', 306,
    [[0, reads(20)], [1, resetAlone(500)], [2, resetAlone(5)], [6, reads(99)]], { cap: 0.9 }],
  ['also with a passed one after it', 300, [[0, reads(99)], [20, resetAlone(310)], [21, resetAlone(0)]]],
  ['and later ones do not renew that hold, over by the last of them', 301,
    [[0, reads(99)], [20, resetAlone(310)], [21, resetAlone(0)], [300, resetAlone(590)], [301, resetAlone(0)]]],
  ['nor with a restart after each', 301,
    [[0, reads(99)], [0, damaged({})], [20, resetAlone(310)], [20, damaged({})], [21, resetAlone(0)], [21, damaged({})],
      [300, resetAlone(590)], [300, damaged({})], [301, resetAlone(0)], [301, damaged({})]]],
  ['a reset past the window, stated with the reading, still ends it after a later and a passed one alone', 400,
    [[0, reads(99, 400)], [20, resetAlone(500)], [21, resetAlone(0)]]],
  ['a reset stated alone before a passed one still dates the reading after both', 310,
    [[0, reads(99)], [20, resetAlone(310)], [21, resetAlone(0)], [22, reads(99)]]],
  ['one far ahead is cut to the window of that reading', 320, [[0, resetAlone(500)], [10, resetAlone(5)], [20, reads(99)]]],
  ['and one past the reset of the reading before it is not lost', 360,
    [[0, reads(20, 300)], [60, resetAlone(360)], [61, resetAlone(0)], [62, reads(95)]], { cap: 0.9 }],
  ['a passed reset replaces the one stated with a reading, and dates no later reading', 480,
    [[0, reads(50, 240)], [120, resetAlone(60)], [180, reads(99)]]],
  ['a sooner reset that has not passed ends the reading seen after an earlier one', { free: 101, orAt: 200 },
    [[0, resetAlone(200)], [5, reads(99)], [7, resetAlone(8)], [9, reads(99)], [11, resetAlone(101)]]],
  ['a reset past one window, stated with a reading, dates the later one that has none', 540, [[0, reads(50, 540)], [120, resetAlone(60)], [180, reads(99)]]],
  ['a reset stated alone and still ahead dates a later reading', 320, [[0, reads(99)], [60, resetAlone(320)], [295, reads(99)]]],
  ['a response that leaves the window out does not end its hold', 240, [[0, reads(99, 240)], [10, answers({ '7d': [10, 5000] })]]],
  ['two spent windows hold until the later reset', 400, [[0, answers({ '5h': [99, 240], '7d': [99, 400] })]]],
  ['a reset stated again with its first value ends the reading at that value', 62, [[0, reads(99, 60)], [30, resetAlone(310)], [62, resetAlone(60)]]],
  ['and a later one does not revive the hold', 90,
    [[0, reads(99, 60)], [30, resetAlone(310)], [62, resetAlone(60)], [90, resetAlone(310)]]],
  ['a reset for the next window does not revive a hold that ended', 60, [[0, reads(99, 40)], [60, resetAlone(320)]]],
  ['one within the window extends a hold whose end nobody saw', { free: 100, polled: 50 }, [[0, reads(99, 40)], [50, resetAlone(100)]]],
  ['a probe that answers spent with no reset holds from the last answer', 400, [[0, probe({ '5h': [99], '7d': [20] })], [100, probe({ '5h': [99], '7d': [20] })]]],
  ['a passed weekly reset does not displace the one still ahead', 2942,
    [[0, resetAlone(2942, '7d')], [1711, resetAlone(1617, '7d')], [1718, answers({ '7d': [30] })], [2882, answers({ '7d': [97] })]], { cap: 0.9 }],
  ['a weekly reading holds until its reset, however far', { free: 64800, restarted: 64800 }, [[0, answers({ '7d': [99, 64800] })]]],
]);

// --- Refusals

/** @type {Step[]} */
const namelessOnTheWeek = [[102, weekOnly], [103, refused()], [104, resetAlone(110)], [111, resetAlone(220)]];
table([
  ['a refusal with no reset is held until it is stale', 30, [[0, refused()]]],
  ['a refusal seen at the end of a window outlasts the reading', 448, [[0, reads(99, 240)], [60, resetAlone(78)], [120, reads(99)], [418, refused5h()]]],
  ['a refusal ends at the reset of the reading after it', 30,
    [[0, reads(50)], [1, resetAlone(25)], [2, resetAlone(5)], [3, refused5h()], [4, reads(50, 10)], [5, reads(60, 30)]]],
  ['a reset stated with a later reading does not end a refusal past its staleness', 30, [[0, refused5h(5)], [4, reads(1, 300)]]],
  ['a passed reset does not end a refusal that stated a later one', { free: 20, beside: 30 }, [[0, refused5h(20)], [2, resetAlone(1)]]],
  ['one past at the refusal ends the reading before it, not the refusal', 35, [[0, reads(99)], [5, refused5h()], [6, resetAlone(3)]]],
  ['a reset stated alone ends a refusal naming none', { free: 10, beside: 30 }, [[0, refused()], [5, resetAlone(10)]]],
  ['also where such a refusal came before it', { free: 10, beside: 31 }, [[0, refused()], [1, refused()], [5, resetAlone(10, '7d')]]],
  ['a reading with no reset is not dated by one that passed as it was seen', 300, [[0, refused()], [0, reads(99, 0)], [0, reads(99)]]],
  ['and that end outlasts a sooner refusal of the week', { free: 20, beside: 32 }, [[0, refused()], [1, resetAlone(20)], [2, refused({ '7d': [null, 10, NO] })]]],
  ['a response that is allowed ends a refusal', 5, [[0, refused()], [5, answers({}, OK)]]],
  ['a response of 0% with no reset leaves a refusal its reset', 25, [[0, refused5h(25)], [5, reads(0)]]],
  ['a refusal of a window that ended does not revive its reading', 90, [[0, reads(99, 40)], [60, refused5h(400)]]],
  ['a refusal of the week does not hold the session, whose refusal has ended', 30,
    [[0, refused({ '5h': [50, 10, NO], '7d': [20] })], [15, refused({ '5h': [null, 40], '7d': [null, 30] })]]],
  ['a refusal that allows a window refused before replaces it', { free: 12, beside: 35 },
    [[0, refused5h(25)], [5, refused({ '5h': [null, null, OK], '7d': [null, 12, NO] })]]],
  ['a refusal with a sooner reset does not shorten a reading', 240, [[0, reads(99, 240)], [10, refused5h(100)]]],
  ['a passed reset does not displace the one stated with a refusal', 88, [[10, reads(99, 50)], [15, refused5h(88)], [20, resetAlone(5)]]],
  ['a refusal dates the spent reading that had no reset', 78, [[0, resetAlone(24)], [60, reads(99)], [65, refused5h(78)]]],
  ['a refusal\'s reset past the window extends a spent reading', 350, [[0, reads(99)], [60, refused5h(350)]]],
  ['also after a sooner one stated alone', 390, [[0, reads(99)], [10, resetAlone(100)], [90, refused5h(390)]]],
  ['and where the reading had stated it', 350, [[0, reads(99, 350)], [1, resetAlone(100)], [2, refused5h(350)]]],
  ['a refusal\'s reset past the window holds the spent reading after it', 350, [[0, refused5h(350)], [20, reads(99)]]],
  ['also after a sooner one stated alone before it', 350, [[0, resetAlone(100)], [1, refused5h(350)], [20, reads(99)]]],
  ['and for the week', 11000, [[0, resetAlone(100, '7d')], [1, refused({ '7d': [null, 11000, NO] })], [20, answers({ '7d': [99] })]]],
  ['a weekly refusal near the end of a reading outlasts it, after a passed reset', 10248.4,
    [[0, resetAlone(151.5, '7d')], [137.6, refused({ '7d': [null, null, NO] })], [142, resetAlone(140, '7d')], [143.4, answers({ '7d': [99] })],
      [10218.4, refused({ '7d': [null, null, NO] })]]],
  ['a refusal after a reading of 0% ends at its own reset', 78, [[0, resetAlone(24)], [60, reads(0)], [65, refused5h(78)]]],
  ['a refusal that carries a reading ends at the reset of both', 5, [[0, resetAlone(25)], [1, refused({ '5h': [99, 5, NO] })]]],
  ['a refusal that went stale leaves a later reading its window', 365, [[0, refused5h(78)], [5, resetAlone(24)], [65, reads(99)]]],
  ['a reset past at the refusal does not end the reading after it', 305, [[0, refused5h()], [5, reads(99)], [6, resetAlone(3)]]],
  ['nor displace the one the refusal stated', 20, [[0, refused({ '7d': [null, 20, NO] })], [5, answers({ '7d': [99] })], [6, resetAlone(3, '7d')]]],
  ['a second refusal can state a sooner end', { free: 12, beside: 40 }, [[0, refused()], [10, refused5h(12)]]],
  ['a refusal naming none ends at the first reset it states', { free: 12, beside: 30 }, [[0, refused({ '5h': [null, 20], '7d': [null, 12] })]]],
  ['also where another refusal and a passed reset came before', { free: 12, beside: 32 },
    [[0, resetAlone(8)], [1, refused({ '7d': [null, 8] })], [2, refused({ '5h': [null, 20], '7d': [null, 12] })]]],
  ['a refusal of the week ends at its reset, not at the allowed window\'s', { free: 12, beside: 30 }, [[0, refused({ '5h': [null, 200, OK], '7d': [null, 12, NO] })]]],
  ['a refusal of two windows holds until the later reset', { free: 20, beside: 30 }, [[0, refused({ '5h': [null, 10, NO], '7d': [null, 20, NO] })]]],
  ['a refusal of the week leaves an earlier one of the session', { free: 20, beside: 31 }, [[0, refused5h(20)], [1, refused({ '7d': [null, 10, NO] })]]],
  ['a refusal that allows the week ends the one that was held by it', 1,
    [[0, refused({ '5h': [null, 20], '7d': [null, 10] })], [1, refused({ '7d': [null, null, OK] })]]],
  ['a response that is served ends a refusal whose reset has passed', 25,
    [[0, refused5h(20)], [18, refused({ '7d': [null, 10] })], [25, answers({ '5h': [1, 325] })]]],
  ['a reset stated alone ends a refusal within a long staleness', { free: 360, beside: DAY }, [[0, refused5h()], [100, resetAlone(360)]], { statusStale: DAY }],
  ['a refusal with no reading of the window it left out runs to its staleness', 32,
    [[0, answers({ '5h': [20, 200], '7d': [20, 15] })], [1, reads(20)], [2, refused()]]],
  ['a refusal naming none does not end at the reset of a window the plan no longer meters', 30,
    [[0, reads(20, 10)], [0, answers({ '7d': [10] })], [0, refused({ '5h': [null, 20] })]]],
  ['one naming none keeps the only window metered beside a refusal of the session', 133,
    [[0, reads(20, 290)], [98, resetAlone(395)], [99, resetAlone(98)], [100, refused5h()], ...namelessOnTheWeek]],
  ['and beside a refusal of the week', 32,
    [[0, refused({ '7d': [null, null, NO] })], [1, reads(20)], [2, refused()], [3, resetAlone(5, '7d')]]],
  ['a refusal is not shortened by the capped window it allows', 30,
    [[0, refused({ '5h': [99, 29, OK], '7d': [50, 450, NO] })]], { cap: { unified5h: 0.9 } }],
  ['the reset stored for a window dates the refusal that reads it with none', 13, [[0, answers({ '7d': [50, 13] })], [4, refused({ '7d': [99] })]]],
  ['a weekly reading of 0% after a nameless refusal ends it', { free: 33, polled: 58 },
    [[0, resetAlone(29, '7d')], [28, refused({ '5h': [97] })], [33, answers({ '7d': [0] })]]],
  ['a reading of both windows ends the refusal before it', { free: 13, polled: 33 },
    [[0, answers({ '7d': [99] })], [3, refused({ '7d': [100] })], [11, resetAlone(12)], [13, answers({ '5h': [97, 35], '7d': [0] })]]],
  ['a refusal past a reading\'s reset ends at its own', { free: 25, beside: { free: 25, polled: 47 } }, [[3, reads(50, 11)], [17, refused5h(25)]]],
]);

// --- A 5-hour window that is no longer listed

table([
  ['a probe that lists no session window ends its refusal while the reset is ahead', 13, [[0, reads(20, 200)], [11, refused()], [13, weekOnly]]],
  ['also where that reset came alone, after one past the window and a passed one', 25,
    [[0, reads(99)], [20, resetAlone(310)], [21, resetAlone(0)], [22, resetAlone(290)], [23, refused5h()], [25, weekOnly]]],
  ['and where the refusal stated it after them', 25,
    [[0, reads(99)], [20, resetAlone(310)], [21, resetAlone(0)], [22, refused5h(250)], [25, weekOnly]]],
  ['and sooner than the one stated with the reading', 17, [[1, reads(20, 291)], [2, resetAlone(1)], [3, refused5h(250)], [17, weekOnly]]],
  ['and later than one stated alone that has passed since', 6, [[0, resetAlone(5)], [1, refused5h(201)], [6, weekOnly]]],
  ['and where a reading stated it after a passed one', 5, [[0, reads(20, 200)], [1, resetAlone(0)], [2, reads(20, 250)], [3, refused5h()], [5, weekOnly]]],
  ['and where it was stated again after a passed one', 5, [[0, reads(20, 200)], [1, resetAlone(0)], [2, resetAlone(200)], [3, refused5h()], [5, weekOnly]]],
  ['not after a reading that states no reset', 41, [[0, resetAlone(5)], [10, reads(20)], [11, refused5h()], [13, weekOnly]]],
  ['nor where the reset had passed when it was stated', 32, [[0, resetAlone(0)], [1, reads(20)], [2, refused()], [3, weekOnly]]],
  ['nor where the last reset stated before the refusal has passed', 32, [[0, reads(20, 290)], [1, resetAlone(1)], [2, refused()], [3, weekOnly]]],
  ['nor where that last one had passed when it was stated', 33, [[1, reads(20, 291)], [2, resetAlone(1)], [3, refused5h()], [17, weekOnly]]],
  ['also with a reading since that states no reset', 33, [[0, reads(20, 290)], [1, resetAlone(0)], [2, reads(20)], [3, refused5h()], [5, weekOnly]]],
  ['also where the reset ahead is past the window', 33, [[0, reads(20, 400)], [1, resetAlone(0)], [2, reads(20)], [3, refused5h()], [5, weekOnly]]],
  ['also after one stated alone past the window', 52,
    [[0, reads(99)], [20, resetAlone(310)], [21, resetAlone(0)], [22, refused5h()], [25, weekOnly]]],
  ['nor where a refusal naming none stated it', 33, [[1, reads(99, 291)], [2, refused({ '5h': [null, 1] })], [3, refused()], [17, weekOnly]]],
  ['nor where a refusal of the week stated it', 81,
    [[3, reads(93, 173)], [6, refused({ '5h': [null, 2], '7d': [null, null, NO] })], [51, refused5h()], [52, weekOnly]]],
  ['nor where the window was never read', 41, [[0, answers({ '7d': [10] })], [11, refused5h()], [13, weekOnly]]],
  ['nor where the reading had no reset', 32, [[0, reads(99)], [2, refused()], [4, weekOnly]]],
  ['nor where the reset passed before the refusal', 50, [[0, answers({ '5h': [50, 10], '7d': [20, 3000] })], [20, refused5h()], [21, weekOnly]]],
  ['nor where the refusal stated a reset already past', 30, [[0, refused5h(-3)], [1, weekOnly]]],
  ['nor where the reset stated with the refusal has passed, though an earlier one is ahead', 31, [[0, resetAlone(200)], [1, refused5h(5)], [10, weekOnly]]],
  ['a refusal whose reset has passed is over at that probe', 2, [[0, refused5h(1)], [2, weekOnly]]],
  ['a refusal naming none that is held by the week outlasts that probe', 25, [[0, refused({ '5h': [null, 200], '7d': [null, 25] })], [2, weekOnly]]],
  ['a refusal by the week alone outlasts that probe, though one of the session came before', 32,
    [[0, refused({ '5h': [99, null, NO], '7d': [20] })], [1, answers({ '7d': [21] }, OK)], [2, refused({ '7d': [22] })], [4, weekOnly]]],
  ['a refusal near the end of a spent reading outlasts that probe', 320,
    [[0, answers({ '5h': [99], '7d': [20] })], [290, refused5h()], [300, polled], [301, weekOnly]]],
  ['nor where a sooner one stated alone has passed, though the reading\'s is ahead', 60,
    [[0, reads(99, 60)], [11, resetAlone(15)], [30, refused5h()], [31, weekOnly]]],
  ['a weekly response after a refusal naming none does not end it', { free: 31, polled: 11 },
    [[0, answers({ '5h': [20, 8], '7d': [20] })], [1, refused()], [11, answers({ '7d': [21] })]]],
  ['nor does a probe after a weekly refusal with a passed reset', 34,
    [[0, resetAlone(263, '7d')], [1, refused({ '5h': [99, null, NO] })], [4, refused({ '7d': [99, 1] })], [10, answers({ '7d': [0] })], [11, probe({ '7d': [50] })]]],
  ['nor does one whose spent week explains the refusal', 41, [[0, reads(20, 200)], [11, refused()], [13, probe({ '7d': [99] })], [14, answers({ '7d': [50] })]]],
  ['a refusal on a plan with no session window outlasts such a probe', 65, [[0, weekOnly], [35, refused({ '5h': [null, 39] })], [54, weekOnly]]],
  ['a refusal outlasts a probe that lists no weekly window of a family', 31, [[0, answers({ '7d_oi': [20, 5000] })], [1, refused()], [2, probe({ '5h': [20], '7d': [20] }, [])]]],
  ['a spent reading left from before a plan change is held for its window under a cap', { free: 300, polled: 3 },
    [[0, answers({ '5h': [95], '7d': [20] }, OK)], [1, answers({ '7d': [20] }, OK)], [2, cap({ unified5h: 1 })], [3, cap({ unified5h: 0.9 })]], { cap: { unified5h: 0.9 } }],
]);

// --- A family's weekly window

const FABLE_CAP = { unified7dFable: 0.9 };
/** @param {number} reset */
const familyRefused = reset => refused({ '5h': [null, null, OK], '7d': [null, null, OK], '7d_oi': [null, reset, NO] });
table([
  ['a spent family reading under no cap is held while it is fresh', 30, [[0, answers({ '7d_oi': [99, DAY] })]], { model: FABLE }],
  ['a reset outlasts a family reading that went stale', { free: 60, polled: 75 }, [[0, answers({ '7d_oi': [99, 60] })], [45, answers({ '7d_oi': [99] })]], { model: FABLE }],
  ['the reset of a stale family reading dates one at a new cap', { free: 500, polled: 40 + WEEK },
    [[0, answers({ '7d_oi': [99, 500] })], [40, am => { cap(FABLE_CAP)(am); answers({ '7d_oi': [95] })(am); }]], { model: FABLE }],
  ['a family at its cap is free from its reset, though a refusal states the next one', 1500,
    [[0, answers({ '7d_oi': [95, 20] })], [1500, refused({ '5h': [null, null, OK], '7d': [null, null, OK], '7d_oi': [null, 11000, NO] })]], { model: FABLE, cap: FABLE_CAP }],
  ['but not where that refusal reads it spent', 11000,
    [[0, answers({ '7d_oi': [95, 20] })], [1500, refused({ '5h': [1, 1700, OK], '7d': [52, 9000, OK], '7d_oi': [101, 11000, NO] })]], { model: FABLE, cap: FABLE_CAP }],
  ['a family reset past its week holds a later capped reading, though one stated alone has passed', 18000,
    [[0, answers({ '7d_oi': [50, 18000] })], [4000, resetAlone(2000, '7d_oi')], [6000, answers({ '7d_oi': [95] })]], { model: FABLE, cap: FABLE_CAP }],
  ['a family reset stated for the next week dates a reading once the cap is gone', WEEK + 10,
    [[0, answers({ '7d_oi': [95] })], [60, resetAlone(WEEK + 10, '7d_oi')], [WEEK + 1, polled], [WEEK + 2, cap(undefined)], [WEEK + 2, answers({ '7d_oi': [99] })]],
    { model: FABLE, cap: FABLE_CAP }],
  ['a passed weekly reset does not end a family refusal', 9417,
    [[0, answers({ '7d': [30, 9397], '7d_oi': [99] })], [8096, resetAlone(8048, '7d')], [9387, refused({ '7d_oi': [99, null, NO] })]], { model: FABLE }],
  ['a family refusal with a passed reset leaves the reading the one still ahead', 500,
    [[0, answers({ '7d_oi': [null, 500] })], [10, answers({ '7d_oi': [95] })], [20, familyRefused(5)]], { model: FABLE, cap: FABLE_CAP }],
  ['a family reset stated with its refusal dates a later capped reading, though one stated alone since had passed', 3600,
    [[0, familyRefused(3600)], [1800, resetAlone(1200, '7d_oi')], [2400, answers({ '7d_oi': [99] })]], { model: FABLE, cap: FABLE_CAP }],
]);

// --- Codex sessions: several limits, their lengths, and redemptions

const CODEX = { codex: true };
const CAPPED = { codex: true, cap: 0.9 };
const long = 330;
table([
  ['a Codex reset stated with room left does not end a later reading', 320, [[7, codex({ '5h': [1, 307] })], [20, codex({ '5h': [99] })]], CODEX],
  ['nor one a probe reports', 320, [[7, codex({ '5h': [1, 307] })], [20, codexProbe({ '5h': [99] })]], CODEX],
  ['a limit of 330 minutes holds for its own length', long, [[0, codex({ '5h': [99, null, long] })]], CODEX],
  ['a weekly window holds for the length stated last', 10010, [[0, codex({ '7d': [99] })], [10, codex({ '7d': [99, null, 10000] })]], CODEX],
  ['a longer limit\'s reset outlasts the reading of a shorter one', long, [[0, codex({ '5h': [99, long, long] })], [10, codex({ '5h': [99] })]], CODEX],
  ['and its length does, where neither states a reset', long, [[0, codex({ '5h': [99, null, long] })], [10, codex({ '5h': [99, null, 280] })]], CODEX],
  ['a reading of a limit nearly as long holds past that reset', 339, [[0, codex({ '5h': [99, long, long] })], [10, codex({ '5h': [99, null, 329] })]], CODEX],
  ['a longer limit\'s reset outlasts a reading with room and no reset', 331,
    [[0, codex({ '5h': [40, long, long] })], [1, codex({ '5h': [45, null, long] })], [10, codex({ '5h': [95] })]], CAPPED],
  ['the same where the cap comes last', 331,
    [[0, codex({ '5h': [40, long, long] })], [1, codex({ '5h': [45, null, long] })], [10, codex({ '5h': [95] })], [11, cap(0.9)]], CODEX],
  ['but not a reading of 0% between them', 310, [[0, codex({ '5h': [40, long, long] })], [1, codex({ '5h': [0] })], [10, codex({ '5h': [95] })]], CAPPED],
  ['a session reading left behind by a plan change gates nothing under a later cap', 60,
    [[0, codex({ '5h': [15, 30] })], [10, codexProbe({ '5h': [95] })], [15, codex({ '7d': [25] })], [60, cap({ unified5h: 0.9 })]], CODEX],
  ['a probe that lists no session window ends its reading', 10, [[0, codex({ '5h': [99, 240] })], [10, codexProbe({ '7d': [20, 5000] })]], CODEX],
  ['the tightest named limit holds the account', 100,
    [[0, codexProbe({ '7d': [10, 5 * DAY] }, [limit('one', 40, 200)])], [1, codexProbe({ '7d': [10, 5 * DAY] }, [limit('one', 40, 200), limit('two', 99, 100)])]], CODEX],
  ['a named limit that is no longer listed holds nothing', 10,
    [[0, codexProbe({ '7d': [10, 5 * DAY] }, [limit('one', 99, 200)])], [10, codexProbe({ '7d': [10, 5 * DAY] }, [limit('two', 10, 210)])]], CODEX],
  ['a second named limit holds the account under a lower cap', 331,
    [[0, codexProbe({ '7d': [10, 5 * DAY] }, [limit('one', 40, 120)])],
      [1, codexProbe({ '7d': [10, 5 * DAY] }, [limit('one', 95, null), limit('two', 85, null, long)])], [1, cap({ unified5h: 0.8 })]], { codex: true, cap: { unified5h: 0.9 } }],
  ['a limit read at 0% leaves no reset for its next reading', 360,
    [[0, codexProbe({ '7d': [10, 5 * DAY] }, [limit('one', 40, 120)])], [5, codexProbe({ '7d': [10, 5 * DAY] }, [limit('one', 0, null), limit('two', 20, null, long)])],
      [10, codexProbe({ '7d': [10, 5 * DAY] }, [])], [60, codexProbe({ '7d': [10, 5 * DAY] }, [limit('one', 95, null)])]], { codex: true, cap: { unified5h: 0.9 } }],

  ['a redeemed reset does not date the next session reading', 321, [[0, codex({ '5h': [20, 329, long] })], [20, redeemed], [21, codex({ '5h': [99] })]], CODEX],
  ['nor the next weekly one, by a probe', 11520, [[0, codex({ '7d': [99, 3 * DAY] })], [1, redeemed], [DAY, codexProbe({ '7d': [95] })]], CAPPED],
  ['nor by a response', 11520, [[0, codex({ '7d': [99, 3 * DAY] })], [1, redeemed], [DAY, codex({ '7d': [95] })]], CAPPED],
  ['a late answer that repeats the redeemed reset ends at it', 3 * DAY, [[0, codex({ '7d': [99, 3 * DAY] })], [5, redeemed], [6, codex({ '7d': [99, 3 * DAY] })]], CODEX],
  ['and does not date the reading after it', 10 + WEEK, [[0, codex({ '7d': [99, 500] })], [5, redeemed], [6, codex({ '7d': [99, 500] })], [10, codex({ '7d': [99] })]], CODEX],
  ['nor where it repeats it rounded to the next second', 10 + WEEK, [[0, codex({ '7d': [99, 500] })], [5, redeemed], [6, codex({ '7d': [99, 500 + 1 / 60] })], [10, codex({ '7d': [99] })]], CODEX],
  ['nor after a first reading of the new week', 4 + WEEK,
    [[0, codex({ '7d': [99, 3 * DAY] })], [1, redeemed], [2, codex({ '7d': [1, WEEK + 1] })], [3, codex({ '7d': [10, 3 * DAY] })], [4, codex({ '7d': [99] })]], CODEX],
  ['nor after one of 1% that states none', 4 + WEEK,
    [[0, codex({ '7d': [99, 3 * DAY] })], [1, redeemed], [2, codex({ '7d': [1] })], [3, codex({ '7d': [10, 3 * DAY] })], [4, codex({ '7d': [99] })]], CODEX],
  ['nor after one that leaves out the reset of the new week', 9 + WEEK,
    [[0, codex({ '7d': [99, 500] })], [5, redeemed], [6, codex({ '7d': [1, WEEK + 6] })], [7, codex({ '7d': [2] })], [8, codex({ '7d': [99, 500] })], [9, codex({ '7d': [99] })]], CODEX],
  ['nor with the clock set back between the two', WEEK - 10,
    [[0, codex({ '7d': [99, 500] })], [5, redeemed], [-15, codex({ '7d': [99, 500] })], [-10, codex({ '7d': [99] })]], CODEX],
]);

// --- The clock set back

table([
  ['a reset outlasts a reading seen again after the clock went back', 240, [[0, reads(99, 240)], [-20, reads(99)]]],
  ['a refusal seen before the clock went back is held from its own time', 90, [[60, refused5h()], [0, reads(99, 40)]]],
  ['a reading seen before the clock went back is held for its window', 300, [[0, reads(99)], [-20, refused5h()]]],
  ['a Codex limit read again after the clock went back is held for its length', 329, [[0, codex({ '5h': [99, null, long] })], [-1, codex({ '5h': [99, null, long] })]], CODEX],
  ['a redeemed reset that has passed is a new one where the clock went back', 320,
    [[0, codex({ '5h': [99, 320] })], [1, redeemed], [2, codexProbe({ '7d': [20, 5000] })], [321, polled], [5, codex({ '5h': [99, 320] })], [6, codex({ '5h': [99] })]], CODEX],
]);

// --- One saved field damaged

const noSessionTime = { unified5hSeenAt: null };
const noSessionReset = { unified5hReset: null };
/** @type {Step[]} */
const codexSpentAfterReset = [[0, codex({ '5h': [20, 60] })], [10, codexProbe({ '5h': [99] })]];
table([
  ['a spent reading whose time is lost is held from the restart, not to a reset from before it', 311, [...codexSpentAfterReset, [11, damaged(noSessionTime)]], CAPPED],
  ['the same where that time is not a number', 311, [...codexSpentAfterReset, [11, damaged({ unified5hSeenAt: 'x' })]], CAPPED],
  ['the same with the clock set back', 285, [...codexSpentAfterReset, [-15, damaged(noSessionTime)]], CAPPED],
  ['the same after a redemption and its late answer', 316,
    [[0, codex({ '5h': [99, 60] })], [5, redeemed], [6, codex({ '5h': [99, 60] })], [10, codexProbe({ '5h': [99] })], [16, damaged(noSessionTime)]], CAPPED],
  ['the same where the added fields are lost and the reading keeps its time', { free: 310, orAt: 311 }, [...codexSpentAfterReset, [11, asBefore()]], CAPPED],
  ['the same where only the times in them are lost', { free: 310, orAt: 311 }, [...codexSpentAfterReset, [11, statedTimesLost]], CAPPED],
  ['a longer limit\'s reset survives an unreadable record', long, [[0, codex({ '5h': [40, long, long] })], [1, unreadable()], [10, codex({ '5h': [95] })]], CAPPED],
  ['its length does too, where the reading lost its time', { free: 331, orAt: 340 },
    [[0, codex({ '5h': [40, null, long] })], [1, damaged(noSessionTime)], [10, codex({ '5h': [95] })]], CAPPED],
  ['and where it lost its value after a redemption', { free: 332, orAt: 340 },
    [[0, codex({ '5h': [40, 320] })], [1, redeemed], [2, codex({ '5h': [40, null, long] })], [3, damaged({ unified5h: 'x' })], [10, codex({ '5h': [95] })]], CAPPED],
  ['an unreadable record leaves the reading its window', 300, [[0, reads(99, 240)], [1, resetAlone(60)], [2, unreadable()]], { cap: 0.9 }],
  ['a record that is absent leaves the last reset stated', 60, [[0, reads(99, 240)], [1, resetAlone(60)], [2, asBefore()]], { cap: 0.9 }],
  ['a refusal\'s sooner reset ends a reading whose record was unreadable', 74, [[0, reads(99, 173)], [6, unreadable()], [8, refused5h(74)]]],
  ['a refusal\'s reset survives an unreadable record and holds the reading after it', 350,
    [[0, refused5h(350)], [1, unreadable()], [3, reads(99)], [20, resetAlone(400)]]],
  ['a reading that lost its time and its record is held from the restart', 305, [[0, reads(99, 200)], [5, unreadable(noSessionTime)]]],
  ['a reset stated after that ends it', 20, [[0, reads(99, 12)], [2, unreadable(noSessionTime)], [20, resetAlone(14)]]],
  ['and ends a refusal', { free: 14, beside: 30 }, [[0, refused5h(8)], [5, unreadable(noSessionTime)], [14, resetAlone(8)]]],
  ['a saved reset far ahead ends the hold no later than a window', { free: 300 }, [[0, reads(99, 240)], [1, unreadable({ unified5hReset: 1e300 })]]],
  ['a refusal whose reset has no record ends at a probe that lists no session window', 2, [[0, refused5h(20)], [1, asBefore()], [2, weekOnly]]],
  ['a saved reset of 1 with no record has passed', 1, [[0, reads(99, 240)], [1, asBefore({ unified5hReset: 1 })]]],
  ['one of 0 is no reset', 300, [[0, reads(99, 240)], [1, asBefore({ unified5hReset: 0 })]]],
  ['a reset stated alone ends a reading that lost its time before a cap holds it', 250,
    [[0, reads(50)], [1, damaged(noSessionTime)], [5, resetAlone(200)], [250, cap(0.4)]]],
  ['also where it lost its record, after a passed one', 320,
    [[0, reads(95)], [5, asBefore(noSessionTime)], [10, resetAlone(5)], [20, cap(0.9)], [20, polled]]],
  ['a family reading that lost its time is held from when it is next asked about, not to a reset from before it', 20 + WEEK,
    [[0, answers({ '7d_oi': [95, 7000] })], [5, resetAlone(10, '7d_oi')], [20, damaged({ unified7dFableSeenAt: null })], [20, polled]], { model: FABLE, cap: FABLE_CAP }],
  ['but to the reset of a refusal', 7000,
    [[0, answers({ '7d_oi': [95] })], [1, familyRefused(7000)], [5, resetAlone(10, '7d_oi')], [20, damaged({ unified7dFableSeenAt: null })]], { model: FABLE, cap: FABLE_CAP }],
  ['a refusal whose separate reset is lost outlasts a probe that lists no session window', 30, [[0, refused5h(240)], [20, damaged(noSessionReset)], [22, weekOnly]]],
  ['a reset far past any window does not let an earlier one end a refusal', 78,
    [[0, resetAlone(45)], [3, resetAlone(5)], [20, refused5h()], [48, refused()], [48, damaged({ unified5hReset: 8e15 })]]],
  ['a usage that cannot be read holds nothing', 1, [[0, reads(99, 240)], [1, damaged({ unified5h: 'x' })]]],
  ['a reading from ahead of the clock is held from the restart', 170, [[0, reads(99)], [-130, damaged({})]]],
  ['a refusal whose reading is lost keeps its reset', 120, [[0, refused({ '5h': [100, 120, NO] })], [60, damaged({ unified5h: 'x' })]], { statusStale: DAY }],
  ['a refusal whose status is not text is still one', 30, [[0, refused()], [10, damaged({ unifiedStatus: 1 })]]],
  ['a refusal whose windows are lost is about both', 25,
    [[0, refused({ '5h': [50, 10, NO], '7d': [50, 25, NO] })], [1, damaged({ unifiedStatusWindows: 'x' })]]],
  ['a refusal whose time is lost is held from the restart', 40, [[0, refused()], [10, damaged({ unifiedStatusSeenAt: null })]]],
]);

// One field of the record saved beside a window's reset, null or unreadable.
// Null reads as never stated. An unreadable one makes the record unreadable, and
// the window ends at the latest of its bound and the resets that can be read.
/** @param {string} field @param {unknown} value @param {string} [key] @returns {Damage} */
const inRecord = (field, value, key = 'unified5h') => ({
  damage: saved => {
    assert.ok(saved.resetMarks[key][field] != null, `no ${field} was saved`);
    saved.resetMarks[key][field] = value;
  },
});
/** @type {Step[]} */
const soonerResetAlone = [[0, reads(99, 240)], [1, resetAlone(60)]];
/** @type {Step[]} */
const passedResetAlone = [[1, reads(20, 291)], [2, resetAlone(1)], [3, refused5h()]];
/** @type {Step[]} */
const passedAfterOnePastWindow = [[0, reads(20, 290)], [100, resetAlone(395)], [101, resetAlone(100)], [102, refused5h()]];
/** @type {Step[]} */
const weekRedeemed = [[0, codex({ '7d': [99, 500] })], [5, redeemed]];
table([
  ['the reset stated with a reading, null in the record, leaves the one stated alone', 60, [...soonerResetAlone, [2, inRecord('own', null)]]],
  ['unreadable, it leaves the reading its window', 300, [...soonerResetAlone, [2, inRecord('own', 'x')]]],
  ['unreadable beside a refusal, it leaves the resets that can be read', 350,
    [[0, refused5h(400)], [1, resetAlone(350)], [2, inRecord('own', 'x')], [60, reads(99)]]],
  ['the time a reset was stated with a reading, null in the record, leaves that reset', 240, [[0, reads(99, 240)], [1, inRecord('ownAt', null)]]],
  ['unreadable, it leaves the reading its window too', 300, [[0, reads(99, 240)], [1, inRecord('ownAt', 'x')]]],
  ['the note that a passed reset came last, null in the record, still keeps a probe from ending the refusal', 33,
    [...passedResetAlone, [4, inRecord('passedLast', null)], [17, weekOnly]]],
  ['also unreadable', 33, [...passedResetAlone, [4, inRecord('passedLast', 'x')], [17, weekOnly]]],
  ['also missing', 33, [...passedResetAlone, [4, inRecord('passedLast', undefined)], [17, weekOnly]]],
  ['also where another part of the record is unreadable', 33, [...passedResetAlone, [4, inRecord('own', 'x')], [17, weekOnly]]],
  ['also where the reset kept from such a record is past the window', 132, [...passedAfterOnePastWindow, [103, inRecord('own', 'x')], [105, weekOnly]]],
  ['the same where the time in it is unreadable', 132, [...passedAfterOnePastWindow, [103, inRecord('ownAt', 'x')], [105, weekOnly]]],
  ['the same where the last reset beside it is', 132, [...passedAfterOnePastWindow, [103, damaged({ unified5hReset: 'x' })], [105, weekOnly]]],
  ['a refusal naming none after such a restart keeps the only window metered', 133,
    [[0, reads(20, 290)], [100, refused5h(395)], [101, damaged({ unified5hReset: 'x' })], ...namelessOnTheWeek]],
  ['a redeemed reset, null in the record, dates the next reading', 500, [...weekRedeemed, [6, inRecord('redeemed', null, 'unified7d')], [10, codex({ '7d': [99] })]], CODEX],
  ['unreadable, it does not date it', 10 + WEEK, [...weekRedeemed, [6, inRecord('redeemed', 'x', 'unified7d')], [10, codex({ '7d': [99] })]], CODEX],
  ['with no reset stored beside it, an unreadable record forgets it, and a late answer dates the next reading', 500,
    [...weekRedeemed, [6, codexProbe({ '7d': [1] })], [7, { damage: row => { row.resetMarks.unified7d.own = 'x'; } }], [8, codex({ '7d': [99, 500] })], [10, codex({ '7d': [99] })]], CODEX],
  ['a redeemed reset beside a different last one does not date the next reading', 10 + WEEK,
    [[0, codex({ '7d': [99, 500 + WEEK] })], [5, redeemed], [6, damaged({ unified7dReset: time(500) })], [10, codex({ '7d': [99] })]], CODEX],
  ['nor does the one it was stated with', 10 + WEEK,
    [[0, codex({ '7d': [99, 500 + WEEK] })], [1, damaged({ unified7dReset: time(500) })], [5, redeemed], [10, codex({ '7d': [99] })]], CODEX],
  ['a refusal whose lost reading is saved unreadable runs to its staleness', 30,
    [[0, refused({ '5h': [100, 20, NO] })], [5, damaged({ unified5h: 'x' })], [10, inRecord('damaged', 'x')]]],
]);

// No single damaged field frees the account sooner than the undamaged row does,
// nor holds it past one window from the restart. A usage that cannot be read is
// unknown and holds nothing, and a status or a record that is gone says nothing
// was stored, so those are left out.
const UNREADABLE = ['x', true, [], -5, 0, 1e300];
/** The paths of the window fields in a saved quota. @param {Obj} value @param {string[]} [path] @returns {string[][]} */
const pathsIn = (value, path = []) => Object.entries(value).flatMap(([key, v]) => {
  if (v == null || (!path.length && (/^unified(5h|7d)$|^unifiedStatus$/.test(key) || !(PLAIN.includes(key) || added.includes(key))))) return [];
  const here = [...path, key];
  return [here, ...(typeof v === 'object' && !Array.isArray(v) ? pathsIn(v, here) : [])];
});
/** @type {[string, number, Step[], Settings?][]} */
const saved = [
  ['a reading with a reset', 240, [[0, reads(99, 240)]]],
  ['a reading with none', 300, [[0, reads(99)]]],
  ['a refusal with a reset', 20, [[0, refused5h(20)]]],
  ['a refusal with none', 30, [[0, refused()]]],
  ['a Codex reading with no reset, after one with a reset', 310, codexSpentAfterReset, CAPPED],
  ['a shorter Codex limit, after a longer one with a reset', long, [[0, codex({ '5h': [99, long, long] })], [10, codex({ '5h': [99] })]], CAPPED],
  ['a Codex reading after a redemption and its late answer', 310,
    [[0, codex({ '5h': [99, 60] })], [5, redeemed], [6, codex({ '5h': [99, 60] })], [10, codexProbe({ '5h': [99] })]], CAPPED],
];
for (const [title, end, steps, settings = {}] of saved) {
  test(`one damaged field, in a row with ${title}`, t => {
    startClock(t);
    const restart = steps[steps.length - 1][0] + 1;
    const latest = Math.max(end, restart + (settings.codex ? long : 300));
    const paths = pathsIn(replay(t, steps, settings, {}).exportQuotaState()[0].quota);
    const wrong = [];
    for (const path of paths) for (const value of UNREADABLE) {
      const damage = (/** @type {Obj} */ quota) => { path.slice(0, -1).reduce((o, key) => o[key], quota)[path[path.length - 1]] = value; };
      const [held, free] = [end - 1, latest].map(m => {
        const am = replay(t, [...steps, [restart, { damage }]], settings, {});
        t.mock.timers.setTime(time(m));
        return !alone(am, settings) === (m < end);
      });
      if (!held || !free) wrong.push(`${path.join('.')} = ${JSON.stringify(value)}: ${held ? `held past ${latest}` : `free before ${end}`}`);
    }
    assert.ok(paths.length, 'no field was damaged');
    assert.deepEqual(wrong, []);
  });
}

// --- What a reset credit is worth: the weekly reset it is valued by, or null for unknown

/** @type {[title: string, reset: number|null, steps: Step[], asked?: number][]} */
const credits = [
  ['a weekly reset values a credit', 5 * DAY, [[0, codex({ '7d': [78, 5 * DAY] })]]],
  ['a weekly probe with no reset leaves a credit without a value', null, [[0, codex({ '7d': [78, 5 * DAY] })], [10, codexProbe({ '7d': [100] })]]],
  ['the same where the row was damaged before the probe', null,
    [[0, codex({ '7d': [78, 5 * DAY] })], [5, damaged({ unified7dSeenAt: null })], [10, codexProbe({ '7d': [100] })]]],
  ['the same with the clock set back before the probe', null, [[0, codex({ '7d': [78, 5 * DAY] })], [-10, codexProbe({ '7d': [100] })]]],
  ['a response that leaves the reset out keeps the value', 5 * DAY, [[0, codex({ '7d': [78, 5 * DAY] })], [10, codex({ '7d': [100] })]]],
  ['a probe with a reset gives the value again', 6 * DAY,
    [[0, codex({ '7d': [78, 5 * DAY] })], [10, codexProbe({ '7d': [100] })], [20, codexProbe({ '7d': [100, 6 * DAY] })]]],
  ['a saved reading time that is damaged leaves the value', 5 * DAY, [[0, codex({ '7d': [78, 5 * DAY] })], [5, damaged({ unified7dSeenAt: null })]]],
  ['a saved reset that is damaged values nothing', null, [[0, codex({ '7d': [78, 5 * DAY] })], [5, unreadable({ unified7dReset: 'x' })]]],
  ['a probe with no reset after a redemption leaves no value', null,
    [[0, codex({ '7d': [100, 3 * DAY] })], [5, redeemed], [10, codexProbe({ '7d': [1] })]]],
  ['nor does a late answer from before the redemption leave one to the next probe', null,
    [[0, codex({ '7d': [100, 3 * DAY] })], [5, redeemed], [6, codex({ '7d': [100, 3 * DAY] })], [10, codexProbe({ '7d': [1] })]]],
  ['nor with the clock set back between them', null,
    [[0, codex({ '7d': [100, 3 * DAY] })], [5, redeemed], [-15, codex({ '7d': [100, 3 * DAY] })], [-10, codexProbe({ '7d': [1] })]]],
];
for (const [title, reset, steps] of credits) {
  test(`credit: ${title}`, t => {
    startClock(t);
    const now = steps[steps.length - 1][0];
    const got = Object.fromEntries(Object.entries(MODES).map(([name, mode]) => {
      const days = daysToReset(replay(t, steps, CODEX, mode).accounts[0], time(now));
      return [name, days == null ? null : Math.round(days * DAY) + now];
    }));
    const want = { free: reset, restarted: reset, polled: reset };
    assert.deepEqual(got, want);
  });
}

// --- Which of two accounts, a and b, each request goes to

/** @param {0|1} account @param {number|null} pct @param {number|null} [reset] */
const week = (account, pct, reset) => answers({ '7d': [pct, reset] }, undefined, account);
const REQUEST = 'request';
/** @type {[title: string, picks: string, steps: [number, Said|typeof REQUEST][]][]} */
const fleets = [
  ['a reading that outlasts a sooner reset ranks by its own once that has passed', 'a',
    [[0, week(0, 50, 3 * DAY)], [0, week(1, 50, 5 * DAY)], [60, week(0, null, DAY)], [DAY, REQUEST]]],
  ['time alone moves no traffic when a sooner reset passes', 'aaaa',
    [[0, week(0, 50, 6 * DAY)], [0, week(1, 50, 4 * DAY)], [60, week(0, null, 2 * DAY)], [60, REQUEST], [60, REQUEST], [2 * DAY, REQUEST], [2 * DAY + 1, REQUEST]]],
  ['nor where the reading stated no reset', 'aaaa',
    [[0, week(0, 50)], [0, week(1, 50, 4 * DAY)], [60, week(0, null, 8 * DAY)], [120, week(0, null, 2 * DAY)],
      [120, REQUEST], [120, REQUEST], [2 * DAY, REQUEST], [2 * DAY + 1, REQUEST]]],
  ['a rollover is measured from the last reset stated, though it had passed', 'ab',
    [[0, week(0, 50, 4 * DAY)], [0, week(1, 99, 3 * DAY)], [DAY / 2, week(0, null, 1.5 * DAY)], [1.5 * DAY, REQUEST],
      [1.5 * DAY + 1, week(0, null, 3.5 * DAY)], [3 * DAY, REQUEST]]],
];
for (const [title, picks, steps] of fleets) {
  test(`routing: ${title}`, t => {
    startClock(t);
    // Which windows the last requests saw is not saved, so the restarts come before the first one.
    const first = steps.findIndex(([, step]) => step === REQUEST);
    const got = Object.fromEntries(Object.entries(MODES).map(([name, { polls, restarts }]) => {
      const routing = (/** @type {AccountManager} */ am) => { am.expiryRouting = { ...am.expiryRouting, enabled: true, preempt: true, tolerance: 1 }; return am; };
      let am = routing(manager({}, 2)), served = '';
      steps.forEach(([minute, step], i) => {
        if (polls && i) for (const m of pollsBetween(steps[i - 1][0], minute)) { t.mock.timers.setTime(time(m)); am.getStatus(); }
        if (restarts && i && i <= first && steps[i - 1][0] < minute) {
          t.mock.timers.setTime(time((steps[i - 1][0] + minute) / 2));
          am = routing(restarted(am, {}));
        }
        t.mock.timers.setTime(time(minute));
        if (typeof step === 'function') step(am);
        else served += am.getActiveAccount(null, OPUS)?.name;
        if (restarts && i < first) am = routing(restarted(am, {}));
      });
      return [name, served];
    }));
    const want = { free: picks, restarted: picks, polled: picks };
    assert.deepEqual(got, want);
  });
}
