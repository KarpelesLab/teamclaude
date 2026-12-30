import { formatMoney } from './oauth.js';
import { findFamilyBlock, familyLabel, heldFamilyRefusals, modelGlobOverlaps, gatingUtilization, resolveMaxUsage, resolveSwitchThreshold, resolveFleetThreshold, switchThresholdDiffs, resolveMaxSpendMinor, spendCapReached } from './model.js';
import { safeLine, sanitizeText } from './safe-text.js';
import { isRefused } from './account-refusal.js';
import { ROUTE_COLORS } from './config-ops.js';
import { describeRouting } from './account-routing.js';
import { describeEndsAt } from './ends-at.js';
import { accountRefreshTokenExpiry, loginCommandFor } from './refresh-token-expiry.js';

const ESC = '\x1b[';
const RESET = `${ESC}0m`;

export function renderStatus(status, { color = process.stdout.isTTY, now = Date.now() } = {}) {
  const paint = colors(color);
  const lines = [];
  const probe = status.probe || { enabled: false, intervalSeconds: 0, accounts: [] };
  const warm = status.warm || { enabled: false, intervalSeconds: 0, accounts: [] };
  // Listed in preference order, which is what an operator configured priority to
  // mean: the account the fleet reaches for first is at the top, the last resort
  // at the bottom. The payload arrives in config-file order, so an account moved
  // to the back of the ladder still read as second in the list. Ties keep their
  // configured order (the sort is stable), which is also the rotation cursor's.
    const accounts = [...(status.accounts || [])].sort((a, b) => (a.priority || 0) - (b.priority || 0));
  const blocked = (status.blockedModels || []).filter(p => typeof p === 'string' && p.length).map(p => safeLine(p, 64));
  // This payload can come off the wire (`teamclaude status` against a running
  // server), and account/route strings in it started life in an OAuth reply or
  // a config file. Names are cut down once here and compared in that form, so a
  // stripped account still matches a stripped current-account marker.
  const currentAccount = status.currentAccount == null ? null : nameText(status.currentAccount);

  // Only adaptive distribution swaps the Active row for a Serving row and lets
  // the `>` marker follow the sessions; see formatActive for why the modes differ.
  const adaptiveMode = status.sessions?.mode === 'adaptive';

  lines.push(paint.bold('TeamClaude status'));
  lines.push(`${paint.dim(activeLabel(adaptiveMode).padEnd(12))} ${formatActive(status, currentAccount, adaptiveMode, paint)}`);
  lines.push(`${paint.dim('Switch at'.padEnd(12))} ${formatPercent(status.switchThreshold)}`);
  // Only when something is blocked: a always-visible "Blocked" row would be
  // noise for the common case, but its ABSENCE is what made a blocked model
  // read as available — the per-account Models row reports quota headroom and
  // knows nothing about the blocklist.
  if (blocked.length) {
    lines.push(`${paint.dim('Blocked'.padEnd(12))} ${paint.red(blocked.join(', '))}`);
  }
  if (status.sessions) {
    lines.push(`${paint.dim('Sessions'.padEnd(12))} ${formatSessions(status.sessions, paint)}`);
  }
  // Sessions the operator held on one account (`switch --session`), so one
  // that will not follow the fleet is never a mystery. Absent when there are none.
  const sessionPins = Array.isArray(status.sessionPins) ? status.sessionPins : [];
  if (sessionPins.length) {
    lines.push(`${paint.dim('Pinned'.padEnd(12))} ${formatSessionPins(sessionPins, paint)}`);
  }
  lines.push(`${paint.dim('Probe'.padEnd(12))} ${formatProbeSummary(probe, now, paint)}`);
  if (warm.enabled) {
    lines.push(`${paint.dim('Keep-warm'.padEnd(12))} ${formatProbeSummary(warm, now, paint)}`);
  }
  if (status.server?.startedAt || status.server?.uptimeSeconds != null) {
    lines.push(`${paint.dim('Server'.padEnd(12))} ${formatServerSummary(status.server, now)}`);
  }
  // The managed oxinfer instance (local-ai.js), only when the config has one.
  if (status.localAI?.enabled || status.localAI?.state === 'error') {
    lines.push(`${paint.dim('Local AI'.padEnd(12))} ${localAIText(status.localAI)}`);
  }
  // Only when the fleet runs out within the forecast horizon (#550).
  const fleetForecast = fleetForecastText(status.fleetForecast, now);
  if (fleetForecast) lines.push(`${paint.dim('Fleet'.padEnd(12))} ${paint.yellow(fleetForecast)}`);
  lines.push('');

  for (const line of routingLines(status.routes, blocked, paint)) lines.push(line);

  const block = { status, currentAccount, adaptiveMode, probe, blocked, paint, now };
  for (const account of accounts) {
    lines.push(...accountBlockLines(account, block));
    lines.push('');
  }

  // Per-client usage (proxy.clientKeys) — only when something was attributed,
  // so deployments without client keys see no empty section.
  const clients = Object.entries(status.clients || {});
  if (clients.length) {
    lines.push(paint.bold('Clients'));
    renderUsageEntries(lines, clients, paint, now);
    lines.push('');
  }

  // One section per configured usage dimension (proxy.usageDimensions). The
  // dimension list is operator config and each tracker is key-capped, so the
  // size of this output is bounded by the config file, not by caller traffic.
  for (const [dimension, entries] of Object.entries(status.usageDimensions || {})) {
    const rows = Object.entries(entries || {});
    if (!rows.length) continue;
    lines.push(paint.bold(usageDimensionTitle(dimension)));
    renderUsageEntries(lines, rows, paint, now);
    lines.push('');
  }

  return lines.join('\n').trimEnd();
}

// A name-sized field, fit to print: an account or route name, a glob, a pin.
const nameText = value => safeLine(value, 64);

function renderUsageEntries(lines, entries, paint, now) {
  entries.sort(([, a], [, b]) => ((b.inputTokens || 0) + (b.outputTokens || 0)) - ((a.inputTokens || 0) + (a.outputTokens || 0)));
  for (const [name, c] of entries) {
    const tokens = `${formatNumber(c.inputTokens)} in / ${formatNumber(c.outputTokens)} out`;
    const last = parseTs(c.lastUsed);
    const lastText = last ? `, last ${formatAgo(last, now)}` : '';
    // WebSocket channels (Remote Control) are counted apart from requests and
    // shown only where a client has opened one, so the row reads as before
    // everywhere else.
    const conns = c.connections ? `, ${c.connections} ws` : '';
    lines.push(`  ${paint.cyan(safeLine(name).padEnd(20))} ${c.requests || 0} req${conns}, ${tokens}${lastText}`);
  }
}

function usageDimensionTitle(name) {
  const safe = safeLine(name);
  return `${safe.charAt(0).toUpperCase()}${safe.slice(1)} usage`;
}

/**
 * What one account's block needs from the status payload around it.
 *
 * @typedef {object} AccountBlockContext
 * @property {Record<string, any>} status
 * @property {string|null} currentAccount
 * @property {boolean} adaptiveMode
 * @property {Record<string, any>} probe
 * @property {string[]} blocked
 * @property {ReturnType<typeof colors>} paint
 * @property {number} now
 */

/**
 * One account's block of `teamclaude status`: its header, then every line
 * that describes it. No trailing blank line.
 *
 * @param {Record<string, any>} account  a row of the status payload
 * @param {AccountBlockContext} context
 * @returns {string[]}
 */
function accountBlockLines(account, { status, currentAccount, adaptiveMode, probe, blocked, paint, now }) {
  /** @type {string[]} */
  const lines = [];
  lines.push(renderAccountHeader(account, currentAccount, paint, now, adaptiveMode));
  for (const quotaLine of quotaLines(account, now, paint)) {
    lines.push(`  ${quotaLine}`);
  }
  // The account's OWN threshold (issue #409) for each bucket the row judges
  // — a per-bucket lookup, not one flat number, so a table that overrides
  // only unified7dFable reddens THAT cell at the account's own wall while
  // Opus/Sonnet still judge against the fleet's, exactly as the live gate
  // (thresholdFor(bucket, account)) does.
  /** @param {string} bucket */
  const accountThresholdFor = bucket => resolveSwitchThreshold(
    account.switchThreshold, bucket, resolveFleetThreshold(status.switchThreshold, status.switchThresholds, bucket));
  const routing = modelRoutingLine(account, accountThresholdFor, blocked, now, paint);
  if (routing) lines.push(`  ${routing}`);
  const threshold = thresholdLine(account, status, paint);
  if (threshold) lines.push(`  ${threshold}`);
  const egress = egressProxyLine(account, paint);
  if (egress) lines.push(`  ${egress}`);
  const ends = endsAtLine(account, now, paint);
  if (ends) lines.push(`  ${ends}`);
  const why = unavailableLine(account, paint);
  if (why) lines.push(`  ${why}`);
  const denied = entitlementLine(account, now, paint);
  if (denied) lines.push(`  ${denied}`);
  const unserved = modelDenialLine(account, now, paint);
  if (unserved) lines.push(`  ${unserved}`);
  const credits = familyRefusalLine(account, now, paint);
  if (credits) lines.push(`  ${credits}`);
  const login = loginExpiryLine(account, paint, now);
  if (login) lines.push(`  ${login}`);
  const token = longLivedLine(account, paint);
  if (token) lines.push(`  ${token}`);
  const plan = subscriptionLostLine(account, paint, now);
  if (plan) lines.push(`  ${plan}`);
  const spend = spendLine(account, paint);
  if (spend) lines.push(`  ${spend}`);
  const credit = creditText(account.credit, now);
  if (credit) {
    const short = account.credit?.error || account.credit?.incomplete || account.credit?.remainingMinor === 0;
    lines.push(`  ${paint.dim('Credit'.padEnd(8))} ${(short ? paint.yellow : (/** @type {string} */ t) => t)(safeLine(credit, 400))}`);
  }
  const chatgpt = codexCreditsLine(account, paint, now);
  if (chatgpt) lines.push(`  ${chatgpt}`);
  const resetCredits = resetCreditLine(account, paint, now);
  if (resetCredits) lines.push(`  ${resetCredits}`);
  const redeem = autoRedeemLine(account, paint);
  if (redeem) lines.push(`  ${redeem}`);
  const outside = outsideSpendText(account.quota?.outsideSpend);
  if (outside) lines.push(`  ${paint.dim('Outside'.padEnd(8))} ${outside}`);
  const forecast = forecastText(account.quota?.forecast, now);
  if (forecast) lines.push(`  ${paint.dim('Forecast'.padEnd(8))} ${forecast}`);
  lines.push(`  ${paint.dim('Usage'.padEnd(8))} ${formatUsage(account.usage, now)}`);
  lines.push(`  ${paint.dim('Probe'.padEnd(8))} ${formatAccountProbe(nameText(account.name), probe, now, paint)}`);
  const adaptive = adaptiveFor(status, nameText(account.name));
  if (adaptive) lines.push(`  ${paint.dim('Adaptive'.padEnd(8))} ${formatAdaptive(adaptive, paint)}`);
  return lines;
}

