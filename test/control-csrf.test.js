import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer, isSameOriginControlRequest } from '../src/server.js';

// The control plane exempts loopback from the proxy API key, which is what makes
// it usable from the CLI with no configuration. The cost is that a web page the
// operator happens to visit is also "loopback": a cross-origin
// fetch(..., {mode:'no-cors'}) with a text/plain body is a CORS simple request,
// so it is sent with no preflight and lands on the endpoint. The page cannot
// read the reply, but for a mutation that does not matter — forcing the fleet
// onto one named account is a targeted quota drain.
//
// Origin and Sec-Fetch-Site are set by the browser and cannot be forged from
// page JavaScript, so they are what separates a page from curl.

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

const CONFIG = { proxy: { apiKey: 'tc-test' }, upstream: 'https://api.anthropic.com' };
const ACCTS = [
  { name: 'alice@example.com', type: 'apikey', apiKey: 'k1' },
  { name: 'bob@example.com', type: 'apikey', apiKey: 'k2' },
];

async function withServer(fn, hooks = {}, config = CONFIG) {
  const am = new AccountManager(ACCTS, 0.98);
  const proxy = createProxyServer(am, config, hooks);
  const port = await listen(proxy);
  try {
    await fn(am, port);
  } finally {
    proxy.close();
  }
}

const switchTo = (port, account, headers = {}) =>
  fetch(`http://127.0.0.1:${port}/teamclaude/switch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ account }),
  });

test('a page cannot switch the account cross-origin', async () => {
  await withServer(async (am, port) => {
    assert.equal(am.currentIndex, 0);

    const res = await switchTo(port, 'bob@example.com', { Origin: 'https://evil.example' });

    assert.equal(res.status, 403);
    assert.match((await res.json()).error, /cross-origin/);
    // The point of the test: refused means nothing moved, not merely that the
    // caller was told off after the fact.
    assert.equal(am.currentIndex, 0, 'a refused request must not have switched the account');
  });
});

test('Sec-Fetch-Site is honoured when the browser sends it', async () => {
  await withServer(async (am, port) => {
    const res = await switchTo(port, 'bob@example.com', { 'Sec-Fetch-Site': 'cross-site' });
    assert.equal(res.status, 403);
    assert.equal(am.currentIndex, 0);
  });
});

// reload is reachable by the identical route and predates the switch endpoint,
// so the guard has to cover it too or the hole is merely moved.
test('reload is refused cross-origin as well', async () => {
  let reloads = 0;
  await withServer(async (_am, port) => {
    const res = await fetch(`http://127.0.0.1:${port}/teamclaude/reload`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(res.status, 403);
    assert.equal(reloads, 0, 'a refused reload must not have run');
  }, { reload: async () => { reloads++; return 0; } });
});

// The account controls are config writes reachable by the identical route, so
// the guard has to cover them too — and a refusal must land before any hook,
// not after a write that then gets reported as refused.
test('priority and disable are refused cross-origin, before any hook runs', async () => {
  const ran = [];
  const hooks = {
    setAccountPriority: async () => { ran.push('priority'); return { name: 'bob@example.com', priority: -1 }; },
    setAccountDisabled: async () => { ran.push('disabled'); return { name: 'bob@example.com', disabled: true }; },
    reload: async () => { ran.push('reload'); return 0; },
  };
  await withServer(async (_am, port) => {
    for (const [path, body] of [
      ['/teamclaude/priority', { account: 'bob@example.com', place: 'first' }],
      ['/teamclaude/disable', { account: 'bob@example.com', disabled: true }],
      ['/teamclaude/account-cordon', { account: 'bob@example.com', cordoned: true }],
      ['/teamclaude/account-remove', { account: 'bob@example.com' }],
      ['/teamclaude/account-release', { account: 'bob@example.com' }],
    ]) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 403, path);
      assert.match((await res.json()).error, /cross-origin/);
    }
    assert.deepEqual(ran, [], 'a refused request must not have reached a hook');
  }, hooks);
});

