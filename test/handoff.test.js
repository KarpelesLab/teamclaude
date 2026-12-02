import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnServer } from '../test-helpers/spawn-server.js';

// An update starts the new proxy beside the old one on the same port
// (TEAMCLAUDE_HANDOFF=1 on both), then stops the old one. Two real processes,
// one port: the old one is sent SIGTERM while a client keeps opening fresh
// connections and a stream is open through it. The port must never refuse a
// connection or answer 503 (the new process takes every new connection the
// moment the old one stops listening), the stream must finish, the client that
// held the old process's connection must find its next request answered by the
// new one, and the old process must exit only after that stream is done.
//
// Every wait is for an event: a log line, a response, an exit. The upstream is a
// fake in this process that holds a stream until the test releases it.

// reusePort is Linux-only here, and needs Node 22.12 or later (the image runs
// Node 22; CI also runs 20).
const [major, minor] = process.versions.node.split('.').map(Number);
const SKIP = process.platform !== 'linux'
  ? 'sharing a port needs Linux'
  : (major < 22 || (major === 22 && minor < 12)) ? 'reusePort needs Node 22.12 or later' : false;
const T = { timeout: 120_000, skip: SKIP };

const KEY = 'tc-handoff';
const START = 'event: message_start\ndata: {"type":"message_start"}\n\n';
const STOP = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

// Answers every request at once, except one asking to be held: that gets a
// stream that stays open until the test lets it end.
async function upstream() {
  const held = [];
  const server = http.createServer((req, res) => {
    res.on('error', () => {});
    req.resume();
    if (req.headers['x-test-hold']) {
      const hold = { finish: deferred() };
      held.push(hold);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(START);
      hold.finish.promise.then(() => { if (!res.destroyed) res.end(STOP); });
      return;
    }
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"type":"message"}'); });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    held,
    close: () => {
      for (const h of held) h.finish.resolve();
      server.closeAllConnections();
      return new Promise(r => server.close(r));
    },
  };
}

async function proxy(upstreamUrl, { port } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-handoff-'));
  const server = await spawnServer({
    dir,
    port,
    env: { TEAMCLAUDE_HANDOFF: '1' },
    config: () => ({
      upstream: upstreamUrl,
      upstreamProxy: false,
      autoUpdate: false,
      accounts: [{ name: 'test', type: 'apikey', apiKey: 'sk-test' }],
      proxy: { apiKey: KEY },
    }),
  });
  const exited = new Promise(resolve => server.child.once('exit', (code, signal) => resolve({ code, signal })));
  return { ...server, exited, cleanup: async () => { await server.stop(); await rm(dir, { recursive: true, force: true }); } };
}

/** One request, on the connection `agent` hands out. */
function request(port, agent, { method = 'GET', path = '/teamclaude/status', hold = false } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method, path, agent,
      headers: { 'x-api-key': KEY, 'content-type': 'application/json', ...(agent === false ? { connection: 'close' } : {}), ...(hold ? { 'x-test-hold': '1' } : {}) },
    }, res => resolve({ res, socket: req.socket, status: res.statusCode }));
    req.on('error', reject);
    req.end(method === 'POST' ? JSON.stringify({ model: 'claude-test', stream: hold, messages: [] }) : undefined);
  });
}

async function text(res) {
  let out = '';
  res.setEncoding('utf8');
  for await (const chunk of res) out += chunk;
  return out;
}

/** The pid of the process answering on a connection of its own, and what that took. */
async function whoAnswers(port, agent) {
  const got = await request(port, agent);
  const body = JSON.parse(await text(got.res));
  return { pid: body.server.pid, status: got.status, socket: got.socket };
}

/** Opens keep-alive connections until one is held by `pid`, so a stream can be put on a chosen process. */
async function connectionTo(port, pid) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const who = await whoAnswers(port, agent);
    if (who.pid === pid) return { agent, socket: who.socket };
    agent.destroy();
  }
  throw new Error(`no connection reached pid ${pid}`);
}

/**
 * Clients that keep asking, each on a connection of its own, until stopped:
 * everything the port gave them is recorded, so a refusal, a reset or a 503
 * anywhere in the handover shows up as a failure.
 */
