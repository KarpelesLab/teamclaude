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
import { rememberResetReading } from './reset-readings.js';
import { fetchBackendQuota, hasBackendQuota } from './backend-quota.js';
import { providerOf } from './provider.js';
import { fetchCodexUsage } from './codex-usage.js';

// Node's timers take a 32-bit signed delay: anything above 2^31-1 ms is
// coerced to 1 ms, so an interval large enough to mean "practically never"
// would instead probe in a tight loop. The TUI and CLI accept any number of
// seconds, so the ceiling lives here where the timer is armed.
export const MAX_PROBE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

// How often an account's OAuth profile is read again once its plan is known. A
// plan that lapses shows there (see AccountManager.applyProfileData), and it
// changes far more rarely than quota does.
export const PROFILE_RECHECK_MS = 60 * 60 * 1000;

// How often a dry pool may re-read its parked accounts before it refuses a
// request (rereadForPool): one round for the whole pool at most this often,
// however many requests are turned away meanwhile, and only of accounts whose
// last reading is at least this old.
export const POOL_DRY_REREAD_MS = 2 * 60 * 1000;

function clampInterval(ms) {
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

const isBackendProbeTarget = (/** @type {any} */ account) => !!account?.credential && hasBackendQuota(account);

/**
 * True when the quota probe has something to read for this account: an
 * Anthropic or Codex subscription, or a third-party backend that publishes a
 * quota of its own. Anything else reads `not-applicable` in the probe status.
 * @param {any} account
 * @returns {boolean}
 */
export function probeApplicable(account) {
  return isAnthropicProbeTarget(account) || isCodexProbeTarget(account) || isBackendProbeTarget(account);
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
  constructor(accountManager, { intervalMs = 0, probeFn = fetchUsage, codexProbeFn = fetchCodexUsage, profileFn = null, profileIntervalMs = PROFILE_RECHECK_MS, backendFn = fetchBackendQuota, timeoutMs = 10_000, config = null, log = (/** @type {string} */ line) => console.log(line) } = {}) {
    this.am = accountManager;
    /** @type {{ probeDisabledAccounts?: boolean } | null} */
    this.config = config;
    this.intervalMs = clampInterval(intervalMs);
    this.probeFn = probeFn;
    this.codexProbeFn = codexProbeFn;
    this.profileFn = profileFn;
    this.profileIntervalMs = profileIntervalMs;
    // By account object: names are not unique.
    this.profileReadAt = new WeakMap();
    this.backendFn = backendFn;
    this.timeoutMs = timeoutMs;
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
    // The pool-dry re-read round in flight, which concurrent refusals share,
    // and when the last one started.
    /** @type {Promise<number>|null} */
    this._poolRound = null;
    this._poolRoundAt = -Infinity;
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
      const accounts = this.am.accounts.filter(account =>
        this._probeable(account) && (this._isProbeTarget(account) || this._isCodexProbeTarget(account) || this._isBackendTarget(account)));
      await Promise.all(accounts.map(account => this.probeAccount(account, { forceProfile, cycleStartedAt })));
    } finally {
      this.lastRunFinishedAt = Date.now();
    }
  }

  /**
   * Re-read accounts that a refused request found parked on their quota, just
   * before the pool answers that nothing can serve it (#890).
   *
   * A reset spent outside the proxy (the claude.ai usage page, `/limit-reset`
   * from a Claude Code logged in directly) shows only in a fresh reading, and
   * nothing on the pool-dry path takes one: selection answers from the held
   * readings, and the exhausted-fleet revalidation always picks the same
   * account. So the pool kept refusing until the next probe cycle, up to a whole
   * interval after the account was back.
   *
   * Only with the probe on: this is the same zero-spend read, and the operator
   * who turned it off has asked for no usage reads at all. Occasional, not per
   * request: one round for the whole pool at most every POOL_DRY_REREAD_MS, a
   * refusal that arrives while a round runs waits on that round, and one in
   * between reads nothing. An account read less than POOL_DRY_REREAD_MS ago, by
   * a cycle or by this, is left out of a round.
   *
   * @param {Record<string, any>[]} accounts
   * @param {{ now?: number }} [opts]
   * @returns {Promise<number>} how many accounts the round read (0 when none ran)
   */
  rereadForPool(accounts, { now = Date.now() } = {}) {
    if (!(this.intervalMs > 0)) return Promise.resolve(0);
    if (this._poolRound) return this._poolRound;
    if (now - this._poolRoundAt < POOL_DRY_REREAD_MS) return Promise.resolve(0);
    const due = [...new Set(accounts)].filter(account => {
      if (!this._probeable(account) || !(this._isProbeTarget(account) || this._isCodexProbeTarget(account))) return false;
      const last = this.accountStatus.get(account.name)?.startedAt;
      return !(typeof last === 'number' && now - last < POOL_DRY_REREAD_MS);
    });
    if (!due.length) return Promise.resolve(0);
    this._poolRoundAt = now;
    const round = Promise.all(due.map(account => this.probeAccount(account)))
      .then(() => due.length)
      .finally(() => { this._poolRound = null; });
    this._poolRound = round;
    return round;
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
   * @param {Record<string, any>} account
   * @param {{ forceProfile?: boolean, cycleStartedAt?: number }} [opts]
   */
  async probeAccount(account, { forceProfile = false, cycleStartedAt = Date.now() } = {}) {
    const startedAt = Date.now();
    const profileOpts = { force: forceProfile, cycleStartedAt };
    this._recordAccount(account, { status: 'running', startedAt });
    // A third-party backend has no Anthropic usage to read; it publishes its own
    // figure, or none. Same schedule, same status row, different source.
    if (this._isBackendTarget(account)) return this._probeBackend(account, startedAt);
    if (this._isCodexProbeTarget(account)) return this._probeCodex(account, startedAt);
    try {
      await this.am.ensureTokenFresh(account.index);
      const readOptions = {
        onPayload: (/** @type {any} */ data) => rememberResetReading(account, 'claude', { reset: parseResetStatus(data?.cedar_ember) }),
      };
      let usage = await this._withTimeout(this.probeFn(account.credential, account.routing ?? null, readOptions));
      if (usage?.status === 401) {
        // Token rejected: force refresh and retry once.
        await this.am.ensureTokenFresh(account.index, true);
        usage = await this._withTimeout(this.probeFn(account.credential, account.routing ?? null, readOptions));
      }

      if (!usage || usage.error) {
        rememberResetReading(account, 'claude', usage ?? { error: 'probe timed out' });
        // A refused usage read can be the lapsed plan itself, or a dead token
        // the usage endpoint answers 429 instead of 401; the profile says.
        if (usage && !this._checkRejected(account, usage)) await this._readProfile(account, profileOpts);
        const finishedAt = Date.now();
        this._recordAccount(account, {
          status: usage?.error ? 'error' : 'timeout',
          error: usage?.error || 'probe timed out',
          startedAt,
          finishedAt,
          durationMs: finishedAt - startedAt,
        });
        return;
      }

      this.am.applyUsageData(account.index, usage);
      const profileError = await this._readProfile(account, profileOpts);
      const finishedAt = Date.now();
      this._recordAccount(account, {
        status: 'ok',
        error: profileError ? `profile: ${profileError}` : null,
        startedAt,
        finishedAt,
        durationMs: finishedAt - startedAt,
      });
    } catch (err) {
      const finishedAt = Date.now();
      this._recordAccount(account, {
        status: 'error',
        error: err?.message || String(err),
        startedAt,
        finishedAt,
        durationMs: finishedAt - startedAt,
      });
    }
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
    if (!force && !missingTier && cycleStartedAt - (this.profileReadAt.get(account) ?? -Infinity) < this.profileIntervalMs) return null;
    const credential = account.credential;
    /** @type {any} */
    let profile;
    try {
      profile = await this._withTimeout(this.profileFn(credential, account.routing ?? null));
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
    try {
      await this.am.ensureTokenFresh(account.index);
      // The count as of each send: a reset redeemed before one, while the token
      // refreshed or the read waited for a socket, does not make its answer old.
      let { redemptionEpoch } = account;
      const onAdmitted = () => { ({ redemptionEpoch } = account); };
      const read = () => { onAdmitted(); return this._withTimeout(this.codexProbeFn(account, { onAdmitted })); };
      let usage = await read();
      if (usage?.status === 401) {
        await this.am.ensureTokenFresh(account.index, true);
        usage = await read();
      }
      if (!usage || usage.error) {
        const finishedAt = Date.now();
        this._recordAccount(account, { status: usage?.error ? 'error' : 'timeout', error: usage?.error || 'probe timed out', startedAt, finishedAt, durationMs: finishedAt - startedAt });
        return;
      }
      if (account.redemptionEpoch === redemptionEpoch) this.am.applyCodexUsageData(account.index, usage);
      const finishedAt = Date.now();
      this._recordAccount(account, { status: 'ok', error: null, startedAt, finishedAt, durationMs: finishedAt - startedAt });
    } catch (err) {
      const finishedAt = Date.now();
      this._recordAccount(account, { status: 'error', error: err?.message || String(err), startedAt, finishedAt, durationMs: finishedAt - startedAt });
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
    this._recordAccount(account, {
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
        };
      }),
    };
  }

  _recordAccount(account, status) {
    this.accountStatus.set(account.name, {
      ...(this.accountStatus.get(account.name) || {}),
      ...status,
    });
  }

  _withTimeout(promise) {
    return Promise.race([
      promise,
      new Promise(resolve => {
        const t = setTimeout(() => resolve(null), this.timeoutMs);
        t.unref?.();
      }),
    ]);
  }
}

function iso(ts) {
  return ts ? new Date(ts).toISOString() : null;
}
