// The grant picker keeps a fresh read and explicit confirmation separate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resetOffered, resetRequest, resetGrantRows, resetDefaultGrant, resetSummaryLines, resetConfirmLines, resetRedeemOutcome, accountBadges } from '../src/dashboard.js';

const OPERATOR = { kind: 'operator', client: null, refused: [] };
const CLIENT = {
  kind: 'client', client: 'ci',
  refused: ['/teamclaude/threshold', '/teamclaude/resets/read', '/teamclaude/resets/redeem',
    '/teamclaude/login/start', '/teamclaude/login/finish', '/teamclaude/login/cancel'],
};
const RESET_NOW = 1_800_000_000_000;
const heldAccount = (resetCredits) => ({ name: 'alice@example.com', provider: 'anthropic', type: 'oauth', quota: { resetCredits } });

test('a card offers Spend reset exactly when its badge counts a usable reset, and never to a client key', () => {
  const held = heldAccount({ available: 1, seenAt: RESET_NOW });
  assert.equal(resetOffered(held, OPERATOR, RESET_NOW), true);
  assert.equal(resetOffered(held, undefined, RESET_NOW), true);
  assert.equal(resetOffered(held, CLIENT, RESET_NOW), false);
  // Either refusal withholds it: the click reads before it spends.
  assert.equal(resetOffered(held, { refused: ['/teamclaude/resets/read'] }, RESET_NOW), false);
  assert.equal(resetOffered(held, { refused: ['/teamclaude/resets/redeem'] }, RESET_NOW), false);
  // The same readings the badge drops: none held, lapsed, or too old to trust.
  const none = [
    heldAccount({ available: 0, seenAt: RESET_NOW }),
    heldAccount({ available: 1, seenAt: RESET_NOW, expiresAt: RESET_NOW - 1 }),
    heldAccount({ available: 1, seenAt: RESET_NOW - 10 * 24 * 3600_000 }),
    { name: 'bob', quota: {} }, { name: 'carol' }, null,
  ];
  for (const account of none) {
    assert.equal(resetOffered(account, OPERATOR, RESET_NOW), false, JSON.stringify(account));
    const badges = accountBadges(account, null, null, RESET_NOW).map(b => b.text);
    assert.ok(!badges.some(text => /reset/.test(text)), 'no badge either');
  }
  assert.ok(accountBadges(held, null, null, RESET_NOW).some(b => b.text === '1 reset credit'));
});

test('resetRequest names the account, and the grant only for a spend, and never forces', () => {
  const read = resetRequest('read', 'alice@example.com', null, 'tc-k');
  assert.equal(read.url, '/teamclaude/resets/read');
  assert.equal(read.init.method, 'POST');
  assert.equal(read.init.headers['x-api-key'], 'tc-k');
  assert.deepEqual(JSON.parse(read.init.body), { account: 'alice@example.com' });
  const spend = resetRequest('redeem', 'alice@example.com', 'g-weekly', 'tc-k');
  assert.equal(spend.url, '/teamclaude/resets/redeem');
  assert.deepEqual(JSON.parse(spend.init.body), { account: 'alice@example.com', grantId: 'g-weekly' });
});

const grant = (over) => ({ id: 'g', kind: 'weekly', label: null, resetsLeft: 1, resetsTotal: 1, clears: ['five_hour', 'seven_day'],
  endsAt: null, next: false, blocked: null, warnings: [], ...over });
const WEEKLY = grant({ id: 'g-weekly', next: true });
const FABLE = grant({ id: 'g-fable', kind: 'fable', clears: ['seven_day_overage_included'], warnings: ['no weekly limit is exhausted'] });
const SPENT = grant({ id: 'g-spent', resetsLeft: 0, blocked: 'no resets left' });
const PAUSED = grant({ id: 'g-paused', kind: 'session', clears: ['five_hour'], blocked: 'reset is paused' });
const CODEX = grant({ id: 'c-1', kind: 'codex', label: 'Rate limit reset', clears: [] });
const details = (grants, over) => ({ provider: 'claude', error: null, seenAt: RESET_NOW - 12_000, stale: false, retryAt: null,
  ineligibleReason: null, atLimit: true, exhausted: ['seven_day'], cooldownUntil: null, weeklyResetsAt: null, fleetHoldUntil: null, grants, ...over });

test('resetGrantRows lists the grants that still hold a reset, with what each clears', () => {
  const rows = resetGrantRows(details([WEEKLY, SPENT, FABLE, PAUSED]), RESET_NOW);
  assert.deepEqual(rows.map(r => r.id), ['g-weekly', 'g-fable', 'g-paused'], 'a grant with nothing left is not listed');
  assert.equal(rows[0].title, 'Weekly reset');
  assert.equal(rows[0].text, '1 left · clears 5h + week · next');
  // A Fable reset clears the Fable weekly only, and the row says so.
  assert.equal(rows[1].title, 'Fable reset');
  assert.equal(rows[1].text, '1 left · clears Fable week');
  assert.deepEqual(rows[1].warnings, ['no weekly limit is exhausted']);
  assert.equal(rows[2].blocked, 'reset is paused');
  const codex = resetGrantRows(details([CODEX], { provider: 'codex' }), RESET_NOW)[0];
  assert.equal(codex.title, 'Codex reset credit (Rate limit reset)');
  assert.equal(codex.text, '1 left · clears the spent rate-limit windows of this Codex account');
  // An expiry is said with the same formatter the page uses, so this holds in any locale.
  const ends = RESET_NOW + 3 * 24 * 3600_000;
  const day = new Date(ends).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  assert.equal(resetGrantRows(details([grant({ endsAt: ends })]), RESET_NOW)[0].text, `1 left · clears 5h + week · expires ${day}`);
  assert.deepEqual(resetGrantRows(null, RESET_NOW), []);
  assert.deepEqual(resetGrantRows({ error: 'could not read reset status' }, RESET_NOW), []);
});

