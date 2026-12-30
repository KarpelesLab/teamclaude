import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { removeAccount, ConfigOpError } from '../src/config-ops.js';

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

const makeAccounts = () => [
  { name: 'a0@example.com', type: 'apikey', apiKey: 'k0' },
  { name: 'a1@example.com', type: 'apikey', apiKey: 'k1' },
];

test('removeAccount splices the matched entry and refuses unknown or ambiguous queries', () => {
  const config = {
    accounts: [
      { name: 'alice@example.com', type: 'apikey', apiKey: 'k0' },
      { name: 'dup@example.com', type: 'apikey', apiKey: 'k1', orgName: 'Alpha', orgUuid: 'org-a' },
      { name: 'dup@example.com', type: 'apikey', apiKey: 'k2', orgName: 'Beta', orgUuid: 'org-b' },
    ],
  };
  assert.deepEqual(removeAccount(config, 'alice@example.com'), { name: 'alice@example.com', removed: true });
  assert.deepEqual(config.accounts.map(a => a.orgUuid), ['org-a', 'org-b']);

  assert.throws(() => removeAccount(config, 'nobody@example.com'), ConfigOpError);
  assert.throws(() => removeAccount(config, 'dup@example.com'), ConfigOpError);

  assert.deepEqual(removeAccount(config, 'dup@example.com', { orgFilter: 'Beta' }), { name: 'dup@example.com', removed: true });
  assert.deepEqual(config.accounts.map(a => a.orgUuid), ['org-a']);
});

test('POST /teamclaude/account-remove removes an account, reloads the fleet, and enforces gates', async () => {
  const am = new AccountManager(makeAccounts(), 0.98);
  const config = { accounts: makeAccounts() };
  const calls = [];
  const logs = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a) => { logs.push(a.join(' ')); };
  console.error = (...a) => { logs.push(a.join(' ')); };

  const hooks = {
    removeAccount: async (account, spec) => removeAccount(config, account, spec),
    reload: async () => {
      calls.push('reload');
      const keep = new Set(config.accounts.map(a => a.name));
      for (let i = am.accounts.length - 1; i >= 0; i--) {
        if (!keep.has(am.accounts[i].name)) am.removeAccount(i);
      }
      return 0;
    },
  };
  const proxy = createProxyServer(am, {
    proxy: { apiKey: 'k-proxy', clientKeys: [{ name: 'ci', key: 'k-client' }] },
    upstream: 'http://127.0.0.1:9',
  }, hooks);
  const port = await listen(proxy);
  const post = (body, headers = {}) => fetch(`http://127.0.0.1:${port}/teamclaude/account-remove`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'k-proxy', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

  try {
    // Client key is refused with 403 before parsing or mutating.
    let res = await post({ account: 'a0@example.com' }, { 'x-api-key': 'k-client' });
    assert.equal(res.status, 403);
    assert.equal(config.accounts.length, 2);

    // Invalid JSON / missing account / unknown account -> 400.
    res = await post('{not json');
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { ok: false, error: 'invalid request body' });

    res = await post({ account: '   ' });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { ok: false, error: 'missing "account"' });

    res = await post({ account: 'missing@example.com' });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /no account matches/);

    // Oversized body -> 413.
    res = await post(JSON.stringify({ account: 'x'.repeat(70 * 1024) }));
    assert.equal(res.status, 413);

    // Valid removal updates config, reloads AccountManager, and logs.
    res = await post({ account: 'a0@example.com' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, name: 'a0@example.com', removed: true });
    assert.deepEqual(calls, ['reload']);
    assert.deepEqual(config.accounts.map(a => a.name), ['a1@example.com']);
    assert.deepEqual(am.accounts.map(a => a.name), ['a1@example.com']);
    assert.ok(logs.some(l => l.includes('Removed account "a0@example.com" (control endpoint)')));
  } finally {
    console.log = origLog;
    console.error = origErr;
    proxy.close();
  }
});

test('POST /teamclaude/account-remove handles missing hooks, keyless remote callers, and reload errors', async () => {
  const am = new AccountManager(makeAccounts(), 0.98);

  // Missing removeAccount hook -> 501.
  const noHook = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: 'http://127.0.0.1:9' }, {});
  const noHookPort = await listen(noHook);
  try {
    const res = await fetch(`http://127.0.0.1:${noHookPort}/teamclaude/account-remove`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'k' },
      body: JSON.stringify({ account: 'a0@example.com' }),
    });
    assert.equal(res.status, 501);
  } finally {
    noHook.close();
  }

  // Missing reload hook -> 501.
  const noReload = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: 'http://127.0.0.1:9' }, {
    removeAccount: async () => ({ name: 'a0@example.com', removed: true }),
  });
  const noReloadPort = await listen(noReload);
  try {
    const res = await fetch(`http://127.0.0.1:${noReloadPort}/teamclaude/account-remove`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'k' },
      body: JSON.stringify({ account: 'a0@example.com' }),
    });
    assert.equal(res.status, 501);
  } finally {
    noReload.close();
  }

  // Reload error after config write -> 500.
  const origErr = console.error;
  console.error = () => {};
  const badReload = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: 'http://127.0.0.1:9' }, {
    removeAccount: async () => ({ name: 'a0@example.com', removed: true }),
    reload: async () => { throw new Error('disk gone'); },
  });
  const badReloadPort = await listen(badReload);
  try {
    const res = await fetch(`http://127.0.0.1:${badReloadPort}/teamclaude/account-remove`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'k' },
      body: JSON.stringify({ account: 'a0@example.com' }),
    });
    assert.equal(res.status, 500);
    assert.match((await res.json()).error, /reload failed/);
  } finally {
    console.error = origErr;
    badReload.close();
  }

  // Keyless proxy refuses forwarded remote callers and non-local Host headers with 403.
  const keyless = createProxyServer(am, { proxy: {}, upstream: 'http://127.0.0.1:9' }, {
    removeAccount: async () => ({ name: 'a0@example.com', removed: true }),
    reload: async () => 0,
  });
  const keylessPort = await listen(keyless);
  const rawPost = (headers) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: keylessPort, path: '/teamclaude/account-remove', method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
    }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(JSON.stringify({ account: 'a0@example.com' }));
  });
  try {
    const badHost = await rawPost({ host: 'attacker.example' });
    assert.equal(badHost.status, 403);
    const forwarded = await rawPost({ host: `127.0.0.1:${keylessPort}`, 'x-forwarded-for': '203.0.113.9' });
    assert.equal(forwarded.status, 403);
    assert.match(forwarded.body.error, /the account removal route serves only this machine/);
  } finally {
    keyless.close();
  }
});
