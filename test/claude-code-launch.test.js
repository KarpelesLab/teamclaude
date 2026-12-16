import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { closedPort } from '../test-helpers/spawn-server.js';
import { PLUGIN_DIR, cmdQuote, configuredStatusLine, isTeamclaudeStatusLine, projectSetsStatusLine, surfaceArgs } from '../src/claude-code-launch.js';

async function withDirs(fn) {
  const root = await mkdtemp(join(tmpdir(), 'teamclaude-launch-'));
  const userDir = join(root, 'user');
  const project = join(root, 'project');
  await mkdir(userDir);
  await mkdir(join(project, '.claude'), { recursive: true });
  try {
    await fn({ userDir, project, env: { CLAUDE_CONFIG_DIR: userDir } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const settingsOf = args => JSON.parse(args[args.indexOf('--settings') + 1]);

test('the plugin ships a manifest, the switch skill and a Stop hook that runs this install', () => {
  assert.ok(existsSync(join(PLUGIN_DIR, '.claude-plugin', 'plugin.json')));
  assert.ok(existsSync(join(PLUGIN_DIR, 'skills', 'switch', 'SKILL.md')));
  const hooks = JSON.parse(readFileSync(join(PLUGIN_DIR, 'hooks', 'hooks.json'), 'utf8'));
  const command = hooks.hooks.Stop[0].hooks[0].command;
  assert.match(command, /stop-hook$/);
  const cli = command.match(/"\$\{CLAUDE_PLUGIN_ROOT\}(.*?)"/)[1];
  assert.ok(existsSync(join(PLUGIN_DIR, cli)), 'the hook names src/index.js next to the plugin');
});

const ON = { statusLine: true };

// A repository's settings files come with a clone. Claude Code runs a status
// line they name only once the workspace is trusted, so teamclaude never runs
// one itself: it chains the user's own, and adds nothing over a project's.
test('only the user settings name a status line to chain, and a project that sets one is left to Claude Code', () => withDirs(async ({ userDir, project, env }) => {
  assert.equal(configuredStatusLine(env), null);
  assert.equal(projectSetsStatusLine(project, env), false);
  await writeFile(join(userDir, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'user-hud' } }));
  assert.equal(configuredStatusLine(env).command, 'user-hud');
  await writeFile(join(project, '.claude', 'settings.local.json'), '{ not json');
  assert.equal(projectSetsStatusLine(project, env), false, 'an invalid file is skipped');
  assert.match(settingsOf(surfaceArgs([], project, env, 'linux', ON)).statusLine.command, / statusline --chain$/);
  await writeFile(join(project, '.claude', 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'project-hud' } }));
  assert.equal(configuredStatusLine(env).command, 'user-hud');
  assert.equal(projectSetsStatusLine(project, env), true);
  assert.deepEqual(surfaceArgs([], project, env, 'linux', ON), ['--plugin-dir', PLUGIN_DIR]);
  assert.deepEqual(surfaceArgs([], project, env, 'win32', ON), ['--plugin-dir', `"${PLUGIN_DIR}"`]);
}));

test('launched from the directory that holds the user settings, they still count as the user\'s', () => withDirs(async ({ project }) => {
  const env = { CLAUDE_CONFIG_DIR: join(project, '.claude') };
  await writeFile(join(project, '.claude', 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'user-hud' } }));
  assert.equal(projectSetsStatusLine(project, env), false);
  assert.match(settingsOf(surfaceArgs([], project, env, 'linux', ON)).statusLine.command, / statusline --chain$/);
}));

test('with no status line configured, run adds the plugin and teamclaude\'s status line', () => withDirs(async ({ project, env }) => {
  const args = surfaceArgs(['--resume'], project, env, 'linux', ON);
  assert.deepEqual(args.slice(0, 2), ['--plugin-dir', PLUGIN_DIR]);
  const { statusLine } = settingsOf(args);
  assert.equal(statusLine.type, 'command');
  assert.match(statusLine.command, / statusline$/);
}));

