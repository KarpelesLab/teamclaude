import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, chmod } from 'node:fs/promises';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { createServer } from 'node:http';
import { defaultBackend, setupEncryption, enableEncryption, disableEncryption, describeEncryption } from '../src/encryption-setup.js';
import { loadConfig } from '../src/config.js';
import { childEnvWithoutProxy } from '../test-helpers/env.js';
import { closedPort } from '../test-helpers/spawn-server.js';

// Each key store is stood in for by a small executable that keeps what it is
// given in a file, so the setup's read-back runs a real process end to end.

const TOOLS = {
  security: `
const fs = require('fs');
const store = process.env.FAKE_STORE;
const items = fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, 'utf8')) : {};
const args = process.argv.slice(2);
const pick = (list, flag) => list[list.indexOf(flag) + 1];
// The word splitting of security -i: a double-quoted word is taken whole, and
// a backslash in it takes the next character literally.
const split = line => {
  const words = []; let word = null; let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) { if (c === '\\\\') word += line[++i]; else if (c === '"') quoted = false; else word += c; }
    else if (c === '"') { quoted = true; word ??= ''; }
    else if (c === ' ') { if (word !== null) { words.push(word); word = null; } }
    else word = (word ?? '') + c;
  }
  if (word !== null) words.push(word);
  return words;
};
if (args[0] === '-i') {
  const words = split(fs.readFileSync(0, 'utf8').trim());
  const id = pick(words, '-a') + '/' + pick(words, '-s');
  if (items[id]) process.exit(45);
  items[id] = pick(words, '-w');
  fs.writeFileSync(store, JSON.stringify(items));
} else if (args[0] === 'delete-generic-password') {
  delete items[pick(args, '-a') + '/' + pick(args, '-s')];
  fs.writeFileSync(store, JSON.stringify(items));
} else if (args[0] === 'find-generic-password') {
  const value = items[pick(args, '-a') + '/' + pick(args, '-s')];
  if (value === undefined) process.exit(44);
  if (args.includes('-w')) process.stdout.write(value + '\\n');
}`,
  'systemd-creds': `
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('systemd ' + process.env.FAKE_SYSTEMD + ' (fake)\\n'); process.exit(0); }
if (args.includes('encrypt')) fs.writeFileSync(args[args.length - 1], 'CRED:' + fs.readFileSync(0, 'utf8'));
else if (args.includes('decrypt')) process.stdout.write(fs.readFileSync(args[args.length - 2], 'utf8').slice(5));`,
  clevis: `
const fs = require('fs');
const args = process.argv.slice(2);
const input = fs.readFileSync(0, 'utf8');
if (args[0] === 'encrypt') process.stdout.write('JWE:' + input);
else if (args[0] === 'decrypt') process.stdout.write(input.slice(4));`,
  'age-plugin-se': `
const fs = require('fs');
const args = process.argv.slice(2);
fs.writeFileSync(args[args.indexOf('-o') + 1], 'AGE-PLUGIN-SE-1FAKE');
process.stdout.write('Public key: ' + (process.env.FAKE_RECIPIENT || 'age1se1fakerecipient') + '\\n');`,
  age: `
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === '--decrypt') { if (!fs.existsSync(args[args.indexOf('-i') + 1])) process.exit(1); process.stdout.write(fs.readFileSync(args[args.length - 1], 'utf8').slice(4)); }
else fs.writeFileSync(args[args.indexOf('-o') + 1], 'AGE:' + fs.readFileSync(0, 'utf8'));`,
};

/**
 * A config file, a directory of stand-in tools, and the hooks setupEncryption
 * takes: `which` finds only the tools named in `present`, and `run` records
 * every argv it is asked to run.
 * @param {{ present?: string[], systemd?: string, config?: any }} [opts]
 */
async function fixture({ present = Object.keys(TOOLS), systemd = '259', config = { accounts: [] }, port = 9, prefix = 'tc "enc\\ setup-' } = {}) {
  // A space, a quote and a backslash in the path: the keychain store names it
  // in a line `security -i` splits into words.
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const bin = join(dir, 'bin');
  const configPath = join(dir, 'teamclaude.json');
  await writeFile(configPath, JSON.stringify({ proxy: { port, apiKey: 'tc-secret' }, ...config }));
  await mkdir(bin);
  for (const [name, source] of Object.entries(TOOLS)) {
    const path = join(bin, name);
    await writeFile(path, `#!${process.execPath}\n${source}\n`);
    await chmod(path, 0o755);
  }
  process.env.FAKE_STORE = join(dir, 'keychain.json');
  process.env.FAKE_SYSTEMD = systemd;
  delete process.env.FAKE_RECIPIENT;
  /** @type {string[][]} */
  const argvs = [];
  return {
    dir, bin, configPath, argvs,
    which: (/** @type {string} */ name) => present.includes(name) ? join(bin, name) : null,
    run: (/** @type {string} */ cmd, /** @type {string[]} */ args, /** @type {string|undefined} */ input) => {
      argvs.push([cmd, ...args]);
      const r = spawnSync(cmd, args, { input, encoding: 'utf8', env: process.env });
      return { code: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || '' };
    },
  };
}