test('the confirmation opens on the only spendable grant, and asks when there are several', () => {
  assert.equal(resetDefaultGrant(resetGrantRows(details([WEEKLY, PAUSED]), RESET_NOW)), 'g-weekly');
  assert.equal(resetDefaultGrant(resetGrantRows(details([WEEKLY, FABLE]), RESET_NOW)), null);
  assert.equal(resetDefaultGrant(resetGrantRows(details([PAUSED]), RESET_NOW)), null);
  assert.equal(resetDefaultGrant([]), null);
});

test('the confirmation names the account, the grant and the windows it clears, and says it cannot be undone', () => {
  const [weekly, fable] = resetGrantRows(details([WEEKLY, FABLE]), RESET_NOW);
  assert.deepEqual(resetConfirmLines('alice@example.com', weekly), [
    { cls: '', text: 'Spend one Weekly reset on alice@example.com?' },
    { cls: '', text: 'It clears 5h + week.' },
    { cls: 'error', text: 'A spend cannot be undone.' },
  ]);
  // A Fable reset leaves the shared weekly spent; its warnings are the
  // server's, shown before the person agrees.
  assert.deepEqual(resetConfirmLines('alice@example.com', fable), [
    { cls: '', text: 'Spend one Fable reset on alice@example.com?' },
    { cls: '', text: 'It clears Fable week. It does not clear the weekly limit the other models share.' },
    { cls: 'warn', text: 'no weekly limit is exhausted' },
    { cls: 'error', text: 'A spend cannot be undone.' },
  ]);
  const [codex] = resetGrantRows(details([CODEX], { provider: 'codex' }), RESET_NOW);
  assert.equal(resetConfirmLines('carol', codex)[1].text, 'It clears the spent rate-limit windows of this Codex account.');
});

test('resetSummaryLines says how old the reading is, the limit state and the holds', () => {
  assert.deepEqual(resetSummaryLines({ read: true, readableAt: null, details: details([WEEKLY]) }, RESET_NOW), [
    { cls: '', text: 'Claude · as of 12s ago' },
    { cls: '', text: 'at a limit: week' },
  ]);
  // Inside the read floor the server answered from its cache: said, with the wait.
  const cached = resetSummaryLines({ read: false, readableAt: RESET_NOW + 45_000, details: details([WEEKLY], { atLimit: false, exhausted: [], seenAt: RESET_NOW - 75_000 }) }, RESET_NOW);
  assert.deepEqual(cached, [
    { cls: '', text: 'Claude · as of 1m ago' },
    { cls: '', text: 'not at a limit' },
    { cls: 'warn', text: 'this is the last reading; a fresh read is allowed in 45s' },
  ]);
  const held = resetSummaryLines({ read: true, details: details([WEEKLY], { fleetHoldUntil: RESET_NOW + 600_000, ineligibleReason: 'plan' }) }, RESET_NOW);
  assert.ok(held.some(l => l.cls === 'warn' && l.text.startsWith('a reset was spent, or may have been, within the last hour; hold until ')));
  assert.ok(held.some(l => l.cls === 'error' && l.text === 'ineligible: plan'));
  // A read that failed with nothing cached: the error, and no limit line to mislead.
  assert.deepEqual(resetSummaryLines({ read: true, details: details([], { error: 'HTTP 429', seenAt: null, atLimit: null, retryAt: RESET_NOW + 30_000 }) }, RESET_NOW), [
    { cls: '', text: 'Claude' },
    { cls: 'error', text: 'HTTP 429' },
    { cls: 'warn', text: 'retry in 30s' },
  ]);
  assert.deepEqual(resetSummaryLines({ read: false, details: null }, RESET_NOW), [{ cls: 'warn', text: 'no reset reading for this account yet' }]);
});

test('resetRedeemOutcome shows the server\'s own line for a spend, a refusal and an unread verdict', () => {
  assert.deepEqual(resetRedeemOutcome(200, { ok: true, redeemed: true, message: 'Manually redeemed a claude reset on "alice" (reset)', resetsLeft: 0, cleared: ['five_hour', 'seven_day'] }),
    { kind: 'ok', text: 'Manually redeemed a claude reset on "alice" (reset) · 0 left · cleared 5h + week' });
  // The hold after a recent claim: the server's words, and nothing forced.
  const hold = 'Manual reset on "alice": a reset was spent, or may have been, within the last hour; read again, and send "force": true to spend another';
  assert.deepEqual(resetRedeemOutcome(409, { ok: false, redeemed: false, uncertain: false, error: hold }), { kind: 'error', text: hold });
  assert.deepEqual(resetRedeemOutcome(502, { ok: false, redeemed: false, uncertain: true, error: 'Manual reset on "alice": no answer' }),
    { kind: 'warn', text: 'Manual reset on "alice": no answer · no verdict was read, so the reset may have been spent' });
  assert.deepEqual(resetRedeemOutcome(403, { ok: false, error: 'a client key cannot spend resets' }), { kind: 'error', text: 'a client key cannot spend resets' });
  assert.deepEqual(resetRedeemOutcome(500, null), { kind: 'error', text: 'status 500' });
});

// The helpers above reach the page as source text. resetOffered calls
// heldResetCredits, which calls heldResetKinds, and the labels are module
// constants: a page missing any of them would throw at first render.
