import { createWriteStream } from 'node:fs';
import { RESET_OPEN_TTL_MS } from './reset-readings.js';
import { gatingUtilization, familyLabel, heldFamilyRefusals, backendWindowsOver } from './model.js';
import { importCredentials, fetchProfile, formatMoney } from './oauth.js';
import {
  sameIdentity,
  findUpsertTarget,
  apiKeyNamed,
  updateAccountEntry,
  canUpsertOAuthAccount,
  oauthIdentityFields,
} from './identity.js';
import { configIndexFor, managerAccountFor, markAccountRemoved, markAccountAdded } from './account-pairing.js';
import { PROVIDERS, providerOf, isSubscriptionAccount, upstreamFor, canBillPastPlan } from './provider.js';
import { mintAccountId } from './account-id.js';
import { ACCOUNT_REFUSAL_CODES } from './account-refusal.js';
import { formatPercent, heldFableResets, heldResetCredits, showSessionRow, showWeeklyRow, unavailableLine, renderAccountDetails } from './status-renderer.js';
import { cacheUsageLabel, cacheUsageState } from './usage-label.js';
import { statusLabel } from './error-type.js';
import { resolveMaxUsage, resolveMaxSpendMinor, switchThresholdDiffs, modelLabel, EFFORT_SEP } from './model.js';
import { parseProxyUrl, proxyToUrl, describeProxy, describeSelfProxy, resolveUpstreamProxy, setUpstreamProxy, getUpstreamProxy, localListener, isSelfProxy } from './upstream-proxy.js';
import { describeRouting, parseRoutingUrl, routingToUrl, checkRouting } from './account-routing.js';
import { sanitizeText, safeLine } from './safe-text.js';
import { refreshTokenExpiryWarning, knownRefreshTokenExpiry, setRefreshTokenExpiry } from './refresh-token-expiry.js';
// The setting rules live in one module; the CLI, the MCP tools and this screen
// all read them from there, so they cannot drift apart (#426).
import { MAX_PROBE_SECONDS, ROUTE_COLORS } from './config-ops.js';
import { isLocalUpstream } from './provider.js';
import { hyperlink, clipboardSequence } from './osc.js';
/** @typedef {import('./login-flow.js').LoginPrompt} LoginPrompt */

// ── ANSI helpers ─────────────────────────────────────────────

const SPINNER = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'.split('');

// Repaint cadence.
//
// The spinner is drawn only alongside in-flight requests, so animating it while
// the proxy is idle wakes the process twice a second to redraw a frame nobody
// can tell apart from the last one. On a laptop that is enough to keep the
// machine from going to sleep (#134), which is a poor trade for animating
// nothing. Tick fast only while there is something to animate; otherwise tick
// slowly, just often enough that elapsed times and quota countdowns stay honest.
const SPIN_MS = 500;
const IDLE_TICK_MS = 5_000;
// Even when the composed frame is unchanged, repaint occasionally: the terminal
// is shared state, and anything that writes over it (a stray warning, a resumed
// job) would otherwise leave the screen corrupted until the next real change.
const FORCE_REPAINT_MS = 60_000;
// Longest quota-probe interval the settings screen accepts. Node's timers take
// a 32-bit millisecond delay: past 2,147,483 s setInterval overflows and fires
// every millisecond, which is a probe storm rather than a slow probe. A week
// is far under that and already longer than any quota window.
const ESC = '\x1b[';
const RESET = `${ESC}0m`;
const BOLD = `${ESC}1m`;
const DIM = `${ESC}2m`;
const REV = `${ESC}7m`;   // reverse video — used for the BIOS-style settings cursor

const bold = s => `${BOLD}${s}${RESET}`;
const dim = s => `${DIM}${s}${RESET}`;
const fg = (c, s) => `${ESC}${c}m${s}${RESET}`;
const green = s => fg(32, s);
const yellow = s => fg(33, s);
const red = s => fg(31, s);
const cyan = s => fg(36, s);
const gray = s => fg(90, s);
// The cache figures of a request line, by whether the cache held (#642).
const CACHE_PAINT = { hit: green, partial: yellow, miss: red, none: dim };

// Named foreground colors selectable per route (config `color`). Bright variants
// let a user distinguish several routes at a glance.
const NAMED_FG = {
  red: 31, green: 32, yellow: 33, blue: 34, magenta: 35, cyan: 36, white: 37,
  brightred: 91, brightgreen: 92, brightyellow: 93, brightblue: 94,
  brightmagenta: 95, brightcyan: 96,
};
// Ordered list of the plain names, offered in the editor prompt / help.
const isRouteColor = name => Object.prototype.hasOwnProperty.call(NAMED_FG, String(name || '').toLowerCase());
// A paint function for a route's color, falling back to cyan for blank/unknown.
const routeColorFn = name => {
  const code = NAMED_FG[String(name || '').toLowerCase()];
  return code ? (s => fg(code, s)) : cyan;
};

// Per-session coloring for the activity log: a stable color derived from the
// session id lets you tell concurrent sessions apart at a glance. Palette avoids
// red (error) and gray (timestamps); includes bright variants for separation.
const SESSION_FG = [36, 35, 34, 33, 94, 95, 96, 93, 92];
const SESSION_ID_LEN = 6; // first 6 hex chars — plenty to distinguish a handful
function sessionColorCode(sid) {
  let h = 0;
  for (let i = 0; i < sid.length; i++) h = (h * 31 + sid.charCodeAt(i)) >>> 0;
  return SESSION_FG[h % SESSION_FG.length];
}
// Fixed-width colored session label: the name Claude Code holds on disk for the
// session (see session-titles.js), else the short id. Blank-padded when there's
// no session (e.g. a telemetry request). One width for every row, named or not,
// keeps the columns after it aligned. Measured in display columns, not UTF-16
// units, so a CJK title takes the same room as an ASCII one.
// The id is a client header. Node's parser lets C1 bytes (U+009B is a CSI on
// its own) through, so only an id of the shape Claude Code actually sends is
// shown as-is; anything else is stripped down before it reaches the frame.
const SAFE_SID = /^[A-Za-z0-9._-]+$/;
const shortSid = sid => (SAFE_SID.test(sid) ? sid : safeLine(sid, 64) || '?').slice(0, SESSION_ID_LEN);
const sessionTag = (sid, title = null, width = SESSION_ID_LEN) =>
  sid ? fg(sessionColorCode(sid), rpad(truncate(title || shortSid(sid), width), width)) : ' '.repeat(width);

// Which quota-family bar (F7/S7) a route binds to, or null for a general route.
// Auto routes are named 'fable'/'sonnet'; a configured route is classified by its
// globs so e.g. `*fable*` sits next to the F7 bar.
const routeFamily = route => {
  const hay = `${route.name} ${(route.match || []).join(' ')}`.toLowerCase();
  if (/fable/.test(hay)) return 'fable';
  if (/sonnet/.test(hay)) return 'sonnet';
  return null;
};

// The inline ► for a route on an account: bold when it's the route's manual pin,
// plain when an eligible member, dim when the member is currently ineligible. The
// route's own color is kept in every case so the marker stays identifiable.
const routeGlyph = (paint, eligible, pinned) =>
  pinned ? bold(paint('►')) : eligible ? paint('►') : dim(paint('►'));

const ANSI_RE = /\x1b\[[0-9;]*m/g;
const strip = s => s.replace(ANSI_RE, '');

// What a composed line may still carry when it reaches the frame: the SGR
// colour this file adds, and nothing else that a terminal would act on. Every
// other escape form (an OSC 52 clipboard write, a CSI erase, a bare C0/C1
// control) came from a value that was not ours, and unlike sanitizeText this
// keeps the colour, so it can run on a line after it has been painted.
// Alternatives, in order: SGR (kept), OSC through its BEL/ST terminator, any
// other CSI, any remaining control or format character.
const NON_SGR_CONTROL = /(\x1b\[[0-9;]*m)|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]|\p{C}/gu;
export const scrubLine = s => String(s).replace(NON_SGR_CONTROL, (m, sgr) => sgr || '');
const SGR_AT = /\x1b\[[0-9;]*m/y;   // sticky: "an SGR starting exactly here"

// Terminal display width of one code point: 0 for combining and zero-width
// marks, 2 for East Asian wide/fullwidth characters and emoji, 1 otherwise.
// A compact subset of Unicode's East_Asian_Width and combining ranges, enough
// to keep the account table aligned for CJK and accented names without a full
// property database. It does not resolve emoji ZWJ sequences, so a multi-part
// emoji is counted per component; names rarely contain those.
function charWidth(cp) {
  if (cp === 0) return 0;
  if (
    (cp >= 0x0300 && cp <= 0x036f) || (cp >= 0x0483 && cp <= 0x0489) ||
    (cp >= 0x0591 && cp <= 0x05bd) || (cp >= 0x0610 && cp <= 0x061a) ||
    (cp >= 0x064b && cp <= 0x065f) || (cp >= 0x0e31 && cp <= 0x0e3a) ||
    cp === 0x200b || (cp >= 0x200d && cp <= 0x200f) ||
    (cp >= 0x20d0 && cp <= 0x20ff) || (cp >= 0xfe00 && cp <= 0xfe0f)
  ) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) || (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) return 2;
  return 1;
}

// Visible terminal width of a string: ANSI escapes stripped, then each code
// point measured by charWidth. Replaces a bare .length, which miscounts CJK
// (1 unit, 2 columns) and combining marks (1 unit, 0 columns) and so would
// misalign the table for non-ASCII names.
export function displayWidth(s) {
  let w = 0;
  for (const ch of strip(s)) w += charWidth(ch.codePointAt(0));
  return w;
}
const vw = displayWidth;

function rpad(s, w) {
  const gap = w - vw(s);
  return gap > 0 ? s + ' '.repeat(gap) : s;
}

// Split a comma-separated input (route globs / account names) into trimmed,
// non-empty tokens. Shared by the routes editor prompts.
function splitCsv(value) {
  return (value || '').split(',').map(s => s.trim()).filter(Boolean);
}

/** Truncate a string with ANSI codes to at most w display columns, then reset. */
export function truncate(s, w) {
  let width = 0;
  let out = '';
  let i = 0;
  while (i < s.length) {
    if (s[i] === '\x1b') {
      // Only a well-formed SGR is copied through. Copying "ESC up to the next
      // m" carried an erase or a clipboard write into the frame whole.
      SGR_AT.lastIndex = i;
      const m = SGR_AT.exec(s);
      if (m) { out += m[0]; i += m[0].length; continue; }
      i++; continue;
    }
    const cp = s.codePointAt(i);
    // A stray control (BEL, a C1 byte) is dropped, not drawn.
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) { i++; continue; }
    const cw = charWidth(cp);
    // A wide glyph that would cross the limit is dropped whole rather than split;
    // the one leftover column is filled by the caller's padding.
    if (width + cw > w) break;
    const len = cp > 0xffff ? 2 : 1;
    out += s.slice(i, i + len);
    width += cw;
    i += len;
  }
  return out + RESET;
}

// Quota bar width bounds: narrow enough that a `2d14h` label still fits, wide
// enough that a very wide terminal doesn't turn the row into one long bar.
const BAR_MIN = 5;
const BAR_MAX = 20;

// Floor for the account name column. It grows past this toward the longest name
// when the row has width to spare, but never drops below it, so a narrow
// terminal lays the table out exactly as it did before the column could grow.
const NAME_MIN = 12;
// Providers in declaration order: the order rows and panes are drawn in.
const PROVIDER_ORDER = Object.keys(PROVIDERS);
// Two provider pools side by side: the gutter between the panes.
const PANE_GUTTER = ' │ ';
// Pane bars: at least wide enough for `10h23m`, and past that only once every
// name is whole. From there they grow to BAR_MAX, as the list's bars do: a
// narrower cap left a 600-column terminal drawing 12-column bars beside
// hundreds of blank columns.
const PANE_BAR_FLOOR = 8;
// The narrowest a list draws both shared bars in, full width and in a pane.
const LIST_MIN = 70;
const PANE_MIN = 62;

// Clear space the centred version label needs on each side before it is drawn
// at all. Below that it reads as a collision with the title or the port block,
// so the whole label is dropped rather than squeezed.
const HEAD_GAP = 2;

// Where an account sits in the list the operator arranged — the sort key behind
// _displayOrder, written by _doMoveAccount and by nothing else.
//
// An account with no `displayOrder` has never been placed: every account on a
// config that predates the field, and every account added since the last
// arrangement. Those list after every account that has one, which is where a
// new account already appeared back when this list was array order — so the
// answer to "where does the one I just logged in with go" does not change with
// the feature, and there is nothing to migrate.
const listRank = (/** @type {any} */ a) => (Number.isFinite(a?.displayOrder) ? a.displayOrder : Infinity);

// How the account list is ordered inside each provider group (`accountSort`).
// `arranged` is the operator's own order (listRank). Each of the others puts
// the account whose window ends soonest first, so quota that is about to
// expire unspent is at the top of the list.
//
// The window each sort reads. S7 and F7 are the family's own weekly bucket
// where the account has one, else the all-models weekly, which is what governs
// that family on such an account — the rule quota-summary.js resolves a
// family's window by.

// The window the weekly sorts read, backend windows included (a backend row
// draws these same resets). A live window without a reset stays unknown: it
// does not fall through to the monthly one, which the row draws separately.
const weeklyResetOf = (/** @type {any} */ q) => {
  if (q.unified7dReset != null) return q.unified7dReset;
  const bw = q.backend?.windows;
  const weekly = bwLive(bw?.weekly);
  if (weekly) return weekly.resetAt;
  return bwLive(bw?.monthly)?.resetAt;
};
/** @type {Record<string, (q: any) => any>} */
const SORT_RESET = {
  'session-reset': q => q.unified5hReset ?? bwLive(q.backend?.windows?.fiveHour)?.resetAt,
  'weekly-reset': weeklyResetOf,
  'sonnet-reset': q => (q.unified7dSonnet != null ? q.unified7dSonnetReset : weeklyResetOf(q)),
  'fable-reset': q => (q.unified7dFable != null ? q.unified7dFableReset : weeklyResetOf(q)),
};
export const ACCOUNT_SORTS = ['arranged', ...Object.keys(SORT_RESET)];
/** @type {Record<string, string>} */
const ACCOUNT_SORT_LABELS = {
  arranged: 'arranged',
  'session-reset': 'session reset',
  'weekly-reset': 'weekly reset',
  'sonnet-reset': 'S7 reset',
  'fable-reset': 'F7 reset',
};

// The sort key: when the window resets. No reading (an API-key account, one
// that has not reported, a five-hour window nothing has opened) and a reset
// that has already passed both sort last: the second is a window that has just
// started over, so its next reset is the one furthest away.
const resetRank = (/** @type {any} */ t, /** @type {number} */ now) => (Number.isFinite(t) && t > now ? t : Infinity);

// How long a reorder waits after the last move before it is written. Longer
// than a terminal's key-repeat interval, so a held arrow is one write; short
// enough that the file is current by the time anyone looks at it.
const ORDER_SAVE_DELAY_MS = 400;

// Which bars a row draws: the subscription buckets (Ses/Wk, plus the S7/F7
// family bars) for a subscription or any unified reading; the same slots filled
// from the probed windows (plus Mon) for a third-party backend; else the
// metered Tok/Req pair an API-key account reports. The account row budget is
// drawn per category (#234): the three kinds of row share no bar, so sizing a
// backend row for the family bars it never draws — or a Claude row for a
// backend's Mon bar — only leaves the others short of the edge.
function rowCategory(/** @type {any} */ account) {
  const q = account.quota;
  if (isSubscriptionAccount(account) || q.unified5h != null || q.unified7d != null || q.unified7dSonnet != null || q.unified7dFable != null) return 'unified';
  if (q.backend?.windows != null) return 'backend';
  return 'metered';
}

// Families this account can't serve right now: a family whose own weekly bucket
// is over the switch threshold is barred from that model while the account is
// otherwise active. Shared by the row renderer (which draws the `⊘` tag) and the
// column layout (which reserves the width that tag needs).
// `threshold` is a number, or a per-bucket lookup (bucket → number) so a family
// is judged against its OWN configured threshold rather than the global one.
/**
 * Short row tag for an account that bills real money past its plan limits: the
 * month-to-date amount once something has actually been billed (`$14.35`), `$`
 * while it merely can be, '' when it cannot. With a money cap configured
 * (accounts[].maxSpend) the cap trails it, `$14.35/20`, so the row shows how
 * much of the budget is gone without a trip to the status screen. ASCII on
 * purpose — the row is width-budgeted to the cell, and a glyph whose width
 * varies by terminal would push it past the edge; the budget takes this tag's
 * width from the same call, so a longer amount widens the column, never the row.
 *
 * Deliberately not shown for an account that spent earlier and has since been
 * switched off: the row reports what rotating onto this account costs now, and
 * the status screen carries the fuller history.
 *
 * @param {any} quota
 * @param {number | null} [maxSpend] the account's accounts[].maxSpend, if any
 */
export function spendTag(quota, maxSpend = null) {
  const spend = quota?.spend;
  if (!spend?.enabled) return '';
  const used = spend.usedMinor || 0;
  const capMinor = resolveMaxSpendMinor(maxSpend, spend);
  const cap = capMinor == null ? '' : `/${compactMoney(capMinor, spend)}`;
  if (used <= 0) return `$${cap}`;
  return `${formatMoney({ ...spend, limitMinor: null })}${cap}`;
}

// `20` for a whole-unit cap, `12.5` otherwise: the cap is the operator's own
// round number, so the cents that formatMoney always carries would only be
// noise after the slash.
/** @param {number} minor @param {{ exponent?: number } | null | undefined} spend */
function compactMoney(minor, spend) {
  return String(minor / 10 ** (spend?.exponent ?? 2));
}

// The type column: the auth kind (7 columns), or the provider in a mixed pool.
// The row and the width budget both take its width from here.
function typeColumn(/** @type {any[]} */ accounts) {
  /** @type {Set<keyof typeof PROVIDERS>} */
  const pooled = new Set(accounts.map(providerOf));
  const mixed = pooled.size > 1;
  return { mixed, width: mixed ? Math.max(...[...pooled].map(id => PROVIDERS[id].label.length)) : 7 };
}

/**
 * Short row tag for an account holding free Codex rate-limit reset credits:
 * `RC1` for one, `RC2` for two, '' for none. ASCII for the same reason spendTag
 * is — the row is budgeted to the cell, and a glyph whose width varies by
 * terminal pushes it past the edge.
 *
 * The number is what the account HOLDS. It is deliberately not the number that
 * could be redeemed right now: only the detail rows say whether a given credit
 * is supported by the plan, and they cost a request nobody should make to draw
 * a badge. See codex-reset-credits.js.
 *
 * A reading older than RESET_CREDIT_MAX_AGE_MS draws nothing: the row has no
 * room to say how old the count is, so past the point where it stops being
 * worth anything the honest tag is no tag.
 *
 * Claude Fable resets (heldFableResets) count apart as `FR<n>`: they give back
 * only what Fable used, so `RC` keeps meaning a reset that puts every model
 * back. An account holding both reads `RC1 FR2`.
 *
 * @param {Record<string, any>|null|undefined} quota
 * @param {number} [now]  ms epoch the reading's age is measured from
 */
export function resetCreditTag(quota, now = Date.now()) {
  const available = heldResetCredits(quota, now);
  const fable = heldFableResets(quota, now);
  const general = available - fable;
  return [general ? `RC${general}` : '', fable ? `FR${fable}` : ''].filter(Boolean).join(' ');
}

/**
 * Short row tag for the extra-usage fallback (`accounts[].allowExtraUsage`):
 * `xu!` while the account is serving past its quota and billing for it, `xu`
 * while it is merely allowed to, '' otherwise. Same shape and colours as the
 * money tag beside it, for the same width-budget reason.
 * @param {boolean} allowed
 * @param {boolean} serving
 */
export function extraUsageTag(allowed, serving) {
  if (serving) return 'xu!';
  return allowed ? 'xu' : '';
}

/**
 * Short row tag for an API-key account's prepaid credit (accounts[].credit):
 * what is left, `$176.55 left`, or once the spend has gone past the amount, by
 * how much, `$12.30 over` (nothing is left of the included credit). A `~` in
 * front marks the local estimate — only traffic through this proxy, so at most
 * that much is left — a trailing `?` an estimate missing replies it could not
 * price, and a trailing `!` a cost-report read that is failing while the last
 * good reading is shown. Before the first reading: `cr ?`, or `cr key!` /
 * `cr err` when the read is failing (credential / anything else). ASCII, like
 * spendTag, and short, so the width budget can count it on a narrow row; the
 * wording in full is on the status line and the dashboard. The days to the
 * reset ride on the Cr bar's countdown, not here.
 * @param {any} credit  a creditView (api-credit.js), or null
 */
export function creditTag(credit) {
  if (!credit) return '';
  if (credit.remainingMinor == null) return credit.error ? (credit.error.kind === 'credential' ? 'cr key!' : 'cr err') : 'cr ?';
  const money = (/** @type {number} */ minor) => formatMoney({ usedMinor: minor, limitMinor: null, currency: credit.currency, exponent: credit.exponent ?? 2 });
  const est = credit.source === 'local' ? '~' : '';
  const flags = `${credit.incomplete ? '?' : ''}${credit.error ? '!' : ''}`;
  if (credit.exceededMinor > 0) return `${est}${money(credit.exceededMinor)} over${flags}`;
  return `${est}${money(credit.remainingMinor)} left${flags}`;
}

/** The tag's color: red once nothing is left or nothing could be read, yellow
 * while the figure is short of something, cyan otherwise (a reserve, like RC).
 * @param {any} credit */
function creditColor(credit) {
  if (credit.remainingMinor == null) return credit.error ? red : dim;
  if (credit.remainingMinor <= 0) return red;
  return credit.error || credit.incomplete ? yellow : cyan;
}

// What a blocked bucket's bar label reads instead of its name: the same width
// as the label it replaces (`Wk `, `Mon`, `S7`, `F7`), so marking the bar costs the
// row nothing and the trailing `⊘` tag is only needed for a bar the row does
// not draw.
/** @type {Record<string, string>} */
const BLOCKED_MARKS = { Wk: '⊘Wk', Mon: '⊘Mo', Sonnet: '⊘S', Fable: '⊘F' };
// The quota key behind each family bar (S7, F7).
/** @type {Record<string, string>} */
const FAMILY_BAR_KEYS = { Sonnet: 'unified7dSonnet', Fable: 'unified7dFable' };

export function blockedFamilies(quota, threshold) {
  const at = typeof threshold === 'function' ? threshold : () => threshold;
  // A spent shared weekly bars every model, not one family: the router gates
  // all traffic on it. Naming a family here blamed the wrong bucket (a row at
  // Wk 100% / F7 83% read `⊘ Fable`), so the tag names the bucket instead.
  if (quota.unified7d != null && quota.unified7d >= at('unified7d')) return ['Wk'];
  // A backend's weekly or monthly window bars every model the same way. Its
  // five-hour window is the Ses bar's to show, as a unified one is.
  const backend = backendWindowsOver(quota, at)
    .flatMap(w => (w.bucket === 'backendWeekly' ? ['Wk'] : w.bucket === 'backendMonthly' ? ['Mon'] : []));
  if (backend.length) return backend;
  const out = [];
  for (const [label, key] of [['Sonnet', 'unified7dSonnet'], ['Fable', 'unified7dFable']]) {
    if (quota[key] == null) continue;      // family not metered separately here
    // Compared against gatingUtilization — the value the ROUTER gates on — not
    // against the family bucket alone. Family spend meters into the shared
    // weekly too, so an account under its family cap can be over the shared one
    // and unable to serve that family at all (#175). This tag displays a routing
    // decision, so deriving it a second way here would be a copy that drifts.
    const gating = gatingUtilization(quota, key);
    if (gating != null && gating >= at(key)) out.push(label);
  }
  return out;
}

/**
 * blockedFamilies, plus the families the account's plan wants usage credits
 * for (AccountManager.markFamilyRefused): barred the same way, so marked the
 * same way, `⊘F` on the Fable bar or a `⊘` tag. A spent shared weekly
 * already bars every family and stays the one mark.
 * @param {any} account  a live account or a status payload row
 * @param {number|((key: string) => number)} threshold
 * @param {number} [now]
 */
export function barredFamilies(account, threshold, now = Date.now()) {
  const out = blockedFamilies(account.quota, threshold);
  if (out.includes('Wk')) return out;
  for (const family of heldFamilyRefusals(account.familyRefusals, now)) {
    const label = familyLabel(family);
    if (!out.includes(label)) out.push(label);
  }
  return out;
}

// Matches THRESHOLD_BUCKET_LABELS in status-renderer.js — same short names on
// both surfaces, so an operator moving from `teamclaude status` text to the
// live TUI (or attach mode) sees the identical tag rather than relearning it.
/** @type {Object<string, string>} */
const THRESHOLD_TAG_LABELS = {
  unified5h: '5h', unified7d: '7d', unified7dSonnet: 'sonnet', unified7dFable: 'fable',
  tokens: 'tokens', requests: 'requests',
};

/**
 * "switch at 100%" / "switch 7d 90%, fable 80%" — the account's OWN
 * switchThreshold (issue #409), or '' when it has none or every override it
 * carries merely repeats what the fleet already resolves to (see
 * switchThresholdDiffs). `fleetFor(bucket)` is the fleet-only lookup —
 * `this.am.thresholdFor(bucket)` with no account arg, which both AccountManager
 * and RemoteAccountManager answer identically, so attach mode reads the same
 * tag the live server would show.
 * @param {any} account
 * @param {(bucket: string) => number} fleetFor
 */
export function switchThresholdTag(account, fleetFor) {
  const diffs = switchThresholdDiffs(account?.switchThreshold, fleetFor);
  if (!diffs.length) return '';
  const parts = diffs.map(({ bucket, value }) => {
    const label = bucket === 'default' ? 'at' : (THRESHOLD_TAG_LABELS[bucket] || bucket);
    return `${label} ${formatPercent(value)}`;
  });
  return `switch ${parts.join(', ')}`;
}

/**
 * "via socks5h://alice:***@host:1080" — the account's OWN egress proxy, or ''
 * when it has none: the fleet path is the default and earns no tag. The live
 * TUI reads the parsed object the manager holds; an attached dashboard reads
 * the already-masked string the status payload carries (passwords never cross
 * that boundary) — both land here.
 * @param {any} account
 */
export function routingTag(account) {
  const r = account?.routing;
  if (!r) return '';
  const text = typeof r === 'string' ? r : describeRouting(r);
  return text ? `via ${text}` : '';
}

/**
 * "ends 6d" — how long until the end time the operator set for the account
 * (accounts[].endsAt), "ended" once it has passed, or '' when it has none.
 * The countdown rather than the date: the row has a few columns to spare, and
 * how soon is what explains why this account is being spent first.
 * `teamclaude status` prints the date.
 * @param {any} account
 * @param {number} [now]
 */
export function endsTag(account, now = Date.now()) {
  const endsAt = account?.endsAt;
  if (typeof endsAt !== 'number' || !Number.isFinite(endsAt) || endsAt <= 0) return '';
  const left = endsAt - now;
  if (left <= 0) return 'ended';
  if (left >= 86400000) return `ends ${Math.floor(left / 86400000)}d`;
  if (left >= 3600000) return `ends ${Math.floor(left / 3600000)}h`;
  return `ends ${Math.max(1, Math.floor(left / 60000))}m`;
}

