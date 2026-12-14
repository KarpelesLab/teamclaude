// The rules for a command that starts an ACP agent.
//
// Starting a coding agent means running a program on the machine the proxy
// runs on, as the user the proxy runs as. So a command is never a string handed
// to a shell: it is a list of arguments, checked here, passed to the program
// as written. The owner may still type one line into the dashboard, and this
// module turns that line into the list without a shell: it splits on spaces
// and plain quotes, and refuses anything a shell would have interpreted (a
// pipe, a redirect, a variable, a glob) instead of guessing what was meant.
// What the owner is then shown, confirms and gets is one and the same list.

import { access, stat } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

/** The most arguments a command may have, the program included. */
export const MAX_ACP_ARGS = 32;
/** The longest one argument may be. */
export const MAX_ACP_ARG_LENGTH = 1024;
/** The most environment variables an agent may be given. */
export const MAX_ACP_ENV = 16;

/** A command or environment the owner must correct; the message is written for them. */
export class AcpCommandError extends Error {}

// C0 controls (NUL, newline and tab included), DEL and the C1 range: none of
// them belongs in an argument, and each one can hide what a command does when
// it is shown on a page or in a log.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * Check a command given as a list, and return a clean copy of it.
 * @param {unknown} command
 * @returns {string[]}
 */
export function validateAcpCommand(command) {
  if (!Array.isArray(command) || command.length === 0) {
    throw new AcpCommandError('the command is empty: give the program to start, then its arguments');
  }
  if (command.length > MAX_ACP_ARGS) {
    throw new AcpCommandError(`the command has ${command.length} parts; at most ${MAX_ACP_ARGS} are allowed`);
  }
  /** @type {string[]} */
  const argv = [];
  for (const part of command) {
    if (typeof part !== 'string') throw new AcpCommandError('every part of the command must be text');
    if (part.length > MAX_ACP_ARG_LENGTH) {
      throw new AcpCommandError(`one part of the command is longer than ${MAX_ACP_ARG_LENGTH} characters`);
    }
    if (CONTROL_CHARS.test(part)) {
      throw new AcpCommandError('the command contains a line break or another control character');
    }
    argv.push(part);
  }
  const program = argv[0];
  if (!program.trim()) throw new AcpCommandError('the program name is empty');
  if (program !== program.trim()) throw new AcpCommandError('the program name starts or ends with a space');
  if (program.startsWith('-')) {
    throw new AcpCommandError('the command must start with the program to run, not with an option');
  }
  // A bare name is looked up on PATH; a full path is used as written. A
  // relative path ("./agent", "bin/agent") would be resolved against whatever
  // folder the proxy happened to be started in, so it is refused.
  if (/[\\/]/.test(program) && !isAbsolute(program)) {
    throw new AcpCommandError(`"${program}" is a relative path: use the program's name (found on PATH) or its full path`);
  }
  return argv;
}

// What a shell would act on outside quotes. The parser refuses each of these
// rather than passing it through, because the owner who typed `a | b` meant a
// pipe, and an agent started with a literal "|" argument is not what they
// confirmed in their head.
const SHELL_ONLY = new Map([
  ['|', 'a pipe (|)'], ['&', 'an ampersand (&)'], [';', 'a semicolon (;)'],
  ['<', 'a redirect (<)'], ['>', 'a redirect (>)'], ['(', 'a bracket'], [')', 'a bracket'],
  ['{', 'a brace'], ['}', 'a brace'], ['*', 'a wildcard (*)'], ['?', 'a wildcard (?)'],
]);

/**
 * Turn one typed line into the list of arguments, without a shell.
 *
 * Words are split on spaces. Single and double quotes group a word that has
 * spaces in it, and nothing inside quotes is special except `$` and a backtick
 * inside double quotes, which a shell would expand. A backslash is an ordinary
 * character (Windows paths have them), so there are no escapes.
 * @param {unknown} line
 * @returns {string[]}
 */
export function parseAcpCommandLine(line) {
  if (typeof line !== 'string') throw new AcpCommandError('the command must be text');
  if (CONTROL_CHARS.test(line.replace(/\t/g, ' '))) {
    throw new AcpCommandError('the command must be one line, without line breaks');
  }
  const refuse = (/** @type {string} */ what) => new AcpCommandError(
    `the command contains ${what}, which only a shell understands. Give the program and its arguments only`);
  /** @type {string[]} */
  const words = [];
  let word = '';
  let inWord = false;
  /** @type {string|null} */
  let quote = null;
  for (const ch of line) {
    if (quote) {
      if (ch === quote) { quote = null; continue; }
      if (quote === '"' && (ch === '$' || ch === '`')) throw refuse(ch === '$' ? 'a variable ($)' : 'a backtick');
      word += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; inWord = true; continue; }
    if (ch === ' ' || ch === '\t') {
      if (inWord) { words.push(word); word = ''; inWord = false; }
      continue;
    }
    if (ch === '$') throw refuse('a variable ($)');
    if (ch === '`') throw refuse('a backtick');
    const shellOnly = SHELL_ONLY.get(ch);
    if (shellOnly) throw refuse(shellOnly);
    if (!inWord && ch === '#') throw refuse('a comment (#)');
    if (!inWord && ch === '~') throw new AcpCommandError('the command contains ~, which only a shell expands. Write the full path instead');
    word += ch;
    inWord = true;
  }
  if (quote) throw new AcpCommandError(`the command has an opening ${quote} without a closing one`);
  if (inWord) words.push(word);
  if (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) {
    throw new AcpCommandError('the command starts with a variable assignment. Put environment variables in the environment field instead');
  }
  return validateAcpCommand(words);
}

