import http from 'node:http';
import https from 'node:https';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createWriteStream, mkdirSync, writeSync } from 'node:fs';
import { readdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { ensureCerts, createConnectHandler, mitmHosts } from './mitm.js';
import { isBillingError } from './billing-error.js';
import { patchAccountUuid } from './account-uuid-rewrite.js';
import { sanitizeToolPairs } from './tool-pair-sanitize.js';
import { sanitizeCacheControl, cacheControlSubfieldsToStrip } from './cache-control-sanitize.js';
import { sanitizeContentBlocks, contentBlockTypesToStrip } from './content-block-sanitize.js';
import { sanitizeTools, toolPrefixesToStrip, stripToolBetas } from './tool-sanitize.js';
import { betaPrefixesFor, stripBetas } from './beta-sanitize.js';
import { hasExactRequestOrigin } from './dashboard-same-origin.js';
import { parseRequestModel, parseAdvisorModel, refreshHeldUntil } from './account-manager.js';
import { isTokenExpired } from './oauth.js';
import { TopLevelFieldFinder, backendWindowsOver, familyLabel, modelFamily, modelGlobMatches, parseRequestEffort, parseRequestStream } from './model.js';
import { conversationDigest, pinKeyFor } from './conversation.js';
import { BodyWriter, truncationNote } from './request-log.js';
import { upstreamFetch, upstreamPoolStatus, resolveHeadersTimeout } from './upstream-fetch.js';
import { accountRefusal, creditsRequiredRefusal, isRefused } from './account-refusal.js';
import { applyAuthHeaders, upstreamFor, upstreamPathFor, rewritesBody, defaultHeadersTimeoutFor, providerForRequest, providerForHost, interceptHostsFor, providerOf, isSubscriptionAccount, canServeProvider, DEFAULT_PROVIDER, PROVIDERS } from './provider.js';
import { matchAccounts } from './identity.js';
import { tunnelTls } from './sx.js';
import { createEgressGuard } from './egress-guard.js';
import { createDrainState, moveClientsOnDrain, DRAIN_ERROR_TYPE, DRAIN_RETRY_AFTER_SECONDS } from './drain.js';
import { resolveCompactBeforeSwitch, decideCompactBeforeSwitch, promptTooLongBody } from './compact-before-switch.js';
import { isRoutingFailure, describeRouting } from './account-routing.js';
import { safeLine } from './safe-text.js';
import { oauthAccount as holdsResets } from './reset-actions.js';
import { upstreamErrorType } from './error-type.js';
import { forwardRefusal, guardedLookup, FORBIDDEN_FORWARD } from './forward-target.js';
import { renderDashboardHtml, dashboardCsp } from './dashboard.js';
import { createUsageRecorder, resolveUsageDimensions, usageDimensionHeaderNames } from './client-usage.js';
import { responsesEventUsage, isResponsesBody, normalizeResponsesUsage } from './responses-usage.js';
import { classificationPath } from './classification-path.js';
import { serveManagementMcp } from './mcp-tools.js';
import { codexSpentResetAt, codexSpentWindows, isAccountWideCodexWindow } from './codex-quota.js';
import { atomicConfigUpdate, getConfigPath, getStatePath } from './config.js';
import { readUpdateView, readUpdater, updateFiles, writeUpdateRequest } from './host-update.js';
import { changeDashboardSetting, ConfigOpError, addClientKey, addPeer, clientKeyNames, peerAddress, removePeer, revokeClientKey, setInstanceAddress, setInstanceName, setOpenRouterKey, setOutsideSpendHidePercent, setProbeSeconds, showClientKey, setThreshold, thresholdRatio } from './config-ops.js';
import { outsideSpendHidePercent } from './outside-spend.js';
import { WebSignInError } from './web-login.js';
import { ProviderSignInError } from './provider-signin.js';
import { AcpAgentError } from './acp-agents.js';
import { configuredLogin, createDashboardLogin, loginHostAllowed, passwordLoginAvailable, setDashboardLogin } from './dashboard-login.js';
import { AccountSyncError } from './web-account-sync.js';
import { SyncStoreError } from './sync-store.js';
import { RemovalRefused, serialQueue } from './account-removal.js';
import { envVar, legacyControlUrl } from './brand.js';
import { clientAgent, logsAfter, requestPrompt } from './event-log.js';
import { insightsImported, insightsImportedBefore, insightsRange } from './usage-history.js';
import { CLIENTS, CLIENT_IDS, clientStatus, loopbackOrigin, parseClientIds, runClientAction } from './client-connect.js';
import { fleetInsights, insightsScope, FleetCache } from './fleet-insights.js';
import { createOpenRouterReader } from './openrouter.js';
import { askPeerToLinkBack, configuredPeers, createPeerDirectory, hostInstanceName, instanceAddress, instanceName, joinPeerMesh, parsePeerUrl, relayToPeer, selfLinkInfo, testPeerLink } from './peers.js';
/** @typedef {import('./types.js').CodedError} CodedError */


export const HOP_BY_HOP_HEADERS = new Set([
  'host', 'connection', 'keep-alive', 'transfer-encoding',
  'te', 'trailer', 'upgrade', 'proxy-authorization', 'proxy-authenticate',
]);

// Headers added by a reverse proxy in front of teamclaude (Caddy, nginx,
// Envoy, Tailscale Serve). They describe the inbound hop to this proxy and are
// consumed here (e.g. isForwardedRequest); forwarding them upstream leaks the
// operator's internal hostname and client/LAN IP to external providers and
// undercuts per-account egress routing.
/** @param {string} name */
export function isProxyForwardedHeader(name) {
  return name.startsWith('x-forwarded-') || name === 'x-real-ip' || name === 'forwarded' || name === 'via';
}
// Path prefix for the deprecated URL-based account pin (superseded by TC_ACCT).
const PIN_PREFIX = '/tc-acct/';

/**
 * Does the request path carry a dot-segment (`.` or `..`, in any percent-encoded
 * spelling, on either slash)?
 *
 * Every path classification in the listener — the Codex pool, the
 * client-credential relay, the `/tc-acct/` pin — is a prefix test, while the
 * path itself is forwarded verbatim and resolved elsewhere. So
 * `/backend-api/codex/../conversations` classifies as Codex and reaches
 * chatgpt.com as `/backend-api/conversations`, pooled token attached;
 * `/v1/messages/../../api/oauth/profile` does not start with `/api/oauth/`,
 * takes the pool path, and reaches the profile endpoint with a rotated token —
 * the exact thing the relay exists to prevent for the literal path. No client
 * of ours ever sends such a path; refusing the request is the whole fix.
 *
 * Read on the classification path, which is decoded once and has its
 * backslashes folded (the URL parser treats one as a slash for http(s), so
 * `new URL()` folds it on the way out too). `..%2f..%2f` and `..\..\` are
 * therefore the same request as `../../` here, as they are to whatever
 * resolves them — and splitting on `/` alone is enough, since no separator
 * survives classificationPath in any other spelling.
 */
export function hasDotSegment(url) {
  return classificationPath(url).split('/').some((s) => s === '.' || s === '..');
}
const INLINE_RETRY_AFTER_MAX_SECONDS = 15;
// How long the proxy will absorb a rate-limit 429's retry-after inline (waiting
// on the SAME account) before surfacing a 429 + retry-after to the client. A
// rate-limit 429 never rotates accounts (that just moves the burst); it pauses
// the account so concurrent requests wait, then retries the same account.
const RATE_LIMIT_ABSORB_MAX_SECONDS =
  Number(envVar('RATE_LIMIT_ABSORB_MAX_SECONDS')) || 60;
// How long to wait before the one retry of a headerless 429 — a 429 carrying no
// retry-after and no anthropic-ratelimit-* headers at all.
//
// Observed over a 32-minute window on a live fleet: these land about once every
// 8 minutes on Fable traffic and never on any other model; they follow the
// request onto whichever account the failover hop moves it to; consecutive
// refusals arrive 0.6-0.8s apart; and the client's own retry, after the 2m 38s
// backoff Claude Code applies, usually succeeds.
//
// 2s is chosen against those numbers rather than measured from them — nothing
// observed says how long the limit actually lasts. It sits above the 0.6-0.8s
// the hop already re-asked across and was refused, and far below the backoff the
// client would otherwise serve out. That is the entire argument for it, which is
// why it is an env var: TEAMCLAUDE_HEADERLESS_429_RETRY_DELAY_MS.
//
// One delay, not a ladder: the limit's window is unknown, and a second guess at
// it would cost the client the wait without evidence that it helps. So the worst
// case is the retry being refused too, and the client getting the 429 it gets
// today about 2s later.
const DEFAULT_HEADERLESS_429_RETRY_DELAY_MS = 2000;

/**
 * The wait before a headerless 429 is re-asked, in ms — or 0 for "do not retry".
 *
 * 0 is a setting, not a missing value: an operator who would rather have the
 * 429 at once than have the transient absorbed needs a way to say so, and a
 * delay of nothing is the natural spelling. Unset, empty, negative or
 * unparseable all mean the default, so a typo cannot switch the retry off.
 *
 * @returns {number}
 */
function resolveHeaderless429RetryDelayMs() {
  const raw = envVar('HEADERLESS_429_RETRY_DELAY_MS');
  if (raw == null || raw.trim() === '') return DEFAULT_HEADERLESS_429_RETRY_DELAY_MS;
  const env = Number(raw);
  if (env === 0) return 0;
  return env > 0 ? env : DEFAULT_HEADERLESS_429_RETRY_DELAY_MS;
}
const OAUTH_ENTITLEMENT_ERROR_CODE = 'oauth_not_allowed_for_organization';
const OAUTH_VERIFICATION_ERROR_CODE = 'verification_required';
// A token missing a scope the endpoint needs (see isOAuthScopeInsufficient).
const OAUTH_SCOPE_ERROR_CODE = 'oauth_scope_insufficient';
// The Codex backend's whole sentence for a model the account's ChatGPT plan
// does not serve (see codexUnsupportedModel). Keyed on the sentence, not on the
// `model_not_found` code, because the `{"detail": ...}` shape carries no code.
// Anchored, because other 400s can echo the client's own text, and that must
// not bar a model.
const CODEX_MODEL_UNSUPPORTED = /^The '([A-Za-z0-9._:-]{1,64})' model is not supported when using Codex with a ChatGPT account\.?$/;
const ERROR_BODY_INSPECTION_LIMIT = 64 * 1024;
// How long an idle keep-alive connection is held open.
//
// Node's default is 5s, but a client's connection pool may hold the same socket
// far longer, and whoever closes first wins: when the server does, the client
// finds out only by writing to a socket that is already gone, which surfaces as
// a request that fails in ~130ms with no upstream involvement. The Codex
// sidecar is such a client — reqwest's pool_idle_timeout defaults to 90s and it
// never overrides it — so outlive the longest pool and let the client always be
// the one to close. headersTimeout bounds an in-progress request's headers, not
// the idle gap between them (measured), so it is deliberately left alone.
export const KEEP_ALIVE_TIMEOUT_MS = 120_000;

// The `unavailableReason` verdicts a redeemed Codex reset credit actually
// clears, and therefore the only ones worth spending one over. A redemption
// re-reads the account's quota and drops its rate-limit hold, which answers
// exactly these two; every other reason survives it untouched — an operator's
// own decision (disabled, capped), a credential or policy problem (error,
// entitlement), or an eligibility rule (route) that no quota window governs.
const RESET_CLEARS = new Set(['quota', 'throttled']);
// The same for a banked Claude usage-limit reset, which also clears the windows
// behind upstream's own `rejected` verdict.
const CLAUDE_RESET_CLEARS = new Set(['quota', 'throttled', 'upstream-rejected']);

/**
 * The structured `error.details.error_code` of an upstream error body, or null.
 * @param {Uint8Array} body
 */
function upstreamErrorCode(body) {
  try {
    return JSON.parse(Buffer.from(body).toString('utf8'))?.error?.details?.error_code ?? null;
  } catch {
    return null;
  }
}

/** Classify only the structured organization-policy denial observed upstream.
 * Message text and generic permission errors are deliberately not enough. */
export function isOAuthEntitlementDenied(body) {
  return upstreamErrorCode(body) === OAUTH_ENTITLEMENT_ERROR_CODE;
}

/** A 403 about the token's scopes, not the account: a `claude setup-token`
 * token carries user:inference only, and Claude Code's bootstrap, settings and
 * connector-registry calls need user:profile, so every such account draws one.
 * @param {Uint8Array} body */
export function isOAuthScopeInsufficient(body) {
  return upstreamErrorCode(body) === OAUTH_SCOPE_ERROR_CODE;
}

/** A 401 about the token's scopes, not the credential: "OAuth token lacks a
 * scope this endpoint accepts". Upstream gives that one as `error.reason`,
 * not in `error.details` (#795); the 403's `error.details.error_code` is
 * accepted too, so either shape is read the same.
 * @param {Uint8Array} body */
export function isOAuthScope401(body) {
  try {
    const error = JSON.parse(Buffer.from(body).toString('utf8'))?.error;
    return error?.reason === OAUTH_SCOPE_ERROR_CODE || error?.details?.error_code === OAUTH_SCOPE_ERROR_CODE;
  } catch {
    return false;
  }
}

/** The account-level identity-verification hold: a 403 whose token is valid and
 * which names the portal the operator must visit. `null` for any other 403, so
 * the generic credential-refusal path keeps its wording.
 * @param {any} body  the raw 403 body, as readErrorBody returns it
 * @returns {{ url: string|null }|null}
 */
export function oauthVerificationHold(body) {
  try {
    const details = JSON.parse(Buffer.from(body).toString('utf8'))?.error?.details;
    if (details?.error_code !== OAUTH_VERIFICATION_ERROR_CODE) return null;
    // An alternate upstream is configurable, and this URL reaches the log and
    // the client's 502: keep it only when it is a well-formed https link.
    let url = null;
    if (typeof details.remediation_url === 'string') {
      try {
        const parsed = new URL(details.remediation_url);
        if (parsed.protocol === 'https:') url = parsed.href;
      } catch { /* not a URL */ }
    }
    return { url };
  } catch {
    return null;
  }
}

/** The message in an upstream error body, unbounded, or null: Anthropic's and
 * the Codex backend's `error.message`, else the bare `detail` string the Codex
 * backend has also answered with.
 * @param {Uint8Array|null} body */
function upstreamErrorText(body) {
  if (!body) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body).toString('utf8'));
    const message = parsed?.error?.message ?? parsed?.detail;
    return typeof message === 'string' ? message : null;
  } catch {
    return null;
  }
}

/** Upstream's own message for a refusal, bounded for the status payload.
 * @param {Uint8Array|null} body */
function upstreamErrorMessage(body) {
  const message = upstreamErrorText(body);
  return message == null ? null : safeLine(message, 200) || null;
}

/** The model a Codex 400 says the account's ChatGPT plan does not serve, or
 * null. About the account, not the request: another account's plan may serve
 * the same body. Seen as `{"detail": "..."}` and as `{"error": {"message": "..."}}`.
 * @param {Uint8Array|null} body
 * @returns {string|null} */
export function codexUnsupportedModel(body) {
  const message = upstreamErrorText(body);
  return message == null ? null : CODEX_MODEL_UNSUPPORTED.exec(message.trim())?.[1] ?? null;
}

/** Whether a response's Content-Type names a JSON body (parameters ignored).
 * @param {string|null} value */
function isJsonContentType(value) {
  return (value || '').split(';')[0].trim().toLowerCase() === 'application/json';
}

// Error payloads are normally tiny, but an alternate upstream is configurable.
// Bound the diagnostic read so a hostile chunked 403 cannot make the proxy buffer
// an arbitrary response merely to decide whether it should quarantine an account.
async function readErrorBody(body, limit = ERROR_BODY_INSPECTION_LIMIT) {
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, length);
      length += value.byteLength;
      if (length > limit) {
        // Not awaited: on a tee branch (the 400 check) a cancel settles only
        // once the other branch is read, and that happens after this returns.
        reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(Buffer.from(value));
    }
  } catch {
    await reader.cancel().catch(() => {});
    return null;
  } finally {
    reader.releaseLock();
  }
}

// The largest upstream answer the proxy holds whole, by default: the limit in
// force is resolveBufferedResponseLimit's, and
// TEAMCLAUDE_UPSTREAM_MAX_HELD_BYTES sets another. Three paths read a body to
// its end before relaying it: the forward path's answer that is not an event
// stream (for its usage figures and the log), the token-refresh passthrough and
// the client-credential retry (each relayed in one write). Their upstreams are
// the configurable ones — the top-level `upstream`, or an account's own, which
// is a third-party backend or a local translating proxy — so the size is theirs
// to choose, and without a bound one answer held as much of the proxy's memory
// as its upstream cared to send. 64 MiB is the request cap's figure (see
// DEFAULT_MAX_BODY_BYTES): a completion's answer is its output plus any
// server-tool results, far below that, and a token answer or a settings
// document is a few KiB. Past it, the forward path relays the rest as it
// arrives rather than holding it, since an answer that is not a completion (a
// file download, a batch's results) can be larger and is still an answer; the
// two passthroughs, which have no use for one, answer 502. Like the request
// cap, the limit is per answer: the answers held at once hold up to this much
// each, and nothing bounds the sum.
const BUFFERED_RESPONSE_LIMIT = 64 * 1024 * 1024;

/**
 * The limit in force. Read per call like the body idle timeout, so a test can
 * shrink it through TEAMCLAUDE_UPSTREAM_MAX_HELD_BYTES without reloading the
 * module (and without pushing 64 MiB through loopback to cross it). The
 * setting is a whole number of bytes, parsed as upstream-fetch.js parses
 * TEAMCLAUDE_UPSTREAM_MAX_SOCKETS and ..._QUEUE_TIMEOUT_MS (positiveInt):
 * Number() of the text, which takes `0x1000`, `1e3` and surrounding spaces
 * too, and the default unless that is a whole number from 1 to
 * Number.MAX_SAFE_INTEGER (so unset, empty, zero, negative, a fraction,
 * Infinity or `64MiB`).
 * @returns {number}
 */
export function resolveBufferedResponseLimit() {
  const env = Number(envVar('UPSTREAM_MAX_HELD_BYTES'));
  return Number.isSafeInteger(env) && env > 0 ? env : BUFFERED_RESPONSE_LIMIT;
}

/**
 * The limit in force, for a log line: whole MiB when it is that, bytes otherwise.
 * @returns {string}
 */
function bufferedResponseLimitLabel() {
  const limit = resolveBufferedResponseLimit();
  return limit % (1024 * 1024) === 0 ? `${limit / (1024 * 1024)} MiB` : `${limit} bytes`;
}

/**
 * Read a response body whole, up to `limit` bytes. `buf` is the body when it
 * ended within the limit. When it outgrew the limit `buf` is null and `body`
 * replays what was read ahead of the rest of the same stream, for a caller that
 * relays it instead; one that does not cancels it, which drops the upstream
 * connection. A failed read rejects, as buffer() and text() did, so each
 * caller's error handling is unchanged. So does an upstream that goes quiet for
 * `idleMs` while the body is held, with the same transient
 * TEAMCLAUDE_BODY_TIMEOUT a stream that goes quiet raises (readWithIdleTimeout),
 * after the body is cancelled: a held answer has no reader but this one, so
 * without the deadline a silent upstream kept the request, its socket and its
 * admission permit for as long as it kept the connection open (a forwarded
 * request also ends when its client leaves; the token-refresh passthrough's
 * has no such signal). The replay's reads are its relay's to time
 * (streamResponse's).
 * @param {ReadableStream<Uint8Array>|null} stream
 * @param {number} [limit]  defaults to resolveBufferedResponseLimit()
 * @param {number} [idleMs]  defaults to TEAMCLAUDE_UPSTREAM_BODY_TIMEOUT_MS's reading
 * @returns {Promise<{ buf: Buffer|null, body: ReadableStream<Uint8Array>|null }>}
 */
export async function holdBody(stream, limit = resolveBufferedResponseLimit(), idleMs = resolveBodyIdleTimeout()) {
  if (!stream) return { buf: Buffer.alloc(0), body: null };
  const reader = stream.getReader();
  /** @type {Uint8Array[]} */
  let chunks = [];
  let length = 0;
  while (true) {
    /** @type {ReadableStreamReadResult<Uint8Array>} */
    let next;
    try {
      next = await readWithIdleTimeout(reader, idleMs);
    } catch (err) {
      reader.cancel().catch(() => {});
      throw err;
    }
    const { done, value } = next;
    if (done) return { buf: Buffer.concat(chunks, length), body: null };
    chunks.push(value);
    length += value.byteLength;
    if (length > limit) break;
  }
  return {
    buf: null,
    body: new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        // The queue holds them now; held once, not twice, while they drain.
        chunks = [];
      },
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel(reason) { return reader.cancel(reason); },
    }),
  };
}

/**
 * Answer a passthrough whose upstream answer outgrew the hold limit
 * (resolveBufferedResponseLimit): the rest is dropped unread (which closes the
 * upstream connection), the operator is told which path it was, and the
 * client gets a 502 that says why.
 * @param {any} res
 * @param {ReadableStream<Uint8Array>|null} body  holdBody's replay
 * @param {string} where  the path, for the log line
 */
async function refuseOversizedResponse(res, body, where) {
  await body?.cancel().catch(() => {});
  console.error(`[TeamClaude] ${where}: upstream answer larger than ${bufferedResponseLimitLabel()}, not relayed (502)`);
  if (res.headersSent || clientGone(res)) return;
  res.writeHead(502, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ type: 'error', error: { type: 'proxy_error', message: 'Upstream response too large' } }));
}

// Response header names that are connection-specific, dropped from the
// upstream's response on every path that copies its headers to the client
// (relayUpgrade's 101 head aside, where connection and upgrade are the
// answer). They describe the hop to the upstream, not the one to the client,
// and most of them also make the client response's writeHead throw.
// Measured on Node 24: Http2ServerResponse.writeHead (the MITM's h2 server)
// throws on keep-alive, transfer-encoding, upgrade, proxy-connection and
// http2-settings, on te with any value but "trailers", and on connection:
// trailers; any other connection value it drops itself, with a warning. The
// h1 writeHead throws on trailer for any answer it does not send chunked (one
// with no body: a 204, a 304, an answer to HEAD; one with a Content-Length;
// any answer to an HTTP/1.0 client), so trailer is load-bearing on h1 too.
// Only te: trailers is dropped for hygiene alone, as HOP_BY_HOP_HEADERS drops
// te on the request side.
const CONNECTION_SPECIFIC_HEADERS = new Set([
  'connection', 'keep-alive', 'transfer-encoding', 'upgrade',
  'proxy-connection', 'te', 'trailer', 'http2-settings',
]);

// Response headers describing the SERVING organization's billing state:
// whether extra usage (overage) is enabled, why it is not, whether it is in
// use, and what the org could upgrade to. A pool whose accounts belong to
// several organizations returns these for whichever org served the response,
// and Claude Code caches them as if they described the user's own org. After a
// response from an org with extra usage disabled, the client can report "no
// usage credits", block a model the pool still has plan quota for, or show a
// consent dialog offering to enable paid overage on the wrong org.
//
// With `stripOverageHeaders: true` in the config, only this family
// (anthropic-ratelimit-unified-overage-* and
// anthropic-ratelimit-unified-upgrade-paths) is removed, and only from the
// client-bound copy. The plan-quota headers (5h, 7d and 7d_oi status,
// utilization and reset, the overall status, representative-claim, fallback)
// always pass through: the client needs them for its usage readout, and they
// describe the account that actually served the request. updateQuota receives
// the unfiltered headers either way and does not persist the overage family.
// The default (false) passes everything through unchanged.
// relayHttpForward (absolute-form relay) is filtered too, for consistency:
// Claude Code reaches Anthropic via CONNECT, so in practice it does not carry
// these headers.
const OVERAGE_HEADER_PREFIX = 'anthropic-ratelimit-unified-overage-';
const OVERAGE_HEADER_NAMES = new Set(['anthropic-ratelimit-unified-upgrade-paths']);

/**
 * @param {string} name
 * @returns {boolean}
 */
export function isOverageHeader(name) {
  const lk = String(name).toLowerCase();
  return lk.startsWith(OVERAGE_HEADER_PREFIX) || OVERAGE_HEADER_NAMES.has(lk);
}

// Read off the shared config object (like eventLogging) when a request is
// dispatched, so a reload applies to subsequent requests without a restart; a
// request already in flight keeps the value it was dispatched with. Off
// unless explicitly enabled.
/**
 * @param {unknown} config
 * @returns {boolean}
 */
export function shouldStripOverageHeaders(config) {
  return /** @type {{ stripOverageHeaders?: unknown } | null | undefined} */ (config)?.stripOverageHeaders === true;
}

// A third-party backend sends no `anthropic-ratelimit-unified-*` headers, so
// Claude Code never learns its quota. With `synthesizeQuotaHeaders: true` the
// windows the probe read (backend-quota.js) are stated in the client-bound
// copy, in the shape Claude Code parses: a 0-1 utilization and an epoch-second
// reset per window. A window without a future reset is left out, because
// Claude Code drops it, and a monthly window has no header Claude Code reads.
// Off unless explicitly enabled: Claude Code words its limit warnings for
// Anthropic plans.
const SYNTHESIZED_WINDOWS = /** @type {const} */ ([['fiveHour', '5h'], ['weekly', '7d']]);

/**
 * @param {Record<string, { utilization: number, resetAt: number|null }>|null|undefined} windows
 * @param {number} [now]
 * @returns {Record<string, string>}
 */
export function backendQuotaHeaders(windows, now = Date.now()) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [key, name] of SYNTHESIZED_WINDOWS) {
    const w = windows?.[key];
    if (!w || !Number.isFinite(w.utilization) || !(Number(w.resetAt) > now)) continue;
    out[`anthropic-ratelimit-unified-${name}-utilization`] = String(w.utilization);
    out[`anthropic-ratelimit-unified-${name}-reset`] = String(Math.floor(Number(w.resetAt) / 1000));
  }
  if (Object.keys(out).length) out['anthropic-ratelimit-unified-status'] = 'allowed';
  return out;
}

/**
 * @param {unknown} config
 * @returns {boolean}
 */
export function shouldSynthesizeQuotaHeaders(config) {
  return /** @type {{ synthesizeQuotaHeaders?: unknown } | null | undefined} */ (config)?.synthesizeQuotaHeaders === true;
}

// Claude Code reads the unified quota headers as the state of the user's own
// plan, and acts on them: past a warning threshold it shows limit warnings,
// and once the 5-hour window nears its cap (95%, 99% on Max 5x, 99.75% on Max
// 20x) it tells the model to checkpoint and stop starting long work. Behind a
// pool those readings describe one account the proxy is about to rotate off,
// so a session winds itself down while the pool still has quota.
//
// With `poolQuotaHeaders: true`, a successful response's client-bound copy
// states the pool instead, as long as another account could still serve the
// request: each window the upstream stated carries the lowest reading among
// the accounts that could serve it, with that account's reset, its status
// says `allowed`, and the warning-threshold and grace headers are dropped.
// When the serving account is the last one left (poolQuotaReadings returns
// null), its own headers pass through and Claude Code warns as it would
// without the proxy. updateQuota has already run on the upstream headers.
const POOLED_WINDOWS = /** @type {const} */ (['5h', '7d', '7d_oi']);
const GRACE_HEADER_PREFIX = 'anthropic-ratelimit-unified-grace-';

/**
 * @param {Record<string, string>} headers  the client-bound copy, rewritten in place
 * @param {Record<string, { utilization: number, resetAt: number }>} pool
 */
export function poolQuotaHeaders(headers, pool) {
  const p = 'anthropic-ratelimit-unified-';
  for (const w of POOLED_WINDOWS) {
    delete headers[`${p}${w}-surpassed-threshold`];
    if (headers[`${p}${w}-status`] !== undefined) headers[`${p}${w}-status`] = 'allowed';
    if (headers[`${p}${w}-utilization`] === undefined) continue;
    const reading = pool[w];
    if (reading) {
      headers[`${p}${w}-utilization`] = String(reading.utilization);
      headers[`${p}${w}-reset`] = String(Math.floor(reading.resetAt / 1000));
    } else {
      // No candidate has read this window yet. Leaving the serving account's
      // reading would restate the near-cap value this exists to hide.
      delete headers[`${p}${w}-utilization`];
      delete headers[`${p}${w}-reset`];
    }
  }
  for (const key of Object.keys(headers)) {
    if (key.startsWith(GRACE_HEADER_PREFIX)) delete headers[key];
  }
  if (headers[`${p}status`] === 'allowed_warning') headers[`${p}status`] = 'allowed';
}

/**
 * @param {unknown} config
 * @returns {boolean}
 */
export function shouldPoolQuotaHeaders(config) {
  return /** @type {{ poolQuotaHeaders?: unknown } | null | undefined} */ (config)?.poolQuotaHeaders === true;
}

/**
 * The client-header flags a reload copies off the disk config, each sampled
 * per request through the functions above.
 *
 * @param {unknown} diskConfig
 */
export function reloadedHeaderFlags(diskConfig) {
  return {
    stripOverageHeaders: shouldStripOverageHeaders(diskConfig),
    synthesizeQuotaHeaders: shouldSynthesizeQuotaHeaders(diskConfig),
    poolQuotaHeaders: shouldPoolQuotaHeaders(diskConfig),
  };
}

// Constant-time proxy-API-key comparison (both the HTTP gate and the CONNECT
// gate use it). Returns false on any type or length mismatch. Two keys of equal
// length are compared in constant time; a length mismatch returns at once, so
// the timing can reveal a key's length, never its content. A generated key
// (`tc-` and 32 characters, config.js) has a fixed, published length anyway;
// a key written by hand (an apiKey set by hand, a clientKeys entry) does not.
export function safeKeyEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

// True if a socket's remote address is loopback — the proxy-key gate exempts
// localhost on both the HTTP and CONNECT paths.
export function isLoopbackAddr(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

/**
 * Where a Grok Build on this machine reaches the proxy without a key, for the
 * dashboard's client-key panel, or null when there is no such address.
 *
 * Grok Build cannot present a client key (its `extra_headers` reach only some
 * of its requests), so it can only use the loopback exemption: a direct
 * connection from 127.0.0.1 or ::1. That needs the exemption on
 * (`trustLoopback`) and a listener that answers on loopback: the default
 * 127.0.0.1, ::1, or a wildcard bind. A proxy bound to one other address
 * (a LAN or Tailscale IP) answers no loopback connection at all.
 *
 * @param {Record<string, any>|undefined} proxyConfig
 * @param {string|null|undefined} bindHost  the address the listener bound
 * @param {number} port  the port the request arrived on, which is the listener's
 * @returns {string|null}
 */
export function grokLocalBase(proxyConfig, bindHost, port) {
  const origin = loopbackOrigin(proxyConfig, bindHost, port);
  return origin && `${origin}${CLIENTS.grok.suffix}`;
}

// Headers a forwarding proxy adds to name the caller it forwards for. Any of
// them on a loopback-sourced request says the socket's peer is a proxy on this
// host, not the caller.
const FORWARDED_HEADERS = ['x-forwarded-for', 'x-real-ip', 'forwarded'];

/** Whether the request carries a forwarding proxy's mark. */
export function isForwardedRequest(headers) {
  return FORWARDED_HEADERS.some(h => headers?.[h] != null && headers[h] !== '');
}

/**
 * Whether a key-less caller is admitted on the strength of its address alone.
 * All three gates — HTTP, CONNECT and the WebSocket upgrade — ask this one
 * question, so they cannot drift apart.
 *
 * The exemption is trying to answer "is this caller on this machine", and the
 * socket address stops answering that as soon as anything forwards. The
 * ordinary way this proxy is deployed on a public name is nginx or Caddy
 * terminating TLS in front of a listener bound to 127.0.0.1 — and then every
 * caller on the internet is loopback-sourced, the key gate never runs, and an
 * anonymous POST /v1/messages spends the fleet's quota (#324). The browser
 * checks that sit behind this one (Origin, Host) do not catch it: curl sends
 * neither, and the Host header is written by the operator's own reverse proxy,
 * so it reports the proxy's configuration rather than the request's provenance.
 *
 * Two answers, cheapest first:
 *   - A request carrying a forwarding header (X-Forwarded-For, X-Real-IP,
 *     Forwarded) is refused the exemption. Costs nothing to configure and fails
 *     closed on exactly the deployments that are exposed; a reverse proxy set
 *     up to send none of them is the case the setting below is for.
 *   - `proxy.trustLoopback: false` switches the exemption off outright. The CLI
 *     presents the proxy key on every call of its own, so a local install keeps
 *     working with it; documented as required behind a reverse proxy.
 */
export function loopbackExempt(headers, remoteAddress, proxyConfig) {
  if (proxyConfig?.trustLoopback === false) return false;
  if (!isLoopbackAddr(remoteAddress)) return false;
  return !isForwardedRequest(headers);
}

/**
 * Why the MCP endpoint refuses a request when the config holds no key at all,
 * or null when it may be served. With a key configured this is always null:
 * the key gate has already decided.
 *
 * Without one the key gate admits everybody, which is tolerable for forwarding
 * on a private network and is not for tools that remove accounts. So the
 * caller has to be on this machine, by the same test the loopback exemption
 * uses — a loopback peer, no forwarding header, and `trustLoopback` not
 * switched off. The Host check alone does not say that: it is there for
 * browsers, and on a non-loopback bind anything that is not a browser can
 * simply send `Host: localhost`. It is still asked, because a page rebound to
 * 127.0.0.1 does arrive from loopback.
 * @param {import('node:http').IncomingHttpHeaders} headers
 * @param {string|undefined} remoteAddress
 * @param {Record<string, any>|undefined} proxyConfig
 * @param {string|null} [boundHost]  the address the server bound, when it is not `proxyConfig.host`
 * @param {string} [endpoint]
 * @returns {string|null}
 */
export function keylessMcpRefusal(headers, remoteAddress, proxyConfig, boundHost = null, endpoint = 'the MCP endpoint') {
  if (!resolveClientAuth(proxyConfig, undefined).ok) return null;
  return localCallerRefusal(headers, remoteAddress, proxyConfig, boundHost,
    `request refused: with no proxy key configured ${endpoint} serves only this machine; set proxy.apiKey to reach it from elsewhere`);
}

/**
 * Why a caller is not on this machine, or null when it is: a loopback peer,
 * no forwarding header, `trustLoopback` not switched off, and a Host header
 * naming this proxy (a page rebound to 127.0.0.1 arrives from loopback too).
 * A key does not change the answer: it says who the caller is, not where.
 * @param {import('node:http').IncomingHttpHeaders} headers
 * @param {string|undefined} remoteAddress
 * @param {Record<string, any>|undefined} proxyConfig
 * @param {string|null} boundHost  the address the server bound, when it is not `proxyConfig.host`
 * @param {string} notLocal  the refusal for a caller that is not on this machine
 * @returns {string|null}
 */
export function localCallerRefusal(headers, remoteAddress, proxyConfig, boundHost, notLocal) {
  if (!loopbackExempt(headers, remoteAddress, proxyConfig)) return notLocal;
  // The address actually bound, when the caller knows it (TEAMCLAUDE_HOST can
  // differ from proxy.host — see createProxyServer's `bindHost`).
  if (!isLocalHostHeader(headers.host ?? headers[':authority'], boundHost || proxyConfig?.host)) {
    return 'request refused: the Host header does not name this proxy';
  }
  return null;
}

/**
 * Which identity a presented key authenticates as, checked against the shared
 * `proxy.apiKey` and every `proxy.clientKeys` entry ({ name, key }).
 *
 * Returns { ok, client }: ok=false → reject; `client` is the matching entry's
 * name (per-client usage is booked against it), or null for the shared key —
 * the shared key predates client identities and stays unattributed rather than
 * inventing one. With no keys configured at all the gate is open (unchanged
 * behavior), also unattributed.
 *
 * Client keys are checked first so a clientKeys entry that duplicates the
 * shared key still yields its name. Every candidate uses the constant-time
 * compare; the key count is operator-controlled and small, so scanning all of
 * them leaks nothing useful.
 */
// Config arrays already checked for shape, so the warnings below fire once per
// loaded list (a reload hands over a new array) rather than once per request.
const checkedClientKeys = new WeakSet();
// A clientKeys `scope`: absent (or "full") is every API route; "inference" is
// the data plane only. Any other value cannot be read as "full", so it is
// treated as "inference": a typo narrows a key, and the entry stays usable.
// Dropping it instead would empty the list, and an empty list admits everyone.
/** @param {unknown} scope */
function knownClientKeyScope(scope) {
  return scope === undefined || scope === 'full' || scope === 'inference';
}

/** @param {unknown} scope */
function inferenceOnlyScope(scope) {
  return scope !== undefined && scope !== 'full';
}

function usableClientKeys(clientKeys) {
  if (!checkedClientKeys.has(clientKeys)) {
    checkedClientKeys.add(clientKeys);
    const seen = new Set();
    for (const entry of clientKeys) {
      const name = typeof entry?.name === 'string' ? entry.name.trim() : '';
      if (!name || !entry?.key) {
        console.error('[TeamClaude] proxy.clientKeys: an entry without a name and a key is ignored (usage is attributed by name)');
      } else {
        if (!knownClientKeyScope(entry.scope)) {
          console.error(`[TeamClaude] proxy.clientKeys: "${name}" has an unrecognised scope and is treated as inference-only; use "inference", "full", or leave scope out`);
        }
        if (seen.has(name)) {
          console.error(`[TeamClaude] proxy.clientKeys: duplicate name "${name}" — its keys share one usage counter`);
        }
      }
      seen.add(name);
    }
  }
  return clientKeys.filter(e => typeof e?.name === 'string' && e.name.trim() && e.key);
}

/**
 * The identity a presented key authenticates as. `scope` is present only as
 * "inference", for a clientKeys entry whose scope is anything other than
 * absent or "full"; every other success has no scope field, so the result for
 * existing keys is unchanged.
 */
export function resolveClientAuth(proxyConfig, presented) {
  const shared = proxyConfig?.apiKey;
  const clientKeys = Array.isArray(proxyConfig?.clientKeys) ? usableClientKeys(proxyConfig.clientKeys) : [];
  if (!shared && clientKeys.length === 0) return { ok: true, client: null };
  for (const entry of clientKeys) {
    if (safeKeyEqual(presented, entry.key)) {
      if (inferenceOnlyScope(entry.scope)) return { ok: true, client: entry.name.trim(), scope: 'inference' };
      return { ok: true, client: entry.name.trim() };
    }
  }
  if (shared && safeKeyEqual(presented, shared)) return { ok: true, client: null };
  return { ok: false, client: null };
}

/**
 * Whether any proxy key is configured: the shared apiKey or a usable client
 * key. Without one, resolveClientAuth admits everybody and a match proves
 * nothing about the caller.
 * @param {Record<string, any>|undefined} proxyConfig
 */
function hasConfiguredKey(proxyConfig) {
  if (proxyConfig?.apiKey) return true;
  return Array.isArray(proxyConfig?.clientKeys) && usableClientKeys(proxyConfig.clientKeys).length > 0;
}

// Control-plane writes that change the config file, with the refusal a
// caller holding a client key (rather than the operator's proxy.apiKey) gets.
// See the check in createProxyServer for why a tenant may not reach these.
const CONNECT_CLIENT_KEY_REFUSAL = 'a client key cannot change the client settings of the machine the proxy runs on';
const CLIENT_KEY_REFUSED_PATHS = new Map([
  ['/teamclaude/dashboard-setting', 'a client key cannot change settings'],
  ['/teamclaude/threshold', 'a client key cannot change settings'],
  ['/teamclaude/probe-interval', 'a client key cannot change settings'],
  ['/teamclaude/instance-name', 'a client key cannot change settings'],
  ['/teamclaude/instance-address', 'a client key cannot change settings'],
  ['/teamclaude/openrouter-key', 'a client key cannot change settings'],
  ['/teamclaude/outside-spend-hide', 'a client key cannot change settings'],
  // The password answers with the proxy key, so setting it is handing that out.
  ['/teamclaude/dashboard-login', 'a client key cannot change settings'],
  ['/teamclaude/priority', 'a client key cannot change accounts'],
  ['/teamclaude/disable', 'a client key cannot change accounts'],
  ['/teamclaude/remove', 'a client key cannot change accounts'],
  // Spends a credit the operator cannot get back.
  ['/teamclaude/reset-credits/redeem', 'a client key cannot spend reset credits'],
  // A client key that could mint keys could hand out access the operator never
  // granted, and one that could revoke could lock the other clients out.
  ['/teamclaude/client-keys/create', 'a client key cannot manage client keys'],
  ['/teamclaude/client-keys/revoke', 'a client key cannot manage client keys'],
  // Show hands out another client's key, which would let one client spend as another.
  ['/teamclaude/client-keys/show', 'a client key cannot manage client keys'],
  // Every step of a dashboard sign-in, the read included: the status names the
  // account the tokens went to, and a code pasted into another caller's
  // sign-in would add an account all the same.
  ['/teamclaude/claude-login/start', 'a client key cannot add accounts'],
  ['/teamclaude/claude-login/finish', 'a client key cannot add accounts'],
  ['/teamclaude/claude-login/cancel', 'a client key cannot add accounts'],
  ['/teamclaude/login/start', 'a client key cannot sign accounts in'],
  ['/teamclaude/login/code', 'a client key cannot sign accounts in'],
  ['/teamclaude/login/status', 'a client key cannot sign accounts in'],
  ['/teamclaude/login/cancel', 'a client key cannot sign accounts in'],
  // Saving a provider's API key adds an account, like a sign-in.
  ['/teamclaude/providers/backend', 'a client key cannot sign accounts in'],
  // Registering or starting a coding agent runs a program on the operator's
  // machine. The reads are listed too: a run's status carries what the agent
  // printed, and preparing a command is the first half of adding it.
  ['/teamclaude/acp/prepare', 'a client key cannot manage coding agents'],
  ['/teamclaude/acp/confirm', 'a client key cannot manage coding agents'],
  ['/teamclaude/acp/remove', 'a client key cannot manage coding agents'],
  ['/teamclaude/acp/run', 'a client key cannot manage coding agents'],
  ['/teamclaude/acp/status', 'a client key cannot manage coding agents'],
  ['/teamclaude/acp/cancel', 'a client key cannot manage coding agents'],
  // Linking reaches other machines with their proxy keys, and `key` hands out
  // this one's: both are the operator's alone.
  ['/teamclaude/peer-links/test', 'a client key cannot manage linked instances'],
  ['/teamclaude/peer-links/add', 'a client key cannot manage linked instances'],
  ['/teamclaude/peer-links/remove', 'a client key cannot manage linked instances'],
  ['/teamclaude/peer-links/key', 'a client key cannot manage linked instances'],
  // The other machines' keys, for joining two groups of linked instances.
  ['/teamclaude/peer-links/peers', 'a client key cannot manage linked instances'],
  // Account sync decides where this install's tokens are copied to, so every
  // step is the operator's: a sign-in would send the next renewals to the
  // store of whoever approved it.
  ['/teamclaude/account-sync/code', 'a client key cannot manage account sync'],
  ['/teamclaude/account-sync/start', 'a client key cannot manage account sync'],
  ['/teamclaude/account-sync/status', 'a client key cannot manage account sync'],
  ['/teamclaude/account-sync/cancel', 'a client key cannot manage account sync'],
  ['/teamclaude/account-sync/sync', 'a client key cannot manage account sync'],
  ['/teamclaude/account-sync/sign-out', 'a client key cannot manage account sync'],
  ['/teamclaude/account-sync/mode', 'a client key cannot manage account sync'],
  // Not a config write, but it names a session and moves it: one tenant must
  // not be able to put another tenant's session on an account of its choosing.
  ['/teamclaude/session-pin', 'a client key cannot pin sessions'],
  // The store this machine keeps for your other ones holds every shared
  // account's tokens: only a proxy key, the one a linked instance holds, reads it.
  ['/teamclaude/sync-store', 'a client key cannot read the account store'],
  // The master and backups check one another here, and a backup copies the
  // whole store through it.
  ['/teamclaude/sync-cluster', 'a client key cannot read the account store'],
  // Writes the settings files of the user the proxy runs as.
  ['/teamclaude/clients/connect', CONNECT_CLIENT_KEY_REFUSAL],
  ['/teamclaude/account-cordon', 'a client key cannot change accounts'],
  // Not a config write, but it moves every conversation on the account.
  ['/teamclaude/account-release', 'a client key cannot release pins'],
  // Drain stops new traffic for the whole proxy, which is the operator's call.
  ['/teamclaude/drain', 'a client key cannot drain the proxy'],
  ['/teamclaude/undrain', 'a client key cannot drain the proxy'],
  // Starts a deploy on the host, and the GET names the host's files and log.
  ['/teamclaude/update', 'a client key cannot update the proxy'],
  ['/teamclaude/account-remove', 'a client key cannot remove accounts'],
  ['/teamclaude/session-advice/decline', 'a client key cannot decline session advice'],
  ['/teamclaude/resets/read', 'a client key cannot read resets'],
  ['/teamclaude/resets/redeem', 'a client key cannot spend resets'],
]);

// What an inference-scoped key is refused: every route under the control
// prefixes. The wildcard is what callerView reports for it.
const INFERENCE_REFUSED_PATHS = ['/teamclaude/*'];

/**
 * Whether a request was made on this machine: the socket's peer is loopback
 * and nothing forwarded it. Stricter than `loopbackExempt`, which is about
 * whether a key is needed: a caller with the proxy key on another machine is
 * the operator for everything else, and still must not start programs here.
 * @param {import('node:http').IncomingMessage} req
 */
function isLocalMachineRequest(req) {
  return isLoopbackAddr(req.socket?.remoteAddress) && !isForwardedRequest(req.headers);
}

// Whether a classified path belongs to the control plane, under either prefix.
// Both the 404 catch-all and the inference-scope refusal ask this of
// classificationPath(req.url), so an encoded spelling or the /teamrouter alias
// is judged the same way everywhere.
/** @param {string} path */
function isControlPath(path) {
  return path === '/teamclaude' || path.startsWith('/teamclaude/')
    || path === '/teamrouter' || path.startsWith('/teamrouter/');
}

/**
 * The caller of /teamclaude/status as the control plane sees it, so the
 * dashboard can hide the controls this key would be refused instead of letting
 * the operator find out by clicking. `refused` is read from the refusal map
 * above, so the page and the gate cannot disagree. A key-less loopback caller
 * and the shared proxy.apiKey are the operator; only a client key is refused.
 *
 * An inference-scoped key is refused every control route, so its `refused` is
 * the one wildcard entry for the whole /teamclaude/ prefix rather than a list
 * that could fall behind the routes.
 *
 * @param {string|null|undefined} client  the client-key name, or null
 * @param {string|null|undefined} [scope]  the key's scope from resolveClientAuth
 * @returns {{ kind: 'operator'|'client', client: string|null, scope?: 'inference', refused: string[] }}
 */
export function callerView(client, scope) {
  if (!client) return { kind: 'operator', client: null, refused: [] };
  if (scope === 'inference') return { kind: 'client', client, scope, refused: [...INFERENCE_REFUSED_PATHS] };
  return { kind: 'client', client, refused: [...CLIENT_KEY_REFUSED_PATHS.keys()] };
}

/**
 * What this instance is called, for /teamclaude/status: the name in use, the
 * host name it falls back to, whether `instanceName` is what set it, and the
 * address set for it (`instanceAddress`, '' when none is).
 *
 * @param {Record<string, any>} config
 * @returns {{ name: string, host: string, custom: boolean, address: string }}
 */
export function instanceView(config) {
  const name = instanceName(config);
  const host = hostInstanceName();
  return { name, host, custom: typeof config.instanceName === 'string' && config.instanceName.trim() === name, address: instanceAddress(config) };
}

/**
 * @param {any} accountManager
 * @param {any} config
 * @param {any} [hooks]
 * @param {any} [sx]
 * @param {any} [clientUsage]
 * @param {any} [dimensionUsage]
 * @param {{ bindHost?: string|null, drain?: import('./drain.js').DrainState|null }} [opts]  `bindHost`: the address the caller
 *   binds, when it is not `config.proxy.host` (TEAMCLAUDE_HOST overrides it). The
 *   DNS-rebinding Host check accepts that address as naming this machine; given
 *   only the config value, a server bound off-box through the env var refused a
 *   key-less caller naming the very address it listens on (#423). `drain`: the drain state the caller
 *   also holds (drain.js), so a graceful shutdown waits on the same count the listener keeps.
 */
export function createProxyServer(accountManager, config, hooks = {}, sx = null, clientUsage = null, dimensionUsage = null, { bindHost = null, drain: sharedDrain = null } = {}) {
  const boundHost = () => bindHost || config.proxy?.host;
  const drain = sharedDrain ?? createDrainState();
  // A server built without hooks.getRunning, as the tests do, says what it can.
  const createdAt = new Date().toISOString();
  const runningView = () => hooks.getRunning?.() ?? { version: 'unknown', revision: null, startedAt: createdAt };
  const upstream = config.upstream || 'https://api.anthropic.com';
  const holdMs = (config.holdSeconds || 0) * 1000;
  const peerDirectory = createPeerDirectory();
  // What each linked machine last said to the Insights page, so reading the
  // fleet does not wait on a machine that is slow or off (fleet-insights.js).
  const fleetInsightsCache = new FleetCache();
  const openRouter = createOpenRouterReader(hooks.openRouterFetch ? { fetchImpl: hooks.openRouterFetch } : {});
  // Two clicks in quick succession must not both read a settings file before
  // either writes it.
  const connectQueue = serialQueue();
  const dashboardLogin = createDashboardLogin();

  /**
   * Save the entries a mesh join found for this machine, then reload so the
   * relay reaches them at once. Per entry, null when it was saved, or why
   * not: an entry the add refuses (a name taken in the meantime, say) is left
   * out without failing the rest.
   * @param {{ name: string, url: string, apiKey: string }[]} entries
   * @returns {Promise<(string | null)[]>}
   */
  async function savePeersFromMesh(entries) {
    /** @type {(string | null)[]} */ let out = [];
    try {
      await atomicConfigUpdate((/** @type {Record<string, any>} */ c) => {
        out = entries.map((e) => {
          try { addPeer(c, e); return null; } catch (err) {
            if (!(err instanceof ConfigOpError)) throw err;
            return err.message;
          }
        });
      });
    } catch (err) {
      console.error('[TeamClaude] Saving the linked instances a join found failed:', /** @type {Error} */ (err).message);
      return entries.map(() => 'could not save it to the config file; see the proxy log');
    }
    if (out.some(o => o === null)) {
      try {
        await hooks.reload?.();
      } catch (err) {
        console.error('[TeamClaude] Reload after linking the instances a join found failed:', /** @type {Error} */ (err).message);
        return out.map(o => o ?? 'saved to the config file, but the reload failed; see the proxy log');
      }
    }
    return out;
  }

  // The log directory is made up front and synchronously, so a path that
  // cannot be a directory (a file sitting there, no permission) is reported
  // ONCE here and logging is switched off — instead of the server looking
  // healthy while every request discovers the failure on its own. Never fatal:
  // a broken log directory is no reason to refuse traffic. 0700 because the
  // files hold full prompts and responses; an existing directory keeps its mode.
  let logDir = config.logDir || null;
  if (logDir) {
    try {
      mkdirSync(logDir, { recursive: true, mode: 0o700 });
    } catch (err) {
      console.error(`[TeamClaude] Request logging disabled: cannot create logDir ${logDir}: ${err.message}`);
      logDir = null;
    }
  }

  const requestHandler = async (req, res) => {
    try {
      // The control plane answers to its new name as well (issue #72): a URL
      // under /teamrouter/ is rewritten to /teamclaude/ once, here, so every
      // route below keeps matching the one spelling it always has. Only the
      // proxy's own prefix is touched; nothing forwarded upstream starts with it.
      const legacyUrl = legacyControlUrl(req.url);
      if (legacyUrl) req.url = legacyUrl;

      // Dashboard page — served BEFORE the auth gate on purpose. The page is a
      // static asset containing no data: everything it shows comes from
      // /teamclaude/status, which stays behind the gate and is fetched by the
      // page's own script with the key. A browser address bar cannot send
      // x-api-key, so gating the asset would just 401 every remote browser
      // without protecting anything.
      if (req.method === 'GET' && req.url === '/teamclaude/dashboard') {
        // The page keeps the proxy key in localStorage; the policy is what
        // stops any script but its own from ever running next to it.
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': dashboardCsp(),
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(renderDashboardHtml());
        return;
      }

      // Password sign-in for the dashboard (dashboard-login.js), before the key
      // gate since it is how a browser without the key gets it. `methods` tells
      // the page whether to show the username and password fields.
      const loginHostOk = () => loginHostAllowed(req.headers.host, { boundHost: boundHost(), instanceAddress: instanceAddress(config) });
      if (req.method === 'GET' && req.url === '/teamclaude/auth/methods') {
        const available = passwordLoginAvailable(config.proxy);
        const hostOk = loginHostOk();
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        // `hostRefused` lets the page say why there is no password form here.
        res.end(JSON.stringify({ password: available && hostOk, ...(available && !hostOk ? { hostRefused: true } : {}) }));
        return;
      }
      if (req.method === 'POST' && req.url === '/teamclaude/auth/login') {
        const reply = (/** @type {number} */ status, /** @type {any} */ body, /** @type {Record<string, string>} */ headers = {}) => {
          res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
          res.end(JSON.stringify(body));
        };
        if (!loginHostOk()) {
          reply(403, { ok: false, error: 'password sign-in works only at this proxy\'s own address: its IP address, or the Instance address set on its Settings page' });
          return;
        }
        // Only the dashboard's own page may ask. Another site cannot read the
        // reply anyway, but it could still spend this address's guesses.
        if (!isSameOriginControlRequest(req, { keyed: true })) {
          reply(403, { ok: false, error: 'cross-origin request refused' });
          return;
        }
        const body = await readControlJson(req, res);
        if (!body) return;
        // The socket's address, never X-Forwarded-For: a header the caller
        // writes would give it a fresh count with every new value.
        const addr = req.socket.remoteAddress || 'unknown';
        const out = await dashboardLogin.attempt(config.proxy, addr, body);
        if (out.key) {
          console.log(`[TeamClaude] Dashboard signed in with the password from ${safeLine(addr, 64)}`);
          reply(200, { ok: true, key: out.key });
        } else if (out.reason === 'unavailable') {
          reply(404, { ok: false, error: 'password sign-in is not set up on this proxy' });
        } else if (out.reason === 'wrong') {
          console.log(`[TeamClaude] Dashboard password sign-in refused from ${safeLine(addr, 64)}`);
          reply(401, { ok: false, error: 'wrong username or password' });
        } else {
          const wait = out.retryAfterSec ?? 1;
          reply(429, { ok: false, error: out.reason === 'locked' ? `too many wrong tries; wait ${wait} s` : 'busy; try again', retryAfterSec: wait }, { 'Retry-After': String(wait) });
        }
        return;
      }

      // Auth check — skip for localhost connections. `config.proxy` is read per
      // request (not captured at creation) so a reload that edits clientKeys
      // applies to a running server, matching how eventLogging/blockedModels
      // are read live further down the pipeline.
      const clientKey = req.headers['x-api-key'];
      const isLocal = loopbackExempt(req.headers, req.socket.remoteAddress, config.proxy);
      const auth = resolveClientAuth(config.proxy, clientKey);
      if (!auth.ok && !isLocal) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          type: 'error',
          error: { type: 'authentication_error', message: 'Invalid proxy API key' },
        }));
        return;
      }
      // Client identity for per-client usage. A loopback caller that presented
      // a valid client key is attributed like any other; loopback without one
      // passed only via the exemption and stays unattributed.
      req.tcClient = auth.ok ? auth.client : null;

      // Control-plane mutations are refused when the request was issued by a web
      // page. The gate above exempts loopback from the API key, so without this
      // any site the operator happens to visit can POST here cross-origin: a
      // `fetch(..., {mode:'no-cors', body})` with a text/plain content type is a
      // CORS "simple request", so no preflight is sent and the request lands.
      // The page cannot read the reply, but the side effect is the point —
      // forcing the whole fleet onto one named account is a targeted quota
      // drain, and reload is reachable the same way.
      //
      // Origin (and Sec-Fetch-Site) are set by the browser and cannot be
      // forged from page JavaScript, while curl and the CLI send neither — so
      // this costs legitimate callers nothing. Deliberately not a content-type
      // requirement, which would also close the hole but would break the
      // documented `curl -X POST .../teamclaude/reload` that sends no body.
      // `keyed`: a configured key was presented and matched. resolveClientAuth
      // also answers ok when no key is configured at all, which proves nothing.
      const keyed = auth.ok && hasConfiguredKey(config.proxy);
      const crossOrigin = !isSameOriginControlRequest(req, { keyed, allowExact: !hasConfiguredKey(config.proxy), boundHost: boundHost() });
      if (crossOrigin && req.method === 'POST' && (req.url || '').startsWith('/teamclaude/')) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: false,
          error: 'cross-origin request refused: the control plane is not reachable from a web page',
        }));
        return;
      }

      // An inference-scoped client key (proxy.clientKeys[].scope) is one of the
      // operator's own agents or machines that should reach the model API and
      // nothing else, so every control route is refused to it, before anything
      // runs. Classified like the 404 catch-all below, so an encoded spelling or
      // the /teamrouter alias is refused too. The dashboard page is served above
      // the gate, and the data plane is not a control route, so both stay open.
      if (auth.scope === 'inference' && isControlPath(classificationPath(req.url || ''))) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'a client key scoped to inference cannot reach the control plane' }));
        return;
      }

      // A client key (proxy.clientKeys) names a tenant of the proxy, not its
      // operator: it may spend quota under its own name, read status and nudge
      // the running fleet (switch, reload — runtime-only and older than client
      // keys), but not rewrite what the config file says. The switch threshold
      // is a SETTING governing every account, and one tenant must not be able
      // to retire the whole fleet for the others; the account controls decide
      // which accounts rotation may reach at all. The shared proxy.apiKey and
      // the key-exempt loopback caller are the operator and stay allowed.
      // Refused here, before the body is read, so a request that will not be
      // honoured is never parsed.
      const clientKeyRefusal = req.method === 'POST' ? CLIENT_KEY_REFUSED_PATHS.get(req.url || '') : undefined;
      if (req.tcClient && clientKeyRefusal) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: clientKeyRefusal }));
        return;
      }

      // Forward-proxy request (HTTP_PROXY): an absolute-form URL is a tool
      // proxying plain HTTP to some host. Account logic is only for hosts we
      // manage (the Anthropic upstream, which is HTTPS-only and never arrives
      // this way); forward anything else transparently instead of hijacking it.
      // Dispatched BEFORE the loopback-only checks below: a page cannot make a
      // browser emit an absolute-form request line, the relay injects no fleet
      // credential, and its Host header names the TARGET, not this proxy.
      if (/^https?:\/\//i.test(req.url || '')) { relayHttpForward(req, res, shouldStripOverageHeaders(config), config.proxy); return; }

      // A request admitted ONLY by the loopback exemption — no valid key — is
      // held to two more conditions. Both target the same actor: a web page in
      // the operator's browser, whose requests are loopback-sourced too. A
      // caller that presented a valid key has proven itself and skips both.
      if (!auth.ok) {
        // Cross-origin, for every method and path this time. The control-plane
        // gate above covers its mutations, but the same no-cors trick reaches
        // POST /v1/messages, where the proxy injects a fleet credential (a quota
        // drain, with prompt content booked to the operator), and a GET of
        // /teamclaude/status is unreadable to the page only for as long as no
        // CORS header ever leaks. Same browser-set headers, same zero cost to
        // curl, the CLI and Node clients, which send neither.
        if (crossOrigin) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            type: 'error',
            error: { type: 'permission_error', message: 'cross-origin request refused: a web page cannot use the proxy without a key' },
          }));
          return;
        }
        // DNS rebinding. A page at attacker.example whose name flips to
        // 127.0.0.1 sends requests that are loopback-sourced AND same-origin as
        // far as the browser can tell, and it can read the answers. What it
        // cannot forge is the Host header, which the browser derives from its
        // own URL bar — so a key-less loopback request must name this machine.
        if (!isLocalHostHeader(req.headers.host ?? req.headers[':authority'], boundHost())) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            type: 'error',
            error: { type: 'permission_error', message: 'request refused: the Host header does not name this proxy' },
          }));
          return;
        }
      }

      // Linked instances (peers.js): the list, and the relay to one of them.
      // Operator only: the relay presents the peer's own proxy key, and a
      // client key is a tenant of this proxy, not of the operator's others.
      // Below the gates above, so a relayed write passed the same
      // cross-origin and DNS-rebinding checks a local one does.
      const peerRoute = req.url === '/teamclaude/peers' ? null : parsePeerUrl(req.url || '');
      if (peerRoute || (req.method === 'GET' && req.url === '/teamclaude/peers')) {
        if (req.tcClient) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'a client key cannot reach linked instances' }));
          return;
        }
        if (peerRoute) { await relayToPeer(req, res, config, peerRoute); return; }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ self: { name: instanceName(config) }, peers: peerDirectory.list(config) }));
        return;
      }

      // Managing the links themselves, for the dashboard's Linked instances
      // card: what this machine can offer another (the GET), trying an address
      // and key before saving them (test), adding and removing an entry of
      // `peers`, and handing out this machine's own proxy key so another one
      // can be linked to it. Operator only, like the relay: the client-key
      // refusal above covers the POSTs, and the GET is refused here. Not under
      // /teamclaude/peers/, where every name is a relay target.
      if (req.method === 'GET' && req.url === '/teamclaude/peer-links') {
        if (req.tcClient) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'a client key cannot manage linked instances' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ self: selfLinkInfo(config, boundHost(), req.socket.localPort || 0), peers: peerDirectory.list(config) }));
        return;
      }

      // This machine's proxy.apiKey, to paste into another machine's dashboard.
      // No more than the operator holds already: the key is in the config file,
      // and a caller off this machine got here by presenting it.
      if (req.method === 'POST' && req.url === '/teamclaude/peer-links/key') {
        const key = config.proxy?.apiKey;
        if (!key) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'this proxy has no proxy.apiKey, so no other machine can be linked to it' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, key }));
        return;
      }

      // What this machine lists under `peers`, keys included, so a machine
      // just linked to this one can link itself to them too (peers.js
      // joinPeerMesh). No more than the operator holds already: the relay
      // reaches each of them with these keys for any caller with this one's.
      if (req.method === 'POST' && req.url === '/teamclaude/peer-links/peers') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, peers: configuredPeers(config) }));
        return;
      }

      // `{"url","apiKey"}`: whether that instance answers to that key, and
      // whether it can be linked back. Nothing is written.
      if (req.method === 'POST' && req.url === '/teamclaude/peer-links/test') {
        const body = await readControlJson(req, res);
        if (!body) return;
        let url;
        try {
          url = peerAddress(body.url);
          if (typeof body.apiKey !== 'string' || !body.apiKey.trim()) throw new ConfigOpError('enter the other machine\'s proxy key (its proxy.apiKey)');
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: /** @type {Error} */ (err).message }));
          return;
        }
        const out = await testPeerLink({ name: 'test', url, apiKey: body.apiKey.trim() });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, url, ...out }));
        return;
      }

      // `add` {"name","url","apiKey","linkBack"?: {"name","url"}} and `remove`
      // {"name"}. Written under the config lock and reloaded, as the client
      // keys are, since the relay reads `peers` off the running config.
      // `linkBack` then asks the new instance to list this machine as well,
      // under that name and address and with this machine's own proxy key, so
      // one form links both ways. Once it has, the two groups become one:
      // every instance either machine lists is linked with the other side
      // (joinPeerMesh), unless the body says `"mesh": false`.
      if (req.method === 'POST' && (req.url === '/teamclaude/peer-links/add' || req.url === '/teamclaude/peer-links/remove')) {
        const isAdd = req.url === '/teamclaude/peer-links/add';
        const startedAt = Date.now();
        if (!hooks.reload) {
          res.writeHead(501, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'linked instance changes not supported' }));
          return;
        }
        const body = await readControlJson(req, res);
        if (!body) return;
        const refuse = (/** @type {string} */ error) => {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error }));
        };
        // The link back is checked before anything is written, so a form that
        // cannot be carried out in full leaves the file as it was.
        /** @type {{ name: string, url: string } | null} */ let back = null;
        if (isAdd && body.linkBack) {
          if (!config.proxy?.apiKey) return refuse('this machine has no proxy.apiKey for the other one to use, so it cannot be linked back');
          try {
            back = addPeer({}, { ...body.linkBack, apiKey: config.proxy.apiKey });
          } catch (err) {
            if (!(err instanceof ConfigOpError)) throw err;
            return refuse('this machine, as the other one should list it: ' + err.message);
          }
        }
        /** @type {any} */ let result;
        try {
          await atomicConfigUpdate((/** @type {Record<string, any>} */ c) => {
            result = isAdd ? addPeer(c, body) : removePeer(c, body.name);
          });
        } catch (err) {
          if (err instanceof ConfigOpError) return refuse(err.message);
          console.error('[TeamClaude] Linked instance change failed:', /** @type {Error} */ (err).message);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'linked instance change failed; see the proxy log' }));
          return;
        }
        try {
          await hooks.reload();
        } catch (err) {
          console.error('[TeamClaude] Reload after a linked instance change failed:', /** @type {Error} */ (err).message);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'saved to the config file, but the reload failed; see the proxy log' }));
          return;
        }
        // The name and address only: the key never reaches the log.
        console.log(`[TeamClaude] ${isAdd ? `Linked instance "${safeLine(result.name, 80)}" at ${safeLine(result.url, 200)}` : `Removed linked instance "${safeLine(result.name, 80)}"`} (control endpoint)`);
        const joined = { name: result.name, url: result.url, apiKey: String(body.apiKey).trim() };
        const linkBack = back ? await askPeerToLinkBack(joined, { ...back, apiKey: config.proxy.apiKey }) : null;
        const mesh = back && linkBack?.ok && body.mesh !== false
          ? await joinPeerMesh({
            self: { ...back, apiKey: config.proxy.apiKey },
            ownPeers: configuredPeers(config),
            joined,
            addLocal: (entries) => savePeersFromMesh(entries),
            startedAt,
          }).catch((err) => {
            console.error('[TeamClaude] Linking the other linked instances failed:', /** @type {Error} */ (err).message);
            return { linked: [], skipped: [{ from: back.name || 'this machine', to: '*', error: 'failed; see the proxy log' }] };
          })
          : null;
        if (mesh?.linked.length) {
          console.log(`[TeamClaude] Also linked: ${mesh.linked.map(l => `${safeLine(l.from, 80)} -> ${safeLine(l.to, 80)}`).join(', ')} (control endpoint)`);
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, ...result, ...(linkBack ? { linkBack } : {}), ...(mesh ? { mesh } : {}) }));
        return;
      }

      // Account sync through callback.net (web-account-sync.js), for the
      // dashboard's Account sync card: the GET says whether this install is
      // signed in and as whom; `start` begins a sign-in and answers with the
      // link to approve, `status` {"id"} says how it went, `cancel` {"id"}
      // stops waiting, `sync` runs a pass now and `sign-out` ends the session.
      // Operator only, like the linked instances: the POSTs are in the
      // client-key refusal list above, and the GET is refused here. A linked
      // instance reaches these through the relay, which is how one dashboard
      // sets up every machine.
      if (req.method === 'GET' && req.url === '/teamclaude/account-sync') {
        if (req.tcClient) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'a client key cannot manage account sync' }));
          return;
        }
        if (!hooks.accountSync) {
          res.writeHead(501, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'account sync is not supported by this server' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, ...await hooks.accountSync.view() }));
        return;
      }
      if (req.method === 'POST' && /^\/teamclaude\/account-sync\/(start|code|status|cancel|sync|sign-out|mode)$/.test(req.url || '')) {
        const sync = hooks.accountSync;
        if (!sync) {
          res.writeHead(501, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'account sync is not supported by this server' }));
          return;
        }
        const step = (req.url || '').slice('/teamclaude/account-sync/'.length);
        const body = await readControlJson(req, res);
        if (!body) return;
        const reply = (/** @type {number} */ code, /** @type {Record<string, any>} */ payload) => {
          res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify(payload));
        };
        try {
          if (step === 'start') return reply(200, { ok: true, ...await sync.start() });
          if (step === 'sync') return reply(200, { ok: true, result: await sync.syncNow() });
          if (step === 'sign-out') return reply(200, { ok: true, ...await sync.signOut() });
          // {"mode": "host" | "follow" | "off", "peer"?}: the store of your own
          // instances (instance-sync.js) instead of callback.net.
          if (step === 'mode') return reply(200, { ok: true, ...await sync.changeMode(body) });
          if (typeof body.id !== 'string' || !body.id) return reply(400, { ok: false, error: 'missing "id"' });
          if (step === 'code') {
            sync.submit(body.id, body.code);
            return reply(200, { ok: true });
          }
          if (step === 'status') return reply(200, { ok: true, ...sync.status(body.id) });
          // The state after it, so the page can tell a sign-in that was
          // already approved (and went through) from one that stopped.
          const cancelled = sync.cancel(body.id);
          return reply(200, { ok: true, cancelled, state: sync.status(body.id).state });
        } catch (err) {
          if (err instanceof AccountSyncError) return reply(400, { ok: false, error: err.message });
          // callback-auth.js strips what callback.net says before it gets
          // here, and instance-sync.js what a linked instance says, so the
          // reason can go to the page as well as the log.
          const why = safeLine(String(/** @type {Error} */ (err)?.message || err), 160);
          console.error(`[TeamClaude] Account sync (${step}) failed: ${why}`);
          return reply(502, { ok: false, error: `${sync.storeName?.() || 'callback.net'}: ${why}` });
        }
      }

      // The account store this machine keeps for your other instances
      // (accountSync.mode "host", sync-store.js): {"method","path","params",
      // "envelope"} is one call of the store's API, which a follower's sync
      // makes through its peers entry (instance-sync.js). Answered only while
      // this machine keeps the store, and only to a proxy key: the client-key
      // refusal above covers it, and the relay never forwards it (peers.js).
      if (req.method === 'POST' && req.url === '/teamclaude/sync-store') {
        const reply = (/** @type {number} */ code, /** @type {Record<string, any>} */ payload) => {
          res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify(payload));
        };
        // Checked here, not left to the gate above: that gate admits every
        // caller when no key is configured, and a loopback one without a key.
        // The store hands out every shared account's tokens, so it answers
        // only a caller that presented this machine's own proxy key.
        const shared = config.proxy?.apiKey;
        if (!shared || !safeKeyEqual(req.headers['x-api-key'], shared)) {
          return reply(401, { ok: false, error: shared ? 'the account store answers only to this machine\'s proxy key' : 'this machine has no proxy key (proxy.apiKey), so its account store is closed' });
        }
        const store = hooks.syncStore?.() || null;
        // With a master and backups, a member that is not the master right
        // now refuses the same way: a caller that still takes it for the
        // master holds its renewal back until it finds the one that is.
        if (!store) return reply(404, { ok: false, token: 'error_not_host', error: 'this instance does not keep the accounts for your other machines' });
        const body = await readControlJson(req, res);
        if (!body) return;
        if (typeof body.method !== 'string' || typeof body.path !== 'string') return reply(400, { ok: false, token: 'error_bad_request', error: 'missing "method" or "path"' });
        try {
          const result = await store.call(body.method, body.path, body.params ?? null, { envelope: body.envelope === true });
          return reply(200, { ok: true, result });
        } catch (err) {
          if (err instanceof SyncStoreError) {
            const code = err.token === 'error_not_found' ? 404 : err.token === 'error_bad_request' ? 400 : 409;
            return reply(code, { ok: false, token: err.token, error: err.message });
          }
          console.error(`[TeamClaude] Account store call failed: ${safeLine(String(/** @type {Error} */ (err)?.message || err), 160)}`);
          return reply(500, { ok: false, error: 'the account store failed; see the proxy log on that machine' });
        }
      }

      // The master and backups of the account store (accountSync.mode
      // "cluster", sync-cluster.js): {"op":"status"} is the check every
      // member makes of every other, {"op":"snapshot"} hands over this
      // machine's copy of the store. Like the store itself, only to this
      // machine's proxy key, and never through the relay (peers.js).
      if (req.method === 'POST' && req.url === '/teamclaude/sync-cluster') {
        const reply = (/** @type {number} */ code, /** @type {Record<string, any>} */ payload) => {
          res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify(payload));
        };
        const shared = config.proxy?.apiKey;
        if (!shared || !safeKeyEqual(req.headers['x-api-key'], shared)) {
          return reply(401, { ok: false, error: shared ? 'the account store answers only to this machine\'s proxy key' : 'this machine has no proxy key (proxy.apiKey), so its account store is closed' });
        }
        const cluster = hooks.syncCluster;
        if (!cluster) return reply(404, { ok: false, error: 'this server has no master and backups' });
        const body = await readControlJson(req, res);
        if (!body) return;
        try {
          if (body.op === 'status') return reply(200, { ok: true, ...cluster.status() });
          if (body.op === 'snapshot') {
            const store = await cluster.snapshot();
            if (!store) return reply(404, { ok: false, error: 'this machine is not one of the master and backups' });
            return reply(200, { ok: true, store });
          }
          return reply(400, { ok: false, error: '"op" must be status or snapshot' });
        } catch (err) {
          console.error(`[TeamClaude] Account store check failed: ${safeLine(String(/** @type {Error} */ (err)?.message || err), 160)}`);
          return reply(500, { ok: false, error: 'the account store failed; see the proxy log on that machine' });
        }
      }

      // Status endpoint
      if (req.method === 'GET' && req.url === '/teamclaude/status') {
        const status = accountManager.getStatus({ sessionDetail: config.proxy?.sessionDetail !== false });
        // The reset-credit policy's view of each account, beside the row the
        // manager built for it. Rows are built from `accountManager.accounts`
        // in order within this same tick, so the two line up by position; a
        // server built without the hook (every test that is not about
        // redemption) leaves the rows as they were.
        if (hooks.describeAutoRedeem) {
          status.accounts.forEach((/** @type {Record<string, any>} */ row, /** @type {number} */ i) => {
            row.autoRedeem = hooks.describeAutoRedeem(accountManager.accounts[i]) ?? null;
          });
        }
        const extra = hooks.getStatusExtra?.() || {};
        res.writeHead(200, { 'Content-Type': 'application/json' });
        // Counters only: how full the upstream admission gate is (see
        // upstream-fetch.js), never which origins or requests.
        // `clientKeys` names the configured keys, never the keys themselves: the
        // Clients page lists a key that has not been used yet, which the usage
        // table cannot, since it only holds names that spent something.
        res.end(JSON.stringify({ ...extra, ...status, clientKeys: clientKeyNames(config.proxy), caller: callerView(req.tcClient, auth.scope), upstreamPool: upstreamPoolStatus(), drain: drain.status(),
          // The share at or below which the "outside" read-out leaves a window
          // out (outside-spend.js). A display setting, so a client key reads it too.
          outsideSpendHidePercent: outsideSpendHidePercent(config),
          traffic: accountManager.traffic?.read(),
          lastWarning: accountManager.events?.lastWarning,
          // The dashboard's instance picker. Names and addresses only, never
          // the keys, and only for the operator, who is the one who may use them.
          // `instance` is what the picker calls this machine and what the
          // Settings page's Instance name row shows: `custom` when
          // instanceName set it, and the host name it falls back to.
          // `dashboardLogin` is the password sign-in's username, or null.
          ...(req.tcClient ? {} : {
            dashboardSettings: {
              configPath: getConfigPath(), statePath: getStatePath(),
              mcp: ['read', 'full'].includes(config.proxy?.mcp) ? config.proxy.mcp : 'off',
              rules: (Array.isArray(config.routes) ? config.routes : []).map((/** @type {Record<string, any>} */ { name, accounts, match }) => ({ name, accounts, match })),
            },
            peers: peerDirectory.list(config), instance: instanceView(config), dashboardLogin: configuredLogin(config.proxy)?.username ?? null }) }, null, 2));
        return;
      }

      // The account event log behind the dashboard's Logs page (event-log.js).
      // Readable by anyone who may read /status — client keys included — which
      // is why entries carry account names, never emails or tokens.
      // `?after=<id>` returns only what is newer, so the page polls cheaply.
      if (req.method === 'GET' && /^\/teamclaude\/logs(\?|$)/.test(req.url || '')) {
        const page = accountManager.events?.since(logsAfter(req.url)) ?? { events: [], lastId: 0, capacity: 0 };
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(page));
        return;
      }

      // The usage history behind the dashboard's Insights page (usage-history.js),
      // summed for one `?range=` (24h, 7d, 30d, 90d or all). Same gate as /status
      // and /logs, client keys included, and the same naming: accounts by their
      // configured name, never an email or a token. `?scope=all` adds every
      // linked instance's own (fleet-insights.js); that one is operator only,
      // like the relay, since it reads the other machines with their keys.
      // `?imported=1` counts the history imported from T3 Code (usage-import.js),
      // which is otherwise only reported beside the figures, and
      // `?importedBefore=` takes only what is older than that, for another
      // machine summing this one with its own.
      if (req.method === 'GET' && /^\/teamclaude\/insights(\?|$)/.test(req.url || '')) {
        const history = accountManager.usageHistory;
        const imported = insightsImported(req.url);
        const usageImport = await hooks.getUsageImport?.();
        const range = insightsRange(req.url);
        /** @param {number|null} before */
        const read = before => history.insights(range, {
          imported: usageImport?.toHistory(before == null ? history.coversFrom : Math.min(before, history.coversFrom ?? before)), include: imported,
        });
        if (!history) {
          res.writeHead(501, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'insights not supported' }));
          return;
        }
        if (insightsScope(req.url) === 'all') {
          if (req.tcClient) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'a client key cannot reach linked instances' }));
            return;
          }
          const fleet = await fleetInsights({ range, local: read, coversFrom: history.coversFrom, imported, selfName: instanceName(config), peers: configuredPeers(config), cache: fleetInsightsCache });
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify(fleet));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(read(insightsImportedBefore(req.url))));
        return;
      }

      if (req.method === 'GET' && req.url === '/teamclaude/openrouter') {
        if (req.tcClient) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'a client key cannot read the OpenRouter account' }));
          return;
        }
        const stats = await openRouter.read(config.openRouter?.managementKey);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(stats));
        return;
      }

      // Tier-weighted fleet quota for lightweight consumers such as a shell or
      // Claude Code status line. Unlike /teamclaude/status this omits routing,
      // usage counters and server diagnostics, and never reaches upstream.
      if (req.method === 'GET' && req.url === '/teamclaude/quota') {
        const extra = hooks.getQuotaExtra?.() || {};
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ...accountManager.getQuotaSummary(), ...extra }, null, 2));
        return;
      }

      // Linked machines' probes read this instead of the usage endpoint
      // (usage-share.js). A client key is refused: the reply names every
      // account's ids.
      if (req.method === 'GET' && req.url === '/teamclaude/usage-readings') {
        if (req.tcClient) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'a client key cannot read the usage readings' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ readings: hooks.sharedUsageReadings?.() ?? [] }));
        return;
      }

      // Session move advice for ONE session (?session=<x-claude-code-session-id>):
      // its account, the conversation a move would re-read, and whether to move.
      // A read, so the POST-only refusal map above does not cover it; it names a
      // session's account and context size, which a client key may not see.
      if (req.method === 'GET' && (req.url === '/teamclaude/session-advice' || req.url?.startsWith('/teamclaude/session-advice?'))) {
        if (req.tcClient) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'a client key cannot read session advice' }));
          return;
        }
        const session = new URL(req.url, 'http://localhost').searchParams.get('session');
        if (session == null || !SESSION_ID_SHAPE.test(session)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'missing or malformed "session"' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ session, ...accountManager.sessionAdvice(session) }, null, 2));
        return;
      }

      // Decline the advice for one session: hold it for cooldownMinutes, as a
      // move does. Body: {"sessionId": "<id>"}. With the feature off nothing is
      // recorded and the answer says so.
      if (req.method === 'POST' && req.url === '/teamclaude/session-advice/decline') {
        let sessionId;
        try {
          sessionId = JSON.parse((await readControlBody(req)) || '{}')?.sessionId;
        } catch (/** @type {any} */ err) {
          const tooLarge = err.message === 'body too large';
          res.writeHead(tooLarge ? 413 : 400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: tooLarge ? 'request body too large' : 'invalid request body' }));
          return;
        }
        if (typeof sessionId !== 'string' || !SESSION_ID_SHAPE.test(sessionId)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'missing or malformed "sessionId"' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, recorded: accountManager.noteAdviceCooldown(sessionId) }));
        return;
      }

      // Reload endpoint — re-sync accounts from config without a restart. This
      // is the headless equivalent of pressing 'R' in the TUI. Local control
      // only (no upstream calls); the auth gate above already applies.
      if (req.method === 'POST' && req.url === '/teamclaude/reload') {
        if (!hooks.reload) {
          res.writeHead(501, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'reload not supported' }));
          return;
        }
        try {
          const { added = 0, removed = 0 } = await hooks.reload() || {};
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, added, removed }));
        } catch (err) {
          // The reason belongs in the log, not the reply: a reload failure
          // names config paths and account details, and this endpoint is
          // reachable by anyone holding a client key.
          console.error('[TeamClaude] Reload failed:', err.message);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'reload failed; see the proxy log' }));
        }
        return;
      }

      // Drain for maintenance (drain.js). While draining, the forwarding listener
      // refuses NEW requests with a 503 and lets the ones in flight finish. The
      // control plane stays open, so the operator can undrain. Local control only:
      // the auth and cross-origin gates above apply, and a client key is refused
      // by CLIENT_KEY_REFUSED_PATHS. Nothing is written to the config.
      if (req.method === 'POST' && (req.url === '/teamclaude/drain' || req.url === '/teamclaude/undrain')) {
        const wantDrain = req.url === '/teamclaude/drain';
        const wasDraining = drain.isDraining();
        if (wantDrain) drain.start();
        else drain.stop();
        if (wantDrain && !wasDraining) {
          console.log(`[TeamClaude] Draining: new requests get 503 until /teamclaude/undrain (${drain.status().inFlight} in flight)`);
        } else if (!wantDrain && wasDraining) {
          console.log('[TeamClaude] Drain lifted: accepting new requests');
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ...drain.status() }));
        return;
      }

      // The dashboard's Update button (host-update.js). The proxy in a container
      // cannot update itself, so it only asks: POST writes a request file beside
      // the config and the updater on the host does the rest, reporting back in
      // files the GET reads. CLIENT_KEY_REFUSED_PATHS is checked for POSTs
      // only, so this route refuses a client key itself, for the GET as well.
      if (req.url === '/teamclaude/update' && (req.method === 'GET' || req.method === 'POST')) {
        const reply = (/** @type {number} */ code, /** @type {Record<string, any>} */ payload) => {
          res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify(payload));
        };
        if (req.tcClient) return reply(403, { ok: false, error: CLIENT_KEY_REFUSED_PATHS.get('/teamclaude/update') });
        const files = updateFiles(getConfigPath());
        if (req.method === 'GET') {
          const view = await readUpdateView(files);
          return reply(200, { ok: true, phase: view.phase, stuck: view.stuck, running: runningView(), updater: view.updater, requestedAt: view.requestedAt, run: view.run, log: view.log });
        }
        if (!(await readUpdater(files))) {
          return reply(409, { ok: false, error: 'No updater is set up on this machine\'s host. On the host, in the checkout docker compose builds, run: teamclaude update compose install' });
        }
        try {
          const { requestedAt } = await writeUpdateRequest(files);
          console.log('[TeamClaude] Update requested from the dashboard; the host\'s updater picks it up');
          return reply(202, { ok: true, requestedAt });
        } catch (err) {
          console.error(`[TeamClaude] Could not write the update request: ${safeLine(/** @type {Error} */ (err)?.message || err, 160)}`);
          return reply(500, { ok: false, error: 'could not write the update request; see the proxy log' });
        }
      }

      // Account controls — the web equivalent of `teamclaude priority`,
      // `teamclaude disable` / `enable` and `teamclaude cordon` / `uncordon`.
      // Local control only (no upstream calls); the auth and cross-origin
      // gates above already apply, and the hook writes through
      // atomicConfigUpdate so a refusal leaves the file untouched. Each answers
      // with the account as it now stands, because a relative move
      // ('first'/'last') picks a number the caller did not send. The cordon is
      // the account's own, not the whole proxy's drain above.
      if (req.method === 'POST' && (req.url === '/teamclaude/priority' || req.url === '/teamclaude/disable' || req.url === '/teamclaude/account-cordon')) {
        const isPriority = req.url === '/teamclaude/priority';
        const isCordon = req.url === '/teamclaude/account-cordon';
        const hook = isPriority ? hooks.setAccountPriority : isCordon ? hooks.setAccountCordoned : hooks.setAccountDisabled;
        if (!hook) {
          res.writeHead(501, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: `${isPriority ? 'priority' : isCordon ? 'cordon' : 'enable/disable'} not supported` }));
          return;
        }
        // Checked before the write, not after: a change that lands on disk but
        // never takes effect in the running server is the worst of both, and
        // a server with no reload hook has nothing to make it take effect.
        if (!hooks.reload) {
          res.writeHead(501, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'reload not supported' }));
          return;
        }
        let body;
        try {
          // `?? {}`: JSON.parse('null') is a value, and `.account` of it throws.
          body = JSON.parse(await readControlBody(req) || '{}') ?? {};
        } catch (err) {
          const tooLarge = /** @type {Error} */ (err).message === 'body too large';
          res.writeHead(tooLarge ? 413 : 400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: tooLarge ? 'request body too large' : 'invalid request body' }));
          return;
        }
        if (typeof body.account !== 'string' || !body.account.trim()) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'missing "account"' }));
          return;
        }
        try {
          const result = isPriority
            ? await hook(body.account.trim(), { priority: body.priority, place: body.place, orgFilter: body.org })
            : await hook(body.account.trim(), isCordon ? body.cordoned : body.disabled, { orgFilter: body.org });
          // The write is on disk; the reload is what makes it live. Same
          // split as the MCP changeSetting tool: a reload failure is reported
          // as such, not as a refused change, because the file did change.
          try {
            await hooks.reload();
          } catch (err) {
            console.error('[TeamClaude] Reload after an account change failed:', /** @type {Error} */ (err).message);
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'saved to the config file, but the reload failed; see the proxy log' }));
            return;
          }
          // Leave a trace where the manual switch already leaves one: on a
          // headless deployment this endpoint is the only way the change
          // happens, and an account leaving rotation should never be silent.
          console.log(`[TeamClaude] ${isPriority
            ? `Set priority of "${result.name}" to ${result.priority}`
            : isCordon
              ? `${result.cordoned ? 'Cordoned' : 'Uncordoned'} account "${result.name}"`
              : `${result.disabled ? 'Disabled' : 'Enabled'} account "${result.name}"`} (control endpoint)`);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, ...result, ...(isCordon ? cordonAnswer(accountManager, result, body.org) : {}) }));
        } catch (err) {
          // A ConfigOpError is the caller's own input (unknown or ambiguous
          // account, bad priority) and is safe to echo; anything else is ours.
          const known = err instanceof ConfigOpError;
          const message = /** @type {Error} */ (err).message;
          if (!known) console.error('[TeamClaude] Account control failed:', message);
          res.writeHead(known ? 400 : 500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: known ? message : 'account change failed; see the proxy log' }));
        }
        return;
      }

      // Removing an account — the web equivalent of `teamclaude remove`, and
      // what the dashboard's Remove button sends. Body: {"account", "provider"?,
      // "org"?}, resolved the way /probe resolves one card. The account leaves
      // the running fleet and the config file, credentials included; nothing is
      // revoked upstream, so the login stays valid wherever else it is used.
      if (req.method === 'POST' && req.url === '/teamclaude/remove') {
        if (!hooks.removeAccount) {
          res.writeHead(501, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'remove not supported' }));
          return;
        }
        const body = await readControlJson(req, res);
        if (!body) return;
        if (typeof body.account !== 'string' || !body.account.trim()) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'missing "account"' }));
          return;
        }
        const found = resolveAccountTarget(accountManager, { account: body.account, provider: body.provider, org: body.org });
        if (found == null) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: `no such account "${safeLine(body.account, 80)}"` }));
          return;
        }
        if ('ambiguous' in found) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: `more than one account is named "${safeLine(body.account, 80)}"; add "provider" or "org"` }));
          return;
        }
        try {
          // The account itself, not its position: the removal waits for any
          // reload in flight, which can move it.
          const result = await hooks.removeAccount(accountManager.accounts[found.index]);
          console.log(`[TeamClaude] Removed account "${safeLine(result.name, 80)}" (control endpoint)`);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, ...result }));
        } catch (err) {
          // The last account, or one a reload removed meanwhile: said as it is.
          if (err instanceof RemovalRefused) {
            res.writeHead(err.status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: err.message }));
            return;
          }
          // The account may already be out of the running fleet: say the save
          // is what failed, so the caller does not read it as nothing changed.
          console.error('[TeamClaude] Removing an account failed:', /** @type {Error} */ (err).message);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'the account may be removed from the running server, but saving the config file failed; see the proxy log' }));
        }
        return;
      }

      // Remove an account from the config file and reload the running fleet,
      // the headless equivalent of `teamclaude remove`. There is no undo, so
      // client keys and keyless remote callers are refused.
      if (req.method === 'POST' && req.url === '/teamclaude/account-remove') {
        /** @param {number} code @param {Record<string, any>} payload */
        const reply = (code, payload) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(payload)); };
        if (!hooks.removeAccount) { reply(501, { ok: false, error: 'account removal not supported' }); return; }
        if (!hooks.reload) { reply(501, { ok: false, error: 'reload not supported' }); return; }
        if (req.tcClient) { reply(403, { ok: false, error: 'a client key cannot remove accounts' }); return; }
        const keyless = keylessMcpRefusal(req.headers, req.socket.remoteAddress, config.proxy, boundHost(), 'the account removal route');
        if (keyless) { reply(403, { ok: false, error: keyless }); return; }
        let body;
        try {
          body = JSON.parse(await readControlBody(req) || '{}') ?? {};
        } catch (err) {
          const tooLarge = /** @type {Error} */ (err).message === 'body too large';
          reply(tooLarge ? 413 : 400, { ok: false, error: tooLarge ? 'request body too large' : 'invalid request body' });
          return;
        }
        if (typeof body.account !== 'string' || !body.account.trim()) {
          reply(400, { ok: false, error: 'missing "account"' });
          return;
        }
        try {
          const result = await hooks.removeAccount(body.account.trim(), { orgFilter: body.org });
          try {
            await hooks.reload();
          } catch (err) {
            console.error('[TeamClaude] Reload after account removal failed:', /** @type {Error} */ (err).message);
            reply(500, { ok: false, error: 'saved to the config file, but the reload failed; see the proxy log' });
            return;
          }
          console.log(`[TeamClaude] Removed account "${safeLine(result.name, 64)}" (control endpoint)`);
          reply(200, { ok: true, name: result.name, removed: true });
        } catch (err) {
          const known = err instanceof ConfigOpError;
          const message = /** @type {Error} */ (err).message;
          if (!known) console.error('[TeamClaude] Account removal failed:', message);
          reply(known ? 400 : 500, { ok: false, error: known ? message : 'account removal failed; see the proxy log' });
        }
        return;
      }

      // Signing an account in from the dashboard (web-login.js). `start`
      // {"provider": "claude"|"codex"} answers with the link to open; `code`
      // {"id", "code"} takes what the browser was left holding (Claude's code,
      // or the localhost:1455 address OpenAI redirected to); `status` {"id"}
      // says how it went, including when the loopback listener finished it by
      // itself; `cancel` {"id"} gives up and closes the listener. POSTs, all of
      // them, so the cross-origin and client-key gates above cover every step.
      if (req.method === 'POST' && /^\/teamclaude\/login\/(start|code|status|cancel)$/.test(req.url || '')) {
        const signIns = hooks.webSignIns;
        if (!signIns) {
          res.writeHead(501, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'signing in from the dashboard is not supported by this server' }));
          return;
        }
        const step = (req.url || '').slice('/teamclaude/login/'.length);
        const body = await readControlJson(req, res);
        if (!body) return;
        const reply = (/** @type {number} */ code, /** @type {Record<string, any>} */ payload) => {
          res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify(payload));
        };
        try {
          if (step === 'start') return reply(200, { ok: true, ...await signIns.start(body.provider, body.account) });
          if (typeof body.id !== 'string' || !body.id) return reply(400, { ok: false, error: 'missing "id"' });
          if (step === 'code') {
            const { accepted } = signIns.submit(body.id, body.code);
            return reply(accepted ? 200 : 400, accepted ? { ok: true } : { ok: false, error: 'paste the code or address first' });
          }
          if (step === 'status') return reply(200, { ok: true, ...signIns.status(body.id) });
          return reply(200, { ok: true, cancelled: signIns.cancel(body.id) });
        } catch (err) {
          // A WebSignInError is written for the person at the page (a bad
          // paste, an unknown provider); anything else may quote a provider's
          // reply, and goes to the log.
          if (err instanceof WebSignInError) return reply(400, { ok: false, error: err.message });
          console.error(`[TeamClaude] Dashboard sign-in (${step}) failed:`, /** @type {Error} */ (err).message);
          return reply(500, { ok: false, error: 'the sign-in could not start; see the proxy log' });
        }
      }

      // The sign-in popup's list (provider-signin.js): every provider with what
      // can be done for it, and the coding agents registered here. Operator
      // only, like the sign-in steps: it names the programs installed on this
      // machine and the commands the registered agents run.
      if (req.method === 'GET' && req.url === '/teamclaude/providers') {
        const reply = (/** @type {number} */ code, /** @type {Record<string, any>} */ payload) => {
          res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify(payload));
        };
        if (req.tcClient) return reply(403, { ok: false, error: 'a client key cannot sign accounts in' });
        if (!hooks.providerSignIns) return reply(501, { ok: false, error: 'the provider list is not supported by this server' });
        try {
          return reply(200, { ok: true, ...await hooks.providerSignIns.catalog(), acpLocal: isLocalMachineRequest(req) });
        } catch (err) {
          console.error('[TeamClaude] Provider list failed:', /** @type {Error} */ (err).message);
          return reply(500, { ok: false, error: 'the provider list could not be read; see the proxy log' });
        }
      }

      // Save a pasted API key as a third-party backend account. {"provider",
      // "key", "name"?}, or {"provider": "custom", "upstream", "auth"?, ...}.
      // The key is written to the config and is in no reply and no log line.
      if (req.method === 'POST' && req.url === '/teamclaude/providers/backend') {
        const reply = (/** @type {number} */ code, /** @type {Record<string, any>} */ payload) => {
          res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify(payload));
        };
        if (!hooks.providerSignIns) return reply(501, { ok: false, error: 'adding a provider key is not supported by this server' });
        const body = await readControlJson(req, res);
        if (!body) return;
        try {
          return reply(200, { ok: true, ...await hooks.providerSignIns.addBackend(body) });
        } catch (err) {
          if (err instanceof ProviderSignInError) return reply(err.status, { ok: false, error: err.message });
          console.error('[TeamClaude] Adding a provider key failed:', /** @type {Error} */ (err).message);
          return reply(500, { ok: false, error: 'the key could not be saved; see the proxy log' });
        }
      }

      // Coding agents (acp-agents.js). Adding one is two requests: `prepare`
      // checks the command and answers with the exact argument list and a
      // one-time token, `confirm` {"token"} saves what was shown. `run`
      // {"id", "action": "check"|"signin", "methodId"?} starts the agent and
      // answers with a run id for `status` {"run"} and `cancel` {"run"};
      // `remove` {"id"} takes it off the list.
      //
      // Every step starts or leads to starting a program, so beyond the gates
      // above (key or loopback exemption, same origin, no client key) the
      // caller must be on this machine: a proxy key that reached another
      // machine must not become a way to run commands on this one.
      if (req.method === 'POST' && /^\/teamclaude\/acp\/(prepare|confirm|remove|run|status|cancel)$/.test(req.url || '')) {
        const reply = (/** @type {number} */ code, /** @type {Record<string, any>} */ payload) => {
          res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify(payload));
        };
        const agents = hooks.acpAgents;
        if (!agents) return reply(501, { ok: false, error: 'coding agents are not supported by this server' });
        if (!isLocalMachineRequest(req)) {
          return reply(403, { ok: false, error: 'coding agents can only be added or started from a browser on the machine the proxy runs on. On that machine you can also use "teamclaude acp"' });
        }
        const step = (req.url || '').slice('/teamclaude/acp/'.length);
        const body = await readControlJson(req, res);
        if (!body) return;
        try {
          if (step === 'prepare') return reply(200, { ok: true, ...await agents.prepare(body) });
          if (step === 'confirm') return reply(200, { ok: true, ...await agents.confirm(body.token) });
          if (step === 'remove') return reply(200, { ok: true, ...await agents.remove(body.id) });
          if (step === 'run') return reply(200, { ok: true, ...await agents.start(body.id, { action: body.action ?? 'check', methodId: body.methodId ?? null }) });
          if (step === 'status') return reply(200, { ok: true, ...agents.status(body.run) });
          return reply(200, { ok: true, ...agents.cancel(body.run) });
        } catch (err) {
          if (err instanceof AcpAgentError) return reply(err.status, { ok: false, error: err.message });
          console.error(`[TeamClaude] Coding agent request (${step}) failed:`, /** @type {Error} */ (err).message);
          return reply(500, { ok: false, error: 'that did not work; see the proxy log' });
        }
      }

      // One-shot quota probe — the web equivalent of the TUI's `p` key. It is
      // zero-spend and only available when the running server has a prober.
      // With no body it refreshes the fleet; {"account": "<name|uuid>"} (the
      // same identifiers /switch takes, plus optional "provider" and "org" to
      // tell namesakes apart) refreshes that one account, which is what a
      // dashboard card's refresh button sends.
      if (req.method === 'POST' && req.url === '/teamclaude/probe') {
        if (!hooks.probeQuota) {
          res.writeHead(501, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'quota probe not supported' }));
          return;
        }
        let body;
        try {
          // `?? {}`: JSON.parse('null') is a value, and `.account` of it throws.
          body = JSON.parse(await readControlBody(req) || '{}') ?? {};
        } catch (err) {
          const tooLarge = /** @type {Error} */ (err).message === 'body too large';
          res.writeHead(tooLarge ? 413 : 400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: tooLarge ? 'request body too large' : 'invalid request body' }));
          return;
        }
        const target = body.account;
        if (target !== undefined) {
          if (!hooks.probeAccountQuota) {
            res.writeHead(501, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'single-account quota probe not supported' }));
            return;
          }
          const names = () => (accountManager.accounts || []).map((/** @type {any} */ a) => a.name);
          if (typeof target !== 'string' || !target.trim()) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'missing "account"', accounts: names() }));
            return;
          }
          const found = resolveAccountTarget(accountManager, { account: target, provider: body.provider, org: body.org });
          if (found == null) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: `no such account "${target}"`, accounts: names() }));
            return;
          }
          if ('ambiguous' in found) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: `more than one account is named "${target}"; add "provider" or "org"` }));
            return;
          }
          const account = accountManager.accounts[found.index];
          try {
            const result = await hooks.probeAccountQuota(account);
            // Not probed is the caller asking for something the probe will not
            // do (an API-key account, a disabled one), so it is a 409 with the
            // reason rather than a success that changed nothing.
            if (!result.probed) {
              res.writeHead(409, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: false, account: account.name, error: result.reason }));
              return;
            }
            // The probe ran, but upstream may not have answered: that is a 502
            // carrying the same status and error the probe records in /status.
            const { status, error } = result.status || {};
            res.writeHead(status === 'ok' ? 200 : 502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: status === 'ok', account: account.name, status: status || null, ...(error ? { error } : {}) }));
          } catch (err) {
            console.error('[TeamClaude] Quota probe failed:', /** @type {Error} */ (err).message);
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'quota probe failed; see the proxy log' }));
          }
          return;
        }
        try {
          await hooks.probeQuota();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        } catch (err) {
          console.error('[TeamClaude] Quota probe failed:', err.message);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'quota probe failed; see the proxy log' }));
        }
        return;
      }

      // Banked resets — the control-plane form of the TUI's resets panel (`r`),
      // for a headless server and the pages that drive it. Reading and spending
      // live in reset-actions.js; these routes add only HTTP and the log line.
      // GET lists the in-memory readings and never sends a request, so a page
      // may poll it. POST read is the panel's `r`: one fresh read, held to the
      // same two-minute floor and Retry-After. POST redeem spends the chosen
      // grant, with the panel's own checks (fresh read first, one claim at a
      // time). A client key gets none of them: grant ids are spend handles.
      if ((req.url === '/teamclaude/resets' && req.method === 'GET')
        || (req.method === 'POST' && (req.url === '/teamclaude/resets/read' || req.url === '/teamclaude/resets/redeem'))) {
        /** @param {number} code @param {Record<string, any>} body */
        const reply = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
        const actions = hooks.resetActions;
        if (!actions) { reply(501, { ok: false, error: 'resets not supported' }); return; }
        if (req.tcClient) { reply(403, { ok: false, error: 'a client key cannot read resets' }); return; }
        // With no proxy key at all the gate above admits every caller, from
        // any address and whatever Host it names (a rebound page is
        // same-origin to its browser). That is tolerable for forwarding, not
        // for routes that hand out spend handles and spend them: as for the
        // MCP endpoint, a key-less proxy serves these to this machine only.
        const keyless = keylessMcpRefusal(req.headers, req.socket.remoteAddress, config.proxy, boundHost(), 'the resets routes');
        if (keyless) { reply(403, { ok: false, error: keyless }); return; }
        const readableAt = (/** @type {Record<string, any>} */ account) => {
          const until = actions.readWindow(account)?.until;
          return Number.isFinite(until) && until > Date.now() ? until : null;
        };
        if (req.method === 'GET') {
          reply(200, {
            ok: true,
            accounts: (accountManager.accounts || []).filter((/** @type {Record<string, any>} */ a) => holdsResets(a))
              .map((/** @type {Record<string, any>} */ a) => ({
                account: a.name, provider: providerOf(a) === 'codex' ? 'codex' : 'claude',
                details: actions.cached(a) ?? null, readableAt: readableAt(a),
              })),
          });
          return;
        }
        const spend = req.url === '/teamclaude/resets/redeem';
        let body;
        try {
          body = JSON.parse(await readControlBody(req) || '{}') ?? {};
        } catch (/** @type {any} */ err) {
          const tooLarge = err.message === 'body too large';
          reply(tooLarge ? 413 : 400, { ok: false, error: tooLarge ? 'request body too large' : 'invalid request body' });
          return;
        }
        const target = body?.account;
        if (typeof target !== 'string' || !target.trim()) { reply(400, { ok: false, error: 'missing "account"' }); return; }
        if (spend && (typeof body.grantId !== 'string' || !body.grantId)) { reply(400, { ok: false, error: 'missing "grantId"' }); return; }
        const index = resolveAccountPin(accountManager, target);
        if (index == null) { reply(404, { ok: false, error: `no such account "${safeLine(target, 64)}"` }); return; }
        const account = accountManager.accounts[index];
        if (!holdsResets(account)) { reply(400, { ok: false, error: 'not an OAuth Claude or Codex account' }); return; }
        if (!spend) {
          const wait = readableAt(account);
          const details = wait == null ? await actions.read(account) : actions.cached(account);
          reply(200, { ok: true, account: account.name, read: wait == null, details: details ?? null, readableAt: wait == null ? readableAt(account) : wait });
          return;
        }
        // Nobody reads a warning here, so the hold a recent claim armed is a
        // refusal unless the caller says otherwise: a POST retried because its
        // answer was lost would spend a second reset of a grant holding two.
        const result = await actions.redeem(account, body.grantId, { refuseWhileHeld: body.force !== true });
        // The TUI logs this line to its activity pane; headless mode tees
        // console.log to the activity log, so the spend leaves the same trace.
        console.log(`[TeamClaude] ${result.message}`);
        const { message, ...outcome } = result;
        if (result.redeemed) reply(200, { ok: true, account: account.name, ...outcome, message });
        else reply(result.uncertain ? 502 : 409, { ok: false, account: account.name, redeemed: false, uncertain: result.uncertain === true, error: message });
        return;
      }

      // Spend one of a Codex account's free rate-limit reset credits now — the
      // dashboard's "Reset usage" button. Body: {"account": "<name|uuid>"},
      // with optional "provider" and "org" as /probe takes them. The automatic
      // path (autoRedeemResets) decides for itself when a credit is worth
      // spending; this one is the operator deciding, so the redeemer skips that
      // policy and keeps only what makes the spend safe (see redeemNow).
      if (req.method === 'POST' && req.url === '/teamclaude/reset-credits/redeem') {
        if (!hooks.redeemCodexReset) {
          res.writeHead(501, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'reset credits not supported' }));
          return;
        }
        let body;
        try {
          body = JSON.parse(await readControlBody(req) || '{}') ?? {};
        } catch (err) {
          const tooLarge = /** @type {Error} */ (err).message === 'body too large';
          res.writeHead(tooLarge ? 413 : 400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: tooLarge ? 'request body too large' : 'invalid request body' }));
          return;
        }
        const names = () => (accountManager.accounts || []).map((/** @type {any} */ a) => a.name);
        const target = body.account;
        if (typeof target !== 'string' || !target.trim()) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'missing "account"', accounts: names() }));
          return;
        }
        const found = resolveAccountTarget(accountManager, { account: target, provider: body.provider, org: body.org });
        if (found == null) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: `no such account "${target}"`, accounts: names() }));
          return;
        }
        if ('ambiguous' in found) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: `more than one account is named "${target}"; add "provider" or "org"` }));
          return;
        }
        const account = accountManager.accounts[found.index];
        try {
          const result = await hooks.redeemCodexReset(account);
          // Three answers: spent (200); not spent, with upstream's reason or
          // ours (409); and sent but never answered (502), which the page must
          // not read as either, since the credit may be gone.
          const status = result.redeemed ? 200 : result.uncertain ? 502 : 409;
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: !!result.redeemed,
            account: account.name,
            ...(result.code ? { code: result.code } : {}),
            ...(result.redeemed ? { windowsReset: result.windowsReset || 0 } : { error: result.reason }),
            ...(result.uncertain ? { uncertain: true } : {}),
          }));
        } catch (err) {
          console.error('[TeamClaude] Reset credit redemption failed:', /** @type {Error} */ (err).message);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'reset failed; see the proxy log' }));
        }
        return;
      }

      // Sign in to a Claude account from the dashboard: the TUI login panel's
      // flow for a server with no terminal, where the page shows the link and
      // takes the pasted code. The sign-in itself lives in claude-login.js;
      // these routes add only HTTP and the log line. start hands out the link
      // and an id, finish takes the code for that id, exchanges it and saves
      // the account, cancel ends the wait. The code, the tokens and the PKCE
      // verifier are never logged, and the verifier never leaves the process.
      // start may name an `account`, by its name in the config, to sign that
      // account in again: finish then saves onto it only, and answers 409
      // with a new link for a sign-in that is another account or organization.
      if (req.method === 'POST' && (req.url === '/teamclaude/claude-login/start'
        || req.url === '/teamclaude/claude-login/finish' || req.url === '/teamclaude/claude-login/cancel')) {
        /** @param {number} code @param {Record<string, any>} body */
        const reply = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
        /** @type {ReturnType<typeof import('./claude-login.js').createDashboardLogin>|undefined} */
        const login = hooks.dashboardLogin;
        if (!login) { reply(501, { ok: false, error: 'sign-in not supported' }); return; }
        if (req.tcClient) { reply(403, { ok: false, error: 'a client key cannot add accounts' }); return; }
        // As for the resets routes: with no proxy key at all the gate above
        // admits every caller, and a route that puts an account of the
        // caller's choosing into the pool is not one to serve to the network.
        const keyless = keylessMcpRefusal(req.headers, req.socket.remoteAddress, config.proxy, boundHost(), 'the dashboard sign-in');
        if (keyless) { reply(403, { ok: false, error: keyless }); return; }
        let body;
        try {
          body = JSON.parse(await readControlBody(req) || '{}') ?? {};
        } catch (/** @type {any} */ err) {
          const tooLarge = err.message === 'body too large';
          reply(tooLarge ? 413 : 400, { ok: false, error: tooLarge ? 'request body too large' : 'invalid request body' });
          return;
        }
        if (req.url === '/teamclaude/claude-login/start') {
          const name = body?.account;
          if (name != null) {
            if (typeof name !== 'string' || !name) { reply(400, { ok: false, error: '"account" must be an account name' }); return; }
            const named = (accountManager.accounts || []).find((/** @type {Record<string, any>} */ a) => a.name === name);
            if (!named) { reply(404, { ok: false, error: `no such account "${safeLine(name, 64)}"` }); return; }
            if (named.type !== 'oauth' || providerOf(named) !== DEFAULT_PROVIDER) { reply(400, { ok: false, error: `"${safeLine(name, 64)}" is not a Claude subscription account` }); return; }
          }
          const started = await login.start({ account: name ?? null });
          // 409 for a start that a newer start overtook; anything else is the
          // sign-in failing to start at all.
          if (started.ok === false) { reply(started.code === 'replaced' ? 409 : 500, { ok: false, error: started.error }); return; }
          reply(200, { ok: true, id: started.id, url: started.url, expiresAt: started.expiresAt });
          return;
        }
        if (typeof body?.id !== 'string' || !body.id) { reply(400, { ok: false, error: 'missing "id"' }); return; }
        if (req.url === '/teamclaude/claude-login/cancel') { reply(200, login.cancel(body.id)); return; }
        if (typeof body.code !== 'string' || !body.code.trim()) { reply(400, { ok: false, error: 'missing "code"' }); return; }
        const done = await login.finish(body.id, body.code);
        if (done.ok === false) {
          // 400 and 409 leave the sign-in waiting, so the caller may send
          // another paste. 404 and 502 mean it is over: there was none under
          // that id, or its code was spent on an exchange or a save that failed.
          // A sign-in to the wrong account is a 409 that carries the new link
          // its wait started again with.
          if (done.code === 'wrong-account') {
            console.log(`[TeamClaude] Dashboard sign-in refused: ${safeLine(done.error, 300)}`);
            reply(409, { ok: false, error: done.error, url: done.url, expiresAt: done.expiresAt });
            return;
          }
          const status = { unknown: 404, unusable: 400, busy: 409, failed: 502 }[done.code];
          if (done.code === 'failed') console.error(`[TeamClaude] Dashboard sign-in failed: ${safeLine(done.error, 300)}`);
          reply(status, { ok: false, error: done.error });
          return;
        }
        console.log(`[TeamClaude] Dashboard sign-in ${done.action} account "${safeLine(done.account, 64)}"`);
        reply(200, { ok: true, account: done.account, action: done.action });
        return;
      }

      // Switch endpoint — make one account the preferred one, the headless
      // equivalent of picking it with 's' in the TUI. Both do the same single
      // thing: move currentIndex. That is a preference, and a weak one: _select
      // abandons it as soon as the account is unavailable, and also whenever any
      // available account carries a strictly lower priority value. So the answer
      // reports whether the choice will actually take effect rather than only
      // that it was recorded. Body:
      // {"account": "<name|email|accountUuid|accountUuid/orgUuid|orgUuid>"}.
      // Local control only (no upstream calls); the auth gate above applies.
      if (req.method === 'POST' && req.url === '/teamclaude/switch') {
        const names = () => (accountManager.accounts || []).map(a => a.name);
        let target;
        try {
          const raw = await readControlBody(req);
          target = JSON.parse(raw || '{}')?.account;
        } catch (err) {
          // Say which of the two it was, but never echo the parser's own message
          // back to a caller — that is our internals, not their input.
          const tooLarge = err.message === 'body too large';
          res.writeHead(tooLarge ? 413 : 400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: tooLarge ? 'request body too large' : 'invalid request body' }));
          return;
        }
        if (typeof target !== 'string' || !target.trim()) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'missing "account"', accounts: names() }));
          return;
        }
        const index = resolveAccountPin(accountManager, target);
        if (index == null) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: `no such account "${target}"`, accounts: names() }));
          return;
        }
        accountManager.setCurrentAccount(index);
        const name = accountManager.accounts[index].name;
        // Recording the choice and the choice taking effect are two different
        // things: selection skips an account it cannot use on the very next
        // request, so a bare "ok" would be a lie for a disabled or spent target.
        // The switch still happens (that is the TUI's behaviour) and the answer
        // says whether traffic will follow it.
        const { eligible, reason } = accountManager.eligibility(index, { manualSwitch: true });
        // Leave a trace where every other account change already leaves one: the
        // TUI swaps console.log for its activity pane and headless mode tees it
        // to the activity log, so this one line covers both. Without it a manual
        // switch is the only account change that happens invisibly — on exactly
        // the background-service deployment this endpoint exists for.
        console.log(`[TeamClaude] Switched to account "${name}" (manual)`
          + (eligible ? '' : ` — ${reason}, so rotation will not use it`));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, account: name, eligible, ...(reason ? { reason } : {}) }));
        return;
      }

      // Release the conversations pinned to one account, leaving the account in
      // service (`teamclaude release`, #643). Runtime only, like a switch: pins
      // die with the process, so nothing is written to the config.
      if (req.method === 'POST' && req.url === '/teamclaude/account-release') {
        const names = () => (accountManager.accounts || []).map((/** @type {Record<string, any>} */ a) => a.name);
        let target;
        try {
          target = JSON.parse(await readControlBody(req) || '{}')?.account;
        } catch (/** @type {any} */ err) {
          const tooLarge = err.message === 'body too large';
          res.writeHead(tooLarge ? 413 : 400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: tooLarge ? 'request body too large' : 'invalid request body' }));
          return;
        }
        if (typeof target !== 'string' || !target.trim()) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'missing "account"', accounts: names() }));
          return;
        }
        const index = resolveAccountPin(accountManager, target);
        const result = index == null ? null : accountManager.releasePins(index);
        if (!result) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: `no such account "${target}"`, accounts: names() }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, account: result.name, released: result.released, stillCurrent: result.stillCurrent }));
        return;
      }

      // Session pin — move ONE client session onto a named account, leaving the
      // rest of the fleet where it is (`teamclaude switch <account> --session`,
      // issue #543). Body: {"sessionId": "<x-claude-code-session-id>",
      // "account": "<as for /switch>" | null}; null clears the pin. Runtime
      // only, like /switch: it lives in the manager and dies with the process.
      // The answer says whether the proxy has seen the session, because a pin on
      // an id no request carries pins nothing, and the CLI says so.
      if (req.method === 'POST' && req.url === '/teamclaude/session-pin') {
        const names = () => (accountManager.accounts || []).map((/** @type {any} */ a) => a.name);
        let body;
        try {
          body = JSON.parse((await readControlBody(req)) || '{}');
        } catch (/** @type {any} */ err) {
          const tooLarge = err.message === 'body too large';
          res.writeHead(tooLarge ? 413 : 400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: tooLarge ? 'request body too large' : 'invalid request body' }));
          return;
        }
        const sessionId = body?.sessionId;
        if (typeof sessionId !== 'string' || !SESSION_ID_SHAPE.test(sessionId)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'missing or malformed "sessionId"' }));
          return;
        }
        const target = body.account;
        if (target !== null && (typeof target !== 'string' || !target.trim())) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'missing "account" (null clears the pin)', accounts: names() }));
          return;
        }
        const seen = accountManager.sessionTracker.knowsSession(sessionId);
        const shown = sessionId.slice(0, 8);
        if (target === null) {
          const cleared = accountManager.sessionPins.set(sessionId, null);
          if (cleared) console.log(`[TeamClaude] Session ${shown} unpinned (manual)`);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, sessionId, account: null, cleared, seen }));
          return;
        }
        const index = resolveAccountPin(accountManager, target);
        if (index == null) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: `no such account "${target}"`, accounts: names() }));
          return;
        }
        // The name, not the index: see session-pins.js.
        const name = accountManager.accounts[index].name;
        // Pinning a session there is placing new work, which a cordoned
        // account takes none of. Pins already in place are left as they are.
        if (accountManager.accounts[index].cordoned) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: `account "${name}" is cordoned: it takes no new conversations (teamclaude uncordon puts it back)` }));
          return;
        }
        accountManager.sessionPins.set(sessionId, name);
        accountManager.noteAdviceCooldown(sessionId);
        const { eligible, reason } = accountManager.eligibility(index);
        console.log(`[TeamClaude] Session ${shown} pinned to account "${name}" (manual)`
          + (eligible ? '' : ` — ${reason}, so its requests will fail until that changes`));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, sessionId, account: name, seen, eligible, ...(reason ? { reason } : {}) }));
        return;
      }

      if (req.method === 'POST' && req.url === '/teamclaude/dashboard-setting') {
        res.setHeader('Content-Type', 'application/json');
        if (!hooks.reload) {
          res.writeHead(501).end(JSON.stringify({ error: 'Reload unavailable' }));
          return;
        }
        let body;
        try { body = JSON.parse(await readControlBody(req)); }
        catch { res.writeHead(400).end(JSON.stringify({ error: 'Invalid request' })); return; }
        try {
          await atomicConfigUpdate((/** @type {Record<string, any>} */ c) => changeDashboardSetting(c, body));
        } catch (err) {
          const bad = err instanceof ConfigOpError;
          res.writeHead(bad ? 400 : 500).end(JSON.stringify({ error: bad ? err.message : 'Could not save setting' }));
          return;
        }
        try { await hooks.reload(); }
        catch { res.writeHead(500).end(JSON.stringify({ error: 'Saved, but reload failed. Reload the config to apply.' })); return; }
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      // Threshold endpoint — the utilization at which rotation leaves an
      // account, the web equivalent of `teamclaude threshold <1-100>` and of the
      // set_threshold MCP tool. Unlike /switch, which only moves currentIndex in
      // the running manager, this is a SETTING: it goes through the config file
      // under its lock and a reload applies it, so it survives a restart and
      // does not clobber a concurrent writer (changeSetting in mcp-tools.js
      // takes the same two steps for the same reason).
      // Body: {"percent": <1-100>}. Local control only; the gates above apply,
      // including the cross-origin refusal — the dashboard's own fetch is
      // same-origin, so it passes while another site's no-cors POST does not —
      // and the client-key refusal, since this is a setting and not a nudge.
      if (req.method === 'POST' && req.url === '/teamclaude/threshold') {
        let percent;
        try {
          const raw = await readControlBody(req);
          percent = JSON.parse(raw || '{}')?.percent;
        } catch (err) {
          const message = /** @type {Error} */ (err).message;
          const tooLarge = message === 'body too large';
          res.writeHead(tooLarge ? 413 : 400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: tooLarge ? 'request body too large' : 'invalid request body' }));
          return;
        }
        // What counts as a percentage is the shared rule's to say (1–100, kept
        // to tenths); restating the range here would let the two drift. Checked
        // before the write so a bad number never takes the config lock.
        if (thresholdRatio(percent) === null) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'percent must be a number from 1 to 100' }));
          return;
        }
        // Without a reload hook the setting could be saved but never applied:
        // the file would claim a number the running fleet ignored until the
        // next restart. Refused up front, as /probe refuses without a prober,
        // rather than written and then reported as half-done.
        if (!hooks.reload) {
          res.writeHead(501, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'threshold change not supported' }));
          return;
        }
        /** @type {string[]} */ let dropped = [];
        let saved;
        try {
          const disk = await atomicConfigUpdate((/** @type {Record<string, any>} */ c) => { ({ dropped } = setThreshold(c, percent)); });
          saved = disk.switchThreshold;
        } catch (err) {
          const message = /** @type {Error} */ (err).message;
          // A ConfigOpError is the caller's input being refused and says so in
          // words meant for them; anything else is ours and goes to the log.
          const bad = err instanceof ConfigOpError;
          console.error('[TeamClaude] Threshold change failed:', message);
          res.writeHead(bad ? 400 : 500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: bad ? message : 'threshold change failed; see the proxy log' }));
          return;
        }
        // Saved is not applied: rotation reads the threshold off the manager,
        // which a reload refreshes (reloadAccounts in index.js assigns
        // switchThreshold onto it). Without this the file would claim a number
        // the running fleet ignored until the next restart.
        try {
          await hooks.reload();
        } catch (err) {
          const message = /** @type {Error} */ (err).message;
          console.error('[TeamClaude] Reload after a threshold change failed:', message);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'saved to the config file, but the reload failed; see the proxy log' }));
          return;
        }
        // The same trace a manual switch leaves, and for the same reason: on the
        // background-service deployment this endpoint exists for, a threshold
        // that quietly retires an account would otherwise change nothing visible.
        console.log(`[TeamClaude] Switch threshold set to ${Math.round(saved * 1000) / 10}% (dashboard)`
          + (dropped.length ? ` — dropped the per-bucket thresholds (${dropped.join(', ')})` : ''));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, switchThreshold: saved, dropped }));
        return;
      }

      // Probe interval endpoint — the dashboard's Quota refresh picker, the web
      // equivalent of `teamclaude probe <seconds>` and the set_probe_interval MCP
      // tool. A setting like /threshold, so it takes the same two steps: write
      // under the config lock, then reload (reloadAccounts reschedules the
      // running prober). Body: {"seconds": <0 = off, or MIN..MAX>}; the range is
      // setProbeSeconds' to say, and its refusal comes back as a 400.
      if (req.method === 'POST' && req.url === '/teamclaude/probe-interval') {
        const reply = (/** @type {number} */ status, /** @type {any} */ body) => {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        let seconds;
        try {
          seconds = JSON.parse(await readControlBody(req) || '{}')?.seconds;
        } catch (err) {
          const tooLarge = /** @type {Error} */ (err).message === 'body too large';
          reply(tooLarge ? 413 : 400, { ok: false, error: tooLarge ? 'request body too large' : 'invalid request body' });
          return;
        }
        if (!hooks.reload) { reply(501, { ok: false, error: 'probe interval change not supported' }); return; }
        let saved;
        try {
          const disk = await atomicConfigUpdate((/** @type {Record<string, any>} */ c) => { setProbeSeconds(c, seconds); });
          saved = disk.quotaProbeSeconds;
        } catch (err) {
          const message = /** @type {Error} */ (err).message;
          const bad = err instanceof ConfigOpError;
          console.error('[TeamClaude] Probe interval change failed:', message);
          reply(bad ? 400 : 500, { ok: false, error: bad ? message : 'probe interval change failed; see the proxy log' });
          return;
        }
        try {
          await hooks.reload();
        } catch (err) {
          console.error('[TeamClaude] Reload after a probe interval change failed:', /** @type {Error} */ (err).message);
          reply(500, { ok: false, error: 'saved to the config file, but the reload failed; see the proxy log' });
          return;
        }
        console.log(`[TeamClaude] Quota probe ${saved > 0 ? `set to every ${saved}s` : 'turned off'} (dashboard)`);
        reply(200, { ok: true, quotaProbeSeconds: saved });
        return;
      }

      // Instance name endpoint: the dashboard's Instance name row on Settings.
      // Body: {"name": "<name>"}, or "" to go back to the host name. Written
      // under the config lock, then reloaded, which copies it onto the
      // running config the picker and the link-back form read.
      if (req.method === 'POST' && req.url === '/teamclaude/instance-name') {
        const reply = (/** @type {number} */ status, /** @type {any} */ body) => {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        const body = await readControlJson(req, res);
        if (!body) return;
        if (!hooks.reload) { reply(501, { ok: false, error: 'instance name change not supported' }); return; }
        try {
          await atomicConfigUpdate((/** @type {Record<string, any>} */ c) => { setInstanceName(c, body.name); });
        } catch (err) {
          const message = /** @type {Error} */ (err).message;
          const bad = err instanceof ConfigOpError;
          console.error('[TeamClaude] Instance name change failed:', message);
          reply(bad ? 400 : 500, { ok: false, error: bad ? message : 'instance name change failed; see the proxy log' });
          return;
        }
        try {
          await hooks.reload();
        } catch (err) {
          console.error('[TeamClaude] Reload after an instance name change failed:', /** @type {Error} */ (err).message);
          reply(500, { ok: false, error: 'saved to the config file, but the reload failed; see the proxy log' });
          return;
        }
        const view = instanceView(config);
        console.log(`[TeamClaude] Instance name ${view.custom ? `set to "${safeLine(view.name, 80)}"` : 'cleared; using the host name'} (dashboard)`);
        reply(200, { ok: true, ...view });
        return;
      }

      // Body: {"key": "<management key>"}, or "" to remove it.
      if (req.method === 'POST' && req.url === '/teamclaude/openrouter-key') {
        const reply = (/** @type {number} */ status, /** @type {any} */ body) => {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        const body = await readControlJson(req, res);
        if (!body) return;
        if (!hooks.reload) { reply(501, { ok: false, error: 'OpenRouter key change not supported' }); return; }
        let configured = false;
        try {
          await atomicConfigUpdate((/** @type {Record<string, any>} */ c) => { configured = setOpenRouterKey(c, body.key); });
        } catch (err) {
          const message = /** @type {Error} */ (err).message;
          const bad = err instanceof ConfigOpError;
          console.error('[TeamClaude] OpenRouter key change failed:', message);
          reply(bad ? 400 : 500, { ok: false, error: bad ? message : 'OpenRouter key change failed; see the proxy log' });
          return;
        }
        try {
          await hooks.reload();
        } catch (err) {
          console.error('[TeamClaude] Reload after an OpenRouter key change failed:', /** @type {Error} */ (err).message);
          reply(500, { ok: false, error: 'saved to the config file, but the reload failed; see the proxy log' });
          return;
        }
        console.log(`[TeamClaude] OpenRouter key ${configured ? 'saved' : 'removed'} (dashboard)`);
        reply(200, { ok: true, configured });
        return;
      }

      // Dashboard password: the Settings page's Dashboard sign-in row.
      // Body: {"username", "password"}, or both empty to turn it off.
      if (req.method === 'POST' && req.url === '/teamclaude/dashboard-login') {
        const reply = (/** @type {number} */ status, /** @type {any} */ body) => {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        const body = await readControlJson(req, res);
        if (!body) return;
        if (!hooks.reload) { reply(501, { ok: false, error: 'dashboard password change not supported' }); return; }
        /** @type {string|null} */ let username = null;
        try {
          // Hashed before the lock is taken: it is the slow part.
          /** @type {Record<string, any>} */ const staged = { proxy: { apiKey: config.proxy?.apiKey } };
          username = await setDashboardLogin(staged, body);
          const entry = staged.proxy.dashboardLogin ?? null;
          await atomicConfigUpdate((/** @type {Record<string, any>} */ c) => {
            if (!entry) { if (c.proxy) delete c.proxy.dashboardLogin; return; }
            if (!c.proxy?.apiKey) throw new ConfigOpError('Set a proxy key (proxy.apiKey) first: signing in hands the page that key.');
            c.proxy.dashboardLogin = entry;
          });
        } catch (err) {
          const message = /** @type {Error} */ (err).message;
          const bad = err instanceof ConfigOpError;
          console.error('[TeamClaude] Dashboard password change failed:', message);
          reply(bad ? 400 : 500, { ok: false, error: bad ? message : 'dashboard password change failed; see the proxy log' });
          return;
        }
        try {
          await hooks.reload();
        } catch (err) {
          console.error('[TeamClaude] Reload after a dashboard password change failed:', /** @type {Error} */ (err).message);
          reply(500, { ok: false, error: 'saved to the config file, but the reload failed; see the proxy log' });
          return;
        }
        console.log(`[TeamClaude] Dashboard password ${username ? `set for "${safeLine(username, 64)}"` : 'turned off'} (dashboard)`);
        reply(200, { ok: true, username });
        return;
      }

      // Instance address endpoint: the dashboard's Instance address row on
      // Settings. Body: {"address": "<url>"}, or "" to go back to the guess.
      // Written and reloaded like the instance name; the link the page hands
      // out reads it from /teamclaude/peer-links.
      if (req.method === 'POST' && req.url === '/teamclaude/instance-address') {
        const reply = (/** @type {number} */ status, /** @type {any} */ body) => {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        const body = await readControlJson(req, res);
        if (!body) return;
        if (!hooks.reload) { reply(501, { ok: false, error: 'instance address change not supported' }); return; }
        try {
          await atomicConfigUpdate((/** @type {Record<string, any>} */ c) => { setInstanceAddress(c, body.address); });
        } catch (err) {
          const message = /** @type {Error} */ (err).message;
          const bad = err instanceof ConfigOpError;
          console.error('[TeamClaude] Instance address change failed:', message);
          reply(bad ? 400 : 500, { ok: false, error: bad ? message : 'instance address change failed; see the proxy log' });
          return;
        }
        try {
          await hooks.reload();
        } catch (err) {
          console.error('[TeamClaude] Reload after an instance address change failed:', /** @type {Error} */ (err).message);
          reply(500, { ok: false, error: 'saved to the config file, but the reload failed; see the proxy log' });
          return;
        }
        const address = instanceAddress(config);
        console.log(`[TeamClaude] Instance address ${address ? `set to ${safeLine(address, 200)}` : 'cleared; using the guess'} (dashboard)`);
        reply(200, { ok: true, address });
        return;
      }

      // Outside-spend cut-off endpoint: the dashboard's Outside spend row on
      // Settings. Body: {"percent": <0..100>}. Written and reloaded like the
      // instance name; the status read after it carries the new cut-off, and
      // the read-outs drop the windows at or below it.
      if (req.method === 'POST' && req.url === '/teamclaude/outside-spend-hide') {
        const reply = (/** @type {number} */ status, /** @type {any} */ body) => {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        const body = await readControlJson(req, res);
        if (!body) return;
        if (!hooks.reload) { reply(501, { ok: false, error: 'outside-spend cut-off change not supported' }); return; }
        try {
          await atomicConfigUpdate((/** @type {Record<string, any>} */ c) => { setOutsideSpendHidePercent(c, body.percent); });
        } catch (err) {
          const message = /** @type {Error} */ (err).message;
          const bad = err instanceof ConfigOpError;
          console.error('[TeamClaude] Outside-spend cut-off change failed:', message);
          reply(bad ? 400 : 500, { ok: false, error: bad ? message : 'outside-spend cut-off change failed; see the proxy log' });
          return;
        }
        try {
          await hooks.reload();
        } catch (err) {
          console.error('[TeamClaude] Reload after an outside-spend cut-off change failed:', /** @type {Error} */ (err).message);
          reply(500, { ok: false, error: 'saved to the config file, but the reload failed; see the proxy log' });
          return;
        }
        const percent = outsideSpendHidePercent(config);
        console.log(`[TeamClaude] Outside spend ${percent > 0 ? `at or below ${percent}% now hidden` : 'now shown at every share'} (dashboard)`);
        reply(200, { ok: true, outsideSpendHidePercent: percent });
        return;
      }

      // Client keys — what the dashboard's Clients page sends to make a key for
      // one of the operator's machines or agents, or to revoke one. `create`
      // {"name"} answers with the generated key, the only time the server says
      // it; `revoke` {"name"} drops every entry under that name. Both write the
      // config file under its lock and reload, since both auth gates read
      // proxy.clientKeys off the running config. The client-key refusal above
      // keeps both to the operator.
      if (req.method === 'POST' && (req.url === '/teamclaude/client-keys/create' || req.url === '/teamclaude/client-keys/revoke')) {
        const isCreate = req.url === '/teamclaude/client-keys/create';
        // Checked before the write, as /threshold does: a key saved but not
        // loaded would be refused by the gate until the next restart.
        if (!hooks.reload) {
          res.writeHead(501, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'client key changes not supported' }));
          return;
        }
        const body = await readControlJson(req, res);
        if (!body) return;
        /** @type {any} */ let result;
        try {
          await atomicConfigUpdate((/** @type {Record<string, any>} */ c) => {
            result = isCreate ? addClientKey(c, body.name) : revokeClientKey(c, body.name);
          });
        } catch (err) {
          const bad = err instanceof ConfigOpError;
          const message = /** @type {Error} */ (err).message;
          if (!bad) console.error('[TeamClaude] Client key change failed:', message);
          res.writeHead(bad ? 400 : 500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: bad ? message : 'client key change failed; see the proxy log' }));
          return;
        }
        try {
          await hooks.reload();
        } catch (err) {
          console.error('[TeamClaude] Reload after a client key change failed:', /** @type {Error} */ (err).message);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'saved to the config file, but the reload failed; see the proxy log' }));
          return;
        }
        // The name only: the key never reaches the log.
        console.log(`[TeamClaude] ${isCreate ? 'Created' : 'Revoked'} client key "${safeLine(result.name, 80)}" (control endpoint)`);
        // no-store: the create reply carries the key itself. A new key's
        // panel also gives Grok Build's local address (grokLocalBase).
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, ...result, ...(isCreate ? { grokLocal: grokLocalBase(config.proxy, boundHost(), req.socket.localPort || 0) } : {}) }));
        return;
      }

      // Show details: `{"name"}` answers with the key stored under that name,
      // so the operator can set up a client after the create panel is closed.
      // The key is in the config file already; this is no more than create
      // gave the same caller. A read of the running config: nothing is written.
      if (req.method === 'POST' && req.url === '/teamclaude/client-keys/show') {
        const body = await readControlJson(req, res);
        if (!body) return;
        /** @type {{ name: string, key: string }} */ let result;
        try {
          result = showClientKey(config.proxy, body.name);
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: /** @type {Error} */ (err).message }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, ...result, grokLocal: grokLocalBase(config.proxy, boundHost(), req.socket.localPort || 0) }));
        return;
      }

      // Connect your tools: the Clients page's card that points Claude Code,
      // the Codex CLI and Grok Build at this proxy (client-connect.js). It
      // edits files of the user the proxy runs as, so only a caller on this
      // machine may use it, with a key or without.
      if (req.url === '/teamclaude/clients/connect' && (req.method === 'GET' || req.method === 'POST')) {
        const reply = (/** @type {number} */ status, /** @type {any} */ body) => {
          res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify(body));
        };
        const refusal = req.tcClient ? CONNECT_CLIENT_KEY_REFUSAL
          : localCallerRefusal(req.headers, req.socket.remoteAddress, config.proxy, boundHost(),
            'only a caller on the machine the proxy runs on can change its client settings');
        if (refusal) { reply(403, { ok: false, error: refusal }); return; }
        const origin = loopbackOrigin(config.proxy, boundHost(), req.socket.localPort || 0);
        if (!origin) { reply(409, { ok: false, error: 'this proxy answers no loopback address, so a client on this machine could not reach it without a key' }); return; }
        if (req.method === 'GET') {
          reply(200, { ok: true, clients: await Promise.all(CLIENT_IDS.map(id => clientStatus(id, origin))) });
          return;
        }
        const body = await readControlJson(req, res);
        if (!body) return;
        const action = body.action;
        if (action !== 'connect' && action !== 'disconnect') { reply(400, { ok: false, error: 'action must be "connect" or "disconnect"' }); return; }
        if (!Array.isArray(body.clients) || !body.clients.length) { reply(400, { ok: false, error: `clients must list at least one of ${CLIENT_IDS.join(', ')}` }); return; }
        /** @type {import('./client-connect.js').ClientId[]} */ let ids;
        try {
          ids = parseClientIds(body.clients);
        } catch (err) {
          reply(400, { ok: false, error: /** @type {Error} */ (err).message });
          return;
        }
        const result = await connectQueue(() => runClientAction(action, ids, origin, { replace: body.replace === true }));
        const changed = result.clients.filter(c => !result.errors.some(e => e.id === c.id)).map(c => c.label);
        if (changed.length) console.log(`[TeamClaude] ${action === 'connect' ? 'Connected' : 'Disconnected'} ${changed.join(', ')} (dashboard)`);
        reply(200, { ok: !result.errors.length, ...result });
        return;
      }

      // MCP management endpoint — the tool-shaped face of this control plane,
      // off unless proxy.mcp says otherwise. The gates above are the same ones
      // the other /teamclaude/ routes pass, with one addition: a config with no
      // key at all admits every caller as authenticated, from any address and
      // without the rebinding check on key-less loopback requests — so
      // keylessMcpRefusal asks both here.
      // A trailing slash and a query string are matched too: this URL is typed
      // into a client by hand, and a near miss would fall through to the
      // forwarder below with a fleet credential attached.
      if (/^\/teamclaude\/mcp\/?(\?|$)/.test(req.url || '')) {
        const refusal = keylessMcpRefusal(req.headers, req.socket.remoteAddress, config.proxy, boundHost());
        if (refusal) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: refusal }));
          return;
        }
        await serveManagementMcp(req, res, { accountManager, config, hooks, client: req.tcClient, readBody: readControlBody });
        return;
      }

      // Every control route above matches an exact method and path, so a typo —
      // or just the wrong verb, `GET /teamclaude/reload` — fell through to the
      // forwarder: the request went upstream under a fleet account's credential
      // and the client got THAT server's 404 (#420). The prefix is ours, so
      // whatever under it no route claimed is answered here. Read on the
      // classification path like every other prefix test; `/tc-acct/` and an
      // absolute-form proxy URL do not start with it and are untouched.
      const controlPath = classificationPath(req.url);
      // Both prefixes: an encoded spelling of the new one (`/%74eamrouter/`)
      // escapes the rewrite above and must not reach the forwarder either.
      if (isControlPath(controlPath)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unknown teamclaude control route (check the path and the method)' }));
        return;
      }

      return forward(req, res);
    } catch (err) {
      reportFailure('[TeamClaude] Unhandled error:', err);
      // The window above throws for real: `getStatusExtra` is a hook the
      // application installs, and reload/switch reach the account manager.
      answerUnhandled(res);
    }
  };

  // Resolved per call, not captured. This server is built before `tui.start()`
  // replaces `console.error` with the activity log, so handing a collaborator
  // the function object binds the pre-TUI console — and everything the two
  // below report (egress holds, CONNECT refusals, tunnel and MITM failures)
  // happens at request time, long after the swap, on a terminal the alternate
  // screen has already covered.
  const logLine = (/** @type {string} */ line) => console.error(line);

  // Opt-in egress pin: null unless config.egress.pin is set, and then shared by
  // the base listener and the MITM one so both honour the same hold.
  const egress = createEgressGuard(config, logLine);
  const forward = createProxyRequestListener({ accountManager, upstream, logDir, hooks, sx, holdMs, config, egress, clientUsage, dimensionUsage, drain });
  const server = http.createServer(requestHandler);
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  moveClientsOnDrain(server, drain, ['connect', 'upgrade']);

  // What bounds a directory of one-shot dumps is deleting the expired ones, not
  // rotating a growing file. Swept once at startup, because a backlog is usually
  // already sitting behind the restart that enables this, then on a timer. The
  // interval is unref'd so it never holds the process open.
  if (logDir) {
    const sweep = () => {
      // The message names the setting that stops it: the proxy self-updates, so
      // the first sweep can arrive with a release the operator never read about.
      const hours = resolveLogRetentionHours(config);
      return sweepRequestLogs(logDir, hours)
        .then((n) => {
          if (n) console.log(`[TeamClaude] Removed ${n} expired request log(s) from ${logDir} (logRetentionHours=${hours}, set 0 to keep them)`);
        })
        .catch(() => {});
    };
    sweep();
    const sweepTimer = setInterval(sweep, LOG_SWEEP_INTERVAL_MS);
    sweepTimer.unref();
    server.on('close', () => clearInterval(sweepTimer));
  }

  // Forward-proxy support (always on, so multiple claude instances can use
  // either ANTHROPIC_BASE_URL or HTTPS_PROXY against the same server). A CONNECT
  // to the upstream host is a transparent MITM relay (rewrite only auth); the
  // test host is answered locally; anything else is blind-tunneled. Certs are
  // minted lazily on the first intercepted CONNECT.
  // Every host the leaf must cover, not just the Anthropic upstream: a Codex
  // account is reached on chatgpt.com, and MITM cannot intercept a host its
  // certificate does not name. Taken here, when the proxy starts; the leaf is
  // read for it at the first intercepted CONNECT, and every terminating server
  // presents that one. Re-minted for a host that an account added later needs,
  // it would come with a new CA (see ensureCerts), so it stays as read, and the
  // connect handler checks a host off this list against the names on it. A
  // start renews a stored chain that falls short, if the port is free
  // (index.js).
  const mitmHostList = mitmHosts(config);
  let certsPromise = null;
  const ensureLeaf = async () => {
    // Reset the memo on failure so a transient cert error doesn't wedge the MITM
    // path permanently (a cached rejected promise would re-throw on every CONNECT).
    certsPromise ||= ensureCerts(mitmHostList).catch((err) => { certsPromise = null; throw err; });
    const c = await certsPromise;
    return { key: c.leafKeyPem, cert: c.leafCertPem };
  };
  server.on('connect', createConnectHandler({ config, accountManager, ensureLeaf, leafHosts: mitmHostList, logDir, hooks, log: logLine, sx, egress, clientUsage, dimensionUsage, drain }));
  // Remote Control's real-time channel is a WebSocket, not a request/response
  // call — Node fires 'upgrade' for that handshake, never 'request', so it
  // needs its own listener (base-URL routing path; the MITM path wires the
  // same relayUpgrade onto its own terminating server in mitm.js).
  // Guarded like requestHandler and the connect handler are: this process
  // exits on any uncaught throw (see crash-log.js), and a listener handed a raw
  // socket has nothing else standing between a bad handshake and that exit.
  server.on('upgrade', (req, socket, head) => {
    try {
      // The upgrade handshake never reaches requestHandler, so it does not
      // inherit the key gate above — it has to ask for itself. Without this a
      // WebSocket handshake is an unauthenticated relay to `upstream`: the
      // handshake carries no pooled credential (relayUpgrade forwards the
      // client's own headers), so it is not a way to spend the fleet's quota,
      // but it is a way to reach the upstream on this host's address and
      // bandwidth. A deployment on a public hostname hands that to anyone.
      const auth = resolveUpgradeAuth(req, socket, config.proxy, boundHost());
      if (!auth.ok) {
        // Logged as well as answered: a WebSocket client discards the status
        // line, so the 401 alone leaves an operator with a channel that is
        // silently dead — the same shape as the outage this gate could cause if
        // a client turns out not to send the key.
        console.log(`[TeamClaude] WebSocket upgrade refused (no proxy key) from ${safeLine(/** @type {import('node:net').Socket} */ (socket)?.remoteAddress || 'unknown')} for ${safeLine(req.url)}`);
        try { socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); } catch { /* already gone */ }
        socket.destroy();
        return;
      }
      // The identity the gate resolved rides along, as it does on the request
      // path (req.tcClient): a handshake authenticated with a client key is
      // attributed to that client, or it is a channel the operator cannot see
      // under `clients` at all (#325).
      relayUpgrade(req, socket, head, upstream, sx, { client: auth.client, clientUsage, stripOverage: shouldStripOverageHeaders(config), strip: usageDimensionHeaderNames(config.proxy) });
    } catch (err) {
      console.error(`[TeamClaude] WebSocket upgrade handler failed for ${safeLine(req?.url)}: ${err?.message || err}`);
      try { socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch { /* already gone */ }
      socket.destroy();
    }
  });

  return server;
}

/**
 * Whether a control-plane POST did NOT come from a cross-origin web page.
 *
 * `Sec-Fetch-Site` stays authoritative where the browser supplies it: only
 * `same-origin` and `none` pass. A browser sends fetch metadata only to a
 * potentially trustworthy URL (https, or http on loopback), so a dashboard
 * opened over plain http at a LAN address never carries it, and a filtering
 * proxy can strip it anywhere. The Origin-only fallback therefore accepts an
 * exact scheme/host/port match with the request authority when that authority
 * is verified to name this listener. Loopback and the
 * configured non-wildcard bind address use isLocalHostHeader; a wildcard bind
 * can still prove a LAN authority from the socket's actual local address.
 *
 * The dashboard's buttons are browser-issued same-origin calls and are
 * admitted by the Sec-Fetch-Site branch alone, where the browser sends it.
 * Browsers send fetch metadata only to https and localhost, though, so the
 * dashboard opened at a plain-http address of another machine (a Tailscale or
 * LAN IP) sends Origin with no Sec-Fetch-Site. That request is admitted when
 * `keyed` (it presented a configured proxy key) and its Origin names the very
 * Host it was sent to. The key is what carries the trust: it is not a cookie
 * the browser attaches by itself, and a page on another site has no way to
 * read it out of the dashboard's storage, so a cross-site page cannot send
 * it; the Origin match keeps even a keyed page on another origin out. A
 * key-less (loopback-exempt) request with an Origin is still refused: that is
 * the case this gate exists for.
 *
 * Non-browser callers (curl, the CLI, `teamclaude attach`) send neither and are
 * unaffected.
 * @param {{ headers: Record<string, any> }} req
 * @param {{ keyed?: boolean, allowExact?: boolean, boundHost?: string|null }} [opts]
 */
export function isSameOriginControlRequest(req, { keyed = false, allowExact = true, boundHost = null } = {}) {
  const site = req.headers['sec-fetch-site'];
  if (site) return site === 'same-origin' || site === 'none';
  if (!req.headers.origin) return true;
  return (keyed && originIsHost(req.headers.origin, req.headers.host))
    || (allowExact && hasExactRequestOrigin(req, authority => isLocalHostHeader(authority, boundHost)));
}

/**
 * Whether an Origin header names the same scheme-less host:port as the Host
 * header the request was sent with.
 * @param {unknown} origin
 * @param {unknown} host
 */
function originIsHost(origin, host) {
  if (typeof origin !== 'string' || typeof host !== 'string' || !host) return false;
  try {
    const u = new URL(origin);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.host.toLowerCase() === host.trim().toLowerCase();
  } catch {
    return false;
  }
}

// Names a browser can reach this machine by. `::ffff:127.0.0.1` is how a
// dual-stack listener reports loopback and is accepted for symmetry with
// isLoopbackAddr, though no browser writes it in a URL.
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '::ffff:127.0.0.1']);
// Binding to a wildcard says nothing about what name reaches us, so it does
// not widen the set.
const WILDCARD_BINDS = new Set(['0.0.0.0', '::', '']);

// The hostname part of a Host header (or a bind address): port stripped, IPv6
// brackets removed, lowercased. null when the value cannot be one.
function hostnameOf(host) {
  const h = String(host).trim().toLowerCase();
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end < 0 ? null : h.slice(1, end);
  }
  // A bare IPv6 address (how config.proxy.host spells one) has several colons
  // and no port to strip; a `name:port` has exactly one.
  const colon = h.indexOf(':');
  if (colon >= 0 && h.indexOf(':', colon + 1) >= 0) return h;
  return colon >= 0 ? h.slice(0, colon) : h;
}

/**
 * Whether a request's Host header names this proxy, for the DNS-rebinding
 * check on key-less loopback requests.
 *
 * Accepted: localhost, 127.0.0.1, ::1 (bracketed or not), and the address the
 * proxy is bound to (`config.proxy.host`) unless that is a wildcard. Port and
 * case are ignored.
 *
 * A MISSING Host header is accepted. Only an HTTP/1.0 client can omit it (Node
 * rejects an HTTP/1.1 request without one before this code runs), and no
 * browser speaks HTTP/1.0 — while a hand-rolled local tool might. Refusing it
 * would break that tool without closing anything.
 */
export function isLocalHostHeader(host, /** @type {string|null} */ bindHost = null) {
  if (host == null || host === '') return true;
  const name = hostnameOf(host);
  if (name == null) return false;
  if (LOCAL_HOSTNAMES.has(name)) return true;
  const bound = typeof bindHost === 'string' ? hostnameOf(bindHost) : null;
  return bound != null && !WILDCARD_BINDS.has(bound) && bound === name;
}

// Read a control-endpoint body as text. Capped far below the proxied request
// path (64 KiB here; 64 MiB there by default, see resolveMaxBodyBytes): these
// endpoints carry a couple of fields, so anything larger is a mistake or an
// attack and buffering it whole would be the wrong answer either way.
async function readControlBody(req, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * A control route's JSON body, or null after answering the request itself:
 * 413 for one too large, 400 for one that is not JSON. An empty body is `{}`.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @returns {Promise<Record<string, any> | null>}
 */
async function readControlJson(req, res) {
  try {
    const parsed = JSON.parse(await readControlBody(req) || '{}');
    // JSON.parse('null') and '"x"' are values too, and a field read off them throws.
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (err) {
    const tooLarge = /** @type {Error} */ (err).message === 'body too large';
    res.writeHead(tooLarge ? 413 : 400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: tooLarge ? 'request body too large' : 'invalid request body' }));
    return null;
  }
}

/**
 * Resolve an account pin to an index, or null.
 *
 * Accepted forms, first match wins:
 *   - `accountUuid/orgUuid` — fully qualified, the only form that distinguishes
 *     one person's accounts across several orgs
 *   - `accountUuid`
 *   - `orgUuid`
 *   - the display name (`email` or `email (Org)`), or the bare email
 *
 * UUIDs are the identity to use for anything scripted or long-lived: display
 * names are rewritten in place when an email gains a second org (see
 * accountsCommand), so a name is a convenience, not an identifier.
 *
 * The rotation index is deliberately NOT accepted. It is array position, so
 * deleting an account would silently repoint every later pin at a DIFFERENT
 * account — a wrong-account misroute rather than an honest failure.
 */
export function resolveAccountPin(accountManager, token) {
  const accounts = accountManager.accounts || [];
  const norm = (s) => (s || '').trim().toLowerCase();
  const t = norm(token);
  if (!t) return null;

  const at = (pick) => accounts.findIndex(a => norm(pick(a)) === t);
  const qualified = accounts.findIndex(a => a.accountUuid && a.orgUuid
    && `${norm(a.accountUuid)}/${norm(a.orgUuid)}` === t);

  for (const i of [
    qualified,
    at(a => a.accountUuid),
    at(a => a.orgUuid),
    at(a => a.name),
    at(a => (a.name || '').split(' (')[0]), // display name minus the org suffix
  ]) if (i >= 0) return i;

  return null;
}

/**
 * The account a single-account control names, narrowed by provider and org.
 *
 * A name alone can name two accounts: one email can hold a Claude and a Codex
 * login, or seats in two orgs. resolveAccountPin takes the first match, which
 * for a refresh would read one account's quota and report it on the other's
 * card. So the caller may say which provider and org it means, and a name that
 * still matches more than one account is refused rather than guessed.
 *
 * @param {any} accountManager
 * @param {{ account: string, provider?: unknown, org?: unknown }} query
 * @returns {{ index: number } | { ambiguous: true } | null}
 */
export function resolveAccountTarget(accountManager, { account, provider, org }) {
  const norm = (/** @type {any} */ s) => (typeof s === 'string' ? s.trim().toLowerCase() : '');
  const wantProvider = norm(provider);
  const wantOrg = norm(org);
  /** @type {{ a: any, i: number }[]} */
  const pool = (accountManager.accounts || [])
    .map((/** @type {any} */ a, /** @type {number} */ i) => ({ a, i }))
    .filter((/** @type {{ a: any, i: number }} */ { a }) => (!wantProvider || providerOf(a) === wantProvider)
      && (!wantOrg || norm(a.orgName) === wantOrg || norm(a.orgUuid) === wantOrg));
  const hit = resolveAccountPin({ accounts: pool.map(p => p.a) }, account);
  if (hit == null) return null;
  // The two name levels resolveAccountPin falls back to; a uuid match is unique.
  const t = norm(account);
  const exact = pool.filter(({ a }) => norm(a.name) === t);
  const bare = pool.filter(({ a }) => norm((a.name || '').split(' (')[0]) === t);
  const sameName = exact.length ? exact : bare;
  if (sameName.length > 1 && sameName.includes(pool[hit])) return { ambiguous: true };
  return { index: pool[hit].i };
}

/**
 * Resolve a pin that may name several accounts, in order, to their indices, or
 * null when any name matches no account.
 *
 * `a,b,c` pins a session to `a` and names where a request goes when upstream
 * billing refuses the account it is on: the next listed API-key account (see
 * advancePinPastBilling). A list headed by a subscription is walked for quota
 * instead (pickFromSubscriptionList). The whole string is tried as one name first, so a pin
 * that resolves today, a display name with a comma in its org included, still
 * names that one account. Every name of a list has to match, for the reason an
 * unknown single name is refused: a typo that quietly shortened the list would
 * end a run the operator gave somewhere to go. A repeated name counts once.
 *
 * @param {any} accountManager  an AccountManager, or anything with its `accounts`
 * @param {string} token
 * @returns {number[]|null}
 */
export function resolvePinList(accountManager, token) {
  const whole = resolveAccountPin(accountManager, token);
  if (whole != null) return [whole];
  const names = String(token ?? '').split(',');
  if (names.length < 2) return null;
  /** @type {number[]} */
  const indices = [];
  for (const name of names) {
    const i = resolveAccountPin(accountManager, name);
    if (i == null) return null;
    if (!indices.includes(i)) indices.push(i);
  }
  return indices;
}

/**
 * Move a request pinned to a list (resolvePinList) off an account upstream
 * billing has refused, to the next account the list names. Called before each
 * selection: right after a billing refusal the account is in its cooldown and
 * this request has tried it, and a later request finds it still cooling and
 * never sends it the refusal again. Once the cooldown is over, one request tries
 * the account again.
 *
 * API-key accounts only, on both sides: a subscription is never left or reached
 * this way, whatever the list names. The next account is of the same provider,
 * outside its own billing cooldown and not capped; the ones passed over are
 * dropped from the list for this request. A pin that names one account never
 * gets here. Nothing here is rotation: the cursor, session placement and every
 * other account are untouched, as for any pin.
 *
 * @param {Record<string, any>} ctx
 * @param {import('./account-manager.js').AccountManager} accountManager
 */
function advancePinPastBilling(ctx, accountManager) {
  if (!ctx.pinChain?.length || !accountManager.isBillingRejected(ctx.pinnedIndex)) return;
  const from = accountManager.accounts[ctx.pinnedIndex];
  if (from?.type !== 'apikey') return;
  while (ctx.pinChain.length) {
    // The list holds the accounts themselves, as the pin does (see the
    // listener): one removed since the pin was resolved reads -1 and is passed
    // over.
    const next = ctx.pinChain.shift();
    if (next.index < 0 || next.type !== 'apikey' || providerOf(next) !== providerOf(from)
        || accountManager.isBillingRejected(next.index) || accountManager.capBars(next, ctx.model, ctx.advisorModel, { pinned: true })) continue;
    // Named once per refusal, next to markBillingRejected's line; a request that
    // only passes a cooling account by is not worth a line each.
    if (ctx.tried.has(from)) {
      console.error(`[TeamClaude] Pinned account "${safeLine(from.name, 64)}" refused for billing; this request moves to "${safeLine(next.name, 64)}", the next account its pin names`);
    }
    ctx.pinnedAccount = next;
    ctx.pinnedIndex = next.index;
    return;
  }
}

/**
 * Whether this request is pinned to a list headed by a subscription, the list
 * pickFromSubscriptionList walks.
 * @param {Record<string, any>} ctx
 */
function isSubscriptionList(ctx) {
  return !!ctx.pinList && ctx.pinList[0].type !== 'apikey';
}

/**
 * Point a request pinned to a list of subscriptions (resolvePinList) at the
 * listed account it goes to now. Called before each selection, so a quota
 * rejection, which marks the account and comes back here, moves the request on.
 *
 * The first listed subscription that can serve it under its switch threshold;
 * failing that, the first one past the threshold only, since a pin may spend to
 * its cap (pinListChoice); failing that, the first one not yet tried, as a pin
 * to that one account would. Chosen again, by the same rule, only once the
 * account it is on cannot take it: a quota rejection, a token that could not be
 * renewed, a hold another request armed while this one waited, a removal.
 * Accounts this request has tried are passed over, so the list ends as a pin to
 * its last account does. Only subscriptions of the
 * head's provider: an API key the list names is never reached this way, and a
 * list headed by an API key keeps advancePinPastBilling's contract. Never an
 * account the list does not name.
 *
 * @param {Record<string, any>} ctx
 * @param {import('./account-manager.js').AccountManager} accountManager
 */
function pickFromSubscriptionList(ctx, accountManager) {
  if (!isSubscriptionList(ctx)) return;
  const list = ctx.pinList;
  // Chosen once per request, then held: a retry on the same account (a
  // transient 429, a 5xx, a fresh egress) stays on it, as a pin's would, even
  // when the answer it got put the account past its threshold. Only an account
  // this request can no longer use (tried, or removed) is chosen again.
  const from = ctx.pinnedAccount;
  if (ctx.pinListChosen && from && from.index >= 0 && !ctx.tried.has(from)) return;
  ctx.pinListChosen = true;
  const open = list.filter((/** @type {Record<string, any>} */ a) => a.index >= 0 && a.type !== 'apikey'
    && providerOf(a) === providerOf(list[0]) && !ctx.tried.has(a));
  if (!open.length) return;
  const next = accountManager.pinListChoice(open, ctx.model, ctx.advisorModel) ?? open[0];
  if (next === from) return;
  if (from && ctx.tried.has(from)) {
    console.log(`[TeamClaude] Pinned account "${safeLine(from.name, 64)}" cannot serve; this request moves to "${safeLine(next.name, 64)}", the next account its pin names`);
  }
  ctx.pinnedAccount = next;
  ctx.pinnedIndex = next.index;
}

/**
 * What actually went wrong on a failed connect, as a string worth printing.
 *
 * Node's happy-eyeballs dialer (`autoSelectFamily`, on by default across the
 * versions this package supports; `package.json` declares `node >=20`, measured
 * here on 24) reports a connect where every address failed as an AggregateError.
 * Node builds that error with an empty `message`; the per-address reasons are in
 * `.errors`. Any multi-address host reaches this, and the upstream is one, so
 * `err.message` prints nothing for the failure operators most need to read.
 *
 * Looked for one level down as well, because `TEAMCLAUDE_UPSTREAM_GLOBAL_FETCH`
 * routes through global fetch, which wraps the same failure in a TypeError whose
 * own message is the equally unhelpful "fetch failed".
 *
 * The `err.message` fallback is required: with `autoSelectFamily` off, and on
 * every single-address failure, the reason arrives as a plain Error in
 * `message`. It also covers a wrapper whose `.cause` carries no reasons.
 */
export function describeConnectError(err) {
  const reasons = (e) => (Array.isArray(e?.errors) ? e.errors.map(c => c?.message).filter(Boolean) : []);
  const own = reasons(err);
  // A wrapper with a non-aggregated cause (global fetch's TypeError('fetch
  // failed') around a single-address connect error) still says only 'fetch
  // failed' by itself; the cause's message is the reason.
  return (own.length ? own : reasons(err?.cause)).join('; ') || err?.cause?.message || err?.message;
}

// Paths that must reach upstream with the client's own credential (never a
// rotated account token): the Remote Control channel and attachment transfers.
// teamclaude applies its account logic (rotation, exhaustion, token injection)
// ONLY to hosts it manages — the Anthropic upstream. Anything else must be
// forwarded transparently, never hijacked into "all accounts exhausted". For
// HTTPS this is already true (the CONNECT tunnel in mitm.js blind-relays
// non-upstream hosts). This is the plain-HTTP counterpart: a tool honoring
// HTTP_PROXY sends an ABSOLUTE-form request (`GET http://host/path`), which
// otherwise gets misrouted to Anthropic. Blind-relay it to its target with the
// client's own headers — no account selection, no token injection,
// content-encoding passed through (a transparent forward proxy). Anthropic is
// HTTPS-only, so in practice this only ever sees third-party hosts.
export function relayHttpForward(req, res, stripOverage = false, /** @type {Record<string, any>|null} */ proxyConfig = null) {
  let target;
  try { target = new URL(req.url); } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Malformed forward-proxy URL' } }));
    return;
  }
  // Destination policy, same as the CONNECT tunnel's (forward-target.js): a
  // relay may not target this machine's loopback, the unspecified address, or
  // link-local. `GET http://127.0.0.1:<our port>/teamclaude/status` would
  // otherwise arrive at our own listener from a loopback socket and pass the
  // API-key gate as a local caller. Refused by literal name here; the guarded
  // lookup below refuses by resolved address, so a DNS alias for 127.0.0.1 does
  // not get past either. Launched clients carry NO_PROXY for loopback, so no
  // legitimate request is lost.
  const hostname = target.hostname.replace(/^\[|\]$/g, '');
  const refuse = (why) => {
    console.error(`[TeamClaude] HTTP forward to ${target.host} refused: ${why}`);
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'permission_error', message: `Forward to ${target.host} refused: ${why}` } }));
  };
  const refused = forwardRefusal(hostname, null, req.socket);
  if (refused) { refuse(refused); return; }

  const transport = target.protocol === 'http:' ? http : https;
  /** @type {import('node:http').OutgoingHttpHeaders} */
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    const lk = key.toLowerCase();
    // Drop hop-by-hop + proxy-control headers; `host` is reset from the target.
    if (lk.startsWith(':') || HOP_BY_HOP_HEADERS.has(lk) || isProxyForwardedHeader(lk) || lk === 'proxy-connection') continue;
    // x-api-key may authenticate to this proxy or to the destination API.
    // Consume our own keys, preserving unrelated application credentials. With
    // no usable key configured every value "resolves", so that case keeps it.
    if (lk === 'x-api-key' && !resolveClientAuth(proxyConfig, undefined).ok
      && resolveClientAuth(proxyConfig, value).ok) continue;
    headers[key] = value;
  }

  const upstreamReq = transport.request(target, { method: req.method, headers, lookup: guardedLookup(req.socket) }, (upstreamRes) => {
    const responseHeaders = {};
    for (const [key, value] of Object.entries(upstreamRes.headers)) {
      if (CONNECTION_SPECIFIC_HEADERS.has(key)) continue;
      if (stripOverage && isOverageHeader(key)) continue;
      responseHeaders[key] = value;
    }
    res.writeHead(upstreamRes.statusCode, responseHeaders);
    upstreamRes.pipe(res);
  });
  upstreamReq.on('error', (/** @type {CodedError} */ err) => {
    if (err.code === FORBIDDEN_FORWARD) { refuse(err.message); return; }
    console.error(`[TeamClaude] HTTP forward to ${target.host} failed:`, describeConnectError(err));
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'proxy_error', message: 'Upstream unreachable' } }));
    }
  });
  res.on('close', () => upstreamReq.destroy());
  if (['GET', 'HEAD'].includes(req.method)) upstreamReq.end();
  else req.pipe(upstreamReq);
}

// Paths relayed with the CLIENT's own credential, never a rotated account token.
// Everything under /api/oauth/ is the client's identity/control plane — profile
// ("who am I"), file uploads, and whatever Claude Code adds next — not inference.
// Injecting a fleet token here makes Claude Code believe it IS the rotated
// account: the cached oauthAccount profile gets overwritten with a stranger's
// identity, the Claude-in-Chrome extension refuses to pair ("token belongs to a
// different account than the one you're logged in as"), Remote Control binds to
// the wrong account, and artifacts get published under it. Observed on a live
// fleet; the whole prefix is the fix, not a growing allowlist of sub-paths.
// Artifacts (deploy, read, list, comments) are served under /api/frame/*, owned
// by the client's user like the identity plane above; a rotated account's token
// sees them as not found. The Artifact tool's MCP server, /api/artifacts/mcp,
// answers for the same user: rotated, each call listed another account's.
//
// The claude.ai connector list (/v1/mcp_servers) is the same plane. Claude Code
// calls each listed connector on mcp-proxy.anthropic.com, a host this proxy
// blind-tunnels, so those calls always carry the client's own credential. A
// list fetched under a rotated account names THAT account's connector ids, and
// mcp-proxy answers each one "Server not found" under the client's login: the
// session starts without its claude.ai connectors whenever rotation is off the
// client's own account.
//
// The Remote Control bridge is the same plane under other prefixes. Since
// Claude Code 2.1.287 `claude remote-control` honours HTTPS_PROXY
// (anthropics/claude-code#97352), so its control calls arrive here too:
// /v1/environments/* registers the machine, polls it for work, acks and
// heartbeats that work, reconnects and takes the machine offline;
// /v1/sessions creates the sessions it serves and /v1/sessions/* drives them;
// /v2/session_ingress/* and /v2/ccr-sessions/* are the session-scoped
// endpoints those sessions use (MCP servers among them). Under a rotated token
// the machine was registered under whichever account rotation picked, a
// different org on each restart, and creating the session then answered 404.
// The work poll drew a 401 from every account in turn: its bearer is the
// environment secret that registration returned, not an OAuth token, so a
// fleet token in its place can only be refused (ack and heartbeat carry the
// work's session-ingress token the same way). Observed on a live fleet: 1286
// "token rejected" lines in the 4h after the 2.1.287 update, against 31 in
// the 24h before. The two /v1 prefixes also serve the public Managed Agents
// API, whose environments and sessions belong to the organization that
// created them, so rotation could not serve those across a multi-org pool
// either.
//
// Each entry ends in '/', so it stops at a segment boundary: `/v1/sessions/`
// does not take `/v1/sessionsX`. The entry without that slash, the collection
// itself, matches as well, since a session is created with a bare
// POST /v1/sessions (classificationPath has already dropped any `?beta=true`).
// Trusted-device enrollment must use the same login as Remote Control. A
// pooled token enrolls the device under a different account, so the bridge
// rejects it even after the client signs in again (observed with CC 2.1.322).
//
// The privacy consents are the client login's as well. Claude Code asks on its
// own, in the background, whether a checkup is due
// (GET /v1/privacy-consents/checkup), and the 2.1.332 bundle also builds
// POST /v1/privacy-consents/check and PUT /v1/privacy-consents: all of it is
// about the person signed in to that client, not about whichever account
// rotation picked. An inference-only token cannot ask either: a long-lived
// one, asked directly, draws 401 `oauth_scope_insufficient` there. Through the
// proxy that 401 took the account out of rotation as rejected, and the
// failover did the same to the next one: one idle session emptied a pool of
// three long-lived logins every six hours (#795). The scope-denial retry does
// not see this refusal: it reads a 403 with `error.details.error_code`, and
// this one is a 401 with `error.reason`.
const CLIENT_CREDENTIAL_PATHS = [
  '/api/auth/trusted_devices/',
  '/v1/privacy-consents/',
  '/v1/code/', '/api/oauth/', '/api/frame/', '/api/artifacts/', '/v1/pages/', '/v1/mcp_servers/', '/v1/environments/', '/v1/sessions/', '/v2/session_ingress/', '/v2/ccr-sessions/',
];

// Bootstrap, policy, feature flags and registry access belong to the client
// login by default. Inference-only upstreams do not implement these endpoints.
// Their answer describes the credential that asks, so `proxy.controlPlane:
// "pool"` sends them through account selection instead, for a login on a
// lighter plan than the pooled accounts.
const CONTROL_PLANE_PATHS = [
  '/api/claude_cli/', '/api/claude_code/policy_limits/', '/api/claude_code_grove/', '/api/claude_code_penguin_mode/',
  '/api/eval/', '/api/eval-authed/', '/mcp-registry/v0/servers/', '/api/web/domain_info/',
];

/**
 * Whether a classified path goes out on the client's own credential: below an
 * entry of CLIENT_CREDENTIAL_PATHS, or of CONTROL_PLANE_PATHS unless
 * `proxy.controlPlane` is "pool", or the collection that entry names.
 * @param {string} path
 * @param {Record<string, any>|null|undefined} config  read per request
 */
function isClientCredentialPath(path, config) {
  const under = (/** @type {string[]} */ paths) => paths.some((p) => path.startsWith(p) || path === p.slice(0, -1));
  return under(CLIENT_CREDENTIAL_PATHS) || (config?.proxy?.controlPlane !== 'pool' && under(CONTROL_PLANE_PATHS));
}

/**
 * The authority a request was addressed to, as the client wrote it: the
 * `:authority` pseudo-header under HTTP/2 (the compat layer exposes it as
 * `req.authority`, falling back to `host`), the Host header under HTTP/1.
 * Under a terminated MITM tunnel that is the CONNECT target as the client sees
 * it; on the base listener it is this proxy's own address.
 * @param {any} req
 * @returns {string|undefined}
 */
export function requestAuthority(req) {
  return req?.authority || req?.headers?.host || req?.headers?.[':authority'];
}

/**
 * The hostname inside an authority (`chatgpt.com:443`, `CHATGPT.COM.`), or null.
 * @param {unknown} authority
 */
function hostOfAuthority(authority) {
  if (typeof authority !== 'string' || !authority) return null;
  // Lower-cased by the parser; a trailing dot is the same name, as in a CONNECT.
  try { return new URL(`http://${authority}`).hostname.replace(/\.$/, '') || null; } catch { return null; }
}

/**
 * Where a request that arrived on ANOTHER provider's intercepted host, but is
 * not that provider's inference, is relayed with the client's own credential —
 * or null when the request is ours to route.
 *
 * MITM terminates every intercepted host on one server, and the request path
 * routes by its PATH (providerForRequest): `/backend-api/codex/*` is Codex,
 * everything else is Anthropic. That left every other request a Codex client
 * makes on chatgpt.com — codex-cli 0.156's workspace discovery
 * (`/backend-api/wham/accounts/check`), its plugin, MCP and settings calls —
 * classified as Anthropic and sent to api.anthropic.com with a pooled Claude
 * token, which answered 404; 0.156 refuses to start on that (#492). None of
 * it is inference, and all of it belongs to the client's own ChatGPT login, so
 * it goes to the host the client asked for, headers intact, the way
 * `/v1/oauth/token` is relayed raw.
 *
 * The origin is the one that provider's accounts are reached at: the provider
 * default (https://chatgpt.com) unless an account overrides `upstream`, in
 * which case that gateway stands in for the host and gets the lot. Only a host
 * this config intercepts qualifies — the rule hostMode applies to the CONNECT —
 * and never the default provider's, whose traffic is routed as it always was.
 *
 * @param {{ authority: string|undefined, url: string|undefined, config: any, accounts?: any[] }} opts
 * @returns {string|null}
 */
export function clientPassthroughOrigin({ authority, url, config, accounts = [] }) {
  const host = hostOfAuthority(authority);
  if (!host) return null;
  const provider = providerForHost(host);
  if (!provider || provider === DEFAULT_PROVIDER) return null;
  if (!interceptHostsFor(config?.accounts || []).includes(host)) return null;
  if (providerForRequest(url || '/', host) === provider) return null;
  const sample = accounts.find((a) => providerOf(a) === provider) || null;
  return upstreamFor(sample || { provider }, null);
}

// Claude Code's session id is a UUID, but other clients tag sessions too, so
// the shape is a conservative charset rather than the UUID grammar: wide enough
// that a non-UUID client keeps its session tracking, tight enough that nothing
// odd gets in. The value becomes a Map key in the session tracker (the length
// cap is what bounds that map per client) and a column in the TUI, where Node's
// header parser would otherwise let C1 control bytes through untouched.
export const SESSION_ID_SHAPE = /^[A-Za-z0-9._-]{1,128}$/;

/** The session id a request carries, or null when the header is absent or
 *  malformed — a malformed one is treated as no session, not rejected.
 *
 *  Claude Code sends `x-claude-code-session-id`, the Codex CLI `session-id`
 *  and Grok Build `x-grok-session-id` (empty until its run has an id, which
 *  the shape check reads as no session). Reading only the first left every
 *  Codex request untagged, so `distributeSessions` had nothing to place and a
 *  Codex pool stayed on one account until the switch threshold. A specific
 *  header wins when one is present: `session-id` is generic enough for a proxy
 *  in front to set. */
export function clientSessionId(headers) {
  const raw = headers['x-claude-code-session-id'] ?? headers['x-grok-session-id'] ?? headers['session-id'];
  return typeof raw === 'string' && SESSION_ID_SHAPE.test(raw) ? raw : null;
}

/**
 * Build the core proxy request listener — buffer the body, then forward with
 * account selection + retry (forwardRequest). Shared by the base HTTP server and
 * the MITM's terminating h2/h1 server, so both get identical buffering, model-
 * aware routing, and retry-on-quota behavior. Control endpoints (status/reload)
 * and the proxy-API-key gate live in the base server's wrapper, not here.
 */
/**
 * The activity callbacks this listener reports through, all optional. The rest
 * of the hooks object (reload, probeQuota, ...) passes through untyped. The
 * text in each `info` comes from the client, so a consumer sanitises what it
 * draws.
 *
 * onRequestModel runs up to twice for one request: with the model as soon as it
 * is peeked from the stream, then with the model and effort once the whole body
 * is in, when the request set an effort. onRequestEnd's info carries the same
 * `model` and `effort`, null or absent where the request ended before either
 * was read.
 *
 * @typedef {{
 *   onRequestStart?: (id: number, info: Record<string, any>) => void,
 *   onRequestModel?: (id: number, info: { model: string|null, effort?: string|null }) => void,
 *   onRequestRouted?: (id: number, info: Record<string, any>) => void,
 *   onRequestEnd?: (id: number, info: Record<string, any>) => void,
 * } & Record<string, any>} ActivityHooks
 */
// The header a caller reads its own request id from, and the one the proxy echoes
// back on every response from the forwarding listener. The echoed value is the
// caller's when it is a plain token, and a fresh UUID otherwise. It is for
// correlation only: never identity, never a dedup key, never a routing input.
export const CORRELATION_HEADER = 'x-teamclaude-request-id';
const CALLER_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * @param {Record<string, any>|null|undefined} headers
 * @returns {string}
 */
export function callerRequestId(headers) {
  // Node joins a repeated header with ", ", so a duplicate fails the pattern on
  // its own. The typeof check covers any value that is not a single string.
  const value = headers?.['x-request-id'];
  return typeof value === 'string' && CALLER_REQUEST_ID.test(value) ? value : randomUUID();
}

// Shared by every listener in the process, not kept per listener: the activity
// hooks key their rows by this id, and the MITM builds one listener per cached
// (pin, client) server, so a per-listener counter would hand out the same id to
// two requests that are in flight at once.
let lastRequestId = 0;

/**
 * @param {Object} opts
 * @param {Object} opts.accountManager
 * @param {string} opts.upstream
 * @param {string|null} [opts.logDir]
 * @param {ActivityHooks} [opts.hooks]
 * @param {Object|null} [opts.sx]
 * @param {number} [opts.holdMs]
 * @param {Object} [opts.config]  the live config object; read per request, never copied
 * @param {string|null} [opts.forcedPin]
 * @param {Object|null} [opts.egress]
 * @param {Object|null} [opts.clientUsage]
 * @param {string|null} [opts.forcedClient]
 * @param {Object|null} [opts.dimensionUsage]
 * @param {import('./drain.js').DrainState|null} [opts.drain]  the shared drain state (drain.js); a listener made without one keeps its own, which never drains
 */
export function createProxyRequestListener({ accountManager, upstream, logDir = null, hooks = {}, sx = null, holdMs = 0, config = {}, forcedPin = null, egress = null, clientUsage = null, forcedClient = null, dimensionUsage = null, drain = null }) {
  const drainState = drain ?? createDrainState();
  hooks = withRequestEvents(hooks, accountManager);
  return async (req, res) => {
    // Set before anything else, so every response from this listener carries the
    // id, the refusals below included. setHeader rather than an object in a later
    // writeHead: Node merges it into that head. A response's own x-request-id is a
    // different header and is left alone.
    const callerId = callerRequestId(req.headers);
    res.setHeader(CORRELATION_HEADER, callerId);
    // The activity entry this request opened, while it is still open. Every
    // consumer holds the row until it is told the request ended, so exactly one
    // path must close it. Each closing site clears this first, which is how the
    // outer catch tells an entry it still has to account for from one that is
    // already closed.
    let openEntry = null;
    // Who sent this, for every row that closes it (the event log's Client
    // column): a refused or blocked request is still worth attributing.
    const caller = { client: req.tcClient ?? forcedClient ?? null, agent: req.headers['user-agent'] ?? null };
    // Set once this request is admitted past the drain gate; released in the finally below.
    let leaveDrain = null;
    try {
      // Refused before any path-prefix classification below, so each of those
      // sees the path upstream will see (see hasDotSegment). Logged like the
      // unknown-pin 404: an operator should see a client probing the boundary.
      if (hasDotSegment(req.url)) {
        const reqId = ++lastRequestId;
        const sessionId = req.headers['x-claude-code-session-id'] || null;
        hooks.onRequestEnd?.(reqId, { callerRequestId: callerId, method: req.method, path: safeLine(req.url), account: '(refused: dot-segment in path)', status: 400, model: null, sessionId, pinned: false, ...caller });
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Request path must not contain dot-segments' } }));
        recordEarlyOutcome(accountManager, { sessionId }, req.url, true);
        return;
      }

      // Claude Code's telemetry (`/api/event_logging/*`) is high-volume noise in
      // the activity log. `config.eventLogging` (read live so the TUI toggle takes
      // effect immediately): 'show' forwards + displays; 'hide' (default) forwards
      // but suppresses the activity entry; 'block' answers 200 locally without
      // forwarding (no upstream round-trip, no account/token spent).
      const eventLogging = config?.eventLogging || 'hide';
      const isEventLog = (req.url || '').startsWith('/api/event_logging');
      if (isEventLog && eventLogging === 'block') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      const hideActivity = isEventLog && eventLogging !== 'show';
      // Drain (drain.js). Checked before anything is taken or waited on, so a refused
      // request costs no account and no egress hold. An admitted request is counted from
      // here until this listener returns, on every path. The answer carries Connection: close,
      // except on HTTP/2, which forbids that header.
      if (drainState.isDraining()) {
        /** @type {Record<string, string>} */
        const headers = { 'Content-Type': 'application/json', 'retry-after': String(DRAIN_RETRY_AFTER_SECONDS) };
        if ((req.httpVersionMajor ?? 1) < 2) headers.connection = 'close';
        res.writeHead(503, headers);
        res.end(JSON.stringify({
          type: 'error',
          error: {
            type: DRAIN_ERROR_TYPE,
            message: 'The proxy is draining (shutting down or in maintenance). Retry shortly.',
            details: { error_code: 'draining' },
          },
        }));
        return;
      }
      leaveDrain = drainState.enter();
      // Egress pin (opt-in): with the exit IP off the pinned one — a VPN that
      // dropped — hold rather than send. Upstream answers a request from an
      // unexpected region with a 403 that Claude Code reports as a dead session,
      // so sending it costs a re-login while waiting costs latency. Checked here
      // rather than per-account: it is a property of the connection, and this is
      // the one path every request takes, MITM included.
      if (egress?.enabled()) {
        const state = await egress.waitUntilPinned({ isAborted: () => clientGone(res) });
        if (clientGone(res)) return;
        if (!state.ok) {
          recordEarlyOutcome(accountManager, { sessionId: clientSessionId(req.headers) }, req.url, false);
          res.writeHead(503, { 'Content-Type': 'application/json', 'retry-after': '30' });
          res.end(JSON.stringify({
            type: 'error',
            error: {
              type: 'proxy_error',
              message: `Egress is ${state.ip || 'unknown'}, not the pinned ${state.expected.join(', ')} — not sending this request. Check the VPN.`,
            },
          }));
          return;
        }
      }
      // Client token refresh: pass through untouched (the proxy manages its own
      // tokens via ensureTokenFresh; rewriting client refreshes would conflict).
      if (req.method === 'POST' && req.url === '/v1/oauth/token') { await relayRaw(req, res, upstream, sx, resolveMaxBodyBytes(config), shouldStripOverageHeaders(config), usageDimensionHeaderNames(/** @type {any} */ (config).proxy)); return; }
      // Account pin: a request to `/tc-acct/<name-or-index>/...` (e.g. via
      // ANTHROPIC_BASE_URL=http://host:port/tc-acct/deepseek) is forced onto that
      // one account, bypassing rotation. Used by the keep-warm scheduler and for
      // manual per-account testing. The prefix is stripped before forwarding.
      let pinnedIndex = null;
      // What a pin that names no account is answered (the 404s below), kept for
      // the whole request: the account it names can be removed while the
      // request waits, and forwardRequest then answers the pin the same way.
      /** @type {{ label: string, message: string }|null} */
      let unknownPin = null;
      // The accounts after the first that a pin naming several lists, in order
      // (resolvePinList); empty for a pin that names one.
      /** @type {number[]} */
      let pinChain = [];
      // DEPRECATED: the path-prefix pin. Superseded by TC_ACCT, which works in
      // MITM mode too (this form cannot — inside a CONNECT tunnel the path is
      // the real upstream one). Kept for the warmer and for direct API callers.
      // One segment only, so the fully-qualified `accountUuid/orgUuid` form is
      // not expressible here; use TC_ACCT for that.
      const url = req.url || '';
      const afterPrefix = url.startsWith(PIN_PREFIX) ? url.slice(PIN_PREFIX.length) : null;
      // The token runs to the next '/', which also begins the real request path.
      const tokenEnd = afterPrefix == null ? -1 : afterPrefix.indexOf('/');
      if (tokenEnd > 0) {
        // The escaping of this segment is the CLIENT's, so a malformed one
        // ("/tc-acct/%/v1/messages") makes decodeURIComponent throw URIError.
        // That is an ordinary bad request, not an internal error: decode
        // defensively and fall through to the unknown-pin 404 below, which is
        // what a pin nobody can resolve already means. An undecodable token is
        // reported as it arrived, since there is no decoded form to name.
        const raw = afterPrefix.slice(0, tokenEnd);
        let token = null;
        try { token = decodeURIComponent(raw); } catch { token = null; }
        const pins = token == null ? null : resolvePinList(accountManager, token);
        pinnedIndex = pins?.[0] ?? null;
        pinChain = pins?.slice(1) ?? [];
        // Client-supplied and already percent-decoded, so this is the one
        // value on the path that can carry raw control bytes.
        const shown = safeLine(token ?? raw);
        unknownPin = { label: shown, message: `Unknown account pin "${shown}"` };
        if (pinnedIndex == null) {
          const reqId = ++lastRequestId;
          const sessionId = clientSessionId(req.headers);
          if (!hideActivity) hooks.onRequestEnd?.(reqId, { callerRequestId: callerId, method: req.method, path: req.url, account: `(unknown pin: "${shown}")`, status: 404, model: null, sessionId, pinned: false, ...caller });
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: unknownPin.message } }));
          recordEarlyOutcome(accountManager, { sessionId }, req.url, true);
          return;
        }
        req.url = afterPrefix.slice(tokenEnd);
      }

      // Remote Control (/v1/code/*) is bound to the session's paired claude.ai
      // identity — forward with the client's OWN credential (streamed), never a
      // rotated account token, which would 403 the worker event stream.
      // Attachment transfers (/api/oauth/files/*, /api/oauth/file_upload) are
      // likewise account-bound: files uploaded from claude.ai belong to the
      // paired identity, so fetching them with a rotated token 403s and Claude
      // Code silently drops the image from the message. The Remote Control
      // bridge's environments and sessions are bound to the client's login the
      // same way (see CLIENT_CREDENTIAL_PATHS).
      //
      // Below the pin strip, so this reads the path that will actually be sent,
      // and on its classification form: `/%61pi/oauth/…`, `/api/oauth%2fprofile`,
      // `/api\oauth\profile` and `/tc-acct/<acct>/api/oauth/profile` all leave
      // here as the identity plane, so all of them take the relay. A pinned
      // account's token is a rotated token like any other — the pin says which
      // account serves INFERENCE, and no version of it should put a fleet
      // identity on /api/oauth/*. Above the strip this test still saw the
      // prefix and matched nothing, while `provider` further down is built from
      // the stripped url: the two disagreed about the same request.
      //
      // Still ABOVE the TC_ACCT branch below, which does not touch req.url —
      // moving past it would turn an unknown TC_ACCT pin on an identity-plane
      // request into a 404 that it does not return today.
      // A request on another provider's intercepted host that is not that
      // provider's inference — a Codex client's workspace, plugin and settings
      // calls on chatgpt.com — belongs to the client's own login there, not to
      // either pool, and goes to that host as sent (#492). Before the identity
      // plane below, which is Anthropic's.
      const passthrough = clientPassthroughOrigin({ authority: requestAuthority(req), url: req.url, config, accounts: /** @type {any} */ (accountManager).accounts });
      // Both relays drop the usage-dimension headers, as relayRaw above and the
      // forward path below do: on those paths the operator's labels stay here.
      // relayHttpForward, which in practice sees only third-party hosts (it
      // does not check for an http:// configured upstream), keeps them.
      if (passthrough) { await relayStream(req, res, passthrough, sx, shouldStripOverageHeaders(config), usageDimensionHeaderNames(/** @type {any} */ (config).proxy)); return; }

      const classifiedPath = classificationPath(req.url);
      if (isClientCredentialPath(classifiedPath, config)) { await relayStream(req, res, upstream, sx, shouldStripOverageHeaders(config), usageDimensionHeaderNames(/** @type {any} */ (config).proxy)); return; }

      // MITM-mode pin. A CONNECT carrying `Proxy-Authorization: Basic <acct>:…`
      // has no URL to hang a `/tc-acct/` prefix on — the path inside the tunnel
      // is the real Anthropic one — so the pin arrives as a listener bound to
      // that account (see createConnectHandler). Resolved per request rather
      // than at CONNECT time: a hot reload can renumber accounts while a tunnel
      // is open, and a name outliving an index is the safer half of that race.
      if (pinnedIndex == null && forcedPin != null) {
        const pins = resolvePinList(accountManager, forcedPin);
        pinnedIndex = pins?.[0] ?? null;
        pinChain = pins?.slice(1) ?? [];
        unknownPin = { label: safeLine(forcedPin), message: `Unknown account pin "${forcedPin}" (from TC_ACCT)` };
        if (pinnedIndex == null) {
          const reqId = ++lastRequestId;
          const sessionId = clientSessionId(req.headers);
          if (!hideActivity) hooks.onRequestEnd?.(reqId, { callerRequestId: callerId, method: req.method, path: req.url, account: `(unknown pin: "${safeLine(forcedPin)}")`, status: 404, model: null, sessionId, pinned: false, ...caller });
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: unknownPin.message } }));
          recordEarlyOutcome(accountManager, { sessionId }, req.url, true);
          return;
        }
      }

      // Operator session pin (`teamclaude switch --session`, issue #543): the
      // same hard pin, set at runtime for one session instead of at launch. A
      // launch pin above wins, being the more specific choice for this client.
      // Resolved by name per request for the same reason as TC_ACCT, and an
      // account that has since gone answers the same honest 404 rather than
      // quietly routing the session somewhere the operator did not choose.
      if (pinnedIndex == null) {
        const sessionId = clientSessionId(req.headers);
        const sessionPin = /** @type {any} */ (accountManager).sessionPins?.get(sessionId) ?? null;
        if (sessionPin != null) {
          pinnedIndex = resolveAccountPin(accountManager, sessionPin);
          unknownPin = { label: safeLine(sessionPin), message: `Unknown account pin "${sessionPin}" (session pin; clear it with: teamclaude switch --session --clear)` };
          if (pinnedIndex == null) {
            const reqId = ++lastRequestId;
            if (!hideActivity) hooks.onRequestEnd?.(reqId, { callerRequestId: callerId, method: req.method, path: req.url, account: `(unknown pin: "${safeLine(sessionPin)}")`, status: 404, model: null, sessionId, pinned: false, ...caller });
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: unknownPin.message } }));
            recordEarlyOutcome(accountManager, { sessionId }, req.url, true);
            return;
          }
        }
      }

      // From here the pin is held as the accounts themselves, not their places
      // in the list. The request waits from here on (for its body, then in
      // forwardRequest for a refresh, upstream or a hold), and an account
      // removed meanwhile renumbers the rest in place (removeAccount): an index
      // resolved above would then name whichever account slid into it.
      const pinnedAccount = pinnedIndex == null ? null : /** @type {any} */ (accountManager).accounts[pinnedIndex];
      const pinChainAccounts = pinChain.map(i => /** @type {any} */ (accountManager).accounts[i]);

      const reqId = ++lastRequestId;
      // Claude Code tags each session's requests with this header (present on
      // /v1/messages and count_tokens). Read from headers up front so it drives
      // session-aware routing (issue #109) and colors the TUI activity stream.
      const sessionId = clientSessionId(req.headers);
      if (!hideActivity) {
        // Marked open BEFORE the hook runs. The shipped TUI hook registers its
        // row and then renders, and the render can rethrow, so a hook that
        // throws part way through has already opened a row that something must
        // close. The cost of this order is one spurious close if the hook threw
        // before registering anything, which every consumer already tolerates.
        openEntry = { reqId, sessionId };
        hooks.onRequestStart?.(reqId, { callerRequestId: callerId, method: req.method, path: req.url, sessionId, pinned: pinnedIndex != null, client: caller.client });
      }

      // Buffer request body (needed to resend on a different account after a 429).
      // Peek the top-level `model` field incrementally as chunks arrive so the
      // TUI can show it the instant it appears in the stream — usually the first
      // frame — rather than waiting for the whole body and the request to finish.
      const bodyChunks = [];
      const modelFinder = new TopLevelFieldFinder('model');
      const maxBodyBytes = resolveMaxBodyBytes(config);
      let bodyBytes = 0;
      for await (const chunk of req) {
        bodyBytes += chunk.length;
        // Buffering is what makes retry possible, and also what lets one request
        // hold as much memory as its client cares to send. Past the cap (per
        // request; see DEFAULT_MAX_BODY_BYTES), stop reading and say so; the
        // request is torn down once the answer is out.
        if (bodyBytes > maxBodyBytes) {
          await refuseOversizedBody(req, res);
          openEntry = null;   // this path owns the close below; the outer catch must not repeat it
          if (!hideActivity) hooks.onRequestEnd?.(reqId, { callerRequestId: callerId, method: req.method, path: req.url, account: '(too large)', status: 413, model: modelFinder.done ? modelFinder.value : null, sessionId, pinned: pinnedIndex != null, ...caller });
          return;
        }
        bodyChunks.push(chunk);
        if (!modelFinder.done) {
          const found = modelFinder.push(chunk);
          if (found && !hideActivity) hooks.onRequestModel?.(reqId, { model: found });
        }
      }
      const body = Buffer.concat(bodyChunks);

      const model = modelFinder.done ? modelFinder.value : parseRequestModel(body);
      // An advisor request (Claude Code's advisor tool) carries a SECOND model
      // nested in tools[]; the advisor sub-inference runs on the selected
      // account, so selection must be eligible for it too (issue #98).
      const advisorModel = parseAdvisorModel(body);

      // What session-aware routing pins on. The session id names the CLIENT
      // session, which is one id for a Claude Code session AND every subagent it
      // launches; the conversation within it is what owns a prompt cache, so it
      // is what a pin has to follow (see conversation.js). The session id is
      // kept beside it, unnarrowed, for everything that reports rather than
      // routes: the activity log, the TUI's session column, the per-session
      // readout. Degrades to the session id when the body names no conversation.
      // Only when there is a session to narrow: with no session id there is no
      // pin either way, and digesting would walk a body for an answer nobody reads.
      // And only for an Anthropic request: the path already says which provider
      // this is, and a Codex Responses body carries `input`/`instructions` and
      // no `messages`, so the walk could only ever come back empty-handed — after
      // reading as far into a multi-megabyte body as its bound allows.
      const provider = providerForRequest(req.url, hostOfAuthority(requestAuthority(req)));
      const { conversation, pinKey, onMessage } = sessionId && provider === DEFAULT_PROVIDER
        ? placeConversation(accountManager, body, sessionId)
        : { conversation: null, pinKey: pinKeyFor(sessionId, null), onMessage: null };

      // The reasoning effort the client asked for, for the activity view only:
      // nothing routes on it. Read from the whole body rather than peeked from
      // the stream like the model, since nothing needs it before the forward.
      // Reported here, ahead of the forward, so the live row shows it for the
      // whole wait.
      const effort = parseRequestEffort(body, provider);
      if (effort && !hideActivity) hooks.onRequestModel?.(reqId, { model, effort });

      // What the prompt says, for the Logs page. Opt-in (proxy.logPrompts),
      // read live so a reload turns it on or off: the event log answers every
      // key holder, and this is the one field holding what a person wrote.
      const prompt = /** @type {any} */ (config)?.proxy?.logPrompts === true && !hideActivity ? requestPrompt(body) : null;

      // Model blocklist (issue #116): reject a request for a blocked model right
      // here instead of forwarding it. A model no account can serve (e.g. Fable
      // once it left base plans) otherwise gets rate-limited upstream and hangs
      // the pipeline; a fast, non-retryable 400 lets the client move on. Read
      // live from the shared config so the TUI editor takes effect immediately.
      const blockedBy = model ? (config?.blockedModels || []).find((p) => modelGlobMatches(p, model)) : null;
      if (blockedBy) {
        if (!res.headersSent) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: `Model "${model}" is blocked by teamclaude (matched "${blockedBy}").` } }));
        }
        recordEarlyOutcome(accountManager, { pinKey }, req.url, true);
        openEntry = null;   // this path owns the close below; the outer catch must not repeat it
        hooks.onRequestEnd?.(reqId, { callerRequestId: callerId, method: req.method, path: req.url, account: '(blocked)', status: 400, model, effort, sessionId, prompt, ...caller });
        return;
      }

      // compactBeforeSwitch (issue #709, off unless set): a long conversation
      // whose account is about to reach a switch threshold is answered once
      // with the API's own "prompt is too long" 400, so Claude Code compacts it
      // on the account that still holds its cache and the switch that follows
      // carries a summary. Nothing is forwarded and no quota is spent on it.
      // The first test is the whole cost while the setting is off. Never for a
      // request something pins to an account (TC_ACCT, `/tc-acct/`, which is
      // also how keep-warm sends, an operator session pin): a pinned request
      // does not rotate, so no switch is coming. Read live from the shared
      // config, so a reload applies to the next request.
      const compactAsk = /** @type {any} */ (config)?.compactBeforeSwitch && pinnedIndex == null && sessionId && pinKey && provider === DEFAULT_PROVIDER
        ? compactAskFor(accountManager, config, { method: req.method, url: req.url, bodyBytes: body.length, pinKey, sessionId, model, advisorModel })
        : null;
      if (compactAsk && !res.headersSent && !clientGone(res)) {
        const { account, window: near, settings, asks } = compactAsk;
        // Recorded before the answer is written: the client's compaction
        // request follows at once and must find the record.
        asks.record(compactAsk.pinKey, compactAsk.sessionId, body.length, settings.cooldownMs);
        // What a relayed upstream 400 gives the client to act on: the JSON
        // error and `x-should-retry: false`, which the API sends with a 400.
        // No `request-id`: upstream issued none, and inventing one would name a
        // request that does not exist there.
        res.writeHead(400, { 'Content-Type': 'application/json', 'x-should-retry': 'false' });
        res.end(promptTooLongBody(body.length));
        const pct = (/** @type {number} */ v) => `${Math.round(v * 100)}%`;
        console.log(`[TeamClaude] Asked session ${compactAsk.sessionId.slice(0, 8)} to compact before "${safeLine(account.name, 64)}" switches: ${near.bucket} is at ${pct(near.utilization)}, switch threshold ${pct(near.threshold)}, request body ${body.length} bytes. Answered 400 "prompt is too long" here; nothing was sent upstream (compactBeforeSwitch)`);
        recordEarlyOutcome(accountManager, { pinKey }, req.url, true);
        openEntry = null;   // this path owns the close below; the outer catch must not repeat it
        if (!hideActivity) hooks.onRequestEnd?.(reqId, { callerRequestId: callerId, method: req.method, path: req.url, account: `(compact before switch: ${safeLine(account.name, 64)})`, status: 400, model, effort, sessionId, pinned: false, prompt, ...caller });
        return;
      }

      // Per-client attribution: the base server stamps req.tcClient from the
      // key that authenticated; the MITM terminating server has no per-request
      // key (auth happened at CONNECT time) and carries it as forcedClient
      // instead — the same split as the account pin. onUsage lets the usage
      // extraction deep in the response path book tokens against the client
      // without threading the name through every layer.
      //
      // Usage dimensions (proxy.usageDimensions) ride the same hook: each
      // configured header the caller sent becomes one more counter the response
      // tokens are booked against, so one CI key can still be split by project.
      const client = req.tcClient ?? forcedClient ?? null;
      const usageDimensions = resolveUsageDimensions(config.proxy, req.headers);
      const usageRecorder = createUsageRecorder({ client, clientUsage, dimensions: usageDimensions, dimensionUsage });
      usageRecorder.recordRequest();

      // The dimension headers are ours, not upstream's: they exist to label
      // traffic for this proxy. Forwarding them would leak an operator's
      // internal project and branch names to Anthropic for no benefit, so they
      // are dropped with the other proxy-control headers.
      const stripHeaders = usageDimensionHeaderNames(config.proxy);

      // stripOverage, synthesizeQuota and poolQuota are sampled once here, at dispatch:
      // retries and holds of this request keep them, and a reload applies to
      // subsequent requests.
      /** @type {Record<string, any>} */
      const ctx = { account: null, callerRequestId: callerId, status: null, attempt: 0, tried: new Set(), reauthed: new Set(), model, advisorModel, streamRequested: parseRequestStream(body), fleetMessageThreads: config?.messageThreads === true, pinnedIndex, pinnedAccount, unknownPin, pinChain: pinChainAccounts, pinList: pinChainAccounts.length ? [pinnedAccount, ...pinChainAccounts] : null, provider, holdBudgetMs: holdMs, pinKey, onMessage, client, delivered: false, abandoned: false, inputTokens: 0, outputTokens: 0, onUsage: null, stripHeaders, stripOverage: shouldStripOverageHeaders(config), synthesizeQuota: shouldSynthesizeQuotaHeaders(config), poolQuota: shouldPoolQuotaHeaders(config), logLevel: resolveLogLevel(config), logMaxBodyBytes: resolveLogMaxBodyBytes(config), upstreamRequestId: null, streamFailover: resolveStreamFailover(config), cacheUsage: /** @type {Record<string, any>|null} */ (null), errorType: /** @type {string|null} */ (null) };
      // The request's own token count, for its event-log entry; the client
      // and dimension counters still get every reading as before.
      ctx.onUsage = (/** @type {number} */ input, /** @type {number} */ output) => {
        ctx.inputTokens += input || 0;
        ctx.outputTokens += output || 0;
        usageRecorder.onUsage?.(input, output);
      };
      // Hold the session "in flight" across the WHOLE request (incl. retries and
      // a multi-minute streaming completion) so it stays counted as active and
      // never expires mid-request.
      accountManager.beginSession(pinKey, {
        client,
        // The key is the conversation; these name it for the readout, which
        // groups by the session an operator recognises and needs the
        // conversation to tell one of its agents from another.
        sessionId,
        conversation,
        dimensions: Object.fromEntries(usageDimensions.map(d => [d.name, d.key])),
      });
      // Everything forwardRequest waits on — the upstream admission queue, the
      // upstream request itself, a quota-hold or rate-limit timer, a silent SSE
      // read — is cancelled the moment the client goes away, so a departed
      // client keeps neither an upstream slot nor a timer alive. Two closes are
      // NOT departures and must never abort: the 'close' that follows a normal
      // res.end() (writableEnded), and the one the proxy causes itself when it
      // destroys the socket on a dead stream (ctx.proxyClosed) — that is the
      // worst failure, not "the user left".
      const requestAbort = new AbortController();
      const onRequestClose = () => { if (!res.writableEnded && !ctx.proxyClosed) requestAbort.abort(clientGoneError()); };
      ctx.signal = requestAbort.signal;
      res.once('close', onRequestClose);
      if (clientGone(res)) onRequestClose();
      try {
        await forwardRequest(req, res, body, accountManager, upstream, 0, hooks, reqId, ctx, logDir, sx);
      } catch (err) {
        ctx.status = ctx.status || 502;
        // Same rule as the two outer catches: a recovery path does not report
        // through a console that may be the thing that failed. Here it also
        // decides which error gets reported at all, since a throw from the
        // report would carry the render failure outward in place of this one.
        reportFailure('[TeamClaude] Unhandled error:', err);
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ type: 'error', error: { type: 'proxy_error', message: 'Internal proxy error' } }));
        }
      } finally {
        res.off('close', onRequestClose);
        // The signal fires only for a departure (see above), so this is the
        // status of a row whose client will never read anything. It says
        // nothing about abandonment: that is still marked where it is observed.
        if (requestAbort.signal.aborted) ctx.status = 499;
        // null = record nothing: the client walked away (neither an answer nor a
        // starvation), or this was not a completion at all. Abandonment is
        // observed where it happens, never inferred here: the proxy destroys the
        // socket itself on a dead stream, so a clientGone check at this point
        // would reclassify the worst failure as "the user left".
        accountManager.endSession(pinKey,
          !isCompletionPath(classificationPath(req.url)) ? null : (ctx.delivered ? true : (ctx.abandoned ? null : false)));
        // Cleared BEFORE the hook, because the hook can throw: leaving the entry
        // marked open would send the outer catch to call that same throwing hook
        // a second time for one request.
        openEntry = null;
        if (!hideActivity) hooks.onRequestEnd?.(reqId, { callerRequestId: callerId, method: req.method, path: req.url, account: ctx.account, status: ctx.status, model: ctx.model, effort, sessionId, pinned: ctx.pinnedIndex != null, ...caller, prompt, provider: ctx.provider ?? null, inputTokens: ctx.inputTokens, outputTokens: ctx.outputTokens, attempts: ctx.attempt || 0, cacheUsage: ctx.cacheUsage, errorType: ctx.errorType });
      }
    } catch (err) {
      reportFailure('[TeamClaude] Unhandled error:', err);
      // Close the activity entry. Only the inner path has a `finally`, so a
      // throw above it opens a row that nothing else will ever close, and every
      // consumer holds an open row indefinitely: the TUI keeps it in `active`
      // and never idles its animation, a headless consumer's in-flight count
      // grows by one. `for await (const chunk of req)` rejects when a client
      // cancels mid-body, which Ctrl+C in Claude Code does, on a daemon that
      // runs for weeks.
      if (openEntry) {
        // 499 when nothing was sent and nothing will be, either because the
        // client is gone or because the response is past the point of saying
        // anything; 502 is what the answer below is about to write.
        const status = res.headersSent || clientGone(res) ? 499 : 502;
        const entry = openEntry;
        openEntry = null;
        // Guarded, because the throw that landed here may be this hook. Escaping
        // this catch means escaping an async request listener with nothing above
        // it, which is an unhandled rejection, and crash-log.js turns that into
        // exit(1). A broken activity hook must not take the daemon down, and it
        // must not cost the socket its answer below either.
        try {
          hooks.onRequestEnd?.(entry.reqId, {
            callerRequestId: callerId,
            method: req.method, path: req.url, account: null, status,
            model: null, sessionId: entry.sessionId, pinned: false, ...caller,
          });
        } catch (hookErr) {
          reportFailure('[TeamClaude] activity hook failed while closing a request:', hookErr);
        }
      }
      // The code above the inner try (the egress hold, the pin parsing, body
      // buffering, the activity hooks) runs outside the 502 that guards
      // forwardRequest, and the inner `finally` calls onRequestEnd after the
      // response has streamed.
      answerUnhandled(res);
    } finally {
      leaveDrain?.();
    }
  };
}

/**
 * The activity hooks, with every request that ends also recorded on the
 * account manager's event log (the dashboard's Logs page). Layered here rather
 * than added at each closing site, because every path that ends a request
 * already ends it through onRequestEnd exactly once.
 *
 * The wrapper reads through to `hooks` (Object.create), so a hook the caller
 * sets on its object afterwards — index.js wires reload and the account
 * controls after the server exists — is still found.
 *
 * An activity row whose "account" is a parenthesised label — "(blocked)",
 * "(too large)", an unknown pin — names no account, so the entry carries the
 * label in its message and no account.
 * @param {Record<string, any>} hooks
 * @param {any} accountManager
 * @returns {Record<string, any>}
 */
export function withRequestEvents(hooks, accountManager) {
  const events = accountManager?.events;
  if (!events) return hooks;
  /** @type {Map<number, { started: number, account: string|null }>} */
  const open = new Map();
  const wrapped = Object.create(hooks);
  wrapped.onRequestStart = (/** @type {number} */ id, /** @type {any} */ info) => {
    open.set(id, { started: Date.now(), account: null });
    return hooks.onRequestStart?.(id, info);
  };
  wrapped.onRequestRouted = (/** @type {number} */ id, /** @type {any} */ info) => {
    const entry = open.get(id);
    if (entry && info?.account) entry.account = info.account;
    return hooks.onRequestRouted?.(id, info);
  };
  wrapped.onRequestEnd = (/** @type {number} */ id, /** @type {any} */ info = {}) => {
    const entry = open.get(id);
    open.delete(id);
    const name = info.account || entry?.account || null;
    // An unknown pin's label quotes what the client sent, which may be an
    // email or an account uuid; the log says only that it named no account.
    const label = typeof name === 'string' && name.startsWith('(')
      ? (name.startsWith('(unknown pin') ? '(unknown account pin)' : name)
      : null;
    const account = label ? null : name;
    const served = account ? accountManager.accounts?.find((/** @type {any} */ a) => a.name === account) : null;
    const path = eventPath(info.path);
    accountManager.traffic?.record(info.status);
    events.add({
      kind: 'usage', type: 'request',
      provider: info.provider ?? (served ? providerOf(served) : null),
      account, model: info.model ?? null, status: info.status ?? null,
      inputTokens: info.inputTokens ?? null, outputTokens: info.outputTokens ?? null,
      ms: entry ? Date.now() - entry.started : null,
      client: info.client ?? null, agent: clientAgent(info.agent), prompt: info.prompt ?? null,
      message: `${info.method || ''} ${path}${label ? ` ${label}` : ''}`.trim(),
    });
    return hooks.onRequestEnd?.(id, info);
  };
  return wrapped;
}

/**
 * A request path as the event log keeps it: no query, and no pin token. A
 * `/tc-acct/<pin>/` prefix names an account however the client spelled it (an
 * email, a uuid, an index), and the entry already carries the configured name
 * of the account that served it.
 * @param {unknown} raw
 * @returns {string}
 */
export function eventPath(raw) {
  const path = String(raw || '').split('?')[0];
  if (!path.startsWith(PIN_PREFIX)) return path;
  const rest = path.slice(PIN_PREFIX.length);
  const slash = rest.indexOf('/');
  return `${PIN_PREFIX}…${slash >= 0 ? rest.slice(slash) : ''}`;
}

/**
 * Report a failure without depending on the console to survive it.
 *
 * Under the TUI the console is the TUI: `console.error` appends to the activity
 * log and repaints, so a render that throws makes `console.error` throw. That
 * matters because these reports are the FIRST statement of the paths that
 * recover from a throw, and the throw being recovered from is often the same
 * broken render. An unguarded report there skips the whole recovery.
 *
 * Falls back to stderr rather than swallowing, so a render bug still leaves a
 * diagnostic. The TUI already does this when its own activity stream fails.
 *
 * `writeSync` rather than `process.stderr.write`, because the fallback has to
 * fail the way this function promises to. A closed stderr makes the stream
 * surface EPIPE asynchronously, as an error event no `try` around the call can
 * see, and this daemon treats an uncaught EPIPE as fatal. `writeSync` throws
 * where it is called, so the catch below is real.
 */
function reportFailure(...args) {
  try {
    console.error(...args);
  } catch {
    try {
      writeSync(2, `${args.map(a => a?.stack || String(a)).join(' ')}\n`);
    } catch { /* nothing left to report with */ }
  }
}

// A status the client can act on: upstream said something about THIS request.
// A 4xx IS an answer — it tells the client something true about what it sent,
// and a session getting legitimate 400s is working, not starving. An ordinary
// 429 is a refusal to answer (an explicit x-should-retry: false is handled at
// the relay), and a 5xx is a failure to.
function answeredStatus(status) {
  // 401 is excluded on purpose. It is about the credential the PROXY injected,
  // which the client never sees and cannot act on — a fleet whose keys have all
  // been rotated out answers 401 to everything, forever, and that is the
  // canonical starving session rather than an answered one.
  return status < 500 && status !== 429 && status !== 401;
}

// Only a completion is something a session can starve for. Claude Code sends
// `count_tokens` under the SAME session id as the completions it is sizing up,
// and that endpoint keeps working when completions do not — so counting it
// would let a healthy trickle reset the streak of a session that is getting
// nothing. Measured before this guard: ten failed completions interleaved with
// their count_tokens calls reported a streak of one.
function isCompletionPath(url) {
  const path = String(url || '').split('?')[0];
  return path.endsWith('/v1/messages') || path.endsWith('/responses');
}

/**
 * Whether this request is the one a long conversation is asked to compact on
 * (`compactBeforeSwitch`, issue #709): the account holding the conversation,
 * the window that is inside the margin and the settings in force, or null to
 * forward the request as usual.
 *
 * Gathers the facts only the server has and hands them to the pure decision in
 * compact-before-switch.js. The caller has already ruled out a pinned request,
 * a request with no client session and another provider's path. Here:
 *   - only a completion (`POST /v1/messages`); count_tokens and every other
 *     endpoint are forwarded;
 *   - the body size is tested first, so a short request costs one comparison;
 *   - only a Claude subscription account on the fleet upstream. A switch off an
 *     API key or a third-party backend is not the cache rewrite this avoids,
 *     and those upstreams did not write the error being quoted;
 *   - the account comes from AccountManager.conversationHost, which reads where
 *     the conversation is and where selection would send it without selecting.
 *
 * Decides and reads; the caller records the ask. Any throw in here forwards the
 * request: a feature that edits answers must not be able to fail one.
 *
 * @param {any} accountManager
 * @param {any} config
 * @param {{ method: string|undefined, url: string|undefined, bodyBytes: number, pinKey: string, sessionId: string, model: string|null, advisorModel: string|null }} request
 * @returns {{ account: Record<string, any>, window: { bucket: string, utilization: number, threshold: number }, settings: import('./compact-before-switch.js').CompactSettings, asks: import('./compact-before-switch.js').CompactAsks, pinKey: string, sessionId: string }|null}
 */
function compactAskFor(accountManager, config, { method, url, bodyBytes, pinKey, sessionId, model, advisorModel }) {
  try {
    const settings = resolveCompactBeforeSwitch(config?.compactBeforeSwitch);
    if (!settings || bodyBytes < settings.minBodyBytes) return null;
    if (method !== 'POST' || !String(classificationPath(url) || '').split('?')[0].endsWith('/v1/messages')) return null;
    const asks = accountManager.compactAsks;
    if (!asks) return null;
    const account = accountManager.conversationHost(pinKey, model, advisorModel, DEFAULT_PROVIDER);
    if (!account || !isSubscriptionAccount(account) || providerOf(account) !== DEFAULT_PROVIDER || account.upstream) return null;
    const decision = decideCompactBeforeSwitch({
      settings, bodyBytes, pinKey, sessionId, asks,
      windows: accountManager.switchWindows(account, model),
    });
    if (!decision.ask || !decision.window) return null;
    return { account, window: /** @type {any} */ (decision.window), settings, asks, pinKey, sessionId };
  } catch (/** @type {any} */ err) {
    reportFailure('[TeamClaude] compactBeforeSwitch: the decision failed, forwarding the request:', err);
    return null;
  }
}

// Outcomes for the exits that return BEFORE beginSession. They never open an
// in-flight hold, so they cannot use the ctx flags, and must not go through
// endSession either: its endRequest would release a hold this request never
// took — another request's, if the session has one in flight. But a session
// that is answered promptly (a blocked model, an unknown pin) must still clear
// a stale streak, and one the proxy refuses to send at all (egress unpinned)
// must still count as getting nothing.
//
// Which record it lands on depends on how far the request got. Past the body
// there is a pin key naming the one conversation that asked, and the outcome is
// that conversation's. Before the body there is only a session id — the
// conversation is named by bytes nobody has read yet — so every live
// conversation of that session takes it, which is what those exits are actually
// saying: an egress that is not up is not up for any of them.
/**
 * @param {any} accountManager
 * @param {{ pinKey?: string|null, sessionId?: string|null }} names
 * @param {string} url
 * @param {boolean} usable
 */
function recordEarlyOutcome(accountManager, { pinKey = null, sessionId = null }, url, usable) {
  // On the classification path, like every other decision here: `\v1\messages`
  // goes out as `/v1/messages` and is a completion for the streak too (#377).
  if (!isCompletionPath(classificationPath(url))) return;
  if (pinKey) accountManager.recordOutcome(pinKey, usable);
  else if (sessionId) accountManager.recordOutcomeForSession(sessionId, usable);
}

/**
 * Has the client gone away?
 *
 * `res.destroyed` answers that on the base HTTP/1 listener and not on the MITM
 * one: `Http2ServerResponse` has no `destroyed` property at all, so the read is
 * `undefined` and the question is answered "no" for every h2 request, on the
 * path that carries most of the traffic. The h2 equivalent lives on the
 * underlying stream.
 *
 * Asked wherever the answer decides whether to spend something the client will
 * never receive. On the retry ladder that is an upstream call and a slice of an
 * account's weekly quota per rung, which is the opposite of what rotation is
 * for. In practice the ladder is cut short by the abort probe handed to
 * `admit()`, which is polled while a request waits for a concurrency slot; the
 * reads on the individual rungs are the backstop for a request that never
 * waited.
 *
 * In `streamResponse` the cost is the handler itself. Writing to a cancelled
 * stream returns false, and the backpressure wait below then listens for a
 * `drain` or a `close` that has already happened and will not happen again, so
 * the handler never returns and its activity entry never closes.
 */
// The reason a request's AbortSignal carries when the client went away. Every
// wait in forwardRequest either resolves to a clientGone check or rejects with
// this, and the catch recognises it by code.
function clientGoneError() {
  const err = /** @type {CodedError} */ (new Error('client disconnected'));
  err.code = 'TEAMCLAUDE_CLIENT_GONE';
  return err;
}

// A quota-hold / rate-limit sleep that a departed client does not sit out: the
// timer is cleared the moment the request's signal aborts, so the request (and
// its buffered body) is not retained for a retry nobody is waiting for.
function waitForRetry(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve(); return; }
    const finish = () => { clearTimeout(timer); signal?.removeEventListener('abort', finish); resolve(); };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

// Before a hold or an inline wait retries the request, forget the failures that
// waiting can cure (rate limits, exhaustion, transient faults): they put an
// account in ctx.tried for this request only. An account upstream refused (a
// 401, a 403, or a 400 that refuses the account) or whose token could not be
// renewed stays excluded, since waiting changes neither. An account that is
// still unavailable by its own state is skipped by selection regardless.
// The last-resort accounts close again too: an account the wait brought back
// goes ahead of them, and they reopen if the pool is still dry.
/**
 * @param {Record<string, any>} ctx
 */
function forgetRecoverableFailures(ctx) {
  ctx.reserveOpen = false;
  for (const account of [...ctx.tried]) {
    // By account (recordRefusal): a same-named account that was only out of
    // quota is exactly what the wait is for.
    if (ctx.refusedAccounts?.has(account) || ctx.unrenewedAccounts?.has(account)) continue;
    ctx.tried.delete(account);
  }
}

// ctx.tried, ctx.rolledOff and ctx.reauthed hold the accounts themselves, not
// their places in the list: a removal renumbers the fleet in place while a
// request waits (on upstream, a token refresh, a hold), and an index taken
// before the wait then names whichever account slid into it (removeAccount).
// Selection and the hops take indices, so those of `tried` and `rolledOff` are
// read off the accounts here, at the moment the manager is asked; `reauthed` is
// only ever asked whether it holds an account. An account that has left reads
// -1, which names none. It stays in the set, as its old index did before the
// accounts were held: selection also reads the set's size (only a first
// attempt, which excludes nothing, speaks for the fleet), and a request that
// tried an account since removed is still past its first attempt.
/**
 * @param {Iterable<Record<string, any>>} accounts
 * @returns {Set<number>}
 */
function indicesOf(accounts) {
  return new Set(Array.from(accounts, a => a.index));
}

// Upstream refused this account's credential, or the account itself: a 400 that
// refuses the account, a 401, a 403. The no-account branch needs to tell "every
// account was refused" (fail fast, nothing to wait for) from "this one was,
// others are just out of quota" (still worth holding for a reset).
//
// Refusals are recorded as the accounts themselves, and so are tokens that could
// not be renewed (ctx.unrenewedAccounts), because names are not unique
// (account-id.test.js keeps two entries of one name). Matched by name, a
// same-named account that is merely out of quota counted as refused or
// unrenewed: the request got the hard error instead of the quota answer or the
// hold, and after a hold that account was never tried again. So every decision
// reads the accounts, and the 502 describes each one by its own record (its
// status, its verification hold, its refusal or failed renewal). The names
// (ctx.credentialRejected, ctx.unrenewed) are only printed.
/**
 * @param {Record<string, any>} ctx
 * @param {Record<string, any>} account
 * @param {number} status
 */
function recordRefusal(ctx, account, status) {
  (ctx.refusedAccounts ??= new Set()).add(account);
  (ctx.credentialRejected ??= new Set()).add(account.name);
  (ctx.rejectedStatus ??= new Map()).set(account, status);
}

function clientGone(res) {
  return !!res.destroyed || !!res.stream?.destroyed;
}

/**
 * The last response an outer catch can send. Three states:
 *
 *   - Nothing written yet: send a 502. Guarded on headersSent, because a second
 *     writeHead raises ERR_HTTP_HEADERS_SENT from inside the catch.
 *   - Headers sent, body unfinished: destroy. There is no status left to send,
 *     and end() would present the truncated bytes as a complete reply.
 *   - Response already ended: leave it alone, the client has its answer.
 *
 * `forwardRequest`'s own catch already carries the same pair of arms.
 */
function answerUnhandled(res) {
  if (!res.headersSent && !clientGone(res)) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'proxy_error', message: 'Internal proxy error' } }));
  } else if (!res.writableEnded) {
    res.destroy();
  }
}

// Per-request https.Agent tunneled through sx.org — one-shot (no keep-alive
// reuse, matching upstream-fetch.js's proxiedFetch), so a fresh sx tunnel is
// dialed for this connection only.
function sxAgent(sx, targetHost) {
  const proxy = sx.getProxy();
  const agent = new https.Agent({ keepAlive: false });
  agent.createConnection = (_options, cb) => {
    tunnelTls({ proxy, targetHost, targetPort: 443, tlsOptions: sx.tlsOptions || {} })
      .then((sock) => cb(null, sock))
      .catch((err) => cb(err, null));
    return undefined;
  };
  return agent;
}

/**
 * The client's request headers as they go upstream on its OWN credential.
 * @param {import('node:http').IncomingHttpHeaders} reqHeaders
 * @param {Set<string>|null} [strip] further names to drop (usage dimensions)
 */
function clientCredentialHeaders(reqHeaders, strip = null) {
  /** @type {import('node:http').OutgoingHttpHeaders} */
  const headers = {};
  for (const [key, value] of Object.entries(reqHeaders)) {
    const lk = key.toLowerCase();
    if (lk.startsWith(':') || HOP_BY_HOP_HEADERS.has(lk) || isProxyForwardedHeader(lk) || lk === 'accept-encoding') continue;
    // The client's identity on this path is its bearer; x-api-key is how it
    // authenticated to THIS proxy, so relaying it would hand the operator's
    // proxy key to upstream.
    if (lk === 'x-api-key') continue;
    if (strip?.has(lk)) continue;
    headers[key] = value;
  }
  return headers;
}

/**
 * Relay a request to upstream with the client's OWN headers intact (including
 * its authorization) — used for Remote Control (/v1/code/*), whose event
 * stream is a long-poll: the client keeps the request open indefinitely and
 * the upstream may withhold response headers for minutes between events. No
 * buffering, no timeout, no reconstruction — just pipe bytes both ways as they
 * arrive, exactly like a transparent proxy would.
 * @param {any} req
 * @param {any} res
 * @param {string} upstream
 * @param {any} sx
 * @param {boolean} [stripOverage]
 * @param {Set<string>|null} [strip] request headers to drop (usage dimensions)
 */
function relayStream(req, res, upstream, sx, stripOverage = false, strip = null) {
  const target = new URL(`${upstream}${req.url}`);
  const headers = clientCredentialHeaders(req.headers, strip);

  const useProxy = !!(sx?.useByDefault() && sx.isProvisioned());
  const agent = useProxy ? sxAgent(sx, target.hostname) : undefined;
  const transport = target.protocol === 'http:' ? http : https;

  const upstreamReq = transport.request(target, { method: req.method, headers, agent }, (upstreamRes) => {
    const responseHeaders = {};
    for (const [key, value] of Object.entries(upstreamRes.headers)) {
      if (CONNECTION_SPECIFIC_HEADERS.has(key) || key === 'content-encoding' || key === 'content-length') continue;
      if (key === CORRELATION_HEADER) continue;
      if (stripOverage && isOverageHeader(key)) continue;
      responseHeaders[key] = value;
    }
    res.writeHead(upstreamRes.statusCode, responseHeaders);
    upstreamRes.pipe(res);
    // pipe() only propagates 'end'. If the upstream leg dies mid-response
    // (network blip, upstream restart), upstreamRes emits 'aborted'/'error'
    // and the pipe just stops — the client's long-poll stays open forever and
    // the CLI keeps waiting on a channel that can no longer deliver events.
    // Destroying res closes the client socket, which is the one signal its
    // reconnect logic reacts to.
    upstreamRes.on('aborted', () => res.destroy());
    upstreamRes.on('error', () => res.destroy());
  });

  upstreamReq.on('error', (err) => {
    console.error('[TeamClaude] Remote Control relay error:', describeConnectError(err));
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'proxy_error', message: 'Upstream unreachable' } }));
    } else {
      // Headers already went out (the long-poll was live), so a 502 body can't
      // be written anymore. Close the client socket instead of leaving it
      // half-dead: seen in production as a `socket hang up` logged here while
      // the CLI's Remote Control stream silently waited on it for 45+ minutes.
      res.destroy();
    }
  });
  // Client disconnected (e.g. Claude Code closed the channel): tear down the
  // upstream side too instead of leaking an open connection.
  res.on('close', () => upstreamReq.destroy());

  if (['GET', 'HEAD'].includes(req.method)) upstreamReq.end();
  else req.pipe(upstreamReq);
}

/**
 * The key gate for a WebSocket upgrade, in the shape of the CONNECT one.
 *
 * Separate from `resolveClientAuth` only because the answer depends on the
 * socket's address as well as the header, and separate from the request path
 * because `server.on('upgrade')` is a different event that no part of
 * `requestHandler` runs for.
 *
 * `x-api-key` only. A browser cannot set that header on a WebSocket
 * handshake, so a browser client cannot authenticate here — deliberately.
 * The obvious alternative, reading the key out of `Sec-WebSocket-Protocol`,
 * is worse than not supporting browsers: relayUpgrade forwards that header to
 * the upstream (it strips `x-api-key`, which is the whole reason the
 * handshake carries no operator credential today), the offer list is
 * attacker-sized so it turns one guess per connection into thousands, and the
 * proxy cannot honour the negotiation anyway because it relays the handshake
 * rather than answering it.
 */
export function resolveUpgradeAuth(req, socket, proxyConfig, boundHost = null) {
  const auth = resolveClientAuth(proxyConfig, req?.headers?.['x-api-key']);
  if (auth.ok) return auth;
  // Loopback is exempt from the key requirement, exactly as the HTTP and
  // CONNECT gates are — with the request path's two conditions on top, for
  // the same actor: a web page in the operator's browser. A page can open a
  // WebSocket to 127.0.0.1 with no CORS check at all, and its handshake is
  // loopback-sourced too. What it cannot forge is `Origin`, which a browser
  // sets on every handshake and a CLI never sends, nor `Host`, which a
  // rebound name (attacker.example → 127.0.0.1) leaves naming the attacker.
  if (!loopbackExempt(req?.headers, socket?.remoteAddress, proxyConfig)) return auth;
  const bindHost = boundHost || proxyConfig?.host;
  const origin = req?.headers?.origin;
  if (origin) {
    let originHost;
    try { originHost = new URL(origin).host; } catch { return auth; }
    if (!isLocalHostHeader(originHost, bindHost)) return auth;
  }
  if (!isLocalHostHeader(req?.headers?.host, bindHost)) return auth;
  return { ok: true, client: null };
}

/**
 * Relay a WebSocket upgrade (e.g. Remote Control's real-time
 * `/v1/session_ingress/ws/*` channel) to upstream with the client's own
 * headers intact. An HTTP server never emits 'request' for an Upgrade
 * handshake — only 'upgrade', with a raw socket instead of a response object —
 * so this needs its own relay rather than going through relayStream/res.
 * Reuses Node's http(s) client, which already knows how to speak the Upgrade
 * handshake (emits its own 'upgrade' event on a 101); once that fires it's
 * just two raw sockets spliced together.
 */
/**
 * The URL a WebSocket upgrade for `url` is relayed to on `upstream`, or null
 * when it cannot be — an answer, never a throw.
 *
 * This was `new URL(upstream + req.url)`. With an upstream that carries a port
 * (`http://127.0.0.1:4000`, or a redundant `:443`) and a request target that
 * is not a plain path — the absolute form `GET http://x/ HTTP/1.1`, ordinary
 * proxy traffic — the concatenation ran straight on from the port digits and
 * `new URL()` threw. The upgrade listener was the one entry point with no
 * try/catch around it, so the throw was an uncaughtException and the daemon
 * exited: one crafted handshake, every session gone (#340).
 *
 * Only the origin form is relayed, and the result is pinned to the upstream's
 * origin: resolving the target against the upstream as a base would turn
 * `http://x/` or `//evil.example/p` into a relay to that host instead. The
 * concatenation itself is kept for an origin-form path, because an upstream
 * may carry a path prefix of its own (`https://gateway.example/anthropic`)
 * that resolution would discard.
 */
export function upgradeTarget(upstream, url) {
  // Origin form: a single leading slash. `//host` is scheme-relative, and the
  // URL parser reads a backslash as a slash for http(s), so `/\host` is too.
  if (typeof url !== 'string' || !/^\/(?![\/\\])/.test(url)) return null;
  let base, target;
  try {
    base = new URL(upstream);
    target = new URL(`${upstream}${url}`);
  } catch { return null; }
  if (target.origin !== base.origin) return null;
  return target;
}

export function relayUpgrade(req, socket, head, upstream, sx, { client = null, clientUsage = null, log = console.log, stripOverage = false, strip = /** @type {Set<string>|null} */ (null) } = {}) {
  const target = upgradeTarget(upstream, req.url);
  if (!target) {
    log(`[TeamClaude] WebSocket upgrade refused: request target ${JSON.stringify(safeLine(req.url, 128))} is not a path on the upstream`);
    try { socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch { /* already gone */ }
    socket.destroy();
    return;
  }
  // The channel's log lines, prefixed `[name]` like a request line when a
  // client key authenticated the handshake, so an operator reading per-client
  // activity sees the channel beside the requests. Booked only once upstream
  // accepts: a handshake it refuses opened nothing.
  const tag = client ? `[${safeLine(client, 64)}] ` : '';
  const path = safeLine(req.url);
  /** @type {import('node:http').OutgoingHttpHeaders} */
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    const lk = key.toLowerCase();
    // Unlike relayStream, do NOT strip 'upgrade'/'connection' here — they ARE
    // the handshake. Only 'host' (the client transport reconstructs it from
    // `target`), h2 pseudo-headers, the proxy's own x-api-key (the client's
    // credential to us, not to upstream) and the usage-dimension headers in
    // `strip` (the operator's labels, as on the request paths) are dropped.
    if (lk.startsWith(':') || lk === 'host' || lk === 'x-api-key' || isProxyForwardedHeader(lk)) continue;
    // The handshake's own names are exempt even when configured as a
    // dimension, so the handshake reaches upstream as the client sent it:
    // without connection or upgrade a Node upstream sees a plain request, not
    // an upgrade, and the sec-websocket-* headers are the handshake's own key,
    // version and offers.
    if (strip?.has(lk) && lk !== 'connection' && lk !== 'upgrade' && !lk.startsWith('sec-websocket-')) continue;
    headers[key] = value;
  }

  const useProxy = !!(sx?.useByDefault() && sx.isProvisioned());
  const agent = useProxy ? sxAgent(sx, target.hostname) : undefined;
  // One module's signature stands for both: the options this call passes are
  // the same for http and https, and a union of the two `request` overload sets
  // is not callable as such.
  const transport = /** @type {typeof https} */ (target.protocol === 'http:' ? http : https);

  const upstreamReq = transport.request(target, { method: req.method, headers, agent });

  upstreamReq.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
    const headerLines = Object.entries(upstreamRes.headers)
      .filter(([k]) => !(stripOverage && isOverageHeader(k)))
      .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`);
    // Lines joined, one terminator: an empty header set must not leave a blank
    // line inside (or an extra CRLF after) the response head.
    socket.write([`HTTP/1.1 ${upstreamRes.statusCode} ${upstreamRes.statusMessage}`, ...headerLines].join('\r\n') + '\r\n\r\n');
    if (upstreamHead?.length) socket.write(upstreamHead);
    if (head?.length) upstreamSocket.write(head);
    socket.pipe(upstreamSocket);
    upstreamSocket.pipe(socket);
    clientUsage?.record(client, { connections: 1 });
    const opened = Date.now();
    log(`[TeamClaude] ${tag}WebSocket ${path} connected`);
    socket.once('close', () => log(`[TeamClaude] ${tag}WebSocket ${path} closed (${((Date.now() - opened) / 1000).toFixed(1)}s)`));
    // An upgraded socket defaults to half-open: the peer's FIN only ends the
    // READABLE side ('end'), it does NOT destroy the socket or fire 'close' —
    // so without this, one side hanging up (dropped wifi, killed CLI) leaves
    // the other socket open forever. destroy() is idempotent, so reacting to
    // both 'end' and 'close' on each side is a safe, redundant backstop.
    socket.on('end', () => upstreamSocket.destroy());
    upstreamSocket.on('end', () => socket.destroy());
    socket.on('close', () => upstreamSocket.destroy());
    upstreamSocket.on('close', () => socket.destroy());
    // The 101 detaches this socket from upstreamReq, so the request's 'error'
    // listener no longer covers it. A link that flaps mid-session then raises
    // 'error' (write EPIPE / read ECONNRESET) on a socket nobody listens to,
    // which Node escalates to an uncaught exception — one dropped WebSocket
    // would kill the proxy for every other session. Close the pair instead.
    upstreamSocket.on('error', () => socket.destroy());
  });

  // Upstream answered with a plain response instead of the 101: the handshake
  // was refused (an expired credential, an unknown session). Without this the
  // client socket hung with no answer until it timed out, and nothing was
  // logged. Relay the status so the client sees the refusal it was given.
  upstreamReq.on('response', (upstreamRes) => {
    log(`[TeamClaude] ${tag}WebSocket ${path} refused by upstream (${upstreamRes.statusCode})`);
    const headerLines = Object.entries(upstreamRes.headers)
      .filter(([k]) => !CONNECTION_SPECIFIC_HEADERS.has(k.toLowerCase()) && k.toLowerCase() !== 'content-length')
      .filter(([k]) => !(stripOverage && isOverageHeader(k)))
      .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`);
    try {
      socket.write([`HTTP/1.1 ${upstreamRes.statusCode} ${upstreamRes.statusMessage}`, ...headerLines, 'Connection: close'].join('\r\n') + '\r\n\r\n');
    } catch { /* already gone */ }
    upstreamRes.resume();
    socket.destroy();
  });

  upstreamReq.on('error', (err) => {
    console.error('[TeamClaude] Remote Control WebSocket relay error:', describeConnectError(err));
    socket.destroy();
  });
  socket.on('error', () => upstreamReq.destroy());

  upstreamReq.end();
}

/**
 * Refuse a request whose body ran past the buffering cap.
 *
 * The 413 goes out first and the request is torn down only once it has been
 * flushed. The order matters: destroying first races the answer off the
 * socket, while merely ending the response makes Node drain (read and discard)
 * the rest of the body, which is exactly the traffic the cap exists to stop.
 * 'close' is raced against the flush so a client that has already gone away
 * cannot hold the handler open waiting for a 'finish' that never comes.
 * Mid-stream (headers already out) there is no status left to send.
 */
async function refuseOversizedBody(req, res) {
  if (!res.headersSent) {
    res.writeHead(413, { 'Content-Type': 'application/json' });
    await new Promise((resolve) => {
      res.once('close', resolve);
      res.end(JSON.stringify({
        type: 'error',
        error: { type: 'invalid_request_error', message: 'Request body too large' },
      }), resolve);
    });
  }
  req.destroy();
}

/**
 * Relay a request to upstream on the client's own terms: no pooled account
 * credentials are injected and the body goes through unchanged, with only
 * content-type, accept and user-agent forwarded (one of them configured as a
 * usage dimension in `strip` counts as not sent). On the way back the
 * connection-specific headers (CONNECTION_SPECIFIC_HEADERS), the stale
 * framing ones (content-encoding, content-length) and an upstream copy of
 * CORRELATION_HEADER (the proxy's own) are dropped, and so is the per-org
 * billing family when `stripOverage` is set (see isOverageHeader).
 * The answer is held whole and relayed in one write, so one larger than the
 * hold limit (resolveBufferedResponseLimit) is a 502 instead (a token answer
 * is a few hundred bytes).
 */
async function relayRaw(req, res, upstream, sx, maxBodyBytes = DEFAULT_MAX_BODY_BYTES, stripOverage = false, strip = /** @type {Set<string>|null} */ (null)) {
  const bodyChunks = [];
  let bodyBytes = 0;
  for await (const chunk of req) {
    bodyBytes += chunk.length;
    // Same cap as the forward path: this buffers too, and a token exchange is
    // a few hundred bytes.
    if (bodyBytes > maxBodyBytes) { await refuseOversizedBody(req, res); return; }
    bodyChunks.push(chunk);
  }
  const body = Buffer.concat(bodyChunks);

  // A usage-dimension header is the operator's label, consumed here: one
  // configured on any of the three names below is read as not sent, so the
  // default goes upstream in its place.
  const sent = (/** @type {string} */ name) => (strip?.has(name) ? undefined : req.headers[name]);
  try {
    const upstreamRes = await upstreamFetch(`${upstream}${req.url}`, {
      method: req.method,
      headers: {
        'content-type': sent('content-type') || 'application/json',
        'accept': sent('accept') || 'application/json',
        'user-agent': sent('user-agent') || 'node',
      },
      body: body.length > 0 ? body : undefined,
    }, sx, sx?.useByDefault());

    const held = await holdBody(upstreamRes.body);
    if (!held.buf) { await refuseOversizedResponse(res, held.body, 'Token refresh passthrough'); return; }
    const responseHeaders = {};
    for (const [key, value] of upstreamRes.headers.entries()) {
      // The body is plain: relayRaw sends no accept-encoding, so the default
      // transport is answered unencoded, and under TEAMCLAUDE_UPSTREAM_GLOBAL_FETCH
      // fetch decompresses the encoding it asked for. So drop content-encoding and
      // the stale content-length (both would describe compressed bytes) — else a
      // gzip'd upstream response reaches the client mis-framed / truncated.
      // All of the connection-specific set, not just transfer-encoding and
      // connection: this path serves /v1/oauth/token on the MITM's h2 server
      // too, where writeHead throws on most of them (and an upstream that is
      // itself a Node server sends `Keep-Alive` by default), and over h1
      // writeHead throws on trailer for any answer it does not send chunked:
      // one with no body (a 204, a 304, an answer to HEAD), one with a
      // Content-Length, any answer to an HTTP/1.0 client.
      if (CONNECTION_SPECIFIC_HEADERS.has(key) || key === 'content-encoding' || key === 'content-length') continue;
      if (key === CORRELATION_HEADER) continue;
      if (stripOverage && isOverageHeader(key)) continue;
      responseHeaders[key] = value;
    }
    res.writeHead(upstreamRes.status, responseHeaders);
    res.end(held.buf);
  } catch (err) {
    console.error('[TeamClaude] Raw relay error:', describeConnectError(err));
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'proxy_error', message: 'Upstream unreachable' } }));
    }
  }
}


function logTimestamp() {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

// How much of each request the `logDir` log records. 'body' is what the logger
// has always done; 'headers' drops both body sections, which is the difference
// between a kilobyte and a megabyte per request.
const LOG_LEVELS = new Set(['off', 'headers', 'body']);
const DEFAULT_LOG_LEVEL = 'body';

export function resolveLogLevel(config) {
  const level = config?.logLevel;
  return LOG_LEVELS.has(level) ? level : DEFAULT_LOG_LEVEL;
}

// Bodies are what make the log large, and a cap bounds nothing unless it
// actually applies: at 256 KiB the kept head and tail are each larger than
// anyone reads by eye, while a request log stops scaling with the context the
// request carried. 0 opts out, as with the other bounding settings.
const DEFAULT_LOG_MAX_BODY_BYTES = 262_144;

export function resolveLogMaxBodyBytes(config) {
  const raw = config?.logMaxBodyBytes;
  // A quoted number in hand-edited JSON is a common slip, so read it. A blank
  // string is not a number and means "unset", which must reach the default:
  // Number('') is 0, and 0 here would be the unbounded logging this bounds.
  // Number() on null or true would likewise read as 0 and 1 rather than junk.
  const max = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
  if (max === 0) return 0;
  return Number.isFinite(max) && max > 0 ? max : DEFAULT_LOG_MAX_BODY_BYTES;
}

// Cap on a buffered request body. The forward path buffers the whole body so
// it can be resent on another account after a 429; without a cap, one request
// holds as much of the proxy's memory as its client cares to send. 64 MiB sits
// well above a Claude Code request (a 1M-token context is a few MiB of text)
// but below what the API itself accepts: its documented request limits are 128
// MB for Messages and Token Counting, 256 MB for Message Batches and 500 MB for
// the Files API, so a request between 64 MiB and those (a large inline PDF, a
// big batch, a file upload) is refused here with a 413 that upstream would have
// taken. `proxy.maxBodyBytes` overrides it; 0 opts out.
//
// The cap is per request, not per client or for the process: each body is kept
// until its answer has been relayed (a retry may need it), so the requests in
// flight together hold up to this many bytes each, and nothing bounds the sum.
// Each holds more than its body, too: a body rewritten for the account serving
// it (rewriteRequestBody) is a second copy held beside it for the attempt, and
// the answer may be held as well (resolveBufferedResponseLimit).
export const DEFAULT_MAX_BODY_BYTES = 64 * 1024 * 1024;

export function resolveMaxBodyBytes(config) {
  const raw = config?.proxy?.maxBodyBytes;
  // Same reading rules as resolveLogMaxBodyBytes: a quoted number counts, a
  // blank string means unset, and 0 is the explicit opt-out.
  const max = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
  if (max === 0) return Infinity;
  return Number.isFinite(max) && max > 0 ? max : DEFAULT_MAX_BODY_BYTES;
}

// The names openRequestLog writes, and nothing else. Deletion keys off this
// pattern rather than off mtime so a file the logger did not create cannot
// match: the directory is one the operator named, and may hold anything.
const LOG_FILE_RE = /^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})\.(\d{3})_\d{5,}\.log$/;
const LOG_SWEEP_INTERVAL_MS = 10 * 60_000;
const DEFAULT_LOG_RETENTION_HOURS = 72;

export function resolveLogRetentionHours(config) {
  const raw = config?.logRetentionHours;
  // Strings only, and it matters most here: this is the setting that deletes.
  // A quoted "0" must mean "keep everything" rather than falling back to the
  // default and deleting, and a quoted "720" must not silently become 72. A
  // blank string means "unset" and reaches the default, since Number('') is 0.
  // Number() on null or true would instead read as 0 and 1.
  const hours = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
  if (hours === 0) return 0;
  return Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_LOG_RETENTION_HOURS;
}

/**
 * Delete expired request logs from `logDir`, returning how many were removed.
 *
 * Candidates come from the filename, which openRequestLog stamps in local time,
 * so the scan costs one readdir and no stat for everything it skips — it has to
 * stay cheap over a directory holding tens of thousands of files. Anything that
 * is not a file, not name-matched, or inside a subdirectory is left alone.
 *
 * Only names already past the cutoff are stat'd, and mtime has to agree before
 * the unlink. The name's clock is local, so a machine that changes timezone (a
 * laptop does it by itself) can age a file by hours; mtime is absolute. Every
 * disagreement between the two therefore keeps the file, which is the bias this
 * operation needs — including for a file still being appended to, whose mtime
 * is fresh however old its name looks.
 */
export async function sweepRequestLogs(logDir, retentionHours, now = Date.now()) {
  if (!(retentionHours > 0)) return 0;
  const cutoff = now - retentionHours * 3600_000;
  let entries;
  try {
    entries = await readdir(logDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const m = LOG_FILE_RE.exec(entry.name);
    if (!m) continue;
    const started = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]).getTime();
    // Negated so anything not definitively older than the cutoff is skipped.
    // The pattern admits only digits and Date rolls every such combination into
    // a real time, so this cannot be indeterminate today; the shape keeps the
    // bias toward skipping if the pattern is ever loosened.
    if (!(started < cutoff)) continue;
    const path = join(logDir, entry.name);
    try {
      const { mtimeMs } = await stat(path);
      if (!(mtimeMs < cutoff)) continue;
    } catch {
      continue;
    }
    try {
      await unlink(path);
      removed++;
    } catch { /* already gone, or a concurrent sweep won the race */ }
  }
  return removed;
}

// A per-request log that streams to disk as the request/response flow, instead
// of buffering the whole body in memory and writing once at the end. The file
// is opened on first write; header sections are written verbatim and bodies are
// streamed through BodyWriter (JSON pretty-printed on the fly, SSE/other raw),
// so even a ~1M-token response costs only the current chunk.
// Process-wide sequence for log file names. The per-request id is per
// listener (the base server and each MITM pin server count from zero), so two
// listeners could open the same "<ms-timestamp>_<id>" name in one millisecond
// and interleave two requests in one file. A single counter cannot collide.
let logFileSeq = 0;

function openRequestLog(logDir, _reqId, { level = DEFAULT_LOG_LEVEL, maxBodyBytes = DEFAULT_LOG_MAX_BODY_BYTES } = {}) {
  const filename = `${logTimestamp()}_${String(++logFileSeq).padStart(5, '0')}.log`;
  // 0600: the file holds the full request and response bodies.
  const ws = createWriteStream(join(logDir, filename), { flags: 'a', mode: 0o600 });
  let ended = false;
  let failed = false;
  // Whether the last write was queued rather than flushed. The streaming path
  // asks drain() so a disk that cannot keep up with upstream pauses the relay
  // instead of the body piling up in the stream's buffer — the "only the
  // current chunk in memory" promise has to hold for the socket underneath the
  // formatter too.
  let backlogged = false;
  const fail = (err) => {
    if (failed) return;
    failed = true;
    console.error(`[TeamClaude] Request log ${filename} abandoned: ${err.message}`);
  };
  ws.on('error', fail);
  const write = (s) => {
    if (ended || failed || !s) return;
    backlogged = !ws.write(Buffer.from(String(s), 'latin1'));
  };
  // Logging must never fail the request it describes. The formatter runs on
  // whatever bytes the client or upstream produced, so a throw here is a log
  // problem, not a request problem: record it once and go on relaying.
  const guarded = (fn) => { try { return fn(); } catch (err) { fail(err); return undefined; } };
  const drain = () => {
    if (!backlogged || ended || failed || ws.destroyed) return null;
    return new Promise((resolve) => {
      const done = () => { ws.off('drain', done); ws.off('close', done); ws.off('error', done); backlogged = false; resolve(); };
      ws.once('drain', done);
      ws.once('close', done);
      ws.once('error', done);
    });
  };
  return {
    write,
    // Stream a complete body buffer under a section header.
    body(label, buf, contentType) { guarded(() => this._body(label, buf, contentType)); },
    _body(label, buf, contentType) {
      if (level === 'headers') return;
      if (!buf || !buf.length) { write(`\n\n=== ${label} ===\n(empty)`); return; }
      if (maxBodyBytes > 0) {
        // A complete body is already held whole, so keeping its tail costs no
        // extra memory — and the tail is where the newest message and the latest
        // tool result sit, which is usually what the log was opened for.
        const half = Math.max(1, Math.floor(maxBodyBytes / 2));
        const dropped = buf.length - 2 * half;
        if (dropped > 0) {
          // The tail goes in raw. Replaying it through the head's formatter would
          // carry that formatter's depth and in-string state across the gap: the
          // indentation would be wrong, and once the tail's closing brackets
          // outnumber the depth it throws on a negative repeat count.
          const head = new BodyWriter(write, label, contentType || '');
          head.chunk(buf.subarray(0, half));
          head.end();
          write(`\n${truncationNote(dropped)}\n`);
          write(buf.subarray(buf.length - half).toString('latin1'));
          return;
        }
      }
      const whole = new BodyWriter(write, label, contentType || '');
      whole.chunk(buf);
      whole.end();
    },
    // A BodyWriter to append chunks incrementally (e.g. an SSE response), or
    // null when the level records no bodies — streamResponse takes either.
    bodyWriter(label, contentType) {
      if (level === 'headers') return null;
      const bw = new BodyWriter(write, label, contentType || '', maxBodyBytes);
      return {
        chunk: (buf) => guarded(() => bw.chunk(buf)),
        end: () => guarded(() => bw.end()),
        drain,
      };
    },
    end() { if (!ended) { ended = true; if (!failed) ws.end('\n'); else ws.destroy(); } },
  };
}

function formatHeaders(headers) {
  if (headers.entries) {
    return [...headers.entries()].map(([k, v]) => `  ${k}: ${v}`).join('\n');
  }
  return Object.entries(headers).map(([k, v]) => `  ${k}: ${v}`).join('\n');
}

// Failures that say nothing about the ACCOUNT, only about the socket. Retrying
// can succeed where failing over cannot, and closing fast lets Node evict the
// dead socket so the client's retry reconnects cleanly. EPIPE joins the set as
// the write-side sibling of ECONNRESET.
//
// ECONNREFUSED sits here despite being arguably a property of the host. It is
// already unconditionally transient, so making it conditional converts every gap
// in that condition into a regression instead of leaving an unfixed case. One
// such gap was measurable before the other-host scan gated on selection's own
// eligibility predicate: a disabled account carrying its own `upstream` was
// never selected, never entered `ctx.tried`, and satisfied the condition
// indefinitely — a four-account fleet spent three accounts on a refused
// connection and answered rate_limit_error. That instance is closed; keeping
// ECONNREFUSED unconditional means any future gap stays a non-regression.
const SOCKET_TRANSIENT = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
  'TEAMCLAUDE_HEADERS_TIMEOUT', 'TEAMCLAUDE_BODY_TIMEOUT',
]);

// Failures that are a property of the HOST being dialled: name resolution and
// routing. The hostname has no per-account component, so every account produces
// the same failure, and walking the fleet spends an upstream call per account to
// learn the same thing. The client is then told its quota is exhausted because a
// name would not resolve.
//
// Conditional, because an account may name its own `upstream` for a third-party
// backend. Where an untried account would dial a different host, this failure
// says nothing about that one, and failing over is correct.
const HOST_TRANSIENT = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN']);

/**
 * Every error code a failure carries: its own, its `cause`'s, and its
 * children's. Node's global fetch puts the real error on `cause`, and the
 * happy-eyeballs dialer reports an all-addresses-failed connect as an
 * AggregateError that may carry no top-level code at all, with the reason
 * recorded once per address.
 */
function errorCodes(err) {
  const codes = [err?.code, err?.cause?.code];
  for (const child of err?.errors || []) codes.push(child?.code);
  for (const child of err?.cause?.errors || []) codes.push(child?.code);
  return codes.filter(Boolean);
}

/**
 * Should this upstream failure close the connection for the client to retry,
 * instead of being failed over to the next account?
 *
 * `otherHostAvailable` states whether an untried account would dial a different
 * host, which is what makes a host-scoped failure worth failing over. Exported
 * for its own tests.
 */
export function isTransientUpstreamError(err, { otherHostAvailable = false } = {}) {
  if (!(err instanceof Error)) return false;
  // The account's OWN routing proxy could not be reached. Read before the
  // socket codes, which the failure also carries (on `cause`) and which say
  // the opposite: an ECONNREFUSED is "the same for every account" only when it
  // comes from the host they all dial. From one account's proxy it describes
  // that account alone, the next account leaves by another path, and nothing
  // of the request has been sent, so failing over is both safe and the fix.
  // Closing for the client to retry would hand the retry to the same account.
  if (isRoutingFailure(err)) return false;
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return true;
  const codes = errorCodes(err);
  if (codes.some(c => SOCKET_TRANSIENT.has(c))) return true;
  if (codes.some(c => HOST_TRANSIENT.has(c))) return !otherHostAvailable;
  // Read last, and only once no code has been found. Node's global fetch, which
  // `TEAMCLAUDE_UPSTREAM_GLOBAL_FETCH` selects, reports every failure with this
  // message and the real error on `.cause`; checking it earlier would answer for
  // the whole transport before the codes above were consulted, so a host-scoped
  // failure there would never reach its conditional arm.
  if (typeof err.message === 'string' && err.message.includes('fetch failed')) return true;
  return false;
}

/**
 * What a cordon answers besides the account: how many conversations are still
 * on it (`remaining`; at 0 nothing has run there for an hour and nothing is
 * open) and how many other accounts of its provider are neither disabled nor
 * cordoned (`inService`; at 0 every new conversation for it is refused).
 * @param {any} accountManager
 * @param {{ name: string, cordoned: boolean }} result
 * @param {unknown} org the request's org filter, if it sent one
 * @returns {{ remaining?: number, inService?: number }}
 */
function cordonAnswer(accountManager, result, org) {
  const accounts = accountManager.accounts || [];
  // By the name the write resolved, narrowed by the org it was given: one
  // email can hold accounts in several orgs, and a count of the wrong one
  // would read as empty while the cordoned one still serves.
  const matches = matchAccounts(accounts, result.name, typeof org === 'string' && org ? org : undefined);
  if (matches.length !== 1) return {};
  const live = matches[0];
  const provider = providerOf(live);
  const inService = accounts.filter((/** @type {Record<string, any>} */ a) => a !== live && canServeProvider(a, provider) && !a.disabled && !a.cordoned).length;
  return { ...(result.cordoned ? { remaining: accountManager.cordonRemaining(live.index) } : {}), inService };
}

/**
 * The accounts this request could ever have landed on, disabled ones included.
 *
 * Both halves of the exhaustion answer — how many accounts ran out, and how long
 * until one of them is back — used to be read off the whole fleet. On a mixed
 * fleet that is the wrong pool twice over: a Codex request has no claim on the
 * Anthropic subscriptions beside it, so neither their capacity nor their reset
 * windows say anything about why it was refused.
 *
 * Eligibility here is only the two gates a request cannot argue with, the ones
 * that hold however rotation goes: the provider partition (a Claude Max token
 * and a ChatGPT token are each issued to one app and cannot be spent by the
 * other) and the route/ownership rule that decides which accounts a model id may
 * use at all. Everything else selection weighs — quota, throttles, priority,
 * session affinity — is a reason an eligible account is unavailable RIGHT NOW,
 * which is the very thing the caller is measuring; folding those in would leave
 * an empty set and nothing to measure.
 *
 * Disabled and cordoned accounts stay in, because the message counts them
 * separately: they are the aside that says the fleet is smaller than the
 * config looks.
 *
 * @param {import('./account-manager.js').AccountManager} accountManager
 * @param {string|null|undefined} model
 * @param {string|undefined} provider
 * @returns {Record<string, any>[]}
 */
export function candidateAccounts(accountManager, model, provider) {
  return (accountManager.accounts || []).filter(a =>
    canServeProvider(a, provider || DEFAULT_PROVIDER) && accountManager._routeAllows(a, model));
}

/**
 * A wait in seconds, written the way a person would say it.
 *
 * The retry-after is now the real window, which can be days, and "resets in
 * 259200s" makes the operator do the division before they learn whether to get
 * a coffee or go home. Short waits stay in seconds, since that is the unit the
 * header beside the message carries and the two are easy to match up by eye.
 * Everything longer is rounded UP to the unit shown, so the text never promises
 * capacity sooner than the header does.
 *
 * Not `formatDuration` from status-renderer.js: that one is private to the
 * status view, packs its units together ("2d3h") for a narrow column, and
 * leaves seconds at one minute. This is a sentence, not a column.
 *
 * @param {number} seconds
 * @returns {string}
 */
export function formatWait(seconds) {
  if (seconds < 120) return `${seconds}s`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) {
    const rest = minutes % 60;
    const hours = Math.floor(minutes / 60);
    return rest ? `${hours}h ${rest}m` : `${hours}h`;
  }
  // Past a day the minutes are noise, so they are folded up into the hour.
  const hours = Math.ceil(minutes / 60);
  const rest = hours % 24;
  const days = Math.floor(hours / 24);
  return rest ? `${days}d ${rest}h` : `${days}d`;
}

// How many credential-dead accounts the synthetic 429 names before it says
// "and N more". The sentence is read in a client's one-line error, not a report.
const EXHAUSTED_MESSAGE_MAX_NAMES = 3;

/**
 * The message behind the synthetic 429, when no account can serve the request.
 *
 * The old wording — `All N accounts exhausted. Retry in 60s.` — was wrong in
 * three ways at once, and each one pushed the operator somewhere unhelpful
 * (#168):
 *
 *   - N counted every configured account, including ones the operator had
 *     disabled. An account deliberately out of rotation is not capacity that
 *     ran out.
 *   - it never named the model, so a family-specific refusal (Fable spent,
 *     Opus fine) read as the whole proxy being out of capacity.
 *   - "exhausted" reads terminal while "retry in 60s" reads transient, so the
 *     operator retried by hand instead of looking at what was actually blocked.
 *
 * Counts only the accounts that were candidates, names the model when the
 * request carried one, and says plainly that the wait is until a window resets.
 *
 * "Candidates" was the word but not the behaviour: the count went on filtering
 * the whole fleet by `disabled` alone, so a Codex request with three accounts to
 * its name reported all twelve as being at their quota — nine of them Anthropic
 * accounts it could never have used, and an operator reading that goes looking
 * for a fleet-wide outage. The set now arrives from the caller, already narrowed
 * (`candidateAccounts`), and is the same set the retry-after beside it was
 * measured from, so the number and the wait cannot disagree about who was even
 * asked.
 *
 * That wording was then wrong a different way (#407). One account at a real
 * family quota, another with headroom but in `error` — typically
 * `invalid_grant`, after a Claude Code `/login` elsewhere rotated the refresh
 * token — and the proxy rightly skips both, yet the client read "all 2 accounts
 * are at their quota or rate limit". The TUI went on showing the errored
 * account's quota bars with room in them, so the operator waited out a reset
 * that was never going to help, when the fix was `teamclaude login`.
 *
 * Blockers are told apart by the next step they call for, and there are four:
 * log in again, resolve what upstream refused the account over (status names
 * it), fix the account's routing proxy, or wait. A dead credential is read off `status === 'error'`
 * directly rather than through `unavailableReason`, for two reasons. It is
 * exactly the test `computeRetryAfter` uses to leave an account's clocks out of
 * the wait, so the accounts named here and the accounts the wait ignores are
 * one set by construction. And `unavailableReason` reports a budget cap or an
 * entitlement cooldown ahead of `error`, which would file a dead token under
 * "wait for the reset" whenever the two coincide. Everything that is not a dead
 * credential — quota, throttle, upstream rejection, a cap, and an OAuth
 * entitlement denial, which is an org-policy 403 on a timed cooldown and not
 * something a new login repairs — stays in the quota/rate-limit group.
 *
 * An account inside its routing cooldown (its own proxy could not be reached)
 * is the third: no quota is resetting, so "Quota resets in 28s" over a proxy
 * that is down would send the operator to the wrong screen.
 *
 * @param {Record<string, any>[]} candidates
 * @param {string|null|undefined} model
 * @param {number} retryAfter
 * @returns {string}
 */
export function exhaustedMessage(candidates, model, retryAfter) {
  // A cordoned account takes no new conversation, so it is set apart like a
  // disabled one, and counted on its own: an uncordon is the way back.
  const eligible = candidates.filter(a => !a.disabled && !a.cordoned);
  const cordoned = candidates.filter(a => !a.disabled && a.cordoned).length;
  const disabled = candidates.length - eligible.length - cordoned;

  const scope = model ? ` for ${model}` : '';
  // No eligible account is not exhaustion. Nothing is going to reset, so a wait
  // is the wrong advice and "all 0 accounts are at their quota" is the wrong
  // sentence: either the operator disabled the ones that qualify, or none
  // qualifies at all — a route's account list crossed with the provider
  // partition, which leaves a route that looks healthy in `teamclaude status`
  // and can serve nothing.
  if (!eligible.length) {
    if (cordoned) {
      return `No account can serve this request${scope}: every account eligible for it is cordoned (${cordoned})${disabled ? ` or disabled (${disabled})` : ''}, and a cordoned account takes no new conversations (teamclaude uncordon <account> puts one back).`;
    }
    return disabled
      ? `No account can serve this request${scope}: every account eligible for it is disabled (${disabled}).`
      : `No account can serve this request${scope}: no configured account is eligible for it — check the model's route and which provider its accounts belong to.`;
  }
  const aside = disabled || cordoned
    ? ` (${[disabled ? `${disabled} more disabled` : '', cordoned ? `${cordoned} cordoned` : ''].filter(Boolean).join(', ')})`
    : '';
  const when = retryAfter > 0
    ? ` Quota resets in ${formatWait(retryAfter)}.`
    : ' Retry shortly.';

  const dead = eligible.filter(a => a.status === 'error');
  const refused = dead.filter(isRefused);
  const relogin = dead.filter(a => !refused.includes(a));
  const now = Date.now();
  const unreachable = eligible.filter(a => a.status !== 'error' && a.routingFailedUntil > now);
  if (!dead.length && !unreachable.length) {
    const pool = eligible.length === 1 ? '1 account' : `${eligible.length} accounts`;
    return `No account can serve this request${scope}: all ${pool}${aside} are at their quota or rate limit.${when}`;
  }

  // Named, because "one of your accounts" sends the operator off to the status
  // view to learn which. Capped, because this text lands in a client's error
  // line and a fleet that lost every token at once would fill it. Sanitised,
  // because an account name comes out of an OAuth payload and is not ours.
  const named = (/** @type {Record<string, any>[]} */ list) => {
    const shown = list.slice(0, EXHAUSTED_MESSAGE_MAX_NAMES).map(a => `"${safeLine(a.name, 64)}"`).join(', ');
    const unnamed = Math.max(0, list.length - EXHAUSTED_MESSAGE_MAX_NAMES);
    return `${list.length === 1 ? 'account' : 'accounts'} ${shown}${unnamed ? ` and ${unnamed} more` : ''}`;
  };
  const blockers = [];
  if (relogin.length) blockers.push(`${named(relogin)} ${relogin.length === 1 ? 'needs' : 'need'} re-login (run: teamclaude login)`);
  if (refused.length) blockers.push(`${named(refused)} ${refused.length === 1 ? 'was' : 'were'} refused by upstream (see: teamclaude status)`);
  if (unreachable.length) {
    blockers.push(`${named(unreachable)} cannot reach ${unreachable.length === 1 ? 'its' : 'their'} routing proxy (see: teamclaude routing <name>)`);
  }

  // Every account that could take this request is blocked by something a wait
  // does not fix. No reset clause: no window is being waited on, and the
  // retry-after the caller worked out is only the interval it falls back to.
  const waiting = eligible.length - dead.length - unreachable.length;
  if (!waiting) {
    return `No account can serve this request${scope}: ${blockers.join('; ')}, and no other account is eligible for it.${aside}`;
  }

  const rest = waiting === 1
    ? '1 account is at its quota or rate limit'
    : `${waiting} accounts are at their quota or rate limit`;
  return `No account can serve this request${scope}: ${blockers.join('; ')}; ${rest}.${when}${aside}`;
}

/**
 * The machine-readable half of the all-exhausted refusal, read beside
 * `exhaustedMessage`. Both the refusal and an upstream rate limit reach the
 * client as `rate_limit_error`, so `error_code` is how a client tells them
 * apart without parsing the sentence.
 *
 * - No account is eligible at all (the branch `exhaustedMessage` words as "No
 *   account can serve"): `no_eligible_account`, a configuration problem, with
 *   `resets_at` null.
 * - Otherwise `pool_exhausted`. `resets_at` is the real reset clock behind the
 *   retry-after, as `retryWait` reports it, and null when that wait is the
 *   untimed fallback (a dead credential, an untimed block): no reset is known,
 *   and naming the fallback would send a reader to a reset that does not exist.
 *
 * @param {Record<string, any>[]} candidates
 * @param {number} retryAfter
 * @param {number|null} resetAt absolute epoch ms of the real reset, or null
 * @returns {{ error_code: string, retry_after_seconds: number, resets_at: string | null }}
 */
export function exhaustedDetails(candidates, retryAfter, resetAt) {
  if (!candidates.some(a => !a.disabled && !a.cordoned)) {
    return { error_code: 'no_eligible_account', retry_after_seconds: retryAfter, resets_at: null };
  }
  return {
    error_code: 'pool_exhausted',
    retry_after_seconds: retryAfter,
    resets_at: resetAt == null ? null : new Date(resetAt).toISOString(),
  };
}

/**
 * The reset of a usage-limit 429 in the two forms a client reads one from:
 * `anthropic-ratelimit-unified-status: rejected` with
 * `anthropic-ratelimit-unified-reset` (epoch seconds), the shape of
 * Anthropic's own usage-limit refusal, and a "(reset after 2h13m5s)" suffix
 * for the message, which Claude Code copies into its "API Error:" result.
 * T3 Code reads either one to resume a thread at the reset. Both are empty
 * when `resetAt` is null: a reader would resume at a reset that does not
 * exist, such as the untimed fallback or the pinned path's five-second retry.
 *
 * @param {number|null} resetAt absolute epoch ms of the real reset, or null
 * @param {number} [now]
 * @returns {{ headers: Record<string, string>, suffix: string }}
 */
export function resetSignal(resetAt, now = Date.now()) {
  if (resetAt == null || !(resetAt > now)) return { headers: {}, suffix: '' };
  const total = Math.ceil((resetAt - now) / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const wait = h ? `${h}h${m}m${s}s` : m ? `${m}m${s}s` : `${s}s`;
  return {
    headers: {
      'anthropic-ratelimit-unified-status': 'rejected',
      'anthropic-ratelimit-unified-reset': String(Math.ceil(resetAt / 1000)),
    },
    suffix: ` (reset after ${wait})`,
  };
}

/**
 * The all-exhausted refusal's reset, stated in the headers Claude Code reads a
 * usage limit from.
 *
 * Without them Claude Code takes the synthetic 429 for a transient throttle
 * ("Server is temporarily limiting requests (not your usage limit)") and
 * reports a `rate_limit_event` that is `rejected` but has no `resetsAt` or
 * `rateLimitType`. A host that resumes a turn once the limit resets (T3 Code's
 * auto-resume, for one) then has no reset to wait for, and the turn stays
 * failed after the pool has recovered. With `representative-claim` and `reset`
 * present, Claude Code reports a usage limit with the pool's real reset, as it
 * does for a single account's own limit.
 *
 * They are sent only when a usage window is what holds the pool (`window`, from
 * `retryWait`), and then name that window. A pool held by anything else (a 429
 * pause, an entitlement denial, a dead credential, an untimed block) keeps the
 * bare 429, which Claude Code reports as "not your usage limit", and for those
 * that is the accurate message. The caller sends them only for an Anthropic
 * request: they are Anthropic's headers, and a Codex client reads none of them.
 *
 * @param {number|null} resetAt absolute epoch ms the pool frees at, or null
 * @param {UsageWindow|null} window the usage window holding the pool, or null
 * @param {number} [now]
 * @returns {Record<string, string>}
 */
export function exhaustedLimitHeaders(resetAt, window, now = Date.now()) {
  if (!window || resetAt == null || !Number.isFinite(resetAt) || resetAt <= now) return {};
  return {
    'anthropic-ratelimit-unified-status': 'rejected',
    // Rounded up, so a host that resumes at this second is not early.
    'anthropic-ratelimit-unified-reset': String(Math.ceil(resetAt / 1000)),
    'anthropic-ratelimit-unified-representative-claim': window,
  };
}

/**
 * The same refusal for the Codex CLI, which reads neither form above. It ends a
 * turn as a usage limit only on `error.type: usage_limit_reached`; any other 429
 * it retries, sleeping out a retry-after of hours with the turn still open.
 *
 * The reset has to be in the `x-codex-*` headers as well as the body. Codex
 * passes them on as the account's current limits, T3 Code snoozes a thread until
 * the latest reset among the full ones, and a window a reading leaves out keeps
 * its last value. So both positions are stated: the pool's reset as a full
 * window, and the other zeroed, which is how this API says "not applicable".
 * Without that, one account's spent week outlived the other's return.
 *
 * Null for any other provider, and when no reset is known: that refusal is worth
 * a retry in a minute, which Codex does not do after a usage limit.
 *
 * @param {string|null|undefined} provider
 * @param {number|null} resetAt absolute epoch ms of the real reset, or null
 * @param {number} [now]
 * @returns {{ headers: Record<string, string>, error: { type: string, resets_at: number, resets_in_seconds: number } } | null}
 */
export function codexLimitSignal(provider, resetAt, now = Date.now()) {
  if (provider !== 'codex' || resetAt == null || !(resetAt > now)) return null;
  const at = Math.ceil(resetAt / 1000);
  // The pool's reset is not one account's window, so its length says which kind.
  const minutes = resetAt - now <= 5 * 3600_000 ? 300 : 10080;
  return {
    headers: {
      'x-codex-primary-used-percent': '100',
      'x-codex-primary-window-minutes': String(minutes),
      'x-codex-primary-reset-at': String(at),
      'x-codex-secondary-used-percent': '0',
      'x-codex-secondary-window-minutes': '0',
    },
    error: { type: 'usage_limit_reached', resets_at: at, resets_in_seconds: Math.ceil((resetAt - now) / 1000) },
  };
}

// ── A refusal reported inside a 200 stream ───────────────────────────────────
//
// Every failover in forwardRequest keys on the upstream status, and the
// Responses API does not always use one: it answers 200, opens the SSE stream,
// and then reports "the selected model is at capacity" as an event in the body
// before any output. Measured on a five-account Codex pool, that was every
// refusal the pool saw — 937 × 200 and not one status-shaped failure — so the
// proxy relayed each one as an answer, on an account that may have been the
// only one refusing. The head of the stream is therefore read BEFORE its
// headers go out to the client: nothing has been written at that point, so the
// request is still retryable.

// The lifecycle events a Responses stream emits before it has committed to any
// output. While only these have been seen the stream is undecided and the peek
// keeps reading; the first event that is not one of them decides it.
//
// `response.metadata` is one of them: the ChatGPT backend sends it (moderation
// metadata, no output) between `response.in_progress` and the refusal, so a
// peek that let it decide released every refused stream as an answer and the
// hop never ran. On a stream that answers it arrives after the first delta,
// which has decided the peek by then.
const SSE_UNCOMMITTED_EVENTS = new Set(['response.created', 'response.queued', 'response.in_progress', 'response.metadata']);

/**
 * The failure codes that name the provider or the account rather than the
 * request. A stream whose first decisive event is a `response.failed` or
 * `error` carrying one of these takes one hop to a sibling. Any other code
 * (`invalid_prompt`, `invalid_request`, a content filter, ...) would be refused
 * identically by every account, so it is relayed and no sibling is spent.
 *
 * - `server_is_overloaded` — the Responses API's "selected model is at
 *   capacity", the case this exists for.
 * - `server_error` — the Responses API's own 5xx, reported in-band.
 * - `rate_limit_exceeded` — a throttle that arrived after the 200.
 * - `usage_limit_reached` — the ChatGPT plan's own limit. It is this account's
 *   alone, so a sibling is the one thing that can answer.
 * - `overloaded_error` — Anthropic's `error.type` for a 529 reported inside a
 *   stream that had already opened.
 */
export const STREAM_FAILURE_CODES = new Set(['server_is_overloaded', 'server_error', 'rate_limit_exceeded', 'usage_limit_reached', 'overloaded_error']);

// The in-band failures that would have been a 5xx or a 429 as a status - the
// provider's, not the request's - so a stream that reports one delivered
// nothing (see the relay). Wider than the hop set above, which decides routing
// and stays as it is: Anthropic also reports `api_error` (500),
// `timeout_error` (504) and `rate_limit_error` (429) inside a stream that has
// opened.
const PROVIDER_FAILURE_CODES = new Set([...STREAM_FAILURE_CODES, 'api_error', 'timeout_error', 'rate_limit_error']);

// How much of a stream the peek may hold before releasing it undecided. The
// Codex lifecycle envelopes echo the whole request back, instructions included,
// so `response.created` alone can run to tens of KiB.
const DEFAULT_STREAM_PEEK_BUDGET_BYTES = 256 * 1024;
// How long the peek may hold the headers back. A slow first token is not a
// failure, and a stream that says nothing is released rather than waited on.
const DEFAULT_STREAM_PEEK_HOLD_MS = 10_000;

/**
 * The peek's two bounds. Read per call like the body idle timeout, so a test
 * can shrink them through TEAMCLAUDE_STREAM_PEEK_BUDGET_BYTES and
 * TEAMCLAUDE_STREAM_PEEK_HOLD_MS without reloading the module. Unset, empty or
 * non-positive means the default.
 * @returns {{ budgetBytes: number, holdMs: number }}
 */
export function resolveStreamPeekBounds() {
  const budget = Number(envVar('STREAM_PEEK_BUDGET_BYTES'));
  const hold = Number(envVar('STREAM_PEEK_HOLD_MS'));
  return {
    budgetBytes: budget > 0 ? budget : DEFAULT_STREAM_PEEK_BUDGET_BYTES,
    holdMs: hold > 0 ? hold : DEFAULT_STREAM_PEEK_HOLD_MS,
  };
}

// What an in-stream failure may spend before it is relayed (`streamFailover`).
// One hop and no retry is the default: a second account refusing the same way
// is usually the provider talking. It is not always. When a provider is short
// of capacity it refuses a share of all requests for seconds at a time, on
// every account at once, and tells the client to stay away for minutes; the
// same account then answers the same request a few seconds later. A pool that
// sees this can let the failure walk more siblings (`hops`), and once they have
// all refused, wait and go around again (`retries`, `retryDelaySeconds`).
const DEFAULT_STREAM_FAILOVER = Object.freeze({ hops: 1, retries: 0, retryDelayMs: 5000 });
const STREAM_FAILOVER_MAX_RETRIES = 5;
const STREAM_FAILOVER_MAX_RETRY_DELAY_SECONDS = 60;

/**
 * `config.streamFailover`, read per request. A field that is not a whole
 * number in range (a finite number, for the delay) keeps its default, so a
 * slip in one field does not switch the others off.
 * @param {any} config
 * @returns {{ hops: number, retries: number, retryDelayMs: number }}
 */
export function resolveStreamFailover(config) {
  const raw = config?.streamFailover;
  if (!raw || typeof raw !== 'object') return DEFAULT_STREAM_FAILOVER;
  const whole = (/** @type {unknown} */ v, /** @type {number} */ max) =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max;
  const delay = raw.retryDelaySeconds;
  return {
    // No ceiling of its own: the accounts that can take the request bound it.
    hops: whole(raw.hops, Number.MAX_SAFE_INTEGER) ? raw.hops : DEFAULT_STREAM_FAILOVER.hops,
    retries: whole(raw.retries, STREAM_FAILOVER_MAX_RETRIES) ? raw.retries : DEFAULT_STREAM_FAILOVER.retries,
    retryDelayMs: typeof delay === 'number' && Number.isFinite(delay) && delay >= 0 && delay <= STREAM_FAILOVER_MAX_RETRY_DELAY_SECONDS
      ? delay * 1000
      : DEFAULT_STREAM_FAILOVER.retryDelayMs,
  };
}

// What the wall clock resolves to when it beats a read.
const STREAM_PEEK_TIMED_OUT = Symbol('stream peek timed out');

/**
 * The failure code a stream event reports, or null when it reports none.
 *
 * Three spellings: `response.failed` carries it under `response.error.code`;
 * the Responses API's `error` event carries it at the top level (`code`), or
 * nested under `error.code` on some backends; an Anthropic `error` event names
 * it by `error.type`.
 * @param {any} data
 * @returns {string|null}
 */
function streamFailureCode(data) {
  const code = data.response?.error?.code ?? data.response?.error?.type ?? data.error?.code ?? data.code ?? data.error?.type;
  return typeof code === 'string' ? code : null;
}

/**
 * @typedef {object} PeekedStream
 * @property {number|null} resetAt absolute reset of a streamed account limit
 * @property {string|null} failureCode the code that decided a hop, or null to release
 * @property {ReadableStream<Uint8Array>} body the bytes already read, then the rest of the same stream
 * @property {() => Promise<void>} cancel drop the stream without relaying it
 */

/**
 * Read the head of an SSE body before its headers reach the client and say
 * whether it reports its own failure.
 *
 * Reads until the first event that is not a lifecycle envelope, or until
 * `budgetBytes` are held or `holdMs` has passed, whichever comes first. The
 * verdict is the failure code when that event is a `response.failed` or
 * `error` naming one of STREAM_FAILURE_CODES, and null for everything else: a
 * delta (output is committed, and there is no retry behind committed output),
 * a request-fault error, an Anthropic `message_start`, a stream that ended,
 * either bound, a read error. Order decides this, not presence.
 *
 * Events are found by the same line scanner the usage parser uses and judged
 * on the parsed event's `type` alone: the lifecycle envelopes echo the whole
 * request back, so text inside `instructions` must never be able to look like
 * an event.
 *
 * The returned body replays what was read and then continues the same stream,
 * so a released peek costs the client nothing. A read the wall clock abandoned
 * is still pending on the reader, and the chunk it resolves with is real: the
 * replay awaits it before reading again rather than dropping it.
 *
 * @param {ReadableStream<Uint8Array>} stream
 * @param {{ budgetBytes?: number, holdMs?: number }} [bounds] defaults from resolveStreamPeekBounds
 * @returns {Promise<PeekedStream>}
 */
export async function peekStreamFailure(stream, bounds = {}) {
  const defaults = resolveStreamPeekBounds();
  const budgetBytes = bounds.budgetBytes ?? defaults.budgetBytes;
  const holdMs = bounds.holdMs ?? defaults.holdMs;
  const reader = stream.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  /** @type {Promise<ReadableStreamReadResult<Uint8Array>>|null} */
  let pending = null;
  let ended = false;
  let held = 0;
  // Mutated by the scanner's callback below, so an object rather than a
  // reassigned binding: the checker cannot see a closure's assignments.
  /** @type {{ decided: boolean, failureCode: string|null, resetAt: number|null }} */
  const verdict = { decided: false, failureCode: null, resetAt: null };
  const decoder = new TextDecoder();
  const scanner = createSseLineScanner((/** @type {string} */ line) => {
    if (verdict.decided) return;
    const payload = sseDataPayload(line);
    if (payload == null) return;
    /** @type {any} */
    let data;
    try { data = JSON.parse(payload); } catch { verdict.decided = true; return; }
    const type = typeof data?.type === 'string' ? data.type : '';
    if (SSE_UNCOMMITTED_EVENTS.has(type)) return;
    const code = type === 'response.failed' || type === 'error' ? streamFailureCode(data) : null;
    if (code === 'usage_limit_reached') verdict.resetAt = codexErrorReset(data.response?.error ?? data.error ?? data);
    verdict.decided = true;
    verdict.failureCode = code && STREAM_FAILURE_CODES.has(code) ? code : null;
  });

  const deadline = Date.now() + holdMs;
  try {
    while (!verdict.decided && !ended && held < budgetBytes) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      const read = pending ?? reader.read();
      // Kept if the clock wins below, for the replay to consume first. Its
      // rejection is observed there — or nowhere, once the peek is cancelled.
      read.catch(() => {});
      pending = read;
      /** @type {ReturnType<typeof setTimeout>|undefined} */
      let timer;
      const clock = new Promise((resolve) => { timer = setTimeout(() => resolve(STREAM_PEEK_TIMED_OUT), left); });
      const next = await Promise.race([read, clock]).finally(() => clearTimeout(timer));
      if (next === STREAM_PEEK_TIMED_OUT) break;
      pending = null;
      if (next.done) { ended = true; break; }
      chunks.push(next.value);
      held += next.value.byteLength;
      scanner.push(decoder.decode(next.value, { stream: true }));
    }
  } catch {
    // A read that failed mid-peek: release. The replay's next read reports the
    // same failure to streamResponse, which handles it as it always has.
    pending = null;
  }

  return {
    failureCode: verdict.failureCode,
    resetAt: verdict.resetAt,
    body: new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        if (ended) controller.close();
      },
      async pull(controller) {
        const read = pending ?? reader.read();
        pending = null;
        const { done, value } = await read;
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel(reason) { return reader.cancel(reason); },
    }),
    cancel: () => reader.cancel().catch(() => {}),
  };
}

/**
 * Whether a re-login is what brings an account back: it still holds the
 * refresh token the token endpoint refused (the dead-token guard in
 * AccountManager.ensureTokenFresh), and that refusal was not over the account
 * itself. A hold arms the same guard, but a re-login does not lift it, and its
 * own words say what to do (isRefused). A failed renewal's status alone does
 * not say so either, since a 400, 401 or 403 that was not the endpoint's own
 * refusal leaves the token in place (oauth.js isRefreshRejection).
 * @param {Record<string, any>|undefined} account
 */
function fixedByReLogin(account) {
  return !!account?._deadRefreshToken && account._deadRefreshToken === account.refreshToken && !isRefused(account);
}

/**
 * The advice for an account a re-login brings back: its own login command, as
 * status names it (errorReason.remedy, `teamclaude login --codex` for a Codex
 * account). The `teamclaude login` fallback is not reached: an account at
 * either site has been through ensureTokenFresh, whose refusal or guard check
 * put it in error through _needsLogin, which always sets the remedy.
 * @param {Record<string, any>} account
 */
function reLoginAdvice(account) {
  return `Re-add it with: ${account.errorReason?.remedy || 'teamclaude login'}`;
}

/**
 * Why each refused account failed, for the client. An account whose last token
 * refresh failed (and none has succeeded since) was refused because its token
 * could not be renewed, and that reason is named — the coordinator's (the store's
 * lock denied) or the token endpoint's (a 429). A re-login does not touch either,
 * so it is advised only when the endpoint rejected the refresh token itself, and
 * for a refusal with no failed renewal behind it, with the status upstream
 * actually answered. Each account is described by its own record
 * (recordRefusal), never by the first account of its name.
 * @param {Set<Record<string, any>>} refused  the refused accounts
 * @param {Map<Record<string, any>, number>|undefined} statuses  the status each one got
 * @param {Map<Record<string, any>, string|null>|undefined} holds  the
 *   identity-verification portal each held account pointed at
 */
function refusalMessage(refused, statuses, holds) {
  const parts = [...refused].map((account) => {
    const name = account.name;
    // A verification hold is neither a dead credential nor a quota window: the
    // token is valid, so "re-add it" sends the operator the wrong way, and the
    // portal link is the only actionable thing upstream tells us.
    if (holds?.has(account)) {
      const url = holds.get(account);
      return `upstream requires identity verification for account "${name}", whose credential itself is valid, so re-adding it will not help${url ? ` — complete it at ${url}` : ''}`;
    }
    // Upstream refused the account itself: its words say what to do.
    if (isRefused(account)) return `upstream refused account "${name}": ${account.errorReason.detail}`;
    const failure = account._lastRefreshFailure;
    // A refresh token the endpoint rejected IS fixed by a re-login; say so then.
    if (failure) return `the token of "${name}" could not be renewed: ${failure.reason}${fixedByReLogin(account) ? `. ${reLoginAdvice(account)}` : ''}`;
    return `upstream refused the credential for account "${name}" (${statuses?.get(account) ?? 403}). Check the account, then re-add it with: teamclaude login`;
  });
  // Two accounts of one name with the same story are told once.
  const text = [...new Set(parts)].join('; ');
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

/**
 * The answer to a pin whose account has been removed while the request waited:
 * the one the listener gives a pin that names no account (ctx.unknownPin, the
 * 404 of the pin's form). Waiting brings the account back no more than it does
 * there, and no other account may serve the pin.
 * @param {import('node:http').ServerResponse} res
 * @param {Record<string, any>} ctx
 */
function respondPinGone(res, ctx) {
  ctx.status = 404;
  ctx.account = `(unknown pin: "${ctx.unknownPin.label}")`;
  if (clientGone(res)) { ctx.abandoned = true; return; }
  if (res.headersSent) return;
  ctx.delivered = true;   // an answer, as the listener's own 404 is
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: ctx.unknownPin.message } }));
}

/**
 * The answer when the accounts a request reached all held an expired token that
 * could not be renewed. 503 with the Retry-After of the hold on renewing its
 * token when there is one, else a short one: the renewal may go through on the
 * next request (the lock freed, the token endpoint back). Never a 401 or a 403
 * — the client's own credential is fine.
 * @param {import('node:http').ServerResponse} res
 * @param {Record<string, any>} ctx
 */
function respondUnrenewed(res, ctx) {
  const names = [...ctx.unrenewed].map((/** @type {string} */ n) => `"${safeLine(n, 64)}"`).join(', ');
  // The accounts themselves (recordRefusal), not the first account of a name.
  /** @type {Record<string, any>[]} */
  const accounts = [...(ctx.unrenewedAccounts ?? [])];
  // Each renewal's own failure, as refusalMessage names it: the store's lock
  // denied, or the token endpoint's answer.
  const failures = accounts.map(a => a._lastRefreshFailure).filter(Boolean);
  const reasons = failures.map(f => f.reason);
  // A refresh token the endpoint rejected IS fixed by a re-login; say so then.
  const dead = accounts.find(fixedByReLogin);
  const relogin = dead ? ` ${reLoginAdvice(dead)}` : '';
  // Come back when a renewal may be tried again: the longest hold on renewing
  // the token each account now holds (the token endpoint's Retry-After, or the
  // short hold after a kept 400/401/403, see refreshHeldUntil), or 30 s when
  // none is held.
  const now = Date.now();
  const held = Math.max(0, ...accounts.map(a => refreshHeldUntil(a) - now));
  const retryAfter = held > 0 ? Math.ceil(held / 1000) : 30;
  ctx.status = 503;
  ctx.account = `(${[...ctx.unrenewed].join(', ')} not renewed)`;
  if (!res.headersSent) {
    res.writeHead(503, { 'Content-Type': 'application/json', 'retry-after': String(retryAfter) });
    res.end(JSON.stringify({
      type: 'error',
      error: { type: 'overloaded_error', message: `No account served this request: the token of ${names} has expired and could not be renewed${reasons.length ? ` (${reasons.join('; ')})` : ''}.${relogin || ' Retry shortly.'}` },
    }));
  }
}

/**
 * The answer when no account's ChatGPT plan serves the request's model. A 400,
 * as upstream gave it: it is final for this model, so a 429 or 5xx would only
 * have the client retry into the same refusal. Upstream's own body when this
 * request drew one; otherwise, every account was already sitting the model out,
 * so the body is rebuilt from the message the last denial kept.
 * @param {import('node:http').ServerResponse} res
 * @param {Record<string, any>} ctx
 * @param {Record<string, any>[]} denied  the accounts refusing this model
 */
function respondModelUnsupported(res, ctx, denied) {
  ctx.status = 400;
  ctx.delivered = true;   // a 4xx IS an answer — see answeredStatus
  ctx.account = `(${denied.map(a => a.name).join(', ')} model unsupported)`;
  if (res.headersSent || clientGone(res)) return;
  const relayed = ctx.modelUnsupported;
  if (relayed) {
    res.writeHead(400, { 'Content-Type': relayed.contentType || 'application/json' });
    res.end(relayed.body);
    return;
  }
  // Rebuilt from this request's model, not from a stored detail: the denial
  // came from another request.
  const message = `The '${safeLine(ctx.model, 64)}' model is not supported when using Codex with a ChatGPT account.`;
  res.writeHead(400, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: { type: 'invalid_request_error', message } }));
}

/** Relay a credits refusal to the client whose request drew it.
 * @param {import('node:http').ServerResponse} res
 * @param {Record<string, any>} ctx
 * @param {{ status: number, headers: Record<string, string>, body: Uint8Array }} answer */
function respondCreditsRequired(res, ctx, answer) {
  ctx.status = answer.status;
  ctx.delivered = true;
  if (res.headersSent || clientGone(res)) return;
  res.writeHead(answer.status, answer.headers);
  res.end(answer.body);
}

/**
 * The upstream response headers a client is given: not the connection-specific
 * ones (most would make writeHead throw, behind the MITM's h2 server above all;
 * see CONNECTION_SPECIFIC_HEADERS), not our own correlation header (set before
 * this head by the listener: an upstream copy would win the merge), not the
 * encoding and length (fetch may decompress), and not the per-org billing
 * state when stripOverageHeaders is on (see isOverageHeader).
 * @param {Headers} headers
 * @param {Record<string, any>} ctx
 * @returns {Record<string, string>}
 */
function relayableHeaders(headers, ctx) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [key, value] of headers.entries()) {
    if (CONNECTION_SPECIFIC_HEADERS.has(key) || key === CORRELATION_HEADER) continue;
    if (key === 'content-encoding' || key === 'content-length') continue;
    if (ctx.stripOverage === true && isOverageHeader(key)) continue;
    out[key] = value;
  }
  return out;
}

/**
 * A GET the pooled token was not scoped for, sent once on the client's own
 * credential (the scope branch of forwardRequest). It takes the forward path's
 * transport, not relayStream's: the admission gate, the fleet upstream proxy,
 * this attempt's sx route and the default headers deadline all apply, since
 * this is an ordinary request and not a Remote Control long-poll. The body is
 * buffered the way the forward path buffers a non-streaming answer, up to the
 * hold limit (resolveBufferedResponseLimit); past it this answers 502 rather
 * than relaying it, as the calls that come here are Claude Code's bootstrap,
 * settings and connector-registry reads (see the scope branch of
 * forwardRequest).
 * @param {any} req
 * @param {any} res
 * @param {string} upstream
 * @param {any} sx
 * @param {boolean} route
 * @param {Record<string, any>} ctx
 */
async function relayOnClientCredential(req, res, upstream, sx, route, ctx) {
  try {
    const upstreamRes = await upstreamFetch(`${upstream}${req.url}`, {
      method: 'GET',
      headers: clientCredentialHeaders(req.headers, ctx.stripHeaders),
      signal: ctx.signal,
      redirect: 'manual',
    }, sx, route);
    /** @type {Record<string, string>} */
    const responseHeaders = {};
    for (const [key, value] of upstreamRes.headers.entries()) {
      if (CONNECTION_SPECIFIC_HEADERS.has(key) || key === 'content-encoding' || key === 'content-length') continue;
      if (ctx.stripOverage === true && isOverageHeader(key)) continue;
      responseHeaders[key] = value;
    }
    const held = await holdBody(upstreamRes.body);
    if (!held.buf) {
      ctx.status = 502;
      await refuseOversizedResponse(res, held.body, 'Client-credential relay');
      return;
    }
    ctx.status = upstreamRes.status;
    res.writeHead(upstreamRes.status, responseHeaders);
    res.end(held.buf);
  } catch (err) {
    const code = /** @type {{ code?: string }|null} */ (err)?.code;
    if (code === 'TEAMCLAUDE_CLIENT_GONE') { ctx.abandoned = true; ctx.status = 499; return; }
    const overloaded = code === 'TEAMCLAUDE_UPSTREAM_OVERLOADED';
    console.error('[TeamClaude] Client-credential relay error:', describeConnectError(err));
    ctx.status = overloaded ? 503 : 502;
    if (!res.headersSent && !clientGone(res)) {
      res.writeHead(ctx.status, overloaded
        ? { 'Content-Type': 'application/json', 'Retry-After': '1' }
        : { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(overloaded
        ? { type: 'error', error: { type: 'overloaded_error', message: 'Proxy upstream queue is full; retry shortly.' } }
        : { type: 'error', error: { type: 'proxy_error', message: 'Upstream unreachable' } }));
    }
  }
}

/** Codex returns epoch seconds or a relative delay, including inside SSE errors.
 * @param {any} error */
function codexErrorReset(error) {
  const now = Date.now();
  // Reject millisecond timestamps and impossible delays for a weekly plan.
  const maxDelay = 8 * 86400;
  const at = error?.resets_at;
  const delay = error?.resets_in_seconds;
  if (Number.isSafeInteger(at) && at * 1000 > now && at <= now / 1000 + maxDelay) return at * 1000;
  if (Number.isSafeInteger(delay) && delay > 0 && delay <= maxDelay) return now + delay * 1000;
  return null;
}

/**
 * Honor upstream cooldown clocks even when a session proxy strips the unified
 * quota headers. A headerless usage rejection has no clock, so wait one hour.
 * @param {Headers} headers
 * @param {number} fallbackSeconds
 * @returns {number}
 */
function accountLimitWait(headers, fallbackSeconds, now = Date.now()) {
  const retry = headers.get('retry-after');
  const seconds = retry != null && /^\d+(?:\.\d+)?$/.test(retry.trim()) ? Number(retry) : NaN;
  const retryAt = Number.isFinite(seconds) ? now + seconds * 1000 : Date.parse(retry || '');
  const clocks = [retryAt];
  for (const name of ['anthropic-ratelimit-reset-requests', 'anthropic-ratelimit-requests-reset',
    'anthropic-ratelimit-tokens-reset']) {
    clocks.push(Date.parse(headers.get(name) || ''));
  }
  for (const window of ['5h', '7d']) {
    if (headers.get(`anthropic-ratelimit-unified-${window}-status`) !== 'rejected') continue;
    clocks.push(Number(headers.get(`anthropic-ratelimit-unified-${window}-reset`)) * 1000);
  }
  const future = clocks.filter(at => Number.isFinite(at) && at > now && at <= 8.64e15);
  return future.length ? Math.max(1, (Math.max(...future) - now) / 1000) : fallbackSeconds;
}

/** @param {import('./account-manager.js').AccountManager} am
 * @param {Record<string, any>} account @param {Record<string, any>} ctx */
function canRecheckFamily(am, account, ctx) {
  if (!canServeProvider(account, ctx.provider || DEFAULT_PROVIDER) || am.isPaused(account.index)) return false;
  const reason = am.unavailableReason(account, ctx.model, ctx.advisorModel, { recheckFamily: true });
  return reason == null || (reason === 'cordoned' && am.cordonKeeps(ctx.pinKey, ctx.model).has(account.index));
}

/** Share the reset calculation between HTTP and pre-output stream refusals.
 * A family clock belongs to this request, never to the whole subscription.
 * @param {any} ctx @param {object} account @param {Headers} headers
 * @param {Record<string,string>} limits @param {number|null} bodyReset
 * @param {boolean} familyOnly @param {number} fallback */
function refusalWait(ctx, account, headers, limits, bodyReset, familyOnly, fallback) {
  const now = Date.now();
  const windowEnd = codexSpentResetAt(limits, familyOnly);
  const windowWait = windowEnd && windowEnd > now ? (windowEnd - now) / 1000 : 0;
  const bodyWait = bodyReset && bodyReset > now ? (bodyReset - now) / 1000 : 0;
  // An account-wide window keeps gating after the short revalidation hold.
  const delay = windowWait ? Math.min(3600, windowWait) : bodyWait || fallback;
  const hold = Math.max(accountLimitWait(headers, delay, now), bodyWait, familyOnly ? windowWait : 0);
  if (familyOnly && hold > 0) (ctx.familyResets ??= new Map()).set(account, now + hold * 1000);
  return { hold, now };
}

export async function forwardRequest(req, res, body, accountManager, upstream, retryCount, hooks, reqId, ctx, logDir, sx, useSx) {
  const maxRetries = accountManager.accounts.length;
  // This function is exported, so a caller may hand us a ctx built elsewhere.
  // The 401 path reads ctx.reauthed on every response; default it here rather
  // than trusting every construction site to include it.
  ctx.reauthed ??= new Set();
  // Same reason: a ctx built by an external caller carries no log settings.
  ctx.logLevel ??= DEFAULT_LOG_LEVEL;
  ctx.logMaxBodyBytes ??= DEFAULT_LOG_MAX_BODY_BYTES;
  ctx.streamFailover ??= DEFAULT_STREAM_FAILOVER;
  // Whether THIS attempt dials via sx.org. Undefined on the first call → derive
  // from the default policy ('always' routes; 'off'/'429' start direct).
  const route = useSx === undefined ? !!(sx?.useByDefault()) : useSx;

  // Taken before the walk, which can move the observation, and a request cannot
  // confirm the stay its own selection began. A pinned request bypasses
  // selection, so it consults no observation and is no evidence about a rest.
  // A failover hop names its destination up front (ctx.hopTo, set by the 429,
  // 5xx and stream-failure hops below and by the retry that stays on the
  // account a hop landed on) and is one attempt long: consumed here so the
  // attempt after it, if any, selects normally. Like a pin it bypasses
  // selection, so it is no evidence about a rest either.
  // The destination is the account itself, and the 5xx and stream-failure hops
  // pick it before a wait (discarding the failed body, reading the stream's
  // first events): an account removed meanwhile reads index -1
  // (removeAccount). The hop is still a detour, so it is picked again the same
  // way: under this request's own exclusions, and never onto an account inside
  // its own 429 pause, as at the hop sites below. With nowhere left the request
  // ends as one with no account does. Selecting normally would walk the fleet
  // cursor off the account the detour went around (#286).
  const recheckTo = ctx.creditsRecheckTo ?? null;
  const creditsRecheck = recheckTo != null;
  const hop = recheckTo ?? ctx.hopTo ?? null;
  ctx.creditsRecheckTo = ctx.hopTo = null;
  let hopTo = hop;
  if (creditsRecheck && hop.index < 0) hopTo = null;
  else if (hop != null && hop.index < 0) {
    const again = accountManager.pickAlternate(indicesOf([...ctx.tried, ...(ctx.rolledOff || [])]), ctx.model, ctx.advisorModel, ctx.provider, { reserve: !!ctx.reserveOpen });
    hopTo = again && !accountManager.isPaused(again.index) ? again : null;
    console.log(hopTo
      ? `[TeamClaude] "${safeLine(hop.name, 64)}" was removed before the hop reached it — failing over once to "${safeLine(hopTo.name, 64)}" instead`
      : `[TeamClaude] "${safeLine(hop.name, 64)}" was removed before the hop reached it — no other account can take it now`);
  }
  const restingGen = ctx.pinnedIndex == null && hop == null
    ? accountManager.observedGeneration(ctx.pinKey, ctx.model)
    : null;

  // Select account, skipping any already tried (and failed) this request.
  // The model scopes availability so a Fable-exhausted account is skipped only
  // for Fable requests (it still serves other models).
  // A pinned request (via /tc-acct/<name>) forces one exact account and never
  // rotates or fails over: once that account has been tried, `account` is null
  // and the caller gets the exhausted response rather than leaking to another.
  // A cap outranks the pin. Rotation checks it through unavailableReason, but a
  // pinned request never reaches that walk, and a budget a pin can spend past is
  // not a budget. The request gets the exhausted response, exactly as it would
  // for an already-tried pin — it still never leaks to another account. So does
  // a model the account's plan just refused (capBars checks that too), and the
  // no-account branch answers it with upstream's 400.
  // A pin that names several accounts is the one exception: a list of API keys
  // only for billing (once upstream billing has refused the account it is on,
  // the billing check below starts its cooldown and comes back here, and the
  // request goes to the next one listed), a list of subscriptions for quota
  // (pickFromSubscriptionList).
  // The pin is held as the account (ctx.pinnedAccount), since one removed while
  // this request waited renumbers the rest in place; its index is read again
  // here, for this attempt. It is -1 once the pinned account itself has left,
  // and the pin then names no account: it is answered at once as the listener
  // answers such a pin, with the unknown-pin 404 (respondPinGone). The same
  // check follows two of the attempt's three waits below: its token refresh and
  // its admission. The third, the per-origin socket queue upstreamFetch waits
  // in, is not followed by one.
  if (ctx.pinnedAccount) ctx.pinnedIndex = ctx.pinnedAccount.index;
  pickFromSubscriptionList(ctx, accountManager);
  if (ctx.pinnedIndex != null && ctx.pinnedIndex < 0) return respondPinGone(res, ctx);
  advancePinPastBilling(ctx, accountManager);
  const pinned = ctx.pinnedIndex != null && !ctx.tried.has(accountManager.accounts[ctx.pinnedIndex])
    ? accountManager.accounts[ctx.pinnedIndex]
    : null;
  // What this attempt's selection decided beyond which account it returned.
  // Carried on ctx rather than read straight back, because the failover hops
  // below run after an upstream round trip.
  const selection = {};
  // A pin bypasses selection entirely, so the provider partition has to be
  // enforced here too — otherwise TC_ACCT aimed at a Claude subscription would
  // serve a Codex request from it, sending an OpenAI-shaped body to
  // api.anthropic.com with a Claude token. Subscriptions only: an API-key
  // account is metered capacity with no tie to a caller, so a pin to one stands.
  // A hop is taken as-is below, so on it only the provider partition is asked.
  const pinBar = !pinned ? null : hopTo == null
    ? accountManager.pinBars(pinned, ctx.model, ctx.advisorModel, ctx.provider || DEFAULT_PROVIDER)
    : (canServeProvider(pinned, ctx.provider || DEFAULT_PROVIDER) ? null : 'provider');
  const pinnedWrongProvider = pinBar === 'provider';
  // The hop's destination was picked by pickAlternate against this request's
  // own exclusions, and is taken as-is: re-selecting here would walk the fleet
  // cursor onto it, which is exactly the move a detour must not make (#286).
  // Once the re-check finishes, answer from the pool's hold instead of
  // walking the fleet again, even if an account became available meanwhile.
  const account = hop != null
    ? hopTo
    : ctx.creditsRechecked ? null
    : ctx.pinnedIndex != null
      ? (pinned && !pinBar ? pinned : null)
      : accountManager.getActiveAccount(
        indicesOf(ctx.tried), ctx.model, ctx.advisorModel, ctx.pinKey, ctx.provider, selection,
        { reserve: !!ctx.reserveOpen },
      );
  // Accounts a rollover deliberately routed this request away from. Request-
  // scoped: the decision belongs to the request, not to one attempt of it.
  // Kept as the accounts, as `tried` is (indicesOf): the hops that read them
  // come after an upstream round trip.
  if (selection.rolledOff) {
    ctx.rolledOff ??= new Set();
    for (const i of selection.rolledOff) ctx.rolledOff.add(accountManager.accounts[i]);
  }
  if (pinnedWrongProvider && !res.headersSent && !clientGone(res)) {
    // Named plainly: a pin that cannot serve is a configuration mistake, and the
    // exhausted-account response would send the operator looking at quota.
    ctx.status = 400;
    ctx.delivered = true;   // a configuration mistake, answered plainly
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: `Pinned account "${pinned.name}" is a ${providerOf(pinned)} subscription and cannot serve a ${ctx.provider} request.`,
      },
    }));
    return;
  }
  if (!account && accountManager.accounts.length === 0) {
    // A fresh install with nothing signed in yet. Not a 429: no window will
    // reset, and a holdSeconds wait would only stall the client until a person
    // signs in. Not a 401/403 either, which would make the client drop its own
    // login. Answered at once, naming where the first account comes from.
    ctx.status = 503;
    ctx.account = '(no accounts)';
    if (!res.headersSent) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        type: 'error',
        error: { type: 'proxy_error', message: 'TeamClaude has no accounts yet. Sign one in from the dashboard (/teamclaude/dashboard) or with: teamclaude login' },
      }));
    }
    return;
  }
  if (!account) {
    const reachable = (ctx.pinnedIndex != null
      ? [accountManager.accounts[ctx.pinnedIndex]].filter(Boolean)
      : candidateAccounts(accountManager, ctx.model, ctx.provider)).filter(a => !a.disabled && !a.cordoned);
    // "Every account" in the unrenewed and refused answers below: each account
    // a new request could be placed on, and the cordoned account this
    // conversation is kept on (_keepOnCordoned) - when that is the only one, its
    // answer is the whole story. Read from the conversation's pin as it stands,
    // so a conversation this turn moved off its cordoned account no longer
    // counts it. Counting the whole fleet kept both answers from firing while any
    // account sat disabled, cordoned, or on another provider or route.
    const counted = new Set(reachable);
    if (ctx.pinKey) {
      for (const i of accountManager.cordonKeeps(ctx.pinKey, ctx.model)) {
        const kept = accountManager.accounts[i];
        if (kept && !kept.disabled && canServeProvider(kept, ctx.provider || DEFAULT_PROVIDER)
            && accountManager._routeAllows(kept, ctx.model)) counted.add(kept);
      }
    }
    // Every account this request reached held an expired token that could not be
    // renewed, and nothing else was tried: say that, not a refusal or a quota.
    // Matched by account (recordRefusal).
    const unrenewed = ctx.unrenewedAccounts;
    if (!ctx.creditsRechecked && unrenewed?.size && [...ctx.tried].every(a => unrenewed.has(a))
        && (ctx.pinnedIndex != null || (counted.size > 0 && [...counted].every(a => ctx.tried.has(a))))) {
      return respondUnrenewed(res, ctx);
    }
    // An account-health failure can mask a live family hold in the selection
    // verdict. Count that hold, but never bypass the health gate to re-check it.
    if (!ctx.creditsRechecked) {
      const now = Date.now();
      let allHeld = true;
      let oldest = Infinity;
      let recheck = null;
      for (const a of counted) {
        const armedAt = Math.min(...[ctx.model, ctx.advisorModel].map(model => {
          const entry = accountManager.familyRefusal(a, model);
          return entry?.until && entry.until > now ? entry.armedAt : Infinity;
        }));
        if (armedAt === Infinity && !ctx.creditsRefused?.has(a)) { allHeld = false; break; }
        // Not a held-back last resort either: it is reached only after the
        // redeemer below, and a re-check would send to it first.
        if (armedAt >= oldest || ctx.tried.has(a) || ctx.rolledOff?.has(a) || (a.afterResets && !ctx.reserveOpen)
            || !canRecheckFamily(accountManager, a, ctx)) continue;
        oldest = armedAt;
        recheck = a;
      }
      // Relay only a refusal from this request, or send one fresh re-check.
      if (allHeld && ctx.creditsRefusal) return respondCreditsRequired(res, ctx, ctx.creditsRefusal);
      if (allHeld && recheck && ctx.pinnedIndex == null) {
        ctx.creditsRechecked = true;
        ctx.creditsRecheckTo = recheck;
        return forwardRequest(req, res, body, accountManager, upstream, retryCount, hooks, reqId, ctx, logDir, sx, route);
      }
    }
    if (!ctx.creditsRechecked && reachable.length && reachable.every(a => accountManager.unavailableReason(a, ctx.model) === 'billing')) {
      ctx.status = 402;
      ctx.account = '(billing unavailable)';
      if (!res.headersSent && !clientGone(res)) {
        res.writeHead(402, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: {
          type: 'billing_error',
          message: 'Upstream billing refused every eligible account. Check billing or purchase credits; TeamClaude retries after the billing cooldown.',
        } }));
      }
      return;
    }
    // Every account that could take this request has a ChatGPT plan that does
    // not serve its model. No reset or wait changes a plan, so the answer is
    // upstream's own 400, as the client would have had it from one account.
    if (!ctx.creditsRechecked && reachable.length && reachable.every(a => accountManager.unavailableReason(a, ctx.model) === 'model-unsupported')) {
      return respondModelUnsupported(res, ctx, reachable);
    }
    // Every candidate was refused by upstream (403). Waiting will not help — the
    // account needs attention, not a retry — so say so plainly rather than
    // reporting a rate limit. Not a 403 either: the client's own credential is
    // fine, and a 403 would make it drop its login over someone else's problem.
    //
    // Only when the refusals are the WHOLE story, though. If some accounts were
    // refused and others are merely out of quota, a reset will still serve this
    // request — so fall through to the retry-after/hold path below rather than
    // failing fast on the strength of one bad credential. Reporting 502 there
    // would turn a recoverable exhaustion into a hard error, and silently skip
    // the holdSeconds wait an unattended run depends on. Counted by account
    // (recordRefusal).
    const refused = ctx.refusedAccounts;
    const allRefused = refused?.size > 0 && (ctx.pinnedIndex != null
      ? refused.has(accountManager.accounts[ctx.pinnedIndex])
      : counted.size > 0 && [...counted].every(a => refused.has(a)));
    if (!ctx.creditsRechecked && allRefused) {
      const rejected = ctx.credentialRejected;
      const names = [...rejected].map(n => `"${n}"`).join(', ');
      // By account too: an entitlement denial and a plain refusal on two
      // accounts of one name are not "every account returned entitlement denial".
      const denied = ctx.entitlementDeniedAccounts;
      const allEntitlementDenied = denied?.size === refused.size
        && [...refused].every(a => denied.has(a));
      let message;
      if (allEntitlementDenied && ctx.pinnedIndex != null) {
        message = `No account served this request. The pinned account ${names} returned OAuth entitlement denial (${OAUTH_ENTITLEMENT_ERROR_CODE}). An explicit pin targets that account exactly; choose a different eligible account or change its organization's OAuth policy.`;
      } else if (allEntitlementDenied) {
        message = `No account served this request. Every account this request could use returned OAuth entitlement denial (${OAUTH_ENTITLEMENT_ERROR_CODE}): ${names}. TeamClaude temporarily removed them from automatic rotation; retry after the cooldown or pin a different eligible account.`;
      } else {
        message = refusalMessage(refused, ctx.rejectedStatus, ctx.verificationHold);
      }
      ctx.status = 502;
      ctx.account = `(${[...rejected].join(', ')} refused)`;
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          type: 'error',
          error: { type: 'proxy_error', message },
        }));
      }
      return;
    }
    // A pinned request concerns exactly one account: don't compute a fleet-wide
    // retry-after or sleep on other accounts' windows — return immediately.
    if (ctx.pinnedIndex != null) {
      ctx.status = 429;
      ctx.account = '(pinned account unavailable)';
      const pinnedAccount = accountManager.accounts[ctx.pinnedIndex];
      const wait = pinnedAccount?.status === 'throttled'
        ? retryWait(accountManager, [pinnedAccount], ctx.model) : null;
      const resetAt = wait ? wait.resetAt ?? Date.now() + wait.seconds * 1000 : Date.now() + 5000;
      const reset = new Date(resetAt).toISOString();
      const signal = resetSignal(wait?.resetAt ?? null);
      const codex = codexLimitSignal(ctx.provider, wait?.quota ? wait.resetAt : null);
      if (!res.headersSent) {
        res.writeHead(429, {
          'Content-Type': 'application/json',
          'retry-after': String(Math.max(1, Math.ceil((resetAt - Date.now()) / 1000))),
          'anthropic-ratelimit-reset-requests': reset,
          ...((ctx.provider || DEFAULT_PROVIDER) === DEFAULT_PROVIDER ? signal.headers : {}),
          ...codex?.headers,
        });
        res.end(JSON.stringify({
          type: 'error',
          error: { type: 'rate_limit_error', message: `Pinned account is unavailable (rate-limited, errored, or already tried). Next account resets at ${reset}.${signal.suffix}`, ...codex?.error },
        }));
      }
      return;
    }
    ctx.status = 429;
    ctx.account = '(none available)';

    // A Codex pool that is dry because its weekly windows are spent is the one
    // exhaustion here that a free reset credit can undo — and THIS is where it
    // has to be offered. On a fully spent pool selection refuses the request
    // before an account is chosen, so nothing is ever sent and nothing comes
    // back 429: hooking the refusal states the policy's own precondition
    // ("every Codex account is out") directly, rather than inferring it from a
    // rejection that never arrives.
    //
    // Only the accounts a redemption would actually return to service: an
    // operator's own decision (disabled, capped) and a structural refusal
    // (entitlement, an error state needing a re-login) survive a cleared quota
    // window, and an account this request has already tried stays excluded from
    // the re-selection below whatever its windows then say. A credit spent on
    // any of those buys this request nothing.
    //
    // A dry Claude pool is offered the same way, to the Claude redeemer, for a
    // banked usage-limit reset — which also answers upstream's own `rejected`
    // verdict, since a reset clears exactly the windows that verdict is about.
    const resetProvider = ctx.provider || DEFAULT_PROVIDER;
    const redeemHook = resetProvider === 'codex' ? hooks.redeemCodexResetForPool
      : resetProvider === DEFAULT_PROVIDER ? hooks.redeemClaudeResetForPool : null;
    const clears = resetProvider === 'codex' ? RESET_CLEARS : CLAUDE_RESET_CLEARS;
    const resettable = redeemHook && !ctx.creditsRechecked && !ctx.resetRedeemTried
      ? accountManager.accounts.filter((/** @type {Record<string, any>} */ a) =>
        providerOf(a) === resetProvider && !ctx.tried.has(a)
        // A third-party backend is an Anthropic-shaped account with no Anthropic
        // reset to spend; Codex rows never carry one, so the test is Claude's alone.
        && !(resetProvider === DEFAULT_PROVIDER && a.upstream)
        // Not a cordoned account: the reset would buy new work it takes none of.
        && !a.cordoned
        // Nor one the request's model route excludes. unavailableReason names
        // `quota` ahead of `route`, so such an account can read as resettable,
        // and a reset there clears windows this request may never use.
        && accountManager._routeAllows(a, ctx.model)
        && clears.has(accountManager.unavailableReason(a, ctx.model, ctx.advisorModel) ?? ''))
      : [];
    if (resettable.length) {
      // Once per request, whatever it decides: a redemption that reports success
      // but leaves the account unselectable (upstream not yet caught up with its
      // own reset) must cost this request one re-selection, not a loop of them.
      ctx.resetRedeemTried = true;
      let reselect = false;
      try {
        // The model tells the Claude redeemer which weekly bucket parked each
        // account; the Codex one has no use for it.
        const outcome = await redeemHook?.(resettable, { model: ctx.model });
        // A reset that landed, or a fresh reading that shows an account can
        // serve after all (the Claude redeemer's `available`): either way the
        // pool is no longer dry for this request.
        reselect = !!(outcome?.redeemed || outcome?.available);
      } catch { /* a failed redemption must leave the refusal exactly as it was */ }
      if (reselect) {
        // No upstream attempt was made, so this costs no retry from the budget:
        // re-select against the account whose windows were just cleared or
        // re-read.
        if (clientGone(res)) { ctx.abandoned = true; return; }
        return forwardRequest(req, res, body, accountManager, upstream, retryCount, hooks, reqId, ctx, logDir, sx, route);
      }
    }

    // The last-resort accounts (accounts[].afterResets), held out of selection
    // until now: the rest of the pool has turned this request away and the
    // redeemer above has had its chance — it found nothing to spend, was off,
    // declined, is holding, or spent a reset that still left nothing
    // selectable. Opened once per request, and before any wait or hold, so a
    // reserve that can serve does so now. A pin never reaches here with the
    // reserve closed: it bypasses selection.
    if (!ctx.creditsRechecked && !ctx.reserveOpen
        && accountManager.accounts.some((/** @type {Record<string, any>} */ a) => a.afterResets && !a.disabled && !ctx.tried.has(a))) {
      ctx.reserveOpen = true;
      if (clientGone(res)) { ctx.abandoned = true; return; }
      return forwardRequest(req, res, body, accountManager, upstream, retryCount, hooks, reqId, ctx, logDir, sx, route);
    }

    // Measured once and used twice: the accounts the message counts and the
    // windows the retry-after is read from have to be the same accounts, or the
    // two halves of one sentence contradict each other.
    // A cordoned account this request's own conversation is kept on can still
    // serve it, once it can serve at all, so the answer and its wait count it
    // like any other (cordonKeeps).
    const kept = ctx.pinKey ? accountManager.cordonKeeps(ctx.pinKey, ctx.model) : null;
    const candidates = candidateAccounts(accountManager, ctx.model, ctx.provider)
      .map((/** @type {Record<string, any>} */ a) => (kept?.has(a.index) ? { ...a, cordoned: false } : a));
    const wait = retryWait(accountManager, candidates, ctx.model, ctx.advisorModel, ctx.familyResets);
    const retryAfter = wait.seconds;
    // The absolute reset for `anthropic-ratelimit-reset-requests`, from the same
    // clock as the retry-after; the untimed fallback is that many seconds away.
    const resetAt = wait.resetAt ?? Date.now() + retryAfter * 1000;

    // Long-hold mode: hold the HTTP connection and poll until an account
    // recovers or the budget (holdSeconds) runs out. Claude Code waits for
    // the first response byte, so this is transparent to the client as long
    // as API_TIMEOUT_MS on the Claude Code side is large enough.
    if (!ctx.creditsRechecked && ctx.holdBudgetMs > 0) {
      // Cap the per-poll sleep to 60s so a newly-available account (e.g. one
      // manually enabled or whose quota reset early) is picked up within a
      // minute instead of sleeping the full retryAfter (often 3600s).
      const waitMs = Math.min(retryAfter * 1000, ctx.holdBudgetMs, 60_000);
      ctx.holdBudgetMs -= waitMs;
      console.log(`[TeamClaude] All accounts exhausted — holding connection, retry in ${Math.ceil(waitMs / 1000)}s (${Math.ceil(ctx.holdBudgetMs / 1000)}s budget left)`);
      accountManager.events?.add({ kind: 'rotation', type: 'hold', provider: ctx.provider ?? null, reason: 'all_exhausted', message: `All accounts exhausted: holding the request, retry in ${Math.ceil(waitMs / 1000)}s` });
      await waitForRetry(waitMs, ctx.signal);
      if (clientGone(res)) { ctx.abandoned = true; return; }
      forgetRecoverableFailures(ctx);
      // A hold is a new attempt, not one more failover: the hops spent before
      // it are not spent on the retry, or a retry still answered 429 would be
      // returned with the budget unspent. The hold budget bounds the loop.
      return forwardRequest(req, res, body, accountManager, upstream, 0, hooks, reqId, ctx, logDir, sx, route);
    }

    const exhaustedRetries = ctx.exhaustedRetries || 0;
    if (!ctx.creditsRechecked && exhaustedRetries < 1 && retryAfter <= INLINE_RETRY_AFTER_MAX_SECONDS) {
      ctx.exhaustedRetries = exhaustedRetries + 1;
      console.log(`[TeamClaude] All accounts exhausted — waiting ${retryAfter}s before retry`);
      await waitForRetry(retryAfter * 1000, ctx.signal);
      if (clientGone(res)) { ctx.abandoned = true; return; }
      forgetRecoverableFailures(ctx);
      return forwardRequest(req, res, body, accountManager, upstream, retryCount, hooks, reqId, ctx, logDir, sx, route);
    }
    accountManager.events?.add({ kind: 'rotation', type: 'exhausted', provider: ctx.provider ?? null, reason: 'all_exhausted', message: `All accounts exhausted: answered 429, retry after ${retryAfter}s` });
    const enabledCandidates = candidates.filter(a => !a.disabled);
    const signal = resetSignal(wait.resetAt);
    const usageHold = enabledCandidates.some(a => a.status === 'throttled'
      && a.rateLimitedUntil === wait.resetAt && a.usageHoldUntil === wait.resetAt);
    const codex = codexLimitSignal(ctx.provider, wait.quota ? wait.resetAt : null);
    res.writeHead(429, {
      'Content-Type': 'application/json',
      'retry-after': String(retryAfter),
      'anthropic-ratelimit-reset-requests': new Date(resetAt).toISOString(),
      ...((ctx.provider || DEFAULT_PROVIDER) === DEFAULT_PROVIDER
        ? (wait.window ? exhaustedLimitHeaders(wait.resetAt, wait.window) : usageHold ? signal.headers : {}) : {}),
      ...codex?.headers,
    });
    res.end(JSON.stringify({
      type: 'error',
      error: {
        type: 'rate_limit_error',
        message: (enabledCandidates.length > 0 && enabledCandidates.every(a => a.status === 'throttled')
          ? `All accounts reached usage limits. Next account resets at ${new Date(resetAt).toISOString()}.`
          : exhaustedMessage(candidates, ctx.model, retryAfter)) + signal.suffix,
        details: exhaustedDetails(candidates, retryAfter, wait.resetAt),
        ...codex?.error,
      },
    }));
    return;
  }

  // Track which account handles this request
  ctx.account = account.name;
  // Pin this conversation to the serving account for the model's weekly bucket
  // (for affinity) and keep it "active" in the running-sessions readout. Passive
  // when distribution is off. Not when a hop detoured the request here while
  // affinity distribution still holds the conversation on an account that can
  // serve it: the detour is this request's alone, and the pin stays with the
  // cache.
  if (!(hopTo === account && accountManager.affinityPinnedElsewhere(ctx.pinKey, account.index, ctx.model, ctx.advisorModel))) {
    accountManager.recordSession(ctx.pinKey, account.index, ctx.model);
  }
  hooks.onRequestRouted?.(reqId, { account: account.name });

  // Refresh OAuth token if needed
  await accountManager.ensureTokenFresh(account.index);
  // A pinned account removed during the refresh is a pin that names no account,
  // as at the top of the attempt: answered here, before its token is looked at,
  // and so before anything is sent. An unpinned request is selected again
  // instead, with the account that left among those it has tried: nothing was
  // sent, so the retry budget is not spent.
  if (account.index < 0) {
    if (ctx.pinnedIndex != null && !isSubscriptionList(ctx)) return respondPinGone(res, ctx);
    ctx.tried.add(account);
    return forwardRequest(req, res, body, accountManager, upstream, retryCount, hooks, reqId, ctx, logDir, sx, route);
  }
  if (account.status === 'error' && retryCount < maxRetries) {
    ctx.tried.add(account);
    return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
  }
  // The token has expired and the refresh did not replace it: the coordinator
  // stood down (another install renewing, the store's lock not to be had) or the
  // token endpoint failed for now. Upstream will not take it, so it is not sent:
  // its 401 would force a refresh that fails the same way, and the retry would
  // send it again. The account sits this request out.
  if (account.type === 'oauth' && account.refreshToken && !account.upstream && isTokenExpired(account.expiresAt)) {
    // By account (recordRefusal); the name is only printed.
    (ctx.unrenewedAccounts ??= new Set()).add(account);
    (ctx.unrenewed ??= new Set()).add(account.name);
    ctx.tried.add(account);
    console.error(`[TeamClaude] Account "${safeLine(account.name, 64)}": token expired and not renewed; not sending it upstream`);
    if ((ctx.pinnedIndex == null || isSubscriptionList(ctx)) && retryCount < maxRetries) {
      return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
    }
    return respondUnrenewed(res, ctx);
  }
  // The refresh just found this account's routing proxy down (it arms the
  // cooldown). The forward would leave by the same proxy and fail the same
  // way, up to a full connect timeout later, so move on now. A pin still
  // targets exactly the account it names.
  if (ctx.pinnedIndex == null && retryCount < maxRetries && accountManager.isRoutingDown(account.index)) {
    ctx.tried.add(account);
    return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
  }

  // Build upstream request headers
  /** @type {import('node:http').OutgoingHttpHeaders} */
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    const lk = key.toLowerCase();
    // HTTP/2 pseudo-headers (:method, :path, :authority, :scheme) live in
    // req.headers on the h2 server path; fetch rejects `:`-prefixed names.
    if (lk.startsWith(':')) continue;
    if (HOP_BY_HOP_HEADERS.has(lk) || isProxyForwardedHeader(lk)) continue;
    // Both credential headers are dropped, not just the one the account will
    // set: applyAuthHeaders overwrites `authorization` only for bearer-token
    // accounts, so on an API-key account the CLIENT's own
    // `Authorization: Bearer <its Anthropic OAuth token>` would otherwise ride
    // along untouched — to whatever host that account's `upstream` names.
    if (lk === 'x-api-key' || lk === 'authorization') continue;
    // Strip accept-encoding: Node fetch auto-decompresses, which would
    // mismatch the Content-Encoding header we forward to the client
    if (lk === 'accept-encoding') continue;
    // Headers configured as usage dimensions are addressed to this proxy and
    // carry the operator's own labels (project, branch, team). They are
    // consumed here, so they do not travel upstream.
    if (ctx.stripHeaders?.has(lk)) continue;
    headers[key] = value;
  }

  // Credential presentation is provider-specific: Anthropic OAuth and Codex
  // both use a bearer token, Anthropic API keys use x-api-key, and Codex also
  // needs ChatGPT-Account-Id to scope the token to one account.
  applyAuthHeaders(headers, account);

  const upstreamUrl = `${upstreamFor(account, upstream)}${upstreamPathFor(req.url || '', ctx.provider)}`;
  const method = req.method;

  // An upstream that keeps no thread state would receive only this turn's delta
  // and answer it as the whole conversation. Refusing makes the client resend
  // the full history (see refusesThreadContinue). Placed before admit() so the
  // early return holds no concurrency slot, and after recordSession so the
  // resend that follows lands on this same account and reuses its cache.
  if (refusesThreadContinue(body, account, req.url, upstream, ctx.fleetMessageThreads) && !res.headersSent && !clientGone(res)) {
    ctx.status = 400;
    ctx.delivered = true;   // a 4xx IS an answer — see answeredStatus
    // Said once per account: the client stops sending threads for that model
    // after the first refusal, so a line per refusal would be a line per model,
    // not per turn — and an operator watching tokens rise needs to find this.
    // The flag lives on the account so a reload clears it with the setting it
    // reports on (see syncAccountsFromDisk).
    if (!account.threadRefusalReported) {
      account.threadRefusalReported = true;
      console.error(`[TeamClaude] ${safeLine(account.name, 64)}: refusing message-thread continues (this upstream keeps no thread state; set "messageThreads": true ${account.upstream ? 'on the account' : 'at the top level of the config'} if it does)`);
    }
    res.writeHead(400, { 'Content-Type': 'application/json', 'x-should-retry': 'false' });
    res.end(JSON.stringify({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: 'thread: this upstream does not keep thread state; resend the conversation',
        // Read by the client as "stop threading this model for the session"
        // rather than "retry this one turn", which is the difference between
        // one refusal and one per turn.
        details: { error_code: 'thread_unsupported_request' },
      },
    }));
    return;
  }

  // Every rewrite below runs inside rewriteRequestBody (exported for tests);
  // Content-Length is refreshed below because the body can shrink.
  let sendBody = rewriteRequestBody(body, account, req.url, req.headers['content-type']);
  // The beta that enables a tool the account strips (`tools.advisor` →
  // `advisor-tool-…`) goes with it: the account never runs that tool, and a
  // backend that lacks the tool can refuse its beta as well.
  if (rewritesBody(account)) stripToolBetas(headers, toolPrefixesToStrip(account.stripRequestFields));
  // So do the betas the account's upstream refuses: `oauth-…` on an API-key
  // account, whose request no longer carries the client's OAuth token, and
  // the account's own `beta.<prefix>` entries (beta-sanitize.js).
  if (rewritesBody(account)) stripBetas(headers, betaPrefixesFor(account));
  // The model this attempt names upstream after the account's modelMap, read
  // now so a reload during the reply cannot change what it is priced at.
  ctx.sentModel = typeof ctx.model === 'string' && account.modelMap && Object.hasOwn(account.modelMap, ctx.model) && typeof account.modelMap[ctx.model] === 'string'
    ? account.modelMap[ctx.model] : ctx.model;
  // If the body changed length (sanitize, model rewrite, or field strip), update
  // Content-Length so the upstream doesn't receive a mismatched framing and
  // truncate or stall.
  if (sendBody !== body) headers['content-length'] = String(sendBody.length);

  // Streaming request log, opened lazily on the first terminal outcome (a
  // pure-429-then-retry attempt writes no file, matching prior behavior). The
  // request head+body are written once, just before the response is logged.
  let log = null;
  let reqLogged = false;
  // This call's upstream attempt, set where it is sent (see below).
  let attempt = 0;
  const getLog = () => (logDir && ctx.logLevel !== 'off'
    ? (log ||= openRequestLog(logDir, reqId, { level: ctx.logLevel, maxBodyBytes: ctx.logMaxBodyBytes }))
    : null);
  const logRequestHead = () => {
    const l = getLog();
    if (!l || reqLogged) return;
    reqLogged = true;
    const safeHeaders = { ...headers };
    if (safeHeaders['x-api-key']) safeHeaders['x-api-key'] = String(safeHeaders['x-api-key']).slice(0, 15) + '...';
    if (safeHeaders['authorization']) safeHeaders['authorization'] = String(safeHeaders['authorization']).slice(0, 20) + '...';
    // Each attempt writes its own log, so the header is what ties a file to its
    // request and says which hop of it this was. The caller id is client input.
    const caller = ctx.callerRequestId ? safeLine(ctx.callerRequestId) : '-';
    l.write(`=== REQUEST (account: ${account.name}, retry: ${retryCount}, attempt: ${attempt}, request: ${reqId}, caller: ${caller}) ===\n${method} ${upstreamUrl}\n${formatHeaders(safeHeaders)}`);
    // The body that went upstream, not the one the client sent: they differ
    // exactly when the proxy rewrote it (tool-pair sanitising, account_uuid,
    // modelMap, cache_control strip), which is the first thing to check when
    // upstream rejects it.
    if (sendBody !== body) l.write(`\n(body rewritten by the proxy before sending: ${body.length} → ${sendBody.length} bytes; the upstream copy follows)`);
    if (sendBody.length > 0) l.body('REQUEST BODY', sendBody, req.headers['content-type']);
  };

  let activityOpened = false;
  try {
    // Storm control: pace requests onto a freshly-switched account so a failover
    // burst doesn't slam it all at once and cascade (issue #84). The slot is held
    // only until the response headers arrive — long enough to stagger the burst,
    // then released so streaming bodies don't tie up concurrency. Fail-open: a
    // client that disconnects while waiting just drops out.
    // admit() returns false only when isAborted() fires, and isAborted IS
    // clientGone — so this is a pure abandonment exit. It fires while an account
    // is paused or ramping, which is exactly when clients give up, so leaving it
    // unmarked clustered false positives where the signal is read hardest.
    if (!await accountManager.admit(account.index, () => clientGone(res))) { ctx.abandoned = true; return; }
    // And one removed during the wait for admission, before anything is sent.
    // admit() stops waiting the moment it sees the account has left, and takes
    // no slot then. A slot it took just before the removal stays counted on
    // that account, which admission never reads once it has left, so there is
    // nothing to give back (release, by index, would find no account). An
    // unpinned request does not send on the account that left either: admit()
    // let it through at once, past the pause and the ramp it was waiting on,
    // so every request queued there would go out together on a credential
    // the operator has just removed. It is selected again, as above.
    if (account.index < 0) {
      if (ctx.pinnedIndex != null && !isSubscriptionList(ctx)) return respondPinGone(res, ctx);
      ctx.tried.add(account);
      return forwardRequest(req, res, body, accountManager, upstream, retryCount, hooks, reqId, ctx, logDir, sx, route);
    }
    accountManager.beginActivity(account.index);
    activityOpened = true;
    // This request may have selected the account before another in-flight request
    // observed an entitlement denial. Re-check after admission, when the queued
    // request is about to send, so the cooldown also drains that preselected
    // backlog. Explicit caller pins still target exactly the requested account.
    if (ctx.pinnedIndex == null && retryCount < maxRetries && accountManager.isEntitlementDenied(account.index)) {
      accountManager.release(account.index, { successful: false });
      ctx.tried.add(account);
      return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
    }
    // Same for a cap: a reading that arrived while this request waited can have
    // put the account at its maxUsage, and a cap is zero requests past it, or
    // another request can have found that its plan does not serve this model. Not
    // a retry — nothing was sent — so the budget is not spent; `tried` grows by
    // one account each time, which bounds the re-selection. A pin re-enters
    // its own check and is refused there. And for an account another request
    // put in error meanwhile (an account refusal), pins excepted as above.
    if (accountManager.capBars(account, ctx.model, ctx.advisorModel, { pinned: ctx.pinnedIndex != null, recheckFamily: creditsRecheck })
        || (ctx.pinnedIndex == null && account.status === 'error')
        // A list of subscriptions moves on from an account another request found
        // spent while this one waited, as it would have at selection.
        || (isSubscriptionList(ctx) && ['throttled', 'upstream-rejected'].includes(
          /** @type {string} */ (accountManager.unavailableReason(account, ctx.model, ctx.advisorModel, { named: true }))))
        || (creditsRecheck && !canRecheckFamily(accountManager, account, ctx))) {
      accountManager.release(account.index, { successful: false });
      ctx.tried.add(account);
      return forwardRequest(req, res, body, accountManager, upstream, retryCount, hooks, reqId, ctx, logDir, sx, route);
    }
    if (ctx.pinnedIndex == null && accountManager.isBillingRejected(account.index)) {
      accountManager.release(account.index, { successful: false });
      ctx.tried.add(account);
      return forwardRequest(req, res, body, accountManager, upstream, retryCount, hooks, reqId, ctx, logDir, sx, route);
    }
    // One attempt per upstream send, counted here: after admission, so a queued
    // wait is not an attempt, and past every refusal above that sends nothing. A
    // failover, a 429 retry and a stream-failure hop each pass through here again.
    attempt = ctx.attempt = (ctx.attempt || 0) + 1;
    // The cache figures the activity line shows belong to the attempt that
    // answered, so an earlier attempt's (a stream that died after
    // message_start, then a hop) do not stand in for a later one's (#642).
    ctx.cacheUsage = null;
    // The same for the error type: the line names the answer it ends with.
    ctx.errorType = null;
    let upstreamRes;
    let admittedLoad = 0;
    const entitlementEpoch = account.entitlementEpoch;
    const modelDenialEpoch = account.modelDenialEpoch;
    const familyRefusalEpoch = account.familyRefusalEpoch;
    try {
      upstreamRes = await upstreamFetch(upstreamUrl, {
        method,
        headers,
        // Cancels the admission wait and the request itself when the client
        // goes away (see the listener's AbortController).
        signal: ctx.signal,
        // This account's own egress proxy, when the operator pinned one
        // (accounts[].routing): every attempt for the account — this one, and
        // any failover that lands back on it — leaves through that proxy, and
        // sx's per-attempt policy does not apply to it. Null for every other
        // account, where the fleet path is unchanged.
        routing: account.routing || null,
        // How long the head may stay silent before the socket is called dead,
        // when the operator has set no override. It is the account's provider
        // that knows: Codex reasons with the head held open, so its first byte
        // arrives minutes in and a two-minute deadline would cut a healthy
        // request — and the client would only re-send and reason again.
        defaultHeadersTimeoutMs: defaultHeadersTimeoutFor(account),
        body: ['GET', 'HEAD'].includes(method) ? undefined : sendBody,
        redirect: 'manual',
      }, sx, route);
    } finally {
      admittedLoad = accountManager.release(account.index,
        { successful: !!upstreamRes && upstreamRes.status < 400 }) || 0;
    }

    let upstreamBody = upstreamRes.body;
    // Extract rate limit headers. Anthropic states its quota under
    // `anthropic-ratelimit-*` and Codex under `x-codex-*`; `updateQuota` picks
    // the parser by provider, so keeping only Anthropic's prefix handed a Codex
    // account an empty object and its quota never landed.
    /** @type {Record<string, string>} */
    const rateLimitHeaders = {};
    for (const [key, value] of upstreamRes.headers.entries()) {
      if (key.startsWith('anthropic-ratelimit-') || key.startsWith('x-codex-')) {
        rateLimitHeaders[key] = value;
      }
    }
    // Inspect once, before quota and billing can turn a model refusal into an
    // account-wide block. The same body-idle deadline as the relay applies;
    // a timed-out read cancels the stream and takes the transport failure path.
    const status = upstreamRes.status;
    if ([400, 402, 403, 429].includes(status) && upstreamBody && !res.headersSent
        && isJsonContentType(upstreamRes.headers.get('content-type'))) {
      const inspected = await holdBody(upstreamBody, ERROR_BODY_INSPECTION_LIMIT);
      const bytes = inspected.buf;
      const credits = creditsRequiredRefusal(status, bytes);
      // A 429 that reports a spent quota window is the account's verdict, and
      // keeps the quota path below whatever its body says about credits: the
      // window is recorded and the request rotates. These are the windows that
      // path acts on (quotaWindowRejected). That holds for an option-specific
      // refusal as well: relayed from here, it would leave the spent window
      // unrecorded and the client with a 429 another account could serve.
      const windowRejected = status === 429 && ['5h', '7d', '7d_oi'].some(w =>
        rateLimitHeaders[`anthropic-ratelimit-unified-${w}-status`] === 'rejected');
      // An option-specific refusal is relayed as it came, and a 403 is not
      // one to hand a client raw: Claude Code reads it as a dead login. It
      // takes the 403 path below, as it did before this check existed.
      const relayedForbidden = credits === 'request' && status === 403;
      if (bytes && credits && !windowRejected && !relayedForbidden) {
        const answer = { status, headers: relayableHeaders(upstreamRes.headers, ctx), body: bytes };
        if (credits !== 'request') {
          const model = credits.model ?? ctx.model;
          const until = accountManager.markFamilyRefused(account.index, model, { reason: credits.reason, detail: credits.detail });
          const family = modelFamily(model);
          const label = family === 'other' ? safeLine(model, 64) : familyLabel(family);
          console.log(`[TeamClaude] ${status} on "${safeLine(account.name, 64)}" — ${label} needs usage credits`
            + (until ? `; out of rotation for ${label} until ${new Date(until).toISOString()}` : ''));
        } else if (creditsRecheck) {
          accountManager.deferFamilyRecheck(account, ctx.model, ctx.advisorModel);
        }
        if (creditsRecheck && status === 403) return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
        if (credits === 'request' || ctx.pinnedIndex != null || creditsRecheck) return respondCreditsRequired(res, ctx, answer);
        ctx.creditsRefusal = answer;
        (ctx.creditsRefused ??= new Set()).add(account);
        ctx.tried.add(account);
        if (clientGone(res)) { ctx.abandoned = true; return; }
        return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
      }
      if ((status === 400 || status === 402) && isBillingError(bytes, status)) {
        if (creditsRecheck) accountManager.deferFamilyRecheck(account, ctx.model, ctx.advisorModel);
        accountManager.markBillingRejected(account.index);
        ctx.tried.add(account);
        if (clientGone(res)) { ctx.abandoned = true; return; }
        return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
      }
      upstreamBody = bytes ? new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }) : inspected.body;
    }
    if (creditsRecheck && status !== 200) accountManager.deferFamilyRecheck(account, ctx.model, ctx.advisorModel);
    if (upstreamRes.status < 400 && isCompletionPath(classificationPath(req.url))) {
      accountManager.clearBillingRejected(account.index);
    }

    // A spent quota window is still the account's verdict whatever
    // x-should-retry says: that 429 is the one rotation exists for, so it keeps
    // the quota path below. Only the windows that path acts on count; an
    // overage status of `rejected` is the normal state of a subscription
    // without extra usage and says nothing about this request.
    const quotaWindowRejected = ['5h', '7d', '7d_oi'].some(w => rateLimitHeaders[`anthropic-ratelimit-unified-${w}-status`] === 'rejected')
      || codexSpentWindows(rateLimitHeaders).length > 0;
    const nonRetryable429 = upstreamRes.status === 429 && !quotaWindowRejected
      && upstreamRes.headers.get('x-should-retry')?.trim().toLowerCase() === 'false';
    // This refusal is about the request, even if it carries incidental quota
    // headers. Do not store those headers as an account-wide quota verdict.
    if (!nonRetryable429) accountManager.updateQuota(account.index, rateLimitHeaders, ctx.model, upstreamRes.status);

    // Any response at all came back through the account's routing proxy.
    accountManager.clearRoutingFailed(account.index);

    // And a response that is not an error is proof its API key works: the 401
    // cooldown and the count behind its length start over (#473). Only that —
    // a 429 or a 5xx says nothing about the key either way.
    if (upstreamRes.status < 400) accountManager.clearCredentialRejected(account.index);

    // Any non-429 response is live proof a rate-limit hold no longer binds —
    // this is what lets a revalidation probe (a throttled account selected by
    // _selectProbe) clear its own hold and return the fleet to service.
    // The same proof lifts a stored `rejected` verdict when the response states
    // none of its own, as a TeamClaude upstream's reply does after its own
    // all-exhausted 429 (Anthropic's always states one, read above).
    if (upstreamRes.status !== 429) {
      if (account.status === 'throttled' && !rateLimitHeaders['anthropic-ratelimit-unified-status']) {
        accountManager.clearUpstreamRejected(account.index);
      }
      accountManager.clearRateLimited(account.index);
    }

    // Other 429s retain their established classification: quota rejection
    // rotates, while a transient throttle pauses and retries.
    // An explicit no-retry response reaches the normal relay untouched instead.
    if (upstreamRes.status === 429 && !nonRetryable429) {
      // Clamp Retry-After to a sane window: missing/invalid falls back to 60s,
      // and out-of-range values are bounded to [1, 300]. A negative value would
      // otherwise bypass the wait cap — setTimeout returns immediately and a
      // pause/hold would be armed in the past.
      const retryAfterHeader = upstreamRes.headers.get('retry-after');
      let retryAfter = parseInt(retryAfterHeader, 10);
      if (Number.isNaN(retryAfter)) retryAfter = 60;
      // A headerless model refusal must not pause otherwise usable accounts
      // (#288). Usage-limit messages still identify account exhaustion when
      // a session proxy has removed the upstream quota headers.
      const headerless = retryAfterHeader == null && Object.keys(rateLimitHeaders).length === 0;
      // Session proxies can strip the quota headers. Read their error message
      // before deciding that a headerless 429 is a request/model refusal.
      let refusal = '';
      let codexLimit = null;
      const raw = await readErrorBody(upstreamBody).catch(() => null);
      const text = raw ? raw.toString('utf8') : '';
      try {
        // `error` may be a bare string as well as the usual { message }.
        const error = JSON.parse(text)?.error;
        if (ctx.provider === 'codex' && (error?.type === 'usage_limit_reached' || error?.code === 'usage_limit_reached')) codexLimit = error;
        refusal = String((typeof error === 'string' ? error : error?.message) || '');
      } catch { refusal = ''; }
      // A provider that states quota in no header (Grok) says its plan is
      // spent only in the body, and that spends the account like a rejected
      // unified window does.
      const planRefusal = /** @type {RegExp|undefined} */ (/** @type {Record<string, any>} */ (PROVIDERS[providerOf(account)]).planRefusal);
      const planSpent = !!planRefusal && planRefusal.test(text);
      // A named per-minute/second ceiling is a burst throttle even without
      // headers; it must not quarantine the whole pool for an hour.
      const transientLimit = /\b(?:per[ -](?:second|minute)|[rt]pm|rps)\b/i.test(refusal);
      const usageLimited = /usage[ -]?limit|quota|credits? (?:exhausted|depleted)/i.test(refusal);
      const accountLimited = !!codexLimit || !transientLimit && (planSpent || usageLimited || (headerless && (!refusal || /rate[ -]?limit/i.test(refusal))));
      const requestScoped = headerless && !accountLimited && !transientLimit;

      // Durable quota exhaustion vs. a transient rate limit. A "rejected" unified
      // status means a quota bucket is spent, so waiting and retrying the SAME
      // account is futile — switch to another account now (updateQuota above
      // already recorded the spent bucket's utilization from the headers).
      const rl = rateLimitHeaders;
      // A spent Codex window says the same thing as a rejected unified status,
      // in the only vocabulary that backend has: a used-percent at its limit.
      // Read through the same parser the quota sweep uses, so every family is
      // covered — a subscription states its only 5-hour window inside a NAMED
      // one. Without this a Codex 429 read as a transient throttle, so the
      // account was never held: the pause lapsed, selection handed the spent
      // subscription straight back, and the next request paid another refusal.
      const spentCodexWindows = codexSpentWindows(rl);
      // Only the account-wide windows are a general rejection. A named family's
      // weekly bucket is model-scoped, like Anthropic's `7d_oi`: the account
      // still serves every other model, so parking it would take a healthy
      // account out of rotation for all of them. And nothing gates selection on
      // the recorded model buckets, so once the hold lapsed the account would be
      // picked again, refuse again and be parked again, for as long as that one
      // bucket stayed spent.
      const codexAccountSpent = spentCodexWindows.some(isAccountWideCodexWindow);
      const generalRejected = rl['anthropic-ratelimit-unified-5h-status'] === 'rejected'
        || rl['anthropic-ratelimit-unified-7d-status'] === 'rejected'
        || codexAccountSpent || planSpent;
      const fableRejected = rl['anthropic-ratelimit-unified-7d_oi-status'] === 'rejected' && !generalRejected;
      const codexFamilyRejected = spentCodexWindows.length > 0 && !generalRejected;
      if ((generalRejected || fableRejected || codexFamilyRejected || accountLimited) && (creditsRecheck || retryCount < maxRetries)) {
        // A Fable-only rejection leaves the account fine for other models, so we
        // do NOT throttle it globally — the recorded Fable utilization makes
        // selection skip it for Fable requests only. A general rejection spends a
        // shared bucket, so hold the whole account for its reset window.
        if (fableRejected) {
          console.log(`[TeamClaude] Fable weekly exhausted on "${account.name}" — switching account for this Fable request`);
        } else if (codexFamilyRejected) {
          refusalWait(ctx, account, upstreamRes.headers, rl, codexErrorReset(codexLimit), true, 0);
          console.log(`[TeamClaude] ${safeLine(spentCodexWindows.join(', '), 80)} spent on "${account.name}" — switching account for this request`);
        } else {
          const { hold, now } = refusalWait(ctx, account, upstreamRes.headers, rl,
            codexErrorReset(codexLimit), false, accountLimited ? 3600 : 60);
          // Name the spent window when the headers said which: "which one" is
          // the first thing an operator asks of a rejection, and a 5-hour
          // window reads very differently from a weekly one. A model-scoped
          // label carries upstream's own text, so it goes through safeLine.
          const spent = spentCodexWindows.length
            ? ` (${safeLine(spentCodexWindows.join(', '), 80)} spent)` : planSpent ? ' (plan spent)' : '';
          // A spent window that resets after the hold keeps the account out
          // past it through the quota gate, so name that (#641).
          const nowS = Date.now() / 1000;
          /** @type {string[]} */
          const outlasts = [];
          for (const [label, key] of [['5h', '5h'], ['weekly', '7d']]) {
            const reset = Number(rl[`anthropic-ratelimit-unified-${key}-reset`]);
            if (rl[`anthropic-ratelimit-unified-${key}-status`] !== 'rejected' || !Number.isFinite(reset)) continue;
            if (reset - nowS > hold + 60) outlasts.push(`${label} window resets in ${formatWait(Math.ceil(reset - nowS))}`);
          }
          const later = outlasts.length ? ` (${outlasts.join(', ')})` : '';
          console.log(`[TeamClaude] Quota rejection (429) on "${account.name}"${spent} — throttling ${hold}s${later} and switching account`);
          accountManager.markRateLimited(account.index, hold, now);
          // Only a quota refusal supplies T3's reset signal. A generic pause
          // or an entitlement denial can have a retry clock of its own.
          account.usageHoldUntil = account.rateLimitedUntil;
        }
        ctx.tried.add(account);
        if (clientGone(res)) { ctx.abandoned = true; return; }
        return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
      }

      retryAfter = Math.min(Math.max(retryAfter, 1), 300);

      // sx.org failover: 429s are IP-based, so retry via the proxy's egress IP.
      // 'always' is already on sx; '429' switches direct→sx now and skips the
      // wait (a fresh IP isn't throttled). Also arm the sticky window for MITM.
      //
      // None of which holds for an account with its own routing. It leaves
      // through its own proxy on every attempt (upstreamFetch ranks `routing`
      // above sx), so this 429 was earned by ITS exit address and says nothing
      // about the host's: an "sx retry" would re-send at once, with no wait,
      // through the very proxy that was just refused, and arming the sticky
      // window would push every other account onto metered sx.org over a
      // limit none of them share. `route` is carried forward unchanged, since
      // a later attempt may land on an account that does use sx.
      const routed = !!account.routing;
      const nextUseSx = routed ? route : !!(sx?.useOn429());
      const switchingToSx = nextUseSx && !route;
      // The sticky window routes every new MITM tunnel through sx.org for a
      // while, which is metered. A request-scoped 429 is not an IP limit, so it
      // does not arm it; the one-shot sx retry below still runs, in case an
      // IP-scoped limit ever presents without headers.
      if (!requestScoped && !routed) sx?.noteRateLimited(retryAfter);

      // This is a rate-limit 429 (per-minute throttle), NOT quota exhaustion —
      // quota rejection is handled above and is the only thing that rotates.
      // Do NOT switch accounts here: moving the burst to the next account just
      // throttles it too (thundering herd, #84) and discards this account's KV
      // cache. Instead PAUSE this account so concurrent requests wait in admit()
      // (capped, then released through a fresh ramp) instead of piling on, and
      // retry the SAME account. The pause never marks the account throttled, so
      // selection keeps choosing it.
      // Not for a request-scoped 429: the account is fine, and the pause is
      // exactly the fleet-wide stall #288 describes.
      if (!requestScoped) {
        accountManager.pauseAccount(account.index,
          Math.min(retryAfter, RATE_LIMIT_ABSORB_MAX_SECONDS), admittedLoad);
      }

      // Keep the pause but do not wait or send a second re-check.
      if (creditsRecheck) return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);

      // ONE bounded failover hop to an idle sibling (#137, #165, #156).
      //
      // #84's argument against rotating on a rate-limit 429 is that moving a
      // shared burst to the next account just throttles that one too and throws
      // away this account's KV cache. That holds under load. It does not hold
      // when a sibling is sitting idle, which is the case every reporter hit: a
      // three-account fleet stalling for 60s at a time on one throttled account
      // while another was at 9% weekly.
      //
      // So the hop is deliberately not a rotation policy: at most once per
      // request, never onto an account already tried, and never onto one inside
      // its own 429 pause — pauseAccount does not mark an account throttled, so
      // selection would otherwise happily hand back an account that is itself
      // waiting out a 429.
      //
      // The budget is one hop for a specific reason. If the SECOND account is
      // rate-limited too, the limit is almost certainly scoped to the egress IP
      // rather than to either account: every account leaves from the same
      // address, which is the premise the sx.org path below is built on. Hopping
      // further would prove nothing and pay a cold cache each time. After the
      // hop ctx.rateLimitHopped is set, this branch does not run again for this
      // request, and the sx fresh-IP retry and the inline wait take over —
      // which is the right response to an IP-scoped limit.
      //
      // Never for a pinned request (TC_ACCT, /tc-acct/, a session pin): a pin
      // names the one account the client asked for, and docs/routing.md
      // promises it never fails over - a rate limit is handled as for any pin
      // to one account, below. The billing walk along a pin's list is separate
      // (advancePinPastBilling) and unaffected.
      //
      // Affinity distribution holds a conversation on its account until that
      // account is out of usage, and a pause is not that. A hop would land the
      // conversation on the sibling and re-pin it there for good, so the
      // request waits in place instead (the inline absorb below, or the 429
      // with its retry-after back to the client when the wait is too long).
      const affinityHeld = accountManager.distributionMode === 'affinity'
        && accountManager.affinityPinHolds(ctx.pinKey, account.index, ctx.model, ctx.advisorModel);
      if (affinityHeld && !ctx.rateLimitHopped && ctx.pinnedIndex == null) {
        console.log(`[TeamClaude] Rate-limit 429 on "${account.name}" — conversation is pinned there (affinity); not failing over`);
      }
      if (ctx.pinnedIndex == null && !ctx.rateLimitHopped && retryCount < maxRetries && !affinityHeld) {
        // ctx.rolledOff as well as tried: an account a rollover moved this
        // request off was never sent a request, so it is not in `tried`, and
        // hopping back onto it would reverse that decision one step later.
        // pickAlternate, not getActiveAccount: the hop detours THIS request and
        // must leave the fleet cursor where it is (#286).
        const alt = accountManager.pickAlternate(
          indicesOf([...ctx.tried, ...(ctx.rolledOff || []), account]),
          ctx.model, ctx.advisorModel, ctx.provider, { reserve: !!ctx.reserveOpen },
        );
        if (alt && !accountManager.isPaused(alt.index)) {
          ctx.rateLimitHopped = true;
          // Whether the two accounts leave from one address: what the
          // "IP-scoped" reading of a second 429 below rests on.
          ctx.rateLimitHopSharedExit = !routed && !alt.routing;
          ctx.hopTo = alt;
          ctx.tried.add(account);
          console.log(`[TeamClaude] Rate-limit 429 on "${account.name}" — failing over once to idle account "${alt.name}"`);
          if (clientGone(res)) { ctx.abandoned = true; return; }
          return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
        }
      } else if (ctx.rateLimitHopped && requestScoped) {
        // Second headerless 429, on a different account: it followed the
        // request. Nothing here is about either account.
        //
        // That does not make it permanent. Measured on a live fleet: these land
        // about once every 8 minutes on Fable traffic, from four different
        // starting accounts, and the client's own retry usually succeeds — so
        // most are a transient the fleet cannot route around, not a model id
        // upstream refuses. Returning it straight away is what left Claude Code
        // sitting on "will retry in 2m 38s", with nothing in the session
        // transcript to explain the pause.
        //
        // So take one short retry first, on THIS account. Not on a third one:
        // the limit is scoped to neither account, so another hop would pay a
        // cold prompt cache to learn what the first hop already established —
        // the same argument that bounds the hop budget above. ctx.hopTo keeps
        // the attempt on the account it landed on and off the fleet cursor
        // (#286), and `route` keeps its egress, since the wait is the only
        // variable being tested. A fresh IP is a different hypothesis and the sx
        // retry below still owns it: when it is armed it goes first, for free,
        // and this retry takes the attempt after it. The one exception: when
        // that account is removed during the wait there is no retry, and its
        // refusal goes back to the client.
        //
        // ctx.requestScopedRetried is the SAME flag the no-sibling retry below
        // sets: one headerless-429 wait per request, whichever of the two spends
        // it. A request that finds no sibling, retries, and only then finds one
        // to hop onto reaches both sites, and two flags would let it wait twice.
        //
        // Every provider gets it. The wait is one delay of a couple of seconds,
        // once per request and inside the retry budget — far shorter than the
        // inline absorb and the exhaustion hold, which hold every caller alike.
        // A delay of 0 (TEAMCLAUDE_HEADERLESS_429_RETRY_DELAY_MS=0) turns the
        // retry off and the 429 goes back at once.
        const retryDelayMs = resolveHeaderless429RetryDelayMs();
        if (retryDelayMs > 0 && !ctx.requestScopedRetried && !switchingToSx && retryCount < maxRetries
          && !res.headersSent && !clientGone(res) && !ctx.signal?.aborted) {
          // Once per request: a retry that is refused too has made the point.
          ctx.requestScopedRetried = true;
          console.log(`[TeamClaude] 429 followed the request onto "${account.name}" with no rate-limit headers — retrying it once on the same account in ${retryDelayMs}ms`
            + (refusal ? ` (${safeLine(refusal)})` : ''));
          await waitForRetry(retryDelayMs, ctx.signal);
          if (clientGone(res)) { ctx.abandoned = true; return; }
          // An account removed during the wait (index -1, removeAccount) takes
          // its retry with it. Not onto a third account, as above: the refusal
          // it gave goes back to the client below.
          if (account.index >= 0) {
            ctx.hopTo = account;
            return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
          }
          console.log(`[TeamClaude] "${safeLine(account.name, 64)}" was removed during the wait — no retry`);
        }
        console.log(`[TeamClaude] 429 followed the request onto "${account.name}" with no rate-limit headers — it is about the request, not the accounts; returning it to the client`
          + (refusal ? ` (${safeLine(refusal)})` : ''));
      } else if (ctx.rateLimitHopped) {
        // Second 429 this request, on a different account. Say so once: the
        // operator chasing "why is my fleet throttled" is looking for exactly
        // this, and it points at the egress IP rather than at the accounts.
        console.log(ctx.rateLimitHopSharedExit
          ? '[TeamClaude] Second account rate-limited too — the limit looks IP-scoped, not per-account'
            + (sx?.useOn429() ? '' : ' (sx.org mode "429" would retry from a fresh egress IP)')
          // Per-account routing gave the two different exits, so one address
          // being limited is the one thing this cannot be.
          : '[TeamClaude] Second account rate-limited too. They leave through different exits (per-account routing), so this is not one IP-scoped limit');
      }

      // sx fresh-IP retry (still the same account) takes precedence over waiting.
      // Bounded by retryCount like the inline-wait path below, so a persistently
      // 429ing upstream can't loop forever through sx.
      if (switchingToSx && retryCount < maxRetries) {
        console.log(`[TeamClaude] 429 on "${account.name}" — retrying via sx.org (fresh egress IP)`);
        if (clientGone(res)) { ctx.abandoned = true; return; }
        return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, nextUseSx);
      }

      // A request-scoped 429 goes back to the client now. The hop above (and
      // the sx retry, for the IP-scoped case that might present the same way)
      // has had its chance; a second account saying the same thing about the
      // same request is the answer, and waiting a fabricated 60s to hear it a
      // third time is the other half of #288. With no sibling to hop to, one
      // short retry covers a momentary blip, and then it is the client's turn.
      if (requestScoped) {
        // The same number as the post-hop retry above, and the same one-wait
        // budget: one phenomenon, one delay, one env var to move both — and 0
        // switches this retry off along with that one.
        const retryDelayMs = resolveHeaderless429RetryDelayMs();
        if (retryDelayMs > 0 && !ctx.rateLimitHopped && !ctx.requestScopedRetried && retryCount < maxRetries) {
          ctx.requestScopedRetried = true;
          console.log(`[TeamClaude] 429 with no rate-limit headers on "${account.name}" — retrying once in ${retryDelayMs}ms${refusal ? ` (${safeLine(refusal)})` : ''}`);
          await waitForRetry(retryDelayMs, ctx.signal);
          if (clientGone(res)) { ctx.abandoned = true; return; }
          return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, nextUseSx);
        }
        ctx.status = 429;
        if (!res.headersSent && !clientGone(res)) {
          // No retry-after: upstream gave none, and inventing one would tell the
          // client to wait for a limit that does not exist. Its own backoff applies.
          res.writeHead(429, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: refusal || 'Upstream refused this request (429) without rate-limit headers.' } }));
        }
        return;
      }

      // Absorb short waits inline on the same account — the client never sees the
      // 429. Bounded by retryCount (maxRetries = account count) so a persistently
      // rate-limited account can't loop forever tying up the connection.
      if (retryAfter <= RATE_LIMIT_ABSORB_MAX_SECONDS && retryCount < maxRetries) {
        console.log(`[TeamClaude] Rate-limit 429 on "${account.name}" — waiting ${retryAfter}s, retrying same account (no switch)`);
        await waitForRetry(retryAfter * 1000, ctx.signal);
        if (clientGone(res)) { ctx.abandoned = true; return; }
        return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, nextUseSx);
      }

      // Longer retry-after (or retries exhausted): don't hold the connection and
      // don't rotate — surface the 429 with retry-after so the client backs off.
      // The pause above keeps other requests off this account meanwhile.
      console.log(`[TeamClaude] Rate-limit 429 on "${account.name}" — retry-after ${retryAfter}s over inline cap; returning 429 to client (no switch)`);
      ctx.status = 429;
      if (!res.headersSent && !clientGone(res)) {
        res.writeHead(429, {
          'Content-Type': 'application/json',
          'retry-after': String(retryAfter),
          'anthropic-ratelimit-reset-requests': new Date(Date.now() + retryAfter * 1000).toISOString(),
        });
        res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: `Rate limited; retry in ${retryAfter}s.` } }));
      }
      return;
    }

    // Upstream 5xx — 529 "Overloaded" above all (#156). This is the provider
    // saying it cannot serve right now, not anything about this account's quota,
    // so surfacing it to the client turns a provider-side transient into a
    // client-visible failure — and Claude Code's own retry loop then re-piles the
    // same load onto the same account.
    //
    // One hop, on the same budget and for the same reason as the 429 path above:
    // if a second account is overloaded too, it is the provider that is
    // overloaded, not the account, and walking the fleet would just spend every
    // account's cache discovering that. After the hop the response goes to the
    // client as it does today, with its own retry-after intact.
    // Never for a pinned request, as for the 429 hop above.
    if (ctx.pinnedIndex == null && upstreamRes.status >= 500 && !res.headersSent
        && (creditsRecheck || (!ctx.serverErrorHopped && retryCount < maxRetries))) {
      if (creditsRecheck) {
        await upstreamBody?.cancel();
        return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
      }
      // Same exclusion as the 429 hop, and the same cursor-preserving pick.
      const alt = accountManager.pickAlternate(
        indicesOf([...ctx.tried, ...(ctx.rolledOff || []), account]),
        ctx.model, ctx.advisorModel, ctx.provider, { reserve: !!ctx.reserveOpen },
      );
      if (alt && !accountManager.isPaused(alt.index)) {
        await upstreamRes.body?.cancel();
        ctx.serverErrorHopped = true;
        ctx.hopTo = alt;
        ctx.tried.add(account);
        console.log(`[TeamClaude] Upstream ${upstreamRes.status} on "${account.name}" — failing over once to "${alt.name}"`);
        if (clientGone(res)) { ctx.abandoned = true; return; }
        return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
      }
    }

    // The relay uses upstreamBody, which includes any bytes already inspected.

    // A 400 is normally about the request and goes to the client as it came.
    // An account refusal (account-refusal.js) is about the account: it leaves
    // rotation and the request fails over, like the 403 below. Only a JSON
    // body is read, and it is teed, so an ordinary 400 is relayed whole.
    if (upstreamRes.status === 400 && account.type === 'oauth' && upstreamBody && !res.headersSent
        && isJsonContentType(upstreamRes.headers.get('content-type'))) {
      const [peek, rest] = upstreamBody.tee();
      upstreamBody = rest;
      const peeked = await readErrorBody(peek);
      const refusal = accountRefusal(400, peeked);
      if (refusal) {
        await rest.cancel();
        accountManager.markRefused(account, refusal);
        recordRefusal(ctx, account, 400);
        ctx.tried.add(account);
        console.error(`[TeamClaude] 400 on "${safeLine(account.name, 64)}"; upstream refused the account (${refusal.code}), failing over`);
        if (clientGone(res)) { ctx.abandoned = true; return; }
        return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
      }
      // A ChatGPT plan that does not serve this model, such as one lapsed to
      // free. The account sits this model out and the request fails over; a
      // model that no account's plan serves gets this 400, kept here, from the
      // no-account branch. Not by plan type: which plan serves which model
      // changes upstream, and with the client's version.
      // Only when the refusal names this request's model, exactly as it was sent.
      if (providerOf(account) === 'codex' && ctx.model && codexUnsupportedModel(peeked) === ctx.model) {
        await rest.cancel();
        const until = accountManager.markModelDenied(account.index, ctx.model,
          { detail: upstreamErrorMessage(peeked), epoch: modelDenialEpoch });
        ctx.modelUnsupported = { body: peeked, contentType: upstreamRes.headers.get('content-type') };
        ctx.tried.add(account);
        console.error(`[TeamClaude] 400 on "${safeLine(account.name, 64)}"; its ChatGPT plan does not serve ${safeLine(ctx.model, 64)}, out of rotation for that model${until ? ` until ${new Date(until).toISOString()}` : ''}, failing over`);
        if (clientGone(res)) { ctx.abandoned = true; return; }
        return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
      }
    }

    // A 403 ("Request not allowed") is upstream refusing THIS account outright —
    // not a stale token a refresh could fix, and not anything the client sent.
    // The client never sees the credential we inject, so it cannot act on the
    // rejection; Claude Code reads a 403 as "your session is dead", drops its
    // own login and asks for a re-login over an account problem it has no part
    // in. Skip the account for the rest of this request and fail over. With no
    // account left, the no-account branch reports a proxy error instead.
    if (upstreamRes.status === 403 && !res.headersSent) {
      const responseBody = await readErrorBody(upstreamBody);
      // Except a scope 403: the account is fine, its token just cannot reach
      // this endpoint. A `claude setup-token` token is inference-only, so
      // Claude Code's bootstrap, settings and connector-registry calls draw one
      // on every such account. Failing over walked the whole fleet for each of
      // them and moved the shared cursor every time, taking running sessions
      // off the account they were on. Those calls are the client's own, like
      // the identity plane, so they go out once more on the client's own
      // credential. GET only: those calls are, and a completion never is, so
      // the client's login is never spent on inference. A pin keeps its
      // account for every request, as before.
      if (!creditsRecheck && req.method === 'GET' && ctx.pinnedIndex == null
          && account.type === 'oauth' && providerOf(account) === DEFAULT_PROVIDER
          && responseBody != null && isOAuthScopeInsufficient(responseBody)
          && /^Bearer \S/i.test(String(req.headers.authorization || ''))) {
        ctx.account = '(client credential)';
        await relayOnClientCredential(req, res, upstream, sx, route, ctx);
        return;
      }
      const entitlementDenied = account.type === 'oauth'
        && responseBody != null
        && isOAuthEntitlementDenied(responseBody);
      const deniedUntil = entitlementDenied
        ? accountManager.markEntitlementDenied(account.index, { detail: upstreamErrorMessage(responseBody), epoch: entitlementEpoch })
        : null;
      const refusal = account.type === 'oauth' ? accountRefusal(403, responseBody) : null;
      if (refusal) accountManager.markRefused(account, refusal);
      const verification = account.type === 'oauth' && responseBody != null
        ? oauthVerificationHold(responseBody)
        : null;
      if (verification) (ctx.verificationHold ??= new Map()).set(account, verification.url);
      recordRefusal(ctx, account, 403);
      if (entitlementDenied) (ctx.entitlementDeniedAccounts ??= new Set()).add(account);
      ctx.tried.add(account);
      const denials = account.entitlementDenial?.count || 0;
      const cooldown = deniedUntil
        ? `; OAuth entitlement cooldown until ${new Date(deniedUntil).toISOString()}${denials > 1 ? `, ${denials} in a row` : ''}`
        : '';
      console.error(verification
        ? `[TeamClaude] 403 on "${account.name}"; upstream requires identity verification, so the credential is valid and re-login will not help${verification.url ? ` — complete it at ${verification.url}` : ''}`
        : `[TeamClaude] 403 on "${account.name}"; upstream refused the account credential${cooldown}`);
      return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
    }

    // A 401 means the credential we injected was rejected. For an OAuth account
    // that usually means the access token was revoked BEFORE its clock expiry —
    // something else refreshed the same token family, so upstream reports it
    // revoked while it still looks fresh locally. ensureTokenFresh's expiry
    // check cannot see that (it only compares the clock), so the account would
    // otherwise keep its dead token until the token aged out, and every request
    // in between would only fail over (the branch below), never repairing it.
    // Force one refresh and retry. If the refresh is itself rejected the refresh
    // token is dead too: ensureTokenFresh marks the account errored, and the
    // retry's status check rotates to another account. Bounded to one re-auth
    // per account per request, so a genuinely dead credential does not loop: a
    // 401 that comes back goes to the branch below. A re-check refreshes for
    // future requests, then goes straight there without sending again.
    if (upstreamRes.status === 401 && account.type === 'oauth' && account.refreshToken
        && (creditsRecheck || retryCount < maxRetries) && !ctx.reauthed.has(account)) {
      ctx.reauthed.add(account);
      await upstreamRes.body?.cancel();
      upstreamBody = null;
      console.log(`[TeamClaude] 401 on "${account.name}" — token rejected; forcing refresh${creditsRecheck ? '' : ' and retrying'}`);
      await accountManager.ensureTokenFresh(account.index, true);
      if (clientGone(res)) { ctx.abandoned = true; return; }
      if (!creditsRecheck) return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
    }

    // A 401 the branch above did not take, or one that came BACK after it. The
    // re-auth is gated on a stored refresh token, so an OAuth account without
    // one, and every API-key account, had no 401 handler at all: the answer was
    // relayed, the account stayed `active`, and the next request picked it
    // again — measured as 4,124 consecutive 401s from one account over twenty
    // hours while three healthy siblings served none of them (#412). Like the
    // 403 above, the client must not see it: Claude Code reads a 401 as its own
    // login having died. So the account is skipped for this request and the
    // request fails over. It also leaves rotation when nothing here can
    // repair it: an OAuth account with no refresh token to try, for good, and an
    // API key for a cooldown that lengthens while it keeps being rejected — a
    // gateway answers 401 with a good key when its own upstream is down (#473;
    // see markCredentialRejected).
    // An account that DOES hold one only fails over. Its second 401 can be stale
    // news — the forced refresh is suppressed for a short floor after a
    // successful one (the refresh-storm guard), so the retry may have gone out
    // on the same token — and a later request gets to try the refresh again.
    //
    // Except a scope 401 ("OAuth token lacks a scope this endpoint accepts",
    // `error.reason: oauth_scope_insufficient`). It says the token cannot reach
    // this endpoint, not that the token is dead: an inference-only long-lived
    // token draws one on a client call such as /v1/privacy-consents/checkup,
    // and the same call on every other such account draws the same answer.
    // Taking each account out of rotation for it emptied the whole pool on one
    // background request, every six hours (#795). So the account stays in
    // rotation and the request does not walk the fleet. An unpinned GET goes
    // out once more on the client's own credential, as a scope 403 does (see
    // the 403 branch above); anything else gets the 401 as upstream sent it,
    // since no other account would answer it differently.
    //
    // The body is read, bounded, for that check and so the log can say why
    // upstream refused: without it a token benched here leaves nothing to tell
    // a dead token from a refusal about something else.
    if (upstreamRes.status === 401 && !res.headersSent) {
      const responseBody = await readErrorBody(upstreamBody);
      upstreamBody = null;
      const upstreamMessage = responseBody != null ? upstreamErrorMessage(responseBody) : null;
      const said = upstreamMessage ? ` (upstream: ${upstreamMessage})` : '';
      if (account.type === 'oauth' && responseBody != null && isOAuthScope401(responseBody)) {
        console.error(`[TeamClaude] 401 on "${safeLine(account.name, 64)}" for ${safeLine(String(req.url || '').split('?')[0], 120)}: its token lacks a scope this endpoint accepts; the account stays in rotation${said}`);
        if (!creditsRecheck && req.method === 'GET' && ctx.pinnedIndex == null
            && providerOf(account) === DEFAULT_PROVIDER
            && /^Bearer \S/i.test(String(req.headers.authorization || ''))) {
          ctx.account = '(client credential)';
          await relayOnClientCredential(req, res, upstream, sx, route, ctx);
          return;
        }
        // Relayed below like any other answer, from the bytes already read.
        const bytes = responseBody;
        upstreamBody = new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } });
      } else {
        if (account.type !== 'oauth' || !account.refreshToken) {
          accountManager.markCredentialRejected(account.index, account.type !== 'oauth'
            ? 'upstream rejected its API key (401)'
            : 'upstream rejected its token (401) and it has no refresh token');
        }
        recordRefusal(ctx, account, 401);
        ctx.tried.add(account);
        console.error(`[TeamClaude] 401 on "${safeLine(account.name, 64)}"; ${creditsRecheck ? 'returning the pool retry-after' : 'failing over to another account'}${said}`);
        if (clientGone(res)) { ctx.abandoned = true; return; }
        return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
      }
    }

    // The ChatGPT backend answers a Codex Responses stream with no Content-Type
    // at all (issue #456). Keyed on the header alone, such a reply took the
    // buffered branch: the client saw nothing until the turn was over, and the
    // usage booking, which lives on the streaming branch, never ran. A headerless
    // success to a request that asked for a stream is relayed as one, and told
    // so (when the response headers are built below), since the client keys on
    // the same header. Computed here, before the peek, because the peek keys on
    // the same reading — a headerless Codex stream is exactly where the
    // in-band refusal arrives — and reused by the relay after it.
    let contentType = upstreamRes.headers.get('content-type') || '';
    const streamAssumed = !contentType && upstreamRes.status < 400 && ctx.streamRequested;
    if (streamAssumed) contentType = 'text/event-stream';
    const isStreaming = contentType.includes('text/event-stream');

    // The 5xx hop above never sees "the selected model is at capacity": the
    // Responses API answers it with a 200, opens the stream, and reports the
    // refusal as an event in the body before any output (see peekStreamFailure).
    // Same hop, same budget, same reason — a second account refusing the same
    // way is the provider talking, not the account — keyed on the first
    // decisive event instead of the status. The sibling is picked first so a
    // request with nowhere to hop to is never held for nothing. Never for a
    // pinned request, as for the 429 hop above. `streamFailover` widens the
    // budget for a pool that wants it (see DEFAULT_STREAM_FAILOVER): more hops
    // per pass, and a pause and another pass once the hops are spent.
    if (!creditsRecheck && ctx.pinnedIndex == null && isStreaming && upstreamRes.status < 400 && upstreamBody && !res.headersSent) {
      const policy = ctx.streamFailover;
      const hops = ctx.streamFailureHops || 0;
      const retries = ctx.streamFailureRetries || 0;
      let alt = hops < policy.hops && retryCount < maxRetries
        ? accountManager.pickAlternate(
          indicesOf([...ctx.tried, ...(ctx.rolledOff || []), account]),
          ctx.model, ctx.advisorModel, ctx.provider, { reserve: !!ctx.reserveOpen },
        )
        : null;
      if (alt && accountManager.isPaused(alt.index)) alt = null;
      const mayRetry = retries < policy.retries;
      if (alt || mayRetry || ctx.provider === 'codex') {
        const peeked = await peekStreamFailure(upstreamBody);
        upstreamBody = peeked.body;
        if (clientGone(res)) { await peeked.cancel(); ctx.abandoned = true; return; }
        if (ctx.provider === 'codex' && peeked.failureCode === 'usage_limit_reached') {
          await peeked.cancel();
          const spent = codexSpentWindows(rateLimitHeaders);
          const familyOnly = spent.length > 0 && !spent.some(isAccountWideCodexWindow);
          const { hold, now } = refusalWait(ctx, account, upstreamRes.headers, rateLimitHeaders,
            peeked.resetAt, familyOnly, familyOnly ? 0 : 3600);
          if (!familyOnly) accountManager.markRateLimited(account.index, hold, now);
          ctx.tried.add(account);
          return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
        }
        if (peeked.failureCode && alt && !accountManager.isPaused(alt.index)) {
          await peeked.cancel();
          ctx.streamFailureHops = hops + 1;
          ctx.hopTo = alt;
          ctx.tried.add(account);
          console.log(`[TeamClaude] Stream failed inside a ${upstreamRes.status} on "${account.name}" (${peeked.failureCode}) — failing over once to "${alt.name}"`);
          if (clientGone(res)) { ctx.abandoned = true; return; }
          return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
        }
        if (peeked.failureCode && mayRetry) {
          await peeked.cancel();
          ctx.streamFailureRetries = retries + 1;
          ctx.streamFailureHops = 0;
          console.log(`[TeamClaude] Stream failed inside a ${upstreamRes.status} on "${account.name}" (${peeked.failureCode}) with its hops spent — retrying in ${policy.retryDelayMs / 1000}s (retry ${retries + 1} of ${policy.retries})`);
          await waitForRetry(policy.retryDelayMs, ctx.signal);
          if (clientGone(res)) { ctx.abandoned = true; return; }
          // The accounts this pass spent are what the wait was for. Like a
          // hold, the retry is a new attempt and not one more failover, so it
          // starts with the hop budget whole; `retries` bounds the loop.
          forgetRecoverableFailures(ctx);
          return forwardRequest(req, res, body, accountManager, upstream, 0, hooks, reqId, ctx, logDir, sx, route);
        }
        // The hold was real time, and the client may have left during it.
        if (clientGone(res)) { await peeked.cancel(); ctx.abandoned = true; return; }
      }
    }

    // Log the request head (once) followed by the response headers, streaming
    // to disk from here on.
    logRequestHead();
    getLog()?.write(`\n\n=== RESPONSE ${upstreamRes.status} ===\n${formatHeaders(upstreamRes.headers)}`);

    ctx.status = upstreamRes.status;
    // A request-specific refusal is an answer, not a starving session.
    const deliveredStatus = nonRetryable429 || answeredStatus(upstreamRes.status);

    // Build response headers (see relayableHeaders). updateQuota above already
    // saw the full header set.
    const responseHeaders = relayableHeaders(upstreamRes.headers, ctx);

    // A headerless stream is told it is one (see `streamAssumed` above).
    if (streamAssumed) responseHeaders['content-type'] = contentType;

    // A backend's probed windows, stated for the client only (see
    // backendQuotaHeaders): updateQuota above already ran on the upstream's
    // own headers, and an upstream that states its own unified quota is left
    // alone rather than mixed with ours. An error response gets nothing: its
    // `status: allowed` would be a verdict the proxy never made.
    if (!creditsRecheck && ctx.synthesizeQuota === true && upstreamRes.status < 400
        && !Object.keys(rateLimitHeaders).some(k => k.startsWith('anthropic-ratelimit-unified-'))) {
      Object.assign(responseHeaders, backendQuotaHeaders(account.quota?.backend?.windows));
    }

    // The pool's headroom in place of the serving account's (see
    // poolQuotaHeaders). An error response is left alone: a 429 that reaches
    // the client is one rotation already failed to avoid. A pinned request is
    // left alone too: rotation cannot move it, so its warnings are real.
    if (!creditsRecheck && ctx.poolQuota === true && ctx.pinnedIndex == null && upstreamRes.status < 400) {
      const pool = accountManager.poolQuotaReadings(account, ctx.model, ctx.advisorModel, ctx.provider);
      if (pool) poolQuotaHeaders(responseHeaders, pool);
    }

    res.writeHead(upstreamRes.status, responseHeaders);

    // The catch block's retry is guarded by `!res.headersSent`, so a stay
    // confirmed once the headers are out has no retry behind it.
    if (upstreamRes.status < 400) {
      accountManager.confirmStay(account, restingGen, ctx.pinKey, ctx.provider);
    }

    if (!upstreamBody) {
      const l = getLog();
      if (l) { l.body('RESPONSE BODY', null); l.end(); }
      res.end();
      ctx.delivered = deliveredStatus;
      return;
    }

    // Any other body is held whole, for its usage figures and the log, up to
    // the hold limit (resolveBufferedResponseLimit). Past it the rest is
    // relayed as it arrives, the way an event stream is but unread: an answer
    // that large is not a completion, so there is no usage in it to lose, and
    // lines in it that look like an event stream's (a saved transcript) are
    // not one's to book. The hold has its own silence budget
    // (resolveHeldAnswerIdleTimeout), never shorter than a relay's: a
    // non-streaming completion may be all silence after its head. At the
    // defaults the two are both 120 s, so a hold is still cut at 120 s of
    // silence; it waits longer whenever the head deadline is longer than the
    // body-idle one: a Codex account (300 s), a raised headers timeout, or a
    // lowered body-idle timeout.
    const held = isStreaming ? null : await holdBody(upstreamBody, undefined, resolveHeldAnswerIdleTimeout(account));
    if (held && !held.buf) {
      console.log(`[TeamClaude] A ${upstreamRes.status} answer from "${safeLine(account.name, 64)}" is larger than ${bufferedResponseLimitLabel()}; relaying it as it arrives instead of holding it`);
    }

    // A 200 stream that reported its own failure (streamResponse): relayed
    // whole, but not a completion.
    /** @type {string|null} */
    let streamFailed = null;
    if (held?.buf == null) {
      // Stream each chunk straight to the log as it is relayed — never hold the
      // whole body in memory: an SSE body (potentially ~1M tokens), or an answer
      // past the hold limit.
      const l = getLog();
      const bw = l ? l.bodyWriter('RESPONSE BODY (streamed)', contentType) : null;
      try {
        ({ failed: streamFailed } = await streamResponse(held?.body ?? upstreamBody, res, account, accountManager, bw, ctx.onUsage, ctx.pinKey, ctx.model, ctx.onMessage, (/** @type {Record<string, any>} */ u) => { ctx.cacheUsage = u; }, isStreaming));
        // Reached only when the stream completed. A stream that dies upstream
        // throws out of streamResponse, so it never marks itself delivered —
        // which is the failure the token counters cannot see, since a stream
        // that emitted message_start has already recorded a usage report.
        if (clientGone(res)) ctx.abandoned = true;
        // A provider-side failure the stream reported (PROVIDER_FAILURE_CODES) is
        // the 5xx or 429 it would have been as a status (answeredStatus): nothing
        // came back, and the session tracker counts it so. A request fault the
        // stream reported is still an answer, as a 4xx is.
        else ctx.delivered = deliveredStatus && !(streamFailed != null && PROVIDER_FAILURE_CODES.has(streamFailed));
      } finally {
        // Also on the failure path: without the note a capped body reads as a
        // stream that simply stopped, which is the other thing that happens here.
        bw?.end();
      }
      l?.end();
    } else {
      const buf = held.buf;
      // The error body is already in hand here, so naming its type for the
      // activity line costs one bounded parse and does not touch what the client
      // gets. A JSON error only; past the inspection limit it is left unread.
      if (upstreamRes.status >= 400 && buf.length <= ERROR_BODY_INSPECTION_LIMIT && isJsonContentType(contentType)) {
        ctx.errorType = upstreamErrorType(buf);
      }
      extractUsageFromBody(buf, account.index, accountManager, ctx.onUsage, ctx.pinKey, ctx.model, ctx.onMessage, (/** @type {Record<string, any>} */ u) => { ctx.cacheUsage = u; });
      const l = getLog();
      if (l) { l.body('RESPONSE BODY', buf, contentType); l.end(); }
      res.end(buf);
      ctx.delivered = deliveredStatus;
    }
    // An entitlement denial needs more than a 2xx header: a completion, not a
    // side endpoint or a redirect, delivered whole - and not a stream that
    // reported its own failure, of any kind. Such a stream reaches the relay
    // whenever the peek above does not hop on it, among them: a pin (the peek
    // is skipped), no sibling, a code not worth a hop, a failure after the
    // first event, the stream relayed after the one hop, a peek bound running
    // out. Short of the pin, which hopped before this change, each of those
    // used to clear the denial: a pinned account's live cooldown, and for any
    // request the escalation count of a cooldown that had run out. Counted
    // conservatively, even after output: the cooldown then ends on its own step.
    if (ctx.delivered && streamFailed == null && upstreamRes.status >= 200 && upstreamRes.status < 300
        && isCompletionPath(classificationPath(req.url))) {
      accountManager.clearEntitlementDenied(account, entitlementEpoch);
      accountManager.clearModelDenied(account, ctx.model, modelDenialEpoch);
      accountManager.clearFamilyRefused(account, ctx.model, familyRefusalEpoch);
      accountManager.clearFamilyRefused(account, ctx.advisorModel, familyRefusalEpoch);
    }
  } catch (err) {
    // Two of the things that can throw here are not upstream errors at all:
    // the client left (the request's signal cancelled a wait or the request
    // itself), and the proxy's own upstream admission gate turned the request
    // away. Both still go through the log block below, so the request-log
    // file is closed on every exit from this catch — they are only classified
    // after it.
    const clientLeft = err?.code === 'TEAMCLAUDE_CLIENT_GONE';
    const overloaded = err?.code === 'TEAMCLAUDE_UPSTREAM_OVERLOADED';
    // The account's own routing proxy, not the upstream: hold the account out
    // of rotation briefly so the requests behind this one do not each pay the
    // same connect failure, and fail this one over below (isTransientUpstreamError).
    const routingFailed = isRoutingFailure(err);
    if (clientLeft) console.log(`[TeamClaude] Client disconnected while waiting on "${account.name}" — upstream request cancelled`);
    else if (overloaded) console.error(`[TeamClaude] Upstream admission queue full (${describeConnectError(err)}) — 503 to the client, no account rotation`);
    else if (routingFailed) {
      const until = accountManager.markRoutingFailed(account.index);
      const hold = until ? `; out of rotation for ${Math.max(1, Math.round((until - Date.now()) / 1000))}s` : '';
      // err.message, not describeConnectError: that prefers the cause, which
      // is the bare socket error and does not say a routing proxy was involved.
      console.error(`[TeamClaude] Routing proxy failed for account "${safeLine(account.name, 64)}" (${describeRouting(account.routing) || 'routing'}): ${safeLine(err instanceof Error ? err.message : String(err), 300)}${hold}`);
    } else console.error(`[TeamClaude] Upstream error (account "${account.name}"):`, describeConnectError(err));

    logRequestHead();
    const l = getLog();
    if (l) { l.write(`\n\n=== ERROR ===\n${err.stack || err.message}`); l.end(); }

    if (clientLeft) {
      // Observed here, so marked here: neither an answer nor a starvation.
      ctx.abandoned = true;
      ctx.status = 499;
      return;
    }
    if (overloaded) {
      // Local saturation is not an account error: no failover (every account
      // shares the same origin gate, and another attempt only adds load), no
      // sidelining, and the row is not attributed to the account it never
      // reached. A 503 with Retry-After lets the client back off briefly.
      ctx.status = 503;
      ctx.account = '(upstream queue full)';
      if (!res.headersSent && !clientGone(res)) {
        res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Proxy upstream queue is full; retry shortly.' } }));
      }
      return;
    }

    if (creditsRecheck && !res.headersSent) {
      accountManager.deferFamilyRecheck(account, ctx.model, ctx.advisorModel);
      return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
    }

    // Would failing over dial anywhere else? Only an untried account pointing at
    // a different `upstream` makes that true, and it is what decides whether a
    // name-resolution failure is worth retrying elsewhere.
    //
    // "Anywhere else" means an account that could actually serve THIS request:
    // selection gates on routes and the disabled flag, so a different-host
    // account this request can never legally route to gives failover nothing to
    // reach. The check reuses the manager's own eligibility predicate rather
    // than restating route logic — and deliberately not getActiveAccount, which
    // can arm the probe cooldown as a side effect. Hosts are compared by
    // hostname, so a port or path difference does not masquerade as a second
    // host.
    //
    // A pinned request never fails over at all: once the pinned account has
    // been tried, selection returns null and the caller sends the informative
    // pinned-unavailable 429. Counting a pin as "somewhere else to go" keeps a
    // host failure on that path instead of a bare reset.
    //
    // The advisor model is deliberately NOT part of the eligibility check:
    // when no account satisfies both models, getActiveAccount degrades to
    // executor-only routing, so failover reaches every executor-eligible
    // account. Gating on the advisor here would call a reachable healthy host
    // "nowhere to go" and reset a request that selection would have served.
    // The scan is deliberately blind to the probe fallback (a soft-exhausted
    // other-host account it rejects could still be probed) — conservative, and
    // self-healing: probes from other requests refresh the stale quota.
    const hostOf = (u) => { try { return new URL(u).hostname; } catch { return u; } };
    const thisHost = hostOf(account.upstream || upstream);
    const otherHostAvailable = ctx.pinnedIndex != null || accountManager.accounts.some(a =>
      a.index !== account.index && !ctx.tried.has(a) &&
      hostOf(a.upstream || upstream) !== thisHost &&
      accountManager._isAvailable(a, ctx.model));
    const isTransient = isTransientUpstreamError(err, { otherHostAvailable });

    // Transient network errors (including a stale-socket headers/body timeout):
    // close the connection and let the client retry. Failing over to another
    // account would not help (the poisoned fetch pool is process-wide), but the
    // fast failure lets Node evict the dead socket so the retry reconnects
    // cleanly. If headers were already sent (a mid-stream body timeout), destroy
    // is the only option — the client sees a broken response and retries.
    if (isTransient) {
      ctx.proxyClosed = true;
      res.destroy();
      return;
    }

    // Any other thrown error is a transport/stream failure, NOT proof the
    // account's credentials are bad — a bad credential comes back as a 401
    // *response*, never a throw. So don't sideline the account (that would drop
    // a healthy account from rotation until a credential change). Instead skip
    // it for the rest of THIS request only and fail over to another account.
    if (retryCount < maxRetries && !res.headersSent) {
      ctx.tried.add(account);
      return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
    }
    ctx.status = 502;

    if (!res.headersSent) {
      // Generic on purpose, as relayStream's 502 already is: the described
      // error names the resolved upstream hosts and ports (per-account
      // upstreams included), which is the operator's business — it went to
      // the log above — and not the client's.
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        type: 'error',
        error: { type: 'proxy_error', message: 'Upstream error; see the proxy log' },
      }));
    } else if (!res.writableEnded) {
      // Error after headers were already sent (mid-stream) and it wasn't
      // classified transient: we can't send a status or fail over, and
      // streamResponse deliberately skipped res.end(). Destroy so the client
      // sees a broken response and retries instead of hanging on an open socket.
      ctx.proxyClosed = true;
      res.destroy();
    }
  } finally {
    // Outside-spend attribution counts this account as busy from dispatch until
    // the response has fully ended, streams included (#475).
    if (activityOpened) accountManager.endActivity(account.index);
  }
}

// Idle deadline for the RESPONSE BODY, complementing the headers timeout in
// upstream-fetch.js. The headers guard only covers time-to-first-byte; once
// headers arrive it is disarmed, so a network drop AFTER the stream starts would
// otherwise hang the read forever (the SSE completion just goes silent mid-way).
// This watchdog resets on every chunk, so a long but healthy stream is never
// cut — it fires only when the socket produces nothing for the whole window,
// converting a mid-stream hang into a fast failure that evicts the dead socket
// (reader.cancel destroys the underlying connection on both the direct-fetch and
// the sx-tunnel path, since both hand back a web ReadableStream). It times the
// reads of a body being relayed (streamResponse) or held whole (holdBody; the
// forward path's hold may wait longer, see resolveHeldAnswerIdleTimeout).
// Override with TEAMCLAUDE_UPSTREAM_BODY_TIMEOUT_MS.
const DEFAULT_BODY_IDLE_TIMEOUT_MS = 120_000;

// The longest delay setTimeout keeps: it holds the delay in a signed 32-bit
// integer and fires one past it after 1 ms, which cut every body at once under
// a setting meant to disable the deadline in practice. So a larger setting is
// read as this (about 24.8 days).
const MAX_TIMER_MS = 2 ** 31 - 1;

function resolveBodyIdleTimeout() {
  const env = Number(envVar('UPSTREAM_BODY_TIMEOUT_MS'));
  return env > 0 ? Math.min(env, MAX_TIMER_MS) : DEFAULT_BODY_IDLE_TIMEOUT_MS;
}

/**
 * How long the forward path's held answer may stay silent: the longer of the
 * body-idle deadline and the head deadline the same request was given (the
 * operator's TEAMCLAUDE_UPSTREAM_HEADERS_TIMEOUT_MS, else the account
 * provider's default). A `stream:false` completion is silent for as long as
 * the model generates, and a backend may spend that silence after its head
 * instead of before it; the head deadline is what the operator already allows
 * a generation to take in silence, so the same wait is not cut for falling on
 * the other side of the head, and the client left to resend and generate
 * again. The two passthroughs keep the plain body-idle deadline: nothing
 * generates behind a token answer or a settings document.
 * @param {Record<string, any>} account
 * @returns {number}
 */
export function resolveHeldAnswerIdleTimeout(account) {
  const head = resolveHeadersTimeout(null, defaultHeadersTimeoutFor(account));
  return Math.min(Math.max(resolveBodyIdleTimeout(), head), MAX_TIMER_MS);
}

// Race a single reader.read() against an inactivity deadline. Resolves to the
// read result, or rejects with a transient TEAMCLAUDE_BODY_TIMEOUT if no chunk
// arrives within `ms`. The pending read is abandoned on timeout; the caller
// cancels the reader (evicting the socket) in its finally block.
export function readWithIdleTimeout(reader, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = /** @type {CodedError} */ (new Error(`upstream stream idle for ${ms}ms`));
      err.code = 'TEAMCLAUDE_BODY_TIMEOUT';
      reject(err);
    }, ms);
    timer.unref?.();
  });
  const read = reader.read();
  // If the timeout wins the race, `read` is abandoned; swallow any later
  // rejection so it can't surface as an unhandledRejection.
  read.catch(() => {});
  return Promise.race([read, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Relay a response body to the client as it arrives: an event stream, whose
 * usage is parsed from its SSE event lines along the way, or, with `scanUsage`
 * false, an answer the forward path would not hold (one past the hold limit,
 * resolveBufferedResponseLimit), relayed unread, since a body that is not an
 * event stream can still carry lines shaped like one's (a saved transcript, a
 * file).
 * `onTotals` is told the usage that was booked, once the stream ends.
 *
 * `account` is the serving account itself, not its index. A stream can run for
 * minutes, an account removed meanwhile renumbers the rest in place
 * (removeAccount), and an index taken when the stream began would then book its
 * figures to whichever account slid into the slot. Each figure is booked by the
 * index the account has when it arrives: -1 once it has left, which books
 * nothing to any account.
 *
 * Resolves to what the stream said about itself: `failed` names the first
 * `error` or `response.failed` event it carried (its code, or the event type
 * when it names none), and is null for a stream that reported no failure. A
 * 200 whose body reports its own failure was relayed whole but completed
 * nothing, and the caller's success bookkeeping needs to know the difference.
 * @returns {Promise<{ failed: string|null }>}
 */
export async function streamResponse(webStream, res, account, accountManager, bodyWriter, onUsage = null, pinKey = null, model = null, onMessage = null, /** @type {((usage: Record<string, any>) => void)|null} */ onTotals = null, scanUsage = true) {
  // The client dates what it reads from here on, and the usage is booked only
  // at the end, which can be hours away.
  const startedAt = Date.now();
  const reader = webStream.getReader();
  // A client that leaves while upstream is silent must not hold the pending
  // read — and with it the upstream socket and its admission permit — until
  // the idle watchdog fires: the clientGone check below runs only after a
  // chunk. Cancelling the reader settles the pending read as done, and the
  // loop exits through the same clientGone break. Optional-chained because
  // tests drive this with a bare Writable.
  const onClose = () => { reader.cancel().catch(() => {}); };
  res.once?.('close', onClose);
  if (clientGone(res)) onClose();
  const idleMs = resolveBodyIdleTimeout();
  const decoder = new TextDecoder();
  let errored = false;
  // The message's usage, merged across its two reports and recorded once below.
  const merged = {};
  // A Responses turn settles both sides on ONE terminal event, so this stream
  // remembers that it did — the incremental counters would book the turn again
  // if a second terminal event arrived. See parseSSEDataLine.
  const responsesTurn = { settled: false };
  /** @type {{ failed: string|null }} */
  const outcome = { failed: null };
  const usage = scanUsage ? createSseLineScanner(line => parseSSEDataLine(line, account, accountManager, onUsage, merged, responsesTurn, onMessage, outcome)) : null;

  try {
    while (true) {
      const { done, value } = await readWithIdleTimeout(reader, idleMs);
      if (done) break;

      // Client disconnected — stop reading from upstream
      if (clientGone(res)) break;

      // Forward chunk immediately
      const ok = res.write(value);
      // A write the client's socket had to queue is waited out below, but the
      // wait is armed here, before the log's: 'drain' fires once, and one that
      // fired while the relay waited on the log left nothing to wake it, so with
      // a request log on the relay stopped for good at the first chunk that
      // filled the socket. Both listeners go when either fires: otherwise the
      // un-fired one (usually 'close') stays attached and accumulates one leaked
      // listener per backpressure cycle over a long SSE stream to a slow client.
      const clientDrained = ok ? null : new Promise(resolve => {
        const done = () => { res.off('drain', done); res.off('close', done); resolve(undefined); };
        res.once('drain', done);
        res.once('close', done);
      });

      // Append to the log as it streams (no whole-body buffering)
      if (bodyWriter) bodyWriter.chunk(Buffer.from(value));
      // ...and let the log's disk keep up: a write the file stream had to queue
      // pauses the relay until it drains, so a slow disk bounds memory instead
      // of the stream's buffer absorbing the body. Resolves on error/close too.
      const logPending = bodyWriter?.drain?.();
      if (logPending) await logPending;

      // Parse the SSE data lines for usage tracking, as they arrive (an event
      // stream's only; see scanUsage). The relay above is done with the chunk by
      // now; this reads it and retains at most one bounded partial line, never
      // the response.
      usage?.push(decoder.decode(value, { stream: true }));

      // Handle backpressure — also bail out if client disconnects,
      // because 'drain' will never fire on a destroyed socket
      if (clientDrained) {
        await clientDrained;
        if (clientGone(res)) break;
      }
    }

    // A final data line without a trailing newline.
    usage?.push(decoder.decode());
    usage?.flush();
  } catch (err) {
    // A mid-stream idle timeout (or any read error) means the upstream went
    // silent after headers. Rethrow to the caller's transient handler, which
    // destroys the client connection so the truncated stream is NOT ended
    // cleanly (a clean res.end() would look like a complete response and
    // suppress the client's retry). reader.cancel() in finally evicts the socket.
    errored = true;
    throw err;
  } finally {
    res.off?.('close', onClose);
    // Record the message once, on every exit path. A stream that died after
    // `message_start` still spent the input it reported, so the merge is written
    // even when no `message_delta` ever arrived. An empty merge is written
    // nowhere rather than written as zeroes: plenty of streams carry no usage at
    // all (a ping and some text deltas, or an upstream error after the headers),
    // and recording those would report an observation that never happened.
    if (Object.keys(merged).length) {
      accountManager.recordTokenUsage(account.index, pinKey, model, merged, startedAt);
      onTotals?.(merged);
    }
    // Cancel upstream reader to stop consuming data nobody needs (and, on the
    // timeout path, to destroy the dead socket so the pool drops it).
    reader.cancel().catch(() => {});
    if (!errored && !res.writableEnded) res.end();
  }
  return outcome;
}

// The longest line the usage scanner will hold while waiting for its newline.
// A real Anthropic SSE line is a single JSON event of at most a few kilobytes,
// so this sits three orders of magnitude above anything legitimate.
export const SSE_MAX_LINE_CHARS = 1 << 20;

/**
 * A line scanner for the usage parser: `push(text)` hands every complete line
 * to `onLine` as it arrives and retains only the trailing partial one; `flush()`
 * delivers that partial at end of stream.
 *
 * The parser used to accumulate the whole response into one string and drain
 * it on the `\n\n` event boundary. An upstream that sends
 * `text/event-stream` and never a blank line — a stuck or garbage stream, a
 * misbehaving third-party backend — therefore grew that string for the whole
 * response, re-split on every chunk, until V8 aborted the process on its heap
 * limit: uncatchable, and it took every account and every session down with
 * it (#341). The relay never needed the buffer; only the accounting did, and
 * the accounting reads single lines.
 *
 * So the retained state is one line, and even that is bounded: a partial line
 * that outgrows `maxChars` is dropped, and the rest of that line is discarded
 * up to its newline. Only that line's usage figure is lost, which the caller
 * already tolerates; the bytes themselves were relayed before they came here.
 */
export function createSseLineScanner(onLine, maxChars = SSE_MAX_LINE_CHARS) {
  let partial = '';
  let dropping = false; // inside a line already judged too long
  return {
    push(text) {
      let start = 0;
      for (;;) {
        const nl = text.indexOf('\n', start);
        if (nl < 0) break;
        if (!dropping) {
          const line = partial + text.slice(start, nl);
          if (line.length <= maxChars) onLine(line);
        }
        partial = '';
        dropping = false;
        start = nl + 1;
      }
      if (dropping) return;
      partial += text.slice(start);
      if (partial.length > maxChars) { partial = ''; dropping = true; }
    },
    flush() {
      if (!dropping && partial.trim()) onLine(partial);
      partial = '';
      dropping = false;
    },
    /** Characters currently retained, for tests that pin the bound. */
    pending() { return partial.length; },
  };
}

// A streaming response reports its usage twice. `message_start` carries the
// input side, including the two cache fields, with an output figure that is only
// a placeholder. `message_delta` then reports figures that are cumulative for
// the whole message, so every field it carries supersedes the earlier one rather
// than adding to it.
//
// The two counters therefore consume the stream differently. `updateUsage` is
// incremental, so it takes each side at the event that settles it: input at
// `message_start`, output at `message_delta`. `merged` instead accumulates the
// message's final figures for a single `recordTokenUsage` once the stream is
// over. One record per message is what makes double counting unrepresentable
// rather than merely avoided.
//
// A Responses stream (the Codex path) instead reports once, at the end, and in
// OpenAI's own vocabulary — so it is rewritten into Anthropic's disjoint shape
// before it reaches either counter (src/responses-usage.js explains why the two
// disagree). It rides this function rather than a parser of its own because the
// line is ALREADY parsed here: the branch costs a Set lookup on a string, not a
// second pass over the stream. Nothing else would be cheap — a Responses stream
// is mostly text deltas, and the settled figures arrive on one event near the end
// with no header or marker to find it by.
//
/**
 * The value of an SSE `data:` line, or null for any other line. The space after
 * the colon is optional in the SSE format and only one is stripped: Anthropic
 * writes `data: {…}`, but an Anthropic-compatible backend may write `data:{…}`
 * (Kimi does), and its usage and in-band failures must read the same.
 * Exported for tests.
 * @param {string} line
 * @returns {string|null}
 */
export function sseDataPayload(line) {
  if (!line.startsWith('data:')) return null;
  return line.charCodeAt(5) === 32 ? line.slice(6) : line.slice(5);
}

// Reads one `data:` line. Both dialects carry exactly one per event, so a line
// is an event for this purpose, and the scanner above never has to hold more.
/**
 * @param {string} line
 * @param {Record<string, any>} account  the serving account; its index is read at each booking (streamResponse)
 * @param {any} accountManager
 * @param {((inputTokens: number, outputTokens: number) => void)|null} [onUsage]
 * @param {Record<string, any>|null} [merged]
 * @param {{settled: boolean}|null} [responsesTurn] this stream's "already booked" flag
 * @param {((messageId: string) => void)|null} [onMessage] told the id `message_start` names
 * @param {{failed: string|null}|null} [outcome] this stream's first reported failure, set once
 */
function parseSSEDataLine(line, account, accountManager, onUsage = null, merged = null, responsesTurn = null, onMessage = null, outcome = null) {
  const payload = sseDataPayload(line);
  if (payload == null) return;

  try {
    const data = JSON.parse(payload);
    // Either dialect's own failure report, kept apart from the hop decision
    // (peekStreamFailure): any failure counts here, not only the codes worth a
    // hop, and wherever in the stream it arrives.
    if (outcome && outcome.failed == null && (data.type === 'error' || data.type === 'response.failed')) {
      outcome.failed = streamFailureCode(data) ?? data.type;
    }
    if (data.type === 'message_start' && typeof data.message?.id === 'string') onMessage?.(data.message.id);
    if (data.type === 'message_start' && data.message?.usage) {
      accountManager.updateUsage(account.index, data.message.usage.input_tokens, 0);
      onUsage?.(data.message.usage.input_tokens || 0, 0);
      if (merged) Object.assign(merged, data.message.usage);
    } else if (data.type === 'message_delta' && data.usage) {
      accountManager.updateUsage(account.index, 0, data.usage.output_tokens);
      onUsage?.(0, data.usage.output_tokens || 0);
      if (merged) Object.assign(merged, data.usage);
    } else if (!responsesTurn?.settled) {
      // Both sides settle at once here, so unlike the Anthropic branches above
      // this is a single incremental update rather than one per side — and it
      // runs for the FIRST terminal event only. The event names bound what may
      // report, not how often: a backend that re-sent `response.completed`, or a
      // relay that replayed the tail of the stream, would otherwise add the
      // whole turn to the account and per-client counters a second time.
      const usage = responsesEventUsage(data);
      if (usage) {
        if (responsesTurn) responsesTurn.settled = true;
        accountManager.updateUsage(account.index, usage.input_tokens, usage.output_tokens);
        onUsage?.(usage.input_tokens, usage.output_tokens);
        if (merged) Object.assign(merged, usage);
      }
    }
  } catch {
    // not valid JSON, skip
  }
}

/**
 * @param {Buffer} buffer
 * @param {number} accountIndex
 * @param {any} accountManager
 * @param {((inputTokens: number, outputTokens: number) => void)|null} [onUsage]
 * @param {string|null} [pinKey]
 * @param {string|null} [model]
 * @param {((messageId: string) => void)|null} [onMessage] told the id of the message the body is
 * @param {((usage: Record<string, any>) => void)|null} [onTotals] told the usage that was booked
 */
function extractUsageFromBody(buffer, accountIndex, accountManager, onUsage = null, pinKey = null, model = null, onMessage = null, onTotals = null) {
  try {
    const json = JSON.parse(buffer.toString());
    if (json?.type === 'message' && typeof json.id === 'string') onMessage?.(json.id);
    if (json.usage) {
      // A buffered Responses body reports under the same two field NAMES with a
      // different meaning, so reading it as Anthropic's would book the cached
      // prefix as fresh input and never book it as a cache read at all. The
      // discriminator picks the reading, and it picks once: a body that is NOT a
      // Responses one falls through to the reading this had before, unchanged,
      // while a body that is one but whose figures do not survive the normaliser
      // (a negative, a NaN, nothing at all) books nothing. Falling back there
      // would book exactly the number the normaliser exists to stop.
      const usage = isResponsesBody(json) ? normalizeResponsesUsage(json.usage) : json.usage;
      if (!usage) return;
      accountManager.updateUsage(accountIndex, usage.input_tokens, usage.output_tokens);
      onUsage?.(usage.input_tokens || 0, usage.output_tokens || 0);
      accountManager.recordTokenUsage(accountIndex, pinKey, model, usage);
      onTotals?.(usage);
    }
  } catch {
    // not JSON or no usage
  }
}

// Apply every request-body rewrite for the account about to serve it, in
// forward order. Pure (buffer in, buffer out) and exported for tests —
// forwardRequest only threads the result into Content-Length and the log.
// Each step is a no-op returning the same Buffer when it has nothing to do,
// so untouched bodies keep their exact bytes.
export function rewriteRequestBody(body, account, url, contentType) {
  let sendBody = body;
  // The rewrites below are Anthropic-shaped and must not touch another
  // provider's payload: a Responses API body has no metadata.user_id to patch
  // and no Anthropic tool-pairing rule to repair, so running them would at
  // best waste a pass and at worst corrupt a valid request.
  if (rewritesBody(account)) {
    // Strip orphaned tool_use / tool_result blocks so a client that compacted or
    // interrupted a turn can't wedge the session with Anthropic's non-retryable
    // 400 ("tool_use ids were found without tool_result blocks").
    sendBody = sanitizeToolPairs(sendBody, url, contentType);
    // Align the body's account_uuid (in metadata.user_id) with the account whose
    // token we're injecting (same-length patch; no-op if absent).
    if (account.accountUuid) sendBody = patchAccountUuid(sendBody, account.accountUuid);
    // A tool the upstream does not support (Bedrock and Claude Code's advisor,
    // `advisor_20260301`) fails every request it is declared on. Opt-in:
    // `stripRequestFields: ["tools.advisor"]` drops it with its tool_choice and
    // its own history blocks. Before the content and cache_control passes, as
    // it can move a breakpoint onto a tool or block that stays.
    const toolPrefixes = toolPrefixesToStrip(account.stripRequestFields);
    if (toolPrefixes.size) sendBody = sanitizeTools(sendBody, url, contentType, toolPrefixes);
    // Block types a strict upstream rejects (`tool_addition` once a tool appears
    // mid-conversation) stay in the history, so one of them fails every later
    // turn too. Opt-in: `stripRequestFields: ["content.tool_addition"]`. Runs
    // before the cache_control pass because it can move a breakpoint onto a
    // block that stays, and that breakpoint still needs its subfields stripped.
    const blockTypes = contentBlockTypesToStrip(account.stripRequestFields);
    if (blockTypes.size) sendBody = sanitizeContentBlocks(sendBody, url, contentType, blockTypes);
    // Some strict Anthropic-compatible upstreams reject `cache_control`
    // subfields Claude Code sends (`scope`; `ttl: "1h"` on a few) with a
    // non-retryable 400, breaking EVERY request once such an account is
    // selected. Opt-in per account, like every other rewrite keyed on
    // `upstream`: `stripRequestFields: ["cache_control.scope"]`. A first-party
    // relay that honours every subfield loses nothing by default.
    const ccSubfields = cacheControlSubfieldsToStrip(account.stripRequestFields);
    if (ccSubfields.size) sendBody = sanitizeCacheControl(sendBody, url, contentType, ccSubfields);
  }
  // Rewrite the model name for accounts that target a different upstream (e.g.
  // GLM), which uses different model identifiers than Anthropic.
  if (account.modelMap) sendBody = rewriteModel(sendBody, account.modelMap);
  // Third-party upstreams (e.g. OpenCode Zen, GLM) implement the Anthropic
  // message API but reject fields Claude Code legitimately sends — observed:
  // `context_management` -> 400 "Extra inputs are not permitted", which breaks
  // EVERY request once such an account is selected. Drop the configured
  // top-level fields for those accounts only (the `cache_control.<sub>` entries
  // were consumed above); Anthropic accounts are untouched.
  const topLevel = Array.isArray(account.stripRequestFields)
    ? account.stripRequestFields.filter(f => typeof f === 'string' && !f.includes('.')) : [];
  if (topLevel.length) sendBody = stripBodyFields(sendBody, topLevel);
  return sendBody;
}

// A continue must carry both of these exact JSON substrings, so a Buffer scan
// skips the parse for any body missing either. Necessary, not sufficient: a
// create whose message text is the word "continue" carries both as well and
// gets parsed for nothing. The parse below is what decides.
const THREAD_MARKER = Buffer.from('"thread"');
const CONTINUE_MARKER = Buffer.from('"continue"');

/**
 * The conversation an Anthropic request belongs to, the key it pins on, and,
 * for a request in a message thread, how to remember the message answering it.
 *
 * A message-thread continue carries only the turn's delta, so its first message
 * is not the conversation's opening: digesting it filed every turn as a new
 * conversation, routed wherever a new one goes and away from the account holding
 * the thread, which Anthropic answers with 404 `thread_not_found`. A continue
 * belongs to the conversation that produced the message it follows, and one that
 * cannot be traced names no conversation and pins by session, like any body
 * without an opening.
 *
 * @param {any} accountManager
 * @param {Buffer} body
 * @param {string} sessionId
 * @returns {{ conversation: string|null, pinKey: string|null, onMessage: ((messageId: string) => void)|null }}
 */
function placeConversation(accountManager, body, sessionId) {
  const thread = requestThread(body);
  const conversation = thread?.continues
    ? accountManager.threadOwner(sessionId, thread.continues)?.conversation ?? null
    : conversationDigest(body);
  const pinKey = pinKeyFor(sessionId, conversation);
  // What a later continue will name: the id of the message answering this one.
  const onMessage = thread && pinKey
    ? (/** @type {string} */ id) => accountManager.recordThreadMessage(pinKey, id, thread.continues)
    : null;
  return { conversation, pinKey, onMessage };
}

/**
 * The message thread a request takes part in: null when its body names none,
 * else `continues`, the id of the message a continue follows (null for a
 * create). Read from the markers alone unless the body could be a continue, so a
 * create, which carries the whole conversation, is never parsed for it. A body
 * that merely mentions `"thread"` reads as a create; the cost is one message id
 * remembered for a conversation that never continues it.
 *
 * Exported for tests.
 *
 * @param {Buffer|null|undefined} body
 * @returns {{ continues: string|null }|null}
 */
export function requestThread(body) {
  if (!Buffer.isBuffer(body) || !body.includes(THREAD_MARKER)) return null;
  if (!body.includes(CONTINUE_MARKER)) return { continues: null };
  try {
    const thread = JSON.parse(body.toString('utf8'))?.thread;
    if (!thread || typeof thread !== 'object') return null;
    const continues = thread.type === 'continue' && typeof thread.previous_message_id === 'string';
    return { continues: continues ? thread.previous_message_id : null };
  } catch {
    return null;
  }
}

/**
 * Whether an `upstream` names Anthropic itself — a region pin or a mirror rather
 * than a different backend. Those reach the real thread store, so refusing their
 * continues would be overhead the operator has to discover and opt out of by
 * hand. The HOST decides: a third-party API serving the Anthropic shape does it
 * under its own host, usually with a path prefix.
 *
 * @param {unknown} upstream
 */
function pointsAtAnthropic(upstream) {
  try {
    return new URL(String(upstream)).hostname === new URL(PROVIDERS.anthropic.upstream).hostname;
  } catch {
    return false; // unparseable is not evidence of a thread store
  }
}

/**
 * Whether a request must be refused instead of forwarded, because it continues
 * an Anthropic message thread on an upstream that keeps no thread state.
 *
 * Claude Code stores the conversation on Anthropic's side once a thread exists:
 * the first /v1/messages body carries thread:{type:"create"} with the whole
 * messages array, later ones thread:{type:"continue"} with only the new delta.
 * A third-party upstream ignores the unknown field and answers the delta alone,
 * so from the second turn on the model no longer sees the conversation — with
 * no error anywhere. Anthropic itself answers 400 when a thread cannot be
 * continued, and the client reacts by resending the whole conversation, so
 * refusing here is what puts the upstream back on a complete one.
 *
 * The body carries `details.error_code: "thread_unsupported_request"`, which the
 * client reads as "this model keeps no thread state": it resends the turn in
 * full and then drops the `thread` field entirely for the rest of the session,
 * so the refusals are counted per agent and model rather than per turn, and cost
 * no tokens. A relay that does reach Anthropic keeps working threads and opts
 * out with `messageThreads: true`.
 *
 * Exported for tests.
 *
 * @param {Buffer|null|undefined} body fully-buffered request body
 * @param {Record<string, any>|null|undefined} account the account about to serve it
 * @param {string|undefined} url req.url
 * @param {string|null} [configuredUpstream] the fleet's global `upstream`, for an account without its own
 * @param {boolean} [fleetKeepsThreads] the top-level `messageThreads`: the global upstream keeps thread state
 * @returns {boolean}
 */
export function refusesThreadContinue(body, account, url, configuredUpstream = null, fleetKeepsThreads = false) {
  if (!account || !rewritesBody(account)) return false;
  if (account.messageThreads) return false;
  // An account without an upstream of its own goes wherever the fleet points
  // (the global `upstream`), and a fleet sent to a third party has the same
  // problem as one account sent there (#379). The top-level `messageThreads`
  // is the fleet-wide counterpart of the per-account flag for that case.
  if (!account.upstream && fleetKeepsThreads) return false;
  if (!Buffer.isBuffer(body) || body.length === 0) return false;
  // Only a completion continues a thread. count_tokens carries a body of the
  // same shape, and a refusal there is unrecoverable — there is no conversation
  // to resend for a token count. Classified on the folded, once-decoded path
  // like every other refusal here: `\v1\messages` is what this process itself
  // will send as `/v1/messages`, so the test has to read it the same way.
  if (!isCompletionPath(classificationPath(url))) return false;
  if (!body.includes(THREAD_MARKER) || !body.includes(CONTINUE_MARKER)) return false;
  // Last of the cheap gates because it parses two URLs: by here the request is
  // already known to be a completion whose body could carry a continue. The
  // effective upstream, so a fleet on a third-party global `upstream` is
  // covered too; the default is Anthropic's own host, which is exempt.
  if (pointsAtAnthropic(upstreamFor(account, configuredUpstream))) return false;
  try {
    return JSON.parse(body.toString('utf8'))?.thread?.type === 'continue';
  } catch {
    return false; // not JSON we can reason about — never break it
  }
}

// Remove top-level fields from a JSON request body (see stripRequestFields).
// Returns the original buffer when nothing changed or the body isn't JSON, so
// non-messages endpoints pass through untouched. Exported for tests.
export function stripBodyFields(body, fields) {
  try {
    const obj = JSON.parse(body.toString('utf8'));
    let changed = false;
    for (const f of fields) {
      if (Object.prototype.hasOwnProperty.call(obj, f)) { delete obj[f]; changed = true; }
    }
    if (changed) return Buffer.from(JSON.stringify(obj), 'utf8');
  } catch { /* not JSON — pass through unchanged */ }
  return body;
}

// Rewrite the `model` field in a JSON request body using a per-account map.
// Returns the original buffer unchanged if the model isn't in the map or the
// body isn't valid JSON, so non-messages endpoints pass through safely.
// Exported for tests.
export function rewriteModel(body, modelMap) {
  try {
    const obj = JSON.parse(body.toString('utf8'));
    // Own keys only: the map is a plain object, so a model named
    // "constructor" or "toString" would otherwise look up a prototype
    // function, which JSON.stringify then drops — the request goes upstream
    // with no model at all.
    if (typeof obj.model === 'string' && Object.hasOwn(modelMap, obj.model) && typeof modelMap[obj.model] === 'string') {
      obj.model = modelMap[obj.model];
      return Buffer.from(JSON.stringify(obj), 'utf8');
    }
  } catch { /* not JSON — pass through unchanged */ }
  return body;
}

/**
 * The usage window a reset belongs to, in the vocabulary of Anthropic's
 * `anthropic-ratelimit-unified-representative-claim` header.
 *
 * @typedef {'five_hour' | 'seven_day'} UsageWindow
 */

// The usage window each backend plan window (model.js, backendWindowsOver) is
// stated as. The month is left out: no representative claim names one.
/** @type {Record<string, UsageWindow>} */
const BACKEND_USAGE_WINDOW = { backendFiveHour: 'five_hour', backendWeekly: 'seven_day' };

/**
 * The resets that are actually holding `account` back, each read off the window
 * that imposes it.
 *
 * The quota half is `_isNearQuota`'s gate — its checks, in its order, against
 * the same `switchThreshold` — with one addition: every check hands back the
 * reset belonging to the window it just tripped on. A bucket that is not
 * blocking has no business naming the moment this request becomes servable
 * again.
 *
 * Timestamps come back in whatever form the account holds them — epoch millis on
 * the holds and the unified windows, a date string on `resetsAt`, which is kept
 * as the header spelled it. `new Date` takes either, and the caller drops
 * anything that will not parse or has already passed.
 *
 * Each reset also says which usage window it is (`window`): `five_hour` for the
 * session window, `seven_day` for every weekly bucket, null for everything else
 * (a 429 pause, an entitlement, routing, credential or billing hold, a family
 * refusal, the tokens/requests clock). The all-exhausted refusal states a usage
 * limit only when the block it waits on is one of the windows.
 *
 * @param {import('./account-manager.js').AccountManager} accountManager
 * @param {Record<string, any>} account
 * @param {string|null|undefined} model
 * @param {string|null|undefined} advisorModel
 * @returns {{ at: any, window: UsageWindow | null }[]}
 */
function blockingResets(accountManager, account, model, advisorModel) {
  const q = account.quota || {};
  /** @type {{ at: any, window: UsageWindow | null }[]} */
  const resets = [account.rateLimitedUntil,
    accountManager.familyRefusal(account, model ?? null)?.until, accountManager.familyRefusal(account, advisorModel ?? null)?.until]
    .map(at => ({ at, window: null }));
  /** @param {any} at @param {UsageWindow|null} window */
  const add = (at, window) => { resets.push({ at, window }); };

  // Each threshold is the one that applies to this account (its own
  // `switchThreshold` where it sets one), as the gate reads it: an account held
  // at a threshold below the fleet's is held to that window's reset too.
  if (q.unified5h != null && q.unified5h >= accountManager.thresholdFor('unified5h', account)) {
    add(q.unified5hReset, 'five_hour');
  }

  // The weekly gate, asked of `_governingWeekly` so the question is
  // `_isNearQuota`'s verbatim, then resolved to a time by the buckets that gate
  // is a maximum over: the one metering this model's family, the shared one its
  // spend also meters into, and — for a family with no dedicated bucket — the
  // scoped bucket upstream reports for it. EVERY bucket at or over the threshold
  // contributes, because the account only frees when the LAST of them rolls.
  // `modelRoutingLine` derives its recovery time by the same rule, for the same
  // reason: naming the family reset beside a block the shared weekly produced
  // tells the operator a week-long wait clears tomorrow.
  const bucket = accountManager._weeklyBucketFor(model);
  const weeklyThreshold = accountManager.thresholdFor(bucket, account);
  const weekly = accountManager._governingWeekly(account, model);
  if (weekly != null && weekly >= weeklyThreshold) {
    if (q[bucket] != null && q[bucket] >= weeklyThreshold) add(q[`${bucket}Reset`], 'seven_day');
    if (bucket !== 'unified7d' && q.unified7d != null && q.unified7d >= weeklyThreshold) {
      add(q.unified7dReset, 'seven_day');
    }
    const scoped = bucket === 'unified7d' ? accountManager._scopedWeekly(account, model) : null;
    if (scoped?.utilization != null && scoped.utilization >= weeklyThreshold) add(scoped.resetAt, 'seven_day');
  }

  // A third-party backend's own plan windows hold it the same way. Its 5-hour
  // and weekly windows are the usage windows the refusal can name; a monthly
  // one has no claim of its own, so it names none.
  for (const w of backendWindowsOver(q, key => accountManager.thresholdFor(key, account))) {
    add(w.resetAt, BACKEND_USAGE_WINDOW[w.bucket] ?? null);
  }

  // `resetsAt` is the tokens/requests clock (it is set from those headers), so
  // it answers for those two gates and only while one of them binds. An API-key
  // account throttled for a minute with most of its tokens left is not held
  // until its next refill.
  const tokens = q.tokensLimit != null && q.tokensRemaining != null
    ? 1 - q.tokensRemaining / q.tokensLimit : null;
  const requests = q.requestsLimit != null && q.requestsRemaining != null
    ? 1 - q.requestsRemaining / q.requestsLimit : null;
  if ((tokens != null && tokens >= accountManager.thresholdFor('tokens', account))
      || (requests != null && requests >= accountManager.thresholdFor('requests', account))) {
    add(q.resetsAt, null);
  }

  // A usage cap (`accounts[].maxUsage`) holds the account out as a threshold
  // does, and can bind below every threshold: each window at its cap names its
  // reset, since the account frees only when the last of them rolls. A cap of
  // 0 never lifts, so it names none. The block is still that window's, so it
  // carries the window.
  /** @param {string} key @param {unknown} used */
  const capped = (key, used) => {
    const cap = accountManager.capFor(key, account);
    return cap != null && cap > 0 && typeof used === 'number' && used >= cap;
  };
  if (capped('unified5h', q.unified5h)) add(q.unified5hReset, 'five_hour');
  if (capped('unified7d', q.unified7d)) add(q.unified7dReset, 'seven_day');
  if (bucket !== 'unified7d' && capped(bucket, q[bucket])) add(q[`${bucket}Reset`], 'seven_day');
  const liftingCap = (/** @type {string} */ key) => {
    const cap = accountManager.capFor(key, account);
    return cap != null && cap > 0 ? cap : null;
  };
  for (const w of backendWindowsOver(q, liftingCap)) add(w.resetAt, BACKEND_USAGE_WINDOW[w.bucket] ?? null);

  return resets;
}

// What a block with no clock is worth: the interval the synthetic 429 always
// fell back to, short enough that a transient fault is retried promptly.
const UNTIMED_RETRY_AFTER_SECONDS = 60;

// How much later than a usage window's reset another block on the same account
// may lift and still leave the window as the reason the account is held.
//
// A quota rejection arms a 429 hold on the account as well as recording the
// spent window, and when the window resets within the hour the hold is
// upstream's own `retry-after` for that reset: counted from when the response
// arrived, in whole seconds, against a reset stated in whole epoch seconds. So
// the hold can lift a second or two AFTER the window it was armed for.
// Read strictly, that pause would be the latest block, the refusal would name
// no window, and a host waiting on the usage limit would never be told when it
// ends. Two minutes covers the rounding and the latency with room to spare,
// and is far short of any block that holds the account for a reason of its own.
const WINDOW_RESET_SLACK_MS = 120_000;

/**
 * How long before this request is worth sending again: the seconds that become
 * the synthetic 429's `retry-after`, which Claude Code obeys to the letter.
 *
 * It used to read three fields per account, and on a fleet of subscriptions all
 * three are routinely null — `quota.resetsAt` is set from the tokens/requests
 * headers an API key returns, and a subscription is metered by the unified
 * windows instead. So an account sitting at `unified7d` 1.00 with three days to
 * go looked like an account that knew nothing, every account did, and the
 * function fell through to its 60s default. The client honoured that default
 * forever: one silent retry a minute, a spinner, and no error ever reaching the
 * operator.
 *
 * Two rules keep the number honest.
 *
 * A window may only speak for a block it is imposing (`blockingResets`). A
 * 5-hour bucket at 12% that happens to refresh in four minutes is not why the
 * request was refused, and letting it answer would put the client back in the
 * one-minute loop wearing a different number.
 *
 * An account is blocked until the LAST of its blocks clears, so its own clocks
 * are taken at their maximum, while the fleet recovers when the FIRST account
 * does, so accounts are taken at their minimum. Mixing those up is how this
 * failure survives a half-fix: a spent subscription is usually throttled as
 * well, for the hour the 429 path clamps a relayed `retry-after` to, and reading
 * the sooner of the two would advertise an hour on a window with three days left
 * on it.
 *
 * A candidate that is out of this request with NO clock still bounds the wait,
 * at the old 60s default. Plenty of refusals carry no timestamp: an account this
 * very request already tried and lost to a socket error, an upstream `rejected`
 * verdict, an `exhausted` status, an operator cap, an advisor's spent bucket.
 * Such an account may well serve the next attempt, so letting it contribute
 * nothing hands the answer to whichever neighbour does have a clock — one
 * account spent for three days beside a healthy one that just dropped a
 * connection told the client to come back in three days, where it used to say a
 * minute. Only accounts that will not come back on their own are left out: the
 * disabled, the cordoned, and those in an error state waiting on a re-login.
 * (An entitlement quarantine always has a clock, so it answers with that.) With
 * nobody left to ask, the answer is still 60s.
 *
 * Deliberately uncapped: the truthful value is the whole point, and a ceiling
 * would rebuild the silent loop at whatever interval the ceiling was. Nothing
 * downstream sleeps on it unbounded — the hold path clamps its own poll to 60s
 * and the inline retry only fires under INLINE_RETRY_AFTER_MAX_SECONDS, both of
 * which a multi-day value simply steps past. Exported for tests.
 *
 * @param {import('./account-manager.js').AccountManager} accountManager
 * @param {Record<string, any>[]} candidates
 * @param {string|null|undefined} [model]
 * @returns {number}
 */
export function computeRetryAfter(accountManager, candidates, model = null) {
  return retryWait(accountManager, candidates, model).seconds;
}

/**
 * The wait `computeRetryAfter` answers with, and the real reset clock behind
 * it. `seconds` is that answer. `resetAt` is the absolute epoch ms at which the
 * soonest account's own timed block lapses, or null when that soonest wait is
 * the untimed fallback (or there was no candidate to ask). Both come from one
 * loop, so the seconds and the clock always name the same account.
 *
 * `window` is the usage window that block is, when it is one: the window of
 * the account's latest-lifting window block, provided nothing else on that
 * account outlasts it by more than WINDOW_RESET_SLACK_MS. Otherwise null — a
 * pool held by a 429 pause, an entitlement denial or any other hold is not at
 * a usage limit, even when a window is spent behind it.
 *
 * @param {import('./account-manager.js').AccountManager} accountManager
 * @param {Record<string, any>[]} candidates
 * @param {string|null|undefined} [model]
 * @param {string|null|undefined} [advisorModel]
 * @param {Map<object, number>} [familyResets]
 * @returns {{ seconds: number, resetAt: number | null, window: UsageWindow | null, quota: boolean }}
 */
export function retryWait(accountManager, candidates, model = null, advisorModel = null, familyResets = undefined) {
  const now = Date.now();
  let quota = false;
  let soonest = Infinity;
  let soonestResetAt = null;
  /** @type {UsageWindow | null} */
  let soonestWindow = null;
  for (const acct of candidates) {
    if (acct.disabled || acct.cordoned || acct.status === 'error') continue;
    if ((accountManager.modelDenial(acct, model)?.until ?? 0) > now) continue;
    let blockedFor = Math.max(0, (familyResets?.get(acct) ?? 0) - now);
    // The latest-lifting block that is a usage window, and which window.
    let windowFor = 0;
    /** @type {UsageWindow | null} */
    let window = null;
    for (const reset of blockingResets(accountManager, acct, model, advisorModel)) {
      const ms = new Date(reset.at).getTime() - now;
      // Skips what will not parse (NaN fails the comparison) and what has
      // already lapsed: a hold that expired is not a hold.
      if (!(ms > 0)) continue;
      if (ms > blockedFor) blockedFor = ms;
      if (reset.window && ms > windowFor) { windowFor = ms; window = reset.window; }
    }
    const quotaWait = blockedFor;
    for (const until of [acct.entitlementDeniedUntil, acct.routingFailedUntil, acct.credentialRejectedUntil, acct.billingRejectedUntil]) {
      if (until > now) blockedFor = Math.max(blockedFor, until - now);
    }
    // No live clock means blocked by something untimed, which is worth a retry
    // at the default interval rather than being silent in the minimum.
    const timed = blockedFor > 0;
    if (!timed) blockedFor = UNTIMED_RETRY_AFTER_SECONDS * 1000;
    if (blockedFor < soonest) {
      soonest = blockedFor;
      quota = timed && quotaWait === blockedFor;
      soonestResetAt = timed ? now + blockedFor : null;
      soonestWindow = timed && window && blockedFor - windowFor <= WINDOW_RESET_SLACK_MS ? window : null;
    }
  }
  if (soonest === Infinity) return { seconds: UNTIMED_RETRY_AFTER_SECONDS, resetAt: null, window: null, quota: false };
  return { seconds: Math.max(1, Math.ceil(soonest / 1000)), resetAt: soonestResetAt, window: soonestWindow, quota };
}
