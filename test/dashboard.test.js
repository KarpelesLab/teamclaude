import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { AccountManager } from '../src/account-manager.js';
import { EventLog, displayText } from '../src/event-log.js';
import { createProxyServer, resolveAccountTarget, callerView } from '../src/server.js';
import {
  renderDashboardHtml, resetPlan, resetCalendar, subscriptionStatus, dashboardCsp, inlineScripts, scopedWeeklyRows, accountTokens,
  accountBadges, thresholdBadgeText,
  sessionRows, filterSessionRows, sortRows, uniqSorted,
  switchRequest, switchOutcome, accountControlRequest, accountControlOutcome, routeRows, problems, STARVED_MIN, STARVED_LIST_MAX,
  thresholdRequest, thresholdPercentText, thresholdOutcome,
  probeIntervalOptions, probeIntervalRequest, probeIntervalOutcome, instanceNameRequest, instanceNameOutcome, instanceAddressRequest, instanceAddressOutcome, linkSelfWithAddress, selfInstanceLabel,
  usageFor, USAGE_VIEWS, backendQuotaRows,
  callerCan, callerNotice, cardNoteKey, accountEmailLine, cardNoteFor, CARD_NOTE_MAX_AGE_MS,
  canRefreshQuota, refreshQuotaRequest, refreshQuotaOutcome,
  codexResetsLeft, codexResetsSummary, canRedeemReset, redeemResetRequest, redeemResetOutcome, resetClickStep, REDEEM_UNCERTAIN_TEXT,
  meterTone, quotaMeter, exhaustedMeter, fableLabel, accountMeters, accountQuotaExhausted, poolSummary, accountGroup, groupLabel, providerTabs,
  fmtUntil, accountState, overviewFleet, trafficScale, requestStrip,
  homeClock, homeWhen, homeDayPart, homeGroups, homeHeadline, homeAlert, homeRunout, homeBroken, homeUsage, homeCost, homeAccountRow, homePoolRow, homeEvents,
  ACCOUNT_STATES, accountStatusText, accountFilter, accountCard,
  isCurrentAccount, quotaCell, quotaRow, quotaLabel, quotaSignIn, quotaSection, nextQuotaSort, fmtAgo,
  LOG_KINDS, mergeLogEvents, filterLogEvents, logEventFailed, logStatusChip, logSearchMatch, logTime, logRow, logEventClient, logEventTone,
  logReading, logCountText,
  providerTone, needsSignIn, fileSignInHint, isLoopbackHost, signInRequest, signInPlan, signInStatusOutcome, removeRequest, removeOutcome,
  clientKeyRequest, clientKeyOutcome, clientKeySetup, clientKeyCheckOutcome,
  peerLinkRequest, peerLinkOutcome, peerTestOutcome, linkSelfOptions, linkBackNotice, instanceLink, parseInstanceLink, linkAddMissing,
  accountSyncRequest, accountSyncUser, accountSyncLine, peerSyncCell, accountSyncApprovalHref, accountSyncSignInOutcome, accountSyncCancelOutcome, accountSyncOutcome,
  builtinProviders, providersRequest, providerCatalog, providerCatalogNotice, providerTiles, providerSearch, providerKindText,
  backendKeyRequest, backendKeyOutcome, acpRequest, acpFailText, acpPrepareView, agentRowView, commandDisplay,
} from '../src/dashboard.js';
import { ProviderSignIns } from '../src/provider-signin.js';
import { logoDataUrl, logoMarkup } from '../src/logo.js';
import { UNAVAILABLE_TEXT } from '../src/status-renderer.js';
import { EVENT_KINDS } from '../src/event-log.js';
import { USAGE_WINDOWS } from '../src/client-usage.js';

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// The page's pure logic is exported and serialized into the script, so these
// exercise the same functions the browser runs.

test('scopedWeekly names the buckets, not a hard-coded pair', () => {
  const rows = scopedWeeklyRows({
    scopedWeekly: {
      sonnet: { utilization: 0.5, resetAt: 100 },
      opus: { utilization: 0.1, resetAt: 200 },
    },
  });
  // A family upstream started metering must appear without a release.
  assert.deepEqual(rows.map(r => r.family), ['opus', 'sonnet']);
  assert.deepEqual(rows[1], { family: 'sonnet', label: 'Sonnet', utilization: 0.5, resetAt: 100 });
});

test('scopedWeekly falls back to the dedicated fields, and never doubles a family', () => {
  // A usage payload with `seven_day_sonnet` but no `limits` array leaves
  // scopedWeekly empty while the dedicated field is set — the bar must still show.
  assert.deepEqual(
    scopedWeeklyRows({ unified7dSonnet: 0.3, unified7dSonnetReset: 9 }),
    [{ family: 'sonnet', label: 'Sonnet', utilization: 0.3, resetAt: 9 }],
  );
  const both = scopedWeeklyRows({
    scopedWeekly: { sonnet: { utilization: 0.5, resetAt: 100 } },
    unified7dSonnet: 0.3,
    unified7dSonnetReset: 9,
  });
  assert.equal(both.length, 1);
  assert.equal(both[0].utilization, 0.5);
  assert.deepEqual(scopedWeeklyRows({}), []);
  assert.deepEqual(scopedWeeklyRows(null), []);
});

const labels = (/** @type {any} */ m) => m.slots.map((/** @type {any} */ x) => x && x.label);

test('a Claude row reads Fable weekly, then the five-hour limit, then the shared weekly', () => {
  const m = accountMeters({
    provider: 'anthropic',
    quota: {
      unified5h: 0.2, unified5hReset: 1, unified7d: 0.4, unified7dReset: 2,
      scopedWeekly: { fable: { utilization: 0.6, resetAt: 3 }, sonnet: { utilization: 0.1, resetAt: 4 } },
    },
  }, 'Fable 5.1');
  assert.deepEqual(labels(m), ['7-day Fable 5.1', '5-hour limit', '7-day limit']);
  assert.deepEqual(m.slots[0], { label: '7-day Fable 5.1', used: 0.6, left: 0.4, resetAt: 3, tone: 'ok' });
  assert.equal(m.slots[1].resetAt, 1);
  assert.equal(m.slots[2].resetAt, 2);
  // Other model-scoped buckets wait behind the row's Show control.
  assert.deepEqual(m.extra.map((/** @type {any} */ x) => x.label), ['7-day Sonnet']);
  assert.equal(m.text, null);
});

test('a column the account has no window for stays empty, so the columns line up', () => {
  // No Fable bucket reported yet.
  assert.deepEqual(labels(accountMeters({ quota: { unified5h: 0.2, unified7d: 0.4 } })), [null, '5-hour limit', '7-day limit']);
  // A plan that states no session window gets no five-hour column (showSessionRow).
  assert.deepEqual(labels(accountMeters({ quota: { unified7d: 0.4, sessionWindowStated: false, unified7dFable: 0.5 } })),
    ['7-day Fable', null, '7-day limit']);
  // Codex has no Fable bucket at all, even if a field of that name turned up.
  assert.deepEqual(labels(accountMeters({ provider: 'codex', quota: { unified5h: 0.1, unified7d: 0.3, unified7dFable: 0.9 } })),
    [null, '5-hour limit', '7-day limit']);
});

test('an empty shared or Fable week makes session capacity zero without changing upstream quota', () => {
  const now = Date.now();
  for (const weekly of [
    { unified7d: 1, unified7dReset: now + 10_000 },
    { unified7d: 0.2, unified7dFable: 1, unified7dFableReset: now + 10_000 },
    { unified7d: 0.2, scopedWeekly: { fable: { utilization: 1, resetAt: now + 10_000 } } },
  ]) {
    const account = { quota: { unified5h: 0, unified5hReset: now + 1_000, ...weekly } };
    const original = JSON.parse(JSON.stringify(account));
    const session = accountMeters(account, undefined, now).slots[1];
    assert.equal(session.left, 0);
    assert.equal(session.tone, 'bad');
    assert.equal(session.note, 'Weekly limit empty');
    assert.equal(session.resetAt, null, 'do not promise the session reset will unblock the week');
    assert.equal(accountQuotaExhausted(account, now), true);
    assert.equal(poolSummary([account], 1, undefined, now).left, 0, 'the pool cannot advertise unusable session quota');
    assert.deepEqual(account, original);
  }
  const codex = { provider: 'codex', quota: { unified5h: 0, unified7d: 1 } };
  assert.equal(accountMeters(codex).slots[1].left, 0);
  assert.equal(accountMeters({ quota: { unified7d: 1, sessionWindowStated: false } }).slots[1], null);
});

test('unknown, unspent, expired and other model weeks do not suppress fresh session capacity', () => {
  const now = Date.now();
  for (const weekly of [
    {}, { unified7d: 0 }, { unified7d: 0.99 },
    { unified7d: 1, unified7dReset: now },
    { unified7dFable: 1, unified7dFableReset: now - 1 },
    { unified7d: 0.1, scopedWeekly: { sonnet: { utilization: 1 } } },
  ]) {
    const account = { quota: { unified5h: 0, ...weekly } };
    assert.equal(accountMeters(account, undefined, now).slots[1].left, 1);
    assert.equal(accountQuotaExhausted(account, now), false);
  }
  assert.equal(accountQuotaExhausted({ quota: {} }, now), false);
  assert.equal(accountQuotaExhausted(null, now), false);
  assert.equal(accountMeters({ provider: 'codex', quota: { unified5h: 0, unified7d: 0.1, unified7dFable: 1 } }).slots[1].left, 1);
});

test('empty primary windows hide rows, while unknown or reset windows stay visible', () => {
  const now = Date.now();
  assert.equal(accountQuotaExhausted({ quota: { unified5h: 1 } }, now), true);
  assert.equal(accountQuotaExhausted({ quota: { unified5h: 1, unified5hReset: now } }, now), false);
  assert.equal(accountQuotaExhausted({ quota: { tokensLimit: 100, tokensRemaining: 0 } }, now), true);
  assert.equal(accountQuotaExhausted({ quota: { backend: { utilization: 1 } } }, now), true);
  assert.equal(accountQuotaExhausted({ quota: { backend: { text: '$0', utilization: null } } }, now), false);
});

test('backend exhaustion clears when all structured windows expire, without a new probe', () => {
  const now = Date.now();
  for (const windows of [
    { fiveHour: { utilization: 1, resetAt: now + 100 } },
    { fiveHour: { utilization: 1, resetAt: now + 50 }, weekly: { utilization: 1, resetAt: now + 100 } },
  ]) {
    const backend = { label: 'Plan', text: 'cached quota reading', utilization: 1, windows };
    const account = { quota: { backend } };
    assert.equal(accountQuotaExhausted(account, now), true);
    assert.equal(accountQuotaExhausted(account, now + 100), false, 'reset alone makes the account visible again');
    assert.deepEqual(accountMeters(account, undefined, now + 100).slots, [null, null, null]);
    assert.deepEqual(backendQuotaRows(backend, now + 100), { rows: [], text: 'Reset · not read since' });
  }
  assert.equal(accountQuotaExhausted({ quota: { backend: {
    utilization: 1, windows: { fiveHour: { utilization: 1, resetAt: now }, weekly: { utilization: 1, resetAt: null } },
  } } }, now), true, 'an unexpired weekly reading still hides the account');
  assert.equal(accountQuotaExhausted({ quota: { backend: { utilization: 1, windows: {} } } }, now), true,
    'aggregate-only backends keep their reading');
});

test('an account metered another way fills from the left, or says why there is nothing', () => {
  assert.deepEqual(labels(accountMeters({ quota: { tokensLimit: 100, tokensRemaining: 25 } })), ['Tokens', null, null]);
  assert.equal(accountMeters({ quota: { tokensLimit: 100, tokensRemaining: 25 } }).slots[0].left, 0.25);
  const backend = accountMeters({ quota: { backend: { label: 'Balance', text: '$4.20', utilization: null } } });
  assert.deepEqual(labels(backend), [null, null, null]);
  assert.equal(backend.text, 'Balance: $4.20');
  assert.match(accountMeters({ quota: {} }).text, /quota unknown/);
});

test('a column\'s tone follows what is used: amber from 70%, red from 90%', () => {
  assert.equal(meterTone(0.69), 'ok');
  assert.equal(meterTone(0.7), 'warn');
  assert.equal(meterTone(0.9), 'bad');
  assert.equal(meterTone(null), 'unknown');
  assert.deepEqual(quotaMeter('x', 1.4, null), { label: 'x', used: 1, left: 0, resetAt: null, tone: 'bad' });
  assert.equal(quotaMeter('x', undefined, null).left, null);
});

test('the Fable column is named for the newest Fable model the fleet served', () => {
  assert.equal(fableLabel([]), 'Fable');
  assert.equal(fableLabel([
    { usage: { recentModels: { 'claude-fable-5-0': 10, 'claude-opus-5-5': 50 } } },
    { usage: { recentModels: { 'claude-fable-5-1': 20 } } },
  ]), 'Fable 5.1');
});

test('a pool sums one column across the enabled accounts that report it', () => {
  const now = 1_000;
  const pool = poolSummary([
    { name: 'a', quota: { unified7d: 0.2, unified7dReset: now + 5_000 } },
    { name: 'b', quota: { unified7d: 0.9, unified7dReset: now + 2_000 } },
    { name: 'c', disabled: true, quota: { unified7d: 0 } },
    { name: 'd', quota: { unified5h: 0.1 } },
  ], 2, 'Fable', now);
  assert.equal(pool.label, '7-day limit');
  assert.equal(pool.count, 2);
  assert.ok(Math.abs(pool.left - 0.9) < 1e-9);
  assert.deepEqual(pool.segments.map((/** @type {any} */ x) => x.name), ['a', 'b']);
  // `d` has a weekly column with no reading: counted, not guessed.
  assert.equal(pool.unknown, 1);
});

test('tabs list Claude, Codex, then each backend host, with counts', () => {
  const tabs = providerTabs([
    { provider: 'codex' }, { provider: 'anthropic' }, { provider: 'anthropic', backend: 'api.deepseek.com' },
    { provider: 'anthropic' }, { provider: 'anthropic', backend: 'example.test' },
  ]);
  assert.deepEqual(tabs.map(t => [t.key, t.label, t.count]), [
    ['all', 'All', 5], ['anthropic', 'Claude', 2], ['codex', 'Codex', 1],
    ['backend:api.deepseek.com', 'DeepSeek', 1], ['backend:example.test', 'example.test', 1],
  ]);
  assert.equal(accountGroup({}), 'anthropic');
  assert.equal(groupLabel('backend:__proto__'), '__proto__');
});

test('the five-hour pool uses session readings and resets independently of weekly quota', () => {
  const now = Date.now();
  const pool = poolSummary([
    { name: 'a', quota: { unified5h: 0.2, unified5hReset: now + 7200000, unified7d: 0.99, unified7dReset: now + 1000 } },
    { name: 'b', quota: { unified5h: 0.75, unified5hReset: now + 3600000, unified7d: 0.01 } },
    { name: 'disabled', disabled: true, quota: { unified5h: 0, unified5hReset: now + 2000 } },
    { name: 'no-session', quota: { unified7d: 0.4, sessionWindowStated: false } },
    { name: 'unknown', provider: 'codex', quota: { unified5h: NaN, unified7d: 0.2 } },
  ], 1, 'Fable', now);
  assert.equal(pool.label, '5-hour limit');
  assert.equal(pool.count, 2);
  assert.equal(pool.left, 1.05);
  assert.deepEqual(pool.segments, [
    { name: 'a', left: 0.8, tone: 'ok' },
    { name: 'b', left: 0.25, tone: 'warn' },
  ]);
  assert.equal(pool.unknown, 1);
});

test('a pool counts the windows that are spent and says when the first is back', () => {
  const now = Date.now();
  const pool = poolSummary([
    { name: 'a', quota: { unified7d: 1, unified7dReset: now + 9_000 } },
    { name: 'b', quota: { unified7d: 1, unified7dReset: now + 4_000 } },
    // Spent, but no reset on record: counted, and no time to give.
    { name: 'c', quota: { unified7d: 1 } },
    // A reading past its reset describes nothing, so it is not spent.
    { name: 'd', quota: { unified7d: 1, unified7dReset: now - 1 } },
    { name: 'e', quota: { unified7d: 0.5, unified7dReset: now + 1_000 } },
    { name: 'off', disabled: true, quota: { unified7d: 1, unified7dReset: now + 100 } },
  ], 2, 'Fable', now);
  assert.equal(pool.spent, 3);
  assert.equal(pool.nextBack, now + 4_000);
  const none = poolSummary([{ name: 'a', quota: { unified7d: 0.2 } }], 2, 'Fable', now);
  assert.equal(none.spent, 0);
  assert.equal(none.nextBack, null);
});

test('isCurrentAccount follows the provider cursor, or the single one of an older server', () => {
  assert.equal(isCurrentAccount({ name: 'a', provider: 'codex' }, { currentAccounts: { codex: 'a', anthropic: 'b' } }), true);
  assert.equal(isCurrentAccount({ name: 'a', provider: 'anthropic' }, { currentAccounts: { codex: 'a', anthropic: 'b' } }), false);
  assert.equal(isCurrentAccount({ name: 'a' }, { currentAccount: 'a' }), true);
  assert.equal(isCurrentAccount({ name: 'a' }, {}), false);
});

test('fmtAgo reads epoch milliseconds and ISO strings against a given now', () => {
  const now = Date.now();
  assert.equal(fmtAgo(now - 30_000, now), '30s ago');
  assert.equal(fmtAgo(new Date(now - 5 * 60_000).toISOString(), now), '5m ago');
  assert.equal(fmtAgo(now - 3 * 3600_000, now), '3h ago');
  assert.equal(fmtAgo('not a time', now), '');
});

test('quotaCell says what sits under a meter: its note, when it resets, or when a spent one is back', () => {
  const now = Date.now();
  const open = quotaCell(quotaMeter('5-hour limit', 0.25, now + 41 * 60_000), '5-hour limit', now);
  assert.deepEqual([open.left, open.exhausted, open.ownLabel, open.reset], [0.75, false, null, { kind: 'in', at: now + 41 * 60_000, text: null }]);
  const spent = quotaCell(quotaMeter('7-day limit', 1, now + 3600_000), '7-day limit', now);
  assert.deepEqual([spent.exhausted, spent.reset.kind], [true, 'back']);
  const noted = quotaMeter('5-hour limit', 1, null);
  noted.note = 'Weekly limit empty';
  assert.deepEqual(quotaCell(noted, '5-hour limit', now).reset, { kind: 'note', at: null, text: 'Weekly limit empty' });
  // A reset already past is not a time to wait for.
  assert.equal(quotaCell(quotaMeter('7-day limit', 0.5, now - 1), '7-day limit', now).reset.kind, 'none');
  // A reading the window has not given is neither full nor spent.
  const unknown = quotaCell(quotaMeter('5-hour limit', null, null), '5-hour limit', now);
  assert.deepEqual([unknown.left, unknown.exhausted, unknown.tone], [null, false, 'unknown']);
  // Under a column that pools other windows, the cell names its own.
  assert.equal(quotaCell(quotaMeter('Tokens', 0.5, null), 'Plan allowance', now).ownLabel, 'Tokens');
});

// One quota object as the proxy reports it: the used share and the reset of
// each window. An account is spent when a window reads fully used.
const ledgerQuota = (/** @type {number} */ now, /** @type {Record<string, number>} */ used) => ({
  unified5h: used.h5, unified5hReset: now + 41 * 60_000,
  unified7d: used.d7, unified7dReset: now + 80 * 3600_000,
  ...('fable' in used ? { unified7dFable: used.fable, unified7dFableReset: now + 80 * 3600_000 } : {}),
});

test('quotaSection names its columns: five-hour, seven-day, then the model weekly; Codex has no model column', () => {
  const now = Date.now();
  const claude = quotaSection('anthropic', [
    { account: { name: 'a', provider: 'anthropic', quota: ledgerQuota(now, { h5: 0.1, d7: 0.2, fable: 0.3 }) } },
    { account: { name: 'b', provider: 'anthropic', quota: ledgerQuota(now, { h5: 0.1, d7: 0.2 }) } },
  ], { status: {}, fable: 'Fable 5.2', now });
  assert.deepEqual(claude.columns, [{ slot: 1, label: '5-hour limit' }, { slot: 2, label: '7-day limit' }, { slot: 0, label: '7-day Fable 5.2' }]);
  assert.deepEqual(claude.pools.map(p => p.label), ['5-hour limit', '7-day limit', '7-day Fable 5.2']);
  assert.deepEqual(claude.rows[1].cells.map(c => c && c.label), ['5-hour limit', '7-day limit', null], 'an account with no Fable bucket has a gap, not a shifted column');
  const codex = quotaSection('codex', [{ account: { name: 'x', provider: 'codex', quota: ledgerQuota(now, { h5: 0.5, d7: 0.5 }) } }], { status: {}, fable: 'Fable 5.2', now });
  assert.deepEqual(codex.columns.map(c => c.slot), [1, 2]);
});

test('quotaSection of a backend or a token budget has the one column it reads, from slot 0', () => {
  const now = Date.now();
  const tokens = quotaSection('backend:example.test', [
    { account: { name: 'k', backend: 'example.test', quota: { tokensLimit: 100, tokensRemaining: 40 } } },
  ], { status: {}, now });
  assert.deepEqual(tokens.columns, [{ slot: 0, label: 'Tokens' }]);
  const backend = quotaSection('backend:example.test', [
    { account: { name: 'k', backend: 'example.test', quota: { backend: { utilization: 0.4, windows: { fiveHour: { utilization: 0.2, resetAt: now + 1000 }, weekly: { utilization: 0.4, resetAt: now + 2000 } } } } } },
  ], { status: {}, now });
  assert.deepEqual(backend.columns.map(c => [c.slot, c.label]), [[0, 'Session'], [1, 'Weekly']]);
  // Nothing to read at all: no column, and the row says so in words.
  const bare = quotaSection('codex', [{ account: { name: 'x', provider: 'codex', quota: {} } }], { status: {}, now });
  assert.deepEqual([bare.columns, bare.pools], [[], []]);
  assert.match(bare.rows[0].text, /quota unknown/);
});

test('quotaSection of a mixed group takes a neutral column label and lets each cell name its own window', () => {
  const now = Date.now();
  const mixed = quotaSection('grok', [
    { account: { name: 'weekly', provider: 'grok', quota: { unified7d: 0.2, unified7dReset: now + 1000 } } },
    { account: { name: 'monthly', provider: 'grok', quota: { unified7d: 0.4, unified7dReset: now + 1000, planPeriod: 'monthly' } } },
  ], { status: {}, now });
  assert.deepEqual(mixed.columns, [{ slot: 2, label: 'Plan allowance' }]);
  assert.equal(mixed.pools[0].label, 'Plan allowance');
  assert.deepEqual(mixed.rows.map(r => r.cells[0].ownLabel), ['7-day limit', 'Monthly limit']);
  // Only the disabled account reports a window: the column still has a name.
  const off = quotaSection('grok', [{ account: { name: 'off', provider: 'grok', disabled: true, quota: { unified7d: 0.4 } } }], { status: {}, now });
  assert.equal(off.columns[0].label, '7-day limit');
});

test('quotaLabel shows four characters before the @ and an ellipsis, never the domain, and leaves other names alone', () => {
  assert.equal(quotaLabel({ name: 'work', email: 'jonathan.smith@example.com' }), 'jona\u2026', 'the email field wins over the name');
  assert.equal(quotaLabel({ name: 'jonathan.smith@example.com' }), 'jona\u2026', 'an email-like name is shortened too');
  assert.equal(quotaLabel({ name: 'work', email: 'jo@example.com' }), 'jo\u2026', 'a short local part shows whole, and the domain never shows');
  assert.equal(quotaLabel({ name: 'a@b.co' }), 'a\u2026');
  // Four characters, not four UTF-16 units: an emoji or an accent is one.
  assert.equal(quotaLabel({ name: '\u{1F600}\u{1F601}\u{1F602}\u{1F603}\u{1F604}@example.com' }), '\u{1F600}\u{1F601}\u{1F602}\u{1F603}\u2026');
  assert.equal(quotaLabel({ name: 'Ren\u00e9e.Dupont@example.com' }), 'Ren\u00e9\u2026');
  for (const name of ['work', 'account-1', 'tc-acct/xyz', '@example.com', 'a@', 'a@b@c.com', 'two words@x.com']) {
    assert.equal(quotaLabel({ name, email: 'not an email' }), name, `${name} is no email, so it stays as it is`);
  }
});

test('quotaRow draws the short label and keeps the full name as the row identity', () => {
  const now = Date.now();
  const row = quotaRow({ name: 'work', email: 'jonathan.smith@example.com', provider: 'anthropic', type: 'oauth', status: 'active', orgName: 'Acme', quota: {} }, { status: {}, now });
  assert.equal(row.label, 'jona\u2026');
  assert.equal(row.name, 'work', 'sorting and the controls still key on the name');
  assert.equal(row.key, cardNoteKey({ name: 'work', orgName: 'Acme', provider: 'anthropic' }));
  assert.ok(!JSON.stringify([row.label, row.sub, row.chips]).includes('example.com'));
});

test('quotaSignIn warns for an enabled signed-out OAuth account only', () => {
  const out = { type: 'oauth', provider: 'anthropic', status: 'error' };
  assert.deepEqual(quotaSignIn(out), { text: 'Signed out \u00b7 Sign in again', hint: null });
  assert.deepEqual(quotaSignIn({ ...out, provider: 'codex' }), { text: 'Signed out \u00b7 Sign in again', hint: null });
  // Tokens read from a credentials file: the same warning, with where to go.
  const file = quotaSignIn({ ...out, credentialsFromFile: true });
  assert.equal(file.text, 'Signed out \u00b7 Sign in again');
  assert.equal(file.hint, fileSignInHint({ ...out, credentialsFromFile: true }));
  assert.match(file.hint, /claude \/login/);
  // A dead-token error code is still a sign-in problem.
  assert.ok(quotaSignIn({ ...out, unavailable: 'error', errorReason: { code: 'refresh_rejected' } }));

  assert.equal(quotaSignIn({ ...out, unavailable: 'error', errorReason: { code: 'forbidden' } }), null, 'a refusal is not cured by signing in');
  assert.equal(quotaSignIn({ ...out, disabled: true }), null, 'disabled');
  assert.equal(quotaSignIn({ ...out, backend: 'example.test' }), null, 'a backend');
  assert.equal(quotaSignIn({ type: 'apikey', provider: 'anthropic', status: 'error' }), null, 'an API key error');
  assert.equal(quotaSignIn({ ...out, status: 'active', unavailable: 'quota' }), null, 'a quota limit');
  assert.equal(quotaSignIn({ ...out, status: 'active', unavailable: 'throttled' }), null, 'a rate-limit hold');
  assert.equal(quotaSignIn({ ...out, status: 'active' }), null, 'a healthy account');
  assert.equal(quotaRow({ ...out, name: 'x', quota: {} }, { status: {}, now: Date.now() }).signIn.text, 'Signed out \u00b7 Sign in again');
});

test('the Quota page outlines a signed-out row, shows the short label and warns in words', async () => {
  const page = bootPage();
  await page.answer(200, { accounts: [
    { name: 'work', email: 'jonathan.smith@example.com', provider: 'anthropic', type: 'oauth', status: 'error', quota: {} },
    { name: 'file@example.com', provider: 'anthropic', type: 'oauth', status: 'error', credentialsFromFile: true, quota: {} },
    { name: 'throttled@example.com', provider: 'anthropic', type: 'oauth', status: 'active', unavailable: 'quota', quota: {} },
    { name: 'off@example.com', provider: 'anthropic', type: 'oauth', status: 'error', disabled: true, quota: {} },
    { name: 'key@example.com', provider: 'anthropic', type: 'apikey', status: 'error', quota: {} },
    { name: 'plain', provider: 'anthropic', type: 'oauth', status: 'active', quota: {} },
  ] });
  const texts = () => page.built.map(e => e.textContent);
  const rows = page.built.filter(e => /\bq-row\b/.test(e.className));
  assert.equal(rows.length, 6);
  const flagged = rows.filter(e => /\bneeds-signin\b/.test(e.className));
  assert.equal(flagged.length, 2, 'only the two enabled signed-out OAuth rows');
  assert.equal(texts().filter(t => t === 'Signed out \u00b7 Sign in again').length, 2);
  assert.ok(texts().some(t => /Sign in again in Claude Code/.test(t) || /claude \/login/.test(t)), 'the file-backed row says where to sign in');
  for (const label of ['jona\u2026', 'file\u2026', 'thro\u2026', 'off\u2026', 'key\u2026', 'plain']) assert.ok(texts().includes(label), `${label} is drawn`);
  assert.ok(!texts().some(t => /example\.com/.test(t) && !/^q-/.test(t) && t.includes('@') && !t.includes('…@…')), 'no raw address is drawn');
});

test('quotaRow splits the loud badges from the quiet ones, and drops the reset-credit badge a Codex row says elsewhere', () => {
  const now = Date.now();
  const status = { currentAccounts: { anthropic: 'a' }, switchThreshold: 0.98 };
  const row = quotaRow({
    name: 'a', provider: 'anthropic', type: 'oauth', status: 'active', plan: 'Max 20x', cordoned: true, sessions: 2, knownSessions: 5, drainRank: 2,
    allowExtraUsage: true, routing: 'proxy.test:8080', switchThreshold: 0.8, entitlementDenial: { count: 3, since: now - 60_000, detail: 'org says no' },
    quota: ledgerQuota(now, { h5: 0.1, d7: 0.1 }),
  }, { status, now });
  assert.deepEqual(row.chips.map(c => c.cls), ['current', 'cordoned', 'throttled', 'drain']);
  assert.deepEqual(row.chips.map(c => c.text), ['current', 'cordoned', 'OAuth denied ×3', '#2 in queue']);
  assert.equal(row.chips[1].title, UNAVAILABLE_TEXT.cordoned);
  assert.deepEqual(row.quiet.map(c => c.cls), ['sessions', 'sessions known', 'meta threshold', 'extra-usage', 'meta routing']);
  assert.equal(row.current, true);
  assert.equal(quotaRow({ name: 'a', provider: 'anthropic', drainRank: 1, quota: {} }, { status: {}, now }).chips.at(-1).text, 'draining');
  // "active" is the state every healthy row wears, so it says nothing.
  assert.deepEqual(quotaRow({ name: 'b', provider: 'anthropic', status: 'active', quota: {} }, { status: {}, now }).chips, []);
  assert.deepEqual(quotaRow({ name: 'b', provider: 'anthropic', disabled: true, quota: {} }, { status: {}, now }).chips.map(c => c.cls), ['disabled']);
  assert.deepEqual(quotaRow({ name: 'b', provider: 'anthropic', onExtraUsage: true, quota: {} }, { status: {}, now }).chips.map(c => c.cls), ['extra-usage billing']);

  const credits = { resetCredits: { available: 2, seenAt: now } };
  const codex = quotaRow({ name: 'cx', provider: 'codex', status: 'active', quota: credits }, { status: {}, now });
  assert.deepEqual(codex.quiet.map(c => c.cls), [], 'the credits are the action cell\'s to say');
  assert.equal(codex.resetsLeft, 2);
  // Claude's banked resets are not a Codex reading, so their badge stays.
  const claude = quotaRow({ name: 'c', provider: 'anthropic', status: 'active', quota: { resetCredits: { available: 1, seenAt: now, expiresAt: now + 86_400_000 } } }, { status: {}, now });
  assert.deepEqual(claude.quiet.map(c => c.cls), ['meta resets']);
  assert.equal(claude.resetsLeft, null);
});

test('quotaRow marks the current account for an older server that reports one cursor', () => {
  const now = Date.now();
  const row = quotaRow({ name: 'a', provider: 'anthropic', status: 'active', quota: {} }, { status: { currentAccount: 'a' }, now });
  assert.equal(row.current, true);
  assert.deepEqual(row.chips.map(c => c.cls), ['current'], 'the chip agrees with the row');
});

test('quotaRow\'s line under the name says why an account is blocked, that it is spent, or its plan and models', () => {
  const now = Date.now();
  const plain = quotaRow({ name: 'a', provider: 'anthropic', plan: 'Max 5x', usage: { recentModels: { 'claude-opus-5-5': now - 1000 } }, quota: ledgerQuota(now, { h5: 0.1, d7: 0.1 }) }, { status: {}, now });
  assert.deepEqual(plain.sub, { tone: '', text: 'Max 5x · Opus 5.5', lead: 'Max 5x' });
  assert.equal(quotaRow({ name: 'a', provider: 'anthropic', quota: {} }, { status: {}, now }).sub.text, '');

  const blocked = quotaRow({ name: 'b', provider: 'anthropic', unavailable: 'error', quota: ledgerQuota(now, { h5: 0.1, d7: 0.1 }) }, { status: {}, now });
  assert.deepEqual([blocked.sub.tone, blocked.sub.text], ['bad', 'blocked: account error (see logs)']);
  assert.deepEqual(blocked.facts[0], ['Blocked', 'account error (see logs)', 'bad']);
  // A cordon is the chip's to say: the account still serves what is on it.
  const cordoned = quotaRow({ name: 'c', provider: 'anthropic', plan: 'Pro', cordoned: true, unavailable: 'cordoned', quota: ledgerQuota(now, { h5: 0.1, d7: 0.1 }) }, { status: {}, now });
  assert.equal(cordoned.sub.text, 'Pro');
  assert.equal(cordoned.facts.some(f => f[0] === 'Blocked'), false);
  const denied = quotaRow({ name: 'd', provider: 'anthropic', entitlementDenial: { count: 1, since: now - 120_000, detail: 'org says no' }, quota: ledgerQuota(now, { h5: 0.1, d7: 0.1 }) }, { status: {}, now });
  assert.deepEqual([denied.sub.tone, denied.sub.text], ['bad', 'denied: org says no · first 2m ago']);

  // Out of quota, and marked unavailable for it: the spent window and when it is back say more.
  const spent = quotaRow({ name: 'e', provider: 'anthropic', unavailable: 'quota', quota: ledgerQuota(now, { h5: 1, d7: 0.1 }) }, { status: {}, now });
  assert.deepEqual([spent.exhausted, spent.sub.tone, spent.sub.text, spent.backLabel, spent.backAt], [true, '', '5-hour limit spent', '5-hour limit', now + 41 * 60_000]);
  assert.deepEqual(spent.facts[0], ['Blocked', 'local switch threshold reached', 'bad'], 'the reason is still in the drawer');
  // A rate-limit hold is not the spent window's doing, so it keeps the line.
  assert.equal(quotaRow({ name: 'f', provider: 'anthropic', unavailable: 'throttled', quota: ledgerQuota(now, { h5: 1, d7: 0.1 }) }, { status: {}, now }).sub.text, 'blocked: upstream 429 hold');

  // Whatever takes the line, the drawer still names the plan.
  const spentPlan = quotaRow({ name: 'g', provider: 'anthropic', plan: 'Max 20x', unavailable: 'error', quota: ledgerQuota(now, { h5: 1, d7: 0.1 }) }, { status: {}, now });
  assert.equal(spentPlan.sub.text.includes('Max 20x'), false);
  assert.deepEqual(spentPlan.facts.find(f => f[0] === 'Plan'), ['Plan', 'Max 20x', '']);
  assert.equal(quotaRow({ name: 'h', provider: 'anthropic', quota: {} }, { status: {}, now }).facts.some(f => f[0] === 'Plan'), false, 'no plan, no fact');
});

test('quotaRow is back when the latest spent window resets, and names that window', () => {
  const now = Date.now();
  const both = quotaRow({ name: 'a', provider: 'anthropic', quota: { unified5h: 1, unified5hReset: now + 3600_000, unified7d: 1, unified7dReset: now + 50 * 3600_000 } }, { status: {}, now });
  assert.deepEqual([both.backAt, both.backLabel, both.sub.text], [now + 50 * 3600_000, '7-day limit', '7-day limit spent']);
  // A weekly limit that is empty makes the five-hour window unusable too, and the row says which one is the wait.
  const weekly = quotaRow({ name: 'b', provider: 'anthropic', quota: { unified5h: 0.1, unified5hReset: now + 3600_000, unified7d: 1, unified7dReset: now + 9 * 3600_000 } }, { status: {}, now, columns: [1, 2, 0] });
  assert.deepEqual([weekly.exhausted, weekly.backLabel, weekly.cells[0].reset.text], [true, '7-day limit', 'Weekly limit empty']);
  // Spent with no reset on record: exhausted, with no time to give.
  const unknown = quotaRow({ name: 'c', provider: 'anthropic', quota: { unified7d: 1 } }, { status: {}, now });
  assert.deepEqual([unknown.exhausted, unknown.backAt, unknown.backLabel, unknown.sub.text], [true, null, null, '7-day limit spent']);
  const open = quotaRow({ name: 'd', provider: 'anthropic', quota: ledgerQuota(now, { h5: 0.1, d7: 0.1 }) }, { status: {}, now });
  assert.deepEqual([open.exhausted, open.backAt, open.backLabel], [false, null, null]);
});

test('quotaRow offers Switch, Refresh and Reset where they apply, on the row or in the drawer', () => {
  const now = Date.now();
  const probe = { name: 'x', status: 'never' };
  const status = { currentAccounts: { anthropic: 'cur', codex: 'cx-cur' } };
  /** @param {any} account @param {any} [extra] */
  const actions = (account, extra = {}) => {
    const r = quotaRow(account, { status, now, probe, caller: null, ...extra });
    return [r.actions, r.drawerActions];
  };
  const healthy = { provider: 'anthropic', quota: ledgerQuota(now, { h5: 0.1, d7: 0.1 }) };
  assert.deepEqual(actions({ name: 'cur', ...healthy }), [[], ['refresh']], 'the current account has nothing to switch to, and its refresh is a drawer matter');
  assert.deepEqual(actions({ name: 'other', ...healthy }), [['switch'], ['refresh']]);
  assert.deepEqual(actions({ name: 'off', disabled: true, ...healthy }), [[], []], 'a disabled account takes neither; the probe skips it');
  assert.deepEqual(actions({ name: 'spent', provider: 'anthropic', quota: ledgerQuota(now, { h5: 1, d7: 0.1 }) }), [[], ['refresh', 'switch']], 'a spent account cannot take a conversation, so Switch is for the drawer');
  assert.deepEqual(actions({ name: 'other', ...healthy }, { probe: null }), [['switch'], []], 'no probe entry, no refresh');
  assert.deepEqual(actions({ name: 'other', ...healthy }, { probe: { status: 'not-applicable' } }), [['switch'], []]);
  // No reading at all: the row's own text tells the user to refresh, so the button sits there.
  assert.deepEqual(actions({ name: 'other', provider: 'anthropic', quota: {} }), [['refresh', 'switch'], []]);
  assert.deepEqual(actions({ name: 'other', provider: 'anthropic', quota: {} }, { probe: null }), [['switch'], []]);
  assert.equal(quotaRow({ name: 'o', provider: 'anthropic', quota: {} }, { status, now, probe: { status: 'running' } }).refreshing, true);
  // A spent Codex account with a reset credit: Reset is on the row, whoever the current account is.
  const credit = { name: 'cx', provider: 'codex', quota: { ...ledgerQuota(now, { h5: 1, d7: 0.1 }), resetCredits: { available: 1, seenAt: now } } };
  assert.deepEqual(actions(credit), [['reset'], ['refresh', 'switch']]);
  assert.deepEqual(actions(credit, { caller: { client: 'laptop', refused: ['/teamclaude/reset-credits/redeem'] } }), [[], ['refresh', 'switch']], 'a key the server would refuse is not offered it');
  const held = quotaRow(credit, { status, now, probe, caller: null });
  assert.deepEqual([held.resetsLeft, held.resetsExpiry], [1, null]);
  assert.deepEqual(actions({ ...credit, name: 'cx-cur' }, { status: { currentAccounts: { codex: 'cx-cur' } } }), [['reset'], ['refresh']]);
});

test('quotaRow lists the facts a drawer has room for, and the use line', () => {
  const now = Date.now();
  const row = quotaRow({
    name: 'a', provider: 'anthropic', status: 'active', sessions: 1, knownSessions: 4, allowExtraUsage: true, switchThreshold: 0.9, routing: 'p.test:1',
    usage: { totalRequests: 481, totalInputTokens: 70, totalOutputTokens: 30, lastUsed: now - 60_000, recentModels: { 'claude-opus-5-5': now - 1000 } },
    quota: { ...ledgerQuota(now, { h5: 0.1, d7: 0.1 }), outsideSpend: { unified7d: { share: 0.4, state: 'measured', since: null } }, forecast: { unified7d: { ratePerHour: 0.1, threshold: 0.98, reachesThresholdAt: now + 3600_000, resetAt: now + 80 * 3600_000 } } },
  }, { status: { outsideSpendHidePercent: 5, switchThreshold: 0.98 }, now });
  const labels = row.facts.map(f => f[0]);
  assert.deepEqual(labels, ['Outside use', 'Forecast', 'Conversations', 'Recent models', 'Switch threshold', 'Extra usage', 'Routing']);
  assert.deepEqual(row.facts.find(f => f[0] === 'Conversations'), ['Conversations', '1 recent · 4 known', '']);
  assert.equal(row.facts.find(f => f[0] === 'Forecast')[2], 'warn');
  assert.deepEqual(row.use, { req: 481, tok: 100, last: now - 60_000 });

  const credit = quotaRow({ name: 'k', backend: 'example.test', status: 'active', credit: { currency: 'USD', exponent: 2, amountMinor: 1000, remainingMinor: 400, usedFraction: 0.6, cycleEnd: now + 1000 }, quota: { backend: { text: 'balance $4.00' } } }, { status: {}, now });
  assert.deepEqual(credit.facts.map(f => f[0]), ['Reading', 'Credit']);
  assert.equal(credit.facts[0][1], 'Quota: balance $4.00', 'backendQuotaRows words it');
  assert.deepEqual(quotaRow({ name: 'n', provider: 'anthropic' }, { status: {}, now }).use, { req: 0, tok: 0, last: null });
  // A bucket beyond the three columns rides in `extra`, for the drawer's meters.
  const extra = quotaRow({ name: 's', provider: 'anthropic', quota: { ...ledgerQuota(now, { h5: 0.1, d7: 0.1 }), unified7dSonnet: 0.5, unified7dSonnetReset: now + 1000 } }, { status: {}, now });
  assert.deepEqual(extra.extra.map(c => c.label), ['7-day Sonnet']);
});

test('quotaSection folds a big section\'s spent accounts and shows a small one\'s, until the operator chooses', () => {
  const now = Date.now();
  const spent = (/** @type {string} */ n) => ({ account: { name: n, provider: 'anthropic', quota: ledgerQuota(now, { h5: 1, d7: 0.1 }) } });
  const live = (/** @type {string} */ n) => ({ account: { name: n, provider: 'anthropic', quota: ledgerQuota(now, { h5: 0.1, d7: 0.1 }) } });
  const small = quotaSection('anthropic', [live('a'), spent('b'), spent('c')], { status: {}, now });
  assert.deepEqual([small.exhausted.shown, small.exhausted.count, small.rows.map(r => r.name)], [true, 2, ['a']]);
  const big = quotaSection('anthropic', [live('a'), live('b'), spent('c'), spent('d')], { status: {}, now });
  assert.equal(big.exhausted.shown, false);
  assert.equal(quotaSection('anthropic', [live('a'), live('b'), spent('c'), spent('d')], { status: {}, now, showExhausted: { anthropic: true } }).exhausted.shown, true);
  assert.equal(quotaSection('anthropic', [live('a'), spent('b')], { status: {}, now, showExhausted: { anthropic: false } }).exhausted.shown, false);
  // Another section's choice is not this one's.
  assert.equal(quotaSection('anthropic', [live('a'), live('b'), spent('c'), spent('d')], { status: {}, now, showExhausted: { codex: true } }).exhausted.shown, false);
  assert.deepEqual(quotaSection('anthropic', [live('a')], { status: {}, now }).exhausted, { rows: [], count: 0, nextBackAt: null, lastBackAt: null, shown: true });
});

test('quotaSection puts the spent accounts soonest back first, unknown last, and says when the first and last are back', () => {
  const now = Date.now();
  const spent = (/** @type {string} */ n, /** @type {number|null} */ back) => ({ account: { name: n, provider: 'anthropic', quota: { unified5h: 1, ...(back == null ? {} : { unified5hReset: now + back }), unified7d: 0.1 } } });
  const section = quotaSection('anthropic', [spent('late', 9_000), spent('unknown', null), spent('soon', 2_000), spent('mid', 5_000)], { status: {}, now });
  assert.deepEqual(section.exhausted.rows.map(r => r.name), ['soon', 'mid', 'late', 'unknown']);
  assert.deepEqual([section.exhausted.nextBackAt, section.exhausted.lastBackAt], [now + 2_000, now + 9_000]);
  assert.deepEqual(section.rows, []);
  const unknownOnly = quotaSection('anthropic', [spent('unknown', null)], { status: {}, now });
  assert.deepEqual([unknownOnly.exhausted.count, unknownOnly.exhausted.nextBackAt, unknownOnly.exhausted.lastBackAt], [1, null, null]);
});

test('quotaSection sorts the live rows by name, use or a window, nulls last, and leaves the config order otherwise', () => {
  const now = Date.now();
  const acct = (/** @type {string} */ n, /** @type {number|null} */ h5, /** @type {number} */ tokens) => ({
    account: { name: n, provider: 'anthropic', usage: { totalInputTokens: tokens }, quota: h5 == null ? {} : ledgerQuota(now, { h5, d7: 0.5 }) },
  });
  const entries = [acct('Bravo', 0.5, 20), acct('alpha', 0.1, 30), acct('Charlie', null, 10), acct('delta', 0.9, 40), acct('echo', 1, 50)];
  /** @param {any} sort */
  const order = sort => quotaSection('anthropic', entries, { status: {}, now, sort }).rows.map(r => r.name);
  assert.deepEqual(order(null), ['Bravo', 'alpha', 'Charlie', 'delta']);
  assert.deepEqual(order({ key: 'name', dir: 'ascending' }), ['alpha', 'Bravo', 'Charlie', 'delta'], 'names ignore case');
  assert.deepEqual(order({ key: 'name', dir: 'descending' }), ['delta', 'Charlie', 'Bravo', 'alpha']);
  assert.deepEqual(order({ key: 'use', dir: 'descending' }), ['delta', 'alpha', 'Bravo', 'Charlie']);
  assert.deepEqual(order({ key: 1, dir: 'descending' }), ['alpha', 'Bravo', 'delta', 'Charlie'], 'most left first, no reading last');
  assert.deepEqual(order({ key: 1, dir: 'ascending' }), ['delta', 'Bravo', 'alpha', 'Charlie'], 'no reading last either way');
  assert.deepEqual(order({ key: 0, dir: 'descending' }), ['Bravo', 'alpha', 'Charlie', 'delta'], 'a window the section has no column for leaves the order alone');
  assert.deepEqual(entries.map(e => e.account.name), ['Bravo', 'alpha', 'Charlie', 'delta', 'echo'], 'the input is not reordered');
});

test('quotaSection\'s head is one string: how many accounts serve, who is current, resets held and the drain queue', () => {
  const now = Date.now();
  const status = { currentAccounts: { codex: 'cx1' }, drainQueue: { codex: ['cx2', 'cx1'] } };
  const entries = ['cx1', 'cx2', 'cx3'].map(n => ({
    account: { name: n, provider: 'codex', ...(n === 'cx3' ? { unavailable: 'quota' } : {}), quota: { ...ledgerQuota(now, n === 'cx3' ? { h5: 1, d7: 0.5 } : { h5: 0.1, d7: 0.5 }), resetCredits: { available: n === 'cx1' ? 2 : 1, seenAt: now } } },
  }));
  const section = quotaSection('codex', entries, { status, now });
  assert.equal(section.head, '3 accounts · 2 serving · current cx1 · resets left: 4 across 3 accounts · draining cx2 · resets in 3.3 days');
  assert.equal(quotaSection('anthropic', [{ account: { name: 'solo', provider: 'anthropic', disabled: true, quota: {} } }], { status: {}, now }).head, '1 account · 0 serving');
  // A disabled account serves nothing, however much it has left.
  assert.equal(quotaSection('anthropic', [{ account: { name: 'a', provider: 'anthropic', quota: {} } }, { account: { name: 'b', provider: 'anthropic', disabled: true, quota: {} } }], { status: { currentAccount: 'a' }, now }).head, '2 accounts · 1 serving · current a');
});

test('quotaSection widens the action column where a row carries Refresh quota', () => {
  const now = Date.now();
  const unread = { account: { name: 'g', provider: 'anthropic', quota: {} }, probe: { name: 'g', status: 'never' } };
  const section = quotaSection('anthropic', [unread], { status: {}, now });
  assert.ok(section.rows[0].actions.includes('refresh'), 'an account with no reading keeps the button on its row');
  assert.equal(section.wideActions, true);
});

test('quotaSection widens the action column where a reset credit makes a longer button', () => {
  const now = Date.now();
  const cx = (/** @type {any} */ quota) => ({ account: { name: 'cx', provider: 'codex', quota } });
  assert.equal(quotaSection('codex', [cx(ledgerQuota(now, { h5: 0.1, d7: 0.1 }))], { status: {}, now }).wideActions, false);
  assert.equal(quotaSection('codex', [cx({ ...ledgerQuota(now, { h5: 0.1, d7: 0.1 }), resetCredits: { available: 0, seenAt: now } })], { status: {}, now }).wideActions, true, 'it says "no resets left" too');
  assert.equal(quotaSection('codex', [cx({ ...ledgerQuota(now, { h5: 1, d7: 0.1 }), resetCredits: { available: 1, seenAt: now } })], { status: {}, now }).wideActions, true, 'a spent row counts');
});

test('nextQuotaSort puts a column\'s best first, then turns it round, then lets go', () => {
  assert.deepEqual(nextQuotaSort(null, 1), { key: 1, dir: 'descending' });
  assert.deepEqual(nextQuotaSort({ key: 1, dir: 'descending' }, 1), { key: 1, dir: 'ascending' });
  assert.equal(nextQuotaSort({ key: 1, dir: 'ascending' }, 1), null);
  assert.deepEqual(nextQuotaSort(null, 'name'), { key: 'name', dir: 'ascending' });
  assert.deepEqual(nextQuotaSort({ key: 'name', dir: 'ascending' }, 'name'), { key: 'name', dir: 'descending' });
  assert.deepEqual(nextQuotaSort({ key: 2, dir: 'ascending' }, 'use'), { key: 'use', dir: 'descending' }, 'another column starts over');
});

test('the Logs page offers a chip for every kind the proxy records', () => {
  assert.equal(LOG_KINDS[0].key, 'all');
  assert.deepEqual(LOG_KINDS.slice(1).map(k => k.key), [...EVENT_KINDS]);
});

test('log pages merge in order, skip what is held, and keep at most the cap', () => {
  const a = mergeLogEvents(null, { generation: 'g1', events: [{ id: 1 }, { id: 2 }], lastId: 2 }, 10);
  assert.deepEqual(a.events.map(e => e.id), [1, 2]);
  assert.equal(a.generation, 'g1');
  assert.equal(a.refetch, false);
  const b = mergeLogEvents(a, { generation: 'g1', events: [{ id: 2 }, { id: 3 }], lastId: 3 }, 10);
  assert.deepEqual(b.events.map(e => e.id), [1, 2, 3]);
  assert.deepEqual(mergeLogEvents(b, { generation: 'g1', events: [{ id: 4 }, { id: 5 }], lastId: 5 }, 3).events.map(e => e.id), [3, 4, 5]);
});

test('a restarted server is a new log: what is held goes, and the page asks again from the start', () => {
  const held = { generation: 'old', events: [{ id: 1 }, { id: 2 }] };
  // The new process logged three events before the page polled again, so its
  // counter is past the cursor: ids alone would keep 1-2 from the old log and
  // never fetch the new 1-2. The generation says it is another log.
  const next = mergeLogEvents(held, { generation: 'new', events: [{ id: 3 }], lastId: 3 }, 10);
  assert.deepEqual(next, { generation: 'new', events: [], refetch: true });
  // A server that names no generation: a lastId behind what is held is the same restart.
  assert.equal(mergeLogEvents({ generation: null, events: [{ id: 5 }] }, { events: [], lastId: 1 }, 10).refetch, true);
});

test('log filters combine kind, provider and account', () => {
  const events = [
    { id: 1, kind: 'usage', provider: 'anthropic', account: 'a' },
    { id: 2, kind: 'signin', provider: 'codex', account: 'b' },
    { id: 3, kind: 'usage', provider: 'codex', account: 'b' },
  ];
  assert.deepEqual(filterLogEvents(events, { kind: 'usage' }).map(e => e.id), [1, 3]);
  assert.deepEqual(filterLogEvents(events, { kind: 'all', provider: 'codex' }).map(e => e.id), [2, 3]);
  assert.deepEqual(filterLogEvents(events, { kind: 'usage', account: 'b' }).map(e => e.id), [3]);
});

test('log filters add the search and Errors only to kind, provider and account', () => {
  const events = [
    { id: 1, kind: 'usage', type: 'request', provider: 'anthropic', account: 'work', status: 200, message: 'POST /v1/messages' },
    { id: 2, kind: 'usage', type: 'request', provider: 'anthropic', account: 'work', status: 529, message: 'POST /v1/messages' },
    { id: 3, kind: 'auth', type: 'signed_out', provider: 'codex', account: 'home', message: 'Signed out' },
    { id: 4, kind: 'usage', type: 'request', provider: 'codex', account: 'home', status: 200, message: 'POST /v1/responses' },
  ];
  assert.deepEqual(filterLogEvents(events, { errors: true }).map(e => e.id), [2, 3]);
  assert.deepEqual(filterLogEvents(events, { errors: true, kind: 'usage' }).map(e => e.id), [2]);
  assert.deepEqual(filterLogEvents(events, { query: 'home' }).map(e => e.id), [3, 4]);
  assert.deepEqual(filterLogEvents(events, { query: 'home', errors: true }).map(e => e.id), [3]);
  assert.deepEqual(filterLogEvents(events, { query: '  ' }).map(e => e.id), [1, 2, 3, 4], 'a blank search keeps everything');
});

test('Errors only keeps failed requests and the events that lost a sign-in, an account or the pool', () => {
  const failed = [
    ['usage', 'request', 400], ['usage', 'request', 401], ['usage', 'request', 429], ['usage', 'request', 500], ['usage', 'request', 529],
    ['usage', 'request', null], ['usage', 'request', undefined],
    ['signin', 'signin_failed'], ['signin', 'signin_timeout'],
    ['auth', 'credential_rejected'], ['auth', 'signed_out'],
    ['rotation', 'exhausted'], ['rotation', 'hold'],
  ];
  const fine = [
    ['usage', 'request', 200], ['usage', 'request', 201], ['usage', 'request', 304],
    ['signin', 'signin_started'], ['signin', 'signin_succeeded'], ['signin', 'signin_cancelled'], ['signin', 'credentials_updated'],
    ['rotation', 'switch'], ['rotation', 'rate_limited'],
    ['control', 'switch'], ['control', 'threshold'], ['control', 'account_added'], ['control', 'account_removed'],
    ['control', 'enabled'], ['control', 'disabled'], ['control', 'priority'],
    ['credits', 'credit_granted'], ['credits', 'credit_expiring'],
  ];
  for (const [kind, type, status] of failed) assert.equal(logEventFailed({ kind, type, status }), true, `${kind}/${type}/${status} is a failure`);
  for (const [kind, type, status] of fine) assert.equal(logEventFailed({ kind, type, status }), false, `${kind}/${type}/${status} is not a failure`);
});

test('a request\'s status chip says the code, green for 2xx, amber for 4xx, red for 5xx and for none', () => {
  assert.deepEqual(logStatusChip(200), { text: '200', tone: 'ok' });
  assert.deepEqual(logStatusChip(204), { text: '204', tone: 'ok' });
  assert.deepEqual(logStatusChip(400), { text: '400', tone: 'warn' });
  assert.deepEqual(logStatusChip(429), { text: '429', tone: 'warn' });
  assert.deepEqual(logStatusChip(500), { text: '500', tone: 'bad' });
  assert.deepEqual(logStatusChip(529), { text: '529', tone: 'bad' });
  assert.deepEqual(logStatusChip(null), { text: 'none', tone: 'bad' });
  assert.deepEqual(logStatusChip(undefined), { text: 'none', tone: 'bad' });
  assert.deepEqual(logStatusChip(304), { text: '304', tone: '' });
});

test('the log search needs every word somewhere in what the row shows, ignoring case', () => {
  const e = { message: 'POST /v1/messages', account: 'Work', model: 'claude-fable-5-1', client: 'laptop', agent: 'claude-cli/2.1.3', reason: null, status: 529 };
  for (const q of ['work', 'WORK', '/v1/messages', 'fable 5.1', 'claude-fable', 'laptop', 'claude-cli', '529', 'work 529', '']) {
    assert.equal(logSearchMatch(e, q), true, `matches "${q}"`);
  }
  for (const q of ['home', 'work home', '200', 'codex']) assert.equal(logSearchMatch(e, q), false, `does not match "${q}"`);
  assert.equal(logSearchMatch({ message: 'Signed out', reason: 'refresh_rejected' }, 'refresh'), true, 'the reason code');
  assert.equal(logSearchMatch({ message: 'x', prompt: 'secret words' }, 'secret'), false, 'the prompt is not searched');
});

test('a log row\'s time is its local date and time to the second', () => {
  assert.equal(logTime(new Date(2026, 0, 5, 9, 3, 7).toISOString()), '2026-01-05 09:03:07');
  assert.equal(logTime(new Date(2026, 10, 19, 16, 48, 26).toISOString()), '2026-11-19 16:48:26');
  assert.equal(logTime('not a time'), '');
});

test('a log row puts a request\'s status, latency, model and tokens in columns, and another event\'s reason by its message', () => {
  const at = new Date(2026, 10, 19, 16, 48, 26).toISOString();
  assert.deepEqual(logRow({
    at, kind: 'usage', type: 'request', provider: 'anthropic', account: 'work', model: 'claude-fable-5-1', status: 529,
    inputTokens: 1500, outputTokens: 7, ms: 1234, client: 'laptop', agent: 'claude-cli/2.1.3', message: 'POST /v1/messages', prompt: 'hello',
  }), {
    when: '2026-11-19 16:48:26', kind: 'Usage', provider: 'Claude', status: { text: '529', tone: 'bad' }, ms: '1.2s',
    account: 'work', model: 'Fable 5.1', client: 'laptop \u00b7 claude-cli/2.1.3', tokens: '1.5k / 7', message: 'POST /v1/messages',
    reason: '', prompt: 'hello', failed: true, tone: 'bad', tint: '',
  });
  const out = logRow({ at, kind: 'auth', type: 'signed_out', provider: 'codex', account: 'home', message: 'Signed out', reason: 'refresh_rejected' });
  assert.equal(out.status, null, 'no status chip off a request');
  assert.equal(out.reason, 'refresh_rejected');
  assert.equal(out.kind, 'Auth');
  assert.equal(out.failed, true);
  assert.equal(out.tint, 'bad', 'an event with no status chip tints its message');
  assert.equal(out.ms, '');
  assert.equal(out.tokens, '');
  assert.equal(logRow({ kind: 'usage', type: 'request', status: 200, ms: 850 }).ms, '850ms');
  assert.equal(logRow({ kind: 'usage', type: 'request', status: 200 }).failed, false);
});

test('a log row\'s status chip is green for 2xx and red for every failed request, 4xx included', () => {
  const chip = (/** @type {any} */ status) => logRow({ kind: 'usage', type: 'request', status }).status;
  assert.deepEqual(chip(200), { text: '200', tone: 'ok' });
  for (const s of [400, 401, 429, 500, 529]) assert.deepEqual(chip(s), { text: String(s), tone: 'bad' }, `HTTP ${s}`);
  assert.deepEqual(chip(null), { text: 'none', tone: 'bad' });
});

test('a log row\'s message is toned by what the event did', () => {
  assert.equal(logEventTone({ type: 'signed_out' }), 'bad');
  assert.equal(logEventTone({ type: 'rate_limited' }), 'warn');
  assert.equal(logEventTone({ type: 'request', status: 529 }), 'bad');
  assert.equal(logEventTone({ type: 'request', status: 200 }), '');
});

test('the Logs footer says whether the page is reading, paused or failing, and when it last read', () => {
  assert.deepEqual(logReading({ paused: false, waiting: 0, error: null, readAt: '4:54:25 PM' }),
    { tone: 'live', text: 'Reading live · Last successful update: 4:54:25 PM' });
  assert.deepEqual(logReading({ paused: true, waiting: 3, error: null, readAt: '4:54:25 PM' }),
    { tone: 'paused', text: 'Reading paused · 3 new waiting · Last successful update: 4:54:25 PM' });
  assert.equal(logReading({ paused: true, waiting: 0, error: null, readAt: '4:54:25 PM' }).text,
    'Reading paused · Last successful update: 4:54:25 PM', 'nothing waiting is not said');
  assert.equal(logReading({ paused: false, waiting: 5, error: null, readAt: '4:54:25 PM' }).text,
    'Reading live · Last successful update: 4:54:25 PM', 'a live page has nothing waiting');
  assert.deepEqual(logReading({ paused: true, waiting: 0, error: 'status 500', readAt: '4:54:25 PM' }),
    { tone: 'err', text: 'Reading paused · cannot read the log: status 500 · Last successful update: 4:54:25 PM' },
    'a failed read colours the dot even while paused');
  assert.equal(logReading({ paused: false, waiting: 0, error: null, readAt: '' }).text, 'Reading live · Not read yet');
});

test('the Logs footer counts what is held and what is drawn, and says when the cap leaves matches out', () => {
  assert.equal(logCountText(1301, 930, 930), '1301 events loaded, 930 shown');
  assert.equal(logCountText(1800, 500, 1200), '1800 events loaded, 500 shown (the newest of 1200 that match)');
  assert.equal(logCountText(0, 0, 0), '0 events loaded, 0 shown');
});

test('the page ships the Logs footer helpers it is tested against', () => {
  const html = renderDashboardHtml();
  for (const fn of [logReading, logCountText]) assert.ok(html.includes(fn.toString()), `${fn.name} not serialized into the page`);
});

test('a refresh button is offered only where the probe would read the account', () => {
  assert.equal(canRefreshQuota({ name: 'a' }, { name: 'a', status: 'never' }), true);
  assert.equal(canRefreshQuota({ name: 'a' }, { name: 'a', status: 'running' }), true);
  assert.equal(canRefreshQuota({ name: 'a' }, { name: 'a', status: 'not-applicable' }), false);
  assert.equal(canRefreshQuota({ name: 'a', disabled: true }, { name: 'a', status: 'ok' }), false);
  assert.equal(canRefreshQuota({ name: 'a' }, null), false, 'no probe row, no button');
});

test('refreshQuotaRequest names the card\'s account with its provider and org', () => {
  const r = refreshQuotaRequest({ name: 'me@example.com', provider: 'codex', orgName: 'Acme' }, 'k');
  assert.equal(r.url, '/teamclaude/probe');
  assert.equal(r.init.method, 'POST');
  assert.equal(r.init.headers['x-api-key'], 'k');
  assert.deepEqual(JSON.parse(r.init.body), { account: 'me@example.com', provider: 'codex', org: 'Acme' });
  // No org on the card, no org in the request: an empty one would match nothing.
  assert.deepEqual(JSON.parse(refreshQuotaRequest({ name: 'a', provider: 'anthropic', orgName: null }, null).init.body),
    { account: 'a', provider: 'anthropic' });
  assert.equal(refreshQuotaRequest({ name: 'a' }, null).init.headers['x-api-key'], '');
  assert.deepEqual(refreshQuotaOutcome({ ok: true, account: 'a', status: 'ok' }), { kind: 'ok', text: 'quota refreshed' });
  assert.deepEqual(refreshQuotaOutcome({ ok: false, error: 'the account is disabled' }),
    { kind: 'error', text: 'quota refresh failed: the account is disabled' });
  assert.equal(refreshQuotaOutcome(null).kind, 'error');
});

// ── Codex reset credits: the count each page shows, and the button ──────────

const NOW = Date.now();
/** @param {any} reading @param {Record<string, any>} [extra] */
const codexWith = (reading, extra = {}) => ({ name: 'c', provider: 'codex', quota: reading === undefined ? {} : { resetCredits: reading }, ...extra });

test('codexResetsLeft reads a fresh count, says zero, and stays silent without a reading', () => {
  assert.equal(codexResetsLeft(codexWith({ available: 2, seenAt: NOW - 60_000 }), NOW), 2);
  assert.equal(codexResetsLeft(codexWith({ available: 0, seenAt: NOW }), NOW), 0, 'zero is a reading, and the page says so');
  assert.equal(codexResetsLeft(codexWith(undefined), NOW), null, 'no usage reading yet');
  assert.equal(codexResetsLeft(codexWith({ available: 2, seenAt: NOW - 8 * 24 * 3600_000 }), NOW), null, 'too old to trust');
  assert.equal(codexResetsLeft(codexWith({ available: 1, seenAt: NOW, expiresAt: NOW - 1 }), NOW), 0, 'past its expiry');
  assert.equal(codexResetsLeft({ name: 'x', provider: 'anthropic', quota: { resetCredits: { available: 1, seenAt: NOW } } }, NOW), null,
    'a Claude banked reset is not a Codex one');
});

test('codexResetsSummary adds up the accounts that have a reading', () => {
  const accounts = [codexWith({ available: 2, seenAt: NOW }), codexWith({ available: 1, seenAt: NOW }), codexWith(undefined), codexWith({ available: 0, seenAt: NOW })];
  assert.deepEqual(codexResetsSummary(accounts, NOW), { left: 3, accounts: 3 });
  assert.equal(codexResetsSummary([codexWith(undefined)], NOW), null);
  assert.equal(codexResetsSummary([], NOW), null);
});

test('the reset button needs a credit, an enabled account and a key allowed to spend it', () => {
  const operator = { kind: 'operator', client: null, refused: [] };
  const client = { kind: 'client', client: 'laptop', refused: ['/teamclaude/reset-credits/redeem'] };
  const holding = codexWith({ available: 1, seenAt: NOW });
  assert.equal(canRedeemReset(holding, operator, NOW), true);
  assert.equal(canRedeemReset(holding, client, NOW), false);
  assert.equal(canRedeemReset({ ...holding, disabled: true }, operator, NOW), false);
  assert.equal(canRedeemReset(codexWith({ available: 0, seenAt: NOW }), operator, NOW), false);
  assert.equal(canRedeemReset(codexWith(undefined), operator, NOW), false);
});

test('redeemResetRequest posts the card\'s account to the redeem route', () => {
  const r = redeemResetRequest({ name: 'me@example.com', provider: 'codex', orgName: 'Acme' }, 'k');
  assert.equal(r.url, '/teamclaude/reset-credits/redeem');
  assert.equal(r.init.method, 'POST');
  assert.equal(r.init.headers['x-api-key'], 'k');
  assert.deepEqual(JSON.parse(r.init.body), { account: 'me@example.com', provider: 'codex', org: 'Acme' });
});

test('redeemResetOutcome tells a spent reset, a declined one and an unanswered one apart', () => {
  assert.deepEqual(redeemResetOutcome({ ok: true, windowsReset: 2 }), { kind: 'ok', text: 'usage reset: 2 limit windows cleared' });
  assert.deepEqual(redeemResetOutcome({ ok: true, windowsReset: 1 }), { kind: 'ok', text: 'usage reset: 1 limit window cleared' });
  assert.deepEqual(redeemResetOutcome({ ok: true }), { kind: 'ok', text: 'usage reset' });
  assert.equal(redeemResetOutcome({ ok: false, code: 'nothing_to_reset' }).kind, 'warn');
  assert.match(redeemResetOutcome({ ok: false, code: 'nothing_to_reset' }).text, /no reset was used/);
  assert.equal(redeemResetOutcome({ ok: false, code: 'no_credit' }).text, 'no resets left on this account');
  assert.match(redeemResetOutcome({ ok: false, uncertain: true, error: 'x' }).text, /may still have gone through/);
  assert.deepEqual(redeemResetOutcome({ ok: false, error: 'a client key cannot spend reset credits' }),
    { kind: 'error', text: 'reset failed: a client key cannot spend reset credits' });
  // The relay's answer when a linked instance dropped the connection: the
  // peer may have spent the credit before it went.
  assert.deepEqual(redeemResetOutcome({ ok: false, unreachable: true, error: 'laptop is unreachable (socket hang up)' }),
    { kind: 'error', text: REDEEM_UNCERTAIN_TEXT });
  assert.deepEqual(redeemResetOutcome(null), { kind: 'error', text: REDEEM_UNCERTAIN_TEXT },
    'no verdict read is not a failure: the credit may be gone');
});

test('resetClickStep decides on the clock at the click, not when the button was drawn', () => {
  const T = 1_000_000;
  assert.equal(resetClickStep(undefined, T, 8000, 400), 'arm');
  assert.equal(resetClickStep(T, T + 100, 8000, 400), 'wait', 'a double-click is not a decision');
  assert.equal(resetClickStep(T, T + 2000, 8000, 400), 'redeem');
  assert.equal(resetClickStep(T, T + 8000, 8000, 400), 'arm', 'the window has closed: arm again');
  assert.equal(resetClickStep(T, T + 60_000, 8000, 400), 'arm');
});

test('account token total includes the cache fields', () => {
  // totalInputTokens counts uncached input only; omitting the cache fields
  // understates a Claude Code account by orders of magnitude.
  assert.equal(accountTokens({
    totalInputTokens: 1, totalOutputTokens: 2,
    totalCacheReadTokens: 100, totalCacheCreationTokens: 10,
  }), 113);
  assert.equal(accountTokens({}), 0);
  assert.equal(accountTokens(null), 0);
});

test('account metadata and session state are separate badges', () => {
  const badges = accountBadges({
    name: 'corp', provider: 'codex', type: 'oauth', priority: -2,
    status: 'active', sessions: 1, knownSessions: 3,
  }, 'legacy', { anthropic: 'personal', codex: 'corp' });
  assert.deepEqual(badges, [
    { cls: 'provider codex', text: 'Codex' },
    { cls: 'meta', text: 'oauth' },
    { cls: 'meta priority', text: 'prio -2' },
    { cls: 'current', text: 'current' },
    { cls: 'active', text: 'active' },
    { cls: 'sessions', text: '1 recent' },
    { cls: 'sessions known', text: '3 known' },
  ]);
});

// ── per-account switch threshold (#409) ───────────────────────

test('thresholdBadgeText is silent with no override, or one that matches the fleet', () => {
  assert.equal(thresholdBadgeText(null, 0.98, null), '');
  assert.equal(thresholdBadgeText(undefined, 0.98, null), '');
  assert.equal(thresholdBadgeText(0.98, 0.98, null), '');
  assert.equal(thresholdBadgeText({ unified7d: 0.98 }, 0.98, null), '');
  // A hand-edited array is the #425 hazard class — refused, not spread into
  // numeric bucket keys.
  assert.equal(thresholdBadgeText([0.5], 0.98, null), '');
});

test('thresholdBadgeText names a bare-number override "at", and a table by bucket', () => {
  assert.equal(thresholdBadgeText(1.0, 0.98, null), 'switch at 100%');
  assert.equal(thresholdBadgeText({ unified7dFable: 0.8 }, 0.98, null), 'switch fable 80%');
  assert.equal(
    thresholdBadgeText({ unified7d: 0.9, unified7dFable: 0.8 }, 0.98, null),
    'switch 7d 90%, fable 80%',
  );
  // A per-bucket fleet table, not just a bare fleet number: the account's
  // unified7d entry is compared against the fleet's OWN unified7d, not its
  // default — an account that merely matches the fleet's per-bucket override
  // must stay silent on that bucket.
  assert.equal(thresholdBadgeText({ unified7d: 0.9 }, 0.98, { default: 0.98, unified7d: 0.9 }), '');
  assert.equal(thresholdBadgeText({ unified7d: 0.85 }, 0.98, { default: 0.98, unified7d: 0.9 }), 'switch 7d 85%');
});

test('thresholdBadgeText names a bucket the account default moves off the fleet table', () => {
  // The defaults agree, so the old default-to-default comparison said nothing,
  // yet this account's weekly wall really is 98% where the fleet's is 85%.
  const fleetTable = { default: 0.98, unified7d: 0.85 };
  assert.equal(thresholdBadgeText(0.98, 0.98, fleetTable), 'switch 7d 98%');
  assert.equal(thresholdBadgeText({ default: 0.98 }, 0.98, fleetTable), 'switch 7d 98%');
  // An account entry for that bucket answers for it, equal to the fleet's or not.
  assert.equal(thresholdBadgeText({ default: 0.98, unified7d: 0.85 }, 0.98, fleetTable), '');
  // A differing default already covers every unlisted bucket.
  assert.equal(thresholdBadgeText(1.0, 0.98, fleetTable), 'switch at 100%');
});

test('accountBadges names a routed account\'s proxy as the status payload masks it, and stays silent otherwise', () => {
  const routed = accountBadges({ name: 'a', type: 'oauth', routing: 'socks5h://alice:***@proxy.example.com:1080' }, null, null);
  assert.deepEqual(routed.find(b => b.cls === 'meta routing'), { cls: 'meta routing', text: 'via socks5h://alice:***@proxy.example.com:1080' });
  assert.equal(accountBadges({ name: 'a', type: 'oauth' }, null, null).some(b => /routing/.test(b.cls)), false);
  // The payload is masked at the source. A parsed object would mean the live
  // account leaked into it, password and all: draw nothing rather than that.
  const leaked = accountBadges({ name: 'a', type: 'oauth', routing: { host: 'h', password: 'p' } }, null, null);
  assert.equal(leaked.some(b => /routing/.test(b.cls)), false);
});

test('accountBadges adds the threshold badge only when it differs from the fleet', () => {
  const withFleet = accountBadges({ name: 'a', type: 'oauth', switchThreshold: 1.0 }, null, null, null, 0.98, null);
  assert.deepEqual(withFleet[withFleet.length - 1], { cls: 'meta threshold', text: 'switch at 100%' });

  const matching = accountBadges({ name: 'a', type: 'oauth', switchThreshold: 0.98 }, null, null, null, 0.98, null);
  assert.ok(!matching.some(b => b.cls.includes('threshold')), 'an override equal to the fleet stays silent');

  // No `switchThreshold` on the account at all (the common case, and the
  // shape the pre-#409 unit test above still exercises): no badge, whatever
  // the fleet args are, fleet omitted included — never a crash.
  const noOverride = accountBadges({ name: 'a', type: 'oauth' }, null, null);
  assert.ok(!noOverride.some(b => b.cls.includes('threshold')));
});

// The shape the server emits: a row is one CONVERSATION, keyed by the pin key
// routing uses, with the session it belongs to and the conversation's digest
// beside it as separate labels.
const SESSIONS = {
  items: [
    {
      id: 's-old/conv-old-0123456789abc', session: 's-old', conversation: 'conv-old-0123456789abc',
      client: 'bob', dimensions: { project: 'p2' }, active: false,
      requests: 2, lastSeen: 200, pins: { unified7d: 1 },
      tokens: { unified7d: { cacheRead: 5, cacheCreation: 1, input: 2, output: 1, context: 8 } },
    },
    {
      id: 's-new/conv-new-0123456789abc', session: 's-new', conversation: 'conv-new-0123456789abc',
      client: 'alice', dimensions: { project: 'p1' }, active: true,
      requests: 1, lastSeen: 100, pins: { unified7d: 0, unified7dFable: 1 },
      tokens: {
        unified7d: { cacheRead: 900, cacheCreation: 50, input: 10, output: 5, context: 960 },
        unified7dFable: { cacheRead: 0, cacheCreation: 0, input: 4, output: 2, context: 4 },
      },
    },
  ],
};

test('a conversation row totals what the responses reported, cache included', () => {
  const rows = sessionRows(SESSIONS);
  const row = rows.find(r => r.session === 's-new');
  // input+output alone would say 21 for a conversation that actually cost 971.
  assert.equal(row.input + row.output, 21);
  assert.equal(row.total, 971);
  assert.equal(row.cacheRead, 900);
  // Summed across every weekly bucket the conversation touched.
  assert.equal(row.context, 964);
  // A conversation spending two model families is served by two accounts at
  // once, which is why this is a pin map and not one index.
  assert.equal(row.accounts, '0, 1');
  assert.equal(row.client, 'alice');
  assert.equal(row.project, 'p1');
});

test('a fan-out is one row per conversation, under the one session that owns them', () => {
  // The rows of one client session are identical but for the conversation, so
  // the session alone cannot tell them apart — and the key that can is a
  // composite nobody recognises, so it is not what the table shows.
  const rows = sessionRows({
    items: [
      { id: 'sess-7/aaaaaaaaaaaaaaaaaaaaaa', session: 'sess-7', conversation: 'aaaaaaaaaaaaaaaaaaaaaa', client: 'alice', pins: {}, tokens: {} },
      { id: 'sess-7/bbbbbbbbbbbbbbbbbbbbbb', session: 'sess-7', conversation: 'bbbbbbbbbbbbbbbbbbbbbb', client: 'alice', pins: {}, tokens: {} },
    ],
  });
  assert.deepEqual(rows.map(r => r.session), ['sess-7', 'sess-7']);
  // Eight characters of the digest: enough to separate siblings, narrow enough
  // for a column beside the session.
  assert.deepEqual(rows.map(r => r.conversation), ['aaaaaaaa', 'bbbbbbbb']);
});

test('session rows tolerate a payload with nothing in it', () => {
  assert.deepEqual(sessionRows({}), []);
  assert.deepEqual(sessionRows(null), []);
  // A record no request ever labelled (touch() alone) names no session, and
  // falls back to the key it is filed under rather than rendering blank.
  const [bare] = sessionRows({ items: [{ id: 'x' }] });
  assert.deepEqual(
    { id: bare.id, session: bare.session, conversation: bare.conversation, client: bare.client, project: bare.project, total: bare.total, accounts: bare.accounts },
    { id: 'x', session: 'x', conversation: '', client: '', project: '', total: 0, accounts: '' },
  );
});

test('filters narrow by project and client, and combine', () => {
  const rows = sessionRows(SESSIONS);
  assert.deepEqual(filterSessionRows(rows, { project: 'p1' }).map(r => r.session), ['s-new']);
  assert.deepEqual(filterSessionRows(rows, { client: 'bob' }).map(r => r.session), ['s-old']);
  assert.deepEqual(filterSessionRows(rows, { project: 'p1', client: 'bob' }), []);
  // An empty filter is "All", not a match against the empty string.
  assert.equal(filterSessionRows(rows, { project: '', client: '' }).length, 2);
  assert.equal(filterSessionRows(rows, {}).length, 2);
});

test('sorting handles both text and number columns, and does not mutate', () => {
  const rows = sessionRows(SESSIONS);
  const before = rows.map(r => r.session);
  assert.deepEqual(sortRows(rows, 'total', 'desc').map(r => r.session), ['s-new', 's-old']);
  assert.deepEqual(sortRows(rows, 'total', 'asc').map(r => r.session), ['s-old', 's-new']);
  assert.deepEqual(sortRows(rows, 'client', 'asc').map(r => r.session), ['s-new', 's-old']);
  assert.deepEqual(sortRows(rows, 'client', 'desc').map(r => r.session), ['s-old', 's-new']);
  assert.deepEqual(rows.map(r => r.session), before, 'the caller\'s array is untouched');
  assert.deepEqual(sortRows(null, 'total', 'desc'), []);
});

test('filter options are unique, sorted, and drop the unlabelled', () => {
  assert.deepEqual(uniqSorted(['b', 'a', '', 'a', null, undefined]), ['a', 'b']);
  assert.deepEqual(uniqSorted([]), []);
  assert.deepEqual(uniqSorted(null), []);
});

test('switchOutcome separates the choice being recorded from traffic following it', () => {
  assert.deepEqual(switchOutcome({ ok: true, account: 'b', eligible: true }), { kind: 'ok', text: 'switched to b' });
  // A spent or disabled target is still switched to (that is the TUI's behaviour),
  // but saying "done" would hide that rotation skips it on the very next request.
  assert.deepEqual(
    switchOutcome({ ok: true, account: 'b', eligible: false, reason: 'disabled by operator' }),
    { kind: 'warn', text: 'switched to b, but rotation will not use it: disabled by operator' },
  );
  assert.deepEqual(switchOutcome({ ok: false, error: 'no such account "x"' }), { kind: 'error', text: 'switch failed: no such account "x"' });
  assert.deepEqual(switchOutcome(null), { kind: 'error', text: 'switch failed' });
});

test('the switch button\'s request passes the same-origin gate and moves the current account', async () => {
  const am = new AccountManager([
    { name: 'a', type: 'api_key', apiKey: 'sk-a' },
    { name: 'b', type: 'api_key', apiKey: 'sk-b' },
  ], 0.98);
  const proxy = createProxyServer(am, { proxy: { apiKey: 'secret' }, upstream: 'http://127.0.0.1:9' });
  const port = await listen(proxy);
  const origin = `http://127.0.0.1:${port}`;
  const status = async () => (await fetch(`${origin}/teamclaude/status`, { headers: { 'x-api-key': 'secret' } })).json();
  try {
    assert.equal((await status()).currentAccount, 'a');

    // The request the page builds, plus the two headers a browser adds to a
    // same-origin fetch. This proves the CSRF gate, not the key: the test runs
    // on loopback, which the key gate exempts, so the key here is inert. Key
    // acceptance is covered in control-csrf.test.js; the gate is what the
    // button depends on, and it runs regardless of loopback.
    const r = switchRequest('b', 'secret');
    const ok = await fetch(origin + r.url, { ...r.init, headers: { ...r.init.headers, origin, 'sec-fetch-site': 'same-origin' } });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true, account: 'b', eligible: true });
    assert.equal((await status()).currentAccount, 'b');

    // The same request from another site is refused — a page the operator
    // happens to visit cannot drive the button.
    const evil = await fetch(origin + r.url, { ...r.init, headers: { ...r.init.headers, origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' } });
    assert.equal(evil.status, 403);
    assert.match((await evil.json()).error, /cross-origin/);
    assert.equal((await status()).currentAccount, 'b', 'unchanged');
  } finally {
    proxy.close();
  }
});

test('the dashboard exposes reload and one-shot probe controls', () => {
  const html = renderDashboardHtml();
  assert.match(html, /id="reload"/);
  assert.match(html, /id="probe"/);
  assert.match(html, /\/teamclaude\/reload/);
  assert.match(html, /\/teamclaude\/probe/);
});

test('the probe control invokes the server hook', async () => {
  let calls = 0;
  const am = new AccountManager([{ name: 'a', type: 'api_key', apiKey: 'sk-x' }], 0.98);
  const proxy = createProxyServer(am, { proxy: { apiKey: 'secret' }, upstream: 'http://127.0.0.1:9' }, {
    probeQuota: async () => { calls++; },
  });
  const port = await listen(proxy);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/teamclaude/probe`, {
      method: 'POST', headers: { origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin' },
    });
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(calls, 1);
  } finally {
    proxy.close();
  }
});

test('the probe route refreshes one account when the body names it', async () => {
  const am = new AccountManager([
    { name: 'a', type: 'api_key', apiKey: 'sk-a' },
    { name: 'b', type: 'api_key', apiKey: 'sk-b' },
  ], 0.98);
  let fleet = 0;
  const single = [];
  const answers = {
    a: { probed: true, status: { status: 'ok', error: null } },
    b: { probed: false, reason: 'the account is disabled' },
  };
  const proxy = createProxyServer(am, { proxy: { apiKey: 'secret' }, upstream: 'http://127.0.0.1:9' }, {
    probeQuota: async () => { fleet++; },
    probeAccountQuota: async (account) => { single.push(account.name); return answers[account.name]; },
  });
  const port = await listen(proxy);
  const post = body => fetch(`http://127.0.0.1:${port}/teamclaude/probe`, {
    method: 'POST', headers: { 'x-api-key': 'secret', 'content-type': 'application/json' }, body,
  });
  try {
    let res = await post(JSON.stringify({ account: 'a' }));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, account: 'a', status: 'ok' });
    assert.deepEqual(single, ['a']);
    assert.equal(fleet, 0, 'a named account is not a fleet probe');

    res = await post(JSON.stringify({ account: 'b' }));
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), { ok: false, account: 'b', error: 'the account is disabled' });

    answers.a = { probed: true, status: { status: 'error', error: 'usage endpoint said no' } };
    res = await post(JSON.stringify({ account: 'a' }));
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { ok: false, account: 'a', status: 'error', error: 'usage endpoint said no' });

    res = await post(JSON.stringify({ account: 'nobody' }));
    assert.equal(res.status, 404);
    assert.deepEqual((await res.json()).accounts, ['a', 'b']);

    res = await post(JSON.stringify({ account: '  ' }));
    assert.equal(res.status, 400);
    res = await post('{not json');
    assert.equal(res.status, 400);
    assert.deepEqual(single, ['a', 'b', 'a'], 'nothing probed for a bad request');

    // No body is still the fleet probe the CLI and the page-wide button send.
    res = await post(undefined);
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(fleet, 1);
  } finally {
    proxy.close();
  }
});

test('the probe route refreshes the namesake the card names, not the first match', async () => {
  // One email holding a Claude and a Codex login: the same name on two cards.
  const am = new AccountManager([
    { name: 'me@example.com', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 },
    { name: 'me@example.com', type: 'oauth', provider: 'codex', accountId: 'acct', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 },
  ], 0.98);
  const probed = [];
  const proxy = createProxyServer(am, { proxy: { apiKey: 'secret' }, upstream: 'http://127.0.0.1:9' }, {
    probeQuota: async () => {},
    probeAccountQuota: async (account) => { probed.push(account); return { probed: true, status: { status: 'ok' } }; },
  });
  const port = await listen(proxy);
  const post = body => fetch(`http://127.0.0.1:${port}/teamclaude/probe`, {
    method: 'POST', headers: { 'x-api-key': 'secret', 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  try {
    let res = await post({ account: 'me@example.com', provider: 'codex' });
    assert.equal(res.status, 200);
    assert.equal(probed.at(-1), am.accounts[1]);
    res = await post({ account: 'me@example.com', provider: 'anthropic' });
    assert.equal(res.status, 200);
    assert.equal(probed.at(-1), am.accounts[0]);
    // The name alone is refused rather than resolved to whichever comes first.
    res = await post({ account: 'me@example.com' });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /more than one account/);
    assert.equal(probed.length, 2);
  } finally {
    proxy.close();
  }
});

test('resolveAccountTarget narrows by org, and by uuid without asking', () => {
  const am = { accounts: [
    { name: 'me@example.com (Acme)', orgName: 'Acme', orgUuid: 'org-1', accountUuid: 'u-1' },
    { name: 'me@example.com (Beta)', orgName: 'Beta', orgUuid: 'org-2', accountUuid: 'u-1' },
  ] };
  assert.deepEqual(resolveAccountTarget(am, { account: 'me@example.com', org: 'beta' }), { index: 1 });
  assert.deepEqual(resolveAccountTarget(am, { account: 'me@example.com', org: 'org-1' }), { index: 0 });
  assert.deepEqual(resolveAccountTarget(am, { account: 'me@example.com' }), { ambiguous: true });
  assert.deepEqual(resolveAccountTarget(am, { account: 'me@example.com (Beta)' }), { index: 1 });
  assert.deepEqual(resolveAccountTarget(am, { account: 'u-1/org-2' }), { index: 1 });
  assert.equal(resolveAccountTarget(am, { account: 'me@example.com', org: 'Gamma' }), null);
});

test('a server without a single-account probe says so rather than probing the fleet', async () => {
  const am = new AccountManager([{ name: 'a', type: 'api_key', apiKey: 'sk-a' }], 0.98);
  let fleet = 0;
  const proxy = createProxyServer(am, { proxy: { apiKey: 'secret' }, upstream: 'http://127.0.0.1:9' }, {
    probeQuota: async () => { fleet++; },
  });
  const port = await listen(proxy);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/teamclaude/probe`, {
      method: 'POST', headers: { 'x-api-key': 'secret' }, body: JSON.stringify({ account: 'a' }),
    });
    assert.equal(res.status, 501);
    assert.equal(fleet, 0);
  } finally {
    proxy.close();
  }
});

// The shape /teamclaude/status reports per route: the server's own target for
// the family, and every account with whether it could serve it.
const ROUTED = {
  currentAccount: 'a',
  routes: [{
    name: 'fable', match: ['*fable*'], autocreated: true, pinned: null, target: 'b',
    accounts: [{ name: 'a', eligible: false }, { name: 'b', eligible: true }, { name: 'c', eligible: true }],
  }],
};

test('dashboard payload identifies both provider cursors without one false global current', () => {
  const am = new AccountManager([
    { name: 'claude', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 },
    { name: 'codex', type: 'oauth', provider: 'codex', accountId: 'acct', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 },
  ], 0.98);
  am.getActiveAccount(null, 'gpt-5.6-sol', null, null, 'codex');

  const status = am.getStatus();
  assert.deepEqual(status.currentAccounts, { anthropic: 'claude', codex: 'codex' });
  const html = renderDashboardHtml();
  assert.match(html, /currentAccounts/);
  assert.match(html, /providerLabel/);
});

test('mixed-provider routing reports one default row per provider', () => {
  const rows = routeRows({
    currentAccount: 'codex',
    currentAccounts: { anthropic: 'claude', codex: 'codex' },
    defaultTargets: { anthropic: 'claude', codex: 'codex' },
    accounts: [
      { name: 'claude', provider: 'anthropic', unavailable: null },
      { name: 'codex', provider: 'codex', unavailable: null },
    ],
    routes: [{
      name: 'fable', provider: 'anthropic', match: ['*fable*'], target: 'claude',
      accounts: [{ name: 'claude', eligible: true }],
    }],
  });
  assert.deepEqual(
    rows.map(r => ({ label: r.label, provider: r.provider, target: r.target })),
    [
      { label: 'Fable', provider: 'anthropic', target: 'claude' },
      { label: 'Claude default', provider: 'anthropic', target: 'claude' },
      { label: 'Codex default', provider: 'codex', target: 'codex' },
    ],
  );
});

test('route rows say where each family goes, why, and where everything else goes', () => {
  const rows = routeRows(ROUTED);
  assert.equal(rows.length, 2);
  const [fable, rest] = rows;
  // A family diverted away from the current account shows the server's target,
  // not a re-derivation from quota bars, and names the accounts that cannot
  // take it — that is the reason the family is elsewhere.
  assert.deepEqual(
    { label: fable.label, match: fable.match, target: fable.target, eligible: fable.eligible, ineligible: fable.ineligible },
    { label: 'Fable', match: '*fable*', target: 'b', eligible: ['b', 'c'], ineligible: ['a'] },
  );
  assert.equal(fable.autocreated, true);
  // The default row is the current account: everything without a route lands there.
  assert.deepEqual({ label: rest.label, target: rest.target, match: rest.match }, { label: 'Everything else', target: 'a', match: '' });
});

test('a pinned route carries its pin, and says when routing is not honouring it', () => {
  const honoured = routeRows({ ...ROUTED, routes: [{ ...ROUTED.routes[0], pinned: 'c', target: 'c' }] })[0];
  assert.deepEqual({ pinned: honoured.pinned, target: honoured.target, mismatch: honoured.pinMismatch }, { pinned: 'c', target: 'c', mismatch: false });
  // The server skips a pin whose account cannot serve the family; "b · pinned"
  // would read as b being the pin. The row must carry both names.
  const skipped = routeRows({ ...ROUTED, routes: [{ ...ROUTED.routes[0], pinned: 'c', target: 'b' }] })[0];
  assert.deepEqual({ pinned: skipped.pinned, target: skipped.target, mismatch: skipped.pinMismatch }, { pinned: 'c', target: 'b', mismatch: true });
});

test('the default row is the server\'s defaultTarget, and says why when it is not the current account', () => {
  const blocked = { ...ROUTED, defaultTarget: 'b', accounts: [{ name: 'a', unavailable: 'throttled' }, { name: 'b', unavailable: null }] };
  const row = routeRows(blocked)[1];
  assert.equal(row.kind, 'default');
  assert.equal(row.target, 'b', 'not the current account');
  assert.equal(row.current, 'a');
  assert.equal(row.currentUnavailable, 'throttled');
  // Without defaultTarget (an older server) the row falls back to the current account.
  assert.equal(routeRows(ROUTED)[1].target, 'a');
});

test('a route whose every glob is blocked has no reachable target', () => {
  assert.equal(routeRows({ ...ROUTED, blockedModels: ['*fable*'] })[0].blocked, true);
  assert.equal(routeRows({ ...ROUTED, blockedModels: ['*opus*'] })[0].blocked, false);
  assert.equal(routeRows(ROUTED)[0].blocked, false);
  const empty = routeRows({ ...ROUTED, routes: [{ ...ROUTED.routes[0], target: null, accounts: [] }] })[0];
  assert.deepEqual({ target: empty.target, eligible: empty.eligible, ineligible: empty.ineligible }, { target: null, eligible: [], ineligible: [] });
});

test('route rows read the shape a real AccountManager reports', () => {
  const am = new AccountManager([
    { name: 'a', type: 'api_key', apiKey: 'sk-a' },
    { name: 'b', type: 'api_key', apiKey: 'sk-b' },
  ], 0.98);
  const H = 3600_000;
  Object.assign(am.accounts[0].quota, { unified7d: 0.3, unified7dReset: Date.now() + 4 * H, unified7dFable: 0.99, unified7dFableReset: Date.now() + 4 * H });
  Object.assign(am.accounts[1].quota, { unified7d: 0.1, unified7dReset: Date.now() + 90 * H, unified7dFable: 0.1, unified7dFableReset: Date.now() + 90 * H });
  const rows = routeRows(am.getStatus());
  const fable = rows.find(r => r.name === 'fable');
  assert.ok(fable, 'the server autocreates a Fable route once an account meters it');
  assert.deepEqual({ target: fable.target, ineligible: fable.ineligible }, { target: 'b', ineligible: ['a'] });
  assert.deepEqual({ target: rows[rows.length - 1].target, current: rows[rows.length - 1].current }, { target: 'a', current: 'a' });
  // The current account becomes unusable: the default row follows the server,
  // not the stale current name.
  am.setDisabled(0, true);
  const after = routeRows(am.getStatus())[rows.length - 1];
  assert.deepEqual({ target: after.target, current: after.current, why: after.currentUnavailable }, { target: 'b', current: 'a', why: 'disabled' });
});

test('a fleet with no routes renders no section', () => {
  // Without a metered family there is nothing to route: the summary line
  // already names the current account, so no redundant one-row table.
  assert.deepEqual(routeRows({ currentAccount: 'a', routes: [] }), []);
  assert.deepEqual(routeRows({ currentAccount: 'a' }), []);
  assert.deepEqual(routeRows(null), []);
});

// Built from a REAL getStatus() rather than a hand-written object: a previous
// version of this banner was validated against a payload the server can never
// emit, and the impossible fixture hid a false positive.
function fleetStatus(mutate) {
  const am = new AccountManager([
    { name: 'a', type: 'api_key', apiKey: 'sk-a' },
    { name: 'b', type: 'api_key', apiKey: 'sk-b' },
  ], 0.98);
  mutate?.(am);
  return am.getStatus({ sessionDetail: true });
}
/**
 * Drive a conversation to `n` consecutive no-answer outcomes on a real tracker.
 * `id` is the pin key; `labels` carries the session and conversation names the
 * request path attaches to it, which most cases here do not need.
 */
function starve(am, id, n, client = 'alice', labels = null) {
  for (let i = 0; i < n; i++) {
    am.beginSession(id, { client, dimensions: {}, ...labels });
    am.endSession(id, false);
  }
}

test('a starving session is named, and a working one is not', () => {
  const named = problems(fleetStatus(am => starve(am, 'deadbeef1234', STARVED_MIN)));
  assert.equal(named.length, 1);
  assert.equal(named[0].kind, 'starved-session');
  assert.equal(named[0].severity, 'bad');
  assert.match(named[0].text, /alice's session deadbeef/);
  assert.match(named[0].text, new RegExp(`${STARVED_MIN} requests in a row`));

  // One usable answer clears the streak — the session is working again.
  assert.deepEqual(problems(fleetStatus(am => {
    starve(am, 'deadbeef1234', STARVED_MIN);
    am.beginSession('deadbeef1234'); am.endSession('deadbeef1234', true);
  })), []);
  // Literals, not STARVED_MIN: written in terms of the constant, these passed
  // with the threshold set to 1 (fires on a single failure) and to 20 (never
  // fires). The value is part of the behaviour, so the test has to name it.
  assert.deepEqual(problems(fleetStatus(am => starve(am, 'deadbeef1234', 4))), [], 'four in a row is a wobble');
  assert.equal(problems(fleetStatus(am => starve(am, 'deadbeef1234', 5))).length, 1, 'five is an alarm');
  // A brand-new session, and a fleet doing nothing.
  assert.deepEqual(problems(fleetStatus(am => am.beginSession('fresh1234', { client: 'bob' }))), []);
  assert.deepEqual(problems(fleetStatus()), []);
});

test('a starving line names the session and the conversation, never the key', () => {
  // A fan-out starves as a group, so lines carrying only the session would read
  // as the same line repeated; the pin key that does separate them is a
  // composite an operator has never seen and cannot look up.
  const out = problems(fleetStatus(am => starve(am, 'deadbeef1234/AbCdEfGhIjKlMnOpQrStUv', STARVED_MIN, 'alice',
    { sessionId: 'deadbeef1234', conversation: 'AbCdEfGhIjKlMnOpQrStUv' })));
  assert.equal(out.length, 1);
  assert.match(out[0].text, /alice's session deadbeef, conversation AbCdEfGh, has had/);
  assert.doesNotMatch(out[0].text, /\//);
});

test('a session that starved and then went quiet stops being reported', () => {
  const am = new AccountManager([{ name: 'a', type: 'api_key', apiKey: 'sk-a' }], 0.98);
  starve(am, 'deadbeef1234', 9);
  assert.equal(problems(am.getStatus({ sessionDetail: true })).length, 1, 'reported while it is trying');
  // Past the active window: the row survives in items[] with its streak intact,
  // and only `active` keeps it out of the banner — deleting that filter passed
  // every other test in this file.
  const rec = am.sessionTracker.sessions.get('deadbeef1234');
  rec.lastSeen -= 5 * 60 * 1000;
  rec.inFlight = 0;
  const detailed = am.getStatus({ sessionDetail: true });
  assert.equal(detailed.sessions.items[0].starved, 9, 'the streak is still on the record');
  assert.deepEqual(problems(detailed), [], 'but a session that stopped trying is not starving');
  assert.deepEqual(problems(am.getStatus()), [], 'and the aggregate has cleared too');
});

test('many starving sessions are capped, worst first, with the rest counted', () => {
  const am = new AccountManager([{ name: 'a', type: 'api_key', apiKey: 'sk-a' }], 0.98);
  const depth = { aaaaaaaa1111: 5, bbbbbbbb2222: 9, cccccccc3333: 6, dddddddd4444: 7, eeeeeeee5555: 8 };
  for (const [id, n] of Object.entries(depth)) starve(am, id, n, id.slice(0, 3));
  const out = problems(am.getStatus({ sessionDetail: true }));
  assert.equal(out.length, STARVED_LIST_MAX + 1, 'capped, plus one summary line');
  // Worst first — items[] arrives sorted by recency, which is a different order.
  assert.match(out[0].text, /bbbbbbbb/);
  assert.match(out[1].text, /eeeeeeee/);
  assert.match(out[2].text, /dddddddd/);
  assert.equal(out[3].kind, 'starved-more');
  assert.match(out[3].text, new RegExp(`and ${5 - STARVED_LIST_MAX} more`));
});

test('when the whole fleet is stalled the banner says so instead of blaming the session', () => {
  const am = new AccountManager([{ name: 'a', type: 'api_key', apiKey: 'sk-a' }], 0.98);
  am.accounts[0].quota.unified5h = 0.99;              // over the switch threshold
  starve(am, 'deadbeef1234', 5);
  const out = problems(am.getStatus({ sessionDetail: true }));
  assert.equal(out.length, 1);
  assert.match(out[0].text, /every account is over its quota threshold/);
  assert.doesNotMatch(out[0].text, /it is failing, not idle/);
});

test('without sessionDetail the banner still fires, unnamed', () => {
  const am = new AccountManager([{ name: 'a', type: 'api_key', apiKey: 'sk-a' }], 0.98);
  starve(am, 'deadbeef1234', STARVED_MIN);
  const hidden = am.getStatus();               // sessionDetail off — no items[]
  assert.equal('items' in hidden.sessions, false);
  const out = problems(hidden);
  assert.equal(out.length, 1);
  assert.equal(out[0].kind, 'starved-session');
  assert.match(out[0].text, /proxy.sessionDetail/);
  // And it is not doubled when both the row and the aggregate are available.
  assert.equal(problems(am.getStatus({ sessionDetail: true })).length, 1);
});

test('an account whose organization refused OAuth carries a badge until it serves again', () => {
  const denied = accountBadges({
    name: 'a', type: 'oauth', status: 'active',
    entitlementDenial: { detail: 'OAuth authentication is currently not allowed for this organization.', since: 1, lastAt: 1, count: 3 },
  }, null, null);
  assert.deepEqual(denied.find(b => /denied/.test(b.text)), { cls: 'throttled', text: 'OAuth denied \u00d73' });
  assert.equal(accountBadges({ name: 'a', type: 'oauth', status: 'active' }, null, null).some(b => /denied/.test(b.text)), false);
});

test('only the account states that need a person are reported', () => {
  // These clear themselves — rotation and back-off working.
  // `status = 'exhausted'` is never assigned anywhere in src/, so a fixture that
  // sets it proves nothing. These four are all reachable.
  for (const quiet of [
    am => am.markRateLimited(0, 60),
    am => am.markEntitlementDenied(0),
    am => { am.accounts[0].maxUsage = 0.5; am.accounts[0].quota.unified5h = 0.9; },
    am => { am.accounts[0].quota.unifiedStatus = 'rejected'; am.accounts[0].quota.unifiedStatusSeenAt = Date.now(); },
  ]) assert.deepEqual(problems(fleetStatus(quiet)), [], 'self-clearing state must stay silent');

  // These do not.
  const broken = problems(fleetStatus(am => { am.accounts[0].status = 'error'; }));
  assert.deepEqual(broken.map(p => p.kind), ['account']);
  assert.match(broken[0].text, /re-login/);
  const off = problems(fleetStatus(am => am.setDisabled(0, true)));
  assert.deepEqual(off.map(p => p.kind), ['account']);
  assert.match(off[0].text, /disabled/);
  // An account upstream refused is not cured by a re-login alone.
  const refused = problems(fleetStatus(am => am.markRefused(am.accounts[0], { code: 'account_on_hold', message: 'on hold', link: null })));
  assert.deepEqual(refused.map(p => p.kind), ['account']);
  assert.match(refused[0].text, /refused by upstream/);
  assert.doesNotMatch(refused[0].text, /re-login/);
});

test('overage spend is not a banner line', () => {
  // usedMinor is month-to-date, so once overage is switched on this would be lit
  // for most of the month. The account card and `teamclaude status` carry it,
  // with the amount, which the banner did not.
  assert.deepEqual(problems(fleetStatus(am => { am.accounts[0].quota.spend = { enabled: true, usedMinor: 250 }; })), []);
});

test('the serialized helpers run in the page\'s own scope, not just parse', () => {
  // Parsing and grepping both pass for a helper that closes over a module
  // constant the page never ships — it would ReferenceError at first render.
  // Evaluate ONLY the serialized bundle and call into it.
  const html = renderDashboardHtml();
  const script = inlineScripts(html).at(-1);
  const bundle = script.slice(script.indexOf('var STARVED_MIN'), script.indexOf('function el('));
  const isolated = new Function(`${bundle}; return problems;`)();
  const payload = { sessions: { items: [{ id: 'deadbeef1234', client: 'alice', active: true, starved: 9, requests: 9, pins: {}, tokens: {} }] } };
  assert.deepEqual(isolated(payload), problems(payload), 'the page runs what the tests exercise');
});

// The threshold badge specifically: accountBadges calls thresholdBadgeText by
// NAME, not by reference, so if the two ever land on different sides of the
// `bundle` slice (or thresholdBadgeText is dropped from SHARED_HELPERS while
// accountBadges keeps calling it) this is a page-breaking ReferenceError that
// grepping the source would not catch — only running the bundle does.
test('accountBadges calls thresholdBadgeText inside the same serialized bundle', () => {
  const html = renderDashboardHtml();
  const script = inlineScripts(html).at(-1);
  const bundle = script.slice(script.indexOf('var STARVED_MIN'), script.indexOf('function el('));
  const isolated = new Function(`${bundle}; return accountBadges;`)();
  const account = { name: 'a', type: 'oauth', switchThreshold: 1.0 };
  assert.deepEqual(isolated(account, null, null, null, 0.98, null), accountBadges(account, null, null, null, 0.98, null));
});

// The bare number above never reaches the bucket tables: only a TABLE-form
// override reads THRESHOLD_BUCKET_KEYS and THRESHOLD_BUCKET_LABELS, and those
// are module constants the page does not see unless SHARED_CONSTS writes them
// in. Imported, the helper finds them in module scope and passes; in the page
// it threw a ReferenceError from render() and blanked the accounts pane.
test('a table-form override renders its badge inside the serialized bundle', () => {
  const html = renderDashboardHtml();
  const script = inlineScripts(html).at(-1);
  const bundle = script.slice(script.indexOf('var STARVED_MIN'), script.indexOf('function el('));
  const isolated = new Function(`${bundle}; return accountBadges;`)();
  const account = { name: 'a', type: 'oauth', switchThreshold: { unified7d: 0.9, unified7dFable: 0.8 } };
  const badges = isolated(account, null, null, null, 0.98, null);
  assert.deepEqual(badges[badges.length - 1], { cls: 'meta threshold', text: 'switch 7d 90%, fable 80%' });
  // The inherited-bucket path reads the same two tables.
  const moved = isolated({ name: 'b', type: 'oauth', switchThreshold: 0.98 }, null, null, null, 0.98, { default: 0.98, unified7d: 0.85 });
  assert.deepEqual(moved[moved.length - 1], { cls: 'meta threshold', text: 'switch 7d 98%' });
});

// The "Switch at __ %" control. The stored setting is a 0–1 ratio quantised to
// tenths of a percent; the field shows the percentage, so the two have to agree
// or a re-save of what is on screen would change the setting.
test('thresholdPercentText shows the stored ratio as a percentage', () => {
  assert.equal(thresholdPercentText(0.98), '98');
  // No trailing zero: "98.0" in the box would read as a different number from
  // the 98 the status line and the CLI both print.
  assert.equal(thresholdPercentText(0.9), '90');
  assert.equal(thresholdPercentText(0.915), '91.5');
  assert.equal(thresholdPercentText(1), '100');
});

test('thresholdPercentText shows a per-bucket table as its default', () => {
  // The control sets one number for every bucket, so the default is the only
  // part of a table it can honestly show.
  assert.equal(thresholdPercentText({ default: 0.91, unified7d: 0.8 }), '91');
  // A config with no switchThreshold at all, and the array a hand edit can
  // produce: an empty field is better than a made-up number.
  assert.equal(thresholdPercentText(undefined), '');
  assert.equal(thresholdPercentText(null), '');
  assert.equal(thresholdPercentText([0.9]), '');
});

test('thresholdOutcome says when one number replaced a per-bucket table', () => {
  assert.deepEqual(
    thresholdOutcome({ ok: true, switchThreshold: 0.91, dropped: [] }),
    { kind: 'ok', text: 'switch threshold set to 91%' },
  );
  // A bare "saved" would hide the part the operator most needs to hear.
  const dropped = thresholdOutcome({ ok: true, switchThreshold: 0.9, dropped: ['unified7d', 'tokens'] });
  assert.equal(dropped.kind, 'warn');
  assert.match(dropped.text, /unified7d, tokens/);
  assert.deepEqual(
    thresholdOutcome({ ok: false, error: 'percent must be a number from 1 to 100' }),
    { kind: 'error', text: 'threshold change failed: percent must be a number from 1 to 100' },
  );
  assert.deepEqual(thresholdOutcome(null), { kind: 'error', text: 'threshold change failed' });
});

test('thresholdRequest posts the number to the control endpoint with the key', () => {
  const r = thresholdRequest(91.5, 'secret');
  assert.equal(r.url, '/teamclaude/threshold');
  assert.equal(r.init.method, 'POST');
  assert.equal(r.init.headers['x-api-key'], 'secret');
  assert.equal(r.init.body, '{"percent":91.5}');
  // A page that has no key yet still sends the header: loopback is exempt from
  // the key gate, and an absent header would be a different request shape.
  assert.equal(thresholdRequest(90, null).init.headers['x-api-key'], '');
});

test('the page carries the threshold control and wires it', () => {
  const html = renderDashboardHtml();
  assert.ok(html.includes('id="thrVal"'), 'the percentage field');
  assert.ok(html.includes('id="thrSet"'), 'the Set button');
  assert.ok(html.includes("getElementById('thrSet').addEventListener"), 'the click handler');
  // Enter in the field is the same action: a number typed and left alone would
  // otherwise look applied without being saved.
  assert.ok(html.includes("getElementById('thrVal').addEventListener"), 'the Enter handler');
});

test('the quota refresh picker offers off and 5 to 120 seconds, plus a value set elsewhere', () => {
  const values = cur => probeIntervalOptions(cur).map(o => o.value);
  assert.deepEqual(values(0), [0, 5, 10, 15, 20, 30, 45, 60, 90, 120]);
  assert.deepEqual(probeIntervalOptions(0)[0], { value: 0, label: 'off' });
  assert.deepEqual(probeIntervalOptions(0)[1], { value: 5, label: 'every 5s' });
  // An interval from the CLI or TUI that is not on the list is shown as it is,
  // in order, rather than snapped to a neighbour.
  assert.deepEqual(values(300), [0, 5, 10, 15, 20, 30, 45, 60, 90, 120, 300]);
  assert.deepEqual(values(7), [0, 5, 7, 10, 15, 20, 30, 45, 60, 90, 120]);
  assert.deepEqual(values(undefined), values(0));
});

test('probeIntervalRequest posts the seconds with the key, and the outcome says what was set', () => {
  const r = probeIntervalRequest(15, 'secret');
  assert.equal(r.url, '/teamclaude/probe-interval');
  assert.equal(r.init.method, 'POST');
  assert.equal(r.init.headers['x-api-key'], 'secret');
  assert.equal(r.init.body, '{"seconds":15}');
  assert.equal(probeIntervalRequest(0, null).init.headers['x-api-key'], '');

  assert.deepEqual(probeIntervalOutcome({ ok: true, quotaProbeSeconds: 15 }), { kind: 'ok', text: 'quota refreshes every 15s' });
  assert.deepEqual(probeIntervalOutcome({ ok: true, quotaProbeSeconds: 0 }), { kind: 'ok', text: 'quota refresh turned off' });
  assert.equal(probeIntervalOutcome({ ok: false, error: 'nope' }).kind, 'error');
  assert.match(probeIntervalOutcome({ ok: false, error: 'nope' }).text, /nope/);
});

test('the page carries the quota refresh picker and wires it', () => {
  const html = renderDashboardHtml();
  assert.ok(html.includes('id="probeEvery"'), 'the picker');
  assert.ok(html.includes("getElementById('probeEvery').addEventListener('change'"), 'the change handler');
});

test('the page ships the same helper implementations it is tested against', () => {
  // The serialization is the contract: if a helper stops being self-contained
  // (closes over module scope), the page would silently ReferenceError.
  const html = renderDashboardHtml();
  for (const fn of [scopedWeeklyRows, accountTokens, thresholdBadgeText, accountBadges, sessionRows, filterSessionRows, sortRows, uniqSorted, switchRequest, switchOutcome, accountControlRequest, accountControlOutcome, thresholdRequest, thresholdPercentText, thresholdOutcome, routeRows, problems, usageFor, callerCan, callerNotice, cardNoteKey, cardNoteFor, canRefreshQuota, refreshQuotaRequest, refreshQuotaOutcome,
    meterTone, quotaMeter, exhaustedMeter, fableLabel, accountMeters, accountQuotaExhausted, poolSummary, accountGroup, groupLabel, providerTabs, mergeLogEvents, filterLogEvents, logEventFailed, logStatusChip, logSearchMatch, logTime, logRow, logEventTone,
    providerTone, needsSignIn, fileSignInHint, isLoopbackHost, signInRequest, signInPlan, signInStatusOutcome, removeRequest, removeOutcome,
    clientKeyRequest, clientKeyOutcome, clientKeySetup, clientKeyCheckOutcome,
    peerLinkRequest, peerLinkOutcome, peerTestOutcome, linkSelfOptions, linkBackNotice, instanceLink, parseInstanceLink, linkAddMissing,
    instanceAddressRequest, instanceAddressOutcome, linkSelfWithAddress,
    accountSyncRequest, accountSyncUser, accountSyncLine, peerSyncCell, accountSyncApprovalHref, accountSyncSignInOutcome, accountSyncCancelOutcome, accountSyncOutcome,
    builtinProviders, providersRequest, providerCatalog, providerCatalogNotice, providerTiles, providerSearch, providerKindText,
    backendKeyRequest, backendKeyOutcome, acpRequest, acpFailText, acpPrepareView, agentRowView, commandDisplay]) {
    assert.ok(html.includes(fn.toString()), `${fn.name} not serialized into the page`);
  }
  // parseInstanceLink reads it from page scope.
  assert.ok(html.includes('var INSTANCE_LINK_SCHEMES = ["teamrouter:","teamclaude:"];'), 'the instance-link schemes');
  // cardNoteFor reads it from page scope; without it the first render throws.
  assert.ok(html.includes(`var CARD_NOTE_MAX_AGE_MS = ${CARD_NOTE_MAX_AGE_MS};`), 'the card-note age constant');
  // Both the head bootstrap and the main script must parse, not just the last.
  for (const script of inlineScripts(html)) {
    assert.doesNotThrow(() => new Function(script), 'inline script must parse');
  }
});

// Run the page's whole inline script against a stub DOM, a stub localStorage and
// a fetch the test answers by hand. Elements absorb any method call, so render()
// runs without a real DOM; only the style and text the startup path sets are read.
// `autoAnswer(url)` may answer a request at once instead of queueing it (a
// response, or null to queue), for a test about one card that should not
// have to answer another's reads. `manualTimers` hands the page's setTimeout
// to the test (`page.runTimers()`), for a poll it would otherwise wait out.
function bootPage({ storedKey = null, storedTheme = null, storedInstance = null, autoAnswer = null, manualTimers = false, hash = '#quota', now = null } = {}) {
  const els = new Map();
  // Listeners are recorded rather than absorbed, and every element built is
  // kept, so a test can drive a control the page created for itself — the
  // window buttons have no id to look up.
  const built = [];
  // Focus is recorded, with the options it was given, and moves
  // document.activeElement the way a browser does.
  const focused = [];
  const stubEl = (tagName = '') => {
    // Listeners are recorded rather than absorbed, so a test can fire a click
    // the way the page registered it instead of reaching for an onclick the
    // page never sets. Every listener for a type is kept, in registration
    // order, since a page may attach more than one to the same element.
    const listeners = new Map();
    const attrs = new Map();
    let content = '';
    const target = {
      style: {}, value: '', className: '', disabled: false, children: [], tagName,
      get textContent() { return content; },
      set textContent(value) { content = value; target.children.length = 0; },
      setAttribute: (key, value) => attrs.set(key, String(value)),
      getAttribute: key => attrs.get(key) ?? null,
      addEventListener: (type, fn) => { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
      listens: type => (listeners.get(type) || []).length > 0,
      // A browser throws on anything that is not a node (an array of them, say), and the
      // page then stops drawing: refuse it here too rather than absorb it.
      appendChild: child => {
        if (!built.includes(child)) throw new TypeError('appendChild: parameter 1 is not of type Node');
        target.children.push(child);
        return child;
      },
      focus: opts => { focused.push({ el: proxy, opts }); document.activeElement = proxy; },
    };
    const proxy = new Proxy(target, { get: (t, p) => (p in t ? t[p] : () => stubEl()) });
    // Fire with the proxy as `this`, the way the page sees the element, so a
    // handler that touches an unstubbed property gets the absorbing stub.
    target.fire = (type, event) => { for (const fn of listeners.get(type) || []) fn.call(proxy, event); };
    built.push(proxy);
    return proxy;
  };
  const byId = id => { if (!els.has(id)) els.set(id, stubEl()); return els.get(id); };
  const store = new Map([
    ...(storedKey ? [['teamclaude-dashboard-key', storedKey]] : []),
    ...(storedTheme ? [['teamclaude-dashboard-theme', storedTheme]] : []),
    ...(storedInstance ? [['teamclaude-dashboard-instance', storedInstance]] : []),
  ]);
  const localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
  };
  const requests = [];
  const fetch = (url, init) => {
    const auto = autoAnswer && autoAnswer(url, init);
    if (auto) return Promise.resolve({ ok: auto.status >= 200 && auto.status < 300, status: auto.status, json: async () => auto.body });
    return new Promise((resolve, reject) => requests.push({ url, init, resolve, reject }));
  };
  const timers = [];
  const timerFns = manualTimers
    ? [(fn, ms) => { timers.push({ fn, due: now ? now() + ms : 0 }); return timers.length; }, (id) => { if (id) timers[id - 1] = null; }]
    // A timer the page leaves pending (the Updates card's next read) must not
    // hold the test process open until it fires.
    : [(fn, ms) => { const t = setTimeout(fn, ms); t.unref(); return t; }, clearTimeout];
  // documentElement is real enough to record the theme attribute, so a test can
  // assert what the page actually sets rather than that it merely did not throw.
  const rootAttrs = new Map();
  const documentElement = {
    setAttribute: (k, v) => rootAttrs.set(k, String(v)),
    removeAttribute: k => rootAttrs.delete(k),
    getAttribute: k => (rootAttrs.has(k) ? rootAttrs.get(k) : null),
  };
  /** @type {any} */
  const document = { getElementById: byId, createElement: stubEl, createElementNS: () => stubEl(), documentElement, activeElement: null };
  const html = renderDashboardHtml();
  const script = inlineScripts(html).at(-1);
  let poll;
  const location = globalThis.location ?? { hash, hostname: '', origin: '', reload() {} };
  const pageDate = now ? class extends Date { static now() { return now(); } } : Date;
  new Function('document', 'localStorage', 'fetch', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'location', 'Date', script)(
    document, localStorage, fetch, fn => { poll = fn; return 1; }, () => {}, ...timerFns, location, pageDate);
  const answer = async (status, body = {}) => {
    requests.shift().resolve({ status, ok: status >= 200 && status < 300, json: async () => body });
    await new Promise(r => setImmediate(r));
  };
  // Answer the queued request to this URL, wherever it is in the queue.
  const answerTo = async (url, status, body = {}) => {
    const i = requests.findIndex(r => r.url === url);
    assert.ok(i >= 0, `no request to ${url} (queued: ${requests.map(r => r.url).join(', ')})`);
    requests.splice(i, 1)[0].resolve({ status, ok: status >= 200 && status < 300, json: async () => body });
    await new Promise(r => setImmediate(r));
  };
  const runTimers = () => {
    const at = now ? now() : 0;
    timers.slice().forEach((timer, i) => {
      if (!timer || timer.due > at) return;
      timers[i] = null;
      timer.fn();
    });
  };
  // Click the control carrying this label, whoever built it. A render replaces
  // a table by building new elements rather than mutating the old ones, so the
  // mark is what keeps `labelled` counting what is on the page now instead of
  // everything ever built.
  let mark = 0;
  const click = label => {
    const el = built.find(e => e.textContent === label && e.listens('click'));
    assert.ok(el, `no clickable element labelled ${label}`);
    mark = built.length;
    el.fire('click');
  };
  const labelled = label => built.slice(mark).filter(e => e.textContent === label).length;
  // The latest element built that matches, for a control with no label to
  // click by (an input the page made for itself).
  const findLast = pred => built.slice().reverse().find(pred);
  return { byId, store, requests, answer, answerTo, runTimers, rootAttrs, click, labelled, findLast, built, focused, document, poll: () => { mark = built.length; poll(); } };
}

const EMPTY_LOG_FOR_SIGN_IN = (url) => (url.includes('/logs?') ? { status: 200, body: { generation: 'g', lastId: 0, events: [] } } : null);

// The provider list the popup reads, built by the code the server answers
// with, so the page is tested against the real shape. No agent program is
// "installed" unless a test says so: the list must not depend on this machine.
const providerList = async (installed = []) => new ProviderSignIns({
  admit: async () => { throw new Error('not used by the list'); },
  find: async name => (installed.includes(name) ? '/usr/local/bin/' + name : null),
}).catalog();
const PROVIDER_LIST = await providerList();
// A fresh copy for each test, so one test changing a reply cannot reach the next.
const copyOf = (value) => JSON.parse(JSON.stringify(value));
const providersReply = (over = {}) => ({ ok: true, ...copyOf(PROVIDER_LIST), agents: [], customCommands: false, acpLocal: true, ...over });

// Open the popup from the Accounts page and answer its one read. `prefix` is
// the linked instance's relay path when the page is looking at one.
async function openPopup(page, { via = 'Sign in', status = 200, body = providersReply(), prefix = '/teamclaude' } = {}) {
  page.click(via);
  await page.answerTo(prefix + '/providers', status, body);
}
const pickTile = (page, name) => {
  const tile = page.findLast(e => e.className === 'ptile' && e.textContent === name);
  assert.ok(tile, `no tile for ${name}`);
  tile.fire('click');
};
// The whole path to a subscription sign-in: the popup, the provider's tile,
// then its Sign in button, which closes the popup and starts the flow.
async function signInVia(page, name, opts) {
  await openPopup(page, opts);
  pickTile(page, name);
  page.click('Sign in to ' + name);
}
const popupMsg = page => page.byId('addDlgMsg').textContent;
const popupButton = (page, label) => page.findLast(e => e.textContent === label && e.listens('click'));
const acpUrls = page => page.requests.map(r => r.url).filter(u => u.includes('/acp/'));

// The Insights page reads /teamclaude/insights only while it is open, like the
// log; a status poll does not ask again while the copy is fresh, a new range
// asks at once, and a linked instance too old to keep history says so.
const INSIGHTS = {
  range: '30d', unit: 'day', buckets: ['2026-01-01', '2026-01-02'], since: 1,
  totals: { requests: 2, input: 1, output: 1, cacheRead: 8, cacheWrite: 0 }, previous: null, requests: [1, 1],
  kinds: { cacheRead: [4, 4], cacheWrite: [0, 0], input: [1, 0], output: [0, 1] },
  providers: [{ provider: 'anthropic', tokens: 10, values: [5, 5] }],
  accounts: [{ provider: 'anthropic', account: 'a', tokens: 10, requests: 2, values: [5, 5] }],
  models: [{ provider: 'anthropic', model: 'claude-opus-5-5', tokens: 10, requests: 2 }],
};

test('the Insights page asks for history only while open, once per range, and says when an instance has none', async () => {
  const page = bootPage();
  await page.answer(200, { accounts: [{ name: 'a', provider: 'anthropic' }] });
  assert.deepEqual(page.requests, [], 'nothing fetched for a page that is not open');

  page.click('Insights');
  assert.deepEqual(page.requests.map(r => r.url), ['/teamclaude/insights?range=30d']);
  await page.answer(200, INSIGHTS);
  assert.equal(page.byId('insNote').style.display, 'none', 'drawn, with no note');

  page.poll();
  assert.deepEqual(page.requests.map(r => r.url), ['/teamclaude/status']);
  await page.answer(200, { accounts: [{ name: 'a', provider: 'anthropic' }] });
  assert.deepEqual(page.requests, [], 'a fresh copy is not fetched again on the status poll');

  page.click('7d');
  assert.deepEqual(page.requests.map(r => r.url), ['/teamclaude/insights?range=7d']);
  await page.answer(404, {});
  assert.match(page.byId('insNote').textContent, /older proxy that keeps no usage history/);
});

// A range read once is kept: pressing its chip again draws it before the
// answer to the new read comes back, instead of dimming the page until it does.
test('the Insights page draws a range it has already read at once, and reads it again behind', async () => {
  const page = bootPage();
  await page.answer(200, { accounts: [{ name: 'a', provider: 'anthropic' }] });
  page.click('Insights');
  await page.answer(200, INSIGHTS);
  page.click('7d');
  await page.answer(200, { ...INSIGHTS, range: '7d' });
  assert.equal(page.byId('insBody').style.opacity, '', 'a range read for the first time waits dimmed, then draws');

  page.click('30d');
  assert.equal(page.byId('insBody').style.opacity, '', 'the kept 30d is on screen, not dimmed');
  assert.deepEqual(page.requests.map(r => r.url), ['/teamclaude/insights?range=30d'], 'and read again');
  const first = page.built.length;
  await page.answer(200, JSON.parse(JSON.stringify(INSIGHTS)));
  assert.equal(page.built.length, first, 'an identical answer redraws nothing');
});

test('the Insights page shows an outline, not words, until the first reply, and says what is still being read', async () => {
  const page = bootPage({ manualTimers: true });
  await page.answer(200, { accounts: [{ name: 'a', provider: 'anthropic' }], peers: [{ name: 'laptop', url: 'http://h:1', state: 'online' }] });
  page.click('Insights');
  assert.equal(page.byId('insNote').style.display, 'none', 'no "Loading…" line');
  assert.deepEqual(page.requests.map(r => r.url), ['/teamclaude/insights?range=30d&scope=all']);
  const fleet = { ...INSIGHTS, scope: 'all', splitDetail: true, instances: [
    { name: 'desk', self: true, state: 'ok' }, { name: 'laptop', self: false, state: 'pending' }] };
  await page.answer(200, fleet);
  assert.match(page.byId('insStamp').textContent, /Reading laptop/);
  assert.deepEqual(page.requests, [], 'the next read waits for the timer');

  page.runTimers();
  assert.deepEqual(page.requests.map(r => r.url), ['/teamclaude/insights?range=30d&scope=all'], 'asked again soon, not a minute on');
  await page.answer(200, { ...fleet, instances: [{ name: 'desk', self: true, state: 'ok' }, { name: 'laptop', self: false, state: 'ok' }] });
  assert.doesNotMatch(page.byId('insStamp').textContent, /Reading/);
  page.runTimers();
  assert.deepEqual(page.requests, [], 'nothing left to wait for');
});

test('a machine still being read when the page is left is asked for again on coming back', async () => {
  const page = bootPage({ manualTimers: true });
  await page.answer(200, { accounts: [{ name: 'a', provider: 'anthropic' }], peers: [{ name: 'laptop', url: 'http://h:1', state: 'online' }] });
  page.click('Insights');
  const reading = { ...INSIGHTS, scope: 'all', splitDetail: true, instances: [
    { name: 'desk', self: true, state: 'ok' }, { name: 'laptop', self: false, state: 'pending' }] };
  await page.answer(200, reading);
  page.click('Limits');
  page.runTimers();
  assert.deepEqual(page.requests, [], 'the retry does nothing while another page is open');
  page.click('Insights');
  assert.deepEqual(page.requests.map(r => r.url), ['/teamclaude/insights?range=30d&scope=all'], 'back on the page, it asks at once, not a minute on');
});

test('the Insights page dates what is drawn by when that was read, even from a kept range', async () => {
  const page = bootPage();
  const realNow = Date.now;
  try {
    let skew = 0;
    Date.now = () => realNow() + skew;
    await page.answer(200, { accounts: [{ name: 'a', provider: 'anthropic' }] });
    page.click('Insights');
    await page.answer(200, INSIGHTS);
    skew += 5 * 60_000;
    page.click('7d');
    await page.answer(200, { ...INSIGHTS, range: '7d' });
    assert.match(page.byId('insStamp').textContent, /^Up to date$/, 'the 7d just read');
    page.click('30d');
    assert.match(page.byId('insStamp').textContent, /^Updated 5 min ago$/, 'the kept 30d is five minutes old, not as fresh as the 7d');
    await page.answer(500, {});
    assert.match(page.byId('insStamp').textContent, /^Updated 5 min ago$/, 'a refresh that failed does not make it new');
  } finally {
    Date.now = realNow;
  }
});

// The headlines pick what every chart draws, and the pick is remembered; the
// hero's view and the "Where it went" tabs redraw without asking again. A
// reply from a proxy too old to estimate the cost draws the tokens.
test('the Insights headlines pick the metric and remember it; the views redraw without a fetch', async () => {
  const page = bootPage();
  await page.answer(200, { accounts: [{ name: 'a', provider: 'anthropic' }] });
  page.click('Insights');
  const priced = {
    ...INSIGHTS,
    cost: { total: 2, values: [1, 1], previous: null, unpricedTokens: 0 },
    providers: [{ provider: 'anthropic', tokens: 10, cost: 2, requests: 2, values: [5, 5], requestValues: [1, 1], costValues: [1, 1] }],
    accounts: [{ provider: 'anthropic', account: 'a', tokens: 10, cost: 2, requests: 2, values: [5, 5], requestValues: [1, 1], costValues: [1, 1] }],
    models: [{ provider: 'anthropic', model: 'claude-opus-5-5', tokens: 10, requests: 2, cost: 2 }],
  };
  await page.answer(200, priced);
  assert.equal(page.byId('insNote').style.display, 'none');
  // Two days are too few for a calendar or months: one line says what they need.
  assert.ok(page.built.some(e => /need four weeks/.test(String(e.textContent))), 'the short-range line');
  const heads = () => page.built.filter(e => typeof e.className === 'string' && /^inshead( sel)?$/.test(e.className));
  assert.equal(heads().slice(-2)[0].className, 'inshead sel', 'the cost is drawn first');
  heads().slice(-1)[0].fire('click');
  assert.equal(page.store.get('teamclaude-insights-metric'), 'tokens');
  assert.equal(heads().slice(-1)[0].className, 'inshead sel', 'the tokens headline is now the one drawn');
  page.click('Running total');
  // The fake DOM keeps no tree, so the "Where it went" segment is told from the
  // sidebar's Accounts button by being built later.
  page.findLast(e => e.textContent === 'Accounts' && e.listens('click')).fire('click');
  page.click('Providers');
  assert.deepEqual(page.requests, [], 'a view or a tab is drawn from the copy in hand');

  // A reply with no cost estimate draws the tokens, whatever was picked.
  const old = bootPage();
  await old.answer(200, { accounts: [] });
  old.click('Insights');
  await old.answer(200, INSIGHTS);
  assert.equal(old.byId('insNote').style.display, 'none');
  const oldHeads = old.built.filter(e => typeof e.className === 'string' && /^inshead( sel)?$/.test(e.className));
  assert.deepEqual(oldHeads.map(e => e.className), ['inshead', 'inshead sel'], 'no cost to draw: the tokens are');
});

// The hero's Table says what the chart shows: the view picked (a running
// total adds up), "not recorded" before recording began, and "not priced"
// for cost with no price, whether split by provider or drawn as one total.
test('the Insights hero table follows the view, and says not recorded and not priced rather than $0', async () => {
  const page = bootPage();
  await page.answer(200, { accounts: [{ name: 'g', provider: 'grok' }] });
  page.click('Insights');
  // Claude priced, Grok not, and the first day from before recording began.
  const partly = {
    ...INSIGHTS, since: 1, sinceDay: '2026-01-02',
    totals: { requests: 2, input: 15, output: 0, cacheRead: 0, cacheWrite: 0 },
    kinds: { cacheRead: [0, 0], cacheWrite: [0, 0], input: [0, 15], output: [0, 0] },
    cost: { total: 2, values: [0, 2], previous: null, unpricedTokens: 5 },
    providers: [
      { provider: 'anthropic', tokens: 10, cost: 2, requests: 1, values: [0, 10], requestValues: [0, 1], costValues: [0, 2] },
      { provider: 'grok', tokens: 5, cost: 0, requests: 1, values: [0, 5], requestValues: [0, 1], costValues: [0, 0] },
    ],
    accounts: [{ provider: 'grok', account: 'g', tokens: 5, cost: 0, requests: 1, values: [0, 5], requestValues: [0, 1], costValues: [0, 0] }],
    models: [{ provider: 'anthropic', model: 'claude-opus-5-5', tokens: 10, requests: 1, cost: 2 }, { provider: 'grok', model: 'grok-4', tokens: 5, requests: 1, cost: null }],
  };
  await page.answer(200, partly);
  const zeroCells = (/** @type {number} */ since) => page.built.slice(since).filter(e => e.className === 'num' && e.textContent === '$0').length;
  const at = page.built.length;
  page.click('Table');
  assert.ok(page.labelled('not recorded') >= 1, 'the day before recording began');
  assert.ok(page.labelled('not priced') >= 1, 'Grok by provider');
  assert.equal(zeroCells(at), 0, 'no $0 for a cost with no price');
  const chartAt = page.built.length;
  page.click('Chart');
  // Hide the one priced series (its legend row, the first the chart built):
  // what is left has no cost, so the plot says so, and no trend line is
  // labelled with a $0 figure.
  const claudeRow = page.built.slice(chartAt).find(e => /\btog\b/.test(String(e.className || '')) && e.listens('click'));
  assert.ok(claudeRow, 'the Claude legend row');
  const notPriced = (/** @type {any[]} */ els) => els.filter(e => e.textContent === 'not priced').length;
  const shownBefore = notPriced(page.built.slice(chartAt));
  const before = page.built.length;
  claudeRow.fire('click');
  // The same page redrawn, plus one: the note in the plot.
  assert.equal(notPriced(page.built.slice(before)), shownBefore + 1, 'a note where the bars would be');
  assert.equal(page.built.slice(before).filter(e => /\$0(?![.\d])/.test(String(e.textContent || ''))).length, 0, 'no $0 anywhere in the redraw');

  const priced = bootPage();
  await priced.answer(200, { accounts: [{ name: 'a', provider: 'anthropic' }] });
  priced.click('Insights');
  await priced.answer(200, {
    ...INSIGHTS,
    cost: { total: 3, values: [1, 2], previous: null, unpricedTokens: 0 },
    providers: [{ provider: 'anthropic', tokens: 10, cost: 3, requests: 2, values: [5, 5], requestValues: [1, 1], costValues: [1, 2] }],
    models: [{ provider: 'anthropic', model: 'claude-opus-5-5', tokens: 10, requests: 2, cost: 3 }],
  });
  priced.click('Table');
  assert.ok(priced.labelled('$2.00') >= 1, 'per day: the second day alone');
  priced.click('Running total');
  assert.ok(priced.labelled('$3.00') >= 1, 'running total: both days');
  assert.equal(priced.labelled('$2.00'), 0, 'no day-by-day figure under a running total');
  assert.ok(priced.labelled('Est. API cost (running total)') >= 1, 'the column says which');
});

// In a cost running total an unpriced series has no height: it must not draw
// a line or a dot along the top of the priced stack, where it would repaint
// that edge in its own colour.
test('the Insights running total draws no line or dot for a series with no price', async () => {
  const page = bootPage();
  await page.answer(200, { accounts: [{ name: 'g', provider: 'grok' }] });
  page.click('Insights');
  await page.answer(200, {
    ...INSIGHTS,
    totals: { requests: 2, input: 15, output: 0, cacheRead: 0, cacheWrite: 0 },
    kinds: { cacheRead: [0, 0], cacheWrite: [0, 0], input: [5, 10], output: [0, 0] },
    cost: { total: 2, values: [1, 1], previous: null, unpricedTokens: 5 },
    providers: [
      { provider: 'anthropic', tokens: 10, cost: 2, requests: 1, values: [5, 5], requestValues: [0, 1], costValues: [1, 1] },
      { provider: 'grok', tokens: 5, cost: 0, requests: 1, values: [0, 5], requestValues: [0, 1], costValues: [0, 0] },
    ],
    accounts: [{ provider: 'grok', account: 'g', tokens: 5, cost: 0, requests: 1, values: [0, 5], requestValues: [0, 1], costValues: [0, 0] }],
    models: [{ provider: 'anthropic', model: 'claude-opus-5-5', tokens: 10, requests: 1, cost: 2 }, { provider: 'grok', model: 'grok-4', tokens: 5, requests: 1, cost: null }],
  });
  const at = page.built.length;
  page.click('Running total');
  const drawn = page.built.slice(at);
  assert.equal(drawn.filter(e => e.style.stroke === 'var(--ip-grok)' || e.style.fill === 'var(--ip-grok)').length, 0, 'no Grok line or dot');
  assert.ok(drawn.some(e => e.style.stroke === 'var(--ip-claude)'), 'the priced series keeps its line');
  assert.ok(drawn.some(e => e.style.fill === 'var(--ip-claude)'), 'the end dot is the top priced series');
});

// A range where nothing had a list price has no cost estimate at all: the
// page draws the tokens, the cost headline says "not priced" and is no tab,
// and no table (the chart's, the calendar's, the months', the list's)
// prints a $0 for it.
test('the Insights page with nothing priced draws the tokens and never prints $0 for the cost', async () => {
  const page = bootPage();
  await page.answer(200, { accounts: [{ name: 'g', provider: 'grok' }] });
  page.click('Insights');
  const n = 30;
  const days = Array.from({ length: n }, (_, i) => '2026-10-' + String(i + 1).padStart(2, '0'));
  const zeros = days.map(() => 0);
  const per = days.map(() => 100);
  await page.answer(200, {
    range: '30d', unit: 'day', buckets: days, since: 1, sinceDay: '2026-01-01',
    totals: { requests: n, input: 100 * n, output: 0, cacheRead: 0, cacheWrite: 0 }, previous: null, requests: days.map(() => 1),
    kinds: { cacheRead: zeros, cacheWrite: zeros, input: per, output: zeros },
    cost: { total: 0, values: zeros, previous: null, unpricedTokens: 100 * n },
    providers: [{ provider: 'grok', tokens: 100 * n, cost: 0, requests: n, values: per, requestValues: days.map(() => 1), costValues: zeros }],
    accounts: [{ provider: 'grok', account: 'g', tokens: 100 * n, cost: 0, requests: n, values: per, requestValues: days.map(() => 1), costValues: zeros }],
    models: [{ provider: 'grok', model: 'grok-4', tokens: 100 * n, requests: n, cost: null }],
  });
  const heads = page.built.filter(e => typeof e.className === 'string' && /^inshead( sel)?$/.test(e.className));
  assert.deepEqual(heads.slice(-2).map(e => e.className), ['inshead', 'inshead sel'], 'the tokens are drawn');
  assert.ok(page.built.some(e => e.textContent === 'not priced'), 'the cost headline');
  assert.ok(page.built.some(e => e.textContent === '3.0k tokens, none at a known list price'));
  const dollars = () => page.built.filter(e => typeof e.textContent === 'string' && /^(≈ )?\$0(\.00)?$/.test(e.textContent)).length;
  assert.equal(dollars(), 0, 'no $0 anywhere on the page');
  // Each card's table in turn: the chart's, the calendar's, the months', the list's.
  for (let k = 0; k < 4; k++) {
    const tables = page.built.filter(e => e.textContent === 'Table' && e.listens('click'));
    tables[tables.length - (4 - k)].fire('click');
  }
  assert.ok(page.built.filter(e => e.textContent === 'Chart').length >= 4, 'all four tables open');
  assert.equal(dollars(), 0, 'no $0 in any table');
});

// The minute's refresh usually brings back what is on screen: it is not
// drawn again, which would drop a tooltip being read. A changed reply is.
test('the Insights page does not redraw for a refresh identical to what it shows', async () => {
  const page = bootPage();
  await page.answer(200, { accounts: [{ name: 'a', provider: 'anthropic' }] });
  page.click('Insights');
  await page.answer(200, INSIGHTS);
  const realNow = Date.now;
  try {
    let skew = 0;
    Date.now = () => realNow() + skew;
    const refresh = async (/** @type {any} */ reply) => {
      skew += 61_000;
      page.poll();
      await page.answer(200, { accounts: [{ name: 'a', provider: 'anthropic' }] });
      assert.deepEqual(page.requests.map(r => r.url), ['/teamclaude/insights?range=30d'], 'a minute on, it asks again');
      const before = page.built.length;
      await page.answer(200, reply);
      return page.built.length - before;
    };
    assert.equal(await refresh(JSON.parse(JSON.stringify(INSIGHTS))), 0, 'the same reply builds nothing');
    assert.ok(await refresh({ ...INSIGHTS, requests: [1, 2] }) > 0, 'a changed reply is drawn');
  } finally {
    Date.now = realNow;
  }
});

// Every redraw rebuilds the controls and focuses the one that had focus again.
// It must not scroll to it: a resize or a refresh would otherwise pull a
// reader further down the page back up to the last control they pressed.
test('the Insights redraw keeps focus on the control without scrolling to it', async () => {
  const page = bootPage();
  await page.answer(200, { accounts: [{ name: 'a', provider: 'anthropic' }] });
  page.click('Insights');
  await page.answer(200, INSIGHTS);
  page.click('Running total');
  const pressed = page.focused.at(-1);
  assert.equal(pressed.el.textContent, 'Running total', 'the pressed view is focused again');
  assert.deepEqual(pressed.opts, { preventScroll: true });
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 61_000;
    page.poll();
    await page.answer(200, { accounts: [{ name: 'a', provider: 'anthropic' }] });
    const before = page.built.length;
    await page.answer(200, { ...INSIGHTS, requests: [1, 2] });
    assert.ok(page.built.length > before, 'the changed reply is drawn');
  } finally {
    Date.now = realNow;
  }
  const kept = page.focused.at(-1);
  assert.notEqual(kept.el, pressed.el, 'the rebuilt control, not the one taken off the page');
  assert.equal(kept.el.textContent, 'Running total');
  assert.deepEqual(kept.opts, { preventScroll: true });
  assert.ok(page.focused.every(f => f.opts && f.opts.preventScroll), 'no Insights redraw focuses with scrolling');

  // The body is emptied before it is filled again, so its old height is held
  // while the new content goes in: otherwise the page is briefly short and
  // the browser pulls the scroll position up.
  const body = page.byId('insBody');
  const heights = [];
  body.offsetHeight = 900;
  body.style = { opacity: '', get minHeight() { return heights.at(-1) ?? ''; }, set minHeight(v) { heights.push(v); } };
  page.findLast(e => e.textContent === 'Per day' && e.listens('click')).fire('click');
  assert.deepEqual(heights, ['900px', ''], 'held while drawing, released after');
});

// A failed read is throttled like a successful one: a proxy answering 404 or
// 500 must not be asked again on every five-second status poll.
for (const status of [404, 500]) {
  test(`a ${status} from the history is not asked for again on the next status poll`, async () => {
    const page = bootPage();
    await page.answer(200, { accounts: [] });
    page.click('Insights');
    assert.deepEqual(page.requests.map(r => r.url), ['/teamclaude/insights?range=30d']);
    await page.answer(status, {});
    for (let i = 0; i < 3; i++) {
      page.poll();
      assert.deepEqual(page.requests.map(r => r.url), ['/teamclaude/status']);
      await page.answer(200, { accounts: [] });
      assert.deepEqual(page.requests, [], `poll ${i + 1} asks for status only`);
    }
    // Choosing a range is the person asking: that goes out at once.
    page.click('7d');
    assert.deepEqual(page.requests.map(r => r.url), ['/teamclaude/insights?range=7d']);
  });
}

test('the quota refresh picker keeps keyboard focus and coalesces steps made while saving', async () => {
  const page = bootPage();
  await page.answer(200, { accounts: [], probe: { intervalSeconds: 30 } });
  const sel = page.byId('probeEvery');
  assert.equal(sel.value, '30', 'the picker shows the running interval');
  let blurred = false;
  sel.blur = () => { blurred = true; };

  // Arrowing down three steps: one save goes out, the later steps wait for it.
  sel.value = '45'; sel.fire('change');
  assert.equal(sel.disabled, false, 'a disabled select loses keyboard focus');
  sel.value = '60'; sel.fire('change');
  sel.value = '90'; sel.fire('change');
  assert.deepEqual(page.requests.map(r => r.url), ['/teamclaude/probe-interval']);
  assert.equal(page.requests[0].init.body, '{"seconds":45}');

  await page.answer(200, { ok: true, quotaProbeSeconds: 45 });
  // The waiting steps become one save of the latest choice, not two more.
  assert.deepEqual(page.requests.map(r => r.url), ['/teamclaude/probe-interval']);
  assert.equal(page.requests[0].init.body, '{"seconds":90}');
  await page.answer(200, { ok: true, quotaProbeSeconds: 90 });
  assert.equal(page.requests[0].url, '/teamclaude/status', 'the page re-polls once the saves settle');
  assert.equal(blurred, false, 'a blur would end keyboard selection');
  await page.answer(200, { accounts: [], probe: { intervalSeconds: 90 } });

  // A refused choice is put back to what the proxy is really doing.
  sel.value = '5'; sel.fire('change');
  await page.answer(400, { ok: false, error: 'nope' });
  assert.equal(sel.value, '90');
});

test('a status poll between quota refresh saves does not replace the queued choice', async () => {
  const page = bootPage();
  await page.answer(200, { accounts: [], probe: { intervalSeconds: 30 } });
  const sel = page.byId('probeEvery');
  sel.value = '45'; sel.fire('change');
  sel.value = '90'; sel.fire('change');
  // Focus leaves and the 5s poll lands while the first save is still out: it
  // carries the old interval and must not rewrite the select or the queue.
  page.poll();
  assert.deepEqual(page.requests.map(r => r.url), ['/teamclaude/probe-interval', '/teamclaude/status']);
  const save = page.requests.shift();
  await page.answer(200, { accounts: [], probe: { intervalSeconds: 30 } });
  assert.equal(sel.value, '90', 'a save in flight keeps the select out of the poll');
  page.requests.unshift(save);
  // The test's select stub reads back whatever is assigned, so pin the case
  // the reviewer reproduced: the DOM says 30 and the queued choice is still sent.
  sel.value = '30';
  await page.answer(200, { ok: true, quotaProbeSeconds: 45 });
  assert.equal(page.requests[0].init.body, '{"seconds":90}');
});

test('the fold row shows a provider\'s exhausted accounts, survives polls and tabs, and can hide them again', async () => {
  const page = bootPage();
  const ready = (name) => ({ name, quota: { unified5h: 0, unified7d: 0.2 } });
  const spent = (name) => ({ name, quota: { unified5h: 0, unified7d: 1 } });
  const fleet = { accounts: [
    ready('quota-ready-demo'), ready('quota-ready-two'), spent('quota-spent-demo'), spent('quota-spent-two'),
    { name: 'quota-unknown-demo', provider: 'codex', quota: {} },
  ] };
  await page.answer(200, fleet);
  assert.equal(page.labelled('quota-ready-demo'), 2, 'a row on the Quota page and a card on the Accounts page');
  assert.equal(page.labelled('quota-spent-demo'), 1, 'a section of four folds its spent accounts away: only the card is left');
  assert.equal(page.labelled('quota-unknown-demo'), 2, 'a section of one shows everything');
  assert.equal(page.labelled('2 exhausted'), 1, 'the fold row counts what it holds back');
  assert.equal(page.labelled('Show 2 exhausted'), 1);
  assert.equal(page.labelled('0.8'), 0, 'the pools count the spent accounts: five-hour is full on all four, the weekly pool is 0.8 + 0.8');
  assert.equal(page.labelled('1.6'), 1);
  page.click('Show 2 exhausted');
  assert.equal(page.labelled('quota-spent-demo'), 2);
  assert.equal(page.labelled('Weekly limit empty'), 4, 'on both spent rows and on both account cards');
  assert.equal(page.labelled('Hide exhausted'), 1);
  page.poll();
  await page.answer(200, fleet);
  assert.equal(page.labelled('quota-spent-demo'), 2, 'a poll keeps the choice');
  page.click('Claude');
  assert.equal(page.labelled('quota-spent-demo'), 2, 'provider tabs keep it');
  assert.equal(page.labelled('quota-unknown-demo'), 1, 'a provider tab still filters Quota: the Codex card is all that is left');
  page.click('Hide exhausted');
  assert.equal(page.labelled('quota-spent-demo'), 1);
  fleet.accounts[0].quota.unified7d = 1;
  page.poll();
  await page.answer(200, fleet);
  assert.equal(page.labelled('quota-ready-demo'), 1, 'a new exhaustion folds away on its own');
  assert.equal(page.labelled('3 exhausted'), 1);
  assert.equal(page.labelled('Show 3 exhausted'), 1);
  fleet.accounts[2].quota.unified7d = 0;
  page.poll();
  await page.answer(200, fleet);
  assert.equal(page.labelled('quota-spent-demo'), 2, 'recovered quota returns on its own');
  assert.equal(page.labelled('2 exhausted'), 1);
  const fresh = bootPage();
  await fresh.answer(200, fleet);
  assert.equal(fresh.labelled('quota-ready-two'), 2);
  assert.equal(fresh.labelled('quota-ready-demo'), 1, 'a new page folds a big section');
  assert.equal(fresh.labelled('Show 2 exhausted'), 1);
});

test('a small section shows its exhausted accounts, and one can still fold them', async () => {
  const page = bootPage();
  await page.answer(200, { accounts: [
    { name: 'small-ready', quota: { unified5h: 0, unified7d: 0.2 } },
    { name: 'small-spent', quota: { unified5h: 0, unified7d: 1 } },
  ] });
  assert.equal(page.labelled('small-spent'), 2, 'three accounts or fewer are not folded');
  assert.equal(page.labelled('Hide exhausted'), 1);
  page.click('Hide exhausted');
  assert.equal(page.labelled('small-spent'), 1);
  assert.equal(page.labelled('Show 1 exhausted'), 1);
});

test('Claude and Codex each get a pool per column, five-hour first, without changing the weekly figures', async () => {
  const page = bootPage();
  await page.answer(200, {
    accounts: [
      { name: 'claude', provider: 'anthropic', quota: { unified5h: 0.2, unified7d: 0.4, unified7dFable: 0.6 } },
      { name: 'codex', provider: 'codex', quota: { unified5h: 0.7, unified7d: 0.1 } },
      { name: 'backend', backend: 'example.test', quota: { tokensLimit: 100, tokensRemaining: 50 } },
    ],
  });
  const labels = (/** @type {number} */ from) => page.built.slice(from).filter(e => e.className === 'q-pl').map(e => e.textContent);
  const figures = (/** @type {number} */ from) => page.built.slice(from).filter(e => e.className === 'q-pfn').map(e => e.textContent);
  // The row cells only: the Accounts cards print "N% left" too.
  const cells = (/** @type {string} */ label, /** @type {number} */ since = 0) => page.built.slice(since).filter(e => e.className === 'q-mp mono' && e.textContent === label).length;
  assert.equal(page.built.filter(e => e.className === 'q-sec').length, 3);
  assert.deepEqual(labels(0), ['5-hour limit', '7-day limit', '7-day Fable', '5-hour limit', '7-day limit', 'Tokens']);
  assert.deepEqual(figures(0), ['0.8', '0.6', '0.4', '0.3', '0.9', '0.5']);
  assert.equal(cells('80% left'), 1, 'Claude session quota says it is what is left, not what is spent');
  assert.equal(cells('30% left'), 1, 'Codex session quota');
  assert.equal(cells('40% left'), 1, 'Claude\'s Fable window');
  assert.equal(cells('90% left'), 1, 'Codex weekly');
  const from = page.built.length;
  page.click('Codex');
  assert.deepEqual(labels(from), ['5-hour limit', '7-day limit']);
  assert.deepEqual(figures(from), ['0.3', '0.9']);
  assert.equal(cells('80% left', from), 0, 'Claude rows are filtered out');
});

test('a column no account reports a reading for is not drawn as full or empty', async () => {
  const page = bootPage();
  await page.answer(200, {
    accounts: [
      { name: 'claude', provider: 'anthropic', quota: { unified7d: 0.3 } },
      { name: 'codex', provider: 'codex', quota: {} },
    ],
  });
  const text = (/** @type {string} */ cls) => page.built.filter(e => e.className === cls).map(e => e.textContent);
  assert.deepEqual(text('q-pl'), ['5-hour limit', '7-day limit'], 'Claude states a session window that has not reported; Codex has no column at all');
  assert.deepEqual(text('q-pfn'), ['?', '0.7']);
  // A pool nobody reports measures nothing, so it says only how many have no reading.
  assert.deepEqual(text('q-pn'), ['1 without a reading', 'none spent', 'no quota reading yet']);
  assert.deepEqual(text('q-mp mono'), ['?', '70% left'], 'the row\'s five-hour cell says it has no reading');
  assert.equal(page.built.filter(e => e.className === 'q-mp mono' && e.textContent === '100% left').length, 0);
  assert.deepEqual(text('q-text'), ['quota unknown (no traffic observed yet)'], 'the Codex row says why it has no bars');
  // A plan that states no session window gets no five-hour column to be unknown in.
  const stated = bootPage();
  await stated.answer(200, { accounts: [{ name: 'claude', provider: 'anthropic', quota: { unified7d: 0.3, sessionWindowStated: false } }] });
  assert.deepEqual(stated.built.filter(e => e.className === 'q-pl').map(e => e.textContent), ['7-day limit']);
});

test('the page polls status before asking for a key, so a key-exempt browser is never prompted', async () => {
  const page = bootPage();
  assert.equal(page.requests.length, 1, 'polls on load with no stored key');
  assert.equal(page.requests[0].url, '/teamclaude/status');
  assert.equal(page.requests[0].init.headers['x-api-key'], '');
  assert.notEqual(page.byId('keybox').style.display, 'block', 'no prompt before the server answers');

  await page.answer(200, { accounts: [] });
  assert.notEqual(page.byId('keybox').style.display, 'block');
  assert.equal(page.byId('app').style.display, '');
});

for (const status of [401, 403]) {
  test(`a ${status} on the status poll brings the key prompt up and drops the stored key`, async () => {
    const page = bootPage({ storedKey: 'tc-stale' });
    assert.equal(page.requests[0].init.headers['x-api-key'], 'tc-stale');
    await page.answer(status);
    assert.equal(page.byId('keybox').style.display, 'block');
    assert.equal(page.byId('app').style.display, 'none');
    assert.equal(page.store.size, 0);
  });
}

test('a row\'s refresh button probes that one account, then polls for the new bars', async () => {
  const page = bootPage();
  await page.answer(200, {
    accounts: [
      { name: 'refresh-reading', provider: 'anthropic', quota: { unified7d: 0.1 } },
      { name: 'refresh-none', provider: 'anthropic', quota: {} },
      { name: 'refresh-foreign', quota: {} },
    ],
    probe: { accounts: [{ name: 'refresh-reading', status: 'never' }, { name: 'refresh-none', status: 'never' }, { name: 'refresh-foreign', status: 'not-applicable' }] },
  });
  assert.equal(page.labelled('Refresh quota'), 1, 'on the row only where the row has no reading to show, and only where the probe can read the account');
  page.click('Refresh quota');
  const req = page.requests.shift();
  assert.equal(req.url, '/teamclaude/probe');
  assert.deepEqual(JSON.parse(req.init.body), { account: 'refresh-none', provider: 'anthropic' });
  req.resolve({ status: 200, ok: true, json: async () => ({ ok: true, account: 'refresh-none', status: 'ok' }) });
  await new Promise(r => setImmediate(r));
  assert.equal(page.requests[0].url, '/teamclaude/status', 'the poll after it shows the new bars');
  await page.answer(200, {
    accounts: [{ name: 'refresh-reading', provider: 'anthropic', quota: { unified7d: 0.1 } }],
    probe: { accounts: [{ name: 'refresh-reading', status: 'never' }] },
  });

  // An account with a reading keeps it in its drawer.
  const from = page.built.length;
  page.click('refresh-reading');
  const drawer = page.built.slice(from).filter(e => e.textContent === 'Refresh quota' && e.listens('click'));
  assert.equal(drawer.length, 1);
  drawer[0].fire('click');
  const probe = page.requests.shift();
  assert.equal(probe.url, '/teamclaude/probe');
  assert.deepEqual(JSON.parse(probe.init.body), { account: 'refresh-reading', provider: 'anthropic' });
});

test('a rate-limited row says when it retries in yellow, keeps its bars and greys out its button', async () => {
  const page = bootPage();
  const retryAt = Date.now() + 30 * 60_000;
  const clock = new Date(retryAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  await page.answer(200, {
    accounts: [
      { name: 'rl-reading', provider: 'anthropic', quota: { unified7d: 0.25, unified7dSeenAt: Date.now() - 60_000 } },
      { name: 'rl-none', provider: 'anthropic', quota: {} },
    ],
    probe: { accounts: [
      { name: 'rl-reading', status: 'error', error: 'HTTP 429: Rate limited. Please try again later.', retryAt },
      { name: 'rl-none', status: 'error', error: 'HTTP 429: Rate limited. Please try again later.', retryAt },
    ] },
  });
  const notes = page.built.filter(e => e.className === 'cardnote warn' && e.textContent.startsWith('Rate limited · retrying at ' + clock));
  assert.ok(notes.length >= 2, 'both rows say it in yellow');
  assert.equal(page.built.filter(e => /^cardnote error/.test(e.className)).length, 0, 'and nothing in red');
  assert.ok(page.built.some(e => e.textContent === '75% left'), 'the last good bar is still drawn');
  const btn = page.built.filter(e => e.textContent === 'Refresh at ' + clock);
  assert.equal(btn.length, 1, 'the row with no reading carries the button');
  assert.equal(btn[0].disabled, true);
  assert.equal(page.labelled('Refresh quota'), 0);
});

test('an Accounts card says a window reset unread under its bar, where the note can wrap', async () => {
  const page = bootPage({ hash: '#accounts' });
  await page.answer(200, {
    accounts: [{ name: 'rl-card', provider: 'anthropic', quota: { unified5h: null, sessionWindowStated: true, unified7d: 0.4 } }],
    probe: { accounts: [{ name: 'rl-card', status: 'ok' }] },
  });
  assert.ok(page.built.some(e => e.className === 'rs' && e.textContent === 'Reset · not read since'), 'under the bar');
});

test('a 409 rate-limit answer to the button reads as a delay, not a failure', async () => {
  const page = bootPage();
  await page.answer(200, {
    accounts: [{ name: 'rl-409', provider: 'anthropic', quota: {} }],
    probe: { accounts: [{ name: 'rl-409', status: 'never' }] },
  });
  page.click('Refresh quota');
  const req = page.requests.shift();
  assert.equal(req.url, '/teamclaude/probe');
  req.resolve({ status: 409, ok: false, json: async () => ({ ok: false, account: 'rl-409', error: 'rate limited; try again at 09:02' }) });
  await new Promise(r => setImmediate(r));
  // The poll after it: an older server with no retryAt on the row, so the
  // button's own note is the one that says it.
  await page.answer(200, {
    accounts: [{ name: 'rl-409', provider: 'anthropic', quota: {} }],
    probe: { accounts: [{ name: 'rl-409', status: 'never' }] },
  });
  assert.ok(page.built.some(e => e.className === 'cardnote warn' && / · Rate limited · retrying at 09:02$/.test(e.textContent)));
  assert.equal(page.built.filter(e => /^cardnote error/.test(e.className)).length, 0);
});

const LEDGER_FLEET = () => ({
  currentAccounts: { anthropic: 'ledger-cur' },
  accounts: [
    { name: 'ledger-cur', provider: 'anthropic', plan: 'Max 20x', sessions: 1, knownSessions: 3, quota: { unified5h: 0.1, unified5hReset: Date.now() + 3600_000, unified7d: 0.4, unified7dReset: Date.now() + 80 * 3600_000 } },
    { name: 'ledger-b', provider: 'anthropic', quota: { unified5h: 0.9, unified7d: 0.1 } },
    { name: 'ledger-a', provider: 'anthropic', quota: { unified5h: 0.5, unified7d: 0.1 } },
  ],
});

test('Quota reveals each sign-in email independently and polls preserve its original deadline', async () => {
  let time = Date.now();
  const page = bootPage({ manualTimers: true, now: () => time });
  const [a, b, c] = LEDGER_FLEET().accounts;
  a.email = 'long-sign-in-address-for-testing@example.com';
  b.email = 'second@example.com';
  c.email = 'invalid email';
  const buttons = (from = 0) => page.built.slice(from).filter(e => e.className === 'q-email');
  const contents = control => control.children.map(child => child.textContent);
  const hidden = control => {
    assert.deepEqual(contents(control), ['xxxxxxxx', 'Show email']);
    assert.equal(control.children[0].getAttribute('aria-hidden'), 'true');
    assert.equal(control.getAttribute('data-q'), null);
    assert.equal(control.getAttribute('aria-label'), null);
  };
  const poll = async accounts => {
    const from = page.built.length;
    page.poll();
    await page.answer(200, { accounts });
    return buttons(from);
  };

  await page.answer(200, { accounts: [a, b, c] });
  assert.equal(buttons().length, 2);
  const [first, second] = buttons();
  assert.equal(first.tagName, 'button');
  assert.equal(first.type, 'button');
  hidden(first);
  hidden(second);
  const accountCell = page.built.find(e => e.className === 'q-acct');
  assert.equal(accountCell.children[0].className, 'q-line');
  assert.equal(accountCell.children[1], first);
  first.focus();
  first.fire('click');
  assert.deepEqual(contents(first), [a.email, ' Hide email']);
  hidden(second);
  time += 5000;
  second.fire('click');
  const [newSecond, newFirst] = await poll([b, a, c]);
  assert.equal(page.document.activeElement, newFirst);
  assert.deepEqual(contents(newFirst), [a.email, ' Hide email']);
  assert.deepEqual(contents(newSecond), [b.email, ' Hide email']);
  time += 9999;
  page.runTimers();
  assert.deepEqual(contents(newFirst), [a.email, ' Hide email']);
  time += 1;
  page.runTimers();
  hidden(newFirst);
  assert.deepEqual(contents(newSecond), [b.email, ' Hide email']);
  time += 5000;
  page.runTimers();
  hidden(newSecond);

  newFirst.fire('click');
  newFirst.fire('click');
  hidden(newFirst);
  time += 1000;
  newFirst.fire('click');
  time += 14000;
  page.runTimers();
  assert.deepEqual(contents(newFirst), [a.email, ' Hide email'], 'the first timer cannot hide a later reveal');
  const [changed] = await poll([{ ...a, email: 'changed@example.com' }]);
  hidden(changed);
  const [original] = await poll([a]);
  hidden(original);
});

test('a row opens into a drawer that survives polls, closes again, and links to the Accounts page', async () => {
  const page = bootPage();
  const fleet = LEDGER_FLEET();
  await page.answer(200, fleet);
  assert.equal(page.labelled('Conversations'), 0, 'rows start closed');
  const from = page.built.length;
  page.click('ledger-cur');
  assert.equal(page.labelled('Conversations'), 1, 'the drawer lists the facts the row has no room for');
  assert.equal(page.labelled('1 recent · 3 known'), 1);
  assert.equal(page.labelled('Manage on Accounts'), 1);
  assert.equal(page.built.slice(from).filter(e => e.className === 'q-bm').length, 2, 'a larger meter for each window the account reports');
  page.poll();
  await page.answer(200, fleet);
  assert.equal(page.labelled('Conversations'), 1, 'a poll keeps it open');
  page.click('Claude');
  assert.equal(page.labelled('Conversations'), 1, 'so does a provider tab');
  page.click('ledger-b');
  assert.equal(page.labelled('Conversations'), 1, 'another row opens on its own: ledger-b has none to list, ledger-cur still does');
  page.click('ledger-cur');
  assert.equal(page.labelled('Conversations'), 0, 'a second click closes it');
  page.click('ledger-cur');
  page.click('Manage on Accounts');
  assert.equal(page.byId('page-accounts').style.display, '');
  assert.equal(page.byId('page-quota').style.display, 'none');
});

test('a column head sorts the section, a second click turns it round, a third gives the config order back', async () => {
  const page = bootPage();
  const fleet = LEDGER_FLEET();
  await page.answer(200, fleet);
  const names = (/** @type {number} */ from) => page.built.slice(from).filter(e => e.className === 'q-name mono').map(e => e.textContent);
  // The Accounts page has a chip of its own called Account, so the head is the latest button drawn with that label.
  const head = (/** @type {string} */ label) => {
    const from = page.built.length;
    page.findLast(e => e.className === '' && e.textContent === label && e.listens('click')).fire('click');
    return names(from);
  };
  assert.deepEqual(names(0), ['ledger-cur', 'ledger-b', 'ledger-a']);
  assert.deepEqual(head('Account'), ['ledger-a', 'ledger-b', 'ledger-cur']);
  assert.deepEqual(head('Account ↑'), ['ledger-cur', 'ledger-b', 'ledger-a']);
  assert.deepEqual(head('Account ↓'), ['ledger-cur', 'ledger-b', 'ledger-a'], 'the config order again');
  assert.deepEqual(head('5-hour limit'), ['ledger-cur', 'ledger-a', 'ledger-b'], 'the most left first');
  const from = page.built.length;
  page.poll();
  await page.answer(200, fleet);
  assert.deepEqual(names(from), ['ledger-cur', 'ledger-a', 'ledger-b'], 'a poll keeps the sort');
});

test('a rebuild hands keyboard focus back to the row that had it', async () => {
  const page = bootPage();
  const fleet = LEDGER_FLEET();
  await page.answer(200, fleet);
  const key = cardNoteKey(fleet.accounts[1]);
  // What a browser would say: the control focused is a Quota row's name, found again by the name it was registered under.
  page.document.activeElement = { getAttribute: (/** @type {string} */ attr) => (attr === 'data-q' ? 'open:' + key : null) };
  const from = page.built.length;
  page.poll();
  await page.answer(200, fleet);
  const focused = page.focused.at(-1);
  assert.ok(focused, 'something was focused');
  assert.equal(focused.el.textContent, 'ledger-b');
  assert.ok(page.built.indexOf(focused.el) >= from, 'the control built by this render, not the one it replaced');
});

test('a rebuild hands focus back to a row\'s action, so Reset usage can be confirmed from the keyboard', async () => {
  const page = bootPage();
  const fleet = LEDGER_FLEET();
  await page.answer(200, fleet);
  const key = cardNoteKey(fleet.accounts[1]);
  page.document.activeElement = { getAttribute: (/** @type {string} */ attr) => (attr === 'data-q' ? 'act:' + key + ':switch' : null) };
  const from = page.built.length;
  page.poll();
  await page.answer(200, fleet);
  const focused = page.focused.at(-1);
  assert.ok(focused, 'something was focused');
  assert.equal(focused.el.textContent, 'Switch to');
  assert.ok(page.built.indexOf(focused.el) >= from, 'the button built by this render, not the one it replaced');
});

test('a sort belongs to the section whose head was clicked', async () => {
  const page = bootPage();
  const now = Date.now();
  await page.answer(200, { accounts: [
    { name: 'claude-a', provider: 'anthropic', quota: { unified5h: 0.1, unified5hReset: now + 3600_000, unified7d: 0.2, unified7dReset: now + 86_400_000, unified7dFable: 0.3, unified7dFableReset: now + 86_400_000 } },
    // A backend's first budget is slot 0, the slot Claude's Fable column is.
    { name: 'backend-a', backend: 'example.test', quota: { tokensLimit: 100, tokensRemaining: 50 } },
  ] });
  page.click('7-day Fable');
  assert.equal(page.labelled('7-day Fable ↓'), 1, 'the clicked head says it sorts');
  assert.equal(page.labelled('Tokens ↓'), 0, 'the backend section is left in its own order');
  assert.ok(page.labelled('Tokens') > 0);
});

test('a pool nobody reports says how many have no reading, not that none are spent', async () => {
  const page = bootPage();
  const now = Date.now();
  await page.answer(200, { accounts: [
    { name: 'cx', provider: 'codex', quota: { unified5h: NaN, unified7d: 0.2, unified7dReset: now + 86_400_000 } },
  ] });
  assert.equal(page.labelled('1 without a reading'), 1, 'the five-hour pool has no reading');
  assert.equal(page.labelled('none spent · 1 without a reading'), 0);
  assert.equal(page.labelled('none spent'), 1, 'the weekly pool, which has one, still says it');
});

test('the Quota page carries the ledger layout and no longer the summary cards', () => {
  const html = renderDashboardHtml();
  const page = html.slice(html.indexOf('<section id="page-quota"'), html.indexOf('<section id="page-sessions"'));
  assert.match(page, /id="tabs"/);
  assert.match(page, /id="resetAlerts"/);
  assert.match(page, /id="accounts"/);
  assert.doesNotMatch(page, /summaryCards|quotaVisibility/);
  assert.match(html, /#page-quota \{ container-type: inline-size; \}/);
  assert.match(html, /@container \(max-width: 999px\)/);
  assert.match(html, /@container \(max-width: 619px\)/);
  // Healthy meters are neutral in both themes, and only a low or spent one is coloured.
  assert.equal((html.match(/--fill: #/g) || []).length, 2);
  assert.match(html, /\.q-bar i \{[^}]*background: var\(--fill\)/);
  // A new credit is good news, so its banner is not painted like a warning.
  assert.match(html, /#resetAlerts \.ok \{[^}]*var\(--panel\)/);
});

// ── the "Reset usage" button, driven through the page ───────────────────────

const RESET_STATUS = () => ({ accounts: [{ name: 'cx', provider: 'codex', quota: { resetCredits: { available: 2, seenAt: Date.now() } } }] });

/** Run `fn` with Date.now pinned to `at`, the page's only clock. */
function atClock(/** @type {number} */ at, /** @type {() => void} */ fn) {
  const real = Date.now;
  Date.now = () => at;
  try { fn(); } finally { Date.now = real; }
}

test('a confirmed reset posts the card\'s account, then polls for the cleared bars', async () => {
  const page = bootPage();
  await page.answer(200, RESET_STATUS());
  assert.equal(page.labelled('2 resets left'), 1);
  const t = Date.now();
  atClock(t, () => page.click('Reset usage'));
  assert.equal(page.requests.length, 0, 'the first click only arms it');
  atClock(t + 2000, () => page.click('Confirm reset'));
  const req = page.requests.shift();
  assert.equal(req.url, '/teamclaude/reset-credits/redeem');
  assert.deepEqual(JSON.parse(req.init.body), { account: 'cx', provider: 'codex' });
  req.resolve({ status: 200, ok: true, json: async () => ({ ok: true, account: 'cx', windowsReset: 2 }) });
  await new Promise(r => setImmediate(r));
  assert.equal(page.requests[0].url, '/teamclaude/status');
});

test('the Quota page warns of an expiring reset credit and remembers a dismissal', async () => {
  const page = bootPage();
  // One expiry for both polls: the server reports the same date each time, and the date is the alert's identity.
  const expiry = Date.now() + 2 * 24 * 3600_000;
  const status = () => ({ accounts: [{ name: 'cx', provider: 'codex', quota: { resetCredits: { available: 1, seenAt: Date.now(), expiries: [expiry], expiriesFor: 1 } } }] });
  await page.answer(200, status());
  const banner = () => page.built.filter(e => typeof e.textContent === 'string' && /^cx: a free reset credit expires in 2 days/.test(e.textContent));
  assert.equal(banner().length, 1);
  page.click('Dismiss');
  const kept = JSON.parse(page.store.get('teamclaude-dashboard-reset-alerts'));
  assert.equal(kept.length, 1);
  assert.match(kept[0], /^expiring:cx:/);
  const before = banner().length;
  page.poll();
  await page.answer(200, status());
  assert.equal(banner().length, before, 'a dismissed alert is not drawn again');
});

test('a confirmation left past its window arms again instead of spending, even with no render between', async () => {
  const page = bootPage();
  await page.answer(200, RESET_STATUS());
  const t = Date.now();
  atClock(t, () => page.click('Reset usage'));
  // No poll answered in between: the Confirm button drawn at t is still the
  // one on the page a minute later.
  atClock(t + 60_000, () => page.click('Confirm reset'));
  assert.equal(page.requests.length, 0, 'nothing is spent on a stale confirmation');
  // Re-armed: the render after the click draws Confirm (on both the Quota row
  // and the Accounts table, which render together) and no plain Reset usage.
  assert.equal(page.labelled('Reset usage'), 0, 'it is armed afresh instead');
  assert.ok(page.labelled('Confirm reset') > 0);
});

test('a reset whose request is lost says it may have gone through, not that it failed', async () => {
  const page = bootPage();
  await page.answer(200, RESET_STATUS());
  const t = Date.now();
  atClock(t, () => page.click('Reset usage'));
  atClock(t + 2000, () => page.click('Confirm reset'));
  page.requests.shift().reject(new TypeError('Failed to fetch'));
  await new Promise(r => setImmediate(r));
  assert.equal(page.requests[0].url, '/teamclaude/status');
  await page.answer(200, RESET_STATUS());
  assert.ok(page.built.some(e => typeof e.textContent === 'string' && e.textContent.endsWith(REDEEM_UNCERTAIN_TEXT)));
  assert.ok(!page.built.some(e => typeof e.textContent === 'string' && /reset failed/.test(e.textContent)));
});

test('a reset relayed to a linked instance that dropped the connection is reported as uncertain', async () => {
  const page = bootPage();
  await page.answer(200, RESET_STATUS());
  const t = Date.now();
  atClock(t, () => page.click('Reset usage'));
  atClock(t + 2000, () => page.click('Confirm reset'));
  // The shape peers.js relayToPeer answers with when the peer is lost mid-request.
  page.requests.shift().resolve({ status: 502, ok: false, json: async () => ({ ok: false, unreachable: true, error: 'laptop is unreachable (socket hang up)' }) });
  await new Promise(r => setImmediate(r));
  await page.answer(200, RESET_STATUS());
  assert.ok(page.built.some(e => typeof e.textContent === 'string' && e.textContent.endsWith(REDEEM_UNCERTAIN_TEXT)));
  assert.ok(!page.built.some(e => typeof e.textContent === 'string' && /reset failed/.test(e.textContent)));
});

test('a reset whose answer cannot be read is reported as uncertain too', async () => {
  const page = bootPage();
  await page.answer(200, RESET_STATUS());
  const t = Date.now();
  atClock(t, () => page.click('Reset usage'));
  atClock(t + 2000, () => page.click('Confirm reset'));
  page.requests.shift().resolve({ status: 502, ok: false, json: async () => { throw new SyntaxError('Unexpected token <'); } });
  await new Promise(r => setImmediate(r));
  await page.answer(200, RESET_STATUS());
  assert.ok(page.built.some(e => typeof e.textContent === 'string' && e.textContent.endsWith(REDEEM_UNCERTAIN_TEXT)));
});

test('the Logs page fetches the event log only while it is open, and from where it left off', async () => {
  const page = bootPage();
  await page.answer(200, { accounts: [] });
  assert.equal(page.requests.length, 0, 'the quota page asks for nothing but status');
  page.click('Diagnostics');
  const first = page.requests.shift();
  assert.equal(first.url, '/teamclaude/logs?after=0');
  first.resolve({ status: 200, ok: true, json: async () => ({
    lastId: 2, capacity: 2000,
    events: [
      { id: 1, at: new Date().toISOString(), kind: 'signin', type: 'signin_succeeded', provider: 'anthropic', account: 'work', message: 'Signed in (dashboard)' },
      { id: 2, at: new Date().toISOString(), kind: 'usage', type: 'request', provider: 'anthropic', account: 'work', message: 'POST /v1/messages', status: 200 },
    ],
  }) });
  await new Promise(r => setImmediate(r));
  assert.equal(page.byId('logCount').textContent, '2 events loaded, 2 shown');
  // Narrowing to one kind is a re-render, not a re-fetch.
  const kind = page.byId('logKind');
  kind.value = 'signin';
  kind.fire('change');
  assert.equal(page.requests.length, 0);
  assert.equal(page.byId('logCount').textContent, '2 events loaded, 1 shown');
  // The next status poll brings the log along, asking only for what is newer.
  page.click('Diagnostics');
  assert.equal(page.requests.shift().url, '/teamclaude/logs?after=2');
});

test('the Logs page reads a restarted server\'s log again from its start', async () => {
  const page = bootPage();
  await page.answer(200, { accounts: [] });
  page.click('Diagnostics');
  const at = new Date().toISOString();
  const ev = (/** @type {number} */ id, /** @type {string} */ message) => ({ id, at, kind: 'control', type: 'switch', provider: null, account: null, message });
  page.requests.shift().resolve({ status: 200, ok: true, json: async () => ({ generation: 'old', lastId: 2, capacity: 2000, events: [ev(1, 'old one'), ev(2, 'old two')] }) });
  await new Promise(r => setImmediate(r));
  page.click('Diagnostics');
  const resumed = page.requests.shift();
  assert.equal(resumed.url, '/teamclaude/logs?after=2');
  resumed.resolve({ status: 200, ok: true, json: async () => ({ generation: 'new', lastId: 3, capacity: 2000, events: [ev(3, 'new three')] }) });
  await new Promise(r => setImmediate(r));
  const again = page.requests.shift();
  assert.equal(again?.url, '/teamclaude/logs?after=0', 'asked again from the start, without waiting for the next poll');
  again.resolve({ status: 200, ok: true, json: async () => ({ generation: 'new', lastId: 3, capacity: 2000, events: [ev(1, 'new one'), ev(2, 'new two'), ev(3, 'new three')] }) });
  await new Promise(r => setImmediate(r));
  // Only the new log's three: the old process's two are gone.
  assert.equal(page.byId('logCount').textContent, '3 events loaded, 3 shown');
});

const LOG_EVENTS = () => {
  const at = new Date().toISOString();
  return [
    { id: 1, at, kind: 'usage', type: 'request', provider: 'anthropic', account: 'work', message: 'POST /v1/messages', status: 200 },
    { id: 2, at, kind: 'usage', type: 'request', provider: 'anthropic', account: 'work', message: 'POST /v1/messages', status: 529 },
    { id: 3, at, kind: 'usage', type: 'request', provider: 'codex', account: 'home', message: 'POST /v1/responses', status: null },
    { id: 4, at, kind: 'signin', type: 'signin_failed', provider: 'codex', account: 'home', message: 'Sign-in failed (dashboard): HTTP 400' },
    { id: 5, at, kind: 'control', type: 'switch', provider: 'anthropic', account: 'work', message: 'Switched to this account' },
  ];
};

async function openLogs() {
  const page = bootPage();
  await page.answer(200, { accounts: [] });
  page.click('Diagnostics');
  await page.answerTo('/teamclaude/logs?after=0', 200, { generation: 'g', lastId: 5, events: LOG_EVENTS() });
  return page;
}

test('the Logs search and the Errors view narrow the stream, and stay through the next poll', async () => {
  const page = await openLogs();
  assert.equal(page.byId('logCount').textContent, '5 events loaded, 5 shown');
  assert.match(page.byId('logLive').textContent, /^Reading live · Last successful update: /);
  assert.equal(page.byId('logAll').className, 'sel', 'the page opens on All events');
  const search = page.byId('logSearch');
  search.value = 'home';
  search.fire('input');
  assert.equal(page.byId('logCount').textContent, '5 events loaded, 2 shown');
  page.byId('logErrors').fire('click');
  assert.equal(page.byId('logErrors').className, 'sel');
  assert.equal(page.byId('logAll').className, '');
  assert.equal(page.byId('logCount').textContent, '5 events loaded, 2 shown', 'both of home\'s rows failed');
  search.value = '';
  search.fire('input');
  assert.equal(page.byId('logCount').textContent, '5 events loaded, 3 shown', 'the 529, the request with no status and the failed sign-in');
  assert.equal(page.requests.length, 0, 'narrowing is a re-render, not a re-fetch');
  page.click('Diagnostics');
  await page.answerTo('/teamclaude/logs?after=5', 200, { generation: 'g', lastId: 6, events: [
    { id: 6, at: new Date().toISOString(), kind: 'usage', type: 'request', provider: 'anthropic', account: 'work', message: 'POST /v1/messages', status: 200 },
  ] });
  assert.equal(page.byId('logCount').textContent, '6 events loaded, 3 shown', 'the Errors view still on after the poll');
  page.byId('logErrors').fire('click');
  assert.equal(page.byId('logCount').textContent, '6 events loaded, 3 shown', 'Errors again stays on Errors');
  page.byId('logAll').fire('click');
  assert.equal(page.byId('logErrors').className, '');
  assert.equal(page.byId('logAll').className, 'sel');
  assert.equal(page.byId('logCount').textContent, '6 events loaded, 6 shown');
});

test('a failed Logs row carries the red bar and a red kind badge, and only an event with no status chip tints its message', async () => {
  const page = await openLogs();
  const rows = page.built.filter(e => /^lgrow/.test(e.className)).map(e => e.className);
  assert.deepEqual(rows, ['lgrow', 'lgrow t-bad lgfail', 'lgrow lgfail', 'lgrow lgfail', 'lgrow'], 'newest first: switch, failed sign-in, no status, 529, 200');
  assert.equal(page.built.filter(e => e.className === 'lgtag bad').length, 3);
  assert.deepEqual(page.built.filter(e => /^lgchip/.test(e.className)).map(e => e.className + ' ' + e.textContent),
    ['lgchip bad none', 'lgchip bad 529', 'lgchip ok 200']);
});

test('a paused Logs page keeps reading but leaves the table as it was until Resume', async () => {
  const page = await openLogs();
  page.byId('logPause').fire('click');
  assert.equal(page.byId('logPause').title, 'Resume');
  assert.equal(page.byId('logPause').className, 'lgicon on');
  assert.equal(page.byId('logLive').className, 'paused');
  assert.match(page.byId('logLive').textContent, /^Reading paused · Last successful update: /);
  page.click('Diagnostics');
  const built = page.built.length;
  await page.answerTo('/teamclaude/logs?after=5', 200, { generation: 'g', lastId: 7, events: [
    { id: 6, at: new Date().toISOString(), kind: 'usage', type: 'request', provider: 'anthropic', account: 'work', message: 'POST /v1/messages', status: 200 },
    { id: 7, at: new Date().toISOString(), kind: 'usage', type: 'request', provider: 'anthropic', account: 'work', message: 'POST /v1/messages', status: 200 },
  ] });
  assert.equal(page.built.slice(built).filter(e => /^lgrow/.test(e.className)).length, 0, 'no row drawn while paused');
  assert.equal(page.byId('logCount').textContent, '7 events loaded, 5 shown');
  assert.match(page.byId('logLive').textContent, /^Reading paused · 2 new waiting · Last successful update: /);
  page.click('Diagnostics');
  assert.equal(page.requests.shift().url, '/teamclaude/logs?after=7', 'polling went on from the newest event read');
  page.byId('logPause').fire('click');
  assert.equal(page.byId('logPause').title, 'Pause');
  assert.equal(page.byId('logPause').className, 'lgicon');
  assert.equal(page.byId('logCount').textContent, '7 events loaded, 7 shown');
  assert.match(page.byId('logLive').textContent, /^Reading live · /);
  assert.equal(page.byId('logLive').className, 'live');
});

test('a log read that fails says so in the Logs footer', async () => {
  const page = await openLogs();
  page.click('Diagnostics');
  await page.answerTo('/teamclaude/logs?after=5', 500, {});
  assert.match(page.byId('logLive').textContent, /^Reading live · cannot read the log: status 500 · Last successful update: /);
  assert.equal(page.byId('logLive').className, 'err');
  assert.equal(page.byId('logCount').textContent, '5 events loaded, 5 shown', 'what was read stays');
});

test('a provider tab narrows the quota page to that provider\'s accounts', async () => {
  const page = bootPage();
  await page.answer(200, {
    currentAccounts: { anthropic: 'claude-one', codex: 'codex-one' },
    accounts: [
      { name: 'claude-one', provider: 'anthropic', quota: { unified7d: 0.1 } },
      { name: 'codex-one', provider: 'codex', quota: { unified7d: 0.2 } },
    ],
  });
  assert.equal(page.built.filter(e => e.className === 'q-sec').length, 2, 'every provider has its section under All');
  page.click('Codex');
  // A quota row for the Codex account and none for Claude.
  assert.equal(page.labelled('codex-one'), 3);
  assert.equal(page.labelled('claude-one'), 2);
  assert.equal(page.labelled('1 account · 1 serving · current codex-one'), 1, 'one section, named for the Codex account it holds');
  assert.equal(page.labelled('1 account · 1 serving · current claude-one'), 0);
  page.click('Claude');
  assert.equal(page.labelled('claude-one'), 3);
  assert.equal(page.labelled('codex-one'), 2);
  assert.equal(page.labelled('1 account · 1 serving · current claude-one'), 1);
});

test('a disabled account offers only Enable: no Switch to on its row or in the Accounts table', async () => {
  const page = bootPage();
  await page.answer(200, {
    currentAccounts: { anthropic: 'a' },
    accounts: [
      { name: 'a', provider: 'anthropic', quota: { unified7d: 0.1 } },
      { name: 'b', provider: 'anthropic', disabled: true, quota: { unified7d: 0.1 } },
      { name: 'c', provider: 'anthropic', quota: { unified7d: 0.1 } },
    ],
  });
  // Only c: a is current and b is disabled, on both the quota row and the table.
  assert.equal(page.labelled('Switch to'), 2);
  assert.equal(page.labelled('Enable'), 1);
});

test('a cordoned account\'s status badge in the Accounts table is short, with the reason on hover', async () => {
  const page = bootPage();
  await page.answer(200, {
    currentAccounts: { anthropic: 'a' },
    accounts: [
      { name: 'a', provider: 'anthropic', quota: { unified7d: 0.1 } },
      { name: 'b', provider: 'anthropic', status: 'active', cordoned: true, cordonRemaining: 1, unavailable: 'cordoned', quota: { unified7d: 0.1 } },
    ],
  });
  // The long reason widened the Status column until the row's controls no longer fit the card.
  assert.equal(page.labelled('cordoned: takes no new conversations'), 0);
  const badge = page.built.filter(e => e.textContent === 'cordoned').at(-1);
  assert.ok(badge, 'the table badge reads cordoned');
  assert.equal(badge.title, 'cordoned: takes no new conversations');
  assert.match(badge.className, /\bcordoned\b/);
});

test('drain mode\'s queue shows on the rows and in the section head when the server reports it', async () => {
  const page = bootPage();
  await page.answer(200, {
    currentAccounts: { anthropic: 'a' },
    sessions: { mode: 'drain' },
    drainQueue: { anthropic: ['a', 'b'] },
    accounts: [
      { name: 'a', provider: 'anthropic', drainRank: 1, quota: { unified7d: 0.5 } },
      { name: 'b', provider: 'anthropic', drainRank: 2, quota: { unified7d: 0.1 } },
    ],
  });
  assert.equal(page.labelled('draining'), 1);
  assert.equal(page.labelled('#2 in queue'), 1);
  assert.equal(page.labelled('2 accounts · 2 serving · current a · draining a'), 1);
});

test('a first poll that fails shows its error instead of a blank page', async () => {
  const page = bootPage();
  await page.answer(500);
  assert.equal(page.byId('err').style.display, 'block');
  assert.match(page.byId('err').textContent, /status 500/);
  assert.equal(page.byId('app').style.display, '');
});

test('dashboard page is self-contained: no external resources', () => {
  const html = renderDashboardHtml();
  assert.match(html, /^<!doctype html>/);
  // The CSP story for a page that holds the proxy key in localStorage depends
  // on nothing external ever loading — no CDN scripts, styles, or fonts.
  assert.doesNotMatch(html, /src\s*=\s*["']https?:/i);
  assert.doesNotMatch(html, /href\s*=\s*["']https?:/i);
  assert.doesNotMatch(html, /@import/i);
  // The data fetch targets the gated status endpoint, same origin.
  assert.match(html, /fetch\(at\('\/teamclaude\/status'\)/);
});

test('GET /teamclaude/dashboard serves HTML without a key; other methods are a local 404', async () => {
  let upstreamHits = 0;
  const upstream = http.createServer((req, res) => {
    upstreamHits++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ upstream: true }));
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager([{ name: 'a', type: 'api_key', apiKey: 'sk-x' }], 0.98);
  const proxy = createProxyServer(am, { proxy: { apiKey: 'secret' }, upstream: `http://127.0.0.1:${upstreamPort}` });
  const port = await listen(proxy);
  try {
    const page = await fetch(`http://127.0.0.1:${port}/teamclaude/dashboard`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
    const html = await page.text();
    assert.match(html, /<title>TeamRouter<\/title>/);
    assert.match(html, /<h1>TeamRouter<\/h1>/);

    // The page keeps the proxy key in localStorage, so it ships with a policy
    // that lets nothing load from anywhere and admits only its own script —
    // by hash, so a script that is not byte-for-byte this one does not run.
    const csp = page.headers.get('content-security-policy');
    assert.ok(csp, 'the dashboard must carry a Content-Security-Policy');
    assert.equal(csp, dashboardCsp(html));
    assert.match(csp, /(^|; )default-src 'none'(;|$)/);
    assert.match(csp, /(^|; )connect-src 'self'(;|$)/);
    assert.match(csp, /(^|; )frame-ancestors 'none'(;|$)/);
    assert.doesNotMatch(csp, /script-src[^;]*'unsafe-inline'/);
    // Every inline script is admitted by hash, not just the first: the theme
    // is applied by a short script in <head>, and a policy covering only the
    // main script would block it and paint the page dark for a light viewer.
    const scripts = inlineScripts(html);
    assert.ok(scripts.length >= 2, 'the page has a head script and a main script');
    for (const script of scripts) {
      const hash = createHash('sha256').update(script, 'utf8').digest('base64');
      assert.match(csp, new RegExp(`'sha256-${hash.replace(/[+/=]/g, '\\$&')}'`));
    }
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff');

    // The tab icon is the logo inlined as a data: URL, so the page needs no
    // asset route; the policy admits data URLs and no network image source.
    assert.match(csp, /(^|; )img-src data:(;|$)/);
    assert.doesNotMatch(csp, /img-src[^;]*'self'/);
    assert.match(html, /<link rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+">/);
    assert.ok(html.includes(`href="${logoDataUrl()}"`), 'the icon is the logo module\'s data URL');
    // The sidebar carries the same mark inline beside the name, decorative
    // so a screen reader announces the name once.
    assert.ok(html.includes(`<div class="brand">${logoMarkup()}TeamRouter<button id="closeMenu"`));

    // Archivo is embedded as a data: font; nothing is fetched for it.
    assert.match(csp, /(^|; )font-src data:(;|$)/);
    assert.match(html, /src: url\("data:font\/woff2;base64,[A-Za-z0-9+/=]+"\) format\("woff2"\)/);
    assert.doesNotMatch(html, /fonts\.googleapis|fonts\.gstatic/);

    // The asset route is GET + exact path only — a POST to the same path must
    // NOT hit the dashboard handler. It used to flow on to the forwarder and
    // reach the upstream under a fleet credential; an unclaimed path under the
    // proxy's own prefix is now answered here (#420).
    const post = await fetch(`http://127.0.0.1:${port}/teamclaude/dashboard`, { method: 'POST' });
    assert.equal(post.status, 404);
    assert.match((await post.json()).error, /unknown teamclaude control route/);
    assert.equal(upstreamHits, 0);
  } finally {
    proxy.close();
    upstream.close();
  }
});

test('the theme follows the system unless light or dark was stored', () => {
  // The head script reads the system preference before first paint.
  assert.match(inlineScripts(renderDashboardHtml())[0], /prefers-color-scheme: dark/);
  // The harness has no matchMedia, which reads as a light system.
  assert.equal(bootPage().rootAttrs.get('data-theme'), 'light');
  assert.equal(bootPage().byId('theme').textContent, 'Theme: light (system)');
  assert.equal(bootPage({ storedTheme: 'light' }).rootAttrs.get('data-theme'), 'light');
  assert.equal(bootPage({ storedTheme: 'dark' }).rootAttrs.get('data-theme'), 'dark');
  assert.equal(bootPage({ storedTheme: 'dark' }).byId('theme').textContent, 'Theme: dark');
  // A value from the old three-way switch, or junk, is no choice: the system decides.
  assert.equal(bootPage({ storedTheme: 'system' }).byId('theme').textContent, 'Theme: light (system)');
  assert.equal(bootPage({ storedTheme: 'neon' }).byId('theme').textContent, 'Theme: light (system)');
});

test('the theme button switches, and a pick that matches the system goes back to following it', () => {
  const page = bootPage();
  const click = () => page.byId('theme').fire('click');
  const stored = () => page.store.get('teamclaude-dashboard-theme');

  click();
  assert.equal(page.rootAttrs.get('data-theme'), 'dark');
  assert.equal(stored(), 'dark');
  assert.equal(page.byId('theme').textContent, 'Theme: dark');

  click();
  assert.equal(page.rootAttrs.get('data-theme'), 'light');
  assert.equal(stored(), undefined, 'light is what the system says, so nothing is stored');
  assert.equal(page.byId('theme').textContent, 'Theme: light (system)');
});

test('a stored dark choice survives a reload', () => {
  const first = bootPage();
  first.byId('theme').fire('click');
  assert.equal(first.store.get('teamclaude-dashboard-theme'), 'dark');
  const reloaded = bootPage({ storedTheme: first.store.get('teamclaude-dashboard-theme') });
  assert.equal(reloaded.rootAttrs.get('data-theme'), 'dark');
  assert.equal(reloaded.byId('theme').textContent, 'Theme: dark');
});

// The sidebar has six groups; the eleven old pages are tabs inside them and
// keep their fragments, so a bookmark from before still opens the same page.
const OLD_PAGES = {
  overview: 'Overview', quota: 'Accounts', accounts: 'Accounts', sessions: 'Accounts', clients: 'Settings',
  insights: 'Usage & Cost', openrouter: 'Usage & Cost', logs: 'Diagnostics', problems: 'Diagnostics', settings: 'Settings', routing: 'Routing',
};
const shownPages = page => Object.keys(OLD_PAGES).filter(k => page.byId('page-' + k).style.display === '');

test('every old page fragment opens that page, inside its group', () => {
  for (const [key, group] of Object.entries(OLD_PAGES)) {
    const page = bootPage({ hash: '#' + key });
    assert.deepEqual(shownPages(page), [key], `#${key}`);
    assert.equal(page.byId('pageTitle').textContent, group, `#${key} is in ${group}`);
    assert.equal(page.byId('menuLabel').textContent, group, 'the phone top bar names it too');
    assert.equal(page.byId('pageTabs').style.display, ['overview', 'routing'].includes(key) ? 'none' : '', 'single pages have no tabs');
  }
  // A group's own key opens its first tab; anything else opens Home.
  assert.deepEqual(shownPages(bootPage({ hash: '#activity' })), ['sessions']);
  assert.deepEqual(shownPages(bootPage({ hash: '#spend' })), ['insights']);
  assert.deepEqual(shownPages(bootPage({ hash: '#home' })), ['overview']);
  assert.deepEqual(shownPages(bootPage({ hash: '#nope' })), ['overview']);
  assert.deepEqual(shownPages(bootPage({ hash: '' })), ['overview']);
});

test('every group is in the sidebar, and its button goes back to the tab last open in it', () => {
  const page = bootPage({ hash: '#overview' });
  for (const group of ['Overview', 'Accounts', 'Routing', 'Usage & Cost', 'Diagnostics', 'Settings']) {
    assert.equal(page.built.filter(e => /^navbtn/.test(e.className) && e.textContent === group).length, 1, `one sidebar button for ${group}`);
  }
  page.click('Accounts');
  assert.deepEqual(shownPages(page), ['quota'], 'first visit: the first tab');
  page.click('Sign-ins');
  assert.deepEqual(shownPages(page), ['accounts']);
  page.click('Overview');
  page.click('Accounts');
  assert.deepEqual(shownPages(page), ['accounts'], 'back to the tab left open');
});

test('a red count reaches the sidebar group and the phone menu button; a plain count stays on its tab', async () => {
  const page = bootPage({ hash: '#overview' });
  await page.answer(200, { accounts: [{ name: 'a', provider: 'anthropic', unavailable: 'error' }, { name: 'b', provider: 'anthropic' }] });
  assert.equal(page.byId('menuDot').style.display, '', 'the menu button shows a dot');
  const red = page.built.filter(e => e.className === 'count bad' && e.style.display === '' && e.textContent === '1');
  assert.equal(red.length, 2, 'one on the Problems tab, one on the Logs group');
  const plain = page.built.filter(e => e.className === 'count' && e.style.display === '' && e.textContent === '2');
  assert.equal(plain.length, 1, 'the account count is on the Sign-ins tab only');

  await page.poll();
  await page.answerTo('/teamclaude/status', 200, { accounts: [{ name: 'b', provider: 'anthropic' }] });
  assert.equal(page.byId('menuDot').style.display, 'none', 'gone once nothing needs attention');
});

test('the phone drawer opens from the top bar, makes the page behind it inert, and closes', () => {
  const page = bootPage({ hash: '#overview' });
  const app = page.byId('app');
  const open = () => page.byId('menuBtn').fire('click');
  const isOpen = () => app.className === 'shell menu';

  open();
  assert.ok(isOpen());
  assert.equal(page.byId('main').inert, true);
  assert.equal(page.byId('topbar').inert, true);
  assert.equal(page.document.activeElement, page.byId('closeMenu'), 'focus moves into the drawer');

  page.byId('closeMenu').fire('click');
  assert.ok(!isOpen());
  assert.equal(page.byId('main').inert, false);
  assert.equal(page.document.activeElement, page.byId('menuBtn'), 'and back to the button that opened it');

  open();
  app.fire('keydown', { key: 'Escape' });
  assert.ok(!isOpen(), 'Escape closes it');

  open();
  page.byId('scrim').fire('click');
  assert.ok(!isOpen(), 'a tap beside it closes it');

  open();
  page.click('Usage & Cost');
  assert.ok(!isOpen(), 'picking a page closes it');
  assert.deepEqual(shownPages(page), ['insights']);
  assert.equal(page.document.activeElement, page.byId('menuBtn'));
});

test('accountControlRequest picks the endpoint and body from the spec', () => {
  // A relative move sends `place` and no number: the caller has buttons, not a
  // number field, and the server is the one that knows the other priorities.
  const first = accountControlRequest('a@x.com', { place: 'first' }, 'k');
  assert.equal(first.url, '/teamclaude/priority');
  assert.deepEqual(JSON.parse(first.init.body), { account: 'a@x.com', place: 'first' });
  assert.equal(first.init.headers['x-api-key'], 'k');

  const exact = accountControlRequest('a@x.com', { priority: 3 }, 'k');
  assert.deepEqual(JSON.parse(exact.init.body), { account: 'a@x.com', priority: 3 });

  // disabled:false is a real value, not an absent one — it must still route to
  // the disable endpoint rather than being read as a priority change.
  const off = accountControlRequest('a@x.com', { disabled: true }, 'k');
  assert.equal(off.url, '/teamclaude/disable');
  assert.deepEqual(JSON.parse(off.init.body), { account: 'a@x.com', disabled: true });
  const on = accountControlRequest('a@x.com', { disabled: false }, 'k');
  assert.equal(on.url, '/teamclaude/disable');
  assert.deepEqual(JSON.parse(on.init.body), { account: 'a@x.com', disabled: false });

  // No key configured is not an error here; the server decides.
  assert.equal(accountControlRequest('a@x.com', { place: 'last' }, null).init.headers['x-api-key'], '');
});

test('accountControlOutcome reports the number a relative move landed on', () => {
  assert.deepEqual(
    accountControlOutcome({ ok: true, name: 'a@x.com', priority: -1 }, { place: 'first' }),
    { kind: 'ok', text: 'a@x.com priority -1' });
  assert.deepEqual(
    accountControlOutcome({ ok: true, name: 'a@x.com', disabled: true }, { disabled: true }),
    { kind: 'ok', text: 'disabled a@x.com' });
  assert.deepEqual(
    accountControlOutcome({ ok: true, name: 'a@x.com', disabled: false }, { disabled: false }),
    { kind: 'ok', text: 'enabled a@x.com' });
  assert.deepEqual(
    accountControlOutcome({ ok: false, error: 'no account matches "z"' }, { place: 'first' }),
    { kind: 'error', text: 'change failed: no account matches "z"' });
  assert.deepEqual(
    accountControlOutcome(null, { place: 'first' }),
    { kind: 'error', text: 'change failed' });
});

// ── usage windows ───────────────────────────────────────────

const ENTRY = {
  requests: 100, connections: 4, inputTokens: 9000, outputTokens: 500,
  windows: {
    '5h': { requests: 3, connections: 0, inputTokens: 300, outputTokens: 20 },
    '24h': { requests: 12, connections: 1, inputTokens: 1200, outputTokens: 80 },
  },
};

test('the total view reads the lifetime counters', () => {
  assert.deepEqual(usageFor(ENTRY, 'total'), { requests: 100, connections: 4, inputTokens: 9000, outputTokens: 500 });
  // No view at all is the same question, asked before the page has state.
  assert.deepEqual(usageFor(ENTRY), usageFor(ENTRY, 'total'));
});

test('a window view reads that window, not the lifetime counters', () => {
  assert.deepEqual(usageFor(ENTRY, '24h'), { requests: 12, connections: 1, inputTokens: 1200, outputTokens: 80 });
  assert.equal(usageFor(ENTRY, '5h').inputTokens, 300);
});

test('a window the payload does not carry reads as zero, never as the total', () => {
  // The alternative — falling back to the lifetime figure — would label an
  // all-time number as a five-hour one, which is the one answer that misleads
  // rather than merely disappoints.
  assert.deepEqual(usageFor({ requests: 7, inputTokens: 5 }, '24h'), { requests: 0, connections: 0, inputTokens: 0, outputTokens: 0 });
  assert.deepEqual(usageFor(null, '5h'), { requests: 0, connections: 0, inputTokens: 0, outputTokens: 0 });
  assert.deepEqual(usageFor(undefined, 'total'), { requests: 0, connections: 0, inputTokens: 0, outputTokens: 0 });
});

test('every offered view names a window the tracker actually keeps', () => {
  // The buttons are derived from USAGE_WINDOWS rather than listed twice: a
  // renamed window must not leave behind a button that reads zero for everyone.
  assert.equal(USAGE_VIEWS[0].key, 'total');
  assert.deepEqual(USAGE_VIEWS.slice(1).map(v => v.key), Object.keys(USAGE_WINDOWS));
  for (const view of USAGE_VIEWS) assert.ok(view.label, 'every view carries a button label');
});

test('the page ships the view list it renders buttons from', () => {
  assert.ok(renderDashboardHtml().includes(`var USAGE_VIEWS = ${JSON.stringify(USAGE_VIEWS)};`));
});

test('selecting a window relabels every table it governs', async () => {
  const page = bootPage();
  const windows = { '5h': { requests: 1, connections: 0, inputTokens: 10, outputTokens: 2 },
    '24h': { requests: 9, connections: 0, inputTokens: 900, outputTokens: 40 } };
  await page.answer(200, {
    accounts: [],
    clients: { alice: { requests: 99, connections: 0, inputTokens: 9000, outputTokens: 400, lastUsed: new Date().toISOString(), windows } },
    usageDimensions: { project: { widgets: { requests: 99, inputTokens: 9000, outputTokens: 400, windows } } },
  });

  assert.equal(page.byId('clientsHeading').textContent, 'Clients');
  assert.equal(page.labelled('Last used'), 2, 'both tables label the column plainly under Total');
  assert.equal(page.labelled('Project'), 2, 'the dimension heading and its first column');

  page.click('Last 24h');

  // The heading is what stops a windowed figure being read as a lifetime one
  // once the control itself is scrolled out of view.
  assert.equal(page.byId('clientsHeading').textContent, 'Clients · last 24h');
  assert.equal(page.labelled('Project · last 24h'), 1, 'the dimension table names the window too');
  assert.equal(page.labelled('Last used (all time)'), 2, 'and the one lifetime column says so');
  assert.equal(page.labelled('Last used'), 0);

  page.click('Total');
  assert.equal(page.byId('clientsHeading').textContent, 'Clients', 'and back again');
});

// A client key is refused the account controls and the threshold (server.js,
// CLIENT_KEY_REFUSED_PATHS). The page hides what would be refused, and says so
// once, instead of drawing buttons that answer a click with a line off screen.
const CLIENT_CALLER = {
  kind: 'client',
  client: 'ci',
  refused: ['/teamclaude/threshold', '/teamclaude/priority', '/teamclaude/disable', '/teamclaude/account-cordon'],
};

test('callerCan hides exactly the refused controls', () => {
  assert.equal(callerCan(CLIENT_CALLER, '/teamclaude/priority'), false);
  assert.equal(callerCan(CLIENT_CALLER, '/teamclaude/disable'), false);
  assert.equal(callerCan(CLIENT_CALLER, '/teamclaude/threshold'), false);
  // A client key may still switch and reload.
  assert.equal(callerCan(CLIENT_CALLER, '/teamclaude/switch'), true);
  assert.equal(callerCan(CLIENT_CALLER, '/teamclaude/reload'), true);
  assert.equal(callerCan({ kind: 'operator', client: null, refused: [] }, '/teamclaude/priority'), true);
  // No caller field: every control stays, and the server still refuses.
  assert.equal(callerCan(undefined, '/teamclaude/priority'), true);
  assert.equal(callerCan({ kind: 'client', client: 'ci' }, '/teamclaude/priority'), true);
});

test('callerNotice names the client key only when something is hidden', () => {
  const text = callerNotice(CLIENT_CALLER);
  assert.match(text, /client key "ci"/);
  assert.match(text, /proxy\.apiKey/);
  assert.equal(callerNotice({ kind: 'operator', client: null, refused: [] }), null);
  assert.equal(callerNotice({ kind: 'client', client: 'ci', refused: [] }), null);
  assert.equal(callerNotice(undefined), null);
});

test('cardNoteFor shows a result for its own card only, and only while recent', () => {
  const at = 1_000_000;
  const notes = { 'alice@example.com': { kind: 'error', text: 'change failed', at } };
  assert.deepEqual(cardNoteFor(notes, 'alice@example.com', at + 1000), notes['alice@example.com']);
  assert.equal(cardNoteFor(notes, 'bob@example.com', at + 1000), null);
  assert.equal(cardNoteFor(notes, 'alice@example.com', at + CARD_NOTE_MAX_AGE_MS), notes['alice@example.com']);
  assert.equal(cardNoteFor(notes, 'alice@example.com', at + CARD_NOTE_MAX_AGE_MS + 1), null);
  // An account name is operator data: an inherited key is not a note.
  assert.equal(cardNoteFor(notes, 'constructor', at), null);
  // The page's own store has no prototype, so even __proto__ is an ordinary key.
  const bare = Object.create(null);
  bare['__proto__'] = { kind: 'ok', text: 'x', at };
  assert.equal(cardNoteFor(bare, '__proto__', at).text, 'x');
  assert.equal(cardNoteFor(undefined, 'alice@example.com', at), null);
});

test('cardNoteKey tells apart two cards with one name', () => {
  const a = cardNoteKey({ name: 'alice@example.com', orgName: 'org-1', provider: 'anthropic' });
  const b = cardNoteKey({ name: 'alice@example.com', orgName: 'org-2', provider: 'anthropic' });
  const c = cardNoteKey({ name: 'alice@example.com', orgName: 'org-1', provider: 'codex' });
  assert.notEqual(a, b);
  assert.notEqual(a, c);
  assert.equal(a, cardNoteKey({ name: 'alice@example.com', orgName: 'org-1', provider: 'anthropic' }));
});

test('a backend account card draws its probed windows, not "quota unknown" (#530)', () => {
  const now = 1_000_000;
  // Per-window fractions draw one bar each, in Session/Weekly/Monthly order.
  assert.deepEqual(backendQuotaRows({
    label: 'Plan', text: '5h 40% · week 10%', utilization: 0.4, at: now,
    windows: { weekly: { utilization: 0.1, resetAt: now + 5000 }, fiveHour: { utilization: 0.4, resetAt: now + 100 }, monthly: { utilization: 0.2, resetAt: null } },
  }, now), {
    rows: [
      { label: 'Session', utilization: 0.4, resetAt: now + 100 },
      { label: 'Weekly', utilization: 0.1, resetAt: now + 5000 },
      { label: 'Monthly', utilization: 0.2, resetAt: null },
    ],
    text: null,
  });
  // A window past its reset predates it, so it describes nothing any more.
  assert.deepEqual(backendQuotaRows({
    label: 'Plan', text: 't', utilization: 0.9,
    windows: { fiveHour: { utilization: 0.9, resetAt: now - 1 }, weekly: { utilization: 0.3, resetAt: now + 1 } },
  }, now).rows.map(r => r.label), ['Weekly']);
  // One fraction and no windows: one bar under the reading's own label.
  assert.deepEqual(backendQuotaRows({ label: 'Plan', text: '50%', utilization: 0.5 }, now),
    { rows: [{ label: 'Plan', utilization: 0.5, resetAt: null }], text: null });
  // A balance has no fraction: its text is the line.
  assert.deepEqual(backendQuotaRows({ label: 'Balance', text: '$4.20', utilization: null }, now),
    { rows: [], text: 'Balance: $4.20' });
  assert.deepEqual(backendQuotaRows(null, now), { rows: [], text: null });
});

test('a renamed account shows its email under the name; one named by its email does not repeat it', () => {
  assert.equal(accountEmailLine({ name: 'work', email: 'me@example.com' }), 'me@example.com');
  assert.equal(accountEmailLine({ name: 'me@example.com', email: 'me@example.com' }), null);
  // Not yet known (an account added before emails were kept), or junk.
  assert.equal(accountEmailLine({ name: 'account-1', email: null }), null);
  assert.equal(accountEmailLine({ name: 'account-1' }), null);
  assert.equal(accountEmailLine({ name: 'account-1', email: 5 }), null);
});

test('the account row\'s email line runs inside the serialized bundle', () => {
  const script = inlineScripts(renderDashboardHtml()).at(-1);
  const bundle = script.slice(script.indexOf('var STARVED_MIN'), script.indexOf('function el('));
  const isolated = new Function(`${bundle}; return accountEmailLine;`)();
  assert.equal(isolated({ name: 'work', email: 'me@example.com' }), 'me@example.com');
  assert.match(script, /accountEmailLine\(a\)/, 'the accounts table calls it');
});

test('the status payload carries each account\'s email, null when none is stored', () => {
  const am = new AccountManager([
    { name: 'work', type: 'api_key', apiKey: 'sk-a', email: 'me@example.com' },
    { name: 'b', type: 'api_key', apiKey: 'sk-b' },
  ], 0.98);
  assert.deepEqual(am.getStatus().accounts.map(a => a.email), ['me@example.com', null]);
});

// ── Accounts page: signing in, removing, and telling the providers apart ──

test('each provider family has its own colour class, and backends share one', () => {
  assert.equal(providerTone('anthropic'), 'claude');
  assert.equal(providerTone('codex'), 'codex');
  assert.equal(providerTone('backend:api.deepseek.com'), 'backend');
});

test('only an OAuth login signed out upstream offers Sign in again, for its own provider', () => {
  assert.equal(needsSignIn({ type: 'oauth', provider: 'anthropic', status: 'error' }), 'claude');
  assert.equal(needsSignIn({ type: 'oauth', provider: 'codex', status: 'error' }), 'codex');
  assert.equal(needsSignIn({ type: 'oauth', provider: 'anthropic', status: 'active' }), null);
  assert.equal(needsSignIn({ type: 'apikey', provider: 'anthropic', status: 'error' }), null, 'a key is replaced, not signed in');
  assert.equal(needsSignIn({ type: 'oauth', status: 'error', backend: 'api.z.ai' }), null);
});

test('a page counts as on the proxy\'s machine only at a loopback address', () => {
  for (const h of ['localhost', '127.0.0.1', '[::1]', 'LOCALHOST']) assert.equal(isLoopbackHost(h), true, h);
  for (const h of ['100.64.0.7', 'proxy.lan', '', undefined]) assert.equal(isLoopbackHost(h), false, String(h));
});

test('a sign-in step is a JSON POST carrying the stored key', () => {
  const r = signInRequest('code', { id: 'x', code: 'c' }, 'tc-key');
  assert.equal(r.url, '/teamclaude/login/code');
  assert.equal(r.init.method, 'POST');
  assert.equal(r.init.headers['x-api-key'], 'tc-key');
  assert.deepEqual(JSON.parse(r.init.body), { id: 'x', code: 'c' });
});

test('Claude\'s loopback link is offered only to a page on the proxy\'s machine', () => {
  const start = { provider: 'claude', url: 'https://claude.ai/oauth/authorize?r=code-page', browserUrl: 'https://claude.ai/oauth/authorize?r=loopback', listening: true };
  const local = signInPlan(start, '127.0.0.1');
  assert.equal(local.href, start.browserUrl);
  assert.equal(local.auto, true);
  const remote = signInPlan(start, '100.64.0.7');
  assert.equal(remote.href, start.url, 'a browser elsewhere cannot reach the loopback listener');
  assert.equal(remote.auto, false);
  assert.match(remote.ask, /code/);
});

test('Codex always opens its one link, and asks for the localhost:1455 address unless it can finish by itself', () => {
  const start = { provider: 'codex', url: 'https://auth.openai.com/oauth/authorize?x=1', browserUrl: null, listening: true };
  assert.equal(signInPlan(start, 'localhost').auto, true);
  const remote = signInPlan(start, 'proxy.lan');
  assert.equal(remote.href, start.url);
  assert.equal(remote.auto, false);
  assert.match(remote.ask, /localhost:1455/);
  const taken = signInPlan({ ...start, listening: false, note: 'Port 1455 is in use' }, 'localhost');
  assert.equal(taken.auto, false, 'nothing listens, so the paste is the only way');
  assert.equal(taken.note, 'Port 1455 is in use');
});

test('a polled sign-in reads as the page says it', () => {
  assert.deepEqual(signInStatusOutcome({ ok: true, state: 'waiting' }, 'Claude'), { done: false, kind: '', text: 'Waiting for you to sign in…' });
  assert.equal(signInStatusOutcome({ ok: true, state: 'finishing' }, 'Claude').done, false);
  assert.deepEqual(signInStatusOutcome({ ok: true, state: 'succeeded', account: 'me@example.com', action: 'added' }, 'Codex'),
    { done: true, kind: 'ok', text: 'Added the Codex account as me@example.com' });
  assert.equal(signInStatusOutcome({ ok: true, state: 'succeeded', account: 'me@example.com', action: 'updated' }, 'Claude').text,
    'Signed in to Claude again as me@example.com');
  assert.deepEqual(signInStatusOutcome({ ok: true, state: 'failed', error: 'the provider answered HTTP 400' }, 'Claude'),
    { done: true, kind: 'error', text: 'Claude sign-in failed: the provider answered HTTP 400' });
  assert.equal(signInStatusOutcome({ ok: true, state: 'cancelled' }, 'Claude').kind, 'warn');
  assert.equal(signInStatusOutcome({ ok: true, state: 'unknown' }, 'Claude').done, true);
  assert.equal(signInStatusOutcome({ ok: false, error: 'a client key cannot sign accounts in' }, 'Claude').kind, 'error');
});

test('Remove names the card\'s provider and org, so a namesake is never the one removed', () => {
  const r = removeRequest({ name: 'me@example.com', provider: 'codex', orgName: 'Acme' }, null);
  assert.equal(r.url, '/teamclaude/remove');
  assert.deepEqual(JSON.parse(r.init.body), { account: 'me@example.com', provider: 'codex', org: 'Acme' });
  assert.deepEqual(JSON.parse(removeRequest({ name: 'k' }, null).init.body), { account: 'k' });
  assert.equal(removeOutcome({ ok: true, name: 'me@example.com' }).kind, 'ok');
  assert.match(removeOutcome({ ok: true, name: 'me@example.com' }).text, /no longer holds its sign-in/);
  assert.deepEqual(removeOutcome({ ok: false, error: 'no such account "x"' }), { kind: 'error', text: 'remove failed: no such account "x"' });
});

test('Sign in to Codex starts the flow, shows the link, and a pasted address finishes it', async () => {
  const page = bootPage({ autoAnswer: EMPTY_LOG_FOR_SIGN_IN });
  await page.answer(200, { accounts: [] });
  assert.equal(page.labelled('Sign in'), 1, 'one button opens the popup');
  assert.deepEqual(page.requests, [], 'and the page asks for no provider list until it is pressed');
  await signInVia(page, 'Codex');
  const start = page.requests[0];
  assert.equal(start.url, '/teamclaude/login/start');
  assert.deepEqual(JSON.parse(start.init.body), { provider: 'codex' });
  await page.answer(200, { ok: true, id: 'abc', provider: 'codex', url: 'https://auth.openai.com/oauth/authorize?x=1', browserUrl: null, listening: true, note: null });
  const open = page.findLast(e => e.textContent === 'Open sign-in page');
  assert.equal(open.href, 'https://auth.openai.com/oauth/authorize?x=1');
  assert.equal(open.target, '_blank');
  assert.equal(open.rel, 'noopener noreferrer');

  const paste = page.findLast(e => typeof e.placeholder === 'string' && e.placeholder.startsWith('http://localhost:1455'));
  paste.value = 'http://localhost:1455/auth/callback?code=c&state=s';
  page.click('Finish sign-in');
  const code = page.requests[0];
  assert.equal(code.url, '/teamclaude/login/code');
  assert.deepEqual(JSON.parse(code.init.body), { id: 'abc', code: 'http://localhost:1455/auth/callback?code=c&state=s' });
  await page.answer(200, { ok: true });
  // Accepted: the page asks at once rather than waiting out the poll interval.
  assert.equal(page.requests[0].url, '/teamclaude/login/status');
  await page.answer(200, { ok: true, state: 'succeeded', provider: 'codex', account: 'me@example.com', action: 'added' });
  assert.match(page.byId('note').textContent, /Added the Codex account as m…@…c76xdy$/);
  assert.equal(page.byId('signIn').style.display, 'none', 'the panel closes');
  assert.equal(page.requests[0].url, '/teamclaude/status', 'and the accounts list is read again');
});

test('a paste the server refuses is shown in the panel, which keeps waiting', async () => {
  const page = bootPage({ autoAnswer: EMPTY_LOG_FOR_SIGN_IN });
  await page.answer(200, { accounts: [] });
  await signInVia(page, 'Claude');
  await page.answer(200, { ok: true, id: 'abc', provider: 'claude', url: 'https://claude.ai/x', browserUrl: 'http://localhost:9/x', listening: true });
  page.findLast(e => e.placeholder === 'Paste the code here').value = 'stale#state';
  page.click('Finish sign-in');
  await page.answer(400, { ok: false, error: 'OAuth state mismatch: that code is from a different sign-in attempt.' });
  assert.ok(page.findLast(e => /state mismatch/.test(e.textContent)), 'the reason is on the panel');
  assert.notEqual(page.byId('signIn').style.display, 'none');
  assert.equal(page.requests.length, 0, 'nothing else was sent');
});

test('a double-click on Remove does not remove', async () => {
  const page = bootPage();
  await page.answer(200, { accounts: [{ name: 'a', provider: 'anthropic', type: 'apikey', quota: {} }, { name: 'b', provider: 'anthropic', type: 'apikey', quota: {} }] });
  page.click('Remove');
  page.click('Confirm remove');
  assert.equal(page.requests.length, 0, 'the second click of a double-click is ignored');
});

test('Remove asks for a second click, then sends the card\'s provider', async () => {
  const page = bootPage();
  await page.answer(200, {
    accounts: [
      { name: 'me@example.com', provider: 'anthropic', type: 'apikey', quota: {} },
      { name: 'me@example.com', provider: 'codex', type: 'oauth', quota: {} },
    ],
  });
  assert.equal(page.labelled('Remove'), 2);
  const removes = [];
  // The Codex row's Remove: the second one built.
  page.findLast(e => e.textContent === 'Remove' && e.listens('click')).fire('click');
  assert.equal(page.requests.length, 0, 'the first click only arms it');
  removes.push(page.findLast(e => e.textContent === 'Confirm remove'));
  assert.ok(removes[0], 'the button now asks to confirm');
  // Confirmed only after the double-click window: the page reads the clock,
  // so the test moves it rather than waiting.
  const realNow = Date.now;
  Date.now = () => realNow() + 1000;
  try {
    removes[0].fire('click');
  } finally {
    Date.now = realNow;
  }
  const req = page.requests[0];
  assert.equal(req.url, '/teamclaude/remove');
  assert.deepEqual(JSON.parse(req.init.body), { account: 'me@example.com', provider: 'codex' });
  await page.answer(200, { ok: true, name: 'me@example.com', provider: 'codex' });
  assert.match(page.byId('note').textContent, /Removed m…@…c76xdy\./);
});

test('the Accounts page tells Claude and Codex apart by tab and by card colour', async () => {
  const page = bootPage();
  await page.answer(200, {
    accounts: [
      { name: 'claude-one', provider: 'anthropic', quota: {} },
      { name: 'codex-one', provider: 'codex', quota: {} },
    ],
  });
  assert.ok(page.findLast(e => e.className === 'acard claude'), 'the Claude card wears the Claude colour');
  assert.ok(page.findLast(e => e.className === 'acard codex'), 'and the Codex one its own');
  assert.equal(page.findLast(e => e.className === 'ovbadge codex').textContent, 'Codex');
  // The fake DOM keeps no tree: the Accounts tabs are told from the Quota
  // page's by being built after them.
  page.findLast(e => e.textContent === 'Codex' && e.listens('click')).fire('click');
  assert.equal(page.findLast(e => /^tab\b/.test(e.className) && e.textContent === 'Codex').className, 'tab sel');
  assert.ok(page.findLast(e => e.textContent === 'codex-one' && e.className === 'acname'));
  assert.equal(page.findLast(e => e.className === 'acname').textContent, 'codex-one', 'only the Codex card is drawn');
});

test('an account signed out upstream offers Sign in again for its own provider', async () => {
  const page = bootPage({ autoAnswer: EMPTY_LOG_FOR_SIGN_IN });
  await page.answer(200, { accounts: [{ name: 'work', email: 'me@example.com', provider: 'anthropic', type: 'oauth', status: 'error', quota: {} }] });
  page.click('Sign in again');
  assert.deepEqual(JSON.parse(page.requests[0].init.body), { provider: 'claude', account: 'work' });
  await page.answer(200, { ok: true, id: 'abc', provider: 'claude', url: 'https://claude.ai/x', browserUrl: null, listening: true });
  assert.ok(page.findLast(e => e.textContent === 'Open the sign-in page and sign in as m…@…c76xdy.'), 'the panel says which login to use');
});

test('a client key sees neither the sign-in buttons nor Remove', async () => {
  const page = bootPage();
  await page.answer(200, { caller: callerView('ci'), accounts: [{ name: 'a', provider: 'anthropic', type: 'oauth', status: 'error', quota: {} }] });
  assert.equal(page.labelled('Sign in'), 0);
  assert.equal(page.labelled('Coding agents'), 0);
  assert.ok(!page.built.some(e => e.className === 'ptile'), 'and no provider tile');
  assert.equal(page.labelled('Remove'), 0);
  assert.equal(page.labelled('Sign in again'), 0);
  assert.equal(page.byId('addBar').style.display, 'none');
});

test('a signed-out account that reads its sign-in from a file is sent to the tool that owns the file', () => {
  const claude = { type: 'oauth', provider: 'anthropic', status: 'error', credentialsFromFile: true };
  assert.equal(needsSignIn(claude), null, 'a sign-in here would be stored and never used');
  assert.match(fileSignInHint(claude), /Claude Code \(claude \/login\).*Reload config/);
  assert.match(fileSignInHint({ ...claude, provider: 'codex' }), /Codex CLI \(codex login\)/);
  assert.equal(fileSignInHint({ ...claude, status: 'active' }), null);
  assert.equal(fileSignInHint({ ...claude, credentialsFromFile: false }), null);
});

test('a sign-in that landed on a file-backed account says it did not take, rather than claiming success', () => {
  const out = signInStatusOutcome({ ok: true, state: 'succeeded', account: 'me@example.com', action: 'updated', fileBacked: true }, 'Claude');
  assert.equal(out.done, true);
  assert.equal(out.kind, 'warn');
  assert.match(out.text, /credentials file.*Claude Code/);
});

test('the only account can be removed like any other', async () => {
  const page = bootPage();
  await page.answer(200, { accounts: [{ name: 'a', provider: 'anthropic', type: 'apikey', quota: {} }] });
  const lone = page.findLast(e => e.textContent === 'Remove');
  assert.equal(lone.disabled, false);
  assert.match(lone.title, /Sign a out of TeamClaude/);
});

test('with no accounts the overview points at the sign-in on the Accounts page', async () => {
  const page = bootPage();
  await page.answer(200, { accounts: [] });
  assert.ok(page.findLast(e => /No accounts yet\. Sign one in on the Accounts page/.test(e.textContent)));
});

test('a file-backed account in error shows where to sign in, and no Sign in again', async () => {
  const page = bootPage();
  await page.answer(200, { accounts: [
    { name: 'a', provider: 'anthropic', type: 'oauth', status: 'error', credentialsFromFile: true, quota: {} },
    { name: 'b', provider: 'anthropic', type: 'apikey', quota: {} },
  ] });
  assert.equal(page.labelled('Sign in again'), 0);
  assert.ok(page.findLast(e => /credentials file/.test(e.textContent)));
});

test('status says whether an account reads its sign-in from a file, and never which file', () => {
  const am = new AccountManager([
    { name: 'filed', type: 'oauth', importFrom: '/tmp/demo-creds.json', accessToken: 't', refreshToken: 'r', expiresAt: 4102444800000 },
    { name: 'inline', type: 'oauth', accessToken: 't2', refreshToken: 'r2', expiresAt: 4102444800000 },
  ], 0.98);
  const [filed, inline] = am.getStatus().accounts;
  assert.equal(filed.credentialsFromFile, true);
  assert.equal(inline.credentialsFromFile, false);
  assert.doesNotMatch(JSON.stringify(am.getStatus()), /demo-creds/);
});

// A panel with a Codex sign-in the server has started, id 'abc'.
async function pageWithSignIn() {
  const page = bootPage({ autoAnswer: EMPTY_LOG_FOR_SIGN_IN });
  await page.answer(200, { accounts: [] });
  await signInVia(page, 'Codex');
  await page.answer(200, { ok: true, id: 'abc', provider: 'codex', url: 'https://auth.openai.com/oauth/authorize?x=1', browserUrl: null, listening: true });
  return page;
}

test('Cancel on a sign-in whose code has arrived keeps the panel and follows it to the end', async () => {
  const page = await pageWithSignIn();
  page.click('Cancel');
  assert.equal(page.requests[0].url, '/teamclaude/login/cancel');
  await page.answer(200, { ok: true, cancelled: false });
  assert.notEqual(page.byId('signIn').style.display, 'none', 'the panel stays');
  assert.ok(page.findLast(e => /can no longer be cancelled/.test(e.textContent)), 'and says why');
  const status = page.requests[0];
  assert.equal(status.url, '/teamclaude/login/status');
  assert.deepEqual(JSON.parse(status.init.body), { id: 'abc' }, 'still asking about the same sign-in');
  await page.answer(200, { ok: true, state: 'succeeded', provider: 'codex', account: 'me@example.com', action: 'added' });
  assert.match(page.byId('note').textContent, /Added the Codex account as m…@…c76xdy$/);
});

test('Cancel the server honours closes the panel', async () => {
  const page = await pageWithSignIn();
  page.click('Cancel');
  await page.answer(200, { ok: true, cancelled: true });
  assert.equal(page.byId('signIn').style.display, 'none');
});

test('a new sign-in the server refuses leaves the one under way on the panel', async () => {
  const page = await pageWithSignIn();
  await signInVia(page, 'Claude');
  assert.deepEqual(JSON.parse(page.requests[0].init.body), { provider: 'claude' });
  await page.answer(400, { ok: false, error: 'the last sign-in is still finishing; it shows in the list in a moment' });
  assert.ok(page.findLast(e => /still finishing/.test(e.textContent)), 'the refusal is on the panel');
  assert.ok(page.findLast(e => e.textContent === 'Sign in to Codex' && e.className === 'sp'), 'which is still the Codex one');
  assert.ok(page.findLast(e => e.textContent === 'Open sign-in page'), 'with its link');
});

test('client key requests post the name to the step, with the page\'s own key', () => {
  const r = clientKeyRequest('create', 'laptop', 'tc-operator');
  assert.equal(r.url, '/teamclaude/client-keys/create');
  assert.equal(r.init.method, 'POST');
  assert.equal(r.init.headers['x-api-key'], 'tc-operator');
  assert.deepEqual(JSON.parse(r.init.body), { name: 'laptop' });
  assert.equal(clientKeyRequest('revoke', 'ci', null).url, '/teamclaude/client-keys/revoke');
  assert.equal(clientKeyRequest('revoke', 'ci', null).init.headers['x-api-key'], '');
  assert.equal(clientKeyRequest('show', 'ci', null).url, '/teamclaude/client-keys/show');
});

test('client key outcomes say what happened, and a first key warns', () => {
  assert.deepEqual(clientKeyOutcome({ ok: true, name: 'laptop', key: 'tc-x', firstKey: false }, 'create'), { kind: 'ok', text: 'Created laptop.' });
  const first = clientKeyOutcome({ ok: true, name: 'laptop', key: 'tc-x', firstKey: true }, 'create');
  assert.equal(first.kind, 'warn');
  assert.match(first.text, /other machines now need a key/);
  assert.match(clientKeyOutcome({ ok: true, name: 'ci', removed: 1 }, 'revoke').text, /^Revoked ci\./);
  assert.deepEqual(clientKeyOutcome({ ok: false, error: 'a client key named "ci" already exists' }, 'create'),
    { kind: 'error', text: 'could not create the key: a client key named "ci" already exists' });
  assert.equal(clientKeyOutcome(null, 'revoke').text, 'could not revoke the key');
  assert.deepEqual(clientKeyOutcome({ ok: true, name: 'ci', key: 'tc-x' }, 'show'), { kind: 'ok', text: '' });
  assert.equal(clientKeyOutcome({ ok: false, error: 'no client key is named "ci"' }, 'show').text, 'could not read the key: no client key is named "ci"');
});

test('the setup text points Claude Code and Codex at this proxy with the new key', () => {
  const setup = clientKeySetup('http://100.64.0.2:3456', 'tc-abc');
  assert.equal(setup.claude, 'export ANTHROPIC_BASE_URL=http://100.64.0.2:3456\nexport ANTHROPIC_API_KEY=tc-abc');
  assert.match(setup.codex, /^model_provider = "teamclaude"$/m);
  assert.match(setup.codex, /^base_url = "http:\/\/100\.64\.0\.2:3456\/backend-api\/codex"$/m);
  assert.match(setup.codex, /^http_headers = \{ "x-api-key" = "tc-abc" \}$/m);
  // No local address from the proxy: no Grok line, never the page's origin.
  assert.equal(setup.grok, null);
});

test('Grok Build is pointed at the loopback address the proxy reports, never the page\'s, and gets no key', () => {
  // The page is open over Tailscale; Grok Build can only use the loopback exemption.
  const setup = clientKeySetup('http://100.64.0.2:3456', 'tc-abc', 'http://127.0.0.1:3456/grok/v1');
  assert.equal(setup.grok, 'export GROK_CLI_CHAT_PROXY_BASE_URL=http://127.0.0.1:3456/grok/v1');
  assert.doesNotMatch(setup.grok, /tc-abc|100\.64/);
  assert.equal(clientKeySetup('http://127.0.0.1:3456', 'tc-abc', null).grok, null, 'the proxy has no keyless route');
  assert.equal(clientKeySetup('http://127.0.0.1:3456', 'tc-abc', undefined).grok, null, 'an older proxy says nothing');
});

// Show details returns hand-written keys too, so the snippets must survive any key.
test('the setup text quotes a hand-written key for the shell and for TOML', () => {
  const setup = clientKeySetup('http://127.0.0.1:3456', `a$B 'c"\\`);
  assert.equal(setup.claude.split('\n')[1], `export ANTHROPIC_API_KEY='a$B '\\''c"\\'`);
  assert.match(setup.codex, /^http_headers = \{ "x-api-key" = "a\$B 'c\\"\\\\" \}$/m);
});

test('a key test passes only when the server names the key\'s client', () => {
  assert.equal(clientKeyCheckOutcome(200, { caller: { kind: 'client', client: 'laptop' } }, 'laptop').kind, 'ok');
  // A loopback browser is admitted without a key: a 200 as the operator proves nothing.
  assert.equal(clientKeyCheckOutcome(200, { caller: { kind: 'operator', client: null } }, 'laptop').kind, 'error');
  assert.equal(clientKeyCheckOutcome(200, { caller: { kind: 'client', client: 'other' } }, 'laptop').kind, 'error');
  assert.deepEqual(clientKeyCheckOutcome(401, null, 'laptop'), { kind: 'error', text: 'The proxy refused the key.' });
  assert.match(clientKeyCheckOutcome(500, null, 'laptop').text, /status 500/);
});

test('the Clients page carries the client key form, kept to the operator', () => {
  const html = renderDashboardHtml();
  assert.ok(html.includes('id="ckForm"') && html.includes('id="ckName"') && html.includes('id="ckCreate"'));
  assert.ok(html.includes("callerCan(s.caller, '/teamclaude/client-keys/create')"), 'hidden for a caller that would be refused');
  assert.ok(callerView('ci').refused.includes('/teamclaude/client-keys/create'));
  assert.ok(callerView('ci').refused.includes('/teamclaude/client-keys/revoke'));
});

// The proxy's first key closes the gate this page came in through. Its next
// poll would be refused and the key box would cover the one-time key panel
// before the key was copied, so polling waits for Done.
test('creating the proxy\'s first key from a key-less page keeps the key on screen until Done', async () => {
  const page = bootPage();
  await page.answer(200, { accounts: [], clientKeys: [], caller: { kind: 'operator', client: null, refused: [] } });
  page.byId('ckName').value = 'laptop';
  page.byId('ckForm').fire('submit', { preventDefault() {} });
  assert.equal(page.requests.length, 1);
  assert.equal(page.requests[0].url, '/teamclaude/client-keys/create');
  await page.answer(200, { ok: true, name: 'laptop', key: 'tc-new', firstKey: true });

  assert.equal(page.requests.length, 0, 'no status poll while the new key is on screen');
  assert.equal(page.byId('ckIssued').style.display, '');
  assert.notEqual(page.byId('keybox').style.display, 'block');
  assert.ok(!page.findLast(e => String(e.value).includes('tc-new')), 'no field exposes the key');
  assert.ok(page.findLast(e => /Copy the key before you press Done/.test(e.textContent)), 'the page says what happens next');

  page.click('Done');
  assert.equal(page.requests.length, 1, 'Done resumes polling');
  assert.equal(page.requests[0].url, '/teamclaude/status');
  await page.answer(401);
  assert.equal(page.byId('keybox').style.display, 'block');
});

test('a key created by a page that already holds one keeps polling', async () => {
  const page = bootPage({ storedKey: 'tc-operator' });
  await page.answer(200, { accounts: [], clientKeys: [], caller: { kind: 'operator', client: null, refused: [] } });
  page.byId('ckName').value = 'laptop';
  page.byId('ckForm').fire('submit', { preventDefault() {} });
  await page.answer(200, { ok: true, name: 'laptop', key: 'tc-new', firstKey: false });
  assert.equal(page.requests.length, 1);
  assert.equal(page.requests[0].url, '/teamclaude/status');
  assert.equal(page.requests[0].init.headers['x-api-key'], 'tc-operator');
});

// Show details reopens the setup panel for a key whose create panel is long gone.
test('Show details reads a key back into the setup panel, and Hide details closes it', async () => {
  const page = bootPage({ storedKey: 'tc-operator' });
  const status = { accounts: [], clientKeys: ['laptop'], caller: { kind: 'operator', client: null, refused: [] } };
  await page.answer(200, status);
  page.click('Show details');
  assert.equal(page.requests.length, 1);
  assert.equal(page.requests[0].url, '/teamclaude/client-keys/show');
  assert.deepEqual(JSON.parse(page.requests[0].init.body), { name: 'laptop' });
  assert.equal(page.requests[0].init.headers['x-api-key'], 'tc-operator');
  await page.answer(200, { ok: true, name: 'laptop', key: 'tc-old' });

  assert.equal(page.byId('ckIssued').style.display, '');
  assert.ok(!page.findLast(e => String(e.value).includes('tc-old')), 'no field exposes the key');
  assert.ok(page.findLast(e => typeof e.value === 'string' && e.value.includes('ANTHROPIC_API_KEY=')), 'with the Claude Code setup');
  assert.ok(page.findLast(e => /Copy includes the full key/.test(e.textContent)));
  assert.equal(page.byId('ckStatus').style.display, 'none', 'no status line repeats the panel');

  page.click('Hide details');
  assert.equal(page.byId('ckIssued').style.display, 'none');
  assert.ok(page.findLast(e => e.textContent === 'Show details'), 'the row offers it again');
});

test('a key Show details cannot read leaves the panel shut and says why', async () => {
  const page = bootPage({ storedKey: 'tc-operator' });
  await page.answer(200, { accounts: [], clientKeys: ['laptop'], caller: { kind: 'operator', client: null, refused: [] } });
  page.click('Show details');
  await page.answer(400, { ok: false, error: 'no client key is named "laptop"' });
  assert.notEqual(page.byId('ckIssued').style.display, '', 'the panel never opened');
  assert.match(page.byId('ckStatus').textContent, /could not read the key: no client key is named "laptop"/);
});

test('logEventClient names the client key and the program that sent a request', () => {
  assert.equal(logEventClient({ client: 'laptop', agent: 'claude-cli/2.1.3' }), 'laptop · claude-cli/2.1.3');
  assert.equal(logEventClient({ agent: 'codex_cli_rs/0.46.0' }), 'codex_cli_rs/0.46.0');
  assert.equal(logEventClient({ kind: 'signin' }), '');
});

test('a page showing a linked instance asks it through the relay, and this machine for the picker', async () => {
  const page = bootPage({ storedInstance: 'my server' });
  // This machine first: it proves the key and lists what there is to pick.
  assert.equal(page.requests[0].url, '/teamclaude/peers');
  await page.answer(200, { peers: [{ name: 'my server', url: 'http://100.64.0.2:3456', state: 'online' }] });
  assert.equal(page.requests[0].url, '/teamclaude/peers/my%20server/status');
  await page.answer(200, { accounts: [] });
  assert.equal(page.byId('instances').style.display, '');
  assert.equal(page.byId('instanceNote').style.display, '');
  assert.match(page.byId('instanceText').textContent, /my server \(http:\/\/100\.64\.0\.2:3456\)/);

  // Controls go to the instance shown too.
  page.byId('reload').fire('click');
  assert.equal(page.requests[0].url, '/teamclaude/peers/my%20server/reload');
});

test('a page on this machine hides the picker until a peer is configured', async () => {
  const page = bootPage();
  assert.equal(page.requests[0].url, '/teamclaude/status');
  await page.answer(200, { accounts: [], peers: [] });
  assert.equal(page.byId('instances').style.display, 'none');
  page.poll();
  await page.answer(200, { accounts: [], peers: [{ name: 'desktop', url: 'http://100.64.0.1:3456', state: 'offline' }] });
  assert.equal(page.byId('instances').style.display, '');
  assert.equal(page.byId('instanceNote').style.display, 'none');
  assert.equal(page.requests.length, 0, 'the picker came with the status read');
});

test('the picker calls this machine by its instance name, and the way back names it too', async () => {
  const page = bootPage();
  await page.answer(200, { accounts: [], peers: [{ name: 'desktop', url: 'http://100.64.0.1:3456', state: 'online' }], instance: { name: 'hermes', host: 'hermes-box', custom: true } });
  assert.ok(page.labelled('hermes') >= 1, 'the option for this machine says hermes');
  assert.equal(page.labelled('This machine'), 0);
  assert.equal(page.byId('instanceBack').textContent, 'Back to hermes');
});

test('a linked instance shown names the machine it is reached through', async () => {
  const page = bootPage({ storedInstance: 'desktop' });
  assert.equal(page.requests[0].url, '/teamclaude/peers');
  await page.answer(200, { self: { name: 'hermes' }, peers: [{ name: 'desktop', url: 'http://100.64.0.1:3456', state: 'online' }] });
  assert.match(page.byId('instanceText').textContent, /^Showing desktop .*, reached through hermes\.$/);
  assert.equal(page.byId('instanceBack').textContent, 'Back to hermes');
});

test('a proxy too old to name itself is still This machine in the picker', async () => {
  const page = bootPage();
  await page.answer(200, { accounts: [], peers: [{ name: 'desktop', url: 'http://100.64.0.1:3456', state: 'online' }] });
  assert.ok(page.labelled('This machine') >= 1);
  assert.equal(page.byId('instanceBack').textContent, 'Back to this machine');
  assert.equal(page.byId('nameRow').style.display, 'none', 'and has no Instance name row to offer');
});

test('the Instance name row shows the name set, offers the host name, and saves what is typed', async () => {
  const page = bootPage({ storedKey: 'tc-operator' });
  await page.answer(200, { accounts: [], instance: { name: 'hermes-box', host: 'hermes-box', custom: false } });
  assert.equal(page.byId('nameRow').style.display, '');
  assert.equal(page.byId('nameVal').value, '', 'the host name is a placeholder, not a saved name');
  assert.equal(page.byId('nameVal').placeholder, 'hermes-box');

  page.byId('nameVal').value = '  hermes ';
  page.byId('nameSet').fire('click');
  assert.equal(page.requests[0].url, '/teamclaude/instance-name');
  assert.deepEqual(JSON.parse(page.requests[0].init.body), { name: 'hermes' });
  assert.equal(page.requests[0].init.headers['x-api-key'], 'tc-operator');
  await page.answer(200, { ok: true, name: 'hermes', host: 'hermes-box', custom: true });
  assert.match(page.byId('note').textContent, /this instance is now called hermes/);
  assert.equal(page.byId('nameVal').value, 'hermes');
  assert.equal(page.requests[0].url, '/teamclaude/status', 'and the page reads the new name back');
});

test('a linked instance that is down never hides the way back, even across a key prompt', async () => {
  const page = bootPage({ storedInstance: 'server' });
  await page.answer(401, {});
  assert.equal(page.byId('keybox').style.display, 'block');
  assert.equal(page.requests[0].url, '/teamclaude/auth/methods');
  await page.answer(200, { password: false });
  assert.equal(page.byId('pwForm').style.display, 'none', 'no password set: the key field alone');
  page.byId('key').value = 'tc-local';
  page.byId('go').fire('click');
  assert.equal(page.requests[0].url, '/teamclaude/peers');
  await page.answer(200, { peers: [{ name: 'server', url: 'http://100.64.0.2:3456', state: 'offline' }] });
  await page.answer(502, { ok: false, unreachable: true, error: 'server is unreachable (connect ECONNREFUSED)' });
  assert.equal(page.byId('keybox').style.display, 'none');
  assert.equal(page.byId('app').style.display, '');
  assert.equal(page.byId('instances').style.display, '');
  assert.equal(page.byId('instanceNote').style.display, '');
  assert.match(page.byId('err').textContent, /server is unreachable/);
  assert.equal(page.store.get('teamclaude-dashboard-key'), 'tc-local', 'the local key was never at fault');
});

test('the key box offers a password sign-in when the proxy has one, and keeps the key it is answered with', async () => {
  const page = bootPage();
  await page.answer(401, {});
  assert.equal(page.requests[0].url, '/teamclaude/auth/methods');
  await page.answer(200, { password: true });
  assert.equal(page.byId('pwForm').style.display, '');
  assert.equal(page.byId('keySub').style.display, 'none');

  page.byId('pwUser').value = ' me ';
  page.byId('pwPass').value = 'long enough';
  page.byId('pwForm').fire('submit', { preventDefault() {} });
  assert.equal(page.requests[0].url, '/teamclaude/auth/login');
  assert.deepEqual(JSON.parse(page.requests[0].init.body), { username: 'me', password: 'long enough' });
  assert.equal(page.requests[0].init.headers['x-api-key'], undefined, 'no key to send yet');
  await page.answer(401, { ok: false, error: 'wrong username or password' });
  assert.match(page.byId('pwErr').textContent, /Wrong username or password/);
  assert.equal(page.store.has('teamclaude-dashboard-key'), false);

  page.byId('pwForm').fire('submit', { preventDefault() {} });
  await page.answer(200, { ok: true, key: 'tc-from-password' });
  assert.equal(page.store.get('teamclaude-dashboard-key'), 'tc-from-password');
  assert.equal(page.byId('pwPass').value, '', 'the password is not left in the field');
  assert.equal(page.requests[0].url, '/teamclaude/status');
  assert.equal(page.requests[0].init.headers['x-api-key'], 'tc-from-password');
});

test('at a host name the proxy does not take a sign-in at, the key box says to use its address', async () => {
  const page = bootPage();
  await page.answer(401, {});
  await page.answer(200, { password: false, hostRefused: true });
  assert.equal(page.byId('pwForm').style.display, 'none');
  assert.equal(page.byId('pwHere').style.display, '');
});

test('the Dashboard password row saves a username and password with the key, and turns it off', async () => {
  const page = bootPage({ storedKey: 'tc-operator' });
  await page.answer(200, { accounts: [], caller: { kind: 'operator', client: null, refused: [] }, dashboardLogin: null });
  assert.equal(page.byId('pwRow').style.display, '');
  assert.equal(page.byId('pwOff').style.display, 'none', 'nothing to turn off yet');
  page.byId('pwSetUser').value = 'me';
  page.byId('pwSetPass').value = 'long enough';
  page.byId('pwSetForm').fire('submit', { preventDefault() {} });
  assert.equal(page.requests[0].url, '/teamclaude/dashboard-login');
  assert.deepEqual(JSON.parse(page.requests[0].init.body), { username: 'me', password: 'long enough' });
  assert.equal(page.requests[0].init.headers['x-api-key'], 'tc-operator');
  await page.answer(200, { ok: true, username: 'me' });
  assert.match(page.byId('note').textContent, /dashboard password set for me/);
  assert.equal(page.byId('pwSetPass').value, '');
  await page.answer(200, { accounts: [], caller: { kind: 'operator', client: null, refused: [] }, dashboardLogin: 'me' });
  assert.equal(page.byId('pwOff').style.display, '');
  assert.match(page.byId('pwTag').textContent, /On for me/);

  page.byId('pwOff').fire('click');
  assert.deepEqual(JSON.parse(page.requests[0].init.body), { username: '', password: '' });
});

test('a client key sees no Dashboard password row', async () => {
  const page = bootPage({ storedKey: 'tc-client' });
  await page.answer(200, { accounts: [], caller: { kind: 'client', client: 'ci', refused: ['/teamclaude/dashboard-login'] } });
  assert.equal(page.byId('pwRow').style.display, 'none');
});

test('a client key with a linked instance still picked goes back to this machine and keeps its key', async () => {
  const page = bootPage({ storedKey: 'tc-client', storedInstance: 'server' });
  await page.answer(403, { ok: false, error: 'a client key cannot reach linked instances' });
  assert.equal(page.store.has('teamclaude-dashboard-instance'), false);
  assert.equal(page.store.get('teamclaude-dashboard-key'), 'tc-client');
  page.poll();
  assert.equal(page.requests[0].url, '/teamclaude/status');
});

test('a picked name that is gone from the config is never asked for', async () => {
  const page = bootPage({ storedInstance: '..' });
  await page.answer(200, { peers: [{ name: 'server', url: 'http://h:1', state: 'online' }] });
  assert.equal(page.store.has('teamclaude-dashboard-instance'), false);
  assert.equal(page.requests.length, 0, 'nothing went out under the stale name');
});

test('a linked instance at a loopback address still signs in the remote way', async () => {
  const page = bootPage({ storedInstance: 'tunnel', autoAnswer: EMPTY_LOG_FOR_SIGN_IN });
  await page.answer(200, { peers: [{ name: 'tunnel', url: 'http://127.0.0.1:9999', state: 'online' }] });
  await page.answer(200, { accounts: [] });
  await signInVia(page, 'Claude', { prefix: '/teamclaude/peers/tunnel' });
  assert.equal(page.requests[0].url, '/teamclaude/peers/tunnel/login/start');
  await page.answer(200, { ok: true, id: 'abc', provider: 'claude', url: 'https://claude.ai/x?r=code-page', browserUrl: 'http://localhost:9/x', listening: true });
  // The callback listener is on the linked machine, so the code page it is.
  assert.equal(page.findLast(e => e.textContent === 'Open sign-in page').href, 'https://claude.ai/x?r=code-page');
  assert.ok(page.findLast(e => e.placeholder === 'Paste the code here'));
});

test('a page opened on Logs with a linked instance picked relays nothing before this machine allows it', async () => {
  // The page reads its tab from the address; this one opens on Logs.
  globalThis.location = { hash: '#logs', hostname: '', origin: '', reload() {} };
  try {
    const page = bootPage({ storedKey: 'tc-client', storedInstance: 'server' });
    assert.deepEqual(page.requests.map(r => r.url), ['/teamclaude/peers']);
    await page.answer(403, { ok: false, error: 'a client key cannot reach linked instances' });
    assert.equal(page.store.get('teamclaude-dashboard-key'), 'tc-client', 'the valid key is kept');
    assert.equal(page.store.has('teamclaude-dashboard-instance'), false);
    assert.equal(page.requests.length, 0);
  } finally {
    delete globalThis.location;
  }
});

// The Linked instances card on Settings.

test('peerLinkRequest posts each step to its own route with the page key', () => {
  const r = peerLinkRequest('add', { name: 'desk', url: 'http://h:1', apiKey: 'k' }, 'tc-op');
  assert.equal(r.url, '/teamclaude/peer-links/add');
  assert.equal(r.init.method, 'POST');
  assert.equal(r.init.headers['x-api-key'], 'tc-op');
  assert.deepEqual(JSON.parse(r.init.body), { name: 'desk', url: 'http://h:1', apiKey: 'k' });
  assert.equal(peerLinkRequest('key', null, null).init.body, '{}');
  assert.equal(peerLinkRequest('key', null, null).init.headers['x-api-key'], '');
});

test('peerLinkOutcome says when a link went one way only', () => {
  assert.deepEqual(peerLinkOutcome({ ok: true, name: 'desk', linkBack: { ok: true } }, 'add'),
    { kind: 'ok', text: 'Linked desk both ways: each dashboard now shows the other in the Instance picker.' });
  assert.deepEqual(peerLinkOutcome({ ok: true, name: 'desk', linkBack: { ok: false, error: 'desk refused the key' } }, 'add'),
    { kind: 'warn', text: 'Linked desk, but it did not link back: desk refused the key.' });
  assert.equal(peerLinkOutcome({ ok: true, name: 'desk' }, 'add').kind, 'ok');
  assert.match(peerLinkOutcome({ ok: true, name: 'desk' }, 'remove').text, /^Removed desk\. If it lists this machine too/);
  assert.deepEqual(peerLinkOutcome({ ok: false, error: 'an instance named "desk" is already linked' }, 'add'),
    { kind: 'error', text: 'could not link the instance: an instance named "desk" is already linked' });
  assert.equal(peerLinkOutcome(null, 'remove').text, 'could not remove the link');
});

test('peerLinkOutcome names the instances the join linked across, and the ones it could not', () => {
  const both = 'Linked hub both ways: each dashboard now shows the other in the Instance picker.';
  assert.deepEqual(peerLinkOutcome({ ok: true, name: 'hub', linkBack: { ok: true }, mesh: { linked: [], skipped: [] } }, 'add'),
    { kind: 'ok', text: both });
  // Both directions of a pair read as one; a pair linked one way only keeps its arrow.
  assert.deepEqual(peerLinkOutcome({ ok: true, name: 'hub', linkBack: { ok: true }, mesh: {
    linked: [{ from: 'desk', to: 'server' }, { from: 'server', to: 'desk' }, { from: 'laptop', to: 'hub' }],
    skipped: [],
  } }, 'add'), { kind: 'ok', text: both + ' Also linked the instances they already listed: desk ↔ server, laptop → hub.' });
  assert.deepEqual(peerLinkOutcome({ ok: true, name: 'hub', linkBack: { ok: true }, mesh: {
    linked: [{ from: 'desk', to: 'server' }],
    skipped: [{ from: 'server', to: 'desk', error: 'desk is offline from server' }],
  } }, 'add'), { kind: 'warn', text: both + ' Also linked the instances they already listed: desk → server. Not linked: desk is offline from server.' });
});

test('peerTestOutcome tells a wrong key, a wrong address and an old version apart', () => {
  assert.deepEqual(peerTestOutcome({ ok: true, state: 'online', linkable: true, name: 'desk' }), { kind: 'ok', text: 'It answers to that key and calls itself desk.' });
  assert.equal(peerTestOutcome({ ok: true, state: 'online', linkable: true }).text, 'It answers to that key.');
  assert.equal(peerTestOutcome({ ok: true, state: 'online', linkable: false }).kind, 'warn');
  assert.match(peerTestOutcome({ ok: true, state: 'refused', linkable: false }).text, /refused that key/);
  assert.match(peerTestOutcome({ ok: true, state: 'refused', linkable: false, clientKey: true }).text, /one of its client keys.*needs its proxy key/);
  assert.match(peerTestOutcome({ ok: true, url: 'http://h:1', state: 'offline', linkable: false }).text, /Nothing answered at http:\/\/h:1/);
  assert.equal(peerTestOutcome({ ok: false, error: 'bad' }).text, 'could not test the link: bad');
});

test('linkSelfOptions puts the address the page was opened at first, unless that is loopback', () => {
  const self = { addresses: ['http://100.64.0.1:3456', 'http://10.0.0.5:3456'] };
  assert.deepEqual(linkSelfOptions(self, 'http://100.64.0.1:3456'), ['http://100.64.0.1:3456', 'http://10.0.0.5:3456']);
  assert.deepEqual(linkSelfOptions(self, 'http://hub.tail.ts.net:3456'), ['http://hub.tail.ts.net:3456', 'http://100.64.0.1:3456', 'http://10.0.0.5:3456']);
  assert.deepEqual(linkSelfOptions(self, 'http://localhost:3456'), self.addresses);
  assert.deepEqual(linkSelfOptions(self, ''), self.addresses);
  assert.deepEqual(linkSelfOptions(null, 'not a url'), []);
});

test('linkSelfOptions puts the Instance address set ahead of the page address and the guess', () => {
  // A Docker container guesses its own bridge address; the address set is the host's.
  const self = { address: 'http://100.64.0.9:3456', addresses: ['http://100.64.0.9:3456', 'http://172.30.0.2:3456'] };
  assert.deepEqual(linkSelfOptions(self, 'http://localhost:3456'), ['http://100.64.0.9:3456', 'http://172.30.0.2:3456']);
  assert.deepEqual(linkSelfOptions(self, 'http://hub.lan:3456'), ['http://100.64.0.9:3456', 'http://hub.lan:3456', 'http://172.30.0.2:3456']);
  assert.deepEqual(linkSelfOptions({ ...self, address: '' }, 'http://localhost:3456'), self.addresses);
});

test('linkBackNotice blocks a machine without a key, and only warns about one on loopback', () => {
  assert.equal(linkBackNotice({ offBox: true, hasKey: true }), null);
  assert.equal(linkBackNotice(null), null);
  const loopback = linkBackNotice({ offBox: false, hasKey: true });
  assert.equal(loopback.block, false, 'a reverse proxy or Tailscale Serve can still reach it');
  assert.match(loopback.text, /listens on its own machine only.*reverse proxy or Tailscale Serve/);
  const keyless = linkBackNotice({ offBox: true, hasKey: false });
  assert.equal(keyless.block, true);
  assert.match(keyless.text, /no proxy key/);
  assert.equal(linkBackNotice({ offBox: false, hasKey: false }).block, true);
});

// The Account sync card's reads, answered as by a server without it: the
// Linked instances tests are about that card's own requests. The Updates
// card's reads are answered as by a version without it, for the same reason.
const NO_ACCOUNT_SYNC = (url) => (url.includes('/account-sync') ? { status: 501, body: { ok: false } } : url.endsWith('/update') ? { status: 404, body: {} } : null);

/** Boot the page on Settings, as opened at `origin`, and run `fn` with it. */
async function onSettings(fn, { origin = 'http://100.64.0.1:3456', autoAnswer = NO_ACCOUNT_SYNC, ...boot } = {}) {
  const hostname = new URL(origin).hostname;
  globalThis.location = { hash: '#settings', hostname, origin, reload() {} };
  try {
    await fn(bootPage({ autoAnswer, ...boot }));
  } finally {
    delete globalThis.location;
  }
}

const OPERATOR = { kind: 'operator', client: null, refused: [] };
const SELF = { name: 'hub', addresses: ['http://100.64.0.1:3456', 'http://10.0.0.5:3456'], offBox: true, hasKey: true };

test('the card links another machine both ways from the form, testing it first', async () => {
  await onSettings(async (page) => {
    await page.answer(200, { accounts: [], peers: [], caller: OPERATOR });
    assert.equal(page.byId('links').style.display, '');
    assert.equal(page.requests[0].url, '/teamclaude/peer-links', 'what this machine can offer is asked once Settings shows');
    await page.answer(200, { self: SELF, peers: [] });
    assert.equal(page.byId('linkSelfUrl').value, 'http://100.64.0.1:3456', 'prefilled with the address the page was opened at');
    assert.equal(page.byId('linkSelfName').value, 'hub');
    assert.equal(page.byId('linkBackBlocked').style.display, 'none');
    assert.equal(page.byId('linkEmpty').style.display, '');

    page.byId('linkUrl').value = '100.64.0.2:3456';
    page.byId('linkKey').value = 'tc-desk';
    page.byId('linkTest').fire('click');
    assert.equal(page.requests[0].url, '/teamclaude/peer-links/test');
    assert.deepEqual(JSON.parse(page.requests[0].init.body), { url: '100.64.0.2:3456', apiKey: 'tc-desk' });
    await page.answer(200, { ok: true, url: 'http://100.64.0.2:3456', state: 'online', linkable: true, name: 'desk' });
    assert.equal(page.byId('linkName').value, '', 'naming it is left to the operator');
    assert.equal(page.byId('linkName').placeholder, 'e.g. desk', 'the name it calls itself is only suggested');
    assert.equal(page.byId('linkStatus').textContent, 'It answers to that key and calls itself desk.');
    page.byId('linkName').value = 'desk';

    page.byId('linkBack').checked = true;
    page.byId('linkForm').fire('submit', { preventDefault() {} });
    assert.equal(page.requests[0].url, '/teamclaude/peer-links/add');
    assert.deepEqual(JSON.parse(page.requests[0].init.body), {
      name: 'desk', url: '100.64.0.2:3456', apiKey: 'tc-desk', linkBack: { name: 'hub', url: 'http://100.64.0.1:3456' },
    });
    await page.answer(200, { ok: true, name: 'desk', url: 'http://100.64.0.2:3456', linkBack: { ok: true } });
    assert.match(page.byId('linkStatus').textContent, /^Linked desk both ways/);
    assert.equal(page.byId('linkKey').value, '', 'the key does not stay in the form');
    assert.equal(page.requests[0].url, '/teamclaude/status', 'the list and the picker refresh at once');
    await page.answer(200, { accounts: [], peers: [{ name: 'desk', url: 'http://100.64.0.2:3456', state: 'checking' }], caller: OPERATOR });
    assert.equal(page.byId('instances').style.display, '', 'the picker appears');
    assert.ok(page.findLast(e => e.textContent === 'http://100.64.0.2:3456'), 'the list shows the new link');
  });
});

test('a loopback-only machine opened at localhost starts with link back unticked but still offered', async () => {
  await onSettings(async (page) => {
    await page.answer(200, { accounts: [], peers: [], caller: OPERATOR });
    await page.answer(200, { self: { ...SELF, offBox: false, addresses: [] }, peers: [] });
    const cb = page.byId('linkBack');
    assert.equal(cb.checked, false, 'no address to offer the other machine');
    assert.equal(cb.disabled, false, 'an address typed in by hand can still be sent');
    assert.equal(page.byId('linkBackBlocked').style.display, '');
    assert.match(page.byId('linkBackBlocked').textContent, /listens on its own machine only/);
    assert.equal(page.byId('linkSelfUrl').value, '', 'a loopback page address is never offered');
    page.byId('linkUrl').value = 'http://100.64.0.2:3456';
    page.byId('linkKey').value = 'k';
    page.byId('linkName').value = 'desk';
    page.byId('linkForm').fire('submit', { preventDefault() {} });
    assert.equal(JSON.parse(page.requests[0].init.body).linkBack, undefined);
  }, { origin: 'http://localhost:3456' });
});

test('a loopback-only machine behind a reverse proxy links back at the address the page came through', async () => {
  await onSettings(async (page) => {
    await page.answer(200, { accounts: [], peers: [], caller: OPERATOR });
    await page.answer(200, { self: { ...SELF, offBox: false, addresses: [] }, peers: [] });
    const cb = page.byId('linkBack');
    assert.equal(cb.disabled, false);
    assert.notEqual(cb.checked, false, 'left ticked: there is an address to offer');
    assert.equal(page.byId('linkSelfUrl').value, 'https://hub.tail1234.ts.net');
    assert.match(page.byId('linkBackBlocked').textContent, /Tailscale Serve/, 'the warning still says what it depends on');
    page.byId('linkUrl').value = 'http://100.64.0.2:3456';
    page.byId('linkKey').value = 'k';
    page.byId('linkName').value = 'desk';
    page.byId('linkForm').fire('submit', { preventDefault() {} });
    assert.deepEqual(JSON.parse(page.requests[0].init.body).linkBack, { name: 'hub', url: 'https://hub.tail1234.ts.net' });
  }, { origin: 'https://hub.tail1234.ts.net' });
});

test('a machine without a proxy key unticks and locks the link back', async () => {
  await onSettings(async (page) => {
    await page.answer(200, { accounts: [], peers: [], caller: OPERATOR });
    await page.answer(200, { self: { ...SELF, hasKey: false }, peers: [] });
    const cb = page.byId('linkBack');
    assert.equal(cb.checked, false);
    assert.equal(cb.disabled, true);
    assert.match(page.byId('linkBackBlocked').textContent, /no proxy key/);
  });
});

test('a test that finds an older version unticks the link back', async () => {
  await onSettings(async (page) => {
    await page.answer(200, { accounts: [], peers: [], caller: OPERATOR });
    await page.answer(200, { self: SELF, peers: [] });
    page.byId('linkBack').checked = true;
    page.byId('linkUrl').value = 'http://100.64.0.2:3456';
    page.byId('linkKey').value = 'k';
    page.byId('linkTest').fire('click');
    await page.answer(200, { ok: true, url: 'http://100.64.0.2:3456', state: 'online', linkable: false });
    assert.equal(page.byId('linkBack').checked, false);
    assert.equal(page.byId('linkBackFields').style.display, 'none');
    assert.equal(page.byId('linkStatus').className, 'st warn');
  });
});

test('the form asks for what is missing instead of sending it', async () => {
  await onSettings(async (page) => {
    await page.answer(200, { accounts: [], peers: [], caller: OPERATOR });
    await page.answer(200, { self: SELF, peers: [] });
    page.byId('linkTest').fire('click');
    page.byId('linkForm').fire('submit', { preventDefault() {} });
    assert.equal(page.requests.length, 0);
    assert.match(page.byId('linkStatus').textContent, /Fill in its address and its proxy key, or paste its link/);
  });
});

test('instanceLink and parseInstanceLink carry an address and a key, and nothing else', () => {
  const link = instanceLink('http://100.64.0.2:3456', 'tc-a&b=c d');
  assert.equal(link, 'teamrouter://link?address=http%3A%2F%2F100.64.0.2%3A3456&key=tc-a%26b%3Dc%20d');
  assert.deepEqual(parseInstanceLink(link), { url: 'http://100.64.0.2:3456', apiKey: 'tc-a&b=c d' });
  assert.deepEqual(parseInstanceLink('  ' + link + '\n'), { url: 'http://100.64.0.2:3456', apiKey: 'tc-a&b=c d' }, 'pasted with whitespace');
  assert.deepEqual(parseInstanceLink('teamclaude://link?address=https%3A%2F%2Fhub.ts.net&key=k'), { url: 'https://hub.ts.net', apiKey: 'k' }, 'the old spelling');
  assert.equal(instanceLink('', 'k'), '');
  assert.equal(instanceLink('http://h:1', ''), '');
  for (const bad of ['', 'http://100.64.0.2:3456', 'teamrouter://other?address=http%3A%2F%2Fh&key=k', 'teamrouter://link?address=http%3A%2F%2Fh',
    'teamrouter://link?key=k', 'teamrouter://link?address=file%3A%2F%2F%2Fetc&key=k', 'teamrouter://link?address=nope&key=k', 'tc-just-a-key']) {
    assert.equal(parseInstanceLink(bad), null, bad);
  }
});

test('linkAddMissing asks for a name on its own once the address and key are there', () => {
  assert.equal(linkAddMissing({ name: 'desk', url: 'http://h:1', apiKey: 'k' }), null);
  assert.match(linkAddMissing({ name: '', url: 'http://h:1', apiKey: 'k' }), /^You need to name this machine/);
  assert.match(linkAddMissing({ name: 'desk', url: '', apiKey: 'k' }), /address and its proxy key/);
  assert.match(linkAddMissing({ name: '', url: 'http://h:1', apiKey: '' }), /address and its proxy key/);
});

test('a pasted link fills the form, and Link without a name keeps it all until a name is given', async () => {
  await onSettings(async (page) => {
    await page.answer(200, { accounts: [], peers: [], caller: OPERATOR });
    await page.answer(200, { self: SELF, peers: [] });
    page.byId('linkBack').checked = false;
    page.byId('linkPaste').value = 'teamrouter://link?address=http%3A%2F%2F100.64.0.2%3A3456&ke';
    page.byId('linkPaste').fire('input');
    assert.equal(page.byId('linkStatus').textContent, '', 'half a link is not an error while typing');
    page.byId('linkPaste').fire('change');
    assert.match(page.byId('linkStatus').textContent, /not a link from the Linked instances card/);
    assert.equal(page.byId('linkUrl').value, '');

    page.byId('linkPaste').value = instanceLink('http://100.64.0.2:3456', 'tc-desk');
    page.byId('linkPaste').fire('input');
    assert.equal(page.byId('linkUrl').value, 'http://100.64.0.2:3456');
    assert.equal(page.byId('linkKey').value, 'tc-desk');
    assert.equal(page.byId('linkName').value, '', 'the link carries no name');
    assert.match(page.byId('linkStatus').textContent, /Name it, then click Link/);

    page.byId('linkForm').fire('submit', { preventDefault() {} });
    assert.equal(page.requests.length, 0, 'nothing is sent without a name');
    assert.match(page.byId('linkStatus').textContent, /^You need to name this machine/);
    assert.equal(page.byId('linkUrl').value, 'http://100.64.0.2:3456', 'the address stays');
    assert.equal(page.byId('linkKey').value, 'tc-desk', 'the key stays');

    page.byId('linkName').value = 'desk';
    page.byId('linkForm').fire('submit', { preventDefault() {} });
    assert.equal(page.requests[0].url, '/teamclaude/peer-links/add');
    assert.deepEqual(JSON.parse(page.requests[0].init.body), { name: 'desk', url: 'http://100.64.0.2:3456', apiKey: 'tc-desk' });
    await page.answer(200, { ok: true, name: 'desk', url: 'http://100.64.0.2:3456' });
    assert.match(page.byId('linkStatus').textContent, /^Linked desk/);
    for (const id of ['linkPaste', 'linkUrl', 'linkKey', 'linkName']) assert.equal(page.byId(id).value, '', `${id} is cleared once linked`);
  });
});

test('Show key reads this machine\'s key and offers it with an address to copy', async () => {
  await onSettings(async (page) => {
    await page.answer(200, { accounts: [], peers: [], caller: OPERATOR });
    await page.answer(200, { self: SELF, peers: [] });
    page.byId('ownKeyShow').fire('click');
    assert.equal(page.requests[0].url, '/teamclaude/peer-links/key');
    await page.answer(200, { ok: true, key: 'tc-hub' });
    assert.equal(page.byId('ownKeyBox').style.display, '');
    assert.ok(!page.findLast(e => String(e.value).includes('tc-hub')), 'no field exposes the key');
    assert.ok(page.findLast(e => e.value === 'http://100.64.0.1:3456'), 'and where to reach this machine');
    const link = page.findLast(e => String(e.value).startsWith('teamrouter://link?'));
    assert.ok(link, 'and the link that carries both');
    assert.deepEqual(parseInstanceLink(link.value), { url: 'http://100.64.0.1:3456', apiKey: 'masked' });
    assert.equal(page.byId('ownKeyShow').textContent, 'Hide key');
    page.byId('ownKeyShow').fire('click');
    assert.equal(page.byId('ownKeyBox').style.display, 'none');
    assert.equal(page.requests.length, 0, 'hiding asks nothing');
  });
});

test('Remove is armed by a first click and sent by the second', async () => {
  await onSettings(async (page) => {
    const peers = [{ name: 'desk', url: 'http://100.64.0.2:3456', state: 'online' }];
    await page.answer(200, { accounts: [], peers, caller: OPERATOR });
    await page.answer(200, { self: SELF, peers });
    page.click('Remove');
    assert.equal(page.requests.length, 0);
    const realNow = Date.now;
    Date.now = () => realNow() + 1000;
    try { page.click('Confirm remove'); } finally { Date.now = realNow; }
    assert.equal(page.requests[0].url, '/teamclaude/peer-links/remove');
    assert.deepEqual(JSON.parse(page.requests[0].init.body), { name: 'desk' });
    await page.answer(200, { ok: true, name: 'desk', removed: 1 });
    assert.match(page.byId('linkStatus').textContent, /^Removed desk/);
  });
});

test('the card is hidden from a client key, and asks nothing', async () => {
  await onSettings(async (page) => {
    await page.answer(200, { accounts: [], caller: { kind: 'client', client: 'laptop', refused: ['/teamclaude/peer-links/add'] } });
    assert.equal(page.byId('links').style.display, 'none');
    assert.equal(page.requests.length, 0);
  }, { storedKey: 'tc-client' });
});

test('an instance from before the card says so instead of offering a form that cannot work', async () => {
  await onSettings(async (page) => {
    await page.answer(200, { peers: [{ name: 'server', url: 'http://100.64.0.2:3456', state: 'online' }] });
    await page.answer(200, { accounts: [], peers: [{ name: 'hub', url: 'http://100.64.0.1:3456', state: 'online' }], caller: OPERATOR });
    // Managed through the relay, like every other control on a linked instance's page.
    assert.equal(page.requests[0].url, '/teamclaude/peers/server/peer-links');
    await page.answer(404, { error: 'unknown teamclaude control route (check the path and the method)' });
    assert.equal(page.byId('linkUnsupported').style.display, '');
    assert.equal(page.byId('linkForm').style.display, 'none');
    assert.equal(page.byId('ownKey').style.display, 'none');
    page.poll();
    await page.answer(200, { peers: [{ name: 'server', url: 'http://100.64.0.2:3456', state: 'online' }] });
    await page.answer(200, { accounts: [], peers: [{ name: 'hub', url: 'http://100.64.0.1:3456', state: 'online' }], caller: OPERATOR });
    assert.equal(page.requests.length, 0, 'not asked again');
    assert.equal(page.labelled('Remove'), 0);
    assert.equal(page.labelled('Open'), 0, 'its links are not in this machine\'s picker');
  }, { storedInstance: 'server' });
});

test('instanceNameRequest posts the name, and instanceNameOutcome says what it is called now', () => {
  const r = instanceNameRequest('hermes', 'tc-k');
  assert.equal(r.url, '/teamclaude/instance-name');
  assert.equal(r.init.method, 'POST');
  assert.equal(r.init.headers['x-api-key'], 'tc-k');
  assert.deepEqual(JSON.parse(r.init.body), { name: 'hermes' });
  assert.deepEqual(instanceNameOutcome({ ok: true, name: 'hermes', custom: true }), { kind: 'ok', text: 'this instance is now called hermes' });
  assert.match(instanceNameOutcome({ ok: true, name: 'box', custom: false }).text, /cleared; it goes by its host name, box$/);
  assert.equal(instanceNameOutcome({ ok: false, error: 'bad name' }).text, 'instance name change failed: bad name');
  assert.equal(instanceNameOutcome(null).kind, 'error');
});

test('instanceAddressRequest posts the address, and instanceAddressOutcome says what other machines get', () => {
  const r = instanceAddressRequest('http://100.64.0.9:3456', 'tc-k');
  assert.equal(r.url, '/teamclaude/instance-address');
  assert.equal(r.init.method, 'POST');
  assert.equal(r.init.headers['x-api-key'], 'tc-k');
  assert.deepEqual(JSON.parse(r.init.body), { address: 'http://100.64.0.9:3456' });
  assert.deepEqual(instanceAddressOutcome({ ok: true, address: 'http://100.64.0.9:3456' }), { kind: 'ok', text: 'other machines are now given http://100.64.0.9:3456' });
  assert.match(instanceAddressOutcome({ ok: true, address: '' }).text, /cleared; the link uses a guess again$/);
  assert.equal(instanceAddressOutcome({ ok: false, error: 'bad' }).text, 'instance address change failed: bad');
  assert.equal(instanceAddressOutcome(null).kind, 'error');
});

test('the Instance address row saves what is typed, and the link handed out then carries it', async () => {
  await onSettings(async (page) => {
    await page.answer(200, { accounts: [], peers: [], caller: OPERATOR, instance: { name: 'hub', host: 'hub', custom: false, address: '' } });
    assert.equal(page.byId('addrRow').style.display, '');
    assert.equal(page.byId('addrVal').value, '');
    await page.answer(200, { self: { ...SELF, addresses: ['http://172.30.0.2:3456'] }, peers: [] });
    assert.equal(page.byId('linkSelfUrl').value, 'http://172.30.0.2:3456', 'the container guess, before an address is set');
    page.byId('ownKeyShow').fire('click');
    await page.answer(200, { ok: true, key: 'tc-hub' });

    page.byId('addrVal').value = ' 100.64.0.9:3456 ';
    page.byId('addrSet').fire('click');
    assert.equal(page.requests[0].url, '/teamclaude/instance-address');
    assert.deepEqual(JSON.parse(page.requests[0].init.body), { address: '100.64.0.9:3456' });
    await page.answer(200, { ok: true, address: 'http://100.64.0.9:3456' });
    assert.match(page.byId('note').textContent, /other machines are now given http:\/\/100\.64\.0\.9:3456/);
    assert.equal(page.byId('addrVal').value, 'http://100.64.0.9:3456');
    assert.equal(page.byId('ownKeyBox').style.display, 'none', 'the link shown with the old address is closed');
    assert.equal(page.requests[0].url, '/teamclaude/status');
    await page.answer(200, { accounts: [], peers: [], caller: OPERATOR, instance: { name: 'hub', host: 'hub', custom: false, address: 'http://100.64.0.9:3456' } });
    assert.equal(page.requests[0].url, '/teamclaude/peer-links', 'what this machine offers is asked again');
    await page.answer(200, { self: { ...SELF, address: 'http://100.64.0.9:3456', addresses: ['http://100.64.0.9:3456', 'http://172.30.0.2:3456'] }, peers: [] });
    assert.equal(page.byId('linkSelfUrl').value, 'http://100.64.0.9:3456', 'the untouched prefill follows it');

    page.byId('ownKeyShow').fire('click');
    await page.answer(200, { ok: true, key: 'tc-hub' });
    const link = page.findLast(e => String(e.value).startsWith('teamrouter://link?'));
    assert.deepEqual(parseInstanceLink(link.value), { url: 'http://100.64.0.9:3456', apiKey: 'masked' });
    assert.ok(page.findLast(e => e.textContent === 'Address (set under Instance address above)'), 'and says it is no guess');
  }, { origin: 'http://localhost:3456', storedKey: 'tc-operator' });
});

test('linkSelfWithAddress swaps the address set and keeps the guesses', () => {
  const self = { name: 'hub', address: 'http://100.64.0.9:3456', addresses: ['http://100.64.0.9:3456', 'http://172.30.0.2:3456'] };
  assert.deepEqual(linkSelfWithAddress(self, 'http://100.64.0.7:3456').addresses, ['http://100.64.0.7:3456', 'http://172.30.0.2:3456']);
  assert.deepEqual(linkSelfWithAddress(self, ''), { ...self, address: '', addresses: ['http://172.30.0.2:3456'] });
  assert.deepEqual(linkSelfWithAddress({ name: 'hub', addresses: ['http://172.30.0.2:3456'] }, 'http://172.30.0.2:3456').addresses, ['http://172.30.0.2:3456'], 'not listed twice');
  assert.equal(self.address, 'http://100.64.0.9:3456', 'the read it came from is left alone');
  assert.equal(linkSelfWithAddress(null, 'x'), null);
});

test('a Show key answered before the reads that follow a save already carries the new address', async () => {
  await onSettings(async (page) => {
    await page.answer(200, { accounts: [], peers: [], caller: OPERATOR, instance: { name: 'hub', host: 'hub', custom: false, address: '' } });
    await page.answer(200, { self: { ...SELF, address: '', addresses: ['http://172.30.0.2:3456'] }, peers: [] });
    page.byId('addrVal').value = '100.64.0.9:3456';
    page.byId('addrSet').fire('click');
    await page.answerTo('/teamclaude/instance-address', 200, { ok: true, address: 'http://100.64.0.9:3456' });
    assert.equal(page.byId('linkSelfUrl').value, 'http://100.64.0.9:3456', 'the untouched prefill follows at once');
    page.byId('ownKeyShow').fire('click');
    await page.answerTo('/teamclaude/peer-links/key', 200, { ok: true, key: 'tc-hub' });
    const link = page.findLast(e => String(e.value).startsWith('teamrouter://link?'));
    assert.deepEqual(parseInstanceLink(link.value), { url: 'http://100.64.0.9:3456', apiKey: 'masked' });
    assert.ok(page.requests.some(r => r.url === '/teamclaude/status'), 'the status read is still pending');
  }, { origin: 'http://localhost:3456', storedKey: 'tc-operator' });
});

test('an address set by a reload or another browser reaches the link without a page reload', async () => {
  await onSettings(async (page) => {
    await page.answer(200, { accounts: [], peers: [], caller: OPERATOR, instance: { name: 'hub', host: 'hub', custom: false, address: '' } });
    await page.answer(200, { self: { ...SELF, address: '', addresses: ['http://172.30.0.2:3456'] }, peers: [] });
    page.byId('ownKeyShow').fire('click');
    await page.answer(200, { ok: true, key: 'tc-hub' });
    assert.equal(page.byId('ownKeyBox').style.display, '');

    page.poll();
    await page.answerTo('/teamclaude/status', 200, { accounts: [], peers: [], caller: OPERATOR, instance: { name: 'hub', host: 'hub', custom: false, address: 'http://100.64.0.9:3456' } });
    assert.equal(page.byId('addrVal').value, 'http://100.64.0.9:3456');
    assert.equal(page.byId('ownKeyBox').style.display, 'none', 'the link shown with the container address is closed');
    assert.equal(page.byId('linkSelfUrl').value, 'http://100.64.0.9:3456');
    page.byId('ownKeyShow').fire('click');
    await page.answerTo('/teamclaude/peer-links/key', 200, { ok: true, key: 'tc-hub' });
    const link = page.findLast(e => String(e.value).startsWith('teamrouter://link?'));
    assert.deepEqual(parseInstanceLink(link.value), { url: 'http://100.64.0.9:3456', apiKey: 'masked' });
  }, { origin: 'http://localhost:3456', storedKey: 'tc-operator' });
});

test('a status asked before a save cannot put the old address back', async () => {
  await onSettings(async (page) => {
    await page.answer(200, { accounts: [], peers: [], caller: OPERATOR, instance: { name: 'hub', host: 'hub', custom: false, address: '' } });
    await page.answer(200, { self: { ...SELF, address: '', addresses: ['http://172.30.0.2:3456'] }, peers: [] });
    page.poll();
    page.byId('addrVal').value = '100.64.0.9:3456';
    page.byId('addrSet').fire('click');
    await page.answerTo('/teamclaude/instance-address', 200, { ok: true, address: 'http://100.64.0.9:3456' });
    // The poll asked before the save answers after it, with the old address.
    await page.answerTo('/teamclaude/status', 200, { accounts: [], peers: [], caller: OPERATOR, instance: { name: 'hub', host: 'hub', custom: false, address: '' } });
    assert.equal(page.byId('addrVal').value, 'http://100.64.0.9:3456');
    assert.equal(page.byId('linkSelfUrl').value, 'http://100.64.0.9:3456');
    page.byId('ownKeyShow').fire('click');
    await page.answerTo('/teamclaude/peer-links/key', 200, { ok: true, key: 'tc-hub' });
    const link = page.findLast(e => String(e.value).startsWith('teamrouter://link?'));
    assert.deepEqual(parseInstanceLink(link.value), { url: 'http://100.64.0.9:3456', apiKey: 'masked' });
  }, { origin: 'http://localhost:3456', storedKey: 'tc-operator' });
});

test('a /peer-links read asked before a save is asked again rather than used', async () => {
  await onSettings(async (page) => {
    await page.answer(200, { accounts: [], peers: [], caller: OPERATOR, instance: { name: 'hub', host: 'hub', custom: false, address: '' } });
    assert.equal(page.requests[0].url, '/teamclaude/peer-links');
    page.byId('addrVal').value = '100.64.0.9:3456';
    page.byId('addrSet').fire('click');
    await page.answerTo('/teamclaude/instance-address', 200, { ok: true, address: 'http://100.64.0.9:3456' });
    await page.answerTo('/teamclaude/peer-links', 200, { self: { ...SELF, address: '', addresses: ['http://172.30.0.2:3456'] }, peers: [] });
    assert.notEqual(page.byId('linkSelfUrl').value, 'http://172.30.0.2:3456', 'the old read is not used');
    assert.ok(page.requests.some(r => r.url === '/teamclaude/peer-links'), 'it is asked again');
    await page.answerTo('/teamclaude/peer-links', 200, { self: { ...SELF, address: 'http://100.64.0.9:3456', addresses: ['http://100.64.0.9:3456', 'http://172.30.0.2:3456'] }, peers: [] });
    assert.equal(page.byId('linkSelfUrl').value, 'http://100.64.0.9:3456');
  }, { origin: 'http://localhost:3456', storedKey: 'tc-operator' });
});

test('a re-render from the status held before a save cannot put the old address back', async () => {
  await onSettings(async (page) => {
    const peers = [{ name: 'desk', url: 'http://100.64.0.2:3456', state: 'online' }];
    await page.answer(200, { accounts: [], peers, caller: OPERATOR, instance: { name: 'hub', host: 'hub', custom: false, address: '' } });
    await page.answer(200, { self: { ...SELF, address: '', addresses: ['http://172.30.0.2:3456'] }, peers });
    page.byId('addrVal').value = '100.64.0.9:3456';
    page.byId('addrSet').fire('click');
    await page.answerTo('/teamclaude/instance-address', 200, { ok: true, address: 'http://100.64.0.9:3456' });
    // The reads that follow the save stay unanswered; arming Remove re-renders
    // from the status the page already holds, which still has no address.
    page.click('Remove');
    assert.equal(page.byId('linkSelfUrl').value, 'http://100.64.0.9:3456');
    page.byId('ownKeyShow').fire('click');
    await page.answerTo('/teamclaude/peer-links/key', 200, { ok: true, key: 'tc-hub' });
    const link = page.findLast(e => String(e.value).startsWith('teamrouter://link?'));
    assert.deepEqual(parseInstanceLink(link.value), { url: 'http://100.64.0.9:3456', apiKey: 'masked' });
  }, { origin: 'http://localhost:3456', storedKey: 'tc-operator' });
});

test('an address cleared elsewhere that was also the only guess is read back from the server', async () => {
  await onSettings(async (page) => {
    const set = { name: 'hub', host: 'hub', custom: false, address: 'http://172.30.0.2:3456' };
    await page.answer(200, { accounts: [], peers: [], caller: OPERATOR, instance: set });
    await page.answer(200, { self: { ...SELF, address: 'http://172.30.0.2:3456', addresses: ['http://172.30.0.2:3456'] }, peers: [] });
    page.poll();
    await page.answerTo('/teamclaude/status', 200, { accounts: [], peers: [], caller: OPERATOR, instance: { ...set, address: '' } });
    assert.ok(page.requests.some(r => r.url === '/teamclaude/peer-links'), 'the guesses are asked for again');
    await page.answerTo('/teamclaude/peer-links', 200, { self: { ...SELF, address: '', addresses: ['http://172.30.0.2:3456'] }, peers: [] });
    page.byId('ownKeyShow').fire('click');
    await page.answerTo('/teamclaude/peer-links/key', 200, { ok: true, key: 'tc-hub' });
    const link = page.findLast(e => String(e.value).startsWith('teamrouter://link?'));
    assert.ok(link, 'Show key still offers a link');
    assert.deepEqual(parseInstanceLink(link.value), { url: 'http://172.30.0.2:3456', apiKey: 'masked' });
  }, { origin: 'http://localhost:3456', storedKey: 'tc-operator' });
});

test('a proxy too old to say its address has no Instance address row', async () => {
  const page = bootPage();
  await page.answer(200, { accounts: [], instance: { name: 'hub', host: 'hub', custom: false } });
  assert.equal(page.byId('addrRow').style.display, 'none');
});

test('selfInstanceLabel falls back to This machine', () => {
  assert.equal(selfInstanceLabel({ name: 'hermes' }), 'hermes');
  assert.equal(selfInstanceLabel(undefined), 'This machine');
  assert.equal(selfInstanceLabel({ name: '' }), 'This machine');
});

// ── Account sync (callback.net) ─────────────────────────────

test('accountSyncRequest: the GET carries the key, a step POSTs its body', () => {
  assert.deepEqual(accountSyncRequest('view', null, 'k'), { url: '/teamclaude/account-sync', init: { headers: { 'x-api-key': 'k' } } });
  const r = accountSyncRequest('status', { id: 'abc' }, null);
  assert.equal(r.url, '/teamclaude/account-sync/status');
  assert.equal(r.init.method, 'POST');
  assert.equal(r.init.headers['x-api-key'], '');
  assert.equal(r.init.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(r.init.body), { id: 'abc' });
});

test('accountSyncUser names the user by name and email, or whichever there is', () => {
  assert.equal(accountSyncUser({ user: { name: 'Me', email: 'me@example.com' } }), 'Me (me@example.com)');
  assert.equal(accountSyncUser({ user: { name: 'me@example.com', email: 'me@example.com' } }), 'me@example.com');
  assert.equal(accountSyncUser({ user: { name: null, email: 'me@example.com' } }), 'me@example.com');
  assert.equal(accountSyncUser({ user: null }), null);
});

test('accountSyncLine says off, on, failing, or waiting on a sign-in', () => {
  assert.deepEqual(accountSyncLine({ ok: true, signedIn: false }, 'this machine'), { kind: '', text: 'Off: this machine keeps its own sign-ins.' });
  const user = { email: 'me@example.com', name: null };
  assert.deepEqual(accountSyncLine({ ok: true, signedIn: true, user, sync: { lastSyncAt: null } }, 'x'),
    { kind: 'ok', text: 'On, as me@example.com. The first sync is under way.' });
  assert.deepEqual(accountSyncLine({ ok: true, signedIn: true, user, sync: { lastSyncAt: 1, rows: 1 } }, 'x'),
    { kind: 'ok', text: 'On, as me@example.com. 1 account in the store.' });
  assert.deepEqual(accountSyncLine({ ok: true, signedIn: true, user, sync: { lastSyncAt: 1, rows: 3, signInNeeded: 2 } }, 'x'),
    { kind: 'warn', text: 'On, as me@example.com. 3 accounts in the store. 2 need a sign-in on one of your machines.' });
  assert.equal(accountSyncLine({ ok: true, signedIn: true, user, sync: { lastSyncAt: 1, lastError: 'fetch failed' } }, 'x').kind, 'error');
  assert.match(accountSyncLine({ ok: true, signedIn: true, user: null, userError: 'the session has expired', sync: {} }, 'x').text, /did not say who/);
  assert.deepEqual(accountSyncLine({ ok: false, error: 'status 500' }, 'x'), { kind: 'error', text: 'could not read account sync: status 500' });
});

test('peerSyncCell offers Set up only where sync is off, and flags another callback.net account', () => {
  const own = { ok: true, signedIn: true, user: { email: 'me@example.com', name: null } };
  assert.deepEqual(peerSyncCell(null, 0, own), { kind: '', text: '…', setUp: false });
  assert.deepEqual(peerSyncCell({ ok: false }, 404, own), { kind: 'warn', text: 'needs an update', setUp: false });
  assert.deepEqual(peerSyncCell({ ok: false }, 502, own), { kind: 'error', text: 'unknown', setUp: false });
  assert.deepEqual(peerSyncCell({ ok: true, signedIn: false }, 200, own), { kind: '', text: 'off', setUp: true });
  assert.deepEqual(peerSyncCell({ ok: true, signedIn: true, user: { email: 'me@example.com', name: null } }, 200, own),
    { kind: 'ok', text: 'on, as me@example.com', setUp: false });
  const other = peerSyncCell({ ok: true, signedIn: true, user: { email: 'someone@example.com', name: null } }, 200, own);
  assert.equal(other.kind, 'warn');
  assert.match(other.text, /another callback\.net account, so it shares nothing/);
  assert.match(peerSyncCell({ ok: true, signedIn: true, user: null }, 200, { ok: true, signedIn: false }).text, /this machine is off/);
});

test('accountSyncApprovalHref opens https, or http to this machine, and nothing else', () => {
  assert.equal(accountSyncApprovalHref('https://oid.jp/ABC'), 'https://oid.jp/ABC');
  assert.equal(accountSyncApprovalHref('http://127.0.0.1:8080/_rest/OAuth2:auth?x=1'), 'http://127.0.0.1:8080/_rest/OAuth2:auth?x=1');
  for (const bad of ['javascript:alert(1)', 'http://example.com/a', 'https://a b', 'data:text/html,x', '', null, 42]) {
    assert.equal(accountSyncApprovalHref(bad), null, String(bad));
  }
});

test('accountSyncSignInOutcome maps each state, and a failed read keeps polling', () => {
  assert.equal(accountSyncSignInOutcome({ ok: true, state: 'waiting' }).done, false);
  assert.deepEqual(accountSyncSignInOutcome({ ok: true, state: 'succeeded' }), { done: true, kind: 'ok', text: 'Signed in. Account sync is on, and the first sync is running.' });
  assert.deepEqual(accountSyncSignInOutcome({ ok: true, state: 'failed', error: 'denied' }), { done: true, kind: 'error', text: 'The sign-in failed: denied' });
  assert.equal(accountSyncSignInOutcome({ ok: true, state: 'cancelled' }).done, true);
  assert.equal(accountSyncSignInOutcome({ ok: true, state: 'unknown' }).kind, 'warn');
  const lost = accountSyncSignInOutcome({ ok: false, error: 'server is unreachable' });
  assert.equal(lost.done, false);
  assert.match(lost.text, /Still trying/);
});

test('accountSyncOutcome reports what a pass changed, and how a sign-out went', () => {
  assert.deepEqual(accountSyncOutcome({ ok: true, result: { signedIn: true } }, 'sync'), { kind: 'ok', text: 'Synced: everything already matched.' });
  assert.deepEqual(accountSyncOutcome({ ok: true, result: { signedIn: true, added: 2, adopted: 1, pushed: 1, created: 1, evicted: 1 } }, 'sync'),
    { kind: 'ok', text: 'Synced: added 2 accounts from your other machines, took 1 newer sign-in, shared 2 sign-ins, removed 1 account removed on another machine.' });
  assert.equal(accountSyncOutcome({ ok: true, result: { signedIn: false } }, 'sync').kind, 'warn');
  assert.deepEqual(accountSyncOutcome({ ok: false, error: 'callback.net: HTTP 503' }, 'sync'), { kind: 'error', text: 'could not sync: callback.net: HTTP 503' });
  assert.match(accountSyncOutcome({ ok: true, wasSignedIn: true, revoked: true }, 'sign-out').text, /^Signed out\. Account sync is off/);
  assert.match(accountSyncOutcome({ ok: true, wasSignedIn: true, revoked: false }, 'sign-out').text, /could not be told/);
});

test('the Settings page carries the Account sync card', () => {
  const html = renderDashboardHtml();
  assert.ok(html.includes('id="acctSync"'));
  assert.ok(html.includes('var ACCOUNT_SYNC_FAILED = '), 'the failure prefixes ride along');
  assert.ok(html.includes("callerCan(s.caller, '/teamclaude/account-sync/start')"), 'hidden from a caller refused the sign-in');
});

// The Account sync card on the page itself: what it reads, what each button
// sends, and that a link it was handed is opened only if it is one.

const SIGNED_OUT = { ok: true, signedIn: false, user: null, userError: null, sync: {}, signIn: null };
const SIGNED_IN = { ok: true, signedIn: true, user: { email: 'me@example.com', name: null }, userError: null, sync: { lastSyncAt: 1, rows: 2 }, signIn: null };
const shown = (page, re) => page.built.some(e => typeof e.textContent === 'string' && re.test(e.textContent));

test('Account sync: Turn on shows the approval link and accepts the approval code', async () => {
  await onSettings(async (page) => {
    await page.answer(200, { accounts: [], peers: [], caller: OPERATOR });
    assert.equal(page.byId('acctSync').style.display, '');
    await page.answerTo('/teamclaude/peer-links', 200, { self: SELF, peers: [] });
    await page.answerTo('/teamclaude/account-sync', 200, SIGNED_OUT);
    assert.ok(shown(page, /^Off: this machine keeps its own sign-ins\.$/));
    page.click('Turn on account sync');
    const start = page.requests.find(r => r.url === '/teamclaude/account-sync/start');
    assert.equal(start.init.method, 'POST');
    await page.answerTo('/teamclaude/account-sync/start', 200, { ok: true, id: 's1', url: 'https://oid.jp/ABC', lifetimeSeconds: 900 });
    const open = page.findLast(e => e.textContent === 'Open callback.net');
    assert.equal(open.href, 'https://oid.jp/ABC');
    assert.equal(open.rel, 'noopener noreferrer');
    const input = page.findLast(e => e.placeholder === 'Approval code');
    input.value = 'demo-code';
    page.click('Submit code');
    const sent = page.requests.find(r => r.url === '/teamclaude/account-sync/code');
    assert.deepEqual(JSON.parse(sent.init.body), { id: 's1', code: 'demo-code' });
    assert.equal(input.value, '');
    await page.answerTo('/teamclaude/account-sync/code', 200, { ok: true });

    page.runTimers();
    const st = page.requests.find(r => r.url === '/teamclaude/account-sync/status');
    assert.deepEqual(JSON.parse(st.init.body), { id: 's1' });
    await page.answerTo('/teamclaude/account-sync/status', 200, { ok: true, state: 'succeeded', error: null });
    assert.ok(shown(page, /^Signed in\. Account sync is on/));
    assert.ok(page.requests.some(r => r.url === '/teamclaude/account-sync' && !r.init.method), 'the card is read again');
  }, { autoAnswer: null, manualTimers: true });
});

test('Account sync: a link that is not one to open is refused and the sign-in cancelled', async () => {
  await onSettings(async (page) => {
    await page.answer(200, { accounts: [], peers: [], caller: OPERATOR });
    await page.answerTo('/teamclaude/peer-links', 200, { self: SELF, peers: [] });
    await page.answerTo('/teamclaude/account-sync', 200, SIGNED_OUT);
    page.click('Turn on account sync');
    await page.answerTo('/teamclaude/account-sync/start', 200, { ok: true, id: 's1', url: 'javascript:alert(1)' });
    assert.equal(page.findLast(e => e.textContent === 'Open callback.net'), undefined);
    assert.ok(shown(page, /^could not start the sign-in: the link it answered with is not one this page opens$/));
    const cancel = page.requests.find(r => r.url === '/teamclaude/account-sync/cancel');
    assert.deepEqual(JSON.parse(cancel.init.body), { id: 's1' });
  }, { autoAnswer: null, manualTimers: true });
});

test('Account sync: a linked instance that is off is set up from this page, through the relay', async () => {
  const peers = [{ name: 'desk', url: 'http://100.64.0.2:3456', state: 'online' }];
  await onSettings(async (page) => {
    await page.answer(200, { accounts: [], peers, caller: OPERATOR });
    await page.answerTo('/teamclaude/peer-links', 200, { self: SELF, peers });
    await page.answerTo('/teamclaude/account-sync', 200, SIGNED_IN);
    await page.answerTo('/teamclaude/peers/desk/account-sync', 200, SIGNED_OUT);
    assert.ok(shown(page, /^off$/), 'the row says sync is off there');
    page.click('Set up');
    assert.ok(page.requests.some(r => r.url === '/teamclaude/peers/desk/account-sync/start' && r.init.method === 'POST'));
    await page.answerTo('/teamclaude/peers/desk/account-sync/start', 200, { ok: true, id: 'p1', url: 'https://oid.jp/DESK' });
    assert.ok(shown(page, /^Turn on account sync for desk$/));
    assert.equal(page.findLast(e => e.textContent === 'Open callback.net').href, 'https://oid.jp/DESK');
    page.runTimers();
    assert.ok(page.requests.some(r => r.url === '/teamclaude/peers/desk/account-sync/status'), 'its status is asked of it too');
  }, { autoAnswer: null, manualTimers: true });
});

test('Account sync: Sign out is armed by a first click and sent by the second', async () => {
  await onSettings(async (page) => {
    await page.answer(200, { accounts: [], peers: [], caller: OPERATOR });
    await page.answerTo('/teamclaude/peer-links', 200, { self: SELF, peers: [] });
    await page.answerTo('/teamclaude/account-sync', 200, SIGNED_IN);
    assert.ok(shown(page, /^On, as m…@…c76xdy\. 2 accounts in the store\.$/));
    page.click('Sign out');
    assert.equal(page.requests.length, 0);
    const realNow = Date.now;
    Date.now = () => realNow() + 1000;
    try { page.click('Confirm sign out'); } finally { Date.now = realNow; }
    assert.equal(page.requests[0].url, '/teamclaude/account-sync/sign-out');
    await page.answerTo('/teamclaude/account-sync/sign-out', 200, { ok: true, wasSignedIn: true, revoked: true });
    assert.ok(shown(page, /^Signed out\. Account sync is off/));
  }, { autoAnswer: (url) => (url.endsWith('/update') ? { status: 404, body: {} } : null), manualTimers: true });
});

test('Account sync: hidden from a client key, and asks nothing', async () => {
  await onSettings(async (page) => {
    await page.answer(200, { accounts: [], caller: { kind: 'client', client: 'laptop', refused: ['/teamclaude/peer-links/add', '/teamclaude/account-sync/start', '/teamclaude/update'] } });
    assert.equal(page.byId('acctSync').style.display, 'none');
    assert.equal(page.requests.length, 0);
  }, { storedKey: 'tc-client', autoAnswer: null });
});

test('accountSyncCancelOutcome is quiet when the sign-in stopped, and says when it could not be stopped', () => {
  assert.equal(accountSyncCancelOutcome({ ok: true, cancelled: true, state: 'cancelled' }, 'desk'), null);
  assert.equal(accountSyncCancelOutcome({ ok: true, cancelled: false, state: 'failed' }, 'desk'), null, 'it had ended by itself');
  assert.equal(accountSyncCancelOutcome({ ok: true, cancelled: false, state: 'unknown' }, 'desk'), null);
  const through = accountSyncCancelOutcome({ ok: true, cancelled: false, state: 'finishing' }, 'desk');
  assert.equal(through.kind, 'warn');
  assert.match(through.text, /on desk had already been approved, so it went through\. Sign out there/);
  assert.equal(accountSyncCancelOutcome({ ok: true, cancelled: false, state: 'succeeded' }, 'desk').kind, 'warn');
  const lost = accountSyncCancelOutcome({ ok: false, error: 'desk is unreachable' }, 'desk');
  assert.equal(lost.kind, 'error');
  assert.match(lost.text, /^could not cancel the sign-in on desk: desk is unreachable\. If its link is approved, it still signs in\.$/);
  assert.equal(accountSyncSignInOutcome({ ok: true, state: 'finishing' }).done, false, 'an approved sign-in is still polled');
});

test('Account sync: Cancel before the link arrives cancels it once the server names it', async () => {
  const peers = [{ name: 'desk', url: 'http://100.64.0.2:3456', state: 'online' }];
  await onSettings(async (page) => {
    await page.answer(200, { accounts: [], peers, caller: OPERATOR });
    await page.answerTo('/teamclaude/peer-links', 200, { self: SELF, peers });
    await page.answerTo('/teamclaude/account-sync', 200, SIGNED_IN);
    await page.answerTo('/teamclaude/peers/desk/account-sync', 200, SIGNED_OUT);
    page.click('Set up');
    page.click('Cancel');
    assert.ok(!page.requests.some(r => r.url.endsWith('/cancel')), 'no id to cancel yet');
    await page.answerTo('/teamclaude/peers/desk/account-sync/start', 200, { ok: true, id: 'late', url: 'https://oid.jp/DESK' });
    const cancel = page.requests.find(r => r.url === '/teamclaude/peers/desk/account-sync/cancel');
    assert.ok(cancel, 'the late sign-in is cancelled');
    assert.deepEqual(JSON.parse(cancel.init.body), { id: 'late' });
    assert.equal(page.findLast(e => e.textContent === 'Open callback.net'), undefined, 'its link is never shown');
    await page.answerTo('/teamclaude/peers/desk/account-sync/cancel', 200, { ok: true, cancelled: true, state: 'cancelled' });
  }, { autoAnswer: null, manualTimers: true });
});

test('Account sync: Keep them on this machine is sent while a callback.net sign-in is still waiting', async () => {
  const waiting = {
    ok: true, signedIn: false, user: null, userError: null, sync: {},
    signIn: { id: 'stuck', state: 'waiting' },
    instance: { mode: 'off', peer: null, peers: ['hub'], canHost: true, supported: true },
  };
  await onSettings(async (page) => {
    await page.answer(200, { accounts: [], peers: [], caller: OPERATOR });
    await page.answerTo('/teamclaude/peer-links', 200, { self: SELF, peers: [] });
    await page.answerTo('/teamclaude/account-sync', 200, waiting);
    assert.ok(shown(page, /^Off: this machine keeps its own sign-ins\.$/));
    page.click('Keep them on this machine');
    const mode = page.requests.find(r => r.url === '/teamclaude/account-sync/mode');
    assert.ok(mode, 'local sharing is sent without a cancel first');
    assert.equal(page.requests.some(r => String(r.url).endsWith('/cancel')), false);
    assert.deepEqual(JSON.parse(mode.init.body), { mode: 'host' });
    await page.answerTo('/teamclaude/account-sync/mode', 200, { ok: true, mode: 'host', peer: null });
    assert.ok(shown(page, /^On: this machine keeps the accounts\./));
  }, { autoAnswer: null, manualTimers: true });
});

test('Account sync: while one sign-in is open, no other can be started', async () => {
  const peers = [{ name: 'desk', url: 'http://100.64.0.2:3456', state: 'online' }];
  await onSettings(async (page) => {
    await page.answer(200, { accounts: [], peers, caller: OPERATOR });
    await page.answerTo('/teamclaude/peer-links', 200, { self: SELF, peers });
    await page.answerTo('/teamclaude/account-sync', 200, SIGNED_OUT);
    await page.answerTo('/teamclaude/peers/desk/account-sync', 200, SIGNED_OUT);
    page.click('Turn on account sync');
    await page.answerTo('/teamclaude/account-sync/start', 200, { ok: true, id: 's1', url: 'https://oid.jp/ABC' });
    assert.equal(page.labelled('Set up'), 0, 'the linked instance offers no second sign-in');
    assert.equal(page.labelled('Turn on account sync'), 0);
    page.poll();
    await page.answerTo('/teamclaude/status', 200, { accounts: [], peers, caller: OPERATOR });
    assert.equal(page.labelled('Set up'), 0, 'nor after a poll');
  }, { autoAnswer: null, manualTimers: true });
});

test('Account sync: a cancel that does not take is reported', async () => {
  await onSettings(async (page) => {
    await page.answer(200, { accounts: [], peers: [], caller: OPERATOR });
    await page.answerTo('/teamclaude/peer-links', 200, { self: SELF, peers: [] });
    await page.answerTo('/teamclaude/account-sync', 200, SIGNED_OUT);
    page.click('Turn on account sync');
    await page.answerTo('/teamclaude/account-sync/start', 200, { ok: true, id: 's1', url: 'https://oid.jp/ABC' });
    page.click('Cancel');
    await page.answerTo('/teamclaude/account-sync/cancel', 200, { ok: true, cancelled: false, state: 'finishing' });
    assert.ok(shown(page, /^The sign-in on this machine had already been approved, so it went through\./));
  }, { autoAnswer: null, manualTimers: true });
});

const T0 = 1_800_000_000_000;
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

test('accountState: the route target is routing, any other account that can take requests is serving', () => {
  const status = { defaultTargets: { anthropic: 'a', codex: 'same' }, currentAccounts: { anthropic: 'b' } };
  assert.deepEqual(accountState({ name: 'a', provider: 'anthropic', quota: {} }, status, T0), { state: 'routing', backAt: null, limited: false });
  assert.equal(accountState({ name: 'b', provider: 'anthropic', quota: {} }, status, T0).state, 'serving', 'the cursor is not where requests go');
  assert.equal(accountState({ name: 'same', provider: 'anthropic', quota: {} }, status, T0).state, 'serving', 'a namesake under another provider');
  assert.equal(accountState({ name: 'c', provider: 'anthropic', unavailable: 'cordoned' }, status, T0).state, 'serving', 'a cordoned account still serves its conversations');
  assert.equal(accountState({ name: 'p', provider: 'anthropic', unavailable: 'quota', onExtraUsage: true }, status, T0).state, 'serving', 'past its plan on extra usage');
  assert.equal(accountState({ name: 'p', provider: 'anthropic', unavailable: 'throttled', onExtraUsage: true }, status, T0).state, 'resting', 'extra usage does not lift a throttle');
  assert.equal(accountState({ name: 'old', quota: {} }, { currentAccount: 'old' }, T0).state, 'routing', 'a proxy that names one current account');
});

test('accountState: a resting account is back when the window it spent resets, 7-day first', () => {
  const quota = (u5, u7) => ({ unified5h: u5, unified5hReset: T0 + 57 * MIN, unified7d: u7, unified7dReset: T0 + 50 * HOUR });
  const out = { name: 'x', provider: 'anthropic', unavailable: 'quota' };
  assert.deepEqual(accountState({ ...out, quota: quota(0.4, 0.99) }, {}, T0), { state: 'resting', backAt: T0 + 50 * HOUR, limited: true });
  assert.equal(accountState({ ...out, quota: quota(1, 0.6) }, {}, T0).backAt, T0 + 57 * MIN, 'the 5-hour window when the week has room');
  assert.equal(accountState({ ...out, quota: quota(1, 0.9) }, { switchThreshold: 0.85 }, T0).backAt, T0 + 50 * HOUR, 'the fleet threshold is the limit');
  assert.equal(accountState({ ...out, quota: quota(1, 0.9) }, { switchThresholds: { default: 0.98, unified7d: 0.85 } }, T0).backAt, T0 + 50 * HOUR, 'a weekly entry in the fleet table');
  assert.equal(accountState({ ...out, switchThreshold: 0.98, quota: quota(1, 0.9) }, { switchThresholds: { unified7d: 0.85 } }, T0).backAt, T0 + 57 * MIN, "the account's own default outranks the fleet's weekly entry");
  assert.equal(accountState({ ...out, unavailable: 'exhausted', quota: { unified7d: 1, unified7dReset: T0 - MIN } }, {}, T0).backAt, null, 'a reset already past is not a return time');
  assert.equal(accountState({ ...out, unavailable: 'capped', maxUsage: { unified7d: 0.5 }, quota: quota(0.2, 0.6) }, {}, T0).backAt, T0 + 50 * HOUR, 'a weekly usage cap below the threshold is the limit');
});

test('accountState: a cooldown is back when it ends, and an account needing a person has no return time', () => {
  const until = new Date(T0 + 3 * MIN).toISOString();
  assert.deepEqual(accountState({ name: 't', unavailable: 'throttled', rateLimitedUntil: until }, {}, T0), { state: 'resting', backAt: T0 + 3 * MIN, limited: false });
  assert.deepEqual(accountState({ name: 'e', unavailable: 'error', quota: {} }, {}, T0), { state: 'resting', backAt: null, limited: false });
  assert.deepEqual(accountState({ name: 'tw', unavailable: 'throttled', rateLimitedUntil: until, quota: { unified7d: 1, unified7dReset: T0 + 24 * HOUR } }, {}, T0),
    { state: 'resting', backAt: T0 + 24 * HOUR, limited: true }, 'a spent week outlasts the throttle on top of it');
  const capped = { name: 'ct', unavailable: 'capped', maxUsage: { unified7d: 0.5 }, rateLimitedUntil: new Date(T0 + HOUR).toISOString(), quota: { unified7d: 0.6, unified7dReset: T0 + 5 * MIN } };
  assert.deepEqual(accountState(capped, {}, T0), { state: 'resting', backAt: T0 + HOUR, limited: true }, 'a throttle outlasts the capped window it hides');
});

const FLEET_STATUS = () => ({
  defaultTargets: { anthropic: 'c1', codex: 'x2', grok: 'g1' },
  accounts: [
    { name: 'c1', provider: 'anthropic', quota: { unified5h: 0.2, unified7d: 0.4 } },
    { name: 'c2', provider: 'anthropic', unavailable: 'quota', quota: { unified5h: 1, unified5hReset: T0 + 2 * HOUR, unified7d: 0.5 } },
    { name: 'c3', provider: 'anthropic', unavailable: 'quota', quota: { unified5h: 0.3, unified7d: 1, unified7dReset: T0 + 30 * HOUR } },
    { name: 'c4', provider: 'anthropic', unavailable: 'quota', quota: { unified5h: 1, unified5hReset: T0 + 57 * MIN, unified7d: 0.7 } },
    { name: 'c5', provider: 'anthropic', unavailable: 'throttled', rateLimitedUntil: new Date(T0 + 5 * MIN).toISOString() },
    { name: 'c6', provider: 'anthropic', unavailable: 'error' },
    { name: 'paid', provider: 'anthropic', unavailable: 'quota', onExtraUsage: true, quota: { unified5h: 1, unified7d: 1 } },
    { name: 'off', provider: 'anthropic', disabled: true, unavailable: 'disabled' },
    { name: 'x1', provider: 'codex', unavailable: 'quota', quota: { unified5h: 1, unified5hReset: T0 + 3 * HOUR } },
    { name: 'x2', provider: 'codex', quota: { unified5h: 0.1, unified7d: 0.2 } },
    { name: 'g1', provider: 'grok', quota: { planPeriod: 'monthly', unified7d: 0.9 } },
  ],
});

test('overviewFleet groups the enabled accounts by provider and counts them as the Accounts page does', () => {
  const f = overviewFleet(FLEET_STATUS(), T0);
  assert.deepEqual(f.groups.map(g => [g.label, g.tone, g.accounts.map(a => a.name + ':' + a.state)]), [
    ['Claude', 'claude', ['c1:routing', 'c2:resting', 'c3:resting', 'c4:resting', 'c5:resting', 'c6:resting', 'paid:serving']],
    ['Codex', 'codex', ['x1:resting', 'x2:routing']],
    ['Grok', 'grok', ['g1:routing']],
  ]);
  assert.deepEqual([f.total, f.disabled, f.serving, f.limited, f.blocked], [10, 1, 4, 4, 2]);
  assert.deepEqual(f.uncovered, []);
  assert.deepEqual(f.billing, ['paid']);
});

test('overviewFleet says who is back next, and the weekly room the serving accounts have left', () => {
  const f = overviewFleet(FLEET_STATUS(), T0);
  assert.equal(f.nextBack, T0 + 57 * MIN, 'the soonest spent window, not the throttle');
  assert.deepEqual(f.backNext, [
    { name: 'c5', backAt: T0 + 5 * MIN },
    { name: 'c4', backAt: T0 + 57 * MIN },
    { name: 'c2', backAt: T0 + 2 * HOUR },
  ]);
  assert.equal(f.weekly?.count, 3, 'g1 is on a monthly plan');
  assert.ok(Math.abs((f.weekly?.left ?? 0) - (0.6 + 0.8 + 0) / 3) < 1e-9);
  assert.equal(overviewFleet({ accounts: [{ name: 'a', quota: {} }] }, T0).weekly, null);
});

test('fmtUntil rounds to whole minutes before it splits off the hours', () => {
  assert.equal(fmtUntil(57 * 60), '57m');
  assert.equal(fmtUntil(2 * 3600 - 20), '2h 0m', 'never 1h 60m');
  assert.equal(fmtUntil(3 * 3600 + 21 * 60), '3h 21m');
  assert.equal(fmtUntil(3 * 86400), '3 days');
});

test('trafficScale gives the share of requests that succeeded, and none with no requests', () => {
  assert.equal(trafficScale([{ at: 0, ok: 30, failed: 2 }, { at: 1, ok: 18, failed: 0 }]).rate, 48 / 50);
  assert.equal(trafficScale([{ at: 0, ok: 0, failed: 0 }]).rate, null);
  assert.equal(trafficScale(null).rate, null);
});

// Home (#81). Times are built in local time, the way the page reads them,
// so the expected clocks hold in any time zone. FRI is a Friday at 15:00.
const FRI = new Date(2027, 0, 15, 15, 0).getTime();
const at = (days, hour, minute = 0) => new Date(2027, 0, 15 + days, hour, minute).getTime();

test('homeClock and homeWhen say a time as briefly as stays clear', () => {
  assert.equal(homeClock(at(0, 9, 5)), '09:05');
  assert.equal(homeWhen(at(0, 17, 10), FRI), '17:10', 'today: the clock alone');
  assert.equal(homeWhen(at(2, 20), FRI), 'Sun 20:00', 'this week: the weekday');
  assert.equal(homeWhen(at(9, 20), FRI), 'Sun 24 20:00', 'further out: the date as well');
});

test('homeDayPart says when, the way a person would', () => {
  assert.equal(homeDayPart(at(0, 20), FRI), 'tonight');
  assert.equal(homeDayPart(at(0, 16), FRI), 'this afternoon');
  assert.equal(homeDayPart(at(1, 2), FRI), 'tonight', 'an hour before 05:00 is the night before');
  assert.equal(homeDayPart(at(1, 9), FRI), 'tomorrow morning');
  assert.equal(homeDayPart(at(2, 20), FRI), 'Sunday night');
  assert.equal(homeDayPart(at(3, 3), FRI), 'Sunday night');
  assert.equal(homeDayPart(at(9, 20), FRI), 'on Sun 24 20:00');
});

const HOME_STATUS = () => ({
  defaultTargets: { anthropic: 'demo-a', codex: 'codex-a' },
  traffic: { bucketMs: 10 * MIN, buckets: [{ at: FRI - 20 * MIN, ok: 900, failed: 6 }, { at: FRI - 10 * MIN, ok: 1025, failed: 5 }] },
  sessions: { active: 4, known: 9 },
  clients: { laptop: { requests: 50000, windows: { '24h': { requests: 9412 } } }, 'build-box': { windows: { '24h': { requests: 3108 } } }, idle: { windows: { '24h': { requests: 0 } } } },
  fleetForecast: { allOutAt: at(2, 20), firstBackAt: at(3, 6), boundBy: 'weekly', ratePerDay: 1 },
  fleetForecastState: { reason: 'forecast', covered: 3, eligible: 3 },
  accounts: [
    { name: 'demo-a', email: 'demo-a@example.com', provider: 'anthropic', type: 'oauth', quota: { unified5h: 0.4, unified5hReset: at(0, 17), unified7d: 0.69, unified7dReset: at(3, 18), spend: { usedMinor: 0, currency: 'USD', exponent: 2 } } },
    { name: 'demo-b', email: 'demo-b@example.com', provider: 'anthropic', type: 'oauth', unavailable: 'quota', quota: { unified7d: 1, unified7dReset: at(3, 6) } },
    { name: 'demo-d', email: 'demo-d@example.com', provider: 'anthropic', type: 'oauth', unavailable: 'quota', quota: { unified5h: 1, unified5hReset: at(0, 17, 10), unified7d: 0.42, unified7dReset: at(5, 9) } },
    { name: 'demo-c', email: 'demo-c@example.com', provider: 'anthropic', type: 'oauth', status: 'error', unavailable: 'error', quota: { unified7d: 0.56 } },
    { name: 'gone', provider: 'anthropic', disabled: true, status: 'error' },
    { name: 'codex-a', provider: 'codex', type: 'oauth', quota: { unified7d: 0.37, unified7dReset: at(4, 6) } },
    { name: 'codex-b', provider: 'codex', type: 'oauth', quota: { unified7d: 0.88, unified7dReset: at(5, 18) } },
    { name: 'deepseek', provider: 'anthropic', backend: 'api.deepseek.com', type: 'apikey', quota: { backend: { label: 'Balance', text: '$18.40', utilization: null } } },
  ],
});

test('homeGroups puts each enabled account under its provider, signed-out ones apart', () => {
  const g = homeGroups(HOME_STATUS(), FRI);
  assert.deepEqual(g.map(x => [x.label, x.tone, x.accounts.map(a => a.account.name + ':' + a.state)]), [
    ['Claude', 'claude', ['demo-a:serving', 'demo-b:resting', 'demo-d:resting', 'demo-c:off']],
    ['Codex', 'codex', ['codex-a:serving', 'codex-b:serving']],
    ['Backends', 'backend', ['deepseek:serving']],
  ], 'the disabled account is left out, and so is the empty Grok group');
  assert.equal(g[0].accounts[0].routing, true);
  assert.equal(g[0].accounts[2].backAt, at(0, 17, 10));
});

test('homeHeadline says the forecast and the signed-out accounts in plain words', () => {
  const s = HOME_STATUS();
  assert.equal(homeHeadline(s, homeGroups(s, FRI), 0.994, FRI), 'Claude may run out of room Sunday night. One account is signed out.');
  s.accounts.push({ name: 'x', provider: 'codex', status: 'error' });
  assert.equal(homeHeadline(s, homeGroups(s, FRI), 0.5, FRI), 'Claude may run out of room Sunday night. Requests are failing. 2 accounts are signed out.');
  delete s.fleetForecast;
  s.accounts = s.accounts.filter(a => a.status !== 'error');
  assert.equal(homeHeadline(s, homeGroups(s, FRI), 1, FRI), 'Nothing needs you right now.', 'resting accounts are not news');
  s.accounts = s.accounts.map(a => (a.provider === 'codex' ? { ...a, unavailable: 'quota' } : a));
  assert.equal(homeHeadline(s, homeGroups(s, FRI), 1, FRI), 'Codex has no account with room.');
  s.fleetForecast = { allOutAt: FRI - MIN, firstBackAt: at(0, 17) };
  s.accounts = s.accounts.map(a => (a.provider === 'anthropic' && !a.backend ? { ...a, unavailable: 'quota' } : a));
  assert.equal(homeHeadline(s, homeGroups(s, FRI), 1, FRI), 'Claude is out of room. Codex has no account with room.', 'Claude is said once');
  assert.equal(homeHeadline({ accounts: [] }, [], null, FRI), 'No accounts yet.');
  assert.equal(homeHeadline({ accounts: [{ name: 'a', disabled: true }] }, [], null, FRI), 'Every account is disabled.');
});

test('homeAlert names the signed-out account, Claude first, with a sign-in when the caller may start one', () => {
  const s = HOME_STATUS();
  s.accounts.unshift({ name: 'codex-z', provider: 'codex', type: 'oauth', status: 'error' });
  assert.deepEqual(homeAlert(s, true), {
    title: 'demo-c@example.com is signed out.',
    text: 'It had 44% of its week left. The forecast leaves it out until you sign it in again. 1 more account is signed out.',
    signIn: 'claude', account: 'demo-c', who: 'demo-c@example.com', action: 'Sign in again', href: '#accounts',
  });
  assert.equal(homeAlert(s, false).signIn, null, 'no sign-in where the caller cannot start one');
  const starved = { accounts: [{ name: 'a', provider: 'anthropic', unavailable: 'disabled' }] };
  assert.deepEqual(homeAlert(starved, true), { title: 'Account a is disabled.', text: '', signIn: null, who: null, action: 'See problems', href: '#problems' });
  assert.equal(homeAlert({ accounts: [{ name: 'a', provider: 'anthropic' }] }, true), null);
});

test('homeRunout reads the Claude forecast, says why when there is none, and counts each provider', () => {
  const s = HOME_STATUS();
  const r = homeRunout(s, homeGroups(s, FRI), FRI);
  assert.equal(r.label, 'Claude rotation forecast, 5-hour and weekly limits only');
  assert.equal(r.verdict, 'Claude, Sun 20:00');
  assert.equal(r.tone, 'warn');
  assert.equal(r.why, 'First account expected back Mon 06:00.');
  assert.deepEqual(r.rows, [
    { tone: 'claude', text: 'Claude, 1 of 4 serving', seats: ['serving', 'resting', 'resting', 'off'] },
    { tone: 'codex', text: 'Codex, 2 of 2', seats: ['serving', 'serving'] },
    { tone: 'backend', text: 'Backends, 1 of 1', seats: ['serving'] },
  ]);
  const without = reason => homeRunout({ fleetForecastState: { reason } }, [], FRI);
  assert.equal(without('clear').verdict, 'Not in 14 days');
  assert.equal(without('learning').why, 'The forecast needs 48 hours of readings.');
  assert.equal(without('thin').verdict, 'No forecast yet');
  assert.equal(without('none').verdict, 'No forecast');
  assert.equal(homeRunout({ fleetForecast: { allOutAt: FRI - MIN } }, [], FRI).verdict, 'Claude, out now');
});

test('homeBroken counts the problems, names the signed-out accounts and says how requests went', () => {
  const s = HOME_STATUS();
  const b = homeBroken(s, trafficScale(s.traffic.buckets), '20 m');
  assert.equal(b.verdict, '1 problem');
  assert.equal(b.tone, 'bad');
  assert.equal(b.why, 'demo-c is signed out.');
  assert.equal(b.more, '99.4% of recent requests succeeded.');
  assert.deepEqual(b.rows, [['Succeeded, last 20 m', '99.4%'], ['Failed requests', '11 of 1,936'], ['Signed out', 'demo-c']]);
  assert.deepEqual(b.link, { text: 'Fix it in Accounts', href: '#accounts' });
  const calm = homeBroken({ accounts: [] }, trafficScale(null), '3 h 20 m');
  assert.deepEqual([calm.verdict, calm.why, calm.more, calm.rows], ['No problems', 'No account needs you.', 'No requests in the last 3 h 20 m.', []]);
});

test('homeUsage leads with the busiest client key of the last 24 hours', () => {
  const u = homeUsage(HOME_STATUS());
  assert.equal(u.verdict, 'laptop', 'by the 24-hour window, not the lifetime total');
  assert.equal(u.why, 'Top client key by requests, last 24 h. 4 sessions open.');
  assert.deepEqual(u.rows, [['laptop, 24 h', '9,412 requests'], ['build-box, 24 h', '3,108 requests']]);
  assert.deepEqual(u.total, ['Total with a client key, 24 h', '12,520 requests']);
  assert.deepEqual(homeUsage({ sessions: { active: 1 } }), { verdict: '1 session open', why: 'No client key has sent a request in the last 24 h.', rows: [], total: null });
});

test('homeCost leads with OpenRouter spend over the last 7 full UTC days, once the page holds a reading', () => {
  const now = Date.UTC(2027, 0, 15, 12);
  const day = d => new Date(now - d * 86400000).toISOString().slice(0, 10);
  const days = [0, 1, 2, 3, 4, 5, 6, 7, 8].map(d => ({ date: day(d), cost: d === 0 ? 100 : d === 8 ? 50 : 0.5 + d / 10 }));
  const or = { configured: true, credits: { remaining: 8.1 }, activity: { days } };
  const c = homeCost(HOME_STATUS(), or, { cost: { total: 214.2 } }, now);
  assert.equal(c.label, 'OpenRouter spend, last 7 full UTC days');
  assert.equal(c.verdict, '$6.30', 'yesterday back to a week ago: today and the eighth day are left out');
  assert.deepEqual(c.rows, [
    { label: 'OpenRouter balance', value: '$8.10' },
    { label: 'DeepSeek balance', value: '$18.40' },
    { label: 'Claude extra, month', value: '$0.00' },
    { label: 'Estimated API value, 7 days', value: '≈ $214.20', est: true },
  ]);
  assert.equal(c.why, 'No Claude extra usage this month. DeepSeek bills separately and its spend is not shown.');
});

test('homeCost without an OpenRouter reading leads with Claude extra usage, then the estimate, and says where OpenRouter is', () => {
  const s = HOME_STATUS();
  s.accounts[0].quota.spend = { usedMinor: 1234, currency: 'USD', exponent: 2 };
  const c = homeCost(s, null, null, FRI);
  assert.deepEqual([c.label, c.verdict], ['Claude extra usage, this month', '$12.34']);
  assert.match(c.why, /OpenRouter spend shows here once the OpenRouter tab has read it\.$/);
  const est = homeCost({ accounts: [] }, { configured: false }, { cost: { total: 3 } }, FRI);
  assert.deepEqual([est.label, est.verdict, est.rows, est.why], ['Estimated API value, 7 days', '≈ $3.00', [], '']);
  assert.equal(homeCost({}, null, null, FRI).verdict, '—');
});

test('homeAccountRow draws only what is known: room now, out until a reset, or signed out', () => {
  const [claude, codex, backends] = homeGroups(HOME_STATUS(), FRI);
  const serving = homeAccountRow(claude.accounts[0], FRI);
  assert.equal(serving.name, 'demo-a@example.com');
  assert.equal(serving.plan, 'week 31% left · 5 h 60% left');
  assert.deepEqual(serving.spans, [[FRI, 'nofc']], 'nothing forecast for one account');
  assert.deepEqual(serving.resets, [at(3, 18), at(0, 17)], 'resets at their exact times');
  assert.equal(serving.nowDot, true);
  assert.equal(serving.note, 'Serving now. Week resets Mon 18:00.');
  const weekly = homeAccountRow(claude.accounts[1], FRI);
  assert.deepEqual(weekly.spans, [[FRI, 'rest'], [at(3, 6), 'nofc']]);
  assert.equal(weekly.note, 'Resting at its weekly limit until Mon 06:00.');
  const five = homeAccountRow(claude.accounts[2], FRI);
  assert.deepEqual(five.spans, [[FRI, 'rest'], [at(0, 17, 10), 'nofc']]);
  assert.equal(five.note, 'At its 5-hour limit. Back at 17:10. Week resets Wed 09:00.');
  assert.equal(five.tone, 'warn');
  const off = homeAccountRow(claude.accounts[3], FRI);
  assert.deepEqual([off.spans, off.resets, off.plan, off.note, off.tone], [[[FRI, 'off']], [], 'had 44% of week left', 'Signed out. Sign in to use it.', 'bad']);
  assert.equal(homeAccountRow(codex.accounts[1], FRI).note, 'Low: 12% left. Week resets Wed 18:00.');
  assert.equal(homeAccountRow(codex.accounts[0], FRI).note, 'Serving now. Week resets Tue 06:00.');
  assert.equal(homeAccountRow(backends.accounts[0], FRI).plan, 'Balance: $18.40');
});

test('homePoolRow draws the fleet forecast with its gap to scale, and the reason when there is none', () => {
  const s = HOME_STATUS();
  const pool = homePoolRow(s, FRI);
  assert.equal(pool.plan, '5-hour and weekly forecast · covers 3 of 3 signed-in accounts');
  assert.deepEqual(pool.spans, [[FRI, 'serve'], [at(2, 20), 'gap'], [at(3, 6), 'nofc']], 'room, then the gap from run-out to the first account back, then unforecast time');
  assert.equal(pool.note, 'Rotation may run out of room about Sun 20:00, mostly on weekly limits. First account expected back Mon 06:00.');
  assert.equal(pool.tone, 'warn');
  s.fleetForecast = { allOutAt: FRI - HOUR, firstBackAt: at(0, 17), boundBy: '5h' };
  assert.deepEqual(homePoolRow(s, FRI).spans, [[FRI, 'gap'], [at(0, 17), 'nofc']]);
  assert.equal(homePoolRow(s, FRI).note, 'Rotation is out of room now. First account expected back 17:00.');
  const clear = homePoolRow({ fleetForecastState: { reason: 'clear', covered: 2, eligible: 3 } }, FRI);
  assert.deepEqual([clear.spans, clear.note, clear.plan], [[[FRI, 'serve']], 'Not forecast to run out of room in 14 days.', '5-hour and weekly forecast · covers 2 of 3 signed-in accounts']);
  assert.deepEqual(homePoolRow({ fleetForecastState: { reason: 'learning' } }, FRI).spans, [[FRI, 'nofc']]);
});

test('homeEvents keeps the newest account events and leaves out the request lines', () => {
  const events = [{ id: 1, kind: 'rotation' }, { id: 2, kind: 'usage' }, { id: 3, kind: 'auth' }, { id: 4, kind: 'usage' }, { id: 5, kind: 'signin' }];
  assert.deepEqual(homeEvents(events, 2).map(e => e.id), [5, 3]);
  assert.deepEqual(homeEvents(null, 4), []);
});

test('the Home helpers run in the page\'s own scope', () => {
  const script = inlineScripts(renderDashboardHtml()).at(-1);
  const bundle = script.slice(script.indexOf('var STARVED_MIN'), script.indexOf('function el('));
  const names = ['accountState', 'overviewFleet', 'trafficScale', 'homeGroups', 'homeHeadline', 'homeAlert', 'homeRunout', 'homeBroken', 'homeUsage', 'homeCost', 'homeAccountRow', 'homePoolRow'];
  const isolated = new Function(`${bundle}; return { ${names.join(', ')} };`)();
  const s = HOME_STATUS();
  const groups = homeGroups(s, FRI);
  assert.deepEqual(isolated.homeGroups(s, FRI), groups);
  assert.equal(isolated.homeHeadline(s, groups, 1, FRI), homeHeadline(s, groups, 1, FRI));
  assert.deepEqual(isolated.homeAlert(s, true), homeAlert(s, true));
  assert.deepEqual(isolated.homeRunout(s, groups, FRI), homeRunout(s, groups, FRI));
  assert.deepEqual(isolated.homeBroken(s, trafficScale(s.traffic.buckets), '20 m'), homeBroken(s, trafficScale(s.traffic.buckets), '20 m'));
  assert.deepEqual(isolated.homeUsage(s), homeUsage(s));
  assert.deepEqual(isolated.homeCost(s, null, null, FRI), homeCost(s, null, null, FRI));
  assert.deepEqual(isolated.homeAccountRow(groups[0].accounts[2], FRI), homeAccountRow(groups[0].accounts[2], FRI));
  assert.deepEqual(isolated.homePoolRow(s, FRI), homePoolRow(s, FRI));
});

const OV_STATUS = () => ({
  server: { version: '9.9.9', uptimeSeconds: 120 },
  defaultTargets: { anthropic: 'a' },
  traffic: { bucketMs: 600000, buckets: [{ at: Date.now() - 600000, ok: 40, failed: 1 }, { at: Date.now(), ok: 19, failed: 0 }] },
  sessions: { active: 1, known: 2 },
  accounts: [
    { name: 'a', provider: 'anthropic', quota: { unified5h: 0.2, unified7d: 0.3 } },
    { name: 'b', provider: 'anthropic', unavailable: 'quota', quota: { unified5h: 1, unified5hReset: Date.now() + 57 * MIN, unified7d: 0.5 } },
  ],
});

test('Home is the landing page: it reads status, then this proxy\'s event log and 7-day history, and never OpenRouter', async () => {
  const page = bootPage({ hash: '' });
  assert.deepEqual(page.requests.map(r => r.url), ['/teamclaude/status'], 'nothing else before the first status');
  await page.answer(200, OV_STATUS());
  assert.equal(page.byId('page-overview').style.display, '');
  assert.equal(page.byId('page-quota').style.display, 'none');
  assert.match(page.byId('hmHeadline').textContent, /^Next reset in /);
  assert.match(page.byId('hmMeta').textContent, /^Live · updated .+ · 2 accounts$/);
  assert.equal(page.byId('hmAlert').style.display, 'none', 'nothing needs the owner');
  assert.deepEqual(page.requests.map(r => r.url), ['/teamclaude/logs?after=0', '/teamclaude/insights?range=7d']);
  assert.ok(page.findLast(e => e.textContent === 'Reading the event log…'), 'the list says it is reading');
  await page.answerTo('/teamclaude/logs?after=0', 200, { generation: 'g', lastId: 2, events: [
    { id: 1, kind: 'rotation', at: new Date().toISOString(), provider: 'anthropic', message: 'Switched from b to a', reason: 'b reached its weekly threshold' },
    { id: 2, kind: 'usage', at: new Date().toISOString(), status: 200 },
  ] });
  assert.ok(page.findLast(e => e.textContent === 'Switched from b to a'), 'the event is listed');
  await page.answerTo('/teamclaude/insights?range=7d', 200, { range: '7d', cost: { total: 12 } });
  assert.ok(page.findLast(e => e.textContent === '≈ $12.00'), 'the cost card shows the estimate');
  assert.ok(!page.requests.some(r => r.url.includes('openrouter')), 'Home leaves openrouter.ai alone');
});

test('Home draws the four answer cards, each a link to its page', async () => {
  const page = bootPage({ hash: '' });
  await page.answer(200, OV_STATUS());
  const cards = page.built.filter(e => e.className === 'hmanswer');
  assert.deepEqual(cards.map(c => c.href), ['#quota', '#problems', '#clients', '#spend']);
  for (const q of ['Will I run out?', 'Is anything broken?', "What's using it?", "What's it costing?"]) assert.ok(page.findLast(e => e.textContent === q), q);
  assert.ok(page.findLast(e => e.textContent === 'Claude, 1 of 2 serving'));
  assert.ok(page.findLast(e => e.textContent === 'No problems'));
  assert.ok(page.findLast(e => e.textContent === 'Requests, last 20 m'), 'the chart says its window');
});

test('Home alerts on a signed-out account, and its button starts the sign-in', async () => {
  const page = bootPage({ hash: '' });
  const s = OV_STATUS();
  s.accounts.push({ name: 'c', email: 'c@example.com', provider: 'anthropic', type: 'oauth', status: 'error', unavailable: 'error' });
  await page.answer(200, s);
  assert.equal(page.byId('hmAlert').style.display, '');
  assert.equal(page.byId('hmAlertTitle').textContent, 'c…@…1fcm1ej is signed out.');
  assert.equal(page.byId('hmAlertBtn').textContent, 'Sign in again');
  assert.equal(page.byId('problems').style.display, 'none', 'Home carries its own alert, not the page-wide banner');
  page.byId('hmAlertBtn').fire('click');
  assert.ok(page.requests.some(r => r.url === '/teamclaude/login/start'), 'the sign-in started');
});

test('a failed status read marks Home as not reachable', async () => {
  const page = bootPage({ hash: '' });
  await page.answer(200, OV_STATUS());
  page.poll();
  await page.answerTo('/teamclaude/status', 500, { error: 'boom' });
  assert.equal(page.byId('hmMeta').textContent, 'Not reachable');
  assert.equal(page.byId('health').textContent, 'Unreachable');
  assert.match(page.byId('attention').textContent, /last known status/);
  page.poll();
  await page.answerTo('/teamclaude/status', 200, OV_STATUS());
  assert.match(page.byId('hmMeta').textContent, /^Live/);
  assert.match(page.byId('health').textContent, /Running/);
  assert.doesNotMatch(page.byId('attention').textContent, /last known status/);
});

test('Home says when the traffic window is empty', async () => {
  const page = bootPage({ hash: '' });
  const s = OV_STATUS();
  s.traffic.buckets = [{ at: Date.now(), ok: 0, failed: 0 }];
  await page.answer(200, s);
  assert.equal(page.labelled('No requests in the last 10 m.'), 1);
});

test('requestStrip keeps a Claude and a Codex account with one name apart', () => {
  const events = [
    { kind: 'usage', account: 'same', provider: 'anthropic', status: 200 },
    { kind: 'usage', account: 'same', provider: 'codex', status: 500 },
  ];
  assert.deepEqual(requestStrip(events, 'same', 2, 'anthropic').slots, [null, 'ok']);
  assert.deepEqual(requestStrip(events, 'same', 2, 'codex').slots, [null, 'failed']);
});

test('requestStrip pads an account with fewer requests than slots at the start, oldest first', () => {
  const events = [
    { kind: 'usage', account: 'a', status: 200 },
    { kind: 'usage', account: 'b', status: 500 },
    { kind: 'rotation', account: 'a' },
    { kind: 'usage', account: 'a', status: 429 },
    { kind: 'usage', account: 'a', status: null },
    { kind: 'usage', account: 'a', status: 201 },
  ];
  const st = requestStrip(events, 'a', 6);
  assert.deepEqual(st.slots, [null, null, 'ok', 'failed', 'failed', 'ok']);
  assert.deepEqual([st.count, st.ok, st.rate], [4, 2, 0.5]);
  assert.deepEqual(requestStrip(events, 'a', 2).slots, ['failed', 'ok'], 'only the last n');
  assert.deepEqual(requestStrip([], 'a', 3), { slots: [null, null, null], rate: null, count: 0, ok: 0 });
});

test('accountFilter counts each tab under the status and search, and each status under the tab', () => {
  const accounts = [
    { name: 'c1', provider: 'anthropic' },
    { name: 'c2', provider: 'anthropic', disabled: true },
    { name: 'x1', provider: 'codex', unavailable: 'throttled' },
    { name: 'd1', provider: 'anthropic', backend: 'api.deepseek.com', unavailable: 'cordoned' },
  ];
  const all = accountFilter(accounts, {});
  assert.deepEqual(all.tabs.map(t => [t.key, t.count]), [['all', 4], ['anthropic', 2], ['codex', 1], ['backend:api.deepseek.com', 1]]);
  assert.deepEqual(all.states.map(st => [st.key, st.count]), [['all', 4], ['enabled', 3], ['disabled', 1], ['problem', 1]]);
  assert.deepEqual(all.empty, ['grok'], 'a sign-in provider with no account is named while nothing is filtered');

  const problems = accountFilter(accounts, { state: 'problem' });
  assert.deepEqual(problems.shown.map(a => a.name), ['x1'], 'a cordon is not a problem');
  assert.deepEqual(problems.tabs.map(t => t.count), [1, 0, 1, 0]);
  assert.deepEqual(problems.empty, []);

  const claude = accountFilter(accounts, { tab: 'anthropic' });
  assert.deepEqual(claude.states.map(st => st.count), [2, 1, 1, 0]);
  assert.deepEqual(claude.shown.map(a => a.name), ['c1', 'c2']);
});

test('accountFilter searches the name, provider and status text, and falls back to All', () => {
  const accounts = [
    { name: 'work', provider: 'codex' },
    { name: 'home', provider: 'anthropic', unavailable: 'throttled' },
    { name: 'spare', provider: 'anthropic', disabled: true },
  ];
  assert.deepEqual(accountFilter(accounts, { query: ' WOR ' }).shown.map(a => a.name), ['work']);
  assert.deepEqual(accountFilter(accounts, { query: 'claude' }).shown.map(a => a.name), ['home', 'spare'], 'by the tab name');
  assert.deepEqual(accountFilter(accounts, { query: '429' }).shown.map(a => a.name), ['home'], 'by the blocked reason');
  assert.deepEqual(accountFilter(accounts, { query: 'disabled' }).shown.map(a => a.name), ['spare']);
  const gone = accountFilter(accounts, { tab: 'grok', state: 'nonsense' });
  assert.equal(gone.tab, 'all', 'a tab the fleet no longer has');
  assert.equal(gone.state, 'all');
  assert.deepEqual(accountFilter(accounts, {}).shown.map(a => a.name), ['home', 'spare', 'work'], 'Claude first, then Codex');
  assert.deepEqual(ACCOUNT_STATES.map(st => st.label), ['All', 'Enabled', 'Disabled', 'Problem']);
});

test('accountCard: type and plan, state badges, and why it cannot serve', () => {
  const now = Date.now();
  const card = accountCard({ name: 'a', provider: 'anthropic', type: 'oauth', plan: 'max', quota: { unified5h: 0.25, unified5hReset: now + 3600e3, unified7d: 0.5 } }, true, now);
  assert.equal(card.sub, 'oauth · max');
  assert.equal(card.provider, 'Claude');
  assert.equal(card.tone, 'claude');
  assert.deepEqual(card.badges.map(b => b.text), ['current']);
  assert.equal(card.why, null);
  assert.deepEqual(card.meters.map(m => [m.label, m.left]), [['5-hour limit', 0.75], ['7-day limit', 0.5]]);

  const cordoned = accountCard({ name: 'b', type: 'apikey', cordoned: true, unavailable: 'cordoned', quota: {} }, false, now);
  assert.equal(cordoned.sub, 'apikey');
  assert.deepEqual(cordoned.badges, [{ cls: 'cordoned', text: 'cordoned', title: UNAVAILABLE_TEXT.cordoned }]);
  assert.equal(cordoned.why, null, 'a cordon keeps its reason on hover');
  assert.match(cordoned.text, /quota unknown/);

  const blocked = accountCard({ name: 'c', provider: 'codex', unavailable: 'throttled', quota: {} }, false, now);
  assert.deepEqual(blocked.badges.map(b => b.text), ['blocked']);
  assert.equal(blocked.why, UNAVAILABLE_TEXT.throttled);
  assert.equal(accountCard({ name: 'd', disabled: true, unavailable: 'disabled' }, false, now).badges.map(b => b.text).join(), 'disabled');

  const billed = accountCard({ name: 'e', unavailable: 'quota', onExtraUsage: true, quota: {} }, false, now);
  assert.deepEqual(billed.badges.map(b => b.text), ['extra usage'], 'serving on extra usage is not blocked');
  assert.equal(billed.why, null);
  const throttled = accountCard({ name: 'g', unavailable: 'throttled', onExtraUsage: true, quota: {} }, false, now);
  assert.deepEqual(throttled.badges.map(b => b.text), ['blocked'], 'extra usage lifts only a quota block');
  assert.deepEqual(accountCard({ name: 'h', unavailable: 'upstream-rejected', onExtraUsage: true, quota: {} }, false, now).badges.map(b => b.text), ['extra usage'],
    'upstream refusing the plan is a spent plan too');
  const twoWindows = { name: 'w', backend: 'api.z.ai', quota: { backend: { label: 'Plan', text: '5h 40%', utilization: 0.6, at: now,
    windows: { fiveHour: { utilization: 0.4, resetAt: null }, weekly: { utilization: 0.6, resetAt: null } } } } };
  const packed = accountMeters(twoWindows, undefined, now).slots.filter(Boolean).map(m => m.label);
  assert.equal(packed.length, 2, 'the fixture reports two backend windows');
  assert.deepEqual(accountCard(twoWindows, false, now).meters.map(m => m.label), packed, 'a backend\'s session and weekly readings both show');
  const credit = { name: 'k', type: 'apikey', credit: { usedFraction: 0.3, cycleEnd: now + 864e5 }, quota: { tokensLimit: 100, tokensRemaining: 40 } };
  assert.deepEqual(accountCard(credit, false, now).meters.map(m => m.label), ['Tokens', 'Prepaid credit']);
  const planCredit = { name: 'p', type: 'apikey', credit: { usedFraction: 0.3, cycleEnd: now + 864e5 }, quota: { unified5h: 0.2, unified7d: 0.4 } };
  assert.deepEqual(accountCard(planCredit, false, now).meters.map(m => m.label), ['5-hour limit', '7-day limit', 'Prepaid credit']);
  assert.deepEqual(accountCard({ name: 'f', backend: 'api.deepseek.com', quota: { tokensLimit: 100, tokensRemaining: 40 } }, false, now).meters.map(m => m.label), ['Tokens'],
    'an account metered another way shows what it has');
  assert.equal(accountStatusText({ unavailable: 'throttled' }), UNAVAILABLE_TEXT.throttled);
});

test('the Accounts helpers run in the page\'s own scope', () => {
  const script = inlineScripts(renderDashboardHtml()).at(-1);
  const bundle = script.slice(script.indexOf('var STARVED_MIN'), script.indexOf('function el('));
  const isolated = new Function('UNAVAILABLE_TEXT', `${bundle}; return { accountFilter, accountCard };`)(UNAVAILABLE_TEXT);
  const accounts = [{ name: 'a', provider: 'codex', unavailable: 'throttled', quota: { unified5h: 0.5 } }, { name: 'b', provider: 'anthropic' }];
  assert.deepEqual(isolated.accountFilter(accounts, { state: 'problem' }), accountFilter(accounts, { state: 'problem' }));
  assert.deepEqual(isolated.accountCard(accounts[0], false, 0), accountCard(accounts[0], false, 0));
});

const AC_STATUS = () => ({
  currentAccounts: { anthropic: 'a' },
  accounts: [
    { name: 'a', provider: 'anthropic', type: 'oauth', plan: 'max', quota: { unified5h: 0.2, unified7d: 0.3 } },
    { name: 'b', provider: 'anthropic', type: 'apikey', unavailable: 'throttled', quota: {} },
    { name: 'c', provider: 'codex', type: 'oauth', disabled: true, unavailable: 'disabled', quota: {} },
  ],
});
const cardNames = (page) => page.built.filter(e => e.className === 'acname').map(e => e.textContent);

test('the Accounts page reads the event log while open, and draws each card\'s recent requests', async () => {
  const page = bootPage({ hash: '#accounts' });
  await page.answer(200, AC_STATUS());
  assert.equal(page.byId('acSummary').textContent, '3 accounts · 1 serving');
  assert.deepEqual(page.requests.map(r => r.url), ['/teamclaude/logs?after=0']);
  await page.answer(200, { generation: 'g', lastId: 3, events: [
    { id: 1, kind: 'usage', account: 'a', provider: 'anthropic', status: 200 },
    { id: 2, kind: 'usage', account: 'a', provider: 'anthropic', status: 500 },
    { id: 3, kind: 'usage', account: 'a', provider: 'codex', status: 200 },
  ] });
  assert.ok(page.findLast(e => e.textContent === '1 ok'), "the Claude account's own requests, not a namesake's");
  assert.ok(page.findLast(e => e.textContent === '1 failed' && e.className === 'bad'));
  assert.ok(page.findLast(e => e.textContent === '50.0%'));
  page.click('Limits');
  page.poll();
  await page.answer(200, AC_STATUS());
  assert.equal(page.requests.length, 0, 'another page reads status alone');
});

test('a key the event log refuses keeps the Accounts page and its key, without the strips', async () => {
  const page = bootPage({ hash: '#accounts', storedKey: 'tc-client' });
  await page.answer(200, AC_STATUS());
  await page.answerTo('/teamclaude/logs?after=0', 403, { error: 'refused' });
  assert.equal(page.store.get('teamclaude-dashboard-key'), 'tc-client');
  assert.equal(page.byId('keybox').style.display, 'none');
  assert.equal(page.byId('acNote').textContent, 'This key may not read the request log, so recent requests are not shown.');
  assert.equal(page.byId('acNote').style.display, '');
  assert.equal(page.findLast(e => e.className === 'acreq'), undefined, 'no strip is drawn');
  page.poll();
  await page.answer(200, AC_STATUS());
  assert.equal(page.requests.length, 0, 'and the log is not asked again');
});

test('leaving the Accounts page before the event log refuses its key keeps the key', async () => {
  const page = bootPage({ hash: '#accounts', storedKey: 'tc-client' });
  await page.answer(200, AC_STATUS());
  page.click('Limits');
  await page.answerTo('/teamclaude/logs?after=0', 403, { error: 'refused' });
  assert.equal(page.store.get('teamclaude-dashboard-key'), 'tc-client');
  assert.equal(page.byId('keybox').style.display, 'none');
});

test('a successful log read after a refusal brings the Accounts strips back', async () => {
  const page = bootPage({ hash: '#accounts', storedKey: 'tc-client' });
  await page.answer(200, AC_STATUS());
  await page.answerTo('/teamclaude/logs?after=0', 403, { error: 'refused' });
  assert.equal(page.byId('acNote').style.display, '');
  page.click('Diagnostics');
  await page.answerTo('/teamclaude/logs?after=0', 200, { generation: 'g', lastId: 1, events: [{ id: 1, kind: 'usage', account: 'a', provider: 'anthropic', status: 200 }] });
  page.click('Accounts');
  await page.answerTo('/teamclaude/logs?after=1', 200, { generation: 'g', lastId: 1, events: [] });
  assert.equal(page.byId('acNote').style.display, 'none');
  assert.ok(page.findLast(e => e.textContent === '100.0%'), 'the strip and its share are back');
});

test('the Accounts filters narrow the cards and survive the poll', async () => {
  const page = bootPage({ autoAnswer: EMPTY_LOG_FOR_SIGN_IN });
  await page.answer(200, AC_STATUS());
  assert.deepEqual(cardNames(page), ['a', 'b', 'c']);
  assert.ok(page.built.some(e => e.textContent === 'No Grok accounts yet. Use Sign in above to add one.'), 'a provider with none still says where a sign-in lands');

  page.findLast(e => e.textContent === 'Problem' && e.listens('click')).fire('click');
  const since = page.built.length;
  page.poll();
  await page.answer(200, AC_STATUS());
  const drawn = page.built.slice(since).filter(e => e.className === 'acname').map(e => e.textContent);
  assert.deepEqual(drawn, ['b'], 'the status filter holds across a poll');
  assert.ok(page.built.slice(since).some(e => e.className === 'blocked' && e.textContent === UNAVAILABLE_TEXT.throttled));
  assert.equal(page.findLast(e => e.textContent === 'Problem' && e.listens('click')).className, 'chip sel');

  page.findLast(e => e.textContent === 'All' && /^chip/.test(e.className)).fire('click');
  const search = page.byId('acSearch');
  search.value = 'Codex';
  search.fire('input');
  const at = page.built.length;
  page.poll();
  await page.answer(200, AC_STATUS());
  assert.deepEqual(page.built.slice(at).filter(e => e.className === 'acname').map(e => e.textContent), ['c'], 'the search holds across a poll');
  search.value = 'nobody';
  search.fire('input');
  assert.ok(page.findLast(e => e.textContent === 'No accounts match these filters.'));
});

test('each card keeps the controls its Accounts row had', async () => {
  const page = bootPage({ autoAnswer: EMPTY_LOG_FOR_SIGN_IN });
  await page.answer(200, AC_STATUS());
  page.findLast(e => e.textContent === 'Disable' && e.listens('click')).fire('click');
  assert.equal(page.requests[0].url, '/teamclaude/disable');
  assert.equal(JSON.parse(page.requests[0].init.body).account, 'b');
  for (const label of ['Enable', 'Cordon', 'Prioritize', 'Deprioritize', 'Remove']) {
    assert.ok(page.findLast(e => e.textContent === label && e.listens('click')), label);
  }
});

// The OpenRouter page: a read still out when a new key is saved belongs to
// the old key, and a failed removal is said where the Remove button is, not
// in the key form, which is hidden while the account reads.
const openRouterRead = (/** @type {number} */ remaining) => ({
  configured: true, at: Date.now(),
  credits: { purchased: 10, used: 10 - remaining, remaining },
  activity: { error: 'OpenRouter answered HTTP 502', status: 502 },
});

test('the OpenRouter page drops a read that was out when a new key was saved, and asks again', async () => {
  const page = bootPage();
  await page.answer(200, { accounts: [] });
  page.click('OpenRouter');
  assert.deepEqual(page.requests.map(r => r.url), ['/teamclaude/openrouter']);
  page.byId('orKey').value = 'sk-or-v1-new';
  page.byId('orForm').fire('submit', { preventDefault() {} });
  await page.answerTo('/teamclaude/openrouter-key', 200, { ok: true, configured: true });
  const before = page.built.length;
  await page.answerTo('/teamclaude/openrouter', 200, openRouterRead(1));
  assert.ok(!page.built.slice(before).some(e => e.textContent === '$1.00'), "the old key's balance is not drawn");
  assert.deepEqual(page.requests.map(r => r.url), ['/teamclaude/openrouter'], 'asked again for the new key');
  await page.answer(200, openRouterRead(2));
  assert.ok(page.built.slice(before).some(e => e.textContent === '$2.00'), "the new key's balance is drawn");
});

test('a failed key removal on the OpenRouter page is reported beside the Remove button', async () => {
  const page = bootPage({ manualTimers: true });
  await page.answer(200, { accounts: [] });
  page.click('OpenRouter');
  await page.answerTo('/teamclaude/openrouter', 200, openRouterRead(5));
  assert.equal(page.byId('orSetup').style.display, 'none', 'the key form is hidden while the account reads');
  page.byId('orRemove').fire('click');
  assert.deepEqual(page.requests, [], 'the first click only arms it');
  page.byId('orRemove').fire('click');
  await page.answerTo('/teamclaude/openrouter-key', 500, { ok: false, error: 'the config file is read-only' });
  assert.equal(page.byId('orFootStatus').textContent, 'The key was not removed: the config file is read-only');
});

test('returns count only the last blocking shared reset, once per account', () => {
  const now = Date.now();
  const hour = 3600000;
  const at = h => now + h * hour;
  const account = (name, quota, other = {}) => ({ name, quota, unavailable: 'quota', ...other });
  const plan = resetPlan({ accounts: [
    account('both', { unified5h: 1, unified5hReset: at(2), unified7d: 1, unified7dReset: at(42) }),
    account('short', { unified5h: 0.98, unified5hReset: at(3) }),
    account('boundary', { unified7d: 1, unified7dReset: at(72) }),
    account('later', { unified7d: 1, unified7dReset: at(73) }),
    account('unknown', { unified5h: 1, unified7d: 1, unified7dReset: at(2) }),
    account('disabled', { unified5h: 1, unified5hReset: at(1) }, { disabled: true }),
    account('login', { unified5h: 1, unified5hReset: at(1) }, { status: 'error', unavailable: 'error' }),
    account('model', { unified7dFable: 1, unified7dFableReset: at(0.5) }, { unavailable: null }),
    account('low', { unified5h: 0.8, unified5hReset: at(4) }, { unavailable: null }),
  ] }, now, 0.8);
  assert.deepEqual(plan.days, [1, 1, 1]);
  assert.equal(plan.low, 5);
  assert.equal(plan.unknown, 1);
  assert.equal(plan.resets[0].label, 'Fable');
  assert.equal(plan.rows.find(r => r.account.name === 'both').back, at(42));
  assert.equal(plan.rows.find(r => r.account.name === 'low').label, 'Near limit');
});

test('the overview exposes the low filter and a session pin resolves to its provider', async () => {
  const page = bootPage({ hash: '#overview' });
  const s = OV_STATUS();
  s.sessions = { agents: 1, items: [{ session: 'work', active: true, pins: { opus: 0 } }] };
  await page.answer(200, { ...s, requestsPerMinute: 7 });
  assert.equal(page.byId('liveRate').textContent, '7 req/min');
  assert.equal(page.byId('returnCount').textContent, '1');
  assert.equal(page.byId('lowSeats').textContent, 'Low on 5-hour · 1');
  assert.ok(page.findLast(e => e.textContent === 'a · Claude'));
  const start = page.built.length;
  page.byId('lowSeats').fire('click');
  assert.ok(page.built.slice(start).some(e => e.textContent === 'b'));
  assert.ok(!page.built.slice(start).some(e => e.textContent === 'a'));
});

test('API budgets share one reset and never trigger a five-hour warning', async () => {
  const now = Date.now();
  const resetsAt = new Date(now + 60000).toISOString();
  for (const quota of [
    { tokensLimit: 100, tokensRemaining: 0 },
    { requestsLimit: 50, requestsRemaining: 0 },
    { tokensLimit: 100, tokensRemaining: 0, requestsLimit: 50, requestsRemaining: 0 },
  ]) {
    const s = { accounts: [{ type: 'apikey', name: 'work', unavailable: 'quota', quota: { ...quota, resetsAt } }] };
    const plan = resetPlan(s, now, 0.8);
    assert.equal(plan.low, 0);
    assert.deepEqual(plan.days, [1, 0, 0]);
    assert.equal(plan.resets.length, 1);
    assert.equal(plan.resets[0].at, now + 60000);
    assert.equal(plan.rows[0].label, 'Out of quota');
    assert.deepEqual(plan.rows[0].meters.map(m => m.label), [quota.tokensLimit && 'Tokens', quota.requestsLimit && 'Requests'].filter(Boolean));
  }
  const page = bootPage({ hash: '#overview' });
  await page.answer(200, { accounts: [{ name: 'work', type: 'apikey', unavailable: 'quota', quota: { tokensLimit: 10, tokensRemaining: 0, resetsAt } }] });
  assert.equal(page.byId('returnCount').textContent, '1');
  assert.ok(page.findLast(e => e.textContent === 'Tokens · 100% used'));
});

test('subscription peaks count current readings independently of readiness and plan exemptions', () => {
  const now = Date.now();
  const login = { provider: 'anthropic', type: 'oauth', plan: 'Max' };
  const accounts = [
    { ...login, quota: { unified5h: 0, unified7d: 0.4 } },
    { ...login, unavailable: 'quota', quota: { unified5h: 0.2, unified7d: 1 } },
    { ...login, cordoned: true, quota: { unified5h: 1, unified5hReset: now, weeklyWindowStated: false } },
    { ...login, disabled: true, quota: { unified5h: 1 } },
    { ...login, type: 'apikey' }, { ...login, backend: 'demo.invalid' },
    { ...login, provider: 'codex', quota: { resetCredits: { available: 2, seenAt: now } } },
    { ...login, provider: 'codex', quota: { resetCredits: { available: 1, seenAt: now, expiresAt: now } } },
  ];
  assert.deepEqual(subscriptionStatus(accounts, 'anthropic', now), {
    total: 4, enabled: 3, ready: 1, plans: ['Max'], credits: null,
    windows: [
      { label: '5-hour', read: 2, expected: 3, peak: 0.2 },
      { label: '7-day', read: 2, expected: 2, peak: 1 },
    ],
  });
  const codex = subscriptionStatus(accounts, 'codex', now);
  assert.deepEqual(codex.credits, { accounts: 2, left: 2 });
  assert.equal(codex.windows[0].peak, null, 'unread differs from zero');
});

test('T3 Code reads only the status already available to this caller', async () => {
  const page = bootPage({ hash: '#t3' });
  await page.answer(200, { accounts: [], sessions: { active: 3 } });
  assert.equal(page.byId('page-t3').style.display, '');
  assert.equal(page.byId('agentActivity').textContent, '3 active conversations · Counts only');
  assert.equal(page.byId('agentMode').textContent, 'Mode unavailable');
  assert.equal(page.byId('agentPacing').textContent, 'Pacing unknown');
  assert.equal(page.requests.length, 0);
  page.poll();
  await page.answer(200, { accounts: [], sessions: { active: 0, items: [] }, pacing: false, dashboardSettings: { mcp: 'read' } });
  assert.equal(page.byId('agentMode').textContent, 'Read only');
  assert.equal(page.byId('agentPacing').textContent, 'Pacing off');
  assert.equal(page.byId('agentActivity').textContent, '0 active conversations · Details available');
  assert.equal(page.requests.length, 0);
});

test('masked logins remain distinct across request histories and editing a route', async () => {
  const names = ['demo1@example.com', 'demo2@example.com'];
  const log = new EventLog();
  names.forEach((account, i) => log.add({ account, kind: 'usage', type: 'request', status: i ? 429 : 200,
    message: 'account_id=private-value password=private-value ' + account, agent: 'acct_' + 'a'.repeat(24) }));
  const events = log.since().events;
  assert.doesNotMatch(JSON.stringify(events), /@example|private-value|acct_aaa/);
  assert.deepEqual(requestStrip(events, names[0], 1).slots, ['ok']);
  assert.deepEqual(requestStrip(events, names[1], 1).slots, ['failed']);
  const page = bootPage({ hash: '#routing' });
  const rule = { name: 'Demo', match: ['*'], accounts: names };
  await page.answer(200, { accounts: names.map(name => ({ name, provider: 'codex', type: 'oauth' })),
    currentAccounts: { codex: names[0] }, dashboardSettings: { rules: [rule] } });
  page.click('Edit');
  assert.doesNotMatch(page.byId('activeNames').title, /@example/);
  assert.equal(page.byId('ruleAccounts').value, events.map(e => e.account).join(', '));
  page.byId('ruleSave').fire('click');
  const save = page.requests.find(r => r.url === '/teamclaude/dashboard-setting');
  assert.deepEqual(JSON.parse(save.init.body), { setting: 'rule', ...rule });
});

test('Grok device sign-in checks a code locally without printing it or the approval link', async () => {
  const page = bootPage({ autoAnswer: EMPTY_LOG_FOR_SIGN_IN, manualTimers: true });
  await page.answer(200, { accounts: [] });
  await signInVia(page, 'Grok');
  const url = 'https://demo.invalid/approve';
  const userCode = 'example-code';
  await page.answer(200, { ok: true, id: 'abc', provider: 'grok', url, userCode });
  assert.ok(!page.built.some(e => [userCode, url].includes(e.value) || [userCode, url].includes(e.textContent)));
  const verify = page.findLast(e => e.type === 'password' && e.listens('input'));
  assert.ok(verify);
  const pending = page.requests.length;
  verify.value = 'different';
  verify.fire('input');
  assert.equal(page.labelled('Codes do not match yet.'), 1);
  verify.value = userCode;
  verify.fire('input');
  assert.equal(page.labelled('Codes match.'), 1);
  assert.equal(page.requests.length, pending);
});

test('reset calendar ranks every account by its first actual reset, including shared API budgets and backend windows', () => {
  const now = Date.now();
  const hour = 3600000;
  const list = resetCalendar([
    { name: 'balance', type: 'apikey', backend: 'api.deepseek.com', quota: { backend: { label: 'Balance', text: '$5' } } },
    { name: 'key', type: 'apikey', quota: { tokensLimit: 10, tokensRemaining: 6, requestsLimit: 10, requestsRemaining: 9, resetsAt: new Date(now + hour).toISOString() }, credit: { cycleEnd: now + 4 * hour, usedFraction: 0.5 } },
    { name: 'plan', backend: 'api.z.ai', quota: { backend: { windows: { weekly: { utilization: 0.3, resetAt: now + 3 * hour } } } } },
    { name: 'off', disabled: true, quota: { unified5hReset: now + 2 * hour }, usage: { totalRequests: 0 } },
    { name: 'chat', provider: 'codex', quota: { unified5h: 0.9, unified5hReset: now + hour / 2, unified7d: 0.2, unified7dReset: now + 2 * hour } },
    { name: 'model', quota: { unified5h: 1, unified5hReset: now - 1, unified7dSonnet: 0.4, unified7dSonnetReset: now + hour / 4 } },
  ], now, 0.8);
  assert.deepEqual(list.map(x => x.account.name), ['model', 'chat', 'key', 'off', 'plan', 'balance']);
  assert.equal(list[0].recent, now - 1);
  assert.equal(list[0].peak, 0.4);
  assert.equal(list[1].lowSoon, true);
  assert.deepEqual(list[1].events.map(e => e.label), ['5-hour', '7-day']);
  assert.deepEqual(list[2].events.map(e => e.label), ['Tokens / Requests', 'Credit cycle']);
  assert.equal(list[3].unused, true);
  assert.equal(list[4].peak, 0.3);
  assert.equal(list[5].peak, null);
  assert.equal(list[5].balance, 'Balance: $5');
  assert.equal(list[5].events.length, 0);
});

test('Overview never falls back to cached backend percentages after all scheduled windows reset', async () => {
  const now = Date.now();
  const backend = { label: 'Plan', utilization: 1, text: '5h 100% · week 80%', windows: {
    fiveHour: { utilization: 1, resetAt: now - 1 }, weekly: { utilization: 0.8, resetAt: now - 1 },
  } };
  const account = { name: 'plan', type: 'apikey', backend: 'api.z.ai', quota: { backend } };
  assert.deepEqual(backendQuotaRows(backend, now), { rows: [], text: 'Reset · not read since' });
  const page = bootPage({ hash: '#overview' });
  await page.answer(200, { accounts: [account] });
  assert.ok(page.findLast(e => e.textContent === 'Reset · not read since'));
  assert.ok(!page.findLast(e => String(e.textContent).includes(backend.text)));
  assert.ok(page.findLast(e => e.textContent === 'No reset time reported'));
});

test('Home shows Codex credits, numbered horizons and account history without requesting more data', async () => {
  const now = Date.now();
  const page = bootPage({ hash: '#overview' });
  const quota = { unified5h: 0.9, unified5hReset: now + 1800000, unified7dReset: now + 2 * 86400000, resetCredits: { available: 2, seenAt: now } };
  await page.answer(200, { accounts: [{ name: 'chat', type: 'oauth', provider: 'codex', quota }] });
  assert.ok(page.findLast(e => e.className === 'pin codex' && e.textContent === '1'));
  assert.ok(page.findLast(e => e.className === 'ring' && e.textContent === '90%'));
  assert.ok(page.findLast(e => e.textContent === 'Low quota · Reset soon'));
  assert.ok(page.findLast(e => e.textContent === '2 reset credits'));
  await page.answerTo('/teamclaude/insights?range=7d', 200, {
    unit: 'day', buckets: [now - 86400000, now].map(t => new Date(t).toISOString().slice(0, 10)),
    since: now - 86400000, accounts: [{ provider: 'codex', account: 'chat', tokens: 10, values: [3, 7] }],
    cost: { total: 2, values: [1, 1] },
  });
  assert.ok(page.findLast(e => e.textContent === '10 tokens · 7d'));
  assert.ok(page.findLast(e => e.textContent === '$2.00 estimated API cost'));
  assert.deepEqual(page.requests.map(r => r.url), ['/teamclaude/logs?after=0']);
});

// ── The sign-in popup ────────────────────────────────────────────────────────

test('the popup works from the three built-in sign-ins until it has a usable provider list', () => {
  const none = providerCatalog(null);
  assert.equal(none.full, false);
  assert.deepEqual(none.providers.map(p => p.id), ['claude', 'codex', 'grok']);
  assert.deepEqual(none.providers.map(p => p.kinds), [['signin'], ['signin'], ['signin']], 'and nothing but a sign-in for each');
  assert.deepEqual([none.agents, none.customBackendId, none.customCommands, none.acpLocal], [[], null, false, false]);
  assert.deepEqual(builtinProviders().map(p => p.signin), ['claude', 'codex', 'grok']);
  // A reply that is not the list is not half-trusted.
  for (const bad of [{ ok: false, providers: [] }, { ok: true }, { ok: true, providers: 'x' }, 'nope']) {
    assert.equal(providerCatalog(bad).full, false);
    assert.equal(providerCatalog(bad).providers.length, 3);
  }
  const full = providerCatalog(providersReply({ customCommands: true, agents: [{ id: 'a1' }, null, { name: 'no id' }] }));
  assert.equal(full.full, true);
  assert.equal(full.providers.length, PROVIDER_LIST.providers.length);
  assert.equal(full.customBackendId, 'custom');
  assert.deepEqual([full.customCommands, full.acpLocal], [true, true]);
  assert.deepEqual(full.agents, [{ id: 'a1' }], 'an agent with no id cannot be acted on, so it is dropped');
  // Only `true` allows: a truthy string from an odd reply does not.
  assert.equal(providerCatalog(providersReply({ acpLocal: 'yes', customCommands: 1 })).acpLocal, false);
  assert.equal(providerCatalog(providersReply({ acpLocal: 'yes', customCommands: 1 })).customCommands, false);
  assert.deepEqual(providerCatalog({ ok: true, providers: [{ id: 'x' }, { name: 'y' }, null, { id: 'z', name: 'Z' }] }).providers, [{ id: 'z', name: 'Z' }]);
});

test('a provider list that could not be read says why, and that the three sign-ins still work', () => {
  assert.equal(providerCatalogNotice(200, providersReply()), null);
  assert.match(providerCatalogNotice(404, null), /older version, so only Claude, Codex and Grok/);
  assert.match(providerCatalogNotice(501, { ok: false, error: 'x' }), /older version/);
  assert.equal(providerCatalogNotice(500, { ok: false, error: 'the list broke' }), 'The full provider list could not be read (the list broke). Claude, Codex and Grok still work.');
  assert.equal(providerCatalogNotice(502, null), 'The full provider list could not be read (status 502). Claude, Codex and Grok still work.');
  assert.equal(providerCatalogNotice(0, null), 'The full provider list could not be read (the proxy did not answer). Claude, Codex and Grok still work.');
  assert.match(providerCatalogNotice(200, { ok: true }), /could not be read/, 'a 200 without a list is not a list');
  assert.deepEqual(providersRequest('tc-owner'), { url: '/teamclaude/providers', init: { method: 'GET', headers: { 'x-api-key': 'tc-owner' } } });
  assert.equal(providersRequest(null).init.headers['x-api-key'], '');
});

test('the tiles are the seven easy-access providers, and the search finds the rest by name, id or alias', () => {
  const catalog = providerCatalog(providersReply());
  assert.deepEqual(providerTiles(catalog).map(p => p.name), ['Claude', 'Codex', 'Grok', 'OpenCode', 'Antigravity', 'Muse Code', 'Pi']);
  const names = q => providerSearch(catalog.providers, q).map(p => p.name);
  assert.deepEqual(names('deep'), ['DeepSeek']);
  assert.deepEqual(names('GLM'), ['Z.ai (GLM)'], 'by alias, whatever the case');
  assert.deepEqual(names('meta code'), ['Muse Code'], 'the name the owner knows it by');
  assert.deepEqual(names('openpi'), ['Pi']);
  assert.deepEqual(names('chatgpt'), ['Codex']);
  assert.deepEqual(names('this machine'), ['LM Studio (this machine)', 'Ollama (this machine)']);
  assert.deepEqual(names('kimi api'), ['Moonshot (Kimi API)'], 'every word has to be there');
  assert.deepEqual(names('no such thing'), []);
  // A name that starts with the search comes before one that only holds it.
  assert.deepEqual(names('k').slice(0, 3), ['Kilo Code', 'Kimi Code', 'Kiro']);
  assert.ok(names('k').indexOf('DeepSeek') > 2);
  const all = names('');
  assert.equal(all.length, catalog.providers.length);
  assert.deepEqual(all, all.slice().sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())), 'an empty search lists everything by name');
  assert.deepEqual(catalog.providers.map(p => p.id), PROVIDER_LIST.providers.map(p => p.id), 'and leaves the list itself in its own order');

  const kind = id => providerKindText(catalog.providers.find(p => p.id === id));
  assert.equal(kind('claude'), 'Sign in · Coding agent');
  assert.equal(kind('deepseek'), 'API key');
  assert.equal(kind('zai'), 'API key · Coding agent');
  assert.equal(kind('amp'), 'Coding agent');
  assert.equal(kind('groq'), 'Not available');
  assert.equal(providerKindText(null), 'Not available');
});

test('an API-key account is sent trimmed, and what comes back never repeats the key', () => {
  const r = backendKeyRequest({ provider: 'deepseek', key: '  sk-demo-1 \n', name: '  spare ' }, 'tc-owner');
  assert.equal(r.url, '/teamclaude/providers/backend');
  assert.equal(r.init.method, 'POST');
  assert.deepEqual(r.init.headers, { 'x-api-key': 'tc-owner', 'content-type': 'application/json' });
  assert.deepEqual(JSON.parse(r.init.body), { provider: 'deepseek', key: 'sk-demo-1', name: 'spare' });
  assert.deepEqual(JSON.parse(backendKeyRequest({ provider: 'ollama', key: '', name: '' }, null).init.body), { provider: 'ollama', key: '' });
  // An address makes it a typed backend, which also says how the key is sent.
  assert.deepEqual(JSON.parse(backendKeyRequest({ provider: 'custom', key: 'sk-demo-2', upstream: ' https://api.example.com ', auth: 'x-api-key' }, null).init.body),
    { provider: 'custom', key: 'sk-demo-2', upstream: 'https://api.example.com', auth: 'x-api-key' });
  assert.equal(JSON.parse(backendKeyRequest({ provider: 'custom', key: 'k', upstream: 'https://api.example.com', auth: 'something else' }, null).init.body).auth, 'bearer');

  const ok = backendKeyOutcome(200, { ok: true, added: true, account: { name: 'spare', provider: 'deepseek', upstream: 'https://api.deepseek.com/anthropic', auth: 'bearer' } });
  assert.deepEqual(ok, { kind: 'ok', text: 'Added spare. It is on the Accounts page now.' });
  assert.deepEqual(backendKeyOutcome(400, { ok: false, error: 'that name is taken' }), { kind: 'error', text: 'The account was not added: that name is taken' });
  assert.deepEqual(backendKeyOutcome(502, null), { kind: 'error', text: 'The account was not added (status 502)' });
  assert.equal(backendKeyOutcome(200, { ok: true }).kind, 'error', 'a 200 that names no account is not a success');
});

test('the confirmation step shows the command the proxy answered with, and what to know about it', () => {
  const r = acpRequest('confirm', { token: 'tok-1' }, 'tc-owner');
  assert.equal(r.url, '/teamclaude/acp/confirm');
  assert.deepEqual(r.init.headers, { 'x-api-key': 'tc-owner', 'content-type': 'application/json' });
  assert.deepEqual(JSON.parse(r.init.body), { token: 'tok-1' });
  assert.equal(acpFailText('The agent was not added', 403, { ok: false, error: 'this confirmation has expired' }), 'The agent was not added: this confirmation has expired');
  assert.equal(acpFailText('The check did not start', 500, null), 'The check did not start (status 500)');

  const prepared = { ok: true, token: 'tok-1', expiresInSeconds: 600, name: 'OpenCode', command: ['opencode', 'acp'], commandText: 'opencode acp', envNames: [], custom: false, program: '/usr/local/bin/opencode', install: null, downloads: false };
  assert.deepEqual(acpPrepareView(prepared), {
    token: 'tok-1', name: 'OpenCode', commandText: 'opencode acp', variables: null, found: true,
    program: 'Found on this machine: /usr/local/bin/opencode', install: null, warnings: [], expires: 'This confirmation works for 10 minutes.',
  });
  const typed = acpPrepareView({ ...prepared, custom: true, downloads: true, program: null, install: 'npm install -g my-agent', envNames: ['MY_TOKEN', 'OTHER'], expiresInSeconds: 45, commandText: '', command: ['npx', 'my-agent'] });
  assert.equal(typed.commandText, 'npx my-agent', 'the words themselves when no text came with them');
  assert.equal(typed.variables, 'MY_TOKEN, OTHER', 'names only: the values are not in the reply');
  assert.equal(typed.found, false);
  assert.match(typed.program, /^"npx" is not installed on this machine\./);
  assert.equal(typed.install, 'npm install -g my-agent');
  assert.equal(typed.warnings.length, 2);
  assert.match(typed.warnings[0], /You typed this command yourself/);
  assert.match(typed.warnings[1], /downloads a package from the internet/);
  assert.equal(typed.expires, 'This confirmation works for 1 minute.');
  // Nothing to confirm without a token and a command.
  for (const bad of [null, { ok: false, error: 'no' }, { ...prepared, token: undefined }, { ...prepared, command: [] }, { ...prepared, command: 'opencode acp' }]) {
    assert.equal(acpPrepareView(bad), null);
  }
});

test('a coding agent row says what its last check found and which sign-ins can be started from here', () => {
  const agent = { id: 'a1', name: 'OpenCode', commandText: 'opencode acp', envNames: [], catalogId: 'opencode', custom: false, blocked: false, program: '/usr/local/bin/opencode', install: null, downloads: false, running: null, last: null };
  const fresh = agentRowView(agent);
  assert.deepEqual([fresh.id, fresh.name, fresh.commandText, fresh.source], ['a1', 'OpenCode', 'opencode acp', 'From the provider list']);
  assert.deepEqual(fresh.status, { kind: '', text: 'Not checked yet. Press Check to start it and see whether it is signed in.' });
  assert.deepEqual([fresh.missing, fresh.blocked, fresh.downloads, fresh.running, fresh.variables, fresh.version], [null, null, null, null, null, '']);
  assert.deepEqual(fresh.methods, []);

  assert.deepEqual(agentRowView({ ...agent, running: 'r1' }).status, { kind: '', text: 'Running a check…' });
  assert.equal(agentRowView({ ...agent, running: 'r1' }).running, 'r1');
  const last = {
    at: 1, action: 'check', ok: true, failure: null, message: 'not signed in', agent: { name: 'opencode', title: 'OpenCode', version: '1.2.3' },
    authMethods: [{ id: 'oauth', name: 'Browser login', description: 'Opens a browser', type: 'agent' }, { id: 'term', name: 'opencode auth login', type: 'terminal' }, { name: 'no id' }],
    signedIn: false, authenticated: false,
  };
  const out = agentRowView({ ...agent, last });
  assert.deepEqual(out.status, { kind: 'warn', text: 'Not signed in.' });
  assert.equal(out.version, 'OpenCode 1.2.3');
  assert.deepEqual(out.methods, [
    { id: 'oauth', name: 'Browser login', description: 'Opens a browser', terminal: false },
    { id: 'term', name: 'opencode auth login', description: '', terminal: true },
  ]);
  const signedIn = agentRowView({ ...agent, last: { ...last, message: 'Signed in.', signedIn: true, authenticated: true } });
  assert.deepEqual(signedIn.status, { kind: 'ok', text: 'Signed in.' });
  assert.deepEqual(signedIn.methods, [], 'nothing to sign in to once it is signed in');
  const failed = agentRowView({ ...agent, last: { ...last, ok: false, failure: 'spawn', message: 'the program could not be started' } });
  assert.deepEqual(failed.status, { kind: 'error', text: 'The program could not be started.' });
  assert.deepEqual(failed.methods, []);
  assert.equal(agentRowView({ ...agent, last: { ok: false } }).status.text, 'The check did not finish.');

  const typed = agentRowView({ ...agent, name: '', custom: true, blocked: true, program: null, install: 'npm install -g my-agent', downloads: true, envNames: ['MY_TOKEN'] });
  assert.equal(typed.name, 'opencode acp', 'an agent with no name goes by its command');
  assert.equal(typed.source, 'Typed command');
  assert.equal(typed.variables, 'MY_TOKEN');
  assert.equal(typed.missing, 'Its program is not installed on the machine the proxy runs on. Install it with: npm install -g my-agent');
  assert.match(typed.blocked, /run "teamclaude acp custom on" on the machine the proxy runs on\.$/);
  assert.equal(typed.downloads, 'Downloads a package from the internet each time it starts.');
});

test('a command is drawn so it can be read: a package with its version is not taken for a login', () => {
  // What the page's own mask does to it, which is why the popup has its own.
  assert.notEqual(displayText('npm install -g pi-acp@0.0.36'), 'npm install -g pi-acp@0.0.36');
  for (const plain of ['npm install -g pi-acp@0.0.36', 'npx -y @scope/pkg@1.2.3 --acp', 'npx pkg@latest', 'run pkg@1.2.3-beta.1 now', 'opencode acp', 'teamclaude acp add --name "My agent" -- my-agent --acp']) {
    assert.equal(commandDisplay(plain), plain);
  }
  // Everything else the page hides stays hidden in a command too.
  assert.equal(commandDisplay('my-agent --user demo-a@example.com'), displayText('my-agent --user demo-a@example.com'));
  assert.ok(!commandDisplay('my-agent --user demo-a@example.com').includes('demo-a@example.com'));
  assert.ok(!commandDisplay('someone@1password.example').includes('someone@'), 'an address whose host starts with a digit is still an address');
  assert.equal(commandDisplay('x --header Authorization=abc pkg@2'), 'x --header [redacted] pkg@2');
  assert.ok(!commandDisplay('my-agent sk-demo-1 pkg@1.0.0').includes('sk-demo-1'));
  assert.equal(commandDisplay(null), '');
  // Every command the provider list can show comes out as it was written.
  for (const p of PROVIDER_LIST.providers) {
    if (!p.acp) continue;
    for (const shown of [p.acp.commandText, p.acp.install, p.acp.login]) if (shown) assert.equal(commandDisplay(shown), shown, p.id);
  }
});

test('the popup sets its own margin, so the page-wide margin reset cannot park it in a corner', () => {
  const html = renderDashboardHtml();
  // The reset this guards against. If it ever goes, this test can go with it.
  assert.match(html, /\*\s*\{[^}]*margin:\s*0;/);
  const rule = /\n\s*\.adlg\s*\{([^}]*)\}/.exec(html);
  assert.ok(rule, 'the popup has a base rule');
  // A browser centres a modal dialog through its auto margins.
  assert.match(rule[1], /(^|;)\s*margin:\s*auto;/);
});

// Record what the page does to the popup's <dialog>: the stub absorbs both
// calls, and a popup that was drawn but never opened is not a popup.
const watchDialog = (page) => {
  const seen = { shown: 0, closed: 0 };
  const dlg = page.byId('addDlg');
  dlg.showModal = () => { seen.shown++; };
  dlg.close = () => { seen.closed++; };
  return seen;
};
// Press the newest control with this label: a redraw builds the popup's
// controls again, and the old ones belong to a view that is gone. Returns
// what the press drew.
const press = (page, label) => {
  const b = popupButton(page, label);
  assert.ok(b, `no clickable element labelled ${label}`);
  const from = page.built.length;
  b.fire('click');
  return page.built.slice(from);
};
const texts = els => els.map(e => e.textContent);
// The popup's own inputs, newest last.
const field = (page, type, back = 1) => page.built.filter(e => e.type === type).at(-back);
const keyOf = (key) => ({ key, prevented: false, preventDefault() { this.prevented = true; } });
const popupTitle = page => page.byId('addDlgTitle').textContent;
const searchFor = (page, text) => {
  const find = page.findLast(e => e.id === 'addFind');
  find.value = text;
  const from = page.built.length;
  find.fire('input');
  return page.built.slice(from).filter(e => String(e.className).startsWith('popt'));
};
// Search for a provider and pick the first hit with Enter.
const pickBySearch = (page, text) => {
  searchFor(page, text);
  page.findLast(e => e.id === 'addFind').fire('keydown', keyOf('Enter'));
};
const DEMO_AGENT = {
  id: 'a1', name: 'OpenCode', command: ['opencode', 'acp'], commandText: 'opencode acp', envNames: [], catalogId: 'opencode', custom: false,
  blocked: false, addedAt: 1, program: '/usr/local/bin/opencode', install: null, downloads: false, running: null, last: null,
};
const PREPARED = {
  ok: true, token: 'tok-1', expiresInSeconds: 600, name: 'OpenCode', command: ['opencode', 'acp'], commandText: 'opencode acp',
  envNames: [], custom: false, program: '/usr/local/bin/opencode', install: null, downloads: false,
};
const popupPage = async (boot = {}) => {
  const page = bootPage({ autoAnswer: EMPTY_LOG_FOR_SIGN_IN, ...boot });
  await page.answer(200, { accounts: [] });
  return page;
};

test('Sign in opens the popup with the three sign-ins at once, and the rest when the list has been read', async () => {
  const page = await popupPage({ storedKey: 'tc-owner' });
  const dlg = watchDialog(page);
  page.click('Sign in');
  assert.deepEqual(dlg, { shown: 1, closed: 0 }, 'opened as a modal dialog');
  assert.equal(popupTitle(page), 'Sign in');
  assert.equal(page.focused.at(-1).el, page.byId('addDlgTitle'), 'focus moves into the popup');
  assert.equal(page.byId('addDlgBack').style.display, 'none', 'nothing to go back to yet');
  assert.deepEqual(texts(page.built.filter(e => e.className === 'ptile')), ['Claude', 'Codex', 'Grok'], 'drawn before any reply');
  assert.equal(page.labelled('Add an agent by its command'), 0);
  assert.equal(page.requests.length, 1, 'one read, made when the popup opens');
  assert.equal(page.requests[0].url, '/teamclaude/providers');
  assert.deepEqual(page.requests[0].init, { method: 'GET', headers: { 'x-api-key': 'tc-owner' } });

  const from = page.built.length;
  await page.answerTo('/teamclaude/providers', 200, providersReply());
  assert.deepEqual(texts(page.built.slice(from).filter(e => e.className === 'ptile')), ['Claude', 'Codex', 'Grok', 'OpenCode', 'Antigravity', 'Muse Code', 'Pi']);
  for (const more of ['Add a backend by its address', 'Add an agent by its command', 'See your coding agents']) assert.equal(page.labelled(more), 1, more);
  assert.equal(page.findLast(e => e.className === 'adst warn').style.display, 'none', 'no notice when the list was read');
  assert.deepEqual(page.requests, [], 'and nothing more is asked');
  assert.equal(dlg.shown, 1, 'the reply does not open it again');
});

test('a proxy too old to have a provider list still offers the three sign-ins, and says why that is all', async () => {
  const page = await popupPage();
  page.click('Sign in');
  const from = page.built.length;
  await page.answerTo('/teamclaude/providers', 404, { error: 'not found' });
  assert.deepEqual(texts(page.built.slice(from).filter(e => e.className === 'ptile')), ['Claude', 'Codex', 'Grok']);
  const notice = page.findLast(e => e.className === 'adst warn');
  assert.match(notice.textContent, /older version, so only Claude, Codex and Grok are offered here/);
  assert.equal(notice.style.display, '');
  for (const more of ['Add a backend by its address', 'Add an agent by its command', 'See your coding agents']) assert.equal(page.labelled(more), 0, more);
  // The sign-in itself still works from there.
  pickTile(page, 'Grok');
  page.click('Sign in to Grok');
  assert.deepEqual(JSON.parse(page.requests[0].init.body), { provider: 'grok' });
});

test('a provider opened before the list arrived gains what the list adds for it', async () => {
  const page = await popupPage();
  page.click('Sign in');
  pickTile(page, 'Codex');
  assert.equal(popupTitle(page), 'Codex');
  assert.equal(page.byId('addDlgBack').style.display, '', 'Back is offered off the first view');
  assert.ok(page.findLast(e => e.textContent === 'Reading what else this proxy can add…'));
  assert.equal(popupButton(page, 'Add this agent'), undefined);
  await page.answerTo('/teamclaude/providers', 200, providersReply());
  assert.equal(popupTitle(page), 'Codex', 'the view stays where the owner put it');
  assert.ok(popupButton(page, 'Add this agent'), 'and now offers the Codex agent too');
  assert.ok(page.findLast(e => e.className === 'adcmd' && e.textContent === 'codex-acp'));
  page.byId('addDlgBack').fire('click');
  assert.equal(popupTitle(page), 'Sign in');
});

test('the search list is worked from the keyboard: arrows move, Enter picks, Escape closes the list before the popup', async () => {
  const page = await popupPage();
  await openPopup(page);
  const list = () => page.findLast(e => e.id === 'addList');
  const find = () => page.findLast(e => e.id === 'addFind');
  assert.equal(list().style.display, 'none', 'closed until it is asked for');
  assert.deepEqual(texts(searchFor(page, 'deep')), ['DeepSeek']);
  assert.equal(list().style.display, '');
  assert.equal(page.findLast(e => e.className === 'sr').textContent, '1 result', 'a screen reader hears how many');
  assert.deepEqual(texts(searchFor(page, 'no such thing')), []);
  assert.equal(list().style.display, 'none');
  assert.equal(page.findLast(e => e.className === 'pnone').style.display, '', 'and says so when nothing matches');
  assert.equal(page.findLast(e => e.className === 'sr').textContent, '0 results');

  assert.deepEqual(texts(searchFor(page, 'k')).slice(0, 3), ['Kilo Code', 'Kimi Code', 'Kiro']);
  const on = () => page.built.filter(e => e.className === 'popt on').at(-1);
  let from = page.built.length;
  const down = keyOf('ArrowDown');
  find().fire('keydown', down);
  assert.equal(down.prevented, true, 'the arrow moves the list, not the text cursor');
  assert.equal(on().textContent, 'Kilo Code');
  assert.equal(on().id, 'addOpt-0');
  assert.equal(page.built.slice(from).filter(e => e.className === 'popt on').length, 1, 'one option is the active one');
  find().fire('keydown', keyOf('ArrowDown'));
  assert.equal(on().textContent, 'Kimi Code');
  find().fire('keydown', keyOf('ArrowUp'));
  assert.equal(on().textContent, 'Kilo Code');
  find().fire('keydown', keyOf('ArrowUp'));
  const last = providerSearch(PROVIDER_LIST.providers, 'k').at(-1).name;
  assert.equal(on().textContent, last, 'up from the first wraps to the last');
  find().fire('keydown', keyOf('Home'));
  assert.equal(on().textContent, 'Kilo Code');
  find().fire('keydown', keyOf('End'));
  assert.equal(on().textContent, last);
  find().fire('keydown', keyOf('ArrowDown'));
  find().fire('keydown', keyOf('ArrowDown'));
  const enter = keyOf('Enter');
  find().fire('keydown', enter);
  assert.equal(enter.prevented, true);
  assert.equal(popupTitle(page), 'Kimi Code', 'Enter opens the active option');
  assert.equal(page.focused.at(-1).el, page.byId('addDlgTitle'));

  // Back on the chooser, Escape closes an open list and leaves the popup.
  page.byId('addDlgBack').fire('click');
  assert.equal(list().style.display, 'none');
  from = page.built.length;
  press(page, 'Show all');
  assert.equal(list().style.display, '');
  assert.equal(page.findLast(e => e.textContent === 'Hide list' && e.listens('click')), popupButton(page, 'Hide list'));
  const esc = keyOf('Escape');
  find().fire('keydown', esc);
  assert.equal(esc.prevented, true);
  assert.equal(list().style.display, 'none');
  // The browser's own Escape handling reaches the dialog as `cancel`.
  const cancel = keyOf('Escape');
  page.byId('addDlg').fire('cancel', cancel);
  assert.equal(cancel.prevented, true, 'the same key press does not also close the popup');
  find().fire('keyup');
  const next = keyOf('Escape');
  page.byId('addDlg').fire('cancel', next);
  assert.equal(next.prevented, false, 'the next one does');
  // A list still open when the dialog hears Escape is closed instead of it.
  press(page, 'Show all');
  const open = keyOf('Escape');
  page.byId('addDlg').fire('cancel', open);
  assert.equal(open.prevented, true);
  assert.equal(list().style.display, 'none');
  assert.deepEqual(page.requests, [], 'none of this asks the proxy anything');
});

test('a clicked option in the search list opens that provider', async () => {
  const page = await popupPage();
  await openPopup(page);
  const [option] = searchFor(page, 'openrouter');
  option.fire('click');
  assert.equal(popupTitle(page), 'OpenRouter');
  const link = page.findLast(e => e.textContent === 'Get a key');
  assert.equal(link.href, 'https://openrouter.ai/settings/keys');
  assert.equal(link.target, '_blank');
  assert.equal(link.rel, 'noopener noreferrer');
  assert.equal(page.findLast(e => e.textContent === 'Open its website').href, 'https://openrouter.ai');
});

test('a provider list that names a link that is not https gets no link', async () => {
  const page = await popupPage();
  const body = providersReply();
  const deepseek = body.providers.find(p => p.id === 'deepseek');
  deepseek.home = 'javascript:alert(1)';
  deepseek.backend.keyUrl = 'http://example.com/keys';
  await openPopup(page, { body });
  const from = page.built.length;
  pickBySearch(page, 'deepseek');
  assert.equal(popupTitle(page), 'DeepSeek');
  const drawn = texts(page.built.slice(from));
  assert.ok(!drawn.includes('Get a key'));
  assert.ok(!drawn.includes('Open its website'));
  assert.ok(drawn.includes('Add account'), 'the form itself is still there');
});

test('an API key is added from the popup, which closes and reports it on the Accounts page', async () => {
  const page = await popupPage({ storedKey: 'tc-owner' });
  const dlg = watchDialog(page);
  await openPopup(page);
  pickBySearch(page, 'deepseek');
  assert.equal(popupTitle(page), 'DeepSeek');
  assert.ok(page.findLast(e => e.textContent === 'Requests for this account go to https://api.deepseek.com/anthropic. The key is sent there and nowhere else.'));
  const key = field(page, 'password');
  const name = field(page, 'text');

  press(page, 'Add account');
  assert.equal(popupMsg(page), 'Enter the API key first.');
  assert.equal(page.byId('addDlgMsg').className, 'admsg error');
  assert.equal(page.focused.at(-1).el, key, 'and puts the cursor in the field');
  assert.deepEqual(page.requests, [], 'nothing is sent without a key');

  key.value = '  sk-demo-1  ';
  name.value = 'spare';
  press(page, 'Add account');
  assert.equal(page.requests.length, 1);
  assert.equal(page.requests[0].url, '/teamclaude/providers/backend');
  assert.equal(page.requests[0].init.headers['x-api-key'], 'tc-owner');
  assert.deepEqual(JSON.parse(page.requests[0].init.body), { provider: 'deepseek', key: 'sk-demo-1', name: 'spare' });
  assert.equal(popupMsg(page), 'Adding the account…');
  assert.equal(popupButton(page, 'Add account').disabled, true);
  press(page, 'Add account');
  assert.equal(page.requests.length, 1, 'a second press while it is being added sends nothing');

  await page.answer(400, { ok: false, error: 'that name is taken' });
  assert.equal(popupMsg(page), 'The account was not added: that name is taken');
  assert.equal(dlg.closed, 0, 'a refusal keeps the popup, and what was typed');
  assert.equal(key.value, '  sk-demo-1  ');
  assert.equal(popupButton(page, 'Add account').disabled, false);
  assert.equal(page.byId('note').textContent, '');

  // Enter in a field sends the form too.
  name.value = 'second';
  const enter = keyOf('Enter');
  name.fire('keydown', enter);
  assert.equal(enter.prevented, true);
  assert.deepEqual(JSON.parse(page.requests[0].init.body), { provider: 'deepseek', key: 'sk-demo-1', name: 'second' });
  await page.answer(200, { ok: true, added: true, account: { name: 'second', provider: 'deepseek', upstream: 'https://api.deepseek.com/anthropic', auth: 'bearer' } });
  assert.equal(dlg.closed, 1);
  assert.equal(key.value, '', 'the key does not stay in the page');
  assert.match(page.byId('note').textContent, / · Added second\. It is on the Accounts page now\.$/);
  assert.equal(page.byId('note').className, 'ok');
  assert.deepEqual(page.requests.map(r => r.url), ['/teamclaude/status'], 'and the cards are read again');
  assert.ok(!page.built.some(e => String(e.textContent).includes('sk-demo-1')), 'the key is never drawn');
});

test('a local backend that needs no key is added with an empty one', async () => {
  const page = await popupPage();
  await openPopup(page);
  pickBySearch(page, 'ollama');
  assert.equal(popupTitle(page), 'Ollama (this machine)');
  assert.ok(page.findLast(e => e.textContent === 'API key (leave empty if it needs none)'));
  press(page, 'Add account');
  assert.deepEqual(JSON.parse(page.requests[0].init.body), { provider: 'ollama', key: '' });
});

test('a backend is added by its address, with how the key is sent', async () => {
  const page = await popupPage();
  await openPopup(page);
  const drawn = press(page, 'Add a backend by its address');
  assert.equal(popupTitle(page), 'Add a backend by its address');
  const upstream = field(page, 'text', 2);
  const key = field(page, 'password');
  const choices = drawn.filter(e => e.value === 'bearer' || e.value === 'x-api-key');
  assert.deepEqual(choices.map(e => e.value), ['bearer', 'x-api-key']);
  // Read through the same mask every label is drawn through: a label that
  // names a header must not come out as a hidden secret.
  assert.deepEqual(texts(choices), ['In the Authorization header (most services)', 'In an x-api-key header']);
  const select = drawn[drawn.findIndex(e => e.textContent === 'How the key is sent') + 1];
  assert.notEqual(select, choices[0]);

  press(page, 'Add account');
  assert.equal(popupMsg(page), 'Enter the address first.');
  assert.equal(page.focused.at(-1).el, upstream);
  upstream.value = ' https://api.example.com ';
  press(page, 'Add account');
  assert.equal(popupMsg(page), 'Enter the API key first.');
  assert.equal(page.focused.at(-1).el, key);
  assert.deepEqual(page.requests, []);

  key.value = 'sk-demo-2';
  select.value = 'x-api-key';
  press(page, 'Add account');
  assert.equal(page.requests[0].url, '/teamclaude/providers/backend');
  assert.deepEqual(JSON.parse(page.requests[0].init.body), { provider: 'custom', key: 'sk-demo-2', upstream: 'https://api.example.com', auth: 'x-api-key' });
  await page.answer(400, { ok: false, error: 'the address must be https' });
  assert.equal(popupMsg(page), 'The account was not added: the address must be https');
});

test('an agent from the list is added in two steps: the proxy says what it would run, and only Yes saves it', async () => {
  const page = await popupPage({ storedKey: 'tc-owner' });
  await openPopup(page, { body: providersReply({ providers: (await providerList(['opencode'])).providers }) });
  let from = page.built.length;
  pickTile(page, 'OpenCode');
  let drawn = texts(page.built.slice(from));
  assert.ok(drawn.includes('opencode acp'), 'the command is shown before anything is asked');
  assert.ok(drawn.includes('The program is installed on the proxy’s machine.'));
  assert.ok(drawn.includes('opencode auth login'), 'with the command the owner runs to sign in');
  assert.deepEqual(page.requests, []);

  press(page, 'Add this agent');
  assert.equal(page.requests[0].url, '/teamclaude/acp/prepare');
  assert.equal(page.requests[0].init.headers['x-api-key'], 'tc-owner');
  assert.deepEqual(JSON.parse(page.requests[0].init.body), { catalogId: 'opencode' });
  from = page.built.length;
  await page.answer(200, PREPARED);
  assert.equal(popupTitle(page), 'Add this agent?');
  assert.equal(page.focused.at(-1).el, page.byId('addDlgTitle'));
  drawn = page.built.slice(from);
  assert.ok(drawn.some(e => e.className === 'adcmd' && e.textContent === 'opencode acp'), 'the exact command, as the proxy answered it');
  assert.ok(texts(drawn).includes('Found on this machine: /usr/local/bin/opencode'));
  assert.ok(texts(drawn).includes('This confirmation works for 10 minutes.'));
  assert.deepEqual(page.requests, [], 'being shown the command saves nothing');

  // Cancel goes back to the provider and still saves nothing.
  press(page, 'Cancel');
  assert.equal(popupTitle(page), 'OpenCode');
  assert.deepEqual(page.requests, []);

  press(page, 'Add this agent');
  await page.answer(200, { ...PREPARED, token: 'tok-2' });
  press(page, 'Yes, add this agent');
  assert.equal(page.requests[0].url, '/teamclaude/acp/confirm');
  assert.deepEqual(JSON.parse(page.requests[0].init.body), { token: 'tok-2' }, 'the token of the command that was shown');
  press(page, 'Yes, add this agent');
  assert.equal(page.requests.length, 1, 'a second press while it is being saved sends nothing');
  await page.answer(403, { ok: false, error: 'this confirmation has expired' });
  assert.equal(popupMsg(page), 'The agent was not added: this confirmation has expired');
  assert.equal(popupTitle(page), 'Add this agent?', 'a refusal stays on the step');

  press(page, 'Yes, add this agent');
  from = page.built.length;
  await page.answer(200, { ok: true, agent: DEMO_AGENT });
  assert.equal(popupTitle(page), 'Coding agents');
  assert.equal(popupMsg(page), 'Added OpenCode. Press Check to start it and see whether it is signed in.');
  assert.equal(page.byId('addDlgMsg').className, 'admsg ok');
  drawn = texts(page.built.slice(from));
  assert.ok(drawn.includes('Not checked yet. Press Check to start it and see whether it is signed in.'));
  assert.ok(drawn.includes('Check') && drawn.includes('Add another agent'));
  assert.deepEqual(page.requests.map(r => r.url), ['/teamclaude/providers'], 'the list is read again; the agent itself is not started');

  // The provider now says it is there instead of offering it twice.
  await page.answer(200, providersReply({ agents: [DEMO_AGENT] }));
  press(page, 'Add another agent');
  from = page.built.length;
  pickTile(page, 'OpenCode');
  assert.ok(texts(page.built.slice(from)).includes('You have added this agent already.'));
  assert.ok(!texts(page.built.slice(from)).includes('Add this agent'));
});

test('a command that could not be prepared is reported, and the popup stays where it was', async () => {
  const page = await popupPage();
  await openPopup(page);
  pickTile(page, 'Pi');
  const drawn = texts(page.built.filter(e => e.className === 'adcmd'));
  assert.ok(drawn.includes('pi-acp') && drawn.includes('npm install -g pi-acp@0.0.36'), 'a missing program comes with how to install it');
  press(page, 'Add this agent');
  assert.equal(popupButton(page, 'Add this agent').disabled, true);
  await page.answer(403, { ok: false, error: 'agents can only be added from this machine' });
  assert.equal(popupMsg(page), 'The command could not be prepared: agents can only be added from this machine');
  assert.equal(popupTitle(page), 'Pi');
  assert.equal(popupButton(page, 'Add this agent').disabled, false);
  // A 200 that carries no command to confirm is not shown as one.
  press(page, 'Add this agent');
  await page.answer(200, { ok: true, token: 'tok-1', command: [] });
  assert.equal(popupTitle(page), 'Pi');
  assert.match(popupMsg(page), /^The command could not be prepared/);
});

test('a typed command is offered only when the machine allows it, and says how to allow it', async () => {
  const page = await popupPage();
  await openPopup(page);
  const drawn = press(page, 'Add an agent by its command');
  assert.equal(popupTitle(page), 'Add an agent by its command');
  assert.ok(texts(drawn).includes('Typed commands are turned off'));
  assert.ok(drawn.some(e => e.className === 'adcmd' && e.textContent === 'teamclaude acp custom on'));
  assert.ok(!texts(drawn).includes('Review command'));
  assert.ok(!drawn.some(e => e.type === 'text'), 'no field to type a command into');
  assert.deepEqual(page.requests, []);
});

test('a typed command is reviewed before it is saved, and the review shows what the proxy would run', async () => {
  const page = await popupPage();
  await openPopup(page, { body: providersReply({ customCommands: true }) });
  press(page, 'Add an agent by its command');
  const fields = () => ({ name: field(page, 'text', 2), command: field(page, 'text', 1), env: page.findLast(e => e.rows === 3) });
  let f = fields();
  press(page, 'Review command');
  assert.equal(popupMsg(page), 'Enter the command first.');
  assert.equal(page.focused.at(-1).el, f.command);
  assert.deepEqual(page.requests, []);

  f.name.value = ' My agent ';
  f.command.value = 'my-agent --acp';
  f.env.value = 'MY_TOKEN=demo-value';
  press(page, 'Review command');
  assert.equal(page.requests[0].url, '/teamclaude/acp/prepare');
  assert.deepEqual(JSON.parse(page.requests[0].init.body), { commandLine: 'my-agent --acp', envLines: 'MY_TOKEN=demo-value', name: 'My agent' });
  let from = page.built.length;
  await page.answer(200, { ok: true, token: 'tok-3', expiresInSeconds: 600, name: 'My agent', command: ['my-agent', '--acp'], commandText: 'my-agent --acp', envNames: ['MY_TOKEN'], custom: true, program: null, install: null, downloads: false });
  assert.equal(popupTitle(page), 'Add this agent?');
  const drawn = texts(page.built.slice(from));
  assert.ok(drawn.includes('my-agent --acp'));
  assert.ok(drawn.includes('It is started with these variables set: MY_TOKEN'));
  assert.ok(drawn.some(t => /^You typed this command yourself\. It runs on this machine as your user/.test(t)));
  assert.ok(drawn.some(t => /^"my-agent" is not installed on this machine\./.test(t)));
  assert.ok(!drawn.some(t => String(t).includes('demo-value')), 'a variable is shown by name, never by value');

  // Back returns to the form with what was typed, to correct it.
  page.byId('addDlgBack').fire('click');
  assert.equal(popupTitle(page), 'Add an agent by its command');
  f = fields();
  assert.deepEqual([f.name.value, f.command.value, f.env.value], [' My agent ', 'my-agent --acp', 'MY_TOKEN=demo-value']);
  assert.deepEqual(page.requests, [], 'and nothing was saved');
  // Enter in the command field reviews it.
  f.command.fire('keydown', keyOf('Enter'));
  assert.equal(page.requests[0].url, '/teamclaude/acp/prepare');
  await page.answer(403, { ok: false, error: 'typed commands are turned off' });
  assert.equal(popupMsg(page), 'The command could not be prepared: typed commands are turned off');
  assert.equal(popupTitle(page), 'Add an agent by its command');
});

test('a browser that is not on the proxy machine is shown agents but offered nothing that acts on them', async () => {
  const page = await popupPage();
  await openPopup(page, { body: providersReply({ acpLocal: false, customCommands: true, agents: [DEMO_AGENT] }) });
  let from = page.built.length;
  pickTile(page, 'Pi');
  let drawn = texts(page.built.slice(from));
  assert.ok(drawn.includes('Agents can only be added from a browser on the machine the proxy runs on. On that machine you can also run this in a terminal:'));
  assert.ok(drawn.includes('teamclaude acp add pi'));
  assert.ok(!drawn.includes('Add this agent'));

  page.byId('addDlgBack').fire('click');
  drawn = texts(press(page, 'Add an agent by its command'));
  assert.ok(drawn.includes('teamclaude acp add --name "My agent" -- my-agent --acp'));
  assert.ok(!drawn.includes('Review command'), 'allowed on the machine is still not allowed from elsewhere');

  page.byId('addDlgBack').fire('click');
  drawn = texts(press(page, 'See your coding agents'));
  assert.ok(drawn.includes('Agents can be checked and changed only from a browser on the machine the proxy runs on.'));
  assert.ok(drawn.includes('opencode acp'), 'the agent is listed');
  for (const act of ['Check', 'Remove', 'Cancel check']) assert.ok(!drawn.includes(act), act);
  assert.deepEqual(page.requests, []);
});

test('a linked instance adds an API key through the relay but is never asked to add, start or remove an agent', async () => {
  const page = bootPage({ storedInstance: 'tunnel', autoAnswer: EMPTY_LOG_FOR_SIGN_IN });
  await page.answer(200, { peers: [{ name: 'tunnel', url: 'http://127.0.0.1:9999', state: 'online' }] });
  await page.answer(200, { accounts: [] });
  // The linked machine answers as if the browser were its own: that is what a
  // relayed request looks like to it, and the page must not act on it.
  const body = providersReply({ acpLocal: true, customCommands: true, agents: [{ ...DEMO_AGENT, running: 'r1' }] });
  await openPopup(page, { body, prefix: '/teamclaude/peers/tunnel' });
  let from = page.built.length;
  pickTile(page, 'Pi');
  let drawn = texts(page.built.slice(from));
  assert.ok(drawn.includes('You are looking at a linked machine. Agents are added and started on the machine they run on, so open the dashboard there.'));
  assert.ok(!drawn.includes('Add this agent'));
  assert.ok(!drawn.includes('teamclaude acp add pi'), 'a command for this machine would be the wrong machine');

  page.byId('addDlgBack').fire('click');
  drawn = texts(press(page, 'Add an agent by its command'));
  assert.ok(!drawn.includes('Review command'));

  page.byId('addDlgBack').fire('click');
  drawn = texts(press(page, 'See your coding agents'));
  assert.ok(drawn.includes('You are looking at a linked machine. Agents are checked and changed on the machine they run on, so this list is read-only here.'));
  assert.ok(drawn.includes('Running a check…'));
  for (const act of ['Check', 'Remove', 'Cancel check']) assert.ok(!drawn.includes(act), act);
  assert.deepEqual(page.requests, [], 'a run on the linked machine is not followed from here either');

  press(page, 'Add another agent');
  pickBySearch(page, 'deepseek');
  field(page, 'password').value = 'sk-demo-1';
  press(page, 'Add account');
  assert.deepEqual(page.requests.map(r => r.url), ['/teamclaude/peers/tunnel/providers/backend']);
  assert.deepEqual(acpUrls(page), []);
});

test('Coding agents lists them: Check runs one, the result is read back, and a sign-in the agent offers can be started', async () => {
  const page = await popupPage({ manualTimers: true });
  page.runTimers();
  const settled = page.requests.length;
  await openPopup(page, { via: 'Coding agents', body: providersReply({ agents: [copyOf(DEMO_AGENT)] }) });
  assert.equal(popupTitle(page), 'Coding agents');
  assert.equal(page.byId('addDlgBack').style.display, 'none');
  assert.ok(popupButton(page, 'Check'));

  press(page, 'Check');
  assert.deepEqual(acpUrls(page), ['/teamclaude/acp/run']);
  const run = page.requests.find(r => r.url === '/teamclaude/acp/run');
  assert.deepEqual(JSON.parse(run.init.body), { id: 'a1', action: 'check' });
  let from = page.built.length;
  await page.answerTo('/teamclaude/acp/run', 200, { ok: true, run: 'r1', agent: DEMO_AGENT, action: 'check' });
  let drawn = texts(page.built.slice(from));
  assert.ok(drawn.includes('Running a check…'));
  assert.ok(drawn.includes('Cancel check') && !drawn.includes('Check'), 'a running check can be cancelled, not started twice');
  assert.deepEqual(acpUrls(page), [], 'the run is asked about on a timer, not at once');

  page.runTimers();
  assert.deepEqual(acpUrls(page), ['/teamclaude/acp/status']);
  assert.deepEqual(JSON.parse(page.requests.find(r => r.url === '/teamclaude/acp/status').init.body), { run: 'r1' });
  await page.answerTo('/teamclaude/acp/status', 200, { ok: true, run: 'r1', state: 'running' });
  assert.equal(page.requests.length, settled, 'still running: wait for the next tick, read nothing');
  page.runTimers();
  await page.answerTo('/teamclaude/acp/status', 200, { ok: true, run: 'r1', state: 'done' });
  assert.ok(page.requests.some(r => r.url === '/teamclaude/providers'), 'a run that ended is read back with the list');

  const last = {
    at: 1, action: 'check', ok: true, failure: null, message: 'not signed in', agent: { name: 'opencode', title: 'OpenCode', version: '1.2.3' },
    authMethods: [{ id: 'oauth', name: 'Browser login', description: 'Opens a browser', type: 'agent' }, { id: 'term', name: 'opencode auth login', description: '', type: 'terminal' }],
    signedIn: false, authenticated: false,
  };
  from = page.built.length;
  await page.answerTo('/teamclaude/providers', 200, providersReply({ agents: [{ ...DEMO_AGENT, last }] }));
  drawn = texts(page.built.slice(from));
  assert.ok(drawn.includes('Not signed in.'));
  assert.ok(drawn.includes('It answers as OpenCode 1.2.3.'));
  assert.ok(drawn.includes('To sign in, run this yourself in a terminal: opencode auth login'));
  assert.ok(drawn.includes('Sign in: Browser login'));
  assert.equal(popupButton(page, 'Sign in: opencode auth login'), undefined, 'a terminal sign-in is shown, never started from here');
  page.runTimers();
  assert.deepEqual(acpUrls(page), [], 'nothing is running, so nothing is asked');

  press(page, 'Sign in: Browser login');
  assert.deepEqual(JSON.parse(page.requests.find(r => r.url === '/teamclaude/acp/run').init.body), { id: 'a1', action: 'signin', methodId: 'oauth' });
  await page.answerTo('/teamclaude/acp/run', 500, { ok: false, error: 'the agent did not start' });
  assert.equal(popupMsg(page), 'The sign-in did not start: the agent did not start');
  press(page, 'Check');
  await page.answerTo('/teamclaude/acp/run', 403, { ok: false, error: 'not from this machine' });
  assert.equal(popupMsg(page), 'The check did not start: not from this machine');
});

test('a running check can be cancelled, and closing the popup stops the asking', async () => {
  const page = await popupPage({ manualTimers: true });
  const dlg = watchDialog(page);
  await openPopup(page, { via: 'Coding agents', body: providersReply({ agents: [{ ...DEMO_AGENT, running: 'r7' }] }) });
  assert.ok(popupButton(page, 'Cancel check'), 'a run started earlier is still shown as running');
  press(page, 'Cancel check');
  assert.deepEqual(JSON.parse(page.requests.find(r => r.url === '/teamclaude/acp/cancel').init.body), { run: 'r7' });
  await page.answerTo('/teamclaude/acp/cancel', 200, { ok: true, cancelled: true });
  await page.answerTo('/teamclaude/providers', 200, providersReply({ agents: [{ ...DEMO_AGENT, running: 'r7' }] }));

  page.byId('addDlgClose').fire('click');
  assert.equal(dlg.closed, 1);
  page.runTimers();
  assert.deepEqual(acpUrls(page), [], 'a closed popup asks about no run');
});

test('Remove on a coding agent needs a second, separate press', async () => {
  const page = await popupPage();
  await openPopup(page, { via: 'Coding agents', body: providersReply({ agents: [copyOf(DEMO_AGENT)] }) });
  const drawn = texts(press(page, 'Remove'));
  assert.ok(drawn.includes('Confirm remove') && !drawn.includes('Remove'));
  assert.equal(page.focused.at(-1).el, popupButton(page, 'Confirm remove'), 'the keyboard stays on the button it pressed');
  assert.equal(popupButton(page, 'Confirm remove').className, 'btn rm danger');
  assert.deepEqual(page.requests, [], 'the first press removes nothing');
  press(page, 'Confirm remove');
  assert.deepEqual(page.requests, [], 'nor does the second half of a double click');

  const realNow = Date.now;
  Date.now = () => realNow() + 1000;
  try {
    press(page, 'Confirm remove');
    assert.equal(page.requests[0].url, '/teamclaude/acp/remove');
    assert.deepEqual(JSON.parse(page.requests[0].init.body), { id: 'a1' });
    await page.answer(409, { ok: false, error: 'it is running a check' });
    assert.equal(popupMsg(page), 'The agent was not removed: it is running a check');

    // A refused removal is asked for again from the start.
    press(page, 'Remove');
    assert.deepEqual(page.requests, []);
    Date.now = () => realNow() + 2000;
    press(page, 'Confirm remove');
    const from = page.built.length;
    await page.answer(200, { ok: true, removed: true });
    assert.equal(popupMsg(page), 'Removed OpenCode.');
    assert.ok(texts(page.built.slice(from)).includes('No coding agents yet.'));
    assert.ok(texts(page.built.slice(from)).includes('Add an agent'));
  } finally {
    Date.now = realNow;
  }
});

test('the popup closes by its button, by Escape and by a click outside, and drops a reply that comes back to a closed one', async () => {
  const page = await popupPage();
  const dlg = watchDialog(page);
  page.click('Sign in');
  page.byId('addDlgClose').fire('click');
  assert.equal(dlg.closed, 1);
  let from = page.built.length;
  await page.answerTo('/teamclaude/providers', 200, providersReply());
  assert.deepEqual(page.built.slice(from), [], 'a list that arrives after the close draws nothing');

  // Opened again, it reads again and starts on the chooser, not where it was.
  await openPopup(page);
  assert.equal(dlg.shown, 2);
  pickBySearch(page, 'deepseek');
  const key = field(page, 'password');
  key.value = 'sk-demo-1';
  press(page, 'Add account');
  // Escape: the browser closes the dialog itself and says so with `close`.
  page.byId('addDlg').fire('close');
  assert.equal(dlg.closed, 1, 'the page does not close what the browser already closed');
  const noteLine = page.byId('note');
  from = page.built.length;
  await page.answerTo('/teamclaude/providers/backend', 200, { ok: true, added: true, account: { name: 'late', provider: 'deepseek' } });
  assert.equal(noteLine.textContent, '', 'an answer to a form that is gone is not reported as if it were on screen');
  assert.deepEqual(page.built.slice(from), []);

  page.click('Sign in');
  assert.equal(dlg.shown, 3);
  assert.equal(popupTitle(page), 'Sign in');
  assert.equal(page.findLast(e => e.id === 'addFind').value, '', 'the search starts empty');
  // A click inside the popup is not a click outside it.
  page.byId('addDlg').fire('click', { target: page.byId('addDlgBody') });
  assert.equal(dlg.closed, 1);
  page.byId('addDlg').fire('click', { target: page.byId('addDlg') });
  assert.equal(dlg.closed, 2);
  page.byId('addDlgClose').fire('click');
  assert.equal(dlg.closed, 2, 'closing a closed popup does nothing');
});

test('a key the proxy no longer accepts closes the popup and asks for the key again', async () => {
  const page = await popupPage({ storedKey: 'tc-old' });
  const dlg = watchDialog(page);
  page.click('Sign in');
  await page.answerTo('/teamclaude/providers', 401, { error: 'bad key' });
  assert.equal(dlg.closed, 1);
  assert.equal(page.store.has('teamclaude-dashboard-key'), false);
  assert.equal(page.byId('keybox').style.display, 'block');
});

test('every way of closing the popup puts the keyboard back on the button that opened it', async () => {
  const page = await popupPage();
  watchDialog(page);
  // A browser that had no focused button to return to leaves focus on the body.
  const body = {};
  page.document.body = body;
  const opener = popupButton(page, 'Sign in');

  await openPopup(page);
  page.document.activeElement = body;
  page.byId('addDlgClose').fire('click');
  assert.equal(page.document.activeElement, opener, 'after the Close button');

  await openPopup(page);
  page.document.activeElement = body;
  // Escape: the browser closes the dialog itself and says so with `close`.
  page.byId('addDlg').fire('close');
  assert.equal(page.document.activeElement, opener, 'after Escape');

  await openPopup(page);
  pickBySearch(page, 'deepseek');
  field(page, 'password').value = 'sk-demo-1';
  press(page, 'Add account');
  page.document.activeElement = body;
  await page.answerTo('/teamclaude/providers/backend', 200, { ok: true, added: true, account: { name: 'demo', provider: 'deepseek' } });
  assert.equal(page.document.activeElement, opener, 'after an account was added');

  // Focus the browser did hand back, or that the owner moved, is left alone.
  await openPopup(page);
  const elsewhere = page.byId('note');
  page.document.activeElement = elsewhere;
  page.byId('addDlgClose').fire('click');
  assert.equal(page.document.activeElement, elsewhere);
});

test('a popup left open is closed when the page learns it is signed in with a client key', async () => {
  const page = await popupPage();
  const dlg = watchDialog(page);
  await openPopup(page);
  page.poll();
  await page.answerTo('/teamclaude/status', 200, { caller: callerView('ci'), accounts: [] });
  assert.equal(dlg.closed, 1);
  assert.equal(page.byId('addBar').style.display, 'none');
});

test('a client key the proxy refuses the list to is told so, with the three sign-ins left as they were', async () => {
  const page = await popupPage();
  page.click('Sign in');
  await page.answerTo('/teamclaude/providers', 403, { ok: false, error: 'a client key cannot sign accounts in' });
  const notice = page.findLast(e => e.className === 'adst warn');
  assert.equal(notice.textContent, 'The full provider list could not be read (a client key cannot sign accounts in). Claude, Codex and Grok still work.');
  assert.equal(page.labelled('Add an agent by its command'), 0);
});
