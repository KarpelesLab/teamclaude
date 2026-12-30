// Codex rate-limit headers.
//
// A Codex response carries its quota the way Anthropic does, just under a
// different spelling. The shape observed on a live response (values here are
// illustrative):
//
//   x-codex-primary-used-percent: 42
//   x-codex-primary-window-minutes: 10080
//   x-codex-primary-reset-at: <epoch seconds>
//   x-codex-secondary-used-percent: 0
//   x-codex-secondary-window-minutes: 0
//   x-codex-<name>-primary-used-percent: 0
//   x-codex-<name>-primary-window-minutes: 300
//   x-codex-<name>-secondary-window-minutes: 10080
//   x-codex-<name>-limit-name: <model family>
//
// Two things follow from that shape.
//
// First, limits arrive in FAMILIES: an unnamed one that is the account-wide
// limit, and named ones (carrying `-limit-name`) that are model-scoped — the
// direct counterpart of Anthropic's `7d_oi` Fable bucket.
//
// Second, `primary` and `secondary` are positions, not durations. The
// account-wide family above puts the 7-day window in `primary` while the
// model-scoped family puts a 5-hour window there. So windows are classified by
// their stated `window-minutes`, never by position — reading `primary` as
// "the 5h bucket" would file a weekly reading as a session one and rotate on
// the wrong number.

/** Window durations we recognise, in minutes, with a tolerance for rounding. */
const FIVE_HOUR_MINUTES = 300;
const SEVEN_DAY_MINUTES = 10080;
const WINDOW_TOLERANCE = 0.1;

const near = (value, target) => Math.abs(value - target) <= target * WINDOW_TOLERANCE;

/** The longest window each bucket accepts, in minutes. */
export const LONGEST_WINDOW_MINUTES = Object.freeze({
  fiveHour: Math.floor(FIVE_HOUR_MINUTES * (1 + WINDOW_TOLERANCE)),
  weekly: Math.floor(SEVEN_DAY_MINUTES * (1 + WINDOW_TOLERANCE)),
});

/**
 * The bucket a window of this many minutes belongs to, or null for any other
 * length — a monthly or hourly window is neither, and is dropped rather than
 * filed under the nearest one.
 *
 * @param {number} minutes
 * @returns {'fiveHour'|'weekly'|null}
 */
export function windowBucket(minutes) {
  return near(minutes, FIVE_HOUR_MINUTES) ? 'fiveHour'
    : near(minutes, SEVEN_DAY_MINUTES) ? 'weekly'
      : null;
}

const HEADER_RE = /^x-codex-(?:(.+)-)?(primary|secondary)-(used-percent|window-minutes|reset-at)$/;
const LIMIT_NAME_RE = /^x-codex-(.+)-limit-name$/;

/**
 * Group `x-codex-*` headers into families keyed by slug ('' for the
 * account-wide family), each holding its primary/secondary window readings.
 */
function collectFamilies(headers) {
  const families = new Map();
  const family = (slug) => {
    if (!families.has(slug)) families.set(slug, { slug, name: null, windows: {} });
    return families.get(slug);
  };

  for (const [rawKey, rawValue] of Object.entries(headers || {})) {
    const key = rawKey.toLowerCase();
    const value = String(rawValue ?? '').trim();
    if (value === '') continue;

    const named = LIMIT_NAME_RE.exec(key);
    if (named) { family(named[1]).name = value; continue; }

    const m = HEADER_RE.exec(key);
    if (!m) continue;
    const [, slug = '', position, field] = m;
    const w = (family(slug).windows[position] ??= {});
    if (field === 'used-percent') w.usedPercent = Number(value);
    else if (field === 'window-minutes') w.windowMinutes = Number(value);
    else w.resetAt = Number(value);
  }
  return families;
}

/**
 * One window reading: utilization as a 0-1 fraction, reset as ms epoch or
 * null, and the window's stated length in ms.
 *
 * @typedef {{utilization: number, resetAt: number|null, windowMs: number}} QuotaWindow
 */

