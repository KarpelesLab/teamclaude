// The coding agents the owner has registered, and the runs that check them.
//
// An ACP agent is a program on this machine, not an account the proxy can
// rotate. What the proxy keeps for one is its launch command (`acpAgents` in
// the config), and what it can do with it is start it for a moment to read its
// name, its version and whether it is signed in (acp-client.js).
//
// Starting a program is the dangerous part, so adding one takes two steps.
// `prepare` checks the command and answers with the exact argument list and a
// one-time token; nothing is saved or started. `confirm` with that token saves
// exactly what was shown. The page shows the list between the two, so what the
// owner agrees to is what runs.
//
// A command from the built-in catalog is a fixed, known program. A command the
// owner typed is arbitrary, and a confirmation step cannot tell the owner at
// the page from another program on this machine calling the same routes (the
// proxy's own clients are coding agents with access to this port). So typed
// commands, and any environment the owner adds, are refused until
// `acpCustomCommands` is true in the config file, which only someone who can
// already write that file or run the CLI can set.

import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { safeLine } from './safe-text.js';
import { catalogEntry } from './provider-catalog.js';
import {
  AcpCommandError, validateAcpCommand, parseAcpCommandLine, validateAcpEnv, parseAcpEnvLines,
  formatAcpCommand, findProgram, maskAcpCommand, refuseSecretArgs, fetchesPackage,
} from './acp-command.js';
import { probeAcpAgent } from './acp-client.js';

/** The most agents the config may hold. */
export const MAX_ACP_AGENTS = 50;
/** How long a prepared command waits for its confirmation. */
export const ACP_CONFIRM_TTL_MS = 10 * 60 * 1000;
/** How many agents may be running a check or a sign-in at once. */
export const MAX_ACP_RUNS = 4;

const MAX_PENDING = 20;
const KEPT_RUNS = 50;
const CHECK_TIMEOUT_MS = 120_000;
const SIGNIN_TIMEOUT_MS = 300_000;

/** A request the owner must correct; the message is written for them. */
export class AcpAgentError extends Error {
  /**
   * @param {string} message
   * @param {number} [status]  the HTTP status the control route answers with
   */
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

/** What the owner is told when a typed command is refused. */
export const CUSTOM_COMMANDS_OFF =
  'Custom commands are turned off. To allow them, run "teamclaude acp custom on" on the machine the proxy runs on, then try again';

/**
 * @typedef {object} AcpAgentEntry
 * @property {string} id
 * @property {string} name
 * @property {string[]} command
 * @property {Record<string, string>} [env]
 * @property {string} [catalogId]
 * @property {string} [addedAt]
 */

/**
 * @param {readonly string[]} a
 * @param {readonly string[]} b
 */
function sameList(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * @param {Record<string, string>|undefined} a
 * @param {Record<string, string>|undefined} b
 */
function sameEnv(a, b) {
  const ka = Object.keys(a || {}).sort();
  const kb = Object.keys(b || {}).sort();
  return sameList(ka, kb) && ka.every((k) => /** @type {Record<string, string>} */ (a)[k] === /** @type {Record<string, string>} */ (b)[k]);
}

/**
 * The catalog's commands for an entry: the first spelling, then the alternates.
 * @param {string|undefined} catalogId
 * @returns {string[][]}
 */
export function catalogCommands(catalogId) {
  const acp = catalogEntry(catalogId)?.acp;
  return acp ? [acp.command, ...(acp.alternates || [])].map((c) => [...c]) : [];
}

/**
 * What the pages say about getting an agent's program: the catalog's install
 * command for one of its own agents, shown and never run, and whether a typed
 * command is one that downloads a package each time it starts.
 * @param {Pick<AcpAgentEntry, 'command'|'env'|'catalogId'>} agent
 * @param {boolean} custom
 * @returns {{ install: string|null, downloads: boolean }}
 */
function programNotes(agent, custom) {
  return {
    install: custom ? null : catalogEntry(agent.catalogId)?.acp?.install ?? null,
    downloads: fetchesPackage(agent.command),
  };
}

/**
 * The command that installs a registered agent's program, when the catalog
 * knows one. It is for showing to the owner; nothing here runs it.
 * @param {Pick<AcpAgentEntry, 'command'|'env'|'catalogId'>} agent
 * @returns {string|null}
 */
export function installHint(agent) {
  return programNotes(agent, isCustomAgent(agent)).install;
}

/**
 * Whether an agent runs a command the owner typed rather than one from the
 * catalog. An entry that names a catalog id and has since been edited in the
 * config file to run something else counts as typed.
 * @param {Pick<AcpAgentEntry, 'command'|'env'|'catalogId'>} agent
 */
export function isCustomAgent(agent) {
  const acp = catalogEntry(agent.catalogId)?.acp;
  if (!acp) return true;
  return !catalogCommands(agent.catalogId).some((c) => sameList(c, agent.command)) || !sameEnv(acp.env, agent.env);
}

/**
 * The agents a config holds. An entry that does not pass the command rules
 * (a hand edit) is left out, so nothing invalid can be started.
 * @param {Record<string, any>|null|undefined} config
 * @returns {AcpAgentEntry[]}
 */
export function listAcpAgents(config) {
  const raw = Array.isArray(config?.acpAgents) ? config.acpAgents : [];
  /** @type {AcpAgentEntry[]} */
  const agents = [];
  for (const item of raw.slice(0, MAX_ACP_AGENTS)) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !/^[a-f0-9]{8,32}$/.test(item.id)) continue;
    if (agents.some((a) => a.id === item.id)) continue;
    try {
      const env = validateAcpEnv(item.env);
      agents.push({
        id: item.id,
        name: cleanName(item.name) || item.id,
        command: validateAcpCommand(item.command),
        ...(Object.keys(env).length ? { env } : {}),
        ...(typeof item.catalogId === 'string' && catalogEntry(item.catalogId) ? { catalogId: item.catalogId } : {}),
        ...(typeof item.addedAt === 'string' ? { addedAt: safeLine(item.addedAt, 40) } : {}),
      });
    } catch (err) {
      if (!(err instanceof AcpCommandError)) throw err;
    }
  }
  return agents;
}

