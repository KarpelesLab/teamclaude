// Opt-in "keep-warm" scheduler (issue #76).
//
// DISABLED BY DEFAULT. When enabled (config.warmupSeconds > 0), periodically
// starts the rolling 5-hour session window on idle accounts, so that when the
// active account runs out the next one is not stone cold.
//
// This is the SECOND sanctioned active-upstream feature (the quota probe is the
// first). It differs in an important way and is why it is strictly opt-in: the
// 5h timer only starts on *real usage*, so — unlike the zero-spend
// /api/oauth/usage probe — warming genuinely consumes a little quota (a few
// tokens, a slice of the 5h window, a touch of the weekly bucket) per account
// per window. To keep that cost minimal we warm an account only when its 5h
// window is not already running, and we use the cheapest model.
//
// Mechanism (chosen in #76): for each eligible idle account we spawn a one-shot,
// minimal `claude` (`--bare -p`) pointed at THIS proxy with the account pinned
// via the `/tc-acct/<index>` path prefix. Using the real client means the
// warm-up request is byte-identical to normal Claude Code traffic, routed to
// exactly the account we want to warm.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { encodePinComponent } from './claude-env.js';
import { providerOf } from './provider.js';
import {
  ROLLING_NEAR_RESET_TOLERANCE_MS,
  ROLLING_POST_RESET_BUFFER_MS,
  resolveWarmupSchedule,
} from './warmup-schedule.js';

const SCHEDULE_TIMER_GRACE_MS = 60_000;

// What a stored schedule is: createRollingWarmupSchedule writes these four, a
// daily schedule the middle two, and resolveWarmupSchedule reads nothing else.
const SCHEDULE_FIELDS = ['mode', 'resetTime', 'timezone', 'anchorResetAt'];

// Names a `claude` binary can have. On Windows the PATH entry is usually
// npm's `.cmd` shim; the native installer writes `claude.exe`.
/** @param {string} platform @returns {string[]} */
function claudeFileNames(platform) {
  return platform === 'win32' ? ['claude.cmd', 'claude.exe', 'claude'] : ['claude'];
}

/**
 * Command the warmer should spawn.
 *
 * A service PATH does not include the shell's `~/.local/bin`, so `spawn('claude')`
 * fails with ENOENT when Claude Code is the native install (#585). Prefer the
 * bare name when some directory on PATH already has it, so the Windows `.cmd`
 * shim keeps going through the shell. Otherwise use the native binary by
 * absolute path. That lookup happens at spawn time, so an agent installed
 * before `~/.local/bin` was added to the service PATH still finds it.
 *
 * @param {{ pathEnv?: string, home?: string, exists?: (p: string) => boolean, platform?: string }} [opts]
 * @returns {string}
 */
export function resolveClaudeCommand({
  pathEnv = process.env.PATH || '',
  home = homedir(),
  exists = existsSync,
  platform = process.platform,
} = {}) {
  const pathMod = platform === 'win32' ? win32 : posix;
  const sep = platform === 'win32' ? ';' : ':';
  const names = claudeFileNames(platform);
  for (const dir of String(pathEnv).split(sep)) {
    if (!dir) continue;
    for (const name of names) {
      if (exists(pathMod.join(dir, name))) return 'claude';
    }
  }
  if (home) {
    const localBin = pathMod.join(home, '.local', 'bin');
    for (const name of names) {
      const candidate = pathMod.join(localBin, name);
      if (exists(candidate)) return candidate;
    }
  }
  return 'claude';
}

/** Windows needs a shell for a bare `claude` (the npm `.cmd` shim). An absolute
 *  path is the executable itself, and a shell would split it on spaces.
 *  @param {string} command
 *  @param {string} [platform]
 *  @returns {boolean}
 */
export function claudeSpawnShell(command, platform = process.platform) {
  const abs = platform === 'win32' ? win32.isAbsolute(command) : posix.isAbsolute(command);
  return platform === 'win32' && !abs;
}

// The warm-up is a `claude` run, so only an Anthropic subscription can take
// it: a third-party backend has no 5-hour window of Anthropic's, and the server
// refuses a Codex account outright. Nor can a subscription whose last reading
// stated a weekly window and no 5-hour one (an Ultra plan once Anthropic lifts
// its 5-hour limit): there is no timer to start, and with no reset ever
// recorded it would be a target on every cycle, spending quota each time. A
// 5-hour reading coming back sets the fact again (see noteSessionWindow in
// account-manager.js), and the account is warmed from then on.
export function warmApplicable(/** @type {any} */ account) {
  return account.type === 'oauth' && !account.upstream && providerOf(account) === 'anthropic'
    && account.quota?.sessionWindowStated !== false;
}

