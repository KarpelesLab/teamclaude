import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { loadConfig, saveConfig, atomicConfigUpdate, loadConfigPersistingIds, loadConfigEnsuringIds } from '../src/config.js';
import { spawnServer, closedPort } from '../test-helpers/spawn-server.js';
import { childEnvWithoutProxy } from '../test-helpers/env.js';

// The key is cached per command for the life of the process, so every test
// mints its own key and therefore its own command.

async function withConfig(raw, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'tc-config-enc-'));
  const path = join(dir, 'config.json');
  await writeFile(path, JSON.stringify(raw));
  const prev = process.env.TEAMCLAUDE_CONFIG;
  process.env.TEAMCLAUDE_CONFIG = path;
  try {
    await fn(path, dir);
  } finally {
    if (prev === undefined) delete process.env.TEAMCLAUDE_CONFIG; else process.env.TEAMCLAUDE_CONFIG = prev;
  }
}

/** argv for a command printing `out`, appending a byte to `counter` first when given. */
function printCommand(out, counter = null) {
  const append = counter ? `require('fs').appendFileSync(process.argv[1],'x');` : '';
  return [process.execPath, '-e', `${append}process.stdout.write(${JSON.stringify(out)})`, ...(counter ? [counter] : [])];
}

const newKeyCommand = () => printCommand(randomBytes(32).toString('base64'));
const failingCommand = (tag = randomBytes(4).toString('hex')) => [process.execPath, '-e', `process.stderr.write('no key here ${tag}'); process.exit(3)`];

const SECRETS = {
  proxyKey: 'tc-proxy-secret',
  clientKey: 'tc-client-secret',
  sxKey: 'sx-secret',
  hfToken: 'hf_tokensecret',
  upstreamProxy: 'http://user:proxy-secret@proxy.example:3128',
  access: 'sk-ant-oat01-access-secret',
  refresh: 'sk-ant-ort01-refresh-secret',
  routing: 'socks5h://user:routing-secret@socks.example:1080',
  apiKey: 'sk-ant-api03-key-secret',
  adminKey: 'sk-ant-admin01-admin-secret',
};

function plainConfig(encryption) {
  return {
    ...(encryption ? { encryption } : {}),
    proxy: { port: 3456, apiKey: SECRETS.proxyKey, clientKeys: [{ name: 'laptop', key: SECRETS.clientKey }] },
    sx: { apiKey: SECRETS.sxKey, mode: 'always' },
    localAI: { enabled: false, hfToken: SECRETS.hfToken },
    upstreamProxy: SECRETS.upstreamProxy,
    accounts: [
      { id: 'a', name: 'oauth', type: 'oauth', accessToken: SECRETS.access, refreshToken: SECRETS.refresh, expiresAt: 1, routing: SECRETS.routing },
      { id: 'b', name: 'key', type: 'apikey', apiKey: SECRETS.apiKey, routing: 'http://plain.example:3128', credit: { amount: 200, currency: 'USD', adminKey: SECRETS.adminKey } },
    ],
  };
}

/** Every credential slot of a parsed config file, by path. */
const slotsOf = (/** @type {any} */ c) => ({
  'proxy.apiKey': c.proxy.apiKey,
  'proxy.clientKeys[0].key': c.proxy.clientKeys[0].key,
  'sx.apiKey': c.sx.apiKey,
  'localAI.hfToken': c.localAI.hfToken,
  'upstreamProxy': c.upstreamProxy,
  'accounts[0].accessToken': c.accounts[0].accessToken,
  'accounts[0].refreshToken': c.accounts[0].refreshToken,
  'accounts[0].routing': c.accounts[0].routing,
  'accounts[1].apiKey': c.accounts[1].apiKey,
  'accounts[1].credit.adminKey': c.accounts[1].credit.adminKey,
});

const onDisk = async (/** @type {string} */ path) => JSON.parse(await readFile(path, 'utf8'));

/** accounts[0].refreshToken as a new process, holding no key yet, reads it from `path`. */
function refreshTokenInFreshProcess(/** @type {string} */ path) {
  const configModule = new URL('../src/config.js', import.meta.url).href;
  const script = `const { loadConfig } = await import(${JSON.stringify(configModule)}); process.stdout.write((await loadConfig()).accounts[0].refreshToken);`;
  return execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, TEAMCLAUDE_CONFIG: path }, encoding: 'utf8' });
}
const convert = () => loadConfigEnsuringIds({ convertSecrets: true });

