import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer, isOAuthScope401 } from '../src/server.js';

// A 401 "OAuth token lacks a scope this endpoint accepts" is about the
// endpoint, not the credential. Upstream answers it to an inference-only
// long-lived token on a client call such as /v1/privacy-consents/checkup. It
// used to take each such account out of rotation in turn, emptying the pool on
// one background request (#795). Now the account stays in rotation and the
// request does not walk the fleet. Any other 401 is handled as before.

const listen = (s) => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));

const SCOPE_401 = {
  type: 'error',
  error: {
    type: 'authentication_error',
    message: 'OAuth token lacks a scope this endpoint accepts',
    reason: 'oauth_scope_insufficient',
  },
};

// Long-lived logins: no refresh token, so nothing here can repair a real 401.
const LONG_LIVED = () => [
  { name: 'a', type: 'oauth', accessToken: 'a-token' },
  { name: 'b', type: 'oauth', accessToken: 'b-token' },
];

// Pooled tokens draw the scope 401, or a plain 401 for `dead-token`; the
// client's own login is served. Records which credential each attempt used.
// The default path is not one of the client-credential paths that bypass
// rotation from the start, so the request reaches the pool.
async function withFleet(accounts, run) {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const token = (req.headers.authorization || '').replace(/^Bearer /, '');
      seen.push(token);
      if (token === 'client-token') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify(token === 'dead-token'
        ? { type: 'error', error: { type: 'authentication_error', message: 'Invalid bearer token' } }
        : SCOPE_401));
    });
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(
    accounts,
    0.98,
    { refreshFn: async () => { throw new Error('must not refresh: no refresh token'); } },
  );
  const proxy = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: `http://127.0.0.1:${upstreamPort}` });
  const port = await listen(proxy);
  const errors = [];
  const origError = console.error;
  console.error = (...a) => errors.push(a.join(' '));
  try {
    /** @param {{ method?: string, path?: string, bearer?: string|null }} [opts] */
    const send = async ({ method = 'GET', path = '/api/scope-limited', bearer = 'client-token' } = {}) => {
      /** @type {Record<string, string>} */
      const headers = { 'x-api-key': 'k' };
      if (bearer) headers.authorization = `Bearer ${bearer}`;
      if (method === 'POST') headers['content-type'] = 'application/json';
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers,
        body: method === 'POST' ? JSON.stringify({ model: 'x', messages: [] }) : undefined,
      });
      return { status: res.status, body: await res.text() };
    };
    await run({ am, seen, send, errors });
  } finally {
    console.error = origError;
    proxy.closeAllConnections?.(); proxy.close();
    upstream.closeAllConnections?.(); upstream.close();
  }
}

test('isOAuthScope401 reads error.reason and error.details.error_code', () => {
  const enc = (/** @type {any} */ v) => Buffer.from(JSON.stringify(v));
  assert.equal(isOAuthScope401(enc(SCOPE_401)), true);
  assert.equal(isOAuthScope401(enc({ error: { details: { error_code: 'oauth_scope_insufficient' } } })), true);
  assert.equal(isOAuthScope401(enc({ error: { type: 'authentication_error', message: 'Invalid bearer token' } })), false);
  assert.equal(isOAuthScope401(Buffer.from('not json')), false);
});

test('a scope 401 on a GET goes out on the client credential, and no account leaves rotation', async () => {
  await withFleet(LONG_LIVED(), async ({ am, seen, send, errors }) => {
    const { status, body } = await send();
    assert.equal(status, 200);
    assert.deepEqual(JSON.parse(body), { ok: true });
    // One attempt on the pool, then the client's own login. b is never tried.
    assert.deepEqual(seen, ['a-token', 'client-token']);
    assert.equal(am.accounts[0].status, 'active');
    assert.equal(am.accounts[1].status, 'active');
    assert.equal(am.accounts[am.currentIndex].name, 'a');

    // The next request is offered to the same account again.
    await send();
    assert.deepEqual(seen, ['a-token', 'client-token', 'a-token', 'client-token']);
    assert.ok(errors.some(e => /lacks a scope/.test(e) && /stays in rotation/.test(e)), errors.join('\n'));
  });
});

test('a scope 401 on any other request is relayed as upstream sent it, on that request only', async () => {
  await withFleet(LONG_LIVED(), async ({ am, seen, send }) => {
    const { status, body } = await send({ method: 'POST', path: '/v1/messages?beta=true' });
    assert.equal(status, 401);
    assert.deepEqual(JSON.parse(body), SCOPE_401);
    // Not failed over: every other account would say the same.
    assert.deepEqual(seen, ['a-token']);
    assert.equal(am.accounts[0].status, 'active');
    assert.equal(am.accounts[1].status, 'active');

    // The account still serves the next request.
    const again = await send({ method: 'POST', path: '/v1/messages?beta=true' });
    assert.equal(again.status, 401);
    assert.deepEqual(seen, ['a-token', 'a-token']);
  });
});

test('a scope 401 with no client bearer is relayed too', async () => {
  await withFleet(LONG_LIVED(), async ({ am, seen, send }) => {
    const { status } = await send({ bearer: null });
    assert.equal(status, 401);
    assert.deepEqual(seen, ['a-token']);
    assert.equal(am.accounts[0].status, 'active');
  });
});

test('any other 401 still takes the account out of rotation, and the log quotes upstream', async () => {
  await withFleet([
    { name: 'dead', type: 'oauth', accessToken: 'dead-token' },
  ], async ({ am, seen, send, errors }) => {
    const { status } = await send({ method: 'POST', path: '/v1/messages?beta=true' });
    assert.notEqual(status, 401, 'Claude Code reads a 401 as its own login having died');
    assert.deepEqual(seen, ['dead-token']);
    assert.equal(am.accounts[0].status, 'error');
    assert.ok(errors.some(e => /401 on "dead"/.test(e) && /upstream: Invalid bearer token/.test(e)), errors.join('\n'));
  });
});