// The status cell's name for an errorReason code. A code it does not know keeps `error`.
const errorLabel = (/** @type {unknown} */ code) => code === 'account_on_hold' ? 'on hold'
  : code === 'refresh_rejected' || code === 'credential_rejected' ? 're-login'
  : typeof code === 'string' && ACCOUNT_REFUSAL_CODES.has(code) ? 'refused' : 'error';

/** Fit a line to exactly w columns: truncate if too long, pad if too short.
 *  Truncation drops a wide glyph that would straddle the limit, so the result
 *  can come up one column short; pad that too — the frame is repainted in
 *  place, and a line narrower than the terminal leaves the previous frame's
 *  last cell visible. */
export function fitLine(s, w) {
  const v = vw(s);
  if (v > w) {
    const t = truncate(s, w);
    return t + ' '.repeat(Math.max(0, w - vw(t)));
  }
  if (v < w) return s + ' '.repeat(w - v);
  return s;
}

/** A pane's title, `w` columns wide: the label, then a rule to the pane's edge. */
function paneTitle(/** @type {string} */ label, /** @type {number} */ w) {
  return fitLine(` ${bold(label)} ${dim('─'.repeat(Math.max(1, w - vw(label) - 2)))}`, w);
}

function formatReset(resetTs, now = Date.now()) {
  if (!resetTs) return '';
  const ms = resetTs - now;
  if (ms <= 0) return '';
  const mins = Math.ceil(ms / 60000);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const rm = mins % 60;
  if (hrs < 24) return rm > 0 ? `${hrs}h${rm}m` : `${hrs}h`;
  const days = Math.floor(hrs / 24);
  const rh = hrs % 24;
  return rh > 0 ? `${days}d${rh}h` : `${days}d`;
}

/**
 * Time until `untilTs` rounded up to one unit (`59m`, `23h`, `31d`), or '' once
 * it has passed: short enough for a status column.
 * @param {number|null|undefined} untilTs
 * @param {number} [now]
 */
function coarseWait(untilTs, now = Date.now()) {
  if (!untilTs || !Number.isFinite(untilTs)) return '';
  const ms = untilTs - now;
  if (ms <= 0) return '';
  if (ms <= 60 * 60_000) return `${Math.ceil(ms / 60_000)}m`;
  if (ms <= 24 * 60 * 60_000) return `${Math.ceil(ms / (60 * 60_000))}h`;
  return `${Math.ceil(ms / (24 * 60 * 60_000))}d`;
}

// Rolling-window lengths for the Claude Max buckets, used to color a bar by
// burn rate rather than raw fill (see barColor). The five-hour session bucket
// and the seven-day weekly buckets (unified, Sonnet, Fable) reset on these.
const FIVE_HOUR_MS = 5 * 60 * 60 * 1000;
const SEVEN_DAY_MS = 7 * 24 * 60 * 60 * 1000;
// A calendar month is 28-31 days; pace colouring off by a few percent at the
// edges is the price of not knowing which one the provider means.
const MONTH_MS = 30 * 24 * 60 * 60 * 1000;

// A backend window past its reset is stale, not current (the probe may be
// off); a window without a reset is live but unpaced.
const bwLive = (/** @type {{ utilization: number, resetAt: number|null }|null|undefined} */ w) => (w && (w.resetAt == null || w.resetAt > Date.now()) ? w : null);

// { bg, fg } SGR params per severity. White label on red (dark everywhere),
// black on the lighter green/yellow/orange (bright-white would vanish on the
// light backgrounds many terminal themes render for them).
const BAR_GREEN = { bg: '42', fg: '30' };
const BAR_YELLOW = { bg: '43', fg: '30' };
const BAR_ORANGE = { bg: '48;5;208', fg: '30' };
const BAR_RED = { bg: '41', fg: '97' };

/**
 * Pick a bar color. A bucket at or above `threshold` is red whatever its pace:
 * that is the point where the rotation stops routing to it — eligibility()
 * calls the account out as "at or above the switch threshold", and the row's
 * `⊘` tag comes off the same comparison in blockedFamilies — so a green bar
 * would contradict the rest of the row. Below it, and with a window still
 * running, color by burn rate: how far usage is ahead of the share of the window
 * already elapsed, so a bucket that is 80% spent with the week nearly over
 * reads calm, not alarming. Fall back to raw utilization when there is no pace
 * to measure — no window at all (API-key token/request bars, whose reset
 * cadence is unknown), or a window whose reset has passed, which says nothing
 * about the fill still being reported against it.
 */
function barColor(ratio, resetTs, windowMs, threshold) {
  if (threshold != null && ratio >= threshold) return BAR_RED;
  const remaining = resetTs ? resetTs - Date.now() : 0;
  if (windowMs && remaining > 0) {
    const elapsed = Math.max(0, windowMs - remaining);
    const timePct = (elapsed / windowMs) * 100;
    const diff = ratio * 100 - timePct;
    if (diff <= 0) return BAR_GREEN;
    if (diff <= 5) return BAR_YELLOW;
    if (diff <= 15) return BAR_ORANGE;
    return BAR_RED;
  }
  return ratio < 0.7 ? BAR_GREEN : ratio < 0.9 ? BAR_YELLOW : BAR_RED;
}

/**
 * Render a progress bar using background colors with text overlaid.
 * The label (e.g. "Ses 2h30m" or "45%") is drawn on top of the bar.
 * windowMs is the bucket's rolling-window length; when known, the color tracks
 * burn rate instead of raw fill. threshold is the routing switch threshold, at
 * or above which the bar goes red regardless of pace. showPct false drops the
 * percentage wherever a countdown can stand in its place (config
 * `quotaBarPercent`, off unless set); with no countdown the percentage is the
 * label either way.
 */
export function bar(ratio, w = 10, resetTs, windowMs, threshold, showPct = true) {
  const rst = formatReset(resetTs);

  if (ratio == null || isNaN(ratio)) {
    // No data — dim background, show label or dash
    const label = rst || '-';
    const text = label.slice(0, w);
    const pad = w - text.length;
    const lp = Math.floor(pad / 2);
    const rp = pad - lp;
    return `${ESC}100m${' '.repeat(lp)}${text}${' '.repeat(rp)}${RESET}`;
  }

  ratio = Math.max(0, Math.min(1, ratio));
  const f = Math.round(ratio * w);
  const { bg, fg } = barColor(ratio, resetTs, windowMs, threshold);

  // Both fields when the bar is wide enough to hold them, `97% · 2h30m`, and
  // the countdown alone when it is not: the countdown is what the width budget
  // already treats as load-bearing (a row cut mid-bar "loses the reset countdown
  // its tail carries", see the backstop in the row renderer), so the percentage
  // is the field that yields. From BAR_MIN up the label is therefore one field
  // entire or the other, never half of one — half a countdown reads as a
  // different number, not a shorter one; below BAR_MIN the slice that follows
  // still cuts it, as it did before. The other two quota readouts already draw
  // both values in this order — the ` · ` between them is the dashboard's
  // (src/dashboard.js).
  const pct = (ratio * 100).toFixed(0) + '%';
  const both = showPct && rst ? `${pct} · ${rst}` : '';
  const label = both && vw(both) <= w ? both : (rst || pct);
  const text = label.slice(0, w);
  const pad = w - text.length;
  const lp = Math.floor(pad / 2);
  const rp = pad - lp;
  const chars = (' '.repeat(lp) + text + ' '.repeat(rp));

  // Split chars into filled (colored bg) and empty (gray bg) portions
  const filled = chars.slice(0, f);
  const empty = chars.slice(f);

  let out = '';
  if (filled) out += `${ESC}${bg};${fg}m${filled}`;
  if (empty) out += `${ESC}100;37m${empty}`;
  out += RESET;
  return out;
}

// The request fields the hooks hand us come from the client — the path and
// method off the request line, the model and effort read from the body, the
// session id from a header — so they are cut down once here, before they are
// stored to be drawn every frame and logged.
const REQ_FIELD_MAX = { method: 16, path: 256, model: 64, effort: 16, account: 64, sessionId: 64 };
function cleanRequestInfo(info) {
  const out = { ...info };
  for (const [k, max] of Object.entries(REQ_FIELD_MAX)) {
    if (out[k] != null) out[k] = safeLine(out[k], max);
  }
  return out;
}

// ` (model·effort)`, with the `·effort` suffix in a fixed grey a step under
// the model. Fixed rather than dim because the live row already dims the
// model, and dim on dim is no step at all.
const effortGrey = (/** @type {string} */ s) => fg('38;5;244', s);
/**
 * @param {string} label  modelLabel's text
 * @param {string|null|undefined} effort
 * @param {boolean} dimModel
 */
function modelParen(label, effort, dimModel) {
  if (!label) return '';
  const paint = dimModel ? dim : (/** @type {string} */ s) => s;
  const suffix = effort ? `${EFFORT_SEP}${effort}` : '';
  if (!suffix || !label.endsWith(suffix)) return paint(` (${label})`);
  return `${paint(` (${label.slice(0, -suffix.length)}`)}${effortGrey(suffix)}${paint(')')}`;
}

// A stored key, shown enough to recognise and no more. First-4/last-4 on a key
// of eight characters or fewer is the whole key; a short one shows its tail only.
export function maskKey(key) {
  const k = String(key);
  if (k.length <= 4) return '****';
  if (k.length < 12) return `…${k.slice(-4)}`;
  return `${k.slice(0, 4)}…${k.slice(-4)}`;
}

function timestamp() {
  return new Date().toLocaleTimeString('en-US', { hour12: false });
}

// ── Login panel helpers ──────────────────────────────────────

// Bracketed paste (DEC mode 2004): while the login panel is open the terminal
// is asked to wrap a paste in these markers, so the TUI can tell a paste from
// typing however the terminal chunks it.
const PASTE_ON = `${ESC}?2004h`;
const PASTE_OFF = `${ESC}?2004l`;
const PASTE_START = `${ESC}200~`;
const PASTE_END = `${ESC}201~`;
const PASTE_MARKERS = [PASTE_START, PASTE_END];
// A read can end part-way through a marker (over SSH, at any byte), so the
// panel holds back a tail that could be a marker's start until the next read
// says what it was. A lone ESC is also the Esc key: held this long with
// nothing after it, it is taken as the key. Long enough for the rest of a
// marker split across reads to arrive, short enough not to be felt.
const ESC_WAIT_MS = 100;
// A paste arrives in one burst. Still without its closing marker after this
// long, the marker was lost, and the field stops treating keys as paste.
const PASTE_IDLE_MS = 2_000;

/** How many characters at the end of `s` could be the start of one of
 *  `markers`, cut off by the end of the read.
 *  @param {string} s
 *  @param {string[]} markers */
function markerTail(s, markers) {
  for (let n = Math.min(s.length, PASTE_START.length - 1); n > 0; n--) {
    const tail = s.slice(-n);
    if (markers.some(m => m.startsWith(tail))) return n;
  }
  return 0;
}
const UNDERLINE = `${ESC}4m`;
/** How a link looks: underlined, in the cyan the rest of the screen uses for
 *  things to act on. The OSC 8 sequence itself is added after the line is
 *  fitted (see _render).
 *  @param {string} s */
const linkText = s => `${UNDERLINE}${cyan(s)}`;

/** What the login field keeps of a paste or a key: no control or format
 *  character of any kind. C1 included, since U+009B is a CSI by itself, and
 *  the field is drawn into the frame as it stands. No sign-in code or address
 *  holds one.
 *  @param {string} s */
const fieldText = s => s.replace(/\p{C}/gu, '');

/** Plain text wrapped at spaces to lines of at most `w` columns. A word longer
 *  than a line keeps a line to itself, and fitLine cuts it.
 *  @param {string} text
 *  @param {number} w */
function wrapWords(text, w) {
  /** @type {string[]} */
  const out = [];
  let line = '';
  for (const word of String(text).split(/\s+/).filter(Boolean)) {
    if (!line) line = word;
    else if (vw(line) + 1 + vw(word) <= w) line += ` ${word}`;
    else { out.push(line); line = word; }
  }
  if (line) out.push(line);
  return out;
}

/** The end of `s` in at most `w` columns, led by `…` when the start is cut: a
 *  pasted address is several hundred characters, and its end is the part that
 *  differs from one paste to the next.
 *  @param {string} s
 *  @param {number} w */
function tailText(s, w) {
  if (vw(s) <= w) return s;
  if (w <= 1) return '…';
  return `…${[...s].slice(-(w - 1)).join('')}`;
}

/**
 * The `l` key's callback, wired by index.js. It runs the whole sign-in and the
 * save; `onPrompt` hands the panel the link and the paste target once the flow
 * is ready, and aborting `signal` cancels it.
 * @typedef {(account: Record<string, any>, opts?: { signal?: AbortSignal, onPrompt?: (prompt: LoginPrompt) => void }) => Promise<{ action: 'updated' | 'added', name: string }>} LoginAccount
 */

/**
 * The login panel's state, for as long as it is open.
 * @typedef {object} LoginPanel
 * @property {string} account  the row that was picked, for the title
 * @property {AbortController} controller  Esc aborts it; it is how the panel cancels the flow
 * @property {LoginPrompt | null} prompt  null until the flow is listening
 * @property {string} buf  the paste field
 * @property {string | null} error  why the last paste was refused
 * @property {string | null} notice  a one-off confirmation (the link copied again)
 * @property {boolean} pasting  inside a bracketed paste that has not ended yet
 * @property {string} held  the end of the last read, held back as a possible marker's start
 * @property {ReturnType<typeof setTimeout> | null} timer  the ESC wait or the paste watchdog
 * @property {number} timerGen  bumped on every arm and disarm, so a stale timer does nothing
 * @property {string} linkId  joins the pieces of a wrapped URL into one link
 */

/**
 * A cached or on-demand reset read. Closing or re-reading invalidates the sequence;
 * spending consumes a confirmation before the first await.
 * @typedef {object} ResetsPanel
 * @property {Record<string, any>} account
 * @property {boolean} loading
 * @property {import('./reset-actions.js').ResetDetails | null} details
 * @property {string | null} error  a read failure or a declined spend
 * @property {string | null} notice  the claim verdict, separate from quota-read errors
 * @property {number} idx  cursor position among held grants only
 * @property {boolean} confirming
 * @property {boolean} busy
 * @property {number} seq
 */

/**
 * The manage screen (`m`, then an account): what the account is, and the
 * things an operator does to one account. `details` is the account's block of
 * `teamclaude status`, re-read every MANAGE_DETAILS_TTL_MS rather than on
 * every frame, since building a status payload runs the fleet forecast.
 * @typedef {object} ManagePanel
 * @property {Record<string, any>} account
 * @property {number} idx  cursor position among the account's actions
 * @property {ManageAction | null} confirming  the action awaiting y/N
 * @property {string[] | null} details
 * @property {number} detailsAt
 */

/**
 * One row of the manage screen. `confirm` is the question asked before `run`,
 * for a change that spends money; null runs at once.
 * @typedef {object} ManageAction
 * @property {string} id
 * @property {string} label
 * @property {string} value
 * @property {string} hint
 * @property {string | null} confirm
 * @property {() => unknown} run
 */

const MANAGE_DETAILS_TTL_MS = 2000;

/** @type {Record<import('./reset-actions.js').ResetGrant['kind'], string>} */
const RESET_KIND_LABEL = {
  weekly: 'Weekly reset', fable: 'Fable reset', session: 'Session reset', codex: 'Codex reset credit',
};
/** @type {Record<string, string>} */
const RESET_LIMIT_LABEL = { five_hour: '5h', seven_day: 'week', seven_day_overage_included: 'Fable week' };

/** Local calendar dates, with a year only when it differs from today's.
 * @param {number} at @param {number} now @param {boolean} [withTime]
 */
function resetLocalDate(at, now, withTime = false) {
  const date = new Date(at);
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric', month: 'short',
    year: date.getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric',
    ...(withTime ? { weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } : {}),
  }).format(date).replaceAll(',', '');
}

/** @param {number} at @param {number} now @param {boolean} [withDay] */
function resetLocalTime(at, now, withDay = false) {
  if (withDay || new Date(at).toDateString() !== new Date(now).toDateString()) return resetLocalDate(at, now, true);
  return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
}

/** @param {number} at @param {number} now */
function resetExpiry(at, now) {
  if (at <= now) return 'expired';
  return at - now > 86400_000 ? `expires ${resetLocalDate(at, now)}` : `expires in ${formatReset(at, now)}`;
}

// ── TUI class ────────────────────────────────────────────────

export class TUI {
  constructor({ accountManager, config, saveConfig, syncAccounts, onQuit, sx = null, probeQuota = null, resetActions = /** @type {ReturnType<typeof import('./reset-actions.js').createResetActions>|null} */ (null),
    // Cast so the destructured binding is the callback type, not `null`: index.js passes a function here.
    loginAccount = /** @type {LoginAccount | null} */ (null),
    // The reset panel reads one clock value per frame; tests can fix it.
    resetNow = Date.now,
    activityLogPath = null,
    // Attach mode: the accounts belong to a server in another process, reached
    // over its control plane. Everything that would mutate local state is off,
    // and a switch becomes a request (applySwitch) instead of an assignment.
    remote = false, applySwitch = null,
    // Injectable so the import path can be exercised without a real credentials
    // file or a live profile call.
    readCredentials = importCredentials, readProfile = fetchProfile,
    // Injectable so setting an account's proxy can be exercised without one.
    testRouting = checkRouting,
    // Names the activity column against the session id the client sent. Absent
    // or disabled leaves every row showing the short id.
    sessionTitles = null,
    // How the header names this build, and whether a newer release is known.
    // In attach mode the account manager carries the server's own answer and
    // these are unused; the empty defaults keep the label hidden until it does.
    versionLabel = '', updateAvailable = false,
    // Read for TMUX when the login panel copies its link. Injectable so the
    // tmux wrapping can be exercised without running inside tmux.
    env = /** @type {Record<string, string | undefined>} */ (process.env) }) {
    this.am = accountManager;
    this.resetActions = resetActions ?? null;
    this.resetNow = resetNow;
    this.remote = remote;
    this.applySwitch = applySwitch;
    this.config = config;
    this.saveConfig = saveConfig;
    this.syncAccounts = syncAccounts;
    this.onQuit = onQuit;
    this.sx = sx;            // sx.org proxy manager (may be null)
    this.sxBalance = null;   // last fetched sx.org balance, for the settings screen
    this.probeQuota = probeQuota; // on-demand fleet-wide quota refresh (may be null)
    /** @type {LoginAccount | null} */
    this.loginAccount = loginAccount; // (re-)login for a chosen account (may be null)
    this._env = env;
    this.activityLogPath = activityLogPath;
    this._readCredentials = readCredentials;
    this._readProfile = readProfile;
    this._testRouting = testRouting;
    this._activityStream = null;
    this.sessionTitles = sessionTitles;
    this.versionLabel = versionLabel;
    this.updateAvailable = updateAvailable;

    this.log = [];           // completed activity entries
    this.active = new Map(); // in-flight requests
    this.mode = 'normal';    // normal | select | add | input | settings | pick | login | resets
    this.pick = null;        // active list picker (routes editor accounts/bucket/color)
    this.pickReturn = 'routes'; // mode to fall back to when the picker closes
    this.selAction = null;   // switch | remove | manage | reorder | routing | login
    this.selIdx = 0;
    this.selRoute = null;    // in switch mode: null = global default, else a getRoutes() entry to pin
    this.selReturn = 'normal'; // mode to fall back to when select mode closes
    this.setIdx = 0;         // cursor row on the settings screen (BIOS-style nav)
    this.setScroll = 0;      // first body line the settings screen shows (see _viewport)
    this.blockIdx = 0;       // cursor row on the blocked-models editor
    this.inputPrompt = '';
    this.inputBuf = '';
    this.inputCb = null;
    this.inputSecret = false;    // a key is being typed: the footer echoes * for each char
    this.inputReturn = 'normal'; // mode to fall back to when an input is cancelled
    this.frame = 0;
    this.running = false;
    this.timer = null;
    /** @type {ReturnType<typeof setTimeout>|null} */
    this._orderSaveTimer = null; // a reorder waiting to be written: see _doMoveAccount
    // Injectable so a test can drive the repaint tick by hand instead of
    // sleeping through real 500ms/5s intervals.
    this._setTimeout = setTimeout;
    this._origLog = null;
    this._origErr = null;
    this._origWarn = null;
    // Set once the terminal has reported a failure. Everything that would
    // write to it checks this first.
    this._stdoutDead = false;
    // The sign-in the login panel is showing (mode 'login'), or null. See _doLogin.
    /** @type {LoginPanel | null} */
    this.login = null;
    this._loginSeq = 0;   // numbers each panel's link id, so two logins' links are never one
    /** @type {ResetsPanel | null} */
    this.resetsPanel = null;
    // The account the manage screen is open on (mode 'manage'), or null. Kept
    // while its resets or login panel is up, so closing either comes back here.
    /** @type {ManagePanel | null} */
    this.manage = null;
  }

  // ── lifecycle ──────────────────────────────────────

  /**
   * Open the activity log, if one is configured.
   *
   * Split out of start() so it can be exercised without entering the alt screen
   * or putting stdin in raw mode — neither of which a test process can do.
   *
   * 0600 like every sibling (config, state, request log and its directory): the
   * activity log names which client made each call, so on a shared host it is
   * the record that says who was working on what and when (#259). Mode applies
   * on creation only, so a file the operator already placed keeps the
   * permissions they chose rather than being chmod'ed underneath them.
   */
  _openActivityLog() {
    if (!this.activityLogPath) return null;
    this._activityStream = createWriteStream(this.activityLogPath, { flags: 'a', mode: 0o600 });
    this._activityStream.on('error', err => {
      // Swallow write errors — can't log them to the TUI without recursion
      this._activityStream = null;
      process.stderr.write(`[TeamClaude] activity log error: ${err.message}\n`);
    });
    return this._activityStream;
  }

  start() {
    this.running = true;
    this._openActivityLog();
    // Node puts a TTY stdout in BLOCKING mode, so every paint is a synchronous
    // write(2) that returns only when the terminal has drained the pty. That
    // makes the proxy's event loop hostage to its own display: when the
    // terminal emulator pauses — an Electron pane busy elsewhere, a window
    // occluded, the machine dozing — the write sits in the kernel and nothing
    // else runs: no upstream bytes relayed, no request completed, no log line.
    // Measured live: stalls of 5-29s, the main thread in write() under
    // StreamBase::WriteString, with sessions "waiting for API response" and
    // nothing to see anywhere because the thing that would show it is the
    // thing blocked. Non-blocking here, and the paint below drops a frame
    // when the terminal is behind instead of waiting for it.
    this._setStdoutBlocking(false);
    // The other half of that bargain: a non-blocking write reports failure
    // asynchronously, as an 'error' event on the stream, and an unhandled one
    // becomes an uncaughtException that ends the process. So a terminal going
    // away — a pane closed, a pty recreated — took the whole proxy with it, and
    // the hard exit skipped stop() and the state save. A display may no more
    // kill the proxy than block it, so the failure is given somewhere to go
    // before the first write. A handler left over from an earlier start() is
    // dropped first: stop() can leave one attached (see there), and a second
    // would log the same failure twice.
    if (this._stdoutErrorHandler) process.stdout.removeListener('error', this._stdoutErrorHandler);
    this._stdoutDead = false;
    this._stdoutErrorHandler = (/** @type {any} */ err) => this._terminalGone('stdout', err);
    process.stdout.on('error', this._stdoutErrorHandler);
    process.stdout.write(`${ESC}?1049h${ESC}?25l`);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    this._dataHandler = d => this._onData(d);
    // The read side of the same terminal fails the same way (EIO once the pty
    // is gone) and is just as fatal with nobody listening.
    this._stdinErrorHandler = (/** @type {any} */ err) => this._terminalGone('stdin', err);
    process.stdin.on('error', this._stdinErrorHandler);
    // A resize reflows the terminal itself, so the cached frame says nothing
    // about what is on screen — always repaint.
    this._resizeHandler = () => this.render({ force: true });
    process.stdin.on('data', this._dataHandler);
    process.stdout.on('resize', this._resizeHandler);

    // Redirect console to activity log
    this._origLog = console.log;
    this._origErr = console.error;
    this._origWarn = console.warn;
    console.log = (...a) => this._addLog(a.join(' '));
    console.error = (...a) => this._addLog(a.join(' '));
    // warn as well: the one caller (an unrecognised distributeSessions value on
    // reload) otherwise writes raw over the dashboard and misses the log (#414).
    console.warn = (...a) => this._addLog(a.join(' '));

    this._lastFrame = null;   // entering the alt screen always paints
    this.render();
    this._scheduleTick();
  }

  /**
   * The terminal reported a failure on either of its streams: it is gone, and
   * every later write would fail the same way.
   *
   * Said once, through the console.error saved before start() patched it — the
   * patched one feeds the activity pane, which is the thing nobody can see any
   * more. Once is enough: the stream stays dead and a line per failed write
   * would say nothing new.
   *
   * The server keeps serving without a display; that a closed pane must not
   * end every routed session is the whole point. An attach client is nothing
   * but its display, so it quits.
   * @param {'stdout' | 'stdin'} stream
   * @param {any} err
   */
  _terminalGone(stream, err) {
    if (this._stdoutDead) return;
    this._stdoutDead = true;
    const report = this._origErr || console.error;
    report(`[TeamClaude] terminal lost (${stream}: ${err?.code || err?.message || err}); ` +
      (this.remote ? 'closing the attach client' : 'the proxy keeps running without a display'));
    // A failure that arrives after stop() — a write still queued when the
    // operator quit — is only recorded: the exit is already under way.
    if (this.remote && this.running) { this.stop(); this.onQuit?.(); }
  }

  /** Fast while something is animating, slow when there is nothing to animate. */
  _tickDelay() { return this.active.size > 0 ? SPIN_MS : IDLE_TICK_MS; }

  _scheduleTick() {
    if (!this.running) return;
    this.timer = this._setTimeout(() => {
      if (!this.running) return;
      // Only advance the spinner when it is actually on screen; otherwise the
      // frame counter would change every tick and defeat the repaint dedupe.
      if (this.active.size > 0) this.frame = (this.frame + 1) % SPINNER.length;
      this.render();
      this._scheduleTick();
    }, this._tickDelay());
    this.timer.unref?.();
  }

  /**
   * Re-arm the tick after the animating/idle state changes, so a request
   * arriving during an idle tick starts animating now rather than up to
   * IDLE_TICK_MS later.
   */
  _retick() {
    if (!this.running) return;
    if (this.timer) clearTimeout(this.timer);
    this._scheduleTick();
  }

