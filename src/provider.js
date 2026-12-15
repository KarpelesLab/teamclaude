// Backend providers.
//
// TeamClaude was built around one upstream (Anthropic), so the things that
// differ per backend — which host to reach, how to present the account's
// credential, which request paths belong to it — were inlined at the call
// sites. Adding a second subscription backend (OpenAI's Codex) makes those the
// axis of variation, so they live here instead.
//
// This is deliberately NOT a translation layer. Each provider is a passthrough:
// the client speaks that provider's own protocol and the body is forwarded
// untouched. All that changes is which account's credential is injected, and
// where the request is sent. Converting between provider protocols would mean
// re-serialising tool calls, streaming events and cache breakpoints, which is
// exactly the fidelity loss this proxy exists to avoid.

import { classificationPath } from './classification-path.js';
import { isLongLived } from './long-lived.js';

/** Providers keyed by the value used in an account's `provider` field. */
export const PROVIDERS = {
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic',
    upstream: 'https://api.anthropic.com',
    // Anthropic pins the account inside the request body (metadata.user_id),
    // so the body rewrites apply here and only here.
    rewritesBody: true,
    // No provider opinion on the header wait: a streamed completion delivers
    // its first token in seconds, so the fleet default already fits.
    headersTimeoutMs: null,
  },
  codex: {
    id: 'codex',
    label: 'Codex',
    // A Codex subscription authenticates against the ChatGPT backend, not the
    // API platform: the OAuth token is a ChatGPT token and api.openai.com
    // rejects it with "Missing scopes: api.responses.write".
    upstream: 'https://chatgpt.com',
    // OpenAI carries the account in a request header, so no body rewrite is
    // needed — and the Anthropic-specific tool-pair repair would be wrong to
    // apply to a Responses API body.
    rewritesBody: false,
    // The ChatGPT backend holds the response head open while the model
    // reasons, so time-to-first-byte here measures the length of the reasoning
    // rather than the health of the socket: a large-context turn passes two
    // minutes before its first byte and is still perfectly alive. Cutting it
    // does not degrade gracefully either — the client re-sends, pays for a
    // fresh reasoning run, and hits the same wall, so one short deadline turns
    // into a loop of them. Five minutes is the wait that keeps the
    // dead-socket guard useful while leaving a long reasoning turn alone.
    headersTimeoutMs: 300_000,
    pathPrefix: '/backend-api/codex',
    loginCommand: 'teamclaude login --codex',
    // OpenAI scopes a token to one ChatGPT account with this header: the
    // counterpart of the `account_uuid` the Anthropic path patches into the
    // body, so no body rewrite is involved.
    scopeHeaders(/** @type {Record<string, any>} */ headers, /** @type {Record<string, any>} */ account) {
      if (account.accountId) headers['chatgpt-account-id'] = account.accountId;
    },
  },
  grok: {
    id: 'grok',
    label: 'Grok',
    // Grok Build's inference proxy. The CLI takes its base from
    // GROK_CLI_CHAT_PROXY_BASE_URL and appends `/models`, `/responses`,
    // `/settings` and `/billing` to it.
    upstream: 'https://cli-chat-proxy.grok.com',
    rewritesBody: false,
    // Not measured. Grok's models reason before they answer, as Codex's do, so
    // the same allowance keeps a long turn from being cut as a dead socket.
    headersTimeoutMs: 300_000,
    // Every Grok path is under `/v1/`, which is Anthropic's namespace on this
    // listener, so Grok gets a prefix of its own: the CLI is pointed at
    // `<proxy>/grok/v1`. The prefix is this proxy's, not xAI's, so it is
    // removed before the request goes upstream (`mounted`).
    pathPrefix: '/grok',
    mounted: true,
    // Under MITM the request arrives on xAI's own host with no prefix, and
    // nothing else is served there: the host alone says Grok.
    wholeHost: true,
    // Grok Build speaks xAI's own protocol to xAI's own proxy, which no API
    // key or third-party backend can answer, so only Grok accounts serve it.
    ownAccountsOnly: true,
    loginCommand: 'teamclaude login --grok',
    // Grok states no quota in response headers, so a 429 that means the plan
    // is spent says so only in its body. These are the refusals Grok Build's
    // own error handling is tested against (`You ran out of credits.
    // [WKE=…:spending-limit]`, `Plan limit reached`); a match holds the account
    // and moves the request on, as a spent Codex window does. Not seen live.
    planRefusal: /ran out of credits|spending-limit|plan limit|usage limit/i,
    // Grok Build sends the signed-in user's identity beside the token on every
    // request. A request served by another account must not carry the first
    // one's, so these are replaced with the serving account's, and dropped
    // when it has none to give.
    scopeHeaders(/** @type {Record<string, any>} */ headers, /** @type {Record<string, any>} */ account) {
      headers['x-xai-token-auth'] = 'xai-grok-cli';
      for (const key of ['x-userid', 'x-grok-user-id']) {
        if (account.userId) headers[key] = account.userId; else delete headers[key];
      }
      if (account.email) headers['x-email'] = account.email; else delete headers['x-email'];
    },
  },
};