/**
 * The block `teamclaude status` prints for one account, for a caller that
 * shows a single account (the TUI's manage screen).
 *
 * @param {Record<string, any>} status  the status payload
 * @param {Record<string, any>} account  one of its `accounts` rows
 * @param {{ color?: boolean, now?: number }} [opts]
 * @returns {string[]}
 */
export function renderAccountDetails(status, account, { color = true, now = Date.now() } = {}) {
  return accountBlockLines(account, {
    status,
    currentAccount: status.currentAccount == null ? null : nameText(status.currentAccount),
    adaptiveMode: status.sessions?.mode === 'adaptive',
    probe: status.probe || { enabled: false, intervalSeconds: 0, accounts: [] },
    blocked: (status.blockedModels || []).filter((/** @type {unknown} */ p) => typeof p === 'string' && p.length).map((/** @type {string} */ p) => safeLine(p, 64)),
    paint: colors(color),
    now,
  });
}


// Why an account is out of rotation, in the operator's terms. Reading
// `unifiedStatus: allowed` next to an account that refuses everything used to
// leave no way to tell whether the refusal was upstream's or the proxy's own
// threshold policy (#166); this says which.
export const UNAVAILABLE_TEXT = {
  disabled: 'disabled by operator',
  throttled: 'upstream 429 hold',
  exhausted: 'marked exhausted',
  error: 'account error (see logs)',
  'upstream-rejected': 'upstream reports quota rejected',
  quota: 'local switch threshold reached',
  capped: 'account usage cap reached (maxUsage)',
  'spend-capped': 'extra-usage spend cap reached (maxSpend)',
  'advisor-capped': "advisor model's usage cap reached (maxUsage)",
  entitlement: 'upstream refused this account for the organization (cooldown)',
  'credits-required': "the plan needs usage credits for this model's family (held, then re-checked)",
  routing: "the account's routing proxy is unreachable (cooldown)",
  billing: 'upstream billing refused usage (held, then retried); check billing or purchase credits',
  credential: 'upstream rejected its API key with a 401 (cooldown, then retried)',
  route: 'no route allows this account',
  'local-only': 'local AI: serves only the models its modelMap or a route sends it',
  'advisor-quota': "advisor model's weekly bucket spent",
  'advisor-route': 'no route allows the advisor model',
  'advisor-stripped': 'drops the advisor tool (stripRequestFields: tools.advisor)',
  cordoned: 'cordoned: takes no new conversations',
};

// The `billing` reason on a key with a `credit` setting, held until the
// credit renews rather than for a cooldown (AccountManager.markBillingRejected).
const BILLING_CREDIT_TEXT = 'upstream billing refused usage: the credit is spent until the cycle renews (re-enable to retry sooner)';

/**
 * The local AI instance in one line, from the status payload's `localAI`.
 * Strings in it come off the wire, so each is bounded and sanitized.
 * @param {Record<string, any>|null|undefined} local
 * @returns {string}
 */
export function localAIText(local) {
  if (!local) return 'not configured';
  const version = local.version ? `oxinfer ${safeLine(local.version, 16)}` : 'oxinfer';
  switch (local.state) {
    case 'running':
      return `running: ${version}, pid ${Number(local.pid) || '?'}, port ${Number(local.port) || '?'}`;
    case 'starting':
      return `starting ${version}`;
    case 'installing':
      return 'installing oxinfer';
    case 'stopped':
      return local.idle
        ? `stopped after ${Number(local.idleShutdownMinutes) || '?'} idle minutes; the next local request starts it`
        : 'stopped; the next local request starts it';
    case 'error':
      return `error: ${safeLine(local.error || 'unknown', 160)}${local.restartAt ? ` (retry at ${safeLine(local.restartAt, 30)})` : ''}`;
    case 'disabled':
      return 'not enabled';
    default:
      return safeLine(local.state, 20);
  }
}

/**
 * The paid-overage warning line, or null when this account cannot bill and
 * never has. Rendered separately from the quota bars on purpose: those all
 * measure a plan allowance that simply runs out, while this one says that
 * running out is billable here. An operator scanning the bars has no other way
 * to see that rotation onto this account spends money rather than quota.
 *
 * Shown whenever billing is possible OR anything has already been billed — an
 * account that spent this month and has since been switched off is still a
 * fact about where the money went.
 */
export function spendLine(account, paint) {
  const spend = account?.quota?.spend;
  if (!spend) return null;
  const spent = (spend.usedMinor || 0) > 0;
  if (!spend.enabled && !spent) return null;

  const amount = formatMoney(spend);
  // The operator's own ceiling (accounts[].maxSpend), drawn beside the upstream
  // figure it is judged against so the two read in one glance: `$14.35 of
  // $10,000.00 used this month, cap $20.00`. Named `cap` like the usage caps on
  // the bars above: at it the account bills nothing more, and serves only what
  // its included quota still covers.
  const capMinor = resolveMaxSpendMinor(account?.maxSpend, spend);
  const cap = capMinor == null ? '' : `, cap ${formatMoney({ ...spend, usedMinor: capMinor, limitMinor: null })}`;
  if (spend.enabled) {
    // Already billing is the louder of the two: red, and named as money rather
    // than as a percentage, so it cannot be mistaken for another quota bar.
    const reached = spendCapReached(account?.maxSpend, spend);
    const text = reached
      ? `spend cap reached — ${amount} used this month${cap}`
      : spent
        ? `billing real money — ${amount} used this month${cap}`
        : `can bill real money past its plan limits — ${amount} used${cap}`;
    return `${paint.dim('Spend'.padEnd(8))} ${(spent ? paint.red : paint.yellow)(`\u26a0 ${text}`)}`;
  }
  // Not enabled, but money was spent this month. Say why it is off now, since
  // "out_of_credits" and "the member turned it off" have different futures.
  const why = spend.userDisabled ? 'now disabled by the account holder'
    : spend.disabledReason ? `now off (${safeLine(spend.disabledReason, 64)})`
    : 'now off';
  return `${paint.dim('Spend'.padEnd(8))} ${paint.yellow(`${amount} spent this month, ${why}`)}`;
}

/**
 * The outside-spend read-out for one account, or null when it reports no
 * weekly window (#475). One phrase per window, joined with " · ":
 *
 *   "4.0% of the week went elsewhere"          measured (0% is a real answer)
 *   "Fable week: not measurable"               served at every reading
 *   "week: not observed (quota probe off?)"    no fresh readings to compare
 *
 * Never "0%" for the last two: those are "no answer", not "nothing". The
 * share is a floor — spend elsewhere while this proxy was also serving the
 * account is not counted, and docs/quota.md says so.
 *
 * Pure and closure-free on purpose: the dashboard serializes it into its page
 * with toString(), so the terminal and the browser say the same thing.
 *
 * @param {Record<string, {share: number|null, state: string, since: string|null}>|null|undefined} outsideSpend
 * @returns {string|null}
 */
