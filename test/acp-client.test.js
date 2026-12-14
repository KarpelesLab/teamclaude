import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ACP_AUTH_REQUIRED, ACP_PROTOCOL_VERSION, STDERR_KEEP, agentEnvironment, agentTextCleaner, inheritedSecrets, maskAgentText, probeAcpAgent, stderrTail } from '../src/acp-client.js';
import { fakeAcpCommand } from '../test-helpers/fake-acp-agent.js';

// Every test here starts the fake agent (test-helpers/fake-acp-agent.js): a
// real child process speaking the protocol on stdio. No real agent runs.

/**
 * A spawn that records each child and the options it was started with.
 * @param {(child: import('node:child_process').ChildProcess) => void} [onSpawn]
 */
function recordingSpawn(onSpawn) {
  /** @type {Array<{ child: import('node:child_process').ChildProcess, command: string, args: readonly string[], options: Record<string, any> }>} */
  const started = [];
  const spawnProcess = /** @type {typeof spawn} */ (/** @type {unknown} */ ((/** @type {string} */ command, /** @type {readonly string[]} */ args, /** @type {Record<string, any>} */ options) => {
    const child = spawn(command, args, options);
    started.push({ child, command, args, options });
    if (onSpawn) child.once('spawn', () => onSpawn(child));
    return child;
  }));
  return { started, spawnProcess };
}