// The threshold endpoint is the one control-plane mutation that writes to the
// config FILE, so a page reaching it would change a setting that outlives the
// process — and a low enough number takes the whole fleet out of rotation. The
// guard has to run before any of that: the reload hook standing in for "nothing
// happened" is what says the request was stopped at the gate, not merely
// answered with a 403 afterwards. (The same-origin path, which the dashboard's
// own button uses, is covered in server-threshold.test.js against a throwaway
// config.)
test('the threshold cannot be set cross-origin', async () => {
  let reloads = 0;
  await withServer(async (_am, port) => {
    const res = await fetch(`http://127.0.0.1:${port}/teamclaude/threshold`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ percent: 1 }),
    });
    assert.equal(res.status, 403);
    assert.match((await res.json()).error, /cross-origin/);
    assert.equal(reloads, 0, 'a refused threshold change must not have been applied');
  }, { reload: async () => { reloads++; return 0; } });
});

// The guard is worthless if it also blocks the CLI. curl and teamclaude attach
// send neither header.
test('a request with no browser headers still works', async () => {
  await withServer(async (am, port) => {
    const res = await switchTo(port, 'bob@example.com');
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);
    assert.equal(am.currentIndex, 1);
  });
});

test('a same-origin browser request is allowed through', async () => {
  await withServer(async (am, port) => {
    const res = await switchTo(port, 'bob@example.com', {
      'Sec-Fetch-Site': 'same-origin',
      Origin: `http://127.0.0.1:${port}`,
    });
    assert.equal(res.status, 200);
    assert.equal(am.currentIndex, 1);
  });
});

test('an exact Origin is allowed without configured keys when fetch metadata is absent', async () => {
  await withServer(async (am, port) => {
    const res = await switchTo(port, 'bob@example.com', { Origin: `http://127.0.0.1:${port}` });
    assert.equal(res.status, 200);
    assert.equal(am.currentIndex, 1);
  }, {}, { ...CONFIG, proxy: {} });
});

// Origin matching Host is not sufficient by itself: a DNS-rebound page owns
// both names. Exercise a listener with no keys, where there is no later
// key-less loopback Host gate to catch what the Origin fallback missed.
test('a rebound Origin/Host pair cannot write to a no-key control plane', async () => {
  const am = new AccountManager(ACCTS, 0.98);
  const proxy = createProxyServer(am, { proxy: {}, upstream: CONFIG.upstream });
  const port = await listen(proxy);
  const body = JSON.stringify({ account: 'bob@example.com' });
  try {
    const result = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port, path: '/teamclaude/switch', method: 'POST',
        headers: {
          host: `attacker.example:${port}`,
          origin: `http://attacker.example:${port}`,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      }, (res) => {
        let text = '';
        res.on('data', chunk => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, text }));
      });
      req.on('error', reject);
      req.end(body);
    });
    assert.equal(result.status, 403, result.text);
    assert.equal(am.currentIndex, 0, 'the refused request must not switch accounts');
  } finally {
    proxy.close();
  }
});

// The control plane is not the only thing the loopback exemption exposes to a
// page. The same no-cors POST reaches /v1/messages, where the proxy injects a
// fleet credential — a quota drain, with the page's prompt content booked to
// the operator — so a key-less loopback request is refused cross-origin on
// EVERY path, not only under /teamclaude/.
test('a page cannot spend fleet quota through /v1/messages cross-origin', async () => {
  let reached = 0;
  const upstream = http.createServer((_req, res) => {
    reached++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(ACCTS, 0.98);
  const proxy = createProxyServer(am, { ...CONFIG, upstream: `http://127.0.0.1:${upstreamPort}` });
  const port = await listen(proxy);
  try {
    for (const headers of [{ Origin: 'https://evil.example' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
      const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain', ...headers },
        body: JSON.stringify({ model: 'claude-sonnet-4-6', messages: [] }),
      });
      assert.equal(res.status, 403);
      assert.match((await res.json()).error.message, /cross-origin/);
    }
    assert.equal(reached, 0, 'a refused request must not have been forwarded');
    // The same request from a non-browser client is forwarded as before.
    const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', messages: [] }),
    });
    assert.equal(res.status, 200);
    assert.equal(reached, 1);
  } finally {
    proxy.close();
    upstream.close();
  }
});

