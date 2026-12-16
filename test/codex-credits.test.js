import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { parseCodexCredits, codexCreditsSpendable } from '../src/codex-quota.js';
import { normalizeCodexUsagePayload } from '../src/codex-usage.js';
import { codexCreditsLine } from '../src/status-renderer.js';

// ChatGPT credits on a Codex account: a prepaid balance upstream bills once a
// plan window is spent. The proxy used to take such an account out of rotation
// at 100% whatever it held. With `accounts[].allowExtraUsage` it now serves on
// them, through the same fallback an Anthropic account's extra usage uses.

function codex(name, extra = {}) {
  return { name, type: 'oauth', provider: 'codex', accountId: 'acct-' + name, accessToken: 't-' + name, refreshToken: 'r', expiresAt: Date.now() + 3600_000, ...extra };
}

function claude(name, extra = {}) {
  return { name, type: 'oauth', accessToken: 't-' + name, refreshToken: 'r', expiresAt: Date.now() + 3600_000, ...extra };
}

const GPT = 'gpt-5';
const OPUS = 'claude-opus-5';
const HELD = { hasCredits: true, unlimited: false, balance: 2500 };
const NONE = { hasCredits: false, unlimited: false, balance: 0 };

function quietly(fn) {
  const log = console.log;
  console.log = () => {};
  try { return fn(); } finally { console.log = log; }
}

// Every account at 100% of its weekly window and the probe slot spent, so the
// walk reaches the point where without the opt-in it answers null.
function spentFleet(accounts, credits = {}) {
  const am = quietly(() => new AccountManager(accounts, 0.98));
  for (const a of am.accounts) {
    a.quota.unified7d = 1.0;
    if (credits[a.name]) a.quota.codexCredits = { ...credits[a.name], seenAt: Date.now() };
  }
  am._nextProbeAt = Date.now() + 60_000;
  return am;
}

const pickCodex = (am) => quietly(() => am.getActiveAccount(null, GPT, null, null, 'codex'));

// ── reading the balance ──────────────────────────────────────

test('the credits headers of a Codex response are parsed', () => {
  assert.deepEqual(parseCodexCredits({
    'x-codex-credits-has-credits': 'true',
    'x-codex-credits-unlimited': 'false',
    'x-codex-credits-balance': '2500',
  }), HELD);
  assert.deepEqual(parseCodexCredits({
    'x-codex-credits-has-credits': 'False',
    'x-codex-credits-unlimited': 'True',
  }), { hasCredits: false, unlimited: true, balance: null });
});

test('a response that does not state both flags says nothing about credits', () => {
  assert.equal(parseCodexCredits({}), null);
  assert.equal(parseCodexCredits({ 'x-codex-credits-balance': '2500' }), null);
  assert.equal(parseCodexCredits({ 'x-codex-credits-has-credits': 'true' }), null);
  assert.equal(parseCodexCredits({ 'x-codex-credits-has-credits': 'maybe', 'x-codex-credits-unlimited': 'false' }), null);
});

test('a balance that is not a non-negative number is dropped, not the reading', () => {
  for (const balance of ['', 'lots', '-5', 'Infinity']) {
    assert.deepEqual(parseCodexCredits({
      'x-codex-credits-has-credits': 'true',
      'x-codex-credits-unlimited': 'false',
      'x-codex-credits-balance': balance,
    }), { hasCredits: true, unlimited: false, balance: null }, balance);
  }
});

test('the usage probe reads the same balance from its payload', () => {
  assert.deepEqual(normalizeCodexUsagePayload({ credits: { has_credits: true, unlimited: false, balance: '2500' } }).credits, HELD);
  assert.deepEqual(normalizeCodexUsagePayload({ credits: { has_credits: false, unlimited: false, balance: '0' } }).credits, NONE);
  assert.equal(normalizeCodexUsagePayload({}).credits, null);
  assert.equal(normalizeCodexUsagePayload({ credits: null }).credits, null);
  assert.equal(normalizeCodexUsagePayload({ credits: { balance: '2500' } }).credits, null);
});

test('spendable means credits held or unlimited', () => {
  assert.equal(codexCreditsSpendable(HELD), true);
  assert.equal(codexCreditsSpendable({ hasCredits: false, unlimited: true, balance: null }), true);
  assert.equal(codexCreditsSpendable(NONE), false);
  assert.equal(codexCreditsSpendable(null), false);
  assert.equal(codexCreditsSpendable(undefined), false);
});

