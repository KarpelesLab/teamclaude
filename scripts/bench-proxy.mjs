// Compare first streamed text through the proxy with a direct loopback request.
// Run with node scripts/bench-proxy.mjs. Only the parent runs proxy code, so
// --cpu-prof and the process counters exclude the client and mock provider.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

const samples = 160;
const host = '127.0.0.1';

/** Listen on a port the OS reserves for this server. */
async function listen(server) {
  server.listen(0, host);
  await once(server, 'listening');
  return 'http://' + host + ':' + server.address().port;
}

/** Alternate user prompts and code excerpts, with the stream flag after history. */
function fixture(codex, kib) {
  const code = ('const result = await processRecord(record, options);\n'.repeat(6)
    + 'if (result.error) throw Error("invalid record");\n').repeat(11);
  const history = Array.from({ length: kib / 4 }, () => [
    { role: 'user', content: 'Check this code for errors.' },
    { role: 'assistant', content: code },
  ]).flat();
  const body = codex
    ? { model: 'gpt-5.6-sol', input: history, reasoning: { effort: 'high' }, stream: true }
    : { model: 'claude-sonnet-4-6', messages: history, output_config: { effort: 'high' }, stream: true };
  const events = codex ? [
    { type: 'response.output_text.delta', delta: 'hello' },
    { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 10, output_tokens: 1 } } },
  ] : [
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } },
    { type: 'message_stop' },
  ];
  return {
    body: Buffer.from(JSON.stringify(body)),
    path: codex ? '/backend-api/codex/responses' : '/v1/messages',
    frames: events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n'),
  };
}

/** Each session waits for its full reply before sending the next turn. */
async function batch(current, url, concurrency, count) {
  const first = [], total = [];
  await Promise.all(Array.from({ length: concurrency }, async (_, id) => {
    const headers = { 'content-type': 'application/json', 'session-id': 'bench-' + id };
    for (let i = 0; i < count / concurrency; i++) {
      const start = performance.now();
      const request = http.request(url + current.path, { method: 'POST', headers });
      request.end(current.body);
      const [response] = await once(request, 'response');
      assert.equal(response.statusCode, 200);
      let text = '', seen = false;
      for await (const chunk of response) {
        text += chunk.toString();
        if (!seen && text.includes(current.frames[0])) {
          first.push(performance.now() - start);
          seen = true;
        }
      }
      total.push(performance.now() - start);
      assert.equal(text, current.frames.join(''));
    }
  }));
  return { first, total };
}

/** A bad status, changed body, missing event or extra retry invalidates the run. */
async function load() {
  let current;
  let received = 0;
  const mock = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.ok(Buffer.concat(chunks).equals(current.body), 'upstream request changed');
    received++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(current.frames[0]);
    setImmediate(() => res.end(current.frames[1]));
  });
  const direct = await listen(mock);
  process.send(direct);
  const [proxy] = await once(process, 'message');
  try {
    for (const codex of [false, true]) for (const kib of [16, 256]) {
      current = fixture(codex, kib);
      for (const concurrency of [1, 8]) for (const url of [direct, proxy]) {
        await batch(current, url, concurrency, 48);
        received = 0;
        process.send('start');
        await once(process, 'message');
        const cpu = process.cpuUsage();
        const start = performance.now();
        const { first, total } = await batch(current, url, concurrency, samples);
        const elapsed = performance.now() - start;
        const driver = process.cpuUsage(cpu);
        assert.equal(received, samples);
        assert.equal(first.length, samples);
        const percentile = (values, p) => values.sort((a, b) => a - b)[Math.ceil(p * samples) - 1];
        process.send({ provider: codex ? 'codex' : 'claude', bytes: current.body.length, concurrency,
          route: url === proxy ? 'proxy' : 'direct', received, firstMs: percentile(first, .5),
          p95Ms: percentile(first, .95), totalMs: percentile(total, .5), rps: samples * 1000 / elapsed,
          driverCpu: (driver.user + driver.system) / (elapsed * 1000) });
        await once(process, 'message');
      }
    }
  } finally {
    mock.close();
    mock.closeAllConnections();
  }
}

/** Keep real accounts, proxy settings and external services out of the benchmark. */
async function run() {
  console.log = console.error;
  for (const key of Object.keys(process.env)) {
    if (/^(TEAMROUTER_|TEAMCLAUDE_|(https?|all|no)_proxy$)/i.test(key)) delete process.env[key];
  }
  const { AccountManager } = await import('../src/account-manager.js');
  const { createProxyServer } = await import('../src/server.js');
  const { setUpstreamProxy, resolveUpstreamProxy } = await import('../src/upstream-proxy.js');
  setUpstreamProxy(resolveUpstreamProxy({ upstreamProxy: false }, {}));
  const driver = fork(new URL(import.meta.url), ['load'], { execArgv: [] });
  const delay = monitorEventLoopDelay({ resolution: 1 });
  let proxy, cpu;
  driver.on('message', async message => {
    if (!proxy) {
      const accounts = ['anthropic', 'codex'].flatMap(provider => [1, 2].map(i => ({
        name: provider + i, provider, upstream: message, type: 'oauth',
        accessToken: 'example', expiresAt: Date.now() + 3600000,
      })));
      proxy = createProxyServer(new AccountManager(accounts), { proxy: {} });
      driver.send(await listen(proxy));
      return;
    }
    if (message === 'start') {
      delay.reset();
      delay.enable();
      cpu = process.cpuUsage();
    } else {
      const used = process.cpuUsage(cpu);
      delay.disable();
      if (message.route === 'proxy') Object.assign(message, {
        cpuMs: (used.user + used.system) / 1000 / samples,
        rssMiB: process.memoryUsage.rss() / 2 ** 20, peakMiB: process.resourceUsage().maxRSS / 1024,
        loopP95Ms: delay.percentile(95) / 1e6,
      });
      process.stdout.write(JSON.stringify(message) + '\n');
    }
    driver.send('ready');
  });
  try {
    const [code] = await once(driver, 'exit');
    assert.equal(code, 0);
  } finally {
    proxy?.close();
    proxy?.closeAllConnections();
  }
}

if (process.argv[2] === 'load') await load();
else await run();
