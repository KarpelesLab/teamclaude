import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { LocalAI } from '../src/local-ai.js';
import { createToolSet } from '../src/mcp-tools.js';
import { writeFakeOxinfer, setMarker, fakeRequests, fakeLaunches, PNG_1X1 } from '../test-helpers/fake-oxinfer.js';

// The proxy with a local-AI account in front of a fake oxinfer (see
// test-helpers/fake-oxinfer.js), launched by LocalAI as it would launch the
// real one. A recording upstream stands in for Anthropic.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

/** Wait, with no deadline of its own (the runner's timeout is that), for `fn` to hold. */
async function until(fn) {
  while (!(await fn())) await sleep(25);
}

async function setup(t, { localAIConfig = {}, proxy = {}, accounts } = {}) {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ url: req.url, headers: req.headers, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_upstream', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'hi from anthropic' }], usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  const upstreamPort = await listen(upstream);
  const fake = await writeFakeOxinfer();
  const home = await mkdtemp(join(tmpdir(), 'teamclaude-local-ai-home-'));
  const lines = [];
  // A crash's restart is held back far past any test, so nothing restarts by the clock.
  const localAI = new LocalAI({ home, log: (line) => lines.push(line), backoffMs: () => 3_600_000 });
  await localAI.configure({
    enabled: true,
    binary: fake.binary,
    autoStart: false,
    models: { qwen: 'Qwen/Qwen3-0.6B', flux: { source: 'black-forest-labs/FLUX.1-schnell', options: { kind: 'image' } } },
    imageModel: 'flux',
    outputDir: join(home, 'out'),
    ...localAIConfig,
  });
  const am = new AccountManager(accounts ?? [
    { name: 'claude', type: 'apikey', apiKey: 'sk-claude' },
    { name: 'local', type: 'apikey', localAI: true, priority: -10, modelMap: { 'local-qwen': 'qwen' } },
  ], 0.98);
  const config = { proxy: { apiKey: 'tc-key', ...proxy }, upstream: `http://127.0.0.1:${upstreamPort}` };
  const server = createProxyServer(am, config, { localAI });
  const port = await listen(server);
  t.after(async () => {
    await localAI.stop();
    server.closeAllConnections?.();
    server.close();
    upstream.close();
  });
  const post = (path, body, headers = {}) => fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'tc-key', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { seen, fake, localAI, am, port, post, lines, config, home };
}

test('a mapped model reaches the local instance renamed and under its key; a Claude model never does', async (t) => {
  const { seen, fake, localAI, post } = await setup(t);

  const claudeRes = await post('/v1/messages', { model: 'claude-sonnet-4-6', max_tokens: 5, messages: [] }, { authorization: 'Bearer client-oauth' });
  assert.equal(claudeRes.status, 200);
  assert.equal((await claudeRes.json()).id, 'msg_upstream');
  assert.equal(seen.length, 1);
  assert.equal(localAI.state, 'stopped', 'a Claude request does not start the local instance');
  assert.deepEqual(await fakeRequests(fake.dir), []);

  const localRes = await post('/v1/messages', { model: 'local-qwen', max_tokens: 5, messages: [] }, { authorization: 'Bearer client-oauth' });
  assert.equal(localRes.status, 200, await localRes.clone().text());
  assert.equal((await localRes.json()).content[0].text, 'hi from local');
  assert.equal(seen.length, 1, 'nothing more went to Anthropic');

  const [launch] = await fakeLaunches(fake.dir);
  const key = launch.env.OXINFER_API_KEY;
  assert.ok(key && key.length >= 32, 'a per-launch key in the environment');
  assert.equal(launch.argv.includes(key), false, 'and never on the command line');
  assert.ok(launch.argv.includes('--no-local-admin'));
  assert.deepEqual(launch.argv.slice(launch.argv.indexOf('--idle-shutdown'), launch.argv.indexOf('--idle-shutdown') + 2), ['--idle-shutdown', '30']);
  assert.equal(launch.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(launch.env.TEAMCLAUDE_CONFIG, undefined);

  const [request] = await fakeRequests(fake.dir);
  assert.equal(request.keyOk, true);
  assert.equal(JSON.parse(request.body).model, 'qwen', 'modelMap renamed the model');
  assert.equal(request.headers.authorization, undefined, 'the client bearer stays here');
  assert.notEqual(request.headers['x-api-key'], 'tc-key', 'the proxy key stays here');
  assert.equal(localAI.status().state, 'running');
});

test('an idle exit is not a crash, and the next request starts the instance again', async (t) => {
  const { fake, localAI, post } = await setup(t);
  await setMarker(fake.dir, 'exit-after-reply', true);

  const first = await post('/v1/messages', { model: 'local-qwen', max_tokens: 5, messages: [] });
  assert.equal(first.status, 200);
  await first.text();
  await until(() => localAI.state === 'stopped');
  const idle = localAI.status();
  assert.equal(idle.idle, true);
  assert.equal(idle.error, null);
  assert.equal(idle.restartAt, null, 'no crash backoff');
  assert.equal(localAI.failures, 0);

  await setMarker(fake.dir, 'exit-after-reply', false);
  const second = await post('/v1/messages', { model: 'local-qwen', max_tokens: 5, messages: [] });
  assert.equal(second.status, 200, await second.clone().text());
  assert.equal((await second.json()).content[0].text, 'hi from local');
  const launches = await fakeLaunches(fake.dir);
  assert.equal(launches.length, 2, 'a second launch served the second request');
  const pids = new Set((await fakeRequests(fake.dir)).map((r) => r.pid));
  assert.equal(pids.size, 2);
});

test('a crash is an error with a backoff, and stop cancels the restart', async (t) => {
  const { fake, localAI, post } = await setup(t);
  await setMarker(fake.dir, 'crash-after-reply', true);
  const res = await post('/v1/messages', { model: 'local-qwen', max_tokens: 5, messages: [] });
  assert.equal(res.status, 200);
  await res.text();
  await until(() => localAI.state === 'error');
  const status = localAI.status();
  assert.match(status.error, /exited \(code 3\)/);
  assert.ok(status.restartAt, 'a restart is scheduled');
  await localAI.stop();
  assert.equal(localAI.status().restartAt, null);
  assert.equal(localAI.restartTimer, null);
});

test('when the instance cannot start, a local request is answered 503 and nothing goes upstream', async (t) => {
  const { seen, post } = await setup(t, { localAIConfig: { binary: '/nonexistent/oxinfer' } });
  const res = await post('/v1/messages', { model: 'local-qwen', max_tokens: 5, messages: [] });
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.match(body.error.message, /Local AI .* is not available/);
  assert.equal(seen.length, 0);
});

test('passthrough: refused without the proxy key; forwarded with the instance key and without the client\'s credentials', async (t) => {
  const { seen, fake, post, port } = await setup(t, { proxy: { trustLoopback: false } });

  const anonymous = await fetch(`http://127.0.0.1:${port}/v1/embeddings`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"model":"qwen","input":"x"}' });
  assert.equal(anonymous.status, 401);
  await anonymous.text();
  assert.deepEqual(await fakeRequests(fake.dir), []);

  const res = await post('/v1/embeddings', { model: 'qwen', input: 'x' }, { authorization: 'Bearer client-oauth', cookie: 'session=secret', 'x-custom': 'nope' });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).data[0].embedding, [0.25]);
  assert.equal(res.headers.get('x-internal'), null, 'only the headers that describe the body come back');
  const [request] = await fakeRequests(fake.dir);
  const [launch] = await fakeLaunches(fake.dir);
  assert.equal(request.url, '/v1/embeddings');
  assert.equal(request.keyOk, true);
  assert.equal(request.headers.authorization, `Bearer ${launch.env.OXINFER_API_KEY}`);
  assert.equal(request.headers['x-api-key'], undefined);
  assert.equal(request.headers.cookie, undefined);
  assert.equal(request.headers['x-custom'], undefined);
  assert.equal(JSON.parse(request.body).input, 'x');

  // An unknown path in the namespace is answered here, not sent to Anthropic.
  const odd = await post('/v1/images/whatever', {});
  assert.equal(odd.status, 404);
  await odd.text();
  assert.equal(seen.length, 0);
});