/**
 * A command as one line for a page or a log line, with anything that looks
 * like a credential hidden.
 * @param {readonly string[]} command
 * @returns {string}
 */
export function shownCommand(command) {
  return formatAcpCommand(maskAcpCommand(command));
}

/** @param {unknown} name */
function cleanName(name) {
  return typeof name === 'string' ? safeLine(name, 60) : '';
}

/**
 * Add an agent to a config object (the one `atomicConfigUpdate` hands over).
 * @param {Record<string, any>} config
 * @param {{ name: string, command: string[], env?: Record<string, string>, catalogId?: string }} spec
 * @param {{ now?: () => number, mintId?: () => string }} [opts]
 * @returns {AcpAgentEntry}
 */
export function addAcpAgent(config, spec, { now = Date.now, mintId = () => randomBytes(8).toString('hex') } = {}) {
  const name = cleanName(spec.name);
  if (!name) throw new AcpAgentError('give the agent a name');
  const command = validateAcpCommand(spec.command);
  // The last gate before a command is written down. A credential typed as an
  // argument would be shown and logged from then on, so it is not saved.
  try { refuseSecretArgs(command); } catch (err) { throw new AcpAgentError(/** @type {Error} */ (err).message); }
  const env = validateAcpEnv(spec.env);
  const existing = listAcpAgents(config);
  if (existing.length >= MAX_ACP_AGENTS) {
    throw new AcpAgentError(`${MAX_ACP_AGENTS} agents are registered already, which is the most allowed. Remove one first`);
  }
  if (existing.some((a) => a.name.toLowerCase() === name.toLowerCase())) {
    throw new AcpAgentError(`an agent named "${name}" is registered already. Choose another name, or remove that one first`);
  }
  const catalogId = spec.catalogId && catalogEntry(spec.catalogId)?.acp ? spec.catalogId : undefined;
  /** @type {AcpAgentEntry} */
  const entry = {
    id: mintId(),
    name,
    command,
    ...(Object.keys(env).length ? { env } : {}),
    ...(catalogId ? { catalogId } : {}),
    addedAt: new Date(now()).toISOString(),
  };
  if (isCustomAgent(entry) && config.acpCustomCommands !== true) throw new AcpAgentError(CUSTOM_COMMANDS_OFF, 403);
  // Rebuilt from the entries that passed the rules: a broken hand edit is
  // dropped here rather than carried along next to the new entry.
  config.acpAgents = [...existing, entry];
  return entry;
}

/**
 * Remove an agent from a config object.
 * @param {Record<string, any>} config
 * @param {unknown} id
 * @returns {AcpAgentEntry}
 */
export function removeAcpAgent(config, id) {
  const existing = listAcpAgents(config);
  const found = existing.find((a) => a.id === id);
  if (!found) throw new AcpAgentError('no agent with that id is registered', 404);
  config.acpAgents = existing.filter((a) => a.id !== id);
  if (!config.acpAgents.length) delete config.acpAgents;
  return found;
}

