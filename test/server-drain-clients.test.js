import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { createDrainState, moveClientsOnDrain } from '../src/drain.js';

// A draining proxy moves its clients off the connections they hold, so that the
// next request opens a NEW connection. Where another process listens on the same
// port (handoff mode, handoff.test.js) that connection reaches the process that is
// replacing this one; left alone, a keep-alive client would reuse its connection
// and be refused here, and wait out the Retry-After for an answer that was
// available next door. These are the HTTP/1 halves of that, in process: what the
// client's own socket does. The HTTP/2 and tunnel halves are in mitm-drain.test.js.
// Nothing here waits on a clock: each step waits for the event it is about.

const KEY = 'tc-operator';
const T = { timeout: 30_000 };
const START = 'event: message_start\ndata: {"type":"message_start"}\n\n';
const STOP = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

/** A raw connection that records whether the server ended it, and can wait for what it sends. */
function rawClient(port) {
  const socket = net.connect(port, '127.0.0.1');
  let buffered = '';
  const state = { ended: false, socket, waiters: [] };
  socket.setEncoding('utf8');
  socket.on('data', chunk => { buffered += chunk; state.waiters = state.waiters.filter(w => !w()); });
  socket.on('end', () => { state.ended = true; });
  socket.on('close', () => { state.ended = true; });
  socket.on('error', () => {});
  state.until = (text) => new Promise(resolve => {
    const check = () => {
      const at = buffered.indexOf(text);
      if (at < 0) return false;
      buffered = buffered.slice(at + text.length);
      resolve();
      return true;
    };
    if (!check()) state.waiters.push(check);
  });
  return state;
}

async function fixture(t) {
  const held = [];
  // Resolves once the upstream has been asked to hold `n` requests open.
  const heldWaiters = [];
  const waitForHeld = (n) => held.length >= n ? Promise.resolve() : new Promise(resolve => heldWaiters.push({ n, resolve }));
  const upstream = http.createServer((req, res) => {
    res.on('error', () => {});
    req.resume();
    if (req.headers['x-test-delay-head']) {
      // Answers only when released: the client has no headers until then.
      const hold = { finish: deferred() };
      held.push(hold);
      hold.finish.promise.then(() => {
        if (res.destroyed) return;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"type":"message"}');
      });
      for (const w of heldWaiters.filter(w => held.length >= w.n)) w.resolve();
      return;
    }
    if (req.headers['x-test-hold']) {
      const hold = { finish: deferred() };
      held.push(hold);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(START);
      hold.finish.promise.then(() => { if (!res.destroyed) res.end(STOP); });
      for (const w of heldWaiters.filter(w => held.length >= w.n)) w.resolve();
      return;
    }
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"type":"message"}');
    });
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const am = new AccountManager([{ name: 'acct', type: 'apikey', apiKey: 'sk-fake' }], 0.98);
  const config = { proxy: { apiKey: KEY }, upstream: `http://127.0.0.1:${upstream.address().port}` };
  const drain = createDrainState();
  const proxy = createProxyServer(am, config, {}, null, null, null, { drain });
  await new Promise(r => proxy.listen(0, '127.0.0.1', r));
  const port = proxy.address().port;
  // One keep-alive connection at a time, like the client of an agent session.
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => {
    for (const h of held) h.finish.resolve();
    agent.destroy();
    proxy.closeAllConnections();
    proxy.close();
    upstream.closeAllConnections();
    upstream.close();
  });

  /** A request on the keep-alive agent. Resolves once the response headers are in. */
  function open(path, { method = 'POST', hold = false, delayHead = false } = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port, path, method, agent,
        headers: { 'content-type': 'application/json', 'x-api-key': KEY, ...(hold ? { 'x-test-hold': '1' } : {}), ...(delayHead ? { 'x-test-delay-head': '1' } : {}) },
      }, res => {
        resolve({ res, socket: req.socket, status: res.statusCode, headers: res.headers });
      });
      req.on('error', reject);
      req.end(method === 'POST' ? JSON.stringify({ model: 'claude-test', stream: hold, messages: [] }) : undefined);
    });
  }
  async function control(path) {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'x-api-key': KEY } });
    return { status: res.status, body: await res.json() };
  }
  return { open, control, held, waitForHeld, drain, port };
}

async function readAll(res, text = '') {
  res.setEncoding('utf8');
  for await (const chunk of res) text += chunk;
  return text;
}

test('an idle keep-alive connection is closed by the proxy when the drain starts', T, async t => {
  const f = await fixture(t);
  const first = await f.open('/v1/messages');
  assert.equal(first.status, 200);
  await readAll(first.res);
  assert.equal(first.socket.destroyed, false, 'the connection is idle and kept alive');

  const closed = once(first.socket, 'close');
  assert.equal((await f.control('/teamclaude/drain')).status, 200);
  await closed;

  const next = await f.open('/v1/messages');
  assert.notEqual(next.socket, first.socket, 'the next request had to open a new connection');
  await readAll(next.res);
});

test('a connection with a response in flight is closed when that response completes, not before', T, async t => {
  const f = await fixture(t);
  const open = await f.open('/v1/messages', { hold: true });
  assert.equal(open.status, 200);
  const closed = once(open.socket, 'close');

  assert.equal((await f.control('/teamclaude/drain')).status, 200);
  f.held[0].finish.resolve();
  const text = await readAll(open.res);
  assert.match(text, /message_start/);
  assert.match(text, /message_stop/, 'the stream that was open at the drain ran to its end');
  assert.equal(open.res.complete, true, 'the response was not cut');

  await closed;
  const next = await f.open('/v1/messages');
  assert.notEqual(next.socket, open.socket, 'the next request opened a new connection');
  await readAll(next.res);
});

