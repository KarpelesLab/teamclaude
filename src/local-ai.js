// Local AI: a managed oxinfer instance (https://github.com/KarpelesLab/oxinfer)
// that TeamClaude launches, routes requests to, and stops.
//
// The pieces:
//
//   - `localAI` in the config (resolveLocalAIConfig): which oxinfer to run (a
//     downloaded release, or the operator's own `binary`), which models it may
//     load, and the image model the MCP `generate_image` tool uses.
//   - The instance (LocalAI): started with the server (`autoStart`) or by the
//     first request that needs it, on a loopback port the OS picks, plain HTTP,
//     with a random per-launch API key passed in its environment and
//     `--no-local-admin`, so no other process on the machine can use it. It
//     exits by itself after `idleShutdownMinutes` with nothing loaded (oxinfer's
//     --idle-shutdown), so an instance TeamClaude lost track of does not run
//     forever; that exit is normal, and the next request starts it again. A
//     crash is restarted with backoff. A reload that changes the block, or
//     turns it off, stops it.
//   - Routing: an account with `"localAI": true` is served by this instance
//     (account-manager.js gates it to the models its `modelMap` or a route
//     names; server.js fills in the address and key when forwarding).
//   - Passthrough (serveLocalAIPassthrough): /v1/images/*, /v1/audio/* and
//     /v1/embeddings on TeamClaude's own port go to the instance, behind the
//     proxy's own authentication.
//
// Everything that reaches oxinfer's command line is validated here against
// strict patterns: there are no free-form arguments, and the process is
// spawned with an argument array, never through a shell, with an environment
// built from an allowlist rather than inherited whole.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { dirname, isAbsolute, join, basename } from 'node:path';
import { installOxinfer, listInstalled, parseVersion, pruneInstalls, verifyInstalled } from './oxinfer-install.js';
import { safeLine } from './safe-text.js';

/** Thrown for a `localAI` block that cannot be used; the message says why. */
export class LocalAIConfigError extends Error {}

/** Thrown when the instance cannot serve a request right now. */
export class LocalAIUnavailable extends Error {}

/**
 * @typedef {{ id: string, source: string, options: Array<[string, string]> }} LocalModel
 * @typedef {{
 *   enabled: boolean,
 *   version: string,
 *   binary: string|null,
 *   models: LocalModel[],
 *   imageModel: string|null,
 *   memoryGb: number|null,
 *   parallel: number|null,
 *   idleShutdownMinutes: number,
 *   outputDir: string,
 *   autoStart: boolean,
 *   cacheDir: string|null,
 *   hfToken: string|null,
 *   download: boolean,
 * }} LocalAIConfig
 * @typedef {{ url: string, key: string }} Endpoint
 */

export const DEFAULT_IDLE_SHUTDOWN_MINUTES = 30;

const KEYS = new Set(['enabled', 'version', 'binary', 'models', 'imageModel', 'memoryGb', 'parallel', 'idleShutdownMinutes', 'outputDir', 'autoStart', 'cacheDir', 'hfToken', 'download']);

// A model id is what clients name: letters, digits and . _ - / : — never a
// comma, `=`, `@` (oxinfer's MODEL@PROFILE) or whitespace, never a leading `-`.
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
// A repo id `org/name`, optionally `:QUANT`.
const REPO_SOURCE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}(?::[A-Za-z0-9][A-Za-z0-9._-]{0,63})?$/;
// An option key, as oxinfer spells them (max_context, kind, device, ...).
const OPTION_KEY_RE = /^[a-z][a-z0-9_]{0,31}$/;
// An option value: no comma or `=` (they separate options), no whitespace.
const OPTION_VALUE_RE = /^[A-Za-z0-9._:/+-]{1,256}$/;

/**
 * Whether `path` is an absolute path fit for a command-line value: no comma
 * or `=` (they would split a `--model` value), no control character, and not
 * starting with `-`.
 * @param {string} path
 */
function isSafeAbsolutePath(path) {
  if (typeof path !== 'string' || path.length === 0 || path.length > 1024) return false;
  if (/[\0-\x1f\x7f,=]/.test(path)) return false;
  return isAbsolute(path) && (path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path));
}

/**
 * The directory beside the config that local AI keeps its files in: the
 * installed oxinfer releases and the images it generated.
 * @param {string} configPath
 */
export function localAIHome(configPath) {
  const base = basename(configPath).replace(/\.json$/, '');
  return join(dirname(configPath), `${base}-local-ai`);
}

/**
 * @param {string} where
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function integerIn(where, value, min, max) {
  if (!Number.isInteger(value) || /** @type {number} */ (value) < min || /** @type {number} */ (value) > max) {
    throw new LocalAIConfigError(`localAI.${where} must be a whole number from ${min} to ${max}`);
  }
  return /** @type {number} */ (value);
}

/**
 * The model entry `id: spec`, validated.
 * @param {string} id
 * @param {unknown} spec
 * @returns {LocalModel}
 */
