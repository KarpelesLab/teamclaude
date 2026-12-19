// `teamclaude encryption`: put a key in a store the machine has and point
// encryption.keyCommand at it (config-secrets.js).
//
// The key reaches each store on stdin, never on a command line where `ps`
// would show it, and goes into the config only once the command it wrote has
// printed it back. Nothing that holds a key already is overwritten: a file
// encrypted under that key would become unreadable. A setup that fails takes
// back what it stored, unless a section in the config still names it.

import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { accessSync, constants, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { atomicConfigUpdate, getConfigPath } from './config.js';
import { freshKey, hasSealedSecrets, secretsNeedRewrite, wantsSealed } from './config-secrets.js';

/** @typedef {{ code: number, stdout: string, stderr: string }} RunResult */
/** @typedef {(cmd: string, args: string[], input?: string) => RunResult} Run */
/** @typedef {(name: string) => string|null} Which */
/** @typedef {{ state: 'reloaded'|'absent' } | { state: 'refused', reason: string }} ReloadOutcome */
/** @typedef {() => Promise<ReloadOutcome>} Reload */

const KEYCHAIN_SERVICE = 'teamclaude-config-key';
const CRED_NAME = 'teamclaude-key';
// systemd-creds gained --user in 256.
const MIN_SYSTEMD = 256;

/** @type {Run} */
function runCommand(cmd, args, input) {
  const r = spawnSync(cmd, args, { input, encoding: 'utf8' });
  return { code: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || r.error?.message || '' };
}

/** The executable file `name` is on an absolute PATH entry, or null.
 * @type {Which} */
function whichOnPath(name) {
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    // A relative entry would put a path that depends on the working directory
    // into keyCommand.
    if (!isAbsolute(dir)) continue;
    const path = join(dir, name);
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return path;
    } catch { /* not here */ }
  }
  return null;
}

/** The config file as it is on disk, or null when there is none.
 * @param {string} path */
function readRaw(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch (err) {
    if (/** @type {any} */ (err).code === 'ENOENT') return null;
    throw err;
  }
}

