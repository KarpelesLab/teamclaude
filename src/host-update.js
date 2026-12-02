// The dashboard's Update button, on the proxy's side of the container wall.
//
// The proxy in the image cannot update itself: it has no git checkout, no
// Docker socket and no npm, and it must not grow any of them. So it only
// asks. A click writes a request file next to the config, in the directory
// the host bind-mounts at /data. The host's updater (`teamclaude update
// compose install`, src/compose-update.js) watches for that file and runs
// scripts/redeploy.sh, which reports back through a status file and a log in
// the same directory. The request carries no parameters: whoever can click
// can ask for the checked-out branch to be pulled and deployed, never choose
// what runs.
//
// Each file has exactly one writer:
//   request  the proxy (POST /teamclaude/update); the host deletes it when a run starts
//   updater  `update compose install` on the host; `uninstall` removes it
//   status   scripts/redeploy.sh, rewritten at every step
//   log      scripts/redeploy.sh, the output of the latest run
//
// The proxy reads those files at one boundary, here, and nothing past it sees
// raw JSON: a file that is missing, unreadable or malformed, or a field of the
// wrong shape, reads as absent, so a half-written status file or a stray
// directory can never throw into the route. What the dashboard shows is one
// pure decision (`updatePhase`) over what was read, with the clock passed in.