/**
 * Turn one family's windows into `{ fiveHour, weekly }` readings, keyed by the
 * window's own duration rather than its primary/secondary position.
 *
 * A window with no `window-minutes`, a zero duration, or an unparseable
 * utilization is dropped: a zeroed window is how this API says "not
 * applicable", and treating that as 0% used would look like full headroom.
 *
 * @param {Record<string, {usedPercent?: number, windowMinutes?: number, resetAt?: number}>} windows
 * @returns {{fiveHour?: QuotaWindow, weekly?: QuotaWindow}}
 */
function classify(windows) {
  /** @type {{fiveHour?: QuotaWindow, weekly?: QuotaWindow}} */
  const out = {};
  for (const w of Object.values(windows)) {
    const minutes = Number(w.windowMinutes);
    const percent = Number(w.usedPercent);
    if (!Number.isFinite(minutes) || minutes <= 0) continue;
    if (!Number.isFinite(percent)) continue;

    const bucket = windowBucket(minutes);
    if (!bucket) continue;

    out[bucket] = {
      // Anthropic reports utilization as a 0-1 fraction and the rest of the
      // manager compares against `switchThreshold` in those units, so convert
      // here rather than teaching every consumer about percentages.
      utilization: percent / 100,
      // Epoch seconds upstream, milliseconds everywhere in this codebase.
      resetAt: Number.isFinite(w.resetAt) && w.resetAt > 0 ? w.resetAt * 1000 : null,
      windowMs: minutes * 60_000,
    };
  }
  return out;
}

/**
 * A parsed reading: the fields `account.quota` already uses, each present only
 * when the headers stated it.
 *
 * @typedef {object} CodexQuota
 * @property {number} [unified5h] Session-window utilization, 0-1.
 * @property {number} [unified5hReset] When that window resets, ms epoch.
 * @property {number} [unified5hWindowMs] That window's stated length, ms.
 * @property {number} [unified7d] Weekly-window utilization, 0-1.
 * @property {number} [unified7dReset] When that window resets, ms epoch.
 * @property {number} [unified7dWindowMs] That window's stated length, ms.
 * @property {{slug: string, name: string, utilization: number, resetAt: number|null}[]} [modelBuckets] Model-scoped weekly buckets.
 */

/**
 * Parse Codex rate-limit headers into the fields `account.quota` already uses.
 *
 * Returns only what the headers actually stated, so a caller can assign over
 * an existing quota without blanking readings this response did not mention.
 * An empty object means "this response carried no quota", which is normal:
 * the catalog fetch (`/models`) has none.
 *
 * @returns {CodexQuota}
 */