  stop() {
    // A login still waiting holds a listener (port 1455, for Codex) and the
    // terminal's bracketed-paste mode; neither may outlive the dashboard.
    const pasteOff = this.login ? PASTE_OFF : '';
    if (this.login) this._loginTimerOff(this.login);
    this.login?.controller.abort();
    this.login = null;
    this._closeResets();
    this.running = false;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    // Written now rather than dropped: quitting inside the debounce window
    // would otherwise lose the last arrangement the operator saw on screen.
    this._flushOrderSave();
    if (this._origLog) { console.log = this._origLog; console.error = this._origErr; if (this._origWarn) console.warn = this._origWarn; }
    if (this._activityStream) { this._activityStream.end(); this._activityStream = null; }
    process.stdin.removeListener('data', this._dataHandler);
    if (this._stdinErrorHandler) { process.stdin.removeListener('error', this._stdinErrorHandler); this._stdinErrorHandler = null; }
    process.stdout.removeListener('resize', this._resizeHandler);
    if (this._drainHandler) { process.stdout.removeListener('drain', this._drainHandler); this._drainHandler = null; }
    // Blocking again for the exit sequence: a non-blocking write can still be
    // queued when the process exits, and a terminal left on the alternate
    // screen with no cursor is the one state an operator cannot recover
    // without knowing the escape by heart.
    this._setStdoutBlocking(true);
    // Restoring the screen is best-effort, and skipped outright for a terminal
    // already known to be gone: there is nobody left to restore it for.
    //
    // The stdout error listener is released only once this last write is
    // confirmed. Flipping back to blocking does not make writes ALREADY QUEUED
    // synchronous, and a failed write is reported as an event after this
    // returns, while shutdown() is still stopping the prober and awaiting a
    // state save. Removing the listener here unconditionally would hand that
    // late EPIPE to nobody and end the process inside exactly that window.
    // Writes complete in order, so a clean callback for this one means nothing
    // the TUI wrote is still outstanding; on failure, or with the terminal
    // already dead, the listener stays and keeps absorbing.
    const guard = this._stdoutErrorHandler;
    const release = (/** @type {any} */ err) => {
      if (err || !guard || this._stdoutErrorHandler !== guard) return;
      process.stdout.removeListener('error', guard);
      this._stdoutErrorHandler = null;
    };
    if (!this._stdoutDead) {
      try { process.stdout.write(`${pasteOff}${ESC}?25h${ESC}?1049l`, release); } catch { /* terminal already gone */ }
    }
    try { process.stdin.setRawMode(false); } catch {}
    process.stdin.pause();
  }

  // A title lookup costs a directory scan and a file read, so it stays off the
  // render path: this returns what is cached and schedules the rest.
  _sessionTag(sid) {
    const titles = this.sessionTitles;
    if (!titles?.enabled) return sessionTag(sid);
    return sessionTag(sid, titles.get(sid), titles.width);
  }

  // ── server hooks ───────────────────────────────────

  onRequestStart(id, info) {
    info = cleanRequestInfo(info);
    // Start the lookup now, so the title is cached by the time the request ends
    // and its log line is composed.
    this._sessionTag(info.sessionId);
    this.active.set(id, { ...info, t: timestamp(), started: Date.now(), account: null });
    this.render();
    if (this.active.size === 1) this._retick();   // idle → animating
  }

  // Called up to twice for one request: with the model as soon as it is peeked
  // from the stream, then with the effort once the whole body is in.
  onRequestModel(id, info) {
    const r = this.active.get(id);
    const { model, effort } = cleanRequestInfo(info);
    if (!r || !(model || effort)) return;
    if (model) r.model = model;
    if (effort) r.effort = effort;
    this.render();
  }

  onRequestRouted(id, info) {
    const r = this.active.get(id);
    if (r) r.account = info.account == null ? info.account : safeLine(info.account, 64);
  }

  onRequestEnd(id, info) {
    info = cleanRequestInfo(info);
    const r = this.active.get(id);
    this.active.delete(id);
    const dur = r ? ((Date.now() - r.started) / 1000).toFixed(1) : '?';
    const acct = info.account || r?.account || '?';
    const model = modelParen(modelLabel(info.model, info.effort), info.effort, false); // shown when the request named a model
    const sid = info.sessionId || r?.sessionId || null;
    const pin = (info.pinned || r?.pinned) ? dim(' [pin]') : '';
    const cacheLabel = cacheUsageLabel(info.cacheUsage);
    const cache = cacheLabel && CACHE_PAINT[cacheUsageState(info.cacheUsage)](cacheLabel);
    this._addLog(`${this._sessionTag(sid)} ${info.method} ${info.path}${model} → ${acct}${pin} (${statusLabel(info.status, info.errorType)}, ${dur}s)${cache ? ` ${cache}` : ''}`);
    if (this.active.size === 0) this._retick();   // animating → idle
  }

  _addLog(msg) {
    // The screen copy keeps the colour callers painted on, and only that: a
    // request's model string is repainted from this list every frame for as
    // long as the entry lives, so an escape stored here would fire 200 times.
    msg = scrubLine(msg).replace(/^\[TeamClaude\]\s*/, '');
    const t = timestamp();
    this.log.unshift({ t, msg });
    if (this.log.length > 200) this.log.length = 200;
    // sanitizeText, not `strip`: the latter removes SGR colour only, so an
    // erase or cursor-move sequence reached the file, as did a newline.
    if (this._activityStream) this._activityStream.write(`${t}  ${sanitizeText(msg)}\n`);
    if (this.running) this.render();
  }

  // ── input handling ─────────────────────────────────

  _onData(d) {
    // The login panel reads its input as a stream: see _loginInput.
    if (this.mode === 'login' && this.login) return this._loginInput(this.login, d);
    this._onKeys(d);
  }

  /** One read of keyboard input, as keys. A read is taken whole: an arrow
   *  key's sequence arrives in one read, and a lone ESC is the Esc key.
   *  @param {string} d */
  _onKeys(d) {
    if (d === '\x1b[A') return this._key('up');
    if (d === '\x1b[B') return this._key('down');
    if (d === '\x1b[C') return this._key('right');
    if (d === '\x1b[D') return this._key('left');
    if (d === '\x1b') return this._key('esc');
    if (d === '\r' || d === '\n') return this._key('enter');
    if (d === '\t') return this._key('tab');
    if (d === '\x03') return this._key('ctrl-c');
    if (d === '\x7f' || d === '\x08') return this._key('bs');
    if (d.length === 1 && d >= ' ') return this._key(d);
    // A paste arrives as ONE chunk of many characters, which the line above
    // turns away, so a pasted proxy URL or API key vanished without a sign,
    // and those are exactly the values nobody types by hand. Only a text
    // prompt takes it, and never anything holding an escape: that is a key
    // sequence this parser does not know, not text. Control characters are
    // dropped, the clipboard's trailing newline among them, so a paste fills
    // the prompt and the operator still presses Enter on what they can see.
    // The login panel's field takes one the same way, for a terminal that does
    // not do bracketed paste.
    if ((this.mode === 'input' || this.mode === 'login') && d.length > 1 && !d.includes('\x1b')) {
      if (this.mode === 'input') this.inputBuf += d.replace(/[\x00-\x1f\x7f]/g, '');
      else if (this.login) { this.login.buf += fieldText(d); this.login.error = null; }
      this.render();
    }
  }

  /**
   * One read of input while the login panel is open.
   *
   * The panel turns bracketed paste on, so a paste arrives between markers,
   * and everything inside them is text, even where one character of it would
   * otherwise read as a key. Reads can split anywhere, a marker included, so
   * this is a stream: a tail that could be a marker's start is held back
   * (`held`) until the next read completes it or shows it was not one. What
   * lies outside the markers is keys, handled as _onKeys always has.
   *
   * A new paste replaces what is in the field: pasting again is how a wrong
   * paste is put right. Control characters are dropped, the clipboard's
   * trailing newline among them, so the paste is submitted by an Enter the
   * operator presses on what they can see. An end marker with no start (the
   * start was lost, or the watchdog gave up on it) still ends a paste: what
   * came before it is kept as text.
   *
   * @param {LoginPanel} login
   * @param {string} d
   */
  _loginInput(login, d) {
    this._loginTimerOff(login);
    let data = d;
    if (login.held) {
      const joined = login.held + d;
      if (login.pasting || PASTE_MARKERS.some(m => joined.startsWith(m) || m.startsWith(joined))) {
        data = joined;
        login.held = '';
      } else {
        // What was held was a key of its own (Esc, most likely), not the
        // start of a marker; it goes first, then this read.
        const key = login.held;
        login.held = '';
        this._onKeys(key);
        if (this.login !== login) { if (d) this._onData(d); return; }
      }
    }
    while (data) {
      if (login.pasting) {
        const end = data.indexOf(PASTE_END);
        if (end < 0) {
          const keep = markerTail(data, [PASTE_END]);
          login.buf += fieldText(data.slice(0, data.length - keep));
          login.held = data.slice(data.length - keep);
          this._loginTimer(login, PASTE_IDLE_MS, () => { login.pasting = false; login.held = ''; });
          break;
        }
        login.buf += fieldText(data.slice(0, end));
        login.pasting = false;
        data = data.slice(end + PASTE_END.length);
        continue;
      }
      const start = data.indexOf(PASTE_START);
      const end = data.indexOf(PASTE_END);
      if (end >= 0 && (start < 0 || end < start)) {
        login.buf += fieldText(data.slice(0, end));
        login.error = null;
        data = data.slice(end + PASTE_END.length);
        continue;
      }
      if (start >= 0) {
        if (start > 0) {
          this._onKeys(data.slice(0, start));
          if (this.login !== login) { this._onData(data.slice(start)); return; }
        }
        login.buf = '';
        login.error = null;
        login.pasting = true;
        data = data.slice(start + PASTE_START.length);
        continue;
      }
      const keep = markerTail(data, PASTE_MARKERS);
      login.held = data.slice(data.length - keep);
      if (keep < data.length) this._onKeys(data.slice(0, data.length - keep));
      if (login.held && this.login === login) {
        this._loginTimer(login, ESC_WAIT_MS, () => {
          const key = login.held;
          login.held = '';
          this._onKeys(key);
        });
      }
      break;
    }
    this.render();
  }

  /** Arm the panel's one timer. Only the newest arming may fire, and only
   *  while its panel is still the open one.
   *  @param {LoginPanel} login
   *  @param {number} ms
   *  @param {() => void} fire */
  _loginTimer(login, ms, fire) {
    const gen = ++login.timerGen;
    login.timer = this._setTimeout(() => {
      if (this.login !== login || login.timerGen !== gen) return;
      login.timer = null;
      fire();
      if (this.running) this.render();
    }, ms);
    login.timer?.unref?.();
  }

  /** @param {LoginPanel} login */
  _loginTimerOff(login) {
    login.timerGen++;
    if (login.timer) { clearTimeout(login.timer); login.timer = null; }
  }

  _key(k) {
    if (k === 'ctrl-c') { this.stop(); this.onQuit?.(); return; }

    switch (this.mode) {
      case 'normal': this._keyNormal(k); break;
      case 'select': this._keySelect(k); break;
      case 'add':    this._keyAdd(k); break;
      case 'input':  this._keyInput(k); break;
      case 'settings': this._keySettings(k); break;
      case 'routes': this._keyRoutes(k); break;
      case 'pick': this._keyPick(k); break;
      case 'blocklist': this._keyBlocklist(k); break;
      case 'login': this._keyLogin(k); break;
      case 'resets': this._keyResets(k); break;
      case 'manage': this._keyManage(k); break;
    }
    this.render();
  }

  _keyNormal(k) {
    if (k === 'q') { this.stop(); this.onQuit?.(); }
    else if (k === 's' && this.am.accounts.length > 0) {
      // currentIndex is -1 when nothing is marked current (attach mode, when the
      // server names an account that has since gone); start at the top instead.
      this.mode = 'select'; this.selAction = 'switch'; this.selIdx = Math.max(0, this.am.currentIndex); this.selRoute = null; this.selReturn = 'normal';
    }
    else if (k === 'R') { this._doSync(); }
    // The keys below all edit local state or call out to Anthropic, neither of
    // which attach mode can do — the server owns both.
    else if (this.remote) { /* nothing else is available here */ }
    // One account's details and everything done to one account: enable or
    // disable it, allow extra usage, spend a banked reset, sign in again.
    else if (k === 'm' && this.am.accounts.length > 0) {
      const order = this._displayOrder();
      this.mode = 'select'; this.selAction = 'manage'; this.selReturn = 'normal';
      this.selIdx = order.includes(this.am.currentIndex) ? this.am.currentIndex : order[0] ?? 0;
    }
    else if (k === 'p' && this.am.accounts.length > 0) { this._doProbe(); }
    // Re-login: an OAuth account whose refresh token upstream has rejected stays
    // in 'error' until someone signs in again, and that someone is usually
    // looking at this screen. The cursor starts on the first account that needs
    // it, so the common case is `l`, Enter.
    else if (k === 'l' && this.loginAccount && this.am.accounts.length > 0) {
      const order = this._displayOrder();
      const broken = order.find((/** @type {number} */ i) => this.am.accounts[i]?.status === 'error');
      this.mode = 'select'; this.selAction = 'login'; this.selReturn = 'normal';
      this.selIdx = broken ?? order[0] ?? 0;
    }
    else if (k === 'g') { this.mode = 'settings'; this.setIdx = 0; this._loadSxBalance(); }
  }

  // Navigable rows on the settings screen, top to bottom. Both the renderer and
  // the key handler build this list so the cursor and the display stay in sync.
  // Rows are conditional (sx.org rows only when that build feature is present),
  // so always index through the returned array — never hard-code positions.
  _settingsFields() {
    const fields = [];

    // A per-bucket table can't be edited from a single ±1% control, and writing
    // a plain number over it would silently discard the operator's per-bucket
    // values. So the row shows the table and sends them to the config file.
    const perBucket = this._perBucketThresholds();
    fields.push(perBucket ? {
      id: 'threshold',
      label: 'Switch threshold',
      hint: 'per-bucket — edit config',
      value: () => green(perBucket),
    } : {
      id: 'threshold',
      label: 'Switch threshold',
      hint: '←→ ±1%',
      value: () => green(formatPercent(this.am.effectiveThreshold ?? this.config.switchThreshold ?? 0.98)),
      left: () => this._nudgeThreshold(-1),
      right: () => this._nudgeThreshold(+1),
      enter: () => this._promptInput('Switch threshold % (1-100, tenths allowed)', v => this._doSetThreshold(v.trim())),
    });

    // Fleet-scoped because the policy behind it is: a credit is spent only when
    // the whole Codex pool is dry (and, for a banked Claude reset, the whole
    // Claude pool). It sits here, on the screen, rather than in
    // the config file alone because the one thing an operator needs from this
    // setting is to be able to kill it at once.
    fields.push({
      id: 'autoRedeemResets',
      label: 'Auto-redeem',
      hint: '←→ toggle',
      value: () => (this.config.autoRedeemResets === true ? green('on') : gray('off')),
      left: () => this._toggleAutoRedeemResets(),
      right: () => this._toggleAutoRedeemResets(),
      enter: () => this._toggleAutoRedeemResets(),
    });

    fields.push({
      id: 'probe',
      label: 'Quota probe',
      hint: '←→ ±30s',
      value: () => {
        const probe = this.config.quotaProbeSeconds || 0;
        return probe > 0 ? green(`${probe}s`) : gray('off (passive)');
      },
      left: () => this._nudgeProbe(-30),
      right: () => this._nudgeProbe(+30),
      enter: () => this._promptInput('Quota probe seconds (0=off, min 30)', v => this._doSetProbe(v.trim())),
    });

    fields.push({
      id: 'probeDisabledAccounts',
      label: 'Probe disabled',
      hint: '←→ toggle',
      value: () => (this.config.probeDisabledAccounts === true ? green('on') : gray('off')),
      left: () => this._toggleProbeDisabledAccounts(),
      right: () => this._toggleProbeDisabledAccounts(),
      enter: () => this._toggleProbeDisabledAccounts(),
    });

    fields.push({
      id: 'quotaBarPercent',
      label: 'Bar percentage',
      hint: '←→ toggle',
      value: () => (this.config.quotaBarPercent === true ? green('on') : gray('off')),
      left: () => this._toggleQuotaBarPercent(),
      right: () => this._toggleQuotaBarPercent(),
      enter: () => this._toggleQuotaBarPercent(),
    });

    fields.push({
      id: 'quotaBarStretch',
      label: 'Stretch lone bar',
      hint: '←→ toggle',
      value: () => (this.config.quotaBarStretch === false ? gray('off') : green('on')),
      left: () => this._toggleQuotaBarStretch(),
      right: () => this._toggleQuotaBarStretch(),
      enter: () => this._toggleQuotaBarStretch(),
    });

    fields.push({
      id: 'eventlog',
      label: 'Event logging',
      hint: '←→ cycle',
      value: () => {
        const m = this.config.eventLogging || 'hide';
        return m === 'show' ? green('show')
          : m === 'block' ? red('block')
          : gray('hide');
      },
      left: () => this._cycleEventLogging(-1),
      right: () => this._cycleEventLogging(+1),
      enter: () => this._cycleEventLogging(+1),
    });

    // In the order _renderSettings draws them: ↑↓ step through this list, so a
    // field out of place here sends the cursor past its neighbour and back.
    if (this.sessionTitles) {
      fields.push({
        id: 'sessionTitles',
        label: 'Session titles',
        hint: '←→ toggle',
        value: () => (this.sessionTitles.enabled ? green('on') : gray('off')),
        left: () => this._toggleSessionTitles(),
        right: () => this._toggleSessionTitles(),
        enter: () => this._toggleSessionTitles(),
      });
    }

    fields.push({
      id: 'clientMode',
      label: 'Client mode',
      hint: '←→ toggle',
      value: () => (this.config.defaultClientMode === 'base-url' ? yellow('base-url') : green('mitm')),
      left: () => this._toggleClientMode(),
      right: () => this._toggleClientMode(),
      enter: () => this._toggleClientMode(),
    });

    fields.push({
      id: 'routes',
      label: 'Manage routing',
      hint: 'Enter to open',
      value: () => {
        const n = (this.config.routes || []).length;
        return n ? green(`${n} route${n === 1 ? '' : 's'}`) : gray('none');
      },
      enter: () => { this.mode = 'routes'; this.routeIdx = 0; },
    });

    fields.push({
      id: 'blocklist',
      label: 'Blocked models',
      hint: 'Enter to edit',
      value: () => {
        const n = (this.config.blockedModels || []).length;
        return n ? red(`${n} blocked`) : gray('none');
      },
      enter: () => { this.mode = 'blocklist'; this.blockIdx = 0; },
    });

    fields.push({
      id: 'addAccount',
      label: 'Add account',
      hint: 'Enter to open',
      value: () => {
        const n = this.am.accounts.length;
        return n ? green(`${n} account${n === 1 ? '' : 's'}`) : gray('none');
      },
      enter: () => { this.mode = 'add'; },
    });

    if (this.am.accounts.length > 0) {
      fields.push({
        id: 'removeAccount',
        label: 'Remove account',
        hint: 'Enter to pick',
        value: () => dim('—'),
        enter: () => { this.mode = 'select'; this.selAction = 'remove'; this.selIdx = this._displayOrder()[0] ?? 0; this.selReturn = 'settings'; },
      });
    }

    // Two arrangeable rows is the least that can be arranged. Below that the
    // row would open a screen on which no key does anything.
    if (this._arrangeable().length > 1) {
      fields.push({
        id: 'orderAccounts',
        label: 'Reorder accounts',
        hint: 'Enter to arrange',
        value: () => dim('—'),
        enter: () => { this.mode = 'select'; this.selAction = 'reorder'; this.selIdx = this._arrangeable()[0] ?? 0; this.selReturn = 'settings'; },
      });
    }

    if (this.am.accounts.length > 1) {
      fields.push({
        id: 'accountSort',
        label: 'Sort accounts',
        hint: '←→ cycle',
        value: () => {
          const s = this._accountSort();
          return s === 'arranged' ? gray(ACCOUNT_SORT_LABELS[s]) : green(ACCOUNT_SORT_LABELS[s]);
        },
        left: () => this._cycleAccountSort(-1),
        right: () => this._cycleAccountSort(+1),
        enter: () => this._cycleAccountSort(+1),
      });
    }

    fields.push({
      id: 'upstreamProxy',
      label: 'Upstream proxy',
      hint: 'Enter to set',
      value: () => {
        const resolved = getUpstreamProxy();
        const { proxy, source } = resolved;
        // A dropped self-proxy reads as "(direct)" too, and the operator would
        // have no way to tell that a value they set is not in force.
        if (!proxy) return source === 'self' ? dim('(direct) ') + gray(describeSelfProxy(resolved)) : dim('(direct)');
        // Name the environment when that is where it came from: a value the
        // operator did not put in the config, silently in force, is exactly the
        // thing that is hard to account for later.
        const via = source.startsWith('env:') ? gray(` (${source.slice(4)})`) : '';
        return green(describeProxy(proxy)) + via;
      },
      enter: () => this._promptInput('Upstream proxy (host:port, or blank for direct)', v => this._doSetUpstreamProxy(v.trim())),
    });

    // ONE account's own proxy (accounts[].routing), beside the fleet's: the two
    // answer the same question at different scopes. Named "proxy", not
    // "routing": "Manage routing" above is the per-model routes screen, and two
    // rows sharing a word would send the operator to the wrong one.
    if (this.am.accounts.length > 0) {
      fields.push({
        id: 'accountProxy',
        label: 'Account proxy',
        hint: 'Enter to pick',
        value: () => {
          const n = this.am.accounts.filter((/** @type {any} */ a) => a.routing).length;
          return n ? green(`${n} of ${this.am.accounts.length} routed`) : dim('(none)');
        },
        enter: () => { this.mode = 'select'; this.selAction = 'routing'; this.selIdx = this._displayOrder()[0] ?? 0; this.selReturn = 'settings'; },
      });
    }

    if (this.sx) {
      fields.push({
        id: 'sxmode',
        label: 'sx.org mode',
        hint: '←→ cycle',
        value: () => {
          const mode = this.sx.getMode();
          return mode === 'always' ? green('always')
            : mode === '429' ? cyan('on 429 only')
            : gray('off');
        },
        left: () => this._cycleSxMode(-1),
        right: () => this._cycleSxMode(+1),
        enter: () => this._cycleSxMode(+1),
      });

      fields.push({
        id: 'sxkey',
        label: 'sx.org API key',
        hint: 'Enter to set',
        value: () => {
          return this.config.sx?.apiKey ? maskKey(this.config.sx.apiKey) : dim('(not set)');
        },
        enter: () => this._promptInput('sx.org API key', v => this._doSetSxKey(v.trim()), { secret: true }),
      });

      if (this.config.sx?.apiKey) {
        fields.push({
          id: 'sxclear',
          label: 'Clear sx.org key',
          hint: 'Enter to clear',
          value: () => dim('—'),
          enter: () => this._doClearSxKey(),
        });
      }
    }

    return fields;
  }

  _keySettings(k) {
    const fields = this._settingsFields();
    const n = fields.length;
    if (n > 0 && this.setIdx >= n) this.setIdx = n - 1;
    const f = fields[this.setIdx];

    if (k === 'up' || k === 'k') this.setIdx = (this.setIdx - 1 + n) % n;
    else if (k === 'down' || k === 'j') this.setIdx = (this.setIdx + 1) % n;
    else if (k === 'left') f?.left?.();
    else if (k === 'right') f?.right?.();
    else if (k === 'enter') f?.enter?.();
    else if (k === 'esc' || k === 'q') { this.mode = 'normal'; }
  }

  // Open the text-input prompt and return to the settings screen afterward.
  // `secret` masks the echo — the footer is on screen for as long as a key is
  // being typed, and a terminal is the one thing a screen-share always shows.
  _promptInput(prompt, cb, { secret = false } = {}) {
    this.mode = 'input';
    this.inputReturn = 'settings';
    this.inputPrompt = prompt;
    this.inputBuf = '';
    this.inputSecret = secret;
    this.inputCb = v => { if (v) cb(v); };
  }

  _nudgeThreshold(deltaPct) {
    // Stepping from the exact percent, not a rounded one, so a threshold set to
    // a tenth keeps its fraction instead of snapping to the nearest whole.
    const cur = (this.am.effectiveThreshold ?? this.config.switchThreshold ?? 0.98) * 100;
    const next = Math.max(1, Math.min(100, cur + deltaPct));
    if (next !== cur) return this._doSetThreshold(String(next));
  }

  /** A one-line rendering of a per-bucket threshold table, or null when the
   * threshold is a single number. */
  _perBucketThresholds() {
    const t = this.am.switchThreshold ?? this.config.switchThreshold;
    if (!t || typeof t !== 'object') return null;
    const pct = v => `${Math.round(v * 100)}%`;
    return Object.entries(t)
      .filter(([, v]) => typeof v === 'number' && Number.isFinite(v))
      .map(([k, v]) => `${k}:${pct(v)}`)
      .join(' ');
  }

  _nudgeProbe(deltaSec) {
    const cur = this.config.quotaProbeSeconds || 0;
    const next = Math.max(0, cur + deltaSec);
    if (next !== cur) this._doSetProbe(String(next));
  }

  async _doSetThreshold(input) {
    const pct = Number(input);
    if (!Number.isFinite(pct) || pct < 1 || pct > 100) {
      this._addLog('Invalid threshold — enter 1–100'); this.mode = 'settings'; if (this.running) this.render(); return;
    }
    // Tenths of a percent are kept; anything finer is quantised so the stored
    // value is the one the screen shows.
    const v = Math.round(pct * 10) / 1000;
    const prev = { config: this.config.switchThreshold, live: this.am.switchThreshold };
    this.config.switchThreshold = v;
    this.am.switchThreshold = v; // apply to the running rotation immediately
    if (!await this._saveSetting('switch threshold', () => {
      this.config.switchThreshold = prev.config;
      this.am.switchThreshold = prev.live;
    })) { this.mode = 'settings'; if (this.running) this.render(); return; }
    this._addLog(`Switch threshold set to ${formatPercent(v)}`);
    this.mode = 'settings';
    if (this.running) this.render();
  }

  async _doSetProbe(input) {
    let secs = parseInt(input, 10);
    if (Number.isNaN(secs) || secs < 0) {
      this._addLog('Invalid interval — enter 0 (off) or seconds'); this.mode = 'settings'; if (this.running) this.render(); return;
    }
    if (secs > MAX_PROBE_SECONDS) {
      this._addLog(`Invalid interval — at most ${MAX_PROBE_SECONDS}s (7 days)`); this.mode = 'settings'; if (this.running) this.render(); return;
    }
    if (secs > 0 && secs < 30) secs = 30; // match the CLI minimum (don't hammer the usage endpoint)
    this.config.quotaProbeSeconds = secs;
    try { await this.saveConfig(this.config); }
    catch (e) { this._addLog(`Failed to save: ${e.message}`); }
    // syncAccounts re-reads disk config and reschedules the running prober live.
    try { await this.syncAccounts(); }
    catch (e) { this._addLog(`Reload failed: ${e.message}`); }
    this._addLog(secs > 0 ? `Quota probe every ${secs}s` : 'Quota probe disabled');
    this.mode = 'settings';
    if (this.running) this.render();
  }

