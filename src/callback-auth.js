// callback.net sign-in.
//
// An OAuth2 authorization-code flow with PKCE (S256) whose redirect_uri is
// `showcode:`: once the user approves, callback.net shows the authorization
// code on a page of its own instead of redirecting anywhere, and the user
// pastes it back into the CLI. The browser can be on any machine and no local
// callback listener is needed, so it works over SSH and in a container. The
// code is useless without the PKCE verifier, which only the login that printed
// the URL holds.
//
//   (user opens  <base>/_rest/OAuth2:auth?...&redirect_uri=showcode:&code_challenge=...)
//   (callback.net shows the code; the user pastes it)
//   POST OAuth2:token  grant_type=authorization_code + code_verifier -> the token
//   POST OAuth2:token  grant_type=refresh_token                      -> a fresh access token
//
// The token is this install's own and has nothing to do with the pooled
// accounts: it is kept in a file of its own beside the config (0600, written
// atomically), never in the config, so nothing that reads or rewrites accounts
// touches it.

import { createHash, randomBytes } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import { getConfigPath, writeJsonAtomic } from './config.js';
import { envVar } from './brand.js';
import { safeLine } from './safe-text.js';

/**
 * The OAuth2 application this CLI signs in as, registered in callback.net's own
 * realm (an `oaap-…` id). Public by design: the flow uses no client secret.
 * `TEAMROUTER_CALLBACK_CLIENT_ID` overrides it, for a self-registered app or a
 * test realm.
 */
export const CALLBACK_CLIENT_ID = 'oaap-l33xry-xwk5-cvjc-b63o-roumhmtu';

const DEFAULT_BASE = 'https://www.callback.net';
const REST_PREFIX = '/_special/rest/';
// What the sign-in asks for: who the user is (`profile`, the OpenID userinfo)
// and the per-user credential store (`user_credentials`, a scope of
// callback.net's own) that the account sync keeps the pool's tokens in.
// Nothing else, so the grant is as small a thing to lose as it can be.
export const SCOPE = 'profile user_credentials';

// The redirect the sign-in names: callback.net shows the code on a page of its
// own rather than sending it anywhere.
export const SHOWCODE_REDIRECT = 'showcode:';

// The code is shown to whoever approved, so the attack is a phisher starting a
// sign-in on their own machine, sending the URL to someone signed in to
// callback.net, and asking for the code it shows: that code, with the verifier
// the phisher holds, is the victim's credential store. The only defence is the
// user's. Said at `callback login`, before the URL, and at every server start
// while this install is signed in, so the habit is in place before anyone tries.
export const CALLBACK_PHISHING_WARNING = [
  'Beware of phishing: only start a callback.net sign-in yourself, from this app',
  '(`teamclaude callback login`), and paste the code callback.net shows only into',
  'that same teamclaude prompt on your own machine. Never give that code to anyone,',
  'and never approve a callback.net link someone sent you: whoever holds the code',
  'gets every account token synced there.',
];
// The bound on one API request.
const REQUEST_TIMEOUT_MS = 45_000;
// A reply here is a few hundred bytes.
const MAX_REPLY_BYTES = 1 << 20;
// An access token this close to the end of its stated lifetime is renewed
// before the call rather than after a refusal: not every endpoint reports a
// lapsed token as one (`:lock` answers "Access denied").
const RENEW_AHEAD_MS = 120_000;

/**
 * @typedef {Object} CallbackToken
 * @property {string} access_token
 * @property {string} [refresh_token]
 * @property {string} [token_type]
 * @property {number} [expires_in]
 * @property {string} client_id     the app the token was issued to; a refresh has to name it
 * @property {number} obtained_at   when this access token was issued, epoch ms
 * @property {number} [signed_in_at] when the sign-in was made, epoch ms; a renewal keeps it (see callbackSessionOf)
 */

/**
 * @typedef {Error & { token?: string, code?: number, tokenExpired?: boolean, loginRequired?: boolean }} CallbackApiError
 */

/**
 * @typedef {Object} CallOptions
 * @property {string} [base]            API origin (default: callbackBase())
 * @property {string|null} [accessToken]
 * @property {typeof fetch} [fetchImpl]
 * @property {number} [timeoutMs]
 * @property {boolean} [envelope]  resolve with the whole reply (`data` and `paging`) rather than `data` alone
 */

