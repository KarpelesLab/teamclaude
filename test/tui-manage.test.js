import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TUI } from '../src/tui.js';
import { AccountManager } from '../src/account-manager.js';

// The manage screen: `m`, an account, then everything done to one account.
// It replaced the dashboard's `d` (enable/disable) and `r` (resets) keys. Same
// approach as tui-accounts.test.js: a minimal AccountManager stand-in and a
// stubbed render(), so these exercise the state machine, not the terminal.

const stripAnsi = s => s.replace(/\x1b\[[0-9;]*m/g, '');
const settle = () => new Promise(resolve => setImmediate(resolve));
const logged = tui => tui.log.map(entry => stripAnsi(entry.msg));

function fleet() {
  return [
    { name: 'claude', index: 0, type: 'oauth', credential: 't', status: 'active', quota: {} },
    { name: 'codex', index: 1, type: 'oauth', provider: 'codex', credential: 't', status: 'active', quota: {} },
    { name: 'key', index: 2, type: 'apikey', credential: 'k', status: 'active', quota: {} },
    { name: 'backend', index: 3, type: 'oauth', upstream: 'https://api.example.com', credential: 't', status: 'active', quota: {} },
  ];
}

function makeTUI({ accounts = fleet(), saveConfig = async () => {}, remote = false } = {}) {
  const calls = { disabled: [], saves: 0 };
  const am = {
    accounts,
    currentIndex: 0,
    switchThreshold: 0.98,
    getRoutes() { return []; },
    setDisabled(idx, next) { calls.disabled.push([this.accounts[idx].name, next]); this.accounts[idx].disabled = next; },
  };
  accounts.forEach((a, i) => { a.id = a.id || `entry-${i}`; });
  const config = {
    proxy: { port: 1 },
    accounts: accounts.map(a => ({ id: a.id, name: a.name, type: a.type, ...(a.provider ? { provider: a.provider } : {}), ...(a.upstream ? { upstream: a.upstream } : {}) })),
    routes: [],
  };
  const tui = new TUI({
    accountManager: am, config, sx: null, remote,
    saveConfig: async (...args) => { calls.saves++; return saveConfig(...args); },
    syncAccounts: async () => 0,
    onQuit: () => {},
  });
  tui.render = () => {};
  return { tui, am, config, calls };
}

function open(tui, idx) {
  tui._key('m');
  tui.selIdx = idx;
  tui._key('enter');
}

const rows = tui => tui._manageActions(tui.manage.account).map(action => action.id);

function choose(tui, id) {
  const at = rows(tui).indexOf(id);
  assert.notEqual(at, -1, `the manage screen has no "${id}" row`);
  tui.manage.idx = at;
  tui._key('enter');
}

test('m opens the account picker, Enter the manage screen, Esc goes back to the dashboard', () => {
  const { tui } = makeTUI();
  tui._key('m');
  assert.equal(tui.mode, 'select');
  assert.equal(tui.selAction, 'manage');
  assert.match(stripAnsi(tui._renderFooter()), /Enter manage/);
  tui.selIdx = 1;
  tui._key('enter');
  assert.equal(tui.mode, 'manage');
  assert.equal(tui.manage.account.name, 'codex');
  assert.match(stripAnsi(tui._renderFooter()), /Enter change.*Esc back/);
  tui._key('esc');
  // Straight to the dashboard: the picker is not left open behind it.
  assert.equal(tui.mode, 'normal');
  assert.equal(tui.manage, null);

  // The same after a change was made on the screen, and with q.
  tui._key('m');
  tui.selIdx = 1;
  tui._key('enter');
  tui.manage.idx = 0;
  tui._key('enter');
  tui._key('q');
  assert.equal(tui.mode, 'normal');
  assert.equal(tui.manage, null);
});

test('d and r no longer do anything on the dashboard, and the footer offers manage', () => {
  const { tui } = makeTUI();
  for (const key of ['d', 'r']) {
    tui._key(key);
    assert.equal(tui.mode, 'normal');
  }
  const footer = stripAnsi(tui._renderFooter());
  assert.match(footer, / manage /);
  assert.doesNotMatch(footer, /disable|resets/);
});

test('attach mode has no manage screen', () => {
  const { tui } = makeTUI({ remote: true });
  tui._key('m');
  assert.equal(tui.mode, 'normal');
  assert.doesNotMatch(stripAnsi(tui._renderFooter()), /manage/);
});

test('each account lists only the rows that apply to it', () => {
  const { tui } = makeTUI();
  const expected = {
    claude: ['enabled', 'extraUsage'],
    codex: ['enabled', 'extraUsage'],
    key: ['enabled'],
    backend: ['enabled'],
  };
  for (const [idx, account] of tui.am.accounts.entries()) {
    tui.mode = 'normal';
    open(tui, idx);
    assert.deepEqual(rows(tui), expected[account.name], account.name);
  }
  // With reset actions and a sign-in available, the OAuth rows gain theirs.
  tui.resetActions = { read: async () => null, redeem: async () => ({}) };
  tui.loginAccount = async () => ({});
  tui.mode = 'normal';
  open(tui, 1);
  assert.deepEqual(rows(tui), ['enabled', 'extraUsage', 'resets', 'login']);
  tui.mode = 'normal';
  open(tui, 2);
  assert.deepEqual(rows(tui), ['enabled']);
  tui.mode = 'normal';
  open(tui, 3);
  assert.deepEqual(rows(tui), ['enabled', 'login']);
});

test('the screen names the account and draws one cursor, which the arrows move', () => {
  const { tui } = makeTUI();
  open(tui, 1);
  const lines = () => tui._manageLines(120).map(stripAnsi);
  assert.match(lines()[1], /Manage — codex/);
  assert.match(lines().find(line => line.includes('▸')), /▸ Enabled +yes/);
  assert.match(lines().find(line => line.includes('Extra usage')), /Extra usage +off +serve past plan limits on ChatGPT credits/);
  tui._key('down');
  assert.match(lines().find(line => line.includes('▸')), /▸ Extra usage/);
  tui._key('down');
  assert.equal(tui.manage.idx, 1, 'the cursor stops at the last row');
  tui._key('k');
  tui._key('up');
  assert.equal(tui.manage.idx, 0);
  assert.equal(lines().filter(line => line.includes('▸')).length, 1);
});

test('Enabled toggles the account, on its own config entry, and saves', async () => {
  const { tui, am, config, calls } = makeTUI();
  open(tui, 1);
  choose(tui, 'enabled');
  await settle();
  assert.deepEqual(calls.disabled, [['codex', true]]);
  assert.equal(config.accounts[1].disabled, true);
  assert.equal(config.accounts[0].disabled, undefined);
  assert.equal(calls.saves, 1);
  assert.match(logged(tui)[0], /Disabled account "codex"/);
  assert.equal(tui.mode, 'manage');
  assert.match(tui._manageLines(120).map(stripAnsi).find(line => line.includes('Enabled')), /Enabled +no/);
  choose(tui, 'enabled');
  await settle();
  assert.equal(am.accounts[1].disabled, false);
  assert.equal(config.accounts[1].disabled, false);
});

test('allowing extra usage asks first, and anything but y leaves it off', async () => {
  const { tui, am, config, calls } = makeTUI();
  open(tui, 1);
  choose(tui, 'extraUsage');
  assert.match(stripAnsi(tui._renderFooter()), /Spend ChatGPT credits on "codex" past its plan limits\? y\/N/);
  tui._key('n');
  await settle();
  assert.equal(tui.manage.confirming, null);
  assert.equal(am.accounts[1].allowExtraUsage, undefined);
  assert.equal('allowExtraUsage' in config.accounts[1], false);
  assert.equal(calls.saves, 0);

  choose(tui, 'extraUsage');
  tui._key('enter');
  await settle();
  assert.equal(calls.saves, 0, 'Enter is not a yes');
});

test('y allows extra usage live and on disk; turning it off needs no question', async () => {
  const { tui, am, config, calls } = makeTUI();
  open(tui, 0);
  choose(tui, 'extraUsage');
  assert.match(stripAnsi(tui._renderFooter()), /Spend paid extra usage on "claude" past its plan limits\? y\/N/);
  tui._key('y');
  await settle();
  assert.equal(am.accounts[0].allowExtraUsage, true);
  assert.equal(am.accounts[0].preferExtraUsage, false);
  assert.equal(config.accounts[0].allowExtraUsage, true);
  assert.equal(calls.saves, 1);
  assert.match(logged(tui)[0], /Allowed extra usage on "claude"/);
  assert.deepEqual(rows(tui), ['enabled', 'extraUsage', 'preferExtraUsage']);
  assert.match(tui._manageLines(120).map(stripAnsi).find(line => line.includes('Extra usage')), /Extra usage +allowed/);

  choose(tui, 'preferExtraUsage');
  tui._key('Y');
  await settle();
  assert.equal(am.accounts[0].preferExtraUsage, true);
  assert.equal(config.accounts[0].preferExtraUsage, true);

  // Off again: no question, and the preference goes with it. Explicit false,
  // so the save overrides a `true` still on disk.
  choose(tui, 'extraUsage');
  await settle();
  assert.equal(tui.manage.confirming, null);
  assert.equal(am.accounts[0].allowExtraUsage, false);
  assert.equal(am.accounts[0].preferExtraUsage, false);
  assert.equal(config.accounts[0].allowExtraUsage, false);
  assert.equal(config.accounts[0].preferExtraUsage, false);
  assert.match(logged(tui)[0], /Disallowed extra usage on "claude"/);
  assert.deepEqual(rows(tui), ['enabled', 'extraUsage']);
});

test('an extra-usage change whose save fails is put back, live and in the config', async () => {
  const { tui, am, config } = makeTUI({ saveConfig: async () => { throw new Error('disk full'); } });
  open(tui, 1);
  choose(tui, 'extraUsage');
  tui._key('y');
  await settle();
  assert.equal(am.accounts[1].allowExtraUsage, undefined);
  assert.equal('allowExtraUsage' in config.accounts[1], false);
  assert.match(logged(tui)[0], /Failed to save: disk full/);
});

test('an account that leaves the list closes its manage screen', () => {
  const { tui, am } = makeTUI();
  open(tui, 1);
  am.accounts.splice(1, 1);
  tui._key('enter');
  assert.equal(tui.mode, 'normal');
  assert.equal(tui.manage, null);
  assert.match(logged(tui)[0], /no longer listed/);
});

test('the screen shows the account\'s status block from a real account manager', () => {
  const am = new AccountManager([
    { name: 'claude@example.com', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 },
    { name: 'codex@example.com', type: 'oauth', provider: 'codex', accountId: 'acct', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 },
  ], 0.98);
  am.accounts[1].quota.codexCredits = { hasCredits: true, unlimited: false, balance: 2500, seenAt: Date.now() };
  const tui = new TUI({
    accountManager: am, config: { proxy: { port: 1 }, accounts: [], routes: [] }, sx: null,
    saveConfig: async () => {}, syncAccounts: async () => 0, onQuit: () => {},
  });
  tui.render = () => {};
  open(tui, 1);
  const text = tui._manageLines(160).map(stripAnsi).join('\n');
  assert.match(text, /Manage — codex@example\.com/);
  assert.match(text, /ChatGPT +2,500 credits — not used past plan limits \(allowExtraUsage is off\)/);
  assert.match(text, /Usage /);
  assert.doesNotMatch(text, /claude@example\.com/);
  for (const line of tui._manageLines(60)) assert.ok(stripAnsi(line).length < 60);
});