/**
 * Turn typed commands on or off in a config object.
 * @param {Record<string, any>} config
 * @param {boolean} on
 */
export function setAcpCustomCommands(config, on) {
  if (on) config.acpCustomCommands = true;
  else delete config.acpCustomCommands;
  return on;
}

/**
 * Read the two agent keys from the config file, and nothing else.
 *
 * `loadConfig` is the wrong reader for a running server to call per request:
 * it also re-applies the egress proxy setting and exits the process on a bad
 * one. A file that is missing or is not JSON reads as no agents and typed
 * commands off, which is the safe answer for both.
 *
 * @param {string} path
 * @returns {Promise<Record<string, any>|null>}
 */
export async function readAcpSettings(path) {
  try {
    const disk = JSON.parse(await readFile(path, 'utf-8'));
    if (!disk || typeof disk !== 'object') return null;
    return { acpAgents: disk.acpAgents, acpCustomCommands: disk.acpCustomCommands };
  } catch {
    return null;
  }
}

/**
 * The registry and its runs, behind the dashboard's routes and the CLI.
 */
export class AcpAgents {
  /**
   * @param {object} deps
   * @param {() => Promise<Record<string, any>|null>} deps.config  reads the config file. The
   *   file is read on each call, not a copy held in memory, so a change made
   *   from the CLI (turning typed commands off, say) holds from the next call
   * @param {(updater: (disk: Record<string, any>) => void) => Promise<any>} deps.update  atomicConfigUpdate
   * @param {typeof probeAcpAgent} [deps.probe]
   * @param {typeof findProgram} [deps.find]
   * @param {() => number} [deps.now]
   * @param {(event: { type: string, message: string }) => void} [deps.log]  every add, removal and start
   * @param {string} [deps.version]
   */
  constructor({ config, update, probe = probeAcpAgent, find = findProgram, now = Date.now, log = () => {}, version = '0' }) {
    this.config = config;
    this.update = update;
    this.probe = probe;
    this.find = find;
    this.now = now;
    this.log = log;
    this.version = version;
    /** @type {Map<string, { spec: { name: string, command: string[], env: Record<string, string>, catalogId?: string }, expiresAt: number }>} */
    this.pending = new Map();
    /** @type {Map<string, { id: string, agentId: string, action: 'check'|'signin', state: 'running'|'done', startedAt: number, finishedAt: number|null, result: Record<string, any>|null, controller: AbortController, done: Promise<void> }>} */
    this.runs = new Map();
    /** @type {Map<string, { at: number, action: 'check'|'signin', result: Record<string, any> }>} */
    this.last = new Map();
  }

  /** Whether the config allows commands the owner types. */
  async customAllowed() {
    return (await this.config())?.acpCustomCommands === true;
  }

  /**
   * The catalog command for an entry that exists on this machine: the first
   * spelling whose program is found, or the first spelling when none is.
   * @param {string} catalogId
   * @returns {Promise<{ command: string[], program: string|null }|null>}
   */
  async catalogCommand(catalogId) {
    const commands = catalogCommands(catalogId);
    if (!commands.length) return null;
    for (const command of commands) {
      const program = await this.find(command[0]);
      if (program) return { command, program };
    }
    return { command: commands[0], program: null };
  }

  /**
   * Step one of adding an agent: check the command and hold it for a
   * confirmation. Nothing is saved and nothing is started.
   * @param {Record<string, any>} body  `{catalogId}`, or `{command: [...]}` / `{commandLine}`
   *   with an optional `env` object or `envLines` text, and an optional `name`
   */
  async prepare(body) {
    /** @type {{ name: string, command: string[], env: Record<string, string>, catalogId?: string }} */
    let spec;
    try {
      if (body.catalogId != null) {
        const entry = catalogEntry(body.catalogId);
        const picked = entry?.acp ? await this.catalogCommand(entry.id) : null;
        if (!entry || !entry.acp || !picked) throw new AcpAgentError('that provider has no coding agent to register');
        spec = { name: cleanName(body.name) || entry.name, command: picked.command, env: { ...(entry.acp.env || {}) }, catalogId: entry.id };
      } else {
        const command = body.command != null ? validateAcpCommand(body.command) : parseAcpCommandLine(body.commandLine ?? '');
        refuseSecretArgs(command);
        const env = body.env != null ? validateAcpEnv(body.env) : parseAcpEnvLines(body.envLines);
        spec = { name: cleanName(body.name) || safeLine(command[0].split(/[\\/]/).pop() || 'agent', 60), command, env };
      }
    } catch (err) {
      if (err instanceof AcpCommandError) throw new AcpAgentError(err.message);
      throw err;
    }
    const custom = isCustomAgent(spec);
    if (custom && !(await this.customAllowed())) throw new AcpAgentError(CUSTOM_COMMANDS_OFF, 403);

    const now = this.now();
    for (const [token, held] of this.pending) if (held.expiresAt <= now) this.pending.delete(token);
    while (this.pending.size >= MAX_PENDING) this.pending.delete(/** @type {string} */ (this.pending.keys().next().value));
    const token = randomBytes(16).toString('hex');
    this.pending.set(token, { spec, expiresAt: now + ACP_CONFIRM_TTL_MS });
    return {
      token,
      expiresInSeconds: Math.round(ACP_CONFIRM_TTL_MS / 1000),
      name: spec.name,
      command: maskAcpCommand(spec.command),
      commandText: shownCommand(spec.command),
      ...this.envView(spec, custom),
      custom,
      program: await this.find(spec.command[0]),
      ...programNotes(spec, custom),
    };
  }