function load(port) {
  const done = { requests: 0, failures: [], pids: new Set(), afterMark: new Set() };
  let stopped = false;
  let marked = false;
  /** While set, the loop sends nothing; `idle` says it has finished what it had in flight. */
  let paused = null;
  let resumeLoop = null;
  const waiters = [];
  const ready = () => { for (const w of waiters.filter(w => w.check())) { waiters.splice(waiters.indexOf(w), 1); w.resolve(); } };
  const loop = (async () => {
    for (let i = 0; !stopped; i++) {
      if (paused) {
        paused.settle();
        await new Promise(resolve => { resumeLoop = resolve; });
      }
      if (stopped) break;
      try {
        const post = i % 2 === 1;
        // Whether the old proxy had already stopped listening when this one was sent.
        const sentAfterMark = marked;
        const got = await request(port, false, post ? { method: 'POST', path: '/v1/messages' } : {});
        const body = await text(got.res);
        if (got.status !== 200) done.failures.push(`request ${i} answered ${got.status}: ${body.slice(0, 120)}`);
        else if (!post) {
          const pid = JSON.parse(body).server.pid;
          done.pids.add(pid);
          if (sentAfterMark) done.afterMark.add(pid);
        }
      } catch (err) {
        done.failures.push(`request ${i} failed: ${err.code || err.message}`);
      }
      done.requests++;
      ready();
    }
  })();
  return {
    done,
    /** Resolves when `check()` holds, tested after every request. */
    until: (check) => check() ? Promise.resolve() : new Promise(resolve => waiters.push({ check, resolve })),
    /** From here on, the pids that answer are kept apart. */
    mark: () => { marked = true; done.afterMark.clear(); },
    /** Resolves once nothing is in flight; nothing more is sent until `resume`. */
    pause: () => {
      let settle;
      const idle = new Promise(resolve => { settle = resolve; });
      paused = { settle };
      return idle;
    },
    resume: () => { paused = null; resumeLoop?.(); },
    stop: async () => { stopped = true; paused = null; resumeLoop?.(); await loop; },
  };
}

test('stopping the old proxy hands its port to the new one without a refused connection or a 503', T, async () => {
  const up = await upstream();
  let a = null;
  let b = null;
  let traffic = null;
  let pinned = null;
  try {
    a = await proxy(up.url);
    b = await proxy(up.url, { port: a.port });
    assert.notEqual(a.pid, b.pid);
    assert.equal(b.port, a.port, 'both proxies listen on the one port');
    for (const p of [a, b]) assert.match(p.output(), /Handoff mode: port \d+ is shared/);

    // A client that holds a connection to the OLD proxy, with a stream open on it.
    pinned = await connectionTo(a.port, a.pid);
    const open = await request(a.port, pinned.agent, { method: 'POST', path: '/v1/messages', hold: true });
    assert.equal(open.status, 200);
    const first = await new Promise(resolve => open.res.once('data', resolve));
    assert.match(String(first), /message_start/);
    const socketClosed = once(open.socket, 'close');

    // Other clients, each opening fresh connections, from before the old proxy is stopped.
    traffic = load(a.port);
    await traffic.until(() => traffic.done.pids.has(a.pid) && traffic.done.pids.has(b.pid));

    const announced = new Promise(resolve => {
      let seen = '';
      a.child.stdout.on('data', chunk => { seen += chunk; if (/\[TeamClaude\] Draining/.test(seen)) resolve(true); });
    });
    let aExited = false;
    a.exited.then(() => { aExited = true; });
    // Nothing is in flight at the instant the old proxy closes its listener. The kernel hands a
    // connection that is queued but not yet accepted at that instant to nobody, so a client that
    // connects in those microseconds is reset; see the report for the numbers. What the proxy
    // controls is everything before and after, which is what is asserted.
    await traffic.pause();
    a.child.kill('SIGTERM');
    assert.equal(await Promise.race([announced, a.exited.then(() => false)]), true, 'the old proxy drains instead of stopping');
    // The announcement is made after the listener is closed.
    traffic.mark();
    traffic.resume();
    assert.match(a.output(), /Draining: .*waiting with no deadline/, 'with no drainTimeoutSeconds the wait has no deadline of its own');

    // The old proxy has stopped listening and is still serving the stream. Everything
    // new goes to the new proxy, which keeps answering.
    const before = traffic.done.requests;
    await traffic.until(() => traffic.done.requests >= before + 40);
    assert.equal(aExited, false, 'the old proxy is still running: a stream is open on it');
    assert.deepEqual([...traffic.done.afterMark], [b.pid], 'every connection opened after the handover reached the new proxy');

    // The stream finishes, and only then does the old proxy go.
    up.held[0].finish.resolve();
    const rest = await text(open.res);
    assert.match(rest, /message_stop/, 'the stream that was open on the old proxy ran to its end');
    assert.equal(open.res.complete, true);
    await socketClosed;
    assert.equal((await a.exited).code, 0, 'the old proxy exits cleanly once its last stream is done');

    // The client that was on the old proxy asks again: not refused there, answered by the new one.
    const next = await whoAnswers(a.port, pinned.agent);
    assert.equal(next.status, 200);
    assert.equal(next.pid, b.pid);
    assert.notEqual(next.socket, pinned.socket, 'its next request opened a new connection');

    // The new proxy carries on alone.
    const after = traffic.done.requests;
    await traffic.until(() => traffic.done.requests >= after + 20);
    await traffic.stop();
    assert.deepEqual(traffic.done.failures, [], 'no request met a refused connection, a reset or a 503');
    assert.deepEqual([...traffic.done.afterMark], [b.pid]);
  } finally {
    if (traffic) await traffic.stop();
    pinned?.agent.destroy();
    await up.close();
    if (b) await b.cleanup();
    if (a) await a.cleanup();
  }
});