/**
 * The origin the API is reached at. An override must be https:, or plain http:
 * to this machine only (a test mock): the access token rides in a header to
 * whatever this names, so an inherited variable must not be able to point it at
 * a cleartext or arbitrary host silently.
 *
 * An override that is SET but not acceptable throws: it is never replaced by the
 * default. Whoever set it meant another store, and falling back would send this
 * install's token to callback.net instead — a typo turned into a leak.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function callbackBase(env = process.env) {
  const raw = envVar('CALLBACK_API_BASE', env);
  if (!raw) return DEFAULT_BASE;
  let u = null;
  try { u = new URL(raw); } catch { /* refused below */ }
  const loopback = u && /^(localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\])$/.test(u.hostname);
  if (u && (u.protocol === 'https:' || (u.protocol === 'http:' && loopback))) return u.origin;
  throw new Error(`refusing to call the credential store: CALLBACK_API_BASE=${JSON.stringify(raw)} must be https:// (plain http:// is allowed for loopback only). Fix or unset it; it is not replaced by ${DEFAULT_BASE}, which would receive this install's token`);
}

/**
 * The client id in effect: the environment's, else the built-in one.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function callbackClientId(env = process.env) {
  return (envVar('CALLBACK_CLIENT_ID', env) || CALLBACK_CLIENT_ID).trim();
}

/** Where the token is kept: a sibling of the config, like the state file. */
export function getCallbackAuthPath() {
  const cfg = getConfigPath();
  return cfg.endsWith('.json') ? cfg.replace(/\.json$/, '.callback.json') : `${cfg}.callback`;
}

/**
 * The stored token, or null when this install is not signed in. A file that is
 * not a token (hand-edited, truncated by something else) reads as not signed
 * in rather than as an error: signing in again is the repair either way.
 *
 * @returns {Promise<CallbackToken|null>}
 */
export async function loadCallbackToken() {
  let text;
  try {
    text = await readFile(getCallbackAuthPath(), 'utf-8');
  } catch (/** @type {any} */ err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  try {
    const token = JSON.parse(text);
    return token && typeof token.access_token === 'string' && token.access_token ? token : null;
  } catch {
    return null;
  }
}

/**
 * Which sign-in a stored token belongs to, to tell one session from the next:
 * its `signed_in_at`, which a renewal keeps (refreshCallbackToken keeps what
 * the reply does not restate) and each sign-in sets anew, whoever it signs in
 * as. "" for a token saved before sign-ins carried one, null for no token.
 * @param {CallbackToken|null} token
 * @returns {string|null}
 */
export function callbackSessionOf(token) {
  return token ? String(token.signed_in_at ?? '') : null;
}

/** @param {CallbackToken} token */
export async function saveCallbackToken(token) {
  await writeJsonAtomic(getCallbackAuthPath(), token);
}

/** Forget the stored token. Not an error when there is none. */
export async function clearCallbackToken() {
  await unlink(getCallbackAuthPath()).catch((/** @type {any} */ err) => { if (err?.code !== 'ENOENT') throw err; });
}

/**
 * @param {Response} res
 * @returns {Promise<any>}
 */
async function readJson(res) {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_REPLY_BYTES) throw new Error('callback.net reply too large');
  const text = await res.text();
  if (text.length > MAX_REPLY_BYTES) throw new Error('callback.net reply too large');
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`callback.net answered HTTP ${res.status} with something that is not JSON`);
  }
}

/**
 * The error an API reply describes. The message is the server's, so it is
 * stripped before it can reach a terminal.
 *
 * @param {any} body
 * @param {number} status
 * @returns {CallbackApiError}
 */
function apiError(body, status) {
  /** @type {CallbackApiError} */
  const err = new Error(safeLine(body?.error || body?.message || `callback.net API error (HTTP ${status})`, 200));
  if (typeof body?.token === 'string') err.token = body.token;
  err.code = Number.isFinite(body?.code) ? body.code : status;
  // The platform reports an expired access token this way, and only this way.
  err.tokenExpired = body?.token === 'invalid_request_token' && body?.extra === 'token_expired';
  // No (or no longer any) session: a private endpoint answers with a redirect
  // to the login page, or with error_login_required.
  err.loginRequired = body?.result === 'redirect' || body?.token === 'error_login_required'
    || body?.token === 'error_authentication_required' || (body?.token === 'invalid_request_token' && !err.tokenExpired);
  return err;
}

/**
 * One call to the platform's REST API. Resolves with the reply's `data`;
 * rejects with a CallbackApiError when the API says no.
 *
 * @param {string} method
 * @param {string} path     e.g. `OAuth2:me`, `User/Credential`
 * @param {Record<string, any>|null} [params]
 * @param {CallOptions} [opts]
 * @returns {Promise<any>}
 */