  /**
   * Step two: save exactly what `prepare` showed. A token works once.
   * @param {unknown} token
   */
  async confirm(token) {
    const held = typeof token === 'string' ? this.pending.get(token) : undefined;
    if (typeof token === 'string') this.pending.delete(token);
    if (!held || held.expiresAt <= this.now()) {
      throw new AcpAgentError('that confirmation has expired or was already used. Start again');
    }
    /** @type {AcpAgentEntry|undefined} */
    let saved;
    await this.update((disk) => { saved = addAcpAgent(disk, held.spec, { now: this.now }); });
    const agent = /** @type {AcpAgentEntry} */ (saved);
    this.log({ type: 'acp_added', message: `Coding agent "${agent.name}" registered: ${shownCommand(agent.command)}` });
    return { agent: await this.agentView(agent, await this.customAllowed()) };
  }

  /**
   * Remove a registered agent, stopping it first if it is running.
   * @param {unknown} id
   */
  async remove(id) {
    for (const run of this.runs.values()) if (run.agentId === id && run.state === 'running') run.controller.abort();
    /** @type {AcpAgentEntry|undefined} */
    let removed;
    await this.update((disk) => { removed = removeAcpAgent(disk, id); });
    const agent = /** @type {AcpAgentEntry} */ (removed);
    this.last.delete(agent.id);
    this.log({ type: 'acp_removed', message: `Coding agent "${agent.name}" removed` });
    return { removed: { id: agent.id, name: agent.name } };
  }

  /**
   * Start an agent for a check or a sign-in. Answers with a run id as soon as
   * the agent is started;
   * `status` says how it went.
   * @param {unknown} id
   * @param {{ action?: unknown, methodId?: unknown }} [opts]
   */
  async start(id, { action = 'check', methodId = null } = {}) {
    const config = await this.config();
    const agent = listAcpAgents(config).find((a) => a.id === id);
    if (!agent) throw new AcpAgentError('no agent with that id is registered', 404);
    if (action !== 'check' && action !== 'signin') throw new AcpAgentError('"action" must be "check" or "signin"');
    if (action === 'signin' && (typeof methodId !== 'string' || !methodId || methodId.length > 80)) {
      throw new AcpAgentError('choose one of the agent\'s sign-in methods first');
    }
    if (isCustomAgent(agent) && config?.acpCustomCommands !== true) throw new AcpAgentError(CUSTOM_COMMANDS_OFF, 403);
    const running = [...this.runs.values()].filter((r) => r.state === 'running');
    if (running.some((r) => r.agentId === agent.id)) throw new AcpAgentError('that agent is being checked already', 409);
    if (running.length >= MAX_ACP_RUNS) throw new AcpAgentError('too many agents are being checked at once. Wait for one to finish', 429);

    const runId = randomBytes(16).toString('hex');
    const controller = new AbortController();
    this.log({ type: 'acp_started', message: `Coding agent "${agent.name}" started (${action === 'signin' ? 'sign-in' : 'check'}): ${shownCommand(agent.command)}` });
    const run = {
      id: runId, agentId: agent.id, action: /** @type {'check'|'signin'} */ (action), state: /** @type {'running'|'done'} */ ('running'),
      startedAt: this.now(), finishedAt: /** @type {number|null} */ (null), result: /** @type {Record<string, any>|null} */ (null),
      controller, done: Promise.resolve(),
    };
    run.done = this.probe({
      command: agent.command,
      env: agent.env,
      authenticate: action === 'signin' ? /** @type {string} */ (methodId) : null,
      timeoutMs: action === 'signin' ? SIGNIN_TIMEOUT_MS : CHECK_TIMEOUT_MS,
      signal: controller.signal,
      clientVersion: this.version,
    }).catch((err) => {
      // probeAcpAgent reports what an agent does as a result; reaching here is
      // a fault of ours, and the page still needs an answer.
      console.error('[TeamClaude] ACP run failed:', /** @type {Error} */ (err).message);
      return { ok: false, failure: 'spawn-failed', message: 'the agent could not be checked; see the proxy log', agent: null, protocolVersion: null, authMethods: [], signedIn: null, authenticated: null, stderr: '' };
    }).then((result) => {
      run.state = 'done';
      run.finishedAt = this.now();
      run.result = result;
      this.last.set(agent.id, { at: run.finishedAt, action: run.action, result });
      this.log({ type: 'acp_finished', message: `Coding agent "${agent.name}" stopped: ${result.message || (result.ok ? 'answered' : 'no answer')}` });
      this.trimRuns();
    });
    this.runs.set(runId, run);
    return { run: runId, agent: agent.id, action: run.action };
  }

