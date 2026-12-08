import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnServer, waitForStatus } from '../test-helpers/spawn-server.js';
import { writeFakeOxinfer, fakeRequests } from '../test-helpers/fake-oxinfer.js';

// The real server, with local AI on and autoStart: the instance is launched
// with the server, reported in status, serves its mapped model, and goes
// away when the server stops.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

test('the server starts the local instance, reports it, routes to it, and stops it on exit', async (t) => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req.url);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"id":"msg_upstream","type":"message","role":"assistant","content":[],"usage":{"input_tokens":1,"output_tokens":1}}');
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const fake = await writeFakeOxinfer();

  const server = await spawnServer({
    signal: t.signal,
    config: () => ({
      proxy: { apiKey: 'tc-test' },
      upstream: `http://127.0.0.1:${upstream.address().port}`,
      upstreamProxy: false,
      accounts: [
        { name: 'a@example.com', type: 'apikey', apiKey: 'k1' },
        { name: 'local', type: 'apikey', localAI: true, modelMap: { 'local-qwen': 'qwen' } },
      ],
      localAI: { enabled: true, binary: fake.binary, models: { qwen: 'Qwen/Qwen3-0.6B' }, idleShutdownMinutes: 5 },
    }),
  });
  let stopped = false;
  t.after(() => (stopped ? undefined : server.stop()));

  const status = await waitForStatus(server.port, (s) => s?.localAI?.state === 'running');
  assert.equal(status.localAI.enabled, true);
  assert.ok(status.localAI.pid > 0);
  assert.ok(status.localAI.port > 0);
  assert.equal(status.localAI.idleShutdownMinutes, 5);
  assert.deepEqual(status.localAI.models, ['qwen']);
  assert.equal(JSON.stringify(status).includes('OXINFER_API_KEY'), false);

  const res = await fetch(`http://127.0.0.1:${server.port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'tc-test' },
    body: JSON.stringify({ model: 'local-qwen', max_tokens: 5, messages: [] }),
  });
  assert.equal(res.status, 200, server.output());
  assert.equal((await res.json()).content[0].text, 'hi from local');
  assert.equal(seen.length, 0);
  assert.equal((await fakeRequests(fake.dir)).length, 1);

  const pid = status.localAI.pid;
  await server.stop();
  stopped = true;
  // Stopped by the server's shutdown; waited on with no deadline of its own.
  while (alive(pid)) await sleep(25);
});
