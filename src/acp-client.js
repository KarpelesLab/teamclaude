// Starts an ACP agent and asks it who it is and whether it is signed in.
//
// The Agent Client Protocol is how an editor drives a coding-agent program:
// JSON-RPC 2.0, one message per line, over the program's stdin and stdout.
// This proxy is not an editor and never sends a prompt. It speaks just enough
// of the protocol to answer the two things the dashboard shows for an agent:
//
//   check    `initialize` (name, version, the sign-in methods it offers), then
//            `session/new` in an empty folder, which an agent that needs a
//            sign-in refuses with the protocol's auth-required error
//   sign in  `authenticate` with a method the agent offered, then the check
//
// The agent is given no file or terminal access, and any request it sends
// back is answered "method not found". It is started without a shell, in an
// empty temporary folder, and is stopped, with anything it started, as soon as
// the answer is in.

import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { safeLine } from './safe-text.js';
import { secretArgValues } from './acp-command.js';

/** The protocol version this client speaks. */
export const ACP_PROTOCOL_VERSION = 1;
/** JSON-RPC error an agent answers `session/new` with when nobody is signed in. */
export const ACP_AUTH_REQUIRED = -32000;

// One message may not be longer than this. An agent that writes more without
// a line break is not speaking the protocol, and the buffer must not grow
// without limit while it does.
const MAX_LINE_BYTES = 1024 * 1024;
// How much of the end of an agent's error output is kept. Exported so a test
// can place the cut where it wants it.
export const STDERR_KEEP = 4000;
const CUT_MARKER = '[earlier text left out]';
// The most this client queues for an agent that is not reading. Every request
// an agent sends gets a short refusal back, so an agent that keeps asking and
// never reads would otherwise make the proxy hold an ever longer queue.
const MAX_UNREAD_BYTES = 256 * 1024;
// A configured value shorter than this is not treated as a secret to hide in
// what the agent says: "1", "on" and "true" are settings, and hiding every
// "on" in a message would only garble it.
const MIN_SECRET_LENGTH = 6;
// How often the agent's process group is looked at while it is being stopped.
const GROUP_POLL_MS = 20;

/** Why an exchange with an agent ended early. Never leaves this module. */
class ProbeFailure extends Error {
  /**
   * @param {NonNullable<AcpProbeResult['failure']>} failure
   * @param {string} message
   */
  constructor(failure, message) {
    super(message);
    this.failure = failure;
  }
}

/**
 * @typedef {object} AcpAuthMethod
 * @property {string} id
 * @property {string} name
 * @property {string} description
 * @property {'agent'|'terminal'} type  a terminal method is a command the owner
 *   runs themselves; a client must not send `authenticate` for it
 */

/**
 * @typedef {object} AcpProbeResult
 * @property {boolean} ok  the agent started and answered `initialize`
 * @property {'not-found'|'spawn-failed'|'exited'|'timeout'|'cancelled'|'protocol'|null} failure
 * @property {string} message  one plain line saying what happened
 * @property {{ name: string, title: string, version: string }|null} agent
 * @property {number|null} protocolVersion
 * @property {AcpAuthMethod[]} authMethods
 * @property {boolean|null} signedIn  null when the agent's answer does not say
 * @property {boolean|null} authenticated  the outcome of `authenticate`, when it was sent
 * @property {string} stderr  the end of what the agent wrote to stderr, cleaned
 */

/**
 * The environment an agent is started with: the proxy's own, without the
 * variables that configure the proxy itself (a config path or a control key
 * is nothing an agent should be handed), plus the agent's extras.
 * @param {Record<string, string|undefined>} base
 * @param {Record<string, string>} [extra]
 * @returns {Record<string, string>}
 */
export function agentEnvironment(base, extra = {}) {
  /** @type {Record<string, string>} */
  const env = {};
  for (const [name, value] of Object.entries(base)) {
    if (value == null || /^(TEAMCLAUDE|TEAMROUTER)_/i.test(name)) continue;
    env[name] = value;
  }
  return { ...env, ...extra };
}

/**
 * Inherited variables whose values say where things are or which language to
 * use. They are in half of all error messages and are never a credential.
 */