/** @param {RunResult} r @param {string} what */
function check(r, what) {
  if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code})${r.stderr.trim() ? `: ${r.stderr.trim().slice(0, 300)}` : ''}`);
  return r;
}

/** @param {string} s */
const shellQuote = s => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Have `write` create a file in a fresh private directory beside `path`, then
 * link it in at `path`. A link never replaces what is there, so two setups
 * racing for one path cannot overwrite each other's key, whatever the tool
 * does with an existing file.
 * @template T
 * @param {string} path
 * @param {(tmp: string) => T} write
 * @returns {T}
 */
function publish(path, write) {
  mkdirSync(dirname(path), { recursive: true });
  const dir = mkdtempSync(join(dirname(path), '.teamclaude-key-'));
  try {
    const tmp = join(dir, basename(path));
    const result = write(tmp);
    try {
      linkSync(tmp, path);
    } catch (err) {
      if (/** @type {any} */ (err).code === 'EEXIST') throw new Error(`${path} already exists; it may hold the key of an encrypted config, so it is not overwritten`);
      throw err;
    }
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * `undo` collects a step for each thing the store creates, so a setup that
 * fails later can take it back.
 * @typedef {{ key: string, configPath: string, stem: string, tool: Record<string, string>, run: Run, undo: Array<() => void> }} StoreArgs
 * @typedef {{ platform: string, tools: string[], store: (args: StoreArgs) => { keyCommand: string[], where: string }, usable?: (tool: Record<string, string>, run: Run) => string|null }} Backend
 */

/** @type {Record<string, Backend>} */
const BACKENDS = {
  keychain: {
    platform: 'darwin',
    tools: ['security'],
    store({ key, configPath, tool, run, undo }) {
      const id = ['-a', configPath, '-s', KEYCHAIN_SERVICE];
      if (run(tool.security, ['find-generic-password', ...id]).code === 0) {
        throw new Error(`the login keychain already holds ${KEYCHAIN_SERVICE} for ${configPath}; it is not overwritten`);
      }
      // `security -i` reads the command from stdin, so the key is not on argv.
      // It takes a double-quoted word whole, a backslash there escaping the
      // next character; a newline would end the command.
      if (configPath.includes('\n')) throw new Error(`the keychain store cannot name a config path holding a newline: ${JSON.stringify(configPath)}`);
      const account = `"${configPath.replace(/[\\"]/g, '\\$&')}"`;
      check(run(tool.security, ['-i'], `add-generic-password -a ${account} -s ${KEYCHAIN_SERVICE} -w ${key}\n`), 'security add-generic-password');
      undo.push(() => { check(run(tool.security, ['delete-generic-password', ...id]), `deleting ${KEYCHAIN_SERVICE} from the login keychain`); });
      return { keyCommand: [tool.security, 'find-generic-password', ...id, '-w'], where: `the login keychain (${KEYCHAIN_SERVICE})` };
    },
  },
  'secure-enclave': {
    platform: 'darwin',
    tools: ['age', 'age-plugin-se'],
    store({ key, stem, tool, run, undo }) {
      const identity = `${stem}.key.se`;
      const sealed = `${stem}.key.age`;
      // No access control: the proxy reads the key with nobody at the keyboard.
      const gen = publish(identity, tmp => check(run(tool['age-plugin-se'], ['keygen', '--access-control=none', '-o', tmp]), 'age-plugin-se keygen'));
      undo.push(() => rmSync(identity));
      // age-plugin-se's default recipient type is `se` now and is to become `tag`.
      const recipient = `${gen.stdout}\n${gen.stderr}`.match(/age1(?:se|tag)1[0-9a-z]+/)?.[0];
      if (!recipient) throw new Error('age-plugin-se keygen printed no recipient');
      publish(sealed, tmp => check(run(tool.age, ['-r', recipient, '-o', tmp], key), 'age'));
      undo.push(() => rmSync(sealed));
      // age finds its plugin on PATH.
      const path = [...new Set([dirname(tool['age-plugin-se']), '/usr/bin', '/bin'])].join(':');
      return { keyCommand: ['/usr/bin/env', `PATH=${path}`, tool.age, '--decrypt', '-i', identity, sealed], where: `${sealed}, sealed to the Secure Enclave` };
    },
  },
  'systemd-creds': {
    platform: 'linux',
    tools: ['systemd-creds'],
    usable(tool, run) {
      const version = Number(run(tool['systemd-creds'], ['--version']).stdout.match(/^systemd (\d+)/)?.[1]);
      return version >= MIN_SYSTEMD ? null : `systemd-creds --user needs systemd ${MIN_SYSTEMD} or later, this is ${version || 'unknown'}`;
    },
    store({ key, stem, tool, run, undo }) {
      const file = `${stem}.key.cred`;
      publish(file, tmp => check(run(tool['systemd-creds'], ['--user', 'encrypt', `--name=${CRED_NAME}`, '-', tmp], key), 'systemd-creds encrypt'));
      undo.push(() => rmSync(file));
      return { keyCommand: [tool['systemd-creds'], '--user', 'decrypt', `--name=${CRED_NAME}`, file, '-'], where: `${file}, sealed by systemd-creds` };
    },
  },
  clevis: {
    platform: 'linux',
    tools: ['clevis'],
    store({ key, stem, tool, run, undo }) {
      const file = `${stem}.key.jwe`;
      const sealed = check(run(tool.clevis, ['encrypt', 'tpm2', '{}'], key), 'clevis encrypt tpm2');
      publish(file, tmp => writeFileSync(tmp, sealed.stdout, { mode: 0o600 }));
      undo.push(() => rmSync(file));
      // clevis decrypt reads stdin, hence the shell.
      return { keyCommand: ['/bin/sh', '-c', `exec ${shellQuote(tool.clevis)} decrypt < ${shellQuote(file)}`], where: `${file}, sealed to the TPM by clevis` };
    },
  },
};

/** The order a machine's stores are tried in: hardware first. */
const PREFERENCE = ['secure-enclave', 'keychain', 'systemd-creds', 'clevis'];

/** What to name instead when an automatically picked store fails. */
const FALLBACK = /** @type {Record<string, string>} */ ({ 'secure-enclave': 'keychain', 'systemd-creds': 'clevis' });

