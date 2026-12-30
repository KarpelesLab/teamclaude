import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { TUI } from '../src/tui.js';
import { RemoteAccountManager } from '../src/tui-remote.js';

// ► read the single `currentIndex`, so a mixed pool marked only the provider that
// moved last. Each pool has its own marker now, locally and in attach mode.

const HOUR = 3600_000;
const claude = (name) => ({ name, type: 'oauth', accessToken: `t-${name}`, refreshToken: 'r', expiresAt: Date.now() + HOUR });
const codex = (name) => ({ name, type: 'oauth', provider: 'codex', accountId: `acct-${name}`, accessToken: `c-${name}`, refreshToken: 'r', expiresAt: Date.now() + HOUR });
const apikey = (name) => ({ name, type: 'apikey', apiKey: `k-${name}` });

const SGR = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g');

/** The names the dashboard marks with ►, drawn from a full render at 120 columns. */
function markedNames(am, { remote = false } = {}) {
  const tui = new TUI({
    accountManager: am, config: { proxy: { port: 1 }, accounts: [], routes: [] }, sx: null,
    saveConfig: async () => {}, syncAccounts: async () => 0, onQuit: () => {}, probeQuota: () => {},
    ...(remote ? { remote: {} } : {}),
  });
  const cols = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  const rows = Object.getOwnPropertyDescriptor(process.stdout, 'rows');
  Object.defineProperty(process.stdout, 'columns', { value: 120, configurable: true });
  Object.defineProperty(process.stdout, 'rows', { value: 30, configurable: true });
  let buf = '';
  try {
    tui._paint = (b) => { buf = b; };
    tui.running = true;
    tui.render(true);
  } finally {
    if (cols) Object.defineProperty(process.stdout, 'columns', cols);
    else delete process.stdout.columns;
    if (rows) Object.defineProperty(process.stdout, 'rows', rows);
    else delete process.stdout.rows;
  }
  // The name right after the marker: a Claude row also draws ► before the F7 bar
  // of the account the Fable route targets, which is not this marker.
  return buf.replace(SGR, '').split('\r\n').map(l => l.match(/►\s+(\S+@\S+)/)?.[1]).filter(Boolean);
}

test('a mixed pool marks the current account of each provider', () => {
  const am = new AccountManager([claude('a@x.com'), claude('b@x.com'), codex('k1@x.com'), codex('k2@x.com')], 0.98);
  // An operator switch on each side; currentIndex ends on the Codex account.
  am.setCurrentAccount(1);
  am.setCurrentAccount(3);
  assert.deepEqual(markedNames(am).sort(), ['b@x.com', 'k2@x.com']);
});

test('a single-provider pool keeps its one marker', () => {
  const am = new AccountManager([claude('a@x.com'), claude('b@x.com')], 0.98);
  am.setCurrentAccount(1);
  assert.deepEqual(markedNames(am), ['b@x.com']);
});

test('a shared API-key account is marked when a pool\'s cursor names it', () => {
  // Codex subscriptions all out of rotation: the key, which serves either pool, is
  // where the next Codex request lands, and the status payload says so too.
  const am = new AccountManager([claude('a@x.com'), apikey('key@x.com'), codex('k1@x.com')], 0.98);
  am.accounts[2].disabled = true;
  const status = am.getStatus();
  assert.equal(am.currentIndexFor('codex'), 1);
  assert.equal(status.currentAccounts.codex, 'key@x.com');
  assert.ok(markedNames(am).includes('key@x.com'));
});

test('attach mode marks each pool from the per-provider cursors the server sends', () => {
  const rm = new RemoteAccountManager();
  const status = {
    // The same address on both sides: the lookup has to match the provider too.
    accounts: [
      { name: 'me@x.com', type: 'oauth', provider: 'anthropic', quota: {} },
      { name: 'other@x.com', type: 'oauth', provider: 'anthropic', quota: {} },
      { name: 'me@x.com', type: 'oauth', provider: 'codex', quota: {} },
    ],
    currentAccount: 'other@x.com',
    currentAccounts: { anthropic: 'other@x.com', codex: 'me@x.com' },
  };
  rm.applyStatus(status);
  assert.equal(rm.currentIndexFor('anthropic'), 1);
  assert.equal(rm.currentIndexFor('codex'), 2);
  assert.deepEqual(markedNames(rm, { remote: true }).sort(), ['me@x.com', 'other@x.com']);

  // A name the payload no longer lists marks nothing, as currentIndex does.
  rm.applyStatus({ ...status, currentAccounts: { anthropic: 'other@x.com', codex: 'gone@x.com' } });
  assert.equal(rm.currentIndexFor('codex'), null);

  // A server too old to send currentAccounts has one cursor, for its own pool only.
  rm.applyStatus({ ...status, currentAccounts: undefined });
  assert.equal(rm.currentIndexFor('anthropic'), 1);
  assert.equal(rm.currentIndexFor('codex'), null);
  assert.deepEqual(markedNames(rm, { remote: true }), ['other@x.com']);

  // Anything but an object is treated as absent.
  rm.applyStatus({ ...status, currentAccounts: ['me@x.com'] });
  assert.equal(rm.currentAccounts, null);
});