/**
 * Check the extra environment an agent is started with, and return a clean copy.
 * @param {unknown} env
 * @returns {Record<string, string>}
 */
export function validateAcpEnv(env) {
  if (env == null) return {};
  if (typeof env !== 'object' || Array.isArray(env)) {
    throw new AcpCommandError('the environment must be a set of NAME and value pairs');
  }
  const entries = Object.entries(env);
  if (entries.length > MAX_ACP_ENV) {
    throw new AcpCommandError(`at most ${MAX_ACP_ENV} environment variables are allowed`);
  }
  /** @type {Record<string, string>} */
  const clean = {};
  for (const [name, value] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) {
      throw new AcpCommandError('an environment variable name may hold letters, digits and underscores only, and must not start with a digit');
    }
    if (typeof value !== 'string' || value.length > MAX_ACP_ARG_LENGTH || CONTROL_CHARS.test(value)) {
      throw new AcpCommandError(`the value of ${name} must be one line of text, at most ${MAX_ACP_ARG_LENGTH} characters`);
    }
    clean[name] = value;
  }
  return clean;
}

/**
 * Environment given as lines of NAME=value, as the dashboard's field sends it.
 * @param {unknown} text
 * @returns {Record<string, string>}
 */
export function parseAcpEnvLines(text) {
  if (text == null || text === '') return {};
  if (typeof text !== 'string') throw new AcpCommandError('the environment must be text, one NAME=value per line');
  /** @type {Record<string, string>} */
  const env = {};
  for (const raw of text.split(/\r?\n/)) {
    const row = raw.trim();
    if (!row) continue;
    const eq = row.indexOf('=');
    if (eq <= 0) throw new AcpCommandError('each environment line must look like NAME=value');
    env[row.slice(0, eq).trim()] = row.slice(eq + 1);
  }
  return validateAcpEnv(env);
}

/**
 * A command as one line a person can read and compare: an argument with a
 * space or a quote in it is shown quoted, so two arguments never read as one.
 * This is for display only and is never parsed or run.
 * @param {readonly string[]} argv
 * @returns {string}
 */
export function formatAcpCommand(argv) {
  return argv.map((arg) => {
    if (arg !== '' && !/[\s"']/.test(arg)) return arg;
    return arg.includes('"') && !arg.includes("'") ? `'${arg}'` : `"${arg}"`;
  }).join(' ');
}

/** What stands in for a value that is not shown. */
/** Programs whose whole job is to fetch a package and run it. */
const PACKAGE_RUNNERS = new Set(['npx', 'bunx', 'pnpx', 'uvx', 'pipx']);
/** Package managers, and the sub-commands of theirs that do the same. */
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'uv', 'deno']);
const RUNNER_VERBS = new Set(['exec', 'x', 'dlx', 'run', 'tool']);

/**
 * Whether a command fetches a package before it runs one (`npx agent`,
 * `pnpm dlx agent`). Starting such a command can download code, and the
 * things that code depends on, that nobody looked at. The built-in list has
 * none, and a typed one is shown with a warning.
 * @param {readonly string[]} argv
 * @returns {boolean}
 */
export function fetchesPackage(argv) {
  const program = String(argv[0] ?? '').split(/[\\/]/).pop()?.toLowerCase().replace(/\.(?:cmd|exe|bat|ps1)$/, '') ?? '';
  if (PACKAGE_RUNNERS.has(program)) return true;
  return PACKAGE_MANAGERS.has(program) && RUNNER_VERBS.has(String(argv.slice(1).find((a) => !a.startsWith('-')) ?? '').toLowerCase());
}

const HIDDEN = '[hidden]';

// An option or NAME whose value is a credential: `--api-key`, `-token`,
// `OPENAI_API_KEY`, `--client-secret`. The name must end there, so a plain
// setting such as `--max-tokens` or `--token-limit` is not taken for one.
const SECRET_NAME = /(?:^|[-_.])(?:(?:api|access|secret|private|auth)[-_]?key|apikey|token|password|passwd|secret|credentials?)$/i;