/** The key files each store creates, and an argument its tool gets while it runs. */
const KEY_FILES = /** @type {const} */ ([
  ['systemd-creds', 'linux', 'cred', 'encrypt'],
  ['clevis', 'linux', 'jwe', 'encrypt'],
  ['secure-enclave', 'darwin', 'se', 'keygen'],
  ['secure-enclave', 'darwin', 'age', '-r'],
]);

/** The entries beside the config, but the stand-in keychain's own file. */
const listing = (/** @type {string} */ configPath) => readdirSync(join(configPath, '..')).filter(n => n !== 'keychain.json').sort();

async function withConfigPath(/** @type {string} */ configPath, /** @type {() => Promise<void>} */ fn) {
  const prev = process.env.TEAMCLAUDE_CONFIG;
  process.env.TEAMCLAUDE_CONFIG = configPath;
  try { await fn(); } finally {
    if (prev === undefined) delete process.env.TEAMCLAUDE_CONFIG; else process.env.TEAMCLAUDE_CONFIG = prev;
  }
}

test('the default key store is the hardware one the machine has, then the keychain', async () => {
  const pick = async (/** @type {string} */ platform, /** @type {any} */ opts) => {
    const f = await fixture(opts);
    return defaultBackend({ platform, which: f.which, run: f.run });
  };
  assert.equal(await pick('darwin', {}), 'secure-enclave');
  assert.equal(await pick('darwin', { present: ['security'] }), 'keychain');
  assert.equal(await pick('linux', {}), 'systemd-creds');
  assert.equal(await pick('linux', { systemd: '255' }), 'clevis', 'systemd-creds --user needs 256');
  await assert.rejects(pick('linux', { systemd: '255', present: ['systemd-creds'] }), /clevis/);
  await assert.rejects(pick('win32', {}), /keyCommand/);
});

for (const [backend, platform] of /** @type {const} */ ([['keychain', 'darwin'], ['secure-enclave', 'darwin'], ['systemd-creds', 'linux'], ['clevis', 'linux']])) {
  test(`setup with ${backend} stores a key, reads it back, and turns encryption on`, async () => {
    const f = await fixture();
    await withConfigPath(f.configPath, async () => {
      const result = await setupEncryption({ backend, platform, which: f.which, run: f.run });
      const disk = JSON.parse(await readFile(f.configPath, 'utf8'));
      assert.equal(disk.encryption.enabled, true);
      assert.deepEqual(disk.encryption.keyCommand, result.keyCommand);
      assert.ok(disk.encryption.keyCommand[0].startsWith('/'), 'an absolute executable');
      // The key travels on stdin only: nothing it was given to run carries it.
      for (const argv of f.argvs) assert.ok(!argv.join(' ').includes(result.key), `${argv[0]} got the key on its command line`);
      // A process that reads the config later gets the same key back.
      const { freshKey } = await import('../src/config-secrets.js');
      assert.equal((await freshKey(disk)).toString('base64'), result.key);
      assert.equal((await loadConfig()).proxy.apiKey, 'tc-secret');
      assert.deepEqual(listing(f.configPath).filter(n => n.startsWith('.teamclaude-key-')), [], 'no private directory is left');
    });
  });
}

test('setup refuses a config that already has an encryption section, and stores nothing', async () => {
  const f = await fixture({ config: { encryption: { enabled: false, keyCommand: ['/usr/bin/true'] } } });
  await withConfigPath(f.configPath, async () => {
    const before = await readFile(f.configPath, 'utf8');
    await assert.rejects(setupEncryption({ backend: 'systemd-creds', platform: 'linux', which: f.which, run: f.run }), /already/);
    assert.equal(await readFile(f.configPath, 'utf8'), before);
    assert.ok(!existsSync(f.configPath.replace(/\.json$/, '.key.cred')));
  });
});