/**
 * The tools a backend needs on this machine, or the reason it cannot be used.
 * @param {string} name @param {string} platform @param {Which} which @param {Run} run
 * @returns {{ tool: Record<string, string> } | { reason: string }}
 */
function resolveBackend(name, platform, which, run) {
  const backend = BACKENDS[name];
  if (!backend) return { reason: `unknown key store "${name}"; choose one of ${Object.keys(BACKENDS).join(', ')}` };
  if (backend.platform !== platform) return { reason: `${name} is for ${backend.platform === 'darwin' ? 'macOS' : 'Linux'}` };
  /** @type {Record<string, string>} */
  const tool = {};
  for (const t of backend.tools) {
    const path = which(t);
    if (!path) return { reason: `${name} needs ${t} on PATH` };
    tool[t] = path;
  }
  const unusable = backend.usable?.(tool, run);
  return unusable ? { reason: unusable } : { tool };
}

/**
 * The key store `setup` picks when none is named: the first in PREFERENCE the
 * machine can use.
 * @param {{ platform?: string, which?: Which, run?: Run }} [opts]
 */
export function defaultBackend({ platform = process.platform, which = whichOnPath, run = runCommand } = {}) {
  const reasons = [];
  for (const name of PREFERENCE) {
    if (BACKENDS[name].platform !== platform) continue;
    const r = resolveBackend(name, platform, which, run);
    if ('tool' in r) return name;
    reasons.push(r.reason);
  }
  if (!reasons.length) throw new Error(`no built-in key store for ${platform}; set encryption.keyCommand by hand (docs/configuration.md)`);
  throw new Error(`no usable key store: ${reasons.join('; ')}`);
}

/**
 * Run the undo steps, newest first; what could not be removed, for the error
 * being reported, or '' when everything was.
 * @param {Array<() => void>} undo
 */
function takeBack(undo) {
  const left = [];
  for (const step of undo.reverse()) {
    try { step(); } catch (err) { left.push(/** @type {Error} */ (err).message); }
  }
  return left.join('; ');
}

/**
 * Store a new key and turn encryption on, then have the running server, if
 * there is one, encrypt the file. Without a running server the next one to
 * start does. Whatever fails after the key is stored either takes the key back
 * or leaves a section in the config that names it.
 * @param {{ backend?: string|null, platform?: string, which?: Which, run?: Run, reload?: Reload }} [opts]
 * @returns {Promise<{ keyCommand: string[], where: string, key: string }>}
 */