  _keySelect(k) {
    // Step through the rows AS DRAWN (_displayOrder), while selIdx itself stays
    // a manager index — everything it feeds (switch, toggle, remove, route pins)
    // addresses an account by that index, not by its position on screen.
    //
    // Reorder mode walks the arrangeable rows only: a locally-served row is
    // drawn but cannot be moved, so stopping on one would be a dead cursor.
    const order = this.selAction === 'reorder' ? this._arrangeable() : this._displayOrder();
    const pos = order.indexOf(this.selIdx);
    if (k === 'up' || k === 'k') this.selIdx = order[Math.max(0, pos - 1)] ?? this.selIdx;
    else if (k === 'down' || k === 'j') this.selIdx = order[Math.min(order.length - 1, pos + 1)] ?? this.selIdx;
    // Tab / ←→ (switch only): cycle which route the pick applies to. null = the
    // global default account; each getRoutes() entry = a per-route manual pin.
    // ↑↓ move within the account list, so ←→ are free to move across targets.
    // Pins are runtime state of the server's rotation, so attach mode — which
    // can only ask for the default account — leaves these keys alone.
    else if ((k === 'tab' || k === 'right') && this.selAction === 'switch' && !this.remote) this._cycleSelRoute(+1);
    else if (k === 'left' && this.selAction === 'switch' && !this.remote) this._cycleSelRoute(-1);
    // ←→ in reorder mode move the ACCOUNT, not the cursor. ↑↓ already walk the
    // rows, so this is the pair left over, and ←→ is what "change the thing the
    // cursor is on" already means on the settings screen this is opened from.
    // The cursor does not move with the key: `selIdx` names the account being
    // dragged, and the row it marks travels with it.
    else if ((k === 'left' || k === 'h') && this.selAction === 'reorder') this._doMoveAccount(-1);
    else if ((k === 'right' || k === 'l') && this.selAction === 'reorder') this._doMoveAccount(+1);
    else if (k === 'enter') {
      if (this.selAction === 'switch') {
        this._doSwitchSelection();
        return;
      } else if (this.selAction === 'manage') {
        this._openManage(this.selIdx);
        return;
      } else if (this.selAction === 'login') {
        this._doLogin(this.selIdx);
      } else if (this.selAction === 'reorder') {
        // Every move is already applied, so Enter only means "done" — and it
        // has to be caught here, ahead of the remove branch below, which is
        // what an unlisted action falls into.
      } else if (this.selAction === 'routing') {
        // Opens the URL prompt, which leaves select mode by itself; the mode
        // check below then has nothing to undo.
        this._promptAccountRouting(this.selIdx);
      } else {
        this._doRemove(this.selIdx);
      }
      if (this.mode === 'select') this.mode = this.selReturn;
    }
    else if (k === 'esc' || k === 'q') { this.mode = this.selReturn; }
    // Leaving the reorder screen by either key writes a move still waiting on
    // its timer, so "done" means on disk. A no-op for every other action.
    if (this.mode !== 'select') this._flushOrderSave();
  }

  // Step the switch-mode pin target by `dir` through [default, ...routes],
  // wrapping at both ends. A route that vanished between renders (an autocreated
  // family route whose quota expired) leaves us at the default rather than
  // stranding the cursor.
  _cycleSelRoute(dir) {
    const routes = this.am.getRoutes();
    const cycle = [null, ...routes];
    const at = this.selRoute ? routes.findIndex(r => r.name === this.selRoute.name) + 1 : 0;
    const from = at < 1 ? 0 : at; // findIndex -1 → 0 → treat as the default entry
    this.selRoute = cycle[(from + dir + cycle.length) % cycle.length];
  }

  // Apply an Enter in switch mode: with no route selected this sets the global
  // default account; with a route selected it pins/unpins that route to the
  // highlighted account. On a rejected pin we stay in select mode so the user can
  // retry, rather than silently returning to normal.
  _doSwitchSelection() {
    const acct = this.am.accounts[this.selIdx];
    // The list can shrink under the cursor between polls in attach mode. Say so
    // rather than swallowing the keypress.
    if (!acct) { this.mode = 'normal'; this._addLog('That account is no longer listed'); return; }
    // Attach mode: the rotation lives in another process, so this is a request
    // whose result the next poll reflects, not a local assignment.
    if (this.applySwitch) { this.mode = 'normal'; this._doSwitchRemote(acct); return; }
    if (this.selRoute === null) {
      this.am.setCurrentAccount(this.selIdx);
      this._addLog(`Switched to "${acct.name}"`);
      this.mode = 'normal';
      return;
    }
    const name = this.selRoute.name;
    if (this.am.getRoutePin(name) === acct) {
      this.am.clearRoutePin(name); // Enter on the current pin toggles it off
      this._addLog(`Unpinned route "${name}"`);
      this.mode = 'normal';
      return;
    }
    const res = this.am.setRoutePin(name, this.selIdx);
    if (res.ok) {
      this._addLog(`Pinned "${acct.name}" for route "${name}"`);
      this.mode = 'normal';
    } else {
      this._addLog(`Can't pin: ${res.reason}`); // stay in select mode to retry
    }
  }

  // Ask the running server to switch. A failure is reported as one, so the
  // dashboard never implies a switch that the server refused.
  async _doSwitchRemote(acct) {
    try {
      const res = await this.applySwitch(acct.name);
      // The server resolves the name it was given and echoes what it settled on;
      // prefer that over what was highlighted here. `eligible: false` means the
      // switch applied to an account that cannot currently serve requests, which
      // the row already shows but is worth stating at the moment it is chosen.
      const name = res?.account ? safeLine(res.account, 64) || acct.name : acct.name;
      if (res?.eligible === false) {
        // The server knows WHY — disabled, out of quota, outranked by a
        // higher-priority account — so quote it rather than restating the
        // generic case. Control characters and length are clamped: this string
        // arrives over the wire and is drawn into a fixed-width frame.
        // The server's reasons are phrased to follow "<name> is ...", so they are
        // composed that way here too.
        const given = typeof res.reason === 'string' ? res.reason.replace(/\p{C}/gu, ' ').trim().slice(0, 60) : '';
        this._addLog(`Switched to "${name}" — ${given ? `it is ${given}` : 'it cannot serve requests right now'}`);
      } else {
        this._addLog(`Switched to "${name}"`);
      }
    } catch (e) {
      this._addLog(`Switch failed: ${e.message}`);
    }
    if (this.running) this.render();
  }

  // The add chooser is opened from the settings screen (g → Add account), so
  // every exit path returns there.
  _keyAdd(k) {
    if (k === 'i') { this._doImport(); this.mode = 'settings'; }
    else if (k === 'k') {
      this.mode = 'input';
      this.inputReturn = 'settings';
      this.inputPrompt = 'API key';
      this.inputBuf = '';
      this.inputSecret = true;
      this.inputCb = v => { if (v) this._doAddKey(v); };
    }
    else if (k === 'esc' || k === 'q') { this.mode = 'settings'; }
  }

  _keyInput(k) {
    if (k === 'enter') {
      const cb = this.inputCb;
      const v = this.inputBuf;
      this.mode = this.inputReturn; this.inputCb = null; this.inputBuf = ''; this.inputSecret = false;
      cb?.(v);
    }
    else if (k === 'esc') { this.mode = this.inputReturn; this.inputCb = null; this.inputBuf = ''; this.inputSecret = false; }
    else if (k === 'bs') { this.inputBuf = this.inputBuf.slice(0, -1); }
    else if (k.length === 1) { this.inputBuf += k; }
  }

  // The login panel. Esc cancels the sign-in and Enter submits the field. `c`
  // (copy the link again) acts only while the field is empty: typing must work
  // in it, and nobody types a code that starts with it before pasting has been
  // tried.
  _keyLogin(/** @type {string} */ k) {
    const login = this.login;
    if (!login) { this.mode = 'normal'; return; }
    if (k === 'esc') {
      login.controller.abort();
      this._closeLogin();
    } else if (k === 'enter') {
      this._submitLogin(login);
    } else if (k === 'bs') {
      login.buf = login.buf.slice(0, -1);
      login.error = null;
    } else if (!login.buf && k === 'c') {
      if (this._copyLoginUrl(login)) login.notice = 'Sent again.';
    } else if (k.length === 1 && fieldText(k)) {
      login.buf += k;
      login.error = null;
    }
  }

  /**
   * Enter in the login panel. A paste the flow takes closes the panel: the
   * token exchange runs on, and _doLogin reports how it ended. One it refuses
   * stays open with the reason, and the field is emptied for the next try.
   * @param {LoginPanel} login
   */
  _submitLogin(login) {
    if (!login.prompt || !login.buf.trim()) return;
    try {
      // false means nothing was left to settle (the browser got there first),
      // so the panel has nothing more to wait for either.
      login.prompt.submit(login.buf);
      this._closeLogin();
    } catch (/** @type {any} */ e) {
      login.error = safeLine(e?.message || String(e), 300);
      login.buf = '';
    }
  }

  /** An account's quota with each window's reset as its end. @param {any} a */
  _quotaOf(a) {
    return this.am.quotaView?.(a) ?? a.quota ?? {};
  }

  // ── account operations ─────────────────────────────

  // On-demand fleet-wide quota refresh (the `p` key): probe every OAuth
  // account's zero-spend usage endpoint once, whether or not the periodic
  // probe is enabled. Fire-and-forget; progress lands in the activity log.
  async _doProbe() {
    if (!this.probeQuota) { this._addLog('Quota probe unavailable'); return; }
    if (this._probing) return; // one refresh at a time
    const n = this.am.accounts.filter(a => a.type === 'oauth' && a.credential).length;
    if (n === 0) { this._addLog('No OAuth accounts to probe'); return; }
    this._probing = true;
    this._addLog(`Refreshing quota on ${n} account${n === 1 ? '' : 's'}...`);
    try {
      await this.probeQuota();
      this._addLog('Quota refresh complete');
    } catch (e) {
      this._addLog(`Quota refresh failed: ${e.message}`);
    } finally {
      this._probing = false;
    }
  }

  // Sign-in for the account under the cursor (the `l` key). The row chooses
  // the PROVIDER's sign-in page and tells the operator which identity to sign
  // in as; it does not choose where the tokens go. They go to the account the
  // browser actually signed in as — the same identity match `teamclaude login`
  // makes — because writing one person's tokens onto the row that was merely
  // highlighted would be a credential crossing. So a sign-in as someone else is
  // reported as exactly that, and the picked row stays in need of one.
  //
  // The login panel opens at once and holds the keyboard until the flow is
  // decided: it shows the link (the browser may be on another machine), copies
  // it, and takes the pasted answer. Fire-and-forget all the same: the flow
  // waits on a human for minutes, and the requests and the activity pane go on
  // meanwhile.
  async _doLogin(/** @type {number} */ idx) {
    const acct = this.am.accounts[idx];
    if (!acct) { this._addLog('That account is no longer listed'); return; }
    if (!this.loginAccount) { this._addLog('Login unavailable'); return; }
    if (acct.type !== 'oauth') { this._addLog(`"${acct.name}" is not an OAuth account — nothing to sign in to`); return; }
    // An importFrom row owns no tokens of its own: every reload re-reads the
    // file it points at, so tokens the upsert wrote onto the row would be
    // ignored on the next reload and the account would land back in `error`.
    const entry = acct.id ? this.config?.accounts?.find((/** @type {any} */ c) => c.id === acct.id) : null;
    if (entry?.importFrom) { this._addLog(`"${acct.name}" reads its tokens from ${entry.importFrom} — sign in there instead`); return; }
    // A long-lived account (long-lived.js) is renewed by its own login, which
    // asks for a year-long, inference-only token. The sign-in here is the
    // ordinary one: onto an entry that carries the account's ids it would turn
    // it into a refreshing account, and onto one known by its name only it
    // would add the account it signed in as and leave this one waiting.
    if (acct.longLived === true) { this._addLog(`"${acct.name}" holds a long-lived token; renew it from a shell: teamclaude login --long-lived --name "${acct.name}"`); return; }
    // One at a time: a second flow would race the first for the browser, and
    // for Codex for the fixed callback port as well.
    if (this._loggingIn) { this._addLog(`Still waiting on the sign-in for "${this._loggingIn}"`); return; }
    this._loggingIn = acct.name;
    const controller = new AbortController();
    this._openLogin(acct.name, controller);
    try {
      const outcome = await this.loginAccount(acct, {
        signal: controller.signal,
        onPrompt: prompt => this._loginPrompted(controller, prompt),
      });
      if (outcome?.name && outcome.name !== acct.name) {
        this._addLog(`Signed in as "${outcome.name}" (${outcome.action}), not "${acct.name}" — that one still needs a login`);
      } else {
        this._addLog(`Logged in "${acct.name}"`);
      }
    } catch (/** @type {any} */ e) {
      // A cancel is the operator's own Esc: one line saying so, not a failure.
      this._addLog(e?.name === 'AbortError'
        ? `Sign-in cancelled for "${acct.name}"`
        : `Login failed for "${acct.name}": ${e?.message || e}`);
    } finally {
      this._loggingIn = null;
      if (this.login?.controller === controller) this._closeLogin();
      if (this.running) this.render();
    }
  }

  /** Open the login panel for `account`, before the flow is even listening, so
   *  Esc can cancel it from the first moment.
   *  @param {string} account
   *  @param {AbortController} controller */
  _openLogin(account, controller) {
    this.login = {
      account, controller, prompt: null, buf: '', error: null, notice: null,
      pasting: false, held: '', timer: null, timerGen: 0,
      linkId: `teamclaude-login-${++this._loginSeq}`,
    };
    this.mode = 'login';
    this._writeTerminal(PASTE_ON);
  }

  /** The flow is listening: show its link and copy it, unless the panel was
   *  closed (or another login opened) in the meantime.
   *  @param {AbortController} controller
   *  @param {LoginPrompt} prompt */
  _loginPrompted(controller, prompt) {
    const login = this.login;
    if (login?.controller !== controller) return;
    login.prompt = prompt;
    this._copyLoginUrl(login);
    if (this.running) this.render();
  }

  _closeLogin() {
    if (!this.login) return;
    this._loginTimerOff(this.login);
    this.login = null;
    if (this.mode === 'login') this._leavePanel();
    this._writeTerminal(PASTE_OFF);
  }

  /** Put the panel's link on the clipboard (OSC 52). True when it was sent;
   *  whether the terminal honoured it is not something a terminal reports.
   *  @param {LoginPanel} login */
  _copyLoginUrl(login) {
    if (!login.prompt) return false;
    return this._writeTerminal(clipboardSequence(login.prompt.url, { tmux: Boolean(this._env.TMUX) }));
  }

  /**
   * A control sequence for the terminal itself rather than for the frame: a
   * mode switch or a clipboard write. Through the same stdout the frame is
   * painted on, and under the same rule: nothing once the terminal is gone.
   * Not dropped while the terminal is behind, as a frame is: it is a few
   * hundred bytes, written once, and the next frame does not repeat it.
   * @param {string} seq
   */
  _writeTerminal(seq) {
    if (!this.running || this._stdoutDead) return false;
    try { process.stdout.write(seq); } catch { return false; }
    return true;
  }

  /** @param {number} idx */
  _openResets(idx) {
    if (this.remote || !this.resetActions) return;
    const account = this.am.accounts[idx];
    if (!account) { this._addLog('That account is no longer listed'); return; }
    if (!this._holdsResets(account)) {
      this._addLog(`"${safeLine(account.name, 64)}" is not an OAuth Claude or Codex account`);
      return;
    }
    this.resetsPanel = { account, loading: true, details: null, error: null, notice: null, idx: 0, confirming: false, busy: false, seq: 0 };
    this.mode = 'resets';
    void this._readResets(this.resetsPanel, { open: true });
  }

  _closeResets() {
    if (this.resetsPanel) this.resetsPanel.seq++;
    this.resetsPanel = null;
    if (this.mode === 'resets') this._leavePanel();
  }

  /** Whether `account` is of a kind that can hold banked resets at all: an
   *  OAuth Claude or Codex login, not an API key or a third-party backend.
   *  @param {Record<string, any>} account */
  _holdsResets(account) {
    return account.type === 'oauth' && (providerOf(account) === 'codex' || !account.upstream);
  }

  /** Where a closing resets or login panel goes: back to the manage screen it
   *  was opened from while that account is still listed, else the dashboard. */
  _leavePanel() {
    const panel = this.manage;
    if (panel && this.am.accounts.includes(panel.account)) {
      panel.confirming = null;
      panel.detailsAt = 0;
      this.mode = 'manage';
    } else {
      this.manage = null;
      this.mode = 'normal';
    }
  }

  // ── manage screen ──────────────────────────────────

  /** @param {number} idx  a manager index */
  _openManage(idx) {
    if (this.remote) return;
    const account = this.am.accounts[idx];
    if (!account) { this.mode = 'normal'; this._addLog('That account is no longer listed'); return; }
    this.manage = { account, idx: 0, confirming: null, details: null, detailsAt: 0 };
    this.mode = 'manage';
  }

  /** Back to the dashboard, not to the account picker: leaving the screen
   *  means the operator is done with the account, and a picker left open
   *  would take the next keys as another choice. */
  _closeManage() {
    this.manage = null;
    this.mode = 'normal';
  }

  /**
   * The rows of the manage screen for `account`, top to bottom. Built on each
   * key and each frame from the account as it stands, so a row's value and
   * what Enter does to it cannot drift apart. A row is listed only when it
   * applies: extra usage on a subscription login, resets where one can be
   * held, sign-in on an OAuth account.
   * @param {Record<string, any>} account
   * @returns {ManageAction[]}
   */
  _manageActions(account) {
    const idx = this.am.accounts.indexOf(account);
    // Cut short so a question still ends in its y/N on an 80-column footer.
    const name = safeLine(account.name, 28);
    /** @type {ManageAction[]} */
    const actions = [{
      id: 'enabled',
      label: 'Enabled',
      value: account.disabled ? red('no') : green('yes'),
      hint: account.disabled ? 'out of rotation until enabled' : 'in rotation',
      confirm: null,
      run: () => this._doToggleDisabled(idx),
    }];
    if (canBillPastPlan(account)) {
      const paid = providerOf(account) === 'codex' ? 'ChatGPT credits' : 'paid extra usage';
      const allowed = account.allowExtraUsage === true;
      actions.push({
        id: 'extraUsage',
        label: 'Extra usage',
        value: allowed ? yellow('allowed') : gray('off'),
        hint: `serve past plan limits on ${paid} once the pool is spent`,
        confirm: allowed ? null : `Spend ${paid} on "${name}" past its plan limits? y/N`,
        run: () => this._doSetExtraUsage(idx, 'allowExtraUsage', !allowed),
      });
      if (allowed) {
        const preferred = account.preferExtraUsage === true;
        actions.push({
          id: 'preferExtraUsage',
          label: 'Prefer it',
          value: preferred ? yellow('yes') : gray('no'),
          hint: 'use it before API accounts and backends that still have capacity',
          confirm: preferred ? null : `Spend ${paid} on "${name}" before API capacity? y/N`,
          run: () => this._doSetExtraUsage(idx, 'preferExtraUsage', !preferred),
        });
      }
    }
    if (this.resetActions && this._holdsResets(account)) {
      const held = heldResetCredits(account.quota);
      actions.push({
        id: 'resets',
        label: 'Resets',
        value: held > 0 ? cyan(`${held} held`) : gray('none seen'),
        hint: 'read the banked resets and spend one',
        confirm: null,
        run: () => this._openResets(idx),
      });
    }
    if (this.loginAccount && account.type === 'oauth') {
      actions.push({
        id: 'login',
        label: 'Sign in',
        value: account.status === 'error' ? red('needed') : gray('signed in'),
        hint: 'sign in again via browser',
        confirm: null,
        run: () => this._doLogin(idx),
      });
    }
    return actions;
  }

  /** @param {string} k */
  _keyManage(k) {
    const panel = this.manage;
    if (!panel) { this.mode = 'normal'; return; }
    // The list is reloaded under an open screen (R, a login, another process).
    if (!this.am.accounts.includes(panel.account)) {
      this.manage = null; this.mode = 'normal';
      this._addLog('That account is no longer listed');
      return;
    }
    if (panel.confirming) {
      const action = panel.confirming;
      panel.confirming = null;
      if (k === 'y' || k === 'Y') this._runManage(panel, action);
      return;
    }
    if (k === 'esc' || k === 'q') { this._closeManage(); return; }
    const actions = this._manageActions(panel.account);
    panel.idx = Math.max(0, Math.min(panel.idx, actions.length - 1));
    if (k === 'up' || k === 'k') panel.idx = Math.max(0, panel.idx - 1);
    else if (k === 'down' || k === 'j') panel.idx = Math.min(actions.length - 1, panel.idx + 1);
    else if (k === 'enter') {
      const action = actions[panel.idx];
      if (!action) return;
      if (action.confirm) panel.confirming = action;
      else this._runManage(panel, action);
    }
  }

  /** Run one manage action, on the keypress itself, and re-read the account's
   *  details once it settles.
   *  @param {ManagePanel} panel
   *  @param {ManageAction} action */
  _runManage(panel, action) {
    const failed = (/** @type {any} */ e) => {
      this._addLog(`${action.label} failed on "${safeLine(panel.account.name, 64)}": ${safeLine(e?.message || String(e), 240)}`);
    };
    /** @type {unknown} */
    let result;
    try { result = action.run(); } catch (e) { failed(e); }
    Promise.resolve(result).catch(failed).then(() => {
      panel.detailsAt = 0;
      if (this.running) this.render();
    });
  }

  /**
   * Turn the extra-usage opt-in (or its preference) on or off for one account:
   * on its config entry, as an explicit boolean so the save overrides the row
   * on disk, and on the running account through the test startup and a reload
   * use. Turning the opt-in off turns the preference off with it.
   * @param {number} idx  a manager index
   * @param {'allowExtraUsage'|'preferExtraUsage'} key
   * @param {boolean} next
   */
  async _doSetExtraUsage(idx, key, next) {
    const acct = this.am.accounts[idx];
    if (!acct) return;
    const name = safeLine(acct.name, 64);
    const cfgIdx = configIndexFor(this.config.accounts, this.am.accounts, idx);
    const entry = cfgIdx >= 0 ? this.config.accounts[cfgIdx] : null;
    if (!entry) { this._addLog(`"${name}" has no config entry to save that on`); return; }
    const before = {
      had: ['allowExtraUsage', 'preferExtraUsage'].filter(f => f in entry),
      allow: entry.allowExtraUsage, prefer: entry.preferExtraUsage,
      liveAllow: acct.allowExtraUsage, livePrefer: acct.preferExtraUsage,
    };
    const apply = () => {
      acct.allowExtraUsage = entry.allowExtraUsage === true && canBillPastPlan(acct);
      acct.preferExtraUsage = acct.allowExtraUsage && entry.preferExtraUsage === true;
    };
    entry[key] = next;
    if (key === 'allowExtraUsage' && !next) entry.preferExtraUsage = false;
    apply();
    const saved = await this._saveSetting('extra usage', () => {
      if (before.had.includes('allowExtraUsage')) entry.allowExtraUsage = before.allow; else delete entry.allowExtraUsage;
      if (before.had.includes('preferExtraUsage')) entry.preferExtraUsage = before.prefer; else delete entry.preferExtraUsage;
      acct.allowExtraUsage = before.liveAllow;
      acct.preferExtraUsage = before.livePrefer;
    });
    if (!saved) return;
    this._addLog(key === 'allowExtraUsage'
      ? `${next ? 'Allowed' : 'Disallowed'} extra usage on "${name}"`
      : `Extra usage on "${name}" is ${next ? 'now preferred over API capacity' : 'no longer preferred'}`);
  }

  /**
   * The manage screen, drawn where the account rows go: the actions, then the
   * account's block of `teamclaude status`.
   * @param {number} W
   * @returns {string[]}
   */
  _manageLines(W) {
    const panel = this.manage;
    if (!panel) return [];
    const account = panel.account;
    const brand = PROVIDERS[providerOf(account)]?.label || '';
    const lines = ['', truncate(` ${bold(`Manage — ${safeLine(account.name, 64)}`)}${brand ? dim(` · ${brand}`) : ''}`, Math.max(0, W - 1)), ''];
    const actions = this._manageActions(account);
    panel.idx = Math.max(0, Math.min(panel.idx, actions.length - 1));
    const labelW = Math.max(...actions.map(a => a.label.length));
    const valueW = Math.max(...actions.map(a => vw(a.value)));
    actions.forEach((action, i) => {
      const selected = i === panel.idx;
      const label = action.label.padEnd(labelW);
      const value = action.value + ' '.repeat(valueW - vw(action.value));
      lines.push(truncate(` ${selected ? cyan('▸') : ' '} ${selected ? bold(label) : label}  ${value}  ${dim(action.hint)}`, Math.max(0, W - 1)));
    });
    const details = this._manageDetails(panel);
    if (details.length) {
      lines.push('');
      for (const line of details) lines.push(truncate(` ${line}`, Math.max(0, W - 1)));
    }
    return lines;
  }

  /** The account's status block, cached for MANAGE_DETAILS_TTL_MS. Empty when
   *  the account manager cannot build a status payload.
   *  @param {ManagePanel} panel
   *  @returns {string[]} */
  _manageDetails(panel) {
    const now = Date.now();
    if (panel.details && now - panel.detailsAt < MANAGE_DETAILS_TTL_MS) return panel.details;
    panel.detailsAt = now;
    panel.details = [];
    if (typeof this.am.getStatus !== 'function') return panel.details;
    try {
      const status = this.am.getStatus();
      const row = status?.accounts?.[this.am.accounts.indexOf(panel.account)];
      if (row) panel.details = renderAccountDetails(status, row, { color: true, now });
    } catch (/** @type {any} */ e) {
      panel.details = [dim(`details unavailable: ${safeLine(e?.message || String(e), 120)}`)];
    }
    return panel.details;
  }

  /** @param {ResetsPanel} panel
   * @param {{ open?: boolean, afterSpend?: boolean, cachedOnly?: boolean }} [opts]
   */
  async _readResets(panel, { open = false, afterSpend = false, cachedOnly = false } = {}) {
    if (!this.resetActions || this.resetsPanel !== panel || panel.busy) return;
    const seq = ++panel.seq;
    panel.loading = true;
    panel.confirming = false;
    panel.error = null;
    if (!afterSpend) panel.notice = null;
    try {
      const cached = this.resetActions.cached?.(panel.account);
      const now = this.resetNow();
      const window = this.resetActions.readWindow?.(panel.account);
      const reuse = !afterSpend && ((open && cached?.seenAt != null && now - cached.seenAt <= RESET_OPEN_TTL_MS)
        || (window != null && now < window.until));
      // The Claude redeemer already read quota after success. Do not add
      // another usage request, especially after a 429. Keep stale details when
      // that read failed; the claim verdict remains a separate success notice.
      const details = cachedOnly ? cached ?? panel.details : reuse && cached ? cached : await this.resetActions.read(panel.account);
      if (!details) return;
      if (reuse && !open && window?.readAt != null) {
        panel.error = `read ${Math.max(0, Math.floor((now - window.readAt) / 1000))}s ago — wait ${Math.ceil((window.until - now) / 1000)}s`;
      }
      if (this.resetsPanel !== panel || panel.seq !== seq) return;
      // Keep one visible list for rendering, movement, confirmation and spending.
      panel.details = { ...details, grants: details.grants.filter(grant => grant.resetsLeft >= 1) };
      panel.idx = Math.max(0, Math.min(panel.idx, panel.details.grants.length - 1));
    } catch (/** @type {any} */ error) {
      if (this.resetsPanel !== panel || panel.seq !== seq) return;
      panel.details = null;
      panel.error = `Reset read failed: ${safeLine(error?.message || String(error), 240)}`;
    } finally {
      if (this.resetsPanel === panel && panel.seq === seq) {
        panel.loading = false;
        if (this.running) this.render();
      }
    }
  }

  /** @param {string} k */
  _keyResets(k) {
    const panel = this.resetsPanel;
    if (!panel) return;
    if (panel.confirming) {
      if (k === 'y' || k === 'Y') void this._spendReset(panel);
      else panel.confirming = false;
      return;
    }
    if (k === 'esc' || k === 'q') { this._closeResets(); return; }
    // A claim cannot be cancelled. Keep its grant fixed until it settles;
    // closing the panel only stops displaying it, not the upstream request.
    if (panel.busy) return;
    // One read at a time: the read floor only arms once a read has landed, so
    // a held `r` would otherwise send a usage request per key repeat.
    if (panel.loading) return;
    if (k === 'r') { void this._readResets(panel); return; }
    const grants = panel.details?.grants || [];
    if (k === 'up' || k === 'k') panel.idx = Math.max(0, panel.idx - 1);
    else if (k === 'down' || k === 'j') panel.idx = Math.max(0, Math.min(grants.length - 1, panel.idx + 1));
    else if (k === 'enter' && grants[panel.idx] && !grants[panel.idx].blocked) panel.confirming = true;
  }

