import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TUI } from '../src/tui.js';

// TUI account management (settings screen) + the on-demand quota probe (`p`).
// Same approach as tui-routes.test.js: a minimal AccountManager stand-in and a
// stubbed render() so these exercise the state machine, not the terminal.

function makeTUI({ accounts = [{ name: 'a', index: 0, type: 'oauth', credential: 't' }], probeQuota } = {}) {
  const calls = { added: [], removed: [], probed: 0 };
  const am = {
    accounts,
    currentIndex: 0,
    switchThreshold: 0.98,
    getRoutes() { return []; },
    updatePlanMetadata() {},
    addAccount(entry) { calls.added.push(entry); this.accounts.push({ ...entry, index: this.accounts.length }); },
    removeAccount(idx) { calls.removed.push(this.accounts[idx]?.name); this.accounts.splice(idx, 1); },
  };
  // An account carries the id of the config entry it was built from, which is
  // what pairs the two lists (see account-id.js). The harness stands in for the
  // startup path that assigns them, so it has to assign them too — the ids are
  // fixed rather than minted only because a test reads better that way.
  accounts.forEach((a, i) => { a.id = a.id || `entry-${i}`; });
  const config = {
    proxy: { port: 1 },
    accounts: accounts.map(a => ({ id: a.id, name: a.name, type: a.type })),
    routes: [],
  };
  const tui = new TUI({
    accountManager: am, config, sx: null,
    saveConfig: async () => {},
    syncAccounts: async () => 0,
    onQuit: () => {},
    probeQuota: probeQuota === undefined ? (() => { calls.probed++; }) : probeQuota,
  });
  tui.render = () => {}; // bypass terminal rendering
  return { tui, am, config, calls };
}

const type = (tui, s) => { for (const ch of s) tui._key(ch); };
const settle = () => new Promise(r => setTimeout(r, 5)); // let async handlers finish

// Open a settings row by its field id (robust to fields being added/reordered).
function openSettingsRow(tui, id) {
  tui._key('g');
  const idx = tui._settingsFields().findIndex(f => f.id === id);
  for (let i = 0; i < idx; i++) tui._key('down');
  tui._key('enter');
}

test('the a/r shortcuts are gone from normal mode', () => {
  const { tui } = makeTUI();
  tui._key('a');
  assert.equal(tui.mode, 'normal'); // no add chooser
  tui._key('r');
  assert.equal(tui.mode, 'normal'); // no remove selector
});

test('p probes quota on all accounts and logs the result', async () => {
  const { tui, calls } = makeTUI();
  tui._key('p');
  await settle();
  assert.equal(calls.probed, 1);
  assert.equal(tui.mode, 'normal'); // fire-and-forget, no mode change
  assert.ok(tui.log.some(l => /Refreshing quota on 1 account/.test(l.msg)));
  assert.ok(tui.log.some(l => /Quota refresh complete/.test(l.msg)));
});

test('p reports when there is nothing to probe (no OAuth accounts)', async () => {
  const { tui, calls } = makeTUI({ accounts: [{ name: 'k', index: 0, type: 'apikey' }] });
  tui._key('p');
  await settle();
  assert.equal(calls.probed, 0);
  assert.ok(tui.log.some(l => /No OAuth accounts to probe/.test(l.msg)));
});

test('a probe failure is logged, and a re-press probes again', async () => {
  let n = 0;
  const { tui } = makeTUI({ probeQuota: () => { n++; return Promise.reject(new Error('boom')); } });
  tui._key('p');
  await settle();
  assert.ok(tui.log.some(l => /Quota refresh failed: boom/.test(l.msg)));
  tui._key('p');
  await settle();
  assert.equal(n, 2); // the in-flight guard was released
});

test('settings → Add account → API key adds the account and returns to settings', async () => {
  const { tui, am, config, calls } = makeTUI();
  openSettingsRow(tui, 'addAccount');
  assert.equal(tui.mode, 'add');
  tui._key('k'); // API key path
  assert.equal(tui.mode, 'input');
  type(tui, 'sk-test');
  tui._key('enter');
  await settle();
  assert.equal(tui.mode, 'settings'); // input falls back to the launching screen
  assert.equal(calls.added.length, 1);
  assert.equal(am.accounts.length, 2);
  assert.equal(config.accounts.at(-1).type, 'apikey');
});

