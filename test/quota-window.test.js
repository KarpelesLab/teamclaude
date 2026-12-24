// When an account row that an older version saved is free again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { NOW, DAY, oauth, codex } from '../test-helpers/quota-table.js';
import { SAVED_QUOTAS } from '../test-helpers/saved-quotas.js';

const MIN = 60_000;
const at = (/** @type {number} */ minute) => NOW + minute * MIN;
const roundTrip = (/** @type {unknown} */ v) => JSON.parse(JSON.stringify(v));

/** @param {any} t @param {Record<string, any>} quota @param {Record<string, any>} entry @param {number} minute */
function restoredAt(t, quota, entry, minute) {
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ['Date'], now: at(minute) });
  const am = new AccountManager([{ ...entry, id: 'id-a', expiresAt: NOW + 90 * DAY }], 0.98, { familyStaleMs: 30 * MIN, statusStaleMs: 30 * MIN });
  const { accountId, provider } = entry;
  am.restoreQuotaState(roundTrip([{ id: 'id-a', accountId, provider, quota }]));
  return am;
}

test('a row an older version saved ends no sooner than it did there', t => {
  const FABLE = 'claude-fable-5';
  const entries = { claude: oauth, fable: { ...oauth, maxUsage: { unified7dFable: 0.9 } }, codex };
  const got = {}, want = {};
  for (const { name, entry, quota, from, writerEnd, end } of SAVED_QUOTAS) {
    const am = restoredAt(t, quota, entries[entry], from);
    const free = (/** @type {number} */ ms) => { t.mock.timers.setTime(ms); return am.unavailableReason(am.accounts[0], entry === 'fable' ? FABLE : null) == null; };
    got[name] = { before: free(at(end) - 1), atEnd: free(at(end)) };
    want[name] = { before: false, atEnd: true };
    assert.ok(writerEnd == null || end >= writerEnd, name);
  }
  assert.deepEqual(got, want);
});