// A client that is about to lose its connection should be told, not left to find
// out by reusing it. Where a response has not sent its headers yet when the
// drain starts, it says Connection: close. That includes the answer to the
// drain request itself, which would otherwise leave the operator's own client
// holding a connection that closes under its next call.

test('the answer to the drain request says Connection: close, and the connection goes', T, async t => {
  const f = await fixture(t);
  const drained = await f.open('/teamclaude/drain', { method: 'POST' });
  assert.equal(drained.status, 200);
  assert.equal(drained.headers.connection, 'close');
  assert.equal(JSON.parse(await readAll(drained.res)).draining, true);
  await once(drained.socket, 'close');
});

test('a control request made while draining is answered with Connection: close', T, async t => {
  const f = await fixture(t);
  await f.control('/teamclaude/drain');
  const status = await f.open('/teamclaude/status', { method: 'GET' });
  assert.equal(status.status, 200, 'the control plane stays open to the operator');
  assert.equal(status.headers.connection, 'close');
  await readAll(status.res);
  await once(status.socket, 'close');
});

test('a response still waiting for its headers when the drain starts is told to close the connection', T, async t => {
  const f = await fixture(t);
  const pending = f.open('/v1/messages', { delayHead: true });
  await f.waitForHeld(1);
  await f.control('/teamclaude/drain');
  f.held[0].finish.resolve();
  const got = await pending;
  assert.equal(got.status, 200);
  assert.equal(got.headers.connection, 'close', 'the client is told before it can reuse the connection');
  assert.match(await readAll(got.res), /message/);
  await once(got.socket, 'close');
});

test('a connection with two responses pipelined on it is closed after the last of them, not the first', T, async t => {
  const f = await fixture(t);
  const client = rawClient(f.port);
  t.after(() => client.socket.destroy());
  const body = JSON.stringify({ model: 'claude-test', stream: true, messages: [] });
  const post = `POST /v1/messages HTTP/1.1\r\nHost: x\r\ncontent-type: application/json\r\nx-api-key: ${KEY}\r\nx-test-hold: 1\r\ncontent-length: ${body.length}\r\n\r\n${body}`;
  client.socket.write(post + post);
  await f.waitForHeld(2);
  const closed = once(client.socket, 'close');

  assert.equal((await f.control('/teamclaude/drain')).status, 200);
  f.held[0].finish.resolve();
  await client.until('message_stop');
  // One response is done and the connection must still carry the second.
  const second = client.until('message_stop');
  f.held[1].finish.resolve();
  const outcome = await Promise.race([second.then(() => 'second response'), closed.then(() => 'closed first')]);
  assert.equal(outcome, 'second response');
  await closed;
});

test('connections are left alone once the drain has been lifted', T, async t => {
  const f = await fixture(t);
  await f.control('/teamclaude/drain');
  assert.equal((await f.control('/teamclaude/undrain')).status, 200);

  const first = await f.open('/v1/messages');
  await readAll(first.res);
  const second = await f.open('/v1/messages');
  await readAll(second.res);
  assert.equal(second.status, 200);
  assert.equal(second.socket, first.socket, 'a connection opened after the undrain is reused as usual');
});

// The pitfall: a CONNECT tunnel (the MITM path) and an Upgrade (the WebSocket
// relay) are handed over to something else and never fire 'request' again, so
// from the listener's side they look like idle connections. Ending one cuts a
// tunnel with streams in flight. Each of these must survive the start of a drain,
// including one whose socket had carried an ordinary request before it was handed over.

function startBareServer(drain) {
  const server = http.createServer((req, res) => res.end('ok'));
  moveClientsOnDrain(server, drain, ['connect', 'upgrade']);
  // The tunnel and the WebSocket stand-in just echo.
  const echo = (_req, socket, reply) => { socket.write(reply); socket.on('data', d => socket.write(d)); socket.on('error', () => {}); };
  server.on('connect', (req, socket) => echo(req, socket, 'HTTP/1.1 200 Connection Established\r\n\r\n'));
  server.on('upgrade', (req, socket) => echo(req, socket, 'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n'));
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test('a CONNECT tunnel or an Upgrade is not ended when the drain starts', T, async t => {
  const drain = createDrainState();
  const server = await startBareServer(drain);
  const port = server.address().port;
  const clients = [];
  t.after(() => { for (const c of clients) c.socket.destroy(); server.closeAllConnections(); server.close(); });

  // A tunnel opened straight away.
  const tunnel = rawClient(port); clients.push(tunnel);
  tunnel.socket.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n');
  await tunnel.until('\r\n\r\n');

  // A tunnel on a connection that had already carried an ordinary request.
  const reused = rawClient(port); clients.push(reused);
  reused.socket.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
  await reused.until('ok');
  reused.socket.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n');
  await reused.until('\r\n\r\n');

  // An Upgrade after an ordinary request.
  const upgraded = rawClient(port); clients.push(upgraded);
  upgraded.socket.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
  await upgraded.until('ok');
  upgraded.socket.write('GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n');
  await upgraded.until('\r\n\r\n');

  // An ordinary idle connection, for contrast: this one IS ended.
  const idle = rawClient(port); clients.push(idle);
  idle.socket.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
  await idle.until('ok');
  const idleEnded = once(idle.socket, 'close');

  drain.start();

  // Round trips after the drain started: each only works over a connection that is still open.
  for (const [i, c] of [tunnel, reused, upgraded].entries()) {
    c.socket.write(`ping${i}`);
    const outcome = await Promise.race([c.until(`ping${i}`).then(() => 'echoed'), once(c.socket, 'close').then(() => 'ended')]);
    assert.equal(outcome, 'echoed', `socket ${i} was ended by the drain`);
  }
  await idleEnded;
  assert.equal(idle.ended, true);
});