export const DEFAULT_PROVIDER = 'anthropic';

/**
 * The provider an account belongs to. Accounts written before providers
 * existed have no `provider` field and are Anthropic, so the default keeps
 * every existing config working untouched.
 *
 * @param {Record<string, any>|null|undefined} account
 * @returns {keyof typeof PROVIDERS}
 */
export function providerOf(account) {
  const id = account?.provider;
  return (id && PROVIDERS[id]) ? id : DEFAULT_PROVIDER;
}

/**
 * Whether an account is a SUBSCRIPTION, and therefore tied to the app whose plan
 * it belongs to.
 *
 * An OAuth login is one: a Claude Max token is issued to Claude and a ChatGPT
 * token to Codex, and neither plan can be spent by the other's client. Those
 * accounts are partitioned by provider, strictly.
 *
 * An API key is not. It is metered capacity rather than a seat — nothing about
 * it says which app may spend it — so it stays eligible for any caller. That is
 * what lets a third-party backend (a `upstream` + `modelMap` account) serve
 * whichever app is asking, instead of being fenced off by a provider field it
 * never set.
 */
export function isSubscriptionAccount(account) {
  return account?.type === 'oauth';
}

/**
 * Whether `account` is a candidate for a request arriving on `provider`'s path.
 *
 * The partition above, stated as the predicate rather than as its complement,
 * because two places need it and they must not drift: selection expresses it as
 * an exclusion (`_excludeOtherProviders`), while the exhaustion report needs the
 * set itself — how many accounts the request could ever have landed on, and
 * whose windows may speak for when it becomes servable again.
 *
 * A provider marked `ownAccountsOnly` takes none of the metered capacity
 * either: its client speaks a protocol only its own accounts' upstream answers.
 *
 * @param {Record<string, any>|null|undefined} account
 * @param {string} provider
 * @returns {boolean}
 */
export function canServeProvider(account, provider) {
  if (providerOf(account) === provider) return true;
  return !isSubscriptionAccount(account) && !(/** @type {Record<string, any>|undefined} */ (PROVIDERS[/** @type {keyof typeof PROVIDERS} */ (provider)]))?.ownAccountsOnly;
}

// The hosts each provider is reached on, for MITM interception.
//
// MITM is the mode that works without the client cooperating: a CLI that only
// honours HTTPS_PROXY has no base-URL to redirect, so if the proxy will not
// intercept the provider's host, that provider is simply unreachable through
// it. Codex is exactly that case.
const PROVIDER_HOSTS = { 'api.anthropic.com': 'anthropic', 'chatgpt.com': 'codex', 'cli-chat-proxy.grok.com': 'grok' };

// Hosts adjacent to a provider that must NOT be intercepted.
//
// `ab.chatgpt.com` is OpenAI's own telemetry/experiment endpoint. It carries no
// inference, nothing here would rewrite, and terminating it would mean
// presenting our leaf for a host we have no reason to read — so it is
// blind-tunnelled like any unrelated host. Listed rather than left to fall
// through, because `chatgpt.com` matching by suffix would otherwise swallow it.
const NEVER_INTERCEPT = new Set(['ab.chatgpt.com']);

/**
 * The provider reached on `host`, or null when the host is not one we intercept.
 *
 * Exact match, never a suffix: a subdomain of a provider is a different service
 * (see NEVER_INTERCEPT), and matching loosely would have the proxy terminate TLS
 * for hosts nobody asked it to read.
 */
