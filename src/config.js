import { readFile, open, mkdir, chmod, rename, unlink, realpath } from 'node:fs/promises';
import { openSync, writeSync, closeSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { resolveUpstreamProxy, setUpstreamProxy } from './upstream-proxy.js';
import { ensureAccountIds, accountIdsComplete } from './account-id.js';
import { envVar, NAME, LEGACY_NAME } from './brand.js';
import { decryptSecrets, encryptSecrets, freshKey, hasSealedSecrets, keyFor, KeyNotHeldError, rememberKey, secretsNeedRewrite, wantsSealed, withoutKeyCommand } from './config-secrets.js';

export function getConfigPath() {
  const fromEnv = envVar('CONFIG');
  if (fromEnv) return fromEnv;
  const configDir = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  // The renamed file is used when it exists; until then, and for a fresh
  // install, the file keeps its current name (issue #72, phase 1). The state
  // file, crash log and certificates sit beside whichever one this returns.
  const renamed = join(configDir, `${NAME}.json`);
  if (existsSync(renamed)) return renamed;
  return join(configDir, `${LEGACY_NAME}.json`);
}

/**
 * Path to the runtime state file (a sibling of the config). This holds volatile
 * data learned at runtime — e.g. quota utilization observed passively from
 * traffic — kept out of the hand-editable config so config stays clean and
 * isn't rewritten on every state save.
 */
export function getStatePath() {
  const cfg = getConfigPath();
  return cfg.endsWith('.json') ? cfg.replace(/\.json$/, '.state.json') : cfg + '.state';
}

/**
 * Path to the quota series behind the fleet forecast (a sibling of the state
 * file, see quota-series.js). Kept out of the state file: it is the one piece
 * of runtime state that grows with time, so it carries bounds of its own.
 */
export function getQuotaSeriesPath() {
  const cfg = getConfigPath();
  return cfg.endsWith('.json') ? cfg.replace(/\.json$/, '.quota-series.json') : cfg + '.quota-series';
}

/**
 * Path to the usage history (a sibling of the config, see usage/db.js), named
 * after it so two configs in one directory keep separate histories.
 */
export function getUsageDbPath() {
  const cfg = getConfigPath();
  return cfg.endsWith('.json') ? cfg.replace(/\.json$/, '.usage.db') : cfg + '.usage.db';
}

/**
 * Path to the crash log (a sibling of the config), where a fatal error is
 * recorded before the process exits.
 */
export function getCrashLogPath() {
  const cfg = getConfigPath();
  return cfg.endsWith('.json') ? cfg.replace(/\.json$/, '-crash.log') : cfg + '-crash.log';
}

export async function loadState() {
  try {
    return JSON.parse(await readFile(getStatePath(), 'utf-8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

export async function saveState(state) {
  await writeJsonAtomic(getStatePath(), state);
}

/**
 * One writer and at most one pending snapshot, read only when its write starts.
 * Each caller waits for the batch containing its request, including final saves.
 * @param {() => any} readState
 * @param {{save?: (state: any) => Promise<void>, onError?: (err: any) => void}} [opts]
 */
export function createStatePersister(readState, { save = saveState, onError = () => {} } = {}) {
  /** @typedef {{promise: Promise<void>, resolve: () => void}} Batch */
  /** @type {Batch|null} */
  let active = null;
  /** @type {Batch|null} */
  let pending = null;
  /** @returns {Batch} */
  const batch = () => {
    let resolve = () => {};
    /** @type {Promise<void>} */
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
  };
  /** @param {Batch} current */
  const start = async current => {
    active = current;
    try { await save(readState()); }
    catch (err) { onError(err); }
    finally {
      active = null;
      current.resolve();
      if (pending) {
        const next = pending;
        pending = null;
        void start(next);
      }
    }
  };
  return () => {
    if (active) return (pending ??= batch()).promise;
    const current = batch();
    void start(current);
    return current.promise;
  };
}

/**
 * Write a JSON document so that the file at `path` is, at every instant, either
 * the previous complete document or the new one.
 *
 * A plain writeFile truncates first and fills in afterwards. The config holds
 * every account's OAuth tokens and the proxy key; a crash or power loss in that
 * gap left an empty or half-written file, and the next start threw on
 * JSON.parse with the credentials gone. So the document goes to a sibling
 * temp file, is fsynced so it is on disk before it is named, and is renamed
 * over the target — rename replaces atomically on POSIX and, in Node, on
 * Windows too (same scheme mitm.js uses for the leaf key).
 *
 * The temp file is created 0600 and chmod'ed before the rename, so the
 * "enforce 0600 on every save" behaviour of the old code holds: a config that
 * was once world-readable becomes 0600 on the next save, and the tokens are
 * never on disk under a looser mode even for an instant.
 *
 * `space` is JSON.stringify's indent: 2 for the hand-readable files, 0 for
 * the quota series, whose thousands of rows would otherwise take a line per
 * number.
 */
export async function writeJsonAtomic(path, value, { space = 2 } = {}) {
  // A rename replaces the NAME, so a config that is a symlink (a dotfiles
  // checkout, say) would silently become a regular file where the old in-place
  // write followed the link. Resolve it first; a dangling or absent path is
  // written where it is.
  path = await realpath(path).catch(() => path);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    const fh = await open(tmp, 'w', 0o600);
    try {
      await fh.writeFile(JSON.stringify(value, null, space) + '\n');
      await fh.sync();
    } finally {
      await fh.close();
    }
    // `open`'s mode is masked by the umask; make the mode exact regardless.
    await chmod(tmp, 0o600).catch(() => {});
    await rename(tmp, path);
  } catch (err) {
    // Never leave a half-written copy of the credentials lying beside the config.
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

export function createDefaultConfig() {
  return {
    proxy: {
      port: 3456,
      apiKey: 'tc-' + randomBytes(24).toString('base64url'),
    },
    upstream: 'https://api.anthropic.com',
    switchThreshold: 0.98,
    holdSeconds: 0,
    distributeSessions: false,
    persistSessionAffinity: false,
    sessionTitles: { enabled: false, width: 18 },
    quotaBarPercent: false,
    quotaBarStretch: true,
    probeDisabledAccounts: false,
    accountSort: 'arranged',
    eventLogging: 'hide',
    defaultClientMode: 'mitm',
    // Written out rather than left absent, so a fresh config states the one
    // setting whose default matters most: a redemption cannot be undone and the
    // credits are scarce, so nothing spends one until this is switched on.
    autoRedeemResets: false,
    blockedModels: [],
    stripOverageHeaders: false,
    synthesizeQuotaHeaders: false,
    poolQuotaHeaders: false,
    accounts: [],
  };
}

/**
 * The config file, or null when there is none. `applyProxy: false` skips the
 * egress proxy, for a command that only talks to the local server.
 * @param {{ applyProxy?: boolean }} [opts]
 */
export async function loadConfig({ applyProxy = true } = {}) {
  const path = getConfigPath();
  try {
    return await configFromFile(JSON.parse(await readFile(path, 'utf-8')), { applyProxy });
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/** The config file parsed as it stands on disk, or null when there is none.
 * @param {string} path */
async function readConfigFile(path) {
  try {
    return JSON.parse(await readFile(path, 'utf-8'));
  } catch (err) {
    if (/** @type {any} */ (err).code === 'ENOENT') return null;
    throw err;
  }
}

/** The config loadConfig hands out, made from the file's parsed contents.
 * @param {any} config
 * @param {{ applyProxy?: boolean }} [opts] */
async function configFromFile(config, { applyProxy = true } = {}) {
  // A file with no `accounts` key is what an empty or hand-trimmed config
  // looks like. Every reader treats the list as always present, and the first
  // one to trip was the save path — so the failure arrived while writing,
  // long after the read that could have explained it (#330). A missing list
  // is an empty one.
  if (!Array.isArray(config.accounts)) config.accounts = [];
  // Everything downstream pairs config entries to running accounts by entry id,
  // so a config written before the field existed — or edited by hand — is given
  // ids here, before anything can read one. The next save persists them.
  ensureAccountIds(config.accounts);
  await decryptSecrets(config);
  if (applyProxy) applyUpstreamProxy(config);
  return config;
}

/**
 * Publish the config's egress proxy to the process-wide setting.
 *
 * Done here, in the one place every command loads its config, rather than at
 * each of the sixteen call sites: `login`, `import`, `accounts`, `probe` and the
 * server all reach the network, and a proxy that applied to only some of them
 * would be worse than none — the account list would refresh while logging in
 * failed, or vice versa.
 *
 * A bad value is fatal on purpose. Falling back to a direct connection on a host
 * that has no route to the internet would turn one clear error into a pile of
 * ETIMEDOUTs pointing nowhere near the typo that caused them.
 */
function applyUpstreamProxy(config) {
  try {
    setUpstreamProxy(resolveUpstreamProxy(config));
  } catch (err) {
    console.error(`[TeamClaude] Bad proxy setting in ${getConfigPath()}: ${err.message}`);
    process.exit(1);
  }
}

export async function loadOrCreateConfig() {
  let config = await loadConfig();
  if (!config) {
    config = createDefaultConfig();
    await saveConfig(config);
    console.log(`Created config at ${getConfigPath()}`);
    // loadConfig applies this only when a file already existed — it returns
    // early on ENOENT. Without it here, the FIRST run of a network command
    // (`login` on a fresh install) leaves the process-wide setting unset, and
    // the lazy fallback resolves it from the environment against an EMPTY
    // config. That fallback has no listener to compare against, so the
    // self-proxy guard cannot fire: an operator whose HTTPS_PROXY points at
    // their own TeamClaude gets a CONNECT back into the proxy and a timeout,
    // on the one run where there is no config to explain it.
    applyUpstreamProxy(config);
  }
  return config;
}

// Every writer of the config — the server rotating a refresh token, a CLI
// command, a GUI client — does its own read-modify-write with a temp+rename.
// Two of them racing keep only the later write, and the edit that is lost is
// as likely as not a freshly rotated refresh token, which costs a re-login.
// The lock below is the coordination point. It is advisory and file-based so
// that clients outside this package can honour it with no shared code:
//
//   path     <configPath>.lock
//   acquire  open(O_CREAT|O_EXCL, 0600), then write {"pid":<pid>,"at":<ms epoch>}
//   stale    `at` older than 10 s, or the pid no longer alive: break it and retry.
//            Breaking is serialised by a second exclusive file, `<lock>.steal`,
//            and re-checks staleness while holding it, so two waiters that both
//            judged the old lock stale cannot both unlink (the slower one would
//            remove the fresh lock the faster one just took). A `.steal` file
//            older than 10 s is a crashed breaker's and is removed. This
//            narrows the race, it does not close it: a live holder past 10 s
//            can release, and a third party can take the lock, between the
//            re-judge and the unlink; with three or more waiters, removing a
//            crashed guard races the same way. Only writers that honour the
//            guard are excluded.
//   busy     poll every 25 ms for at most 2 s, then write WITHOUT the lock
//   release  unlink
//
// The 2 s cap is deliberate: a writer must never hang on a lock, so contention
// past it degrades to today's behaviour (a possible lost update) plus one
// warning line, rather than to a stuck server or CLI.
const LOCK_STALE_MS = 10_000;
// A file that changes form on every attempt is refused after this many; a
// conversion in progress settles within one.
const LOCKED_KEY_ATTEMPTS = 3;
const LOCK_WAIT_MS = 2_000;
const LOCK_POLL_MS = 25;

/** The wait budget, read per acquisition: TEAMCLAUDE_CONFIG_LOCK_WAIT_MS
 * overrides the 2 s for a deployment whose writers are known to hold the
 * lock longer (and lets a test pick a budget its assertions do not race). */
function lockWaitMs() {
  const env = Number(envVar('CONFIG_LOCK_WAIT_MS'));
  return env > 0 ? env : LOCK_WAIT_MS;
}

function lockIsStale(lockPath) {
  let pid, at;
  try {
    ({ pid, at } = JSON.parse(readFileSync(lockPath, 'utf8')));
  } catch (err) {
    if (err.code === 'ENOENT') return false; // released under us; the retry takes it
    // Empty or garbled: the holder is between its open and its write, or died
    // there. Only the file's age can tell those apart.
    try { return Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS; } catch { return false; }
  }
  if (Date.now() - at > LOCK_STALE_MS) return true;
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return false; } catch (err) { return err.code === 'ESRCH'; }
}

/** Break a stale lock. True when this caller attempted the break and should
 * retry the acquire at once; false when another waiter holds the break guard
 * (or the lock turned out live), so the caller should poll as for a busy lock.
 * @param {string} lockPath
 * @returns {Promise<boolean>} */
async function breakStaleLock(lockPath) {
  const guardPath = `${lockPath}.steal`;
  try {
    closeSync(openSync(guardPath, 'wx', 0o600));
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'EEXIST') {
      // A breaker holds it for microseconds; one this old crashed holding it.
      try { if (Date.now() - statSync(guardPath).mtimeMs > LOCK_STALE_MS) await unlink(guardPath); } catch { /* released under us */ }
    }
    return false;
  }
  try {
    // Re-judge under the guard: the lock we saw may have been replaced since.
    if (!lockIsStale(lockPath)) return false;
    // Retry at once only if the lock is really gone; a stale lock we cannot
    // remove (EPERM, EBUSY) must fall back to the wait budget, not spin.
    try { await unlink(lockPath); } catch (err) { return /** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT'; }
    return true;
  } finally {
    await unlink(guardPath).catch(() => {});
  }
}

/** True when the lock is ours; false when we gave up and proceed without it. */
async function acquireConfigLock(lockPath) {
  const waitMs = lockWaitMs();
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try { writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() })); } finally { closeSync(fd); }
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') {
        console.error(`[TeamClaude] Cannot create ${lockPath} (${err.code || err.message}); writing the config without it`);
        return false;
      }
    }
    if (lockIsStale(lockPath) && await breakStaleLock(lockPath)) continue;
    if (Date.now() >= deadline) {
      console.error(`[TeamClaude] ${lockPath} is still held by another process after ${waitMs}ms; writing the config without it`);
      return false;
    }
    await new Promise(resolve => setTimeout(resolve, LOCK_POLL_MS));
  }
}

// One queue per lock path inside this process: same-process callers (the TUI
// saving while a token refresh runs) would otherwise spin against their own
// live lock file for the full 2 s.
const lockQueues = new Map();

/**
 * Run `fn` while holding the advisory lock for `configPath` (protocol above).
 * Same-process callers are queued; other processes are held off by the file.
 * The lock is released whether `fn` resolves or throws. `prepare` runs in the
 * queue before the file lock is taken, for work too slow to hold the lock
 * through, and what it returns is passed to `fn`. The key command cannot run
 * inside `fn` (config-secrets.js): when the file came to need a key `prepare`
 * did not fetch, the lock is let go and both run again, so `fn` may run more
 * than once.
 * @param {() => Promise<any>} [prepare]
 */
export function withConfigLock(configPath, fn, prepare = async () => undefined) {
  const lockPath = `${configPath}.lock`;
  const run = async () => {
    for (let attempt = 1; ; attempt++) {
      const prepared = await prepare();
      await mkdir(dirname(lockPath), { recursive: true });
      const held = await acquireConfigLock(lockPath);
      try {
        return await withoutKeyCommand(() => fn(prepared));
      } catch (err) {
        if (!(err instanceof KeyNotHeldError) || attempt >= LOCKED_KEY_ATTEMPTS) throw err;
      } finally {
        if (held) await unlink(lockPath).catch(() => {});
      }
    }
  };
  const prev = lockQueues.get(lockPath) || Promise.resolve();
  const result = prev.then(run, run);
  lockQueues.set(lockPath, result.then(() => {}, () => {}));
  return result;
}

/**
 * The config file write: writeJsonAtomic, with every credential encrypted when
 * `sealed` is true (config-secrets.js), under `key` when given. Left out,
 * `sealed` follows the file being replaced, so only a converting load
 * (loadConfigPersistingIds) changes the form on disk: a CLI that finds
 * `encryption.enabled` on must not encrypt the file under a running server
 * whose environment may not run the key command.
 * @param {string} path
 * @param {any} config
 * @param {boolean} [sealed]
 * @param {Buffer} [key]
 */
async function writeConfig(path, config, sealed, key) {
  sealed ??= hasSealedSecrets(await readConfigFile(path));
  await writeJsonAtomic(path, sealed ? await encryptSecrets(config, key) : config);
}

/**
 * The key a locked config operation will need, got before the lock is taken:
 * the command may take seconds, and a writer in another process that gives up
 * waiting for the lock writes without it. For a conversion to encrypted form
 * it is what the command prints now (freshKey), returned with the command it
 * came from, which the locked read must still name.
 * @param {string} path
 * @param {boolean} convert
 * @returns {Promise<{ key: Buffer, command: string }|undefined>}
 */
async function keyBeforeLock(path, convert) {
  let raw;
  try {
    raw = JSON.parse(await readFile(path, 'utf-8'));
  } catch {
    return undefined; // no file, or one the locked read reports on
  }
  if (convert && wantsSealed(raw) && secretsNeedRewrite(raw)) {
    const key = await freshKey(raw);
    // A process holding no key yet decrypts with the only one there is.
    rememberKey(raw, key, false);
    return { key, command: JSON.stringify(raw.encryption.keyCommand) };
  }
  if (hasSealedSecrets(raw)) await keyFor(raw, 'the config holds encrypted values');
  return undefined;
}

export async function saveConfig(config) {
  const path = getConfigPath();
  // Every row leaves with an id; see atomicConfigUpdate.
  ensureAccountIds(config.accounts);
  // The proxy apiKey and every account's tokens live here: see writeJsonAtomic
  // for why this is not a plain writeFile.
  await withConfigLock(path, () => writeConfig(path, config), () => keyBeforeLock(path, false));
}

/**
 * Atomically update the config: re-reads from disk, calls updater(config),
 * then saves. Returns the updated config. This prevents overwriting changes
 * made by other processes (e.g. `teamclaude import` while the server runs), and
 * holds the config lock across the read and the write so a concurrent writer —
 * in this process or another — waits its turn instead of clobbering the update.
 */
export function atomicConfigUpdate(updater) {
  const path = getConfigPath();
  return withConfigLock(path, async () => {
    // One read decides both the contents and the form they go back in, so a
    // key this process does not hold stops it here, before the updater runs:
    // withConfigLock then fetches the key and tries again, and the updater runs
    // once.
    const raw = await readConfigFile(path);
    const sealed = hasSealedSecrets(raw);
    const config = raw ? await configFromFile(raw) : createDefaultConfig();
    await updater(config);
    // A row the updater added (a login, an API key, an import) is written with
    // its id, minted here rather than by every reader. A row written without
    // one is given a fresh id by each read: the running server pairs its token
    // writes by id, so the id it minted on reload matched no row on disk, and
    // the account's refreshed tokens were never saved (#564).
    ensureAccountIds(config.accounts);
    await writeConfig(path, config, sealed);
    return config;
  }, () => keyBeforeLock(path, false));
}

/**
 * loadConfig, with any entry id it had to mint written back to the file before
 * the config is handed out. null when there is no file.
 *
 * For a reader that builds running accounts from what it loads: a running
 * account keeps its entry's id, and every token write pairs it with its row by
 * that id. A row the file holds without one (a hand edit, an older CLI) would
 * get a different id on each read, and the account built from it would find no
 * row to save to. With `convertSecrets`, for the server's start and reload, it
 * also writes back a file whose credentials are not in the form
 * `encryption.enabled` asks for (config-secrets.js): the one place turning
 * encryption on or off reaches the disk. Under the config lock, so no writer
 * lands between the read and the write; a file that already carries every id,
 * in the asked-for form, is not rewritten.
 * @param {{ convertSecrets?: boolean }} [opts]
 */
export function loadConfigPersistingIds({ convertSecrets = false } = {}) {
  const path = getConfigPath();
  return withConfigLock(path, async (/** @type {{ key: Buffer, command: string }|undefined} */ fresh) => {
    const raw = await readConfigFile(path);
    if (!raw) return null;
    // Decided on the file as read: configFromFile mints ids and decrypts in place.
    const convert = convertSecrets && secretsNeedRewrite(raw);
    const write = convert || !accountIdsComplete(raw.accounts);
    const sealed = convert ? wantsSealed(raw) : hasSealedSecrets(raw);
    /** @type {Buffer|undefined} */
    let key;
    if (convert && sealed) {
      // The file may have changed while this process waited for the lock; a
      // key fetched for another command, or none, makes withConfigLock fetch
      // the right one and try again.
      if (fresh?.command !== JSON.stringify(raw.encryption?.keyCommand)) throw new KeyNotHeldError('a conversion to encrypted form needs the key its command prints now');
      key = fresh.key;
    }
    const config = await configFromFile(raw);
    if (write) {
      await writeConfig(path, config, sealed, key);
      if (key) rememberKey(config, key);
      if (convert) console.log(`[TeamClaude] Credentials in ${path} are now stored ${sealed ? 'encrypted' : 'in plaintext'}`);
    }
    return config;
  }, () => keyBeforeLock(path, convertSecrets));
}

/**
 * loadConfigPersistingIds for a reader that usually has nothing to write. The
 * file is read without the lock, and a read that carries every id is the copy
 * handed out; only one that lacks an id, or with `convertSecrets` holds a
 * credential in the other form, goes to loadConfigPersistingIds, which reads
 * again and writes under the lock. Loading through loadConfigPersistingIds
 * alone would take the lock on every run, and a command that writes nothing
 * would wait out another writer's hold on it (the 2 s budget, and its warning).
 * null when there is no file.
 * @param {{ convertSecrets?: boolean }} [opts]
 */
export async function loadConfigEnsuringIds({ convertSecrets = false } = {}) {
  let raw;
  try {
    raw = JSON.parse(await readFile(getConfigPath(), 'utf-8'));
  } catch (err) {
    if (/** @type {any} */ (err).code === 'ENOENT') return null;
    throw err;
  }
  if (accountIdsComplete(raw?.accounts) && !(convertSecrets && secretsNeedRewrite(raw))) return configFromFile(raw);
  return loadConfigPersistingIds({ convertSecrets });
}
