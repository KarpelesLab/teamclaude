// A host updater that keeps a docker compose checkout up to date: a timer, a
// button in the dashboard, or both.
//
// The proxy inside the image cannot do this. The image has no git checkout,
// no Docker socket and no npm, and it sets TEAMCLAUDE_DISABLE_AUTOUPDATE, so
// the npm self-update in updater.js never runs there and must not grow a
// docker-socket escape hatch. The operator runs this on the host, from the
// checkout `docker compose` builds. The timer runs scripts/redeploy.sh, which
// is `git pull --ff-only`, `docker compose build` while the old container
// keeps serving, and `docker compose up -d`, and which puts the previous
// image back when the new container does not come up healthy.
//
// The dashboard's Update button reaches the same script. A click makes the
// proxy write a request file next to its config (src/host-update.js), in the
// directory the host bind-mounts into the container, and a systemd path unit
// on the host starts the service when that file appears. Install works out
// where the directory is on the host by asking Compose, and says so when it
// cannot, since a button that does nothing is worse than no button. `--every
// off` installs the path unit alone.
//
// Nothing is scheduled until `teamclaude update compose install`. The npm
// auto-update stays what it is: a global install, never a git checkout.
// The unit keeps the Docker and Compose settings captured at install. A
// user timer does not see the shell, and launchd bootout is refused while
// a redeploy is still running: that signal would kill the script with no
// chance to finish putting the previous image back.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { readFile, writeFile, mkdir, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { envVar } from './brand.js';
import { updateFiles } from './host-update.js';
import { serviceKind, systemdQuote } from './service.js';

export const COMPOSE_UPDATE_LABEL = 'com.karpeleslab.teamclaude.compose-update';
export const COMPOSE_UPDATE_SERVICE = 'teamclaude-compose-update.service';
export const COMPOSE_UPDATE_TIMER = 'teamclaude-compose-update.timer';
export const COMPOSE_UPDATE_PATH = 'teamclaude-compose-update.path';

const MIN_SECONDS = 15 * 60;
const MAX_SECONDS = 30 * 24 * 60 * 60;
const COMPOSE_NAMES = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'];

export const COMPOSE_UPDATE_USAGE = `Usage: teamclaude update compose <install|uninstall|status|print> [--every 1d|off] [--env KEY=VALUE]

Installs a per-user timer that runs scripts/redeploy.sh in this checkout:
git pull, docker compose build, docker compose up -d. The running proxy stays
up during the build, and an unhealthy new container is rolled back. Nothing
runs until you install it. The interval is 15m to 30d; the default is 1d.

On Linux it also installs a path unit that runs the same script when someone
clicks Update in the dashboard, and the dashboard shows how the update is going.
That needs the proxy's data directory to be a bind mount, so the host can see
the files the two sides share; install says when it cannot find one. With
--every off there is no timer and the button is the only way to update.

The timer does not see your shell. Docker and Compose settings that choose
the daemon or the project are copied in when they are set at install, and a
variable the compose file requires (for example TAILSCALE_IP) must be set
then too. Pass --env KEY=VALUE, or export it in the shell you install from.
A project .env file is left for Compose to read.

Run this on the host, from the git checkout docker compose builds. The copy
inside the container cannot see that checkout or the Docker socket, and the
command refuses to install from there.`;

/**
 * @typedef {Object} CommandResult
 * @property {number} code
 * @property {string} stdout
 * @property {string} stderr
 */

/**
 * @typedef {Object} ComposeUpdateOpts
 * @property {string} [every]
 * @property {string} [root]
 * @property {'systemd' | 'launchd' | null} [kind]
 * @property {string} [home]
 * @property {string | null} [xdgConfig]
 * @property {number | undefined} [uid]
 * @property {NodeJS.ProcessEnv} [env]
 * @property {boolean} [inContainer]
 * @property {string} [platform]
 * @property {(name: string) => string | null} [lookup]
 * @property {RunCommand} [run]
 * @property {(path: string) => boolean} [exists]
 * @property {(line: string) => void} [log]
 * @property {() => Date} [now]
 */

/**
 * @callback RunCommand
 * @param {string} cmd
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {CommandResult}
 */

/**
 * @typedef {Object} ComposeContext
 * @property {string} every
 * @property {string} root
 * @property {'systemd' | 'launchd' | null} kind
 * @property {string} home
 * @property {string | null} xdgConfig
 * @property {number | undefined} uid
 * @property {NodeJS.ProcessEnv} env
 * @property {boolean} inContainer
 * @property {string} platform
 * @property {(name: string) => string | null} lookup
 * @property {RunCommand} run
 * @property {(path: string) => boolean} exists
 * @property {(line: string) => void} log
 * @property {() => Date} now
 */

/** Package root = one directory above this file's src/ directory. */
function packageRoot() {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..');
}

/**
 * @type {RunCommand}
 */
function defaultRun(cmd, args, options = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...options });
  return { code: r.status ?? 1, stdout: String(r.stdout || ''), stderr: String(r.stderr || '') };
}

/**
 * `command -v` for the two binaries the timer needs. The name is a fixed
 * argument, not interpolated into the shell.
 * @param {string} name
 * @returns {string | null}
 */
function defaultLookup(name) {
  if (name !== 'git' && name !== 'docker') return null;
  const r = spawnSync('sh', ['-c', 'command -v "$1"', 'lookup', name], { encoding: 'utf8' });
  const line = String(r.stdout || '').trim().split('\n')[0];
  return r.status === 0 && line ? line : null;
}

/**
 * @param {ComposeUpdateOpts} [opts]
 * @returns {ComposeContext}
 */
function context(opts = {}) {
  return {
    every: opts.every ?? '1d',
    root: opts.root ?? packageRoot(),
    kind: opts.kind === undefined ? serviceKind() : opts.kind,
    home: opts.home ?? homedir(),
    xdgConfig: opts.xdgConfig === undefined ? process.env.XDG_CONFIG_HOME ?? null : opts.xdgConfig,
    uid: opts.uid === undefined ? process.getuid?.() : opts.uid,
    env: opts.env ?? process.env,
    inContainer: opts.inContainer ?? runningInContainer(),
    platform: opts.platform ?? process.platform,
    lookup: opts.lookup ?? defaultLookup,
    run: opts.run ?? defaultRun,
    exists: opts.exists ?? existsSync,
    log: opts.log ?? console.log,
    now: opts.now ?? (() => new Date()),
  };
}

/**
 * The image and Podman both mark themselves. A timer installed in there
 * would schedule work the container cannot do.
 * @param {(path: string) => boolean} [exists]
 */
export function runningInContainer(exists = existsSync) {
  return exists('/.dockerenv') || exists('/run/.containerenv');
}

/**
 * @param {string | null | undefined} value
 * @returns {number | null} seconds, or null when the value is not 15m..30d
 */
export function parseEvery(value) {
  const m = /^(\d+)(m|h|d)$/.exec(String(value ?? '').trim());
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isInteger(n) || n < 1) return null;
  const unit = m[2] === 'm' ? 60 : m[2] === 'h' ? 3600 : 86400;
  const seconds = n * unit;
  if (seconds < MIN_SECONDS || seconds > MAX_SECONDS) return null;
  return seconds;
}

/**
 * @param {number} seconds
 * @returns {string}
 */
