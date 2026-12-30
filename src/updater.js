// Opt-out-able self-update, in the spirit of Claude Code's auto-updater.
//
// We ONLY ever touch a global install from the registry, with the tool that
// made it: `npm install -g @karpeleslab/teamclaude`, or `pnpm add -g` of the
// same.
//   - a git checkout (a `.git` at the package root) is a dev tree — never touched;
//   - a pnpm copy that is not such an install (a project's dependency, one
//     installed from a git repository or a tarball, one whose pnpm cannot be
//     found) is pointed at pnpm, since npm cannot update it;
//   - a copy whose version is not a plain release is somebody's own build, and
//     is not replaced by a release behind their back;
//   - a local dependency / npx copy is left alone (we only notify).
// Checks hit the npm registry at most once a day (cached in a small file next to
// the config), so the overwhelmingly common invocation does zero network I/O.
// Disable entirely with TEAMCLAUDE_DISABLE_AUTOUPDATE=1 or config.autoUpdate=false.
//
// Every side-effecting dependency (fetch, spawn, the clock, the cache path) is
// injectable so the logic is unit-testable without network or npm.

import { spawn, execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { getConfigPath } from './config.js';
import { safeLine } from './safe-text.js';
import { envVar } from './brand.js';
import { pnpmPlacement, isRegistrySpec, locatePnpm } from './pnpm.js';

export const PKG_NAME = '@karpeleslab/teamclaude';
export const RELEASES_URL = 'https://github.com/KarpelesLab/teamclaude/releases';
/** Dropped next to package.json by scripts/build-windows-installer.mjs. */
export const BUNDLE_MARKER = 'windows-bundle';
const REGISTRY = 'https://registry.npmjs.org';
const DAY_MS = 24 * 60 * 60 * 1000;
// Wide enough for `v1.2.3-rc.1+build`, narrow enough that a tag cannot be the
// reason a fixed-width caller has no room left.
const LABEL_MAX = 32;

const pexec = promisify(execFile);

/** Package root = one directory above this file's src/ directory. */
function packageRoot() {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..');
}

/** Installed version, read from the shipped package.json (null if unreadable). */
export function currentVersion(root = packageRoot()) {
  try {
    return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version || null;
  } catch {
    return null;
  }
}

/**
 * How the running copy identifies itself, for display: the exact tag when the
 * checkout sits on one, else the short sha, else the shipped package.json
 * version, else the literal `local`. `git` reports a checkout — npm cannot
 * update one, so nothing should offer to.
 *
 * The git calls are pinned to the package root. `teamclaude server` is started
 * from the operator's own project directory, and resolving against the process
 * cwd would report that repository's sha as this package's version.
 *
 * @param {Object} [opts]
 * @param {string} [opts.root]
 * @param {(file: string, args: string[], options: { cwd: string, encoding: 'utf8', timeout: number }) => Promise<{ stdout: string }>} [opts.exec]
 * @returns {Promise<{ label: string, git: boolean }>}
 */
export async function resolveVersionLabel({ root = packageRoot(), exec = pexec } = {}) {
  const git = existsSync(join(root, '.git'));
  if (git) {
    /** @type {{ cwd: string, encoding: 'utf8', timeout: number }} */
    const opts = { cwd: root, encoding: 'utf8', timeout: 2000 };
    const probes = [['describe', '--tags', '--exact-match', 'HEAD'], ['rev-parse', '--short', 'HEAD']];
    for (const args of probes) {
      try {
        const label = safeLine((await exec('git', args, opts)).stdout, LABEL_MAX);
        if (label) return { label, git };
      } catch { /* not on a tag, a shallow or broken checkout, or no git binary */ }
    }
  }
  return { label: safeLine(currentVersion(root) || 'local', LABEL_MAX), git };
}

/**
 * Numeric compare of x.y.z (prerelease/build suffix ignored). >0 if a is newer.
 *
 * @param {string} a
 * @param {string} b
 */
export function compareVersions(a, b) {
  const nums = (/** @type {string} */ v) => String(v).split('+')[0].split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
  const pa = nums(a), pb = nums(b);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

/**
 * `npm root -g` (the global modules dir), or null if npm is unavailable.
 *
 * Asynchronous on purpose: this runs inside the headless server, and npm takes
 * up to a second or two to answer. A synchronous spawn parked the event loop
 * for that long, with every client connection waiting behind it.
 */
function npmGlobalRoot() {
  return new Promise((resolve) => {
    try {
      execFile('npm', ['root', '-g'], { encoding: 'utf8', timeout: 5000 }, (err, stdout) => {
        resolve(!err && stdout ? stdout.trim() : null);
      });
    } catch { resolve(null); } // npm missing
  });
}

/**
 * `pnpm root -g` as `pnpm` (locatePnpm's answer) sees it, or null. Run from
 * the home directory: a project's `packageManager` pin can swap or refuse the
 * pnpm that answers, and the process may sit in any project.
 * @param {{ bin: string, env: Record<string, string|undefined> }} pnpm
 * @returns {Promise<string|null>}
 */
function pnpmGlobalRoot(pnpm) {
  return new Promise((resolve) => {
    try {
      execFile(pnpm.bin, ['root', '-g'], { encoding: 'utf8', timeout: 10000, env: pnpm.env, cwd: neutralCwd() }, (err, stdout) => {
        resolve(!err && stdout ? stdout.trim() : null);
      });
    } catch { resolve(null); }
  });
}

/** A directory no project's settings apply in. */
function neutralCwd() {
  const home = homedir();
  return home && existsSync(home) ? home : undefined;
}

/**
 * @typedef {Object} InstallInfo
 * @property {'git'|'global'|'pnpm'|'local'|'bundle'|'unknown'} kind
 * @property {'npm'|'pnpm'|null} manager  the tool that updates this copy in place
 * @property {boolean} inPlace  whether `manager` may be run to update it
 * @property {string|null} why  for a pnpm copy that is not updated in place, the reason
 * @property {{ bin: string, env: Record<string, string|undefined> }|null} pnpm
 */

/**
 * How this copy was installed, and whether it can be updated where it is.
 *
 * A pnpm copy is updated in place only when all of this holds: the path it was
 * launched by is inside pnpm's global directory, a pnpm is found for that
 * directory and names it as its global root, and what was installed is a
 * registry release. A project's dependency would otherwise gain a second,
 * global copy, and a copy installed from a git repository or a tarball would
 * be replaced by a release.
 *
 * `globalRoot`, `pnpmRoot`, `locate` and the file-system calls are injectable.
 *
 * @param {Object} [opts]
 * @param {string} [opts.root]
 * @param {string|null} [opts.entry]  the script path as launched
 * @param {(() => string|null|Promise<string|null>)|string|null} [opts.globalRoot]
 * @param {(pnpm: { bin: string, env: Record<string, string|undefined> }) => string|null|Promise<string|null>} [opts.pnpmRoot]
 * @param {typeof locatePnpm} [opts.locate]
 * @param {(p: string) => boolean} [opts.exists]
 * @param {(p: string) => string} [opts.realpath]
 * @param {(p: string, enc: 'utf8') => string} [opts.read]
 * @returns {Promise<InstallInfo>}
 */
export async function installInfo({
  root = packageRoot(), entry = process.argv[1], globalRoot = npmGlobalRoot,
  pnpmRoot = pnpmGlobalRoot, locate = locatePnpm,
  exists = existsSync, realpath = realpathSync, read = readFileSync,
} = {}) {
  /** @type {(kind: InstallInfo['kind'], rest?: Partial<InstallInfo>) => InstallInfo} */
  const info = (kind, rest = {}) => ({ kind, manager: null, inPlace: false, why: null, pnpm: null, ...rest });
  if (exists(join(root, '.git'))) return info('git');
  if (exists(join(root, BUNDLE_MARKER))) return info('bundle');
  const norm = root.split('\\').join('/');
  if (!norm.includes('/node_modules/')) return info('unknown');
  // A copy pnpm manages. It used to read as 'local' (and, in the layout pnpm
  // 11 introduced, did again): the notice said "Run: teamclaude update", and
  // that ran `npm install -g`, which put a second copy in npm's global
  // directory and said "Updated" while the copy on PATH stayed as it was.
  const placed = pnpmPlacement({ root, pkgName: PKG_NAME, entry, exists, realpath, read });
  if (placed) {
    const not = (/** @type {string} */ why) => info('pnpm', { manager: 'pnpm', why });
    if (!placed.modulesDir || !placed.home) return not('it is not in pnpm\'s global directory');
    if (placed.spec != null && !isRegistrySpec(placed.spec)) return not(`it was installed from ${safeLine(placed.spec, 80)}, not from the registry`);
    const pnpm = locate({ home: placed.home, exists });
    if (!pnpm) return not('no pnpm was found to run');
    const g = await pnpmRoot(pnpm);
    /** @param {string} p */
    const real = (p) => { try { return realpath(p).split('\\').join('/'); } catch { return p.split('\\').join('/'); } };
    const inside = !!g && (real(placed.modulesDir) === real(g) || real(placed.modulesDir).startsWith(`${real(g)}/`));
    if (!inside) return not('pnpm does not name its directory as the global one');
    return info('pnpm', { manager: 'pnpm', inPlace: true, pnpm });
  }
  const g = await (typeof globalRoot === 'function' ? globalRoot() : globalRoot);
  if (g && norm.startsWith(g.split('\\').join('/'))) return info('global', { manager: 'npm', inPlace: true });
  return info('local');
}

/**
 * How this copy was installed: 'git', 'global', 'pnpm', 'local', or 'unknown'.
 * The kind alone, without the probes that say whether a pnpm copy can be
 * updated in place (installInfo): no pnpm is looked for or run.
 * @param {Parameters<typeof installInfo>[0]} [opts]
 */
export async function installKind(opts = {}) {
  return (await installInfo({ ...opts, locate: () => null })).kind;
}

/**
 * The command that updates a copy installed as `kind` in place: pnpm's own for
 * a pnpm copy, `teamclaude update` for anything else (it runs the tool that
 * installed a global copy).
 * @param {string} kind
 */
export function updateCommandFor(kind) {
  return kind === 'pnpm' ? `pnpm add -g ${PKG_NAME}@latest` : 'teamclaude update';
}

/**
 * What to tell the operator to do about a newer version of a copy installed
 * as `kind`. A Windows bundle (installer or portable exe) is replaced by
 * downloading the next release's file, which nothing here downloads or runs.
 * @param {string} kind
 */
export function updateAdvice(kind) {
  return kind === 'bundle'
    ? `Download the new version from ${RELEASES_URL}`
    : `Run: ${updateCommandFor(kind)}`;
}

/**
 * The command an operator runs by hand to put the latest release where this
 * copy is, for a line that says the automatic way did not.
 * @param {Pick<InstallInfo, 'kind'>|null|undefined} how
 */
export function manualUpdateCommand(how) {
  return how?.kind === 'pnpm' ? `pnpm add -g ${PKG_NAME}@latest` : `npm install -g ${PKG_NAME}@latest`;
}

/** Fetch the registry's current "latest" version (null on any failure/timeout). */
export async function fetchLatestVersion({ fetchImpl = fetch, timeoutMs = 5000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${REGISTRY}/${PKG_NAME}`, {
      signal: ctrl.signal,
      headers: { accept: 'application/vnd.npm.install-v1+json' }, // abbreviated packument (small, has dist-tags)
    });
    if (!res.ok) return null;
    const json = await res.json();
    return json['dist-tags']?.latest || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function defaultCacheFile() {
  return join(dirname(getConfigPath()), 'update-check.json');
}
/**
 * @param {string} path
 */
async function readCache(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch { return {}; }
}
/**
 * @param {string} path
 * @param {object} obj
 */
async function writeCache(path, obj) {
  try { await writeFile(path, JSON.stringify(obj)); } catch { /* best effort */ }
}

/**
 * Throttled version check. Returns { current, latest, updateAvailable } or null
 * if the version is unknown / the registry couldn't be reached and nothing is
 * cached. Only fetches when the cached check is older than `intervalMs` (or
 * `force`), so back-to-back invocations do no network I/O.
 */
export async function checkForUpdate({
  current = currentVersion(),
  cachePath = defaultCacheFile(),
  fetchImpl = fetch,
  now = Date.now(),
  intervalMs = DAY_MS,
  force = false,
} = {}) {
  if (!current) return null;
  const cache = await readCache(cachePath);
  let latest = cache.latest || null;
  const fresh = cache.checkedAt && (now - cache.checkedAt) < intervalMs;
  if (force || !fresh) {
    const fetched = await fetchLatestVersion({ fetchImpl });
    if (fetched) latest = fetched;
    await writeCache(cachePath, { checkedAt: now, latest });
  }
  if (!latest) return null;
  return { current, latest, updateAvailable: compareVersions(latest, current) > 0 };
}

/**
 * Whether the last recorded check saw a newer release. Cache only — never the
 * registry — so a caller on a render or status path costs nothing. Like
 * `checkForUpdate`, the cached `latest` is used regardless of its age.
 *
 * @param {Object} [opts]
 * @param {string|null} [opts.current]
 * @param {string} [opts.cachePath]
 * @returns {Promise<boolean>}
 */
export async function updateAvailableFromCache({ current = currentVersion(), cachePath = defaultCacheFile() } = {}) {
  if (!current) return false;
  const { latest } = await readCache(cachePath);
  return !!latest && compareVersions(latest, current) > 0;
}

/**
 * Whether `v` is a plain release version, the only shape we ever pass to npm.
 *
 * The registry's `dist-tags.latest` is a string from the network, and
 * compareVersions is lenient by design (it parses what it can), so a value like
 * "99.0.0 || npm:evil" reads as newer and would go straight into
 * `npm install -g <name>@<value>`. Only x.y.z is installed; anything else is
 * reported and skipped.
 * @param {unknown} v
 */
export function isReleaseVersion(v) {
  return /^\d+\.\d+\.\d+$/.test(String(v));
}

// pnpm's refusal of an exact version younger than the release age it requires
// (`minimumReleaseAge`): nothing is wrong, the release is held back.
const PNPM_HELD_BACK = /ERR_PNPM_NO_MATURE_MATCHING_VERSION/;

/**
 * `pnpmMinimumReleaseAge`: how old, in minutes, a release has to be before
 * pnpm installs it as this package's update. Unset, `"inherit"` or anything
 * that is not such a number says nothing to pnpm, so its own setting applies
 * (null here): an operator who set `minimumReleaseAge` in pnpm did so to keep
 * a release that was just published off the machine, and this package's own
 * update is not an exception to that unless they say so. Seen with pnpm
 * 12.29: left unset in pnpm, its own day applies to a tag or a range and not
 * to an exact version, which is what the update asks for, so the default
 * holds nothing back there. A number, `0` included, is given to pnpm for this
 * one install and overrides its setting.
 * @param {{ pnpmMinimumReleaseAge?: unknown }|null|undefined} config
 * @returns {number|null}
 */
export function pnpmReleaseAge(config) {
  const raw = config?.pnpmMinimumReleaseAge;
  const minutes = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  return Number.isFinite(minutes) && minutes >= 0 ? Math.floor(minutes) : null;
}

/**
 * Install a specific version globally. Resolves true on success. `version` must
 * be a release version (or the literal `latest`), or nothing is spawned.
 *
 * With `pnpm` (installInfo's, for a copy pnpm installed) the install is
 * `pnpm add -g`, run with that pnpm, its environment, and the home directory
 * as its working directory. `releaseAge` (pnpmReleaseAge) is the release age
 * pnpm is told to require, as `pnpm_config_minimum_release_age` in its
 * environment: a pnpm that has the setting reads it there, ahead of its
 * configuration files, and one that predates it ignores the variable, where a
 * flag it does not know could fail the install. Null leaves pnpm's own setting
 * in charge. Its output is passed through and watched for one thing: `onHeld`
 * is called when pnpm declined the release for its age.
 *
 * The install is a child process the event loop keeps running beside, never a
 * synchronous wait. `autoUpdate` runs this inside `server --headless`, the one
 * process every client depends on: a synchronous `npm install -g` blocked it
 * for the whole install, so the proxy accepted no connections, `teamclaude
 * status` timed out and `teamclaude run` refused to launch — unattended, on
 * whichever day the daily check found a new version (#353). The result only
 * matters for the log line, and the new version applies on the next start
 * regardless, so nothing is gained by waiting inline.
 *
 * `spawnImpl` is injectable and must return a ChildProcess-shaped emitter
 * ('exit' with a code, or 'error').
 *
 * @param {string} [version]
 * @param {Object} [opts]
 * @param {Function} [opts.spawnImpl]
 * @param {{ bin: string, env: Record<string, string|undefined> }|null} [opts.pnpm]
 * @param {number|null} [opts.releaseAge]
 * @param {(() => void)|null} [opts.onHeld]
 * @param {{ write?: Function }|null} [opts.out]
 * @param {{ write?: Function }|null} [opts.err]
 * @returns {Promise<boolean>}
 */
export function runUpdate(version = 'latest', { spawnImpl = spawn, pnpm = null, releaseAge = null, onHeld = null, out = process.stdout, err = process.stderr } = {}) {
  if (version !== 'latest' && !isReleaseVersion(version)) return Promise.resolve(false);
  return new Promise((resolve) => {
    let child;
    try {
      child = pnpm
        ? spawnImpl(pnpm.bin, ['add', '-g', `${PKG_NAME}@${version}`], {
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 180000,
          env: releaseAge == null ? pnpm.env : { ...pnpm.env, pnpm_config_minimum_release_age: String(releaseAge) },
          cwd: neutralCwd(),
        })
        : spawnImpl('npm', ['install', '-g', `${PKG_NAME}@${version}`], {
          stdio: 'inherit',
          timeout: 180000,
        });
    } catch { resolve(false); return; }
    if (!child || typeof child.once !== 'function') { resolve(false); return; }
    // pnpm's output, passed through as it comes; the tail is kept to tell a
    // release held back for its age from a failure.
    let tail = '';
    if (pnpm) {
      for (const [stream, sink] of /** @type {const} */ ([[child.stdout, out], [child.stderr, err]])) {
        stream?.on?.('data', (/** @type {Buffer|string} */ chunk) => {
          tail = (tail + String(chunk)).slice(-4096);
          try { sink?.write?.(chunk); } catch { /* a closed terminal is no reason to fail the install */ }
        });
      }
    }
    child.once('error', () => resolve(false));
    child.once('exit', (/** @type {number|null} */ code) => {
      if (code !== 0 && PNPM_HELD_BACK.test(tail)) { try { onHeld?.(); } catch { /* the caller's line */ } }
      resolve(code === 0);
    });
  });
}

// The root warning is printed once per process: autoUpdate runs at startup and
// again at session end, and a daemon would otherwise say it every day.
let rootWarned = false;

/**
 * The automatic path used at startup / session-end. Skips dev checkouts and
 * respects the opt-out; when an update exists it silently installs it for a
 * global install (npm's or pnpm's, with the tool that made it), or just prints
 * a one-line notice otherwise. Cheap in the common case: the expensive probes
 * (`npm root -g`, `pnpm root -g`) only run when an update is actually
 * available.
 *
 * Never runs as root. `sudo teamclaude server` would otherwise run
 * `npm install -g` as root on a daily schedule, off a version string fetched
 * from the network — the operator can run `teamclaude update` deliberately.
 *
 * `root`, `uid`, `check`, `kind` and `install` are injectable for tests.
 * `kind` answers an install kind by name, or installInfo's whole answer.
 *
 * @param {Object} [opts]
 * @param {{ autoUpdate?: boolean, pnpmMinimumReleaseAge?: unknown }} [opts.config]
 * @param {boolean} [opts.force]
 * @param {(line: string) => void} [opts.log]
 * @param {string} [opts.root]
 * @param {number|undefined} [opts.uid]
 * @param {Function} [opts.check]
 * @param {Function} [opts.kind]
 * @param {Function} [opts.install]
 */
export async function autoUpdate({
  config = {}, force = false, log = console.error,
  root = packageRoot(), uid = process.getuid?.(),
  check = checkForUpdate, kind = installInfo, install = runUpdate,
} = {}) {
  if (existsSync(join(root, '.git'))) return { skipped: 'git' }; // dev checkout — never touch
  if (envVar('DISABLE_AUTOUPDATE') || config.autoUpdate === false) {
    return { skipped: 'disabled' };
  }
  if (uid === 0) {
    if (!rootWarned) {
      rootWarned = true;
      log('[TeamClaude] Auto-update is disabled when running as root. Update deliberately with: teamclaude update');
    }
    return { skipped: 'root' };
  }
  const info = await check({ force });
  if (!info) return { skipped: 'check-failed' };
  if (!info.updateAvailable) return { ...info, upToDate: true };
  if (!isReleaseVersion(info.latest)) {
    log(`[TeamClaude] Ignoring registry "latest" that is not a release version: ${JSON.stringify(String(info.latest)).slice(0, 80)}`);
    return { ...info, skipped: 'bad-version' };
  }

  const answer = await kind({ root });
  /** @type {InstallInfo} */
  const how = typeof answer === 'string'
    ? { kind: answer, manager: answer === 'global' ? 'npm' : null, inPlace: answer === 'global', why: null, pnpm: null }
    : answer;
  if (!how.inPlace) {
    log(`[TeamClaude] Update available: ${info.current} → ${info.latest}. ${updateAdvice(how.kind)}`);
    return { ...info, notified: true };
  }
  // A version with a suffix is a build of the operator's own (a fork, a branch
  // with patches on it): a release would undo it without being asked.
  if (!isReleaseVersion(info.current)) {
    log(`[TeamClaude] Update available: ${info.current} → ${info.latest}. This copy is not a published release, so it is not replaced automatically. To replace it: ${manualUpdateCommand(how)}`);
    return { ...info, notified: true };
  }
  log(`[TeamClaude] Updating ${info.current} → ${info.latest}…`);
  let held = false;
  const ok = await install(info.latest, how.manager === 'pnpm' ? { pnpm: how.pnpm, releaseAge: pnpmReleaseAge(config), onHeld: () => { held = true; } } : {});
  log(ok
    ? `[TeamClaude] Updated to ${info.latest}. Restart teamclaude to use the new version.`
    : held
      ? `[TeamClaude] pnpm is holding ${info.latest} back until it is older (pnpm's own minimumReleaseAge, or pnpmMinimumReleaseAge where that is set). It is tried again at the next check.`
      : `[TeamClaude] Auto-update failed. Run manually: ${manualUpdateCommand(how)}`);
  return { ...info, updated: ok, ...(held ? { held: true } : {}) };
}
