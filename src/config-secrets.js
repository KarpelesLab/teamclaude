// Credentials in the config, encrypted at rest.
//
// An encrypted credential is stored as `enc:v1:<base64 of iv | ciphertext |
// tag>` (AES-256-GCM), so a copy of the file that leaves the machine (a backup,
// a dotfiles repo, a paste) carries no usable token. The key is what
// `encryption.keyCommand` prints: a TPM, the Secure Enclave, a keychain or a
// password manager can hold it without the proxy linking any of them. The
// command is an argv run without a shell, its executable named by absolute
// path, so neither PATH nor shell parsing decides what runs. A process runs it
// once and keeps the key for its lifetime, since the server rewrites rotated
// refresh tokens long after it started. It runs asynchronously: the server may
// run it on a reload, and must keep proxying meanwhile. It never runs while the
// config lock is held (withoutKeyCommand).

import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { isAbsolute } from 'node:path';

const execFileAsync = promisify(execFile);

const PREFIX = 'enc:v1:';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_COMMAND_TIMEOUT_MS = 60_000;

/** @type {Map<string, Promise<Buffer>>} */
const keys = new Map();

/** Set while the config lock is held, where the key command must not run. */
const lockHeld = new AsyncLocalStorage();

/** Thrown instead of running the key command while the config lock is held. */
export class KeyNotHeldError extends Error {}

/**
 * Run `fn` with the key command barred: needing a key this process does not
 * hold then throws KeyNotHeldError. For the config lock's holder, since a
 * writer in another process that gives up waiting for the lock writes without
 * it, and the command may take seconds.
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export function withoutKeyCommand(fn) {
  return lockHeld.run(true, fn);
}

/** @param {unknown} value */
const isSealed = value => typeof value === 'string' && value.startsWith(PREFIX);

/**
 * Every credential the config holds, as [holder, field, path] triples. A proxy
 * URL counts only when it carries a user:password, or is already encrypted.
 * @param {any} config
 * @returns {Array<[Record<string, any>, string, string]>}
 */
function secretSlots(config) {
  /** @type {Array<[Record<string, any>, string, string]>} */
  const slots = [];
  /** @param {any} holder @param {string} field @param {string} path @param {boolean} [url] */
  const add = (holder, field, path, url = false) => {
    if (!holder || typeof holder !== 'object') return;
    const value = holder[field];
    if (typeof value !== 'string' || value === '') return;
    if (url && !isSealed(value) && !value.includes('@')) return;
    slots.push([holder, field, path]);
  };
  add(config?.proxy, 'apiKey', 'proxy.apiKey');
  const clientKeys = /** @type {any[]} */ (Array.isArray(config?.proxy?.clientKeys) ? config.proxy.clientKeys : []);
  for (const [i, entry] of clientKeys.entries()) add(entry, 'key', `proxy.clientKeys[${i}].key`);
  add(config?.sx, 'apiKey', 'sx.apiKey');
  add(config?.localAI, 'hfToken', 'localAI.hfToken');
  add(config, 'upstreamProxy', 'upstreamProxy', true);
  const accounts = /** @type {any[]} */ (Array.isArray(config?.accounts) ? config.accounts : []);
  for (const [i, account] of accounts.entries()) {
    for (const field of ['accessToken', 'refreshToken', 'apiKey']) add(account, field, `accounts[${i}].${field}`);
    add(account?.credit, 'adminKey', `accounts[${i}].credit.adminKey`);
    add(account, 'routing', `accounts[${i}].routing`, true);
  }
  return slots;
}

/** @param {any} config @param {string} need why a key is needed @returns {string[]} */
function keyCommandOf(config, need) {
  const argv = config?.encryption?.keyCommand;
  if (argv === undefined || argv === null) throw new Error(`${need}, but encryption.keyCommand is not set`);
  if (!Array.isArray(argv) || !argv.length || !argv.every(arg => typeof arg === 'string') || !isAbsolute(argv[0])) {
    throw new Error('encryption.keyCommand must be an array of strings that starts with an absolute path, e.g. ["/usr/bin/security", "find-generic-password", "-a", "teamclaude", "-s", "teamclaude-config-key", "-w"]');
  }
  return argv;
}

/** @param {string[]} argv @returns {Promise<Buffer>} */
function keyFrom(argv) {
  const cacheKey = JSON.stringify(argv);
  const held = keys.get(cacheKey);
  if (held) return held;
  const run = runKeyCommand(argv);
  keys.set(cacheKey, run);
  // A failure is not kept, so the next read or write asks again, unless a key
  // that worked has taken the entry meanwhile.
  run.catch(() => { if (keys.get(cacheKey) === run) keys.delete(cacheKey); });
  return run;
}