export function formatEvery(seconds) {
  if (seconds % 86400 === 0) return `${seconds / 86400}d`;
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}min`;
  return `${seconds}s`;
}

/**
 * A wall-clock expression for intervals that land on the clock, so a missed
 * day is caught up. Null for intervals that do not (90 minutes, 2 days):
 * those use a monotonic timer instead.
 * @param {number} seconds
 * @returns {string | null}
 */
export function calendarFor(seconds) {
  if (seconds === 86400) return 'daily';
  if (seconds === 3600) return 'hourly';
  if (seconds % 3600 === 0 && 86400 % seconds === 0) return `*-*-* 00/${seconds / 3600}:00:00`;
  if (seconds < 3600 && seconds % 60 === 0 && 3600 % seconds === 0) {
    const mins = String(seconds / 60).padStart(2, '0');
    return `*-*-* *:00/${mins}:00`;
  }
  return null;
}

/**
 * Spread a fleet of checkouts, and keep a 15-minute timer from all firing
 * at the same second. Never more than a quarter of the interval.
 * @param {number} seconds
 * @returns {string | null}
 */
export function randomizedDelay(seconds) {
  const minutes = Math.floor(Math.min(15 * 60, Math.floor(seconds / 4)) / 60);
  return minutes >= 1 ? `${minutes}min` : null;
}

/**
 * Directories the timer's PATH has to carry: wherever git and docker
 * actually are, plus the usual system locations. A user timer does not
 * inherit the shell's PATH.
 * @param {string} gitBin
 * @param {string} dockerBin
 */
export function updaterPath(gitBin, dockerBin) {
  const dirs = [dirname(gitBin), dirname(dockerBin), '/usr/local/bin', '/usr/bin', '/bin'];
  return [...new Set(dirs.filter(Boolean))].join(':');
}

/**
 * Specifier expansion still runs inside quotes (`%h` would become the home
 * directory). `%%` is a literal percent. This is the right escaping for
 * ExecStart= and Environment=, which are command lines and do strip quotes.
 * @param {string} value
 */
function systemdField(value) {
  return systemdQuote(value.replaceAll('%', '%%'));
}

/**
 * WorkingDirectory= is not a command line. systemd-analyze verify keeps a
 * surrounding quote as part of the path (`path is not absolute: "/home/..."`),
 * so the value is the rest of the line, spaces included. A backslash is
 * literal here too: doubling it looks for a different directory. `%` is still
 * a specifier, so a literal percent is `%%`. Control characters are refused,
 * as in systemdQuote. A trailing backslash would glue on the next line, and
 * the parser strips trailing whitespace, so those paths are refused rather
 * than written wrong.
 * @param {string} value
 */
function systemdPath(value) {
  const s = String(value);
  if (/[\x00-\x1f\x7f]/.test(s)) {
    throw new Error(`Cannot write a systemd unit with a control character in ${JSON.stringify(s)}`);
  }
  if (/[ \t\\]$/.test(s)) {
    throw new Error(`Cannot write a systemd path that ends with whitespace or a backslash: ${JSON.stringify(s)}`);
  }
  return s.replaceAll('%', '%%');
}

/**
 * disable/bootout of a job that was never loaded is success for uninstall.
 * Any other failure means the scheduler may still be running it, and deleting
 * the unit file would hide that.
 * @param {CommandResult} result
 */
function schedulerMissed(result) {
  if (result.code === 0) return false;
  const text = `${result.stderr}\n${result.stdout}`;
  return /does not exist|not found|not-found|No such process|Could not find specified service|service is not loaded/i.test(text);
}

/**
 * @param {CommandResult} result
 * @param {string} fallback
 * @returns {string | null}
 */
function stopFailure(result, fallback) {
  if (result.code === 0 || schedulerMissed(result)) return null;
  return result.stderr.trim() || result.stdout.trim() || fallback;
}

// A running redeploy has a pid. An idle timer is only waiting for the
// interval, and bootout of that one does not interrupt a container swap.
const REDEPLOY_BUSY = 'A compose update is still running. Wait for it to finish, then try again. Unloading it now would stop the script after the old container may already be gone.';

/**
 * @param {string} stdout
 */
function launchdIsRunning(stdout) {
  return /\bpid = [1-9]\d*\b/.test(stdout) || /\bstate = running\b/.test(stdout);
}

/**
 * @param {ComposeContext} c
 * @returns {string | null}
 */
function launchdBusyError(c) {
  const printed = c.run('launchctl', ['print', `gui/${c.uid ?? 0}/${COMPOSE_UPDATE_LABEL}`]);
  if (printed.code === 0 && launchdIsRunning(printed.stdout)) return REDEPLOY_BUSY;
  return null;
}

// Copied into the unit when set. These choose which daemon, context, or
// project `docker compose` talks to. The timer would otherwise use the
// user manager's empty environment and hit a different Docker.
const TARGETING_ENV = [
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_CONFIG',
  'DOCKER_CERT_PATH',
  'DOCKER_TLS_VERIFY',
  'COMPOSE_PROJECT_NAME',
  'COMPOSE_PROFILES',
  'COMPOSE_PROJECT_DIRECTORY',
  'COMPOSE_PATH_SEPARATOR',
  'COMPOSE_ENV_FILES',
  'TEAMCLAUDE_REDEPLOY_TIMEOUT',
  'TEAMCLAUDE_REDEPLOY_GRACE',
];

const RESERVED_ENV = new Set(['PATH', 'COMPOSE_FILE', 'TEAMCLAUDE_SERVICE', 'TEAMROUTER_SERVICE']);

/**
 * `--env KEY=VALUE` assignments. The value may itself contain `=`.
 * @param {string[]} items
 * @returns {{ ok: true, values: Record<string, string> } | { ok: false, error: string }}
 */
export function envAssignments(items) {
  /** @type {Record<string, string>} */
  const values = {};
  for (const item of items) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(item);
    if (!m) return { ok: false, error: `--env ${JSON.stringify(item)} is not KEY=VALUE` };
    values[m[1]] = m[2];
  }
  return { ok: true, values };
}

/**
 * Variables a compose file interpolates, in the order they appear.
 * `${NAME:?message}` and `${NAME?message}` are required: Compose refuses
 * to start without them. A default (`${NAME:-value}`) is not required.
 * A bare `${NAME}` becomes empty when unset, which is Compose's own rule,
 * so it is not required either; a value that is set is still kept.
 * `$$` is a literal dollar.
 * @param {string} text
 * @returns {{ name: string, required: boolean }[]}
 */
export function composeInterpolations(text) {
  /** @type {Map<string, boolean>} */
  const found = new Map();
  const note = (/** @type {string} */ name, /** @type {boolean} */ required) => {
    const prev = found.get(name);
    if (prev === undefined) found.set(name, required);
    else if (required) found.set(name, true);
  };
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '$') continue;
    if (text[i + 1] === '$') { i += 1; continue; }
    if (text[i + 1] === '{') {
      const end = text.indexOf('}', i + 2);
      if (end < 0) continue;
      const body = text.slice(i + 2, end);
      const m = /^([A-Za-z_][A-Za-z0-9_]*)(.*)$/.exec(body);
      i = end;
      if (!m) continue;
      const op = m[2];
      const hasDefault = op.startsWith(':-') || op.startsWith('-') || op.startsWith(':+') || op.startsWith('+');
      const required = !hasDefault && (op.startsWith(':?') || op.startsWith('?'));
      note(m[1], required);
      continue;
    }
    const m = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(text.slice(i + 1));
    if (!m) continue;
    note(m[1], false);
    i += m[1].length;
  }
  return [...found.entries()].map(([name, required]) => ({ name, required }));
}

/**
 * KEY=VALUE lines from a Compose env file. Quotes around the value are
 * removed; nothing in the value is executed.
 * @param {string} text
 * @returns {Map<string, string>}
 */
function envFileValues(text) {
  /** @type {Map<string, string>} */
  const out = new Map();
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const body = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(body);
    if (!m) continue;
    let value = m[2];
    if ((value.startsWith('"') && value.endsWith('"') && value.length >= 2)
      || (value.startsWith("'") && value.endsWith("'") && value.length >= 2)) {
      value = value.slice(1, -1);
    }
    out.set(m[1], value);
  }
  return out;
}

/**
 * @param {string} path
 * @returns {Map<string, string>}
 */
function readEnvFile(path) {
  try {
    return envFileValues(readFileSync(path, 'utf8'));
  } catch (err) {
    if (err && /** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return new Map();
    throw err;
  }
}

const xmlEscape = (/** @type {string} */ s) => s
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/**
 * @param {string} value
 */
function xmlUnescape(value) {
  return value.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
}

/**
 * @param {string} value a systemd assignment or word, quoted or not
 */
export function systemdUnquote(value) {
  let v = value.trim();
  if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
    v = v.slice(1, -1).replace(/\\(["\\])/g, '$1');
  }
  return v.replaceAll('%%', '%');
}

/**
 * @param {string} home
 * @param {string | null} xdgConfig
 */
export function composeUpdateServicePath(home, xdgConfig) {
  return join(xdgConfig || join(home, '.config'), 'systemd', 'user', COMPOSE_UPDATE_SERVICE);
}

/**
 * @param {string} home
 * @param {string | null} xdgConfig
 */
export function composeUpdateTimerPath(home, xdgConfig) {
  return join(xdgConfig || join(home, '.config'), 'systemd', 'user', COMPOSE_UPDATE_TIMER);
}

/**
 * @param {string} home
 * @param {string | null} xdgConfig
 */
export function composeUpdatePathUnitPath(home, xdgConfig) {
  return join(xdgConfig || join(home, '.config'), 'systemd', 'user', COMPOSE_UPDATE_PATH);
}

/** @param {string} home */
export function composeUpdateAgentPath(home) {
  return join(home, 'Library', 'LaunchAgents', `${COMPOSE_UPDATE_LABEL}.plist`);
}

/** @param {string} home */
export function composeUpdateLogPath(home) {
  return join(home, 'Library', 'Logs', 'teamclaude-compose-update.log');
}

/**
 * @typedef {Object} DashboardPlan  where the dashboard's Update button and the host meet
 * @property {string} configPath  the proxy's config file, as the host sees it
 * @property {import('./host-update.js').UpdateFiles} files  the files beside it, as the host sees them
 */

/**
 * @typedef {Object} ComposePlan
 * @property {number | null} seconds  null for `--every off`
 * @property {string | null} everyLabel
 * @property {string} checkout
 * @property {string} script
 * @property {string} pathEnv
 * @property {string | null} composeFileEnv
 * @property {string | null} serviceName
 * @property {[string, string][]} deploymentEnv
 * @property {DashboardPlan | null} dashboard  null when the button cannot work, and dashboardNote says why
 * @property {string | null} dashboardNote
 */

/**
 * @param {string} every
 * @returns {boolean} true for `--every off`: no timer, only the dashboard's button
 */
function isOff(every) {
  return String(every ?? '').trim().toLowerCase() === 'off';
}

/**
 * @param {ComposeContext} c
 * @returns {{ ok: false, error: string } | ({ ok: true } & ComposePlan)}
 */
function inspect(c) {
  if (!c.kind) return { ok: false, error: `No timer integration for ${c.platform}.` };
  if (c.inContainer) {
    return { ok: false, error: 'Refusing to install from inside the container. Run this on the host, in the checkout that has your docker-compose.yml.' };
  }
  if (c.uid === 0) return { ok: false, error: 'Refusing to install a timer as root. Run it as the user who owns the checkout.' };
  const off = isOff(c.every);
  const seconds = off ? null : parseEvery(c.every);
  if (!off && seconds == null) {
    return { ok: false, error: `--every ${JSON.stringify(c.every)} is not an interval between 15m and 30d (for example 15m, 12h, 1d), or off.` };
  }
  if (off && c.kind === 'launchd') {
    return { ok: false, error: '--every off leaves only the dashboard\'s Update button, which needs Linux for now. Pick an interval for the launchd timer, for example --every 1d.' };
  }
  const script = join(c.root, 'scripts', 'redeploy.sh');
  if (!c.exists(script)) {
    return { ok: false, error: `No scripts/redeploy.sh in ${c.root}. Run this from the git checkout docker compose builds: node src/index.js update compose install` };
  }
  if (!c.exists(join(c.root, '.git'))) {
    return { ok: false, error: `No .git in ${c.root}. scripts/redeploy.sh updates a git checkout.` };
  }
  const compose = composeFile(c);
  if (compose.error) return { ok: false, error: compose.error };
  const gitBin = c.lookup('git');
  if (!gitBin) return { ok: false, error: 'git was not found on PATH. The timer cannot pull without it.' };
  const dockerBin = c.lookup('docker');
  if (!dockerBin) return { ok: false, error: 'docker was not found on PATH. The timer cannot build without it.' };
  const named = envVar('SERVICE', c.env);
  const deployed = deploymentEnvironment(c, compose.files ?? []);
  if (deployed.ok === false) return { ok: false, error: deployed.error };
  // A checkout path that cannot go into a unit is refused before anything
  // runs, so Compose is not asked about a unit that will not be written.
  try {
    systemdPath(c.root);
    systemdField(script);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  /** @type {ComposePlan} */
  const plan = {
    seconds,
    everyLabel: seconds == null ? null : formatEvery(seconds),
    checkout: c.root,
    script,
    pathEnv: updaterPath(gitBin, dockerBin),
    composeFileEnv: compose.env ?? null,
    serviceName: named ? named : null,
    deploymentEnv: deployed.pairs,
    dashboard: null,
    dashboardNote: null,
  };
  if (c.kind === 'launchd') {
    plan.dashboardNote = 'the dashboard\'s Update button needs Linux for now';
  } else {
    const found = locateUpdateFiles(c, plan, dockerBin);
    if (found.ok === false) plan.dashboardNote = found.reason;
    else plan.dashboard = { configPath: found.configPath, files: found.files };
  }
  if (off && !plan.dashboard) {
    return { ok: false, error: `--every off leaves only the dashboard's Update button, and it cannot work here: ${plan.dashboardNote}. Pick an interval, for example --every 1d, to install the timer without the button.` };
  }
  return { ok: true, ...plan };
}