test('setup never overwrites a key that is already stored', async () => {
  const f = await fixture();
  await withConfigPath(f.configPath, async () => {
    await writeFile(f.configPath.replace(/\.json$/, '.key.cred'), 'CRED:an older key');
    const before = await readFile(f.configPath, 'utf8');
    await assert.rejects(setupEncryption({ backend: 'systemd-creds', platform: 'linux', which: f.which, run: f.run }), /already exists; it may hold the key of an encrypted config/);
    assert.equal(await readFile(f.configPath.replace(/\.json$/, '.key.cred'), 'utf8'), 'CRED:an older key');
    assert.equal(await readFile(f.configPath, 'utf8'), before);
  });
  const k = await fixture();
  await withConfigPath(k.configPath, async () => {
    await writeFile(process.env.FAKE_STORE ?? '', JSON.stringify({ [`${k.configPath}/teamclaude-config-key`]: 'older' }));
    await assert.rejects(setupEncryption({ backend: 'keychain', platform: 'darwin', which: k.which, run: k.run }), /already/);
    assert.deepEqual(JSON.parse(await readFile(process.env.FAKE_STORE ?? '', 'utf8')), { [`${k.configPath}/teamclaude-config-key`]: 'older' });
  });
});

test('setup leaves the config alone when the stored key does not read back', async () => {
  const f = await fixture();
  await withConfigPath(f.configPath, async () => {
    const before = await readFile(f.configPath, 'utf8');
    // A store that keeps something other than what it was given.
    const broken = (/** @type {string} */ cmd, /** @type {string[]} */ args, /** @type {string|undefined} */ input) => f.run(cmd, args, input && input.replace(/^./, c => (c === 'A' ? 'B' : 'A')));
    await assert.rejects(setupEncryption({ backend: 'clevis', platform: 'linux', which: f.which, run: broken }), /reads back as a different one; nothing was changed$/);
    assert.equal(await readFile(f.configPath, 'utf8'), before);
    assert.ok(!existsSync(f.configPath.replace(/\.json$/, '.key.jwe')), 'the key it stored is removed');
  });
});

test('setup refuses a key store the platform does not have', async () => {
  const f = await fixture({ present: ['security'] });
  await withConfigPath(f.configPath, async () => {
    await assert.rejects(setupEncryption({ backend: 'secure-enclave', platform: 'darwin', which: f.which, run: f.run }), /age/);
    await assert.rejects(setupEncryption({ backend: 'clevis', platform: 'darwin', which: f.which, run: f.run }), /linux/i);
    await assert.rejects(setupEncryption({ backend: 'tpm', platform: 'linux', which: f.which, run: f.run }), /keychain, secure-enclave, systemd-creds, clevis/);
  });
});

test('off turns encryption off and keeps the command that decrypts the file', async () => {
  const keyCommand = ['/usr/bin/env', 'true'];
  const f = await fixture({ config: { encryption: { enabled: true, keyCommand } } });
  await withConfigPath(f.configPath, async () => {
    await disableEncryption({ reload: async () => ({ state: 'absent' }) });
    assert.deepEqual(JSON.parse(await readFile(f.configPath, 'utf8')).encryption, { enabled: false, keyCommand });
  });
  const none = await fixture();
  await withConfigPath(none.configPath, async () => {
    await assert.rejects(disableEncryption({ reload: async () => ({ state: 'absent' }) }), /not set up/);
  });
});

test('the status says whether the file is in the form the setting asks for', () => {
  const sealed = 'enc:v1:AAAA';
  assert.match(describeEncryption({ proxy: { apiKey: 'k' } }).join('\n'), /not set up/);
  assert.match(describeEncryption({ encryption: { enabled: true, keyCommand: ['/x'] }, proxy: { apiKey: sealed } }).join('\n'), /encrypted/);
  assert.match(describeEncryption({ encryption: { enabled: true, keyCommand: ['/x'] }, proxy: { apiKey: 'k' } }).join('\n'), /not yet encrypted; the server converts it on its next start or reload/);
  assert.match(describeEncryption({ encryption: { enabled: false, keyCommand: ['/x'] }, proxy: { apiKey: sealed } }).join('\n'), /not yet decrypted; the server converts it on its next start or reload/);
  assert.match(describeEncryption({ encryption: { enabled: false, keyCommand: ['/x'] }, proxy: { apiKey: 'k' } }).join('\n'), /plaintext/);
});