import { open, rename, unlink, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { envVar } from './brand.js';
import { safeLine } from './safe-text.js';

/**
 * @typedef {Object} UpdateFiles
 * @property {string} request  the proxy writes it to ask for an update
 * @property {string} updater  the host writes it when its updater is installed
 * @property {string} status   redeploy.sh writes the run's state here
 * @property {string} log      redeploy.sh writes the run's output here
 */

/**
 * The update files that sit beside a config file, named the way the state
 * file is (config.js): `/data/teamclaude.json` gives `/data/teamclaude.update.json`
 * and so on. The proxy and the host installer both call this, each with the
 * config path as it sees it, so the two agree on the names.
 *
 * @param {string} configPath
 * @returns {UpdateFiles}
 */
export function updateFiles(configPath) {
  const base = configPath.endsWith('.json') ? configPath.slice(0, -'.json'.length) : configPath;
  return {
    request: `${base}.update-request.json`,
    updater: `${base}.updater.json`,
    status: `${base}.update.json`,
    log: `${base}.update.log`,
  };
}

// A request nobody has picked up after this long means the host's updater is
// not watching: its timer is stopped, or the unit was removed.
export const REQUEST_STUCK_MS = 2 * 60_000;
// A run that says `running` for this long was killed in the middle: the script
// writes `running` first and its last write is always a final state.
export const RUN_STUCK_MS = 2 * 60 * 60_000;
// The log is shown as its last lines, and each is bounded: build output has
// long lines, and the page is not a terminal.
export const LOG_LINES = 40;
const LOG_LINE_MAX = 240;
// How much of the end of the log is read to find those lines.
const LOG_TAIL_BYTES = 64 * 1024;
// The JSON files are a few hundred bytes. One that is bigger than this is not
// what the host wrote, and a truncated read of it fails to parse.
const JSON_MAX_BYTES = 64 * 1024;

const RUN_STATES = /** @type {const} */ (['running', 'updated', 'current', 'failed', 'rolled-back']);
const RUN_STEPS = /** @type {const} */ (['pull', 'build', 'start', 'switch']);
const RUN_MODES = /** @type {const} */ (['handoff', 'restart']);

/** @typedef {typeof RUN_STATES[number]} RunState */
/** @typedef {typeof RUN_STEPS[number]} RunStep */
/** @typedef {typeof RUN_MODES[number]} RunMode */

/**
 * @typedef {Object} UpdaterInfo  what `update compose install` wrote on the host
 * @property {string} kind  how the host runs it, `systemd` today
 * @property {string|null} every  how often it checks by itself (`1d`), null when it only runs on a click
 * @property {string} installedAt  ISO timestamp
 */

/**
 * @typedef {Object} UpdateRequest
 * @property {string} requestedAt  ISO timestamp
 */

/**
 * @typedef {Object} UpdateRun  the host script's report on its latest run
 * @property {RunState} state
 * @property {RunStep|null} step  where a running or failed run is
 * @property {RunMode|null} mode  `handoff` starts the new version beside the old one, `restart` replaces it
 * @property {string|null} from  the commit the machine ran before
 * @property {string|null} to  the commit it was moving to
 * @property {string} startedAt  ISO timestamp
 * @property {string|null} finishedAt  ISO timestamp, null while it runs
 * @property {string} message  one line, for the person looking at the page
 */

/** @typedef {'unavailable'|'idle'|'requested'|RunState} UpdatePhaseName */

/**
 * What the update panel is in. `stuck` exists only where something can stop
 * progressing: a request nobody picks up, a run that never reports back.
 * @typedef {{ phase: 'unavailable'|'idle'|'updated'|'current'|'failed'|'rolled-back', stuck: false }
 *   | { phase: 'requested'|'running', stuck: boolean }} UpdatePhase
 */

/**
 * @typedef {Object} UpdateFilesState  the files beside the config, parsed
 * @property {UpdaterInfo|null} updater
 * @property {UpdateRequest|null} request
 * @property {UpdateRun|null} run
 */

/**
 * What GET /teamclaude/update says about the files, besides the version that
 * is running (the route adds that from the server's own status).
 * @typedef {{ phase: UpdatePhaseName, stuck: boolean, updater: UpdaterInfo|null, requestedAt: string|null, run: UpdateRun|null, log: string[] }} UpdateView
 */

/**
 * @template T
 * @param {readonly T[]} list
 * @param {unknown} value
 * @returns {value is T}
 */
function isOneOf(list, value) {
  return list.includes(/** @type {T} */ (value));
}

/**
 * A JSON object out of a file's text, or null for anything else: no text, bad
 * JSON, an array, a scalar.
 * @param {string|null} text
 * @returns {Record<string, unknown>|null}
 */
function parseObject(text) {
  if (text === null) return null;
  try {
    const value = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * A timestamp as the canonical ISO string, or null when the value is not a
 * string that names a moment. Canonical so what is shown and what is compared
 * are the same thing, and so a value with stray characters in it is not passed on.
 * @param {unknown} value
 * @returns {string|null}
 */
function isoOrNull(value) {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/**
 * @param {unknown} value
 * @param {number} max
 * @returns {string|null}
 */
function shortTextOrNull(value, max) {
  return typeof value === 'string' && value.trim() !== '' ? safeLine(value, max) : null;
}

/**
 * The host's updater file. It needs a `kind` and an `installedAt`; a file
 * without them is not one the installer wrote, and reads as no updater.
 * @param {string|null} text
 * @returns {UpdaterInfo|null}
 */
export function parseUpdater(text) {
  const o = parseObject(text);
  if (!o) return null;
  const kind = shortTextOrNull(o.kind, 32);
  const installedAt = isoOrNull(o.installedAt);
  if (!kind || !installedAt) return null;
  return { kind, every: shortTextOrNull(o.every, 32), installedAt };
}

/**
 * The proxy's own request file.
 * @param {string|null} text
 * @returns {UpdateRequest|null}
 */
export function parseRequest(text) {
  const requestedAt = isoOrNull(parseObject(text)?.requestedAt);
  return requestedAt ? { requestedAt } : null;
}

/**
 * The run report. `state` and `startedAt` are what the phase is decided from,
 * so a report without them is no report; every other field that is the wrong
 * shape is null (or empty) rather than failing the whole read.
 * @param {string|null} text
 * @returns {UpdateRun|null}
 */
export function parseRun(text) {
  const o = parseObject(text);
  if (!o) return null;
  const startedAt = isoOrNull(o.startedAt);
  if (!isOneOf(RUN_STATES, o.state) || !startedAt) return null;
  return {
    state: o.state,
    step: isOneOf(RUN_STEPS, o.step) ? o.step : null,
    mode: isOneOf(RUN_MODES, o.mode) ? o.mode : null,
    from: commitOrNull(o.from),
    to: commitOrNull(o.to),
    startedAt,
    finishedAt: isoOrNull(o.finishedAt),
    message: typeof o.message === 'string' ? safeLine(o.message, LOG_LINE_MAX) : '',
  };
}

/**
 * @param {unknown} value
 * @returns {string|null}
 */
function commitOrNull(value) {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) ? value : null;
}

/**
 * The last lines of a log, each stripped of anything that could rewrite the
 * page's text or forge a line. Build output carries colour codes and carriage
 * returns, which is why they go through `safeLine`.
 * @param {string|null} text
 * @param {number} [count]
 * @returns {string[]}
 */
export function tailLines(text, count = LOG_LINES) {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  return lines.slice(-count).map(line => safeLine(line, LOG_LINE_MAX));
}

/**
 * The phase the panel is in, and whether it has stopped making progress.
 *
 * The order is the point. With no updater there is nothing to ask. A run that
 * says `running` outranks a request, since the request is for the next one. A
 * request nobody has picked up outranks an old finished run, which is why a
 * click right after a failure shows `requested` and not `failed`. Only then
 * does the last report speak.
 *
 * @param {UpdateFilesState} state
 * @param {number} now  ms since the epoch
 * @returns {UpdatePhase}
 */
export function updatePhase({ updater, request, run }, now) {
  if (!updater) return { phase: 'unavailable', stuck: false };
  if (run && run.state === 'running') {
    return { phase: 'running', stuck: now - Date.parse(run.startedAt) > RUN_STUCK_MS };
  }
  if (request) {
    return { phase: 'requested', stuck: now - Date.parse(request.requestedAt) > REQUEST_STUCK_MS };
  }
  if (!run) return { phase: 'idle', stuck: false };
  return { phase: /** @type {Exclude<RunState, 'running'>} */ (run.state), stuck: false };
}

/**
 * A file's text, or null when it cannot be read: missing, a directory, no
 * permission. Bounded, so a file that is not what the host wrote cannot make
 * the route read gigabytes.
 * @param {string} path
 * @param {number} maxBytes
 * @param {{ tail?: boolean }} [opts]  read the end of the file instead of the start
 * @returns {Promise<string|null>}
 */
async function readText(path, maxBytes, { tail = false } = {}) {
  /** @type {import('node:fs/promises').FileHandle|undefined} */
  let handle;
  try {
    handle = await open(path, 'r');
    const { size } = await handle.stat();
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    const position = tail ? size - length : 0;
    const { bytesRead } = await handle.read(buffer, 0, length, position);
    let text = buffer.toString('utf8', 0, bytesRead);
    // A tail that starts mid-line would show half a line as the first one.
    if (tail && position > 0) text = text.slice(text.indexOf('\n') + 1);
    return text;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * The updater file, parsed: what POST /teamclaude/update checks before it writes.
 * @param {UpdateFiles} files
 * @returns {Promise<UpdaterInfo|null>}
 */
export async function readUpdater(files) {
  return parseUpdater(await readText(files.updater, JSON_MAX_BYTES));
}

/**
 * Everything GET /teamclaude/update reports about the files.
 * @param {UpdateFiles} files
 * @param {number} [now]  ms since the epoch
 * @returns {Promise<UpdateView>}
 */
export async function readUpdateView(files, now = Date.now()) {
  const [updater, request, run, log] = await Promise.all([
    readText(files.updater, JSON_MAX_BYTES).then(parseUpdater),
    readText(files.request, JSON_MAX_BYTES).then(parseRequest),
    readText(files.status, JSON_MAX_BYTES).then(parseRun),
    readText(files.log, LOG_TAIL_BYTES, { tail: true }).then(text => tailLines(text)),
  ]);
  const { phase, stuck } = updatePhase({ updater, request, run }, now);
  return { phase, stuck, updater, requestedAt: request?.requestedAt ?? null, run, log };
}

/**
 * Ask the host for an update: write the request file where the host's updater
 * looks for it. Written to a temporary file in the same directory and renamed
 * over the name, so the host never reads half of it, and 0600 like the config
 * beside it. A request already waiting is replaced.
 *
 * @param {UpdateFiles} files
 * @param {number} [now]  ms since the epoch
 * @returns {Promise<{ requestedAt: string }>}
 */
export async function writeUpdateRequest(files, now = Date.now()) {
  const requestedAt = new Date(now).toISOString();
  const temp = `${files.request}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify({ requestedAt })}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temp, files.request);
  } catch (err) {
    await unlink(temp).catch(() => {});
    throw err;
  }
  return { requestedAt };
}

/**
 * The commit this build came from, as the image says it (`TEAMCLAUDE_REVISION`,
 * set from the build argument), or null when it does not say or says something
 * that is not a commit id: the build default is the word `unknown`.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string|null}
 */
export function runningRevision(env = process.env) {
  const value = envVar('REVISION', env);
  return typeof value === 'string' && /^[0-9a-f]{7,40}$/.test(value) ? value : null;
}