const DEFAULT_CONFIG_PATH = '/data/teamclaude.json';

/**
 * @param {unknown} environment  a compose service's `environment`, a map or a list of KEY=VALUE
 * @returns {Record<string, string>}
 */
function environmentMap(environment) {
  /** @type {Record<string, string>} */
  const out = {};
  if (Array.isArray(environment)) {
    for (const item of environment) {
      const m = /^([^=]+)=(.*)$/s.exec(String(item));
      if (m) out[m[1]] = m[2];
    }
  } else if (environment && typeof environment === 'object') {
    for (const [key, value] of Object.entries(environment)) {
      if (typeof value === 'string') out[key] = value;
    }
  }
  return out;
}

/**
 * Where the update files are on the host, from what Compose says about the
 * service. The proxy writes them beside its config file, so they are on the
 * host only when a bind mount covers that file's directory. This is the one
 * place that rule lives: normalized `docker compose config --format json` in,
 * paths or the reason there are none out. A named volume is not a path the
 * host can watch, and a mount of the config file alone leaves the files beside
 * it inside the container.
 *
 * @param {unknown} compose  the parsed JSON
 * @param {string} service
 * @returns {{ ok: true, configPath: string, containerPath: string, files: import('./host-update.js').UpdateFiles } | { ok: false, reason: string }}
 */
