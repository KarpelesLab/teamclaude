// A dry pool re-reads the accounts parked on their quota before it refuses a
// request, so a reset spent outside the proxy is seen by the next request and
// not only at the next probe cycle (#890).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { Prober, POOL_DRY_REREAD_MS } from '../src/prober.js';

const H = 3600_000, DAY = 24 * H;
const oauth = (/** @type {string} */ name, extra = {}) => ({ name, type: 'oauth', accessToken: 't-' + name, refreshToken: 'r', expiresAt: Date.now() + H, ...extra });

/** @param {Record<string, any>} account */
function weekSpent(account) {
  Object.assign(account.quota, { unified5h: 0.1, unified7d: 1, unified7dReset: Date.now() + 3 * DAY });
}

// ── Prober.rereadForPool ─────────────────────────────────────

/** A prober whose usage read counts its calls; `gate`, when set, holds each read until it settles. */
function counting(/** @type {AccountManager} */ am, intervalMs = 300_000) {
  /** @type {string[]} */
  const read = [];
  /** @type {{ gate: Promise<unknown>|null }} */
  const opts = { gate: null };
  const probeFn = async (/** @type {string} */ token) => {
    read.push(token);
    if (opts.gate) await opts.gate;
    return { fiveHour: { utilization: 0, resetAt: Date.now() + H }, sevenDay: { utilization: 0, resetAt: Date.now() + 3 * DAY } };
  };
  const prober = new Prober(am, { intervalMs, probeFn, log: () => {} });
  return { prober, read, opts };
}

test('a parked account is read, and read again only once the next round is due', async () => {
  const am = new AccountManager([oauth('a')], 0.98);
  weekSpent(am.accounts[0]);
  const { prober, read } = counting(am);
  assert.equal(await prober.rereadForPool(am.accounts), 1);
  assert.deepEqual(read, ['t-a']);
  assert.equal(am.accounts[0].quota.unified7d, 0, 'the fresh reading is applied');

  assert.equal(await prober.rereadForPool(am.accounts), 0, 'just read: not read again');
  assert.deepEqual(read, ['t-a']);

  assert.equal(await prober.rereadForPool(am.accounts, { now: Date.now() + POOL_DRY_REREAD_MS }), 1);
  assert.deepEqual(read, ['t-a', 't-a']);
});

test('concurrent refusals share one read', async () => {
  const am = new AccountManager([oauth('a')], 0.98);
  const { prober, read, opts } = counting(am);
  /** @type {(v?: unknown) => void} */
  let release = () => {};
  opts.gate = new Promise(resolve => { release = resolve; });
  const first = prober.rereadForPool(am.accounts);
  const second = prober.rereadForPool(am.accounts);
  release();
  assert.deepEqual(await Promise.all([first, second]), [1, 1]);
  assert.deepEqual(read, ['t-a']);
});

test('one round for the whole pool, not one per request', async () => {
  const am = new AccountManager([oauth('a'), oauth('b')], 0.98);
  const { prober, read } = counting(am);
  assert.equal(await prober.rereadForPool([am.accounts[0]]), 1);
  // Another refusal right after, about the other account: no round is due.
  assert.equal(await prober.rereadForPool([am.accounts[1]]), 0);
  assert.equal(await prober.rereadForPool(am.accounts), 0);
  assert.deepEqual(read, ['t-a']);
  // The next round reads both, each now older than the floor.
  assert.equal(await prober.rereadForPool(am.accounts, { now: Date.now() + POOL_DRY_REREAD_MS }), 2);
  assert.deepEqual(read.sort(), ['t-a', 't-a', 't-b']);
});

test('nothing is read with the probe off', async () => {
  const am = new AccountManager([oauth('a')], 0.98);
  const { prober, read } = counting(am, 0);
  assert.equal(await prober.rereadForPool(am.accounts), 0);
  assert.deepEqual(read, []);
});

test('only the accounts the probe itself reads are re-read', async () => {
  const am = new AccountManager([
    oauth('off', { disabled: true }),
    { name: 'key', type: 'apikey', apiKey: 'sk-key' },
    oauth('on'),
  ], 0.98);
  const { prober, read } = counting(am);
  assert.equal(await prober.rereadForPool(am.accounts), 1);
  assert.deepEqual(read, ['t-on']);
});

// ── the pool-dry path ────────────────────────────────────────

/**
 * Two Claude subscriptions with their week spent, one request, and a re-read
 * hook standing in for the prober.
 * @param {null | ((am: AccountManager, parked: Record<string, any>[]) => Promise<number>)} reread
 */
async function oneRequest(reread) {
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
  const am = new AccountManager([oauth('a', { priority: 1 }), oauth('b', { priority: 0 })], 0.98);
  for (const a of am.accounts) weekSpent(a);
  // No exhausted-fleet revalidation request: only the re-read can lift a hold.
  am._nextProbeAt = Date.now() + H;
  /** @type {string[][]} */
  const asked = [];
  const hooks = reread ? { rereadParkedForPool: async (/** @type {Record<string, any>[]} */ parked) => {
    asked.push(parked.map(a => a.name));
    return reread(am, parked);
  } } : {};
  const proxy = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: url }, hooks);
  const pport = await new Promise(r => proxy.listen(0, '127.0.0.1', () => r(/** @type {any} */ (proxy.address()).port)));
  try {
    const res = await fetch(`http://127.0.0.1:${pport}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 1, messages: [] }) });
    await res.text();
    return { status: res.status, served, asked };
  } finally { proxy.close(); upstream.close(); }
}

test('a reset spent elsewhere is seen by the next request, which it serves', async () => {
  const r = await oneRequest(async (am, parked) => {
    // What the usage endpoint says of `a` once its reset was spent on claude.ai.
    am.applyUsageData(am.accounts[0].index, { fiveHour: { utilization: 0, resetAt: Date.now() + H }, sevenDay: { utilization: 0, resetAt: Date.now() + 3 * DAY } });
    return parked.length;
  });
  assert.deepEqual(r.asked, [['a', 'b']]);
  assert.equal(r.status, 200);
  assert.deepEqual(r.served, ['t-a']);
});

test('a re-read that finds every account still spent leaves the refusal as it was, asked once', async () => {
  const r = await oneRequest(async (_am, parked) => parked.length);
  assert.deepEqual(r.asked, [['a', 'b']]);
  assert.equal(r.status, 429);
  assert.deepEqual(r.served, []);
});

test('without the hook the pool refuses on its held readings', async () => {
  const r = await oneRequest(null);
  assert.equal(r.status, 429);
  assert.deepEqual(r.served, []);
});
