import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { backendAccountEntry } from '../src/provider-signin.js';

// `teamclaude accounts` asks Anthropic's profile endpoint who each login is.
// A backend key saved by the Sign in popup is a bearer account too, and so is
// a Codex or Grok login: none of those credentials may be sent to Anthropic.
//
// The real CLI runs against a throwaway config whose `upstreamProxy` is a
// recorder on loopback. Every outside call the command makes has to open a
// tunnel through it, so the recorder's list is the list of hosts the command
// tried to reach. The recorder refuses each tunnel, so nothing leaves.

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));
const PROXY_ENV = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'];

/** A proxy that records the target of every request it is asked for and refuses it. */
async function startRecorder() {
  /** @type {string[]} */
  const targets = [];
  const server = net.createServer((socket) => {
    let head = '';
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      head += chunk.toString('latin1');
      const end = head.indexOf('\r\n');
      if (end < 0) return;
      targets.push(head.slice(0, end).split(' ')[1] || head.slice(0, end));
      socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  return { targets, port, close: () => new Promise((resolve) => server.close(() => resolve(undefined))) };
}

/**
 * @param {Array<Record<string, any>>} accounts
 * @param {number} proxyPort
 */
async function runAccounts(accounts, proxyPort) {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-accounts-profile-'));
  const path = join(dir, 'config.json');
  await writeFile(path, JSON.stringify({
    proxy: { port: 3, apiKey: 'tc-test' },
    upstream: 'https://api.anthropic.com',
    upstreamProxy: `http://127.0.0.1:${proxyPort}`,
    autoUpdate: false,
    accounts,
  }));
  /** @type {Record<string, string|undefined>} */
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('TEAMROUTER_')) delete env[k];
  for (const k of [...PROXY_ENV, 'TEAMCLAUDE_HOST']) delete env[k];
  Object.assign(env, { TEAMCLAUDE_CONFIG: path, TEAMCLAUDE_DISABLE_AUTOUPDATE: '1' });
  const child = spawn(process.execPath, [cliPath, 'accounts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (c) => { stdout += c; });
  child.stderr.on('data', (c) => { stderr += c; });
  try {
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('CLI did not exit')); }, 30_000);
      child.on('error', (err) => { clearTimeout(timer); reject(err); });
      child.on('exit', (c) => { clearTimeout(timer); resolve(c); });
    });
    return { code, stdout, stderr };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const BACKEND_KEY = 'sk-demo-vendor-key-1';
const OTHER_ACCOUNTS = [
  { id: 'demo-1', ...backendAccountEntry({ name: 'deepseek', key: BACKEND_KEY, upstream: 'https://api.deepseek.com/anthropic', auth: 'bearer' }) },
  { id: 'demo-2', ...backendAccountEntry({ name: 'kimi-code', key: 'sk-demo-vendor-key-2', upstream: 'https://api.kimi.com/coding', auth: 'x-api-key' }) },
  { id: 'demo-3', name: 'demo-codex', type: 'oauth', provider: 'codex', accountId: 'acct-demo', accessToken: 'cx-demo-token' },
  { id: 'demo-4', name: 'demo-grok', type: 'oauth', provider: 'grok', userId: 'user-demo', accessToken: 'gk-demo-token' },
];

test('accounts makes no outside call for a backend key, a Codex login or a Grok login', async () => {
  const recorder = await startRecorder();
  try {
    const res = await runAccounts(OTHER_ACCOUNTS, recorder.port);
    assert.equal(res.code, 0, res.stderr);
    assert.deepEqual(recorder.targets, [], 'no credential here belongs to Anthropic, so nothing may be asked of it');
    assert.match(res.stdout, /\[1\] deepseek \(backend, api\.deepseek\.com\)/);
    assert.match(res.stdout, /\[3\] demo-codex \(Codex\)/);
    assert.match(res.stdout, /\[4\] demo-grok \(Grok\)/);
    assert.ok(!res.stdout.includes(BACKEND_KEY) && !res.stderr.includes(BACKEND_KEY), 'a bearer backend key is not printed');
  } finally {
    await recorder.close();
  }
});

test('accounts still asks Anthropic about a Claude login, and only about that one', async () => {
  const recorder = await startRecorder();
  try {
    const claude = { id: 'demo-5', name: 'demo-claude', type: 'oauth', accessToken: 'at-demo-claude' };
    const res = await runAccounts([...OTHER_ACCOUNTS, claude], recorder.port);
    assert.equal(res.code, 0, res.stderr);
    // The recorder is what proves the first test: a profile call does reach it.
    assert.deepEqual(recorder.targets, ['api.anthropic.com:443']);
    assert.match(res.stdout, /\[5\] demo-claude \(unknown/);
  } finally {
    await recorder.close();
  }
});
