import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import tls from 'node:tls';
import { once } from 'node:events';
import { generateCertChain } from '../src/x509.js';
import { createConnectHandler } from '../src/mitm.js';
import { allowLoopbackForward } from '../src/forward-target.js';
import { AccountManager } from '../src/account-manager.js';
import { createDrainState, moveClientsOnDrain } from '../src/drain.js';

// Drain covers MITM too. Claude Code reaches the proxy through a CONNECT
// tunnel that the proxy terminates, and those requests run through the same
// forwarding listener as plain ones, so a draining proxy refuses them with the
// same 503. The tunnel setup mirrors mitm-integration.test.js.

function listen(server) { return new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port))); }

function connectThroughProxy(proxyPort, target, caCertPem, alpn = ['http/1.1']) {
  return new Promise((resolve, reject) => {
    const raw = net.connect(proxyPort, '127.0.0.1');
    raw.once('error', reject);
    raw.once('connect', () => raw.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let buf = Buffer.alloc(0);
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      if (buf.includes('\r\n\r\n')) {
        raw.removeListener('data', onData);
        const sock = tls.connect({ socket: raw, servername: 'localhost', ca: [caCertPem], ALPNProtocols: alpn }, () => resolve(sock));
        sock.once('error', reject);
      }
    };
    raw.on('data', onData);
  });
}

test('a draining proxy refuses an intercepted request with the 503, and never reaches the upstream', async () => {
  const { caCertPem, leafCertPem, leafKeyPem } = generateCertChain('localhost');
  let upstreamHits = 0;
  const upstream = http.createServer((req, res) => { upstreamHits++; req.resume(); res.end('{}'); });
  const upPort = await listen(upstream);
  const drain = createDrainState();
  const am = new AccountManager([{ name: 'acct', type: 'apikey', apiKey: 'sk-fake' }], 0.98);
  const proxy = http.createServer();
  allowLoopbackForward(proxy);
  proxy.on('connect', createConnectHandler({
    config: { upstream: `http://127.0.0.1:${upPort}` },
    accountManager: am,
    ensureLeaf: async () => ({ key: leafKeyPem, cert: leafCertPem }),
    logDir: null, hooks: {}, log: () => {}, sx: null, drain,
  }));
  const proxyPort = await listen(proxy);
  const tlsSock = await connectThroughProxy(proxyPort, `127.0.0.1:${upPort}`, caCertPem);
  try {
    drain.start();
    const res = await new Promise((resolve, reject) => {
      const req = http.request({
        createConnection: () => tlsSock, method: 'POST', path: '/v1/messages',
        headers: { 'content-type': 'application/json' },
      }, r => {
        let text = '';
        r.setEncoding('utf8');
        r.on('data', c => { text += c; });
        r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, text }));
      });
      req.on('error', reject);
      req.end('{"model":"x","messages":[]}');
    });
    assert.equal(res.status, 503);
    assert.match(res.headers['retry-after'] ?? '', /^\d+$/);
    assert.equal(res.headers.connection, 'close');
    const body = JSON.parse(res.text);
    assert.equal(body.error.type, 'overloaded_error');
    assert.equal(body.error.details.error_code, 'draining');
    assert.equal(upstreamHits, 0, 'the refused request never reached the upstream');
    assert.equal(drain.status().inFlight, 0, 'a refused request is not counted');
  } finally {
    tlsSock.destroy();
    proxy.closeAllConnections?.();
    proxy.close();
    upstream.closeAllConnections();
    upstream.close();
  }
});

// ---- moving the clients of a tunnel off a draining proxy ---------------
//
// A refusal alone does not do it. An h2 session (Codex's client negotiates h2
// here) survives the 503, because Connection: close means nothing in h2, so
// every later request on it is refused until the process exits. When the drain
// starts the proxy sends GOAWAY on each session and closes idle h1 connections
// inside the tunnels, so the next request opens a new tunnel: through the
// shared port, to the process that is replacing this one. What is in flight
// finishes, and the tunnel itself is never cut. See moveClientsOnDrain (drain.js).

const START = 'event: message_start\ndata: {"type":"message_start"}\n\n';
const STOP = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
const T = { timeout: 30_000 };

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