export function providerForHost(host) {
  if (!host || NEVER_INTERCEPT.has(host)) return null;
  return PROVIDER_HOSTS[host] || null;
}

/** Whether `host` is one we deliberately refuse to intercept. */
export function isNeverIntercepted(host) {
  return NEVER_INTERCEPT.has(host);
}

/** Hosts to intercept for the providers this config actually uses. */
export function interceptHostsFor(accounts = []) {
  const wanted = new Set();
  for (const [host, id] of Object.entries(PROVIDER_HOSTS)) {
    // Anthropic is always intercepted — it is the default provider and the
    // configured `upstream` may name a different host anyway. A non-default
    // provider is intercepted only when an account actually uses it, so an
    // Anthropic-only fleet never has its ChatGPT traffic terminated.
    if (id === DEFAULT_PROVIDER || accounts.some(a => providerOf(a) === id)) wanted.add(host);
  }
  return [...wanted];
}

/** Whether `id` names a provider we know how to talk to. */
export function isKnownProvider(id) {
  return Object.hasOwn(PROVIDERS, id);
}

// Request paths that belong to a provider other than Anthropic, from each
// entry's `pathPrefix`.
//
// The Codex CLI appends `/responses` and `/models` to whatever `base_url` it is
// given, so pointing it at `<proxy>/backend-api/codex` makes it emit exactly
// the paths the ChatGPT backend already expects. That keeps this a pure
// passthrough — the proxy forwards the path verbatim and never rewrites it —
// and it keeps the Codex namespace clearly separated from Anthropic's `/v1/*`.
// Grok's own paths are `/v1/*`, so its prefix is a mount (see PROVIDERS.grok).
const PATH_PREFIXES = Object.values(PROVIDERS).flatMap(p => ('pathPrefix' in p ? [[p.pathPrefix, p.id]] : []));

/**
 * Which provider should serve a request path.
 *
 * This is what lets one port serve every CLI: Claude Code posts to
 * `/v1/messages`, Codex to `/backend-api/codex/responses` and Grok Build to
 * `/grok/v1/responses`, so the path alone says which pool of accounts is
 * eligible. No second listener, no client-supplied hint that could disagree
 * with the body.
 * @param {unknown} url
 * @returns {keyof typeof PROVIDERS}
 */
export function providerForPath(url) {
  // Read on the classification path, never rewritten: the request goes out with
  // the path exactly as it arrived, so this test has to read it the way the
  // parser and the receiving server will. Otherwise
  // `/backend-api/codex/..%2fconversations` classifies as Codex and lands
  // somewhere else entirely, and `/backend-api\codex/responses` — which
  // `new URL()` folds to a Codex path before sending it — does not classify as
  // Codex at all, so it draws the wrong pool's credential.
  const path = classificationPath(url);
  const hit = PATH_PREFIXES.find(([prefix]) => path === prefix || path.startsWith(`${prefix}/`));
  return hit ? /** @type {keyof typeof PROVIDERS} */ (hit[1]) : DEFAULT_PROVIDER;
}

/**
 * Which provider should serve a request, from its path and, under MITM, the
 * host the client addressed. A provider that owns its whole host (`wholeHost`)
 * is named by the host alone, since its requests arrive there without the
 * mount the base-URL mode adds. On the base listener the host is this proxy's
 * own and names nothing, so the path decides.
 * @param {unknown} url
 * @param {string|null|undefined} host
 * @returns {keyof typeof PROVIDERS}
 */
export function providerForRequest(url, host) {
  const byPath = providerForPath(url);
  if (byPath !== DEFAULT_PROVIDER) return byPath;
  const byHost = providerForHost(host);
  return byHost && /** @type {Record<string, any>} */ (PROVIDERS[byHost]).wholeHost ? byHost : byPath;
}

/**
 * The path a request is sent upstream on: as it arrived, less the provider's
 * mount when it has one.
 *
 * Only the literal mount is removed. A spelling of it that classified as the
 * provider only once decoded (`/%67rok/v1/…`, `/grok%2fv1/…`) goes to that
 * provider's host as sent, where it is a 404: the credential attached is that
 * provider's either way, so nothing reaches a party it was not issued for. A
 * backslash after the mount is kept, since `new URL()` folds it to a slash.
 * @param {string} url
 * @param {string|null|undefined} provider  the request's classification
 */