function assertAllSealed(/** @type {any} */ disk) {
  for (const [slot, value] of Object.entries(slotsOf(disk))) assert.match(value, /^enc:v1:/, slot);
}

test('a converting load encrypts every credential on disk and hands them out in plaintext', async () => {
  await withConfig(plainConfig({ keyCommand: newKeyCommand(), enabled: true }), async (path) => {
    const loaded = await convert();
    assert.deepEqual(slotsOf(loaded), slotsOf(plainConfig(null)));
    const text = await readFile(path, 'utf8');
    for (const secret of Object.values(SECRETS)) assert.ok(!text.includes(secret), `${secret} is not on disk`);
    const disk = await onDisk(path);
    assertAllSealed(disk);
    assert.equal(disk.accounts[1].routing, 'http://plain.example:3128', 'a proxy URL without credentials stays readable');
    assert.equal(disk.accounts[0].name, 'oauth', 'non-secret fields stay readable');
    assert.deepEqual(slotsOf(await loadConfig()), slotsOf(plainConfig(null)));
  });
});

test('writes outside a converting load keep a plaintext file in plaintext, and never run the key command', async () => {
  // The CLI turning encryption on would otherwise leave a running server,
  // whose environment may not run the command, unable to save rotated tokens.
  await withConfig(plainConfig({ keyCommand: failingCommand(), enabled: true }), async (path) => {
    await atomicConfigUpdate(c => { c.accounts[0].refreshToken = 'rotated'; });
    await saveConfig(await loadConfig());
    await loadConfigEnsuringIds();
    const disk = await onDisk(path);
    assert.equal(disk.accounts[0].refreshToken, 'rotated');
    assert.equal(disk.proxy.apiKey, SECRETS.proxyKey);
  });
});

test('writes into an encrypted file encrypt, a newly added credential included, and leave the caller in plaintext', async () => {
  await withConfig(plainConfig({ keyCommand: newKeyCommand(), enabled: true }), async (path) => {
    await convert();
    const updated = await atomicConfigUpdate(c => { c.accounts.push({ id: 'c', name: 'new', type: 'apikey', apiKey: 'sk-ant-api03-new-secret' }); });
    assert.equal(updated.accounts[2].apiKey, 'sk-ant-api03-new-secret');
    const config = await loadConfig();
    await saveConfig(config);
    assert.equal(config.accounts[0].refreshToken, SECRETS.refresh, 'saveConfig encrypts a copy');
    const disk = await onDisk(path);
    assertAllSealed(disk);
    assert.match(disk.accounts[2].apiKey, /^enc:v1:/);
  });
});

test('a converting load with enabled false decrypts the file back to plaintext', async () => {
  await withConfig(plainConfig({ keyCommand: newKeyCommand(), enabled: true }), async (path) => {
    await convert();
    const disk = await onDisk(path);
    disk.encryption.enabled = false;
    await writeFile(path, JSON.stringify(disk));
    // An ordinary write keeps the encrypted form; only the server converts.
    await atomicConfigUpdate(() => {});
    assertAllSealed(await onDisk(path));
    await loadConfigPersistingIds({ convertSecrets: true });
    assert.deepEqual(slotsOf(await onDisk(path)), slotsOf(plainConfig(null)));
  });
});

test('a file already in the configured form is not rewritten', async () => {
  await withConfig(plainConfig({ keyCommand: newKeyCommand(), enabled: true }), async (path) => {
    await convert();
    const before = await readFile(path, 'utf8');
    await convert();
    await loadConfigPersistingIds({ convertSecrets: true });
    assert.equal(await readFile(path, 'utf8'), before);
  });
});

