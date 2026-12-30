import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';

export const HOUR = 3600_000;
export const DAY = 24 * HOUR;
// A fixed instant on a whole second, so a reset header (epoch seconds) and the
// stored reset (ms) name the same moment.
export const NOW = Date.UTC(2026, 10, 2, 12);
export const secs = (/** @type {number} */ ms) => String(Math.floor(ms / 1000));

// The constructor's default, pinned so TEAMCLAUDE_FAMILY_STALE_MS or
// TEAMCLAUDE_STATUS_STALE_MS in the shell cannot move a boundary.
export const STALE_MS = 30 * 60_000;

export const oauth = { name: 'a', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: NOW + 30 * DAY };
export const codex = { ...oauth, provider: 'codex', accountId: 'a-id' };

/**
 * @param {{ mock: { calls: Array<{ arguments: any[] }> } }} fn
 * @param {number} n  leading arguments kept after the account index
 */
const observations = (fn, n) => fn.mock.calls.map(c => c.arguments.slice(1, 1 + n))
  .sort((x, y) => String(x[0]).localeCompare(String(y[0])));

/**
 * Run a quota reader over a table. Each row gets a fresh one-account manager
 * (`row.config` or `config`) at NOW, seeded from `quota` and `account`; the
 * clock advances `at` ms, `read(am, row.input)` runs, and only the fields in
 * `want` are compared: quota fields; `sessionReset` (a session-reset event
 * is pending), `probing` and `requalify` (those account flags are set), as
 * booleans because their consumers test them for truth; `learned` (the
 * `[window, utilization]` pairs fed to the burn-rate learner); and `outside`
 * (the `[window, utilization, resetAt]` triples fed to the outside-spend
 * tracker, which dates a window by its reset). Each tracker keeps a slot per
 * window, so these are compared sorted by window.
 * @param {import('node:test').TestContext} t
 * @param {{ config: object, read: (am: AccountManager, input: any) => void, rows: Array<{
 *   row: string, config?: object, quota?: object, account?: object, at?: number, input?: any,
 *   want: Record<string, unknown> }> }} table
 */
export function quotaTable(t, { config, read, rows }) {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  for (const row of rows) {
    t.mock.timers.setTime(NOW);
    const am = new AccountManager([row.config ?? config], 0.98, { familyStaleMs: STALE_MS, statusStaleMs: STALE_MS });
    const a = am.accounts[0];
    // Cloned: the sweep deletes from nested maps in place, and rows share seeds.
    Object.assign(a.quota, row.quota && JSON.parse(JSON.stringify(row.quota)));
    Object.assign(a, row.account);
    const learned = t.mock.method(am.burnRateLearner, 'observeUtilization');
    const outside = t.mock.method(am.outsideSpend, 'observe');
    t.mock.timers.setTime(NOW + (row.at ?? 0));
    read(am, row.input);
    /** @type {Record<string, unknown>} */
    const got = {};
    for (const key of Object.keys(row.want)) {
      if (key === 'learned') got[key] = observations(learned, 2);
      else if (key === 'outside') got[key] = observations(outside, 3);
      else if (key === 'sessionReset') got[key] = Boolean(/** @type {any} */ (a).sessionResetPending);
      else if (key === 'probing' || key === 'requalify') got[key] = Boolean(/** @type {any} */ (a)[key]);
      else got[key] = /** @type {any} */ (a.quota)[key];
    }
    assert.deepEqual(got, row.want, row.row);
  }
}