export class Warmer {
  /**
   * @param {Object} accountManager
   * @param {Object} opts
   * @param {number} [opts.intervalMs]
   * @param {Object|null} [opts.schedule]
   * @param {number} [opts.port]
   * @param {string|null} [opts.apiKey]
   * @param {string} [opts.model]
   * @param {string} [opts.prompt]
   * @param {Function} [opts.spawnFn]
   * @param {Function} [opts.commandFn] resolves the `claude` command at spawn time
   * @param {number} [opts.timeoutMs]
   * @param {Function} [opts.log] defaults to a call-time `console.log` — see below
   * @param {Function} [opts.nowFn]
   * @param {Function} [opts.setTimeoutFn]
   * @param {Function} [opts.clearTimeoutFn]
   */
  constructor(accountManager, {
    intervalMs = 0,
    schedule = null,
    port,
    apiKey = null,
    model = 'haiku',
    prompt = 'hi',
    spawnFn = defaultSpawn,
    commandFn = () => resolveClaudeCommand(),
    timeoutMs = 120_000,
    // Resolves the console per call rather than capturing it. A default
    // parameter is evaluated when the constructor runs, and the server builds
    // its warmer in the same tick as `server.listen()` — before the listen
    // callback reaches `tui.start()`, which swaps `console.log` for the
    // activity log. Only an interval or schedule set at startup is announced
    // before that; a reload's reschedule and a sweep's deferral notice both
    // come afterwards, and a captured `console.log` would put them on a
    // terminal the alternate screen has already covered.
    log = (/** @type {string} */ line) => console.log(line),
    nowFn = Date.now,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
  } = {}) {
    this.am = accountManager;
    this.intervalMs = intervalMs;
    this.schedule = schedule;
    this.port = port;
    this.apiKey = apiKey;
    this.model = model;
    this.prompt = prompt;
    this.spawnFn = spawnFn;
    this.commandFn = commandFn;
    this.timeoutMs = timeoutMs;
    this.log = log;
    this.nowFn = nowFn;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;
    this.timer = null;
    this._stopped = false;
    this._scheduleGeneration = 0;
    this._running = false;
    this._runFinished = null;
    this._abort = null; // AbortController for the in-flight sweep (see warmAll/stop)
    this._deferredWarmups = new Map();
    this.lastRunStartedAt = null;
    this.lastRunFinishedAt = null;
    this.nextRunAt = intervalMs > 0 ? this.nowFn() + intervalMs : null;
    this.scheduleStatus = null;
    this.accountStatus = new Map();
  }

  start() {
    this._stopped = false;
    if (this.schedule) this.rescheduleSchedule(this.schedule);
    else if (this.intervalMs > 0) this.reschedule(this.intervalMs);
  }

  /** Change interval at runtime (0 = off). Warms once immediately when turned on. */
  reschedule(intervalMs) {
    const wasOn = !this.schedule && this.intervalMs > 0 && this.timer;
    this._scheduleGeneration += 1;
    this._stopped = false;
    this.schedule = null;
    this.scheduleStatus = null;
    this.intervalMs = intervalMs;
    if (this.timer) { this.clearTimeoutFn(this.timer); this.timer = null; }
    this._clearDeferredWarmups('keep-warm reconfigured');
    this._abort?.abort();

    if (intervalMs > 0) {
      this.nextRunAt = this.nowFn() + intervalMs;
      // Immediate sweep only on an off→on transition. Re-running it on every
      // interval *change* would spend quota each time the interval is edited.
      if (!wasOn) this.warmAll().catch(() => {});
      this.timer = setInterval(() => this.warmAll().catch(() => {}), intervalMs);
      this.timer.unref?.();
      this.log(`[TeamClaude] Keep-warm enabled (every ${Math.round(intervalMs / 1000)}s)`);
    } else if (wasOn) {
      this.nextRunAt = null;
      this.log('[TeamClaude] Keep-warm disabled');
    }
  }

  /** Change to a reset-target schedule without replaying missed runs. */
  rescheduleSchedule(schedule) {
    const scheduleStatus = schedule ? resolveWarmupSchedule(schedule, this.nowFn()) : null;
    const generation = ++this._scheduleGeneration;
    this._stopped = false;
    this.intervalMs = 0;
    this.schedule = schedule;
    if (this.timer) { this.clearTimeoutFn(this.timer); this.timer = null; }
    this._clearDeferredWarmups('keep-warm reconfigured');
    this._abort?.abort();
    if (!schedule) {
      this.scheduleStatus = null;
      this.nextRunAt = null;
      return;
    }
    this._armSchedule(generation, scheduleStatus);
  }