test('Esc backs out of the add chooser to settings', () => {
  const { tui } = makeTUI();
  openSettingsRow(tui, 'addAccount');
  tui._key('esc');
  assert.equal(tui.mode, 'settings');
});

test('settings → Remove account removes the picked account and returns to settings', async () => {
  const { tui, am, config, calls } = makeTUI({
    accounts: [
      { name: 'a', index: 0, type: 'oauth', credential: 't' },
      { name: 'b', index: 1, type: 'oauth', credential: 't' },
    ],
  });
  openSettingsRow(tui, 'removeAccount');
  assert.equal(tui.mode, 'select');
  assert.equal(tui.selAction, 'remove');
  tui._key('down'); // pick "b"
  tui._key('enter');
  await settle();
  assert.deepEqual(calls.removed, ['b']);
  assert.equal(am.accounts.length, 1);
  assert.equal(config.accounts.length, 1);
  assert.equal(tui.mode, 'settings'); // back where the flow started
});

test('the Remove account row is absent with no accounts, and Esc from remove-select returns to settings', () => {
  const none = makeTUI({ accounts: [] });
  assert.ok(!none.tui._settingsFields().some(f => f.id === 'removeAccount'));
  assert.ok(none.tui._settingsFields().some(f => f.id === 'addAccount')); // add still offered

  const { tui } = makeTUI();
  openSettingsRow(tui, 'removeAccount');
  tui._key('esc');
  assert.equal(tui.mode, 'settings');
});

test('Event logging setting cycles show → hide → block and writes config', async () => {
  const { tui, config } = makeTUI();
  config.eventLogging = 'hide';
  await tui._cycleEventLogging(+1); // hide → block
  assert.equal(config.eventLogging, 'block');
  await tui._cycleEventLogging(+1); // block → show
  assert.equal(config.eventLogging, 'show');
  await tui._cycleEventLogging(-1); // show → block
  assert.equal(config.eventLogging, 'block');
});

test('Blocked models editor: add a glob then delete it, persisting each change', async () => {
  const { tui, config } = makeTUI();
  openSettingsRow(tui, 'blocklist');
  assert.equal(tui.mode, 'blocklist');

  tui._key('a'); // add
  assert.equal(tui.mode, 'input');
  type(tui, '*fable*');
  tui._key('enter');
  await settle();
  assert.deepEqual(config.blockedModels, ['*fable*']);
  assert.equal(tui.mode, 'blocklist');

  tui._key('d'); // delete the selected entry
  await settle();
  assert.deepEqual(config.blockedModels, []);

  tui._key('esc');
  assert.equal(tui.mode, 'settings');
});

test('Blocked models editor: a duplicate glob is not added twice', async () => {
  const { tui, config } = makeTUI();
  config.blockedModels = ['*fable*'];
  openSettingsRow(tui, 'blocklist');
  tui._key('a');
  type(tui, '*fable*');
  tui._key('enter');
  await settle();
  assert.deepEqual(config.blockedModels, ['*fable*']);
});

test('select mode entered from the dashboard still returns to normal', () => {
  const { tui } = makeTUI();
  tui._key('d'); // enable/disable selector from normal mode
  assert.equal(tui.mode, 'select');
  tui._key('esc');
  assert.equal(tui.mode, 'normal');
});

// Importing the credentials of a second organization must not swallow the first.
// Both entries are named from the same email, so matching on the name alone drops
// one from the config and — worse here — rewrites the surviving in-memory
// account's accountUuid/orgUuid, collapsing two live accounts into one without
// even a restart.
test('importing a second org adds an account instead of overwriting the first', async () => {
  const accounts = [{ name: 'a@x.com', index: 0, type: 'oauth', credential: 'old', accountUuid: 'u1', orgUuid: 'o-personal', orgName: 'Personal' }];
  const { tui, am, config, calls } = makeTUI({ accounts });
  config.accounts = [{ id: accounts[0].id, name: 'a@x.com', type: 'oauth', accountUuid: 'u1', orgUuid: 'o-personal', orgName: 'Personal' }];
  tui._readCredentials = async () => ({ accessToken: 'new', refreshToken: 'r', expiresAt: Date.now() + 3600_000 });
  tui._readProfile = async () => ({ email: 'a@x.com', accountUuid: 'u1', orgUuid: 'o-acme', orgName: 'Acme' });

  await tui._doImport();

  assert.equal(config.accounts.length, 2);
  assert.equal(calls.added.length, 1);
  assert.equal(am.accounts[0].orgUuid, 'o-personal');       // the running account kept its identity
  assert.equal(am.accounts[0].credential, 'old');           // and its own token
  assert.deepEqual(config.accounts.map(a => a.name), ['a@x.com (Personal)', 'a@x.com (Acme)']);
});