export async function callbackApi(method, path, params = null, { base = callbackBase(), accessToken = null, fetchImpl = fetch, timeoutMs = REQUEST_TIMEOUT_MS, envelope = false } = {}) {
  const url = new URL(REST_PREFIX + path, base);
  /** @type {Record<string, string>} */
  const headers = { 'Sec-Rest-Http': 'false', Accept: 'application/json' };
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  /** @type {RequestInit} */
  const init = { method, headers, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' };
  const bodyless = method === 'GET' || method === 'HEAD';
  if (bodyless) {
    // The platform reads a GET's parameters from `_` as JSON; paging is its own
    // pair of query fields.
    const { results_per_page, page_no, ...rest } = params || {};
    if (results_per_page != null) url.searchParams.set('results_per_page', String(results_per_page));
    if (page_no != null) url.searchParams.set('page_no', String(page_no));
    if (Object.keys(rest).length) url.searchParams.set('_', JSON.stringify(rest));
  } else {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(params || {});
  }
  const res = await fetchImpl(url, init);
  const body = await readJson(res);
  if (body && body.result === 'success') return envelope ? body : body.data;
  // The OpenID endpoints (`OAuth2:me`) answer with a bare document, no
  // envelope; an error always carries `result`.
  if (res.ok && body && typeof body === 'object' && body.result === undefined) return body;
  throw apiError(body, res.status);
}

/**
 * `OAuth2:token` as a form post, which answers with a bare OAuth2 token
 * document rather than the API's `{ result, data }` envelope.
 *
 * @param {Record<string, string>} form
 * @param {CallOptions} [opts]
 * @returns {Promise<Record<string, any>>}
 */
async function tokenRequest(form, { base = callbackBase(), fetchImpl = fetch, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const res = await fetchImpl(new URL(`${REST_PREFIX}OAuth2:token`, base), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error',
  });
  const body = await readJson(res);
  if (!res.ok || body?.result === 'error' || body?.result === 'redirect') throw apiError(body, res.status);
  // Either shape: the bare document, or the envelope around it.
  const token = body?.result === 'success' && body.data ? body.data : body;
  if (!token || typeof token.access_token !== 'string' || !token.access_token) {
    throw new Error('callback.net answered the token request without an access token');
  }
  return token;
}

/**
 * A fresh PKCE pair (RFC 7636, S256): 32 random bytes as the verifier, and the
 * SHA-256 of it as the challenge, both base64url without padding.
 * @returns {{ verifier: string, challenge: string }}
 */
export function pkcePair() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: pkceChallenge(verifier) };
}

/**
 * The S256 challenge for a verifier.
 * @param {string} verifier
 * @returns {string}
 */
export function pkceChallenge(verifier) {
  return createHash('sha256').update(verifier).digest('base64url');
}

/**
 * The URL the user opens to approve the sign-in. Built here, so it cannot be
 * anything but the API's own origin.
 *
 * @param {string} base
 * @param {string} clientId
 * @param {string} codeChallenge  the S256 challenge of this sign-in's verifier
 * @returns {string}
 */
