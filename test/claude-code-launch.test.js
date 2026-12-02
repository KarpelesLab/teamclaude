import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { closedPort } from '../test-helpers/spawn-server.js';
import { PLUGIN_DIR, cmdQuote, configuredStatusLine, isTeamclaudeStatusLine, surfaceArgs } from '../src/claude-code-launch.js';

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

test('the project settings win over the user settings, and invalid files are skipped', () => withDirs(async ({ userDir, project, env }) => {
  assert.equal(configuredStatusLine(project, env), null);
  await writeFile(join(userDir, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'user-hud' } }));
  assert.equal(configuredStatusLine(project, env).command, 'user-hud');
  await writeFile(join(project, '.claude', 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'project-hud' } }));
  await writeFile(join(project, '.claude', 'settings.local.json'), '{ not json');
  assert.equal(configuredStatusLine(project, env).command, 'project-hud');
}));

test('with no status line configured, run adds the plugin and teamclaude\'s status line', () => withDirs(async ({ project, env }) => {
  const args = surfaceArgs(['--resume'], project, env);
  assert.deepEqual(args.slice(0, 2), ['--plugin-dir', PLUGIN_DIR]);
  const { statusLine } = settingsOf(args);
  assert.equal(statusLine.type, 'command');
  assert.match(statusLine.command, / statusline$/);
}));

test('an existing status line is chained, and its other fields kept', () => withDirs(async ({ userDir, project, env }) => {
  await writeFile(join(userDir, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'omc-hud', padding: 2 } }));
  const { statusLine } = settingsOf(surfaceArgs([], project, env));
  assert.match(statusLine.command, / statusline --chain$/);
  assert.equal(statusLine.padding, 2);
}));

test('no status line is added over teamclaude\'s own or over the user\'s --settings', () => withDirs(async ({ userDir, project, env }) => {
  assert.deepEqual(surfaceArgs(['--settings', 'x.json'], project, env), ['--plugin-dir', PLUGIN_DIR]);
  assert.deepEqual(surfaceArgs(['--settings={}'], project, env), ['--plugin-dir', PLUGIN_DIR]);
  await writeFile(join(userDir, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'teamclaude statusline' } }));
  assert.deepEqual(surfaceArgs([], project, env), ['--plugin-dir', PLUGIN_DIR]);
}));

test('teamclaude run puts the plugin and the status line before claude\'s own arguments', { skip: process.platform === 'win32' && 'fake claude is a POSIX script' }, () => withDirs(async ({ userDir, project }) => {
  const bin = join(userDir, 'bin');
  await mkdir(bin);
  const argvFile = join(userDir, 'argv.json');
  await writeFile(join(bin, 'claude'), `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));\n`, { mode: 0o755 });
  const configPath = join(userDir, 'config.json');
  await writeFile(configPath, JSON.stringify({ proxy: { port: await closedPort(), apiKey: 'tc-test' }, upstreamProxy: false, accounts: [{ name: 'a', type: 'apikey', apiKey: 'k' }] }));
  const cli = fileURLToPath(new URL('../src/index.js', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'run', '--auto-fallback', '--', '--resume', 'abc'], {
    cwd: project,
    env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, CLAUDE_CONFIG_DIR: userDir, TEAMCLAUDE_CONFIG: configPath, TEAMCLAUDE_DISABLE_AUTOUPDATE: '1' },
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr);
  const argv = JSON.parse(readFileSync(argvFile, 'utf8'));
  assert.deepEqual(argv.slice(0, 3), ['--plugin-dir', PLUGIN_DIR, '--settings']);
  assert.match(JSON.parse(argv[3]).statusLine.command, / statusline$/);
  assert.deepEqual(argv.slice(4), ['--resume', 'abc']);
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
  const args = surfaceArgs([], project, env, 'win32');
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