test('teamclaude encryption sets up, reports and turns off', { skip: process.platform === 'win32' }, async () => {
  const f = await fixture({ port: await closedPort() });
  const cli = (/** @type {string[]} */ args) => spawnSync(process.execPath, [new URL('../src/index.js', import.meta.url).pathname, 'encryption', ...args], {
    encoding: 'utf8',
    env: childEnvWithoutProxy({ TEAMCLAUDE_CONFIG: f.configPath, TEAMCLAUDE_DISABLE_AUTOUPDATE: '1', PATH: `${f.bin}:${process.env.PATH}`, FAKE_STORE: process.env.FAKE_STORE, FAKE_SYSTEMD: '259' }),
  });
  assert.match(cli([]).stdout, /not set up/);
  const missing = spawnSync(process.execPath, [new URL('../src/index.js', import.meta.url).pathname, 'encryption'], { encoding: 'utf8', env: childEnvWithoutProxy({ TEAMCLAUDE_CONFIG: join(f.dir, 'absent.json'), TEAMCLAUDE_DISABLE_AUTOUPDATE: '1' }) });
  assert.match(missing.stdout, /No config at/);
  const setup = cli(['setup']);
  assert.equal(setup.status, 0, setup.stderr);
  assert.match(setup.stdout, /Stored a new key in/);
  // No server is running here, so the file waits for one.
  assert.match(setup.stdout, /Encryption: on[\s\S]*next start or reload/);
  const again = cli(['setup']);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /already has an encryption section/);
  const off = cli(['off']);
  assert.equal(off.status, 0, off.stderr);
  assert.match(off.stdout, /Encryption: off[\s\S]*plaintext/);
  const on = cli(['on']);
  assert.equal(on.status, 0, on.stderr);
  assert.match(on.stdout, /Encryption: on/);
  assert.equal(cli(['bogus']).status, 1);
});

const refused = async () => ({ state: 'refused', reason: 'reload failed; see the proxy log' });

test('setup takes its key and section back when the running server cannot use the key', async () => {
  for (const [backend, platform] of /** @type {const} */ ([['keychain', 'darwin'], ['systemd-creds', 'linux']])) {
    const f = await fixture();
    await withConfigPath(f.configPath, async () => {
      const before = JSON.parse(await readFile(f.configPath, 'utf8'));
      const files = listing(f.configPath);
      await assert.rejects(setupEncryption({ backend, platform, which: f.which, run: f.run, reload: refused }), /encryption stays off and the new key was removed/);
      assert.deepEqual(JSON.parse(await readFile(f.configPath, 'utf8')), before);
      assert.deepEqual(listing(f.configPath), files, 'nothing it stored is left beside the config');
      assert.ok(!existsSync(f.configPath.replace(/\.json$/, '.key.cred')));
      assert.deepEqual(existsSync(process.env.FAKE_STORE ?? '') ? JSON.parse(await readFile(process.env.FAKE_STORE ?? '', 'utf8')) : {}, {});
    });
  }
});

test('setup keeps the key when the server encrypted the file before it failed', async () => {
  const f = await fixture();
  await withConfigPath(f.configPath, async () => {
    // A reload that converted the file and then failed on something else.
    const convertedThenFailed = async () => {
      const disk = JSON.parse(await readFile(f.configPath, 'utf8'));
      disk.proxy.apiKey = 'enc:v1:AAAA';
      await writeFile(f.configPath, JSON.stringify(disk));
      return refused();
    };
    await assert.rejects(setupEncryption({ backend: 'systemd-creds', platform: 'linux', which: f.which, run: f.run, reload: convertedThenFailed }), (/** @type {Error} */ err) => /after it encrypted the file/.test(err.message) && !/nothing was changed/.test(err.message));
    assert.equal(JSON.parse(await readFile(f.configPath, 'utf8')).encryption.enabled, true);
    assert.ok(existsSync(f.configPath.replace(/\.json$/, '.key.cred')), 'the key the file is encrypted under stays');
  });
});

test('the keychain store names a config path with quotes and backslashes exactly, and refuses a newline', async () => {
  const f = await fixture();
  await withConfigPath(f.configPath, async () => {
    const done = await setupEncryption({ backend: 'keychain', platform: 'darwin', which: f.which, run: f.run });
    assert.deepEqual(JSON.parse(await readFile(process.env.FAKE_STORE ?? '', 'utf8')), { [`${f.configPath}/teamclaude-config-key`]: done.key });
  });
  const n = await fixture({ prefix: 'tc-enc\nline-' });
  await withConfigPath(n.configPath, async () => {
    await assert.rejects(setupEncryption({ backend: 'keychain', platform: 'darwin', which: n.which, run: n.run }), /newline/);
    assert.ok(!existsSync(process.env.FAKE_STORE ?? ''));
  });
});