// A proxy with MITM wired the way server.js wires it, and an upstream that
// answers `x-test-hold` requests with a stream that stays open until released.
async function tunnelFixture(t, alpn) {
  const { caCertPem, leafCertPem, leafKeyPem } = generateCertChain('localhost');
  const held = [];
  const heldWaiters = [];
  const upstream = http.createServer((req, res) => {
    res.on('error', () => {});
    req.resume();
    if (req.headers['x-test-hold']) {
      const hold = { finish: deferred() };
      held.push(hold);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(START);
      hold.finish.promise.then(() => { if (!res.destroyed) res.end(STOP); });
      for (const w of heldWaiters.filter(w => held.length >= w.n)) w.resolve();
      return;
    }
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"type":"message"}'); });
  });
  const upPort = await listen(upstream);
  const drain = createDrainState();
  const am = new AccountManager([{ name: 'acct', type: 'apikey', apiKey: 'sk-fake' }], 0.98);
  const proxy = http.createServer();
  allowLoopbackForward(proxy);
  moveClientsOnDrain(proxy, drain, ['connect', 'upgrade']);
  proxy.on('connect', createConnectHandler({
    config: { upstream: `http://127.0.0.1:${upPort}` },
    accountManager: am,
    ensureLeaf: async () => ({ key: leafKeyPem, cert: leafCertPem }),
    logDir: null, hooks: {}, log: () => {}, sx: null, drain,
  }));
  const proxyPort = await listen(proxy);
  const sockets = [];
  t.after(() => {
    for (const h of held) h.finish.resolve();
    for (const s of sockets) s.destroy();
    proxy.closeAllConnections?.();
    proxy.close();
    upstream.closeAllConnections();
    upstream.close();
  });
  return {
    drain, held,
    waitForHeld: (n) => held.length >= n ? Promise.resolve() : new Promise(resolve => heldWaiters.push({ n, resolve })),
    async tunnel() {
      const sock = await connectThroughProxy(proxyPort, `127.0.0.1:${upPort}`, caCertPem, alpn);
      sockets.push(sock);
      return sock;
    },
  };
}

// A client http2 session over a tunnel, with the 'goaway' it receives recorded.
function h2Client(tlsSock) {
  const client = http2.connect('https://localhost', { createConnection: () => tlsSock });
  client.on('error', () => {});
  const goaway = new Promise(resolve => client.once('goaway', (code) => resolve(code)));
  return { client, goaway };
}

function h2Request(client, { hold = false } = {}) {
  const stream = client.request({ ':method': 'POST', ':path': '/v1/messages', 'content-type': 'application/json', ...(hold ? { 'x-test-hold': '1' } : {}) });
  const out = { stream, status: null, body: '' };
  out.headers = new Promise(resolve => stream.once('response', h => { out.status = h[':status']; resolve(h); }));
  out.firstData = new Promise(resolve => stream.once('data', () => resolve()));
  out.ended = new Promise((resolve, reject) => { stream.once('end', resolve); stream.once('error', reject); });
  stream.setEncoding('utf8');
  stream.on('data', d => { out.body += d; });
  stream.end(JSON.stringify({ model: 'claude-test', stream: hold, messages: [] }));
  return out;
}

test('an h2 session in a tunnel gets GOAWAY when the drain starts, and its stream in flight completes', T, async t => {
  const f = await tunnelFixture(t, ['h2', 'http/1.1']);
  const sock = await f.tunnel();
  assert.equal(sock.alpnProtocol, 'h2');
  const { client, goaway } = h2Client(sock);
  const open = h2Request(client, { hold: true });
  assert.equal((await open.headers)[':status'], 200);
  await open.firstData;
  const sessionClosed = once(client, 'close');

  f.drain.start();
  const code = await goaway;
  assert.equal(code, http2.constants.NGHTTP2_NO_ERROR, 'a graceful GOAWAY, not an error');
  assert.equal(client.destroyed, false, 'the session is not torn down under the stream that is still open');

  f.held[0].finish.resolve();
  await open.ended;
  assert.match(open.body, /message_stop/, 'the stream that was in flight ran to its end');
  await sessionClosed;
  assert.equal(client.closed, true, 'the session closes once its last stream is done');
});

