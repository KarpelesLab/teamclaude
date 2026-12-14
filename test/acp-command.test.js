import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AcpCommandError, MAX_ACP_ARGS, MAX_ACP_ARG_LENGTH, MAX_ACP_ENV,
  validateAcpCommand, parseAcpCommandLine, validateAcpEnv, parseAcpEnvLines, formatAcpCommand, findProgram,
  findSecretArgs, secretArgValues, maskAcpCommand, refuseSecretArgs, fetchesPackage,
} from '../src/acp-command.js';
import { PROVIDER_CATALOG } from '../src/provider-catalog.js';
import { catalogCommands } from '../src/acp-agents.js';

// A command that starts a coding agent is a list of arguments and never a
// shell string. These are the rules the list has to pass, and the parser that
// turns one typed line into the list without a shell.

const refused = (/** @type {() => unknown} */ fn, /** @type {RegExp} */ why) =>
  assert.throws(fn, (err) => err instanceof AcpCommandError && why.test(err.message), `expected a refusal matching ${why}`);

test('a list of plain arguments passes and comes back as a copy', () => {
  const given = ['npx', '@example/agent@1.0.0', '--acp'];
  const clean = validateAcpCommand(given);
  assert.deepEqual(clean, given);
  assert.notEqual(clean, given);
  assert.deepEqual(validateAcpCommand(['/usr/local/bin/agent']), ['/usr/local/bin/agent']);
});

test('a command that is not a list of text is refused', () => {
  refused(() => validateAcpCommand('npx agent'), /empty/);
  refused(() => validateAcpCommand([]), /empty/);
  refused(() => validateAcpCommand(null), /empty/);
  refused(() => validateAcpCommand(['agent', 7]), /must be text/);
  refused(() => validateAcpCommand(['agent', ['nested']]), /must be text/);
});

test('the size limits hold: 32 parts, 1024 characters a part', () => {
  assert.equal(MAX_ACP_ARGS, 32);
  assert.equal(validateAcpCommand(['agent', ...Array(MAX_ACP_ARGS - 1).fill('a')]).length, MAX_ACP_ARGS);
  refused(() => validateAcpCommand(['agent', ...Array(MAX_ACP_ARGS).fill('a')]), /at most 32/);
  assert.equal(validateAcpCommand(['agent', 'x'.repeat(MAX_ACP_ARG_LENGTH)]).length, 2);
  refused(() => validateAcpCommand(['agent', 'x'.repeat(MAX_ACP_ARG_LENGTH + 1)]), /longer than 1024/);
});

test('a control character anywhere is refused, so a shown command hides nothing', () => {
  for (const bad of ['a\nb', 'a\rb', 'a\tb', 'a\u0000b', 'a\u001b[2Kb', 'a\u007fb', 'a\u0085b']) {
    refused(() => validateAcpCommand(['agent', bad]), /control character/);
  }
});

test('the program must be a name or a full path', () => {
  refused(() => validateAcpCommand(['']), /empty/);
  refused(() => validateAcpCommand(['  ']), /empty/);
  refused(() => validateAcpCommand([' agent']), /space/);
  refused(() => validateAcpCommand(['--acp', 'agent']), /not with an option/);
  refused(() => validateAcpCommand(['./agent']), /relative path/);
  refused(() => validateAcpCommand(['bin/agent']), /relative path/);
  refused(() => validateAcpCommand(['..\\agent']), /relative path/);
});

test('a typed line is split on spaces and quotes, with no shell', () => {
  assert.deepEqual(parseAcpCommandLine('npx @example/agent@1.0.0 --acp'), ['npx', '@example/agent@1.0.0', '--acp']);
  assert.deepEqual(parseAcpCommandLine('  agent \t --flag   value  '), ['agent', '--flag', 'value']);
  assert.deepEqual(parseAcpCommandLine('agent --name "two words" \'and | this\''), ['agent', '--name', 'two words', 'and | this']);
  assert.deepEqual(parseAcpCommandLine('agent ""'), ['agent', ''], 'an empty quoted word is an argument');
  assert.deepEqual(parseAcpCommandLine('agent a"b c"d'), ['agent', 'ab cd']);
  assert.deepEqual(parseAcpCommandLine('agent --path=C:\\tools\\x'), ['agent', '--path=C:\\tools\\x'], 'a backslash is an ordinary character');
  assert.deepEqual(parseAcpCommandLine('agent a#b x~y'), ['agent', 'a#b', 'x~y'], '# and ~ are special only at the start of a word');
  assert.deepEqual(parseAcpCommandLine("agent '$HOME'"), ['agent', '$HOME'], 'single quotes keep a dollar sign as text');
});