export function parseCodexQuota(headers) {
  const families = collectFamilies(headers);
  /** @type {CodexQuota} */
  const quota = {};

  const account = classify(families.get('')?.windows || {});
  if (account.fiveHour) {
    quota.unified5h = account.fiveHour.utilization;
    quota.unified5hWindowMs = account.fiveHour.windowMs;
    if (account.fiveHour.resetAt) quota.unified5hReset = account.fiveHour.resetAt;
  }
  if (account.weekly) {
    quota.unified7d = account.weekly.utilization;
    quota.unified7dWindowMs = account.weekly.windowMs;
    if (account.weekly.resetAt) quota.unified7dReset = account.weekly.resetAt;
  }

  // Model-scoped families. Their weekly reading is the family bucket, carried
  // alongside the name upstream gave it. Their 5-hour one is picked up below:
  // on a subscription it is the only 5h this API ever states.
  /** @type {QuotaWindow|null} */
  let scopedFiveHour = null;
  let scopedFiveHourMs = 0;
  for (const fam of families.values()) {
    if (!fam.slug) continue;
    const scoped = classify(fam.windows);
    // Tightest wins, so the reading is taken before the weekly guard below
    // drops a family that states a 5h window and no weekly one.
    if (scoped.fiveHour && (!scopedFiveHour || scoped.fiveHour.utilization > scopedFiveHour.utilization)) {
      scopedFiveHour = scoped.fiveHour;
    }
    // A less spent limit with a longer window may still gate after the
    // tightest one's window ends, so the reading is held for the longest.
    if (scoped.fiveHour && scoped.fiveHour.utilization > 0) scopedFiveHourMs = Math.max(scopedFiveHourMs, scoped.fiveHour.windowMs);
    if (!scoped.weekly) continue;
    (quota.modelBuckets ??= []).push({
      slug: fam.slug,
      name: fam.name || fam.slug,
      utilization: scoped.weekly.utilization,
      resetAt: scoped.weekly.resetAt,
    });
  }

  // A subscription's account-wide family states no 5-hour window at all: it
  // puts the 7-day one in `primary` and zeroes `secondary`, which classify()
  // drops, correctly, because a zero-length window is how this API says "not
  // applicable". The only 5h it states sits in a named family, and upstream
  // returns the same one whatever model was asked for — it is the account's
  // session window wearing a model's name. So fill the shared bucket from it
  // when the account-wide family left it empty, and never overwrite a reading
  // the account-wide family did give: a family bucket barring models it does
  // not meter would be the one-way ratchet the weekly buckets take such care
  // to avoid.
  if (quota.unified5h == null && scopedFiveHour) {
    quota.unified5h = scopedFiveHour.utilization;
    quota.unified5hWindowMs = Math.max(scopedFiveHour.windowMs, scopedFiveHourMs);
    if (scopedFiveHour.resetAt) quota.unified5hReset = scopedFiveHour.resetAt;
  }

  return quota;
}

/**
 * Is a window at or past its limit?
 *
 * Readings are 0-1 fractions here, and the comparison is `>=` because upstream
 * keeps counting once a window is past its limit: 104% arrives as 1.04. A
 * window the headers did not state is not spent — `classify` has already
 * dropped the unparseable and the zeroed.
 *
 * @param {number} [utilization]
 */
const isSpent = (utilization) => utilization != null && utilization >= 1;

/**
 * Which windows these headers report as spent — at or past their limit. Empty
 * when none are, including when the response carried no Codex quota at all.
 *
 * Anthropic names a spent bucket outright, as `…-status: rejected`. This API
 * publishes no status at all: it reports how much of each window is gone, and a
 * window at its limit is the same fact in the other spelling. That distinction
 * is what a 429 handler needs, because a spent window is durable — the account
 * cannot serve again until the window resets, so waiting out `retry-after` and
 * asking the SAME account again is futile, however momentary the 429 looked.
 *
 * Every family is read, not just the account-wide one. A subscription states
 * its only 5-hour window inside a NAMED family (see parseCodexQuota), so the
 * account-wide percentages alone would never show a spent session window; and a
 * model-scoped weekly bucket is spent on its own terms, whatever the
 * account-wide reading says.
 *
 * The labels name what is spent, for the log line that follows, and they keep
 * the two scopes apart: `5h` and `weekly` are windows the whole account shares,
 * while `<name> weekly` is one model family's bucket. The caller needs that
 * distinction (see isAccountWideCodexWindow), because only the first kind is a
 * reason to take the account out of rotation.
 *
 * @param {Record<string, string>} headers Rate-limit headers from the response.
 * @returns {string[]} One label per spent window, e.g. `['weekly']`.
 */
export function codexSpentWindows(headers) {
  const quota = parseCodexQuota(headers);
  const spent = [];
  if (isSpent(quota.unified5h)) spent.push('5h');
  if (isSpent(quota.unified7d)) spent.push('weekly');
  for (const bucket of quota.modelBuckets ?? []) {
    if (isSpent(bucket.utilization)) spent.push(`${bucket.name} weekly`);
  }
  return spent;
}

