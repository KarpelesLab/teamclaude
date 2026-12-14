import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PROVIDERS_USAGE, ACP_USAGE, providerLines, runProvidersCommand, parseAcpAddArgs, checkLines, runAcpCommand,
} from '../src/providers-cli.js';
import { AcpAgents } from '../src/acp-agents.js';
import { PROVIDER_CATALOG, catalogEntry } from '../src/provider-catalog.js';
import { fakeAcpCommand } from '../test-helpers/fake-acp-agent.js';

// `teamclaude providers` and `teamclaude acp`, driven with a config held in
// memory. Where an agent is started it is the fake one in test-helpers; no
// catalog command is ever run.

/**
 * @param {{ disk?: Record<string, any>, answers?: string[], interactive?: boolean, missing?: boolean }} [opts]
 *   `missing` stands for a machine with none of the programs: nothing is found
 *   on it, and starting one fails the way a missing program does.
 */
function harness({ disk = {}, answers = [], interactive = true, missing = false } = {}) {
  const state = { disk };
  /** @type {string[]} */ const out = [];
  /** @type {string[]} */ const err = [];
  /** @type {string[]} */ const asked = [];
  /** @type {Array<{ type: string, message: string }>} */ const events = [];
  const config = async () => state.disk;
  const update = async (/** @type {(disk: Record<string, any>) => void} */ fn) => { fn(state.disk); };
  /** @type {string[][]} */ const started = [];
  const agents = new AcpAgents({
    config, update, version: '0', log: (event) => events.push(event),
    ...(missing ? {
      find: async () => null,
      probe: /** @type {any} */ (async (/** @type {{ command: string[] }} */ opts) => {
        started.push(opts.command);
        return { ok: false, failure: 'not-found', message: `"${opts.command[0]}" was not found on this machine. Install it, or give its full path`, agent: null, protocolVersion: null, authMethods: [], signedIn: null, authenticated: null, stderr: '' };
      }),
    } : {}),
  });
  const io = {
    out: (/** @type {string} */ line) => { out.push(line); },
    err: (/** @type {string} */ line) => { err.push(line); },
    ask: async (/** @type {string} */ question) => { asked.push(question); return answers.shift() ?? ''; },
  };
  const run = (/** @type {string[]} */ args) => runAcpCommand(args, { agents, config, update, io, interactive });
  return { state, out, err, asked, events, agents, run, started };
}

/** @param {string[]} args */
function providers(args) {
  /** @type {string[]} */ const out = [];
  /** @type {string[]} */ const err = [];
  const code = runProvidersCommand(args, { out: (l) => { out.push(l); }, err: (l) => { err.push(l); } });
  return { code, out, err };
}

test('providers lists every entry with what can be done for it', () => {
  const { code, out, err } = providers([]);
  assert.equal(code, 0);
  assert.deepEqual(err, []);
  for (const entry of PROVIDER_CATALOG) assert.ok(out.includes(`${entry.name}  (${entry.id})`), `${entry.id} is listed`);
  assert.match(out.at(-1) ?? '', /^Any other ACP agent: teamclaude acp add -- <program>/);
});

test('providers narrows the list by a word, and says so when nothing matches', () => {
  const glm = providers(['glm']);
  assert.equal(glm.code, 0);
  assert.equal(glm.out.filter((l) => /^\S.* {2}\([a-z0-9-]+\)$/.test(l)).length, 1, 'one provider heading; the closing hint is not one');
  assert.match(glm.out[0], /\(zai\)$/);

  const none = providers(['no', 'such', 'thing']);
  assert.equal(none.code, 1);
  assert.deepEqual(none.out, []);
  assert.deepEqual(none.err, ['No provider matches "no such thing". Run "teamclaude providers" for the whole list.']);

  assert.deepEqual(providers(['--help']), { code: 0, out: [PROVIDERS_USAGE], err: [] });
});