function resolveModel(id, spec) {
  if (!MODEL_ID_RE.test(id)) throw new LocalAIConfigError(`localAI.models: "${safeLine(id, 64)}" is not a usable model id (letters, digits, . _ - / :)`);
  /** @type {unknown} */
  let source = spec;
  /** @type {unknown} */
  let options = undefined;
  if (spec && typeof spec === 'object' && !Array.isArray(spec)) {
    const entry = /** @type {Record<string, unknown>} */ (spec);
    for (const key of Object.keys(entry)) {
      if (key !== 'source' && key !== 'options') throw new LocalAIConfigError(`localAI.models.${id}: unknown key "${safeLine(key, 32)}" (source, options)`);
    }
    source = entry.source;
    options = entry.options;
  }
  if (typeof source !== 'string' || !(REPO_SOURCE_RE.test(source) || isSafeAbsolutePath(source))) {
    throw new LocalAIConfigError(`localAI.models.${id}: the source must be a repo id (org/name or org/name:QUANT) or an absolute path without commas or "="`);
  }
  /** @type {Array<[string, string]>} */
  const pairs = [];
  if (options !== undefined) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw new LocalAIConfigError(`localAI.models.${id}.options must be an object`);
    for (const [key, raw] of Object.entries(/** @type {Record<string, unknown>} */ (options))) {
      if (!OPTION_KEY_RE.test(key)) throw new LocalAIConfigError(`localAI.models.${id}.options: "${safeLine(key, 32)}" is not an option name`);
      const value = typeof raw === 'boolean' ? (raw ? '1' : '0')
        : typeof raw === 'number' && Number.isFinite(raw) ? String(raw)
          : typeof raw === 'string' ? raw : null;
      if (value == null || !(OPTION_VALUE_RE.test(value) || isSafeAbsolutePath(value))) {
        throw new LocalAIConfigError(`localAI.models.${id}.options.${key}: a value is a number, a boolean, or text without commas, "=" or spaces`);
      }
      pairs.push([key, value]);
    }
  }
  return { id, source, options: pairs };
}

/**
 * The `localAI` block, validated and with its defaults, or null when the
 * config has none. Throws LocalAIConfigError naming the first problem.
 * @param {unknown} raw
 * @param {{ home: string }} paths `home` is localAIHome(config path)
 * @returns {LocalAIConfig|null}
 */
export function resolveLocalAIConfig(raw, { home }) {
  if (raw == null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new LocalAIConfigError('localAI must be an object');
  const c = /** @type {Record<string, unknown>} */ (raw);
  for (const key of Object.keys(c)) {
    if (!KEYS.has(key)) throw new LocalAIConfigError(`localAI: unknown key "${safeLine(key, 32)}"`);
  }
  for (const key of ['enabled', 'autoStart', 'download']) {
    if (c[key] !== undefined && typeof c[key] !== 'boolean') throw new LocalAIConfigError(`localAI.${key} must be true or false`);
  }
  let version = 'latest';
  if (c.version !== undefined) {
    const v = c.version === 'latest' ? 'latest' : parseVersion(c.version);
    if (!v) throw new LocalAIConfigError('localAI.version must be "latest" or a version such as "0.0.36"');
    version = v;
  }
  /** @type {string|null} */
  let binary = null;
  if (c.binary !== undefined && c.binary !== null) {
    if (typeof c.binary !== 'string' || !isSafeAbsolutePath(c.binary)) throw new LocalAIConfigError('localAI.binary must be an absolute path to an oxinfer executable');
    binary = c.binary;
  }
  /** @type {LocalModel[]} */
  const models = [];
  if (c.models !== undefined) {
    if (!c.models || typeof c.models !== 'object' || Array.isArray(c.models)) throw new LocalAIConfigError('localAI.models must be an object of model id to source');
    for (const [id, spec] of Object.entries(/** @type {Record<string, unknown>} */ (c.models))) models.push(resolveModel(id, spec));
  }
  if (models.length > 64) throw new LocalAIConfigError('localAI.models lists more than 64 models');
  /** @type {string|null} */
  let imageModel = null;
  if (c.imageModel !== undefined && c.imageModel !== null) {
    if (typeof c.imageModel !== 'string' || !models.some((m) => m.id === c.imageModel)) throw new LocalAIConfigError('localAI.imageModel must name one of localAI.models');
    imageModel = c.imageModel;
  }
  /** @type {number|null} */
  let memoryGb = null;
  if (c.memoryGb !== undefined && c.memoryGb !== null) {
    if (typeof c.memoryGb !== 'number' || !Number.isFinite(c.memoryGb) || c.memoryGb <= 0 || c.memoryGb > 65536) throw new LocalAIConfigError('localAI.memoryGb must be a number of gigabytes above 0');
    memoryGb = c.memoryGb;
  }
  const parallel = c.parallel === undefined || c.parallel === null ? null : integerIn('parallel', c.parallel, 1, 256);
  const idleShutdownMinutes = c.idleShutdownMinutes === undefined || c.idleShutdownMinutes === null
    ? DEFAULT_IDLE_SHUTDOWN_MINUTES : integerIn('idleShutdownMinutes', c.idleShutdownMinutes, 1, 10080);
  let outputDir = join(home, 'images');
  if (c.outputDir !== undefined && c.outputDir !== null) {
    if (typeof c.outputDir !== 'string' || !isSafeAbsolutePath(c.outputDir)) throw new LocalAIConfigError('localAI.outputDir must be an absolute path');
    outputDir = c.outputDir;
  }
  /** @type {string|null} */
  let cacheDir = null;
  if (c.cacheDir !== undefined && c.cacheDir !== null) {
    if (typeof c.cacheDir !== 'string' || !isSafeAbsolutePath(c.cacheDir)) throw new LocalAIConfigError('localAI.cacheDir must be an absolute path');
    cacheDir = c.cacheDir;
  }
  /** @type {string|null} */
  let hfToken = null;
  if (c.hfToken !== undefined && c.hfToken !== null) {
    if (typeof c.hfToken !== 'string' || !/^[A-Za-z0-9_-]{8,256}$/.test(c.hfToken)) throw new LocalAIConfigError('localAI.hfToken must be a Hugging Face token');
    hfToken = c.hfToken;
  }
  return {
    enabled: c.enabled === true,
    version,
    binary,
    models,
    imageModel,
    memoryGb,
    parallel,
    idleShutdownMinutes,
    outputDir,
    autoStart: c.autoStart !== false,
    cacheDir,
    hfToken,
    download: c.download === true,
  };
}

/**
 * oxinfer's command line for `cfg`: `serve` on a loopback port the OS picks,
 * plain HTTP, no admin rights for local callers (the key in its environment
 * is required of everyone), no update checks, no models beyond the listed
 * ones, out of any cluster it was once in, and its idle self-shutdown.
 * Built from validated fields only.
 * @param {LocalAIConfig} cfg
 * @returns {string[]}
 */
export function buildOxinferArgs(cfg) {
  const args = [
    'serve',
    '--host', '127.0.0.1',
    '--port', '0',
    '--no-tls',
    '--no-local-admin',
    '--no-update-check',
    '--no-auto-models',
    '--no-cluster',
    '--quiet',
    '--idle-shutdown', String(cfg.idleShutdownMinutes),
  ];
  if (cfg.memoryGb != null) args.push('--memory-gb', String(cfg.memoryGb));
  if (cfg.parallel != null) args.push('--parallel', String(cfg.parallel));
  if (cfg.download) args.push('--download');
  if (cfg.cacheDir) args.push('--cache-dir', cfg.cacheDir);
  for (const m of cfg.models) {
    const options = m.options.map(([k, v]) => `,${k}=${v}`).join('');
    args.push('--model', `${m.id}=${m.source}${options}`);
  }
  return args;
}

// What oxinfer is given of TeamClaude's environment: enough to find its
// libraries and caches, and nothing that holds a secret of TeamClaude's.
const ENV_ALLOWLIST = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'TMP', 'TEMP',
  'XDG_CACHE_HOME', 'HF_HOME', 'OXINFER_CACHE', 'CUDA_VISIBLE_DEVICES',
  'SYSTEMROOT', 'WINDIR', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA',
];