/**
 * Is this `codexSpentWindows` label a window the whole account shares?
 *
 * A model-scoped bucket is always labelled `<name> weekly`, so it can never
 * collide with the two bare labels. The scope matters to the 429 handler: a
 * spent account-wide window refuses every request, so the account is held; a
 * spent model bucket refuses one family only, and holding the account for it
 * would park a subscription that still serves every other model.
 *
 * @param {string} label One label from `codexSpentWindows`.
 */
export const isAccountWideCodexWindow = (label) => label === '5h' || label === 'weekly';

/** The subscription plan upstream reports, for status output. Null when absent. */
export function parseCodexPlanType(headers) {
  const value = headers?.['x-codex-plan-type'];
  return value ? String(value).trim() || null : null;
}

/**
 * The limit that metered this response, from `x-codex-active-limit`. Null when
 * absent.
 *
 * Upstream already spells it the way the usage probe keys `codexModelBuckets`,
 * so it is kept as sent: a live Pro account answered `premium` for every model,
 * and a Pro Lite account answered `base_model_inference` for `gpt-reserve`, the
 * key its probe files the `gpt-reserve` bucket under.
 *
 * @param {Record<string, string>} headers Rate-limit headers from the response.
 * @returns {string|null}
 */
export function parseCodexActiveLimit(headers) {
  const value = headers?.['x-codex-active-limit'];
  return value ? String(value).trim().toLowerCase() || null : null;
}

/**
 * The ChatGPT credits a Codex account holds: the prepaid balance upstream
 * bills once a plan window is spent, where a subscription without any answers
 * 429. `balance` is null when upstream did not state one (an unlimited
 * account, say).
 *
 * @typedef {{ hasCredits: boolean, unlimited: boolean, balance: number|null }} CodexCredits
 */

/**
 * One credits flag as a boolean, or null when it is neither. Headers spell it
 * `true`/`false` (or `1`/`0`); the usage payload sends a JSON boolean.
 *
 * @param {unknown} value
 * @returns {boolean|null}
 */
function creditFlag(value) {
  if (typeof value === 'boolean') return value;
  const text = String(value ?? '').trim().toLowerCase();
  if (text === 'true' || text === '1') return true;
  if (text === 'false' || text === '0') return false;
  return null;
}

/**
 * A credit balance as a non-negative number, or null when it is not one.
 * Upstream sends it as a decimal string (`"2500"`, `"12.5"`).
 *
 * @param {unknown} value
 * @returns {number|null}
 */
function creditBalance(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Normalise one credits reading, from either path. Null unless both flags are
 * stated: "no credits" and "we were not told" have different consequences
 * (the first stops the paid fallback, the second leaves it to upstream), so a
 * partial reading is dropped rather than read as none.
 *
 * @param {unknown} hasCredits
 * @param {unknown} unlimited
 * @param {unknown} balance
 * @returns {CodexCredits|null}
 */
export function codexCredits(hasCredits, unlimited, balance) {
  const has = creditFlag(hasCredits);
  const all = creditFlag(unlimited);
  if (has == null || all == null) return null;
  return { hasCredits: has, unlimited: all, balance: creditBalance(balance) };
}

/**
 * The credits a response's headers state, or null when it states none:
 *
 *   x-codex-credits-has-credits: true
 *   x-codex-credits-unlimited: false
 *   x-codex-credits-balance: 2500
 *
 * @param {Record<string, string>} headers Rate-limit headers from the response.
 * @returns {CodexCredits|null}
 */
export function parseCodexCredits(headers) {
  return codexCredits(
    headers?.['x-codex-credits-has-credits'],
    headers?.['x-codex-credits-unlimited'],
    headers?.['x-codex-credits-balance'],
  );
}

/**
 * Whether a credits reading says the account can be billed past its plan
 * limits right now.
 *
 * @param {{ hasCredits?: boolean, unlimited?: boolean }|null|undefined} credits
 */
export function codexCreditsSpendable(credits) {
  return !!credits && (credits.unlimited === true || credits.hasCredits === true);
}