test('a Secure Enclave recipient of the tag type is taken too', async () => {
  const f = await fixture();
  process.env.FAKE_RECIPIENT = 'age1tag1qqfakerecipient';
  await withConfigPath(f.configPath, async () => {
    const done = await setupEncryption({ backend: 'secure-enclave', platform: 'darwin', which: f.which, run: f.run });
    assert.ok(done.keyCommand.includes('--decrypt'));
  });
});

test('on turns encryption back on, and off again when the running server cannot use the key', async () => {
  const keyCommand = ['/usr/bin/env', 'true'];
  const f = await fixture({ config: { encryption: { enabled: false, keyCommand } } });
  await withConfigPath(f.configPath, async () => {
    await assert.rejects(enableEncryption({ reload: refused }), /encryption is off again/);
    assert.equal(JSON.parse(await readFile(f.configPath, 'utf8')).encryption.enabled, false);
    await enableEncryption({ reload: async () => ({ state: 'reloaded' }) });
    assert.equal(JSON.parse(await readFile(f.configPath, 'utf8')).encryption.enabled, true);
  });
});

test('a tool is only an executable file on an absolute PATH entry', async () => {
  const f = await fixture();
  const dirs = await mkdtemp(join(tmpdir(), 'tc-enc-path-'));
  await mkdir(join(dirs, 'clevis'));
  const plain = await mkdtemp(join(tmpdir(), 'tc-enc-path-'));
  await writeFile(join(plain, 'clevis'), 'not executable');
  const prev = process.env.PATH;
  // A directory named clevis, a clevis that is not executable, and the real
  // stand-in behind a relative entry.
  process.env.PATH = [dirs, plain, relative(process.cwd(), f.bin)].join(':');
  try {
    await assert.rejects(async () => defaultBackend({ platform: 'linux', run: f.run }), /clevis needs clevis on PATH/);
  } finally {
    process.env.PATH = prev;
  }
});

test('teamclaude encryption reports a server that refused the reload, and takes the setup back', { skip: process.platform === 'win32' }, async (t) => {
  const server = createServer((req, res) => { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: 'reload failed; see the proxy log' })); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  t.after(() => new Promise(resolve => server.close(() => resolve(undefined))));
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  const f = await fixture({ port });
  // Not spawnSync: the stub answering the child's reload lives in this process.
  const child = spawn(process.execPath, [new URL('../src/index.js', import.meta.url).pathname, 'encryption', 'setup'], {
    env: childEnvWithoutProxy({ TEAMCLAUDE_CONFIG: f.configPath, TEAMCLAUDE_DISABLE_AUTOUPDATE: '1', PATH: `${f.bin}:${process.env.PATH}`, FAKE_STORE: process.env.FAKE_STORE, FAKE_SYSTEMD: '259' }),
  });
  const run = { status: /** @type {number|null} */ (null), stdout: '', stderr: '' };
  child.stdout.on('data', c => { run.stdout += c; });
  child.stderr.on('data', c => { run.stderr += c; });
  run.status = await new Promise(resolve => child.on('exit', resolve));
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, /The running server did not reload: reload failed; see the proxy log/);
  assert.match(run.stderr, /encryption stays off and the new key was removed/);
  assert.equal(JSON.parse(await readFile(f.configPath, 'utf8')).encryption, undefined);
});

/** A reload stub that encrypts the file, as a server that converted it would, then fails. */
const convertsThenRefuses = (/** @type {string} */ configPath) => async () => {
  const disk = JSON.parse(await readFile(configPath, 'utf8'));
  disk.proxy.apiKey = 'enc:v1:AAAA';
  await writeFile(configPath, JSON.stringify(disk));
  return refused();
};

test('setup refuses an encrypted config whose section was removed, before storing anything', async () => {
  const f = await fixture({ config: { accounts: [] } });
  await withConfigPath(f.configPath, async () => {
    const disk = JSON.parse(await readFile(f.configPath, 'utf8'));
    disk.proxy.apiKey = 'enc:v1:AAAA';
    await writeFile(f.configPath, JSON.stringify(disk));
    await assert.rejects(setupEncryption({ backend: 'systemd-creds', platform: 'linux', which: f.which, run: f.run }), /encrypted values but no encryption section/);
    assert.ok(!existsSync(f.configPath.replace(/\.json$/, '.key.cred')));
  });
});