test('attach mode tells a shared API key from a Codex login with the same address', () => {
  // Same address as an API key and a Codex login; with the login disabled the key
  // is Codex's current account, and only its position tells the two rows apart.
  const am = new AccountManager([claude('a@x.com'), apikey('me@x.com'), codex('me@x.com')], 0.98);
  am.accounts[2].disabled = true;
  const status = JSON.parse(JSON.stringify(am.getStatus()));
  assert.equal(status.currentAccounts.codex, 'me@x.com');
  assert.equal(status.currentIndexes.codex, 1);
  const rm = new RemoteAccountManager();
  rm.applyStatus(status);
  assert.equal(rm.currentIndexFor('codex'), 1, 'the key, not the disabled login');
  // An index outside the list is dropped rather than trusted.
  rm.applyStatus({ ...status, currentIndexes: { codex: 99 } });
  assert.equal(rm.currentIndexFor('codex'), null);
});

// ► marks the default target (status's `defaultTargets`), not the rotation
// cursor: a current account that is cordoned, disabled or outranked keeps the
// cursor while the next request goes elsewhere. With distributeSessions on,
// placement never moves the cursor, so the two stay apart.

test('the marker follows the default target when a cordoned account holds the cursor', () => {
  for (const distributeSessions of [true, false]) {
    const am = new AccountManager([claude('a@x.com'), claude('b@x.com')], 0.98, { distributeSessions });
    am.accounts[0].cordoned = true;
    const status = am.getStatus();
    assert.equal(status.currentAccount, 'a@x.com');
    assert.equal(status.defaultTarget, 'b@x.com');
    assert.deepEqual(markedNames(am), ['b@x.com'], `distributeSessions: ${distributeSessions}`);
    assert.equal(am.currentIndex, 0, 'drawing moves no cursor');
  }
});

test('the marker follows the default target when a higher-priority account outranks the current one', () => {
  const am = new AccountManager([{ ...claude('a@x.com'), priority: 10 }, claude('b@x.com')], 0.98, { distributeSessions: true });
  assert.equal(am.getStatus().defaultTarget, 'b@x.com');
  assert.deepEqual(markedNames(am), ['b@x.com']);
});

test('a mixed pool marks the default target of each provider', () => {
  const am = new AccountManager([claude('a@x.com'), claude('b@x.com'), codex('k1@x.com'), codex('k2@x.com')], 0.98, { distributeSessions: true });
  am.setCurrentAccount(0);
  am.setCurrentAccount(2);
  am.accounts[0].cordoned = true;
  am.accounts[2].cordoned = true;
  assert.deepEqual(am.getStatus().defaultTargets, { anthropic: 'b@x.com', codex: 'k2@x.com' });
  assert.deepEqual(markedNames(am).sort(), ['b@x.com', 'k2@x.com']);
});

test('a pool nothing can serve has no marker, locally and attached', () => {
  const am = new AccountManager([claude('a@x.com'), claude('b@x.com'), codex('k1@x.com')], 0.98);
  am.accounts[0].disabled = true;
  am.accounts[1].disabled = true;
  const status = JSON.parse(JSON.stringify(am.getStatus()));
  assert.equal(status.defaultTargets.anthropic, null);
  assert.deepEqual(markedNames(am), ['k1@x.com']);
  const rm = new RemoteAccountManager();
  rm.applyStatus(status);
  assert.deepEqual(markedNames(rm, { remote: true }), ['k1@x.com']);
});

/** Every account at `used` of its 5-hour window, with the probe slot spent. */
function spend(am, used) {
  for (const a of am.accounts) Object.assign(a.quota, { unified5h: used, unified5hReset: Date.now() + HOUR });
  am._nextProbeAt = Date.now() + HOUR;
}

/** Who serves four requests of one provider, without the transition lines. */
function served(am, provider) {
  const log = console.log;
  console.log = () => {};
  try {
    return [0, 1, 2, 3].map(() => am.getActiveAccount(null, null, null, null, provider)?.name ?? null);
  } finally { console.log = log; }
}

/** The marks on the server's own screen, an attached one, and one attached to a
 * server that sends no `defaultIndexes`. */
function marksEverywhere(am) {
  const status = JSON.parse(JSON.stringify(am.getStatus()));
  const attached = (payload) => {
    const rm = new RemoteAccountManager();
    rm.applyStatus(payload);
    return markedNames(rm, { remote: true }).sort();
  };
  return [markedNames(am).sort(), attached(status), attached({ ...status, defaultIndexes: undefined })];
}