test('anything only a shell understands is refused instead of passed along', () => {
  const cases = /** @type {Array<[string, RegExp]>} */ ([
    ['agent | tee out', /pipe/], ['agent && rm -rf x', /ampersand/], ['agent; id', /semicolon/],
    ['agent > out', /redirect/], ['agent < in', /redirect/], ['agent $(id)', /variable/],
    ['agent $HOME', /variable/], ['agent "$HOME"', /variable/], ['agent `id`', /backtick/],
    ['agent "`id`"', /backtick/], ['agent *.js', /wildcard/], ['agent file?', /wildcard/],
    ['agent {a,b}', /brace/], ['agent (x)', /bracket/], ['agent # note', /comment/],
    ['agent ~/bin', /~/], ['~/bin/agent', /~/],
  ]);
  for (const [line, why] of cases) refused(() => parseAcpCommandLine(line), why);
});

test('a line with a break, an open quote or a leading assignment is refused', () => {
  refused(() => parseAcpCommandLine('agent\nrm -rf x'), /one line/);
  refused(() => parseAcpCommandLine('agent "open'), /without a closing/);
  refused(() => parseAcpCommandLine("agent 'open"), /without a closing/);
  refused(() => parseAcpCommandLine('KEY=1 agent'), /variable assignment/);
  refused(() => parseAcpCommandLine(''), /empty/);
  refused(() => parseAcpCommandLine('   '), /empty/);
  refused(() => parseAcpCommandLine(['agent']), /must be text/);
  refused(() => parseAcpCommandLine('./agent --acp'), /relative path/);
});

test('extra environment is NAME and one-line value pairs, 16 at most', () => {
  assert.deepEqual(validateAcpEnv(null), {});
  assert.deepEqual(validateAcpEnv(undefined), {});
  assert.deepEqual(validateAcpEnv({ A_1: 'x', _b: '' }), { A_1: 'x', _b: '' });
  refused(() => validateAcpEnv(['A=1']), /NAME and value pairs/);
  refused(() => validateAcpEnv('A=1'), /NAME and value pairs/);
  refused(() => validateAcpEnv({ '1A': 'x' }), /letters, digits and underscores/);
  refused(() => validateAcpEnv({ 'A-B': 'x' }), /letters, digits and underscores/);
  refused(() => validateAcpEnv({ 'A B': 'x' }), /letters, digits and underscores/);
  refused(() => validateAcpEnv({ A: 1 }), /one line of text/);
  refused(() => validateAcpEnv({ A: 'x\ny' }), /one line of text/);
  refused(() => validateAcpEnv({ A: 'x'.repeat(MAX_ACP_ARG_LENGTH + 1) }), /one line of text/);
  const many = Object.fromEntries(Array.from({ length: MAX_ACP_ENV + 1 }, (_, i) => [`V${i}`, '1']));
  refused(() => validateAcpEnv(many), /at most 16/);
});

test('a refusal about an environment value names the variable and never quotes the value', () => {
  assert.throws(() => validateAcpEnv({ API_KEY: 'sk-demo-secret\nmore' }), (err) => {
    assert.ok(err instanceof AcpCommandError);
    assert.match(err.message, /API_KEY/);
    assert.ok(!err.message.includes('sk-demo-secret'));
    return true;
  });
});

test('environment typed as lines is read one NAME=value per line', () => {
  assert.deepEqual(parseAcpEnvLines(''), {});
  assert.deepEqual(parseAcpEnvLines(null), {});
  assert.deepEqual(parseAcpEnvLines('A=1\r\n\n  B = two=2 \n'), { A: '1', B: ' two=2' });
  refused(() => parseAcpEnvLines('JUSTNAME'), /NAME=value/);
  refused(() => parseAcpEnvLines('=value'), /NAME=value/);
  refused(() => parseAcpEnvLines({ A: '1' }), /must be text/);
});