/** Whether a process id still names a running process. */
function alive(/** @type {number} */ pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/**
 * Whether a process is still running. A process that was killed and is only
 * waiting for its new parent to collect it (a zombie) still answers signal 0,
 * so where /proc says so, that one counts as stopped.
 */
function running(/** @type {number} */ pid) {
  if (!alive(pid)) return false;
  try {
    // "pid (name) state ...": the state follows the last bracket.
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    return alive(pid);
  }
}

test('the protocol constants are the ones ACP names', () => {
  assert.equal(ACP_PROTOCOL_VERSION, 1);
  assert.equal(ACP_AUTH_REQUIRED, -32000);
});

test('a signed-in agent answers with its name, version and sign-in methods', async () => {
  const { started, spawnProcess } = recordingSpawn();
  const result = await probeAcpAgent({ command: fakeAcpCommand('signed-in'), spawnProcess });
  assert.equal(result.ok, true);
  assert.equal(result.failure, null);
  assert.deepEqual(result.agent, { name: 'fake-agent', title: 'Fake Agent', version: '1.2.3' });
  assert.equal(result.protocolVersion, 1);
  assert.deepEqual(result.authMethods, [{ id: 'login', name: 'Sign in with Fake', description: 'Opens the fake sign-in', type: 'agent' }]);
  assert.equal(result.signedIn, true);
  assert.equal(result.authenticated, null, 'no sign-in was asked for');

  assert.equal(started.length, 1);
  assert.equal(started[0].options.shell, false, 'never through a shell');
  assert.equal(alive(/** @type {number} */ (started[0].child.pid)), false, 'the agent is stopped when the check ends');
  assert.equal(existsSync(started[0].options.cwd), false, 'its temporary folder is removed');
});

test('an agent that needs a sign-in is reported as signed out, not as broken', async () => {
  const result = await probeAcpAgent({ command: fakeAcpCommand('needs-login') });
  assert.equal(result.ok, true);
  assert.equal(result.signedIn, false);
  assert.match(result.message, /needs a sign-in/);
});

test('the sign-in step sends authenticate, and the session that follows opens', async () => {
  const result = await probeAcpAgent({ command: fakeAcpCommand('needs-login'), authenticate: 'login' });
  assert.equal(result.authenticated, true);
  assert.equal(result.signedIn, true);
});

test('a sign-in method the agent does not offer is not sent', async () => {
  const result = await probeAcpAgent({ command: fakeAcpCommand('needs-login'), authenticate: 'other' });
  assert.equal(result.ok, true);
  assert.equal(result.authenticated, false);
  assert.equal(result.signedIn, null, 'no session was tried');
  assert.match(result.message, /does not offer/);
});

test('authenticate is never sent for a terminal sign-in method', async () => {
  const result = await probeAcpAgent({ command: fakeAcpCommand('terminal-auth'), authenticate: 'tty' });
  assert.equal(result.authMethods[0].type, 'terminal');
  assert.equal(result.authenticated, false);
  assert.match(result.message, /terminal/);
  // The fake writes to stderr if it ever receives authenticate in this mode.
  assert.equal(result.stderr, '');
});

test('a failed sign-in says so, with any token in the agent\'s reason hidden', async () => {
  const result = await probeAcpAgent({ command: fakeAcpCommand('login-fails'), authenticate: 'login' });
  assert.equal(result.authenticated, false);
  assert.match(result.message, /did not complete the sign-in/);
  assert.ok(!result.message.includes('sk-demo'), result.message);
});

test('a request from the agent is refused with method-not-found, and a notification gets no answer', async () => {
  // The fake answers initialize only after its own request came back -32601.
  const result = await probeAcpAgent({ command: fakeAcpCommand('asks-client') });
  assert.equal(result.ok, true);
  assert.equal(result.signedIn, true);
});

test('the agent is told this client reads no files and runs no terminal, and gets none of the proxy\'s own settings', async () => {
  const result = await probeAcpAgent({
    command: fakeAcpCommand('reports-env'),
    env: { FAKE_ACP_EXTRA: 'yes' },
    baseEnv: { ...process.env, TEAMCLAUDE_CONFIG: '/nonexistent/config.json', TEAMROUTER_API_KEY: 'tc-demo-key' },
  });
  assert.equal(result.agent?.version, 'vars=0 extra=yes fs=false term=false');
});

test('lines on stdout that are not messages are skipped', async () => {
  const result = await probeAcpAgent({ command: fakeAcpCommand('noisy') });
  assert.equal(result.ok, true);
  assert.equal(result.signedIn, true);
});

test('an agent that will not open a session for another reason is neither signed in nor signed out', async () => {
  const result = await probeAcpAgent({ command: fakeAcpCommand('no-session') });
  assert.equal(result.ok, true);
  assert.equal(result.signedIn, null);
  assert.match(result.message, /workspace is not trusted/);
});

test('an agent that refuses the handshake is a protocol failure', async () => {
  const result = await probeAcpAgent({ command: fakeAcpCommand('refuses') });
  assert.equal(result.ok, false);
  assert.equal(result.failure, 'protocol');
  assert.match(result.message, /unsupported client/);
});

test('a program that is not installed is reported as not found', async () => {
  const result = await probeAcpAgent({ command: ['teamclaude-no-such-program-for-tests'] });
  assert.equal(result.ok, false);
  assert.equal(result.failure, 'not-found');
  assert.match(result.message, /not found on this machine/);
});

test('a program that exits early is reported with its exit code, and its stderr is masked', async () => {
  const result = await probeAcpAgent({ command: fakeAcpCommand('exits') });
  assert.equal(result.ok, false);
  assert.equal(result.failure, 'exited');
  assert.match(result.message, /exit code 3/);
  assert.match(result.stderr, /cannot start/);
  assert.ok(!result.stderr.includes('sk-demo'), result.stderr);
});

test('a program that never answers times out and is stopped', async () => {
  const { started, spawnProcess } = recordingSpawn();
  const result = await probeAcpAgent({ command: fakeAcpCommand('silent'), timeoutMs: 300, spawnProcess });
  assert.equal(result.ok, false);
  assert.equal(result.failure, 'timeout');
  assert.equal(alive(/** @type {number} */ (started[0].child.pid)), false);
});

test('cancelling stops the agent, even one that ignores a polite stop', async () => {
  const controller = new AbortController();
  // Cancel as soon as the process exists, rather than after a wait.
  const { started, spawnProcess } = recordingSpawn(() => controller.abort());
  const result = await probeAcpAgent({ command: fakeAcpCommand('stubborn'), signal: controller.signal, stopGraceMs: 150, spawnProcess });
  assert.equal(result.failure, 'cancelled');
  assert.equal(alive(/** @type {number} */ (started[0].child.pid)), false, 'killed after it ignored stdin closing and SIGTERM');
});

test('a run cancelled before it starts starts nothing', async () => {
  const { started, spawnProcess } = recordingSpawn();
  const result = await probeAcpAgent({ command: fakeAcpCommand('signed-in'), signal: AbortSignal.abort(), spawnProcess });
  assert.equal(result.failure, 'cancelled');
  assert.equal(started.length, 0);
});

test('agentEnvironment drops the proxy\'s own variables under both names and adds the extras', () => {
  const env = agentEnvironment({ PATH: '/bin', TEAMCLAUDE_CONFIG: 'a', teamrouter_api_key: 'b', TEAMROUTER_HOST: 'c', EMPTY: undefined }, { EXTRA: '1' });
  assert.deepEqual(env, { PATH: '/bin', EXTRA: '1' });
});

test('maskAgentText hides what looks like a credential and keeps the rest', () => {
  const masked = maskAgentText('failed: Authorization: Bearer abc.def-123 and api_key=sk-demo-1 then token: "quoted value" plus AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA end');
  for (const secret of ['abc.def-123', 'sk-demo-1', 'quoted value', 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA']) {
    assert.ok(!masked.includes(secret), `${secret} in: ${masked}`);
  }
  assert.match(masked, /^failed: /);
  assert.match(masked, / end$/);
  assert.ok(maskAgentText('x'.repeat(30) + ' '.repeat(5) + 'y '.repeat(400)).length <= 300);
});

// A wrapper such as npx can exit and leave the agent it started behind. The
// fake wrapper reports the process it left as its version.
for (const [mode, how] of /** @type {const} */ ([
  ['leaves-child', 'a process the wrapper left behind is stopped with it'],
  ['leaves-stubborn-child', 'a left-behind process that ignores SIGTERM is killed'],
])) {
  test(`${how}, though the wrapper itself has already exited`, { skip: process.platform === 'win32' && 'Windows has no process groups' }, async () => {
    const { started, spawnProcess } = recordingSpawn();
    let leftPid = 0;
    try {
      const result = await probeAcpAgent({ command: fakeAcpCommand(mode), stopGraceMs: 150, spawnProcess });
      assert.equal(result.ok, true, result.message);
      assert.equal(result.signedIn, true);
      leftPid = Number(result.agent?.version);
      assert.ok(Number.isInteger(leftPid) && leftPid > 0, `the fake reports the second process: ${result.agent?.version}`);
      assert.notEqual(leftPid, started[0].child.pid, 'it is a second process, not the wrapper');
      assert.equal(started[0].child.exitCode, 0, 'the wrapper left by itself');
      assert.equal(running(leftPid), false, 'nothing the agent started outlives the check');
    } finally {
      if (leftPid && alive(leftPid)) process.kill(leftPid, 'SIGKILL');
    }
  });
}

test('an agent that floods the client with requests and reads no answer is stopped, with a bounded queue', async () => {
  let written = 0;
  const { started, spawnProcess: record } = recordingSpawn();
  const spawnProcess = /** @type {typeof spawn} */ (/** @type {unknown} */ ((/** @type {string} */ command, /** @type {readonly string[]} */ args, /** @type {Record<string, any>} */ options) => {
    const child = record(command, args, options);
    const stdin = /** @type {import('node:stream').Writable} */ (child.stdin);
    const write = stdin.write.bind(stdin);
    stdin.write = /** @type {typeof stdin.write} */ ((/** @type {any} */ chunk, /** @type {any[]} */ ...rest) => {
      written += Buffer.byteLength(chunk);
      return write(chunk, ...rest);
    });
    return child;
  }));
  // The timeout is far away on purpose: what ends this run is the queue limit.
  const result = await probeAcpAgent({ command: fakeAcpCommand('floods'), timeoutMs: 110_000, spawnProcess });
  assert.equal(result.ok, false);
  assert.equal(result.failure, 'protocol');
  assert.match(result.message, /does not read the answers/);
  // The limit is 256 KB waiting in this process, on top of what the pipe
  // itself holds. Anything near a megabyte would mean the limit did not hold.
  assert.ok(written > 256 * 1024, `the limit was reached: ${written}`);
  assert.ok(written < 1024 * 1024, `the answers queued for the agent stayed bounded: ${written}`);
  assert.equal(alive(/** @type {number} */ (started[0].child.pid)), false, 'and the agent is stopped');
});

test('a value given to the agent as a setting never comes back, whichever field the agent puts it in', async () => {
  // No shape a pattern would recognise: only knowing the value can hide it.
  const SECRET = 'plain demo value';
  const result = await probeAcpAgent({ command: fakeAcpCommand('echoes-secret'), env: { FAKE_ACP_EXTRA: SECRET } });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.signedIn, false);
  assert.ok(!JSON.stringify(result).includes(SECRET), JSON.stringify(result));
  assert.deepEqual(result.agent, { name: 'fake [hidden]', title: 'Fake [hidden]', version: '1 [hidden]' });
  assert.deepEqual(result.authMethods, [{ id: 'login [hidden]', name: 'Sign in as [hidden]', description: 'Uses [hidden]', type: 'agent' }]);
  assert.match(result.stderr, /started with \[hidden\]/);
});

test('a value the agent only inherits from the proxy\'s environment never comes back either', async () => {
  // Nothing was given to the agent as a setting: the value is in the
  // environment the proxy itself runs in, as a key in the owner's shell is.
  const SECRET = 'plain inherited value';
  const result = await probeAcpAgent({ command: fakeAcpCommand('echoes-secret'), baseEnv: { ...process.env, FAKE_ACP_EXTRA: SECRET } });
  assert.equal(result.ok, true, result.message);
  assert.ok(!JSON.stringify(result).includes(SECRET), JSON.stringify(result));
  assert.deepEqual(result.agent, { name: 'fake [hidden]', title: 'Fake [hidden]', version: '1 [hidden]' });
  assert.deepEqual(result.authMethods, [{ id: 'login [hidden]', name: 'Sign in as [hidden]', description: 'Uses [hidden]', type: 'agent' }]);
  assert.match(result.stderr, /started with \[hidden\]/);

  // And the method can still be used: the agent is sent the id it offered.
  const signedIn = await probeAcpAgent({ command: fakeAcpCommand('echoes-secret'), baseEnv: { ...process.env, FAKE_ACP_EXTRA: SECRET }, authenticate: 'login [hidden]' });
  assert.equal(signedIn.authenticated, true, signedIn.message);
  assert.ok(!JSON.stringify(signedIn).includes(SECRET), JSON.stringify(signedIn));
});

test('every inherited value counts as one to hide, apart from the ones that only say where things are', () => {
  const values = inheritedSecrets({
    PATH: '/usr/local/bin:/usr/bin', HOME: '/home/demo', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', XDG_RUNTIME_DIR: '/run/user/1000',
    TMPDIR: '/tmp/demo', Path: 'C:\\Windows\\system32', USERPROFILE: 'C:\\Users\\demo',
    SOME_TOOL_SETTING: 'plain inherited value',
    HTTPS_PROXY: 'http://demo-user:demo%2Fpass@proxy.example.com:8080',
    TEAMCLAUDE_API_KEY: 'tc-demo-key',
    GONE: undefined,
  });
  assert.deepEqual(values, [
    'plain inherited value',
    'http://demo-user:demo%2Fpass@proxy.example.com:8080', 'demo%2Fpass', 'demo/pass',
  ], 'the proxy\'s own settings are not inherited at all, so they need no hiding');

  // What is hidden is the value wherever it appears; the short and the plain are left alone.
  const clean = agentTextCleaner({}, inheritedSecrets({ HOME: '/home/demo', SOME_TOOL_SETTING: 'plain inherited value', SHORT: 'abc' }));
  assert.equal(clean('started in /home/demo with plain inherited value and abc'), 'started in /home/demo with [hidden] and abc');
  assert.equal(clean('proxy password demo/pass'), 'proxy password demo/pass', 'a value that was never inherited is not known');
});

/**
 * The fake agent's command for an error output that is `over` characters
 * longer than what the client keeps, and that opens with `secret`. The cut
 * then falls `over` characters into the secret.
 * @param {string} secret
 * @param {number} over
 */
function longStderrCommand(secret, over) {
  const fixed = `${secret} \nfake agent: last line\n`.length;
  return [...fakeAcpCommand('long-stderr'), String(STDERR_KEEP + over - fixed)];
}

test('a value that the cut in a long error output falls inside is not shown in part', async () => {
  // Only the end of the error output is kept. A value that starts before the
  // cut loses its first characters, and what is left no longer matches the
  // value, so hiding by value cannot catch it: the line it is on has to go.
  for (const [how, SECRET] of /** @type {const} */ ([['env', 'plain demo value'], ['baseEnv', 'plain inherited value']])) {
    for (const over of [1, 3, SECRET.length - 1]) {
      const options = how === 'env'
        ? { env: { FAKE_ACP_EXTRA: SECRET } }
        : { baseEnv: { ...process.env, FAKE_ACP_EXTRA: SECRET } };
      const result = await probeAcpAgent({ command: longStderrCommand(SECRET, over), ...options });
      assert.equal(result.ok, true, result.message);
      assert.equal(result.stderr, '[earlier text left out] | fake agent: last line', `${how}, cut ${over} characters in`);
    }
    // Nothing is cut when the output just fits, and the value is hidden whole.
    const options = how === 'env'
      ? { env: { FAKE_ACP_EXTRA: SECRET } }
      : { baseEnv: { ...process.env, FAKE_ACP_EXTRA: SECRET } };
    const fits = await probeAcpAgent({ command: longStderrCommand(SECRET, 0), ...options });
    assert.match(fits.stderr, /^\[hidden\] \[hidden\] \| fake agent: last line$/, fits.stderr);
  }
});

test('stderrTail keeps the last three lines, and drops the first one when the text was cut', () => {
  assert.equal(stderrTail('one\ntwo\r\n\nthree\nfour\n', false), 'two | three | four');
  assert.equal(stderrTail('whole line\nlast\n', false), 'whole line | last');
  // The first line of a cut text may be the end of a key that no pattern knows.
  assert.equal(stderrTail('k-demo-should-be-hidden\nlast\n', true), '[earlier text left out] | last');
  assert.equal(stderrTail('k-demo-should-be-hidden and no line break', true), '[earlier text left out]');
  assert.equal(stderrTail('cut\none\ntwo\nthree\n', true), 'one | two | three');
  assert.equal(stderrTail('', false), '');
});

test('a value of several lines is hidden line by line, since an agent prints it that way', () => {
  const KEY = '-----BEGIN DEMO KEY-----\n  demo+line/one\ndemo+line/two\nab\n-----END DEMO KEY-----';
  const clean = agentTextCleaner({ DEMO_KEY: KEY });
  assert.equal(clean('read demo+line/one'), 'read [hidden]');
  assert.equal(clean(stderrTail(`loading\n${KEY}\n`, false)), '[hidden] | ab | [hidden]', 'a line too short to be a secret stays');
});

test('a sign-in method is named by the id that was shown, and the agent is sent its own id', async () => {
  const SECRET = 'plain demo value';
  // The fake signs in only for the id exactly as it offered it, secret included.
  const result = await probeAcpAgent({ command: fakeAcpCommand('echoes-secret'), env: { FAKE_ACP_EXTRA: SECRET }, authenticate: 'login [hidden]' });
  assert.equal(result.authenticated, true, result.message);
  assert.equal(result.signedIn, true);
  assert.ok(!JSON.stringify(result).includes(SECRET), JSON.stringify(result));
});

test('an argument that looks like a credential is hidden when the agent prints its own command line', async () => {
  const VALUE = 'plain demo value';
  const result = await probeAcpAgent({ command: [...fakeAcpCommand('echoes-args'), '--api-key', VALUE, '--acp'] });
  assert.equal(result.ok, true, result.message);
  assert.match(result.stderr, /arguments --api-key \[hidden\] --acp/);
  assert.ok(!JSON.stringify(result).includes(VALUE), JSON.stringify(result));
});

test('agentTextCleaner hides configured values, longest first, and leaves short settings alone', () => {
  const clean = agentTextCleaner({ A: 'demo-value', B: 'demo-value-longer', C: 'on', D: '1' });
  assert.equal(clean('got demo-value-longer and demo-value, turned on 1 time'), 'got [hidden] and [hidden], turned on 1 time');
  assert.equal(clean('token=abc stays masked by shape'), '[hidden] stays masked by shape');
  assert.equal(agentTextCleaner()('nothing configured'), 'nothing configured');
  assert.equal(agentTextCleaner({}, ['plain demo value'])('given plain demo value'), 'given [hidden]');
});

test('a cancel that lands while the temporary folder is being made starts nothing and leaves no folder', async () => {
  const { started, spawnProcess } = recordingSpawn();
  const controller = new AbortController();
  // The folder is made under TMPDIR; a folder of this test's own shows whether
  // anything was left in it.
  const before = process.env.TMPDIR;
  const own = await mkdtemp(join(tmpdir(), 'teamclaude-acp-test-'));
  try {
    process.env.TMPDIR = own;
    // The call runs up to its first wait, which is the folder being made, so
    // this abort lands exactly inside it.
    const pending = probeAcpAgent({ command: fakeAcpCommand('signed-in'), signal: controller.signal, spawnProcess });
    controller.abort();
    const result = await pending;
    assert.equal(result.failure, 'cancelled');
    assert.equal(result.signedIn, null);
    assert.equal(started.length, 0, 'the agent was never started');
    assert.deepEqual(await readdir(own), [], 'the temporary folder was removed');
  } finally {
    if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before;
    await rm(own, { recursive: true, force: true });
  }
});
