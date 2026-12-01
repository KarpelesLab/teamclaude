// What `teamclaude run` hands Claude Code so the status line, the Stop hook and
// the /switch skill appear with no setup: the plugin in claude-code/ (skill and
// hook) and a session-only statusLine that chains to the one already configured.

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_DIR = fileURLToPath(new URL('../claude-code', import.meta.url));
const CLI_PATH = fileURLToPath(new URL('./index.js', import.meta.url));

/** Set on a chained status line command, so one that runs teamclaude again does not chain back. */
export const CHAINED_ENV = 'TEAMCLAUDE_STATUSLINE_CHAINED';

/**
 * Claude Code's settings files that can hold a statusLine, lowest precedence first.
 * @param {string} projectDir
 * @param {NodeJS.ProcessEnv} env
 */
export function settingsFiles(projectDir, env = process.env) {
  const userDir = env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  return [
    join(userDir, 'settings.json'),
    join(projectDir, '.claude', 'settings.json'),
    join(projectDir, '.claude', 'settings.local.json'),
  ];
}

/**
 * The statusLine the settings files configure, or null. An unreadable or invalid file is skipped.
 * @param {string} projectDir
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ command: string, [key: string]: unknown } | null}
 */
export function configuredStatusLine(projectDir, env = process.env) {
  let found = null;
  for (const file of settingsFiles(projectDir, env)) {
    try {
      const line = JSON.parse(readFileSync(file, 'utf8'))?.statusLine;
      if (line && typeof line.command === 'string' && line.command.trim()) found = line;
    } catch {
      // Missing or invalid: Claude Code ignores it too.
    }
  }
  return found;
}

/** Whether a status line command already runs teamclaude's own status line. */
export function isTeamclaudeStatusLine(/** @type {string} */ command) {
  return /(?:\bteam(?:claude|router)(?:\.cmd)?|index\.js)["']?\s+statusline\b/.test(command);
}

// Double quotes read the same in POSIX shells and cmd.exe; `\`, `"` and `$` are escaped for POSIX.
const quote = (/** @type {string} */ s) => `"${s.replace(/[\\"$]/g, c => `\\${c}`)}"`;

/** The command that runs this install's CLI with `args`. */
export function cliCommand(/** @type {string} */ args) {
  return `${quote(process.execPath)} ${quote(CLI_PATH)} ${args}`;
}

/**
 * The arguments `teamclaude run` puts before the user's own: the plugin, and a
 * session-only statusLine unless the user passes --settings or already shows ours.
 * @param {string[]} claudeArgs
 * @param {string} projectDir
 * @param {NodeJS.ProcessEnv} env
 * @param {NodeJS.Platform} platform
 */
export function surfaceArgs(claudeArgs, projectDir, env = process.env, platform = process.platform) {
  // shortcut: run spawns through cmd.exe on Windows, which splits a path with spaces and strips the JSON's quotes; quote for cmd to enable it there.
  if (platform === 'win32') return [];
  const out = ['--plugin-dir', PLUGIN_DIR];
  if (claudeArgs.some(a => a === '--settings' || a.startsWith('--settings='))) return out;
  const existing = configuredStatusLine(projectDir, env);
  if (existing && isTeamclaudeStatusLine(existing.command)) return out;
  const statusLine = { ...existing, type: 'command', command: cliCommand(existing ? 'statusline --chain' : 'statusline') };
  return [...out, '--settings', JSON.stringify({ statusLine })];
}
