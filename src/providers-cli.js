// `teamclaude providers` and `teamclaude acp`: the sign-in popup's two new
// kinds from a terminal.
//
// The dashboard can only register a coding agent from a browser on this
// machine, and can never turn typed commands on. This is the other way in, for
// a headless machine and for the one switch that is deliberately not reachable
// over HTTP (`acp custom on`). Both go through the same AcpAgents class as the
// routes, so the checks are the ones the dashboard gets.
//
// Everything the commands touch is passed in, so the tests drive them with a
// fake agent and a config held in memory.

import { PROVIDER_CATALOG, searchCatalog, entryKinds } from './provider-catalog.js';
import { AcpAgentError, listAcpAgents, setAcpCustomCommands, isCustomAgent, installHint } from './acp-agents.js';
import { formatAcpCommand, maskAcpCommand } from './acp-command.js';

export const PROVIDERS_USAGE = [
  'Usage: teamclaude providers [text]          List what can be signed in and how; text narrows the list',
].join('\n');

export const ACP_USAGE = [
  'Usage: teamclaude acp list                              List the registered coding agents',
  '       teamclaude acp add <provider> [--name NAME] [--yes]',
  '                                                        Register an agent from the built-in list (see: teamclaude providers)',
  '       teamclaude acp add [--name NAME] [--env NAME=value ...] [--yes] -- <program> [args ...]',
  '                                                        Register any ACP agent by its command (needs: acp custom on)',
  '       teamclaude acp check <id|name>                   Start the agent for a moment and say whether it answers and is signed in',
  '       teamclaude acp remove <id|name>                  Take an agent off the list',
  '       teamclaude acp custom [on|off]                   Allow or refuse commands you type; off by default',
].join('\n');

/** What each kind of provider means, in the words the listing uses. */
const KIND_LABEL = Object.freeze({
  signin: 'sign in with your subscription',
  backend: 'paste an API key',
  acp: 'coding agent (registered and checked, not routed)',
  unsupported: 'not possible',
});

/**
 * @typedef {object} CliIo
 * @property {(line: string) => void} out
 * @property {(line: string) => void} err
 * @property {(question: string) => Promise<string>} ask  one line from the terminal
 */

/**
 * The lines `teamclaude providers` prints for a list of catalog entries.
 * @param {readonly import('./provider-catalog.js').CatalogEntry[]} entries
 * @returns {string[]}
 */
export function providerLines(entries) {
  /** @type {string[]} */
  const lines = [];
  for (const entry of entries) {
    lines.push(`${entry.name}  (${entry.id})`);
    lines.push(`  ${entry.about}`);
    for (const kind of entryKinds(entry)) {
      if (kind === 'signin') {
        const flag = entry.signin === 'claude' ? '' : ` --${entry.signin}`;
        lines.push(`  ${KIND_LABEL.signin}: teamclaude login${flag}, or the dashboard's Sign in button`);
      } else if (kind === 'backend' && entry.backend) {
        lines.push(`  ${KIND_LABEL.backend}: in the dashboard's Sign in popup. Requests go to ${entry.backend.upstream}`);
      } else if (kind === 'acp' && entry.acp) {
        lines.push(`  ${KIND_LABEL.acp}: teamclaude acp add ${entry.id}   runs: ${formatAcpCommand(entry.acp.command)}`);
        // TeamClaude starts the program and never fetches it.
        if (entry.acp.install) lines.push(`    if that program is missing, install it yourself: ${entry.acp.install}`);
      }
    }
    if (entry.unsupported) lines.push(`  ${KIND_LABEL.unsupported}: ${entry.unsupported}`);
    lines.push('');
  }
  return lines;
}

/**
 * `teamclaude providers [text]`.
 * @param {string[]} args  the words after `providers`
 * @param {Pick<CliIo, 'out'|'err'>} io
 * @returns {number} the exit code
 */
export function runProvidersCommand(args, io) {
  if (args.some((a) => a === '--help' || a === '-h')) { io.out(PROVIDERS_USAGE); return 0; }
  const text = args.filter((a) => !a.startsWith('-')).join(' ');
  const entries = searchCatalog(text, PROVIDER_CATALOG);
  if (!entries.length) {
    io.err(`No provider matches "${text}". Run "teamclaude providers" for the whole list.`);
    return 1;
  }
  for (const line of providerLines(entries)) io.out(line);
  io.out('Any other ACP agent: teamclaude acp add -- <program> [args ...]   (after: teamclaude acp custom on)');
  return 0;
}