  /** @param {ResetsPanel} panel */
  async _spendReset(panel) {
    const grant = panel.details?.grants[panel.idx];
    if (!this.resetActions || this.resetsPanel !== panel || !panel.confirming || panel.loading || panel.busy || !grant || grant.blocked) return;
    // Consume this confirmation synchronously. Repeated y/Enter cannot make a
    // second irreversible call while the first promise is still pending.
    panel.confirming = false;
    panel.busy = true;
    panel.error = null;
    panel.notice = null;
    try {
      const result = await this.resetActions.redeem(panel.account, grant.id);
      this._addLog(result.message);
      if (this.resetsPanel !== panel) return;
      panel.busy = false;
      if (result.redeemed) {
        const left = result.resetsLeft == null ? '' : ` · ${result.resetsLeft} left`;
        const cleared = result.cleared?.length ? ` · cleared ${result.cleared.map(limit => RESET_LIMIT_LABEL[limit] || limit).join(' + ')}` : '';
        panel.notice = `${result.message}${left}${cleared}`;
      }
      if (result.redeemed || result.uncertain) {
        await this._readResets(panel, { afterSpend: true, cachedOnly: result.redeemed && panel.details?.provider === 'claude' });
      } else panel.error = result.message;
    } catch (/** @type {any} */ error) {
      const message = `Manual reset failed on "${safeLine(panel.account.name, 64)}": ${safeLine(error?.message || String(error), 240)}`;
      this._addLog(message);
      if (this.resetsPanel === panel) panel.error = message;
    } finally {
      panel.busy = false;
      if (this.resetsPanel === panel && this.running) this.render();
    }
  }

  async _doSync() {
    try {
      const r = await this.syncAccounts();
      // { added, removed } from the server's reload; a bare count from an
      // older hook still reads as additions only.
      const added = typeof r === 'number' ? r : (r?.added || 0);
      const removed = typeof r === 'number' ? 0 : (r?.removed || 0);
      // A removal shortens the list under the cursor, the same as _doRemove.
      if (this.selIdx >= this.am.accounts.length) this.selIdx = Math.max(0, this.am.accounts.length - 1);
      if (added > 0 || removed > 0) {
        this._addLog(`Synced from config: +${added} account(s), -${removed} account(s)`);
      } else {
        this._addLog('Config reloaded, credentials refreshed');
      }
    } catch (e) {
      this._addLog(`Sync failed: ${e.message}`);
    }
  }

  // ── Network settings ───────────────────────────────

  /**
   * Set (or clear) the egress proxy live.
   *
   * Applied to the running process as well as saved, so the next request uses it
   * without a restart — the operator is usually here BECAUSE requests are
   * failing, and "set it, then restart to find out" is a poor loop to be in.
   * An empty value clears it back to a direct connection; an explicit `false`
   * survives in the config as "ignore the environment too".
   */
  async _doSetUpstreamProxy(value) {
    let parsed;
    try {
      parsed = parseProxyUrl(value);
    } catch (e) {
      this._addLog(`Invalid proxy: ${e.message}`);
      this.mode = 'settings';
      return;
    }

    if (parsed) this.config.upstreamProxy = proxyToUrl(parsed);
    else delete this.config.upstreamProxy;

    try { await this.saveConfig(this.config); }
    catch (e) { this._addLog(`Failed to save proxy setting: ${e.message}`); }

    const resolved = setUpstreamProxy(resolveUpstreamProxy(this.config));
    if (resolved.proxy) this._addLog(`Upstream proxy set to ${describeProxy(resolved.proxy)}`);
    else if (resolved.source === 'self') this._addLog(`Connecting directly — ${describeSelfProxy(resolved)}`);
    else this._addLog('Upstream proxy cleared — connecting directly');
    this.mode = 'settings';
  }

  /** @param {number} idx */
  _promptAccountRouting(idx) {
    const acct = this.am.accounts[idx];
    if (!acct) return;
    // `none`, as the CLI and the MCP tool spell it: _promptInput drops a blank
    // entry, which is the right meaning for blank here too (no change).
    this._promptInput(`Proxy for ${safeLine(acct.name, 40)} (URL${acct.routing ? ', or none to clear' : ''})`,
      (/** @type {string} */ v) => this._doSetAccountRouting(idx, v.trim()));
  }

  /** Set or clear one account's own proxy. A new URL is tested first, as the
   *  CLI does, and for a stronger reason: here the change is live the moment it
   *  is made, so a mistyped password would take a serving account out of
   *  rotation with the operator watching.
   *  @param {number} idx
   *  @param {string} value */
  async _doSetAccountRouting(idx, value) {
    const acct = this.am.accounts[idx];
    if (!acct) return;
    let routing = null;
    if (!/^(none|off|-)$/i.test(value)) {
      try {
        routing = parseRoutingUrl(value);
      } catch (/** @type {any} */ e) {
        this._addLog(`Invalid proxy: ${e.message}`);
        return;
      }
      if (!routing) return;
      // Our own listener would pass the test below (this server answers a
      // CONNECT) and then loop every request straight back in.
      if (isSelfProxy(routing, localListener(this.config))) {
        this._addLog(`Proxy not set: ${describeRouting(routing)} is this server's own address, and would loop back into it`);
        return;
      }
      this._addLog(`Testing ${describeRouting(routing)}...`);
      if (this.running) this.render();
      const check = await this._testRouting(routing, upstreamFor(acct, this.config.upstream));
      if (!check.ok) {
        this._addLog(`Proxy not set: ${check.error}`);
        if (this.running) this.render();
        return;
      }
    }

    // Resolved before the await below: a manager index is not a config index
    // (see _doToggleDisabled).
    const cfgIdx = configIndexFor(this.config.accounts, this.am.accounts, idx);
    this.am.setRouting(idx, routing);
    // An explicit null, not a deleted key: the save merges over the on-disk
    // entry, and a missing key would leave the old `routing` standing.
    if (cfgIdx >= 0) this.config.accounts[cfgIdx].routing = routing ? routingToUrl(routing) : null;
    try { await this.saveConfig(this.config); }
    catch (/** @type {any} */ e) { this._addLog(`Failed to save: ${e.message}`); }
    this._addLog(routing
      ? `"${safeLine(acct.name, 64)}" now leaves through ${describeRouting(routing)}`
      : `Cleared the proxy for "${safeLine(acct.name, 64)}"; it uses the fleet egress`);
    if (this.running) this.render();
  }

  // ── sx.org settings ────────────────────────────────

  _loadSxBalance() {
    this.sxBalance = null;
    if (!this.sx?.apiKey) return;
    this.sx.getBalance()
      .then(b => { this.sxBalance = b; if (this.running) this.render(); })
      .catch(() => {});
  }

  _sxModeLabel(m) { return m === 'always' ? 'always' : m === '429' ? 'on 429 only' : 'off'; }

  async _doSetSxKey(key) {
    const mode = this.config.sx?.mode || 'always';
    this.config.sx = { apiKey: key, mode };
    try { await this.saveConfig(this.config); }
    catch (e) { this._addLog(`Failed to save sx.org key: ${e.message}`); }
    this._addLog('sx.org: configuring...');
    const r = await this.sx.configure(key, mode);
    if (r.ok && r.proxy) this._addLog(`sx.org key saved — proxy ${r.proxy.host}:${r.proxy.port} (mode: ${this._sxModeLabel(mode)})`);
    else if (r.ok) this._addLog(`sx.org key saved (mode: ${this._sxModeLabel(mode)})`);
    else this._addLog(`sx.org error: ${r.error}`);
    this._loadSxBalance();
    this.mode = 'settings';
    if (this.running) this.render();
  }

  /**
   * Save the shared config after a settings change; on a failed save, put the
   * old value back. The gates (event logging, the blocklist, session titles, the
   * sx mode) are read live off the same object, so a value that stayed in memory
   * after the save failed would change what the running server does while disk
   * still said otherwise, and the settings row would show the new value the
   * whole time. Restoring it keeps memory, screen and file in step, and the log
   * line says which setting was left alone (#443).
   * @param {string} label what the row is called, for the log line
   * @param {() => void} revert puts the previous value back in memory
   * @returns {Promise<boolean>} whether the save landed
   */
  async _saveSetting(label, revert) {
    try { await this.saveConfig(this.config); return true; }
    catch (/** @type {any} */ e) {
      revert();
      this._addLog(`Failed to save: ${e.message} — ${label} left unchanged`);
      if (this.running) this.render();
      return false;
    }
  }

  // Cycle off → on-429 → always (dir +1) or the reverse (dir -1). Keeps the API
  // key, so the user can disable sx.org without deconfiguring it.
  async _cycleSxMode(dir = 1) {
    const order = ['off', '429', 'always'];
    const next = order[(order.indexOf(this.sx.getMode()) + dir + order.length) % order.length];
    const prev = this.config.sx;
    this.config.sx = { ...(this.config.sx || {}), mode: next };
    if (!await this._saveSetting('sx.org mode', () => { this.config.sx = prev; })) return;
    const r = await this.sx.setMode(next);
    this._addLog(`sx.org mode: ${this._sxModeLabel(next)}${r.ok ? '' : ` — ${r.error}`}`);
    if (next !== 'off') this._loadSxBalance();
    if (this.running) this.render();
  }

  async _toggleSessionTitles() {
    // The shared config object is what a save writes and a reload re-applies,
    // so it is the record; the store is configured from it, never the reverse.
    const enabled = !this.sessionTitles.enabled;
    const prev = this.config.sessionTitles;
    this.config.sessionTitles = { ...this.config.sessionTitles, enabled };
    this.sessionTitles.configure(this.config.sessionTitles);
    if (!await this._saveSetting('session titles', () => {
      this.config.sessionTitles = prev;
      this.sessionTitles.configure(prev);
    })) return;
    this._addLog(`Session titles: ${enabled ? 'on' : 'off'}`);
    if (this.running) this.render();
  }

  async _toggleAutoRedeemResets() {
    // Whether a spent weekly Codex window may spend one of that account's free
    // rate-limit reset credits. Fleet-scoped: the policy it arms is about the
    // whole pool being dry, so its switch is too. The redeemer reads it off the
    // shared config per refusal, so the assignment is the whole application and
    // the save is only what survives a restart.
    //
    // A per-account `autoRedeemReset: false` still exempts its account while
    // this is on; nothing per-account can switch it ON.
    const prev = this.config.autoRedeemResets;
    const next = prev !== true;
    this.config.autoRedeemResets = next;
    if (!await this._saveSetting('auto-redeem', () => { this.config.autoRedeemResets = prev; })) return;
    this._addLog(`Auto-redeem reset credits (Codex and Claude): ${next ? 'on' : 'off'}`);
    if (this.running) this.render();
  }

  async _toggleProbeDisabledAccounts() {
    // Whether the probe (periodic and `p`) also reads disabled accounts. The
    // prober reads it off the shared config per cycle, so the assignment is the
    // whole application and the save is only what survives a restart.
    const prev = this.config.probeDisabledAccounts;
    const on = prev !== true;
    this.config.probeDisabledAccounts = on;
    if (!await this._saveSetting('probe disabled', () => { this.config.probeDisabledAccounts = prev; })) return;
    this._addLog(`Probe disabled accounts: ${on ? 'on' : 'off'}`);
    if (this.running) this.render();
  }

  async _toggleQuotaBarPercent() {
    // Absent means off (it is opt-in), so the first toggle from a config that
    // predates the key has to write `true` — hence the comparison rather than a
    // negation.
    const prev = this.config.quotaBarPercent;
    const on = prev !== true;
    this.config.quotaBarPercent = on;
    if (!await this._saveSetting('bar percentage', () => { this.config.quotaBarPercent = prev; })) return;
    this._addLog(`Quota bar percentage: ${on ? 'on' : 'off'}`);
    if (this.running) this.render();
  }

  async _toggleQuotaBarStretch() {
    // Absent means on (the stretched row is the default), so the first toggle
    // from a config that predates the key has to write `false`.
    const prev = this.config.quotaBarStretch;
    const on = prev === false;
    this.config.quotaBarStretch = on;
    if (!await this._saveSetting('lone bar stretch', () => { this.config.quotaBarStretch = prev; })) return;
    this._addLog(`Stretch lone quota bar: ${on ? 'on' : 'off'}`);
    if (this.running) this.render();
  }

  /** The configured account sort; anything unknown reads as `arranged`. */
  _accountSort() {
    const s = this.config?.accountSort;
    return ACCOUNT_SORTS.includes(s) ? s : 'arranged';
  }

  async _cycleAccountSort(dir = 1) {
    // Read by _displayOrder on every frame, so the assignment is the whole
    // application and the save is only what survives a restart.
    const prev = this.config.accountSort;
    const cur = this._accountSort();
    const next = ACCOUNT_SORTS[(ACCOUNT_SORTS.indexOf(cur) + dir + ACCOUNT_SORTS.length) % ACCOUNT_SORTS.length];
    this.config.accountSort = next;
    if (!await this._saveSetting('account sort', () => { this.config.accountSort = prev; })) return;
    this._addLog(`Account sort: ${ACCOUNT_SORT_LABELS[next]}`);
    if (this.running) this.render();
  }

  async _cycleEventLogging(dir = 1) {
    // Claude Code telemetry display/handling: show → hide → block → show.
    const order = ['show', 'hide', 'block'];
    const prev = this.config.eventLogging;
    const cur = prev || 'hide';
    const next = order[(order.indexOf(cur) + dir + order.length) % order.length];
    this.config.eventLogging = next; // shared config object; the server reads it live
    if (!await this._saveSetting('event logging', () => { this.config.eventLogging = prev; })) return;
    this._addLog(`Event logging: ${next}`);
    if (this.running) this.render();
  }

  async _toggleClientMode() {
    // What `teamclaude run` and `env` do when no --mitm/--no-mitm flag is given.
    // Base-URL keeps a shell's other tools off the proxy (#382); MITM covers the
    // hard-coded endpoints and the Codex CLI. Read from disk by those commands,
    // so the save is the whole application.
    const prev = this.config.defaultClientMode;
    const next = prev === 'base-url' ? 'mitm' : 'base-url';
    this.config.defaultClientMode = next;
    if (!await this._saveSetting('client mode', () => { this.config.defaultClientMode = prev; })) return;
    this._addLog(`Default client mode: ${next} (run/env without a flag)`);
    if (this.running) this.render();
  }

  async _doClearSxKey() {
    this.config.sx = null;
    try { await this.saveConfig(this.config); }
    catch (e) { this._addLog(`Failed to save: ${e.message}`); }
    this.sx.disable();
    this.sxBalance = null;
    this._addLog('sx.org key cleared');
    if (this.running) this.render();
  }

  async _doImport() {
    try {
      this._addLog('Importing credentials...');
      const creds = await this._readCredentials('~/.claude/.credentials.json');
      const profile = await this._readProfile(creds.accessToken);

      if (!canUpsertOAuthAccount(profile, false)) {
        this._addLog(`Import refused: could not identify OAuth account — ${profile?.error || 'profile unavailable'}`);
        return;
      }

      let name;
      if (profile?.email) {
        name = profile.email;
        const tier = profile.hasClaudeMax ? 'Max' : profile.hasClaudePro ? 'Pro' : null;
        if (tier) this._addLog(`Detected Claude ${tier}: ${name}`);
      } else {
        const n = this.config.accounts.filter(a => a.name.startsWith('account-')).length + 1;
        name = `account-${n}`;
      }

      /** @type {Object<string, any>} */
      const entry = {
        name, type: 'oauth', source: 'import',
        ...oauthIdentityFields(profile),
        organizationType: profile?.organizationType || null,
        rateLimitTier: profile?.rateLimitTier || creds.rateLimitTier || null,
        seatTier: profile?.seatTier || null,
        hasClaudeMax: profile?.hasClaudeMax ?? null,
        hasClaudePro: profile?.hasClaudePro ?? null,
        accessToken: creds.accessToken,
        refreshToken: creds.refreshToken,
        expiresAt: creds.expiresAt,
      };
      // When the refresh token lapses, where the credential file says.
      setRefreshTokenExpiry(entry, creds.refreshTokenExpiresAt);

      // Same rule as the login path: a name match counts only where it is not
      // standing in for a different account+org. Both organizations of one person
      // carry the same email-derived name, and overwriting on that match drops an
      // account here AND rewrites the running one's identity below.
      const idx = findUpsertTarget(this.config.accounts, entry);

      if (idx >= 0) {
        const prev = this.config.accounts[idx];
        this.config.accounts[idx] = updateAccountEntry(prev, entry);
        // A new refresh token: the date the row held was about the old one.
        setRefreshTokenExpiry(this.config.accounts[idx], creds.refreshTokenExpiresAt);
        // The account to update is the one built from this entry. Identity cannot
        // answer that: the entry may have matched on a bare name while carrying no
        // UUID, and then no account matches the freshly profiled identity at all.
        // Falling back to `accounts[idx]` there applied a CONFIG index to this
        // list and wrote the new credential and the new UUID onto whichever
        // account sat at that position — a different person's, once
        // resolveAccounts has dropped anything ahead of it. An entry with no
        // running account now updates nothing, which is what there is to do.
        const amAcct = managerAccountFor(this.am.accounts, prev);
        if (amAcct) {
          amAcct.credential = creds.accessToken;
          amAcct.refreshToken = creds.refreshToken;
          amAcct.expiresAt = creds.expiresAt;
          amAcct.refreshTokenExpiresAt = knownRefreshTokenExpiry(creds.refreshTokenExpiresAt);
          amAcct.longLived = false;
          if (entry.accountUuid) amAcct.accountUuid = entry.accountUuid;
          if (entry.orgUuid) amAcct.orgUuid = entry.orgUuid;
          if (entry.orgName) amAcct.orgName = entry.orgName;
          this.am.updatePlanMetadata(amAcct, entry);
          if (amAcct.status === 'error') amAcct.status = 'active';
        }
        this._addLog(`Updated account "${prev.name}"`);
        // Which account a credential belongs to is only known once its profile
        // has been read, so that one lookup cannot go through a proxy it has
        // not found yet. Said, because the operator routed this account to
        // keep its traffic off this machine's address.
        if (prev.routing) this._addLog(`Note: "${safeLine(prev.name, 64)}" has its own proxy, and this import's profile lookup did not go through it`);
      } else {
        // Not under a name an API-key account holds (apiKeyNamed).
        if (apiKeyNamed(this.config.accounts, entry.name)) {
          this._addLog(`Import refused: "${entry.name}" already names an API-key account; remove or rename that account first`);
          return;
        }
        // New org for this person: disambiguate colliding email names with " (org)".
        if (profile?.accountUuid) {
          const orgLbl = a => a.orgName || (a.orgUuid ? a.orgUuid.slice(0, 8) : 'org');
          const collisions = this.config.accounts.filter(
            a => a.accountUuid === entry.accountUuid && !sameIdentity(a, entry)
          );
          if (collisions.length > 0) {
            for (const c of collisions) {
              if (!c.name.includes(' (')) c.name = `${c.name} (${orgLbl(c)})`;
            }
            entry.name = `${name} (${orgLbl(entry)})`;
          }
        }
        // One object into both lists, so the account is built carrying its
        // entry's id and the two pair from the moment they exist.
        entry.id = mintAccountId();
        this.config.accounts.push(entry);
        this.am.addAccount(entry);
        // Recorded until the save below lands: a reload that reads the file
        // first would find a running account with no row and drop it.
        markAccountAdded(this.config, entry.id);
        this._addLog(`Imported account "${entry.name}"`);
      }

      await this.saveConfig(this.config);
    } catch (e) {
      this._addLog(`Import failed: ${e.message}`);
    }
  }

  async _doAddKey(apiKey) {
    const n = this.config.accounts.filter(a => a.name.startsWith('api-')).length + 1;
    const name = `api-${n}`;
    // One object, not two equal literals: the account has to be built from the
    // entry itself to carry its id, which is what pairs the two afterwards.
    const entry = { id: mintAccountId(), name, type: 'apikey', apiKey };
    this.config.accounts.push(entry);
    this.am.addAccount(entry);
    // Same window as in _doImport: the account exists here before it does on
    // disk, and a reload in between must not read the file as a removal.
    markAccountAdded(this.config, entry.id);
    await this.saveConfig(this.config);
    this._addLog(`Added API key account "${name}"`);
  }

  async _doRemove(idx) {
    if (idx < 0 || idx >= this.am.accounts.length) return;
    const name = this.am.accounts[idx].name;
    // Resolved before removeAccount, which splices this list and renumbers it.
    // The selected row is a manager index; applying it to the config list
    // deleted whichever entry sat at that position instead — the credential-less
    // one resolveAccounts dropped, or a neighbour, either of which leaves the
    // fleet running an account whose entry is gone.
    const cfgIdx = configIndexFor(this.config.accounts, this.am.accounts, idx);
    this.am.removeAccount(idx);
    if (cfgIdx >= 0) {
      // Record the id before the row goes: the save adopts rows that are on disk
      // and not in memory (an account added by another process since the last
      // reload), and removal is itself a save — so without this the entry being
      // deleted would be read back off disk and written straight out again.
      markAccountRemoved(this.config, this.config.accounts[cfgIdx]?.id);
      this.config.accounts.splice(cfgIdx, 1);
    }
    if (this.selIdx >= this.am.accounts.length) this.selIdx = Math.max(0, this.am.accounts.length - 1);
    await this.saveConfig(this.config);
    this._addLog(`Removed account "${name}"`);
  }

  async _doToggleDisabled(idx) {
    if (idx < 0 || idx >= this.am.accounts.length) return;
    const acct = this.am.accounts[idx];
    const next = !acct.disabled;
    const cfgIdx = configIndexFor(this.config.accounts, this.am.accounts, idx);
    this.am.setDisabled(idx, next); // re-enabling also clears a stuck error state
    // Write an explicit boolean (not delete): saveConfig merges over the on-disk
    // entry, so a `delete` would leave a stale `disabled: true` from disk intact.
    // Onto this account's own entry: a manager index is not a config index, so
    // the flag used to land on a neighbour and the next save persisted it there,
    // leaving one account disabled on disk while the operator watched another go
    // grey on screen.
    if (cfgIdx >= 0) this.config.accounts[cfgIdx].disabled = next;
    await this.saveConfig(this.config);
    this._addLog(`${next ? 'Disabled' : 'Enabled'} account "${acct.name}"`);
  }