// Reads too: the same-origin policy keeps the answer from the page only for as
// long as no CORS header ever leaks, so a key-less cross-origin GET is refused
// rather than relied upon to be unreadable.
test('a key-less cross-origin read of status is refused; a keyed one is served', async () => {
  await withServer(async (_am, port) => {
    const refused = await fetch(`http://127.0.0.1:${port}/teamclaude/status`, {
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(refused.status, 403);
    // A caller that presented a valid key has proven itself; the browser
    // headers no longer matter. (The dashboard polls status this way.)
    const keyed = await fetch(`http://127.0.0.1:${port}/teamclaude/status`, {
      headers: { Origin: 'https://evil.example', 'x-api-key': 'tc-test' },
    });
    assert.equal(keyed.status, 200);
  });
});

// The control-plane gate still applies to mutations even WITH a key: the
// browser would preflight a request carrying x-api-key and never send it
// cross-origin, so nothing legitimate is lost by keeping the stricter rule.
test('a keyed cross-origin control-plane POST is still refused', async () => {
  await withServer(async (am, port) => {
    const res = await switchTo(port, 'bob@example.com', { Origin: 'https://evil.example', 'x-api-key': 'tc-test' });
    assert.equal(res.status, 403);
    assert.equal(am.currentIndex, 0);
  });
});

// The dashboard opened at http://<tailscale-ip>:port: browsers send no fetch
// metadata to a plain-http address that is not localhost, only Origin.
test('the dashboard over plain http on another address may write with the proxy key', async () => {
  await withServer(async (am, port) => {
    const host = `127.0.0.1:${port}`;
    const ok = await switchTo(port, 'bob@example.com', { Origin: `http://${host}`, 'x-api-key': 'tc-test' });
    assert.equal(ok.status, 200, await ok.text());
    assert.equal(am.currentIndex, 1);
    // Without the key the same request is the page-from-anywhere case: refused.
    const keyless = await switchTo(port, 'alice@example.com', { Origin: `http://${host}` });
    assert.notEqual(keyless.status, 200);
    // And a key on a request from another origin is still refused.
    const elsewhere = await switchTo(port, 'alice@example.com', { Origin: 'http://100.64.0.9:3466', 'x-api-key': 'tc-test' });
    assert.equal(elsewhere.status, 403);
    assert.equal(am.currentIndex, 1);
  });
});

test('isSameOriginControlRequest: Sec-Fetch-Site wins, Origin is the fallback', () => {
  const req = (headers) => ({ headers });
  // Explicit browser signal.
  assert.equal(isSameOriginControlRequest(req({ 'sec-fetch-site': 'same-origin' })), true);
  assert.equal(isSameOriginControlRequest(req({ 'sec-fetch-site': 'none' })), true);       // typed in the URL bar
  assert.equal(isSameOriginControlRequest(req({ 'sec-fetch-site': 'cross-site' })), false);
  assert.equal(isSameOriginControlRequest(req({ 'sec-fetch-site': 'same-site' })), false);
  // A browser that sends Sec-Fetch-Site is trusted over a stale Origin.
  assert.equal(isSameOriginControlRequest(req({ 'sec-fetch-site': 'same-origin', origin: 'https://evil.example' })), true);
  // Fallback: any Origin on a control POST means a page issued it, unless the
  // request presented the proxy key and its Origin is the Host it was sent to.
  assert.equal(isSameOriginControlRequest(req({ origin: 'https://evil.example' })), false);
  assert.equal(isSameOriginControlRequest(req({ origin: 'http://100.64.0.1:3466', host: '100.64.0.1:3466' })), false, 'no key');
  assert.equal(isSameOriginControlRequest(req({ origin: 'http://100.64.0.1:3466', host: '100.64.0.1:3466' }), { keyed: true }), true);
  assert.equal(isSameOriginControlRequest(req({ origin: 'http://evil.example', host: '100.64.0.1:3466' }), { keyed: true }), false);
  assert.equal(isSameOriginControlRequest(req({ origin: 'null', host: '100.64.0.1:3466' }), { keyed: true }), false);
  assert.equal(isSameOriginControlRequest(req({ origin: 'http://100.64.0.1:3466' }), { keyed: true }), false, 'no Host');
  // curl and the CLI.
  assert.equal(isSameOriginControlRequest(req({})), true);
});