test('only a literal true turns encryption on', async () => {
  await withConfig(plainConfig({ keyCommand: newKeyCommand(), enabled: 'true' }), async (path) => {
    const before = await readFile(path, 'utf8');
    await convert();
    assert.equal(await readFile(path, 'utf8'), before, 'a plaintext file stays as it is');
    const disk = await onDisk(path);
    disk.encryption.enabled = true;
    await writeFile(path, JSON.stringify(disk));
    await convert();
    const sealed = await onDisk(path);
    sealed.encryption.enabled = 'true';
    await writeFile(path, JSON.stringify(sealed));
    await convert();
    assert.deepEqual(slotsOf(await onDisk(path)), slotsOf(plainConfig(null)), 'an encrypted file is decrypted');
  });
});

test('enabled without a key command refuses the conversion and leaves the file as it was', async () => {
  await withConfig(plainConfig({ enabled: true }), async (path) => {
    const before = await readFile(path, 'utf8');
    await assert.rejects(convert(), /encryption\.keyCommand is not set/);
    assert.equal(await readFile(path, 'utf8'), before);
  });
});

test('an encrypted file with no key command is refused, naming the setting', async () => {
  await withConfig(plainConfig({ keyCommand: newKeyCommand(), enabled: true }), async (path) => {
    await convert();
    const disk = await onDisk(path);
    delete disk.encryption;
    await writeFile(path, JSON.stringify(disk));
    await assert.rejects(loadConfig(), /encrypted values \(proxy\.apiKey\), but encryption\.keyCommand is not set/);
  });
});

test('a value encrypted under another key is refused, naming the field', async () => {
  await withConfig(plainConfig({ keyCommand: newKeyCommand(), enabled: true }), async (path) => {
    await convert();
    const disk = await onDisk(path);
    disk.encryption.keyCommand = newKeyCommand();
    await writeFile(path, JSON.stringify(disk));
    await assert.rejects(loadConfig(), /proxy\.apiKey/);
  });
});

test('a key command that is not an argv with an absolute path is refused', async () => {
  for (const keyCommand of [`${process.execPath} -e 1`, ['node', '-e', '1'], [], [process.execPath, 1]]) {
    await withConfig(plainConfig({ keyCommand, enabled: true }), async () => {
      await assert.rejects(convert(), /absolute path/, JSON.stringify(keyCommand));
    });
  }
});

test('a key command that fails reports its stderr, and one that prints anything but a 32-byte base64 key is refused', async () => {
  const tag = randomBytes(4).toString('hex');
  await withConfig(plainConfig({ keyCommand: failingCommand(tag), enabled: true }), async () => {
    await assert.rejects(convert(), new RegExp(`encryption\\.keyCommand failed.*no key here ${tag}`));
  });
  // 0xfb bytes encode to `+` and `/`, so the base64url form differs from base64.
  for (const out of [randomBytes(16).toString('base64'), randomBytes(32).toString('hex'), Buffer.alloc(32, 0xfb).toString('base64url')]) {
    await withConfig(plainConfig({ keyCommand: printCommand(out), enabled: true }), async () => {
      await assert.rejects(convert(), /32-byte/);
    });
  }
});

test('the key command runs once per process, however many reads and writes follow a conversion', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tc-config-enc-counter-'));
  const counter = join(dir, 'runs');
  await withConfig(plainConfig({ keyCommand: printCommand(randomBytes(32).toString('base64'), counter), enabled: true }), async () => {
    await convert();
    assert.equal(await readFile(counter, 'utf8'), 'xx', 'a conversion asks twice');
    await loadConfig();
    await atomicConfigUpdate(c => { c.accounts[0].refreshToken = 'rotated'; });
    assert.equal((await loadConfig()).accounts[0].refreshToken, 'rotated');
    assert.equal(await readFile(counter, 'utf8'), 'xx', 'and nothing after it does');
  });
});

