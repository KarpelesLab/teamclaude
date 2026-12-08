// accounts[].afterResets: a last-resort account automatic selection holds back
// until the rest of the pool is dry and the reset redeemer has had its turn
// (#813). A pin still reaches it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { syncAccountsFromDisk } from '../src/sync-accounts.js';

const H = 3600_000, DAY = 24 * H;
const FABLE = 'claude-fable-5-1';
const oauth = (/** @type {string} */ name) => ({ name, type: 'oauth', accessToken: 't-' + name, refreshToken: 'r', expiresAt: Date.now() + H, orgUuid: 'org-' + name });

/** @param {Record<string, any>} account */
function fableSpent(account) {
  Object.assign(account.quota, { unified5h: 0.1, unified7d: 0.5, unified7dFable: 1, unified7dFableReset: Date.now() + 3 * DAY });
}

/**
 * Two Claude subscriptions and a backend marked afterResets, all sent to one
 * mock upstream that records which credential each request carried. The
 * reserve is given the best priority, so only the flag can hold it back.
 * @param {{ spent?: boolean, redeem?: null | ((cands: Record<string, any>[]) => Promise<Record<string, any>>), path?: string }} opts
 */
async function oneRequest({ spent = false, redeem = null, path = '/v1/messages' }) {
  /** @type {string[]} */
  const served = [];
  const upstream = http.createServer((req, res) => {
    req.resume();
    served.push(String(req.headers['x-api-key'] || req.headers.authorization || '').replace(/^Bearer /, ''));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  const port = await new Promise(r => upstream.listen(0, '127.0.0.1', () => r(/** @type {any} */ (upstream.address()).port)));
  const url = `http://127.0.0.1:${port}`;
  const am = new AccountManager([
    { ...oauth('a'), priority: 1 },
    { ...oauth('b'), priority: 1 },
    { name: 'bk', type: 'apikey', apiKey: 'k-bk', upstream: url, priority: 0, afterResets: true },
  ], 0.98);
  if (spent) for (const a of am.accounts.slice(0, 2)) fableSpent(a);
  am._nextProbeAt = Date.now() + H;
  /** @type {string[][]} */
  const asked = [];
  const hooks = redeem ? { redeemClaudeResetForPool: async (/** @type {Record<string, any>[]} */ cands) => {
    asked.push(cands.map(a => a.name));
    return redeem(cands);
  } } : {};
  const proxy = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: url }, hooks);
  const pport = await new Promise(r => proxy.listen(0, '127.0.0.1', () => r(/** @type {any} */ (proxy.address()).port)));
  try {
    const res = await fetch(`http://127.0.0.1:${pport}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: FABLE, max_tokens: 1, messages: [] }) });
    await res.text();
    return { status: res.status, served, asked };
  } finally { proxy.close(); upstream.close(); }
}

test('the reserve is skipped while another account can serve, whatever its priority', async () => {
  const r = await oneRequest({});
  assert.equal(r.status, 200);
  assert.deepEqual(r.served, ['t-a']);
});

test('a dry pool asks the redeemer first, and the reserve serves when it brings nothing back', async () => {
  const r = await oneRequest({ spent: true, redeem: async () => ({ redeemed: false, reason: 'no reset held' }) });
  assert.deepEqual(r.asked, [['a', 'b']], 'the backend is never offered a reset');
  assert.equal(r.status, 200);
  assert.deepEqual(r.served, ['k-bk']);
});

test('a dry pool with no redeemer (autoRedeemResets off) is served by the reserve', async () => {
  const r = await oneRequest({ spent: true });
  assert.equal(r.status, 200);
  assert.deepEqual(r.served, ['k-bk']);
});

test('a redemption that lands but leaves nothing selectable falls to the reserve', async () => {
  const r = await oneRequest({ spent: true, redeem: async () => ({ redeemed: true }) });
  assert.equal(r.asked.length, 1);
  assert.equal(r.status, 200);
  assert.deepEqual(r.served, ['k-bk']);
});

test('a reset that lands serves the request from the redeemed account, and the reserve stays idle', async () => {
  const r = await oneRequest({ spent: true, redeem: async cands => {
    Object.assign(cands[0].quota, { unified7dFable: 0, unified7d: 0 });
    return { redeemed: true };
  } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.served, ['t-a']);
});

test('a pinned request reaches the reserve directly', async () => {
  const r = await oneRequest({ path: '/tc-acct/bk/v1/messages' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.served, ['k-bk']);
});

test('selection and a failover hop leave the reserve out unless the request opened it', () => {
  const am = new AccountManager([oauth('a'), { name: 'bk', type: 'apikey', apiKey: 'k', afterResets: true }], 0.98);
  am._nextProbeAt = Date.now() + H;
  assert.equal(am.getActiveAccount(new Set([0])), null);
  assert.equal(am.getActiveAccount(new Set([0]), null, null, null, undefined, null, { reserve: true })?.name, 'bk');
  assert.equal(am.pickAlternate(new Set([0])), null);
  assert.equal(am.pickAlternate(new Set([0]), null, null, undefined, { reserve: true })?.name, 'bk');
  assert.equal(am.getStatus().accounts[1].afterResets, true);
});

test('a reload marks and unmarks the reserve', async () => {
  const entry = (/** @type {Record<string, any>} */ extra) => ({ id: 'bk', name: 'bk', type: 'apikey', apiKey: 'k', ...extra });
  const memConfig = { accounts: [entry({})] };
  const am = new AccountManager(memConfig.accounts.map(a => ({ ...a })), 0.98);
  assert.equal(am.accounts[0].afterResets, false);
  await syncAccountsFromDisk({ accounts: [entry({ afterResets: true })] }, memConfig, am);
  assert.equal(am.accounts[0].afterResets, true);
  assert.equal(/** @type {Record<string, any>} */ (memConfig.accounts[0]).afterResets, true);
  await syncAccountsFromDisk({ accounts: [entry({})] }, memConfig, am);
  assert.equal(am.accounts[0].afterResets, false);
  assert.equal('afterResets' in memConfig.accounts[0], false);
});