test('re-importing the same account+org still updates in place', async () => {
  const accounts = [{ name: 'a@x.com', index: 0, type: 'oauth', credential: 'old', accountUuid: 'u1', orgUuid: 'o-acme', orgName: 'Acme' }];
  const { tui, am, config, calls } = makeTUI({ accounts });
  config.accounts = [{ id: accounts[0].id, name: 'a@x.com', type: 'oauth', accountUuid: 'u1', orgUuid: 'o-acme', orgName: 'Acme' }];
  tui._readCredentials = async () => ({ accessToken: 'fresh', refreshToken: 'r2', expiresAt: Date.now() + 3600_000 });
  tui._readProfile = async () => ({ email: 'a@x.com', accountUuid: 'u1', orgUuid: 'o-acme', orgName: 'Acme' });

  await tui._doImport();

  assert.equal(config.accounts.length, 1);
  assert.equal(calls.added.length, 0);
  assert.equal(am.accounts[0].credential, 'fresh');
});

test('re-importing an account gives the running one its email, without waiting for a reload', async () => {
  const accounts = [{ name: 'work', index: 0, type: 'oauth', credential: 'old', accountUuid: 'u1', orgUuid: 'o-acme', orgName: 'Acme', email: 'old@x.com' }];
  const { tui, am, config } = makeTUI({ accounts });
  config.accounts = [{ id: accounts[0].id, name: 'work', type: 'oauth', accountUuid: 'u1', orgUuid: 'o-acme', orgName: 'Acme', email: 'old@x.com' }];
  tui._readCredentials = async () => ({ accessToken: 'fresh', refreshToken: 'r2', expiresAt: Date.now() + 3600_000 });
  tui._readProfile = async () => ({ email: 'a@x.com', accountUuid: 'u1', orgUuid: 'o-acme', orgName: 'Acme' });

  await tui._doImport();

  assert.equal(config.accounts[0].name, 'work', 'the custom name is kept');
  assert.equal(config.accounts[0].email, 'a@x.com');
  assert.equal(am.accounts[0].email, 'a@x.com', 'the dashboard reads the running account');
});