test('setup takes its key back when the config cannot be written after the key was stored', async () => {
  const f = await fixture();
  await withConfigPath(f.configPath, async () => {
    // Another setup writes its own section while this one stores its key.
    const racing = (/** @type {string} */ cmd, /** @type {string[]} */ args, /** @type {string|undefined} */ input) => {
      const r = f.run(cmd, args, input);
      if (args.includes('encrypt')) {
        const disk = JSON.parse(readFileSync(f.configPath, 'utf8'));
        disk.encryption = { enabled: false, keyCommand: ['/usr/bin/env', 'true'] };
        writeFileSync(f.configPath, JSON.stringify(disk));
      }
      return r;
    };
    await assert.rejects(setupEncryption({ backend: 'systemd-creds', platform: 'linux', which: f.which, run: racing }), /meanwhile/);
    assert.ok(!existsSync(f.configPath.replace(/\.json$/, '.key.cred')), 'the key nothing names is removed');
    assert.deepEqual(JSON.parse(await readFile(f.configPath, 'utf8')).encryption, { enabled: false, keyCommand: ['/usr/bin/env', 'true'] });
  });
});

test('setup keeps its key when the section changed while the server refused the reload', async () => {
  const f = await fixture();
  await withConfigPath(f.configPath, async () => {
    const editsSectionThenRefuses = async () => {
      const disk = JSON.parse(await readFile(f.configPath, 'utf8'));
      disk.encryption.enabled = false;
      await writeFile(f.configPath, JSON.stringify(disk));
      return refused();
    };
    await assert.rejects(setupEncryption({ backend: 'systemd-creds', platform: 'linux', which: f.which, run: f.run, reload: editsSectionThenRefuses }), (/** @type {Error} */ err) => /changed meanwhile/.test(err.message) && !/nothing was changed/.test(err.message));
    assert.equal(JSON.parse(await readFile(f.configPath, 'utf8')).encryption.enabled, false);
    assert.ok(existsSync(f.configPath.replace(/\.json$/, '.key.cred')), 'the section still names the key');
  });
});

test('on leaves encryption on, and says so, when the server refused the reload after encrypting the file', async () => {
  const f = await fixture({ config: { encryption: { enabled: false, keyCommand: ['/usr/bin/env', 'true'] } } });
  await withConfigPath(f.configPath, async () => {
    await assert.rejects(enableEncryption({ reload: convertsThenRefuses(f.configPath) }), /after it encrypted the file; encryption stays on/);
    assert.equal(JSON.parse(await readFile(f.configPath, 'utf8')).encryption.enabled, true);
  });
});

test('off reports a refused reload and stays off', async () => {
  const f = await fixture({ config: { encryption: { enabled: true, keyCommand: ['/usr/bin/env', 'true'] } } });
  await withConfigPath(f.configPath, async () => {
    await assert.rejects(disableEncryption({ reload: refused }), /did not reload/);
    assert.equal(JSON.parse(await readFile(f.configPath, 'utf8')).encryption.enabled, false);
  });
});

test('an automatically picked store that fails names another one, when there is one', async () => {
  const k = await fixture({ present: ['security'] });
  await withConfigPath(k.configPath, async () => {
    await writeFile(process.env.FAKE_STORE ?? '', JSON.stringify({ [`${k.configPath}/teamclaude-config-key`]: 'older' }));
    await assert.rejects(setupEncryption({ platform: 'darwin', which: k.which, run: k.run }), (/** @type {Error} */ err) => /already holds/.test(err.message) && !/setup keychain/.test(err.message));
  });
  const se = await fixture();
  await withConfigPath(se.configPath, async () => {
    const brokenAge = (/** @type {string} */ cmd, /** @type {string[]} */ args, /** @type {string|undefined} */ input) => (cmd.endsWith('/age') ? { code: 1, stdout: '', stderr: 'no Secure Enclave' } : se.run(cmd, args, input));
    await assert.rejects(setupEncryption({ platform: 'darwin', which: se.which, run: brokenAge }), /age failed \(exit 1\): no Secure Enclave.*setup keychain/);
    assert.ok(!existsSync(se.configPath.replace(/\.json$/, '.key.se')), 'the identity it made is removed');
  });
});

test('a tool that cannot be started is reported with the reason', async () => {
  const f = await fixture();
  await withConfigPath(f.configPath, async () => {
    await assert.rejects(setupEncryption({ backend: 'clevis', platform: 'linux', which: () => join(f.dir, 'missing', 'clevis') }), /ENOENT/);
  });
});