/**
 * oxinfer's environment: the allowlisted variables of `parent`, its API key
 * (in the environment rather than on the command line, which every local
 * user can read), and HF_TOKEN only when `localAI.hfToken` sets it.
 * @param {LocalAIConfig} cfg
 * @param {string} key
 * @param {Record<string, string|undefined>} [parent]
 * @returns {Record<string, string>}
 */
export function buildOxinferEnv(cfg, key, parent = process.env) {
  /** @type {Record<string, string>} */
  const env = {};
  for (const name of ENV_ALLOWLIST) {
    const value = parent[name];
    if (typeof value === 'string' && value !== '') env[name] = value;
  }
  env.OXINFER_API_KEY = key;
  if (cfg.hfToken) env.HF_TOKEN = cfg.hfToken;
  return env;
}

/**
 * The port in oxinfer's `[API: http://127.0.0.1:PORT/v1 ...]` line, which it
 * prints once its listener is bound; null for any other line.
 * @param {string} line
 * @returns {number|null}
 */
export function parseApiLine(line) {
  const m = /^\[API: http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})\/v1[\s\]]/.exec(line.trim());
  if (!m) return null;
  const port = Number(m[1]);
  return port > 0 && port < 65536 ? port : null;
}

/**
 * A GET or POST to the instance on loopback, never through any proxy.
 * @param {{ port: number, method: string, path: string, headers?: Record<string, string>, body?: Buffer|null, timeoutMs?: number, maxBytes?: number }} opts
 * @returns {Promise<{ status: number, body: Buffer }>}
 */
function loopbackRequest({ port, method, path, headers = {}, body = null, timeoutMs = 10_000, maxBytes = 64 * 1024 * 1024 }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: body ? { ...headers, 'content-length': String(body.length) } : headers }, (res) => {
      /** @type {Buffer[]} */
      const chunks = [];
      let size = 0;
      res.on('data', (/** @type {Buffer} */ chunk) => {
        size += chunk.length;
        if (size > maxBytes) { req.destroy(new Error(`the answer is larger than ${maxBytes} bytes`)); return; }
        chunks.push(chunk);
      });
      res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`no answer within ${Math.round(timeoutMs / 1000)}s`)));
    req.on('error', reject);
    req.end(body || undefined);
  });
}

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });

/**
 * @typedef {{
 *   configPath?: string,
 *   home?: string,
 *   log?: (line: string) => void,
 *   spawnImpl?: typeof spawn,
 *   install?: (version: string, root: string) => Promise<{ binary: string, version: string, digest: string, binarySha256?: string, fresh?: boolean, dir?: string, asset?: string, installedAt?: string }>,
 *   env?: Record<string, string|undefined>,
 *   startupTimeoutMs?: number,
 *   downloadStartupTimeoutMs?: number,
 *   now?: () => number,
 *   backoffMs?: (failures: number) => number,
 * }} LocalAIOptions
 */

/** The managed oxinfer instance. One per server. */
export class LocalAI {
  /** @param {LocalAIOptions} [opts] */
  constructor(opts = {}) {
    /** @type {string} */
    this.home = opts.home ?? (opts.configPath ? localAIHome(opts.configPath) : join(process.cwd(), 'teamclaude-local-ai'));
    /** @type {string} */
    this.installRoot = join(this.home, 'oxinfer');
    /** @type {(line: string) => void} */
    this.log = opts.log ?? ((line) => console.log(line));
    /** @type {typeof spawn} */
    this.spawnImpl = opts.spawnImpl ?? spawn;
    /** @type {NonNullable<LocalAIOptions['install']>} */
    this.install = opts.install ?? ((version, root) => installOxinfer(version, root, { log: this.log }));
    /** @type {Record<string, string|undefined>} */
    this.env = opts.env ?? process.env;
    /** @type {number} */
    this.startupTimeoutMs = opts.startupTimeoutMs ?? 120_000;
    /** @type {number} */
    this.downloadStartupTimeoutMs = opts.downloadStartupTimeoutMs ?? 6 * 60 * 60_000;
    /** @type {() => number} */
    this.now = opts.now ?? Date.now;
    /** @type {(failures: number) => number} how long to hold starts back after `failures` in a row */
    this.backoffMs = opts.backoffMs ?? ((failures) => Math.min(1000 * 2 ** Math.min(failures - 1, 20), 300_000));

    /** @type {LocalAIConfig|null} */
    this.cfg = null;
    /** @type {string|null} */
    this.configError = null;
    /** @type {'disabled'|'stopped'|'installing'|'starting'|'running'|'error'} */
    this.state = 'disabled';
    /** Whether the last stop was oxinfer's own idle shutdown. */
    this.idle = false;
    /** @type {import('node:child_process').ChildProcess|null} */
    this.child = null;
    /** @type {Endpoint|null} */
    this.endpoint = null;
    /** @type {number|null} */
    this.port = null;
    /** @type {number|null} */
    this.pid = null;
    /** @type {Promise<Endpoint>|null} */
    this.starting = null;
    /** Bumped by every stop and reconfiguration: events of an older launch are ignored. */
    this.generation = 0;
    this.stopping = false;
    this.failures = 0;
    /** @type {number|null} */
    this.restartAt = null;
    /** @type {ReturnType<typeof setTimeout>|null} */
    this.restartTimer = null;
    /** @type {string|null} */
    this.lastError = null;
    /** @type {number|null} */
    this.startedAt = null;
    /** @type {number|null} */
    this.readyAt = null;
    /** @type {{ binary: string, version: string|null, digest: string|null }|null} */
    this.resolved = null;
    /** @type {string|null} the `version` setting `resolved` was found for */
    this.resolvedFor = null;
    /** @type {string[]} */
    this.logTail = [];
    /** @type {{ resolve: (port: number) => void, reject: (err: Error) => void }|null} */
    this.readyWaiter = null;
  }

  /** Whether the config turns local AI on. */
  enabled() {
    return !!this.cfg?.enabled;
  }

  /** The validated config, or null. */
  config() {
    return this.cfg;
  }

  /**
   * Apply the `localAI` block (at start, and at each reload). A change stops a
   * running instance; it is started again at once when `autoStart` is on (and
   * `launch` says the server is up), else by the next request that needs it.
   * Resolves with whether anything changed.
   * @param {unknown} raw
   * @param {{ launch?: boolean }} [opts]
   * @returns {Promise<boolean>}
   */
  async configure(raw, { launch = true } = {}) {
    /** @type {LocalAIConfig|null} */
    let next = null;
    try {
      next = resolveLocalAIConfig(raw, { home: this.home });
    } catch (/** @type {any} */ err) {
      const message = err instanceof LocalAIConfigError ? err.message : String(err?.message || err);
      const changed = this.configError !== message;
      if (changed) this.log(`[TeamClaude] Local AI is off: ${message}`);
      await this.stop();
      this.cfg = null;
      this.configError = message;
      this.state = 'error';
      this.lastError = message;
      return changed;
    }
    const changed = this.configError != null || JSON.stringify(next) !== JSON.stringify(this.cfg);
    this.configError = null;
    if (!changed) return false;
    await this.stop();
    this.cfg = next;
    this.resolved = null;
    this.resolvedFor = null;
    this.failures = 0;
    this.lastError = null;
    this.state = next?.enabled ? 'stopped' : 'disabled';
    if (next?.enabled && next.autoStart && launch) this.startInBackground();
    return true;
  }

  /** Start without waiting, logging a failure (autoStart, a crash restart). */
  startInBackground() {
    this.ensureRunning().catch((/** @type {any} */ err) => {
      this.log(`[TeamClaude] Local AI: ${safeLine(err?.message || String(err), 300)}`);
    });
  }