const PLAIN_ENV = new Set([
  'PATH', 'HOME', 'USER', 'USERNAME', 'LOGNAME', 'SHELL', 'PWD', 'OLDPWD', 'LANG', 'LANGUAGE', 'TERM', 'COLORTERM',
  'TMPDIR', 'TMP', 'TEMP', 'TZ', 'HOSTNAME', 'DISPLAY', 'EDITOR', 'VISUAL', 'PAGER', 'SHLVL', '_',
  'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOMEDRIVE',
  'HOMEPATH', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA', 'OS', 'COMPUTERNAME',
]);

/**
 * The values an agent inherits that must not come back in what it says.
 *
 * An agent gets the proxy's environment, and the owner's shell may hold a key
 * for something else entirely, under any name and in any shape. So every
 * inherited value counts, apart from the plain ones above. The cost is that an
 * ordinary word which happens to be the value of some variable is hidden too.
 * A web address also gives up the password inside it, since an agent may print
 * only that part.
 * @param {Record<string, string|undefined>} base  the environment the proxy runs in
 * @returns {string[]}
 */
export function inheritedSecrets(base) {
  /** @type {string[]} */
  const values = [];
  for (const [name, value] of Object.entries(agentEnvironment(base))) {
    const upper = name.toUpperCase();
    if (PLAIN_ENV.has(upper) || upper.startsWith('LC_') || upper.startsWith('XDG_')) continue;
    values.push(value);
    const password = /^[a-z][a-z0-9+.-]*:\/\/[^/@:\s]*:([^/@\s]+)@/i.exec(value)?.[1];
    if (password) {
      values.push(password);
      try { values.push(decodeURIComponent(password)); } catch { /* not percent-encoded */ }
    }
  }
  return values;
}

/**
 * Mask anything that looks like a credential in text an agent printed, then
 * clean and shorten it. An agent's stderr is free text from another program
 * and may quote a token back; it is shown on a page and written to a log.
 * @param {unknown} text
 * @param {number} [max]
 * @returns {string}
 */