test('a response and a probe both record the balance on the account', () => {
  const am = new AccountManager([codex('a')], 0.98);
  quietly(() => am.updateQuota(0, {
    'x-codex-credits-has-credits': 'true',
    'x-codex-credits-unlimited': 'false',
    'x-codex-credits-balance': '2500',
  }, GPT));
  const first = am.accounts[0].quota.codexCredits;
  assert.deepEqual({ ...first, seenAt: null }, { ...HELD, seenAt: null });
  assert.equal(Number.isFinite(first.seenAt), true);

  // A response that states no credits leaves the reading alone.
  quietly(() => am.updateQuota(0, { 'x-codex-plan-type': 'pro' }, GPT));
  assert.equal(am.accounts[0].quota.codexCredits.balance, 2500);

  quietly(() => am.applyCodexUsageData(0, { credits: NONE }));
  assert.equal(am.accounts[0].quota.codexCredits.hasCredits, false);
  assert.equal(am.accounts[0].quota.codexCredits.balance, 0);

  // Nor does a probe that states none.
  quietly(() => am.applyCodexUsageData(0, { credits: null }));
  assert.equal(am.accounts[0].quota.codexCredits.hasCredits, false);
});

test('gaining and losing credits is logged once each', () => {
  const am = new AccountManager([codex('a')], 0.98);
  const lines = [];
  const log = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    am.applyCodexUsageData(0, { credits: NONE });
    am.applyCodexUsageData(0, { credits: HELD });
    am.applyCodexUsageData(0, { credits: { ...HELD, balance: 2400 } });
    am.applyCodexUsageData(0, { credits: NONE });
    am.applyCodexUsageData(0, { credits: NONE });
  } finally {
    console.log = log;
  }
  const about = lines.filter(l => l.includes('ChatGPT credits'));
  assert.equal(about.length, 2);
  assert.match(about[0], /Account "a" holds 2500 ChatGPT credits/);
  assert.match(about[0], /not used by the proxy without allowExtraUsage/);
  assert.match(about[1], /Account "a" has no ChatGPT credits left/);
});

// ── selection ────────────────────────────────────────────────

test('a Codex account can opt in, and only by a literal true', () => {
  const am = new AccountManager([
    codex('a', { allowExtraUsage: true }),
    codex('b', { allowExtraUsage: 'yes' }),
    codex('c', { allowExtraUsage: true, preferExtraUsage: true }),
    codex('d'),
  ], 0.98);
  assert.deepEqual(am.accounts.map(a => a.allowExtraUsage), [true, false, true, false]);
  assert.deepEqual(am.accounts.map(a => a.preferExtraUsage), [false, false, true, false]);
});

test('without the opt-in a spent Codex account stays out, whatever it holds', () => {
  const am = spentFleet([codex('a'), codex('b')], { a: HELD, b: HELD });
  assert.equal(pickCodex(am), null);
  assert.equal(am.fallbackTier(am.accounts[0], GPT), null);
});

test('with every Codex account spent, the opted-in one serves on its credits', () => {
  const am = spentFleet([codex('a'), codex('paid', { allowExtraUsage: true })], { paid: HELD });
  assert.equal(am.fallbackTier(am.accounts[1], GPT), 'paid');
  const picked = pickCodex(am);
  assert.equal(picked?.name, 'paid');
  // Not a normal pick: the account still reads as out of quota, and as billing.
  assert.equal(am.unavailableReason(picked, GPT), 'quota');
  assert.equal(am.onExtraUsage(picked.index), true);
});

test('an opted-in account whose reading says it holds no credits is not billed', () => {
  const am = spentFleet([codex('a'), codex('paid', { allowExtraUsage: true })], { paid: NONE });
  assert.equal(am.fallbackTier(am.accounts[1], GPT), null);
  assert.equal(pickCodex(am), null);
});

test('a no-credits reading stops binding once it is an hour old', () => {
  const am = spentFleet([codex('paid', { allowExtraUsage: true })], { paid: NONE });
  am.accounts[0].quota.codexCredits.seenAt = Date.now() - 59 * 60_000;
  assert.equal(am.fallbackTier(am.accounts[0], GPT), null);
  am.accounts[0].quota.codexCredits.seenAt = Date.now() - 61 * 60_000;
  assert.equal(am.fallbackTier(am.accounts[0], GPT), 'paid');
  // A reading that says credits are held does not age out of use.
  am.accounts[0].quota.codexCredits = { ...HELD, seenAt: Date.now() - 30 * 86_400_000 };
  assert.equal(am.fallbackTier(am.accounts[0], GPT), 'paid');
});