  /** The schedule a config reload read. Every reload re-reads the whole file -
   *  after a priority, cordon, threshold or MCP setting change too - so one that
   *  left the schedule as it is must leave it running: rescheduling would abort
   *  the warm-up in flight, skip the rest of that sweep and drop the warm-ups it
   *  delayed, for a change that never touched keep-warm. A schedule that differs
   *  in any of its fields is armed as rescheduleSchedule does. Validated either
   *  way, so a reload never takes a schedule rescheduleSchedule would refuse.
   *  @param {Record<string, any>} schedule */
  reloadSchedule(schedule) {
    const current = /** @type {Record<string, any>|null} */ (this.schedule);
    if (current && SCHEDULE_FIELDS.every(field => (schedule[field] ?? null) === (current[field] ?? null))) {
      resolveWarmupSchedule(schedule, this.nowFn());
      return;
    }
    this.rescheduleSchedule(schedule);
  }

  _armSchedule(generation, scheduleStatus = null) {
    if (generation !== this._scheduleGeneration || this._stopped || !this.schedule) return;
    this.scheduleStatus = scheduleStatus || resolveWarmupSchedule(this.schedule, this.nowFn());
    this.nextRunAt = Date.parse(this.scheduleStatus.nextWarmupAt);
    const delay = Math.max(0, this.nextRunAt - this.nowFn());
    const intendedAt = this.nextRunAt;
    const timer = this.setTimeoutFn(async () => {
      if (generation !== this._scheduleGeneration || this._stopped || !this.schedule) return;
      if (this.timer === timer) this.timer = null;
      const firedAt = this.nowFn();
      if (firedAt < intendedAt || firedAt >= intendedAt + SCHEDULE_TIMER_GRACE_MS) {
        this._armSchedule(generation);
        return;
      }
      await this.warmAll();
      if (generation === this._scheduleGeneration && !this._stopped && this.schedule) {
        this._armSchedule(generation);
      }
    }, delay);
    this.timer = timer;
    this.timer.unref?.();
    this.log(`[TeamClaude] Keep-warm scheduled for ${this.scheduleStatus.nextWarmupAt}`);
  }

  stop() {
    this._scheduleGeneration += 1;
    this._stopped = true;
    if (this.timer) { this.clearTimeoutFn(this.timer); this.timer = null; }
    this._clearDeferredWarmups('keep-warm stopped');
    this.nextRunAt = null;
    // Cancel an in-flight sweep and kill any child it spawned, so shutdown /
    // `warmup off` doesn't block on a running warm-up or orphan a `claude`.
    this._abort?.abort();
  }

  /**
   * True when `account` is a healthy, idle Anthropic OAuth account whose 5h
   * window is NOT already running. We skip:
   *  - non-OAuth, third-party-backend and Codex accounts, and a subscription
   *    that meters no 5h window (see warmApplicable);
   *  - disabled / errored / exhausted / throttled accounts — warming them is
   *    pointless or would just 429;
   *  - cordoned accounts: a warm-up opens a window for the conversations that
   *    come next, and a cordoned account takes none;
   *  - accounts with a live 5h window — already warm, so warming again only burns
   *    quota for nothing.
   */
  _isWarmCandidate(account) {
    if (!warmApplicable(account) || !account.credential) return false;
    if (account.disabled || account.cordoned) return false;
    if (account.status === 'error' || account.status === 'exhausted' || account.status === 'throttled') return false;
    return true;
  }

  _isWarmTarget(account, now = this.nowFn()) {
    return this._warmSkipReason(account, now) === null;
  }

