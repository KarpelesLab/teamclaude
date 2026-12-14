// What the sign-in popup asks the server for: the list of providers, and
// saving a pasted API key as a pooled account.
//
// A vendor that answers Anthropic's Messages format is added as a third-party
// backend account, in the shape docs/accounts.md has always described: the key
// as a bearer token (`type: "oauth"`, `accessToken`) for a vendor that reads
// `Authorization`, or as `x-api-key` (`type: "apikey"`, `apiKey`) for one that
// reads that header. The request path already sends either correctly
// (provider.js applyAuthHeaders), so this module only builds the entry and
// saves it; the request path is not changed.
//
// Saving a key sends nothing to the vendor. The first real request shows
// whether the key works, exactly as for a key typed into the config file.
//
// The key goes into the config and nowhere else: not into a reply, a log line
// or an error. Messages here never quote what was pasted.

import { safeLine } from './safe-text.js';
import { PROVIDER_CATALOG, CUSTOM_BACKEND_ID, catalogEntry, entryKinds } from './provider-catalog.js';
import { catalogCommands } from './acp-agents.js';
import { findProgram, formatAcpCommand } from './acp-command.js';

/** The longest key taken. Vendor keys run to a few hundred characters at most. */
export const MAX_BACKEND_KEY_LENGTH = 512;

/** The key saved for a server on this machine that does not check one. */
export const LOCAL_PLACEHOLDER_KEY = 'local';

/** Where a third-party backend sits in rotation: after every subscription. */
export const BACKEND_PRIORITY = 100;