export function outsideSpendText(outsideSpend) {
  var o = outsideSpend || {};
  var keys = Object.keys(o).sort(function (a, b) {
    if (a === 'unified7d') return -1;
    if (b === 'unified7d') return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  if (!keys.length) return null;
  var parts = keys.map(function (key) {
    /** @type {{share?: number|null, state?: string}} */
    var v = o[key] || {};
    var family = key === 'unified7d' ? ''
      : key === 'unified7dFable' ? 'fable'
      : key === 'unified7dSonnet' ? 'sonnet'
      : key.indexOf('scoped:') === 0 ? key.slice(7) : key;
    var label = family ? family.charAt(0).toUpperCase() + family.slice(1) + ' week' : 'week';
    if (v.state === 'measured' && typeof v.share === 'number') {
      return (Math.round(v.share * 1000) / 10).toFixed(1) + '% of the ' + label + ' went elsewhere';
    }
    if (v.state === 'not_measurable') return label + ': not measurable';
    return label + ': not observed (quota probe off?)';
  });
  return parts.join(' \u00b7 ');
}

/**
 * The prepaid-credit read-out for one API-key account (accounts[].credit), or
 * null when it has none. One phrase per fact, joined with " · ":
 *
 *   "$176.55 of $200.00 left ($23.45 spent) · renews in 26d (2026-12-02) · Admin API cost report, read 4m ago"
 *   "at most $191.20 of $200.00 left ($8.80 spent) · renews in 26d (2026-12-02) · estimate: replies through this proxy only, since 2026-11-02"
 *
 * plus "incomplete: …" naming any model the local estimate could not price,
 * and "cost report failed: …" while the admin read is failing. Never a zero
 * for a spend that was not read: "spend not read yet" instead.
 *
 * Pure and closure-free on purpose, like outsideSpendText: the dashboard
 * serializes it into its page with toString().
 *
 * @param {any} credit  a creditView (api-credit.js)
 * @param {number} now  ms epoch
 * @returns {string|null}
 */
export function creditText(credit, now) {
  if (!credit || typeof credit !== 'object') return null;
  var exp = typeof credit.exponent === 'number' ? credit.exponent : 2;
  var sym = credit.currency === 'USD' ? '$' : '';
  var money = function (/** @type {number} */ minor) {
    var t = (minor / Math.pow(10, exp)).toLocaleString('en-US', { minimumFractionDigits: exp, maximumFractionDigits: exp });
    return sym ? sym + t : t + (credit.currency ? ' ' + credit.currency : '');
  };
  var ago = function (/** @type {unknown} */ stamp) {
    var t = typeof stamp === 'string' ? Date.parse(stamp) : NaN;
    if (!isFinite(t)) return null;
    var m = Math.max(0, Math.round((now - t) / 60000));
    if (m < 1) return 'just now';
    if (m < 60) return m + 'm ago';
    var h = Math.round(m / 60);
    return h < 48 ? h + 'h ago' : Math.round(h / 24) + 'd ago';
  };
  var parts = [];
  var amount = typeof credit.amountMinor === 'number' ? money(credit.amountMinor) : '?';
  if (typeof credit.remainingMinor !== 'number') {
    parts.push(amount + ' credit, spend not read yet');
  } else {
    var left = (credit.upperBound ? 'at most ' : '') + money(credit.remainingMinor) + ' of ' + amount + ' left';
    left += credit.exceededMinor > 0 ? ', exceeded by ' + money(credit.exceededMinor) : ' (' + money(credit.spentMinor || 0) + ' spent)';
    parts.push(left);
  }
  var end = typeof credit.cycleEnd === 'string' ? Date.parse(credit.cycleEnd) : NaN;
  if (isFinite(end)) {
    var hours = Math.max(0, Math.floor((end - now) / 3600000));
    parts.push('renews in ' + (hours >= 48 ? Math.floor(hours / 24) + 'd' : hours + 'h') + ' (' + credit.cycleEnd.slice(0, 10) + ')');
  }
  if (credit.source === 'admin') {
    var read = ago(credit.asOf);
    parts.push('Admin API cost report' + (read ? ', read ' + read : ''));
  } else if (credit.source === 'local') {
    parts.push('estimate: replies through this proxy only' + (typeof credit.trackedSince === 'string' ? ', since ' + credit.trackedSince.slice(0, 10) : ''));
  }
  if (credit.incomplete) {
    var n = credit.incomplete.replies || 0;
    var names = (credit.incomplete.models || []).map(function (/** @type {any} */ m) { return m.model; }).join(', ');
    parts.push('incomplete: ' + n + ' unpriced repl' + (n === 1 ? 'y' : 'ies') + (names ? ' (' + names + ')' : ''));
  }
  if (credit.error) {
    var failed = ago(credit.error.at);
    parts.push('cost report failed: ' + credit.error.message + (failed ? ' (' + failed + ')' : ''));
  }
  return parts.join(' \u00b7 ');
}

/**
 * The fleet forecast as one line, or null when there is none (#550):
 *
 *   "all accounts out in ~31h (weekly), first back 4h later"
 *   "all accounts out now (5h), first back in 2h"
 *
 * Pure and closure-free on purpose, like forecastText: the dashboard
 * serializes it into its page with toString().
 *
 * @param {{allOutAt?: number|null, firstBackAt?: number|null, boundBy?: string|null, ratePerDay?: number|null}|null|undefined} fleet
 * @param {number} now  ms epoch
 * @returns {string|null}
 */
export function fleetForecastText(fleet, now) {
  if (!fleet || typeof fleet.allOutAt !== 'number') return null;
  /** @param {number} ms */
  var dur = function (ms) {
    var minutes = Math.max(1, Math.round(ms / 60000));
    if (minutes < 60) return minutes + 'm';
    var hours = Math.round(minutes / 60);
    if (hours < 48) return hours + 'h';
    var days = Math.floor(hours / 24);
    var rem = hours % 24;
    return rem ? days + 'd' + rem + 'h' : days + 'd';
  };
  var out = fleet.allOutAt > now;
  var bucket = fleet.boundBy === '5h' ? '5h' : 'weekly';
  var text = 'all accounts out ' + (out ? 'in ~' + dur(fleet.allOutAt - now) : 'now') + ' (' + bucket + ')';
  var back = fleet.firstBackAt;
  if (typeof back === 'number' && back > now) {
    text += out ? ', first back ' + dur(back - fleet.allOutAt) + ' later' : ', first back in ' + dur(back - now);
  }
  return text;
}

/**
 * The burn-rate forecast for one account, or null when there is nothing to
 * warn about (#475). One phrase per weekly window that, at the learned rate,
 * reaches its switch threshold before it resets:
 *
 *   "week reaches 98% in ~31h, resets in 52h"
 *   "Fable week reaches 95% in ~5h, resets in 2d4h"
 *
 * A window that resets first is the good case and gets no sentence; so does a
 * window the learner has no rate for yet. A window with no known reset still
 * gets the first half, since nothing says it resets first.
 *
 * Pure and closure-free on purpose, like outsideSpendText: the dashboard
 * serializes it into its page with toString().
 *
 * @param {Record<string, {ratePerHour?: number|null, threshold?: number, reachesThresholdAt?: number|null, resetAt?: number|null}>|null|undefined} forecast
 * @param {number} now  ms epoch
 * @returns {string|null}
 */
export function forecastText(forecast, now) {
  var f = forecast || {};
  /** @param {number} ms */
  var dur = function (ms) {
    var minutes = Math.max(1, Math.round(ms / 60000));
    if (minutes < 60) return minutes + 'm';
    var hours = Math.round(minutes / 60);
    if (hours < 48) return hours + 'h';
    var days = Math.floor(hours / 24);
    var rem = hours % 24;
    return rem ? days + 'd' + rem + 'h' : days + 'd';
  };
  var keys = Object.keys(f).sort(function (a, b) {
    if (a === 'unified7d') return -1;
    if (b === 'unified7d') return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  var parts = [];
  for (var i = 0; i < keys.length; i++) {
    var key = keys[i];
    var v = f[key] || {};
    var at = v.reachesThresholdAt;
    if (typeof at !== 'number' || !(at > now)) continue;
    var reset = typeof v.resetAt === 'number' && v.resetAt > now ? v.resetAt : null;
    if (reset != null && at >= reset) continue;
    var family = key === 'unified7d' ? ''
      : key === 'unified7dFable' ? 'fable'
      : key === 'unified7dSonnet' ? 'sonnet'
      : key.indexOf('scoped:') === 0 ? key.slice(7) : key;
    var label = family ? family.charAt(0).toUpperCase() + family.slice(1) + ' week' : 'week';
    var pct = typeof v.threshold === 'number' ? Math.round(v.threshold * 100) + '%' : 'its threshold';
    var reach = dur(at - now);
    var resetText = reset != null ? dur(reset - now) : null;
    // Rounded separately, the two can print alike; the threshold still comes first.
    parts.push(label + ' reaches ' + pct + ' in ~' + reach
      + (resetText == null ? '' : resetText === reach ? ', just before it resets' : ', resets in ' + resetText));
  }
  return parts.length ? parts.join(' \u00b7 ') : null;
}

/**
 * Whether an account's Session (five-hour) row is drawn. A plan that meters no
 * session window (`sessionWindowStated === false`) has none to draw, and an
 * empty row would read as "unknown" for something that does not exist. A
 * reading that is still there is drawn whatever the flag says: it may be the
 * one keeping the account out of rotation.
 *
 * One rule for `teamclaude status`, the TUI row and the dashboard card (#511).
 * Closure-free: the dashboard serializes it into its page with toString().
 *
 * @param {{sessionWindowStated?: boolean, unified5h?: number|null}|null|undefined} quota
 * @returns {boolean}
 */
export function showSessionRow(quota) {
  var q = quota || {};
  return q.sessionWindowStated !== false || q.unified5h != null;
}

/**
 * showSessionRow's rule for the shared weekly window, which a Team seat lacks.
 *
 * @param {{weeklyWindowStated?: boolean, unified7d?: number|null}|null|undefined} quota
 * @returns {boolean}
 */
export function showWeeklyRow(quota) {
  var q = quota || {};
  return q.weeklyWindowStated !== false || q.unified7d != null;
}

/**
 * The free-reset-credit line, or null when this account holds none.
 *
 * Its own line rather than another bar: every bar above measures an allowance
 * running down, while this counts something the account can spend to put one
 * back. `applicable` is named alongside because a credit upstream would
 * currently decline to apply is a different situation from one it would honour,
 * and the count on its own reads the same either way.
 *
 * The reading's age rides along ("as of 3h ago"): the count is only refreshed
 * by the usage probe, which is off by default, so how old it is says how much
 * it is worth. Past RESET_CREDIT_MAX_AGE_MS the line is dropped altogether.
 *
 * @param {Record<string, any>|null|undefined} account  a row of the status payload
 * @param {ReturnType<typeof colors>} paint
 * @param {number} [now]  ms epoch the age is measured from
 */
export function resetCreditLine(account, paint, now = Date.now()) {
  const credits = account?.quota?.resetCredits;
  const { general, fable, generalExpiresAt, fableExpiresAt } = heldResetKinds(account?.quota, now);
  if (!general && !fable) return null;
  // Both kinds held on different dates: each is dated in place, since they can
  // lapse months apart. Otherwise the one date goes with the notes.
  const both = general > 0 && fable > 0 && generalExpiresAt !== fableExpiresAt;
  const dated = (/** @type {string} */ text, /** @type {number|null} */ at) => (both && at != null ? `${text} (expires ${formatDuration(at - now)})` : text);
  const held = [];
  if (general) held.push(dated(`${general} free rate-limit reset ${general === 1 ? 'credit' : 'credits'}`, generalExpiresAt));
  if (fable) held.push(dated(`${fable} Fable ${fable === 1 ? 'reset' : 'resets'}`, fableExpiresAt));
  const notes = [];
  if (credits.applicable === 0) notes.push('none applicable to a window right now');
  const soleExpiry = both ? null : (general ? generalExpiresAt : fableExpiresAt);
  if (soleExpiry != null) notes.push(`expires ${formatDuration(soleExpiry - now)}`);
  if (Number.isFinite(credits.seenAt)) notes.push(`as of ${formatAgo(Math.min(credits.seenAt, now), now)}`);
  const note = notes.length ? ` — ${notes.join(', ')}` : '';
  return `${paint.dim('Reset'.padEnd(8))} ${paint.cyan(held.join(', '))}${paint.gray(note)}`;
}

/**
 * The ChatGPT credits a Codex account holds, or null when it holds none or
 * nothing has said: `ChatGPT  2,500 credits — billed past plan limits, as of
 * 3h ago`. They are money already paid, and what the extra-usage fallback
 * (accounts[].allowExtraUsage) bills once the plan's windows are spent, so the
 * line says whether the proxy is allowed to draw on them.
 *
 * @param {Record<string, any>|null|undefined} account  a row of the status payload
 * @param {ReturnType<typeof colors>} paint
 * @param {number} [now]  ms epoch the age is measured from
 */
export function codexCreditsLine(account, paint, now = Date.now()) {
  const credits = account?.quota?.codexCredits;
  if (!credits || typeof credits !== 'object') return null;
  if (credits.unlimited !== true && credits.hasCredits !== true) return null;
  const held = credits.unlimited === true ? 'unlimited credits'
    : Number.isFinite(credits.balance) ? `${Number(credits.balance).toLocaleString('en-US', { maximumFractionDigits: 2 })} credits`
      : 'credits held';
  const notes = [account.allowExtraUsage === true ? 'billed past plan limits' : 'not used past plan limits (allowExtraUsage is off)'];
  if (Number.isFinite(credits.seenAt)) notes.push(`as of ${formatAgo(Math.min(credits.seenAt, now), now)}`);
  return `${paint.dim('ChatGPT'.padEnd(8))} ${paint.cyan(held)}${paint.gray(` — ${notes.join(', ')}`)}`;
}

/**
 * The auto-redeem policy's standing on this account: whether the automatic
 * policy may spend one of its reset credits, why not when it may not, and what
 * a credit spent now would buy (a Codex reset restarts the 7-day timer, so a
 * credit is worth the days left to the natural reset over seven).
 *
 * Drawn only where the payload carries the block — Codex rows from a server
 * that computes it — so an older server, or a Claude row, prints nothing.
 *
 * @param {Record<string, any>|null|undefined} account  a row of the status payload
 * @param {ReturnType<typeof colors>} paint
 */
export function autoRedeemLine(account, paint) {
  const view = account?.autoRedeem;
  if (!view || typeof view !== 'object') return null;
  // The weeks and the days as the server states them, each to the step below
  // from one reading (codex-reset-policy.js), so they cannot disagree on one
  // line; worked back from the weeks only for a server older than the field.
  const days = Number.isFinite(view.daysToReset) ? view.daysToReset : view.creditValueWeeks * 7;
  const value = Number.isFinite(view.creditValueWeeks)
    ? `credit worth ${view.creditValueWeeks.toFixed(2)} of a week (${days.toFixed(1)}d to reset)`
    : 'credit value unknown (no reset time)';
  const state = view.armed
    ? paint.green('armed')
    : `${paint.yellow('exempt')}${view.exemptReason ? paint.gray(` — ${safeLine(view.exemptReason, 160)}`) : ''}`;
  return `${paint.dim('Redeem'.padEnd(8))} ${state}${paint.gray(`, ${value}`)}`;
}

// How long a reset-credit reading is worth showing. Nothing refreshes the count
// but the usage probe, and the probe is off by default, so a credit that was
// redeemed or expired would otherwise stay on screen indefinitely. A week is the
// longest Codex window: past it, every window the credit could have reset has
// reset on its own, and the reading describes a situation that is gone.
export const RESET_CREDIT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How many reset credits to REPORT for this quota: the held count while the
 * reading is fresh, 0 once it is older than RESET_CREDIT_MAX_AGE_MS or states
 * no positive count, less any kind past its own stated expiry (heldResetKinds). One rule for the status screen and the TUI row, so the two
 * cannot disagree about whether a credit is there (the dashboard page applies
 * the same cut-off in its own serialized helper).
 *
 * A reading with no `seenAt` is shown: its age is unknown rather than old, and
 * every reading the proxy stores itself is stamped.
 *
 * @param {Record<string, any>|null|undefined} quota
 * @param {number} [now]  ms epoch the age is measured from
 * @returns {number}
 */
export function heldResetCredits(quota, now = Date.now()) {
  const { general, fable } = heldResetKinds(quota, now);
  return general + fable;
}

/**
 * The reported resets by kind, each with when it lapses: `general` (every
 * Codex credit, and a Claude reset that clears the shared windows) and `fable`
 * (see bankedResets in oauth.js). Both are 0 for a reading heldResetCredits
 * would not report, and a kind past its own expiry is 0 while the other stands.
 *
 * A reading without `fableExpiresAt` (Codex, or one stored before the kinds
 * were dated apart) has one `expiresAt` for everything it holds.
 *
 * @param {Record<string, any>|null|undefined} quota
 * @param {number} [now]
 * @returns {{general: number, fable: number, generalExpiresAt: number|null, fableExpiresAt: number|null}}
 */
export function heldResetKinds(quota, now = Date.now()) {
  const none = { general: 0, fable: 0, generalExpiresAt: null, fableExpiresAt: null };
  const credits = quota?.resetCredits;
  const available = credits?.available;
  if (!Number.isFinite(available) || available <= 0) return none;
  if (Number.isFinite(credits.seenAt) && now - credits.seenAt > RESET_CREDIT_MAX_AGE_MS) return none;
  const at = (/** @type {unknown} */ v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const generalExpiresAt = at(credits.expiresAt);
  const fableExpiresAt = 'fableExpiresAt' in credits ? at(credits.fableExpiresAt) : generalExpiresAt;
  let fable = Number.isFinite(credits.fable) && credits.fable > 0 ? Math.min(credits.fable, available) : 0;
  let general = available - fable;
  // A grant past its stated expiry is gone whatever the last reading said.
  if (generalExpiresAt != null && generalExpiresAt <= now) general = 0;
  if (fableExpiresAt != null && fableExpiresAt <= now) fable = 0;
  return {
    general,
    fable,
    generalExpiresAt: general ? generalExpiresAt : null,
    fableExpiresAt: fable ? fableExpiresAt : null,
  };
}

// Upstream refused the account itself: its words, and its link when the
// shortened words lost it.
function refusalText(/** @type {Record<string, any>} */ err) {
  const detail = safeLine(err.detail, 200);
  const link = err.link && !detail.includes(err.link) ? ` ${sanitizeText(err.link)}` : '';
  return `refused by upstream: ${detail}${link} — once resolved, run: ${safeLine(err.remedy, 40)}`;
}

/**
 * `; last good refresh 3d ago` beside a rejected refresh token, when this
 * process saw one succeed (#629); empty otherwise.
 * @param {any} account
 * @param {any} err
 */
function lastGoodRefresh(account, err) {
  if (err?.code !== 'refresh_rejected' || !Number.isFinite(account?.lastRefreshAt)) return '';
  return `; last good refresh ${formatAgo(account.lastRefreshAt, Date.now())}`;
}

/**
 * How many of the reported resets are Fable resets (see bankedResets in
 * oauth.js): 0 wherever heldResetCredits reports none, and never more than it
 * does. A Codex reading carries no `fable` count, so all of its credits stay
 * general ones.
 *
 * @param {Record<string, any>|null|undefined} quota
 * @param {number} [now]
 */
export function heldFableResets(quota, now = Date.now()) {
  return heldResetKinds(quota, now).fable;
}

export function unavailableLine(account, paint) {
  const reason = account?.unavailable;
  if (!reason) return null;
  // Not blocked: it keeps serving the conversations on it, and says how many.
  if (reason === 'cordoned') {
    const left = Number.isFinite(account.cordonRemaining) ? `; ${account.cordonRemaining} still on it` : '';
    return `${paint.dim('Cordoned'.padEnd(8))} ${paint.yellow(`takes no new conversations${left}`)}`;
  }
  // A refusal outlasts a cap or a cooldown ranked above it, so it is named
  // whatever `unavailable` says, short of the operator's own disable.
  const refused = reason !== 'disabled' && isRefused(account);
  const err = reason === 'error' ? account.errorReason : null;
  const text = refused ? refusalText(account.errorReason)
    : reason === 'billing' && account.billingHold === 'credit' ? BILLING_CREDIT_TEXT
    : !err ? UNAVAILABLE_TEXT[reason] || safeLine(reason, 64)
    : `needs a re-login: ${safeLine(err.detail, 120)}${lastGoodRefresh(account, err)} — run: ${safeLine(err.remedy, 40)}`;
  // An account serving as the extra-usage fallback reads as out of quota like
  // any other, yet is taking traffic and billing for it. Say so on the line
  // that would otherwise tell the operator it is idle.
  if (account.onExtraUsage) {
    // With `preferExtraUsage` the account is past its threshold by the
    // operator's own choice, so while it can still serve that way the line
    // says what it is doing and not that it is blocked. Without the key the
    // line is the one it always was.
    if (account.preferExtraUsage === true && account.fallbackTier) {
      return `${paint.dim('Usage'.padEnd(8))} ${paint.red('serving on extra usage (paid overage), billing')}`;
    }
    return `${paint.dim('Blocked'.padEnd(8))} ${paint.yellow(text)} ${paint.red('\u2014 serving on extra usage (paid overage), billing')}`;
  }
  // Past its switch threshold, yet the fallback could still serve from it
  // (AccountManager.fallbackTier). Included quota is known from the buckets.
  // Paid credits are not: the tier is 'paid' whenever nothing says overage is
  // off, which includes an account whose usage was never probed, so the line
  // claims credits only when the spend reading says overage is on upstream,
  // or a Codex account's credits reading says it holds some.
  const capacity = account.fallbackTier === 'free' ? 'included quota available past switch threshold'
    : account.fallbackTier === 'paid' && account.quota?.spend?.enabled === true ? 'subscription usage credits available'
    : account.fallbackTier === 'paid' && (account.quota?.codexCredits?.unlimited === true || account.quota?.codexCredits?.hasCredits === true) ? 'ChatGPT credits available'
    : null;
  if (capacity) {
    const policy = account.preferExtraUsage === true ? 'extra-usage preference enabled' : 'fallback after normal rotation';
    return `${paint.dim('Fallback'.padEnd(8))} ${paint.yellow(capacity)} (${policy})`;
  }
  return `${paint.dim('Blocked'.padEnd(8))} ${paint.yellow(text)}`;
}

/**
 * When the account's refresh token lapses and a new sign-in is due — only for
 * an account with a known date: one its provider or imported credential file
 * stated (#674), or the 30 days a Claude sign-in that stated none is given; a
 * row with none gets no line. Yellow, with the command, once
 * it is within the warning window or past. A long-lived account gets the same
 * row for the token itself, which lapses a year after its login.
 * @param {any} account
 * @param {ReturnType<typeof colors>} paint
 * @param {number} [now]
 */
export function loginExpiryLine(account, paint, now = Date.now()) {
  const view = accountRefreshTokenExpiry(account, now);
  if (!view) return null;
  const label = paint.dim('Login'.padEnd(8));
  if (!view.warn) return `${label} ${view.text}`;
  return `${label} ${paint.yellow(view.text)} ${paint.gray(`\u2014 run: ${loginCommandFor(account)}`)}`;
}

/**
 * Why a `login --long-lived` account shows less than its neighbours: its token
 * serves inference only, so no plan, usage read or probe stands behind the
 * row, and its quota bars stay empty until a response of its own states them.
 * @param {any} account
 * @param {ReturnType<typeof colors>} paint
 */
export function longLivedLine(account, paint) {
  if (account?.longLived !== true) return null;
  return `${paint.dim('Token'.padEnd(8))} long-lived, inference only: plan and usage are not read, quota is taken from response headers`;
}

// Upstream's refusal outlives its cooldown, so the account reads as denied
// until it serves again rather than healthy between re-checks.
/** @param {any} account @param {number} now @param {ReturnType<typeof colors>} paint */
function entitlementLine(account, now, paint) {
  const denial = account?.entitlementDenial;
  if (!denial) return null;
  const since = formatAgo(denial.since, now);
  // The payload can come from another process: only a whole number is a count.
  const count = Number.isSafeInteger(denial.count) ? denial.count : 1;
  const when = count > 1 ? `${count} in a row, first ${since}` : since;
  const text = safeLine(denial.detail ?? '', 200) || 'OAuth entitlement denied';
  return `${paint.dim('Denied'.padEnd(8))} ${paint.yellow(text)} ${paint.dim(`\u2014 ${when}`)}`;
}

// A plan that does not serve a model bars only that model, so the account
// still reads active above. Like the entitlement line, an entry outlives its
// cooldown until a later request for the model is served.
/** @param {any} account @param {number} now @param {ReturnType<typeof colors>} paint */
function modelDenialLine(account, now, paint) {
  const denials = Array.isArray(account?.modelDenials) ? account.modelDenials : [];
  if (!denials.length) return null;
  const models = denials.map((/** @type {any} */ d) => {
    const until = parseTs(d?.until);
    // The payload can come from another process: only a whole number is a count.
    const count = Number.isSafeInteger(d?.count) ? d.count : 1;
    const wait = until && until > now ? `retry in ${formatDuration(until - now)}` : 're-admitted';
    return `${safeLine(d?.model ?? '', 64) || '?'} (${wait}${count > 1 ? `, ${count} in a row` : ''})`;
  });
  return `${paint.dim('Models'.padEnd(8))} ${paint.yellow(`plan does not serve ${models.join(', ')}`)}`;
}

// A family the plan wants usage credits for bars only that family, so the
// account still reads active above. The entry outlives its hold until a later
// request for the family is served.
/** @param {any} account @param {number} now @param {ReturnType<typeof colors>} paint */
export function familyRefusalLine(account, now, paint) {
  const refusals = Array.isArray(account?.familyRefusals) ? account.familyRefusals : [];
  if (!refusals.length) return null;
  const families = refusals.map((/** @type {any} */ r) => {
    const until = parseTs(r?.until);
    // The payload can come from another process: only a whole number is a count.
    const count = Number.isSafeInteger(r?.count) ? r.count : 1;
    const why = r?.reason === 'allowance-spent' ? 'included allowance spent' : 'not in plan';
    const wait = until && until > now ? `re-check in ${formatDuration(until - now)}` : 're-checked on the next request';
    return `${familyLabel(safeLine(r?.family ?? '', 16) || 'other')} ${why} (usage credits required; ${wait}${count > 1 ? `, ${count} in a row` : ''})`;
  });
  return `${paint.dim('Credits'.padEnd(8))} ${paint.yellow(families.join(', '))}`;
}

/**
 * @param {any} account
 * @param {any} paint
 * @param {number} [now]
 */
export function subscriptionLostLine(account, paint, now = Date.now()) {
  const lost = account?.subscriptionLost;
  if (!lost) return null;
  const since = parseTs(lost.since);
  const when = since ? ` (since ${formatAgo(Math.min(since, now), now)})` : '';
  const text = `its OAuth profile no longer shows the Claude ${safeLine(lost.plan, 16)} plan${when}`;
  return `${paint.dim('Plan'.padEnd(8))} ${paint.yellow(text)} ${paint.gray('\u2014 renew the plan or disable the account')}`;
}

// Compact names for the "switch NN%" line below — short enough that several
// can sit on one line (`switch 7d 90%, fable 80%`), and the same short form
// `teamclaude threshold <bucket>=<pct>` already uses on the command line.
/** @type {Object<string, string>} */
const THRESHOLD_BUCKET_LABELS = {
  unified5h: '5h', unified7d: '7d', unified7dSonnet: 'sonnet', unified7dFable: 'fable',
  tokens: 'tokens', requests: 'requests',
};

/**
 * "switch at 100%" / "switch 7d 90%, fable 80%" — this account's OWN
 * switchThreshold (issue #409), shown ONLY where it actually moves rotation
 * away from the fleet-wide setting a bare read of the header row already
 * named. Silent for an account with no override, and silent for one whose
 * table merely repeats the fleet's own numbers — the diff, not the config, is
 * what earns a line (see switchThresholdDiffs).
 *
 * `default` reads as "at" rather than the bucket name: it is the account's
 * own bare-number override, or its table's own `default`, and neither is a
 * quota window a reader would recognise as a bucket.
 * @param {any} account
 * @param {any} status
 * @param {any} paint
 */
export function thresholdLine(account, status, paint) {
  /** @param {string} bucket */
  const fleetFor = bucket => resolveFleetThreshold(status.switchThreshold, status.switchThresholds, bucket);
  const diffs = switchThresholdDiffs(account?.switchThreshold, fleetFor);
  if (!diffs.length) return null;
  const parts = diffs.map(({ bucket, value }) => {
    const label = bucket === 'default' ? 'at' : (THRESHOLD_BUCKET_LABELS[bucket] || bucket);
    return `${label} ${formatPercent(value)}`;
  });
  return `${paint.dim('Switch'.padEnd(8))} ${paint.cyan(`switch ${parts.join(', ')}`)}`;
}

/**
 * "Egress   via socks5h://alice:***@host:1080" — the account's OWN egress
 * proxy (accounts[].routing), or null when it has none: the fleet path needs
 * no line. The status payload carries it already password-masked; a renderer
 * against the live manager (which holds the parsed object) gets the same
 * masked string out of describeRouting.
 * @param {any} account
 * @param {any} paint
 */
export function egressProxyLine(account, paint) {
  const r = account?.routing;
  if (!r) return null;
  const text = typeof r === 'string' ? r : describeRouting(r);
  if (!text) return null;
  return `${paint.dim('Egress'.padEnd(8))} ${paint.cyan(`via ${text}`)}`;
}

/**
 * "Ends     2026-12-01 (in 6 days)" — the end time the operator set for the
 * account (accounts[].endsAt), or null when it has none. Yellow while it is
 * ahead, since that is when it moves traffic; gray once passed, when it is
 * only a record.
 * @param {any} account
 * @param {number} now
 * @param {any} paint
 */
export function endsAtLine(account, now, paint) {
  const endsAt = account?.endsAt;
  // The payload can come from another process: only a real instant is drawn.
  if (typeof endsAt !== 'number' || !Number.isFinite(endsAt) || endsAt <= 0) return null;
  return `${paint.dim('Ends'.padEnd(8))} ${(endsAt > now ? paint.yellow : paint.gray)(describeEndsAt(endsAt, now))}`;
}

function colors(enabled) {
  const wrap = code => value => enabled ? `${ESC}${code}m${value}${RESET}` : String(value);
  return {
    rgb: (r, g, b, value) => enabled ? `${ESC}38;2;${r};${g};${b}m${value}${RESET}` : String(value),
    bold: wrap(1),
    dim: wrap(2),
    gray: wrap(90),
    green: wrap(32),
    yellow: wrap(33),
    red: wrap(31),
    blue: wrap(34),
    magenta: wrap(35),
    cyan: wrap(36),
  };
}

// Paint a route's name/globs in its configured color, defaulting to cyan.
function paintRoute(paint, color, value) {
  const fn = ROUTE_COLORS.includes(String(color || '').toLowerCase()) ? paint[color.toLowerCase()] : paint.cyan;
  return fn(value);
}

// The routing table: one line per route (configured first, then auto-detected),
// listing the model globs it matches and the accounts it can use, each colored
// by live eligibility. Auto-created routes (a family metered separately with no
// configured route) are tagged (auto); a bucket override shows in [brackets].
function routingLines(routes, blocked, paint) {
  if (!Array.isArray(routes) || routes.length === 0) return [];
  const lines = [paint.bold('Routing')];
  for (const route of routes) {
    const globs = (route.match || []).map(nameText);
    const match = globs.join(', ');
    // A route every one of whose globs is blocked can carry no traffic at all —
    // say so, rather than listing eligible accounts it will never reach.
    const routeBlocked = globs.length > 0
      && globs.every(g => blocked.some(p => modelGlobOverlaps(p, g)));
    const accounts = routeBlocked
      ? paint.red('blocked')
      : (route.accounts || [])
        .map(a => (a.eligible ? paint.green(nameText(a.name)) : paint.red(nameText(a.name)))).join(' ') || paint.gray('(none)');
    const tag = route.autocreated ? paint.dim(' (auto)') : route.bucket ? paint.dim(` [${nameText(route.bucket)}]`) : '';
    const pin = route.pinned ? paint.dim(` [pinned: ${nameText(route.pinned)}]`) : '';
    // padEnd on the raw text, color after, so ANSI codes don't throw off alignment.
    const label = paintRoute(paint, route.color, match.padEnd(16));
    lines.push(`  ${label} ${paint.dim('→')} ${accounts}${tag}${pin}`);
  }
  lines.push('');
  return lines;
}

// `currentAccount` is the ROTATION CURSOR. Under ADAPTIVE distribution that is
// not the account serving the traffic: the adaptive picker scores every
// candidate per session and never moves the cursor, so it is just where a
// SESSION-LESS request would go, and reporting it as "Active" points at one
// account while several are serving. Observed live: the cursor sat on an
// account holding a 34% share while the account beside it held 66%.
//
// So the label follows the mode. Off — and in plain even distribution, whose
// picker still walks from the cursor — the cursor is the active account and
// the row reads as it always has. Adapting, the cursor is named for what it is
// and the accounts actually carrying sessions are listed instead.
function activeLabel(adaptiveMode) {
  return adaptiveMode ? 'Serving' : 'Active';
}

// A session count off the wire: anything that is not a finite number is zero.
function sessionCount(account) {
  return Number.isFinite(account?.sessions) ? account.sessions : 0;
}

function formatActive(status, currentAccount, adaptiveMode, paint) {
  if (!adaptiveMode) return paint.cyan(currentAccount || 'none');
  const serving = (status.accounts || []).filter(a => sessionCount(a) > 0);
  const cursor = paint.dim(`cursor ${currentAccount || 'none'}`);
  if (!serving.length) {
    // Nothing is running, so the cursor is the only answer there is — but say
    // that it is the cursor, since the next request may not go there.
    return `${paint.dim('idle')} ${cursor}`;
  }
  const named = serving
    .sort((a, b) => sessionCount(b) - sessionCount(a))
    .map(a => `${paint.cyan(nameText(a.name))} ${paint.dim(`${sessionCount(a)}`)}`)
    .join(paint.dim(' · '));
  return `${named}  ${cursor}`;
}

function renderAccountHeader(account, currentAccount, paint, now, followSessions = false) {
  const acctName = nameText(account.name);
  // Under adaptive distribution the marker follows the sessions rather than the
  // cursor, so the accounts flagged here are the ones the fleet is running on.
  const current = followSessions ? sessionCount(account) > 0 : acctName === currentAccount;
  const marker = current ? paint.cyan('>') : ' ';
  const shown = current ? paint.bold(acctName) : acctName;
  const status = formatAccountStatus(account, now, paint);
  const org = account.orgName ? ` ${paint.dim(nameText(account.orgName))}` : '';
  const sessions = sessionCount(account);
  const sess = sessions
    ? ` ${paint.dim(`${sessions} sess${formatSessionBuckets(account.sessionsByBucket)}`)}`
    : '';
  // The opt-in is shown even while unused, so an operator can tell before the
  // fleet runs dry which accounts would start billing; serving on it is said
  // in red on the Blocked line (see unavailableLine).
  const xu = account.allowExtraUsage === true ? ', extra usage allowed' : '';
  // A last resort (accounts[].afterResets) reads as available like any other
  // account; this says why it sits idle while the rest of the pool serves.
  const ar = account.afterResets === true ? ', after resets' : '';
  return `${marker} ${shown} ${paint.dim(`(${safeLine(account.type, 16)}, prio ${account.priority || 0}${xu}${ar})`)} ${status}${org}${sess}`;
}

// "3f2a1b9c → api-1, 9d0e4c11 → work" — each pinned session by the prefix the
// activity view shows, and the account it is held on.
/** @param {any[]} pins @param {any} paint */
export function formatSessionPins(pins, paint) {
  return pins.map((/** @type {any} */ p) => `${nameText(String(p?.session ?? ''))} → ${paint.cyan(nameText(String(p?.account ?? '')))}`).join(', ');
}

// "2 active / 3 known · distributing" — the running-sessions readout. While a
// distribution toggle drains, say so and how many sessions are left to finish,
// so "single-account" is not claimed before it is actually true.
function formatSessions(sessions, paint) {
  const active = sessions.active || 0;
  const known = sessions.known || 0;
  const draining = sessions.draining || 0;
  let mode;
  // Name WHICH distribution is running: "distributing" and "adapting" pick
  // different accounts for the same fleet, so an operator reading the line
  // needs to know which rule produced what they are looking at.
  if (sessions.mode === 'adaptive') mode = paint.green('adapting');
  else if (sessions.mode === 'load') mode = paint.green('distributing by load');
  else if (sessions.distribute) mode = paint.green('distributing');
  else if (draining) mode = paint.yellow(`draining ${draining}`);
  else mode = paint.dim('single-account');
  return `${active} active / ${known} known ${paint.dim('·')} ${mode}`;
}

// Weekly buckets, named for the model family an operator thinks in rather than
// for the quota field. 'unified7d' is deliberately "opus+": it is the SHARED
// weekly bucket, so Opus, Haiku and anything unclassified all meter there
// together — calling it "opus" would misreport the other two as absent.
const BUCKET_LABELS = {
  unified7d: 'opus+',
  unified7dFable: 'fable',
  unified7dSonnet: 'sonnet',
};

// " (opus+ 2, fable 1)" — which families an account's sessions are on. A session
// holding two families on one account appears in both, so these can sum to more
// than the total they follow; that is the same double-count the per-account
// totals already carry against `active`, for the same reason.
//
// Suppressed when there is only one family in play: "3 sess (opus+ 3)" adds a
// parenthesis and no information, and the breakdown exists to show a split.
function formatSessionBuckets(byBucket) {
  const entries = Object.entries(byBucket || {}).filter(([, n]) => Number.isFinite(n) && n > 0);
  if (entries.length < 2) return '';
  entries.sort((a, b) => b[1] - a[1]);
  return ` (${entries.map(([b, n]) => `${bucketLabel(b)} ${n}`).join(', ')})`;
}

// A bucket key is a quota field name on our side, but it arrives in the status
// payload like everything else, so an unknown one is printed stripped and short.
function bucketLabel(key) {
  return BUCKET_LABELS[key] || safeLine(key, 24);
}

// A number in the adaptive readout, or `?` when the payload did not carry one:
// an older server omits fields, a hostile one sends strings, and neither may
// throw inside `teamclaude status`.
function pct(value, digits) {
  return Number.isFinite(value) ? `${(value * 100).toFixed(digits)}%` : '?';
}
function num(value, digits = 0) {
  return Number.isFinite(value) ? value.toFixed(digits) : '?';
}

// The adaptive row for one account, or null when the mode is off (getStatus
// sends an empty list) or this account predates the snapshot.
// Matched on the stripped name, the form the account header was rendered in.
function adaptiveFor(status, name) {
  const rows = Array.isArray(status.adaptive) ? status.adaptive : [];
  return rows.find(r => r && typeof r === 'object' && nameText(r.name) === name) || null;
}

// The Codex quota windows a Codex account's adaptive score can come from. Codex
// has no Claude family buckets, so its row names the window instead.
const CODEX_WINDOW_LABELS = /** @type {Record<string, string>} */ ({ unified7d: 'weekly', unified5h: '5h' });

// What an adaptive row says its score is measured against. A Codex row names its
// own window ("codex weekly"); every other row names the Claude bucket, as it
// always has. A row with no provider is an Anthropic one, from an older server.
/** @param {any} a */
function adaptiveLabel(a) {
  if (a.provider !== 'codex') return bucketLabel(a.bucket);
  return `codex ${CODEX_WINDOW_LABELS[a.window] || 'window'}`;
}

// The plan segment. A Codex account has no Claude multiplier, so its row names
// the ChatGPT plan it reported, or says the plan is unknown when none was.
/**
 * @param {any} a
 * @param {any} paint
 */
function adaptivePlan(a, paint) {
  if (a.provider === 'codex') {
    const plan = typeof a.planType === 'string' ? safeLine(a.planType, 32) : '';
    return plan ? `plan ${plan}` : paint.dim('plan unknown');
  }
  return a.planWeight == null
    ? paint.dim('plan unknown')
    : `plan ${Number.isFinite(a.planWeight) ? a.planWeight : '?'}x`;
}

// "next · weight 62%  ·  3 sess / 1 inflight  ·  head 38.0% of 98%  ·  plan 20x
//  ·  conc 6"; under scoring "pressure" the last three give way to "P 3.85e-6".
//
// `next` is the deterministic routing result. `weight` is the account's score
// normalized across competitors, useful for explaining why it won without
// misrepresenting the picker as a weighted random draw.
function formatAdaptive(a, paint) {
  const parts = [];
  const family = adaptiveLabel(a);
  const prefix = a.next ? `${paint.green('next')} ${paint.dim('·')} ` : '';
  parts.push(a.weight == null
    // Every candidate scored zero: the whole tier is inside its reserve, so
    // there is no weight to report and saying "0%" everywhere would imply the
    // router had stopped, which it has not.
    ? `${prefix}${paint.yellow(`weight n/a (${a.scoring === 'pressure' ? 'all zero' : 'all reserved'}, ${family})`)}`
    : `${prefix}${paint.bold(`weight ${pct(a.weight, 0)} of ${family}`)}`);
  parts.push(`${num(a.sessions)} sess / ${num(a.inFlight)} inflight`);
  if (a.scoring === 'pressure') {
    // The score is P over load: no head, plan weight or concurrency cap went into it.
    parts.push(`P ${Number.isFinite(a.placementPressure) ? a.placementPressure.toExponential(2) : '?'}`);
    if (Number.isFinite(a.fiveHourFactor)) parts.push(`5h room ${pct(a.fiveHourFactor, 0)}`);
  } else {
    parts.push(`head ${pct(a.headroom, 1)} of ${pct(a.threshold, 0)}`);
    parts.push(adaptivePlan(a, paint));
    parts.push(`conc ${num(a.concCap, 1)}`);
  }
  const line = parts.join(paint.dim('  ·  '));
  return a.competing ? line : `${paint.dim('(not competing)')} ${line}`;
}

function formatAccountStatus(account, now, paint) {
  const parts = [];
  if (account.disabled) parts.push(paint.gray('disabled'));
  if (account.cordoned === true) parts.push(paint.yellow('cordoned'));

  const status = safeLine(account.status || 'unknown', 32) || 'unknown';
  const colored = status === 'active'
    ? paint.green(status)
    : status === 'throttled'
      ? paint.yellow(status)
      : status === 'error' || status === 'exhausted'
        ? paint.red(status)
        : status;
  parts.push(colored);

  const throttleAt = parseTs(account.rateLimitedUntil);
  if (throttleAt && throttleAt > now) {
    parts.push(`throttle ${formatDuration(throttleAt - now)}`);
  }

  const entitlementAt = parseTs(account.entitlementDeniedUntil);
  if (entitlementAt && entitlementAt > now) {
    parts.push(paint.yellow(`entitlement cooldown ${formatDuration(entitlementAt - now)}`));
  }

  const routingAt = parseTs(account.routingFailedUntil);
  if (routingAt && routingAt > now) {
    parts.push(paint.yellow(`routing proxy down, retry in ${formatDuration(routingAt - now)}`));
  }

  const credentialAt = parseTs(account.credentialRejectedUntil);
  if (credentialAt && credentialAt > now) {
    parts.push(paint.yellow(`API key rejected (401), retry in ${formatDuration(credentialAt - now)}`));
  }

  // A credit hold can last weeks, so it names the date as well as the wait.
  const billingAt = parseTs(account.billingRejectedUntil);
  if (billingAt && billingAt > now) {
    parts.push(paint.yellow(account.billingHold === 'credit'
      ? `credit spent, held until ${new Date(billingAt).toISOString().slice(0, 16).replace('T', ' ')} UTC (in ${formatDuration(billingAt - now)})`
      : `billing refused, retry in ${formatDuration(billingAt - now)}`));
  }

  return parts.join(' / ');
}

// Per-account, per-family eligibility — the "some accounts are disabled for
// specific models" view. Only rendered for accounts that meter a family
// separately (a Sonnet or Fable weekly bucket), since that is the only case
// where a request's model changes where it can route. A family reads ✗ when the
// shared 5h bucket is spent (blocks everything) or when the utilization that
// GATES it is over the switch threshold, which is the higher of its own weekly
// bucket and the shared weekly one, since family spend meters into both.
//
// That gating value comes from `gatingUtilization`, the same function the router
// gates on, rather than being recomputed here: this row DISPLAYS a routing
// decision, so a second derivation of it is a copy that drifts. Reading the
// family bucket alone printed `Fable ✓` on an account the router had already
// refused, in one render.
//
// `thresholdFor` is a per-bucket lookup, `bucket => number`, not one flat
// number — a per-account switchThreshold table (#409) can set Fable's own
// bucket lower than the shared weekly's, exactly the case `_isNearQuota`
// itself honors bucket by bucket. A single shared number here would show a
// Fable override on the fleet-wide Weekly bar while the Models row quietly
// judged Fable against the fleet's number instead of the account's own —
// this row displays a routing decision, and that decision is per bucket.
/**
 * @param {any} account
 * @param {(bucket: string) => number} thresholdFor
 * @param {any} blocked
 * @param {any} now
 * @param {any} paint
 */
function modelRoutingLine(account, thresholdFor, blocked, now, paint) {
  const q = account.quota || {};
  // A family is metered here when its own weekly bucket is known, or when only
  // the learned one is: a spent reading is cleared for revalidation (see
  // refreshExpiredQuotas) while `scopedWeekly` keeps its own until that bucket's
  // reset passes. Reading the dedicated field alone, the whole row vanished from
  // an account that still routes both families. The mark stays on the dedicated
  // key regardless, which is what the router gates on.
  const metered = family => q[`unified7d${family}`] != null || q.scopedWeekly?.[family.toLowerCase()] != null;
  if (!metered('Sonnet') && !metered('Fable')) return null;
  const overThreshold = (v, bucket) => {
    const t = Number(thresholdFor(bucket));
    return v != null && !Number.isNaN(t) && v >= t;
  };
  // A per-account cap is the other ceiling a family can be over. Without it a
  // capped family reads ✓ on the very line that exists to say where a model can
  // still run, right beside the Blocked line saying it cannot.
  const overCap = (v, bucket) => {
    const cap = resolveMaxUsage(account.maxUsage, bucket);
    return cap != null && v != null && v >= cap;
  };
  // Blocks every family: the shared 5-hour bucket, and the shared weekly at its
  // CAP — family spend meters into the shared bucket, so a cap written against
  // it stops the families too (see AccountManager.capExceeded).
  const sharedOver = overThreshold(q.unified5h, 'unified5h') || overCap(q.unified5h, 'unified5h')
    || overCap(q.unified7d, 'unified7d');

  const credits = heldFamilyRefusals(account.familyRefusals, now);
  // A hold with no reset lifts at its window end, which the status row carries.
  /** @param {string} key */
  const endOf = key => account.windowEnds?.[key] ?? q[`${key}Reset`];
  const cell = (label, bucketKey) => {
    // A plan that wants usage credits for the family cannot serve it either.
    if (credits.has(label.toLowerCase())) {
      return `${label} ${paint.red('⊘')}${paint.dim(' needs credits')}`;
    }
    // The blocklist outranks quota: a blocked family cannot be served however
    // much headroom the account has, so it must not read ✓. Reporting quota
    // alone is what made a fully-blocked model look available.
    if (findFamilyBlock(blocked, label)) {
      return `${label} ${paint.red('⊘')}${paint.dim(' blocked')}`;
    }
    // Two different ceilings, deliberately read from two different values —
    // this row mirrors routing, and routing does not treat them alike:
    //   - the THRESHOLD gates on the governing value, the max of this family's
    //     bucket and the shared weekly (#175), which is what _governingWeekly
    //     hands the selector;
    //   - the CAP is compared against the family's OWN spend, because that is
    //     what AccountManager.capExceeded does. The shared weekly's own cap is
    //     folded into `sharedOver` instead, so a family still inherits it.
    // Using the governing value for the cap would redden Fable because Opus
    // spent the shared weekly, which is not a decision the router made.
    const gating = gatingUtilization(q, bucketKey);
    const weeklyOver = overThreshold(gating, bucketKey) || overCap(q[bucketKey] ?? null, bucketKey);
    const mark = sharedOver || weeklyOver ? paint.red('✗') : paint.green('✓');
    // The recovery time is the LATEST reset among the two WEEKLY buckets
    // currently over the threshold, not this bucket's. The weekly half of the
    // mark comes from a maximum, so it only clears once BOTH weekly blockers
    // have rolled; showing the family reset beside a ✗ the shared weekly
    // produced told an operator that a week-long block clears tomorrow. An
    // unreported reset among the blockers means the recovery time is unknown,
    // and a known-but-earlier one would understate it, so say nothing rather
    // than name a time that is not when this clears.
    //
    // The shared 5h bucket is deliberately NOT in this set, and that is a known
    // gap rather than an oversight. It can raise the mark through `fiveOver`
    // while contributing no candidate reset, so an account blocked longer by 5h
    // than by its weekly buckets still shows the weekly clearing time. Stock
    // renders the identical line, so this is not a regression, and it is narrow:
    // it needs the 5h reset to fall later than the blocking weekly reset, which
    // only happens while the weekly window is within about five hours of
    // rolling. Closing it means restructuring the cell rather than adding a
    // third candidate, since the whole `when` clause is gated on `weeklyOver`
    // and a 5h-only block suppresses the time entirely.
    // Same bucket's threshold for both readings, matching `weeklyOver`'s own
    // single comparison above: the governing value is the max of this
    // family's bucket and the shared one, judged against THIS bucket's own
    // threshold — never the shared bucket's, which is a different number
    // once a per-account table sets them apart (#409).
    const t = Number(thresholdFor(bucketKey));
    const over = [];
    // The bucket's own cap holds it as its threshold does (`weeklyOver`).
    if (q[bucketKey] != null && overCap(q[bucketKey], bucketKey)) over.push(parseTs(endOf(bucketKey)));
    if (!Number.isNaN(t)) {
      if (q[bucketKey] != null && q[bucketKey] >= t && !overCap(q[bucketKey], bucketKey)) over.push(parseTs(endOf(bucketKey)));
      // The shared weekly holds a family at its own threshold or at its cap
      // (`sharedOver`), and either way the cell recovers no sooner than it does.
      if (bucketKey !== 'unified7d' && q.unified7d != null && (q.unified7d >= t || overCap(q.unified7d, 'unified7d'))) {
        over.push(parseTs(endOf('unified7d')));
      }
    }
    const resetTs = over.length && over.every(Boolean) ? Math.max(...over) : null;
    const when = weeklyOver && resetTs && resetTs > now ? paint.dim(` ${formatDuration(resetTs - now)}`) : '';
    return `${label} ${mark}${when}`;
  };

  const cells = [cell('Opus', 'unified7d')];
  if (metered('Sonnet')) cells.push(cell('Sonnet', 'unified7dSonnet'));
  if (metered('Fable')) cells.push(cell('Fable', 'unified7dFable'));
  return `${paint.dim('Models'.padEnd(8))} ${cells.join('   ')}`;
}

function quotaLines(account, now, paint) {
  const quota = account.quota || {};
  const lines = [];

  // A configured cap (accounts[].maxUsage) is drawn on the bucket it caps, so the
  // budget is visible before it binds rather than only as a Blocked line after.
  const cap = bucket => resolveMaxUsage(account.maxUsage, bucket);

  if (quota.unified5h != null || quota.unified7d != null || quota.unified7dSonnet != null || quota.unified7dFable != null) {
    if (showSessionRow(quota)) {
      lines.push(formatQuotaLine('Session', quota.unified5h, quota.unified5hReset, now, paint, cap('unified5h')));
    }
    if (showWeeklyRow(quota)) {
      lines.push(formatQuotaLine('Weekly', quota.unified7d, quota.unified7dReset, now, paint, cap('unified7d')));
    }
    if (quota.unified7dSonnet != null) {
      lines.push(formatQuotaLine('Sonnet', quota.unified7dSonnet, quota.unified7dSonnetReset, now, paint, cap('unified7dSonnet')));
    }
    if (quota.unified7dFable != null) {
      lines.push(formatQuotaLine('Fable', quota.unified7dFable, quota.unified7dFableReset, now, paint, cap('unified7dFable')));
    }
    return lines;
  }

  if (quota.tokensLimit != null && quota.tokensRemaining != null) {
    const ratio = 1 - quota.tokensRemaining / quota.tokensLimit;
    lines.push(formatQuotaLine('Tokens', ratio, quota.resetsAt, now, paint, cap('tokens')));
  }
  if (quota.requestsLimit != null && quota.requestsRemaining != null) {
    const ratio = 1 - quota.requestsRemaining / quota.requestsLimit;
    lines.push(formatQuotaLine('Requests', ratio, quota.resetsAt, now, paint, cap('requests')));
  }
  // A third-party backend publishes its own figure (a balance, a percentage —
  // backend-quota.js decides). Drawn from the normalized reading alone: a bar
  // when the provider reports a fraction, its text when it does not.
  const backend = quota.backend;
  if (backend?.text) {
    const label = String(backend.label || 'Quota').padEnd(8);
    const bar = backend.utilization != null ? `${usageBar(backend.utilization, paint)} ` : '';
    lines.push(`${paint.dim(label)} ${bar}${backend.text}`);
  }

  if (lines.length === 0) lines.push(`${paint.dim('Quota'.padEnd(8))} ${paint.gray('unknown')}`);
  return lines;
}

function formatQuotaLine(label, ratio, resetAt, now, paint, cap = null) {
  const resetTs = parseTs(resetAt);
  const reset = resetTs && resetTs > now ? ` reset ${formatDuration(resetTs - now)}` : '';
  // Name the cap in words as well as marking it on the bar: one bar cell is ~6%,
  // so the mark alone cannot say 60% rather than 61%.
  const reached = cap != null && ratio != null && Number(ratio) >= cap;
  const capText = cap == null ? ''
    : ` ${(reached ? paint.red : paint.yellow)(`cap ${formatPercent(cap)}`)}`;
  return `${paint.dim(label.padEnd(8))} ${usageBar(ratio, paint, cap)} ${formatPercent(ratio)}${capText}${reset}`;
}

const BAR_WIDTH = 18;

function usageBar(ratio, paint, cap = null) {
  if (ratio == null || Number.isNaN(Number(ratio))) return `[${paint.gray('??????????????????')}]`;
  const width = BAR_WIDTH;
  const safeRatio = Math.max(0, Math.min(1, Number(ratio)));
  const full = Math.round(safeRatio * width);
  const cells = Array.from({ length: width }, (_, i) => {
    if (i >= full) return paint.gray('░');
    const [r, g, b] = gradientColor(i, width);
    return paint.rgb(r, g, b, '█');
  });
  // The cap sits where the bar may not pass. Drawn INSIDE the bar rather than
  // inserted, so a capped row still lines up with an uncapped one.
  if (cap != null && cap > 0 && cap < 1) {
    const at = Math.min(width - 1, Math.round(cap * width));
    cells[at] = (safeRatio >= cap ? paint.red : paint.yellow)('┃');
  }
  return `[${cells.join('')}]`;
}

function gradientColor(index, width) {
  const t = width <= 1 ? 1 : index / (width - 1);
  const from = t < 0.5 ? [35, 209, 96] : [245, 185, 40];
  const to = t < 0.5 ? [245, 185, 40] : [239, 68, 68];
  const p = t < 0.5 ? t * 2 : (t - 0.5) * 2;
  return from.map((value, i) => Math.round(value + (to[i] - value) * p));
}

function formatProbeSummary(probe, now, paint) {
  if (!probe.enabled) return paint.gray('off (passive only)');
  let bits;
  if (probe.mode === 'reset') {
    bits = [`daily ${probe.warmupTime} ${probe.timezone} → reset ${probe.resetTime}`];
  } else if (probe.mode === 'rolling') {
    bits = [`rolling every ${formatDuration(probe.cadenceSeconds * 1000)}, reset anchor ${probe.resetTime} ${probe.timezone}`];
  } else {
    bits = [`on every ${formatDuration((probe.intervalSeconds || 0) * 1000)}`];
  }
  if (probe.running) bits.push(paint.yellow('running'));
  const last = parseTs(probe.lastRunFinishedAt);
  if (last) bits.push(`last ${formatAgo(last, now)}`);
  const next = parseTs(probe.nextWarmupAt || probe.nextRunAt);
  if (next && next > now) bits.push(`next ${formatDuration(next - now)}`);
  return bits.join(', ');
}

function formatAccountProbe(accountName, probe, now, paint) {
  const row = (probe.accounts || []).find(account => account.name === accountName);
  if (!probe.enabled) return paint.gray('off');
  if (!row) return paint.gray('never');
  if (row.status === 'not-applicable') return paint.gray('not applicable');
  const status = row.status === 'ok'
    ? paint.green('ok')
    : row.status === 'running'
      ? paint.yellow('running')
      : row.status === 'never'
        ? paint.gray('never')
        : paint.red(safeLine(row.status, 32) || 'error');
  const last = parseTs(row.lastProbedAt || row.startedAt);
  const when = last ? ` ${formatAgo(last, now)}` : '';
  const duration = typeof row.durationMs === 'number' ? `, ${Math.round(row.durationMs)}ms` : '';
  const error = row.error ? `, ${safeLine(row.error)}` : '';
  return `${status}${when}${duration}${error}`;
}

function formatUsage(usage = {}, now) {
  const requests = usage.totalRequests || 0;
  const tokens = (usage.totalInputTokens || 0) + (usage.totalOutputTokens || 0);
  const last = parseTs(usage.lastUsed);
  const lastText = last ? `, last ${formatAgo(last, now)}` : '';
  return `${requests} req, ${formatNumber(tokens)} tok${lastText}`;
}

function formatServerSummary(server, now) {
  if (server.uptimeSeconds != null) return `up ${formatDuration(server.uptimeSeconds * 1000)}`;
  const started = parseTs(server.startedAt);
  return started ? `up ${formatDuration(now - started)}` : 'unknown';
}

export function formatPercent(value) {
  if (value == null || Number.isNaN(Number(value))) return '-';
  // The switch threshold can be set to a tenth of a percent, so rounding to a
  // whole one would print a value that was never stored. Reported utilization
  // arrives on a whole-percent grid, so bars are unaffected.
  return `${Math.round(Number(value) * 1000) / 10}%`;
}

function formatNumber(value) {
  const num = Number(value) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}m`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(num);
}

function formatAgo(timestamp, now) {
  const delta = now - timestamp;
  if (delta < 0) return `in ${formatDuration(-delta)}`;
  return `${formatDuration(delta)} ago`;
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '-';
  const totalSeconds = Math.max(1, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.ceil(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours < 24) return minutes ? `${hours}h${minutes}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days}d${remHours}h` : `${days}d`;
}

function parseTs(value) {
  if (value == null) return null;
  if (typeof value === 'number') return value;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}