test('the marker stays on the account serving as the extra-usage fallback', () => {
  // 1.0 is billed overage; 0.99 is past the threshold with quota left.
  for (const used of [1.0, 0.99]) {
    const am = new AccountManager([
      { ...claude('a@x.com'), allowExtraUsage: true }, claude('b@x.com'),
      { ...codex('k1@x.com'), allowExtraUsage: true },
    ], 0.98);
    spend(am, used);
    assert.deepEqual(served(am, 'anthropic'), Array(4).fill('a@x.com'));
    assert.deepEqual(served(am, 'codex'), Array(4).fill('k1@x.com'));
    assert.deepEqual(am.getStatus().defaultTargets, { anthropic: null, codex: null });
    assert.deepEqual(marksEverywhere(am), Array(3).fill(['a@x.com', 'k1@x.com']), `used: ${used}`);
  }
});

test('a spent pool whose fallback cannot serve either has no marker', () => {
  const am = new AccountManager([{ ...claude('a@x.com'), allowExtraUsage: true }, claude('b@x.com')], 0.98);
  spend(am, 1.0);
  am.accounts[0].quota.spend = { enabled: false };
  assert.deepEqual(served(am, 'anthropic'), Array(4).fill(null));
  assert.deepEqual(marksEverywhere(am), [[], [], []]);

  // Anything but a tier name in the payload reads as no tier.
  const status = JSON.parse(JSON.stringify(am.getStatus()));
  status.accounts[0].fallbackTier = 'yes';
  const rm = new RemoteAccountManager();
  rm.applyStatus(status);
  assert.deepEqual(markedNames(rm, { remote: true }), []);
});

test('attach mode places each marker by defaultIndexes', () => {
  // An OAuth login and an API key under one name, then a Codex pool whose only
  // target is a shared API key: a name alone tells neither apart.
  const same = new AccountManager([claude('me@x.com'), apikey('me@x.com')], 0.98);
  same.accounts[0].cordoned = true;
  const status = JSON.parse(JSON.stringify(same.getStatus()));
  assert.deepEqual(status.defaultIndexes, { anthropic: 1 });
  const rm = new RemoteAccountManager();
  rm.applyStatus(status);
  assert.equal(rm.defaultIndexFor('anthropic'), 1, 'the key, not the cordoned login');

  const shared = new AccountManager([claude('a@x.com'), codex('k1@x.com'), apikey('key@x.com')], 0.98);
  shared.accounts[1].disabled = true;
  rm.applyStatus(JSON.parse(JSON.stringify(shared.getStatus())));
  assert.equal(rm.defaultIndexFor('codex'), 2);
  assert.deepEqual(markedNames(rm, { remote: true }).sort(), markedNames(shared).sort());

  // An index outside the list is dropped, and a non-object reads as absent.
  rm.applyStatus({ ...status, defaultIndexes: { anthropic: 99 } });
  assert.equal(rm.defaultIndexFor('anthropic'), null);
  rm.applyStatus({ ...status, defaultIndexes: ['x'] });
  assert.equal(rm.defaultIndexes, null);
});

test('attach mode against a server without defaultIndexes goes by name, else the cursor', () => {
  const accounts = [
    { name: 'a@x.com', type: 'oauth', provider: 'anthropic', quota: {} },
    { name: 'b@x.com', type: 'oauth', provider: 'anthropic', quota: {} },
    { name: 'k1@x.com', type: 'oauth', provider: 'codex', quota: {} },
    { name: 'key@x.com', type: 'apikey', provider: 'anthropic', quota: {} },
  ];
  const base = { accounts, currentAccount: 'a@x.com', currentAccounts: { anthropic: 'a@x.com', codex: 'k1@x.com' } };
  const rm = new RemoteAccountManager();
  rm.applyStatus({ ...base, defaultTargets: { anthropic: 'b@x.com', codex: 'key@x.com' } });
  assert.deepEqual(markedNames(rm, { remote: true }).sort(), ['b@x.com', 'key@x.com']);

  // A name the payload no longer lists marks nothing.
  rm.applyStatus({ ...base, defaultTargets: { anthropic: 'gone@x.com', codex: 'k1@x.com' } });
  assert.equal(rm.defaultIndexFor('anthropic'), null);

  // A null target is the server saying none, not a reason to show the cursor.
  rm.applyStatus({ ...base, defaultTargets: { anthropic: null, codex: 'k1@x.com' } });
  assert.equal(rm.defaultIndexFor('anthropic'), null);
  assert.deepEqual(markedNames(rm, { remote: true }), ['k1@x.com']);

  // Two rows answer to the name: keep the cursor rather than guess.
  rm.applyStatus({
    ...base,
    accounts: [...accounts, { name: 'b@x.com', type: 'apikey', provider: 'anthropic', quota: {} }],
    defaultTargets: { anthropic: 'b@x.com' },
  });
  assert.equal(rm.defaultIndexFor('anthropic'), 0);

  // No defaultTargets at all: the cursor, as before.
  rm.applyStatus(base);
  assert.deepEqual(markedNames(rm, { remote: true }).sort(), ['a@x.com', 'k1@x.com']);
});
