import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { writeFile, readFile } from 'node:fs/promises';
import { spawnServer } from '../test-helpers/spawn-server.js';

// `streamFailover` is read per request off the shared config object, so a
// reload has to copy it from disk like the other per-request settings
// (reload-event-logging-blocklist.test.js). The real server runs as a
// subprocess against a throwaway TEAMCLAUDE_CONFIG; the stub upstream refuses
// its first stream of each round in-band and answers the next, so the number
// of requests it saw says whether the retry ran.

const listen = (s) => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const frame = (e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;
const OVERLOADED = frame({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } });
const ANSWER = frame({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 1, output_tokens: 0 } } })
  + frame({ type: 'message_stop' });

async function sendStream(port, signal) {
  const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-x', max_tokens: 1, messages: [], stream: true }),
    signal,
  });
  return res.text();
}

test('reload hot-applies a streamFailover edit', async (t) => {
  const round = { hits: 0 };
  const stub = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      round.hits += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(round.hits === 1 ? OVERLOADED : ANSWER);
    });
  });
  const stubPort = await listen(stub);
  const server = await spawnServer({
    config: () => ({
      proxy: { apiKey: 'tc-test' },
      upstream: `http://127.0.0.1:${stubPort}`,
      upstreamProxy: false,
      accounts: [{ name: 'a@example.com', type: 'apikey', apiKey: 'k1' }],
    }),
    signal: t.signal,
  }).catch((err) => { stub.close(); throw err; });
  try {
    // The default has no retry, and one account has nowhere to hop.
    assert.equal(await sendStream(server.port, t.signal), OVERLOADED, 'setup: the refusal is relayed');
    assert.equal(round.hits, 1);

    const edited = JSON.parse(await readFile(server.configPath, 'utf8'));
    edited.streamFailover = { retries: 1, retryDelaySeconds: 0.02 };
    await writeFile(server.configPath, JSON.stringify(edited));
    const reloaded = await fetch(`http://127.0.0.1:${server.port}/teamclaude/reload`, { method: 'POST', signal: t.signal });
    assert.equal(reloaded.status, 200, await reloaded.text());

    round.hits = 0;
    assert.equal(await sendStream(server.port, t.signal), ANSWER, 'the retry ran, and the client reads the answer');
    assert.equal(round.hits, 2, 'the refused attempt and the retry');
  } finally {
    await server.stop();
    stub.close();
  }
});
