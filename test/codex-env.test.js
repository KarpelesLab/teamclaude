import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCodexLaunch, codexHasNoDaemon } from '../src/codex-env.js';

const run = promisify(execFile);
const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));

test('the MITM route is proxy variables plus the CA under the name Codex reads', () => {
  const { args, env } = buildCodexLaunch({ port: 3456, route: 'mitm', caPath: '/c/ca.pem' });
  assert.deepEqual(args, []);
  assert.deepEqual(env, {
    HTTPS_PROXY: 'http://127.0.0.1:3456',
    HTTP_PROXY: 'http://127.0.0.1:3456',
    https_proxy: 'http://127.0.0.1:3456',
    http_proxy: 'http://127.0.0.1:3456',
    NO_PROXY: 'localhost,127.0.0.1,::1',
    no_proxy: 'localhost,127.0.0.1,::1',
    CODEX_CA_CERTIFICATE: '/c/ca.pem',
    NODE_EXTRA_CA_CERTS: '/c/ca.pem',
  });
});

test('the MITM route keeps the operator\'s NO_PROXY, minus *, and carries the pin as proxy userinfo', () => {
  const { env } = buildCodexLaunch({
    port: 3456, route: 'mitm', caPath: '/c/ca.pem',
    account: 'work (Acme)', proxyApiKey: 'k/1', inheritedNoProxy: ['.test,*', undefined],
  });
  assert.equal(env.NO_PROXY, 'localhost,127.0.0.1,::1,.test');
  assert.equal(env.no_proxy, env.NO_PROXY);
  assert.equal(env.HTTPS_PROXY, 'http://work%20%28Acme%29:k%2F1@127.0.0.1:3456');
  const url = new URL(env.HTTPS_PROXY);
  assert.equal(decodeURIComponent(url.username), 'work (Acme)');
  assert.equal(decodeURIComponent(url.password), 'k/1');
});

test('the base-URL route defines the provider with -c overrides and touches no environment', () => {
  const { args, env } = buildCodexLaunch({ port: 3456, route: 'base-url', caPath: '/c/ca.pem' });
  assert.deepEqual(env, {});
  assert.deepEqual(args, [
    '-c', 'model_providers.teamclaude.name=teamclaude',
    '-c', 'model_providers.teamclaude.base_url=http://127.0.0.1:3456/backend-api/codex',
    '-c', 'model_providers.teamclaude.wire_api=responses',
    '-c', 'model_provider=teamclaude',
  ]);
});

test('the base-URL route carries the pin as a /tc-acct/ prefix ahead of the Codex path', () => {
  const { args } = buildCodexLaunch({ port: '8080', route: 'base-url', account: ' work (Acme) ' });
  assert.ok(args.includes('model_providers.teamclaude.base_url=http://127.0.0.1:8080/tc-acct/work%20%28Acme%29/backend-api/codex'), args.join(' '));
});

// An interactive Codex hands its turns to a shared background server that has
// its own, older environment; without the flag nothing set here reaches a request.
test('noDaemon puts --no-daemon first on either route, ahead of the overrides', () => {
  assert.deepEqual(buildCodexLaunch({ port: 3456, route: 'mitm', noDaemon: true }).args, ['--no-daemon']);
  const { args } = buildCodexLaunch({ port: 3456, route: 'base-url', noDaemon: true });
  assert.deepEqual(args.slice(0, 2), ['--no-daemon', '-c']);
  assert.equal(args.length, 9);
});

test('codexHasNoDaemon reads the flag from --help, and only as a whole word', () => {
  assert.equal(codexHasNoDaemon('Options:\n      --no-daemon\n          Run without the shared background server\n'), true);
  assert.equal(codexHasNoDaemon('      --no-daemon-updates\n'), false);
  assert.equal(codexHasNoDaemon('  -c, --config <key=value>\n'), false);
  for (const nothing of ['', null, undefined]) assert.equal(codexHasNoDaemon(nothing), false);
});

test('a port that is not a port is refused on either route', () => {
  for (const route of /** @type {const} */ (['mitm', 'base-url'])) {
    assert.throws(() => buildCodexLaunch({ port: '3456; touch /tmp/x', route }), /proxy\.port must be an integer between 1 and 65535/);
  }
});

// Refused before the proxy is probed or anything is launched: a pool with no
// Codex account has nothing to serve the session with.
test('run --codex with no Codex account in the pool is refused, naming the login that adds one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-run-codex-'));
  try {
    const configPath = join(dir, 'config.json');
    await writeFile(configPath, JSON.stringify({
      proxy: { port: 3456, apiKey: 'test' },
      upstream: 'https://api.anthropic.com',
      accounts: [{ name: 'a', type: 'apikey', apiKey: 'secret' }],
    }));
    const env = { ...process.env, TEAMCLAUDE_CONFIG: configPath, TEAMCLAUDE_DISABLE_AUTOUPDATE: '1' };
    delete env.TC_ACCT;
    for (const argv of [['run', '--codex'], ['run', '--codex', '--no-mitm', '--', 'exec', 'hi']]) {
      await assert.rejects(run(process.execPath, [cliPath, ...argv], { env }), (/** @type {any} */ error) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, /No Codex account in the pool\. Add one with: teamclaude login --codex/);
        return true;
      });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
