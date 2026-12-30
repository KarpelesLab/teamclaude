// Codex rate-limit reset credits.
//
// OpenAI occasionally grants a ChatGPT subscription a free "rate limit reset
// credit": redeeming one clears the account's spent rate-limit windows ahead of
// their own reset. Codex's own client offers it only as a manual action, so a
// pooled account that runs dry sits out the rest of its week with an unspent
// credit in hand — which is the whole reason this file exists.
//
// Same private ChatGPT backend as codex-usage.js, and the same isolation
// discipline: an account's credential is sent to the provider that issued it
// and nowhere else, so — like that file — nothing here knows an Anthropic path.
//
// The routes are not part of the public OpenAI API and are documented nowhere.
// Three facts about the wire format, all established against a live account,
// shape everything below.
//
// First, the COUNT is already in `/wham/usage`: that payload carries
// `rate_limit_reset_credits: { available_count, applicable_available_count }`
// at the top level, so reporting "this account holds a credit" costs no request
// of its own — the quota probe has already made it. That one field is parsed
// next to the rest of that payload, in codex-usage.js, rather than here: it
// belongs to the reading, and importing it back would put a cycle between two
// files that otherwise depend one way.
//
// Second, the detail rows (`GET /wham/rate-limit-reset-credits`) state
// `granted_at` / `expires_at` as ISO-8601 STRINGS. The Rust app-server layer
// states the same fields as epoch seconds; this is the HTTP layer, which does
// not, so the two must not be parsed the same way.
//
// Third — and this is the one that bites — the consume endpoint answers HTTP
// 200 on failure just as readily as on success, and puts its verdict in a
// `code` field (`reset`, `nothing_to_reset`, `no_credit`, `already_redeemed`).
// Classifying on the status code would read "you hold no credits" as a
// redemption that worked, and a redemption that worked is not recoverable.

import { randomUUID } from 'node:crypto';

import { fetchCodexUsage } from './codex-usage.js';
import {
  autoRedeemArmed,
  autoRedeemStanding,
  byExhaustion,
  dailyCapVerdict,
  minDaysReason,
  recentRedemptions,
  redeemPolicyFrom,
  redeemedLast24h,
  resetCohort,
  shareCapVerdict,
} from './codex-reset-policy.js';
import { providerOf } from './provider.js';
import { safeLine } from './safe-text.js';
import { rememberResetReading, resetRetryAt } from './reset-readings.js';
import { proxyFetch } from './upstream-fetch.js';

export const CODEX_RESET_CREDITS_URL = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits';
export const CODEX_RESET_CREDITS_CONSUME_URL = `${CODEX_RESET_CREDITS_URL}/consume`;

/** How close to expiry a credit must be for "use it or lose it" to override a pool that still has headroom. */
export const CREDIT_EXPIRY_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

// How long a fetched list of credit rows is trusted. Expiry dates move at the
// pace of a monthly grant, so re-reading them per refusal would be all cost:
// this is the only thing bounding how often a hot refusal loop touches the
// detail endpoint before the policy has even had a chance to say no.
const DETAIL_TTL_MS = 6 * 60 * 60 * 1000;

// After an attempt that spent nothing (upstream declined, or the request never
// got that far), how long before this account may try again. An attempt whose
// verdict we never read holds the whole fleet for the same span — see redeemGrant.
const RETRY_COOLDOWN_MS = 30 * 60 * 1000;

// After an attempt that DID spend a credit — on the account that spent it and
// on the fleet alike. Longer, and deliberately so: if the weekly window still
// reads exhausted afterwards — a reset that only covered the session window, a
// usage read that failed or had not caught up — the next refusal must not reach
// for a second credit to fix what the first one apparently did not. And the
// account that redeemed is not the only one that must not: the refusal behind
// it walks the whole pool, and a sibling holding a credit is just as able to
// spend one.
const SUCCESS_COOLDOWN_MS = 6 * 60 * 60 * 1000;

// What a refresh that outlived the attempt's budget resolves with. A sentinel
// rather than a value, because every real outcome of a refresh — including a
// failure — is a value the race could otherwise be confused for.
const BUDGET_LAPSED = Symbol('redeem budget lapsed');

/**
 * How long the whole redemption may take — the token refresh, the detail read
 * and the consume TOGETHER, not each.
 *
 * A redemption runs inline, with the refused request waiting on it, and a Codex
 * client gives the response head a fixed 60s before abandoning the attempt and
 * retrying the whole request. That retry is the entire point: it is the request
 * the reset exists to let through, on the account whose windows were just
 * cleared. So the decision gets a sixth of the head budget and the ~50s left
 * over belong to the retry — a redemption that wins the argument but eats the
 * time the retried request needed has helped nobody.
 */
export const REDEEM_BUDGET_MS = 10_000;

/**
 * How long a redemption asked for by hand may take, end to end. No Codex client
 * is waiting on this one, only the dashboard's POST, so it gets more room than
 * REDEEM_BUDGET_MS — but stays under the 30s a linked instance's relay waits,
 * so a dashboard acting on another machine reads the answer rather than a
 * relay timeout over a redemption that may have gone through.
 */
export const MANUAL_REDEEM_BUDGET_MS = 20_000;

// How often one account's unchanged "skipped — <reason>" line is repeated. A
// dry pool refuses every request that arrives, and the policy's answer for an
// account holds for hours, so without this the activity log would be the same
// line once per refused request.
const SKIP_LOG_INTERVAL_MS = 10 * 60 * 1000;

// Utilization at which the weekly window counts as genuinely spent. Exactly 1,
// not the rotation threshold: rotating away from an account at 98% costs
// nothing, while a credit is scarce and unrecoverable, so the bar for spending
// one is the window actually being over.
const WEEKLY_SPENT = 1;

/** @param {Record<string, any>} account */
function codexHeaders(account) {
  return {
    Authorization: `Bearer ${account.credential}`,
    'ChatGPT-Account-Id': account.accountId,
    Accept: 'application/json',
  };
}

/**
 * One detail row, or null when it names no credit we could ever redeem.
 *
 * @param {any} raw
 */
function creditRow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) return null;
  const expires = raw.expires_at == null ? NaN : Date.parse(raw.expires_at);
  return {
    id: safeLine(id, 128),
    // `available` | `redeeming` | `redeemed`.
    status: typeof raw.status === 'string' ? raw.status : null,
    // A hard gate on redemption, checked alongside `status` — but `!== false`,
    // so a payload that predates the field degrades to usable. Reading an
    // absent field as "your plan cannot spend this" would switch the whole
    // feature off silently, which is the one failure mode nobody would notice.
    supportedByPlan: raw.is_supported_by_plan !== false,
    // ISO-8601 at this layer (epoch seconds one layer down, in the Rust
    // app-server). Null means the credit does not expire.
    expiresAt: Number.isFinite(expires) ? expires : null,
    title: typeof raw.title === 'string' ? safeLine(raw.title, 64) : null,
  };
}

