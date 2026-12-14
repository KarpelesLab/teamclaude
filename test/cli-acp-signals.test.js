import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeAcpCommand } from '../test-helpers/fake-acp-agent.js';

// `teamclaude acp check` starts a coding agent in a process group of its own,
// so that stopping it can stop everything it started. The other side of that
// is that a signal sent to the command no longer reaches the agent: unless the
// command stops it on the way out, the agent outlives it.
//
// The real CLI runs here against a throwaway config. The agent is the fake in
// its `stubborn` mode, which stays up when its input closes and ignores
// SIGTERM, so nothing but the command's own cleanup can end it.

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));
const PROXY_ENV = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'];

/**
 * Whether a process is still running. One that was killed and only waits to
 * be collected (a zombie) still answers signal 0, so where /proc says so it
 * counts as stopped.
 * @param {number} pid
 */
function running(pid) {
  try { process.kill(pid, 0); } catch { return false; }
  try {
    // "pid (name) state ...": the state follows the last bracket.
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    return true;
  }
}

/**
 * Run `acp check` on a registered agent that never answers, send the command
 * one signal once the agent is up, and report how the command ended and
 * whether the agent is still there.
 * @param {NodeJS.Signals} signal
 */
async function signalDuringCheck(signal) {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-acp-signal-'));
  const path = join(dir, 'config.json');
  await writeFile(path, JSON.stringify({
    proxy: { port: 3, apiKey: 'tc-test' },
    upstreamProxy: false,
    autoUpdate: false,
    accounts: [],
    acpCustomCommands: true,
    acpAgents: [{ id: 'aaaaaaaaaaaaaaaa', name: 'Stays', command: fakeAcpCommand('stubborn') }],
  }));

  // The agent says here that it is up, with its process id. That is the moment
  // to send the signal: no guessing how long a start takes.
  /** @type {(pid: number) => void} */
  let reported = () => {};
  /** @type {Promise<number>} */
  const agentPid = new Promise((resolve) => { reported = resolve; });
  const listener = net.createServer((socket) => {
    let text = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => { text += chunk; });
    socket.on('end', () => reported(Number(text.trim())));
    socket.on('error', () => {});
  });
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', () => resolve(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (listener.address());

  /** @type {Record<string, string|undefined>} */
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('TEAMROUTER_')) delete env[k];
  for (const k of [...PROXY_ENV, 'TEAMCLAUDE_HOST']) delete env[k];
  Object.assign(env, { TEAMCLAUDE_CONFIG: path, TEAMCLAUDE_DISABLE_AUTOUPDATE: '1', FAKE_ACP_REPORT_PORT: String(port) });
  const cli = spawn(process.execPath, [cliPath, 'acp', 'check', 'Stays'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [cli.stdout, cli.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (c) => { output += c; });
  }
  /** @type {Promise<{ code: number|null, signal: NodeJS.Signals|null }>} */
  const ended = new Promise((resolve, reject) => {
    cli.on('error', reject);
    cli.on('exit', (code, sig) => resolve({ code, signal: sig }));
  });
  /** @type {number|null} */
  let pid = null;
  try {
    pid = await Promise.race([
      agentPid,
      ended.then(() => { throw new Error(`the command ended before the agent was up:\n${output}`); }),
    ]);
    assert.ok(Number.isInteger(pid) && pid > 0, `the agent reported its process id: ${pid}`);
    assert.equal(running(pid), true, 'the agent is running while it is being checked');
    cli.kill(signal);
    const exit = await ended;
    return { ...exit, agentRunning: running(pid), output };
  } finally {
    // Whatever went wrong above, neither process is left behind.
    if (cli.exitCode === null && cli.signalCode === null) cli.kill('SIGKILL');
    if (pid && running(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
    await new Promise((resolve) => listener.close(() => resolve(undefined)));
    await rm(dir, { recursive: true, force: true });
  }
}

test('a signal that ends `acp check` stops the agent it started first, and the command exits as the signal would', { skip: process.platform === 'win32' && 'signals and process groups are POSIX' }, async () => {
  // Together: each waits out the agent's two grace periods before it is killed.
  const [term, hup] = await Promise.all([signalDuringCheck('SIGTERM'), signalDuringCheck('SIGHUP')]);

  assert.deepEqual({ code: term.code, signal: term.signal }, { code: 143, signal: null }, term.output);
  assert.equal(term.agentRunning, false, 'SIGTERM: the agent was stopped before the command exited');

  assert.deepEqual({ code: hup.code, signal: hup.signal }, { code: 129, signal: null }, hup.output);
  assert.equal(hup.agentRunning, false, 'SIGHUP: the agent was stopped before the command exited');
});
