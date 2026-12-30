import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { refreshAccessToken, isTokenExpiringSoon, isTokenExpired, isRefreshRejection, formatMoney } from './oauth.js';
import { providerOf, DEFAULT_PROVIDER, isSubscriptionAccount, canServeProvider, loginCommandFor } from './provider.js';
import { refreshCodexToken } from './codex-auth.js';
import { refreshGrokToken } from './grok-auth.js';
import { parseCodexQuota, parseCodexPlanType, parseCodexActiveLimit } from './codex-quota.js';
import { sameIdentity, sameOrg, distinctAccounts } from './identity.js';
import { weeklyBucketForModel, familyLabel, modelGlobMatches, modelFamily, gatingUtilization, resolveMaxUsage, spendCapReached, resolveSwitchThreshold, sanitizeSwitchThreshold, WEEKLY_BUCKET_KEYS, backendWindowsOver, backendWindowFor } from './model.js';
import { SessionTracker } from './session-tracker.js';
import { SessionPins, MAX_SESSION_PINS } from './session-pins.js';
import { normalizeSessionAdvice, decideAdvice } from './session-advice.js';
import { CompactAsks } from './compact-before-switch.js';
import { buildQuotaSummary, quotaTier } from './quota-summary.js';
import { ROLLOVER_MIN_JUMP_MS, remapHeld, findHeld, dropHeld, newObservation } from './rollover.js';
import { decideBand, pressureOf, pressureRank, assertNever, WEEKLY_WINDOW_SECONDS } from './band-decision.js';
import { BurnRateLearner, ConcurrencyLearner, fiveHourHeadroomFraction, scoreCandidate } from './adaptive-distribution.js';
import { OutsideSpendTracker, OUTSIDE_SPEND_STATES, OUTSIDE_SPEND_SETTLE_MS, outsideSpendKey } from './outside-spend.js';
import { forecastWindow } from './forecast.js';
import { forecastFleetWithReason, fleetTimeline, BUSIER_LOAD_FACTOR } from './fleet-forecast.js';
import { QuotaSeries } from './quota-series.js';
import { safeLine } from './safe-text.js';
import { parseEndsAt } from './ends-at.js';
import { isRefused } from './account-refusal.js';
import { knownRefreshTokenExpiry, setRefreshTokenExpiry, withFamilyExpiry, expiryAfterReplacement } from './refresh-token-expiry.js';
import { isLongLived } from './long-lived.js';
import { parseRoutingUrl, describeRouting, routingToUrl, isRoutingFailure } from './account-routing.js';
import { isSelfProxy } from './upstream-proxy.js';
import { stripsAdvisorTool } from './tool-sanitize.js';
import { envVar } from './brand.js';
import { EventLog } from './event-log.js';
import { heldCreditExpiries, CREDIT_EXPIRY_WINDOW_MS } from './codex-reset-credits.js';
import { UsageHistory } from './usage-history.js';
import { RequestTraffic } from './request-traffic.js';
import { LONGEST_RESET_HOLD_MS } from './claude-resets.js';
import { accountCredit, cycleBounds, emptyCreditState, recordCreditUsage, rollCreditCycle, creditView, exportCreditState, restoreCreditState } from './api-credit.js';
/** @typedef {import('./session-tracker.js').Observation} Observation */
/** @typedef {import('./session-advice.js').SessionAdviceConfig} SessionAdviceConfig */

// Re-exported for callers that import these model helpers from here.
export { isFableModel, parseRequestModel, parseAdvisorModel } from './model.js';

/**
 * The `expiryRouting` config block as the router applies it. Enabling changes
 * which accounts selection considers, so only a literal `true` turns it on and
 * a hand-edited `"false"` reads as off. `tolerance` is not coerced, because an
 * explicit 0 is a meaningful setting that clamps to 1, the strictest band.
 * @param {unknown} cfg
 * @returns {{ enabled: boolean, tolerance: number, preempt: boolean, reclaimHours: number, reclaimAcrossOrganizations: boolean }}
 */
export function resolveExpiryRouting(cfg) {
  /** @type {Record<string, any>} */
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  return {
    enabled: c.enabled === true,
    tolerance: typeof c.tolerance === 'number' && Number.isFinite(c.tolerance)
      ? Math.max(1, c.tolerance)
      : 1.5,
    preempt: typeof c.preempt === 'boolean' ? c.preempt : true,
    // The reclaim window (see _reclaimDestination). Read on every selection,
    // so storing it is the whole of applying it. Anything but a positive
    // finite number of hours is off.
    reclaimHours: typeof c.reclaimHours === 'number' && Number.isFinite(c.reclaimHours) && c.reclaimHours > 0
      ? c.reclaimHours
      : 0,
    reclaimAcrossOrganizations: c.reclaimAcrossOrganizations === true,
  };
}

/**
 * Normalize the `distributeSessions` setting to a mode.
 *
 * The setting began as a boolean and stays one for the two behaviours it
 * already named, so every existing config keeps its meaning exactly:
 *   false / absent → 'off'      quota-driven rotation, one account at a time
 *   true           → 'even'     spread new sessions by active-session count
 *   'adaptive'     → 'adaptive' spend the least-remaining window down first,
 *                               tapering at the threshold and backing off when
 *                               the account is busy (see adaptive-distribution.js)
 *   'affinity'     → 'affinity' adaptive, plus: a 5-hour window about to reset
 *                               is spent first, the 5-hour window counts in the
 *                               scoring, and a pinned conversation moves only
 *                               when its account cannot serve it (see
 *                               _pickNearReset and _selectForSession)
 *   'drain'        → 'drain'    NOT a distribution: sessions are handled
 *                               exactly as under 'off' (one account at a
 *                               time, no pins honoured), but the account is
 *                               the one whose governing weekly resets soonest,
 *                               used until it runs out (see _selectDrainMode)
 *   'load'         → 'load'     spread new sessions by the requests each account
 *                               served in the last LOAD_WINDOW_MS, even keys as
 *                               tie-breaks (see SessionTracker.recentRequestsFor)
 * An unrecognised string is treated as 'even' rather than rejected: it is
 * plainly a request to distribute, and refusing to distribute at all would be
 * the worse reading of a typo. It is still said once, naming the value: an
 * operator who typed "adaptve" and got even mode should not have to discover
 * that from the status header.
 */
const EVEN_SPELLINGS = ['on', 'true', 'yes', '1', 'even'];
const warnedDistributeValues = new Set();

export function distributionMode(setting) {
  if (typeof setting === 'string') {
    const value = setting.trim().toLowerCase();
    if (value === 'adaptive') return 'adaptive';
    if (value === 'affinity') return 'affinity';
    if (value === 'drain') return 'drain';
    if (value === 'remaining') return 'remaining';
    if (value === 'load') return 'load';
    if (['off', 'false', 'no', '0'].includes(value)) return 'off';
    if (!EVEN_SPELLINGS.includes(value) && !warnedDistributeValues.has(value)) {
      warnedDistributeValues.add(value);
      console.warn(`[TeamClaude] distributeSessions: unrecognised value ${JSON.stringify(setting)}, distributing evenly (valid: true, false, "adaptive", "affinity", "drain", "load", "remaining")`);
    }
    return 'even';
  }
  if (!setting) return 'off';
  return 'even';
}

/**
 * Whether a mode spreads sessions across accounts. 'drain' is a truthy string
 * that is not a distribution: like 'off' it keeps every session on the one
 * account the cursor names, so every "is distribution on" question asks this
 * rather than testing the setting or comparing the mode with 'off'.
 * @param {string} mode  a value distributionMode returns
 * @returns {boolean}
 */
export function distributesSessions(mode) {
  return mode !== 'off' && mode !== 'drain';
}

// Drain mode buckets weekly resets to the hour before comparing them, so two
// accounts whose windows lapse minutes apart rank as tied and the order does
// not churn on readings that differ by seconds (see _drainResetHour).
const DRAIN_RESET_BUCKET_MS = 3_600_000;

/**
 * Defaults for the `affinity` config block, read by affinity mode only.
 *   nearResetMinutes  a 5-hour window resetting within this many minutes is
 *                     "use it or lose it": the account is placed first
 *   weeklyHeadroom    how far below the weekly switch threshold the governing
 *                     weekly must sit for that preference to apply; spending
 *                     a weekly-bound account faster buys nothing at a 5-hour
 *                     reset
 */
export const AFFINITY_DEFAULTS = Object.freeze({ nearResetMinutes: 15, weeklyHeadroom: 0.10 });

// How long a status read reuses the last adaptive diagnostics. adaptiveStats
// is a full selection pass over the fleet, and the TUI polls status once a
// second; the picture cannot change faster than the poll can show it.
const ADAPTIVE_STATS_CACHE_MS = 1000;

// How long after a successful token refresh a forced (post-401) refresh is
// suppressed. Long enough to cover the 401s from requests already in flight
// when the token turned over, short enough that a genuinely bad new token
// recovers on the next request rather than staying stuck.
const FORCED_REFRESH_FLOOR_MS = 10_000;
// How long a token-endpoint 429 holds an account's refreshes when it carries no
// Retry-After, and a kept 400/401/403 the renewal of the refresh token it
// answered: long enough that the 401 and the retry of the same request do not
// ask again, short enough that a renewal is not put off for long.
const REFRESH_429_HOLD_MS = 30_000;
// How many distinct models an account's recentModels table remembers.
const MAX_RECENT_MODELS = 8;
// An organization-level OAuth policy denial is not repaired by an immediate
// retry. Keep the account out of automatic rotation long enough for other
// members to serve, then re-admit it so an administrator's policy change is
// discovered without a restart. Indexed by how many denials came in a row, as
// the 401 hold below is: an organization that keeps refusing is asked hourly.
const ENTITLEMENT_DENIAL_COOLDOWNS_SECONDS = [5 * 60, 15 * 60, 60 * 60];
// A billing refusal on a key with no `credit` setting says nothing about when
// money returns: the operator may top up in a minute or never. Indexed by how
// many refusals came in a row, so a key that briefly ran dry is asked again
// soon and one that stays dry is asked a few times a day, not every 5 minutes.
const BILLING_REJECTION_COOLDOWNS_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000, 3 * 60 * 60_000];
// A key with a `credit` setting that billing refuses has spent the cycle's
// credit, which comes back only when the cycle renews, so it is held to the
// cycle's end. Not in the first two days of a cycle, though: the renewal day is
// counted from 00:00 UTC, while Anthropic renews "shortly after your plan
// payment is processed", so a refusal then may be a renewal that has not
// landed yet, and holding for it would cost the whole new cycle. The back-off
// above applies instead.
const CREDIT_RENEWAL_GRACE_MS = 2 * 24 * 60 * 60_000;
// An account whose OWN routing proxy cannot be reached is no use until the
// proxy answers again, and asking costs up to the 30s connect budget per
// request when the proxy is black-holed rather than refusing. Short, because
// proxies do come back, and the first request after the cooldown is the probe:
// it either serves or re-arms this.
const ROUTING_FAILURE_COOLDOWN_SECONDS = 30;
// How long an API-key account sits out after upstream answers 401, indexed by
// how many 401s it has answered in a row. A 401 on an API key is weaker
// evidence than it looks: a gateway (LiteLLM and the like) answers one while
// its OWN upstream is unreachable, with a key that is perfectly good (#473).
// So the first hold is short, and each further rejection with no success in
// between lengthens it. The last entry is the ceiling and is never left for a
// permanent `error`: a key that really is revoked then costs one failed-over
// request an hour, which is cheap, while a fallback account silently dead for
// good is not.
export const CREDENTIAL_REJECTED_COOLDOWNS_SECONDS = [60, 5 * 60, 15 * 60, 60 * 60];

// Codex model-scoped weekly buckets are keyed by slugs taken from response
// header NAMES, so the table needs a ceiling an upstream cannot talk past.
const MAX_CODEX_MODEL_BUCKETS = 32;
// The model-to-limit map is keyed by the model the CLIENT asked for, so it
// needs the same ceiling for the same reason.
const MAX_CODEX_MODEL_LIMITS = 32;
// A ChatGPT plan that does not serve a model refuses it with a 400 (see
// markModelDenied). Same steps as the entitlement cooldown: a renewed plan is
// noticed on the next re-check, and one that stays lapsed is asked hourly.
const MODEL_DENIAL_COOLDOWNS_SECONDS = [5 * 60, 15 * 60, 60 * 60];
// Also keyed by the model the client asked for.
const MAX_MODEL_DENIALS = 32;
// How long an account sits out a model family its plan wants usage credits for
// (see markFamilyRefused). A plan that does not include the family will not
// start to soon, so it is asked again once a day. A spent included allowance
// is closer to a quota window, so it is asked again hourly. Either re-check
// costs one refused request, which fails over to another account, and a
// served request for the family ends the hold at once.
export const FAMILY_REFUSAL_HOLD_SECONDS = { 'not-in-plan': 24 * 60 * 60, 'allowance-spent': 60 * 60 };
// Bound the records for exact model ids outside the known families.
const MAX_FAMILY_REFUSALS = 32;
const REFUSABLE_FAMILIES = new Set(['fable', 'sonnet', 'opus', 'haiku', 'other']);

// How much sooner another account's weekly reset must be before
// `preferSoonestWeeklyReset` moves traffic to it (see _soonerResetPreemptor).
const SOONER_RESET_MARGIN_MS = 60_000;

// An `anthropic-ratelimit-*-reset` header (epoch seconds) as ms, or null when
// it is not a positive finite number. Never NaN: see updateQuota.
function resetHeaderMs(value) {
  if (value == null || value === '') return null;
  const seconds = parseInt(value, 10);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

// Whether a tokens or requests `limit` can be stored: a positive finite number.
// It is the divisor of every standard-quota reading (1 - remaining / limit: the
// cap, the switch threshold, probe ranking, status, the dashboard, the TUI). A
// limit of 0 made that NaN or -Infinity, and every comparison against NaN is
// false, so a tripped cap let go and the account never read as near its quota.
// A negative one read as over 100% used. A digit string past the largest
// double parses to Infinity: no double holds that number, and Infinity /
// Infinity is NaN. quota-summary.js already reads a limit <= 0 as no reading.
/** @param {unknown} value @returns {value is number} */
function isPositiveLimit(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

// An RFC 3339 reset header, stripped and bounded, or null when it does not
// name a moment in time.
function resetTimestamp(value) {
  if (value == null || value === '') return null;
  const text = safeLine(value, 64);
  return Number.isFinite(new Date(text).getTime()) ? text : null;
}

// Fallback when a per-bucket threshold table names neither the bucket nor a
// `default` — the same value the single-number form has always used.
export const DEFAULT_SWITCH_THRESHOLD = 0.98;

// Quota fields that survive a restart: utilization levels and their reset
// windows, learned passively from upstream responses. Transient/derived state
// (probing, requalify, rateLimitedUntil) is intentionally excluded.
// The 'error' codes that are about the token, not the account: a token upstream
// rejected never works again, so the rejection outlives a restart for as long
// as the account still holds that token. A refusal about the account itself
// (account-refusal.js) is not kept: upstream can lift it, and a restart asks again.
const PERSISTED_ERROR_CODES = new Set(['credential_rejected', 'refresh_rejected']);

// Which tokens an account holds, as a digest: the state file names the
// rejected token without holding it.
function tokenFingerprint(/** @type {Record<string, any>} */ account) {
  return createHash('sha256').update(`${account.credential ?? ''}\0${account.refreshToken ?? ''}`).digest('hex').slice(0, 32);
}

const PERSISTED_QUOTA_FIELDS = [
  'unified5h', 'unified7d', 'unified7dSonnet', 'unified7dFable',
  'unified5hReset', 'unified7dReset', 'unified7dSonnetReset', 'unified7dFableReset',
  'unified5hSeenAt', 'unified7dSeenAt',
  'unified7dSonnetSeenAt', 'unified7dFableSeenAt',
  'unifiedStatus', 'unifiedStatusSeenAt', 'unifiedStatusWindows',
  'tokensLimit', 'tokensRemaining', 'requestsLimit', 'requestsRemaining', 'resetsAt',
  'scopedWeekly',
  // Codex free rate-limit reset credits and Claude banked usage-limit resets,
  // `{ available, applicable, seenAt, expiresAt? }`.
  // Worth persisting although it is not a quota: the usage probe is off by
  // default, so without this a restart forgets that an account holds a credit
  // until something next reads the usage endpoint — and the row that says so is the
  // only place an operator sees one at all.
  'resetCredits',
  // Until when a Claude reset attempt holds the whole Claude pool
  // (claude-resets.js): a bare timestamp, saved on every Claude account so a
  // restart minutes after a claim that may have landed does not spend a
  // sibling's on top of it, even when the claimed account was removed.
  'claudeResetHoldUntil',
  // Whether the last reading stated a 5-hour window at all (see
  // noteSessionWindow), on a Codex or a Claude subscription. A fact about the
  // subscription's shape rather than a counter, so it holds across a restart:
  // without it a restored row would draw Ses/Wk until its first reading and
  // then snap to one wide weekly bar — the startup flicker the TUI rule is
  // written to avoid — and keep-warm would warm the account once for nothing.
  'sessionWindowStated',
  // Same reason: a Team seat (no shared weekly window) would draw `Wk ?` until
  // its first reading.
  'weeklyWindowStated',
  // 'monthly' when the plan's one shared window is a month long (Grok), so a
  // restored row keeps its label until the next reading.
  'planPeriod',
];

/** @param {unknown} v @returns {v is number} */
const isFiniteNumber = v => typeof v === 'number' && Number.isFinite(v);
/** @param {unknown} v @returns {v is Record<string, any>} */
const isPlainObject = v => v != null && typeof v === 'object' && !Array.isArray(v);
const DATE_MAX_MS = 8.64e15;
// The shared windows a per-window status header can name.
const STATUS_WINDOWS = ['5h', '7d'];
// How far a saved stamp may sit ahead of the restoring clock and still count as
// written by a clock that ran ahead of this one; a saved hold gets this plus
// the longest hold the live path arms. Past that the value cannot have come
// from the live path and would hold its account, family or fleet out for good,
// so it restores as absent.
const RESTORE_SKEW_MS = 2 * 60 * 60 * 1000;
/** @param {unknown} v */
const restoredStamp = v => (isFiniteNumber(v) && v <= Date.now() + RESTORE_SKEW_MS ? v : null);
/** @param {(v: unknown) => boolean} check */
const keptIf = check => (/** @type {unknown} */ v) => (check(v) ? v : null);

// The usage probe can store any finite reset; one of 0 or below reads as no
// reset or as passed. Past the Date range a reset never passes and throws
// when rendered, so restore drops it; one before the range becomes the
// earliest Date, which still clears its reading on the next sweep.
/** @param {unknown} v */
const restoredResetMs = v => (isFiniteNumber(v) && v <= DATE_MAX_MS ? Math.max(v, -DATE_MAX_MS) : null);

// What restore keeps of each saved field: values of types readers handle.
// Anything else restores as an absent field would: a utilization of "n/a" reads
// as NaN, which compares false with everything, so an account with free quota
// looks spent, and a string reset or stamp can keep its reading from clearing.
// Not listed: unifiedStatus, compared only with 'rejected' and null;
// resetCredits, which its readers check; the limits, dropped with their
// remaining in restoreQuotaState.
/** @type {Record<string, (v: unknown) => unknown>} */
const RESTORED_QUOTA_VALUES = {
  unified5h: keptIf(isFiniteNumber), unified7d: keptIf(isFiniteNumber),
  unified7dSonnet: keptIf(isFiniteNumber), unified7dFable: keptIf(isFiniteNumber),
  unified5hReset: restoredResetMs, unified7dReset: restoredResetMs,
  unified7dSonnetReset: restoredResetMs, unified7dFableReset: restoredResetMs,
  unified5hSeenAt: restoredStamp, unified7dSeenAt: restoredStamp,
  unified7dSonnetSeenAt: restoredStamp, unified7dFableSeenAt: restoredStamp,
  unifiedStatusSeenAt: restoredStamp,
  // Anything else restores as null: a verdict naming no window, which any reset ends.
  unifiedStatusWindows: keptIf(v => Array.isArray(v) && v.length > 0 && v.every(w => STATUS_WINDOWS.includes(w))),
  tokensRemaining: keptIf(isFiniteNumber), requestsRemaining: keptIf(isFiniteNumber),
  resetsAt: keptIf(v => typeof v === 'string'),
  sessionWindowStated: keptIf(v => typeof v === 'boolean'),
  weeklyWindowStated: keptIf(v => typeof v === 'boolean'),
  claudeResetHoldUntil: keptIf(v => isFiniteNumber(v) && v <= Date.now() + RESTORE_SKEW_MS + LONGEST_RESET_HOLD_MS),
};

/**
 * A saved quota field as restore takes it, or null when it restores as absent.
 * @param {string} field
 * @param {unknown} value
 */
function restoredQuotaValue(field, value) {
  if (value == null) return null;
  if (field === 'scopedWeekly') return restoredScopedWeekly(value);
  const restore = RESTORED_QUOTA_VALUES[field];
  return restore ? restore(value) : value;
}

// Per account, the windows whose saved reading restored as absent. Each was
// running when saved, so its reset ends it as a held reading's would; a reset
// saved with no reading at all is left alone (see _clearExpiredQuotas).
/** @type {WeakMap<object, Set<string>>} */
const unreadableWindows = new WeakMap();

/**
 * Returns the saved scopedWeekly map under the rules above. A bucket that is not
 * an object is dropped, since _scopedWeekly returns a truthy one as a family
 * bucket. A bad utilization in a bucket is dropped alone, and its reset is
 * restored as a field's.
 * @param {unknown} map
 */
function restoredScopedWeekly(map) {
  if (!isPlainObject(map)) return null;
  /** @type {Record<string, any>} */
  const out = {};
  for (const [family, bucket] of Object.entries(map)) {
    // JSON.parse makes `__proto__` an own key; assigned here it would become
    // out's prototype, and no reading names that family.
    if (family === '__proto__' || !isPlainObject(bucket)) continue;
    const badUtilization = bucket.utilization != null && !isFiniteNumber(bucket.utilization);
    const resetAt = bucket.resetAt == null ? bucket.resetAt : restoredResetMs(bucket.resetAt);
    const resetChanged = resetAt !== bucket.resetAt;
    out[family] = badUtilization || resetChanged
      ? { ...bucket, ...(badUtilization ? { utilization: null } : {}), ...(resetChanged ? { resetAt } : {}) }
      : bucket;
  }
  return out;
}

// The family (Fable/Sonnet) weekly buckets and the field holding when each was
// last confirmed by upstream. See _clearExpiredQuotas: a SPENT family reading is
// only trusted while it is fresh, because nothing but a request of that family
// can refresh it.
const FAMILY_WEEKLY_BUCKETS = [
  { key: 'unified7dFable', label: 'Fable', usageKey: 'sevenDayFable', family: 'fable' },
  { key: 'unified7dSonnet', label: 'Sonnet', usageKey: 'sevenDaySonnet', family: 'sonnet' },
];

// How long a family reading at its account's `maxUsage` cap is kept when no
// reset time is known for it: one weekly window (see _clearExpiredQuotas).
const CAPPED_FAMILY_HOLD_MS = 7 * 24 * 3600_000;

/**
 * Whether a utilization reading proves headroom: known and under 1.0. Null is
 * unknown, never zero (see gatingUtilization), so it fails.
 * @param {number|null|undefined} v
 */
const underOne = v => v != null && v < 1;

/**
 * The quota fields a Codex account only ever LEARNS — from a `/wham/usage`
 * payload, or for `resetCredits` from the state restored off disk — so
 * `emptyQuota` below does not seed them. Absent is meaningful for each: it says
 * nothing has been read yet, which a seeded null would spell the same way as
 * "read, and empty".
 *
 * Declared here so the one place that writes them can say so (`@type` on the
 * local that holds the quota), rather than each one reading as a property that
 * does not exist.
 *
 * @typedef {object} CodexLearnedQuota
 * @property {string} [planType]  the subscription tier (Codex, Grok)
 * @property {'monthly'|null} [planPeriod]  'monthly' when the plan's shared window is a month, not a week (Grok)
 * @property {{available: number, applicable: number|null, seenAt: number, expiresAt?: number|null, fable?: number, fableExpiresAt?: number|null, expiries?: Array<number|null>, expiriesAt?: number, expiriesFor?: number|null, grantedAt?: number}} [resetCredits]  free rate-limit reset credits (Codex) or banked usage-limit resets (Claude) held, when that was last seen, and when the soonest one lapses where the provider says
 *   A Codex reading also carries, once the credit rows have been read, `expiries` (when each held credit expires, soonest first, null for none), `expiriesAt` (when they were read), `expiriesFor` (the count they describe, or null once a count change has left them out of step until the next read) and `grantedAt` (when the count last went up).
 * @property {Record<string, {name: string, utilization: number, resetAt: number|null, seenAt: number}>} [codexModelBuckets]  model-scoped weekly buckets, keyed by slug
 * @property {Record<string, string>} [codexModelLimits]  which limit each model was last metered on, from `x-codex-active-limit`: a `codexModelBuckets` slug, or the name upstream gives the account-wide limit
 */

/**
 * `fleetTimeline` in status: fleet-forecast.js's timeline with accounts keyed
 * by name, and the outages of the busier scenario beside it.
 *
 * @typedef {object} FleetTimelineStatus
 * @property {number} from
 * @property {number} to
 * @property {Record<string, import('./fleet-forecast.js').AccountState[]>} accounts
 * @property {import('./fleet-forecast.js').Outage[]} outages
 * @property {{ loadFactor: number, outages: import('./fleet-forecast.js').Outage[] }} busier
 */

/**
 * One model a Codex account's ChatGPT plan refused (see markModelDenied).
 *
 * @typedef {object} ModelDenial
 * @property {string} model  the model the refused request named, exactly as sent
 * @property {number|null} until  the end of the cooldown; null once it lapsed
 * @property {string|null} detail  upstream's own message, bounded
 * @property {number} since  when the first denial in this run came
 * @property {number} count  denials in a row
 * @property {number} epoch  the modelDenialEpoch this denial was counted at
 */

/**
 * A model family an account's plan answered with "usage credits are required"
 * (see markFamilyRefused).
 *
 * @typedef {object} FamilyRefusal
 * @property {string} family  modelFamily of the refused model
 * @property {string|null} model  the refused model id
 * @property {'not-in-plan'|'allowance-spent'} reason
 * @property {string|null} detail  upstream's own message, bounded
 * @property {number} since  when the first refusal in this run came
 * @property {number} count  refusals in a row
 * @property {number|null} until  the end of the hold; null once it lapsed
 * @property {number} armedAt  when the current hold was armed
 * @property {number} epoch  the familyRefusalEpoch at that time
 */

// A model name a denial may be stored under, kept exact: no case folding or
// truncation, so no other string from a client's body can share a model's key.
const MODEL_DENIAL_KEY = /^[A-Za-z0-9._:-]{1,64}$/;

/**
 * Family refusals read back from the state file, kept only where every field
 * has the shape markFamilyRefused writes: the file is hand-editable, and a
 * malformed entry must not bar a family.
 * @param {unknown} saved
 * @returns {Record<string, FamilyRefusal>}
 */
function restoreFamilyRefusals(saved) {
  /** @type {Record<string, FamilyRefusal>} */
  const out = Object.create(null);
  if (!Array.isArray(saved)) return out;
  for (const r of saved.slice(0, MAX_FAMILY_REFUSALS)) {
    if (!r || typeof r !== 'object' || !REFUSABLE_FAMILIES.has(r.family)) continue;
    if (r.reason !== 'not-in-plan' && r.reason !== 'allowance-spent') continue;
    if (!Number.isFinite(r.since) || !Number.isSafeInteger(r.count) || r.count < 1) continue;
    if (r.until != null && !Number.isFinite(r.until)) continue;
    const model = typeof r.model === 'string' && r.model ? r.model : null;
    const key = r.family === 'other' ? (model && modelFamily(model) === 'other' ? model : null) : r.family;
    if (!key) continue;
    out[key] = {
      family: r.family,
      model,
      reason: r.reason,
      detail: typeof r.detail === 'string' ? safeLine(r.detail, 200) || null : null,
      // Never past the hold a refusal arms: an edited file cannot bar a family for longer.
      until: r.until == null ? null : Math.min(r.until, Date.now() + FAMILY_REFUSAL_HOLD_SECONDS[/** @type {FamilyRefusal['reason']} */ (r.reason)] * 1000),
      since: r.since,
      count: r.count,
      armedAt: Number.isFinite(r.armedAt) ? r.armedAt : r.since,
      // The old process has no live requests to compare against.
      epoch: 0,
    };
  }
  return out;
}

/** The key a model's denial is stored under: the model exactly as the request
 * named it, or '' when it is not a plain model name.
 * @param {string} model */
function modelDenialKey(model) {
  return MODEL_DENIAL_KEY.test(model) ? model : '';
}

/**
 * Record whether a reading says the subscription meters a session (5-hour)
 * window at all: `true` when it stated one, `false` when it stated the weekly
 * window and no 5-hour one beside it, and nothing when it stated neither (a
 * catalog fetch, a Fable-only or reset-only header set, a failed probe).
 *
 * Kept apart from the reading itself: `unified5h` is nulled the moment its
 * window expires (_clearExpiredQuotas), so a row keyed on the reading alone
 * would swing between Ses/Wk and one wide weekly bar every five hours. Both
 * providers have subscriptions that meter no session window — some Codex plans
 * (see codex-quota.js) and Anthropic's Ultra plan once its 5-hour limit is
 * lifted — and one rule serves all four paths so they cannot drift apart.
 *
 * `clear` is for a usage probe only. The probe reads every limit at once, so
 * its word that there is no session window is what clears a reading left from
 * before the plan changed, which would otherwise keep gating selection until
 * its reset. One response's headers are weaker evidence of absence than the
 * whole usage payload, so the header paths leave the reading alone.
 *
 * A stored `rejected` verdict goes with a reading cleared that way, unless
 * `rejectionExplained` says a window still present (a spent weekly) accounts
 * for it. The verdict describes the shared windows, and once the session one
 * is gone nothing else would clear it before it went stale: the expiry sweep
 * that drops it with an expiring reading has no reading left to expire.
 *
 * @param {{sessionWindowStated: boolean|null, unified5h: number|null, unified5hReset: number|null, unified5hSeenAt: number|null, unifiedStatus?: string|null, unifiedStatusSeenAt?: number|null, unifiedStatusUntil?: number|null, unifiedStatusWindows?: string[]|null}} q
 * @param {{session: boolean, weekly: boolean, clear?: boolean, rejectionExplained?: boolean}} stated
 */
function noteSessionWindow(q, { session, weekly, clear = false, rejectionExplained = false }) {
  if (session) {
    q.sessionWindowStated = true;
  } else if (weekly) {
    q.sessionWindowStated = false;
    if (clear) {
      const hadReading = q.unified5h != null || q.unified5hReset != null;
      q.unified5h = null;
      q.unified5hReset = null;
      q.unified5hSeenAt = null;
      if (hadReading && q.unifiedStatus === 'rejected' && !rejectionExplained) endStatusWindow(q, '5h');
    }
  }
}

/**
 * A shared window has ended. The stored verdict ends with it unless its
 * response named only other windows as refusing: a weekly rejection is not
 * lifted by a 5-hour reset, nor a 5-hour one by a weekly reset. A verdict that
 * named no window (an older state file, or a response without per-window
 * statuses) is taken to be about every shared window, so any reset ends it.
 *
 * @param {{unifiedStatus?: string|null, unifiedStatusSeenAt?: number|null, unifiedStatusUntil?: number|null, unifiedStatusWindows?: string[]|null}} q
 * @param {string} window
 */
function endStatusWindow(q, window) {
  const rest = (q.unifiedStatusWindows ?? []).filter(w => w !== window);
  if (rest.length) {
    q.unifiedStatusWindows = rest;
    return;
  }
  q.unifiedStatus = null;
  q.unifiedStatusSeenAt = null;
  q.unifiedStatusUntil = null;
  q.unifiedStatusWindows = null;
}

function emptyQuota() {
  return {
    // Standard API rate limits (API key accounts)
    tokensLimit: null,
    tokensRemaining: null,
    requestsLimit: null,
    requestsRemaining: null,
    // Unified rate limits (Claude Max accounts)
    unified5h: null,            // utilization 0-1
    unified7d: null,            // utilization 0-1
    unified7dSonnet: null,      // utilization 0-1 (Sonnet-specific weekly bucket)
    unified7dFable: null,       // utilization 0-1 (Fable-specific weekly bucket)
    unified5hReset: null,       // ms timestamp
    unified7dReset: null,       // ms timestamp
    unified7dSonnetReset: null, // ms timestamp
    unified7dFableReset: null,  // ms timestamp
    // When upstream last stated each shared window (ms timestamp), moved only
    // with that window's own value. Nothing here gates on them: they are for
    // status readers, which otherwise cannot tell a reading taken a minute ago
    // from one restored off disk after a week idle. Null means unknown age.
    unified5hSeenAt: /** @type {number|null} */ (null),
    unified7dSeenAt: /** @type {number|null} */ (null),
    // When each family bucket was last confirmed by upstream (ms timestamp).
    // Only these two buckets need it: they are the ones a spent reading can seal
    // itself into, since selection stops sending the family that would refresh them.
    unified7dSonnetSeenAt: null,
    unified7dFableSeenAt: null,
    unifiedStatus: null,        // allowed | allowed_warning | rejected
    // false: the plan meters no shared weekly window (a Team seat).
    weeklyWindowStated: /** @type {boolean|null} */ (null),
    // false: the plan meters no session (5-hour) window (see noteSessionWindow).
    sessionWindowStated: /** @type {boolean|null} */ (null),
    // Normalized reading from a third-party backend (see backend-quota.js).
    // { label, text, utilization, at, windows? } — nothing here knows which
    // provider. windows feeds the fiveHour/weeklyShared/monthly buckets of
    // /teamclaude/quota (quota-summary.js).
    backend: null,
    unifiedStatusSeenAt: null,  // ms timestamp of the response that reported it
    // The shared windows ('5h', '7d') a `rejected` verdict's response named as
    // refusing; null when it named none (see endStatusWindow).
    unifiedStatusUntil: /** @type {number|null} */ (null),
    unifiedStatusWindows: /** @type {string[]|null} */ (null),
    // Every model-scoped weekly bucket the usage endpoint named, keyed by its
    // own display_name (lowercased): { fable: { utilization, resetAt }, ... }.
    // Upstream owns this list and it changes, so it is learned rather than
    // declared — a family with no dedicated field above is still metered.
    scopedWeekly: {},
    // Paid-overage state from the usage probe: null until a probe reports it.
    // Not a quota — it says whether exceeding the quotas above costs money
    // on this account rather than stopping it.
    spend: null,
    resetsAt: null,
  };
}

// One level deeper than a spread, for the per-bucket usage split. Each bucket's
// counters are a flat object, so this is the whole depth of the structure.
function copyBuckets(byBucket) {
  const out = {};
  for (const [bucket, counters] of Object.entries(byBucket)) out[bucket] = { ...counters };
  return out;
}

/**
 * The per-account switchThreshold an account will actually gate on: the config
 * entry's value with anything outside (0, 1] dropped, and one line telling the
 * operator what was dropped. The constructor and the config reload both come
 * through here so a value refused at startup is refused on reload too. Without
 * the line a `98` typed for 98% would silently hold the account in rotation
 * until it hit the upstream wall, with every display showing it as configured.
 * @param {Record<string, any>} acct
 * @returns {number|Object<string, number>|null}
 */
export function accountSwitchThreshold(acct) {
  const { value, rejected } = sanitizeSwitchThreshold(acct?.switchThreshold);
  if (rejected.length) {
    console.log(`[TeamClaude] Account "${safeLine(acct?.name, 64)}": ignoring ${safeLine(rejected.join(', '), 160)} — a switch threshold must be a number above 0 and at most 1 (0.98 means 98%)`);
  }
  return value;
}

/** @typedef {{ enabled: boolean, startConc: number, stepConc: number, stepMs: number, windowMs: number, pollMs: number }} StormRamp */

// Storm control's defaults (see the constructor, where the ramp is built).
/** @type {Readonly<StormRamp>} */
const RAMP_DEFAULTS = Object.freeze({
  enabled: true,
  startConc: 1,       // concurrent requests allowed at the instant of a switch
  stepConc: 1,        // cap increase per stepMs
  stepMs: 250,        // → +stepConc every 250ms (default ramps ~4 req/s)
  windowMs: 30_000,   // after this, pacing stops entirely (cap = Infinity)
  pollMs: 50,         // how often a waiting request re-checks the cap
});

// pollMs is a timer delay, so it has to be whole milliseconds a timer keeps,
// from a chosen floor: a smaller value is not raised to it but falls back to
// the default, as any value the ramp cannot use does (so does one past the
// ceiling below). Node waits no less than 1 ms, so a pollMs of 0 would be a
// 1 ms loop; above that a waiting request re-checks about as often as asked
// (an awaited loop over 200 ms measured 161 re-checks at 1 ms, 81 at 2 and 32
// at 5). The floor of 5 holds each waiting request to some 200 re-checks a
// second, and is the shortest poll the test suite has always run with.
// admit() waits `pollMs * 4` during a pause, and a delay past 2147483647 ms
// overflows to 1 ms with a warning each time.
const POLL_MS_MIN = 5;
const POLL_MS_MAX = Math.floor(2_147_483_647 / 4);

/**
 * The storm-control settings admit() will pace by: the config's `stormRamp`
 * over the defaults, with every value that cannot be used dropped back to its
 * default and one line telling the operator what was dropped.
 *
 * Nothing downstream refuses a bad value, it misbehaves quietly instead: a
 * quoted "1" makes the cap a string, which reads "10", "11", "12" where it
 * should read 1, 2, 3, so a herd lands ten at a time; a startConc and
 * stepConc of 0 hold every request off a just-switched account for the whole
 * window; a pollMs of 0 makes each waiting request a 1 ms timer loop, and one
 * too large for a timer does the same with a warning per loop; and a window
 * of 1e999 (JSON for Infinity) with a cap that never grows holds them for
 * good, which breaks admit()'s promise that a request is always admitted
 * eventually. Each number therefore has to be finite and above 0, pollMs a
 * whole number from the floor POLL_MS_MIN to POLL_MS_MAX, and a field that is
 * not a setting at all (a typo) is named rather than ignored. `enabled` is
 * read for its truth, as it always was, so a 0, null or "" keeps storm
 * control off, but a value that is not true or false is named.
 * @param {unknown} raw
 * @returns {StormRamp}
 */
export function stormRampSettings(raw) {
  /** @type {StormRamp} */
  const ramp = { ...RAMP_DEFAULTS };
  if (raw == null) return ramp;
  // As read from the config: a string quoted, an array or object as JSON.
  const shown = (/** @type {unknown} */ v) => (typeof v === 'string' || (v !== null && typeof v === 'object') ? JSON.stringify(v) : String(v));
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    console.log(`[TeamClaude] stormRamp: ignoring ${safeLine(shown(raw), 40)} — it must be an object, such as {"enabled": false}; storm control keeps its defaults`);
    return ramp;
  }
  const rejected = [];
  let notBoolean = null;
  for (const [field, value] of Object.entries(raw)) {
    if (!Object.hasOwn(RAMP_DEFAULTS, field)) {
      rejected.push(`${field} (not a setting)`);
    } else if (field === 'enabled') {
      ramp.enabled = !!value;
      if (typeof value !== 'boolean') notBoolean = `enabled ${shown(value)} is not true or false, so it is read as ${ramp.enabled}`;
    } else if (field === 'pollMs' ? Number.isInteger(value) && value >= POLL_MS_MIN && value <= POLL_MS_MAX : Number.isFinite(value) && value > 0) {
      /** @type {Record<string, any>} */ (ramp)[field] = value;
    } else {
      rejected.push(`${field} ${shown(value)}`);
    }
  }
  const said = [];
  if (rejected.length) said.push(`ignoring ${rejected.join(', ')} — numbers must be finite and above 0, and pollMs whole milliseconds from ${POLL_MS_MIN} to ${POLL_MS_MAX}; the defaults stand in`);
  if (notBoolean) said.push(notBoolean);
  if (said.length) console.log(`[TeamClaude] stormRamp: ${safeLine(said.join('; '), 300)}`);
  return ramp;
}

/**
 * Whether a config entry opts its account into the extra-usage fallback: a
 * literal `true`, on an account the fallback can actually bill — an Anthropic
 * OAuth login, drawn by the same line ensureTokenFresh draws before it touches
 * a credential. "Extra usage" is a feature of Anthropic's subscription plans:
 * an API key has no plan limit to serve past, a third-party backend
 * (`upstream`) is metered by someone else, and a Codex login belongs to
 * another provider's plan. On any of those the flag could only run the
 * account into the 429 it was set to avoid, so it is ignored — makeAccount
 * says so once, since an operator who set it expects something to happen.
 * Shared with sync-accounts.js so a reload reads the flag as startup did.
 *
 * @param {Record<string, any>} acct
 */
export function accountAllowsExtraUsage(acct) {
  return acct.allowExtraUsage === true && acct.type === 'oauth' && !acct.upstream && providerOf(acct) === DEFAULT_PROVIDER;
}

/**
 * One account's own egress proxy (accounts[].routing), parsed and validated.
 * The URL carries scheme (http/socks4/socks4a/socks5/socks5h), optional
 * user:pass auth, host and port — see account-routing.js. An unusable value is
 * dropped with one line saying so, and the account goes by the fleet path
 * rather than failing every request it touches with a parse error. The
 * constructor and the config reload both come through here so a value refused
 * at startup is refused on reload too.
 *
 * `listener` is this server's own address (upstream-proxy.js localListener).
 * A routing that names it is dropped the same way: the MITM listener
 * intercepts api.anthropic.com, so a request tunnelled through it would come
 * straight back into forwardRequest and go around again. The fleet
 * upstreamProxy has the same guard (resolveUpstreamProxy). Null, the default
 * for callers without a config, compares nothing and drops nothing.
 * @param {Record<string, any>} acct
 * @param {{ host: string, port: number }|null} [listener]
 * @returns {import('./account-routing.js').RoutingProxy|null}
 */
export function accountRouting(acct, listener = null) {
  try {
    const routing = parseRoutingUrl(acct?.routing);
    if (routing && isSelfProxy(routing, listener)) {
      console.log(`[TeamClaude] Account "${safeLine(acct?.name, 64)}": ignoring routing — that address is this server (${describeRouting(routing)}), and a request sent through it would loop back here`);
      return null;
    }
    return routing;
  } catch (/** @type {any} */ err) {
    console.log(`[TeamClaude] Account "${safeLine(acct?.name, 64)}": ignoring routing — ${safeLine(err?.message || String(err), 200)}`);
    return null;
  }
}

/**
 * The moment an account stops being usable (accounts[].endsAt), as epoch
 * milliseconds, or null. The entry may hold epoch ms or an ISO 8601 string and
 * keeps whichever the operator wrote; this is the one place it becomes a
 * number. A value that is not a time is dropped with one line saying so, and
 * the account is then ranked on its weekly reset alone, as if the key were
 * absent. The constructor and the config reload both come through here.
 * @param {Record<string, any>} acct
 * @returns {number|null}
 */
export function accountEndsAt(acct) {
  if (acct?.endsAt == null) return null;
  const endsAt = parseEndsAt(acct.endsAt);
  if (endsAt == null) {
    console.log(`[TeamClaude] Account "${safeLine(acct?.name, 64)}": ignoring endsAt ${safeLine(JSON.stringify(acct.endsAt) ?? String(acct.endsAt), 80)} — an end time is epoch milliseconds or an ISO 8601 date such as 2026-12-01 or 2026-12-01T09:00:00Z`);
  }
  return endsAt;
}

/**
 * Until when (epoch ms) a renewal of the refresh token the account holds now
 * is held: 0 when no hold applies to that token, and a time already past once
 * its hold has lapsed, until a renewal succeeds or another hold replaces it, so
 * a caller compares it with the clock. A 429's hold covers whatever token the
 * account holds; a kept 400/401/403's covers only the token it was sent with,
 * so a different one (a sign-in, an import, a token another install renewed
 * that a sync pass took) is not held by it. Read at the top of
 * ensureTokenFresh, before anything is renewed, and by the unrenewed answer
 * for its Retry-After (server.js respondUnrenewed).
 * @param {Record<string, any>} account
 */
export function refreshHeldUntil(account) {
  const until = account?._refreshHeldUntil;
  if (!until) return 0;
  if (account._refreshHeldToken != null && account._refreshHeldToken !== account.refreshToken) return 0;
  return until;
}

function planOf(/** @type {Record<string, any>} */ account) {
  return account.hasClaudeMax === true ? 'Max' : account.hasClaudePro === true ? 'Pro' : null;
}

// Whether an entry holds a `login --long-lived` token; see long-lived.js.
export { isLongLived };

// Build a fresh in-memory account record from a config/disk account object.
// Shared by the constructor and addAccount() so the field set can never drift
// between startup accounts and runtime-added ones (a divergence here once left
// runtime-added accounts without `inFlight`, hanging every request in admit()).
// `listener` is the server's own address, for the self-routing guard in
// accountRouting; null when the manager was built without a config.
/** @param {{ host: string, port: number }|null} [listener] */
function makeAccount(acct, index, listener = null) {
  // Once, at construction, not on every reload: the flag names money the
  // operator meant to spend, so silently doing nothing would be the one wrong
  // answer.
  if (acct.allowExtraUsage === true && !accountAllowsExtraUsage(acct)) {
    console.warn(`[TeamClaude] Account "${safeLine(acct.name, 64)}": allowExtraUsage is ignored — only an Anthropic OAuth account can serve on extra usage`);
  }
  if (acct.preferExtraUsage === true && !accountAllowsExtraUsage(acct)) {
    console.warn(`[TeamClaude] Account "${safeLine(acct.name, 64)}": preferExtraUsage is ignored: set allowExtraUsage: true on an Anthropic OAuth account`);
  }
  return {
    index,
    // The entry this account was built from. `index` is a position in this list
    // and says nothing about the config list, which drops credential-less
    // entries and is therefore a different shape — see account-pairing.js.
    id: acct.id || null,
    name: acct.name,
    type: acct.type,
    // Which backend this account talks to. Absent means Anthropic, so configs
    // written before providers existed keep working untouched.
    provider: providerOf(acct),
    // Codex scopes a token to one ChatGPT account via a request header; this is
    // that id. The Anthropic counterpart is `accountUuid`, which is patched
    // into the request body instead.
    accountId: acct.accountId || null,
    userId: acct.userId || null,
    accountUuid: acct.accountUuid || null,
    orgUuid: acct.orgUuid || null,
    orgName: acct.orgName || null,
    // The login's email, from the OAuth profile or the Codex id token. Only the
    // dashboard reads it, to say whose login a renamed account is.
    email: acct.email || null,
    // Its tokens are read from a file (`importFrom`), which wins over the
    // config on every reload. Whether, never the path: this object's fields
    // reach the status payload.
    credentialsFromFile: !!acct.importFrom,
    organizationType: acct.organizationType || null,
    rateLimitTier: acct.rateLimitTier || null,
    seatTier: acct.seatTier || null,
    hasClaudeMax: acct.hasClaudeMax ?? null,
    hasClaudePro: acct.hasClaudePro ?? null,
    // Kept across restarts; see applyProfileData.
    subscriptionLost: /** @type {{ plan: string, since: number }|null} */ (null),
    priority: acct.priority || 0,
    // Where this account sits in the list the TUI draws, arranged by the
    // operator from the settings screen. Presentation only: nothing but
    // _displayOrder in tui.js reads it, and it is emphatically NOT `priority`
    // above — that one decides which account rotation spends next, and the two
    // answer different questions about the same fleet. `null` means never
    // placed, which lists after every account that has been.
    displayOrder: Number.isFinite(acct.displayOrder) ? acct.displayOrder : null,
    disabled: acct.disabled || false,
    // Taken out of service gracefully (accounts[].cordoned): no new
    // conversation is placed here, while a conversation already on it keeps
    // being served there (see unavailableReason and _keepOnCordoned).
    cordoned: !!acct.cordoned,
    // When the operator knows the account stops being usable (accounts[].endsAt),
    // epoch ms. Ranking only: see _deadline. Nothing reads it to decide whether
    // the account may serve.
    endsAt: accountEndsAt(acct),
    maxUsage: acct.maxUsage ?? null,
    // Money cap in the account's currency (accounts[].maxSpend). Like maxUsage a
    // total, not a preference: at the cap the account receives nothing.
    maxSpend: acct.maxSpend ?? null,
    // Per-account switchThreshold override (issue #409) — a rotation
    // PREFERENCE like the fleet setting, not the hard cap maxUsage is. See
    // thresholdFor() for the resolution order.
    switchThreshold: accountSwitchThreshold(acct),
    // Opt-in: this account has Anthropic "extra usage" (paid overage) turned on
    // upstream, and the operator allows the proxy to lean on it once every
    // account is past its quota. Strictly `true`, so a stray truthy value in a
    // hand-edited config cannot start billing, and Anthropic OAuth logins only
    // (see accountAllowsExtraUsage). See _pickFallback.
    allowExtraUsage: accountAllowsExtraUsage(acct),
    preferExtraUsage: accountAllowsExtraUsage(acct) && acct.preferExtraUsage === true,
    // This account's own egress proxy, parsed (accounts[].routing). Every
    // socket opened for the account tunnels through it — request forwarding,
    // token refresh, profile, usage and quota probes — and it outranks both sx
    // and the fleet upstream proxy for this account. Null goes by the fleet
    // path. See account-routing.js.
    routing: accountRouting(acct, listener),
    // Prepaid API credit (accounts[].credit, see api-credit.js): the validated
    // setting, admin key included — it is read from here by the credit monitor
    // and never copied into a payload — and what has been learned about it.
    creditConfig: accountCredit(acct),
    creditState: emptyCreditState(),
    // Whether this account is EXEMPT from spending one of its free Codex
    // rate-limit reset credits (see codex-reset-credits.js). Negative-only, and
    // the polarity is the opposite of what the name suggests: the switch that
    // arms anything is the fleet-wide `autoRedeemResets`, because the policy it
    // arms ("only when the whole Codex pool is dry") is a statement about the
    // fleet. All this key can say is "never this one", so `true` and an absent
    // key mean exactly the same thing here. Meaningless on an Anthropic
    // account, which has no such credits — the redeemer checks the provider
    // rather than making the field's default depend on it, so a config moved
    // between providers keeps saying the same thing.
    autoRedeemReset: acct.autoRedeemReset !== false,
    // A last-resort account (accounts[].afterResets): automatic selection
    // leaves it out until the rest of the pool is dry for a request AND the
    // reset redeemer has had its turn (server.js, the no-account branch). A pin
    // still reaches it directly. Only a literal `true` opts in.
    afterResets: acct.afterResets === true,
    upstream: acct.upstream || null,
    modelMap: acct.modelMap || null,
    // Fields to drop from request bodies for this account (third-party upstreams
    // that reject e.g. `context_management`). See server.js stripBodyFields.
    stripRequestFields: acct.stripRequestFields || null,
    // Whether this upstream keeps Anthropic message-thread state. Off for a
    // third-party backend, which would otherwise be handed a bare delta. See
    // server.js refusesThreadContinue.
    messageThreads: acct.messageThreads === true,
    // Whether the operator has already been told this upstream keeps no thread
    // state, so the line is printed once rather than per refusal.
    threadRefusalReported: false,
    models: acct.models || null,
    // A `login --long-lived` token (long-lived.js): inference only, never
    // refreshed. It holds no refresh token whatever its entry carries, so every
    // gate that asks "can this account be refreshed" answers no.
    longLived: isLongLived(acct),
    credential: acct.accessToken || acct.apiKey,
    refreshToken: isLongLived(acct) ? null : acct.refreshToken || null,
    expiresAt: acct.expiresAt || null,
    // When the refresh token itself lapses (epoch ms), where the provider or
    // the imported credential file said, or 30 days from a Claude sign-in
    // whose response said nothing (signInRefreshTokenExpiry); null otherwise.
    // See refresh-token-expiry.js. A long-lived account has no refresh token
    // for a date to describe.
    refreshTokenExpiresAt: isLongLived(acct) ? null : knownRefreshTokenExpiry(acct.refreshTokenExpiresAt),
    status: 'active',
    // Why the account last went to 'error' (see _needsLogin); read only while
    // status is 'error', so a recovery path need not clear it.
    errorReason: /** @type {{ code: string, detail: string, since: number, remedy: string, link: string|null }|null} */ (null),
    // No quota is known at startup, so start probing: the first response for
    // an account reveals its weekly limit and triggers re-evaluation.
    probing: true,
    quota: emptyQuota(),
    usage: {
      totalInputTokens: 0,
      totalOutputTokens: 0,
      // The two cache fields upstream reports alongside `input_tokens` and that
      // nothing read until now. `totalInputTokens` counts uncached input only,
      // so on its own it understates what a request cost this account by
      // whatever the cache served, which on a Claude Code turn is nearly all of
      // it: across 873012 sampled usage objects these two carry 99.95% of the
      // input side.
      totalCacheReadTokens: 0,
      totalCacheCreationTokens: 0,
      // The same two totals split by weekly bucket. Fable meters into its own
      // weekly, so what a point there costs is its own question, and a sum
      // across families cannot be taken apart afterwards.
      byBucket: {},
      totalRequests: 0,
      lastUsed: null,
    },
    rateLimitedUntil: null,
    throttledAt: null,
    // Organization policy can reject OAuth while the credential itself remains
    // valid. This cross-request cooldown is intentionally ephemeral: unlike
    // quota, it is a live routing observation and is re-learned after restart.
    entitlementDeniedUntil: null,
    // What upstream said, when it first said it and how many times in a row.
    // Outlives the cooldown: re-admission is not recovery, a served request is.
    entitlementDenial: /** @type {{ detail: string|null, since: number, count: number }|null} */ (null),
    // Bumped by each counted denial and never reset. A request carries the
    // value it was sent under, so an answer to one already in flight when a
    // denial was counted can neither count again nor clear a newer one.
    entitlementEpoch: 0,
    // Codex models this account's ChatGPT plan refused, by model exactly as sent
    // (see markModelDenied). Per model, because the plan still serves the
    // others. Ephemeral like the entitlement cooldown, and for the same reason.
    modelDenials: /** @type {Map<string, ModelDenial>} */ (new Map()),
    // Plays entitlementEpoch's part for these denials: bumped by each counted
    // one, and each entry keeps the value that counted it.
    modelDenialEpoch: 0,
    // Model families this account's plan answers with "usage credits are
    // required", by family (see markFamilyRefused). Kept across restarts, like
    // subscriptionLost: it is a fact about the plan, not a passing observation.
    familyRefusals: /** @type {Record<string, FamilyRefusal>} */ (Object.create(null)),
    familyRefusalEpoch: 0,
    // The account's own routing proxy could not be reached (see
    // markRoutingFailed). Ephemeral for the same reason: a live observation.
    routingFailedUntil: /** @type {number|null} */ (null),
    // Upstream answered 401 to this account's API key (see
    // markCredentialRejected). Ephemeral like the two above. The count is of
    // consecutive rejections and sets the length of the next hold; a response
    // that is not an error resets it.
    credentialRejectedUntil: /** @type {number|null} */ (null),
    credentialRejections: 0,
    // Upstream billing refused this account (see markBillingRejected).
    // Ephemeral like the holds above: a restart forgets it, and the next
    // request asks upstream again. `billingHold` says which kind it is ('credit'
    // until the credit cycle renews, 'cooldown' for the back-off), and the count
    // is of consecutive refusals, reset by a served completion.
    billingRejectedUntil: /** @type {number|null} */ (null),
    billingHold: /** @type {'credit'|'cooldown'|null} */ (null),
    billingRejections: 0,
    // Storm control (see admit/release): in-flight upstream requests and the
    // time this account last became the current one (starts a ramp window).
    inFlight: 0,
    paced: 0,
    // Outside-spend attribution (see beginActivity/endActivity): how many
    // requests have been dispatched to this account, and how many are still
    // open. Unlike inFlight, a request stays open until its response has fully
    // ended — a stream spends quota long after its headers arrived.
    activitySeq: 0,
    activityOpen: 0,
    activityEndedAt: 0,
    rampStartedAt: null,
    // Rate-limit pause (see pauseAccount): a short window during which new
    // requests wait in admit() rather than flooding — set from a 429's
    // retry-after. Distinct from `throttled`/rateLimitedUntil: it does NOT
    // make the account unavailable, so selection never rotates away from it.
    pausedUntil: null,
    // When this account's token was last successfully refreshed. Gates forced
    // (post-401) refreshes so a burst of stale in-flight requests can't rotate
    // the refresh-token family once per request — see ensureTokenFresh.
    _lastRefreshAt: null,
    // The refresh token upstream last rejected as invalid, if it is still the
    // one we hold — see the dead-token guard in ensureTokenFresh.
    _deadRefreshToken: null,
    // Until when (epoch ms) this account's refreshes are held: every refresh
    // token's, when the token endpoint asked with a 429 not to be asked again,
    // or only _refreshHeldToken's, after a 400/401/403 that kept it — see
    // ensureTokenFresh and refreshHeldUntil.
    _refreshHeldUntil: /** @type {number|null} */ (null),
    // The refresh token a kept 400/401/403 holds, compared by value as the
    // dead-token guard is, so a different one is tried at once; null while the
    // hold is a 429's, which holds them all.
    _refreshHeldToken: /** @type {string|null} */ (null),
    // Whether the token it holds was minted by the token endpoint for this
    // process — a renewal here, not one taken from the store. Only such a token
    // is fresh enough to store on callback.net (credential-sync.js). Never
    // persisted, so false at every launch, and false again whenever tokens
    // arrive from elsewhere (updateAccountTokens).
    _minted: false,
    // Why the last token refresh failed ({ at, reason, status }), until one
    // succeeds or tokens arrive from elsewhere: the client is told this when
    // the account is then refused (server.js refusalMessage). Never persisted.
    _lastRefreshFailure: /** @type {{ at: number, reason: string, status: any } | null} */ (null),
  };
}

// Does a declared `models` entry name `model`? The declared side may carry a
// trailing [Nm] context-length suffix (e.g. "deepseek-v4-pro[1m]"); we match it
// against a bare request too. Shared by _accountOwnsModel's two lookups so the
// predicate can't drift.
function modelMatches(declared, model) {
  return declared === model || declared.replace(/\[\d+m\]$/, '') === model;
}

// A representative model for a route's own globs, used to report what that route
// does right now (which accounts may serve it, and which one it would pick).
// Taken from the route object rather than looked up by name, so two routes
// sharing a name are still each described by their own globs.
function sampleModelFor(route) {
  return route.match[0].replace(/\*/g, '') || 'model';
}

/**
 * Normalize the `advisorEligibility` setting to a mode.
 *
 *   'strict' / absent → the account must be eligible for the advisor's model as
 *                       well as the request's (#98). The default.
 *   'prefer'          → the advisor's model stops being a filter when honouring
 *                       it would leave part of the fleet unused (see
 *                       _advisorForSelection).
 * Anything else is 'strict'. Unlike distributeSessions there is no generous
 * reading of a typo here: 'prefer' lets an account that is not routed for the
 * advisor's family serve it, so it is only ever entered by name. Said once,
 * naming the value, so the operator is not left believing it took.
 */
const warnedAdvisorValues = new Set();

/** @param {unknown} setting  @returns {'strict'|'prefer'} */
export function advisorEligibilityMode(setting) {
  if (setting == null) return 'strict';
  const value = typeof setting === 'string' ? setting.trim().toLowerCase() : null;
  if (value === 'strict' || value === 'prefer') return value;
  const shown = safeLine(JSON.stringify(setting) ?? String(setting), 64);
  if (!warnedAdvisorValues.has(shown)) {
    warnedAdvisorValues.add(shown);
    console.warn(`[TeamClaude] advisorEligibility: unrecognised value ${shown}, using "strict" (valid: "strict", "prefer")`);
  }
  return 'strict';
}

/**
 * The unavailableReason values under which a manually pinned session's requests
 * fail upstream rather than being served: a pin never fails over, so session
 * advice reports such a pin as unavailable ahead of every other check.
 */
const PIN_NOT_SERVED = new Set(['throttled', 'exhausted', 'error', 'upstream-rejected', 'credits-required']);

export class AccountManager {
  /**
   * @param {Array<Object>} accounts  config entries, credentials resolved
   * @param {number|Object<string, number>} [switchThreshold]  one number, or per bucket with a `default`
   * @param {Object} [opts]
   * @param {Function} [opts.refreshFn]
   * @param {(account: Record<string, any>, refresh: () => Promise<any>, info: { force: boolean }) => Promise<any>} [opts.refreshCoordinator]  wraps every token refresh (credential-sync.js takes it through a shared lock); the default just refreshes. Resolving null keeps the current token: nothing is written and nothing is announced
   * @param {Function} [opts.codexRefreshFn]
   * @param {Function} [opts.grokRefreshFn]
   * @param {number} [opts.throttleProbeFloorMs]
   * @param {number} [opts.familyStaleMs]
   * @param {number} [opts.statusStaleMs]
   * @param {number} [opts.forcedRefreshFloorMs]
   * @param {Array<Object>} [opts.routes]
   * @param {Object} [opts.ramp]  the config's `stormRamp`, checked by stormRampSettings
   * @param {boolean|string} [opts.distributeSessions]
   * @param {Object} [opts.adaptive]
   * @param {Object} [opts.sessionTracker]
   * @param {Object} [opts.expiryRouting]
   * @param {Object} [opts.affinity]  the `affinity` config block (see AFFINITY_DEFAULTS)
   * @param {boolean} [opts.preferSoonestWeeklyReset]  earliest-deadline-first rotation (see setPreferSoonestWeeklyReset)
   * @param {boolean} [opts.switchOnSessionReset]  move to an account whose 5h window just reset (see setSwitchOnSessionReset)
   * @param {Object} [opts.sessionAdvice]
   * @param {string} [opts.advisorEligibility]  'strict' (default) or 'prefer'
   * @param {{ host: string, port: number }|null} [opts.listener]  this server's own address, so an accounts[].routing that points back at it is refused (see accountRouting)
   * @param {import('./event-log.js').EventLog} [opts.events]  the event log to record into (a fresh one when omitted)
   * @param {UsageHistory} [opts.usageHistory]  the day-by-day usage history to book into (a fresh one when omitted)
   */
  constructor(accounts, switchThreshold = 0.98, { refreshFn = refreshAccessToken, codexRefreshFn = refreshCodexToken, grokRefreshFn = refreshGrokToken, refreshCoordinator = (_account, refresh, _info) => refresh(), throttleProbeFloorMs, familyStaleMs, statusStaleMs, forcedRefreshFloorMs = FORCED_REFRESH_FLOOR_MS, routes, ramp, distributeSessions = false, adaptive, sessionTracker, expiryRouting, sessionAdvice, affinity, preferSoonestWeeklyReset = false, switchOnSessionReset = true, advisorEligibility, listener = null, events, usageHistory } = {}) {
    // What the dashboard's Logs page reads (event-log.js). One per manager, so
    // each proxy in a process keeps its own; the server and the login flows
    // record into the same one.
    this.events = events ?? new EventLog();
    // What the dashboard's Insights page reads (usage-history.js), booked in
    // recordTokenUsage. One per manager for the same reason as the log.
    this.usageHistory = usageHistory ?? new UsageHistory();
    this.traffic = new RequestTraffic();
    // The Codex reset-credit expiries already announced in the log, per account,
    // so each credit is said to be expiring once rather than on every read.
    /** @type {WeakMap<object, Set<number>>} */
    this._creditExpiryAnnounced = new WeakMap();
    // How long a just-minted token is trusted against a forced refresh.
    this._forcedRefreshFloorMs = forcedRefreshFloorMs;
    // Injectable for tests (mirrors Prober's probeFn); defaults to the real
    // OAuth token refresh. One per provider: each mints tokens at its own
    // endpoint with its own client id.
    this._refreshFns = { anthropic: refreshFn, codex: codexRefreshFn, grok: grokRefreshFn };
    this._refreshCoordinator = refreshCoordinator;
    // Kept for accounts added at runtime, which go through the same guard.
    this.listener = listener;
    this.accounts = accounts.map((acct, index) => makeAccount(acct, index, listener));
    this.currentIndex = 0;
    /** @type {Record<string, any>|null} */
    this._manualAccount = null;
    // Session awareness (issue #109). The tracker is always on (passive — it just
    // observes the x-claude-code-session-id header for the status readout).
    // `distributeSessions` gates the behavioural change: keep each session on its
    // account for cache reuse, but spread NEW sessions across equal-priority
    // accounts by load instead of funnelling them all onto the current one.
    /** @type {SessionTracker} */
    this.sessionTracker = sessionTracker || new SessionTracker();
    // Sessions the operator moved onto a named account (`teamclaude switch
    // --session`, issue #543). Applied by the request path like a TC_ACCT pin;
    // nothing in selection reads it.
    /** @type {SessionPins} */
    this.sessionPins = new SessionPins();
    // Which conversations were already asked to compact ahead of a switch
    // (`compactBeforeSwitch`, issue #709). Kept here because this object is the
    // one thing the base listener and every MITM tunnel listener share, so
    // there is one record per fleet. Empty and unread unless the setting is on.
    /** @type {CompactAsks} */
    this.compactAsks = new CompactAsks();
    // Session id -> when its move advice may speak again, after a move or a
    // decline (see noteAdviceCooldown). Runtime only, like the pins beside it.
    /** @type {Map<string, number>} */
    this.adviceCooldowns = new Map();
    // 'off' | 'even' | 'adaptive' | 'affinity' | 'drain' | 'load' | 'remaining'. `distributeSessions`
    // stays a boolean beside it ("is distribution on at all") because the status
    // readout, the TUI header and the remote dashboard all ask only that
    // question. 'drain' answers no: it routes sessions as 'off' does.
    this.distributionMode = distributionMode(distributeSessions);
    this.distributeSessions = distributesSessions(this.distributionMode);
    // Drain mode's per-scope resting place for requests that do not follow the
    // shared cursor: a model family ranked on its own weekly window, or a
    // request the current account cannot serve. Keyed like routeCursors
    // (_cursorKey, so namespaced by provider) → account index. Kept apart from
    // routeCursors because every selection path writes those, the session
    // drain included, and a reload clears them; this one holds only what drain
    // mode itself chose, so its no-flap rule has a stable incumbent to keep.
    /** @type {Map<string, number>} */
    this._drainHolders = new Map();
    // Adaptive burn rate and tolerated concurrency are inferred from live
    // traffic. Plan size is authoritative OAuth profile metadata, not a learned
    // estimate. Learners are constructed unconditionally so enabling adaptive
    // mode at runtime can use observations already collected in this process.
    this.burnRateLearner = new BurnRateLearner(adaptive);
    this.outsideSpend = new OutsideSpendTracker();
    // Hands out stamps no other reading can equal (see _activityStamp).
    this._busyStamp = 0;
    this.concurrencyLearner = new ConcurrencyLearner(adaptive);
    // Read off the adaptive settings by _applyAdaptiveSettings, here and on
    // every reload (setAdaptive); declared here for their types.
    /** @type {'burndown'|'pressure'} */
    this.scoring = 'burndown';
    /** @type {boolean} */
    this.pressureFiveHour = false;
    /** @type {number} */
    this.fiveHourSoftMargin = 0;
    this._applyAdaptiveSettings();
    // The stored quota series behind the fleet forecast (#550). Empty until the
    // server loads its file (index.js) or samples accumulate; the manager only
    // samples into it and reads it, the file I/O lives with the caller.
    /** @type {QuotaSeries} */
    this.quotaSeries = new QuotaSeries();
    /** @type {{ series: QuotaSeries, key: string, timeline: FleetTimelineStatus|null, value: import('./fleet-forecast.js').FleetForecast|null, state: { reason: import('./fleet-forecast.js').FleetForecastReason, covered: number, eligible: number } }|null} */
    this._fleetForecastCache = null;
    // The last adaptiveStats() a status read computed, and when. Time is the
    // only thing that invalidates it (see _adaptiveStatsCached).
    this._adaptiveStatsCache = null;
    // Sessions still being drained after distribution was turned off (see
    // setDistributeSessions). null = not draining; a Set of session ids otherwise.
    this._drainingSessions = null;
    // Ephemeral per-route manual pins (routeName → account index). Not persisted:
    // like the global manual switch (currentIndex) these are runtime overrides that
    // bias selection for a route's models and reset on restart. A pinned account
    // that becomes ineligible is skipped — routing falls back to best-available.
    this.routePins = new Map();
    // Selection cursor per route (routeName → account index; '' when no route
    // matches). A single global cursor reads traffic that alternates between
    // routes as a rotation: the cursor sits on the other route's account, that
    // account fails this model's route check, and selection "switches" away from
    // it. Each such switch arms the ramp below, so steady interleaved traffic
    // holds both accounts at the ramp floor while nothing has failed over.
    this.routeCursors = new Map();
    /** Rotation for requests that carry no session id; separate from the shared
     *  cursor so turning it never moves a running session's account.
     *  @type {number} */
    this._untaggedCursor = 0;
    // One cursor per provider. `currentIndex` is a single slot, and a request
    // only another provider can serve would otherwise drag it across: a Codex
    // request moved it onto a Codex account and the next Anthropic request moved
    // it straight back, flapping the TUI's current-account marker and re-arming
    // storm control on every alternation. A provider partition is the purest
    // form of "barred for THIS request only" — an Anthropic account serves every
    // Anthropic request perfectly well — so it must not move the fleet, exactly
    // as a spent family bucket does not (#276).
    this.providerCursors = new Map();
    this.switchThreshold = switchThreshold;
    // 'strict' | 'prefer': whether an advisor request's second model filters
    // the fleet or merely describes it (see _advisorForSelection).
    this.setAdvisorEligibility(advisorEligibility);
    // The last advisor request whose advisor model left part of the fleet out,
    // for the status readout: { model, eligible, of, at }. Null once an advisor
    // request finds the two sets equal again. The log line is throttled and
    // scrolls away; this is what an operator reading status later still sees.
    /** @type {{ model: string, eligible: number, of: number, at: number }|null} */
    this._advisorNarrowing = null;
    this._advisorNarrowLogAt = 0;
    this.setRoutes(routes);
    // Monotonic across every observation, so a stamp read under one move never
    // matches another. Live before the settings, since turning the knob on
    // takes a reading.
    this._obsGen = 0;
    this.setExpiryRouting(expiryRouting);
    /** The `affinity` block as resolved by setAffinity (see AFFINITY_DEFAULTS).
     *  @type {{ nearResetMinutes: number, weeklyHeadroom: number }} */
    this.affinity = { ...AFFINITY_DEFAULTS };
    this.setAffinity(affinity);
    this.setPreferSoonestWeeklyReset(preferSoonestWeeklyReset);
    this.setSwitchOnSessionReset(switchOnSessionReset);
    /** @type {SessionAdviceConfig} */
    this.sessionAdviceConfig = normalizeSessionAdvice(sessionAdvice);
    // The rollover mechanism's whole state for the sticky current account: one
    // observation, { idx, windows: name → reset }, of the account traffic was
    // resting on when a request last arrived to find it there. Null while the
    // knob is off: nothing writes one then and none survives the transition.
    /** @type {Observation|null} */
    this._currentObs = null;
    // Throttle for the held-rollover line, keyed by (account index, WINDOW,
    // reason). Keying by the request bucket would let two windows that share one
    // bucket silence each other; keying by session id is unbounded, since that
    // id is a client-supplied header.
    this._rolloverHeldLogAt = new Map();
    // Storm control: when rotation switches to a fresh account, a burst of
    // in-flight requests (e.g. dozens of agents failing over together) would all
    // hit it at once and instantly throttle it — cascading down the fleet
    // (issue #84). admit() caps concurrent requests to a just-switched account
    // and ramps the cap up over a short window, so the first few reveal whether
    // it's also near-exhausted before the whole herd commits. Reload uses the
    // same validation as startup.
    this.ramp = stormRampSettings(ramp);
    // When every account reads as over-quota we would otherwise refuse locally
    // forever (a stale cached utilization is never re-validated because no
    // request is ever sent). Instead, allow one real upstream probe at most this
    // often to refresh the cached quota. See _selectProbe.
    this.probeIntervalMs = 60_000;
    this._nextProbeAt = 0;
    // Fallback episodes, keyed by selection scope (`_cursorKey(model, null,
    // provider)`) → Map<account, { model, provider, paid, hopOnly, usedMinorAt,
    // advisors, preferred }>.
    // Scoped because availability is: with every Fable bucket spent and Opus
    // fine, the Fable scope is on the fallback while the Opus scope is not, and
    // one fleet-wide marker had each Opus request "end" the episode and each
    // Fable request restart it — a log pair and a ramp restart per request.
    // The entry names its account by reference, not by index: removing an
    // account renumbers the rest (see removeAccount), and an index would then
    // hang a "billing" mark on whichever account slid into the slot. A removed
    // account simply stops matching and its episode ends (see _sweepFallback).
    // `paid` says whether the pick is billing — at 100% or upstream-rejected —
    // or merely past its switch threshold on quota it still has for free.
    // Bookkeeping for logs, status and the ramp trigger only; no routing
    // decision reads it. See _selectFallback.
    this._extraUsage = new Map();
    // Minimum time a 429 hold is respected verbatim before a throttled account
    // becomes probe-eligible (see _isProbeable). Long enough to honor a genuine
    // retry-after, short enough that a stale hold cannot pin the fleet.
    this.throttleProbeFloorMs = throttleProbeFloorMs
      ?? (Number(envVar('THROTTLE_PROBE_FLOOR_MS')) || 60_000);
    // How long a SPENT family (Fable/Sonnet) weekly reading is trusted before it
    // is cleared for revalidation (see _clearExpiredQuotas). Long enough that a
    // genuinely spent bucket costs at most one rejected request per account per
    // window, short enough that a stale reading cannot lock a family out for the
    // rest of the weekly window.
    this.familyStaleMs = familyStaleMs
      ?? (Number(envVar('FAMILY_STALE_MS')) || 30 * 60_000);
    // Same discipline for the upstream `unified-status`: it is a snapshot of one
    // response, not a subscription, so nothing revalidates it while the account
    // sits idle and acting on an old `rejected` would bar an account whose quota
    // reset hours ago. Past this it is dropped and the local buckets decide.
    this.statusStaleMs = statusStaleMs
      ?? (Number(envVar('STATUS_STALE_MS')) || 30 * 60_000);
  }

  /**
   * The utilization at which a given quota bucket takes an account out of
   * rotation. One number governed every bucket, which conflates two different
   * risks: 98% of a 5-hour window that refills in two hours is a nuisance, while
   * 98% of a weekly window with six days left means the account is spent for the
   * rest of the week. An operator who wants to rotate off the weekly bucket
   * earlier than the 5-hour one had no way to say so.
   *
   * `switchThreshold` therefore accepts either form:
   *
   *   "switchThreshold": 0.98
   *   "switchThreshold": { "default": 0.98, "unified7d": 0.9 }
   *
   * Bucket keys are the quota field names (unified5h, unified7d, unified7dFable,
   * unified7dSonnet, tokens, requests). Anything unlisted takes `default`, so a
   * bare number behaves exactly as it always has.
   *
   * An individual account can override this fleet setting with its own
   * `accounts[].switchThreshold` (issue #409 — mixed plans, mixed extra-usage
   * settings, want different rotation points). Same two shapes, and the same
   * resolution order one level down: the account table's entry for THIS
   * bucket, else the account's own `default` (or bare number), else the fleet
   * value resolved above. So an account table with no `default` only overrides
   * the buckets it lists — it does not opt the account out of the fleet
   * setting for every OTHER bucket. `resolveSwitchThreshold` is shared with the
   * status renderer and the attach-mode TUI so a value read off the wire agrees
   * with the value the live gate used.
   *
   * Still a rotation PREFERENCE, exactly like the fleet value: the
   * all-exhausted revalidation probe can override it the same way. That is
   * what keeps it a different setting from the hard `accounts[].maxUsage` cap
   * — see capFor.
   * @param {string} bucket
   * @param {any} [account]
   */
  thresholdFor(bucket, account = null) {
    return resolveSwitchThreshold(account?.switchThreshold, bucket, this._fleetThresholdFor(bucket));
  }

  /** The fleet-wide threshold for one bucket, ignoring any per-account
   * override — thresholdFor()'s fallback, and what an account with no
   * `switchThreshold` of its own resolves to.
   * @param {string} bucket */
  _fleetThresholdFor(bucket) {
    const t = this.switchThreshold;
    if (typeof t === 'number') return t;
    if (t && typeof t === 'object') {
      const v = t[bucket] ?? t.default;
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    }
    return DEFAULT_SWITCH_THRESHOLD;
  }

  /** The single number that best represents the configured threshold, for the
   * places that show one (status header, TUI settings row). */
  get effectiveThreshold() {
    return this.thresholdFor('default');
  }

  /**
   * A per-account usage cap, or null when that bucket is uncapped.
   *
   * `switchThreshold` is a rotation preference: at that level the fleet PREFERS
   * another account, but the all-exhausted probe path deliberately overrides it,
   * because a threshold decision can rest on a stale reading and refusing
   * forever is worse than one revalidating request. A budget is not that. An
   * operator who says "this account stops at 60% of its weekly" wants zero
   * requests past 60%, so `accounts[].maxUsage` is a separate, harder setting —
   * see capExceeded.
   *
   * Same shapes as switchThreshold, per account:
   *
   *   "maxUsage": 0.6
   *   "maxUsage": { "unified5h": 0.6, "unified7d": 0.6, "unified7dFable": 0.8 }
   *
   * Bucket keys are the quota field names (unified5h, unified7d, unified7dFable,
   * unified7dSonnet, tokens, requests). A bare number caps every bucket; in the
   * map form, a bucket that is neither listed nor covered by `default` is
   * uncapped, so a cap is only ever what was asked for.
   */
  capFor(bucket, account) {
    return resolveMaxUsage(account?.maxUsage, bucket);
  }

  /**
   * Whether a bucket's reading has reached its cap. A cap of 0 is a hard stop:
   * it is reached with any reading, and with none, since no request may be
   * sent to learn one. `maxUsage: 0` and `{ "default": 0 }` are the same cap.
   * @param {number|null} cap
   * @param {unknown} used
   */
  _atCap(cap, used) {
    if (cap == null) return false;
    if (cap <= 0) return true;
    return typeof used === 'number' && used >= cap;
  }

  /**
   * The bucket that has reached this account's cap for `model`, or null.
   *
   * The shared buckets (unified5h, unified7d) cap every request; a family bucket
   * caps only the family it meters, so a Fable cap stops Fable and leaves Opus
   * alone. Both apply: a Fable request is capped by whichever binds first.
   *
   * @param {Record<string, any>} account
   * @param {string|null} [model]
   */
  capExceeded(account, model = null) {
    // The money cap first: it is the budget the usage caps exist to protect.
    // Past it the account is held to its included quota, as if every bucket
    // this request meters had a hard cap of 1.0 — see _spendCapBinds. `spend`
    // is the upstream month-to-date record, refreshed only by the quota probe
    // (prober.js, on its interval) and the TUI's `p` refresh — a response
    // carries no spend figure — so the cap binds within one probe interval of
    // the figure being reached, and a new month lifts it on the next reading
    // by itself.
    if (this._spendCapBinds(account, model)) return 'spend';
    if (account?.maxUsage == null) return null;
    const q = account.quota;
    // Same reason _isNearQuota does this first: a window that has already reset
    // must not read as capped on a value that no longer applies.
    this._clearExpiredQuotas(account);

    const cap5h = this.capFor('unified5h', account);
    if (this._atCap(cap5h, q.unified5h)) return 'unified5h';

    // The shared weekly bucket caps every request, family requests included:
    // family spend meters into BOTH its own bucket and the shared one (#175), so
    // a budget written against the shared weekly is one that Fable can overrun
    // if only the governing bucket is checked. This is not _isNearQuota's rule —
    // a threshold gates on the governing bucket alone — but a threshold is a
    // preference and a cap is a total.
    const capWeekly = this.capFor('unified7d', account);
    if (this._atCap(capWeekly, q.unified7d)) return 'unified7d';

    // …and on top of it, the family bucket that meters THIS model, when the
    // family has one. A Fable cap stops Fable and leaves Opus alone.
    const family = this._familyCapBucket(account, model);
    if (family) return family;

    const backend = backendWindowsOver(q, key => this.capFor(key, account))[0];
    if (backend) return backend.bucket;

    const tokensCap = this.capFor('tokens', account);
    if (tokensCap != null && q.tokensLimit != null && q.tokensRemaining != null
      && 1 - q.tokensRemaining / q.tokensLimit >= tokensCap) return 'tokens';

    const requestsCap = this.capFor('requests', account);
    if (requestsCap != null && q.requestsLimit != null && q.requestsRemaining != null
      && 1 - q.requestsRemaining / q.requestsLimit >= requestsCap) return 'requests';

    return null;
  }

  /**
   * Whether this account has spent its money cap (accounts[].maxSpend) this
   * month. Says nothing about a request: see _spendCapBinds for that.
   * @param {Record<string, any>} account
   */
  _spendCapReached(account) {
    return account?.maxSpend != null && spendCapReached(account.maxSpend, account.quota?.spend);
  }

  /**
   * Whether the money cap bars a request for `model` on `account`.
   *
   * The cap is on what the account BILLS, and a request served from included
   * subscription quota bills nothing. So past the cap the account is held to
   * that quota for the rest of the month — as if it had a hard `maxUsage` of
   * 1.0 on every bucket the request meters — and serves only a request that is
   * provably free: the shared 5-hour and shared weekly readings both known and
   * under 1.0, plus, for a model with its own family bucket (Fable, Sonnet, or
   * a route's `bucket`), that bucket under 1.0 too, since family spend meters
   * into both (#175) — a family bucket the plan does not report leaves the
   * shared ones to govern (see _familySpendCapBinds). With no model (a status read) only the
   * shared buckets are judged, as the maxUsage path does.
   *
   * Unknown is never proof a request is free, so a missing reading binds:
   * expired windows are cleared first, so a reading past its reset is unknown
   * rather than an old number, and a fresh upstream `rejected` binds too. The
   * one absence that does not bind is a stated one: a plan that meters no
   * weekly window (`weeklyWindowStated === false`, a Team seat) has no weekly
   * quota to run past, and one that meters no session window
   * (`sessionWindowStated === false`) has no 5-hour quota to run past. The usage probe's spend record carries no "billing
   * right now" flag — the overage-status headers are not kept (see server.js)
   * — so the buckets are the only evidence, and utilization reaching 1.0 is
   * what overage looks like in them.
   *
   * The margin is 1.0, not the switch threshold: under the threshold is a
   * rotation preference, under 1.0 is free. The slack is no wider than the
   * dollar figure's: readings come from responses and the probe, so what can
   * still bill is a request in flight when a bucket fills, or a reading that
   * drifted since the last one.
   *
   * @param {Record<string, any>} account
   * @param {string|null} [model]
   */
  _spendCapBinds(account, model = null) {
    if (!this._spendCapReached(account)) return false;
    this._clearExpiredQuotas(account);
    const q = account.quota;
    if (q.unifiedStatus === 'rejected') return true;
    if (q.unified5h != null ? !underOne(q.unified5h) : q.sessionWindowStated !== false) return true;
    if (q.unified7d != null ? !underOne(q.unified7d) : q.weeklyWindowStated !== false) return true;
    return this._familySpendCapBinds(account, model);
  }

  /** The family half of _spendCapBinds: whether `model`'s own weekly bucket, if
   * it has one, is spent on an account past its money cap. Callers have already
   * established the cap is reached and cleared expired windows.
   *
   * A null family reading does not bind, unlike a null shared one: most plans
   * meter no Sonnet (or Fable) bucket at all, and an expired one has reset, so
   * either way the shared buckets — already required known and under 1.0 —
   * govern the request, as they do in _isNearQuota. Treating null as spent
   * would bar a whole family on every plan without its bucket for the month.
   * The probe that maxSpend requires reads every family bucket the plan has.
   * A learned scoped weekly bucket for the family counts too, as it does in
   * _governingWeekly: spent, it is overage like any other.
   * @param {Record<string, any>} account
   * @param {string|null} model
   */
  _familySpendCapBinds(account, model) {
    const key = this._weeklyBucketFor(model);
    const v = account.quota[key];
    if (key !== 'unified7d' && v != null && v >= 1) return true;
    const scoped = this._scopedWeekly(account, model)?.utilization;
    return scoped != null && scoped >= 1;
  }

  /** The family weekly bucket that has reached its cap for `model`, or null —
   * or 'spend' when the account is past its money cap and that bucket is not
   * provably free (see _spendCapBinds). The advisor check needs this narrower
   * form: the shared buckets were already decided for the executor model, and
   * only the advisor's own family is new.
   * @param {Record<string, any>} account
   * @param {string|null} model
   */
  _familyCapExceeded(account, model) {
    if (this._spendCapReached(account)) {
      this._clearExpiredQuotas(account);
      if (this._familySpendCapBinds(account, model)) return 'spend';
    }
    if (account?.maxUsage == null) return null;
    // As in capExceeded: _withoutAdvisorCapped asks before expired windows are
    // cleared, and a window that has reset is never capped on the old reading.
    this._clearExpiredQuotas(account);
    return this._familyCapBucket(account, model);
  }

  /** The family weekly bucket metering `model` that is at its cap, or null:
   * the family's dedicated bucket, or without one the learned scoped weekly
   * for the family against the weekly cap, as _governingWeekly reads them.
   * @param {Record<string, any>} account
   * @param {string|null} model */
  _familyCapBucket(account, model) {
    const key = this._weeklyBucketFor(model);
    if (key !== 'unified7d') return this._atCap(this.capFor(key, account), account.quota[key]) ? key : null;
    const scoped = this._scopedWeekly(account, model)?.utilization;
    return scoped != null && this._atCap(this.capFor('unified7d', account), scoped) ? 'scopedWeekly' : null;
  }

  /**
   * The cap that bars this request from `account`, or null: the executor's
   * caps and, when the request declares one, the advisor model's own family
   * cap. For the paths that pick an account without unavailableReason — the
   * exhausted-fleet probe, the paid fallback, the all-unavailable revival, a
   * pin, the re-check after admission — so a cap binds on every path a request
   * can take. Returns 'spend' when the money cap binds on the executor's
   * buckets or the advisor's family, and 'model-unsupported' while the
   * account's plan is refusing this model (see markModelDenied). Under
   * `advisorEligibility: "prefer"` the advisor is a preference rather than a
   * requirement, so only the executor's caps apply.
   *
   * @param {Record<string, any>} account
   * @param {string|null} [model]
   * @param {string|null} [advisorModel]
   */
  capBars(account, model = null, advisorModel = null, { pinned = false, recheckFamily = false } = {}) {
    advisorModel = this._advisorOn(account, advisorModel);
    return this.capExceeded(account, model)
      || (advisorModel && this.advisorEligibility !== 'prefer' ? this._familyCapExceeded(account, advisorModel) : null)
      // Not a cap, but the same kind of bar, needed on the same paths: these
      // are the paths that skip unavailableReason, which also checks it.
      || (this._modelDenied(account, model) ? 'model-unsupported' : null)
      // Not for a pin: the operator named the account, so the request goes to
      // it and upstream gives its own answer, and a served one ends the hold.
      || (!pinned && !recheckFamily && (this._familyRefused(account, model) || this._familyRefused(account, advisorModel))
        ? 'credits-required' : null);
  }

  /**
   * Why a hard pin (TC_ACCT, a session pin) to `account` is not forwarded, or
   * null when it is: a subscription of another provider, or a capBars bar. The
   * pinned branch of forwardRequest (server.js) applies exactly this.
   * @param {Record<string, any>} account
   * @param {string|null} [model]
   * @param {string|null} [advisorModel]
   * @param {string} [provider]
   */
  pinBars(account, model = null, advisorModel = null, provider = DEFAULT_PROVIDER) {
    if (!canServeProvider(account, provider)) return 'provider';
    return this.capBars(account, model, advisorModel, { pinned: true });
  }

  /** Start (or restart) the ramp window for an account that just became current,
   * so a failover burst is paced onto it rather than all landing at once. */
  _beginRamp(account) {
    if (account && this.ramp.enabled) account.rampStartedAt = Date.now();
  }

  /**
   * Move the cursor. A move to another account releases this provider's manual
   * choice (setCurrentAccount): rotation left it, so it no longer outranks
   * anything. A walk that re-ranks and lands on the same account moved nothing
   * and releases nothing.
   * A reading is taken where a request finds traffic resting, never where a
   * selection aims it, so no caller of this method owes one. `_firstSightOn`
   * restores a held roll to its own account, and otherwise writes where
   * nothing is lost.
   */
  _setCurrent(account) {
    if (this._manualAccount && account !== this._manualAccount
        && (this._selectingProvider == null || this._selectingProvider === providerOf(this._manualAccount))) this._manualAccount = null;
    this.currentIndex = account.index;
    // A move made by an operator or a poll names the provider cursor of the
    // account it lands on. A move inside a selection walk does not: the walk
    // records where it left the slot once it is done (see getActiveAccount),
    // and a borrowed walk that picks a shared API key — which reads as the
    // default provider — would otherwise overwrite the OWNER's cursor here.
    if (this._selectingProvider == null) this.providerCursors.set(providerOf(account), account.index);
    if (!this.expiryRouting.enabled || !this.expiryRouting.preempt) return;
    this._firstSightOn(this._currentObs ??= newObservation(), account);
  }

  // Entry IDs, never credentials, names or positions. Ambiguous IDs are not
  // identities even if only one of the duplicate entries is currently enabled.
  //
  // A disabled account is still an identity. Disabling one leaves the pins on
  // it in place while the server runs (every placement path skips an account
  // that is not available and writes nothing), so a pin saved or restored while
  // its account is disabled is the same dormant pin, and is there again when
  // the account is enabled.
  exportAffinityState() {
    const identities = this._affinityAccounts();
    return this.sessionTracker.exportAffinity(index => {
      const account = this.accounts[index];
      return account && identities.get(account.id) === account
        ? { id: account.id, provider: providerOf(account) } : null;
    });
  }

  /** @param {unknown} snapshot */
  restoreAffinityState(snapshot) {
    const identities = this._affinityAccounts();
    this.sessionTracker.restoreAffinity(snapshot, ref => {
      const account = identities.get(ref.id);
      return account && providerOf(account) === ref.provider ? account.index : null;
    });
    // Nothing survives the knob being off, as setExpiryRouting applies it.
    const { enabled, preempt } = /** @type {{enabled: boolean, preempt: boolean}} */ (this.expiryRouting);
    if (!enabled || !preempt) this.sessionTracker.clearObservations();
  }

  _affinityAccounts() {
    /** @type {Map<string, any>} */
    const identities = new Map();
    const seen = new Set();
    for (const account of this.accounts) {
      if (typeof account.id !== 'string' || !account.id) continue;
      if (seen.has(account.id)) { identities.delete(account.id); continue; }
      seen.add(account.id);
      identities.set(account.id, account);
    }
    return identities;
  }

  /**
   * Make the account at `index` current on an operator's say-so: the TUI's 's'
   * and the /teamclaude/switch endpoint are the same act by two routes.
   */
  setCurrentAccount(index) {
    const account = this.accounts[index];
    if (!account) return false;
    this._setCurrent(account);
    this._manualAccount = account;
    // Every manual switch comes through here (POST /teamclaude/switch from the
    // dashboard, the CLI and attach mode; the TUI's switch key; MCP), so it is
    // recorded here, once, saying whether rotation will actually use it.
    const { eligible, reason } = this.eligibility(index);
    this.events.add({
      kind: 'control', type: 'switch', provider: providerOf(account), account: account.name,
      reason: eligible ? 'manual' : reason, message: `Switched to by hand${eligible ? '' : `: ${reason}, so rotation will not use it`}`,
    });
    return true;
  }

  /**
   * The operator's manual choice (setCurrentAccount) as the extra-usage
   * preference reads it, or null when it has no say in this request.
   *
   * Only consulted in a fleet where some account sets `preferExtraUsage`;
   * without one this answers null and a manual switch is exactly what
   * `_isManualChoice` makes of it: a hold against the automatic rankings while
   * the account is available, and nothing past its switch threshold.
   *
   * With the preference in the fleet there are two answers. `fallback: false`
   * when the chosen account can serve normally: the operator's choice is in
   * charge, so the preference stands aside (_preferredExtraUsage) and the
   * ordinary walk serves from it, except where new conversations do not read
   * the choice (_manualChoiceUnread): there this answers null and the
   * preference stays. `fallback: true` when it is past its threshold and is
   * itself one of the accounts the preference would spend on
   * (_preferredFallbackTier): the switch then keeps traffic on it rather than
   * on another preferred subscription. The switch never widens what may be
   * spent. A target without `preferExtraUsage`, one outranked by an API
   * account's priority, or one whose paid credits would be used while a
   * subscription still has included quota, gets null and rotation proceeds as
   * if no switch had been made.
   *
   * The choice counts only for the provider its account belongs to, and only
   * while that provider's cursor is still on it: `_setCurrent` releases
   * `_manualAccount` on a move to another account, and a cursor that left by a
   * path that does not go through `_setCurrent` is caught here.
   *
   * @param {Set<number>|null} exclude
   * @param {string|null} model
   * @param {string|null} advisorModel
   * @param {string} provider
   * @returns {{ account: Record<string, any>, paid: boolean, fallback: boolean }|null} */
  _manualSelection(exclude, model, advisorModel, provider) {
    if (!this.accounts.some(a => a.preferExtraUsage)) return null;
    const account = this._manualAccount;
    if (!account || providerOf(account) !== provider) return null;
    if (this.accounts[account.index] !== account
        || this._currentIndexForProvider(provider) !== account.index) return null;
    if (exclude?.has(account.index)) return null;
    if (this._isAvailable(account, model, advisorModel)) {
      return this._manualChoiceUnread(exclude, model, advisorModel, provider) ? null : { account, paid: false, fallback: false };
    }
    const tier = this._preferredFallbackTier(account, exclude, model, advisorModel, provider);
    return tier ? { account, paid: tier === 'paid', fallback: true } : null;
  }

  /**
   * Whether the operator's manual choice is one that new conversations do not
   * read, in a fleet with `preferExtraUsage`. With distributeSessions on they
   * are placed within the best priority tier, so an available choice that an
   * account of strictly higher priority outranks for this request takes no
   * new conversation; eligibility() reports such a switch as not taking
   * effect, asking without a model, so for a model a route keeps off that
   * account the two can differ.
   *
   * Such a choice does not set the preference aside (_manualSelection), or
   * new conversations would move off the preferred subscription onto the
   * higher-priority account's API capacity. And the preference's pick leaves
   * the cursor where it is (_activateFallback), as placement does, so the
   * recorded choice is still there if distribution is turned off.
   *
   * @param {Set<number>|null} exclude
   * @param {string|null} model
   * @param {string|null} advisorModel
   * @param {string} provider
   * @returns {boolean} */
  _manualChoiceUnread(exclude, model, advisorModel, provider) {
    const account = this._manualAccount;
    if (!this.distributeSessions || !account || !this.accounts.some(a => a.preferExtraUsage)) return false;
    if (providerOf(account) !== provider || this.accounts[account.index] !== account
        || this._currentIndexForProvider(provider) !== account.index) return false;
    if (exclude?.has(account.index) || !this._isAvailable(account, model, advisorModel)) return false;
    return !!this._outrankedByPriority(account, model, advisorModel, this._excludeOtherProviders(exclude, provider));
  }

  /**
   * Whether the `preferExtraUsage` preference applies to this request, as the
   * exclude set that confines selection to the preferred subscriptions, or
   * null when the request is routed as it would be without the key.
   *
   * It applies only when every one of these holds, in this order:
   *  - some account sets `preferExtraUsage` (otherwise nothing here runs);
   *  - the operator's manual choice is not in charge (_manualSelection);
   *  - no eligible route pin covers the request, since a pin outranks it;
   *  - some account can serve normally, and none of those is a subscription.
   *    A subscription under its threshold is always used first, and when
   *    nothing at all can serve there is no API capacity to go ahead of, so
   *    the ordinary exhausted-fleet fallback (_selectFallback) decides;
   *  - a preferred subscription qualifies (_preferredFallbackCandidates).
   *
   * So the only thing the preference ever changes is which of two is used
   * first: an API key or backend with normal capacity, or a preferred
   * subscription past its switch threshold.
   *
   * The returned set names every account but the candidates, the caller's own
   * exclusions included, so it replaces `exclude` rather than adding to it.
   *
   * @param {Set<number>|null} exclude
   * @param {string|null} model
   * @param {string|null} advisorModel
   * @param {string} provider
   * @returns {Set<number>|null} */
  _preferredExtraUsage(exclude, model, advisorModel, provider) {
    if (!this.accounts.some(a => a.preferExtraUsage)) return null;
    if (this._manualSelection(exclude, model, advisorModel, provider)) return null;
    const reachable = this.accounts.filter(a => !exclude?.has(a.index) && canServeProvider(a, provider));
    const pinned = this._pinnedAccountForModel(model, advisorModel);
    if (pinned && reachable.includes(pinned) && this._isAvailable(pinned, model, advisorModel)) return null;
    const normal = reachable.filter(a => this._isAvailable(a, model, advisorModel));
    if (!normal.length || normal.some(isSubscriptionAccount)) return null;
    const candidates = this._preferredFallbackCandidates(exclude, model, advisorModel, provider);
    if (!candidates.length) return null;
    const selected = new Set(candidates.map(a => a.index));
    return new Set(this.accounts.filter(a => !selected.has(a.index)).map(a => a.index));
  }

  /**
   * The subscriptions the preference may spend on for this request: the one
   * place the spending order of `preferExtraUsage` is decided. Selection, the
   * session pin, the manual switch, eligibility() and the episode sweep all
   * ask here, so none of them can spend what another would refuse.
   *
   * The order, cheapest first, and each step stops the ones after it:
   *  1. A subscription under its switch threshold. While one can serve, the
   *     answer is empty: normal rotation uses it.
   *  2. Included quota past the threshold (the `free` tier). If ANY reachable
   *     subscription has some, only those that also set `preferExtraUsage`
   *     are candidates. When the only free quota is on subscriptions without
   *     the key the answer is empty, so no preferred account is billed while
   *     quota already paid for is left; the default order then applies (API
   *     capacity first, and that free quota once the fleet is exhausted).
   *  3. Paid credits (the `paid` tier), on accounts with both
   *     `allowExtraUsage` and `preferExtraUsage`, only when step 2 found no
   *     free quota anywhere.
   *
   * Last, an API account or backend with a strictly lower `priority` number
   * than a candidate keeps its rank over it: a candidate must be at least as
   * preferred as the best account that can serve normally.
   *
   * Every hard gate is fallbackTier's: a disabled, cordoned, capped,
   * throttled or route-excluded account has no tier and is never a candidate.
   *
   * @param {Set<number>|null} exclude
   * @param {string|null} model
   * @param {string|null} advisorModel
   * @param {string} provider
   * @returns {Array<Record<string, any>>} */
  _preferredFallbackCandidates(exclude, model, advisorModel, provider) {
    if (!this.accounts.some(a => a.preferExtraUsage)) return [];
    const reachable = this.accounts.filter(a => !exclude?.has(a.index) && canServeProvider(a, provider));
    const normal = reachable.filter(a => this._isAvailable(a, model, advisorModel));
    if (normal.some(isSubscriptionAccount)) return [];
    const permitted = reachable.filter(a => a.allowExtraUsage && a.preferExtraUsage && this.fallbackTier(a, model, advisorModel));
    if (!permitted.length) return [];
    const free = reachable.filter(a => isSubscriptionAccount(a) && this.fallbackTier(a, model, advisorModel) === 'free');
    const candidates = free.length ? free.filter(a => a.preferExtraUsage) : permitted;
    const priority = Math.min(...normal.map(a => a.priority || 0));
    return candidates.filter(a => (a.priority || 0) <= priority);
  }

  /** `account`'s tier as a preferred candidate for this request ('free' or
   * 'paid'), or null when the preference may not spend on it (see
   * _preferredFallbackCandidates).
   * @param {Record<string, any>} account
   * @param {Set<number>|null} exclude
   * @param {string|null} model
   * @param {string|null} advisorModel
   * @param {string} provider
   * @returns {'free'|'paid'|null} */
  _preferredFallbackTier(account, exclude, model, advisorModel, provider) {
    if (!this._preferredFallbackCandidates(exclude, model, advisorModel, provider).includes(account)) return null;
    return this.fallbackTier(account, model, advisorModel);
  }

  /** Max concurrent upstream requests allowed to `account` right now. Infinity
   * once the ramp window has elapsed (or ramping is off / never started). */
  _rampCap(account, now = Date.now()) {
    if (!this.ramp.enabled || account.rampStartedAt == null) return Infinity;
    // Clamp to 0: pauseAccount arms rampStartedAt in the FUTURE (pause-end), so a
    // call during the pause would otherwise yield a negative elapsed → negative
    // cap. admit()'s pause branch already guards this, but keep _rampCap sound on
    // its own — a future start simply means "cap is at its floor (startConc)".
    const elapsed = Math.max(0, now - account.rampStartedAt);
    if (elapsed >= this.ramp.windowMs) { account.rampStartedAt = null; return Infinity; }
    return this.ramp.startConc + Math.floor(elapsed / this.ramp.stepMs) * this.ramp.stepConc;
  }

  /**
   * Reserve a concurrency slot on `account` before sending upstream. Waits while
   * the account is in a rate-limit pause (a 429's retry-after window) and while
   * it is over its current ramp cap. Fail-open: returns true once a slot is taken
   * (always eventually — the pause ends, and the ramp cap starts above 0, grows
   * and lifts once the window is over; stormRampSettings keeps every number it
   * is built from finite and above 0), or false if `isAborted()` reports the
   * client went away while waiting. Pair every `true` with a `release(index)`.
   */
  async admit(index, isAborted) {
    const account = this.accounts[index];
    if (!account) return true;
    while (true) {
      if (isAborted?.()) return false;
      // Removed while this request waited (removeAccount leaves it at -1): there
      // is nothing left to wait for, so stop at once and take no slot. The
      // caller sees the account has left and does not send.
      if (account.index < 0) return true;
      const now = Date.now();
      // Rate-limit pause: hold new requests off this account until the window
      // passes instead of flooding it (which would deepen the 429). Not a
      // rotation trigger — the account stays selectable the whole time.
      if (account.pausedUntil && now < account.pausedUntil) {
        await new Promise(r => setTimeout(r, Math.min(account.pausedUntil - now, this.ramp.pollMs * 4)));
        continue;
      }
      const cap = this.ramp.enabled ? this._rampCap(account, now) : Infinity;
      if (account.inFlight < cap) { account.inFlight++; return true; }
      account.paced++;
      try {
        await new Promise(r => setTimeout(r, this.ramp.pollMs));
      } finally {
        account.paced--;
      }
    }
  }

  /** Release a slot taken by admit(). Safe to call once per successful admit.
   * `successful` must be false when no healthy upstream response was received. */
  release(index, { successful = true } = {}) {
    const account = this.accounts[index];
    if (!account) return;
    // Read before decrementing. A later 429 handler needs the load that was
    // actually refused, and a healthy response teaches success at that load.
    // Measured in the unit the adaptive scorer compares against the cap —
    // active sessions plus requests in flight (_adaptiveLoad) — so what the
    // learner is taught is what the picker asks it about.
    const load = this._adaptiveLoad(account);
    if (successful) this.concurrencyLearner.noteSuccess(index, load);
    if (account.inFlight > 0) account.inFlight--;
    return load;
  }

  /**
   * Pause an account after a rate-limit (non-quota) 429 so concurrent requests
   * wait in admit() instead of piling on. Unlike markRateLimited this does NOT
   * set `throttled`/rateLimitedUntil, so _isAvailable still returns true and
   * selection never rotates away — rotation is reserved for quota exhaustion.
   * When the pause lifts, the held requests are released through a fresh ramp
   * window (storm control) so they trickle out rather than flood. Extends an
   * existing pause rather than shortening it.
   */
  /** True while an account is inside a rate-limit pause (see pauseAccount). The
   * pause deliberately does NOT mark the account throttled, so selection still
   * offers it — a caller choosing a failover target has to ask. */
  isPaused(index, now = Date.now()) {
    const account = this.accounts[index];
    return !!(account?.pausedUntil && now < account.pausedUntil);
  }

  pauseAccount(index, seconds, throttledLoad = null) {
    const account = this.accounts[index];
    if (!account) return;
    // A Retry-After that did not parse arrives as NaN, and Math.max(NaN, x) is
    // NaN: pausedUntil and rampStartedAt would both go NaN, _rampCap would
    // return NaN, and admit() would spin on `inFlight < NaN`. No number, no pause.
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    // Upstream just refused this account at its current concurrency. That is
    // the only direct evidence of how much it actually tolerates, so it is what
    // adaptive distribution's response-speed term learns from. A refused pause
    // (above) is not evidence of anything, so it does not teach the learner.
    this.concurrencyLearner.noteThrottled(index,
      Number.isFinite(throttledLoad) ? throttledLoad : this._adaptiveLoad(account));
    const until = Date.now() + seconds * 1000;
    account.pausedUntil = Math.max(account.pausedUntil || 0, until);
    // Arm the ramp to begin when the pause ends: while paused, admit() holds on
    // the pause branch; once it lifts, _rampCap counts from here and releases the
    // backlog gradually (startConc, then +stepConc per step).
    if (this.ramp.enabled) account.rampStartedAt = account.pausedUntil;
  }

  /** Keep an OAuth-policy-denied account out of automatic rotation temporarily.
   * Extend an existing cooldown, never shorten it. Returns the expiry timestamp,
   * or null when the account is missing or the cooldown is disabled.
   * @param {number} index
   * @param {{ detail?: string|null, epoch?: number, seconds?: number }} [denial]
   *   upstream's message (already bounded), the entitlementEpoch the refused
   *   request was sent under, and a length overriding the one the count gives */
  markEntitlementDenied(index, { detail = null, epoch, seconds } = {}) {
    const account = this.accounts[index];
    if (!account) return null;
    if (epoch != null && epoch < account.entitlementEpoch) return account.entitlementDeniedUntil;
    const now = Date.now();
    const prior = account.entitlementDenial;
    const count = (prior?.count || 0) + 1;
    const steps = ENTITLEMENT_DENIAL_COOLDOWNS_SECONDS;
    const duration = Number(seconds ?? steps[Math.min(count, steps.length) - 1]);
    if (!Number.isFinite(duration) || duration <= 0) return null;
    account.entitlementEpoch++;
    account.entitlementDenial = { detail: detail || prior?.detail || null, since: prior?.since ?? now, count };
    account.entitlementDeniedUntil = Math.max(account.entitlementDeniedUntil || 0, now + duration * 1000);
    return account.entitlementDeniedUntil;
  }

  /** A completion served for a request sent after the last denial is proof the
   * organization allows OAuth again: lift the cooldown and forget the denials,
   * so the next one starts from the shortest.
   * Takes the account the completion was served by, not its index: a removal
   * while the request was out renumbers the rest.
   * @param {Record<string, any>} account
   * @param {number} epoch  the entitlementEpoch the served request was sent under */
  clearEntitlementDenied(account, epoch) {
    if (this.accounts[account?.index] !== account) return;
    if (!account.entitlementDenial || epoch < account.entitlementEpoch) return;
    account.entitlementDeniedUntil = null;
    account.entitlementDenial = null;
  }

  /** True while an account is in its OAuth entitlement cooldown. Expiry is
   * consumed lazily so selection immediately re-admits it without a timer. */
  _entitlementDenied(account, now = Date.now()) {
    if (!account?.entitlementDeniedUntil) return false;
    if (now < account.entitlementDeniedUntil) return true;
    account.entitlementDeniedUntil = null;
    console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" entitlement cooldown expired, marking available`);
    return false;
  }

  /** Public form for the callers outside selection: the request path re-checks
   * an account after waiting in storm-control admission, and the warmer asks
   * before it sends a warm-up. Always on this manager's clock (Date.now), the
   * one markEntitlementDenied writes the cooldown on: a read that finds the
   * cooldown over also clears it for rotation, so a caller's own clock would
   * decide the manager's state. */
  isEntitlementDenied(index) {
    return this._entitlementDenied(this.accounts[index]);
  }

  /** Keep a Codex account out of rotation for one model its ChatGPT plan
   * refused to serve. The plan still serves other models, so only this model
   * is barred. Extends a cooldown, never shortens it. Returns the expiry
   * timestamp, or null when there is nothing to hold.
   * @param {number} index
   * @param {string|null} model  the model the refused request named
   * @param {{ detail?: string|null, epoch?: number }} [denial]  upstream's
   *   message (already bounded), and the modelDenialEpoch the refused request
   *   was sent under */
  markModelDenied(index, model, { detail = null, epoch } = {}) {
    const account = this.accounts[index];
    const key = model ? modelDenialKey(model) : '';
    if (!account || !key) return null;
    const denials = account.modelDenials;
    const prior = denials.get(key);
    if (prior && epoch != null && epoch < prior.epoch) return prior.until;
    const now = Date.now();
    const count = (prior?.count || 0) + 1;
    const steps = MODEL_DENIAL_COOLDOWNS_SECONDS;
    const until = Math.max(prior?.until || 0, now + steps[Math.min(count, steps.length) - 1] * 1000);
    // Re-inserted so key order is recency, and the oldest makes room.
    denials.delete(key);
    for (const oldest of denials.keys()) {
      if (denials.size < MAX_MODEL_DENIALS) break;
      denials.delete(oldest);
    }
    denials.set(key, {
      model: key, until, detail: detail || prior?.detail || null, since: prior?.since ?? now, count,
      epoch: ++account.modelDenialEpoch,
    });
    return until;
  }

  /** A completion of `model` for a request sent after its last denial proves
   * the plan serves it again: forget the denials, so the next one starts from
   * the shortest cooldown. Takes the account, as clearEntitlementDenied does.
   * @param {Record<string, any>} account
   * @param {string|null} model
   * @param {number} epoch  the modelDenialEpoch the served request was sent under */
  clearModelDenied(account, model, epoch) {
    if (!model || this.accounts[account?.index] !== account) return;
    const key = modelDenialKey(model);
    if (!key) return;
    const entry = account.modelDenials.get(key);
    if (entry && epoch >= entry.epoch) account.modelDenials.delete(key);
  }

  /** The denial recorded for `model` on `account`, or null.
   * @param {Record<string, any>} account
   * @param {string|null} model
   * @returns {ModelDenial|null} */
  modelDenial(account, model) {
    return (model && account?.modelDenials?.get(modelDenialKey(model))) || null;
  }

  /** True while `account` sits out `model` (see markModelDenied). Expiry is
   * consumed lazily, as the entitlement cooldown's is; the entry stays, so a
   * denial on re-admission lengthens the next cooldown.
   * @param {Record<string, any>} account
   * @param {string|null} model
   * @param {number} [now] */
  _modelDenied(account, model, now = Date.now()) {
    const entry = this.modelDenial(account, model);
    if (!entry?.until) return false;
    if (now < entry.until) return true;
    entry.until = null;
    console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" cooldown for model ${entry.model} expired; the next request re-checks it`);
    return false;
  }

  /** Keep an account out of rotation for one model family its plan answered
   * with "usage credits are required" (creditsRequiredRefusal). The plan still
   * serves the other families, so only this one is barred. Extends a hold,
   * never shortens it. Returns the expiry timestamp, or null when there is
   * nothing to hold.
   * @param {number} index
   * @param {string|null} model  the refused model
   * @param {{ reason?: 'not-in-plan'|'allowance-spent', detail?: string|null }} [refusal] */
  markFamilyRefused(index, model, { reason = 'not-in-plan', detail = null } = {}) {
    const account = this.accounts[index];
    if (!account || !model) return null;
    const family = modelFamily(model);
    const key = family === 'other' ? model : family;
    const records = account.familyRefusals;
    const prior = records[key];
    const now = Date.now();
    // Higher resolution than the wall clock so two accounts armed in the
    // same millisecond still re-check in the order their refusals arrived.
    const armedAt = performance.timeOrigin + performance.now();
    const hold = FAMILY_REFUSAL_HOLD_SECONDS[reason] ?? FAMILY_REFUSAL_HOLD_SECONDS['not-in-plan'];
    const until = Math.max(prior?.until || 0, now + hold * 1000);
    if (!prior && Object.keys(records).length >= MAX_FAMILY_REFUSALS) {
      const oldest = Object.keys(records).filter(k => records[k].family === 'other')
        .sort((a, b) => records[a].armedAt - records[b].armedAt)[0];
      if (oldest != null) delete records[oldest];
    }
    records[key] = {
      family, model, reason, detail: detail || prior?.detail || null,
      since: prior?.since ?? now, count: (prior?.count || 0) + 1, until,
      armedAt, epoch: ++account.familyRefusalEpoch,
    };
    return until;
  }

  /** Move existing holds to the back of the re-check order without extending them.
   * @param {Record<string, any>} account
   * @param {...(string|null)} models */
  deferFamilyRecheck(account, ...models) {
    const now = Date.now();
    const armedAt = performance.timeOrigin + performance.now();
    for (const model of models) {
      const entry = this.familyRefusal(account, model);
      if (entry?.until && entry.until > now) entry.armedAt = armedAt;
    }
  }

  /** A served request sent after the last refusal proves the plan serves it.
   * @param {Record<string, any>} account
   * @param {string|null} model
   * @param {number} epoch  the familyRefusalEpoch at dispatch */
  clearFamilyRefused(account, model, epoch) {
    if (!model || this.accounts[account?.index] !== account) return;
    const entry = this.familyRefusal(account, model);
    if (!entry || !(epoch >= entry.epoch)) return;
    delete account.familyRefusals[entry.family === 'other' ? model : entry.family];
    const label = entry.family === 'other' ? safeLine(model, 64) : familyLabel(entry.family);
    console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" served ${label}; it is back in rotation for it`);
  }

  /** The refusal recorded for `model`'s family on `account`, or null.
   * @param {Record<string, any>|undefined} account
   * @param {string|null} model
   * @returns {FamilyRefusal|null} */
  familyRefusal(account, model) {
    const family = modelFamily(model);
    return (model && account?.familyRefusals?.[family === 'other' ? model : family]) || null;
  }

  /** True while `account` sits out `model`'s family (see markFamilyRefused).
   * Expiry is consumed lazily; the entry stays until a served request clears
   * it, so status still says why the next request re-checks.
   * @param {Record<string, any>|undefined} account
   * @param {string|null} model
   * @param {number} [now] */
  _familyRefused(account, model, now = Date.now()) {
    const entry = this.familyRefusal(account, model);
    if (!entry?.until) return false;
    if (now < entry.until) return true;
    entry.until = null;
    const label = entry.family === 'other' ? safeLine(model, 64) : familyLabel(entry.family);
    console.log(`[TeamClaude] Account "${safeLine(account?.name, 64)}" hold for ${label} (usage credits required) expired; the next request re-checks it`);
    return false;
  }

  /** Record a Codex plan tier. Which models a plan serves depends on the plan,
   * so a change forgets every model denial learned under the old one.
   * @param {Record<string, any>} account
   * @param {string} plan */
  _setPlanType(account, plan) {
    const next = safeLine(plan, 64);
    const prior = account.quota.planType;
    account.quota.planType = next;
    if (prior && prior !== next && account.modelDenials?.size) {
      console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" plan changed from ${safeLine(prior, 64)} to ${next}; re-admitting the models it refused`);
      account.modelDenials.clear();
    }
  }

  /** Keep an account whose own routing proxy failed out of automatic rotation
   * for a short while, so the requests behind the one that found out do not
   * each pay the connect failure before failing over. Extends, never shortens.
   * Returns the expiry timestamp, or null when there is nothing to hold.
   * @param {number} index
   * @param {number} [seconds]
   * @returns {number|null} */
  markRoutingFailed(index, seconds = ROUTING_FAILURE_COOLDOWN_SECONDS) {
    const account = this.accounts[index];
    if (!account?.routing) return null;
    const duration = Number(seconds);
    if (!Number.isFinite(duration) || duration <= 0) return null;
    const until = Date.now() + duration * 1000;
    account.routingFailedUntil = Math.max(account.routingFailedUntil || 0, until);
    return account.routingFailedUntil;
  }

  /** Install an account's routing (null clears it). A different proxy is a
   * different path, so a cooldown learned on the old one goes with it: the
   * operator who just fixed the URL should not wait out the old one's hold.
   * @param {number} index
   * @param {import('./account-routing.js').RoutingProxy|null} routing */
  setRouting(index, routing) {
    const account = this.accounts[index];
    if (!account) return;
    if (routingToUrl(routing) !== routingToUrl(account.routing)) account.routingFailedUntil = null;
    account.routing = routing;
  }

  /** Public form for the request path, which re-checks after a token refresh.
   * @param {number} index
   * @param {number} [now] */
  isRoutingDown(index, now = Date.now()) {
    return this._routingDown(this.accounts[index], now);
  }

  /** A response that came back through the routing proxy is proof it works.
   * @param {number} index */
  clearRoutingFailed(index) {
    const account = this.accounts[index];
    if (account?.routingFailedUntil) account.routingFailedUntil = null;
  }

  /** True while an API-key account sits out a 401 (see markCredentialRejected).
   * Expiry is consumed lazily, as the other cooldowns' is. The count of
   * rejections is NOT cleared here: only a served request proves the key, and
   * the request that follows the hold is the one that finds out.
   * @param {Record<string, any>|undefined} account
   * @param {number} [now] */
  _credentialHeld(account, now = Date.now()) {
    if (!account?.credentialRejectedUntil) return false;
    if (now < account.credentialRejectedUntil) return true;
    account.credentialRejectedUntil = null;
    console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" 401 cooldown expired; the next request retries its API key`);
    return false;
  }

  /** A response that was not an error is proof the key works: lift the hold
   * and forget the rejections that led to it, so the next 401 starts again
   * from the shortest cooldown.
   * @param {number} index */
  clearCredentialRejected(index) {
    const account = this.accounts[index];
    if (!account) return;
    account.credentialRejectedUntil = null;
    account.credentialRejections = 0;
  }

  /**
   * Exclude an account whose upstream billing refused a request. A key with a
   * `credit` setting is held until its credit cycle renews (outside the grace
   * period at the cycle's start, see CREDIT_RENEWAL_GRACE_MS); any other
   * account backs off along BILLING_REJECTION_COOLDOWNS_MS. A refusal while a
   * hold is live was sent before it (or pinned past it), so it neither
   * lengthens the back-off nor logs again. Returns the hold's end.
   * @param {number} index
   * @param {number} [now]
   * @returns {number|null}
   */
  markBillingRejected(index, now = Date.now()) {
    const account = this.accounts[index];
    if (!account) return null;
    const live = account.billingRejectedUntil != null && account.billingRejectedUntil > now;
    const name = safeLine(account.name, 64);
    const cfg = account.creditConfig;
    const cycle = cfg ? cycleBounds(cfg.anchorDay, now) : null;
    if (cycle && now - cycle.start >= CREDIT_RENEWAL_GRACE_MS) {
      const was = account.billingHold;
      account.billingRejectedUntil = cycle.end;
      account.billingHold = 'credit';
      if (!live || was !== 'credit') {
        console.error(`[TeamClaude] Account "${name}": upstream billing refused usage; its credit is spent until the cycle renews. Held until ${new Date(cycle.end).toISOString()} (re-enable the account to retry sooner).`);
      }
      return cycle.end;
    }
    if (!live) account.billingRejections = (account.billingRejections || 0) + 1;
    const steps = BILLING_REJECTION_COOLDOWNS_MS;
    const ms = steps[Math.min(Math.max(account.billingRejections, 1), steps.length) - 1];
    account.billingRejectedUntil = Math.max(live ? (account.billingRejectedUntil ?? 0) : 0, now + ms);
    account.billingHold = 'cooldown';
    if (!live) {
      const after = ms < 60 * 60_000 ? `${Math.round(ms / 60_000)} minutes` : `${Math.round(ms / (60 * 60_000))} hour${ms === 60 * 60_000 ? '' : 's'}`;
      console.error(`[TeamClaude] Account "${name}": upstream billing refused usage; check billing or purchase credits. Retrying after ${after}.`);
    }
    return account.billingRejectedUntil;
  }

  /** Allow an account to retry after billing has been repaired, and start
   * the back-off over from its shortest step.
   * @param {number} index */
  clearBillingRejected(index) {
    const account = this.accounts[index];
    if (!account) return;
    account.billingRejectedUntil = null;
    account.billingHold = null;
    account.billingRejections = 0;
  }

  /** Expiry is consumed lazily. The refusal count is kept: the next refusal
   * after a hold lapses is the next one in a row.
   * @param {number} index
   * @param {number} [now] */
  isBillingRejected(index, now = Date.now()) {
    const account = this.accounts[index];
    if (!account?.billingRejectedUntil) return false;
    if (account.billingRejectedUntil > now) return true;
    account.billingRejectedUntil = null;
    account.billingHold = null;
    return false;
  }

  /** True while an account is in its routing-failure cooldown; expiry is
   * consumed lazily, as the entitlement cooldown's is.
   * @param {Record<string, any>|undefined} account
   * @param {number} [now] */
  _routingDown(account, now = Date.now()) {
    if (!account?.routingFailedUntil) return false;
    if (now < account.routingFailedUntil) return true;
    account.routingFailedUntil = null;
    console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" routing cooldown expired; the next request retries its proxy`);
    return false;
  }

  /**
   * Get the best available account, rotating if the current one is near quota.
   * Returns null if all accounts are exhausted.
   *
   * `advisorModel` is the second model an advisor request carries (Claude Code's
   * advisor tool, nested in tools[] — see parseAdvisorModel): the advisor
   * sub-inference runs on the SAME account and spends that model's family
   * bucket, so the account must be eligible for both models. When no account
   * satisfies both, selection degrades to executor-only routing so the main
   * request keeps flowing (upstream then fails just the advisor call). When
   * only SOME do, the request is confined to them, which is said in the log,
   * or under `advisorEligibility: "prefer"` it is routed on its own model
   * instead (see _advisorForSelection).
   *
   * `sessionId` is a PIN KEY throughout this class and the session tracker: a
   * client session narrowed to the conversation within it, since one client
   * session fans out across many (see conversation.js). It is spelled
   * `sessionId` because it is one for every request that names no conversation,
   * and because the affinity it drives is the same affinity it always was.
   */
  getActiveAccount(exclude = null, model = null, advisorModel = null, sessionId = null, provider = DEFAULT_PROVIDER, decision = null, { reserve = false } = {}) {
    // Selection reads this.currentIndex as "where the fleet is". With more than
    // one provider that is a single slot for several fleets, so a request whose
    // provider does not own it borrows the slot for the walk and hands it back.
    //
    // When every request's provider owns the slot, `borrowed` is always false,
    // the re-seed below never runs, and nothing reads the `providerCursors`
    // entry this method writes. For a provider that does not own the slot the
    // entry is read three times over: by the re-seed; by
    // `_currentIndexForProvider`, which status's `currentAccounts`,
    // `currentIndexes` and route targets, the TUI's ► in a mixed fleet,
    // `releasePins` and `_unstrandCursor` go by; and by the session-reset
    // switch on a poll or under a manual choice, which, when the entry names
    // one of that provider's own accounts, weighs that provider's resets
    // against it and moves only the entry (`_switchOnSessionReset`). It names
    // an account by position, so removeAccount renumbers it.
    const owner = providerOf(this.accounts[this.currentIndex]);
    const borrowed = !!this.accounts.length && owner !== provider;
    const saved = this.currentIndex;
    if (borrowed) {
      const own = this.providerCursors.get(provider);
      if (own != null && this.accounts[own] && providerOf(this.accounts[own]) === provider) this.currentIndex = own;
    }

    let account;
    let walked;
    // The advisor model selection was held to: the request's own, or null
    // where 'prefer' set it aside (see _advisorForSelection).
    /** @type {*} */
    let routedAdvisor = null;
    // Scoped rather than threaded through _select/_selectNext/_divertedFor: the
    // whole walk is synchronous, so nothing can interleave and observe it, and
    // the alternative is a provider argument on six private methods that exist
    // to answer a different question.
    this._selectingProvider = provider;
    // Somewhere to record WHY this walk moved, for a caller that has to act on
    // it later. Scoped like the provider above, and for the same reason: the
    // walk is synchronous, so nothing can interleave. It cannot be an instance
    // field the caller reads afterwards — the failover hop runs after an
    // upstream round trip, by which time another request has selected.
    this._selectionDecision = decision;
    try {
      const excluded = this._excludeReserve(this._excludeOtherProviders(exclude, provider), reserve);
      // Settled once, here, rather than in the walks: session distribution and
      // the untagged spread select on the advisor model as well, so a check
      // inside _select alone would miss exactly the configurations that spread.
      // Read where the cursor is recorded below too, so it is keyed by what
      // was routed on. Announced by a first attempt only: a retry's exclusions
      // shrink both sets, so its counts describe that request and not the fleet.
      const first = !(/** @type {Set<number>|null} */ (exclude)?.size);
      const uncapped = this._withoutAdvisorCapped(excluded, model, advisorModel);
      routedAdvisor = this._advisorForSelection(uncapped, model, advisorModel, first);
      account = this._pickActiveAccount(uncapped, model, routedAdvisor, sessionId);
    } finally {
      this._selectingProvider = null;
      this._selectionDecision = null;
      walked = this.currentIndex;
      // Hand the slot back before anything can observe it moved. Only the
      // provider that owns currentIndex gets to change it.
      if (borrowed) this.currentIndex = saved;
    }

    // Record where this route now sits, whatever path chose it — the steady-state
    // path returns the account the cursor already names and never reaches the
    // rotation code, so recording there alone would leave the cursor unset and
    // the next real failover unpaced.
    if (account) {
      this.routeCursors.set(this._cursorKey(model, routedAdvisor, provider), account.index);
      // `walked` names where this walk left the shared slot, captured in the
      // `finally` while it still held it. When it names one of this provider's
      // own accounts — including a borrow that re-seeded and then held its
      // slot — the cursor takes it. Which one it names turns on where the walk
      // left the slot, not on what it picked. Either way the fallback is the
      // account that served — and when that account is another provider's, as
      // a shared key is, this provider records nothing rather than a cursor
      // its own re-seed would refuse.
      const rest = providerOf(this.accounts[walked]) === provider ? walked : account.index;
      if (providerOf(this.accounts[rest]) === provider) this.providerCursors.set(provider, rest);
    }
    // Leaving the fallback needs no code of its own: it only ever runs after
    // the normal walk came up empty, so the first request that finds a normally
    // available account (a window reset, a raised threshold) takes it and the
    // fallback account is simply no longer chosen. What remains is saying so,
    // once. Not on a probe or on another fallback pick — neither is available
    // under the normal rules — and quietly on null, so the next episode is
    // announced afresh. Only a walk for the SAME scope can end its episode: an
    // Opus request that finds headroom says nothing about Fable's. The sweep
    // after it ends the episodes no request has reached (see _sweepFallback).
    //
    // A null that only means "the paid account was in `exclude`" — the retry
    // after a probe upstream refused, a failover hop that already tried it —
    // is not the fleet unable to serve at all, and leaves the episode alone;
    // ending it there re-announced and re-ramped the same account on the next
    // request. And none of this runs for a fleet with no opt-in and no episode
    // to end, so such a fleet pays nothing per request for the feature.
    if (this._extraUsage.size || this.accounts.some(a => a.allowExtraUsage)) {
      const scope = this._cursorKey(model, null, provider);
      const excluded = /** @type {Set<number>|null} */ (exclude);
      if (this._extraUsage.has(scope) && ((!account && !excluded?.size) || (account && this._isAvailable(account, model)))) {
        for (const e of [...this._extraUsage.get(scope).values()]) {
          if (account && e.preferred && !this._isAvailable(e.account, model)) continue;
          this._endFallback(scope, account ? `Quota headroom is back on "${safeLine(account.name, 64)}"` : null, e.account);
        }
      }
      this._sweepFallback();
      this._unstrandCursor(provider);
    }
    return account;
  }

  /**
   * Move this provider's cursor off a paid account that can no longer serve
   * normally, once some account can.
   *
   * _selectFallback parks the cursor on the fallback account, and the way back
   * relies on the walk: `_select` finds the current account unavailable and
   * `_selectNext` moves it. Not every request reaches that walk. Session
   * distribution (even or adaptive), the untagged round-robin and a route pin
   * all answer without touching the shared cursor, so under them the traffic
   * returned to a normal account while the cursor — and status's "current" —
   * named the paid one for good, which reads as still billing.
   *
   * Done here, after every selection, rather than by keeping the fallback off
   * the cursor under distribution: the stranding is a property of those paths,
   * not of the mode, and the cursor pointing at the account actually serving
   * while the fleet is spent is what status needs. Scoped to a cursor the
   * fallback parked — an opted-in account, or the account a free-quota episode
   * names — so no other cursor behaviour changes, and to the account being
   * unavailable for ANY model, so an account barred only for one family keeps
   * the cursor (#276). The destination is what rotation would pick for general traffic,
   * through the same helpers selectActiveAccount uses: the preferred pool's
   * pick where the extra-usage preference applies.
   *
   * @param {string} provider
   */
  _unstrandCursor(provider) {
    const idx = this._currentIndexForProvider(provider);
    const parked = idx != null ? this.accounts[idx] : null;
    if (!parked || this._isAvailable(parked)) return;
    if (this._manualSelection(null, null, null, provider)?.account === parked) return;
    if (!parked.allowExtraUsage && ![...this._extraUsage.values()].some(episodes => episodes.has(parked))) return;
    const partition = this._excludeOtherProviders(null, provider);
    const extra = this._preferredExtraUsage(partition, null, null, provider);
    if (extra && !extra.has(parked.index)) return;
    // Where the preference applies, general traffic goes to its pool rather
    // than to the best account that can serve normally (previewRouteIndex
    // reads it the same way). Asked of _pickBestAvailable alone, a status
    // read moved the cursor to an API key, and logged the switch, while the
    // next request went to a preferred subscription.
    const best = /** @type {Record<string, any>|null} */ (extra
      ? this._pickFallback(extra, null, provider, null, true)?.account ?? null
      : this._pickBestAvailable(partition, null));
    if (!best) return;
    // The shared slot is this provider's only when it names one of its own
    // accounts; otherwise the provider's cursor is its own entry, and moving
    // the shared slot would hand another provider's fleet a new position.
    if (this.currentIndex === idx) this._setCurrent(best);
    else this.providerCursors.set(provider, best.index);
    // Say why it lost the cursor: the fallback also parks it on an account that
    // has since been capped, rejected upstream, or disabled, and "past its
    // switch threshold" would be a lie for those.
    const reason = this.unavailableReason(parked);
    const why = reason === 'quota' ? 'is past its switch threshold'
      : reason === 'upstream-rejected' ? 'was refused upstream on quota'
      : reason ? `is unavailable (${reason})` : 'can no longer serve normally';
    console.log(`[TeamClaude] Switched to account "${safeLine(best.name, 64)}" — "${safeLine(parked.name, 64)}" ${why} and only served as the fallback`);
    this._logRotation('switch', best, `Switched from "${parked.name}": it ${why} and only served as the fallback`, reason || 'fallback');
  }

  /**
   * Whether `index` is billing as the extra-usage fallback right now: serving
   * past its quota AND paying for it — at or past 100% of a bucket governing
   * the episode's model, or with the month's spend visibly higher than when
   * the episode began (an upstream-rejected pick can bill below 100%). An
   * account the fallback runs past its switch threshold but under 100% is
   * serving on quota it still has for free, and is not marked.
   *
   * A read, and nothing more: the TUI calls it once per row on every redraw,
   * and a getter that ended episodes and re-seated the cursor would rotate the
   * fleet from a paint. getStatus sweeps once before it builds its rows, so a
   * status read still never shows a mark that has outlived the billing it
   * describes; an in-process caller wanting the same freshness reads status.
   * @param {number} index
   */
  onExtraUsage(index) {
    const account = this.accounts[index];
    if (!account) return false;
    for (const episodes of this._extraUsage.values()) {
      const e = episodes.get(account);
      if (!e?.paid) continue;
      if (this._maxUtilization(account, e.model) >= 1) return true;
      const spend = /** @type {{ usedMinor?: number } | null} */ (account.quota.spend);
      if ((spend?.usedMinor || 0) > e.usedMinorAt) return true;
    }
    return false;
  }

  /**
   * Record an account's fallback episode within its scope. Announce the first
   * pick, a change to an account without an active episode, or the step from
   * free quota to paid. Interleaved conversations reuse active episodes, so
   * returning to one does not announce it or restart its ramp.
   *
   * Returns true when a selection should start its ramp. A hop (`hopOnly`)
   * never starts a ramp, and a hop onto an episode already confirmed by
   * selection records nothing.
   *
   * @param {string} scope
   * @param {{ account: Record<string, any>, paid: boolean }} pick
   * @param {string|null} model
   * @param {boolean} hopOnly
   * @param {string|null} [advisorModel]
   * @param {boolean} [preferred]
   */
  _noteFallback(scope, { account, paid }, model, hopOnly, advisorModel = null, preferred = false) {
    const episodes = this._extraUsage.get(scope) ?? new Map();
    const prev = episodes.get(account);
    const advisors = prev?.advisors ?? new Map();
    const advisor = preferred ? advisorModel : null;
    advisors.set(this._cursorKey(model, advisor, providerOf(account)), advisor);
    if (prev) prev.preferred = preferred;
    for (const [previous, episode] of episodes) {
      const permitted = previous.allowExtraUsage && previous.preferExtraUsage;
      if (previous !== account && (!episode.preferred || !permitted)) episodes.delete(previous);
    }
    const moved = !prev || prev.paid !== paid;
    if (!moved && (hopOnly || !prev.hopOnly)) return false;
    episodes.set(account, {
      account, paid, hopOnly, model, provider: providerOf(account), advisors, preferred,
      // The month's spend when billing began, kept across a hop that a later
      // selection confirms: a rise since then marks the account as billing
      // even while its utilization reads under 100%.
      usedMinorAt: !moved ? prev.usedMinorAt : (/** @type {{ usedMinor?: number } | null} */ (account.quota.spend)?.usedMinor || 0),
    });
    this._extraUsage.set(scope, episodes);
    // A scope first reached by a hop is already announced; the fleet only
    // moves there now, so it ramps quietly.
    if (!moved) return true;
    const name = safeLine(account.name, 64);
    const where = this._scopeLabel(model);
    if (hopOnly) {
      console.log(paid
        ? `[TeamClaude] Failover hop onto "${name}" on extra usage (paid overage)${where}`
        : `[TeamClaude] Failover hop onto "${name}" — past its switch threshold, but with free quota left${where}`);
    } else if (preferred) {
      console.log(paid
        ? `[TeamClaude] Routing to "${name}" on extra usage (paid overage)${where}`
        : `[TeamClaude] Routing to "${name}" on included quota past its switch threshold${where}`);
    } else {
      console.log(paid
        ? `[TeamClaude] No account has quota left${where} — routing to "${name}" on extra usage (paid overage)`
        : `[TeamClaude] No account is under its switch threshold${where} — routing to "${name}" on the free quota it has left`);
    }
    return true;
  }

  /**
   * End the account's episode in `scope`, unstranding the cursor first while
   * the entry still says the fallback parked it. `headroom` names what ended
   * it in the log line; null ends it quietly (nothing can serve at all, or the
   * account is gone), so the next episode is announced afresh.
   * @param {string} scope
   * @param {string|null} headroom
   * @param {Record<string, any>} account
   */
  _endFallback(scope, headroom, account) {
    const episodes = this._extraUsage.get(scope);
    const e = episodes?.get(account);
    if (!e) return;
    if (this.accounts[e.account.index] === e.account) this._unstrandCursor(e.provider);
    episodes.delete(account);
    if (!episodes.size) this._extraUsage.delete(scope);
    if (!headroom) return;
    const where = this._scopeLabel(e.model);
    console.log(e.paid
      ? `[TeamClaude] ${headroom} — leaving extra usage${where}`
      : `[TeamClaude] ${headroom} — "${safeLine(e.account.name, 64)}" no longer serves past its switch threshold${where}`);
  }

  /**
   * Whether a preferred episode whose account is under a 429 hold is still one
   * the preference would be spending on once the hold ends, so the sweep can
   * keep it rather than end it and announce and ramp it again a few seconds
   * later (_sweepFallback).
   *
   * Needed because a throttled account has no fallbackTier, so for the length
   * of the hold _preferredFallbackCandidates cannot name it. This asks the
   * same spending order without that one gate: the account still has both
   * keys, no subscription can serve normally, and, for a paid episode, no
   * subscription has included quota left past its threshold. Any other reason
   * the account cannot serve (disabled, capped, cordoned, error) answers false
   * and the episode ends as it would without the preference.
   *
   * @param {{ account: Record<string, any>, paid: boolean, model: string|null }} episode
   * @param {Set<number>|null} exclude
   * @param {string|null} advisorModel
   * @returns {boolean} */
  _throttledPreferencePermitted(episode, exclude, advisorModel) {
    const { account, paid, model } = episode;
    if (!account.allowExtraUsage || !account.preferExtraUsage) return false;
    // fallbackTier returns null during a throttle, even for an authorised episode.
    if (this.unavailableReason(account, model, advisorModel) !== 'throttled') return false;
    return !this.accounts.some(a => !exclude?.has(a.index) && isSubscriptionAccount(a)
      && (this._isAvailable(a, model, advisorModel) || (paid && this.fallbackTier(a, model, advisorModel) === 'free')));
  }

  /**
   * End every episode whose scope no longer needs the fallback: its account
   * left the fleet, or some account in its partition — the fallback account
   * itself after its window reset, or any other — can serve the scope's model
   * under the normal rules again. Run from every status read as well as every
   * selection: an episode used to end only when a later request for the SAME
   * scope walked past it, so a paid account whose window had reset kept its
   * "billing" mark until traffic for that model happened to return.
   *
   * An explicit manual fallback, extra-usage preference or usable session pin
   * can keep an episode active while another account has normal capacity.
   */
  _sweepFallback() {
    /** @type {ReturnType<SessionTracker['livePins']> | null} */
    let pins = null;
    for (const [scope, episodes] of this._extraUsage) {
      for (const e of [...episodes.values()]) {
        if (this.accounts[e.account.index] !== e.account) {
          episodes.delete(e.account);
          if (!episodes.size) this._extraUsage.delete(scope);
          continue;
        }
        const partition = this._excludeOtherProviders(null, e.provider);
        const needed = [...e.advisors.values()].some(advisor => {
          const manual = this._manualSelection(partition, e.model, advisor, e.provider);
          if (manual?.fallback && manual.account === e.account) return true;
          const extra = this._preferredExtraUsage(partition, e.model, advisor, e.provider);
          if (extra && !extra.has(e.account.index)) return true;
          const held = this._throttledPreferencePermitted(e, partition, advisor);
          if (this.distributeSessions && e.preferred
              && (held || this._preferredFallbackTier(e.account, partition, e.model, advisor, e.provider))
              && !this._pinnedAccountForModel(e.model, advisor)
              && !this._preemptedBy(e.account, e.model, advisor, partition)) {
            pins ??= this.sessionTracker.livePins();
            if (pins.some(pin => pin.idx === e.account.index)) return true;
          }
          if (e.preferred && e.paid && this.accounts.some(a => !partition?.has(a.index)
              && isSubscriptionAccount(a) && this.fallbackTier(a, e.model, advisor) === 'free')) return false;
          return !this.accounts.some(a => !partition?.has(a.index) && this._isAvailable(a, e.model));
        });
        if (!needed) this._endFallback(scope, 'Quota headroom is back', e.account);
      }
    }
  }

  /**
   * The best account this request could hop to, moving NOTHING: no cursor, no
   * observation, no route cursor. For the one-hop failovers in the server, which
   * detour a single request around an account that just refused it. A detour
   * is not a decision about where the fleet rests — but routing it through
   * getActiveAccount made every hop a "Switched to account" the whole fleet
   * then followed, and under a sustained 429 the cursor bounced between two
   * siblings with every request (#286).
   *
   * Same candidate set as a real selection: the request's own exclusions, the
   * provider partition, the expiry band. Returns the account or null.
   */
  pickAlternate(exclude, model = null, advisorModel = null, provider = DEFAULT_PROVIDER, { reserve = false } = {}) {
    let excluded = this._withoutAdvisorCapped(this._excludeReserve(this._excludeOtherProviders(exclude, provider), reserve), model, advisorModel);
    // The fallback as a last resort, through the same pure picker the
    // selection walk uses: a 429/5xx hop off a probed, spent account would
    // otherwise end the request in a 429 while an account that can still serve
    // — on free quota past its threshold, or on paid overage — sits idle. Its
    // fleet-wide gate is what keeps a hop off a HEALTHY account (a per-minute
    // 429 pause leaves it available) from spending quota to skip a wait — see
    // _pickFallback.
    // The same reading of the advisor model as the selection this hop detours
    // from, or 'prefer' would spread the first attempt and pin every hop. A hop
    // has no executor-only pass of its own to fall to, so under 'prefer' the
    // advisor is set aside here when nothing left can serve it as well.
    // Unannounced: a hop's exclusions shrink both sets, so its counts describe
    // this one request and not the fleet.
    const reach = advisorModel && this.advisorEligibility === 'prefer'
      ? this._advisorReach(excluded, model, advisorModel) : null;
    // Under 'strict' the advisor is set aside, as selection does, only when no
    // account can serve it, tried ones included; its family's cap still binds.
    // A fleet that cannot serve the request at all keeps the advisor, so the
    // paid fallback honors the advisor's route.
    let unserved = false;
    if (advisorModel && this.advisorEligibility !== 'prefer') {
      const partition = this._excludeOtherProviders(null, provider);
      const fleet = this._advisorReach(this._withoutAdvisorCapped(partition, model, advisorModel), model, advisorModel);
      unserved = fleet.of > 0 && fleet.eligible === 0;
    }
    if (unserved) {
      const capped = this.accounts
        .filter(a => !excluded?.has(a.index) && this._familyCapExceeded(a, advisorModel))
        .map(a => a.index);
      if (capped.length) excluded = new Set([...(excluded ?? []), ...capped]);
    }
    const selectedAdvisor = (reach && reach.eligible < reach.of) || unserved ? null : advisorModel;
    const extra = this._preferredExtraUsage(excluded, model, selectedAdvisor, provider);
    const normal = this._pickBestAvailable(extra ?? excluded, model, selectedAdvisor);
    if (normal) return normal;
    const pick = this._pickFallback(extra ?? excluded, model, provider, selectedAdvisor, !!extra);
    if (!pick) return null;
    // A paid hop must not bill silently, yet it is still a detour: no cursor,
    // no ramp. So it only records the scope's episode — bookkeeping that feeds
    // the log dedupe and `onExtraUsage`, which no routing decision reads — and
    // says so once per episode rather than once per hop. `hopOnly` tells a
    // later real selection that the fleet has not moved there yet, so that
    // selection still starts its ramp (see _selectFallback); the hop itself
    // routes exactly as it would without this block.
    const preferred = this._preferredFallbackCandidates(excluded, model, selectedAdvisor, provider).includes(pick.account);
    this._noteFallback(this._cursorKey(model, null, provider), pick, model, true, selectedAdvisor, preferred);
    return pick.account;
  }

  /**
   * Widen a request's exclude set to every last-resort account
   * (accounts[].afterResets), unless `reserve` says the request may use them.
   * The server opens the reserve for one request once the rest of the pool has
   * turned it away and the reset redeemer has had its chance, so a banked reset
   * is spent before the reserve is. Expressed as exclusion for the reason the
   * provider partition is: everything downstream already reads `exclude`.
   *
   * Returns the caller's own set untouched when nothing needs excluding.
   *
   * @param {*} exclude  a set or null, loosely typed like _excludeOtherProviders
   * @param {boolean} reserve
   * @returns {*}
   */
  _excludeReserve(exclude, reserve) {
    if (reserve) return exclude;
    const held = this.accounts.filter(a => a.afterResets && !exclude?.has(a.index));
    if (held.length === 0) return exclude;
    const combined = new Set(exclude || []);
    for (const account of held) combined.add(account.index);
    return combined;
  }

  /**
   * Widen a request's exclude set to every account that belongs to a different
   * provider.
   *
   * A provider partition is absolute — an Anthropic account cannot serve an
   * OpenAI Responses request at all — so it is expressed as exclusion rather
   * than threaded through the rotation logic. Everything downstream already
   * reads `exclude`, so cursors, pinning, session affinity, probing and
   * preemption keep working unchanged, and a config with no Codex accounts
   * produces the identical set it did before.
   *
   * Returns the caller's own set untouched when nothing needs excluding, so
   * the common single-provider case allocates nothing.
   */
  _excludeOtherProviders(exclude, provider) {
    // Only SUBSCRIPTION accounts are partitioned. A Claude Max token is issued
    // to Claude and a ChatGPT token to Codex; neither plan can be spent by the
    // other's client, so crossing them is never right. An API key carries no
    // such tie — it is metered capacity, not a seat — so it stays eligible for
    // whichever app is asking, which is what keeps a third-party backend usable
    // from both. Asked through `canServeProvider`, the same predicate the
    // exhaustion report draws its candidate set from, so the accounts a request
    // could have used and the accounts it is told about cannot disagree.
    const foreign = this.accounts.filter(a => !canServeProvider(a, provider));
    if (foreign.length === 0) return exclude;
    const combined = new Set(exclude || []);
    for (const account of foreign) combined.add(account.index);
    return combined;
  }

  /**
   * The advisor model selection should hold accounts to: `advisorModel` itself,
   * or null where 'prefer' sets it aside.
   *
   * Claude Code declares the advisor tool on EVERY request, invoked or not, so
   * the advisor's eligibility is paid by all of a client's traffic. Where only
   * some of the accounts that can serve the request can also serve the
   * advisor, that confines the whole fleet's traffic to them and leaves the
   * rest idle, and nothing used to say so: the one diagnostic fired at zero
   * eligible accounts, not at one (#479).
   *
   * 'strict' keeps the filter (#98: an account that cannot run the advisor
   * fails the advisor call, and Claude Code then drops the advisor for the
   * session) and announces the narrowing. 'prefer' routes such a request as
   * though it declared no advisor: every account that can serve the request's
   * own model is a candidate, under the ordinary rotation, and whichever serves
   * it runs the advisor call too. The advisor model is kept wherever it costs
   * nothing, which is when every candidate can serve it.
   *
   * No eligible account at all is neither case. It stays with the degrade in
   * _pickActiveAccount, which has always routed it on the request model.
   *
   * @param {Set<number>|null} exclude
   * @param {string|null} model
   * @param {string|null} advisorModel
   * @param {boolean} [note]  announce and record what was found
   * @returns {string|null}
   */
  _advisorForSelection(exclude, model, advisorModel, note = false) {
    if (!advisorModel) return null;
    const { eligible, of } = this._advisorReach(exclude, model, advisorModel);
    const narrows = eligible > 0 && eligible < of;
    const prefer = this.advisorEligibility === 'prefer';
    if (note) {
      // Left as it was when nothing is eligible: that is the degrade's case,
      // and it says nothing about whether the fleet is narrowed otherwise.
      if (narrows) this._advisorNarrowing = { model: safeLine(advisorModel, 64), eligible, of, at: Date.now() };
      else if (eligible > 0) this._advisorNarrowing = null;
    }
    // Throttled like the degrade line in _pickActiveAccount, and for the same
    // reason: this is true of every request a Claude Code session sends.
    if (note && narrows && Date.now() >= this._advisorNarrowLogAt) {
      this._advisorNarrowLogAt = Date.now() + 60_000;
      // The model name comes out of the client's request body (see safe-text.js).
      const name = safeLine(advisorModel, 64);
      console.log(prefer
        ? `[TeamClaude] Advisor model "${name}" is served by ${eligible} of ${of} accounts — advisorEligibility is "prefer", routing by request model only`
        : `[TeamClaude] Advisor model "${name}" narrows selection to ${eligible} of ${of} accounts — set advisorEligibility to "prefer" to route by request model instead`);
    }
    return narrows && prefer ? null : advisorModel;
  }

  /** How many accounts outside `exclude` can serve `model` right now (`of`),
   *  and how many of those can serve `advisorModel` as well (`eligible`). Two
   *  availability checks per account, on a path that already makes several.
   *  @param {Set<number>|null} exclude
   *  @param {*} model  loosely typed, like the availability checks it feeds
   *  @param {*} advisorModel
   *  @returns {{ eligible: number, of: number }} */
  _advisorReach(exclude, model, advisorModel) {
    let eligible = 0;
    let of = 0;
    for (const account of this.accounts) {
      if (exclude?.has(account.index)) continue;
      if (!this._isAvailable(account, model, null)) continue;
      of++;
      if (this._isAvailable(account, model, advisorModel)) eligible++;
    }
    return { eligible, of };
  }

  /**
   * `exclude`, widened by the accounts whose cap bars the advisor model's family,
   * while another account can still serve the request.
   *
   * capBars and availability hold the advisor's family cap only on paths that
   * still carry the advisor, and several set it aside: `advisorEligibility:
   * "prefer"`, its 429 hop, and the walk by request model alone. The advisor call
   * then runs on whichever account was chosen and can cross that account's cap,
   * so selection stays off such an account in either mode (#628).
   *
   * A preference, not a refusal: when no other account can serve the request the
   * set is returned as it came, and the request is routed by its main model as
   * before. Accounts with no `maxUsage` or `maxSpend`, and requests that declare
   * no advisor, are untouched.
   *
   * @param {Set<number>|null} exclude
   * @param {*} model  loosely typed, like the availability checks it feeds
   * @param {*} advisorModel
   * @returns {*} a set, or null, loosely typed like _excludeOtherProviders
   */
  _withoutAdvisorCapped(exclude, model, advisorModel) {
    if (!advisorModel) return exclude;
    const held = [];
    const capped = [];
    let another = false;
    for (const account of this.accounts) {
      if (exclude?.has(account.index)) continue;
      const advisor = this._advisorOn(account, advisorModel);
      // Even the executor-only walk must not retry a known advisor refusal.
      if (advisor && this._familyRefused(account, advisor)) held.push(account.index);
      else if (advisor && this._familyCapExceeded(account, advisor)) capped.push(account.index);
      else if (this._isAvailable(account, model, null)) another = true;
    }
    const barred = another ? [...held, ...capped] : held;
    return barred.length ? new Set([...(exclude ?? []), ...barred]) : exclude;
  }

  /** Apply the `advisorEligibility` setting; safe on every config reload.
   *  @param {unknown} setting */
  setAdvisorEligibility(setting) {
    this.advisorEligibility = advisorEligibilityMode(setting);
  }

  _pickActiveAccount(exclude, model, advisorModel, sessionId) {
    // Taken before anything in this pass can move the cursor: the quota-reset
    // switch below moves it, and treating its destination as a resting place
    // prices an account the request was only aimed at. Not taken for an account
    // this request has already tried, which is a failed attempt coming back
    // through selection rather than a place the traffic rested.
    this._restOnCurrent(exclude, model);
    // Here rather than inside the session walks, because a pin is maintained
    // whether or not those walks run: `recordSession` is always on. Read only
    // where the walks read it, a session routed while distribution is off would
    // freeze its observation at the last walk and miss the stays in between.
    if (sessionId) {
      this._restOnPin(sessionId, this._weeklyBucketFor(model), exclude, model);
    }
    // Clear expired quotas across all accounts and switch proactively if a
    // session reset made a sooner-expiring account the better choice. This runs
    // on every request so the behaviour holds without the TUI render loop.
    // The empty set marks this call as a request's, since a poll hands none.
    // Allocated fresh: a set handed out once is one a later reader could add to.
    this.refreshExpiredQuotas(model, this.expiryRouting.enabled ? (exclude ?? new Set()) : exclude, advisorModel);
    // A conversation already on a cordoned account stays there: a cordon takes
    // no new conversation, and keeps what is running. In every distribution
    // mode, since a pin is recorded in every mode. A manual route pin to
    // another account still wins, as it does over affinity below; one to the
    // cordoned account itself cannot take new work, and keeps what it has.
    const routePin = sessionId ? this._pinnedAccountForModel(model, advisorModel) : null;
    if (sessionId && (!routePin || routePin.cordoned)) {
      const kept = this._keepOnCordoned(sessionId, exclude, model, advisorModel);
      if (kept) return kept;
    }
    // Session-affinity distribution (opt-in): keep a conversation on its pinned
    // account for cache reuse, and route a new one to the least-loaded account.
    // The unit is the conversation rather than the client session because one
    // session fans out — a Claude Code session and every subagent it launches
    // share its id, and holding them together pinned a whole fan-out to one
    // account for a cache none of them shared (see conversation.js). Only when
    // enabled, only for a request that named one, and only outside a manual
    // route pin (which must still win). Falls through to the normal walk if
    // nothing eligible is found (e.g. the whole tier is exhausted).
    if (sessionId && !this._pinnedAccountForModel(model, advisorModel)) {
      if (this.distributeSessions) {
        const acc = this._selectForSession(sessionId, exclude, model, advisorModel, false);
        if (acc) return acc;
      } else if (this._isDrainingSession(sessionId)) {
        // Distribution was just turned off. Sessions that already existed keep
        // their account so the prompt cache they built there survives; everything
        // else falls through to the normal quota-driven walk below.
        const acc = this._selectDrainingSession(sessionId, exclude, model, advisorModel);
        if (acc) return acc;
      }
    }
    const provider = this._selectingProvider ?? DEFAULT_PROVIDER;
    const pinned = this._pinnedAccountForModel(model, advisorModel);
    const eligiblePin = pinned && !exclude?.has(pinned.index) && this._isAvailable(pinned, model, advisorModel);
    const manual = this._manualSelection(exclude, model, advisorModel, provider);
    if (!eligiblePin && manual?.fallback) return this._activateFallback(manual, exclude, model, provider, advisorModel);
    const extra = this._preferredExtraUsage(exclude, model, advisorModel, provider);
    if (extra) return this._selectFallback(extra, model, advisorModel, true, exclude);
    if (sessionId && this.distributeSessions && !pinned) {
      // The placement _selectForSession leaves to this point, after the
      // extra-usage preference has had its say. It announces like the
      // placement it replaces (affinity mode logs its reason).
      const account = this._pickLeastLoaded(exclude, model, advisorModel, 'placement', true);
      if (account) return account;
    }
    // An untagged request has no session to pin, so the walk below rests every
    // one of them on the current account. Spread them too, on their own cursor,
    // past any account in a rate-limit pause while the tier has another.
    if (!sessionId && this.distributeSessions && !this._pinnedAccountForModel(model, advisorModel)) {
      const acc = this._selectUntagged(exclude, model, advisorModel);
      if (acc) return acc;
    }
    if (advisorModel) {
      const account = this._select(exclude, model, advisorModel, false);
      if (account) return account;
    }
    const degraded = this._select(exclude, model, null, true);
    // Said after the walk, so the line can say how it ended: "routing by request
    // model only" ahead of a walk that finds nobody sends the operator after the
    // wrong cause of the 429 that follows (#628).
    // Throttled so a busy advisor session doesn't flood the activity log.
    if (advisorModel && Date.now() >= (this._advisorDegradeLogAt || 0)) {
      this._advisorDegradeLogAt = Date.now() + 60_000;
      // The model names come out of the client's request body, so they are
      // stripped before reaching the log (see safe-text.js).
      console.log(`[TeamClaude] No account eligible for advisor model "${safeLine(advisorModel, 64)}" — ${degraded ? 'routing by request model only' : 'and no account is available for the request model either, so no account was selected'}`);
    }
    return degraded;
  }

  /** The selection walk getActiveAccount runs: manual pin → current account →
   * best-available. `allowProbe` gates the exhausted-fleet probe fallback so the
   * advisor-constrained pass can fail soft (degrade to executor-only) instead of
   * burning the throttled probe slot on the stricter constraint. */
  _select(exclude, model, advisorModel, allowProbe) {
    // A manual per-route pin biases selection for that route's models (independent
    // of the global currentIndex). Honored only while eligible — otherwise we fall
    // through to normal best-available selection so requests keep flowing.
    const pinned = this._pinnedAccountForModel(model, advisorModel);
    if (pinned && this._isAvailable(pinned, model, advisorModel) && !exclude?.has(pinned.index)) return pinned;
    // Drain mode has a walk of its own. It re-ranks on every request, so the
    // requalification a newly learned weekly asks for is already done and the
    // flag is only consumed; and expiry routing's rollover preemption does not
    // apply, since drain ranks on the reset alone. What follows the walk — the
    // soonest-reset resurrection in _selectNext, the probe, the fallback — is
    // shared, so an exhausted fleet behaves the same in every mode.
    if (this.distributionMode === 'drain') {
      const cur = /** @type {Record<string, any>|undefined} */ (this.accounts[this.currentIndex]);
      if (allowProbe && cur) cur.requalify = false;
      const drained = this._selectDrainMode(exclude, model, advisorModel)
        ?? this._selectNext(exclude, model, advisorModel);
      if (drained) return drained;
      if (!allowProbe) return null;
      return this._selectProbe(exclude, model) ?? this._selectFallback(exclude, model);
    }
    const current = this.accounts[this.currentIndex];
    // `model` scopes availability: an account whose Fable weekly bucket is spent
    // is still fully usable for other models, so it is only excluded when THIS
    // request targets Fable (see _isAvailable).
    // `exclude` is a per-request set of indices already tried this request (e.g.
    // an account that just threw a transport error). It is never a persistent
    // status change — the account stays healthy for the next request.
    // We just learned a probed account's weekly quota — re-evaluate which
    // account is best now that its limit is known.
    if (current && current.requalify && current !== this._manualAccount) {
      // Consume the flag on the final pass; the advisor-constrained pass leaves
      // it set unless it actually switches, so the requalification isn't lost
      // when that pass comes up empty and selection degrades.
      if (allowProbe) current.requalify = false;
      const next = this._selectNext(exclude, model, advisorModel);
      if (next) { current.requalify = false; return next; }
    }
    if (this._isAvailable(current, model, advisorModel) && !exclude?.has(current.index)) {
      // Rollover preemption (expiry routing): the current account's governing
      // window rolled over, so it is now the freshest and furthest-dated choice.
      // Re-rank rather than stay parked on it until a switch threshold that
      // low-utilization fleets never reach. Every pass reaching here decides the
      // request, the advisor-constrained one included; `allowProbe` gates the
      // exhausted-fleet probe, not which pass is final.
      const rolled = this.expiryRouting.enabled && this.expiryRouting.preempt
        && this._currentRolledOver(current, model);
      if (rolled) {
        const next = this._selectNext(exclude, model, advisorModel);
        // Tell the caller which account this walk deliberately routed away from.
        // A later availability hop (a rate-limit 429, an upstream 5xx) must not
        // undo it: that account was never *tried* upstream, so it is absent from
        // the request's tried set, and the hop would otherwise hand the request
        // straight back to the window the rollover moved it off — inside the
        // same request, and invisibly.
        if (next && next.index !== current.index && this._selectionDecision) {
          (this._selectionDecision.rolledOff ??= new Set()).add(current.index);
        }
        // Both ways of not moving end here: nothing eligible, or the re-rank
        // handing back the account being moved off. Neither refreshes the
        // observation, so the next request compares against the same pre-roll
        // reset and asks again.
        if (!next || next.index === current.index) this._noteHeldRollover(current, model, advisorModel, exclude);
        if (next) return next;
      }
      const betterExists = this._preemptedBy(current, model, advisorModel, exclude)
        || this._soonerResetPreemptor(current, model, advisorModel, exclude);
      if (betterExists) return this._selectNext(exclude, model, advisorModel);
      return current;
    }
    // Barred for this request only: keep the family where it was diverted.
    // Barred outright (disabled, throttled, spent): rotate, as before.
    const diverted = this._currentBarredOnlyFor(model, advisorModel, exclude)
      ? this._divertedFor(model, advisorModel, exclude) : null;
    if (diverted) return diverted;
    const next = this._selectNext(exclude, model, advisorModel);
    if (next) return next;
    // No account is under the switch threshold. Before refusing locally, allow a
    // throttled probe so a stale/poisoned cached quota can't pin us in a
    // permanent "all exhausted" state — the probe's real response refreshes the
    // quota (or upstream's own 429 converts soft exhaustion into a hard
    // rate-limit hold). null here means the caller emits the synthetic 429.
    //
    // The probe goes first when it is due: it is free, and headroom it
    // discovers is quota already paid for. If it is refused, the quota-rejection
    // retry re-enters this walk with the probed account tried and the probe slot
    // spent, so the request lands on the fallback rather than a 429.
    // Only the final pass: the advisor-constrained one fails soft by design, and
    // spending money to honour an advisor's family is not a trade to make here.
    if (!allowProbe) return null;
    return this._selectProbe(exclude, model, advisorModel) ?? this._selectFallback(exclude, model, advisorModel);
  }

  /** Session-affinity selection (opt-in, issue #109). Honor a known session's
   * pin when that account is still eligible and not preempted by a
   * higher-priority one; otherwise route the session to the least-loaded
   * eligible account. Returns null if nothing is eligible, so the caller falls
   * back to the normal quota-driven walk. Does NOT record the pin — that happens
   * on the actual route (recordSession), so retries/failover re-pin naturally. */
  /**
   * Round-robin for requests that carry no session id.
   *
   * The Codex CLI tags `POST /responses` with `session-id` but not its catalog
   * fetch, and Claude Code tags `/v1/messages` but not its telemetry. Those
   * untagged requests have nothing to pin, so the walk below rests all of them
   * on the current account: measured against a five-account Codex pool with
   * distribution on, every session's `GET /models` landed on one account, 16
   * requests against 1 apiece for its siblings.
   *
   * `_pickLeastLoaded` does not spread them. An untagged request never reaches
   * `recordSession`, so it adds no session count, and a serial caller's
   * in-flight is back to zero by the time the next one arrives — the tiebreak
   * chain is level every time and answers with the same account. Hence a cursor
   * of its own.
   *
   * That cursor is its own on purpose: `_setCurrent` is what sessions riding
   * the shared one follow, and moving it from a catalog fetch would hand a
   * running conversation to another account mid-flight and throw away the
   * prompt cache it built there. An untagged request picks where it goes and
   * changes nothing for anyone else.
   *
   * The cursor turns within the top priority tier only, the filter
   * `_pickAdaptive` keeps for the same reason: banding may span priorities (it
   * passes everything through when expiry routing is off, and appends the lower
   * tiers back when it is on). Without it a last-resort account took its turn
   * like any other — a priority-200 inference gateway answered Claude Code's
   * bootstrap and connector calls with 404 while every account above it had
   * quota (#472). A lower tier sees untagged traffic once nothing above it is
   * available.
   *
   * Within the tier it passes over an account inside a rate-limit pause while
   * an unpaused one remains. A pause leaves the account selectable on purpose
   * (pauseAccount), and admit() then holds whatever is sent there until the
   * retry-after window passes: a catalog fetch, which spends no quota and has
   * no conversation to keep on that account, waited out another request's 429
   * while a sibling sat idle. With the whole tier paused it spreads across the
   * tier as before; a pause is not a reason to reach a lower one.
   *
   * @param {Set<number>|null} exclude
   * @param {string|null} model
   * @param {string|null} advisorModel
   * @returns {Record<string, any>|null}
   */
  _selectUntagged(exclude, model, advisorModel) {
    if (this.distributionMode === 'remaining') return this._pickBestAvailable(exclude, model, advisorModel);
    const banded = this._bandedCandidates(exclude, model, advisorModel);
    if (banded.length === 0) return null;
    const topPriority = Math.min(...banded.map(a => a.priority || 0));
    const tier = banded.filter(a => (a.priority || 0) === topPriority);
    const now = Date.now();
    const unpaused = tier.filter(a => !this.isPaused(a.index, now));
    const candidates = unpaused.length ? unpaused : tier;
    const cursor = this._untaggedCursor;
    this._untaggedCursor = cursor + 1;
    return candidates[cursor % candidates.length];
  }

  _selectForSession(sessionId, exclude, model, advisorModel, allowPlacement = true) {
    // The pin is per governing bucket, and this request is bound by the
    // EXECUTOR's: one request goes to one account, so the executor's affinity is
    // what binds it and the advisor's model is a constraint on that choice
    // (_isAvailable, below) rather than a second key.
    const bucket = this._weeklyBucketFor(model);
    const pinIdx = this.sessionTracker.pinnedAccount(sessionId, bucket);
    // The bucket's own pin first. Failing that, any account this conversation
    // already sits on for another family: one conversation stays on one account
    // unless that account cannot serve the request (the README's "pins it
    // there"). Without this, its first request of a second family would go to
    // _pickLeastLoaded, which counts the conversation's own pin as load and
    // pushes the new family onto a sibling — splitting every mixed-model
    // conversation across two accounts by construction, not only on a real
    // diversion.
    //
    // Scoped to the one conversation, not to everything sharing its session id:
    // two agents of one fan-out are not each other's affinity, and treating
    // them as one is what funnelled them onto a single account.
    const candidates = [];
    if (pinIdx != null) candidates.push(pinIdx);
    for (const idx of this.sessionTracker.pinnedAccounts(sessionId)) {
      if (!candidates.includes(idx)) candidates.push(idx);
    }
    for (const idx of candidates) {
      const pinned = this.accounts[idx];
      if (!pinned) continue;
      // Skipping writes nothing and destroys nothing, so a window that rolled
      // while this account was out of reach is still there to be found when
      // traffic returns to it.
      const fallback = this._preferredFallbackTier(pinned, exclude, model, advisorModel, this._selectingProvider ?? DEFAULT_PROVIDER);
      if ((!this._isAvailable(pinned, model, advisorModel) && !fallback) || exclude?.has(idx)) continue;
      // Affinity mode: the pin holds for as long as the account can serve the
      // request. Neither a rollover nor a higher-priority sibling moves it;
      // every move is a prompt-cache miss, and the operator asked for the
      // conversation to stay put until the account is out of usage. A pin past
      // its threshold that the preference may spend on still serves; its turn
      // records the fallback episode the same way as the pin below does.
      if (this.distributionMode === 'affinity' || this.distributionMode === 'remaining') {
        if (fallback) {
          this._noteFallback(this._cursorKey(model, null, this._selectingProvider ?? DEFAULT_PROVIDER),
            { account: pinned, paid: fallback === 'paid' }, model, false, advisorModel, true);
        }
        return pinned;
      }
      // Rollover preemption (expiry routing): this candidate rolled over its
      // governing window, so staying would burn the week it just gained while
      // sooner-expiring quota goes unspent — the only pressure-driven force on a
      // pin unless a reclaim window is set (below), at one cache miss per pinned
      // session per rollover. Asked of every
      // candidate rather than the bucket's pin alone, since a session sitting on
      // another family's account is just as stuck, and a rollover re-ranks so
      // that pressure picks the destination.
      // Not asked of a pin the preference serves past its threshold, as the
      // reclaim window below is not: the destination is picked among accounts
      // that can serve normally, so the move took the conversation onto API
      // capacity for good while the preference still named its subscription.
      if (!fallback && this.expiryRouting.enabled && this.expiryRouting.preempt
          && this._pinRolledOver(sessionId, pinned, model)) {
        // Whether to move is decided on the burndown score, so the placement
        // scoring never changes which sessions lose their cache.
        const next = this._pickLeastLoaded(exclude, model, advisorModel, 'decision');
        if (next && next.index !== idx) {
          // Decided: under adaptive "pressure" only the destination is open, and
          // that is a placement among the OTHER accounts, so the score can never
          // hand the session back. A key inside the adaptiveDistribution block
          // must not move a session in even or load mode, whose own pick already
          // named the destination.
          let dest = next;
          if (this.distributionMode === 'adaptive' && this.scoring === 'pressure') {
            const placed = this._pickLeastLoaded(new Set([...(exclude ?? []), idx]), model, advisorModel);
            if (placed) dest = placed;
          }
          // A fleet-wide rollover moves every session pinned to that account at
          // once, so the destination gets the same failover burst any other
          // switch would send it — pace it (issue #84).
          this._beginRamp(dest);
          console.log(`[TeamClaude] Session pin on "${pinned.name}" released — its weekly window rolled over; re-routing to "${dest.name}"`);
          return dest;
        }
        // The traffic did not move, so the observation is left where it is and
        // the next request asks again.
        this._noteHeldRollover(pinned, model, advisorModel, exclude);
        return pinned;
      }
      // Mirror _select's priority preemption so an operator's priority order
      // still wins over a session's stickiness.
      const betterExists = this.accounts.some(a =>
        this._isAvailable(a, model, advisorModel) && !exclude?.has(a.index) && (a.priority || 0) < (pinned.priority || 0));
      if (!betterExists) {
        // A pin past its threshold that the preference may spend on: the turn
        // stays where the conversation is. Only the episode is recorded, for
        // the log line and `onExtraUsage`. Returning a pin never moves the
        // cursor, here as above: with conversations on two preferred
        // subscriptions a move per turn flipped `current` on every request
        // and released the operator's manual switch each time. Nor does it
        // ramp, since no traffic moved onto the account.
        // The reclaim window below is not asked of such a pin: it is for a pin
        // on an account that can serve normally.
        if (fallback) {
          this._noteFallback(this._cursorKey(model, null, this._selectingProvider ?? DEFAULT_PROVIDER),
            { account: pinned, paid: fallback === 'paid' }, model, false, advisorModel, true);
          return pinned;
        }
        // The reclaim window (expiryRouting.reclaimHours, off by default): the
        // one case where pressure moves a pin that has not rolled. Asked last,
        // of a pin every other rule would keep, so it never overrides one.
        const reclaim = this._reclaimDestination(pinned, exclude, model, advisorModel);
        if (!reclaim) return pinned;
        // Paced like the rollover move above: every conversation pinned outside
        // the band moves on its next request.
        this._beginRamp(reclaim.account);
        console.log(`[TeamClaude] Session pin on "${safeLine(pinned.name, 64)}" released — reclaim: the weekly quota of "${safeLine(reclaim.account.name, 64)}" expires in ${(reclaim.msLeft / 3600_000).toFixed(1)}h (expiryRouting.reclaimHours); re-routing to "${safeLine(reclaim.account.name, 64)}"`);
        return reclaim.account;
      }
    }
    // No pin was usable, so this is a placement. Placing is aiming: it takes no
    // reading, and the next request to find the pin here takes it.
    return allowPlacement ? this._pickLeastLoaded(exclude, model, advisorModel, 'placement', true) : null;
  }

  /**
   * The reclaim window (expiryRouting.reclaimHours, #643): where a conversation
   * resting on `pinned` should move so that weekly quota about to expire is
   * spent, or null to leave it where it is. Null whenever the setting is off,
   * which leaves the pin path exactly as it was.
   *
   * Expiry pressure places new conversations on the account about to lose its
   * week and otherwise leaves a pinned one alone, so one long conversation
   * elsewhere can let most of that week expire. Inside the window the operator
   * names, such a pin becomes movable to an account A when all of these hold:
   *
   *   - `pinned` is outside the top pressure band for this request, so it is
   *     measured as not worth spending now. Inside the band it stays, which is
   *     also what holds a moved conversation on A.
   *   - A is in that band on a measured pressure, at the priority of `pinned`.
   *     The band only admits accounts available for this request (thresholds,
   *     caps, routes, cordon, provider), and an account admitted for discovery,
   *     with no reading, is not a reason to give up a cache.
   *   - A's deadline (its governing weekly reset, or its end time when sooner:
   *     the clock its pressure is priced on) is ahead, and within the window.
   *   - A's deadline is sooner than the one `pinned` has ahead of it. A move is
   *     therefore always toward the earlier deadline, and two accounts inside
   *     the window cannot hand a conversation back and forth as each is drained
   *     past the other, which a tolerance of 1 would otherwise allow.
   *   - A and `pinned` are known to be one organization, unless
   *     reclaimAcrossOrganizations is set: across organizations the move costs
   *     the prompt cache and the thinking blocks, and unknown is not the same.
   *   - fiveHourSoftMargin is not keeping new conversations off A.
   *
   * Among several such accounts the destination is the one placement would
   * give a new conversation, were they the whole fleet.
   *
   * Reads only; the caller moves the conversation by returning the account,
   * and the pin follows when the request is routed (recordSession), as for
   * any other move.
   *
   * @param {Record<string, any>} pinned  available, and not outranked on priority
   * @param {Set<number>|null} exclude
   * @param {*} model  loosely typed, like the availability checks it feeds
   * @param {*} advisorModel
   * @returns {{ account: Record<string, any>, msLeft: number }|null}
   */
  _reclaimDestination(pinned, exclude, model, advisorModel) {
    const routing = this.expiryRouting;
    if (!routing?.enabled || !(routing.reclaimHours > 0)) return null;
    const band = this._bandedCandidates(exclude, model, advisorModel);
    // Also the answer when nothing was banded: a lone candidate, or no measured
    // pressure anywhere, hands every candidate back, `pinned` among them.
    if (band.includes(pinned)) return null;
    const now = Date.now();
    const windowMs = routing.reclaimHours * 3600_000;
    const ownDeadline = this._rankingReset(pinned, model, now);
    const soft = this._withoutFiveHourSoft(exclude, model, advisorModel);
    const movable = band.filter(a => {
      if ((a.priority || 0) !== (pinned.priority || 0) || soft?.has(a.index)) return false;
      if (this._pressureVariant(a, model, now).kind !== 'known') return false;
      const deadline = this._rankingReset(a, model, now);
      if (!deadline || deadline <= now || deadline - now > windowMs) return false;
      if (ownDeadline && ownDeadline > now && ownDeadline <= deadline) return false;
      return routing.reclaimAcrossOrganizations || sameOrg(a, pinned) === true;
    });
    if (!movable.length) return null;
    const others = this.accounts.filter(a => !movable.includes(a)).map(a => a.index);
    const account = movable.length === 1
      ? movable[0]
      : this._pickLeastLoaded(new Set([...(exclude ?? []), ...others]), model, advisorModel);
    if (!account || !movable.includes(account)) return null;
    return { account, msLeft: /** @type {number} */ (this._rankingReset(account, model, now)) - now };
  }

  /** Where a new session goes, per the configured distribution mode. Adaptive
   * scores the tier by remaining credit and congestion; even (the original)
   * spreads by active-session count; affinity puts a 5-hour window about to
   * reset ahead of the adaptive score; load spreads by the requests each
   * account carried in the last LOAD_WINDOW_MS, with the even keys as
   * tie-breaks.
   * `purpose` is 'placement' (a new session, or the destination of a move already
   * decided) or 'decision' (whether a pinned session moves at all).
   * `announce` logs the affinity reason: set by the placement paths and not by
   * the status readout, which asks every second.
   * @param {Set<number>|null} [exclude]
   * @param {string|null} [model]
   * @param {string|null} [advisorModel]
   * @param {'placement'|'decision'} [purpose]
   * @param {boolean} [announce]
   * @returns {Record<string, any>|null} */
  _pickLeastLoaded(exclude = null, model = null, advisorModel = null, purpose = 'placement', announce = false) {
    if (this.distributionMode === 'remaining') return this._pickBestAvailable(exclude, model, advisorModel);
    if (this.distributionMode === 'load') {
      return this._pickLeastLoadedEven(exclude, model, advisorModel, { byRequests: true });
    }
    if (this.distributionMode === 'affinity') {
      const near = this._pickNearReset(exclude, model, advisorModel);
      if (near) {
        if (announce) {
          const minutes = Math.max(0, Math.round((near.resetAt - Date.now()) / 60_000));
          console.log(`[TeamClaude] Affinity: placing conversation on "${safeLine(near.account.name, 64)}" — 5h window resets in ${minutes}m`);
        }
        return near.account;
      }
    }
    if (this._scoresAdaptively()) {
      // A preference about where new work goes, so whether a pinned session
      // moves never reads it; the destination of a decided move does. Ahead of
      // the band, which could otherwise narrow to the account being avoided.
      const held = purpose === 'placement' ? this._withoutFiveHourSoft(exclude, model, advisorModel) : exclude;
      const picked = this._pickAdaptive(held, model, advisorModel, purpose);
      if (picked && announce && this.distributionMode === 'affinity') {
        const window = this._adaptiveWindow(picked, model);
        const used = Number.isFinite(window.utilization) ? `${Math.round(window.utilization * 100)}%` : 'unknown';
        console.log(`[TeamClaude] Affinity: placing conversation on "${safeLine(picked.name, 64)}" — fullest (${window.bucket} ${used})`);
      }
      // The even walk ranks by active conversations, which affinity ignores:
      // when every score is zero it takes the fullest window outright.
      if (!picked && this.distributionMode === 'affinity') {
        const fullest = this._pickFullest(held, model, advisorModel);
        if (fullest) return fullest;
      }
      // Adaptive can legitimately score every candidate at zero — the whole
      // tier is inside its reserve — and that is not a reason to refuse a
      // request. Fall through to the even walk, which still returns the least
      // loaded of them, and let the switch threshold be what actually takes an
      // account out of rotation.
      if (picked) return picked;
      return this._pickLeastLoadedEven(held, model, advisorModel);
    }
    return this._pickLeastLoadedEven(exclude, model, advisorModel);
  }

  /** The quota window whose utilization adaptive scoring is using. Family
   * requests consume both their family window and the shared weekly window, so
   * the tighter one supplies utilization and burn reserve as
   * one unit. Dynamic scoped windows use the same `scoped:<family>` key that the
   * learner is fed from usage-probe observations. */
  _adaptiveWindow(account, model) {
    const requested = this._weeklyBucketFor(model);
    const q = account.quota;
    /** @type {{ bucket: string, utilization: number, resetAt: number|null }[]} */
    const windows = [];
    const add = (bucket, utilization, resetAt) => {
      if (Number.isFinite(utilization)) windows.push({ bucket, utilization, resetAt: resetAt ?? null });
    };

    add(requested, q[requested], q[`${requested}Reset`]);
    if (requested !== 'unified7d') {
      add('unified7d', q.unified7d, q.unified7dReset);
    } else {
      const scoped = this._scopedWeekly(account, model);
      if (scoped) add(`scoped:${modelFamily(model)}`, scoped.utilization, scoped.resetAt);
    }
    // Affinity mode spends the fullest window first whichever clock it runs on,
    // so the 5-hour bucket competes too. Adaptive keeps its weekly-only view:
    // the 5-hour window's short horizon would otherwise dominate a score meant
    // to finish weekly windows off.
    if (this.distributionMode === 'affinity') add('unified5h', q.unified5h, q.unified5hReset);
    if (!windows.length) return { bucket: requested, utilization: null, resetAt: null };

    if (this.distributionMode === 'affinity') {
      // The windows taper toward different walls once the threshold is a
      // per-bucket table, so raw utilization can name the wrong one: 79% of a
      // 5-hour window with an 80% threshold is tighter than 85% of a weekly
      // with a 98% one. Rank by headroom to each window's own threshold.
      /** @param {{ bucket: string, utilization: number }} w */
      const headroom = w => this.thresholdFor(this._windowThresholdBucket(w.bucket, requested), account) - w.utilization;
      windows.sort((a, b) => {
        const ha = headroom(a);
        const hb = headroom(b);
        if (ha !== hb) return ha - hb;
        return (a.resetAt ?? Infinity) - (b.resetAt ?? Infinity);
      });
      return windows[0];
    }
    windows.sort((a, b) => {
      if (a.utilization !== b.utilization) return b.utilization - a.utilization;
      return (a.resetAt ?? Infinity) - (b.resetAt ?? Infinity);
    });
    return windows[0];
  }

  /**
   * Adaptive selection: among the highest-priority eligible accounts, pick the
   * best score from adaptive-distribution.js — least remaining weekly credit
   * (weighted by the authoritative subscription tier), tapered off as
   * the account nears its switch threshold, and discounted by how much work is
   * already on it.
   *
   * Priority is applied as a hard filter first, exactly as the other selection
   * paths apply it, so an operator's ordering still outranks every adaptive
   * consideration. Scoring only ever chooses WITHIN a tier.
   */
  /**
   * The load adaptive scoring sees on an account: its active sessions plus
   * the requests in flight on it. One definition, used both where the score
   * is computed and where the concurrency learner is taught (release,
   * pauseAccount), so the learned cap and the load compared against it are
   * in the same unit. It is a scoring input, not an admission bound: admit()
   * paces on the storm ramp, never on this.
   */
  _adaptiveLoad(account, now = Date.now()) {
    const inFlight = account.inFlight || 0;
    // Affinity mode ranks on quota alone: a pinned conversation is not work in
    // progress, and counting pins would spill new conversations off the account
    // the ranking chose. Only requests actually in flight count as load there.
    // The concurrency learner is taught through this same function, so the cap
    // it learns in affinity mode is in the unit this score compares it with.
    if (this.distributionMode === 'affinity') return inFlight;
    return this.sessionTracker.activeCountFor(account.index, now) + inFlight;
  }

  /** The threshold bucket a scored window tapers toward. A weekly window, shared
   * or scoped, tapers toward the requested weekly bucket's threshold as it
   * always has; the 5-hour window (affinity mode only) toward its own.
   * @param {string} windowBucket
   * @param {string} weeklyBucket */
  _windowThresholdBucket(windowBucket, weeklyBucket) {
    return windowBucket === 'unified5h' ? 'unified5h' : weeklyBucket;
  }

  /**
   * Affinity mode's first tier: the account whose 5-hour window resets within
   * `affinity.nearResetMinutes`, soonest first. Quota in that window is gone
   * at the reset whether or not it was spent, so a conversation placed there
   * now costs nothing that a later placement would still have. Two guards keep
   * it honest: the account must have room in its governing weekly (at least
   * `affinity.weeklyHeadroom` below that bucket's threshold), since the weekly
   * is also metered and does not reset in minutes; and only the top priority
   * tier of the admitted set competes, as in every other picker.
   * @param {Set<number>|null} [exclude]
   * @param {string|null} [model]
   * @param {string|null} [advisorModel]
   * @returns {{ account: any, resetAt: number }|null}
   */
  _pickNearReset(exclude = null, model = null, advisorModel = null) {
    const now = Date.now();
    const horizon = now + this.affinity.nearResetMinutes * 60_000;
    // Every available account, NOT the expiry-pressure band: that band ranks
    // weekly horizons, and a 5-hour window about to reset is urgent on a
    // clock the band never looks at. Banding first would drop exactly the
    // account this tier exists to find.
    const eligible = this._availableCandidates(exclude, model, advisorModel);
    if (eligible.length === 0) return null;
    const topPriority = Math.min(...eligible.map(a => a.priority || 0));
    const weeklyBucket = this._weeklyBucketFor(model);
    /** @type {{ account: any, resetAt: number }|null} */
    let best = null;
    for (const account of eligible) {
      if ((account.priority || 0) !== topPriority) continue;
      const q = account.quota;
      // _isAvailable (via _bandedCandidates) has already cleared an expired
      // window, so a reset still on the account is in the future.
      const resetAt = q.unified5hReset;
      if (typeof resetAt !== 'number' || !Number.isFinite(resetAt) || resetAt > horizon || q.unified5h == null) continue;
      // Unknown weekly is not a known-full weekly: it stays eligible, as the
      // availability gate treats it.
      const weekly = this._governingWeekly(account, model);
      const ceiling = this.thresholdFor(weeklyBucket, account) - this.affinity.weeklyHeadroom;
      if (weekly != null && weekly > ceiling) continue;
      if (!best || resetAt < best.resetAt) best = { account, resetAt };
    }
    return best;
  }

  /** The accounts a placement may choose from before any pressure banding:
   * not excluded by this request, and able to serve it.
   * @param {Set<number>|null} [exclude]
   * @param {*} [model]
   * @param {*} [advisorModel] */
  _availableCandidates(exclude = null, model = null, advisorModel = null) {
    return this.accounts.filter(a => !exclude?.has(a.index) && this._isAvailable(a, model, advisorModel));
  }

  /**
   * Affinity mode's last resort, in place of the even walk: the top-priority
   * account with the fullest scored window, soonest reset breaking ties and an
   * unknown utilization sorting last. Reached only when the adaptive score is
   * zero for every candidate.
   * @param {Set<number>|null} [exclude]
   * @param {string|null} [model]
   * @param {string|null} [advisorModel] */
  _pickFullest(exclude = null, model = null, advisorModel = null) {
    const eligible = this._bandedCandidates(exclude, model, advisorModel);
    if (eligible.length === 0) return null;
    const topPriority = Math.min(...eligible.map(a => a.priority || 0));
    /** @type {any} */
    let best = null;
    let bestUsed = -Infinity;
    let bestReset = Infinity;
    for (const account of eligible) {
      if ((account.priority || 0) !== topPriority) continue;
      const window = this._adaptiveWindow(account, model);
      const used = typeof window.utilization === 'number' && Number.isFinite(window.utilization) ? window.utilization : -1;
      const reset = window.resetAt ?? this._governingWeeklyReset(account, model) ?? Infinity;
      if (used > bestUsed || (used === bestUsed && reset < bestReset)) {
        best = account;
        bestUsed = used;
        bestReset = reset;
      }
    }
    return best;
  }

  /**
   * Whether affinity mode is holding `pinKey` on account `accountIndex` for
   * `model`: the conversation is pinned there and the account can still serve
   * the request. The server asks this before a one-hop detour, because a hop
   * lands the conversation on another account and re-pins it there, and the
   * mode promised the conversation stays put until its account is out of usage.
   * A 429 pause is not that: _isAvailable does not read the pause, so the
   * request waits in place instead. Nor is a cordon on an account the
   * conversation is already on: the cordon keeps it there (_keepOnCordoned).
   * @param {string|null|undefined} pinKey
   * @param {number} accountIndex
   * @param {*} [model]
   * @param {*} [advisorModel] */
  affinityPinHolds(pinKey, accountIndex, model = null, advisorModel = null) {
    if ((this.distributionMode !== 'affinity' && this.distributionMode !== 'remaining') || !pinKey) return false;
    if (!this.sessionTracker.pinnedAccounts(pinKey).includes(accountIndex)) return false;
    const account = this.accounts[accountIndex];
    if (!account) return false;
    if (this._isAvailable(account, model, advisorModel)) return true;
    return this.unavailableReason(account, model, advisorModel) === 'cordoned'
      && this.cordonKeeps(pinKey, model).has(accountIndex);
  }

  /**
   * Whether affinity mode holds `pinKey` on some account OTHER than
   * `accountIndex` that can still serve `model`. A request detoured onto
   * `accountIndex` by a hop must not re-pin the conversation there while its
   * own account is fine: the next request goes back where the cache is.
   * @param {string|null|undefined} pinKey
   * @param {number} accountIndex
   * @param {*} [model]
   * @param {*} [advisorModel] */
  affinityPinnedElsewhere(pinKey, accountIndex, model = null, advisorModel = null) {
    if ((this.distributionMode !== 'affinity' && this.distributionMode !== 'remaining') || !pinKey) return false;
    return this.sessionTracker.pinnedAccounts(pinKey)
      .some(idx => idx !== accountIndex && this.affinityPinHolds(pinKey, idx, model, advisorModel));
  }

  /** Apply the `affinity` config block; safe on every config reload. A value
   * that is not a finite number in range takes the default rather than
   * breaking placement, in the same spirit as setExpiryRouting.
   * @param {unknown} cfg */
  setAffinity(cfg) {
    const c = /** @type {Record<string, unknown>} */ ((cfg && typeof cfg === 'object' && !Array.isArray(cfg)) ? cfg : {});
    const minutes = c.nearResetMinutes;
    const headroom = c.weeklyHeadroom;
    this.affinity = {
      nearResetMinutes: typeof minutes === 'number' && Number.isFinite(minutes) && minutes >= 0
        ? minutes : AFFINITY_DEFAULTS.nearResetMinutes,
      weeklyHeadroom: typeof headroom === 'number' && Number.isFinite(headroom) && headroom >= 0 && headroom <= 1
        ? headroom : AFFINITY_DEFAULTS.weeklyHeadroom,
    };
  }

  /**
   * @param {Set<number>|null} [exclude]
   * @param {string|null} [model]
   * @param {string|null} [advisorModel]
   * @param {'placement'|'decision'} [purpose]
   * @returns {Record<string, any>|null}
   */
  _pickAdaptive(exclude = null, model = null, advisorModel = null, purpose = 'placement') {
    const now = Date.now();
    const byPressure = this.scoring === 'pressure' && purpose !== 'decision';
    // Pressure only when this pick is a placement: the decision whether a pinned
    // session moves is scored on burndown whatever the block says.
    const scoring = { ...this.burnRateLearner.opts, scoring: byPressure ? 'pressure' : 'burndown' };
    const bucket = this._weeklyBucketFor(model);

    // The SAME candidate set the even walk uses, so adaptive cannot quietly
    // bypass expiry routing: with it off this is every eligible account, and
    // with it on it is the top pressure band — which is where that feature
    // intends distribution to spread (see _topPressureBand). Adaptive then
    // decides WITHIN the admitted set, which is the layering the two want:
    // expiry picks which windows are urgent, adaptive picks which of those to
    // spend and how hard.
    const eligible = this._bandedCandidates(exclude, model, advisorModel);
    if (eligible.length === 0) return null;
    // Banding may still span priorities (it passes everything through when
    // expiry routing is off), so the tier filter stays: an operator's ordering
    // outranks every adaptive consideration.
    const topPriority = Math.min(...eligible.map(a => a.priority || 0));
    const ranked = eligible.filter(a => (a.priority || 0) === topPriority);
    if (ranked.length === 1) return ranked[0];
    // The same floor the even walk applies ahead of its load terms (see
    // _belowBandFloor): with expiry routing on, an account the tree knows is
    // nearly spent waits behind the ones that are not, and is scored only when
    // nothing above the floor is available. Inert when the knob is off.
    const spent = this._belowBandFloor(ranked, model, now);
    const aboveFloor = ranked.filter((_, i) => !spent[i]);
    const tier = aboveFloor.length ? aboveFloor : ranked;
    if (tier.length === 1) return tier[0];

    // The OAuth profile already names the subscription tier. Reuse the same
    // 1x/5x/20x mapping as quota summary instead of estimating plan size from
    // token deltas. If any candidate has an unknown/future tier, keep the whole
    // comparison in fractions rather than mixing unlike units.
    const windows = tier.map(a => this._adaptiveWindow(a, model));
    const planWeights = tier.map(a => quotaTier(a).weight);
    const usePlanWeights = planWeights.every(weight => weight != null && weight > 0);

    // Per-account, not hoisted above the tier: an account with its own
    // switchThreshold (issue #409) tapers toward ITS OWN wall, not the fleet's.
    const candidates = tier.map((account, i) => ({
      account,
      index: account.index,
      utilization: windows[i].utilization,
      threshold: this.thresholdFor(this._windowThresholdBucket(windows[i].bucket, bucket), account),
      capacity: usePlanWeights ? planWeights[i] : null,
      reserve: this.burnRateLearner.reserve(account.index, windows[i].bucket),
      load: this._adaptiveLoad(account, now),
      concCap: this.concurrencyLearner.cap(account.index),
      ...(byPressure ? { pressure: this._placementPressure(account, model, now) } : {}),
      ...(byPressure && this.pressureFiveHour ? { fiveHourFactor: this._fiveHourFactor(account, now) } : {}),
    }));
    const maxRemaining = Math.max(...candidates.map(c => {
      const u = Number.isFinite(c.utilization) ? c.utilization : 0;
      const head = Math.max(0, c.threshold - u);
      return c.capacity != null ? c.capacity * head : head;
    }));

    let best = null;
    let bestScore = -Infinity;
    let bestReset = Infinity;
    for (const c of candidates) {
      // The operator's adaptive settings, maxBurnBoost among them; the learner
      // holds them merged over the defaults.
      const { score } = scoreCandidate({ ...c, maxRemaining }, scoring);
      // Soonest weekly reset breaks a tie, matching the rest of selection: on
      // an idle fleet every candidate scores identically, and without this the
      // winner would be array order.
      const reset = this._deadline(c.account, this._governingWeeklyReset(c.account, model), now) || -Infinity;
      if (score > bestScore || (score === bestScore && reset < bestReset)) {
        best = c.account;
        bestScore = score;
        bestReset = reset;
      }
    }
    return bestScore > 0 ? best : null;
  }

  /** Best-available biased toward the fewest active sessions, so new sessions
   * spread across equal-priority accounts instead of funnelling onto one. Order:
   * priority → [top pressure band, when expiry routing is on] → fewest active
   * sessions → fewest in-flight → highest expiry pressure (inert when expiry
   * routing is off) → soonest weekly reset (the existing tiebreak).
   *
   * With `byRequests` (the load mode) one key goes ahead of the session count:
   * fewest requests routed to the account in the last LOAD_WINDOW_MS. Sessions
   * are not interchangeable — a fleet lane in a build loop sends a hundred
   * requests in the time an interactive session sends five — so equal session
   * counts left one account carrying a third of a 14-account pool's traffic.
   * Counting what each account actually served places the next session where
   * the least work is, and the session stays pinned there for cache reuse as
   * in every other mode.
   * @param {Set<number>|null} [exclude]
   * @param {string|null} [model]
   * @param {string|null} [advisorModel]
   * @param {{ byRequests?: boolean, candidates?: Array<Record<string, any>>|null }} [options]
   * @returns {Record<string, any>|null} */
  _pickLeastLoadedEven(exclude = null, model = null, advisorModel = null, { byRequests = false, candidates: preferred = null } = {}) {
    const now = Date.now();
    const candidates = preferred ?? this._bandedCandidates(exclude, model, advisorModel);
    // One clock for every candidate: pressure rises continuously as a window
    // nears its reset, so scoring two accounts at different instants decides an
    // exact tie on the microseconds between two Date.now() reads.
    const pressures = this._rankedPressures(candidates, model, now);
    // Ahead of the load terms, because it is the one thing load must not
    // override: an account the tree knows is nearly spent (see _belowBandFloor).
    const spent = this._belowBandFloor(candidates, model, now);
    let best = null;
    let bestPriority = Infinity;
    let bestSpent = Infinity;
    let bestRequests = Infinity;
    let bestSessions = Infinity;
    let bestInFlight = Infinity;
    let bestPressure = Infinity;
    let bestReset = Infinity;
    candidates.forEach((account, i) => {
      const priority = account.priority || 0;
      const heldOff = spent[i];
      const requests = byRequests ? this.sessionTracker.recentRequestsFor(account.index, now) : 0;
      const sessions = this.sessionTracker.activeCountFor(account.index, now);
      const inFlight = account.inFlight || 0;
      const pressure = pressures[i];
      const reset = this._rankedReset(account, model, now);
      const samePriority = priority === bestPriority;
      const sameSpend = samePriority && heldOff === bestSpent;
      const sameLoad = sameSpend && requests === bestRequests;
      if (priority < bestPriority
        || (samePriority && heldOff < bestSpent)
        || (sameSpend && requests < bestRequests)
        || (sameLoad && sessions < bestSessions)
        || (sameLoad && sessions === bestSessions && inFlight < bestInFlight)
        || (sameLoad && sessions === bestSessions && inFlight === bestInFlight && pressure < bestPressure)
        || (sameLoad && sessions === bestSessions && inFlight === bestInFlight && pressure === bestPressure && reset < bestReset)) {
        best = account;
        bestPriority = priority;
        bestSpent = heldOff;
        bestRequests = requests;
        bestSessions = sessions;
        bestInFlight = inFlight;
        bestPressure = pressure;
        bestReset = reset;
      }
    });
    return best;
  }

  /** Record that a session's request was served by an account (always on, even
   * when distribution is off — the readout is passive). This is what pins a
   * session for future affinity, for the weekly bucket this request spent.
   *
   * The executor's bucket only. An advisor sub-inference runs on the SAME
   * account and spends its family's quota there too, but selection degrades to
   * executor-only when no account is eligible for both models, and upstream
   * then drops the advisor call — so the account may or may not have served
   * that family, and only selection knows which. Claiming it here on a request
   * that was degraded would pin a family to an account that never served it,
   * quite possibly one that cannot. Unclaimed means the session routes that
   * family afresh next request, which is what it did before it had a pin. */
  recordSession(sessionId, accountIndex, model = null) {
    // A request picked an account that a reload has since retired (replaceAccount).
    if (!sessionId || !this.accounts[accountIndex]) return;
    const bucket = this._weeklyBucketFor(model);
    // The pin alone: this runs before the destination's token is refreshed and
    // long before the upstream fetch, so it names where the request is being
    // SENT, and being sent somewhere is not arriving there. The observation is
    // taken where the evidence is, at the start of the NEXT request from
    // wherever this one left the pin (see _restOn).
    const record = this.sessionTracker.touch(sessionId, accountIndex, bucket);
    if (record && model) record.model = model;
    // The load mode's input: one entry per routed request that carries a
    // session id, in every mode, so switching to load starts from a warm picture.
    this.sessionTracker.noteRouted(accountIndex);
    // Except the FIRST one, which discards nothing: otherwise a session's
    // opening window is first-sighted a request late (see _firstSightOn).
    if (!this.expiryRouting.enabled || !this.expiryRouting.preempt) return;
    this._firstSightOn(this.sessionTracker.refsFor(sessionId, bucket, true),
      this.accounts[accountIndex]);
  }

  /**
   * Which account a client session is on, from its conversations seen within the
   * active window of its LAST request. `cost`: the largest context among them,
   * null for a conversation with no response on record (one restored across a
   * restart, until its next response). `shown`: the manual pin, else the newest
   * one's pin in `cost`'s bucket. A conversation with no model on record (a
   * restored one) is in the bucket of its newest pin. `served`: that pin, under
   * a manual pin too.
   * @param {string|null} sessionId
   * @param {number} [now]
   * @returns {{ shown: { index: number|null, name: string|null, via: 'manual'|'affinity' }|null,
   *   cost: { model: string|null, bucket: string, context: number|null }|null, served: number|null }|null}
   */
  sessionAccount(sessionId, now = Date.now()) {
    const rows = this.sessionTracker.conversationsOf(sessionId, now);
    let cost = null;
    let display = null;
    if (rows.length) {
      const last = Math.max(...rows.map(r => r.lastSeen));
      const recent = rows
        .filter(r => last - r.lastSeen <= this.sessionTracker.activeTtlMs)
        .map(r => {
          const bucket = r.model != null ? this._weeklyBucketFor(r.model) : r.pinBucket ?? this._weeklyBucketFor(null);
          return { row: r, bucket, context: r.tokens[bucket]?.context ?? null };
        });
      const size = (/** @type {{ context: number|null }} */ c) => c.context ?? -1;
      const big = recent.reduce((a, b) => (size(b) > size(a) ? b : a));
      cost = { model: big.row.model, bucket: big.bucket, context: big.context };
      display = recent.filter(c => c.bucket === big.bucket).reduce((a, b) =>
        (b.row.lastSeen > a.row.lastSeen || (b.row.lastSeen === a.row.lastSeen && size(b) > size(a)) ? b : a)).row;
    }
    const served = display && cost
      ? display.pins[cost.bucket] ?? this.sessionTracker.pinnedAccounts(display.id, now)[0] ?? null
      : null;
    let shown = null;
    const manual = this.sessionPins.peek(sessionId, now);
    if (manual != null) {
      const index = this.accounts.findIndex(a => a.name === manual);
      shown = { index: index < 0 ? null : index, name: manual, via: /** @type {const} */ ('manual') };
    } else if (served != null) {
      shown = { index: served, name: this.accounts[served]?.name ?? null, via: /** @type {const} */ ('affinity') };
    }
    return shown || cost ? { shown, cost, served } : null;
  }

  /** @param {any} cfg  the `sessionAdvice` config block */
  setSessionAdvice(cfg) {
    this.sessionAdviceConfig = normalizeSessionAdvice(cfg);
  }

  /**
   * Hold `sessionId`'s move advice for `cooldownMinutes`, after a move or a
   * decline. Does nothing while the feature is off; returns whether it held.
   * @param {string} sessionId
   * @param {number} [now]
   */
  noteAdviceCooldown(sessionId, now = Date.now()) {
    if (!this.sessionAdviceConfig.enabled) return false;
    for (const [id, until] of this.adviceCooldowns) if (until <= now) this.adviceCooldowns.delete(id);
    this.adviceCooldowns.delete(sessionId);
    while (this.adviceCooldowns.size >= MAX_SESSION_PINS) {
      this.adviceCooldowns.delete(/** @type {string} */ (this.adviceCooldowns.keys().next().value));
    }
    this.adviceCooldowns.set(sessionId, now + this.sessionAdviceConfig.cooldownMinutes * 60_000);
    return true;
  }

  /**
   * Whether `sessionId` should move, and where. Gathers the snapshot
   * decideAdvice judges; it scans every conversation, so it is for the control
   * plane, never the request path.
   * @param {string} sessionId
   * @param {number} [now]
   */
  sessionAdvice(sessionId, now = Date.now()) {
    const cfg = this.sessionAdviceConfig;
    const found = this.sessionAccount(sessionId, now);
    const shown = found?.shown ?? null;
    const account = shown?.name ?? null;
    const via = shown?.via ?? null;
    /** @type {any} */
    const model = found?.cost?.model ?? null;
    const context = found?.cost?.context ?? null;
    const current = shown?.index != null ? this.accounts[shown.index] : null;
    // Only read the fleet when the answer can depend on it: the reads clear
    // expired windows and throttles, as a status read does.
    const judged = cfg.enabled && shown != null;
    let currentAvailable = false;
    let routerMoves = false;
    let inBand = false;
    let destination = null;
    // The provider of the session's traffic: that of the account its requests
    // were routed to, which for a manual pin is the one before the pin. A
    // subscription of another provider can neither set the band nor take the move.
    const servedAccount = found?.served != null ? this.accounts[found.served] : null;
    const provider = servedAccount || current ? providerOf(servedAccount ?? current) : DEFAULT_PROVIDER;
    if (judged) {
      if (shown.via === 'manual') {
        // A manual pin is forwarded unless the pin gate bars it, and never fails
        // over: on an account upstream has stopped serving (its limit reached,
        // or in error) every request fails until the pin is moved or dropped,
        // and the cooldown the move itself started must not hide that. Any
        // other reason (disabled, its own switch threshold, a cordon, a route)
        // does not stop a pin, and is judged by the band like a serving account.
        const reason = current ? this.unavailableReason(current, model) : 'error';
        currentAvailable = !!current && !this.pinBars(current, model, null, provider)
          && !PIN_NOT_SERVED.has(/** @type {string} */ (reason));
      } else {
        // A cordoned account takes no new work but keeps the conversations on it
        // (_keepOnCordoned, which returns ahead of the reclaim window), so it serves them.
        const unavailable = current ? this.unavailableReason(current, model) : 'error';
        const cordoned = unavailable === 'cordoned';
        currentAvailable = unavailable === null || cordoned;
        if (currentAvailable) {
          const acct = /** @type {Record<string, any>} */ (current);
          // In _pickActiveAccount's order: an available route pin wins outright;
          // the cordon keep runs unless a route pin to a healthy account exists;
          // session affinity (priority, then reclaim) only with no route pin at all.
          const routePin = this._pinnedAccountForModel(model);
          const keepsCordon = !routePin || routePin.cordoned;
          const affinity = this.distributeSessions && !routePin;
          const others = this._excludeOtherProviders(null, providerOf(acct));
          if (routePin && this._isAvailable(routePin, model)) {
            routerMoves = routePin.index !== acct.index;
          } else if (cordoned && !keepsCordon) {
            routerMoves = true; // the fleet walk never picks a cordoned account
          } else {
            // _keepOnCordoned and _selectForSession compare inline as
            // _outrankedByPriority does; the fleet walk (_select) uses _preemptedBy.
            const outranked = cordoned || affinity
              ? this._outrankedByPriority(acct, model, null, others)
              : this._preemptedBy(acct, model, null, others, providerOf(acct));
            routerMoves = outranked != null
              || (!cordoned && affinity && this._reclaimDestination(acct, null, model, null) != null);
            // Without session affinity nothing ties the session to the account
            // that served it last: its next request goes where the fleet walk
            // rests (a manual switch, or rotation since). When that is another
            // account the router has already moved it, and a recommendation
            // would pin it somewhere the walk was not going.
            if (!routerMoves && !cordoned && !affinity) {
              const next = this.previewRouteIndex(model, provider);
              routerMoves = next != null && next !== acct.index;
            }
          }
        }
      }
      const foreign = this._excludeOtherProviders(null, provider);
      const banded = this._bandedCandidates(foreign, model);
      const top = Math.min(...banded.map(a => a.priority || 0));
      inBand = !!current && banded.some(a => a.index === current.index && (a.priority || 0) === top);
      // With no model on record (a restored conversation) a destination is named
      // only where the model could not change it: the shared bucket and no routes.
      const modelFree = (found?.cost?.bucket ?? this._weeklyBucketFor(null)) === this._weeklyBucketFor(null)
        && !this.routes?.length && !this.accounts.some(a => a.models?.length);
      if (model != null || modelFree) {
        const exclude = new Set(foreign || []);
        if (current) exclude.add(current.index);
        destination = this._pickLeastLoaded(exclude, model)?.name ?? null;
      }
    }
    const decision = decideAdvice({
      now,
      enabled: cfg.enabled,
      maxContextTokens: cfg.maxContextTokens,
      expiryOn: !!this.expiryRouting?.enabled,
      account,
      via,
      context,
      currentAvailable,
      routerMoves,
      inBand,
      destination,
      cooldownUntil: this.adviceCooldowns.get(sessionId) ?? null,
    });
    return {
      account,
      via,
      context,
      advice: { enabled: cfg.enabled, ask: cfg.ask },
      ...decision,
    };
  }

  /** Mark a session request as in flight / finished. Paired around the whole
   * client request (including retries) so a long streaming completion keeps the
   * session counted as active for its full duration. */
  beginSession(sessionId, metadata = null) {
    if (sessionId) this.sessionTracker.beginRequest(sessionId, undefined, metadata);
  }

  /**
   * `usable`: true if the client got an answer it can act on, false if it got
   * nothing, null if it walked away (which is neither). Defaults to null so an
   * existing caller records no outcome.
   *
   * Recorded BEFORE endRequest: while the request is still in flight the
   * session cannot be swept, so the outcome always lands on the record that
   * produced it.
   */
  endSession(sessionId, usable = null) {
    if (!sessionId) return;
    if (usable !== null) this.sessionTracker.recordOutcome(sessionId, usable);
    this.sessionTracker.endRequest(sessionId);
  }

  /**
   * A threaded request filed under `pinKey` was answered with `messageId`
   * (after `previousId`, for a continue), so a continue naming it can find its
   * conversation (see SessionTracker.threadOwner).
   *
   * @param {string|null} pinKey
   * @param {string} messageId
   * @param {string|null} [previousId]
   */
  recordThreadMessage(pinKey, messageId, previousId = null) {
    if (pinKey) this.sessionTracker.recordThreadMessage(pinKey, messageId, previousId);
  }

  /**
   * The conversation of `sessionId` that produced message `messageId`, or null.
   *
   * @param {string|null} sessionId
   * @param {unknown} messageId
   * @returns {{ key: string, conversation: string|null }|null}
   */
  threadOwner(sessionId, messageId) {
    return this.sessionTracker.threadOwner(sessionId, messageId);
  }

  /**
   * Record a client request's outcome WITHOUT closing an in-flight hold — for
   * the exits that answer or refuse before beginSession ever opened one.
   */
  recordOutcome(sessionId, usable) {
    if (!sessionId || usable === null) return;
    this.sessionTracker.recordOutcome(sessionId, usable);
  }

  /**
   * The same, for an exit that can name only the client session — every live
   * conversation of it takes the outcome (see SessionTracker).
   *
   * @param {string|null} sessionId
   * @param {boolean|null} usable
   */
  recordOutcomeForSession(sessionId, usable) {
    if (!sessionId || usable === null) return;
    this.sessionTracker.recordOutcomeForSession(sessionId, usable);
  }

  /**
   * Per-account diagnostics for adaptive distribution: the profile plan tier,
   * relative score weight, and actual next target.
   *
   * This exists to make the mode auditable. Adaptive routing is the one mode
   * whose decision is not readable off the account list — "3 sessions here, 1
   * there" is the same picture whether that split is what the rule intended or
   * the opposite of it. The normalized weight explains the score without
   * pretending the deterministic maximum-score picker is probabilistic; `next`
   * names the account the picker will actually choose.
   *
   * Returns an empty array outside adaptive mode — the numbers are still being
   * learned, but nothing is routing on them, and presenting them as if they
   * governed anything would misreport what the proxy is doing.
   *
   * A subscription competes only with subscriptions of its own provider (see
   * _excludeOtherProviders), so there is one draw per provider present in the
   * fleet: with no `provider` given, every account is reported against the
   * draw its own provider runs, and a Codex account is shown competing with
   * the other Codex accounts rather than as a permanent bystander to the
   * Anthropic one. Naming a provider reports the whole fleet against that
   * provider's draw alone.
   */
  adaptiveStats(model = null, provider = null) {
    if (!this._scoresAdaptively()) return [];
    if (provider != null) return this._adaptiveStatsFor(model, provider, this.accounts);
    const rows = [];
    for (const p of new Set(this.accounts.map(a => providerOf(a)))) {
      rows.push(...this._adaptiveStatsFor(model, p, this.accounts.filter(a => providerOf(a) === p)));
    }
    return rows;
  }

  /**
   * adaptiveStats for a status read, which the TUI takes once a second: the
   * last pass is reused for ADAPTIVE_STATS_CACHE_MS. Only time invalidates it —
   * a change inside the window shows up on the next tick, which is also the
   * first tick that could have shown it.
   */
  _adaptiveStatsCached(now = Date.now()) {
    if (!this._scoresAdaptively()) return [];
    const cached = this._adaptiveStatsCache;
    if (cached && now >= cached.at && now - cached.at < ADAPTIVE_STATS_CACHE_MS) return cached.rows;
    const rows = this.adaptiveStats();
    this._adaptiveStatsCache = { at: now, rows };
    return rows;
  }

  /** Whether placement runs the adaptive score: adaptive mode, and affinity
   * mode once no 5-hour window is about to reset. */
  _scoresAdaptively() {
    return this.distributionMode === 'adaptive' || this.distributionMode === 'affinity';
  }

  /** One provider's draw: the rows for `reported`, scored against the
   * candidates that provider's requests may choose from. */
  _adaptiveStatsFor(model, provider, reported) {
    const now = Date.now();
    const bucket = this._weeklyBucketFor(model);

    const excluded = this._excludeOtherProviders(null, provider);
    const eligible = this._bandedCandidates(this._withoutFiveHourSoft(excluded, model), model);
    const topPriority = eligible.length ? Math.min(...eligible.map(a => a.priority || 0)) : 0;
    // Only the accounts actually competing get a weight: an ineligible or
    // outranked account's weight is not "small", it is not in the draw at all.
    const inTier = new Set(eligible.filter(a => (a.priority || 0) === topPriority).map(a => a.index));

    const windows = new Map(reported.map(a => [a.index, this._adaptiveWindow(a, model)]));
    const planWeights = new Map(reported.map(a => [a.index, quotaTier(a).weight]));
    const usePlanWeights = [...inTier].every(i => {
      const weight = planWeights.get(i) ?? quotaTier(this.accounts[i]).weight;
      return weight != null && weight > 0;
    });

    const rows = reported.map(a => {
      const window = windows.get(a.index);
      const utilization = window.utilization;
      const u = Number.isFinite(utilization) ? utilization : 0;
      // Per-account: an account with its own switchThreshold (#409) reports
      // headroom against ITS OWN wall, not the fleet's.
      const threshold = this.thresholdFor(this._windowThresholdBucket(window.bucket, bucket), a);
      const head = Math.max(0, threshold - u);
      const planWeight = planWeights.get(a.index);
      return {
        index: a.index,
        name: a.name,
        // The account's own provider, which decides how its row is labelled:
        // `bucket` below is a Claude family name, and means nothing for a Codex
        // account, whose score comes from its own quota windows.
        provider: providerOf(a),
        // Requested family and the actual quota window supplying the adaptive
        // score. They differ when a family request is constrained by shared
        // weekly quota.
        bucket,
        window: window.bucket,
        // The ChatGPT plan name a Codex account reported (display only; the
        // weight above comes from quotaTier, which knows only Claude tiers).
        planType: a.quota?.planType ?? null,
        competing: inTier.has(a.index),
        sessions: this.sessionTracker.activeCountFor(a.index, now),
        inFlight: a.inFlight || 0,
        // The load the score sees, by the same definition the picker uses.
        load: this._adaptiveLoad(a, now),
        utilization: Number.isFinite(utilization) ? utilization : null,
        // Distance to the operator's own switch threshold for this bucket, not
        // to 100%: the threshold is where the account leaves rotation, so it is
        // the only headroom that affects a routing decision.
        headroom: head,
        threshold,
        // Authoritative relative subscription capacity from the OAuth profile.
        // Unknown future tiers stay null and make the tier fall back to plain
        // utilization fractions rather than a guessed multiplier.
        planWeight: planWeight ?? null,
        reserve: this.burnRateLearner.reserve(a.index, window.bucket),
        concCap: this.concurrencyLearner.cap(a.index),
        // What a "pressure" score is taken from. A burndown row grows nothing.
        ...(this.scoring === 'pressure' ? { scoring: 'pressure', placementPressure: this._placementPressure(a, model, now) } : {}),
        ...(this.scoring === 'pressure' && this.pressureFiveHour ? { fiveHourFactor: this._fiveHourFactor(a, now) } : {}),
        _remaining: (usePlanWeights && planWeight != null ? planWeight : 1) * head,
      };
    });

    const maxRemaining = Math.max(0, ...rows.filter(r => r.competing).map(r => r._remaining));
    let total = 0;
    for (const r of rows) {
      if (!r.competing) { r.score = 0; continue; }
      const { score } = scoreCandidate({
        utilization: r.utilization,
        threshold: r.threshold,
        capacity: usePlanWeights ? r.planWeight : null,
        reserve: r.reserve,
        load: r.load,
        concCap: r.concCap,
        maxRemaining,
        pressure: r.placementPressure,
        fiveHourFactor: r.fiveHourFactor,
      }, { ...this.burnRateLearner.opts, scoring: this.scoring });
      r.score = score;
      total += score;
    }
    const next = this._pickLeastLoaded(excluded, model);
    for (const r of rows) {
      // A normalized score weight explains the relative inputs but is not a
      // routing probability: the picker deterministically takes the maximum.
      r.weight = total > 0 ? r.score / total : null;
      r.next = r.competing && next?.index === r.index;
      delete r._remaining;
    }
    return rows;
  }

  /** { known, active, perAccount } session counts for status/TUI. */
  sessionStats() {
    return { ...this.sessionTracker.stats(), mode: this.distributionMode, draining: this.drainingCount() };
  }

  /**
   * Like getActiveAccount, but if the selected account's OAuth token has ALREADY
   * expired it blocks on a refresh before returning — so a caller that injects
   * the token immediately (the MITM relay) never sends a dead token and eats a
   * 401. A token that is merely expiring soon (still valid) is left to the
   * caller's opportunistic background refresh; only a hard-expired one blocks.
   */
  async getActiveAccountFresh(exclude = null, model = null, advisorModel = null, sessionId = null) {
    const account = this.getActiveAccount(exclude, model, advisorModel, sessionId);
    if (account && account.type === 'oauth' && account.refreshToken
        && isTokenExpired(account.expiresAt)) {
      await this.ensureTokenFresh(account.index); // coalesces with any in-flight refresh
    }
    return account;
  }

  /**
   * Read-only: the index of the account a request for `model` would be served by
   * right now — the same decision getActiveAccount makes (manual pin → the global
   * current account if it can serve the model AND nothing preempts it →
   * best-available), but WITHOUT mutating currentIndex and without the
   * exhausted-fleet probe fallback. Returns null when nothing can serve `model`
   * at the moment. The TUI uses this to mark the single account each secondary
   * bucket (Fable/Sonnet) currently routes to — the F7/S7 analogue of the ► that
   * marks the default route's current account. A session pin resolves ahead of
   * the walk this mirrors, so a distributed session can be routed elsewhere.
   * It decides nothing: no reading is taken and no cursor moves.
   */
  previewRouteIndex(model, provider = DEFAULT_PROVIDER) {
    const excluded = this._excludeOtherProviders(null, provider);
    const allowed = account => account && !excluded?.has(account.index);
    const pinned = this._pinnedAccountForModel(model);
    const eligiblePin = allowed(pinned) && this._isAvailable(pinned, model);
    if (eligiblePin) return pinned.index;
    const manual = this._manualSelection(excluded, model, null, provider);
    if (manual?.fallback) return manual.account.index;
    const extra = this._preferredExtraUsage(excluded, model, null, provider);
    if (extra) return this._pickFallback(extra, model, provider, null, true)?.account.index ?? null;
    if (this.distributionMode === 'remaining') return this._pickBestAvailable(excluded, model)?.index ?? null;
    const currentIndex = this._currentIndexForProvider(provider);
    const current = this.accounts[currentIndex];
    // Drain mode's walk, read without moving anything: the scope's resting
    // account while nothing displaces it, else the account that does, and the
    // head of the drain order when there is no resting account to displace.
    if (this.distributionMode === 'drain') {
      const { incumbent } = this._drainIncumbent(current ?? null, excluded, model, null, provider);
      if (!incumbent) return this._pickBestAvailable(excluded, model)?.index ?? null;
      return (this._drainChallenger(incumbent, excluded, model, null)?.account ?? incumbent).index;
    }
    if (current && this._isAvailable(current, model)) {
      // Mirror getActiveAccount's priority preemption: a strictly higher-priority
      // available account wins over a healthy current one; same tier stays put.
      const better = this._preemptedBy(current, model, null, excluded, provider);
      const rolled = this.expiryRouting.enabled && this.expiryRouting.preempt
        && this._currentRolledOver(current, model);
      if (!better && !rolled) return current.index;
    }
    // Mirror _select's diversion cursor, so the preview names the account a
    // diverted family will actually land on rather than the one a fresh walk
    // would pick.
    if (currentIndex === this.currentIndex && this._currentBarredOnlyFor(model)) {
      const diverted = this._divertedFor(model);
      if (allowed(diverted)) return diverted.index;
    }
    const best = this._pickBestAvailable(excluded, model);
    return best ? best.index : null;
  }

  /**
   * Read-only, for `compactBeforeSwitch` (issue #709): the account that holds
   * this conversation and that a request for `model` would be served by right
   * now, or null when there is no such account.
   *
   * "Holds" is the tracker's pin for the request's weekly bucket, which
   * recordSession writes in every distribution mode: the account this
   * conversation's last request for that bucket was sent to. A conversation
   * with no pin has no request on record, so nothing says which account has
   * its cache, and the answer is null.
   *
   * "Would be served by" is asked without running selection, because selection
   * moves cursors, takes rollover readings and paces ramps:
   *   - where the session walk decides (distribution on, or this conversation
   *     still draining after it was turned off, and no route pin), the pin
   *     serves while it is available and no available account outranks it by
   *     priority, as in _selectForSession;
   *   - otherwise the quota-driven walk decides, and previewRouteIndex says
   *     where that lands. With distribution off this is the provider's current
   *     account, so a conversation whose pin names an account the fleet has
   *     already left gets null: its cache is behind it already.
   * A pin whose governing window rolled over (expiry routing) may be moved by
   * selection where this says it stays. Such an account has just reset, so it
   * is nowhere near a threshold and the caller's margin test fails anyway.
   *
   * A cordoned account reads as unavailable here, so a conversation kept on
   * one (_keepOnCordoned) gets null. That errs toward forwarding.
   *
   * Nothing is written: no pin, no cursor, no reading, no load count. Expired
   * quota readings are cleared on the way, as any poll does.
   *
   * @param {string|null} sessionId  a pin key, as throughout this class
   * @param {*} [model]  loosely typed, like the availability checks it feeds
   * @param {*} [advisorModel]
   * @param {string} [provider]
   * @returns {Record<string, any>|null}
   */
  conversationHost(sessionId, model = null, advisorModel = null, provider = DEFAULT_PROVIDER) {
    if (!sessionId) return null;
    const idx = this.sessionTracker.pinnedAccount(sessionId, this._weeklyBucketFor(model));
    const account = idx == null ? null : this.accounts[idx];
    if (!account || !canServeProvider(account, provider)) return null;
    if (!this._isAvailable(account, model, advisorModel)) return null;
    // Read off the set rather than through _isDrainingSession, which prunes it.
    const sessionWalk = (this.distributeSessions || !!this._drainingSessions?.has(sessionId))
      && !this._pinnedAccountForModel(model, advisorModel);
    if (sessionWalk) {
      const outranked = this.accounts.some(a =>
        this._isAvailable(a, model, advisorModel) && (a.priority || 0) < (account.priority || 0));
      return outranked ? null : account;
    }
    return this.previewRouteIndex(model, provider) === idx ? account : null;
  }

  /**
   * The two switch decisions that gate a subscription request for `model` on
   * `account`, each as its reading and the threshold it is held to: the shared
   * 5-hour window, and the weekly window that governs the model. These are the
   * comparisons _nearQuotaBucket makes for those two buckets (per-account
   * `switchThreshold` overrides and per-model weekly buckets included), handed
   * out as numbers so a caller can ask how close the account is rather than
   * only whether it is over. A reading upstream has not reported is null.
   *
   * @param {Record<string, any>} account
   * @param {string|null} [model]
   * @returns {import('./compact-before-switch.js').SwitchWindow[]}
   */
  switchWindows(account, model = null) {
    const weekly = this._weeklyBucketFor(model);
    return [
      { bucket: 'unified5h', utilization: account.quota.unified5h ?? null, threshold: this.thresholdFor('unified5h', account) },
      { bucket: weekly, utilization: this._governingWeekly(account, model), threshold: this.thresholdFor(weekly, account) },
    ];
  }

  /** One provider's current account index, as `currentAccounts` names it in
   * status; null when nothing can serve that provider. Moves nothing. */
  currentIndexFor(/** @type {string} */ provider) {
    return this._currentIndexForProvider(provider);
  }

  /** The shared slot for the provider that owns it, else the cursor owned by
   * one provider, falling back to the account that its next request would
   * start from before that provider has seen traffic. */
  _currentIndexForProvider(provider) {
    const excluded = this._excludeOtherProviders(null, provider);
    const allowed = index => index != null && this.accounts[index] && !excluded?.has(index);
    // The provider that owns the shared slot walks from the slot, not from its
    // cursor: getActiveAccount borrows the slot only for the others. So the
    // slot is its answer, as it is currentAccount's; where preemption then
    // lands that walk is defaultTargets' to say. Asked of the cursor first,
    // status named an account the provider's walk no longer starts from: one it
    // had rested on before a removal handed it the slot, or before another
    // provider's walk parked the slot on a shared API key, which reads as this
    // provider's.
    if (allowed(this.currentIndex) && providerOf(this.accounts[this.currentIndex]) === provider) return this.currentIndex;
    const own = this.providerCursors.get(provider);
    if (allowed(own)) return own;
    if (allowed(this.currentIndex)) return this.currentIndex;
    return this._pickBestAvailable(excluded, null)?.index ?? null;
  }

  _isProbeable(account) {
    if (!account) return false;
    // Never probe an account the operator has taken out of rotation or one
    // whose token is broken — those are hard states, not stale guesses. Nor
    // one that is cordoned: a probe is a new request placed on it.
    if (account.disabled || account.cordoned) return false;
    if (account.status === 'error' || account.status === 'exhausted') return false;
    // A live entitlement cooldown is evidence, not a stale quota estimate. Do
    // not let the all-unavailable probe path defeat it immediately.
    if (this._entitlementDenied(account)) return false;
    // Nor a routing cooldown: probing would spend the connect budget on a
    // proxy that was unreachable seconds ago, and the hold is short anyway.
    if (this._routingDown(account)) return false;
    // Nor a 401 cooldown. The probe path runs when every account is
    // unavailable, which is exactly when a held API key would otherwise be
    // asked again on every request — the loop the hold exists to prevent.
    if (this._credentialHeld(account)) return false;
    if (this.isBillingRejected(account.index)) return false;
    // A 429 hold is respected verbatim at first, but a hold is a snapshot: the
    // 429 that armed it may itself have been transient (e.g. the retry burst
    // after a network flap), and while it lasts NOTHING revalidates it — so a
    // stale hold pins the fleet in synthetic 429s for up to an hour and only a
    // restart (which wipes the in-memory hold) recovers. After the floor, let
    // the account be probed: the probe's real response either clears the hold
    // (any non-429 → clearRateLimited) or re-arms it with a fresh retry-after.
    if (account.status === 'throttled' && account.rateLimitedUntil
        && Date.now() < account.rateLimitedUntil) {
      return Date.now() >= (account.throttledAt || 0) + this.throttleProbeFloorMs;
    }
    return true;
  }

  /** Highest utilization across the quota dimensions that govern `model` (0-1),
   * used to pick the least-exhausted probe target. Mirrors _isNearQuota: the
   * shared 5-hour bucket plus the weekly value that gates the model, which is
   * the higher of its family bucket and the shared weekly one, and a backend's
   * own windows. With no model it falls back to the shared weekly.
   * @param {Record<string, any>} account
   * @param {string|null} [model] */
  _maxUtilization(account, model = null) {
    const q = account.quota;
    let max = 0;
    if (q.unified5h != null) max = Math.max(max, q.unified5h);
    const weeklyVal = this._governingWeekly(account, model);
    if (weeklyVal != null) max = Math.max(max, weeklyVal);
    // A ceiling of 0 lists every live backend window.
    for (const w of backendWindowsOver(q, () => 0)) max = Math.max(max, w.utilization);
    if (q.tokensLimit != null && q.tokensRemaining != null) {
      max = Math.max(max, 1 - q.tokensRemaining / q.tokensLimit);
    }
    if (q.requestsLimit != null && q.requestsRemaining != null) {
      max = Math.max(max, 1 - q.requestsRemaining / q.requestsLimit);
    }
    return max;
  }

  /**
   * Weekly utilization (0-1) that gates `model` on this account: the higher of
   * the bucket that governs the model (unified7dFable for Fable,
   * unified7dSonnet for Sonnet, unified7d otherwise) and the shared unified7d,
   * since family spend meters into both. Null when neither reports — see
   * `gatingUtilization` for why that stays null rather than becoming 0.
   *
   * WHY THIS IS NOT `_governingWindow(...).utilization`.
   *
   * The two answer different questions and must be allowed to differ.
   *
   * This one is the GATE: can the account serve this family at all. Family spend
   * meters into the family bucket AND the shared weekly, so the answer is the
   * higher of the two (#175) — otherwise an account at `unified7d` 1.00 with
   * `unified7dFable` 0.20 keeps serving Fable and pushes the shared bucket
   * further past its cap on every request.
   *
   * `_governingWindow` is the RATIO's input: headroom per second until that same
   * window resets. There the value and the clock must come from ONE bucket, as
   * its own comment on `_governingWeeklyReset` insists — pairing one bucket's
   * headroom with another's clock prices the account on quota it will lose
   * before it can spend it.
   *
   * So collapsing them would either revert #175 or misprice the pressure. They
   * stay separate on purpose.
   */
  _governingWeekly(account, model) {
    const q = account.quota;
    const key = this._weeklyBucketFor(model);
    // A dedicated family bucket does not stand alone: family spend meters into
    // the shared weekly too, so gating on the family bucket alone is a one-way
    // ratchet once the shared weekly caps.
    if (key !== 'unified7d') return gatingUtilization(q, key);
    // No dedicated field, but upstream may report a weekly bucket scoped to this
    // family. Gate on the tighter of the two, so the family's own cap still binds.
    const scoped = this._scopedWeekly(account, model)?.utilization;
    const known = [q.unified7d, scoped].filter(v => v != null);
    return known.length ? Math.max(...known) : null;
  }

  /** The learned scoped weekly bucket governing `model`, or null. Keyed by the
   * family name the usage endpoint reports, which is what modelFamily derives. */
  _scopedWeekly(account, model) {
    const scoped = account.quota.scopedWeekly;
    if (!scoped || typeof scoped !== 'object') return null;
    const family = modelFamily(model);
    return family === 'other' ? null : (scoped[family] || null);
  }

  /** Reset timestamp (ms) of the weekly bucket that governs `model`, falling back
   * to the shared weekly reset. Used to spend the soonest-expiring quota first.
   *
   * THE RESET DOES NOT TAKE THE MAXIMUM the value above takes, so the two can
   * name different buckets. Both callers (`_pickBestAvailable`,
   * `_pickLeastLoaded`) use it as a ranking tiebreak among accounts that have
   * already passed `_isAvailable`, and nothing here divides a headroom by it.
   * Maxing it would be the error of pairing one bucket's level with another
   * bucket's clock; keeping it on the governing window preserves the existing
   * "spend the family quota that refreshes soonest" heuristic. */
  _governingWeeklyReset(account, model) {
    const q = account.quota;
    const key = this._weeklyBucketFor(model);
    return q[`${key}Reset`] || this._scopedWeekly(account, model)?.resetAt || q.unified7dReset || null;
  }

  /** True when the family-specific weekly bucket that governs `model` is spent.
   * Unlike _isNearQuota this ignores the shared 5h/weekly caps. Two call sites:
   * the probe filter in _selectProbe, which skips an account for a probe of a
   * model it definitely can't serve, and the advisor arm of _isAvailable, which
   * asks whether the account can serve the advisor's family as well as the
   * executor's. Returns false for families without a dedicated bucket (they
   * share unified7d, already covered by _isNearQuota).
   *
   * FAMILY-ONLY ON PURPOSE, and it does NOT take the maximum `_governingWeekly`
   * takes. The two answer different questions: this one asks "can this account
   * serve this family at all", the gate asks "is this account near any cap that
   * binds this request". Both call sites want the narrow one. The probe filter
   * wants it because folding the shared bucket in here would skip accounts for
   * probes they could still have served, and a probe is how a stale cached
   * utilization gets corrected, so it would harden the state it exists to
   * escape. The advisor arm wants it because _isNearQuota has already applied
   * the maximum to the executor's model a few lines above, so an account over
   * its shared weekly is refused there and never reaches this line: the shared
   * bucket governs the advisor decision by composition rather than by being
   * folded in twice. A reader seeing two similar helpers diverge may wonder
   * whether one was missed: it was not. */
  _modelWeeklyExhausted(account, model) {
    const q = account.quota;
    const key = this._weeklyBucketFor(model);
    if (key === 'unified7d') return false;
    return q[key] != null && q[key] >= this.thresholdFor(key, account);
  }

  /**
   * Pick an account to send a single revalidation probe upstream when every
   * account reads as over the switch threshold. Throttled to one probe per
   * probeIntervalMs so a genuinely-exhausted fleet isn't hammered — between
   * probes this returns null and the caller falls back to the synthetic 429.
   * The chosen account is the least-utilized probeable one (most likely to have
   * stale headroom), so the refreshed quota corrects the cache fastest.
   */
  _selectProbe(exclude = null, model = null, advisorModel = null) {
    const now = Date.now();
    if (now < this._nextProbeAt) return null;

    let best = null;
    let bestPriority = Infinity;
    let bestUsage = Infinity;
    for (const account of this.accounts) {
      if (exclude?.has(account.index)) continue;
      if (!this._isProbeable(account)) continue;
      // A family-exhausted account can't serve that family even as a probe — it
      // would just 429 again — so skip it (Fable/Sonnet) and let the caller emit
      // the synthetic 429 when no other account is available.
      if (model && this._modelWeeklyExhausted(account, model)) continue;
      // A cap is the operator's own decision, not a reading that a live request
      // might refresh, so the exhausted-fleet probe does not get to override it.
      // Checked here rather than in _isProbeable because a cap is model-scoped.
      if (this.capBars(account, model, advisorModel)) continue;
      // Same for routing/ownership: a probe for a routed or owned model must not
      // land on an ineligible account (it would just reject the unknown model id).
      if (model && !this._routeAllows(account, model)) continue;
      const priority = account.priority || 0;
      const usage = this._maxUtilization(account, model);
      if (priority < bestPriority ||
          (priority === bestPriority && usage < bestUsage)) {
        bestPriority = priority;
        bestUsage = usage;
        best = account;
      }
    }
    if (!best) return null;

    this._nextProbeAt = now + this.probeIntervalMs;
    // Not when the current account is barred for this model only: a Fable
    // probe must not carry the Opus/Sonnet traffic with it (#276).
    if (!this._currentBarredOnlyFor(model, advisorModel, exclude)) this._setCurrent(best);
    this._beginRamp(best);
    if (best.status === 'throttled') {
      console.log(`[TeamClaude] All accounts unavailable — revalidating throttled "${best.name}" with a live request`);
      this._logRotation('exhausted', best, 'All accounts unavailable: retrying this rate-limited account', 'all_unavailable');
    } else {
      console.log(`[TeamClaude] All accounts over threshold — probing "${best.name}" to refresh quota`);
      this._logRotation('exhausted', best, 'All accounts over threshold: probing this one to refresh quota', 'all_over_threshold');
    }
    return best;
  }

  /**
   * The fallback as a selection: pick through _pickFallback, then make it
   * where the fleet rests, as the probe does, and announce the switch.
   *
   * The cursor follows so status and the TUI name the account actually serving;
   * it cannot trap the fleet there, because an account past its threshold is
   * never `_isAvailable`, so every later request walks past it and takes any
   * normal account the moment one has headroom again. Not moved when the
   * current account is barred for this model only (#276): a spent Fable bucket
   * should divert Fable onto the fallback account, not the Opus traffic with it.
   *
   * Per scope, so a request for a model with headroom elsewhere neither ends
   * nor restarts this one. A switch within the scope — another account, or the
   * same one stepping from free quota onto paid — is announced and ramped like
   * any switch (see _noteFallback).
   * An explicitly preferred pool can be used while API capacity remains. It
   * arrives as an `exclude` naming every account outside the pool, so the
   * request's own exclusions come separately as `requestExclude`.
   * @param {Set<number>|null} [exclude]
   * @param {string|null} [model]
   * @param {string|null} [advisorModel]
   * @param {boolean} [preferExtraUsage]
   * @param {Set<number>|null} [requestExclude]
   */
  _selectFallback(exclude = null, model = null, advisorModel = null, preferExtraUsage = false, requestExclude = exclude) {
    const provider = this._selectingProvider ?? DEFAULT_PROVIDER;
    const pick = this._pickFallback(exclude, model, provider, advisorModel, preferExtraUsage);
    if (!pick) return null;
    return this._activateFallback(pick, exclude, model, provider, advisorModel, preferExtraUsage, requestExclude);
  }

  /**
   * Make a fallback pick where the fleet rests: the second half of
   * _selectFallback, shared with the manual switch onto a preferred
   * subscription (_pickActiveAccount), which arrives with its pick already
   * made. Moves the cursor unless the current account is barred for this model
   * only, records the episode and starts the ramp when the episode is new.
   * `preferExtraUsage` says the pick came from the preferred pool; otherwise
   * the episode is marked preferred when the account is one the preference
   * would have chosen anyway, which is what lets the sweep keep it.
   *
   * "Barred for this model only" is judged on the request's own exclusions
   * (`requestExclude`). The preferred pool's `exclude` names every account
   * outside the pool, the current one included, so judged on it a Fable-only
   * diversion onto a preferred subscription moved the cursor and the Opus
   * traffic followed it there (#276). Nor does the cursor move off a manual
   * choice new conversations do not read (_manualChoiceUnread).
   * @param {{ account: Record<string, any>, paid: boolean }} pick
   * @param {Set<number>|null} exclude
   * @param {string|null} model
   * @param {string} provider
   * @param {string|null} [advisorModel]
   * @param {boolean} [preferExtraUsage]
   * @param {Set<number>|null} [requestExclude] */
  _activateFallback(pick, exclude, model, provider, advisorModel = null, preferExtraUsage = false, requestExclude = exclude) {
    if (!this._currentBarredOnlyFor(model, null, requestExclude)
        && !this._manualChoiceUnread(requestExclude, model, advisorModel, provider)) this._setCurrent(pick.account);
    const preferred = preferExtraUsage || this._preferredFallbackCandidates(exclude, model, advisorModel, provider).includes(pick.account);
    if (this._noteFallback(this._cursorKey(model, null, provider), pick, model, false, advisorModel, preferred)) this._beginRamp(pick.account);
    return pick.account;
  }

  /** ` for "<model>"`, or nothing for an unscoped request — the log suffix that
   * says which traffic an extra-usage episode covers.
   * @param {string|null} [model] */
  _scopeLabel(model) {
    return model ? ` for "${safeLine(model, 64)}"` : '';
  }

  /**
   * What serves `model` when nothing can under the normal rules, as
   * `{ account, paid }`, or null. Moves nothing and logs nothing, so
   * pickAlternate can share it (#286).
   *
   * Two tiers, and free quota strictly first. "Available" means under the
   * switch threshold, and the threshold is a rotation PREFERENCE — per bucket,
   * and per account since #409 — so an account between it and 100% is refused
   * by the walk yet still holds quota the operator already pays for. The best
   * such account serves before any money moves, opted in or not; a paid pick
   * happens only once every account that could serve at all is at 100% or
   * carries upstream's own `rejected` verdict. Gating on availability alone
   * (as this first did) ran a paid account into overage under a
   * `unified7d: 0.85` threshold while a free one held 15% unused.
   *
   * Gated on the fleet, not the request's `exclude`: it answers only once no
   * account in the provider's partition is available at all. That matters for
   * the failover hops: a per-minute 429 pauses an account without making it
   * unavailable, and a hop off it must wait the pause out as it does today,
   * not spend quota — free or paid — to save a few seconds. And a fleet with no
   * opted-in account pays nothing for this feature in either tier: it keeps
   * answering 429 past the threshold as it always did.
   *
   * Only the SOFT refusals are overridden — `quota` (the switch threshold, a
   * spent family bucket included) and, for the paid tier, `upstream-rejected`
   * (a remembered verdict) — because those are exactly what free headroom or
   * overage lets an account serve past. Every hard gate still binds, and
   * unavailableReason reports those first: disabled, the operator's `maxUsage`
   * cap, the `maxSpend` cap (past it an account may still be the FREE pick,
   * while every bucket it meters is known and under 1.0, but never the paid
   * one: a paid pick is at 1.0 or `rejected`, which is exactly what binds the
   * cap — see _spendCapBinds), an entitlement cooldown, a live 429 hold
   * (upstream actually refusing, overage or not), error. Such an account is neither used nor waited for: it
   * counts as unable to serve, so the tiers are chosen among the rest. Route
   * ownership is checked separately because unavailableReason reaches it only
   * after `quota`. A paid candidate whose usage probe has positively said
   * overage is off (`spend.enabled === false`) is skipped — it would only 429;
   * unknown spend is left for upstream to decide.
   *
   * Within a tier, the same order the probe uses: priority, then the least
   * utilized — the most free quota left, or the least deep into overage and
   * the likeliest to be the first back under its limit.
   *
   * An explicit preference restricts the candidate pool after normal session
   * affinity and manual choices have been checked. Normal capacity outside
   * that pool does not prevent its selection. Distribution applies within
   * the preferred tier; adaptive scoring falls back to even placement because
   * these accounts are already past their normal switch thresholds.
   *
   * @param {Set<number>|null} [exclude]
   * @param {string|null} [model]
   * @param {string} [provider]
   * @param {string|null} [advisorModel]
   * @param {boolean} [preferExtraUsage]
   * @returns {{ account: Record<string, any>, paid: boolean } | null}
   */
  _pickFallback(exclude = null, model = null, provider = DEFAULT_PROVIDER, advisorModel = null, preferExtraUsage = false) {
    if (!this.accounts.some(a => a.allowExtraUsage)) return null;
    const partition = this._excludeOtherProviders(null, provider);
    if (this.accounts.some(a => !partition?.has(a.index) && (!preferExtraUsage || !exclude?.has(a.index)) && this._isAvailable(a, model))) return null;

    /** @type {Record<string, any>|null} */ let free = null;
    /** @type {Record<string, any>|null} */ let paid = null;
    /** @type {[number, number]|null} */ let freeRank = null;
    /** @type {[number, number]|null} */ let paidRank = null;
    /** @type {Array<Record<string, any>>} */ const freePool = [];
    /** @type {Array<Record<string, any>>} */ const paidPool = [];
    const better = (/** @type {number} */ p, /** @type {number} */ u, /** @type {[number, number]|null} */ rank) =>
      !rank || p < rank[0] || (p === rank[0] && u < rank[1]);
    for (const account of this.accounts) {
      if (exclude?.has(account.index) || partition?.has(account.index)) continue;
      const tier = this.fallbackTier(account, model, advisorModel);
      if (!tier) continue;
      const priority = account.priority || 0;
      const usage = this._maxUtilization(account, model);
      if (tier === 'free') {
        freePool.push(account);
        if (better(priority, usage, freeRank)) { free = account; freeRank = [priority, usage]; }
        continue;
      }
      paidPool.push(account);
      if (better(priority, usage, paidRank)) { paid = account; paidRank = [priority, usage]; }
    }
    if (preferExtraUsage && this.distributeSessions) {
      const account = this._pickLeastLoadedEven(exclude, model, advisorModel,
        { byRequests: this.distributionMode === 'load', candidates: freePool.length ? freePool : paidPool });
      return account ? { account, paid: !freePool.length } : null;
    }
    if (preferExtraUsage) {
      // Sticky within the tier. The preferred pool serves for as long as API
      // capacity stays up, which is from the switch threshold to 100% and
      // beyond, and "least utilized" changes hands every time the serving
      // account's usage passes its sibling's: the fleet then alternated
      // between two subscriptions request by request, a prompt-cache miss on
      // each. So the account this scope is already served by keeps it while
      // it is still in the chosen tier and no candidate outranks it on
      // priority. The exhausted-fleet fallback below is not preferred and
      // ranks as it always did.
      const best = free ?? paid;
      const serving = this._servingFallback(freePool.length ? freePool : paidPool, model, advisorModel, provider);
      if (best && serving && (serving.priority || 0) === (best.priority || 0)) return { account: serving, paid: !freePool.length };
    }
    if (free) return { account: free, paid: false };
    return paid ? { account: paid, paid: true } : null;
  }

  /**
   * The account in `pool` that requests of this scope are already served by,
   * or null: the one the scope's route cursor names (every selection records
   * it, a model-scoped diversion included), else the one the provider's
   * cursor rests on. Reads only; see the sticky pick in _pickFallback.
   * @param {Array<Record<string, any>>} pool
   * @param {string|null} model
   * @param {string|null} advisorModel
   * @param {string} provider
   * @returns {Record<string, any>|null} */
  _servingFallback(pool, model, advisorModel, provider) {
    for (const index of [this.routeCursors.get(this._cursorKey(model, advisorModel, provider)), this._currentIndexForProvider(provider)]) {
      const account = index != null ? this.accounts[index] : null;
      if (account && pool.includes(account)) return account;
    }
    return null;
  }

  /** Capacity available past the account's normal switch threshold.
   * @param {Record<string, any>} account
   * @param {string|null} [model]
   * @param {string|null} [advisorModel]
   * @returns {'free'|'paid'|null} */
  fallbackTier(account, model = null, advisorModel = null) {
    // `quota` outranks `cordoned`, so a cordoned account can read as one
    // below; the fallback places new work, which it takes none of.
    if (account.cordoned) return null;
    if (!this.accounts.some(a => a.allowExtraUsage)) return null;
    const reason = this.unavailableReason(account, model);
    if (reason !== 'quota' && reason !== 'upstream-rejected') return null;
    if (model && !this._routeAllows(account, model)) return null;
    // The advisor model's route binds as its family cap does in capBars: a
    // requirement under 'strict', and set aside under `advisorEligibility:
    // "prefer"`, where the advisor describes the request and does not filter
    // the fleet. A 429 hop keeps the advisor when no account can serve the
    // request at all (_advisorReach answers 0 of 0), so without this a spent
    // fleet under 'prefer' refused the hop its fallback account could serve.
    if (advisorModel && this.advisorEligibility !== 'prefer' && !stripsAdvisorTool(account) && !this._routeAllows(account, advisorModel)) return null;
    // The executor's caps were read above; the advisor's family is its own.
    if (this.capBars(account, model, advisorModel)) return null;
    // `quota` is reported ahead of `upstream-rejected`, so a rejected account
    // can read as `quota` here; the verdict itself decides the tier, because
    // upstream has said the next request 429s whatever the counters say.
    if (this._maxUtilization(account, model) < 1 && account.quota.unifiedStatus !== 'rejected') return 'free';
    if (!account.allowExtraUsage || account.quota.spend?.enabled === false) return null;
    return 'paid';
  }

  /**
   * The advisor model as it bears on `account`: null when the account drops
   * the advisor tool (`stripRequestFields: ["tools.advisor"]`), since the
   * advisor call never runs there and its caps, refusals and routes are not
   * that account's business.
   * @param {Record<string, any>|undefined} account
   * @param {string|null|undefined} advisorModel
   * @returns {string|null}
   */
  _advisorOn(account, advisorModel) {
    return advisorModel && !stripsAdvisorTool(account) ? advisorModel : null;
  }

  /** @param {Record<string, any>|undefined} account
   * @param {string|null} [model]
   * @param {string|null} [advisorModel]
   * @returns {boolean}
   */
  _isAvailable(account, model = null, advisorModel = null) {
    return this.unavailableReason(account, model, advisorModel) === null;
  }

  /**
   * Why `account` cannot serve `model` right now, or null when it can. Naming the
   * reason is what lets status output tell a LOCAL threshold decision apart from
   * an UPSTREAM rejection — the two used to be indistinguishable, so an operator
   * seeing `unifiedStatus: allowed` next to a refusing account had no way to know
   * the refusal was the proxy's own doing (issue #166).
   *
   * Returns one of: 'disabled', 'spend-capped', 'capped', 'throttled', 'error',
   * 'entitlement', 'model-unsupported', 'credits-required', 'exhausted', 'upstream-rejected', 'quota',
   * 'route', 'routing', 'credential', 'billing', 'advisor-capped', 'advisor-quota',
   * 'advisor-route', 'advisor-stripped', 'cordoned'.
   * @param {Record<string, any>|null|undefined} account
   * @param {string|null} [model]
   * @param {string|null} [advisorModel]
   */
  unavailableReason(account, model = null, advisorModel = null, { recheckFamily = false, named = false } = {}) {
    if (!account) return 'error';

    // Manually disabled accounts are skipped entirely until re-enabled. With
    // `named` (a pin names the account), this and the other placement rules an
    // operator sets for rotation (routes, the cordon) are not asked, as a pin
    // to one account does not ask them.
    if (account.disabled && !named) return 'disabled';

    // An operator budget cap. Checked here, above every transient state, because
    // it is a decision rather than an estimate — and unlike the switch threshold
    // nothing overrides it: _selectProbe and the fallback skip a capped account
    // too. A usage cap bars every request it covers; the money cap bars only a
    // request that is not provably on included quota (see _spendCapBinds), so a
    // spend-capped account still serves while its buckets are under 1.0, and
    // reads `spend-capped` once they are not or are unknown.
    const cap = this.capExceeded(account, model);
    if (cap === 'spend') return 'spend-capped';
    if (cap) return 'capped';

    // A structured organization-policy 403 means this account cannot serve OAuth
    // requests right now. Skip it across requests until the short cooldown ends.
    //
    // A reason string, not `false`: this function's contract is "a reason, or
    // null when it can serve", and getStatus surfaces the value verbatim. `false`
    // read as available against that contract and, being falsy, made
    // unavailableLine drop the row — so the one state added to make a refusal
    // explainable was the only one that printed no explanation (#258).
    if (this._entitlementDenied(account)) return 'entitlement';

    // This account's ChatGPT plan refused this model a moment ago. Only this
    // model: the plan still serves the others.
    if (this._modelDenied(account, model)) return 'model-unsupported';

    // This account's plan wants usage credits for this model's family. Only
    // that family: the plan still serves the others.
    if (!recheckFamily && (this._familyRefused(account, model) || this._familyRefused(account, advisorModel))) return 'credits-required';

    // The account's own routing proxy could not be reached a moment ago.
    if (this._routingDown(account)) return 'routing';

    // Upstream answered 401 to this account's API key a moment ago.
    if (this._credentialHeld(account)) return 'credential';
    if (this.isBillingRejected(account.index)) return 'billing';

    // Check rate limit expiry
    if (account.status === 'throttled' && account.rateLimitedUntil) {
      if (Date.now() < account.rateLimitedUntil) return 'throttled';
      account.status = 'active';
      account.rateLimitedUntil = null;
      account.throttledAt = null;
      // A hold is capped at an hour, so it can end while the window that was
      // spent still bars the account. Say so: "marking active" alone read as an
      // account back in rotation that the quota gate kept out for hours (#641).
      const still = this._nearQuotaBucket(account, model);
      const resetAt = still ? (backendWindowFor(account.quota, still)?.resetAt ?? account.quota[`${still}Reset`]) : null;
      const until = Number.isFinite(resetAt) && resetAt > Date.now() ? ` until ${new Date(resetAt).toISOString()}` : '';
      console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" rate limit expired, marking active${still ? ` (still barred by its ${still} quota${until})` : ''}`);
    }

    if (account.status === 'exhausted') return 'exhausted';
    if (account.status === 'error') return 'error';
    // Model-scoped: _isNearQuota checks the shared 5h bucket plus only the weekly
    // bucket that governs this model, so a spent Fable/Sonnet bucket bars just
    // that family — the account still serves every other model normally. It also
    // expires stale windows, so run it before reading unifiedStatus below.
    if (this._isNearQuota(account, model)) return 'quota';

    // Upstream's own verdict. `rejected` means a shared bucket is spent, so the
    // next request would 429 whatever the local counters say — believing it
    // rotates one request earlier instead of spending a rejection to learn the
    // same thing. Only while fresh (see _clearExpiredQuotas), and only for the
    // shared buckets it describes: a family bucket has its own signal.
    if (account.quota.unifiedStatus === 'rejected') return 'upstream-rejected';

    // Route/ownership restriction: a configured route can pin a model pattern to
    // an exclusive set of accounts; failing that, a per-account `models` claim
    // restricts an owned model to its owners. Either way an account not eligible
    // for this model is skipped so the request never lands somewhere it can't run.
    if (model && !named && !this._routeAllows(account, model)) return 'route';

    // An advisor request additionally needs the account to serve the ADVISOR's
    // model: its family bucket must have headroom (the shared buckets were
    // already checked above for the executor) and any route/ownership rule for
    // it must allow this account.
    // The money cap on the advisor's family reads as `spend-capped`, not
    // `advisor-capped`: the reason is the account's bill, whichever model's
    // bucket showed it, and `advisor-capped` names a maxUsage cap.
    // An account that drops the advisor tool cannot serve the advisor at all,
    // so it reads like one no route allows it on: off the fleet under
    // 'strict' while another account can serve both models, and the
    // main-model-only walk (or 'prefer') still reaches it. A pin is served
    // without the advisor.
    if (advisorModel && stripsAdvisorTool(account)) {
      if (!named) return 'advisor-stripped';
    } else if (advisorModel) {
      const advisorCap = this._familyCapExceeded(account, advisorModel);
      if (advisorCap === 'spend') return 'spend-capped';
      if (advisorCap) return 'advisor-capped';
      if (this._modelWeeklyExhausted(account, advisorModel)) return 'advisor-quota';
      if (!named && !this._routeAllows(account, advisorModel)) return 'advisor-route';
    }

    // The operator has cordoned it (accounts[].cordoned): no new conversation
    // goes here. Last, so every other reason outranks it, and `cordoned` alone
    // means the account could serve but for the cordon: a conversation already
    // on it is kept there on exactly that answer (_keepOnCordoned), while
    // every placement path reads it as unavailable, as it reads `disabled`.
    if (account.cordoned && !named) return 'cordoned';

    return null;
  }

  /**
   * Which of `accounts`, a pin's list of subscriptions in its order, a request
   * goes to: the first that can serve it under its switch threshold, else the
   * first held back by that threshold alone, which a pin may spend past up to
   * its cap. Null when every one is barred by something harder (a cap, a
   * rate-limit hold, a spent window, upstream's rejection, an error). The placement rules that
   * a pin does not ask (disabled, cordoned, routes) are not asked here either.
   * Under `advisorEligibility: "prefer"` the advisor is a preference: when it
   * bars every listed account, the list is read again by the main model alone.
   * @param {Record<string, any>[]} accounts
   * @param {string|null} [model]
   * @param {string|null} [advisorModel]
   */
  pinListChoice(accounts, model = null, advisorModel = null) {
    const choice = this._pinListPass(accounts, model, advisorModel);
    if (choice || !advisorModel || this.advisorEligibility !== 'prefer') return choice;
    return this._pinListPass(accounts, model, null);
  }

  /**
   * One reading of a pin's list for pinListChoice.
   * @param {Record<string, any>[]} accounts
   * @param {string|null} model
   * @param {string|null} advisorModel
   */
  _pinListPass(accounts, model, advisorModel) {
    let past = null;
    for (const account of accounts) {
      const reason = this.unavailableReason(account, model, advisorModel, { named: true });
      if (reason === null) return account;
      // Past the threshold only: not a window that reads spent, and not one
      // upstream has already rejected (`quota` is reported ahead of that).
      if (reason === 'quota' && !past && !this._spentForPin(account, model)) past = account;
    }
    return past;
  }

  /**
   * Whether a reading says `account` cannot serve `model` at all: its 5-hour
   * window or the weekly that governs the model at 100%, or upstream's fresh
   * `rejected` verdict.
   * @param {Record<string, any>} account
   * @param {string|null} [model]
   */
  _spentForPin(account, model = null) {
    const q = account.quota;
    return (q.unified5h != null && q.unified5h >= 1)
      || (this._governingWeekly(account, model) ?? 0) >= 1
      || q.unifiedStatus === 'rejected';
  }

  /**
   * Whether `account` is the one the operator switched to (setCurrentAccount)
   * and rotation has not left since, for traffic of `provider`. Such an account
   * is not outranked by the automatic rankings (priority, soonest weekly
   * reset); what makes an account unable to serve still applies to it. The
   * choice counts only for the provider the account belongs to: a shared API
   * key picked for Claude traffic says nothing about where Codex traffic goes.
   * @param {Record<string, any>|null|undefined} account
   * @param {string} [provider]
   */
  _isManualChoice(account, provider = this._selectingProvider ?? providerOf(account)) {
    return !!account && account === this._manualAccount && provider === providerOf(account);
  }

  /**
   * The available account that would preempt `account` under the priority rule,
   * or null. A strictly lower priority value wins; within the same tier we stay
   * put, so the common case (every account at the default priority 0) never
   * thrashes. Shared by _select, which enforces it, and eligibility(), which
   * reports it — one predicate so the answer cannot drift from the behaviour.
   * @param {Record<string, any>} account
   * @param {string|null} [model]
   * @param {string|null} [advisorModel]
   * @param {Set<number>|null} [exclude]
   */
  _preemptedBy(account, model = null, advisorModel = null, exclude = null, provider = this._selectingProvider ?? providerOf(account)) {
    if (this._isManualChoice(account, provider)) return null;
    return this._outrankedByPriority(account, model, advisorModel, exclude);
  }

  /** The available account with a strictly lower priority value, whether or not
   * `account` is the operator's manual choice.
   * @param {Record<string, any>} account
   * @param {string|null} [model]
   * @param {string|null} [advisorModel]
   * @param {Set<number>|null} [exclude] */
  _outrankedByPriority(account, model = null, advisorModel = null, exclude = null) {
    return this.accounts.find(a => this._isAvailable(a, model, advisorModel)
      && !exclude?.has(a.index)
      && (a.priority || 0) < (account.priority || 0)) || null;
  }

  /**
   * Whether a request right now would actually route to an account, with a short
   * reason when it would not. A caller that records a manual choice (the control
   * plane's switch endpoint) needs to report whether that choice will take
   * effect, not merely that it was stored: selection drops the choice on the very
   * next request both when the account cannot serve traffic and when another
   * available account outranks it on priority. Both are asked here through the
   * same helpers _select uses, so the flag cannot promise more than the selector
   * delivers.
   *
   * `manualSwitch` is for the callers that record a manual switch (the switch
   * endpoint, the switch_account tool): with distributeSessions on, new
   * conversations never read the manual choice, so it also asks whether a
   * higher-priority account of the same provider takes them. A status listing or
   * a session pin, which is routed whatever the priority, does not ask.
   * @param {number} accountIndex
   * @param {{manualSwitch?: boolean}} [options]
   * @returns {{eligible: boolean, reason?: string}}
   */
  eligibility(accountIndex, { manualSwitch = false } = {}) {
    const account = this.accounts[accountIndex];
    if (!account) return { eligible: false, reason: 'no such account' };
    // _isAvailable also clears an expired throttle, so the specific reasons below
    // are only consulted once it has actually said no.
    if (!this._isAvailable(account)) {
      // Past its threshold, yet one of the subscriptions `preferExtraUsage`
      // routes to ahead of API capacity, so requests do reach it. Not while
      // the operator's manual choice rests on another account: the preference
      // stands aside for that (_preferredExtraUsage). Never true in a fleet
      // without the key.
      if (this._preferredFallbackTier(account, null, null, null, providerOf(account))) {
        const manual = this._manualSelection(null, null, null, providerOf(account));
        if (!manual || manual.account === account) return { eligible: true };
      }
      if (account.disabled) return { eligible: false, reason: 'disabled' };
      if (account.status === 'error') return { eligible: false, reason: isRefused(account) ? 'refused by upstream' : 'in an error state and needs a re-login' };
      if (account.status === 'exhausted') return { eligible: false, reason: 'out of quota' };
      if (account.status === 'throttled') return { eligible: false, reason: 'rate-limited' };
      const why = this.unavailableReason(account);
      if (why === 'cordoned') return { eligible: false, reason: 'cordoned, so it takes no new conversations' };
      if (why === 'capped' || why === 'spend-capped') return { eligible: false, reason: why === 'capped' ? 'at its maxUsage cap' : 'at its maxSpend cap' };
      if (why === 'entitlement') return { eligible: false, reason: 'refused by its organization for now' };
      return { eligible: false, reason: 'at or above the switch threshold' };
    }
    // Healthy, but a higher-priority account preempts it on the next selection.
    // Phrased to read correctly after "<name> is ..." in the caller's message.
    const preemptor = this._preemptedBy(account);
    if (preemptor) {
      return { eligible: false, reason: `outranked by higher-priority account "${preemptor.name}"` };
    }
    const sooner = this._soonerResetPreemptor(account);
    if (sooner) {
      // Say which clock decided it: an account outranked by one that is about
      // to end is not explained by a weekly reset its status row does not show.
      const ending = this._rankingReset(sooner) === sooner.endsAt;
      return { eligible: false, reason: `outranked by "${sooner.name}", ${ending ? 'which ends sooner' : 'whose weekly quota resets sooner'} (preferSoonestWeeklyReset)` };
    }
    // With distributeSessions on, a new conversation is placed within the best
    // priority tier of its own provider and never reads the manual choice, so
    // the hold above does not reach it.
    const placed = manualSwitch && this.distributeSessions
      ? this._outrankedByPriority(account, null, null, this._excludeOtherProviders(null, providerOf(account)))
      : null;
    if (placed) {
      return { eligible: false, reason: `outranked by higher-priority account "${placed.name}" when distributeSessions places new conversations` };
    }
    return { eligible: true };
  }

  /** Session-distribution toggle (issue #109), applied live on config reload.
   *
   *  Turning it OFF drains rather than cuts. A hard flip moves every distributed
   *  session to the current account on its very next request: each one loses the
   *  prompt cache it built on its old account, and they all arrive at one account
   *  together. So the sessions that exist at the flip are snapshotted and keep
   *  their accounts, while new sessions route by plain rotation — affinity winds
   *  down as those sessions finish. Pass { drain: false } for an immediate cut.
   *
   *  Turning it ON cancels any drain in progress.
   *
   *  'drain' mode counts as OFF here: it routes sessions the way 'off' does,
   *  so switching to it from a distributing mode drains the pinned sessions
   *  exactly as switching to 'off' would. */
  setDistributeSessions(enabled, { drain = true } = {}) {
    const mode = distributionMode(enabled);
    // Drain mode's per-scope holders describe its own choices only; another
    // mode, or a later return to drain, starts from the shared cursor again.
    if (mode !== this.distributionMode) this._drainHolders.clear();
    if (distributesSessions(mode)) {
      // Includes switching BETWEEN 'even', 'adaptive', 'affinity' and 'load'. None drains:
      // each keeps a session pinned to its account, so only the choice made for the
      // NEXT new session changes and no running session loses its prompt cache.
      this.distributionMode = mode;
      this.distributeSessions = true;
      this._drainingSessions = null;
      return;
    }
    this.distributionMode = mode;
    // Only a true → false transition drains; re-applying "off" (every config
    // reload while it is already off) must not resurrect affinity for sessions
    // that have since been routed by plain rotation.
    if (this.distributeSessions && drain) {
      const ids = this.sessionTracker.pinnedSessionIds();
      this._drainingSessions = ids.length ? new Set(ids) : null;
    } else if (!drain) {
      this._drainingSessions = null;
    }
    this.distributeSessions = false;
  }

  /** Is this session one of the ones still being drained onto its old account? */
  _isDrainingSession(sessionId) {
    this._pruneDrain();
    return !!this._drainingSessions?.has(sessionId);
  }

  /** Drop sessions the tracker has forgotten, and end the drain once it empties,
   *  so the manager returns to a plain "off" state without needing a restart.
   *  Unthrottled on purpose: the set only exists during a transient drain and is
   *  bounded by the number of live sessions. */
  _pruneDrain() {
    if (!this._drainingSessions) return;
    for (const id of this._drainingSessions) {
      // pinnedAccounts() is empty for a forgotten session (and evicts it).
      if (!this.sessionTracker.pinnedAccounts(id).length) this._dropDraining(id);
    }
  }

  /** Let one session out of the drain, ending the drain when it was the last. */
  _dropDraining(sessionId) {
    if (!this._drainingSessions) return;
    this._drainingSessions.delete(sessionId);
    if (this._drainingSessions.size === 0) this._drainingSessions = null;
  }

  /** Honour a draining session's existing pin — and only that. Unlike
   *  _selectForSession there is no least-loaded fallback: distribution is being
   *  wound down, so a session that cannot stay put rejoins the normal walk. */
  _selectDrainingSession(sessionId, exclude, model, advisorModel) {
    // Same candidate order as _selectForSession: the request's own bucket pin,
    // then any account the session already sits on for another family.
    const bucket = this._weeklyBucketFor(model);
    const pinIdx = this.sessionTracker.pinnedAccount(sessionId, bucket);
    // The reading was taken at the head of this pass, so this walk writes
    // nothing and cannot spend a roll however it leaves.
    const candidates = pinIdx != null ? [pinIdx] : [];
    for (const idx of this.sessionTracker.pinnedAccounts(sessionId)) {
      if (!candidates.includes(idx)) candidates.push(idx);
    }
    for (const idx of candidates) {
      const pinned = this.accounts[idx];
      if (!pinned || !this._isAvailable(pinned, model, advisorModel) || exclude?.has(idx)) continue;
      // A governing-window rollover ends the drain, which trades expiring quota
      // for a warm cache priced on the window the account had when it started
      // and is otherwise unbounded: an active session renews its own idle
      // window. Breaking hands the session to the ordinary walk, which aims.
      if (this.expiryRouting.enabled && this.expiryRouting.preempt
          && this._pinRolledOver(sessionId, pinned, model)) break;
      // Mirror _select's priority preemption, as _selectForSession does.
      const betterExists = this.accounts.some(a =>
        this._isAvailable(a, model, advisorModel) && !exclude?.has(a.index) && (a.priority || 0) < (pinned.priority || 0));
      if (!betterExists) return pinned;
    }
    // The pin is gone or no longer usable: this session has to move anyway, so
    // let it out of the drain now instead of re-checking a dead pin every request.
    this._dropDraining(sessionId);
    return null;
  }

  /** Keep a conversation on the cordoned account its last request was
   *  served by (accounts[].cordoned), so cordoning an account never moves what
   *  is running there. Only while that account could serve it but for the
   *  cordon (`unavailableReason` says `cordoned` and nothing else), and only
   *  where upstream's own movers would not move it anyway: a governing-window
   *  rollover and a strictly better-priority account, as for the sessions
   *  _selectDrainingSession keeps. Affinity mode applies neither mover, as
   *  _selectForSession does not for a healthy pin. A conversation with no pin
   *  on a cordoned account is new to it, and placement reads the account as
   *  unavailable.
   *  @param {string} sessionId @param {Set<number>|null} exclude
   *  @param {*} model  loosely typed, like the availability checks it feeds
   *  @param {*} advisorModel */
  _keepOnCordoned(sessionId, exclude, model, advisorModel) {
    for (const idx of this.cordonKeeps(sessionId, model)) {
      const pinned = this.accounts[idx];
      if (!pinned || exclude?.has(idx)) continue;
      if (this.unavailableReason(pinned, model, advisorModel) !== 'cordoned') continue;
      if (this.distributionMode === 'affinity' || this.distributionMode === 'remaining') return pinned;
      if (this.expiryRouting?.enabled && this.expiryRouting?.preempt
          && this._pinRolledOver(sessionId, pinned, model)) return null;
      const betterExists = this.accounts.some(a =>
        this._isAvailable(a, model, advisorModel) && !exclude?.has(a.index) && (a.priority || 0) < (pinned.priority || 0));
      if (!betterExists) return pinned;
    }
    return null;
  }

  /** The cordoned accounts a conversation is on, for a request in `model`'s
   *  family: the account its pin for that family names, when it has one and
   *  that account is cordoned, and none when it names a healthy one; with no
   *  pin for the family, the cordoned accounts its other families are on,
   *  unless one of them is healthy: a first turn in a new family is then new
   *  work, and goes where any new work goes. So a cordon keeps a conversation
   *  where it is and never draws it from a healthy account to a cordoned one.
   *  @param {string} sessionId @param {*} model @returns {Set<number>} */
  cordonKeeps(sessionId, model) {
    /** @type {Set<number>} */
    const keeps = new Set();
    if (!sessionId || !this.accounts.some(a => a.cordoned)) return keeps;
    const pinIdx = this.sessionTracker.pinnedAccount(sessionId, this._weeklyBucketFor(model));
    const pinned = pinIdx != null ? [pinIdx] : this.sessionTracker.pinnedAccounts(sessionId);
    if (pinIdx == null && pinned.some(idx => this.accounts[idx] && !this.accounts[idx].cordoned)) return keeps;
    for (const idx of pinned) if (this.accounts[idx]?.cordoned) keeps.add(idx);
    return keeps;
  }

  /** How many conversations a cordoned account still has on it: the ones a
   *  cordon keeps there (pinned to it within the session tracker's known
   *  window, an hour idle), or the requests still open on it, streams
   *  included, when there are more of those (a request naming no session has
   *  no pin, and counts only while it is open). 0 means nothing has run there
   *  for an hour and nothing is open.
   *  @param {number} index @param {any} [knownPerAccount] stats().knownPerAccount, when the caller already took it */
  cordonRemaining(index, knownPerAccount = null) {
    const account = this.accounts[index];
    if (!account) return 0;
    const known = (knownPerAccount ?? this.sessionTracker.stats().knownPerAccount)[index] || 0;
    return Math.max(known, account.activityOpen || 0);
  }

  /**
   * Release the conversations pinned to an account, without taking the account
   * away from anyone: each is placed again on its next request, by the normal
   * ranking, which may well put it back. Disabling did this only by removing the
   * account from service; a higher priority elsewhere only for as long as it
   * lasts. A session pin or a `TC_ACCT` pin is not an affinity and is left alone.
   *
   * `stillCurrent` says the release cannot move traffic by itself: with
   * distribution off every conversation rests on the current account anyway.
   *
   * @param {number} accountIndex
   * @returns {{ name: string, released: number, stillCurrent: boolean }|null}
   */
  releasePins(accountIndex) {
    const account = this.accounts[accountIndex];
    if (!account) return null;
    const released = this.sessionTracker.releaseAccount(accountIndex);
    console.log(`[TeamClaude] Released ${released} conversation${released === 1 ? '' : 's'} pinned to "${safeLine(account.name, 64)}" (manual)`);
    const stillCurrent = !this.distributeSessions && this._currentIndexForProvider(providerOf(account)) === accountIndex;
    return { name: account.name, released, stillCurrent };
  }

  /** How many sessions are still draining (0 when not draining). */
  drainingCount() {
    this._pruneDrain();
    return this._drainingSessions?.size || 0;
  }

  /**
   * Normalize and store the configurable routing table. A route pins a set of
   * model globs to an exclusive set of accounts (and may override the governing
   * quota bucket). Called from the constructor and on config reload.
   *   { name, match: string|string[], accounts?: (name|index)[], bucket? }
   */
  setRoutes(routes) {
    this.routes = (Array.isArray(routes) ? routes : []).map((r, i) => ({
      name: r.name || `route-${i + 1}`,
      match: (Array.isArray(r.match) ? r.match : [r.match]).filter(g => typeof g === 'string' && g),
      accounts: Array.isArray(r.accounts) ? r.accounts.map(String) : [],
      bucket: r.bucket || null,
      color: r.color || null, // display-only accent for the route's inline marker
    })).filter(r => r.match.length);
    // Drop pins for routes that no longer exist after a reload.
    if (this.routePins?.size) {
      const names = new Set(this.routes.map(r => r.name));
      for (const name of [...this.routePins.keys()]) {
        if (name !== 'fable' && name !== 'sonnet' && !names.has(name)) this.routePins.delete(name);
      }
    }
    // A reload can rename or drop a route, stranding its cursor under a key
    // nothing resolves to. Clearing them costs one extra best-available walk per
    // route and keeps no state that outlives the table it belonged to.
    this.routeCursors?.clear();
  }

  /**
   * Cursor key for a request: its route's name, or — with no route configured —
   * the weekly bucket the model spends, so Fable and Opus keep separate cursors
   * in the default config too (one key for everything let a Fable diversion be
   * read back as the Opus cursor, #276). An advisor request is keyed by both
   * families it needs: it is diverted for the advisor's sake as often as the
   * executor's, and sharing a cursor with plain requests for the executor's
   * model would have each overwrite the other's and re-log the diversion.
   * @param {string|null} model
   * @param {string|null} [advisorModel]
   * @param {string} [provider]
   * @returns {string}
   */
  _cursorKey(model, advisorModel = null, provider = this._selectingProvider || DEFAULT_PROVIDER) {
    const own = this._routeForModel(model)?.name || (model ? this._weeklyBucketFor(model) : '');
    const base = (() => {
      if (!advisorModel) return own;
      const adv = this._routeForModel(advisorModel)?.name || this._weeklyBucketFor(advisorModel);
      return adv === own ? own : `${own}+${adv}`;
    })();
    // Namespaced by provider so a diversion recorded for one provider is never
    // read back as another's. Model names do not have to differ between
    // providers, and a bucket key certainly does not — an unprefixed key would
    // hand a Codex request the account an Anthropic request was diverted to.
    // The default provider keeps the bare key, so existing cursors and every
    // single-provider config are unchanged.
    return provider === DEFAULT_PROVIDER ? base : `${provider}\u0000${base}`;
  }

  /**
   * True when the current account can serve in general but not THIS request:
   * its family bucket or cap is spent, a route excludes it, or the advisor
   * model's family is spent. That is a per-request diversion, not a rotation,
   * and the fleet stays where it is. False for disabled / error / throttled /
   * 5h or shared weekly over threshold, which bar every request and must
   * rotate the fleet as before.
   *
   * The request's `exclude` does not decide it. A Fable 429 on the current
   * account is how its Fable bucket is usually learned to be spent: server.js
   * adds the account to the request's tried set and retries, so on that retry
   * the current account is ALWAYS excluded. Reading the exclusion as "barred
   * outright" moved the global cursor off an account with Opus/Sonnet quota
   * left every time its Fable bucket ran out, and the other models followed.
   * An exclusion for a reason that is not model-scoped (a transport error, a
   * general 429) leaves the account either available for this model or
   * unavailable for every model, so it still reads false and rotates.
   * @param {string|null} model
   * @param {string|null} [advisorModel]
   * @param {Set<number>|null} [_exclude]  accepted for the callers' symmetry; see above
   */
  _currentBarredOnlyFor(model, advisorModel = null, _exclude = null) {
    const current = this.accounts[this.currentIndex];
    return !!model && !!current
      && this._isAvailable(current, null) && !this._isAvailable(current, model, advisorModel);
  }

  /**
   * Where this request's family was last diverted to, if that account can still
   * serve it. Consulted only once the current account has been found barred
   * for this request alone, so a family returns to the current account the
   * moment it can serve it again rather than staying diverted out of habit.
   * Yields to a higher-priority account the same way the current account does.
   */
  _divertedFor(model, advisorModel = null, exclude = null) {
    if (!model) return null;
    const idx = this.routeCursors.get(this._cursorKey(model, advisorModel));
    const account = idx != null ? this.accounts[idx] : null;
    if (!account || account.index === this.currentIndex || exclude?.has(account.index)) return null;
    if (!this._isAvailable(account, model, advisorModel)) return null;
    return this._preemptedBy(account, model, advisorModel, exclude) ? null : account;
  }

  /** The account this route was serving from before the current selection, or
   * null when it has none — used to tell a rotation from ordinary routing.
   *
   * Before a route has its own cursor, the global one stands in, but only when
   * it names an account the route could have used: a cursor left on another
   * route's account was never this route's position, so moving off it is not a
   * rotation. */
  _previousCursor(model, advisorModel = null) {
    const recorded = this.routeCursors.get(this._cursorKey(model, advisorModel));
    if (recorded != null) return recorded;
    const current = this.accounts[this.currentIndex];
    return current && this._routeAllows(current, model) ? current.index : null;
  }

  /**
   * Earliest-deadline-first routing (opt-in, `preferSoonestWeeklyReset`).
   * Weekly quota that is not spent before its window resets is lost, so with
   * this on the router keeps traffic on the available account whose governing
   * weekly window resets soonest, within the top priority tier. Applied live on
   * config reload.
   * @param {boolean} enabled
   */
  setPreferSoonestWeeklyReset(enabled) {
    this.preferSoonestWeeklyReset = enabled === true;
  }

  /**
   * The session-reset switch (_switchOnSessionReset), on by default. When an
   * account's 5-hour window resets and its deadline (its weekly reset, or its
   * end time when that comes first; see _deadline) is sooner than the current
   * account's, its provider's cursor moves to it even though the current
   * account is healthy, and every conversation behind that cursor loses its
   * prompt cache. Off, the reset only returns the account to rotation: traffic
   * stays where it is until rotation has to pick, unless
   * preferSoonestWeeklyReset is on, which moves traffic to the account with
   * the soonest deadline as soon as it can serve again. Only a literal `false`
   * turns it off, so a hand-edited `"false"` keeps today's behaviour. Applied
   * live on config reload.
   * @param {boolean} enabled
   */
  setSwitchOnSessionReset(enabled) {
    this.switchOnSessionReset = enabled !== false;
  }

  /**
   * With `preferSoonestWeeklyReset` on, the available account of the same
   * priority whose governing weekly window resets soonest, when that is
   * strictly sooner (by more than a minute, so jitter in reported reset times
   * cannot flap) than `account`'s own. Null when the knob is off, when
   * `account`'s reset is unknown, when nothing resets sooner, or when `account`
   * is the operator's manual choice (_isManualChoice). An account whose reset
   * is unknown never preempts: it may well reset later.
   * @param {Record<string, any>|null|undefined} account
   * @param {any} [model]  as _isAvailable takes it
   * @param {any} [advisorModel]
   * @param {Set<number>|null} [exclude]
   * @returns {Record<string, any>|null}
   */
  _soonerResetPreemptor(account, model = null, advisorModel = null, exclude = null) {
    if (!this.preferSoonestWeeklyReset || !account) return null;
    if (this._isManualChoice(account)) return null;
    const now = Date.now();
    const mine = this._rankingReset(account, model, now);
    if (!mine) return null;
    let best = null;
    let bestReset = mine - SOONER_RESET_MARGIN_MS;
    for (const a of this.accounts) {
      if (a === account || exclude?.has(a.index)) continue;
      if ((a.priority || 0) !== (account.priority || 0)) continue;
      if (!this._isAvailable(a, model, advisorModel)) continue;
      const reset = this._rankingReset(a, model, now);
      if (!reset || reset <= now) continue;
      if (reset < bestReset) { best = a; bestReset = reset; }
    }
    return best;
  }

  /**
   * The `adaptiveDistribution` block, already validated (validateAdaptiveConfig).
   * Applied on every config reload: both learners take the new settings and
   * keep what they have learned, so a change of `scoring` or of a learner
   * setting does not start the fleet's estimates over.
   * @param {object} [adaptive]
   */
  setAdaptive(adaptive) {
    this.burnRateLearner.configure(adaptive);
    this.concurrencyLearner.configure(adaptive);
    this._applyAdaptiveSettings();
    // The status readout's rows were scored with the old settings.
    this._adaptiveStatsCache = null;
  }

  /** The fields the manager reads off the adaptive settings directly. */
  _applyAdaptiveSettings() {
    // adaptiveDistribution.scoring: 'pressure' scores a placement by expiry
    // pressure (_placementPressure).
    this.scoring = this.burnRateLearner.opts.scoring === 'pressure' ? 'pressure' : 'burndown';
    // Read only under "pressure" (see _fiveHourFactor).
    this.pressureFiveHour = this.burnRateLearner.opts.pressureFiveHour === true;
    // Likewise (see _withoutFiveHourSoft).
    this.fiveHourSoftMargin = this.burnRateLearner.opts.fiveHourSoftMargin;
  }

  /**
   * Apply the `expiryRouting` block (see resolveExpiryRouting), at
   * construction and on every config reload.
   */
  setExpiryRouting(cfg) {
    const wasWatching = !!(this.expiryRouting?.enabled && this.expiryRouting?.preempt);
    this.expiryRouting = resolveExpiryRouting(cfg);
    // Nothing survives the knob being off: every observation is dropped when
    // preemption stops and none is written while it is off, so no mechanism
    // state outlives a disabled interval. Turning it back on takes a first
    // reading for everything the fleet is sticky on, which can discard nothing
    // and buys the roll between the reload and the fleet's next request.
    if (!this.expiryRouting.enabled || !this.expiryRouting.preempt) {
      this._currentObs = null;
      this.sessionTracker.clearObservations();
      return;
    }
    // Re-applying the same setting, which every config reload does, must not
    // re-read anything. Redundant with _firstSightOn's own refusal to overwrite
    // an existing reading, and kept because the two say different things: "only
    // the transition seeds" and "an aim never overwrites".
    if (wasWatching) return;
    const current = this.accounts[this.currentIndex];
    if (current) this._firstSightOn(this._currentObs ??= newObservation(), current);
    for (const { sessionId, bucket, idx } of this.sessionTracker.livePins()) {
      this._firstSightOn(this.sessionTracker.refsFor(sessionId, bucket, true), this.accounts[idx]);
    }
  }

  /**
   * The weekly bucket whose utilization and reset are read together for `model`
   * on this account: the family's own when it reports one, the shared weekly
   * otherwise, decided by presence of the utilization and only that. Not wired
   * into `_governingWeeklyReset`, whose own shared-weekly fallback is the
   * tiebreak's behaviour with the feature off; `_rankedReset` picks between them.
   */
  _governingBucket(account, model) {
    return this._windowForBucket(account, this._weeklyBucketFor(model));
  }

  /**
   * One resolution of which weekly window governs `model`, how spent it is and
   * when it resets, read by the gate, the ratio, the band, the tiebreak and the
   * rollover baseline so no two answer differently. A family with no dedicated
   * bucket may be metered by a scoped one upstream learned for it (#231), which
   * carries its own reset — so the pair travels together, named by `window` so
   * that two families sharing `unified7d` keep separate rollover baselines.
   */
  _governingWindow(account, model) {
    const key = this._governingBucket(account, model);
    const flat = { window: key, utilization: account.quota[key], resetAt: account.quota[`${key}Reset`] };
    if (this._weeklyBucketFor(model) !== 'unified7d') return flat;
    const scoped = this._scopedWeekly(account, model);
    if (scoped?.utilization == null) return flat;
    const scopedWin = { window: `scoped:${modelFamily(model)}`, utilization: scoped.utilization, resetAt: scoped.resetAt };
    if (flat.utilization == null) return scopedWin;
    if (flat.utilization > scoped.utilization) return flat;
    if (flat.utilization < scoped.utilization) return scopedWin;
    // Equally spent, so the clock must choose: the window resetting SOONER runs
    // out first and is the constraint a request meets. Taking the longer one
    // prices the account on quota it will lose before it can spend. Unknown
    // clocks lose to known ones, as everywhere else in the ranking.
    if (flat.resetAt == null) return scopedWin;
    if (scopedWin.resetAt == null) return flat;
    return scopedWin.resetAt < flat.resetAt ? scopedWin : flat;
  }

  /**
   * Expiry pressure of `account` for `model`: headroom in the governing weekly
   * bucket per second until that bucket resets. Headroom alone ignores expiry
   * and reset time alone steers into nearly-drained accounts; the ratio captures
   * both. Weekly only — a 5h denominator is ~30x smaller and would numerically
   * drown the weekly horizons this ordering exists to respect, so the 5h bucket
   * stays an availability gate (`_isNearQuota`). Null when either half is unknown.
   */
  _expiryPressure(account, model = null, now = Date.now()) {
    const pressure = this._pressureVariant(account, model, now);
    switch (pressure.kind) {
      case 'known': return pressure.value;
      case 'absent': return null;
      default: return assertNever(pressure, '_expiryPressure');
    }
  }

  /**
   * The same pressure in the decision layer's own encoding, absence and all.
   * `_expiryPressure` publishes `null` where this says `absent`, because the
   * status payload's `pressure` field is a number. One implementation, so the
   * published figure and the routing decision cannot define the word differently.
   */
  _pressureVariant(account, model = null, now = Date.now()) {
    const [snapshotAccount] = this._bandSnapshot([account], model, now).accounts;
    return pressureOf(snapshotAccount, now);
  }

  /**
   * What the "pressure" scoring prices `account` at, per second: the band's own
   * pressure (`_pressureVariant`), with the states the band leaves open priced so
   * that every candidate gets a score.
   *
   *   known            the band's figure; a reset that has already passed is a
   *                    fresh window, and nothing left under the caps is 0
   *   no reading       a fresh window: the room under the caps (1 with none) over
   *                    one week. Priced at 0 it would starve the roomiest account
   *   no reset time    the band's own lower bound
   *   not a number     0
   *
   * @param {Record<string, any>} account
   * @param {string|null} model
   * @param {number} now
   * @returns {number}
   */
  _placementPressure(account, model = null, now = Date.now()) {
    const [snapshotAccount] = this._bandSnapshot([account], model, now).accounts;
    const pressure = pressureOf(snapshotAccount, now);
    // A fresh window lasts a week unless the account ends first, in which case
    // the same room has to be spent in the time that is left.
    const fresh = () => this._freshSpendable(account, model)
      / ((this._deadline(account, now + WEEKLY_WINDOW_SECONDS * 1000, now) - now) / 1000);
    switch (pressure.kind) {
      case 'known': return pressure.value > 0 || snapshotAccount.resetAt > now ? pressure.value : fresh();
      case 'absent':
        switch (pressure.reason) {
          case 'no-utilization': return fresh();
          case 'no-reset': return pressure.lowerBound ?? 0;
          default: return 0;
        }
      default: return assertNever(pressure, '_placementPressure');
    }
  }

  /**
   * The 5-hour window's utilization while its reset is still ahead, or null: no
   * reading, no reset time, or a reset that has passed says nothing about the
   * window the account is in now.
   * @param {Record<string, any>} account
   * @param {number} now
   * @returns {number|null}
   */
  _liveFiveHourUse(account, now) {
    const q = account.quota;
    return Number.isFinite(q?.unified5h) && q.unified5hReset > now ? q.unified5h : null;
  }

  /**
   * `exclude`, widened by the accounts `adaptiveDistribution.fiveHourSoftMargin`
   * keeps new sessions off: those in the top priority tier whose live 5-hour use
   * has reached their own 5-hour cap (or a full window, with no cap) less the
   * margin. Placement otherwise ignores that window until the account becomes
   * unavailable, and then every session pinned there moves at once and loses its
   * cache.
   *
   * Only under adaptive (or affinity) "pressure" with a margin set, and only while another
   * account of that tier can take the session: a preference never refuses a
   * request, and never sends it to a lower priority, which can be a metered key.
   *
   * @param {*} exclude  a set or null, loosely typed like _excludeOtherProviders
   * @param {*} [model]
   * @param {*} [advisorModel]
   * @returns {*}
   */
  _withoutFiveHourSoft(exclude, model = null, advisorModel = null) {
    if (!(this.fiveHourSoftMargin > 0) || !this._scoresAdaptively() || this.scoring !== 'pressure') return exclude;
    const now = Date.now();
    const candidates = this.accounts.filter((/** @type {Record<string, any>} */ a) => !exclude?.has(a.index) && this._isAvailable(a, model, advisorModel));
    if (!candidates.length) return exclude;
    const topPriority = Math.min(...candidates.map((/** @type {Record<string, any>} */ a) => a.priority || 0));
    const tier = candidates.filter((/** @type {Record<string, any>} */ a) => (a.priority || 0) === topPriority);
    const over = tier.filter((/** @type {Record<string, any>} */ a) => {
      const use = this._liveFiveHourUse(a, now);
      return use != null && use >= Math.min(this.capFor('unified5h', a) ?? 1, 1) - this.fiveHourSoftMargin;
    });
    if (!over.length || over.length === tier.length) return exclude;
    return new Set([...(exclude ?? []), ...over.map((/** @type {Record<string, any>} */ a) => a.index)]);
  }

  /**
   * What `adaptiveDistribution.pressureFiveHour` scales a placement's score by:
   * the share of the account's 5-hour room still free, under the lower of its
   * own 5-hour cap and switch threshold. No live reading scales nothing.
   * @param {Record<string, any>} account
   * @param {number} now
   * @returns {number}
   */
  _fiveHourFactor(account, now) {
    const use = this._liveFiveHourUse(account, now);
    if (use == null) return 1;
    return fiveHourHeadroomFraction(use, Math.min(this.capFor('unified5h', account) ?? Infinity, this.thresholdFor('unified5h', account)));
  }

  /**
   * The room a new window offers `account` for `model`: the lowest of its caps on
   * the shared weekly and the family bucket, and 1. A cap above 1 reads as 1, as
   * in the band's own pricing.
   * @param {Record<string, any>} account
   * @param {string|null} model
   */
  _freshSpendable(account, model) {
    return Math.max(0, Math.min(1, this.capFor('unified7d', account) ?? 1, this.capFor(this._weeklyBucketFor(model), account) ?? 1));
  }

  /**
   * Each candidate's pressure as a sort key, positionally aligned with
   * `candidates`. With the knob off the term is absent for every account, so it
   * is inert rather than special-cased: the disabled path is the plain term
   * order and not a branch someone has to keep correct.
   */
  _rankedPressures(candidates, model, now) {
    if (!this.expiryRouting.enabled) {
      return candidates.map(() => pressureRank({ kind: 'absent', reason: 'expiry-routing-off' }));
    }
    return this._bandSnapshot(candidates, model, now).accounts
      .map(a => pressureRank(pressureOf(a, now)));
  }

  /**
   * Which of these candidates is known to be nearly spent, as a leading sort
   * term. A bounded absence is not an unknown: its spend is reported, and
   * admitting it as discovery would let an account measured at 95% spent win on
   * having fewer sessions, since load is compared before pressure. It is still
   * selected when nothing above the floor is available, which keeps its window
   * discoverable, and an account with no reading at all is never held off.
   */
  _belowBandFloor(candidates, model, now) {
    if (!this.expiryRouting.enabled) return candidates.map(() => 0);
    const snapshot = this._bandSnapshot(candidates, model, now);
    const decision = decideBand(snapshot);
    const bounds = snapshot.accounts.map(a => {
      const pressure = pressureOf(a, now);
      return pressure.kind === 'absent' ? pressure.lowerBound ?? null : null;
    });
    // Unknown is not zero: the band returns passthrough when no account has a
    // measured pressure, and reading that as "nothing to hold off" would zero
    // the term on a fleet where every account is clockless. With no band floor
    // the best bound is the bar instead, so an account measured below it waits
    // behind the ones that are not.
    const floor = decision.kind === 'banded'
      ? decision.floor
      : Math.max(...bounds.filter(b => b != null), -Infinity);
    if (!Number.isFinite(floor)) return candidates.map(() => 0);
    return bounds.map(b => (b != null && b < floor ? 1 : 0));
  }

  /**
   * The reset both selection loops break an otherwise-exact tie on, and unknown
   * sorts first either way. With expiry routing on it is the governing window's
   * own reset, the one the gate and the ratio just used: `_governingWeeklyReset`
   * prefers the named `${bucket}Reset`, which for a family metered by a learned
   * scoped bucket is the shared weekly — a clock nothing else in the decision
   * consulted. With the knob off it is `_governingWeeklyReset` unconditionally.
   */
  _rankedReset(account, model, now = Date.now()) {
    return this._rankingReset(account, model, now) || -Infinity;
  }

  /**
   * The same order, before the unknown-sorts-first coercion. The session-reset
   * switch needs the order and not the coercion: it treats an account whose
   * weekly it has never read as ineligible rather than as the soonest, the
   * opposite of the probe bias a selection tiebreak wants. Both callers come
   * through here so the two cannot rank on different clocks. Null means "not
   * known here", never "resets at the epoch".
   *
   * What comes back is the account's DEADLINE (see _deadline): that weekly
   * reset, or the account's own end time when it is set and comes first.
   * @param {Record<string, any>} account
   * @param {string|null} [model]
   * @param {number} [now]
   * @returns {number|null}
   */
  _rankingReset(account, model, now = Date.now()) {
    const weekly = this.expiryRouting.enabled
      ? this._governingWindow(account, model).resetAt ?? null
      : this._governingWeeklyReset(account, model);
    return this._deadline(account, weekly, now);
  }

  /**
   * The moment `account`'s unspent weekly quota is lost: `weeklyReset`, or the
   * account's end time (accounts[].endsAt) when that is still ahead and comes
   * first. Quota left when a subscription ends is lost exactly as quota left at
   * a weekly reset is, so every reader that ranks accounts by how soon their
   * quota expires, or prices it per second remaining, takes the reset it would
   * have used through here: the reset tiebreak and preferSoonestWeeklyReset
   * (_rankingReset), the adaptive tiebreak, and the pressure ratio
   * (_bandSnapshot, _placementPressure).
   *
   * Ranking only. An end time that has passed changes nothing here, and nothing
   * reads this to decide whether an account may serve: what an ended
   * subscription does is reported by upstream and handled where that arrives.
   * Without an end time the argument comes back untouched, so an account that
   * sets none is ranked exactly as before.
   *
   * Not applied to _governingWindow itself: rollover detection compares that
   * window's reset against the one it last saw, and an end time is not a roll.
   * @param {Record<string, any>} account
   * @param {number|null|undefined} weeklyReset  epoch ms, or unknown
   * @param {number} [now]
   * @returns {number|null}
   */
  _deadline(account, weeklyReset, now = Date.now()) {
    const endsAt = account.endsAt;
    if (typeof endsAt !== 'number' || !(endsAt > now)) return weeklyReset ?? null;
    if (weeklyReset) return Math.min(weeklyReset, endsAt);
    // No weekly reset known: it is at most a week away, so an end time beyond
    // that says nothing sooner, and taking it would rank the account behind
    // every one with a real reset and price its room over a longer span than
    // the window can last.
    return endsAt < now + WEEKLY_WINDOW_SECONDS * 1000 ? endsAt : null;
  }

  /**
   * The accounts a selection pass may choose from: everything eligible for this
   * request, narrowed to the top pressure band when expiry routing is on.
   * `_isAvailable` excludes accounts at or above the switch threshold. Shared by
   * both selection loops so they cannot disagree on the candidate set.
   */
  /**
   * @param {Set<number>|null} [exclude]
   * @param {string|null} [model]
   * @param {string|null} [advisorModel]
   * @returns {Array<Record<string, any>>}
   */
  _bandedCandidates(exclude = null, model = null, advisorModel = null) {
    return this._topPressureBand(
      this.accounts.filter(a => !exclude?.has(a.index) && this._isAvailable(a, model, advisorModel)),
      model);
  }

  /**
   * The accounts selection may choose from when expiry routing is on: those
   * within `tolerance` (a ratio, >= 1) of the best pressure in the top priority
   * tier. Band membership rather than a raw sort keeps the comparison
   * transitive, lets distributeSessions spread load across the admitted set
   * (#109), and gives hysteresis for free. A non-empty input never bands to
   * empty.
   */
  _topPressureBand(candidates, model = null) {
    // One clock for the whole band, as in _pickLeastLoaded.
    const decision = decideBand(this._bandSnapshot(candidates, model, Date.now()));
    switch (decision.kind) {
      case 'passthrough': return candidates;
      case 'banded': {
        const byIndex = new Map(candidates.map(a => [a.index, a]));
        return decision.keep.map(i => byIndex.get(i)).filter(Boolean);
      }
      default: return assertNever(decision, '_topPressureBand');
    }
  }

  /**
   * The band decision's view of a candidate set. Reads the accounts and the
   * config; the decision itself reads neither. `now` is an argument so a caller
   * can ask what the band makes of some other instant. Both halves of each
   * account's ratio come from the ONE window `_governingWindow` resolves.
   */
  _bandSnapshot(candidates, model, now) {
    return {
      now,
      enabled: !!this.expiryRouting.enabled,
      tolerance: this.expiryRouting.tolerance,
      accounts: candidates.map(a => {
        const { window, utilization: used, resetAt: reset } = this._governingWindow(a, model);
        return {
          index: a.index,
          priority: a.priority || 0,
          // Present but not a number passes through as NaN so `pressureOf` can
          // name it `utilization-not-finite`; coercing to null would report it
          // as a window nobody has reported yet, which wants a different action.
          utilization: typeof used === 'number' ? used : (used == null ? null : NaN),
          // The ratio's denominator is the time left to spend the window, which
          // an account about to end has less of than its reset says.
          resetAt: this._deadline(a, typeof reset === 'number' && reset ? reset : null, now),
          limit: this._spendLimit(a, window, used),
        };
      }),
    };
  }

  /**
   * How far `account`'s governing window may be spent under its `maxUsage`
   * caps, as a level of that window, or null when nothing caps it. A family
   * window is bound by its own cap and by the shared weekly's, since family
   * spend meters into both (see capExceeded): the room is the smaller of the
   * two, expressed on the family window's scale. An unread shared weekly
   * still bounds it by the cap alone, the most room any reading could leave,
   * unless the plan states it meters no weekly. Uncapped accounts get null,
   * so their pressure is unchanged.
   *
   * @param {Record<string, any>} account
   * @param {string} window  the key _governingWindow resolved
   * @param {unknown} used   that window's utilization
   * @returns {number|null}
   */
  _spendLimit(account, window, used) {
    if (account.maxUsage == null) return null;
    // A learned scoped bucket stands in for a family the shared weekly meters,
    // so the shared weekly's cap is the one that applies to it.
    const key = window.startsWith('scoped:') ? 'unified7d' : window;
    let limit = this.capFor(key, account);
    if (key !== 'unified7d' && typeof used === 'number') {
      const capWeekly = this.capFor('unified7d', account);
      const weekly = account.quota.unified7d;
      if (capWeekly != null && typeof weekly === 'number') {
        limit = Math.min(limit ?? 1, used + Math.max(0, capWeekly - weekly));
      } else if (capWeekly != null && weekly == null && account.quota.weeklyWindowStated !== false) {
        // Unread is unknown, not zero, but the bound needs no reading: a
        // utilization is never below 0, so the room under the shared weekly
        // cap is at most the cap itself. A plan that states no weekly window
        // (a Team seat) has no shared weekly for family spend to count against.
        limit = Math.min(limit ?? 1, used + capWeekly);
      }
    }
    return limit;
  }

  /**
   * Has the governing window of this sticky choice rolled over since a request
   * was last found resting on it? A reading is written only where a request
   * ARRIVES to find the choice on an account outside its own tried set; an aim
   * writes only where nothing is lost, since the aimed request may never arrive.
   * Nothing here releases a held roll: arriving is not being served, and only a
   * served attempt carrying this observation's stamp releases one.
   *
   * @param {Observation} obs
   */
  _restOn(obs, account, model) {
    if (obs.idx !== account.index) {
      // The traffic has moved, so this takes the reading that makes this
      // account's rolls visible while holding the roll it was pushed off:
      // `_firstSightOn` hands that back, and every cursor or pin move goes
      // through `_setCurrent` or `recordSession`, so a fail-back has been
      // offered it before any request reaches here.
      // A reading that names NO account was offered nothing on the way here: the
      // rebuild a removal leaves behind names nobody, and no cursor moved for
      // `_firstSightOn` to run on. So this rest is the arrival, and a roll the
      // chain still owes the account it arrives at is handed back rather than
      // first-sighted away with the week that account has already gained.
      if (obs.idx == null) {
        const back = findHeld(obs.unescaped, h => h.idx === account.index);
        if (back) {
          // Both kinds are handed back alike; the switch makes a new kind fail the typecheck here.
          switch (back.kind) {
            case 'preemption':
            case 'hand-back':
              break;
            default: assertNever(back, '_restOn');
          }
          this._moveObs(obs, account.index);
          obs.windows = back.windows;
          obs.handedBack = new Map(Object.entries(this._accountWindows(account)));
          obs.unescaped = dropHeld(obs.unescaped, account.index);
          return;
        }
      }
      const leaving = obs.idx == null ? null : this.accounts[obs.idx];
      // The hold belongs to the fleet whose READING it preserves, the one that
      // last moved this observation, rather than to the fleet that writes it.
      // A borrower resting on the owner's cursor displaces the owner's reading.
      // A reading no walk has moved names no fleet, so the fleet that observes
      // the roll takes it, and a single-provider fleet can still settle it.
      const owed = leaving && this._newRoll(obs, leaving)
        ? { idx: obs.idx, windows: obs.windows, provider: obs.provider ?? this._selectingProvider }
        : null;
      this._moveObs(obs, account.index);
      // Every account the fleet is still away from keeps its OWN roll, so a
      // second escape is chained onto the first instead of forgetting it. The
      // push takes the stamp of the move that escaped the roll, and only a stay
      // under that stamp releases it. At most one roll per account, the newest:
      // a later escape was read after the earlier one's window had rolled.
      if (owed) obs.unescaped = { kind: 'preemption', ...owed, gen: obs.gen, prev: dropHeld(obs.unescaped, owed.idx) };
      // Established whole, from every window the account presents, so a window
      // that comes back is a first sight rather than a stale value read as a jump.
      obs.windows = new Map(Object.entries(this._accountWindows(account)));
      return;
    }
    const win = this._governingWindow(account, model);
    // Not redundant with _jumped's null check. With no reset _jumped reports no
    // jump, so the write below would replace the recorded reset with null and
    // the window after a null gap would have nothing to be measured against.
    if (win.resetAt == null) return;
    // NEVER FORWARD OVER A ROLL THIS CHOICE HAS NOT ESCAPED. The window has
    // jumped since the reading was taken, so the preemption did not stick.
    // Advancing would adopt the week the account just gained and park the fleet
    // on its furthest-dated account. Leave it, and the next request asks again.
    if (this._jumped(obs.windows, win)) return;
    // Only the window this request was governed by is ADVANCED; this request is
    // not evidence about the others. A reading that never freshens still detects
    // the next roll, measured from a value further back rather than a wrong one.
    obs.windows.set(win.window, win.resetAt);
    // A window with no entry at all is different: it has appeared on the account
    // since the reading was taken, most often a learned scoped bucket upstream
    // has just reported. Taking it now discards nothing, and is the difference
    // between seeing that window's first roll and never seeing it.
    for (const [window, reset] of Object.entries(this._accountWindows(account))) {
      if (!obs.windows.has(window)) obs.windows.set(window, reset);
    }
  }

  /**
   * The one write an aim may make, and it must discard nothing: a choice that
   * has never named an account has no roll to forget, and a reading whose
   * account has not rolled forfeits no event by moving. Refused is the case the
   * design turns on — a reading whose account HAS rolled while its traffic has
   * not come to rest elsewhere, the fail-back's only protection. The test is
   * whether ANY window rolled, since an aim discards the whole reading at once.
   *
   * @param {Observation} obs
   */
  _firstSightOn(obs, account) {
    if (!obs || !account) return;
    if (obs.idx !== account.index) {
      // A fail-back reaches its origin through a cursor move rather than a rest:
      // the pass returning the traffic finds the cursor still on the account
      // that refused it, so _restOn never sees the arrival. The held roll is
      // given back here, to the account that still owes it.
      // Matched on index alone, whatever fleet holds it and whatever move
      // escaped it: handing a roll back to the account that owes it is a
      // restoration and not a settlement by anyone. Only that account's roll is
      // given back, so every other escape still outstanding stands. A reading
      // that names no account arrives here too, and one holding nothing for this
      // account takes the same fresh reading it always did: there is no account
      // at a null index for _anyJumped to have rolled.
      const owed = findHeld(obs.unescaped, h => h.idx === account.index);
      if (owed) {
        // Both kinds are handed back alike; the switch makes a new kind fail the typecheck here.
        switch (owed.kind) {
          case 'preemption':
          case 'hand-back':
            break;
          default: assertNever(owed, '_firstSightOn');
        }
        // The account the hand-back LEAVES may have rolled under the traffic that
        // rested on it, and the restore below replaces its reading. That roll is
        // an escape like any other, so it is chained rather than discarded.
        // A reading no walk established names no fleet, so the roll it loses is
        // held for the fleet the chain belongs to: the hold being handed back is
        // that fleet's, and a hold naming nobody can be settled by nobody.
        const leaving = obs.idx == null ? null : this.accounts[obs.idx];
        const displaced = leaving && this._newRoll(obs, leaving)
          ? { idx: obs.idx, windows: obs.windows, provider: obs.provider ?? owed.provider ?? this._selectingProvider }
          : null;
        this._moveObs(obs, account.index);
        obs.windows = owed.windows;
        obs.handedBack = new Map(Object.entries(this._accountWindows(account)));
        // A restore outside a selection walk reads no fleet from one. The reading
        // handed back is the one the hold's fleet established, so it keeps that
        // fleet, and the next hand-back has one to stamp the roll it leaves with.
        obs.provider ??= owed.provider;
        obs.unescaped = dropHeld(obs.unescaped, account.index);
        // No stamp: the move that leaves this roll is a move BACK, and a stay
        // served at the account it returns to is no evidence about the one it
        // left. Only a stay served on that account releases it, or a return that
        // restores it, which is matched on index and needs no stamp.
        if (displaced) obs.unescaped = { kind: 'hand-back', ...displaced, prev: dropHeld(obs.unescaped, displaced.idx) };
        return;
      }
      if (this._anyJumped(obs.windows, this.accounts[obs.idx])) return;
    } else if (obs.idx != null) {
      return;
    }
    this._moveObs(obs, account.index);
    obs.windows = new Map(Object.entries(this._accountWindows(account)));
  }

  /**
   * The stamp scopes a confirmation: a request that selected before this move,
   * or after a later one, carries a different one and is no evidence here.
   *
   * @param {Observation} obs
   * @param {number} index
   */
  _moveObs(obs, index) {
    obs.idx = index;
    obs.gen = ++this._obsGen;
    obs.handedBack = null;
    // A move inside a selection walk makes the reading that fleet's, so its own
    // stay is what settles a roll pushed off it. The same-index stay in `_restOn`
    // does not come through here: a borrowed walk advances a reading the resting
    // fleet never established, and stamping there hands it the owner's roll.
    obs.provider = this._selectingProvider;
  }

  /** Has ANY window this reading holds rolled over on the account it was taken
   * on? Enumerated over what the ACCOUNT presents now rather than what the
   * reading holds: a window gained since the reading was taken has no entry to
   * compare and is a first sight, which `_jumped` reports as no jump. */
  _anyJumped(reading, account) {
    if (!reading || !account) return false;
    for (const [window, resetAt] of Object.entries(this._accountWindows(account))) {
      if (this._jumped(reading, { window, resetAt })) return true;
    }
    return false;
  }

  /** Has a window rolled on this account that the reading was NOT handed back
   * for? A hand-back restores the reading from before a roll and records the
   * account's windows as they stood then, so that roll is a jump against the
   * reading but not against the record. A window that has moved since the
   * hand-back, or one the record never saw, is a roll of its own, and the
   * departure that finds it holds it. Per window, so a rest governed by one
   * window says nothing about another's roll, and a second fleet's window
   * rolling on the same reading is still seen. */
  _newRoll(obs, account) {
    if (!obs.handedBack) return this._anyJumped(obs.windows, account);
    for (const [window, resetAt] of Object.entries(this._accountWindows(account))) {
      const win = { window, resetAt };
      if (!this._jumped(obs.windows, win)) continue;
      if (!obs.handedBack.has(window) || this._jumped(obs.handedBack, win)) return true;
    }
    return false;
  }

  /**
   * The generation stamps a request selects under. Read BEFORE the walk: a move
   * the walk makes is the request arriving, not finding traffic already at rest,
   * and only the latter can confirm a stay. Null with the knob off.
   */
  observedGeneration(sessionId = null, model = null) {
    if (!this.expiryRouting.enabled || !this.expiryRouting.preempt) return null;
    const bucket = sessionId ? this._weeklyBucketFor(model) : null;
    const pin = sessionId ? this.sessionTracker.refsFor(sessionId, bucket) : null;
    return { current: this._currentObs?.gen ?? null, pin: pin?.gen ?? null, bucket };
  }

  /**
   * Release the roll a preemption pushed traffic off, on the evidence that the
   * destination SERVED a request sent there, with a status below 400. Arriving
   * is not that evidence, and releasing on it leaves the fail-back nothing.
   */
  confirmStay(account, carried, sessionId = null, provider = null) {
    if (!this.expiryRouting.enabled || !this.expiryRouting.preempt) return;
    if (!account || !carried) return;
    this._releaseHeld(this._currentObs, account, carried.current, provider);
    if (sessionId) {
      // The bucket comes from the stamp, since a route edit reaches the running
      // table before the response does.
      this._releaseHeld(this.sessionTracker.refsFor(sessionId, carried.bucket), account, carried.pin, provider);
    }
  }

  /**
   * Settle the roll the confirmed move escaped, on the evidence that the
   * destination SERVED a request selecting under that move. Another account, or
   * any move since, is a different stay. A confirmation naming no fleet settles
   * nothing. Every other roll on the chain waits for its own fail-back or for
   * the stay of its own move.
   *
   * @param {Observation} obs
   * @param {string|null} provider
   */
  _releaseHeld(obs, account, carried, provider) {
    if (!obs || carried == null) return;
    if (obs.idx !== account.index || obs.gen !== carried) return;
    const owed = findHeld(obs.unescaped, h => {
      switch (h.kind) {
        case 'preemption': return h.gen === carried;
        case 'hand-back': return false;
        default: return assertNever(h, '_releaseHeld');
      }
    });
    // A serve settles a roll held against the very account it was served at,
    // whatever move stamped it: a borrowed walk can leave the reading resting on
    // an account the chain still owes without any move of ours, and being served
    // there is the arrival the hold was waiting for. Its own fleet only, so the
    // shared-key rule is untouched, and only that account's roll, so every
    // other escape on the chain still stands. One confirmation can qualify that
    // roll and the one this move escaped, and each is settled on its own evidence.
    const own = findHeld(obs.unescaped, h => h.idx === account.index && h.provider === provider);
    if (!provider) return;
    if (own) obs.unescaped = dropHeld(obs.unescaped, own.idx);
    if (!owed) return;
    // A hold has a reading to itself only where the destination is its own
    // fleet's subscription, which no other fleet is ever served at. Anywhere
    // else the destination has one reading for whoever it serves, so a success
    // by the fleet served there settles the roll held against it.
    const settledByAnyServed = owed.provider != null
      && !(isSubscriptionAccount(account) && providerOf(account) === owed.provider);
    if (owed.provider !== provider && !settledByAnyServed) return;
    obs.unescaped = dropHeld(obs.unescaped, owed.idx);
  }

  /** The reading for the sticky CURRENT account, taken at the top of a selection
   *  pass, before anything in that pass can move the cursor. */
  _restOnCurrent(exclude, model) {
    if (!this.expiryRouting.enabled || !this.expiryRouting.preempt) return;
    const resting = this.accounts[this.currentIndex];
    if (!resting || exclude?.has(resting.index)) return;
    this._currentObs ??= newObservation();
    this._restOn(this._currentObs, resting, model);
  }

  /** The same reading for a SESSION's pin on the bucket this request is governed
   *  by, by the same rule. Created on demand: a session that has never been
   *  pinned has nothing to observe, and one whose pin this request has already
   *  tried is looking at a failed attempt rather than a resting place. */
  _restOnPin(sessionId, bucket, exclude, model) {
    if (!this.expiryRouting.enabled || !this.expiryRouting.preempt) return;
    const pinIdx = this.sessionTracker.pinnedAccount(sessionId, bucket);
    if (pinIdx == null || exclude?.has(pinIdx)) return;
    const account = this.accounts[pinIdx];
    if (!account) return;
    const obs = this.sessionTracker.refsFor(sessionId, bucket, true);
    if (!obs) return;
    this._restOn(obs, account, model);
  }

  /** Has this session's pin rolled over since traffic was last found resting on
   *  it? Scoped to the window `_governingWindow` names, so one family's roll is
   *  not read from another's clock, and to the account the observation names: a
   *  reading taken on one account is not evidence about another. */
  _pinRolledOver(sessionId, pinned, model) {
    const obs = this.sessionTracker.refsFor(sessionId, this._weeklyBucketFor(model));
    if (!obs || obs.idx !== pinned.index) return false;
    return this._jumped(obs.windows, this._governingWindow(pinned, model));
  }

  /** As _pinRolledOver, for the global current account. */
  _currentRolledOver(current, model) {
    const obs = this._currentObs;
    if (!obs || obs.idx !== current.index) return false;
    return this._jumped(obs.windows, this._governingWindow(current, model));
  }

  /** The comparison itself. Absent on either side is not a jump: a window
   * nothing has read yet, an account with no observation, and one the account is
   * not reporting right now are three different absences, which is why each is
   * checked rather than left to a NaN comparison. The threshold is not redundant
   * either: a window re-reported slightly later has not rolled. */
  _jumped(reading, win) {
    if (!reading) return false;
    const seen = reading.get(win.window);
    if (seen == null || win.resetAt == null) return false;
    return win.resetAt - seen > ROLLOVER_MIN_JUMP_MS;
  }

  /**
   * A rollover fired and the request stayed. Without a line the log reads the
   * same whether nothing rolled over or a rollover cannot resolve, the one
   * failure this feature can have that looks like it working. The reason comes
   * from eligibility, not from which of the re-rank's two ways of saying "stay"
   * it took: an account can be barred with no threshold behind it. This map is
   * log-grade and never decides a preemption.
   */
  _noteHeldRollover(account, model, advisorModel = null, exclude = null) {
    const window = this._governingWindow(account, model).window;
    const elsewhere = this.accounts.some(a => a.index !== account.index
      && !exclude?.has(a.index) && this._isAvailable(a, model, advisorModel));
    const reason = elsewhere ? 'ranks-best' : 'none-eligible';
    const key = `${account.index}:${window}:${reason}`;
    const now = Date.now();
    if (now < (this._rolloverHeldLogAt.get(key) || 0)) return;
    this._rolloverHeldLogAt.set(key, now + 60_000);
    console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" rolled over its ${window} window ${this._heldRolloverReason(reason)}`);
  }

  /**
   * The half of the held-rollover line that says which of the two cases it is.
   * @param {'none-eligible'|'ranks-best'} reason
   */
  _heldRolloverReason(reason) {
    switch (reason) {
      case 'none-eligible': return 'but no eligible account can take that traffic — still routing there';
      case 'ranks-best': return 'and still ranks best for it — staying there';
      default: return assertNever(reason, '_noteHeldRollover');
    }
  }

  /** The window a request bucket actually resolves to on this account: its own
   * when the account reports that family's utilization, the shared weekly
   * otherwise. Presence of the utilization decides it, matching _governingWeekly's
   * fallback, so the baseline a rollover is measured against names the window
   * the pressure was read from. */
  _windowForBucket(account, bucket) {
    if (bucket === 'unified7d') return bucket;
    return account.quota[bucket] == null ? 'unified7d' : bucket;
  }

  /** Every bucket a request could be governed by here: the model families' own
   * weekly buckets and the shared one, plus whatever a configured route's
   * `bucket` override names — an override can make _weeklyBucketFor return a
   * bucket the family table never mentions. */
  _windowKeys() {
    const keys = new Set(WEEKLY_BUCKET_KEYS);
    for (const route of this.routes) if (route.bucket) keys.add(route.bucket);
    return keys;
  }

  /**
   * Every named window this account presents, as { windowName: reset }. Both
   * spaces are walked because neither alone is complete: a bucket-only walk
   * cannot name `scoped:opus`, since no bucket is named for Opus. Scoped windows
   * are recorded whether or not they currently bind, because one that starts
   * binding later would otherwise be first-sighted on the very request that
   * should have caught it rolling.
   *
   * @returns {Object<string, number>}
   */
  _accountWindows(account) {
    /** @type {Object<string, number>} */
    const out = {};
    for (const bucket of this._windowKeys()) {
      const window = this._windowForBucket(account, bucket);
      const reset = account.quota[`${window}Reset`];
      if (reset != null) out[window] = reset;
    }
    const scoped = account.quota.scopedWeekly;
    if (scoped && typeof scoped === 'object') {
      for (const [family, b] of Object.entries(scoped)) {
        if (b?.resetAt != null) out[`scoped:${family}`] = b.resetAt;
      }
    }
    return out;
  }

  /** The first configured route whose globs match `model`, or null. */
  _routeForModel(model) {
    if (!model || !this.routes?.length) return null;
    return this.routes.find(r => r.match.some(g => modelGlobMatches(g, model))) || null;
  }

  /** The weekly quota bucket that governs `model` — a matching route's `bucket`
   * override wins, otherwise the model family's default bucket. */
  _weeklyBucketFor(model) {
    const route = this._routeForModel(model);
    return route?.bucket || weeklyBucketForModel(model);
  }

  /** Whether `account` may serve `model`. A matching route with an `accounts`
   * list is exclusive (only listed accounts, by name or index). With no matching
   * route — or a route that lists no accounts — it falls back to the per-account
   * `models` ownership claim (deprecated — use `routes` instead). */
  _routeAllows(account, model) {
    const route = this._routeForModel(model);
    if (route && route.accounts.length) {
      return route.accounts.includes(account.name) || route.accounts.includes(String(account.index));
    }
    return this._accountOwnsModel(account, model);
  }

  /** @deprecated Use `routes` with an `accounts` list instead.
   *  Returns true if no account claims model ownership, or this account does. */
  _accountOwnsModel(account, model) {
    for (const a of this.accounts) {
      if (a.models && a.models.some(m => modelMatches(m, model))) {
        // Some other account owns this model — this account must own it too.
        return !!(account.models && account.models.some(m => modelMatches(m, model)));
      }
    }
    return true; // no one claims ownership → any account is fine
  }

  /**
   * The routing table for display: every configured route plus an ephemeral,
   * auto-created route for each model family that some account meters with its
   * own weekly bucket but no configured route already covers. Auto-created routes
   * carry `autocreated: true` and are never persisted — they simply surface the
   * per-model quota the server already respects. Each route lists the accounts it
   * can use with a live eligibility flag, plus `target`: the one account it would
   * pick right now. Everything here is derived for display and thrown away — the
   * entries are fresh objects, never the stored (persisted) route definitions.
   */
  getRoutes() {
    const out = this.routes.map(r => ({
      name: r.name, match: r.match, bucket: r.bucket, color: r.color || null, autocreated: false,
      provider: DEFAULT_PROVIDER,
      pinned: this._pinnedName(r.name),
      accounts: this._routeAccountsView(r, DEFAULT_PROVIDER),
      target: this._routeTarget(sampleModelFor(r), DEFAULT_PROVIDER),
    }));

    const detected = [];
    if (this.accounts.some(a => a.quota.unified7dFable != null)) {
      detected.push({ name: 'fable', match: ['*fable*'], sample: 'claude-fable-5' });
    }
    if (this.accounts.some(a => a.quota.unified7dSonnet != null)) {
      detected.push({ name: 'sonnet', match: ['*sonnet*'], sample: 'claude-sonnet-4-6' });
    }
    for (const d of detected) {
      if (this._routeForModel(d.sample)) continue; // already covered by a configured route
      out.push({
        name: d.name, match: d.match, bucket: null, color: null, autocreated: true,
        provider: DEFAULT_PROVIDER,
        pinned: this._pinnedName(d.name),
        accounts: this._routeAccountsView({ accounts: [], match: d.match }, DEFAULT_PROVIDER),
        target: this._routeTarget(d.sample, DEFAULT_PROVIDER),
      });
    }
    return out;
  }

  /** The name of the account a request for `model` would land on right now, or
   * null when nothing can serve it (every candidate disabled, spent or excluded). */
  _routeTarget(model, provider = DEFAULT_PROVIDER) {
    const idx = this.previewRouteIndex(model, provider);
    return idx == null ? null : (this.accounts[idx]?.name ?? null);
  }

  /** The name of the account this route is manually pinned to, or null. */
  _pinnedName(routeName) {
    const idx = this.routePins.get(routeName);
    return idx == null ? null : (this.accounts[idx]?.name ?? null);
  }

  /** Accounts a configured route can use (all accounts when it lists none), each
   * with a live eligibility flag for a representative model of the route. */
  _routeAccountsView(route, provider = DEFAULT_PROVIDER) {
    const sample = sampleModelFor(route);
    const excluded = this._excludeOtherProviders(null, provider);
    const inRoute = a => !route.accounts.length
      || route.accounts.includes(a.name) || route.accounts.includes(String(a.index));
    return this.accounts.filter(a => inRoute(a) && !excluded?.has(a.index))
      .map(a => ({ name: a.name, eligible: this._isAvailable(a, sample) }));
  }

  /** A representative model id for a route name (configured or auto fable/sonnet),
   * used to test route-allowance when pinning. Null for an unknown route. */
  _routeSample(routeName) {
    const r = this.routes.find(x => x.name === routeName);
    if (r) return r.match[0]?.replace(/\*/g, '') || 'model';
    if (routeName === 'fable') return 'claude-fable-5';
    if (routeName === 'sonnet') return 'claude-sonnet-4-6';
    return null;
  }

  /**
   * Manually pin a route to an account (ephemeral runtime override). Rejects an
   * account the route's exclusivity/ownership rules disallow. Pinning an account
   * that is merely near-quota/throttled is allowed — it acts as a preference and
   * routing falls back to best-available until the pinned account is eligible.
   * Returns { ok, reason? }.
   */
  setRoutePin(routeName, accountIndex) {
    const account = this.accounts[accountIndex];
    if (!account) return { ok: false, reason: 'no such account' };
    const sample = this._routeSample(routeName);
    if (sample && !this._routeAllows(account, sample)) {
      return { ok: false, reason: `route "${routeName}" does not allow "${account.name}"` };
    }
    this.routePins.set(routeName, accountIndex);
    return { ok: true };
  }

  clearRoutePin(routeName) { this.routePins.delete(routeName); }

  /** The account a route is pinned to, or null. */
  getRoutePin(routeName) {
    const idx = this.routePins.get(routeName);
    return idx == null ? null : (this.accounts[idx] || null);
  }

  /** The manually-pinned account governing `model`, if any: a configured route's
   * pin wins, else an auto fable/sonnet family pin (only when no configured route
   * covers the model). For an advisor request the executor's pin wins (it is the
   * bulk of the spend); the advisor model's pin applies only when nothing pins
   * the executor. Returns null when nothing is pinned for this model.
   * @param {string|null} model
   * @param {string|null} [advisorModel] */
  _pinnedAccountForModel(model, advisorModel = null) {
    return this._pinnedFor(model)
      || (advisorModel ? this._pinnedFor(advisorModel) : null);
  }

  _pinnedFor(model) {
    if (!model || !this.routePins.size) return null;
    const route = this._routeForModel(model);
    if (route) {
      const idx = this.routePins.get(route.name);
      return idx == null ? null : (this.accounts[idx] || null);
    }
    for (const name of ['fable', 'sonnet']) {
      if (this.routePins.has(name) && modelGlobMatches(`*${name}*`, model)) {
        return this.accounts[this.routePins.get(name)] || null;
      }
    }
    return null;
  }

  /**
   * Called by every path that writes a window's reading or reset. A window
   * leaves the restored-unreadable set once a reading has replaced the lost
   * one or its reset is gone, so a reset stated later with no reading, before
   * any sweep, does not end it again.
   *
   * @param {Record<string, any>} account
   */
  _settleUnreadableWindows(account) {
    const q = account.quota;
    const unreadable = unreadableWindows.get(account);
    for (const key of unreadable ?? []) if (q[key] != null || !q[`${key}Reset`]) unreadable?.delete(key);
  }

  /**
   * Clear any quota counters whose reset time has passed. Cheap and safe to
   * call frequently (e.g. from the TUI render loop) — once a counter is cleared
   * it stays null until the next upstream response repopulates it, so the
   * "reset" log fires at most once per window.
   *
   * `sessionWindowStated` is deliberately not touched here: it records whether
   * the subscription meters a session window at all, which an expired window
   * says nothing about (see noteSessionWindow). It is read, though: on a plan
   * that meters none, a session reading with no reset is cleared, and one that
   * runs out is a session reset only if it was gating the account.
   * @returns {{changed: boolean, session: boolean}} what was cleared.
   */
  _clearExpiredQuotas(account) {
    const q = account.quota;
    const now = Date.now();
    let changed = false;
    let session = false;
    const noSessionWindow = q.sessionWindowStated === false;
    const unreadable = unreadableWindows.get(account);
    /** @param {string} key */
    const held = key => q[key] != null || !!unreadable?.has(key);

    // Clear expired unified quotas
    if (held('unified5h') && q.unified5hReset && now >= q.unified5hReset) {
      console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" session quota reset`);
      // Recorded on the account, not just returned. _clearExpiredQuotas is
      // reached from two directions — refreshExpiredQuotas on the request path,
      // which runs the session-reset switch rule, and _isNearQuota via
      // unavailableReason, which getStatus calls for every account on every
      // read. Whichever noticed first used to consume the event, so with a
      // dashboard polling every 5s the rule almost never ran (#275). The flag
      // outlives the observation: only refreshExpiredQuotas clears it, and with
      // the feature on only when a request drives that call.
      // On a plan that meters no session window the reading that ran out was
      // left from before the change, and no fresh five-hour allowance follows
      // it. It is still a reset when that reading was gating the account (at
      // its threshold or its `maxUsage` cap): the expiry returns the account
      // to rotation just as a reset does, and the switch rule is what moves
      // traffic onto a weekly window that lapses sooner. Below both, the
      // account was in rotation all along and nothing changed for the rule.
      if (!noSessionWindow || this._sessionReadingGates(account)) {
        account.sessionResetPending = true;
        session = true;
      }
      q.unified5h = null;
      q.unified5hReset = null;
      q.unified5hSeenAt = null;
      // `rejected` describes the shared buckets and this is one of them: a
      // 5-hour rejection must not outlive the 5-hour window it was about.
      endStatusWindow(q, '5h');
      changed = true;
    } else if (noSessionWindow && q.unified5h != null && !q.unified5hReset) {
      // A session reading with no reset on a plan that meters no session
      // window. An idle metered account reads 0% with no reset (no window
      // running), and a response after the 5-hour limit is lifted records the
      // fact but leaves the reading (see noteSessionWindow). With no reset it
      // would never expire, and with the probe off nothing else clears it, so
      // a Session row would read 0% for good; a spent one would gate the
      // account with nothing ever to release it. So it goes. A reading with a
      // reset still to come is left to that reset: one response is weaker
      // evidence than the probe.
      q.unified5h = null;
      q.unified5hSeenAt = null;
      changed = true;
    }
    if (held('unified7d') && q.unified7dReset && now >= q.unified7dReset) {
      console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" weekly quota reset`);
      q.unified7d = null;
      q.unified7dReset = null;
      q.unified7dSeenAt = null;
      endStatusWindow(q, '7d');
      changed = true;
    }
    if (held('unified7dSonnet') && q.unified7dSonnetReset && now >= q.unified7dSonnetReset) {
      q.unified7dSonnet = null;
      q.unified7dSonnetReset = null;
      q.unified7dSonnetSeenAt = null;
      changed = true;
    }
    if (held('unified7dFable') && q.unified7dFableReset && now >= q.unified7dFableReset) {
      q.unified7dFable = null;
      q.unified7dFableReset = null;
      q.unified7dFableSeenAt = null;
      changed = true;
    }
    this._settleUnreadableWindows(account);

    // A family bucket is refreshed ONLY by upstream evidence for that family:
    // the `7d_oi` headers ride on Fable responses (they are absent from every
    // other model's response), and the Sonnet bucket comes from the usage
    // endpoint — an opt-in probe that is off by default. So once such a bucket
    // reads spent, selection stops sending that family to the account, which is
    // also the only thing that could have corrected the reading: it seals itself
    // in until its cached reset passes, up to a week of lockout on an account
    // whose real family quota reset long ago (issue #167).
    //
    // A spent family reading is therefore trusted only while it is fresh. Past
    // the staleness floor it is cleared, the family falls back to the shared
    // weekly bucket, and the next request of that family re-establishes the
    // truth from real headers — a 429 re-arms the gate with a fresh reading and
    // a fresh timestamp, so a genuinely spent bucket costs one rejected request
    // per account per window and no more. A reading with headroom is left alone:
    // it gates nothing, so it cannot seal anything in.
    for (const { key, label } of FAMILY_WEEKLY_BUCKETS) {
      if (q[key] == null || q[key] < this.thresholdFor(key, account)) continue;
      const seenField = `${key}SeenAt`;
      // Unknown age (restored from an older state file, or set by a path that
      // predates the stamp): start the clock now rather than clearing at once,
      // so a reading is never discarded before it has had a window to prove out.
      if (!q[seenField]) { q[seenField] = now; continue; }
      if (now < q[seenField] + this.familyStaleMs) continue;
      // A reading at the operator's cap is different: the cap is a decision,
      // not an estimate a fresh request could correct, and usage cannot fall
      // before the window resets. Revalidating it would send a request past the
      // cap every staleness period, so it holds until its reset clears it above
      // — or, with no reset known, for one weekly window after it was seen.
      const cap = this.capFor(key, account);
      if (cap != null && q[key] >= cap
        && (q[`${key}Reset`] || now < q[seenField] + CAPPED_FAMILY_HOLD_MS)) continue;
      console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" ${label} weekly reading is stale — revalidating on the next ${label} request`);
      q[key] = null;
      q[`${key}Reset`] = null;
      q[seenField] = null;
      changed = true;
    }

    // Learned scoped buckets expire with their own window like the dedicated
    // ones do: they are replaced wholesale by the next probe, but with the probe
    // off a spent reading would otherwise gate its family until the next manual
    // probe, however long ago its reset passed.
    if (q.scopedWeekly && typeof q.scopedWeekly === 'object') {
      for (const [family, b] of Object.entries(q.scopedWeekly)) {
        if (b?.resetAt && now >= b.resetAt) { delete q.scopedWeekly[family]; changed = true; }
      }
    }

    // The upstream `unified-status` is a snapshot of the last response, and
    // nothing revalidates it while the account is idle — it is cleared with the
    // weekly bucket above, but that window can be a week out. Acting on a
    // `rejected` that old would bar an account whose quota reset hours ago, so
    // the signal expires on its own and the local buckets decide from there.
    // A verdict that named its own reset lapses there too: a TeamClaude
    // upstream's all-exhausted 429 states one, and no window reading backs it
    // for the sweeps above to expire.
    if (q.unifiedStatus != null) {
      if (!q.unifiedStatusSeenAt) q.unifiedStatusSeenAt = now;
      else if (now >= q.unifiedStatusSeenAt + this.statusStaleMs
        || (q.unifiedStatusUntil != null && now >= q.unifiedStatusUntil)) {
        q.unifiedStatus = null;
        q.unifiedStatusSeenAt = null;
        q.unifiedStatusUntil = null;
        q.unifiedStatusWindows = null;
        changed = true;
      }
    }

    // Clear expired standard quotas
    if (q.resetsAt && now >= new Date(q.resetsAt).getTime()) {
      q.tokensRemaining = null;
      q.tokensLimit = null;
      q.requestsRemaining = null;
      q.requestsLimit = null;
      q.resetsAt = null;
      changed = true;
    }

    return { changed, session };
  }

  /**
   * Clear expired quotas across all accounts. Called from the display loop and
   * the request path so a window expiry (e.g. the 5-hour session quota) resets
   * the view instantly rather than waiting for the next request.
   *
   * When an account's session quota resets, it may have become the better
   * choice — switch to it if its deadline (its weekly reset, or its end time
   * when that comes first; see _deadline) is sooner than the current account's
   * (and it still has weekly quota), so we spend the quota closest to expiring
   * first.
   */
  /**
   * Clear windows whose reset has passed, WITHOUT the session-reset switch.
   *
   * For read paths. refreshExpiredQuotas() also runs _switchOnSessionReset,
   * which moves currentIndex — so calling that from getStatus would let a GET
   * on /teamclaude/status rotate the fleet as a side effect of being read, and
   * a polling dashboard would quietly drive routing.
   */
  sweepExpiredQuotas() {
    for (const account of this.accounts) this._clearExpiredQuotas(account);
  }

  refreshExpiredQuotas(model = null, exclude = null, advisorModel = null) {
    let changed = false;
    // Gated here rather than at the switch call, because the pending flag is read
    // against it too: with the feature off every reset is consumed on sight.
    const scope = this.expiryRouting.enabled ? exclude : null;
    // Selection admits an advisor request on BOTH its models, so the switch is
    // drawn on both too. Never more strictly than the pass that decides the
    // request, though: where no reachable account can serve the advisor model,
    // selection routes on the main model alone and the event is spent on that
    // basis. Ordered so that this scan reads no account with the knob off or
    // with no advisor model in hand: reading one clears its expired windows.
    const adv = (scope != null && advisorModel
      && this.accounts.some(a => !scope.has(a.index) && this._isAvailable(a, model, advisorModel)))
      ? advisorModel : null;
    // THE EXCLUSION SET IS WHAT MARKS A CALL AS A REQUEST'S: the request path
    // hands one on every call, empty included, and the TUI loop, getQuotaSummary
    // and selectActiveAccount hand none. The tests below are the switch's own.
    const canRouteTo = account => account != null
      && !scope.has(account.index) && this._isAvailable(account, model, adv);
    // The cursor's account is one end of every comparison the switch makes, so a
    // request that cannot be sent there settles nothing and leaves the event too.
    const spends = !this.expiryRouting.enabled
      || (scope != null && canRouteTo(this.accounts[this.currentIndex]));
    // The knob-off scope above drops the provider partition the walk already
    // applied to its exclusion set. Inside a walk the partition still holds: a
    // request spends only the events its own provider can act on, and the other
    // provider's stay pending for its own next request. A poll or a direct caller
    // has no walk, and spends every provider's events on sight as it always has;
    // the switch then weighs each provider's against the account that provider's
    // traffic is on - its own cursor or, where it has none, the shared cursor's
    // account when that can serve it - and leaves a provider with none to its
    // walk (see _switchOnSessionReset).
    const partition = !this.expiryRouting?.enabled && this._selectingProvider != null
      ? this._excludeOtherProviders(null, this._selectingProvider)
      : null;
    const sessionReset = [];
    for (const account of this.accounts) {
      const r = this._clearExpiredQuotas(account);
      if (r.changed) changed = true;
      // Clearing windows is a poll's whole job. Spending the event is not.
      if (!spends) continue;
      // The reset belongs to the first request that can act on it, so consuming
      // the flag for one that cannot leaves the next nothing to act on. Read
      // after _clearExpiredQuotas, since before it every account refuses.
      if (scope != null && !canRouteTo(account)) continue;
      if (partition?.has(account.index)) continue;
      // The flag, not r.session: a status read may have cleared the window
      // seconds earlier, and the rule still has to run. Cleared here rather
      // than where the window is, so that a read cannot swallow the event.
      if (account.sessionResetPending) {
        account.sessionResetPending = false;
        sessionReset.push(account);
      }
    }
    // Neither model reaches the switch unless the feature is on. Handed none,
    // the switch runs the same `_isAvailable(acc)` the knob-off path runs; a
    // model-scoped filter there is a live routing change on the path that
    // promises none.
    if (sessionReset.length && this.switchOnSessionReset) {
      this._switchOnSessionReset(sessionReset, this.expiryRouting.enabled ? model : null, scope ?? partition, adv);
    }
    return changed;
  }

  /**
   * Given accounts whose session quota just reset, switch to the one whose
   * deadline is soonest (its weekly reset, or its end time when that comes
   * first; see _deadline) — but only if that is sooner than the current
   * account's deadline and the account still has weekly quota to spend.
   *
   * `incumbent` is set only by the provider split below, on a poll or with the
   * cursor on a manual choice: the account another provider's traffic starts
   * from - the account its cursor rests on or, on a poll, the shared cursor's
   * account (where the shared provider's run left it, or failing that where it
   * rested before) when it has no cursor of its own - which that provider's
   * candidates are weighed against; the switch then moves that provider's
   * cursor, not the shared one. The split hands no model, advisor model or
   * exclusion set with it. `heldRun` is the split's first run: the shared
   * cursor's own provider's candidates, with the caller's arguments.
   * @param {any[]} candidates
   * @param {*} [model]
   * @param {*} [exclude]
   * @param {*} [advisorModel]
   * @param {*} [incumbent]
   * @param {boolean} [heldRun]
   */
  _switchOnSessionReset(candidates, model = null, exclude = null, advisorModel = null, incumbent = null, heldRun = false) {
    // Drain mode re-ranks on every request (_selectDrainMode), and an account
    // whose 5-hour window just reset is one that walk already sees. This rule
    // compares raw resets rather than drain's hour buckets, so running it too
    // would make moves drain's no-flap rule exists to refuse.
    if (this.distributionMode === 'drain') return;
    const current = incumbent ?? this.accounts[this.currentIndex];
    // With expiry routing off (the default), a poll - the TUI repaint, GET
    // /teamclaude/quota, get_quota, startup - spends every provider's resets at
    // once (with it on, a poll spends none: see refreshExpiredQuotas), and the
    // shared cursor is one provider's: the provider of the account it rests on.
    // That provider's run goes first, so every other provider is weighed after
    // the shared cursor has moved as far as this poll moves it. Another
    // provider's reset moves that provider's own cursor - the one its next walk
    // borrows - and never the shared one. Each such provider is weighed against
    // its OWN incumbent: the account its cursor rests on or, with no cursor of
    // its own (none yet, or one left on another provider's account), the shared
    // cursor's account when that can serve it - a shared API key, where that
    // provider's next walk starts - and failing that the account the shared
    // cursor rested on before this poll, when that can serve it, which a
    // request of that provider arriving first would have weighed it against.
    // That fallback is not taken while selectActiveAccount runs: there the
    // shared cursor has not been placed yet (it is the constructor's index 0,
    // which no traffic rests on), and the start is picked after the poll. Its
    // reset, priority and rank are what a candidate has to beat, never an
    // account of a different fleet. Weighed in one field with the shared
    // cursor's account, a Codex account resetting in two days took the shared
    // cursor from a Claude account resetting in five, and the Codex cursor with
    // it, off a Codex account resetting in one. A provider with none of these
    // has no incumbent to compare against and is left to its walk, as an
    // unknown reset below leaves the current account alone: that walk starts
    // from an account it cannot be sent to, and picks on merit.
    // A request's walk is not split, except under a manual choice (below): it
    // weighs its candidates against the slot it walks from. That slot can be
    // another provider's account (any walk of a provider with no cursor of its
    // own), and the candidates can include an API key that reads as another
    // provider's, so on a request a Codex reset can still be weighed against a
    // Claude account.
    // A manual choice outranks the automatic rankings for its own provider's
    // traffic (docs/usage.md), and moving onto a sooner-resetting account is one
    // of them - the line _preemptedBy draws for priority; like it, this one
    // leaves availability to the request walk, which moves off a choice that can
    // no longer serve. So with the cursor on the choice, the switch takes no
    // candidate of the choice's provider and never moves the shared cursor, on
    // a request as on a poll; another provider's candidates are split off as
    // above, and fall back to the shared cursor's account on a poll only (a
    // request that brings such a provider's reset with no cursor for it spends
    // the reset unacted on). Without that it moved the cursor off the
    // operator's pick, and _setCurrent dropped the choice with it: on a
    // request, and with expiry routing off on every poll too.
    // Handed no model, advisor model or exclusion set: that cursor serves
    // every request of its provider behind this one, so moving it is a
    // decision for the whole cursor, never narrowed by one request's model or
    // attempt: a model-agnostic view, the shared weekly window and no route,
    // as the switch takes with expiry routing off. A request can get here - a
    // shared API key tagged for Codex passes a Claude request's partition and
    // brings its reset along - and that request's model would draw the Codex
    // band over the accounts a Claude route admits. (Its exclusion set changes
    // nothing: the candidates it brings were already filtered by its exclusion
    // set and model.)
    const manual = !incumbent && this._isManualChoice(current);
    const poll = this._selectingProvider == null;
    if (!incumbent && !heldRun && current && (manual || poll)) {
      const held = providerOf(current);
      if (!manual) this._switchOnSessionReset(candidates.filter(acc => providerOf(acc) === held), model, exclude, advisorModel, null, true);
      const shared = this.accounts[this.currentIndex];
      for (const provider of new Set(candidates.map(providerOf))) {
        if (provider === held) continue;
        let own = this.accounts[this.providerCursors.get(provider) ?? -1];
        if (!own || providerOf(own) !== provider) {
          own = !poll || this._startingUp ? null
            : canServeProvider(shared, provider) ? shared : canServeProvider(current, provider) ? current : null;
        }
        if (!own) continue;
        this._switchOnSessionReset(candidates.filter(acc => providerOf(acc) === provider), null, null, null, own);
      }
      return;
    }
    // Need a known deadline on the current account to compare against; if it
    // is unknown we are still probing it, so leave it alone. Read through the
    // ranking so the account is compared on the window that governs THIS
    // request (with the knob off, the shared weekly), or on its end time when
    // that comes first.
    const currentReset = current && this._rankingReset(current, model);
    if (!current || currentReset == null) return;

    // Only accounts whose deadline is sooner than the current one's are
    // candidates: the "and weekly expires sooner" (or "it ends sooner") half of
    // what this function is for. Kept separate from the ranking, so the ranking
    // can change without moving the trigger.
    const eligible = [];
    for (const acc of candidates) {
      if (acc.index === current.index) continue;
      // An account this request cannot be sent to decides nothing about where it
      // goes. Kept here as well as in refreshExpiredQuotas, so a caller that does
      // not filter first gets the same answer.
      if (exclude?.has(acc.index)) continue;
      // Scoped to the models this switch is handed: the caller drops the advisor
      // model when no reachable account serves it, so the switch is never
      // stricter than the pass that decides the request. An account whose Fable
      // weekly is spent is fully usable for Opus, and a switch that ignores
      // either model installs one the request's own picker refuses. With the
      // feature off this line alone keeps an account whose weekly is spent out.
      if (!this._isAvailable(acc, model, advisorModel)) continue; // enough session & weekly quota left
      // Don't demote to a lower-priority (higher value) account on a reset.
      if ((acc.priority || 0) > (current.priority || 0)) continue;
      const deadline = this._rankingReset(acc, model);
      if (deadline == null) continue; // need a known deadline to compare
      if (deadline < currentReset) eligible.push(acc);
    }
    if (!eligible.length) return;

    // One clock for every account compared, the incumbent included, as in
    // _pickLeastLoaded.
    const now = Date.now();
    const field = eligible.concat(current);
    const ranks = this._rankedPressures(field, model, now);
    const rankOf = new Map(field.map((a, i) => [a.index, ranks[i]]));

    let best = null;
    for (const acc of eligible) {
      if (!best) { best = acc; continue; }
      const mine = rankOf.get(acc.index);
      const theirs = rankOf.get(best.index);
      // Highest pressure, then soonest reset — the same order the pick uses,
      // through the same function, so the two cannot disagree about which of two
      // accounts is worth more.
      if (mine < theirs
        || (mine === theirs && this._rankedReset(acc, model, now) < this._rankedReset(best, model, now))) best = acc;
    }

    // TWO guards, different properties, neither implying the other, and NOT
    // drawn over the same fleet. The rank comparison weighs `best` against the
    // account the cursor is on, both of which THIS REQUEST reached, so it is
    // measured on what this request can be sent to - except in another
    // provider's run (`incumbent`), where both ends are that provider's cursor
    // fleet, compared with no model: `best` is still one this request could
    // reach (the caller passes only those), the cursor's account need not be.
    // And it says this switch leaves no strictly better account behind, which
    // membership does not claim once a lower tier passes through unbanded.
    // Band membership says the account is worth spending at all, and the only
    // thing the answer does here is move the CURSOR, which serves every
    // request behind this one. So it is
    // drawn over the fleet that cursor serves: the request's provider partition,
    // narrowed by the model filter _bandedCandidates already applies, and never
    // by the accounts this one attempt has tried. An account a 429 pushed this
    // request off holds whatever band it holds for everybody else.
    // Both models, because that filter is per-account and reads the
    // already-degraded argument: the band re-evaluates no degradation, so the
    // advisor term narrows the set and re-imposes nothing the caller dropped.
    // The provider comes from the walk in progress, as it does in _cursorKey; a
    // direct caller has none and means the default fleet. Kept inside the `&&`
    // rather than hoisted, so the knob-off path evaluates none of it.
    // Another provider's cursor serves that provider's fleet, so its band is
    // drawn over that partition, its incumbent's. An incumbent that is the
    // shared cursor's API key, a fallback only a poll takes, reads as Claude's:
    // the band is then Claude's, a Codex `best` is not in it, and the run
    // returns. With expiry routing on a poll spends no reset, so only a direct
    // caller reaches the band with one.
    if (this.expiryRouting.enabled && !this._bandedCandidates(
      this._excludeOtherProviders(null, incumbent ? providerOf(incumbent) : (this._selectingProvider || DEFAULT_PROVIDER)),
      model, advisorModel).includes(best)) return;
    // Strictly worse than what we are on: stay. Equal keeps the reset tiebreak
    // that got us here, and with expiry routing off every rank is absent and
    // equal, so this cannot fire at all.
    if (rankOf.get(best.index) > rankOf.get(current.index)) return;
    // Say which clock decided it, as eligibility() does: an account taken for
    // its end time is not explained by a weekly reset that comes later.
    const why = this._rankingReset(best, model) === best.endsAt ? 'it ends sooner' : 'weekly expires sooner';
    // Another provider's account, on a poll or while the cursor holds a manual
    // choice: move only that provider's cursor, so its next walk starts there.
    if (incumbent) {
      this.providerCursors.set(providerOf(best), best.index);
      this._beginRamp(best);
      console.log(`[TeamClaude] Account "${best.name}" session quota reset and ${why} — its provider's traffic switches to it`);
      return;
    }
    // Aiming, like every other cursor move: the reading was taken before this
    // function ran and is left where it is, so a request pushed off here and
    // failed back onto the same account still finds the roll waiting.
    this._setCurrent(best);
    this._beginRamp(best);
    console.log(`[TeamClaude] Account "${best.name}" session quota reset and ${why} — switching to it`);
    this._logRotation('switch', best, `Switched from "${current.name}": this account's 5-hour window reset and ${why}`, 'session_reset');
  }

  /**
   * The quota bucket whose switch threshold this account is over:
   * 'unified5h', the governing weekly bucket's name ('unified7d' or a
   * family bucket), a backend window's ('backendWeekly' and the like, see
   * backendWindowsOver), 'tokens' or 'requests' — or null when every bucket
   * is under. Log sites print this bucket beside its own number, so the
   * number shown is the number that fired, never a different bucket's.
   * @param {Record<string, any>} account
   * @param {string|null} [model]
   * @returns {string|null}
   */
  _nearQuotaBucket(account, model = null) {
    const q = account.quota;
    this._clearExpiredQuotas(account);

    // Shared 5-hour bucket gates every request regardless of model.
    if (q.unified5h != null && q.unified5h >= this.thresholdFor('unified5h', account)) return 'unified5h';

    // The HIGHER of the weekly bucket that GOVERNS this model and the shared
    // weekly one. Fable and Sonnet meter their own quota, so a spent Fable
    // bucket still bars only Fable and never an Opus or Sonnet request. But
    // family spend also meters into the shared bucket, so an account over its
    // overall cap is barred from the families too, which is what stops it
    // ratcheting further past that cap. When the family bucket isn't reported
    // (e.g. the plan doesn't expose it) the shared one answers alone.
    const weeklyVal = this._governingWeekly(account, model);
    if (weeklyVal != null && weeklyVal >= this.thresholdFor(this._weeklyBucketFor(model), account)) {
      return this._weeklyBucketFor(model);
    }

    // A third-party backend's own plan windows, where its probe publishes them.
    const backend = backendWindowsOver(q, key => this.thresholdFor(key, account))[0];
    if (backend) return backend.bucket;

    // Standard quotas (API key accounts)
    if (q.tokensLimit != null && q.tokensRemaining != null) {
      const used = 1 - (q.tokensRemaining / q.tokensLimit);
      if (used >= this.thresholdFor('tokens', account)) return 'tokens';
    }

    if (q.requestsLimit != null && q.requestsRemaining != null) {
      const used = 1 - (q.requestsRemaining / q.requestsLimit);
      if (used >= this.thresholdFor('requests', account)) return 'requests';
    }

    return null;
  }

  /** @param {Record<string, any>} account
   * @param {string|null} [model]
   * @returns {boolean} */
  _isNearQuota(account, model = null) {
    return this._nearQuotaBucket(account, model) != null;
  }

  /**
   * The readings that hold `account` out of rotation for `model`, when the
   * switch threshold on a WEEKLY reading is what holds it. Null when it is
   * serving, when something other than the threshold bars it (disabled, a cap,
   * an error: whatever unavailableReason reports ahead of `quota`), or when
   * only its 5-hour, token or request reading is over. A rate-limit hold is the
   * exception: the proxy usually learns of upstream's 5-hour wall from the 429
   * that arms one, and a reset lifts the hold too (the redeemer clears it), so
   * the readings behind the hold decide whether the account stays out.
   *
   * For the reset redeemer (#685): selection stops using an account at its
   * threshold, so a busy fleet parks every account just short of upstream's own
   * limit, and upstream never reports the wall the redeemer was waiting for.
   * This is the comparison _nearQuotaBucket makes — the family bucket and the
   * shared weekly, each against the threshold of the bucket that governs the
   * model — but it names every reading that is over rather than the first,
   * because a reset has to clear all of them to return the account to service.
   * A 5-hour reading that is over as well is listed last; a learned scoped
   * bucket is listed as `scopedWeekly`.
   *
   * @param {Record<string, any>} account
   * @param {string|null} [model]
   * @returns {string[]|null}
   */
  weeklyParkedBuckets(account, model = null) {
    const reason = this.unavailableReason(account, model);
    if (reason !== 'quota' && !(reason === 'throttled' && this._isNearQuota(account, model))) return null;
    const q = account.quota;
    const key = this._weeklyBucketFor(model);
    const threshold = this.thresholdFor(key, account);
    const over = (/** @type {unknown} */ v) => typeof v === 'number' && v >= threshold;
    /** @type {string[]} */
    const buckets = [];
    if (over(q.unified7d)) buckets.push('unified7d');
    // As in _governingWeekly: a dedicated family bucket gates beside the shared
    // weekly; without one, a learned scoped bucket for the family does.
    if (key !== 'unified7d') { if (over(q[key])) buckets.push(key); }
    else if (over(this._scopedWeekly(account, model)?.utilization)) buckets.push('scopedWeekly');
    if (!buckets.length) return null;
    if (q.unified5h != null && q.unified5h >= this.thresholdFor('unified5h', account)) buckets.push('unified5h');
    return buckets;
  }

  /**
   * One bucket's utilization as a rounded percent, or null when unknown —
   * the number a log line names next to the bucket _isNearQuota returned.
   * The weekly case re-reads the governing value (the tighter of a family
   * bucket and the shared weekly), so a family-capped account prints the
   * family number, not the shared one.
   * @param {Record<string, any>} account
   * @param {string} bucket
   * @param {string|null} [model]
   * @returns {number|null}
   */
  _bucketPct(account, bucket, model = null) {
    const q = account.quota;
    if (bucket === 'unified5h') return q.unified5h == null ? null : Math.round(q.unified5h * 100);
    if (bucket === 'tokens' && q.tokensLimit != null && q.tokensRemaining != null) {
      return Math.round((1 - q.tokensRemaining / q.tokensLimit) * 100);
    }
    if (bucket === 'requests' && q.requestsLimit != null && q.requestsRemaining != null) {
      return Math.round((1 - q.requestsRemaining / q.requestsLimit) * 100);
    }
    const backend = backendWindowFor(q, bucket);
    if (backend) return Math.round(backend.utilization * 100);
    const weekly = this._governingWeekly(account, model);
    return weekly == null ? null : Math.round(weekly * 100);
  }

  /** Tightest known utilization for a new conversation.
   * @param {Record<string, any>} account @param {string|null} model @param {number} now */
  _placementUsage(account, model, now) {
    const q = account.quota;
    const slug = model && q.codexModelLimits?.[safeLine(model, 64).toLowerCase()];
    const bucket = slug && q.codexModelBuckets?.[slug];
    const used = bucket && (bucket.resetAt == null || bucket.resetAt > now) ? bucket.utilization : 0;
    return Math.max(this._maxUtilization(account, model), q.backend?.utilization ?? 0, used ?? 0);
  }

  /**
   * Pick the best available account by selection order, WITHOUT mutating state:
   *   1. lowest `priority` value (operator-controlled; default 0, lower = preferred)
   *   2. then the account with no known weekly limit — using it lets us
   *      discover its quota
   *   3. then the account with the most expiring quota (headroom per second
   *      until its window resets), when expiry routing is on
   *   4. then the account whose weekly limit expires soonest: that quota is
   *      closest to refreshing, so spending it first preserves accounts whose
   *      weekly window resets further out.
   * With expiry routing off, step 3 is absent for every account and this reduces
   * to the weekly-reset heuristic. Returns the account or null if none are
   * available. Step 3 generalises step 4: at equal headroom soonest reset is
   * highest pressure, and the two part only where a timestamp alone would rank a
   * nearly-drained account resetting in an hour over one holding 20x the quota
   * that expires in ten.
   *
   * Drain mode replaces this order with _drainOrder's.
   * @param {Set<number>|null} [exclude]
   * @param {string|null} [model]
   * @param {string|null} [advisorModel]
   * @returns {Record<string, any>|null}
   */
  _pickBestAvailable(exclude = null, model = null, advisorModel = null) {
    // Drain mode replaces the order (see _drainOrder); every caller, the
    // startup pick and the failover hop included, then agrees with it.
    if (this.distributionMode === 'drain') return this._drainOrder(exclude, model, advisorModel)[0] ?? null;
    /** @type {Record<string, any>|null} */
    let best = null;
    let bestUsed = Infinity;
    let bestPriority = Infinity;
    let bestPressure = Infinity;
    let bestReset = Infinity;

    const candidates = this.distributionMode === 'remaining'
      ? this._availableCandidates(exclude, model, advisorModel)
      : this._bandedCandidates(exclude, model, advisorModel);
    // One clock for every candidate, as in _pickLeastLoaded.
    const now = Date.now();
    const pressures = this._rankedPressures(candidates, model, now);
    candidates.forEach((account, i) => {
      const priority = account.priority || 0;
      const pressure = pressures[i];
      // Rank by the reset of the weekly window that governs THIS model (Fable and
      // Sonnet have their own, and a family can be metered by a learned scoped
      // bucket), so a Fable request spends the account whose Fable window
      // refreshes soonest while preserving accounts that reset later for
      // Opus/Sonnet. Unknown reset sorts first so we probe and fill it in.
      const weeklyReset = this._rankedReset(account, model, now);
      // With preferSoonestWeeklyReset on, the reset outranks pressure: spend
      // the window that expires first (earliest deadline first).
      const better = this.preferSoonestWeeklyReset
        ? (weeklyReset < bestReset || (weeklyReset === bestReset && pressure < bestPressure))
        : (pressure < bestPressure || (pressure === bestPressure && weeklyReset < bestReset));
      // Compare the tightest reported window, then use the usual reset order.
      const used = this.distributionMode === 'remaining'
        ? this._placementUsage(account, model, now) : 0;
      if (priority < bestPriority || (priority === bestPriority && (used < bestUsed || (used === bestUsed && better)))) {
        bestUsed = used;
        bestPriority = priority;
        bestPressure = pressure;
        bestReset = weeklyReset;
        best = account;
      }
    });
    return best;
  }

  /**
   * The lowest reading each unified window has across the accounts that could
   * serve this request right now, or null when `account` is the only one left.
   *
   * Read by server.js under `poolQuotaHeaders` to tell Claude Code the pool's
   * headroom instead of the serving account's. Null is the signal that
   * rotation cannot help any more, so the account's own readings stand. Each
   * window pairs a reading with that same account's reset, and a window no
   * candidate has read (or whose reset has passed) is left out.
   *
   * @param {Record<string, any>} account  the account that served the response
   * @param {*} [model]
   * @param {*} [advisorModel]
   * @param {string} [provider]
   * @returns {Record<'5h'|'7d'|'7d_oi', { utilization: number, resetAt: number }>|null}
   */
  poolQuotaReadings(account, model = null, advisorModel = null, provider = DEFAULT_PROVIDER) {
    const foreign = this._excludeOtherProviders(null, provider);
    const candidates = this.accounts.filter(a => !foreign?.has(a.index) && this._isAvailable(a, model, advisorModel));
    if (!candidates.some(a => a !== account)) return null;
    const now = Date.now();
    /** @type {Record<string, { utilization: number, resetAt: number }>} */
    const out = {};
    for (const [name, field, resetField] of /** @type {const} */ ([
      ['5h', 'unified5h', 'unified5hReset'],
      ['7d', 'unified7d', 'unified7dReset'],
      ['7d_oi', 'unified7dFable', 'unified7dFableReset'],
    ])) {
      for (const a of candidates) {
        const utilization = a.quota[field];
        const resetAt = a.quota[resetField];
        if (utilization == null || resetAt == null || resetAt <= now) continue;
        if (!out[name] || utilization < out[name].utilization) out[name] = { utilization, resetAt };
      }
    }
    return out;
  }

  /**
   * Select the active account up front (e.g. on daemon launch, once persisted
   * quota has been restored) so we start on the highest-priority / soonest-
   * resetting account instead of blindly on index 0. Mirrors rotation order.
   * Returns the chosen account, or the existing current one if none are
   * available (the server still starts; requests 429 until a window resets).
   */
  selectActiveAccount() {
    // Drop any restored windows that already expired. The shared cursor has
    // not been placed yet (it is the constructor's index 0, which no traffic
    // rests on), so the session-reset switch takes no account as another
    // provider's incumbent for it (see _switchOnSessionReset).
    this._startingUp = true;
    try {
      this.refreshExpiredQuotas();
    } finally {
      this._startingUp = false;
    }
    const best = this._pickBestAvailable();
    if (!best) return this.accounts[this.currentIndex] || null;
    this._setCurrent(best);
    this._beginRamp(best);
    best.probing = best.quota.unified7dReset == null;
    const wk = best.quota.unified7d != null
      ? `${(best.quota.unified7d * 100).toFixed(1)}% weekly used`
      : 'weekly quota unknown';
    const why = this.distributionMode === 'drain' ? ' — drain mode: soonest weekly reset first' : '';
    console.log(`[TeamClaude] Starting on account "${best.name}" (priority ${best.priority || 0}, ${wk})${why}`);
    return best;
  }

  // ── Drain mode ─────────────────────────────────────────────────────────────
  // `distributeSessions: "drain"`. Not to be confused with the session DRAIN
  // that follows turning distribution off (_drainingSessions and friends):
  // this is a selection order. Sessions are routed as under 'off', all of them
  // on the one account the cursor names; what changes is which account that is
  // and when it moves. The account spent is the one whose governing weekly
  // resets soonest, and it is used until it cannot serve, then the next.

  /**
   * The weekly reset `account` is ranked on for `model`, as an hour bucket:
   * the governing window's reset (Fable's own for a Fable request), floored to
   * the hour. -Infinity when no reset is known, so it ranks first, as
   * `_rankedReset` ranks it: using an account is how its window is learned.
   * @param {Record<string, any>} account
   * @param {string|null} model
   * @returns {number}
   */
  _drainResetHour(account, model) {
    const reset = this._governingWeeklyReset(account, model);
    return reset ? Math.floor(reset / DRAIN_RESET_BUCKET_MS) : -Infinity;
  }

  /**
   * Every account that can serve this request, in drain order:
   *   a. lowest `priority` value first
   *   b. then the governing weekly reset, soonest hour first (unknown first)
   *   c. then the most governing weekly remaining (lowest utilization; an
   *      unknown utilization first, as an unknown reset is)
   *   d. then array order
   * The 5-hour window is not a key: it is the availability gate, so an
   * account whose 5-hour window is used up is simply not in the list until it
   * resets. Expiry pressure is not consulted either, nor the expiry band.
   *
   * `unknownLast` ranks an unknown reset after the known ones in its tier
   * instead of before them. A pick that has to be made moves the
   * conversations anyway, so it may as well learn a window; a move nothing
   * forces would pay for the lesson with a second move (_drainChallenger).
   * @param {Set<number>|null} [exclude]
   * @param {string|null} [model]
   * @param {string|null} [advisorModel]
   * @param {{ unknownLast?: boolean }} [options]
   * @returns {Array<Record<string, any>>}
   */
  _drainOrder(exclude = null, model = null, advisorModel = null, { unknownLast = false } = {}) {
    const unknown = unknownLast ? Infinity : -Infinity;
    const ranked = this.accounts
      .filter(a => !exclude?.has(a.index) && this._isAvailable(a, model, advisorModel))
      .map(a => {
        const hour = this._drainResetHour(a, model);
        return {
          account: a,
          priority: a.priority || 0,
          hour: hour === -Infinity ? unknown : hour,
          used: this._governingWeekly(a, model) ?? -Infinity,
        };
      });
    // Spelled out rather than subtracted: -Infinity minus itself is NaN.
    const cmp = (/** @type {number} */ x, /** @type {number} */ y) => (x === y ? 0 : x < y ? -1 : 1);
    ranked.sort((x, y) => cmp(x.priority, y.priority) || cmp(x.hour, y.hour)
      || cmp(x.used, y.used) || cmp(x.account.index, y.account.index));
    return ranked.map(r => r.account);
  }

  /**
   * Where `incumbent`, which can still serve this request, should give way to,
   * and why; null when it holds. Only an account that may displace it is a
   * candidate: one in a better priority tier ('priority'), or one in the same
   * tier with a KNOWN weekly reset in a strictly earlier hour ('reset'). Among
   * those, the first in drain order with an unknown reset after the known ones,
   * so the best tier wins and, within it, the soonest known reset.
   *
   * Deliberately narrower than _drainOrder. The remaining-quota tie-break is
   * not a reason to move: two accounts resetting in the same hour would trade
   * places as each was used, and every move costs the conversations on it a
   * prompt-cache miss. Nor is an unknown reset: a weekly window that has just
   * lapsed reads as unknown until the account is used again, and its new reset
   * is the furthest out in the fleet, so moving there to find that out and
   * straight back again buys nothing. Both still decide a pick that has to be
   * made anyway (_drainOrder). The move goes to the account that justified it,
   * not to the head of the full order: that head can be an unknown reset or a
   * same-hour tie, a move the rule refuses, which one qualifying account
   * elsewhere would otherwise license.
   * @param {Record<string, any>} incumbent
   * @param {Set<number>|null} exclude
   * @param {string|null} model
   * @param {string|null} advisorModel
   * @returns {{ account: Record<string, any>, reason: 'priority'|'reset' }|null}
   */
  _drainChallenger(incumbent, exclude, model, advisorModel) {
    // Drain's ranking is one of the automatic ones a manual choice outranks
    // (_isManualChoice), as _preemptedBy's priority rule is.
    if (this._isManualChoice(incumbent)) return null;
    // The order first: its availability check clears a window whose reset has
    // passed, which a reset read before it would still name as the soonest.
    const order = this._drainOrder(exclude, model, advisorModel, { unknownLast: true });
    const priority = incumbent.priority || 0;
    const hour = this._drainResetHour(incumbent, model);
    for (const account of order) {
      if (account === incumbent) continue;
      const tier = account.priority || 0;
      if (tier < priority) return { account, reason: 'priority' };
      // Sorted by tier: nothing from here on is in a better or the same one.
      if (tier > priority) break;
      const h = this._drainResetHour(account, model);
      if (h !== -Infinity && h < hour) return { account, reason: 'reset' };
    }
    return null;
  }

  /**
   * The account this request's scope is resting on in drain mode, before any
   * re-rank. Most requests follow the shared cursor (`current`). Some rest
   * apart from it, each on a holder of its own, the way a family diversion
   * rests on its own route cursor (#276). A scope of its own always does:
   *   - a model with its own weekly bucket (Fable, Sonnet, a route's bucket)
   *     is ranked on that bucket's reset, and moving the shared cursor on
   *     that order would have the next shared-bucket request move it straight
   *     back;
   *   - a model configuration restricts to some accounts (a route's
   *     `accounts`, or the deprecated per-account `models` claim), and an
   *     advisor request whose advisor needs another family: the account the
   *     shared cursor names need not be one they can use.
   * Whether the current account can serve such a scope comes and goes as the
   * shared cursor moves and its account is gated, and a scope that followed
   * the cursor while it could would be dragged off a healthy holder and back
   * again. So it rests on its holder throughout, and never moves the cursor.
   * Any other request rests apart only while the current account cannot serve
   * it but still serves everything else (a weekly bucket upstream scopes to
   * its family).
   * A scope with no holder yet starts from the current account. Once it has
   * one, a holder that cannot serve leaves no incumbent, so its replacement is
   * a full drain-order pick: the conversations on the holder miss their
   * prompt cache wherever they go, which leaves the current account no better
   * claim on them than the account the order puts first, and falling back to
   * it would skip the remaining-quota tie-break.
   * @param {Record<string, any>|null} current
   * @param {Set<number>|null} exclude
   * @param {string|null} model
   * @param {string|null} advisorModel
   * @param {string} [provider]
   * @returns {{ incumbent: Record<string, any>|null, apart: boolean, key: string, held: Record<string, any>|null }}
   */
  _drainIncumbent(current, exclude, model, advisorModel, provider = this._selectingProvider || DEFAULT_PROVIDER) {
    const serves = (/** @type {Record<string, any>|null} */ a) => !!a && !exclude?.has(a.index)
      && this._isAvailable(a, model, advisorModel);
    const route = this._routeForModel(model);
    // Restricted as _routeAllows restricts: a route's accounts, failing that
    // the per-account `models` claim.
    const restricted = route?.accounts.length ? true
      : !!model && this.accounts.some(a => a.models?.some((/** @type {string} */ m) => modelMatches(m, model)));
    let key = this._cursorKey(model, advisorModel, provider);
    // An advisor that needs another family adds that family to the key.
    const advised = key !== this._cursorKey(model, null, provider);
    const scoped = this._weeklyBucketFor(model) !== 'unified7d' || restricted || advised;
    // _cursorKey files a model with no route under its weekly bucket, a slot
    // every unrestricted model on that bucket shares; a claimed model's holder
    // gets one of its own.
    if (restricted && !route) key += `\u0000${model}`;
    const general = !!current && !exclude?.has(current.index) && this._isAvailable(current, null);
    const apart = scoped || (general && !serves(current));
    if (!apart) return { incumbent: serves(current) ? current : null, apart, key, held: null };
    const idx = this._drainHolders.get(key);
    const held = idx != null ? (this.accounts[idx] ?? null) : null;
    if (held) return { incumbent: serves(held) ? held : null, apart, key, held };
    return { incumbent: serves(current) ? current : null, apart, key, held };
  }

  /**
   * Drain mode's selection: stay on the account this request's scope rests on
   * until something strictly better appears (a better priority tier, or a
   * known weekly reset in an earlier hour), and move to that account
   * (_drainChallenger); or until it cannot serve, and take the head of
   * _drainOrder. A move for the shared scope moves the cursor; a move
   * for a scope that rests apart (see _drainIncumbent) moves only its holder.
   * Each move is logged once, with its reason. Returns null when nothing can
   * serve, leaving the exhausted-fleet handling to the caller.
   * @param {Set<number>|null} exclude
   * @param {string|null} model
   * @param {string|null} advisorModel
   * @returns {Record<string, any>|null}
   */
  _selectDrainMode(exclude, model, advisorModel) {
    const current = this.accounts[this.currentIndex] ?? null;
    const { incumbent, apart, key, held } = this._drainIncumbent(current, exclude, model, advisorModel);
    const challenger = incumbent ? this._drainChallenger(incumbent, exclude, model, advisorModel) : null;
    if (incumbent && !challenger) {
      if (apart) this._drainHolders.set(key, incumbent.index);
      return incumbent;
    }
    const best = challenger?.account ?? this._pickBestAvailable(exclude, model, advisorModel);
    if (!best) return null;
    // What this request moved off, for the log. The shared slot can name
    // another provider's account (a first request for this provider borrows
    // it), which this request was never going to use, so it is not named.
    /** @type {Record<string, any>|null} */
    let from = incumbent ?? (apart ? held ?? current : current);
    if (from && !canServeProvider(from, this._selectingProvider || DEFAULT_PROVIDER)) from = null;
    if (apart) this._drainHolders.set(key, best.index);
    else this._setCurrent(best);
    // As _selectNext: a weekly still unknown is learned from the first reply.
    best.probing = best.quota.unified7dReset == null;
    if (!from || from.index !== best.index) {
      this._beginRamp(best);
      const name = (/** @type {Record<string, any>} */ a) => `"${safeLine(a.name, 64)}"`;
      let why = '';
      if (incumbent && challenger?.reason === 'priority') why = ` — higher priority than ${name(incumbent)}`;
      else if (incumbent) why = ` — its weekly quota resets sooner than ${name(incumbent)}'s`;
      else if (from) why = ` — ${name(from)} cannot serve, and ${name(best)} resets soonest`;
      else why = ' — first in drain order';
      console.log(apart
        ? `[TeamClaude] Drain: routing "${safeLine(model ?? 'this request', 64)}" to ${name(best)}${why}`
        : `[TeamClaude] Drain: switched to account ${name(best)}${why}`);
    }
    return best;
  }

  /**
   * Drain order per provider partition for a model-agnostic request, as the
   * router will follow it. First the account the next request goes to: the one
   * the cursor is draining while nothing displaces it, since the remaining-
   * quota tie-break never moves it off, else the account that does
   * (_drainChallenger), which need not head a fresh pick. The rest follow in
   * drain order, as each pick made when an account runs out takes them. Only
   * accounts that can serve right now. Account indexes, keyed by provider.
   * @returns {Record<string, number[]>}
   */
  _drainQueue() {
    /** @type {Record<string, number[]>} */
    const queue = {};
    for (const provider of new Set(this.accounts.map(a => providerOf(a)))) {
      const excluded = this._excludeOtherProviders(null, provider);
      let order = this._drainOrder(excluded, null, null);
      const idx = this._currentIndexForProvider(provider);
      const current = idx != null ? (this.accounts[idx] ?? null) : null;
      if (current && order.includes(current)) {
        const next = this._drainChallenger(current, excluded, null, null)?.account ?? current;
        order = [next, ...order.filter(a => a !== next)];
      }
      queue[provider] = order.map(a => a.index);
    }
    return queue;
  }

  _selectNext(exclude = null, model = null, advisorModel = null) {
    const best = this._pickBestAvailable(exclude, model, advisorModel);
    if (best) {
      const previous = this._previousCursor(model, advisorModel);
      const switched = previous != null && previous !== best.index;
      // A model-scoped exclusion — the current account serves everything but
      // this request (family bucket, cap, route, or the advisor's family) —
      // diverts this request alone. The global cursor stays: the account was
      // chosen, often by hand for a weekly window about to lapse, to be spent by
      // what it can serve, and moving the whole fleet off it for one family's
      // sake undid that on the next request (#276).
      //
      // Through _setCurrent, so a move that DOES happen still records the
      // rollover baseline and ramp bookkeeping the expiry machinery reads.
      // Read before the move: the diversion log names the account being diverted
      // FROM, and _setCurrent would already have changed it.
      const current = this.accounts[this.currentIndex];
      const scoped = this._currentBarredOnlyFor(model, advisorModel, exclude);
      if (!scoped) this._setCurrent(best);
      // If we switched to an account whose weekly quota is still unknown, flag
      // it so we re-evaluate once that quota is learned (see updateQuota).
      best.probing = best.quota.unified7dReset == null;
      if (switched) {
        this._beginRamp(best);
        console.log(scoped
          ? `[TeamClaude] Diverting "${safeLine(model, 64)}" to "${best.name}" — "${current.name}" cannot serve it`
          : `[TeamClaude] Switched to account "${best.name}"`);
        // A diversion leaves the cursor where it is and repeats for every
        // request of that family, so only a real move is an event.
        if (!scoped) {
          const from = this.accounts[previous];
          const why = from ? this.unavailableReason(from) : null;
          this._logRotation('switch', best, from ? `Switched from "${from.name}"${why ? ` (${why})` : ''}` : 'Switched to this account', why);
        }
      }
      return best;
    }

    // All accounts unavailable — find the one that resets soonest
    let soonestAccount = null;
    let soonestTime = Infinity;

    for (const account of this.accounts) {
      if (exclude?.has(account.index)) continue;
      // Never resurrect a hard-state account: `disabled` is an operator decision
      // and `error` means the token is broken (needs re-login). Selecting either
      // here would send a live request on an account that must not be used and,
      // below, silently clear its throttle/error state. (Mirrors _isAvailable.)
      if (account.disabled || account.status === 'error') continue;
      // Nor a cordoned one: this fallback places a new request.
      if (account.cordoned) continue;
      // Nor one sitting out a 401: an old quota window that has since rolled
      // would otherwise name it the soonest to reset and send it the request.
      if (this._credentialHeld(account)) continue;
      if (this.isBillingRejected(account.index)) continue;
      // Nor one sitting out an entitlement or routing cooldown, which the probe
      // skips too (_isProbeable). unavailableReason reports either before the
      // lines that clear a lapsed 429 hold, so a hold that has ended stays on
      // the account and reads here as the soonest reset: the request would go
      // to an account upstream refused minutes ago, or whose proxy could not be
      // reached seconds ago - and clear its hold on the way.
      if (this._entitlementDenied(account) || this._routingDown(account)) continue;
      // A routed/owned model must not fall back to an ineligible account —
      // neither the executor's nor an advisor's.
      if (model && !this._routeAllows(account, model)) continue;
      if (this._advisorOn(account, advisorModel) && !this._routeAllows(account, advisorModel)) continue;
      // Nor one at its cap (or over its spend cap): a lapsed throttle would
      // otherwise read as the soonest reset and hand a capped account the
      // request, clearing its throttle on the way. The probe skips these too.
      if (this.capBars(account, model, advisorModel)) continue;
      // An active account is under no hold: a deadline left on one is a
      // leftover, and its passing is no reset of anything.
      const resetTime = (account.status !== 'active' ? account.rateLimitedUntil : null)
        || account.quota.unified5hReset
        || account.quota.unified7dReset
        || (account.quota.resetsAt ? new Date(account.quota.resetsAt).getTime() : null);

      if (resetTime && resetTime < soonestTime) {
        soonestTime = resetTime;
        soonestAccount = account;
      }
    }

    if (soonestAccount && soonestTime <= Date.now()) {
      soonestAccount.status = 'active';
      soonestAccount.rateLimitedUntil = null;
      if (!this._currentBarredOnlyFor(model, advisorModel, exclude)) this._setCurrent(soonestAccount);
      this._beginRamp(soonestAccount);
      console.log(`[TeamClaude] Account "${soonestAccount.name}" reset, switching to it`);
      this._logRotation('switch', soonestAccount, 'Every account was unavailable; this one reset first', 'reset');
      return soonestAccount;
    }

    return null;
  }

  /**
   * Update an account's quota tracking from upstream response headers.
   */
  /**
   * Apply a Codex response's rate-limit headers.
   *
   * Only fields the response actually stated are assigned: a reading that a
   * given response did not carry must not blank what we already knew, and the
   * catalog fetch carries none at all.
   *
   * @param {string|null} [model] The model the client asked for, if any.
   */
  _updateCodexQuota(account, headers, model) {
    const parsed = parseCodexQuota(headers);
    const observed = new Set();
    // Header-derived strings are rendered into status and logs, so they are
    // stripped and bounded here rather than trusted from a third-party upstream.
    const plan = parseCodexPlanType(headers);
    if (plan) this._setPlanType(account, plan);

    // Which limit metered this model. The response names it and nothing else
    // does: the buckets say what each limit has left, not which models draw on
    // it. Re-inserted on every sighting so key order is recency, and the entry
    // seen longest ago makes room when the table is full.
    const active = parseCodexActiveLimit(headers);
    const key = model ? safeLine(model, 64).toLowerCase() : '';
    if (active && key) {
      const limits = (account.quota.codexModelLimits ??= {});
      delete limits[key];
      while (Object.keys(limits).length >= MAX_CODEX_MODEL_LIMITS) delete limits[Object.keys(limits)[0]];
      limits[key] = safeLine(active, 64);
    }

    let fresh5h = false;
    if (parsed.unified5h != null) {
      account.quota.unified5h = parsed.unified5h;
      account.quota.unified5hSeenAt = Date.now();
      fresh5h = true;
    }
    if (parsed.unified7d != null) {
      account.quota.unified7d = parsed.unified7d;
      account.quota.unified7dSeenAt = Date.now();
      observed.add('unified7d');
    }
    if (parsed.unified5hReset != null) account.quota.unified5hReset = parsed.unified5hReset;
    if (parsed.unified7dReset != null) account.quota.unified7dReset = parsed.unified7dReset;

    // Whether this subscription meters a session window at all. Only a
    // response that stated a window says anything — the catalog fetch carries
    // none — and a weekly window with no 5-hour one beside it is how a
    // subscription that meters no session window reads (see codex-quota.js).
    // The usage probe records the same fact in applyPlanUsageData.
    noteSessionWindow(account.quota, { session: parsed.unified5h != null, weekly: parsed.unified7d != null });
    this._settleUnreadableWindows(account);

    // A model-scoped weekly bucket is the counterpart of Anthropic's `7d_oi`
    // Fable bucket: it rides only on responses for that model, so stamp when
    // the reading was taken. That timestamp is what lets a spent bucket be
    // revalidated instead of sealing the account out of the family forever.
    //
    // The slugs are header NAMES, so an upstream can mint as many as it likes;
    // a response never legitimately names more than a handful of families, so
    // the table is capped and the reading not refreshed longest ago makes room.
    const buckets = (account.quota.codexModelBuckets ??= {});
    for (const bucket of parsed.modelBuckets || []) {
      const slug = safeLine(bucket.slug, 64);
      if (!slug) continue;
      if (!(slug in buckets)) {
        while (Object.keys(buckets).length >= MAX_CODEX_MODEL_BUCKETS) {
          const stalest = Object.entries(buckets).sort((a, b) => a[1].seenAt - b[1].seenAt)[0][0];
          delete buckets[stalest];
        }
      }
      buckets[slug] = {
        name: safeLine(bucket.name, 64),
        utilization: bucket.utilization,
        resetAt: bucket.resetAt,
        seenAt: Date.now(),
      };
    }

    // Same handshake as the Anthropic path: the first response that reveals a
    // weekly limit ends probing and asks selection to re-evaluate.
    if (account.probing && account.quota.unified7dReset != null) {
      account.probing = false;
      account.requalify = true;
      console.log(`[TeamClaude] Learned weekly quota for "${safeLine(account.name, 64)}", re-evaluating selection`);
    }

    this._observeBurnRate(account, this._withSessionWindow(observed, fresh5h));
    this._observeOutsideSpend(account, observed);

    account.usage.totalRequests++;
    account.usage.lastUsed = new Date().toISOString();

    const nearBucket = this._nearQuotaBucket(account);
    if (nearBucket) {
      const pct = this._bucketPct(account, nearBucket);
      console.log(`[TeamClaude] "${safeLine(account.name, 64)}" near ${nearBucket} quota${pct == null ? '' : ` (${pct}%)`}`);
    }
  }

  // `httpStatus` is the upstream response's status where the caller has one;
  // only the session-window inference reads it (see noteSessionWindow below).
  updateQuota(accountIndex, headers, model = null, httpStatus = null) {
    const account = this.accounts[accountIndex];
    if (!account) return;

    // Which models this account served, and when each was last seen, so the
    // dashboard can say what an account is busy with right now. The model is
    // client-supplied, so it is stripped like every other rendered string, and
    // the table keeps only the most recently seen few.
    const modelName = typeof model === 'string' ? safeLine(model, 64) : '';
    if (modelName) {
      // `usage` is built without the table (see makeAccount), so it is added
      // here on first sight.
      const usage = /** @type {Record<string, any>} */ (account.usage);
      /** @type {Record<string, number>} */
      const seen = { ...(usage.recentModels || {}), [modelName]: Date.now() };
      usage.recentModels = Object.fromEntries(
        Object.entries(seen).sort((a, b) => b[1] - a[1]).slice(0, MAX_RECENT_MODELS));
    }

    // Codex reports the same information under its own header names, so it is
    // normalised into the very fields the Anthropic path fills. Everything
    // downstream — the switch threshold, reset countdowns, the TUI bars — then
    // works unchanged rather than needing a parallel Codex-shaped path.
    if (providerOf(account) === 'codex') {
      this._updateCodexQuota(account, headers, model);
      return;
    }

    const observed = new Set();
    // Unified rate limits (Claude Max)
    const u5h = parseFloat(headers['anthropic-ratelimit-unified-5h-utilization']);
    const u7d = parseFloat(headers['anthropic-ratelimit-unified-7d-utilization']);
    let fresh5h = false;
    if (!isNaN(u5h)) {
      account.quota.unified5h = u5h;
      account.quota.unified5hSeenAt = Date.now();
      fresh5h = true;
    }
    if (!isNaN(u7d)) {
      account.quota.unified7d = u7d;
      account.quota.unified7dSeenAt = Date.now();
      observed.add('unified7d');
    }
    // Kept apart from the reading, which is nulled at every weekly reset (see
    // noteSessionWindow). A 5-hour window with no 7-day one is a Team seat.
    if (!isNaN(u7d)) account.quota.weeklyWindowStated = true;
    else if (!isNaN(u5h)) account.quota.weeklyWindowStated = false;
    // And the mirror: a 7-day window with no 5-hour one is how an Ultra plan
    // would read once Anthropic has lifted its 5-hour limit (announced
    // 2026-10-30, rolling out per account, so one pool holds both shapes; the
    // header set after the change has not been captured). Only a response that
    // names the 5-hour window in no header at all counts as saying so: a
    // status or a reset without its utilization is a partial set, not an
    // absence. And only on an Anthropic subscription: a third-party backend
    // answering in these header names says nothing about an Anthropic plan.
    // Nor does a refusal: a weekly-rejection 429 on a metered account can
    // carry the 7d headers alone, and taking that as "no 5-hour window" would
    // drop the Session row and keep-warm, persisted, until the next response
    // with 5h headers, which on a weekly-exhausted account is days away. So
    // only a response that was served (status < 400, where the caller knows
    // it), that names the weekly window but no 5-hour one, and whose overall,
    // weekly and Fable statuses are none of them rejected may say the window
    // is gone. A 5-hour reading on any response still says it is there.
    if (account.type === 'oauth' && !account.upstream) {
      const namesSession = Object.keys(headers).some(k => k.startsWith('anthropic-ratelimit-unified-5h-'));
      const refused = (typeof httpStatus === 'number' && httpStatus >= 400)
        || ['status', '7d-status', '7d_oi-status'].some(k => headers[`anthropic-ratelimit-unified-${k}`] === 'rejected');
      noteSessionWindow(account.quota, { session: !isNaN(u5h), weekly: !isNaN(u7d) && !namesSession && !refused });
    }

    // A reset that does not parse is treated as absent, never stored: parseInt
    // of a non-numeric value is NaN, and `now >= NaN` is false forever, so a
    // NaN reset would leave the bucket unclearable and park the account until
    // the next valid response (a third-party upstream can send anything here).
    const r5h = resetHeaderMs(headers['anthropic-ratelimit-unified-5h-reset']);
    const r7d = resetHeaderMs(headers['anthropic-ratelimit-unified-7d-reset']);
    if (r5h != null) account.quota.unified5hReset = r5h;
    if (r7d != null) account.quota.unified7dReset = r7d;

    // Model-scoped weekly bucket — surfaced in headers as `7d_oi` ("7-day,
    // overage included"). On current subscription plans this is the Fable weekly
    // limit (it correlates with the usage endpoint's Fable-scoped weekly bucket).
    // Utilization here is already a 0-1 fraction (can exceed 1 when in overage).
    // These headers ride on Fable responses only, so stamp when the reading was
    // taken: that timestamp is what lets a spent reading be revalidated instead
    // of sealing the account out of the family forever (see _clearExpiredQuotas).
    const u7dOi = parseFloat(headers['anthropic-ratelimit-unified-7d_oi-utilization']);
    if (!isNaN(u7dOi)) {
      account.quota.unified7dFable = u7dOi;
      account.quota.unified7dFableSeenAt = Date.now();
      observed.add('unified7dFable');
    }
    const r7dOi = resetHeaderMs(headers['anthropic-ratelimit-unified-7d_oi-reset']);
    if (r7dOi != null) account.quota.unified7dFableReset = r7dOi;
    this._settleUnreadableWindows(account);

    // We switched to this account to discover its weekly quota; now that we
    // know it, flag for re-evaluation so selection can pick the best account.
    if (account.probing && account.quota.unified7dReset != null) {
      account.probing = false;
      account.requalify = true;
      console.log(`[TeamClaude] Learned weekly quota for "${safeLine(account.name, 64)}", re-evaluating selection`);
    }

    // `unified-status` is upstream's verdict on THIS response. A family-cap 429
    // (Fable's `7d_oi` bucket spent) carries `rejected` too, while the shared
    // `5h` and `7d` statuses on the same response still say `allowed`. The
    // family bucket already bars the account for that family (the `7d_oi`
    // reading above, checked by _isNearQuota), and server.js classifies the
    // same 429 as family-only for its retry. Storing the verdict as-is parked
    // the whole account for statusStaleMs after every Fable-cap hit, so haiku
    // and Opus requests failed over as well. When the response says which
    // shared buckets allowed, believe them: a rejection none of them signed is
    // the family's, and the family bucket is its signal.
    const uStatus = headers['anthropic-ratelimit-unified-status'];
    if (uStatus) {
      const s5h = headers['anthropic-ratelimit-unified-5h-status'];
      const s7d = headers['anthropic-ratelimit-unified-7d-status'];
      const sharedSaidAllowed = (s5h || s7d) && s5h !== 'rejected' && s7d !== 'rejected';
      // Rendered into status output, so stripped and bounded like every other
      // header-derived string.
      account.quota.unifiedStatus = uStatus === 'rejected' && sharedSaidAllowed ? 'allowed' : safeLine(uStatus, 32);
      account.quota.unifiedStatusSeenAt = Date.now();
      const refusing = STATUS_WINDOWS.filter(w => headers[`anthropic-ratelimit-unified-${w}-status`] === 'rejected');
      account.quota.unifiedStatusUntil = account.quota.unifiedStatus === 'rejected' && !refusing.length
        ? resetHeaderMs(headers['anthropic-ratelimit-unified-reset']) : null;
      account.quota.unifiedStatusWindows = account.quota.unifiedStatus === 'rejected' && refusing.length ? refusing : null;
    }

    // Standard rate limits (API key accounts)
    const tokensLimit = parseInt(headers['anthropic-ratelimit-tokens-limit'], 10);
    const tokensRemaining = parseInt(headers['anthropic-ratelimit-tokens-remaining'], 10);
    const tokensReset = headers['anthropic-ratelimit-tokens-reset'];
    const requestsLimit = parseInt(headers['anthropic-ratelimit-requests-limit'], 10);
    const requestsRemaining = parseInt(headers['anthropic-ratelimit-requests-remaining'], 10);
    const requestsReset = headers['anthropic-ratelimit-requests-reset'];

    // A limit header that is not a positive number (isPositiveLimit), one that
    // does not parse included, makes the response no reading for that
    // dimension: neither the limit, nor the remaining, nor the reset sent with
    // it is stored, so the pair already held stays whole and its own reset
    // does not move the clock. Read against the limit already held, the new
    // remaining could lift a cap that had tripped: 900 of 1,000 used, then
    // "limit 0, remaining 950", read as 5%; and its reset could end the pair
    // early (a time already past) or keep it, persisted, until the year 9999.
    // `resetsAt` is shared, so a valid reading of the other dimension in the
    // same response still sets it, as a response without this dimension's
    // headers always could. A response with no limit header updates its
    // remaining and reset as before.
    const tokensRead = headers['anthropic-ratelimit-tokens-limit'] == null || isPositiveLimit(tokensLimit);
    const requestsRead = headers['anthropic-ratelimit-requests-limit'] == null || isPositiveLimit(requestsLimit);
    if (isPositiveLimit(tokensLimit)) account.quota.tokensLimit = tokensLimit;
    if (tokensRead && !isNaN(tokensRemaining)) account.quota.tokensRemaining = tokensRemaining;
    if (isPositiveLimit(requestsLimit)) account.quota.requestsLimit = requestsLimit;
    if (requestsRead && !isNaN(requestsRemaining)) account.quota.requestsRemaining = requestsRemaining;

    // Kept as the RFC 3339 string upstream sent (status renders it), but only
    // one that parses: _clearExpiredQuotas compares `new Date(resetsAt)`, and an
    // unparseable value would never compare true and never clear.
    // A refused dimension's reset is skipped too (see tokensRead above).
    const resetsAt = (tokensRead ? resetTimestamp(tokensReset) : null)
      ?? (requestsRead ? resetTimestamp(requestsReset) : null);
    if (resetsAt != null) account.quota.resetsAt = resetsAt;

    this._observeBurnRate(account, this._withSessionWindow(observed, fresh5h));
    this._observeOutsideSpend(account, observed, { familyResets: false });

    account.usage.totalRequests++;
    account.usage.lastUsed = new Date().toISOString();

    // Log when approaching quota
    const nearBucket = this._nearQuotaBucket(account, model);
    if (nearBucket) {
      const pct = this._bucketPct(account, nearBucket, model);
      console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" at ${pct == null ? '?' : pct}% ${nearBucket} usage — will switch on next request`);
    }
  }

  /**
   * A request was dispatched to this account. Pair every call with
   * endActivity() once the response has fully ended (or failed): outside-spend
   * attribution reads "the proxy served nothing between two readings" from
   * these two counters, so an open stream must keep the account busy.
   * @param {number} index
   */
  beginActivity(index) {
    const account = this.accounts[index];
    if (!account) return;
    account.activitySeq = (account.activitySeq || 0) + 1;
    account.activityOpen = (account.activityOpen || 0) + 1;
  }

  /** The request opened by beginActivity() has ended.
   * @param {number} index */
  endActivity(index) {
    const account = this.accounts[index];
    if (!account) return;
    if ((account.activityOpen || 0) > 0) account.activityOpen--;
    account.activityEndedAt = Date.now();
  }

  /**
   * The account's activity at the moment of a reading. Two readings with the
   * same stamp bracket an interval in which nothing was dispatched and nothing
   * was open. A request open AT a reading gets a stamp no later reading can
   * equal, so the interval after it can never count as idle — the stream may
   * still be spending.
   * @param {Record<string, any>} account
   */
  _activityStamp(account, now = Date.now()) {
    if ((account.activityOpen || 0) > 0) return `busy:${++this._busyStamp}`;
    // Our own spend can reach the usage endpoint a little after the response
    // ended. A reading taken inside that settle time may not yet carry it, and
    // the next reading would then show it as a rise across an "idle" interval.
    // So the account counts as busy until the settle time has passed.
    if (now - (account.activityEndedAt || 0) < OUTSIDE_SPEND_SETTLE_MS) return `busy:${++this._busyStamp}`;
    return `seq:${account.activitySeq || 0}`;
  }

  /** Feed fresh weekly readings to the outside-spend tracker (#475). Same
   * buckets and same three call sites as _observeBurnRate.
   * @param {Record<string, any>|undefined} account
   * @param {Iterable<string>|undefined} buckets */
  _observeOutsideSpend(account, buckets, { familyResets = true } = {}) {
    if (!account) return;
    const q = account.quota;
    const now = Date.now();
    const stamp = this._activityStamp(account, now);
    /** @type {Set<string>} */
    const done = new Set();
    for (const bucket of buckets || []) {
      let utilization;
      let resetAt;
      if (bucket.startsWith('scoped:')) {
        const scoped = q.scopedWeekly?.[bucket.slice('scoped:'.length)];
        utilization = scoped?.utilization;
        resetAt = scoped?.resetAt ?? null;
      } else {
        utilization = q[bucket];
        resetAt = q[`${bucket}Reset`] ?? null;
      }
      // One window, one slot: a probe reports Fable both as the dedicated
      // field and in scopedWeekly, and counting both would show it twice.
      const key = outsideSpendKey(bucket);
      if (done.has(key)) continue;
      done.add(key);
      // The header path stores the shared weekly reset on a family bucket it
      // has no reset for, so its family resets are not trusted to date a window.
      if (!familyResets && key !== 'unified7d') resetAt = null;
      if (utilization != null) {
        this.outsideSpend.observe(account.index, key, utilization, resetAt, stamp, now);
      }
    }
  }

  /**
   * `quota.outsideSpend` for status: `{ [bucket]: { share, state, since } }`.
   * Every weekly window the account currently reports is present, so a window
   * with no answer says `not_observed` rather than being missing — a reader
   * must never have to guess between "absent" and "zero".
   * @param {Record<string, any>} account
   * @param {number} [now]
   */
  outsideSpendStatus(account, now = Date.now()) {
    const tracked = this.outsideSpend.viewAll(account.index, now);
    /** @type {Record<string, any>} */
    const q = account.quota;
    const known = [];
    for (const key of ['unified7d', 'unified7dFable', 'unified7dSonnet']) if (q[key] != null) known.push(key);
    for (const [family, bucket] of Object.entries(q.scopedWeekly || {})) {
      if (bucket?.utilization != null) known.push(outsideSpendKey(`scoped:${family}`));
    }
    for (const key of known) {
      if (!tracked[key]) tracked[key] = { share: null, state: OUTSIDE_SPEND_STATES.NOT_OBSERVED, since: null };
    }
    // Family names come from upstream; they are rendered into a terminal.
    /** @type {Record<string, import('./outside-spend.js').OutsideSpendView>} */
    const out = {};
    for (const [key, view] of Object.entries(tracked)) out[safeLine(key, 64)] = view;
    return out;
  }

  /**
   * `quota.forecast` for status: `{ [bucket]: { ratePerHour, threshold,
   * reachesThresholdAt, resetAt } }`, one entry per weekly window the account
   * reports, keyed like `quota.outsideSpend` (#475). In every distribution
   * mode: the learner runs in all of them, and this only reads it.
   * @param {Record<string, any>} account
   * @param {number} [now]
   */
  forecastStatus(account, now = Date.now()) {
    /** @type {Record<string, any>} */
    const q = account.quota || {};
    /** @type {Record<string, import('./forecast.js').ForecastView>} */
    const out = {};
    /**
     * @param {string} key  the window's status key
     * @param {number} utilization
     * @param {number|null} resetAt
     * @param {string[]} learnerBuckets  where the learner may hold its rate, in order
     */
    const add = (key, utilization, resetAt, learnerBuckets) => {
      const safeKey = safeLine(key, 64);
      if (out[safeKey]) return;
      let ratePerMs = null;
      for (const b of learnerBuckets) {
        ratePerMs = this.burnRateLearner.learnedRate(account.index, b);
        if (ratePerMs != null) break;
      }
      // A scoped family with no dedicated field is gated against the shared
      // weekly's threshold (_governingWeekly + _isNearQuota): `scoped:*` is
      // not a threshold key, so asking for it would always read `default`.
      const thresholdKey = key.startsWith('scoped:') ? 'unified7d' : key;
      // When the reading was taken: the dedicated fields stamp it, a scoped
      // bucket does not, and the learner saw it on the same fresh-reading path.
      let seenAt = q[`${key}SeenAt`] ?? null;
      for (const b of learnerBuckets) {
        if (seenAt != null) break;
        seenAt = this.burnRateLearner.lastReadingAt(account.index, b);
      }
      out[safeKey] = forecastWindow({ utilization, threshold: this.thresholdFor(thresholdKey, account), ratePerMs, resetAt, seenAt, now });
    };
    // A probe reports Fable and Sonnet both as the dedicated field and in
    // scopedWeekly; the learner may have learned either, so both are asked.
    for (const [key, family] of /** @type {const} */ ([['unified7d', null], ['unified7dFable', 'fable'], ['unified7dSonnet', 'sonnet']])) {
      if (q[key] == null) continue;
      add(key, q[key], q[`${key}Reset`] ?? null, family ? [key, `scoped:${family}`] : [key]);
    }
    for (const [family, bucket] of Object.entries(q.scopedWeekly || {})) {
      if (bucket?.utilization == null) continue;
      const key = outsideSpendKey(`scoped:${family}`);
      add(key, bucket.utilization, bucket.resetAt ?? null, key === `scoped:${family}` ? [key] : [key, `scoped:${family}`]);
    }
    return out;
  }

  /** The burn learner's bucket list for a reading: the weekly windows it
   * refreshed, plus the 5-hour window when that was fresh too. Kept apart from
   * `observed` itself, which the outside-spend tracker reads as weekly windows.
   * @param {Set<string>} observed
   * @param {boolean} fresh5h
   * @returns {string[]} */
  _withSessionWindow(observed, fresh5h) {
    return fresh5h ? [...observed, 'unified5h'] : [...observed];
  }

  /**
   * Feed the windows refreshed by this response to the burn learner: the
   * weekly ones, and the 5-hour one when fresh, since affinity mode scores it.
   *
   * Called from all three paths that learn a utilization — response headers
   * (Anthropic and Codex) and the background usage probe — rather than from
   * selection, because a cached family value in a shared-only response is not a
   * fresh observation and must not close or rebaseline that family's sample.
   */
  _observeBurnRate(account, buckets) {
    if (!account) return;
    const q = account.quota;
    const now = Date.now();
    for (const bucket of buckets || []) {
      const scoped = bucket.startsWith('scoped:')
        ? q.scopedWeekly?.[bucket.slice('scoped:'.length)]?.utilization
        : q[bucket];
      if (scoped != null) {
        this.burnRateLearner.observeUtilization(account.index, bucket, scoped, now);
      }
    }
  }

  /**
   * Update cumulative token usage from response body data.
   */
  updateUsage(accountIndex, inputTokens, outputTokens) {
    const account = this.accounts[accountIndex];
    if (!account) return;
    if (inputTokens) account.usage.totalInputTokens += inputTokens;
    if (outputTokens) account.usage.totalOutputTokens += outputTokens;
  }

  /**
   * Record one upstream usage report against the account that served it and the
   * session that asked for it.
   *
   * Separate from `updateUsage` rather than folded into it: that one is on the
   * path every existing caller and test already drives, and this adds a second
   * scope (the session) whose lifetime is not the account's. Keeping them apart
   * means nothing that reads the account totals changes behaviour here.
   *
   * Nothing routes on any of this. Both the account totals and the per-session
   * ones are published for an operator to read and are not consulted by
   * selection.
   *
   * `startedAt` is when a streamed response began: the history has to know how
   * far back what it books reaches (UsageHistory.firstStart).
   */
  recordTokenUsage(accountIndex, sessionId, model, usage, /** @type {number|undefined} */ startedAt = undefined) {
    if (!usage) return;
    // The same resolver routing uses, so a token total and a routing decision
    // agree about which family a request belonged to. Resolved here rather than
    // at the call sites: they parse a wire format and have no business knowing
    // about quota buckets.
    //
    // It follows that `unified7d` is not "Opus": it is the shared weekly bucket,
    // so Opus, Haiku and any model this cannot classify (absent, empty or
    // unrecognised) all land there together, exactly as they are all gated
    // there. A per-family figure is only as separable as the quota is.
    const bucket = this._weeklyBucketFor(model);
    const account = this.accounts[accountIndex];
    if (account) {
      const read = Number.isFinite(usage.cache_read_input_tokens) ? usage.cache_read_input_tokens : 0;
      const creation = Number.isFinite(usage.cache_creation_input_tokens) ? usage.cache_creation_input_tokens : 0;
      account.usage.totalCacheReadTokens += read;
      account.usage.totalCacheCreationTokens += creation;
      const per = account.usage.byBucket[bucket]
        || (account.usage.byBucket[bucket] = { cacheReadTokens: 0, cacheCreationTokens: 0 });
      per.cacheReadTokens += read;
      per.cacheCreationTokens += creation;
      // By configured name, the way the Logs page names accounts: the history
      // is read by anyone who may read status, client keys included. A
      // third-party backend is booked under its host, as the dashboard groups
      // it: by provider it is Anthropic, and would read as a Claude account.
      const host = backendHost(account);
      this.usageHistory.record({ provider: host ? `backend:${host}` : providerOf(account), account: account.name, model, usage, startedAt });
      // The local credit estimate, when the account has a credit setting: the
      // same one record per message, so a streamed reply is priced once.
      if (account.creditConfig) recordCreditUsage(account, model, usage);
    }
    // A request with no session id (or one the tracker has forgotten) is still a
    // real spend by the account, so the two scopes are recorded independently.
    this.sessionTracker.recordTokens(sessionId, bucket, usage);
  }

  /**
   * Enable or disable an account. A disabled account is skipped by rotation
   * until re-enabled. Re-enabling also clears a stuck 'error' state (and any
   * lingering rate-limit hold) so the account is retried immediately.
   */
  setDisabled(accountIndex, disabled) {
    const account = this.accounts[accountIndex];
    if (!account) return;
    // Recorded here rather than by each caller, so the dashboard, the CLI
    // (through the reload it triggers), MCP and the TUI all leave one entry,
    // and a reload that changes nothing leaves none.
    if (!!account.disabled !== !!disabled) {
      this.events.add({ kind: 'control', type: disabled ? 'disabled' : 'enabled', provider: providerOf(account), account: account.name, message: disabled ? 'Disabled' : 'Enabled' });
    }
    account.disabled = disabled;
    if (!disabled && account.status === 'error') {
      account.status = 'active';
      account.rateLimitedUntil = null;
      // Operator escape hatch: re-enabling is an explicit "try this again", so
      // drop the dead-token guard too — otherwise the account would come back
      // active but never attempt a refresh (see ensureTokenFresh).
      account._deadRefreshToken = null;
      console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" re-enabled — clearing error state`);
    }
    // The same explicit "try this again" for an API key sitting out a 401.
    if (!disabled) {
      this.clearCredentialRejected(accountIndex);
      this.clearBillingRejected(accountIndex);
    }
  }

  /**
   * Cordon an account or put it back. A cordoned account takes no new
   * conversation, while one already on it keeps being served there; an
   * uncordon asks for nothing to be retried, unlike an enable.
   * @param {number} accountIndex @param {boolean} cordoned
   */
  setCordoned(accountIndex, cordoned) {
    const account = this.accounts[accountIndex];
    if (!account) return;
    account.cordoned = !!cordoned;
  }

  /**
   * Set an account's rotation priority, recording the change on the event log
   * the way setDisabled does: one entry per real change, whoever made it.
   * @param {number} accountIndex
   * @param {number} priority
   */
  setPriority(accountIndex, priority) {
    const account = this.accounts[accountIndex];
    if (!account || account.priority === priority) return;
    this.events.add({ kind: 'control', type: 'priority', provider: providerOf(account), account: account.name, message: `Priority ${account.priority ?? 0} → ${priority}` });
    account.priority = priority;
  }

  /**
   * Apply quota learned from the OAuth usage endpoint (the background probe).
   * Updates utilization/reset for the 5h, 7d, Sonnet-7d, and Fable-7d buckets WITHOUT
   * touching usage counters — a probe is not real client traffic.
   *
   * `readAt` is when the reading was taken upstream. It is now for the probe's
   * own read, and earlier for one a linked machine shared (usage-share.js), so
   * the page says how old the bars really are.
   * @param {number} accountIndex
   * @param {any} usage
   * @param {number} [readAt]
   */
  applyUsageData(accountIndex, usage, readAt = Date.now()) {
    const account = this.accounts[accountIndex];
    // A failed probe carries no readings. Treating one as data would let a
    // transient HTTP error clear a bucket below.
    if (!account || !usage || usage.error) return;
    const q = account.quota;
    const observed = new Set();
    const now = readAt;
    // A linked machine's reading can predate a header this proxy saw since.
    // The newer figure stands bucket by bucket, and an older payload draws no
    // window inference and feeds no learner: a 5-hour bucket skipped here
    // would otherwise read as the session window being gone.
    const stale5h = (q.unified5hSeenAt ?? 0) > now;
    const stale7d = (q.unified7dSeenAt ?? 0) > now;
    const older = stale5h || stale7d;

    let fresh5h = false;
    if (usage.fiveHour && !stale5h) {
      if (usage.fiveHour.utilization != null) {
        q.unified5h = usage.fiveHour.utilization;
        q.unified5hSeenAt = now;
        fresh5h = true;
      }
      if (usage.fiveHour.resetAt != null) q.unified5hReset = usage.fiveHour.resetAt;
    }
    if (usage.sevenDay && !stale7d) {
      if (usage.sevenDay.utilization != null) {
        q.unified7d = usage.sevenDay.utilization;
        q.unified7dSeenAt = now;
        observed.add('unified7d');
      }
      if (usage.sevenDay.resetAt != null) q.unified7dReset = usage.sevenDay.resetAt;
    }
    // The same facts the header path records, from the whole payload at once.
    if (!older) {
      if (usage.sevenDay?.utilization != null) q.weeklyWindowStated = true;
      else if (usage.fiveHour?.utilization != null) q.weeklyWindowStated = false;
    }
    // Keyed on the utilization, not on the bucket being there: `five_hour`
    // with a null utilization normalizes to a bucket object that holds no
    // reading. A weekly reading beside no 5-hour one is how an Ultra plan
    // would read once its 5-hour limit is lifted (not yet captured live);
    // today an idle metered account reads 0% with no reset, which is a
    // reading. Only a payload that states the weekly window may say the
    // session one is gone, so an error-shaped body proves nothing. Nor does
    // one that still names the window without a reading: a `five_hour` reset,
    // or a `session` entry in the `limits` list, is a partial reading, as a
    // 5-hour reset header without its utilization is on the header path, and
    // clearing on it could return a spent account to rotation.
    // Applied after the family buckets below, so whether a weekly reading
    // still explains a stored rejection is judged on this payload's readings,
    // not on the ones it is about to replace.
    const namesSession = usage.fiveHour?.resetAt != null || usage.sessionListed === true;

    // The family buckets carry a "last confirmed" stamp (see _clearExpiredQuotas).
    // A probe is upstream evidence just like a response header, so it refreshes
    // the stamp — this is the one path that can correct a spent family reading
    // without spending quota, which is why enabling the probe sidesteps the
    // staleness problem entirely.
    //
    // For that to hold, a probe has to be able to say "no such cap" as well as
    // "this much of it is spent". A successful probe that reports a family it
    // once reported is upstream retiring that cap (or the window never having
    // started), and leaving the old number in place would keep gating on a limit
    // that is no longer there — the exact seal-in #167 described, surviving in
    // the path meant to be its escape hatch. So a family MISSING from a payload
    // that enumerated this account's scoped weekly caps is cleared. A payload
    // that carried no such enumeration proves nothing and changes nothing.
    //
    // The reported reset is taken verbatim, null included: an unstarted window
    // has no reset, and keeping a stale one (copied from the shared weekly
    // bucket by the header path) both misdates the bar and misranks the account.
    for (const { key, label, usageKey } of FAMILY_WEEKLY_BUCKETS) {
      // Older than this family's last header: see stale5h above.
      if ((q[`${key}SeenAt`] ?? 0) > now) continue;
      const bucket = usage[usageKey];
      const wasSpent = q[key] != null && q[key] >= this.thresholdFor(key, account);
      if (bucket && bucket.utilization != null) {
        q[key] = bucket.utilization;
        q[`${key}Reset`] = bucket.resetAt ?? null;
        q[`${key}SeenAt`] = now;
        observed.add(key);
      } else if (!bucket && usage.scopedWeeklyListed) {
        q[key] = null;
        q[`${key}Reset`] = null;
        q[`${key}SeenAt`] = null;
      } else {
        continue;
      }
      // Worth a line: the account was refusing this family and is not any more.
      if (wasSpent && !(q[key] != null && q[key] >= this.thresholdFor(key, account))) {
        console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" ${label} weekly quota confirmed available by probe`);
      }
    }
    // Families beyond the two with dedicated fields. Replaced wholesale rather
    // than merged: a bucket that has dropped out of the payload no longer
    // applies, and keeping a remembered copy would gate on a limit that upstream
    // has stopped reporting.
    // A payload that did not enumerate the caps (a skip_spend reset-status
    // read without `limits`) proves nothing about them, as for the families
    // above, and leaves the map alone.
    if (usage.scopedWeekly && (usage.scopedWeeklyListed !== false || Object.keys(usage.scopedWeekly).length > 0)) {
      /** @type {Record<string, unknown>} */
      const before = q.scopedWeekly ?? {};
      /** @type {Record<string, unknown>} */
      const merged = { ...usage.scopedWeekly };
      /** @type {Record<string, any>} */
      const stamps = q;
      // The dashboard shows this list ahead of the dedicated fields, so a
      // family the loop above kept from an older payload keeps its row too.
      for (const { key, family } of FAMILY_WEEKLY_BUCKETS) {
        if (!((stamps[`${key}SeenAt`] ?? 0) > now)) continue;
        if (before[family]) merged[family] = before[family];
        else delete merged[family];
      }
      q.scopedWeekly = merged;
      for (const [family, bucket] of Object.entries(usage.scopedWeekly)) {
        if (q.scopedWeekly[family] === bucket && bucket?.utilization != null) observed.add(`scoped:${family}`);
      }
    }
    // A cleared reading that was holding the account out of rotation returns
    // it just as its expiry would, so it raises the same session-reset event
    // the expiry sweep raises when such a reading runs out at its reset (see
    // _clearExpiredQuotas). Without it, a probe landing before that reset
    // would bring the account back with no switch rule to move traffic there.
    if (!older) {
      const sessionGating = this._sessionReadingGates(account);
      noteSessionWindow(q, {
        session: usage.fiveHour?.utilization != null,
        weekly: usage.sevenDay?.utilization != null && !namesSession,
        clear: true,
        rejectionExplained: this._weeklyExplainsRejection(account),
      });
      this._settleUnreadableWindows(account);
      // Typed loosely as at the sweep's own write: the field is set on the
      // account object at runtime, not declared on its shape.
      if (sessionGating && q.unified5h == null) /** @type {any} */ (account).sessionResetPending = true;
      // A probe provides fresh utilization points without spending quota itself.
      // Feed only the windows actually present in this payload.
      this._observeBurnRate(account, this._withSessionWindow(observed, fresh5h));
      this._observeOutsideSpend(account, observed);
    }

    // Banked usage-limit resets (issue #493), stamped exactly as the Codex
    // path stamps its reset credits: a payload with no usable reset block
    // leaves the last reading alone, so its age is what says how much it is
    // still worth. Typed through CodexLearnedQuota, which declares the field
    // for both providers; the empty-quota shape does not seed it.
    const credits = /** @type {typeof q & CodexLearnedQuota} */ (q);
    if (usage.resetCredits && !((credits.resetCredits?.seenAt ?? 0) > now)) {
      credits.resetCredits = { ...usage.resetCredits, seenAt: now };
    }

    // Paid overage. Replaced wholesale like the buckets above, and announced
    // once on the transition into billing: an account that starts drawing real
    // money is the one usage change an operator cannot infer from the bars.
    if (usage.spend) {
      const was = q.spend;
      q.spend = { ...usage.spend };
      if (q.spend.enabled && !was?.enabled) {
        console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" can bill real money past its plan limits (extra usage is enabled upstream)`);
      }
      const spentNow = (q.spend.usedMinor || 0) > 0;
      if (spentNow && !((was?.usedMinor || 0) > 0)) {
        console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" has started spending real money: ${formatMoney(q.spend)}`);
      }
    }

    // If we just learned this account's weekly window while probing, re-evaluate
    // selection (same path as learning it from a live response).
    if (account.probing && q.unified7dReset != null) {
      account.probing = false;
      account.requalify = true;
    }
  }

  /** Apply a read-only plan usage reading (Codex `/wham/usage`, Grok billing) without counting traffic. */
  applyPlanUsageData(accountIndex, usage) {
    const account = this.accounts[accountIndex];
    if (!account || !usage || usage.error) return;
    // The Codex-learned fields below are written here for the first time, so the
    // empty-quota shape does not carry them. See CodexLearnedQuota.
    /** @type {typeof account.quota & CodexLearnedQuota} */
    const q = account.quota;
    // Only the 5-hour window is fed to the burn learner from here. The weekly
    // never was, and starting now would teach adaptive mode a reserve it did
    // not learn before from a reading it already had, changing picks that have
    // nothing to do with affinity.
    let fresh5h = false;
    if (usage.fiveHour) {
      q.unified5h = usage.fiveHour.utilization;
      q.unified5hReset = usage.fiveHour.resetAt ?? null;
      q.unified5hSeenAt = Date.now();
      fresh5h = q.unified5h != null;
    }
    if (usage.sevenDay) {
      q.unified7d = usage.sevenDay.utilization;
      q.unified7dReset = usage.sevenDay.resetAt ?? null;
      q.unified7dSeenAt = Date.now();
      // A read-only reading, so it can close an idle interval (#475).
      if (q.unified7d != null) this._observeOutsideSpend(account, ['unified7d']);
    }
    // Same sticky fact the header path records, and a probe's word that there
    // is no session window clears a reading left from before a plan change
    // (see noteSessionWindow).
    noteSessionWindow(q, { session: !!usage.fiveHour, weekly: !!usage.sevenDay, clear: true });
    this._settleUnreadableWindows(account);
    // Fed after the clearing above, so a window the payload says the plan lacks
    // is not observed from the null it just became.
    if (fresh5h && q.unified5h != null) this._observeBurnRate(account, ['unified5h']);
    if (usage.planType) this._setPlanType(account, usage.planType);
    // A Grok plan says whether its one pool is weekly or monthly; the reading
    // sits in the weekly fields either way, since that is the window rotation
    // gates on, and this is what tells a renderer to name it Monthly.
    if (usage.period !== undefined) q.planPeriod = usage.period === 'monthly' ? 'monthly' : null;
    // Stamped, because nothing else refreshes it: a payload that mentions no
    // credits leaves the last reading alone rather than blanking it, so the
    // age is the only thing that says how much the number is worth.
    if (usage.resetCredits) q.resetCredits = this._nextCodexResetCredits(account, q.resetCredits, usage.resetCredits);
    if (Array.isArray(usage.modelBuckets)) {
      q.codexModelBuckets = Object.fromEntries(usage.modelBuckets.slice(0, MAX_CODEX_MODEL_BUCKETS)
        .filter(bucket => bucket?.slug)
        .map(bucket => [safeLine(bucket.slug, 64), {
          name: safeLine(bucket.name || bucket.slug, 64),
          utilization: bucket.utilization,
          resetAt: bucket.resetAt ?? null,
          seenAt: Date.now(),
        }]));
    }
    if (account.probing && q.unified7dReset != null) {
      account.probing = false;
      account.requalify = true;
    }
  }

  /**
   * The Codex reset-credit reading that follows `prev` once a usage read states
   * `next`. The count and its stamp come from the read; what only the credit rows
   * know (when each credit expires) and when the count last went up are carried
   * over, since a usage read says neither.
   *
   * A count that went up is a credit granted since the last read, and is logged.
   * Any change to the count leaves the dates on hand out of step until the rows
   * are read again: which credit went is not something a count can say (a
   * redemption skips a credit the plan cannot spend, so it is not always the
   * soonest to expire).
   *
   * @param {Record<string, any>} account
   * @param {Record<string, any>|undefined} prev
   * @param {{available: number, applicable: number|null}} next
   * @returns {NonNullable<CodexLearnedQuota['resetCredits']>}
   */
  _nextCodexResetCredits(account, prev, next) {
    const now = Date.now();
    /** @type {NonNullable<CodexLearnedQuota['resetCredits']>} */
    const reading = { ...next, seenAt: now };
    if (Number.isFinite(prev?.grantedAt)) reading.grantedAt = prev?.grantedAt;
    const before = prev?.available;
    if (Array.isArray(prev?.expiries) && Number.isFinite(prev?.expiriesAt)) {
      reading.expiries = prev?.expiries;
      reading.expiriesAt = prev?.expiriesAt;
      // Null once the count moves, and it stays null until the rows are read
      // again: otherwise a grant followed by a redemption lands back on the old
      // count, and the credit left would wear the spent one's date.
      const unchanged = Number.isFinite(before) && prev?.expiriesFor === before && next.available === before;
      reading.expiriesFor = unchanged ? prev?.expiriesFor : null;
    }
    if (Number.isFinite(before) && next.available > before) {
      reading.grantedAt = now;
      const gained = next.available - before;
      this.events.add({
        kind: 'credits', type: 'credit_granted', provider: 'codex', account: account.name,
        message: `Got ${gained === 1 ? 'a free reset credit' : `${gained} free reset credits`}: ${next.available} left`,
      });
    }
    return reading;
  }

  /**
   * Store when each of a Codex account's reset credits expires, from the credit
   * rows (codex-reset-credits.js), and log a credit that expires within
   * CREDIT_EXPIRY_WINDOW_MS, once per credit.
   *
   * @param {number} accountIndex
   * @param {import('./codex-reset-credits.js').ResetCredit[]} credits
   */
  applyResetCreditDetails(accountIndex, credits) {
    const account = this.accounts[accountIndex];
    if (!account || !Array.isArray(credits)) return;
    /** @type {typeof account.quota & CodexLearnedQuota} */
    const q = account.quota;
    const expiries = heldCreditExpiries(credits);
    const now = Date.now();
    // Stamped with the count they were read against: the usage read owns the
    // count, and a later one that differs is what says these dates are out of
    // date (creditDetailsDue). With no usage read yet, the rows are the count.
    const available = q.resetCredits?.available ?? expiries.length;
    q.resetCredits = {
      ...(q.resetCredits || { applicable: null, seenAt: now }),
      available,
      expiries,
      expiriesAt: now,
      expiriesFor: available,
    };
    let announced = this._creditExpiryAnnounced.get(account);
    if (!announced) this._creditExpiryAnnounced.set(account, announced = new Set());
    for (const at of expiries) {
      if (at == null || at <= now || at - now > CREDIT_EXPIRY_WINDOW_MS || announced.has(at)) continue;
      announced.add(at);
      const days = Math.max(1, Math.ceil((at - now) / (24 * 60 * 60 * 1000)));
      this.events.add({
        kind: 'credits', type: 'credit_expiring', provider: 'codex', account: account.name,
        message: `A free reset credit expires in ${days === 1 ? 'a day' : `${days} days`} (${new Date(at).toISOString().slice(0, 10)}): use it before then`,
      });
    }
  }

  // Apply subscription metadata from the OAuth profile. A lapsed Max or Pro plan
  // is only reported (`subscriptionLost`): upstream's answers decide whether the
  // account still serves.
  applyProfileData(accountIndex, profile) {
    const account = this.accounts[accountIndex];
    if (!account || !profile || profile.error) return;
    const plan = planOf(account);
    const tier = account.rateLimitTier;
    this.updatePlanMetadata(account, profile);
    if (typeof profile.email === 'string' && profile.email) account.email = profile.email;
    const name = safeLine(account.name, 64);
    const now = planOf(account);
    if (plan && profile.hasClaudeMax === false && profile.hasClaudePro === false) {
      // A reload puts back the plan the config row was signed in with, so the
      // same loss can be read again: keep when it was first seen.
      if (account.subscriptionLost) return;
      account.subscriptionLost = { plan, since: Date.now() };
      console.log(`[TeamClaude] Account "${name}": its OAuth profile no longer shows the Claude ${plan} plan — renew the plan or disable the account`);
    } else if (account.subscriptionLost && (profile.hasClaudeMax === true || profile.hasClaudePro === true)) {
      account.subscriptionLost = null;
      this.clearFamilyRefusalsForPlanChange(account);
      console.log(`[TeamClaude] Account "${name}": its OAuth profile shows the Claude ${now} plan again`);
    } else if (plan && now && (plan !== now || (tier && account.rateLimitTier !== tier))) {
      const label = (/** @type {string} */ p, /** @type {string|null} */ t) => `Claude ${p}${t ? ` (${safeLine(t, 64)})` : ''}`;
      console.log(`[TeamClaude] Account "${name}": plan changed from ${label(plan, tier)} to ${label(now, account.rateLimitTier)}`);
    }
  }

  /** Apply confirmed plan metadata from either an OAuth profile or a config reload.
   * @param {Record<string, any>} account @param {Record<string, any>} metadata */
  updatePlanMetadata(account, metadata) {
    const plan = planOf(account);
    let tierChanged = false;
    for (const field of ['organizationType', 'rateLimitTier', 'seatTier']) {
      if (metadata[field] == null) continue;
      tierChanged ||= account[field] !== metadata[field];
      account[field] = metadata[field];
    }
    for (const field of ['hasClaudeMax', 'hasClaudePro']) {
      if (metadata[field] != null) account[field] = metadata[field];
    }
    if (tierChanged || plan !== planOf(account)) this.clearFamilyRefusalsForPlanChange(account);
  }

  /** @param {Record<string, any>} account */
  clearFamilyRefusalsForPlanChange(account) {
    if (!Object.keys(account.familyRefusals).length) return;
    account.familyRefusals = Object.create(null);
    console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}": cleared usage-credit holds from its previous plan`);
  }

  /**
   * Store a backend account's own quota reading (see backend-quota.js). Kept
   * separate from the unified buckets: those are Anthropic's utilization model,
   * while this is whatever the provider publishes about itself.
   */
  applyBackendQuota(accountIndex, reading) {
    const account = this.accounts[accountIndex];
    if (!account || !reading || reading.error) return;
    account.quota.backend = reading;
  }

  /**
   * Mark an account as rate-limited for a given duration.
   */
  markRateLimited(accountIndex, retryAfterSeconds, now = Date.now()) {
    const account = this.accounts[accountIndex];
    if (!account) return;
    // Same guard as pauseAccount: a NaN hold would throttle the account with a
    // rateLimitedUntil that never compares as expired.
    if (!Number.isFinite(retryAfterSeconds) || retryAfterSeconds <= 0) return;
    // A 429 from a request already in flight must not turn an account in error
    // into a hold that lapses on its own.
    if (account.status === 'error') return;
    account.status = 'throttled';
    account.rateLimitedUntil = now + (retryAfterSeconds * 1000);
    // Marks when the hold was (re-)armed: a revalidation probe is allowed only
    // after throttleProbeFloorMs from here, so a probe that 429s again pushes
    // the next probe out by a full floor rather than hammering upstream.
    account.throttledAt = Date.now();
    console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" rate limited for ${retryAfterSeconds}s`);
    this._logRotation('rate_limited', account, `Rate limited for ${retryAfterSeconds}s`, 'rate_limited');
  }

  /**
   * Clear a rate-limit hold after live proof it no longer binds: any non-429
   * upstream response on a throttled account (a revalidation probe reaching
   * here, or a hold armed moments before traffic resumed). No-op otherwise.
   */
  clearRateLimited(accountIndex) {
    const account = this.accounts[accountIndex];
    if (!account || account.status !== 'throttled') return;
    account.status = 'active';
    account.rateLimitedUntil = null;
    account.throttledAt = null;
    console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" revalidated — rate limit no longer applies, back in rotation`);
  }

  /**
   * Whether a weekly reading still on the account is at its switch threshold,
   * and so could be what a stored `rejected` verdict is about: the shared
   * weekly, or a family bucket (a family-cap 429 that named no shared status
   * stores `rejected` too). Read when a probe clears a session reading on a
   * plan with no session window (see noteSessionWindow).
   * @param {any} account
   */
  _weeklyExplainsRejection(account) {
    const q = account.quota;
    return ['unified7d', 'unified7dSonnet', 'unified7dFable']
      .some(key => q[key] != null && q[key] >= this.thresholdFor(key, account));
  }

  /**
   * Whether the account's 5-hour reading is what holds it out of rotation: at
   * its switch threshold, or at its `maxUsage` cap (a bare 0 is a cap of 0, as
   * in capExceeded). Shared by the
   * two paths that remove such a reading on a plan with no session window.
   * @param {any} account
   */
  _sessionReadingGates(account) {
    const u = account.quota.unified5h;
    if (u == null) return false;
    if (u >= this.thresholdFor('unified5h', account)) return true;
    const cap = this.capFor('unified5h', account);
    return cap != null && u >= cap;
  }

  /**
   * Drop a stored upstream `rejected` verdict after live proof it no longer
   * binds — a usage-limit reset that landed. A quota re-read does not touch the
   * verdict, so without this the account would read `upstream-rejected` until
   * it went stale. No-op for any other verdict.
   * @param {number} accountIndex
   */
  clearUpstreamRejected(accountIndex) {
    const account = this.accounts[accountIndex];
    if (!account || account.quota.unifiedStatus !== 'rejected') return;
    account.quota.unifiedStatus = null;
    account.quota.unifiedStatusSeenAt = null;
    account.quota.unifiedStatusUntil = null;
    account.quota.unifiedStatusWindows = null;
    console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" upstream rejection cleared — it no longer applies`);
  }

  /**
   * Ensure an OAuth account's token is fresh, refreshing if needed.
   * Pass force=true to refresh regardless of expiry (e.g. after a 401).
   * Concurrent calls for the same account coalesce into a single refresh.
   */
  async ensureTokenFresh(accountIndex, force = false) {
    const account = this.accounts[accountIndex];
    // A third-party backend (`upstream` set) carries a DIFFERENT provider's
    // credential; the token endpoint here is Anthropic's, so refreshing would
    // hand that credential to a party it was never issued for. The prober and
    // the warmer already draw this line; this is the third caller that reaches
    // a credential, and the one the send path and the 401 retry go through.
    if (!account || account.type !== 'oauth' || !account.refreshToken || account.upstream) return;

    // Dead-token guard: a refresh token upstream already rejected (invalid_grant)
    // will be rejected every time, so retrying it only floods the OAuth endpoint
    // — observed live: 287 identical invalid_grant calls after two accounts' tokens
    // were invalidated (a `/login` elsewhere rotates the token and kills the copy
    // teamclaude holds). Paths that bypass availability checks keep calling this
    // (the quota prober refreshes every OAuth account regardless of status, and a
    // pinned request reaches here without _isAvailable), so marking the account
    // 'error' alone does not stop the retries. Keyed on the token VALUE, not the
    // status: the moment a DIFFERENT refresh token arrives (re-login, config
    // reload, updateAccountTokens) the guard lifts on its own.
    //
    // While it holds, the account must also READ as needing a re-login. A
    // re-import can hand updateAccountTokens a new access token alongside the
    // same dead refresh token; that path resets status to 'active', so without
    // this the access token's 401 would force a refresh that silently does
    // nothing here and the retry would relay the 401 to the client instead of
    // rotating to another account.
    if (account._deadRefreshToken && account._deadRefreshToken === account.refreshToken) {
      if (account.status !== 'error') {
        // A hold keeps its own reason: the guard is armed by the same refusal that set it.
        if (account.errorReason?.code === 'account_on_hold') account.status = 'error';
        else this._needsLogin(account, 'refresh_rejected', 'its refresh token was already rejected');
        console.error(`[TeamClaude] Account "${safeLine(account.name, 64)}" still holds a rejected refresh token — run: teamclaude login`);
      }
      return;
    }

    // The token endpoint answered 429: leave it alone until it said to come back
    // (or REFRESH_429_HOLD_MS when it did not say), forced or not. Without this a
    // request with an expired token asks once, its 401 forces another, and its
    // retry a third — every one of them refused, each one making it worse.
    // A kept 400/401/403 holds the token it was sent with in the same way, and
    // no other (see refreshHeldUntil).
    if (Date.now() < refreshHeldUntil(account)) return;

    if (!force && !isTokenExpiringSoon(account.expiresAt)) return;

    // A forced refresh answers a 401, but 401s arrive in bursts: every request
    // already in flight when the token went bad comes back rejected, and each
    // one would force its own refresh. Coalescing only covers refreshes that
    // OVERLAP — these arrive staggered, so they would rotate the refresh-token
    // family once per request and make the proxy the very "other holder
    // rotating the family" that causes this failure in the first place. A 401
    // for a token minted moments ago is stale news from a request sent before
    // the refresh landed, so trust the new token and let the caller retry with
    // it. Only an expiry-driven refresh (force=false) bypasses this — it isn't
    // reacting to a response and can't stampede.
    if (force && account._lastRefreshAt !== null
        && Date.now() - account._lastRefreshAt < this._forcedRefreshFloorMs) {
      return;
    }

    // Coalesce concurrent refreshes
    if (account._refreshPromise) return account._refreshPromise;

    account._refreshPromise = (async () => {
      console.log(`[TeamClaude] Refreshing token for account "${safeLine(account.name, 64)}"...`);
      // The token we SEND, captured before the await. A config reload or
      // `teamclaude import` (updateAccountTokens) can install newer tokens while
      // the grant is in flight; reading `account.refreshToken` afterwards would
      // attribute this call's outcome to the wrong token — marking the freshly
      // imported one dead on invalid_grant (locking the account out until a
      // re-login), or overwriting it with a result minted from the old family.
      const sent = account.refreshToken;
      const heldExpiry = account.refreshTokenExpiresAt;
      try {
        // Each provider mints tokens at its own endpoint with its own client
        // id, so the grant is dispatched by provider. Both return the same
        // { accessToken, refreshToken, expiresAt } shape, which is what lets
        // everything downstream stay provider-agnostic. The account's own
        // routing applies here too: a token refresh is that account's traffic.
        // The coordinator may answer with a token another install renewed
        // instead of calling `refresh` at all; either way the result lands the
        // same, below, and is persisted the same. Or with nothing: the token
        // is still good and another install is renewing it, so this one keeps
        // what it has and asks again on the next request.
        // `budgetMs`: how long the grant may take, from the coordinator holding
        // a lock that lapses (credential-sync.js); none means the default.
        // `minted`: the token endpoint answered this call, so the tokens are
        // known good. A coordinator answer taken from the store is not.
        let minted = false;
        const refresh = async (/** @type {{ budgetMs?: number }} */ opts = {}) => {
          const tokens = await this._refreshFns[providerOf(account)](sent, undefined, account.routing || null, opts);
          minted = true;
          // A rotation of the token held: its date is the earlier of the one
          // held and the one this response stated, never a later one.
          return withFamilyExpiry({ refreshTokenExpiresAt: heldExpiry }, tokens);
        };
        const newTokens = await this._refreshCoordinator(account, refresh, { force });
        if (newTokens == null) return;
        // A removal (the TUI, remove_account, a reload, a tombstone) can land while
        // the grant is in flight and renumber the fleet, so `accountIndex` may now
        // name a different account: persisting against it would write these
        // tokens into that account's config row. Everything below goes by the
        // refreshed account's CURRENT index; one no longer in the fleet has no
        // row to persist to (removeAccount leaves it at index -1).
        if (this.accounts[account.index] !== account) {
          console.log(`[TeamClaude] Discarding refresh result for account "${safeLine(account.name, 64)}" — it was removed while the refresh was in flight`);
          return;
        }
        if (account.refreshToken !== sent) {
          console.log(`[TeamClaude] Discarding refresh result for account "${safeLine(account.name, 64)}" — its tokens were replaced while the refresh was in flight`);
          return;
        }
        // Before the token changes: a token the coordinator took from the
        // store is not a rotation of ours, and brings its own date or none.
        const refreshTokenExpiresAt = expiryAfterReplacement(account, newTokens);
        account.credential = newTokens.accessToken;
        account.refreshToken = newTokens.refreshToken;
        account.expiresAt = newTokens.expiresAt;
        account.refreshTokenExpiresAt = refreshTokenExpiresAt;
        account._lastRefreshAt = Date.now();
        account._deadRefreshToken = null; // this token works; clear any stale guard
        account._refreshHeldUntil = null;
        account._refreshHeldToken = null;
        account._lastRefreshFailure = null;
        // Set before the listener runs: it is what lets the sync store them.
        account._minted = minted;
        console.log(`[TeamClaude] Token refreshed for account "${safeLine(account.name, 64)}"`);
        // By the account's index now, not the one this call was given: a
        // removal while the refresh was out renumbers it, and a reload that put
        // another login in its slot retires it to -1 (replaceAccount), whose
        // tokens must not be persisted onto the row the new login reads. The
        // listeners persist what they are handed, so they are handed the date
        // the account now holds (no key: none, and none is saved).
        if (account.index >= 0) this._onTokenRefresh?.(account.index, setRefreshTokenExpiry({ ...newTokens }, refreshTokenExpiresAt));
      } catch (/** @type {any} */ err) {
        console.error(`[TeamClaude] Token refresh failed for "${safeLine(account.name, 64)}": ${err.message}`);
        // Why, until a refresh succeeds: what the client is told when this
        // account then fails its request (the coordinator's reason, a 429).
        // Only while the account still holds the refresh token that was sent,
        // or when the failure leaves a hold that governs tokens that arrived
        // meanwhile too: a 429 (the hold on renewals below) or a routing
        // failure (markRoutingFailed, out of rotation). Any other failure of
        // the old token is not theirs, and their clients would be told the old
        // token's reason: the request in flight among them, which is answered
        // from this when the tokens that arrived have expired too.
        if (account.refreshToken === sent || err?.status === 429 || isRoutingFailure(err)) {
          account._lastRefreshFailure = { at: Date.now(), reason: safeLine(String(err?.message || err), 300), status: err?.status };
        }
        // The refresh never reached the token endpoint: the account's own
        // routing proxy is down. The forward that follows would fail the same
        // way, so hold the account out of rotation now rather than after it.
        if (isRoutingFailure(err)) this.markRoutingFailed(account.index);
        // Reserve 'error' (which drops the account from rotation until re-login)
        // for a GENUINE auth rejection: the refresh token itself is no longer
        // valid — revoked, or invalidated by an account/plan migration. A
        // transient failure (network, 5xx, timeout) must NOT sideline a healthy
        // account: keep its current token and retry on the next request. This is
        // what kept accounts wrongly "errored" after a momentary refresh blip.
        // Nor must a 400/401/403 that is not the token endpoint refusing the
        // token itself, such as a firewall's page (see isRefreshRejection).
        if (err.status === 429) {
          const holdMs = Number.isFinite(err.retryAfterMs) ? err.retryAfterMs : REFRESH_429_HOLD_MS;
          const until = Date.now() + holdMs;
          account._refreshHeldUntil = until;
          // Every token's, whatever an earlier kept 4xx held.
          account._refreshHeldToken = null;
          console.error(`[TeamClaude] Account "${safeLine(account.name, 64)}": the token endpoint asked to wait (429); no refresh before ${new Date(until).toISOString()}`);
        }
        const isAuthRejection = isRefreshRejection(err);
        // A 400/401/403 that keeps the token (a firewall's page, not the token
        // endpoint's refusal) used to end in 'error', so it was asked once. Kept,
        // it would be asked again by every request and every probe that selects
        // the account, each one re-sending the refresh token to whatever is
        // answering. Give it the same short hold as a 429 with no Retry-After,
        // but for the token that was SENT alone, keyed as the dead-token guard
        // below is: a different one, installed while this call was out or during
        // the hold (a sign-in, an import, a token another install renewed that
        // a sync pass took), is tried at once, and held in its turn if it is
        // kept too: an account has one kept hold at a time, so that one
        // replaces this one.
        if (!isAuthRejection && (err.status === 400 || err.status === 401 || err.status === 403)) {
          account._refreshHeldUntil = Date.now() + REFRESH_429_HOLD_MS;
          account._refreshHeldToken = sent;
          console.error(`[TeamClaude] Account "${safeLine(account.name, 64)}": the refresh was refused (${err.status}) without naming the token, which is not taken for dead; not sending it again for ${REFRESH_429_HOLD_MS / 1000}s`);
        }
        if (isAuthRejection) {
          // Remember WHICH token was rejected so we stop re-sending it (see the
          // dead-token guard above). A transient failure deliberately does not
          // arm this — that token may still be good. The token that was SENT,
          // not whatever the account holds now: the guard compares by value, so
          // a token imported mid-refresh stays untouched and gets its own try.
          account._deadRefreshToken = sent;
          if (account.refreshToken !== sent) {
            console.log(`[TeamClaude] Account "${safeLine(account.name, 64)}" received new tokens while its old refresh token was being rejected — keeping the new ones`);
            return;
          }
          if (err.appealUrl) {
            const { detail } = this._needsLogin(account, 'account_on_hold', `Your account is on hold and can't use Claude Code. View details or appeal: ${err.appealUrl}`, err.appealUrl);
            console.error(`[TeamClaude] Account "${safeLine(account.name, 64)}": ${detail}`);
          } else {
            // The endpoint's own reason tells an expired token (idle too long)
            // from a revoked or rotated one (a login elsewhere), which need
            // different follow-ups (#629). Bounded by oauthErrorSummary.
            const why = typeof err.oauthError === 'string' ? ` ${safeLine(err.oauthError, 140)}` : '';
            this._needsLogin(account, 'refresh_rejected', `upstream rejected its refresh token (${err.status}${why})`);
            console.error(`[TeamClaude] Account "${safeLine(account.name, 64)}" needs re-login (refresh token rejected) — run: teamclaude login`);
          }
          // Unlike markRefused, a hold found on refresh is reported to credential
          // sync: the refresh token itself was refused, as for a dead one.
          // A retired login (replaceAccount or removeAccount) has nothing to recover.
          if (account.index >= 0) this._onAccountError?.(account);
        }
      } finally {
        account._refreshPromise = null;
      }
    })();

    return account._refreshPromise;
  }

  /**
   * Set a callback to persist refreshed tokens to config.
   */
  onTokenRefresh(callback) {
    this._onTokenRefresh = callback;
  }

  /** Replace the refresh coordinator (see the constructor option). */
  setRefreshCoordinator(/** @type {(account: Record<string, any>, refresh: () => Promise<any>, info: { force: boolean }) => Promise<any>} */ fn) {
    this._refreshCoordinator = fn;
  }

  /** Set a callback told of every OAuth account that goes into error (needs a re-login). */
  onAccountError(/** @type {(account: Record<string, any>) => void} */ callback) {
    this._onAccountError = callback;
  }

  /** Set a callback told of every account that leaves the fleet (removeAccount). */
  onAccountRemoved(/** @type {(account: Record<string, any>) => void} */ callback) {
    this._onAccountRemoved = callback;
  }

  /**
   * Take an account out of rotation because upstream rejected its credential
   * and nothing in this process can repair it.
   *
   * For an OAuth account that is for good: `error` is the state selection
   * already skips and status already explains ("needs re-login"); a reload that
   * brings a new credential, or re-enabling the account, clears it.
   *
   * For an API key it is a cooldown. `error` had no way back for one — the
   * revalidation probe skips `error` and nothing else re-checks a key — so a
   * single 401 from a gateway whose own upstream was down benched a working
   * account until someone toggled it by hand, 22 hours in the report (#473).
   * The account is held instead, for longer each time it is rejected again
   * with no success in between (CREDENTIAL_REJECTED_COOLDOWNS_SECONDS), and the
   * first request after the hold is the retry. While held it is unavailable to
   * selection and to the probe alike, so the 401 loop `error` was introduced to
   * stop (#412) stays stopped: a revoked key is asked once per cooldown.
   *
   * Its own field rather than the 429 hold (`throttled`/rateLimitedUntil):
   * that one is lifted by any non-429 response and opened to the probe after a
   * minute, and a 401 is a non-429 response.
   *
   * @param {number} accountIndex
   * @param {string} why  one clause for the log line
   */
  markCredentialRejected(accountIndex, why) {
    const account = this.accounts[accountIndex];
    if (!account || account.status === 'error') return;
    if (account.type !== 'oauth') {
      // Requests already in flight when the first 401 landed come back with
      // their own. They are the same news, not further rejections, and counting
      // them would run one bad minute straight up to the longest cooldown.
      if (account.credentialRejectedUntil && Date.now() < account.credentialRejectedUntil) return;
      const steps = CREDENTIAL_REJECTED_COOLDOWNS_SECONDS;
      const seconds = steps[Math.min(account.credentialRejections || 0, steps.length - 1)];
      account.credentialRejections = (account.credentialRejections || 0) + 1;
      account.credentialRejectedUntil = Date.now() + seconds * 1000;
      const nth = account.credentialRejections > 1 ? `, ${account.credentialRejections} in a row` : '';
      console.error(`[TeamClaude] Account "${safeLine(account.name, 64)}" held out of rotation for ${seconds}s: ${why}${nth} — it will be retried after that; if it keeps failing, check the key in the config`);
      this.events.add({
        kind: 'auth', type: 'credential_rejected', provider: providerOf(account), account: account.name,
        reason: 'credential_rejected', message: `Key rejected, held out of rotation for ${seconds}s${nth}`,
      });
      return;
    }
    const { remedy } = this._needsLogin(account, 'credential_rejected', why);
    console.error(`[TeamClaude] Account "${safeLine(account.name, 64)}" taken out of rotation: ${why} — run: ${remedy}`);
    this._onAccountError?.(account);
  }

  /**
   * Put an OAuth account in 'error' and keep why beside it. Until now the
   * reason went to the server log only, so a status reader (the dashboard,
   * `status --json`, a remote client) saw a bare `error` and could not tell a
   * dead refresh token from a 401 on a refresh-less token, nor say when.
   * @param {Record<string, any>} account
   * @param {string} code  'refresh_rejected', 'credential_rejected', or an
   *   ACCOUNT_REFUSAL_CODES value (see markRefused)
   * @param {string} detail  one clause, no credential in it
   * @param {string|null} [link]  where upstream says to resolve it
   */
  _needsLogin(account, code, detail, link = null) {
    // A dead token on a refused account changes nothing the owner must do.
    if (isRefused(account)) return account.errorReason;
    // Logged on the transition only: a request that finds the account already
    // signed out is not a second sign-out.
    if (account.status !== 'error' || account.errorReason?.code !== code) {
      this.events.add({
        kind: 'auth', type: 'signed_out', provider: providerOf(account), account: account.name,
        reason: code, message: `Signed out: ${detail}`,
      });
    }
    account.status = 'error';
    account.errorReason = {
      code,
      detail,
      since: Date.now(),
      remedy: loginCommandFor(account),
      link,
    };
    return account.errorReason;
  }

  /**
   * Record a routing decision on the event log, beside the console line that
   * already says it. Account names only; `reason` is a short code.
   * @param {string} type
   * @param {Record<string, any>|null|undefined} account
   * @param {string} message
   * @param {string|null} [reason]
   */
  _logRotation(type, account, message, reason = null) {
    this.events.add({
      kind: 'rotation', type, provider: account ? providerOf(account) : null,
      account: account?.name ?? null, message, reason,
    });
  }

  /**
   * Take an account out of rotation over a refusal upstream gave about the
   * account itself (see account-refusal.js). Nothing here can repair it: once
   * the owner has resolved it upstream, a re-login brings the account back.
   * Takes the account the answer came for, not its index: a removal while the
   * request was out renumbers the rest.
   * @param {Record<string, any>} account
   * @param {{ code: string, message: string, link: string|null }} refusal
   */
  markRefused(account, { code, message, link }) {
    // It replaces a dead-token error: a re-login alone won't fix it.
    if (this.accounts[account.index] !== account || isRefused(account)) return;
    const { remedy } = this._needsLogin(account, code, message, link);
    console.error(`[TeamClaude] Account "${safeLine(account.name, 64)}" taken out of rotation: upstream refused it (${code}): ${safeLine(message, 300)} — once resolved, run: ${remedy}`);
  }

  /**
   * Update a specific account's OAuth tokens with ones from elsewhere: a
   * reload that found them changed on disk (which is how a `teamclaude login`
   * or `import` reaches the running proxy), or a token taken from callback.net.
   * Of the token fields it writes only those it is given: one left out keeps
   * the account's own, except the expiry, which goes with the access token.
   * @param {number} accountIndex
   * A different refresh token replaces the date its predecessor's expiry was
   * known by — with the one given, or with none (expiryAfterReplacement).
   * @param {{ accessToken?: string, refreshToken?: string, expiresAt?: number, refreshTokenExpiresAt?: number|null }} tokens
   */
  updateAccountTokens(accountIndex, { accessToken, refreshToken, expiresAt, refreshTokenExpiresAt }) {
    const account = this.accounts[accountIndex];
    if (!account || account.type !== 'oauth') return;

    // A long-lived account holds no refresh token, whatever arrives with the
    // access token, and so no date for one either.
    if (account.longLived) { refreshToken = undefined; account.refreshTokenExpiresAt = null; }
    else account.refreshTokenExpiresAt = expiryAfterReplacement(account, { refreshToken, refreshTokenExpiresAt });
    if (accessToken) account.credential = accessToken;
    if (refreshToken) account.refreshToken = refreshToken;
    // An expiry describes the access token it comes with: given an access
    // token without one, the account has no known expiry, as a restart from
    // the same entry would read it. Keeping the one it had could renew the
    // token on another token's schedule, with whatever refresh token the
    // account still holds.
    if (accessToken || expiresAt) account.expiresAt = expiresAt;
    // Tokens from elsewhere (the store, a reload from disk) were not minted here.
    account._minted = false;
    // A failed renewal of the tokens these replace no longer explains anything.
    account._lastRefreshFailure = null;
    // Nor does a lapsed plan restored from the last run: a sign-in may be on a
    // renewed one, and the next profile read reports the loss again if not.
    account.subscriptionLost = null;
    // Any error, a refusal (markRefused) included. This is where a sign-in
    // reaches a running proxy, by a reload or from the store, and a renewal
    // made elsewhere arrives the same way, with nothing to tell the two apart.
    // A trade-off: each time new tokens bring back an account upstream still
    // refuses, the first request sent to it is refused again and fails over
    // (the account leaves rotation again), and until then status shows it
    // active, without the refusal.
    // The 429 hold the error replaced goes with it, as on re-enabling
    // (setDisabled): nothing clears the hold of an account that is not
    // `throttled`, and once lapsed it read as a quota reset in the
    // all-unavailable revival (#760).
    if (account.status === 'error') {
      account.status = 'active';
      account.rateLimitedUntil = null;
    }
    console.log(`[TeamClaude] Updated tokens for account "${safeLine(account.name, 64)}"`);
    // What the account now holds, not what came in: the listener writes these
    // onto the account's config row, and a field left out would blank it there.
    this._onTokenRefresh?.(accountIndex, setRefreshTokenExpiry({
      accessToken: account.credential,
      refreshToken: account.refreshToken,
      expiresAt: account.expiresAt,
    }, account.refreshTokenExpiresAt));
  }

  /**
   * Add a new account at runtime.
   */
  addAccount(acctData) {
    const index = this.accounts.length;
    this.accounts.push(makeAccount(acctData, index, this.listener));
    return index;
  }

  /**
   * Put a different login in an account's place. A credentials file another
   * login was written over (its CLI signed in as someone else) still feeds the
   * same config row, so the slot keeps its position and its row, but nothing
   * learned about the login it held carries over: quota windows, session and
   * route pins, the learners, the rollover reading. The forgetting is
   * removeAccount's without the renumbering, and without its removal hook: the
   * old login did not leave the fleet, it only stopped being what this row's
   * file holds, so it gets no tombstone in the shared store.
   * @param {number} index
   * @param {Record<string, any>} acctData  the config entry with the file's credentials
   */
  replaceAccount(index, acctData) {
    if (index < 0 || index >= this.accounts.length) return;
    // Work already under way holds the old object and comes back through its
    // index: a probe's reading, a response's quota headers, a refresh. Retired
    // to an index nothing answers to, all of that lands nowhere instead of on
    // the login that took the slot.
    this.accounts[index].index = -1;
    if (this.accounts[index] === this._manualAccount) this._manualAccount = null;
    this.accounts[index] = makeAccount(acctData, index, this.listener);
    const forget = (/** @type {number} */ idx) => (idx === index ? null : idx);
    for (const map of [this.routePins, this.routeCursors, this._drainHolders]) {
      for (const [key, idx] of [...map.entries()]) if (idx === index) map.delete(key);
    }
    this.sessionTracker.remapAccounts(forget);
    this.burnRateLearner.remapAccounts(forget);
    this.outsideSpend.remapAccounts(forget);
    this.concurrencyLearner.remapAccounts(forget);
    if (this._currentObs) {
      const held = remapHeld(this._currentObs.unescaped, forget);
      this._currentObs = this._currentObs.idx !== index
        ? { ...this._currentObs, unescaped: held }
        : held ? { ...newObservation(), unescaped: held } : null;
    }
    this._rolloverHeldLogAt.clear();
  }

  /**
   * Remove an account by index.
   */
  removeAccount(index) {
    if (index < 0 || index >= this.accounts.length) return;
    const before = this.accounts[this.currentIndex] ?? null;
    const [removed] = this.accounts.splice(index, 1);
    if (removed === this._manualAccount) this._manualAccount = null;
    this._onAccountRemoved?.(removed);
    this.accounts.forEach((a, i) => a.index = i);
    // Work still holding the removed account (a request awaiting upstream, a
    // token refresh, a sync pass) reaches the manager by `account.index`. Left
    // at its old value, that index now names whichever account slid into the
    // slot, and a 401, a quota reading or new tokens would land on it. At -1 it
    // names no account, and every index-taking method already ignores one it
    // cannot find.
    removed.index = -1;
    if (this.currentIndex >= this.accounts.length) {
      this.currentIndex = Math.max(0, this.accounts.length - 1);
    } else if (this.currentIndex > index) {
      this.currentIndex--;
    }
    // Keep route pins pointing at the right account after the index shift: drop a
    // pin on the removed account, decrement pins that sat above it.
    for (const [name, idx] of [...this.routePins.entries()]) {
      if (idx === index) this.routePins.delete(name);
      else if (idx > index) this.routePins.set(name, idx - 1);
    }
    // Same for the selection cursors: a cursor on the removed account is dropped
    // so the route re-picks, and one above it follows the shift.
    for (const [name, idx] of [...this.routeCursors.entries()]) {
      if (idx === index) this.routeCursors.delete(name);
      else if (idx > index) this.routeCursors.set(name, idx - 1);
    }
    // Drain mode's holders likewise (see _drainIncumbent).
    for (const [key, idx] of [...this._drainHolders.entries()]) {
      if (idx === index) this._drainHolders.delete(key);
      else if (idx > index) this._drainHolders.set(key, idx - 1);
    }
    // And each provider's cursor. Left at its old number, one above the removed
    // account names the account above it: the next walk of a provider that does
    // not hold currentIndex re-seeds from there (see getActiveAccount), so its
    // traffic moved accounts on a removal that had nothing to do with it, and
    // status and the TUI named that account as its current one meanwhile. One on
    // the removed account is dropped, as a route's is, rather than handed to
    // whichever account slid into its slot: a provider without the shared slot
    // then re-picks on merit, and one that holds it goes by currentIndex, which
    // the neighbor rule above has placed.
    for (const [provider, idx] of [...this.providerCursors.entries()]) {
      if (idx === index) this.providerCursors.delete(provider);
      else if (idx > index) this.providerCursors.set(provider, idx - 1);
    }
    // Session pins are positions in the same list and shift the same way, and so
    // are the rollover observations hanging off them and off the current account.
    const remap = idx => (idx === index ? null : idx > index ? idx - 1 : idx);
    this.sessionTracker.remapAccounts(remap);
    this.burnRateLearner.remapAccounts(remap);
    this.outsideSpend.remapAccounts(remap);
    this.concurrencyLearner.remapAccounts(remap);
    // The observation names its account by index, so it follows the shift or
    // goes away with the account it described. Left behind, it would be read
    // against whichever account inherited the slot; its held roll the same.
    const moved = this._currentObs?.idx == null ? null : remap(this._currentObs.idx);
    if (this._currentObs) {
      // Renumbering is nobody's success, and it names the same account by a new
      // index, so everything but the two indices survives the shift: the stamp
      // saying whose reading this is, and the gen a request already in flight
      // against that account still confirms its stay on. The account that went
      // away is the only one whose roll the removal settles, so what it was
      // holding for the others moves onto a fresh reading. That reading names no
      // account and has no windows, which is evidence about nobody, while every
      // hold under it keeps its fleet and, on a preemption, its gen.
      const held = remapHeld(this._currentObs.unescaped, remap);
      this._currentObs = moved != null
        ? { ...this._currentObs, idx: moved, unescaped: held }
        : held ? { ...newObservation(), unescaped: held } : null;
    }
    // A removal that takes the account the cursor rests on leaves the cursor at
    // a neighbour, with a reading the rebuild left nameless. A reading the
    // removal merely renumbered keeps its own account, so it is offered
    // nothing.
    const landed = this.accounts[this.currentIndex] ?? null;
    if (landed && landed !== before && this._currentObs && this._currentObs.idx == null) {
      this._firstSightOn(this._currentObs, landed);
    }
    // A throttle key names an account by index, so the shift would point a live
    // entry at a different account. Not worth renumbering: the entries expire in
    // a minute and dropping them can only make the next held event report sooner.
    this._rolloverHeldLogAt.clear();
  }

  /**
   * Serialize persistable quota state for all accounts (no credentials), keyed
   * by account identity so it can be matched back after a restart.
   */
  exportQuotaState() {
    return this.accounts.map(a => {
      const quota = {};
      for (const f of PERSISTED_QUOTA_FIELDS) quota[f] = a.quota[f];
      const profile = {
        organizationType: a.organizationType,
        rateLimitTier: a.rateLimitTier,
        seatTier: a.seatTier,
        hasClaudeMax: a.hasClaudeMax,
        hasClaudePro: a.hasClaudePro,
        email: a.email,
        subscriptionLost: a.subscriptionLost,
        familyRefusals: Object.values(a.familyRefusals).map(({ family, model, reason, detail, since, count, until, armedAt }) =>
          ({ family, model, reason, detail, since, count, until, armedAt })),
      };
      const adaptive = {
        burnRate: this.burnRateLearner.export(a.index),
        concCap: this.concurrencyLearner.export(a.index),
      };
      // `provider` and `accountId` identify a Codex account, which has no
      // `accountUuid`: a row saved without them reads as Anthropic and stops
      // matching the account it was written for. Rows from an older version
      // therefore stop restoring Codex quota, which is re-learned from traffic.
      const outsideSpend = this.outsideSpend.export(a.index);
      // The local credit ledger (api-credit.js), only on an account with a
      // credit setting: a fleet without one writes the file it always wrote.
      const credit = exportCreditState(a);
      const rejected = a.status === 'error' && a.errorReason && PERSISTED_ERROR_CODES.has(a.errorReason.code)
        ? { ...a.errorReason, token: tokenFingerprint(a) } : null;
      return { id: a.id, accountUuid: a.accountUuid, accountId: a.accountId, userId: a.userId, provider: providerOf(a), orgUuid: a.orgUuid, orgName: a.orgName, name: a.name, profile, quota, adaptive, outsideSpend, ...(credit ? { credit } : {}), ...(rejected ? { rejected } : {}) };
    });
  }

  /**
   * Restore quota learned in a previous run. Matches saved entries to accounts
   * by entry id, else, for a row saved without one, by identity. Stale windows
   * are not special-cased here — _clearExpiredQuotas wipes any restored window
   * whose reset time has already passed on first use.
   */
  restoreQuotaState(saved) {
    if (!Array.isArray(saved)) return;
    for (const account of this.accounts) {
      // The entry id first, as affinity restores, so a restored pin is read
      // against the quota its own entry saved: a name changes with a relabel,
      // and sameIdentity accepts a row with no organization for the same
      // person's entry in another one.
      // A row saved with an id restores onto no other entry: sameIdentity can
      // match by name alone, and a new account can reuse a removed entry's name.
      const match = saved.find(s => typeof s?.id === 'string' && s.id === account.id && !distinctAccounts(s, account))
        ?? saved.find(s => !(typeof s?.id === 'string' && s.id) && sameIdentity(s, account));
      if (!match || !match.quota) continue;
      for (const f of PERSISTED_QUOTA_FIELDS) {
        const value = restoredQuotaValue(f, match.quota[f]);
        if (value != null) account.quota[f] = value;
      }
      unreadableWindows.set(account, new Set(/** @type {const} */ (['unified5h', 'unified7d', 'unified7dSonnet', 'unified7dFable'])
        .filter(key => match.quota[key] != null && account.quota[key] == null && account.quota[`${key}Reset`] != null)));
      // A state file written before updateQuota refused a limit that is not a
      // positive number can still hold one, and restoring it would hand the
      // NaN back to every reader. Such a pair was one refused reading, so it
      // is dropped whole, as updateQuota now drops one; the shared resetsAt
      // saved beside it is kept.
      if (account.quota.tokensLimit != null && !isPositiveLimit(account.quota.tokensLimit)) {
        account.quota.tokensLimit = null;
        account.quota.tokensRemaining = null;
      }
      if (account.quota.requestsLimit != null && !isPositiveLimit(account.quota.requestsLimit)) {
        account.quota.requestsLimit = null;
        account.quota.requestsRemaining = null;
      }
      for (const field of ['organizationType', 'rateLimitTier', 'seatTier', 'hasClaudeMax', 'hasClaudePro', 'subscriptionLost']) {
        if (match.profile?.[field] != null) account[field] = match.profile[field];
      }
      // One the config names wins: it is what the latest sign-in said.
      if (!account.email && typeof match.profile?.email === 'string' && match.profile.email) account.email = match.profile.email;
      account.familyRefusals = restoreFamilyRefusals(match.profile?.familyRefusals);
      this.burnRateLearner.restore(account.index, match.adaptive?.burnRate);
      this.outsideSpend.restore(account.index, match.outsideSpend);
      this.concurrencyLearner.restore(account.index, match.adaptive?.concCap);
      restoreCreditState(account, match.credit);
      this._restoreRejection(account, match.rejected);
      // We already know this account's weekly window, so it isn't "probing".
      if (account.quota.unified7dReset != null) account.probing = false;
    }
  }

  /**
   * Put an account back in 'error' over a token rejected in a previous run,
   * if it still holds that token; a new login since then clears it.
   * @param {Record<string, any>} account
   * @param {unknown} saved
   */
  _restoreRejection(account, saved) {
    const r = /** @type {Record<string, any>|null} */ (saved && typeof saved === 'object' ? saved : null);
    if (!r || !PERSISTED_ERROR_CODES.has(r.code) || r.token !== tokenFingerprint(account)) return;
    account.status = 'error';
    account.errorReason = {
      code: r.code,
      detail: typeof r.detail === 'string' ? safeLine(r.detail, 300) : '',
      since: Number.isFinite(r.since) ? r.since : Date.now(),
      remedy: loginCommandFor(account),
      link: null,
    };
    // As after the rejection itself: the dead refresh token is not sent again.
    if (r.code === 'refresh_rejected' && account.refreshToken) account._deadRefreshToken = account.refreshToken;
  }

  /**
   * Return a status summary of all accounts (safe to expose, no credentials).
   */
  // `sessionDetail` adds the per-session `sessions.items` array. Internal
  // callers stay aggregate-only unless requested; the HTTP endpoint applies
  // proxy.sessionDetail's default and the operator's explicit opt-out.
  getStatus({ sessionDetail = false } = {}) {
    // Sweep first: nothing else on the read path does, so an idle server kept
    // reporting a window whose reset had already passed — at its old percentage,
    // with a timestamp in the past — to `status --json`, anything scripted
    // against the endpoint, and the attached TUI, whose own refresh is a no-op
    // precisely because it trusts the server to have done this (#237).
    this.sweepExpiredQuotas();
    // And the extra-usage episodes, once, before any row is built: the per-row
    // `onExtraUsage` below is a plain read, so this is what keeps a "billing"
    // mark from outliving a window reset no request has walked past yet, and
    // what re-seats a cursor the fallback parked (see _sweepFallback). Before
    // `currentAccounts` is read, so the same payload reports the re-seated cursor.
    this._sweepFallback();
    const sessions = this.sessionTracker.stats(undefined, { detail: sessionDetail });
    const currentAccounts = {};
    // The same, by position in `accounts`. A name alone is ambiguous when one
    // address is both a pool's own login and a shared API key.
    /** @type {Record<string, number|null>} */
    const currentIndexes = {};
    const defaultTargets = {};
    for (const provider of new Set(this.accounts.map(a => providerOf(a)))) {
      const index = this._currentIndexForProvider(provider);
      currentAccounts[provider] = index == null ? null : this.accounts[index]?.name ?? null;
      currentIndexes[provider] = index ?? null;
      defaultTargets[provider] = this._routeTarget(null, provider);
    }
    // Drain mode's order, per provider, as the router will follow it (see
    // _drainQueue); null in every other mode. Names for the payload, and each
    // account's 1-based place in its own provider's queue for its row.
    const drainIndexes = this.distributionMode === 'drain' ? this._drainQueue() : null;
    /** @type {Record<string, string[]>|null} */
    const drainQueue = drainIndexes ? {} : null;
    if (drainIndexes && drainQueue) {
      for (const [provider, order] of Object.entries(drainIndexes)) {
        drainQueue[provider] = order.map(i => this.accounts[i].name);
      }
    }
    const drainRank = (/** @type {Record<string, any>} */ a) => {
      const at = drainIndexes?.[providerOf(a)]?.indexOf(a.index) ?? -1;
      return at >= 0 ? at + 1 : null;
    };
    return {
      currentAccount: this.accounts[this.currentIndex]?.name,
      currentAccounts,
      requestsPerMinute: this.traffic.rpm(),
      pacing: this.ramp.enabled,
      currentIndexes,
      defaultTargets,
      // Where a request no route claims lands right now — the same derivation
      // as each route's `target`, so a status reader need not assume "the
      // current account" when that account is blocked or outranked.
      defaultTarget: this._routeTarget(null),
      switchThreshold: this.effectiveThreshold,
      // The full table when one is configured, so status output can show the
      // per-bucket values rather than only the representative number.
      switchThresholds: typeof this.switchThreshold === 'object' && this.switchThreshold
        ? { ...this.switchThreshold } : null,
      // The knob as the server resolved it, defaults and clamps applied, so an
      // operator reading status sees the configuration the router is using.
      expiryRouting: { ...this.expiryRouting },
      affinity: { ...this.affinity },
      // The mode, and the last advisor request it mattered to: how many of the
      // accounts that could serve the request could also serve its advisor.
      // Null when the last advisor request found no difference between them.
      advisorEligibility: this.advisorEligibility,
      advisorNarrowing: this._advisorNarrowing ? { ...this._advisorNarrowing } : null,
      routes: this.getRoutes(),
      // `scoring` is adaptiveDistribution.scoring as the router holds it, in
      // every mode, so a reload's effect on it can be read here.
      sessions: { ...sessions, distribute: this.distributeSessions, mode: this.distributionMode, scoring: this.scoring, draining: this.drainingCount() },
      drainQueue,
      // Operator session pins, so a session held on one account is never a
      // mystery. Session ids are shortened unless sessionDetail is on, as the
      // rest of the session readout withholds them.
      sessionPins: this.sessionPins.list({ detail: sessionDetail }),
      // Empty outside adaptive mode, so the renderer needs no mode check of its
      // own and an older client simply sees nothing extra.
      adaptive: this._adaptiveStatsCached(),
      // When the whole fleet is out at once, and when the first account is
      // back (#550). Null until there are 48 hours of samples.
      fleetForecast: this.fleetForecastStatus(),
      // Why the forecast above is what it is, and how much of the pool it
      // covers, so a null reads as "still learning" or "nothing runs out".
      fleetForecastState: this.fleetForecastState(),
      // The week ahead from the same simulation: each account's state changes
      // and the pool's outages, at the measured load and a busier one.
      fleetTimeline: this.fleetTimelineStatus(),
      accounts: this.accounts.map(a => ({
        name: a.name,
        type: a.type,
        provider: providerOf(a),
        orgName: a.orgName || null,
        email: a.email || null,
        // A sign-in stored in the config does not reach such an account, so
        // the dashboard offers no "Sign in again" for it.
        credentialsFromFile: a.credentialsFromFile === true,
        // What the dashboard's account row names the account by: its plan,
        // and for a third-party backend the host it forwards to.
        plan: planLabel(a),
        backend: backendHost(a),
        priority: a.priority || 0,
        // Requests forwarded to this account in the last LOAD_WINDOW_MS: the
        // load mode's placement input, reported in every mode so an operator
        // can see the skew before switching to it.
        paced: a.paced,
        recentRequests: this.sessionTracker.recentRequestsFor(a.index),
        // The attached TUI spreads these fields onto its own account objects
        // and sorts its rows by this one, so without it `teamclaude attach`
        // draws array order beside a server TUI drawing the arrangement.
        displayOrder: a.displayOrder ?? null,
        disabled: a.disabled || false,
        // No new conversations here while those on it run on, and how many
        // are still on it: empty, and safe to disable or remove, at 0.
        cordoned: a.cordoned === true,
        ...(a.cordoned === true ? { cordonRemaining: this.cordonRemaining(a.index, sessions.knownPerAccount) } : {}),
        maxUsage: a.maxUsage ?? null,
        // The operator's end time for the account (accounts[].endsAt) as epoch
        // ms, so an outside tool can read back what the ranking is using.
        endsAt: a.endsAt ?? null,
        maxSpend: a.maxSpend ?? null,
        // Raw per-account override (issue #409), same shapes as the fleet-wide
        // field, so a remote reader (the attach-mode TUI, a status --json
        // consumer) can resolve it with the shared resolveSwitchThreshold
        // rather than only seeing this account's already-resolved default.
        switchThreshold: a.switchThreshold ?? null,
        allowExtraUsage: a.allowExtraUsage === true,
        preferExtraUsage: a.preferExtraUsage === true,
        // A last-resort account, held back from automatic selection until the
        // rest of the pool is dry and the reset redeemer has had its turn.
        afterResets: a.afterResets === true,
        // True while this account is the extra-usage fallback — serving past
        // its quota and billing for it. The one state `unavailable` alone
        // cannot tell apart from an account that is simply out.
        onExtraUsage: this.onExtraUsage(a.index),
        fallbackTier: this.fallbackTier(a),
        // The account's own egress proxy, password masked (describeRouting):
        // the status payload crosses process boundaries to the attach TUI and
        // `status --json`, and a credential has no business in either.
        routing: describeRouting(a.routing),
        status: a.status,
        // What put it in 'error' and what brings it back; null in every other state.
        errorReason: a.status === 'error' && a.errorReason ? { ...a.errorReason } : null,
        // The last refresh that worked, in this process (null until one has):
        // beside a refresh_rejected error it tells a token that died after
        // days idle from one rotated away by another client (#629).
        lastRefreshAt: a._lastRefreshAt ?? null,
        // When the refresh token lapses (epoch ms). Present only when it is
        // known: stated by the provider or the imported credential file
        // (#674), or the 30 days a Claude sign-in that stated none is given.
        ...(a.refreshTokenExpiresAt != null ? { refreshTokenExpiresAt: a.refreshTokenExpiresAt } : {}),
        // A `login --long-lived` account, with when its token lapses (epoch
        // ms, null when the entry states none). Present only on such an
        // account: it is why the row has no plan, no probe and no usage read,
        // and the date is what status counts down to the yearly re-login.
        ...(a.longLived === true ? { longLived: true, expiresAt: a.expiresAt ?? null } : {}),
        subscriptionLost: a.subscriptionLost ? { ...a.subscriptionLost } : null,
        // Why the account is out of rotation right now (null = it can serve).
        // Distinguishes a local threshold decision from an upstream rejection —
        // without it the two are indistinguishable in status output (#166).
        unavailable: this.unavailableReason(a),
        // This account's place in its provider's drainQueue, 1-based; null
        // outside drain mode or when it cannot serve right now.
        drainRank: drainRank(a),
        sessions: sessions.perAccount[a.index] || 0,
        knownSessions: sessions.knownPerAccount[a.index] || 0,
        // Shared-weekly pressure (model-agnostic), so the ordering the router
        // works from can be read off the payload. Computed whether or not the
        // knob is on: a measurement of the fleet, not a report of the feature's
        // state.
        pressure: this._expiryPressure(a),
        // Which model families those sessions are on, keyed by weekly bucket.
        // Omitted rather than sent empty when the account carries none, so the
        // renderer's "is there a breakdown" test stays a plain truthiness check.
        sessionsByBucket: sessions.perAccountBucket?.[a.index] || null,
        quota: { ...a.quota, outsideSpend: this.outsideSpendStatus(a), forecast: this.forecastStatus(a) },
        // `byBucket` is the one nested value under `usage`, so the shallow copy
        // that covers every flat counter beside it would hand the caller a live
        // reference into the account, leaving the payload half snapshot and half
        // window: its per-family figures would keep moving while every other
        // number on the same object stayed put. Every in-process reader today
        // serialises it straight away, so this holds a property rather than
        // fixing a live defect.
        usage: { ...a.usage, byBucket: copyBuckets(a.usage.byBucket) },
        rateLimitedUntil: a.rateLimitedUntil
          ? new Date(a.rateLimitedUntil).toISOString()
          : null,
        pausedUntil: a.pausedUntil && a.pausedUntil > Date.now()
          ? new Date(a.pausedUntil).toISOString()
          : null,
        entitlementDeniedUntil: a.entitlementDeniedUntil && a.entitlementDeniedUntil > Date.now()
          ? new Date(a.entitlementDeniedUntil).toISOString()
          : null,
        entitlementDenial: a.entitlementDenial ? { ...a.entitlementDenial } : null,
        familyRefusals: Object.values(a.familyRefusals ?? {}).map(r => ({
          family: r.family,
          model: r.model,
          reason: r.reason,
          detail: r.detail,
          until: r.until && r.until > Date.now() ? new Date(r.until).toISOString() : null,
          since: r.since,
          count: r.count,
        })),
        modelDenials: [...(a.modelDenials?.values() ?? [])].map(d => ({
          model: d.model,
          until: d.until && d.until > Date.now() ? new Date(d.until).toISOString() : null,
          detail: d.detail,
          since: d.since,
          count: d.count,
        })),
        routingFailedUntil: a.routingFailedUntil && a.routingFailedUntil > Date.now()
          ? new Date(a.routingFailedUntil).toISOString()
          : null,
        billingRejectedUntil: a.billingRejectedUntil && a.billingRejectedUntil > Date.now()
          ? new Date(a.billingRejectedUntil).toISOString()
          : null,
        billingHold: a.billingRejectedUntil && a.billingRejectedUntil > Date.now() ? a.billingHold : null,
        credentialRejectedUntil: a.credentialRejectedUntil && a.credentialRejectedUntil > Date.now()
          ? new Date(a.credentialRejectedUntil).toISOString()
          : null,
        // Prepaid API credit, present only with accounts[].credit. Built field
        // by field (creditView): the admin key behind it never leaves the account.
        ...(a.creditConfig ? { credit: this.creditStatus(a) } : {}),
      })),
    };
  }

  /**
   * The account's prepaid API credit as payloads carry it (see creditView), or
   * null without a credit setting. Turns the local ledger over to a new cycle
   * first, so a cycle that ended while nothing was served reads as such.
   * @param {Record<string, any>} account
   * @param {number} [now]
   */
  creditStatus(account, now = Date.now()) {
    if (!account?.creditConfig) return null;
    rollCreditCycle(account, now);
    return creditView(account, now);
  }

  /**
   * Apply a reloaded credit setting. A different admin key drops what the old
   * one read, its error and its backoff, so the new key is read at once and a
   * reading from another organization is never shown under it. A changed
   * amount or renewal day, or a removed setting, lifts a hold to the cycle's
   * end (markBillingRejected): it was worked out from the setting the operator
   * has just corrected. Any other reload leaves it: a reload also follows
   * edits that have nothing to do with this key, and the credit is still spent.
   * @param {number} accountIndex
   * @param {import('./api-credit.js').CreditConfig|null} credit
   */
  setCreditConfig(accountIndex, credit) {
    const account = this.accounts[accountIndex];
    if (!account) return;
    const old = account.creditConfig;
    if (account.billingHold === 'credit'
        && (!credit || credit.anchorDay !== old?.anchorDay || credit.amountMinor !== old?.amountMinor)) {
      this.clearBillingRejected(accountIndex);
    }
    const before = account.creditConfig?.adminKey ?? null;
    account.creditConfig = credit;
    if (!account.creditState) account.creditState = emptyCreditState();
    if ((credit?.adminKey ?? null) !== before) account.creditState.admin = null;
    if (!credit) account.creditState = emptyCreditState();
  }

  /**
   * The accounts the fleet forecast covers: Anthropic subscription accounts in
   * rotation (not disabled) that carry an entry id, which keys their history.
   * A Codex account is a separate pool, and an API key meters no window.
   */
  _fleetForecastAccounts() {
    return this.accounts.filter(a => providerOf(a) === DEFAULT_PROVIDER && isSubscriptionAccount(a) && !a.disabled && typeof a.id === 'string' && a.id);
  }

  /**
   * Take one quota-series sample per forecast account whose last one is at
   * least SAMPLE_INTERVAL_MS old, from the readings already held — never an
   * upstream call. An account the proxy has not read in its current windows
   * gets none. Then prune: samples past their age or cap, and the history of
   * any account no longer in the manager. Returns whether the series changed,
   * so the caller knows to write it.
   * @param {number} [now]
   */
  sampleQuotaSeries(now = Date.now()) {
    // A window whose reset has passed still holds its old reading until a
    // sweep clears it; sampled as-is, it would read as spend in the new window.
    this.sweepExpiredQuotas();
    let changed = false;
    for (const a of this._fleetForecastAccounts()) {
      /** @type {Record<string, any>} */
      const q = a.quota || {};
      if (q.unified7dSeenAt == null && q.unified5hSeenAt == null) continue;
      if (this.quotaSeries.record(a.id, {
        weekly: q.unified7d, weeklyResetAt: q.unified7dReset, fiveHour: q.unified5h, fiveHourResetAt: q.unified5hReset,
      }, now)) changed = true;
    }
    const live = this.accounts.map(a => a.id).filter(id => typeof id === 'string' && id);
    if (this.quotaSeries.prune(live, now)) changed = true;
    return changed;
  }

  /**
   * `fleetForecast` for status (#550): when every account is out at once and
   * when the first one is back, from the stored series. Null until the series
   * spans 48 hours, and when nothing runs out within the forecast horizon.
   * Signed-out accounts are left out. fleetForecastState says which.
   * @param {number} [now]
   */
  fleetForecastStatus(now = Date.now()) {
    return this._fleetForecastComputed(now).value;
  }

  /**
   * `fleetForecastState` for status: why the fleet forecast says what it says
   * (see FleetForecastReason) and how many accounts it covers. `eligible`
   * counts the signed-in Anthropic subscription accounts in rotation;
   * `covered` those of them with stored samples, which are the ones the
   * simulation runs on. A reader qualifies the forecast when covered falls
   * short of eligible.
   * @param {number} [now]
   * @returns {{ reason: import('./fleet-forecast.js').FleetForecastReason, covered: number, eligible: number }}
   */
  fleetForecastState(now = Date.now()) {
    return this._fleetForecastComputed(now).state;
  }

  /**
   * The forecast and its state, computed together and cached for a minute
   * per series revision: status is polled every few seconds, and the answer
   * moves in five-minute steps.
   * @param {number} now
   */
  fleetTimelineStatus(now = Date.now()) {
    return this._fleetForecastComputed(now).timeline;
  }

  /** @param {number} now */
  _fleetForecastComputed(now) {
    // The series object is part of the key: the server swaps in the one it
    // loaded from disk, whose revision can equal the empty one's.
    const series = this.quotaSeries;
    const key = `${series.revision}:${Math.floor(now / 60_000)}`;
    if (this._fleetForecastCache?.series === series && this._fleetForecastCache.key === key) return this._fleetForecastCache;
    // A signed-out account serves nothing until it is signed in again, so it
    // is not capacity; counting it would push the forecast later than the
    // pool can really go. Its stored samples still count towards the rates.
    const eligible = this._fleetForecastAccounts().filter(a => a.status !== 'error');
    const accounts = eligible.filter(a => this.quotaSeries.samples(a.id).length);
    // No prototype: the keys are entry ids, and `__proto__` is a valid one.
    /** @type {Record<string, import('./fleet-forecast.js').BucketThresholds>} */
    const thresholds = Object.create(null);
    for (const a of accounts) thresholds[a.id] = { weekly: this.thresholdFor('unified7d', a), fiveHour: this.thresholdFor('unified5h', a) };
    const input = {
      series: this.quotaSeries.all(),
      accounts: accounts.map(a => ({
        id: a.id, weekly: a.quota?.unified7d, weeklyResetAt: a.quota?.unified7dReset, fiveHour: a.quota?.unified5h, fiveHourResetAt: a.quota?.unified5hReset,
        weight: quotaTier(a).weight,
      })),
      thresholds,
      now,
    };
    const { forecast: value, reason } = forecastFleetWithReason(input);
    const base = fleetTimeline(input);
    const busier = base && fleetTimeline({ ...input, loadFactor: BUSIER_LOAD_FACTOR });
    /** @type {FleetTimelineStatus|null} */
    let timeline = null;
    if (base) {
      // Status names accounts, so the timeline does too; the id stays inside.
      const names = new Map(accounts.map(a => [a.id, a.name]));
      /** @type {Record<string, import('./fleet-forecast.js').AccountState[]>} */
      const byName = Object.create(null);
      for (const [id, states] of Object.entries(base.accounts)) byName[names.get(id) ?? id] = states;
      timeline = { from: base.from, to: base.to, accounts: byName, outages: base.outages, busier: { loadFactor: BUSIER_LOAD_FACTOR, outages: busier ? busier.outages : [] } };
    }
    // Accounts that wait for their first reading are a forecast still
    // learning; 'none' is left for a pool with nothing to forecast.
    const state = { reason: reason === 'none' && eligible.length ? /** @type {const} */ ('learning') : reason, covered: accounts.length, eligible: eligible.length };
    this._fleetForecastCache = { series, key, value, timeline, state };
    return this._fleetForecastCache;
  }

  /** Return per-account quota and fleet aggregates for status clients. */
  getQuotaSummary() {
    this.refreshExpiredQuotas();
    const now = Date.now();
    for (const a of this.accounts) rollCreditCycle(a, now);
    return buildQuotaSummary(this.accounts, now);
  }
}

/**
 * The plan an account is on, as a person names it: "Max 20x" or "Max 5x" from
 * the OAuth profile's rate-limit tier, else "Max" or "Pro", else the Codex
 * plan type ("Pro", "Plus"), else null. Display only; routing reads the
 * profile fields themselves.
 * @param {Record<string, any>|null|undefined} account
 * @returns {string|null}
 */
export function planLabel(account) {
  const tier = String(account?.rateLimitTier || '').toLowerCase();
  const max = /max_?(\d+)x/.exec(tier);
  if (max) return `Max ${max[1]}x`;
  if (account?.hasClaudeMax) return 'Max';
  if (account?.hasClaudePro) return 'Pro';
  const codex = account?.quota?.planType;
  if (typeof codex === 'string' && codex) return safeLine(codex.charAt(0).toUpperCase() + codex.slice(1), 24);
  return null;
}

/**
 * The host an API-key account forwards to when it names its own `upstream` —
 * a third-party backend (DeepSeek, z.ai, NanoGPT…) — so the dashboard can give
 * each backend its own tab. Only the hostname: an upstream URL may carry
 * credentials or a path the page has no business showing. Null for an
 * account on its provider's own upstream, and for OAuth accounts, whose
 * `upstream` is only ever a test or relay override.
 * @param {Record<string, any>|null|undefined} account
 * @returns {string|null}
 */
export function backendHost(account) {
  if (!account?.upstream || account.type === 'oauth') return null;
  try { return new URL(account.upstream).hostname.toLowerCase() || null; } catch { return null; }
}
