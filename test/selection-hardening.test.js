import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';

function oauth(name, extra = {}) {
  return { name, type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000, ...extra };
}

// Make an account genuinely unavailable via near-quota with a FUTURE reset, so
// selection has to fall through to the probe/soonest-reset fallback paths.
function nearQuotaFutureReset(am, i) {
  am.accounts[i].quota.unified7d = 0.999;
  am.accounts[i].quota.unified7dReset = Date.now() + 3600_000;
}

// F1: the "all unavailable → soonest reset" fallback in _selectNext must not
// resurrect a DISABLED account. The disabled check in _isAvailable short-circuits
// before the expired-hold clear, so a disabled account with a past hold slips
// into the fallback and (pre-fix) got force-reactivated.
test('the soonest-reset fallback never resurrects a disabled account', () => {
  const am = new AccountManager([oauth('disabled'), oauth('busy')], 0.98);
  am.markRateLimited(0, 1);
  am.accounts[0].rateLimitedUntil = Date.now() - 5000; // hold already expired…
  am.accounts[0].disabled = true;                      // …but operator-disabled
  nearQuotaFutureReset(am, 1);                          // the other account is genuinely busy

  const acct = am.getActiveAccount();
  assert.notEqual(acct?.name, 'disabled');             // never selected
  assert.equal(am.accounts[0].disabled, true);         // still disabled
  assert.equal(am.accounts[0].status, 'throttled');    // NOT flipped to active
  assert.notEqual(am.accounts[0].rateLimitedUntil, null); // hold NOT cleared
});

// F1 (sibling): the same must hold for an errored (dead-token) account.
test('the soonest-reset fallback never resurrects an errored account', () => {
  const am = new AccountManager([oauth('broken'), oauth('busy')], 0.98);
  am.markRateLimited(0, 1);
  am.accounts[0].rateLimitedUntil = Date.now() - 5000;
  am.accounts[0].status = 'error'; // token needs re-login
  nearQuotaFutureReset(am, 1);

  const acct = am.getActiveAccount();
  assert.notEqual(acct?.name, 'broken');
  assert.equal(am.accounts[0].status, 'error'); // not silently reactivated
});

// F2: a request for an OWNED model must never fall back / probe onto a non-owner
// account (which would just reject the unknown model id). When the owner is
// unavailable, the correct result is "nothing" (→ synthetic 429), not a Claude
// account.
test('an owned-model request never falls back to a non-owner account', () => {
  const am = new AccountManager([
    oauth('claude'),
    oauth('deepseek', { models: ['deepseek-chat'], priority: 100 }),
  ], 0.98);
  am.markRateLimited(1, 3600);        // the sole owner is throttled (future hold)
  nearQuotaFutureReset(am, 0);        // the Claude account is busy too

  const acct = am.getActiveAccount(null, 'deepseek-chat');
  assert.notEqual(acct?.name, 'claude'); // the deepseek model must not hit Claude
});

// Positive control: with no owner declared, the probe/fallback still works
// normally (ownership routing is inert unless someone declares a models list).
test('ownership guard is inert when no account claims the model', () => {
  const am = new AccountManager([oauth('a'), oauth('b')], 0.98);
  nearQuotaFutureReset(am, 0);
  nearQuotaFutureReset(am, 1);
  // Every account near quota → a probe is allowed; some account is returned.
  const acct = am.getActiveAccount(null, 'claude-sonnet-4-6');
  assert.ok(acct, 'a probe target should still be selectable');
});