/**
 * Split `acp add`'s words into its options and the command after `--`.
 * @param {string[]} args
 * @returns {{ name: string|null, env: Record<string, string>, yes: boolean, words: string[], command: string[]|null, error: string|null }}
 */
export function parseAcpAddArgs(args) {
  const dash = args.indexOf('--');
  const head = dash === -1 ? args : args.slice(0, dash);
  const command = dash === -1 ? null : args.slice(dash + 1);
  /** @type {Record<string, string>} */
  const env = {};
  /** @type {string[]} */
  const words = [];
  let name = null;
  let yes = false;
  let error = null;
  for (let i = 0; i < head.length; i++) {
    const word = head[i];
    if (word === '--yes' || word === '-y') yes = true;
    else if (word === '--name') {
      name = head[++i] ?? null;
      if (name == null) error = '--name needs a value';
    } else if (word === '--env') {
      const pair = head[++i] ?? '';
      const eq = pair.indexOf('=');
      if (eq < 1) error = '--env needs NAME=value';
      else env[pair.slice(0, eq)] = pair.slice(eq + 1);
    } else if (word.startsWith('-')) error = `unknown option ${word}`;
    else words.push(word);
  }
  return { name, env, yes, words, command, error };
}

/**
 * The registered agent an id or a name refers to.
 * @param {Record<string, any>|null} config
 * @param {string} ref
 */
function findAgent(config, ref) {
  const agents = listAcpAgents(config);
  const lower = ref.toLowerCase();
  return agents.find((a) => a.id === ref) || agents.find((a) => a.name.toLowerCase() === lower) || null;
}

/**
 * The lines that say how a check went.
 * @param {Record<string, any>} result  what probeAcpAgent answered
 * @returns {string[]}
 */
export function checkLines(result) {
  if (!result.ok) return [`It did not answer: ${result.message || result.failure || 'no reason given'}`];
  const agent = result.agent;
  const lines = [`It answered${agent?.name ? ` as ${agent.title || agent.name}${agent.version ? ` ${agent.version}` : ''}` : ''}.`];
  if (result.signedIn === true) lines.push('Signed in: yes');
  else if (result.signedIn === false) {
    lines.push('Signed in: no');
    const methods = Array.isArray(result.authMethods) ? result.authMethods : [];
    for (const m of methods) lines.push(`  sign-in method: ${m.name || m.id}${m.type === 'terminal' ? ' (run the agent itself in a terminal to use this one)' : ''}`);
  } else lines.push('Signed in: the agent did not say');
  return lines;
}

/**
 * `teamclaude acp <sub> ...`.
 *
 * @param {string[]} args  the words after `acp`
 * @param {object} deps
 * @param {import('./acp-agents.js').AcpAgents} deps.agents
 * @param {() => Promise<Record<string, any>|null>} deps.config  the agent keys, read from the file
 * @param {(updater: (disk: Record<string, any>) => void) => Promise<any>} deps.update  atomicConfigUpdate
 * @param {CliIo} deps.io
 * @param {boolean} [deps.interactive]  whether a question can be answered; without it `add` needs --yes
 * @returns {Promise<number>} the exit code
 */