test('the server encrypts the file when it starts, and a reload with enabled false decrypts it', async (t) => {
  // Nothing here sends a request upstream; a closed port makes sure of it.
  const deadPort = await closedPort();
  const keyCommand = newKeyCommand();
  const server = await spawnServer({
    signal: t.signal,
    config: () => ({
      encryption: { enabled: true, keyCommand },
      proxy: { apiKey: 'tc-test-proxy-secret' },
      upstream: `http://127.0.0.1:${deadPort}`,
      upstreamProxy: false,
      accounts: [{ id: 'a', name: 'a', type: 'apikey', apiKey: 'sk-test-account-secret' }],
    }),
  });
  try {
    const disk = await onDisk(server.configPath);
    assert.match(disk.proxy.apiKey, /^enc:v1:/);
    assert.match(disk.accounts[0].apiKey, /^enc:v1:/);
    disk.encryption.enabled = false;
    await writeFile(server.configPath, JSON.stringify(disk));
    const res = await fetch(`http://127.0.0.1:${server.port}/teamclaude/reload`, { method: 'POST', headers: { 'x-api-key': 'tc-test-proxy-secret' } });
    assert.equal(res.status, 200, await res.text());
    const after = await onDisk(server.configPath);
    assert.equal(after.proxy.apiKey, 'tc-test-proxy-secret');
    assert.equal(after.accounts[0].apiKey, 'sk-test-account-secret');
  } finally {
    await server.stop();
  }
});

test('a write that only adds ids keeps an encrypted file encrypted', async () => {
  await withConfig(plainConfig({ keyCommand: newKeyCommand(), enabled: true }), async (path) => {
    await convert();
    const disk = await onDisk(path);
    delete disk.accounts[1].id;
    await writeFile(path, JSON.stringify(disk));
    await loadConfigEnsuringIds();
    const after = await onDisk(path);
    assert.ok(after.accounts[1].id, 'the id is written');
    assertAllSealed(after);
  });
});

test('a write that only adds ids keeps a plaintext file in plaintext, without running the key command', async () => {
  const raw = plainConfig({ keyCommand: failingCommand(), enabled: true });
  delete raw.accounts[1].id;
  await withConfig(raw, async (path) => {
    await loadConfigEnsuringIds();
    const after = await onDisk(path);
    assert.ok(after.accounts[1].id, 'the id is written');
    assert.deepEqual(slotsOf(after), slotsOf(plainConfig(null)));
  });
});

test('a converting load reads the key afresh, so a key replaced while the file was plaintext takes effect on reload', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tc-config-enc-rotate-'));
  const keyFile = join(dir, 'key');
  await writeFile(keyFile, randomBytes(32).toString('base64'));
  const keyCommand = [process.execPath, '-e', `process.stdout.write(require('fs').readFileSync(process.argv[1]))`, keyFile];
  await withConfig(plainConfig({ keyCommand, enabled: true }), async (path) => {
    const setEnabled = async (/** @type {boolean} */ enabled) => {
      const disk = await onDisk(path);
      disk.encryption.enabled = enabled;
      await writeFile(path, JSON.stringify(disk));
    };
    await convert();
    await setEnabled(false);
    await convert();
    await writeFile(keyFile, randomBytes(32).toString('base64'));
    await setEnabled(true);
    await convert();
    // This process holds the new key from now on, so its token saves go on.
    await atomicConfigUpdate(c => { c.accounts[0].accessToken = 'renewed'; });
    assert.equal((await loadConfig()).accounts[0].accessToken, 'renewed');
    // A fresh process knows only the new key.
    assert.equal(refreshTokenInFreshProcess(path), SECRETS.refresh);
  });
});

/**
 * Run the CLI with `args` against the config `build(port)` makes, where `port`
 * is a proxy that records the host of each CONNECT and refuses it. The
 * config points every Anthropic request at it, so nothing leaves the machine.
 * @param {import('node:test').TestContext} t
 * @param {(port: number) => any} build
 * @param {string[]} args
 */