export function updateLocation(compose, service) {
  /** @type {any} */
  const svc = compose && typeof compose === 'object' ? /** @type {any} */ (compose).services?.[service] : null;
  if (!svc || typeof svc !== 'object') {
    return { ok: false, reason: `the compose file has no service named ${JSON.stringify(service)}` };
  }
  const env = environmentMap(svc.environment);
  const named = env.TEAMROUTER_CONFIG !== undefined ? env.TEAMROUTER_CONFIG : env.TEAMCLAUDE_CONFIG;
  const containerPath = named || DEFAULT_CONFIG_PATH;
  if (!containerPath.startsWith('/')) {
    return { ok: false, reason: `the proxy's config path in the container (${containerPath}) is not absolute` };
  }
  /** @type {{ type: string, source: string, target: string, at: string }[]} */
  const covering = [];
  for (const v of Array.isArray(svc.volumes) ? svc.volumes : []) {
    if (!v || typeof v.target !== 'string') continue;
    const at = v.target.replace(/\/+$/, '') || '/';
    const covers = containerPath === at || containerPath.startsWith(at === '/' ? '/' : `${at}/`);
    if (covers) covering.push({ type: String(v.type), source: String(v.source ?? ''), target: v.target, at });
  }
  // The most specific mount is the one Docker serves the file from.
  covering.sort((a, b) => b.at.length - a.at.length);
  const dir = containerPath.slice(0, containerPath.lastIndexOf('/')) || '/';
  const mount = covering[0];
  if (!mount) {
    return { ok: false, reason: `nothing is mounted at ${dir}, so the files the proxy writes beside ${containerPath} stay inside the container` };
  }
  if (mount.at === containerPath) {
    return { ok: false, reason: `${containerPath} is mounted as a single file, so the files the proxy writes beside it stay inside the container; mount its directory instead` };
  }
  if (mount.type !== 'bind') {
    const what = mount.type === 'volume' ? `a named volume${mount.source ? ` (${mount.source})` : ''}` : `a ${mount.type} mount`;
    return { ok: false, reason: `${mount.target} is ${what}, which the host cannot watch; bind-mount a host directory there (for example ./data:${mount.target})` };
  }
  if (!isAbsolute(mount.source)) {
    return { ok: false, reason: `the bind mount at ${mount.target} has no absolute host path (${mount.source || 'empty'})` };
  }
  const configPath = mount.source.replace(/\/+$/, '') + containerPath.slice(mount.at === '/' ? 0 : mount.at.length);
  if (/[\x00-\x1f\x7f]/.test(configPath)) {
    return { ok: false, reason: `the host path ${JSON.stringify(configPath)} has a control character in it` };
  }
  return { ok: true, configPath, containerPath, files: updateFiles(configPath) };
}

/**
 * Ask Compose, the way the unit will: the same checkout, the same compose
 * file and project variables, so the project it resolves here is the one the
 * updater will see. `config` reads files and never contacts the daemon.
 * @param {ComposeContext} c
 * @param {ComposePlan} plan
 * @param {string} dockerBin
 * @returns {{ ok: true, configPath: string, files: import('./host-update.js').UpdateFiles } | { ok: false, reason: string }}
 */
function locateUpdateFiles(c, plan, dockerBin) {
  /** @type {NodeJS.ProcessEnv} */
  const env = { HOME: c.home };
  for (const assignment of environmentAssignments(plan)) {
    const eq = assignment.indexOf('=');
    env[assignment.slice(0, eq)] = assignment.slice(eq + 1);
  }
  const out = c.run(dockerBin, ['compose', 'config', '--format', 'json'], { cwd: plan.checkout, env });
  if (out.code !== 0) {
    const why = out.stderr.trim().split('\n')[0] || `exit ${out.code}`;
    return { ok: false, reason: `docker compose config failed (${why})` };
  }
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(out.stdout);
  } catch {
    return { ok: false, reason: 'docker compose config did not print JSON' };
  }
  const found = updateLocation(parsed, plan.serviceName || 'teamclaude');
  if (found.ok === false) return { ok: false, reason: found.reason };
  const dir = dirname(found.configPath);
  if (!c.exists(dir)) {
    return { ok: false, reason: `${dir} does not exist yet; start the proxy once so Compose creates it, then install again` };
  }
  return { ok: true, configPath: found.configPath, files: found.files };
}

/**
 * @param {ComposeContext} c
 * @returns {{ env: string | null, files: string[], error?: undefined } | { env?: undefined, files?: undefined, error: string }}
 */
function composeFile(c) {
  const raw = c.env.COMPOSE_FILE;
  if (raw) {
    const parts = c.platform === 'win32' ? [raw] : raw.split(':');
    /** @type {string[]} */
    const files = [];
    for (const part of parts) {
      if (!part) return { error: 'COMPOSE_FILE is empty.' };
      const path = isAbsolute(part) ? part : join(c.root, part);
      // Only the first file has to exist. Compose accepts a later path that
      // is absent on this machine, and the raw value is what the timer runs.
      if (!files.length && !c.exists(path)) return { error: `COMPOSE_FILE names ${path}, which does not exist.` };
      if (c.exists(path)) files.push(path);
    }
    if (!files.length) return { error: 'COMPOSE_FILE is empty.' };
    return { env: raw, files };
  }
  for (const name of COMPOSE_NAMES) {
    const path = join(c.root, name);
    if (!c.exists(path)) continue;
    const files = [path];
    const override = path.replace(/(\.ya?ml)$/, '.override$1');
    if (override !== path && c.exists(override)) files.push(override);
    return { env: null, files };
  }
  return { error: `No compose file in ${c.root} (looked for ${COMPOSE_NAMES.join(', ')}). Set COMPOSE_FILE if it lives elsewhere.` };
}

/**
 * The project directory Compose uses: the first compose file's directory,
 * or the checkout when the default filename is discovered there. An explicit
 * COMPOSE_PROJECT_DIRECTORY wins, the same way the compose CLI does.
 * @param {ComposeContext} c
 * @param {string[]} files
 */
function projectDirectory(c, files) {
  const named = c.env.COMPOSE_PROJECT_DIRECTORY;
  if (named) return isAbsolute(named) ? named : join(c.root, named);
  if (c.env.COMPOSE_FILE && files[0]) return dirname(files[0]);
  return c.root;
}

/**
 * Values Compose will see from `.env` and COMPOSE_ENV_FILES. The shell is
 * not included; the caller already has that.
 * @param {ComposeContext} c
 * @param {string[]} files
 * @returns {Map<string, string>}
 */
function composeFileEnvironment(c, files) {
  const dir = projectDirectory(c, files);
  /** @type {Map<string, string>} */
  const merged = new Map();
  const paths = [join(dir, '.env')];
  const listed = c.env.COMPOSE_ENV_FILES;
  if (listed) {
    const parts = c.platform === 'win32' ? [listed] : listed.split(':');
    for (const part of parts) {
      if (!part) continue;
      paths.push(isAbsolute(part) ? part : join(dir, part));
    }
  }
  for (const path of paths) {
    for (const [key, value] of readEnvFile(path)) merged.set(key, value);
  }
  return merged;
}