  /** Why `account` is not a warm target now, or null when it is one. `now`
   *  times the 5h reset; the cooldown is asked on the account manager's clock
   *  (see below). The reasons are worded for the line that drops a delayed
   *  warm-up: an account is delayed only while it is eligible, so "no longer"
   *  holds there.
   *  @param {Record<string, any>} account
   *  @param {number} [now]
   *  @returns {string|null} */
  _warmSkipReason(account, now = this.nowFn()) {
    const am = /** @type {import('./account-manager.js').AccountManager} */ (this.am);
    // Not one removed from the fleet since it was picked (a removal leaves it at
    // index -1). Its warm-up pin then names no account, or resolves to another
    // one - one sharing its accountUuid while its orgUuid is not known yet, or
    // one whose name, without its org suffix, is its name - and the warm-up is
    // spent there.
    if (am.accounts[account.index] !== account) return 'account removed';
    if (!this._isWarmCandidate(account)) return 'no longer eligible';
    // Nor while the account sits out an entitlement cooldown (an OAuth policy
    // 403). A warm-up is pinned, so nothing in the listener holds it back, and
    // its refusal counts as a new denial: warming stepped the very cooldown it
    // ignored from 5 minutes to 15, then 60. Skipping costs that slot's warm-up
    // for the account - nothing retries it before the next slot - but a warm-up
    // the policy refuses warms nothing either. Checked here, when the warm-up
    // would be sent, not in _isWarmCandidate: a rolling slot still defers the
    // account past its reset, and the deferred warm-up asks again when it fires.
    // A routing cooldown is not checked: it lasts 30 seconds, a warm-up through a
    // proxy that has recovered succeeds, and one through a proxy still down fails
    // as the request that armed it did, arming it again for 30 seconds.
    // Asked on the account manager's clock, not this warmer's: the manager
    // writes the cooldown with Date.now(), rotation reads it with Date.now(),
    // and a read that finds it over clears it. Asked on an injected clock
    // running ahead, the warmer cleared a cooldown rotation still held and
    // sent the warm-up into it; on one running behind, it skipped an account
    // rotation had already taken back.
    if (am.isEntitlementDenied(account.index)) return 'entitlement cooldown';
    // A future reset, or for a reading with none its window end: the session
    // window is already running.
    const reset = am.windowEnd(account, 'unified5h')?.at;
    if (reset && now < reset) return '5h window already running';
    return null;
  }

  /** Warm every eligible account once. Overlapping cycles are skipped. Sequential
   *  on purpose: one subprocess at a time keeps load and the quota burst gentle. */
  async warmAll() {
    if (this._running) return;
    const now = this.nowFn();
    const generation = this._scheduleGeneration;
    const targets = [];
    const deferred = [];
    const am = /** @type {import('./account-manager.js').AccountManager} */ (this.am);
    for (const account of am.accounts) {
      if (!this._isWarmCandidate(account)) continue;
      // The window end _warmSkipReason reads, so an account it skips as
      // running near that end is deferred past it rather than dropped.
      const resetAt = Number(am.windowEnd(account, 'unified5h')?.at);
      const resetRemaining = resetAt - now;
      if (this.schedule?.mode === 'rolling'
        && Number.isFinite(resetAt)
        && resetRemaining > 0
        && resetRemaining <= ROLLING_NEAR_RESET_TOLERANCE_MS) {
        deferred.push({ account, runAt: resetAt + ROLLING_POST_RESET_BUFFER_MS });
      } else if (this._isWarmTarget(account, now)) {
        targets.push(account);
      }
    }

    await this._warmTargets(targets, { generation });
    for (const item of deferred) {
      this._deferWarmAccount(item.account, item.runAt, generation);
    }
  }

  /** Warm `targets` one at a time. Resolves true once a warm-up went out to one
   *  of them, or warmAccount recorded why it could not (a rejected refresh, a
   *  failed spawn); false when it stood down for every one with nothing
   *  recorded, which a delayed warm-up reports in the log. */
  async _warmTargets(targets, {
    generation = this._scheduleGeneration,
    waitForRunning = false,
    deadline = null,
  } = {}) {
    while (this._running) {
      if (!waitForRunning) return false;
      await this._runFinished;
    }
    if (generation !== this._scheduleGeneration || this._stopped) return false;
    if (deadline !== null && this.nowFn() >= deadline) return false;
    this._running = true;
    /** @type {(value?: unknown) => void} */
    let finishRun = () => {};
    const runFinished = new Promise(resolve => { finishRun = resolve; });
    this._runFinished = runFinished;
    const abort = this._abort = new AbortController();
    this.lastRunStartedAt = Date.now();
    if (this.intervalMs > 0) this.nextRunAt = this.lastRunStartedAt + this.intervalMs;
    let warmed = false;
    try {
      for (const account of targets) {
        const canContinue = () => generation === this._scheduleGeneration
          && !this._stopped
          && (deadline === null || this.nowFn() < deadline);
        if (abort.signal.aborted || !canContinue()) break;
        const isStillEligible = () => this._isWarmTarget(account);
        if (!isStillEligible()) continue;
        if (await this.warmAccount(
          account,
          abort.signal,
          canContinue,
          isStillEligible,
        )) warmed = true;
      }
      return warmed;
    } finally {
      this.lastRunFinishedAt = Date.now();
      this._running = false;
      if (this._abort === abort) this._abort = null;
      if (this._runFinished === runFinished) this._runFinished = null;
      finishRun();
    }
  }