export async function runAcpCommand(args, { agents, config, update, io, interactive = true }) {
  const sub = args[0] ?? 'list';
  const rest = args.slice(1);
  try {
    if (sub === 'list') {
      const [list, settings] = await Promise.all([agents.view(), config()]);
      if (!list.length) io.out('No coding agents are registered. See "teamclaude providers" for the ones that can be added.');
      for (const a of list) {
        io.out(`${a.name}  (${a.id})`);
        io.out(`  runs: ${a.commandText}`);
        if (a.envNames.length) io.out(`  with: ${a.envNames.join(', ')}`);
        io.out(`  program: ${a.program || 'not found on this machine'}`);
        if (!a.program && a.install) io.out(`  to install it: ${a.install}`);
        if (a.downloads) io.out('  note: this command downloads a package from the internet when it starts');
        if (a.blocked) io.out('  will not start: typed commands are turned off (teamclaude acp custom on)');
      }
      io.out(`Typed commands: ${settings?.acpCustomCommands === true ? 'on' : 'off'}`);
      return 0;
    }

    if (sub === 'custom') {
      const word = rest[0];
      if (word === undefined) {
        io.out(`Typed commands are ${(await config())?.acpCustomCommands === true ? 'on' : 'off'}.`);
        return 0;
      }
      if (word !== 'on' && word !== 'off') { io.err(ACP_USAGE); return 1; }
      await update((disk) => { setAcpCustomCommands(disk, word === 'on'); });
      if (word === 'on') {
        io.out('Typed commands are on. Any command you register runs as you, with your files and logins, each time the agent is checked.');
        io.out('Only register a command you would run in this terminal yourself. Turn it back off with: teamclaude acp custom off');
      } else {
        const typed = listAcpAgents(await config()).filter(isCustomAgent);
        io.out('Typed commands are off.');
        if (typed.length) io.out(`${typed.length} registered agent(s) use a typed command and will not start until it is on again: ${typed.map((a) => a.name).join(', ')}`);
      }
      return 0;
    }

    if (sub === 'add') {
      const parsed = parseAcpAddArgs(rest);
      const fromCatalog = parsed.command === null;
      if (parsed.error || (fromCatalog ? parsed.words.length !== 1 : parsed.words.length !== 0)) {
        if (parsed.error) io.err(parsed.error);
        io.err(ACP_USAGE);
        return 1;
      }
      if (fromCatalog && Object.keys(parsed.env).length) {
        io.err('--env is for a command you type after "--". An agent from the built-in list runs with its own fixed settings.');
        return 1;
      }
      const held = await agents.prepare(fromCatalog
        ? { catalogId: parsed.words[0], name: parsed.name }
        : { command: parsed.command, env: parsed.env, name: parsed.name });
      io.out(`This registers "${held.name}". Checking it will run this program on this machine, as you:`);
      io.out('');
      held.command.forEach((/** @type {string} */ word, /** @type {number} */ i) => io.out(`  ${i === 0 ? 'program ' : `argument ${i}`}: ${JSON.stringify(word)}`));
      if (held.envNames.length) io.out(`  with these variables set: ${held.envNames.join(', ')}`);
      io.out(`  program found at: ${held.program || 'not found on this machine yet'}`);
      if (!held.program && held.install) io.out(`  to install it, run this yourself: ${held.install}`);
      if (held.downloads) {
        io.out('');
        io.out('  Warning: this command downloads a package from the internet and runs it, each time it starts.');
        io.out('  TeamClaude cannot check what is downloaded. Installing the program once and naming it here is safer.');
      }
      io.out('');
      if (!parsed.yes) {
        if (!interactive) { io.err('Nothing was registered: confirm with --yes when there is no terminal to ask on.'); return 1; }
        const answer = (await io.ask('Register it? [y/N] ')).trim().toLowerCase();
        if (answer !== 'y' && answer !== 'yes') { io.out('Nothing was registered.'); return 1; }
      }
      const { agent } = await agents.confirm(held.token);
      io.out(`Registered "${agent.name}" (${agent.id}). Check it with: teamclaude acp check ${agent.id}`);
      return 0;
    }

    if (sub === 'remove' || sub === 'rm' || sub === 'check') {
      if (rest.length !== 1) { io.err(ACP_USAGE); return 1; }
      const agent = findAgent(await config(), rest[0]);
      if (!agent) { io.err(`No registered agent has the id or name "${rest[0]}". See: teamclaude acp list`); return 1; }
      if (sub !== 'check') {
        await agents.remove(agent.id);
        io.out(`Removed "${agent.name}". The program itself and its login are untouched.`);
        return 0;
      }
      io.out(`Starting "${agent.name}": ${formatAcpCommand(maskAcpCommand(agent.command))}`);
      const { run } = await agents.start(agent.id, { action: 'check' });
      const status = await agents.wait(run);
      const result = status.result || {};
      for (const line of checkLines(result)) io.out(line);
      const install = result.failure === 'not-found' ? installHint(agent) : null;
      if (install) io.out(`To install it, run this yourself: ${install}`);
      return result.ok ? 0 : 1;
    }

    io.err(ACP_USAGE);
    return sub === 'help' || sub === '--help' || sub === '-h' ? 0 : 1;
  } catch (err) {
    if (err instanceof AcpAgentError) { io.err(err.message); return 1; }
    throw err;
  }
}