export async function setupEncryption({ backend = null, platform = process.platform, which = whichOnPath, run = runCommand, reload = async () => ({ state: 'absent' }) } = {}) {
  const configPath = resolve(getConfigPath());
  const raw = readRaw(configPath);
  if (raw?.encryption) {
    throw new Error('the config already has an encryption section; use `teamclaude encryption on`, or remove the section before setting up a new key');
  }
  if (hasSealedSecrets(raw)) {
    throw new Error('the config holds encrypted values but no encryption section; put back the section with the command that prints their key');
  }
  const name = backend ?? defaultBackend({ platform, which, run });
  const resolved = resolveBackend(name, platform, which, run);
  if (!('tool' in resolved)) throw new Error(resolved.reason);
  const key = randomBytes(32).toString('base64');
  /** @type {Array<() => void>} */
  const undo = [];
  let checked = false; // the stored key has been read back
  let written = false; // from here on a section in the config names the stored key, until a rollback removes it
  try {
    const stored = BACKENDS[name].store({ key, configPath, stem: configPath.replace(/\.json$/, ''), tool: resolved.tool, run, undo });
    let printed;
    try {
      printed = (await freshKey({ encryption: { keyCommand: stored.keyCommand } })).toString('base64');
    } catch (err) {
      throw new Error(`reading the key back from ${stored.where} failed: ${/** @type {Error} */ (err).message}`);
    }
    if (printed !== key) throw new Error(`the key in ${stored.where} reads back as a different one`);
    checked = true;
    const section = { enabled: true, keyCommand: stored.keyCommand };
    await atomicConfigUpdate((/** @type {any} */ config) => {
      if (config.encryption) throw new Error('the config gained an encryption section meanwhile; it is left as it is');
      config.encryption = section;
    });
    written = true;
    const outcome = await reload();
    if (outcome.state === 'refused') {
      // The key goes only while nothing is encrypted under it.
      if (hasSealedSecrets(readRaw(configPath))) {
        throw new Error(`the running server did not reload (${outcome.reason}) after it encrypted the file; encryption stays on, and the proxy log has the reason`);
      }
      let removed = false;
      await atomicConfigUpdate((/** @type {any} */ config) => {
        if (!isDeepStrictEqual(config.encryption, section)) return;
        delete config.encryption;
        removed = true;
      });
      if (!removed) {
        throw new Error(`the running server did not reload (${outcome.reason}), and the encryption section changed meanwhile, so it and the key in ${stored.where} are left as they are`);
      }
      const left = takeBack(undo);
      throw new Error(`the running server did not reload (${outcome.reason}), so encryption stays off and ${left ? `the new key could not be removed: ${left}` : 'the new key was removed'}. A server that cannot run the key command in its own environment refuses the reload; the proxy log has the reason`);
    }
    return { keyCommand: stored.keyCommand, where: stored.where, key };
  } catch (err) {
    if (written) throw err;
    const left = takeBack(undo);
    const other = !backend && !checked && 'tool' in resolveBackend(FALLBACK[name], platform, which, run) ? FALLBACK[name] : null;
    const hint = other ? `; ${name} was picked because it is available here, name another to use it instead, e.g. \`teamclaude encryption setup ${other}\`` : '';
    throw new Error(`${/** @type {Error} */ (err).message}; ${left ? `the new key could not be removed: ${left}` : 'nothing was changed'}${hint}`);
  }
}

/**
 * Turn encryption back on with the command already set, then have the running
 * server encrypt the file. Off again when the server does not reload and the
 * file is not encrypted yet.
 * @param {{ reload?: Reload }} [opts]
 */
export async function enableEncryption({ reload = async () => ({ state: 'absent' }) } = {}) {
  await atomicConfigUpdate((/** @type {any} */ config) => {
    if (!config.encryption?.keyCommand) throw new Error('encryption is not set up; run `teamclaude encryption setup`');
    config.encryption.enabled = true;
  });
  const outcome = await reload();
  if (outcome.state !== 'refused') return;
  if (hasSealedSecrets(readRaw(resolve(getConfigPath())))) {
    throw new Error(`the running server did not reload (${outcome.reason}) after it encrypted the file; encryption stays on, and the proxy log has the reason`);
  }
  await atomicConfigUpdate((/** @type {any} */ config) => { config.encryption.enabled = false; });
  throw new Error(`the running server did not reload (${outcome.reason}), so encryption is off again; the proxy log has the reason`);
}

/**
 * Turn encryption off, keeping the command the server decrypts the file with.
 * @param {{ reload?: Reload }} [opts]
 */
export async function disableEncryption({ reload = async () => ({ state: 'absent' }) } = {}) {
  await atomicConfigUpdate((/** @type {any} */ config) => {
    if (!config.encryption) throw new Error('encryption is not set up');
    config.encryption.enabled = false;
  });
  const outcome = await reload();
  if (outcome.state === 'refused') throw new Error(`the running server did not reload (${outcome.reason}); the file keeps its form until it does, and the proxy log has the reason`);
}

/**
 * Lines describing a parsed config file's encryption: the setting, and whether
 * the file is in the form it asks for.
 * @param {any} raw
 * @returns {string[]}
 */
export function describeEncryption(raw) {
  if (!raw?.encryption) return ['Encryption: not set up (teamclaude encryption setup)'];
  const on = wantsSealed(raw);
  const lines = [`Encryption: ${on ? 'on' : 'off'}`, `Key command: ${JSON.stringify(raw.encryption.keyCommand)}`];
  if (secretsNeedRewrite(raw)) lines.push(`On disk: not yet ${on ? 'encrypted' : 'decrypted'}; the server converts it on its next start or reload`);
  else lines.push(`On disk: ${hasSealedSecrets(raw) ? 'encrypted' : 'plaintext'}`);
  return lines;
}