test('a key file that appears while the store runs is never replaced', async () => {
  // Another setup for the same config wins the race to the key file.
  for (const [backend, platform, ext, trigger] of KEY_FILES) {
    const f = await fixture();
    await withConfigPath(f.configPath, async () => {
      const theirs = f.configPath.replace(/\.json$/, `.key.${ext}`);
      const racing = (/** @type {string} */ cmd, /** @type {string[]} */ args, /** @type {string|undefined} */ input) => {
        if (args.includes(trigger)) writeFileSync(theirs, 'their key');
        return f.run(cmd, args, input);
      };
      await assert.rejects(setupEncryption({ backend, platform, which: f.which, run: racing }), /already exists; it may hold the key of an encrypted config/, `${backend} .${ext}`);
      assert.equal(await readFile(theirs, 'utf8'), 'their key');
      assert.equal(JSON.parse(await readFile(f.configPath, 'utf8')).encryption, undefined);
    });
  }
});

test('setup never overwrites a key file that is already there, for any store', async () => {
  for (const [backend, platform, ext] of KEY_FILES) {
    const f = await fixture();
    await withConfigPath(f.configPath, async () => {
      const existing = f.configPath.replace(/\.json$/, `.key.${ext}`);
      await writeFile(existing, 'an older key');
      const files = listing(f.configPath);
      await assert.rejects(setupEncryption({ backend, platform, which: f.which, run: f.run }), /already exists; it may hold the key of an encrypted config/, `${backend} .${ext}`);
      assert.equal(await readFile(existing, 'utf8'), 'an older key');
      assert.deepEqual(listing(f.configPath), files, `${backend} .${ext}: nothing else is left`);
    });
  }
});

test('on refuses a config with no key command to turn on', async () => {
  for (const config of [{ accounts: [] }, { encryption: { enabled: false }, accounts: [] }]) {
    const f = await fixture({ config });
    await withConfigPath(f.configPath, async () => {
      const before = await readFile(f.configPath, 'utf8');
      await assert.rejects(enableEncryption({ reload: async () => ({ state: 'absent' }) }), /not set up/);
      assert.equal(await readFile(f.configPath, 'utf8'), before);
    });
  }
});

test('a Secure Enclave keygen that prints no recipient leaves nothing behind', async () => {
  const f = await fixture();
  process.env.FAKE_RECIPIENT = 'garbage';
  await withConfigPath(f.configPath, async () => {
    await assert.rejects(setupEncryption({ backend: 'secure-enclave', platform: 'darwin', which: f.which, run: f.run }), /printed no recipient/);
    assert.ok(!existsSync(f.configPath.replace(/\.json$/, '.key.se')));
  });
});

test('a key command that fails when read back is reported as such', async () => {
  const f = await fixture();
  await withConfigPath(f.configPath, async () => {
    // A store that keeps nothing: the command it names then fails.
    const forgetful = (/** @type {string} */ cmd, /** @type {string[]} */ args, /** @type {string|undefined} */ input) => (args.includes('encrypt') ? { code: 0, stdout: '', stderr: '' } : f.run(cmd, args, input));
    await assert.rejects(setupEncryption({ backend: 'clevis', platform: 'linux', which: f.which, run: forgetful }), /reading the key back from .* failed/);
  });
});

test('the hint names another store only when it was picked automatically and the other one is here', async () => {
  const brokenCreds = (/** @type {any} */ f) => (/** @type {string} */ cmd, /** @type {string[]} */ args, /** @type {string|undefined} */ input) => (args.includes('encrypt') && cmd.endsWith('systemd-creds') ? { code: 1, stdout: '', stderr: 'no TPM' } : f.run(cmd, args, input));
  const withClevis = await fixture();
  await withConfigPath(withClevis.configPath, async () => {
    await assert.rejects(setupEncryption({ platform: 'linux', which: withClevis.which, run: brokenCreds(withClevis) }), /systemd-creds encrypt failed \(exit 1\): no TPM.*setup clevis/);
    await assert.rejects(setupEncryption({ backend: 'systemd-creds', platform: 'linux', which: withClevis.which, run: brokenCreds(withClevis) }), (/** @type {Error} */ err) => /systemd-creds encrypt failed \(exit 1\): no TPM/.test(err.message) && !/setup clevis/.test(err.message), 'not when the store was named');
  });
  const noClevis = await fixture({ present: ['systemd-creds'] });
  await withConfigPath(noClevis.configPath, async () => {
    await assert.rejects(setupEncryption({ platform: 'linux', which: noClevis.which, run: brokenCreds(noClevis) }), (/** @type {Error} */ err) => /systemd-creds encrypt failed \(exit 1\): no TPM/.test(err.message) && !/setup clevis/.test(err.message), 'not when the other store is missing');
  });
});

