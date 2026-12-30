#!/usr/bin/env node
// Keep the real proxy and CLI in one disposable home, with proof outside it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { spawnServer } from '../../../test-helpers/spawn-server.js';

const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
const proof = join(mkdtempSync(join(tmpdir(), 'teamclaude-proof-')), 'actions.jsonl');
console.log('Evidence', proof);
const dir = mkdtempSync(join(tmpdir(), 'teamclaude-home-'));
const configPath = join(dir, 'config.json');
// Avoid inherited proxy, provider, XDG and TeamRouter overrides in both children.
process.env = {
  PATH: process.env.PATH, HOME: dir, USERPROFILE: dir,
  TEAMROUTER_CONFIG: configPath, TEAMCLAUDE_CONFIG: configPath,
  TEAMROUTER_DISABLE_AUTOUPDATE: '1', TEAMCLAUDE_DISABLE_AUTOUPDATE: '1',
};
const names = ['alpha', 'beta'];

/** Keep the action and its result together even when a later check fails. */
function record(action, result) {
  appendFileSync(proof, JSON.stringify({ action, result }) + '\n');
  console.log(action, result);
}

/** Require the seeded fleet on the original child before each command. */
async function doctor(server) {
  const url = 'http://127.0.0.1:' + server.port + '/teamclaude/status';
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(3000) });
  assert.equal(response.status, 200);
  const { server: info, accounts, routes, switchThreshold } = await response.json();
  assert.equal(server.child.exitCode, null);
  assert.equal(server.child.signalCode, null);
  assert.equal(info.pid, server.pid);
  assert.equal(info.port, server.port);
  assert.equal(info.version, version);
  assert.deepEqual(accounts.map(a => a.name).sort(), names);
  const disk = JSON.parse(readFileSync(configPath, 'utf8'));
  record('GET ' + url, {
    saved: {
      disabled: disk.accounts.filter(a => a.disabled).map(a => a.name),
      routes: (disk.routes ?? []).map(r => r.name),
      switchThreshold: disk.switchThreshold,
    },
    pid: info.pid, version, accounts: accounts.map(({ name, disabled }) => ({ name, disabled })),
    routes: routes.map(({ name, match, target }) => ({ name, match, target })), switchThreshold,
  });
}

// Only local operations belong here. Never forward arbitrary login or API commands.
const commands = new Set([
  'status', 'status --json', 'accounts', 'disable beta', 'enable beta',
  'route list', 'route add sample --match demo-* --accounts alpha', 'route rm sample',
  'threshold', 'threshold 85', 'threshold 98',
]);
const input = createInterface({ input: process.stdin, terminal: false });
const lines = input[Symbol.asyncIterator]();
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => input.close());
let server;
try {
  server = await spawnServer({
    dir,
    config: () => ({
      proxy: { host: '127.0.0.1' }, upstreamProxy: false, autoUpdate: false,
      upstream: 'http://127.0.0.1:1', switchThreshold: 0.98,
      accounts: names.map(name => ({ name, type: 'apikey', apiKey: 'demo-' + name })),
    }),
  });
  await doctor(server);
  console.log('Ready', dir);
  for await (const line of lines) {
    const action = line.trim();
    if (action === 'quit') break;
    await doctor(server);
    if (action === 'doctor') continue;
    assert(commands.has(action), 'Unknown verification command: ' + action);
    const { stdout, stderr, status, error } = spawnSync(process.execPath,
      ['src/index.js', ...action.split(' ')], { encoding: 'utf8', timeout: 15000 });
    record(action, { stdout, stderr, status });
    if (error) throw error;
    assert.equal(status, 0);
  }
} finally {
  input.close();
  await server?.stop();
  rmSync(dir, { recursive: true, force: true });
  console.log('Cleaned', dir);
}