  /**
   * The running instance's address and key, starting it first when it is not
   * running (and waiting for it to be ready). Rejects with LocalAIUnavailable
   * when local AI is off, or oxinfer cannot be started.
   * @returns {Promise<Endpoint>}
   */
  ensureRunning() {
    if (!this.cfg?.enabled) return Promise.reject(new LocalAIUnavailable(this.configError ? `local AI is off: ${this.configError}` : 'local AI is not enabled (set localAI.enabled in the config)'));
    if (this.endpoint && this.child) return Promise.resolve(this.endpoint);
    if (this.starting) return this.starting;
    if (this.restartAt != null && this.now() < this.restartAt) {
      const seconds = Math.max(1, Math.ceil((this.restartAt - this.now()) / 1000));
      return Promise.reject(new LocalAIUnavailable(`oxinfer is not running (${this.lastError || 'it failed'}); retrying in ${seconds}s`));
    }
    const pending = this._start(this.cfg);
    this.starting = pending;
    const clear = () => { if (this.starting === pending) this.starting = null; };
    pending.then(clear, clear);
    return pending;
  }

  /**
   * @param {LocalAIConfig} cfg
   * @returns {Promise<Endpoint>}
   */
  async _start(cfg) {
    const generation = this.generation;
    try {
      const resolved = await this._resolveBinary(cfg);
      if (generation !== this.generation) throw new LocalAIUnavailable('local AI was reconfigured while starting');
      this.state = 'starting';
      this.idle = false;
      const key = randomBytes(32).toString('base64url');
      /** @type {Promise<number>} */
      const ready = new Promise((resolve, reject) => { this.readyWaiter = { resolve, reject }; });
      const child = this.spawnImpl(resolved.binary, buildOxinferArgs(cfg), {
        env: buildOxinferEnv(cfg, key, this.env),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      });
      this.child = child;
      this.pid = child.pid ?? null;
      this.startedAt = this.now();
      this._attach(child);
      const limit = cfg.download ? this.downloadStartupTimeoutMs : this.startupTimeoutMs;
      /** @type {ReturnType<typeof setTimeout>|null} */
      let timer = null;
      /** @type {Promise<never>} */
      const timeout = new Promise((_resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`oxinfer did not report its address within ${Math.round(limit / 1000)}s`)), limit);
        t.unref?.();
        timer = t;
      });
      const port = await Promise.race([ready, timeout]).finally(() => {
        if (timer) clearTimeout(timer);
        this.readyWaiter = null;
      });
      await this._waitHealthy(port);
      if (generation !== this.generation || this.child !== child) throw new LocalAIUnavailable('oxinfer stopped while starting');
      this.port = port;
      this.endpoint = { url: `http://127.0.0.1:${port}`, key };
      this.state = 'running';
      this.readyAt = this.now();
      this.lastError = null;
      this.restartAt = null;
      this.log(`[TeamClaude] Local AI: oxinfer${resolved.version ? ` ${resolved.version}` : ''} running (pid ${this.pid}, port ${port})`);
      return this.endpoint;
    } catch (/** @type {any} */ err) {
      const message = safeLine(err?.message || String(err), 300);
      if (generation === this.generation) {
        const child = this.child;
        this.child = null;
        this.endpoint = null;
        this.port = null;
        this.pid = null;
        if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
        this._failed(message, false);
      }
      throw err instanceof LocalAIUnavailable ? err : new LocalAIUnavailable(`oxinfer could not be started: ${message}`);
    }
  }

  /**
   * The executable to launch: the operator's `binary`, or an install of the
   * configured version (downloaded when missing).
   * @param {LocalAIConfig} cfg
   * @returns {Promise<{ binary: string, version: string|null, digest: string|null }>}
   */
  async _resolveBinary(cfg) {
    if (cfg.binary) {
      let isFile = false;
      try { isFile = statSync(cfg.binary).isFile(); } catch { /* reported below */ }
      if (!isFile) throw new LocalAIUnavailable(`localAI.binary ${cfg.binary} is not a file`);
      if (process.platform !== 'win32') {
        try { accessSync(cfg.binary, fsConstants.X_OK); } catch { throw new LocalAIUnavailable(`localAI.binary ${cfg.binary} is not executable`); }
      }
      return { binary: cfg.binary, version: null, digest: null };
    }
    if (this.resolved && this.resolvedFor === cfg.version) {
      const recorded = (await listInstalled(this.installRoot)).find((i) => i.binary === this.resolved?.binary);
      if (recorded && await verifyInstalled(recorded)) return this.resolved;
      throw new LocalAIUnavailable(`the installed oxinfer at ${this.resolved.binary} no longer matches its recorded SHA-256; run \`teamclaude local install\``);
    }
    this.state = 'installing';
    /** @type {{ binary: string, version: string, digest: string, fresh?: boolean }} */
    let install;
    try {
      install = await this.install(cfg.version, this.installRoot);
    } catch (/** @type {any} */ err) {
      // Offline, or GitHub unreachable: an install already on disk still runs.
      const installed = await listInstalled(this.installRoot);
      const pick = cfg.version === 'latest' ? installed[0] : installed.find((i) => i.version === cfg.version);
      if (!pick) throw err;
      if (!(await verifyInstalled(pick))) throw new LocalAIUnavailable(`the installed oxinfer ${pick.version} no longer matches its recorded SHA-256; run \`teamclaude local install\``);
      this.log(`[TeamClaude] Local AI: could not check for oxinfer releases (${safeLine(err?.message || String(err), 200)}); using installed ${pick.version}`);
      install = pick;
    }
    if (install.fresh) await pruneInstalls(this.installRoot, install.version).catch(() => {});
    this.resolved = { binary: install.binary, version: install.version, digest: install.digest };
    this.resolvedFor = cfg.version;
    return this.resolved;
  }

  /**
   * Read the child's output (kept as a short tail for status), watch for its
   * address line, and follow its exit.
   * @param {import('node:child_process').ChildProcess} child
   */
  _attach(child) {
    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue;
      let partial = '';
      stream.setEncoding('utf8');
      stream.on('data', (/** @type {string} */ text) => {
        partial += text;
        if (partial.length > 64 * 1024) partial = partial.slice(-64 * 1024);
        const lines = partial.split(/\r?\n/);
        partial = lines.pop() ?? '';
        for (const line of lines) this._onLine(child, line);
      });
      stream.on('error', () => { /* the exit handler reports */ });
    }
    child.on('error', (err) => {
      if (this.child !== child) return;
      const waiter = this.readyWaiter;
      this.readyWaiter = null;
      waiter?.reject(err);
    });
    child.on('exit', (code, signal) => this._onExit(child, code, signal));
  }

  /**
   * @param {import('node:child_process').ChildProcess} child
   * @param {string} line
   */
  _onLine(child, line) {
    if (!line.trim()) return;
    this.logTail.push(safeLine(line, 300));
    if (this.logTail.length > 20) this.logTail.shift();
    if (this.child !== child || !this.readyWaiter) return;
    const port = parseApiLine(line);
    if (port != null) {
      const waiter = this.readyWaiter;
      this.readyWaiter = null;
      waiter.resolve(port);
    }
  }

  /**
   * GET /health until it answers 200 (a few tries: the address line is printed
   * once the listener is bound, so the first try normally succeeds).
   * @param {number} port
   */
  async _waitHealthy(port) {
    /** @type {any} */
    let last = null;
    for (let i = 0; i < 10; i++) {
      try {
        const res = await loopbackRequest({ port, method: 'GET', path: '/health' });
        if (res.status === 200) return;
        last = new Error(`/health answered ${res.status}`);
      } catch (err) {
        last = err;
      }
      await sleep(200);
    }
    throw new Error(`oxinfer is not healthy: ${last?.message || 'no answer'}`);
  }

  /**
   * @param {import('node:child_process').ChildProcess} child
   * @param {number|null} code
   * @param {NodeJS.Signals|null} signal
   */
  _onExit(child, code, signal) {
    if (this.child !== child) return;
    const ranFor = this.readyAt != null && this.state === 'running' ? this.now() - this.readyAt : 0;
    const wasRunning = this.state === 'running';
    this.child = null;
    this.endpoint = null;
    this.port = null;
    this.pid = null;
    const how = signal ? `signal ${signal}` : `code ${code}`;
    const waiter = this.readyWaiter;
    if (waiter) {
      this.readyWaiter = null;
      const tail = this.logTail[this.logTail.length - 1];
      waiter.reject(new Error(`oxinfer exited (${how}) before it was ready${tail ? `: ${tail}` : ''}`));
      return;
    }
    if (this.stopping) {
      this.state = this.cfg?.enabled ? 'stopped' : 'disabled';
      return;
    }
    if (code === 0 && wasRunning) {
      // oxinfer's own idle shutdown (--idle-shutdown): normal, not a crash.
      this.state = 'stopped';
      this.idle = true;
      this.failures = 0;
      this.log(`[TeamClaude] Local AI: oxinfer stopped after ${this.cfg?.idleShutdownMinutes ?? '?'} idle minutes; the next local request starts it again`);
      return;
    }
    if (ranFor >= 60_000) this.failures = 0;
    const tail = this.logTail[this.logTail.length - 1];
    this._failed(`oxinfer exited (${how})${tail ? `: ${tail}` : ''}`, true);
  }

  /**
   * Record a failure and hold further starts back for a while, doubling with
   * each failure in a row (1 s up to 5 min). A crash of a running instance is
   * restarted when the hold ends; a start that failed is retried by the next
   * request after it.
   * @param {string} message
   * @param {boolean} restart
   */
  _failed(message, restart) {
    this.failures++;
    const delay = this.backoffMs(this.failures);
    this.state = 'error';
    this.lastError = message;
    this.restartAt = this.now() + delay;
    this.log(`[TeamClaude] Local AI: ${message}; ${restart ? 'restarting' : 'retrying'} in ${Math.round(delay / 1000)}s`);
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    if (restart && this.cfg?.enabled) {
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        this.restartAt = null;
        this.startInBackground();
      }, delay);
      this.restartTimer.unref?.();
    }
  }

  /**
   * Stop the instance (SIGTERM, then SIGKILL after five seconds) and cancel a
   * pending restart. Resolves once it has exited.
   * @returns {Promise<void>}
   */
  async stop() {
    this.generation++;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.restartAt = null;
    const child = this.child;
    const waiter = this.readyWaiter;
    this.readyWaiter = null;
    waiter?.reject(new Error('stopped'));
    if (!child) {
      this.child = null;
      this.endpoint = null;
      if (this.state !== 'error' || this.cfg) this.state = this.cfg?.enabled ? 'stopped' : 'disabled';
      return;
    }
    this.stopping = true;
    try {
      await new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) { resolve(undefined); return; }
        const kill = setTimeout(() => { child.kill('SIGKILL'); }, 5000);
        kill.unref?.();
        child.once('exit', () => { clearTimeout(kill); resolve(undefined); });
        child.kill('SIGTERM');
      });
    } finally {
      this.stopping = false;
    }
    if (this.child === child) this.child = null;
    this.endpoint = null;
    this.port = null;
    this.pid = null;
    this.state = this.cfg?.enabled ? 'stopped' : 'disabled';
  }

  /** At process exit: ask the instance to stop, synchronously. */
  killNow() {
    const child = this.child;
    if (child && child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
    }
  }

  /** What status reports. Never the key. */
  status() {
    const cfg = this.cfg;
    return {
      enabled: !!cfg?.enabled,
      state: this.state,
      idle: this.state === 'stopped' && this.idle,
      pid: this.pid,
      port: this.port,
      url: this.port ? `http://127.0.0.1:${this.port}` : null,
      version: this.resolved?.version ?? null,
      digest: this.resolved?.digest ?? null,
      binary: cfg?.binary ?? this.resolved?.binary ?? null,
      startedAt: this.readyAt && this.state === 'running' ? new Date(this.readyAt).toISOString() : null,
      error: this.state === 'error' ? this.lastError : null,
      restartAt: this.restartAt != null ? new Date(this.restartAt).toISOString() : null,
      autoStart: cfg?.autoStart ?? null,
      idleShutdownMinutes: cfg?.idleShutdownMinutes ?? null,
      models: cfg ? cfg.models.map((m) => m.id) : [],
      imageModel: cfg?.imageModel ?? null,
      outputDir: cfg?.outputDir ?? null,
      log: this.state === 'error' ? this.logTail.slice(-5) : [],
    };
  }

  /**
   * Generate images with `localAI.imageModel`, save them under `outputDir`,
   * and hand them back.
   * @param {{ prompt: string, size?: string, n?: number, seed?: number, steps?: number, negative_prompt?: string }} args
   * @returns {Promise<{ model: string, images: Array<{ data: string, mimeType: string, path: string }> }>}
   */
  async generateImage(args) {
    const cfg = this.cfg;
    if (!cfg?.enabled) throw new LocalAIUnavailable('local AI is not enabled (set localAI.enabled in the config)');
    if (!cfg.imageModel) throw new LocalAIUnavailable('no image model is configured (set localAI.imageModel to one of localAI.models)');
    const endpoint = await this.ensureRunning();
    const port = Number(new URL(endpoint.url).port);
    /** @type {Record<string, unknown>} */
    const payload = { model: cfg.imageModel, prompt: args.prompt, response_format: 'b64_json', n: args.n ?? 1 };
    if (args.size) payload.size = args.size;
    if (args.seed != null) payload.seed = args.seed;
    if (args.steps != null) payload.steps = args.steps;
    if (args.negative_prompt) payload.negative_prompt = args.negative_prompt;
    const res = await loopbackRequest({
      port,
      method: 'POST',
      path: '/v1/images/generations',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${endpoint.key}` },
      body: Buffer.from(JSON.stringify(payload)),
      // A diffusion model on a CPU takes minutes, and loading it first more.
      timeoutMs: 60 * 60_000,
      maxBytes: 256 * 1024 * 1024,
    });
    /** @type {any} */
    let parsed = null;
    try { parsed = JSON.parse(res.body.toString('utf8')); } catch { /* reported below */ }
    if (res.status !== 200) {
      const detail = typeof parsed?.error?.message === 'string' ? parsed.error.message : `status ${res.status}`;
      throw new LocalAIUnavailable(`oxinfer refused the image request: ${safeLine(detail, 300)}`);
    }
    const data = Array.isArray(parsed?.data) ? parsed.data : [];
    if (!data.length) throw new LocalAIUnavailable('oxinfer answered with no image');
    await mkdir(cfg.outputDir, { recursive: true, mode: 0o700 });
    const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-');
    const tag = randomBytes(4).toString('hex');
    /** @type {Array<{ data: string, mimeType: string, path: string }>} */
    const images = [];
    for (const [i, item] of data.entries()) {
      const b64 = typeof item?.b64_json === 'string' ? item.b64_json : null;
      if (!b64) throw new LocalAIUnavailable('oxinfer answered an image without b64_json');
      const bytes = Buffer.from(b64, 'base64');
      const kind = imageKind(bytes);
      if (!kind) throw new LocalAIUnavailable('oxinfer answered with data that is not a PNG, JPEG or WebP image');
      const path = join(cfg.outputDir, `image-${stamp}-${tag}-${i + 1}.${kind.ext}`);
      await writeFile(path, bytes, { mode: 0o600, flag: 'wx' });
      images.push({ data: bytes.toString('base64'), mimeType: kind.mimeType, path });
    }
    return { model: cfg.imageModel, images };
  }
}

/**
 * The image format of `bytes` by its magic number, or null.
 * @param {Buffer} bytes
 * @returns {{ ext: string, mimeType: string }|null}
 */
export function imageKind(bytes) {
  if (bytes.length > 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { ext: 'png', mimeType: 'image/png' };
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { ext: 'jpg', mimeType: 'image/jpeg' };
  if (bytes.length > 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return { ext: 'webp', mimeType: 'image/webp' };
  return null;
}

// ── passthrough ─────────────────────────────────────────────

/** The paths served by the instance, as oxinfer names them. */
const PASSTHROUGH_RE = /^\/v1\/(?:images\/(?:generations|edits|variations|depth)|audio\/(?:transcriptions|translations|speech|voices|isolations)|embeddings)$/;

/**
 * Whether a request on `path` (the classification path: decoded, query
 * removed) belongs to local AI rather than to Anthropic. Matched as a
 * namespace, so every spelling under it is answered here and none is
 * forwarded upstream with a fleet credential.
 * @param {string} path
 */
export function isLocalAIPath(path) {
  return path === '/v1/embeddings' || path.startsWith('/v1/embeddings/')
    || path === '/v1/images' || path.startsWith('/v1/images/')
    || path === '/v1/audio' || path.startsWith('/v1/audio/');
}

const REQUEST_HEADERS = ['content-type', 'content-length', 'accept'];
const RESPONSE_HEADERS = ['content-type', 'content-length', 'content-disposition', 'cache-control'];
const MAX_PASSTHROUGH_BODY = 64 * 1024 * 1024;

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {string} type
 * @param {string} message
 */
function answer(res, status, type, message) {
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { type, message } }));
}

/**
 * Forward one request on a local-AI path to the instance, which the caller
 * has already authenticated as it does any request. Only the body and the
 * headers that describe it go: the client's own credentials and every other
 * header stay here, and the instance's key is added.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {LocalAI|null|undefined} localAI
 * @returns {Promise<void>}
 */
export async function serveLocalAIPassthrough(req, res, localAI) {
  const url = String(req.url || '');
  const q = url.indexOf('?');
  const path = q < 0 ? url : url.slice(0, q);
  const query = q < 0 ? '' : url.slice(q);
  if (!PASSTHROUGH_RE.test(path) || /[^\x21-\x7e]/.test(query)) {
    answer(res, 404, 'not_found_error', `${safeLine(path, 80)} is not a local AI endpoint`);
    return;
  }
  const method = String(req.method || 'GET').toUpperCase();
  const wantGet = path === '/v1/audio/voices';
  if (method !== (wantGet ? 'GET' : 'POST')) {
    answer(res, 405, 'invalid_request_error', `${path} takes ${wantGet ? 'GET' : 'POST'}`);
    return;
  }
  if (!localAI || !localAI.enabled()) {
    answer(res, 503, 'api_error', 'local AI is not enabled on this proxy (set localAI.enabled in its config)');
    return;
  }
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_PASSTHROUGH_BODY) {
    answer(res, 413, 'request_too_large', `the body is larger than ${MAX_PASSTHROUGH_BODY} bytes`);
    return;
  }
  const endpoint = await localAI.ensureRunning().catch((/** @type {any} */ err) => {
    answer(res, 503, 'api_error', `local AI is not available: ${safeLine(err?.message || String(err), 300)}`);
    return null;
  });
  if (!endpoint) return;
  /** @type {Record<string, string>} */
  const headers = { authorization: `Bearer ${endpoint.key}` };
  for (const name of REQUEST_HEADERS) {
    const value = req.headers[name];
    if (typeof value === 'string') headers[name] = value;
  }
  const port = Number(new URL(endpoint.url).port);
  await new Promise((resolve) => {
    let received = 0;
    const upstream = http.request({ host: '127.0.0.1', port, method, path: path + query, headers }, (ures) => {
      /** @type {Record<string, string>} */
      const out = {};
      for (const name of RESPONSE_HEADERS) {
        const value = ures.headers[name];
        if (typeof value === 'string') out[name] = value;
      }
      res.writeHead(ures.statusCode || 502, out);
      ures.pipe(res);
      ures.on('error', () => res.destroy());
    });
    upstream.on('error', (err) => {
      answer(res, 502, 'api_error', `local AI did not answer: ${safeLine(err.message, 200)}`);
      resolve(undefined);
    });
    res.on('close', () => {
      if (!res.writableFinished) upstream.destroy();
      resolve(undefined);
    });
    req.on('data', (/** @type {Buffer} */ chunk) => {
      received += chunk.length;
      if (received > MAX_PASSTHROUGH_BODY) {
        upstream.destroy();
        answer(res, 413, 'request_too_large', `the body is larger than ${MAX_PASSTHROUGH_BODY} bytes`);
        req.destroy();
      }
    });
    req.on('error', () => upstream.destroy());
    if (method === 'GET') upstream.end();
    else req.pipe(upstream);
  });
}