test('a key that cannot be taken back is named in the error', async () => {
  const f = await fixture();
  await withConfigPath(f.configPath, async () => {
    // The keychain refuses the delete, and the key read back is a different one.
    const stuck = (/** @type {string} */ cmd, /** @type {string[]} */ args, /** @type {string|undefined} */ input) => {
      if (args[0] === 'delete-generic-password') return { code: 1, stdout: '', stderr: 'denied' };
      return f.run(cmd, args, input && input.replace(/-w (.)/, (_, c) => `-w ${c === 'A' ? 'B' : 'A'}`));
    };
    await assert.rejects(setupEncryption({ backend: 'keychain', platform: 'darwin', which: f.which, run: stuck }), /could not be removed: .*keychain/);
  });
});

test('a store tool that fails is named with its own error', async () => {
  const failing = (/** @type {any} */ f, /** @type {(args: string[]) => boolean} */ when) => (/** @type {string} */ cmd, /** @type {string[]} */ args, /** @type {string|undefined} */ input) => (when(args) ? { code: 7, stdout: '', stderr: 'boom' } : f.run(cmd, args, input));
  const k = await fixture();
  await withConfigPath(k.configPath, async () => {
    await assert.rejects(setupEncryption({ backend: 'keychain', platform: 'darwin', which: k.which, run: failing(k, a => a[0] === '-i') }), /security add-generic-password failed \(exit 7\): boom/);
  });
  const se = await fixture();
  await withConfigPath(se.configPath, async () => {
    await assert.rejects(setupEncryption({ backend: 'secure-enclave', platform: 'darwin', which: se.which, run: failing(se, a => a[0] === 'keygen') }), /age-plugin-se keygen failed \(exit 7\): boom/);
    assert.ok(!existsSync(se.configPath.replace(/\.json$/, '.key.se')));
  });
});

test('a Secure Enclave key that does not read back is removed, both files of it', async () => {
  const f = await fixture();
  await withConfigPath(f.configPath, async () => {
    const altered = (/** @type {string} */ cmd, /** @type {string[]} */ args, /** @type {string|undefined} */ input) => f.run(cmd, args, input && input.replace(/^./, c => (c === 'A' ? 'B' : 'A')));
    await assert.rejects(setupEncryption({ backend: 'secure-enclave', platform: 'darwin', which: f.which, run: altered }), /reads back as a different one/);
    assert.ok(!existsSync(f.configPath.replace(/\.json$/, '.key.se')));
    assert.ok(!existsSync(f.configPath.replace(/\.json$/, '.key.age')));
  });
});

test('setup on a machine with no config yet writes one with the section', async () => {
  const f = await fixture();
  const fresh = join(f.dir, 'fresh', 'teamclaude.json');
  await withConfigPath(fresh, async () => {
    await setupEncryption({ backend: 'systemd-creds', platform: 'linux', which: f.which, run: f.run });
    assert.equal(JSON.parse(await readFile(fresh, 'utf8')).encryption.enabled, true);
  });
});

test('no hint follows a failure that is not the store\'s', async () => {
  // Picked automatically, clevis here, and the store worked: the failure is
  // another setup's section turning up, which another store would not fix.
  const f = await fixture();
  await withConfigPath(f.configPath, async () => {
    const racing = (/** @type {string} */ cmd, /** @type {string[]} */ args, /** @type {string|undefined} */ input) => {
      const r = f.run(cmd, args, input);
      if (args.includes('encrypt')) {
        const disk = JSON.parse(readFileSync(f.configPath, 'utf8'));
        disk.encryption = { enabled: false, keyCommand: ['/usr/bin/env', 'true'] };
        writeFileSync(f.configPath, JSON.stringify(disk));
      }
      return r;
    };
    await assert.rejects(setupEncryption({ platform: 'linux', which: f.which, run: racing }), (/** @type {Error} */ err) => /gained an encryption section meanwhile/.test(err.message) && !/setup clevis/.test(err.message));
  });
});

test('a refused reload whose key cannot be taken back says so', async () => {
  const f = await fixture();
  await withConfigPath(f.configPath, async () => {
    const stuck = (/** @type {string} */ cmd, /** @type {string[]} */ args, /** @type {string|undefined} */ input) => (args[0] === 'delete-generic-password' ? { code: 1, stdout: '', stderr: 'denied' } : f.run(cmd, args, input));
    await assert.rejects(setupEncryption({ backend: 'keychain', platform: 'darwin', which: f.which, run: stuck, reload: refused }), /encryption stays off and the new key could not be removed: .*keychain/);
    assert.equal(JSON.parse(await readFile(f.configPath, 'utf8')).encryption, undefined);
  });
});