  _deferWarmAccount(account, runAt, generation) {
    if (generation !== this._scheduleGeneration || this._stopped || this.schedule?.mode !== 'rolling') return;
    if (this._deferredWarmups.has(account)) return;
    const delay = Math.max(0, runAt - this.nowFn());
    const timer = this.setTimeoutFn(async () => {
      if (this._deferredWarmups.get(account) === timer) this._deferredWarmups.delete(account);
      // The reconfiguration or stop that moved the generation on also cancelled
      // this timer and logged the drop (_clearDeferredWarmups): only a timer that
      // cancel did not stop gets here.
      if (generation !== this._scheduleGeneration || this._stopped || this.schedule?.mode !== 'rolling') return;
      const remaining = runAt - this.nowFn();
      if (remaining > 0) {
        this._deferWarmAccount(account, runAt, generation);
        return;
      }
      // The "delaying" line promised this warm-up, so each way it ends unsent
      // says why in the log: here, and when the run stands down with nothing
      // recorded - behind another warm-up, or during the token refresh.
      const deadline = runAt + SCHEDULE_TIMER_GRACE_MS;
      const reason = this._deferredDropReason(account, generation, deadline);
      if (reason) {
        this._logDroppedDeferral(account, reason);
        return;
      }
      if (await this._warmTargets([account], {
        generation,
        waitForRunning: true,
        deadline,
      })) return;
      this._logDroppedDeferral(account,
        this._deferredDropReason(account, generation, deadline) || 'no longer a warm target');
    }, delay);
    this._deferredWarmups.set(account, timer);
    timer.unref?.();
    this.log(`[TeamClaude] Keep-warm delaying "${account.name}" until ${new Date(runAt).toISOString()} (5h reset within 2m)`);
  }

  /** Why a delayed warm-up of `account` cannot go out now, or null when it can.
   *  The checks _warmTargets and warmAccount stand down on, in their order, so
   *  after a run that stood down the first one failing is the one it stopped on.
   *  @param {Record<string, any>} account
   *  @param {number} generation  the schedule generation it was delayed under
   *  @param {number} deadline  the last moment it may still go out
   *  @returns {string|null} */
  _deferredDropReason(account, generation, deadline) {
    if (this._stopped) return 'keep-warm stopped';
    if (generation !== this._scheduleGeneration) return 'keep-warm reconfigured';
    if (this.nowFn() >= deadline) return `not sent by ${new Date(deadline).toISOString()}`;
    return this._warmSkipReason(account);
  }

  /** @param {Record<string, any>} account @param {string} reason */
  _logDroppedDeferral(account, reason) {
    this.log(`[TeamClaude] Keep-warm dropped the delayed warm-up of "${account.name}" (${reason})`);
  }

  /** Cancel the delayed warm-ups, logging each as dropped for `reason`.
   *  @param {string} reason */
  _clearDeferredWarmups(reason) {
    for (const [account, timer] of this._deferredWarmups) {
      this.clearTimeoutFn(timer);
      this._logDroppedDeferral(account, reason);
    }
    this._deferredWarmups.clear();
  }

  /** Warm one account. Resolves true when it sent the warm-up or recorded why
   *  not (a rejected refresh, a failed spawn), false when it stood down with the
   *  status put back as it was. */
  async warmAccount(account, signal, shouldContinue = () => true, isStillEligible = () => true) {
    const startedAt = Date.now();
    const previousStatus = this.accountStatus.get(account.name);
    this._record(account, { status: 'running', startedAt });
    try {
      await this.am.ensureTokenFresh(account.index);
      if (signal?.aborted || !shouldContinue()) {
        if (previousStatus) this.accountStatus.set(account.name, previousStatus);
        else this.accountStatus.delete(account.name);
        return false;
      }
      if (account.status === 'error') {
        const finishedAt = Date.now();
        this._record(account, {
          status: 'error',
          error: 'token refresh rejected; re-login required',
          startedAt, finishedAt, durationMs: finishedAt - startedAt,
        });
        return true;
      }
      if (!isStillEligible()) {
        if (previousStatus) this.accountStatus.set(account.name, previousStatus);
        else this.accountStatus.delete(account.name);
        return false;
      }
      const code = await this.spawnFn(this._spawnSpec(account, signal));
      const finishedAt = Date.now();
      this._record(account, {
        status: code === 0 ? 'ok' : 'error',
        error: code === 0 ? null : `claude exited ${code}`,
        startedAt, finishedAt, durationMs: finishedAt - startedAt,
      });
      return true;
    } catch (err) {
      const finishedAt = Date.now();
      this._record(account, {
        status: 'error',
        error: err?.message || String(err),
        startedAt, finishedAt, durationMs: finishedAt - startedAt,
      });
      return true;
    }
  }

