// Opt-in background quota probe.
//
// DISABLED BY DEFAULT. When enabled (config.quotaProbeSeconds > 0), periodically
// reads an OAuth account's quota zero-spend /api/oauth/usage endpoint so idle
// accounts' utilization/reset stay fresh without waiting to rotate onto them.
// A sanctioned active-upstream feature (the other is the opt-in keep-warm
// scheduler, warmer.js); the proxy is otherwise passive. Unlike keep-warm, this
// probe reads a zero-spend endpoint and never consumes message quota.

import { fetchUsage } from './oauth.js';
import { parseResetStatus } from './claude-resets.js';
import { rememberResetReading, resetReading } from './reset-readings.js';
import { fetchBackendQuota, hasBackendQuota } from './backend-quota.js';
import { providerOf } from './provider.js';
import { fetchCodexUsage } from './codex-usage.js';
import { fetchGrokUsage } from './grok-usage.js';
import { fetchResetCreditDetails, creditDetailsDue, CREDIT_DETAILS_RETRY_MS } from './codex-reset-credits.js';
import { freshestReading, PEER_READINGS_TTL_MS, SHARED_READING_FRESH_MS } from './usage-share.js';

// Node's timers take a 32-bit signed delay: anything above 2^31-1 ms is
// coerced to 1 ms, so an interval large enough to mean "practically never"
// would instead probe in a tight loop. The TUI and CLI accept any number of
// seconds, so the ceiling lives here where the timer is armed.
export const MAX_PROBE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

// How often an account's OAuth profile is read again once its plan is known. A
// plan that lapses shows there (see AccountManager.applyProfileData), and it
// changes far more rarely than quota does.
export const PROFILE_RECHECK_MS = 60 * 60 * 1000;

// How many accounts a fleet cycle reads at once, and the most it waits at
// random before each read. Every read leaves from one IP, and twenty of them
// together make the usage endpoint answer 429 for all of them (#73).
export const PROBE_CONCURRENCY = 3;
export const PROBE_JITTER_MS = 500;

// How long the probe leaves an Anthropic account alone after the usage
// endpoint answers 429 without a usable Retry-After: one minute, doubling on
// each 429 in a row, up to half an hour. The endpoint's limit is small and does
// not clear while requests keep arriving, so asking again on the next cycle or
// click keeps an account at "no reading" for as long as the probe runs.
export const USAGE_BACKOFF_BASE_MS = 60_000;
export const USAGE_BACKOFF_MAX_MS = 30 * 60_000;

/**
 * The backoff for the nth 429 in a row (n >= 1).
 * @param {number} step
 * @returns {number}
 */
export function usageBackoffMs(step) {
  return Math.min(USAGE_BACKOFF_BASE_MS * 2 ** Math.max(0, step - 1), USAGE_BACKOFF_MAX_MS);
}

/**
 * The wall-clock minute a caller may try again, rounded up so that trying at
 * the minute shown is never still too early.
 * @param {number} at  epoch ms
 * @returns {string}  HH:MM, server local time
 */
