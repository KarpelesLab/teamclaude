import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnServer } from '../test-helpers/spawn-server.js';
import { stampConsole, stampedWriter, stampLines } from '../src/log-timestamps.js';

// Headless output goes to a file that records no time of its own, so each line
// of it has to: startup, the banner, a stack trace, a crash. The other commands
// print for scripts and must stay as they were.

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));
const AT = new Date('2026-01-02T03:04:05.678Z');
const T = AT.toISOString();
const STAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z(?: (.*))?$/;

/** The text of each line without its stamp; fails on a line that has none, or two. */
function unstamped(output) {
  assert.ok(output.endsWith('\n'), 'the output ends with a whole line');
  return output.slice(0, -1).split('\n').map(line => {
    const match = STAMP.exec(line);
    assert.ok(match, `no timestamp on: ${JSON.stringify(line)}`);
    assert.doesNotMatch(match[1] ?? '', STAMP, `stamped twice: ${JSON.stringify(line)}`);
    return match[1] ?? '';
  });
}

const config = () => ({
  upstreamProxy: false,
  autoUpdate: false,
  accounts: [{ name: 'test', type: 'apikey', apiKey: 'sk-test' }],
  proxy: { apiKey: 'tc-test' },
});

test('every line of a text is stamped, an empty one with the stamp alone', () => {
  assert.equal(stampLines('one\n\n  two', AT), `${T} one\n${T}\n${T}   two`);
  assert.equal(stampLines('', AT), T);
});

test('the console is stamped after formatting, so an Error is stamped on every line', () => {
  /** @type {Record<string, string[]>} */
  const printed = { log: [], error: [], warn: [] };
  const target = {
    log: (/** @type {string} */ s) => printed.log.push(s),
    error: (/** @type {string} */ s) => printed.error.push(s),
    warn: (/** @type {string} */ s) => printed.warn.push(s),
  };
  stampConsole(target, () => AT);

  target.log('%d%% of', 5, 'quota');
  target.log('100% literal %s');
  target.warn('careful');
  target.error('Unhandled error:', new Error('boom'));

  assert.deepEqual(printed.log, [`${T} 5% of quota`, `${T} 100% literal %s`]);
  assert.deepEqual(printed.warn, [`${T} careful`]);
  const lines = unstamped(`${printed.error[0]}\n`);
  assert.equal(lines[0], 'Unhandled error: Error: boom');
  assert.match(lines[1], /^ {4}at /);
});

test('a writer passes on whole lines, each stamped once, however they are cut into chunks', () => {
  /** @type {string[]} */
  const out = [];
  const writer = stampedWriter({ write: s => { out.push(s); } }, () => AT);
  const accent = Buffer.from('é\n');
  for (const chunk of ['a', 'b', '\n', 'c\nd', 'e\n\n', accent.subarray(0, 1), accent.subarray(1), 'tail']) writer.write(chunk);
  assert.deepEqual(out, [`${T} ab\n`, `${T} c\n`, `${T} de\n${T}\n`, `${T} é\n`]);
  writer.end();
  assert.equal(out.at(-1), `${T} tail\n`);
  writer.write('late');
  assert.deepEqual(out.slice(5), [`${T} late\n`], 'nothing after the end is held or lost');
});

test('a headless server stamps every line once, and the activity log keeps its own format', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tc-stamp-'));
  const activity = join(dir, 'activity.log');
  let server;
  try {
    server = await spawnServer({ dir, config, args: ['--activity-log', activity], signal: t.signal });
    await server.stop();
    const lines = unstamped(server.output());
    assert.ok(lines.includes('  TeamClaude Proxy'), 'the banner');
    assert.ok(lines.includes(''), 'its blank lines');
    assert.ok(lines.includes('[TeamClaude] Shutting down...'), 'the last line');

    const logged = (await readFile(activity, 'utf8')).trimEnd().split('\n');
    for (const line of logged) assert.match(line, /^\d\d:\d\d:\d\d {2}(?!\d{4}-\d\d-\d\dT)/);
  } finally {
    await server?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a crash of the headless server is stamped on stderr, stack included', { skip: process.platform === 'win32' && 'needs SIGUSR2' }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tc-stamp-'));
  const preload = join(dir, 'crash-on-signal.mjs');
  let server;
  try {
    await writeFile(preload, "process.on('SIGUSR2', () => { throw new Error('made-up crash'); });\n");
    server = await spawnServer({ dir, config, env: { NODE_OPTIONS: `--import=${pathToFileURL(preload)}` }, signal: t.signal });
    const closed = once(server.child, 'close', { signal: t.signal });
    server.child.kill('SIGUSR2');
    await closed;
    const lines = unstamped(server.output());
    const at = lines.indexOf('Error: made-up crash');
    assert.ok(at > 0, lines.join('\n'));
    assert.match(lines[at - 1], /uncaughtException/);
    assert.match(lines[at + 1], /^ {4}at /);
  } finally {
    await server?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

for (const [name, args] of /** @type {const} */ ([['a server that cannot start', ['server', '--headless']], ['a bare start', []]])) {
  test(`${name} stamps what it says before exiting`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'tc-stamp-'));
    try {
      const lines = unstamped((await runCli(dir, args, t.signal)).stderr);
      assert.ok(lines.includes('No accounts configured.'), lines.join('\n'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test('other commands print no timestamps', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tc-stamp-'));
  try {
    for (const args of [['version'], ['help'], ['env'], ['accounts']]) {
      const { stdout, stderr } = await runCli(dir, args, t.signal);
      assert.ok(stdout, args[0]);
      for (const line of `${stdout}${stderr}`.split('\n')) assert.doesNotMatch(line, STAMP);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** Run the CLI to its end over a config with no accounts. */
async function runCli(/** @type {string} */ dir, /** @type {readonly string[]} */ args, /** @type {AbortSignal} */ signal) {
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({ upstreamProxy: false, autoUpdate: false, accounts: [], proxy: { port: 1 } }));
  const child = spawn(process.execPath, [cliPath, ...args], {
    env: { ...process.env, TEAMCLAUDE_CONFIG: configPath, TEAMCLAUDE_DISABLE_AUTOUPDATE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    signal,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', c => { stdout += c; });
  child.stderr.setEncoding('utf8').on('data', c => { stderr += c; });
  await once(child, 'close');
  return { stdout, stderr };
}