/** @typedef {{id: string, status: string|null, supportedByPlan: boolean, expiresAt: number|null, title: string|null}} ResetCredit */

/**
 * The account's credit rows, with the expiry dates the policy reasons about.
 *
 * @param {Record<string, any>|null|undefined} account
 * @param {{ fetchImpl?: Function, timeoutMs?: number, url?: string }} [opts]
 */
export async function fetchResetCreditDetails(account, { fetchImpl = proxyFetch, timeoutMs = 10_000, url = CODEX_RESET_CREDITS_URL } = {}) {
  if (!account?.credential || !account?.accountId) return { error: 'missing Codex account identity' };
  try {
    const res = await fetchImpl(url, {
      headers: codexHeaders(account),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { error: `HTTP ${res.status}`, status: res.status, retryAt: resetRetryAt(res) };
    const data = await res.json();
    /** @type {ResetCredit[]} */
    const credits = Array.isArray(data?.credits)
      ? data.credits.flatMap((/** @type {any} */ row) => creditRow(row) ?? [])
      : [];
    const stated = Number(data?.available_count);
    return {
      credits,
      // Upstream's own count when it states one, else what the rows show. This
      // is the account's HOLDINGS, not the redeemable set — see the split in
      // redeemableCredit.
      availableCount: Number.isFinite(stated) ? stated : credits.filter(c => c.status === 'available').length,
    };
  } catch (/** @type {any} */ err) {
    return { error: err?.message || String(err), status: null };
  }
}

/**
 * Spend one credit. The single irreversible call in this file.
 *
 * `redeemRequestId` is an idempotency key: replaying the same one after a
 * failure that may or may not have reached upstream answers `already_redeemed`
 * rather than spending a second credit, so a caller that cannot tell what
 * happened must reuse its key rather than mint a fresh one.
 *
 * `creditId` is optional — omitted, the backend picks the next available credit
 * itself.
 *
 * @param {Record<string, any>|null|undefined} account
 * @param {{ creditId?: string|null, redeemRequestId: string }} attempt
 * @param {{ fetchImpl?: Function, timeoutMs?: number, url?: string }} [opts]
 */
export async function consumeResetCredit(account, { creditId = null, redeemRequestId }, { fetchImpl = proxyFetch, timeoutMs = 20_000, url = CODEX_RESET_CREDITS_CONSUME_URL } = {}) {
  if (!account?.credential || !account?.accountId) return { error: 'missing Codex account identity' };
  if (!redeemRequestId) return { error: 'missing redeem request id' };
  // `credit_id` is written only when the caller named one, so the shape is
  // declared rather than inferred from the seed.
  /** @type {{redeem_request_id: string, credit_id?: string}} */
  const payload = { redeem_request_id: redeemRequestId };
  if (creditId) payload.credit_id = creditId;
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { ...codexHeaders(account), 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    // A declined redemption comes back 200 with its reason in `code`, so the
    // verdict is read from the BODY and a non-2xx means only that no verdict
    // was reached. Reversing those two would report "no_credit" as a success.
    if (!res.ok) return { error: `HTTP ${res.status}`, status: res.status };
    const data = await res.json();
    const windows = Number(data?.windows_reset);
    return {
      code: typeof data?.code === 'string' ? safeLine(data.code, 64) : null,
      windowsReset: Number.isFinite(windows) ? windows : 0,
      credit: creditRow(data?.credit),
    };
  } catch (/** @type {any} */ err) {
    return { error: err?.message || String(err), status: null };
  }
}

/**
 * Is this account's weekly window actually spent?
 *
 * Read from the parsed quota rather than from the flat `x-codex-*-used-percent`
 * headers, because those state positions rather than durations: a spent 5-hour
 * window looks identical there. Keeping the two apart matters, because the
 * 5-hour one is explicitly NOT a trigger — it comes back on its own in hours,
 * while the weekly one is what leaves an account walled for days, and a "Full
 * reset" is far too scarce to burn on the short window.
 *
 * @param {Record<string, any>|null|undefined} account
 * @param {number} [now]
 */
export function weeklyExhausted(account, now = Date.now()) {
  const q = account?.quota;
  if (!q || q.unified7d == null) return false;
  // A reading whose window has already rolled over describes a week that is
  // over. Nothing sweeps it until the account is next considered, so trusting
  // it here would redeem a credit against last week's exhaustion.
  if (q.unified7dReset != null && q.unified7dReset <= now) return false;
  return q.unified7d >= WEEKLY_SPENT;
}

/**
 * The checks that need no network — shared by the policy and by the caller that
 * decides whether to fetch the detail rows at all, so the two cannot drift.
 *
 * `autoRedeemResets` is the FLEET switch (`config.autoRedeemResets`), and it is
 * the only thing that arms anything. It defaults to false here as well as in
 * the config: a caller that forgets to pass it redeems nothing, which is the
 * only safe direction for a decision that spends something unrecoverable.
 *
 * `minDaysToReset` is the floor on what a credit must buy
 * (`config.autoRedeemMinDaysToReset`, see codex-reset-policy.js): a Codex
 * reset restarts the 7-day timer, so a credit spent T days before the natural
 * reset is worth T/7 of a week. It defaults to 0 — off — for the same reason
 * the switch defaults to false: a caller that passes nothing gets exactly the
 * behaviour the fleet had before the knob existed.
 *
 * @param {{account: Record<string, any>, autoRedeemResets?: boolean, minDaysToReset?: number, now?: number}} args
 * @returns {{ok: boolean, reason: string}}
 */
export function redeemPreconditions({ account, autoRedeemResets = false, minDaysToReset = 0, now = Date.now() }) {
  if (!account) return { ok: false, reason: 'no account' };
  if (providerOf(account) !== 'codex') return { ok: false, reason: 'not a Codex account' };
  // Off unless the fleet switch says otherwise: the absent key is the common
  // case, and it means the operator has not armed this at all.
  if (autoRedeemResets !== true) return { ok: false, reason: 'auto-redeem is switched off' };
  // Negative-only override, and this polarity is easy to read backwards: an
  // account may say `false` to exempt itself, but an account saying `true`
  // arms NOTHING on its own — only the fleet switch above does. Written as
  // `=== false` so it reads the same on a raw config entry (absent =
  // undefined) as on a running account (absent = normalised to true).
  if (account.autoRedeemReset === false) return { ok: false, reason: 'auto-redeem is switched off for this account' };
  if (!weeklyExhausted(account, now)) return { ok: false, reason: 'weekly window is not exhausted' };
  // After the exhaustion check, not before: the floor is about what the credit
  // would BUY, and that question only arises once there is something to clear.
  const floor = minDaysReason(account, minDaysToReset, now);
  if (floor) return { ok: false, reason: floor };
  return { ok: true, reason: 'weekly window is exhausted' };
}

/**
 * Soonest to expire first, so "use it or lose it" spends the one that would be
 * lost. A credit that never expires sorts last, and two of those compare equal
 * rather than subtracting two infinities into NaN.
 *
 * @param {number|null} a
 * @param {number|null} b
 */
function byExpiry(a, b) {
  const left = a ?? Infinity;
  const right = b ?? Infinity;
  return left === right ? 0 : left - right;
}

/**
 * When each credit an account still holds expires, soonest first, as the
 * dashboard shows it: one entry per `available` row, `null` for a credit that
 * does not expire. Capped at the count's own two-digit ceiling (codex-usage.js).
 *
 * @param {ResetCredit[]} [credits]
 * @returns {Array<number|null>}
 */
export function heldCreditExpiries(credits = []) {
  return credits
    .filter(credit => credit?.status === 'available')
    .map(credit => credit.expiresAt)
    .sort(byExpiry)
    .slice(0, 99);
}

/** After a credit-row read that failed, how long before a probe tries again. */
export const CREDIT_DETAILS_RETRY_MS = RETRY_COOLDOWN_MS;

/**
 * Whether a usage read that just landed should be followed by a read of the
 * credit rows, to learn when the credits it counted expire.
 *
 * Only an account holding a credit, and only when the dates on hand were not
 * read against this count or are older than DETAIL_TTL_MS. A count that went up
 * is a new credit whose date we do not know yet; one that stayed put needs no
 * second read until the dates are worth checking again.
 *
 * @param {{available?: number, expiries?: unknown, expiriesFor?: number|null, expiriesAt?: number}|null|undefined} reading  `quota.resetCredits`
 * @param {number} [now]
 */
export function creditDetailsDue(reading, now = Date.now()) {
  if (!reading || !Number.isFinite(reading.available) || /** @type {number} */ (reading.available) <= 0) return false;
  if (!Array.isArray(reading.expiries) || !Number.isFinite(reading.expiriesAt)) return true;
  if (reading.expiriesFor !== reading.available) return true;
  return now - /** @type {number} */ (reading.expiriesAt) >= DETAIL_TTL_MS;
}

/**
 * The one credit out of a list worth spending, or null when the list names none.
 *
 * `is_supported_by_plan` is as hard a gate as `status`, so it is applied BEFORE
 * any expiry reasoning: a credit this plan cannot spend is not one we hold for
 * this purpose, and must not be what makes an expiring-credit decision look
 * justified.
 *
 * @param {ResetCredit[]} [credits]
 * @returns {ResetCredit|null}
 */
export function redeemableCredit(credits = []) {
  return credits
    .filter(credit => credit?.status === 'available' && credit.supportedByPlan !== false)
    .sort((a, b) => byExpiry(a.expiresAt, b.expiresAt))[0] ?? null;
}

/**
 * The accounts worth asking, best first, out of a set whose credit rows are in hand.
 *
 * The policy below answers "should THIS account spend one?". A pool-dry refusal
 * asks a different question first, because no account was chosen at all: which
 * of several spent accounts should be asked? That is a choice between
 * candidates rather than a verdict on one, so it lives here, stays pure, and
 * hands the caller a list the policy then rules on one at a time.
 *
 * Accounts holding nothing redeemable drop out; the rest are ordered by the
 * credit they would spend, soonest expiry first, so the credit that would be
 * lost anyway is the one offered up.
 *
 * @param {Array<{account: Record<string, any>, credits: ResetCredit[]}>} [candidates]
 * @returns {Array<{account: Record<string, any>, credit: ResetCredit}>}
 */
export function orderRedeemCandidates(candidates = []) {
  return candidates
    .flatMap(candidate => {
      const credit = redeemableCredit(candidate.credits);
      return credit ? [{ account: candidate.account, credit }] : [];
    })
    .sort((a, b) => byExpiry(a.credit.expiresAt, b.credit.expiresAt));
}

/**
 * Whether to spend one of this account's reset credits, and which one.
 *
 * Pure on purpose. This is the function that decides to consume something
 * scarce and irreversible, so every input is a value the caller has already
 * gathered and the whole decision table is exercised without a single request.
 *
 * Beyond the preconditions above, a redemption needs one of two justifications:
 *
 *  - the rest of the Codex pool is unavailable too, so the credit actually
 *    unblocks work rather than topping up an account rotation would have
 *    stepped past anyway; or
 *  - the credit is about to expire, in which case holding it costs more than
 *    spending it.
 *
 * @param {Object} args
 * @param {Record<string, any>} args.account
 * @param {boolean} [args.autoRedeemResets]  the fleet switch — see redeemPreconditions
 * @param {number} [args.minDaysToReset]  the credit-value floor — see redeemPreconditions
 * @param {Array<{name?: string, available: boolean}>} [args.pool]  the OTHER Codex accounts, with availability already resolved
 * @param {ResetCredit[]} [args.credits]  this account's detail rows
 * @param {number} [args.now]
 * @returns {{redeem: boolean, reason: string, creditId: string|null}}
 */
export function shouldRedeemReset({ account, autoRedeemResets = false, minDaysToReset = 0, pool = [], credits = [], now = Date.now() }) {
  const pre = redeemPreconditions({ account, autoRedeemResets, minDaysToReset, now });
  if (!pre.ok) return { redeem: false, reason: pre.reason, creditId: null };

  const credit = redeemableCredit(credits);
  if (!credit) return { redeem: false, reason: 'holds no redeemable credit', creditId: null };

  // No other Codex account left: `every` over an empty list is true, which is
  // the right answer for a single-account pool — that one account being out IS
  // the pool being dry.
  if (pool.every(other => !other.available)) {
    return { redeem: true, reason: 'every other Codex account is unavailable', creditId: credit.id };
  }

  if (credit.expiresAt != null && credit.expiresAt - now <= CREDIT_EXPIRY_WINDOW_MS) {
    const days = Math.max(0, Math.round((credit.expiresAt - now) / (24 * 60 * 60 * 1000)));
    return { redeem: true, reason: `credit expires in ~${days}d and this weekly is spent`, creditId: credit.id };
  }

  return { redeem: false, reason: 'another Codex account can still serve', creditId: null };
}

/**
 * What every path through `maybeRedeemForPool` answers with. `redeemed` is the
 * only field a caller must read: the rest describe the decision for a log line.
 *
 * `uncertain` is set only when a consume was sent and its verdict never read:
 * the credit may or may not have been spent.
 *
 * @typedef {{redeemed: boolean, reason: string, code?: string|null, windowsReset?: number, uncertain?: boolean}} RedeemResult
 */

/**
 * The per-account transient state the redeemer keeps. `credits` is null when
 * nothing is cached — distinct from an empty list, which is a fetched "this
 * account holds none".
 *
 * @typedef {{cooldownUntil: number, credits: ResetCredit[]|null, creditsAt: number, redeemRequestId: string|null, requestIds: Map<string, string>, cohorts: Map<string, number|null>, skipReason: string|null, skipLoggedAt: number}} RedeemState
 */

/**
 * Turns the policy above into the one action it authorises.
 *
 * Everything with a side effect lives here: the token refresh, the two HTTP
 * calls, the cooldowns, and the re-read that puts a reset account back into
 * rotation.
 *
 * The way in is `maybeRedeemForPool(accounts)`: selection refused a request
 * before choosing anyone, because every Codex account it could have used is out
 * of quota. That refusal states the policy's own precondition — the pool is dry
 * — rather than inferring it from a rejection, and on a fully spent pool it is
 * the only thing that happens at all: no account is chosen, so nothing is sent
 * upstream and nothing comes back 429.
 *
 * It runs with a client waiting, and it must be safe under a burst: a spent
 * weekly window refuses every request in flight at once, and each of those
 * refusals arrives here asking the same question. Concurrent callers therefore
 * join one attempt rather than starting their own.
 *
 * Joining only answers the refusals that arrive together, though; they also
 * arrive one after another. What bounds those is a fleet-wide hold, armed the
 * moment an attempt has spent a credit — or may have — and read before the next
 * attempt reads anything at all. It is deliberately not the per-account
 * cooldown: an attempt walks the whole pool, so an account that has never
 * touched the endpoint is just as able to spend the second credit as the one
 * that did.
 *
 * That waiting client is also what sets the time budget. The budget is ONE
 * deadline for the whole attempt (REDEEM_BUDGET_MS above), not a timeout per
 * call: what the waiting client can spare is a property of the attempt, so each
 * call gets whatever is left of it and never more, and a step that finds
 * nothing left does not run at all. Per-call timeouts would let a refresh, a
 * read and a POST each spend the full allowance and hand the client a hold
 * three times longer than anyone agreed to.
 *
 * The common path is one POST — the preconditions cost nothing and the rows are
 * cached — and every path that ends without a redemption, the exhausted budget
 * included, arms a cooldown and falls through to the ordinary refusal.
 */
export class ResetCreditRedeemer {
  /**
   * @param {any} accountManager
   * @param {{config?: Record<string, any>|null, detailsFn?: Function, consumeFn?: Function, usageFn?: Function, now?: () => number, log?: Function, timeoutMs?: number, manualTimeoutMs?: number, detailTtlMs?: number}} [opts]
   */
  constructor(accountManager, {
    // The SHARED config object, not a snapshot of one field: `autoRedeemResets`
    // is read off it per refusal, so a TUI toggle or a reload binds on the next
    // refused request rather than at the next restart — and an operator who
    // switches this off is doing so precisely because they want it off now.
    config = null,
    detailsFn = fetchResetCreditDetails,
    consumeFn = consumeResetCredit,
    usageFn = fetchCodexUsage,
    now = Date.now,
    log = console.log,
    // The TOTAL budget for one attempt, not a per-call timeout.
    timeoutMs = REDEEM_BUDGET_MS,
    manualTimeoutMs = MANUAL_REDEEM_BUDGET_MS,
    detailTtlMs = DETAIL_TTL_MS,
  } = {}) {
    this.am = accountManager;
    this.config = config;
    this.detailsFn = detailsFn;
    this.consumeFn = consumeFn;
    this.usageFn = usageFn;
    this.now = now;
    this.log = log;
    this.timeoutMs = timeoutMs;
    this.manualTimeoutMs = manualTimeoutMs;
    this.detailTtlMs = detailTtlMs;
    // Keyed by the account OBJECT, not its index or name: indices are renumbered
    // when an account is removed and names are not unique, while this state
    // (cooldown, cached rows, an unfinished attempt's idempotency key) is
    // meaningless for any account but the exact one it was learned for. It is
    // also purely transient, so it deliberately never reaches the persisted
    // quota state or the status payload.
    /** @type {WeakMap<object, RedeemState>} */
    this.state = new WeakMap();
    // The attempt concurrent refusals join. Fleet-scoped rather than
    // per-account, because the refusal it answers is: every Codex account is
    // out, and only one of them should spend anything about it.
    /** @type {Promise<RedeemResult>|null} */
    this.inFlight = null;
    // A reset asked for by hand, kept apart from the one above so that a
    // refusal never JOINS it: a manual attempt runs to its own longer budget,
    // and a waiting client joined to it would be held past REDEEM_BUDGET_MS.
    // Set by redeemNow (the dashboard) and by reset-actions (the TUI resets
    // panel) across their fresh read and consume. The automatic path and both
    // manual ones refuse while another is in flight.
    this.manualInFlight = false;
    /** @type {number|null} */
    this.fleetHoldStartedAt = null;
    // The hold a per-account cooldown cannot express. Two outcomes are facts
    // about the FLEET rather than about the account they happened on:
    //
    //  - a redemption that worked. What otherwise stops the next refusal
    //    spending a sibling's credit is this account reading available again —
    //    and that is a re-read, which can fail or find upstream not yet caught
    //    up with its own reset. The hold must not depend on it having landed.
    //  - a consume whose verdict we never read. This endpoint states a refusal
    //    as a 200 with a `code`, so an error is never upstream saying no — only
    //    "we do not know", over a POST that may well have spent the credit.
    //
    // Armed in redeemGrant, read at the top of _attempt before anything is
    // fetched, and it stops the walk mid-pool.
    this.fleetCooldownUntil = 0;
    // Every redemption that landed in the last week, newest last, for the
    // per-day and cohort caps (codex-reset-policy.js) and the status payload's
    // `redeemedLast24h`. Appended in redeemGrant, so it holds the redemptions
    // made by hand (the TUI resets panel, the dashboard) as well as the automatic ones.
    // Transient like the rest: a restart forgets it, and the caps then count
    // from nothing, so a restarted fleet may spend up to a full allowance
    // again. docs/accounts.md says so.
    /** @type {import('./codex-reset-policy.js').RedeemRecord[]} */
    this.ledger = [];
  }

  /** The strategy knobs as the shared config states them right now. */
  _policy() {
    return redeemPolicyFrom(this.config);
  }

  /** The fleet switch as the shared config states it right now. */
  _armed() {
    return this.config?.autoRedeemResets === true;
  }

  /**
   * The accounts the automatic policy may spend on: what a reset cohort is
   * counted over. Three kinds are left out, which a refusal never offers the
   * walk (server.js) and which last until the operator acts: a disabled
   * account, a cordoned one, and one in `status: 'error'` (a refused refresh
   * token or credential, until it signs in again).
   * Counted, they would size the cohort above the part of it that can move,
   * and let all of that part move under a cap meant to hold some of it back.
   * A capped account (maxUsage, maxSpend) is not offered either, but it stays
   * counted: its cap is read off its usage, which changes within the week.
   * Read off the manager each time, so a change since the last refusal is
   * counted as it stands now.
   */
  _members() {
    const armed = this._armed();
    return (this.am.accounts || []).filter((/** @type {Record<string, any>} */ a) =>
      autoRedeemArmed(a, armed) && !a.disabled && !a.cordoned && a.status !== 'error');
  }

  /**
   * One line per skipped account, throttled per account and per reason: a
   * dry pool refuses every request that arrives, and a policy "no" that holds
   * for hours would otherwise be restated on each of them.
   *
   * @param {Record<string, any>} account
   * @param {RedeemState} state
   * @param {string} reason
   * @param {number} now
   */
  _logSkip(account, state, reason, now) {
    if (state.skipReason === reason && now - state.skipLoggedAt < SKIP_LOG_INTERVAL_MS) return;
    state.skipReason = reason;
    state.skipLoggedAt = now;
    this.log(`[TeamClaude] Codex rate-limit reset on "${safeLine(account.name, 64)}" skipped — ${reason}`);
  }

  /**
   * The policy's view of one account for the status payload, or null for an
   * account the policy never looks at: every non-Codex row, and every row
   * while the fleet switch is off. With the switch off nothing is spent
   * automatically, so there is no standing to report, and a fleet that never
   * armed it gets the status screen it had before.
   *
   * @param {Record<string, any>} account
   * @returns {{armed: boolean, exemptReason: string|null, creditValueWeeks: number|null, daysToReset: number|null}|null}
   */
  describe(account) {
    if (!account || providerOf(account) !== 'codex' || !this._armed()) return null;
    return autoRedeemStanding({
      account, autoRedeemResets: this._armed(), policy: this._policy(),
      members: this._members(), ledger: this.ledger, now: this.now(),
    });
  }

  /** The fleet-level policy block of the status payload. */
  policyStatus() {
    return { ...this._policy(), redeemedLast24h: redeemedLast24h(this.ledger, this.now()) };
  }

  /** Record real detail reads, not the auto policy's six-hour cache hits.
   * @param {Record<string, any>} account
   * @param {{ timeoutMs?: number }} [opts]
   */
  async readDetails(account, opts = {}) {
    let read;
    try { read = await this.detailsFn(account, opts); } catch (/** @type {any} */ error) {
      read = { error: error?.message || String(error) };
    }
    rememberResetReading(account, 'codex', read, this.now());
    return read;
  }

  /**
   * @param {object} account
   * @returns {RedeemState}
   */
  _stateFor(account) {
    let state = this.state.get(account);
    if (!state) {
      state = { cooldownUntil: 0, credits: null, creditsAt: 0, redeemRequestId: null, requestIds: new Map(), cohorts: new Map(), skipReason: null, skipLoggedAt: 0 };
      this.state.set(account, state);
    }
    return state;
  }

  /**
   * Redeem a credit for ONE of `accounts`, chosen among them, if the policy
   * allows it.
   *
   * The caller is the refusal that selection produces when nothing can serve a
   * request, so `accounts` is the set it was refused for: Codex accounts a
   * cleared quota window would actually return to service. No upstream request
   * has been made — that is the whole point, the refusal happens before an
   * account is chosen — so the policy is asked one account at a time, and the
   * first yes ends it.
   *
   * @param {Record<string, any>[]} accounts
   * @returns {Promise<RedeemResult>}
   */
  async maybeRedeemForPool(accounts) {
    if (!accounts?.length) return { redeemed: false, reason: 'no candidate accounts' };
    // Refused at once rather than joined: see manualInFlight.
    if (this.manualInFlight) return { redeemed: false, reason: 'a reset asked for by hand is in progress' };
    // A pool-dry refusal is a FLEET state, so concurrent refusals are one
    // decision about the fleet rather than one per request. A per-account guard
    // alone would not do: two refusals could walk the same candidate list and
    // reach different accounts on it, and spend a credit on each.
    if (this.inFlight) return this.inFlight;
    const attempt = this._attempt(accounts).finally(() => { this.inFlight = null; });
    this.inFlight = attempt;
    return attempt;
  }

  /**
   * @param {Record<string, any>[]} accounts
   * @returns {Promise<RedeemResult>}
   */
  async _attempt(accounts) {
    const now = this.now();
    // Before a single row is read: an attempt that has just spent a credit, or
    // may have, speaks for the whole pool rather than for the account it
    // touched.
    if (now < this.fleetCooldownUntil) {
      return { redeemed: false, reason: 'the pool is cooling down after a recent redemption attempt' };
    }
    // ONE budget for the whole refusal, shared across every candidate: the
    // client is waiting on the refusal, not on an account, so a pool of three
    // must not hold it three times as long as a pool of one.
    const deadline = now + this.timeoutMs;
    const policy = this._policy();

    // Everything that costs nothing is asked before anything is fetched: the
    // preconditions, then the caps. A read costs a token refresh and a request
    // per account, and a cap that says no says it again on every refusal past
    // the cached rows, with the client waiting on each.
    /** @type {Record<string, any>[]} */
    const askable = [];
    let reason = 'no Codex account holds a credit worth spending';
    for (const account of accounts) {
      const why = this._precheck(account, this._stateFor(account), now);
      if (why) reason = why;
      else askable.push(account);
    }
    // The per-day cap is a fact about the fleet, so it is asked once and said
    // once, against the first account it stops. It counts automatic
    // redemptions only.
    const daily = dailyCapVerdict(this.ledger, policy.maxPerDay, now);
    if (!daily.ok && askable.length) {
      this._logSkip(askable[0], this._stateFor(askable[0]), /** @type {string} */ (daily.reason), now);
      return { redeemed: false, reason: /** @type {string} */ (daily.reason) };
    }
    const members = policy.maxShare < 1 ? this._members() : [];
    /** @type {Array<{account: Record<string, any>, credits: ResetCredit[]}>} */
    const holders = [];
    for (const account of askable) {
      const state = this._stateFor(account);
      const share = shareCapVerdict({ account, members, ledger: this.ledger, maxShare: policy.maxShare, now });
      if (!share.ok) {
        reason = /** @type {string} */ (share.reason);
        this._logSkip(account, state, reason, now);
        continue;
      }
      const ready = await this._ready(account, state, now, deadline);
      if (ready.credits) holders.push({ account, credits: ready.credits });
      else reason = ready.reason ?? reason;
    }

    // Ordered by the credit each would spend, soonest expiry first — which
    // credit is about to be lost is the only thing separating accounts that are
    // all equally out of quota. The rows travel beside the ordering rather than
    // through it: that step is a pure choice between candidates, and carrying a
    // reading it never looks at would only invite one of the two to go stale.
    const rows = new Map(holders.map(holder => [holder.account, holder.credits]));
    const ordered = orderRedeemCandidates(holders);
    // Under a share cap the cohort's slots go to the most exhausted first —
    // that is what the cap promises — so the walk is re-ranked on exhaustion
    // (byExhaustion, which settles every tie itself). Without a cap the
    // ordering is the one it always was.
    if (policy.maxShare < 1) ordered.sort((a, b) => byExhaustion(a.account, b.account));
    for (const { account } of ordered) {
      const state = this._stateFor(account);
      // An account the reads left in the error state (its refresh token was
      // refused, while the access token it still held read its rows) serves
      // nothing until it is signed in again, so a credit spent on it buys no
      // request, and under a share cap takes the slot of an account in service.
      if (account.status === 'error') {
        reason = 'went into the error state while its credits were read';
        this._logSkip(account, state, reason, now);
        continue;
      }
      // The share cap again, over the accounts as they stand now: a refresh
      // token upstream rejects during the reads above leaves its account in
      // the error state, and so out of the cohort the other accounts are
      // counted in (see _members), and the verdict asked before them can
      // allow a slot the cohort no longer has. Only while the fleet switch is
      // on: switched off during the reads, it leaves every account out of
      // _members(), and the cap would hold accounts back with its own reason
      // where _decide answers that the switch is off.
      if (policy.maxShare < 1 && this._armed()) {
        const share = shareCapVerdict({ account, members: this._members(), ledger: this.ledger, maxShare: policy.maxShare, now });
        if (!share.ok) {
          reason = /** @type {string} */ (share.reason);
          this._logSkip(account, state, reason, now);
          continue;
        }
      }
      const result = await this._decide(account, state, rows.get(account) || [], now, deadline);
      // A lost answer is returned as it came, `uncertain` and all: it armed
      // the fleet hold, so the walk would end here anyway.
      if (result.redeemed || result.uncertain) return result;
      reason = result.reason;
      // Two things end the walk rather than move it on to the next account: a
      // fleet hold, armed by an attempt that may have spent something — walking
      // on would answer a credit we cannot account for with a second one — and
      // a budget the waiting client has nothing left of to give.
      if (this.now() < this.fleetCooldownUntil || this._timeLeft(deadline) <= 0) break;
    }
    return { redeemed: false, reason };
  }

  /**
   * The checks that come before any decision and need nothing fetched, for
   * one account: why it is not a candidate at all, or null when it is one
   * whose credit rows are worth reading.
   *
   * @param {Record<string, any>} account
   * @param {RedeemState} state
   * @param {number} now
   * @returns {string|null}
   */
  _precheck(account, state, now) {
    const autoRedeemResets = this._armed();
    const { minDaysToReset } = this._policy();
    const pre = redeemPreconditions({ account, autoRedeemResets, minDaysToReset, now });
    if (!pre.ok) {
      // The floor is the one precondition that is a POLICY saying no to an
      // account that could otherwise redeem, so it is the one that is logged:
      // an operator who set it should be able to see it bite.
      if (minDaysReason(account, minDaysToReset, now) === pre.reason) this._logSkip(account, state, pre.reason, now);
      return pre.reason;
    }
    if (now < state.cooldownUntil) return 'cooling down after a recent attempt';

    // The HOLDINGS count the usage probe last saw — the same number the TUI and
    // the dashboard draw, and not the redeemable set: it knows nothing about
    // plan support. So it is only ever a negative gate. Zero holdings means zero
    // redeemable and stops us here for free; anything else decides nothing, and
    // the detail rows _ready reads are what the policy actually reads. An
    // ABSENT reading is likewise not "none": the probe is off by default, and
    // the detail fetch reports the count anyway.
    if (account.quota?.resetCredits?.available === 0) return 'holds no reset credits';
    return null;
  }

  /**
   * The credit rows that come before any decision, for an account _precheck
   * passed: the rows, or why they could not be had. An EMPTY row list is still
   * rows: the account holds nothing, and it is the policy below that says so
   * in its own words.
   *
   * @param {Record<string, any>} account
   * @param {RedeemState} state
   * @param {number} now
   * @param {number} deadline
   * @returns {Promise<{credits?: ResetCredit[], reason?: string}>}
   */
  async _ready(account, state, now, deadline) {
    const credits = await this._credits(account, state, now, deadline);
    if (credits.error) {
      state.cooldownUntil = now + RETRY_COOLDOWN_MS;
      return { reason: `could not read reset credits (${credits.error})` };
    }
    return { credits: credits.credits || [] };
  }

  /**
   * The policy, and the one action it authorises, for one account whose rows are
   * already in hand.
   *
   * @param {Record<string, any>} account
   * @param {RedeemState} state
   * @param {ResetCredit[]} credits
   * @param {number} now
   * @param {number} deadline
   * @returns {Promise<RedeemResult>}
   */
  async _decide(account, state, credits, now, deadline) {
    const autoRedeemResets = this._armed();
    const { minDaysToReset } = this._policy();
    // The policy asks whether the rest of the Codex pool can still serve, which
    // is exactly what rotation asks. Resolved through the manager so the two
    // answers cannot disagree — and it is also what stops a second credit being
    // spent moments after the first: an account the first redemption returned
    // to service makes every other account's answer "no".
    const pool = this.am.accounts
      .filter((/** @type {Record<string, any>} */ other) => other !== account && providerOf(other) === 'codex')
      .map((/** @type {Record<string, any>} */ other) => ({ name: other.name, available: this.am.unavailableReason(other) === null }));

    const verdict = shouldRedeemReset({ account, autoRedeemResets, minDaysToReset, pool, credits, now });
    // A policy "no" arms no cooldown: it turns on pool state that can change
    // within the minute, and the cached rows above already bound what asking
    // again costs.
    if (!verdict.redeem) return { redeemed: false, reason: verdict.reason };

    return this._consume(account, state, verdict, now, deadline);
  }

  /**
   * What is left of the attempt's budget, as the timeout for the next call.
   *
   * Zero or less means the client's share is gone: the caller makes no call and
   * declines, because a request started with nothing left cannot finish inside
   * the budget and would only push the hold past it.
   *
   * @param {number} deadline
   * @returns {number}
   */
  _timeLeft(deadline) {
    return deadline - this.now();
  }

  /**
   * Refresh the account's token, and never wait longer for it than the attempt
   * has left.
   *
   * `ensureTokenFresh` takes no timeout of its own and joins whatever refresh is
   * already running, so awaiting it plainly is unbounded — and reading the clock
   * afterwards can only report a deadline already missed, with every concurrent
   * refusal held for exactly as long. The only way to bound it is to race it.
   *
   * A refresh that lands late is not wrong, merely too late to act on: it
   * carries on in the background, and whatever asks next gets the token it
   * fetched. What must not happen is this attempt proceeding on it — an
   * irreversible call made for a client that has already stopped waiting is the
   * worst of both outcomes.
   *
   * @param {Record<string, any>} account
   * @param {number} deadline
   * @returns {Promise<{ok: boolean, error?: string}>}
   */
  async _freshToken(account, deadline) {
    const left = this._timeLeft(deadline);
    if (left <= 0) return { ok: false, error: 'ran out of the redeem budget before refreshing the token' };
    /** @type {any} */
    let timer = null;
    /** @type {Promise<any>} */
    const lapsed = new Promise(resolve => { timer = setTimeout(() => resolve(BUDGET_LAPSED), left); });
    try {
      // Wrapped so a synchronous throw arrives as a rejection like any other,
      // and settled both ways so losing the race cannot leave one unhandled.
      const refreshed = (async () => this.am.ensureTokenFresh(account.index))()
        .then(() => null, (/** @type {any} */ err) => err ?? new Error('token refresh failed'));
      const outcome = await Promise.race([refreshed, lapsed]);
      if (outcome === BUDGET_LAPSED) return { ok: false, error: 'ran out of the redeem budget refreshing the token' };
      // A refresh that failed is an answer, and the answer is no: the credential
      // in hand is the one upstream has already stopped accepting, and the next
      // call would spend the budget proving it.
      if (outcome) return { ok: false, error: `token refresh failed (${safeLine(outcome.message || String(outcome), 80)})` };
      return { ok: true };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The detail rows, from cache while they are fresh.
   *
   * @param {Record<string, any>} account
   * @param {RedeemState} state
   * @param {number} now
   * @param {number} deadline
   * @returns {Promise<{credits?: ResetCredit[], error?: string}>}
   */
  async _credits(account, state, now, deadline) {
    if (state.credits && now - state.creditsAt < this.detailTtlMs) return { credits: state.credits };
    // The refresh is inside the budget too, and it is the one step here with no
    // timeout of its own, so it is raced against the deadline rather than
    // trusted to come back inside it.
    const fresh = await this._freshToken(account, deadline);
    if (!fresh.ok) return { error: fresh.error };
    const timeoutMs = this._timeLeft(deadline);
    if (timeoutMs <= 0) return { error: 'ran out of the redeem budget before reading the credit rows' };
    const result = await this.readDetails(account, { timeoutMs });
    if (result?.error) return { error: result.error };
    const credits = result?.credits || [];
    state.credits = credits;
    state.creditsAt = now;
    // The same rows tell the dashboard when this account's credits expire.
    this.am.applyResetCreditDetails(account.index, credits);
    return { credits };
  }

  /**
   * @param {Record<string, any>} account
   * @param {RedeemState} state
   * @param {{redeem: boolean, reason: string, creditId: string|null}} verdict
   * @param {number} now
   * @param {number} deadline
   * @param {boolean} [manual] the operator asked for this one (redeemNow)
   * @returns {Promise<RedeemResult>}
   */
  async _consume(account, state, verdict, now, deadline, manual = false) {
    const name = safeLine(account.name, 64);
    // Raced against the deadline, not merely measured after the fact: the
    // budget exists to bound what the waiting client is held for, and a check
    // that runs once the refresh has returned can only report a promise already
    // broken. See _freshToken.
    const fresh = await this._freshToken(account, deadline);
    const timeoutMs = fresh.ok ? this._timeLeft(deadline) : 0;
    if (timeoutMs <= 0) {
      // Declined like any other attempt that spent nothing: a cooldown, so a
      // burst against a slow upstream cannot re-enter here per refusal, and
      // no idempotency key minted for a request never made. Per-account only —
      // nothing was sent, so the fleet has nothing to be careful of.
      const why = fresh.error || 'ran out of the redeem budget';
      state.cooldownUntil = now + RETRY_COOLDOWN_MS;
      this.log(`[TeamClaude] Codex rate-limit reset on "${name}" stopped before redeeming — ${why}`);
      return { redeemed: false, reason: why };
    }
    // Removed while the attempt read it: a credit spent there serves nothing.
    if (!this.am.accounts?.includes(account)) return { redeemed: false, reason: 'account is no longer listed' };

    return this.redeemGrant(account, verdict.creditId, { manual, deadline, reason: verdict.reason });
  }

  /**
   * Shared consume execution, after the caller has checked its policy or a
   * fresh manual detail read. Each chosen credit keeps its own unread key.
   *
   * @param {Record<string, any>} account
   * @param {string|null} creditId
   * @param {{ manual?: boolean, deadline?: number, reason?: string }} [opts]
   * @returns {Promise<RedeemResult>}
   */
  async redeemGrant(account, creditId, { manual = false, deadline = this.now() + this.timeoutMs, reason = 'manual redeem' } = {}) {
    if (manual && this.inFlight) return { redeemed: false, reason: 'an automatic reset is in progress' };
    const name = safeLine(account.name, 64);
    const state = this._stateFor(account);
    const now = this.now();
    const key = creditId ?? '';
    // Auto keeps its original logical-attempt key even if refreshed rows now
    // name another credit. Manual choices replay only their chosen credit.
    const redeemRequestId = (manual ? state.requestIds.get(key) : state.redeemRequestId || state.requestIds.get(key)) || randomUUID();
    if (!manual) state.redeemRequestId = redeemRequestId;
    state.requestIds.set(key, redeemRequestId);
    // Read BEFORE the POST: a reset that lands moves this account's natural
    // reset to a week from now, and the cohort the caps must charge is the one
    // it is leaving, not the one it arrives in. Kept with the key, because a
    // POST whose answer was lost may have landed: by the time the replay reads
    // `already_redeemed`, a quota refresh can have moved the reset already.
    if (!state.cohorts.has(redeemRequestId)) state.cohorts.set(redeemRequestId, resetCohort(account));
    this.log(`[TeamClaude] ${manual ? 'Manually redeeming' : 'Redeeming'} a free Codex rate-limit reset on "${name}" — ${reason}`);

    let result;
    try {
      result = await this.consumeFn(account, { creditId, redeemRequestId }, { timeoutMs: Math.max(1, this._timeLeft(deadline)) });
    } catch (/** @type {any} */ err) {
      result = { error: safeLine(err?.message || String(err), 120) };
    }
    const action = manual ? 'Manual Codex rate-limit reset' : 'Codex rate-limit reset';
    if (result?.error) {
      // No verdict over an irreversible POST: keep its key and hold the fleet.
      state.cooldownUntil = now + RETRY_COOLDOWN_MS;
      this._holdFleet(now + RETRY_COOLDOWN_MS);
      this.log(`[TeamClaude] ${action} failed on "${name}" — ${safeLine(result.error, 120)}; it may still have been spent, so the pool holds off`);
      return { redeemed: false, uncertain: true, reason: `redeem failed (${result.error}); it may still have been spent` };
    }

    for (const [pendingCredit, pendingId] of state.requestIds) {
      if (pendingId === redeemRequestId) state.requestIds.delete(pendingCredit);
    }
    if (state.redeemRequestId === redeemRequestId) state.redeemRequestId = null;
    const cohort = state.cohorts.get(redeemRequestId) ?? null;
    state.cohorts.delete(redeemRequestId);
    // Whatever upstream decided, the list we hold describes a moment before it.
    state.credits = null;

    // Our replay key answers for an earlier spend as well as a new one.
    if (result?.code === 'reset' || result?.code === 'already_redeemed') {
      state.cooldownUntil = now + SUCCESS_COOLDOWN_MS;
      this._holdFleet(now + SUCCESS_COOLDOWN_MS);
      // Pruned as it is appended, so the list is bounded by what a week can
      // hold rather than by the uptime of the process. A manual redemption is
      // recorded too: it moved an account out of its cohort like any other, so
      // the share cap counts it. The per-day cap does not (see dailyCapVerdict).
      this.ledger = [...recentRedemptions(this.ledger, now), { account, name, cohort, at: now, manual }];
      const windows = result.windowsReset || 0;
      this.log(`[TeamClaude] ${manual ? 'Manually redeemed' : 'Redeemed'} a free Codex rate-limit reset on "${name}" — ${windows} window(s) reset (${result.code})`);
      try { await this._refresh(account, name, deadline); } catch {
        this.log(`[TeamClaude] Could not re-read Codex quota for "${name}" after the reset — it will be re-learned from traffic`);
      }
      return { redeemed: true, reason, code: result.code, windowsReset: windows };
    }

    state.cooldownUntil = now + RETRY_COOLDOWN_MS;
    this.log(`[TeamClaude] ${action} declined on "${name}" — upstream said "${result?.code || 'nothing'}", no credit spent`);
    return { redeemed: false, reason: `upstream declined (${result?.code || 'no code'})`, code: result?.code ?? null };
  }

  /** @param {number} until */
  _holdFleet(until) {
    if (until >= this.fleetCooldownUntil) this.fleetHoldStartedAt = this.now();
    this.fleetCooldownUntil = Math.max(this.fleetCooldownUntil, until);
  }

  /**
   * Spend one of this account's credits because the operator asked to.
   *
   * The way in from the dashboard's "Reset usage" button. Everything the
   * automatic path weighs before spending — the fleet switch, the weekly window
   * being spent, the rest of the pool being dry, the cooldowns — is a guess at
   * what the operator would want, and here the operator has said. So none of
   * it applies, and what is left is what keeps the spend itself safe:
   *
   *  - one attempt at a time across the fleet, automatic or not, so a click
   *    during a pool-dry refusal cannot spend a second credit beside it (and a
   *    refusal during a click is turned away rather than held to its budget);
   *  - fresh credit rows rather than the cache, which can be hours old and name
   *    a credit already spent;
   *  - the same consume as the automatic path (_consume), so the idempotency
   *    key, the holds it arms and the quota re-read behave identically.
   *
   * Upstream still refuses a reset that would clear nothing (`nothing_to_reset`)
   * without spending the credit, so a click on an account with headroom costs
   * nothing.
   *
   * @param {Record<string, any>|null|undefined} account
   * @returns {Promise<RedeemResult>}
   */
  async redeemNow(account) {
    if (!account) return { redeemed: false, reason: 'no account' };
    if (providerOf(account) !== 'codex') return { redeemed: false, reason: 'not a Codex account' };
    // Refused rather than joined: the attempt in flight may be on another
    // account, and its answer is not an answer to this click.
    if (this.inFlight || this.manualInFlight) return { redeemed: false, reason: 'another reset attempt is in progress; try again in a moment' };
    this.manualInFlight = true;
    try {
      return await this._manual(account);
    } finally {
      this.manualInFlight = false;
    }
  }

  /**
   * @param {Record<string, any>} account
   * @returns {Promise<RedeemResult>}
   */
  async _manual(account) {
    const now = this.now();
    const deadline = now + this.manualTimeoutMs;
    const state = this._stateFor(account);
    state.credits = null;
    const read = await this._credits(account, state, now, deadline);
    if (read.error) return { redeemed: false, reason: `could not read reset credits (${read.error})` };
    const credit = redeemableCredit(read.credits);
    if (!credit) {
      // The count the dashboard drew said otherwise, or it would not have
      // offered the button: re-read it so the page stops offering one.
      await this._reread(account, deadline);
      return { redeemed: false, reason: 'holds no reset credit this plan can redeem', code: 'no_credit' };
    }
    const result = await this._consume(account, state, { redeem: true, reason: 'asked for from the dashboard', creditId: credit.id }, now, deadline, true);
    // A declined consume spent nothing, but the count it was offered on may
    // still be out of date; a successful one has already been re-read.
    if (!result.redeemed && result.code) await this._reread(account, deadline);
    return result;
  }

  /**
   * Re-read an account's quota, credit count included, within what is left of
   * the budget. Best effort: a failed read leaves the last reading in place.
   *
   * @param {Record<string, any>} account
   * @param {number} deadline
   */
  async _reread(account, deadline) {
    const timeoutMs = this._timeLeft(deadline);
    if (timeoutMs <= 0) return;
    const usage = await this.usageFn(account, { timeoutMs }).catch(() => null);
    if (usage && !usage.error) this.am.applyPlanUsageData(account.index, usage);
  }

  /**
   * Put the account back in service after a successful reset: drop the hold and
   * re-read its quota.
   *
   * Nothing here fabricates a reading. If the read fails, or upstream has not
   * caught up with its own reset yet, the account stays blocked by its stale
   * exhausted numbers until the all-unavailable revalidation probe sends it a
   * live request — which is the same path that recovers every other account
   * whose quota we cannot see.
   *
   * That fallback is also why this read is held to the same deadline, and
   * skipped outright once it has passed: the hold clears either way, and a
   * reading we did not take is a delay of one request, while a client that gave
   * up waiting is the retry this redemption was spent to enable.
   *
   * @param {Record<string, any>} account
   * @param {string} name
   * @param {number} deadline
   */
  async _refresh(account, name, deadline) {
    this.am.clearRateLimited(account.index);
    const timeoutMs = this._timeLeft(deadline);
    if (timeoutMs <= 0) {
      this.log(`[TeamClaude] Out of time to re-read Codex quota for "${name}" after the reset — it will be re-learned from traffic`);
      return;
    }
    const usage = await this.usageFn(account, { timeoutMs }).catch(() => null);
    if (!usage || usage.error) {
      this.log(`[TeamClaude] Could not re-read Codex quota for "${name}" after the reset — it will be re-learned from traffic`);
      return;
    }
    this.am.applyPlanUsageData(account.index, usage);
  }
}