  /** The `claude` invocation for one account. Pure/deterministic so tests can
   *  assert the args and env without spawning anything. */
  _spawnSpec(account, signal) {
    // One user can have accounts in several organizations, all sharing the
    // same accountUuid. Qualify it with orgUuid when possible so each warm-up
    // reaches the intended subscription. The rotation index is NOT usable: it
    // is array position, so removing an account would repoint this at a
    // different one. Fall back to the display name when the uuid isn't known
    // yet (e.g. before the first profile fetch).
    const identity = account.accountUuid && account.orgUuid
      ? `${account.accountUuid}/${account.orgUuid}`
      : account.accountUuid || account.name;
    const pin = encodePinComponent(identity);
    const baseUrl = `http://127.0.0.1:${this.port}/tc-acct/${pin}`;
    return {
      command: this.commandFn(),
      // `--bare -p`: minimal, non-interactive, auth strictly via ANTHROPIC_API_KEY
      // (which this proxy strips and replaces with the pinned account's token).
      args: ['-p', '--bare', '--model', this.model, '--output-format', 'text', this.prompt],
      env: {
        ...process.env,
        ANTHROPIC_BASE_URL: baseUrl,
        ANTHROPIC_API_KEY: this.apiKey || 'tc-warm',
      },
      timeoutMs: this.timeoutMs,
      signal, // aborts (and kills the child) when the warmer is stopped
    };
  }

  getStatus() {
    const schedule = this.scheduleStatus || null;
    return {
      enabled: !!this.schedule || this.intervalMs > 0,
      mode: this.schedule ? 'reset' : (this.intervalMs > 0 ? 'interval' : 'off'),
      intervalSeconds: Math.round(this.intervalMs / 1000),
      ...(schedule || {}),
      running: this._running,
      lastRunStartedAt: iso(this.lastRunStartedAt),
      lastRunFinishedAt: iso(this.lastRunFinishedAt),
      nextRunAt: iso(this.nextRunAt),
      accounts: this.am.accounts.map(account => {
        const status = this.accountStatus.get(account.name);
        const applicable = warmApplicable(account);
        return {
          name: account.name,
          status: applicable ? (status?.status || 'never') : 'not-applicable',
          lastWarmedAt: iso(status?.finishedAt),
          startedAt: iso(status?.startedAt),
          durationMs: status?.durationMs ?? null,
          error: status?.error || null,
        };
      }),
    };
  }

  _record(account, status) {
    this.accountStatus.set(account.name, {
      ...(this.accountStatus.get(account.name) || {}),
      ...status,
    });
  }
}

// Spawn a one-shot `claude`, resolving with its exit code (non-zero ⇒ recorded as
// an error) or rejecting if the binary can't launch (e.g. not on PATH) or the
// warm-up overruns its timeout. stdio is ignored: we only care that a request
// went through to start the timer.
function defaultSpawn({ command, args, env, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('warm-up aborted')); return; }
    let child;
    try {
      // On Windows the `claude` on PATH is npm's .cmd shim, which a shell-less
      // spawn never resolves (it only tries .exe), so warming failed with ENOENT.
      // Same platform guard `teamclaude run` applies to its own spawnSync.
      // An absolute path is the native binary, so it must not go through the shell.
      child = spawn(command, args, { env, stdio: 'ignore', shell: claudeSpawnShell(command) });
    } catch (err) {
      reject(err);
      return;
    }
    const onAbort = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`warm-up timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };
    child.once('error', (err) => { cleanup(); reject(err); });
    child.once('exit', (code, sigName) => {
      cleanup();
      // A signal-killed child (OOM, external kill, our own abort) did NOT
      // complete a warm-up — report it as an error, not a success (code null).
      if (sigName) { reject(new Error(`claude terminated by ${sigName}`)); return; }
      resolve(code ?? 0);
    });
  });
}

function iso(ts) {
  return ts ? new Date(ts).toISOString() : null;
}