  /** Forget the oldest finished runs once there are more than are worth keeping. */
  trimRuns() {
    const finished = [...this.runs.values()].filter((r) => r.state === 'done');
    for (const run of finished.slice(0, Math.max(0, finished.length - KEPT_RUNS))) this.runs.delete(run.id);
  }

  /**
   * How a run is going.
   * @param {unknown} runId
   */
  status(runId) {
    const run = typeof runId === 'string' ? this.runs.get(runId) : undefined;
    if (!run) throw new AcpAgentError('no such run', 404);
    return {
      run: run.id, agent: run.agentId, action: run.action, state: run.state,
      startedAt: new Date(run.startedAt).toISOString(),
      ...(run.state === 'done' ? { finishedAt: new Date(/** @type {number} */ (run.finishedAt)).toISOString(), result: run.result } : {}),
    };
  }

  /**
   * How a run went, once it has finished. The CLI waits here; the page polls
   * `status` instead, so one slow agent holds no request open.
   * @param {unknown} runId
   */
  async wait(runId) {
    const run = typeof runId === 'string' ? this.runs.get(runId) : undefined;
    if (!run) throw new AcpAgentError('no such run', 404);
    await run.done;
    return this.status(runId);
  }

  /**
   * Stop a run. The agent is told to exit and then killed if it does not.
   * @param {unknown} runId
   */
  cancel(runId) {
    const run = typeof runId === 'string' ? this.runs.get(runId) : undefined;
    if (!run) throw new AcpAgentError('no such run', 404);
    const wasRunning = run.state === 'running';
    if (wasRunning) run.controller.abort();
    return { cancelled: wasRunning };
  }

  /** Stop every running agent; called when the proxy shuts down. */
  async stopAll() {
    const running = [...this.runs.values()].filter((r) => r.state === 'running');
    for (const run of running) run.controller.abort();
    await Promise.all(running.map((r) => r.done));
  }

  /**
   * The environment as a page may show it: the names always, and the values
   * only when they are the catalog's own public ones. A value the owner typed
   * may be a key and is never sent back.
   * @param {{ env?: Record<string, string> }} spec
   * @param {boolean} custom
   */
  envView(spec, custom) {
    const env = spec.env || {};
    return { envNames: Object.keys(env), ...(custom ? {} : { env }) };
  }

  /**
   * One registered agent, for the page.
   * @param {AcpAgentEntry} agent
   * @param {boolean} customAllowed
   */
  async agentView(agent, customAllowed) {
    const custom = isCustomAgent(agent);
    const running = [...this.runs.values()].find((r) => r.agentId === agent.id && r.state === 'running');
    const last = this.last.get(agent.id);
    return {
      id: agent.id,
      name: agent.name,
      // A registered command never has a credential in it, but the config
      // file can be edited by hand, and what is in it is still not shown.
      command: maskAcpCommand(agent.command),
      commandText: shownCommand(agent.command),
      ...this.envView(agent, custom),
      catalogId: agent.catalogId ?? null,
      custom,
      // A typed command registered while they were allowed stays listed when
      // they are turned off, and says why it will not start.
      blocked: custom && !customAllowed,
      addedAt: agent.addedAt ?? null,
      program: await this.find(agent.command[0]),
      ...programNotes(agent, custom),
      running: running ? running.id : null,
      last: last ? { at: new Date(last.at).toISOString(), action: last.action, ...last.result } : null,
    };
  }

  /** Every registered agent, for the page. */
  async view() {
    const config = await this.config();
    const allowed = config?.acpCustomCommands === true;
    return Promise.all(listAcpAgents(config).map((a) => this.agentView(a, allowed)));
  }
}