export function retryClock(at) {
  const d = new Date(Math.ceil(at / 60_000) * 60_000);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function clampInterval(/** @type {number} */ ms) {
  return ms > 0 ? Math.min(ms, MAX_PROBE_INTERVAL_MS) : 0;
}

// Which accounts the probe reads, one rule per source. Exported so the status
// payload a server builds before its Prober exists states the same answer the
// Prober will (#512), instead of keeping a copy of the rule.
//
// A long-lived account (long-lived.js) is not one: its token carries
// `user:inference` alone, and the usage and profile reads both answer it 403
// `oauth_scope_insufficient`, every cycle. Its quota comes from the headers of
// its own responses.
const isAnthropicProbeTarget = (/** @type {any} */ account) => !!account && providerOf(account) === 'anthropic'
  && account.type === 'oauth' && !!account.credential && !account.upstream && account.longLived !== true;

const isCodexProbeTarget = (/** @type {any} */ account) => !!account && providerOf(account) === 'codex'
  && account.type === 'oauth' && !!account.credential && !!account.accountId && !account.upstream;

const isGrokProbeTarget = (/** @type {any} */ account) => !!account && providerOf(account) === 'grok'
  && account.type === 'oauth' && !!account.credential && !account.upstream;

const isBackendProbeTarget = (/** @type {any} */ account) => !!account?.credential && hasBackendQuota(account);

/**
 * True when the quota probe has something to read for this account: an
 * Anthropic, Codex or Grok subscription, or a third-party backend that publishes a
 * quota of its own. Anything else reads `not-applicable` in the probe status.
 * @param {any} account
 * @returns {boolean}
 */
export function probeApplicable(account) {
  return isAnthropicProbeTarget(account) || isCodexProbeTarget(account) || isGrokProbeTarget(account) || isBackendProbeTarget(account);
}

export class Prober {
  // `log` resolves the console per call rather than capturing it. A default
  // parameter is evaluated when the constructor runs, and the server builds its
  // prober in the same tick as `server.listen()` — before the listen callback
  // reaches `tui.start()`, which swaps `console.log` for the activity log. The
  // notices below are produced later still, by a reload that changes the probe
  // interval, so a captured `console.log` would put them on a terminal the
  // alternate screen has already covered.
  //
  // `config` is the SHARED config object, not a snapshot: `probeDisabledAccounts`
  // is read off it per cycle, so a TUI toggle or a reload applies on the next
  // probe without a reschedule.
  constructor(accountManager, { intervalMs = 0, probeFn = fetchUsage, codexProbeFn = fetchCodexUsage, grokProbeFn = fetchGrokUsage, codexCreditsFn = fetchResetCreditDetails, peerReadingsFn = /** @type {() => Promise<import('./usage-share.js').PeerReading[]>} */ (async () => []), profileFn = null, profileIntervalMs = PROFILE_RECHECK_MS, backendFn = fetchBackendQuota, timeoutMs = 10_000, jitterMs = () => Math.random() * PROBE_JITTER_MS, config = null, now = Date.now, log = (/** @type {string} */ line) => console.log(line) } = {}) {
    this.am = accountManager;
    // The clock the usage-endpoint backoff is judged against; tests pin it.
    this.now = now;
    // Anthropic accounts the usage endpoint answered 429: when the probe may
    // ask again, and how many 429s in a row led there (the backoff step). By
    // account object, as _creditReadFailedAt is: names are not unique.
    /** @type {WeakMap<object, { until: number, step: number }>} */
    this._usageBackoff = new WeakMap();
    /** @type {WeakMap<object, { usage: any, readAt: number, peer: string|null }>} */
    this._readings = new WeakMap();
    this.peerReadingsFn = peerReadingsFn;
    /** @type {{ at: number, readings: Promise<import('./usage-share.js').PeerReading[]> } | null} */
    this._peerAsk = null;
    /** @type {{ probeDisabledAccounts?: boolean } | null} */
    this.config = config;
    this.intervalMs = clampInterval(intervalMs);
    this.probeFn = probeFn;
    this.codexProbeFn = codexProbeFn;
    this.grokProbeFn = grokProbeFn;
    this.codexCreditsFn = codexCreditsFn;
    // When each Codex account's last credit-row read failed. A failure leaves
    // the dates as due as they were, so without this a 429 or a timeout would
    // be retried on every probe cycle instead of every CREDIT_DETAILS_RETRY_MS.
    /** @type {WeakMap<object, number>} */
    this._creditReadFailedAt = new WeakMap();
    this.profileFn = profileFn;
    this.profileIntervalMs = profileIntervalMs;
    // By account object: names are not unique.
    this.profileReadAt = new WeakMap();
    this.backendFn = backendFn;
    this.timeoutMs = timeoutMs;
    // The wait before each read of a fleet cycle, in ms. A test passes one that
    // returns 0, which starts the read in the same tick.
    this.jitterMs = jitterMs;
    this.log = log;
    this.timer = null;
    // The cycle in flight (including the forced one queued behind it), or null.
    /** @type {Promise<void>|null} */
    this._run = null;
    // A forced probe asked for while a cycle ran: one forced cycle follows it.
    this._forceQueued = false;
    this.lastRunStartedAt = null;
    this.lastRunFinishedAt = null;
    this.nextRunAt = this.intervalMs > 0 ? Date.now() + this.intervalMs : null;
    this.accountStatus = new Map();
    // One probe per account at a time, keyed by the account object: a card's
    // refresh landing during a fleet cycle would otherwise refresh the token
    // and read the endpoint twice for one answer.
    this._inFlight = new Map();
  }

  start() {
    if (this.intervalMs > 0) this.reschedule(this.intervalMs);
  }

  /** Change interval at runtime (0 = off). Probes once immediately when on. */
  reschedule(intervalMs) {
    const wasOn = this.intervalMs > 0 && this.timer;
    intervalMs = clampInterval(intervalMs);
    this.intervalMs = intervalMs;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }

    if (intervalMs > 0) {
      this.nextRunAt = Date.now() + intervalMs;
      // Immediate probe only on an off→on transition — not on every interval
      // change (mirrors warmer.js; avoids an extra burst when the interval is edited).
      if (!wasOn) this.probeAll().catch(() => {});
      this.timer = setInterval(() => this.probeAll().catch(() => {}), intervalMs);
      this.timer.unref?.();
      this.log(`[TeamClaude] Quota probe enabled (every ${Math.round(intervalMs / 1000)}s)`);
    } else if (wasOn) {
      this.nextRunAt = null;
      this.log('[TeamClaude] Quota probe disabled');
    }
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.nextRunAt = null;
  }

  /**
   * Probe every OAuth account once. Overlapping cycles are skipped.
   *
   * `forceProfile` (an on-demand probe: TUI `p`, the web probe button, MCP)
   * also re-reads each Anthropic account's OAuth profile whatever the hourly
   * recheck says. One that arrives while a cycle is running is not dropped: a
   * single forced cycle runs after it, and the caller waits for that one, so
   * "refresh complete" means the profile was read.
   * @param {{ forceProfile?: boolean }} [opts]
   */
  probeAll({ forceProfile = false } = {}) {
    if (this._run) {
      if (!forceProfile) return Promise.resolve();
      this._forceQueued = true;
      return this._run;
    }
    const run = this._cycles(forceProfile).finally(() => { this._run = null; });
    this._run = run;
    return run;
  }

  /** @param {boolean} forceProfile */
  async _cycles(forceProfile) {
    await this._cycle(forceProfile);
    while (this._forceQueued) {
      this._forceQueued = false;
      await this._cycle(true);
    }
  }

  /** @param {boolean} forceProfile */
  async _cycle(forceProfile) {
    const cycleStartedAt = Date.now();
    this.lastRunStartedAt = cycleStartedAt;
    this.nextRunAt = this.intervalMs > 0 ? cycleStartedAt + this.intervalMs : null;
    try {
      // Which accounts this cycle reads: in rotation, with a quota the probe
      // can read, and not waiting out a 429.
      const tracked = (/** @type {any} */ account) => this._probeable(account) && probeApplicable(account);
      const readsUpstream = (/** @type {any} */ account) => tracked(account) && this.usageRetryAt(account) == null;
      const accounts = this.am.accounts.filter(tracked);
      // A few workers draw from one queue, so at most PROBE_CONCURRENCY reads
      // are open at once. Each read still goes through probeAccount, so a card's
      // refresh of the same account joins it rather than doubling it.
      let next = 0;
      const worker = async () => {
        while (next < accounts.length) {
          const account = accounts[next++];
          if (!readsUpstream(account)) {
            if (tracked(account)) await this._usePeerReading(account);
            continue;
          }
          const wait = this.jitterMs();
          if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
          // The queue can take a while, so ask again: an account disabled, whose
          // sign-in was rejected, or rate limited while it waited is not read.
          if (!readsUpstream(account)) continue;
          await this.probeAccount(account, { forceProfile, cycleStartedAt });
        }
      };
      await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, accounts.length) }, worker));
    } finally {
      this.lastRunFinishedAt = Date.now();
    }
  }

  /**
   * Whether this account has Anthropic subscription usage to read.
   *
   * `/api/oauth/usage` is Anthropic's own endpoint, and its URL is fixed — a
   * third-party backend account (`upstream` set) carries a DIFFERENT provider's
   * key, which the probe would send to api.anthropic.com every cycle. That
   * leaks the key to a party it was never issued for, and the answer it gets
   * back (429) is recorded as a permanent probe error against an account that
   * is serving traffic perfectly well. The keep-warm scheduler already draws
   * this line (warmer.js `_isWarmTarget`); the probe did not.
   */
  _isProbeTarget(account) {
    return isAnthropicProbeTarget(account);
  }

  _isCodexProbeTarget(account) {
    return isCodexProbeTarget(account);
  }

  /** A third-party backend that publishes a quota of its own. The provider
   * module decides which; nothing in this file knows one by name. */
  _isBackendTarget(account) {
    return isBackendProbeTarget(account);
  }

  // Only accounts in rotation are probed. A probe forces a token refresh and
  // sends the access token upstream, and neither belongs to an account the
  // operator took out of service (`disabled`) or one whose refresh token upstream
  // has already rejected — refreshing it again only rotates the token family
  // once more, and its access token cannot be trusted either. The manager's
  // dead-token guard is keyed on the token value, so a re-login lifts this skip
  // on its own.
  //
  // `probeDisabledAccounts` lifts the first skip, and only that one: the
  // operator asked for a disabled account's quota to stay current while it is
  // out of rotation, and accepts the refresh that comes with it. A dead token
  // stays skipped either way. So does an access token upstream rejected with
  // nothing to refresh it: new tokens put the account back to 'active'.
  _probeable(account) {
    if (!account?.credential) return false;
    if (account.disabled && this.config?.probeDisabledAccounts !== true) return false;
    if (account._deadRefreshToken && account._deadRefreshToken === account.refreshToken) return false;
    if (account.status === 'error' && account.errorReason?.code === 'credential_rejected') return false;
    return true;
  }

  // A 401 on a token with no refresh token behind it: the same verdict a
  // request routed to it would reach, without waiting for one. An account that
  // holds a refresh token is left to the refresh.
  /** @param {Record<string, any>} account @param {any} reading */
  _checkRejected(account, reading) {
    if (reading?.status !== 401 || account.refreshToken) return false;
    this.am.markCredentialRejected(account.index, 'upstream rejected its token (401) and it has no refresh token');
    return true;
  }

  /**
   * Probe one account now: the dashboard card's refresh button. It applies the
   * same two rules a fleet cycle does (the account has a quota to read, and is
   * in rotation), so a single refresh never reaches an account the fleet
   * probe would leave alone. A probe of this account already in flight, from a
   * fleet cycle or an earlier click, is joined rather than doubled.
   *
   * @param {any} account
   * @returns {Promise<{ probed: true, status: any } | { probed: false, reason: string }>}
   */
  async probeOne(account) {
    if (!probeApplicable(account)) return { probed: false, reason: 'this account has no quota the probe can read' };
    if (account.disabled) return { probed: false, reason: 'the account is disabled' };
    if (!this._probeable(account)) return { probed: false, reason: 'upstream rejected its refresh token; sign in again' };
    const retryAt = this.usageRetryAt(account);
    if (retryAt != null) {
      const shared = await this._usePeerReading(account);
      if (shared) return { probed: true, status: shared };
      return { probed: false, reason: `rate limited; try again at ${retryClock(retryAt)}` };
    }
    // The probe's own record, not accountStatus: that map is keyed by name,
    // and a namesake (a Claude and a Codex account on one email) probed at the
    // same moment would overwrite it before this read.
    return { probed: true, status: await this.probeAccount(account, { forceProfile: true }) };
  }

  /**
   * When the probe may next read this Anthropic account's usage, or null when
   * nothing holds it back. Two sources, both for the same endpoint and token:
   * the probe's own 429 backoff, and a Retry-After the banked-resets reader
   * (claude-resets.js) recorded, since it reads the same endpoint too.
   * @param {any} account
   * @returns {number|null}  epoch ms
   */
  usageRetryAt(account) {
    if (!this._isProbeTarget(account)) return null;
    const now = this.now();
    const own = this._usageBackoff.get(account)?.until ?? 0;
    const shared = resetReading(account)?.retryAt ?? 0;
    const until = Math.max(own, Number.isFinite(shared) ? shared : 0);
    return until > now ? until : null;
  }

  /**
   * Record a 429 from the usage endpoint: wait for the later of the server's
   * Retry-After and the next backoff step. Retry-After alone is not enough —
   * it has been seen as 0, which would mean asking again at once.
   * @param {any} account
   * @param {number|null|undefined} retryAt
   */
  _noteUsage429(account, retryAt) {
    const step = (this._usageBackoff.get(account)?.step ?? 0) + 1;
    const backoffUntil = this.now() + usageBackoffMs(step);
    const until = Number.isFinite(retryAt) ? Math.max(/** @type {number} */ (retryAt), backoffUntil) : backoffUntil;
    this._usageBackoff.set(account, { until, step });
  }

  /** @param {any} account */
  probeAccount(account, opts = {}) {
    const pending = this._inFlight.get(account);
    if (pending) return pending;
    const run = this._probeAccount(account, opts).finally(() => this._inFlight.delete(account));
    this._inFlight.set(account, run);
    return run;
  }

  async _probeAccount(account, { forceProfile = false, cycleStartedAt = Date.now() } = {}) {
    const profileOpts = { force: forceProfile, cycleStartedAt };
    const startedAt = Date.now();
    this._recordAccount(account, { status: 'running', startedAt, from: null });
    // A third-party backend has no Anthropic usage to read; it publishes its own
    // figure, or none. Same schedule, same status row, different source.
    if (this._isBackendTarget(account)) return this._probeBackend(account, startedAt);
    if (this._isCodexProbeTarget(account)) return this._probeCodex(account, startedAt);
    if (isGrokProbeTarget(account)) return this._probePlanUsage(account, startedAt, this.grokProbeFn);
    try {
      await this.am.ensureTokenFresh(account.index);
      const shared = await this._usePeerReading(account, startedAt);
      if (shared) {
        await this._readProfile(account, profileOpts);
        return shared;
      }
      const readOptions = {
        onPayload: (/** @type {any} */ data) => rememberResetReading(account, 'claude', { reset: parseResetStatus(data?.cedar_ember) }),
      };
      const read = () => {
        const abort = new AbortController();
        return this._withTimeout(this.probeFn(account.credential, account.routing ?? null, { ...readOptions, signal: abort.signal }), abort);
      };
      let usage = await read();
      if (usage?.status === 401) {
        // Token rejected: force refresh and retry once.
        await this.am.ensureTokenFresh(account.index, true);
        usage = await read();
      }

      if (!usage || usage.error) {
        rememberResetReading(account, 'claude', usage ?? { error: 'probe timed out' });
        const limited = usage?.status === 429;
        if (limited) this._noteUsage429(account, usage.retryAt);
        // A refused usage read can be the lapsed plan itself; the profile says.
        // A 429 says nothing about the plan, and the profile read would be one
        // more upstream call while rate limited.
        if (usage && !limited && !this._checkRejected(account, usage)) await this._readProfile(account, profileOpts);
        const finishedAt = Date.now();
        return this._recordAccount(account, {
          status: usage?.error ? 'error' : 'timeout',
          error: usage?.error || 'probe timed out',
          startedAt,
          finishedAt,
          durationMs: finishedAt - startedAt,
        });
      }

      this._usageBackoff.delete(account);
      this._readings.set(account, { usage, readAt: this.now(), peer: null });
      this.am.applyUsageData(account.index, usage);
      const profileError = await this._readProfile(account, profileOpts);
      const finishedAt = Date.now();
      return this._recordAccount(account, {
        status: 'ok',
        error: profileError ? `profile: ${profileError}` : null,
        startedAt,
        finishedAt,
        durationMs: finishedAt - startedAt,
      });
    } catch (err) {
      const finishedAt = Date.now();
      return this._recordAccount(account, {
        status: 'error',
        error: err?.message || String(err),
        startedAt,
        finishedAt,
        durationMs: finishedAt - startedAt,
      });
    }
  }

  /**
   * The linked machines' readings, asked at most once per
   * PEER_READINGS_TTL_MS.
   * @returns {Promise<import('./usage-share.js').PeerReading[]>}
   */
  _peerReadings() {
    const now = this.now();
    if (!this._peerAsk || now - this._peerAsk.at >= PEER_READINGS_TTL_MS) {
      this._peerAsk = { at: now, readings: this.peerReadingsFn().catch(() => []) };
    }
    return this._peerAsk.readings;
  }

  /**
   * Stand in for an upstream read of this Anthropic account with a linked
   * machine's reading, when there is a fresh one. Returns the account's status
   * row when the read is not needed, or null when the probe should read.
   *
   * Two cases make the read unnecessary. A linked machine holds a reading
   * newer than ours and under SHARED_READING_FRESH_MS old: it is applied. Or
   * the reading we hold came from a linked machine and is still that fresh:
   * nothing newer exists to read without taking that machine's turn at the
   * endpoint, which would only earn one of us a 429.
   * @param {any} account
   * @param {number} [startedAt]
   */
  async _usePeerReading(account, startedAt = Date.now()) {
    if (!this._isProbeTarget(account)) return null;
    const readings = await this._peerReadings();
    const now = this.now();
    const held = this._readings.get(account);
    const peer = freshestReading(readings, account, { since: held?.readAt ?? 0, now });
    if (peer) {
      this._readings.set(account, { usage: peer.usage, readAt: peer.readAt, peer: peer.peer });
      // A peer clock a little ahead of ours dates the bars no later than now.
      // applyUsageData keeps any bucket a header has moved on since.
      this.am.applyUsageData(account.index, peer.usage, Math.min(peer.readAt, now));
    } else if (!held?.peer || now - held.readAt >= SHARED_READING_FRESH_MS) {
      return null;
    }
    // Any 429 backoff stays: it still dates this machine's next own read once
    // the copy goes stale. _coveredByPeer hides it from status meanwhile.
    const finishedAt = Date.now();
    return this._recordAccount(account, {
      status: 'ok', error: null, from: peer?.peer ?? held?.peer,
      startedAt, finishedAt, durationMs: finishedAt - startedAt,
    });
  }

  /**
   * Whether a linked machine's reading, still fresh, stands in for this
   * account's own read. A 429 wait (or a Retry-After the banked-resets reader
   * kept) then only delays a read nobody needs, so it is not shown.
   * @param {any} account
   */
  _coveredByPeer(account) {
    const held = this._readings.get(account);
    return !!held?.peer && this.now() - held.readAt < SHARED_READING_FRESH_MS;
  }

  /**
   * The readings this probe holds for each Anthropic account it can name, for
   * GET /teamclaude/usage-readings. An account without an accountUuid and an
   * orgUuid has no name another machine could match, so it is left out.
   * @returns {import('./usage-share.js').SharedReading[]}
   */
  sharedReadings() {
    /** @type {import('./usage-share.js').SharedReading[]} */
    const out = [];
    for (const account of this.am.accounts) {
      const held = this._readings.get(account);
      if (!held || !account.accountUuid || !account.orgUuid || !this._isProbeTarget(account)) continue;
      out.push({ accountUuid: account.accountUuid, orgUuid: account.orgUuid, readAt: held.readAt, usage: held.usage });
    }
    return out;
  }

  /**
   * Read the account's OAuth profile when it is due, or when `force` says so.
   * Returns the read's error, or null when it succeeded or was not due.
   *
   * The read is stamped with the cycle's start, not with when it finished, so
   * the time the usage read took does not push the hourly recheck a whole
   * probe interval late. Only a successful read is stamped: a failed or
   * timed-out one is tried again on the next cycle.
   * @param {Record<string, any>} account
   * @param {{ force?: boolean, cycleStartedAt?: number }} [opts]
   * @returns {Promise<string|null>}
   */
  async _readProfile(account, { force = false, cycleStartedAt = Date.now() } = {}) {
    if (!this.profileFn) return null;
    const missingTier = !account.rateLimitTier && !account.seatTier
      && account.hasClaudeMax == null && account.hasClaudePro == null;
    if (!force && account.email && !missingTier && cycleStartedAt - (this.profileReadAt.get(account) ?? -Infinity) < this.profileIntervalMs) return null;
    const credential = account.credential;
    /** @type {any} */
    let profile;
    try {
      const abort = new AbortController();
      profile = await this._withTimeout(this.profileFn(credential, account.routing ?? null, { signal: abort.signal }), abort);
    } catch (err) {
      profile = { error: err?.message || String(err) };
    }
    // A refresh or reload replaced the token while the read was out: the
    // answer is about the old one, and its 401 must not condemn the new one.
    // Left unstamped, the new token is read on the next cycle.
    if (account.credential !== credential) return null;
    if (this._checkRejected(account, profile)) return profile.error || 'HTTP 401';
    if (!profile) return 'timed out';
    if (profile.error) return profile.error;
    this.profileReadAt.set(account, cycleStartedAt);
    this.am.applyProfileData(account.index, profile);
    return null;
  }

  async _probeCodex(account, startedAt) {
    return this._probePlanUsage(account, startedAt, this.codexProbeFn, async () => {
      // The usage read counts the account's reset credits but does not say when
      // they expire; the credit rows do. Read them only when that count is new
      // or the dates are old, so a probe costs one more read at most that often.
      // Best effort: the quota reading above stands whatever this returns.
      const failedAt = this._creditReadFailedAt.get(account);
      if (creditDetailsDue(account.quota?.resetCredits) && !(failedAt != null && Date.now() - failedAt < CREDIT_DETAILS_RETRY_MS)) {
        const details = await this._withTimeout(this.codexCreditsFn(account, { timeoutMs: this.timeoutMs })).catch(() => null);
        if (details && !details.error && Array.isArray(details.credits)) {
          this._creditReadFailedAt.delete(account);
          this.am.applyResetCreditDetails(account.index, details.credits);
        } else {
          this._creditReadFailedAt.set(account, Date.now());
        }
      }
    });
  }

  /**
   * Read a subscription's plan usage from its provider's own endpoint (Codex,
   * Grok), refreshing the token first and once more on a 401.
   * @param {any} account
   * @param {number} startedAt
   * @param {(account: any) => Promise<any>} fetchUsage
   * @param {() => Promise<void>} [after]  provider extras, once the reading has landed
   */
  async _probePlanUsage(account, startedAt, fetchUsage, after) {
    try {
      await this.am.ensureTokenFresh(account.index);
      let usage = await this._withTimeout(fetchUsage(account));
      if (usage?.status === 401) {
        await this.am.ensureTokenFresh(account.index, true);
        usage = await this._withTimeout(fetchUsage(account));
      }
      if (!usage || usage.error) {
        const finishedAt = Date.now();
        return this._recordAccount(account, { status: usage?.error ? 'error' : 'timeout', error: usage?.error || 'probe timed out', startedAt, finishedAt, durationMs: finishedAt - startedAt });
      }
      this.am.applyPlanUsageData(account.index, usage);
      await after?.();
      const finishedAt = Date.now();
      return this._recordAccount(account, { status: 'ok', error: null, startedAt, finishedAt, durationMs: finishedAt - startedAt });
    } catch (err) {
      const finishedAt = Date.now();
      return this._recordAccount(account, { status: 'error', error: err?.message || String(err), startedAt, finishedAt, durationMs: finishedAt - startedAt });
    }
  }

  /** Read one backend account's own quota through the provider module. */
  async _probeBackend(account, startedAt) {
    const reading = await this.backendFn(account, { timeoutMs: this.timeoutMs })
      .catch(err => ({ error: err?.message || String(err) }));
    const finishedAt = Date.now();
    const failure = reading && 'error' in reading ? reading.error : null;
    const failed = !reading || !!failure;
    if (!failed) this.am.applyBackendQuota(account.index, reading);
    return this._recordAccount(account, {
      status: failed ? 'error' : 'ok',
      error: failed ? (failure || 'no reading') : null,
      startedAt, finishedAt, durationMs: finishedAt - startedAt,
    });
  }

  getStatus() {
    return {
      enabled: this.intervalMs > 0,
      intervalSeconds: Math.round(this.intervalMs / 1000),
      running: this._run !== null,
      lastRunStartedAt: iso(this.lastRunStartedAt),
      lastRunFinishedAt: iso(this.lastRunFinishedAt),
      nextRunAt: iso(this.nextRunAt),
      accounts: this.am.accounts.map(account => {
        const status = this.accountStatus.get(account.name);
        return {
          name: account.name,
          status: probeApplicable(account) ? (status?.status || 'never') : 'not-applicable',
          lastProbedAt: iso(status?.finishedAt),
          startedAt: iso(status?.startedAt),
          durationMs: status?.durationMs ?? null,
          error: status?.error || null,
          // The linked machine this reading came from, or null when this
          // proxy read it itself (usage-share.js).
          from: status?.from ?? null,
          // When an Anthropic account rate limited by the usage endpoint may be
          // read again (epoch ms), or null when it is not held back or a
          // linked machine's fresh reading covers it.
          retryAt: this._coveredByPeer(account) ? null : this.usageRetryAt(account),
        };
      }),
    };
  }

  /** Merge into the account's status row and return the row as it now stands. */
  _recordAccount(account, status) {
    const row = { ...(this.accountStatus.get(account.name) || {}), ...status };
    this.accountStatus.set(account.name, row);
    return row;
  }

  /**
   * The read, or null once timeoutMs passes. Given the read's AbortController,
   * a read that times out is also cancelled, so a fleet cycle never moves on to
   * another account while this one's request is still open.
   * @param {Promise<any>} promise
   * @param {AbortController|null} [abort]
   */
  _withTimeout(promise, abort = null) {
    return Promise.race([
      promise,
      new Promise(resolve => {
        const t = setTimeout(() => { resolve(null); abort?.abort(new Error('probe timed out')); }, this.timeoutMs);
        t.unref?.();
      }),
    ]);
  }
}

function iso(ts) {
  return ts ? new Date(ts).toISOString() : null;
}
