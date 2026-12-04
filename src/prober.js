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
// Fallback hold when /api/oauth/profile answers 429 without a Retry-After header.
export const PROFILE_429_FALLBACK_MS = 5 * 60 * 1000;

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
    this.profileFetchedSeq = new WeakMap();
    this._profileAttemptSeq = 0;
    this.profileRetryAt = new WeakMap();
    this.profileFailures = new WeakMap();
    this.profileBackoff = new WeakMap();
    this._scheduleEpoch = 0;
    this.backendFn = backendFn;
    this.timeoutMs = timeoutMs;
    this.log = log;
    this.timer = null;
    this._running = false;
    /** @type {Promise<void>|null} */
    this._currentRun = null;
    /** @type {'all'|'profiles'|null} */
    this._runningKind = null;
    /** @type {Promise<void>|null} */
    this._pendingForceRun = null;
    /** @type {Promise<void>|null} */
    this._pendingScheduledRun = null;
    this._runningForceProfile = false;
    this.lastRunStartedAt = null;
    this.lastRunFinishedAt = null;
    this.nextRunAt = this.intervalMs > 0 ? Date.now() + this.intervalMs : null;
    this.accountStatus = new WeakMap();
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
      this._scheduleEpoch++;
      this._pendingScheduledRun = null;
      this.nextRunAt = null;
      this.log('[TeamClaude] Quota probe disabled');
    } else {
      this._scheduleEpoch++;
      this._pendingScheduledRun = null;
    }
  }

  stop() {
    this._scheduleEpoch++;
    this._pendingScheduledRun = null;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.nextRunAt = null;
  }

  /** Probe every OAuth account once. Overlapping scheduled cycles are skipped;
   * a forced manual probe waits for an in-flight scheduled cycle and then
   * refreshes only Anthropic profiles without re-probing usage/Codex/backends,
   * coalescing concurrent forced probes. A full run arriving during a profiles-only
   * pass waits for it and runs a full pass instead of skipping quotas.
   * @param {{ forceProfile?: boolean }} [opts]
   */
  async probeAll({ forceProfile = false } = {}) {
    if (this._currentRun) {
      if (!forceProfile) {
        if (this._runningKind === 'all') return;
        if (!this._pendingScheduledRun) {
          const waitingFor = this._currentRun;
          const epoch = this._scheduleEpoch;
          /** @type {{ p: Promise<void>|null }} */
          const holder = { p: null };
          holder.p = (async () => {
            await waitingFor;
            if (this._pendingScheduledRun === holder.p) this._pendingScheduledRun = null;
            if (this._scheduleEpoch !== epoch || this._currentRun || this._pendingForceRun) return;
            return this._startRun(() => this._runAll(false), 'all', false);
          })().finally(() => { if (this._pendingScheduledRun === holder.p) this._pendingScheduledRun = null; });
          this._pendingScheduledRun = holder.p;
        }
        return this._pendingScheduledRun;
      }
      if (this._runningKind === 'all' && this._runningForceProfile) return this._currentRun;
      if (!this._pendingForceRun) {
        const waitingFor = this._currentRun;
        const waitingKind = this._runningKind;
        const requestedSeq = this._profileAttemptSeq;
        /** @type {{ p: Promise<void>|null }} */
        const holder = { p: null };
        holder.p = (async () => {
          await waitingFor;
          if (this._pendingForceRun === holder.p) this._pendingForceRun = null;
          if (this._currentRun && this._runningKind === 'all' && this._runningForceProfile) return this._currentRun;
          if (this._currentRun) await this._currentRun;
          // If we waited for an in-flight full cycle, refresh only Anthropic profiles;
          // if we waited for a profiles-only pass, run a full forced probe so quotas stay fresh too.
          if (waitingKind === 'all') {
            return this._startRun(() => this._runProfilesOnly(requestedSeq), 'profiles', true);
          }
          return this._startRun(() => this._runAll(true), 'all', true);
        })().finally(() => { if (this._pendingForceRun === holder.p) this._pendingForceRun = null; });
        this._pendingForceRun = holder.p;
      }
      return this._pendingForceRun;
    }
    return this._startRun(() => this._runAll(forceProfile), 'all', forceProfile);
  }

  /**
   * @param {() => Promise<void>} fn
   * @param {'all'|'profiles'} kind
   * @param {boolean} forceProfile
   */
  async _startRun(fn, kind, forceProfile) {
    this._running = true;
    this._runningKind = kind;
    this._runningForceProfile = forceProfile;
    const run = fn();
    this._currentRun = run;
    try {
      await run;
    } finally {
      this._currentRun = null;
      this._runningKind = null;
      this._runningForceProfile = false;
      this._running = false;
    }
  }

  /** @param {boolean} forceProfile */
  async _runAll(forceProfile) {
    this.lastRunStartedAt = Date.now();
    this.nextRunAt = this.intervalMs > 0 ? this.lastRunStartedAt + this.intervalMs : null;
    try {
      const accounts = this.am.accounts.filter(account =>
        this._probeable(account) && (this._isProbeTarget(account) || this._isCodexProbeTarget(account) || this._isBackendTarget(account)));
      await Promise.all(accounts.map(account => this.probeAccount(account, { forceProfile, cycleStartedAt: this.lastRunStartedAt ?? undefined })));
    } finally {
      this.lastRunFinishedAt = Date.now();
    }
  }

  /** @param {number} requestedSeq */
  async _runProfilesOnly(requestedSeq) {
    const cycleStartedAt = Date.now();
    const accounts = this.am.accounts.filter((/** @type {any} */ account) => this._probeable(account) && this._isProbeTarget(account));
    await Promise.all(accounts.map(async (/** @type {any} */ account) => {
      const fetched = this.profileFetchedSeq.get(account);
      if (fetched && fetched.seq > requestedSeq && fetched.credential === account.credential) return;
      let outcome = null;
      try {
        await this.am.ensureTokenFresh(account.index);
        outcome = await this._readProfile(account, { force: true, cycleStartedAt });
      } catch (err) {
        outcome = { error: /** @type {Error} */ (err)?.message || String(err) };
      }
      const prev = this.accountStatus.get(account);
      if (prev?.status === 'ok') {
        this._recordAccount(account, { error: outcome?.error ? `profile: ${outcome.error}` : null });
      }
    }));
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
  async probeAccount(account, { forceProfile = false, cycleStartedAt = undefined } = {}) {
    const startedAt = Date.now();
    const profileAt = cycleStartedAt ?? startedAt;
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
        // Also retry/read the profile on usage timeout so a flaky usage call
        // never blocks a forced refresh or a due profile retry.
        if (!usage || !this._checkRejected(account, usage)) {
          await this._readProfile(account, { force: forceProfile, cycleStartedAt: profileAt });
        }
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
      const profileOutcome = await this._readProfile(account, { force: forceProfile, cycleStartedAt: profileAt });
      const finishedAt = Date.now();
      this._recordAccount(account, {
        status: 'ok',
        error: profileOutcome?.error ? `profile: ${profileOutcome.error}` : null,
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
   * @param {Record<string, any>} account
   * @param {{ force?: boolean, cycleStartedAt?: number }} [opts]
   * @returns {Promise<{ error: string } | null>}
   */
  async _readProfile(account, { force = false, cycleStartedAt = Date.now() } = {}) {
    if (!this.profileFn) return null;
    // Re-check eligibility right before calling profileFn: an account reload
    // during the preceding usage read could have disabled, removed, or swapped
    // this entry to a non-Anthropic/third-party backend.
    if (this.am.accounts[account.index] !== account || !this._probeable(account) || !this._isProbeTarget(account)) return null;
    const retryAt = this.profileRetryAt.get(account) ?? -Infinity;
    if (Date.now() < retryAt) {
      return { error: `rate limited until ${new Date(retryAt).toISOString()}` };
    }
    const backoff = this.profileBackoff.get(account);
    if (!force && backoff && Date.now() < backoff.until) {
      return { error: backoff.error };
    }
    const missingTier = !account.rateLimitTier && !account.seatTier
      && account.hasClaudeMax == null && account.hasClaudePro == null;
    if (!force && !missingTier && cycleStartedAt - (this.profileReadAt.get(account) ?? -Infinity) < this.profileIntervalMs) return null;
    const sentCredential = account.credential;
    const attemptSeq = ++this._profileAttemptSeq;
    const ac = new AbortController();
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    let timer;
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    let graceTimer;
    const profilePromise = Promise.resolve(this.profileFn(sentCredential, account.routing ?? null, { signal: ac.signal }));
    const timeoutPromise = new Promise(resolve => {
      timer = setTimeout(() => {
        ac.abort();
        // Allow signal-aware readers (fetchProfile) a brief beat to unwind and
        // return any Retry-After captured from headers before falling back to null.
        graceTimer = setTimeout(() => resolve(null), 50);
        graceTimer.unref?.();
      }, this.timeoutMs);
      timer.unref?.();
    });
    let profile;
    try {
      profile = await Promise.race([profilePromise, timeoutPromise]);
    } finally {
      clearTimeout(timer);
      clearTimeout(graceTimer);
    }
    // Treat an aborted deadline as a timeout even if headers (e.g. 401) arrived before the body stalled,
    // while keeping any Retry-After / 429 rate-limit signal already read from response headers.
    if (ac.signal.aborted) {
      profile = Number.isFinite(profile?.retryAt) || profile?.status === 429
        ? { error: 'profile read timed out', status: profile?.status === 429 ? 429 : null, retryAt: profile?.retryAt ?? null }
        : null;
    }
    if (this.am.accounts[account.index] !== account || !this._isProbeTarget(account)) return null;
    // Discard stale answers if a reload or refresh replaced this account's token while in flight,
    // and clear the cached timestamp so the new token is profiled on the next scheduled cycle.
    if (account.credential !== sentCredential) {
      this.profileReadAt.delete(account);
      this.profileFetchedSeq.delete(account);
      this.profileRetryAt.delete(account);
      this.profileFailures.delete(account);
      this.profileBackoff.delete(account);
      return null;
    }
    if (this._checkRejected(account, profile)) return null;
    if (!profile || profile.error) {
      // Clear the hourly stamp so a single failure retries on the next cycle,
      // while honoring any 429 Retry-After and backing off consecutive failures.
      this.profileReadAt.delete(account);
      this.profileFetchedSeq.delete(account);
      const error = profile?.error || 'profile read timed out';
      if (Number.isFinite(profile?.retryAt)) {
        this.profileRetryAt.set(account, profile.retryAt);
        this.profileFailures.delete(account);
        this.profileBackoff.delete(account);
      } else if (profile?.status === 429) {
        this.profileRetryAt.set(account, Date.now() + PROFILE_429_FALLBACK_MS);
        this.profileFailures.delete(account);
        this.profileBackoff.delete(account);
      } else {
        this.profileRetryAt.delete(account);
        const failures = (this.profileFailures.get(account) ?? 0) + 1;
        this.profileFailures.set(account, failures);
        if (failures >= 2) {
          const delay = Math.min(this.profileIntervalMs, PROFILE_429_FALLBACK_MS * 2 ** (failures - 2));
          this.profileBackoff.set(account, { until: Date.now() + delay, error });
        } else {
          this.profileBackoff.delete(account);
        }
      }
      return { error };
    }
    this.profileRetryAt.delete(account);
    this.profileFailures.delete(account);
    this.profileBackoff.delete(account);
    this.profileReadAt.set(account, cycleStartedAt);
    this.profileFetchedSeq.set(account, { seq: attemptSeq, credential: sentCredential });
    this.am.applyProfileData(account.index, profile);
    return null;
  }

  async _probeCodex(account, startedAt) {
    try {
      await this.am.ensureTokenFresh(account.index);
      let usage = await this._withTimeout(this.codexProbeFn(account));
      if (usage?.status === 401) {
        await this.am.ensureTokenFresh(account.index, true);
        usage = await this._withTimeout(this.codexProbeFn(account));
      }
      if (!usage || usage.error) {
        const finishedAt = Date.now();
        this._recordAccount(account, { status: usage?.error ? 'error' : 'timeout', error: usage?.error || 'probe timed out', startedAt, finishedAt, durationMs: finishedAt - startedAt });
        return;
      }
      this.am.applyCodexUsageData(account.index, usage);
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
      running: this._running,
      lastRunStartedAt: iso(this.lastRunStartedAt),
      lastRunFinishedAt: iso(this.lastRunFinishedAt),
      nextRunAt: iso(this.nextRunAt),
      accounts: this.am.accounts.map(account => {
        const status = this.accountStatus.get(account);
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
    this.accountStatus.set(account, {
      ...(this.accountStatus.get(account) || {}),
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