test('with no credits reading yet, upstream decides', () => {
  const am = spentFleet([codex('a'), codex('paid', { allowExtraUsage: true })]);
  assert.equal(am.fallbackTier(am.accounts[1], GPT), 'paid');
  assert.equal(pickCodex(am)?.name, 'paid');
});

test('unlimited credits count as credits', () => {
  const am = spentFleet([codex('paid', { allowExtraUsage: true })], { paid: { hasCredits: false, unlimited: true, balance: null } });
  assert.equal(pickCodex(am)?.name, 'paid');
});

test('included quota on another Codex account is used before any credits', () => {
  const am = spentFleet([codex('free'), codex('paid', { allowExtraUsage: true })], { paid: HELD });
  // Past the 0.98 switch threshold, but not out of quota.
  am.accounts[0].quota.unified7d = 0.99;
  assert.equal(am.fallbackTier(am.accounts[0], GPT), 'free');
  const picked = pickCodex(am);
  assert.equal(picked?.name, 'free');
  assert.equal(am.onExtraUsage(am.accounts[1].index), false);
});

test('a Codex account under its threshold keeps the fallback from running', () => {
  const am = spentFleet([codex('fresh'), codex('paid', { allowExtraUsage: true })], { paid: HELD });
  am.accounts[0].quota.unified7d = 0.5;
  assert.equal(pickCodex(am)?.name, 'fresh');
  assert.equal(am.onExtraUsage(am.accounts[1].index), false);
});

test('Codex credits are never spent on a Claude request, nor the other way', () => {
  const am = spentFleet([
    claude('claude'),
    codex('codex', { allowExtraUsage: true }),
  ], { codex: HELD });
  assert.equal(quietly(() => am.getActiveAccount(null, OPUS)), null);

  const other = spentFleet([
    claude('claude', { allowExtraUsage: true }),
    codex('codex'),
  ], { codex: HELD });
  assert.equal(pickCodex(other), null);
});

test('a disabled Codex account is not billed', () => {
  const am = spentFleet([codex('a'), codex('paid', { allowExtraUsage: true, disabled: true })], { paid: HELD });
  assert.equal(pickCodex(am), null);
});

// ── status ───────────────────────────────────────────────────

const plain = (/** @type {string} */ s) => s;
const paint = /** @type {any} */ ({ dim: plain, cyan: plain, gray: plain, yellow: plain, red: plain, green: plain });

test('the status line shows the balance and whether the proxy may use it', () => {
  const now = Date.now();
  const quota = { codexCredits: { ...HELD, seenAt: now - 4 * 60_000 } };
  assert.equal(codexCreditsLine({ allowExtraUsage: true, quota }, paint, now),
    'ChatGPT  2,500 credits — billed past plan limits, as of 4m ago');
  assert.equal(codexCreditsLine({ allowExtraUsage: false, quota }, paint, now),
    'ChatGPT  2,500 credits — not used past plan limits (allowExtraUsage is off), as of 4m ago');
  assert.equal(codexCreditsLine({ allowExtraUsage: true, quota: { codexCredits: { hasCredits: false, unlimited: true, balance: null, seenAt: now - 60_000 } } }, paint, now),
    'ChatGPT  unlimited credits — billed past plan limits, as of 1m ago');
});

test('an account with no credits, or no reading, has no line', () => {
  const now = Date.now();
  assert.equal(codexCreditsLine({ quota: { codexCredits: { ...NONE, seenAt: now } } }, paint, now), null);
  assert.equal(codexCreditsLine({ quota: {} }, paint, now), null);
  assert.equal(codexCreditsLine(null, paint, now), null);
});

test('the status payload carries the reading', () => {
  const am = spentFleet([codex('paid', { allowExtraUsage: true })], { paid: HELD });
  const row = quietly(() => am.getStatus()).accounts[0];
  assert.equal(row.allowExtraUsage, true);
  assert.equal(row.fallbackTier, 'paid');
  assert.equal(row.quota.codexCredits.balance, 2500);
});
