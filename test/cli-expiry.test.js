import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Same shape as cli-distribute.test.js: the real CLI against a throwaway
// TEAMCLAUDE_CONFIG, on a port nothing listens on so the post-write reload
// notification is a no-op.

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));

async function writeConfig(expiryRouting) {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-expiry-'));
  const path = join(dir, 'config.json');
  /** @type {Record<string, any>} */
  const config = {
    proxy: { port: 3, apiKey: 'tc-test' },
    upstream: 'https://api.anthropic.com',
    upstreamProxy: false,
    accounts: [{ name: 'a@example.com', type: 'apikey', apiKey: 'k1' }],
  };
  if (expiryRouting !== undefined) config.expiryRouting = expiryRouting;
  await writeFile(path, JSON.stringify(config));
  return path;
}

function runCli(configPath, cliArgs) {
  const child = spawn(process.execPath, [cliPath, ...cliArgs], {
    env: { ...process.env, TEAMCLAUDE_CONFIG: configPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', c => { stdout += c; });
  child.stderr.on('data', c => { stderr += c; });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('CLI did not exit')); }, 10_000);
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('exit', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

async function readExpiry(configPath) {
  return JSON.parse(await readFile(configPath, 'utf8')).expiryRouting;
}

test('expiry with no argument reports the setting as the router resolves it', async () => {
  const configPath = await writeConfig();
  const res = await runCli(configPath, ['expiry']);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /Expiry routing: off \(tolerance 1\.5, preempt on, reclaim off\)/);
  assert.doesNotMatch(res.stdout + res.stderr, /ReferenceError/);
});

test('expiry on writes the setting, with its tuning', async () => {
  const configPath = await writeConfig();
  const res = await runCli(configPath, ['expiry', 'on', '--tolerance', '3', '--reclaim-hours=24', '--no-preempt']);
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(await readExpiry(configPath), { enabled: true, tolerance: 3, reclaimHours: 24, preempt: false });
  assert.match(res.stdout, /Expiry routing: on \(tolerance 3, preempt off, reclaim within 24h\)/);

  const read = await runCli(configPath, ['expiry']);
  assert.equal(read.code, 0, read.stderr);
  assert.match(read.stdout, /Expiry routing: on \(tolerance 3, preempt off, reclaim within 24h\)/);
});

test('expiry off keeps the tuning and the fields the command does not set', async () => {
  const configPath = await writeConfig({ enabled: true, tolerance: 2, reclaimHours: 12, reclaimAcrossOrganizations: true });
  const res = await runCli(configPath, ['expiry', 'off']);
  assert.equal(res.code, 0, res.stderr);
  assert.deepEqual(await readExpiry(configPath), { enabled: false, tolerance: 2, reclaimHours: 12, reclaimAcrossOrganizations: true });
  assert.match(res.stdout, /Expiry routing: off/);

  const on = await runCli(configPath, ['expiry', 'on', '--preempt']);
  assert.equal(on.code, 0, on.stderr);
  assert.deepEqual(await readExpiry(configPath), { enabled: true, tolerance: 2, reclaimHours: 12, reclaimAcrossOrganizations: true, preempt: true });
  assert.match(on.stdout, /reclaim within 12h, across organizations/);
});

test('setting what is already set does not rewrite the config', async () => {
  const configPath = await writeConfig({ enabled: true, tolerance: 3 });
  const before = await readFile(configPath, 'utf8');
  const res = await runCli(configPath, ['expiry', 'on', '--tolerance', '3']);
  assert.equal(res.code, 0, res.stderr);
  assert.equal(await readFile(configPath, 'utf8'), before);
});

test('bad arguments are refused without touching the config', async () => {
  const configPath = await writeConfig({ enabled: true, tolerance: 2 });
  const before = await readFile(configPath, 'utf8');
  for (const cliArgs of [
    ['expiry', 'maybe'],
    ['expiry', '--tolerance', '3'],
    ['expiry', 'on', 'off'],
    ['expiry', 'on', '--tolerance'],
    ['expiry', 'on', '--preempt', '--no-preempt'],
    ['expiry', 'on', '--tolrance', '3'],
  ]) {
    const res = await runCli(configPath, cliArgs);
    assert.equal(res.code, 1, `${cliArgs.join(' ')}: ${res.stderr}`);
    assert.match(res.stderr, /Usage: teamclaude expiry/, cliArgs.join(' '));
  }
  const tolerance = await runCli(configPath, ['expiry', 'on', '--tolerance', '0.5']);
  assert.equal(tolerance.code, 1, tolerance.stderr);
  assert.match(tolerance.stderr, /at least 1/);
  const reclaim = await runCli(configPath, ['expiry', 'on', '--reclaim-hours', '-2']);
  assert.equal(reclaim.code, 1, reclaim.stderr);
  assert.match(reclaim.stderr, /number of hours/);
  assert.equal(await readFile(configPath, 'utf8'), before);
});