test('a new request on an h2 session that has received GOAWAY cannot be made on it, so the client opens a new tunnel', T, async t => {
  const f = await tunnelFixture(t, ['h2', 'http/1.1']);
  const { client, goaway } = h2Client(await f.tunnel());
  const open = h2Request(client, { hold: true });
  await open.headers;
  await open.firstData;
  f.drain.start();
  await goaway;
  // Node 20 and 22 throw here. Node 24 emits the same refusal on the stream.
  await assert.rejects(async () => {
    const refused = client.request({ ':method': 'POST', ':path': '/v1/messages' });
    await once(refused, 'response');
  }, { code: 'ERR_HTTP2_GOAWAY_SESSION' });
  f.held[0].finish.resolve();
  await open.ended;
});

test('an h2 session that arrives after the drain began is closed at once', T, async t => {
  const f = await tunnelFixture(t, ['h2', 'http/1.1']);
  f.drain.start();
  const { client, goaway } = h2Client(await f.tunnel());
  assert.equal(await goaway, http2.constants.NGHTTP2_NO_ERROR);
  await once(client, 'close');
});

test('an idle h2 session is closed when the drain starts', T, async t => {
  const f = await tunnelFixture(t, ['h2', 'http/1.1']);
  const { client } = h2Client(await f.tunnel());
  const done = h2Request(client);
  await done.ended;
  assert.equal(done.status, 200);
  const closed = once(client, 'close');
  f.drain.start();
  await closed;
});

test('an h1 stream in a tunnel survives the start of a drain, and the connection closes after it', T, async t => {
  const f = await tunnelFixture(t, ['http/1.1']);
  const sock = await f.tunnel();
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  agent.createConnection = () => sock;
  const res = await new Promise((resolve, reject) => {
    const req = http.request({ agent, method: 'POST', path: '/v1/messages', headers: { 'content-type': 'application/json', 'x-test-hold': '1' } }, resolve);
    req.on('error', reject);
    req.end('{"model":"x","stream":true,"messages":[]}');
  });
  assert.equal(res.statusCode, 200);
  const first = await new Promise(resolve => res.once('data', resolve));
  assert.match(String(first), /message_start/);
  const tunnelClosed = once(sock, 'close');

  f.drain.start();
  f.held[0].finish.resolve();
  let rest = '';
  for await (const chunk of res) rest += chunk;
  assert.match(rest, /message_stop/, 'the tunnel was not cut under the stream in flight');
  assert.equal(res.complete, true);
  await tunnelClosed;
  agent.destroy();
});

test('an idle h1 connection in a tunnel is closed when the drain starts', T, async t => {
  const f = await tunnelFixture(t, ['http/1.1']);
  const sock = await f.tunnel();
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  agent.createConnection = () => sock;
  const res = await new Promise((resolve, reject) => {
    const req = http.request({ agent, method: 'POST', path: '/v1/messages', headers: { 'content-type': 'application/json' } }, resolve);
    req.on('error', reject);
    req.end('{"model":"x","messages":[]}');
  });
  for await (const chunk of res) void chunk;
  assert.equal(res.statusCode, 200);
  const closed = once(sock, 'close');
  f.drain.start();
  await closed;
  agent.destroy();
});

test('a tunnel that has carried no request yet is left alone by the drain', T, async t => {
  // Nothing has been asked over it, so there is nothing to move and no way to
  // tell it from a connection whose first request is on its way.
  const f = await tunnelFixture(t, ['http/1.1']);
  const sock = await f.tunnel();
  let ended = false;
  sock.on('close', () => { ended = true; });
  f.drain.start();
  // The proxy still answers a request on it, with the refusal that backs the drain up.
  const res = await new Promise((resolve, reject) => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    agent.createConnection = () => sock;
    const req = http.request({ agent, method: 'POST', path: '/v1/messages', headers: { 'content-type': 'application/json' } }, resolve);
    req.on('error', reject);
    req.end('{"model":"x","messages":[]}');
  });
  for await (const chunk of res) void chunk;
  assert.equal(res.statusCode, 503);
  assert.equal(ended, false);
});