/** @param {string[]} argv @returns {Promise<Buffer>} */
async function runKeyCommand(argv) {
  if (lockHeld.getStore()) throw new KeyNotHeldError('encryption.keyCommand is not run while the config lock is held');
  let out;
  try {
    const run = execFileAsync(argv[0], argv.slice(1), { encoding: 'utf8', timeout: KEY_COMMAND_TIMEOUT_MS });
    // Nothing is written to it; a command that reads stdin sees end of input.
    run.child.stdin?.end();
    out = (await run).stdout.trim();
  } catch (err) {
    const e = /** @type {any} */ (err);
    const stderr = String(e?.stderr ?? '').trim().slice(0, 300);
    const why = typeof e?.code === 'number' ? `exit ${e.code}` : e?.killed ? `killed after ${KEY_COMMAND_TIMEOUT_MS / 1000}s` : e?.code || e?.message;
    // A fresh error without the spawn's `code`: an ENOENT reaching loadConfig
    // reads as "no config file", and loadOrCreateConfig would write a new one.
    throw new Error(`encryption.keyCommand failed (${why})${stderr ? `: ${stderr}` : ''}`);
  }
  const key = Buffer.from(out, 'base64');
  if (key.length !== 32 || key.toString('base64') !== out) {
    throw new Error('encryption.keyCommand must print a 32-byte key in base64, such as `openssl rand -base64 32` makes');
  }
  return key;
}

/**
 * The key for the config's credentials: the one this process holds, or what
 * the command prints when it holds none.
 * @param {any} config
 * @param {string} need why a key is needed, for the error when there is no command
 */
export function keyFor(config, need) {
  return keyFrom(keyCommandOf(config, need));
}

/**
 * What the command prints now, leaving the key this process holds alone. A
 * conversion encrypts under it and only then makes it the held key
 * (rememberKey), so a process whose command has started failing keeps saving
 * with the key it has. Asked twice: a command that prints a new key each time
 * (`openssl rand` in place of the command that reads the key back) would
 * encrypt the file under a key nothing can produce again.
 * @param {any} config
 */
export async function freshKey(config) {
  const argv = keyCommandOf(config, 'encryption.enabled is true');
  const key = await runKeyCommand(argv);
  if (!key.equals(await runKeyCommand(argv))) {
    throw new Error('encryption.keyCommand printed a different key on a second run; it must print the same key every time, so the command that makes the key belongs in setting it up');
  }
  return key;
}

/**
 * Hold `key` for the config's command from now on; with `replace` false, only
 * when the process holds none yet.
 * @param {any} config
 * @param {Buffer} key
 * @param {boolean} [replace]
 */
export function rememberKey(config, key, replace = true) {
  const cacheKey = JSON.stringify(keyCommandOf(config, 'a key is to be kept'));
  if (replace || !keys.has(cacheKey)) keys.set(cacheKey, Promise.resolve(key));
}

/**
 * Run the key command now when the config asks for encryption, so a later
 * read or write of the file finds the key cached. For a command about to do
 * something it cannot undo before it saves, such as renewing a token, which
 * retires the old one: should the server encrypt the file meanwhile, the save
 * would otherwise fail after the fact.
 * @param {any} config
 */
export async function prepareKey(config) {
  if (wantsSealed(config)) await keyFor(config, 'encryption.enabled is true');
}

/** @param {string} value @param {Buffer} key */
function seal(value, key) {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return PREFIX + Buffer.concat([iv, body, cipher.getAuthTag()]).toString('base64');
}

/** @param {string} value @param {Buffer} key @param {string} path */
function unseal(value, key, path) {
  const raw = Buffer.from(value.slice(PREFIX.length), 'base64');
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
    return Buffer.concat([decipher.update(raw.subarray(IV_BYTES, raw.length - TAG_BYTES)), decipher.final()]).toString('utf8');
  } catch {
    throw new Error(`cannot decrypt ${path}: it was encrypted under another key, or the value is damaged`);
  }
}

/** Whether a parsed config file stores any credential encrypted.
 * @param {any} raw */
export function hasSealedSecrets(raw) {
  return secretSlots(raw).some(([holder, field]) => isSealed(holder[field]));
}

/** Whether the config asks for its credentials to be stored encrypted.
 * @param {any} config */
export const wantsSealed = config => config?.encryption?.enabled === true;

/**
 * Whether a parsed config file stores a credential in the other form than
 * `encryption.enabled` asks for: plaintext while it is on, encrypted while off.
 * @param {any} raw
 */
export function secretsNeedRewrite(raw) {
  const wanted = wantsSealed(raw);
  return secretSlots(raw).some(([holder, field]) => isSealed(holder[field]) !== wanted);
}

/**
 * Decrypt, in place, every encrypted credential of a config parsed from the
 * file. Runs the key command only when there is something to decrypt.
 * @param {any} config
 */
export async function decryptSecrets(config) {
  const sealed = secretSlots(config).filter(([holder, field]) => isSealed(holder[field]));
  if (!sealed.length) return;
  const key = await keyFor(config, `the config holds encrypted values (${sealed[0][2]})`);
  for (const [holder, field, path] of sealed) holder[field] = unseal(holder[field], key, path);
}

/**
 * A copy of the config with every credential encrypted, for writing: under
 * `key` when given, else under the key this process holds.
 * @param {any} config
 * @param {Buffer} [key]
 */
export async function encryptSecrets(config, key) {
  key ??= await keyFor(config, 'the config is to be written encrypted');
  const copy = JSON.parse(JSON.stringify(config));
  for (const [holder, field] of secretSlots(copy)) holder[field] = seal(holder[field], key);
  return copy;
}