  /** Move the selected account `delta` rows through the list as drawn.
   *
   *  The array is NOT permuted. `selIdx` is a manager index, and so are route
   *  pins, session pins, `currentIndex`, `TC_ACCT` and the disable/switch CLI
   *  paths — reordering `am.accounts` would silently repoint every one of them
   *  at a different account. So the rows are sorted by a field instead, and
   *  each account keeps the slot it has held since startup.
   *
   *  It is not `priority` either. That field is rotation preference, and a
   *  fleet usually carries one non-default value there — a deliberately
   *  deprioritised backend, say. Deriving it from where a row sits on screen
   *  would re-rank rotation as a side effect of tidying the display, which is a
   *  routing change nobody asked for.
   *
   *  Every arrangeable account is renumbered from its new position rather than
   *  only the two that moved: before the first move there are no numbers to
   *  insert between, and a dense 0..n-1 is the form that reads in a hand-edited
   *  config.
   *
   *  A move stays inside the account's own provider group. _displayOrder sorts
   *  by provider before it reads this field, so swapping numbers with a
   *  neighbour from the other provider would rewrite the config while no row
   *  moved. The locally-served rows are already out of reach: _arrangeable
   *  leaves them out, so neither end of a move can be one.
   *
   *  @param {number} delta  rows to travel: -1 up the list, +1 down it
   */
  _doMoveAccount(delta) {
    const order = this._arrangeable();
    const from = order.indexOf(this.selIdx);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= order.length) return; // already at the end it was pushed against
    // The edge of a provider group is an end of the list as far as a move goes:
    // nothing is renumbered and nothing is saved.
    if (providerOf(this.am.accounts[order[to]]) !== providerOf(this.am.accounts[order[from]])) return;
    order.splice(to, 0, ...order.splice(from, 1));
    order.forEach((/** @type {number} */ mgrIdx, /** @type {number} */ pos) => {
      this.am.accounts[mgrIdx].displayOrder = pos;
      // Onto this account's own entry: a manager index is not a config index
      // (account-pairing.js), and an account whose entry the config no longer
      // holds keeps its position on screen with nothing to persist.
      const cfgIdx = configIndexFor(this.config.accounts, this.am.accounts, mgrIdx);
      if (cfgIdx >= 0) this.config.accounts[cfgIdx].displayOrder = pos;
    });
    // Nothing is logged on success. The row visibly moves, which is the whole
    // feedback a drag needs, and a held arrow key would otherwise push the
    // activity pane out from under the list being arranged.
    //
    // The save waits for the keys to stop. It is a locked read-merge-write of
    // the whole config, and a held arrow would otherwise run one per repeat.
    if (this._orderSaveTimer) clearTimeout(this._orderSaveTimer);
    this._orderSaveTimer = setTimeout(() => { this._flushOrderSave(); }, ORDER_SAVE_DELAY_MS);
  }

  /** Write an arrangement that is still waiting on its timer, if one is.
   *
   *  Called by the timer, on leaving reorder mode and from stop(), so the wait
   *  is only ever a delay: no way off the screen leaves a move unsaved.
   *
   *  @returns {Promise<void>}
   */
  async _flushOrderSave() {
    if (!this._orderSaveTimer) return;
    clearTimeout(this._orderSaveTimer);
    this._orderSaveTimer = null;
    try { await this.saveConfig(this.config); }
    catch (/** @type {any} */ e) { this._addLog(`Failed to save: ${e.message}`); }
  }

  // ── rendering ──────────────────────────────────────

  render({ force = false } = {}) {
    if (!this.running) return;
    // Nobody can see it: composing a frame for a dead terminal every tick is
    // work for nothing.
    if (this._stdoutDead) return;
    // Guard against re-entry: clearing an expired quota logs, and _addLog calls
    // render() again — without this the nested call would render twice.
    if (this._rendering) return;
    this._rendering = true;
    try {
      this._render(force);
    } finally {
      this._rendering = false;
    }
  }

  /**
   * Write `buf` to the terminal unless it is byte-identical to what is already
   * there. An idle proxy composes the same screen every tick, and writing it
   * again costs a wake-up and a terminal round trip to change nothing.
   */
  _paint(buf, force) {
    // stdout has already failed once: the terminal is gone, every further
    // write would fail the same way, and a stream that never drains would
    // strand the pending-paint handshake below. Serving continues blind.
    if (this._stdoutDead) return;
    const stale = Date.now() - (this._lastPaintAt || 0) >= FORCE_REPAINT_MS;
    if (!force && !stale && buf === this._lastFrame) return;
    // The terminal has not taken the previous frame yet. Painting anyway would
    // only queue another full screen behind it — the operator sees the newest
    // frame either way, so the one in between is worth nothing. Drop it, and
    // paint what is current once the terminal catches up.
    if (process.stdout.writableNeedDrain) {
      this._pendingPaint = true;
      if (!this._drainHandler) {
        this._drainHandler = () => {
          this._drainHandler = null;
          if (this._pendingPaint && this.running) { this._pendingPaint = false; this.render({ force: true }); }
        };
        process.stdout.once('drain', this._drainHandler);
      }
      return;
    }
    this._pendingPaint = false;
    this._lastFrame = buf;
    this._lastPaintAt = Date.now();
    process.stdout.write(buf);
  }

  /** Flip stdout between blocking and non-blocking. A handle without the
   *  method (a pipe in tests, a file) needs neither, and a failure to flip is
   *  worth no more than the old behaviour it leaves in place.
   *  @param {boolean} blocking */
  _setStdoutBlocking(blocking) {
    // `_handle` is Node-internal and untyped; the optional chain is the guard.
    try { /** @type {any} */ (process.stdout)._handle?.setBlocking?.(blocking); } catch {}
  }

  _render(force = false) {
    // Reset the display the instant a quota window (e.g. 5-hour session) expires,
    // instead of waiting for the next request to clear it.
    this.am.refreshExpiredQuotas();
    const W = process.stdout.columns || 80;
    const H = process.stdout.rows || 24;

    if (W < 40 || H < 8) {
      this._paint(`${ESC}H${ESC}2JTerminal too small (need 40x8+)\r\n`, force);
      return;
    }

    const lines = [];
    // Links to draw on this frame, keyed by the exact line that carries one
    // (see the paint loop at the end).
    /** @type {Map<string, { text: string, url: string, id: string }>} */
    let links = new Map();

    // ── Header
    const left = bold(' TeamClaude');
    const port = this.config.proxy?.port || 3456;
    const sess = this.am.sessionStats();
    const sessStr = (sess.active || sess.known)
      ? `${sess.active} sess${this.am.distributeSessions
        ? green(this.am.distributionMode === 'adaptive' ? ' adapt' : this.am.distributionMode === 'load' ? ' load' : ' dist')
        : (sess.draining ? yellow(` drain ${sess.draining}`) : '')}  `
      : '';
    // ▼ marks a dashboard that lost contact with the server it polls (attach
    // mode): what is on screen is the last snapshot, not the current state.
    const live = this.am.connected === false ? red('▼') : green('▲');
    const right = `${sessStr}Port ${port} ${live} `;
    // In attach mode the dashboard names the server's build, not this process's,
    // so the account manager's answer wins. It arrives sanitized (applyStatus)
    // and starts empty, which keeps the label hidden until the first poll rather
    // than briefly showing the local checkout's version as if it were the
    // server's. A local AccountManager has neither property.
    const label = this.am.versionLabel ?? this.versionLabel;
    const upd = this.am.updateAvailable ?? this.updateAvailable;
    const mid = label ? dim(label) + (upd ? ` ${green('▲')}` : '') : '';
    const lw = vw(left), rw = vw(right), mw = vw(mid);
    // Centred on the line, not in the gap between the two blocks, so the label
    // holds still as the session segment comes and goes.
    const start = Math.floor((W - mw) / 2);
    // Load-bearing, not cosmetic: both padding runs below would be negative
    // without it, and ' '.repeat(-1) throws. Satisfying it also means the mid
    // branch can never produce the over-wide line the other branch can, so the
    // two are not interchangeable.
    const midFits = mw > 0 && start - lw >= HEAD_GAP && (W - rw) - (start + mw) >= HEAD_GAP;
    lines.push(midFits
      ? left + ' '.repeat(start - lw) + mid + ' '.repeat(W - rw - start - mw) + right
      : left + ' '.repeat(Math.max(1, W - lw - rw)) + right);
    lines.push(' ' + dim('─'.repeat(W - 2)));

    const footerH = 2;
    // While a prompt is open (mode 'input') keep showing the screen it was
    // launched from, so e.g. adding a route stays on the routes screen rather
    // than flashing back to the main dashboard with just the footer prompt.
    // The add-account chooser is a settings flow, so it keeps the settings
    // screen behind its footer too (select-to-remove, by contrast, needs the
    // dashboard: the account table IS the selection UI).
    const view = this.mode === 'input' ? this.inputReturn
      : this.mode === 'add' ? 'settings'
      : this.mode;
    if (view === 'settings') {
      const selLine = this._renderSettings(lines);
      // The settings body grows with every account and every setting, and a
      // short terminal used to cut it off silently: the footer, and the rows
      // past the fold, were pushed off the buffer with nothing said (#445).
      // The body scrolls instead, following the cursor row.
      const headerH = 2;   // the title line and its rule, drawn above
      const body = lines.splice(headerH);
      lines.push(...this._viewport(body, selLine - headerH, H - footerH - headerH));
    } else if (view === 'routes') {
      this._renderRoutes(lines);
    } else if (view === 'pick') {
      this._renderPick(lines);
    } else if (view === 'blocklist') {
      this._renderBlocklist(lines);
    } else {
    // ── Accounts, or the login/reset panel in their place. The activity pane
    // stays under the panel so action results remain on screen.
    if (view === 'login') {
      const panel = this._loginLines(W);
      lines.push(...panel.lines);
      links = panel.links;
    } else if (view === 'resets') {
      lines.push(...this._resetsLines(W));
    } else if (view === 'manage') {
      lines.push(...this._manageLines(W));
    } else if (this.am.accounts.length === 0) {
      lines.push('');
      // Attach mode cannot add an account, and pointing at a key that does
      // nothing here would be worse than saying only what is known.
      lines.push(yellow(this.remote
        ? '  The server reports no accounts.'
        : '  No accounts configured. Press [g] → Add account.'));
    } else {
      // Two providers, two panes; the titles take the spacer line. One column when
      // the panes cannot draw every bar the rows have.
      const current = this._currentRows();
      const groups = this._providerGroups();
      const split = groups.length === 2 ? this._splitLayout(groups, W) : null;
      if (split) {
        const [a, b] = groups;
        lines.push(paneTitle(PROVIDERS[a.provider].label, split.leftW) + dim(PANE_GUTTER) + paneTitle(PROVIDERS[b.provider].label, split.rightW));
        const left = a.indices.flatMap(i => this._rowLines(i, split.left, current));
        const right = b.indices.flatMap(i => this._rowLines(i, split.right, current));
        for (let r = 0; r < Math.max(left.length, right.length); r++) {
          lines.push(fitLine(left[r] ?? '', split.leftW) + dim(PANE_GUTTER) + (right[r] ?? ''));
        }
      } else {
        lines.push('');
        const order = this._displayOrder();
        const layout = this._listLayout(order, W);
        for (const i of order) lines.push(...this._rowLines(i, layout, current));
      }
    }

    // Routing is surfaced inline on each account row (see _renderAcct): a colored
    // ► marks a route the account serves — next to the F7/S7 bar for a Fable/Sonnet
    // route, at the row start for a general route — bold when it's the route's pin.

    // ── Activity header. Attach mode sees no request traffic — the server logs
    // that in its own process — so the pane is named for what it does hold:
    // messages from the actions taken here.
    lines.push('');
    const ac = this.active.size;
    const acTag = ac > 0 ? `  ${cyan(ac + ' active')}` : '';
    const aHdr = this.remote ? ' Messages ' : ` Activity${acTag} `;
    lines.push(aHdr + dim('─'.repeat(Math.max(1, W - vw(aHdr)))));

    // Active requests
    const now = Date.now();
    for (const [, r] of this.active) {
      const el = ((now - r.started) / 1000).toFixed(1);
      const sp = cyan(SPINNER[this.frame]);
      const m = modelParen(modelLabel(r.model, r.effort), r.effort, true); // filled in as soon as the model is peeked from the stream
      const pin = r.pinned ? dim(' [pin]') : '';
      const a = r.account ? ` → ${r.account}${pin}` : '';
      lines.push(` ${sp} ${gray(r.t)}  ${this._sessionTag(r.sessionId)} ${r.method} ${r.path}${m}${a} ${dim(`(${el}s...)`)}`);
    }

    // Completed log
    const space = Math.max(0, H - lines.length - footerH);
    for (let i = 0; i < space && i < this.log.length; i++) {
      lines.push(`   ${gray(this.log[i].t)}  ${this.log[i].msg}`);
    }
    } // end non-settings body

    // A body taller than the terminal used to push the footer off the bottom,
    // and the footer is where a prompt is typed: on a settings screen longer
    // than the window, the operator typed a value they could not see into a
    // prompt they could not read. The header and footer now always stay, and
    // the body between them is a window that follows the cursor row.
    const HEADER_H = 2;
    const bodyRoom = H - footerH - HEADER_H;
    if (lines.length - HEADER_H > bodyRoom) {
      const body = lines.slice(HEADER_H);
      const at = Math.max(0, body.findIndex(l => strip(l).includes('▸')));
      const from = Math.max(0, Math.min(body.length - bodyRoom, at - Math.floor(bodyRoom / 2)));
      lines.length = HEADER_H;
      lines.push(...body.slice(from, from + bodyRoom));
    }

    // Pad to fill
    while (lines.length < H - footerH) lines.push('');

    // ── Footer
    lines.push(' ' + dim('─'.repeat(W - 2)));
    lines.push(this._renderFooter());

    // Write buffer
    let buf = `${ESC}H`;
    for (let i = 0; i < H; i++) {
      // A link is spliced in only after the line is fitted. Neither the width
      // measure nor truncate knows OSC 8, and truncate must not learn it: it is
      // the last guard against an escape in a foreign value reaching the
      // terminal. A link line whose text was cut to fit simply stays plain.
      const link = links.get(lines[i]);
      const row = fitLine(lines[i] || '', W);
      buf += link ? row.replace(link.text, () => hyperlink(link.url, link.text, { id: link.id })) : row;
      if (i < H - 1) buf += '\r\n';
    }
    // Show cursor only in input mode
    buf += this.mode === 'input' ? `${ESC}?25h` : `${ESC}?25l`;
    this._paint(buf, force);
  }

  /**
   * The login panel, drawn where the account rows go while a sign-in waits.
   *
   * The URL is drawn in full under a bold label, one piece per line, every
   * piece the same OSC 8 link. The link and the clipboard copy both depend on
   * the terminal (and on tmux passing them through); the text does not, so a
   * terminal that does neither still leaves the URL to select by hand. The
   * pieces start at column 0 and fill the width, so a selection across them
   * picks up nothing but the URL and the line breaks, which a browser's
   * address bar drops on paste.
   *
   * The paste line carries the ▸ the body scroll follows, so on a terminal too
   * short for the whole panel the field is what stays in view.
   *
   * @param {number} W
   * @returns {{ lines: string[], links: Map<string, { text: string, url: string, id: string }> }}
   */
  _loginLines(W) {
    /** @type {string[]} */
    const lines = [''];
    /** @type {Map<string, { text: string, url: string, id: string }>} */
    const links = new Map();
    const login = this.login;
    if (!login) return { lines, links };
    const prompt = login.prompt;
    const brand = prompt?.provider === 'codex' ? 'OpenAI' : prompt ? 'Claude' : '';
    lines.push(` ${bold(`Sign in "${safeLine(login.account, 60)}"`)}${brand ? dim(` · ${brand}`) : ''}`);
    lines.push('');
    if (!prompt) {
      lines.push(dim('   Starting the sign-in...'));
      return { lines, links };
    }

    const textW = Math.max(20, W - 4);
    // A numbered step wraps under its own text, not under its number.
    const prose = (/** @type {string} */ text, paint = (/** @type {string} */ l) => l) => {
      const hang = /^\d+\. /.test(text) ? 3 : 0;
      wrapWords(text, textW - hang).forEach((l, i) => lines.push(`   ${i && hang ? ' '.repeat(hang) : ''}${paint(l)}`));
    };
    /** @param {string} text */
    const linkLine = text => {
      lines.push(text);
      links.set(text, { text, url: prompt.url, id: login.linkId });
    };

    lines.push(`   ${bold(`Open the ${brand} sign-in page:`)}`);
    for (let i = 0; i < prompt.url.length; i += W) linkLine(linkText(prompt.url.slice(i, i + W)));
    prose(`Link sent to your clipboard (if your terminal allows OSC 52).${login.notice ? ` ${login.notice}` : ''}`, dim);
    lines.push('');

    // A browser was opened here only when the flow is listening for it on a
    // local terminal; otherwise the link is the whole way in. Said as what
    // was done on this machine, not as what the person sees: a server whose
    // terminal only looks local (see isRemoteSession) opened it where nobody is.
    const automatic = prompt.listening && !prompt.remote;
    if (automatic) prose('A browser was opened on this machine. Approving the sign-in there finishes it by itself.');
    if (prompt.provider === 'claude') {
      if (automatic) prose('Not at this machine? Open the link on your device, sign in, and paste the code the page shows.');
      else {
        prose('1. Open the link on any device and sign in.');
        prose('2. The page then shows a code. Copy it and paste it below.');
      }
    } else {
      if (automatic) prose('Not at this machine? Open the link on your device. Its browser ends on a localhost:1455 page that does not load; copy that address and paste it below.');
      else {
        prose('1. Open the link on any device and sign in.');
        prose('2. The browser then lands on a localhost:1455 page that does not load. Copy that address from the address bar and paste it below.');
      }
      // The listener is up but out of reach of a browser on another machine,
      // and one ssh flag puts it within reach.
      if (prompt.listening && prompt.remote) prose('Tip: connect with ssh -L 1455:localhost:1455 and the browser reaches this machine, so the sign-in finishes by itself.', dim);
      if (prompt.note) prose(`${safeLine(prompt.note, 200)}, so only a pasted address can finish this sign-in.`, yellow);
    }

    lines.push('');
    const label = `   ${bold('Paste')} ${cyan('▸')} `;
    lines.push(`${label}${tailText(login.buf, Math.max(1, W - vw(label) - 2))}█`);
    if (login.error) prose(`✗ ${login.error}`, red);
    return { lines, links };
  }

  /** @param {number} W @returns {string[]} */
  _resetsLines(W) {
    const panel = this.resetsPanel;
    if (!panel) return [];
    const details = panel.details;
    const brand = (details?.provider || (providerOf(panel.account) === 'codex' ? 'codex' : 'claude')) === 'codex' ? 'Codex' : 'Claude';
    const now = this.resetNow();
    const ageSeconds = details?.seenAt == null ? null : Math.max(0, Math.floor((now - details.seenAt) / 1000));
    const age = ageSeconds == null ? '' : ` · as of ${ageSeconds < 60 ? `${ageSeconds}s` : `${Math.floor(ageSeconds / 60)}m`} ago`;
    const stale = details?.stale ? ' · stale' : '';
    const failure = details?.stale && details.error ? ` · ${details.error}` : '';
    const lines = ['', truncate(` ${bold(`Resets — ${safeLine(panel.account.name, 64)}`)}${dim(` · ${brand}${stale}${age}${failure}`)}`, Math.max(0, W - 1)), ''];
    const prose = (/** @type {string} */ text, paint = (/** @type {string} */ s) => s) => {
      for (const line of wrapWords(sanitizeText(text), W - 4)) lines.push(`   ${paint(line)}`);
    };
    if (panel.loading) {
      prose('Reading reset details...', dim);
      return lines;
    }
    if (panel.notice) { prose(panel.notice, green); lines.push(''); }
    if (details) {
      if (details.error && details.seenAt == null) {
        prose(details.error, red);
        if (details.retryAt != null && details.retryAt > now) prose(`retry in ${Math.ceil((details.retryAt - now) / 1000)}s`, yellow);
        if (panel.error) prose(panel.error, yellow);
        return lines;
      }
      if (details.retryAt != null && details.retryAt > now) prose(`retry in ${Math.ceil((details.retryAt - now) / 1000)}s`, yellow);
      const limit = details.atLimit === true ? `at a limit: ${details.exhausted.map(limit => RESET_LIMIT_LABEL[limit] || limit).join(' + ')}`
        : details.atLimit === false ? 'not at a limit' : 'limit state unknown';
      prose(`${limit}${details.weeklyResetsAt == null ? '' : ` · week resets ${resetLocalTime(details.weeklyResetsAt, now, true)}`}`);
      if (details.cooldownUntil != null && details.cooldownUntil > now) {
        prose(`upstream cooldown until ${resetLocalTime(details.cooldownUntil, now)}`, yellow);
      }
      if (details.fleetHoldUntil != null) prose(`fleet hold until ${resetLocalTime(details.fleetHoldUntil, now)}`, yellow);
      if (details.ineligibleReason) prose(`ineligible: ${details.ineligibleReason}`, red);
      if (details.error && !details.stale) prose(details.error, red);
      lines.push('');
      const kindWidth = Math.max(0, ...details.grants.map(grant => RESET_KIND_LABEL[grant.kind].length));
      const detail = (/** @type {string} */ text, paint = dim) => lines.push(`   ${paint(truncate(sanitizeText(text), Math.max(0, W - 4)))}`);
      details.grants.forEach((grant, idx) => {
        const selected = idx === panel.idx;
        const kind = RESET_KIND_LABEL[grant.kind];
        const clears = grant.clears.map(limit => sanitizeText(RESET_LIMIT_LABEL[limit] || limit)).join(' + ') || '-';
        const expiry = grant.endsAt == null ? '' : `  ${resetExpiry(grant.endsAt, now)}`;
        const rest = `${' '.repeat(kindWidth - kind.length)}  ${grant.resetsLeft} left  clears ${clears}${expiry}${grant.next ? '  (next)' : ''}${grant.blocked ? ` · ${sanitizeText(grant.blocked)}` : ''}`;
        const text = grant.blocked ? dim(bold(kind)) + dim(rest) : bold(kind) + rest;
        lines.push(truncate(` ${selected ? cyan('▸') : ' '} ${text}`, Math.max(0, W - 1)));
        if (selected) {
          if (grant.label) detail(grant.label);
          if (grant.warnings.length) detail(grant.warnings.join(' · '), yellow);
        }
      });
      if (!details.grants.length && !details.error) prose('no banked resets', dim);
    }
    if (panel.error) prose(panel.error, yellow);
    return lines;
  }

  /** Width budget for a list `W` wide, per row category, as one provider's pane when
   *  `pane` is set; `stages` are the widths at which bars, names, then caps fit. */
  _listLayout(/** @type {number[]} */ indices, /** @type {number} */ W, { pane = /** @type {string|null} */ (null), measure = false } = {}) {
    const accts = indices.map(i => this.am.accounts[i]);
    // Routes drive the inline markers; general (non-family) routes get a stable
    // column each at the row start so the marker's position identifies the route.
    const routes = this.am.getRoutes();
    const genRoutes = routes.filter((/** @type {any} */ r) => routeFamily(r) === null
      && (pane == null || providerOf(r) === pane)); // a pane only holds its own provider's routes
    // Bar width, budgeted PER ROW CATEGORY (#234). A subscription row draws
    // Ses/Wk and the S7/F7 family bars; a third-party backend row draws the
    // same slots from its probed windows plus Mon; an API-key row draws
    // Tok/Req and nothing else. The three share no bar, so the three are laid
    // out against separate budgets: rows line up within a category, and no
    // category pays for bars it never draws (or for a blocked-family tag only
    // a subscription row can carry). Within a category the budget is still
    // shared, on purpose: bars line up and equal lengths mean equal
    // percentages, and the whitespace that costs a row without a tag is the
    // price of that.
    //
    // The budget must count every column the widest row in the category
    // actually draws, or the row overruns the terminal and fitLine cuts the
    // tail off — which is how the S7/F7 bars lost the reset countdown they
    // carry. Three parts beyond the bars themselves:
    //   - the fixed prefix (marker, name, type, status, first bar label),
    //   - the route-marker cells, one per general route,
    //   - 6 columns of label for each bar past the first (`  Wk `, ` ►F7  `).
    // The `⊘ Sonnet Fable` tag is reserved for only when some account is
    // actually blocked and the row does not draw that bucket's bar (a drawn bar
    // carries the mark on its label, `⊘F`); the common case spends those
    // columns on the bars instead of leaving the row short of the edge.
    const categoryOf = (/** @type {any} */ a) => rowCategory(a);
    const routeCells = genRoutes.length ? genRoutes.length + 1 : 0;
    // The type cell and the space after it, at the width the row pads it to.
    const typeCell = pane == null ? typeColumn(this.am.accounts).width + 1 : 0;
    const floor = pane == null ? LIST_MIN : PANE_MIN;
    // The columns every name needs past NAME_MIN to be whole.
    const longestName = Math.max(0, ...accts.map(a => vw(a.name)));
    const nameWant = Math.max(0, longestName - NAME_MIN);
    const budgetFor = (/** @type {string} */ cat, /** @type {any[]} */ members) => {
      const anyFable = members.some(a => a.quota.unified7dFable != null);
      const anySonnet = members.some(a => a.quota.unified7dSonnet != null);
      const anyMonthly = members.some(a => bwLive(a.quota.backend?.windows?.monthly) != null && bwLive(a.quota.backend?.windows?.weekly) != null);
      // A metered row with prepaid credit draws a Cr bar after Tok/Req: one more
      // bar, budgeted like a family bar, so it is the first to go when narrow.
      const credits = cat === 'metered' ? members.map(a => this._credit(a)) : [];
      const anyCredit = credits.some(c => c != null);
      const families = (anyFable ? 1 : 0) + (anySonnet ? 1 : 0) + (anyMonthly ? 1 : 0) + (anyCredit ? 1 : 0);
      // No Ses bar once every account here has said it meters no 5h window
      // (`sessionWindowStated`, the fact a reading leaves behind; not
      // `unified5h` itself, which the expiry sweep nulls every five hours on a
      // row that does have one). Some Codex plans meter none, and so does an
      // Anthropic Ultra account once its 5-hour limit is lifted. An unreported account keeps the column, and so does a
      // reading that is still there (showSessionRow). Not keyed on a weekly
      // reading being present either: a weekly reset nulls `unified7d` until
      // the next reading, and the column would come back empty meanwhile.
      const shortBar = cat !== 'unified'
        || members.some(a => showSessionRow(a.quota));
      // The trailing `⊘` tag on the widest row. A blocked bucket is marked on
      // its own bar (BLOCKED_MARKS), so the tag carries only what the layout
      // leaves undrawn: nothing when every bar is drawn, the families once
      // their bars go, and the weekly too on a one-bar row that starts at Ses.
      // The weekly bar is drawn wherever _renderAcct draws it: first on a list
      // or row without a session window, else second when two bars fit. A
      // backend's month takes the weekly slot when it has no weekly window,
      // and is a column of its own, budgeted like a family bar, when it does.
      const tagWFor = (/** @type {boolean} */ familyBars, /** @type {boolean} */ twoBars) => members.reduce((w, a) => {
        const weeklyDrawn = !shortBar || !showSessionRow(a.quota) || twoBars;
        const monthInWkSlot = a.quota.unified7d == null && bwLive(a.quota.backend?.windows?.weekly) == null;
        const names = barredFamilies(a, this._limFor(a))
          .filter(n => !(n === 'Wk' ? weeklyDrawn
            : n === 'Mon' ? (monthInWkSlot ? weeklyDrawn : familyBars)
            // A family bar is drawn only once its bucket is reported, and a
            // family with no bar of its own (Opus, a refused one) never is.
              : familyBars && a.quota[FAMILY_BAR_KEYS[n]] != null));
        return names.length ? Math.max(w, 4 + vw(names.join(' '))) : w;
      }, 0);
      // Same rule for the money tag (`$`, or the billed amount with its `/cap`):
      // a column the row can draw is a column the budget has to know about, or
      // the row overflows exactly the way #228 fixed.
      // The extra-usage `xu`/`xu!` tag is one more such column, drawn right
      // after it on the same row, so a row's reserve is the two together.
      const spendW = members.reduce((w, a) => {
        const tag = spendTag(a.quota, a.maxSpend);
        const xu = extraUsageTag(a.allowExtraUsage === true, this._onExtraUsage(a));
        return Math.max(w, (tag ? 2 + vw(tag) : 0) + (xu ? 2 + vw(xu) : 0));
      }, 0);
      // And for the reset-credit tag (`RC1`), drawn after the two above. It went
      // unbudgeted once: the bars were sized to the edge, fitLine cut the tag, and
      // an account holding a reset credit showed nothing on any row that drew a
      // family bar. Counted through resetCreditTag, so a stale reading that draws
      // no tag reserves no column either.
      const creditW = members.reduce((/** @type {number} */ w, /** @type {any} */ a) => {
        const tag = resetCreditTag(a.quota);
        return tag ? Math.max(w, 2 + vw(tag)) : w;
      }, 0);
      // Same rule again for the switch-threshold tag (#409) — silent on the
      // common (no override, or one that matches the fleet) row, so it costs
      // the budget nothing there, exactly like the two tags above it. It sits
      // in `fixed`, so `span` and the pane `stages` carry it too: a pane is
      // sized wide enough for the tag, or the split falls back to one column.
      const switchW = members.reduce((/** @type {number} */ w, /** @type {any} */ a) => {
        const tag = switchThresholdTag(a, key => this.am.thresholdFor(key));
        return tag ? Math.max(w, 2 + vw(tag)) : w;
      }, 0);
      // Same rule again for the end-time tag: silent for every account that
      // has none.
      const endsW = members.reduce((/** @type {number} */ w, /** @type {any} */ a) => {
        const tag = endsTag(a);
        return tag ? Math.max(w, 2 + vw(tag)) : w;
      }, 0);
      // Same rule again for the routing tag: silent for every account on the
      // fleet path, so it costs the budget nothing there.
      const routeW = members.reduce((/** @type {number} */ w, /** @type {any} */ a) => {
        const tag = routingTag(a);
        return tag ? Math.max(w, 2 + vw(tag)) : w;
      }, 0);
      // And for the prepaid-credit tag (`$176.55 left`), drawn on every width:
      // the bar may yield, the amount left may not.
      const prepaidW = credits.reduce((/** @type {number} */ w, /** @type {any} */ c) => {
        const tag = creditTag(c);
        return tag ? Math.max(w, 2 + vw(tag)) : w;
      }, 0);
      // The routing tag is the first to yield when even one bar at BAR_MIN no longer fits beside the rest: the address
      // is on the status line and the dashboard, while the amount left and the bars are this row's to say. Without
      // that, a routed credit account reserved 82 columns at W=80 before any bar and fitLine cut the address off
      // (Copilot's review of #649).
      const layout = (/** @type {number} */ tagW) => {
        const fixedWithRoute = 20 + typeCell + NAME_MIN + routeCells + tagW + spendW + creditW + switchW + endsW + routeW + prepaidW;
        const routeTags = routeW === 0 || fixedWithRoute + BAR_MIN <= W;
        return { fixed: routeTags ? fixedWithRoute : fixedWithRoute - routeW, routeTags };
      };
      const fits = (/** @type {number} */ fixed, /** @type {number} */ n) => W >= floor && fixed + 6 * (n - 1) + n * BAR_MIN <= W;
      // Widest layout first. It needs the smallest tag, and a layout that fits
      // only without the tag must not be ruled out by reserving it.
      let { fixed, routeTags } = layout(tagWFor(true, true));
      if (!(families > 0 && fits(fixed, 2 + families))) {
        ({ fixed, routeTags } = layout(tagWFor(false, true)));
        if (!fits(fixed, 2)) ({ fixed, routeTags } = layout(tagWFor(false, false)));
      }
      const span = (/** @type {number} */ n, /** @type {number} */ bar) => fixed + 6 * (n - 1) + n * bar;
      const roomFor = (/** @type {number} */ n) => span(n, BAR_MIN) <= W;
      // The family bars are the first thing to go: below the width where they
      // fit even at BAR_MIN they would push the row past the edge, and a row
      // cut mid-bar reads worse than one that simply doesn't draw them (the
      // `⊘` tag still says which family is barred).
      // The second shared bar answers to roomFor too, not just to a width
      // threshold. `W >= 70` alone let the reservations (a 16-column
      // blocked-family tag on two families, plus route cells) leave less than
      // BAR_MIN per bar, and the floor below then overrode the budget: two
      // accounts blocked on both families drew 72 columns at W=70, which
      // fitLine silently cut (#234).
      const showBoth = W >= floor && roomFor(2);
      const showFamily = showBoth && families > 0 && roomFor(2 + families);
      const nbars = (showBoth && shortBar ? 2 : 1) + (showFamily ? families : 0);
      // Backstop for the case no count of bars can fix: when even one bar at
      // BAR_MIN overruns the row, the floor has to yield. A narrow bar reads
      // worse than a wide one; a row cut mid-bar loses the reset countdown its
      // tail carries, and does it without saying so.
      const barRoom = (/** @type {number} */ reserved) => Math.floor((W - fixed - reserved - 6 * (nbars - 1)) / nbars);
      const avail = barRoom(0);
      let bw = avail < BAR_MIN
        ? Math.max(1, avail)
        : Math.min(BAR_MAX, avail);
      // A pane gives names the columns before bars grow past the floor.
      if (pane != null && avail >= BAR_MIN) {
        const named = barRoom(nameWant);
        bw = named >= PANE_BAR_FLOOR ? Math.min(BAR_MAX, named) : Math.min(PANE_BAR_FLOOR, avail);
      }
      const slack = Math.max(0, W - fixed - 6 * (nbars - 1) - nbars * bw);
      const drawn = (shortBar ? 2 : 1) + families;
      // The first step also holds what showBoth and showFamily test, so a
      // width that reaches it draws every bar.
      const s1 = Math.max(floor, span(2 + families, BAR_MIN), span(drawn, PANE_BAR_FLOOR));
      const s2 = Math.max(s1, span(drawn, PANE_BAR_FLOOR) + nameWant);
      const s3 = Math.max(s2, span(drawn, BAR_MAX) + nameWant);
      return {
        bw, showBoth, showFamily, anyFable, anySonnet, slack, shortBar, routeTags,
        complete: showBoth && (families === 0 || showFamily),
        stages: [s1, s2, s3],
      };
    };
    const budgets = new Map();
    for (const a of accts) {
      const cat = categoryOf(a);
      if (!budgets.has(cat)) budgets.set(cat, budgetFor(cat, accts.filter(m => categoryOf(m) === cat)));
    }
    const all = [...budgets.values()];
    const anyFable = all.some(b => b.anyFable);
    const anySonnet = all.some(b => b.anySonnet);

    // Whatever the chrome and the capped bars leave over goes to the name
    // column, up to the longest name in the list, so a wide terminal shows
    // whole addresses instead of `a-considerab`. The name column is one width
    // for the whole list (it is the prefix every row shares), so it grows by
    // the smallest slack any category has left: `fixed` already reserves
    // NAME_MIN, so only the surplus past it is spent here, and no category's
    // rows are pushed past the budget above.
    const slack = Math.min(...all.map(b => b.slack));
    const nameW = Math.max(NAME_MIN, Math.min(longestName, NAME_MIN + slack));

    // The single account each secondary bucket currently routes to (null = none
    // can serve it right now). Marked next to that account's F7/S7 bar — the
    // secondary-quota analogue of ► marking the default target.
    const familyTarget = {
      fable: anyFable && !measure ? this.am.previewRouteIndex('claude-fable-5') : null,
      sonnet: anySonnet && !measure ? this.am.previewRouteIndex('claude-sonnet-4-6') : null,
    };
    return {
      routes, genRoutes, budgets, nameW, familyTarget, compact: pane != null, width: W,
      complete: all.every(b => b.complete),
      stages: [0, 1, 2].map(k => Math.max(...all.map(b => b.stages[k]))),
    };
  }

  /** Draw one row against a layout from _listLayout. */
  _renderRow(/** @type {number} */ idx, /** @type {any} */ L, /** @type {Set<number>} */ current) {
    const b = L.budgets.get(rowCategory(this.am.accounts[idx]));
    return this._renderAcct(idx, b.bw, b.showBoth, L.routes, L.genRoutes, L.familyTarget, b.showFamily, L.nameW, { current, compact: L.compact, shortBar: b.shortBar, routeTags: b.routeTags });
  }

  /** The row, then for an account out of rotation as `error` the line `teamclaude status`
   *  prints for it, wrapped to the pane so the command at its end is not cut off. */
  _rowLines(/** @type {number} */ idx, /** @type {any} */ L, /** @type {Set<number>} */ current) {
    const a = this.am.accounts[idx];
    const row = this._renderRow(idx, L, current);
    if (this._unavailable(a) !== 'error') {
      // A known refresh-token expiry gets a line only once it is close (or
      // past): on every row it would double the list for a date weeks away,
      // which `teamclaude status` shows.
      const soon = refreshTokenExpiryWarning(a);
      return soon ? [row, ...wrapWords(soon, L.width - 4).map(l => `    ${yellow(l)}`)] : [row];
    }
    const plain = (/** @type {string} */ s) => s;
    const why = unavailableLine({ ...a, unavailable: 'error', onExtraUsage: this._onExtraUsage(a) }, { dim: plain, yellow: plain, red: plain });
    return [row, ...wrapWords(why ?? '', L.width - 4).map(l => `    ${yellow(l)}`)];
  }

  /** The accounts of each provider present, in the order its rows are drawn. */
  _providerGroups() {
    /** @type {Map<string, number[]>} */
    const groups = new Map();
    for (const i of this._displayOrder()) {
      const provider = providerOf(this.am.accounts[i]);
      if (!groups.has(provider)) groups.set(provider, []);
      groups.get(provider)?.push(i);
    }
    return [...groups].map(([provider, indices]) => ({ provider: /** @type {keyof typeof PROVIDERS} */ (provider), indices }));
  }

  /** Two pane layouts, or null when `W` cannot fit both. Width goes stage by stage,
   *  both panes reaching one before either starts the next, a partial one shared pro rata.
   *  Width past the last stage stays unused on the right: shared between the panes, it
   *  set the Codex pane mid-screen on an ultrawide, hundreds of columns from its neighbour. */
  _splitLayout(/** @type {{ provider: string, indices: number[] }[]} */ groups, /** @type {number} */ W) {
    const [a, b] = groups;
    const avail = W - vw(PANE_GUTTER);
    const size = (/** @type {{ provider: string, indices: number[] }} */ g) => this._listLayout(g.indices, avail, { pane: g.provider, measure: true });
    const sa = size(a).stages;
    const sb = size(b).stages;
    if (sa[0] + sb[0] > avail) return null;
    let leftW = sa[0];
    let rightW = sb[0];
    for (let k = 1; k < sa.length; k++) {
      const wantA = sa[k] - leftW;
      const wantB = sb[k] - rightW;
      const room = avail - leftW - rightW;
      if (room < wantA + wantB) {
        const give = Math.round(room * wantA / (wantA + wantB));
        leftW += give;
        rightW += room - give;
        break;
      }
      leftW += wantA;
      rightW += wantB;
    }
    const left = this._listLayout(a.indices, leftW, { pane: a.provider });
    const right = this._listLayout(b.indices, rightW, { pane: b.provider });
    return left.complete && right.complete ? { leftW, rightW, left, right } : null;
  }

  /** Manager indices in the order the rows are drawn: grouped by provider, then
   *  accounts served by a local process last, every other account in the order
   *  the operator arranged.
   *
   *  A local backend (a translating proxy in front of another vendor, say) is
   *  infrastructure rather than a seat to rotate between, so it reads as noise
   *  wedged among the accounts that do rotate. Config order cannot keep it out
   *  of the way on its own, because a newly added account is appended AFTER it
   *  and puts it back in the middle. That rule is a category, not a preference,
   *  so it wins over the arrangement rather than competing with it.
   *
   *  Display only. `selIdx`, `currentIndex`, session pins and route entries all
   *  stay manager indices, so nothing about selection or routing moves with the
   *  rows — see _keySelect, which walks this order but still stores an index.
   *  Which is also why the arrangement is a sort key rather than a permutation
   *  of `am.accounts`: see _doMoveAccount.
   *
   *  With a reset sort (`accountSort`) the soonest reset goes before the
   *  arrangement, which then only breaks ties. Not on the reorder screen, and
   *  not when `arranged` is asked for: the arrangement is what that screen
   *  edits, so it must see that order.
   *
   *  @param {{ arranged?: boolean }} [opts]
   */
  _displayOrder({ arranged = false } = {}) {
    const resetOf = arranged || (this.mode === 'select' && this.selAction === 'reorder')
      ? null : SORT_RESET[this._accountSort()];
    const now = Date.now();
    return this.am.accounts
      .map((/** @type {any} */ _, /** @type {number} */ i) => i)
      .sort((/** @type {number} */ x, /** @type {number} */ y) => {
        const px = PROVIDER_ORDER.indexOf(providerOf(this.am.accounts[x]));
        const py = PROVIDER_ORDER.indexOf(providerOf(this.am.accounts[y]));
        const sx = isLocalUpstream(this.am.accounts[x]) ? 1 : 0;
        const sy = isLocalUpstream(this.am.accounts[y]) ? 1 : 0;
        // Provider, then the local category, then the sort: the first two are
        // what a row IS, so no sort and no number the operator set crosses them.
        if (px !== py) return px - py;
        if (sx !== sy) return sx - sy;
        if (resetOf) {
          const tx = resetRank(resetOf(this._quotaOf(this.am.accounts[x])), now);
          const ty = resetRank(resetOf(this._quotaOf(this.am.accounts[y])), now);
          if (tx !== ty) return tx < ty ? -1 : 1; // Infinity - Infinity is NaN, so compare
        }
        const rx = listRank(this.am.accounts[x]);
        const ry = listRank(this.am.accounts[y]);
        // Infinity !== Infinity is false, so two unplaced accounts fall through
        // to the index rather than subtracting to NaN.
        return rx === ry ? x - y : rx - ry; // ties keep list order, so the sort is stable
      });
  }

  /** Manager indices of the rows the operator can arrange, in drawn order.
   *
   *  Every account except the locally-served ones: _displayOrder pins those to
   *  the end of the list whatever a number says, so they hold no position and
   *  their array slots are simply stepped over.
   *
   *  Always in the arranged order, whatever `accountSort` says: a move
   *  renumbers every account from this list, so a sorted list here would
   *  write the sort into `displayOrder`.
   */
  _arrangeable() {
    return this._displayOrder({ arranged: true }).filter((/** @type {number} */ i) => !isLocalUpstream(this.am.accounts[i]));
  }

  /** Where each of the account's bars stops: the bar reddens there and its
   *  bucket is marked blocked, and the row budget reserves the marks by it.
   *
   *  The live routing threshold, so a bucket the rotation already refuses to
   *  use reads red however healthy its pace looks. Each bar reddens at ITS
   *  bucket's threshold (a per-bucket table may set the weekly one lower than
   *  the 5-hour one), further overridden by THIS account's own switchThreshold
   *  (#409) when it has one; the attach-mode manager mirrors
   *  thresholdFor(bucket, account), so both dashboards agree with the gate.
   *
   *  A per-account cap (accounts[].maxUsage) is the lower ceiling when it is
   *  set, and it is the harder one — past it the account is sent nothing at
   *  all. Reddening at the cap keeps the bar honest about where this account
   *  actually stops. Read straight off the account so the attached dashboard,
   *  which has the payload but no AccountManager, agrees with the server.
   *  @param {any} a */
  _limFor(a) {
    const thFor = (/** @type {string} */ k) => (typeof this.am.thresholdFor === 'function' ? this.am.thresholdFor(k, a) : this.am.switchThreshold);
    return (/** @type {string} */ k) => {
      const cap = resolveMaxUsage(a.maxUsage, k);
      const th = thFor(k);
      return cap == null ? th : (typeof th === 'number' ? Math.min(th, cap) : cap);
    };
  }

  /** The rows that carry ►: each provider's default target, where a request no
   *  route claims lands. Not the cursor, which stays on a current account that
   *  is blocked or outranked, except while that account serves as the
   *  extra-usage fallback and there is no target. A pool nothing can serve has
   *  no marker. */
  _currentRows() {
    const providers = new Set(this.am.accounts.map((/** @type {any} */ a) => providerOf(a)));
    /** @type {Set<number>} */
    const rows = new Set();
    for (const provider of providers) {
      const idx = this.am.defaultIndexFor(provider) ?? this.am.fallbackIndexFor(provider);
      if (idx != null) rows.add(idx);
    }
    return rows;
  }

  _renderAcct(idx, bw, showBoth, routes = this.am.getRoutes(), genRoutes = routes.filter(r => routeFamily(r) === null), familyTarget = {}, showFamily = true, nameW = NAME_MIN, { current = this._currentRows(), compact = false, shortBar = true, routeTags = true } = {}) {
    const a = this.am.accounts[idx];
    const isCur = current.has(idx);
    const isSel = this.mode === 'select' && idx === this.selIdx;

    // Prefix: selection marker + current marker.
    //
    // In switch mode with a Fable/Sonnet route as the pin target, the cursor
    // moves to that family's bar — in front of `F7` / `S7`, where the pin's ►
    // will land — and the row start keeps a dim `>` so the row stays easy to
    // find. The move only happens when the row draws that bar; a row without
    // it keeps the cursor at the start, since there is nothing to point at.
    const q = this._quotaOf(a);
    const selFamily = isSel && this.selAction === 'switch' && this.selRoute ? routeFamily(this.selRoute) : null;
    const barShown = fam => showBoth && showFamily && q[fam === 'fable' ? 'unified7dFable' : 'unified7dSonnet'] != null;
    const cursorAt = selFamily && barShown(selFamily) ? selFamily : null;
    const sel = !isSel ? ' ' : cursorAt ? dim('>') : cyan('>');
    const cur = isCur ? green('►') : ' ';
    // The column before a family bar's marker: the cursor when it moved here, else the separator space.
    const famLead = fam => (cursorAt === fam ? cyan('>') : ' ');

    // General-route markers: one fixed column per general route (stable order), so
    // the same route always sits in the same slot across accounts. A member shows
    // its colored ►, others a blank. Family routes (fable/sonnet) are drawn by the
    // F7/S7 bars below instead.
    const memberOf = (route) => route.accounts.find(x => x.name === a.name);
    const startCells = genRoutes.map(r => {
      const m = memberOf(r);
      return m ? routeGlyph(routeColorFn(r.color), m.eligible, r.pinned === a.name) : ' ';
    });
    const startSlot = genRoutes.length ? `${startCells.join('')} ` : '';

    // Family (Fable/Sonnet) marker for this account's F7/S7 bar: a single ► on the
    // one account that bucket currently routes to — the secondary-quota analogue of
    // the default route's ►, not one marker per eligible account. Every account
    // meters the bucket, so "membership" is meaningless here; only the live routing
    // target matters. Bold when that target is the route's manual pin; the route's
    // configured color is honored, else cyan.
    const familyMark = (fam) => {
      if (familyTarget[fam] !== idx) return ' ';
      const r = routes.find(x => routeFamily(x) === fam);
      const pinned = r ? r.pinned === a.name : false;
      return routeGlyph(routeColorFn(r?.color), true, pinned);
    };

    // Name (bold if selected), cut and padded in display columns. A
    // slice/padEnd pair counts UTF-16 units instead, so a six-character CJK
    // name keeps all six characters and still collects six columns of padding,
    // shifting everything after it. truncate stops a column short of the limit
    // when it drops a wide glyph that would straddle it, so rpad finishes the
    // cell.
    const rawName = rpad(truncate(a.name, nameW), nameW);
    const name = isSel ? bold(rawName) : rawName;

    // Type — or the provider, once the pool serves more than one.
    //
    // One person's ChatGPT and Claude subscriptions are usually the same email, so a
    // mixed pool lists that address twice and the name column cannot tell the two rows
    // apart. `oauth` repeated down every row is what the column says instead, which the
    // operator already knew. Width follows the labels actually present, so nothing is
    // truncated and a single-provider pool keeps the column it has today.
    // A pane draws no type cell: its title names the provider.
    const { mixed, width: typeW } = typeColumn(this.am.accounts);
    const type = compact ? '' : `${gray((mixed ? PROVIDERS[providerOf(a)].label : a.type).padEnd(typeW))} `;

    // Status — a disabled account is shown as such regardless of its quota state.
    // So is one rotation will not reach although its own status says active: the
    // entitlement cooldown a 403 arms and the usage caps live beside the status,
    // not in it, and a row reading `active` for an account that receives nothing
    // sent operators looking at the wrong thing (#468). Live, the manager says;
    // in attach mode the status payload carries the same reason.
    const barred = this._unavailable(a);
    let status;
    if (a.disabled) {
      status = gray('disabled');
    } else if (barred === 'entitlement') {
      const until = typeof a.entitlementDeniedUntil === 'string' ? Date.parse(a.entitlementDeniedUntil) : a.entitlementDeniedUntil;
      const left = formatReset(until);
      status = yellow(left ? `denied ${left}` : 'denied');
    } else if (barred === 'billing') {
      // `bill` and the wait in one unit, to fit the ten-wide column: a credit
      // hold runs to the cycle's renewal, weeks out (markBillingRejected).
      const until = typeof a.billingRejectedUntil === 'string' ? Date.parse(a.billingRejectedUntil) : a.billingRejectedUntil;
      const left = coarseWait(until);
      status = yellow(left ? `bill ${left}` : 'billing');
    } else if (typeof barred === 'string' && /capped$/.test(barred)) {
      status = yellow('capped');
    } else if (barred === 'cordoned') {
      // No new conversations go to it; the ones on it stay. Only when the cordon
      // is all that keeps it out: a spent or failing account says that instead.
      status = yellow('cordoned');
    } else switch (a.status) {
      case 'active':
        // Re-admitted after an entitlement cooldown, not yet proven by a served request.
        if (a.entitlementDenial) {
          // The count can arrive off the attach payload, and the column is ten wide.
          const n = Number.isSafeInteger(a.entitlementDenial.count) ? a.entitlementDenial.count : 1;
          status = yellow(n > 99 ? 'denied 99+' : n > 1 ? `denied \u00d7${n}` : 'denied');
        } else status = isCur ? green('active') : 'active';
        break;
      case 'throttled': status = yellow('throttled'); break;
      case 'exhausted': status = red('exhausted'); break;
      case 'error':     status = red(errorLabel(a.errorReason?.code)); break;
      default:          status = a.status || 'ready';
    }
    status = rpad(status, 10);

    let r1 = null, r2 = null, l1 = 'Ses', l2 = 'Wk ', t1 = null, t2 = null, w1 = null, w2 = null;

    const backendWindows = q.backend?.windows
      ? { fiveHour: bwLive(q.backend.windows.fiveHour), weekly: bwLive(q.backend.windows.weekly), monthly: bwLive(q.backend.windows.monthly) }
      : undefined;
    let r2BackendMonthly = false;
    const category = rowCategory(a);
    const credit = category === 'metered' ? this._credit(a) : null;
    if (category !== 'metered') {
      // A third-party backend has no unified readings; its probed windows fill
      // the same slots.
      r1 = q.unified5h ?? backendWindows?.fiveHour?.utilization ?? null;
      r2 = q.unified7d ?? backendWindows?.weekly?.utilization ?? null;
      t1 = q.unified5hReset ?? backendWindows?.fiveHour?.resetAt ?? null;
      t2 = q.unified7dReset ?? backendWindows?.weekly?.resetAt ?? null;
      w1 = FIVE_HOUR_MS;
      w2 = SEVEN_DAY_MS;
      // A plan with a monthly window and no weekly one (the newer Kimi plans)
      // puts the month in the Wk slot rather than leaving it empty.
      if (r2 == null && q.unified7d == null && backendWindows?.monthly != null) {
        l2 = 'Mon';
        r2 = backendWindows.monthly.utilization;
        t2 = backendWindows.monthly.resetAt;
        w2 = MONTH_MS;
        r2BackendMonthly = true;
      }
    } else {
      l1 = 'Tok';
      l2 = 'Req';
      r1 = (q.tokensLimit != null && q.tokensRemaining != null)
        ? 1 - q.tokensRemaining / q.tokensLimit : null;
      r2 = (q.requestsLimit != null && q.requestsRemaining != null)
        ? 1 - q.requestsRemaining / q.requestsLimit : null;
      t1 = q.resetsAt ? new Date(q.resetsAt).getTime() : null;
      t2 = t1;
    }

    const limFor = this._limFor(a);
    // Per slot, not per row: a slot filled from a backend window reddens at the
    // limit of the bucket it answers to (backendWindowsOver), and only while
    // the window has a reset clock, without which nothing gates on it.
    const backendLim = (/** @type {any} */ w, /** @type {string} */ key) => (w?.resetAt != null ? limFor(key) : null);
    const r1Backend = q.unified5h == null && backendWindows?.fiveHour != null;
    const r2Backend = q.unified7d == null && backendWindows?.weekly != null;
    let th1 = r1Backend ? backendLim(backendWindows?.fiveHour, 'unified5h') : limFor(r1 === q.unified5h ? 'unified5h' : 'tokens');
    const th2 = r2Backend ? backendLim(backendWindows?.weekly, 'unified7d')
      : r2BackendMonthly ? backendLim(backendWindows?.monthly, 'unified7d')
        : limFor(r2 === q.unified7d ? 'unified7d' : 'requests');

    // A list with no five-hour window to draw (see _listLayout) starts the row
    // at the weekly bar.
    const weeklyFirst = !shortBar && category !== 'metered';
    // A row whose subscription meters no five-hour window (a Codex plan, or a
    // Claude Ultra plan once its 5-hour limit is lifted) draws only the weekly
    // bar even while other rows on the same list keep Ses/Wk: a `Ses -` cell
    // there said nothing. Keyed on the fact the reading left behind
    // (`sessionWindowStated`, see noteSessionWindow), never on `unified5h`
    // being empty: the expiry sweep nulls that every five hours on a row that
    // does have a session window, and the row would swing between the two
    // shapes. An account that has not reported keeps both cells, so the row
    // does not change shape at startup. A reading that is still present keeps
    // its cell whatever the flag says (showSessionRow): it may be the one
    // holding the account out of rotation. With two bars the weekly bar takes
    // the two cells' width (bar + `  Wk ` + bar) so the row still ends where
    // its neighbours do. In single-bar mode (no room for two) it takes the one
    // slot at its own width: the row would otherwise draw `Ses` over nothing
    // and leave out the weekly window, the only limit it has. A weekly reset
    // leaves the shape alone: it nulls `unified7d` until the next reading,
    // and the row draws an empty weekly bar meanwhile, not an empty Ses cell.
    const weeklyOnly = !weeklyFirst && category === 'unified' && !showSessionRow(q);
    // The mirror case: a plan with no shared weekly window (a Team seat). Its
    // one slot already holds the session bar, so only two-bar mode changes it.
    const sessionOnly = !weeklyFirst && showBoth && category === 'unified' && !showWeeklyRow(q);
    // `quotaBarStretch: false` keeps that lone bar at its own width, in its own
    // column, and leaves the other cell blank (not `Ses -`, which said nothing),
    // so the bar lines up with the same bar on the rows around it. Two-bar mode
    // only: in single-bar mode there is one slot and nothing to stretch.
    const unstretched = showBoth && (weeklyOnly || sessionOnly) && this.config?.quotaBarStretch === false;
    // The blank stands in for one `label bar` cell: three columns of label, a
    // space, the bar.
    const blankCell = ' '.repeat(3 + 1 + bw);
    if (weeklyFirst || (weeklyOnly && !unstretched)) [l1, r1, t1, w1, th1] = [l2, r2, t2, w2, th2];
    const bw1 = showBoth && (weeklyOnly || sessionOnly) && !unstretched ? bw * 2 + 6 : bw;

    // Keep the optional chaining: _renderAcct is called on instances built
    // without a config, and it read none before this line existed.
    const pctInBar = this.config?.quotaBarPercent === true;

    // Explicit "disabled for these models" mark (issue #85): a bucket the
    // account can't serve from even while it is otherwise active. A spent
    // shared 5h blocks everything and is already conveyed by the Ses bar +
    // status, so it's not repeated here.
    //
    // limFor, not thresholdFor: it is min(per-bucket threshold, per-account cap),
    // so the mark covers both ceilings and still judges each family against its
    // OWN configured threshold.
    //
    // The mark replaces the label of the bar it is about (BLOCKED_MARKS); only
    // a bucket whose bar this row does not draw falls back to the `⊘` tag.
    const blocked = barredFamilies(a, limFor);
    const marked = new Set();
    const mark = (/** @type {string} */ bucket, /** @type {string} */ label) => {
      if (!blocked.includes(bucket)) return label;
      marked.add(bucket);
      return red(BLOCKED_MARKS[bucket]);
    };
    const slotLabel = (/** @type {string} */ label) => (label === 'Wk ' ? mark('Wk', label) : label === 'Mon' ? mark('Mon', label) : label);

    const firstCell = unstretched && weeklyOnly ? blankCell : `${slotLabel(l1)} ${bar(r1, bw1, t1, w1, th1, pctInBar)}`;
    let line = ` ${sel}${cur} ${startSlot}${name} ${type}${status} ${firstCell}`;
    if (showBoth) {
      // Unstretched, a weekly-only row draws its bar here, in the Wk column; a
      // session-only row draws a blank. A row with neither reading counts as
      // weekly-only, as the stretched layout already treats it.
      if (!weeklyFirst && ((!weeklyOnly && !sessionOnly) || (unstretched && weeklyOnly))) line += `  ${slotLabel(l2)} ${bar(r2, bw, t2, w2, th2, pctInBar)}`;
      else if (unstretched && sessionOnly) line += `  ${blankCell}`;
      // A backend's monthly window has no unified slot; it draws its own bar
      // and is budgeted as a family column, like S7/F7.
      if (showFamily && backendWindows?.monthly != null && l2 !== 'Mon') {
        line += `  ${mark('Mon', 'Mon')} ${bar(backendWindows.monthly.utilization, bw, backendWindows.monthly.resetAt, MONTH_MS, backendLim(backendWindows.monthly, 'unified7d'), pctInBar)}`;
      }
      // Sonnet weekly bar — only shown when the usage probe has populated it. A
      // leading ► (in place of a padding space) marks a Sonnet route on this account.
      if (showFamily && q.unified7dSonnet != null) {
        line += `${famLead('sonnet')}${familyMark('sonnet')}${mark('Sonnet', 'S7')}  ${bar(q.unified7dSonnet, bw, q.unified7dSonnetReset, SEVEN_DAY_MS, limFor('unified7dSonnet'), pctInBar)}`;
      }
      // Fable weekly bar — only shown when the usage probe has populated it.
      if (showFamily && q.unified7dFable != null) {
        line += `${famLead('fable')}${familyMark('fable')}${mark('Fable', 'F7')}  ${bar(q.unified7dFable, bw, q.unified7dFableReset, SEVEN_DAY_MS, limFor('unified7dFable'), pctInBar)}`;
      }
      // Prepaid credit used this cycle, paced against the cycle like a weekly
      // bar, its countdown the days to the renewal. No threshold: rotation
      // gates nothing on it. Unknown spend (no cost-report reading yet) draws
      // the empty bar with the countdown.
      if (showFamily && credit) {
        const end = Date.parse(credit.cycleEnd);
        const start = Date.parse(credit.cycleStart);
        const span = Number.isFinite(end) && Number.isFinite(start) && end > start ? end - start : MONTH_MS;
        line += `  Cr  ${bar(credit.usedFraction, bw, Number.isFinite(end) ? end : null, span, null, pctInBar)}`;
      }
    }
    const untagged = blocked.filter(bucket => !marked.has(bucket));
    if (untagged.length) line += `  ${red('⊘ ' + untagged.join(' '))}`;
    // What is left of the prepaid credit, beside its bar.
    const prepaid = creditTag(credit);
    if (prepaid) line += `  ${creditColor(credit)(prepaid)}`;
    // Money tag last, so it sits at the end of the row where the eye lands after
    // the bars. Red once real money has moved, yellow while it only could.
    const money = spendTag(q, a.maxSpend);
    // Red once real money has moved (the tag then carries an amount), yellow
    // while it only could (a bare `$`, with or without its `/cap`).
    if (money) line += `  ${(/\d/.test(money.split('/')[0]) ? red : yellow)(money)}`;
    // Extra-usage fallback: allowed reads yellow like a bare `$`; serving on
    // it is billing now, so red like a billed amount.
    const xu = extraUsageTag(a.allowExtraUsage === true, this._onExtraUsage(a));
    if (xu) line += `  ${(xu === 'xu!' ? red : yellow)(xu)}`;
    // Free reset credits sit beside the money tag: both report what this
    // account holds in reserve rather than what it is currently spending.
    const credits = resetCreditTag(q);
    if (credits) line += `  ${cyan(credits)}`;
    // Switch-threshold tag (issue #409) trails everything else: it is a config
    // fact about the account, not a live state like the two tags above it, and
    // it is silent for the common case (no override, or one that just repeats
    // the fleet's own numbers) — see switchThresholdTag.
    const switchTag = switchThresholdTag(a, key => this.am.thresholdFor(key));
    if (switchTag) line += `  ${cyan(switchTag)}`;
    // The end time the operator set, as a countdown: yellow while it is ahead
    // and moving traffic here, dim once it has passed.
    const ends = endsTag(a);
    if (ends) line += `  ${(ends === 'ended' ? dim : yellow)(ends)}`;
    // Routing tag trails even that: where the account's traffic physically
    // leaves the machine, when the operator pinned it to its own proxy.
    // Left out when the row's budget had no room for it (`routeTags`, budgetFor).
    const routeTag = routeTags ? routingTag(a) : '';
    if (routeTag) line += `  ${cyan(routeTag)}`;
    return line;
  }

  /** The account's prepaid-credit view: built by the manager in-process, read
   * off the status payload attached (where `credit` already is the view).
   * @param {any} a */
  _credit(a) {
    return typeof this.am.creditStatus === 'function' ? this.am.creditStatus(a) : (a.credit ?? null);
  }

  /** Whether the account behind this row is serving on extra usage. Asked of
   * the manager, which answers the same way in-process and attached.
   * @param {{ index: number, onExtraUsage?: boolean }} a */
  _onExtraUsage(a) {
    return typeof this.am.onExtraUsage === 'function' ? this.am.onExtraUsage(a.index) : a.onExtraUsage === true;
  }

  /** Why the account is out of rotation: the manager's verdict live, the payload's attached.
   * @param {any} a */
  _unavailable(a) {
    return typeof this.am.unavailableReason === 'function' ? this.am.unavailableReason(a) : (a.unavailable ?? null);
  }

  /**
   * The `viewH` lines of `body` to draw, scrolled so that line `sel` (the
   * cursor row, or -1 for none) is on screen and never under the edge markers.
   * A body that fits is returned as is. Otherwise the first and last visible
   * lines become `↑ N more` / `↓ N more` markers whenever there is something
   * past them, so the fold is never silent. The scroll position persists
   * between frames (`setScroll`) and only moves when the cursor would leave
   * the window, so paging with ↑↓ reads like a list, not a jump per keypress.
   * @param {string[]} body
   * @param {number} sel
   * @param {number} viewH
   */
  _viewport(body, sel, viewH) {
    const n = body.length;
    if (n <= viewH || viewH < 3) { this.setScroll = 0; return body.slice(0, Math.max(0, viewH)); }
    let top = Math.min(Math.max(0, this.setScroll || 0), n - viewH);
    if (sel >= 0) {
      // One line of margin at each edge is where a marker may be drawn; the
      // cursor row must never be the line a marker replaces.
      if (sel < top + 1) top = Math.max(0, sel - 1);
      if (sel > top + viewH - 2) top = Math.min(n - viewH, sel - viewH + 2);
    }
    this.setScroll = top;
    const out = body.slice(top, top + viewH);
    if (top > 0) out[0] = dim(`  ↑ ${top} more`);
    if (top + viewH < n) out[viewH - 1] = dim(`  ↓ ${n - top - viewH} more`);
    return out;
  }

  /**
   * Draws the settings screen into `lines`; returns the index in `lines` of the
   * cursor row, or -1 when no row is selected (so the caller can keep it on screen).
   * @param {string[]} lines
   */
  _renderSettings(lines) {
    const fields = this._settingsFields();
    if (this.setIdx >= fields.length) this.setIdx = Math.max(0, fields.length - 1);
    const selId = fields[this.setIdx]?.id;
    let selLine = -1;
    const byId = id => fields.find(f => f.id === id);

    // Render a navigable setting row with a BIOS-style highlight bar on the
    // cursor row. Read-only info rows pass field=null and never highlight.
    const row = field => {
      const selected = field && field.id === selId;
      const label = (field ? field.label : '').padEnd(16);
      const value = field ? field.value() : '';
      if (selected) {
        selLine = lines.length;   // the row is pushed right after this returns
        const hint = field.hint ? `   ${dim(field.hint)}` : '';
        const inner = rpad(` ${label}  ${strip(value)} `, 34);
        return `  ${cyan('▸')}${REV}${inner}${RESET}${hint}`;
      }
      return `    ${dim(label)}  ${value}`;
    };
    // A plain read-only info line (not selectable), aligned with the rows above.
    const info = (label, value) => `    ${dim(label.padEnd(16))}  ${value}`;

    lines.push('');
    // ── Rotation
    lines.push(bold('  Rotation') + dim('  — switch accounts when quota crosses the threshold'));
    lines.push(row(byId('threshold')));
    lines.push(row(byId('autoRedeemResets')));
    lines.push(dim('  Spend a free Codex rate-limit reset credit when the whole pool'));
    lines.push(dim('  is dry. Irreversible and scarce — off unless you say otherwise.'));
    lines.push('');
    // ── Quota probe
    lines.push(bold('  Quota probe') + dim('  — refresh idle accounts from the usage endpoint'));
    lines.push(row(byId('probe')));
    lines.push(row(byId('probeDisabledAccounts')));
    lines.push(dim('  Also refresh accounts you disabled. Refreshes their tokens too.'));
    lines.push('');
    // ── Quota bars
    lines.push(bold('  Quota bars') + dim('  — what the bar on each account row carries'));
    lines.push(row(byId('quotaBarPercent')));
    lines.push(row(byId('quotaBarStretch')));
    lines.push(dim('  A row with one window (no 5-hour limit) widens its bar across both columns.'));
    lines.push('');
    // ── Activity log
    lines.push(bold('  Activity log') + dim('  — what to do with Claude Code\'s telemetry'));
    lines.push(row(byId('eventlog')));
    if (byId('sessionTitles')) lines.push(row(byId('sessionTitles')));
    lines.push('');
    // ── Launch
    lines.push(bold('  Launch') + dim('  — how `teamclaude run` and `env` reach the proxy when no flag says'));
    lines.push(row(byId('clientMode')));
    lines.push('');
    // ── Routing
    lines.push(bold('  Routing') + dim('  — pin model families to specific accounts, or block them outright'));
    lines.push(row(byId('routes')));
    lines.push(row(byId('blocklist')));
    lines.push('');
    // ── Accounts
    lines.push(bold('  Accounts') + dim('  — add (import / API key), remove, or set the order they list in'));
    lines.push(row(byId('addAccount')));
    if (byId('removeAccount')) lines.push(row(byId('removeAccount')));
    if (byId('orderAccounts')) lines.push(row(byId('orderAccounts')));
    if (byId('accountSort')) {
      lines.push(row(byId('accountSort')));
      lines.push(dim('  A reset sort lists the account whose window ends soonest first;'));
      lines.push(dim('  S7/F7 read the weekly window on an account without one. The'));
      lines.push(dim('  arranged order breaks ties.'));
    }
    lines.push('');
    // ── Network
    // Drawn before the sx.org block, which returns early when sx is unavailable:
    // this setting is the one a host behind a corporate proxy needs, and it must
    // not disappear along with an unrelated integration.
    lines.push(bold('  Network') + dim('  — how this machine reaches Anthropic'));
    lines.push(row(byId('upstreamProxy')));
    if (byId('accountProxy')) lines.push(row(byId('accountProxy')));
    lines.push(dim('  Set when the machine has no direct route out (HTTPS_PROXY is'));
    lines.push(dim('  picked up automatically). Applies to requests, login and refresh.'));
    if (byId('accountProxy')) {
      lines.push(dim('  An account proxy carries ONE account instead, all of its traffic:'));
      lines.push(dim('  socks5h://user:pass@host:1080 (also socks5, socks4a, socks4, http).'));
    }
    lines.push('');
    // ── sx.org
    lines.push(bold('  sx.org proxy') + dim('  — route upstream via a residential IP (429 workaround)'));
    lines.push('');
    if (!this.sx) { lines.push(yellow('  Unavailable in this build.')); return selLine; }
    const key = this.config.sx?.apiKey;
    const mode = this.sx.getMode();
    const p = this.sx.getProxy?.();
    const proxyStr = mode === 'off' ? gray('—')
      : this.sx.isProvisioned() ? green(`${p.host}:${p.port}`)
      : key ? yellow('not provisioned')
      : gray('no key');
    const b = this.sxBalance;
    lines.push(row(byId('sxmode')));
    lines.push(row(byId('sxkey')));
    lines.push(info('Proxy', proxyStr));
    lines.push(info('Balance', b ? green('$' + Number(b.balance).toFixed(4)) : dim('…')));
    if (byId('sxclear')) lines.push(row(byId('sxclear')));
    lines.push('');
    lines.push(dim('  always    tunnel ALL upstream traffic through sx.org'));
    lines.push(dim('  on 429    only retry through sx.org after a 429 (fresh IP)'));
    lines.push(dim('  off       never use sx.org (API key is kept)'));
    lines.push('');
    lines.push(dim('  TLS stays end-to-end; residential traffic is metered by sx.org.'));
    if (!key) {
      lines.push('');
      lines.push(dim('  No sx.org account yet? Signing up via https://sx.org/c/ufVrLW'));
      lines.push(dim('  costs nothing extra and supports TeamClaude development.'));
    }
    return selLine;
  }

  // ── routes editor ──────────────────────────────────

  _keyRoutes(k) {
    const routes = this.config.routes || [];
    const n = routes.length;
    if (this.routeIdx >= n) this.routeIdx = Math.max(0, n - 1);
    if ((k === 'up' || k === 'k') && n) this.routeIdx = (this.routeIdx - 1 + n) % n;
    else if ((k === 'down' || k === 'j') && n) this.routeIdx = (this.routeIdx + 1) % n;
    else if (k === 'a') this._routeEdit(null);
    else if (k === 'e' && n) this._routeEdit(routes[this.routeIdx]);
    else if (k === 'd' && n) this._routeDelete(this.routeIdx);
    else if (k === 'esc' || k === 'q') { this.mode = 'settings'; this.setIdx = 0; }
  }

  // Prompt for one route field, prefilled, returning to the routes screen.
  // Unlike _promptInput this passes empty values through (so optional fields can
  // be left blank) and lets the caller chain the next prompt.
  _routePrompt(label, prefill, cb) {
    this.mode = 'input';
    this.inputReturn = 'routes';
    this.inputPrompt = label;
    this.inputBuf = prefill || '';
    this.inputCb = v => cb((v || '').trim());
  }

  // A modal list picker used by the routes editor so fixed-choice fields are
  // selected rather than typed. `multi` gives a checkbox multi-select (Space
  // toggles, Enter confirms the set); otherwise it's single-select (Enter picks
  // the highlighted row). `cb` receives the chosen value(s). Esc/q cancels
  // without calling cb — which, like the text prompts, abandons the whole edit.
  _openPicker({ title, hint, items, multi, selected, cb }) {
    this.mode = 'pick';
    this.pickReturn = 'routes';
    this.pick = {
      title, hint, items, multi, cb,
      idx: multi ? 0 : Math.max(0, items.findIndex(it => it.value === (selected || ''))),
      sel: new Set(multi ? (selected || []) : []),
    };
  }

  // Checklist of the loaded accounts. Preselects the route's current members;
  // selecting none means "all accounts" (route.accounts is then omitted).
  _pickAccounts(preselected, cb) {
    this._openPicker({
      title: 'Route accounts',
      hint: 'Space toggles — none selected = all accounts',
      multi: true,
      selected: preselected,
      items: this.am.accounts.map(a => ({ label: a.name, value: a.name })),
      cb,
    });
  }

  // Which weekly quota bucket meters the route (auto = pick by model family).
  _pickBucket(current, cb) {
    this._openPicker({
      title: 'Quota bucket',
      hint: 'weekly bucket this route is metered against',
      multi: false,
      selected: current,
      items: [
        { label: 'auto (by model family)', value: '' },
        { label: 'unified7d (shared weekly)', value: 'unified7d' },
        { label: 'unified7dFable', value: 'unified7dFable' },
        { label: 'unified7dSonnet', value: 'unified7dSonnet' },
      ],
      cb,
    });
  }

  // The dashboard marker color for the route (default = plain cyan).
  _pickColor(current, cb) {
    this._openPicker({
      title: 'Marker color',
      hint: 'highlights this route on the dashboard',
      multi: false,
      selected: current,
      items: [
        { label: 'default', value: '' },
        ...ROUTE_COLORS.map(c => ({ label: c, value: c, paint: routeColorFn(c) })),
      ],
      cb,
    });
  }

  _keyPick(k) {
    const p = this.pick;
    if (!p) { this.mode = this.pickReturn; return; }
    const len = p.items.length;
    if (k === 'up' || k === 'k') p.idx = Math.max(0, p.idx - 1);
    else if (k === 'down' || k === 'j') p.idx = Math.min(len - 1, p.idx + 1);
    else if (p.multi && (k === ' ' || k === 'x')) {
      const v = p.items[p.idx]?.value;
      if (v != null) { p.sel.has(v) ? p.sel.delete(v) : p.sel.add(v); }
    }
    else if (k === 'enter') {
      const cb = p.cb;
      this.pick = null;
      this.mode = this.pickReturn;
      if (p.multi) cb?.(p.items.filter(it => p.sel.has(it.value)).map(it => it.value));
      else cb?.(p.items[p.idx]?.value ?? '');
    }
    else if (k === 'esc' || k === 'q') { this.pick = null; this.mode = this.pickReturn; }
  }

  _renderPick(lines) {
    const p = this.pick;
    if (!p) return;
    lines.push('');
    lines.push(bold('  ' + p.title) + (p.hint ? dim('  — ' + p.hint) : ''));
    lines.push('');
    if (!p.items.length) {
      lines.push(gray('    (no accounts loaded — a route with none set serves all)'));
      return;
    }
    p.items.forEach((it, i) => {
      const cur = i === p.idx;
      const cursor = cur ? cyan('▸') : ' ';
      const mark = p.multi
        ? (p.sel.has(it.value) ? green('[x]') : dim('[ ]'))
        : (cur ? cyan('◉') : dim('◯'));
      const paint = it.paint || (s => s);
      lines.push(`   ${cursor} ${mark} ${paint(cur ? bold(it.label) : it.label)}`);
    });
  }

  // Guided add/edit: name → glob(s) → accounts → bucket → save. `orig` is the
  // existing route being edited, or null when adding.
  _routeEdit(orig) {
    const draft = {
      match: (orig ? (Array.isArray(orig.match) ? orig.match : [orig.match]) : []).join(', '),
      accounts: (orig?.accounts || []).join(', '),
      bucket: orig?.bucket || '',
      color: orig?.color || '',
    };
    this._routePrompt('Route name', orig?.name || '', name => {
      if (!name) { this._addLog('Route name required — cancelled'); this.mode = 'routes'; return; }
      draft.name = name;
      this._routePrompt('Model glob(s), comma-separated (e.g. *fable*)', draft.match, match => {
        if (!match) { this._addLog('At least one glob required — cancelled'); this.mode = 'routes'; return; }
        draft.match = match;
        // Accounts, bucket and color are all fixed-choice, so they're pickers
        // rather than typed fields — no free text, and no giant account-name hint
        // that used to spill off the footer (issue #130). Only name and glob stay
        // typed, since those are arbitrary strings.
        this._pickAccounts(splitCsv(draft.accounts), accts => {
          draft.accounts = accts.join(', ');
          this._pickBucket(draft.bucket, bucket => {
            draft.bucket = bucket;
            this._pickColor(draft.color, color => {
              draft.color = color;
              this._routeSave(draft, orig);
            });
          });
        });
      });
    });
  }

  async _routeSave(draft, orig) {
    const route = { name: draft.name, match: splitCsv(draft.match) };
    const accounts = splitCsv(draft.accounts);
    if (accounts.length) route.accounts = accounts;
    if (draft.bucket) route.bucket = draft.bucket;
    if (draft.color) {
      if (isRouteColor(draft.color)) route.color = draft.color.toLowerCase();
      else this._addLog(`Unknown color "${draft.color}" — using default`);
    }

    this.config.routes = this.config.routes || [];
    const at = orig ? this.config.routes.indexOf(orig)
      : this.config.routes.findIndex(r => r.name === route.name);
    if (at >= 0) this.config.routes[at] = route; else this.config.routes.push(route);

    this.am.setRoutes(this.config.routes); // apply to the running rotation immediately
    try { await this.saveConfig(this.config); this._addLog(`Route "${route.name}" saved`); }
    catch (e) { this._addLog(`Failed to save route: ${e.message}`); }
    this.mode = 'routes';
    this.routeIdx = at >= 0 ? at : this.config.routes.length - 1;
    if (this.running) this.render();
  }

  async _routeDelete(idx) {
    const routes = this.config.routes || [];
    const r = routes[idx];
    if (!r) return;
    routes.splice(idx, 1);
    this.am.setRoutes(routes);
    try { await this.saveConfig(this.config); this._addLog(`Route "${r.name}" deleted`); }
    catch (e) { this._addLog(`Failed to save: ${e.message}`); }
    this.routeIdx = Math.max(0, Math.min(idx, routes.length - 1));
    if (this.running) this.render();
  }

  _keyBlocklist(k) {
    const list = this.config.blockedModels || [];
    const n = list.length;
    if (this.blockIdx >= n) this.blockIdx = Math.max(0, n - 1);
    if ((k === 'up' || k === 'k') && n) this.blockIdx = (this.blockIdx - 1 + n) % n;
    else if ((k === 'down' || k === 'j') && n) this.blockIdx = (this.blockIdx + 1) % n;
    else if (k === 'a') this._blocklistAdd();
    else if (k === 'd' && n) this._blocklistDelete(this.blockIdx);
    else if (k === 'esc' || k === 'q') { this.mode = 'settings'; this.setIdx = 0; }
  }

  // Prompt for a model glob and add it to the blocklist, staying on the editor.
  _blocklistAdd() {
    this.mode = 'input';
    this.inputReturn = 'blocklist';
    this.inputPrompt = 'Block model glob (e.g. *fable*)';
    this.inputBuf = '';
    this.inputCb = v => this._doBlocklistAdd((v || '').trim());
  }

  async _doBlocklistAdd(pat) {
    if (!pat) { this._addLog('Blocklist add cancelled'); return; }
    this.config.blockedModels = this.config.blockedModels || [];
    if (this.config.blockedModels.includes(pat)) { this._addLog(`"${pat}" already blocked`); return; }
    this.config.blockedModels.push(pat);
    this.blockIdx = this.config.blockedModels.length - 1;
    try { await this.saveConfig(this.config); this._addLog(`Blocked model "${pat}"`); }
    catch (e) { this._addLog(`Failed to save: ${e.message}`); }
    if (this.running) this.render();
  }

  async _blocklistDelete(idx) {
    const list = this.config.blockedModels || [];
    const pat = list[idx];
    if (pat == null) return;
    list.splice(idx, 1);
    this.blockIdx = Math.max(0, Math.min(idx, list.length - 1));
    try { await this.saveConfig(this.config); this._addLog(`Unblocked "${pat}"`); }
    catch (e) { this._addLog(`Failed to save: ${e.message}`); }
    if (this.running) this.render();
  }

  _renderBlocklist(lines) {
    const list = this.config.blockedModels || [];
    lines.push('');
    lines.push(bold('  Blocked models') + dim('  — requests whose model matches a glob are rejected, not forwarded'));
    lines.push('');
    if (!list.length) {
      lines.push(gray('    Nothing blocked. Press [a] to add a glob (e.g. *fable*).'));
    } else {
      list.forEach((pat, i) => {
        const sel = i === this.blockIdx;
        const cursor = sel ? cyan('▸') : ' ';
        lines.push(`   ${cursor} ${red('✗')} ${sel ? bold(pat) : pat}`);
      });
    }
  }

  _renderRoutes(lines) {
    const routes = this.config.routes || [];
    lines.push('');
    lines.push(bold('  Routes') + dim('  — pin model globs to specific accounts (first match wins)'));
    lines.push('');
    if (!routes.length) {
      lines.push(gray('    No routes configured. Press [a] to add one.'));
    } else {
      routes.forEach((r, i) => {
        const sel = i === this.routeIdx;
        const cursor = sel ? cyan('▸') : ' ';
        const match = (Array.isArray(r.match) ? r.match : [r.match]).join(', ');
        const accts = (r.accounts && r.accounts.length) ? r.accounts.join(' ') : dim('(all accounts)');
        const bucket = r.bucket ? dim(`  [${r.bucket}]`) : '';
        const name = rpad(r.name || '(unnamed)', 14);
        lines.push(`   ${cursor} ${sel ? bold(name) : name} ${cyan(rpad(match, 22))} ${dim('→')} ${accts}${bucket}`);
      });
    }
    // Auto-detected routes (read-only) for context — a family metered separately
    // with no configured route. Pin one by adding a route with the same glob.
    const auto = this.am.getRoutes().filter(r => r.autocreated);
    if (auto.length) {
      lines.push('');
      lines.push(dim('  Auto-detected (not saved):'));
      for (const r of auto) {
        lines.push(dim(`     ${r.match.join(', ')} → ${r.accounts.map(a => a.name).join(' ')}`));
      }
    }
  }

  _renderFooter() {
    switch (this.mode) {
      case 'normal':
        return this.remote
          ? ` ${bold('s')}witch  ${bold('R')}eload  ${bold('q')}uit`
          : ` ${bold('s')}witch  ${this.am.accounts.length > 0 ? `${bold('m')}anage  ` : ''}${this.loginAccount ? `${bold('l')}ogin  ` : ''}${bold('p')}robe quota  ${bold('R')}eload  ${bold('g')} settings  ${bold('q')}uit`;
      case 'settings':
        return ` ${dim('↑↓')} navigate  ${dim('←→')} change  ${bold('Enter')} edit  ${bold('Esc')} back`;
      case 'routes':
        return ` ${dim('↑↓')} select  ${bold('a')}dd  ${bold('e')}dit  ${bold('d')}elete  ${bold('Esc')} back`;
      case 'pick':
        return this.pick?.multi
          ? ` ${dim('↑↓')} move  ${bold('Space')} toggle  ${bold('Enter')} confirm  ${bold('Esc')} cancel`
          : ` ${dim('↑↓')} move  ${bold('Enter')} select  ${bold('Esc')} cancel`;
      case 'blocklist':
        return ` ${dim('↑↓')} select  ${bold('a')}dd  ${bold('d')}elete  ${bold('Esc')} back`;
      case 'select': {
        if (this.selAction === 'switch' && this.remote) {
          return ` ${dim('↑↓')} select  ${bold('Enter')} switch  ${bold('Esc')} cancel`;
        }
        if (this.selAction === 'switch') {
          const target = this.selRoute
            ? routeColorFn(this.selRoute.color)(`route ${this.selRoute.name}`)
            : 'default';
          return ` ${dim('↑↓')} select  ${dim('←→')} target: ${target}  ${bold('Enter')} pin  ${bold('Esc')} cancel`;
        }
        // Both keys leave, because each move is applied as it is made and written
        // on the way out at the latest: there is no pending change for one to
        // commit and the other to throw away, and
        // offering "cancel" would promise an undo this screen does not have.
        if (this.selAction === 'reorder') {
          return ` ${dim('↑↓')} select  ${dim('←→')} move  ${bold('Enter')}/${bold('Esc')} done`;
        }
        if (this.selAction === 'manage') {
          return ` ${dim('↑↓')} select  ${bold('Enter')} manage  ${bold('Esc')} cancel`;
        }
        if (this.selAction === 'login') {
          return ` ${dim('↑↓')} select  ${bold('Enter')} sign in via browser  ${bold('Esc')} cancel`;
        }
        const act = this.selAction === 'routing' ? 'set its proxy' : 'remove';
        return ` ${dim('↑↓')} select  ${bold('Enter')} ${act}  ${bold('Esc')} cancel`;
      }
      case 'add':
        return ` ${bold('i')}mport Claude Code  ${bold('k')} API key  ${bold('Esc')} cancel`;
      case 'input':
        return ` ${this.inputPrompt}: ${this.inputSecret ? '*'.repeat(this.inputBuf.length) : this.inputBuf}█`;
      case 'resets': {
        const panel = this.resetsPanel;
        if (panel?.busy) return yellow(bold(' spending…'));
        const grant = panel?.details?.grants[panel.idx];
        if (panel?.confirming && grant) {
          const W = process.stdout.columns || 80;
          const prefix = `Spend 1 ${RESET_KIND_LABEL[grant.kind].toLowerCase()} on "`;
          const suffix = '"? y/N';
          const name = strip(truncate(safeLine(panel.account.name, 64), Math.max(0, W - vw(prefix + suffix) - 1)));
          const warnings = grant.warnings.length ? ` · ${grant.warnings.map(w => sanitizeText(w)).join(' · ')}` : '';
          return yellow(bold(truncate(` ${prefix}${name}${suffix}${warnings}`, W)));
        }
        return ` ${dim('↑↓')} move  ${bold('Enter')} spend  ${bold('r')} re-read  ${bold('Esc')} close`;
      }
      case 'manage': {
        const panel = this.manage;
        if (panel?.confirming?.confirm) {
          return yellow(bold(truncate(` ${panel.confirming.confirm}`, process.stdout.columns || 80)));
        }
        return ` ${dim('↑↓')} move  ${bold('Enter')} change  ${bold('Esc')} back`;
      }
      case 'login': {
        // `c` is only a key while the field is empty (see _keyLogin), so it
        // is only offered then.
        const login = this.login;
        const panelKeys = login?.prompt && !login.buf ? `  ${bold('c')} copy link` : '';
        return ` ${bold('Enter')} submit  ${bold('Esc')} cancel${panelKeys}`;
      }
      default:
        return '';
    }
  }
}