export function upstreamPathFor(url, provider) {
  const entry = /** @type {Record<string, any>|undefined} */ (provider ? PROVIDERS[/** @type {keyof typeof PROVIDERS} */ (provider)] : undefined);
  if (!entry?.mounted || !url.startsWith(entry.pathPrefix)) return url;
  const rest = url.slice(entry.pathPrefix.length);
  if (rest === '' || rest[0] === '?') return `/${rest}`;
  return rest[0] === '/' || rest[0] === '\\' ? rest : url;
}

/**
 * Put the account's credential on an outgoing request.
 *
 * Mutates `headers` in place, mirroring how the forward path already builds
 * them. Returns nothing: the caller owns the object.
 *
 * - Anthropic OAuth, Codex and Grok use `Authorization: Bearer`.
 * - Anthropic API keys use `x-api-key`.
 * - A provider that scopes the token with headers of its own (Codex's
 *   ChatGPT-Account-Id, Grok's user id) sets them in its `scopeHeaders`.
 */
export function applyAuthHeaders(headers, account) {
  const provider = providerOf(account);
  if (account.type === 'oauth' || provider !== DEFAULT_PROVIDER) {
    headers['authorization'] = `Bearer ${account.credential}`;
  } else {
    headers['x-api-key'] = account.credential;
  }
  /** @type {Record<string, any>} */ (PROVIDERS[provider]).scopeHeaders?.(headers, account);
}

/**
 * The command that signs an account of this provider in again.
 * @param {Record<string, any>|null|undefined} account
 * @returns {string}
 */
export function loginCommandFor(account) {
  const command = /** @type {Record<string, any>} */ (PROVIDERS[providerOf(account)]).loginCommand;
  if (command) return command;
  // A plain `teamclaude login` would turn a long-lived account back into a
  // refreshing one, so it names the login that made it.
  return isLongLived(account) ? 'teamclaude login --long-lived' : 'teamclaude login';
}

/**
 * Upstream base URL for an account: its own override first, then the
 * provider's default, then the configured Anthropic upstream.
 *
 * The configured `upstream` stays the Anthropic default rather than a global
 * one, because it predates providers and existing configs set it meaning
 * "where Anthropic lives". Applying it to Codex would silently send OpenAI
 * traffic to an Anthropic host.
 */
export function upstreamFor(account, configuredUpstream) {
  if (account?.upstream) return account.upstream;
  const provider = providerOf(account);
  if (provider !== DEFAULT_PROVIDER) return PROVIDERS[provider].upstream;
  return configuredUpstream || PROVIDERS.anthropic.upstream;
}

/** Whether the Anthropic-only body rewrites apply to this account. */
export function rewritesBody(account) {
  return PROVIDERS[providerOf(account)].rewritesBody;
}

/**
 * How long to wait for this account's upstream to send response HEADERS, when
 * nothing more specific has been asked for.
 *
 * `null` means the provider has no opinion and the fleet default applies. The
 * number is a default, not a setting: `TEAMCLAUDE_UPSTREAM_HEADERS_TIMEOUT_MS`
 * and a per-call `headersTimeoutMs` both still win over it (see
 * resolveHeadersTimeout in upstream-fetch.js).
 *
 * @param {Record<string, any>|null|undefined} account
 * @returns {number|null}
 */
export function defaultHeadersTimeoutFor(account) {
  return PROVIDERS[providerOf(account)].headersTimeoutMs;
}

/** Whether `account` is served by a process on this machine rather than by a
 *  vendor endpoint — typically a local translating proxy in front of another
 *  backend.
 *
 *  Keyed on the upstream resolving to loopback. Pairing the account against a
 *  declared local process does not generalise: such a declaration carries a
 *  COMMAND rather than a port, and the port sits inside its argv, where every
 *  program spells it differently. A loopback upstream says the same thing
 *  directly, and says it for a hand-started process too. A remote third-party
 *  backend (DeepSeek, GLM) keeps a public host and is not caught.
 *
 * @param {any} account
 */
export function isLocalUpstream(account) {
  if (!account?.upstream) return false;
  let hostname;
  try { hostname = new URL(account.upstream).hostname; }
  catch { return false; } // not a URL we can judge — treat it as a normal account
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase(); // URL brackets IPv6
  return host === 'localhost' || host === '::1' || /^127\./.test(host);
}
