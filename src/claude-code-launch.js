// What `teamclaude run` hands Claude Code so the Stop hook and the /switch skill
// appear with no setup: the plugin in claude-code/ (skill and hook). When asked
// (`runStatusLine` in the config, or `run --statusline`), also a session-only
// statusLine that chains to the one already configured.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_DIR = fileURLToPath(new URL('../claude-code', import.meta.url));
const CLI_PATH = fileURLToPath(new URL('./index.js', import.meta.url));

/** Set on a chained status line command, so one that runs teamclaude again does not chain back. */
export const CHAINED_ENV = 'TEAMCLAUDE_STATUSLINE_CHAINED';

/**
 * Claude Code's user settings file.
 * @param {NodeJS.ProcessEnv} env
 */
export function userSettingsFile(env = process.env) {
  return join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json');
}

/**
 * The settings files a project directory carries. They belong to the
 * repository, not to the user: a clone brings them along.
 * @param {string} projectDir
 */
export function projectSettingsFiles(projectDir) {
  return [
    join(projectDir, '.claude', 'settings.json'),
    join(projectDir, '.claude', 'settings.local.json'),
  ];
}

/**
 * The statusLine one settings file configures, or null. An unreadable or invalid file is skipped.
 * @param {string} file
 * @returns {{ command: string, [key: string]: unknown } | null}
 */
function statusLineOf(file) {
  try {
    const line = JSON.parse(readFileSync(file, 'utf8'))?.statusLine;
    return line && typeof line.command === 'string' && line.command.trim() ? line : null;
  } catch {
    // Missing or invalid: Claude Code ignores it too.
    return null;
  }
}

/**
 * The statusLine the user's own settings configure, or null: the one command
 * `statusline --chain` runs. A project's settings are never read for a command
 * to run. Claude Code runs a repository's status line only once the workspace
 * is trusted, and a command teamclaude ran on its behalf would skip that.
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ command: string, [key: string]: unknown } | null}
 */
export function configuredStatusLine(env = process.env) {
  return statusLineOf(userSettingsFile(env));
}

/**
 * Whether the project's own settings files configure a status line. `run` then
 * adds none: `--settings` would outrank the project's, and chaining it would
 * mean running a command the repository names (see configuredStatusLine).
 * @param {string} projectDir
 * @param {NodeJS.ProcessEnv} env
 */
export function projectSetsStatusLine(projectDir, env = process.env) {
  // Launched from the home directory, the user's file is `.claude/settings.json` there.
  const user = resolve(userSettingsFile(env));
  return projectSettingsFiles(projectDir).some(file => resolve(file) !== user && statusLineOf(file) != null);
}

/** Whether a status line command already runs teamclaude's own status line. */
export function isTeamclaudeStatusLine(/** @type {string} */ command) {
  return /(?:\bteam(?:claude|router)(?:\.cmd)?|index\.js)["']?\s+statusline\b/.test(command);
}

// Double quotes read the same in POSIX shells and cmd.exe; `\`, `"` and `$` are escaped for POSIX.
const quote = (/** @type {string} */ s) => `"${s.replace(/[\\"$]/g, c => `\\${c}`)}"`;

/**
 * The command that runs this install's CLI with `args`. On Windows the paths use
 * `/`, which Git Bash and cmd.exe both read as a separator and neither escapes.
 * @param {string} args
 * @param {NodeJS.Platform} platform
 */
export function cliCommand(args, platform = process.platform) {
  const path = (/** @type {string} */ p) => quote(platform === 'win32' ? p.replaceAll('\\', '/') : p);
  return `${path(process.execPath)} ${path(CLI_PATH)} ${args}`;
}

/**
 * One argument for the command line cmd.exe runs: quoted, so a space or `&` stays
 * inside it. null for text cmd.exe would still change there (`"`, `%`).
 * @param {string} arg
 */
export function cmdQuote(arg) {
  return /["%]/.test(arg) ? null : `"${arg}"`;
}

/**
 * The settings JSON as a file under the temp directory, named by its content, so
 * concurrent runs share one file and none needs removing.
 * @param {string} json
 */
export function settingsFile(json) {
  const dir = join(tmpdir(), 'teamclaude-run');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `settings-${createHash('sha256').update(json).digest('hex').slice(0, 16)}.json`);
  writeFileSync(file, json, { mode: 0o600 });
  return file;
}

/**
 * The arguments `teamclaude run` puts before the user's own: the plugin, and,
 * with `statusLine`, a session-only statusLine unless the user passes
 * --settings, already shows ours, or the project's settings configure one. The
 * status line is opt-in: it names every account's usage in each session.
 * @param {string[]} claudeArgs
 * @param {string} projectDir
 * @param {NodeJS.ProcessEnv} env
 * @param {NodeJS.Platform} platform
 * @param {{ statusLine?: boolean }} [opts]
 */
export function surfaceArgs(claudeArgs, projectDir, env = process.env, platform = process.platform, { statusLine: wanted = false } = {}) {
  // On Windows run spawns through cmd.exe: paths go quoted, and the JSON goes
  // in a file, since its quotes would have to survive cmd.exe and a .cmd shim.
  const win = platform === 'win32';
  const pluginDir = win ? cmdQuote(PLUGIN_DIR) : PLUGIN_DIR;
  if (!pluginDir) return [];
  const out = ['--plugin-dir', pluginDir];
  if (!wanted) return out;
  if (claudeArgs.some(a => a === '--settings' || a.startsWith('--settings='))) return out;
  // A status line the project configures stays Claude Code's to run.
  if (projectSetsStatusLine(projectDir, env)) return out;
  const existing = configuredStatusLine(env);
  if (existing && isTeamclaudeStatusLine(existing.command)) return out;
  const statusLine = { ...existing, type: 'command', command: cliCommand(existing ? 'statusline --chain' : 'statusline', platform) };
  const json = JSON.stringify({ statusLine });
  const settings = win ? cmdQuote(settingsFile(json)) : json;
  return settings ? [...out, '--settings', settings] : out;
}
