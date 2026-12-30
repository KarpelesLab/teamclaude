import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { AccountManager } from '../src/account-manager.js';
import { createProxyRequestListener } from '../src/server.js';

// Claude Code asks on its own, in the background, whether a privacy checkup is
// due (GET /v1/privacy-consents/checkup), and the 2.1.332 bundle also builds
// POST /v1/privacy-consents/check and PUT /v1/privacy-consents. All of it is
// about the person signed in to that client. Under a rotated token the checkup
// reached the upstream with a pooled credential. A long-lived one is
// inference-only and, asked directly, draws 401 `oauth_scope_insufficient`
// there; through the proxy that 401 took the account out of rotation as
// rejected, and the failover did the same to the next one (#795).

async function listen(handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, port: server.address().port };
}

// Records what reached upstream, the body included, and answers through
// `answer` when one is given: the consent calls are a POST and a PUT, and
// relayStream pipes their body rather than buffering it.
function recordingUpstream(answer) {
  const seen = [];
  return listen(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const entry = {
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization || null,
      body: Buffer.concat(chunks).toString('utf8'),
    };
    seen.push(entry);
    const { status, json } = answer ? answer(entry) : { status: 200, json: { show: false } };
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(json));
  }).then(r => ({ ...r, seen }));
}

async function through(t, accountManager, method, path, body, options = {}) {
  const { answer, ...listenerOptions } = options;
  const { server: upstream, port, seen } = await recordingUpstream(answer);
  const listener = createProxyRequestListener({ ...listenerOptions, accountManager, upstream: `http://127.0.0.1:${port}` });
  const { server: proxy, port: proxyPort } = await listen(listener);
  try {
    // A body that never reaches upstream leaves this fetch unanswered. The
    // test's signal ends it, so the finally below still closes both servers
    // (test/README.md, "Clean up in `finally`").
    const res = await fetch(`http://127.0.0.1:${proxyPort}${path}`, {
      method,
      headers: { authorization: 'Bearer client-own-token', ...(body && { 'content-type': 'application/json' }) },
      body,
      signal: t.signal,
    });
    return { status: res.status, text: await res.text(), seen };
  } finally {
    proxy.closeAllConnections?.(); proxy.close();
    upstream.close();
  }
}

// Holds no fleet. A request that reaches account selection makes the listener
// call beginSession on it first, which it lacks, and the client gets a 502;
// getActiveAccount throws as well, should it come first. A test that gets its
// 200 through it proves the relay never consulted the fleet for that path.
const refusingManager = {
  accounts: [],
  getActiveAccount() { throw new Error('must not rotate a privacy-consents request'); },
};

function fleetManager() {
  return new AccountManager([
    { name: 'a', type: 'oauth', accessToken: 'fleet-token', refreshToken: 'r', expiresAt: Date.now() + 3600_000 },
  ], 0.98);
}

// The three calls the 2.1.332 bundle builds, and the bare collection with a
// query string: the query goes out on the wire but is not part of the
// classified path, so the collection still matches when it carries one.
for (const [method, path] of [
  ['GET', '/v1/privacy-consents/checkup'],
  ['POST', '/v1/privacy-consents/check'],
  ['PUT', '/v1/privacy-consents'],
  ['PUT', '/v1/privacy-consents?beta=true'],
]) {
  test(`${method} ${path} keeps the client's own credential`, async (t) => {
    const body = method === 'GET' ? undefined : JSON.stringify({ consent_type: 'placeholder' });
    const { status, seen } = await through(t, refusingManager, method, path, body);
    assert.equal(status, 200, 'the request reached account selection');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].authorization, 'Bearer client-own-token',
      'the client credential must reach upstream unchanged');
    assert.equal(seen[0].method, method);
    assert.equal(seen[0].url, path, 'the path must be forwarded exactly as sent');
    if (body) assert.equal(seen[0].body, body, 'the body must reach upstream unchanged');
  });
}

// Pool mode sends the optional control plane through account selection. These
// calls are not part of it: an entry moved to CONTROL_PLANE_PATHS would pass
// every test above and reach account selection here.
test('the checkup keeps the client login with proxy.controlPlane "pool"', async (t) => {
  const { status, seen } = await through(t, refusingManager, 'GET', '/v1/privacy-consents/checkup', undefined, {
    config: { proxy: { controlPlane: 'pool' } },
  });
  assert.equal(status, 200, 'the request reached account selection');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].authorization, 'Bearer client-own-token');
});

// A pin says which account serves inference. The pinned account exists here, so
// a path that reached the pin would go out on its token.
test('the checkup keeps the client login on a connection pinned to an account', async (t) => {
  const { status, seen } = await through(t, fleetManager(), 'GET', '/v1/privacy-consents/checkup', undefined, {
    forcedPin: 'a',
  });
  assert.equal(status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].authorization, 'Bearer client-own-token',
    'the pinned account\'s token was attached to a privacy-consents request');
});

// The pool of #795: three long-lived logins. The upstream here answers 401
// `oauth_scope_insufficient` to an inference-only token, as the real one does
// when asked directly, and 200 to any other. Before the path was relayed, the
// checkup went out under each account in turn and each was taken out of
// rotation. The rotation assertion comes first, so that a regression fails on
// what the name says.
test('the background checkup leaves a pool of long-lived logins in rotation', async (t) => {
  const yearMs = 365 * 24 * 3600 * 1000;
  const longLived = (id) => ({
    id, name: id, type: 'oauth', accountUuid: `u-${id}`,
    accessToken: `long-lived-${id}`, expiresAt: Date.now() + yearMs, longLived: true,
  });
  const am = new AccountManager([longLived('a'), longLived('b'), longLived('c')], 0.98);
  const answer = ({ authorization }) => (/^Bearer long-lived-/.test(authorization || '')
    ? { status: 401, json: { type: 'error', error: { type: 'authentication_error', reason: 'oauth_scope_insufficient', message: 'OAuth token lacks a scope this endpoint accepts' } } }
    : { status: 200, json: { show: false } });

  const { status, seen } = await through(t, am, 'GET', '/v1/privacy-consents/checkup', undefined, { answer });

  assert.deepEqual(am.accounts.map(a => [a.name, a.status === 'error']), [['a', false], ['b', false], ['c', false]],
    'a privacy checkup took a long-lived account out of rotation');
  assert.deepEqual(seen.map(r => r.authorization), ['Bearer client-own-token'],
    'the checkup must reach upstream once, on the client login, and never on a pooled token');
  assert.equal(status, 200);
});

// The other side of the segment boundary: a path that merely shares the letters
// is not the consent namespace and is served by the rotated fleet account like
// any other.
test('/v1/privacy-consentsX is not the consent namespace and still rotates', async (t) => {
  const { status, seen } = await through(t, fleetManager(), 'GET', '/v1/privacy-consentsX');
  assert.equal(status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].authorization, 'Bearer fleet-token',
    'a path outside the consent namespace must be served by the rotated fleet account');
});