// A value that is a credential whatever it is called: the well-known key
// prefixes and a signed token.
const SECRET_VALUE = /^(?:bearer\s+\S|(?:sk-|ghp_|gho_|github_pat_|xai-|eyJ)[\w.+/=-]{4,})/i;

// A web address that carries a password: scheme://user:password@host. It may
// be the whole argument or the value of an option (`--url=https://...`).
const URL_WITH_PASSWORD = /([a-z][a-z0-9+.-]*:\/\/[^/@:\s]*:)[^/@\s]+@/i;

/**
 * Where a command carries what looks like a credential. Each match says which
 * argument, how much of it may still be shown, and what to call it in a
 * message (never the value).
 *
 * This is a best guess from names and shapes. It finds the usual ways a key
 * ends up on a command line; it cannot find a key with an unknown shape given
 * to an option with an unknown name.
 * @param {readonly string[]} argv
 * @returns {Array<{ index: number, keep: string, tail: string, what: string }>}
 */
export function findSecretArgs(argv) {
  /** @type {Array<{ index: number, keep: string, tail: string, what: string }>} */
  const found = [];
  // The program itself (index 0) is a name or a path, never a value.
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    const url = URL_WITH_PASSWORD.exec(arg);
    if (url) {
      const end = url.index + url[0].length - 1;
      found.push({ index: i, keep: arg.slice(0, url.index + url[1].length), tail: arg.slice(end), what: 'a password inside a web address' });
      continue;
    }
    const eq = arg.indexOf('=');
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    const named = /^-{0,2}[A-Za-z][\w.-]*$/.test(name) && SECRET_NAME.test(name);
    if (eq > 0 && eq < arg.length - 1 && (named || SECRET_VALUE.test(arg.slice(eq + 1)))) {
      found.push({ index: i, keep: arg.slice(0, eq + 1), tail: '', what: `the value of ${name}` });
      continue;
    }
    if (SECRET_VALUE.test(arg)) { found.push({ index: i, keep: '', tail: '', what: 'a key or token' }); continue; }
    // `--api-key VALUE`: the value is the next argument, unless that is
    // another option.
    if (eq < 0 && named && arg.startsWith('-') && i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
      found.push({ index: i + 1, keep: '', tail: '', what: `the value of ${arg}` });
      i++;
    }
  }
  return found;
}

/**
 * The values `findSecretArgs` found, as text, so that what an agent prints can
 * have them taken out as well.
 * @param {readonly string[]} argv
 * @returns {string[]}
 */
export function secretArgValues(argv) {
  return findSecretArgs(argv).map((f) => argv[f.index].slice(f.keep.length, argv[f.index].length - f.tail.length));
}

/**
 * A copy of a command that is safe to show and to log: every value that looks
 * like a credential is replaced. The command that is run is never this copy.
 * @param {readonly string[]} argv
 * @returns {string[]}
 */
export function maskAcpCommand(argv) {
  const shown = [...argv];
  for (const f of findSecretArgs(argv)) shown[f.index] = `${f.keep}${HIDDEN}${f.tail}`;
  return shown;
}

/**
 * Refuse a command that carries a credential as an argument.
 *
 * An argument is shown on the page, written to the event log and visible to
 * every program on the machine while the agent runs. A setting (an environment
 * variable) is stored, handed to the agent, and shown by name only.
 * @param {readonly string[]} argv
 */
export function refuseSecretArgs(argv) {
  const [first] = findSecretArgs(argv);
  if (!first) return;
  throw new AcpCommandError(
    `argument ${first.index} looks like a password, key or token (${first.what}). `
    + 'A command line is shown and logged, so do not put it there. '
    + 'Give it to the agent as a setting instead (NAME=value), which is stored and never shown or logged');
}

/**
 * Where a program would be started from: its full path when it is one, or the
 * first match on PATH. Nothing is run to find out, only looked up, so this is
 * safe to call for a command nobody has confirmed yet.
 * @param {string} program
 * @param {{ env?: Record<string, string|undefined>, platform?: string }} [opts]
 * @returns {Promise<string|null>}
 */
export async function findProgram(program, { env = process.env, platform = process.platform } = {}) {
  if (typeof program !== 'string' || !program) return null;
  // Windows finds `agent.exe` and `agent.cmd` for `agent`; everywhere else the
  // name is the file.
  const suffixes = platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  /** @type {string[]} */
  let folders;
  if (isAbsolute(program)) folders = [''];
  else if (/[\\/]/.test(program)) return null;
  else folders = String(env.PATH || env.Path || '').split(delimiter).filter(Boolean);
  for (const folder of folders) {
    for (const suffix of suffixes) {
      const candidate = (folder ? join(folder, program) : program) + suffix;
      try {
        if (!(await stat(candidate)).isFile()) continue;
        if (platform !== 'win32') await access(candidate, fsConstants.X_OK);
        return candidate;
      } catch { /* not here; keep looking */ }
    }
  }
  return null;
}