export function approvalUrl(base, clientId, codeChallenge) {
  const url = new URL('/_rest/OAuth2:auth', base);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', SHOWCODE_REDIRECT);
  url.searchParams.set('scope', SCOPE);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

/**
 * Sign in: hand the approval URL to `onUrl`, read the code callback.net showed
 * from `readCode`, and trade it, with this sign-in's PKCE verifier, for a
 * token. Resolves with the token (not yet saved).
 *
 * @param {Object} [opts]
 * @param {string} [opts.clientId]
 * @param {string} [opts.base]
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {(url: string) => void} [opts.onUrl]
 * @param {() => Promise<string>} [opts.readCode]  the code the user pastes
 * @param {() => number} [opts.now]
 * @returns {Promise<CallbackToken>}
 */
export async function loginCallback({
  clientId = callbackClientId(),
  base = callbackBase(),
  fetchImpl = fetch,
  onUrl = () => {},
  readCode = async () => '',
  now = Date.now,
} = {}) {
  if (!clientId) throw new Error('no callback.net client id is configured (set TEAMROUTER_CALLBACK_CLIENT_ID)');
  const { verifier, challenge } = pkcePair();
  onUrl(approvalUrl(base, clientId, challenge));
  const code = String((await readCode()) ?? '').trim();
  if (!code) throw new Error('no authorization code was entered');
  const token = await tokenRequest({
    client_id: clientId, grant_type: 'authorization_code', code,
    redirect_uri: SHOWCODE_REDIRECT, code_verifier: verifier,
  }, { base, fetchImpl });
  const at = now();
  return /** @type {CallbackToken} */ ({ ...token, client_id: clientId, obtained_at: at, signed_in_at: at });
}

/**
 * Exchange the refresh token for a fresh access token. The result keeps
 * whatever the reply does not restate (the refresh token, when the server does
 * not rotate it).
 *
 * @param {CallbackToken} token
 * @param {CallOptions & { now?: () => number }} [opts]
 * @returns {Promise<CallbackToken>}
 */
export async function refreshCallbackToken(token, { now = Date.now, ...call } = {}) {
  if (!token?.refresh_token) throw new Error('the callback.net session has expired and cannot be renewed; sign in again');
  const clientId = token.client_id || callbackClientId();
  if (!clientId) throw new Error('the stored callback.net token names no client id; sign in again');
  const fresh = await tokenRequest({ grant_type: 'refresh_token', client_id: clientId, refresh_token: token.refresh_token }, call);
  return /** @type {CallbackToken} */ ({ ...token, ...fresh, client_id: clientId, obtained_at: now() });
}

/**
 * Whether the access token is within `marginMs` of the end of the lifetime it
 * was issued with. A token that states no lifetime never is: only the server
 * can say it has lapsed.
 *
 * @param {CallbackToken} token
 * @param {number} at      epoch ms
 * @param {number} [marginMs]
 * @returns {boolean}
 */
export function callbackTokenLapsed(token, at, marginMs = 0) {
  const lifetime = Number(token?.expires_in);
  const issued = Number(token?.obtained_at);
  if (!Number.isFinite(lifetime) || lifetime <= 0 || !Number.isFinite(issued)) return false;
  return at >= issued + lifetime * 1000 - marginMs;
}

// One renewal in flight per refresh token: the calls that find the token
// lapsed together share it, rather than each spending the refresh token.
/** @type {Map<string, Promise<CallbackToken>>} */
const renewing = new Map();

// Sign-out against the writers still running in this process. A renewal or a
// sign-in that started before a sign-out must not write its token after the
// sign-out has deleted the file: that would sign this install back in, with
// a session the sign-out may not have managed to revoke. So every write is
// tied to the SESSION EPOCH it began in, which a sign-out bumps before it does
// anything else; a write is refused once the epoch has moved or while a
// sign-out runs; and the sign-out waits for the writes already under way
// before it deletes the file. Another process's writes are not covered: the
// CLI and the server each guard their own.
let sessionEpoch = 0;
/** @type {Promise<{ wasSignedIn: boolean, revoked: boolean }> | null} */
let signingOut = null;
/** @type {Set<Promise<void>>} */
const writes = new Set();

/** The current session epoch, for a writer to hand back to saveCallbackTokenIn. */
export function callbackSessionEpoch() {
  return sessionEpoch;
}

function signedOutError() {
  /** @type {CallbackApiError} */
  const err = new Error('signed out of callback.net meanwhile');
  err.loginRequired = true;
  return err;
}

/**
 * Save a token obtained during session epoch `epoch` (callbackSessionEpoch at
 * the writer's start), unless a sign-out has begun since. Rejects with
 * `loginRequired` when it has; a sign-out that begins during the write waits
 * for it to finish, then deletes what it wrote.
 *
 * @param {CallbackToken} token
 * @param {number} epoch
 */
export async function saveCallbackTokenIn(token, epoch) {
  // The check and the registration are synchronous together: no sign-out can
  // start between them.
  if (signingOut || epoch !== sessionEpoch) throw signedOutError();
  const write = saveCallbackToken(token);
  writes.add(write);
  try {
    await write;
  } finally {
    writes.delete(write);
  }
}

/**
 * Renew the stored token and save what comes back.
 *
 * @param {CallbackToken} token
 * @param {CallOptions & { now?: () => number }} opts
 * @param {number} epoch  the session epoch `token` was read in: a renewal of a
 *   token read before a sign-out is refused, joined or not, so a reply that
 *   arrives after the sign-out can never write the old session back
 * @returns {Promise<CallbackToken>}
 */
function renewCallbackToken(token, opts, epoch) {
  if (signingOut || epoch !== sessionEpoch) return Promise.reject(signedOutError());
  const key = token.refresh_token || '';
  const pending = renewing.get(key);
  if (pending) return pending;
  const renewal = (async () => {
    let fresh;
    try {
      fresh = await refreshCallbackToken(token, opts);
    } catch (/** @type {any} */ err) {
      // A refresh the server REFUSED is a dead session; one that never reached
      // it (network, timeout) is not, and must not read as "sign in again".
      if (err && typeof err.code === 'number' && err.code >= 400 && err.code < 500) err.loginRequired = true;
      throw err;
    }
    await saveCallbackTokenIn(fresh, epoch);
    return fresh;
  })().finally(() => { renewing.delete(key); });
  renewing.set(key, renewal);
  return renewal;
}

/**
 * An authenticated API call as the signed-in user. A token near the end of its
 * stated lifetime is renewed first; one the call finds expired — reported as
 * such, or refused (401/403) once past that lifetime — is renewed then, and the
 * call repeated. At most one renewal per call. A session that cannot be
 * renewed rejects with `loginRequired` set.
 *
 * @param {string} method
 * @param {string} path
 * @param {Record<string, any>|null} [params]
 * @param {CallOptions & { now?: () => number }} [opts]
 * @returns {Promise<any>}
 */
export async function callbackCall(method, path, params = null, opts = {}) {
  // `opts` goes to the plain calls as it is: they read only the fields they know.
  const call = opts;
  const now = opts.now || Date.now;
  // Before the read: the token is the session of this epoch, and any renewal
  // of it below belongs to it too (see renewCallbackToken).
  const epoch = sessionEpoch;
  let token = await loadCallbackToken();
  if (!token) {
    /** @type {CallbackApiError} */
    const err = new Error('not signed in to callback.net');
    err.loginRequired = true;
    throw err;
  }
  let renewed = false;
  if (token.refresh_token && callbackTokenLapsed(token, now(), RENEW_AHEAD_MS)) {
    try {
      token = await renewCallbackToken(token, opts, epoch);
      renewed = true;
    } catch (/** @type {any} */ err) {
      // Refused: the session is over. Unreached: the current token has a
      // little life left, so the call goes out with it.
      if (err?.loginRequired) throw err;
    }
  }
  try {
    return await callbackApi(method, path, params, { ...call, accessToken: token.access_token });
  } catch (/** @type {any} */ err) {
    const refused = err?.code === 401 || err?.code === 403;
    if (renewed || !(err?.tokenExpired || (refused && callbackTokenLapsed(token, now())))) throw err;
  }
  const fresh = await renewCallbackToken(token, opts, epoch);
  return callbackApi(method, path, params, { ...call, accessToken: fresh.access_token });
}

/**
 * The signed-in user, as the fields a CLI prints. Read from the OpenID
 * userinfo endpoint, which is what the `profile` scope grants: the platform's
 * own `User/@` wants a scope this sign-in does not ask for.
 *
 * @param {CallOptions & { now?: () => number }} [opts]
 * @returns {Promise<{ id: string|null, email: string|null, name: string|null }>}
 */
export async function callbackWhoami(opts = {}) {
  const me = await callbackCall('GET', 'OAuth2:me', null, opts);
  const text = (/** @type {unknown} */ v) => (typeof v === 'string' && v ? safeLine(v, 120) : null);
  return { id: text(me?.sub), email: text(me?.email), name: text(me?.name) };
}

/**
 * Sign out: revoke the token upstream (best effort — a server that cannot be
 * reached must not keep the token on disk) and forget it locally.
 *
 * The session epoch moves first, so no renewal or sign-in under way can save
 * its token from then on, and the writes already started are waited for
 * before the file is read and deleted (see saveCallbackTokenIn). A sign-out
 * called while another runs shares that one's result.
 *
 * @param {CallOptions} [opts]
 * @returns {Promise<{ wasSignedIn: boolean, revoked: boolean }>}
 */
export async function logoutCallback(opts = {}) {
  // One sign-out at a time: a second one while the first runs shares it, so
  // the guard below is not dropped by whichever finishes first while the
  // other is still deleting.
  if (signingOut) return signingOut;
  sessionEpoch++;
  const run = (async () => {
    await Promise.allSettled([...renewing.values(), ...writes]);
    return signOutNow(opts);
  })();
  signingOut = run;
  try {
    return await run;
  } finally {
    if (signingOut === run) signingOut = null;
  }
}

/**
 * @param {CallOptions} opts
 * @returns {Promise<{ wasSignedIn: boolean, revoked: boolean }>}
 */
async function signOutNow(opts) {
  const token = await loadCallbackToken();
  if (!token) {
    await clearCallbackToken();
    return { wasSignedIn: false, revoked: false };
  }
  let revoked = false;
  try {
    // The refresh token when there is one: revoking it ends the whole grant,
    // where revoking the access token leaves a way to mint another.
    await callbackApi('POST', 'OAuth2:revoke', { token: token.refresh_token || token.access_token }, { ...opts, accessToken: token.access_token });
    revoked = true;
  } catch { /* forgotten locally regardless */ }
  await clearCallbackToken();
  return { wasSignedIn: true, revoked };
}