test('each kind of provider gets its own line, in plain words', () => {
  const lines = (/** @type {string} */ id) => providerLines([/** @type {any} */ (catalogEntry(id))]);
  assert.deepEqual(lines('deepseek').slice(2), [
    "  paste an API key: in the dashboard's Sign in popup. Requests go to https://api.deepseek.com/anthropic",
    '',
  ]);
  const claude = lines('claude');
  assert.equal(claude[0], 'Claude  (claude)');
  assert.equal(claude[2], "  sign in with your subscription: teamclaude login, or the dashboard's Sign in button");
  assert.equal(claude[3], '  coding agent (registered and checked, not routed): teamclaude acp add claude   runs: claude-agent-acp');
  assert.match(claude[4], /^ {4}if that program is missing, install it yourself: npm install -g @agentclientprotocol\/claude-agent-acp@\d+\.\d+\.\d+$/);
  assert.ok(!lines('opencode').some((l) => l.includes('install it yourself')), 'no hint where the catalog has none');
  assert.match(lines('codex')[2], /teamclaude login --codex,/);
  const groq = lines('groq');
  assert.equal(groq.length, 4);
  assert.match(groq[2], /^ {2}not possible: /);
  const gemini = lines('gemini');
  assert.match(gemini[2], /^ {2}coding agent .*teamclaude acp add gemini/);
  assert.equal(gemini[3], '    if that program is missing, install it yourself: npm install -g @google/gemini-cli@0.73.0');
  assert.match(gemini[4], /^ {2}not possible: The Gemini API answers OpenAI's format only/);
});

test('acp add splits its options from the command after --', () => {
  assert.deepEqual(parseAcpAddArgs(['gemini']), { name: null, env: {}, yes: false, words: ['gemini'], command: null, error: null });
  assert.deepEqual(parseAcpAddArgs(['--name', 'My agent', '--env', 'A=1', '--env', 'B=x=y', '-y', '--', 'prog', '--name', '-x']), {
    name: 'My agent', env: { A: '1', B: 'x=y' }, yes: true, words: [], command: ['prog', '--name', '-x'], error: null,
  });
  assert.deepEqual(parseAcpAddArgs(['--']).command, []);
  assert.equal(parseAcpAddArgs(['--name']).error, '--name needs a value');
  assert.equal(parseAcpAddArgs(['--env']).error, '--env needs NAME=value');
  assert.equal(parseAcpAddArgs(['--env', 'novalue']).error, '--env needs NAME=value');
  assert.equal(parseAcpAddArgs(['--env', '=1']).error, '--env needs NAME=value');
  assert.equal(parseAcpAddArgs(['--shell', 'x']).error, 'unknown option --shell');
});

test('a check is reported in plain words', () => {
  assert.deepEqual(checkLines({ ok: false, message: 'the program was not found', failure: 'not-found' }), ['It did not answer: the program was not found']);
  assert.deepEqual(checkLines({ ok: false, failure: 'timeout' }), ['It did not answer: timeout']);
  assert.deepEqual(checkLines({ ok: false }), ['It did not answer: no reason given']);
  assert.deepEqual(checkLines({ ok: true, agent: { name: 'fake', title: 'Fake Agent', version: '1.2.3' }, signedIn: true }), ['It answered as Fake Agent 1.2.3.', 'Signed in: yes']);
  assert.deepEqual(checkLines({ ok: true, agent: { name: 'fake', title: null, version: null }, signedIn: null }), ['It answered as fake.', 'Signed in: the agent did not say']);
  assert.deepEqual(checkLines({ ok: true, agent: null, signedIn: false, authMethods: [{ id: 'login', name: 'Sign in with Fake' }, { id: 'tty', type: 'terminal' }] }), [
    'It answered.',
    'Signed in: no',
    '  sign-in method: Sign in with Fake',
    '  sign-in method: tty (run the agent itself in a terminal to use this one)',
  ]);
});

test('acp list says when nothing is registered and whether typed commands are on', async () => {
  const empty = harness();
  assert.equal(await empty.run([]), 0);
  assert.deepEqual(empty.out, ['No coding agents are registered. See "teamclaude providers" for the ones that can be added.', 'Typed commands: off']);

  const on = harness({ disk: { acpCustomCommands: true } });
  assert.equal(await on.run(['list']), 0);
  assert.equal(on.out.at(-1), 'Typed commands: on');
});

test('acp add registers an agent from the built-in list after showing the exact command', async () => {
  const h = harness({ answers: ['y'] });
  assert.equal(await h.run(['add', 'opencode']), 0);
  assert.equal(h.out[0], 'This registers "OpenCode". Checking it will run this program on this machine, as you:');
  assert.ok(h.out.includes('  program : "opencode"'));
  assert.ok(h.out.includes('  argument 1: "acp"'));
  assert.deepEqual(h.asked, ['Register it? [y/N] ']);
  assert.match(h.out.at(-1) ?? '', /^Registered "OpenCode" \([0-9a-f]+\)\. Check it with: teamclaude acp check [0-9a-f]+$/);
  assert.equal(h.state.disk.acpAgents.length, 1);
  assert.deepEqual(h.state.disk.acpAgents[0].command, ['opencode', 'acp']);
  assert.equal(h.events.length, 1);
  assert.match(h.events[0].message, /^Coding agent "OpenCode" registered: opencode acp$/);

  // The listing shows it, with the variables it runs with by name only.
  h.out.length = 0;
  assert.equal(await h.run(['add', 'muse', '--name', 'Muse', '--yes']), 0);
  assert.ok(h.out.includes('  with these variables set: MUSE_EXPERIMENTAL_ACP'));
  h.out.length = 0;
  assert.equal(await h.run(['list']), 0);
  assert.ok(h.out.includes('  runs: muse acp'));
  assert.ok(h.out.includes('  with: MUSE_EXPERIMENTAL_ACP'));
  assert.ok(!h.out.some((l) => l.includes('will not start')));
});

test('a missing program is named with the command that installs it, which is shown and never run', async () => {
  const INSTALL = 'npm install -g @google/gemini-cli@0.73.0';
  const h = harness({ missing: true });
  assert.equal(await h.run(['add', 'gemini', '--yes']), 0);
  assert.ok(h.out.includes('  program found at: not found on this machine yet'));
  assert.ok(h.out.includes(`  to install it, run this yourself: ${INSTALL}`));
  assert.deepEqual(h.started, [], 'registering starts nothing');

  h.out.length = 0;
  assert.equal(await h.run(['list']), 0);
  assert.ok(h.out.includes('  program: not found on this machine'));
  assert.ok(h.out.includes(`  to install it: ${INSTALL}`));

  h.out.length = 0;
  assert.equal(await h.run(['check', 'Gemini CLI']), 1);
  assert.deepEqual(h.started, [['gemini', '--acp']], 'the check tried the program itself and nothing that would fetch it');
  assert.match(h.out[1], /^It did not answer: "gemini" was not found on this machine/);
  assert.equal(h.out[2], `To install it, run this yourself: ${INSTALL}`);
});

test('a typed command that downloads a package gets a warning before the question, and a note in the list', async () => {
  const h = harness({ disk: { acpCustomCommands: true }, missing: true, answers: ['n'] });
  assert.equal(await h.run(['add', '--name', 'Fetched', '--', 'npx', '@example/agent@1.0.0', '--acp']), 1);
  const warning = h.out.findIndex((l) => l.startsWith('  Warning: this command downloads a package from the internet and runs it'));
  assert.ok(warning > 0, h.out.join('\n'));
  assert.deepEqual(h.asked, ['Register it? [y/N] ']);
  assert.equal(h.state.disk.acpAgents, undefined, 'the answer was no');

  h.out.length = 0;
  assert.equal(await h.run(['add', '--name', 'Fetched', '--yes', '--', 'npx', '@example/agent@1.0.0', '--acp']), 0);
  h.out.length = 0;
  assert.equal(await h.run(['list']), 0);
  assert.ok(h.out.includes('  note: this command downloads a package from the internet when it starts'));
  assert.ok(!h.out.some((l) => l.includes('to install it')), 'a typed command has no install hint');
  assert.deepEqual(h.started, []);
});

test('acp add registers nothing without a yes', async () => {
  for (const answer of ['', 'n', 'no', 'maybe', 'yess']) {
    const h = harness({ answers: [answer] });
    assert.equal(await h.run(['add', 'opencode']), 1);
    assert.equal(h.out.at(-1), 'Nothing was registered.');
    assert.equal(h.state.disk.acpAgents, undefined);
  }
  const yes = harness({ answers: [' YES '] });
  assert.equal(await yes.run(['add', 'opencode']), 0);

  // No terminal to ask on: only --yes confirms, and the question is not put.
  const headless = harness({ interactive: false });
  assert.equal(await headless.run(['add', 'opencode']), 1);
  assert.deepEqual(headless.err, ['Nothing was registered: confirm with --yes when there is no terminal to ask on.']);
  assert.deepEqual(headless.asked, []);
  assert.equal(headless.state.disk.acpAgents, undefined);
  assert.equal(await headless.run(['add', 'opencode', '--yes']), 0);
  assert.equal(headless.state.disk.acpAgents.length, 1);
});

test('acp add refuses a typed command until typed commands are turned on', async () => {
  const h = harness();
  assert.equal(await h.run(['add', '--yes', '--', '/bin/echo', 'hi']), 1);
  assert.equal(h.err.length, 1);
  assert.match(h.err[0], /^Custom commands are turned off\. To allow them, run "teamclaude acp custom on"/);
  assert.equal(h.state.disk.acpAgents, undefined);

  // A built-in agent given other variables is a typed command too.
  h.err.length = 0;
  assert.equal(await h.run(['add', 'opencode', '--env', 'A=1', '--yes']), 1);
  assert.match(h.err[0], /^--env is for a command you type after "--"/);
  assert.equal(h.state.disk.acpAgents, undefined);
});

test('acp custom turns typed commands on and off, and says what that means', async () => {
  const h = harness();
  assert.equal(await h.run(['custom']), 0);
  assert.deepEqual(h.out, ['Typed commands are off.']);

  h.out.length = 0;
  assert.equal(await h.run(['custom', 'on']), 0);
  assert.equal(h.state.disk.acpCustomCommands, true);
  assert.match(h.out[0], /^Typed commands are on\. Any command you register runs as you/);
  assert.match(h.out[1], /teamclaude acp custom off$/);

  assert.equal(await h.run(['add', '--name', 'Fake', '--env', 'DEMO_SETTING=secret-value', '--yes', '--', ...fakeAcpCommand('signed-in')]), 0);
  assert.ok(h.out.includes('  with these variables set: DEMO_SETTING'));
  assert.ok(![...h.out, ...h.err, ...h.events.map((e) => e.message)].some((l) => l.includes('secret-value')), 'a variable is shown by name, never by value');

  h.out.length = 0;
  assert.equal(await h.run(['custom', 'off']), 0);
  assert.equal('acpCustomCommands' in h.state.disk && h.state.disk.acpCustomCommands === true, false);
  assert.deepEqual(h.out, ['Typed commands are off.', '1 registered agent(s) use a typed command and will not start until it is on again: Fake']);

  h.out.length = 0;
  assert.equal(await h.run(['list']), 0);
  assert.ok(h.out.includes('  will not start: typed commands are turned off (teamclaude acp custom on)'));
  assert.equal(h.out.at(-1), 'Typed commands: off');

  h.err.length = 0;
  assert.equal(await h.run(['check', 'fake']), 1);
  assert.match(h.err[0], /^Custom commands are turned off/);

  assert.equal(await h.run(['custom', 'maybe']), 1);
  assert.equal(h.err.at(-1), ACP_USAGE);
});

test('acp check starts the agent and says whether it answered and is signed in', async () => {
  const h = harness({ disk: { acpCustomCommands: true } });
  try {
    assert.equal(await h.run(['add', '--name', 'Signed in', '--yes', '--', ...fakeAcpCommand('signed-in')]), 0);
    assert.equal(await h.run(['add', '--name', 'Needs login', '--yes', '--', ...fakeAcpCommand('needs-login')]), 0);
    assert.equal(await h.run(['add', '--name', 'Gone', '--yes', '--', ...fakeAcpCommand('exits')]), 0);

    h.out.length = 0;
    assert.equal(await h.run(['check', 'signed in']), 0);
    assert.match(h.out[0], /^Starting "Signed in": /);
    assert.match(h.out[1], /^It answered as /);
    assert.equal(h.out[2], 'Signed in: yes');

    // By id as well as by name.
    h.out.length = 0;
    const id = h.state.disk.acpAgents[1].id;
    assert.equal(await h.run(['check', id]), 0);
    assert.equal(h.out[2], 'Signed in: no');
    assert.equal(h.out[3], '  sign-in method: Sign in with Fake');

    h.out.length = 0;
    assert.equal(await h.run(['check', 'Gone']), 1, 'an agent that does not answer is a failed check');
    assert.match(h.out[1], /^It did not answer: /);
  } finally {
    await h.agents.stopAll();
  }
});

test('acp remove takes an agent off the list by name or id', async () => {
  const h = harness();
  assert.equal(await h.run(['add', 'opencode', '--yes']), 0);
  assert.equal(await h.run(['add', 'gemini', '--yes']), 0);
  const id = h.state.disk.acpAgents[1].id;

  h.out.length = 0;
  assert.equal(await h.run(['remove', 'OPENCODE']), 0);
  assert.deepEqual(h.out, ['Removed "OpenCode". The program itself and its login are untouched.']);
  assert.equal(await h.run(['rm', id]), 0);
  assert.equal(h.state.disk.acpAgents, undefined);

  assert.equal(await h.run(['remove', 'opencode']), 1);
  assert.equal(h.err.at(-1), 'No registered agent has the id or name "opencode". See: teamclaude acp list');
});

test('a wrong acp command prints the usage and fails', async () => {
  const h = harness();
  for (const args of [['frobnicate'], ['add'], ['add', 'a', 'b'], ['add', 'opencode', '--', 'x'], ['add', '--bogus'], ['remove'], ['check', 'a', 'b']]) {
    h.err.length = 0;
    assert.equal(await h.run(args), 1, args.join(' '));
    assert.equal(h.err.at(-1), ACP_USAGE);
  }
  for (const word of ['help', '--help', '-h']) assert.equal(await h.run([word]), 0);
  h.err.length = 0;
  assert.equal(await h.run(['add', 'no-such-provider', '--yes']), 1);
  assert.equal(h.err.length, 1);
  assert.notEqual(h.err[0], ACP_USAGE);
  assert.deepEqual(h.state.disk, {});
});