export function maskAgentText(text, max = 300) {
  const masked = String(text ?? '')
    .replace(/\b(?:bearer\s+|sk-|tc-|ghp_|github_pat_|xai-|eyJ)[\w.+/=-]+/gi, '[hidden]')
    .replace(/\b(?:[\w-]*(?:api[_-]?key|token|password|secret)|authorization)["']?\s*[:=]\s*("[^"]*"|'[^']*'|[^\s&,;]+)/gi, '[hidden]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[hidden]');
  return safeLine(masked, max);
}

/**
 * A cleaner for everything one agent says: its configured environment values
 * are taken out first, then `maskAgentText` hides what looks like a credential.
 *
 * The patterns alone are not enough. A key the owner gave the agent as a
 * setting can have any shape, and the agent is free to print it on stderr or
 * put it in its own name, where no pattern would recognise it.
 * @param {Record<string, string>} [env]  the agent's extra environment
 * @param {readonly string[]} [more]  other values to hide, such as a
 *   credential found among the command's arguments
 * @returns {(text: unknown, max?: number) => string}
 */
export function agentTextCleaner(env = {}, more = []) {
  // Longest first, so a value that contains another one is replaced whole.
  // A value of several lines, such as a private key, is also known line by
  // line: an agent prints it that way, and its error output is cut into
  // lines before it is cleaned, so the whole value would never match.
  const secrets = [...new Set([...Object.values(env), ...more]
    .filter((v) => typeof v === 'string')
    .flatMap((v) => (/[\r\n]/.test(v) ? [v, ...v.split(/\r?\n/).map((line) => line.trim())] : [v])))]
    .filter((v) => v.length >= MIN_SECRET_LENGTH)
    .sort((a, b) => b.length - a.length);
  return (text, max = 300) => {
    let cleaned = String(text ?? '');
    for (const secret of secrets) cleaned = cleaned.split(secret).join('[hidden]');
    return maskAgentText(cleaned, max);
  };
}

/**
 * The last lines of what was kept of an agent's error output, joined into one
 * line. Not yet cleaned: the caller hides the secrets in it.
 *
 * Only the end of the output is kept, so the first line of a cut text may be
 * the tail of a longer one. If a key started before the cut, what is left of
 * it matches neither the key nor any pattern, and nothing would hide it. So
 * that line is not shown at all, and a marker says something is missing.
 * @param {string} kept  the end of the error output
 * @param {boolean} cut  whether anything before it was thrown away
 * @returns {string}
 */
export function stderrTail(kept, cut) {
  const lines = kept.split(/\r?\n/);
  if (cut) lines[0] = CUT_MARKER;
  return lines.filter(Boolean).slice(-3).join(' | ');
}

/**
 * The sign-in methods an agent offers, cleaned for a page, each with the id
 * the agent really used. The cleaned id is what is shown and what a caller
 * names; the raw one is what `authenticate` must carry, and it stays here.
 * @param {unknown} raw
 * @param {(text: unknown, max?: number) => string} clean
 * @returns {Array<{ shown: AcpAuthMethod, rawId: string }>}
 */
function readAuthMethods(raw, clean) {
  if (!Array.isArray(raw)) return [];
  /** @type {Array<{ shown: AcpAuthMethod, rawId: string }>} */
  const methods = [];
  for (const m of raw.slice(0, 16)) {
    if (!m || typeof m !== 'object' || typeof m.id !== 'string' || !m.id) continue;
    methods.push({
      rawId: m.id,
      shown: {
        id: clean(m.id, 80),
        name: clean(typeof m.name === 'string' && m.name ? m.name : m.id, 80),
        description: clean(typeof m.description === 'string' ? m.description : '', 240),
        type: m.type === 'terminal' ? 'terminal' : 'agent',
      },
    });
  }
  return methods;
}

/**
 * Start an agent, run the check (and the sign-in step first, when a method is
 * named), stop the agent, and say what it answered. Never throws for anything
 * the agent does: a program that is missing, exits, hangs or talks nonsense
 * comes back as a result with `ok: false`.
 *
 * @param {object} opts
 * @param {readonly string[]} opts.command  the checked argument list
 * @param {Record<string, string>} [opts.env]  the agent's extra environment
 * @param {string|null} [opts.authenticate]  an auth method id to send first
 * @param {number} [opts.timeoutMs]  how long the whole exchange may take
 * @param {number} [opts.stopGraceMs]  how long the agent gets to exit by itself
 * @param {AbortSignal} [opts.signal]  cancels the run
 * @param {string} [opts.clientVersion]
 * @param {Record<string, string|undefined>} [opts.baseEnv]
 * @param {typeof spawn} [opts.spawnProcess]
 * @returns {Promise<AcpProbeResult>}
 */
export async function probeAcpAgent({
  command, env = {}, authenticate = null, timeoutMs = 120_000, stopGraceMs = 2000,
  signal, clientVersion = '0', baseEnv = process.env, spawnProcess = spawn,
}) {
  /** @type {AcpProbeResult} */
  const result = {
    ok: false, failure: null, message: '', agent: null, protocolVersion: null,
    authMethods: [], signedIn: null, authenticated: null, stderr: '',
  };
  const cancelledEarly = () => ({ ...result, failure: /** @type {const} */ ('cancelled'), message: 'cancelled before the agent was started' });
  if (signal?.aborted) return cancelledEarly();
  // An argument that looks like a credential is hidden as well: an agent may
  // print its own command line. So is what it inherits from the proxy.
  const clean = agentTextCleaner(env, [...secretArgValues(command), ...inheritedSecrets(baseEnv)]);

  // An empty folder of its own: an agent told to open a session reads the
  // folder it is pointed at, and the proxy's working folder is none of its
  // business.
  const cwd = await mkdtemp(join(tmpdir(), 'teamclaude-acp-'));
  // Making the folder took a moment, and a cancel that arrived in it has no
  // listener yet. Without this second look the agent would still be started.
  if (signal?.aborted) {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
    return cancelledEarly();
  }
  /** @type {import('node:child_process').ChildProcess} */
  let child;
  try {
    child = spawnProcess(command[0], command.slice(1), {
      shell: false,
      cwd,
      env: agentEnvironment(baseEnv, env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // Its own process group, so a wrapper such as npx is stopped together
      // with the agent it started.
      detached: process.platform !== 'win32',
    });
  } catch (err) {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
    return { ...result, failure: 'spawn-failed', message: `the program could not be started: ${clean(/** @type {Error} */ (err).message)}` };
  }

  let stderr = '';
  let stderrCut = false;
  let buffer = '';
  let nextId = 1;
  let exited = false;
  // Set once the exchange is over: nothing more is read from or written to
  // the agent while it is being stopped.
  let finished = false;
  /** @type {Map<number, { resolve: (m: Record<string, any>) => void }>} */
  const waiting = new Map();
  /** @type {(failure: NonNullable<AcpProbeResult['failure']>, message: string) => void} */
  let fail = () => {};
  /** @type {Promise<never>} */
  const failed = new Promise((_, reject) => { fail = (failure, message) => reject(new ProbeFailure(failure, message)); });
  failed.catch(() => {}); // a failure after the exchange finished has nobody waiting on it

  const send = (/** @type {Record<string, any>} */ message) => {
    if (exited || finished || !child.stdin || child.stdin.destroyed) return;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    // What the agent has not read yet waits in this process. An agent that
    // keeps sending requests and reads none of the answers is stopped here,
    // before that queue can grow without limit.
    if (child.stdin.writableLength > MAX_UNREAD_BYTES) {
      finished = true;
      fail('protocol', 'the program keeps sending requests and does not read the answers, which is not ACP');
    }
  };
  const request = (/** @type {string} */ method, /** @type {Record<string, any>} */ params) => {
    const id = nextId++;
    /** @type {Promise<Record<string, any>>} */
    const answered = new Promise((resolve) => { waiting.set(id, { resolve }); });
    send({ id, method, params });
    return Promise.race([answered, failed]);
  };
  const onLine = (/** @type {string} */ line) => {
    if (!line.trim()) return;
    let message;
    try { message = JSON.parse(line); } catch { return; } // a banner or a log line on stdout: not a message
    if (!message || typeof message !== 'object') return;
    if (typeof message.method === 'string') {
      // The agent asking the client for something (a file, a terminal, a
      // permission). This client offers none of it. A notification has no id
      // and gets no answer.
      if (message.id != null) send({ id: message.id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    const pending = waiting.get(message.id);
    if (pending) { waiting.delete(message.id); pending.resolve(message); }
  };

  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (/** @type {string} */ chunk) => {
    if (finished) return;
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      onLine(line);
      if (finished) { buffer = ''; return; }
    }
    if (buffer.length > MAX_LINE_BYTES) {
      buffer = '';
      fail('protocol', 'the program wrote more than 1 MB without a line break, which is not ACP');
    }
  });
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (/** @type {string} */ chunk) => {
    stderr += chunk;
    if (stderr.length <= STDERR_KEEP) return;
    stderr = stderr.slice(-STDERR_KEEP);
    stderrCut = true;
  });
  // A write to a program that has already gone raises EPIPE on the stream;
  // the exit handler reports that case.
  child.stdin?.on('error', () => {});
  child.stdout?.on('error', () => {});
  child.stderr?.on('error', () => {});

  /** @type {Promise<void>} */
  const gone = new Promise((resolve) => {
    child.once('error', (/** @type {NodeJS.ErrnoException} */ err) => {
      exited = true;
      if (err.code === 'ENOENT') fail('not-found', `"${safeLine(command[0], 80)}" was not found on this machine. Install it, or give its full path`);
      else fail('spawn-failed', `the program could not be started: ${clean(err.message)}`);
      resolve();
    });
    child.once('close', (code, sig) => {
      exited = true;
      fail('exited', `the program stopped before it answered (${sig ? `signal ${sig}` : `exit code ${code}`})`);
      resolve();
    });
  });

  const timer = setTimeout(() => fail('timeout', `the program did not answer within ${Math.round(timeoutMs / 1000)} seconds`), timeoutMs);
  timer.unref?.();
  const onAbort = () => fail('cancelled', 'cancelled');
  signal?.addEventListener('abort', onAbort, { once: true });
  // A signal that is already aborted never fires its event again.
  if (signal?.aborted) onAbort();

  try {
    const init = await request('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'teamclaude', title: 'TeamClaude', version: clientVersion },
    });
    if (init.error || !init.result || typeof init.result !== 'object') {
      throw new ProbeFailure('protocol', `the program refused the ACP handshake: ${clean(init.error?.message ?? 'no result')}`);
    }
    const info = init.result.agentInfo && typeof init.result.agentInfo === 'object' ? init.result.agentInfo : {};
    result.ok = true;
    result.protocolVersion = Number.isInteger(init.result.protocolVersion) ? init.result.protocolVersion : null;
    // The agent's own words about itself are text from another program like
    // any other: they are shown on a page and kept, so they are cleaned too.
    result.agent = {
      name: clean(typeof info.name === 'string' ? info.name : '', 80),
      title: clean(typeof info.title === 'string' ? info.title : '', 80),
      version: clean(typeof info.version === 'string' ? info.version : '', 40),
    };
    const methods = readAuthMethods(init.result.authMethods, clean);
    result.authMethods = methods.map((m) => m.shown);

    if (authenticate != null) {
      // The caller names a method by the id it was shown.
      const method = methods.find((m) => m.shown.id === authenticate);
      if (!method) {
        result.authenticated = false;
        result.message = 'the agent does not offer that sign-in method';
        return result;
      }
      if (method.shown.type === 'terminal') {
        result.authenticated = false;
        result.message = 'that sign-in method runs in a terminal. Run the agent\'s own sign-in command there, then check again';
        return result;
      }
      const auth = await request('authenticate', { methodId: method.rawId });
      result.authenticated = !auth.error;
      if (auth.error) {
        result.message = `the agent did not complete the sign-in: ${clean(auth.error.message ?? 'no reason given')}`;
        return result;
      }
    }

    const session = await request('session/new', { cwd, mcpServers: [] });
    if (!session.error && session.result && typeof session.result === 'object') {
      result.signedIn = true;
      result.message = 'the agent started and opened a session: it is signed in';
    } else if (session.error?.code === ACP_AUTH_REQUIRED) {
      result.signedIn = false;
      result.message = 'the agent started and says it needs a sign-in';
    } else {
      result.message = `the agent started, but would not open a session: ${clean(session.error?.message ?? 'no reason given')}`;
    }
    return result;
  } catch (err) {
    if (!(err instanceof ProbeFailure)) throw err; // a bug in this module, not something the agent did
    result.failure = err.failure;
    result.message = err.message;
    return result;
  } finally {
    finished = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    await stopAgent(child, gone, () => exited, stopGraceMs);
    result.stderr = clean(stderrTail(stderr, stderrCut));
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Whether any process is left in a process group. Signal 0 delivers nothing
 * and only reports. EPERM means a process is there that this user may not
 * signal, which still counts as there.
 * @param {number} pgid
 */
function groupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return /** @type {NodeJS.ErrnoException} */ (err).code === 'EPERM';
  }
}

/**
 * Stop an agent and everything it started: close its stdin (the protocol's
 * way to end), then signal its process group, then kill the group.
 *
 * The program this client started is often only a wrapper (`npx`, a shell
 * script) around the real agent. A wrapper that has exited says nothing about
 * what it left behind, so the group is looked at by itself: the stop is over
 * when the program is gone and its group is empty, not when the program
 * closes. A process that moved itself into a new session is out of the group
 * and out of reach; nothing short of a container can follow it.
 *
 * Windows has no process groups to signal, so only the program itself is
 * stopped there.
 * @param {import('node:child_process').ChildProcess} child
 * @param {Promise<void>} gone
 * @param {() => boolean} isGone
 * @param {number} graceMs
 */
async function stopAgent(child, gone, isGone, graceMs) {
  const pid = child.pid;
  const grouped = process.platform !== 'win32' && pid != null;
  const stopped = () => isGone() && !(grouped && groupAlive(/** @type {number} */ (pid)));
  const signalAll = (/** @type {NodeJS.Signals} */ sig) => {
    if (pid == null) return;
    try {
      if (grouped) process.kill(-pid, sig);
      else child.kill(sig);
    } catch {
      if (!isGone()) try { child.kill(sig); } catch { /* gone */ }
    }
  };
  // Wait for the stop, at most `ms`. The program's own exit is an event; its
  // group emptying is not, so the group is looked at every few milliseconds.
  const settle = async (/** @type {number} */ ms) => {
    const deadline = Date.now() + ms;
    while (!stopped()) {
      const left = deadline - Date.now();
      if (left <= 0) return;
      /** @type {NodeJS.Timeout|undefined} */
      let timer;
      const waited = new Promise((resolve) => { timer = setTimeout(resolve, Math.min(left, GROUP_POLL_MS)); });
      await (isGone() ? waited : Promise.race([gone, waited]));
      clearTimeout(timer);
    }
  };

  if (stopped()) return;
  // A program that is still there gets the polite stop first. Once it has
  // gone, closing its stdin tells nobody anything: what is left gets a signal.
  if (!isGone()) {
    try { child.stdin?.end(); } catch { /* already closed */ }
    await settle(graceMs);
  }
  for (const sig of /** @type {NodeJS.Signals[]} */ (['SIGTERM', 'SIGKILL'])) {
    if (stopped()) return;
    signalAll(sig);
    await settle(graceMs);
  }
}