async function runCliCountingConnections(t, build, args) {
  let connections = 0;
  /** @type {string[]} */
  const targets = [];
  const listener = createServer(socket => {
    connections++;
    socket.on('error', () => {});
    socket.once('data', chunk => { targets.push(String(chunk).split(' ')[1] ?? ''); socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
  });
  await new Promise(resolve => listener.listen(0, '127.0.0.1', () => resolve(undefined)));
  t.after(() => new Promise(resolve => listener.close(() => resolve(undefined))));
  const port = /** @type {import('node:net').AddressInfo} */ (listener.address()).port;
  let result;
  await withConfig(build(port), async (path) => {
    const before = await readFile(path, 'utf8');
    const cli = new URL('../src/index.js', import.meta.url).pathname;
    const child = spawn(process.execPath, [cli, ...args], {
      // NO_PROXY cleared: `*` would send the requests past the recording proxy.
      env: childEnvWithoutProxy({ TEAMCLAUDE_CONFIG: path, TEAMCLAUDE_DISABLE_AUTOUPDATE: '1', NO_PROXY: '', no_proxy: '' }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', c => { output += c; });
    child.stderr.on('data', c => { output += c; });
    const code = await new Promise(resolve => child.on('exit', resolve));
    result = { code, output, connections, targets, unchanged: await readFile(path, 'utf8') === before };
  });
  return /** @type {{ code: number, output: string, connections: number, targets: string[], unchanged: boolean }} */ (result);
}

test('accounts runs the key command before it renews a token, and stops there when the command fails', async (t) => {
  const tag = randomBytes(4).toString('hex');
  const proxyPort = await closedPort();
  const run = await runCliCountingConnections(t, (port) => ({
    encryption: { enabled: true, keyCommand: failingCommand(tag) },
    proxy: { port: proxyPort, apiKey: SECRETS.proxyKey },
    upstreamProxy: `http://127.0.0.1:${port}`,
    accounts: [{ id: 'a', name: 'oauth', type: 'oauth', accessToken: SECRETS.access, refreshToken: SECRETS.refresh, expiresAt: 1, routing: `http://127.0.0.1:${port}` }],
  }), ['accounts']);
  assert.notEqual(run.code, 0, run.output);
  assert.match(run.output, new RegExp(`no key here ${tag}`));
  assert.equal(run.connections, 0, 'no token went out');
  assert.ok(run.unchanged, 'the config is untouched');
});

test('import runs the key command before it renews the imported token, and renews nothing when the command fails', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tc-config-enc-import-'));
  const ran = join(dir, 'ran');
  const proxyPort = await closedPort();
  const creds = JSON.stringify({ accessToken: 'sk-ant-oat01-imported', refreshToken: 'sk-ant-ort01-imported', expiresAt: 1 });
  const run = await runCliCountingConnections(t, (port) => ({
    encryption: { enabled: true, keyCommand: [process.execPath, '-e', `require('fs').appendFileSync(process.argv[1], 'x'); process.exit(3)`, ran] },
    proxy: { port: proxyPort, apiKey: SECRETS.proxyKey },
    upstreamProxy: `http://127.0.0.1:${port}`,
    accounts: [],
  }), ['import', '--name', 'imported', '--json', creds]);
  assert.equal(await readFile(ran, 'utf8').catch(() => ''), 'x', `the key command ran: ${run.output}`);
  assert.ok(run.targets.length > 0, `the profile read went through the recording proxy: ${run.output}`);
  assert.ok(!run.targets.some(host => host.startsWith('platform.claude.com')), `no renewal was sent: ${JSON.stringify(run.targets)}`);
  // The profile read with the token as it was may go out; it retires nothing.
  assert.ok(run.targets.every(host => host.startsWith('api.anthropic.com')), JSON.stringify(run.targets));
});

test('the key command sees end of input on stdin', async () => {
  // Echoes stdin: with stdin left open it would wait out the timeout.
  const keyCommand = [process.execPath, '-e', 'process.stdin.pipe(process.stdout)'];
  await withConfig(plainConfig({ keyCommand, enabled: true }), async () => {
    await assert.rejects(convert(), /32-byte/);
  });
});

test('a key command that failed is asked again next time', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tc-config-enc-retry-'));
  const keyFile = join(dir, 'key');
  const key = randomBytes(32).toString('base64');
  await writeFile(keyFile, key);
  const keyCommand = [process.execPath, '-e', `process.stdout.write(require('fs').readFileSync(process.argv[1]))`, keyFile];
  await withConfig(plainConfig({ keyCommand, enabled: true }), async (path) => {
    await convert();
    // A process holding no key yet (a different argv is a different cache
    // entry) reads the encrypted file while the key is out of reach, as with a
    // locked keychain, and again once it is back.
    const disk = await onDisk(path);
    disk.encryption.keyCommand = [...keyCommand, 'cold'];
    await writeFile(path, JSON.stringify(disk));
    await rm(keyFile);
    await assert.rejects(loadConfig(), /encryption\.keyCommand failed/);
    await writeFile(keyFile, key);
    assert.equal((await loadConfig()).accounts[0].refreshToken, SECRETS.refresh);
  });
});

test('the key command never runs while the config lock is held', async () => {
  // A writer in another process gives up on the lock after 2 s and writes
  // without it, so a slow key command under the lock loses that write.
  const dir = await mkdtemp(join(tmpdir(), 'tc-config-enc-lock-'));
  const keyFile = join(dir, 'key');
  const marks = join(dir, 'marks');
  await writeFile(keyFile, randomBytes(32).toString('base64'));
  await withConfig(plainConfig(null), async (path) => {
    // Each step names a new argv, so the process holds no key for it yet.
    const commandFor = (/** @type {string} */ step) => [process.execPath, '-e',
      `const fs = require('fs'); fs.appendFileSync(process.argv[2], fs.existsSync(process.argv[3]) ? 'L' : '-'); process.stdout.write(fs.readFileSync(process.argv[1]));`,
      keyFile, marks, `${path}.lock`, step];
    const setCommand = async (/** @type {string} */ step, /** @type {(disk: any) => void} */ edit = () => {}) => {
      const disk = await onDisk(path);
      disk.encryption = { enabled: true, keyCommand: commandFor(step) };
      edit(disk);
      await writeFile(path, JSON.stringify(disk));
    };
    await setCommand('convert');
    await loadConfigPersistingIds({ convertSecrets: true });
    await setCommand('ids', disk => { delete disk.accounts[1].id; });
    await loadConfigEnsuringIds();
    await setCommand('update');
    await atomicConfigUpdate(c => { c.accounts[0].refreshToken = 'rotated'; });
    // A credential added by hand in plaintext: the conversion decrypts the rest.
    await setCommand('mixed', disk => { disk.sx.apiKey = 'sx-added-by-hand'; });
    await loadConfigPersistingIds({ convertSecrets: true });
    assertAllSealed(await onDisk(path));
    // A conversion asks twice (see the next test), every other step once.
    assert.equal(await readFile(marks, 'utf8'), '------', 'none under the lock');
  });
});

test('a conversion whose key command fails keeps the key the process holds, so token saves go on', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tc-config-enc-keep-'));
  const keyFile = join(dir, 'key');
  const key = randomBytes(32).toString('base64');
  await writeFile(keyFile, key);
  const keyCommand = [process.execPath, '-e', `process.stdout.write(require('fs').readFileSync(process.argv[1]))`, keyFile];
  await withConfig(plainConfig({ keyCommand, enabled: true }), async (path) => {
    await convert();
    // The key goes out of reach, and a credential added by hand in plaintext
    // makes a conversion due on the next reload.
    await rm(keyFile);
    const disk = await onDisk(path);
    disk.sx.apiKey = 'sx-added-by-hand';
    await writeFile(path, JSON.stringify(disk));
    await assert.rejects(loadConfigPersistingIds({ convertSecrets: true }), /encryption\.keyCommand failed/);
    await atomicConfigUpdate(c => { c.accounts[0].refreshToken = 'rotated'; });
    const after = await loadConfig();
    assert.equal(after.accounts[0].refreshToken, 'rotated');
    assert.equal(after.sx.apiKey, 'sx-added-by-hand');
  });
});

test('a conversion decrypts with the key the process holds and encrypts with the one the command prints now', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tc-config-enc-mixed-'));
  const keyFile = join(dir, 'key');
  await writeFile(keyFile, randomBytes(32).toString('base64'));
  const keyCommand = [process.execPath, '-e', `process.stdout.write(require('fs').readFileSync(process.argv[1]))`, keyFile];
  await withConfig(plainConfig({ keyCommand, enabled: true }), async (path) => {
    await convert();
    // The key replaced behind the same command, and a credential added by hand
    // in plaintext: the file holds values under the old key and one in the clear.
    await writeFile(keyFile, randomBytes(32).toString('base64'));
    const disk = await onDisk(path);
    disk.sx.apiKey = 'sx-added-by-hand';
    await writeFile(path, JSON.stringify(disk));
    await convert();
    assertAllSealed(await onDisk(path));
    await atomicConfigUpdate(c => { c.accounts[0].accessToken = 'renewed'; });
    assert.equal((await loadConfig()).sx.apiKey, 'sx-added-by-hand');
    assert.equal(refreshTokenInFreshProcess(path), SECRETS.refresh);
  });
});

test('a key command that prints a different key each time is refused before anything is encrypted', async () => {
  // `openssl rand -base64 32` pasted into keyCommand instead of into the setup:
  // a file encrypted under it could never be read again.
  const keyCommand = [process.execPath, '-e', `process.stdout.write(require('crypto').randomBytes(32).toString('base64'))`];
  await withConfig(plainConfig({ keyCommand, enabled: true }), async (path) => {
    const before = await readFile(path, 'utf8');
    await assert.rejects(convert(), /different key/);
    assert.equal(await readFile(path, 'utf8'), before);
  });
});

/**
 * argv for a key command that prints the key in `keyFile` and appends
 * `<L or ->step;` to `marks`, `L` when this process holds the config lock at
 * `lockPath` (the other process's lock carries `other`). The key is read before
 * the mark is written, so a test that waits for the mark may replace the key.
 * @param {string} keyFile @param {string} marks @param {string} lockPath @param {string} step
 */
const markingCommand = (keyFile, marks, lockPath, step) => [process.execPath, '-e',
  `const fs = require('fs'); const key = fs.readFileSync(process.argv[1]); let held = false; try { held = !JSON.parse(fs.readFileSync(process.argv[3], 'utf8')).other; } catch {} fs.appendFileSync(process.argv[2], (held ? 'L' : '-') + process.argv[4] + ';'); process.stdout.write(key);`,
  keyFile, marks, lockPath, step];

/**
 * Start `op` while another process holds the config lock at `path`; once
 * `marks` shows `mark` (the key command `op` ran before the lock), apply
 * `change` to the file, then let go of the lock and wait for `op`.
 * @template T
 * @param {string} path @param {string} marks @param {string} mark
 * @param {() => Promise<T>} op @param {() => Promise<void>} change
 * @returns {Promise<T>}
 */
async function whileWaitingForLock(path, marks, mark, op, change) {
  const lockPath = `${path}.lock`;
  const prevWait = process.env.TEAMCLAUDE_CONFIG_LOCK_WAIT_MS;
  process.env.TEAMCLAUDE_CONFIG_LOCK_WAIT_MS = '600000';
  const marked = async () => (await readFile(marks, 'utf8').catch(() => '')).includes(mark);
  try {
    await writeFile(lockPath, JSON.stringify({ pid: process.pid, at: Date.now(), other: true }));
    const running = op();
    let settled = false;
    running.then(() => { settled = true; }, () => { settled = true; });
    while (!settled && !(await marked())) await new Promise(resolve => setImmediate(resolve));
    // An `op` that ended before its mark answers for itself.
    if (await marked()) await change();
    await rm(lockPath, { force: true });
    return await running;
  } finally {
    await rm(lockPath, { force: true });
    if (prevWait === undefined) delete process.env.TEAMCLAUDE_CONFIG_LOCK_WAIT_MS; else process.env.TEAMCLAUDE_CONFIG_LOCK_WAIT_MS = prevWait;
  }
}

/** A scratch directory with a fresh key in `key` and an empty `marks` log. */
async function keyDir() {
  const dir = await mkdtemp(join(tmpdir(), 'tc-config-enc-race-'));
  const keyFile = join(dir, 'key');
  await writeFile(keyFile, randomBytes(32).toString('base64'));
  return { dir, keyFile, marks: join(dir, 'marks') };
}

test('a file encrypted under a key the process does not hold, while it waited for the lock, gets the key outside the lock', async () => {
  // The server converts the file between this process's unlocked look at it
  // and its turn at the lock; the look decided which key to fetch.
  const { keyFile, marks } = await keyDir();
  await withConfig(plainConfig(null), async (path) => {
    const commandFor = (/** @type {string} */ step) => markingCommand(keyFile, marks, `${path}.lock`, step);
    const setCommand = async (/** @type {string} */ step) => {
      const disk = await onDisk(path);
      disk.encryption = { enabled: true, keyCommand: commandFor(step) };
      await writeFile(path, JSON.stringify(disk));
    };
    await setCommand('setup');
    await convert();
    await setCommand('before');
    await whileWaitingForLock(path, marks, 'before;',
      () => atomicConfigUpdate(c => { c.accounts[0].refreshToken = 'rotated'; }),
      () => setCommand('after'));
    assert.equal(await readFile(marks, 'utf8'), '-setup;-setup;-before;-after;');
    assert.equal((await loadConfig()).accounts[0].refreshToken, 'rotated');
    assertAllSealed(await onDisk(path));
  });
});

test('a conversion that became due while waiting for the lock encrypts under the key the command prints now, not the one held', async () => {
  // Turning encryption back on after a key change, while the reload waits:
  // the key this process holds is the old one.
  const { keyFile, marks } = await keyDir();
  await withConfig(plainConfig(null), async (path) => {
    const keyCommand = markingCommand(keyFile, marks, `${path}.lock`, 'k');
    const disk = await onDisk(path);
    disk.encryption = { enabled: true, keyCommand };
    await writeFile(path, JSON.stringify(disk));
    await convert();
    // The unlocked look finds the file encrypted, as it is, and fetches nothing new.
    const sealedCopy = await readFile(path, 'utf8');
    await writeFile(marks, '');
    const coldCommand = [...keyCommand, 'cold'];
    await whileWaitingForLock(path, marks, 'k;',
      async () => {
        // A process holding no key yet looks first, so the look runs the command.
        const cold = JSON.parse(sealedCopy);
        cold.encryption.keyCommand = coldCommand;
        await writeFile(path, JSON.stringify(cold));
        return loadConfigPersistingIds({ convertSecrets: true });
      },
      async () => {
        // Meanwhile the key is replaced and the file turned back to plaintext
        // with encryption on: a conversion is due, and the held key is stale.
        await writeFile(keyFile, randomBytes(32).toString('base64'));
        await writeFile(path, JSON.stringify(plainConfig({ enabled: true, keyCommand: coldCommand })));
      });
    assertAllSealed(await onDisk(path));
    assert.equal(refreshTokenInFreshProcess(path), SECRETS.refresh);
  });
});

test('a conversion whose command changed while waiting for the lock encrypts under the new command\'s key', async () => {
  const first = await keyDir();
  const second = await keyDir();
  await withConfig(plainConfig(null), async (path) => {
    const before = markingCommand(first.keyFile, first.marks, `${path}.lock`, 'a');
    const after = markingCommand(second.keyFile, second.marks, `${path}.lock`, 'b');
    const disk = await onDisk(path);
    disk.encryption = { enabled: true, keyCommand: before };
    await writeFile(path, JSON.stringify(disk));
    await whileWaitingForLock(path, first.marks, 'a;',
      () => loadConfigPersistingIds({ convertSecrets: true }),
      async () => {
        const changed = await onDisk(path);
        changed.encryption.keyCommand = after;
        await writeFile(path, JSON.stringify(changed));
      });
    assertAllSealed(await onDisk(path));
    assert.equal(refreshTokenInFreshProcess(path), SECRETS.refresh);
  });
});

test('atomicConfigUpdate runs its updater once, even when the file comes to need a key while it runs', async () => {
  // A writer that ignores the lock encrypts the file under a command this
  // process holds no key for, between the locked read and the write.
  const { keyFile, marks } = await keyDir();
  await withConfig(plainConfig(null), async (path) => {
    const holdingCommand = markingCommand(keyFile, marks, `${path}.lock`, 'held');
    const coldCommand = markingCommand(keyFile, marks, `${path}.lock`, 'cold');
    const disk = await onDisk(path);
    disk.encryption = { enabled: true, keyCommand: holdingCommand };
    await writeFile(path, JSON.stringify(disk));
    await convert();
    const sealedUnderCold = { ...(await onDisk(path)), encryption: { enabled: true, keyCommand: coldCommand } };
    await writeFile(path, JSON.stringify(plainConfig({ enabled: true, keyCommand: coldCommand })));
    let runs = 0;
    await atomicConfigUpdate(async c => {
      runs++;
      if (runs === 1) await writeFile(path, JSON.stringify(sealedUnderCold));
      c.accounts[0].refreshToken = 'rotated';
    });
    assert.equal(runs, 1);
  });
});