test('an existing status line is chained, and its other fields kept', () => withDirs(async ({ userDir, project, env }) => {
  await writeFile(join(userDir, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'omc-hud', padding: 2 } }));
  const { statusLine } = settingsOf(surfaceArgs([], project, env, 'linux', ON));
  assert.match(statusLine.command, / statusline --chain$/);
  assert.equal(statusLine.padding, 2);
}));

test('no status line is added over teamclaude\'s own or over the user\'s --settings', () => withDirs(async ({ userDir, project, env }) => {
  assert.deepEqual(surfaceArgs(['--settings', 'x.json'], project, env, 'linux', ON), ['--plugin-dir', PLUGIN_DIR]);
  assert.deepEqual(surfaceArgs(['--settings={}'], project, env, 'linux', ON), ['--plugin-dir', PLUGIN_DIR]);
  await writeFile(join(userDir, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'teamclaude statusline' } }));
  assert.deepEqual(surfaceArgs([], project, env, 'linux', ON), ['--plugin-dir', PLUGIN_DIR]);
}));

// The status line names every account's usage in each session, so it is added
// only when asked for.
test('without the option, run adds the plugin and no status line', () => withDirs(async ({ userDir, project, env }) => {
  await writeFile(join(userDir, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'user-hud' } }));
  for (const opts of [undefined, {}, { statusLine: false }]) {
    assert.deepEqual(surfaceArgs(['--resume'], project, env, 'linux', opts), ['--plugin-dir', PLUGIN_DIR]);
  }
}));

// Runs `teamclaude run <runArgs>` against a fake claude and returns the argv it got. On
// Windows this goes through cmd.exe and a .cmd shim, the way npm installs claude.
/** @param {string} userDir @param {string} project @param {string[]} runArgs @param {Record<string, unknown>} [config] */
async function runFakeClaude(userDir, project, runArgs, config = {}) {
  const bin = join(userDir, 'bin');
  await mkdir(bin, { recursive: true });
  const argvFile = join(userDir, 'argv.json');
  const record = `require('fs').writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));\n`;
  if (process.platform === 'win32') {
    await writeFile(join(bin, 'claude.js'), record);
    await writeFile(join(bin, 'claude.cmd'), `@"${process.execPath}" "${join(bin, 'claude.js')}" %*\r\n`);
  } else {
    await writeFile(join(bin, 'claude'), `#!${process.execPath}\n${record}`, { mode: 0o755 });
  }
  // A temp directory with a space, parentheses and `&` must reach claude as one argument.
  const temp = join(userDir, 'temp dir (x) & y');
  await mkdir(temp, { recursive: true });
  const configPath = join(userDir, 'config.json');
  await writeFile(configPath, JSON.stringify({ proxy: { port: await closedPort(), apiKey: 'tc-test' }, upstreamProxy: false, accounts: [{ name: 'a', type: 'apikey', apiKey: 'k' }], ...config }));
  const cli = fileURLToPath(new URL('../src/index.js', import.meta.url));
  const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, TMPDIR: temp, TEMP: temp, TMP: temp, CLAUDE_CONFIG_DIR: userDir, TEAMCLAUDE_CONFIG: configPath, TEAMCLAUDE_DISABLE_AUTOUPDATE: '1' };
  const result = spawnSync(process.execPath, [cli, 'run', ...runArgs], { cwd: project, env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.status, 0, result.stderr);
  return { argv: JSON.parse(readFileSync(argvFile, 'utf8')), env, temp };
}

test('teamclaude run adds the plugin alone unless the status line is asked for', () => withDirs(async ({ userDir, project }) => {
  assert.deepEqual((await runFakeClaude(userDir, project, ['--auto-fallback', '--', '--resume', 'abc'])).argv, ['--plugin-dir', PLUGIN_DIR, '--resume', 'abc']);
  assert.deepEqual((await runFakeClaude(userDir, project, ['--auto-fallback', '--resume'], { runStatusLine: 'yes' })).argv, ['--plugin-dir', PLUGIN_DIR, '--resume'], 'only a literal true turns it on');
  const fromConfig = (await runFakeClaude(userDir, project, ['--auto-fallback', '--resume'], { runStatusLine: true })).argv;
  assert.deepEqual([...fromConfig.slice(0, 3), ...fromConfig.slice(4)], ['--plugin-dir', PLUGIN_DIR, '--settings', '--resume']);
}));

