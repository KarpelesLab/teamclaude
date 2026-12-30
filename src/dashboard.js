// The status dashboard: a single self-contained HTML page served at
// GET /teamclaude/dashboard, rendering /teamclaude/status for humans.
//
// The page itself contains NO data — it is a static asset whose script fetches
// /teamclaude/status (same origin) with the proxy key and re-renders every few
// seconds. That split is what lets the asset be served without the key (a
// browser address bar cannot send x-api-key) while every byte of actual status
// stays behind the existing gate. The key is asked for only when the server
// refuses the page without one (401/403; loopback browsers are exempt), and is
// kept in localStorage; a later refusal (wrong or rotated key) asks again.
//
// Self-contained on purpose: no external scripts, styles, or fonts, so the
// page works on air-gapped deployments and adds no third-party surface. All
// rendering uses textContent — status fields (account names, client names) are
// operator/OAuth-derived, but they still never reach innerHTML.

import { createHash } from 'node:crypto';
import { UNAVAILABLE_TEXT, RESET_CREDIT_MAX_AGE_MS, outsideSpendText, forecastText, fleetForecastText, showSessionRow, showWeeklyRow, creditText, heldResetKinds, heldResetCredits, probeRetryAt, clockText } from './status-renderer.js';
import { USAGE_WINDOWS } from './client-usage.js';
import { EVENT_LOG_CAPACITY, displayText } from './event-log.js';
import { CREDIT_EXPIRY_WINDOW_MS } from './codex-reset-credits.js';
import { logoDataUrl, logoMarkup } from './logo.js';
import { ARCHIVO_WOFF2_BASE64 } from './dashboard-font.js';
import { resolveSwitchThreshold, resolveFleetThreshold, resolveMaxUsage } from './model.js';

/**
 * Compare each window separately. A weekly limit can block a fresh session,
 * but it does not mean the provider reported 100% five-hour usage.
 * @param {any[]} accounts
 * @param {string} provider
 * @param {number} now
 */
export function subscriptionStatus(accounts, provider, now) {
  const logins = accounts.filter(a => a.provider === provider && a.type === 'oauth' && !a.backend);
  const enabled = logins.filter(a => !a.disabled);
  const ready = enabled.filter(a => !a.cordoned && !needsSignIn(a) && a.status !== 'error' &&
    !(parseTs(a.pausedUntil) > now) && (!a.unavailable || servingOnExtraUsage(a)));
  /** @param {string} key @param {string} label */
  function windowUse(key, label) {
    const values = [];
    let exempt = 0;
    for (const account of enabled) {
      const q = account.quota || {};
      if (key === 'unified5h' ? !showSessionRow(q) : !showWeeklyRow(q) || q.planPeriod === 'monthly') {
        exempt++;
        continue;
      }
      if (parseTs(q[key + 'Reset']) <= now || !Number.isFinite(q[key])) continue;
      values.push(q[key]);
    }
    return {
      label, read: values.length, expected: enabled.length - exempt,
      peak: values.length ? Math.min(1, Math.max(0, ...values)) : null,
    };
  }
  return {
    total: logins.length, enabled: enabled.length, ready: ready.length,
    windows: [windowUse('unified5h', '5-hour'), windowUse('unified7d', '7-day')],
    credits: provider === 'codex' ? codexResetsSummary(enabled, now) : null,
    plans: uniqSorted(enabled.map(a => a.plan).filter(Boolean)),
  };
}

/** @param {any} quota @param {string} key */
function sharedUsage(quota, key) {
  if (key !== 'tokens' && key !== 'requests') return quota[key];
  var limit = quota[key + 'Limit'];
  var left = quota[key + 'Remaining'];
  return limit > 0 && left != null ? 1 - left / limit : null;
}

/** @param {any} account @param {any} status @param {string} key */
function sharedLimitReached(account, status, key) {
  var used = sharedUsage(account.quota || {}, key);
  var threshold = resolveSwitchThreshold(account.switchThreshold, key, resolveFleetThreshold(status.switchThreshold, status.switchThresholds, key));
  var cap = resolveMaxUsage(account.maxUsage, key);
  return typeof used === 'number' && used >= Math.min(threshold, cap == null ? 1 : cap);
}

/**
 * A reset is a bucket event. A return requires all blocking shared
 * windows to clear, and a model-specific reset never restores a whole seat.
 * @param {any} status
 * @param {number} now
 * @param {number} warning
 */
export function resetPlan(status, now, warning) {
  var days = [0, 0, 0];
  var unknown = 0;
  var low = 0;
  var enabled = 0;
  var near = 0;
  /** @type {any[]} */
  var rows = [];
  /** @type {{at:number, name:string, label:string}[]} */
  var resets = [];
  (status.accounts || []).forEach(function (/** @type {any} */ a) {
    if (a.disabled) return;
    enabled++;
    var q = a.quota || {};
    var state = accountState(a, status, now);
    /** @type {number[]} */
    var blocked = [];
    var close = false;
    var short = false;
    /** @type {Record<string, string>} */
    var labels = { unified5h: '5-hour', unified7d: q.planPeriod === 'monthly' ? 'Monthly' : '7-day', tokens: 'Tokens', requests: 'Requests' };
    var budgets = ['tokens', 'requests'].filter(function (key) { return q[key + 'Limit'] > 0; });
    var shared = q.unified5h != null || q.unified7d != null || q.unified5hReset || q.unified7dReset;
    var keys = shared || (!budgets.length && a.type !== 'apikey') ? ['unified5h', 'unified7d'] : [];
    // The proxy records a single reset time for both API-key dimensions.
    var apiReset = parseTs(q.resetsAt);
    if (budgets.length && apiReset > now) {
      resets.push({ at: apiReset, name: a.name, label: budgets.map(function (k) { return labels[k]; }).join(' / ') });
    }
    keys = keys.concat(budgets);
    if (!keys.length) keys.push('tokens', 'requests');
    var meters = keys.map(function (key) {
      var budget = key === 'tokens' || key === 'requests';
      var m = quotaMeter(labels[key], sharedUsage(q, key), budget ? q.resetsAt : q[key + 'Reset']);
      if ((key === 'unified5h' && !showSessionRow(q)) || (key === 'unified7d' && !showWeeklyRow(q))) m.note = 'No limit';
      var at = parseTs(m.resetAt);
      if (!budget && at > now) resets.push({ at: at, name: a.name, label: m.label });
      if (m.used != null && !(at <= now)) {
        if (m.used >= warning) { close = true; if (key === 'unified5h') short = true; }
        if (sharedLimitReached(a, status, key)) blocked.push(at);
      }
      return m;
    });
    var models = scopedWeeklyRows(q);
    models.forEach(function (m) {
      var at = parseTs(m.resetAt);
      if (at > now) resets.push({ at: at, name: a.name, label: m.label });
    });
    if (short) low++;
    if (close) near++;
    var back = 0;
    if (state.limited && !a.cordoned && !needsSignIn(a) && a.status !== 'error') {
      var latest = Math.max.apply(null, [state.backAt || 0].concat(blocked));
      if (blocked.length && isFinite(latest) && state.backAt && !(a.endsAt && a.endsAt <= latest)) {
        back = latest;
        var day = Math.ceil((back - now) / 86400000) - 1;
        if (day >= 0 && day < 3) days[day]++;
      } else unknown++;
    }
    var label = needsSignIn(a) ? 'Sign in again' : a.cordoned ? 'Draining' :
      parseTs(a.pausedUntil) > now ? 'Rate-limited · waiting' :
      state.limited ? (meters.some(function (m) { return m.used === 1; }) ? 'Out of quota' : 'Limit reached') :
      state.state === 'resting' ? accountStatusText(a) : close ? 'Near limit' :
      a.sessions || state.state === 'routing' ? 'Active' : 'Standby';
    rows.push({ account: a, meters: meters, models: models, label: label, short: short, back: back });
  });
  resets.sort(function (a, b) { return a.at - b.at; });
  rows.sort(function (a, b) { return Number(b.short) - Number(a.short) || (a.back || Infinity) - (b.back || Infinity); });
  return { days: days, unknown: unknown, low: low, near: near, enabled: enabled, rows: rows, resets: resets };
}

/**
 * The calendar includes disabled accounts and independent model limits. A
 * scheduled reset says nothing about when routing can use the account again.
 * @param {any[]} accounts
 * @param {number} now
 * @param {number} warning
 */
export function resetCalendar(accounts, now, warning) {
  return accounts.map(a => {
    const q = a.quota || {};
    const meters = [];
    if ((!a.backend && a.type !== 'apikey') || statesWindows(q) || q.unified5hReset || q.unified7dReset) {
      if (showSessionRow(q)) meters.push(quotaMeter('5-hour', q.unified5h, q.unified5hReset));
      if (showWeeklyRow(q)) meters.push(quotaMeter(q.planPeriod === 'monthly' ? 'Monthly' : '7-day', q.unified7d, q.unified7dReset));
    }
    for (const m of scopedWeeklyRows(q)) meters.push(quotaMeter(m.label + ' weekly', m.utilization, m.resetAt));
    if (q.tokensLimit > 0) meters.push(quotaMeter('Tokens', sharedUsage(q, 'tokens'), q.resetsAt));
    if (q.requestsLimit > 0) meters.push(quotaMeter('Requests', sharedUsage(q, 'requests'), q.resetsAt));
    if (q.resetsAt && !(q.tokensLimit > 0 || q.requestsLimit > 0)) meters.push(quotaMeter('API limit', null, q.resetsAt));
    if (a.credit) meters.push(quotaMeter('Credit cycle', a.credit.usedFraction, a.credit.cycleEnd));
    const backend = backendQuotaRows(q.backend, now);
    for (const m of backend.rows) meters.push(quotaMeter(m.label, m.utilization, m.resetAt));

    const times = new Map();
    let recent = 0;
    let peak = null;
    let lowSoon = false;
    for (const m of meters) {
      const at = parseTs(m.resetAt);
      if (at <= now) {
        if (now - at < 30 * 60000) recent = Math.max(recent, at);
        m.used = null;
        continue;
      }
      if (Number.isFinite(at)) {
        if (!times.has(at)) times.set(at, []);
        times.get(at).push(m.label);
      }
      if (m.used == null) continue;
      peak = Math.max(peak || 0, m.used);
      if (m.used >= warning && at - now <= 3600000) lowSoon = true;
    }
    const events = [...times].map(([at, labels]) => ({ at, label: labels.join(' / ') })).sort((x, y) => x.at - y.at);
    const next = events[0]?.at ?? Infinity;
    const unused = a.usage?.totalRequests === 0 && !a.usage.lastUsed;
    return { account: a, meters, events, next, recent, peak, lowSoon, unused, balance: backend.text };
  }).sort((a, b) => a.next - b.next);
}

export function renderDashboardHtml() {
  return PAGE;
}

/**
 * The body of every `<script>` in the page, in order. Attribute-free tags only,
 * which is all this page has and all the hash policy can admit anyway.
 *
 * @param {string} html
 */
export function inlineScripts(html) {
  const out = [];
  const re = /<script>([\s\S]*?)<\/script>/g;
  let m;
  while ((m = re.exec(html)) !== null) out.push(m[1]);
  return out;
}

/**
 * Content-Security-Policy for the dashboard, sent by the server with the page.
 *
 * The page holds the proxy key in localStorage, so the policy is the backstop
 * for a script that should never run there: nothing loads from anywhere
 * (`default-src 'none'`), each inline script (the theme bootstrap in `<head>`
 * and the main script) is admitted by its hash rather than by
 * `'unsafe-inline'` — the page is static, so the hashes are stable — and the
 * only network the script may touch is this origin, for status and switch.
 * Styles need `'unsafe-inline'` because the layout uses `style=` attributes,
 * which hashes do not cover; CSSOM writes (`el.style.width = …`) are not
 * governed by CSP at all. `img-src data:` admits embedded images for the tab icon,
 * which is the logo inlined as a `data:` URL in `<head>`: a `data:` image can
 * carry no script and reach no network, and nothing from `'self'` or any
 * other origin is allowed. `font-src data:` admits the embedded Archivo
 * typeface (dashboard-font.js) on the same terms. `frame-ancestors 'none'` keeps the page out of
 * another site's iframe, where a click on "switch" could be overlaid.
 */
export function dashboardCsp(html = PAGE) {
  // Every inline script, not just the first: the theme is applied by a short
  // script in <head> so the page does not paint dark and then flip to light,
  // and a hash that covered only the main script would leave that one blocked.
  const hashes = inlineScripts(html)
    .map(script => `'sha256-${createHash('sha256').update(script, 'utf8').digest('base64')}'`)
    .join(' ');
  return [
    "default-src 'none'",
    `script-src ${hashes}`,
    "style-src 'unsafe-inline'",
    "img-src data:",
    "font-src data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

// The page's pure logic lives here, not in the script string: these functions
// close over nothing and touch no DOM, so they are serialized into the page
// with toString() below AND exported for the test suite. One implementation,
// tested and served — a test against the string would only be a source grep.

// Model-scoped weekly buckets, one row per family upstream actually metered.
// `scopedWeekly` is learned from the usage payload's `limits` array, so it is
// the complete list when present; the two dedicated fields are the fallback for
// a payload that reported `seven_day_sonnet` without a `limits` array.
export function scopedWeeklyRows(quota) {
  var q = quota || {};
  var scoped = q.scopedWeekly || {};
  var rows = [];
  // When each reading was taken, where that is known: a bucket's own
  // `seenAt`, else the dedicated field's time, but only while the dedicated
  // field holds this same figure (headers can move it on without the list).
  /** @type {Record<string, { u: any, seen: any }>} */
  var dedicated = { fable: { u: q.unified7dFable, seen: q.unified7dFableSeenAt }, sonnet: { u: q.unified7dSonnet, seen: q.unified7dSonnetSeenAt } };
  Object.keys(scoped).forEach(function (family) {
    var b = scoped[family] || {};
    var d = Object.prototype.hasOwnProperty.call(dedicated, family) ? dedicated[family] : null;
    var seen = typeof b.seenAt === 'number' ? b.seenAt : d && d.u != null && d.u === b.utilization ? d.seen : null;
    rows.push(withSeenAt({ family: family, label: family.charAt(0).toUpperCase() + family.slice(1), utilization: b.utilization, resetAt: b.resetAt }, seen));
  });
  [{ family: 'fable', label: 'Fable', u: q.unified7dFable, r: q.unified7dFableReset, s: q.unified7dFableSeenAt },
    { family: 'sonnet', label: 'Sonnet', u: q.unified7dSonnet, r: q.unified7dSonnetReset, s: q.unified7dSonnetSeenAt }].forEach(function (f) {
    if (Object.prototype.hasOwnProperty.call(scoped, f.family) || f.u == null) return;
    rows.push(withSeenAt({ family: f.family, label: f.label, utilization: f.u, resetAt: f.r }, f.s));
  });
  rows.sort(function (a, b) { return a.family < b.family ? -1 : a.family > b.family ? 1 : 0; });
  return rows;
}

// A row with `seenAt` only where the reading's time is known, so a row
// without one has the shape it always had.
/** @param {any} row @param {any} seenAt */
export function withSeenAt(row, seenAt) {
  if (typeof seenAt === 'number' && isFinite(seenAt)) row.seenAt = seenAt;
  return row;
}

// Whether a card gets a refresh button: the probe has a quota to read for the
// account and would probe it (the server applies the same rule and says why
// when it refuses). `probeEntry` is the account's row in status.probe.accounts.
/** @param {any} account @param {any} probeEntry */
export function canRefreshQuota(account, probeEntry) {
  if (!account || account.disabled) return false;
  return !!probeEntry && probeEntry.status !== 'not-applicable';
}

// The POST a card's refresh button sends: the fleet probe, narrowed to one
// account. Provider and org ride along because a name alone can belong to two
// cards (one email with a Claude and a Codex login, or seats in two orgs).
/** @param {any} account  one entry of status.accounts @param {string|null} key */
export function refreshQuotaRequest(account, key) {
  /** @type {{ account: any, provider?: any, org?: any }} */
  var body = { account: account.name };
  if (account.provider) body.provider = account.provider;
  if (account.orgName) body.org = account.orgName;
  return {
    url: '/teamclaude/probe',
    init: {
      method: 'POST',
      headers: { 'x-api-key': key || '', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
  };
}

// What a refresh button's answer says. A 429 from the usage endpoint (the
// probe's 502 carrying "HTTP 429: …") and the server's own refusal while the
// account waits one out (a 409, "rate limited; try again at 09:02") are a
// delay, not a failure: yellow, with the time when one is known. Those carry
// `rateLimited`, so the page can drop the note once the account's probe row
// says the same thing (accountNotes).
/** @param {any} res  the JSON body @param {number} [httpStatus] */
export function refreshQuotaOutcome(res, httpStatus) {
  if (res && res.ok) return { kind: 'ok', text: 'quota refreshed' };
  var error = res && res.error ? String(res.error) : '';
  var retry = res && typeof res.retryAt === 'number' && isFinite(res.retryAt) ? res.retryAt : null;
  if (retry != null || (httpStatus === 409 && /^rate limited\b/i.test(error)) || /^HTTP 429\b/.test(error)) {
    var said = /try again at ([0-9]{1,2}:[0-9]{2}(?: ?[AP]M)?)/i.exec(error);
    var when = retry != null ? clockText(retry) : said ? said[1] : null;
    return { kind: 'warn', text: 'Rate limited · ' + (when ? 'retrying at ' + when : 'try again later'), rateLimited: true };
  }
  return { kind: 'error', text: 'quota refresh failed' + (error ? ': ' + error : '') };
}

// When the account's quota was last read, from any window that states it
// (epoch ms), or null when none does. The bars a rate limit leaves on screen
// are this old.
/** @param {any} account */
export function lastQuotaReadAt(account) {
  var q = (account && account.quota) || {};
  /** @type {number|null} */
  var best = null;
  ['unified5hSeenAt', 'unified7dSeenAt', 'unified7dFableSeenAt', 'unified7dSonnetSeenAt'].forEach(function (k) {
    var t = q[k];
    if (typeof t === 'number' && isFinite(t) && (best == null || t > best)) best = t;
  });
  return best;
}

// The yellow line an account carries while its probe row waits out a 429
// (probeRetryAt): when the next read may go, and how old the bars still drawn
// are. Null when the account is not rate limited, so a red error is never
// replaced by anything but this.
/** @param {any} account @param {any} probeEntry @param {number} [now] */
export function quotaProbeNote(account, probeEntry, now) {
  var at = now == null ? Date.now() : now;
  var retry = probeRetryAt(probeEntry, at);
  if (retry == null) return null;
  var read = lastQuotaReadAt(account);
  return {
    kind: 'warn', retryAt: retry, rateLimited: true,
    text: 'Rate limited · retrying at ' + clockText(retry) + (read != null ? ' · last read ' + fmtAgo(read, at) : ''),
  };
}

// The Refresh quota button as it stands: busy while the probe reads the
// account, greyed out with the time it works again while a 429 is waited
// out (the server would refuse it with a 409 until then), else live.
/** @param {any} probeEntry @param {number} [now] */
export function refreshQuotaButtonState(probeEntry, now) {
  if (probeEntry && probeEntry.status === 'running') return { disabled: true, text: 'Refreshing…', title: null };
  var retry = probeRetryAt(probeEntry, now);
  if (retry != null) {
    var when = clockText(retry);
    return { disabled: true, text: 'Refresh at ' + when, title: 'Rate limited: the usage endpoint can be read again at ' + when };
  }
  return { disabled: false, text: 'Refresh quota', title: null };
}

// The notes under an account, in order: the rate-limit line from its probe
// row, then the last action's result. A button's own rate-limit answer goes
// once the probe row says it, rather than saying it twice.
/** @param {any} cardNote  cardNoteFor() @param {any} probeNote  quotaProbeNote() */
export function accountNotes(cardNote, probeNote) {
  var out = [];
  if (probeNote) out.push(probeNote);
  if (cardNote && !(probeNote && cardNote.rateLimited)) out.push(cardNote);
  return out;
}

// How many free rate-limit resets a Codex account has left, as the page shows
// it: null when there is nothing to go on (not a Codex account, no usage
// reading yet, or one past RESET_CREDIT_MAX_AGE_MS, the badge's own cut-off),
// else the count. Zero is a reading too, and the page says so.
/** @param {any} account @param {number|null} [now] */
export function codexResetsLeft(account, now) {
  var a = account || {};
  if (a.provider !== 'codex') return null;
  var reading = (a.quota || {}).resetCredits;
  if (!reading || !Number.isFinite(reading.available)) return null;
  var at = now == null ? Date.now() : now;
  if (Number.isFinite(reading.seenAt) && at - reading.seenAt > RESET_CREDIT_MAX_AGE_MS) return null;
  if (Number.isFinite(reading.expiresAt) && reading.expiresAt <= at) return 0;
  return Math.max(0, reading.available);
}

// The resets a set of Codex accounts holds between them, for the quota page's
// Codex card: null when none of them has a reading.
/** @param {any[]} accounts @param {number|null} [now] */
export function codexResetsSummary(accounts, now) {
  var left = 0;
  var read = 0;
  (accounts || []).forEach(function (a) {
    var n = codexResetsLeft(a, now);
    if (n == null) return;
    read++;
    left += n;
  });
  return read ? { left: left, accounts: read } : null;
}

// Whether a row gets a "Reset usage" button: a Codex account rotation can use,
// holding a credit, and a key the server would let spend it.
/** @param {any} account @param {any} caller @param {number|null} [now] */
export function canRedeemReset(account, caller, now) {
  if (!account || account.disabled) return false;
  return (codexResetsLeft(account, now) || 0) > 0 && callerCan(caller, '/teamclaude/reset-credits/redeem');
}

// The POST the button sends. Same body as refreshQuotaRequest, for the same
// reason: a name alone can belong to two cards.
/** @param {any} account @param {string|null} key */
export function redeemResetRequest(account, key) {
  var r = refreshQuotaRequest(account, key);
  r.url = '/teamclaude/reset-credits/redeem';
  return r;
}

// What a click on "Reset usage" does, decided when the click lands rather than
// when the button was drawn: a button armed and then left (the poll that would
// redraw it can be late, or failing) must not spend a reset on a click long
// after the window it offered has closed. Out of that window the click arms it
// again; a second click too soon after the first is a double-click.
/** @param {number|null|undefined} armedAt @param {number} now @param {number} confirmMs @param {number} doubleClickMs */
export function resetClickStep(armedAt, now, confirmMs, doubleClickMs) {
  if (armedAt == null || now - armedAt >= confirmMs) return 'arm';
  if (now - armedAt < doubleClickMs) return 'wait';
  return 'redeem';
}

// What the row says after a reset. A declined reset spent nothing and says
// why; one with no verdict to read — the server said it never heard back, or
// the answer itself was lost on the way to the page — may have spent a credit,
// and says that rather than reporting a failure that invites a second one.
/** @param {any} res  the server's answer, or null when none could be read */
export function redeemResetOutcome(res) {
  if (!res) return { kind: 'error', text: REDEEM_UNCERTAIN_TEXT };
  var r = res;
  if (r.ok) {
    var n = r.windowsReset || 0;
    return { kind: 'ok', text: 'usage reset' + (n ? ': ' + n + ' limit window' + (n === 1 ? '' : 's') + ' cleared' : '') };
  }
  // `unreachable` is the linked-instance relay (peers.js) losing the peer
  // mid-request: it cannot say whether the peer acted before the connection
  // went, so it is no more a "no" than an unread verdict here.
  if (r.uncertain || r.unreachable) return { kind: 'error', text: REDEEM_UNCERTAIN_TEXT };
  if (r.code === 'nothing_to_reset') return { kind: 'warn', text: 'nothing to reset yet: no limit on this account is spent, so no reset was used' };
  if (r.code === 'no_credit') return { kind: 'warn', text: 'no resets left on this account' };
  return { kind: 'error', text: 'reset failed' + (r.error ? ': ' + r.error : '') };
}

// When the soonest of a Codex account's reset credits expires, or null when the
// page cannot say: no credit, no dates read yet (the quota refresh reads them),
// the count changed since they were read (a credit granted, spent or expired),
// or the rows read did not match the count.
/** @param {any} account @param {number|null} [now] */
export function codexResetExpiry(account, now) {
  var at = now == null ? Date.now() : now;
  if (!codexResetsLeft(account, at)) return null;
  var r = (account.quota || {}).resetCredits || {};
  if (!Array.isArray(r.expiries) || r.expiriesFor !== r.available || r.expiries.length !== r.available) return null;
  /** @type {number|null} */
  var soonest = null;
  r.expiries.forEach(function (/** @type {any} */ t) {
    if (typeof t === 'number' && isFinite(t) && t > at && (soonest == null || t < soonest)) soonest = t;
  });
  return soonest;
}

/** @param {number} ts */
function shortDate(ts) {
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

// "2 resets left", with the soonest expiry when the page knows it.
/** @param {number} n @param {number|null} [expiry] */
export function resetsLeftText(n, expiry) {
  var text = n ? n + (n === 1 ? ' reset left' : ' resets left') : 'no resets left';
  return n && expiry != null ? text + ' \u00b7 expires ' + shortDate(expiry) : text;
}

// The Quota page's reset-credit banner: a Codex account that got a credit in
// the last RESET_ALERT_NEW_MS, and one whose soonest credit expires within
// CREDIT_EXPIRY_WINDOW_MS (the same window autoRedeemResets treats as "use it
// or lose it"). Each has a key naming the event, so dismissing one hides that
// event and not the next one like it.
/** @param {any[]} accounts @param {string[]|null} [dismissed] @param {number|null} [now] */
export function resetCreditAlerts(accounts, dismissed, now) {
  var at = now == null ? Date.now() : now;
  var hidden = dismissed || [];
  /** @type {{kind: string, key: string, text: string}[]} */
  var out = [];
  var day = 24 * 60 * 60 * 1000;
  (accounts || []).forEach(function (a) {
    var left = codexResetsLeft(a, at);
    if (!left) return;
    var r = a.quota.resetCredits;
    var expiry = codexResetExpiry(a, at);
    if (expiry != null && expiry - at <= CREDIT_EXPIRY_WINDOW_MS) {
      var days = Math.ceil((expiry - at) / day);
      out.push({
        kind: 'warn', key: 'expiring:' + a.name + ':' + expiry,
        text: a.name + ': a free reset credit expires ' + (days <= 1 ? 'within a day' : 'in ' + days + ' days') + ' (' + shortDate(expiry) + '). Use it before then.',
      });
    }
    if (typeof r.grantedAt === 'number' && isFinite(r.grantedAt) && r.grantedAt <= at && at - r.grantedAt < RESET_ALERT_NEW_MS) {
      out.push({
        kind: 'ok', key: 'granted:' + a.name + ':' + r.grantedAt,
        text: a.name + ' got a new free reset credit on ' + shortDate(r.grantedAt) + ': ' + resetsLeftText(left, expiry) + '.',
      });
    }
  });
  return out.filter(function (x) { return hidden.indexOf(x.key) < 0; });
}

// The rows a third-party backend's own reading draws on its card (#530). The
// probe stores it as `quota.backend` (backend-quota.js): per-window fractions
// when the provider reports distinct windows, else one fraction, else text
// alone. A window past its reset is left out — the reading predates the reset,
// so its fraction no longer describes anything. `text` is what is left to say
// when no bar can be drawn: a balance has no fraction to fill a bar with.
/** @param {any} backend @param {number} [now] */
export function backendQuotaRows(backend, now) {
  var b = backend || {};
  var at = now == null ? Date.now() : now;
  var w = b.windows || {};
  var rows = [];
  [{ key: 'fiveHour', label: 'Session' }, { key: 'weekly', label: 'Weekly' }, { key: 'monthly', label: 'Monthly' }].forEach(function (d) {
    var win = w[d.key];
    if (!win || win.utilization == null) return;
    if (win.resetAt != null && win.resetAt <= at) return;
    rows.push({ label: d.label, utilization: win.utilization, resetAt: win.resetAt == null ? null : win.resetAt });
  });
  // The aggregate was measured with these windows: once they expire it must
  // not turn back into a timeless reading that keeps the account hidden.
  if (!Object.keys(w).length && b.utilization != null) rows.push({ label: b.label || 'Quota', utilization: b.utilization, resetAt: null });
  if (!rows.length && Object.keys(w).length) return { rows: rows, text: WINDOW_RESET_TEXT };
  return { rows: rows, text: !rows.length && b.text ? (b.label || 'Quota') + ': ' + b.text : null };
}

// What an account has spent, cache included. `totalInputTokens` counts uncached
// input only, which on Claude Code traffic is ~0.05% of the input side — a
// total without the cache fields understates the account by orders of magnitude.
export function accountTokens(usage) {
  var u = usage || {};
  return (u.totalInputTokens || 0) + (u.totalOutputTokens || 0)
    + (u.totalCacheReadTokens || 0) + (u.totalCacheCreationTokens || 0);
}

// A model id as a person would say it: claude-opus-5-5 -> "Opus 5.5",
// claude-haiku-4-5-20251001 -> "Haiku 4.5", gpt-6.1-sol -> "GPT 6.1 Sol".
// A context suffix ("[1m]") is dropped; any other shape is shown as sent.
export function modelLabel(/** @type {string} */ id) {
  var s = String(id);
  var br = s.indexOf('[');
  if (br > 0) s = s.slice(0, br);
  var parts = s.split('-');
  var isNum = function (/** @type {string} */ p) { return p !== '' && !isNaN(Number(p)); };
  var cap = function (/** @type {string} */ w) { return w.charAt(0).toUpperCase() + w.slice(1); };
  if (parts[0] === 'claude' && parts.length >= 3) {
    // Date stamps (8 digits) are a snapshot id, not part of the version.
    var nums = parts.slice(2).filter(function (p) { return isNum(p) && p.length < 8; });
    if (nums.length) return cap(parts[1]) + ' ' + nums.slice(0, 2).join('.');
  }
  if (parts[0] === 'gpt' && parts.length >= 2) {
    return 'GPT ' + parts[1] + (parts.length > 2 ? ' ' + parts.slice(2).map(cap).join(' ') : '');
  }
  // xAI writes a version either way, `grok-4.1-fast` or `grok-4-1-fast`, and
  // dates a snapshot with four digits (`grok-4-0709`): the version reads 4.1
  // both ways and the date is dropped, as for Claude. Only a part of digits
  // alone is a date: `4.20` is four characters long and a version.
  if (parts[0] === 'grok' && parts.length >= 2) {
    /** @type {string[]} */
    var words = [];
    parts.slice(1).forEach(function (p) {
      if (/^\d{4,}$/.test(p)) return;
      var last = words.length - 1;
      if (isNum(p) && last >= 0 && isNum(words[last]) && words[last].indexOf('.') < 0) words[last] += '.' + p;
      else words.push(cap(p));
    });
    return 'Grok ' + words.join(' ').replace(/\bNon /g, 'Non-');
  }
  return s;
}

// The models an account served in the last 15 minutes, newest first, at most
// three. Haiku is what Claude Code uses for side requests (titles, summaries),
// so it is listed only when nothing else ran — otherwise it would crowd out
// the model the sessions on that account are actually working with.
export function recentModelLabels(/** @type {any} */ usage, /** @type {number} */ now) {
  /** @type {Record<string, number>} */
  var seen = (usage && usage.recentModels) || {};
  var at = now == null ? Date.now() : now;
  var ids = Object.keys(seen).filter(function (k) { return at - seen[k] < 15 * 60 * 1000; })
    .sort(function (x, y) { return seen[y] - seen[x]; });
  var main = ids.filter(function (k) { return k.toLowerCase().indexOf('haiku') < 0; });
  return (main.length ? main : ids).slice(0, 3).map(modelLabel);
}

export function providerLabel(provider) {
  if (provider === 'codex') return 'Codex';
  if (provider === 'grok') return 'Grok';
  if (provider === 'anthropic') return 'Claude';
  return provider || 'Unknown';
}

// Every bucket switchThreshold can be keyed by, plus the short names the
// threshold badge shows them under. Mirrors THRESHOLD_BUCKET_KEYS in model.js
// and THRESHOLD_BUCKET_LABELS in status-renderer.js — duplicated rather than
// imported, because the browser never runs an import. It does not see this
// module's scope either: a helper reaches the page as its own source text, so
// these two are written into the page by SHARED_CONSTS below. Without that the
// first table-form override throws a ReferenceError inside render() and takes
// the accounts pane with it.
export var THRESHOLD_BUCKET_KEYS = ['unified5h', 'unified7d', 'unified7dSonnet', 'unified7dFable', 'tokens', 'requests'];
/** @type {Object<string, string>} */
export var THRESHOLD_BUCKET_LABELS = {
  unified5h: '5h', unified7d: '7d', unified7dSonnet: 'sonnet', unified7dFable: 'fable',
  tokens: 'tokens', requests: 'requests',
};

/**
 * "switch at 100%" / "switch 7d 90%, fable 80%" — an account's OWN
 * switchThreshold (issue #409), or '' when it has none or every override it
 * carries merely repeats what the fleet already resolves to. `fleetThreshold`
 * and `fleetThresholds` are the status payload's own top-level fields
 * (`status.switchThreshold` / `status.switchThresholds`), so the comparison
 * uses the exact fleet value the live server is gating on.
 * @param {number|Object<string, number>|null|undefined} accountThreshold
 * @param {number|null|undefined} fleetThreshold
 * @param {Object<string, number>|null|undefined} fleetThresholds
 * @returns {string}
 */
export function thresholdBadgeText(accountThreshold, fleetThreshold, fleetThresholds) {
  /** @param {string} bucket */
  function fleetFor(bucket) {
    if (fleetThresholds && typeof fleetThresholds === 'object') {
      var v = fleetThresholds[bucket];
      if (v == null) v = fleetThresholds.default;
      if (typeof v === 'number' && isFinite(v)) return v;
    }
    return typeof fleetThreshold === 'number' && isFinite(fleetThreshold) ? fleetThreshold : 0.98;
  }
  /** @param {number} v */
  function pct(v) { return (Math.round(v * 1000) / 10) + '%'; }
  /** @param {unknown} v */
  function valid(v) { return typeof v === 'number' && isFinite(v); }
  /** @type {string[]} */
  var parts = [];
  /** @type {Object<string, any>} */
  var table = {};
  /** @type {any} */
  var ownDefault = null;
  if (typeof accountThreshold === 'number') {
    if (!valid(accountThreshold)) return '';
    ownDefault = accountThreshold;
    if (accountThreshold !== fleetFor('default')) parts.push('at ' + pct(accountThreshold));
  } else if (accountThreshold && typeof accountThreshold === 'object' && !Array.isArray(accountThreshold)) {
    table = accountThreshold;
    ownDefault = table.default;
    Object.keys(table).forEach(function (key) {
      var v = table[key];
      if (!valid(v)) return;
      if (key !== 'default' && THRESHOLD_BUCKET_KEYS.indexOf(key) === -1) return;
      if (v !== fleetFor(key)) parts.push((key === 'default' ? 'at' : (THRESHOLD_BUCKET_LABELS[key] || key)) + ' ' + pct(v));
    });
  }
  // As switchThresholdDiffs in model.js: the account's own default outranks a
  // bucket entry in the FLEET table, so a default equal to the fleet's can
  // still move a bucket the fleet names (fleet 7d at 85%, account 0.98 puts
  // that account's 7d at 98%). When the defaults differ, "at N%" already
  // covers every bucket the account does not list.
  if (valid(ownDefault) && ownDefault === fleetFor('default')) {
    THRESHOLD_BUCKET_KEYS.forEach(function (key) {
      if (valid(table[key])) return;
      if (ownDefault !== fleetFor(key)) parts.push(THRESHOLD_BUCKET_LABELS[key] + ' ' + pct(ownDefault));
    });
  }
  return parts.length ? 'switch ' + parts.join(', ') : '';
}

/**
 * `now` keeps the fourth slot master's reset-credit callers already use; the
 * fleet threshold pair (#409) follows it.
 * @param {Record<string, any>|null|undefined} account
 * @param {string|null} [current]
 * @param {Record<string, string>|null} [currentAccounts]
 * @param {number|null} [now]  ms epoch a reset-credit reading's age is measured from
 * @param {number|null|undefined} [fleetThreshold]
 * @param {Object<string, number>|null|undefined} [fleetThresholds]
 */
export function accountBadges(account, current, currentAccounts, now, fleetThreshold, fleetThresholds) {
  var a = account || {};
  var isCurrent = currentAccounts
    ? currentAccounts[a.provider] === a.name
    : a.name === current;
  var status = a.disabled ? 'disabled' : (a.status || 'unknown');
  var recent = Number.isFinite(a.sessions) ? a.sessions : 0;
  var known = Number.isFinite(a.knownSessions) ? a.knownSessions : 0;
  var badges = [
    { cls: 'provider ' + (a.provider || 'unknown'), text: providerLabel(a.provider) },
    { cls: 'meta', text: a.type || 'unknown' },
    { cls: 'meta priority', text: 'prio ' + (a.priority || 0) },
  ];
  if (isCurrent) badges.push({ cls: 'current', text: 'current' });
  badges.push({ cls: status, text: status });
  // Cordoned: no new conversation goes here while the ones on it stay, with
  // how many are left — what an operator waits to see reach 0 before a
  // disable or a removal.
  if (a.cordoned === true) badges.push({ cls: 'cordoned', text: 'cordoned' + (Number.isFinite(a.cordonRemaining) ? ' · ' + a.cordonRemaining + ' left' : '') });
  if (recent) badges.push({ cls: 'sessions', text: recent + ' recent' });
  if (known > recent) badges.push({ cls: 'sessions known', text: known + ' known' });
  // Free Codex rate-limit reset credits this account holds — what it could
  // spend to undo an exhausted window rather than wait one out. The count is
  // the account's holdings, not what upstream would apply this instant.
  // A reading past RESET_CREDIT_MAX_AGE_MS is dropped, as it is on the status
  // screen and the TUI row: only the usage probe refreshes the count, so an old
  // one may describe a credit that has since been redeemed or has expired.
  var reading = (a.quota || {}).resetCredits || {};
  var credits = reading.available;
  var at = now == null ? Date.now() : now;
  var stale = Number.isFinite(reading.seenAt) && at - reading.seenAt > RESET_CREDIT_MAX_AGE_MS;
  if (Number.isFinite(credits) && credits > 0 && !stale) {
    // Fable resets (oauth.js bankedResets) clear the Fable weekly only, so they
    // are named apart from the resets that put every model back.
    var fable = Number.isFinite(reading.fable) ? Math.min(Math.max(reading.fable, 0), credits) : 0;
    var general = credits - fable;
    // A Claude banked reset states when it lapses: drop it past then, and say
    // the date while it stands (the claude.ai Resets page names it the same way).
    // The two kinds are dated apart; a reading without `fableExpiresAt` has one
    // date for all it holds (status-renderer.js heldResetKinds, same rule).
    var generalEnds = Number.isFinite(reading.expiresAt) ? reading.expiresAt : null;
    var fableEnds = 'fableExpiresAt' in reading
      ? (Number.isFinite(reading.fableExpiresAt) ? reading.fableExpiresAt : null)
      : generalEnds;
    if (generalEnds != null && generalEnds <= at) general = 0;
    if (fableEnds != null && fableEnds <= at) fable = 0;
    /** @param {string} text @param {number|null} ends */
    var dated = function (text, ends) {
      return ends == null ? text
        : text + ' \u00b7 expires ' + new Date(ends).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    };
    var held = [];
    if (general > 0) held.push(general + ' reset credit' + (general === 1 ? '' : 's'));
    if (fable > 0) held.push(fable + ' Fable reset' + (fable === 1 ? '' : 's'));
    if (general > 0 && fable > 0 && generalEnds !== fableEnds) {
      badges.push({ cls: 'meta resets', text: dated(held[0], generalEnds) + ', ' + dated(held[1], fableEnds) });
    } else if (held.length) {
      badges.push({ cls: 'meta resets', text: dated(held.join(', '), general > 0 ? generalEnds : fableEnds) });
    }
  }
  // Arguments 5/6 are optional (the pre-#409 unit test above omits them): with
  // no account switchThreshold at all — the common case — thresholdBadgeText
  // returns '' regardless of what the fleet args are, so an old caller sees no
  // new badge. A caller that DOES set switchThreshold on the account is
  // expected to pass the fleet's own value too, the way `render()` does below,
  // or the comparison falls back to thresholdBadgeText's own 0.98 default.
  var thresholdText = thresholdBadgeText(a.switchThreshold, fleetThreshold, fleetThresholds);
  if (thresholdText) badges.push({ cls: 'meta threshold', text: thresholdText });
  // Extra-usage fallback: one badge, the louder state winning. Strict `true`
  // so a missing field on an older server's payload shows nothing.
  if (a.onExtraUsage === true) badges.push({ cls: 'extra-usage billing', text: 'on extra usage \u2014 billing' });
  else if (a.allowExtraUsage === true) badges.push({ cls: 'extra-usage', text: 'extra usage allowed' });
  // The account's own egress proxy, as the status payload carries it: already
  // password-masked (describeRouting), and absent for an account on the fleet
  // path, which is the default and earns no badge.
  if (typeof a.routing === 'string' && a.routing) badges.push({ cls: 'meta routing', text: 'via ' + a.routing });
  // Stays past the entitlement cooldown, until the account serves again.
  var denial = a.entitlementDenial;
  if (denial) badges.push({ cls: 'throttled', text: 'OAuth denied' + (denial.count > 1 ? ' \u00d7' + denial.count : '') });
  return badges;
}

// One row per CONVERSATION, from `sessions.items` (proxy.sessionDetail). A
// Claude Code session that fans out to nine subagents is nine rows, because a
// conversation is what holds a pin and a prompt cache.
//
// `id` is the pin key those rows are keyed by — a session id narrowed to one
// conversation — which is an identity for routing, not one to read: a composite
// nobody recognises, and identical between siblings but for its tail. So the
// visible identity is split in two, the session an operator knows and the
// conversation that tells its siblings apart. A record labelled by no request
// (touch() alone) has no session name, and falls back to the key it is under.
//
// The token columns are #192's numbers — what each response actually reported,
// cache included — summed across the weekly buckets the conversation touched.
// `pins` is a bucket→account map rather than one index, because a conversation
// spending two model families is served by two accounts at the same time.
export function sessionRows(sessions) {
  var items = (sessions && sessions.items) || [];
  return items.map(function (s) {
    var buckets = s.tokens || {};
    var row = {
      id: s.id,
      session: s.session || s.id || '',
      // Enough of the digest to separate one session's live conversations; the
      // whole of it is a column read to the end by nobody.
      conversation: String(s.conversation || '').slice(0, 8),
      client: s.client || '',
      project: (s.dimensions || {}).project || '',
      active: !!s.active,
      requests: s.requests || 0,
      starved: s.starved || 0,
      cacheRead: 0, cacheCreation: 0, input: 0, output: 0, context: 0,
      accounts: Object.keys(s.pins || {}).map(function (b) { return s.pins[b]; }).join(', '),
      lastSeen: s.lastSeen || 0,
    };
    Object.keys(buckets).forEach(function (b) {
      var t = buckets[b] || {};
      row.cacheRead += t.cacheRead || 0;
      row.cacheCreation += t.cacheCreation || 0;
      row.input += t.input || 0;
      row.output += t.output || 0;
      row.context += t.context || 0;
    });
    row.total = row.cacheRead + row.cacheCreation + row.input + row.output;
    return row;
  });
}

// "pinned: 3f2a1b9c → api-1, 9d0e4c11 → work" — the sessions an operator held
// on one account (`teamclaude switch --session`), or '' when there are none.
/** @param {any} pins */
export function sessionPinsText(pins) {
  if (!Array.isArray(pins) || !pins.length) return '';
  return 'pinned: ' + pins.map(function (p) { return (p && p.session || '?') + ' \u2192 ' + (p && p.account || '?'); }).join(', ');
}

export function filterSessionRows(rows, filters) {
  var f = filters || {};
  return (rows || []).filter(function (r) {
    if (f.project && r.project !== f.project) return false;
    if (f.client && r.client !== f.client) return false;
    return true;
  });
}

// Text sorts alphabetically, numbers numerically. A missing value sorts as
// empty/zero rather than dropping the row.
export function sortRows(rows, key, dir) {
  var sign = dir === 'asc' ? 1 : -1;
  return (rows || []).slice().sort(function (a, b) {
    var x = a[key], y = b[key];
    if (typeof x === 'string' || typeof y === 'string') {
      return sign * String(x == null ? '' : x).localeCompare(String(y == null ? '' : y));
    }
    return sign * ((x || 0) - (y || 0));
  });
}

export function uniqSorted(values) {
  var seen = Object.create(null);
  (values || []).forEach(function (v) { if (v) seen[v] = true; });
  return Object.keys(seen).sort();
}

// The request the switch button sends: POST /teamclaude/switch with the same
// key the status poll uses. Pure, so the test suite can send exactly this
// through a real proxy and prove the same-origin CSRF gate lets the page in.
export function switchRequest(name, key) {
  return {
    url: '/teamclaude/switch',
    init: {
      method: 'POST',
      headers: { 'x-api-key': key || '', 'content-type': 'application/json' },
      body: JSON.stringify({ account: name }),
    },
  };
}

// The request the threshold control sends. The number goes as typed: what
// counts as a percentage is the server's rule (1–100, kept to tenths), and a
// second opinion here would only disagree with it on the edges.
/**
 * @param {number|string} percent
 * @param {string|null|undefined} key
 */
export function thresholdRequest(percent, key) {
  return {
    url: '/teamclaude/threshold',
    init: {
      method: 'POST',
      headers: { 'x-api-key': key || '', 'content-type': 'application/json' },
      body: JSON.stringify({ percent: percent }),
    },
  };
}

// The stored 0–1 ratio as the number the control shows. Tenths, and no trailing
// zero: the setting is quantised to tenths of a percent, so 0.98 must read back
// as "98" rather than "98.0" for a re-save to be a no-op the operator can see.
/** @param {unknown} value */
export function thresholdPercentText(value) {
  /** @type {any} */ var ratio = value;
  // A per-bucket table: the control sets one number for every bucket, so what it
  // shows is the default the table falls back to.
  if (ratio && typeof ratio === 'object' && !Array.isArray(ratio)) ratio = ratio.default;
  if (typeof ratio !== 'number' || !isFinite(ratio)) return '';
  return String(Math.round(ratio * 1000) / 10);
}

// What to tell the operator after a threshold change. `dropped` is the part a
// bare "saved" would hide: one number replaces a per-bucket table rather than
// hiding one behind it, and the operator who set those buckets should hear it.
/**
 * @param {any} res
 * @returns {{ kind: string, text: string }}
 */
export function thresholdOutcome(res) {
  if (!res || !res.ok) return { kind: 'error', text: 'threshold change failed' + (res && res.error ? ': ' + res.error : '') };
  var pct = thresholdPercentText(res.switchThreshold);
  var dropped = res.dropped || [];
  if (dropped.length) return { kind: 'warn', text: 'switch threshold set to ' + pct + '% — dropped the per-bucket thresholds (' + dropped.join(', ') + ')' };
  return { kind: 'ok', text: 'switch threshold set to ' + pct + '%' };
}

// The Quota refresh picker's choices: off, or 5 to 120 seconds. An interval set
// elsewhere (CLI, TUI, a hand edit) that is not on the list is added as its own
// choice, so the picker always shows what the proxy is really doing instead of
// snapping to a neighbour and inviting a save that changes the setting.
/** @param {unknown} current  status.probe.intervalSeconds */
export function probeIntervalOptions(current) {
  var choices = [0, 5, 10, 15, 20, 30, 45, 60, 90, 120];
  var cur = typeof current === 'number' && isFinite(current) && current >= 0 ? Math.round(current) : 0;
  if (choices.indexOf(cur) < 0) choices.push(cur);
  choices.sort(function (a, b) { return a - b; });
  return choices.map(function (v) { return { value: v, label: v ? 'every ' + v + 's' : 'off' }; });
}

/**
 * @param {number} seconds  0 turns the probe off
 * @param {string|null|undefined} key
 */
export function probeIntervalRequest(seconds, key) {
  return {
    url: '/teamclaude/probe-interval',
    init: {
      method: 'POST',
      headers: { 'x-api-key': key || '', 'content-type': 'application/json' },
      body: JSON.stringify({ seconds: seconds }),
    },
  };
}

/**
 * @param {any} res
 * @returns {{ kind: string, text: string }}
 */
export function probeIntervalOutcome(res) {
  if (!res || !res.ok) return { kind: 'error', text: 'quota refresh change failed' + (res && res.error ? ': ' + res.error : '') };
  return { kind: 'ok', text: res.quotaProbeSeconds > 0 ? 'quota refreshes every ' + res.quotaProbeSeconds + 's' : 'quota refresh turned off' };
}

/**
 * @param {string} name  '' goes back to the host name
 * @param {string|null|undefined} key
 */
export function instanceNameRequest(name, key) {
  return {
    url: '/teamclaude/instance-name',
    init: {
      method: 'POST',
      headers: { 'x-api-key': key || '', 'content-type': 'application/json' },
      body: JSON.stringify({ name: name }),
    },
  };
}

/**
 * @param {any} res
 * @returns {{ kind: string, text: string }}
 */
export function instanceNameOutcome(res) {
  if (!res || !res.ok) return { kind: 'error', text: 'instance name change failed' + (res && res.error ? ': ' + res.error : '') };
  return { kind: 'ok', text: res.custom ? 'this instance is now called ' + res.name : 'instance name cleared; it goes by its host name, ' + res.name };
}

/**
 * The key box's password sign-in. A right password is answered with the proxy
 * key, which the page then keeps like a typed one.
 * @param {string} username
 * @param {string} password
 */
export function passwordLoginRequest(username, password) {
  return {
    url: '/teamclaude/auth/login',
    init: {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: username, password: password }),
    },
  };
}

/**
 * @param {number} status
 * @param {any} res
 * @returns {{ key: string } | { error: string }}
 */
export function passwordLoginOutcome(status, res) {
  if (res && res.ok && typeof res.key === 'string' && res.key) return { key: res.key };
  if (status === 401) return { error: 'Wrong username or password.' };
  if (status === 429) return { error: 'Too many wrong tries. Wait ' + ((res && res.retryAfterSec) || 60) + ' seconds and try again.' };
  if (status === 404) return { error: 'This proxy has no dashboard password. Enter the proxy key instead.' };
  if (status === 403 && res && res.error) return { error: 'Refused: ' + res.error + '.' };
  return { error: 'Sign-in failed' + (res && res.error ? ': ' + res.error : ' (status ' + status + ')') + '.' };
}

/**
 * Set the dashboard password, or turn it off with both fields empty.
 * @param {string} username
 * @param {string} password
 * @param {string|null|undefined} key
 */
export function dashboardLoginRequest(username, password, key) {
  return {
    url: '/teamclaude/dashboard-login',
    init: {
      method: 'POST',
      headers: { 'x-api-key': key || '', 'content-type': 'application/json' },
      body: JSON.stringify({ username: username, password: password }),
    },
  };
}

/**
 * @param {any} res
 * @returns {{ kind: string, text: string }}
 */
export function dashboardLoginOutcome(res) {
  if (!res || !res.ok) return { kind: 'error', text: 'dashboard password change failed' + (res && res.error ? ': ' + res.error : '') };
  return { kind: 'ok', text: res.username ? 'dashboard password set for ' + res.username : 'dashboard password turned off' };
}

/**
 * @param {string} address  '' goes back to the guess
 * @param {string|null|undefined} key
 */
export function instanceAddressRequest(address, key) {
  return {
    url: '/teamclaude/instance-address',
    init: {
      method: 'POST',
      headers: { 'x-api-key': key || '', 'content-type': 'application/json' },
      body: JSON.stringify({ address: address }),
    },
  };
}

/**
 * @param {any} res
 * @returns {{ kind: string, text: string }}
 */
export function instanceAddressOutcome(res) {
  if (!res || !res.ok) return { kind: 'error', text: 'instance address change failed' + (res && res.error ? ': ' + res.error : '') };
  return { kind: 'ok', text: res.address ? 'other machines are now given ' + res.address : 'instance address cleared; the link uses a guess again' };
}

/**
 * @param {number} percent  0 shows every share
 * @param {string|null|undefined} key
 */
export function outsideSpendHideRequest(percent, key) {
  return {
    url: '/teamclaude/outside-spend-hide',
    init: {
      method: 'POST',
      headers: { 'x-api-key': key || '', 'content-type': 'application/json' },
      body: JSON.stringify({ percent: percent }),
    },
  };
}

/**
 * @param {any} res
 * @returns {{ kind: string, text: string }}
 */
export function outsideSpendHideOutcome(res) {
  if (!res || !res.ok) return { kind: 'error', text: 'outside spend change failed' + (res && res.error ? ': ' + res.error : '') };
  return { kind: 'ok', text: res.outsideSpendHidePercent > 0
    ? 'outside spend at or below ' + res.outsideSpendHidePercent + '% is now hidden'
    : 'outside spend is now shown at every share' };
}

// What the Instance picker calls the machine the page was opened on: its
// name, or "This machine" from a proxy too old to say.
/** @param {any} self  { name } from /teamclaude/peers, or status.instance */
export function selfInstanceLabel(self) {
  return self && typeof self.name === 'string' && self.name ? self.name : 'This machine';
}

/**
 * GET or POST for one machine's update (/teamclaude/update). The page sends it
 * to a linked machine through the relay, the way every other call to one goes.
 * The POST has no body: the host's updater decides what to pull.
 *
 * @param {'GET'|'POST'} method
 * @param {string|null|undefined} key
 */
export function updateRequest(method, key) {
  return { url: '/teamclaude/update', init: { method: method, headers: { 'x-api-key': key || '' } } };
}

/**
 * What one machine's row in the Updates card says, from the last answer to its
 * GET. `read.status` is the HTTP status, 0 when the request itself failed; the
 * proxy serving the page is replaced while it updates, so a failed request
 * there is a few seconds of "Reconnecting…", not an error. `read.last` is the
 * last good answer, which tells an update in progress apart from a machine
 * that is simply down. `ago` turns a timestamp into "5m ago".
 *
 * `busy` is whether to keep asking quickly; `canUpdate` whether the button is on.
 *
 * @param {{ status: number, body: any, last?: any, posting?: boolean }|null|undefined} read  null before the first answer
 * @param {(ts: any) => string} ago
 * @returns {{ state: string, version: string, kind: string, text: string, busy: boolean, canUpdate: boolean, log: string[]|null, posting: boolean }}
 */
export function updateRowView(read, ago) {
  var short = function (/** @type {any} */ rev) { return typeof rev === 'string' && rev ? rev.slice(0, 7) : ''; };
  var inFlight = function (/** @type {any} */ v) { return !!v && (v.phase === 'requested' || v.phase === 'running'); };
  var posting = !!(read && read.posting);
  var out = { state: 'ok', version: '—', kind: '', text: '', busy: posting, canUpdate: false, log: /** @type {string[]|null} */ (null), posting: posting };
  if (!read) return Object.assign(out, { state: 'checking', text: 'Checking…' });
  var status = read.status;
  var body = read.body && typeof read.body === 'object' ? read.body : {};
  var last = read.last && typeof read.last === 'object' ? read.last : null;
  var running = function (/** @type {any} */ v) {
    var r = v && v.running;
    return r && r.version ? r.version + (short(r.revision) ? ' (' + short(r.revision) + ')' : '') : '—';
  };
  if (status === 0 || (status === 502 && body.unreachable)) {
    // Mid-update the machine is expected to vanish for a moment.
    if (status === 0 || inFlight(last)) return Object.assign(out, { state: 'reconnecting', version: running(last), kind: 'warn', text: 'Reconnecting…', busy: inFlight(last) || posting });
    return Object.assign(out, { state: 'offline', kind: 'error', text: 'Offline' });
  }
  if (status === 404) return Object.assign(out, { state: 'unsupported', kind: 'warn', text: 'Runs a version without the Update button; update it once by hand.' });
  if (status === 401 || status === 403) return Object.assign(out, { state: 'denied', kind: 'error', text: 'This key is not allowed to update this machine.' });
  if (status !== 200 || body.ok === false) {
    return Object.assign(out, { state: 'error', kind: 'error', text: 'Could not read its update status (HTTP ' + status + ')' + (typeof body.error === 'string' && body.error ? ': ' + body.error : '') + '.' });
  }
  var run = body.run && typeof body.run === 'object' ? body.run : {};
  var phase = body.phase;
  var stuck = !!body.stuck;
  /** @type {{ [step: string]: string }} */
  var steps = {
    pull: 'Pulling from GitHub…',
    build: 'Building the new version; the current one keeps serving…',
    start: 'Starting the new version beside the current one…',
    switch: 'Moving traffic to the new version…',
  };
  /** @type {{ [phase: string]: { kind: string, text: string } }} */
  var phases = {
    unavailable: { kind: 'warn', text: 'Not set up. On its host, run `teamclaude update compose install` in the checkout docker compose builds.' },
    idle: { kind: 'ok', text: 'Ready' + (body.updater && body.updater.every ? ' · checks for updates every ' + body.updater.every : '') },
    requested: stuck
      ? { kind: 'warn', text: 'The host has not picked this up. Check `teamclaude update compose status` on that host.' }
      : { kind: '', text: 'Waiting for the host to start…' },
    running: stuck
      ? { kind: 'warn', text: 'This update seems to have stopped (started ' + ago(run.startedAt) + ').' }
      : { kind: '', text: steps[run.step] || 'Updating…' },
    updated: { kind: 'ok', text: ('Updated ' + (short(run.from) ? short(run.from) + ' → ' : 'to ') + short(run.to) + ' ' + ago(run.finishedAt || run.startedAt)).trim() },
    current: { kind: 'ok', text: ('Up to date (' + (short(run.to) || short(run.from) || short(body.running && body.running.revision)) + ') ' + ago(run.finishedAt || run.startedAt)).trim() },
    failed: { kind: 'error', text: 'Update failed: ' + (run.message || 'no reason given') },
    'rolled-back': { kind: 'warn', text: 'The new version did not come up; the previous one is back. ' + (run.message || '') },
  };
  var p = phases[phase] || { kind: 'warn', text: 'Unknown update state' + (phase ? ' (' + phase + ')' : '') + '.' };
  var lines = Array.isArray(body.log) ? body.log.map(String) : [];
  return Object.assign(out, {
    version: running(body),
    kind: p.kind,
    text: p.text.trim(),
    busy: inFlight(body) || posting,
    canUpdate: phase !== 'unavailable' && !!phases[phase] && (!inFlight(body) || stuck) && !posting,
    log: phase === 'failed' || phase === 'rolled-back' ? lines : null,
  });
}

/**
 * What a POST to /teamclaude/update answered, for the note beside the row.
 * Null when it went through: the row's own status says what happens next.
 *
 * @param {number} status  0 when the request itself failed
 * @param {any} body
 * @returns {{ kind: string, text: string }|null}
 */
export function updateOutcome(status, body) {
  if (status === 202) return null;
  var why = body && typeof body.error === 'string' && body.error ? body.error : '';
  if (status === 0) return { kind: 'error', text: 'Could not send the request. Try again in a moment.' };
  if (status === 404) return { kind: 'warn', text: 'Runs a version without the Update button; update it once by hand.' };
  if (status === 401 || status === 403) return { kind: 'error', text: 'This key is not allowed to update this machine.' };
  return { kind: 'error', text: 'Could not start the update' + (why ? ': ' + why : ' (HTTP ' + status + ')') };
}

// What to tell the operator afterwards. The endpoint answers `ok` for the choice
// being recorded and `eligible` for whether traffic will actually follow it —
// two different things, and a bare "done" would be a lie for a spent target.
/**
 * POST for an account control. `spec` is {place}/{priority} for a priority
 * move, or {disabled} to take an account out of rotation or put it back.
 *
 * @param {any} name
 * @param {{ place?: string, priority?: number, disabled?: boolean, cordoned?: boolean }} spec
 * @param {string|null} key
 */
export function accountControlRequest(name, spec, key) {
  var isCordon = spec.cordoned !== undefined;
  var isPriority = spec.disabled === undefined && !isCordon;
  /** @type {{ account: any, place?: any, priority?: any, disabled?: any, cordoned?: any }} */
  var body = { account: name };
  if (isPriority) {
    if (spec.place) body.place = spec.place;
    else body.priority = spec.priority;
  } else if (isCordon) {
    body.cordoned = spec.cordoned;
  } else {
    body.disabled = spec.disabled;
  }
  return {
    url: isPriority ? '/teamclaude/priority' : isCordon ? '/teamclaude/account-cordon' : '/teamclaude/disable',
    init: {
      method: 'POST',
      headers: { 'x-api-key': key || '', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
  };
}

/**
 * What to tell the operator afterwards. A priority move reports the number it
 * landed on, which is the part the caller did not choose when it asked for
 * 'first' or 'last'.
 *
 * @param {any} res
 * @param {{ place?: string, priority?: number, disabled?: boolean, cordoned?: boolean }} spec
 */
export function accountControlOutcome(res, spec) {
  if (!res || !res.ok) return { kind: 'error', text: 'change failed' + (res && res.error ? ': ' + res.error : '') };
  if (spec.disabled !== undefined) {
    return { kind: 'ok', text: (res.disabled ? 'disabled ' : 'enabled ') + res.name };
  }
  // A cordon reports what it leaves running, which is what an operator waits
  // on, and warns when no other account is left to take new conversations.
  if (spec.cordoned !== undefined) {
    if (!res.cordoned) return { kind: 'ok', text: 'uncordoned ' + res.name + ': it takes new conversations again' };
    var left = Number.isFinite(res.remaining) ? res.remaining : null;
    var text = 'cordoned ' + res.name + ': no new conversations'
      + (left == null ? '' : ', ' + left + ' still on it' + (left === 0 ? ', so disabling or removing it ends nothing running' : ''));
    if (res.inService === 0) return { kind: 'warn', text: text + '; no other account takes new conversations now' };
    return { kind: 'ok', text: text };
  }
  return { kind: 'ok', text: res.name + ' priority ' + res.priority };
}

/**
 * The colour family a provider group is drawn in, so a Claude login and a
 * ChatGPT (Codex) login never look alike: the class on its badge, its tab and
 * its section.
 *
 * @param {string} group  accountGroup()
 */
export function providerTone(group) {
  if (group === 'anthropic') return 'claude';
  if (group === 'codex') return 'codex';
  if (group === 'grok') return 'grok';
  return 'backend';
}

/**
 * The provider a "Sign in again" button would sign in, or null when there is
 * nothing to sign in: only an OAuth login the upstream has signed out
 * (status `error`) needs one. A key is replaced, not signed in.
 *
 * @param {any} account  one entry of status.accounts
 * @returns {'claude'|'codex'|'grok'|null}
 */
export function needsSignIn(account) {
  var a = account || {};
  if (a.type !== 'oauth' || a.status !== 'error' || a.backend) return null;
  // Its tokens come from a file (importFrom) on every reload, so a sign-in
  // here would be stored and never used: fileSignInHint says where to go.
  if (a.credentialsFromFile) return null;
  return a.provider === 'codex' || a.provider === 'grok' ? a.provider : 'claude';
}

/**
 * What to do instead, for a signed-out account whose tokens are read from a
 * credentials file (importFrom): sign in with the tool that owns the file,
 * then reload. Null for every other account.
 *
 * @param {any} account  one entry of status.accounts
 * @returns {string|null}
 */
export function fileSignInHint(account) {
  var a = account || {};
  if (a.type !== 'oauth' || a.status !== 'error' || !a.credentialsFromFile) return null;
  var tool = a.provider === 'codex' ? 'the Codex CLI (codex login)' : a.provider === 'grok' ? 'Grok Build (grok login)' : 'Claude Code (claude /login)';
  return 'Its sign-in is read from a credentials file. Sign in again in ' + tool + ', then Reload config on the Settings page.';
}

/**
 * Whether the page itself was opened on the proxy's machine. Only then can the
 * browser reach a loopback listener there and finish a sign-in by itself.
 *
 * @param {string} hostname  location.hostname
 */
export function isLoopbackHost(hostname) {
  var h = String(hostname || '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

/**
 * POST for one step of a dashboard sign-in: 'start' {provider}, 'code'
 * {id, code}, 'status' {id} or 'cancel' {id}.
 *
 * @param {string} step
 * @param {Record<string, any>} body
 * @param {string|null} key
 */
export function signInRequest(step, body, key) {
  return {
    url: '/teamclaude/login/' + step,
    init: {
      method: 'POST',
      headers: { 'x-api-key': key || '', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
  };
}

/**
 * What the sign-in panel offers for a started sign-in: the link to open, and
 * what to do once the provider is done with the browser.
 *
 * Claude hands back two links. The loopback one finishes by itself, but only
 * for a browser on the proxy's machine; the code-page one works from anywhere
 * and ends on a page showing a code to paste. Codex has one link whose
 * redirect names localhost:1455: it finishes by itself on the proxy's machine,
 * and anywhere else lands on an address that does not load, which is the
 * thing to paste. Grok's is a device sign-in: one link that works anywhere,
 * a code to check on xAI's page, and nothing to paste.
 *
 * @param {any} start  the reply to 'start'
 * @param {string} hostname  location.hostname
 * @returns {{ href: string, auto: boolean, ask: string, note: string|null, code?: string }}
 */
export function signInPlan(start, hostname) {
  var s = start || {};
  var local = isLoopbackHost(hostname);
  if (s.provider === 'grok') {
    return {
      href: s.url,
      auto: true,
      ask: 'Enter the code shown by xAI here. Approve the sign-in only if the codes match.',
      note: s.note || null,
      code: s.userCode || '',
    };
  }
  if (s.provider === 'codex') {
    var auto = local && !!s.listening;
    return {
      href: s.url,
      auto: auto,
      ask: auto
        ? 'Approve the sign-in in the new tab and this finishes by itself. If the tab ends on a page that does not load, copy its whole address and paste it here.'
        : 'Approve the sign-in in the new tab. It then goes to a localhost:1455 address that does not load: copy that whole address from the address bar and paste it here.',
      note: s.note || null,
    };
  }
  var loop = local && !!s.browserUrl;
  return {
    href: loop ? s.browserUrl : s.url,
    auto: loop,
    ask: loop
      ? 'Approve the sign-in in the new tab and this finishes by itself.'
      : 'Approve the sign-in in the new tab. The page then shows a code: copy it and paste it here.',
    note: s.note || null,
  };
}

/**
 * Where a polled sign-in stands, as the panel says it. `done` closes the
 * panel's wait: success, failure, a cancel, or a sign-in the server no longer
 * knows (it was replaced, or the server restarted).
 *
 * @param {any} res  the reply to 'status'
 * @param {string} label  the provider as the page names it
 * @returns {{ done: boolean, kind: string, text: string }}
 */
export function signInStatusOutcome(res, label) {
  var r = res || {};
  if (r.ok !== true) return { done: true, kind: 'error', text: label + ' sign-in failed' + (r.error ? ': ' + r.error : '') };
  if (r.state === 'succeeded' && r.fileBacked) {
    return {
      done: true, kind: 'warn',
      text: 'Signed in' + (r.account ? ' as ' + r.account : '') + ', but that account reads its sign-in from a credentials file, which TeamClaude keeps using. Sign in again in '
        + (label === 'Codex' ? 'the Codex CLI' : label === 'Grok' ? 'Grok Build' : 'Claude Code') + ', then Reload config.',
    };
  }
  if (r.state === 'succeeded') {
    var who = r.account ? ' as ' + r.account : '';
    return { done: true, kind: 'ok', text: (r.action === 'updated' ? 'Signed in to ' + label + ' again' : 'Added the ' + label + ' account') + who };
  }
  if (r.state === 'failed') return { done: true, kind: 'error', text: label + ' sign-in failed' + (r.error ? ': ' + r.error : '') };
  if (r.state === 'cancelled') return { done: true, kind: 'warn', text: label + ' sign-in cancelled' };
  if (r.state === 'unknown') return { done: true, kind: 'warn', text: label + ' sign-in is no longer running; start it again' };
  if (r.state === 'finishing') return { done: false, kind: '', text: 'Code accepted, finishing the sign-in…' };
  return { done: false, kind: '', text: 'Waiting for you to sign in…' };
}

/**
 * POST to remove one account. The provider and org go with the name, so the
 * button removes the account it sits on and not a namesake.
 *
 * @param {any} account  one entry of status.accounts
 * @param {string|null} key
 */
export function removeRequest(account, key) {
  /** @type {{ account: any, provider?: any, org?: any }} */
  var body = { account: account.name };
  if (account.provider) body.provider = account.provider;
  if (account.orgName) body.org = account.orgName;
  return {
    url: '/teamclaude/remove',
    init: {
      method: 'POST',
      headers: { 'x-api-key': key || '', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
  };
}

/** @param {any} res */
export function removeOutcome(res) {
  if (!res || !res.ok) return { kind: 'error', text: 'remove failed' + (res && res.error ? ': ' + res.error : '') };
  return { kind: 'ok', text: 'Removed ' + res.name + '. TeamClaude no longer holds its sign-in; you stay signed in everywhere else.' };
}

// The start of a failed client-key step's message. A page constant too: see SHARED_CONSTS.
const CLIENT_KEY_FAILED = { create: 'could not create the key', revoke: 'could not revoke the key', show: 'could not read the key' };

/**
 * POST to create, revoke or show a client key (proxy.clientKeys) by name.
 *
 * @param {'create'|'revoke'|'show'} step
 * @param {string} name
 * @param {string|null} key  the proxy key the page holds, not the client key
 */
export function clientKeyRequest(step, name, key) {
  return {
    url: '/teamclaude/client-keys/' + step,
    init: {
      method: 'POST',
      headers: { 'x-api-key': key || '', 'content-type': 'application/json' },
      body: JSON.stringify({ name: name }),
    },
  };
}

/**
 * What to tell the operator after a create or revoke. A first key closes a gate
 * that admitted everybody until now, which is worth saying at the moment it
 * happens rather than when a client elsewhere starts getting 401s.
 *
 * @param {any} res
 * @param {'create'|'revoke'|'show'} step
 */
export function clientKeyOutcome(res, step) {
  if (!res || !res.ok) {
    return { kind: 'error', text: CLIENT_KEY_FAILED[step] + (res && res.error ? ': ' + res.error : '') };
  }
  // The panel that opens is the answer to a show; a line above it would repeat it.
  if (step === 'show') return { kind: 'ok', text: '' };
  if (step === 'revoke') return { kind: 'ok', text: 'Revoked ' + res.name + '. Its usage so far stays in the table.' };
  if (res.firstKey) return { kind: 'warn', text: 'Created ' + res.name + '. It is the proxy\'s first key, so callers on other machines now need a key too.' };
  return { kind: 'ok', text: 'Created ' + res.name + '.' };
}

/**
 * What to paste into a client to use a new key: Claude Code's environment, the
 * Codex CLI's provider block and Grok Build's base URL. `origin` is the address
 * this page was opened at, which is the proxy as this browser reaches it.
 *
 * Grok Build gets no key: it sends its own sign-in as the bearer, and its
 * `extra_headers` setting rides only on some inference calls (checked against
 * grok 1.0.77: never on /v1/models, /v1/settings or /v1/user), so a key in it
 * would still leave most of its requests refused. It can only use the loopback
 * exemption, so its address is not `origin` but the one the proxy reports for
 * a direct loopback connection (`grokLocal`, server.js grokLocalBase). Null
 * when the proxy has none (or is too old to say): no Grok line then.
 *
 * @param {string} origin
 * @param {string} key
 * @param {string|null} [grokLocal]
 */
export function clientKeySetup(origin, key, grokLocal) {
  // Show details hands back keys written into the file by hand, which may hold
  // `$`, quotes or spaces: single-quote those for the shell, and let JSON's
  // escapes (a subset of TOML's basic-string escapes) quote them for Codex.
  var sh = function (/** @type {string} */ v) { return /^[A-Za-z0-9._\/:@%+=,-]+$/.test(v) ? v : "'" + v.replace(/'/g, "'\\''") + "'"; };
  return {
    claude: 'export ANTHROPIC_BASE_URL=' + sh(origin) + '\nexport ANTHROPIC_API_KEY=' + sh(key),
    codex: 'model_provider = "teamclaude"\n\n[model_providers.teamclaude]\nname = "teamclaude"\nbase_url = ' + JSON.stringify(origin + '/backend-api/codex') + '\n'
      + 'wire_api = "responses"\nhttp_headers = { "x-api-key" = ' + JSON.stringify(key) + ' }',
    grok: typeof grokLocal === 'string' && grokLocal ? 'export GROK_CLI_CHAT_PROXY_BASE_URL=' + sh(grokLocal) : null,
  };
}

/**
 * The request behind a Connect your tools button: connect or disconnect the
 * named clients (client-connect.js). `replace` is sent only after the second
 * click on a client that points elsewhere.
 *
 * @param {string[]} clients
 * @param {'connect'|'disconnect'} action
 * @param {boolean} replace
 * @param {string|null} key
 */
export function connectRequest(clients, action, replace, key) {
  /** @type {{ clients: string[], action: string, replace?: boolean }} */
  var body = { clients: clients, action: action };
  if (replace) body.replace = true;
  return {
    url: '/teamclaude/clients/connect',
    init: {
      method: 'POST',
      headers: { 'x-api-key': key || '', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
  };
}

/**
 * One row of the Connect your tools card: the pill, the lines under the
 * name, and the button (null when there is nothing a click can do).
 * `armed`: the row's Connect was clicked once over a setting that points
 * elsewhere, so the button now replaces it.
 *
 * @param {any} c  a client status from /teamclaude/clients/connect
 * @param {boolean} armed
 */
export function connectRowView(c, armed) {
  /** @type {Record<string, { cls: string, text: string }>} */
  var pills = {
    connected: { cls: 'badge active', text: 'Connected' },
    disconnected: { cls: 'badge', text: 'Not connected' },
    elsewhere: { cls: 'badge throttled', text: 'Uses another setting' },
    unreadable: { cls: 'badge error', text: 'Cannot read' },
  };
  var lines = [c.where];
  if (c.state === 'elsewhere' && c.current) lines.push('Now set to ' + c.current);
  if (c.state === 'unreadable' && c.problem) lines.push(c.problem);
  if (c.note) lines.push(c.note);
  var action = null;
  if (c.state === 'connected') action = { label: 'Disconnect', cls: 'btn', action: 'disconnect', replace: false, title: 'Take out the setting Connect wrote' };
  else if (c.state === 'disconnected') action = { label: 'Connect', cls: 'btn primary', action: 'connect', replace: false, title: 'Point ' + c.label + ' at this proxy' };
  else if (c.state === 'elsewhere') {
    action = armed
      ? { label: 'Replace', cls: 'btn danger', action: 'connect', replace: true, title: 'Click again: overwrite ' + c.current + ' with this proxy' }
      : { label: 'Connect', cls: 'btn', action: 'connect', replace: false, title: 'It points somewhere else now; a second click replaces that' };
  }
  return { pill: pills[c.state] || pills.unreadable, lines: lines, button: action };
}

/**
 * What to say after a connect or disconnect: the errors when any client was
 * left as it was, else what was done and what still has to happen.
 *
 * @param {any} res  the POST reply
 * @param {'connect'|'disconnect'} action
 */
export function connectOutcome(res, action) {
  if (!res || (!res.ok && !Array.isArray(res.errors))) return { kind: 'error', text: (res && res.error) || 'The change failed.' };
  if (res.errors.length) return { kind: 'warn', text: res.errors.map(function (/** @type {any} */ e) { return e.replaceable ? e.error + ' To replace it, press Connect on its row, then Replace.' : e.error; }).join(' ') };
  var done = action === 'connect' ? 'Connected. Sessions started from now on go through the proxy.' : 'Disconnected.';
  var notes = (res.clients || []).filter(function (/** @type {any} */ c) { return c.note; }).map(function (/** @type {any} */ c) { return c.note; });
  return { kind: 'ok', text: [done].concat(notes).join(' ') };
}

/**
 * Whether a status read made with the new key came back as that client. A
 * loopback browser is admitted without a key, so a 200 alone proves nothing:
 * the caller the server reports has to be the key's name.
 *
 * @param {number} httpStatus
 * @param {any} body  the parsed /teamclaude/status reply, or null
 * @param {string} name
 */
export function clientKeyCheckOutcome(httpStatus, body, name) {
  if (httpStatus === 401) return { kind: 'error', text: 'The proxy refused the key.' };
  var caller = body && body.caller;
  if (httpStatus === 200 && caller && caller.kind === 'client' && caller.client === name) {
    return { kind: 'ok', text: 'The key works: the proxy counts its requests under ' + name + '.' };
  }
  return { kind: 'error', text: 'The proxy did not recognise the key as ' + name + (httpStatus === 200 ? '.' : ' (status ' + httpStatus + ').') };
}

// The start of a failed linked-instance step's message. A page constant too: see SHARED_CONSTS.
const PEER_LINK_FAILED = { test: 'could not test the link', add: 'could not link the instance', remove: 'could not remove the link', key: 'could not read the key' };

/**
 * POST one step of the Linked instances card: `test` {url, apiKey}, `add`
 * {name, url, apiKey, linkBack?}, `remove` {name} or `key` {}.
 *
 * @param {'test'|'add'|'remove'|'key'} step
 * @param {Record<string, any>} body
 * @param {string|null} key  the proxy key the page holds
 */
export function peerLinkRequest(step, body, key) {
  return {
    url: '/teamclaude/peer-links/' + step,
    init: {
      method: 'POST',
      headers: { 'x-api-key': key || '', 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    },
  };
}

/**
 * What to tell the operator after an add or a remove. An add that linked one
 * way only says so: the other machine's dashboard will not show this one yet.
 * One that linked both ways also names the instances each side already
 * listed that were linked across too (`mesh`), and the ones that were not.
 *
 * @param {any} res
 * @param {'add'|'remove'} step
 */
export function peerLinkOutcome(res, step) {
  if (!res || !res.ok) return { kind: 'error', text: PEER_LINK_FAILED[step] + (res && res.error ? ': ' + res.error : '') };
  if (step === 'remove') return { kind: 'ok', text: 'Removed ' + res.name + '. If it lists this machine too, remove that link from its own dashboard.' };
  var back = res.linkBack;
  if (back && back.ok) {
    var text = 'Linked ' + res.name + ' both ways: each dashboard now shows the other in the Instance picker.';
    var mesh = res.mesh;
    if (!mesh) return { kind: 'ok', text: text };
    // A pair is linked one direction at a time; both directions read as one.
    /** @type {string[]} */
    var also = [];
    (Array.isArray(mesh.linked) ? mesh.linked : []).forEach(function (/** @type {any} */ l) {
      var i = also.indexOf(l.to + ' → ' + l.from);
      if (i >= 0) also[i] = l.to + ' ↔ ' + l.from;
      else also.push(l.from + ' → ' + l.to);
    });
    var missed = (Array.isArray(mesh.skipped) ? mesh.skipped : []).map(function (/** @type {any} */ l) { return l.error; });
    if (also.length) text += ' Also linked the instances they already listed: ' + also.join(', ') + '.';
    if (missed.length) text += ' Not linked: ' + missed.join('; ') + '.';
    return { kind: missed.length ? 'warn' : 'ok', text: text };
  }
  if (back) return { kind: 'warn', text: 'Linked ' + res.name + ', but it did not link back: ' + back.error + '.' };
  return { kind: 'ok', text: 'Linked ' + res.name + '. Pick it in the Instance picker to see it.' };
}

/**
 * What a test of an address and key found (peers.js testPeerLink).
 *
 * @param {any} res
 */
export function peerTestOutcome(res) {
  if (!res || !res.ok) return { kind: 'error', text: PEER_LINK_FAILED.test + (res && res.error ? ': ' + res.error : '') };
  if (res.state === 'refused' && res.clientKey) return { kind: 'error', text: 'That is one of its client keys, which cannot manage it. Linking needs its proxy key: on its dashboard, Settings, Linked instances, Show key.' };
  if (res.state === 'refused') return { kind: 'error', text: 'It refused that key. Copy the key again from its dashboard: Settings, Linked instances, Show key.' };
  if (res.state !== 'online') return { kind: 'error', text: 'Nothing answered at ' + res.url + '. Check the address, and that it listens beyond its own machine (proxy.host).' };
  if (!res.linkable) return { kind: 'warn', text: 'It answers to that key, but it runs a version that cannot link back from here. Update it, or link this machine from its own dashboard.' };
  return { kind: 'ok', text: 'It answers to that key' + (res.name ? ' and calls itself ' + res.name : '') + '.' };
}

// The scheme of an instance link. The old spelling is read too (issue #72).
const INSTANCE_LINK_SCHEMES = ['teamrouter:', 'teamclaude:'];

/**
 * One line to copy from a machine's dashboard to another's, carrying the
 * address the other machine reaches it at and its proxy key, so the form there
 * fills in both from one paste. It carries no name: the machine it is pasted
 * into is where the link is named. The key is in it, so the link is as secret
 * as the key.
 *
 * @param {string} address  e.g. http://100.64.0.2:3456
 * @param {string} key  the proxy key
 * @returns {string}  '' when either is missing
 */
export function instanceLink(address, key) {
  if (!address || !key) return '';
  return 'teamrouter://link?address=' + encodeURIComponent(address) + '&key=' + encodeURIComponent(key);
}

/**
 * Read a link made by instanceLink. Anything else, including a link whose
 * address is not an http(s) URL, is null.
 *
 * @param {string} text
 * @returns {{ url: string, apiKey: string } | null}
 */
export function parseInstanceLink(text) {
  var u;
  try { u = new URL(String(text || '').trim()); } catch { return null; }
  if (INSTANCE_LINK_SCHEMES.indexOf(u.protocol) < 0 || u.hostname !== 'link') return null;
  var address = (u.searchParams.get('address') || '').trim();
  var key = (u.searchParams.get('key') || '').trim();
  if (!address || !key) return null;
  try {
    var a = new URL(address);
    if (a.protocol !== 'http:' && a.protocol !== 'https:') return null;
  } catch { return null; }
  return { url: address, apiKey: key };
}

/**
 * What stops the Link button, or null when nothing does. A missing name has a
 * message of its own: it is the field a pasted link leaves empty, and the
 * address and key the form already holds stay where they are.
 *
 * @param {{ name: string, url: string, apiKey: string }} body
 * @returns {string | null}
 */
export function linkAddMissing(body) {
  if (!body.url || !body.apiKey) return 'Fill in its address and its proxy key, or paste its link.';
  if (!body.name) return 'You need to name this machine: enter a name under Name it, then click Link again.';
  return null;
}

/**
 * The addresses to offer for "this machine, as the other one reaches it",
 * best first: the address set on the Settings page (`instanceAddress`), then
 * the address this page was opened at, when that is not this machine's
 * loopback and the page shows this machine, then what the server found on its
 * own interfaces.
 *
 * @param {any} self  the `self` of GET /teamclaude/peer-links
 * @param {string} origin  location.origin, or '' when the page shows a linked instance
 */
export function linkSelfOptions(self, origin) {
  /** @type {string[]} */
  var out = [];
  var host = '';
  try { host = origin ? new URL(origin).hostname : ''; } catch { host = ''; }
  if (self && typeof self.address === 'string' && self.address) out.push(self.address);
  if (host && !isLoopbackHost(host) && out.indexOf(origin) < 0) out.push(origin);
  (self && Array.isArray(self.addresses) ? self.addresses : []).forEach(function (/** @type {string} */ a) { if (out.indexOf(a) < 0) out.push(a); });
  return out;
}

/**
 * The `self` of GET /teamclaude/peer-links as it is once `instanceAddress` is
 * `address`, so the page can offer a new address the moment it is saved or a
 * status reports it, without waiting for a fresh read. The old address set
 * leaves the list; the guesses stay.
 *
 * @param {any} self  the `self` of GET /teamclaude/peer-links
 * @param {string} address  '' when none is set
 */
export function linkSelfWithAddress(self, address) {
  if (!self) return self;
  var old = typeof self.address === 'string' ? self.address : '';
  var rest = (Array.isArray(self.addresses) ? self.addresses : []).filter(function (/** @type {string} */ a) { return a !== old && a !== address; });
  return Object.assign({}, self, { address: address, addresses: address ? [address].concat(rest) : rest });
}

/**
 * What stands in the way of linking the instance shown back from the other
 * machine, or null when nothing does. Without a proxy key nothing can get in,
 * so that one blocks. Listening on loopback only is a warning: a reverse
 * proxy or Tailscale Serve in front of it is still an address the other
 * machine can use, and the page may well have been opened through one.
 *
 * @param {any} self  the `self` of GET /teamclaude/peer-links
 * @returns {{ block: boolean, text: string } | null}
 */
export function linkBackNotice(self) {
  if (!self) return null;
  if (!self.hasKey) return { block: true, text: 'It has no proxy key (proxy.apiKey) for the other machine to use, so it cannot be linked back.' };
  if (!self.offBox) return { block: false, text: 'It listens on its own machine only. Link back works only through something that forwards to it, such as a reverse proxy or Tailscale Serve: enter that address. Otherwise set proxy.host (or TEAMCLAUDE_HOST) to 0.0.0.0 or its Tailscale address.' };
  return null;
}

// The start of a failed account-sync step's message. A page constant too: see SHARED_CONSTS.
const ACCOUNT_SYNC_FAILED = { view: 'could not read account sync', start: 'could not start the sign-in', status: 'could not check the sign-in', cancel: 'could not cancel the sign-in', sync: 'could not sync', 'sign-out': 'could not sign out', mode: 'could not change account sync' };

/**
 * One request of the Account sync card: `view` is the GET of
 * /teamclaude/account-sync, the other steps POST to it. The page sends it to
 * the instance shown (at()) or, for a row of Linked instances, through the
 * relay to that one.
 *
 * @param {'view'|'start'|'status'|'cancel'|'sync'|'sign-out'|'mode'} step
 * @param {Record<string, any>|null} body
 * @param {string|null} key  the proxy key the page holds
 */
export function accountSyncRequest(step, body, key) {
  if (step === 'view') return { url: '/teamclaude/account-sync', init: { headers: { 'x-api-key': key || '' } } };
  return {
    url: '/teamclaude/account-sync/' + step,
    init: {
      method: 'POST',
      headers: { 'x-api-key': key || '', 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    },
  };
}

/**
 * The callback.net user a view names, as one line, or null.
 *
 * @param {any} view  GET /teamclaude/account-sync
 */
export function accountSyncUser(view) {
  var u = view && view.user;
  if (!u) return null;
  if (u.email && u.name && u.name !== u.email) return u.name + ' (' + u.email + ')';
  return u.email || u.name || null;
}

/**
 * The store of your own instances a view names: 'host' (the instance keeps
 * it), 'follow' (it uses a linked one's), 'cluster' (a master and backups
 * keep it), or '' when none.
 *
 * @param {any} view  GET /teamclaude/account-sync
 */
export function accountSyncOwnMode(view) {
  var m = view && view.instance && view.instance.mode;
  return m === 'host' || m === 'follow' || m === 'cluster' ? m : '';
}

/**
 * The members of a master and backups, in order, as the instance shown sees
 * them: one line each, for the card.
 *
 * @param {any} view  GET /teamclaude/account-sync
 * @returns {{ name: string, kind: string, text: string }[]}
 */
export function accountSyncMembers(view) {
  var cl = view && view.instance && view.instance.cluster;
  if (!cl || !Array.isArray(cl.memberStates)) return [];
  return cl.memberStates.map(function (/** @type {any} */ m, /** @type {number} */ i) {
    var where = m.self ? ' (this machine)' : '';
    var place = i === 0 ? 'first in line' : 'backup ' + i;
    if (m.state === 'down') return { name: m.name, kind: 'error', text: m.name + where + ': down, ' + place };
    if (m.state === 'unplaced') return { name: m.name, kind: 'error', text: m.name + ': not a linked instance of this machine' };
    if (m.state === 'unknown') return { name: m.name, kind: '', text: m.name + where + ': not heard from yet, ' + place };
    if (m.name === cl.master) return { name: m.name, kind: 'ok', text: m.name + where + ': master' };
    return { name: m.name, kind: '', text: m.name + where + ': up, ' + place };
  });
}

/**
 * What the card says about the instance shown.
 *
 * @param {any} view  GET /teamclaude/account-sync, or a failed read's `{ ok: false, error }`
 * @param {string} where  'this machine', or the linked instance's name
 */
export function accountSyncLine(view, where) {
  if (!view || !view.ok) return { kind: 'error', text: ACCOUNT_SYNC_FAILED.view + (view && view.error ? ': ' + view.error : '') };
  var own = accountSyncOwnMode(view);
  var on;
  if (own === 'host') {
    on = 'On: ' + where + ' keeps the accounts for your other machines.';
  } else if (own === 'cluster') {
    var cl = view.instance.cluster || {};
    if (!cl.master) return { kind: 'warn', text: 'On, with a master and backups, but there is no master right now' + (cl.reason ? ': ' + cl.reason : '') + '. Sign-ins that run out wait until there is one.' };
    var self = cl.master === view.instance.self;
    on = 'On: ' + (self ? where + ' is the master' : cl.master + ' is the master')
      + (self ? '.' : cl.role === 'follower' ? ', and ' + where + ' follows it.' : ', and ' + where + ' keeps a copy to take over with.');
  } else if (own === 'follow') {
    var linked = Array.isArray(view.instance.peers) ? view.instance.peers : [];
    if (linked.indexOf(view.instance.peer) < 0) return { kind: 'error', text: 'On, but ' + where + ' follows ' + view.instance.peer + ', which is no longer a linked instance: nothing is synced, and a sign-in that runs out is not renewed. Link it again, or turn this off.' };
    on = 'On: ' + where + ' follows the accounts kept on ' + view.instance.peer + '.';
  } else {
    if (!view.signedIn) return { kind: '', text: 'Off: ' + where + ' keeps its own sign-ins.' };
    var who = accountSyncUser(view);
    on = 'On' + (who ? ', as ' + who : '') + '.';
    if (view.userError) return { kind: 'warn', text: 'On, but callback.net did not say who is signed in: ' + view.userError };
  }
  var s = view.sync || {};
  if (s.lastError) return { kind: 'error', text: on + ' The last sync failed: ' + s.lastError };
  if (!s.lastSyncAt) return { kind: 'ok', text: on + ' The first sync is under way.' };
  var n = s.rows || 0;
  var text = on + ' ' + n + ' account' + (n === 1 ? '' : 's') + ' in the store.';
  if (s.signInNeeded) return { kind: 'warn', text: text + ' ' + s.signInNeeded + (s.signInNeeded === 1 ? ' needs' : ' need') + ' a sign-in on one of your machines.' };
  return { kind: 'ok', text: text };
}

/**
 * The Account sync cell of a Linked instances row. `setUp` offers to start
 * the sign-in on that instance from here. An instance signed in as someone
 * else syncs with another store, so it shares nothing with this machine,
 * and the cell says so.
 *
 * @param {any} view  that instance's GET through the relay, or null while unread
 * @param {number} httpStatus  the status of that read (0 while unread)
 * @param {any} own  this machine's GET /teamclaude/account-sync
 */
export function peerSyncCell(view, httpStatus, own) {
  if (httpStatus === 404 || httpStatus === 501) return { kind: 'warn', text: 'needs an update', setUp: false };
  if (!view) return { kind: '', text: '…', setUp: false };
  if (!view.ok) return { kind: 'error', text: 'unknown', setUp: false };
  var mode = accountSyncOwnMode(view);
  if (mode === 'host') return { kind: 'ok', text: 'keeps the accounts', setUp: false };
  if (mode === 'follow') return { kind: 'ok', text: 'follows ' + view.instance.peer, setUp: false };
  if (mode === 'cluster') {
    var cl = view.instance.cluster || {};
    if (!cl.master) return { kind: 'warn', text: 'master and backups: no master right now', setUp: false };
    var role = cl.role === 'master' ? 'the master' : cl.role === 'backup' ? 'a backup' : 'follows ' + cl.master;
    return { kind: 'ok', text: 'master and backups: ' + role + (cl.role === 'backup' ? ' (master: ' + cl.master + ')' : ''), setUp: false };
  }
  // Off there. A callback.net sign-in is offered only while this machine
  // syncs that way too: beside a store of your own it would be a second one.
  if (!view.signedIn) return { kind: '', text: 'off', setUp: !accountSyncOwnMode(own) };
  var who = accountSyncUser(view);
  var theirs = view.user && (view.user.email || view.user.name);
  var mine = own && own.ok && own.signedIn && own.user ? (own.user.email || own.user.name) : null;
  if (theirs && mine && theirs !== mine) return { kind: 'warn', text: 'on, as ' + who + ': another callback.net account, so it shares nothing with this machine', setUp: false };
  if (own && own.ok && !own.signedIn) return { kind: 'ok', text: 'on' + (who ? ', as ' + who : '') + ' (this machine is off)', setUp: false };
  return { kind: 'ok', text: 'on' + (who ? ', as ' + who : ''), setUp: false };
}

/**
 * The approval link `start` answered with, if it is one the page may open:
 * https, or plain http to this machine (a test stand-in for callback.net, as
 * callback-auth.js allows). A linked instance's answer reaches the page
 * through the relay, so a `javascript:` or other link is never put in an href.
 *
 * @param {unknown} url
 * @returns {string|null}
 */
export function accountSyncApprovalHref(url) {
  if (typeof url !== 'string' || /[\s"'<>]/.test(url)) return null;
  if (/^https:\/\/[^/]/i.test(url)) return url;
  return /^http:\/\/(localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\])(:\d+)?\//i.test(url) ? url : null;
}

/**
 * Where a dashboard sign-in to callback.net stands, from `status`.
 *
 * @param {any} res  POST /teamclaude/account-sync/status
 */
export function accountSyncSignInOutcome(res) {
  if (!res || !res.ok) return { done: false, kind: 'warn', text: ACCOUNT_SYNC_FAILED.status + (res && res.error ? ': ' + res.error : '') + '. Still trying.' };
  if (res.state === 'waiting') return { done: false, kind: '', text: 'Enter the approval code from callback.net.' };
  if (res.state === 'finishing') return { done: false, kind: '', text: 'Approved. Finishing the sign-in…' };
  if (res.state === 'succeeded') return { done: true, kind: 'ok', text: 'Signed in. Account sync is on, and the first sync is running.' };
  if (res.state === 'failed') return { done: true, kind: 'error', text: 'The sign-in failed' + (res.error ? ': ' + res.error : '.') };
  if (res.state === 'cancelled') return { done: true, kind: '', text: 'Cancelled.' };
  return { done: true, kind: 'warn', text: 'The server no longer knows this sign-in (it may have restarted). Start it again.' };
}

/**
 * What to tell the operator after a Cancel, or null when there is nothing to
 * say: the sign-in stopped, or had already ended without signing in. One
 * already approved went through, and only Sign out undoes it.
 *
 * @param {any} res  POST /teamclaude/account-sync/cancel
 * @param {string} where  'this machine', or the linked instance's name
 */
export function accountSyncCancelOutcome(res, where) {
  if (!res || !res.ok) return { kind: 'error', text: ACCOUNT_SYNC_FAILED.cancel + ' on ' + where + (res && res.error ? ': ' + res.error : '') + '. If its link is approved, it still signs in.' };
  if (res.cancelled) return null;
  if (res.state === 'finishing' || res.state === 'succeeded') return { kind: 'warn', text: 'The sign-in on ' + where + ' had already been approved, so it went through. Sign out there to undo it.' };
  return null;
}

/**
 * What to tell the operator after Sync now, Sign out, or a switch of the
 * store of your own instances (`mode`).
 *
 * @param {any} res
 * @param {'sync'|'sign-out'|'mode'} step
 * @param {string} [where]  for `mode`: 'this machine', or the linked instance's name
 */
export function accountSyncOutcome(res, step, where) {
  if (!res || !res.ok) return { kind: 'error', text: ACCOUNT_SYNC_FAILED[step] + (res && res.error ? ': ' + res.error : '') };
  if (step === 'mode') {
    if (res.mode === 'host') return { kind: 'ok', text: 'On: ' + where + ' keeps the accounts. On each of your other machines, choose Follow ' + (where === 'this machine' ? 'it' : where) + ' here.' };
    if (res.mode === 'follow') return { kind: 'ok', text: 'On: ' + where + ' follows ' + res.peer + '. The accounts arrive with the first sync, in a moment.' };
    if (res.mode === 'cluster') return { kind: 'ok', text: 'On: master and backups ' + (res.members || []).join(', ') + '. Set the same list, in the same order, on each of them. The first one up is the master.' };
    return { kind: 'ok', text: 'Off. The accounts stay where they are.' };
  }
  if (step === 'sign-out') {
    if (!res.wasSignedIn) return { kind: 'ok', text: 'It was not signed in.' };
    return { kind: 'ok', text: res.revoked
      ? 'Signed out. Account sync is off; the accounts stay where they are.'
      : 'Signed out here, but callback.net could not be told, so that session runs out on its own. Account sync is off.' };
  }
  var r = res.result || {};
  if (r.signedIn === false) return { kind: 'warn', text: 'Not signed in to callback.net, so there was nothing to sync.' };
  /** @type {string[]} */
  var parts = [];
  function plural(/** @type {number} */ n, /** @type {string} */ one) { return n + ' ' + one + (n === 1 ? '' : 's'); }
  if (r.added) parts.push('added ' + plural(r.added, 'account') + ' from your other machines');
  if (r.adopted) parts.push('took ' + plural(r.adopted, 'newer sign-in'));
  if ((r.pushed || 0) + (r.created || 0)) parts.push('shared ' + plural((r.pushed || 0) + (r.created || 0), 'sign-in'));
  if (r.evicted) parts.push('removed ' + plural(r.evicted, 'account') + ' removed on another machine');
  return { kind: 'ok', text: parts.length ? 'Synced: ' + parts.join(', ') + '.' : 'Synced: everything already matched.' };
}

/**
 * Whether the caller may use the control behind `path`. A status without the
 * `caller` field keeps every control: the server still refuses what it must.
 *
 * @param {any} caller  status.caller
 * @param {string} path
 */
export function callerCan(caller, path) {
  var refused = caller && caller.refused;
  return !Array.isArray(refused) || refused.indexOf(path) < 0;
}

/**
 * The one line that explains the hidden controls, or null when nothing is
 * hidden. Said once at the top instead of on every card.
 *
 * @param {any} caller  status.caller
 */
export function callerNotice(caller) {
  if (!caller || !Array.isArray(caller.refused) || !caller.refused.length) return null;
  return 'Signed in with the client key "' + caller.client + '". Changes to accounts and settings need the proxy key (proxy.apiKey), or the page opened without a key on the proxy\'s own machine, so those controls are hidden.';
}

/**
 * Which card a note belongs to. One email can hold accounts in several orgs,
 * and providers may reuse a name, so the name alone can match two cards.
 *
 * @param {any} account  one entry of status.accounts
 */
export function cardNoteKey(account) {
  return [account.name, account.orgName || '', account.provider || ''].join('\n');
}

/**
 * The email line under an account's name, or null for none. An account named
 * after its email already shows it; a renamed one ("work", "account-1") would
 * otherwise hide whose login it is.
 *
 * @param {any} account  one entry of status.accounts
 * @returns {string|null}
 */
export function accountEmailLine(account) {
  var email = account && account.email;
  if (typeof email !== 'string' || !email) return null;
  return email === account.name ? null : email;
}

/**
 * The result of the last action on one account card, while it is recent
 * enough to show. Kept outside the card, which the poll rebuilds every few
 * seconds.
 *
 * @param {any} notes  { [cardNoteKey]: { kind, text, at } }
 * @param {string} key  cardNoteKey of the card
 * @param {number} now
 */
export function cardNoteFor(notes, key, now) {
  var n = notes && Object.prototype.hasOwnProperty.call(notes, key) ? notes[key] : null;
  if (!n || now - n.at > CARD_NOTE_MAX_AGE_MS) return null;
  return n;
}

// The TUI resets panel's own words for a grant's kind and for the limits it
// clears (RESET_KIND_LABEL and RESET_LIMIT_LABEL in tui.js), duplicated for
// the reason the threshold tables above are: the browser runs no import.
// SHARED_CONSTS writes both into the page.
/** @type {Object<string, string>} */
export var RESET_KIND_LABELS = { weekly: 'Weekly reset', fable: 'Fable reset', session: 'Session reset', codex: 'Codex reset credit' };
/** @type {Object<string, string>} */
export var RESET_LIMIT_LABELS = { five_hour: '5h', seven_day: 'week', seven_day_overage_included: 'Fable week' };

/**
 * Whether an account card offers "spend reset": the caller may read and spend
 * resets, and the account's last quota reading holds one that has not lapsed.
 * It is the count the card's "N reset credits" badge shows, so the button and
 * the badge appear together.
 *
 * @param {any} account  one entry of status.accounts
 * @param {any} caller  status.caller
 * @param {number} [now]
 */
export function resetOffered(account, caller, now) {
  if (!callerCan(caller, '/teamclaude/resets/read') || !callerCan(caller, '/teamclaude/resets/redeem')) return false;
  return heldResetCredits((account || {}).quota, now == null ? Date.now() : now) > 0;
}

/**
 * The request for a reset read (`read`) or a spend (`redeem`). A spend names
 * the grant; `force` is never sent, so the hour's hold after a claim stays a
 * refusal the server words.
 *
 * @param {'read'|'redeem'} step
 * @param {string} account
 * @param {string|null|undefined} grantId
 * @param {string|null|undefined} key
 */
export function resetRequest(step, account, grantId, key) {
  /** @type {{ account: string, grantId?: string }} */
  var body = { account: account };
  if (step === 'redeem') body.grantId = grantId || '';
  return {
    url: '/teamclaude/resets/' + step,
    init: {
      method: 'POST',
      headers: { 'x-api-key': key || '', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
  };
}

/**
 * Which windows a grant clears, as the confirmation says it. A Claude grant
 * lists them; a Codex credit lists none, and clears whatever windows the
 * account has spent.
 *
 * @param {any} grant  one of details.grants
 */
export function resetClearsText(grant) {
  var g = grant || {};
  if (g.kind === 'codex') return 'the spent rate-limit windows of this Codex account';
  var clears = (Array.isArray(g.clears) ? g.clears : []).map(function (/** @type {string} */ limit) { return RESET_LIMIT_LABELS[limit] || limit; });
  return clears.length ? clears.join(' + ') : 'no window the server named';
}

/**
 * The grants a card offers, from the details a read answered: the ones that
 * still hold a reset, as the TUI panel lists them. A blocked grant is listed
 * with its reason and cannot be chosen.
 *
 * @param {any} details  the `details` of /teamclaude/resets/read
 * @param {number} [now]
 * @returns {{ id: string, title: string, text: string, blocked: string|null, warnings: string[], grant: any }[]}
 */
export function resetGrantRows(details, now) {
  var at = now == null ? Date.now() : now;
  var grants = (details && Array.isArray(details.grants)) ? details.grants : [];
  return grants.filter(function (/** @type {any} */ g) { return g && g.resetsLeft >= 1; }).map(function (/** @type {any} */ g) {
    var title = RESET_KIND_LABELS[g.kind] || 'Reset';
    var parts = [g.resetsLeft + ' left', 'clears ' + resetClearsText(g)];
    if (typeof g.endsAt === 'number' && isFinite(g.endsAt)) {
      parts.push(g.endsAt <= at ? 'expired' : 'expires ' + new Date(g.endsAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }));
    }
    if (g.next) parts.push('next');
    return {
      id: g.id,
      title: title + (g.label && g.label !== title ? ' (' + g.label + ')' : ''),
      text: parts.join(' · '),
      blocked: g.blocked || null,
      warnings: Array.isArray(g.warnings) ? g.warnings : [],
      grant: g,
    };
  });
}

/**
 * The grant a confirmation opens on without asking: the only one that can be
 * spent, when there is exactly one. With several the person chooses.
 *
 * @param {{ id: string, blocked: string|null }[]} rows  resetGrantRows
 * @returns {string|null}
 */
export function resetDefaultGrant(rows) {
  var open = (rows || []).filter(function (r) { return !r.blocked; });
  return open.length === 1 ? open[0].id : null;
}

/**
 * What the account's reading says besides its grants, one line each: how old
 * it is, whether a fresh read was allowed, the limit state, and the holds a
 * person should know before spending. The TUI panel's header, for the page.
 *
 * @param {any} res  the answer of /teamclaude/resets/read
 * @param {number} [now]
 * @returns {{ cls: string, text: string }[]}
 */
export function resetSummaryLines(res, now) {
  var at = now == null ? Date.now() : now;
  var r = res || {};
  var d = r.details;
  /** @type {{ cls: string, text: string }[]} */
  var lines = [];
  /** @param {number} ts */
  var clock = function (ts) { return new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); };
  /** @param {number} ms */
  var secs = function (ms) { return Math.max(0, Math.ceil(ms / 1000)) + 's'; };
  if (!d) {
    lines.push({ cls: 'warn', text: 'no reset reading for this account yet' });
  } else {
    var age = typeof d.seenAt === 'number' ? Math.max(0, Math.floor((at - d.seenAt) / 1000)) : null;
    var head = (d.provider === 'codex' ? 'Codex' : 'Claude') + (d.stale ? ' · stale' : '')
      + (age == null ? '' : ' · as of ' + (age < 60 ? age + 's' : Math.floor(age / 60) + 'm') + ' ago');
    lines.push({ cls: '', text: head });
    if (d.error) lines.push({ cls: 'error', text: d.error });
    if (d.retryAt != null && d.retryAt > at) lines.push({ cls: 'warn', text: 'retry in ' + secs(d.retryAt - at) });
    if (!d.error || d.seenAt != null) {
      var limits = (d.exhausted || []).map(function (/** @type {string} */ limit) { return RESET_LIMIT_LABELS[limit] || limit; }).join(' + ');
      var limit = d.atLimit === true ? 'at a limit' + (limits ? ': ' + limits : '') : d.atLimit === false ? 'not at a limit' : 'limit state unknown';
      lines.push({ cls: '', text: limit + (d.weeklyResetsAt == null ? '' : ' · week resets ' + clock(d.weeklyResetsAt)) });
      if (d.cooldownUntil != null && d.cooldownUntil > at) lines.push({ cls: 'warn', text: 'upstream cooldown until ' + clock(d.cooldownUntil) });
      if (d.fleetHoldUntil != null) lines.push({ cls: 'warn', text: 'a reset was spent, or may have been, within the last hour; hold until ' + clock(d.fleetHoldUntil) });
      if (d.ineligibleReason) lines.push({ cls: 'error', text: 'ineligible: ' + d.ineligibleReason });
    }
  }
  // The server allows one read every two minutes (or what upstream asked for):
  // inside that it answered from its cache, and the page says so.
  if (r.read === false && r.readableAt != null && r.readableAt > at) {
    lines.push({ cls: 'warn', text: 'this is the last reading; a fresh read is allowed in ' + secs(r.readableAt - at) });
  }
  return lines;
}

/**
 * The confirmation before a spend, one line each: the account and the grant,
 * the windows the spend clears, the server's warnings about spending it now,
 * and that it cannot be undone. A Fable reset says what it leaves spent,
 * because its name alone does not.
 *
 * @param {string} account
 * @param {{ title: string, warnings: string[], grant: any }} row  one of resetGrantRows
 * @returns {{ cls: string, text: string }[]}
 */
export function resetConfirmLines(account, row) {
  /** @type {{ cls: string, text: string }[]} */
  var lines = [
    { cls: '', text: 'Spend one ' + row.title + ' on ' + account + '?' },
    { cls: '', text: 'It clears ' + resetClearsText(row.grant) + '.'
      + (row.grant && row.grant.kind === 'fable' ? ' It does not clear the weekly limit the other models share.' : '') },
  ];
  (row.warnings || []).forEach(function (w) { lines.push({ cls: 'warn', text: w }); });
  lines.push({ cls: 'error', text: 'A spend cannot be undone.' });
  return lines;
}

/**
 * What to say after a spend: the server's own line, with what is left and
 * what was cleared. A claim with no verdict (502, `uncertain`) is a warning,
 * since the reset may be gone.
 *
 * @param {number} status
 * @param {any} res
 * @returns {{ kind: string, text: string }}
 */
export function resetRedeemOutcome(status, res) {
  var r = res || {};
  if (r.ok && r.redeemed) {
    var cleared = (Array.isArray(r.cleared) ? r.cleared : []).map(function (/** @type {string} */ limit) { return RESET_LIMIT_LABELS[limit] || limit; });
    return {
      kind: 'ok',
      text: (r.message || 'reset spent') + (r.resetsLeft == null ? '' : ' · ' + r.resetsLeft + ' left')
        + (cleared.length ? ' · cleared ' + cleared.join(' + ') : ''),
    };
  }
  var why = r.error || r.message || 'status ' + status;
  if (r.uncertain) return { kind: 'warn', text: why + ' · no verdict was read, so the reset may have been spent' };
  return { kind: 'error', text: why };
}

export function switchOutcome(res) {
  if (!res || !res.ok) return { kind: 'error', text: 'switch failed' + (res && res.error ? ': ' + res.error : '') };
  if (res.eligible === false) return { kind: 'warn', text: 'switched to ' + res.account + ', but rotation will not use it' + (res.reason ? ': ' + res.reason : '') };
  return { kind: 'ok', text: 'switched to ' + res.account };
}

// One row per route the server reports — each model family the fleet meters
// separately, autocreated or configured — plus a trailing row for everything
// else, which goes to the current account. `target` is the server's own answer
// to "where does a request for this family land right now", so the page does
// not re-derive routing from quota bars; the eligible split says why a family
// is where it is.
export function routeRows(status) {
  var s = status || {};
  var blockedModels = s.blockedModels || [];
  var rows = (s.routes || []).map(function (r) {
    var accounts = r.accounts || [];
    var name = r.name || '';
    var match = r.match || [];
    var target = r.target || null;
    var pinned = r.pinned || null;
    return {
      kind: 'route',
      name: name,
      provider: r.provider || 'anthropic',
      label: name.charAt(0).toUpperCase() + name.slice(1),
      match: match.join(', '),
      target: target,
      pinned: pinned,
      // A pin the server is not honouring (its account cannot serve the
      // family right now): routing went elsewhere, and the row must say so
      // rather than let "pinned" read as "this is the pin".
      pinMismatch: !!pinned && pinned !== target,
      // The blocklist answers 400 before selection, so a route whose every
      // glob is blocked has a target no request will reach. A literal glob
      // comparison covers the common case; the server's overlap logic is not
      // shipped to the page.
      blocked: match.length > 0 && match.every(function (g) { return blockedModels.indexOf(g) !== -1; }),
      autocreated: !!r.autocreated,
      eligible: accounts.filter(function (a) { return a.eligible; }).map(function (a) { return a.name; }),
      ineligible: accounts.filter(function (a) { return !a.eligible; }).map(function (a) { return a.name; }),
    };
  });
  if (rows.length) {
    // The server reports one default per provider. A mixed Claude/Codex fleet
    // has two independent cursors, so collapsing these into one global row is
    // the exact ambiguity this table exists to remove. Older servers retain
    // the original single-row fallback.
    var defaults = s.defaultTargets || null;
    var providers = defaults ? Object.keys(defaults).sort(function (a, b) {
      if (a === 'anthropic') return -1;
      if (b === 'anthropic') return 1;
      return a < b ? -1 : a > b ? 1 : 0;
    }) : [];
    if (!providers.length) providers = [rows[0].provider || 'anthropic'];
    providers.forEach(function (provider) {
      var current = (s.currentAccounts && s.currentAccounts[provider]) || s.currentAccount || null;
      var cur = (s.accounts || []).filter(function (a) { return a.name === current; })[0];
      rows.push({
        kind: 'default', name: '',
        label: defaults ? providerLabel(provider) + ' default' : 'Everything else',
        provider: provider, match: '',
        target: defaults ? defaults[provider] : (s.defaultTarget || current), current: current,
        currentUnavailable: (cur && cur.unavailable) || null,
        pinned: null, pinMismatch: false, blocked: false, autocreated: false, eligible: [], ineligible: [],
      });
    });
  }
  return rows;
}

// Consecutive client requests that ended with nothing usable. Claude Code has
// its own retry loop, so two or three in a row are ordinary during a seconds-long
// upstream wobble; five with no success in between is past any blip and past the
// client's own budget. No age floor is needed — unlike a token-based guess, a
// streak of five is true of no healthy session at any age, so a floor would only
// delay a true positive.
export var STARVED_MIN = 5;
// The failure that makes this fire is usually fleet-wide, so every active
// conversation starves at once — and one fan-out is a dozen of them under one
// session's name. Naming all of them would bury the dashboard at the moment it
// matters most; the count carries the scale, three names carry enough to go and
// ask someone.
export var STARVED_LIST_MAX = 3;

/**
 * Whether an account in error was refused by upstream (account-refusal.js),
 * which a re-login alone does not cure: any error code other than the two
 * dead-token ones is a refusal.
 *
 * @param {any} account  one entry of status.accounts
 */
function refusedUpstream(account) {
  var code = account.errorReason && account.errorReason.code;
  return account.unavailable === 'error' && !!code && code !== 'refresh_rejected' && code !== 'credential_rejected';
}

/**
 * What is wrong right now, worst first, or an empty list. Only states that are
 * actionable and not ordinary operation: a spent weekly bucket, a rate-limit
 * back-off and an upstream refusal are rotation and back-off working, and
 * saying so every day would teach the reader to ignore the banner on the day it
 * matters.
 */
export function problems(status) {
  var s = status || {};
  var out = [];

  // Named when proxy.sessionDetail is on; otherwise the aggregate still says
  // that something is starving, which is the half that must not be opt-in.
  // When nothing can serve, every session starves and "it is failing" sends the
  // operator hunting for a broken token. Say which, if the fleet agrees on why.
  var accounts = s.accounts || [];
  var stalled = accounts.filter(function (a) { return a.unavailable === 'quota' || a.unavailable === 'throttled'; });
  var reasons = {};
  stalled.forEach(function (a) { reasons[a.unavailable] = true; });
  var why = accounts.length && stalled.length === accounts.length
    ? ' — every account is ' + (reasons.quota && reasons.throttled ? 'over its quota threshold or in a rate-limit hold'
      : reasons.quota ? 'over its quota threshold' : 'in a rate-limit hold') + '.'
    : ' — it is failing, not idle.';

  var sessions = s.sessions || {};
  var named = (sessions.items ? sessionRows(sessions) : []).filter(function (r) {
    return r.active && r.starved >= STARVED_MIN;
  }).sort(function (a, b) { return b.starved - a.starved; });
  named.slice(0, STARVED_LIST_MAX).forEach(function (r) {
    out.push({
      severity: 'bad', kind: 'starved-session',
      // The session first, since that is the name an operator can go and find,
      // and the conversation after it, because a streak belongs to one agent of
      // a fan-out: without it three lines of one session read as the same line
      // three times. Omitted when the record carries no conversation.
      text: (r.client ? r.client + "'s session " : 'Session ') + r.session.slice(0, 8)
        + (r.conversation ? ', conversation ' + r.conversation + ',' : '')
        + ' has had ' + r.starved + ' requests in a row come back with nothing'
        + (r.project ? ' (' + r.project + ')' : '') + why,
    });
  });
  if (named.length > STARVED_LIST_MAX) {
    out.push({
      severity: 'bad', kind: 'starved-more',
      text: 'and ' + (named.length - STARVED_LIST_MAX) + ' more conversations are getting nothing back.',
    });
  }
  if (!named.length && (sessions.starvedMax || 0) >= STARVED_MIN) {
    out.push({
      severity: 'bad', kind: 'starved-session',
      // A conversation, not a session: the streak is counted per conversation,
      // and a session whose other agents are answering fine is not starving.
      text: 'A conversation has had ' + sessions.starvedMax + ' requests in a row come back with nothing.'
        + ' Turn on proxy.sessionDetail to see which.',
    });
  }

  // Only the two states that do not clear themselves. `entitlement` is a
  // cooldown of at most an hour and `upstream-rejected` is upstream's way of saying a
  // shared bucket is spent — both expire on their own, like `quota` and
  // `throttled`, and none of them wants a person.
  var ATTENTION = { error: 'needs a re-login', disabled: 'is disabled' };
  (s.accounts || []).forEach(function (a) {
    var why = refusedUpstream(a) ? 'was refused by upstream' : ATTENTION[a.unavailable];
    if (why) out.push({ severity: 'warn', kind: 'account', text: 'Account ' + a.name + ' ' + why + '.' });
  });

  // Deliberately no spend line. `usedMinor` is month-to-date overage, so on a
  // fleet that has overage switched on it is non-zero for most of the month —
  // an always-lit banner, which is the thing this is trying not to be. The
  // account card and `teamclaude status` both carry it, with the amount.

  return out;
}

// How a quota window reads, as the colour its bar is drawn in. The cut-offs
// are the ones the card bars always used (70% and 90% used); the rows now show
// the remaining side, so under 30% left is amber and under 10% left is red.
/** @param {number|null|undefined} used */
export function meterTone(used) {
  if (used == null || !isFinite(Number(used))) return 'unknown';
  var u = Number(used);
  if (u >= 0.9) return 'bad';
  if (u >= 0.7) return 'warn';
  return 'ok';
}

// One quota column: its label, the fraction used and left (null when the
// window has not reported), when it resets, its tone, and when it was read.
/** @param {string} label @param {any} utilization @param {any} resetAt @param {any} [seenAt]  epoch ms the reading was taken */
export function quotaMeter(label, utilization, resetAt, seenAt) {
  var known = utilization != null && isFinite(Number(utilization));
  var used = known ? Math.max(0, Math.min(1, Number(utilization))) : null;
  /** @type {{ label: string, used: number|null, left: number|null, resetAt: any, tone: string, seenAt?: number, note?: string }} */
  var m = { label: label, used: used, left: used == null ? null : 1 - used, resetAt: resetAt == null ? null : resetAt, tone: meterTone(used) };
  // When the reading was taken, where the window states it: the bars a
  // failed or rate-limited read leaves on screen say how old they are.
  if (known && typeof seenAt === 'number' && isFinite(seenAt)) m.seenAt = seenAt;
  return m;
}

// An old, spent reading stops hiding an account once its window resets.
/** @param {any} meter @param {number} now */
export function exhaustedMeter(meter, now) {
  return !!meter && meter.left === 0 && (meter.resetAt == null || meter.resetAt > now);
}

// The Fable model the fleet served most recently, as a person names it
// ("Fable 5.1"), for the Fable column's label. Upstream meters the family, not
// the version, so this only names the column: the newest Fable id any account
// lists in usage.recentModels, or plain "Fable" before one has been seen.
/** @param {any[]} accounts */
export function fableLabel(accounts) {
  /** @type {string|null} */
  var best = null;
  var bestAt = -Infinity;
  (accounts || []).forEach(function (a) {
    var seen = (a && a.usage && a.usage.recentModels) || {};
    Object.keys(seen).forEach(function (id) {
      if (id.toLowerCase().indexOf('fable') < 0 || !(seen[id] > bestAt)) return;
      bestAt = seen[id];
      best = id;
    });
  });
  var label = best ? modelLabel(best) : '';
  return /^Fable\b/.test(label) ? label : 'Fable';
}

// Whether a plan's quota is drawn as its windows (5-hour, weekly): a reading
// of either, or the plan's word that it meters one. The server drops a
// reading when its window resets and keeps that word, so an account read
// before both its windows reset still shows them, each saying it reset
// unread, rather than "quota unknown".
/** @param {any} quota */
export function statesWindows(quota) {
  var q = quota || {};
  return q.unified5h != null || q.unified7d != null || q.sessionWindowStated === true || q.weeklyWindowStated === true;
}

// The three quota columns of an account row, in the order the operator reads
// them: the Fable weekly bucket, the five-hour window, then the shared weekly.
// A slot is null where the account has no such window — a Codex account has no
// Fable bucket, a plan that states no session window no five-hour row — so the
// columns line up from one row to the next. Any other model-scoped weekly
// bucket (Sonnet) goes to `extra`, behind the row's Show control. An account
// metered some other way fills from the left: a token budget, or a third-party
// backend's own reading (#530), whose text is all there is to say when no bar
// can be drawn.
/** @param {any} account @param {string} [fable] @param {number} [now] */
export function accountMeters(account, fable, now) {
  var a = account || {};
  var q = a.quota || {};
  var at = now == null ? Date.now() : now;
  /** @type {Array<any>} */
  var slots = [null, null, null];
  /** @type {Array<any>} */
  var extra = [];
  /** @type {string|null} */
  var text = null;
  // Codex and Grok plans have no Fable bucket, and a session row only when a
  // reading states one.
  var otherPlan = a.provider === 'codex' || a.provider === 'grok';
  if (statesWindows(q)) {
    if (!otherPlan) {
      scopedWeeklyRows(q).forEach(function (r) {
        if (r.family === 'fable') slots[0] = quotaMeter('7-day ' + (fable || 'Fable'), r.utilization, r.resetAt, r.seenAt);
        else extra.push(quotaMeter('7-day ' + r.label, r.utilization, r.resetAt, r.seenAt));
      });
    }
    if (otherPlan ? q.unified5h != null : showSessionRow(q)) {
      slots[1] = quotaMeter('5-hour limit', q.unified5h, q.unified5hReset, q.unified5hSeenAt);
      // The server drops a session reading the moment its window resets and
      // waits for the next one, while the plan's word that it meters a
      // session window stays. So no reading on a plan known to have one is a
      // window that reset since it was last read, not one never read.
      if (q.unified5h == null && q.sessionWindowStated === true) slots[1].note = WINDOW_RESET_TEXT;
    }
    if (showWeeklyRow(q)) {
      slots[2] = quotaMeter(q.planPeriod === 'monthly' ? 'Monthly limit' : '7-day limit', q.unified7d, q.unified7dReset, q.unified7dSeenAt);
      // The weekly reading is dropped at its reset the same way.
      if (q.unified7d == null && q.weeklyWindowStated === true) slots[2].note = WINDOW_RESET_TEXT;
    }
    // Show usable session capacity: a fresh session cannot bypass an empty
    // weekly bucket. Keep upstream's reading intact for routing and persistence.
    var weekly = [slots[0], slots[2]].filter(function (m) { return exhaustedMeter(m, at); });
    if (slots[1] && weekly.length) {
      slots[1] = quotaMeter(slots[1].label, 1, null);
      slots[1].note = 'Weekly limit empty';
    }
  } else if (q.tokensLimit != null && q.tokensRemaining != null) {
    slots[0] = quotaMeter('Tokens', 1 - q.tokensRemaining / q.tokensLimit, q.resetsAt);
  } else if (q.backend && (q.backend.text || q.backend.utilization != null)) {
    var bq = backendQuotaRows(q.backend, now);
    bq.rows.slice(0, 3).forEach(function (r, i) { slots[i] = quotaMeter(r.label, r.utilization, r.resetAt); });
    text = bq.text;
  } else {
    // Grok's replies carry no quota headers, so traffic never fills its bars:
    // only the zero-spend usage read does, the row's Refresh quota or the
    // background Quota refresh.
    text = a.provider === 'grok' ? 'quota unknown: Grok states it only when asked (Refresh quota)'
      : 'quota unknown (no traffic observed yet)';
  }
  // An API key's prepaid credit (accounts[].credit): the share spent this
  // cycle, counting down to its renewal. Money, not rate-limit headroom, so it
  // is a column of its own beside Tokens.
  if (a.credit) {
    var credit = quotaMeter('Prepaid credit', a.credit.usedFraction, a.credit.cycleEnd);
    var free = slots.indexOf(null);
    if (free >= 0) slots[free] = credit; else extra.push(credit);
  }
  return { slots: slots, extra: extra, text: text };
}

// Hide only rows with a known empty main window, keeping unknown quota and
// model-specific buckets behind Show from making an account disappear.
/** @param {any} account @param {number} [now] */
export function accountQuotaExhausted(account, now) {
  var at = now == null ? Date.now() : now;
  var meters = accountMeters(account, undefined, at);
  return meters.slots.some(function (m) { return exhaustedMeter(m, at); });
}

// One provider's quota pooled, for its Quota section: how much of one column is
// left across the accounts that report it (five accounts at 80% left read
// "4.0 / 5 left"), a segment per account, and how many of them are spent and
// when the first of those is back. `slot` is an accountMeters column. A
// disabled account is left out, since nothing will spend it; one with no
// reading for the column is counted as unknown, not guessed at.
/** @param {any[]} accounts @param {number} slot @param {string} [fable] @param {number} [now] */
export function poolSummary(accounts, slot, fable, now) {
  var at = now == null ? Date.now() : now;
  /** @type {{ label: string|null, count: number, left: number, segments: Array<any>, unknown: number, spent: number, nextBack: number|null }} */
  var out = { label: null, count: 0, left: 0, segments: [], unknown: 0, spent: 0, nextBack: null };
  (accounts || []).forEach(function (a) {
    if (!a || a.disabled) return;
    var m = accountMeters(a, fable, at).slots[slot];
    if (!m) return;
    // Accounts whose plans run on different periods (a weekly Grok plan
    // beside a monthly one) share no window name, so the card takes a neutral
    // one rather than whichever account happens to come first.
    out.label = out.label == null || out.label === m.label ? m.label : 'Plan allowance';
    if (m.left == null) { out.unknown++; return; }
    out.count++;
    out.left += m.left;
    out.segments.push({ name: a.name, left: m.left, tone: m.tone });
    var r = typeof m.resetAt === 'number' ? m.resetAt : NaN;
    if (exhaustedMeter(m, at)) {
      out.spent++;
      if (isFinite(r) && r > at && (out.nextBack == null || r < out.nextBack)) out.nextBack = r;
    }
  });
  return out;
}

// Which tab an account is listed under: Claude, Codex, or one tab per
// third-party backend host (status.accounts[].backend), so a DeepSeek key does
// not sit among the Claude logins it shares a provider with.
/** @param {any} account */
export function accountGroup(account) {
  var a = account || {};
  if (a.backend) return 'backend:' + a.backend;
  return a.provider === 'codex' || a.provider === 'grok' ? a.provider : 'anthropic';
}

/** @param {string} group */
export function groupLabel(group) {
  if (group === 'anthropic') return 'Claude';
  if (group === 'codex') return 'Codex';
  if (group === 'grok') return 'Grok';
  var host = String(group || '').replace(/^backend:/, '');
  /** @type {Record<string, string>} */
  var known = {
    'api.deepseek.com': 'DeepSeek', 'api.z.ai': 'z.ai', 'open.bigmodel.cn': 'GLM',
    'api.nano-gpt.com': 'NanoGPT', 'api.kimi.com': 'Kimi', 'api.kimi.ai': 'Kimi', 'openrouter.ai': 'OpenRouter', 'api.moonshot.ai': 'Moonshot',
  };
  return Object.prototype.hasOwnProperty.call(known, host) ? known[host] : (host || 'Backend');
}

// The tab bar over the quota page: All, then Claude, Codex and each backend
// in that order, each with how many accounts it holds.
/** @param {any[]} accounts */
export function providerTabs(accounts) {
  var list = accounts || [];
  /** @type {Record<string, number>} */
  var counts = {};
  list.forEach(function (a) { var g = accountGroup(a); counts[g] = (counts[g] || 0) + 1; });
  /** @param {string} g */
  var rank = function (g) { return g === 'anthropic' ? 0 : g === 'codex' ? 1 : g === 'grok' ? 2 : 3; };
  var groups = Object.keys(counts).sort(function (x, y) {
    return rank(x) - rank(y) || (x < y ? -1 : x > y ? 1 : 0);
  });
  return [{ key: 'all', label: 'All', count: list.length }].concat(groups.map(function (g) {
    return { key: g, label: groupLabel(g), count: counts[g] };
  }));
}

/** @param {any} account */
export function servingOnExtraUsage(account) {
  var a = account || {};
  var pastPlan = !a.unavailable || a.unavailable === 'quota' || a.unavailable === 'exhausted' || a.unavailable === 'upstream-rejected';
  return a.onExtraUsage === true && pastPlan;
}

// How long until a reset, the way the rows say it: "40m", "3h 20m", "1 day",
// "2.5 days".
/** @param {number} sec */
export function fmtUntil(sec) {
  var s = Math.max(0, Math.round(sec));
  if (s < 3570) return Math.max(1, Math.round(s / 60)) + 'm';
  var m = Math.round(s / 60);
  if (s < 86400) return Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
  var d = Math.round(s / 8640) / 10;
  return d + (d === 1 ? ' day' : ' days');
}

// Status timestamps arrive in both shapes: epoch milliseconds (account
// quota resets, account usage.lastUsed) and ISO strings (client lastUsed).
// Date.parse() only handles strings, so numbers must pass through as-is —
// feeding it a number silently yields NaN and the field just never renders.
/** @param {any} v */
export function parseTs(v) {
  if (v == null) return NaN;
  if (typeof v === 'number') return v;
  return Date.parse(v);
}

// How long ago, the way the rows say it: "40s ago", "3m ago", "2h ago".
/** @param {any} ts @param {number} [now] */
export function fmtAgo(ts, now) {
  var t = parseTs(ts);
  if (isNaN(t)) return '';
  var s = Math.max(0, Math.round(((now == null ? Date.now() : now) - t) / 1000));
  if (s < 60) return s + 's ago';
  if (s < 3600) return Math.round(s / 60) + 'm ago';
  if (s < 86400) return Math.round(s / 3600) + 'h ago';
  return Math.round(s / 86400) + 'd ago';
}

/**
 * Where one enabled account stands on the Overview: `routing` when it is the
 * account its provider's next request goes to, `serving` when it could take
 * requests, `resting` when it cannot. The serving rule is the Accounts page's:
 * a cordoned account still serves its own conversations, and one past its
 * plan on extra usage serves too. `limited` is true when a spent quota window
 * keeps it resting, and `backAt` (epoch ms, or null when unknown) is when it
 * returns: the 7-day reset when that window is at or above the account's
 * limit (its switch threshold, or its usage cap when lower), the 5-hour reset
 * otherwise, or the end of a cooldown unless a spent window outlasts it.
 *
 * @param {any} account  one entry of status.accounts
 * @param {any} status  the GET /teamclaude/status reply it came from
 * @param {number} [now]
 * @returns {{ state: 'routing'|'serving'|'resting', backAt: number|null, limited: boolean }}
 */
export function accountState(account, status, now) {
  var a = account || {};
  var s = status || {};
  var at = now == null ? Date.now() : now;
  var why = a.unavailable && a.unavailable !== 'cordoned' && !servingOnExtraUsage(a) ? String(a.unavailable) : null;
  if (!why) {
    var targets = s.defaultTargets || s.currentAccounts || null;
    var routing = targets ? targets[a.provider] === a.name : a.name === (s.defaultTarget || s.currentAccount);
    return { state: routing ? 'routing' : 'serving', backAt: null, limited: false };
  }
  /** @param {any} v */
  var future = function (v) {
    var t = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
    return isFinite(t) && t > at ? t : null;
  };
  /** @type {Record<string, string>} */
  var COOLDOWN_UNTIL = {
    throttled: 'rateLimitedUntil', entitlement: 'entitlementDeniedUntil', routing: 'routingFailedUntil',
    billing: 'billingRejectedUntil', credential: 'credentialRejectedUntil',
  };
  var LIMITED = ['quota', 'exhausted', 'upstream-rejected', 'capped', 'advisor-quota', 'advisor-capped'];
  var q = a.quota || {};
  /** @param {string} bucket */
  var spent = function (bucket) { return sharedLimitReached(a, s, bucket); };
  var gate = spent('unified7d') ? 'unified7dReset' : spent('unified5h') ? 'unified5hReset'
    : spent('tokens') || spent('requests') ? 'resetsAt' : null;
  if (LIMITED.indexOf(why) < 0 && !COOLDOWN_UNTIL[why]) return { state: 'resting', backAt: null, limited: false };
  var limited = LIMITED.indexOf(why) >= 0 || gate != null;
  var reset = limited ? future(q[gate || 'unified5hReset']) : 0;
  if (reset == null) return { state: 'resting', backAt: null, limited: true };
  // Status names one reason, but every block still running holds the account:
  // a spent window outlasts a shorter cooldown, and a cooldown a reset.
  var latest = Math.max.apply(null, [reset].concat(Object.keys(COOLDOWN_UNTIL).map(function (k) { return future(a[COOLDOWN_UNTIL[k]]) || 0; })));
  return { state: 'resting', backAt: latest || null, limited: limited };
}

/**
 * The Overview's picture of the fleet, from accountState for every enabled
 * account: the accounts grouped as the Accounts page's tabs are, how many
 * serve, rest on a spent window (`limited`) or rest for another reason
 * (`blocked`), the groups with no account serving, when the next limited
 * account is back, the three resting accounts that return soonest, the
 * serving accounts billed on extra usage, and the 7-day room left averaged
 * over the serving accounts on a weekly plan. Disabled accounts are left out,
 * since nothing routes to them, and only counted.
 *
 * @param {any} status  a GET /teamclaude/status reply
 * @param {number} [now]
 */
export function overviewFleet(status, now) {
  var s = status || {};
  var at = now == null ? Date.now() : now;
  var all = s.accounts || [];
  var enabled = all.filter(function (/** @type {any} */ a) { return a && !a.disabled; });
  /** @type {{ key: string, label: string, tone: string, accounts: { name: string, state: string, backAt: number|null, limited: boolean }[] }[]} */
  var groups = providerTabs(enabled).slice(1).map(function (t) {
    return { key: t.key, label: t.label, tone: providerTone(t.key), accounts: [] };
  });
  var serving = 0;
  var limited = 0;
  var blocked = 0;
  /** @type {{ name: string, backAt: number, limited: boolean }[]} */
  var back = [];
  /** @type {string[]} */
  var billing = [];
  var roomSum = 0;
  var roomCount = 0;
  enabled.forEach(function (/** @type {any} */ a) {
    var st = accountState(a, s, at);
    var group = accountGroup(a);
    groups.filter(function (g) { return g.key === group; })[0].accounts.push({ name: a.name, state: st.state, backAt: st.backAt, limited: st.limited });
    if (st.state !== 'resting') {
      serving++;
      if (servingOnExtraUsage(a)) billing.push(a.name);
      var q = a.quota || {};
      var week = quotaMeter('7-day', q.unified7d, null);
      if (q.planPeriod !== 'monthly' && week.left != null) { roomSum += week.left; roomCount++; }
      return;
    }
    if (st.limited) limited++;
    else blocked++;
    if (st.backAt != null) back.push({ name: a.name, backAt: st.backAt, limited: st.limited });
  });
  back.sort(function (x, y) { return x.backAt - y.backAt; });
  var nextLimited = back.filter(function (b) { return b.limited; })[0];
  return {
    total: enabled.length, disabled: all.length - enabled.length, serving: serving, limited: limited, blocked: blocked,
    groups: groups,
    uncovered: groups.filter(function (g) { return !g.accounts.some(function (x) { return x.state !== 'resting'; }); }).map(function (g) { return g.label; }),
    nextBack: nextLimited ? nextLimited.backAt : null,
    backNext: back.slice(0, 3).map(function (b) { return { name: b.name, backAt: b.backAt }; }),
    billing: billing,
    weekly: roomCount ? { left: roomSum / roomCount, count: roomCount } : null,
  };
}

/**
 * A time on Home, as a clock: "17:10". Local time, 24-hour, like the mockup
 * the page was approved from.
 *
 * @param {number} ms  epoch ms
 */
export function homeClock(ms) {
  var d = new Date(ms);
  /** @param {number} n */
  var two = function (n) { return (n < 10 ? '0' : '') + n; };
  return two(d.getHours()) + ':' + two(d.getMinutes());
}

/**
 * A time on Home, said as briefly as it stays clear: the clock alone today,
 * "Sun 20:00" within the week, and "Sun 21 20:00" further out, where a
 * weekday alone would name two days.
 *
 * @param {number} ms  epoch ms
 * @param {number} now  epoch ms
 */
export function homeWhen(ms, now) {
  var d = new Date(ms);
  var n = new Date(now);
  if (d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()) return homeClock(ms);
  var day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()];
  return day + (Math.abs(ms - now) > 6 * 86400000 ? ' ' + d.getDate() : '') + ' ' + homeClock(ms);
}

/**
 * When something happens, for the headline: "tonight", "tomorrow morning",
 * "Sunday night". An hour before 05:00 belongs to the night before it, the
 * way a person says it. Past a week, the day and clock instead.
 *
 * @param {number} ms  epoch ms, after now
 * @param {number} now  epoch ms
 */
export function homeDayPart(ms, now) {
  var h = new Date(ms).getHours();
  var part = h >= 5 && h < 12 ? 'morning' : h >= 12 && h < 18 ? 'afternoon' : 'night';
  /** @param {number} t */
  var midnight = function (t) { var x = new Date(t); x.setHours(0, 0, 0, 0); return x.getTime(); };
  var day = h < 5 ? midnight(ms) - 1 : ms;
  var days = Math.round((midnight(day) - midnight(now)) / 86400000);
  if (days <= 0) return part === 'night' ? 'tonight' : 'this ' + part;
  if (days === 1) return 'tomorrow ' + part;
  if (days > 6) return 'on ' + homeWhen(ms, now);
  return ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][new Date(day).getDay()] + ' ' + part;
}

/**
 * Whether an enabled account is signed out: upstream refused its login
 * (status `error`), so it serves nothing until someone signs it in again.
 * The fleet forecast leaves these out too (fleet-forecast.js).
 *
 * @param {any} account  one entry of status.accounts
 */
export function homeSignedOut(account) {
  return !!account && !account.disabled && account.status === 'error';
}

/**
 * Home's accounts by provider, in the order the page reads them: Claude,
 * Codex, Grok, then every third-party backend together. Each account carries
 * the one state Home draws: `serving` (it has room now, the route target
 * included), `resting` (accountState's resting, with when it is back if
 * known) or `off` (signed out). Disabled accounts are left out, since
 * nothing routes to them, and empty groups are dropped.
 *
 * @param {any} status  a GET /teamclaude/status reply
 * @param {number} now  epoch ms
 * @returns {{ key: string, tone: string, label: string, accounts: { account: any, state: 'serving'|'resting'|'off', routing: boolean, backAt: number|null }[] }[]}
 */
export function homeGroups(status, now) {
  var s = status || {};
  /** @type {{ key: string, tone: string, label: string, accounts: { account: any, state: 'serving'|'resting'|'off', routing: boolean, backAt: number|null }[] }[]} */
  var groups = [['anthropic', 'claude', 'Claude'], ['codex', 'codex', 'Codex'], ['grok', 'grok', 'Grok'], ['backend', 'backend', 'Backends']].map(function (d) {
    return { key: d[0], tone: d[1], label: d[2], accounts: [] };
  });
  (s.accounts || []).forEach(function (/** @type {any} */ a) {
    if (!a || a.disabled) return;
    var g = accountGroup(a);
    var key = g.indexOf('backend:') === 0 ? 'backend' : g;
    var group = groups.filter(function (x) { return x.key === key; })[0];
    if (homeSignedOut(a)) { group.accounts.push({ account: a, state: 'off', routing: false, backAt: null }); return; }
    var st = accountState(a, s, now);
    group.accounts.push({ account: a, state: st.state === 'resting' ? 'resting' : 'serving', routing: st.state === 'routing', backAt: st.backAt });
  });
  return groups.filter(function (g) { return g.accounts.length > 0; });
}

/**
 * Home's headline: one plain sentence per thing worth saying, worst news
 * first. The Claude forecast when it says the pool runs out, a provider with
 * no account that has room, requests failing (under 80% succeeded), and how
 * many accounts are signed out. Accounts resting on a spent window are
 * ordinary rotation and are not news.
 *
 * @param {any} status  a GET /teamclaude/status reply
 * @param {ReturnType<typeof homeGroups>} groups
 * @param {number|null} rate  the share of recent requests that succeeded, null with none
 * @param {number} now  epoch ms
 */
export function homeHeadline(status, groups, rate, now) {
  var s = status || {};
  var all = s.accounts || [];
  if (!groups.length) return all.length ? 'Every account is disabled.' : 'No accounts yet.';
  /** @type {string[]} */
  var out = [];
  var f = s.fleetForecast;
  var outNow = !!f && typeof f.allOutAt === 'number' && f.allOutAt <= now;
  if (f && typeof f.allOutAt === 'number') out.push(outNow ? 'Claude is out of room.' : 'Claude may run out of room ' + homeDayPart(f.allOutAt, now) + '.');
  var empty = groups.filter(function (g) {
    return !(outNow && g.key === 'anthropic') && !g.accounts.some(function (x) { return x.state === 'serving'; });
  }).map(function (g) { return g.label; });
  if (empty.length) {
    out.push((empty.length === 1 ? empty[0] + ' has' : empty.slice(0, -1).join(', ') + ' and ' + empty[empty.length - 1] + ' have') + ' no account with room.');
  }
  if (rate != null && rate < 0.8) out.push('Requests are failing.');
  var gone = all.filter(homeSignedOut).length;
  if (gone) out.push(gone === 1 ? 'One account is signed out.' : gone + ' accounts are signed out.');
  return out.length ? out.join(' ') : 'Nothing needs you right now.';
}

/**
 * The one thing that needs the owner, with what to do about it, or null.
 * A signed-out account comes first, Claude before the rest since it also
 * leaves the forecast; its action is a sign-in where the page may start one
 * (`signIn`, needsSignIn's provider). Otherwise the first entry of problems()
 * and a way to the Problems tab.
 *
 * @param {any} status  a GET /teamclaude/status reply
 * @param {boolean} canSignIn  whether this caller may start a sign-in
 * @returns {{ title: string, text: string, signIn: string|null, account?: string, who: string|null, action: string, href: string } | null}
 */
export function homeAlert(status, canSignIn) {
  var s = status || {};
  var gone = (s.accounts || []).filter(homeSignedOut);
  var claudeFirst = gone.filter(function (/** @type {any} */ a) { return accountGroup(a) === 'anthropic'; })
    .concat(gone.filter(function (/** @type {any} */ a) { return accountGroup(a) !== 'anthropic'; }));
  var a = claudeFirst[0];
  if (a) {
    var week = quotaMeter('7-day', (a.quota || {}).unified7d, null);
    /** @type {string[]} */
    var text = [];
    if (week.left != null) text.push('It had ' + Math.round(week.left * 100) + '% of its week left.');
    if (accountGroup(a) === 'anthropic' && a.type === 'oauth') text.push('The forecast leaves it out until you sign it in again.');
    var more = claudeFirst.length - 1;
    if (more) text.push(more === 1 ? '1 more account is signed out.' : more + ' more accounts are signed out.');
    var who = a.email || a.name;
    return { title: who + ' is signed out.', text: text.join(' '), signIn: canSignIn ? needsSignIn(a) : null, account: a.name, who: who, action: 'Sign in again', href: '#accounts' };
  }
  var p = problems(s)[0];
  return p ? { title: p.text, text: '', signIn: null, who: null, action: 'See problems', href: '#problems' } : null;
}

/**
 * Home's "Will I run out?" card, from the Claude rotation forecast. The
 * forecast covers the 5-hour and weekly limits of the signed-in Claude
 * subscription accounts and nothing else, so the card says so. With no
 * forecast it gives the reason fleetForecastState names. Under it, one row
 * per provider: how many accounts have room, and one seat per account.
 *
 * @param {any} status  a GET /teamclaude/status reply
 * @param {ReturnType<typeof homeGroups>} groups
 * @param {number} now  epoch ms
 */
export function homeRunout(status, groups, now) {
  var s = status || {};
  var f = s.fleetForecast;
  var reason = f && typeof f.allOutAt === 'number' ? 'forecast' : (s.fleetForecastState || {}).reason;
  var verdict = 'No forecast';
  var tone = '';
  var why = 'No signed-in Claude plan to forecast.';
  if (reason === 'forecast') {
    var out = f.allOutAt > now;
    verdict = 'Claude, ' + (out ? homeWhen(f.allOutAt, now) : 'out now');
    tone = out ? 'warn' : 'bad';
    why = typeof f.firstBackAt === 'number' && f.firstBackAt > now ? 'First account expected back ' + homeWhen(f.firstBackAt, now) + '.' : '';
  } else if (reason === 'clear') {
    verdict = 'Not in 14 days';
    why = 'Claude is not forecast to run out of room in the next 14 days.';
  } else if (reason === 'learning' || reason === 'thin') {
    verdict = 'No forecast yet';
    why = reason === 'learning' ? 'The forecast needs 48 hours of readings.' : 'The readings are too far apart to forecast from yet.';
  }
  var rows = groups.map(function (g, i) {
    var room = g.accounts.filter(function (x) { return x.state === 'serving'; }).length;
    return {
      tone: g.tone,
      text: g.label + ', ' + room + ' of ' + g.accounts.length + (i === 0 ? ' serving' : ''),
      seats: g.accounts.map(function (x) { return x.state; }),
    };
  });
  return { label: 'Claude rotation forecast, 5-hour and weekly limits only', verdict: verdict, tone: tone, why: why, rows: rows };
}

/**
 * A share as Home prints it: one decimal, "99.4%".
 *
 * @param {number} rate  0 to 1
 */
export function homePct(rate) {
  return (Math.round(rate * 1000) / 10).toFixed(1) + '%';
}

/**
 * Home's "Is anything broken?" card: how many problems the Problems tab
 * lists, the signed-out accounts by name, and how the requests in the
 * traffic window went.
 *
 * @param {any} status  a GET /teamclaude/status reply
 * @param {{ ok: number, failed: number, rate: number|null }} traffic  trafficScale's totals
 * @param {string} span  the traffic window, as "3 h 20 m"
 */
export function homeBroken(status, traffic, span) {
  var s = status || {};
  var n = problems(s).length;
  var gone = (s.accounts || []).filter(homeSignedOut).map(function (/** @type {any} */ a) { return String(a.name); });
  var first = problems(s)[0];
  var lead = gone.length === 1 ? gone[0] + ' is signed out.' : gone.length ? gone.length + ' accounts are signed out.' : first ? first.text : 'No account needs you.';
  /** @type {string[][]} */
  var rows = [];
  if (traffic.rate != null) {
    rows.push(['Succeeded, last ' + span, homePct(traffic.rate)]);
    rows.push(['Failed requests', traffic.failed.toLocaleString('en-US') + ' of ' + (traffic.ok + traffic.failed).toLocaleString('en-US')]);
  }
  if (gone.length) rows.push(['Signed out', gone.join(', ')]);
  return {
    verdict: n ? n + (n === 1 ? ' problem' : ' problems') : 'No problems',
    tone: n ? 'bad' : '',
    why: lead,
    more: traffic.rate == null ? 'No requests in the last ' + span + '.' : homePct(traffic.rate) + ' of recent requests succeeded.',
    rows: rows,
    link: gone.length ? { text: 'Fix it in Accounts', href: '#accounts' } : { text: 'See problems', href: '#problems' },
  };
}

/**
 * Home's "What's using it?" card: the client key that sent the most requests
 * in the last 24 hours, the next one, the total sent with a key, and how many
 * sessions are open.
 *
 * @param {any} status  a GET /teamclaude/status reply
 */
export function homeUsage(status) {
  var s = status || {};
  var clients = s.clients || {};
  var open = Number((s.sessions || {}).active) || 0;
  var openText = open === 1 ? '1 session open' : open + ' sessions open';
  var keys = Object.keys(clients).map(function (name) { return { name: name, requests: usageFor(clients[name], '24h').requests }; })
    .filter(function (r) { return r.requests > 0; })
    .sort(function (a, b) { return b.requests - a.requests || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0); });
  /** @param {number} n */
  var reqs = function (n) { return n.toLocaleString('en-US') + (n === 1 ? ' request' : ' requests'); };
  if (!keys.length) return { verdict: openText, why: 'No client key has sent a request in the last 24 h.', rows: [], total: null };
  var total = keys.reduce(function (t, r) { return t + r.requests; }, 0);
  return {
    verdict: keys[0].name,
    why: 'Top client key by requests, last 24 h. ' + openText + '.',
    rows: keys.slice(0, 2).map(function (r) { return [r.name + ', 24 h', reqs(r.requests)]; }),
    total: ['Total with a client key, 24 h', reqs(total)],
  };
}

/**
 * Dollars as Home prints them: "$5.20", "$1,204.00".
 *
 * @param {number} v
 */
export function homeMoney(v) {
  var n = Number(v) || 0;
  return (n < 0 ? '-$' : '$') + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/**
 * Home's "What's it costing?" card. OpenRouter spend over the last 7 full UTC
 * days leads when the page holds an OpenRouter reading; Home does not read
 * openrouter.ai itself, so that is once the OpenRouter tab has. Under it: the
 * OpenRouter balance, each backend's balance, Claude extra usage this month
 * (summed over the accounts whose billing reading states it), and the
 * estimated API value of the last 7 days from the usage history. With no
 * OpenRouter reading, the first of the others that is known leads instead.
 *
 * @param {any} status  a GET /teamclaude/status reply
 * @param {any} openRouter  a GET /teamclaude/openrouter reply the page holds, or null
 * @param {any} insights  a GET /teamclaude/insights?range=7d reply, or null
 * @param {number} now  epoch ms
 */
export function homeCost(status, openRouter, insights, now) {
  var s = status || {};
  /** @type {{ label: string, value: string, est?: boolean }[]} */
  var rows = [];
  /** @type {string[]} */
  var notes = [];
  var label = '';
  var verdict = '';
  var or = openRouter && openRouter.configured ? openRouter : null;
  var days = or && or.activity && Array.isArray(or.activity.days) ? or.activity.days : null;
  if (days) {
    var today = new Date(now).toISOString().slice(0, 10);
    var full = days.filter(function (/** @type {any} */ d) { return typeof d.date === 'string' && d.date < today; })
      .sort(function (/** @type {any} */ a, /** @type {any} */ b) { return a.date < b.date ? -1 : 1; }).slice(-7);
    label = 'OpenRouter spend, last 7 full UTC days';
    verdict = homeMoney(full.reduce(function (/** @type {number} */ t, /** @type {any} */ d) { return t + (Number(d.cost) || 0); }, 0));
  }
  if (or && or.credits && typeof or.credits.remaining === 'number') rows.push({ label: 'OpenRouter balance', value: homeMoney(or.credits.remaining) });
  (s.accounts || []).forEach(function (/** @type {any} */ a) {
    var b = a && !a.disabled && a.backend ? (a.quota || {}).backend : null;
    if (!b || typeof b.text !== 'string') return;
    var m = b.label === 'Balance' ? [b.text, b.text] : /balance (\S+)$/.exec(b.text);
    if (!m) return;
    var name = groupLabel(accountGroup(a));
    rows.push({ label: name + ' balance', value: m[1] });
    notes.push(name + ' bills separately and its spend is not shown.');
  });
  /** @type {any} */
  var spend = null;
  var used = 0;
  (s.accounts || []).forEach(function (/** @type {any} */ a) {
    var sp = a && accountGroup(a) === 'anthropic' ? (a.quota || {}).spend : null;
    if (!sp || typeof sp.usedMinor !== 'number' || (spend && sp.currency !== spend.currency)) return;
    spend = spend || sp;
    used += sp.usedMinor;
  });
  var extra = '';
  if (spend) {
    var exp = Number.isInteger(spend.exponent) && spend.exponent >= 0 && spend.exponent <= 6 ? spend.exponent : 2;
    var sym = spend.currency == null || spend.currency === 'USD' ? '$' : spend.currency + ' ';
    extra = sym + (used / Math.pow(10, exp)).toLocaleString('en-US', { minimumFractionDigits: exp, maximumFractionDigits: exp });
    notes.unshift(used ? 'Claude extra usage this month: ' + extra + '.' : 'No Claude extra usage this month.');
  }
  var cost = insights && insights.cost && typeof insights.cost.total === 'number' ? '≈ ' + homeMoney(insights.cost.total) : '';
  if (!verdict && extra) { label = 'Claude extra usage, this month'; verdict = extra; extra = ''; }
  if (extra) rows.push({ label: 'Claude extra, month', value: extra });
  if (!verdict && cost) { label = 'Estimated API value, 7 days'; verdict = cost; cost = ''; }
  if (cost) rows.push({ label: 'Estimated API value, 7 days', value: cost, est: true });
  if (!openRouter) notes.push('OpenRouter spend shows here once the OpenRouter tab has read it.');
  return { label: label, verdict: verdict || '—', why: notes.join(' '), rows: rows };
}

/**
 * What one account's row in the week ahead says, from what is known now:
 * a serving account has room until a reset nobody has forecast, a resting
 * one is out until it is back, a signed-out one needs its owner. `spans`
 * are [from, state] pairs, each state holding until the next; `resets`
 * the window resets inside the account's reading.
 *
 * @param {{ account: any, state: string, routing: boolean, backAt: number|null }} entry  one of homeGroups()'s accounts
 * @param {number} now  epoch ms
 */
export function homeAccountRow(entry, now) {
  var a = entry.account || {};
  var q = a.quota || {};
  var meters = accountMeters(a, undefined, now);
  /** @type {Record<string, string>} */
  var SHORT = { '5-hour limit': '5 h', 'Monthly limit': 'month', Session: '5 h', Weekly: 'week', Monthly: 'month', Tokens: 'tokens' };
  // The 7-day label is matched by pattern: the page keeps that label string
  // in accountMeters alone, so the weekly row follows one rule.
  /** @param {string} label */
  var short = function (label) { return /^7-day limit$/.test(label) ? 'week' : SHORT[label]; };
  var ordered = [meters.slots[2], meters.slots[1], meters.slots[0]].filter(function (m) { return m && m.left != null && short(m.label); });
  /** @param {any} v */
  var future = function (v) { var t = parseTs(v); return isFinite(t) && t > now ? t : null; };
  /** @type {number[]} */
  var resets = [];
  ordered.forEach(function (/** @type {any} */ m) {
    var t = future(m.resetAt);
    if (t == null) return;
    var at = t;
    if (!resets.some(function (r) { return Math.abs(r - at) < 60000; })) resets.push(at);
  });
  var week = ordered.filter(function (/** @type {any} */ m) { return short(m.label) === 'week' || short(m.label) === 'month'; })[0];
  var weekReset = week ? future(week.resetAt) : null;
  var weekWord = week && short(week.label) === 'month' ? 'Month' : 'Week';
  var five = future(q.unified5hReset);
  var plan = ordered.map(function (/** @type {any} */ m) { return short(m.label) + ' ' + Math.round(m.left * 100) + '% left'; });
  if (meters.text) plan.push(meters.text);
  if (!plan.length && a.type === 'apikey') plan.push('API key');
  /** @type {{ name: string, plan: string, spans: [number, string][], resets: number[], nowDot: boolean, note: string, tone: string, short: string, later: string }} */
  var row = { name: String(a.email || a.name || ''), plan: plan.join(' · '), spans: [[now, 'nofc']], resets: resets, nowDot: false, note: '', tone: '', short: '', later: '' };
  if (entry.state === 'off') {
    row.spans = [[now, 'off']];
    row.resets = [];
    row.plan = week && week.left != null ? 'had ' + Math.round(week.left * 100) + '% of ' + weekWord.toLowerCase() + ' left' : row.plan;
    row.note = 'Signed out. Sign in to use it.';
    row.tone = 'bad';
    row.short = 'Signed out';
    return row;
  }
  if (entry.state === 'resting') {
    var back = entry.backAt;
    if (back == null) {
      row.note = 'Not serving right now. No reset is known.';
      row.tone = 'warn';
      row.short = 'Not serving';
      return row;
    }
    row.spans = [[now, 'rest'], [back, 'nofc']];
    if (resets.indexOf(back) < 0) resets.push(back);
    var when = homeWhen(back, now);
    var onWeek = weekReset != null && Math.abs(weekReset - back) < 60000;
    var onFive = five != null && Math.abs(five - back) < 60000;
    row.note = onWeek ? 'Resting at its ' + weekWord.toLowerCase() + 'ly limit until ' + when + '.'
      : onFive ? 'At its 5-hour limit. Back at ' + when + '.' + (weekReset != null ? ' ' + weekWord + ' resets ' + homeWhen(weekReset, now) + '.' : '')
        : 'Paused until ' + when + '.';
    row.tone = 'warn';
    row.short = 'Back ' + when;
    row.later = 'Back ' + when;
    return row;
  }
  row.nowDot = true;
  var low = ordered.filter(function (/** @type {any} */ m) { return m.left < 0.3; })[0];
  var resetText = weekReset != null ? weekWord + ' resets ' + homeWhen(weekReset, now)
    : five != null ? '5-hour window resets ' + homeWhen(five, now)
      : resets.length ? 'Window resets ' + homeWhen(resets[0], now) : '';
  row.note = (low ? 'Low: ' + Math.round(low.left * 100) + '% left.' : entry.routing ? 'Serving now.' : 'Has room now.') + (resetText ? ' ' + resetText + '.' : '');
  row.tone = low ? 'warn' : '';
  row.short = entry.routing ? 'Serving' : week ? Math.round(week.left * 100) + '% left' : 'Has room';
  row.later = resetText;
  return row;
}

/**
 * The Claude pool's row in the week ahead, drawn from fleetForecast: room
 * until the forecast run-out, then the gap until the first account is back,
 * to scale, then time nobody has forecast. With no forecast, the reason.
 *
 * @param {any} status  a GET /teamclaude/status reply
 * @param {number} now  epoch ms
 */
export function homePoolRow(status, now) {
  var s = status || {};
  var f = s.fleetForecast;
  var st = s.fleetForecastState || {};
  var reason = f && typeof f.allOutAt === 'number' ? 'forecast' : st.reason;
  var cover = typeof st.eligible === 'number' && st.eligible > 0 ? ' · covers ' + st.covered + ' of ' + st.eligible + ' signed-in accounts' : '';
  /** @type {{ name: string, plan: string, spans: [number, string][], resets: number[], nowDot: boolean, note: string, tone: string, short: string, later: string, pool: boolean }} */
  var row = { name: 'Claude pool', plan: '5-hour and weekly forecast' + cover, spans: [[now, 'nofc']], resets: [], nowDot: false, note: '', tone: '', short: '', later: '', pool: true };
  if (reason === 'forecast') {
    var out = f.allOutAt > now;
    var back = typeof f.firstBackAt === 'number' && f.firstBackAt > Math.max(now, f.allOutAt) ? f.firstBackAt : null;
    row.spans = out ? [[now, 'serve'], [f.allOutAt, 'gap']] : [[now, 'gap']];
    if (back != null) row.spans.push([back, 'nofc']);
    var backText = back != null ? 'First account expected back ' + homeWhen(back, now) + '.' : '';
    var when = homeWhen(f.allOutAt, now);
    row.note = (out ? 'Rotation may run out of room about ' + when + ', ' + (f.boundBy === '5h' ? 'on 5-hour limits' : 'mostly on weekly limits') + '.' : 'Rotation is out of room now.') + (backText ? ' ' + backText : '');
    row.tone = out ? 'warn' : 'bad';
    row.short = out ? 'Has room' : 'Out of room';
    row.later = (out ? 'May run out of room ' + when + '.' : '') + (backText ? (out ? ' ' : '') + backText : '');
  } else if (reason === 'clear') {
    row.spans = [[now, 'serve']];
    row.note = 'Not forecast to run out of room in 14 days.';
    row.short = 'Not in 14 days';
  } else if (reason === 'learning' || reason === 'thin') {
    row.note = reason === 'learning' ? 'No forecast yet. It needs 48 hours of readings.' : 'No forecast yet. The readings are too far apart.';
    row.short = 'No forecast yet';
  } else {
    row.note = 'Nothing to forecast: no signed-in Claude plan.';
    row.short = 'No forecast';
  }
  return row;
}

/**
 * The newest account events for Home's list, newest first: everything the
 * event log holds but the per-request usage lines, which the requests chart
 * already counts.
 *
 * @param {any[]} events  the event log, oldest first
 * @param {number} n
 */
export function homeEvents(events, n) {
  return (events || []).filter(function (e) { return e && e.kind !== 'usage'; }).slice(-n).reverse();
}

/**
 * The Overview chart's scale: each bucket's counts, the totals and the share
 * that succeeded (`rate`, null with none), a y axis of whole-number ticks from
 * 0 to `top`, and the busiest bucket (`peak`, -1 when every bucket is empty,
 * which is when `empty` is true).
 *
 * @param {any[]|null|undefined} buckets  status.traffic.buckets
 * @returns {{ bars: { at: number, ok: number, failed: number, total: number }[], ok: number, failed: number, rate: number|null, top: number, ticks: number[], peak: number, empty: boolean }}
 */
export function trafficScale(buckets) {
  var bars = (buckets || []).map(function (/** @type {any} */ b) {
    var ok = Math.max(0, Number(b.ok) || 0);
    var failed = Math.max(0, Number(b.failed) || 0);
    return { at: Number(b.at) || 0, ok: ok, failed: failed, total: ok + failed };
  });
  var max = 0;
  var peak = -1;
  var ok = 0;
  var failed = 0;
  bars.forEach(function (b, i) {
    ok += b.ok;
    failed += b.failed;
    if (b.total > max) { max = b.total; peak = i; }
  });
  var GRIDLINES = 4;
  var step = Math.max(1, Math.ceil(niceCeil(max / GRIDLINES)));
  var top = step * Math.max(1, Math.ceil(max / step));
  /** @type {number[]} */
  var ticks = [];
  for (var v = 0; v <= top; v += step) ticks.push(v);
  return { bars: bars, ok: ok, failed: failed, rate: ok + failed > 0 ? ok / (ok + failed) : null, top: top, ticks: ticks, peak: peak, empty: max === 0 };
}

/**
 * One account's last `n` requests from the event log, oldest first, with the
 * slots it has not filled yet (null) at the start, and the share of all its
 * logged requests that succeeded (null with none), out of `count` logged, `ok`
 * of them succeeded. A request fails as request-traffic.js counts it: no
 * status, or 400 and up.
 *
 * @param {any[]} events  the event log, oldest first
 * @param {string} name  the account
 * @param {number} n
 * @param {string|null} [provider]  the account's provider, so a Claude and a
 *   Codex account with one name keep apart
 * @returns {{ slots: Array<'ok'|'failed'|null>, rate: number|null, count: number, ok: number }}
 */
export function requestStrip(events, name, n, provider) {
  /** @type {Array<'ok'|'failed'>} */
  var mine = [];
  var label = displayText(name);
  (events || []).forEach(function (/** @type {any} */ e) {
    if (e.kind !== 'usage' || (e.account !== name && e.account !== label)) return;
    if (provider && e.provider && e.provider !== provider) return;
    mine.push(typeof e.status === 'number' && e.status > 0 && e.status < 400 ? 'ok' : 'failed');
  });
  var ok = mine.filter(function (x) { return x === 'ok'; }).length;
  var last = mine.slice(Math.max(0, mine.length - n));
  /** @type {Array<'ok'|'failed'|null>} */
  var slots = [];
  for (var i = last.length; i < n; i++) slots.push(null);
  return { slots: slots.concat(last), rate: mine.length ? ok / mine.length : null, count: mine.length, ok: ok };
}

/** @param {any} account */
export function accountStatusText(account) {
  var a = account || {};
  if (a.disabled) return 'disabled';
  /** @type {Record<string, string>} */
  var text = UNAVAILABLE_TEXT;
  if (a.unavailable) return text[a.unavailable] || a.unavailable;
  return a.status || 'unknown';
}

export var ACCOUNT_STATES = [
  { key: 'all', label: 'All' }, { key: 'enabled', label: 'Enabled' },
  { key: 'disabled', label: 'Disabled' }, { key: 'problem', label: 'Problem' },
];

/** @param {any} account @param {string} state  an ACCOUNT_STATES key */
function accountInState(account, state) {
  if (state === 'enabled') return !account.disabled;
  if (state === 'disabled') return !!account.disabled;
  if (state === 'problem') return !account.disabled && !servingOnExtraUsage(account) && !!account.unavailable && account.unavailable !== 'cordoned';
  return true;
}

/**
 * What the Accounts page shows for its filters. A tab's count is what it would
 * show under the status filter and search, a status's count what it would show
 * under the tab and search. A tab or status the fleet no longer offers falls
 * back to All. `empty` names the sign-in providers with no account at all,
 * listed only while nothing is filtered, so the page still says where a
 * sign-in will land. The search matches the name, the provider and the status
 * text, ignoring case.
 *
 * @param {any[]} accounts  status.accounts
 * @param {{ tab?: string, state?: string, query?: string }} filters
 * @returns {{ tab: string, state: string, tabs: { key: string, label: string, count: number }[], states: { key: string, label: string, count: number }[], shown: any[], empty: string[] }}
 */
export function accountFilter(accounts, filters) {
  var list = accounts || [];
  var f = filters || {};
  var query = String(f.query || '').trim().toLowerCase();
  var found = list.filter(function (a) {
    var group = accountGroup(a);
    return !query || [a.name, groupLabel(group), a.provider || '', accountStatusText(a)].join('\n').toLowerCase().indexOf(query) >= 0;
  });
  /** @param {any} a @param {string} tab */
  var inTab = function (a, tab) { return tab === 'all' || accountGroup(a) === tab; };
  var askedState = ACCOUNT_STATES.some(function (st) { return st.key === f.state; }) ? String(f.state) : 'all';
  var tabs = providerTabs(list).map(function (t) {
    return { key: t.key, label: t.label, count: found.filter(function (a) { return inTab(a, t.key) && accountInState(a, askedState); }).length };
  });
  var tab = tabs.some(function (t) { return t.key === f.tab; }) ? String(f.tab) : 'all';
  var states = ACCOUNT_STATES.map(function (st) {
    return { key: st.key, label: st.label, count: found.filter(function (a) { return inTab(a, tab) && accountInState(a, st.key); }).length };
  });
  var filtered = tab !== 'all' || askedState !== 'all' || !!query;
  var order = tabs.map(function (t) { return t.key; });
  return {
    tab: tab, state: askedState, tabs: tabs, states: states,
    shown: found.filter(function (a) { return inTab(a, tab) && accountInState(a, askedState); })
      .sort(function (x, y) { return order.indexOf(accountGroup(x)) - order.indexOf(accountGroup(y)); }),
    empty: filtered ? [] : ['anthropic', 'codex', 'grok'].filter(function (g) { return !list.some(function (a) { return accountGroup(a) === g; }); }),
  };
}

/**
 * One card on the Accounts page, less its controls and request strip: the
 * provider badge, a line with the account's type and plan, its state badges,
 * why it cannot serve, and its quota bars. The bars are the five-hour and
 * weekly windows; an account metered another way (a token budget, a backend's
 * own reading, prepaid credit) shows whichever it has, and `text` says what
 * there is to say when no bar can be drawn.
 *
 * @param {any} account  one entry of status.accounts
 * @param {boolean} current  whether it holds its provider's cursor
 * @param {number} [now]
 * @returns {{ tone: string, provider: string, sub: string, badges: { cls: string, text: string, title: string|null }[], why: string|null, meters: any[], text: string|null }}
 */
export function accountCard(account, current, now) {
  var a = account || {};
  var group = accountGroup(a);
  /** @type {{ cls: string, text: string, title: string|null }[]} */
  var badges = [];
  if (current) badges.push({ cls: 'current', text: 'current', title: null });
  if (a.disabled) badges.push({ cls: 'disabled', text: 'disabled', title: null });
  if (a.cordoned === true || a.unavailable === 'cordoned') badges.push({ cls: 'cordoned', text: 'cordoned', title: UNAVAILABLE_TEXT.cordoned });
  if (!a.disabled && servingOnExtraUsage(a)) badges.push({ cls: 'extra-usage billing', text: 'extra usage', title: 'Serving on extra usage, which is billed' });
  var blocked = accountInState(a, 'problem');
  if (blocked) badges.push({ cls: 'error', text: 'blocked', title: null });
  var m = accountMeters(a, undefined, now);
  // A plan's slots are fixed (0 Fable or credit, 1 five-hour, 2 weekly), so
  // the card leads with its two windows. Token, backend and credit readings
  // are packed from slot 0, so every one is kept in order.
  var q = a.quota || {};
  var order = statesWindows(q) ? [1, 2, 0] : [0, 1, 2];
  var bars = order.map(function (i) { return m.slots[i]; }).filter(Boolean);
  return {
    tone: providerTone(group), provider: groupLabel(group),
    sub: [a.type, a.plan].filter(Boolean).join(' \u00b7 '),
    badges: badges, why: blocked ? accountStatusText(a) : null,
    meters: bars, text: m.text,
  };
}

// Whether an account holds its provider's cursor: the account the next
// request of that provider goes to. A status that carries no per-provider map
// is an older server's, which has the one cursor.
/** @param {any} account @param {any} status */
export function isCurrentAccount(account, status) {
  var a = account || {};
  var s = status || {};
  return s.currentAccounts ? s.currentAccounts[a.provider] === a.name : a.name === s.currentAccount;
}

/**
 * @typedef {{ cls: string, text: string, title: string|null }} QuotaChip
 * @typedef {'switch'|'refresh'|'reset'} QuotaAction
 * @typedef {{ kind: 'in'|'back'|'note'|'none', at: number|null, text: string|null }} QuotaReset
 * @typedef {{ label: string, ownLabel: string|null, left: number|null, tone: string, exhausted: boolean, reset: QuotaReset, seenAt: number|null }} QuotaCell
 * @typedef {{ key: string, name: string, label: string, signIn: { text: string, hint: string|null }|null, account: any, current: boolean, exhausted: boolean, backAt: number|null, backLabel: string|null, chips: QuotaChip[], quiet: QuotaChip[], sub: { tone: string, text: string, lead: string }, cells: Array<QuotaCell|null>, extra: QuotaCell[], text: string|null, facts: Array<[string, string, string]>, use: { req: number, tok: number, last: any }, actions: QuotaAction[], drawerActions: QuotaAction[], refreshing: boolean, refreshButton: { disabled: boolean, text: string, title: string|null }, probeNote: { kind: string, text: string, retryAt: number, rateLimited: boolean }|null, resetsLeft: number|null, resetsExpiry: number|null }} QuotaRow
 * @typedef {{ key: string|number, dir: 'ascending'|'descending' }} QuotaSort
 */

/**
 * One accountMeters meter as a cell of the Quota table: what is left, the tone
 * its bar is drawn in, and what sits under the bar. That is the meter's own
 * note when it has one ("Weekly limit empty"), else when the window resets
 * ("in 41m") or, for a spent one, when it is back. `ownLabel` is set where the
 * meter's label is not its column's, so a column that pools different plans
 * still says which window each cell is.
 *
 * @param {any} meter
 * @param {string|null} columnLabel
 * @param {number} now
 * @returns {QuotaCell}
 */
export function quotaCell(meter, columnLabel, now) {
  var spent = exhaustedMeter(meter, now);
  var at = typeof meter.resetAt === 'number' && isFinite(meter.resetAt) && meter.resetAt > now ? meter.resetAt : null;
  /** @type {QuotaReset} */
  var reset = meter.note ? { kind: 'note', at: null, text: String(meter.note) }
    : at != null ? { kind: spent ? 'back' : 'in', at: at, text: null }
    : { kind: 'none', at: null, text: null };
  return {
    label: meter.label, ownLabel: columnLabel != null && meter.label !== columnLabel ? meter.label : null,
    left: meter.left, tone: meter.tone, exhausted: spent, reset: reset,
    seenAt: typeof meter.seenAt === 'number' ? meter.seenAt : null,
  };
}

/**
 * Shorten the displayed email without changing the account key or log masking.
 * @param {any} account  one entry of status.accounts
 * @returns {string}
 */
export function quotaLabel(account) {
  var a = account || {};
  /** @param {any} v */
  var local = function (v) {
    var m = typeof v === 'string' ? /^([^\s@]+)@[^\s@]+$/u.exec(v) : null;
    return m ? m[1] : null;
  };
  var who = local(a.email) || local(a.name);
  return who == null ? String(a.name) : Array.from(who).slice(0, 4).join('') + '\u2026';
}

/**
 * File-backed logins need instructions for the tool that owns the credentials.
 * @param {any} account  one entry of status.accounts
 * @returns {{ text: string, hint: string|null }|null}
 */
export function quotaSignIn(account) {
  var a = account || {};
  if (a.disabled || a.backend || refusedUpstream(a)) return null;
  var hint = fileSignInHint(a);
  if (!needsSignIn(a) && !hint) return null;
  return { text: 'Signed out \u00b7 Sign in again', hint: hint };
}

/**
 * One account's row of the Quota ledger, everything the page decides about it:
 * its chips and quiet details, the one line under its name, a cell per column
 * of its section, the facts its drawer lists, and which controls it carries on
 * the row and in the drawer. The page only draws what this says.
 *
 * `ctx.columns` is the section's accountMeters slots in column order, and
 * `ctx.labels` their labels (the cell names its own window where they differ).
 * `ctx.probe` is the account's row of status.probe.accounts.
 *
 * @param {any} account  one entry of status.accounts
 * @param {{ status?: any, fable?: string, now?: number, probe?: any, caller?: any, columns?: number[], labels?: Array<string|null> }} [ctx]
 * @returns {QuotaRow}
 */
export function quotaRow(account, ctx) {
  var a = account || {};
  var c = ctx || {};
  var at = c.now == null ? Date.now() : c.now;
  var status = c.status || {};
  var meters = accountMeters(a, c.fable, at);
  var columns = c.columns || [0, 1, 2];
  var labels = c.labels || [];
  var current = isCurrentAccount(a, status);
  var exhausted = accountQuotaExhausted(a, at);
  var cells = columns.map(function (slot, i) {
    var m = meters.slots[slot];
    return m ? quotaCell(m, labels[i] == null ? null : labels[i], at) : null;
  });
  var noReading = cells.every(function (x) { return x == null; });

  // A window that is spent holds the account until it resets; the latest of
  // them is when the account is back. A spent window with no reset on record
  // still makes the account exhausted, with no time to give.
  var spentSlots = meters.slots.filter(function (m) { return exhaustedMeter(m, at); });
  /** @type {any} */
  var latest = null;
  spentSlots.forEach(function (m) {
    if (typeof m.resetAt === 'number' && isFinite(m.resetAt) && m.resetAt > at && (!latest || m.resetAt > latest.resetAt)) latest = m;
  });

  // The loud badges, and the ones that are only detail. The first three are
  // provider, type and priority: the section names the provider and the
  // Accounts page carries the other two. "active" is the state every healthy
  // row would wear. A Codex row says its resets beside the button that spends
  // them, so its reset-credit badge would say it twice.
  /** @type {Record<string, boolean>} */
  var loud = { current: true, disabled: true, error: true, exhausted: true, throttled: true, cordoned: true, 'extra-usage billing': true };
  var resetsLeft = codexResetsLeft(a, at);
  /** @type {QuotaChip[]} */
  var chips = [];
  /** @type {QuotaChip[]} */
  var quiet = [];
  accountBadges(a, status.currentAccount, status.currentAccounts || null, at, status.switchThreshold, status.switchThresholds).slice(3).forEach(function (b) {
    if (b.cls === 'active' || (resetsLeft != null && b.cls === 'meta resets')) return;
    var chip = { cls: b.cls, text: b.text, title: b.cls === 'cordoned' ? UNAVAILABLE_TEXT.cordoned : null };
    (loud[b.cls] ? chips : quiet).push(chip);
  });
  if (a.drainRank) chips.push({ cls: 'drain', text: a.drainRank === 1 ? 'draining' : '#' + a.drainRank + ' in queue', title: null });

  var blocked = a.unavailable && a.unavailable !== 'cordoned' ? String(a.unavailable) : null;
  /** @type {Record<string, string>} */
  var unavailableText = UNAVAILABLE_TEXT;
  var blockedText = blocked ? unavailableText[blocked] || blocked : null;
  var denial = a.entitlementDenial;
  var denialText = denial ? (denial.detail || 'OAuth entitlement denied') + ' · first ' + fmtAgo(denial.since, at) : null;
  // An account out of quota is usually also marked unavailable for it, which
  // says nothing the spent window does not say better, and when it is back.
  /** @type {Record<string, boolean>} */
  var quotaGate = { quota: true, exhausted: true, 'upstream-rejected': true, capped: true };
  var models = recentModelLabels(a.usage, at).join(', ');
  var plan = a.plan ? String(a.plan) : '';
  // With no reset on record, name the window that is really spent: a five-hour
  // meter forced to zero by an empty weekly one carries a note, and is not it.
  var named = latest || spentSlots.filter(function (m) { return !m.note; })[0] || spentSlots[0];
  var spentLabel = named ? named.label : '';
  /** @type {{ tone: string, text: string, lead: string }} */
  var sub = blocked && !(exhausted && quotaGate[blocked]) ? { tone: 'bad', text: 'blocked: ' + blockedText, lead: 'blocked: ' + blockedText }
    : denialText ? { tone: 'bad', text: 'denied: ' + denialText, lead: 'denied: ' + denialText }
    : exhausted ? { tone: '', text: spentLabel + ' spent', lead: spentLabel + ' spent' }
    : { tone: '', text: [plan, models].filter(Boolean).join(' · '), lead: plan };

  var q = a.quota || {};
  var outside = outsideSpendText(q.outsideSpend, status.outsideSpendHidePercent, q.planPeriod);
  var forecast = forecastText(q.forecast, at, q.planPeriod);
  var credit = a.credit ? creditText(a.credit, at) : null;
  var recent = Number.isFinite(a.sessions) ? a.sessions : 0;
  var known = Number.isFinite(a.knownSessions) ? a.knownSessions : 0;
  /** @type {Record<string, string>} */
  var quietLabel = { 'meta resets': 'Reset credits', 'meta threshold': 'Switch threshold', 'meta routing': 'Routing', 'extra-usage': 'Extra usage' };
  /** @type {Array<[string, string, string]>} */
  var facts = [];
  if (blockedText) facts.push(['Blocked', blockedText, 'bad']);
  if (denialText) facts.push(['Denied', denialText, 'bad']);
  // The line under the name gives the plan only while nothing louder needs it.
  if (plan) facts.push(['Plan', plan, '']);
  if (meters.text) facts.push(['Reading', meters.text, '']);
  if (credit) facts.push(['Credit', credit, '']);
  if (outside) facts.push(['Outside use', outside, '']);
  if (forecast) facts.push(['Forecast', forecast, 'warn']);
  if (recent || known) facts.push(['Conversations', recent + ' recent · ' + Math.max(known, recent) + ' known', '']);
  if (models) facts.push(['Recent models', models, '']);
  quiet.forEach(function (b) { if (quietLabel[b.cls]) facts.push([quietLabel[b.cls], b.text, '']); });

  // Controls. A spent account cannot take a conversation, so Switch goes to
  // its drawer; Refresh quota earns a place on the row only where the row has
  // nothing else to say, no reading at all, and Reset usage is what a spent
  // Codex account is there for.
  /** @type {QuotaAction[]} */
  var actions = [];
  /** @type {QuotaAction[]} */
  var drawerActions = [];
  if (canRefreshQuota(a, c.probe)) (noReading ? actions : drawerActions).push('refresh');
  if (!current && !a.disabled) (exhausted ? drawerActions : actions).push('switch');
  if (canRedeemReset(a, c.caller, at)) actions.push('reset');

  var u = a.usage || {};
  return {
    key: cardNoteKey(a), name: String(a.name), label: quotaLabel(a), signIn: quotaSignIn(a), account: a, current: current, exhausted: exhausted,
    backAt: latest ? latest.resetAt : null, backLabel: latest ? latest.label : null,
    chips: chips, quiet: quiet, sub: sub, cells: cells,
    extra: meters.extra.map(function (m) { return quotaCell(m, null, at); }),
    text: meters.text, facts: facts,
    use: { req: u.totalRequests || 0, tok: accountTokens(u), last: u.lastUsed == null ? null : u.lastUsed },
    actions: actions, drawerActions: drawerActions,
    refreshing: !!c.probe && c.probe.status === 'running',
    refreshButton: refreshQuotaButtonState(c.probe, at),
    probeNote: quotaProbeNote(a, c.probe, at),
    resetsLeft: resetsLeft, resetsExpiry: codexResetExpiry(a, at),
  };
}

/**
 * What a click on a column head does to the page's one sort: the first click
 * puts the column's best first (the most left; names from A), the second turns
 * it round, the third puts the config order back.
 *
 * @param {QuotaSort|null} sort
 * @param {string|number} key  'name', 'use', or an accountMeters slot
 * @returns {QuotaSort|null}
 */
export function nextQuotaSort(sort, key) {
  /** @type {'ascending'|'descending'} */
  var first = key === 'name' ? 'ascending' : 'descending';
  if (!sort || sort.key !== key) return { key: key, dir: first };
  return sort.dir === first ? { key: key, dir: first === 'ascending' ? 'descending' : 'ascending' } : null;
}

/**
 * One provider's section of the Quota page: the columns its accounts share, a
 * pool per column, the rows to draw and the exhausted ones folded away. A
 * column exists when any member reports that window, so a Codex section has no
 * Fable column and a section of token budgets has one column of its own.
 *
 * `entries` pairs each account with its row of status.probe.accounts. A
 * section of up to three accounts shows its exhausted rows; a bigger one folds
 * them, until `ctx.showExhausted[group]` says what the operator chose.
 *
 * @param {string} group  accountGroup()
 * @param {Array<{ account: any, probe?: any }>} entries  the group's accounts, in config order
 * @param {{ status?: any, fable?: string, now?: number, caller?: any, sort?: QuotaSort|null, showExhausted?: Record<string, boolean> }} [ctx]
 */
export function quotaSection(group, entries, ctx) {
  var c = ctx || {};
  var at = c.now == null ? Date.now() : c.now;
  var status = c.status || {};
  var list = entries || [];
  var members = list.map(function (e) { return e.account; });
  var read = members.map(function (a) { return accountMeters(a, c.fable, at); });
  // The slots mean one thing for a plan that states windows (0 Fable, 1
  // five-hour, 2 weekly) and another for a token budget or a backend, whose
  // readings are packed from slot 0; the order is accountCard's.
  var windowed = members.some(function (a) { return statesWindows(a && a.quota); });
  var order = windowed ? [1, 2, 0] : [0, 1, 2];
  var built = order.filter(function (slot) { return read.some(function (r) { return r.slots[slot]; }); }).map(function (slot) {
    var pool = poolSummary(members, slot, c.fable, at);
    var first = read.map(function (r) { return r.slots[slot]; }).filter(Boolean)[0];
    var label = pool.label || (first ? first.label : '');
    pool.label = label;
    return { column: { slot: slot, label: label }, pool: pool };
  });
  var columns = built.map(function (b) { return b.column; });
  var slots = columns.map(function (col) { return col.slot; });
  var labels = columns.map(function (col) { return col.label; });

  var rows = list.map(function (e) {
    return quotaRow(e.account, { status: status, fable: c.fable, now: at, probe: e.probe, caller: c.caller, columns: slots, labels: labels });
  });
  var sort = c.sort || null;
  var col = sort && typeof sort.key === 'number' ? slots.indexOf(sort.key) : -1;
  var live = rows.filter(function (r) { return !r.exhausted; });
  if (sort && (sort.key === 'name' || sort.key === 'use' || col >= 0)) {
    var key = sort.key;
    var sign = sort.dir === 'ascending' ? 1 : -1;
    /** @type {(r: QuotaRow) => string|number|null} */
    var value = function (r) {
      if (key === 'name') return r.name.toLowerCase();
      if (key === 'use') return r.use.tok;
      var cell = r.cells[col];
      return cell ? cell.left : null;
    };
    // A row with no reading goes last whichever way the column runs.
    live = live.map(function (r, i) { return { r: r, i: i }; }).sort(function (x, y) {
      var vx = value(x.r);
      var vy = value(y.r);
      if (vx == null || vy == null) return vx == null && vy == null ? x.i - y.i : vx == null ? 1 : -1;
      var d = typeof vx === 'string' ? vx.localeCompare(String(vy)) : Number(vx) - Number(vy);
      return d ? d * sign : x.i - y.i;
    }).map(function (p) { return p.r; });
  }
  var spent = rows.filter(function (r) { return r.exhausted; }).map(function (r, i) { return { r: r, i: i }; }).sort(function (x, y) {
    var bx = x.r.backAt;
    var by = y.r.backAt;
    if (bx == null || by == null) return bx == null && by == null ? x.i - y.i : bx == null ? 1 : -1;
    return bx - by || x.i - y.i;
  }).map(function (p) { return p.r; });
  var backs = spent.map(function (r) { return r.backAt; }).filter(function (t) { return t != null; });
  var chosen = c.showExhausted && typeof c.showExhausted[group] === 'boolean' ? c.showExhausted[group] : null;

  var serving = members.filter(function (a) { return !a.disabled && accountState(a, status, at).state !== 'resting'; }).length;
  var parts = [members.length + (members.length === 1 ? ' account' : ' accounts'), serving + ' serving'];
  var holder = members.filter(function (a) { return isCurrentAccount(a, status); })[0];
  if (holder) parts.push('current ' + holder.name);
  var resets = codexResetsSummary(members, at);
  if (resets) parts.push('resets left: ' + resets.left + ' across ' + resets.accounts + (resets.accounts === 1 ? ' account' : ' accounts'));
  // Drain mode's queue, when the server reports one: the account being spent
  // first and when it resets, so "why this account" reads off the section.
  var queue = status.drainQueue && status.drainQueue[group === 'codex' || group === 'grok' ? group : 'anthropic'];
  var draining = queue && queue.length ? members.filter(function (a) { return a.name === queue[0]; })[0] : null;
  if (draining) {
    var weekly = accountMeters(draining, c.fable, at).slots[2];
    var weeklyAt = weekly && typeof weekly.resetAt === 'number' && weekly.resetAt > at ? weekly.resetAt : null;
    parts.push('draining ' + draining.name + (weeklyAt != null ? ' · resets in ' + fmtUntil((weeklyAt - at) / 1000) : ''));
  }

  return {
    group: group, label: groupLabel(group), tone: providerTone(group), count: members.length,
    columns: columns, head: parts.join(' · '), pools: built.map(function (b) { return b.pool; }),
    rows: live,
    exhausted: {
      rows: spent, count: spent.length,
      nextBackAt: backs.length ? backs[0] : null, lastBackAt: backs.length ? backs[backs.length - 1] : null,
      shown: chosen != null ? chosen : members.length > 3 ? false : true,
    },
    // "Confirm reset" and "Refresh quota" are the two labels too long for the narrow column.
    wideActions: rows.some(function (r) { return r.resetsLeft != null || r.actions.indexOf('reset') >= 0 || r.actions.indexOf('refresh') >= 0; }),
  };
}

// The Logs page's filter chips: one per event kind the proxy records
// (event-log.js EVENT_KINDS), under the names the page shows them by.
export var LOG_KINDS = [
  { key: 'all', label: 'All' }, { key: 'usage', label: 'Usage' }, { key: 'signin', label: 'Sign-in' },
  { key: 'auth', label: 'Auth' }, { key: 'rotation', label: 'Rotation' }, { key: 'control', label: 'Changes' },
  { key: 'credits', label: 'Resets' },
];

// Fold one GET /teamclaude/logs reply into what the page holds: the log's
// generation and its entries, oldest first, at most `cap`. A reply from another
// generation means the server restarted with a fresh log. What is held
// describes a process that is gone, and the reply only carries what is newer
// than an id from that process, so the new log's first entries are missing:
// the state empties and `refetch` says to ask again from the start. A server
// that names no generation is read the old way, a lastId behind the newest
// entry held being the same restart.
/** @param {{ generation: string|null, events: any[] }|null} held @param {any} page @param {number} cap */
export function mergeLogEvents(held, page, cap) {
  var h = held || { generation: null, events: [] };
  var have = h.events || [];
  var p = page || {};
  /** @type {any[]} */
  var incoming = Array.isArray(p.events) ? p.events : [];
  var gen = typeof p.generation === 'string' && p.generation ? p.generation : null;
  var newest = have.length ? have[have.length - 1].id : 0;
  if (gen ? (h.generation != null && gen !== h.generation) : (typeof p.lastId === 'number' && p.lastId < newest)) {
    return { generation: gen, events: [], refetch: true };
  }
  var merged = have.concat(incoming.filter(function (e) { return e && typeof e.id === 'number' && e.id > newest; }));
  var max = cap > 0 ? cap : merged.length;
  return { generation: gen || h.generation, events: merged.length > max ? merged.slice(merged.length - max) : merged, refetch: false };
}

/** @param {any[]} events @param {{ kind?: string, provider?: string, account?: string, query?: string, errors?: boolean }} filters */
export function filterLogEvents(events, filters) {
  var f = filters || {};
  return (events || []).filter(function (e) {
    if (f.kind && f.kind !== 'all' && e.kind !== f.kind) return false;
    if (f.provider && e.provider !== f.provider) return false;
    if (f.account && e.account !== f.account) return false;
    if (f.errors && !logEventFailed(e)) return false;
    return logSearchMatch(e, f.query || '');
  });
}

/** @param {any} event */
export function logEventFailed(event) {
  var e = event || {};
  var endedUnanswered = typeof e.status !== 'number';
  if (e.kind === 'usage') return endedUnanswered || e.status >= 400;
  var lostSignInAccountOrPool = ['signin_failed', 'signin_timeout', 'credential_rejected', 'signed_out', 'exhausted', 'hold'];
  return lostSignInAccountOrPool.indexOf(e.type) >= 0;
}

/** @param {any} status @returns {{ text: string, tone: string }} */
export function logStatusChip(status) {
  if (typeof status !== 'number') return { text: 'none', tone: 'bad' };
  return { text: String(status), tone: status >= 500 ? 'bad' : status >= 400 ? 'warn' : status >= 200 && status < 300 ? 'ok' : '' };
}

/** @param {any} event @param {string} query */
export function logSearchMatch(event, query) {
  var e = event || {};
  var words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  var text = [e.message, e.account, e.model, e.model ? modelLabel(e.model) : null, e.client, e.agent, e.reason, e.status]
    .filter(function (v) { return v != null; }).join('\n').toLowerCase();
  return words.every(function (w) { return text.indexOf(w) >= 0; });
}

/** @param {string} iso */
export function logTime(iso) {
  var d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  /** @param {number} n */
  var two = function (n) { return (n < 10 ? '0' : '') + n; };
  return d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate()) + ' ' + two(d.getHours()) + ':' + two(d.getMinutes()) + ':' + two(d.getSeconds());
}

/** @param {any} event */
export function logRow(event) {
  var e = event || {};
  /** @param {number} n */
  var tok = function (n) { return n >= 1e6 ? (n / 1e6).toFixed(1) + 'm' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n); };
  var kind = LOG_KINDS.filter(function (k) { return k.key === e.kind; })[0];
  var usage = e.kind === 'usage';
  return {
    when: logTime(e.at),
    kind: kind ? kind.label : String(e.kind || ''),
    provider: e.provider ? providerLabel(e.provider) : '',
    status: usage ? (logEventFailed(e) ? { text: logStatusChip(e.status).text, tone: 'bad' } : logStatusChip(e.status)) : null,
    ms: e.ms == null ? '' : e.ms >= 1000 ? (e.ms / 1000).toFixed(1) + 's' : e.ms + 'ms',
    account: e.account || '',
    model: e.model ? modelLabel(e.model) : '',
    client: logEventClient(e),
    tokens: e.inputTokens == null && e.outputTokens == null ? '' : tok(e.inputTokens || 0) + ' / ' + tok(e.outputTokens || 0),
    message: e.message || '',
    reason: usage ? '' : e.reason || '',
    prompt: e.prompt || '',
    failed: logEventFailed(e),
    tone: logEventTone(e),
    tint: usage ? '' : logEventTone(e),
  };
}

// The Client column of a log row: the client key that sent a request and the
// program it named itself as (`claude-cli/2.1.3`). Empty for any other event.
/** @param {any} event */
export function logEventClient(event) {
  var e = event || {};
  return [e.client, e.agent].filter(Boolean).join(' · ');
}

// How loudly a log row is drawn: red for what lost an account or a request,
// amber for what will clear on its own or is about to be lost (a reset credit
// expiring), green for a sign-in that worked or a reset credit granted.
/** @param {any} event */
export function logEventTone(event) {
  var e = event || {};
  if (['signin_failed', 'signed_out', 'credential_rejected', 'exhausted'].indexOf(e.type) >= 0) return 'bad';
  if (['rate_limited', 'signin_timeout', 'hold', 'credit_expiring'].indexOf(e.type) >= 0) return 'warn';
  if (e.type === 'signin_succeeded' || e.type === 'credit_granted') return 'ok';
  if (typeof e.status === 'number') return e.status >= 500 ? 'bad' : e.status >= 400 ? 'warn' : '';
  return '';
}

/** @param {{ paused: boolean, waiting: number, error: string|null, readAt: string }} state @returns {{ tone: string, text: string }} */
export function logReading(state) {
  return {
    tone: state.error ? 'err' : state.paused ? 'paused' : 'live',
    text: [
      state.paused ? 'Reading paused' : 'Reading live',
      state.paused && state.waiting ? state.waiting + ' new waiting' : '',
      state.error ? 'cannot read the log: ' + state.error : '',
      state.readAt ? 'Last successful update: ' + state.readAt : 'Not read yet',
    ].filter(Boolean).join(' · '),
  };
}

/** @param {number} loaded @param {number} drawn @param {number} matched */
export function logCountText(loaded, drawn, matched) {
  return loaded + ' events loaded, ' + drawn + ' shown' + (matched > drawn ? ' (the newest of ' + matched + ' that match)' : '');
}

// The usage views the page offers, derived from the windows the tracker
// actually keeps rather than listed again here: a window added or renamed in
// client-usage.js must not leave a button behind that reads zero for everyone.
// `total` is first because it is the lifetime counter the status payload has
// always carried, and the view the page opens on.
export const USAGE_VIEWS = [{ key: 'total', label: 'Total' }].concat(
  Object.keys(USAGE_WINDOWS).map(key => ({ key, label: 'Last ' + key })));

// Which counters one usage row shows. Every usage table reads the selected
// window through this, rather than each renderer reaching into `windows`
// itself — the Clients table and the per-dimension tables carry the same shape
// and must not drift into answering the same question differently.
/** @param {any} entry @param {string} [view] */
export function usageFor(entry, view) {
  var e = entry || {};
  var src = !view || view === 'total' ? e : ((e.windows || {})[view] || {});
  return {
    requests: src.requests || 0,
    connections: src.connections || 0,
    inputTokens: src.inputTokens || 0,
    outputTokens: src.outputTokens || 0,
  };
}

// ---- Insights page ---------------------------------------------------------
//
// The page draws GET /teamclaude/insights (usage-history.js). It is built
// around the two numbers a person reads it for, the estimated API cost and
// the tokens: two headlines that pick which one every chart draws, the pace
// it is on, then that number per day, by calendar day, by month and by where
// it went. What follows is its arithmetic: number formats, axis tops, the
// series each "split by" choice stacks, the legend's statistics, the
// headlines, the projection, the calendar and the ranked list. The drawing
// itself is in the page script, which only turns these numbers into SVG.

// Token counts as the page prints them: 4.48B, 340M, 12.3k. Three significant
// figures at most, since the axis and the tiles are read at a glance and the
// table view carries the exact number.
/** @param {unknown} n */
export function fmtTokens(n) {
  var v = Number(n) || 0;
  var a = Math.abs(v);
  if (a >= 1e12) return (v / 1e12).toFixed(2) + 'T';
  if (a >= 1e9) return (v / 1e9).toFixed(a >= 1e11 ? 0 : a >= 1e10 ? 1 : 2) + 'B';
  if (a >= 1e6) return (v / 1e6).toFixed(a >= 1e8 ? 0 : a >= 1e7 ? 1 : 2) + 'M';
  if (a >= 1e3) return (v / 1e3).toFixed(a >= 1e5 ? 0 : 1) + 'k';
  return String(Math.round(v));
}

// A dollar figure as the page prints it: $1,234 from a thousand up, cents
// below that, and "<$0.01" for a cost that rounds to nothing but is not zero.
/** @param {unknown} n */
export function fmtUsd(n) {
  var v = Number(n) || 0;
  if (v <= 0) return '$0';
  if (v < 0.01) return '<$0.01';
  if (v >= 1000) return '$' + Math.round(v).toLocaleString('en-US');
  return '$' + v.toFixed(2);
}

// A dollar figure for an axis or over a bar, where room is short: $0.50,
// $25, $12.50, $433, $1.2k. Cents stay under $100 unless the figure is
// whole: an axis of $6.25 steps rounded to $13 and $19 would misread.
/** @param {unknown} n */
export function fmtUsdShort(n) {
  var v = Number(n) || 0;
  if (v <= 0) return '$0';
  if (v >= 1000) return '$' + fmtTokens(v);
  if (v >= 100) return '$' + Math.round(v);
  if (Math.abs(v - Math.round(v)) < 0.005) return '$' + Math.round(v);
  return fmtUsd(v);
}

// The top of a value axis: the first 1, 2, 2.5 or 5 times a power of ten at or
// above `v`, so the four gridlines under it land on round numbers.
/** @param {number} v */
export function niceCeil(v) {
  if (!(v > 0)) return 1;
  var p = Math.pow(10, Math.floor(Math.log10(v)));
  var f = v / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
}

// The range as a phrase: "last 30 days", "all time".
/** @param {string} range */
export function insightsRangeText(range) {
  if (range === '24h') return 'last 24 hours';
  if (range === 'all') return 'all time';
  var n = parseInt(range, 10);
  return n > 0 ? 'last ' + n + ' days' : String(range);
}

// A headline against the period before it, as the hero prints it: a pill
// ("▲ 12%") and the words after it ("vs the previous 30 days"). Null when
// there is nothing to compare with: no earlier period on record, or one that
// spent nothing (a percentage of zero is not a number anyone can read). The
// arrow carries the direction and is not coloured, since more usage is not
// good or bad in itself.
/**
 * @param {number} cur
 * @param {number|null|undefined} prev
 * @param {string} range
 */
export function insightsChange(cur, prev, range) {
  if (prev == null || !(prev > 0)) return null;
  var pct = Math.round((cur / prev - 1) * 100);
  var span = range === '24h' ? '24 hours' : parseInt(range, 10) + ' days';
  return { pill: (pct > 0 ? '▲ ' : pct < 0 ? '▼ ' : '') + Math.abs(pct) + '%', vs: 'vs the previous ' + span };
}

// A day bucket ("2026-10-29") or an hour bucket (epoch ms) as an axis label,
// and in the longer form the tooltip and table use.
/**
 * @param {string|number} bucket
 * @param {string} unit
 * @param {boolean} long
 * @param {boolean} [withYear]  add the year to the long form, for a range that spans two (spansYears)
 */
export function insightsBucketLabel(bucket, unit, long, withYear) {
  if (unit === 'hour') {
    var h = new Date(Number(bucket));
    // The hour's own minutes, not ':00': buckets are epoch hours, which start
    // at :30 or :45 local time in a zone with a fractional offset (India, Nepal).
    var hh = String(h.getHours()).padStart(2, '0') + ':' + String(h.getMinutes()).padStart(2, '0');
    return long ? h.toLocaleDateString([], withYear ? { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' } : { weekday: 'short', month: 'short', day: 'numeric' }) + ' ' + hh : hh;
  }
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(bucket));
  if (!m) return String(bucket);
  var d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return d.toLocaleDateString([], long ? (withYear ? { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' } : { weekday: 'short', month: 'short', day: 'numeric' }) : { month: 'short', day: 'numeric' });
}

// Whether a reply's buckets fall in more than one calendar year, so that a
// tooltip or table naming a day says which year: on All, Nov 16 can be there
// twice. The axis keeps its short labels; the hover and the Table carry it.
/** @param {any} data  a GET /teamclaude/insights reply */
export function spansYears(data) {
  var b = (data && data.buckets) || [];
  if (b.length < 2) return false;
  /** @param {string|number} x */
  var year = function (x) { return typeof x === 'number' ? new Date(x).getFullYear() : String(x).slice(0, 4); };
  return String(year(b[0])) !== String(year(b[b.length - 1]));
}

// What tells one account row of an insights reply from another. Imported usage
// is a row of its own even beside an account someone named "(imported)".
/** @param {any} a  a row of its `accounts` */
export function accountKey(a) {
  return (a.imported ? 'imported:' : '') + a.provider + '/' + a.account;
}

// What the page calls such a row. The name an import carries looks like an
// account's and someone may have one by it, so it is never shown.
/** @param {any} a  one of an insights reply's `accounts` */
export function accountLabel(a) {
  return a.imported ? 'Imported from T3 Code' : a.account;
}

// The series the timeline stacks for one "split by" choice, bottom first, each
// with its colour as a CSS variable so the theme decides the shade.
//
// Colour follows the thing, never its rank, so a range change cannot repaint
// a series. Providers use their own colours (all third-party backends share
// one, and are one series). A history row's `provider` is the account's group
// (accountGroup): `anthropic`, `codex` or `backend:<host>`. Accounts take the chart palette by their place in
// the config (`accounts` is status.accounts, which keeps config order), so an
// account keeps its colour whatever the range; past the palette's eight, and
// for an account no longer configured, they are summed into one grey "Other".
//
// `metric` picks what is stacked: tokens (the default), requests or estimated
// cost. Only a provider or account split can stack the last two, since token
// types have no requests of their own and machines send only their tokens per
// bucket. Those, and a reply from a proxy too old to send the per-bucket
// arrays, give no series, and the page draws one total instead.
/**
 * @param {any} data  a GET /teamclaude/insights reply
 * @param {string} split  'provider' | 'account' | 'kind' | 'instance'
 * @param {any[]} accounts  status.accounts
 * @param {string} [metric]  'tokens' | 'requests' | 'cost'
 * @returns {{ key: string, label: string, color: string, values: number[], total: number }[]}
 */
export function insightsSeries(data, split, accounts, metric) {
  var n = (data && data.buckets ? data.buckets.length : 0);
  var m = metric || 'tokens';
  var pick = function (/** @type {any} */ row) { return m === 'requests' ? row.requestValues : m === 'cost' ? row.costValues : row.values; };
  var tot = function (/** @type {any} */ row) { return (m === 'requests' ? row.requests : m === 'cost' ? row.cost : row.tokens) || 0; };
  if (data && m !== 'tokens') {
    if (split === 'kind' || split === 'instance' || data.splitDetail === false) return [];
    var rows = split === 'account' ? data.accounts : data.providers;
    if ((rows || []).some(function (/** @type {any} */ r) { return !Array.isArray(pick(r)); })) return [];
  }
  var zeros = function () { /** @type {number[]} */ var a = []; for (var i = 0; i < n; i++) a.push(0); return a; };
  var sum = function (/** @type {number[]} */ vals) { return vals.reduce(function (x, y) { return x + y; }, 0); };
  /** @type {{ key: string, label: string, color: string, values: number[], total: number }[]} */
  var out = [];
  if (!data) return out;
  if (split === 'kind') {
    [['cacheRead', 'Cache read'], ['cacheWrite', 'Cache write'], ['input', 'Input'], ['output', 'Output']].forEach(function (k) {
      var vals = (data.kinds && data.kinds[k[0]]) || zeros();
      out.push({ key: k[0], label: k[1], color: 'var(--ik-' + k[0] + ')', values: vals, total: sum(vals) });
    });
    return out;
  }
  if (split === 'instance') {
    // This machine first, then the linked ones in config order, which is the
    // order the reply lists them in, so a machine keeps its colour.
    (data.instances || []).forEach(function (/** @type {any} */ m, /** @type {number} */ i) {
      if (m.state !== 'ok') return;
      out.push({ key: 'instance/' + m.name, label: m.name, color: i < 8 ? 'var(--is' + (i + 1) + ')' : 'var(--dim)', values: (m.values || zeros()).slice(), total: m.tokens || 0 });
    });
    return out;
  }
  if (split === 'account') {
    var known = (accounts || []).map(function (a) { return accountGroup(a) + '/' + a.name; });
    // Every machine at once: the accounts only a linked machine has come
    // after this one's, by name, so they too keep a colour across ranges.
    if (data.scope === 'all') {
      (data.accounts || []).filter(function (/** @type {any} */ a) { return !a.imported; }).map(accountKey)
        .filter(function (/** @type {string} */ k) { return known.indexOf(k) < 0; })
        .sort()
        .forEach(function (/** @type {string} */ k) { known.push(k); });
    }
    /** @type {Record<number, { key: string, label: string, color: string, values: number[], total: number }>} */
    var bySlot = {};
    /** @type {{ key: string, label: string, color: string, values: number[], total: number }|null} */
    var other = null;
    // Imported usage belongs to no account, so it is one series beside them,
    // whatever the provider, and takes none of their colours.
    /** @type {{ key: string, label: string, color: string, values: number[], total: number }|null} */
    var brought = null;
    (data.accounts || []).forEach(function (/** @type {any} */ a) {
      var slot = known.indexOf(accountKey(a));
      if (a.imported) {
        if (!brought) brought = { key: 'imported', label: accountLabel(a), color: 'var(--is-imported)', values: zeros(), total: 0 };
        for (var j = 0; j < n; j++) brought.values[j] += pick(a)[j] || 0;
        brought.total += tot(a);
      } else if (slot >= 0 && slot < 8) {
        bySlot[slot] = { key: accountKey(a), label: a.account, color: 'var(--is' + (slot + 1) + ')', values: pick(a).slice(), total: tot(a) };
      } else {
        if (!other) other = { key: 'other', label: 'Other', color: 'var(--dim)', values: zeros(), total: 0 };
        for (var i = 0; i < n; i++) other.values[i] += pick(a)[i] || 0;
        other.total += tot(a);
      }
    });
    Object.keys(bySlot).map(Number).sort(function (x, y) { return x - y; }).forEach(function (s) { out.push(bySlot[s]); });
    if (other) out.push(other);
    if (brought) out.push(brought);
    return out;
  }
  /** @type {Record<string, { key: string, label: string, color: string, values: number[], total: number, members: number }>} */
  var tones = {};
  (data.providers || []).forEach(function (/** @type {any} */ p) {
    var tone = providerTone(p.provider);
    if (!tones[tone]) {
      tones[tone] = { key: tone, label: groupLabel(p.provider), color: 'var(--ip-' + tone + ')', values: zeros(), total: 0, members: 0 };
    }
    var t = tones[tone];
    t.members++;
    if (tone === 'backend' && t.members > 1) t.label = 'Backends';
    for (var i = 0; i < n; i++) t.values[i] += pick(p)[i] || 0;
    t.total += tot(p);
  });
  ['claude', 'codex', 'grok', 'backend'].forEach(function (tone) {
    if (!tones[tone]) return;
    var t = tones[tone];
    out.push({ key: t.key, label: t.label, color: t.color, values: t.values, total: t.total });
  });
  return out;
}

// Where each series sits in the stack at each bucket: `[bottom, top]`.
/**
 * @param {{ values: number[] }[]} series
 * @param {number} n
 */
export function stackSeries(series, n) {
  /** @type {number[][][]} */
  var cols = [];
  for (var i = 0; i < n; i++) {
    var acc = 0;
    /** @type {number[][]} */
    var col = [];
    for (var s = 0; s < series.length; s++) {
      var v = series[s].values[i] || 0;
      col.push([acc, acc + v]);
      acc += v;
    }
    cols.push(col);
  }
  return cols;
}

// What a series' legend row says: its total, its average bucket, its busiest
// bucket and its latest. The latest is the bucket still filling (this hour,
// today), which is why the page heads that column "Now".
//
// The average is of full buckets: from `from`, the first bucket recording
// covers (recordedFrom), so a 30-day range on a history three days old
// averages three days, not thirty; and without the bucket still filling,
// which would pull it down. That matches the chart's line only while the line
// is the flat average of those buckets; a 7-day average is another figure.
// With no full bucket yet it is the one there is.
/** @param {number[]|null|undefined} values @param {number} [from] */
export function seriesStats(values, from) {
  var v = values || [];
  var start = Math.min(Math.max(0, from || 0), v.length);
  var total = 0;
  var max = 0;
  var full = 0;
  for (var i = 0; i < v.length; i++) {
    var x = Number(v[i]) || 0;
    total += x;
    if (x > max) max = x;
    if (i >= start && i < v.length - 1) full += x;
  }
  var n = v.length - 1 - start;
  var last = v.length ? Number(v[v.length - 1]) || 0 : 0;
  return { total: total, avg: n > 0 ? full / n : start < v.length ? last : 0, max: max, last: last };
}

// The first bucket of a reply that recording covers: the one holding
// `since`. Buckets before it were not idle, they were not recorded. Never
// later than the first bucket that holds any usage: a machine in another time
// zone, on a version that does not say its first day, can put usage on a day
// this clock calls the day before, and an average that left that day out of
// its count but not its total would read above the peak.
/** @param {any} data  a GET /teamclaude/insights reply */
export function recordedFrom(data) {
  var d = data || {};
  var b = d.buckets || [];
  var k = d.kinds || {};
  var first = b.length;
  for (var j = 0; j < b.length && first === b.length; j++) {
    if (((k.input || [])[j] || 0) + ((k.output || [])[j] || 0) + ((k.cacheRead || [])[j] || 0) + ((k.cacheWrite || [])[j] || 0) > 0) first = j;
  }
  if (d.since == null) return first;
  for (var i = 0; i < b.length; i++) {
    if (d.unit === 'hour' ? Number(b[i]) + 3600000 > d.since : String(b[i]) >= (d.sinceDay || insightsDayKey(d.since))) return Math.min(i, first);
  }
  return first;
}

// The local calendar day of a time, as the history keys its days.
/** @param {number} ts */
export function insightsDayKey(ts) {
  var t = new Date(ts);
  return t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0');
}

// Which bucket a pointer at `x` pixels into the plot is over: every panel
// gives bucket i the same band, so one x is one bucket on all of them.
/** @param {number} x @param {number} band @param {number} n */
export function bucketAt(x, band, n) {
  return Math.max(0, Math.min(n - 1, Math.floor(x / band)));
}

// Every how many buckets an axis label goes, so labels about `chars` long
// never touch: about 6.5px a character and 18px between them.
/** @param {number} chars @param {number} band */
export function labelStep(chars, band) {
  return Math.max(1, Math.ceil((chars * 6.5 + 18) / band));
}

// Requests to models with a known price, by provider tone and in all. A cost
// per request divides priced cost by these, not by every request: a request
// to an unpriced model costs nothing in the estimate, and counting it would
// pull the figure down (or to $0 for a provider priced not at all).
/** @param {any[]|null|undefined} models  insights.models */
export function pricedRequests(models) {
  /** @type {Record<string, number>} */
  var out = { all: 0 };
  (models || []).forEach(function (/** @type {any} */ m) {
    if (typeof m.cost !== 'number') return;
    // A fleet sum says how many of a model's requests were priced; a reply
    // from before that field prices all of a priced model's.
    var n = typeof m.pricedRequests === 'number' ? m.pricedRequests : (m.requests || 0);
    var tone = providerTone(m.provider);
    out[tone] = (out[tone] || 0) + n;
    out.all += n;
  });
  return out;
}

// The share of prompt tokens the prompt cache served: cache reads over every
// prompt token (input, cache reads, cache writes). Output is never served
// from the cache, so it is not in the denominator. Null with no prompt tokens.
/** @param {{ input?: number, cacheRead?: number, cacheWrite?: number }|null|undefined} t */
export function cacheHitRate(t) {
  var x = t || {};
  var prompt = (x.input || 0) + (x.cacheRead || 0) + (x.cacheWrite || 0);
  return prompt > 0 ? (x.cacheRead || 0) / prompt : null;
}

// The busiest bucket: which one, its value, and how many average buckets it
// is worth. Null when the range spent nothing.
/** @param {number[]|null|undefined} values @param {number} [from]  see seriesStats */
export function peakBucket(values, from) {
  var v = values || [];
  var st = seriesStats(v, from);
  if (!(st.max > 0)) return null;
  var index = 0;
  for (var i = 0; i < v.length; i++) if ((Number(v[i]) || 0) === st.max) { index = i; break; }
  return { index: index, value: st.max, ratio: st.avg > 0 ? st.max / st.avg : null };
}

// One row per provider for the Providers table, in the timeline's order and
// colours: what it spent, its share of the range's tokens, the estimated cost
// per request and its cache hit rate. All third-party backends are one row.
/** @param {any} data  a GET /teamclaude/insights reply */
export function providerRows(data) {
  /** @type {Record<string, any>} */
  var by = {};
  var total = 0;
  var d = data || {};
  // A machine on the previous version (read on its own, "This one") sends a
  // provider's tokens and cost only. Its models carry the requests and token
  // kinds, as mergeInsights uses for the fleet sum.
  /** @type {Record<string, Record<string, number>>} */
  var fromModels = {};
  (d.models || []).forEach(function (/** @type {any} */ m) {
    var t = fromModels[m.provider] || (fromModels[m.provider] = { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    Object.keys(t).forEach(function (k) { t[k] += Number(m[k]) || 0; });
  });
  (d.providers || []).forEach(function (/** @type {any} */ p) {
    var tone = providerTone(p.provider);
    var counts = typeof p.requests === 'number' ? p : (fromModels[p.provider] || {});
    var r = by[tone];
    if (!r) r = by[tone] = { key: tone, label: groupLabel(p.provider), color: 'var(--ip-' + tone + ')', members: 0, accounts: 0, tokens: 0, cost: 0, requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    r.members++;
    if (tone === 'backend' && r.members > 1) r.label = 'Backends';
    r.tokens += Number(p.tokens) || 0;
    r.cost += Number(p.cost) || 0;
    ['requests', 'input', 'output', 'cacheRead', 'cacheWrite'].forEach(function (k) { r[k] += Number(counts[k]) || 0; });
    total += Number(p.tokens) || 0;
  });
  (d.accounts || []).forEach(function (/** @type {any} */ a) {
    var r = by[providerTone(a.provider)];
    if (r) r.accounts++;
  });
  var priced = pricedRequests(d.models);
  return ['claude', 'codex', 'grok', 'backend'].filter(function (k) { return by[k]; }).map(function (k) {
    var r = by[k];
    r.share = total > 0 ? r.tokens / total : 0;
    r.hit = cacheHitRate(r);
    r.perRequest = priced[k] > 0 ? r.cost / priced[k] : null;
    return r;
  });
}

// The ranked model list: dated snapshots of one model ("…-20251001") are one
// model to a reader, so models are grouped by the name modelLabel gives them,
// per provider, before ranking.
/**
 * @param {any[]|null|undefined} models  insights.models
 * @param {number} [limit]
 */
export function topModels(models, limit) {
  /** @type {Record<string, { label: string, provider: string, tokens: number, requests: number, input: number, output: number, cacheRead: number, cacheWrite: number, cost: number|null }>} */
  var groups = {};
  /** @type {string[]} */
  var order = [];
  (models || []).forEach(function (/** @type {any} */ m) {
    var label = m.model === '(unknown)' || m.model === '(other)' ? m.model : modelLabel(m.model);
    var key = m.provider + '/' + label;
    if (!groups[key]) { groups[key] = { label: label, provider: m.provider, tokens: 0, requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: null }; order.push(key); }
    var g = groups[key];
    g.tokens += m.tokens;
    g.requests += m.requests;
    g.input += m.input || 0;
    g.output += m.output || 0;
    g.cacheRead += m.cacheRead || 0;
    g.cacheWrite += m.cacheWrite || 0;
    // Null (no price known) only while every snapshot in the group is.
    if (typeof m.cost === 'number') g.cost = (g.cost || 0) + m.cost;
  });
  return order.map(function (k) { return groups[k]; })
    .sort(function (x, y) { return y.tokens - x.tokens; })
    .slice(0, limit || 6);
}

// Whether the reply has a cost estimate to show at all: a proxy too old to
// estimate it sends none, and a range whose every token was on a model with
// no list price comes to $0, which is not the same as costing nothing. Either
// way the page treats the cost as absent rather than draw it as $0.
/** @param {any} data  a GET /teamclaude/insights reply */
export function costEstimated(data) {
  var c = data && data.cost;
  return !!c && !(!(c.total > 0) && c.unpricedTokens > 0);
}

// The two numbers the page is built around, per bucket: every token (cache
// included, as the history counts them) or the estimated API cost. Null for
// cost with no estimate (costEstimated), so "no estimate" never reads as $0.
/**
 * @param {any} data  a GET /teamclaude/insights reply
 * @param {string} metric  'tokens' | 'cost'
 * @returns {number[]|null}
 */
export function insightsTotals(data, metric) {
  var d = data || {};
  var n = (d.buckets || []).length;
  /** @type {number[]} */
  var out = [];
  if (metric === 'cost') {
    if (!costEstimated(d) || !Array.isArray(d.cost.values)) return null;
    for (var i = 0; i < n; i++) out.push(Number(d.cost.values[i]) || 0);
    return out;
  }
  var k = d.kinds || {};
  for (var j = 0; j < n; j++) {
    out.push(((k.input || [])[j] || 0) + ((k.output || [])[j] || 0) + ((k.cacheRead || [])[j] || 0) + ((k.cacheWrite || [])[j] || 0));
  }
  return out;
}

// Each bucket's total since the start of the range: what the "Running total"
// view draws, so its last point is the headline figure.
/** @param {(number|null|undefined)[]|null|undefined} values */
export function runningTotals(values) {
  var acc = 0;
  return (values || []).map(function (v) { acc += Number(v) || 0; return acc; });
}

// Each bucket's average over the `window` buckets ending at it, and null
// wherever a whole window of buckets from..to-1 does not end there: before
// recording began there is nothing to average, the bucket still filling would
// drag the line down every morning, and a shorter window labelled as the full
// one would be a different number under the same name.
/**
 * @param {(number|null|undefined)[]|null|undefined} values
 * @param {number} window
 * @param {number} [from]  the first bucket recorded (recordedFrom)
 * @param {number} [to]  the first bucket left out; every one after `from` when omitted
 * @returns {(number|null)[]}
 */
export function rollingAverage(values, window, from, to) {
  var v = values || [];
  var w = Math.max(1, Math.floor(window) || 1);
  var start = Math.max(0, from || 0);
  var end = to == null ? v.length : Math.min(v.length, to);
  return v.map(function (_, i) {
    if (i - w + 1 < start || i >= end) return null;
    var sum = 0;
    for (var j = i - w + 1; j <= i; j++) sum += Number(v[j]) || 0;
    return sum / w;
  });
}

// The line the Per day / Per hour view draws over the bars, from full buckets
// only (never the one still filling, never one before recording began).
// With seven full days or more, days get a rolling 7-day average, drawn only
// where a whole week of full days ends: it follows a trend while smoothing
// the weekends out. With fewer (a 7-day range, a young history) they get one
// flat average of the full days there are, named for how many. Hours always
// get one flat average of the full hours: a rolling window of hours would
// mostly trace the day-and-night cycle, which the bars already show, and read
// as a trend that is not there. Null with no full bucket to average.
/**
 * @param {number[]|null|undefined} values  the bars' totals, one per bucket
 * @param {string} unit  'hour' | 'day'
 * @param {number} from  the first bucket recorded (recordedFrom)
 * @returns {{ values: (number|null)[], label: string, last: number }|null}
 */
export function insightsTrend(values, unit, from) {
  var v = values || [];
  var n = v.length;
  var full = n - 1 - from;
  if (full < 1) return null;
  if (unit === 'hour' || full < 7) {
    var sum = 0;
    for (var i = from; i < n - 1; i++) sum += Number(v[i]) || 0;
    var avg = sum / full;
    var label = unit === 'hour' ? 'average full hour' : full === 1 ? 'the last full day' : 'average of ' + full + ' full days';
    return { values: v.map(function (_, k) { return k >= from && k < n - 1 ? avg : null; }), label: label, last: avg };
  }
  var r = rollingAverage(v, 7, from, n - 1);
  return { values: r, label: '7-day average', last: /** @type {number} */ (r[n - 2]) };
}

// When the page leaves out the calendar and the months, the one line it shows
// instead, or null when it draws them. They need four weeks of days: a week
// is one column of calendar and part of a month, and hours have neither. On a
// young history the line counts the days recorded rather than suggest a range
// that would show no more, which may be the one already picked.
/** @param {any} data  a GET /teamclaude/insights reply */
export function calendarNote(data) {
  var d = data || {};
  var n = (d.buckets || []).length;
  var min = 28;
  if (d.unit === 'hour') return 'The calendar and the months are drawn by day: pick 30d, 90d or All.';
  var recorded = n - recordedFrom(d);
  if ((d.range === 'all' || recorded < n) && recorded < min) {
    return 'The calendar and the months need four weeks of history (' + recorded + (recorded === 1 ? ' day' : ' days') + ' so far).';
  }
  if (n < min) return 'The calendar and the months need four weeks or more: pick 30d, 90d or All.';
  return null;
}

// The day "All" counts from, with its year when that is not the year of the
// latest bucket (today, by the proxy's clock).
/** @param {string} day  YYYY-MM-DD @param {string} today  the latest bucket */
export function sinceText(day, today) {
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return day;
  var dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return dt.toLocaleDateString([], m[1] === today.slice(0, 4) ? { weekday: 'short', month: 'short', day: 'numeric' } : { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
}

// One of the hero's two headlines: the range's estimated API cost or its
// tokens, against the period before. The cost one says what it left out
// (tokens on models with no list price), since its figure does not include
// them; the tokens one carries the request count the old tiles had.
//
// Whether there is an earlier period is the reply's `previous` alone, which
// the server sends exactly when the history covers it, so the two headlines
// can never disagree about it. A covered period that spent nothing (or
// nothing priced) says so, rather than that it was not recorded.
/**
 * @param {any} data  a GET /teamclaude/insights reply
 * @param {string} metric  'tokens' | 'cost'
 * @returns {{ label: string, value: number|null, text: string, change: string|null, vs: string, note: string }}
 */
export function insightsHeadline(data, metric) {
  var d = data || {};
  var t = d.totals || {};
  var p = d.previous;
  var range = d.range || '30d';
  var span = 'the previous ' + (range === '24h' ? '24 hours' : parseInt(range, 10) + ' days');
  // On All, the start is the later of the day recording began and the first
  // day still kept: after a year the oldest days leave the history, and the
  // totals no longer cover them.
  var b = d.buckets || [];
  var start = d.since == null ? '' : d.sinceDay || insightsDayKey(d.since);
  if (b.length && String(b[0]) > start) start = String(b[0]);
  var empty = d.since == null ? 'nothing recorded yet'
    : range === 'all' ? 'since ' + sinceText(start, String(b[b.length - 1] || ''))
      : 'no earlier period on record';
  if (metric === 'cost') {
    var c = d.cost;
    if (!c) return { label: 'Est. API cost', value: null, text: '—', change: null, vs: 'this proxy is too old to estimate it', note: '' };
    // Tokens, none of them on a model with a list price: no estimate, not $0.
    if (!costEstimated(d)) return { label: 'Est. API cost', value: null, text: 'not priced', change: null, vs: fmtTokens(c.unpricedTokens) + ' tokens, none at a known list price', note: '' };
    var cc = p == null ? null : insightsChange(c.total, c.previous, range);
    return { label: 'Est. API cost', value: c.total, text: fmtUsd(c.total), change: cc ? cc.pill : null,
      vs: cc ? cc.vs : p == null ? empty : c.previous == null ? 'no estimate for ' + span : 'no priced cost in ' + span,
      note: c.unpricedTokens > 0 ? fmtTokens(c.unpricedTokens) + ' tokens not priced' : 'at API list prices' };
  }
  var tokens = (t.input || 0) + (t.output || 0) + (t.cacheRead || 0) + (t.cacheWrite || 0);
  var prev = p ? (p.input || 0) + (p.output || 0) + (p.cacheRead || 0) + (p.cacheWrite || 0) : null;
  var tc = insightsChange(tokens, prev, range);
  var reqs = t.requests || 0;
  return { label: 'Tokens', value: tokens, text: fmtTokens(tokens), change: tc ? tc.pill : null,
    vs: tc ? tc.vs : p == null ? empty : 'no tokens in ' + span,
    note: reqs.toLocaleString('en-US') + (reqs === 1 ? ' request' : ' requests') };
}

// The line under the headlines about history brought in with `teamclaude usage
// import`: how much of it falls in this range, and whether the figures above
// count it. Null when nothing was imported on any machine read.
/**
 * @param {any} data  a GET /teamclaude/insights reply
 * @returns {string|null}
 */
export function importedText(data) {
  var m = data && data.imported;
  if (!m) return null;
  var from = 'Imported from T3 Code, from before recording began: ';
  if (!(m.requests > 0)) return from + 'nothing in this range.';
  var parts = [];
  if (m.cost > 0) parts.push(fmtUsd(m.cost) + ' est. API cost');
  parts.push(fmtTokens(m.tokens) + ' tokens');
  if (m.unpricedTokens > 0) parts.push(fmtTokens(m.unpricedTokens) + ' of them not priced');
  return from + parts.join(', ') + (m.included ? '. Counted in the figures on this page.' : '. Not counted in the figures on this page.');
}

// The hero's third figure: where the chosen metric is heading. On days, when
// the range reaches the 1st of this month (or the day recording began, if
// that was this month), it is the month projected: the month so far, plus
// the average of the last seven full days for each day after today.
// Otherwise it is that daily average over 30 days. Today is still filling, so
// it is never one of the full days, and the rest of it is not projected: the
// figure leans low rather than high. On hours it is the busiest hour instead,
// since a day of hours projects nothing a person would plan by. Null with no
// full day (or no hour with usage) to go on, and for a cost with no estimate.
//
// A projection is not good to the cent, so the figure is whole dollars (or
// tokens to the precision fmtTokens would print the figure at). It is built
// from the parts the sum on screen prints, each rounded the same way, so the
// sum adds up to it exactly: "$97 so far + $205 for the 20 days left" is $302.
/**
 * @param {any} data  a GET /teamclaude/insights reply
 * @param {string} metric  'tokens' | 'cost'
 * @param {number} [days]  how many recent full days set the pace (7)
 * @returns {{ kind: 'month'|'run'|'peak', label: string, value: number, text: string, sub: string, how: string, rate: number|null, soFar: number|null, left: number|null, month: string|null, against: string|null }|null}
 */
export function insightsPace(data, metric, days) {
  var d = data || {};
  var v = insightsTotals(d, metric);
  var b = d.buckets || [];
  var n = b.length;
  if (!v || !n || d.since == null) return null;
  var cost = metric === 'cost';
  var fmt = cost ? fmtUsd : fmtTokens;
  var from = recordedFrom(d);
  if (d.unit === 'hour') {
    var peak = peakBucket(v, from);
    if (!peak) return null;
    return { kind: 'peak', label: 'Busiest hour', value: peak.value, text: fmt(peak.value),
      sub: insightsBucketLabel(b[peak.index], 'hour', true) + (peak.index === n - 1 ? ' (so far)' : '') + (peak.ratio ? ' · ' + peak.ratio.toFixed(1) + '× the average full hour' : ''),
      how: 'The hour with the most, against the average full hour.', rate: null, soFar: null, left: null, month: null, against: null };
  }
  var want = days || 7;
  /** @type {number[]} */
  var full = [];
  for (var i = Math.max(from, n - 1 - want); i < n - 1; i++) full.push(v[i]);
  if (!full.length) return null;
  var span = full.length === 1 ? 'the last full day' : 'the last ' + full.length + ' full days';
  var rate = full.reduce(function (x, y) { return x + y; }, 0) / full.length;
  // The unit the projection is printed in: whole dollars, or fmtTokens' unit
  // and decimals for a figure the size of `x`.
  /** @param {number} x */
  var unitFor = function (x) {
    if (cost) return { scale: 1, dec: 0, pre: '$', suf: '' };
    var a = Math.abs(x);
    if (a >= 1e12) return { scale: 1e12, dec: 2, pre: '', suf: 'T' };
    if (a >= 1e9) return { scale: 1e9, dec: a >= 1e11 ? 0 : a >= 1e10 ? 1 : 2, pre: '', suf: 'B' };
    if (a >= 1e6) return { scale: 1e6, dec: a >= 1e8 ? 0 : a >= 1e7 ? 1 : 2, pre: '', suf: 'M' };
    if (a >= 1e3) return { scale: 1e3, dec: a >= 1e5 ? 0 : 1, pre: '', suf: 'k' };
    return { scale: 1, dec: 0, pre: '', suf: '' };
  };
  /** @param {number} x @param {{ scale: number, dec: number }} u  x in the unit, rounded as printed */
  var inUnit = function (x, u) { return Number((x / u.scale).toFixed(u.dec)); };
  /** @param {number} x  a count of units @param {{ dec: number, pre: string, suf: string }} u */
  var show = function (x, u) { return u.pre + (u.dec ? x.toFixed(u.dec) : Math.round(x).toLocaleString('en-US')) + u.suf; };
  // The rate as the line prints it (fmtUsd's cents, fmtTokens' figures). The
  // projection multiplies this one, not the exact average, so "287k/day" for
  // 20 days reads 5.74M and the printed sum works out by hand.
  var tu = unitFor(rate);
  var shownRate = cost ? (rate >= 1000 ? Math.round(rate) : Math.round(rate * 100) / 100) : inUnit(rate, tu) * tu.scale;
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(b[n - 1]));
  if (m) {
    var first = m[1] + '-' + m[2] + '-01';
    var sinceDay = d.sinceDay || insightsDayKey(d.since);
    var start = b.indexOf(first);
    // Recording that began after the 1st saw only part of the month: it is
    // counted from that day and says so. When the range itself starts after
    // the 1st, the month is covered only if recording began inside it.
    var began = from < n && String(b[from]) > first && (start >= 0 ? from > start : sinceDay >= String(b[0]));
    if (began) start = from;
    if (start >= 0) {
      var soFar = 0;
      for (var j = start; j < n; j++) soFar += v[j];
      var dayOf = Number(m[3]);
      var left = new Date(Number(m[1]), Number(m[2]), 0).getDate() - dayOf;
      var month = new Date(Number(m[1]), Number(m[2]) - 1, 1).toLocaleDateString([], { month: 'long' });
      var u = unitFor(soFar + shownRate * left);
      var partSoFar = inUnit(soFar, u);
      var partLeft = inUnit(shownRate * left, u);
      var sum = Number((partSoFar + partLeft).toFixed(u.dec));
      // This month's first full days against the same days of last month,
      // only when every day of last month is in the reply and on record (part
      // of a month is not its total, and a shorter range is not asked again
      // for it). Today is still filling, so it is in neither, and on the 1st
      // there is nothing to compare yet. A month shorter than today's date
      // caps both sides at its length, so the two windows are always alike.
      var prevStart = new Date(Number(m[1]), Number(m[2]) - 2, 1);
      var prevKey = insightsDayKey(prevStart.getTime()).slice(0, 7);
      var prevDays = new Date(Number(m[1]), Number(m[2]) - 1, 0).getDate();
      var alike = Math.min(dayOf - 1, prevDays);
      var prevAt = b.indexOf(prevKey + '-01');
      /** @type {string|null} */
      var against = null;
      if (began === false && alike > 0 && prevAt >= from && prevAt >= 0 && prevAt + prevDays <= n) {
        var these = 0;
        for (var t = start; t < start + alike; t++) these += v[t];
        var those = 0;
        for (var k = prevAt; k < prevAt + alike; k++) those += v[k];
        var ch = insightsChange(these, those, '30d');
        if (ch) {
          against = (alike === 1 ? 'First day ' : 'First ' + alike + ' days ') + ch.pill + ' against '
            + prevStart.toLocaleDateString([], { month: 'long' }) + '’s (' + fmt(those) + ')';
        }
      }
      return { kind: 'month', label: 'On pace for', value: sum * u.scale, text: show(sum, u),
        sub: month + ': ' + show(partSoFar, u) + ' so far' + (left > 0 ? ' + ' + show(partLeft, u) + ' for the ' + (left === 1 ? 'day' : left + ' days') + ' left (' + fmt(rate) + '/day)' : ', its last day'),
        how: 'Projected: ' + month + ' so far' + (began ? ' (recorded from ' + insightsBucketLabel(sinceDay, 'day', false) + ')' : '') + ', plus the average of ' + span + ' for each day after today.',
        rate: rate, soFar: soFar, left: left, month: month, against: against };
    }
  }
  var ru = unitFor(shownRate * 30);
  var run = inUnit(shownRate * 30, ru);
  return { kind: 'run', label: '30-day pace', value: run * ru.scale, text: show(run, ru), sub: '30 days at ' + fmt(rate) + '/day, the average of ' + span,
    how: 'Projected: the average of ' + span + ', times 30.', rate: rate, soFar: null, left: null, month: null, against: null };
}

// The range's days summed by calendar month, oldest first, for the By month
// card. A month the range (or recording) starts part-way through says the
// day it is counted from, so a short bar does not read as a quiet month. The
// month still running carries the pace's projection when there is one, and
// the pace's own text for it, so the bar and the headline print the same figure.
/**
 * @param {any} data  a GET /teamclaude/insights reply
 * @param {string} metric  'tokens' | 'cost'
 * @returns {{ key: string, label: string, long: string, total: number, days: number, from: string|null, current: boolean, projected: number|null, projectedText: string|null }[]}
 */
export function monthTotals(data, metric) {
  var d = data || {};
  if (d.unit !== 'day' || d.since == null) return [];
  var v = insightsTotals(d, metric);
  if (!v) return [];
  var b = d.buckets || [];
  /** @type {{ key: string, label: string, long: string, total: number, days: number, from: string|null, current: boolean, projected: number|null, projectedText: string|null }[]} */
  var out = [];
  for (var i = recordedFrom(d); i < b.length; i++) {
    var day = String(b[i]);
    var key = day.slice(0, 7);
    var row = out.length ? out[out.length - 1] : null;
    if (!row || row.key !== key) {
      var start = new Date(Number(key.slice(0, 4)), Number(key.slice(5, 7)) - 1, 1);
      row = { key: key, label: start.toLocaleDateString([], { month: 'short' }), long: start.toLocaleDateString([], { month: 'long', year: 'numeric' }),
        total: 0, days: 0, from: day.slice(8) === '01' ? null : day, current: false, projected: null, projectedText: null };
      out.push(row);
    }
    row.total += v[i];
    row.days++;
  }
  if (out.length) {
    var last = out[out.length - 1];
    // A month from an earlier year carries it ("Nov '25"), so a year-long
    // range never shows two bars both named "Nov".
    out.forEach(function (row) { if (row.key.slice(0, 4) !== last.key.slice(0, 4)) row.label += ' ’' + row.key.slice(2, 4); });
    last.current = true;
    var pace = insightsPace(d, metric);
    if (pace && pace.kind === 'month') { last.projected = pace.value; last.projectedText = pace.text; }
  }
  return out;
}

// The range's days as a calendar, a column a week from Monday, the way GitHub
// draws contributions. Each day is shaded by the quarter of the range's
// active days it falls in rather than by its share of the biggest, so one
// huge day does not wash the rest out. The quarters are of full days: today
// is still filling, and would pull the cuts down. With no spread to cut (one
// active day, or all alike) every active day takes the top shade. A day
// before recording began is marked as not recorded (level -1), apart from an
// idle day (level 0). Beside it, each weekday's average full day, for the
// same reason.
/**
 * @param {any} data  a GET /teamclaude/insights reply
 * @param {number[]} values  one per bucket (insightsTotals)
 */
export function calendarGrid(data, values) {
  var d = data || {};
  var b = d.unit === 'day' ? (d.buckets || []) : [];
  var v = values || [];
  var from = recordedFrom(d);
  /** @type {number[]} */
  var active = [];
  for (var i = from; i < b.length - 1; i++) if ((v[i] || 0) > 0) active.push(v[i]);
  active.sort(function (x, y) { return x - y; });
  var q = function (/** @type {number} */ f) { return active.length ? active[Math.floor(f * (active.length - 1))] : 0; };
  var cuts = [q(0.25), q(0.5), q(0.75)];
  // Flat only when every active day is the same: equal cuts with a day above
  // them (a plateau and one spike) still give that day the top shade.
  var flat = active.length > 0 && active[0] === active[active.length - 1];
  var level = function (/** @type {number} */ x) { return !(x > 0) ? 0 : flat ? 4 : x <= cuts[0] ? 1 : x <= cuts[1] ? 2 : x <= cuts[2] ? 3 : 4; };
  /** @type {({ i: number, key: string, value: number, level: number, today: boolean }|null)[][]} */
  var weeks = [];
  /** @type {({ i: number, key: string, value: number, level: number, today: boolean }|null)[]|null} */
  var week = null;
  /** @type {{ label: string, total: number, days: number, avg: number|null }[]} */
  var weekdays = [];
  for (var w = 0; w < 7; w++) weekdays.push({ label: new Date(2024, 0, 1 + w).toLocaleDateString([], { weekday: 'short' }), total: 0, days: 0, avg: null });
  for (var j = 0; j < b.length; j++) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(b[j]));
    if (!m) continue;
    var wd = (new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getDay() + 6) % 7;
    if (!week || wd === 0) { week = [null, null, null, null, null, null, null]; weeks.push(week); }
    var x = Number(v[j]) || 0;
    week[wd] = { i: j, key: String(b[j]), value: x, level: j < from ? -1 : level(x), today: j === b.length - 1 };
    if (j >= from && j < b.length - 1) { weekdays[wd].total += x; weekdays[wd].days++; }
  }
  weekdays.forEach(function (wk) { wk.avg = wk.days ? wk.total / wk.days : null; });
  return { weeks: weeks, weekdays: weekdays, cuts: cuts };
}

// The "Where it went" list: one row per model, account, provider or (every
// machine at once) machine, ranked by the hero's metric, with what each one's
// tokens cost per million at list price. A row that cannot be priced (a
// third-party backend, a model the price table does not know) has a null cost
// and, ranked by cost, comes after every priced row rather than reading as a
// free $0.
//
// Only a model carries "no price" (a null cost) in the reply. An account,
// provider or machine is summed by the server, so one whose every model is
// unpriced arrives with a cost of 0. It is read as unpriced when it spent
// tokens but no money, or when the reply has models for its provider and
// none of them is priced.
//
// Account rows also carry their own value per bucket (`values`), for the
// small charts that show whether rotation spreads the work evenly.
/**
 * @param {any} data  a GET /teamclaude/insights reply
 * @param {string} by  'model' | 'account' | 'provider' | 'machine'
 * @param {string} metric  'tokens' | 'cost'
 * @returns {{ key: string, label: string, group: string, color: string, tokens: number, requests: number, cost: number|null, perMillion: number|null, share: number|null, hit: number|null, values: number[]|null }[]}
 */
export function breakdownRows(data, by, metric) {
  var d = data || {};
  var byCost = metric === 'cost';
  // By provider and by provider colour: true when one of its models is priced, false when none is.
  /** @type {Record<string, boolean>} */
  var modelPriced = Object.create(null);
  (d.models || []).forEach(function (/** @type {any} */ m) {
    var p = typeof m.cost === 'number';
    [m.provider, 'tone:' + providerTone(m.provider)].forEach(function (k) { modelPriced[k] = modelPriced[k] === true || p; });
  });
  /** @param {any} x @param {string|null} key  the provider (or 'tone:<tone>') whose models say whether it can be priced */
  var costOf = function (x, key) {
    if (typeof x.cost !== 'number') return null;
    if ((Number(x.tokens) || 0) > 0 && !(x.cost > 0)) return null;
    return key != null && modelPriced[key] === false ? null : x.cost;
  };
  /** @type {{ key: string, label: string, group: string, color: string, tokens: number, requests: number, cost: number|null, perMillion: number|null, share: number|null, hit: number|null, values: number[]|null }[]} */
  var rows = [];
  /**
   * @param {string} key @param {string} label @param {string} group @param {string} color
   * @param {any} x  its tokens, requests and token kinds
   * @param {number|null} cost
   * @param {number[]|null} [values]
   */
  var add = function (key, label, group, color, x, cost, values) {
    var tokens = Number(x.tokens) || 0;
    rows.push({ key: key, label: label, group: group, color: color, tokens: tokens, requests: Number(x.requests) || 0, cost: cost,
      perMillion: cost != null && tokens > 0 ? cost / tokens * 1e6 : null, share: null, hit: typeof x.cacheRead === 'number' ? cacheHitRate(x) : null,
      values: values || null });
  };
  if (by === 'model') {
    topModels(d.models, 1000).forEach(function (m) { add(m.provider + '/' + m.label, m.label, groupLabel(m.provider), 'var(--ip-' + providerTone(m.provider) + ')', m, m.cost); });
  } else if (by === 'account') {
    (d.accounts || []).forEach(function (/** @type {any} */ a) {
      var cost = costOf(a, a.provider);
      // A fleet sum missing a machine's per-bucket cost would draw its share as nothing.
      var series = byCost ? (cost != null && d.splitDetail !== false ? a.costValues : null) : a.values;
      add(accountKey(a), accountLabel(a), groupLabel(a.provider), 'var(--ip-' + providerTone(a.provider) + ')', a, cost, Array.isArray(series) ? series : null);
    });
  } else if (by === 'machine') {
    (d.instances || []).forEach(function (/** @type {any} */ m, /** @type {number} */ i) {
      if (m.state !== 'ok') return;
      add('instance/' + m.name, m.name + (m.self ? ' (this one)' : ''), '', i < 8 ? 'var(--is' + (i + 1) + ')' : 'var(--dim)', m, costOf(m, null));
    });
  } else {
    providerRows(d).forEach(function (p) { add(p.key, p.label, p.accounts + (p.accounts === 1 ? ' account' : ' accounts'), p.color, p, costOf(p, 'tone:' + p.key)); });
  }
  var sum = rows.reduce(function (s, r) { return s + (byCost ? r.cost || 0 : r.tokens); }, 0);
  rows.forEach(function (r) {
    var x = byCost ? r.cost : r.tokens;
    r.share = x == null || !(sum > 0) ? null : x / sum;
  });
  return rows.sort(function (x, y) {
    if (byCost && (x.cost == null) !== (y.cost == null)) return x.cost == null ? 1 : -1;
    return byCost && x.cost != null && y.cost != null && x.cost !== y.cost ? y.cost - x.cost : y.tokens - x.tokens;
  });
}

// The linked machines an "All machines" reply could not count, as a sentence
// for under the tiles, or null when every one was counted.
/** @param {any} data  a GET /teamclaude/insights?scope=all reply */
export function fleetMissingText(data) {
  var missed = (data && Array.isArray(data.instances) ? data.instances : []).filter(function (/** @type {any} */ m) { return m.state !== 'ok'; });
  if (!missed.length) return null;
  /** @type {Record<string, string>} */
  var why = { pending: 'still being read', unreachable: 'unreachable', refused: 'refused its key', outdated: 'too old to keep a history', error: 'could not be read' };
  return 'Not counted: ' + missed.map(function (/** @type {any} */ m) { return m.name + ' (' + (why[m.state] || m.state) + ')'; }).join(', ') + '.';
}

// Read in UTC, since that is how OpenRouter cuts its days; the viewer's zone
// would shift them by one.
/** @param {string} date @param {boolean} [long] */
export function orDayLabel(date, long) {
  /** @type {Intl.DateTimeFormatOptions} */
  var opts = { month: 'short', day: 'numeric', timeZone: 'UTC' };
  if (long) opts.weekday = 'short';
  return new Date(date + 'T00:00:00Z').toLocaleDateString('en-US', opts);
}

/**
 * What the OpenRouter page draws from one `configured: true` reply of
 * GET /teamclaude/openrouter (openrouter.js): the failures to say, each once
 * (a refused key fails the balance and the activity alike), whether it was the
 * key OpenRouter refused, the four tiles, the daily chart's scale, and the
 * model rows. A half that failed leaves its tiles at a dash, never a zero.
 * @param {any} d
 */
export function openRouterView(d) {
  var halves = [d.credits, d.activity];
  /** @type {string[]} */
  var errors = [];
  halves.forEach(function (/** @type {any} */ h) {
    if (h && h.error != null && errors.indexOf(String(h.error)) < 0) errors.push(String(h.error));
  });
  var keyRefused = halves.some(function (/** @type {any} */ h) { return !!h && h.error != null && (h.status === 401 || h.status === 403); });
  var credits = d.credits && d.credits.error == null ? d.credits : null;
  var activity = d.activity && d.activity.error == null ? d.activity : null;
  var t = activity ? activity.total : null;
  var span = activity ? activity.days.length : 0;
  var perDay = t && span ? t.cost / span : 0;
  var tiles = [];
  if (credits) {
    var left = Number(credits.remaining) || 0;
    var runway = activity && left > 0 && perDay > 0 ? left / perDay : null;
    var days = runway == null ? 0 : Math.round(runway);
    var pace = !activity ? ''
      : left <= 0 ? ' · out of credits'
      : runway == null ? ' · nothing spent lately'
      : runway < 1 ? ' · under a day at your recent pace'
      : runway >= 365 ? ' · over a year at your recent pace'
      : ' · about ' + days + (days === 1 ? ' day' : ' days') + ' at your recent pace';
    tiles.push({
      name: 'Balance left',
      value: left < 0 ? '-' + fmtUsd(-left) : fmtUsd(left),
      note: fmtUsd(credits.used) + ' used of ' + fmtUsd(credits.purchased) + pace,
      tone: left <= 0 || (runway != null && runway < 3) ? 'bad' : runway != null && runway < 14 ? 'warn' : 'ok',
      fill: credits.purchased > 0 ? Math.max(0, Math.min(1, left / credits.purchased)) : null,
    });
  } else {
    tiles.push({ name: 'Balance left', value: '—', note: 'not read', tone: '', fill: null });
  }
  var label = ', ' + span + ' days';
  if (t) {
    /** @type {string[]} */
    var providers = [];
    activity.models.forEach(function (/** @type {any} */ m) {
      m.providers.forEach(function (/** @type {string} */ p) { if (providers.indexOf(p) < 0) providers.push(p); });
    });
    var nm = activity.models.length;
    var cached = t.promptTokens > 0 ? Math.min(100, Math.round(t.cachedTokens / t.promptTokens * 100)) : 0;
    tiles.push({ name: 'Spent' + label, value: fmtUsd(t.cost), tone: '', fill: null,
      note: fmtUsd(perDay) + ' a day on average' + (t.byokCost > 0 ? ' · ' + fmtUsd(t.byokCost) + ' more on your own provider keys' : '') });
    tiles.push({ name: 'Requests' + label, value: Number(t.requests).toLocaleString('en-US'), tone: '', fill: null,
      note: nm + (nm === 1 ? ' model' : ' models') + ' · ' + providers.length + (providers.length === 1 ? ' provider' : ' providers') });
    tiles.push({ name: 'Tokens' + label, value: fmtTokens(t.promptTokens + t.completionTokens), tone: '', fill: null,
      note: fmtTokens(t.promptTokens) + ' in' + (cached ? ' (' + cached + '% cached)' : '') + ' · ' + fmtTokens(t.completionTokens) + ' out' });
  } else {
    ['Spent', 'Requests', 'Tokens'].forEach(function (n) { tiles.push({ name: n + ', 30 days', value: '—', note: 'not read', tone: '', fill: null }); });
  }
  var chart = null;
  if (activity) {
    var max = 0;
    var peak = 0;
    activity.days.forEach(function (/** @type {any} */ x, /** @type {number} */ i) { if (x.cost > max) { max = x.cost; peak = i; } });
    chart = { top: niceCeil(max), peak: max > 0 ? peak : null };
  }
  var models = !activity ? [] : activity.models.map(function (/** @type {any} */ m) {
    var slash = m.model.indexOf('/');
    return {
      author: slash > 0 ? m.model.slice(0, slash + 1) : '',
      name: slash > 0 ? m.model.slice(slash + 1) : m.model,
      providers: m.providers.length ? 'via ' + m.providers.join(', ') : '',
      requests: Number(m.requests).toLocaleString('en-US'),
      input: fmtTokens(m.promptTokens),
      output: fmtTokens(m.completionTokens),
      cost: fmtUsd(m.cost),
      share: t && t.cost > 0 ? m.cost / t.cost : 0,
    };
  });
  return { errors: errors, keyRefused: keyRefused, anyRead: !!(credits || activity), tiles: tiles, chart: chart, models: models };
}

/**
 * The OpenRouter page's key form: `key` saves it, '' removes it.
 * @param {string} key
 * @param {string|null} proxyKey
 */
export function openRouterKeyRequest(key, proxyKey) {
  return {
    url: '/teamclaude/openrouter-key',
    init: {
      method: 'POST',
      headers: { 'x-api-key': proxyKey || '', 'content-type': 'application/json' },
      body: JSON.stringify({ key: key }),
    },
  };
}

// ── The sign-in popup ────────────────────────────────────────────────────────
// The Accounts page's Sign in button opens one popup for every kind of account
// and coding agent. What it offers comes from GET /teamclaude/providers, read
// only when the popup opens. These helpers turn that reply, and the replies to
// its forms, into what the popup shows.

/**
 * The three sign-ins this page has always had. The popup offers them before
 * the provider list has been read, and they are all there is on a proxy too
 * old to have a list.
 * @returns {any[]}
 */
export function builtinProviders() {
  var one = function (/** @type {string} */ id, /** @type {string} */ name, /** @type {string} */ about, /** @type {string[]} */ aliases) {
    return { id: id, name: name, about: about, tile: true, aliases: aliases, kinds: ['signin'], signin: id, backend: null, acp: null, unsupported: null, home: null };
  };
  return [
    one('claude', 'Claude', 'Claude Pro or Max subscription. Pooled and rotated by this proxy.', ['anthropic', 'claude code']),
    one('codex', 'Codex', 'ChatGPT subscription, for the Codex CLI. Pooled and rotated by this proxy.', ['chatgpt', 'openai']),
    one('grok', 'Grok', 'Grok Build subscription. Pooled and rotated by this proxy.', ['xai']),
  ];
}

/**
 * The read of the provider list.
 * @param {string|null} proxyKey
 */
export function providersRequest(proxyKey) {
  return { url: '/teamclaude/providers', init: { method: 'GET', headers: { 'x-api-key': proxyKey || '' } } };
}

/**
 * What the popup works from: the proxy's provider list, or the three built-in
 * sign-ins when there is no usable reply. `full` says which.
 * @param {any} reply  the body of GET /teamclaude/providers, or null
 */
export function providerCatalog(reply) {
  var r = reply && reply.ok === true && Array.isArray(reply.providers) ? reply : null;
  var usable = function (/** @type {any} */ p) { return !!p && typeof p.id === 'string' && !!p.id && typeof p.name === 'string' && !!p.name; };
  return {
    full: !!r,
    providers: (r ? r.providers : builtinProviders()).filter(usable),
    agents: r && Array.isArray(r.agents) ? r.agents.filter(function (/** @type {any} */ a) { return !!a && typeof a.id === 'string'; }) : [],
    customBackendId: r && typeof r.customBackendId === 'string' ? r.customBackendId : null,
    customCommands: !!r && r.customCommands === true,
    acpLocal: !!r && r.acpLocal === true,
  };
}

/**
 * The line the popup shows when the provider list could not be read, or null
 * when it was. The built-in sign-ins work either way, and the line says so.
 * @param {number} status  the HTTP status, 0 when the proxy did not answer
 * @param {any} json
 * @returns {string|null}
 */
export function providerCatalogNotice(status, json) {
  if (status === 200 && json && json.ok === true && Array.isArray(json.providers)) return null;
  if (status === 404 || status === 501) return 'This proxy runs an older version, so only Claude, Codex and Grok are offered here. Update it to see every provider.';
  var why = json && typeof json.error === 'string' && json.error ? json.error : status ? 'status ' + status : 'the proxy did not answer';
  return 'The full provider list could not be read (' + why + '). Claude, Codex and Grok still work.';
}

/**
 * The providers shown as tiles at the top of the popup, in list order.
 * @param {{ providers: any[] }} catalog
 */
export function providerTiles(catalog) {
  return catalog.providers.filter(function (p) { return p.tile === true; });
}

/**
 * The providers a search finds: every word must be in the name, the id or an
 * alias. Names that start with the search come first, then the rest by name.
 * @param {any[]} providers
 * @param {string} query
 * @returns {any[]}
 */
export function providerSearch(providers, query) {
  var q = String(query || '').toLowerCase().trim();
  var words = q.split(' ').filter(function (w) { return !!w; });
  var found = providers.filter(function (p) {
    var hay = [p.id, p.name].concat(Array.isArray(p.aliases) ? p.aliases : []).join(' ').toLowerCase();
    return words.every(function (w) { return hay.indexOf(w) >= 0; });
  });
  var first = function (/** @type {any} */ p) { return q && String(p.name).toLowerCase().indexOf(q) === 0 ? 0 : 1; };
  return found.slice().sort(function (a, b) {
    return first(a) - first(b) || String(a.name).toLowerCase().localeCompare(String(b.name).toLowerCase());
  });
}

/**
 * What a provider is, in a few words, for its row in the search list.
 * @param {any} provider
 */
export function providerKindText(provider) {
  var p = provider || {};
  var kinds = Array.isArray(p.kinds) ? p.kinds : [];
  var words = [];
  if (kinds.indexOf('signin') >= 0) words.push('Sign in');
  if (kinds.indexOf('backend') >= 0) words.push('API key');
  if (kinds.indexOf('acp') >= 0) words.push('Coding agent');
  return words.length ? words.join(' · ') : 'Not available';
}

/**
 * The request that adds an API-key account. `upstream` set means a backend
 * the owner typed the address of, which also says how the key is sent.
 * @param {{ provider: string, key: string, name?: string, upstream?: string, auth?: string }} fields
 * @param {string|null} proxyKey
 */
export function backendKeyRequest(fields, proxyKey) {
  /** @type {Record<string, string>} */
  var body = { provider: String(fields.provider || ''), key: String(fields.key || '').trim() };
  var name = String(fields.name || '').trim();
  if (name) body.name = name;
  if (fields.upstream != null) {
    body.upstream = String(fields.upstream).trim();
    body.auth = fields.auth === 'x-api-key' ? 'x-api-key' : 'bearer';
  }
  return {
    url: '/teamclaude/providers/backend',
    init: { method: 'POST', headers: { 'x-api-key': proxyKey || '', 'content-type': 'application/json' }, body: JSON.stringify(body) },
  };
}

/**
 * What to tell the owner after an API-key account was sent. The key itself is
 * never part of the text: the reply does not carry it.
 * @param {number} status
 * @param {any} json
 * @returns {{ kind: 'ok'|'error', text: string }}
 */
export function backendKeyOutcome(status, json) {
  var j = json || {};
  if (status === 200 && j.ok === true && j.account && typeof j.account.name === 'string') {
    return { kind: 'ok', text: 'Added ' + j.account.name + '. It is on the Accounts page now.' };
  }
  return { kind: 'error', text: 'The account was not added' + (typeof j.error === 'string' && j.error ? ': ' + j.error : ' (status ' + status + ')') };
}

/**
 * A request to one of the coding-agent routes.
 * @param {'prepare'|'confirm'|'remove'|'run'|'status'|'cancel'} step
 * @param {Record<string, unknown>} body
 * @param {string|null} proxyKey
 */
export function acpRequest(step, body, proxyKey) {
  return {
    url: '/teamclaude/acp/' + step,
    init: { method: 'POST', headers: { 'x-api-key': proxyKey || '', 'content-type': 'application/json' }, body: JSON.stringify(body) },
  };
}

/**
 * Why a coding-agent request did not work, as one line.
 * @param {string} what  e.g. 'The agent was not added'
 * @param {number} status
 * @param {any} json
 */
export function acpFailText(what, status, json) {
  var j = json || {};
  return what + (typeof j.error === 'string' && j.error ? ': ' + j.error : ' (status ' + status + ')');
}

/**
 * What the confirmation step shows before a coding agent is saved: the exact
 * command, what it needs, and what the owner should know about it. Null when
 * the reply is not a usable one.
 * @param {any} json  the reply of POST /teamclaude/acp/prepare
 */
export function acpPrepareView(json) {
  var j = json || {};
  if (j.ok !== true || typeof j.token !== 'string' || !Array.isArray(j.command) || !j.command.length) return null;
  var warnings = [];
  if (j.custom === true) warnings.push('You typed this command yourself. It runs on this machine as your user, exactly as shown, each time you check or sign in to this agent.');
  if (j.downloads === true) warnings.push('This command downloads a package from the internet each time it starts, then runs it.');
  var minutes = Math.max(1, Math.round((Number(j.expiresInSeconds) || 60) / 60));
  return {
    token: j.token,
    name: typeof j.name === 'string' ? j.name : '',
    commandText: typeof j.commandText === 'string' && j.commandText ? j.commandText : j.command.join(' '),
    variables: Array.isArray(j.envNames) && j.envNames.length ? j.envNames.join(', ') : null,
    found: typeof j.program === 'string' && !!j.program,
    program: typeof j.program === 'string' && j.program
      ? 'Found on this machine: ' + j.program
      : '"' + j.command[0] + '" is not installed on this machine. You can still add the agent, but it will not start until the program is installed.',
    install: typeof j.install === 'string' && j.install ? j.install : null,
    warnings: warnings,
    expires: 'This confirmation works for ' + minutes + (minutes === 1 ? ' minute.' : ' minutes.'),
  };
}

/**
 * A command as the popup shows it. The dashboard masks anything that looks
 * like a login before drawing it, and a package with its version
 * (`pi-acp@0.0.36`) looks like one, which would leave the owner confirming a
 * command they cannot read. Only that one shape is let through; every other
 * mask still applies to the rest of the line.
 * @param {unknown} text
 * @returns {string}
 */
export function commandDisplay(text) {
  var spec = /(?<![^\s"'=])((?:@[a-z\d][\w.-]*\/)?[a-z\d][\w.-]*@(?:\d+(?:\.\d+){0,2}(?:[-+][\w.]+)?|latest|next|beta|canary|nightly))(?![^\s"'])/gi;
  return String(text == null ? '' : text).split(spec).map(function (part, i) { return i % 2 ? part : displayText(part); }).join('');
}

/**
 * One registered coding agent as the popup lists it.
 * @param {any} agent  one entry of the provider list's `agents`
 */
export function agentRowView(agent) {
  var a = agent || {};
  var last = a.last && typeof a.last === 'object' ? a.last : null;
  var sentence = function (/** @type {unknown} */ v) { var s = String(v || ''); return s ? s.charAt(0).toUpperCase() + s.slice(1) + (s.slice(-1) === '.' ? '' : '.') : ''; };
  /** @type {{ kind: string, text: string }} */
  var status = { kind: '', text: 'Not checked yet. Press Check to start it and see whether it is signed in.' };
  if (a.running) status = { kind: '', text: 'Running a check…' };
  else if (last) {
    status = {
      kind: last.failure ? 'error' : last.signedIn === true ? 'ok' : last.signedIn === false || last.authenticated === false ? 'warn' : '',
      text: sentence(last.message) || (last.ok ? 'The agent answered.' : 'The check did not finish.'),
    };
  }
  var info = last && last.agent && typeof last.agent === 'object' ? last.agent : null;
  var methods = last && !last.failure && last.signedIn !== true && Array.isArray(last.authMethods) ? last.authMethods : [];
  return {
    id: String(a.id || ''),
    name: String(a.name || a.commandText || 'Agent'),
    commandText: String(a.commandText || ''),
    source: a.custom ? 'Typed command' : 'From the provider list',
    variables: Array.isArray(a.envNames) && a.envNames.length ? a.envNames.join(', ') : null,
    missing: a.program ? null : 'Its program is not installed on the machine the proxy runs on.' + (a.install ? ' Install it with: ' + a.install : ''),
    blocked: a.blocked ? 'Typed commands are turned off, so this agent will not start. To allow them, run "teamclaude acp custom on" on the machine the proxy runs on.' : null,
    downloads: a.downloads === true ? 'Downloads a package from the internet each time it starts.' : null,
    running: typeof a.running === 'string' && a.running ? a.running : null,
    status: status,
    version: info ? [info.title || info.name, info.version].filter(function (v) { return !!v; }).join(' ') : '',
    // A method the agent runs itself can be started from here. A terminal one
    // is a command the owner runs: it is shown, never sent.
    methods: methods.filter(function (/** @type {any} */ m) { return !!m && typeof m.id === 'string' && !!m.id; }).map(function (/** @type {any} */ m) {
      return { id: m.id, name: String(m.name || m.id), description: String(m.description || ''), terminal: m.type === 'terminal' };
    }),
  };
}

/** How long the Quota page's banner says a Codex account got a new reset credit. */
export const RESET_ALERT_NEW_MS = 7 * 24 * 60 * 60 * 1000;

/** How long an action's result stays above its account card. */
export const CARD_NOTE_MAX_AGE_MS = 60 * 1000;

/** What a window's meter says in place of a figure once it has reset unread. A page constant too: see SHARED_CONSTS. */
export const WINDOW_RESET_TEXT = 'Reset · not read since';

/** What a reset with no readable verdict says. A page constant too: see SHARED_CONSTS. */
export const REDEEM_UNCERTAIN_TEXT = 'no answer to the reset; it may still have gone through. Refresh quota to check before trying again.';

const SHARED_HELPERS = [
  subscriptionStatus, displayText, resetCalendar,
  scopedWeeklyRows, withSeenAt, accountTokens, modelLabel, recentModelLabels, providerLabel, thresholdBadgeText, accountBadges, sessionRows, sessionPinsText, filterSessionRows, sortRows, uniqSorted,
  switchRequest, switchOutcome, accountControlRequest, accountControlOutcome, thresholdRequest, thresholdPercentText, thresholdOutcome, routeRows, refusedUpstream, problems, usageFor,
  probeIntervalOptions, probeIntervalRequest, probeIntervalOutcome, instanceNameRequest, instanceNameOutcome, instanceAddressRequest, instanceAddressOutcome, linkSelfWithAddress, selfInstanceLabel, updateRequest, updateRowView, updateOutcome,
  passwordLoginRequest, passwordLoginOutcome, dashboardLoginRequest, dashboardLoginOutcome,
  outsideSpendHideRequest, outsideSpendHideOutcome, outsideSpendText, forecastText, fleetForecastText, showSessionRow, showWeeklyRow, callerCan, callerNotice, cardNoteKey, accountEmailLine, cardNoteFor, backendQuotaRows,
  canRefreshQuota, refreshQuotaRequest, refreshQuotaOutcome, lastQuotaReadAt, quotaProbeNote, refreshQuotaButtonState, accountNotes, probeRetryAt, clockText, creditText,
  heldResetKinds, heldResetCredits, resetOffered, resetRequest, resetClearsText, resetGrantRows, resetDefaultGrant, resetSummaryLines, resetConfirmLines, resetRedeemOutcome,
  codexResetsLeft, codexResetsSummary, canRedeemReset, redeemResetRequest, redeemResetOutcome, resetClickStep,
  codexResetExpiry, shortDate, resetsLeftText, resetCreditAlerts,
  meterTone, quotaMeter, exhaustedMeter, fableLabel, statesWindows, accountMeters, accountQuotaExhausted, poolSummary, accountGroup, groupLabel, providerTabs,
  servingOnExtraUsage, fmtUntil, resolveSwitchThreshold, resolveFleetThreshold, resolveMaxUsage, accountState, sharedUsage, sharedLimitReached, resetPlan, overviewFleet, trafficScale, requestStrip,
  homeClock, homeWhen, homeDayPart, homeSignedOut, homeGroups, homeHeadline, homeAlert, homeRunout, homePct, homeBroken, homeUsage, homeMoney, homeCost, homeAccountRow, homePoolRow, homeEvents,
  accountStatusText, accountInState, accountFilter, accountCard, isCurrentAccount, quotaCell, quotaRow, quotaLabel, quotaSignIn, nextQuotaSort, quotaSection, parseTs, fmtAgo,
  mergeLogEvents, filterLogEvents, logEventFailed, logStatusChip, logSearchMatch, logTime, logRow, logEventClient, logEventTone, logReading, logCountText,
  providerTone, needsSignIn, fileSignInHint, isLoopbackHost, signInRequest, signInPlan, signInStatusOutcome, removeRequest, removeOutcome,
  clientKeyRequest, clientKeyOutcome, clientKeySetup, clientKeyCheckOutcome,
  connectRequest, connectRowView, connectOutcome,
  peerLinkRequest, peerLinkOutcome, peerTestOutcome, linkSelfOptions, linkBackNotice, instanceLink, parseInstanceLink, linkAddMissing,
  accountSyncRequest, accountSyncUser, accountSyncOwnMode, accountSyncMembers, accountSyncLine, peerSyncCell, accountSyncApprovalHref, accountSyncSignInOutcome, accountSyncCancelOutcome, accountSyncOutcome,
  fmtTokens, fmtUsd, fmtUsdShort, niceCeil, insightsRangeText, spansYears, insightsChange, insightsBucketLabel, insightsSeries, stackSeries, seriesStats, recordedFrom, insightsDayKey, bucketAt, labelStep, pricedRequests, cacheHitRate, peakBucket, providerRows, topModels, fleetMissingText,
  costEstimated, sinceText, insightsTotals, runningTotals, rollingAverage, insightsTrend, calendarNote, insightsHeadline, importedText, accountKey, accountLabel, insightsPace, monthTotals, calendarGrid, breakdownRows,
  orDayLabel, openRouterView, openRouterKeyRequest,
  builtinProviders, providersRequest, providerCatalog, providerCatalogNotice, providerTiles, providerSearch,
  providerKindText, backendKeyRequest, backendKeyOutcome, acpRequest, acpFailText, acpPrepareView, agentRowView, commandDisplay,
].map(fn => fn.toString()).join('\n\n');

// The constants ride along: `problems` closes over the thresholds and
// `accountBadges` over the reset-credit cut-off, so a page without them would
// ReferenceError on first render. The same goes for the two tables
// `thresholdBadgeText` reads. They follow the STARVED pair so the page's
// constants stay in one block ahead of the helpers that use them.
const SHARED_CONSTS = [
  `var STARVED_MIN = ${STARVED_MIN};`,
  `var STARVED_LIST_MAX = ${STARVED_LIST_MAX};`,
  `var RESET_LIMIT_LABELS = ${JSON.stringify(RESET_LIMIT_LABELS)};`,
  `var RESET_KIND_LABELS = ${JSON.stringify(RESET_KIND_LABELS)};`,
  `var RESET_CREDIT_MAX_AGE_MS = ${RESET_CREDIT_MAX_AGE_MS};`,
  `var CREDIT_EXPIRY_WINDOW_MS = ${CREDIT_EXPIRY_WINDOW_MS};`,
  `var RESET_ALERT_NEW_MS = ${RESET_ALERT_NEW_MS};`,
  `var THRESHOLD_BUCKET_KEYS = ${JSON.stringify(THRESHOLD_BUCKET_KEYS)};`,
  `var THRESHOLD_BUCKET_LABELS = ${JSON.stringify(THRESHOLD_BUCKET_LABELS)};`,
  `var USAGE_VIEWS = ${JSON.stringify(USAGE_VIEWS)};`,
  `var CARD_NOTE_MAX_AGE_MS = ${CARD_NOTE_MAX_AGE_MS};`,
  `var WINDOW_RESET_TEXT = ${JSON.stringify(WINDOW_RESET_TEXT)};`,
  `var REDEEM_UNCERTAIN_TEXT = ${JSON.stringify(REDEEM_UNCERTAIN_TEXT)};`,
  `var LOG_KINDS = ${JSON.stringify(LOG_KINDS)};`,
  `var ACCOUNT_STATES = ${JSON.stringify(ACCOUNT_STATES)};`,
  `var LOG_CAP = ${EVENT_LOG_CAPACITY};`,
  `var CLIENT_KEY_FAILED = ${JSON.stringify(CLIENT_KEY_FAILED)};`,
  `var PEER_LINK_FAILED = ${JSON.stringify(PEER_LINK_FAILED)};`,
  `var INSTANCE_LINK_SCHEMES = ${JSON.stringify(INSTANCE_LINK_SCHEMES)};`,
  `var ACCOUNT_SYNC_FAILED = ${JSON.stringify(ACCOUNT_SYNC_FAILED)};`,
].join('\n');

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>TeamRouter</title>
<link rel="icon" type="image/svg+xml" href="${logoDataUrl()}">
<style>
  @font-face { font-family: "Archivo"; font-style: normal; font-weight: 100 900; font-display: swap; src: url("data:font/woff2;base64,${ARCHIVO_WOFF2_BASE64}") format("woff2"); }
  :root {
    color-scheme: dark;
    --bg: #121417; --side: #0d0f11; --panel: #191c20; --panel2: #20242a; --line: #2a2f35; --line2: #444b54; --track: #262a30;
    --text: #eceef0; --dim: #b4bac1; --faint: #959ca4; --accent: #4ea3e0; --accent-bg: rgba(78,163,224,.14);
    --ok: #1fae78; --warn: #e0a42a; --bad: #ef5a4e; --fill: #c4c9cf;
    --scrim: rgba(0,0,0,.55);
    --topbar-h: 56px;
    --sans: "Archivo", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    --mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
    --claude: #e0896a; --codex: #2bb88f; --grok: #6cb6c9; --backend: #a58bf0;
    /* Insights charts. Separate from the provider colours above, which are
       tuned for text and dots: a filled area needs a darker, validated step of
       the same hue, and a series palette whose neighbours stay apart for
       colour-blind readers. */
    --ip-claude: #d95926; --ip-codex: #199e70; --ip-grok: #2c8fa8; --ip-backend: #9085e9;
    --ik-cacheRead: #3987e5; --ik-cacheWrite: #c98500; --ik-input: #d55181; --ik-output: #008300;
    --is1: #3987e5; --is2: #d95926; --is3: #199e70; --is4: #c98500; --is5: #d55181; --is6: #008300; --is7: #9085e9; --is8: #e66767; --is-imported: #45c4d6;
    --igrid: #22262b; --iaxis: #3a4048;
  }
  :root[data-theme="light"] {
    color-scheme: light;
    --bg: #f3f4f1; --side: #e7e9e6; --panel: #ffffff; --panel2: #eef0ec; --line: #d9dcd6; --line2: #b9beb6; --track: #e4e7e2;
    --text: #14171a; --dim: #454b52; --faint: #5f656d; --accent: #155f96; --accent-bg: rgba(43,134,201,.12);
    --ok: #0f7a52; --warn: #8a5c00; --bad: #b8302a; --fill: #5f656d;
    --scrim: rgba(10,12,14,.4);
    --claude: #b8572f; --codex: #0b7d5f; --grok: #1f6f86; --backend: #7a52cc;
    --ip-claude: #eb6834; --ip-codex: #1baf7a; --ip-grok: #3aa3bd; --ip-backend: #6250d6;
    --ik-cacheRead: #2a78d6; --ik-cacheWrite: #eda100; --ik-input: #e87ba4; --ik-output: #008300;
    --is1: #2a78d6; --is2: #eb6834; --is3: #1baf7a; --is4: #eda100; --is5: #e87ba4; --is6: #008300; --is7: #6250d6; --is8: #e34948; --is-imported: #0c8798;
    --igrid: #eceee9; --iaxis: #c9cdc6;
  }
  * { box-sizing: border-box; margin: 0; }
  body { background: var(--bg); color: var(--text); font: 14px/1.5 var(--sans); -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; }
  button { font: inherit; }
  .shell { display: grid; grid-template-columns: 232px minmax(0, 1fr); min-height: 100vh; }
  .side { background: var(--side); border-right: 1px solid var(--line); padding: 20px 16px; display: flex; flex-direction: column; gap: 20px; position: sticky; top: 0; height: 100vh; overflow-y: auto; }
  .brand { display: flex; align-items: center; gap: 10px; color: var(--text); font-weight: 700; font-size: 16px; letter-spacing: -.01em; }
  .brand svg { width: 28px; height: 28px; flex: none; }
  #nav { display: grid; gap: 2px; }
  /* A page is a group of the old pages, so each entry says what it holds. */
  .navbtn { display: grid; grid-template-columns: 20px minmax(0, 1fr) auto; align-items: center; column-gap: 10px; width: 100%; font-size: 14px; font-weight: 500; text-align: left; padding: 8px 10px; border: 0; border-radius: 6px; background: transparent; color: var(--dim); cursor: pointer; }
  .navbtn svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
  .navhint { grid-column: 2 / 4; font-size: 12px; font-weight: 400; color: var(--faint); }
  .navbtn:hover { background: color-mix(in srgb, var(--panel) 60%, transparent); color: var(--text); }
  .navbtn.sel { background: var(--panel); color: var(--text); font-weight: 600; box-shadow: inset 0 0 0 1px var(--line); }
  .navbtn:focus-visible, .ptab:focus-visible, .themebtn:focus-visible, #menuBtn:focus-visible, .closemenu:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  .count { font: 600 11px/16px var(--mono); min-width: 20px; padding: 0 6px; border: 1px solid var(--line2); border-radius: 999px; background: var(--panel2); color: var(--dim); text-align: center; font-variant-numeric: tabular-nums; }
  .count.bad { background: var(--bad); border-color: var(--bad); color: #fff; }
  /* The tabs under a page's title: the old pages that page holds. */
  .ptabs { display: flex; gap: 4px; margin: 0 0 20px; border-bottom: 1px solid var(--line); overflow-x: auto; scrollbar-width: none; }
  .ptab { display: inline-flex; align-items: center; gap: 8px; font-size: 14px; font-weight: 500; padding: 8px 12px 10px; border: 0; border-radius: 0; background: none; color: var(--dim); cursor: pointer; white-space: nowrap; }
  .ptab:hover { color: var(--text); }
  .ptab.sel { color: var(--text); font-weight: 600; box-shadow: inset 0 -2px 0 var(--text); }
  .themebtn { align-self: flex-start; padding: 6px 10px; border: 1px solid var(--line2); border-radius: 6px; background: transparent; color: var(--text); font-size: 13px; cursor: pointer; }
  .themebtn:hover { background: var(--panel); }
  .topbar, #scrim, .closemenu { display: none; }
  #instances { display: flex; flex-direction: column; gap: 4px; }
  #instances label { font-size: 12px; color: var(--faint); }
  #instances select { width: 100%; font-size: 13px; }
  #instanceNote { font-size: 12px; margin: 8px 0; color: var(--dim); }
  .sidefoot { margin-top: auto; padding-top: 14px; border-top: 1px solid var(--line); display: flex; flex-direction: column; gap: 10px; font-size: 12px; color: var(--faint); }
  .content { padding: 22px 28px 40px; min-width: 0; }
  .wrap { max-width: 1260px; margin: 0 auto; }
  .top { margin-bottom: 14px; }
  h1 { font-size: 20px; line-height: 1.3; }
  h2 { font-size: 13px; color: var(--dim); text-transform: uppercase; letter-spacing: .06em; margin: 22px 0 8px; }
  .sub { color: var(--dim); margin-top: 2px; }
  .sub b { color: var(--text); font-weight: 600; }
  .tabs { display: flex; gap: 6px; flex-wrap: wrap; margin: 0 0 16px; }
  .tab { display: flex; align-items: center; gap: 8px; font-size: 13px; padding: 5px 12px; border-radius: 8px; border: 1px solid var(--line); background: var(--panel); color: var(--dim); cursor: pointer; }
  .tab:hover { color: var(--text); }
  .tab.sel { color: var(--text); border-color: var(--accent); background: var(--accent-bg); }
  .bar i { display: block; height: 100%; border-radius: 3px; background: var(--ok); }
  .bar i.warn { background: var(--warn); }
  .bar i.bad { background: var(--bad); }
  .more { font-size: 12px; background: none; border: 0; padding: 0; color: var(--accent); cursor: pointer; }
  /* The Quota page: one ledger per provider. Meters are neutral and colour
     means trouble, so a healthy bar takes --fill and only a low or spent one
     takes amber or red. Type steps are 12, 13, 15, 18 and 24px. */
  #page-quota { container-type: inline-size; }
  /* Read out, not drawn: the action column's header names the column for a screen reader. */
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  .q-sec { margin-top: 40px; }
  .q-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; }
  .q-head h2 { display: flex; align-items: center; gap: 8px; margin: 0; font-size: 18px; line-height: 1.3; font-weight: 600; color: var(--text); text-transform: none; letter-spacing: 0; }
  .q-head p { margin: 0; color: var(--dim); font-size: 13px; }
  .q-pools { display: grid; grid-template-columns: repeat(var(--n), minmax(0, 260px)); gap: 40px; margin: 16px 0 8px; padding: 16px 0 20px; border-top: 1px solid var(--line); }
  .q-pl { font-size: 12px; color: var(--dim); }
  .q-pf { font-family: var(--mono); font-variant-numeric: tabular-nums; font-size: 24px; font-weight: 600; letter-spacing: -.02em; line-height: 1.2; margin: 4px 0 8px; }
  .q-pf span + span { font: 400 13px var(--sans); color: var(--dim); letter-spacing: 0; }
  .q-pn { font-size: 12px; color: var(--faint); margin-top: 8px; }
  .q-bar { display: block; height: 4px; background: var(--track); border-radius: 2px; overflow: hidden; }
  .q-bar i { display: block; height: 100%; background: var(--fill); border-radius: 2px; }
  .q-bar i.warn { background: var(--warn); }
  .q-bar i.bad { background: var(--bad); }
  .q-poolbar { height: 8px; margin: 24px 0 0; }
  .q-hist { display: flex; align-items: flex-end; gap: 2px; height: 32px; border-bottom: 1px solid var(--line2); }
  .q-hist i { flex: 1; max-width: 14px; background: var(--fill); border-radius: 1px 1px 0 0; }
  .q-hist i.warn { background: var(--warn); }
  .q-hist i.bad { background: var(--bad); }
  .q-table { --cols: minmax(240px, 2fr) repeat(var(--n), minmax(136px, 1fr)) minmax(168px, 1fr) var(--act); }
  .q-tr { display: grid; grid-template-columns: var(--cols); column-gap: 20px; align-items: start; padding: 12px; border-bottom: 1px solid var(--line); }
  .q-thead { padding-top: 8px; padding-bottom: 8px; border-bottom-color: var(--line2); }
  .q-th { font-size: 12px; color: var(--dim); }
  .q-th button { border: 0; background: none; padding: 0; color: inherit; font-size: 12px; cursor: pointer; }
  .q-th button:hover, .q-th[aria-sort="ascending"] button, .q-th[aria-sort="descending"] button { color: var(--text); }
  .q-th.num { padding-left: 48px; }
  .q-row:hover { background: var(--panel); }
  .q-row.is-current { box-shadow: inset 2px 0 0 var(--text); }
  .q-row.needs-signin { outline: 2px solid var(--warn); outline-offset: -2px; border-radius: 6px; }
  .q-warn { font-size: 12px; line-height: 18px; color: var(--warn); margin: 4px 0 0 20px; overflow-wrap: anywhere; }
  .q-warn strong { font-weight: 600; }
  .q-row.is-spent .q-mtr:not(.bad) .q-mp { color: var(--faint); }
  .q-row.is-spent .q-mtr:not(.bad) .q-bar i { background: var(--line2); }
  .q-line { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; min-width: 0; }
  .q-name { position: relative; flex: 0 1 auto; min-width: 0; max-width: 100%; border: 0; background: none; padding: 0 0 0 20px; color: var(--text); font-size: 13px; text-align: left; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .q-name::before { content: ""; position: absolute; left: 4px; top: 50%; width: 6px; height: 6px; margin-top: -4px; border-right: 1.5px solid var(--faint); border-bottom: 1.5px solid var(--faint); transform: rotate(-45deg); transition: transform .16s ease-out; }
  .q-name[aria-expanded="true"]::before { transform: rotate(45deg); }
  .q-name:hover { text-decoration: underline; text-underline-offset: 3px; }
  .q-name:focus-visible, .q-email:focus-visible, .q-th button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .q-email { display: block; height: auto; min-height: 24px; max-width: calc(100% - 20px); margin: 4px 0 0 20px; border: 0; padding: 2px 0; background: none; color: var(--accent); font-size: 12px; text-align: left; white-space: normal; overflow-wrap: anywhere; cursor: pointer; }
  .q-email-mask { margin-right: 8px; color: var(--dim); filter: blur(3px); user-select: none; }
  .q-chip { font-size: 12px; line-height: 18px; padding: 0 8px; border-radius: 4px; border: 1px solid var(--line2); color: var(--dim); white-space: nowrap; }
  .q-chip.current, .q-chip.drain { color: var(--text); border-color: var(--dim); }
  .q-chip.throttled, .q-chip.cordoned { color: var(--warn); border-color: color-mix(in srgb, var(--warn) 50%, transparent); }
  .q-chip.error, .q-chip.exhausted, .q-chip.disabled, .q-chip.billing { color: var(--bad); border-color: color-mix(in srgb, var(--bad) 50%, transparent); }
  .q-sub, .q-useinline, .q-acct .cardnote { font-size: 12px; color: var(--faint); margin: 4px 0 0 20px; }
  .q-sub.bad { color: var(--bad); }
  .q-useinline { display: none; }
  .q-mtr { display: grid; grid-template-columns: 76px minmax(0, 1fr); column-gap: 8px; align-items: center; }
  .q-ml { display: none; grid-column: 1 / -1; font-size: 12px; color: var(--dim); margin-bottom: 4px; }
  .q-ml.own { display: block; }
  .q-mp { font-size: 13px; text-align: right; }
  .q-mr { grid-column: 2; font-size: 12px; color: var(--faint); margin-top: 4px; white-space: nowrap; }
  .q-mtr.warn .q-mp { color: var(--warn); }
  .q-mtr.bad .q-mp { color: var(--bad); }
  .q-mtr.bad .q-mr { color: var(--text); }
  .q-none, .q-text { font-size: 13px; color: var(--faint); }
  .q-use { font-size: 13px; }
  .q-use .mono, .q-useinline { font-family: var(--mono); font-variant-numeric: tabular-nums; white-space: nowrap; }
  .q-use div + div { font-size: 12px; color: var(--faint); margin-top: 4px; }
  .q-act { display: flex; flex-direction: column; align-items: flex-end; gap: 4px; }
  .q-act:empty { display: none; }
  .q-act .btn, .q-fold .btn, .q-dact .btn { font-size: 13px; line-height: 20px; padding: 4px 12px; border-radius: 4px; }
  #page-quota .q-act .btn { background: transparent; border-color: transparent; color: var(--accent); padding-left: 8px; padding-right: 8px; filter: none; }
  #page-quota .q-act .btn:hover { background: var(--panel2); border-color: var(--line2); color: var(--accent); }
  #page-quota .q-act .btn:disabled { color: var(--dim); }
  #page-quota .q-act .btn.danger, #page-quota .q-act .btn.danger:hover { background: transparent; border-color: var(--bad); color: var(--bad); }
  .q-resets { font-size: 12px; color: var(--faint); }
  .q-fold { padding: 12px; border-bottom: 1px solid var(--line); font-size: 13px; color: var(--dim); }
  .q-foldc { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; }
  .q-fold .btn { margin-left: auto; }
  .q-drawer { padding: 20px 12px 24px 32px; border-bottom: 1px solid var(--line); background: var(--panel); }
  .q-detail { display: grid; gap: 20px; }
  .q-dmeters { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 24px; }
  .q-bml { font-size: 12px; color: var(--dim); }
  .q-bmp { font-size: 24px; font-weight: 600; letter-spacing: -.02em; line-height: 1.2; margin: 4px 0 8px; }
  .q-bmp span { font: 400 13px var(--sans); color: var(--dim); letter-spacing: 0; }
  .q-bm .q-bar { height: 6px; }
  .q-bmr { font-size: 12px; color: var(--faint); margin-top: 8px; }
  .q-bmr span { display: block; }
  .q-bm.warn .q-bmp { color: var(--warn); }
  .q-bm.bad .q-bmp { color: var(--bad); }
  .q-bm.bad .q-bmr { color: var(--text); }
  .q-facts { display: grid; grid-template-columns: 128px minmax(0, 1fr); gap: 8px 16px; margin: 0; font-size: 13px; }
  .q-facts dt { color: var(--dim); }
  .q-facts dd { margin: 0; max-width: 65ch; }
  .q-facts dd.bad { color: var(--bad); }
  .q-facts dd.warn { color: var(--warn); }
  .q-dact { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .q-dact .link { margin-left: 8px; font-size: 13px; background: none; border: 0; padding: 0; color: var(--accent); cursor: pointer; }
  .q-dact .link:hover { text-decoration: underline; }
  #resetAlerts .ok { background: var(--panel); border-color: var(--line); color: var(--text); }
  @media (prefers-reduced-motion: reduce) { .q-name::before { transition: none; } }
  .meter .mt { display: flex; justify-content: space-between; align-items: baseline; gap: 6px; font-size: 12px; color: var(--dim); }
  .meter .mt b { color: var(--text); font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .meter .mt b.warn { color: var(--warn); } .meter .mt b.bad { color: var(--bad); } .meter .mt b.ok { color: var(--ok); }
  .bar { height: 6px; background: var(--track); border-radius: 3px; overflow: hidden; margin: 5px 0 4px; }
  .meter .rs { font-size: 11px; color: var(--dim); min-height: 16px; }
  .meter.none { color: var(--dim); font-size: 12px; opacity: .55; }
  .btn { font-size: 12px; padding: 4px 10px; border-radius: 6px; border: 1px solid var(--line); background: var(--panel2); color: var(--text); cursor: pointer; white-space: nowrap; }
  .btn:hover { border-color: var(--accent); color: var(--accent); }
  .btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  .btn.primary:hover { color: #fff; filter: brightness(1.08); }
  .btn:disabled { opacity: .5; cursor: default; }
  .empty { color: var(--dim); padding: 18px 16px; }
  .card { background: var(--panel); border: 1px solid var(--line); border-radius: 14px; padding: 12px 16px; margin-bottom: 10px; }
  .row { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
  .name { font-weight: 600; }
  .tag { font-size: 12px; color: var(--dim); }
  .badge { font-size: 11px; line-height: 18px; padding: 0 7px; border-radius: 999px; border: 1px solid var(--line); white-space: nowrap; }
  .badge.active { color: var(--ok); border-color: var(--ok); }
  .badge.throttled, .badge.cordoned { color: var(--warn); border-color: var(--warn); }
  .badge.error, .badge.exhausted, .badge.disabled { color: var(--bad); border-color: var(--bad); }
  .badge.current { color: var(--accent); border-color: var(--accent); }
  .badge.provider { color: var(--text); }
  .badge.provider.anthropic { color: var(--claude); border-color: var(--claude); }
  .badge.provider.codex { color: var(--codex); border-color: var(--codex); }
  .badge.provider.grok { color: var(--grok); border-color: var(--grok); }
  /* One colour per provider family (providerTone), on its dot, its section
     and its sign-in button, so a Claude login and a ChatGPT one never look alike. */
  .pdot { width: 9px; height: 9px; border-radius: 50%; display: inline-block; flex: none; background: var(--backend); }
  .pdot.claude { background: var(--claude); } .pdot.codex { background: var(--codex); } .pdot.grok { background: var(--grok); }
  .pcard.claude { border-left: 3px solid var(--claude); }
  .pcard.codex { border-left: 3px solid var(--codex); }
  .pcard.grok { border-left: 3px solid var(--grok); }
  .pcard.backend { border-left: 3px solid var(--backend); }
  .btn.claude { color: var(--claude); border-color: var(--claude); background: color-mix(in srgb, var(--claude) 12%, transparent); }
  .btn.codex { color: var(--codex); border-color: var(--codex); background: color-mix(in srgb, var(--codex) 12%, transparent); }
  .btn.grok { color: var(--grok); border-color: var(--grok); background: color-mix(in srgb, var(--grok) 12%, transparent); }
  .btn.claude:hover, .btn.codex:hover, .btn.grok:hover { filter: brightness(1.15); }
  .btn.claude:hover { color: var(--claude); border-color: var(--claude); } .btn.codex:hover { color: var(--codex); border-color: var(--codex); }
  .btn.grok:hover { color: var(--grok); border-color: var(--grok); }
  .btn.rm { min-width: 112px; }
  .btn.danger { color: var(--bad); border-color: var(--bad); background: var(--panel); }
  .btn.danger:hover { color: #fff; background: var(--bad); border-color: var(--bad); }
  .addbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 0 0 14px; }
  .addbar .lbl { color: var(--dim); font-size: 13px; margin-right: 2px; }
  .addbar .btn { font-size: 13px; padding: 6px 14px; display: inline-flex; align-items: center; gap: 8px; }
  /* The table is wider than a phone; it scrolls inside its card rather than
     running past the card's edge with the row's buttons out of reach. */
  .pcard { background: var(--panel); border: 1px solid var(--line); border-radius: 14px; padding: 4px 6px; margin-bottom: 18px; overflow-x: auto; }
  .phead { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin: 22px 0 8px; }
  .phead h2 { margin: 0; display: flex; align-items: center; gap: 8px; }
  .phead .tag { flex: 1 1 200px; }
  .signin { background: var(--panel); border: 1px solid var(--line); border-radius: 14px; padding: 14px 16px; margin: 0 0 16px; }
  .signin.claude { border-color: var(--claude); } .signin.codex { border-color: var(--codex); } .signin.grok { border-color: var(--grok); }
  .signin .code { font: 600 18px var(--mono); letter-spacing: 2px; }
  .signin .sh { display: flex; align-items: center; gap: 8px; font-weight: 600; margin-bottom: 10px; }
  .signin .sh .sp { flex: 1; }
  .signin ol { margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 10px; }
  .signin .line { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-top: 6px; }
  .signin input { flex: 1 1 260px; min-width: 0; font: inherit; font-size: 12px; padding: 5px 8px; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); color: var(--text); }
  .signin a.btn { text-decoration: none; display: inline-block; }
  .signin .st { font-size: 12px; color: var(--dim); margin-top: 10px; }
  .signin .st.ok { color: var(--ok); } .signin .st.warn { color: var(--warn); } .signin .st.error { color: var(--bad); }
  .ckeys .ckh { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; margin-bottom: 8px; }
  .ckeys .ckh .hint { margin-left: 0; }
  .ckeys form { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin: 0; }
  .ckeys input, .ckeys textarea { flex: 1 1 260px; min-width: 0; font: inherit; font-size: 12px; padding: 5px 8px; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); color: var(--text); }
  .ckeys textarea { width: 100%; box-sizing: border-box; resize: vertical; font-family: var(--mono); white-space: pre; }
  .ckeys .issued { border: 1px solid var(--accent); border-radius: 8px; padding: 10px 12px; margin-top: 10px; display: flex; flex-direction: column; gap: 6px; }
  .ckeys .issued .line { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .ckeys .issued .lbl { font-size: 12px; color: var(--dim); margin-top: 4px; }
  .ckeys .st { font-size: 12px; color: var(--dim); }
  .ckeys .st.ok { color: var(--ok); } .ckeys .st.warn { color: var(--warn); } .ckeys .st.error { color: var(--bad); }
  .ckeys table { margin-top: 8px; }
  /* Show details and Revoke stack on a phone; keep them apart there too. */
  .ckeys td .btn + .btn { margin-top: 4px; }
  .connect .crow { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; padding: 8px 0; border-top: 1px solid var(--line); }
  .connect .crow .who { flex: 1 1 220px; min-width: 0; }
  .connect .crow .hint { display: block; margin: 2px 0 0; overflow-wrap: anywhere; }
  .connect .cfoot { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 8px; }
  /* The Linked instances card reuses the client-key look, with its form as labelled rows. */
  .links { margin-top: 16px; }
  .links form, #linkBackFields { display: flex; flex-direction: column; flex-wrap: nowrap; align-items: stretch; gap: 6px; }
  .links form { margin-top: 12px; }
  .links .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .links .row > label { flex: 0 0 200px; font-size: 12px; color: var(--dim); }
  .links .row > .btn { flex: none; }
  /* An address has no spaces to break at; on a phone it would push Remove off the card. */
  .links td.addr { word-break: break-all; }
  .links td .btn + .btn { margin-top: 4px; }
  .links .check { display: flex; gap: 8px; align-items: center; font-size: 12px; margin-top: 4px; }
  .links .check input { flex: none; margin: 0; }
  .links .sub2 { font-size: 12px; font-weight: 600; margin-top: 4px; }
  .links .syncline { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; margin-top: 10px; }
  .links .syncline .when { font-size: 12px; color: var(--dim); }
  .links .row.acts { margin-top: 10px; }
  .links ol { margin: 6px 0 0; padding-left: 20px; font-size: 13px; }
  .links ol li + li { margin-top: 6px; }
  .links .issued .line input { flex: 1 1 220px; min-width: 0; }
  .links td.sync .btn { margin-left: 6px; }
  .upd .ckh .btn { margin-left: auto; }
  .upd code { font: 12px var(--mono); overflow-wrap: anywhere; }
  .upd td.us { overflow-wrap: anywhere; }
  /* A machine's name and version stay on one line; the status is what wraps. */
  #updList td.um, #updList td.uv { white-space: nowrap; }
  .upd pre.log { max-height: 180px; overflow: auto; margin: 6px 0 0; padding: 8px; border: 1px solid var(--line); border-radius: 6px; background: var(--bg); color: var(--text); font: 12px/1.5 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; }
  .upd .st + .btn, .upd .st + .st { margin-left: 8px; }
  /* The store of your own instances, under the callback.net controls. */
  .links .ownsync { margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--line); }
  .links .ownsync .hint { margin: 4px 0 0; }
  .links .ownsync .cluster { margin-top: 12px; }
  .links .ownsync .cluster input { flex: 1 1 220px; min-width: 0; font: inherit; font-size: 12px; padding: 5px 8px; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); color: var(--text); }
  .links ul.members { list-style: none; margin: 8px 0 0; padding: 0; font-size: 12px; }
  .links ul.members li { padding: 2px 0; }
  .links .ownsync select { flex: 0 1 220px; min-width: 0; font: inherit; font-size: 12px; padding: 5px 8px; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); color: var(--text); }
  .links .own { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--line); font-size: 12px; color: var(--dim); }
  .badge.extra-usage { color: var(--warn); border-color: var(--warn); }
  .badge.extra-usage.billing { color: var(--bad); border-color: var(--bad); }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; padding: 7px 10px; font-variant-numeric: tabular-nums; vertical-align: top; }
  th { color: var(--dim); font-size: 12px; font-weight: 500; border-bottom: 1px solid var(--line); white-space: nowrap; }
  td { border-bottom: 1px solid var(--line); }
  tr:last-child td { border-bottom: none; }
  td.num, th.num { text-align: right; }
  td .btn + .btn { margin-left: 6px; }
  .usage { color: var(--dim); font-size: 12px; }
  .blocked { color: var(--warn); font-size: 12px; }
  #note { font-size: 12px; margin: 8px 0; display: none; }
  #note.ok, .cardnote.ok { color: var(--ok); } #note.warn, .cardnote.warn { color: var(--warn); } #note.error, .cardnote.error { color: var(--bad); }
  .cardnote { font-size: 12px; }
  #caller { font-size: 12px; margin: 8px 0; color: var(--dim); }
  .filters { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; padding: 8px 10px; border-bottom: 1px solid var(--line); }
  .filters label, .filters select { min-width:0; max-width:100%; }
  .filters label { color: var(--dim); font-size: 12px; display: flex; align-items: center; gap: 6px; }
  select { background: var(--bg); border: 1px solid var(--line); border-radius: 6px; color: var(--text); font: inherit; font-size: 12px; padding: 4px 8px; }
  .hint { color: var(--dim); font-size: 12px; margin-left: auto; }
  p.hint { margin: 8px 0 0; }
  .actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin: 8px 0 16px; }
  .actions button, .chip { font-size: 12px; padding: 4px 10px; border-radius: 999px; border: 1px solid var(--line); background: transparent; color: var(--dim); cursor: pointer; }
  .actions button:hover, .chip:hover { color: var(--text); border-color: var(--text); }
  .actions button:disabled { opacity: .5; cursor: default; }
  .actions button.sel, .chip.sel { color: var(--text); border-color: var(--accent); background: var(--accent-bg); }
  .actions .lbl { color: var(--dim); font-size: 12px; }
  .thr { display: flex; align-items: center; gap: 6px; font-size: 13px; max-width: 100%; }
  .thr input { width: 80px; font: inherit; font-size: 13px; padding: 4px 8px; text-align: right; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); color: var(--text); }
  .thr input.name { width: 170px; text-align: left; }
  .thr input.addr { width: 220px; min-width: 0; flex: 0 1 auto; text-align: left; }
  .setting { display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
  .setting + .setting { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--line); }
  .setting .tag { display: block; }
  th.sortable { cursor: pointer; user-select: none; }
  th.sortable:hover { color: var(--text); }
  td.dim { color: var(--dim); }
  .ok { color: var(--ok); }
  .no { color: var(--dim); text-decoration: line-through; }
  .pin { color: var(--accent); font-size: 12px; }
  .warnt { color: var(--warn); font-size: 12px; }
  .badt { color: var(--bad); }
  .chips { display: flex; gap: 6px; flex-wrap: wrap; }
  .wrap:has(> #page-logs:not([style*="none"])) > #pageTop { display: none; }
  .lghead { display: flex; align-items: center; flex-wrap: wrap; gap: 12px 24px; margin: 8px 0 22px; }
  .lgtitle { font-size: 32px; line-height: 1.1; font-weight: 700; letter-spacing: -.03em; }
  .lgseg { display: inline-flex; gap: 2px; padding: 4px; border-radius: 12px; background: var(--panel2); border: 1px solid var(--line); }
  .lgseg button { font-size: 13.5px; font-weight: 500; padding: 7px 14px; border-radius: 9px; border: 1px solid transparent; background: transparent; color: var(--dim); cursor: pointer; }
  .lgseg button:hover { color: var(--text); }
  .lgseg button.sel { background: var(--bg); border-color: var(--line2); color: var(--text); }
  .lgcard { background: var(--panel); border: 1px solid var(--line); border-radius: 18px; overflow: hidden; margin-bottom: 10px; }
  .lgbar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 12px; padding: 18px 20px; border-bottom: 1px solid var(--line); }
  .lgsearch, .lgsel, .lgicon { height: 42px; border-radius: 10px; border: 1px solid var(--line2); background: var(--bg); color: var(--text); }
  .lgsearch { position: relative; flex: 1 1 260px; min-width: 0; display: flex; }
  .lgsearch input { flex: 1; min-width: 0; height: 100%; padding: 0 40px 0 14px; border: 0; border-radius: inherit; background: transparent; color: inherit; font: inherit; font-size: 13.5px; }
  .lgsearch input::placeholder { color: var(--faint); }
  .lgsearch svg { position: absolute; right: 13px; top: 50%; width: 17px; height: 17px; margin-top: -8.5px; fill: none; stroke: var(--dim); stroke-width: 1.8; stroke-linecap: round; pointer-events: none; }
  .lgsel { display: flex; align-items: center; gap: 8px; padding: 0 6px 0 14px; font-size: 13.5px; }
  .lgsel span { color: var(--dim); }
  .lgsel select { height: 100%; min-width: 0; max-width: 150px; border: 0; background: transparent; color: var(--text); font: inherit; font-weight: 500; cursor: pointer; }
  .lgsel select option { background: var(--panel); color: var(--text); }
  .lgacct select { max-width: 210px; }
  .lgicon { width: 42px; flex: none; display: grid; place-items: center; padding: 0; cursor: pointer; }
  .lgicon svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 1.9; stroke-linecap: round; stroke-linejoin: round; }
  .lgicon:hover, .lgsel:hover { border-color: var(--dim); }
  .lgicon.on { color: var(--warn); border-color: color-mix(in srgb, var(--warn) 55%, transparent); }
  .lgseg button:focus-visible, .lgicon:focus-visible, .lgsel:focus-within, .lgsearch:focus-within { outline: 2px solid var(--accent); outline-offset: 2px; }
  .lgsel select:focus-visible, .lgsearch input:focus-visible { outline: none; }
  .lgscroll { overflow-y: auto; max-height: max(320px, calc(100vh - 290px)); padding: 8px 0; }
  .lgscroll:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
  #logs { font: 13px/1.6 var(--mono); }
  .lgrow { display: grid; grid-template-columns: 19ch 9ch minmax(0, 23ch) minmax(0, 1fr); column-gap: 14px; align-items: baseline; padding: 4px 20px; box-shadow: inset 2px 0 0 transparent; }
  .lgrow:hover { background: color-mix(in srgb, var(--panel2) 55%, transparent); }
  .lgrow.lgfail { box-shadow: inset 2px 0 0 var(--bad); }
  .lgrow .lgwhen { color: color-mix(in srgb, var(--text) 82%, var(--panel)); white-space: nowrap; }
  .lgtag { justify-self: start; font: 600 11px/18px var(--mono); text-transform: uppercase; letter-spacing: .02em; padding: 0 6px; border-radius: 4px; background: var(--panel2); color: var(--faint); white-space: nowrap; }
  .lgtag.bad { background: color-mix(in srgb, var(--bad) 24%, transparent); color: var(--bad); }
  .lgrow .lgwho { color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .lgrow .lgrest { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 10px; min-width: 0; color: var(--dim); }
  .lgprov, .lgchip { font: 600 11.5px/18px var(--mono); padding: 0 6px; border-radius: 4px; white-space: nowrap; }
  .lgprov { font-weight: 500; border: 1px solid var(--line2); color: var(--dim); }
  .lgchip { background: var(--panel2); color: var(--dim); }
  .lgchip.ok { background: color-mix(in srgb, var(--ok) 20%, transparent); color: var(--ok); }
  .lgchip.warn { background: color-mix(in srgb, var(--warn) 20%, transparent); color: var(--warn); }
  .lgchip.bad { background: color-mix(in srgb, var(--bad) 22%, transparent); color: var(--bad); }
  .lgrow .lgmsg { color: var(--text); font-weight: 600; overflow-wrap: anywhere; min-width: 0; }
  .lgrow.t-bad .lgmsg { color: var(--bad); } .lgrow.t-warn .lgmsg { color: var(--warn); } .lgrow.t-ok .lgmsg { color: var(--ok); }
  .lgrow .lgreason { color: var(--faint); }
  .lgrow .lgprompt { flex-basis: 100%; overflow-wrap: anywhere; }
  .lgempty { padding: 28px 20px; color: var(--dim); font-family: var(--sans); }
  .lgfoot { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 4px 16px; padding: 10px 20px; border-top: 1px solid var(--line); font-size: 12px; color: var(--dim); }
  #logLive::before { content: ""; display: inline-block; width: 6px; height: 6px; border-radius: 50%; background: var(--ok); margin-right: 8px; vertical-align: 1px; }
  #logLive.paused::before { background: var(--dim); }
  #logLive.err { color: var(--bad); } #logLive.err::before { background: var(--bad); }
  @media (max-width: 760px) {
    .lghead { margin-bottom: 16px; }
    .lgtitle { font-size: 28px; }
    .lgbar { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) 42px; gap: 10px; padding: 14px; }
    .lgsearch, #logDownload { grid-column: 1 / -1; }
    #logPause { grid-column: 3; grid-row: 3; }
    .lgsel { min-width: 0; padding-left: 12px; gap: 6px; }
    .lgsel + .lgsel { grid-column: 2 / -1; }
    .lgsel.lgacct { grid-column: 1 / 3; }
    .lgsel select { flex: 1; max-width: none; }
    .lgrow { grid-template-columns: auto auto minmax(0, 1fr); column-gap: 10px; padding: 6px 14px; }
    .lgrow .lgrest { grid-column: 1 / -1; }
    .lgfoot { padding: 10px 14px; }
  }
  .plist div { border-radius: 8px; padding: 8px 12px; margin-bottom: 6px; font-size: 13px; }
  .plist .bad { background: color-mix(in srgb, var(--bad) 12%, transparent); border: 1px solid var(--bad); color: var(--bad); }
  .plist .warn { background: color-mix(in srgb, var(--warn) 12%, transparent); border: 1px solid var(--warn); color: var(--warn); }
  .plist .ok { background: color-mix(in srgb, var(--ok) 12%, transparent); border: 1px solid var(--ok); color: var(--ok); }
  #resetAlerts div { display: flex; gap: 12px; align-items: center; justify-content: space-between; }
  #resetAlerts button { flex: none; }
  #err { color: var(--bad); margin: 12px 0; display: none; }
  #problems { display: none; margin: 0 0 16px; }
  #keybox { display: none; margin: 80px auto; max-width: 420px; text-align: center; padding: 0 16px; }
  #keybox input { width: 100%; padding: 10px 12px; margin: 12px 0; background: var(--panel); border: 1px solid var(--line); border-radius: 6px; color: var(--text); font: inherit; }
  #keybox button { padding: 8px 20px; background: var(--accent); border: 0; border-radius: 6px; color: #fff; font-weight: 600; cursor: pointer; }
  #keybox input + input { margin-top: 0; }
  #keybox .or { margin: 28px 0 4px; color: var(--dim); font-size: 13px; }
  #keybox .hint { color: var(--dim); font-size: 13px; margin: 0 0 16px; }
  #keybox .kerr { color: var(--bad); font-size: 13px; min-height: 1.4em; margin: 8px 0 0; }
  .thr input.pw { width: 150px; min-width: 0; text-align: left; }
  #pwSetForm { flex-wrap: wrap; }
  /* The toolbar: the range and, with linked machines, whose usage, as two
     segmented controls, and how fresh the page is on the right. It stays at
     the top of the page while the charts scroll under it. */
  .insbar { position: sticky; top: 0; z-index: 4; display: flex; gap: 10px 14px; flex-wrap: wrap; align-items: center; padding: 8px 0 10px; margin-bottom: 4px; background: var(--bg); }
  .insbar .insscope { display: flex; }
  .insbar .chips { flex-wrap: nowrap; gap: 0; border: 1px solid var(--line); border-radius: 9px; background: var(--panel); padding: 2px; }
  .insbar .chip { border: 0; border-radius: 7px; padding: 5px 13px; font-size: 12.5px; font-variant-numeric: tabular-nums; }
  .insbar .chip:hover { color: var(--text); background: var(--panel2); }
  .insbar .chip.sel { color: var(--text); background: var(--panel2); box-shadow: inset 0 0 0 1px var(--line2); }
  .insbar .chip:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  .insstamp { margin-left: auto; color: var(--dim); font-size: 12px; display: inline-flex; align-items: center; gap: 7px; }
  .insstamp:not(:empty)::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: var(--ok); }
  .insstamp.busy::before { background: var(--warn); }
  .insnotice { margin: 0; padding: 8px 12px; border: 1px solid var(--line); border-left: 3px solid var(--warn); border-radius: 8px; background: var(--panel); color: var(--dim); font-size: 12.5px; }
  .insabout { margin: 4px 0 24px; color: var(--dim); font-size: 12.5px; max-width: 760px; }
  .insabout summary { cursor: pointer; width: fit-content; padding: 2px 0; }
  .insabout summary:hover { color: var(--text); }
  .insabout summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 4px; }
  .insabout p { margin-top: 6px; line-height: 1.55; }
  /* Insights is built around two numbers, the estimated API cost and the
     tokens: a hero card whose headlines are also the tabs that pick which of
     the two every chart on the page draws, then the same number by calendar
     day, by month and by where it went. A dashed edge means projected
     throughout, on the pace headline and on the month bars alike. */
  #insBody { display: flex; flex-direction: column; gap: 12px; margin-bottom: 12px; }
  #insBody .card { margin-bottom: 0; min-width: 0; }
  #insBody > .sub { margin: -4px 0 0; }
  .insgrid { display: grid; gap: 12px; grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); }
  .insgrid.one { grid-template-columns: minmax(0, 1fr); }
  .insheads { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
  .inshead { position: relative; display: flex; flex-direction: column; align-items: flex-start; gap: 3px; min-width: 0; text-align: left; padding: 14px 16px 0; border: 1px solid var(--line); border-radius: 12px; background: var(--panel); color: var(--text); font: inherit; overflow: hidden; }
  button.inshead { cursor: pointer; transition: border-color .15s, background-color .15s; }
  button.inshead:hover { border-color: var(--line2); background: var(--panel2); }
  button.inshead:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .inshead.sel { border-color: color-mix(in srgb, var(--hc) 55%, var(--line)); background: color-mix(in srgb, var(--hc) 8%, var(--panel)); box-shadow: inset 0 2px 0 var(--hc); }
  .inshead .l { display: flex; align-items: center; gap: 6px; color: var(--dim); font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .07em; }
  .inshead .l i { width: 8px; height: 8px; border-radius: 2px; background: var(--hc, var(--dim)); }
  .inshead .v { font-size: 32px; font-weight: 700; letter-spacing: -.03em; line-height: 1.15; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .inshead .d { color: var(--dim); font-size: 12px; }
  .inshead .n { color: var(--dim); font-size: 11.5px; opacity: .85; }
  .inshead .kspark { display: block; align-self: stretch; margin: auto -16px 0; padding-top: 10px; min-height: 50px; }
  .inshead .kspark svg { display: block; width: 100%; height: 40px; }
  .inspace { padding-bottom: 14px; }
  .inspace .v { color: var(--dim); }
  .inspill { display: inline-block; font-weight: 650; color: var(--text); background: var(--panel2); border: 1px solid var(--line); border-radius: 999px; padding: 0 7px; margin-right: 6px; font-size: 11.5px; font-variant-numeric: tabular-nums; }
  .insproj { font-size: 10px; font-weight: 500; letter-spacing: .03em; text-transform: none; border: 1px dashed var(--dim); border-radius: 999px; padding: 0 6px; }
  /* The chosen metric over time on the left, where it went on the right. */
  .insmain { display: grid; gap: 12px; grid-template-columns: minmax(0, 1fr); align-items: stretch; }
  .insh > div:first-child { flex: 1 1 200px; min-width: 0; }
  .inschartcard .insh b { white-space: nowrap; }
  #insBody .inschartcard { padding: 16px 18px 12px; }
  #insBody .insside { padding: 16px 18px 12px; }
  .insh { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; margin-bottom: 8px; }
  .insh b { font-size: 13.5px; }
  .insh .s { display: block; color: var(--dim); font-size: 12px; }
  .instools { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; justify-content: flex-end; }
  .inseg { display: inline-flex; border: 1px solid var(--line); border-radius: 7px; overflow: hidden; background: var(--panel2); }
  .inseg button { border: 0; background: transparent; color: var(--dim); font-size: 12px; padding: 3px 10px; cursor: pointer; white-space: nowrap; }
  .inseg button + button { border-left: 1px solid var(--line); }
  .inseg button.sel { background: var(--accent-bg); color: var(--text); }
  .inseg button:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
  svg.inschart { display: block; overflow: visible; touch-action: pan-y; }
  svg.inschart text { fill: var(--dim); font-size: 11px; font-variant-numeric: tabular-nums; }
  /* A reference line's label sits on the bars it crosses: a halo in the card's colour keeps it legible. */
  svg.inschart text.insref { font-size: 10.5px; paint-order: stroke; stroke: var(--panel); stroke-width: 3px; stroke-linejoin: round; }
  .insnow { opacity: .5; }
  /* The busiest bucket's label reads as data, not as a note. */
  svg.inschart text.inspeak { fill: var(--text); font-weight: 600; font-size: 11px; }
  .insshort { margin: 0; }
  .insw { display: inline-block; width: 10px; height: 10px; border-radius: 3px; margin-right: 6px; vertical-align: -1px; }
  .insl { display: inline-block; width: 14px; height: 3px; border-radius: 2px; margin-right: 8px; vertical-align: 3px; }
  .inslegw { overflow-x: auto; margin-top: 8px; }
  .inslegt { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  .inslegt th { color: var(--dim); font-weight: 500; font-size: 11.5px; text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--line); }
  .inslegt td { padding: 4px 8px; border-bottom: 1px solid var(--igrid); white-space: nowrap; }
  .inslegt .num { text-align: right; font-variant-numeric: tabular-nums; }
  .inslegt tr.tog { cursor: pointer; }
  .inslegt tr.tog:hover td { background: var(--panel2); }
  .inslegb { display: inline-flex; align-items: center; border: 0; background: none; color: inherit; font: inherit; padding: 0; cursor: inherit; text-align: left; }
  .inslegb:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 3px; }
  .inslegt tr.off td { opacity: .45; }
  .inslegt tr.off .insl { background: var(--dim) !important; }
  /* The calendar: the grid, and each weekday's average full day beside it. */
  .inscal { display: flex; gap: 14px 22px; flex-wrap: wrap; align-items: flex-start; }
  /* The calendar's three lower strengths of the metric's colour (the top is
     solid). Dark is the default theme, and on its dark idle squares the
     faintest needs more colour to stand apart from them. */
  .inscal, .inskey { --ish1: .42; --ish2: .6; --ish3: .8; }
  :root[data-theme="light"] .inscal, :root[data-theme="light"] .inskey { --ish1: .22; --ish2: .45; --ish3: .7; }
  .inscal svg rect.day { cursor: default; }
  .inswk { display: grid; grid-template-columns: auto minmax(60px, 1fr) auto; gap: 3px 8px; align-items: center; font-size: 11.5px; flex: 1 1 180px; min-width: 0; max-width: 300px; }
  .inswk .k { color: var(--dim); }
  .inswk .t { height: 8px; background: var(--track); border-radius: 4px; overflow: hidden; }
  .inswk .t i { display: block; height: 100%; border-radius: 4px; }
  .inswk .x { text-align: right; font-variant-numeric: tabular-nums; }
  .inswk .h { grid-column: 1 / -1; color: var(--dim); font-size: 11px; margin-bottom: 2px; }
  .inskey { display: flex; align-items: center; gap: 3px; color: var(--dim); font-size: 11px; margin-top: 8px; flex-wrap: wrap; }
  .inskey i { display: inline-block; width: 10px; height: 10px; border-radius: 2px; }
  .inskey i.nr { border: 1px dashed var(--iaxis); }
  .inskey span { margin: 0 4px; }
  /* Where it went: a ranked row per model, account, provider or machine. */
  .insrank { display: grid; grid-template-columns: minmax(110px, 26%) minmax(0, 1fr) 84px minmax(0, 170px); grid-template-areas: 'n b v a'; gap: 3px 12px; align-items: center; padding: 6px 2px; border-bottom: 1px solid var(--igrid); font-size: 12.5px; }
  .insrank:last-child { border-bottom: 0; }
  .insrank .n { grid-area: n; min-width: 0; display: flex; align-items: center; gap: 8px; }
  .insrank .n > span { min-width: 0; }
  .insrank .n b { display: block; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .insrank .n small { display: block; color: var(--dim); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .insrank .n i { flex: none; width: 4px; align-self: stretch; border-radius: 2px; }
  .insrank .t { grid-area: b; height: 10px; background: var(--track); border-radius: 5px; overflow: hidden; }
  .insrank .sp { grid-area: b; min-width: 0; height: 26px; }
  .insrank .sp svg { display: block; }
  .insrank .t i { display: block; height: 100%; border-radius: 5px; }
  .insrank .v { grid-area: v; text-align: right; font-weight: 650; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .insrank .a { grid-area: a; text-align: right; color: var(--dim); font-size: 11.5px; font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .insrank.np .v { color: var(--dim); font-weight: 500; }
  .instip { position: fixed; z-index: 50; pointer-events: none; background: var(--panel2); border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; font-size: 12px; box-shadow: 0 6px 20px rgba(0,0,0,.25); min-width: 150px; max-width: 300px; }
  .instip .tt { font-weight: 600; margin-bottom: 4px; }
  .instip .insrow { display: flex; justify-content: space-between; gap: 14px; font-variant-numeric: tabular-nums; }
  .instip .insrow span:first-child { color: var(--dim); }
  .instip .insrow.sum { border-top: 1px solid var(--line); margin-top: 3px; padding-top: 3px; font-weight: 600; }
  .instip .insrow.why { display: block; color: var(--dim); font-size: 11px; margin-top: 4px; white-space: normal; }
  .instv { max-height: 320px; overflow: auto; }
  /* Wide enough, the breakdown sits beside the chart; the rows then have
     less room, so the bar and the second figure move to a line of their own. */
  @media (min-width: 1360px) {
    .insmain { grid-template-columns: minmax(0, 1fr) 380px; }
    .insside .insh { flex-direction: column; gap: 10px; }
    .insside .insh > div:first-child { flex: none; }
    .insside .instools { justify-content: flex-start; }
    .insside .inseg button { padding: 3px 8px; }
    .insside .insrank { grid-template-columns: minmax(0, 1fr) auto; grid-template-areas: 'n v' 'b a'; row-gap: 5px; padding: 9px 2px; }
    .insside .insrank .a { text-align: right; }
    .insside .insrank.np { grid-template-areas: 'n v' 'a a'; }
    .insside .insrank.np .t { display: none; }
    .insside .insrank.np .a { text-align: left; }
  }
  @media (max-width: 1080px) {
    .insgrid { grid-template-columns: minmax(0, 1fr); }
    .insheads { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
  @media (max-width: 760px) {
    .inshead .v { font-size: 28px; }
  }
  @media (max-width: 560px) {
    .insbar { position: static; gap: 8px; }
    .insbar .chips { max-width: 100%; overflow-x: auto; }
    .insbar .chip { padding: 5px 10px; }
    .insstamp { margin-left: 0; width: 100%; }
    .insheads { gap: 8px; }
    .inshead { padding: 12px 12px 0; }
    .inshead .kspark { margin: auto -12px 0; }
    .inshead .v { font-size: 24px; }
    .insheads .inshead:first-child, .inspace { grid-column: 1 / -1; }
    .inspace { padding-bottom: 12px; }
    #insBody .inschartcard, #insBody .insside { padding: 12px 12px 8px; }
    .insh { flex-wrap: wrap; }
    .instools { justify-content: flex-start; }
    .inslegt .opt { display: none; }
    .insrank { grid-template-columns: minmax(0, 1fr) auto; grid-template-areas: 'n v' 'b b'; }
    .insrank .a { display: none; }
    /* A row with no price has no bar to draw: its token count takes the line
       instead, so "not priced" never stands alone. */
    .insrank.np { grid-template-areas: 'n v' 'a a'; }
    .insrank.np .t { display: none; }
    .insrank.np .a { display: block; text-align: left; }
  }
  /* The outline shown while the first reply is out. */
  .insbone { border: 1px solid var(--line); border-radius: 12px; background: var(--panel); animation: insPulse 1.4s ease-in-out infinite; }
  .insheads.insskel .insbone { min-height: 132px; }
  .insmain.insskel .insbone { min-height: 440px; }
  @keyframes insPulse { 0%, 100% { opacity: 1; } 50% { opacity: .55; } }
  @media (prefers-reduced-motion: reduce) { .insbone { animation: none; } }
  /* Phone and tablet portrait: the sidebar becomes a drawer behind a top bar. */
  @media (max-width: 959px) {
    /* A block, not a grid: a grid item's sticky range is its own row, and the top bar has to stick for the whole page. */
    .shell { display: block; }
    .side { display: none; }
    .shell.menu .side { display: flex; position: fixed; inset: 0 auto 0 0; width: min(300px, 86vw); height: 100%; z-index: 20; box-shadow: 0 8px 32px rgba(0,0,0,.25); }
    .shell.menu #scrim { display: block; position: fixed; inset: 0; background: var(--scrim); z-index: 19; }
    .shell.menu .closemenu { display: inline-flex; margin-left: auto; padding: 6px; border: 0; border-radius: 6px; background: transparent; color: var(--text); cursor: pointer; }
    .closemenu svg, #menuBtn svg { width: 20px; height: 20px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; }
    .topbar { display: flex; align-items: center; gap: 12px; height: var(--topbar-h); padding: 0 16px; background: var(--side); border-bottom: 1px solid var(--line); position: sticky; top: 0; z-index: 5; }
    #menuBtn { display: inline-flex; align-items: center; gap: 8px; padding: 6px 10px; border: 1px solid var(--line2); border-radius: 6px; background: var(--panel); color: var(--text); font-weight: 600; cursor: pointer; }
    #menuBtn .mic { position: relative; display: inline-flex; }
    /* Sticky things on a page stop under the top bar, not behind it. */
    .insbar { top: var(--topbar-h); }
    #menuDot { position: absolute; top: -3px; right: -4px; width: 9px; height: 9px; border-radius: 50%; background: var(--bad); box-shadow: 0 0 0 2px var(--panel); }
  }
  @media (max-width: 760px) {
    .content { padding: 16px; }
    /* The Account sync column has to fit beside the others on a phone. */
    .links td.sync .btn { display: block; margin: 4px 0 0; }
    .links td .btn.rm { min-width: 0; }
    #linkList th, #linkList td { padding-left: 5px; padding-right: 5px; }
  }
  /* Under 1000px of page the Use column folds under the account name; the name
     keeps its whole line and its chips wrap under it, and the details that
     shared its sub line move to the drawer. */
  @container (max-width: 999px) {
    .q-table { --cols: minmax(200px, 2fr) repeat(var(--n), minmax(96px, 1fr)) var(--act); }
    .q-tr { column-gap: 16px; padding: 12px 8px; }
    .q-use, .q-th-use { display: none; }
    .q-useinline { display: block; }
    .q-line .q-name { flex-basis: 100%; }
    .q-line .q-chip { margin-left: 20px; }
    .q-line .q-chip ~ .q-chip { margin-left: 0; }
    .q-more { display: none; }
    .q-th.num { padding-left: 0; }
    .q-mtr { grid-template-columns: minmax(0, 1fr); }
    .q-mp { text-align: left; margin-bottom: 4px; }
    .q-mr { grid-column: 1; }
    .q-pools { gap: 24px; }
    .q-drawer { padding: 16px 8px 20px 28px; }
  }
  /* Under 620px each account stacks: name, then its windows side by side, then its action. */
  @container (max-width: 619px) {
    .q-thead { display: none; }
    .q-tr { grid-template-columns: repeat(var(--n), minmax(0, 1fr)); gap: 12px 16px; padding: 12px 0; }
    .q-acct { grid-column: 1 / -1; }
    .q-act { grid-column: 1 / -1; align-items: flex-start; }
    .q-row.needs-signin { padding-inline: 8px; }
    .q-row.is-current { box-shadow: none; }
    .q-ml { display: block; }
    .q-mp { font-size: 15px; }
    .q-pools { grid-template-columns: repeat(var(--n), minmax(0, 1fr)); gap: 16px; }
    .q-pf { font-size: 18px; }
    .q-pf span + span { display: block; font-size: 12px; margin-top: 4px; }
    .q-drawer { padding: 16px 0; }
    .q-fold { padding: 12px 0; }
    .q-facts { grid-template-columns: minmax(0, 1fr); gap: 0; }
    .q-facts dd { margin-bottom: 8px; }
  }
  /* On a phone each machine is a small block: name and button on one line, its version and status under. */
  @media (max-width: 560px) {
    #updList { display: block; }
    #updList tr.h { display: none; }
    #updList tr { display: grid; grid-template-columns: minmax(0, 1fr) auto; grid-template-areas: 'm b' 'v v' 's s'; gap: 2px 8px; padding: 8px 0; border-bottom: 1px solid var(--line); }
    #updList td { border: 0; padding: 0; }
    #updList td.um { grid-area: m; font-weight: 600; }
    #updList td.uv { grid-area: v; color: var(--dim); }
    #updList td.us { grid-area: s; }
    #updList td.ub { grid-area: b; }
    #updList tr.ulog { display: block; padding-top: 0; }
    #updList td.um, #updList td.uv { white-space: normal; overflow-wrap: anywhere; }
  }
  .ovcard { background: var(--panel); border: 1px solid var(--line); border-radius: 16px; min-width: 0; }
  .ovlabel { font: 600 11.5px/1.2 var(--mono); letter-spacing: .14em; text-transform: uppercase; color: var(--dim); }
  .ovtiles { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 16px; margin-top: 14px; }
  .ovtile { padding: 16px 20px; }
  .ovtick { width: 30px; height: 3px; border-radius: 2px; background: var(--line2); margin-bottom: 12px; }
  .ovtick.ok { background: var(--ok); }
  .ovtick.warn { background: var(--warn); }
  .ovtick.bad { background: var(--bad); }
  .ovtile .nm { font-size: 13.5px; font-weight: 600; }
  .ovtile .v { font: 600 28px/1.2 var(--mono); letter-spacing: -.03em; margin-top: 4px; font-variant-numeric: tabular-nums; }
  .ovtile .v small { font-size: 15px; color: var(--dim); letter-spacing: 0; margin-left: 2px; }
  .ovtile .nt { font-size: 12.5px; color: var(--dim); margin-top: 8px; overflow-wrap: anywhere; }
  .ovmeter { height: 4px; border-radius: 2px; background: var(--track); margin-top: 12px; overflow: hidden; }
  .ovmeter i { display: block; height: 100%; border-radius: 2px; background: var(--ok); }
  .ovmeter i.warn { background: var(--warn); }
  .ovmeter i.bad { background: var(--bad); }
  .ovchart { padding: 18px 24px 14px; overflow: hidden; }
  .ovchart h2 { margin: 0; font-size: 19px; font-weight: 700; letter-spacing: -.02em; text-transform: none; color: var(--text); }
  .ovchart > .ovlegend { margin: 10px 0 18px; }
  .ovlegend { display: flex; gap: 18px; flex-wrap: wrap; font: 12.5px/1 var(--mono); color: var(--dim); }
  .ovlegend b { color: var(--text); font-weight: 600; }
  .ovstrip i.bad { background: var(--bad) repeating-linear-gradient(135deg, transparent 0 2px, rgba(0,0,0,.35) 2px 3px); }
  .ovplot, .ovx { position: relative; margin-left: 30px; }
  .ovplot svg { display: block; width: 100%; height: 176px; }
  .ovy { position: absolute; right: calc(100% + 6px); transform: translateY(-50%); font: 11px var(--mono); color: var(--faint); }
  .ovpeak { position: absolute; transform: translate(-50%, -130%); font: 600 11.5px var(--mono); }
  .ovx { height: 18px; margin-top: 6px; }
  .ovx span { position: absolute; transform: translateX(-50%); font: 11px var(--mono); color: var(--faint); white-space: nowrap; }
  .ovx span.first { left: 0; transform: none; }
  .ovx span.last { right: 0; transform: none; }
  .ovempty { color: var(--dim); padding: 48px 0; text-align: center; }
  .ovtable { margin-top: 10px; border: 1px solid var(--line); border-radius: 10px; }
  .ovtable summary { padding: 8px 14px; font-weight: 600; cursor: pointer; }
  .ovtable summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 10px; }
  .ovtable table { width: 100%; border-collapse: collapse; font: 12.5px/1.4 var(--mono); }
  .ovtable td, .ovtable th { padding: 7px 14px; border-top: 1px solid var(--line); text-align: right; }
  .ovtable th:first-child, .ovtable td:first-child { text-align: left; }
  .ovtable th { color: var(--dim); font-weight: 600; }
  .ovbadge { flex: none; font: 600 11px/1 var(--sans); padding: 4px 8px; border-radius: 999px; }
  .ovbadge.claude { color: var(--claude); background: color-mix(in srgb, var(--ip-claude) 22%, transparent); }
  .ovbadge.codex { color: var(--codex); background: color-mix(in srgb, var(--ip-codex) 22%, transparent); }
  .ovbadge.grok { color: var(--grok); background: color-mix(in srgb, var(--ip-grok) 22%, transparent); }
  .ovbadge.backend { color: var(--backend); background: color-mix(in srgb, var(--ip-backend) 22%, transparent); }
  .ovstrip { display: flex; gap: 2px; margin-top: 10px; }
  .ovstrip i { flex: 1; height: 14px; border-radius: 2px; background: var(--track); }
  .ovstrip i.ok { background: var(--ok); }
  .ovpct { font: 600 12.5px/1 var(--mono); }
  .acsum { font: 13px/1.6 var(--mono); color: var(--dim); margin: -8px 0 14px; }
  .actabs { margin: 4px 0 12px; }
  .acbar { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; margin-bottom: 14px; }
  .acbar input { flex: 1 1 240px; max-width: 420px; min-width: 0; background: var(--panel); border: 1px solid var(--line); border-radius: 8px; color: var(--text); font: inherit; font-size: 13px; padding: 7px 12px; }
  .acbar input:focus-visible, .actabs .tab:focus-visible, #acStates .chip:focus-visible, .acard .btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .chip .n { margin-left: 6px; font: 600 11px var(--mono); color: var(--faint); }
  .acnote { font-size: 12px; color: var(--dim); margin: 0 0 12px; }
  .acgrid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 340px), 1fr)); gap: 14px; align-items: start; }
  .acard { background: var(--panel); border: 1px solid var(--line); border-radius: 14px; padding: 16px 18px; min-width: 0; display: flex; flex-direction: column; gap: 10px; }
  .acard.acempty { border-style: dashed; background: transparent; }
  .acard.acempty .empty { padding: 0; }
  .achead { display: flex; align-items: center; gap: 10px; min-width: 0; }
  .acname { font-weight: 600; font-size: 15px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .acsub { font: 12px/1.4 var(--mono); color: var(--dim); overflow-wrap: anywhere; margin-top: -4px; }
  .acard .badges { display: flex; gap: 6px; flex-wrap: wrap; }
  .actop { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
  .aclbl { font: 600 11px var(--mono); letter-spacing: .1em; text-transform: uppercase; color: var(--dim); }
  .acn { display: flex; gap: 10px; font: 600 12px var(--mono); color: var(--dim); }
  .acn b { font-weight: 600; } .acn b.ok { color: var(--ok); } .acn b.bad { color: var(--bad); }
  .acstrip { display: flex; align-items: center; gap: 10px; margin-top: 8px; }
  .acstrip .ovstrip { flex: 1; min-width: 0; margin-top: 0; }
  .acmeta { font: 12px/1.5 var(--mono); color: var(--dim); overflow-wrap: anywhere; }
  .acbars { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  .acact { display: flex; flex-wrap: wrap; gap: 6px; padding-top: 12px; border-top: 1px solid var(--line); }
  .acact .btn.rm { margin-left: auto; }
  .ormeta { font: 13px/1.6 var(--mono); color: var(--dim); margin: 0 0 14px; }
  .orsetup { padding: 20px 24px; max-width: 720px; }
  .orsetup h2 { margin: 8px 0 6px; font-size: 19px; font-weight: 700; letter-spacing: -.02em; text-transform: none; color: var(--text); }
  .orsetup p { color: var(--dim); max-width: 64ch; }
  .orsetup p.bad { color: var(--bad); }
  .orform { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 16px; }
  .orform input { flex: 1 1 280px; min-width: 0; font: 13px var(--mono); padding: 7px 12px; border-radius: 8px; border: 1px solid var(--line2); background: var(--bg); color: var(--text); }
  .orform .btn { font-size: 13px; padding: 7px 16px; border-radius: 8px; }
  .orform .orsave { background: var(--text); border-color: var(--text); color: var(--bg); font-weight: 600; }
  .orform .orsave:hover { color: var(--bg); filter: brightness(.92); }
  .orform input:focus-visible, .orform .btn:focus-visible, .oractions .btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .orhow { margin-top: 12px; font-size: 12.5px; }
  .orhow .orurl { font-family: var(--mono); color: var(--text); user-select: all; }
  #orStatus:not(:empty) { margin-top: 8px; }
  .orwarn { display: flex; gap: 8px; align-items: baseline; margin-bottom: 14px; color: var(--text); }
  .orwarn::before { content: ""; width: 8px; height: 8px; border-radius: 2px; background: var(--warn); flex: none; transform: translateY(-1px); }
  .ortiles { margin-top: 0; }
  .orchart { margin-top: 16px; }
  .ortablew { overflow-x: auto; margin: 12px -8px 0; }
  .ortable { font: 12.5px/1.4 var(--mono); }
  .ortable th, .ortable td { padding: 8px; }
  .ortable tr:last-child td { border-bottom: 0; }
  .ortable td.m { font-family: var(--sans); font-size: 13px; min-width: 200px; }
  .ortable td.m span { color: var(--dim); }
  .ortable td.m b { font-weight: 600; }
  .ortable td.m small { display: block; color: var(--dim); font-size: 12px; margin-top: 2px; }
  .orshare { display: flex; align-items: center; gap: 8px; }
  .orshare span { min-width: 4ch; }
  .orshare i { width: 72px; height: 4px; border-radius: 2px; background: var(--track); overflow: hidden; flex: none; }
  .orshare i b { display: block; height: 100%; background: var(--is1); }
  .orfoot { margin-top: 16px; display: flex; gap: 12px 24px; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; font-size: 12px; color: var(--dim); }
  .orfoot p { max-width: 80ch; }
  .oractions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  @media (max-width: 1080px) {
    .ovtiles { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
  @media (max-width: 760px) {
    .ovtiles { gap: 10px; }
    .ovtile { padding: 16px; }
    .ovtile .v { font-size: 24px; }
    .ovchart { padding: 16px; }
  }
  /* Home (#81). The provider colours here are the approved redesign's
     (Claude blue, Codex green, backends orange) and stay scoped to Home
     until the other pages are restyled (#83). Red marks current problems,
     amber forecasts. */
  .home {
    --h-claude: #4ea3e0; --h-codex: #48b874; --h-grok: #5fc3d6; --h-backend: #f08a33;
    --h-bad-tint: #3e1a17; --h-bad-ink: #ff9b92; --h-warn-ink: #e3b04b; --h-okbar: #7d858e; --h-rest: #828b95;
    display: grid; gap: 24px; font-variant-numeric: tabular-nums;
  }
  :root[data-theme="light"] .home {
    --h-claude: #2b86c9; --h-codex: #2f9a5a; --h-grok: #1f8ea6; --h-backend: #e2771c;
    --h-bad-tint: #fbe2df; --h-bad-ink: #a32118; --h-warn-ink: #8a5a00; --h-okbar: #8a9098; --h-rest: #9aa098;
  }
  .home h1, .home h2, .home p { margin: 0; }
  .home .claude { --h: var(--h-claude); } .home .codex { --h: var(--h-codex); } .home .grok { --h: var(--h-grok); } .home .backend { --h: var(--h-backend); }
  .hmstatus { display: flex; align-items: flex-end; justify-content: space-between; gap: 24px; }
  .hmstatus h1 { font-size: 32px; line-height: 1.15; font-weight: 650; letter-spacing: -.025em; max-width: 34ch; text-wrap: balance; }
  .hmmeta { display: flex; align-items: center; gap: 8px; color: var(--faint); font-size: 13px; white-space: nowrap; }
  .hmlive { width: 8px; height: 8px; border-radius: 50%; background: var(--h-codex); flex: none; }
  .hmlive.off { background: var(--h-rest); }
  .hmalert { display: grid; grid-template-columns: 20px 1fr auto; align-items: center; gap: 12px; padding: 12px 14px; border: 1px solid color-mix(in srgb, var(--bad) 45%, transparent); border-radius: 8px; background: var(--h-bad-tint); }
  .hmalert > svg { width: 20px; height: 20px; fill: none; stroke: var(--h-bad-ink); stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
  .hmalert b { font-weight: 600; }
  .hmalert p { color: var(--dim); }
  .hmbtn { padding: 7px 14px; border-radius: 6px; border: 1px solid transparent; font: inherit; font-weight: 600; cursor: pointer; white-space: nowrap; background: var(--text); color: var(--panel); }
  .hmbtn:hover { background: color-mix(in srgb, var(--text) 85%, var(--panel)); }
  .hmanswers { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); background: var(--panel); border: 1px solid var(--line); border-radius: 10px; }
  .hmanswer { padding: 18px 20px 16px; display: flex; flex-direction: column; gap: 10px; min-width: 0; color: inherit; text-decoration: none; }
  .hmanswer + .hmanswer { border-left: 1px solid var(--line); }
  .hmanswer h2 { font-size: 13px; font-weight: 600; color: var(--dim); text-transform: none; letter-spacing: normal; margin: 0; }
  .hmverdict { font-size: 24px; line-height: 1.12; font-weight: 650; letter-spacing: -.02em; overflow-wrap: anywhere; }
  .hmverdict.bad { color: var(--h-bad-ink); }
  .hmverdict.warn { color: var(--h-warn-ink); }
  .hmwhy { color: var(--dim); font-size: 13px; }
  .hmvlabel { color: var(--dim); font-size: 12px; margin-bottom: -8px !important; }
  .hmkv { display: grid; grid-template-columns: 1fr auto; gap: 5px 12px; font-size: 12px; color: var(--dim); align-items: center; }
  .hmkv b { color: var(--text); font-weight: 600; text-align: right; white-space: nowrap; }
  .hmkv b.est { font-weight: 400; color: var(--faint); }
  .hmkv .tot { border-top: 1px solid var(--line); padding-top: 5px; }
  .hmwho { display: inline-flex; align-items: center; gap: 6px; color: var(--text); font-weight: 500; }
  .hmchip { width: 10px; height: 10px; border-radius: 2px; flex: none; display: inline-block; background: var(--h); }
  .hmseats { display: inline-flex; gap: 3px; justify-self: end; flex-wrap: wrap; justify-content: flex-end; }
  .hmseats i { width: 14px; height: 10px; border-radius: 2px; box-shadow: inset 0 0 0 1.5px var(--h-rest); }
  .hmseats i.on { background: var(--h); box-shadow: none; }
  .hmseats i.off { background: repeating-linear-gradient(135deg, var(--h-bad-tint) 0 3px, transparent 3px 6px); box-shadow: inset 0 0 0 1.5px var(--bad); }
  .hmmore { margin-top: auto; padding-top: 4px; font-size: 13px; font-weight: 600; color: var(--text); display: inline-flex; gap: 6px; align-items: center; text-decoration: underline; text-underline-offset: 3px; text-decoration-thickness: 1px; }
  .hmanswer:hover .hmmore, a.hmmore:hover { text-decoration-thickness: 2px; }
  .hmmore svg { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 2; }
  .hmanswer:focus-visible, a.hmmore:focus-visible, .hmbtn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 3px; }
  .hmpanel { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 18px 20px 20px; min-width: 0; }
  .hmphead { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 8px 24px; margin-bottom: 14px; }
  .hmphead h2 { font-size: 18px; font-weight: 650; letter-spacing: -.01em; text-transform: none; color: var(--text); margin: 0; }
  .hmphead p { color: var(--faint); font-size: 13px; max-width: 70ch; }
  .hmlegend { display: flex; flex-wrap: wrap; gap: 6px 16px; font-size: 12px; color: var(--dim); margin-bottom: 14px; }
  .hmlegend > span, .hmkeys > span { display: inline-flex; align-items: center; gap: 6px; }
  .home .sw { width: 18px; height: 12px; border-radius: 2px; display: inline-block; }
  .home .sw.serve { background: var(--h-claude); }
  .home .sw.ok { background: var(--h-okbar); }
  .home .sw.bad { background: var(--bad); }
  .home .sw.dots, .hmseg.s-nofc { background: radial-gradient(circle, var(--line2) 1px, transparent 1.3px) 0 0 / 6px 6px; }
  .home .sw.gapsw, .hmseg.s-gap { background: repeating-linear-gradient(135deg, color-mix(in srgb, var(--h-warn-ink) 45%, transparent) 0 3px, color-mix(in srgb, var(--h-warn-ink) 18%, transparent) 3px 6px); box-shadow: inset 0 0 0 1.5px var(--h-warn-ink); }
  .home .sw.s-rest, .hmseg.s-rest { background: transparent; box-shadow: inset 0 0 0 1.5px var(--h-rest); }
  .home .sw.s-off, .hmseg.s-off { background: repeating-linear-gradient(135deg, var(--h-bad-tint) 0 4px, transparent 4px 8px); box-shadow: inset 0 0 0 1.5px var(--bad); }
  .home .sw.resetsw { width: 8px; height: 8px; margin: 0 5px; transform: rotate(45deg); box-shadow: 0 0 0 1.5px var(--text); border-radius: 1px; }
  .home .sw.nowsw { width: 2px; height: 16px; border-radius: 1px; background: var(--text); margin: 0 8px; }
  .home .sw.nowdotsw { width: 11px; height: 11px; border-radius: 50%; margin: 0 4px; background: linear-gradient(90deg, var(--h-claude) 0 33.3%, var(--h-codex) 0 66.6%, var(--h-backend) 0); }
  .hmsched { --name: 208px; --note: 210px; display: grid; gap: 6px; }
  .hmsrow { display: grid; grid-template-columns: var(--name) minmax(0, 1fr) var(--note); align-items: center; gap: 14px; }
  .hmtrack { position: relative; display: grid; grid-template-columns: repeat(8, minmax(0, 1fr)); gap: 6px; }
  .hmday { display: flex; gap: 2px; height: 26px; min-width: 0; }
  .hmsrow.pool .hmday { height: 30px; }
  .hmdlabel { font-size: 12px; color: var(--faint); padding-bottom: 3px; border-bottom: 1px solid var(--line); white-space: nowrap; overflow: hidden; }
  .hmdlabel b { color: var(--text); font-weight: 600; }
  .hmghead { margin-top: 10px; display: flex; align-items: center; gap: 8px; font-size: 12px; font-weight: 600; color: var(--dim); }
  .hmghead .n { font-weight: 400; color: var(--faint); }
  .hmacct { min-width: 0; }
  .hmacct b { display: block; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .hmacct > span { font-size: 12px; color: var(--faint); }
  .hmsrow.pool .hmacct b { font-weight: 650; }
  .hmnote { font-size: 12px; color: var(--dim); line-height: 1.35; }
  .hmnote.bad { color: var(--h-bad-ink); font-weight: 600; }
  .hmnote.warn { color: var(--h-warn-ink); }
  .hmseg { border-radius: 3px; min-width: 0; }
  .hmseg.s-past { background: transparent; flex-shrink: 0 !important; }
  .hmseg.s-serve { background: var(--h); min-width: 6px; }
  .hmseg.s-rest, .hmseg.s-off { min-width: 12px; }
  /* A forecast gap is drawn to scale: a stretched one would claim hours that were never forecast. */
  .hmseg.s-gap { min-width: 3px; }
  .hmseg.endreset { position: relative; }
  .hmseg.endreset::after { content: ""; position: absolute; right: -5px; top: 50%; width: 9px; height: 9px; margin-top: -4.5px; transform: rotate(45deg); background: var(--panel); box-shadow: 0 0 0 1.5px var(--text); border-radius: 1px; z-index: 1; }
  .hmmark { position: absolute; top: 50%; z-index: 1; pointer-events: none; }
  .hmmark.reset { width: 9px; height: 9px; margin: -4.5px 0 0 -4.5px; transform: rotate(45deg); background: var(--panel); box-shadow: 0 0 0 1.5px var(--text); border-radius: 1px; }
  .hmmark.now { top: -4px; bottom: -4px; width: 2px; margin-left: -1px; background: var(--text); }
  .hmtrack.head .hmmark.now { top: auto; bottom: -4px; height: 8px; }
  .hmmark.nowdot { width: 12px; height: 12px; margin: -6px 0 0 -6px; border-radius: 50%; background: var(--h); box-shadow: 0 0 0 2px var(--panel); z-index: 2; }
  .hmtrack.h24, .hmhlabels, .hmh24, .hmmnote, .hmlater { display: none; }
  .hmlower { display: grid; grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); gap: 24px; align-items: stretch; }
  .hmkeys { display: flex; gap: 16px; font-size: 12px; color: var(--dim); }
  .hmkeys b { color: var(--text); }
  .hmchart { display: grid; grid-template-columns: 32px 1fr; gap: 8px; }
  .hmyaxis { display: flex; flex-direction: column; justify-content: space-between; text-align: right; font-size: 11px; color: var(--faint); padding-bottom: 18px; height: 178px; line-height: 1; }
  .hmplot { position: relative; height: 178px; }
  .hmgrid { position: absolute; inset: 0 0 18px; display: flex; flex-direction: column; justify-content: space-between; }
  .hmgrid i { border-top: 1px solid var(--line); }
  .hmbars { position: absolute; inset: 0 0 18px; display: grid; gap: 5px; align-items: end; }
  .hmbar { display: flex; flex-direction: column-reverse; gap: 1px; height: 100%; justify-content: flex-start; }
  .hmbar i { display: block; border-radius: 2px; background: var(--h-okbar); }
  .hmbar i.f { background: var(--bad); }
  .hmxaxis { position: absolute; left: 0; right: 0; bottom: 0; display: flex; justify-content: space-between; font-size: 11px; color: var(--faint); }
  .hmevents { list-style: none; margin: 0; padding: 0; display: grid; }
  .hmevents li { display: grid; grid-template-columns: 44px 10px 1fr; gap: 10px; align-items: baseline; padding: 9px 0; border-top: 1px solid var(--line); font-size: 13px; }
  .hmevents li:first-child { border-top: 0; padding-top: 2px; }
  .hmevents li.hmempty { display: block; color: var(--dim); }
  .hmevents time { color: var(--faint); font-size: 12px; }
  .hmevents .hmchip { transform: translateY(1px); }
  .hmevents b { font-weight: 600; overflow-wrap: anywhere; }
  .hmevents p { color: var(--dim); text-wrap: pretty; overflow-wrap: anywhere; }
  .hmempty { color: var(--dim); padding: 24px 0; }
  /* Narrow desktop: notes drop under their tracks so each day keeps a readable label. */
  @media (min-width: 960px) and (max-width: 1279px) {
    .hmsched { --name: 168px; gap: 10px; }
    .hmsrow { grid-template-columns: var(--name) minmax(0, 1fr); row-gap: 4px; }
    .hmsrow > .hmnote { grid-column: 2; }
    .hmsrow.top > .hmnote { display: none; }
    .hmanswers { grid-template-columns: 1fr 1fr; }
    .hmanswer + .hmanswer { border-left: 0; }
    .hmanswer:nth-child(even) { border-left: 1px solid var(--line); }
    .hmanswer:nth-child(n + 3) { border-top: 1px solid var(--line); }
  }
  @media (min-width: 960px) and (max-width: 1099px) { .hmlower { grid-template-columns: 1fr; } }
  @media (max-width: 599px) { .hmanswer .hmkv { display: none; } }
  /* Phones and tablets: below 960 px eight days have no room for their labels, so a 24-hour track instead. */
  @media (max-width: 959px) {
    .home { gap: 16px; }
    .hmstatus { flex-direction: column; align-items: flex-start; gap: 6px; }
    .hmstatus h1 { font-size: 23px; }
    .hmalert { grid-template-columns: 20px 1fr; padding: 12px; }
    .hmalert .hmbtn { grid-column: 2; justify-self: start; }
    .hmanswers { grid-template-columns: 1fr 1fr; }
    .hmanswer { padding: 12px 14px 14px; gap: 4px; }
    .hmanswer + .hmanswer { border-left: 0; }
    .hmanswer:nth-child(even) { border-left: 1px solid var(--line); }
    .hmanswer:nth-child(n + 3) { border-top: 1px solid var(--line); }
    .hmanswer h2 { font-size: 12px; }
    .hmvlabel { margin-bottom: 0 !important; font-size: 11px; }
    .hmverdict { font-size: 18px; }
    .hmwhy { font-size: 12px; }
    .hmanswer .hmlong { display: none; }
    .hmanswer .hmmore { font-size: 12px; padding-top: 6px; }
    .hmpanel { padding: 14px; }
    .hmlegend { gap: 6px 12px; }
    .hmsched { gap: 12px; }
    .hmsrow { grid-template-columns: 1fr; gap: 4px; }
    .hmsrow > .hmnote, .hmsrow.top > .hmspacer, .hmsrow.top > .hmnote { display: none; }
    .hmtrack.d8, .hmd8 { display: none; }
    .hmtrack.h24 { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0; }
    .hmtrack.h24 .hmday { height: 20px; }
    .hmsrow.pool .hmtrack.h24 .hmday { height: 24px; }
    .hmh24 { display: inline; }
    .hmacctline { display: flex; justify-content: space-between; gap: 10px; align-items: baseline; min-width: 0; }
    .hmmnote { display: block; font-size: 12px; text-align: right; white-space: nowrap; color: var(--dim); }
    .hmmnote.bad { color: var(--h-bad-ink); font-weight: 600; }
    .hmmnote.warn { color: var(--h-warn-ink); }
    .hmlater { display: block; font-size: 12px; color: var(--faint); margin-top: 2px; }
    .hmlater.warn, .hmlater.bad { color: var(--h-warn-ink); font-weight: 600; }
    .hmhlabels { display: flex; justify-content: space-between; font-size: 11px; color: var(--faint); border-bottom: 1px solid var(--line); padding-bottom: 3px; }
    .hmlower { grid-template-columns: 1fr; }
    .hmbars { gap: 3px; }
  }
  /* The status strip and the quota table share one set of semantic colours. */
  :root {
    --bg:#10151e; --side:#131b28; --panel:#192332; --panel2:#212e40; --onSolid:#091629;
    --line:#334156; --line2:#526681; --track:#36465a; --text:#f1f5fd;
    --dim:#c2cee0; --faint:#a6b7ce; --accent:#9cbfff; --accent-bg:#243b60;
    --ok:#66ddba; --warn:#ffca7b; --bad:#ff9696; --fill:var(--accent);
    --claude:#ffad88; --codex:#6bdfc4; --backend:#c7afff;
  }
  :root[data-theme="light"] {
    --bg:#f4f6fa; --side:#fff; --panel:#fff; --panel2:#f2f5fa; --line:#dce2ec; --onSolid:#fff;
    --line2:#b3c0d3; --track:#e3e9f2; --text:#15223a; --dim:#3f5069; --faint:#53647c;
    --accent:#214fb3; --accent-bg:#e8efff; --ok:#07694f; --warn:#925000; --bad:#b42839;
    --claude:#a53e1d; --codex:#006957; --backend:#6940ae; --fill:var(--accent);
  }
  html { scroll-padding-top:124px; scrollbar-color:var(--line2) var(--bg); }
  body { font-variant-numeric:tabular-nums; caret-color:var(--accent); }
  ::selection { background:var(--accent); color:var(--panel); }
  :focus-visible { outline:2px solid var(--accent); outline-offset:3px; }
  .side { padding:26px 14px; gap:34px }
  .brand { padding:0 10px; font-size:19px }
  #nav { gap:6px }
  .navbtn { padding:13px 12px; border-radius:9px }
  .navbtn.sel { color:var(--accent); background:var(--accent-bg); box-shadow:none }
  .ptab.sel { color:var(--accent); box-shadow:inset 0 -3px var(--accent) }
  #summary { display:none }
  .wrap { max-width:1380px }
  .content { padding-top:0 }
  .pulse { position:sticky; top:0; z-index:6; background:var(--bg); padding:12px 0; margin-bottom:16px; font-size:13px; }
  .pulseLine,.deskhead,.watchfilters,.resetLine,.healthLine,.pulseStats { display:flex; gap:12px; align-items:center; }
  .pulseLine,.deskhead,.resetLine,.healthLine { justify-content:space-between }
  .pulseLine { flex-wrap:wrap; gap:6px 16px; padding-bottom:9px; }
  .pulse a,.desk a,.watch a { color:var(--accent); font-weight:600; text-underline-offset:3px }
  #activeNames { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:190px }
  .pulseStats,.healthLine { flex-wrap:wrap; gap:6px 16px; min-width:0 }
  #health { color:var(--ok); font-weight:650 }
  #health.down { color:var(--bad) }
  #address { color:var(--dim); overflow-wrap:anywhere }
  #attention { display:block; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; padding:7px 10px; background:var(--accent-bg); border-radius:6px; text-decoration:none; }
  #attention.warn { color:var(--warn); background:color-mix(in srgb,var(--warn) 12%,var(--panel)) }
  .home, :root[data-theme="light"] .home { gap:18px; --h-okbar:var(--ok); --h-claude:var(--claude); --h-codex:var(--codex) }
  .desk { display:grid; grid-template-columns:1fr 1fr; gap:18px }
  .desk>section,.watch,.hmpanel,.acard,.card { min-width:0; background:var(--panel); border:1px solid var(--line); border-radius:12px; box-shadow:0 3px 7px #112d3405 }
  .desk>section,.watch { padding:19px 21px; font-size:13px }
  .deskhead { flex-wrap:wrap; margin-bottom:14px; gap:10px }
  .deskhead h2 { font-size:17px; letter-spacing:-.015em; text-transform:none; font-weight:650; color:var(--text) }
  #returnCount { color:var(--accent); font-size:22px; line-height:1 }
  .dayLine { display:grid; grid-template-columns:78px 1fr 34px; gap:12px; align-items:center; min-height:32px; color:var(--dim) }
  .dayLine b { text-align:right; color:var(--text); font-size:16px }
  .trackUsed { height:7px; background:var(--track); border-radius:3px; overflow:hidden }
  .trackUsed i { display:block; height:100%; background:#129e8b; border-radius:3px }
  .dayLine .trackUsed { height:14px }
  .trackUsed i.hot { background:#e69a30 }
  .trackUsed i.spent { background:var(--bad) }
  #returnHint,.watch small,.desk small,#resetList>p { color:var(--faint); font-size:12px; line-height:1.45 }
  #returnHint { margin-top:8px }
  .resetLine { min-height:34px; border-top:1px solid var(--line) }
  .resetLine span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
  .resetLine b { white-space:nowrap; color:var(--accent) }
  .watchfilters { gap:4px; flex-wrap:wrap }
  .watchfilters button { background:transparent; color:var(--dim); border:0; padding:7px 10px; border-radius:6px; cursor:pointer }
  .watchfilters button[aria-pressed=true],.watchfilters button:hover { color:var(--accent); background:var(--accent-bg) }
  .seat { display:grid; grid-template-columns:minmax(0,1.15fr) minmax(0,1fr) minmax(0,1fr) minmax(0,1fr); gap:20px; align-items:center; padding:14px 0; border-top:1px solid var(--line); overflow-wrap:anywhere }
  .seat .state { grid-column:4 }
  .seat small { display:block; margin-top:4px }
  .seat .trackUsed { margin-top:6px }
  .seat b { font-size:14px }
  .seat .caution { color:var(--warn) }
  .seat .ready { color:var(--ok) }
  .seat .modelCaps { grid-column:1/-1; display:flex; flex-wrap:wrap; gap:14px; margin-top:-10px }
  .modelCaps>div { flex:1; min-width:120px }
  .home .hmstatus h1,.top h1 { font-size:26px; font-weight:650 }
  .home .hmstatus h1 { max-width:none }
  .home .hmanswers { order:5 }
  .home>.hmpanel { order:4 }
  .home .hmlower { gap:18px }
  .dashboardForm { display:flex; align-items:center; flex-wrap:wrap; gap:10px; padding:14px 0; overflow-wrap:anywhere }
  .dashboardForm input,.dashboardForm select { background:var(--panel); color:var(--text); border:1px solid var(--line2); padding:8px; border-radius:6px; max-width:100%; font:inherit }
  .dashboardForm label { display:grid; gap:4px; font-size:13px; max-width:100% }
  .dashboardForm .btn { align-self:end }
  .dashboardForm p { flex-basis:100%; margin:0; color:var(--dim); font-size:13px }
  .controlList { padding:4px 18px; margin-bottom:16px; overflow-wrap:anywhere }
  .controlList .setting { flex-wrap:wrap; gap:8px }
  .insbar { top:96px }
  @media(max-width:1100px) { .seat { gap:12px } .desk>section,.watch { padding:16px } }
  @media(max-width:959px) {
    .pulse { top:var(--topbar-h); z-index:4; margin-bottom:6px }
    .insbar { position:static }
    html { scroll-padding-top:200px }
  }
  @media(max-width:760px) {
    .content { padding-top:0 }
    .desk { grid-template-columns:1fr; gap:12px }
    .pulse { font-size:12px; padding:8px 0 }
    .healthLine,.pulseStats { gap:4px 10px }
    .seat { grid-template-columns:minmax(0,1fr) minmax(0,1fr); gap:12px 18px }
    .seat .modelCaps { margin-top:0 }
    .seat .state { grid-area:1/2 }
    .watchfilters button { padding:8px 6px; font-size:12px }
    .home .hmstatus h1 { font-size:22px }
    .dashboardForm input { min-width:0 }
    .deskhead h2 { font-size:16px }
  }
  /* Shared surfaces and controls. Keep the same reading order at narrow widths. */
  #initialRead { margin:20vh auto; text-align:center; color:var(--dim) }
  .skip { position:fixed; top:-120px; left:16px; z-index:30; color:var(--accent); padding:12px; background:var(--panel) }
  .skip:focus { top:10px }
  .side { gap:24px; overscroll-behavior:contain }
  .navbtn { row-gap:2px; padding:11px; font-weight:620 }
  .navbtn.sel .navhint { color:var(--accent) }
  .navbtn.sel { box-shadow:inset 3px 0 var(--accent) }
  .navbtn svg { grid-row:1 / span 2 }
  .navhint { grid-column:2 / -1; line-height:1.4 }
  .pulse { border-bottom:1px solid var(--line); margin-bottom:22px }
  #activeNames { max-width:40ch }
  #attention { white-space:normal; overflow-wrap:anywhere; border-left:3px solid currentColor }
  .pulseStats a,.plans a,.desk a,.agentGrid a { color:var(--accent); text-underline-offset:3px; font-weight:600 }
  .home .hmstatus h1,.top h1 { font-size:clamp(24px,2.3vw,32px); letter-spacing:-.035em; line-height:1.15 }
  .ptabs { width:fit-content; max-width:100%; border:1px solid var(--line); background:var(--panel); padding:4px; border-radius:10px; flex-wrap:wrap; overflow:visible }
  .ptab { border-radius:7px; padding:7px 14px }
  .ptab.sel,.insbar .chip.sel { color:var(--accent); background:var(--accent-bg); box-shadow:none }
  .btn,.tab,.chip { font-size:13px; min-height:34px; font-weight:550 }
  .btn { background:var(--panel); border-color:var(--line2); border-radius:7px }
  .btn.primary,.btn.primary:hover,.count.bad,#menuDot { color:var(--onSolid) }
  .card,.q-sec,.ovcard,.lgcard,.inshead,.acard,.watch,.desk>section,.hmpanel,.plans {
    border-radius:14px; box-shadow:0 2px 3px #0b1a3806,0 8px 24px #0b1a3803;
  }
  .card,.controlList { padding:18px 20px; margin-bottom:16px }
  .setting { gap:12px; overflow-wrap:anywhere }
  .tag,.hint,.card .hint,.inshead .n { font-size:13px; line-height:1.5; opacity:1 }
  .card .ckh b,.content>div>section>h2,.controlList h2,.agentGrid h3,#agentTitle {
    font-size:18px; line-height:1.35; color:var(--text); text-transform:none; font-weight:650; letter-spacing:-.015em;
  }
  .guide { color:var(--dim); max-width:72ch; margin:0 0 16px }
  .plans,.q-sec { min-width:0; background:var(--panel); border:1px solid var(--line); padding:18px 20px }
  .plans .deskhead { margin:0 0 10px }
  .plans a { font-size:13px }
  .planGrid,.agentGrid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:18px }
  .plan { --series:var(--claude); min-width:0; overflow-wrap:anywhere }
  #plan-codex { --series:var(--codex); border-inline-start:1px solid var(--line); padding-left:22px }
  .planHead { display:flex; justify-content:space-between; align-items:center; gap:6px; flex-wrap:wrap; margin-bottom:6px }
  .planHead h2 { font-size:20px; margin:0; letter-spacing:-.02em; font-weight:680; text-transform:none; color:var(--series) }
  .planHead span,.planLine small,.planNote { font-size:13px; color:var(--dim) }
  .planLine { display:grid; align-items:center; grid-template-columns:48px minmax(0,1fr) 68px 74px; gap:8px; min-height:29px; font-size:14px }
  .planLine b,.planLine small { text-align:right }
  .planLine .trackUsed i:not(.spent,.hot) { background:var(--series) }
  .home .planNote { margin-top:6px; color:var(--faint) }
  .backendReading { grid-column:2/4; display:grid; gap:10px }
  .watchfilters { background:var(--panel2); border-radius:9px; padding:3px }
  .watchfilters button[aria-pressed=true] { background:var(--panel); box-shadow:0 1px 3px #0002; font-weight:600 }
  .trackUsed i { background:var(--accent) }
  .trackUsed i.hot { background:var(--warn) }
  .dayLine .trackUsed { height:10px }
  .q-sec { margin-top:16px; overflow-wrap:anywhere }
  .q-row.is-current { box-shadow:inset 3px 0 var(--accent); background:var(--accent-bg) }
  .q-name { min-height:28px; font-weight:600 }
  .q-pools { gap:16px; margin:12px 0; padding:14px; background:var(--panel2); border-radius:9px; border:0 }
  .q-poolbar { margin-top:12px }
  .acgrid { align-items:stretch; gap:16px }
  .acard { border-top:3px solid var(--line2) }
  .acard:focus-within { border-color:var(--accent) }
  .filters,th { background:var(--panel2) }
  th,td { padding-block:10px }
  #clientsWrap .card,#dimensionsWrap .card,#routesWrap .card,.links { overflow-x:auto }
  .dashboardForm { gap:12px; padding:8px 0; align-items:end }
  .dashboardForm + .dashboardForm,.dashboardForm + .setting { border-top:1px solid var(--line); margin-top:12px; padding-top:16px }
  .dashboardForm label { flex:1 1 150px; min-width:0; color:var(--dim); font-weight:550 }
  .dashboardForm input,.dashboardForm select { min-width:0; width:100%; min-height:38px; color:var(--text); background:var(--panel2) }
  .dashboardForm .btn { min-height:38px }
  .agentGrid h3 { margin-bottom:12px }
  .agentGrid p,.agentGrid dd { color:var(--dim); margin:0 0 10px }
  .agentGrid dl { padding:4px 0; border-top:1px solid var(--line); margin:16px 0 0 }
  .agentGrid dt { font:600 14px/1.6 var(--mono); margin-top:10px; overflow-wrap:anywhere }
  #agentMode,#agentActivity { font-size:17px; color:var(--text); font-weight:600 }
  .lgrow { padding-block:10px; border-bottom:1px solid var(--line) }
  .lgrow .lgrest { overflow-wrap:anywhere }
  .lgbar { background:var(--panel2) }
  .lgscroll { max-height:max(320px,calc(100vh - 460px)) }
  .insbar { position:static; padding-top:0 }
  .inshead .l,.ovlabel { text-transform:none; font:600 14px/1.4 var(--sans); letter-spacing:0 }
  .orsetup { max-width:760px; padding:24px }
  #keybox { background:var(--panel); border:1px solid var(--line); border-radius:16px; padding:24px; max-width:min(390px,92vw) }
  @media(max-width:1100px) {
    .q-sec { padding:14px }
    .pulse { position:static }
  }
  @media(max-width:760px) {
    .home,.planGrid,.agentGrid { grid-template-columns:minmax(0,1fr); gap:12px }
    .card,.controlList,.watch,.desk>section,.plans,.q-sec,.orsetup { padding:14px }
    .planLine { grid-template-columns:46px minmax(0,1fr) 57px 64px; gap:5px; font-size:13px }
    #plan-codex { border-left:0; padding:10px 0 0; border-top:1px solid var(--line) }
    .pulse { margin-bottom:14px }
    #activeNames { white-space:normal; overflow-wrap:anywhere }
    .pulseStats { width:100%; justify-content:space-between }
    .hmstatus { gap:6px }
    .backendReading { grid-column:1/-1 }
    .resetLine { flex-wrap:wrap; gap:4px 8px; padding-block:6px }
    .resetLine span { white-space:normal; overflow-wrap:anywhere }
    .ptab { padding:8px; gap:5px }
    .watchfilters { gap:1px }
    .btn,.ptab,.tab,.chip,.watchfilters button { min-height:40px }
    .dashboardForm label { flex-basis:100% }
    .content input:not([type=checkbox]),.content select,#keybox input { font-size:16px }
    .q-pools { padding:10px; gap:8px }
    .q-pf { font-size:16px }
    .agentGrid .card { margin-bottom:0 }
    .lgscroll { max-height:none }
    .lgrow { padding:10px; column-gap:6px }
  }
  @media(prefers-reduced-motion:reduce) {
    *,*::before,*::after { animation:none !important; transition:none !important; scroll-behavior:auto !important }
  }
  .agenda { background:var(--panel); border:1px solid var(--line); border-radius:16px; overflow:hidden; font-size:13px; min-width:0 }
  .agenda .deskhead { padding:18px 22px 0; margin-bottom:10px; color:var(--dim) }
  .agenda .deskhead h2 { font-size:20px }
  #hmHeadline { overflow-wrap:anywhere }
  .agenda .claude { --ink:var(--claude) }
  .agenda .codex { --ink:var(--codex) }
  .agenda .grok { --ink:var(--grok) }
  .agenda .deepseek { --ink:light-dark(#2457c3,#90baff) }
  .agenda .zai { --ink:light-dark(#7540ad,#d9a6ff) }
  .agenda .nano { --ink:light-dark(#a32968,#ff9acd) }
  .agenda .router { --ink:light-dark(#156270,#5fddec) }
  .agenda .kimi { --ink:light-dark(#625800,#e4ce52) }
  .agenda .moon { --ink:light-dark(#3f6410,#b8df85) }
  #horizons { background:linear-gradient(112deg,color-mix(in srgb,var(--accent) 9%,var(--panel)),color-mix(in srgb,var(--backend) 6%,var(--panel))); margin:0 20px 6px; padding:16px 26px 12px 16px; border-radius:12px; display:grid; gap:12px; --ink:var(--backend) }
  .lane { display:grid; grid-template-columns:78px 1fr; align-items:end; gap:4px 12px }
  .lane b { padding-bottom:5px }
  .rail { position:relative; background:linear-gradient(to top,transparent 10px,var(--line2) 10px 13px,transparent 13px) }
  .noMarks { background:var(--panel); padding:4px 8px; border-radius:6px; position:absolute; left:10% }
  .ticks { display:flex; justify-content:space-between; grid-column:2; color:var(--dim); font-size:12px; margin:0 -9px }
  .pin,.ordinal { display:grid; place-items:center; width:24px; height:24px; border-radius:50%; background:var(--ink); color:var(--onSolid); font-size:12px; font-weight:700; flex:none }
  .pin { position:absolute; transform:translateX(-50%); box-shadow:0 0 0 2px var(--panel); cursor:help }
  .resetAccount { --ink:var(--backend); border-bottom:1px solid var(--line); display:grid; grid-template-columns:minmax(145px,1fr) minmax(175px,1.15fr) minmax(345px,2.8fr) minmax(102px,.8fr); align-items:center; padding:12px 22px; gap:18px; overflow-wrap:anywhere }
  .resetWho,.slots { display:flex; align-items:center; gap:12px }
  .resetWho b,.resetWhen b,#costWeek b { font-size:15px; letter-spacing:-.015em }
  .agenda small { display:block; font-size:12px; color:var(--dim); line-height:1.4; margin-top:3px }
  .resetWho small:first-of-type { color:var(--ink); font-weight:600 }
  .flag { display:block; width:fit-content; max-width:100%; margin-top:4px; border-radius:6px; font-size:12px; padding:3px 6px; font-weight:600; background:color-mix(in srgb,currentColor 9%,transparent) }
  .flag.low { color:var(--warn) } .flag.empty { color:var(--bad) } .flag.soon { color:var(--accent) } .flag.fine { color:var(--ok) }
  .ring { width:52px; height:52px; position:relative; display:grid; place-items:center; flex:none; font-size:12px; font-weight:700 }
  .ring svg { position:absolute; inset:0; width:100%; height:100% }
  .windowBars { flex:1; display:grid; grid-template-columns:repeat(auto-fit,minmax(min(135px,100%),1fr)); gap:12px; font-size:13px }
  .slot .trackUsed { margin:6px 0; height:7px }
  .slot .trackUsed i { background:var(--ink) }
  .weekTrend { min-width:0; text-align:right }
  .weekTrend svg,.costPlot svg { display:block; width:100% }
  #costWeek:not(:empty) { padding:16px 22px; display:grid; grid-template-columns:1fr 3fr; align-items:center; gap:20px }
  .costLabels { display:flex; justify-content:space-between; gap:5px }
  .hourMap { display:grid; grid-template-columns:repeat(12,minmax(0,1fr)); gap:5px }
  .hourCell { text-align:center; display:grid; gap:4px; padding:7px 0; border-radius:6px; background:var(--panel2); overflow-wrap:anywhere }
  @media(max-width:1160px) {
    .resetAccount { grid-template-columns:1fr 1fr 2fr; gap:10px }
    .weekTrend { grid-column:1/3; display:flex; gap:10px; align-items:center; text-align:left }
    .weekTrend svg { width:110px; height:26px }
    .slots { grid-column:3; grid-row:1/3 }
    .hourMap { grid-template-columns:repeat(6,minmax(0,1fr)) }
  }
  @media(max-width:760px) {
    .agenda .deskhead { padding:14px 14px 0; gap:5px }
    #horizons { margin:0 10px; padding:12px 19px 10px 8px }
    .lane { grid-template-columns:57px 1fr; font-size:12px }
    .resetAccount { grid-template-columns:1fr 1.2fr; padding:14px; gap:10px }
    .resetWho { gap:6px }
    .slots { grid-column:1/-1; grid-row:auto; gap:8px }
    .windowBars { grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px; font-size:12px }
    .windowBars>:only-child { grid-column:1/-1 }
    .ring { width:45px; height:45px; font-size:11px }
    #costWeek:not(:empty) { grid-template-columns:1fr; padding:14px }
    .costLabels small:nth-child(even) { display:none }
  }
  /* The sign-in popup. It is a native dialog, so the browser keeps the
     keyboard inside it, closes it on Escape and puts focus back on the button
     that opened it. On a phone it fills the screen and its body scrolls.
     margin:auto is spelled out because the reset at the top of this sheet
     zeroes every margin, and a dialog with no margin sits in the corner. */
  .adlg { width:min(580px,calc(100vw - 24px)); max-height:min(760px,calc(100dvh - 24px)); margin:auto; padding:0; border:1px solid var(--line2); border-radius:14px; background:var(--panel); color:var(--text); font:inherit; box-shadow:0 24px 64px #0000008c; overflow:hidden; }
  .adlg[open] { display:flex; flex-direction:column; }
  .adlg::backdrop { background:#0a0f18b8; }
  .adhead { display:flex; align-items:center; gap:10px; padding:14px 18px; border-bottom:1px solid var(--line); }
  .adhead h2 { flex:1; min-width:0; margin:0; font-size:18px; line-height:1.35; font-weight:650; letter-spacing:-.015em; text-transform:none; color:var(--text); overflow-wrap:anywhere; }
  /* The title takes focus when the view changes so a screen reader says where
     you are. It is not a control, so it draws no ring. */
  .adhead h2:focus { outline:none; }
  .admsg { padding:10px 18px; font-size:13px; line-height:1.5; border-bottom:1px solid var(--line); color:var(--dim); overflow-wrap:anywhere; }
  .admsg.ok { color:var(--ok); } .admsg.warn { color:var(--warn); } .admsg.error { color:var(--bad); }
  .adbody { display:flex; flex-direction:column; gap:14px; padding:16px 18px 20px; overflow-y:auto; overscroll-behavior:contain; }
  .adbody p { margin:0; }
  .adbody h3 { margin:0; font-size:14px; line-height:1.4; font-weight:650; color:var(--text); text-transform:none; letter-spacing:0; }
  .ptiles { display:grid; grid-template-columns:repeat(auto-fill,minmax(160px,1fr)); gap:8px; }
  .ptile { display:grid; grid-template-columns:auto minmax(0,1fr); column-gap:10px; align-items:center; min-height:56px; padding:9px 12px; text-align:left; font:inherit; font-size:14px; font-weight:620; color:var(--text); background:var(--panel2); border:1px solid var(--line); border-radius:10px; cursor:pointer; }
  .ptile:hover { border-color:var(--accent); }
  .ptile .pdot { grid-row:1 / span 2; }
  .ptile .psub { grid-column:2; font-size:12px; font-weight:400; color:var(--dim); }
  .pfind { display:flex; flex-direction:column; gap:6px; }
  .pfind label,.adfield { font-size:13px; color:var(--dim); }
  .pfindrow { display:flex; gap:8px; }
  .pfindrow input { flex:1 1 auto; }
  .adlg input,.adlg select,.adlg textarea { box-sizing:border-box; width:100%; min-width:0; min-height:38px; padding:8px 10px; font:inherit; font-size:14px; color:var(--text); background:var(--bg); border:1px solid var(--line2); border-radius:7px; }
  .adlg textarea { font-family:var(--mono); font-size:13px; resize:vertical; white-space:pre; }
  .plist { max-height:252px; overflow-y:auto; background:var(--bg); border:1px solid var(--line2); border-radius:8px; }
  .popt { display:flex; justify-content:space-between; align-items:baseline; gap:12px; padding:9px 12px; font-size:14px; cursor:pointer; }
  .popt .k { flex:none; font-size:12px; color:var(--dim); }
  .popt:hover,.popt.on { background:var(--accent-bg); }
  .pnone { padding:10px 12px; font-size:13px; color:var(--dim); }
  .adsec { display:flex; flex-direction:column; gap:10px; padding:14px; background:var(--panel2); border:1px solid var(--line); border-radius:10px; min-width:0; }
  .adsec .hint,.adbody>.hint { margin-left:0; font-size:13px; line-height:1.5; color:var(--dim); }
  .adfield { display:flex; flex-direction:column; gap:4px; }
  .adcmd { display:block; padding:10px 12px; font:13px/1.5 var(--mono); color:var(--text); background:var(--bg); border:1px solid var(--line); border-radius:7px; white-space:pre-wrap; overflow-wrap:anywhere; }
  .adwarn { padding-left:10px; border-left:3px solid var(--warn); font-size:13px; line-height:1.5; color:var(--warn); }
  .adst { font-size:13px; line-height:1.5; color:var(--dim); overflow-wrap:anywhere; }
  .adst.ok { color:var(--ok); } .adst.warn { color:var(--warn); } .adst.error { color:var(--bad); }
  .adacts { display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
  .adacts a.btn { text-decoration:none; display:inline-flex; align-items:center; }
  .adhd { display:flex; flex-wrap:wrap; align-items:baseline; gap:8px; }
  .adhd .tag { font-size:12px; color:var(--dim); }
  @media (max-width:560px) {
    .adlg { width:100vw; max-width:100vw; height:100dvh; max-height:100dvh; margin:0; border:0; border-radius:0; }
    .adhead { padding:12px 16px; } .adbody { padding:14px 16px 24px; } .admsg { padding:10px 16px; }
    .ptiles { grid-template-columns:repeat(2,minmax(0,1fr)); }
    /* 16px keeps a phone from zooming the page when a field takes focus. */
    .adlg input,.adlg select,.adlg textarea { font-size:16px; min-height:44px; }
    .adlg .btn { min-height:44px; }
    .pfindrow { flex-wrap:wrap; } .pfindrow .btn { flex:1 1 auto; }
    .popt { padding:12px; }
  }
  @media print {
    .pin,.ordinal { border:1px solid currentColor; color:black }
    .agenda { overflow:visible }
    .resetAccount { break-inside:avoid }
  }
</style>
<script>
(function () {
  var t = null;
  try { t = localStorage.getItem('teamclaude-dashboard-theme'); } catch (e) {}
  if (t !== 'light' && t !== 'dark') t = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', t);
})();
</script>
</head>
<body>
<p id="initialRead" role="status">Connecting to TeamRouter…</p>
<div id="keybox">
  <h1>TeamRouter</h1>
  <form id="pwForm" style="display:none">
    <p class="sub">Sign in to view status.</p>
    <input id="pwUser" aria-label="Username" placeholder="Username" autocomplete="username" spellcheck="false" autocapitalize="off">
    <input id="pwPass" aria-label="Password" type="password" placeholder="Password" autocomplete="current-password">
    <button id="pwGo" type="submit">Sign in</button>
    <p id="pwErr" role="alert" class="kerr"></p>
    <p class="or">Or enter the proxy key.</p>
  </form>
  <p id="pwHere" class="hint" style="display:none">Password sign-in works only at this proxy's own address: its IP address, or the Instance address set on its Settings page.</p>
  <p class="sub" id="keySub">Enter your proxy key to view status.</p>
  <input id="key" aria-label="Proxy key" type="password" placeholder="tc-..." autocomplete="off">
  <br><button id="go">Connect</button>
</div>
<div id="app" class="shell" style="display:none">
  <a class="skip" href="#main">Skip to content</a>
  <aside class="side" id="side" aria-label="Pages">
    <div class="brand">${logoMarkup()}TeamRouter<button id="closeMenu" class="closemenu" type="button" aria-label="Close menu"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
    <div id="instances" style="display:none">
      <label for="instance">Instance</label>
      <select id="instance"></select>
    </div>
    <nav id="nav"></nav>
    <div class="sidefoot">
      <button id="theme" class="themebtn" type="button" title="Switch between dark and light"></button>
      <span id="foot"></span>
    </div>
  </aside>
  <header class="topbar" id="topbar">
    <button id="menuBtn" type="button" aria-expanded="false" aria-controls="side"><span class="mic"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg><i id="menuDot" aria-hidden="true" style="display:none"></i></span><span class="sr">Menu, </span><span id="menuLabel">Home</span></button>
  </header>
  <div id="scrim"></div>
  <main class="content" id="main" tabindex="-1">
  <div class="wrap">
    <div class="pulse">
      <div class="pulseLine">
        <div class="healthLine"><b id="health">Connecting</b><span id="address"></span></div>
        <div class="pulseStats"><a id="activeNames" href="#sessions"></a><a id="liveAgents" href="#sessions"></a><b id="liveRate"></b><a id="liveQueue" href="#routing"></a></div>
      </div>
      <a id="attention" href="#problems" role="status"></a>
    </div>
    <div class="top" id="pageTop">
      <h1 id="pageTitle">Home</h1>
      <p class="sub" id="summary"></p>
    </div>
    <div id="pageTabs" class="ptabs" style="display:none"></div>
    <div id="err" role="alert"></div>
    <div id="problems" class="plist"></div>
    <div id="note" role="status"></div>
    <div id="instanceNote" style="display:none"><span id="instanceText"></span> <button id="instanceBack" class="more" type="button">Back to this machine</button></div>
    <div id="caller" style="display:none"><span id="callerText"></span> <button id="changeKey" class="more" type="button">Change key</button></div>

    <section id="page-overview" class="home">
      <header class="hmstatus">
        <h1 id="hmHeadline"></h1>
        <p class="hmmeta"><i id="hmLive" class="hmlive" aria-hidden="true"></i><span id="hmMeta"></span></p>
      </header>
      <div id="hmAlert" class="hmalert" role="status" style="display:none">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l10 18H2zM12 10v4M12 17v.5"/></svg>
        <p><b id="hmAlertTitle"></b> <span id="hmAlertText"></span></p>
        <button id="hmAlertBtn" class="hmbtn" type="button"></button>
      </div>
      <section class="agenda" aria-labelledby="agendaTitle">
        <div class="deskhead"><h2 id="agendaTitle">Next resets</h2><span>Local time · Numbers match the accounts below</span></div>
        <div id="horizons"></div>
        <div id="schedule"></div>
        <div id="costWeek"></div>
      </section>
      <section aria-labelledby="plansTitle" class="plans">
        <div class="deskhead"><h2 id="plansTitle">Highest use by subscription</h2><a href="#accounts">Manage sign-ins</a></div>
        <div class="planGrid">
          <div class="plan" id="plan-anthropic"></div>
          <div class="plan" id="plan-codex"></div>
        </div>
      </section>
      <div class="desk">
        <section class="returns" aria-labelledby="returnTitle">
          <div class="deskhead"><h2 id="returnTitle">Accounts back in 72 hours</h2><b id="returnCount"></b></div>
          <div id="returnBars"></div>
          <p id="returnHint"></p>
        </section>
        <section class="upcoming">
          <div class="deskhead"><h2>Next four windows</h2><a href="#quota">All limits ↗</a></div>
          <div id="resetList"></div>
        </section>
      </div>
      <section class="watch">
        <div class="deskhead"><h2>Account health</h2>
          <div class="watchfilters" role="group" aria-label="Show accounts">
            <button id="allSeats" type="button">All</button>
            <button id="lowSeats" type="button">Low on 5-hour quota</button>
            <button id="backSeats" type="button">Back within 72h</button>
          </div>
        </div>
        <div id="watchRows"></div>
      </section>
      <section id="hmAnswers" class="hmanswers" aria-label="The pool at a glance"></section>
      <section class="hmpanel" aria-labelledby="hmWeekTitle">
        <div class="hmphead"><div>
          <h2 id="hmWeekTitle"><span class="hmd8">The week ahead</span><span class="hmh24">Next 24 hours</span></h2>
          <p>The pool row is the fleet forecast. Account rows show only what is known now.</p>
        </div></div>
        <div id="hmLegend" class="hmlegend" aria-label="Legend"></div>
        <div id="hmWeek" class="hmsched" role="table" aria-labelledby="hmWeekTitle"></div>
      </section>
      <section class="hmlower">
        <div class="hmpanel">
          <div class="hmphead">
            <div><h2 id="hmReqTitle">Requests</h2><p id="hmReqSub"></p></div>
            <div id="hmReqKeys" class="hmkeys"></div>
          </div>
          <div id="hmChart"></div>
        </div>
        <div class="hmpanel">
          <div class="hmphead">
            <div><h2>Recent events</h2></div>
            <a class="hmmore" href="#logs">Event history<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg></a>
          </div>
          <ul id="hmEvents" class="hmevents"></ul>
        </div>
      </section>
    </section>

    <section id="page-quota" style="display:none">
      <p class="guide">Bars show what’s left. Select an account for reset times and quota details.</p>
      <div id="tabs" class="tabs"></div>
      <div id="resetAlerts" class="plist"></div>
      <div id="accounts"></div>
    </section>

    <section id="page-sessions" style="display:none">
      <p class="guide">Each row is a conversation. An active session can have more than one conversation. Scroll the table for token counts.</p>
      <div id="topConsumers" class="card controlList"></div>
      <p class="sub" id="sessionsEmpty" style="display:none"></p>
      <div id="sessionsWrap" style="display:none">
        <div class="card" style="padding:0">
          <div class="filters">
            <label>Project <select id="fProject"></select></label>
            <label>Client <select id="fClient"></select></label>
            <span class="hint" id="sessionCount"></span>
          </div>
          <div style="padding:4px 6px;overflow-x:auto" tabindex="0" role="region" aria-label="Session assignments"><table id="sessions"></table></div>
        </div>
      </div>
    </section>

    <section id="page-clients" style="display:none">
      <div id="connectCard" class="card ckeys connect" style="display:none">
        <div class="ckh"><b>Connect your tools</b><span class="hint">Points Claude Code, the Codex CLI and Grok Build on this machine at this proxy, by writing their settings for you.</span></div>
        <div id="connectRows"></div>
        <div class="cfoot"><button id="connectAll" class="btn primary" type="button">Connect all</button><span id="connectStatus" class="st" style="display:none"></span></div>
      </div>
      <div id="clientKeys" class="card ckeys" style="display:none">
        <div class="ckh"><b>Client keys</b><span class="hint">One per machine or agent of yours. Requests made with a key are counted here under its name.</span></div>
        <form id="ckForm" autocomplete="off">
          <input id="ckName" maxlength="64" placeholder="Name, e.g. laptop or ci-agent" aria-label="Client key name">
          <button id="ckCreate" class="btn primary" type="submit">Generate key</button>
        </form>
        <div id="ckStatus" class="st" style="display:none"></div>
        <div id="ckIssued" class="issued" style="display:none"></div>
        <table id="ckList"></table>
      </div>
      <p class="sub" id="clientsEmpty" style="display:none">No client usage yet. Requests made with a client key are counted here under the key's name, and per configured usage dimension (proxy.usageDimensions).</p>
      <div id="usageViewWrap" class="actions" style="display:none"></div>
      <div id="clientsWrap" style="display:none">
        <h2 id="clientsHeading">Clients</h2>
        <div class="card" style="padding:4px 6px"><table id="clients"></table></div>
      </div>
      <div id="dimensionsWrap"></div>
    </section>

    <section id="page-insights" style="display:none">
      <div class="insbar">
        <div id="insScopeWrap" class="insscope" style="display:none"><div id="insScope" class="chips" role="group" aria-label="Machines"></div></div>
        <div id="insRange" class="chips" role="group" aria-label="Range"></div>
        <div id="insImported" class="chips" role="group" aria-label="Imported history" style="display:none"></div>
        <span id="insStamp" class="insstamp" role="status"></span>
      </div>
      <p class="sub" id="insNote" style="display:none"></p>
      <div id="insBody"></div>
      <details class="insabout">
        <summary>How these figures are made</summary>
        <p>The API cost is an estimate: what these tokens would cost at the providers' list prices, with cache writes at the 5-minute rate. Third-party backends and unknown models are not priced. Anything marked projected, or drawn with a dashed edge, is a projection from recent full days, not a measurement. Tokens include cache reads and writes. History imported with <code>teamclaude usage import</code> is usage from before the proxy began recording, read from T3 Code's own records. It is shown under the account name (imported), since T3 Code does not say which account it was, and is counted only while Include imported is on. With all machines shown, only what is older than the first recording on any of them is taken, so that nothing one machine recorded is added again from another's import. Days follow each proxy's clock; a year of days and the last 48 hours are kept in its state file.</p>
      </details>
    </section>

    <section id="page-accounts" style="display:none">
      <p id="acSummary" class="acsum"></p>
      <div id="addBar" class="addbar"></div>
      <div id="signIn" class="signin" style="display:none"></div>
      <div id="acTabs" class="tabs actabs"></div>
      <div class="acbar">
        <input id="acSearch" type="search" placeholder="Search name, provider or status" aria-label="Search accounts by name, provider or status" autocomplete="off">
        <div id="acStates" class="chips"></div>
      </div>
      <p id="acNote" class="acnote" style="display:none"></p>
      <div id="accountCards" class="acgrid"></div>
    </section>

    <section id="page-openrouter" style="display:none">
      <p id="orMeta" class="ormeta" style="display:none"></p>
      <div id="orBody"></div>
      <div id="orSetup" class="ovcard orsetup" style="display:none">
        <span id="orSetupLabel" class="ovlabel"></span>
        <h2 id="orSetupTitle"></h2>
        <p id="orSetupText"></p>
        <form id="orForm" class="orform">
          <input id="orKey" type="password" placeholder="sk-or-v1-…" autocomplete="off" spellcheck="false" autocapitalize="off" aria-label="OpenRouter management key">
          <button id="orSave" class="btn orsave" type="submit">Save key</button>
          <button id="orCancel" class="btn" type="button">Cancel</button>
        </form>
        <p class="orhow">Create one at <span class="orurl">openrouter.ai/settings/management-keys</span>. Read-only is enough: it reads your balance and activity but cannot run models or change anything. It is saved in this proxy's config file and sent only to openrouter.ai.</p>
        <p id="orStatus" class="cardnote"></p>
      </div>
      <div id="orFoot" class="orfoot" style="display:none">
        <p id="orExplain">The balance is credits bought minus credits used, today included. Activity covers the last 30 completed UTC days, so today's spend shows up tomorrow.</p>
        <div class="oractions">
          <button id="orReplace" class="btn" type="button">Replace key</button>
          <button id="orRemove" class="btn danger" type="button">Remove key</button>
          <span id="orFootStatus" class="cardnote"></span>
        </div>
      </div>
    </section>

    <section id="page-logs" style="display:none">
      <div class="lghead">
        <h1 class="lgtitle">Logs</h1>
        <div class="lgseg" role="group" aria-label="Which events">
          <button id="logAll" type="button" aria-pressed="true">All events</button>
          <button id="logErrors" type="button" aria-pressed="false">Errors</button>
        </div>
      </div>
      <div class="lgcard">
        <div class="lgbar">
          <label class="lgsearch">
            <input id="logSearch" type="search" placeholder="Search message, account, model, client, status" aria-label="Search the loaded events" autocomplete="off">
            <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>
          </label>
          <label class="lgsel"><span>Kind</span><select id="logKind"></select></label>
          <label class="lgsel"><span>Provider</span><select id="logProvider"></select></label>
          <label class="lgsel lgacct"><span>Account</span><select id="logAccount"></select></label>
          <button id="logDownload" class="btn" type="button">Download JSON</button>
          <button id="logPause" class="lgicon" type="button"><svg viewBox="0 0 24 24" aria-hidden="true"><path id="logPauseIcon" d=""/></svg></button>
        </div>
        <div class="lgscroll" tabindex="0" role="region" aria-label="Events, newest first"><div id="logs" role="list"></div></div>
        <div class="lgfoot"><span id="logLive"></span><span id="logCount"></span></div>
      </div>
      <p class="hint">Requests, sign-ins, sign-outs, rotation, changes and Codex reset credits, newest first. Kept in the proxy's memory (the last ${EVENT_LOG_CAPACITY} events); a restart starts a fresh log.</p>
    </section>

    <section id="page-problems" style="display:none">
      <div id="problemList" class="plist"></div>
    </section>

    <section id="page-routing" style="display:none">
      <h2>How requests get assigned</h2>
      <div class="card" id="modeCard"></div>
      <div id="ruleControls" class="card controlList" style="display:none">
        <div class="setting"><b id="paceCurrent"></b><button class="btn" id="paceSave">Toggle pacing</button></div>
        <h2>Model rules</h2>
        <div id="ruleList"></div>
        <div class="dashboardForm">
          <label>Rule name<input id="ruleName" placeholder="Writing"></label>
          <label>Model patterns<input id="ruleMatch" placeholder="*sonnet*, *opus*"></label>
          <label>Accounts<input id="ruleAccounts" placeholder="Blank for all accounts"></label>
          <button class="btn" id="ruleSave">Save rule</button>
          <p>Separate names with commas. Saving an existing name replaces its rule. The first match wins.</p>
        </div>
      </div>
      <h2>Rotation history</h2>
      <div class="card controlList" id="rotationList"></div>
      <div id="routesWrap" style="display:none">
        <h2>Routes</h2>
        <div class="card" style="padding:4px 6px"><table id="routes"></table></div>
      </div>
    </section>

    <section id="page-t3" style="display:none" aria-labelledby="agentTitle">
      <h2 id="agentTitle">What T3 Code can read</h2>
      <p class="guide">These readings cover the whole proxy. TeamRouter cannot identify a T3 Code thread or confirm that T3 Code is connected.</p>
      <div class="agentGrid">
        <section class="card">
          <h3>Local status</h3>
          <p id="agentActivity"></p>
          <p id="agentPacing"></p>
          <dl>
            <dt>/teamclaude/status</dt><dd>Accounts, routes and conversation counts. Session details depend on your settings.</dd>
            <dt>/teamclaude/quota</dt><dd>Saved limits and reset times by account, plus weighted totals for known plans.</dd>
            <dt>/teamclaude/insights</dt><dd>Recorded use and estimated API costs.</dd>
            <dt>/teamclaude/logs</dt><dd>Recent requests, warnings and switches.</dd>
          </dl>
          <a href="#sessions">View sessions</a>
        </section>
        <section class="card">
          <h3>MCP access</h3>
          <p id="agentMode"></p>
          <p>With MCP enabled, an authorized agent can ask <code>/teamclaude/mcp</code> for these tools.</p>
          <dl>
            <dt>get_status</dt><dd>Which accounts can serve requests and why others are waiting.</dd>
            <dt>get_quota</dt><dd>Quota readings without contacting a provider.</dd>
            <dt>get_settings</dt><dd>Switch thresholds, routes and refresh schedules.</dd>
          </dl>
          <p>Client keys only allow reads over MCP. Full control lets an operator change settings and remove accounts.</p>
          <a href="#settings">Open setup</a>
        </section>
      </div>
    </section>

    <section id="page-settings" style="display:none">
      <div class="deskhead"><h2>Warnings and agent access</h2><button class="btn" id="goLinks" type="button" hidden>Linked instances</button></div>
      <div class="card controlList">
        <div class="dashboardForm">
          <label>Warn at % used<input id="warnAt" type="number" min="1" max="100"></label>
          <button class="btn" id="warnSave">Save warning level</button>
          <button class="btn" id="notifyToggle"></button>
          <p>Alerts apply to this browser while the dashboard is open. They do not change rotation.</p>
        </div>
        <div class="dashboardForm" id="operatorControls" style="display:none">
          <label>MCP endpoint<select id="mcpMode"><option value="">Choose mode</option><option value="off">Off</option><option value="read">Read only</option><option value="full">Full control</option></select></label>
          <button class="btn" id="mcpSave">Apply</button><span id="mcpCurrent"></span>
          <p id="storagePaths"></p>
        </div>
      </div>
      <div class="card">
        <div class="setting" id="nameRow" style="display:none">
          <div><b>Instance name</b><span class="tag">What the Instance picker calls this machine. Empty uses the host name. Saved to the config file.</span></div>
          <span class="thr">
            <label for="nameVal">Name</label>
            <input id="nameVal" aria-label="Instance name" class="name" maxlength="64" spellcheck="false" autocomplete="off">
            <button id="nameSet" class="btn" type="button">Save</button>
          </span>
        </div>
        <div class="setting" id="addrRow" style="display:none">
          <div><b>Instance address</b><span class="tag">The address the link gives other machines. Set it in a Docker container. Empty uses a guess.</span></div>
          <span class="thr">
            <label for="addrVal">Address</label>
            <input id="addrVal" aria-label="Instance address" class="addr" spellcheck="false" autocomplete="off" placeholder="http://100.64.0.2:3456">
            <button id="addrSet" class="btn" type="button">Save</button>
          </span>
        </div>
        <div class="setting">
          <div><b>Switch threshold</b><span class="tag">The share of a quota window at which rotation leaves an account. Saved to the config file.</span></div>
          <span class="thr">
            <label for="thrVal">Switch at</label>
            <input id="thrVal" aria-label="Switch at percent used" type="number" min="1" max="100" step="0.1" inputmode="decimal">
            <span>%</span>
            <button id="thrSet" class="btn" type="button">Set</button>
          </span>
        </div>
        <div class="setting">
          <div><b>Config</b><span class="tag">Re-read the config file, as after a hand edit or a sign-in in another terminal.</span></div>
          <button id="reload" class="btn" type="button">Reload config</button>
        </div>
        <div class="setting">
          <div><b>Quota refresh</b><span class="tag">How often the proxy re-reads every account's quota in the background. Saved to the config file.</span></div>
          <span class="thr">
            <label for="probeEvery">Refresh</label>
            <select id="probeEvery" aria-label="Quota refresh interval"></select>
          </span>
        </div>
        <div class="setting" id="ospRow" style="display:none">
          <div><b>Outside spend</b><span class="tag">Hide an account's "outside" share when it is at or below this. 0 shows every share. Saved to the config file.</span></div>
          <span class="thr">
            <label for="ospVal">Hide at or below</label>
            <input aria-label="Hide outside use at or below percent" id="ospVal" type="number" min="0" max="100" step="0.1" inputmode="decimal">
            <span>%</span>
            <button id="ospSet" class="btn" type="button">Set</button>
          </span>
        </div>
        <div class="setting">
          <div><b>Quota</b><span class="tag">Read every account's quota now. Zero-spend: it asks the usage endpoints, not the model.</span></div>
          <button id="probe" class="btn" type="button">Probe quotas</button>
        </div>
        <div class="setting" id="pwRow" style="display:none">
          <div><b>Dashboard password</b><span class="tag" id="pwTag">Sign in from another machine with a username and password instead of the proxy key. Saved to the config file as a hash.</span></div>
          <form class="thr" id="pwSetForm">
            <input id="pwSetUser" class="pw" placeholder="Username" maxlength="64" spellcheck="false" autocomplete="username" autocapitalize="off" aria-label="Username">
            <input id="pwSetPass" class="pw" type="password" placeholder="New password" autocomplete="new-password" aria-label="New password">
            <button id="pwSet" class="btn" type="submit">Save</button>
            <button id="pwOff" class="btn" type="button" style="display:none">Turn off</button>
          </form>
        </div>
        <div class="setting">
          <div><b>Proxy key</b><span class="tag">Forget the key this browser stored and enter another.</span></div>
          <button id="forgetKey" class="btn" type="button">Change key</button>
        </div>
      </div>
      <div id="updates" class="card ckeys links upd" style="display:none">
        <div class="ckh"><b>Updates</b><button id="updAll" class="btn" type="button" disabled>Update all</button></div>
        <table id="updList"></table>
        <p class="hint">Each machine pulls the branch its checkout follows, builds it while the current version keeps serving, checks the new one, then moves traffic over without dropping requests.</p>
      </div>
      <div id="acctSync" class="card ckeys links" style="display:none">
        <div class="ckh"><b>Account sync</b><span class="hint">Share Claude, Codex and Grok sign-ins between your own machines: an account signed in on one is then signed in on all of them, and they take turns renewing it so none signs another out. Either one of your machines keeps the sign-ins for the others, or they go through your callback.net account.</span></div>
        <div id="syncBody"></div>
        <div id="syncSignIn"></div>
        <p class="hint" id="syncHint"></p>
      </div>
      <div id="links" tabindex="-1" class="card ckeys links" style="display:none">
        <div class="ckh"><b>Linked instances</b><span class="hint">TeamClaude on your other machines. Each one linked here is in the Instance picker at the top of the sidebar, where every page shows that machine.</span></div>
        <table id="linkList"></table>
        <p class="hint" id="linkEmpty" style="display:none">No machine is linked yet.</p>
        <p class="st warn" id="linkUnsupported" style="display:none">This instance runs a version that cannot be linked from the dashboard. Update it to manage its links here.</p>
        <form id="linkForm" autocomplete="off">
          <div class="sub2">Link another machine</div>
          <div class="row"><label for="linkPaste">Its link</label><input id="linkPaste" type="password" placeholder="From its dashboard: Settings, Linked instances, Show key, Copy link" spellcheck="false"></div>
          <div class="row"><label for="linkUrl">Its address</label><input id="linkUrl" placeholder="http://100.64.0.2:3456" spellcheck="false"></div>
          <div class="row"><label for="linkKey">Its proxy key</label><input id="linkKey" type="password" placeholder="From its dashboard: Settings, Linked instances, Show key" spellcheck="false"><button id="linkTest" class="btn" type="button">Test</button></div>
          <div class="row"><label for="linkName">Name it</label><input id="linkName" maxlength="64" placeholder="e.g. desktop" spellcheck="false"></div>
          <label class="check"><input id="linkBack" type="checkbox" checked><span id="linkBackText">Link back too: list this machine on it, so its dashboard shows this one</span></label>
          <div id="linkBackFields">
            <div class="row"><label for="linkSelfUrl" id="linkSelfUrlLabel">This machine, as it reaches it</label><input id="linkSelfUrl" list="linkSelfUrls" placeholder="http://100.64.0.1:3456" spellcheck="false"><datalist id="linkSelfUrls"></datalist></div>
            <div class="row"><label for="linkSelfName" id="linkSelfNameLabel">Name for this machine there</label><input id="linkSelfName" maxlength="64" spellcheck="false"></div>
          </div>
          <div id="linkBackBlocked" class="st warn" style="display:none"></div>
          <div class="row"><button id="linkAdd" class="btn primary" type="submit">Link</button><span id="linkStatus" class="st"></span></div>
        </form>
        <div class="own" id="ownKey"><span id="ownKeyLabel">This machine's link, or its proxy key and address, for linking it from another machine's dashboard.</span><button id="ownKeyShow" class="btn" type="button">Show key</button></div>
        <div id="ownKeyBox" class="issued" style="display:none"></div>
      </div>
    </section>
  </div>
  </main>
</div>
<dialog id="addDlg" class="adlg" aria-labelledby="addDlgTitle">
  <div class="adhead">
    <button type="button" id="addDlgBack" class="btn" style="display:none">Back</button>
    <h2 id="addDlgTitle" tabindex="-1">Sign in</h2>
    <button type="button" id="addDlgClose" class="btn">Close</button>
  </div>
  <div id="addDlgMsg" class="admsg" role="status" style="display:none"></div>
  <div id="addDlgBody" class="adbody"></div>
</dialog>
<script>
(function () {
  'use strict';
  var KEY = 'teamclaude-dashboard-key';
  var THEME_KEY = 'teamclaude-dashboard-theme';
  var POLL_MS = 5000;
  var timer = null;
  var lastStatus = null;
  var sessionFilters = { project: '', client: '' };
  var sortState = { sessions: { key: 'lastSeen', dir: 'desc' } };
  // The usage window applies to every table the usage trackers feed (Clients
  // and each configured dimension), so it is page state rather than per-table:
  // two controls left on different windows would invite reading one table's
  // number against the other's. Like the sort, it survives the poll.
  var usageView = 'total';
  var usageButtons = [];
  var UNAVAILABLE_TEXT = ${JSON.stringify(UNAVAILABLE_TEXT)};

  // The sidebar, in the order an operator reaches for things. Every page is
  // rendered on each poll and only shown or hidden, so switching pages never
  // waits on the network and a page left open keeps up with the fleet.
  // The old pages keep their keys, so a bookmark or a link to #quota still
  // opens what it did; each now sits as a tab inside one of six sidebar groups.
  var PAGES = [
    { key: 'overview', label: 'Home' },
    { key: 'quota', label: 'Limits' },
    { key: 'accounts', label: 'Sign-ins' },
    { key: 'sessions', label: 'Sessions' },
    { key: 'insights', label: 'Insights' },
    { key: 'openrouter', label: 'OpenRouter' },
    { key: 'logs', label: 'Events' },
    { key: 'problems', label: 'Problems' },
    { key: 'settings', label: 'Setup' },
    { key: 'clients', label: 'Clients' },
    { key: 't3', label: 'T3 Code' },
    { key: 'routing', label: 'Routing' },
  ];
  // A group's key is also a fragment (#activity), for the groups whose key is
  // not already an old page's; #accounts, #logs and #settings keep meaning
  // the page of that name.
  var GROUPS = [
    { key: 'home', label: 'Overview', hint: 'Limits and resets', pages: ['overview'], icon: 'M4 11l8-7 8 7v9h-5v-6H9v6H4z' },
    { key: 'accounts', label: 'Accounts', hint: 'Sign-ins and sessions', pages: ['quota', 'accounts', 'sessions'], icon: 'M12 3l8 3v6c0 4.5-3.4 8-8 9-4.6-1-8-4.5-8-9V6z' },
    { key: 'spend', label: 'Usage & Cost', hint: 'Insights and OpenRouter', pages: ['insights', 'openrouter'], icon: 'M4 20V10M10 20V4M16 20v-7M22 20H2' },
    { key: 'routing', label: 'Routing', hint: 'Pacing and model rules', pages: ['routing'], icon: 'M4 6h16M4 12h16M4 18h10' },
    { key: 'logs', label: 'Diagnostics', hint: 'Events and problems', pages: ['logs', 'problems'], icon: 'M6 3h12v18H6zM9 8h6M9 12h6M9 16h4' },
    { key: 'settings', label: 'Settings', hint: 'Setup, clients and T3 Code', pages: ['settings', 'clients', 't3'], icon: 'M4 7h10M18 7h2M4 17h4M12 17h8M14 5v4M8 15v4' },
  ];
  var currentPage = 'overview';
  // The linked instance this page shows (peers.js), or '' for the machine it
  // was opened on. Every request goes through at(), so each page, button and
  // sign-in acts on the instance shown. Switching reloads the page: nothing
  // one instance's page holds (its logs, its notes) carries over to another.
  var INSTANCE = 'teamclaude-dashboard-instance';
  var peer = localStorage.getItem(INSTANCE) || '';
  var peerUrl = '';
  // Whether this machine has let the page's key reach the linked instance yet.
  // Nothing is relayed before it has: the relay's 403 for a client key would
  // read as a bad key and throw a valid one away.
  var peerChecked = false;
  function at(url) {
    return peer ? '/teamclaude/peers/' + encodeURIComponent(peer) + url.slice('/teamclaude'.length) : url;
  }
  function pickInstance(name) {
    if (name) localStorage.setItem(INSTANCE, name); else localStorage.removeItem(INSTANCE);
    peer = name;
    if (typeof location !== 'undefined') location.reload();
  }
  // Sidebar buttons and red counts by group; tabs and their counts by page.
  var navButtons = {};
  var navCounts = {};
  var tabButtons = {};
  var tabCounts = {};
  // The tab last open in each group, so its sidebar button goes back to it.
  var groupTab = {};
  // Each page's count, for the group total; only a red count reaches the sidebar.
  var badCounts = {};
  // Which provider tab the quota page is showing; kept across polls.
  var currentTab = 'all';
  // Open "Show" expanders, by card or row. No prototype: an account named
  // __proto__ would otherwise set it.
  var expanded = Object.create(null);
  var logState = { generation: null, events: [] };
  var logsRead = false;
  var logsRefused = false;
  var logFilters = { kind: 'all', provider: '', account: '', query: '', errors: false };
  var logFrozen = null;
  var logReadAt = 0;
  var logShown = { drawn: 0, matched: 0 };
  var LOG_TABS = [{ id: 'logAll', errors: false }, { id: 'logErrors', errors: true }];
  var LOG_ROWS_DRAWN_PER_RENDER = 500;
  var LOG_PAUSE = { live: { label: 'Pause', icon: 'M9 6v12M15 6v12' }, paused: { label: 'Resume', icon: 'M8 5.5v13l10.5-6.5z' } };
  var logError = null;
  var logsInFlight = false;

${SHARED_CONSTS}

${SHARED_HELPERS}

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = displayText(text);
    return e;
  }

  function button(cls, text, onClick) {
    var b = el('button', cls, text);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  }

  function fmtNum(n) {
    n = Number(n) || 0;
    if (n >= 1e6) return (n / 1e6).toFixed(1) + 'm';
    if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
    return String(n);
  }

  function fmtIn(sec) {
    if (sec == null) return '';
    var s = Math.max(0, Math.round(sec));
    if (s < 3600) return Math.round(s / 60) + 'm';
    if (s < 86400) return (s / 3600).toFixed(1) + 'h';
    return (s / 86400).toFixed(1) + 'd';
  }

  // Absolute wall-clock of a future timestamp: "17:30" today, "Wed 09:00"
  // beyond 24h — the countdown says how long, this says when.
  function fmtClock(ts) {
    var d = new Date(ts);
    var time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (d.toDateString() !== new Date().toDateString()) {
      return d.toLocaleDateString([], { weekday: 'short' }) + ' ' + time;
    }
    return time;
  }

  function resetText(resetAt) {
    var t = parseTs(resetAt);
    if (isNaN(t) || t <= Date.now()) return '';
    return 'resets in ' + fmtUntil((t - Date.now()) / 1000) + ' · ' + fmtClock(t);
  }

  function pctText(fraction) {
    return Math.round(fraction * 100) + '%';
  }

  // One quota column: the label and what is left on top, the bar, the reset
  // under it. The bar fills with what is LEFT, so a full green bar is an
  // account with its window ahead of it.
  function meterEl(m) {
    var box = el('div', m ? 'meter' : 'meter none');
    if (!m) { box.appendChild(el('div', 'mt', '—')); return box; }
    var top = el('div', 'mt');
    top.appendChild(el('span', '', m.label));
    top.appendChild(el('b', m.tone === 'unknown' ? '' : m.tone, meterFigure(m.left, m.note)));
    if (typeof m.seenAt === 'number') top.title = m.label + readAgeText(m.seenAt).replace(/^,/, ':');
    box.appendChild(top);
    var bar = el('div', 'bar');
    var fill = el('i', m.tone === 'warn' || m.tone === 'bad' ? m.tone : '');
    fill.style.width = (m.left == null ? 0 : m.left * 100) + '%';
    bar.appendChild(fill);
    box.appendChild(bar);
    // A note (a window that reset unread) goes under the bar, where it can
    // wrap: the figure's slot beside the label does not, and a narrow card
    // would squeeze the label to make room for it.
    box.appendChild(el('div', 'rs', m.note || resetText(m.resetAt)));
    return box;
  }

  // Dismissed reset-credit alerts, by event key (resetCreditAlerts). Kept in
  // the browser, so a dismissal holds across reloads; the newest are kept.
  var RESET_ALERTS_KEY = 'teamclaude-dashboard-reset-alerts';
  function dismissedResetAlerts() {
    try {
      var list = JSON.parse(localStorage.getItem(RESET_ALERTS_KEY) || '[]');
      return Array.isArray(list) ? list.filter(function (k) { return typeof k === 'string'; }) : [];
    } catch (e) { return []; }
  }

  function renderResetAlerts(accounts) {
    var box = document.getElementById('resetAlerts');
    box.textContent = '';
    resetCreditAlerts(accounts, dismissedResetAlerts()).forEach(function (x) {
      var row = el('div', x.kind);
      row.appendChild(el('span', '', x.text));
      row.appendChild(button('more', 'Dismiss', function () {
        localStorage.setItem(RESET_ALERTS_KEY, JSON.stringify(dismissedResetAlerts().concat([x.key]).slice(-50)));
        renderResetAlerts(accounts);
      }));
      box.appendChild(row);
    });
  }

  // The Quota page's own view state, kept across polls and tab switches: the
  // sort and the section it belongs to (a slot is not the same column in every
  // section: 0 is Fable for Claude and the first budget for a backend),
  // whether each section shows its exhausted accounts once the operator has
  // chosen, and the controls a rebuild must hand keyboard focus back to. No
  // prototype: a group named __proto__ would otherwise set one.
  var quotaSort = null;
  var quotaShown = Object.create(null);
  var quotaControls = Object.create(null);
  var quotaEmailReveals = new Map();

  function quotaEmail(account) {
    var email = account.email;
    return typeof email === 'string' && /^[^\\s@]+@[^\\s@]+$/.test(email) ? email : null;
  }

  function paintQuotaEmail(b, email) {
    b.textContent = '';
    if (email) {
      var address = el('span', 'mono');
      address.textContent = email;
      b.appendChild(address);
      b.appendChild(el('span', '', ' Hide email'));
    } else {
      var mask = el('span', 'q-email-mask mono', 'xxxxxxxx');
      mask.setAttribute('aria-hidden', 'true');
      b.appendChild(mask);
      b.appendChild(el('span', '', 'Show email'));
    }
  }

  function quotaEmailButton(key, email) {
    var id = 'email:' + key;
    var b = button('q-email', '', function () {
      var reveal = quotaEmailReveals.get(key);
      if (reveal && reveal.email === email && reveal.deadline > Date.now()) {
        quotaEmailReveals.delete(key);
        paintQuotaEmail(b, null);
        return;
      }
      reveal = { email: email, deadline: Date.now() + 15000 };
      quotaEmailReveals.set(key, reveal);
      paintQuotaEmail(b, email);
      setTimeout(function () {
        if (quotaEmailReveals.get(key) !== reveal) return;
        quotaEmailReveals.delete(key);
        if (quotaControls[id]) paintQuotaEmail(quotaControls[id], null);
      }, 15000);
    });
    // The row key can contain the email when it is also the account name.
    quotaControls[id] = b;
    var reveal = quotaEmailReveals.get(key);
    paintQuotaEmail(b, reveal && reveal.email === email ? email : null);
    return b;
  }

  function fmt1(n) {
    return (Math.round(n * 10) / 10).toFixed(1);
  }

  // The class a bar and its figure wear: only a low or spent window is coloured.
  function quotaTone(cell) {
    return cell.tone === 'warn' || cell.tone === 'bad' ? cell.tone : '';
  }

  function quotaPct(left) {
    return left == null ? '?' : pctText(left);
  }

  // A control the page rebuilds on every poll, registered under a name so the
  // rebuild can put focus back on it.
  function quotaControl(id, node) {
    id = displayText(id);
    node.setAttribute('data-q', id);
    quotaControls[id] = node;
    return node;
  }

  function quotaRender() {
    if (lastStatus) render(lastStatus);
  }

  function quotaRefreshButton(row, cls) {
    var st = row.refreshButton;
    var b = button(cls, st.text, function () { doRefreshQuota(row.account, row.key, b); });
    b.disabled = st.disabled;
    if (st.title) b.title = displayText(st.title);
    return b;
  }

  // The figure an Accounts card's meter shows: what is left; with no reading,
  // nothing when the meter's note under the bar says why (a window that
  // reset unread), else a bare "?".
  function meterFigure(left, note) {
    if (left != null) return pctText(left) + ' left';
    return note ? '' : '?';
  }

  // A meter's hover text adds how old its reading is, where the window says.
  function readAgeText(seenAt) {
    return typeof seenAt === 'number' ? ', read ' + fmtAgo(seenAt) : '';
  }

  // The account's row of status.probe.accounts: the same order as
  // status.accounts, with the name checked so a payload that ever differs does
  // not pair an account with another's row.
  function probeEntryFor(s, a) {
    var list = (s.probe || {}).accounts || [];
    var i = (s.accounts || []).indexOf(a);
    return i >= 0 && list[i] && list[i].name === a.name ? list[i] : null;
  }

  function quotaSwitchButton(row, cls) {
    var b = button(cls, 'Switch to', function () { doSwitch(row.name, row.key, b); });
    b.title = displayText('Route new conversations to ' + row.name);
    return b;
  }

  // What sits under a meter: when the window resets, when a spent one is back,
  // or the meter's own note. The clock is the hover text.
  function quotaResetText(cell) {
    if (cell.reset.kind === 'note') return cell.reset.text;
    if (cell.reset.kind === 'none') return '';
    return (cell.reset.kind === 'back' ? 'back in ' : 'in ') + fmtUntil((cell.reset.at - Date.now()) / 1000);
  }

  function quotaCellEl(cell) {
    var box = el('div');
    box.setAttribute('role', 'cell');
    if (!cell) { box.appendChild(el('div', 'q-none', '—')); return box; }
    var m = el('div', 'q-mtr' + (quotaTone(cell) ? ' ' + quotaTone(cell) : ''));
    // A meter with no reading and a note of its own (a window that reset
    // unread) says the note where the figure goes, and nothing under the bar.
    var unread = cell.left == null && cell.reset.kind === 'note' ? cell.reset.text : null;
    m.title = cell.label + ': ' + (cell.left == null ? unread || 'no reading' : pctText(cell.left) + ' left') + (cell.reset.at ? ', resets ' + fmtClock(cell.reset.at) : '') + readAgeText(cell.seenAt);
    m.appendChild(el('span', 'q-ml' + (cell.ownLabel ? ' own' : ''), cell.label));
    // "left" is spelled out: a bare "100%" beside a full bar reads as usage, and
    // the bar counts down from full as the window is spent.
    m.appendChild(el('span', 'q-mp' + (unread ? '' : ' mono'), unread || quotaPct(cell.left) + (cell.left == null ? '' : ' left')));
    var bar = el('span', 'q-bar');
    var fill = el('i', quotaTone(cell));
    fill.style.width = (cell.left == null ? 0 : cell.left * 100) + '%';
    bar.appendChild(fill);
    m.appendChild(bar);
    m.appendChild(el('span', 'q-mr mono', unread ? '' : quotaResetText(cell)));
    box.appendChild(m);
    return box;
  }

  // The drawer's larger meter: the same reading with the clock spelled out.
  function quotaBigMeter(cell) {
    var box = el('div', 'q-bm' + (quotaTone(cell) ? ' ' + quotaTone(cell) : ''));
    box.appendChild(el('div', 'q-bml', cell.label));
    var unread = cell.left == null && cell.reset.kind === 'note' ? cell.reset.text : null;
    var p = el('div', 'q-bmp mono', unread ? '' : quotaPct(cell.left));
    p.appendChild(el('span', '', unread || (cell.left == null ? ' no reading yet' : ' left')));
    box.appendChild(p);
    var bar = el('span', 'q-bar');
    var fill = el('i', quotaTone(cell));
    fill.style.width = (cell.left == null ? 0 : cell.left * 100) + '%';
    bar.appendChild(fill);
    box.appendChild(bar);
    var lines = [];
    if (cell.reset.kind === 'note') { if (!unread) lines.push(cell.reset.text); }
    else if (cell.reset.at) {
      lines.push((cell.reset.kind === 'back' ? 'Back ' : 'Resets ') + fmtClock(cell.reset.at));
      lines.push('in ' + fmtUntil((cell.reset.at - Date.now()) / 1000));
    }
    // How old the reading is, beside a note that may say a newer one is late.
    if (typeof cell.seenAt === 'number') lines.push('read ' + fmtAgo(cell.seenAt));
    var r = el('div', 'q-bmr mono');
    lines.forEach(function (t) { r.appendChild(el('span', '', t)); });
    box.appendChild(r);
    return box;
  }

  function quotaDrawerEl(row, s) {
    var box = el('div', 'q-drawer');
    box.setAttribute('role', 'row');
    var inner = el('div', 'q-detail');
    inner.setAttribute('role', 'cell');
    var meters = el('div', 'q-dmeters');
    row.cells.concat(row.extra).forEach(function (c) { if (c) meters.appendChild(quotaBigMeter(c)); });
    inner.appendChild(meters);
    if (row.facts.length) {
      var dl = el('dl', 'q-facts');
      row.facts.forEach(function (f) {
        dl.appendChild(el('dt', '', f[0]));
        dl.appendChild(el('dd', f[2], f[1]));
      });
      inner.appendChild(dl);
    }
    var act = el('div', 'q-dact');
    row.drawerActions.forEach(function (name) {
      act.appendChild(quotaControl('dact:' + row.key + ':' + name, name === 'refresh' ? quotaRefreshButton(row, 'btn') : quotaSwitchButton(row, 'btn')));
    });
    act.appendChild(button('link', 'Manage on Accounts', function () { showPage('accounts'); }));
    inner.appendChild(act);
    box.appendChild(inner);
    return box;
  }

  // Draws a row, and its drawer under it when it is open, into the table.
  function quotaRowInto(table, row, section, s) {
    var open = !!expanded['row:' + row.key];
    var email = quotaEmail(row.account);
    var el0 = el('div', 'q-tr q-row' + (row.current ? ' is-current' : '') + (row.exhausted ? ' is-spent' : '') + (row.signIn ? ' needs-signin' : ''));
    el0.setAttribute('role', 'row');
    var who = el('div', 'q-acct');
    who.setAttribute('role', 'cell');
    var line = el('div', 'q-line');
    var name = quotaControl('open:' + row.key, button('q-name mono', row.label, function () {
      expanded['row:' + row.key] = !expanded['row:' + row.key];
      quotaRender();
    }));
    name.setAttribute('aria-expanded', String(open));
    if (row.name !== email) name.title = displayText(row.name);
    line.appendChild(name);
    row.chips.forEach(function (c) {
      var chip = el('span', 'q-chip ' + c.cls, c.text);
      if (c.title) chip.title = displayText(c.title);
      line.appendChild(chip);
    });
    who.appendChild(line);
    if (email) who.appendChild(quotaEmailButton(row.key, email));
    if (row.signIn) {
      var warn = el('div', 'q-warn');
      warn.setAttribute('role', 'status');
      warn.appendChild(el('strong', '', row.signIn.text));
      if (row.signIn.hint) warn.appendChild(el('span', '', ' ' + row.signIn.hint));
      who.appendChild(warn);
    }
    var sub = el('div', 'q-sub' + (row.sub.tone ? ' ' + row.sub.tone : ''), row.sub.lead);
    if (row.sub.text.length > row.sub.lead.length) sub.appendChild(el('span', 'q-more', row.sub.text.slice(row.sub.lead.length)));
    if (row.exhausted && row.backAt != null) sub.appendChild(el('span', '', ' · back ' + fmtClock(row.backAt)));
    if (row.sub.text) who.appendChild(sub);
    var u = row.use;
    who.appendChild(el('div', 'q-useinline mono', u.req + ' req · ' + fmtNum(u.tok) + ' tok' + (u.last != null ? ' · last ' + fmtAgo(u.last) : '')));
    accountNotes(cardNoteFor(cardNotes, row.key, Date.now()), row.probeNote).forEach(function (n) {
      who.appendChild(el('div', 'cardnote ' + n.kind, n.text));
    });
    el0.appendChild(who);

    // An account with no reading in any column says so once, across all of
    // them, rather than as a dash per column.
    var span = Math.max(1, section.columns.length);
    if (row.cells.every(function (c) { return c == null; })) {
      var none = el('div', 'q-text', row.text || '—');
      none.setAttribute('role', 'cell');
      none.style.cssText = 'grid-column: span ' + span;
      el0.appendChild(none);
    } else row.cells.forEach(function (c) { el0.appendChild(quotaCellEl(c)); });

    var use = el('div', 'q-use');
    use.setAttribute('role', 'cell');
    use.appendChild(el('div', 'mono', u.req + ' req · ' + fmtNum(u.tok) + ' tok'));
    if (u.last != null) use.appendChild(el('div', '', 'last ' + fmtAgo(u.last)));
    el0.appendChild(use);

    var act = el('div', 'q-act');
    act.setAttribute('role', 'cell');
    row.actions.forEach(function (name) {
      var b = name === 'refresh' ? quotaRefreshButton(row, 'btn') : name === 'switch' ? quotaSwitchButton(row, 'btn') : resetButton(row.account, row.key);
      act.appendChild(quotaControl('act:' + row.key + ':' + name, b));
    });
    if (row.resetsLeft != null) act.appendChild(el('div', 'q-resets' + (row.resetsLeft ? '' : ' none'), resetsLeftText(row.resetsLeft, row.resetsExpiry)));
    el0.appendChild(act);
    table.appendChild(el0);
    if (open) table.appendChild(quotaDrawerEl(row, s));
  }

  function quotaHeadEl(section, key, text, cls) {
    var mine = quotaSort && quotaSort.group === section.group ? quotaSort : null;
    var on = mine && mine.key === key;
    var dir = on ? mine.dir : 'none';
    var cell = el('div', 'q-th' + (cls ? ' ' + cls : ''));
    cell.setAttribute('role', 'columnheader');
    cell.setAttribute('aria-sort', dir);
    var b = quotaControl('sort:' + section.group + ':' + key, button('', text + (dir === 'descending' ? ' ↓' : dir === 'ascending' ? ' ↑' : ''), function () {
      var next = nextQuotaSort(mine, key);
      quotaSort = next ? { group: section.group, key: next.key, dir: next.dir } : null;
      quotaRender();
    }));
    b.title = 'Sort by ' + text.toLowerCase();
    cell.appendChild(b);
    return cell;
  }

  // What a pool says about a column across the accounts that report it: the
  // sum of what each has left, a picture of how it is spread, and how many
  // are spent.
  function quotaPoolEl(p) {
    var box = el('div', 'q-pool');
    box.appendChild(el('div', 'q-pl', p.label));
    var fig = el('div', 'q-pf mono');
    fig.title = p.count
      ? 'What every account has left, added up: ' + fmt1(p.left) + ' is about ' + Math.round(p.left) + ' full accounts of ' + p.count + '.'
      : 'No account reports this window yet.';
    fig.appendChild(el('span', 'q-pfn', p.count ? fmt1(p.left) : '?'));
    fig.appendChild(el('span', '', p.count ? ' / ' + p.count + ' left' : ' no reading yet'));
    box.appendChild(fig);
    // A histogram says something about twenty accounts and nothing about two.
    if (p.count >= 5) {
      var hist = el('div', 'q-hist');
      hist.setAttribute('aria-hidden', 'true');
      p.segments.slice().sort(function (x, y) { return y.left - x.left; }).forEach(function (sg) {
        var tick = el('i', sg.tone === 'warn' || sg.tone === 'bad' ? sg.tone : '');
        tick.style.height = Math.max(2, sg.left * 32) + 'px';
        tick.title = displayText(sg.name) + ': ' + pctText(sg.left) + ' left';
        hist.appendChild(tick);
      });
      box.appendChild(hist);
    } else {
      var bar = el('span', 'q-bar q-poolbar');
      var tone = p.count ? meterTone(1 - p.left / p.count) : 'unknown';
      var fill = el('i', tone === 'warn' || tone === 'bad' ? tone : '');
      fill.style.width = (p.count ? p.left / p.count * 100 : 0) + '%';
      bar.appendChild(fill);
      box.appendChild(bar);
    }
    // With no account reporting, "none spent" would claim what nobody measured.
    var foot = !p.count ? '' : p.spent ? p.spent + ' spent' + (p.nextBack != null ? ' · next back in ' + fmtUntil((p.nextBack - Date.now()) / 1000) : '') : 'none spent';
    if (p.unknown) foot += (foot ? ' · ' : '') + p.unknown + ' without a reading';
    box.appendChild(el('div', 'q-pn', foot));
    return box;
  }

  function quotaSectionEl(section, s) {
    var box = el('section', 'q-sec');
    box.setAttribute('aria-label', section.label);
    var head = el('header', 'q-head');
    var h2 = el('h2');
    h2.appendChild(el('span', 'pdot ' + section.tone));
    h2.appendChild(el('span', '', section.label));
    head.appendChild(h2);
    head.appendChild(el('p', '', section.head));
    box.appendChild(head);

    var pools = el('div', 'q-pools');
    pools.style.cssText = '--n:' + Math.max(1, section.pools.length);
    if (!section.pools.length) pools.appendChild(el('div', 'q-pn', 'no quota reading yet'));
    section.pools.forEach(function (p) { pools.appendChild(quotaPoolEl(p)); });
    box.appendChild(pools);

    var ex = section.exhausted;
    var table = el('div', 'q-table');
    table.setAttribute('role', 'table');
    table.setAttribute('aria-label', section.label + ' accounts');
    // The action column is as wide as its widest button: "Confirm reset" or "Refresh quota" where a row has one.
    table.style.cssText = '--n:' + Math.max(1, section.columns.length) + ';--act:' + (section.wideActions ? '136px' : '96px');
    if (section.rows.length || (ex.shown && ex.rows.length)) {
      var thead = el('div', 'q-tr q-thead');
      thead.setAttribute('role', 'row');
      thead.appendChild(quotaHeadEl(section, 'name', 'Account'));
      if (section.columns.length) section.columns.forEach(function (c) { thead.appendChild(quotaHeadEl(section, c.slot, c.label, 'num')); });
      else {
        var q = el('div', 'q-th', 'Quota');
        q.setAttribute('role', 'columnheader');
        thead.appendChild(q);
      }
      thead.appendChild(quotaHeadEl(section, 'use', 'Use', 'q-th-use'));
      var actions = el('div', 'q-th');
      actions.setAttribute('role', 'columnheader');
      actions.appendChild(el('span', 'sr', 'Actions'));
      thead.appendChild(actions);
      table.appendChild(thead);
    }
    section.rows.forEach(function (r) { quotaRowInto(table, r, section, s); });
    if (ex.count) {
      // A row of the table like the drawer, so a screen reader meets no stray child.
      var fold = el('div', 'q-fold');
      fold.setAttribute('role', 'row');
      var foldCell = el('div', 'q-foldc');
      foldCell.setAttribute('role', 'cell');
      var text = ex.count + ' exhausted';
      if (ex.nextBackAt != null) text += ' · next back in ' + fmtUntil((ex.nextBackAt - Date.now()) / 1000);
      if (ex.count > 1 && ex.lastBackAt != null) text += ' · all back by ' + fmtClock(ex.lastBackAt);
      foldCell.appendChild(el('span', '', text));
      var toggle = quotaControl('fold:' + section.group, button('btn', ex.shown ? 'Hide exhausted' : 'Show ' + ex.count + ' exhausted', function () {
        quotaShown[section.group] = !ex.shown;
        quotaRender();
      }));
      toggle.setAttribute('aria-expanded', String(ex.shown));
      foldCell.appendChild(toggle);
      fold.appendChild(foldCell);
      table.appendChild(fold);
      if (ex.shown) ex.rows.forEach(function (r) { quotaRowInto(table, r, section, s); });
    }
    box.appendChild(table);
    return box;
  }

  function renderQuota(s) {
    // A rebuild takes the focused control with it; the one that had focus is
    // found again by its name once the new ones are drawn.
    var active = document.activeElement;
    var had = active && active.getAttribute ? active.getAttribute('data-q') : null;
    if (active && !had) had = Object.keys(quotaControls).find(function (id) { return quotaControls[id] === active; });
    quotaControls = Object.create(null);
    var accounts = s.accounts || [];
    var now = Date.now();
    quotaEmailReveals.forEach(function (reveal, key) {
      if (reveal.deadline <= now || !accounts.some(function (a) { return cardNoteKey(a) === key && quotaEmail(a) === reveal.email; })) {
        quotaEmailReveals.delete(key);
      }
    });
    var tabs = providerTabs(accounts);
    if (!tabs.some(function (t) { return t.key === currentTab; })) currentTab = 'all';
    var tabBox = document.getElementById('tabs');
    tabBox.textContent = '';
    tabs.forEach(function (t) {
      var b = button(t.key === currentTab ? 'tab sel' : 'tab', t.label, function () {
        currentTab = t.key;
        if (lastStatus) render(lastStatus);
      });
      b.setAttribute('aria-pressed', String(t.key === currentTab));
      quotaControl('tab:' + t.key, b);
      if (t.key !== 'all') b.insertBefore(el('span', 'pdot ' + providerTone(t.key)), b.firstChild);
      b.appendChild(el('span', 'count', String(t.count)));
      tabBox.appendChild(b);
    });
    var fable = fableLabel(accounts);
    var groups = tabs.slice(1).map(function (t) { return t.key; }).filter(function (g) { return currentTab === 'all' || g === currentTab; });
    renderResetAlerts(accounts);
    var acc = document.getElementById('accounts');
    acc.textContent = '';
    if (!accounts.length) {
      acc.appendChild(el('div', 'card empty', 'No accounts yet. Sign one in on the Accounts page, or run teamclaude login. Next: connect your tools on the Clients page.'));
      return;
    }
    var probeAccounts = (s.probe || {}).accounts || [];
    var ctx = { status: s, fable: fable, now: now, caller: s.caller, sort: quotaSort, showExhausted: quotaShown };
    groups.forEach(function (g) {
      var entries = [];
      accounts.forEach(function (a, i) {
        if (accountGroup(a) !== g) return;
        // The probe's list is the fleet in the same order; the name check keeps a
        // payload that ever differs from pairing a row with another account's entry.
        entries.push({ account: a, probe: probeAccounts[i] && probeAccounts[i].name === a.name ? probeAccounts[i] : null });
      });
      var sort = quotaSort && quotaSort.group === g ? quotaSort : null;
      acc.appendChild(quotaSectionEl(quotaSection(g, entries, Object.assign({}, ctx, { sort: sort })), s));
    });
    if (typeof had === 'string' && quotaControls[had]) quotaControls[had].focus();
  }

  var GROUP_BLURB = {
    anthropic: 'Claude Pro and Max sign-ins, and Anthropic API keys. Claude Code uses these.',
    codex: 'ChatGPT sign-ins (Plus, Pro, Business). The Codex CLI uses these.',
    grok: 'xAI sign-ins (SuperGrok, X subscriptions). Grok Build uses these.',
  };

  // The search box is in the page's markup rather than rebuilt, so a poll
  // never takes the text or the cursor from under someone typing.
  var accountFilters = { tab: 'all', state: 'all', query: '' };
  var CARD_STRIP = 30;

  // A control this key would be refused is not drawn at all; the line at the
  // top of the page says why, once (callerNotice).
  function renderAccountsPage(s) {
    var canSignIn = callerCan(s.caller, '/teamclaude/login/start');
    var canRemove = callerCan(s.caller, '/teamclaude/remove');
    renderAddBar(canSignIn);
    var accounts = s.accounts || [];
    var serving = overviewFleet(s).serving;
    document.getElementById('acSummary').textContent = accounts.length + (accounts.length === 1 ? ' account' : ' accounts') + ' · ' + serving + ' serving';
    var view = accountFilter(accounts, accountFilters);
    accountFilters.tab = view.tab;
    accountFilters.state = view.state;
    var tabBox = document.getElementById('acTabs');
    tabBox.textContent = '';
    view.tabs.forEach(function (t) {
      var b = button(t.key === view.tab ? 'tab sel' : 'tab', t.label, function () {
        accountFilters.tab = t.key;
        if (lastStatus) renderAccountsPage(lastStatus);
      });
      b.setAttribute('aria-pressed', String(t.key === view.tab));
      if (t.key !== 'all') b.insertBefore(el('span', 'pdot ' + providerTone(t.key)), b.firstChild);
      b.appendChild(el('span', 'count', String(t.count)));
      tabBox.appendChild(b);
    });
    var stateBox = document.getElementById('acStates');
    stateBox.textContent = '';
    view.states.forEach(function (st) {
      var b = button(st.key === view.state ? 'chip sel' : 'chip', st.label, function () {
        accountFilters.state = st.key;
        if (lastStatus) renderAccountsPage(lastStatus);
      });
      b.setAttribute('aria-pressed', String(st.key === view.state));
      b.appendChild(el('span', 'n', String(st.count)));
      stateBox.appendChild(b);
    });
    var strips = logsRead && !logsRefused;
    var note = document.getElementById('acNote');
    note.textContent = logsRefused ? 'This key may not read the request log, so recent requests are not shown.' : '';
    note.style.display = logsRefused ? '' : 'none';
    var box = document.getElementById('accountCards');
    box.textContent = '';
    view.shown.forEach(function (a) { box.appendChild(accountCardEl(a, s, canSignIn, canRemove, strips)); });
    view.empty.forEach(function (g) {
      var card = el('div', 'acard acempty');
      card.appendChild(el('div', 'achead')).appendChild(el('span', 'ovbadge ' + providerTone(g), groupLabel(g)));
      card.appendChild(el('div', 'empty', canSignIn
        ? 'No ' + groupLabel(g) + ' accounts yet. Use Sign in above to add one.'
        : 'No ' + groupLabel(g) + ' accounts yet.'));
      card.appendChild(el('div', 'tag', GROUP_BLURB[g]));
      box.appendChild(card);
    });
    if (!view.shown.length && accounts.length) box.appendChild(el('div', 'acard acempty')).appendChild(el('div', 'empty', 'No accounts match these filters.'));
  }

  function postJson(r) {
    return fetch(at(r.url), r.init).then(function (res) {
      if (res.status === 401) { localStorage.removeItem(KEY); showKeybox(); return null; }
      return res.json().catch(function () { return { ok: false, error: 'status ' + res.status }; })
        .then(function (json) { return { status: res.status, json: json }; });
    });
  }

  // ── Spend reset ─────────────────────────────────────────────────────────
  // One panel at a time, under the card it was opened from:
  //   { key, account, phase, res, grantId, error }
  // phase is reading, then choose or confirm, then spending; or failed. It is
  // page state because the poll rebuilds every card; render() draws it back in.
  var resetPanel = null;

  function closeReset() {
    resetPanel = null;
    if (lastStatus) render(lastStatus);
  }

  // The click on a card: one fresh read first. The server holds reads to one
  // every two minutes and answers from its cache inside that, saying so.
  function openReset(a) {
    var panel = { key: cardNoteKey(a), account: a.name, phase: 'reading', res: null, grantId: null, error: null };
    resetPanel = panel;
    if (lastStatus) render(lastStatus);
    postJson(resetRequest('read', a.name, null, localStorage.getItem(KEY)))
      .then(function (ans) {
        if (!ans || resetPanel !== panel) return;
        if (!ans.json.ok) { panel.phase = 'failed'; panel.error = 'reset read failed: ' + (ans.json.error || 'status ' + ans.status); return; }
        panel.res = ans.json;
        panel.grantId = resetDefaultGrant(resetGrantRows(ans.json.details));
        panel.phase = panel.grantId ? 'confirm' : 'choose';
      })
      .catch(function (e) { if (resetPanel === panel) { panel.phase = 'failed'; panel.error = 'reset read failed: ' + e.message; } })
      .finally(function () { if (resetPanel === panel && lastStatus) render(lastStatus); });
  }

  function spendReset(panel) {
    // The confirmation is consumed here, before the request leaves: a second
    // click finds the panel already spending and sends nothing.
    if (resetPanel !== panel || panel.phase !== 'confirm' || !panel.grantId) return;
    panel.phase = 'spending';
    if (lastStatus) render(lastStatus);
    postJson(resetRequest('redeem', panel.account, panel.grantId, localStorage.getItem(KEY)))
      .then(function (ans) {
        if (!ans) return;
        var out = resetRedeemOutcome(ans.status, ans.json);
        cardNote(panel.key, out.kind, out.text, false);
      })
      // The request may have reached the server before the connection failed,
      // so this cannot say the reset is still there.
      .catch(function (e) { cardNote(panel.key, 'warn', 'spend not confirmed: ' + e.message + ' · the reset may have been spent; open spend reset again to read', false); })
      .finally(function () {
        if (resetPanel === panel) resetPanel = null;
        if (lastStatus) render(lastStatus);
        poll();
      });
  }

  function renderResetPanel(panel) {
    var box = el('div', 'resetpanel');
    var lines = function (list) { list.forEach(function (l) { box.appendChild(el('div', 'cardnote ' + l.cls, displayText(l.text))); }); };
    var buttons = el('div', 'acact');
    var closeBtn = function (label) {
      var b = el('button', 'btn', label);
      b.addEventListener('click', closeReset);
      return b;
    };
    if (panel.phase === 'reading') {
      box.appendChild(el('div', 'cardnote', 'Reading the banked resets of ' + displayText(panel.account) + '…'));
      return box;
    }
    if (panel.phase === 'spending') {
      box.appendChild(el('div', 'cardnote', 'Spending the reset on ' + displayText(panel.account) + '…'));
      return box;
    }
    if (panel.phase === 'failed') {
      box.appendChild(el('div', 'cardnote error', panel.error));
      buttons.appendChild(closeBtn('Close'));
      box.appendChild(buttons);
      return box;
    }
    var rows = resetGrantRows(panel.res.details);
    lines(resetSummaryLines(panel.res));
    var chosen = panel.phase === 'confirm' ? rows.filter(function (r) { return r.id === panel.grantId && !r.blocked; })[0] : null;
    if (chosen) {
      lines(resetConfirmLines(panel.account, chosen));
      var yes = el('button', 'btn', 'Spend it');
      yes.addEventListener('click', function () { spendReset(panel); });
      buttons.appendChild(yes);
      buttons.appendChild(closeBtn('Cancel'));
      box.appendChild(buttons);
      return box;
    }
    if (!rows.length) box.appendChild(el('div', 'cardnote', 'no banked resets'));
    rows.forEach(function (r) {
      var line = el('div', 'acact');
      line.appendChild(el('span', 'name', r.title));
      line.appendChild(el('span', 'tag', r.text));
      if (r.blocked) line.appendChild(el('span', 'warnt', 'cannot be spent: ' + r.blocked));
      else {
        var pick = el('button', 'btn', 'spend this one');
        pick.addEventListener('click', function () { panel.grantId = r.id; panel.phase = 'confirm'; if (lastStatus) render(lastStatus); });
        line.appendChild(pick);
      }
      box.appendChild(line);
    });
    buttons.appendChild(closeBtn('Close'));
    box.appendChild(buttons);
    return box;
  }

  function accountCardEl(a, s, canSignIn, canRemove, strips) {
    var key = cardNoteKey(a);
    var model = accountCard(a, isCurrentAccount(a, s));
    var card = el('div', 'acard ' + model.tone);
    var head = el('div', 'achead');
    head.appendChild(el('span', 'ovbadge ' + model.tone, model.provider));
    var name = el('span', 'acname', a.name);
    name.title = displayText(a.name);
    head.appendChild(name);
    card.appendChild(head);
    var sub = [model.sub, a.orgName, accountEmailLine(a)].filter(Boolean).join(' · ');
    if (sub) card.appendChild(el('div', 'acsub', sub));
    if (model.badges.length) {
      var badges = el('div', 'badges');
      model.badges.forEach(function (b) {
        var badge = el('span', 'badge ' + b.cls, b.text);
        if (b.title) badge.title = displayText(b.title);
        badges.appendChild(badge);
      });
      card.appendChild(badges);
    }
    if (model.why) card.appendChild(el('div', 'blocked', model.why));
    accountNotes(cardNoteFor(cardNotes, key, Date.now()), quotaProbeNote(a, probeEntryFor(s, a))).forEach(function (n) {
      card.appendChild(el('div', 'cardnote ' + n.kind, n.text));
    });
    var fileHint = fileSignInHint(a);
    if (fileHint) card.appendChild(el('div', 'cardnote warn', fileHint));

    if (strips) {
      var st = requestStrip(logState.events, a.name, CARD_STRIP, a.provider);
      var req = el('div', 'acreq');
      var top = el('div', 'actop');
      top.appendChild(el('span', 'aclbl', 'Recent requests'));
      var counts = el('span', 'acn');
      counts.appendChild(el('b', 'ok', st.ok + ' ok'));
      counts.appendChild(el('b', st.count - st.ok ? 'bad' : '', (st.count - st.ok) + ' failed'));
      top.appendChild(counts);
      req.appendChild(top);
      var line = el('div', 'acstrip');
      line.appendChild(stripEl(st));
      line.appendChild(stripPct(st));
      req.appendChild(line);
      card.appendChild(req);
    }

    var u = a.usage || {};
    var meta = ['priority ' + (a.priority || 0), (a.sessions || 0) + ' / ' + (a.knownSessions || 0) + ' conversations',
      fmtNum(u.totalRequests) + ' req', fmtNum(accountTokens(u)) + ' tok', 'last request ' + (u.lastUsed ? fmtAgo(u.lastUsed) : '—')];
    var left = codexResetsLeft(a);
    if (left != null) {
      var expiry = codexResetExpiry(a);
      meta.push(left + (left === 1 ? ' reset left' : ' resets left') + (expiry == null ? '' : ' · expires ' + shortDate(expiry)));
    }
    card.appendChild(el('div', 'acmeta', meta.join(' · ')));

    if (model.meters.length) {
      var bars = el('div', 'acbars');
      model.meters.forEach(function (m) { bars.appendChild(meterEl(m)); });
      card.appendChild(bars);
    }
    if (model.text) card.appendChild(el('div', 'usage', model.text));

    card.appendChild(accountActions(a, s, key, canSignIn, canRemove));
    if (resetPanel && resetPanel.key === key) card.appendChild(renderResetPanel(resetPanel));
    return card;
  }

  function accountActions(a, s, key, canSignIn, canRemove) {
    var act = el('div', 'acact');
    // Signed out upstream: the one thing that brings it back is a sign-in,
    // so it comes first. The tokens go to whichever account the browser
    // signs in as, which the panel says.
    var probe = probeEntryFor(s, a);
    if (canRefreshQuota(a, probe) && callerCan(s.caller, '/teamclaude/probe')) {
      var testAccount = button('btn', 'Test account', function () { doRefreshQuota(a, key, testAccount); });
      testAccount.title = 'Read quota from the provider to test the connection';
      testAccount.disabled = refreshQuotaButtonState(probe, Date.now()).disabled;
      act.appendChild(testAccount);
    }
    var again = needsSignIn(a);
    if (again && canSignIn) {
      act.appendChild(button('btn ' + again, 'Sign in again', function () { startSignIn(again, a.email || a.name, a.name); }));
    }
    if (!isCurrentAccount(a, s) && !a.disabled) {
      var ctlSwitch = button('btn', 'Switch to', function () { doSwitch(a.name, key, ctlSwitch); });
      act.appendChild(ctlSwitch);
    }
    if (canRedeemReset(a, s.caller)) act.appendChild(resetButton(a, key));
    else if (resetOffered(a, s.caller)) act.appendChild(button('btn', 'Spend reset', function () { openReset(a); }));
    if (callerCan(s.caller, '/teamclaude/disable')) {
      var ctlDisable = button('btn', a.disabled ? 'Enable' : 'Disable', function () { doControlAccount(a.name, key, { disabled: !a.disabled }, ctlDisable); });
      act.appendChild(ctlDisable);
    }
    // Cordon it, or put it back: no new conversation goes to it while the
    // ones already on it stay, the graceful step before a disable or a
    // removal. Drawn for a disabled account too, so an enable can bring it
    // back cordoned.
    if (callerCan(s.caller, '/teamclaude/account-cordon')) {
      var cordoned = a.cordoned === true;
      var ctlCordon = button('btn', cordoned ? 'Uncordon' : 'Cordon', function () { doControlAccount(a.name, key, { cordoned: !cordoned }, ctlCordon); });
      ctlCordon.title = cordoned ? 'Send new conversations to this account again'
        : 'Send no new conversations to this account; the ones on it stay until they finish';
      act.appendChild(ctlCordon);
    }
    // Only enable/disable (and cordon) for a disabled account: the rest would
    // move an account that nothing will select anyway. Not for a cordoned one
    // either: nothing new goes there, so a move would read as doing something
    // and would not, until the uncordon.
    if (!a.disabled && a.cordoned !== true && callerCan(s.caller, '/teamclaude/priority')) {
      var ctlFirst = button('btn', 'Prioritize', function () { doControlAccount(a.name, key, { place: 'first' }, ctlFirst); });
      act.appendChild(ctlFirst);
      var ctlLast = button('btn', 'Deprioritize', function () { doControlAccount(a.name, key, { place: 'last' }, ctlLast); });
      act.appendChild(ctlLast);
    }
    // Two clicks: the first arms the button for a few seconds, the second
    // removes. There is no undo short of signing in again. Arming changes
    // nothing but this button, which keeps its width, so no other control
    // slides under the pointer between the clicks; and a second click too
    // soon after the first is a double-click, not a decision.
    if (canRemove) {
      var armedAt = removeArmed[key];
      var armed = armedAt != null && Date.now() - armedAt < REMOVE_CONFIRM_MS;
      var ctlRemove = button(armed ? 'btn rm danger' : 'btn rm', armed ? 'Confirm remove' : 'Remove', function () {
        if (!armed) { removeArmed[key] = Date.now(); if (lastStatus) render(lastStatus); return; }
        if (Date.now() - armedAt < REMOVE_DOUBLE_CLICK_MS) return;
        delete removeArmed[key];
        doRemove(a, key, ctlRemove);
      });
      ctlRemove.title = displayText(armed ? 'Click again to sign ' + a.name + ' out of TeamClaude' : 'Sign ' + a.name + ' out of TeamClaude');
      act.appendChild(ctlRemove);
    }
    return act;
  }

  // The buttons that open the sign-in popup. Built once and then left alone:
  // the page is redrawn with every poll, and a button that was replaced could
  // not take focus back when the popup it opened closes.
  var addBarFor = null;
  function renderAddBar(canSignIn) {
    var bar = document.getElementById('addBar');
    bar.style.display = canSignIn ? '' : 'none';
    if (addBarFor === canSignIn) return;
    addBarFor = canSignIn;
    bar.textContent = '';
    if (!canSignIn) { closeAdd(); return; }
    bar.appendChild(el('span', 'lbl', 'Add an account:'));
    var go = button('btn primary', 'Sign in', function () { addOpener = go; openAdd('choose'); });
    go.title = 'Add a Claude, Codex or Grok account, an API key for another provider, or a coding agent';
    go.setAttribute('aria-haspopup', 'dialog');
    bar.appendChild(go);
    var agents = button('btn', 'Coding agents', function () { addOpener = agents; openAdd('agents'); });
    agents.title = 'The coding agents this proxy can start, and whether each is signed in';
    agents.setAttribute('aria-haspopup', 'dialog');
    bar.appendChild(agents);
  }

  // The window a usage table is showing, in its own heading. The control sits
  // above the Clients table, but the dimension tables are below it and can be
  // scrolled clear of it — and a five-hour figure under a bare "Input tok" is
  // the one way this feature can state a number under the wrong label.
  // Last used is a lifetime figure in a table whose heading may name a window.
  // Under Total that needs no saying; under a window it does, or it reads as
  // the one thing this control must never do — a number under the wrong label.
  function lastUsedLabel() {
    return usageView === 'total' ? 'Last used' : 'Last used (all time)';
  }

  function usageHeading(base) {
    if (usageView === 'total') return base;
    var view = USAGE_VIEWS.filter(function (v) { return v.key === usageView; })[0];
    return view ? base + ' · ' + view.label.toLowerCase() : base;
  }

  function renderClients(clients) {
    var wrap = document.getElementById('clientsWrap');
    var names = Object.keys(clients || {});
    if (!names.length) { wrap.style.display = 'none'; return; }
    wrap.style.display = '';
    document.getElementById('clientsHeading').textContent = usageHeading('Clients');
    // Sorted on the window being shown, not on the lifetime total: a table
    // ordered by all-time spend while displaying the last five hours would put
    // the quiet clients on top of the busy one.
    names.sort(function (a, b) {
      var ua = usageFor(clients[a], usageView), ub = usageFor(clients[b], usageView);
      return (ub.inputTokens + ub.outputTokens) - (ua.inputTokens + ua.outputTokens);
    });
    var table = document.getElementById('clients');
    table.textContent = '';
    var hr = el('tr');
    ['Client', 'Requests', 'WebSockets', 'Input tok', 'Output tok', lastUsedLabel()].forEach(function (h, i) {
      hr.appendChild(el('th', i ? 'num' : '', h));
    });
    table.appendChild(hr);
    names.forEach(function (n) {
      var c = clients[n];
      var u = usageFor(c, usageView);
      var tr = el('tr');
      tr.appendChild(el('td', '', n));
      tr.appendChild(el('td', 'num', fmtNum(u.requests)));
      tr.appendChild(el('td', 'num', fmtNum(u.connections)));
      tr.appendChild(el('td', 'num', fmtNum(u.inputTokens)));
      tr.appendChild(el('td', 'num', fmtNum(u.outputTokens)));
      // Last used stays the lifetime figure under every window: it answers
      // when this client was last seen at all, which a window cannot.
      tr.appendChild(el('td', 'num', c.lastUsed ? fmtAgo(c.lastUsed) : '—'));
      table.appendChild(tr);
    });
  }

  // Connect your tools. Read when the Clients page opens, not on every poll
  // (on Windows each read starts PowerShell). The server answers only a
  // caller on its own machine, so a refusal hides the card for good; a page
  // showing a linked instance never asks, since it would edit this machine.
  var connectState = 'unasked'; // 'unasked' | 'asking' | 'done' | 'hidden'
  var connectClients = [];
  // Rows whose Connect was clicked once over another address. No prototype.
  var connectArmed = Object.create(null);

  function loadConnect() {
    connectState = 'asking';
    fetch('/teamclaude/clients/connect', { headers: { 'x-api-key': localStorage.getItem(KEY) || '' } })
      .then(function (res) {
        // 404: a proxy from before this card. 403 and 409: not this machine,
        // or no loopback address to point the tools at.
        if (res.status === 403 || res.status === 404 || res.status === 409) return null;
        if (!res.ok) throw new Error('status ' + res.status);
        return res.json();
      })
      .then(function (j) {
        connectState = j ? 'done' : 'hidden';
        if (j) connectClients = j.clients || [];
        if (lastStatus) renderConnect(lastStatus);
      })
      // Asked again on a later render, as the linked-instance card does.
      .catch(function () { connectState = 'unasked'; });
  }

  function renderConnect(s) {
    var card = document.getElementById('connectCard');
    var can = !peer && callerCan(s.caller, '/teamclaude/clients/connect');
    if (can && connectState === 'unasked' && currentPage === 'clients') loadConnect();
    // A re-read on a later visit keeps the rows it is about to refresh on screen.
    var shown = can && connectState !== 'hidden' && connectClients.length > 0;
    card.style.display = shown ? '' : 'none';
    if (!shown) return;
    var rows = document.getElementById('connectRows');
    rows.textContent = '';
    connectClients.forEach(function (c) {
      var armedAt = connectArmed[c.id];
      var armed = armedAt != null && Date.now() - armedAt < REMOVE_CONFIRM_MS;
      var view = connectRowView(c, armed);
      var row = el('div', 'crow');
      var who = el('div', 'who');
      who.appendChild(el('b', '', c.label));
      view.lines.forEach(function (line) { who.appendChild(el('span', 'hint', line)); });
      row.appendChild(who);
      row.appendChild(el('span', view.pill.cls, view.pill.text));
      if (view.button) {
        var act = view.button;
        var b = button(act.cls, act.label, function () {
          if (c.state === 'elsewhere' && !armed) { connectArmed[c.id] = Date.now(); renderConnect(s); return; }
          if (armed && Date.now() - armedAt < REMOVE_DOUBLE_CLICK_MS) return;
          delete connectArmed[c.id];
          doConnect([c.id], act.action, act.replace, b);
        });
        b.title = act.title;
        row.appendChild(b);
      }
      rows.appendChild(row);
    });
    var all = document.getElementById('connectAll');
    all.style.display = connectClients.some(function (c) { return c.state === 'disconnected'; }) ? '' : 'none';
  }

  function connectStatusLine(kind, text) {
    var st = document.getElementById('connectStatus');
    st.className = 'st ' + kind;
    st.textContent = displayText(text);
    st.style.display = text ? '' : 'none';
  }

  function doConnect(ids, action, replace, btn) {
    btn.disabled = true;
    var r = connectRequest(ids, action, replace, localStorage.getItem(KEY));
    fetch(r.url, r.init)
      .then(function (res) { return res.json().catch(function () { return { ok: false, error: 'status ' + res.status }; }); })
      .then(function (json) {
        var out = connectOutcome(json, action);
        connectStatusLine(out.kind, out.text);
        (json.clients || []).forEach(function (c) {
          connectClients = connectClients.map(function (old) { return old.id === c.id ? c : old; });
        });
        if (lastStatus) renderConnect(lastStatus);
      })
      .catch(function (e) { connectStatusLine('error', 'The change did not reach the proxy: ' + e.message); })
      .finally(function () { btn.disabled = false; });
  }

  document.getElementById('connectAll').addEventListener('click', function (e) {
    doConnect(['all'], 'connect', false, e.currentTarget);
  });

  // Client keys: the form and the panel holding a new key are static, so a name
  // being typed and a key not yet copied survive the poll; only the list of
  // configured names is rebuilt. Revoke is armed by a first click, like Remove.
  // No prototype: a key named __proto__ would otherwise set it.
  var ckRevokeArmed = Object.create(null);

  function renderClientKeys(s) {
    var card = document.getElementById('clientKeys');
    var can = callerCan(s.caller, '/teamclaude/client-keys/create');
    card.style.display = can ? '' : 'none';
    if (!can) return;
    var names = Array.isArray(s.clientKeys) ? s.clientKeys : [];
    var clients = s.clients || {};
    var table = document.getElementById('ckList');
    table.textContent = '';
    if (!names.length) return;
    var hr = el('tr');
    ['Key name', 'Last used', ''].forEach(function (h, i) { hr.appendChild(el('th', i ? 'num' : '', h)); });
    table.appendChild(hr);
    names.forEach(function (name) {
      var tr = el('tr');
      tr.appendChild(el('td', '', name));
      var used = clients[name] && clients[name].lastUsed;
      tr.appendChild(el('td', 'num', used ? fmtAgo(used) : 'not used yet'));
      var armedAt = ckRevokeArmed[name];
      var armed = armedAt != null && Date.now() - armedAt < REMOVE_CONFIRM_MS;
      var td = el('td', 'num');
      var open = issuedName === name;
      var d = button('btn', open ? 'Hide details' : 'Show details', function () {
        if (open) hideIssuedKey(); else doClientKey('show', name, d);
      });
      d.title = 'The key and the setup for Claude Code, the Codex CLI and Grok Build';
      td.appendChild(d);
      var b = button(armed ? 'btn rm danger' : 'btn rm', armed ? 'Confirm revoke' : 'Revoke', function () {
        if (!armed) { ckRevokeArmed[name] = Date.now(); if (lastStatus) render(lastStatus); return; }
        if (Date.now() - armedAt < REMOVE_DOUBLE_CLICK_MS) return;
        delete ckRevokeArmed[name];
        doClientKey('revoke', name, b);
      });
      b.title = armed ? 'Click again: clients using this key are refused from now on' : 'Stop accepting this key';
      td.appendChild(b);
      tr.appendChild(td);
      table.appendChild(tr);
    });
  }

  function ckStatus(kind, text) {
    var st = document.getElementById('ckStatus');
    st.className = 'st ' + kind;
    st.textContent = displayText(text);
    st.style.display = text ? '' : 'none';
  }

  function doClientKey(step, name, btn) {
    btn.disabled = true;
    var r = clientKeyRequest(step, name, localStorage.getItem(KEY));
    fetch(at(r.url), r.init)
      .then(function (res) {
        if (res.status === 401) { localStorage.removeItem(KEY); showKeybox(); return null; }
        return res.json().catch(function () { return { ok: false, error: 'status ' + res.status }; });
      })
      .then(function (json) {
        if (!json) return;
        var out = clientKeyOutcome(json, step);
        ckStatus(out.kind, out.text);
        if (json.ok && step === 'show') { showIssuedKey(json.name, json.key, true, json.grokLocal); if (lastStatus) render(lastStatus); return; }
        if (json.ok && step === 'create') {
          document.getElementById('ckName').value = '';
          // The proxy's first key closes a gate this page may have come in
          // through without a key. Its next poll would then be refused and
          // the key box would cover the panel before the key was copied, so
          // polling waits for Done.
          holdPoll = !!json.firstKey && !localStorage.getItem(KEY);
          showIssuedKey(json.name, json.key, false, json.grokLocal);
        }
        // A revoked key's panel would offer setup for a key that no longer works.
        if (json.ok && step === 'revoke' && issuedName === json.name) hideIssuedKey();
        poll();
      })
      .catch(function (e) { ckStatus('error', CLIENT_KEY_FAILED[step] + ': ' + e.message); })
      .finally(function () { btn.disabled = false; });
  }

  // Only Copy and Test receive the full key. Preview fields stay masked.
  var issuedName = null;
  // Set while a first key's panel is open on a page that holds no key: see doClientKey.
  var holdPoll = false;

  function hideIssuedKey() {
    issuedName = null;
    var box = document.getElementById('ckIssued');
    box.textContent = '';
    box.style.display = 'none';
    if (holdPoll) { holdPoll = false; poll(); } else if (lastStatus) render(lastStatus);
  }

  function snippet(box, label, text, rows, preview) {
    box.appendChild(el('div', 'lbl', label));
    var line = el('div', 'line');
    var field = rows ? el('textarea') : el('input');
    field.setAttribute('aria-label', label);
    field.readOnly = true;
    field.value = preview || text;
    if (rows) field.rows = rows;
    line.appendChild(field);
    var copy = button('btn', 'Copy', function () {
      if (!navigator.clipboard || !window.isSecureContext) {
        // On HTTP, write only to the copy event. A selected input would
        // put the secret on screen and leave it in the DOM.
        var copied = false;
        function transfer(e) {
          if (!e.clipboardData) return;
          e.preventDefault();
          e.clipboardData.setData('text/plain', text);
          copied = true;
        }
        document.addEventListener('copy', transfer);
        try { document.execCommand('copy'); } finally { document.removeEventListener('copy', transfer); }
        if (copied) {
          copy.textContent = 'Copied';
          setTimeout(function () { copy.textContent = 'Copy'; }, 1500);
        } else note('error', 'Copy requires HTTPS or localhost in this browser.');
        return;
      }
      navigator.clipboard.writeText(text).then(function () {
        copy.textContent = 'Copied';
        setTimeout(function () { copy.textContent = 'Copy'; }, 1500);
      }, function () { note('error', 'Allow clipboard access to copy.'); });
    });
    line.appendChild(copy);
    box.appendChild(line);
  }

  function showIssuedKey(name, key, existing, grokLocal) {
    issuedName = name;
    var box = document.getElementById('ckIssued');
    box.textContent = '';
    var head = el('div', 'line');
    head.appendChild(el('b', '', 'Key for ' + name));
    head.appendChild(el('span', 'hint', existing ? 'Copy includes the full key.' : 'Copy it now, or come back with Show details.'));
    box.appendChild(head);
    var origin = peer ? peerUrl : typeof location !== 'undefined' ? location.origin : '';
    var setup = clientKeySetup(origin, key, grokLocal);
    var mask = '••••' + (key.length > 4 ? key.slice(-4) : '');
    var preview = clientKeySetup(origin, mask, grokLocal);
    snippet(box, 'Key', key, 0, mask);
    snippet(box, 'Claude Code: run in the shell that starts claude', setup.claude, 2, preview.claude);
    snippet(box, 'Codex CLI: add to ~/.codex/config.toml', setup.codex, 7, preview.codex);
    // Grok Build cannot send the key (clientKeySetup), so it gets the
    // proxy's own loopback address, or a line saying why it has none.
    if (setup.grok) {
      snippet(box, 'Grok Build: run in the shell that starts grok, on the machine the proxy runs on. Grok Build cannot send this key, so it must connect straight to the proxy, which lets that in without one (not through a Docker port mapping or a reverse proxy)', setup.grok, 1);
    } else if (grokLocal === null) {
      box.appendChild(el('div', 'lbl', 'Grok Build cannot send this key, and this proxy lets no connection in without one (proxy.trustLoopback is false, or it does not listen on its own machine\u2019s loopback address), so Grok Build cannot use it.'));
    }
    if (isLoopbackHost(pageHost())) {
      box.appendChild(el('div', 'lbl', 'This page is open at ' + origin + '. A client on another machine needs an address of this one it can reach instead.'));
    }
    if (holdPoll) {
      box.appendChild(el('div', 'st warn', 'The proxy now asks every caller off its own machine for a key, this page included. Copy the key before you press Done: the page will then ask for one. To manage keys from here again, set proxy.apiKey.'));
    }
    var actions = el('div', 'line');
    var check = el('span', 'st');
    var test = button('btn', 'Test key', function () {
      test.disabled = true;
      check.className = 'st';
      check.textContent = 'Testing…';
      // Its own fetch, with the new key and not the page's: a 401 here says
      // the new key is refused and must not throw away the key the page holds.
      fetch('/teamclaude/status', { headers: { 'x-api-key': key } })
        .then(function (res) {
          return res.json().catch(function () { return null; }).then(function (body) { return clientKeyCheckOutcome(res.status, body, name); });
        })
        .catch(function (e) { return { kind: 'error', text: 'The test could not reach the proxy: ' + e.message }; })
        .then(function (out) { check.className = 'st ' + out.kind; check.textContent = displayText(out.text); test.disabled = false; });
    });
    // The test asks with the new key itself, which only the instance that
    // issued it accepts; a linked one is reached with this machine's key.
    if (!peer) actions.appendChild(test);
    actions.appendChild(button('btn', 'Done', hideIssuedKey));
    actions.appendChild(check);
    box.appendChild(actions);
    box.style.display = '';
  }

  // Linked instances (Settings). The list comes with every status; what the
  // instance shown can offer another machine (a name for itself, its
  // addresses, whether it can be linked back) is asked once per page load,
  // since it does not change while the proxy runs. Like everything else on
  // the page it is the shown instance's: picking a linked one manages ITS links.
  // Remove is armed by a first click, like Revoke.
  var linkSelf = null;
  var linkSelfState = 'unasked'; // 'unasked' | 'asking' | 'done' | 'unsupported'
  var linkSelfPrefill = '';
  // Saves of the Instance address so far. A status or /peer-links read that
  // was asked before the latest one may answer after it, with the address it
  // replaced, so such a read is not let near the address.
  var addrSaves = 0;
  var statusAddrStale = false;
  var linkRemoveArmed = Object.create(null);

  // The address this page was opened at, which is this machine as the browser
  // reaches it; nothing when the page shows a linked instance.
  function pageOrigin() {
    return !peer && typeof location !== 'undefined' ? location.origin : '';
  }

  function val(id) { return document.getElementById(id).value.trim(); }

  byId('goLinks').addEventListener('click', function () { byId('links').focus(); byId('links').scrollIntoView(); });

  function renderLinks(s) {
    var card = document.getElementById('links');
    var can = Array.isArray(s.peers) && callerCan(s.caller, '/teamclaude/peer-links/add');
    card.style.display = can ? '' : 'none';
    if (!can) return;
    // Asked only once the card is on screen: every other page has no use for it.
    if (linkSelfState === 'unasked' && currentPage === 'settings') loadLinkSelf();
    byId('goLinks').hidden = !can;
    var unsupported = linkSelfState === 'unsupported';
    document.getElementById('linkUnsupported').style.display = unsupported ? '' : 'none';
    document.getElementById('linkForm').style.display = unsupported ? 'none' : '';
    document.getElementById('ownKey').style.display = unsupported ? 'none' : '';
    document.getElementById('linkEmpty').style.display = s.peers.length ? 'none' : '';
    var table = document.getElementById('linkList');
    table.textContent = '';
    if (!s.peers.length) return;
    var hr = el('tr');
    // Account sync per linked instance, read through the relay; a linked
    // instance's page cannot reach its own links, so it has no such column.
    var heads = peer ? ['Name', 'Address', 'State', ''] : ['Name', 'Address', 'State', 'Account sync', ''];
    heads.forEach(function (h, i) { hr.appendChild(el('th', i === heads.length - 1 ? 'num' : '', h)); });
    var canSync = callerCan(s.caller, '/teamclaude/account-sync/start');
    table.appendChild(hr);
    s.peers.forEach(function (p) {
      var tr = el('tr');
      tr.appendChild(el('td', '', p.name));
      tr.appendChild(el('td', 'addr', p.url));
      var td = el('td');
      td.appendChild(el('span', 'st ' + (p.state === 'online' ? 'ok' : p.state === 'checking' ? '' : 'error'), p.state));
      tr.appendChild(td);
      if (!peer) {
        var ps = peerSync[p.name];
        var cell = p.state !== 'online' ? { kind: '', text: '—', setUp: false } : peerSyncCell(ps ? ps.view : null, ps ? ps.status : 0, syncView);
        var std = el('td', 'sync');
        std.appendChild(el('span', 'st ' + cell.kind, cell.text));
        if (cell.setUp && canSync && !syncSigningIn()) {
          var setUp = button('btn', 'Set up', function () { startSyncSignIn(p.name); });
          setUp.title = 'Sign ' + displayText(p.name) + ' in to callback.net from here';
          std.appendChild(setUp);
        }
        tr.appendChild(std);
      }
      var actions = el('td', 'num');
      // The picker lists this machine's links, so only those can be opened from here.
      if (!peer) actions.appendChild(button('btn', 'Open', function () { pickInstance(p.name); }));
      if (!unsupported) {
        var armedAt = linkRemoveArmed[p.name];
        var armed = armedAt != null && Date.now() - armedAt < REMOVE_CONFIRM_MS;
        var b = button(armed ? 'btn rm danger' : 'btn rm', armed ? 'Confirm remove' : 'Remove', function () {
          if (!armed) { linkRemoveArmed[p.name] = Date.now(); if (lastStatus) render(lastStatus); return; }
          if (Date.now() - armedAt < REMOVE_DOUBLE_CLICK_MS) return;
          delete linkRemoveArmed[p.name];
          doRemoveLink(p.name, b);
        });
        b.title = armed ? 'Click again: it leaves the Instance picker' : 'Stop showing this machine here';
        actions.appendChild(b);
      }
      tr.appendChild(actions);
      table.appendChild(tr);
    });
  }

  // The Updates card. One row per machine this page can update: the one it
  // shows, and each machine linked to it, reached through the relay. Each is
  // read on its own, so one that is down or slow never holds up the others.
  var UPD_FAST_MS = 3000;
  var UPD_SLOW_MS = 60000;
  // By target: '' is the machine the page shows, else a linked machine's name.
  // Each: { status, body, last (the last good body), posting, note }.
  var updRows = Object.create(null);
  var updLogOpen = Object.create(null);
  var updReading = false;
  var updTimer = null;
  var updDrawn = '';

  function updMachines() {
    if (!lastStatus || !callerCan(lastStatus.caller, '/teamclaude/update')) return [];
    // A linked machine's own links are not ours to reach, as for account sync.
    if (peer) return [{ target: '', label: peer }];
    var list = [{ target: '', label: selfInstanceLabel(lastStatus.instance) }];
    (Array.isArray(lastStatus.peers) ? lastStatus.peers : []).forEach(function (p) { list.push({ target: p.name, label: p.name }); });
    return list;
  }

  function updView(m) {
    var row = updRows[m.target];
    return updateRowView(row ? { status: row.status, body: row.body, last: row.last, posting: row.posting } : null, fmtAgo);
  }

  function updStore(target, status, body) {
    var row = updRows[target] || (updRows[target] = {});
    row.status = status;
    row.body = body && typeof body === 'object' ? body : {};
    if (status === 200 && row.body.ok) {
      row.last = row.body;
      // What the click started is now on the page; its note is done with.
      if (row.body.phase === 'requested' || row.body.phase === 'running') row.note = null;
    }
  }

  function updRead(target) {
    var r = updateRequest('GET', localStorage.getItem(KEY));
    return fetch(syncAt(target, r.url), r.init).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (j) { updStore(target, res.status, j); });
    }, function () { updStore(target, 0, {}); });
  }

  function loadUpdates() {
    if (updReading || !lastStatus) return;
    updReading = true;
    var ms = updMachines();
    Object.keys(updRows).forEach(function (t) { if (!ms.some(function (m) { return m.target === t; })) delete updRows[t]; });
    var done = function () { updReading = false; renderUpdates(); updSchedule(); };
    Promise.all(ms.map(function (m) { return updRead(m.target); })).then(done, done);
  }

  // Quickly while a machine is updating, rarely otherwise, and only while the
  // card is on screen.
  function updSchedule() {
    if (updTimer) { clearTimeout(updTimer); updTimer = null; }
    if (currentPage !== 'settings') return;
    var busy = updMachines().some(function (m) { return updView(m).busy; });
    updTimer = setTimeout(function () { updTimer = null; if (currentPage === 'settings') loadUpdates(); }, busy ? UPD_FAST_MS : UPD_SLOW_MS);
  }

  function updStart(m) {
    var row = updRows[m.target] || (updRows[m.target] = {});
    row.posting = true;
    row.note = null;
    renderUpdates();
    var r = updateRequest('POST', localStorage.getItem(KEY));
    return fetch(syncAt(m.target, r.url), r.init).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (j) { return updateOutcome(res.status, j); });
    }, function () { return updateOutcome(0, null); }).then(function (note) {
      row.posting = false;
      row.note = note;
      // What it says now, rather than waiting for the next poll.
      return updRead(m.target);
    }).then(function () { renderUpdates(); updSchedule(); });
  }

  function renderUpdates() {
    var card = document.getElementById('updates');
    var ms = updMachines();
    card.style.display = ms.length ? '' : 'none';
    if (!ms.length) return;
    var rows = ms.map(function (m) { return { m: m, v: updView(m), note: (updRows[m.target] || {}).note || null, open: !!updLogOpen[m.target] }; });
    document.getElementById('updAll').disabled = !rows.some(function (r) { return r.v.canUpdate; });
    // Rebuilt only when something shown changed, so a poll does not swallow a
    // click that is half made or reset a log being scrolled.
    var key = JSON.stringify(rows);
    if (key === updDrawn) return;
    updDrawn = key;
    var table = document.getElementById('updList');
    table.textContent = '';
    var hr = el('tr', 'h');
    ['Machine', 'Version', 'Status', ''].forEach(function (h, i) { hr.appendChild(el('th', i === 3 ? 'num' : '', h)); });
    table.appendChild(hr);
    rows.forEach(function (r) {
      var tr = el('tr');
      tr.appendChild(el('td', 'um', r.m.label));
      tr.appendChild(el('td', 'uv', r.v.version));
      var st = el('td', 'us');
      // A command in the text sits between backticks (x60): shown as code.
      var line = el('span', 'st ' + r.v.kind);
      r.v.text.split('\\x60').forEach(function (part, i) { line.appendChild(el(i % 2 ? 'code' : 'span', '', part)); });
      st.appendChild(line);
      if (r.v.log) st.appendChild(button('btn', r.open ? 'Hide log' : 'Show log', function () { updLogOpen[r.m.target] = !r.open; renderUpdates(); }));
      if (r.note) st.appendChild(el('div', 'st ' + r.note.kind, r.note.text));
      tr.appendChild(st);
      var act = el('td', 'num ub');
      var b = button('btn', r.v.posting ? 'Updating…' : 'Update', function () { updStart(r.m); });
      b.disabled = !r.v.canUpdate;
      act.appendChild(b);
      tr.appendChild(act);
      table.appendChild(tr);
      // The log gets a row of its own, the table's full width, so it does not
      // squeeze the machine's name. Opened at its end: why a run failed is in
      // its last lines, after the build output.
      if (r.v.log && r.open) {
        var lr = el('tr', 'ulog');
        var cell = el('td');
        cell.colSpan = 4;
        var pre = el('pre', 'log', r.v.log.length ? r.v.log.join('\\n') : 'The log is empty.');
        cell.appendChild(pre);
        lr.appendChild(cell);
        table.appendChild(lr);
        pre.scrollTop = pre.scrollHeight;
      }
    });
  }

  // Asked when the card is on screen and a machine has no answer yet; the
  // timer and a visit to Settings do the rest.
  function updKick() {
    if (!lastStatus) return;
    renderUpdates();
    if (currentPage !== 'settings' || updReading) return;
    if (updMachines().some(function (m) { return !updRows[m.target]; })) loadUpdates();
    else if (!updTimer) updSchedule();
  }

  function loadLinkSelf() {
    linkSelfState = 'asking';
    var saves = addrSaves;
    fetch(at('/teamclaude/peer-links'), { headers: { 'x-api-key': localStorage.getItem(KEY) || '' } })
      .then(function (res) {
        // An instance from before this card: no such route.
        if (res.status === 404) return { unsupported: true };
        if (!res.ok) throw new Error('status ' + res.status);
        return res.json();
      })
      .then(function (j) {
        // Asked before a save: it may offer the address that save replaced.
        if (saves !== addrSaves) { linkSelfState = 'unasked'; if (lastStatus) renderLinks(lastStatus); return; }
        linkSelfState = j.unsupported ? 'unsupported' : 'done';
        linkSelf = j.self || null;
        fillLinkSelf();
        if (lastStatus) renderLinks(lastStatus);
      })
      // Asked again on a later render, not now: a loop on a proxy that keeps failing helps no one.
      .catch(function () { linkSelfState = 'unasked'; });
  }

  // Brings what this instance offers in line with the address set for it,
  // and closes a shown link that still carries the old one.
  // Then asks for it again: the address set may also have been the one guess
  // the server found, which the swap dropped along with it.
  function useInstanceAddress(address) {
    if (!linkSelf || linkSelf.address === address) return;
    linkSelf = linkSelfWithAddress(linkSelf, address);
    fillLinkSelf();
    if (ownKeyOpen) toggleOwnKey(document.getElementById('ownKeyShow'));
    linkSelfState = 'unasked';
  }

  // Prefills what this machine would be called and reached at from the other
  // one, and says up front what stands in the way of linking it back.
  function fillLinkSelf() {
    var opts = linkSelfOptions(linkSelf, pageOrigin());
    var list = document.getElementById('linkSelfUrls');
    list.textContent = '';
    opts.forEach(function (o) { var op = el('option'); op.value = o; list.appendChild(op); });
    var url = document.getElementById('linkSelfUrl');
    // A prefill nobody has typed over follows a new Instance address.
    if ((!url.value || url.value === linkSelfPrefill) && opts.length) url.value = linkSelfPrefill = opts[0];
    var name = document.getElementById('linkSelfName');
    if (!name.value && linkSelf && linkSelf.name) name.value = linkSelf.name;
    var notice = linkBackNotice(linkSelf);
    var blocked = document.getElementById('linkBackBlocked');
    blocked.textContent = notice ? displayText(notice.text) : '';
    blocked.style.display = notice ? '' : 'none';
    var cb = document.getElementById('linkBack');
    var block = !!(notice && notice.block);
    // Ticked only with an address to offer; with none it is still the
    // operator's to tick after typing one in.
    if (block || !opts.length) cb.checked = false;
    cb.disabled = block;
    syncLinkBack();
  }

  function syncLinkBack() {
    document.getElementById('linkBackFields').style.display = document.getElementById('linkBack').checked ? '' : 'none';
  }

  // The card says "this machine" for the machine it manages, which is the
  // linked one when the page shows one.
  function labelLinkCard() {
    if (!peer) return;
    document.getElementById('linkBackText').textContent = displayText('Link back too: list ' + peer + ' on it, so its dashboard shows ' + peer);
    document.getElementById('linkSelfUrlLabel').textContent = displayText(peer + ', as it reaches it');
    document.getElementById('linkSelfNameLabel').textContent = displayText('Name for ' + peer + ' there');
    document.getElementById('ownKeyLabel').textContent = displayText(peer + "'s link, or its proxy key and address, for linking it from another machine's dashboard.");
  }

  function linkStatus(kind, text) {
    var st = document.getElementById('linkStatus');
    st.className = 'st ' + kind;
    st.textContent = displayText(text);
  }

  function postPeerLink(step, body) {
    var r = peerLinkRequest(step, body, localStorage.getItem(KEY));
    return fetch(at(r.url), r.init).then(function (res) {
      if (res.status === 401) { localStorage.removeItem(KEY); showKeybox(); return null; }
      return res.json().catch(function () { return { ok: false, error: 'status ' + res.status }; });
    });
  }

  function doTestLink(btn) {
    var url = val('linkUrl');
    var apiKey = val('linkKey');
    if (!url || !apiKey) { linkStatus('error', 'Enter its address and its proxy key first.'); return; }
    btn.disabled = true;
    linkStatus('', 'Testing…');
    postPeerLink('test', { url: url, apiKey: apiKey })
      .then(function (j) {
        if (!j) return;
        var out = peerTestOutcome(j);
        linkStatus(out.kind, out.text);
        // Its own name is only a suggestion: naming the link is left to the operator.
        if (j.ok && j.name) document.getElementById('linkName').placeholder = 'e.g. ' + j.name;
        // It cannot take this machine's link, so the form should not offer to send one.
        if (j.ok && j.state === 'online' && !j.linkable) { document.getElementById('linkBack').checked = false; syncLinkBack(); }
      })
      .catch(function (e) { linkStatus('error', PEER_LINK_FAILED.test + ': ' + e.message); })
      .finally(function () { btn.disabled = false; });
  }

  function doAddLink() {
    var body = { name: val('linkName'), url: val('linkUrl'), apiKey: val('linkKey') };
    // The form keeps what it holds, so naming it and clicking Link again is all it takes.
    var missing = linkAddMissing(body);
    if (missing) {
      linkStatus('error', missing);
      if (body.url && body.apiKey) document.getElementById('linkName').focus();
      return;
    }
    var cb = document.getElementById('linkBack');
    if (cb.checked && !cb.disabled) body.linkBack = { name: val('linkSelfName'), url: val('linkSelfUrl') };
    var btn = document.getElementById('linkAdd');
    btn.disabled = true;
    linkStatus('', body.linkBack ? 'Linking both ways…' : 'Linking…');
    postPeerLink('add', body)
      .then(function (j) {
        if (!j) return;
        var out = peerLinkOutcome(j, 'add');
        linkStatus(out.kind, out.text);
        if (j.ok) {
          ['linkPaste', 'linkUrl', 'linkKey', 'linkName'].forEach(function (id) { document.getElementById(id).value = ''; });
          document.getElementById('linkName').placeholder = 'e.g. desktop';
          poll();
        }
      })
      .catch(function (e) { linkStatus('error', PEER_LINK_FAILED.add + ': ' + e.message); })
      .finally(function () { btn.disabled = false; });
  }

  // A pasted link fills in the address and key; the name is left to the operator.
  // Typing is quiet until the field is left: a half-typed link is not an error yet.
  function useInstanceLink(quiet) {
    var text = val('linkPaste');
    if (!text) return;
    var got = parseInstanceLink(text);
    if (!got && quiet) return;
    if (!got) { linkStatus('error', 'That is not a link from the Linked instances card. Copy it again from the other machine: Settings, Linked instances, Show key, Copy link.'); return; }
    if (val('linkUrl') === got.url && val('linkKey') === got.apiKey) return;
    document.getElementById('linkUrl').value = got.url;
    document.getElementById('linkKey').value = got.apiKey;
    linkStatus('ok', 'Filled in its address and key from the link. Name it, then click Link.');
    document.getElementById('linkName').focus();
  }

  function doRemoveLink(name, btn) {
    btn.disabled = true;
    postPeerLink('remove', { name: name })
      .then(function (j) {
        if (!j) return;
        var out = peerLinkOutcome(j, 'remove');
        linkStatus(out.kind, out.text);
        poll();
      })
      .catch(function (e) { linkStatus('error', PEER_LINK_FAILED.remove + ': ' + e.message); })
      .finally(function () { btn.disabled = false; });
  }

  // The key and a best-guess address, which is what the other machine's form asks for.
  var ownKeyOpen = false;
  function toggleOwnKey(btn) {
    var box = document.getElementById('ownKeyBox');
    if (ownKeyOpen) { ownKeyOpen = false; box.textContent = ''; box.style.display = 'none'; btn.textContent = 'Show key'; return; }
    btn.disabled = true;
    postPeerLink('key', {})
      .then(function (j) {
        if (!j) return;
        box.textContent = '';
        if (!j.ok) {
          box.appendChild(el('div', 'st error', PEER_LINK_FAILED.key + (j.error ? ': ' + j.error : '')));
        } else {
          box.appendChild(el('div', 'lbl', 'Copy includes the full key. Keep the link private. On the other machine, under Link another machine, paste the link or enter the address and key.'));
          var opts = linkSelfOptions(linkSelf, pageOrigin());
          var link = opts.length ? instanceLink(opts[0], j.key) : '';
          if (link) snippet(box, 'Link (the address below and the key): paste it under Its link on the other machine', link, 0, instanceLink(opts[0], 'masked'));
          var addrSet = !!(linkSelf && linkSelf.address && linkSelf.address === opts[0]);
          if (opts.length) snippet(box, addrSet ? 'Address (set under Instance address above)' : 'Address (a best guess: use one the other machine can reach, or set Instance address above)', opts[0], 0);
          snippet(box, 'Proxy key', j.key, 0, '••••' + (j.key.length > 4 ? j.key.slice(-4) : ''));
        }
        box.style.display = '';
        ownKeyOpen = true;
        btn.textContent = 'Hide key';
      })
      .catch(function (e) { box.textContent = ''; box.appendChild(el('div', 'st error', PEER_LINK_FAILED.key + ': ' + e.message)); box.style.display = ''; ownKeyOpen = true; btn.textContent = 'Hide key'; })
      .finally(function () { btn.disabled = false; });
  }

  // Account sync (Settings): callback.net (credential-sync.js) for the
  // instance shown and, through the relay, for each machine linked to this
  // one. Read when the card is on screen, then once a minute and after every
  // step rather than on every poll: a read may ask callback.net who is signed
  // in. A sign-in started here is polled until it settles. Sign out is armed
  // by a first click, like Remove.
  var SYNC_READ_MS = 60000;
  var SYNC_POLL_MS = 2000;
  var syncView = null;
  var syncReadAt = 0;
  var syncReading = false;
  var syncUnsupported = false;
  // A linked instance's read, by name: { status, view }.
  var peerSync = Object.create(null);
  // The sign-in in progress: { target, id, url, done, seq, status }. target
  // is a linked instance's name, or '' for the instance the page shows.
  var syncSignIn = null;
  var syncSignInSeq = 0;
  var syncSignInTimer = null;
  var syncBusy = '';
  var syncNote = null;
  var syncSignOutArmedAt = null;

  function syncWhere(target) { return target || peer || 'this machine'; }

  // One sign-in at a time, on whichever instance: a second would leave the
  // first one's link live with nothing on the page to cancel it.
  function syncSigningIn() { return !!(syncSignIn && !syncSignIn.done); }

  // '' is the instance the page shows; a name is one of this machine's links.
  function syncAt(target, url) {
    return target ? '/teamclaude/peers/' + encodeURIComponent(target) + url.slice('/teamclaude'.length) : at(url);
  }

  // One step, answered as JSON with the HTTP status beside it. Only the
  // page's own key can be turned away with a 401: the relay answers a linked
  // instance's refusal as 502.
  function syncFetch(step, body, target) {
    var r = accountSyncRequest(step, body, localStorage.getItem(KEY));
    return fetch(syncAt(target, r.url), r.init).then(function (res) {
      if (res.status === 401 && !target) { localStorage.removeItem(KEY); showKeybox(); return null; }
      return res.json().catch(function () { return { ok: false, error: 'status ' + res.status }; }).then(function (j) {
        j = j && typeof j === 'object' ? j : { ok: false };
        j.httpStatus = res.status;
        return j;
      });
    });
  }

  function loadSync() {
    if (syncReading) return;
    syncReading = true;
    syncReadAt = Date.now();
    var reads = [syncFetch('view', null, '').then(function (j) {
      if (!j) return;
      syncUnsupported = j.httpStatus === 404 || j.httpStatus === 501;
      syncView = j;
    }, function (e) { syncView = { ok: false, error: e.message }; })];
    // A linked instance's own links are not ours to reach, so the column is
    // only on this machine's page.
    if (!peer && lastStatus && Array.isArray(lastStatus.peers)) {
      lastStatus.peers.forEach(function (p) {
        if (p.state !== 'online') { delete peerSync[p.name]; return; }
        reads.push(syncFetch('view', null, p.name).then(function (j) {
          if (j) peerSync[p.name] = { status: j.httpStatus, view: j };
        }, function () { peerSync[p.name] = { status: 0, view: { ok: false } }; }));
      });
    }
    Promise.all(reads).then(function () {
      syncReading = false;
      if (lastStatus) { renderSync(lastStatus); renderLinks(lastStatus); }
    });
  }

  // A read is due: never made, a minute old, or a linked instance that came
  // online since the last one.
  function syncReadDue(s) {
    if (Date.now() - syncReadAt >= SYNC_READ_MS) return true;
    return !peer && Array.isArray(s.peers) && s.peers.some(function (p) { return p.state === 'online' && !(p.name in peerSync); });
  }

  function renderSync(s) {
    var card = document.getElementById('acctSync');
    var can = callerCan(s.caller, '/teamclaude/account-sync/start');
    card.style.display = can ? '' : 'none';
    if (!can) return;
    if (currentPage === 'settings' && !syncReading && syncReadDue(s)) loadSync();
    var body = document.getElementById('syncBody');
    var hint = document.getElementById('syncHint');
    body.textContent = '';
    if (syncUnsupported) {
      body.appendChild(el('p', 'st warn', syncWhere('') + ' runs a version that cannot set up account sync from the dashboard. Update it, or run teamclaude callback login on it.'));
      hint.textContent = '';
      return;
    }
    if (!syncView) { body.appendChild(el('p', 'st', 'Checking…')); hint.textContent = ''; return; }
    var line = accountSyncLine(syncView, syncWhere(''));
    var row = el('div', 'syncline');
    row.appendChild(el('span', 'st ' + line.kind, line.text));
    var sum = syncView.sync || {};
    var own = accountSyncOwnMode(syncView);
    var on = syncView.signedIn || !!own;
    if (on && sum.lastSyncAt) row.appendChild(el('span', 'when', 'Last synced ' + fmtAgo(sum.lastSyncAt) + '.'));
    body.appendChild(row);
    var members = accountSyncMembers(syncView);
    if (members.length) {
      var list = el('ul', 'members');
      members.forEach(function (m) { list.appendChild(el('li', 'st ' + m.kind, m.text)); });
      body.appendChild(list);
    }
    var notShared = Array.isArray(sum.notShared) ? sum.notShared : [];
    notShared.forEach(function (n) { body.appendChild(el('p', 'st warn', '"' + n.name + '" is not shared: ' + n.reason)); });
    var acts = el('div', 'row acts');
    if (syncView.ok && !on) {
      if (!syncSigningIn()) acts.appendChild(button('btn primary', 'Turn on account sync', function () { startSyncSignIn(''); }));
    } else if (syncView.ok) {
      var now = button('btn', syncBusy === 'sync' ? 'Syncing…' : 'Sync now', function () { doSync('sync'); });
      now.disabled = !!syncBusy;
      now.title = own ? 'Compare with the store now instead of at the next sync, a few minutes away' : 'Compare with callback.net now instead of at the daily sync';
      acts.appendChild(now);
      var armedAt = syncSignOutArmedAt;
      var armed = armedAt != null && Date.now() - armedAt < REMOVE_CONFIRM_MS;
      var label = own ? (armed ? 'Confirm turn off' : 'Turn off') : (armed ? 'Confirm sign out' : 'Sign out');
      var out = button(armed ? 'btn rm danger' : 'btn rm', syncBusy === 'sign-out' ? 'Signing out…' : syncBusy === 'mode' ? 'Turning off…' : label, function () {
        if (!armed) { syncSignOutArmedAt = Date.now(); renderSync(s); return; }
        if (Date.now() - armedAt < REMOVE_DOUBLE_CLICK_MS) return;
        syncSignOutArmedAt = null;
        if (own) doSync('mode', { mode: 'off' });
        else doSync('sign-out');
      });
      out.disabled = !!syncBusy;
      out.title = armed ? 'Click again: ' + syncWhere('') + ' stops sharing sign-ins' : 'Stop sharing sign-ins on ' + syncWhere('');
      acts.appendChild(out);
    }
    if (acts.childNodes.length) body.appendChild(acts);
    var callbackHint = 'You approve the sign-in at callback.net, in any browser. Use the same callback.net account on every machine. callback.net keeps the sign-ins encrypted, readable only with your login.';
    var offer = syncView.ok && !on && !syncSigningIn() && syncView.instance && syncView.instance.supported;
    // Offered both ways, each hint stays under its own button.
    if (offer) {
      body.appendChild(el('p', 'hint', callbackHint));
      body.appendChild(ownSyncBox(syncView.instance));
    }
    if (syncNote) body.appendChild(el('div', 'st ' + syncNote.kind, syncNote.text));
    hint.textContent = own === 'cluster'
      ? 'Each machine shares the Claude, Codex and Grok sign-ins it has and adds the ones the others share. The first member in the list that is up is the master; the backups keep a copy of its store, and the next one up takes over when the master has not answered for 30 seconds. API-key and backend accounts are not shared.'
      : own
      ? 'Each machine shares the Claude, Codex and Grok sign-ins it has and adds the ones the others share, every few minutes or at once with Sync now. A follower reaches ' + (own === 'host' ? syncWhere('') : syncView.instance.peer) + ' over its link, with the key it already holds. API-key and backend accounts are not shared.'
      : syncView.signedIn
        ? 'An account reaches callback.net when a machine signs it in or next renews it. A machine where that account needs a sign-in takes the working one at its next sync, which Sync now runs at once. API-key and backend accounts are not shared.'
        : offer ? '' : callbackHint;
  }

  // The other way to turn it on: no outside account, one of your own
  // machines keeps the sign-ins (instance-sync.js). Keep them here, or follow
  // a linked instance that keeps them.
  function ownSyncBox(inst) {
    var box = el('div', 'ownsync');
    box.appendChild(el('div', 'sub2', 'Or keep them on one of your own machines'));
    box.appendChild(el('p', 'hint', 'No account needed. One machine keeps the sign-ins; each of your other machines follows it over its link (Linked instances, below).'));
    var acts = el('div', 'row acts');
    var host = button('btn', syncBusy === 'mode' ? 'Turning on…' : 'Keep them on ' + syncWhere(''), function () { doSync('mode', { mode: 'host' }); });
    host.disabled = !!syncBusy || !inst.canHost;
    host.title = inst.canHost ? syncWhere('') + ' keeps the sign-ins, and your other machines follow it' : syncWhere('') + ' has no proxy key, so your other machines could not reach it';
    acts.appendChild(host);
    var peers = Array.isArray(inst.peers) ? inst.peers : [];
    if (peers.length) {
      var pick = el('select');
      pick.setAttribute('aria-label', 'Linked instance to follow');
      peers.forEach(function (n) { var o = el('option', '', n); o.value = n; pick.appendChild(o); });
      acts.appendChild(pick);
      var follow = button('btn', 'Follow', function () { doSync('mode', { mode: 'follow', peer: pick.value }); });
      follow.disabled = !!syncBusy;
      follow.title = syncWhere('') + ' uses the sign-ins the chosen machine keeps';
      acts.appendChild(follow);
    }
    box.appendChild(acts);
    if (peers.length) box.appendChild(clusterSyncBox(inst));
    return box;
  }

  // A master and backups (sync-cluster.js): the same ordered list on every
  // machine. Offered with this machine first and its linked instances after,
  // which the operator reorders by editing the line.
  function clusterSyncBox(inst) {
    var box = el('div', 'cluster');
    box.appendChild(el('div', 'sub2', 'Or a master with backups'));
    box.appendChild(el('p', 'hint', 'List the machines by name, the master first, then the backups in the order they take over. Set the same list on every machine. If the master does not answer for 30 seconds, the next one up takes over with the copy it kept.'));
    var acts = el('div', 'row acts');
    var list = el('input');
    list.type = 'text';
    list.setAttribute('aria-label', 'Machines, master first');
    var names = [inst.self].concat(Array.isArray(inst.peers) ? inst.peers : []).filter(function (n) { return !!n; });
    list.value = names.join(', ');
    acts.appendChild(list);
    var use = button('btn', syncBusy === 'mode' ? 'Turning on…' : 'Use master and backups', function () {
      doSync('mode', { mode: 'cluster', members: list.value.split(',').map(function (n) { return n.trim(); }).filter(function (n) { return !!n; }) });
    });
    use.disabled = !!syncBusy;
    use.title = 'The first machine in the list is the master; the others keep a copy and take over in that order';
    acts.appendChild(use);
    box.appendChild(acts);
    return box;
  }

  // Rebuilt only when the sign-in changes, not on every poll, so the link
  // field keeps a selection made to copy it.
  function renderSyncSignIn() {
    var wrap = document.getElementById('syncSignIn');
    wrap.textContent = '';
    if (!syncSignIn) return;
    var where = syncWhere(syncSignIn.target);
    var box = el('div', 'issued');
    box.appendChild(el('div', 'sub2', 'Turn on account sync for ' + where));
    if (!syncSignIn.done && syncSignIn.url) {
      var steps = el('ol');
      var one = el('li', '', 'Open callback.net and approve the sign-in. Use the same callback.net account on every machine.');
      var line = el('div', 'line');
      var open = el('a', 'btn primary', 'Open callback.net');
      open.href = syncSignIn.url;
      open.target = '_blank';
      open.rel = 'noopener noreferrer';
      line.appendChild(open);
      one.appendChild(line);
      snippet(one, 'Sign-in link for another device', syncSignIn.url, 0, '••••••••');
      steps.appendChild(one);
      var cur = syncSignIn;
      var paste = el('li', '', 'Only approve a link you opened here. Paste the code from callback.net to sign in on ' + where + '.');
      var input = el('input', '');
      input.type = 'password';
      input.autocomplete = 'off';
      input.placeholder = 'Approval code';
      input.setAttribute('aria-label', 'Callback.net approval code');
      var send = button('btn primary', 'Submit code', function () {
        if (!input.value.trim() || cur !== syncSignIn || cur.done) return;
        send.disabled = true;
        syncFetch('code', { id: cur.id, code: input.value.trim() }, cur.target)
          .then(function (j) { if (!j.ok) throw new Error(j.error); })
          .catch(function (err) {
            if (cur !== syncSignIn || cur.done) return;
            cur.status = { kind: 'error', text: err.message };
            renderSyncSignIn();
          });
        input.value = '';
      });
      paste.appendChild(input);
      paste.appendChild(send);
      steps.appendChild(paste);
      box.appendChild(steps);
    }
    var st = syncSignIn.status || { kind: '', text: '' };
    var foot = el('div', 'line');
    foot.appendChild(el('span', 'st ' + st.kind, st.text));
    foot.appendChild(button('btn', syncSignIn.done ? 'Close' : 'Cancel', closeSyncSignIn));
    box.appendChild(foot);
    wrap.appendChild(box);
  }

  function stopSyncSignInPoll() {
    if (syncSignInTimer) clearTimeout(syncSignInTimer);
    syncSignInTimer = null;
  }

  // Settled: the states shown are read again, so the card and the row of the
  // instance just signed in say so.
  function settleSyncSignIn(out) {
    stopSyncSignInPoll();
    syncSignIn.done = true;
    syncSignIn.status = out;
    renderSyncSignIn();
    syncReadAt = 0;
    if (lastStatus) { renderSync(lastStatus); renderLinks(lastStatus); }
  }

  function startSyncSignIn(target) {
    if (syncSigningIn()) return;
    stopSyncSignInPoll();
    var seq = ++syncSignInSeq;
    var me = { target: target, id: null, url: null, done: false, abandoned: false, seq: seq, status: { kind: '', text: 'Asking callback.net for a sign-in link…' } };
    syncSignIn = me;
    syncNote = null;
    renderSyncSignIn();
    if (lastStatus) { renderSync(lastStatus); renderLinks(lastStatus); }
    var card = document.getElementById('acctSync');
    if (card.scrollIntoView) card.scrollIntoView({ block: 'nearest' });
    syncFetch('start', {}, target)
      .then(function (j) {
        if (!j) return;
        // Closed before its link arrived: the server is waiting all the same,
        // so it is cancelled now that there is an id to name.
        if (me.abandoned) { if (j.ok && j.id) cancelSyncSignIn(target, j.id); return; }
        if (syncSignIn !== me) return;
        var href = j.ok ? accountSyncApprovalHref(j.url) : null;
        if (!href) {
          // Not a link this page opens: the server is left waiting for nothing.
          if (j.ok && j.id) cancelSyncSignIn(target, j.id);
          settleSyncSignIn({ kind: 'error', text: ACCOUNT_SYNC_FAILED.start + (j.ok ? ': the link it answered with is not one this page opens' : j.error ? ': ' + j.error : '') });
          return;
        }
        syncSignIn.id = j.id;
        syncSignIn.url = href;
        syncSignIn.status = accountSyncSignInOutcome({ ok: true, state: 'waiting' });
        renderSyncSignIn();
        pollSyncSignIn(seq);
      })
      .catch(function (e) {
        if (syncSignIn !== me) return;
        settleSyncSignIn({ kind: 'error', text: ACCOUNT_SYNC_FAILED.start + ': ' + e.message });
      });
  }

  function pollSyncSignIn(seq) {
    stopSyncSignInPoll();
    syncSignInTimer = setTimeout(function () {
      if (!syncSignIn || syncSignIn.seq !== seq || syncSignIn.done) return;
      syncFetch('status', { id: syncSignIn.id }, syncSignIn.target)
        .then(function (j) { return j; }, function (e) { return { ok: false, error: e.message }; })
        .then(function (j) {
          if (!j || !syncSignIn || syncSignIn.seq !== seq || syncSignIn.done) return;
          var out = accountSyncSignInOutcome(j);
          if (out.done) { settleSyncSignIn(out); if (j.state === 'succeeded') poll(); return; }
          if (j.state !== 'waiting') { syncSignIn.status = out; renderSyncSignIn(); }
          pollSyncSignIn(seq);
        });
    }, SYNC_POLL_MS);
  }

  function closeSyncSignIn() {
    var cur = syncSignIn;
    stopSyncSignInPoll();
    syncSignIn = null;
    renderSyncSignIn();
    // Still open on the server. One whose link has not arrived yet is
    // cancelled when it does (startSyncSignIn).
    if (cur && !cur.done) {
      if (cur.id) cancelSyncSignIn(cur.target, cur.id);
      else cur.abandoned = true;
    }
    if (lastStatus) { renderSync(lastStatus); renderLinks(lastStatus); }
  }

  // A cancel that did not take is said on the card: its link may still sign
  // the instance in, or already has.
  function cancelSyncSignIn(target, id) {
    var where = syncWhere(target);
    syncFetch('cancel', { id: id }, target)
      .then(function (j) { return j || { ok: false }; }, function (e) { return { ok: false, error: e.message }; })
      .then(function (j) {
        var out = accountSyncCancelOutcome(j, where);
        if (!out) return;
        syncNote = out;
        syncReadAt = 0;
        if (lastStatus) { renderSync(lastStatus); renderLinks(lastStatus); }
      });
  }

  // Sync now, Sign out and the store switch, on the instance shown.
  function doSync(step, body) {
    syncBusy = step;
    syncNote = null;
    if (lastStatus) renderSync(lastStatus);
    syncFetch(step, body || {}, '')
      .then(function (j) { if (j) syncNote = accountSyncOutcome(j, step, syncWhere('')); })
      .catch(function (e) { syncNote = { kind: 'error', text: ACCOUNT_SYNC_FAILED[step] + ': ' + e.message }; })
      .finally(function () {
        syncBusy = '';
        syncReadAt = 0;
        if (lastStatus) renderSync(lastStatus);
        // A sync may have added or revived accounts: the other pages show them now.
        poll();
      });
  }

  // The window buttons, built once: the windows are fixed by the server that
  // served this page. Visibility is decided per render, since the control only
  // means something when there is a usage table under it.
  function buildUsageViews() {
    var wrap = document.getElementById('usageViewWrap');
    wrap.appendChild(el('span', 'lbl', 'Usage window'));
    USAGE_VIEWS.forEach(function (v) {
      var btn = el('button', '', v.label);
      btn.addEventListener('click', function () {
        usageView = v.key;
        markUsageView();
        if (lastStatus) render(lastStatus);
      });
      wrap.appendChild(btn);
      usageButtons.push({ key: v.key, btn: btn });
    });
    markUsageView();
  }

  function markUsageView() {
    usageButtons.forEach(function (b) { b.btn.className = b.key === usageView ? 'sel' : ''; });
  }

  // Header cells that re-sort in place. The sort is state, not a re-fetch, so
  // it survives the 5s poll: re-rendering re-reads sortState below.
  function addSortableHeader(tr, table, label, key, numeric) {
    var th = el('th', (numeric ? 'num ' : '') + 'sortable', label + (sortState[table].key === key ? (sortState[table].dir === 'asc' ? ' ▲' : ' ▼') : ''));
    th.addEventListener('click', function () {
      var st = sortState[table];
      if (st.key === key) st.dir = st.dir === 'asc' ? 'desc' : 'asc';
      else { st.key = key; st.dir = numeric ? 'desc' : 'asc'; }
      if (lastStatus) render(lastStatus);
    });
    tr.appendChild(th);
  }

  // Session and conversation are two columns rather than one composite: sorting
  // by Session brings a fan-out's rows together (the sort is stable, so they
  // stay in recency order inside it) and Conv is the only column that differs
  // between them. Narrow on purpose — it is a digest, not a name.
  var SESSION_COLUMNS = [
    { key: 'session', label: 'Session' },
    { key: 'conversation', label: 'Conv' },
    { key: 'client', label: 'Client' },
    { key: 'project', label: 'Project' },
    { key: 'accounts', label: 'Accounts' },
    { key: 'requests', label: 'Req', num: true },
    { key: 'cacheRead', label: 'Cache read', num: true },
    { key: 'cacheCreation', label: 'Cache write', num: true },
    { key: 'input', label: 'Input', num: true },
    { key: 'output', label: 'Output', num: true },
    { key: 'context', label: 'Context', num: true },
    { key: 'lastSeen', label: 'Last seen', num: true },
  ];

  function renderSessions(sessions) {
    var consumers = byId('topConsumers');
    consumers.textContent = '';
    consumers.style.display = 'none';
    var wrap = document.getElementById('sessionsWrap');
    var empty = document.getElementById('sessionsEmpty');
    // Absent unless proxy.sessionDetail is on — the aggregate counts in the
    // summary line stay either way.
    if (!sessions || !sessions.items) {
      wrap.style.display = 'none';
      empty.style.display = '';
      empty.textContent = ((sessions && sessions.active) || 0) + ' active / ' + ((sessions && sessions.known) || 0)
        + ' known conversations. Set proxy.sessionDetail to true to list them here.';
      return;
    }
    wrap.style.display = '';
    empty.style.display = 'none';

    var all = sessionRows(sessions);
    if (!all.length) {
      wrap.style.display = 'none';
      empty.style.display = '';
      empty.textContent = 'No conversations yet. They appear when your tools send requests through this proxy.';
      return;
    }
    all.forEach(function (row, i) {
      var pins = sessions.items[i].pins || {};
      row.accounts = Object.keys(pins).map(function (family) {
        var idx = pins[family];
        var account = typeof idx === 'number' && (lastStatus.accounts || [])[idx];
        return account ? account.name + ' · ' + providerLabel(account.provider) + (account.type === 'apikey' ? ' API key' : '') : String(idx);
      }).join(', ');
    });
    ['session', 'project'].forEach(function (key) {
      var totals = Object.create(null);
      all.forEach(function (r) {
        if (r[key]) totals[r[key]] = (totals[r[key]] || 0) + r.total;
      });
      var first = Object.keys(totals).sort(function (a, b) { return totals[b] - totals[a]; })[0];
      if (!first || !totals[first]) return;
      consumers.style.display = '';
      var row = el('div', 'setting');
      row.appendChild(el('b', '', 'Top ' + key + ' · ' + first));
      row.appendChild(el('span', '', fmtNum(totals[first]) + ' tokens across known conversations'));
      consumers.appendChild(row);
    });
    var projectSel = document.getElementById('fProject');
    var clientSel = document.getElementById('fClient');
    fillFilter(projectSel, uniqSorted(all.map(function (r) { return r.project; })), sessionFilters.project);
    fillFilter(clientSel, uniqSorted(all.map(function (r) { return r.client; })), sessionFilters.client);
    sessionFilters.project = projectSel.value;
    sessionFilters.client = clientSel.value;

    var rows = sortRows(filterSessionRows(all, sessionFilters), sortState.sessions.key, sortState.sessions.dir);
    // Conversations, not sessions: one client session contributes a row per
    // agent it has in flight, and counting rows as sessions would report a
    // fleet carrying several times the clients it has.
    document.getElementById('sessionCount').textContent = rows.length + ' of ' + all.length + ' conversations';

    var table = document.getElementById('sessions');
    table.textContent = '';
    var hr = el('tr');
    SESSION_COLUMNS.forEach(function (c) { addSortableHeader(hr, 'sessions', c.label, c.key, !!c.num); });
    table.appendChild(hr);
    rows.forEach(function (r) {
      var tr = el('tr');
      tr.appendChild(el('td', r.active ? '' : 'dim', r.session));
      tr.appendChild(el('td', r.active ? '' : 'dim', r.conversation || '—'));
      tr.appendChild(el('td', '', r.client || '—'));
      tr.appendChild(el('td', '', r.project || '—'));
      tr.appendChild(el('td', '', r.accounts || '—'));
      ['requests', 'cacheRead', 'cacheCreation', 'input', 'output', 'context'].forEach(function (k) {
        tr.appendChild(el('td', 'num', fmtNum(r[k])));
      });
      tr.appendChild(el('td', 'num', r.lastSeen ? fmtAgo(r.lastSeen) : '—'));
      table.appendChild(tr);
    });
  }

  function fillFilter(select, values, value) {
    select.textContent = '';
    var all = el('option', '', 'All');
    all.value = '';
    select.appendChild(all);
    values.forEach(function (v) {
      var option = el('option', '', v);
      option.value = v;
      select.appendChild(option);
    });
    select.value = values.indexOf(value) === -1 ? '' : value;
  }

  // One table per configured usage dimension (proxy.usageDimensions).
  function renderDimensions(dimensions) {
    var wrap = document.getElementById('dimensionsWrap');
    wrap.textContent = '';
    Object.keys(dimensions || {}).forEach(function (name) {
      var entries = dimensions[name] || {};
      var rows = Object.keys(entries).map(function (key) {
        var e = entries[key] || {};
        var u = usageFor(e, usageView);
        return {
          name: key,
          requests: u.requests,
          inputTokens: u.inputTokens,
          outputTokens: u.outputTokens,
          lastUsed: e.lastUsed ? Date.parse(e.lastUsed) : 0,
        };
      });
      if (!rows.length) return;
      sortState[name] = sortState[name] || { key: 'inputTokens', dir: 'desc' };
      rows = sortRows(rows, sortState[name].key, sortState[name].dir);

      wrap.appendChild(el('h2', '', usageHeading(name.charAt(0).toUpperCase() + name.slice(1))));
      var card = el('div', 'card');
      card.style.padding = '4px 6px';
      var table = el('table');
      var hr = el('tr');
      [{ key: 'name', label: name.charAt(0).toUpperCase() + name.slice(1) },
        { key: 'requests', label: 'Req', num: true },
        { key: 'inputTokens', label: 'Input tok', num: true },
        { key: 'outputTokens', label: 'Output tok', num: true },
        { key: 'lastUsed', label: lastUsedLabel(), num: true }].forEach(function (c) {
        addSortableHeader(hr, name, c.label, c.key, !!c.num);
      });
      table.appendChild(hr);
      rows.forEach(function (r) {
        var tr = el('tr');
        tr.appendChild(el('td', '', r.name));
        tr.appendChild(el('td', 'num', fmtNum(r.requests)));
        tr.appendChild(el('td', 'num', fmtNum(r.inputTokens)));
        tr.appendChild(el('td', 'num', fmtNum(r.outputTokens)));
        tr.appendChild(el('td', 'num', r.lastUsed ? fmtAgo(r.lastUsed) : '—'));
        table.appendChild(tr);
      });
      card.appendChild(table);
      wrap.appendChild(card);
    });
  }

  // How sessions are spread, as the router resolved it, and drain mode's
  // queue when the server reports one.
  var MODE_TEXT = {
    off: 'off: one account at a time, until it reaches its switch threshold',
    even: 'even: new conversations go to the least-loaded account',
    adaptive: 'adaptive: new conversations go where the quota burns slowest',
    affinity: 'affinity: conversations stay on the account holding their cache',
    drain: 'drain: the account whose weekly quota resets soonest is used until it runs out',
    load: 'load: new conversations go to the account that served the fewest requests in the last ten minutes',
  };
  function renderRouting(s) {
    var card = document.getElementById('modeCard');
    card.textContent = '';
    var sess = s.sessions || {};
    var mode = sess.mode || (sess.distribute ? 'even' : 'off');
    var line = el('div', 'setting');
    var d = el('div');
    d.appendChild(el('b', '', 'Session distribution'));
    d.appendChild(el('span', 'tag', MODE_TEXT[mode] || mode));
    line.appendChild(d);
    line.appendChild(el('span', 'tag', 'Set with teamclaude distribute <mode>'));
    card.appendChild(line);
    var thr = el('div', 'setting');
    var t = el('div');
    t.appendChild(el('b', '', 'Switch threshold'));
    t.appendChild(el('span', 'tag', thresholdPercentText(s.switchThreshold) + '% of a quota window' + (s.expiryRouting && s.expiryRouting.enabled ? ' · expiry-pressure routing on' : '')));
    thr.appendChild(t);
    card.appendChild(thr);
    Object.keys(s.drainQueue || {}).forEach(function (provider) {
      var q = s.drainQueue[provider] || [];
      var row = el('div', 'setting');
      var c = el('div');
      c.appendChild(el('b', '', providerLabel(provider) + ' drain order'));
      c.appendChild(el('span', 'tag', q.length ? q.join(' → ') : 'no account can serve right now'));
      row.appendChild(c);
      card.appendChild(row);
    });
    renderRoutes(s);
  }

  // Where each metered family goes right now, and which accounts could take
  // it. The last row is the default: everything without its own route lands
  // on the current account.
  function renderRoutes(s) {
    var wrap = document.getElementById('routesWrap');
    var rows = routeRows(s);
    if (!rows.length) { wrap.style.display = 'none'; return; }
    wrap.style.display = '';
    var table = document.getElementById('routes');
    table.textContent = '';
    var hr = el('tr');
    ['Family', 'Goes to', 'Can serve it'].forEach(function (h) { hr.appendChild(el('th', '', h)); });
    table.appendChild(hr);
    rows.forEach(function (r) {
      var tr = el('tr');
      var fam = el('td', '', r.label + (r.match ? ' ' : ''));
      if (r.match) fam.appendChild(el('span', 'tag', r.match));
      if (r.provider) fam.appendChild(el('span', 'tag', ' ' + providerLabel(r.provider)));
      tr.appendChild(fam);
      var to = el('td', r.blocked ? 'badt' : '', r.blocked ? 'blocked' : (r.target || '—'));
      if (r.pinned) to.appendChild(el('span', 'pin', ' · pinned to ' + r.pinned));
      if (r.pinMismatch) to.appendChild(el('span', 'warnt', ' (not eligible)'));
      if (r.kind === 'default' && r.target !== r.current) {
        to.appendChild(el('span', 'warnt', r.currentUnavailable
          ? ' · current account ' + r.current + ' is blocked: ' + (UNAVAILABLE_TEXT[r.currentUnavailable] || r.currentUnavailable)
          : ' · outranks the current account ' + r.current));
      }
      tr.appendChild(to);
      var can = el('td', r.kind === 'default' ? 'dim' : '');
      if (r.kind === 'default') can.textContent = 'no route of its own';
      else if (r.blocked) can.textContent = '—';
      else if (!r.eligible.length && !r.ineligible.length) can.textContent = '—';
      else {
        can.appendChild(el('span', 'ok', r.eligible.length + ' of ' + (r.eligible.length + r.ineligible.length) + (r.ineligible.length ? ' ' : '')));
        if (r.ineligible.length) can.appendChild(el('span', 'no', r.ineligible.join(', ')));
      }
      tr.appendChild(can);
      table.appendChild(tr);
    });
  }

  // The banner over every page, only when something is wrong — a banner that
  // is always on is a banner nobody reads — and the same list on the Problems
  // page, where it is not repeated as a banner.
  function renderProblems(s) {
    var list = problems(s);
    var wrap = document.getElementById('problems');
    var page = document.getElementById('problemList');
    wrap.textContent = '';
    page.textContent = '';
    list.forEach(function (p) {
      wrap.appendChild(el('div', p.severity, p.text));
      page.appendChild(el('div', p.severity, p.text));
    });
    if (!list.length) page.appendChild(el('p', 'sub', 'Nothing needs attention.'));
    // Home says the same in its own alert and Problems card.
    wrap.style.display = list.length && currentPage !== 'problems' && currentPage !== 'overview' ? 'block' : 'none';
    setCount('problems', list.length, true);
  }

  function setCount(page, n, bad) {
    var c = tabCounts[page];
    if (!c) return;
    c.textContent = String(n);
    c.className = bad ? 'count bad' : 'count';
    c.style.display = n ? '' : 'none';
    badCounts[page] = bad ? n : 0;
    var total = 0;
    GROUPS.forEach(function (g) {
      var sum = g.pages.reduce(function (a, k) { return a + (badCounts[k] || 0); }, 0);
      var gc = navCounts[g.key];
      gc.textContent = String(sum);
      gc.style.display = sum ? '' : 'none';
      total += sum;
    });
    document.getElementById('menuDot').style.display = total ? '' : 'none';
  }

  function buildLogFilters() {
    var kind = document.getElementById('logKind');
    LOG_KINDS.forEach(function (k) {
      var option = el('option', '', k.label);
      option.value = k.key;
      kind.appendChild(option);
    });
    kind.addEventListener('change', function () { logFilters.kind = this.value; renderLogs(); });
    var provider = document.getElementById('logProvider');
    fillFilter(provider, [], '');
    [['anthropic', 'Claude'], ['codex', 'Codex'], ['grok', 'Grok']].forEach(function (p) {
      var option = el('option', '', p[1]);
      option.value = p[0];
      provider.appendChild(option);
    });
    provider.addEventListener('change', function () { logFilters.provider = this.value; renderLogs(); });
    document.getElementById('logAccount').addEventListener('change', function () { logFilters.account = this.value; renderLogs(); });
    document.getElementById('logSearch').addEventListener('input', function () { logFilters.query = this.value; renderLogs(); });
    LOG_TABS.forEach(function (t) {
      document.getElementById(t.id).addEventListener('click', function () { logFilters.errors = t.errors; renderLogs(); });
    });
    document.getElementById('logPause').addEventListener('click', function () { logFrozen = logFrozen ? null : logState; renderLogs(); });
  }

  function renderLogs() {
    var view = logFrozen || logState;
    LOG_TABS.forEach(function (t) {
      var b = document.getElementById(t.id);
      b.className = t.errors === logFilters.errors ? 'sel' : '';
      b.setAttribute('aria-pressed', String(t.errors === logFilters.errors));
    });
    var accSel = document.getElementById('logAccount');
    fillFilter(accSel, uniqSorted(view.events.map(function (e) { return e.account; })), logFilters.account);
    logFilters.account = accSel.value;
    var matched = filterLogEvents(view.events, logFilters).slice().reverse();
    var rows = matched.slice(0, LOG_ROWS_DRAWN_PER_RENDER);
    logShown = { drawn: rows.length, matched: matched.length };
    var list = document.getElementById('logs');
    list.textContent = '';
    if (!rows.length) list.appendChild(el('div', 'lgempty', view.events.length ? 'No events match these filters.'
      : logError ? 'Could not read events. Check the proxy connection.' : logsRead ? 'No events yet.' : 'Loading events…'));
    rows.forEach(function (e) {
      var r = logRow(e);
      var row = el('div', ['lgrow', r.tint ? 't-' + r.tint : '', r.failed ? 'lgfail' : ''].filter(Boolean).join(' '));
      row.setAttribute('role', 'listitem');
      row.appendChild(el('span', 'lgwhen', r.when));
      row.appendChild(el('span', r.failed ? 'lgtag bad' : 'lgtag', r.kind));
      var who = el('span', 'lgwho', r.account || r.provider || '—');
      who.title = displayText(r.account || r.provider);
      row.appendChild(who);
      var rest = el('span', 'lgrest');
      var fields = [
        { cls: 'lgprov', text: r.account ? r.provider : '', hoverLabel: 'Provider' },
        { cls: 'lgchip ' + (r.status ? r.status.tone : ''), text: r.status ? r.status.text : '', hoverLabel: 'Status' },
        { cls: '', text: r.ms, hoverLabel: 'Latency' },
        { cls: '', text: r.model, hoverLabel: 'Model' },
        { cls: '', text: r.client, hoverLabel: 'Client' },
        { cls: '', text: r.tokens ? r.tokens + ' tok' : '', hoverLabel: 'Tokens in / out' },
        { cls: 'lgmsg', text: r.message, hoverLabel: '' },
        { cls: 'lgreason', text: r.reason, hoverLabel: '' },
        { cls: 'lgprompt', text: r.prompt ? '“' + r.prompt + '”' : '', hoverLabel: '' },
      ];
      fields.forEach(function (f) {
        if (!f.text) return;
        var span = el('span', f.cls, f.text);
        if (f.hoverLabel) span.title = f.hoverLabel;
        rest.appendChild(span);
      });
      row.appendChild(rest);
      list.appendChild(row);
    });
    renderLogFoot();
  }

  function renderLogFoot() {
    var top = logFrozen && logFrozen.events.length ? logFrozen.events[logFrozen.events.length - 1].id : 0;
    var waiting = logFrozen ? logState.events.filter(function (e) { return logState.generation !== logFrozen.generation || e.id > top; }).length : 0;
    var reading = logReading({
      paused: !!logFrozen, waiting: waiting, error: logError,
      readAt: logReadAt ? new Date(logReadAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' }) : '',
    });
    var live = document.getElementById('logLive');
    live.className = reading.tone;
    live.textContent = reading.text;
    document.getElementById('logCount').textContent = logCountText(logState.events.length, logShown.drawn, logShown.matched);
    var pause = LOG_PAUSE[logFrozen ? 'paused' : 'live'];
    var btn = document.getElementById('logPause');
    btn.title = pause.label;
    btn.setAttribute('aria-label', pause.label);
    btn.className = logFrozen ? 'lgicon on' : 'lgicon';
    document.getElementById('logPauseIcon').setAttribute('d', pause.icon);
  }

  function pollLogs() {
    // The status poll asks for the logs again once the check is through.
    if (logsInFlight || (peer && !peerChecked)) return;
    logsInFlight = true;
    var askedOn = currentPage;
    var held = logState.events;
    var after = held.length ? held[held.length - 1].id : 0;
    var again = false;
    fetch(at('/teamclaude/logs?after=' + after), { headers: { 'x-api-key': localStorage.getItem(KEY) || '' } })
      .then(function (res) {
        if (res.status === 403 && drawsRequestStrips(askedOn)) { logsRefused = true; return null; }
        if (res.status === 401 || res.status === 403) { localStorage.removeItem(KEY); showKeybox(); return null; }
        if (!res.ok) throw new Error('status ' + res.status);
        return res.json();
      })
      .then(function (page) {
        if (page) {
          logState = mergeLogEvents(logState, page, LOG_CAP);
          again = logState.refetch;
          logError = null;
          logReadAt = Date.now();
          logsRead = true;
          logsRefused = false;
        }
        renderLogEvents();
      })
      .catch(function (e) { logError = e.message; renderLogEvents(); })
      // A restarted server's log is read again from its start, now rather
      // than at the next poll.
      .finally(function () { logsInFlight = false; if (again) pollLogs(); });
  }

  // The pages that draw from the event log without being the Logs page:
  // Accounts for its request strips, Home for its recent events. A 403 there
  // leaves them without it rather than asking for another key.
  function drawsRequestStrips(key) {
    return key === 'accounts' || key === 'overview' || key === 'routing';
  }

  function renderLogEvents() {
    if (currentPage === 'routing') renderRotations();
    if (currentPage === 'logs') { if (logFrozen) renderLogFoot(); else renderLogs(); }
    else if (currentPage === 'accounts' && lastStatus) renderAccountsPage(lastStatus);
    else if (currentPage === 'overview') renderHomeEvents();
  }

  function stripEl(st) {
    var strip = el('div', 'ovstrip');
    var filled = st.slots.filter(function (x) { return x; });
    var bad = filled.filter(function (x) { return x === 'failed'; }).length;
    strip.title = 'Last ' + st.slots.length + ' requests, oldest first';
    strip.setAttribute('role', 'img');
    strip.setAttribute('aria-label', filled.length ? 'Last ' + filled.length + ' requests: ' + (filled.length - bad) + ' succeeded, ' + bad + ' failed' : 'No requests in the log');
    st.slots.forEach(function (x) { strip.appendChild(el('i', x === 'ok' ? 'ok' : x === 'failed' ? 'bad' : '')); });
    return strip;
  }

  function stripPct(st) {
    var pct = el('span', 'ovpct', st.rate == null ? '—' : (st.rate * 100).toFixed(1) + '%');
    pct.title = st.rate == null ? 'No requests in the log' : 'Succeeded, of ' + st.count + ' requests in the log';
    return pct;
  }

  function ovClock(ms) {
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function ovTile(name, value, unit, note, tone, fill) {
    var c = el('div', 'ovcard ovtile');
    c.appendChild(el('div', 'ovtick ' + (tone || '')));
    c.appendChild(el('div', 'nm', name));
    var v = el('div', 'v', value);
    if (unit) v.appendChild(el('small', '', unit));
    c.appendChild(v);
    if (fill != null) c.appendChild(ovMeterBar(fill, tone));
    c.appendChild(el('div', 'nt', note));
    return c;
  }

  function ovMeterBar(fill, tone) {
    var bar = el('div', 'ovmeter');
    var i = el('i', tone === 'warn' || tone === 'bad' ? tone : '');
    i.style.width = Math.round(fill * 1000) / 10 + '%';
    bar.appendChild(i);
    return bar;
  }

  // ---- Home ----------------------------------------------------------------
  // The page the dashboard opens on: the headline, the one alert, four answer
  // cards, the week ahead, the requests chart and the newest events. It reads
  // status, the event log and the 7-day usage history, all from this proxy.
  // OpenRouter figures appear only once the OpenRouter tab has read them.
  var hmReachable = true;
  var hmAlertNow = null;
  var hmIns = { data: null, at: 0, inFlight: false };
  var HOME_INSIGHTS_MS = 60 * 1000;

  // Use the same status snapshot as the per-account rows below.
  function renderSubscriptions(s, now) {
    ['anthropic', 'codex'].forEach(function (provider) {
      var data = subscriptionStatus(s.accounts || [], provider, now);
      var box = byId('plan-' + provider);
      box.textContent = '';
      var head = el('div', 'planHead');
      head.appendChild(el('h2', '', providerLabel(provider)));
      head.appendChild(el('span', '', data.enabled ? data.ready + ' of ' + data.enabled + ' ready' : ''));
      box.appendChild(head);
      if (!data.enabled) {
        box.appendChild(el('p', 'planNote', data.total ? 'All sign-ins disabled. Manage sign-ins.' : 'No subscription here yet. Add a sign-in.'));
        return;
      }
      data.windows.forEach(function (w) {
        var line = el('div', 'planLine');
        line.appendChild(el('span', '', w.label));
        var known = w.peak != null;
        var bar = known ? track(w.peak, w.peak >= 1 ? 'spent' : w.peak >= warningPercent / 100 ? 'hot' : '') : el('div');
        bar.setAttribute('aria-hidden', 'true');
        line.appendChild(bar);
        line.appendChild(el('b', '', known ? pctText(w.peak) : w.expected ? 'Unread' : 'No limit'));
        line.appendChild(el('small', '', w.expected ? w.read + '/' + w.expected + ' read' : ''));
        box.appendChild(line);
      });
      var info = data.plans.join(' · ');
      if (provider === 'codex') {
        var c = data.credits;
        var resets = c ? c.left + ' reset credit' + (c.left === 1 ? '' : 's') + (c.accounts < data.enabled ? ' (partial)' : '') : 'Reset credits unknown';
        info = [info, resets].filter(Boolean).join(' · ');
      }
      if (info) box.appendChild(el('p', 'planNote', info));
    });
  }

  function renderAgentAccess(s) {
    var mode = s.dashboardSettings && s.dashboardSettings.mcp;
    byId('agentMode').textContent = mode === 'read' ? 'Read only' : mode === 'full' ? 'Full control' : mode === 'off' ? 'Off' : 'Mode unavailable';
    var sessions = s.sessions || {};
    byId('agentActivity').textContent = sessions.active == null ? 'Conversation count unavailable'
      : sessions.active + ' active conversations' + (sessions.items ? ' · Details available' : ' · Counts only');
    byId('agentPacing').textContent = s.pacing == null ? 'Pacing unknown' : s.pacing ? 'Pacing on' : 'Pacing off';
  }

  // The same number identifies a row and its marks, even in monochrome.
  function providerInk(a) {
    var host = a.backend;
    if (!host) return providerTone(accountGroup(a));
    return ({ DeepSeek: 'deepseek', 'z.ai': 'zai', GLM: 'zai', NanoGPT: 'nano', OpenRouter: 'router', Kimi: 'kimi', Moonshot: 'moon' })[groupLabel(accountGroup(a))] || 'backend';
  }

  function calendarTime(at) {
    return new Date(at).toLocaleString([], { weekday:'short', month:'short', day:'numeric', hour:'2-digit', minute:'2-digit' });
  }

  function drawHorizons(rows, now) {
    var box = byId('horizons');
    box.textContent = '';
    box.setAttribute('aria-hidden', 'true');
    [24, 168].forEach(function (hours) {
      var lane = el('div', 'lane');
      lane.appendChild(el('b', '', hours === 24 ? '24 hours' : '7 days'));
      var rail = el('div', 'rail');
      lane.appendChild(rail);
      box.appendChild(lane);
      var marks = [];
      rows.forEach(function (row, i) {
        row.events.forEach(function (event) {
          var position = (event.at - now) / (hours * 3600000);
          if (position <= 1) marks.push({ row:row, index:i, position:position, event:event });
        });
      });
      // Keep simultaneous resets at their true position and stack collisions.
      var ends = [];
      var gap = 28 / (Number(rail.clientWidth) || 740);
      marks.sort(function (a, b) { return a.position - b.position; }).forEach(function (m) {
        var level = 0;
        while (ends[level] > m.position) level++;
        ends[level] = m.position + gap;
        var pin = el('span', 'pin ' + providerInk(m.row.account), String(m.index + 1));
        pin.style.left = (100 * m.position) + '%';
        pin.style.bottom = (level * 25) + 'px';
        pin.title = displayText(m.row.account.name + ' · ' + m.event.label + ' · ' + calendarTime(m.event.at));
        rail.appendChild(pin);
      });
      rail.style.height = Math.max(1, ends.length) * 25 + 'px';
      if (!marks.length) rail.appendChild(el('span', 'noMarks', 'No resets scheduled'));
      var ticks = el('div', 'ticks');
      (hours === 24 ? ['Now', '6h', '12h', '18h', '24h'] : ['Now', '1d', '2d', '3d', '4d', '5d', '6d', '7d']).forEach(function (label) {
        ticks.appendChild(el('span', '', label));
      });
      lane.appendChild(ticks);
    });
  }

  function usageRing(fraction) {
    var ring = el('div', 'ring', pctText(fraction));
    ring.setAttribute('aria-hidden', 'true');
    var svg = svgEl('svg', { viewBox:'0 0 48 48' }, ring);
    svgEl('circle', { cx:24, cy:24, r:20, fill:'none', stroke:'var(--track)', 'stroke-width':5 }, svg);
    svgEl('circle', { cx:24, cy:24, r:20, fill:'none', stroke:'var(--ink)', 'stroke-width':5,
      pathLength:100, 'stroke-dasharray': (fraction * 100) + ' 100', transform:'rotate(-90 24 24)' }, svg);
    return ring;
  }

  function calendarMeter(m, now) {
    var box = el('div', 'slot');
    var at = parseTs(m.resetAt);
    box.appendChild(el('span', '', m.label + (m.used == null ? ' · Unread' : ' · ' + pctText(m.used) + ' used')));
    if (m.used != null) box.appendChild(track(m.used, ''));
    var timing = at > now ? fmtUntil((at - now) / 1000) + ' · ' + fmtClock(at)
      : at <= now ? 'Reset passed · awaiting reading' : 'No reset time reported';
    var stamp = el('small', '', timing);
    if (at > now) stamp.title = calendarTime(at);
    box.appendChild(stamp);
    return box;
  }

  // Keep the preceding schedule for half an hour after a reset. The proxy
  // clears expired windows before it sends the next snapshot.
  var lastWindows = new Map();
  function renderCalendar(s, now) {
    var rows = resetCalendar(s.accounts || [], now, warningPercent / 100);
    drawHorizons(rows, now);
    var box = byId('schedule');
    box.textContent = '';
    if (!rows.length) box.appendChild(el('p', 'guide', 'No accounts yet. Add a sign-in under Accounts to see reset times.'));
    var history = hmIns.data;
    var from = history ? recordedFrom(history) : 0;
    var windows = new Map();
    rows.forEach(function (r, i) {
      var a = r.account;
      var key = accountGroup(a) + '/' + a.name;
      var prior = lastWindows.get(key);
      if (prior) prior.forEach(function (at) {
        if (at <= now && now - at < 1800000) r.recent = Math.max(r.recent, at);
      });
      windows.set(key, r.events.map(function (e) { return e.at; }).concat(r.recent));
      var row = el('div', 'resetAccount ' + providerInk(a));
      box.appendChild(row);
      var who = el('div', 'resetWho');
      who.appendChild(el('span', 'ordinal', String(i + 1)));
      var identity = el('div');
      identity.appendChild(el('b', '', a.name));
      identity.appendChild(el('small', '', (a.provider === 'codex' && !a.backend && a.type !== 'apikey' ? 'ChatGPT / Codex' : groupLabel(accountGroup(a))) + (a.type === 'apikey' ? ' · API key' : a.plan ? ' · ' + a.plan : '')));
      if (a.provider === 'codex' && a.type !== 'apikey' && !a.backend) {
        var n = codexResetsLeft(a, now);
        identity.appendChild(el('small', '', n == null ? 'Credits unknown' : n + ' reset credit' + (n === 1 ? '' : 's')));
      }
      who.appendChild(identity);
      row.appendChild(who);
      var next = el('div', 'resetWhen');
      var event = r.events[0];
      next.appendChild(el('b', '', event ? 'Resets in ' + fmtUntil((r.next - now) / 1000) : 'No reset time reported'));
      if (event) next.appendChild(el('small', '', event.label + ' · ' + fmtClock(r.next)));
      var soon = r.next - now <= 3600000;
      var state = r.peak == null ? '' : r.peak === 1 ? 'Exhausted' : r.peak >= warningPercent / 100 ? 'Low quota' : 'Within quota';
      var tone = r.peak === 1 ? 'empty' : r.peak >= warningPercent / 100 ? 'low' : soon ? 'soon' : 'fine';
      if (soon && (r.lowSoon || r.peak == null || r.peak < warningPercent / 100)) state = [state, 'Reset soon'].filter(Boolean).join(' · ');
      var flags = [a.disabled && 'Disabled', state, r.recent && 'Reset time passed at ' + fmtClock(r.recent), r.unused && 'No recorded use'].filter(Boolean);
      if (flags.length) next.appendChild(el('span', 'flag ' + tone, flags.join(' · ')));
      row.appendChild(next);
      var meters = el('div', 'slots');
      row.appendChild(meters);
      if (r.peak != null) {
        var gauge = usageRing(r.peak);
        gauge.title = 'Highest use across current limits';
        meters.appendChild(gauge);
      }
      var bars = el('div', 'windowBars');
      r.meters.forEach(function (m) { bars.appendChild(calendarMeter(m, now)); });
      if (r.balance || !r.meters.length) bars.appendChild(el('span', '', r.balance || 'No quota reading'));
      meters.appendChild(bars);
      var trend = el('div', 'weekTrend');
      row.appendChild(trend);
      var series = history && (history.accounts || []).find(function (x) { return !x.imported && x.account === a.name && x.provider === accountGroup(a); });
      if (series && series.tokens > 0 && series.values) {
        kpiSpark(trend, history, series.values, 'var(--ink)', from);
        trend.appendChild(el('small', '', fmtTokens(series.tokens) + ' tokens · 7d'));
        trend.title = series.values.slice(from).map(function (v, j) { return history.buckets[from+j] + ' · ' + fmtTokens(v); }).join(' / ');
      } else trend.appendChild(el('small', '', history ? 'No usage in 7d' : hmIns.failed ? 'History unavailable' : 'Loading usage…'));
    });
    lastWindows = windows;
    var cost = byId('costWeek');
    cost.textContent = '';
    var values = history && insightsTotals(history, 'cost');
    if (values && history.cost.total > 0) {
      var label = el('div');
      label.appendChild(el('b', '', fmtUsd(history.cost.total) + ' estimated API cost'));
      label.appendChild(el('small', '', 'Last 7 days · Today so far' + (history.cost.unpricedTokens ? ' · Some tokens unpriced' : '')));
      cost.appendChild(label);
      var plot = el('div', 'costPlot');
      cost.appendChild(plot);
      kpiSpark(plot, history, values, 'var(--backend)', from);
      var dates = el('div', 'costLabels');
      values.forEach(function (v, i) {
        dates.appendChild(el('small', '', insightsBucketLabel(history.buckets[i], history.unit, false) + ' · ' + (i < from ? 'Unread' : fmtUsd(v))));
      });
      plot.appendChild(dates);
    }
    return rows[0] && rows[0].events[0] ? rows[0] : null;
  }

  function drawHours(body, d, from) {
    if (!Array.isArray(d.requests) || !d.requests.length) return;
    var peak = Math.max.apply(null, d.requests);
    var card = el('section', 'plans');
    var head = el('div', 'deskhead');
    head.appendChild(el('h2', '', 'Requests by hour'));
    head.appendChild(el('span', 'hint', 'Local time · Last hour in progress'));
    card.appendChild(head);
    var hours = el('div', 'hourMap');
    d.requests.forEach(function (n, i) {
      var cell = el('div', 'hourCell');
      var known = i >= from;
      if (known && peak) cell.style.background = 'color-mix(in srgb, var(--accent) ' + Math.round(35 * n / peak) + '%, var(--panel2))';
      cell.appendChild(el('small', '', insightsBucketLabel(d.buckets[i], 'hour', false).replace(/:00$/, 'h')));
      cell.appendChild(el('b', '', known ? String(n) : 'N/A'));
      cell.title = calendarTime(d.buckets[i]) + ' · ' + (known ? n + ' requests' : 'Before recording');
      hours.appendChild(cell);
    });
    card.appendChild(hours);
    body.appendChild(card);
  }

  function renderHome(s, plan) {
    var now = Date.now();
    if (!plan) plan = resetPlan(s, now, warningPercent / 100);
    var earliest = renderCalendar(s, now);
    renderSubscriptions(s, now);
    renderReturns(plan);
    var groups = homeGroups(s, now);
    var buckets = s.traffic && Array.isArray(s.traffic.buckets) ? s.traffic.buckets : null;
    var bucketMs = (s.traffic && s.traffic.bucketMs) || 10 * 60 * 1000;
    var sc = trafficScale(buckets);
    var span = homeSpan(buckets ? buckets.length * bucketMs : 0);
    var headline = homeHeadline(s, groups, sc.rate, now);
    byId('hmHeadline').textContent = earliest ? 'Next reset in ' + fmtUntil((earliest.next - now) / 1000) + ' · ' + displayText(earliest.account.name)
      : plan.near ? 'Quota overview' : displayText(headline);
    renderHomeMeta();
    renderHomeAlert(homeAlert(s, callerCan(s.caller, '/teamclaude/login/start')));
    renderHomeAnswers(s, groups, sc, span, now);
    renderHomeWeek(s, groups, now);
    renderHomeChart(buckets, sc, bucketMs, span);
    renderHomeEvents();
  }

  // "3 h 20 m", the traffic window as the cards and the chart title say it.
  function homeSpan(ms) {
    var m = Math.round(ms / 60000);
    var h = Math.floor(m / 60);
    return (h ? h + ' h' : '') + (h && m % 60 ? ' ' : '') + (m % 60 || !h ? (m % 60) + ' m' : '');
  }

  function renderHomeMeta() {
    document.getElementById('hmLive').className = hmReachable ? 'hmlive' : 'hmlive off';
    var n = lastStatus ? (lastStatus.accounts || []).length : 0;
    document.getElementById('hmMeta').textContent = hmReachable
      ? 'Live · updated ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) + ' · ' + n + (n === 1 ? ' account' : ' accounts')
      : 'Not reachable';
  }

  function renderHomeAlert(alert) {
    hmAlertNow = alert;
    var box = document.getElementById('hmAlert');
    box.style.display = alert ? '' : 'none';
    if (!alert) return;
    document.getElementById('hmAlertTitle').textContent = displayText(alert.title);
    document.getElementById('hmAlertText').textContent = displayText(alert.text);
    var btn = document.getElementById('hmAlertBtn');
    btn.textContent = alert.signIn ? alert.action : alert.href === '#accounts' ? 'Open Accounts' : alert.action;
  }

  function hmMore(text) {
    var a = el('span', 'hmmore', text);
    svgEl('path', { d: 'M9 6l6 6-6 6' }, svgEl('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, a));
    return a;
  }

  // Each card is a link to the page that says more.
  function hmAnswer(title, href) {
    var a = el('a', 'hmanswer');
    a.href = href;
    a.appendChild(el('h2', '', title));
    return a;
  }

  function hmKv(rows, total) {
    var kv = el('div', 'hmkv');
    rows.forEach(function (r) {
      kv.appendChild(el('span', r.cls || '', r.label));
      kv.appendChild(el('b', r.cls || '', r.value));
    });
    if (total) {
      kv.appendChild(el('span', 'tot', total[0]));
      kv.appendChild(el('b', 'tot', total[1]));
    }
    return kv;
  }

  function renderHomeAnswers(s, groups, sc, span, now) {
    var box = document.getElementById('hmAnswers');
    box.textContent = '';
    var run = homeRunout(s, groups, now);
    var c1 = hmAnswer('Will I run out?', '#quota');
    c1.appendChild(el('p', 'hmvlabel', run.label));
    c1.appendChild(el('p', 'hmverdict ' + run.tone, run.verdict));
    if (run.why) c1.appendChild(el('p', 'hmwhy', run.why));
    var seats = el('div', 'hmkv hmlong');
    run.rows.forEach(function (r) {
      var who = el('span', 'hmwho');
      who.appendChild(el('i', 'hmchip ' + r.tone));
      who.appendChild(el('span', '', r.text));
      seats.appendChild(who);
      var row = el('span', 'hmseats');
      row.setAttribute('aria-hidden', 'true');
      r.seats.forEach(function (st) { row.appendChild(el('i', st === 'serving' ? 'on ' + r.tone : st === 'off' ? 'off' : '')); });
      seats.appendChild(row);
    });
    c1.appendChild(seats);
    c1.appendChild(hmMore('Accounts and limits'));
    box.appendChild(c1);

    var broke = homeBroken(s, sc, span);
    var c2 = hmAnswer('Is anything broken?', broke.link.href);
    c2.appendChild(el('p', 'hmverdict ' + broke.tone, broke.verdict));
    var why = el('p', 'hmwhy', broke.why);
    why.appendChild(el('span', 'hmlong', ' ' + broke.more));
    c2.appendChild(why);
    c2.appendChild(hmKv(broke.rows.map(function (r) { return { label: r[0], value: r[1] }; })));
    c2.appendChild(hmMore(broke.link.text));
    box.appendChild(c2);

    var use = homeUsage(s);
    var c3 = hmAnswer("What's using it?", '#clients');
    c3.appendChild(el('p', 'hmverdict', use.verdict));
    c3.appendChild(el('p', 'hmwhy', use.why));
    c3.appendChild(hmKv(use.rows.map(function (r) { return { label: r[0], value: r[1] }; }), use.total));
    c3.appendChild(hmMore('Sessions and clients'));
    box.appendChild(c3);

    var cost = homeCost(s, orState.data, hmIns.data, now);
    var c4 = hmAnswer("What's it costing?", '#spend');
    if (cost.label) c4.appendChild(el('p', 'hmvlabel', cost.label));
    c4.appendChild(el('p', 'hmverdict', cost.verdict));
    if (cost.why) c4.appendChild(el('p', 'hmwhy', cost.why));
    c4.appendChild(hmKv(cost.rows.map(function (r) { return { label: r.label, value: r.value, cls: r.est ? 'est' : '' }; })));
    c4.appendChild(hmMore('Spend'));
    box.appendChild(c4);
  }

  // The week ahead: eight local days from today's midnight, or on phones and
  // tablets the next 24 hours. Each row is runs of one state between its
  // span changes; a reset sits at its exact time.
  var HM_WORDS = { past: 'past', serve: 'has room', nofc: 'not forecast', rest: 'out until reset', off: 'needs you: signed out', gap: 'Claude out of room, forecast' };
  var HM_LEGEND = [
    { cls: 'sw nowdotsw', text: 'Has room now' },
    { cls: 'sw serve', text: 'Claude has room, forecast' },
    { cls: 'sw gapsw', text: 'Claude out of room, forecast', d8: true },
    { cls: 'sw dots', text: 'Not forecast' },
    { cls: 'sw s-rest', text: 'Out until reset' },
    { cls: 'sw s-off', text: 'Needs you' },
    { cls: 'sw resetsw', text: 'Limit resets' },
  ];

  function hmStateAt(row, t, now) {
    if (t < now) return 'past';
    var st = 'nofc';
    row.spans.forEach(function (x) { if (t >= x[0]) st = x[1]; });
    return st;
  }

  function hmRuns(row, from, to, now) {
    var cuts = [from, to];
    if (now > from && now < to) cuts.push(now);
    row.spans.forEach(function (x) { if (x[0] > from && x[0] < to) cuts.push(x[0]); });
    cuts.sort(function (a, b) { return a - b; });
    var out = [];
    for (var i = 0; i + 1 < cuts.length; i++) {
      var len = cuts[i + 1] - cuts[i];
      if (len <= 0) continue;
      var st = hmStateAt(row, (cuts[i] + cuts[i + 1]) / 2, now);
      var last = out[out.length - 1];
      if (last && last.st === st) last.len += len; else out.push({ st: st, from: cuts[i], len: len });
    }
    out.forEach(function (r) {
      r.endReset = r.st !== 'nofc' && row.resets.some(function (t) { return Math.abs(t - (r.from + r.len)) < 60000; });
    });
    return out;
  }

  function hmBlock(row, tone, from, to, now, roomy) {
    var d = el('div', 'hmday');
    hmRuns(row, from, to, now).forEach(function (r) {
      var seg = el('i', 'hmseg s-' + r.st + ' ' + tone + (r.endReset && (roomy || r.from + r.len - now >= 3 * 3600000) ? ' endreset' : ''));
      seg.style.flex = r.st === 'past' ? '0 0 calc(' + (r.len / (to - from) * 100) + '% - 2px)' : r.len + ' 1 0';
      seg.title = homeWhen(r.from, now) + '–' + homeWhen(r.from + r.len, now) + ': ' + HM_WORDS[r.st];
      d.appendChild(seg);
    });
    return d;
  }

  // A marker at an exact time on a track of cols columns, gap px apart.
  function hmMarker(track, kind, t, start, cols, spanMs, gap, tone) {
    var rel = (t - start) / spanMs;
    if (rel < 0 || rel > 1) return;
    var gaps = Math.min(cols - 1, Math.floor(rel * cols));
    var m = el('i', 'hmmark ' + kind + (tone ? ' ' + tone : ''));
    m.style.left = 'calc((100% - ' + ((cols - 1) * gap) + 'px) * ' + rel + ' + ' + (gap * gaps) + 'px)';
    m.setAttribute('aria-hidden', 'true');
    track.appendChild(m);
  }

  function hmTracks(row, tone, start, now) {
    var DAY = 86400000;
    var box = el('div');
    box.setAttribute('role', 'cell');
    box.setAttribute('aria-label', displayText(row.name + ': ' + row.note));
    var tied = hmRuns(row, start, start + 8 * DAY, now).filter(function (r) { return r.endReset; }).map(function (r) { return r.from + r.len; });
    var loose = row.resets.filter(function (t) { return !tied.some(function (x) { return Math.abs(x - t) < 60000; }); });
    var t8 = el('div', 'hmtrack d8');
    for (var d = 0; d < 8; d++) t8.appendChild(hmBlock(row, tone, start + d * DAY, start + (d + 1) * DAY, now, false));
    // Within 3 hours of now a diamond would sit on the now mark; the note gives the time.
    loose.filter(function (t) { return t - now >= 3 * 3600000; }).forEach(function (t) { hmMarker(t8, 'reset', t, start, 8, 8 * DAY, 6); });
    hmMarker(t8, 'now', now, start, 8, 8 * DAY, 6);
    if (row.nowDot) hmMarker(t8, 'nowdot', now, start, 8, 8 * DAY, 6, tone);
    box.appendChild(t8);
    var t24 = el('div', 'hmtrack h24');
    t24.appendChild(hmBlock(row, tone, now, now + DAY, now, true));
    loose.forEach(function (t) { hmMarker(t24, 'reset', t, now, 1, DAY, 0); });
    if (row.nowDot) hmMarker(t24, 'nowdot', now, now, 1, DAY, 0, tone);
    box.appendChild(t24);
    if (row.later) box.appendChild(el('span', 'hmlater' + (row.pool && row.tone ? ' ' + row.tone : ''), row.later));
    return box;
  }

  function hmRow(row, tone) {
    var r = el('div', 'hmsrow' + (row.pool ? ' pool' : ''));
    r.setAttribute('role', 'row');
    var acct = el('div', 'hmacct');
    acct.setAttribute('role', 'rowheader');
    var line = el('div', 'hmacctline');
    var name = el('b', '', row.name);
    name.title = displayText(row.name);
    line.appendChild(name);
    line.appendChild(el('span', 'hmmnote ' + (row.pool ? '' : row.tone), row.short));
    acct.appendChild(line);
    if (row.plan) acct.appendChild(el('span', '', row.plan));
    r.appendChild(acct);
    return r;
  }

  function renderHomeWeek(s, groups, now) {
    var DAY = 86400000;
    var midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    var start = midnight.getTime();
    var legend = document.getElementById('hmLegend');
    legend.textContent = '';
    HM_LEGEND.concat([{ cls: 'sw nowsw', text: 'Now, ' + homeWhen(now, now - DAY), d8: true }]).forEach(function (k) {
      var item = el('span', k.d8 ? 'hmd8' : '');
      item.appendChild(el('i', k.cls));
      item.appendChild(el('span', '', k.text));
      legend.appendChild(item);
    });
    var box = document.getElementById('hmWeek');
    box.textContent = '';
    if (!groups.length) { box.appendChild(el('p', 'hmempty', 'No enabled accounts.')); return; }
    var top = el('div', 'hmsrow top');
    top.appendChild(el('div', 'hmspacer'));
    var head = el('div');
    var dh = el('div', 'hmtrack head d8');
    for (var d = 0; d < 8; d++) {
      var day = new Date(start + d * DAY + 12 * 3600000);
      var lab = el('div', 'hmdlabel');
      lab.appendChild(el('b', '', ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][day.getDay()]));
      lab.appendChild(el('span', '', ' ' + day.getDate()));
      dh.appendChild(lab);
    }
    hmMarker(dh, 'now', now, start, 8, 8 * DAY, 6);
    head.appendChild(dh);
    var hl = el('div', 'hmhlabels');
    // The day is named once, on the first label past midnight.
    var lastDay = new Date(now).getDate();
    hl.appendChild(el('span', '', 'Now'));
    [6, 12, 18, 24].forEach(function (h) {
      var t = now + h * 3600000;
      var d = new Date(t).getDate();
      hl.appendChild(el('span', '', d !== lastDay ? homeWhen(t, now) : homeClock(t)));
      lastDay = d;
    });
    head.appendChild(hl);
    top.appendChild(head);
    top.appendChild(el('div', 'hmnote'));
    box.appendChild(top);
    groups.forEach(function (g) {
      var gh = el('div', 'hmghead');
      gh.appendChild(el('i', 'hmchip ' + g.tone));
      gh.appendChild(el('span', '', g.label + ' '));
      gh.appendChild(el('span', 'n', g.accounts.length + (g.accounts.length === 1 ? ' account' : ' accounts')));
      box.appendChild(gh);
      var rows = g.accounts.map(function (x) { return homeAccountRow(x, now); });
      if (g.key === 'anthropic') rows.unshift(homePoolRow(s, now));
      rows.forEach(function (row) {
        var r = hmRow(row, g.tone);
        r.appendChild(hmTracks(row, g.tone, start, now));
        r.appendChild(el('div', 'hmnote ' + row.tone, row.note));
        box.appendChild(r);
      });
    });
  }

  // Requests per ten minutes, succeeded under failed, as in the approved mockup.
  function renderHomeChart(buckets, sc, bucketMs, span) {
    document.getElementById('hmReqTitle').textContent = 'Requests, last ' + span;
    var keys = document.getElementById('hmReqKeys');
    keys.textContent = '';
    var box = document.getElementById('hmChart');
    box.textContent = '';
    if (!buckets || sc.empty) {
      document.getElementById('hmReqSub').textContent = '';
      box.appendChild(el('p', 'hmempty', buckets ? 'No requests in the last ' + span + '.' : 'This instance runs a version that does not count its requests over time.'));
      return;
    }
    [['ok', 'Succeeded', sc.ok], ['bad', 'Failed', sc.failed]].forEach(function (k) {
      var item = el('span');
      item.appendChild(el('i', 'sw ' + k[0]));
      item.appendChild(el('span', '', k[1] + ' '));
      item.appendChild(el('b', '', k[2].toLocaleString('en-US')));
      keys.appendChild(item);
    });
    var minutes = Math.round(bucketMs / 60000);
    document.getElementById('hmReqSub').textContent = (minutes === 10 ? 'Ten' : minutes) + ' minutes per bar. Busiest at ' + homeClock(sc.bars[sc.peak].at) + '.';
    var chart = el('div', 'hmchart');
    var yaxis = el('div', 'hmyaxis');
    sc.ticks.slice().reverse().forEach(function (v) { yaxis.appendChild(el('span', '', String(v))); });
    chart.appendChild(yaxis);
    var plot = el('div', 'hmplot');
    var grid = el('div', 'hmgrid');
    sc.ticks.forEach(function () { grid.appendChild(el('i')); });
    plot.appendChild(grid);
    var bars = el('div', 'hmbars');
    bars.style.gridTemplateColumns = 'repeat(' + sc.bars.length + ', 1fr)';
    bars.setAttribute('role', 'img');
    bars.setAttribute('aria-label', 'Requests per ' + minutes + ' minutes since ' + homeClock(sc.bars[0].at) + ': ' + sc.ok + ' succeeded, ' + sc.failed + ' failed. Busiest slot ' + homeClock(sc.bars[sc.peak].at) + ' with ' + sc.bars[sc.peak].total + '.');
    sc.bars.forEach(function (b) {
      var col = el('div', 'hmbar');
      col.title = homeClock(b.at) + '–' + homeClock(b.at + bucketMs) + ': ' + b.ok + ' succeeded, ' + b.failed + ' failed';
      if (b.ok) { var ok = el('i'); ok.style.height = (b.ok / sc.top * 100) + '%'; col.appendChild(ok); }
      if (b.failed) { var f = el('i', 'f'); f.style.height = 'max(3px, ' + (b.failed / sc.top * 100) + '%)'; col.appendChild(f); }
      bars.appendChild(col);
    });
    plot.appendChild(bars);
    var x = el('div', 'hmxaxis');
    x.appendChild(el('span', '', homeClock(sc.bars[0].at)));
    x.appendChild(el('span', '', homeClock(sc.bars[Math.floor((sc.bars.length - 1) / 2)].at)));
    x.appendChild(el('span', '', 'Now'));
    plot.appendChild(x);
    chart.appendChild(plot);
    box.appendChild(chart);
  }

  function renderHomeEvents() {
    var list = document.getElementById('hmEvents');
    list.textContent = '';
    var events = homeEvents(logState.events, 4);
    if (!events.length) {
      list.appendChild(el('li', 'hmempty', logsRead ? 'No account events yet.' : logError ? 'The event log could not be read.' : 'Reading the event log…'));
      return;
    }
    events.forEach(function (e) {
      var li = el('li');
      var at = parseTs(e.at);
      li.appendChild(el('time', '', isNaN(at) ? '' : homeClock(at)));
      li.appendChild(el('i', 'hmchip ' + providerTone(e.provider === 'anthropic' || !e.provider ? 'anthropic' : e.provider)));
      var body = el('div');
      body.appendChild(el('b', '', e.message || String(e.type || e.kind || '')));
      if (e.reason) body.appendChild(el('p', '', e.reason));
      li.appendChild(body);
      list.appendChild(li);
    });
  }

  // The 7-day usage history behind the cost card's estimated API value: read
  // from this proxy while Home is open, at most once a minute.
  function pollHomeInsights() {
    if (hmIns.inFlight || (peer && !peerChecked) || Date.now() - hmIns.at < HOME_INSIGHTS_MS) return;
    hmIns.at = Date.now();
    hmIns.inFlight = true;
    fetchInsights('7d', 'local')
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (d) {
        hmIns.failed = !d;
        hmIns.data = d;
        if (d && currentPage === 'overview' && lastStatus) renderHome(lastStatus);
      })
      .catch(function () { hmIns.failed = true; hmIns.data = null; })
      .finally(function () {
        hmIns.inFlight = false;
        if (hmIns.failed && currentPage === 'overview' && lastStatus) renderHome(lastStatus);
      });
  }


  // ---- Insights page -------------------------------------------------------
  // Fetched only while the page is open, like the log, and then at most once a
  // minute: the history moves by the request, but a day's chart is not read to
  // the second, and each read sums every bucket in the range.
  var INS_RANGES = [{ key: '24h', label: '24h' }, { key: '7d', label: '7d' }, { key: '30d', label: '30d' }, { key: '90d', label: '90d' }, { key: 'all', label: 'All' }];
  var INS_SPLITS = [{ key: 'provider', label: 'Provider', text: 'provider' }, { key: 'account', label: 'Account', text: 'account' }, { key: 'instance', label: 'Machine', text: 'machine', fleet: true }, { key: 'kind', label: 'Token type', text: 'token type' }];
  // Every linked machine summed (GET /teamclaude/insights?scope=all), or only
  // the instance shown. "All" is asked of the machine the page was opened on,
  // whichever instance the picker shows: that is the one whose links reach
  // the rest. Offered only while it has linked instances, and the default then.
  var INS_SCOPES = [{ key: 'all', label: 'All machines' }, { key: 'local', label: 'This one' }];
  var INS_SCOPE_KEY = 'teamclaude-insights-scope';
  // Whether the history imported from before recording began is counted.
  // Offered only when a reply says there is some; off until chosen.
  var INS_IMPORTED_KEY = 'teamclaude-insights-imported';
  // The page is built around two numbers. The headline picked is the one
  // every chart draws, and is remembered: someone who reads the page for the
  // cost should not have to pick it again on every visit.
  var INS_METRIC_KEY = 'teamclaude-insights-metric';
  var INS_METRICS = {
    cost: { name: 'Est. API cost', color: 'var(--is4)', fmt: fmtUsd, axis: fmtUsdShort },
    tokens: { name: 'Tokens', color: 'var(--is1)', fmt: fmtTokens, axis: fmtTokens },
  };
  var INS_BY = [{ key: 'model', label: 'Models' }, { key: 'account', label: 'Accounts' }, { key: 'provider', label: 'Providers' }, { key: 'machine', label: 'Machines', fleet: true }];
  // Rows "Where it went" draws; the Table view has every one.
  var INS_BY_ROWS = 8;
  var INSIGHTS_REFRESH_MS = 60 * 1000;
  var ins = { cache: Object.create(null), retry: null, okAt: 0, charts: [], hidden: Object.create(null), range: '30d', split: 'provider', scope: localStorage.getItem(INS_SCOPE_KEY) === 'local' ? 'local' : 'all', imported: localStorage.getItem(INS_IMPORTED_KEY) === '1', metric: localStorage.getItem(INS_METRIC_KEY) === 'tokens' ? 'tokens' : 'cost', view: 'daily', by: 'model', focus: null, focusables: Object.create(null), dataText: '', linked: 0, asked: '', data: null, error: null, missing: false, pending: false, at: 0, inFlight: false, tables: Object.create(null), chips: [], drawn: '' };

  // The scope the page draws: "all" needs this machine to have linked instances.
  function insightsScope() {
    return ins.scope === 'all' && ins.linked > 0 ? 'all' : 'local';
  }
  // The metric the page draws: the cost needs an estimate (costEstimated):
  // a proxy too old to make one, or a range where nothing had a list price,
  // draws the tokens.
  function insightsMetric(d) {
    return ins.metric === 'cost' && costEstimated(d) ? 'cost' : 'tokens';
  }
  var SVGNS = 'http://www.w3.org/2000/svg';
  var insTip = null;
  var insGrad = 0;

  // What the page is asking for: a reply to anything else is not drawn.
  function insightsWant() {
    return ins.range + '|' + insightsScope() + (ins.imported ? '|imported' : '');
  }
  // What a reply is kept under: which machine's page this is (peer) and what was
  // asked for. A range already read is drawn from here the moment its chip is
  // pressed, and read again behind it.
  function insightsKey(want) {
    return (peer || '') + '|' + want;
  }
  // Draw what is kept for the range and scope now chosen, if anything is:
  // otherwise the chart on screen stays, dimmed, until the reply comes.
  function showKeptInsights() {
    var kept = ins.cache[insightsKey(insightsWant())];
    if (kept && kept.d) {
      ins.data = kept.d;
      ins.dataText = kept.text;
      // The age shown is the age of what is drawn, not of the last reply.
      ins.okAt = kept.at;
      ins.pending = false;
    } else {
      ins.pending = true;
    }
  }

  function buildInsightsControls() {

    var range = document.getElementById('insRange');
    INS_RANGES.forEach(function (o) {
      var b = button('chip', o.label, function () {
        if (ins.range === o.key) return;
        ins.range = o.key;
        showKeptInsights();
        markInsightsChips();
        renderInsights();
        pollInsights(true);
      });
      range.appendChild(b);
      ins.chips.push({ group: 'range', key: o.key, btn: b });
    });
    var scope = document.getElementById('insScope');
    INS_SCOPES.forEach(function (o) {
      var b = button('chip', o.label, function () {
        if (ins.scope === o.key) return;
        ins.scope = o.key;
        localStorage.setItem(INS_SCOPE_KEY, o.key);
        showKeptInsights();
        markInsightsChips();
        renderInsights();
        pollInsights(true);
      });
      scope.appendChild(b);
      ins.chips.push({ group: 'scope', key: o.key, btn: b });
    });
    var imported = button('chip', 'Include imported', function () {
      ins.imported = !ins.imported;
      localStorage.setItem(INS_IMPORTED_KEY, ins.imported ? '1' : '0');
      showKeptInsights();
      markInsightsChips();
      renderInsights();
      pollInsights(true);
    });
    document.getElementById('insImported').appendChild(imported);
    ins.chips.push({ group: 'imported', key: true, btn: imported });
    markInsightsChips();
    if (typeof window !== 'undefined' && window.addEventListener) {
      // A tap's reading stays until a tap somewhere that is not a chart.
      window.addEventListener('pointerdown', function (e) {
        if (e.pointerType !== 'touch') return;
        var at = e.target;
        if (at && at.closest && (at.closest('svg.inschart') || at.closest('.insrank'))) return;
        insightsCursor(null);
        hideInsightsTip();
      });
      var t = null;
      window.addEventListener('resize', function () {
        clearTimeout(t);
        t = setTimeout(function () { if (currentPage === 'insights') renderInsights(); }, 150);
      });
    }
  }

  function markInsightsChips() {
    document.getElementById('insScopeWrap').style.display = ins.linked > 0 ? '' : 'none';
    document.getElementById('insImported').style.display = ins.data && ins.data.imported ? '' : 'none';
    ins.chips.forEach(function (c) {
      var on = c.group === 'range' ? c.key === ins.range : c.group === 'imported' ? ins.imported : c.key === insightsScope();
      c.btn.className = on ? 'chip sel' : 'chip';
      c.btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  // The split drawn: "Machine" falls back to provider on one machine's data.
  function insightsSplit() {
    return ins.split === 'instance' && !(ins.data && ins.data.scope === 'all') ? 'provider' : ins.split;
  }

  // This machine's linked instances, from the picker's list. Gaining or
  // losing the first one changes what "All" means, so the page asks again.
  function setInsightsLinked(n) {
    if (ins.linked === n) return;
    ins.linked = n;
    if (ins.chips.length) markInsightsChips();
  }

  // Ask for one range and scope, counting imported history or not. The reply is
  // kept either way; whether it is drawn is the caller's business.
  function fetchInsights(range, scope, imported) {
    var url = '/teamclaude/insights?range=' + encodeURIComponent(range) + (imported ? '&imported=1' : '');
    return fetch(scope === 'all' ? url + '&scope=all' : at(url), { headers: { 'x-api-key': localStorage.getItem(KEY) || '' } });
  }

  function keepInsights(key, d) {
    ins.cache[key] = { d: d, text: JSON.stringify(d), at: Date.now() };
    return ins.cache[key];
  }

  // A linked machine that has not answered yet is summed in as soon as it
  // does: the page asks again in a moment instead of waiting a minute.
  var INSIGHTS_PENDING_MS = 1500;
  function insightsPending(d) {
    return !!(d && d.scope === 'all' && Array.isArray(d.instances) && d.instances.some(function (m) { return m.state === 'pending'; }));
  }

  function pollInsights(force) {
    var scope = insightsScope();
    if (ins.inFlight || (scope === 'local' && peer && !peerChecked)) return;
    var want = insightsWant();
    // Throttled by when it last ASKED, not when it last succeeded: a proxy that
    // answers 404 or 500 would otherwise be asked again on every status poll.
    // A different range or scope from the last ask is asked for at once.
    if (!force && want === ins.asked && Date.now() - ins.at < INSIGHTS_REFRESH_MS) return;
    ins.at = Date.now();
    ins.asked = want;
    ins.inFlight = true;
    var key = insightsKey(want);
    clearTimeout(ins.retry);
    fetchInsights(ins.range, scope, ins.imported)
      .then(function (res) {
        if (res.status === 401 || res.status === 403) { localStorage.removeItem(KEY); showKeybox(); return null; }
        // A linked instance on an older proxy has no history to read.
        if (res.status === 404) { ins.missing = true; return null; }
        if (!res.ok) throw new Error('status ' + res.status);
        return res.json();
      })
      .then(function (d) {
        if (d) {
          var kept = keepInsights(key, d);
          if (insightsPending(d)) ins.retry = setTimeout(function () { if (currentPage === 'insights') pollInsights(true); }, INSIGHTS_PENDING_MS);
          // A reply to what the page has since left is kept but not drawn; the
          // finally below asks for what it is on now.
          if (want !== insightsWant()) return;
          // The minute's refresh usually brings back what is on screen; a
          // redraw then would only drop the tooltip being read.
          ins.okAt = kept.at;
          if (kept.text === ins.dataText && !ins.pending && !ins.missing && !ins.error) { insightsStamp(); return; }
          ins.dataText = kept.text;
          ins.data = d;
          ins.missing = false;
          ins.pending = false;
        }
        ins.error = null;
        markInsightsChips();
        renderInsights();
      })
      .catch(function (e) { ins.error = e.message; ins.pending = false; renderInsights(); })
      .finally(function () {
        ins.inFlight = false;
        if (insightsWant() !== want) pollInsights(true);
      });
  }

  var OPENROUTER_REFRESH_MS = 60 * 1000;
  var orState = { data: null, asked: 0, inFlight: false, error: null, blockedBy: null, replacing: false, removeArmed: 0, gen: 0 };

  function pollOpenRouter(force) {
    if (orState.inFlight || (peer && !peerChecked)) return;
    if (!force && Date.now() - orState.asked < OPENROUTER_REFRESH_MS) return;
    orState.asked = Date.now();
    orState.inFlight = true;
    // A key saved while this read is out bumps gen: its reply is for the old
    // key, so it is dropped and the page asks again.
    var gen = orState.gen;
    fetch(at('/teamclaude/openrouter'), { headers: { 'x-api-key': localStorage.getItem(KEY) || '' } })
      .then(function (res) {
        if (res.status === 401) { localStorage.removeItem(KEY); showKeybox(); return null; }
        if (res.status === 403) { orState.blockedBy = 'client-key'; return null; }
        if (res.status === 404) { orState.blockedBy = 'older-proxy'; return null; }
        if (!res.ok) throw new Error('status ' + res.status);
        return res.json();
      })
      .then(function (d) {
        if (gen !== orState.gen) return;
        if (d) { orState.data = d; orState.blockedBy = null; }
        orState.error = null;
        renderOpenRouter();
      })
      .catch(function (e) { if (gen !== orState.gen) return; orState.error = e.message; renderOpenRouter(); })
      .finally(function () { orState.inFlight = false; if (gen !== orState.gen) pollOpenRouter(true); });
  }

  function renderOpenRouter() {
    var d = orState.data;
    var meta = document.getElementById('orMeta');
    var body = document.getElementById('orBody');
    var setup = document.getElementById('orSetup');
    var foot = document.getElementById('orFoot');
    body.textContent = '';
    hideInsightsTip();
    var stop = orState.blockedBy === 'client-key' ? 'Only the operator of this proxy can see the OpenRouter account. A client key cannot.'
      : orState.blockedBy === 'older-proxy' ? 'This instance runs a version without the OpenRouter page.'
      : !d ? (orState.error ? 'Cannot read the OpenRouter page from the proxy: ' + orState.error : 'Reading your OpenRouter account…')
      : null;
    meta.style.display = 'none';
    if (stop) {
      body.appendChild(el('p', 'ovempty', stop));
      setup.style.display = 'none';
      foot.style.display = 'none';
      return;
    }
    var v = d.configured ? openRouterView(d) : null;
    var showSetup = !v || v.keyRefused || orState.replacing;
    setup.style.display = showSetup ? '' : 'none';
    document.getElementById('orCancel').style.display = d.configured && orState.replacing ? '' : 'none';
    var text = document.getElementById('orSetupText');
    text.className = v && v.keyRefused && !orState.replacing ? 'bad' : '';
    if (!v) {
      document.getElementById('orSetupLabel').textContent = 'Not connected';
      document.getElementById('orSetupTitle').textContent = 'See your OpenRouter balance and usage here';
      text.textContent = 'Paste an OpenRouter management key. The page then shows what is left on the account, what you spent each day for the last 30 days, and which models the money and tokens went to.';
    } else if (orState.replacing || !v.keyRefused) {
      document.getElementById('orSetupLabel').textContent = 'Connected';
      document.getElementById('orSetupTitle').textContent = 'Replace the OpenRouter key';
      text.textContent = 'The new key takes over at once. The old one stays valid on openrouter.ai until you delete it there.';
    } else {
      document.getElementById('orSetupLabel').textContent = 'Key refused';
      document.getElementById('orSetupTitle').textContent = 'The saved key does not work';
      text.textContent = displayText(v.errors.join(' '));
    }
    foot.style.display = v ? '' : 'none';
    document.getElementById('orReplace').style.display = showSetup ? 'none' : '';
    if (!v) return;
    meta.textContent = 'Read from openrouter.ai at ' + ovClock(d.at) + ' · refreshes every minute while this page is open';
    meta.style.display = '';
    var nothing = v.keyRefused && !v.anyRead;
    document.getElementById('orExplain').style.display = nothing ? 'none' : '';
    if (nothing) return;
    v.errors.forEach(function (msg) { body.appendChild(el('p', 'orwarn', msg)); });
    var tiles = el('div', 'ovtiles ortiles');
    v.tiles.forEach(function (t) { tiles.appendChild(ovTile(t.name, t.value, '', t.note, t.tone, t.fill)); });
    body.appendChild(tiles);
    if (!v.chart) return;
    body.appendChild(renderOpenRouterChart(d.activity.days, v.chart));
    body.appendChild(renderOpenRouterModels(v.models));
  }

  function renderOpenRouterChart(days, chart) {
    var card = el('div', 'ovcard ovchart orchart');
    card.appendChild(el('h2', '', 'Spend per day'));
    var total = 0;
    days.forEach(function (x) { total += x.cost; });
    card.appendChild(el('div', 'ovlegend', chart.peak == null ? 'UTC days' : 'UTC days · point at a bar for its requests and tokens'));
    if (chart.peak == null) {
      card.appendChild(el('p', 'ovempty', 'Nothing spent on OpenRouter credits in these ' + days.length + ' days.'));
      return card;
    }
    var W = 1000, H = 176, padT = 22;
    var y = function (val) { return padT + (1 - val / chart.top) * (H - padT); };
    var plot = el('div', 'ovplot');
    var svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'none', role: 'img',
      'aria-label': 'OpenRouter spend per UTC day over ' + days.length + ' days, ' + fmtUsd(total) + ' in all. The data table below lists each day.' }, plot);
    [chart.top / 2, chart.top].forEach(function (val) {
      paint(svgEl('line', { x1: 0, x2: W, y1: y(val), y2: y(val), 'stroke-width': 1, 'vector-effect': 'non-scaling-stroke' }, svg), null, 'var(--line)');
      var lab = el('span', 'ovy', fmtUsdShort(val));
      lab.style.top = (y(val) / H * 100) + '%';
      plot.appendChild(lab);
    });
    paint(svgEl('line', { x1: 0, x2: W, y1: H, y2: H, 'stroke-width': 1, 'vector-effect': 'non-scaling-stroke' }, svg), null, 'var(--line2)');
    var n = days.length, slot = W / n, bw = Math.min(24, slot * 0.62);
    var xPct = function (i) { return ((i + 0.5) * slot / W * 100) + '%'; };
    days.forEach(function (x, i) {
      if (x.cost > 0) paint(svgEl('rect', { x: i * slot + (slot - bw) / 2, y: y(x.cost), width: bw, height: Math.max(1.5, H - y(x.cost)), rx: 2 }, svg), 'var(--is1)');
      var hit = svgEl('rect', { x: i * slot, y: 0, width: slot, height: H, fill: 'transparent' }, svg);
      var show = function (e) {
        showInsightsTip(e, orDayLabel(x.date, true) + ' (UTC)', [
          { label: 'Spent', value: fmtUsd(x.cost), color: 'var(--is1)' },
          { label: 'Requests', value: Number(x.requests).toLocaleString('en-US') },
          { label: 'Tokens', value: fmtTokens(x.tokens) },
        ]);
      };
      hit.addEventListener('mousemove', show);
      hit.addEventListener('click', show);
      hit.addEventListener('mouseleave', hideInsightsTip);
    });
    var peak = el('span', 'ovpeak', fmtUsdShort(days[chart.peak].cost));
    peak.style.left = xPct(chart.peak);
    peak.style.top = (y(days[chart.peak].cost) / H * 100) + '%';
    plot.appendChild(peak);
    card.appendChild(plot);
    var xs = el('div', 'ovx');
    xs.appendChild(el('span', 'first', orDayLabel(days[0].date)));
    var mid = Math.floor((n - 1) / 2);
    var midLab = el('span', '', orDayLabel(days[mid].date));
    midLab.style.left = xPct(mid);
    xs.appendChild(midLab);
    xs.appendChild(el('span', 'last', orDayLabel(days[n - 1].date)));
    card.appendChild(xs);
    var details = el('details', 'ovtable');
    details.appendChild(el('summary', '', 'Data table'));
    var table = el('table');
    var hr = el('tr');
    ['Day (UTC)', 'Spent', 'Requests', 'Tokens'].forEach(function (h) { hr.appendChild(el('th', '', h)); });
    table.appendChild(hr);
    days.forEach(function (x) {
      var tr = el('tr');
      [orDayLabel(x.date, true), fmtUsd(x.cost), Number(x.requests).toLocaleString('en-US'), fmtTokens(x.tokens)].forEach(function (c) { tr.appendChild(el('td', '', c)); });
      table.appendChild(tr);
    });
    details.appendChild(table);
    card.appendChild(details);
    return card;
  }

  function renderOpenRouterModels(models) {
    var card = el('div', 'ovcard ovchart orchart');
    var head = el('div', 'ovfhead');
    head.appendChild(el('h2', '', 'Models'));
    head.appendChild(el('span', 'ovfcount', models.length ? 'by spend' : ''));
    card.appendChild(head);
    if (!models.length) {
      card.appendChild(el('p', 'ovempty', 'No requests in these 30 days.'));
      return card;
    }
    var wrap = el('div', 'ortablew');
    var table = el('table', 'ortable');
    var hr = el('tr');
    [['Model', ''], ['Spent', 'num'], ['Share', ''], ['Requests', 'num'], ['Input', 'num'], ['Output', 'num']].forEach(function (h) { hr.appendChild(el('th', h[1], h[0])); });
    table.appendChild(hr);
    models.forEach(function (m) {
      var tr = el('tr');
      var name = el('td', 'm');
      if (m.author) name.appendChild(el('span', '', m.author));
      name.appendChild(el('b', '', m.name));
      if (m.providers) name.appendChild(el('small', '', m.providers));
      tr.appendChild(name);
      tr.appendChild(el('td', 'num', m.cost));
      var share = el('td');
      var wrapShare = el('div', 'orshare');
      var bar = el('i');
      var fillBar = el('b');
      fillBar.style.width = Math.round(m.share * 1000) / 10 + '%';
      bar.appendChild(fillBar);
      wrapShare.appendChild(bar);
      wrapShare.appendChild(el('span', '', m.share > 0 && m.share < 0.005 ? '<1%' : Math.round(m.share * 100) + '%'));
      share.appendChild(wrapShare);
      tr.appendChild(share);
      [m.requests, m.input, m.output].forEach(function (c) { tr.appendChild(el('td', 'num', c)); });
      table.appendChild(tr);
    });
    wrap.appendChild(table);
    card.appendChild(wrap);
    return card;
  }

  function saveOpenRouterKey(key, btn, status) {
    btn.disabled = true;
    status.className = 'cardnote';
    status.textContent = key ? 'Saving…' : 'Removing…';
    var r = openRouterKeyRequest(key, localStorage.getItem(KEY));
    fetch(at(r.url), r.init)
      .then(function (res) {
        if (res.status === 401) { localStorage.removeItem(KEY); showKeybox(); return null; }
        return res.json().catch(function () { return { ok: false, error: 'status ' + res.status }; });
      })
      .then(function (json) {
        if (!json) return;
        if (!json.ok) {
          status.className = 'cardnote error';
          status.textContent = displayText((key ? 'The key was not saved: ' : 'The key was not removed: ') + (json.error || 'unknown error'));
          return;
        }
        status.textContent = '';
        document.getElementById('orKey').value = '';
        orState.replacing = false;
        orState.gen++;
        orState.data = null;
        renderOpenRouter();
        pollOpenRouter(true);
      })
      .catch(function (e) {
        status.className = 'cardnote error';
        status.textContent = displayText('Cannot reach the proxy: ' + e.message);
      })
      .finally(function () { btn.disabled = false; });
  }

  function svgEl(tag, attrs, parent) {
    var n = document.createElementNS(SVGNS, tag);
    for (var k in attrs) if (Object.prototype.hasOwnProperty.call(attrs, k)) n.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(n);
    return n;
  }

  // Colours are CSS variables, which a presentation attribute does not
  // resolve; a style property does.
  function paint(n, fill, stroke) {
    if (fill) n.style.fill = fill;
    if (stroke) n.style.stroke = stroke;
    return n;
  }

  // A vertical gradient in a series' colour, from opacity top at its top
  // edge to bottom at its foot, as a fill reference. A stop-color attribute
  // does not resolve a CSS variable either, so the stops are styled too.
  function gradient(defs, color, top, bottom) {
    var id = 'insg' + (++insGrad);
    var g = svgEl('linearGradient', { id: id, x1: 0, y1: 0, x2: 0, y2: 1 }, defs);
    [[0, top], [1, bottom]].forEach(function (st) {
      var stop = svgEl('stop', { offset: st[0] }, g);
      stop.style.stopColor = color;
      stop.style.stopOpacity = String(st[1]);
    });
    return 'url(#' + id + ')';
  }

  function showInsightsTip(e, title, rows) {
    if (!insTip) { insTip = el('div', 'instip'); document.body.appendChild(insTip); }
    insTip.textContent = '';
    insTip.appendChild(el('div', 'tt', title));
    rows.forEach(function (r) {
      if (r.why) { insTip.appendChild(el('div', 'insrow why', r.why)); return; }
      var row = el('div', 'insrow' + (r.strong ? ' sum' : ''));
      var l = el('span');
      if (r.color) { var sw = el('i', 'insw'); sw.style.background = r.color; l.appendChild(sw); }
      l.appendChild(el('span', '', r.label));
      row.appendChild(l);
      row.appendChild(el('span', '', r.value));
      insTip.appendChild(row);
    });
    insTip.style.display = 'block';
    var x = e.clientX + 14;
    var y = e.clientY + 14;
    if (x + insTip.offsetWidth > window.innerWidth - 8) x = e.clientX - insTip.offsetWidth - 14;
    if (y + insTip.offsetHeight > window.innerHeight - 8) y = e.clientY - insTip.offsetHeight - 14;
    insTip.style.left = Math.max(4, x) + 'px';
    insTip.style.top = Math.max(4, y) + 'px';
  }

  function hideInsightsTip() { if (insTip) insTip.style.display = 'none'; }

  // One cursor across the page: hovering (or tapping) a day on the hero
  // chart marks it on the calendar, and a day on the calendar marks it on the
  // chart, so a dark square can be read against its stack and back.
  function insightsCursor(i) {
    ins.charts.forEach(function (c) { c.mark(i); });
  }

  // The tooltip handlers every drawn thing shares: a pointer over it shows its
  // reading, a finger lifting keeps it until a tap elsewhere.
  function tipOn(node, show, leave) {
    node.addEventListener('pointermove', show);
    node.addEventListener('pointerdown', show);
    node.addEventListener('pointerleave', function (e) { if (e.pointerType === 'touch') return; if (leave) leave(); hideInsightsTip(); });
  }

  // The legend as a table, the way monitoring tools draw it: each series with
  // its total, average, peak and latest bucket. A row hides or shows its
  // series; the last one shown cannot be hidden.
  function legendTable(host, series, fmt, from) {
    var tbl = el('table', 'inslegt');
    var hr = el('tr');
    ['', 'Total', 'Avg', 'Peak', 'Now'].forEach(function (h, i) { hr.appendChild(el('th', i ? 'num' + (i === 2 || i === 4 ? ' opt' : '') : '', h)); });
    tbl.appendChild(hr);
    var shown = series.filter(function (sr) { return !ins.hidden[sr.key]; }).length;
    series.forEach(function (sr) {
      var off = !!ins.hidden[sr.key];
      var st = seriesStats(sr.values, from);
      var tr = el('tr', off ? 'off' : '');
      var name = el('td', 'n');
      // A real button in the name cell, so the row stays a table row to a
      // screen reader; a click anywhere on the row does the same.
      var btn = el('button', 'inslegb');
      btn.type = 'button';
      ins.focusables['legend:' + sr.key] = btn;
      var sw = el('i', 'insl');
      sw.style.background = sr.color;
      btn.appendChild(sw);
      btn.appendChild(el('span', '', sr.label));
      name.appendChild(btn);
      tr.appendChild(name);
      // A series with tokens but no price is not a free one: it says so rather than $0.
      [st.total, st.avg, st.max, st.last].forEach(function (v, i) { tr.appendChild(el('td', 'num' + (i === 1 || i === 3 ? ' opt' : ''), sr.unpriced ? (i ? '—' : 'not priced') : fmt(v))); });
      if (series.length > 1) {
        tr.className += ' tog';
        btn.setAttribute('aria-pressed', off ? 'false' : 'true');
        btn.title = displayText(off ? 'Show ' + sr.label : 'Hide ' + sr.label);
        // The last series shown cannot be hidden.
        if (!off && shown <= 1) {
          btn.setAttribute('aria-disabled', 'true');
          btn.title = displayText(sr.label) + ' stays shown: it is the only series left';
        }
        tr.addEventListener('click', function () {
          if (!off && shown <= 1) return;
          ins.hidden[sr.key] = !off;
          // The table is rebuilt: keep a keyboard user on the row they toggled.
          ins.focus = 'legend:' + sr.key;
          renderInsights();
        });
      } else {
        btn.disabled = true;
      }
      tbl.appendChild(tr);
    });
    var wrap = el('div', 'inslegw');
    wrap.appendChild(tbl);
    host.appendChild(wrap);
  }

  var INS_M = { l: 54, r: 12, t: 16, b: 22 };

  // The hero chart: the chosen metric per hour or day, stacked by the split,
  // or (o.view 'total') each series' running total stacked, so its right
  // edge lands on the headline. Bars carry a gradient that fades toward the
  // axis; the bucket still filling (this hour, today) is drawn faded, since
  // it is not a full one. Buckets before recording began (o.from) are shaded
  // as not recorded rather than drawn as idle. Per bucket, a line follows the
  // trend (insightsTrend) and the busiest bucket is labelled when it stands
  // out; as a running total, a dashed line marks what the whole period before
  // came to, so the line crossing it is the moment this period overtook the last.
  //   o: { view, height, fmt, axis, from, trend, ref: { value, label }|null,
  //        other: number[]|null, otherName, otherFmt, name }
  function drawHero(host, d, series, o) {
    var W = Math.max(260, host.clientWidth || 600);
    var H = o.height;
    var m = INS_M;
    var pw = W - m.l - m.r;
    var ph = H - m.t - m.b;
    var n = d.buckets.length;
    var band = pw / Math.max(1, n);
    var X = function (i) { return m.l + (i + 0.5) * band; };
    var shown = series.filter(function (sr) { return !ins.hidden[sr.key]; });
    if (!shown.length) shown = series;
    var total = o.view === 'total';
    var drawn = total ? shown.map(function (sr) { return { key: sr.key, label: sr.label, color: sr.color, unpriced: sr.unpriced, values: runningTotals(sr.values) }; }) : shown;
    var cols = stackSeries(drawn, n);
    var max = 0;
    cols.forEach(function (c) { if (c.length) max = Math.max(max, c[c.length - 1][1]); });
    if (total && o.ref && o.ref.value > max) max = o.ref.value;
    // A range that spent nothing still gets four distinct gridline labels.
    var top = !(max > 0) ? 4 : niceCeil(max);
    var Y = function (v) { return m.t + ph - Math.min(v, top) / top * ph; };
    var s = svgEl('svg', { class: 'inschart', width: W, height: H, viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-label': o.name }, host);
    var defs = svgEl('defs', {}, s);
    if (o.from > 0) {
      var gw = Math.min(n, o.from) * band;
      paint(svgEl('rect', { x: m.l, y: m.t, width: gw, height: ph, class: 'insnr' }, s), 'var(--panel2)');
      if (gw > 90) svgEl('text', { x: m.l + gw / 2, y: m.t + 14, 'text-anchor': 'middle', class: 'insref' }, s).textContent = 'not recorded';
    }
    // Four bands of grid: dashed and faint, with a solid baseline.
    for (var g = 0; g <= 4; g++) {
      var gy = m.t + ph - ph * g / 4;
      var line = paint(svgEl('line', { x1: m.l, x2: W - m.r, y1: gy, y2: gy, 'stroke-width': 1 }, s), null, g ? 'var(--igrid)' : 'var(--iaxis)');
      if (g) line.setAttribute('stroke-dasharray', '3 3');
      svgEl('text', { x: m.l - 8, y: gy + 4, 'text-anchor': 'end' }, s).textContent = o.note ? '' : g ? o.axis(top * g / 4) : '0';
    }
    // Every series left on show has no price: say so where the bars would be,
    // over the grid and clear of its midline, rather than let an empty plot
    // read as $0.
    if (o.note) svgEl('text', { x: m.l + pw / 2, y: m.t + ph * 3 / 8, 'text-anchor': 'middle', class: 'insref' }, s).textContent = o.note;
    // Labels anchored on the latest bucket and stepped back from it, as far
    // apart as the widest label needs.
    var sample = insightsBucketLabel(d.buckets[n - 1], d.unit, false);
    var step = labelStep(sample.length, band);
    for (var li = n - 1; li >= 0; li -= step) {
      var lx = X(li);
      var half = sample.length * 3.3;
      if (lx - half < 2 || lx + half > W - 2) continue;
      svgEl('text', { x: lx, y: H - 6, 'text-anchor': 'middle' }, s).textContent = insightsBucketLabel(d.buckets[li], d.unit, false);
    }
    // The cursor's column, behind the marks.
    var hl = svgEl('rect', { y: m.t, height: ph, width: Math.max(1, band), rx: 3 }, s);
    paint(hl, 'var(--text)');
    hl.style.opacity = '0.07';
    hl.style.display = 'none';
    var fills = drawn.map(function (sr) { return total ? gradient(defs, sr.color, 0.55, 0.04) : gradient(defs, sr.color, 1, 0.5); });
    if (!total || n === 1) {
      var gap = band >= 6 ? Math.min(8, band * 0.28) : band >= 3 ? 1 : 0;
      // Under a pixel a bucket, a bar is its band: a year on a phone.
      var bw = band >= 1 ? Math.max(1, band - gap) : band;
      for (var bi = 0; bi < n; bi++) {
        var into = bi === n - 1 ? svgEl('g', { class: 'insnow' }, s) : s;
        for (var si = 0; si < drawn.length; si++) {
          var lo = cols[bi][si][0];
          var hi = cols[bi][si][1];
          if (!(hi > lo)) continue;
          var y0 = Y(hi);
          svgEl('rect', { x: m.l + bi * band + gap / 2, y: y0, width: bw, height: Math.max(1, Y(lo) - y0 - (si ? 1 : 0)), fill: fills[si] }, into);
        }
      }
    } else {
      drawn.forEach(function (sr, k) {
        // An unpriced series has no height in a cost stack: its line would
        // lie along the top of the priced ones and repaint their edge.
        if (sr.unpriced) return;
        var up = '';
        var down = '';
        for (var i = 0; i < n; i++) {
          up += (i ? 'L' : 'M') + X(i).toFixed(1) + ',' + Y(cols[i][k][1]).toFixed(1);
          down = 'L' + X(i).toFixed(1) + ',' + Y(cols[i][k][0]).toFixed(1) + down;
        }
        svgEl('path', { d: up + down + 'Z', fill: fills[k] }, s);
        paint(svgEl('path', { d: up, fill: 'none', 'stroke-width': 2, 'stroke-linejoin': 'round' }, s), null, sr.color);
      });
      // The end dot takes the colour of the top series that has a price.
      var lastPriced = -1;
      drawn.forEach(function (sr, k) { if (!sr.unpriced) lastPriced = k; });
      if (lastPriced >= 0) paint(svgEl('circle', { cx: X(n - 1), cy: Y(cols[n - 1][lastPriced][1]), r: 3.5, 'stroke-width': 2 }, s), drawn[lastPriced].color, 'var(--panel)');
    }
    var refLine = function (v, text, left) {
      var y = Y(v);
      var ln = paint(svgEl('line', { x1: m.l, x2: W - m.r, y1: y, y2: y, 'stroke-width': 1.25, 'stroke-dasharray': '6 4' }, s), null, 'var(--text)');
      ln.style.opacity = '0.55';
      var tx = svgEl('text', { x: left ? m.l + 6 : W - m.r, y: y - 5, 'text-anchor': left ? 'start' : 'end', class: 'insref' }, s);
      tx.textContent = displayText(text);
    };
    if (total && o.ref) refLine(o.ref.value, o.ref.label, true);
    if (!total && o.trend) {
      var tp = '';
      var pen = false;
      o.trend.values.forEach(function (v, i) {
        if (v == null) { pen = false; return; }
        tp += (pen ? 'L' : 'M') + X(i).toFixed(1) + ',' + Y(v).toFixed(1);
        pen = true;
      });
      if (tp) {
        // A halo in the card's colour keeps the line readable across the bars.
        var halo = paint(svgEl('path', { d: tp, fill: 'none', 'stroke-width': 5, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }, s), null, 'var(--panel)');
        halo.style.opacity = '0.8';
        paint(svgEl('path', { d: tp, fill: 'none', 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }, s), null, 'var(--text)');
        svgEl('text', { x: W - m.r, y: Y(o.trend.last) - 8, 'text-anchor': 'end', class: 'insref' }, s).textContent = o.trend.label + ' ' + o.fmt(o.trend.last);
      }
    }
    // One direct label, on the bucket that stands out; the rest are read off
    // the axis, the tooltip or the table.
    var pk = total ? null : peakBucket(cols.map(function (c) { return c.length ? c[c.length - 1][1] : 0; }), o.from);
    if (pk && n >= 7 && pk.ratio != null && pk.ratio >= 1.5) {
      var px = X(pk.index);
      svgEl('text', { x: px, y: Math.max(m.t + 10, Y(pk.value) - 6), 'text-anchor': px < m.l + 70 ? 'start' : px > W - m.r - 70 ? 'end' : 'middle', class: 'insref inspeak' }, s)
        .textContent = insightsBucketLabel(d.buckets[pk.index], d.unit, false) + ' · ' + o.fmt(pk.value);
    }
    // The shared cursor in the running total: a dot where it crosses each line.
    var dots = total ? drawn.map(function (sr) {
      if (sr.unpriced) return null;
      var c = svgEl('circle', { r: 3, 'stroke-width': 2 }, s);
      paint(c, sr.color, 'var(--panel)');
      c.style.display = 'none';
      return c;
    }) : [];
    ins.charts.push({
      mark: function (i) {
        var off = i == null || i >= n;
        hl.style.display = off ? 'none' : '';
        dots.forEach(function (c, k) {
          if (!c) return;
          c.style.display = off ? 'none' : '';
          if (!off) { c.setAttribute('cx', X(i)); c.setAttribute('cy', Y(cols[i][k][1])); }
        });
        if (!off) hl.setAttribute('x', m.l + i * band);
      },
    });
    var hit = svgEl('rect', { x: m.l, y: m.t, width: pw, height: ph, fill: 'transparent' }, s);
    var at = function (e) {
      var box = s.getBoundingClientRect();
      return bucketAt(e.clientX - box.left - m.l, band, n);
    };
    tipOn(hit, function (e) {
      var i = at(e);
      insightsCursor(i);
      var title = insightsBucketLabel(d.buckets[i], d.unit, true, spansYears(d)) + (i === n - 1 ? ' (so far)' : '');
      if (i < (o.from || 0)) { showInsightsTip(e, title, [{ why: 'Before recording began: not idle, not recorded.' }]); return; }
      var none = shown.every(function (sr) { return sr.unpriced; });
      // The rows read like the marks under the pointer: each series' own
      // stack, which as a running total is its sum so far, then the total.
      var rows = shown.map(function (sr, k) { return { label: sr.label, value: sr.unpriced ? 'not priced' : o.fmt(drawn[k].values[i] || 0), color: sr.color }; }).reverse();
      var sum = shown.reduce(function (x, sr) { return x + (sr.values[i] || 0); }, 0);
      if (total) {
        rows.push({ label: 'Running total', value: none ? 'not priced' : o.fmt(cols[i].length ? cols[i][cols[i].length - 1][1] : 0), strong: true });
        rows.push({ label: 'This ' + (d.unit === 'hour' ? 'hour' : 'day'), value: none ? 'not priced' : o.fmt(sum) });
      } else if (shown.length > 1) {
        rows.push({ label: 'Total', value: none ? 'not priced' : o.fmt(sum), strong: true });
      }
      if (o.other) rows.push({ label: o.otherName + (total ? ' this ' + (d.unit === 'hour' ? 'hour' : 'day') : ''), value: o.otherFmt(o.other[i] || 0) });
      showInsightsTip(e, title, rows);
    }, function () { insightsCursor(null); });
  }

  // The range's days as a calendar (calendarGrid), each square in the
  // metric's colour at one of four strengths, with each weekday's average
  // full day beside it. The squares are sized to the card, so a week does not
  // sprawl across a monitor; when even the smallest squares would not fit
  // (a year on a phone), the latest weeks that do are drawn and a line says
  // so, rather than the card scrolling sideways. The Table has every day.
  function drawCalendar(host, d, values, mt) {
    var cal = calendarGrid(d, values);
    var wrap = el('div', 'inscal');
    host.appendChild(wrap);
    var room = Math.max(160, host.clientWidth || 600);
    var side = room >= 560 ? 220 : 0;
    var lw = 30;
    // The smallest square is 5px with a 2px gap.
    var fit = Math.max(1, Math.floor((room - side - lw) / 7));
    var shown = cal.weeks.length > fit ? cal.weeks.slice(cal.weeks.length - fit) : cal.weeks;
    var weeks = Math.max(1, shown.length);
    var cell = Math.max(5, Math.min(18, Math.floor((room - side - lw) / weeks) - 3));
    var gap = cell >= 10 ? 3 : 2;
    var stepx = cell + gap;
    var mt0 = 16;
    var W = lw + weeks * stepx;
    var H = mt0 + 7 * stepx;
    var s = svgEl('svg', { class: 'inschart', width: W, height: H, viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-label': 'By day' }, wrap);
    [0, 2, 4].forEach(function (r) {
      svgEl('text', { x: 0, y: mt0 + r * stepx + cell - 1 }, s).textContent = cal.weekdays[r].label;
    });
    // Each strength is a CSS variable, so the dark theme can lift the faintest
    // clear of the idle squares' colour.
    var shades = ['var(--ish1)', 'var(--ish2)', 'var(--ish3)', '1'];
    var pos = [];
    // A month's name over the week that holds its 1st (and over the first
    // week drawn, for the month it starts in). They are placed from the latest
    // back, the last one held inside the edge, so on a narrow card the recent
    // months keep their names and an older one gives way when two would touch.
    var marks = [];
    shown.forEach(function (week, wi) {
      var firstOf = week.filter(function (c) { return c && (wi === 0 || c.key.slice(8) === '01'); })[0];
      if (firstOf) marks.push({ x: lw + wi * stepx, key: firstOf.key });
    });
    // The right edge the next label must end before, with its 4px of space.
    var room0 = W + 4;
    marks.reverse().forEach(function (mk, k) {
      var name = new Date(Number(mk.key.slice(0, 4)), Number(mk.key.slice(5, 7)) - 1, 1).toLocaleDateString([], { month: 'short' });
      var wide = name.length * 6.5;
      var x = k === 0 ? Math.min(mk.x, W - wide) : mk.x;
      if (x + wide + 4 > room0 || x < 0) return;
      svgEl('text', { x: x, y: 10 }, s).textContent = name;
      room0 = x;
    });
    shown.forEach(function (week, wi) {
      var x = lw + wi * stepx;
      week.forEach(function (c, r) {
        if (!c) return;
        var y = mt0 + r * stepx;
        var sq = svgEl('rect', { class: 'day', x: x, y: y, width: cell, height: cell, rx: Math.min(3, cell / 4) }, s);
        if (c.level < 0) {
          paint(sq, 'transparent', 'var(--iaxis)');
          sq.setAttribute('stroke-dasharray', '2 2');
        } else if (c.level === 0) {
          paint(sq, 'var(--track)');
        } else {
          paint(sq, mt.color);
          sq.style.fillOpacity = shades[c.level - 1];
        }
        // Today is outlined solid: a dashed edge is what the key uses for not recorded.
        if (c.today) { sq.style.stroke = 'var(--text)'; sq.setAttribute('stroke-width', 1.25); }
        pos[c.i] = { x: x, y: y };
        tipOn(sq, function (e) {
          insightsCursor(c.i);
          showInsightsTip(e, insightsBucketLabel(c.key, 'day', true, spansYears(d)) + (c.today ? ' (so far)' : ''), c.level < 0
            ? [{ why: 'Before recording began: not idle, not recorded.' }]
            : [{ label: mt.name, value: mt.fmt(c.value), color: mt.color }]);
        }, function () { insightsCursor(null); });
      });
    });
    var ring = svgEl('rect', { width: cell + 2, height: cell + 2, rx: Math.min(4, cell / 3), fill: 'none', 'stroke-width': 1.5 }, s);
    paint(ring, null, 'var(--text)');
    ring.style.display = 'none';
    ring.style.pointerEvents = 'none';
    ins.charts.push({
      mark: function (i) {
        var p = i == null ? null : pos[i];
        ring.style.display = p ? '' : 'none';
        if (p) { ring.setAttribute('x', p.x - 1); ring.setAttribute('y', p.y - 1); }
      },
    });
    var wk = el('div', 'inswk');
    wk.appendChild(el('div', 'h', 'Average full day'));
    var top = cal.weekdays.reduce(function (x, w) { return Math.max(x, w.avg || 0); }, 0);
    cal.weekdays.forEach(function (w) {
      wk.appendChild(el('span', 'k', w.label));
      var t = el('div', 't');
      var f = el('i');
      f.style.width = (top > 0 && w.avg ? Math.max(1, w.avg / top * 100) : 0) + '%';
      f.style.background = mt.color;
      t.appendChild(f);
      wk.appendChild(t);
      wk.appendChild(el('span', 'x', w.avg == null ? '—' : mt.fmt(w.avg)));
    });
    wrap.appendChild(wk);
    var key = el('div', 'inskey');
    key.appendChild(el('span', '', 'Less'));
    var zero = el('i');
    zero.style.background = 'var(--track)';
    key.appendChild(zero);
    shades.forEach(function (op) {
      var sw = el('i');
      sw.style.background = mt.color;
      sw.style.opacity = op;
      key.appendChild(sw);
    });
    key.appendChild(el('span', '', 'More'));
    var nr = el('i', 'nr');
    key.appendChild(nr);
    key.appendChild(el('span', '', 'not recorded'));
    host.appendChild(key);
    if (shown.length < cal.weeks.length) host.appendChild(el('p', 'hint insmore', 'The latest ' + shown.length + ' of ' + cal.weeks.length + ' weeks fit here; the Table has every day.'));
  }

  // Calendar months as bars (monthTotals): what each came to, and for the
  // month still running, a dashed extension up to where it is on pace to end.
  // A month the range or recording starts part-way through says from when.
  function drawMonths(host, months, mt) {
    var W = Math.max(220, host.clientWidth || 400);
    var H = 190;
    var m = { l: 6, r: 6, t: 22, b: 34 };
    var n = months.length;
    var band = (W - m.l - m.r) / Math.max(1, n);
    var bw = Math.max(4, Math.min(64, band * 0.62));
    var max = months.reduce(function (x, mo) { return Math.max(x, mo.total, mo.projected || 0); }, 0);
    var widest = months.reduce(function (x, mo) { return Math.max(x, mo.label.length * 6.5 + 8); }, 0);
    var every = Math.max(1, Math.ceil(widest / band));
    var ph = H - m.t - m.b;
    var Y = function (v) { return m.t + ph - (max > 0 ? v / max * ph : 0); };
    var s = svgEl('svg', { class: 'inschart', width: W, height: H, viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-label': 'By month' }, host);
    var defs = svgEl('defs', {}, s);
    var fill = gradient(defs, mt.color, 1, 0.55);
    paint(svgEl('line', { x1: m.l, x2: W - m.r, y1: m.t + ph, y2: m.t + ph, 'stroke-width': 1 }, s), null, 'var(--iaxis)');
    months.forEach(function (mo, i) {
      var cx = m.l + (i + 0.5) * band;
      var x = cx - bw / 2;
      if (mo.projected != null && mo.projected > mo.total) {
        var pr = svgEl('rect', { x: x + 0.5, y: Y(mo.projected), width: bw - 1, height: Math.max(1, Y(mo.total) - Y(mo.projected)), rx: 3, 'stroke-width': 1.25, 'stroke-dasharray': '4 3' }, s);
        paint(pr, mt.color, mt.color);
        pr.style.fillOpacity = '0.12';
      }
      if (mo.total > 0) svgEl('rect', { x: x, y: Y(mo.total), width: bw, height: Math.max(1, Y(0) - Y(mo.total)), rx: 3, fill: fill, class: mo.from ? 'insnow' : '' }, s);
      // Values over the bars where they fit; the tooltip has every one.
      if (band >= 40 || i === n - 1) {
        var lab = svgEl('text', { x: cx, y: Y(Math.max(mo.total, mo.projected || 0)) - 6, 'text-anchor': 'middle' }, s);
        // The pace headline's own text, so the two never disagree.
        lab.textContent = mo.projectedText != null ? '≈ ' + mo.projectedText : mt.axis(mo.total);
        if (mo.projected == null) lab.style.fill = 'var(--text)';
      }
      // A name every few months (every), counted back from the latest, so on a
      // narrow card a year of them thins out instead of running together.
      if ((n - 1 - i) % every === 0) svgEl('text', { x: cx, y: H - 18, 'text-anchor': 'middle' }, s).textContent = mo.label;
      var note = mo.current ? (mo.projected != null ? 'so far' : 'to date') : mo.from ? 'from ' + Number(mo.from.slice(8)) : '';
      if (note && band >= 34) svgEl('text', { x: cx, y: H - 5, 'text-anchor': 'middle', class: 'insref' }, s).textContent = note;
    });
    // Each month's hover area goes on top of its bar, projection and labels,
    // or the marks would take the pointer and the tooltip never open.
    months.forEach(function (mo, i) {
      var hl = svgEl('rect', { x: m.l + i * band + 1, y: m.t - 18, width: Math.max(1, band - 2), height: ph + 18, rx: 4, fill: 'transparent' }, s);
      tipOn(hl, function (e) {
        var rows = [{ label: mo.current ? 'So far' : 'Total', value: mt.fmt(mo.total), color: mt.color }, { label: 'Days counted', value: String(mo.days) }];
        if (mo.projectedText != null) rows.push({ label: 'On pace for', value: mo.projectedText, strong: true }, { why: 'Projected from the last full days; not a measurement.' });
        if (mo.from && !mo.current) rows.push({ why: 'Counted from ' + insightsBucketLabel(mo.from, 'day', false) + ': the range or the history starts there.' });
        showInsightsTip(e, mo.long, rows);
      });
    });
  }

  // A share as it reads at a glance: one decimal under 10%, whole above.
  function pctOf(f) {
    var p = f * 100;
    return (p > 0 && p < 10 ? p.toFixed(1) : Math.round(p)) + '%';
  }

  // One account's bucket-by-bucket bars, on the scale every account in the
  // list shares (max), so a quiet account looks quiet next to a busy one and
  // a lopsided rotation shows at a glance. It carries the page's cursor: the
  // bucket under the pointer is marked on the hero, the calendar and every
  // other account.
  function accountSpark(host, d, r, max, fmt) {
    var W = Math.max(80, host.clientWidth || 200);
    var H = 26;
    var n = d.buckets.length;
    var band = W / Math.max(1, n);
    var bw = band >= 3 ? band - 1 : band;
    var s = svgEl('svg', { class: 'inschart', width: W, height: H, viewBox: '0 0 ' + W + ' ' + H, 'aria-hidden': 'true' }, host);
    paint(svgEl('line', { x1: 0, x2: W, y1: H - 0.5, y2: H - 0.5, 'stroke-width': 1 }, s), null, 'var(--igrid)');
    var path = '';
    r.values.forEach(function (v, i) {
      if (!(v > 0) || !(max > 0)) return;
      var h = Math.max(1, v / max * (H - 2));
      path += 'M' + (i * band).toFixed(1) + ',' + H + 'v' + (-h).toFixed(1) + 'h' + bw.toFixed(1) + 'v' + h.toFixed(1) + 'Z';
    });
    if (path) paint(svgEl('path', { d: path }, s), r.color);
    var column = paint(svgEl('rect', { y: 0, height: H, width: Math.max(1, band) }, s), 'var(--text)');
    column.style.opacity = '0.16';
    column.style.display = 'none';
    ins.charts.push({
      mark: function (i) {
        column.style.display = i == null || i >= n ? 'none' : '';
        if (i != null) column.setAttribute('x', i * band);
      },
    });
    var from = recordedFrom(d);
    var move = function (e) {
      // The row under it has its own tooltip; this one is the bucket's.
      e.stopPropagation();
      var i = bucketAt(e.clientX - s.getBoundingClientRect().left, band, n);
      insightsCursor(i);
      showInsightsTip(e, insightsBucketLabel(d.buckets[i], d.unit, true, spansYears(d)) + (i === n - 1 ? ' (so far)' : ''), i < from
        ? [{ why: 'Before recording began: not idle, not recorded.' }]
        : [{ label: r.label, value: fmt(r.values[i] || 0), color: r.color }]);
    };
    s.addEventListener('pointermove', move);
    s.addEventListener('pointerdown', move);
    s.addEventListener('pointerleave', function (e) { if (e.pointerType === 'touch') return; insightsCursor(null); hideInsightsTip(); });
  }

  // "Where it went": the top rows of breakdownRows as ranked bars of the
  // chosen metric, each with the other metric and the cost of a million of
  // its tokens beside it. Accounts get their own small chart over the range
  // in place of the bar (accountSpark). Hovering a row shows everything
  // known about it.
  function drawBreakdown(host, d, rows, metric) {
    var byCost = metric === 'cost';
    var fmt = byCost ? fmtUsd : fmtTokens;
    var max = rows.reduce(function (x, r) { return Math.max(x, byCost ? r.cost || 0 : r.tokens); }, 0);
    var top = rows.slice(0, INS_BY_ROWS);
    var sparkMax = 0;
    top.forEach(function (r) { (r.values || []).forEach(function (v) { if (v > sparkMax) sparkMax = v; }); });
    var sparks = [];
    if (!rows.length) host.appendChild(el('p', 'hint', 'Nothing in this range.'));
    top.forEach(function (r) {
      var value = byCost ? r.cost : r.tokens;
      var row = el('div', 'insrank' + (value == null ? ' np' : ''));
      var name = el('div', 'n');
      var sw = el('i');
      sw.style.background = r.color;
      name.appendChild(sw);
      var who = el('span');
      var b = el('b', '', r.label);
      b.title = displayText(r.label);
      who.appendChild(b);
      if (r.group) who.appendChild(el('small', '', r.group));
      name.appendChild(who);
      row.appendChild(name);
      if (r.values && d.buckets.length > 1) {
        var sp = el('div', 'sp');
        row.appendChild(sp);
        sparks.push({ host: sp, row: r });
      } else {
        var t = el('div', 't');
        var f = el('i');
        f.style.width = (value != null && max > 0 ? Math.max(0.5, value / max * 100) : 0) + '%';
        f.style.background = r.color;
        t.appendChild(f);
        row.appendChild(t);
      }
      row.appendChild(el('span', 'v', byCost ? (r.cost == null ? 'not priced' : fmtUsd(r.cost)) : fmtTokens(r.tokens)));
      var aux = byCost
        ? fmtTokens(r.tokens) + ' tokens' + (r.perMillion != null ? ' · ' + fmtUsd(r.perMillion) + '/M' : '')
        : (r.share != null ? pctOf(r.share) + ' · ' : '') + (r.cost == null ? 'not priced' : fmtUsd(r.cost));
      row.appendChild(el('span', 'a', aux));
      tipOn(row, function (e) {
        var tip = [
          { label: 'Est. API cost', value: r.cost == null ? 'not priced' : fmtUsd(r.cost) },
          { label: 'Tokens', value: fmtTokens(r.tokens) },
          { label: 'Requests', value: Math.round(r.requests).toLocaleString() },
          { label: 'Per million tokens', value: r.perMillion == null ? '—' : fmtUsd(r.perMillion) },
        ];
        if (r.hit != null) tip.push({ label: 'Cache hit', value: (r.hit * 100).toFixed(1) + '%' });
        if (r.share != null) tip.push({ label: 'Share of the ' + (byCost ? 'cost' : 'tokens'), value: pctOf(r.share), strong: true });
        showInsightsTip(e, r.label + (r.group ? ' · ' + r.group : ''), tip);
      });
      host.appendChild(row);
    });
    // On the page before the small charts go in: each measures its cell.
    sparks.forEach(function (sp) { accountSpark(sp.host, d, sp.row, sparkMax, fmt); });
    if (sparks.length) host.appendChild(el('p', 'hint insmore', 'Each account ' + (d.unit === 'hour' ? 'hour' : 'day') + ' by ' + (d.unit === 'hour' ? 'hour' : 'day') + ', all on one scale.'));
    if (rows.length > INS_BY_ROWS) host.appendChild(el('p', 'hint insmore', (rows.length - INS_BY_ROWS) + ' more in the Table view.'));
  }

  // A row of mutually exclusive buttons inside a card's header. Picking one
  // redraws the page, so the button picked is focused again afterwards.
  function segmented(host, group, options, current, pick) {
    var seg = el('div', 'inseg');
    options.forEach(function (o) {
      var key = 'seg:' + group + ':' + o.key;
      var b = button(o.key === current ? 'sel' : '', o.label, function () { if (o.key === current) return; ins.focus = key; pick(o.key); });
      b.setAttribute('aria-pressed', o.key === current ? 'true' : 'false');
      ins.focusables[key] = b;
      seg.appendChild(b);
    });
    host.appendChild(seg);
  }

  // A chart card with a Table button: every chart can be read as numbers too,
  // which is also what a reader who cannot tell the colours apart falls back
  // on. o.tools adds controls beside the button; o.bare draws into
  // parent without a card of its own (the hero is already one).
  function insightsCard(parent, key, title, sub, draw, table, o) {
    o = o || {};
    var card = el('div', o.bare ? '' : 'card');
    parent.appendChild(card);
    var head = el('div', 'insh');
    var t = el('div');
    t.appendChild(el('b', '', title));
    t.appendChild(el('span', 's', sub));
    head.appendChild(t);
    var tools = el('div', 'instools');
    if (o.tools) o.tools(tools);
    if (table) {
      var tb = button('btn', ins.tables[key] ? 'Chart' : 'Table', function () { ins.tables[key] = !ins.tables[key]; ins.focus = 'table:' + key; renderInsights(); });
      ins.focusables['table:' + key] = tb;
      tools.appendChild(tb);
    }
    head.appendChild(tools);
    card.appendChild(head);
    var body = el('div');
    card.appendChild(body);
    if (!table || !ins.tables[key]) { draw(body); return card; }
    var spec = table();
    var wrap = el('div', 'instv');
    var tbl = el('table');
    var hr = el('tr');
    spec.cols.forEach(function (c, i) { hr.appendChild(el('th', i ? 'num' : '', c)); });
    tbl.appendChild(hr);
    spec.rows.forEach(function (r) {
      var tr = el('tr');
      r.forEach(function (c, i) { tr.appendChild(el('td', i ? 'num' : '', c)); });
      tbl.appendChild(tr);
    });
    wrap.appendChild(tbl);
    body.appendChild(wrap);
    return card;
  }

  // The four figures across the top: the estimated cost and the tokens, each
  // a tab that picks the metric every chart draws, then the requests, then
  // where the one picked is heading. The first three carry a small chart of
  // the range, so a figure is read against its own shape.
  function kpiTiles(parent, d, metric) {
    var heads = el('div', 'insheads');
    // In the page before the small charts go in: each measures its cell.
    parent.appendChild(heads);
    var from = recordedFrom(d);
    ['cost', 'tokens'].forEach(function (k) {
      var h = insightsHeadline(d, k);
      var mt = INS_METRICS[k];
      // A cost with no estimate (costEstimated) has no tab to pick.
      var can = k === 'tokens' || costEstimated(d);
      var b = el(can ? 'button' : 'div', 'inshead' + (k === metric ? ' sel' : ''));
      heads.appendChild(b);
      b.style.cssText = '--hc: ' + mt.color;
      if (can) {
        b.type = 'button';
        b.setAttribute('aria-pressed', k === metric ? 'true' : 'false');
        b.title = 'Draw the ' + (k === 'cost' ? 'estimated API cost' : 'tokens') + ' on every chart';
        b.addEventListener('click', function () {
          if (ins.metric === k) return;
          ins.metric = k;
          localStorage.setItem(INS_METRIC_KEY, k);
          ins.focus = 'metric:' + k;
          renderInsights();
        });
        ins.focusables['metric:' + k] = b;
      }
      var l = el('span', 'l');
      l.appendChild(el('i'));
      l.appendChild(el('span', '', h.label));
      b.appendChild(l);
      b.appendChild(el('span', 'v', h.text));
      var dl = el('span', 'd');
      if (h.change) dl.appendChild(el('span', 'inspill', h.change));
      dl.appendChild(el('span', '', h.vs));
      b.appendChild(dl);
      // The tokens' note is the request count, which has a tile of its own.
      if (h.note && k !== 'tokens') b.appendChild(el('span', 'n', h.note));
      var sp = el('span', 'kspark');
      b.appendChild(sp);
      if (can) kpiSpark(sp, d, insightsTotals(d, k), mt.color, from);
    });
    var t = d.totals || {};
    var reqs = t.requests || 0;
    var rc = d.previous ? insightsChange(reqs, d.previous.requests || 0, d.range) : null;
    var rq = el('div', 'inshead insreq');
    heads.appendChild(rq);
    rq.style.cssText = '--hc: var(--is3)';
    var rl = el('span', 'l');
    rl.appendChild(el('i'));
    rl.appendChild(el('span', '', 'Requests'));
    rq.appendChild(rl);
    rq.appendChild(el('span', 'v', Math.round(reqs).toLocaleString('en-US')));
    var rd = el('span', 'd');
    if (rc && rc.pill) rd.appendChild(el('span', 'inspill', rc.pill));
    rd.appendChild(el('span', '', rc ? rc.vs : 'every response that reported usage'));
    rq.appendChild(rd);
    var rs = el('span', 'kspark');
    rq.appendChild(rs);
    kpiSpark(rs, d, d.requests || [], 'var(--is3)', from);
    var pace = insightsPace(d, metric);
    var pc = el('div', 'inshead inspace');
    pc.style.cssText = '--hc: ' + INS_METRICS[metric].color;
    var pl = el('span', 'l');
    pl.appendChild(el('span', '', pace ? pace.label : 'Pace'));
    if (pace && pace.kind !== 'peak') pl.appendChild(el('span', 'insproj', 'projected'));
    pc.appendChild(pl);
    pc.appendChild(el('span', 'v', pace ? pace.text : '—'));
    pc.appendChild(el('span', 'd', pace ? pace.sub : d.unit === 'hour' ? 'nothing spent in these hours' : 'needs a full day on record'));
    if (pace && pace.against) pc.appendChild(el('span', 'd', pace.against));
    if (pace) {
      var how = el('span', 'n', pace.how);
      pc.appendChild(how);
    }
    heads.appendChild(pc);
  }

  // A figure's shape over the range: a line with a soft fill, the bucket still
  // filling drawn open, and buckets from before recording began left out.
  function kpiSpark(host, d, values, color, from) {
    var n = values.length;
    if (n < 2) return;
    var W = Math.max(80, host.clientWidth || 200);
    var H = 40;
    var max = 0;
    values.forEach(function (v, i) { if (i >= from && v > max) max = v; });
    if (!(max > 0)) return;
    var s = svgEl('svg', { class: 'inschart', width: W, height: H, viewBox: '0 0 ' + W + ' ' + H, 'aria-hidden': 'true' }, host);
    var X = function (i) { return i / (n - 1) * (W - 4) + 2; };
    var Y = function (v) { return H - 3 - (v / max) * (H - 9); };
    var line = '';
    var first = -1;
    values.forEach(function (v, i) {
      if (i < from) return;
      if (first < 0) first = i;
      line += (line ? 'L' : 'M') + X(i).toFixed(1) + ',' + Y(v || 0).toFixed(1);
    });
    if (first < 0) return;
    var area = svgEl('path', { d: line + 'L' + X(n - 1).toFixed(1) + ',' + H + 'L' + X(first).toFixed(1) + ',' + H + 'Z' }, s);
    paint(area, color);
    area.style.opacity = '0.14';
    paint(svgEl('path', { d: line, fill: 'none', 'stroke-width': 1.6, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }, s), null, color);
    var last = svgEl('circle', { cx: X(n - 1).toFixed(1), cy: Y(values[n - 1] || 0).toFixed(1), r: 2.6 }, s);
    paint(last, color);
  }

  // The toolbar's right-hand note: how old what is drawn is, or which linked
  // machines are still being read. Rewritten by every status poll, which is
  // what keeps the age honest without redrawing the charts.
  function insightsStamp() {
    var node = document.getElementById('insStamp');
    if (!node) return;
    var d = ins.data;
    var text = '';
    var busy = false;
    if (d && d.since != null && !ins.missing) {
      var waiting = d.scope === 'all' && Array.isArray(d.instances) ? d.instances.filter(function (m) { return m.state === 'pending'; }) : [];
      if (waiting.length) {
        busy = true;
        text = 'Reading ' + waiting.map(function (m) { return m.name; }).join(', ') + '…';
      } else if (ins.okAt) {
        var secs = Math.max(0, Math.round((Date.now() - ins.okAt) / 1000));
        text = secs < 5 ? 'Up to date' : 'Updated ' + (secs < 60 ? secs + 's' : Math.round(secs / 60) + ' min') + ' ago';
      }
    }
    node.textContent = displayText(text);
    node.className = 'insstamp' + (busy ? ' busy' : '');
  }

  // Grey blocks where the four figures and the two cards will be, at their
  // size, so the real page lands without shifting anything.
  function insightsSkeleton(body) {
    body.setAttribute('aria-busy', 'true');
    var tiles = el('div', 'insheads insskel');
    for (var i = 0; i < 4; i++) tiles.appendChild(el('div', 'insbone'));
    body.appendChild(tiles);
    var main = el('div', 'insmain insskel');
    main.appendChild(el('div', 'insbone inschartcard'));
    main.appendChild(el('div', 'insbone insside'));
    body.appendChild(main);
  }

  // What the page was last drawn against: whether it could measure itself, and
  // the accounts the account split colours by. The status poll redraws when
  // either changes, rather than on every poll, which would drop a tooltip
  // being read.
  function insightsDrawnKey() {
    var body = document.getElementById('insBody');
    var accounts = (lastStatus && lastStatus.accounts) || [];
    return (body.clientWidth > 0 ? 'w' : '-') + '|' + accounts.map(function (a) { return accountGroup(a) + '/' + a.name; }).join('|');
  }

  // Every redraw rebuilds the page's controls, so the one a keyboard user just
  // pressed (ins.focus, a key in ins.focusables) is focused again afterwards,
  // as the legend rows already are.
  function renderInsights() {
    // A redraw nobody asked for (a resize, the minute's refresh, a status
    // change) keeps the focus where it was, if it was on one of these controls.
    var active = typeof document !== 'undefined' ? document.activeElement : null;
    if (!ins.focus && active) for (var k in ins.focusables) if (ins.focusables[k] === active) { ins.focus = k; break; }
    ins.focusables = Object.create(null);
    // drawInsights empties the body before it fills it again, and the charts
    // read its width part-way through. That layout sees a short page, and the
    // browser pulls the scroll position up to fit. Holding the old height
    // until the new content is in keeps the reader where they were.
    var body = document.getElementById('insBody');
    var held = typeof body.offsetHeight === 'number' && body.offsetHeight > 0;
    if (held) body.style.minHeight = body.offsetHeight + 'px';
    drawInsights();
    if (held) body.style.minHeight = '';
    var again = ins.focus ? ins.focusables[ins.focus] : null;
    ins.focus = null;
    // Without preventScroll, focusing the rebuilt control scrolls it into
    // view: a resize or a refresh would throw a reader further down the page
    // back up to the control they last pressed.
    if (again && again.focus) again.focus({ preventScroll: true });
  }

  function drawInsights() {
    hideInsightsTip();
    ins.charts = [];
    ins.drawn = insightsDrawnKey();
    var note = document.getElementById('insNote');
    var body = document.getElementById('insBody');
    var d = ins.data;
    var msg = ins.missing ? 'This instance runs an older proxy that keeps no usage history. Update it to see Insights.'
      : ins.error ? 'Could not load insights: ' + ins.error
      : !d ? null
      : d.since == null ? 'Nothing recorded yet. Insights fill in as requests go through the proxy, starting with the first one this version serves.'
      : null;
    note.textContent = displayText(msg || '');
    note.style.display = msg ? '' : 'none';
    body.textContent = '';
    body.removeAttribute('aria-busy');
    body.style.opacity = ins.pending ? '0.55' : '';
    insightsStamp();
    if (!d || ins.missing || d.since == null) {
      // The page's own outline stands in while the first reply is out, so
      // nothing moves when it lands.
      if (!d && !ins.missing && !ins.error) insightsSkeleton(body);
      return;
    }
    var accounts = (lastStatus && lastStatus.accounts) || [];
    var metric = insightsMetric(d);
    var mt = INS_METRICS[metric];
    var other = metric === 'cost' ? 'tokens' : 'cost';
    var ot = INS_METRICS[other];
    var yrs = spansYears(d);
    var when = function (b) { return insightsBucketLabel(b, d.unit, true, yrs); };
    // A table row for the bucket still filling says so, as its tooltip does.
    var whenAt = function (b, i) { return when(b) + (i === d.buckets.length - 1 ? ' (so far)' : ''); };
    var num = function (v) { return Math.round(v).toLocaleString(); };
    var rangeText = insightsRangeText(d.range);
    var hourly = d.unit === 'hour';
    var perBucket = hourly ? 'per hour' : 'per day';
    var values = insightsTotals(d, metric) || [];
    var otherValues = insightsTotals(d, other);
    var fleet = d.scope === 'all';
    var from = recordedFrom(d);

    // A machine that could not be counted is said first: every figure below
    // is short by it.
    var missed = fleet ? fleetMissingText(d) : null;
    if (missed) body.appendChild(el('p', 'insnotice', missed));

    // The four figures, then the chosen one over time beside where it went.
    kpiTiles(body, d, metric);
    var imported = importedText(d);
    if (imported) body.appendChild(el('p', 'sub', imported));
    if (hourly) drawHours(body, d, from);
    var main = el('div', 'insmain');
    body.appendChild(main);
    var splitKey = insightsSplit();
    var split = INS_SPLITS.filter(function (o) { return o.key === splitKey; })[0];
    var series = insightsSeries(d, splitKey, accounts, metric);
    // Token types and machines have no cost of their own per bucket, nor
    // does a proxy too old to send it: those draw the total in one colour.
    var oneTotal = !series.length;
    if (oneTotal) series = [{ key: metric, label: mt.name, color: mt.color, values: values, total: values.reduce(function (x, y) { return x + y; }, 0) }];
    // Only the series this split and range have can be hidden, and never all
    // of them: the chart, its legend and the panels under it agree on which.
    var keys = series.map(function (sr) { return sr.key; });
    Object.keys(ins.hidden).forEach(function (k) { if (keys.indexOf(k) < 0) delete ins.hidden[k]; });
    if (keys.length && keys.every(function (k) { return ins.hidden[k]; })) ins.hidden = Object.create(null);
    var anyHidden = keys.some(function (k) { return ins.hidden[k]; });
    if (metric === 'cost' && !oneTotal) {
      var tokenTotals = Object.create(null);
      insightsSeries(d, splitKey, accounts).forEach(function (sr) { tokenTotals[sr.key] = sr.total; });
      series.forEach(function (sr) { sr.unpriced = !(sr.total > 0) && tokenTotals[sr.key] > 0; });
    }
    var running = ins.view === 'total';
    var heroTitle = running ? 'Running total of the ' + (metric === 'cost' ? 'estimated API cost' : 'tokens')
      : (metric === 'cost' ? 'Estimated API cost ' : 'Tokens ') + perBucket;
    var heroSub = (oneTotal ? (splitKey === 'provider' || splitKey === 'account' ? 'one total' : 'one total: ' + split.text + 's have no cost of their own')
      : 'stacked by ' + split.text + (series.length > 1 ? ' · click a row to hide it' : '')) + ' · ' + rangeText;
    var prevTotal = metric === 'cost' ? (d.cost ? d.cost.previous : null)
      : d.previous ? d.previous.input + d.previous.output + d.previous.cacheRead + d.previous.cacheWrite : null;
    // With every priced series hidden, what is left has no cost to draw: no
    // trend (it would read "$0") and a note in the plot instead of bars.
    var nonePriced = metric === 'cost' && series.length > 0 && series.every(function (sr) { return ins.hidden[sr.key] || sr.unpriced; });
    // The trend follows the series shown, so hiding one takes it out of the line too.
    var shownSum = values.map(function (_, i) { return series.reduce(function (x, sr) { return x + (ins.hidden[sr.key] ? 0 : sr.values[i] || 0); }, 0); });
    insightsCard(main, 'hero', heroTitle, heroSub, function (host) {
      var narrow = (host.clientWidth || 600) < 520;
      drawHero(host, d, series, {
        view: running ? 'total' : 'daily', height: narrow ? 210 : (host.clientWidth || 0) >= 640 ? 340 : 280, name: heroTitle, fmt: mt.fmt, axis: mt.axis,
        from: from, trend: nonePriced ? null : insightsTrend(shownSum, d.unit, from), note: nonePriced ? 'not priced' : null,
        // The period before, as one figure: only against everything, not a part of it.
        ref: prevTotal != null && prevTotal > 0 && !anyHidden ? { value: prevTotal, label: 'previous ' + (hourly ? '24 hours' : parseInt(d.range, 10) + ' days') + ': ' + mt.fmt(prevTotal) } : null,
        other: otherValues, otherName: ot.name + (anyHidden ? ' (all series)' : ''), otherFmt: ot.fmt,
      });
      legendTable(host, series, mt.fmt, from);
    }, function () {
      // The numbers of the view picked: a running total reads as one, and a
      // bucket from before recording began or a series with no price says so.
      var view = function (vals) { return running ? runningTotals(vals) : vals; };
      var many = series.length > 1;
      var cells = series.map(function (sr) { return view(sr.values); });
      var tot = view(values);
      var oth = otherValues ? view(otherValues) : null;
      var suffix = running ? ' (running total)' : '';
      var allUnpriced = series.every(function (sr) { return sr.unpriced; });
      return {
        cols: ['When'].concat(many ? series.map(function (sr) { return sr.label + suffix; }) : [], [mt.name + suffix], oth ? [ot.name + suffix] : []),
        rows: d.buckets.map(function (b, i) {
          if (i < from) return [whenAt(b, i)].concat(many ? series.map(function () { return 'not recorded'; }) : [], ['not recorded'], oth ? ['not recorded'] : []);
          return [whenAt(b, i)].concat(many ? series.map(function (sr, k) { return sr.unpriced ? 'not priced' : mt.fmt(cells[k][i] || 0); }) : [],
            [allUnpriced ? 'not priced' : mt.fmt(tot[i])], oth ? [ot.fmt(oth[i])] : []);
        }).reverse(),
      };
    }, { tools: function (tools) {
      // The split belongs to this chart alone, so it sits on the chart.
      var splits = INS_SPLITS.filter(function (o) { return !o.fleet || fleet; });
      segmented(tools, 'split', splits, splitKey, function (k) { ins.split = k; renderInsights(); });
      segmented(tools, 'view', [{ key: 'daily', label: hourly ? 'Per hour' : 'Per day' }, { key: 'total', label: 'Running total' }], running ? 'total' : 'daily', function (k) { ins.view = k; renderInsights(); });
    } }).className += ' inschartcard';

    // Where it went: by model, account, provider or machine.
    var byOpts = INS_BY.filter(function (o) { return !o.fleet || fleet; });
    var by = byOpts.some(function (o) { return o.key === ins.by; }) ? ins.by : 'model';
    var rows = breakdownRows(d, by, metric);
    var unpriced = d.cost && d.cost.unpricedTokens > 0 ? ' · ' + fmtTokens(d.cost.unpricedTokens) + ' tokens not priced' : '';
    insightsCard(main, 'by', 'Where it went', (metric === 'cost' ? 'estimated API cost' : 'tokens') + ', ' + rangeText + (metric === 'cost' ? unpriced : ''), function (host) {
      drawBreakdown(host, d, rows, metric);
    }, function () {
      return { cols: [byOpts.filter(function (o) { return o.key === by; })[0].label.replace(/s$/, ''), 'Requests', 'Tokens', 'Est. API cost', 'Per million', 'Cache hit', 'Share'],
        rows: rows.map(function (r) {
          return [r.label + (r.group ? ' (' + r.group + ')' : ''), num(r.requests), num(r.tokens), r.cost == null ? 'not priced' : fmtUsd(r.cost),
            r.perMillion == null ? '—' : fmtUsd(r.perMillion), r.hit == null ? '—' : (r.hit * 100).toFixed(1) + '%', r.share == null ? '—' : pctOf(r.share)];
        }) };
    }, { tools: function (tools) {
      segmented(tools, 'by', byOpts, by, function (k) { ins.by = k; renderInsights(); });
    } }).className += ' insside';

    // By day and by month: patterns over weeks and months, or one line saying
    // what they need (calendarNote).
    var calNote = calendarNote(d);
    if (calNote) {
      body.appendChild(el('p', 'hint insshort', calNote));
    } else {
      var months = monthTotals(d, metric);
      var showMonths = months.length > 1 || (months.length === 1 && months[0].projected != null);
      var row = el('div', 'insgrid' + (showMonths ? '' : ' one'));
      body.appendChild(row);
      insightsCard(row, 'calendar', 'By day', (metric === 'cost' ? 'estimated API cost' : 'tokens') + ' each day, ' + rangeText + ' · shaded by quarter of active days', function (host) {
        drawCalendar(host, d, values, mt);
      }, function () {
        return { cols: ['Day', mt.name].concat(otherValues ? [ot.name] : []),
          rows: d.buckets.map(function (b, i) { return [whenAt(b, i), i < from ? 'not recorded' : mt.fmt(values[i])].concat(otherValues ? [i < from ? '' : ot.fmt(otherValues[i])] : []); }).reverse() };
      });
      if (showMonths) {
        insightsCard(row, 'months', 'By month', 'calendar months in the range' + (months[months.length - 1].projected != null ? ' · dashed: projected' : ''), function (host) {
          drawMonths(host, months, mt);
        }, function () {
          return { cols: ['Month', mt.name, 'Days counted', 'On pace for'],
            rows: months.slice().reverse().map(function (mo) {
              return [mo.long + (mo.from && !mo.current ? ' (from ' + insightsBucketLabel(mo.from, 'day', false) + ')' : ''), mt.fmt(mo.total), String(mo.days), mo.projectedText == null ? '' : mo.projectedText + ' (projected)'];
            }) };
        });
      }
    }

  }

  var seatFilter = 'all';
  var warningKey = 'teamrouter-warning-' + peer;
  var warningPercent = Number(localStorage.getItem(warningKey)) || 80;
  var notifyKey = warningKey + '-notify';
  var notified = '';
  function byId(id) { return document.getElementById(id); }

  function track(fraction, tone) {
    var bar = el('div', 'trackUsed');
    var fill = el('i', tone);
    fill.style.width = (100 * fraction) + '%';
    bar.appendChild(fill);
    return bar;
  }

  function usedMeter(m) {
    var cell = el('div');
    if (parseTs(m.resetAt) <= Date.now()) {
      cell.appendChild(el('span', '', m.label + ' · ' + WINDOW_RESET_TEXT));
      return cell;
    }
    cell.appendChild(el('span', '', m.label + ' · ' + (m.used == null ? m.note || 'Unknown' : pctText(m.used) + ' used')));
    if (m.used != null) cell.appendChild(track(m.used, m.used >= 1 ? 'spent' : m.used >= warningPercent / 100 ? 'hot' : ''));
    var reset = resetText(m.resetAt);
    if (reset) cell.appendChild(el('small', '', reset));
    return cell;
  }

  function renderReturns(plan) {
    var total = plan.days.reduce(function (a, b) { return a + b; }, 0);
    byId('returnCount').textContent = String(total);
    var bars = byId('returnBars');
    bars.textContent = '';
    plan.days.forEach(function (n, i) {
      var row = el('div', 'dayLine');
      row.appendChild(el('span', '', ['Next 24h', '24–48h', '48–72h'][i]));
      row.appendChild(track(n / Math.max(1, total), ''));
      row.appendChild(el('b', '', String(n)));
      bars.appendChild(row);
    });
    byId('returnHint').textContent = 'Estimated from shared limits. ' + (plan.unknown ? plan.unknown + ' without a confirmed return time.' : 'Each account counts once.');
    var list = byId('resetList');
    list.textContent = '';
    if (!plan.resets.length) list.appendChild(el('p', '', 'No upcoming reset reported. Check Limits for quota readings.'));
    plan.resets.slice(0, 4).forEach(function (r) {
      var line = el('div', 'resetLine');
      var label = el('span', '', r.name + ' · ' + r.label);
      label.title = label.textContent;
      line.appendChild(label);
      line.appendChild(el('b', '', fmtUntil((r.at - Date.now()) / 1000) + ' · ' + fmtClock(r.at)));
      list.appendChild(line);
    });
    byId('lowSeats').textContent = 'Low on 5-hour · ' + plan.low;
    byId('lowSeats').title = 'At least ' + warningPercent + '% used';
    byId('allSeats').textContent = 'All · ' + plan.enabled;
    byId('backSeats').textContent = 'Back in 72h · ' + total;
    ['all', 'low', 'back'].forEach(function (key) { byId(key + 'Seats').setAttribute('aria-pressed', String(seatFilter === key)); });
    var box = byId('watchRows');
    box.textContent = '';
    var rows = plan.rows.filter(function (r) { return seatFilter === 'low' ? r.short : seatFilter === 'back' ? r.back && r.back <= Date.now() + 72 * 3600000 : true; });
    if (!rows.length) box.appendChild(el('small', '', plan.enabled ? 'No accounts match this filter.' : 'No enabled accounts. Add or enable one under Accounts.'));
    rows.forEach(function (r) {
      var a = r.account;
      var row = el('div', 'seat');
      var who = el('div');
      who.appendChild(el('b', '', a.name));
      who.appendChild(el('small', '', [groupLabel(accountGroup(a)), a.type === 'apikey' ? 'API key' : a.plan].filter(Boolean).join(' · ')));
      row.appendChild(who);
      var q = a.quota || {};
      var backend = backendQuotaRows(q.backend, Date.now());
      if (q.backend && !r.meters.some(function (m) { return m.used != null; })) {
        var details = el('div', 'backendReading');
        if (!backend.rows.length || (q.backend.text && !q.backend.windows)) details.appendChild(el('span', '', backend.text || q.backend.text || 'No current reading'));
        backend.rows.forEach(function (m) { details.appendChild(usedMeter(quotaMeter(m.label, m.utilization, m.resetAt))); });
        row.appendChild(details);
      } else {
        r.meters.slice(0, 2).forEach(function (m) { row.appendChild(usedMeter(m)); });
      }
      var state = el('div', 'state');
      state.appendChild(el('b', r.label === 'Active' ? 'ready' : r.label === 'Standby' ? '' : 'caution', r.label));
      var why = r.back ? 'Back ' + fmtClock(r.back) : a.unavailable ? accountStatusText(a) : a.pausedUntil ? 'Resumes ' + fmtClock(parseTs(a.pausedUntil)) : '';
      if (a.paced) why += ' · ' + a.paced + ' paced';
      if (why) state.appendChild(el('small', '', why));
      row.appendChild(state);
      if (r.models.length || r.meters.length > 2) {
        var caps = el('div', 'modelCaps');
        r.meters.slice(2).forEach(function (m) { caps.appendChild(usedMeter(m)); });
        r.models.forEach(function (m) { caps.appendChild(usedMeter(quotaMeter(m.label + ' weekly', m.utilization, m.resetAt))); });
        row.appendChild(caps);
      }
      box.appendChild(row);
    });
  }

  function renderPulse(s, plan) {
    var server = s.server || {};
    byId('health').textContent = '● Running';
    byId('health').className = '';
    byId('address').textContent = [server.host && server.port ? server.host + ':' + server.port : '', server.version ? 'v' + server.version : '',
      server.uptimeSeconds != null ? 'Up ' + fmtIn(server.uptimeSeconds) : ''].filter(Boolean).join(' · ');
    var sessions = s.sessions || {};
    var names = Object.keys(s.currentAccounts || {}).map(function (provider) {
      return providerLabel(provider) + ' · ' + (s.currentAccounts[provider] || 'none');
    }).join(' / ');
    byId('activeNames').textContent = displayText(names || s.currentAccount || '');
    byId('activeNames').title = displayText(names + ' · Open session assignments');
    byId('liveAgents').textContent = sessions.agents != null ? sessions.agents + ' sessions' : (sessions.active || 0) + ' conversations';
    byId('liveRate').textContent = (s.requestsPerMinute == null ? '—' : s.requestsPerMinute) + ' req/min';
    byId('liveQueue').textContent = (s.accounts || []).reduce(function (n, a) { return n + (a.paced || 0); }, 0) + ' paced';
    var alert = byId('attention');
    var issues = problems(s);
    var warning = plan.near ? (plan.near === plan.enabled ? 'All accounts' : plan.near + ' of ' + plan.enabled + ' accounts') + ' near limit · ' + plan.low + ' low on 5-hour quota' : '';
    var last = s.lastWarning;
    alert.className = issues.length || warning || last ? 'warn' : '';
    alert.href = issues.length ? '#problems' : warning ? '#overview' : last ? '#logs' : '#quota';
    var recent = last ? 'Last warning · ' + logTime(last.at) + ' · ' + last.type + (last.status ? ' HTTP ' + last.status : '') + (last.account ? ' · ' + last.account : '') : '';
    alert.textContent = displayText([issues.length ? issues[0].text : warning, recent].filter(Boolean).join(' / ') || 'No current alerts');
    alert.title = alert.textContent;
    if (warning && warning !== notified && localStorage.getItem(notifyKey) === 'on' && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      try { new Notification('TeamRouter quota', { body: warning }); } catch (e) { /* the in-page alert stays visible */ }
    }
    notified = warning;
  }

  function saveDashboardSetting(body, btn) {
    btn.disabled = true;
    fetch(at('/teamclaude/dashboard-setting'), { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': localStorage.getItem(KEY) || '' }, body: JSON.stringify(body) })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (!j.ok) { note('error', j.error || 'Setting refused'); return; }
        note('ok', 'Saved and applied.');
        poll();
      }).catch(function () { note('error', 'Could not confirm the change. Check the proxy connection.'); })
      .finally(function () { btn.disabled = false; });
  }

  // Keep the original values in memory so editing a masked rule never
  // saves its display labels as account names.
  var ruleOriginals = new Map();
  function ruleField(id, values) {
    byId(id).value = values.map(function (value) {
      var label = displayText(value);
      if (label !== value) ruleOriginals.set(label, value);
      return label;
    }).join(', ');
  }

  function renderControls(s) {
    var settings = s.dashboardSettings;
    byId('operatorControls').style.display = byId('ruleControls').style.display = settings ? '' : 'none';
    if (!settings) return;
    byId('storagePaths').textContent = displayText('Config · ' + settings.configPath + '   /   State · ' + settings.statePath);
    byId('mcpCurrent').textContent = 'Current mode · ' + settings.mcp;
    byId('paceCurrent').textContent = 'Pacing · ' + (s.pacing ? 'on' : 'off');
    var rules = byId('ruleList');
    var revision = JSON.stringify(settings.rules);
    if (revision === rules.datasetRevision) return;
    rules.datasetRevision = revision;
    rules.textContent = '';
    (settings.rules || []).forEach(function (r) {
      var row = el('div', 'setting');
      row.appendChild(el('span', '', r.name + ' · ' + [].concat(r.match).join(', ') + ' → ' + ((r.accounts || []).join(', ') || 'All accounts')));
      row.appendChild(button('btn', 'Edit', function () {
        ruleOriginals.clear();
        ruleField('ruleName', [r.name]);
        ruleField('ruleMatch', [].concat(r.match));
        ruleField('ruleAccounts', r.accounts || []);
        byId('ruleName').focus();
      }));
      var remove = button('btn', 'Remove rule', function () {
        if (confirm('Remove model rule ' + displayText(r.name) + '?')) saveDashboardSetting({ setting: 'removeRule', name: r.name }, remove);
      });
      row.appendChild(remove);
      rules.appendChild(row);
    });
  }

  function renderRotations() {
    var box = byId('rotationList');
    box.textContent = '';
    var rows = logState.events.filter(function (e) { return e.kind === 'rotation' || e.type === 'switch'; }).slice(-30).reverse();
    if (!rows.length) box.appendChild(el('p', 'sub', logsRefused ? 'This key cannot read rotation history.'
      : logError ? 'Could not read rotations. Check the proxy connection.' : logsRead ? 'No rotations in the loaded log.' : 'Loading rotations…'));
    rows.forEach(function (e) {
      var line = el('div', 'setting');
      line.appendChild(el('b', '', logTime(e.at) + ' · ' + (e.account || 'Pool')));
      line.appendChild(el('span', '', [e.message, e.reason].filter(Boolean).join(' · ')));
      box.appendChild(line);
    });
  }

  ['all', 'low', 'back'].forEach(function (key) {
    byId(key + 'Seats').addEventListener('click', function () {
      seatFilter = key;
      if (lastStatus) renderReturns(resetPlan(lastStatus, Date.now(), warningPercent / 100));
    });
  });
  byId('warnAt').value = String(warningPercent);
  byId('warnSave').addEventListener('click', function () {
    var n = Number(byId('warnAt').value);
    if (!Number.isInteger(n) || n < 1 || n > 100) { note('error', 'Enter a whole percentage from 1 to 100.'); return; }
    warningPercent = n;
    localStorage.setItem(warningKey, String(n));
    if (lastStatus) render(lastStatus);
    note('ok', 'Warning level saved in this browser.');
  });
  function notifyLabel() { byId('notifyToggle').textContent = localStorage.getItem(notifyKey) === 'on' ? 'Disable notifications' : 'Enable notifications'; }
  notifyLabel();
  byId('notifyToggle').addEventListener('click', function () {
    if (localStorage.getItem(notifyKey) === 'on') { localStorage.removeItem(notifyKey); notifyLabel(); return; }
    if (typeof Notification === 'undefined') { note('error', 'This browser needs notification support and a secure connection.'); return; }
    Notification.requestPermission().then(function (permission) {
      if (permission === 'granted') { localStorage.setItem(notifyKey, 'on'); notified = ''; notifyLabel(); }
      else note('error', 'Notifications are blocked in this browser.');
    });
  });
  byId('mcpSave').addEventListener('click', function () {
    var mode = byId('mcpMode').value;
    if (!mode || (mode === 'full' && !confirm('Allow MCP agents to switch accounts and change proxy settings?'))) return;
    saveDashboardSetting({ setting: 'mcp', value: mode }, this);
  });
  byId('paceSave').addEventListener('click', function () {
    if (lastStatus) saveDashboardSetting({ setting: 'pacing', value: !lastStatus.pacing }, this);
  });
  byId('ruleSave').addEventListener('click', function () {
    function original(v) { return ruleOriginals.get(v) || v; }
    function values(id) { return byId(id).value.split(',').map(function (v) { return original(v.trim()); }).filter(Boolean); }
    saveDashboardSetting({ setting: 'rule', name: original(byId('ruleName').value), match: values('ruleMatch'), accounts: values('ruleAccounts') }, this);
  });
  byId('logDownload').addEventListener('click', function () {
    var events = filterLogEvents((logFrozen || logState).events, logFilters).map(function (e) {
      var event = { at: e.at, kind: e.kind, type: e.type, provider: e.provider, account: e.account, model: e.model, status: e.status, ms: e.ms };
      Object.keys(event).forEach(function (k) { if (typeof event[k] === 'string') event[k] = displayText(event[k]); });
      return event;
    });
    var url = URL.createObjectURL(new Blob([JSON.stringify(events, null, 2)], { type: 'application/json' }));
    var link = el('a');
    link.href = url;
    link.download = 'teamrouter-events.json';
    link.click();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  });

  function render(s) {
    lastStatus = s;
    var plan = resetPlan(s, Date.now(), warningPercent / 100);
    if (hmReachable) renderPulse(s, plan);
    renderAgentAccess(s);
    renderControls(s);
    // The poll owns the threshold field except while it is being typed into:
    // rewriting it every POLL_MS would delete the operator's half-entered
    // number under the cursor. It also means a change made from the CLI, the
    // TUI or another browser shows up here without a refresh.
    var thrInput = document.getElementById('thrVal');
    if (document.activeElement !== thrInput) thrInput.value = thresholdPercentText(s.switchThreshold);
    // Kept visible read-only: the number still tells a client where the fleet switches.
    var canThreshold = callerCan(s.caller, '/teamclaude/threshold');
    thrInput.disabled = !canThreshold;
    document.getElementById('thrSet').style.display = canThreshold ? '' : 'none';
    // Rebuilt from the status unless it is open or saving, like the threshold
    // field, so a change made from the CLI or the TUI shows up here without a
    // refresh.
    var probeSel = document.getElementById('probeEvery');
    // ponytail: a status read that started before a save and lands after it
    // still shows the old interval until the next poll; cosmetic, nothing is lost.
    if (document.activeElement !== probeSel && !probeSaving) {
      var probeSecs = (s.probe || {}).intervalSeconds || 0;
      probeSel.textContent = '';
      probeIntervalOptions(probeSecs).forEach(function (o) {
        var opt = el('option', '', o.label);
        opt.value = String(o.value);
        probeSel.appendChild(opt);
      });
      probeSel.value = String(probeSecs);
    }
    probeSel.disabled = !callerCan(s.caller, '/teamclaude/probe-interval');
    // Like the threshold field. A proxy too old to send the cut-off has no
    // row for it: there is nothing it could save to.
    var hasOsp = typeof s.outsideSpendHidePercent === 'number';
    document.getElementById('ospRow').style.display = hasOsp ? '' : 'none';
    var ospInput = document.getElementById('ospVal');
    if (hasOsp && document.activeElement !== ospInput) ospInput.value = String(s.outsideSpendHidePercent);
    var canOsp = callerCan(s.caller, '/teamclaude/outside-spend-hide');
    ospInput.disabled = !canOsp;
    document.getElementById('ospSet').style.display = canOsp ? '' : 'none';
    // Only the operator is told the name, and a proxy too old to have one
    // says nothing, so the row is there only when there is a name to change.
    var inst = s.instance;
    document.getElementById('nameRow').style.display = inst ? '' : 'none';
    var nameInput = document.getElementById('nameVal');
    if (inst && document.activeElement !== nameInput) {
      nameInput.value = inst.custom ? inst.name : '';
      nameInput.placeholder = inst.host || '';
    }
    // Only the operator is told whether a password is set; the row is for them.
    var hasPw = s.dashboardLogin !== undefined && callerCan(s.caller, '/teamclaude/dashboard-login');
    document.getElementById('pwRow').style.display = hasPw ? '' : 'none';
    if (hasPw) {
      document.getElementById('pwOff').style.display = s.dashboardLogin ? '' : 'none';
      document.getElementById('pwTag').textContent = s.dashboardLogin
        ? 'On for ' + displayText(s.dashboardLogin) + '. Enter a username and a new password to change it.'
        : 'Sign in from another machine with a username and password instead of the proxy key. Saved to the config file as a hash.';
      var pwUser = document.getElementById('pwSetUser');
      if (document.activeElement !== pwUser && !pwUser.value) pwUser.value = displayText(s.dashboardLogin || '');
    }
    // A proxy too old to say its address has no row for it either.
    var hasAddr = !!inst && typeof inst.address === 'string';
    document.getElementById('addrRow').style.display = hasAddr ? '' : 'none';
    var addrInput = document.getElementById('addrVal');
    if (hasAddr && !statusAddrStale) {
      if (document.activeElement !== addrInput) addrInput.value = inst.address;
      // Set from a reload or another browser: the link must not keep the old one.
      useInstanceAddress(inst.address);
    }
    var notice = callerNotice(s.caller);
    document.getElementById('callerText').textContent = displayText(notice || '');
    document.getElementById('caller').style.display = notice ? 'block' : 'none';
    var sess = s.sessions || {};
    var up = s.server && s.server.uptimeSeconds != null ? 'up ' + fmtIn(s.server.uptimeSeconds) : '';
    var sum = document.getElementById('summary');
    sum.textContent = '';
    var currentAccounts = s.currentAccounts || null;
    var providerIds = currentAccounts ? Object.keys(currentAccounts).sort(function (a, b) {
      if (a === 'anthropic') return -1;
      if (b === 'anthropic') return 1;
      return a < b ? -1 : a > b ? 1 : 0;
    }) : [];
    sum.appendChild(el('span', '', providerIds.length ? 'active accounts ' : 'active account '));
    if (providerIds.length) {
      providerIds.forEach(function (provider, i) {
        if (i) sum.appendChild(el('span', '', ' · '));
        sum.appendChild(el('span', '', providerLabel(provider) + ': '));
        sum.appendChild(el('b', '', currentAccounts[provider] || 'none'));
      });
    } else {
      sum.appendChild(el('b', '', s.currentAccount || 'none'));
    }
    // Conversations, like the Sessions table and the count above it: one page
    // saying "sessions" here and "conversations" there would read as two
    // different quantities rather than one counted twice.
    sum.appendChild(el('span', '', ' · ' + (sess.active || 0) + ' active / ' + (sess.known || 0) + ' known conversations' + (up ? ' · ' + up : '')));
    var pinsText = sessionPinsText(s.sessionPins);
    if (pinsText) sum.appendChild(el('span', 'pin', ' · ' + pinsText));
    var fleetText = fleetForecastText(s.fleetForecast, Date.now());
    if (fleetText) sum.appendChild(el('span', '', ' · ' + fleetText));
    var probe = s.probe || {};
    var probeBtn = document.getElementById('probe');
    probeBtn.textContent = probe.running ? 'Probe running…' : 'Probe quotas';
    probeBtn.disabled = !!probe.running;
    // Home is drawn only while open: its week grid is the largest thing the
    // page builds, and showPage draws it on the way in.
    if (currentPage === 'overview') renderHome(s, plan);
    renderQuota(s);
    renderAccountsPage(s);
    renderProblems(s);
    renderRouting(s);
    renderConnect(s);
    renderClientKeys(s);
    renderLinks(s);
    renderSync(s);
    updKick();
    renderClients(s.clients);
    renderDimensions(s.usageDimensions);
    // The control means nothing with no usage table under it. The payload
    // already answers that: the server omits a dimension with no entries.
    var anyUsage = Object.keys(s.clients || {}).length || Object.keys(s.usageDimensions || {}).length;
    document.getElementById('usageViewWrap').style.display = anyUsage ? '' : 'none';
    document.getElementById('clientsEmpty').style.display = anyUsage ? 'none' : '';
    renderSessions(s.sessions);
    setCount('sessions', sess.active || 0, false);
    setCount('accounts', (s.accounts || []).length, false);
    document.getElementById('foot').textContent = 'refreshes every ' + (POLL_MS / 1000) + 's · ' + new Date().toLocaleTimeString();
  }

  // An account action reports beside its own row, where the click was: the
  // page-wide note sits above everything and is off screen for a row further down.
  // No prototype: an account named __proto__ would otherwise set it.
  var cardNotes = Object.create(null);
  // With now set it re-renders at once, for a failure no poll follows. Otherwise the
  // poll the caller starts shows it: re-rendering the stale status here would
  // rebuild the row and re-enable a switch button that must stay disabled
  // until the poll reports the switch.
  function cardNote(key, kind, text, now, rateLimited) {
    cardNotes[key] = { kind: kind, text: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) + ' · ' + text, at: Date.now(), rateLimited: !!rateLimited };
    if (now && lastStatus) render(lastStatus);
  }

  function note(kind, text) {
    var n = document.getElementById('note');
    n.className = kind;
    n.textContent = displayText(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) + ' · ' + text);
    n.style.display = 'block';
  }

  // One manual switch. The endpoint is a nudge, not a pin: it sets the current
  // account and normal rotation resumes from there (see the handler's comment
  // in server.js for what "eligible" means).
  function doSwitch(name, noteKey, btn) {
    btn.disabled = true;
    var r = switchRequest(name, localStorage.getItem(KEY));
    fetch(at(r.url), r.init)
      .then(function (res) {
        if (res.status === 401) { localStorage.removeItem(KEY); showKeybox(); return null; }
        return res.json().catch(function () { return { ok: false, error: 'status ' + res.status }; });
      })
      .then(function (json) {
        if (!json) return;
        var out = switchOutcome(json);
        cardNote(noteKey, out.kind, out.text, false);
        // Re-enabled on any non-success, whether the server refused or the
        // fetch threw, so the two failure paths leave the button in one state.
        if (out.kind !== 'ok') btn.disabled = false;
        poll();
      })
      .catch(function (e) { cardNote(noteKey, 'error', 'switch failed: ' + e.message, true); btn.disabled = false; });
  }

  function doControlAccount(name, noteKey, spec, btn) {
    btn.disabled = true;
    var r = accountControlRequest(name, spec, localStorage.getItem(KEY));
    fetch(at(r.url), r.init)
      .then(function (res) {
        if (res.status === 401) { localStorage.removeItem(KEY); showKeybox(); return null; }
        return res.json().catch(function () { return { ok: false, error: 'status ' + res.status }; });
      })
      .then(function (json) {
        if (!json) return;
        var out = accountControlOutcome(json, spec);
        cardNote(noteKey, out.kind, out.text, false);
        poll();
      })
      .catch(function (e) { cardNote(noteKey, 'error', 'change failed: ' + e.message, true); })
      // Unlike doSwitch, always re-enabled: the row is rebuilt by the poll
      // above, and a button that stayed dead after a refused change would be
      // the only control an operator could not retry.
      .finally(function () { btn.disabled = false; });
  }

  // Remove armed by a first click, by card, and how long the arming lasts.
  // No prototype: an account named __proto__ would otherwise set it.
  var removeArmed = Object.create(null);
  var REMOVE_CONFIRM_MS = 8000;
  var REMOVE_DOUBLE_CLICK_MS = 400;

  // "Reset usage" armed by a first click, by card, as Remove is: the second
  // click spends a reset, and there is no getting it back. Cards with a reset
  // in flight stay disabled across the polls that rebuild them.
  var resetArmed = Object.create(null);
  var resetBusy = Object.create(null);

  function resetButton(account, key) {
    if (resetBusy[key]) {
      var busy = button('btn codex', 'Resetting…', function () {});
      busy.disabled = true;
      return busy;
    }
    var armedAt = resetArmed[key];
    var armed = armedAt != null && Date.now() - armedAt < REMOVE_CONFIRM_MS;
    var b = button(armed ? 'btn codex danger' : 'btn codex', armed ? 'Confirm reset' : 'Reset usage', function () {
      // Read afresh: what the button showed when it was drawn may be stale.
      var now = Date.now();
      var step = resetClickStep(resetArmed[key], now, REMOVE_CONFIRM_MS, REMOVE_DOUBLE_CLICK_MS);
      if (step === 'wait') return;
      if (step === 'arm') { resetArmed[key] = now; if (lastStatus) render(lastStatus); return; }
      delete resetArmed[key];
      doRedeemReset(account, key);
    });
    b.title = armed
      ? 'Click again to spend one free reset on ' + displayText(account.name)
      : 'Clear the spent usage limits on this account with one of its free resets';
    return b;
  }

  // Spend one reset now. The request waits for the redemption and the quota
  // re-read after it, so the poll that follows shows the cleared bars.
  function doRedeemReset(account, noteKey) {
    resetBusy[noteKey] = true;
    if (lastStatus) render(lastStatus);
    var r = redeemResetRequest(account, localStorage.getItem(KEY));
    // Every way of NOT reading the server's verdict — the request rejected,
    // the body unreadable — is reported as uncertain: the server may have
    // spent the credit before the answer was lost, and "failed" would invite
    // spending another. Only a refused key (401) is known to have spent nothing.
    fetch(at(r.url), r.init)
      .then(function (res) {
        if (res.status === 401) { localStorage.removeItem(KEY); showKeybox(); return undefined; }
        return res.json().catch(function () { return null; });
      }, function () { return null; })
      .then(function (json) {
        delete resetBusy[noteKey];
        if (json === undefined) { if (lastStatus) render(lastStatus); return; }
        var out = redeemResetOutcome(json);
        cardNote(noteKey, out.kind, out.text, false);
        poll();
      });
  }

  // The account leaves TeamClaude: the running fleet and the config file,
  // credentials included. Nothing is revoked upstream, so the login keeps
  // working wherever else it is signed in.
  function doRemove(account, noteKey, btn) {
    btn.disabled = true;
    var r = removeRequest(account, localStorage.getItem(KEY));
    fetch(at(r.url), r.init)
      .then(function (res) {
        if (res.status === 401) { localStorage.removeItem(KEY); showKeybox(); return null; }
        return res.json().catch(function () { return { ok: false, error: 'status ' + res.status }; });
      })
      .then(function (json) {
        if (!json) return;
        var out = removeOutcome(json);
        // The page-wide note: on success the row this would sit on is gone.
        if (out.kind === 'ok') note(out.kind, out.text);
        else cardNote(noteKey, out.kind, out.text, false);
        poll();
      })
      .catch(function (e) { cardNote(noteKey, 'error', 'remove failed: ' + e.message, true); })
      .finally(function () { btn.disabled = false; });
  }

  // The dashboard's one sign-in (the server runs one at a time): which
  // provider, the server's id for it once started, and what the panel shows.
  // seq tells a reply from a sign-in that has since been replaced.
  var signIn = null;
  var signInSeq = 0;
  var signInTimer = null;
  var SIGN_IN_POLL_MS = 2000;
  var SIGN_IN_LABEL = { claude: 'Claude', codex: 'Codex', grok: 'Grok' };

  function pageHost() {
    // A linked instance is another machine whatever its address says: one
    // reached over an SSH tunnel at 127.0.0.1 still runs its sign-in callback
    // listener over there, out of this browser's reach.
    if (peer) return '';
    return typeof location !== 'undefined' ? location.hostname : '';
  }

  function signInFetch(step, body) {
    var r = signInRequest(step, body, localStorage.getItem(KEY));
    return fetch(at(r.url), r.init).then(function (res) {
      if (res.status === 401) { localStorage.removeItem(KEY); showKeybox(); return null; }
      return res.json().catch(function () { return { ok: false, error: 'status ' + res.status }; });
    });
  }

  function stopSignInPoll() {
    if (signInTimer) { clearInterval(signInTimer); signInTimer = null; }
  }

  // who is the account a Sign in again button stands on, so the panel can
  // say which login to use; null for a new account. A sign-in already under
  // way keeps its panel until the server has taken the new one: it refuses
  // while the last one is finishing, and that one's outcome must still show.
  function startSignIn(provider, who, account) {
    var prev = signIn && signIn.id && !signIn.done ? signIn : null;
    var seq = ++signInSeq;
    var next = { seq: seq, provider: provider, who: who, account: account, id: null, plan: null, done: false, pasteError: null, notice: null, status: { kind: '', text: 'Starting the sign-in…' } };
    showPage('accounts');
    if (!prev) {
      stopSignInPoll();
      signIn = next;
      renderSignIn();
    }
    var refused = function (text) {
      if (seq !== signInSeq) return;
      if (prev && signIn === prev) {
        prev.notice = text;
        renderSignIn();
        return;
      }
      if (signIn !== next) return;
      next.done = true;
      next.status = { kind: 'error', text: text };
      renderSignIn();
    };
    signInFetch('start', { provider: provider, account: provider === 'claude' ? account : undefined })
      .then(function (json) {
        if (!json) return;
        if (json.ok !== true) { refused('The sign-in could not start' + (json.error ? ': ' + json.error : '')); return; }
        if (seq !== signInSeq) return;
        stopSignInPoll();
        signIn = next;
        next.id = json.id;
        next.plan = signInPlan(json, pageHost());
        next.status = { kind: '', text: 'Waiting for you to sign in…' };
        renderSignIn();
        signInTimer = setInterval(pollSignIn, SIGN_IN_POLL_MS);
      })
      .catch(function (e) { refused('The sign-in could not start: ' + e.message); });
  }

  function pollSignIn() {
    if (!signIn || !signIn.id || signIn.done) { stopSignInPoll(); return; }
    var seq = signIn.seq;
    signInFetch('status', { id: signIn.id })
      .then(function (json) {
        if (!json || !signIn || signIn.seq !== seq || signIn.done) return;
        var out = signInStatusOutcome(json, SIGN_IN_LABEL[signIn.provider]);
        if (!out.done) { setSignInStatus(out); return; }
        stopSignInPoll();
        if (out.kind === 'ok') {
          signIn = null;
          renderSignIn();
          note('ok', out.text);
          poll();
          return;
        }
        signIn.done = true;
        signIn.status = out;
        renderSignIn();
      })
      // A missed poll is retried by the next one.
      .catch(function () {});
  }

  function submitSignInCode(input, btn) {
    if (!signIn || !signIn.id) return;
    var code = input.value.trim();
    if (!code) { signIn.pasteError = 'Paste the ' + (signIn.provider === 'codex' ? 'address' : 'code') + ' first.'; renderSignIn(); return; }
    var seq = signIn.seq;
    btn.disabled = true;
    signInFetch('code', { id: signIn.id, code: code })
      .then(function (json) {
        if (!json || !signIn || signIn.seq !== seq) return;
        if (json.ok !== true) {
          signIn.pasteError = json.error || 'that could not be used';
          renderSignIn();
          return;
        }
        signIn.pasteError = null;
        signIn.pasted = true;
        renderSignIn();
        pollSignIn();
      })
      .catch(function (e) {
        if (!signIn || signIn.seq !== seq) return;
        signIn.pasteError = 'could not send it: ' + e.message;
        renderSignIn();
      })
      .finally(function () { btn.disabled = false; });
  }

  // Close the panel, cancelling a sign-in still waiting. One whose code has
  // arrived cannot be cancelled (the server says cancelled: false): the panel
  // stays and follows it to the end, since an account is stored either way.
  function closeSignIn() {
    if (!signIn) return;
    if (!signIn.id || signIn.done) {
      stopSignInPoll();
      signIn = null;
      renderSignIn();
      return;
    }
    var seq = signIn.seq;
    signInFetch('cancel', { id: signIn.id })
      .then(function (json) {
        if (!json || !signIn || signIn.seq !== seq) return;
        if (json.ok === true && json.cancelled === false) {
          signIn.notice = 'The code has already arrived, so this sign-in can no longer be cancelled. It is being finished.';
          renderSignIn();
          pollSignIn();
          return;
        }
        if (json.ok !== true) {
          signIn.notice = 'Could not cancel' + (json.error ? ': ' + json.error : '');
          renderSignIn();
          return;
        }
        stopSignInPoll();
        signIn = null;
        renderSignIn();
      })
      .catch(function (e) {
        if (!signIn || signIn.seq !== seq) return;
        signIn.notice = 'Could not cancel: ' + e.message;
        renderSignIn();
      });
  }

  // Only the status line, while the person may be typing a paste: rebuilding
  // the panel would drop what is in the field.
  var signInStatusEl = null;
  function setSignInStatus(out) {
    if (!signIn) return;
    signIn.status = out;
    if (signInStatusEl) {
      signInStatusEl.className = 'st' + (out.kind ? ' ' + out.kind : '');
      signInStatusEl.textContent = displayText(out.text);
    }
  }

  function renderSignIn() {
    var box = document.getElementById('signIn');
    box.textContent = '';
    signInStatusEl = null;
    if (!signIn) { box.style.display = 'none'; return; }
    var p = signIn.provider;
    var label = SIGN_IN_LABEL[p];
    box.className = 'signin ' + p;
    box.style.display = '';
    var head = el('div', 'sh');
    head.appendChild(el('span', 'pdot ' + p));
    head.appendChild(el('span', 'sp', (signIn.who ? 'Sign in to ' + label + ' again' : 'Sign in to ' + label)));
    head.appendChild(button('btn', signIn.done ? 'Close' : 'Cancel', closeSignIn));
    box.appendChild(head);
    var plan = signIn.plan;
    if (plan && !signIn.done) {
      var steps = el('ol');
      var one = el('li', '', signIn.who
        ? 'Open the sign-in page and sign in as ' + signIn.who + '.'
        : 'Open the sign-in page and sign in with the ' + ({ codex: 'ChatGPT', grok: 'xAI' }[p] || 'Claude') + ' account you want to add.');
      var line = el('div', 'line');
      var open = el('a', 'btn ' + p, 'Open sign-in page');
      open.href = plan.href;
      open.target = '_blank';
      open.rel = 'noopener noreferrer';
      line.appendChild(open);
      one.appendChild(line);
      snippet(one, 'Sign-in link for another device', plan.href, 0, '••••••••');
      steps.appendChild(one);
      var two = el('li', '', plan.ask);
      if (plan.code != null) {
        // Compare locally. The device code stays out of the page and clipboard.
        var verify = el('input');
        verify.type = 'password';
        verify.autocomplete = 'off';
        verify.setAttribute('aria-label', 'Code shown by xAI');
        var verdict = el('span');
        verdict.setAttribute('role', 'status');
        verify.addEventListener('input', function () {
          var entered = verify.value.trim();
          verdict.textContent = !entered ? '' : entered === plan.code ? 'Codes match.' : 'Codes do not match yet.';
        });
        var check = el('div', 'line');
        check.appendChild(verify);
        check.appendChild(verdict);
        two.appendChild(check);
      } else {
        var line2 = el('div', 'line');
        var paste = el('input');
        paste.type = 'password';
        paste.setAttribute('aria-label', 'Sign-in code or callback address');
        paste.placeholder = p === 'codex' ? 'http://localhost:1455/auth/callback?code=…' : 'Paste the code here';
        paste.autocomplete = 'off';
        paste.spellcheck = false;
        var finish = button('btn primary', 'Finish sign-in', function () { submitSignInCode(paste, finish); });
        paste.addEventListener('keydown', function (e) { if (e.key === 'Enter') submitSignInCode(paste, finish); });
        line2.appendChild(paste);
        line2.appendChild(finish);
        two.appendChild(line2);
        if (signIn.pasteError) two.appendChild(el('div', 'st error', signIn.pasteError));
      }
      steps.appendChild(two);
      box.appendChild(steps);
      if (plan.note) box.appendChild(el('div', 'st warn', plan.note));
      box.appendChild(el('div', 'st', 'Signing in to an account TeamClaude already has refreshes its sign-in instead of adding it twice.'));
    }
    if (signIn.notice) box.appendChild(el('div', 'st warn', signIn.notice));
    var st = signIn.status || { kind: '', text: '' };
    signInStatusEl = el('div', 'st' + (st.kind ? ' ' + st.kind : ''), st.text);
    box.appendChild(signInStatusEl);
    if (signIn.done) {
      var who = signIn.who;
      var account = signIn.account;
      var provider = p;
      box.appendChild(button('btn ' + p, 'Try again', function () { startSignIn(provider, who, account); }));
    }
  }

  // One account's quota, read now from the zero-spend usage endpoint. The
  // request waits for the probe, so the poll after it shows the new bars.
  function doRefreshQuota(account, noteKey, btn) {
    btn.disabled = true;
    btn.textContent = 'Refreshing…';
    var r = refreshQuotaRequest(account, localStorage.getItem(KEY));
    var httpStatus = 0;
    fetch(at(r.url), r.init)
      .then(function (res) {
        if (res.status === 401) { localStorage.removeItem(KEY); showKeybox(); return null; }
        httpStatus = res.status;
        return res.json().catch(function () { return { ok: false, error: 'status ' + res.status }; });
      })
      .then(function (json) {
        if (!json) return;
        // A rate limit is a delay, said in yellow (refreshQuotaOutcome); the
        // poll then picks up the probe row's retry time, which greys the
        // button out until then.
        var out = refreshQuotaOutcome(json, httpStatus);
        cardNote(noteKey, out.kind, out.text, false, out.rateLimited);
        poll();
      })
      .catch(function (e) { cardNote(noteKey, 'error', 'quota refresh failed: ' + e.message, true); });
  }

  // The one control here that writes a setting rather than nudging the running
  // fleet: the server saves it to the config file and reloads, so it holds
  // across a restart. One number governs every quota bucket — a fleet using
  // per-bucket thresholds is told what the save dropped (thresholdOutcome).
  function doThreshold(btn) {
    var input = document.getElementById('thrVal');
    var raw = input.value.trim();
    // Left to the server otherwise: an empty field is the one case it would see
    // as a missing key rather than a bad number, and "invalid request body" is
    // not what an operator who cleared the box needs to read.
    if (!raw) { note('error', 'switch threshold: enter a percentage from 1 to 100'); return; }
    btn.disabled = true;
    var r = thresholdRequest(Number(raw), localStorage.getItem(KEY));
    fetch(at(r.url), r.init)
      .then(function (res) {
        if (res.status === 401) { localStorage.removeItem(KEY); showKeybox(); return null; }
        return res.json().catch(function () { return { ok: false, error: 'status ' + res.status }; });
      })
      .then(function (json) {
        if (!json) return;
        var out = thresholdOutcome(json);
        note(out.kind, out.text);
        // The stored number, not the typed one: the setting is quantised to
        // tenths, and a field left reading 97.55 after a save of 97.6 invites a
        // re-save that changes nothing.
        if (json.ok) input.value = thresholdPercentText(json.switchThreshold);
        poll();
      })
      .catch(function (e) { note('error', 'switch threshold change failed: ' + e.message); })
      .finally(function () { btn.disabled = false; });
  }

  function doOutsideSpendHide(btn) {
    var input = document.getElementById('ospVal');
    var raw = input.value.trim();
    // As for the threshold: an empty box would reach the server as a missing
    // number, and "enter a percentage" is what the operator needs to read.
    if (!raw) { note('error', 'outside spend: enter a percentage from 0 to 100'); return; }
    btn.disabled = true;
    var r = outsideSpendHideRequest(Number(raw), localStorage.getItem(KEY));
    fetch(at(r.url), r.init)
      .then(function (res) {
        if (res.status === 401) { localStorage.removeItem(KEY); showKeybox(); return null; }
        return res.json().catch(function () { return { ok: false, error: 'status ' + res.status }; });
      })
      .then(function (json) {
        if (!json) return;
        var out = outsideSpendHideOutcome(json);
        note(out.kind, out.text);
        // The stored number, which is rounded to tenths.
        if (json.ok) input.value = String(json.outsideSpendHidePercent);
        poll();
      })
      .catch(function (e) { note('error', 'outside spend change failed: ' + e.message); })
      .finally(function () { btn.disabled = false; });
  }

  function doInstanceName(btn) {
    var input = document.getElementById('nameVal');
    btn.disabled = true;
    var r = instanceNameRequest(input.value.trim(), localStorage.getItem(KEY));
    fetch(at(r.url), r.init)
      .then(function (res) {
        if (res.status === 401) { localStorage.removeItem(KEY); showKeybox(); return null; }
        return res.json().catch(function () { return { ok: false, error: 'status ' + res.status }; });
      })
      .then(function (json) {
        if (!json) return;
        var out = instanceNameOutcome(json);
        note(out.kind, out.text);
        if (json.ok) input.value = json.custom ? json.name : '';
        poll();
      })
      .catch(function (e) { note('error', 'instance name change failed: ' + e.message); })
      .finally(function () { btn.disabled = false; });
  }

  function doDashboardLogin(username, password, btn) {
    btn.disabled = true;
    var r = dashboardLoginRequest(username, password, localStorage.getItem(KEY));
    fetch(at(r.url), r.init)
      .then(function (res) {
        if (res.status === 401) { localStorage.removeItem(KEY); showKeybox(); return null; }
        return res.json().catch(function () { return { ok: false, error: 'status ' + res.status }; });
      })
      .then(function (json) {
        if (!json) return;
        var out = dashboardLoginOutcome(json);
        note(out.kind, out.text);
        if (json.ok) {
          document.getElementById('pwSetPass').value = '';
          document.getElementById('pwSetUser').value = displayText(json.username || '');
        }
        poll();
      })
      .catch(function (e) { note('error', 'dashboard password change failed: ' + e.message); })
      .finally(function () { btn.disabled = false; });
  }

  function doInstanceAddress(btn) {
    var input = document.getElementById('addrVal');
    btn.disabled = true;
    var r = instanceAddressRequest(input.value.trim(), localStorage.getItem(KEY));
    fetch(at(r.url), r.init)
      .then(function (res) {
        if (res.status === 401) { localStorage.removeItem(KEY); showKeybox(); return null; }
        return res.json().catch(function () { return { ok: false, error: 'status ' + res.status }; });
      })
      .then(function (json) {
        if (!json) return;
        var out = instanceAddressOutcome(json);
        note(out.kind, out.text);
        if (json.ok) {
          input.value = json.address;
          // At once, so a Show key that answers before the reads below
          // already builds its link from the new address. Then ask again, for
          // guesses the old address may have hidden.
          addrSaves++;
          // The status the page holds was read before the save, so a
          // re-render from it must not bring the old address back either.
          statusAddrStale = true;
          useInstanceAddress(json.address);
        }
        poll();
      })
      .catch(function (e) { note('error', 'instance address change failed: ' + e.message); })
      .finally(function () { btn.disabled = false; });
  }

  // Saved on pick: a select has no half-entered state to protect, so a Set
  // button would only be a second click. The select is neither disabled nor
  // blurred while it saves: either would drop keyboard focus, and arrowing
  // through the choices fires one change per step. Steps that land while a save
  // is in flight are coalesced into one save of the latest choice, so the
  // requests can't arrive out of order and leave an earlier step on disk. The
  // choice is kept in probeWanted rather than re-read from the select, which a
  // poll may have rewritten by then (render leaves it alone only while it has
  // focus or a save is running).
  var probeSaving = false, probeWanted = null;
  function doProbeInterval(sel) {
    probeWanted = Number(sel.value);
    if (!probeSaving) saveProbeInterval(sel);
  }

  function saveProbeInterval(sel) {
    var seconds = probeWanted;
    probeWanted = null;
    probeSaving = true;
    var r = probeIntervalRequest(seconds, localStorage.getItem(KEY));
    fetch(at(r.url), r.init)
      .then(function (res) {
        if (res.status === 401) { localStorage.removeItem(KEY); showKeybox(); return null; }
        return res.json().catch(function () { return { ok: false, error: 'status ' + res.status }; });
      })
      .then(function (json) {
        if (!json) return;
        var out = probeIntervalOutcome(json);
        note(out.kind, out.text);
        // A focused select is left alone by the poll, so a refused choice would
        // otherwise stay on screen as if it applied. A newer pick waiting to be
        // sent is left showing instead: it is about to be saved.
        if (!json.ok && probeWanted === null) sel.value = String(((lastStatus || {}).probe || {}).intervalSeconds || 0);
      })
      .catch(function (e) { note('error', 'quota refresh change failed: ' + e.message); })
      .finally(function () {
        probeSaving = false;
        if (probeWanted !== null) saveProbeInterval(sel); else poll();
      });
  }

  function doControl(path, label, btn) {
    btn.disabled = true;
    fetch(at(path), { method: 'POST', headers: { 'x-api-key': localStorage.getItem(KEY) || '' } })
      .then(function (res) {
        if (res.status === 401) { localStorage.removeItem(KEY); showKeybox(); return null; }
        return res.json().catch(function () { return { ok: false, error: 'status ' + res.status }; });
      })
      .then(function (json) {
        if (!json) return;
        if (json.ok !== true) { note('error', label + ' failed' + (json.error ? ': ' + json.error : '')); return; }
        note('ok', label + ' complete');
        poll();
      })
      .catch(function (e) { note('error', label + ' failed: ' + e.message); })
      .finally(function () { btn.disabled = false; });
  }

  // The instance picker: this machine and the linked ones it lists, each with
  // what it last answered. Hidden while there is nothing to pick.
  function renderInstances(list, self) {
    var selfName = selfInstanceLabel(self);
    document.getElementById('instanceBack').textContent = displayText('Back to ' + (self && self.name ? self.name : 'this machine'));
    var peers = Array.isArray(list) ? list : [];
    setInsightsLinked(peers.length);
    var box = document.getElementById('instances');
    box.style.display = peers.length || peer ? '' : 'none';
    var shown = null;
    peers.forEach(function (p) { if (p.name === peer) shown = p; });
    // Gone from the config (or renamed): back to the machine that is certainly here.
    if (peer && Array.isArray(list) && !shown) { pickInstance(''); return; }
    peerUrl = shown ? shown.url : '';
    var sel = document.getElementById('instance');
    if (document.activeElement !== sel) {
      sel.textContent = '';
      var here = el('option', '', selfName);
      here.value = '';
      sel.appendChild(here);
      peers.forEach(function (p) {
        var o = el('option', '', p.name + (p.state === 'online' ? '' : ' (' + p.state + ')'));
        o.value = p.name;
        sel.appendChild(o);
      });
      sel.value = peer;
    }
    var noteBox = document.getElementById('instanceNote');
    noteBox.style.display = peer ? '' : 'none';
    if (peer) document.getElementById('instanceText').textContent = displayText('Showing ' + peer + (peerUrl ? ' (' + peerUrl + ')' : '') + ', reached through ' + (self && self.name ? self.name : 'this machine') + '.');
  }

  function statusUnavailable(message) {
    var err = byId('err');
    err.style.display = 'block';
    err.textContent = displayText(message);
    hmReachable = false;
    byId('initialRead').style.display = 'none';
    byId('health').textContent = 'Unreachable';
    byId('health').className = 'down';
    byId('attention').textContent = lastStatus ? 'Connection lost. Showing the last known status.' : 'Waiting for the first status report.';
    byId('attention').className = 'warn';
    renderHomeMeta();
    if (byId('keybox').style.display !== 'block') byId('app').style.display = '';
  }

  // Showing a linked instance, this machine is asked first: that read is what
  // proves the key the page holds, and it lists the instances to pick from, so
  // the picker (and the way back) is there even while the one shown is down.
  // Resolves whether the instance shown should be asked next.
  function pollInstances() {
    return fetch('/teamclaude/peers', { headers: { 'x-api-key': localStorage.getItem(KEY) || '' } })
      .then(function (res) {
        if (res.status === 401) { localStorage.removeItem(KEY); showKeybox(); return false; }
        // A valid key that may not reach linked instances (a client key), or
        // the loopback exemption refusing a key-less page: either way this
        // machine's own page is the one to show, and it handles the rest.
        if (res.status === 403) { pickInstance(''); return false; }
        if (!res.ok) throw new Error('status ' + res.status);
        return res.json().then(function (j) {
          document.getElementById('keybox').style.display = 'none';
          document.getElementById('app').style.display = '';
          renderInstances(j.peers, j.self);
          peerChecked = !!peer;
          return peerChecked;
        });
      })
      .catch(function (e) {
        statusUnavailable('Cannot reach the proxy: ' + e.message);
        return false;
      });
  }

  // ── The sign-in popup ──────────────────────────────────────────────────────
  // One popup for every kind of account. A subscription sign-in hands over to
  // the panel above the cards, an API key is saved from here, and a coding
  // agent is added in two steps: the proxy says exactly what it would run, and
  // only a second press saves it. The provider list is read when the popup
  // opens, never with the page, so an idle dashboard asks nothing more.
  //
  // open is kept here, not read off the dialog: gen changes each time the popup
  // closes, so a reply that comes back to a closed or reopened popup is dropped.
  var add = {
    open: false, gen: 0, readSeq: 0, view: 'choose', busy: false,
    catalog: providerCatalog(null), notice: null, loaded: false,
    provider: null, prepared: null, typed: { name: '', command: '', env: '' },
    query: '', listOpen: false, active: -1, found: [], swallowEsc: false,
    removeArmed: Object.create(null), runTimer: null,
  };
  // The parts of the open view that are refreshed in place.
  var addRefs = {};
  var addOpener = null;
  var ADD_RUN_POLL_MS = 1500;
  var ADD_TITLE = { choose: 'Sign in', backend: 'Add a backend by its address', command: 'Add an agent by its command', confirm: 'Add this agent?', agents: 'Coding agents' };

  // Coding agents are programs on the proxy's machine, and the proxy takes
  // requests about them only from a browser on that machine. A linked
  // instance is another machine however it is reached, so nothing here acts
  // on its agents: they are shown, and that is all.
  function agentsHere() { return add.catalog.acpLocal && !peer; }

  function addMsg(kind, text) {
    var m = byId('addDlgMsg');
    m.className = kind ? 'admsg ' + kind : 'admsg';
    m.textContent = displayText(text || '');
    m.style.display = text ? '' : 'none';
  }

  function openAdd(view) {
    if (!add.open) {
      add.open = true;
      // A dialog already open throws here. The popup is drawn either way.
      try { byId('addDlg').showModal(); } catch (e) { /* open already */ }
    }
    addMsg('', '');
    add.query = '';
    add.listOpen = false;
    add.active = -1;
    showAdd(view);
    readProviders();
  }

  function closeAdd() {
    if (!add.open) return;
    byId('addDlg').close();
    addClosed();
  }

  // Runs once per close, whether a button, Escape or the page closed it. The
  // body is emptied so a key typed into it does not stay in the page.
  function addClosed() {
    if (!add.open) return;
    add.open = false;
    add.gen++;
    add.readSeq++;
    add.busy = false;
    if (add.runTimer) { clearTimeout(add.runTimer); add.runTimer = null; }
    add.provider = null;
    add.prepared = null;
    add.typed = { name: '', command: '', env: '' };
    add.removeArmed = Object.create(null);
    add.swallowEsc = false;
    addRefs = {};
    byId('addDlgBody').textContent = '';
    addMsg('', '');
    // The browser hands focus back to the button that opened the popup only
    // when that button had focus, and a mouse click does not focus a button in
    // every browser. Without this the keyboard would start from the top of
    // the page. It is here so every way of closing gets it.
    if (addOpener && document.activeElement === document.body) addOpener.focus();
  }

  function addFetch(url, init) {
    return fetch(url, init).then(function (res) {
      if (res.status === 401) { localStorage.removeItem(KEY); closeAdd(); showKeybox(); return null; }
      return res.json().catch(function () { return null; }).then(function (j) { return { status: res.status, json: j }; });
    }, function () {
      return { status: 0, json: { ok: false, error: 'the proxy did not answer' } };
    });
  }

  // Never through at(): a relayed request would reach a linked machine looking
  // like one from its own owner. That machine refuses the relay as well.
  function acpFetch(step, body) {
    if (peer) return Promise.resolve({ status: 0, json: { ok: false, error: 'coding agents are changed on the machine they run on' } });
    var r = acpRequest(step, body, localStorage.getItem(KEY));
    return addFetch(r.url, r.init);
  }

  function readProviders() {
    var seq = ++add.readSeq;
    var r = providersRequest(localStorage.getItem(KEY));
    addFetch(at(r.url), r.init).then(function (got) {
      if (!got || seq !== add.readSeq || !add.open) return;
      var wasFull = add.catalog.full;
      add.notice = providerCatalogNotice(got.status, got.json);
      add.catalog = providerCatalog(add.notice ? null : got.json);
      add.loaded = true;
      if (add.view === 'choose') fillChoose();
      else if (add.view === 'agents') redrawAdd();
      // A provider opened before the list arrived has only its sign-in on
      // screen, so there is no typed key to lose by drawing it again.
      else if (add.view === 'provider' && !wasFull) redrawAdd();
      watchRuns();
    });
  }

  function findProvider(id) {
    var found = null;
    add.catalog.providers.forEach(function (p) { if (p.id === id) found = p; });
    return found;
  }

  function addSection(body, title) {
    var s = el('div', 'adsec');
    if (title) s.appendChild(el('h3', '', title));
    body.appendChild(s);
    return s;
  }

  function addField(parent, label, type) {
    var wrap = el('label', 'adfield', label);
    var input = el(type === 'textarea' ? 'textarea' : type === 'select' ? 'select' : 'input');
    if (type === 'text' || type === 'password') input.type = type;
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('autocapitalize', 'off');
    input.setAttribute('spellcheck', 'false');
    wrap.appendChild(input);
    parent.appendChild(wrap);
    return input;
  }

  // A command is drawn so it can be read and copied: see commandDisplay.
  function addCode(text) {
    var c = el('code', 'adcmd');
    c.textContent = commandDisplay(text);
    return c;
  }

  // Only a plain https address becomes a link: the list may come from a
  // linked instance, and nothing it says is trusted as a place to send you.
  function addLink(parent, label, url) {
    if (typeof url !== 'string' || url.indexOf('https://') !== 0) return;
    var a = el('a', 'btn', label);
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    parent.appendChild(a);
  }

  function onEnter(input, fn) {
    input.addEventListener('keydown', function (e) {
      if (e && e.key === 'Enter') { e.preventDefault(); fn(); }
    });
  }

  // Draw a view and move focus to its title, so a screen reader says where
  // the popup now is. redrawAdd() is for a refresh the owner did not ask for.
  function showAdd(view) {
    if (view === 'confirm' && !add.prepared) view = 'choose';
    if (view === 'provider' && !findProvider(add.provider)) view = 'choose';
    add.view = view;
    redrawAdd();
    byId('addDlgTitle').focus();
  }

  function redrawAdd() {
    // A refresh keeps the keyboard where it was: the control that had focus
    // is found again by its place, since the old one is gone after the draw.
    var keep = null;
    var marks = addRefs.focus || {};
    Object.keys(marks).forEach(function (k) { if (marks[k] === document.activeElement) keep = k; });
    addRefs = { focus: {} };
    var body = byId('addDlgBody');
    body.textContent = '';
    var p = add.view === 'provider' ? findProvider(add.provider) : null;
    byId('addDlgTitle').textContent = displayText(p ? p.name : ADD_TITLE[add.view] || 'Sign in');
    byId('addDlgBack').style.display = add.view === 'choose' || add.view === 'agents' ? 'none' : '';
    if (add.view === 'provider') drawProvider(body, p);
    else if (add.view === 'backend') drawCustomBackend(body);
    else if (add.view === 'command') drawCommand(body);
    else if (add.view === 'confirm') drawConfirm(body);
    else if (add.view === 'agents') drawAgents(body);
    else drawChoose(body);
    if (keep && addRefs.focus[keep]) addRefs.focus[keep].focus();
  }

  function addBack() {
    addMsg('', '');
    if (add.view === 'confirm' && add.prepared) { showAdd(add.prepared.from); return; }
    showAdd('choose');
  }

  function pickProvider(id) {
    addMsg('', '');
    add.provider = id;
    add.listOpen = false;
    add.active = -1;
    showAdd('provider');
  }

  // ── Choosing ──
  function drawChoose(body) {
    body.appendChild(el('p', 'hint', 'Pick what you want to add. Nothing is saved until you finish the next step.'));
    var tiles = el('div', 'ptiles');
    tiles.setAttribute('role', 'group');
    tiles.setAttribute('aria-label', 'Most used');
    addRefs.tiles = tiles;
    body.appendChild(tiles);
    addRefs.notice = el('p', 'adst warn');
    body.appendChild(addRefs.notice);

    var find = el('div', 'pfind');
    var label = el('label', '', 'All providers and coding agents');
    label.setAttribute('for', 'addFind');
    find.appendChild(label);
    var row = el('div', 'pfindrow');
    var input = el('input');
    input.type = 'text';
    input.id = 'addFind';
    input.value = add.query;
    input.placeholder = 'Search, for example DeepSeek or Gemini';
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-controls', 'addList');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('autocapitalize', 'off');
    input.setAttribute('spellcheck', 'false');
    input.addEventListener('input', function () {
      add.query = String(input.value || '');
      add.listOpen = true;
      add.active = -1;
      fillList();
    });
    input.addEventListener('keydown', findKey);
    input.addEventListener('keyup', function () { add.swallowEsc = false; });
    addRefs.find = input;
    row.appendChild(input);
    addRefs.toggle = button('btn', 'Show all', function () {
      add.listOpen = !add.listOpen;
      add.active = -1;
      fillList();
    });
    row.appendChild(addRefs.toggle);
    find.appendChild(row);
    var list = el('div', 'plist');
    list.id = 'addList';
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', 'Providers and coding agents');
    addRefs.list = list;
    find.appendChild(list);
    addRefs.none = el('p', 'pnone', 'Nothing matches. You can still add a backend by its address or an agent by its command, below.');
    find.appendChild(addRefs.none);
    addRefs.count = el('div', 'sr');
    addRefs.count.setAttribute('role', 'status');
    find.appendChild(addRefs.count);
    body.appendChild(find);

    addRefs.more = el('div', 'adacts');
    body.appendChild(addRefs.more);
    fillChoose();
  }

  // Everything on the chooser that the provider list decides, drawn again when
  // the list arrives. The search field is left alone so typing is not lost.
  function fillChoose() {
    if (!addRefs.tiles) return;
    addRefs.tiles.textContent = '';
    providerTiles(add.catalog).forEach(function (p) {
      var b = button('ptile', p.name, function () { pickProvider(p.id); });
      b.insertBefore(el('span', 'pdot ' + (p.signin || '')), b.firstChild);
      b.appendChild(el('span', 'psub', providerKindText(p)));
      addRefs.tiles.appendChild(b);
    });
    addRefs.notice.textContent = displayText(add.notice || '');
    addRefs.notice.style.display = add.notice ? '' : 'none';
    addRefs.more.textContent = '';
    if (add.catalog.full) {
      if (add.catalog.customBackendId) addRefs.more.appendChild(button('btn', 'Add a backend by its address', function () { addMsg('', ''); showAdd('backend'); }));
      addRefs.more.appendChild(button('btn', 'Add an agent by its command', function () { addMsg('', ''); showAdd('command'); }));
      addRefs.more.appendChild(button('btn', 'See your coding agents', function () { addMsg('', ''); showAdd('agents'); }));
    }
    fillList();
  }

  function fillList() {
    var list = addRefs.list;
    if (!list) return;
    add.found = providerSearch(add.catalog.providers, add.query);
    var n = add.found.length;
    if (add.active >= n) add.active = n - 1;
    list.textContent = '';
    var on = null;
    add.found.forEach(function (p, i) {
      var o = el('div', i === add.active ? 'popt on' : 'popt', p.name);
      o.id = 'addOpt-' + i;
      o.setAttribute('role', 'option');
      o.setAttribute('aria-selected', i === add.active ? 'true' : 'false');
      o.appendChild(el('span', 'k', providerKindText(p)));
      o.addEventListener('click', function () { pickProvider(p.id); });
      list.appendChild(o);
      if (i === add.active) on = o;
    });
    list.style.display = add.listOpen && n ? '' : 'none';
    addRefs.none.style.display = add.listOpen && !n ? '' : 'none';
    addRefs.find.setAttribute('aria-expanded', add.listOpen && n ? 'true' : 'false');
    if (on) addRefs.find.setAttribute('aria-activedescendant', on.id);
    else addRefs.find.removeAttribute('aria-activedescendant');
    addRefs.count.textContent = !add.listOpen ? '' : n === 1 ? '1 result' : n + ' results';
    addRefs.toggle.textContent = add.listOpen ? 'Hide list' : 'Show all';
    if (on) on.scrollIntoView({ block: 'nearest' });
  }

  // The list is worked from the search field: the arrows move through it,
  // Enter picks, and Escape closes the list before it closes the popup.
  function findKey(e) {
    if (!e) return;
    var k = e.key;
    if (k === 'ArrowDown' || k === 'ArrowUp') {
      e.preventDefault();
      var n = providerSearch(add.catalog.providers, add.query).length;
      add.listOpen = true;
      if (!n) add.active = -1;
      else if (k === 'ArrowDown') add.active = add.active >= n - 1 ? 0 : add.active + 1;
      else add.active = add.active <= 0 ? n - 1 : add.active - 1;
      fillList();
    } else if ((k === 'Home' || k === 'End') && add.listOpen && add.active >= 0) {
      e.preventDefault();
      add.active = k === 'Home' ? 0 : add.found.length - 1;
      fillList();
    } else if (k === 'Enter') {
      e.preventDefault();
      if (!add.listOpen) { add.listOpen = true; fillList(); return; }
      var pick = add.found[add.active >= 0 ? add.active : 0];
      if (pick) pickProvider(pick.id);
    } else if (k === 'Escape' && add.listOpen) {
      e.preventDefault();
      add.swallowEsc = true;
      add.listOpen = false;
      add.active = -1;
      fillList();
    }
  }

  // ── One provider ──
  function drawProvider(body, p) {
    if (p.about) body.appendChild(el('p', 'hint', p.about));
    if (p.unsupported) body.appendChild(el('p', 'adwarn', p.unsupported));
    var kinds = Array.isArray(p.kinds) ? p.kinds : [];
    var label = SIGN_IN_LABEL[p.signin];
    if (kinds.indexOf('signin') >= 0 && label) {
      var s = addSection(body, 'Sign in with your account');
      s.appendChild(el('p', 'hint', 'You sign in on ' + label + "'s own page. This proxy never sees your password. The account is then shared out and rotated with your others."));
      var acts = el('div', 'adacts');
      acts.appendChild(button('btn primary', 'Sign in to ' + label, function () {
        closeAdd();
        startSignIn(p.signin, null);
      }));
      s.appendChild(acts);
    }
    if (kinds.indexOf('backend') >= 0 && p.backend) drawBackendForm(body, p);
    if (kinds.indexOf('acp') >= 0 && p.acp) drawAgentOffer(body, p);
    if (!kinds.length && !p.unsupported) body.appendChild(el('p', 'hint', 'Nothing can be added for this provider.'));
    if (!add.loaded) body.appendChild(el('p', 'hint', 'Reading what else this proxy can add…'));
    var foot = el('div', 'adacts');
    addLink(foot, 'Open its website', p.home);
    body.appendChild(foot);
  }

  function drawBackendForm(body, p) {
    var b = p.backend;
    var s = addSection(body, 'Add it with an API key');
    s.appendChild(el('p', 'hint', 'Requests for this account go to ' + b.upstream + '. The key is sent there and nowhere else.'));
    if (b.note) s.appendChild(el('p', 'hint', b.note));
    var key = addField(s, b.keyOptional ? 'API key (leave empty if it needs none)' : 'API key', 'password');
    var name = addField(s, 'Name for this account (optional)', 'text');
    var acts = el('div', 'adacts');
    var go = button('btn primary', 'Add account', function () { send(); });
    var send = function () {
      var k = String(key.value || '').trim();
      if (!k && !b.keyOptional) { addMsg('error', 'Enter the API key first.'); key.focus(); return; }
      sendBackend(backendKeyRequest({ provider: p.id, key: k, name: String(name.value || '') }, localStorage.getItem(KEY)), go, key);
    };
    onEnter(key, send);
    onEnter(name, send);
    acts.appendChild(go);
    addLink(acts, 'Get a key', b.keyUrl);
    s.appendChild(acts);
    s.appendChild(el('p', 'hint', 'The key is saved in the proxy’s settings file and is not shown again. It is not tested now: the first request shows whether it works.'));
  }

  function sendBackend(r, go, key) {
    if (add.busy) return;
    var gen = add.gen;
    add.busy = true;
    go.disabled = true;
    addMsg('', 'Adding the account…');
    addFetch(at(r.url), r.init).then(function (got) {
      if (!got || gen !== add.gen) return;
      add.busy = false;
      go.disabled = false;
      var out = backendKeyOutcome(got.status, got.json);
      if (out.kind !== 'ok') { addMsg('error', out.text); return; }
      key.value = '';
      closeAdd();
      showPage('accounts');
      note('ok', out.text);
      poll();
    });
  }

  function drawCustomBackend(body) {
    body.appendChild(el('p', 'hint', 'For a service that is not in the list. You need the address it gives for API requests, and a key from it.'));
    var s = addSection(body, '');
    var upstream = addField(s, 'Address, for example https://api.example.com', 'text');
    var auth = addField(s, 'How the key is sent', 'select');
    [['bearer', 'In the Authorization header (most services)'], ['x-api-key', 'In an x-api-key header']].forEach(function (o) {
      var opt = el('option', '', o[1]);
      opt.value = o[0];
      auth.appendChild(opt);
    });
    var key = addField(s, 'API key', 'password');
    var name = addField(s, 'Name for this account (optional)', 'text');
    var acts = el('div', 'adacts');
    var go = button('btn primary', 'Add account', function () { send(); });
    var send = function () {
      var u = String(upstream.value || '').trim();
      var k = String(key.value || '').trim();
      if (!u) { addMsg('error', 'Enter the address first.'); upstream.focus(); return; }
      if (!k) { addMsg('error', 'Enter the API key first.'); key.focus(); return; }
      sendBackend(backendKeyRequest({ provider: add.catalog.customBackendId, key: k, name: String(name.value || ''), upstream: u, auth: auth.value === 'x-api-key' ? 'x-api-key' : 'bearer' }, localStorage.getItem(KEY)), go, key);
    };
    onEnter(upstream, send);
    onEnter(key, send);
    onEnter(name, send);
    acts.appendChild(go);
    s.appendChild(acts);
    s.appendChild(el('p', 'hint', 'The key is sent to that address and nowhere else. It is saved in the proxy’s settings file and is not shown again.'));
  }

  // ── Coding agents ──
  function agentFor(providerId) {
    var found = null;
    add.catalog.agents.forEach(function (a) { if (a.catalogId === providerId) found = a; });
    return found;
  }

  function addOnlyHere(parent, how) {
    parent.appendChild(el('p', 'adst warn', peer
      ? 'You are looking at a linked machine. Agents are added and started on the machine they run on, so open the dashboard there.'
      : 'Agents can only be added from a browser on the machine the proxy runs on. On that machine you can also run this in a terminal:'));
    if (!peer && how) parent.appendChild(addCode(how));
  }

  function drawAgentOffer(body, p) {
    var a = p.acp;
    var s = addSection(body, 'Add it as a coding agent');
    s.appendChild(el('p', 'hint', 'A coding agent is a program on the proxy’s machine with its own sign-in. The proxy can start it and show whether it is signed in. It does not send your requests through it.'));
    s.appendChild(addCode(a.commandText));
    if (a.installed) s.appendChild(el('p', 'adst ok', 'The program is installed on the proxy’s machine.'));
    else {
      s.appendChild(el('p', 'adst warn', 'The program is not installed on the proxy’s machine yet.' + (a.install ? ' Install it there with:' : '')));
      if (a.install) s.appendChild(addCode(a.install));
    }
    if (a.login) {
      s.appendChild(el('p', 'hint', 'To sign in to it, run this yourself in a terminal:'));
      s.appendChild(addCode(a.login));
    }
    if (a.note) s.appendChild(el('p', 'hint', a.note));
    var acts = el('div', 'adacts');
    if (agentFor(p.id)) {
      s.appendChild(el('p', 'adst ok', 'You have added this agent already.'));
      acts.appendChild(button('btn', 'See your coding agents', function () { addMsg('', ''); showAdd('agents'); }));
    } else if (!agentsHere()) {
      addOnlyHere(s, 'teamclaude acp add ' + p.id);
    } else {
      var go = button('btn primary', 'Add this agent', function () { prepareAgent({ catalogId: p.id }, 'provider', go); });
      acts.appendChild(go);
    }
    s.appendChild(acts);
  }

  function drawCommand(body) {
    body.appendChild(el('p', 'hint', 'For any agent that speaks the Agent Client Protocol (ACP) and is not in the list. You type the command that starts it.'));
    if (!agentsHere()) { addOnlyHere(body, 'teamclaude acp add --name "My agent" -- my-agent --acp'); return; }
    if (!add.catalog.customCommands) {
      var off = addSection(body, 'Typed commands are turned off');
      off.appendChild(el('p', 'hint', 'A typed command is a program the proxy would start on your machine, so it has to be allowed on the machine itself first. Run this in a terminal there, then open this again:'));
      off.appendChild(addCode('teamclaude acp custom on'));
      off.appendChild(el('p', 'hint', 'Agents from the list do not need this.'));
      return;
    }
    var s = addSection(body, '');
    var name = addField(s, 'Name (optional)', 'text');
    var command = addField(s, 'Command, for example my-agent --acp', 'text');
    var env = addField(s, 'Variables it needs, one NAME=value per line (optional)', 'textarea');
    env.rows = 3;
    name.value = add.typed.name;
    command.value = add.typed.command;
    env.value = add.typed.env;
    s.appendChild(el('p', 'adwarn', 'This runs on the proxy’s machine as your user. Only type a command you trust. Nothing runs until you confirm it on the next step and then press Check.'));
    var acts = el('div', 'adacts');
    var go = button('btn primary', 'Review command', function () { review(); });
    var review = function () {
      add.typed = { name: String(name.value || ''), command: String(command.value || ''), env: String(env.value || '') };
      if (!add.typed.command.trim()) { addMsg('error', 'Enter the command first.'); command.focus(); return; }
      var req = { commandLine: add.typed.command, envLines: add.typed.env };
      if (add.typed.name.trim()) req.name = add.typed.name.trim();
      prepareAgent(req, 'command', go);
    };
    onEnter(name, review);
    onEnter(command, review);
    acts.appendChild(go);
    s.appendChild(acts);
  }

  function prepareAgent(req, from, go) {
    if (add.busy) return;
    var gen = add.gen;
    add.busy = true;
    go.disabled = true;
    addMsg('', '');
    acpFetch('prepare', req).then(function (got) {
      if (!got || gen !== add.gen) return;
      add.busy = false;
      go.disabled = false;
      var view = got.status === 200 ? acpPrepareView(got.json) : null;
      if (!view) { addMsg('error', acpFailText('The command could not be prepared', got.status, got.json)); return; }
      add.prepared = { view: view, from: from };
      showAdd('confirm');
    });
  }

  // The second step. What is shown is what the proxy answered it would save,
  // not what was typed, and the token it gave works once.
  function drawConfirm(body) {
    var pr = add.prepared;
    var v = pr.view;
    body.appendChild(el('p', 'hint', 'If you add this agent, the proxy may start the command below on its machine each time you press Check or Sign in for it. Read it before you agree.'));
    var s = addSection(body, v.name);
    s.appendChild(addCode(v.commandText));
    if (v.variables) s.appendChild(el('p', 'hint', 'It is started with these variables set: ' + v.variables));
    s.appendChild(el('p', v.found ? 'adst ok' : 'adst warn', v.program));
    if (!v.found && v.install) {
      s.appendChild(el('p', 'hint', 'Install it with:'));
      s.appendChild(addCode(v.install));
    }
    v.warnings.forEach(function (w) { s.appendChild(el('p', 'adwarn', w)); });
    s.appendChild(el('p', 'hint', v.expires));
    var acts = el('div', 'adacts');
    var go = button('btn primary', 'Yes, add this agent', function () {
      if (add.busy) return;
      var gen = add.gen;
      add.busy = true;
      go.disabled = true;
      acpFetch('confirm', { token: v.token }).then(function (got) {
        if (!got || gen !== add.gen) return;
        add.busy = false;
        go.disabled = false;
        var j = got.json;
        if (got.status !== 200 || !j || j.ok !== true) { addMsg('error', acpFailText('The agent was not added', got.status, j)); return; }
        add.prepared = null;
        add.typed = { name: '', command: '', env: '' };
        if (j.agent && typeof j.agent.id === 'string') {
          add.catalog.agents = add.catalog.agents.filter(function (a) { return a.id !== j.agent.id; }).concat([j.agent]);
        }
        showAdd('agents');
        addMsg('ok', 'Added ' + v.name + '. Press Check to start it and see whether it is signed in.');
        readProviders();
      });
    });
    acts.appendChild(go);
    acts.appendChild(button('btn', 'Cancel', function () { addMsg('', ''); showAdd(pr.from); }));
    s.appendChild(acts);
  }

  function drawAgents(body) {
    body.appendChild(el('p', 'hint', 'Coding agents are programs on the proxy’s machine with their own sign-in. Check starts one for a moment to see whether it is signed in. The proxy does not send your requests through them.'));
    if (!add.loaded) { body.appendChild(el('p', 'hint', 'Reading the list…')); return; }
    if (add.notice) body.appendChild(el('p', 'adst warn', add.notice));
    if (add.catalog.full && !agentsHere()) {
      body.appendChild(el('p', 'adst warn', peer
        ? 'You are looking at a linked machine. Agents are checked and changed on the machine they run on, so this list is read-only here.'
        : 'Agents can be checked and changed only from a browser on the machine the proxy runs on.'));
    }
    if (add.catalog.full && !add.catalog.agents.length) body.appendChild(el('p', 'hint', 'No coding agents yet.'));
    add.catalog.agents.forEach(function (a) { body.appendChild(agentCard(a)); });
    var acts = el('div', 'adacts');
    acts.appendChild(button('btn', add.catalog.agents.length ? 'Add another agent' : 'Add an agent', function () { addMsg('', ''); showAdd('choose'); }));
    body.appendChild(acts);
  }

  function agentCard(a) {
    var v = agentRowView(a);
    var s = el('div', 'adsec');
    var hd = el('div', 'adhd');
    hd.appendChild(el('h3', '', v.name));
    hd.appendChild(el('span', 'tag', v.source));
    s.appendChild(hd);
    s.appendChild(addCode(v.commandText));
    if (v.variables) s.appendChild(el('p', 'hint', 'Variables set: ' + v.variables));
    if (v.version) s.appendChild(el('p', 'hint', 'It answers as ' + v.version + '.'));
    if (v.downloads) s.appendChild(el('p', 'hint', v.downloads));
    if (v.missing) { var gone = el('p', 'adst warn'); gone.textContent = commandDisplay(v.missing); s.appendChild(gone); }
    if (v.blocked) s.appendChild(el('p', 'adwarn', v.blocked));
    var st = el('p', v.status.kind ? 'adst ' + v.status.kind : 'adst', v.status.text);
    st.setAttribute('role', 'status');
    s.appendChild(st);
    v.methods.forEach(function (m) {
      // A method the owner runs in a terminal is shown, never sent.
      if (m.terminal) s.appendChild(el('p', 'hint', 'To sign in, run this yourself in a terminal: ' + m.name + (m.description ? ' (' + m.description + ')' : '')));
    });
    if (!agentsHere()) return s;
    var acts = el('div', 'adacts');
    var first;
    if (v.running) {
      first = button('btn', 'Cancel check', function () {
        acpFetch('cancel', { run: v.running }).then(function (got) { if (got && add.open) readProviders(); });
      });
      acts.appendChild(first);
    } else {
      first = button('btn primary', 'Check', function () { runAgent(a, 'check', null); });
      acts.appendChild(first);
      v.methods.forEach(function (m) {
        if (m.terminal) return;
        var b = button('btn', 'Sign in: ' + m.name, function () { runAgent(a, 'signin', m.id); });
        if (m.description) b.title = m.description;
        acts.appendChild(b);
      });
    }
    first.setAttribute('aria-label', first.textContent + ' ' + v.name);
    addRefs.focus['go:' + v.id] = first;
    var armedAt = add.removeArmed[v.id];
    var armed = armedAt != null && Date.now() - armedAt < REMOVE_CONFIRM_MS;
    var rm = button(armed ? 'btn rm danger' : 'btn rm', armed ? 'Confirm remove' : 'Remove', function () {
      // Read afresh: what the button showed when it was drawn may be stale.
      var now = Date.now();
      var step = resetClickStep(add.removeArmed[v.id], now, REMOVE_CONFIRM_MS, REMOVE_DOUBLE_CLICK_MS);
      if (step === 'wait') return;
      if (step === 'arm') {
        add.removeArmed[v.id] = now;
        addRefs.focus['rm:' + v.id].focus();
        redrawAdd();
        // The button goes back to Remove by itself once the confirm window is over.
        var gen = add.gen;
        setTimeout(function () { if (gen === add.gen && add.view === 'agents') redrawAdd(); }, REMOVE_CONFIRM_MS + 50);
        return;
      }
      delete add.removeArmed[v.id];
      removeAgent(a, v.name);
    });
    rm.setAttribute('aria-label', rm.textContent + ' ' + v.name);
    addRefs.focus['rm:' + v.id] = rm;
    acts.appendChild(rm);
    s.appendChild(acts);
    return s;
  }

  function runAgent(a, action, methodId) {
    var gen = add.gen;
    var req = { id: a.id, action: action };
    if (methodId) req.methodId = methodId;
    acpFetch('run', req).then(function (got) {
      if (!got || gen !== add.gen) return;
      var j = got.json;
      if (got.status !== 200 || !j || j.ok !== true || typeof j.run !== 'string') {
        addMsg('error', acpFailText(action === 'signin' ? 'The sign-in did not start' : 'The check did not start', got.status, j));
        return;
      }
      addMsg('', '');
      a.running = j.run;
      if (add.view === 'agents') redrawAdd();
      watchRuns();
    });
  }

  function removeAgent(a, name) {
    var gen = add.gen;
    acpFetch('remove', { id: a.id }).then(function (got) {
      if (!got || gen !== add.gen) return;
      var j = got.json;
      if (got.status !== 200 || !j || j.ok !== true) { addMsg('error', acpFailText('The agent was not removed', got.status, j)); return; }
      add.catalog.agents = add.catalog.agents.filter(function (x) { return x.id !== a.id; });
      if (add.view === 'agents') showAdd('agents');
      addMsg('ok', 'Removed ' + name + '.');
    });
  }

  // While a check or sign-in is running, ask how it is going. One timer at a
  // time, and only while the popup is open: closing it stops the asking, not
  // the run. A run that has ended is read back with the list, which carries
  // its result.
  function runningAgents() {
    return add.catalog.agents.filter(function (a) { return typeof a.running === 'string' && !!a.running; });
  }

  function watchRuns() {
    if (add.runTimer || !add.open || !agentsHere() || !runningAgents().length) return;
    add.runTimer = setTimeout(function () {
      add.runTimer = null;
      var gen = add.gen;
      var running = runningAgents();
      var left = running.length;
      var ended = false;
      if (!left || !add.open) return;
      running.forEach(function (a) {
        acpFetch('status', { run: a.running }).then(function (got) {
          if (!got || gen !== add.gen) return;
          var j = got.json;
          if (!(got.status === 200 && j && j.ok === true && j.state === 'running')) ended = true;
          if (--left) return;
          if (ended) readProviders(); else watchRuns();
        });
      });
    }, ADD_RUN_POLL_MS);
  }

  byId('addDlgClose').addEventListener('click', closeAdd);
  byId('addDlgBack').addEventListener('click', addBack);
  byId('addDlg').addEventListener('close', addClosed);
  // Escape closes the search list first. The popup closes on the next one.
  byId('addDlg').addEventListener('cancel', function (e) {
    if (e && (add.swallowEsc || add.listOpen)) {
      e.preventDefault();
      add.swallowEsc = false;
      if (add.listOpen) { add.listOpen = false; add.active = -1; fillList(); }
    }
  });
  // A click on the dimmed page around the popup closes it. The dialog itself
  // is the target only there: anything inside it is a target of its own.
  byId('addDlg').addEventListener('click', function (e) {
    if (e && e.target === byId('addDlg')) closeAdd();
  });

  function showKeybox() {
    closeAdd();
    if (timer) { clearInterval(timer); timer = null; }
    peerChecked = false;
    document.getElementById('app').style.display = 'none';
    document.getElementById('keybox').style.display = 'block';
    byId('initialRead').style.display = 'none';
    document.getElementById('key').focus();
    // Always asked of this machine: the password hands out its own key.
    fetch('/teamclaude/auth/methods')
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (j) {
        var on = !!(j && j.password);
        document.getElementById('pwForm').style.display = on ? '' : 'none';
        document.getElementById('pwHere').style.display = j && j.hostRefused ? '' : 'none';
        document.getElementById('keySub').style.display = on ? 'none' : '';
        if (on) document.getElementById('pwUser').focus();
      })
      .catch(function () { /* the key field still works */ });
  }

  function signInWithPassword() {
    var btn = document.getElementById('pwGo');
    var errBox = document.getElementById('pwErr');
    var r = passwordLoginRequest(document.getElementById('pwUser').value.trim(), document.getElementById('pwPass').value);
    btn.disabled = true;
    errBox.textContent = '';
    fetch(r.url, r.init)
      .then(function (res) {
        return res.json().catch(function () { return null; }).then(function (j) { return passwordLoginOutcome(res.status, j); });
      })
      .then(function (out) {
        if ('error' in out) { errBox.textContent = displayText(out.error); return; }
        document.getElementById('pwPass').value = '';
        localStorage.setItem(KEY, out.key);
        logsRefused = false;
        start();
      })
      .catch(function (e) { errBox.textContent = displayText('Cannot reach the proxy: ' + e.message); })
      .finally(function () { btn.disabled = false; });
  }

  function poll() {
    if (holdPoll) return;
    if (peer) { pollInstances().then(function (ok) { if (ok) pollStatus(); }); return; }
    pollStatus();
  }

  function pollStatus() {
    var saves = addrSaves;
    fetch(at('/teamclaude/status'), { headers: { 'x-api-key': localStorage.getItem(KEY) || '' } })
      .then(function (res) {
        // 403 is the loopback exemption refusing a key-less request (a Host
        // that does not name this machine, e.g. behind a local reverse proxy
        // that adds no forwarding headers). A valid key clears that gate too.
        if (res.status === 401 || res.status === 403) { localStorage.removeItem(KEY); showKeybox(); return null; }
        if (!res.ok) {
          return res.json().catch(function () { return {}; }).then(function (j) { throw new Error(j.error || 'status ' + res.status); });
        }
        return res.json();
      })
      .then(function (s) {
        if (!s) return;
        statusAddrStale = saves !== addrSaves;
        // A linked instance's status lists ITS peers; the picker lists ours.
        if (!peer) renderInstances(s.peers, s.instance);
        document.getElementById('keybox').style.display = 'none';
        document.getElementById('app').style.display = '';
        document.getElementById('err').style.display = 'none';
        hmReachable = true;
        byId('initialRead').style.display = 'none';
        render(s);
        if (currentPage === 'logs' || (drawsRequestStrips(currentPage) && !logsRefused)) pollLogs();
        if (currentPage === 'overview') pollHomeInsights();
        if (currentPage === 'insights') {
          if (ins.data && ins.drawn !== insightsDrawnKey()) renderInsights();
          else insightsStamp();
          pollInsights(false);
        }
        if (currentPage === 'openrouter') pollOpenRouter(false);
      })
      .catch(function (e) {
        statusUnavailable(peer ? e.message : 'Cannot reach the proxy: ' + e.message);
      });
  }

  function start() {
    poll();
    if (!timer) timer = setInterval(poll, POLL_MS);
  }

  function pageByKey(key) {
    return PAGES.filter(function (p) { return p.key === key; })[0];
  }
  function groupOf(key) {
    return GROUPS.filter(function (g) { return g.pages.indexOf(key) >= 0; })[0];
  }

  function buildNav() {
    var nav = document.getElementById('nav');
    GROUPS.forEach(function (g) {
      var b = button('navbtn', g.label, function () {
        var wasOpen = menuOpen();
        showPage(groupTab[g.key] || g.pages[0]);
        if (wasOpen) document.getElementById('menuBtn').focus();
      });
      var icon = svgEl('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false' });
      svgEl('path', { d: g.icon }, icon);
      b.prepend(icon);
      var c = el('span', 'count bad');
      c.style.display = 'none';
      b.appendChild(c);
      if (g.hint) b.appendChild(el('span', 'navhint', g.hint));
      nav.appendChild(b);
      navButtons[g.key] = b;
      navCounts[g.key] = c;
    });
    var tabs = document.getElementById('pageTabs');
    PAGES.forEach(function (p) {
      var t = button('ptab', p.label, function () { showPage(p.key); });
      var c = el('span', 'count');
      c.style.display = 'none';
      t.appendChild(c);
      tabs.appendChild(t);
      tabButtons[p.key] = t;
      tabCounts[p.key] = c;
    });
  }

  // The phone drawer. Open, the page behind it is inert, so Tab stays in the
  // drawer and a screen reader reads only it.
  function menuOpen() {
    return document.getElementById('app').className.indexOf('menu') >= 0;
  }
  function setMenu(open) {
    document.getElementById('app').className = open ? 'shell menu' : 'shell';
    document.getElementById('menuBtn').setAttribute('aria-expanded', open ? 'true' : 'false');
    document.getElementById('topbar').inert = open;
    document.getElementById('main').inert = open;
  }
  document.getElementById('menuBtn').addEventListener('click', function () {
    setMenu(true);
    document.getElementById('closeMenu').focus();
  });
  document.getElementById('closeMenu').addEventListener('click', function () {
    setMenu(false);
    document.getElementById('menuBtn').focus();
  });
  document.getElementById('scrim').addEventListener('click', function () { setMenu(false); });
  // Widened past the drawer layout while open, the page would stay inert
  // behind a sidebar that is no longer a drawer.
  var phoneQuery = typeof matchMedia === 'function' ? matchMedia('(max-width: 959px)') : null;
  if (phoneQuery && phoneQuery.addEventListener) phoneQuery.addEventListener('change', function () { if (!phoneQuery.matches) setMenu(false); });
  document.getElementById('app').addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && menuOpen()) {
      setMenu(false);
      document.getElementById('menuBtn').focus();
    }
  });

  // The page is in the URL's fragment, so a reload or a bookmark comes back to
  // it; read and written only where there is a location to read (not in the
  // test harness that boots this script). A group's own key opens the tab last
  // open in it.
  function showPage(key) {
    if (key === 'main') { byId('main').focus(); key = currentPage; }
    var page = pageByKey(key === 'activity' ? 'sessions' : key);
    if (!page) {
      var named = GROUPS.filter(function (g) { return g.key === key; })[0];
      page = pageByKey(named ? groupTab[named.key] || named.pages[0] : 'overview');
    }
    var group = groupOf(page.key);
    if (currentPage !== page.key && typeof window !== 'undefined' && window.scrollTo) window.scrollTo(0, 0);
    currentPage = page.key;
    groupTab[group.key] = page.key;
    PAGES.forEach(function (p) {
      var on = p.key === page.key;
      document.getElementById('page-' + p.key).style.display = on ? '' : 'none';
      tabButtons[p.key].className = on ? 'ptab sel' : 'ptab';
      tabButtons[p.key].style.display = group.pages.indexOf(p.key) >= 0 ? '' : 'none';
      if (on) tabButtons[p.key].setAttribute('aria-current', 'page'); else tabButtons[p.key].removeAttribute('aria-current');
    });
    GROUPS.forEach(function (g) {
      var on = g.key === group.key;
      navButtons[g.key].className = on ? 'navbtn sel' : 'navbtn';
      if (on) navButtons[g.key].setAttribute('aria-current', 'page'); else navButtons[g.key].removeAttribute('aria-current');
    });
    document.getElementById('pageTabs').style.display = group.pages.length > 1 ? '' : 'none';
    document.getElementById('pageTitle').textContent = group.label;
    document.getElementById('menuLabel').textContent = group.label;
    document.getElementById('pageTop').style.display = page.key === 'overview' ? 'none' : '';
    setMenu(false);
    if (typeof location !== 'undefined' && typeof history !== 'undefined' && location.hash !== '#' + page.key) {
      try { history.replaceState(null, '', '#' + page.key); } catch (e) { /* a sandboxed frame: the page still switches */ }
    }
    if (lastStatus) renderProblems(lastStatus);
    if (page.key === 'routing') renderRotations();
    if (page.key === 'logs') { renderLogs(); pollLogs(); }
    if (drawsRequestStrips(currentPage) && lastStatus && !logsRefused) pollLogs();
    if (page.key === 'overview' && lastStatus) { renderHome(lastStatus); pollHomeInsights(); }
    hideInsightsTip();
    // A machine still being read when the page was left is asked for again at once.
    if (page.key === 'insights') { renderInsights(); pollInsights(insightsPending(ins.data)); }
    if (page.key === 'openrouter') { renderOpenRouter(); pollOpenRouter(false); }
    if (page.key === 'settings' && lastStatus) { renderLinks(lastStatus); renderSync(lastStatus); loadUpdates(); }
    if (page.key !== 'settings' && updTimer) { clearTimeout(updTimer); updTimer = null; }
    // Read afresh on each visit: teamclaude connect may have changed a file since.
    if (page.key === 'clients') {
      if (connectState === 'done') connectState = 'unasked';
      if (lastStatus) renderConnect(lastStatus);
    }
  }

  document.getElementById('go').addEventListener('click', function () {
    var v = document.getElementById('key').value.trim();
    if (!v) return;
    localStorage.setItem(KEY, v);
    logsRefused = false;
    start();
  });
  document.getElementById('key').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') document.getElementById('go').click();
  });
  document.getElementById('pwForm').addEventListener('submit', function (e) { e.preventDefault(); signInWithPassword(); });
  document.getElementById('pwSetForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var user = document.getElementById('pwSetUser').value.trim();
    if (lastStatus && lastStatus.dashboardLogin && user === displayText(lastStatus.dashboardLogin)) user = lastStatus.dashboardLogin;
    var pass = document.getElementById('pwSetPass').value;
    if (!user || !pass) { note('error', 'Enter a username and a password first.'); return; }
    doDashboardLogin(user, pass, document.getElementById('pwSet'));
  });
  document.getElementById('pwOff').addEventListener('click', function () { doDashboardLogin('', '', this); });
  // The theme follows the system until the button picks one. A pick that
  // matches the system is not stored, so the page goes back to following it.
  var darkQuery = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null;
  function systemTheme() { return darkQuery && darkQuery.matches ? 'dark' : 'light'; }
  function readTheme() {
    try {
      var t = localStorage.getItem(THEME_KEY);
      return t === 'light' || t === 'dark' ? t : null;
    } catch (e) { return null; }
  }
  // Name the state, not the action: a button reading "Dark" while the page is
  // light is the ambiguity every theme toggle has, and this one says where it
  // is rather than where it would go.
  function applyTheme() {
    var t = theme || systemTheme();
    document.documentElement.setAttribute('data-theme', t);
    document.getElementById('theme').textContent = 'Theme: ' + t + (theme ? '' : ' (system)');
  }
  function storeTheme() {
    try {
      if (theme) localStorage.setItem(THEME_KEY, theme); else localStorage.removeItem(THEME_KEY);
    } catch (e) { /* storage disabled: the choice lasts for this page only */ }
  }
  // Held in a variable rather than re-read from storage on each click: with
  // storage blocked, readTheme() would always say "follow the system" and the
  // button would be stuck instead of switching. null follows the system.
  var theme = readTheme();
  applyTheme();
  document.getElementById('theme').addEventListener('click', function () {
    var next = (theme || systemTheme()) === 'light' ? 'dark' : 'light';
    theme = next === systemTheme() ? null : next;
    storeTheme();
    applyTheme();
  });
  if (darkQuery && darkQuery.addEventListener) darkQuery.addEventListener('change', applyTheme);

  document.getElementById('reload').addEventListener('click', function () { doControl('/teamclaude/reload', 'config reload', this); });
  document.getElementById('probe').addEventListener('click', function () { doControl('/teamclaude/probe', 'quota probe', this); });
  // Every machine whose button is on, each on its own: one that refuses does not stop the rest.
  document.getElementById('updAll').addEventListener('click', function () {
    updMachines().filter(function (m) { return updView(m).canUpdate; }).forEach(updStart);
  });
  document.getElementById('thrSet').addEventListener('click', function () { doThreshold(this); });
  document.getElementById('nameSet').addEventListener('click', function () { doInstanceName(this); });
  document.getElementById('nameVal').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); doInstanceName(document.getElementById('nameSet')); }
  });
  document.getElementById('addrSet').addEventListener('click', function () { doInstanceAddress(this); });
  document.getElementById('addrVal').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); doInstanceAddress(document.getElementById('addrSet')); }
  });
  document.getElementById('probeEvery').addEventListener('change', function () { doProbeInterval(this); });
  document.getElementById('ospSet').addEventListener('click', function () { doOutsideSpendHide(this); });
  document.getElementById('ospVal').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); document.getElementById('ospSet').click(); }
  });
  // A client key is a valid key, so nothing else on the page would ever ask for
  // another one: the operator needs a way back to the key box.
  function forgetKey() { localStorage.removeItem(KEY); document.getElementById('key').value = ''; showKeybox(); }
  document.getElementById('changeKey').addEventListener('click', forgetKey);
  // The alert's one action: a sign-in where the page may start one, else the
  // page that deals with it.
  document.getElementById('hmAlertBtn').addEventListener('click', function () {
    if (!hmAlertNow) return;
    if (hmAlertNow.signIn) startSignIn(hmAlertNow.signIn, hmAlertNow.who, hmAlertNow.account);
    else showPage(hmAlertNow.href.slice(1));
  });
  document.getElementById('acSearch').addEventListener('input', function () {
    accountFilters.query = this.value;
    if (lastStatus) renderAccountsPage(lastStatus);
  });
  document.getElementById('orForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var key = document.getElementById('orKey').value.trim();
    if (!key) {
      var status = document.getElementById('orStatus');
      status.className = 'cardnote error';
      status.textContent = 'Paste the key first.';
      return;
    }
    saveOpenRouterKey(key, document.getElementById('orSave'), document.getElementById('orStatus'));
  });
  document.getElementById('orReplace').addEventListener('click', function () {
    orState.replacing = true;
    renderOpenRouter();
    document.getElementById('orKey').focus();
  });
  document.getElementById('orCancel').addEventListener('click', function () {
    orState.replacing = false;
    document.getElementById('orKey').value = '';
    document.getElementById('orStatus').textContent = '';
    renderOpenRouter();
  });
  // Removing asks twice: OpenRouter shows a key only once, so a stray click
  // would mean making a new one.
  document.getElementById('orRemove').addEventListener('click', function () {
    var btn = this;
    if (Date.now() - orState.removeArmed > 5000) {
      orState.removeArmed = Date.now();
      btn.textContent = 'Click again to remove';
      setTimeout(function () { if (Date.now() - orState.removeArmed >= 5000) btn.textContent = 'Remove key'; }, 5000);
      return;
    }
    orState.removeArmed = 0;
    btn.textContent = 'Remove key';
    saveOpenRouterKey('', btn, document.getElementById('orFootStatus'));
  });
  document.getElementById('instance').addEventListener('change', function () { pickInstance(this.value); });
  document.getElementById('instanceBack').addEventListener('click', function () { pickInstance(''); });
  document.getElementById('forgetKey').addEventListener('click', forgetKey);
  document.getElementById('thrVal').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') document.getElementById('thrSet').click();
  });
  buildUsageViews();
  document.getElementById('ckForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var name = document.getElementById('ckName').value.trim();
    if (!name) { ckStatus('error', 'Name the key first: the machine or agent that will use it.'); return; }
    doClientKey('create', name, document.getElementById('ckCreate'));
  });
  document.getElementById('linkForm').addEventListener('submit', function (e) { e.preventDefault(); doAddLink(); });
  document.getElementById('linkTest').addEventListener('click', function () { doTestLink(this); });
  document.getElementById('linkPaste').addEventListener('input', function () { useInstanceLink(true); });
  document.getElementById('linkPaste').addEventListener('change', function () { useInstanceLink(false); });
  document.getElementById('linkBack').addEventListener('change', syncLinkBack);
  document.getElementById('ownKeyShow').addEventListener('click', function () { toggleOwnKey(this); });
  labelLinkCard();
  buildLogFilters();
  buildInsightsControls();
  buildNav();

  ['fProject', 'fClient'].forEach(function (id) {
    document.getElementById(id).addEventListener('change', function () {
      sessionFilters[id === 'fProject' ? 'project' : 'client'] = this.value;
      if (lastStatus) render(lastStatus);
    });
  });

  showPage(typeof location !== 'undefined' ? String(location.hash || '').slice(1) : '');
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('hashchange', function () { showPage(String(location.hash || '').slice(1)); });
  }

  // Poll before asking: a loopback browser is key-exempt, so the prompt is
  // shown only once the server refuses the request without a valid key.
  start();
})();
</script>
</body>
</html>
`;