// F1 (cooldowns): nor an account sitting out an entitlement or routing cooldown.
// unavailableReason reports either before the lines that clear a lapsed 429
// hold, so a hold that has ended stays on the account and the soonest-reset
// fallback read it as reset - sending the request to an account upstream had
// just refused, or whose proxy could not be reached, while the probe skips both.
// Concurrent requests on one account reach this state: one is answered 429,
// another 403 or fails to reach the proxy.
for (const [what, arm, extra] of [
  ['an entitlement', (am) => am.markEntitlementDenied(0, { seconds: 60 }), {}],
  ['a routing', (am) => am.markRoutingFailed(0, 60), { routing: 'socks5://127.0.0.1:1' }],
]) {
  test(`the soonest-reset fallback never resurrects an account in ${what} cooldown`, () => {
    const am = new AccountManager([oauth('cooling', extra), oauth('busy')], 0.98);
    am.markRateLimited(0, 1);
    am.accounts[0].rateLimitedUntil = Date.now() - 5000; // hold already expired…
    assert.ok(arm(am) > Date.now(), 'precondition: the cooldown is armed');  // …but cooling down
    nearQuotaFutureReset(am, 1);

    const acct = am.getActiveAccount();
    assert.notEqual(acct?.name, 'cooling');
    assert.equal(am.accounts[0].status, 'throttled');       // NOT flipped to active
    assert.notEqual(am.accounts[0].rateLimitedUntil, null); // hold NOT cleared
  });

  // Control: the fallback still does its job once the cooldown is over. An
  // exhausted account is one nothing but this fallback brings back, and it
  // flips the status to active on the way - so the pick is the fallback's.
  test(`the soonest-reset fallback revives an account whose ${what.replace(/^an? /, '')} cooldown has ended`, () => {
    const am = new AccountManager([oauth('cooling', extra), oauth('busy')], 0.98);
    am.markRateLimited(0, 1);
    am.accounts[0].rateLimitedUntil = Date.now() - 5000;
    am.accounts[0].status = 'exhausted';
    arm(am);
    am.accounts[0].entitlementDeniedUntil &&= Date.now() - 1;
    am.accounts[0].routingFailedUntil &&= Date.now() - 1;
    nearQuotaFutureReset(am, 1);

    assert.equal(am.getActiveAccount()?.name, 'cooling');
    assert.equal(am.accounts[0].status, 'active');
  });
}

// The soonest-reset fallback picks among accounts every normal path refused, so
// no later check stops it from reviving an account its filters should skip.
// `reset` sits behind the current account, which is busy until a future reset.
// A quota 429 rejected `reset`'s week with no reading to clear, and its hold
// and that weekly reset have both passed since: upstream's verdict, still
// fresh, keeps every normal path off it. With the revalidation probe spent as
// well, only this fallback brings it back, on the lapsed weekly reset. Every
// account after the first is set up as `reset` is, its weekly reset `resetIn(i)`
// seconds out, all of them lapsed by the tick.
function fallbackFleet(t, accounts = [oauth('busy'), oauth('reset')], options = {}, logs = [], resetIn = i => 95 - 5 * i) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2030, 0, 1) });
  const log = console.log;
  console.log = (...args) => { logs.push(args.join(' ')); };
  t.after(() => { console.log = log; });
  // The verdict has to outlast the tick below, whatever the environment sets.
  const am = new AccountManager(accounts, 0.98, { statusStaleMs: 30 * 60_000, ...options });
  nearQuotaFutureReset(am, 0);
  for (let i = 1; i < accounts.length; i++) {
    am.updateQuota(i, {
      'anthropic-ratelimit-unified-status': 'rejected',
      'anthropic-ratelimit-unified-7d-status': 'rejected',
      'anthropic-ratelimit-unified-7d-reset': String(Date.now() / 1000 + resetIn(i)),
    }, null, 429);
    am.markRateLimited(i, 60);
  }
  t.mock.timers.tick(120_000);
  am._nextProbeAt = Date.now() + 60_000;
  return am;
}

// Normal selection would pick the same account if it stopped seeing the
// rejection, so only the fallback's own line shows the fallback picked it.
const revivedByFallback = (/** @type {string[]} */ logs, /** @type {string} */ name) => logs.some(l => l.includes(`Account "${name}" reset, switching to it`));

test('the soonest-reset fallback moves the cursor to the account it revives and begins its ramp', t => {
  const logs = [];
  const am = fallbackFleet(t, undefined, {}, logs);
  assert.equal(am.getActiveAccount()?.name, 'reset');
  assert.ok(revivedByFallback(logs, 'reset'));
  assert.equal(am.getStatus().currentAccount, 'reset');
  assert.equal(am.accounts[1].rampStartedAt, Date.now());
});

for (const [what, bar, exclude] of [
  ['excluded from the request', () => {}, new Set([1])],
  ['cordoned', am => am.setCordoned(1, true), null],
  ['refused on billing', am => am.markBillingRejected(1), null],
]) {
  test(`the soonest-reset fallback never revives an account ${what}`, t => {
    const am = fallbackFleet(t);
    bar(am);
    assert.notEqual(am.getActiveAccount(exclude)?.name, 'reset');
    assert.equal(am.accounts[1].rampStartedAt ?? null, null);
  });
}

