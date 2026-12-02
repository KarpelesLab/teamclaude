import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createDrainState, moveClientsOnDrain, resolveDrainTimeoutSeconds } from '../src/drain.js';

// The drain state in isolation: the flag, the in-flight count the listener
// keeps, and the wait that graceful shutdown blocks on. The server-level
// behaviour is in server-drain.test.js and server-drain-shutdown.test.js.

test('a new drain state admits everything and has nothing in flight', () => {
  assert.deepEqual(createDrainState().status(), { draining: false, since: null, inFlight: 0 });
});

test('start and stop flip the flag, and since is the moment the drain began', () => {
  const drain = createDrainState();
  drain.start();
  const { since } = drain.status();
  assert.equal(drain.status().draining, true);
  assert.ok(!Number.isNaN(Date.parse(since)), `since ${since} is a timestamp`);
  drain.start();
  assert.equal(drain.status().since, since, 'a second start keeps the original time');
  drain.stop();
  assert.deepEqual(drain.status(), { draining: false, since: null, inFlight: 0 });
});

test('enter counts a request, and its release uncounts it exactly once', () => {
  const drain = createDrainState();
  const a = drain.enter();
  const b = drain.enter();
  assert.equal(drain.status().inFlight, 2);
  a();
  a();
  assert.equal(drain.status().inFlight, 1, 'a second release of the same request is a no-op');
  b();
  assert.equal(drain.status().inFlight, 0);
});

test('waitForIdle resolves at once when nothing is in flight', async () => {
  assert.equal(await createDrainState().waitForIdle(Infinity), true);
});

test('waitForIdle resolves when the last request leaves', async () => {
  const drain = createDrainState();
  const a = drain.enter();
  const b = drain.enter();
  const idle = drain.waitForIdle(Infinity);
  a();
  b();
  assert.equal(await idle, true);
});

test('waitForIdle gives up at its deadline with requests still in flight', async () => {
  // Controlled time, not the wall clock: the deadline fires when the test says so.
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const drain = createDrainState();
    drain.enter();
    const idle = drain.waitForIdle(30_000);
    mock.timers.tick(30_000);
    assert.equal(await idle, false);
  } finally {
    mock.timers.reset();
  }
});

test('the drain timeout is a positive number of seconds, and anything else leaves graceful shutdown off', () => {
  assert.equal(resolveDrainTimeoutSeconds({ proxy: { drainTimeoutSeconds: 30 } }), 30);
  assert.equal(resolveDrainTimeoutSeconds({ proxy: { drainTimeoutSeconds: '45' } }), 45);
  assert.equal(resolveDrainTimeoutSeconds({ proxy: { drainTimeoutSeconds: 2.5 } }), 2.5);
  for (const raw of [undefined, null, 0, '0', -1, '', '  ', 'soon', NaN, Infinity, true, [30], {}]) {
    assert.equal(resolveDrainTimeoutSeconds({ proxy: { drainTimeoutSeconds: raw } }), null, `raw ${JSON.stringify(raw)}`);
  }
  assert.equal(resolveDrainTimeoutSeconds({}), null);
  assert.equal(resolveDrainTimeoutSeconds(undefined), null);
});

// What a drain tells the servers that hold clients (moveClientsOnDrain): once
// per drain that starts, whichever way it was started.

test('onStart is told once when a drain starts, and not again for a drain that is already on', () => {
  const drain = createDrainState();
  let told = 0;
  drain.onStart(() => { told++; });
  assert.equal(told, 0, 'registering does not start anything');
  drain.start();
  drain.start();
  assert.equal(told, 1);
  assert.equal(drain.isDraining(), true, 'the listener hears of a drain that is already in effect');
});

test('onStart is told again for a drain that starts after an undrain', () => {
  const drain = createDrainState();
  let told = 0;
  drain.onStart(() => { told++; });
  drain.start();
  drain.stop();
  assert.equal(told, 1, 'ending a drain tells nobody');
  drain.start();
  assert.equal(told, 2);
});

test('a listener that has been removed is not told, and one that throws does not stop the drain or the others', () => {
  const drain = createDrainState();
  const told = [];
  const stop = drain.onStart(() => told.push('removed'));
  drain.onStart(() => { throw new Error('listener broke'); });
  drain.onStart(() => told.push('kept'));
  stop();
  const logged = [];
  const original = console.error;
  console.error = (line) => logged.push(line);
  try {
    drain.start();
  } finally {
    console.error = original;
  }
  assert.deepEqual(told, ['kept']);
  assert.equal(drain.isDraining(), true);
  assert.match(logged.join('\n'), /listener broke/);
});

test('a server that handles no CONNECT keeps Node\'s answer to one: the socket is closed', async () => {
  // The MITM terminating server handles upgrades but not CONNECT. A listener
  // the drain added for CONNECT would make Node hand the socket over to nobody,
  // and it would stay open.
  const server = http.createServer((_req, res) => res.end('ok'));
  moveClientsOnDrain(server, createDrainState(), ['upgrade']);
  assert.equal(server.listenerCount('connect'), 0);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', () => {});
    socket.write('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n');
    await new Promise((resolve) => socket.on('close', resolve));
  } finally {
    server.close();
  }
});