test('a command is shown with every argument that has a space or a quote in quotes', () => {
  assert.equal(formatAcpCommand(['npx', '@example/agent@1.0.0', '--acp']), 'npx @example/agent@1.0.0 --acp');
  assert.equal(formatAcpCommand(['agent', 'two words', '', 'say "hi"', "it's"]), 'agent "two words" "" \'say "hi"\' "it\'s"');
});

test('what is shown reads back as the same list, so the owner confirms what runs', () => {
  for (const argv of [['npx', '@example/agent@1.0.0', '--acp'], ['agent', 'two words', ''], ['/opt/agent', 'say "hi"'], ['agent', "it's"]]) {
    assert.deepEqual(parseAcpCommandLine(formatAcpCommand(argv)), argv);
  }
});

test('findProgram finds a full path or the first match on PATH, and runs nothing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tc-acp-find-'));
  try {
    const first = join(dir, 'first');
    const second = join(dir, 'second');
    await Promise.all([first, second].map((d) => mkdtemp(`${d}-`).then(async (made) => {
      await writeFile(join(made, 'fake-agent'), '#!/bin/sh\n');
      await chmod(join(made, 'fake-agent'), 0o755);
      return made;
    }))).then(async ([a, b]) => {
      const env = { PATH: [join(dir, 'missing'), a, b].join(process.platform === 'win32' ? ';' : ':') };
      assert.equal(await findProgram('fake-agent', { env }), join(a, 'fake-agent'));
      assert.equal(await findProgram(join(b, 'fake-agent'), { env: {} }), join(b, 'fake-agent'));
      assert.equal(await findProgram('no-such-agent', { env }), null);
      assert.equal(await findProgram('fake-agent', { env: {} }), null, 'no PATH, nothing found');
      assert.equal(await findProgram('./fake-agent', { env }), null, 'a relative path is never looked up');
      assert.equal(await findProgram('', { env }), null);
      assert.equal(await findProgram(a, { env }), null, 'a folder is not a program');

      if (process.platform !== 'win32') {
        await writeFile(join(a, 'not-runnable'), 'text\n');
        await chmod(join(a, 'not-runnable'), 0o644);
        assert.equal(await findProgram('not-runnable', { env }), null, 'a file that cannot be run is not a program');
      }
      // Windows starts `agent.cmd` for `agent`.
      await writeFile(join(b, 'shim.cmd'), '@echo off\n');
      assert.equal(await findProgram('shim', { env, platform: 'win32' }), join(b, 'shim.cmd'));
      assert.equal(await findProgram('shim', { env, platform: 'linux' }), null);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Every way a credential usually ends up on a command line, with the copy
// that may be shown. None of the values is a real key.
const SECRET_COMMANDS = /** @type {Array<[string[], string[], string]>} */ ([
  [['agent', '--api-key', 'plain demo value'], ['agent', '--api-key', '[hidden]'], 'plain demo value'],
  [['agent', '--api-key=demo-value-1'], ['agent', '--api-key=[hidden]'], 'demo-value-1'],
  [['agent', '--apikey', 'demo-value-2', '--acp'], ['agent', '--apikey', '[hidden]', '--acp'], 'demo-value-2'],
  [['agent', '-token', 'demo-value-3'], ['agent', '-token', '[hidden]'], 'demo-value-3'],
  [['agent', '--auth-token=demo-value-4'], ['agent', '--auth-token=[hidden]'], 'demo-value-4'],
  [['agent', '--password', 'demo-value-5'], ['agent', '--password', '[hidden]'], 'demo-value-5'],
  [['agent', '--client-secret', 'demo-value-6'], ['agent', '--client-secret', '[hidden]'], 'demo-value-6'],
  [['agent', '--secret_key=demo-value-7'], ['agent', '--secret_key=[hidden]'], 'demo-value-7'],
  [['agent', 'DEMO_API_KEY=demo-value-8'], ['agent', 'DEMO_API_KEY=[hidden]'], 'demo-value-8'],
  [['agent', '--header', 'Bearer demo-value-9'], ['agent', '--header', '[hidden]'], 'Bearer demo-value-9'],
  [['agent', '--key', 'sk-demo-value-10'], ['agent', '--key', '[hidden]'], 'sk-demo-value-10'],
  [['agent', '--config=ghp_demovalue11'], ['agent', '--config=[hidden]'], 'ghp_demovalue11'],
  [['agent', 'eyJdemo.value.twelve'], ['agent', '[hidden]'], 'eyJdemo.value.twelve'],
  [['agent', '--url', 'https://demo:demo-value-13@example.invalid/v1'], ['agent', '--url', 'https://demo:[hidden]@example.invalid/v1'], 'demo-value-13'],
  [['agent', '--url=https://demo:demo-value-14@example.invalid/v1'], ['agent', '--url=https://demo:[hidden]@example.invalid/v1'], 'demo-value-14'],
]);

test('a credential among the arguments is found, whichever way it was written', () => {
  for (const [command, shown, value] of SECRET_COMMANDS) {
    assert.deepEqual(maskAcpCommand(command), shown, command.join(' '));
    assert.deepEqual(secretArgValues(command), [value], command.join(' '));
    assert.ok(!formatAcpCommand(maskAcpCommand(command)).includes(value));
  }
  const two = ['agent', '--token', 'demo-value-a', '--password=demo-value-b'];
  assert.deepEqual(maskAcpCommand(two), ['agent', '--token', '[hidden]', '--password=[hidden]']);
  assert.deepEqual(findSecretArgs(two).map((f) => f.index), [2, 3]);
});

test('a command with a credential in it is refused, and the refusal never quotes the value', () => {
  for (const [command, , value] of SECRET_COMMANDS) {
    assert.throws(() => refuseSecretArgs(command), (err) => {
      assert.ok(err instanceof AcpCommandError);
      assert.match(err.message, /looks like a password, key or token/);
      assert.match(err.message, /as a setting instead/);
      assert.ok(!err.message.includes(value), `${err.message} quotes the value`);
      return true;
    }, command.join(' '));
  }
  refused(() => refuseSecretArgs(['agent', '--api-key', 'plain demo value']), /^argument 2 .*the value of --api-key/);
});

test('an ordinary setting is not taken for a credential', () => {
  for (const command of [
    ['agent', '--max-tokens', '4096'],
    ['agent', '--max-tokens=4096', '--token-limit', '10'],
    ['agent', '--model', 'demo-model', '--acp'],
    ['agent', '--token'],
    ['agent', '--password', '--acp'],
    ['agent', '--keyboard', 'us', '--monkey=1'],
    ['agent', '--url', 'https://example.invalid/v1'],
    ['agent', '--url', 'https://demo@example.invalid:8080/v1'],
    ['npx', '-y', '@example/agent@1.0.0', '--experimental-acp'],
    // The program is a path, never a value, whatever it is called.
    ['/opt/sk-tools/token', 'acp'],
  ]) {
    assert.deepEqual(findSecretArgs(command), [], command.join(' '));
    assert.deepEqual(maskAcpCommand(command), command);
    assert.doesNotThrow(() => refuseSecretArgs(command));
  }
});

test('no command in the built-in list is taken for one that carries a credential', () => {
  let checked = 0;
  for (const entry of PROVIDER_CATALOG) {
    for (const command of catalogCommands(entry.id)) {
      assert.deepEqual(findSecretArgs(command), [], `${entry.id}: ${command.join(' ')}`);
      checked++;
    }
  }
  assert.ok(checked >= 20, `the list was read: ${checked} commands`);
});

test('a command that fetches a package before running it is told apart from an installed program', () => {
  for (const argv of [
    ['npx', '@example/agent@1.0.0', '--acp'],
    ['/usr/local/bin/npx', '-y', 'agent'],
    ['NPX.CMD', 'agent'],
    ['bunx', 'agent'], ['pnpx', 'agent'], ['uvx', 'agent'], ['pipx', 'run', 'agent'],
    ['npm', 'exec', '--', 'agent'], ['npm', 'x', 'agent'], ['pnpm', 'dlx', 'agent'], ['yarn', 'dlx', 'agent'],
    ['bun', 'x', 'agent'], ['uv', '--quiet', 'tool', 'run', 'agent'], ['deno', 'run', 'npm:agent'],
  ]) assert.equal(fetchesPackage(argv), true, argv.join(' '));

  for (const argv of [
    ['gemini', '--acp'], ['opencode', 'acp'], ['/opt/agents/run', 'exec'], ['node', '/opt/agent.js'],
    ['npm', '--version'], ['uv', 'pip', 'list'], ['my-npx', 'agent'], [],
  ]) assert.equal(fetchesPackage(argv), false, argv.join(' '));
});
