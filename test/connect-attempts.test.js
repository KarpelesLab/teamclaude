import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { rm } from 'node:fs/promises';
import { applyConnectAttemptTimeout, DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS } from '../src/connect-attempts.js';
import { spawnServer } from '../test-helpers/spawn-server.js';

const nodeDefault = net.getDefaultAutoSelectFamilyAttemptTimeout();
test.afterEach(() => net.setDefaultAutoSelectFamilyAttemptTimeout(nodeDefault));

test('the default raises Node\'s limit and never lowers it', () => {
  assert.ok(nodeDefault < DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS);
  assert.equal(applyConnectAttemptTimeout(''), DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS);

  // As `node --network-family-autoselection-attempt-timeout=60000` leaves it.
  net.setDefaultAutoSelectFamilyAttemptTimeout(60_000);
  assert.equal(applyConnectAttemptTimeout(''), 60_000);
});

test('an operator\'s value is used as given, lower included, and a bad one is ignored', () => {
  assert.equal(applyConnectAttemptTimeout('300'), 300);
  for (const bad of ['0', '-1', '1.5', 'soon', '4294967296']) {
    net.setDefaultAutoSelectFamilyAttemptTimeout(nodeDefault);
    assert.equal(applyConnectAttemptTimeout(bad), DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS, bad);
  }
});

// A host with one address that answers and one that cannot, which is what an
// upstream with an AAAA record looks like from a machine with no IPv6 route.
// The process is then held for `stallMs` with the connect under way.
async function dialThroughStall(stallMs) {
  const server = net.createServer(s => s.destroy());
  await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  try {
    return await new Promise(resolve => {
      const socket = net.connect({
        host: 'two-addresses.invalid', port, autoSelectFamily: true,
        // Answers later, as a resolver does: the attempt must not start before
        // the listener below is attached.
        lookup: (_host, _opts, cb) => setImmediate(/** @type {any} */ (cb), null, [
          { address: '127.0.0.1', family: 4 },
          { address: '::1', family: 6 }, // nothing listens here
        ]),
      });
      socket.on('connect', () => { socket.destroy(); resolve('connected'); });
      socket.on('error', (/** @type {any} */ err) => resolve(err.errors?.[0]?.code ?? err.code));
      // Held from the tick the attempt starts in, after Node has armed its timer
      // and before the loop can see the connect complete.
      socket.once('connectionAttempt', () => process.nextTick(() => {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, stallMs);
      }));
    });
  } finally {
    server.close();
  }
}

test('a stall longer than the limit fails a connect that had succeeded; the raised limit keeps it', async () => {
  const stallMs = 100;
  // The defect, at a limit the stall outlasts. Without this half the second
  // one would pass on a Node that no longer behaves this way.
  net.setDefaultAutoSelectFamilyAttemptTimeout(20);
  assert.equal(await dialThroughStall(stallMs), 'ETIMEDOUT');

  // Far above the stall, so a loaded machine cannot reach it.
  applyConnectAttemptTimeout('60000');
  assert.equal(await dialThroughStall(stallMs), 'connected');
});

test('the server applies the limit at startup', async (t) => {
  const preload = new URL('../test-helpers/report-connect-attempts.js', import.meta.url).href;
  const start = (env = {}) => spawnServer({
    config: () => ({ accounts: [{ name: 'a', type: 'apikey', apiKey: 'sk-ant-test' }] }),
    env: { NODE_OPTIONS: `--import=${preload}`, ...env },
    signal: t.signal,
  });
  for (const [env, limit] of /** @type {const} */ ([
    [{}, DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS],
    [{ TEAMCLAUDE_CONNECT_ATTEMPT_TIMEOUT_MS: '750' }, 750],
  ])) {
    const server = await start(env);
    try {
      // A headless server stamps each line it prints with the time.
      assert.match(server.output(), new RegExp(`^(?:\\S+ )?connect attempt limit: ${limit}$`, 'm'));
    } finally {
      await server.stop();
      await rm(server.dir, { recursive: true, force: true });
    }
  }
});