const fableOnBusy = [{ name: 'fable', match: ['*fable*'], accounts: ['busy'] }];

test('the soonest-reset fallback asks the route of the request model', t => {
  const logs = [];
  const am = fallbackFleet(t, undefined, { routes: fableOnBusy }, logs);
  assert.notEqual(am.getActiveAccount(null, 'claude-fable-5-1')?.name, 'reset');
  assert.equal(am.accounts[1].rampStartedAt ?? null, null);
  assert.equal(am.getActiveAccount(null, 'claude-opus-5')?.name, 'reset');
  assert.ok(revivedByFallback(logs, 'reset'));
  // Opus matches no route, so a fallback that refused every routed request
  // would pass the lines above: a route that allows `reset` must revive it.
  am.setRoutes([{ ...fableOnBusy[0], accounts: ['reset'] }]);
  // The Opus request left the cursor on `reset`; back on `busy`, the revival
  // cannot come from the current account alone.
  am.currentIndex = 0;
  logs.length = 0;
  assert.equal(am.getActiveAccount(null, 'claude-fable-5-1')?.name, 'reset');
  assert.ok(revivedByFallback(logs, 'reset'));
});

// The request-model pass that follows revives the same account either way, so
// the advisor's route shows in whether selection had to give the advisor up,
// the one case the log names the advisor.
const advisorGivenUp = (/** @type {string[]} */ logs, advisor) => logs.some(l => l.includes(`"${advisor}"`));
test('an account the advisor model\'s route bars is revived only once selection gives the advisor up', t => {
  const logs = [];
  const am = fallbackFleet(t, undefined, { routes: fableOnBusy }, logs);
  assert.equal(am.getActiveAccount(null, 'claude-opus-5', 'claude-fable-5-1')?.name, 'reset');
  assert.ok(revivedByFallback(logs, 'reset'));
  assert.ok(advisorGivenUp(logs, 'claude-fable-5-1'));
});

test('the soonest-reset fallback revives an account the advisor model\'s route allows', t => {
  const logs = [];
  const sonnetOnReset = { name: 'sonnet', match: ['*sonnet*'], accounts: ['reset'] };
  const am = fallbackFleet(t, undefined, { routes: [...fableOnBusy, sonnetOnReset] }, logs);
  assert.equal(am.getActiveAccount(null, 'claude-opus-5', 'claude-sonnet-4-6')?.name, 'reset');
  assert.ok(revivedByFallback(logs, 'reset'));
  assert.ok(!advisorGivenUp(logs, 'claude-sonnet-4-6'));
});

// The earlier lapsed reset is on the account listed later, so list order cannot pick it.
for (const [advisor, revived] of [[null, 'early'], ['claude-sonnet-4-6', 'late']]) {
  test(`the soonest-reset fallback revives the earliest reset ${advisor ? 'the advisor model\'s route allows' : 'for a request with no advisor'}`, t => {
    const logs = [];
    const sonnetOnLater = { name: 'sonnet', match: ['*sonnet*'], accounts: ['later', 'late'] };
    const am = fallbackFleet(t, [oauth('busy'), oauth('later'), oauth('late'), oauth('early')], { routes: [sonnetOnLater] }, logs);
    assert.equal(am.getActiveAccount(null, 'claude-opus-5', advisor)?.name, revived);
    assert.ok(revivedByFallback(logs, revived));
    if (advisor) assert.ok(!advisorGivenUp(logs, advisor));
  });
}

// The earliest eligible reset is listed ahead of another lapsed one here. A
// fallback that takes the last eligible account fails these tests.
for (const [advisor, revived] of [[null, 'first'], ['claude-sonnet-4-6', 'early']]) {
  test(`the soonest-reset fallback revives the earliest reset ahead of a later one ${advisor ? 'the advisor model\'s route allows' : 'for a request with no advisor'}`, t => {
    const logs = [];
    const sonnetOnBoth = { name: 'sonnet', match: ['*sonnet*'], accounts: ['early', 'late'] };
    const am = fallbackFleet(t, [oauth('busy'), oauth('first'), oauth('early'), oauth('late')], { routes: [sonnetOnBoth] }, logs, i => 75 + 5 * i);
    assert.equal(am.getActiveAccount(null, 'claude-opus-5', advisor)?.name, revived);
    assert.ok(revivedByFallback(logs, revived));
    if (advisor) assert.ok(!advisorGivenUp(logs, advisor));
  });
}