test('teamclaude run --statusline puts the plugin and the status line before claude\'s own arguments', () => withDirs(async ({ userDir, project }) => {
  const { argv, env, temp } = await runFakeClaude(userDir, project, ['--auto-fallback', '--statusline', '--', '--resume', 'abc']);
  assert.deepEqual(argv.slice(0, 3), ['--plugin-dir', PLUGIN_DIR, '--settings']);
  const settings = process.platform === 'win32' ? readFileSync(argv[3], 'utf8') : argv[3];
  if (process.platform === 'win32') assert.ok(argv[3].startsWith(temp), argv[3]);
  const { command } = JSON.parse(settings).statusLine;
  assert.match(command, / statusline$/);
  assert.deepEqual(argv.slice(4), ['--resume', 'abc']);
  // The status line command runs in the platform's shell (cmd.exe on Windows).
  const line = spawnSync(command, { shell: true, cwd: project, env, input: '{}', encoding: 'utf8', timeout: 30_000 });
  assert.equal(line.status, 0, line.stderr);
  assert.match(line.stdout, /teamclaude/);
}));

test('teamclaude run --no-surfaces passes claude\'s own arguments alone', () => withDirs(async ({ userDir, project }) => {
  assert.deepEqual((await runFakeClaude(userDir, project, ['--auto-fallback', '--no-surfaces', '--', '--resume', 'abc'])).argv, ['--resume', 'abc']);
  assert.deepEqual((await runFakeClaude(userDir, project, ['--no-surfaces', '--auto-fallback', '--resume'])).argv, ['--resume']);
}));

test('teamclaude\'s own status line is recognised in its installed and clone forms', () => {
  assert.ok(isTeamclaudeStatusLine('teamclaude statusline'));
  assert.ok(isTeamclaudeStatusLine('"/usr/bin/node" "/x/teamclaude/src/index.js" statusline --chain'));
  assert.ok(isTeamclaudeStatusLine('teamrouter statusline'));
  assert.ok(!isTeamclaudeStatusLine('omc-hud statusline'));
  assert.ok(!isTeamclaudeStatusLine('teamclaude status'));
  assert.ok(!isTeamclaudeStatusLine('node ~/.claude/statusline/index.js'), 'a HUD under a statusline/ folder is not ours');
});

test('on Windows the plugin path is quoted for cmd.exe and the settings go in a file', () => withDirs(async ({ userDir, project, env }) => {
  await writeFile(join(userDir, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'omc-hud', padding: 2 } }));
  const args = surfaceArgs([], project, env, 'win32', ON);
  assert.deepEqual(args.slice(0, 2), ['--plugin-dir', `"${PLUGIN_DIR}"`]);
  assert.equal(args[2], '--settings');
  assert.match(args[3], /^"[^"%]+\.json"$/);
  const { statusLine } = JSON.parse(readFileSync(args[3].slice(1, -1), 'utf8'));
  assert.match(statusLine.command, / statusline --chain$/);
  assert.ok(!statusLine.command.includes('\\'), 'paths in the command use /');
  assert.equal(statusLine.padding, 2);
  assert.deepEqual(surfaceArgs(['--settings', 'x.json'], project, env, 'win32'), ['--plugin-dir', `"${PLUGIN_DIR}"`]);
}));

test('cmdQuote keeps spaces and cmd.exe operators inside one argument, and refuses what cmd.exe would still change', () => {
  assert.equal(cmdQuote('C:\\Program Files (x86)\\a&b'), '"C:\\Program Files (x86)\\a&b"');
  assert.equal(cmdQuote('C:\\100%\\x'), null);
  assert.equal(cmdQuote('a"b'), null);
});