test('passthrough with local AI off is a 503, never a forward', async (t) => {
  const { seen, post } = await setup(t, { localAIConfig: { enabled: false } });
  const res = await post('/v1/images/generations', { prompt: 'a cat' });
  assert.equal(res.status, 503);
  assert.match((await res.json()).error.message, /not enabled/);
  assert.equal(seen.length, 0);
});

test('MCP generate_image returns the image and the path it was saved to', async (t) => {
  const { localAI, am, config, home, fake } = await setup(t);
  const tools = createToolSet('read', { accountManager: am, config, hooks: { localAI }, client: 'ci' });
  assert.ok(tools.list().some((tool) => tool.name === 'generate_image'), 'listed while local AI is on');
  const result = await tools.call('generate_image', { prompt: 'a red square', size: '512x512', n: 2, seed: 7, steps: 4 });
  assert.notEqual(result.isError, true, result.content?.[0]?.text);
  const images = result.content.filter((c) => c.type === 'image');
  assert.equal(images.length, 2);
  assert.equal(images[0].mimeType, 'image/png');
  assert.equal(images[0].data, PNG_1X1);
  const saved = result.structuredContent.saved;
  assert.equal(saved.length, 2);
  for (const path of saved) {
    assert.ok(path.startsWith(join(home, 'out')), path);
    assert.deepEqual(await readFile(path), Buffer.from(PNG_1X1, 'base64'));
    assert.equal((await stat(path)).mode & 0o077, 0, 'readable by its owner only');
  }
  const [request] = (await fakeRequests(fake.dir)).filter((r) => r.url === '/v1/images/generations');
  const sent = JSON.parse(request.body);
  assert.deepEqual(sent, { model: 'flux', prompt: 'a red square', response_format: 'b64_json', n: 2, size: '512x512', seed: 7, steps: 4 });

  const refused = await tools.call('generate_image', { prompt: 'x', size: '512 by 512' });
  assert.equal(refused.isError, true);
});

test('MCP generate_image is not listed while local AI is off', async (t) => {
  const { localAI, am, config } = await setup(t, { localAIConfig: { enabled: false } });
  const tools = createToolSet('full', { accountManager: am, config, hooks: { localAI }, client: null });
  assert.equal(tools.list().some((tool) => tool.name === 'generate_image'), false);
});

test('a reload that turns local AI off stops the instance', async (t) => {
  const { localAI, post } = await setup(t);
  const res = await post('/v1/messages', { model: 'local-qwen', max_tokens: 5, messages: [] });
  assert.equal(res.status, 200);
  await res.text();
  const pid = localAI.status().pid;
  assert.ok(pid);
  assert.equal(await localAI.configure({ enabled: false }), true);
  assert.equal(localAI.status().state, 'disabled');
  assert.equal(localAI.child, null);
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
});
