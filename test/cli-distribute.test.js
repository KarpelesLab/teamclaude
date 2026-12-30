import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Same shape as cli-threshold.test.js: the real CLI against a throwaway
// TEAMCLAUDE_CONFIG, on a port nothing listens on so the post-write reload
// notification is a no-op.

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));

async function writeConfig(distributeSessions, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-distribute-'));
  const path = join(dir, 'config.json');
  const config = {
    proxy: { port: 3, apiKey: 'tc-test' },
    upstream: 'https://api.anthropic.com',
    upstreamProxy: false,
    accounts: [{ name: 'a@example.com', type: 'apikey', apiKey: 'k1' }],
    ...extra,
  };
  if (distributeSessions !== undefined) config.distributeSessions = distributeSessions;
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

async function readDistribute(configPath) {
  return JSON.parse(await readFile(configPath, 'utf8')).distributeSessions;
}

test('distribute with no argument reports the current state', async () => {
  const configPath = await writeConfig();
  const res = await runCli(configPath, ['distribute']);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /Session distribution: off/);
  assert.doesNotMatch(res.stdout + res.stderr, /ReferenceError/);
});

test('distribute on writes the setting', async () => {
  const configPath = await writeConfig();
  const res = await runCli(configPath, ['distribute', 'on']);
  assert.equal(res.code, 0, res.stderr);
  assert.equal(await readDistribute(configPath), true);
  assert.match(res.stdout, /Session distribution on/);
});

test('distribute adaptive writes and reports the third mode', async () => {
  const configPath = await writeConfig();
  const set = await runCli(configPath, ['distribute', 'adaptive']);
  assert.equal(set.code, 0, set.stderr);
  assert.equal(await readDistribute(configPath), 'adaptive');
  assert.match(set.stdout, /Session distribution adaptive/);

  const read = await runCli(configPath, ['distribute']);
  assert.equal(read.code, 0, read.stderr);
  assert.match(read.stdout, /Session distribution: adaptive/);
});

test('distribute affinity writes and reports the fourth mode', async () => {
  const configPath = await writeConfig();
  const set = await runCli(configPath, ['distribute', 'affinity']);
  assert.equal(set.code, 0, set.stderr);
  assert.equal(await readDistribute(configPath), 'affinity');
  assert.match(set.stdout, /Session distribution affinity/);

  const read = await runCli(configPath, ['distribute']);
  assert.equal(read.code, 0, read.stderr);
  assert.match(read.stdout, /Session distribution: affinity/);
});

test('distribute drain writes and reports the fifth mode', async () => {
  const configPath = await writeConfig();
  const set = await runCli(configPath, ['distribute', 'drain']);
  assert.equal(set.code, 0, set.stderr);
  assert.equal(await readDistribute(configPath), 'drain');
  assert.match(set.stdout, /Session distribution drain/);

  const read = await runCli(configPath, ['distribute']);
  assert.equal(read.code, 0, read.stderr);
  assert.match(read.stdout, /Session distribution: drain/);
  assert.match(read.stdout, /distribute <on\|off\|adaptive\|affinity\|drain\|load\|remaining>/);
});

test('distribute off says the running sessions drain', async () => {
  const configPath = await writeConfig(true);
  const res = await runCli(configPath, ['distribute', 'off']);
  assert.equal(res.code, 0, res.stderr);
  assert.equal(await readDistribute(configPath), false);
  assert.match(res.stdout, /drain/);
});

test('setting what is already set does not rewrite the config', async () => {
  const configPath = await writeConfig(true);
  const before = await readFile(configPath, 'utf8');
  const res = await runCli(configPath, ['distribute', 'on']);
  assert.equal(res.code, 0, res.stderr);
  assert.equal(await readFile(configPath, 'utf8'), before);
});

test('an unknown argument is refused without touching the config', async () => {
  const configPath = await writeConfig();
  const before = await readFile(configPath, 'utf8');
  const res = await runCli(configPath, ['distribute', 'maybe']);
  assert.equal(res.code, 1, res.stderr);
  assert.match(res.stderr, /Usage: teamclaude distribute/);
  assert.equal(await readFile(configPath, 'utf8'), before);
});

async function readAdaptive(configPath) {
  return JSON.parse(await readFile(configPath, 'utf8')).adaptiveDistribution;
}

test('the report names the adaptive scoring, burndown when none is set', async () => {
  const configPath = await writeConfig('adaptive');
  const res = await runCli(configPath, ['distribute']);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /Session distribution: adaptive \(scoring: burndown\)/);
});

test('distribute adaptive --scoring writes the mode and the scoring, keeping the rest of the block', async () => {
  const configPath = await writeConfig(undefined, { adaptiveDistribution: { maxBurnBoost: 2 } });
  const set = await runCli(configPath, ['distribute', 'adaptive', '--scoring', 'pressure']);
  assert.equal(set.code, 0, set.stderr);
  assert.equal(await readDistribute(configPath), 'adaptive');
  assert.deepEqual(await readAdaptive(configPath), { maxBurnBoost: 2, scoring: 'pressure' });
  assert.match(set.stdout, /Adaptive scoring: pressure/);

  const read = await runCli(configPath, ['distribute']);
  assert.equal(read.code, 0, read.stderr);
  assert.match(read.stdout, /Session distribution: adaptive \(scoring: pressure\)/);

  // The = spelling too, and back to the default.
  const back = await runCli(configPath, ['distribute', 'adaptive', '--scoring=burndown']);
  assert.equal(back.code, 0, back.stderr);
  assert.deepEqual(await readAdaptive(configPath), { maxBurnBoost: 2, scoring: 'burndown' });
});

test('the scoring outside adaptive mode is not reported', async () => {
  const configPath = await writeConfig(true, { adaptiveDistribution: { scoring: 'pressure' } });
  const res = await runCli(configPath, ['distribute']);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /Session distribution: even\n/);
});

test('a scoring already set is not rewritten', async () => {
  const configPath = await writeConfig('adaptive', { adaptiveDistribution: { scoring: 'pressure' } });
  const before = await readFile(configPath, 'utf8');
  const res = await runCli(configPath, ['distribute', 'adaptive', '--scoring', 'pressure']);
  assert.equal(res.code, 0, res.stderr);
  assert.equal(await readFile(configPath, 'utf8'), before);
});

test('--scoring is refused outside adaptive mode, and an unknown scoring is refused, without touching the config', async () => {
  const configPath = await writeConfig();
  const before = await readFile(configPath, 'utf8');
  for (const cliArgs of [
    ['distribute', 'on', '--scoring', 'pressure'],
    ['distribute', '--scoring', 'pressure'],
    ['distribute', 'adaptive', '--scoring'],
    ['distribute', 'adaptive', '--soring', 'pressure'],
  ]) {
    const res = await runCli(configPath, cliArgs);
    assert.equal(res.code, 1, `${cliArgs.join(' ')}: ${res.stderr}`);
    assert.match(res.stderr, /Usage: teamclaude distribute/, cliArgs.join(' '));
  }
  const unknown = await runCli(configPath, ['distribute', 'adaptive', '--scoring', 'soonest']);
  assert.equal(unknown.code, 1, unknown.stderr);
  assert.match(unknown.stderr, /burndown or pressure/);
  // A refused scoring leaves the mode unwritten as well.
  assert.equal(await readFile(configPath, 'utf8'), before);
});