/** A request the owner must correct; the message is written for them. */
export class ProviderSignInError extends Error {
  /**
   * @param {string} message
   * @param {number} [status]
   */
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

/**
 * The key as it will be saved, or a refusal that does not quote it.
 * @param {unknown} key
 * @param {{ optional?: boolean }} [opts]  a local server that takes any key
 * @returns {string}
 */
export function checkBackendKey(key, { optional = false } = {}) {
  const text = typeof key === 'string' ? key.trim() : '';
  if (!text) {
    if (optional) return LOCAL_PLACEHOLDER_KEY;
    throw new ProviderSignInError('paste the API key');
  }
  if (text.length > MAX_BACKEND_KEY_LENGTH) throw new ProviderSignInError(`that is too long to be an API key (over ${MAX_BACKEND_KEY_LENGTH} characters)`);
  if (!/^[\x21-\x7e]+$/.test(text)) throw new ProviderSignInError('an API key has no spaces or special characters. Paste only the key');
  return text;
}

/** @param {string} host */
function isLoopbackHost(host) {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

/**
 * The address of a backend the owner typed in, normalised. https only, except
 * for a server on this machine: a key sent over plain http to another host
 * can be read on the way.
 * @param {unknown} text
 * @param {{ selfPort?: number|null }} [opts]  this proxy's own port, which it must not be pointed at
 * @returns {string}
 */
export function checkBackendUpstream(text, { selfPort = null } = {}) {
  if (typeof text !== 'string' || !text.trim()) throw new ProviderSignInError('enter the address of the API, for example https://api.example.com/anthropic');
  if (text.length > 300) throw new ProviderSignInError('that address is too long');
  /** @type {URL} */
  let url;
  try {
    url = new URL(text.trim());
  } catch {
    throw new ProviderSignInError('that is not a web address. It should look like https://api.example.com/anthropic');
  }
  const local = isLoopbackHost(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new ProviderSignInError('the address must start with https:// (http:// is allowed only for a server on this machine)');
  }
  if (url.username || url.password) throw new ProviderSignInError('do not put a user name or password in the address. The key goes in its own box');
  if (url.search || url.hash) throw new ProviderSignInError('the address must not contain "?" or "#"');
  if (local && selfPort && Number(url.port || (url.protocol === 'https:' ? 443 : 80)) === selfPort) {
    throw new ProviderSignInError('that is this proxy\'s own address');
  }
  // No trailing slash: the proxy appends the request path (/v1/messages).
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/**
 * The config entry for a backend account.
 * @param {{ name: string, key: string, upstream: string, auth: 'bearer'|'x-api-key' }} spec
 * @returns {Record<string, any>}
 */
export function backendAccountEntry({ name, key, upstream, auth }) {
  return auth === 'x-api-key'
    ? { name, type: 'apikey', apiKey: key, upstream, priority: BACKEND_PRIORITY }
    : { name, type: 'oauth', accessToken: key, upstream, priority: BACKEND_PRIORITY };
}

/**
 * Names a new backend account from the names already taken: `deepseek`, then
 * `deepseek-2`, and so on.
 * @param {string} base
 * @returns {(taken: Set<string>) => string}
 */
export function backendNamePicker(base) {
  return (taken) => {
    if (!taken.has(base)) return base;
    for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
  };
}

/**
 * Keeps a name the owner chose, and refuses it when any account holds it.
 *
 * The pool tells two key accounts apart by name within one provider only, so
 * without this a backend could be given the name of a Codex or Grok account,
 * and the two would read as one wherever an account is picked by name.
 * @param {string} name
 * @returns {(taken: Set<string>) => string}
 */
export function backendNameKeeper(name) {
  return (taken) => {
    if (taken.has(name)) throw new ProviderSignInError(`an account named "${name}" is in the pool already. Choose another name`, 409);
    return name;
  };
}

/**
 * The catalog and the key sign-in, behind the dashboard's routes and the CLI.
 */
export class ProviderSignIns {
  /**
   * @param {object} deps
   * @param {(entry: Record<string, any>, opts: { pickName: (taken: Set<string>) => string }) => Promise<{ added: boolean, idx: number|null, reason: string|null }>} deps.admit
   *   adds a new account under the per-kind cap (account-limit.js admitUnderCap)
   * @param {{ view: () => Promise<Array<Record<string, any>>>, customAllowed: () => Promise<boolean> }|null} [deps.acp]  the agent registry
   * @param {typeof findProgram} [deps.find]
   * @param {() => number|null} [deps.selfPort]
   * @param {(event: { type: string, message: string }) => void} [deps.log]
   */
  constructor({ admit, acp = null, find = findProgram, selfPort = () => null, log = () => {} }) {
    this.admit = admit;
    this.acp = acp;
    this.find = find;
    this.selfPort = selfPort;
    this.log = log;
  }

  /**
   * Everything the popup shows: each provider with what can be done for it,
   * whether its agent program is on this machine, and the registered agents.
   */
  async catalog() {
    const providers = await Promise.all(PROVIDER_CATALOG.map(async (entry) => {
      /** @type {Record<string, any>|null} */
      let acp = null;
      if (entry.acp) {
        const commands = catalogCommands(entry.id);
        let command = commands[0];
        /** @type {string|null} */
        let program = null;
        for (const candidate of commands) {
          program = await this.find(candidate[0]);
          if (program) { command = candidate; break; }
        }
        acp = {
          command,
          commandText: formatAcpCommand(command),
          env: entry.acp.env || {},
          maker: entry.acp.maker,
          login: entry.acp.login ?? null,
          note: entry.acp.note ?? null,
          installed: program !== null,
          // Shown when the program is missing. The proxy never runs it.
          install: entry.acp.install ?? null,
        };
      }
      return {
        id: entry.id,
        name: entry.name,
        about: entry.about,
        tile: entry.tile === true,
        aliases: entry.aliases || [],
        kinds: entryKinds(entry),
        signin: entry.signin ?? null,
        backend: entry.backend
          ? { upstream: entry.backend.upstream, auth: entry.backend.auth, keyUrl: entry.backend.keyUrl ?? null, keyOptional: entry.backend.keyOptional === true, note: entry.backend.note ?? null }
          : null,
        acp,
        unsupported: entry.unsupported ?? null,
        home: entry.home ?? null,
      };
    }));
    return {
      providers,
      customBackendId: CUSTOM_BACKEND_ID,
      agents: this.acp ? await this.acp.view() : [],
      customCommands: this.acp ? await this.acp.customAllowed() : false,
    };
  }

  /**
   * Save a pasted key as a backend account.
   * @param {Record<string, any>} body  `{provider, key, name?}`, and for the custom
   *   backend `{upstream, auth?}`
   */
  async addBackend(body) {
    /** @type {string} */
    let upstream;
    /** @type {'bearer'|'x-api-key'} */
    let auth;
    /** @type {string} */
    let base;
    /** @type {string} */
    let label;
    let optional = false;
    if (body.provider === CUSTOM_BACKEND_ID) {
      upstream = checkBackendUpstream(body.upstream, { selfPort: this.selfPort() });
      if (body.auth != null && body.auth !== 'bearer' && body.auth !== 'x-api-key') throw new ProviderSignInError('"auth" must be "bearer" or "x-api-key"');
      auth = body.auth === 'x-api-key' ? 'x-api-key' : 'bearer';
      base = new URL(upstream).hostname.replace(/^\[|\]$/g, '').replace(/[^A-Za-z0-9.-]/g, '-');
      label = new URL(upstream).host;
    } else {
      const entry = catalogEntry(body.provider);
      if (!entry) throw new ProviderSignInError('unknown provider');
      if (!entry.backend) throw new ProviderSignInError(entry.unsupported || `${entry.name} does not take an API key here`);
      ({ auth } = entry.backend);
      // A catalog address is checked like a typed one. Ollama and LM Studio
      // are on this machine, and a proxy listening on their usual port would
      // otherwise be saved as its own backend and send requests to itself.
      try {
        upstream = checkBackendUpstream(entry.backend.upstream, { selfPort: this.selfPort() });
      } catch (err) {
        if (!(err instanceof ProviderSignInError)) throw err;
        throw new ProviderSignInError(`${entry.name} is expected at ${entry.backend.upstream}, and ${err.message}. Run this proxy on another port, or add ${entry.name} as a custom backend with the address it really uses`, 409);
      }
      optional = entry.backend.keyOptional === true;
      base = entry.id;
      label = entry.name;
    }
    const key = checkBackendKey(body.key, { optional });
    let name = '';
    if (body.name != null && body.name !== '') {
      name = typeof body.name === 'string' ? safeLine(body.name.trim(), 64) : '';
      if (!name || name !== String(body.name).trim()) throw new ProviderSignInError('the name must be one line of plain text, up to 64 characters');
    }
    const entry = backendAccountEntry({ name: name || base, key, upstream, auth });
    const result = await this.admit(entry, { pickName: name ? backendNameKeeper(name) : backendNamePicker(base) });
    if (!result.added) {
      throw new ProviderSignInError(result.reason || `an account named "${entry.name}" is in the pool already. Choose another name`, 409);
    }
    this.log({ type: 'backend_added', message: `${label} account "${entry.name}" added with an API key` });
    return { added: true, account: { name: entry.name, provider: body.provider, upstream, auth } };
  }
}