test('re-importing a routed account keeps its proxy and says the profile lookup went around it', async () => {
  const accounts = [{ name: 'a@x.com', index: 0, type: 'oauth', credential: 'old', accountUuid: 'u1', orgUuid: 'o-acme', orgName: 'Acme' }];
  const { tui, config } = makeTUI({ accounts });
  config.accounts = [{ id: accounts[0].id, name: 'a@x.com', type: 'oauth', accountUuid: 'u1', orgUuid: 'o-acme', orgName: 'Acme', routing: 'socks5h://alice:s3cret@proxy.example.com:1080' }];
  tui._readCredentials = async () => ({ accessToken: 'fresh', refreshToken: 'r2', expiresAt: Date.now() + 3600_000 });
  tui._readProfile = async () => ({ email: 'a@x.com', accountUuid: 'u1', orgUuid: 'o-acme', orgName: 'Acme' });

  await tui._doImport();

  assert.equal(config.accounts[0].routing, 'socks5h://alice:s3cret@proxy.example.com:1080', 'the import carries no routing key, so the entry keeps its own');
  const lines = tui.log.map(l => l.msg);
  assert.ok(lines.some(l => /"a@x\.com" has its own proxy, and this import's profile lookup did not go through it/.test(l)), lines.join('\n'));
  assert.equal(lines.some(l => l.includes('s3cret')), false);
});

test('import with an unidentified profile adds no placeholder account', async () => {
  const { tui, am, config, calls } = makeTUI();
  tui._readCredentials = async () => ({
    accessToken: 'invalid',
    refreshToken: 'invalid-refresh',
    expiresAt: Date.now() - 1,
  });
  tui._readProfile = async () => ({ error: 'expired token' });

  await tui._doImport();

  assert.equal(config.accounts.length, 1);
  assert.equal(am.accounts.length, 1);
  assert.equal(calls.added.length, 0);
  assert.ok(tui.log.some(l => /Import refused: could not identify OAuth account/.test(l.msg)));
});

test('email-only profile re-import preserves known running identity', async () => {
  const accounts = [{
    name: 'a@x.com',
    index: 0,
    type: 'oauth',
    credential: 'old',
    accountUuid: 'u1',
    orgUuid: 'o1',
    orgName: 'Example',
  }];
  const { tui, am, config } = makeTUI({ accounts });
  config.accounts = [{
    id: accounts[0].id,
    name: 'a@x.com',
    type: 'oauth',
    accountUuid: 'u1',
    orgUuid: 'o1',
    orgName: 'Example',
  }];
  tui._readCredentials = async () => ({
    accessToken: 'fresh',
    refreshToken: 'fresh-refresh',
    expiresAt: Date.now() + 3600_000,
  });
  tui._readProfile = async () => ({ email: 'a@x.com' });

  await tui._doImport();

  assert.equal(am.accounts[0].accountUuid, 'u1');
  assert.equal(am.accounts[0].orgUuid, 'o1');
  assert.equal(am.accounts[0].orgName, 'Example');
  assert.equal(am.accounts[0].credential, 'fresh');
});

test('import stores quota tier metadata returned by the OAuth profile', async () => {
  const { tui, config } = makeTUI({ accounts: [] });
  const expiresAt = 1_900_000_000_000;
  tui._readCredentials = async () => ({ accessToken: 'fresh', refreshToken: 'r', expiresAt });
  tui._readProfile = async () => ({
    email: 'team@x.com', accountUuid: 'u1', orgUuid: 'o1', orgName: 'Team',
    organizationType: 'claude_team', rateLimitTier: 'default_raven', seatTier: 'team_standard',
    hasClaudeMax: true, hasClaudePro: false,
  });

  await tui._doImport();

  // The entry id is minted per entry and is not a tier field (#199), so it is
  // checked for shape and set aside rather than pinned to a value the test
  // cannot know. Everything else is compared exactly.
  const { id, ...entry } = config.accounts[0];
  assert.match(id, /^[0-9a-f-]{36}$/, 'a new entry is given an id');
  assert.deepEqual(entry, {
    name: 'team@x.com', type: 'oauth', source: 'import',
    accountUuid: 'u1', orgUuid: 'o1', orgName: 'Team', email: 'team@x.com',
    organizationType: 'claude_team', rateLimitTier: 'default_raven', seatTier: 'team_standard',
    hasClaudeMax: true, hasClaudePro: false,
    accessToken: 'fresh', refreshToken: 'r', expiresAt,
  });
});

// Node's setInterval takes a 32-bit millisecond delay; an interval past
// 2,147,483 s overflows it and the probe fires every millisecond instead.
test('a probe interval over seven days is refused, not scheduled', async () => {
  const { tui, config } = makeTUI();
  config.quotaProbeSeconds = 300;
  await tui._doSetProbe('2147484');
  assert.equal(config.quotaProbeSeconds, 300);
  assert.ok(tui.log.some(l => /at most 604800s/.test(l.msg)), 'the refusal is logged');
  assert.equal(tui.mode, 'settings');
  // The ceiling itself is accepted.
  await tui._doSetProbe('604800');
  assert.equal(config.quotaProbeSeconds, 604800);
});


// The footer echoes the prompt buffer while it is typed. For a key, that echo
// is the key in clear on a screen that is often shared.
test('an API key being typed is masked in the footer', () => {
  const { tui } = makeTUI();
  openSettingsRow(tui, 'addAccount');
  tui._key('k');
  type(tui, 'sk-secret');
  const footer = tui._renderFooter().replace(/\x1b\[[0-9;]*m/g, '');
  assert.doesNotMatch(footer, /sk-secret/);
  assert.match(footer, /API key: \*{9}█/);
  tui._key('esc');
  // The next, ordinary prompt echoes again.
  tui._promptInput('Switch threshold (%)', () => {});
  type(tui, '95');
  assert.match(tui._renderFooter(), /95█/);
});