/**
 * Environment written into the unit, beyond PATH, COMPOSE_FILE, and the
 * service name. Targeting variables are copied when the install environment
 * set them. Interpolation variables are copied the same way, and a required
 * one that is in neither the environment nor the project env file is an error.
 * @param {ComposeContext} c
 * @param {string[]} files
 * @returns {{ ok: true, pairs: [string, string][] } | { ok: false, error: string }}
 */
function deploymentEnvironment(c, files) {
  /** @type {Map<string, string>} */
  const pairs = new Map();
  /** @type {string[]} */
  const missing = [];
  let fileEnv = new Map();
  try {
    fileEnv = composeFileEnvironment(c, files);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  for (const file of files) {
    let text = '';
    try {
      text = readFileSync(file, 'utf8');
    } catch (err) {
      if (err && /** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') continue;
      return { ok: false, error: `Could not read ${file}: ${err instanceof Error ? err.message : String(err)}` };
    }
    for (const item of composeInterpolations(text)) {
      if (RESERVED_ENV.has(item.name)) continue;
      const fromShell = c.env[item.name];
      if (typeof fromShell === 'string' && fromShell !== '') {
        pairs.set(item.name, fromShell);
        continue;
      }
      const fromFile = fileEnv.get(item.name);
      if (typeof fromFile === 'string' && fromFile !== '') continue;
      if (item.required) missing.push(item.name);
    }
  }
  if (missing.length) {
    const names = [...new Set(missing)];
    return {
      ok: false,
      error: `The compose file requires ${names.join(', ')}. The timer does not see your shell. Export it before installing, or pass --env ${names[0]}=... A value in the project .env file counts, and is left there for Compose to read.`,
    };
  }
  for (const key of TARGETING_ENV) {
    if (RESERVED_ENV.has(key) || pairs.has(key)) continue;
    const value = c.env[key];
    if (typeof value === 'string' && value !== '') pairs.set(key, value);
  }
  return { ok: true, pairs: [...pairs.entries()] };
}

/**
 * @typedef {Object} RenderedUnits
 * @property {true} ok
 * @property {string} serviceText
 * @property {string | null} timerText  null for `--every off`, and on launchd
 * @property {string | null} pathText   null without the dashboard button
 * @property {string} servicePath
 * @property {string | null} timerPath
 * @property {string | null} pathPath
 * @property {string | null} logFile
 */

/**
 * @param {ComposeContext} c
 * @param {ComposePlan} plan
 * @returns {{ ok: false, error: string } | RenderedUnits}
 */
function renderUnits(c, plan) {
  try {
    if (c.kind === 'launchd') {
      const logFile = composeUpdateLogPath(c.home);
      return {
        ok: true,
        serviceText: renderPlist(plan, logFile),
        timerText: null,
        pathText: null,
        servicePath: composeUpdateAgentPath(c.home),
        timerPath: null,
        pathPath: null,
        logFile,
      };
    }
    return {
      ok: true,
      serviceText: renderSystemdService(plan),
      timerText: plan.seconds == null ? null : renderTimer(plan, plan.seconds),
      pathText: plan.dashboard ? renderPathUnit(plan.dashboard) : null,
      servicePath: composeUpdateServicePath(c.home, c.xdgConfig),
      timerPath: composeUpdateTimerPath(c.home, c.xdgConfig),
      pathPath: composeUpdatePathUnitPath(c.home, c.xdgConfig),
      logFile: null,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * @param {ComposePlan} plan
 * @returns {string[]}
 */
function environmentAssignments(plan) {
  /** @type {string[]} */
  const assignments = [`PATH=${plan.pathEnv}`];
  if (plan.composeFileEnv) assignments.push(`COMPOSE_FILE=${plan.composeFileEnv}`);
  if (plan.serviceName) assignments.push(`TEAMCLAUDE_SERVICE=${plan.serviceName}`);
  for (const [key, value] of plan.deploymentEnv) assignments.push(`${key}=${value}`);
  // Where redeploy.sh reports to. Without these it runs as it does by hand.
  if (plan.dashboard) {
    assignments.push(`TEAMCLAUDE_UPDATE_REQUEST=${plan.dashboard.files.request}`);
    assignments.push(`TEAMCLAUDE_UPDATE_STATUS=${plan.dashboard.files.status}`);
    assignments.push(`TEAMCLAUDE_UPDATE_LOG=${plan.dashboard.files.log}`);
  }
  return assignments;
}

/** @param {ComposePlan} plan */
function renderSystemdService(plan) {
  const env = environmentAssignments(plan).map((assignment) => `Environment=${systemdField(assignment)}`);
  // ExecStart is the script and nothing else. A shell here would be a place
  // for the checkout path or a service name to be parsed as code. The script
  // is the pull, the build and the restart.
  return `[Unit]
Description=Update TeamClaude with git pull, docker compose build, and docker compose up -d
Documentation=https://github.com/KarpelesLab/teamclaude

[Service]
Type=oneshot
# teamclaude-compose-checkout=${plan.checkout}
${plan.dashboard ? `# teamclaude-compose-updater=${plan.dashboard.files.updater}\n` : ''}# scripts/redeploy.sh pulls --ff-only, builds while the old container serves,
# restarts, and puts the previous image back if the new one is not healthy.
WorkingDirectory=${systemdPath(plan.checkout)}
ExecStart=${systemdField(plan.script)}
# No finite start timeout. The manager default is about 90s, and any deadline
# can SIGTERM the script after the old container is gone and before the
# rollback finishes. The script has no handler for that, so it has to be
# allowed to exit on its own.
TimeoutStartSec=infinity
${env.join('\n')}
`;
}

/**
 * @param {ComposePlan} plan
 * @param {number} seconds  the interval, which `plan.seconds` only has when there is a timer
 */
function renderTimer(plan, seconds) {
  const calendar = calendarFor(seconds);
  // OnStartupSec alone is in the past for a login that is already older
  // than the interval, and the man page says that elapses immediately.
  // Pairing it with OnUnitActiveSec is what makes the later runs repeat.
  // Calendar intervals use Persistent= instead, which only catches a run
  // that was missed while the timer was inactive.
  const when = calendar
    ? `OnCalendar=${calendar}\nPersistent=true`
    : `OnStartupSec=${plan.everyLabel}\nOnUnitActiveSec=${plan.everyLabel}`;
  const delay = randomizedDelay(seconds);
  const delayLine = delay ? `\nRandomizedDelaySec=${delay}` : '';
  return `[Unit]
Description=Update TeamClaude with git pull, docker compose build, and docker compose up -d
Documentation=https://github.com/KarpelesLab/teamclaude

[Timer]
# teamclaude-compose-every=${plan.everyLabel}
${when}
AccuracySec=1min${delayLine}

[Install]
WantedBy=timers.target
`;
}

/**
 * The path unit starts the service while the request file exists. The run
 * deletes the file as it starts, so a click is one run, and a click that
 * arrives during a run leaves a new file that starts one more when it ends.
 * @param {DashboardPlan} dashboard
 */
function renderPathUnit(dashboard) {
  const { request, updater } = dashboard.files;
  return `[Unit]
Description=Update TeamClaude when the dashboard asks for it
Documentation=https://github.com/KarpelesLab/teamclaude

[Path]
# teamclaude-compose-request=${request}
# teamclaude-compose-updater=${updater}
PathExists=${systemdPath(request)}
Unit=${COMPOSE_UPDATE_SERVICE}

[Install]
WantedBy=paths.target
`;
}

/**
 * @param {ComposePlan} plan
 * @param {string} logFile
 */
function renderPlist(plan, logFile) {
  const env = environmentAssignments(plan).map((assignment) => {
    const eq = assignment.indexOf('=');
    const key = assignment.slice(0, eq);
    const value = assignment.slice(eq + 1);
    return `    <key>${xmlEscape(key)}</key>\n    <string>${xmlEscape(value)}</string>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${COMPOSE_UPDATE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(plan.script)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(plan.checkout)}</string>
  <key>StartInterval</key>
  <integer>${plan.seconds}</integer>
  <key>RunAtLoad</key>
  <false/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logFile)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${env.join('\n')}
  </dict>
</dict>
</plist>
`;
}

/**
 * @param {RenderedUnits} units
 * @param {string | null} note  why the dashboard button is not set up, if it is not
 */
function formatForPrint(units, note) {
  const parts = [`# ${units.servicePath}`, units.serviceText];
  if (units.timerPath && units.timerText) parts.push(`# ${units.timerPath}`, units.timerText);
  if (units.pathPath && units.pathText) parts.push(`# ${units.pathPath}`, units.pathText);
  if (note) parts.push(`# The dashboard's Update button will not work: ${note}.`);
  const text = parts.join('\n');
  return text.endsWith('\n') ? text : `${text}\n`;
}

/**
 * The units, without writing them. Same checks as install.
 * Fresh `{ ok: false }` objects, not the inner result: this file is checked
 * with strictNullChecks off, and a boolean `ok` on a returned union does not
 * narrow there, so handing the inner result back fails the outer return type.
 * @param {ComposeUpdateOpts} [opts]
 * @returns {{ ok: true, text: string } | { ok: false, error: string }}
 */
export function renderComposeUpdate(opts = {}) {
  const c = context(opts);
  const plan = inspect(c);
  if (plan.ok === false) return { ok: false, error: plan.error };
  const units = renderUnits(c, plan);
  if (units.ok === false) return { ok: false, error: units.error };
  return { ok: true, text: formatForPrint(units, plan.dashboardNote) };
}

/**
 * `updater` is how the proxy knows a host updater exists, so it is written
 * only once the rest is known to be possible, and it is a temp file and a
 * rename, so the proxy never reads half of it. Private to the user: it names
 * nothing secret, but nothing else needs to read it.
 * @param {ComposeContext} c
 * @param {string} file  the updater file, as the host sees it
 * @param {string | null} every  the timer's interval, null for `--every off`
 * @returns {Promise<string | null>} null when written, otherwise why not
 */
async function writeUpdaterFile(c, file, every) {
  const body = `${JSON.stringify({ kind: 'systemd', every, installedAt: c.now().toISOString() })}\n`;
  // The data directory is shared with the container, so the temp name is
  // unguessable and created exclusively: a link planted there is never followed.
  const temp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(temp, body, { mode: 0o600, flag: 'wx' });
    await rename(temp, file);
    return null;
  } catch (err) {
    await rm(temp, { force: true }).catch(() => {});
    return `could not write ${file} (${err instanceof Error ? err.message : String(err)})`;
  }
}

/**
 * @param {string | null} text  a unit file
 * @param {string} name  `request` or `updater`
 * @returns {string | null}
 */
function markerFrom(text, name) {
  const m = text ? new RegExp(`^# teamclaude-compose-${name}=(.*)$`, 'm').exec(text) : null;
  return m ? m[1] : null;
}

/**
 * The updater file an earlier install wrote, as its units remember it.
 * @param {ComposeContext} c
 * @returns {Promise<string | null>}
 */
async function installedUpdaterFile(c) {
  return markerFrom(await readFile(composeUpdatePathUnitPath(c.home, c.xdgConfig), 'utf8').catch(() => null), 'updater')
    ?? markerFrom(await readFile(composeUpdateServicePath(c.home, c.xdgConfig), 'utf8').catch(() => null), 'updater');
}

/**
 * @param {ComposeUpdateOpts} [opts]
 * @returns {Promise<{ ok: true, file: string, checkout: string, every: string, dashboard: { request: string, updater: string } | null, dashboardNote: string | null } | { ok: false, error: string }>}
 */
export async function installComposeUpdate(opts = {}) {
  const c = context(opts);
  let plan = inspect(c);
  if (plan.ok === false) return { ok: false, error: plan.error };
  let units = renderUnits(c, plan);
  if (units.ok === false) return { ok: false, error: units.error };

  // Before the plist is replaced. bootout of a running job kills redeploy.sh,
  // and the script cannot finish a rollback after that.
  if (c.kind === 'launchd') {
    const busy = launchdBusyError(c);
    if (busy) return { ok: false, error: busy };
  }

  // The updater file an earlier install wrote goes before this one writes its
  // own, because a proxy that finds it offers a button: that install's place
  // may not be watched any more (the button cannot be set up here, or the data
  // directory moved). Removed first, so that when two spellings name one
  // file, the write below puts it back.
  if (c.kind === 'systemd') {
    const earlierUpdater = await installedUpdaterFile(c);
    if (earlierUpdater && earlierUpdater !== plan.dashboard?.files.updater) await rm(earlierUpdater, { force: true }).catch(() => {});
  }

  let wroteUpdater = false;
  if (plan.dashboard) {
    const failed = await writeUpdaterFile(c, plan.dashboard.files.updater, plan.everyLabel);
    if (failed && plan.seconds == null) {
      return { ok: false, error: `--every off leaves only the dashboard's Update button, and it cannot work here: ${failed}.` };
    }
    if (failed) {
      // The timer still works, so install it, and say the button does not.
      plan = { ...plan, dashboard: null, dashboardNote: failed };
      units = renderUnits(c, plan);
      if (units.ok === false) return { ok: false, error: units.error };
    } else {
      wroteUpdater = true;
    }
  }
  const updaterFile = plan.dashboard ? plan.dashboard.files.updater : null;
  /** @param {string} error */
  const fail = async (error) => {
    // No unit is going to act on a request, so the proxy must not offer one.
    if (wroteUpdater && updaterFile) await rm(updaterFile, { force: true }).catch(() => {});
    return /** @type {{ ok: false, error: string }} */ ({ ok: false, error });
  };

  await mkdir(dirname(units.servicePath), { recursive: true });
  await writeFile(units.servicePath, units.serviceText, { mode: 0o644 });
  if (units.timerPath && units.timerText) await writeFile(units.timerPath, units.timerText, { mode: 0o644 });
  if (units.pathPath && units.pathText) await writeFile(units.pathPath, units.pathText, { mode: 0o644 });

  const captured = plan.deploymentEnv.map(([key]) => key);
  if (c.kind === 'launchd') {
    if (units.logFile) await mkdir(dirname(units.logFile), { recursive: true });
    const domain = `gui/${c.uid ?? 0}`;
    // bootstrap fails when the label is already loaded. Unload first, the
    // same way the proxy service does, so a reinstall replaces the plist.
    // The running check above is what keeps this from killing a redeploy.
    c.run('launchctl', ['bootout', `${domain}/${COMPOSE_UPDATE_LABEL}`]);
    const boot = c.run('launchctl', ['bootstrap', domain, units.servicePath]);
    if (boot.code !== 0) return { ok: false, error: boot.stderr.trim() || `launchctl bootstrap exited ${boot.code}` };
    c.log(`[TeamClaude] Compose auto-update installed: ${units.servicePath}`);
    c.log(`[TeamClaude] Every ${plan.everyLabel}: git pull, docker compose build, docker compose up -d (${plan.script}).`);
    c.log(`[TeamClaude] Checkout: ${plan.checkout}`);
    if (captured.length) c.log(`[TeamClaude] Deployment environment: ${captured.join(', ')}`);
    c.log(`[TeamClaude] Logs: ${units.logFile}`);
    c.log(`[TeamClaude] The dashboard's Update button needs Linux for now; it is not set up.`);
    return { ok: true, file: units.servicePath, checkout: plan.checkout, every: plan.everyLabel ?? 'off', dashboard: null, dashboardNote: plan.dashboardNote };
  }

  // `--every off` after an install that had a timer: the timer has to go, or
  // it keeps firing. A timer that was never loaded is not an error.
  if (plan.seconds == null && units.timerPath && c.exists(units.timerPath)) {
    const disabled = c.run('systemctl', ['--user', 'disable', '--now', COMPOSE_UPDATE_TIMER]);
    const disableFailed = stopFailure(disabled, `systemctl disable exited ${disabled.code}`);
    if (disableFailed) return fail(disableFailed);
    const cleaned = c.run('systemctl', ['--user', 'clean', COMPOSE_UPDATE_TIMER, '--what=state']);
    const cleanFailed = stopFailure(cleaned, `systemctl clean exited ${cleaned.code}`);
    if (cleanFailed) return fail(cleanFailed);
    await rm(units.timerPath, { force: true });
  }
  // A button an earlier install set up and this one cannot: its path unit would
  // keep starting a service that no longer deletes the request, over and over,
  // and the proxy would keep offering a button that does nothing.
  if (!plan.dashboard && units.pathPath && c.exists(units.pathPath)) {
    const unwatched = c.run('systemctl', ['--user', 'disable', '--now', COMPOSE_UPDATE_PATH]);
    const unwatchFailed = stopFailure(unwatched, `systemctl disable exited ${unwatched.code}`);
    if (unwatchFailed) return fail(unwatchFailed);
    await rm(units.pathPath, { force: true });
  }
  // A oneshot that has already started keeps running across daemon-reload.
  // Stopping the service would signal it mid-rollback, so this path never does.
  const reloaded = c.run('systemctl', ['--user', 'daemon-reload']);
  if (reloaded.code !== 0) return fail(reloaded.stderr.trim() || `systemctl daemon-reload exited ${reloaded.code}`);
  // --now starts the timer, not the oneshot. The oneshot runs when the
  // timer elapses. enable of the service would not schedule anything.
  if (plan.seconds != null) {
    const enabled = c.run('systemctl', ['--user', 'enable', '--now', COMPOSE_UPDATE_TIMER]);
    if (enabled.code !== 0) return fail(enabled.stderr.trim() || `systemctl enable exited ${enabled.code}`);
  }
  // --now on the path unit runs the service at once if a request is already
  // waiting, which is what the click that wrote it meant.
  if (plan.dashboard) {
    const watching = c.run('systemctl', ['--user', 'enable', '--now', COMPOSE_UPDATE_PATH]);
    if (watching.code !== 0) return fail(watching.stderr.trim() || `systemctl enable exited ${watching.code}`);
  }
  c.log(`[TeamClaude] Compose auto-update installed: ${units.timerPath && units.timerText ? units.timerPath : units.pathPath}`);
  if (plan.seconds != null) {
    c.log(`[TeamClaude] Every ${plan.everyLabel}: git pull, docker compose build, docker compose up -d (${plan.script}).`);
  } else {
    c.log(`[TeamClaude] No timer (--every off): it updates only when the dashboard asks (${plan.script}).`);
  }
  c.log(`[TeamClaude] Checkout: ${plan.checkout}`);
  if (captured.length) c.log(`[TeamClaude] Deployment environment: ${captured.join(', ')}`);
  c.log(`[TeamClaude] Logs: journalctl --user --unit ${COMPOSE_UPDATE_SERVICE}`);
  if (plan.dashboard) {
    c.log(`[TeamClaude] Dashboard Update button: on. A click writes ${plan.dashboard.files.request}, and ${COMPOSE_UPDATE_PATH} runs the update when it appears.`);
  } else if (plan.dashboardNote) {
    c.log(`[TeamClaude] The dashboard's Update button will not work: ${plan.dashboardNote}. The timer still updates this checkout.`);
  }
  c.log('[TeamClaude] To keep the updater with no session open: loginctl enable-linger $USER');
  return {
    ok: true,
    file: units.timerPath && units.timerText ? units.timerPath : units.pathPath || units.servicePath,
    checkout: plan.checkout,
    every: plan.everyLabel ?? 'off',
    dashboard: plan.dashboard ? { request: plan.dashboard.files.request, updater: plan.dashboard.files.updater } : null,
    dashboardNote: plan.dashboardNote,
  };
}

/**
 * @param {ComposeUpdateOpts} [opts]
 * @returns {Promise<{ ok: true, file: string } | { ok: false, error: string }>}
 */
export async function uninstallComposeUpdate(opts = {}) {
  const c = context(opts);
  if (!c.kind) return { ok: false, error: `No timer integration for ${c.platform}.` };
  if (c.inContainer) return { ok: false, error: 'Refusing to change a timer from inside the container. Run this on the host.' };
  if (c.uid === 0) return { ok: false, error: 'Refusing to change a timer as root. Run it as the user who owns the checkout.' };
  if (c.kind === 'launchd') {
    const file = composeUpdateAgentPath(c.home);
    const busy = launchdBusyError(c);
    if (busy) return { ok: false, error: busy };
    const out = c.run('launchctl', ['bootout', `gui/${c.uid ?? 0}/${COMPOSE_UPDATE_LABEL}`]);
    const failed = stopFailure(out, `launchctl bootout exited ${out.code}`);
    if (failed) return { ok: false, error: failed };
    await rm(file, { force: true });
    c.log(`[TeamClaude] Compose auto-update removed: ${file}`);
    return { ok: true, file };
  }
  const service = composeUpdateServicePath(c.home, c.xdgConfig);
  const timer = composeUpdateTimerPath(c.home, c.xdgConfig);
  const pathUnit = composeUpdatePathUnitPath(c.home, c.xdgConfig);
  // Where the proxy looks for the updater is written in the units, and the
  // units are about to go.
  const updater = await installedUpdaterFile(c);
  // disable --now of the timer leaves a oneshot that has already started.
  // `systemctl stop` on the service would kill it mid-rollback, so that is not done.
  const disabled = c.run('systemctl', ['--user', 'disable', '--now', COMPOSE_UPDATE_TIMER]);
  const disableFailed = stopFailure(disabled, `systemctl disable exited ${disabled.code}`);
  if (disableFailed) return { ok: false, error: disableFailed };
  const unwatched = c.run('systemctl', ['--user', 'disable', '--now', COMPOSE_UPDATE_PATH]);
  const unwatchFailed = stopFailure(unwatched, `systemctl disable exited ${unwatched.code}`);
  if (unwatchFailed) return { ok: false, error: unwatchFailed };
  // Drops the Persistent= stamp. A timer that was never loaded is not an error.
  const cleaned = c.run('systemctl', ['--user', 'clean', COMPOSE_UPDATE_TIMER, '--what=state']);
  const cleanFailed = stopFailure(cleaned, `systemctl clean exited ${cleaned.code}`);
  if (cleanFailed) return { ok: false, error: cleanFailed };
  await rm(service, { force: true });
  await rm(timer, { force: true });
  await rm(pathUnit, { force: true });
  // With nothing left to act on a request, the proxy must stop offering one.
  if (updater) {
    try {
      await rm(updater, { force: true });
    } catch (err) {
      return { ok: false, error: `The units are removed, but ${updater} is not: ${err instanceof Error ? err.message : String(err)}. Delete it, or the dashboard keeps showing an Update button that does nothing.` };
    }
  }
  const reloaded = c.run('systemctl', ['--user', 'daemon-reload']);
  if (reloaded.code !== 0) return { ok: false, error: reloaded.stderr.trim() || reloaded.stdout.trim() || `systemctl daemon-reload exited ${reloaded.code}` };
  c.log(`[TeamClaude] Compose updater removed from ${dirname(service)}${updater ? `, and ${updater}` : ''}`);
  return { ok: true, file: timer };
}

/**
 * @param {string} text
 * @returns {string | null}
 */
export function checkoutFromService(text) {
  const marked = /^# teamclaude-compose-checkout=(.*)$/m.exec(text);
  if (marked) return marked[1];
  const wd = /^WorkingDirectory=(.*)$/m.exec(text);
  return wd ? systemdUnquote(wd[1]) : null;
}

/**
 * @param {string} text
 * @returns {string | null}
 */
export function everyFromTimer(text) {
  const marked = /^# teamclaude-compose-every=(\S+)/m.exec(text);
  if (marked) return marked[1];
  const span = /^OnUnitActiveSec=(.*)$/m.exec(text);
  if (span) return span[1].trim();
  if (/^OnCalendar=daily$/m.test(text)) return '1d';
  if (/^OnCalendar=hourly$/m.test(text)) return '1h';
  return null;
}

/**
 * @param {string} text
 * @returns {string | null}
 */
export function checkoutFromPlist(text) {
  const m = /<key>WorkingDirectory<\/key>\s*<string>([^<]*)<\/string>/.exec(text);
  return m ? xmlUnescape(m[1]) : null;
}

/**
 * @param {string} text
 * @returns {string | null}
 */
export function everyFromPlist(text) {
  const m = /<key>StartInterval<\/key>\s*<integer>(\d+)<\/integer>/.exec(text);
  if (!m) return null;
  return formatEvery(Number(m[1]));
}

/**
 * The next run, as an ISO timestamp.
 *
 * `systemctl show --property=NextElapseUSecRealtime --value` prints a local
 * clock time (`Fri 2026-11-06 00:00:00 CST`), not the microsecond count the
 * same property has on D-Bus. The clock time is read as local and the
 * timezone abbreviation is ignored: `CST` is not a unique zone, and this is
 * the form show prints by default. A bare integer is that microsecond count,
 * which is what the D-Bus property is and what some builds print instead.
 * Empty, `0` and `n/a` mean there is no realtime elapse (a monotonic timer
 * leaves this property unset).
 * @param {string} value
 * @returns {string | null}
 */
export function parseNextElapse(value) {
  const raw = String(value ?? '').trim();
  if (!raw || raw === 'n/a' || raw === '0') return null;
  if (/^\d+$/.test(raw)) {
    const ms = Number(raw) / 1000;
    if (!Number.isFinite(ms) || ms < 1_000_000_000_000) return null;
    return new Date(ms).toISOString();
  }
  const m = /(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(raw);
  if (!m) return null;
  const date = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

/**
 * @typedef {Object} DashboardStatus  the dashboard's Update button, on the host's side
 * @property {boolean} installed  the path unit is on disk
 * @property {boolean} active  systemd is watching for the request file
 * @property {string} file  the path unit
 * @property {string | null} request  the file a click writes
 * @property {string | null} updater  the file that tells the proxy this updater exists
 * @property {boolean} updaterPresent  that file is there
 */

/**
 * `installed` and `active` cover the updater as a whole: the timer, the path
 * unit, or both. `file` is the timer's unit, or the path unit's when there is
 * no timer. `dashboard` is null where the button does not exist (launchd).
 * @param {ComposeUpdateOpts} [opts]
 * @returns {Promise<{ supported: boolean, refused: boolean, installed: boolean, active: boolean, detail: string, file: string | null, checkout: string | null, every: string | null, next: string | null, logs: string | null, dashboard: DashboardStatus | null }>}
 */
export async function composeUpdateStatus(opts = {}) {
  const c = context(opts);
  const empty = {
    supported: false,
    refused: false,
    installed: false,
    active: false,
    detail: `No timer integration for ${c.platform}.`,
    file: /** @type {string | null} */ (null),
    checkout: /** @type {string | null} */ (null),
    every: /** @type {string | null} */ (null),
    next: /** @type {string | null} */ (null),
    logs: /** @type {string | null} */ (null),
    dashboard: /** @type {DashboardStatus | null} */ (null),
  };
  if (c.inContainer) {
    return { ...empty, refused: true, detail: 'Refusing to look for a timer from inside the container. Run this on the host.' };
  }
  if (!c.kind) return empty;
  if (c.kind === 'launchd') {
    const file = composeUpdateAgentPath(c.home);
    const text = await readFile(file, 'utf8').catch(() => null);
    const printed = c.run('launchctl', ['print', `gui/${c.uid ?? 0}/${COMPOSE_UPDATE_LABEL}`]);
    return {
      supported: true,
      refused: false,
      installed: text != null,
      active: printed.code === 0,
      detail: text == null ? 'not installed' : (printed.code === 0 ? 'loaded' : 'not loaded'),
      file,
      checkout: text ? checkoutFromPlist(text) : null,
      every: text ? everyFromPlist(text) : null,
      next: null,
      logs: composeUpdateLogPath(c.home),
      dashboard: null,
    };
  }
  const timerFile = composeUpdateTimerPath(c.home, c.xdgConfig);
  const pathFile = composeUpdatePathUnitPath(c.home, c.xdgConfig);
  const service = composeUpdateServicePath(c.home, c.xdgConfig);
  const timerText = await readFile(timerFile, 'utf8').catch(() => null);
  const pathText = await readFile(pathFile, 'utf8').catch(() => null);
  const serviceText = await readFile(service, 'utf8').catch(() => null);
  const timerState = timerText == null ? '' : c.run('systemctl', ['--user', 'is-active', COMPOSE_UPDATE_TIMER]).stdout.trim();
  const pathState = pathText == null ? '' : c.run('systemctl', ['--user', 'is-active', COMPOSE_UPDATE_PATH]).stdout.trim();
  const next = timerText == null ? null : c.run('systemctl', ['--user', 'show', COMPOSE_UPDATE_TIMER, '--property=NextElapseUSecRealtime', '--value']);
  const updater = markerFrom(pathText, 'updater') ?? markerFrom(serviceText, 'updater');
  return {
    supported: true,
    refused: false,
    installed: timerText != null || pathText != null,
    active: timerState === 'active' || pathState === 'active',
    detail: timerText != null ? (timerState || 'unknown') : pathText != null ? (pathState || 'unknown') : 'not installed',
    file: timerText == null && pathText != null ? pathFile : timerFile,
    checkout: serviceText ? checkoutFromService(serviceText) : null,
    every: timerText ? everyFromTimer(timerText) : null,
    next: next && next.code === 0 ? parseNextElapse(next.stdout) : null,
    logs: `journalctl --user --unit ${COMPOSE_UPDATE_SERVICE}`,
    dashboard: {
      installed: pathText != null,
      active: pathState === 'active',
      file: pathFile,
      request: markerFrom(pathText, 'request'),
      updater,
      updaterPresent: updater != null && c.exists(updater),
    },
  };
}
