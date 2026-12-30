#!/usr/bin/env node

import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { chmodSync, createWriteStream, existsSync, mkdirSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { loadOrCreateConfig, loadConfig, loadConfigPersistingIds, loadConfigEnsuringIds, atomicConfigUpdate, getConfigPath, getCrashLogPath, getQuotaSeriesPath, getUsageDbPath, loadState, createStatePersister } from './config.js';
import { prepareKey } from './config-secrets.js';
import { setupEncryption, enableEncryption, disableEncryption, describeEncryption } from './encryption-setup.js';
import { loadQuotaSeries, saveQuotaSeries } from './quota-series.js';
import { installCrashHandlers } from './crash-log.js';
import { AccountManager, distributionMode, accountRouting, isLongLived, resolveExpiryRouting } from './account-manager.js';
import { validateAdaptiveConfig } from './adaptive-distribution.js';
import { createProxyServer, NO_USAGE_STORE, reloadedHeaderFlags, resolveAccountPin, SESSION_ID_SHAPE } from './server.js';
import { defaultLogUploadDir } from './log-upload.js';
import { openUsageStore, startTicks, closeUsageStore } from './usage/db.js';
import { createDrainState, resolveDrainTimeoutSeconds } from './drain.js';
import { compactBeforeSwitchStatus } from './compact-before-switch.js';
import { renderStatusLine, moveCommand } from './claude-code-surface.js';
import { surfaceArgs, configuredStatusLine, isTeamclaudeStatusLine, CHAINED_ENV } from './claude-code-launch.js';
import { NOTICE_DIR, stopHookTurn } from './advice-notice-state.js';
import { importCredentials, loginOAuth, loginOAuthWithPastedCode, startOAuthLogin, fetchProfile, profileForCredentials, refreshAccessToken, isTokenExpired, isTokenExpiringSoon } from './oauth.js';
import {
  sameIdentity,
  orgKey,
  matchAccounts,
  findUpsertTarget,
  signInMatchesEntry,
  apiKeyNamed,
  codexLoginTarget,
  updateAccountEntry,
  canUpsertOAuthAccount,
  isTokenRejection,
  oauthIdentityFields,
} from './identity.js';
import { resolveAccounts } from './resolve-accounts.js';
import { loginCodex, startCodexLogin } from './codex-auth.js';
import { isRemoteSession, openBrowser, PANEL_LOGIN_TIMEOUT_MS } from './login-flow.js';
import { providerOf, canServeProvider } from './provider.js';
import { syncAccountsFromDisk } from './sync-accounts.js';
import { mergeAccountsForSave, syncRefreshedTokens, removedAccountIds, clearRemovedAccountIds, clearAddedAccountIds, markAccountRemoved, configIndexFor } from './account-pairing.js';
import { ensureAccountIds } from './account-id.js';
import * as alias from './alias.js';
import { printCodexConfig, installCodexConfig, uninstallCodexConfig } from './codex-config.js';
import { ensureCerts, mitmHosts, caCertPath, hostMode, chainShortfall } from './mitm.js';
import { Prober, probeApplicable } from './prober.js';
import { CreditMonitor } from './api-credit.js';
import { ResetCreditRedeemer } from './codex-reset-credits.js';
import { redeemPolicyWarnings } from './codex-reset-policy.js';
import { ClaudeResetRedeemer, expiringTimingWarning, expiringWindowWarning } from './claude-resets.js';
import { createResetActions } from './reset-actions.js';
import { createDashboardLogin, WrongAccountError } from './dashboard-login.js';
import { Warmer, warmApplicable } from './warmer.js';
import { formatWarmupScheduleConfirmation, resolveWarmupConfig } from './warmup-schedule.js';
import { TUI, ACCOUNT_SORTS } from './tui.js';
import { SessionTitles } from './session-titles.js';
import { captureEarlyConsole } from './early-log.js';
import { stampConsole, stampedWriter } from './log-timestamps.js';
import { RemoteControl, createAttachSession } from './tui-remote.js';
import { SxManager } from './sx.js';
import { autoUpdate, checkForUpdate, currentVersion, resolveVersionLabel, runUpdate, installInfo, updateAvailableFromCache, updateCommandFor, manualUpdateCommand, isReleaseVersion, pnpmReleaseAge } from './updater.js';
import { renderStatus, formatPercent, localAIText } from './status-renderer.js';
import { LocalAI, resolveLocalAIConfig, localAIHome } from './local-ai.js';
import { installOxinfer, listInstalled } from './oxinfer-install.js';
import { sanitizeText, safeLine, shellWord } from './safe-text.js';
import { parseEndsAt, describeEndsAt } from './ends-at.js';
import { modelLabel } from './model.js';
import { cacheUsageLabel } from './usage-label.js';
import { statusLabel } from './error-type.js';
import { ClientUsageTracker, UsageDimensionTracker } from './client-usage.js';
import { buildCodexLaunch, codexHasNoDaemon } from './codex-env.js';
import { buildClaudeEnvLines, bypassesAllHosts, clearSelfProxyEnvLines, encodePinComponent, LOCAL_LOGIN_HINT_WINDOW_MS, localLoginHint, mergeNoProxy, resolveClientMode } from './claude-env.js';
import { serviceKind, installService, uninstallService, serviceStatus, renderService, logPath } from './service.js';
import { formatTerminalTitle, titleSequence, TITLE_STACK_PUSH, TITLE_STACK_POP } from './terminal-title.js';
import { getUpstreamProxy, describeProxy, describeSelfProxy, localListener, isSelfProxy } from './upstream-proxy.js';
import { parseRoutingUrl, routingToUrl, describeRouting, checkRouting } from './account-routing.js';
import { proxyFetch } from './upstream-fetch.js';
import { upstreamFor, applyAuthHeaders, providerForHost } from './provider.js';
import { startEventLoopMonitor } from './event-loop-monitor.js';
import { applyConnectAttemptTimeout } from './connect-attempts.js';
import { envVar } from './brand.js';
import { CALLBACK_PHISHING_WARNING, loginCallback, loadCallbackToken, saveCallbackToken, callbackWhoami, logoutCallback, callbackClientId, getCallbackAuthPath } from './callback-auth.js';
import { CredentialSync, refreshOutsideProxy } from './credential-sync.js';
import { setRefreshTokenExpiry, createRefreshTokenExpiryWarner } from './refresh-token-expiry.js';

// The server's credential sync, once it runs; a CLI command that changes an
// account on disk talks to the store through a sync of its own instead.
/** @type {CredentialSync|null} */
let activeCredentialSync = null;

/** A sync over the config alone, for a command running outside the server. */
function standaloneCredentialSync() {
  return activeCredentialSync || new CredentialSync({ accountManager: /** @type {any} */ ({ accounts: [], updateAccountTokens() {} }), addAccount: () => null, log: () => {} });
}

/**
 * An explicit sign-in (`login`, `import`): store the entry's tokens, over a
 * tombstone included, when this install is signed in to callback.net. Not
 * `login --long-lived`, which is never stored (storeSignIn resolves false).
 * Never fatal — the account is in the config either way, and an ordinary
 * sign-in's next renewal stores it.
 * @param {Record<string, any>} entry
 */
async function recordSignInWithCallback(entry) {
  try {
    if (await standaloneCredentialSync().storeSignIn(entry)) console.log('Stored on callback.net for your other installs.');
  } catch (/** @type {any} */ err) {
    console.error(`Could not store the sign-in on callback.net (${err?.message || err}); its next renewal will.`);
  }
}

/**
 * An account removed by hand (`remove`): leave the tombstone the other
 * installs act on, when this install is signed in to callback.net. One
 * attempt, with no wait for a held lock, so the command does not hang: a
 * running proxy, told to reload next, drops the account too and records the
 * removal with its own wait and retries.
 * @param {Record<string, any>} entry
 */
async function recordRemovalWithCallback(entry) {
  try {
    const sync = standaloneCredentialSync();
    if (await sync.onAccountRemoved({ ...entry, credential: entry.accessToken }, { wait: false })) console.log('Recorded on callback.net: your other installs will remove it too.');
    else if (sync.pendingRemovals.size) console.log('Not recorded on callback.net yet (its lock is held, or it could not be reached). A running proxy records it once told of the removal; with none running, the next start adds the account back, so remove it again then.');
  } catch (/** @type {any} */ err) {
    console.error(`Could not record the removal on callback.net: ${err?.message || err}`);
  }
}

// Where a new API key joins the rotation. A key is metered: every token it
// serves is billed, while a subscription's quota is paid for whether it is
// spent or not. At the default priority a key sat level with the subscriptions
// and, once rotation landed on it, stayed there while plan quota went unspent
// (#497). So a key is added as a LAST RESORT: the fallback tier the backend
// docs already use, reached only when every account above it is spent, and
// left again the moment one of them has quota, since a higher-priority
// account preempts on the next selection.
const APIKEY_DEFAULT_PRIORITY = 100;
import {
  ConfigOpError,
  DISTRIBUTE_MODES,
  removeRoute,
  setBucketThresholds,
  setAdaptiveScoring,
  setDistribution,
  setExpiryRouting,
  setProbeSeconds,
  setThreshold,
  setWarmupSchedule,
  setWarmupSeconds,
  thresholdRatio,
  thresholdTable,
  upsertRoute,
  setAccountDisabled,
  setAccountCordoned,
  setAccountEndsAt,
  setAccountPriority,
  renameAccount,
  removeAccount,
} from './config-ops.js';
/** @typedef {import('./types.js').CodedError} CodedError */

// These constants are referenced by routeCommand, which the dispatch below
// reaches through a top-level `await`. The await suspends module evaluation at
// the switch, so a const declared under the switch is still in the temporal
// dead zone when the command body runs — keep them above the dispatch.
const ROUTE_USAGE = [
  'Usage: teamclaude route [list]',
  '       teamclaude route add <name> --match "<glob>[,<glob>]" [--accounts "<name-or-index>[,...]"] [--bucket <quota-bucket>] [--color <name>]',
  '       teamclaude route rm <name>',
  '',
  'A route pins model ids matching its globs to an exclusive set of accounts.',
  'Omit --accounts to route to all accounts (e.g. just to override --bucket).',
  '--color (red/green/yellow/blue/magenta/cyan) tints the route\'s inline marker in the TUI.',
  'First matching route wins. Changes apply to a running server immediately.',
].join('\n');

const THRESHOLD_USAGE = [
  'Usage: teamclaude threshold                 (show the current thresholds)',
  '       teamclaude threshold <1-100>         (one number for every bucket)',
  '       teamclaude threshold <bucket>=<1-100> [...]',
  '       teamclaude threshold <bucket>=default (drop that bucket)',
  '',
  'The utilization at which rotation stops sending work to an account. Tenths of',
  'a percent are kept, as on the TUI settings screen. Changes apply to a running',
  'server immediately.',
].join('\n');

const DISTRIBUTE_USAGE = [
  'Usage: teamclaude distribute                    (show the current mode)',
  '       teamclaude distribute <on|off|adaptive|load>',
  '       teamclaude distribute adaptive --scoring <burndown|pressure>',
].join('\n');

const EXPIRY_USAGE = [
  'Usage: teamclaude expiry                        (show the current setting)',
  '       teamclaude expiry <on|off> [--tolerance <ratio>] [--reclaim-hours <hours>] [--preempt|--no-preempt]',
  '',
  'Expiry-pressure routing: prefer the accounts whose weekly quota is ample and',
  'resets soonest. --tolerance is how far below the best pressure an account may',
  'be and still take traffic (1 is strict highest-pressure-first, default 1.5).',
  '--reclaim-hours lets the router move a pinned conversation to an account whose',
  'quota expires within that many hours (0 for off, the default). --no-preempt',
  'leaves a pinned conversation where it is when its account\'s weekly window',
  'rolls over. Changes apply to a running server immediately.',
].join('\n');

const ROUTING_USAGE = [
  'Usage: teamclaude routing <account-name|email> [--check]      (show the account\'s routing; --check tests it)',
  '       teamclaude routing <account-name|email> <url>          (set it; --no-check skips the proxy test)',
  '       teamclaude routing <account-name|email> none           (clear it)',
  '',
  'One account\'s own egress proxy: EVERY connection made for that account —',
  'completions, token refresh, profile and quota — tunnels through it, and no',
  'other account is touched. Schemes: http (CONNECT), socks4, socks4a, socks5,',
  'socks5h; the a/h forms resolve hostnames at the proxy. Optional user:pass@',
  'auth, e.g. socks5h://alice:s3cret@proxy.example.com:1080. A bare host:port',
  'is http. A new URL is tested first (a tunnel to the account\'s upstream; no',
  'request is sent) and refused if the proxy does not answer. Changes apply to a',
  'running server immediately.',
].join('\n');

const CALLBACK_USAGE = [
  'Usage: teamclaude callback login [--no-browser] [--force]   Sign this install in to callback.net',
  '       teamclaude callback status                            Show who is signed in',
  '       teamclaude callback sync                              Reconcile the running server with the credential store now',
  '       teamclaude callback logout                            Revoke the session and forget it',
].join('\n');

const args = process.argv.slice(2);
const command = args[0];

switch (command) {
  case 'server':
    await serverCommand();
    break;
  case 'run':
    await runCommand();
    break;
  case 'import':
    await importCommand();
    process.exit(0);
    break;
  case 'login':
    await loginCommand();
    process.exit(0);
    break;
  case 'env':
    await envCommand();
    process.exit(0);
    break;
  case 'status':
    await statusCommand();
    process.exit(0);
    break;
  case 'attach':
    await attachCommand();
    process.exit(0);
    break;
  case 'dashboard':
    await dashboardCommand();
    process.exit(0);
    break;
  case 'accounts':
    await accountsCommand();
    process.exit(0);
    break;
  case 'switch':
    await switchCommand();
    process.exit(0);
    break;
  case 'statusline':
    await statuslineCommand();
    process.exit(0);
    break;
  case 'stop-hook':
    await stopHookCommand();
    process.exit(0);
    break;
  case 'remove':
    await removeCommand();
    process.exit(0);
    break;
  case 'priority':
    await priorityCommand();
    process.exit(0);
    break;
  case 'rename':
    await renameCommand();
    process.exit(0);
    break;
  case 'disable':
    await setDisabledCommand(true);
    process.exit(0);
    break;
  case 'enable':
    await setDisabledCommand(false);
    process.exit(0);
    break;
  case 'cordon':
    await setCordonedCommand(true);
    process.exit(0);
    break;
  case 'uncordon':
    await setCordonedCommand(false);
    process.exit(0);
    break;
  case 'ends':
    await endsCommand();
    process.exit(0);
    break;
  case 'release':
    await releaseCommand();
    process.exit(0);
    break;
  case 'api':
    await apiCommand();
    process.exit(0);
    break;
  case 'alias':
    aliasCommand();
    process.exit(0);
    break;
  case 'codex-config':
    await codexConfigCommand();
    process.exit(0);
    break;
  case 'service':
    await serviceCommand();
    process.exit(0);
    break;
  case 'encryption':
    await encryptionCommand();
    process.exit(0);
    break;
  case 'probe':
    await probeCommand();
    process.exit(0);
    break;
  case 'warmup':
    await warmupCommand();
    process.exit(0);
    break;
  case 'threshold':
    await thresholdCommand();
    process.exit(0);
    break;
  case 'distribute':
    await distributeCommand();
    process.exit(0);
    break;
  case 'expiry':
    await expiryCommand();
    process.exit(0);
    break;
  case 'route':
  case 'routes':
    await routeCommand();
    process.exit(0);
    break;
  case 'routing':
    await routingCommand();
    process.exit(0);
    break;
  case 'update':
    await updateCommand();
    // The status the command set: a failed update is a failure to a script too.
    process.exit(Number(process.exitCode) || 0);
    break;
  case 'callback':
    await callbackCommand();
    process.exit(0);
    break;
  case 'local':
    await localCommand();
    process.exit(0);
    break;
  case 'version':
  case '--version':
  case '-V':
    console.log(currentVersion() || 'unknown');
    process.exit(0);
    break;
  case 'help':
  case '--help':
  case '-h':
    showHelp();
    break;
  default:
    // No command or unknown command → start server
    if (command && !command.startsWith('-')) {
      console.error(`Unknown command: ${command}\n`);
      showHelp();
      process.exit(1);
    }
    await serverCommand();
    break;
}

// ── server ──────────────────────────────────────────────────


async function serverCommand() {
  // Installed first: the server is the long-lived process, it runs under a TUI
  // that repaints over anything Node prints on the way out, and a crash here
  // takes every routed session with it. Without this, a proxy that vanished
  // overnight leaves nothing behind to explain why.
  const crashLog = getCrashLogPath();
  // The same test `useTUI` applies below, taken here because the first lines are
  // printed long before that one is reached.
  const tuiExpected = !(args.includes('--headless') || args.includes('--no-tui'))
    && process.stdout.isTTY && process.stdin.isTTY;
  // Without a TUI the output is a plain log, so what the server writes is stamped.
  const stderr = tuiExpected ? process.stderr : stampedWriter(process.stderr);
  installCrashHandlers(crashLog, { log: stderr });
  if (!tuiExpected) stampConsole();
  // Same motive as the crash log: when the process is wedged, the status
  // endpoint cannot say so. The monitor leaves the evidence (one bounded warning
  // per stall in the service log, lag figures under `server.eventLoop`).
  const eventLoopMonitor = startEventLoopMonitor();
  // Before anything dials: a stall must not fail a connect that succeeded.
  applyConnectAttemptTimeout();

  // With a TUI coming, hold what startup prints until the TUI owns the console,
  // then replay it into the activity pane (and its log file) — see early-log.js.
  const earlyConsole = tuiExpected ? captureEarlyConsole() : null;

  // Token writes below pair rows by entry id against a re-read of the file, so
  // the ids have to be on disk before the first refresh, not just in memory.
  // The server is also what brings the file to the form `encryption.enabled`
  // asks for: run here, a key command that fails stops the start.
  const config = await loadConfigWithIdsOnDisk({ convertSecrets: true });
  const persistSessionAffinity = config.persistSessionAffinity === true;

  // --log-to <dir>
  const logTo = argValue('--log-to');
  if (logTo) config.logDir = logTo;

  // --log-upload: ship the request logs to callback.net instead of keeping
  // them (log-upload.js). The command line is the only switch: the logs hold
  // full prompts and responses, so no config file can turn it on. They go to
  // a private directory in the user's cache, the same at every start, so what
  // a run left behind is sent by the next. It replaces --log-to and logDir for
  // the run: those name a directory kept on purpose, and uploading deletes.
  const logUpload = args.includes('--log-upload');
  if (logUpload) {
    const uploadDir = defaultLogUploadDir();
    if (config.logDir && config.logDir !== uploadDir) {
      console.error(`[TeamClaude] --log-upload: request logs go to ${uploadDir} for this run, not ${config.logDir}`);
    }
    config.logDir = uploadDir;
    // Ours alone, so made private even if it already exists.
    try {
      mkdirSync(uploadDir, { recursive: true, mode: 0o700 });
      chmodSync(uploadDir, 0o700);
    } catch { /* reported by createProxyServer, which switches logging off */ }
  }

  // --activity-log <file>
  const activityLogPath = argValue('--activity-log') || null;

  // An empty pool is a configuration error — unless this install is signed in
  // to callback.net, where the credential store may hold the accounts: a fresh
  // machine gets them from the first sync pass, which needs a running server.
  const syncMayFill = config.accounts.length === 0 && !!(await loadCallbackToken().catch(() => null));
  if (config.accounts.length === 0 && !syncMayFill) {
    console.error('No accounts configured.\n');
    console.error('Add an account first:');
    console.error('  teamclaude import           Import from Claude Code');
    console.error('  teamclaude login            OAuth login via browser');
    console.error('  teamclaude login --api      Add an API key (last resort by default; --priority <n>)');
    console.error('  teamclaude callback login   Sign in to callback.net and take the accounts of your other installs');
    process.exit(1);
  }

  const accounts = await resolveAccounts(config);
  if (accounts.length === 0 && !syncMayFill) {
    console.error('No valid accounts after initialization');
    process.exit(1);
  }
  if (syncMayFill) console.log('[TeamClaude] No accounts configured; signed in to callback.net, so the credential store will be checked for them');

  // `accounts[].models` (#74) is superseded by the `routes` table (#86). Routes
  // do the same job with glob matching, several accounts per rule and a bucket
  // override — and, unlike `models`, they don't silently change eligibility
  // fleet-wide the moment one account declares a list (see _accountOwnsModel).
  // Behaviour is unchanged; this only tells pre-#86 configs what to migrate to
  // before the field goes away. Reported against config.accounts so the notice
  // names what is actually written on disk, whatever resolution does with it.
  for (const acct of config.accounts) {
    if (!acct.models?.length) continue;
    const route = { name: acct.name, match: acct.models, accounts: [acct.name] };
    console.error(`[TeamClaude] Deprecated: account "${acct.name}" uses "models" — replace it with a routes entry: ${JSON.stringify(route)}`);
  }

  const threshold = config.switchThreshold || 0.98;
  // Fatal on purpose, like a bad `upstreamProxy`: a NaN or out-of-range value
  // in this block would not crash the router, it would make every adaptive
  // score NaN and silently fall through to even distribution, with nothing
  // pointing at the field that caused it. Checked whether or not the mode is
  // on, so `teamclaude distribute adaptive` later cannot activate a bad block.
  // A reload checks it the same way, and keeps the settings in force rather
  // than stopping a running server.
  let adaptive;
  try {
    adaptive = validateAdaptiveConfig(config.adaptiveDistribution);
  } catch (err) {
    console.error(`[TeamClaude] Bad adaptiveDistribution setting in ${getConfigPath()}: ${err.message}`);
    process.exit(1);
  }
  const accountManager = new AccountManager(accounts, threshold, { routes: config.routes, ramp: config.stormRamp, distributeSessions: config.distributeSessions, expiryRouting: config.expiryRouting, sessionAdvice: config.sessionAdvice, preferSoonestWeeklyReset: config.preferSoonestWeeklyReset, switchOnSessionReset: config.switchOnSessionReset, advisorEligibility: config.advisorEligibility, adaptive, listener: localListener(config) });
  // The managed oxinfer instance behind `localAI` (local-ai.js). Configured
  // now, started once the port is open (autoStart) or by the first request
  // that needs it.
  const localAI = new LocalAI({ configPath: getConfigPath(), log: (line) => console.log(line) });
  await localAI.configure(config.localAI, { launch: false });
  process.on('exit', () => localAI.killNow());
  // Names the activity log's session column from Claude Code's own on-disk
  // session titles. Built whether or not the TUI runs, so a reload has one
  // object to reconfigure.
  const sessionTitles = new SessionTitles(config.sessionTitles);

  // Restore quota observed in a previous run so a restart doesn't lose rotation
  // state (passive — we never call the API to re-learn it). Stale windows are
  // cleared automatically on first use by _clearExpiredQuotas.
  const savedState = await loadState().catch(err => {
    console.error(`[TeamClaude] Could not read saved state: ${err.message}`);
    return null;
  });
  if (savedState?.quota) accountManager.restoreQuotaState(savedState.quota);
  // Startup-only opt-in: reload cannot reimport an older affinity snapshot.
  if (persistSessionAffinity) accountManager.restoreAffinityState(savedState?.affinity);

  // Per-client usage (proxy.clientKeys). Restored alongside quota so the
  // per-client counters survive a restart the same way rotation state does.
  const clientUsage = new ClientUsageTracker();
  if (savedState?.clients) clientUsage.restore(savedState.clients);
  const dimensionUsage = new UsageDimensionTracker();
  if (savedState?.usageDimensions) dimensionUsage.restore(savedState.usageDimensions);

  // SQLite usage history (src/usage/db.js), served at /teamclaude/usage. Off
  // unless proxy.usageHistory is true, and read at start. A store that fails to
  // open is not fatal — it serves `disabled` rather than taking the proxy down
  // over a full disk or a corrupt file it could not recreate — so this only
  // ever logs, never throws.
  const usageStore = config.proxy?.usageHistory === true
    ? openUsageStore({
      path: getUsageDbPath(),
      // Opt-in on top of history: raw rows then carry the session and upstream
      // request ids. Read at start, like usageHistory itself.
      sessions: config.proxy?.usageHistorySessions === true,
      onError: (label, err) => console.error(`[TeamClaude] usage ${label}: ${err.message}`),
    })
    : NO_USAGE_STORE;
  if (config.proxy?.usageHistory === true && usageStore.disabled) console.error(`[TeamClaude] usage history disabled: ${usageStore.reason}`);
  // The quota series behind the fleet forecast (#550), in its own file beside
  // the state file. Missing or corrupt reads as empty history.
  accountManager.quotaSeries = await loadQuotaSeries(getQuotaSeriesPath());

  // With quota restored, pick the best account up front (highest priority /
  // soonest-resetting weekly window) instead of defaulting to the first one.
  accountManager.selectActiveAccount();

  // Periodically persist quota (and once more on shutdown) to the state file.
  const persistQuotaState = createStatePersister(() => ({
    quota: accountManager.exportQuotaState(), clients: clientUsage.exportState(), usageDimensions: dimensionUsage.exportState(),
    ...(persistSessionAffinity ? { affinity: accountManager.exportAffinityState() } : {}),
  }), { onError: err => console.error(`[TeamClaude] Failed to save quota state: ${err.message}`) });
  let quotaSaveInterval = null;
  // Sampled on the same minute tick, but only written when a sample was taken
  // or something was pruned: about once per SAMPLE_INTERVAL_MS.
  const sampleQuotaSeries = () => {
    if (!accountManager.sampleQuotaSeries()) return;
    saveQuotaSeries(getQuotaSeriesPath(), accountManager.quotaSeries)
      .catch(err => console.error(`[TeamClaude] Failed to save the quota series: ${err.message}`));
  };
  /** @type {ReturnType<typeof setInterval>|null} */
  let quotaSeriesInterval = null;
  /** @type {ReturnType<typeof setInterval>|null} */
  let expiringResetInterval = null;
  // On that minute tick too: one line a day for an account whose refresh token
  // is known to lapse within days, so the re-login is planned, not discovered.
  const warnRefreshTokenExpiry = createRefreshTokenExpiryWarner();

  // An account admitted from somewhere other than this install's config: the
  // callback.net credential store (credential-sync.js). Same three lists the
  // refresh persistence below keeps in step for an account found on disk —
  // config, manager, disk — and the same guard against an entry already there.
  const admitAccount = (/** @type {Record<string, any>} */ entry) => {
    if (config.accounts.some((/** @type {any} */ a) => sameIdentity(a, entry)) || accountManager.accounts.some((/** @type {any} */ a) => sameIdentity(a, entry))) return null;
    config.accounts.push(entry);
    ensureAccountIds(config.accounts);
    const idx = accountManager.addAccount(entry);
    atomicConfigUpdate((/** @type {any} */ diskConfig) => {
      if (!diskConfig.accounts.some((/** @type {any} */ a) => sameIdentity(a, entry))) diskConfig.accounts.push(entry);
    }).catch((/** @type {any} */ err) => console.error(`[TeamClaude] Failed to save an account added from callback.net: ${err.message}`));
    return idx;
  };

  // The reverse: an account the store says was removed on another install
  // leaves this one — manager, config and disk, the way the TUI removes one.
  const evictAccount = (/** @type {Record<string, any>} */ account) => {
    const idx = accountManager.accounts.indexOf(/** @type {any} */ (account));
    if (idx < 0) return;
    const cfgIdx = configIndexFor(config.accounts, accountManager.accounts, idx);
    const entryId = cfgIdx >= 0 ? config.accounts[cfgIdx]?.id : null;
    accountManager.removeAccount(idx);
    if (cfgIdx >= 0) {
      markAccountRemoved(config, entryId);
      config.accounts.splice(cfgIdx, 1);
    }
    atomicConfigUpdate((/** @type {any} */ diskConfig) => {
      diskConfig.accounts = diskConfig.accounts.filter((/** @type {any} */ a) => (entryId ? a.id !== entryId : !sameIdentity(a, account)));
    }).catch((/** @type {any} */ err) => console.error(`[TeamClaude] Failed to save the removal of "${account.name}": ${err.message}`));
  };

  // Credential sync through callback.net: active only while this install is
  // signed in (`teamclaude callback login`); dormant otherwise. Every token
  // refresh goes through its lock, every local token change is stored, a
  // removal here leaves a tombstone the other installs act on, and a pass at
  // start, on reload and daily brings the fleet level with the store.
  const credentialSync = new CredentialSync({ accountManager, addAccount: admitAccount, evictAccount });
  activeCredentialSync = credentialSync;
  accountManager.setRefreshCoordinator((account, refresh, info) => credentialSync.coordinateRefresh(account, refresh, info));
  // Not awaited: the removal is done; the tombstone follows.
  accountManager.onAccountRemoved((account) => { credentialSync.onAccountRemoved(account).catch(() => {}); });
  // An account in error looks in the store for a token another install holds.
  accountManager.onAccountError((account) => { credentialSync.onAccountError(account).catch(() => {}); });

  // Persist refreshed tokens back to config (re-read from disk to avoid clobbering
  // accounts added externally, e.g. by `teamclaude import` while server is running)
  accountManager.onTokenRefresh((idx, newTokens) => {
    const account = accountManager.accounts[idx];
    if (!account) return;
    // Keep config.accounts in sync so the TUI save does not clobber fresh tokens.
    // A -1 means no config entry pairs with this account and the in-memory copy
    // keeps what it had; the disk write below is unaffected either way, since it
    // resolves its own row through findConfigAccount rather than this pairing.
    syncRefreshedTokens(config.accounts, accountManager.accounts, idx, newTokens);
    atomicConfigUpdate(diskConfig => {
      // Pick up any new accounts from disk so the running fleet serves them
      // (only add, don't refresh credentials — we're about to write the authoritative tokens)
      const removed = removedAccountIds(config);
      for (const diskAcct of diskConfig.accounts) {
        // A row the TUI is in the middle of removing is not a new account (#422).
        if (diskAcct?.id && removed.has(diskAcct.id)) continue;
        const known = config.accounts.some(a => sameIdentity(a, diskAcct));
        if (!known) {
          // Same object into both lists, so the account carries its entry's id;
          // ensureAccountIds first, in case the entry brought in one this list
          // already uses. See the matching add in sync-accounts.js.
          config.accounts.push(diskAcct);
          ensureAccountIds(config.accounts);
          accountManager.addAccount(diskAcct);
        }
      }
      // By entry id only — the index may have shifted, and identity is not
      // one-to-one (see findConfigAccount). No row: nothing is written.
      const cfgIdx = findConfigAccount(diskConfig, account);
      if (cfgIdx >= 0) {
        diskConfig.accounts[cfgIdx].accessToken = newTokens.accessToken;
        diskConfig.accounts[cfgIdx].refreshToken = newTokens.refreshToken;
        diskConfig.accounts[cfgIdx].expiresAt = newTokens.expiresAt;
        // With the token it describes: the date the manager settled on for this
        // refresh token, or no key when it knows none.
        setRefreshTokenExpiry(diskConfig.accounts[cfgIdx], newTokens.refreshTokenExpiresAt);
      } else {
        // Said out loud: the account keeps serving on the new token, so nothing
        // else shows that the file still holds the old one until a restart
        // fails on it.
        console.error(`[TeamClaude] Refreshed token for "${safeLine(account.name, 64)}" not saved: no row in ${getConfigPath()} carries its entry id`);
      }
    }).catch(err => console.error(`[TeamClaude] Failed to save refreshed token: ${err.message}`));
    // And to the credential store, when signed in. Not awaited: the disk
    // write above is the one that must land; the store follows.
    credentialSync.onLocalTokens(idx, newTokens).catch(() => {});
  });
  const port = config.proxy.port;
  // Bind loopback by default so the proxy isn't reachable off-box (it injects
  // account tokens and — via CONNECT — can relay arbitrarily). Opt into a wider
  // bind explicitly with TEAMCLAUDE_HOST or config.proxy.host (e.g. '0.0.0.0'),
  // in which case set proxy.apiKey so the auth gate protects remote clients.
  const bindHost = envVar('HOST') || config.proxy.host || '127.0.0.1';
  const headless = args.includes('--headless') || args.includes('--no-tui');
  const useTUI = !headless && process.stdout.isTTY && process.stdin.isTTY;

  // Opt-in background quota probe (config.quotaProbeSeconds, default 0 = off).
  let prober = null;
  // The prepaid-credit cost-report reader: reads only accounts that carry
  // `credit.adminKey`, and nothing at all when none does.
  /** @type {CreditMonitor|null} */
  let creditMonitor = null;
  // Opt-in keep-warm scheduler (interval or persisted reset-target schedule).
  let warmer = null;
  const serverStartedAt = Date.now();
  // Read once here, not per request: `teamclaude update` swaps package.json on
  // disk while this process keeps running the old code, and status must report
  // what is running, not what is installed.
  const serverVersion = currentVersion();
  // What the header names this build, and whether the last recorded check saw
  // something newer. A checkout gets no update marker: autoUpdate refuses to
  // npm-install over one, so offering it would advertise a declined action.
  const { label: versionLabel, git: fromGit } = await resolveVersionLabel();
  const updateAvailable = !fromGit && await updateAvailableFromCache({ current: serverVersion });

  // sx.org proxy (IP-based-429 workaround). Dormant unless an API key is set in
  // config.sx.apiKey; when set we provision a proxy and route upstream through it.
  // Resolved per call, not captured. This manager speaks when it provisions,
  // and the provisioning just below is the only one that happens here — at
  // startup, with no TUI yet to paint over the answer. Every later one is
  // triggered from inside a running TUI: the settings screen's `sx.configure`
  // and `sx.setMode`, and the key/mode change picked up by `reloadAccounts`.
  // By then `tui.start()` has swapped `console.error` for the activity log, so
  // handing over the function object here would bind the pre-TUI console and
  // put "sx.org proxy ready" / "provisioning failed" on a terminal the
  // alternate screen has already covered.
  const sx = new SxManager({ log: line => console.error(line) });
  if (config.sx?.apiKey) {
    const r = await sx.configure(config.sx.apiKey, config.sx.mode);
    if (!r.ok) console.error(`[TeamClaude] sx.org disabled: ${r.error}`);
  } else if (config.sx?.mode) {
    await sx.setMode(config.sx.mode);
  }

  // Re-sync accounts from disk without a restart. The TUI's 'R' key, the
  // POST /teamclaude/reload endpoint, and the CLI notify after add/change all
  // funnel through here. Returns { added, removed }: accounts picked up from
  // disk and running accounts dropped because their entry is gone. Also picks
  // up a changed probe interval so `teamclaude probe` applies live.
  const doReload = async () => {
    // With any id the file lacked written back: an account picked up here keeps
    // its entry's id, and its token writes find their row by it (#564).
    const diskConfig = await loadConfigPersistingIds({ convertSecrets: true });
    if (!diskConfig) return { added: 0, removed: 0 };
    const { added, removed } = await syncAccountsFromDisk(diskConfig, config, accountManager);
    // `teamclaude callback login` notifies through a reload, so this is where a
    // fresh sign-in brings the store's accounts in; the pass is also what makes
    // an import or login on this install reach the other ones.
    credentialSync.sync('reload').catch(() => {});
    // Pick up client-key edits (proxy.clientKeys is read live by both auth
    // gates through the shared config object, so refreshing it here is all a
    // key add/rotate/revoke needs — no restart).
    if (config.proxy && diskConfig.proxy) {
      config.proxy.clientKeys = diskConfig.proxy.clientKeys;
      // Dimensions are resolved per request from this same object, so a
      // reload adds or drops one without a restart.
      config.proxy.usageDimensions = diskConfig.proxy.usageDimensions;
      config.proxy.sessionDetail = diskConfig.proxy.sessionDetail;
      // The shared key is read per request too, so a rotated key on disk
      // takes effect on reload the same way.
      config.proxy.apiKey = diskConfig.proxy.apiKey;
    }
    // The MCP endpoint's mode: read per request, so this is what opens,
    // narrows or closes it without a restart. Outside the guard above on
    // purpose: an operator who deletes the whole `proxy` section has asked for
    // the endpoint to be off as surely as one who deletes the key, and leaving
    // the old mode in memory would keep it served.
    if (config.proxy) config.proxy.mcp = diskConfig.proxy?.mcp;
    // The CLIProxyAPI-compatible usage API, the same way and for the same reason.
    if (config.proxy) config.proxy.cliproxyApi = diskConfig.proxy?.cliproxyApi;
    // Where Claude Code's bootstrap and feature calls go, the same way.
    if (config.proxy) config.proxy.controlPlane = diskConfig.proxy?.controlPlane;
    // Pick up route table edits (teamclaude route …, TUI editor, or a hand edit).
    config.routes = diskConfig.routes || [];
    accountManager.setRoutes(config.routes);
    // Pick up a distributeSessions change (hand edit or another writer) the same
    // way routes, sx, probe and warmup are picked up below.
    // Not coerced to a boolean: 'adaptive' is a third mode, and !! would flatten
    // it to plain even distribution on every config reload.
    config.distributeSessions = diskConfig.distributeSessions ?? false;
    accountManager.setDistributeSessions(config.distributeSessions);
    // Pick up a switchThreshold change the same way (teamclaude threshold, the
    // TUI settings screen, or a hand edit). thresholdFor() reads it off the
    // manager on every decision, so assigning it is the whole application —
    // and without this a change from outside the TUI waited for a restart.
    if (diskConfig.switchThreshold != null) {
      config.switchThreshold = diskConfig.switchThreshold;
      accountManager.switchThreshold = diskConfig.switchThreshold;
    }
    // The adaptive settings (`teamclaude distribute adaptive --scoring`, or a
    // hand edit). Checked as at startup; a bad block is named and the settings
    // in force stay, since applying it would turn every adaptive score to NaN.
    try {
      const nextAdaptive = validateAdaptiveConfig(diskConfig.adaptiveDistribution);
      config.adaptiveDistribution = diskConfig.adaptiveDistribution;
      accountManager.setAdaptive(nextAdaptive);
    } catch (err) {
      console.error(`[TeamClaude] Bad adaptiveDistribution setting in ${getConfigPath()}, keeping the current one: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Pick up expiry-routing edits the same way, so the knob hot-applies.
    config.expiryRouting = diskConfig.expiryRouting;
    accountManager.setExpiryRouting(config.expiryRouting);
    config.preferSoonestWeeklyReset = diskConfig.preferSoonestWeeklyReset;
    accountManager.setPreferSoonestWeeklyReset(config.preferSoonestWeeklyReset);
    config.switchOnSessionReset = diskConfig.switchOnSessionReset;
    accountManager.setSwitchOnSessionReset(config.switchOnSessionReset);
    config.sessionAdvice = diskConfig.sessionAdvice;
    accountManager.setSessionAdvice(config.sessionAdvice);
    // And the advisor mode: read off the manager on every selection, so the
    // setter is the whole application. Absent on disk means 'strict' again.
    config.advisorEligibility = diskConfig.advisorEligibility;
    accountManager.setAdvisorEligibility(config.advisorEligibility);
    config.sessionTitles = diskConfig.sessionTitles;
    sessionTitles.configure(config.sessionTitles);
    // Both are read per request off this object (server.js) and the TUI already
    // persists them; without this a hand edit or another writer waited for a restart.
    config.eventLogging = diskConfig.eventLogging || 'hide';
    // Read per request too (resolveStreamFailover), which normalises each
    // field as it reads it, so it is copied raw.
    config.streamFailover = diskConfig.streamFailover;
    // So is the model fallback (resolveModelFallback).
    config.modelFallback = diskConfig.modelFallback;
    // The fleet-wide message-thread declaration (see refusesThreadContinue) is
    // read per request off this object as well. When it changes, the accounts
    // on the global upstream get to report a refusal again, as they do when
    // their own flag changes (syncAccountsFromDisk).
    const fleetThreads = diskConfig.messageThreads === true;
    if ((config.messageThreads === true) !== fleetThreads) {
      for (const a of accountManager.accounts) if (!a.upstream) a.threadRefusalReported = false;
    }
    config.messageThreads = fleetThreads;
    // Read by the TUI on every frame, so a hand edit lands on the next reload.
    config.quotaBarPercent = diskConfig.quotaBarPercent === true;
    config.quotaBarStretch = diskConfig.quotaBarStretch !== false;
    config.accountSort = ACCOUNT_SORTS.includes(diskConfig.accountSort) ? diskConfig.accountSort : 'arranged';
    // Read by `run`/`env` from disk, but the TUI settings screen shows it live.
    config.defaultClientMode = diskConfig.defaultClientMode === 'base-url' ? 'base-url' : 'mitm';
    // The fleet switch for spending Codex reset credits. The redeemer reads it
    // off this object per refusal, so the assignment is the whole application —
    // and this one has to hot-apply in particular: "stop spending credits" must
    // not wait for a restart.
    config.autoRedeemResets = diskConfig.autoRedeemResets === true;
    // The spending strategy beside the switch (codex-reset-policy.js), read
    // off this object per refusal the same way. Copied raw: the redeemer
    // normalises each knob as it reads it, so a bad value here is "off" there
    // rather than a reload that fails, and said so here, as at start.
    config.autoRedeemMinDaysToReset = diskConfig.autoRedeemMinDaysToReset;
    config.autoRedeemMaxShare = diskConfig.autoRedeemMaxShare;
    config.autoRedeemMaxPerDay = diskConfig.autoRedeemMaxPerDay;
    for (const line of redeemPolicyWarnings(config)) console.error(line);
    // Read by the Claude redeemer's timed pass off this object per tick.
    config.autoRedeemExpiringMinutes = diskConfig.autoRedeemExpiringMinutes;
    config.autoRedeemExpiringAnyUsage = diskConfig.autoRedeemExpiringAnyUsage === true;
    config.autoRedeemExpiringTiming = diskConfig.autoRedeemExpiringTiming;
    const expiringOff = expiringWindowWarning(config);
    if (expiringOff) console.error(expiringOff);
    const expiringTiming = expiringTimingWarning(config);
    if (expiringTiming) console.error(expiringTiming);
    // Read by the prober off this object per cycle, like the switch above.
    config.probeDisabledAccounts = diskConfig.probeDisabledAccounts === true;
    config.blockedModels = Array.isArray(diskConfig.blockedModels) ? diskConfig.blockedModels : [];
    // Local AI: a changed block stops the instance (and starts it again when
    // autoStart is on); a removed or disabled one stops it for good.
    config.localAI = diskConfig.localAI;
    await localAI.configure(diskConfig.localAI);
    // Resolved off this object per request (server.js compactAskFor), so the
    // assignment is the whole application, and removing the key turns it off.
    config.compactBeforeSwitch = diskConfig.compactBeforeSwitch;
    // Sampled off this object when each request is dispatched (server.js
    // shouldStripOverageHeaders / shouldSynthesizeQuotaHeaders), so the reload
    // applies to subsequent requests.
    Object.assign(config, reloadedHeaderFlags(diskConfig));
    // Apply an sx.org key/mode change made on disk (e.g. via POST /teamclaude/reload).
    const diskSxKey = diskConfig.sx?.apiKey || null;
    const diskSxMode = diskConfig.sx?.mode || 'always';
    if (diskSxKey !== sx.apiKey || diskSxMode !== sx.mode) {
      config.sx = diskConfig.sx;
      if (diskSxKey) await sx.configure(diskSxKey, diskSxMode);
      else { sx.disable(); await sx.setMode(diskSxMode); }
    }
    if (prober) {
      const ms = (diskConfig.quotaProbeSeconds || 0) * 1000;
      if (ms !== prober.intervalMs) {
        config.quotaProbeSeconds = diskConfig.quotaProbeSeconds || 0;
        prober.reschedule(ms);
      }
    }
    if (warmer) {
      const diskSchedule = diskConfig.warmupSchedule || null;
      const ms = (diskConfig.warmupSeconds || 0) * 1000;
      if (diskSchedule) {
        // Validate and arm before publishing the disk value to live readers. A
        // bad hand edit leaves the prior schedule intact and makes reload fail.
        // An unchanged schedule keeps running, as an unchanged interval does
        // below (reloadSchedule).
        warmer.reloadSchedule(diskSchedule);
        config.warmupSchedule = diskSchedule;
        config.warmupSeconds = 0;
      } else if (config.warmupSchedule || ms !== warmer.intervalMs) {
        warmer.reschedule(ms);
        delete config.warmupSchedule;
        config.warmupSeconds = diskConfig.warmupSeconds || 0;
      }
    }
    return { added, removed };
  };
  // One reload at a time. The sync awaits a credential re-import per
  // importFrom account, and a second reload started in that gap (the TUI's R
  // while a CLI notify is in flight, say) would pair disk rows against a
  // manager list the first is still changing — and, now that a reload removes,
  // could drop an account by an index the other reload has already shifted.
  // Each caller waits for the previous reload to settle, whichever way it
  // settled, and then runs its own against the list as it stands.
  /** @type {Promise<unknown>} */
  let reloading = Promise.resolve();
  const reloadAccounts = () => {
    const next = reloading.catch(() => {}).then(doReload);
    reloading = next;
    return next;
  };

  // The account half of a save. The TUI's save below starts with it, and the
  // MCP endpoint uses it alone: an account changed there is changed in-process,
  // on a server that may have no TUI to save for it, and writing the settings
  // too would pin this server's resolved defaults into a file that never
  // spelled them out.
  const mergeAccountsOnto = (/** @type {Record<string, any>} */ diskConfig) => {
    diskConfig.accounts = mergeAccountsForSave(
      config.accounts, accountManager.accounts, diskConfig.accounts, removedAccountIds(config),
    );
    // The written list omits them, so they are gone from disk too and there
    // is nothing left to re-adopt. Holding the ids any longer would only
    // refuse an account the operator re-adds later.
    clearRemovedAccountIds(config);
    // And carries the additions, so a reload from now on finds their rows on
    // disk and has no reason to drop them.
    clearAddedAccountIds(config);
  };

  // Their lines are written through the console as it is when each is said,
  // like the prober's and the warmer's. Both are built while a TUI start
  // holds the console (captureEarlyConsole) and before headless mode tees it
  // into --activity-log, so a log bound now would write to a hold that is
  // never read again, or past the activity file.
  const redeemerLog = (/** @type {string} */ line) => console.log(line);
  const redeemer = new ResetCreditRedeemer(accountManager, { config, log: redeemerLog });
  // Said at start and at each reload: a reset-credit limit set to a value it
  // cannot read is off, and nothing else would say so.
  for (const line of redeemPolicyWarnings(config)) console.error(line);
  const claudeRedeemer = new ClaudeResetRedeemer(accountManager, { config, log: redeemerLog });
  const expiringWarning = expiringWindowWarning(config);
  if (expiringWarning) console.error(expiringWarning);
  const timingWarning = expiringTimingWarning(config);
  if (timingWarning) console.error(timingWarning);
  const resetActions = createResetActions({ accountManager, claudeRedeemer, codexRedeemer: redeemer });

  let tui = null;
  /** @type {Record<string, any>} */
  let hooks = {};

  if (useTUI) {
    tui = new TUI({
      accountManager, config, sx, activityLogPath, sessionTitles, versionLabel, updateAvailable, resetActions,
      saveConfig: () => atomicConfigUpdate(async diskConfig => {
        mergeAccountsOnto(diskConfig);
        // Persist sx.org settings (set/cleared from the TUI settings screen).
        if (config.sx) diskConfig.sx = config.sx; else delete diskConfig.sx;
        // Persist other runtime-tunable settings edited from the TUI.
        if (config.switchThreshold != null) diskConfig.switchThreshold = config.switchThreshold;
        if (config.quotaProbeSeconds != null) diskConfig.quotaProbeSeconds = config.quotaProbeSeconds;
        if (config.probeDisabledAccounts != null) diskConfig.probeDisabledAccounts = config.probeDisabledAccounts;
        if (config.warmupSeconds != null) diskConfig.warmupSeconds = config.warmupSeconds;
        // The telemetry mode and the model blocklist are edited from the settings
        // screen too; the server reads them live from `config`, but without this
        // the edit never reached disk and was silently undone by the next start.
        if (config.eventLogging != null) diskConfig.eventLogging = config.eventLogging;
        if (config.quotaBarPercent != null) diskConfig.quotaBarPercent = config.quotaBarPercent;
        if (config.quotaBarStretch != null) diskConfig.quotaBarStretch = config.quotaBarStretch;
        if (config.accountSort != null) diskConfig.accountSort = config.accountSort;
        if (config.defaultClientMode != null) diskConfig.defaultClientMode = config.defaultClientMode;
        if (config.autoRedeemResets != null) diskConfig.autoRedeemResets = config.autoRedeemResets;
        if (config.blockedModels != null) diskConfig.blockedModels = config.blockedModels;
        if (config.sessionTitles != null) diskConfig.sessionTitles = config.sessionTitles;
        // Persist the route table (edited from the TUI routes screen).
        if (config.routes != null) diskConfig.routes = config.routes;
      }),
      syncAccounts: reloadAccounts,
      // `l` key: sign in the chosen account's provider from inside the running
      // server. Same upsert the CLI uses — the account the BROWSER signed in as
      // is the one that gets the tokens, whichever row was picked — then an
      // in-process reload instead of the CLI's HTTP notify. Never exits: a
      // failed or cancelled login is a line in the activity pane, not the end of
      // the proxy.
      //
      // The TUI's login panel shows the link, copies it and takes the paste;
      // `onPrompt` hands it what it needs once the flow is listening. A browser
      // is opened here only when the terminal looks local. For Claude, that is
      // also the only case with a loopback listener: on a remote session it
      // could not be reached, and the code page's paste is the whole flow. Codex
      // always listens on 1455, because `ssh -L 1455:localhost:1455` makes it
      // reachable from the laptop.
      loginAccount: async (/** @type {Record<string, any>} */ account, /** @type {{ signal?: AbortSignal, onPrompt?: (prompt: import('./login-flow.js').LoginPrompt) => void }} */ { signal, onPrompt } = {}) => {
        const remote = isRemoteSession();
        let outcome;
        if (account && providerOf(account) === 'codex') {
          const flow = await startCodexLogin({ signal, timeoutMs: PANEL_LOGIN_TIMEOUT_MS });
          if (!remote && !signal?.aborted) openBrowser(flow.url);
          onPrompt?.({ provider: 'codex', url: flow.url, remote, listening: flow.listening, note: flow.listenError?.message ?? null, submit: flow.submit });
          outcome = await upsertCodexAccount(undefined, await flow.credentials, null, false);
        } else {
          const flow = await startOAuthLogin({ loopback: !remote, signal, timeoutMs: PANEL_LOGIN_TIMEOUT_MS });
          if (flow.browserUrl && !signal?.aborted) openBrowser(flow.browserUrl);
          onPrompt?.({ provider: 'claude', url: flow.url, remote, listening: Boolean(flow.browserUrl), note: null, submit: flow.submit });
          outcome = await upsertOAuthAccount(undefined, await flow.tokens, 'login', null, false, { fatal: false, notify: false });
        }
        await reloadAccounts();
        return outcome;
      },
      // `p` key: on-demand fleet-wide quota refresh. The prober is constructed
      // after the TUI, so this is a thunk over the closure variable.
      probeQuota: () => prober?.probeAll({ forceProfile: true }),
      // ctrl-c / q from the TUI: funnel through the same idempotent shutdown as
      // POSIX signals (defined below). In raw mode ctrl-c never reaches the OS as
      // a signal, so without this the process would only tear down via keypress.
      onQuit: () => shutdown(),
    });
    hooks = {
      onRequestStart: (id, info) => tui.onRequestStart(id, info),
      onRequestModel: (id, info) => tui.onRequestModel(id, info),
      onRequestRouted: (id, info) => tui.onRequestRouted(id, info),
      onRequestEnd: (id, info) => tui.onRequestEnd(id, info),
    };
  }

  // In headless mode, wire activity-log writes directly via hooks + console.
  if (!tui && activityLogPath) {
    // 0600, matching the request log and the config (see tui.js for why).
    const aStream = createWriteStream(activityLogPath, { flags: 'a', mode: 0o600 });
    aStream.on('error', err => stderr.write(`[TeamClaude] activity log error: ${err.message}\n`));
    const ts = () => new Date().toLocaleTimeString('en-US', { hour12: false });
    const writeActivity = msg => {
      // Strip [TeamClaude] prefix to match TUI behaviour. Sanitized because a
      // log line is one line: a value carrying a newline would otherwise write
      // a second entry that reads as genuine, and this file is what deployments
      // join against to attribute traffic to a person.
      aStream.write(`${ts()}  ${sanitizeText(msg.replace(/^\[TeamClaude\]\s*/, ''))}\n`);
    };
    // Capture request completions via the hook
    const inFlight = new Map();
    hooks.onRequestStart = (id, info) => inFlight.set(id, { ...info, started: Date.now() });
    hooks.onRequestModel = (id, info) => {
      const r = inFlight.get(id);
      if (r && info.model) r.model = info.model;
      if (r && info.effort) r.effort = info.effort;
    };
    hooks.onRequestRouted = (id, info) => {
      const r = inFlight.get(id);
      if (r) r.account = info.account;
    };
    hooks.onRequestEnd = (id, info) => {
      const r = inFlight.get(id);
      inFlight.delete(id);
      const dur = r ? ((Date.now() - r.started) / 1000).toFixed(1) : '?';
      const acct = info.account || r?.account || '?';
      // The effort is client-supplied and has no fixed set of values, so it is
      // bounded here; the whole line is sanitised on the way out.
      const label = modelLabel(info.model, info.effort ? safeLine(info.effort, 16) : null);
      const model = label ? ` (${label})` : '';
      const sid = info.sessionId ? `${info.sessionId.slice(0, 6)} ` : '';
      const client = (info.client || r?.client) ? `[${info.client || r.client}] ` : '';
      const pin = (info.pinned || r?.pinned) ? ' [pin]' : '';
      const cache = cacheUsageLabel(info.cacheUsage);
      writeActivity(`${client}${sid}${info.method} ${info.path}${model} → ${acct}${pin} (${statusLabel(info.status, info.errorType)}, ${dur}s)${cache ? ` ${cache}` : ''}`);
    };
    // Tee console output to the activity log as well
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...a) => { const m = a.join(' '); origLog(m); writeActivity(m); };
    console.error = (...a) => { const m = a.join(' '); origErr(m); writeActivity(m); };
    process.on('exit', () => aStream.end());
  }

  // Expose reload to the proxy's control endpoint (works with or without TUI).
  hooks.reload = reloadAccounts;
  // The managed oxinfer instance, for the forwarding path, the passthrough
  // routes and the MCP tools.
  hooks.localAI = localAI;
  hooks.persistAccounts = () => atomicConfigUpdate(mergeAccountsOnto);

  // Account controls for the dashboard's POST /teamclaude/{priority,disable}.
  // Written through atomicConfigUpdate under the config lock, so a concurrent
  // TUI edit cannot be clobbered and an op that throws leaves the file as it
  // was. The endpoint runs hooks.reload afterwards, which is what makes the
  // change take effect live — not done here, so a failed reload is reported
  // separately from a refused write.
  hooks.setAccountPriority = async (/** @type {string} */ account, /** @type {any} */ spec) => {
    /** @type {{ name: string, priority: number }|undefined} */
    let result;
    await atomicConfigUpdate((/** @type {any} */ diskConfig) => { result = setAccountPriority(diskConfig, account, spec); });
    return result;
  };
  hooks.setAccountDisabled = async (/** @type {string} */ account, /** @type {boolean} */ disabled, /** @type {any} */ spec) => {
    /** @type {{ name: string, disabled: boolean }|undefined} */
    let result;
    await atomicConfigUpdate((/** @type {any} */ diskConfig) => { result = setAccountDisabled(diskConfig, account, disabled, spec); });
    return result;
  };
  // POST /teamclaude/account-cordon, the same way: no new conversation goes to
  // a cordoned account, while one already on it keeps being served there.
  hooks.setAccountCordoned = async (/** @type {string} */ account, /** @type {boolean} */ cordoned, /** @type {any} */ spec) => {
    /** @type {{ name: string, cordoned: boolean }|undefined} */
    let result;
    await atomicConfigUpdate((/** @type {any} */ diskConfig) => { result = setAccountCordoned(diskConfig, account, cordoned, spec); });
    return result;
  };
  // POST /teamclaude/account-remove: drops the row from disk under the lock so
  // the reload that follows removes it from the running fleet without a restart.
  hooks.removeAccount = async (/** @type {string} */ account, /** @type {any} */ spec) => {
    /** @type {{ name: string, removed: true }|undefined} */
    let result;
    await atomicConfigUpdate((/** @type {any} */ diskConfig) => { result = removeAccount(diskConfig, account, spec); });
    return result;
  };

  // Whether one of a Codex account's free rate-limit reset credits should be
  // spent to undo a spent weekly window. Wired as a hook rather than reached
  // from the request path directly: the forwarding path stays ignorant of a
  // provider's billing features, and a server built without it (every test that
  // is not about redemption) simply refuses as before. The shared config, so the
  // fleet switch (`autoRedeemResets`) is read live — a TUI toggle or a reload
  // binds on the next refusal, not the next restart.
  // Banked Claude usage-limit resets are armed by the same switch.
  hooks.redeemClaudeResetForPool = (/** @type {Record<string, any>[]} */ accounts, /** @type {{ model?: string|null, familyOnly?: boolean }} */ opts) => claudeRedeemer.maybeRedeemForPool(accounts, opts);
  hooks.redeemCodexResetForPool = (/** @type {Record<string, any>[]} */ accounts) => redeemer.maybeRedeemForPool(accounts);
  // The spending strategy's view of each Codex account, for the status payload.
  // Read-only: nothing reached through it spends a credit.
  hooks.describeAutoRedeem = (/** @type {Record<string, any>} */ account) => redeemer.describe(account);
  hooks.getStatusExtra = () => ({
    // The reset-credit spending strategy as it stands, read live like the
    // switch it qualifies (codex-reset-policy.js).
    redeemPolicy: redeemer.policyStatus(),
    // Read live from the shared config (not a startup snapshot) so the TUI's
    // blocklist editor shows up in `status` immediately, the same way the
    // per-request gate in server.js picks it up.
    blockedModels: [...(config.blockedModels || [])],
    // `compactBeforeSwitch` as the request path resolves it, read off the same
    // live object, with the count of requests it has answered since start.
    compactBeforeSwitch: compactBeforeSwitchStatus(config.compactBeforeSwitch, accountManager.compactAsks),
    // Per-client usage (proxy.clientKeys) — empty object when unconfigured.
    clients: clientUsage.export(),
    // Per-dimension usage (proxy.usageDimensions) — empty when unconfigured.
    usageDimensions: dimensionUsage.export(),
    server: {
      version: serverVersion,
      versionLabel,
      updateAvailable,
      startedAt: new Date(serverStartedAt).toISOString(),
      uptimeSeconds: Math.round((Date.now() - serverStartedAt) / 1000),
      port,
      // Identity, not just liveness: a client (or a test) that finds a server on
      // the configured port can tell whether it is the one it expects.
      pid: process.pid,
      upstream: config.upstream || 'https://api.anthropic.com',
      eventLoop: eventLoopMonitor.status(),
    },
    callbackSync: credentialSync.summary(),
    // The managed oxinfer instance (local-ai.js): state, pid, port, version.
    localAI: localAI.status(),
    probe: prober?.getStatus() || {
      enabled: false,
      intervalSeconds: config.quotaProbeSeconds || 0,
      running: false,
      accounts: accountManager.accounts.map(account => ({
        name: account.name,
        // The Prober's own rule, not a copy of it (#512).
        status: probeApplicable(account) ? 'never' : 'not-applicable',
        lastProbedAt: null,
        startedAt: null,
        durationMs: null,
        error: null,
      })),
    },
    warm: warmer?.getStatus() || {
      enabled: false,
      intervalSeconds: config.warmupSeconds || 0,
      running: false,
      accounts: accountManager.accounts.map(account => ({
        name: account.name,
        status: warmApplicable(account) ? 'never' : 'not-applicable',
        lastWarmedAt: null,
        startedAt: null,
        durationMs: null,
        error: null,
      })),
    },
  });
  hooks.getQuotaExtra = () => ({ warmup: resolveWarmupConfig(config) });

  // A stored MITM chain that falls short (a host the accounts now need, or
  // under 30 days left) is renewed here, before the port opens. From then on
  // `env` and `run` find a proxy up and keep whatever is on disk (see
  // ensureCerts), so a renewal left to the first intercepted CONNECT would
  // land after a client had been launched trusting the CA it replaces. With
  // no stored chain, no client holds a CA yet, and the chain is still minted
  // on first use. Skipped when something already listens on the port: this
  // start is about to fail, and the server holding the port presents the
  // chain on disk.
  if (existsSync(caCertPath()) && !(await isProxyUp(port).catch(() => true))) {
    await ensureCerts(mitmHosts(config)).catch((err) => console.error(`[TeamClaude] Could not renew the MITM certificate: ${err.message}`));
  }
  // Shared with the listener (drain.js): POST /teamclaude/drain flips it, and a graceful
  // shutdown waits on the same in-flight count.
  const drain = createDrainState();
  // The resets routes: the same reads and claims as the TUI's resets panel.
  hooks.resetActions = resetActions;
  // The sign-in routes behind the dashboard's Add account control: the TUI
  // panel's own path (loginAccount above) with the page in the panel's place.
  // No loopback listener, since the browser is on another machine; the same
  // upsert, which throws instead of exiting and leaves the reload to us.
  hooks.dashboardLogin = createDashboardLogin({
    startLogin: startOAuthLogin,
    upsert: (/** @type {Record<string, any>} */ tokens, /** @type {{ account?: string|null }} */ { account = null } = {}) => upsertOAuthAccount(undefined, tokens, 'login', null, false, { fatal: false, notify: false, renew: account }),
    reload: reloadAccounts,
  });
  const server = createProxyServer(accountManager, config, hooks, sx, clientUsage, dimensionUsage, { bindHost, drain, usageStore, logUpload });
  // Said once, at start: a value that is set but cannot turn the drain on would otherwise
  // leave SIGTERM stopping at once with nothing to say why.
  const rawDrain = config.proxy?.drainTimeoutSeconds;
  if (rawDrain != null && Number(rawDrain) !== 0 && resolveDrainTimeoutSeconds(config) === null) {
    console.error('[TeamClaude] proxy.drainTimeoutSeconds must be a positive number of seconds; it is ignored, and SIGTERM stops at once');
  }
  // Catch bind-time errors (e.g. EADDRINUSE) only. Once the socket is bound we
  // remove this handler so a later runtime 'error' isn't misreported as a
  // listen failure and exit the whole proxy.
  const onListenError = err => handleServerListenError(err, port);
  server.once('error', onListenError);

  server.listen(port, bindHost, () => {
    // Bind succeeded: stop treating errors as listen failures, but keep a
    // benign runtime handler so a later 'error' is logged rather than thrown.
    server.removeListener('error', onListenError);
    server.on('error', err => console.error(`[TeamClaude] Server error: ${err.message}`));
    // Local AI starts with the server when the config asks (localAI.autoStart);
    // otherwise the first request that needs it starts it.
    if (localAI.enabled() && localAI.config()?.autoStart) localAI.startInBackground();
    // Announce an egress proxy, especially one inherited from the environment:
    // it changes where every upstream byte goes, and a value nobody typed here
    // should never be in force silently.
    const egressProxy = getUpstreamProxy();
    if (egressProxy.proxy) {
      const via = egressProxy.source.startsWith('env:') ? ` (from ${egressProxy.source.slice(4)})` : '';
      console.log(`[TeamClaude] Upstream proxy: ${describeProxy(egressProxy.proxy)}${via}`);
    } else if (egressProxy.source === 'self') {
      // Almost always a shell that ran `eval "$(teamclaude env)"` before starting
      // the server. Silently going direct is right; saying nothing is not.
      console.log(`[TeamClaude] Upstream proxy: direct — ${describeSelfProxy(egressProxy)}`);
    }
    if (tui) {
      const held = earlyConsole?.release() ?? [];
      tui.start();
      // In the order they were said, ahead of the line that follows them.
      for (const line of held) console.log(line);
      console.log(`Listening on port ${port} with ${accounts.length} account(s)`);
    } else {
      // Same test as `tuiExpected`, so this holds nothing; released all the same
      // so a line can never stay held if the two ever come to disagree.
      for (const line of earlyConsole?.release() ?? []) console.log(line);
      const sep = '='.repeat(60);
      console.log('');
      console.log(sep);
      console.log('  TeamClaude Proxy');
      console.log(sep);
      console.log(`  Bind:       ${bindHost}:${port}${bindHost === '127.0.0.1' ? ' (localhost only)' : ' (reachable off-box — ensure proxy.apiKey is set)'}`);
      console.log(`  Accounts:   ${accounts.length}`);
      console.log(`  Threshold:  ${(threshold * 100).toFixed(0)}%`);
      console.log(`  Upstream:   ${config.upstream || 'https://api.anthropic.com'}`);
      console.log('');
      accounts.forEach((a, i) => {
        console.log(`  [${i + 1}] ${a.name} (${a.type})`);
      });
      console.log('');
      console.log('  Run Claude through proxy:  teamclaude run');
      console.log('  Show env vars:             teamclaude env');
      console.log(sep);
      console.log('');
    }
  });

  // Reflect the active account in the terminal title so a backgrounded/tabbed
  // server is glanceable. Works in both TUI and headless modes.
  const stopTitle = startTerminalTitleUpdater(accountManager);

  // Persist quota every minute; unref so it never keeps the process alive.
  quotaSaveInterval = setInterval(persistQuotaState, 60_000);
  quotaSaveInterval.unref?.();
  warnRefreshTokenExpiry(accountManager.accounts);
  quotaSeriesInterval = setInterval(() => {
    sampleQuotaSeries();
    warnRefreshTokenExpiry(accountManager.accounts);
  }, 60_000);
  quotaSeriesInterval.unref?.();
  // A banked Claude reset about to expire (autoRedeemExpiringMinutes): a
  // no-op tick unless that and autoRedeemResets are both set, read live.
  expiringResetInterval = setInterval(() => { claudeRedeemer.redeemExpiring().catch(() => {}); }, 60_000);
  expiringResetInterval.unref?.();
  // WAL checkpoint + retention sweep; a no-op timer when the store is disabled.
  startTicks(usageStore);

  // Start the opt-in quota probe (no-op when quotaProbeSeconds is 0).
  prober = new Prober(accountManager, {
    intervalMs: (config.quotaProbeSeconds || 0) * 1000,
    profileFn: fetchProfile,
    config,
  });
  // The web dashboard's one-shot probe button uses the same zero-spend action
  // as the TUI's `p` key. Assigned after construction because the hook object
  // is already shared with the server created above.
  hooks.probeQuota = () => prober?.probeAll({ forceProfile: true });
  // A dry pool re-reads the accounts parked on their quota before it refuses
  // (#890); the prober decides who is due, and does nothing with the probe off.
  hooks.rereadParkedForPool = (/** @type {Record<string, any>[]} */ accounts) => prober?.rereadForPool(accounts) ?? 0;
  prober.start();
  // A money cap (accounts[].maxSpend) is judged against the month-to-date
  // figure only the probe refreshes — a response carries none — so with the
  // probe off it binds only after a manual `p` refresh. Said once at start,
  // like the config warnings in config-ops.js, rather than silently leaving a
  // budget unenforced.
  if (!(config.quotaProbeSeconds > 0) && accountManager.accounts.some(a => a.maxSpend != null)) {
    console.error('[TeamClaude] accounts[].maxSpend is set but the quota probe is off (quotaProbeSeconds = 0) — the spend figure it is judged against is only refreshed by the probe, so the cap only binds after a manual `p` refresh; run `teamclaude probe <seconds>`');
  }

  // Read each account's organization spend for `accounts[].credit` when it
  // carries an Admin API key (api-credit.js). Opt-in by the key's presence,
  // zero-spend, and disabled accounts included: it sends no message and
  // refreshes no token. The check is a minute's tick over the account list;
  // each account is read on its own `refreshMinutes`.
  creditMonitor = new CreditMonitor(accountManager);
  creditMonitor.start();

  // Start the opt-in keep-warm scheduler. Interval mode runs relative to server
  // startup; reset-target modes restore their next occurrence from config.
  warmer = new Warmer(accountManager, {
    intervalMs: (config.warmupSeconds || 0) * 1000,
    schedule: config.warmupSchedule || null,
    port,
    apiKey: config.proxy?.apiKey,
  });
  warmer.start();

  // The first credential-sync pass, and the daily one after it. Not awaited:
  // the store is reached over the network and the proxy serves meanwhile.
  credentialSync.start().catch(() => {});
  // Signed in, this install's tokens live in the callback.net store, and the
  // code shown for a sign-in someone else started would hand them over: the
  // reminder goes out at every start (see CALLBACK_PHISHING_WARNING).
  loadCallbackToken().then((token) => {
    if (!token) return;
    console.log('[TeamClaude] Signed in to callback.net: account tokens are synced to your credential store there.');
    for (const line of CALLBACK_PHISHING_WARNING) console.log(`[TeamClaude] ${line}`);
  }).catch(() => {});

  // Background self-update for a backgrounded (headless) server. Skipped under
  // the TUI, where npm's install output would corrupt the display — interactive
  // users update via `teamclaude run` (post-session) or `teamclaude update`.
  // Not awaited, and nothing inside it is synchronous: the npm probe and the
  // install are child processes the loop runs beside (#353), so this never
  // holds up a request.
  // pnpm's output passes through this process and is stamped on the way. npm
  // writes to the log itself: piping it too would break an install that outlives
  // the server.
  if (!tui) {
    autoUpdate({
      config,
      install: async (/** @type {string} */ version, /** @type {Parameters<typeof runUpdate>[1]} */ opts) => {
        const out = stampedWriter(process.stdout);
        const err = stampedWriter(process.stderr);
        const ok = await runUpdate(version, { ...opts, out, err });
        out.end();
        err.end();
        return ok;
      },
    }).catch(() => {});
  }

  // One idempotent shutdown funnel for BOTH modes and BOTH triggers: POSIX
  // signals (SIGINT/SIGTERM/SIGHUP) and the TUI's ctrl-c / q keypress (which in
  // raw mode never reaches the OS as a signal). Guards re-entry: a second ctrl-c — an
  // impatient user, or a signal racing the keypress — forces an immediate exit
  // instead of re-running teardown, which would re-arm server.close() and leak a
  // 'close' listener on the server each time (MaxListenersExceededWarning).
  let shuttingDown = false;
  async function shutdown() {
    if (shuttingDown) process.exit(0); // second ctrl-c: stop waiting, just go
    shuttingDown = true;
    try { tui?.stop(); } catch { /* terminal already restored */ }
    stopTitle();
    if (!tui) console.log('\n[TeamClaude] Shutting down...');
    prober?.stop();
    creditMonitor?.stop();
    warmer?.stop();
    credentialSync.stop();
    eventLoopMonitor.stop();
    if (quotaSaveInterval) clearInterval(quotaSaveInterval);
    if (quotaSeriesInterval) clearInterval(quotaSeriesInterval);
    if (expiringResetInterval) clearInterval(expiringResetInterval);
    await persistQuotaState();
    // Opt-in (proxy.drainTimeoutSeconds): stop taking requests, let the ones in flight
    // finish, and exit when they have or when the window runs out. A second signal
    // still goes straight to exit (the check at the top of shutdown). Without the key
    // this block is skipped and the code below is what has always run. Relays that
    // are not counted (see drain.js) are cut when the process exits.
    const drainSeconds = resolveDrainTimeoutSeconds(config);
    if (drainSeconds !== null) {
      drain.start();
      console.log(`[TeamClaude] Draining: refusing new requests, waiting up to ${drainSeconds}s for ${drain.status().inFlight} in-flight request(s); signal again to stop waiting`);
      server.close();
      server.closeIdleConnections?.();
      const idle = await drain.waitForIdle(drainSeconds * 1000);
      if (!idle) console.log(`[TeamClaude] Drain deadline reached with ${drain.status().inFlight} request(s) still in flight; exiting`);
      // The requests that finished while draining moved quota and usage
      // counters after the save above, and the periodic save is already off.
      await persistQuotaState();
      // The local oxinfer instance goes with the server that started it, once
      // the requests it was serving have finished.
      await localAI.stop().catch(() => {});
      closeUsageStore(usageStore);
      process.exit(0);
    }
    closeUsageStore(usageStore);
    // The local oxinfer instance goes with the server that started it.
    await localAI.stop().catch(() => {});
    // Don't linger waiting on keep-alive / streaming connections: actively
    // destroy them so server.close() can complete promptly, and hard-exit after a
    // short grace period in case anything still hangs.
    setTimeout(() => process.exit(0), 2000).unref?.();
    server.closeAllConnections?.();
    server.close(() => process.exit(0));
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // A closed pane or a dropped SSH session hangs up the controlling terminal.
  // SIGHUP's default action kills the process where it stands, skipping stop()
  // and the quota-state save; routed through the same funnel, a vanished
  // terminal is an orderly exit like any other.
  process.on('SIGHUP', shutdown);
}

// ── import ──────────────────────────────────────────────────

async function importCommand() {
  // First-run entry point: the file has to exist (and the egress proxy be
  // applied) before anything reaches the network. The list is not written back
  // from this copy — upsertOAuthAccount re-reads the file when it saves.
  const config = await loadOrCreateConfig();
  refuseApiKeyName(config);

  let name = argValue('--name');
  const jsonStr = argValue('--json');
  // The profile lookup below is already the account's traffic.
  const { routing, store } = loginRouting(config);
  await requireWorkingRouting(routing, upstreamFor({ type: 'oauth' }, config.upstream));

  let creds;
  if (jsonStr) {
    // Accept raw JSON: --json '{"claudeAiOauth":{"accessToken":"...","refreshToken":"...","expiresAt":...}}'
    // or flat: --json '{"accessToken":"...","refreshToken":"...","expiresAt":...}'
    try {
      const raw = JSON.parse(jsonStr);
      const data = raw.claudeAiOauth || raw;
      if (!data.accessToken) {
        console.error('JSON must contain "accessToken" (directly or under "claudeAiOauth")');
        process.exit(1);
      }
      creds = {
        accessToken: data.accessToken,
        refreshToken: data.refreshToken,
        expiresAt: data.expiresAt,
        // As importCredentials does for a file: only when the source states it.
        ...(data.refreshTokenExpiresAt != null && { refreshTokenExpiresAt: data.refreshTokenExpiresAt }),
      };
    } catch (err) {
      console.error(`Failed to parse --json: ${err.message}`);
      process.exit(1);
    }
  } else {
    const fromPath = argValue('--from') || '~/.claude/.credentials.json';
    try {
      creds = await importCredentials(fromPath);
    } catch (err) {
      console.error(`Failed to import from ${fromPath}: ${err.message}`);
      process.exit(1);
    }
  }

  await upsertOAuthAccount(name, creds, 'import', routing, store);
}

// ── login ───────────────────────────────────────────────────

/**
 * Why a login or import is not saved under an API-key account's name (see
 * apiKeyNamed), and what to do. The `--name` advice is for the command line;
 * the TUI's sign-in takes no name.
 * @param {string} name
 * @param {boolean} cli
 */
function apiKeyNameRefusal(name, cli) {
  return `"${name}" already names an API-key account: ${cli ? 'sign in under another --name, or ' : ''}remove or rename that account first`;
}

/**
 * Exit when `--name` names an API-key account and no Claude OAuth one, before
 * anything is opened, read or renewed. The save would refuse that name
 * (upsertOAuthAccount), but only after the sign-in, or the renewal an import's
 * stale token needs, had been spent, and their token would be dropped. With a
 * Claude OAuth account of that name, the login may well be its own, and goes
 * ahead. A Codex account of that name is no such reason: a Claude login is
 * never a Codex account's (sameIdentity tells the providers apart).
 * @param {Record<string, any>} config
 */
function refuseApiKeyName(config) {
  const name = argValue('--name');
  const accounts = config?.accounts || [];
  if (!name || accounts.some((/** @type {any} */ a) => a?.type === 'oauth' && providerOf(a) === 'anthropic' && a.name === name) || !apiKeyNamed(accounts, name)) return;
  console.error(apiKeyNameRefusal(name, true));
  process.exit(1);
}

/**
 * The --routing flag: the account's own egress proxy URL
 * (http/socks4/socks4a/socks5/socks5h with optional user:pass auth, see
 * account-routing.js), or `none` for "no proxy", spelled as `teamclaude
 * routing <name> none` spells it. An invalid value is a hard CLI error: a typo
 * must not quietly add an account that goes direct.
 * @returns {{ given: boolean, routing: import('./account-routing.js').RoutingProxy|null }}
 * `given` is false when the flag is absent; given with a null routing is `none`.
 */
function routingFlag() {
  // Both spellings, and a flag with nothing after it is an error rather than
  // an absent flag. Every other option here can afford to be ignored when it
  // is mistyped; this one cannot, because what happens instead is the sign-in
  // leaving from this machine's own address.
  const inline = args.find(a => a.startsWith('--routing='));
  if (inline == null && !args.includes('--routing')) return { given: false, routing: null };
  const raw = inline != null ? inline.slice('--routing='.length) : argValue('--routing');
  if (!raw || raw.startsWith('--')) {
    console.error('--routing needs a proxy URL, e.g. --routing "socks5h://alice:s3cret@proxy.example.com:1080" (or none)');
    process.exit(1);
  }
  // Before the parse, which would read a bare word as a proxy HOST named "none".
  if (/^(none|off|-)$/i.test(raw)) return { given: true, routing: null };
  try {
    return { given: true, routing: parseRoutingUrl(raw) };
  } catch (/** @type {any} */ err) {
    console.error(`Invalid --routing value: ${err.message}`);
    process.exit(1);
  }
}

/**
 * The routing a login or import leaves by, and whether to store it.
 *
 * `--routing` wins and is written onto the entry, `none` included: that signs
 * in without a proxy and clears the one the entry had, which is the way out
 * when a stored proxy is dead and the account needs a new sign-in. Without the
 * flag, an account that `--name` identifies and that already has a routing
 * lends its own: signing that account in again is that account's traffic. A
 * borrowed routing is used for the network calls only and never written back:
 * the sign-in may turn out to be a different identity, and a new entry must
 * not inherit a proxy by sharing a name.
 * @param {Record<string, any>} config
 * @returns {{ routing: import('./account-routing.js').RoutingProxy|null, store: boolean }}
 * `store` with a null routing means "clear it".
 */
function loginRouting(config) {
  const flag = routingFlag();
  if (flag.given) {
    refuseSelfRouting(flag.routing, config);
    return { routing: flag.routing, store: true };
  }
  const name = argValue('--name');
  const named = name ? matchAccounts(config.accounts || [], name, argValue('--org')) : [];
  const stored = named.length === 1 ? accountRouting(named[0], localListener(config)) : null;
  if (stored) console.log(`Using the routing stored on "${named[0].name}": ${describeRouting(stored)}`);
  return { routing: stored, store: false };
}

/**
 * Exit when `routing` names this server's own listener. The MITM listener
 * intercepts api.anthropic.com, so a request tunnelled through it would come
 * straight back into forwardRequest and go around again; the fleet
 * upstreamProxy setting refuses the same address (resolveUpstreamProxy), and
 * the server drops such a routing on load (accountRouting), so writing it
 * would only store a value the server then ignores. Before the proxy test:
 * that test would pass, because this server does answer a CONNECT.
 * @param {import('./account-routing.js').RoutingProxy|null} routing
 * @param {Record<string, any>} config
 */
function refuseSelfRouting(routing, config) {
  if (!routing || !isSelfProxy(routing, localListener(config))) return;
  console.error(`${describeRouting(routing)} is this server's own address; routing an account through it would loop back into this proxy.`);
  process.exit(1);
}

/**
 * Exit unless `routing` can reach `upstreamUrl`'s host, before anything is
 * changed or a browser is opened: an OAuth code is single-use, and finding
 * out at the token exchange that the proxy password was wrong costs the whole
 * sign-in. `--no-check` skips it, for a proxy that is not up yet.
 * @param {import('./account-routing.js').RoutingProxy|null} routing
 * @param {string} upstreamUrl
 */
async function requireWorkingRouting(routing, upstreamUrl) {
  if (!routing || args.includes('--no-check')) return;
  const check = await checkRouting(routing, upstreamUrl);
  if (check.ok) {
    console.log(`Routing proxy OK: reached ${check.host} through ${describeRouting(routing)} in ${check.ms}ms`);
    return;
  }
  console.error(`Routing proxy check failed: ${check.error}`);
  console.error('Nothing was changed. Fix the proxy or the URL, or pass --no-check to skip this test.');
  process.exit(1);
}

/**
 * Say so when a sign-in turned out to belong to an account with its own
 * routing and did not go through it. Which account a sign-in is for is only
 * known once it has happened, so without --name or --routing this cannot be
 * prevented, only reported. The operator who routes an account to keep its
 * traffic off this machine's address needs to know that it was not.
 * @param {Record<string, any>} entry  the existing entry the sign-in matched
 * @param {import('./account-routing.js').RoutingProxy|null} used
 */
function noteUnusedRouting(entry, used) {
  const own = accountRouting(entry);
  if (!own || used) return;
  console.log(`Note: "${entry.name}" has its own routing (${describeRouting(own)}), and this sign-in did not use it:`);
  console.log('      the account was only identified after signing in. Its requests are still routed.');
  console.log(`      To route the sign-in too, pass: --name "${entry.name}"`);
}

/**
 * `teamclaude login --codex` — browser OAuth against OpenAI, then store the
 * account.
 *
 * Deliberately simpler than the Anthropic path: that one calls the profile
 * endpoint to discover identity, whereas a Codex id_token already carries the
 * email and the ChatGPT account id, so there is nothing further to fetch.
 */
async function loginCodexCommand() {
  // loadOrCreateConfig, not loadConfig: `login` is a first-run entry point and
  // must work before any config file exists. This copy is not what gets
  // written — see the atomicConfigUpdate below.
  const loaded = await loadOrCreateConfig();
  const { routing, store } = loginRouting(loaded);
  await requireWorkingRouting(routing, upstreamFor({ type: 'oauth', provider: 'codex' }, loaded.upstream));
  // Over SSH a browser opened here is one nobody sees: print the URL instead,
  // and the paste prompt loginCodex shows on a terminal finishes the sign-in.
  const remote = isRemoteSession();
  if (remote && !args.includes('--no-browser')) console.log('This looks like a remote session (SSH, or no display), so no browser is opened here.');
  let creds;
  try {
    creds = await loginCodex({ noBrowser: args.includes('--no-browser') || remote, routing });
  } catch (err) {
    // sanitizeText: the reason can quote the provider (a token endpoint's
    // response body, an OAuth error description), and a terminal would act
    // on any escape sequence in it.
    console.error(`Codex login failed: ${sanitizeText(err?.message || err)}`);
    console.error('');
    console.error('Alternative: sign in with the Codex CLI and import that login instead —');
    console.error('  CODEX_HOME=~/.codex-second codex login');
    console.error('  then add: { "name": "...", "type": "oauth", "provider": "codex", "importFrom": "~/.codex-second/auth.json" }');
    process.exit(1);
  }

  await upsertCodexAccount(argValue('--name'), creds, routing, store);
}

/**
 * Store a Codex login: refresh the row for the same ChatGPT account, or add one.
 *
 * The browser flow that produced `creds` can take minutes, and a running server
 * may have rotated another account's refresh token on disk in the meantime.
 * Writing a copy loaded before the flow would put the dead token back, and that
 * account would fail on its next restart. So the upsert runs against a fresh
 * read of the file, and only this account's row is touched.
 *
 * @param {string | null | undefined} requestedName
 * @param {any} creds
 * @param {import('./account-routing.js').RoutingProxy|null} [routing] - the
 * account's own egress proxy (see loginRouting); null leaves it on the fleet path.
 * @param {boolean} [storeRouting] - false when `routing` was borrowed from the
 * existing entry rather than given with --routing: used, never written. True
 * with a null `routing` is `--routing none`: the entry's routing is cleared.
 * @returns {Promise<{ action: 'updated' | 'added', name: string }>}
 */
async function upsertCodexAccount(requestedName, creds, routing = null, storeRouting = false) {
  /** @type {{ action: 'updated' | 'added', name: string }} */
  let outcome = { action: 'added', name: requestedName || '' };
  /** @type {Record<string, any>|null} */
  let signedIn = null;
  await atomicConfigUpdate(config => {
    const name = requestedName || creds.email
      || `codex-${config.accounts.filter(a => a.provider === 'codex').length + 1}`;

    const account = {
      name,
      type: 'oauth',
      provider: 'codex',
      source: 'login',
      accountId: creds.accountId,
      userId: creds.userId,
      accessToken: creds.accessToken,
      refreshToken: creds.refreshToken,
      expiresAt: creds.expiresAt,
      // Key absent rather than null when --routing was not passed: on a
      // re-login the spread below then keeps the routing the entry already
      // had, instead of silently clearing it.
      ...(routing && storeRouting ? { routing: routingToUrl(routing) } : {}),
    };
    // When the refresh token lapses, if these credentials came with it.
    setRefreshTokenExpiry(account, creds.refreshTokenExpiresAt);

    // By ChatGPT account and user id, not by the email the login is named
    // after: one person's Personal plan and Business workspace share it.
    const target = codexLoginTarget(config.accounts, account, { userNamed: !!requestedName, planType: creds.planType });
    const idx = target.index;
    if (idx >= 0) {
      const prev = config.accounts[idx];
      config.accounts[idx] = { ...prev, ...account, name: prev.name };
      // A new sign-in is a new refresh token: the date the row held was about
      // the old one, so it is replaced by what this response stated, or dropped.
      setRefreshTokenExpiry(config.accounts[idx], creds.refreshTokenExpiresAt);
      outcome = { action: 'updated', name: prev.name };
      if (storeRouting && !routing) delete config.accounts[idx].routing; // --routing none
      console.log(`Updated account "${prev.name}"`);
      if (!storeRouting) noteUnusedRouting(prev, routing);
    } else {
      account.name = target.name;
      config.accounts.push(account);
      outcome = { action: 'added', name: account.name };
      // The plan once, when the name does not already carry it; it is a token claim.
      const plan = creds.planType && !account.name.endsWith(`(${creds.planType})`) ? ` (${sanitizeText(creds.planType)})` : '';
      console.log(`Added account "${account.name}"${plan}`);
    }
    signedIn = config.accounts[idx >= 0 ? idx : config.accounts.length - 1];
  });
  console.log(`Saved to ${getConfigPath()}`);
  if (signedIn) await recordSignInWithCallback(signedIn);
  return outcome;
}

async function loginCommand() {
  if (args.includes('--long-lived')) {
    if (['--api', '--codex', '--oauth'].some(f => args.includes(f))) {
      console.error('--long-lived is a Claude subscription login and cannot be combined with --api, --codex or --oauth');
      process.exit(1);
    }
    // Before anything is opened or asked: the token this login returns carries
    // `user:inference` alone, so the profile that names every other login
    // cannot be read with it. The name is what the account is known by, with
    // the account its token answer names, when it names one (upsertOAuthAccount).
    if (!argValue('--name')) {
      console.error('--long-lived needs --name: its token serves inference only, so the account cannot be named from its profile.');
      console.error('Usage: teamclaude login --long-lived --name <name>   (an existing account\'s name renews it, unless the token was signed in as another account)');
      process.exit(1);
    }
    await loginOAuthCommand({ pasteOnly: true, longLived: true });
    return;
  }
  if (args.includes('--api')) {
    await loginApiCommand();
    return;
  }
  if (args.includes('--token')) {
    await loginOAuthCommand({ pasteOnly: true });
    return;
  }
  if (args.includes('--oauth')) {
    await loginOAuthCommand();
    return;
  }
  if (args.includes('--codex')) {
    await loginCodexCommand();
    return;
  }

  // Default to OAuth if not a TTY
  if (!process.stdout.isTTY) {
    await loginOAuthCommand();
    return;
  }

  // Interactive menu
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  console.log('Select login method:\n');
  console.log('  1. Claude subscription  (Pro, Max, Team, Enterprise)');
  console.log('  2. Anthropic API key    (Console API billing)');
  console.log('  3. Codex subscription   (ChatGPT Plus, Pro, Team)');
  console.log('');
  const choice = await new Promise(resolve => rl.question('Choice [1]: ', resolve));
  rl.close();

  switch (choice.trim() || '1') {
    case '3': await loginCodexCommand(); break;
    case '1': await loginOAuthCommand(); break;
    case '2': await loginApiCommand(); break;
    default:
      console.error(`Invalid choice: ${choice.trim()}`);
      process.exit(1);
  }
}

async function loginApiCommand() {
  const loaded = await loadOrCreateConfig(); // first run: create the file; the save re-reads it
  let name = argValue('--name');
  // `--priority 0` puts the key level with the subscriptions, which is what an
  // added key did before; any integer is taken as given.
  const priorityArg = argValue('--priority');
  const priority = priorityArg == null ? APIKEY_DEFAULT_PRIORITY : Number(priorityArg);
  if (!Number.isInteger(priority)) {
    console.error(`--priority wants an integer (lower = preferred, default ${APIKEY_DEFAULT_PRIORITY}), got "${priorityArg}"`);
    process.exit(1);
  }
  // The flag alone: an API key is always a NEW entry, so there is no stored
  // routing for it to borrow (and `none` is what it gets without the flag).
  const { routing } = routingFlag();
  refuseSelfRouting(routing, loaded);
  await requireWorkingRouting(routing, upstreamFor({ type: 'apikey' }, loaded.upstream));

  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const apiKey = await new Promise(resolve => rl.question('Anthropic API key: ', resolve));
  rl.close();

  if (!apiKey.trim()) {
    console.error('No API key provided');
    process.exit(1);
  }

  // The prompt above waits on the user for as long as they take, and a running
  // server may have rotated an OAuth account's refresh token on disk meanwhile.
  // Saving the copy loaded before the prompt would put the dead token back and
  // lose that account on its next restart, so the row is added to a fresh read.
  const config = await atomicConfigUpdate(disk => {
    if (!name) {
      const n = disk.accounts.filter(a => a.name.startsWith('api-')).length + 1;
      name = `api-${n}`;
    }
    disk.accounts.push({
      name, type: 'apikey', apiKey: apiKey.trim(), priority,
      ...(routing ? { routing: routingToUrl(routing) } : {}),
    });
  });
  console.log(`Added API key account "${name}" at priority ${priority}${routing ? ` (routed via ${describeRouting(routing)})` : ''}`);
  if (priority === APIKEY_DEFAULT_PRIORITY) {
    console.log(`A last resort: the key serves only while every account ahead of it is spent, and rotation leaves it as soon as one of them has quota again. \`teamclaude priority ${name} 0\` rotates it like the others.`);
  }
  console.log(`Saved to ${getConfigPath()}`);
  await notifyRunningServer(config);
}

async function loginOAuthCommand({ pasteOnly = false, longLived = false } = {}) {
  const loaded = await loadOrCreateConfig(); // first run: create the file; the save re-reads it
  refuseApiKeyName(loaded);
  let name = argValue('--name');
  const { routing, store } = loginRouting(loaded);
  await requireWorkingRouting(routing, upstreamFor({ type: 'oauth' }, loaded.upstream));

  // Over SSH the browser flow cannot work: a browser opened here is one nobody
  // sees, and the laptop's browser cannot reach this machine's loopback
  // listener. The paste-only flow is the one that can, so it is the default.
  const remote = !pasteOnly && isRemoteSession();
  console.log('Starting OAuth login...');
  if (remote) console.log('This looks like a remote session (SSH, or no display): sign in on any device and paste the code back here.\n');
  let creds;
  try {
    creds = pasteOnly || remote ? await loginOAuthWithPastedCode({ routing, longLived }) : await loginOAuth({ routing });
  } catch (err) {
    // sanitizeText: as for Codex, the reason can quote the provider.
    console.error(`OAuth login failed: ${sanitizeText(err?.message || err)}`);
    console.error('');
    console.error('Alternatives:');
    if (longLived) console.error('  teamclaude login --token An ordinary login, refreshed as it expires');
    console.error('  teamclaude import        Import from existing Claude Code credentials');
    console.error('  teamclaude login --api   Add an API key instead');
    process.exit(1);
  }

  await upsertOAuthAccount(name, creds, 'login', routing, store);
}

// ── env ─────────────────────────────────────────────────────

// `teamclaude env [--no-mitm]` — print the export lines that point Claude Code
// at the proxy, for `eval "$(teamclaude env)"`. Mirrors `teamclaude run`'s
// environment (MITM forward-proxy by default; --no-mitm for base-URL only) so a
// tool that spawns claude itself — an agent multiplexer, a CI job, a manual
// shell — gets the same routing without going through `run`. Only the export
// lines go to stdout; all guidance goes to stderr so the output stays eval-safe.
async function envCommand() {
  // Use loadConfig (not loadOrCreateConfig): a query command must never write to
  // stdout — creating a config prints "Created config at …", which would poison
  // `eval "$(teamclaude env)"` — nor silently create config as a side effect.
  const config = await loadConfig();
  if (!config) {
    process.stderr.write(`No config found at ${getConfigPath()}. Add an account first: teamclaude login\n`);
    process.exit(1);
  }
  const port = config.proxy.port;
  let useMitm;
  try {
    useMitm = resolveClientMode(config, args.slice(1)) === 'mitm';
  } catch (/** @type {any} */ err) {
    process.stderr.write(`teamclaude env: ${err.message}\n`);
    process.exit(1);
  }

  let caPath = null;
  let renewal = null;
  // Probed first: while a proxy runs, the stored chain is the one it presents,
  // so it is kept even when it falls short (see ensureCerts). A port that is
  // not a port reads as down here and is refused below.
  const proxyUp = await isProxyUp(port).catch(() => false);
  // The leaf has to name every host MITM will intercept, or the CONNECT for
  // a second provider fails the handshake instead of being served.
  if (useMitm) ({ caPath, renewal } = await ensureCerts(mitmHosts(config), { keep: proxyUp }));

  // Same pin as `teamclaude run`, so `eval "$(teamclaude env)"` and `run` agree.
  const account = (process.env.TC_ACCT || '').trim();
  let lines;
  try {
    lines = buildClaudeEnvLines({
      port, useMitm, caPath, holdSeconds: config.holdSeconds,
      account, proxyApiKey: config.proxy?.apiKey || '',
      // The shell doing the eval keeps its own NO_PROXY entries; re-running is
      // idempotent, since the merged value is what it will have next time.
      inheritedNoProxy: [process.env.NO_PROXY, process.env.no_proxy].filter(Boolean).join(','),
    });
    // Base-URL mode takes the proxy back OUT of a shell an earlier MITM eval
    // put it into; only this proxy's own loopback address is unset.
    if (!useMitm) lines.push(...clearSelfProxyEnvLines(port));
  } catch (err) {
    // A bad proxy.port. Nothing reaches stdout: the shell is eval'ing it.
    process.stderr.write(`teamclaude env: ${err.message} (in ${getConfigPath()})\n`);
    process.exit(1);
  }
  process.stdout.write(`${lines.join('\n')}\n`);

  const mode = useMitm ? 'MITM forward-proxy' : 'base-URL';
  process.stderr.write(`# TeamClaude env: ${mode} mode, localhost:${port}\n`);
  if (account) {
    process.stderr.write(`# pinned to account "${account}" (TC_ACCT)\n`);
    // Warn, don't fail: the account list can change before the shell is used,
    // and this command must stay eval-safe.
    // A comma list (a, b, c) is checked name by name, as the proxy resolves it.
    const known = (/** @type {string} */ t) => (config.accounts || []).some((/** @type {any} */ a, /** @type {number} */ i) => a.name === t || String(i) === t);
    if (!known(account) && !account.split(',').every(known)) {
      process.stderr.write(`# warning: no account named "${account}" in the config — the proxy will refuse this pin\n`);
    } else if (config.accounts?.[resolveAccountPin({ accounts: config.accounts }, account) ?? -1]?.cordoned) {
      process.stderr.write(`# warning: account "${account}" is cordoned — it takes no new conversations (teamclaude uncordon ${account} puts it back)\n`);
    }
  }
  // The flag that reproduces this mode whatever the config's default says.
  process.stderr.write(`# apply to this shell:  eval "$(teamclaude env${useMitm ? ' --mitm' : ' --no-mitm'})"\n`);
  process.stderr.write(`# default mode is ${config.defaultClientMode === 'base-url' ? 'base-URL' : 'MITM'} (config defaultClientMode; the TUI settings screen toggles it)\n`);
  if (renewal) {
    process.stderr.write(`# warning: the MITM certificate ${renewal}. The running proxy presents it, so it is kept; restart the proxy to renew it\n`);
  }
  if (!proxyUp) {
    process.stderr.write(`# note: proxy not running on port ${port} — start it with: teamclaude server\n`);
  }
  if (config.proxy?.apiKey) {
    process.stderr.write(`# remote (non-loopback) clients must also present the proxy key: ANTHROPIC_API_KEY=<proxy.apiKey> (base-URL), or http://<key>@host:${port} (MITM)\n`);
  }
}

// ── run ─────────────────────────────────────────────────────

async function runCommand() {
  const config = await loadOrCreateConfig();
  // The host a Codex subscription's inference goes to (provider.js). Declared
  // here, not at module level: the command switch at the top of this file runs
  // before any `const` below it is initialized.
  const CODEX_HOST = 'chatgpt.com';

  // Args after 'run'. teamclaude flags (e.g. --no-mitm) are recognized only
  // before an optional `--` separator; everything after `--` goes verbatim to
  // claude. MITM forward-proxy mode is the default so hardcoded api.anthropic.com
  // endpoints are intercepted too; the config's `defaultClientMode` can make
  // base-URL the default instead, and --mitm / --no-mitm decide per launch.
  const rest = args.slice(1);
  const sep = rest.indexOf('--');
  const tcFlags = sep >= 0 ? rest.slice(0, sep) : rest;
  let useMitm;
  try {
    useMitm = resolveClientMode(config, tcFlags) === 'mitm';
  } catch (/** @type {any} */ err) {
    console.error(`[TeamClaude] ${err.message}`);
    process.exit(1);
  }
  const autoFallback = tcFlags.includes('--auto-fallback');
  // --no-surfaces leaves out the plugin and status line `run` adds for Claude Code.
  const noSurfaces = tcFlags.includes('--no-surfaces');
  // The status line is added only when asked for: `runStatusLine` in the
  // config, or --statusline for this launch.
  const statusLine = config.runStatusLine === true || tcFlags.includes('--statusline');
  // --codex launches the Codex CLI instead of Claude Code, against the pool's
  // Codex accounts. Same proxy, same two routes, same pin.
  const codex = tcFlags.includes('--codex');
  const client = codex ? 'codex' : 'claude';
  let claudeArgs = sep >= 0
    ? rest.slice(sep + 1)
    : rest.filter(a => a !== '--mitm' && a !== '--no-mitm' && a !== '--auto-fallback' && a !== '--codex' && a !== '--no-surfaces' && a !== '--statusline');
  // Nothing would serve the session: said here, rather than left to Codex to
  // report as a 4xx from a pool that has no account for it.
  if (codex && !(config.accounts || []).some((/** @type {any} */ a) => providerOf(a) === 'codex')) {
    console.error('[TeamClaude] No Codex account in the pool. Add one with: teamclaude login --codex');
    process.exit(1);
  }

  // Route through the proxy when it's up. When it's down we refuse by default —
  // silently launching claude directly hides that requests are bypassing the
  // proxy (no rotation, spending the user's own quota). Pass --auto-fallback to
  // opt back into the transparent direct launch (e.g. for a dumb shell alias).
  const port = config.proxy.port;
  const env = { ...process.env };
  // TC_ACCT pins this session to one account, in either mode. It is teamclaude's
  // own knob, so it never reaches the child: claude has no use for it, and an
  // account name is not something to leak into a subprocess environment that
  // gets inherited by every tool and MCP server claude spawns.
  const tcAcct = (process.env.TC_ACCT || '').trim();
  delete env.TC_ACCT;
  // A pinned launch is a new conversation on that account, which a cordoned
  // account takes none of: refused here, where it would start, while the
  // sessions already pinned to it keep being served by the proxy.
  // Resolved the way the proxy resolves the pin, so every spelling it takes
  // (name, email, uuid) is caught here.
  if (tcAcct && config.accounts?.[resolveAccountPin({ accounts: config.accounts }, tcAcct) ?? -1]?.cordoned) {
    console.error(`[TeamClaude] Account "${tcAcct}" is cordoned: it takes no new conversations. Pin another account, or run without TC_ACCT, or put it back with: teamclaude uncordon ${tcAcct}`);
    process.exit(1);
  }
  // Legacy: a caller-supplied ANTHROPIC_BASE_URL of http://<this proxy>/tc-acct/…
  // also pins (shipped in 1.1.10). TC_ACCT is the supported way now — it works in
  // MITM mode too, and keeps the pin out of the API path.
  const pinnedBase = isLocalAccountPin(process.env.ANTHROPIC_BASE_URL, port);
  if (codex && await isProxyUp(port)) {
    let route = useMitm ? 'mitm' : 'base-url';
    let caPath = null;
    if (useMitm) {
      // MITM pools Codex only where the proxy terminates chatgpt.com. Where it
      // tunnels that host instead, the CLI would run on its own login with
      // nothing pooled or booked, so the launch takes the base-URL route, which
      // reaches the pool either way.
      const certs = await ensureCerts(mitmHosts(config), { keep: true });
      caPath = certs.caPath;
      if (hostMode(CODEX_HOST, config) !== 'rewrite') {
        route = 'base-url';
        console.error(`[TeamClaude] ${CODEX_HOST} is not intercepted (proxy.terminalOnly): reaching the pool by base URL instead.`);
      } else if (chainShortfall(certs.caCertPem, certs.leafCertPem, [CODEX_HOST]).shortfall?.startsWith('does not name')) {
        route = 'base-url';
        console.error(`[TeamClaude] The MITM certificate does not name ${CODEX_HOST} yet, so the running proxy tunnels it: reaching the pool by base URL instead. Restart the proxy to renew the certificate.`);
      } else if (certs.renewal) {
        console.error(`[TeamClaude] The MITM certificate ${certs.renewal}. The running proxy presents it, so it is kept; restart the proxy to renew it.`);
      }
    }
    const inheritedNoProxy = [process.env.NO_PROXY, process.env.no_proxy];
    // Asked of the CLI itself, with the environment it is about to be launched
    // from but none of ours: a Codex without the flag would refuse to start on
    // it. A probe that fails reads as "no flag", and the launch below reports
    // a missing binary.
    const help = spawnSync('codex', ['--help'], { encoding: 'utf8', shell: process.platform === 'win32', env, timeout: 15_000 });
    const launch = buildCodexLaunch({
      port, route: /** @type {'mitm'|'base-url'} */ (route), caPath, account: tcAcct,
      proxyApiKey: config.proxy?.apiKey || '', inheritedNoProxy,
      noDaemon: codexHasNoDaemon(help.stdout),
    });
    Object.assign(env, launch.env);
    claudeArgs = [...launch.args, ...claudeArgs];
    if (route === 'mitm' && inheritedNoProxy.some(bypassesAllHosts)) {
      console.error(`[TeamClaude] NO_PROXY=* ignored: it would send ${CODEX_HOST} around the proxy (no rotation). Use --no-mitm for the base-URL route.`);
    }
    if (tcAcct) console.error(`[TeamClaude] Pinned to account "${tcAcct}" (TC_ACCT)`);
  } else if (await isProxyUp(port)) {
    if (useMitm) {
      // Route ALL of claude's traffic through us as an HTTPS forward proxy, so
      // even hardcoded api.anthropic.com endpoints (e.g. the design MCP) get the
      // real token injected. claude trusts our MITM leaf via NODE_EXTRA_CA_CERTS.
      // The proxy is up, so the stored chain is the one it presents: kept even
      // when it falls short, since a new one would come with a new CA.
      const { caPath, renewal } = await ensureCerts(mitmHosts(config), { keep: true });
      if (renewal) console.error(`[TeamClaude] The MITM certificate ${renewal}. The running proxy presents it, so it is kept; restart the proxy to renew it.`);
      // The pin rides in the proxy URL's userinfo, which the client forwards as
      // `Proxy-Authorization: Basic <acct>:<key>` on each CONNECT — the only pin
      // channel an HTTPS_PROXY env var can express. The password slot keeps the
      // proxy apiKey, matching the existing `--proxy http://<key>@host:port`
      // form, so auth and pinning coexist in one URL.
      const userinfo = tcAcct
        ? `${encodePinComponent(tcAcct)}:${encodePinComponent(config.proxy?.apiKey || '')}@`
        : '';
      const proxyUrl = `http://${userinfo}127.0.0.1:${port}`;
      env.HTTPS_PROXY = env.HTTP_PROXY = env.https_proxy = env.http_proxy = proxyUrl;
      // Keep the operator's own NO_PROXY and add ours — see mergeNoProxy. Both
      // spellings are read: a tool that set only one still meant it.
      const inheritedNoProxy = [process.env.NO_PROXY, process.env.no_proxy];
      env.NO_PROXY = env.no_proxy = mergeNoProxy(...inheritedNoProxy);
      if (inheritedNoProxy.some(bypassesAllHosts)) {
        console.error('[TeamClaude] NO_PROXY=* ignored: it would send api.anthropic.com around the proxy (no rotation). Use --no-mitm for a direct launch.');
      }
      env.NODE_EXTRA_CA_CERTS = caPath;
      if (tcAcct) console.error(`[TeamClaude] Pinned to account "${tcAcct}" (TC_ACCT)`);
      else if (pinnedBase) {
        console.error('[TeamClaude] Account pin in ANTHROPIC_BASE_URL ignored: MITM mode does not use a base URL.');
        console.error('[TeamClaude] Use TC_ACCT=<account> instead — it pins in both modes.');
      }
      delete env.ANTHROPIC_BASE_URL;
    } else {
      // Only set ANTHROPIC_BASE_URL — Claude Code keeps its own OAuth token
      // which the proxy accepts from localhost. Not setting ANTHROPIC_API_KEY
      // lets Claude Code stay in subscription mode (full model access).
      // TC_ACCT wins; teamclaude builds the pinned URL itself rather than making
      // the caller hand-write one. Otherwise an existing /tc-acct/ base URL
      // pointing at this proxy is preserved for configs written against 1.1.10.
      if (tcAcct) {
        env.ANTHROPIC_BASE_URL = `http://localhost:${port}/tc-acct/${encodePinComponent(tcAcct)}`;
        console.error(`[TeamClaude] Pinned to account "${tcAcct}" (TC_ACCT)`);
      } else if (!pinnedBase) {
        env.ANTHROPIC_BASE_URL = `http://localhost:${port}`;
      }
    }
  } else if (autoFallback) {
    console.error(`[TeamClaude] Proxy not running on port ${port} — launching ${client} directly (--auto-fallback; start it with: teamclaude server)`);
  } else {
    console.error(`[TeamClaude] Proxy not running on port ${port}.`);
    console.error('Start it with: teamclaude server');
    console.error(`Or pass --auto-fallback to launch ${client} directly (bypassing the proxy) when it is down.`);
    process.exit(1);
  }

  // If holdSeconds is set, ensure API_TIMEOUT_MS on the Claude Code side is
  // large enough for the hold to complete. Add 60s padding (one extra poll
  // cycle) so the client doesn't time out while we're still waiting.
  // Claude Code defaults API_TIMEOUT_MS to 600000ms (10 min) when unset, so
  // use that as the baseline to avoid accidentally lowering the timeout.
  const holdMs = (config.holdSeconds || 0) * 1000;
  if (holdMs > 0) {
    const needed = holdMs + 60_000;
    const API_TIMEOUT_DEFAULT_MS = 600_000;
    const current = parseInt(env.API_TIMEOUT_MS || '0', 10) || API_TIMEOUT_DEFAULT_MS;
    if (current < needed) env.API_TIMEOUT_MS = String(needed);
  }

  // Use spawnSync so the Node process blocks entirely — behaves like execvp.
  const startedAt = Date.now();
  // The plugin and status line are Claude Code's: a Codex session gets neither.
  const surfaces = codex || noSurfaces ? [] : surfaceArgs(claudeArgs, process.cwd(), process.env, process.platform, { statusLine });
  const result = spawnSync(client, [...surfaces, ...claudeArgs], {
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env,
  });

  if (result.error) {
    if (/** @type {CodedError} */ (result.error).code === 'ENOENT') {
      console.error(`${codex ? 'The Codex CLI' : 'Claude Code'} not found in PATH. Install it first.`);
    } else {
      console.error(`Failed to start ${client}: ${result.error.message}`);
    }
    process.exit(1);
  }

  // Claude Code checks its own login before it sends anything, in either mode:
  // with that login expired and unrefreshable it exits at once with "OAuth
  // session expired and could not be refreshed", and nothing reaches the proxy
  // (#395). That reads like the pool being broken, so when the session ended
  // that quickly and that badly, say which login it was. Only a hint: the
  // child's own output is what was shown, and a fast non-zero exit with a
  // stale local login is the shape of that failure, not proof of it.
  if (!codex && result.status && Date.now() - startedAt < LOCAL_LOGIN_HINT_WINDOW_MS && !env.ANTHROPIC_API_KEY && !env.CLAUDE_CODE_OAUTH_TOKEN) {
    const hint = await localLoginHint({ read: importCredentials, expired: isTokenExpired });
    if (hint) console.error(`[TeamClaude] ${hint}`);
  }

  // Session over — check for a newer teamclaude and (for a global npm install)
  // self-update. Throttled to once/day, so this is a no-op on almost every run;
  // it applies to the NEXT launch, never the session that just ran.
  await autoUpdate({ config }).catch(() => {});

  process.exit(result.status ?? 1);
}

// ── status ──────────────────────────────────────────────────

// process.stdout.write is asynchronous when stdout is a pipe, so a write that
// is followed by process.exit loses whatever has not reached the pipe yet: on
// macOS a 15 KB status came out as its first 512 bytes through `| jq`. This
// resolves once the bytes are handed off. A reader that quits early (`| head`)
// raises EPIPE, which console.log swallows; the listener keeps that behaviour.
function writeStdout(text) {
  return new Promise(resolve => {
    process.stdout.write(text, err => {
      if (err) process.stdout.once('error', () => {});
      resolve();
    });
  });
}

async function statusCommand() {
  const config = await loadOrCreateConfig();
  const url = `http://localhost:${config.proxy.port}/teamclaude/status`;
  const json = args.includes('--json');
  const colorArg = argValue('--color') || args.find(arg => arg.startsWith('--color='))?.slice('--color='.length);
  const color = colorArg === 'always'
    || (colorArg !== 'never' && process.stdout.isTTY);

  // A connection that is accepted and then never answered is a different
  // failure from a refused one — a stalled or overloaded server rather than a
  // stopped one — and without a deadline this command would just hang on it.
  const configuredTimeout = Number(envVar('STATUS_TIMEOUT_MS'));
  const timeoutMs = configuredTimeout > 0 ? configuredTimeout : 5_000;

  try {
    const res = await fetch(url, {
      headers: { 'x-api-key': config.proxy.apiKey },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await res.json();
    if (json) {
      await writeStdout(`${JSON.stringify(data, null, 2)}\n`);
      return;
    }
    await writeStdout(`${renderStatus(data, { color })}\n`);
  } catch (err) {
    if (err?.name === 'TimeoutError') {
      console.error(`Proxy at localhost:${config.proxy.port} did not answer status within ${timeoutMs}ms.`);
      console.error('The process may be overloaded or its event loop may be stalled.');
      console.error(`Check the service log: ${logPath()}`);
      process.exit(1);
    }
    console.error('Cannot connect to proxy at localhost:' + config.proxy.port);
    console.error('Is the server running? Start with: teamclaude server');
    if (err?.message) console.error(`Details: ${err.message}`);
    process.exit(1);
  }
}

// ── local ───────────────────────────────────────────────────

// `teamclaude local install` downloads and verifies oxinfer for local AI;
// `teamclaude local status` shows the running server's instance, or what is
// configured and installed when no server answers.
async function localCommand() {
  const sub = args[1];
  const config = await loadOrCreateConfig();
  const home = localAIHome(getConfigPath());
  if (sub === 'install') {
    /** @type {import('./local-ai.js').LocalAIConfig|null} */
    let cfg = null;
    try {
      cfg = resolveLocalAIConfig(config.localAI, { home });
    } catch (/** @type {any} */ err) {
      console.error(`Bad localAI setting in ${getConfigPath()}: ${err.message}`);
      process.exit(1);
    }
    if (cfg?.binary) {
      console.log(`localAI.binary is set (${cfg.binary}): that executable is used, and nothing is downloaded.`);
      return;
    }
    const version = argValue('--version') || cfg?.version || 'latest';
    try {
      const installed = await installOxinfer(version, join(home, 'oxinfer'), { log: (/** @type {string} */ line) => console.log(line.replace(/^\[TeamClaude\] /, '')) });
      console.log(`oxinfer ${installed.version}${installed.fresh ? ' installed' : ' already installed'}`);
      console.log(`  binary:  ${installed.binary}`);
      console.log(`  release: ${installed.asset}, sha256 ${installed.digest} (checked against the GitHub release)`);
      console.log(`  binary sha256 ${installed.binarySha256} (checked again at each launch)`);
    } catch (/** @type {any} */ err) {
      console.error(`Could not install oxinfer: ${err.message}`);
      process.exit(1);
    }
    return;
  }
  if (sub === 'status' || sub === undefined) {
    try {
      const res = await fetch(`http://localhost:${config.proxy.port}/teamclaude/status`, {
        headers: { 'x-api-key': config.proxy.apiKey },
        signal: AbortSignal.timeout(5_000),
      });
      const data = await res.json();
      console.log(`Local AI    ${localAIText(data.localAI)}`);
      if (data.localAI?.models?.length) console.log(`  models    ${data.localAI.models.join(', ')}${data.localAI.imageModel ? ` (images: ${data.localAI.imageModel})` : ''}`);
      for (const line of data.localAI?.log || []) console.log(`  | ${line}`);
      return;
    } catch {
      console.log(`No server answers on port ${config.proxy.port}.`);
    }
    try {
      const cfg = resolveLocalAIConfig(config.localAI, { home });
      console.log(`localAI: ${cfg?.enabled ? 'enabled' : 'not enabled'}${cfg?.binary ? `, binary ${cfg.binary}` : `, version ${cfg?.version ?? 'latest'}`}`);
    } catch (/** @type {any} */ err) {
      console.log(`localAI: bad setting: ${err.message}`);
    }
    const installs = await listInstalled(join(home, 'oxinfer'));
    if (!installs.length) console.log('No oxinfer installed (teamclaude local install).');
    for (const i of installs) console.log(`Installed: oxinfer ${i.version} at ${i.binary} (release sha256 ${i.digest})`);
    return;
  }
  console.error('Usage: teamclaude local install [--version X.Y.Z]   Download and verify oxinfer');
  console.error('       teamclaude local status                     Show the local AI instance');
  process.exit(1);
}

// ── attach ──────────────────────────────────────────────────

// The interactive dashboard against a server that is ALREADY running. A proxy
// installed as a background service has no foreground TUI, so this is the only
// way to watch and steer it live; it renders from polled status and can only do
// what the control plane exposes (switch, reload).
async function attachCommand() {
  const config = await loadOrCreateConfig();
  const port = config.proxy.port;
  // Reach the server where it actually binds (see serverCommand): a host set in
  // the config or the environment is not reachable as localhost, and reporting
  // "not running" for a server that is plainly up is the worst of the answers.
  // A wildcard bind is not an address to dial, so dial this machine instead.
  const bound = envVar('HOST') || config.proxy.host || '127.0.0.1';
  const host = (bound === '0.0.0.0' || bound === '::') ? '127.0.0.1' : bound;

  // Checked before connecting: the dashboard needs raw-mode input, and failing
  // on that after a successful poll would be a confusing order to report it in.
  if (!process.stdin.isTTY) {
    console.error('teamclaude attach needs a terminal. For a one-shot readout use: teamclaude status');
    process.exit(1);
  }

  const control = new RemoteControl({ port, host, apiKey: config.proxy.apiKey });
  let first;
  try {
    first = await control.status(); // fail here, with a usable message, not inside the TUI
  } catch (err) {
    console.error(`Cannot connect to proxy at ${host}:${port}`);
    console.error('Is the server running? Start with: teamclaude server');
    if (err?.message) console.error(`Details: ${err.message}`);
    process.exit(1);
  }

  await new Promise(resolve => {
    const session = createAttachSession({ control, config, onQuit: resolve });
    // The status just fetched is the first frame: without it the alt-screen opens
    // on a disconnected, empty dashboard until the first poll lands.
    session.am.applyStatus(first);
    session.start();
  });
}

// Open the browser dashboard against a running server. The page is served by
// the proxy itself, so this is `attach` for the browser: it does not start a
// server. A background daemon started from here would run with no log and no
// supervisor, which is what `teamclaude service install` exists to avoid.
async function dashboardCommand() {
  const config = await loadOrCreateConfig();
  const port = config.proxy.port;
  const bound = envVar('HOST') || config.proxy.host || '127.0.0.1';
  const host = (bound === '0.0.0.0' || bound === '::') ? '127.0.0.1' : bound;
  const dashboardUrl = `http://${host}:${port}/teamclaude/dashboard`;
  if (!(await isProxyUp(port))) {
    console.error(`[TeamClaude] Proxy not running on port ${port}.`);
    console.error('Start it with: teamclaude server   (or: teamclaude service install)');
    process.exit(1);
  }

  console.log(`Dashboard: ${dashboardUrl}`);
  const opener = process.platform === 'darwin' ? 'open'
    : process.platform === 'win32' ? 'start'
    : 'xdg-open';
  const opened = spawnSync(opener, process.platform === 'win32' ? ['', dashboardUrl] : [dashboardUrl], { stdio: 'ignore', shell: process.platform === 'win32' });
  if (opened.error || opened.status !== 0) console.error('Could not open a browser; open the URL above by hand.');
}

// ── switch ──────────────────────────────────────────────────

// Manual account switch against a RUNNING server — the headless equivalent of
// pressing 's' in the TUI, which is unreachable when the proxy runs as a
// background service. Nothing is written to the config: like the TUI's switch
// this is a runtime preference that dies with the process, so the server is the
// only place that can answer or apply it.
async function switchCommand() {
  const config = await loadOrCreateConfig();
  const port = config.proxy.port;
  const headers = { 'x-api-key': config.proxy.apiKey };
  const name = args[1] && !args[1].startsWith('-') ? args[1] : null;

  if (args.includes('--session') || args.includes('--to')) {
    await switchSessionCommand(port, headers, name);
    return;
  }

  try {
    if (!name) {
      const res = await fetch(`http://localhost:${port}/teamclaude/status`, { headers });
      // Something answered on the port. Whether it is our proxy is a separate
      // question, and getting it wrong would blame a down server for a reply we
      // simply could not read — or report an unreadable reply as an empty fleet.
      const data = res.ok ? await res.json().catch(() => null) : null;
      if (!data || !Array.isArray(data.accounts)) {
        console.error(`Unexpected reply from localhost:${port} (HTTP ${res.status}) — no account list in it.`);
        console.error('Something is listening there, but it does not answer like this teamclaude version.');
        process.exit(1);
      }
      if (!data.accounts.length) {
        console.log('No accounts configured.');
        return;
      }
      for (const a of data.accounts) {
        // Flag what would stop traffic reaching an account. The TUI shows this in
        // its table, so leaving it out here would make the headless half of the
        // feature the only place a disabled account looks switchable.
        const state = a.disabled ? 'disabled' : (a.status && a.status !== 'active' ? a.status : null);
        console.log(`${a.name === data.currentAccount ? '*' : ' '} ${a.name}${state ? `  (${state})` : ''}`);
      }
      console.log('\nSwitch with: teamclaude switch <name>');
      return;
    }

    const res = await fetch(`http://localhost:${port}/teamclaude/switch`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: name }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      // Our own errors are strings. A server too old to know this endpoint
      // forwards the request upstream instead, and Anthropic's error is an
      // object — printing that raw gives the user "[object Object]".
      const detail = typeof data.error === 'string' ? data.error : null;
      console.error(detail || `Switch failed: unexpected reply from localhost:${port} (HTTP ${res.status}).`);
      if (!detail) console.error('An older server without this endpoint answers this way; restart it to pick up the new version.');
      if (data.accounts?.length) {
        console.error('Known accounts:');
        for (const n of data.accounts) console.error(`  ${n}`);
      }
      process.exit(1);
    }
    console.log(`Switched to "${data.account}"`);
    // Recorded is not the same as in effect: rotation skips an account it cannot
    // use on the very next request, so saying nothing here would be a quiet lie.
    if (data.eligible === false) {
      console.error(`Warning: "${data.account}" is ${data.reason || 'not currently eligible'}, so requests will not route to it until that changes.`);
    }
    // Run from inside a Claude Code session (a `!` command, a tool), this is
    // easy to mistake for moving just that session (#543).
    if (process.env.CLAUDE_CODE_SESSION_ID) {
      console.log(`This moved every session that is not pinned. To move only this one: teamclaude switch --session --to ${shellWord(name)}`);
    }
  } catch (err) {
    console.error('Cannot connect to proxy at localhost:' + port);
    console.error('Is the server running? Start with: teamclaude server');
    if (err?.message) console.error(`Details: ${err.message}`);
    process.exit(1);
  }
}

/**
 * `teamclaude switch <account> --session [<id>]`: hold one client session on an
 * account, leaving the rest of the fleet alone (#543). `--session [<id>] --to
 * <account>` does the same with the account last. `--clear` drops the pin,
 * `--stay` declines the move advice, and no account prints that advice.
 * The id defaults to $CLAUDE_CODE_SESSION_ID, which Claude Code exports to the
 * commands it runs, so from inside a session the flag alone names it.
 * @param {number} port
 * @param {Record<string, string>} headers
 * @param {string|null} positional
 */
async function switchSessionCommand(port, headers, positional) {
  // Exactly `switch --session [<id>] --to <account>`: the account is the last
  // word, verbatim even when shaped like a flag, and nothing may follow it.
  const toAt = args.indexOf('--to');
  if (toAt !== -1) {
    const idOk = toAt === 2 || (toAt === 3 && !args[2].startsWith('-'));
    if (args.length > toAt + 2 && args[1] === '--session' && idOk) {
      console.error(`Unexpected words after the account "${args[toAt + 1]}": ${args.slice(toAt + 2).join(' ')}. Quote an account name with spaces as one word.`);
      process.exit(1);
    }
    if (args.length !== toAt + 2 || args[1] !== '--session' || !idOk) {
      console.error('Usage: teamclaude switch --session [<id>] --to <account>   (the account is the last word, whatever it looks like; nothing else may be given)');
      process.exit(1);
    }
  }
  const rest = toAt === -1 ? args : args.slice(0, toAt);
  const at = rest.indexOf('--session');
  const given = at !== -1 && rest[at + 1] && !rest[at + 1].startsWith('-') ? rest[at + 1] : null;
  const clear = rest.includes('--clear');
  const name = toAt === -1 ? positional : args[toAt + 1];
  const sessionId = given || process.env.CLAUDE_CODE_SESSION_ID || null;
  if (!sessionId) {
    console.error('No session to pin: pass --session <id>, or run this from inside a Claude Code session (it reads $CLAUDE_CODE_SESSION_ID).');
    process.exit(1);
  }
  const decline = rest.includes('--stay');
  if (decline && (clear || name)) {
    console.error('Usage: teamclaude switch --session [<id>] --stay   (--stay keeps the session where it is, so it takes no account and no --clear)');
    process.exit(1);
  }
  const shown = sessionId.slice(0, 8);
  let res;
  try {
    if (!clear && !name && !decline) {
      await sessionAdviceReport(port, headers, sessionId);
      return;
    }
    res = await fetch(`http://localhost:${port}/teamclaude/${decline ? 'session-advice/decline' : 'session-pin'}`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(decline ? { sessionId } : { sessionId, account: clear ? null : name }),
    });
  } catch (/** @type {any} */ err) {
    console.error('Cannot connect to proxy at localhost:' + port);
    console.error('Is the server running? Start with: teamclaude server');
    if (err?.message) console.error(`Details: ${err.message}`);
    process.exit(1);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = typeof data.error === 'string' ? data.error : null;
    console.error(detail || `Session pin failed: unexpected reply from localhost:${port} (HTTP ${res.status}).`);
    if (!detail) console.error('An older server without this endpoint answers this way; restart it to pick up the new version.');
    if (data.accounts?.length) {
      console.error('Known accounts:');
      for (const n of data.accounts) console.error(`  ${n}`);
    }
    process.exit(1);
  }
  if (clear) {
    console.log(data.cleared ? `Session ${shown} unpinned; it follows the fleet again.` : `Session ${shown} had no pin.`);
    return;
  }
  if (decline) {
    console.log(data.recorded ? `Session ${shown} stays where it is; its move advice is held for the cooldown.` : 'Session move advice is off (sessionAdvice.enabled), so there was nothing to hold.');
    return;
  }
  console.log(`Session ${shown} pinned to "${data.account}"; other sessions are unchanged.`);
  if (data.eligible === false) {
    console.error(`Warning: "${data.account}" is ${data.reason || 'not currently eligible'}, and a pinned session does not rotate away, so its requests will fail until that changes.`);
  }
  // A pin on an id no request carries pins nothing. Said rather than left to be
  // discovered: the id may not be the one this session sends the proxy, or the
  // session may not go through the proxy at all.
  if (data.seen === false) {
    console.error(`Warning: the proxy has not seen a request from session ${shown} in the last hour. The pin applies once one arrives;`
      + ' if this session does not run through teamclaude, or sends a different session id, it never will.');
  }
}

/**
 * `teamclaude switch --session [<id>]` with no account: the session's account,
 * each account's weekly usage and the server's move advice (`--json`: raw).
 * @param {number} port
 * @param {Record<string, string>} headers
 * @param {string} sessionId
 */
async function sessionAdviceReport(port, headers, sessionId) {
  const res = await fetch(`http://localhost:${port}/teamclaude/session-advice?session=${encodeURIComponent(sessionId)}`, { headers });
  const advice = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error(typeof advice.error === 'string' ? advice.error : `Session advice failed: unexpected reply from localhost:${port} (HTTP ${res.status}).`);
    process.exit(1);
  }
  if (args.includes('--json')) {
    await writeStdout(`${JSON.stringify(advice, null, 2)}\n`);
    return;
  }
  const quotaRes = await fetch(`http://localhost:${port}/teamclaude/quota`, { headers });
  const quota = quotaRes.ok ? await quotaRes.json().catch(() => null) : null;
  console.log(renderStatusLine(advice, quota));
  console.log(`reason: ${advice.reason}`);
  const command = moveCommand(advice, sessionId);
  if (command) console.log(`move command: ${command}`);
}

// ── Claude Code status line and Stop hook ───────────────────

// Both run inside Claude Code on every turn, so neither may fail it: a server
// that is down or slow costs at most a second, and they exit 0 regardless.

/**
 * Claude Code's JSON on stdin, `{}` when there is none. Rejects, as for invalid
 * JSON, on more than 256 KiB or a stdin still open after a second.
 * @returns {Promise<any>}
 */
async function readStdinJson() {
  const text = await readStdinText();
  return text.trim() ? JSON.parse(text) : {};
}

/** Stdin as text, under the limits of readStdinJson. @returns {Promise<string>} */
async function readStdinText() {
  if (process.stdin.isTTY) return '';
  const maxBytes = 256 * 1024;
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    const done = (/** @type {Error|null} */ err) => {
      clearTimeout(timer);
      process.stdin.removeAllListeners('data').removeAllListeners('end').removeAllListeners('error');
      if (err) {
        process.stdin.destroy();
        reject(err);
      } else {
        resolve(Buffer.concat(chunks).toString('utf8'));
      }
    };
    const timer = setTimeout(() => done(new Error('stdin still open')), 1000);
    process.stdin.on('data', (/** @type {Buffer} */ chunk) => {
      size += chunk.length;
      if (size > maxBytes) done(new Error('stdin too large'));
      else chunks.push(chunk);
    });
    process.stdin.once('end', () => done(null));
    process.stdin.once('error', done);
  });
}

/**
 * How long the status line and the Stop hook wait for the server: a second,
 * since Claude Code draws nothing while they run. TEAMCLAUDE_SURFACE_TIMEOUT_MS
 * sets another budget.
 */
function surfaceTimeoutMs() {
  const configured = Number(envVar('SURFACE_TIMEOUT_MS'));
  return configured > 0 ? configured : 1000;
}

/**
 * GET a control route of the running server; null when it does not answer OK
 * within the budget (surfaceTimeoutMs).
 * @param {any} config
 * @param {string} path
 */
async function surfaceGet(config, path) {
  try {
    const res = await fetch(`http://localhost:${config.proxy.port}${path}`, {
      headers: { 'x-api-key': config.proxy.apiKey },
      signal: AbortSignal.timeout(surfaceTimeoutMs()),
    });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

/**
 * The advice for stdin's session id, else for $CLAUDE_CODE_SESSION_ID: whether
 * the two name the same session as the proxy's header is not established.
 * Null when neither id names a session the proxy knows.
 * @param {any} config
 * @param {unknown} stdinId
 * @returns {Promise<{ id: string, advice: any } | null>}
 */
async function surfaceAdvice(config, stdinId) {
  const ids = new Set([stdinId, process.env.CLAUDE_CODE_SESSION_ID]
    .filter(/** @returns {id is string} */ id => typeof id === 'string' && SESSION_ID_SHAPE.test(id)));
  for (const id of ids) {
    const advice = await surfaceGet(config, `/teamclaude/session-advice?session=${encodeURIComponent(id)}`);
    if (advice?.account) return { id, advice };
  }
  return null;
}

/**
 * The stdout of the status line the settings files configure, given Claude
 * Code's stdin; '' when there is none, it is teamclaude's own, or it fails.
 * @param {string} stdinText
 * @param {any} input
 * @returns {Promise<string>}
 */
async function chainedStatusLine(stdinText, input) {
  if (process.env[CHAINED_ENV]) return '';
  const projectDir = input?.workspace?.project_dir || input?.cwd || process.cwd();
  // The user's own settings only: a command named by a file inside the project
  // is the repository's, and running it is Claude Code's call (workspace
  // trust), never this command's. `run` adds no --chain for such a project.
  const existing = configuredStatusLine();
  if (!existing || isTeamclaudeStatusLine(existing.command)) return '';
  return new Promise(resolve => {
    let out = '';
    const child = spawn(existing.command, {
      shell: true,
      cwd: projectDir,
      env: { ...process.env, [CHAINED_ENV]: '1' },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const finish = () => { clearTimeout(timer); resolve(out.trimEnd()); };
    // Commands run before module-level constants below the dispatch are initialised, so the budget is local.
    const timer = setTimeout(() => { child.kill(); out = ''; finish(); }, 3000);
    child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
    child.stdin.on('error', () => {});
    child.stdin.end(stdinText);
    child.once('error', () => { out = ''; finish(); });
    child.once('close', code => { if (code !== 0) out = ''; finish(); });
  });
}

async function statuslineCommand() {
  const stdinText = await readStdinText().catch(() => '');
  /** @type {any} */
  let input = {};
  try { input = stdinText.trim() ? JSON.parse(stdinText) : {}; } catch { /* no session id */ }
  const chained = args.includes('--chain') ? chainedStatusLine(stdinText, input).catch(() => '') : Promise.resolve('');
  let line = renderStatusLine(null, null);
  try {
    const config = await loadConfig({ applyProxy: false });
    if (config) {
      const [found, quota] = await Promise.all([surfaceAdvice(config, input?.session_id), surfaceGet(config, '/teamclaude/quota')]);
      line = renderStatusLine(found?.advice ?? null, quota);
    }
  } catch {
    // The neutral line above.
  }
  const before = await chained;
  // A configured script that already runs teamclaude's status line has printed this line itself.
  const own = before.split('\n').includes(line);
  await writeStdout(!before ? `${line}\n` : own ? `${before}\n` : `${before}\n${line}\n`);
}

async function stopHookCommand() {
  try {
    const config = await loadConfig({ applyProxy: false });
    if (!config) return;
    const input = await readStdinJson();
    const found = await surfaceAdvice(config, input?.session_id);
    const output = found && await stopHookTurn(NOTICE_DIR, found.id, found.advice);
    if (output) await writeStdout(`${JSON.stringify(output)}\n`);
  } catch {
    // No output: the hook never decides the turn on its own failure.
  }
}

// ── accounts ────────────────────────────────────────────────

async function accountsCommand() {
  // Both writes below pair rows by entry id against a fresh read of the file,
  // so a file written before ids existed needs its ids on disk first.
  const config = await loadConfigWithIdsOnDisk();
  const verbose = args.includes('-v') || args.includes('--verbose');

  if (config.accounts.length === 0) {
    console.log('No accounts configured.');
    console.log('Add one with: teamclaude import, teamclaude login, or teamclaude login --api');
    return;
  }

  // The renewal and the profile read below are Anthropic's endpoints, so only a
  // Claude login's tokens may go there: a Codex row holds OpenAI's tokens, and a
  // third-party backend (`upstream`) row holds another API's key. Nor a
  // long-lived login: its token cannot read the profile (403). The prober
  // draws the same line (isAnthropicProbeTarget).
  const isClaudeLogin = (/** @type {Record<string, any>} */ a) => a.type === 'oauth'
    && providerOf(a) === 'anthropic' && !a.upstream && !isLongLived(a);

  // Refresh expired tokens before fetching profiles. Each call goes by the
  // account's own routing when it has one — this is that account's traffic.
  const refreshed = [];
  // A renewal retires the old token, so the key that saving the new one may
  // need is fetched first: failing here loses nothing.
  if (config.accounts.some((/** @type {Record<string, any>} */ a) => isClaudeLogin(a) && a.refreshToken && isTokenExpiringSoon(a.expiresAt))) await prepareKey(config);
  await Promise.all(config.accounts.map(async (a) => {
    if (!isClaudeLogin(a) || !a.refreshToken) return;
    if (!isTokenExpiringSoon(a.expiresAt)) return;
    try {
      // Through the callback.net lock when signed in there, as the running
      // proxy's own refreshes are: another install, or the proxy on this one,
      // may be renewing this same token.
      const routing = accountRouting(a, localListener(config));
      const newTokens = await refreshOutsideProxy(a, (o) => refreshAccessToken(a.refreshToken, undefined, routing, o));
      if (!newTokens) return; // another install is renewing it, and the current one still serves
      a.accessToken = newTokens.accessToken;
      a.refreshToken = newTokens.refreshToken;
      a.expiresAt = newTokens.expiresAt;
      // refreshOutsideProxy hands back the date this token now goes by (the
      // earlier one after a rotation; another install's own after an adoption).
      setRefreshTokenExpiry(a, newTokens.refreshTokenExpiresAt);
      refreshed.push(a);
    } catch {
      // refresh failed — fetchProfile will report the specific error
    }
  }));
  // Only the refreshed rows are written, each onto the on-disk row with its id.
  // Saving the whole in-memory list here would put back whatever a running
  // server rotated on disk since the load — a refresh token that is now dead,
  // and an account lost on its next restart.
  if (refreshed.length > 0) {
    await atomicConfigUpdate(disk => {
      for (const a of refreshed) {
        const i = findConfigAccount(disk, a);
        if (i < 0) continue; // no row of its own; any other row would be another account's
        disk.accounts[i].accessToken = a.accessToken;
        disk.accounts[i].refreshToken = a.refreshToken;
        disk.accounts[i].expiresAt = a.expiresAt;
        setRefreshTokenExpiry(disk.accounts[i], a.refreshTokenExpiresAt);
      }
    });
  }

  // Fetch profiles in parallel for the Claude logins
  const profiles = await Promise.all(
    config.accounts.map(a =>
      isClaudeLogin(a) && a.accessToken ? fetchProfile(a.accessToken, accountRouting(a, localListener(config))) : null
    )
  );

  // Backfill account+org identity from profiles, then deduplicate by
  // (accountUuid, org): the same person in a different org is a distinct
  // account, not a duplicate. Keep the last (most recently added) entry.
  const seen = new Map();
  let removed = 0;
  // Which entries changed, by id, so the write below touches only those rows.
  const touchedIds = new Set();
  const removedIds = new Set();
  for (let i = config.accounts.length - 1; i >= 0; i--) {
    const a = config.accounts[i];
    const p = profiles[i];
    if (p && !p.error) {
      if (p.accountUuid && a.accountUuid !== p.accountUuid) { a.accountUuid = p.accountUuid; touchedIds.add(a.id); }
      if (p.orgUuid && a.orgUuid !== p.orgUuid) { a.orgUuid = p.orgUuid; touchedIds.add(a.id); }
      if (p.orgName && a.orgName !== p.orgName) { a.orgName = p.orgName; touchedIds.add(a.id); }
      for (const field of ['organizationType', 'rateLimitTier', 'seatTier', 'hasClaudeMax', 'hasClaudePro']) {
        if (p[field] != null && a[field] !== p[field]) { a[field] = p[field]; touchedIds.add(a.id); }
      }
    }
    const uuid = a.accountUuid;
    if (!uuid) continue;
    const key = `${uuid}::${orgKey(a) || ''}`;
    if (seen.has(key)) {
      config.accounts.splice(i, 1);
      profiles.splice(i, 1);
      removed++;
      removedIds.add(a.id);
    } else {
      seen.set(key, i);
    }
  }

  // Name accounts from their email: plain when the person has a single org,
  // "email (Org)" when the same person spans multiple orgs. Names must stay
  // unique — they are the user-facing key for remove/api/selection.
  const orgCount = new Map();
  for (const a of config.accounts) {
    if (a.accountUuid) orgCount.set(a.accountUuid, (orgCount.get(a.accountUuid) || 0) + 1);
  }
  for (const [i, a] of config.accounts.entries()) {
    const p = profiles[i];
    const email = (p && !p.error && p.email) ? p.email : null;
    if (!email) continue;
    const newName = orgCount.get(a.accountUuid) > 1 ? `${email} (${orgLabel(a)})` : email;
    if (a.name !== newName) { a.name = newName; touchedIds.add(a.id); }
  }

  // Same discipline as the token write: drop the duplicates by id and copy the
  // profile fields onto the touched rows only, leaving every other row — and
  // every other field of these rows — as it is on disk.
  if (touchedIds.size > 0 || removedIds.size > 0) {
    const fields = ['name', 'accountUuid', 'orgUuid', 'orgName', 'organizationType', 'rateLimitTier', 'seatTier', 'hasClaudeMax', 'hasClaudePro'];
    await atomicConfigUpdate(disk => {
      disk.accounts = disk.accounts.filter(d => !removedIds.has(d?.id));
      for (const a of config.accounts) {
        if (!touchedIds.has(a.id)) continue;
        const i = findConfigAccount(disk, a);
        if (i < 0) continue;
        for (const f of fields) if (a[f] !== undefined) disk.accounts[i][f] = a[f];
      }
    });
  }
  if (removed > 0) console.log(`Removed ${removed} duplicate account(s)\n`);

  for (const [i, a] of config.accounts.entries()) {
    const p = profiles[i];
    // The account's own egress proxy, password masked; absent = fleet path.
    const routeTag = describeRouting(accountRouting(a, localListener(config)));

    if (a.type === 'apikey') {
      console.log(`  [${i + 1}] ${a.name} (apikey)  ${a.apiKey?.slice(0, 15)}...`);
      if (routeTag) console.log(`       Route: ${routeTag}`);
      continue;
    }

    // OAuth account
    const hasProfile = p && !p.error;
    const tier = hasProfile ? (p.hasClaudeMax ? 'Max' : p.hasClaudePro ? 'Pro' : 'subscription') : null;
    const status = hasProfile ? `Claude ${tier}`
      : providerOf(a) === 'codex' ? 'Codex'
      : a.upstream ? 'third-party backend'
      : isLongLived(a) ? 'long-lived token, inference only'
      : `unknown (${p?.error || 'no token'})`;
    const src = a.source ? `, ${a.source}` : '';
    console.log(`  [${i + 1}] ${a.name} (${status}${src})`);
    if (hasProfile && p.email && p.email !== a.name) console.log(`       Email: ${p.email}`);
    if (hasProfile && p.orgName) console.log(`       Org:   ${p.orgName}`);
    // The stable pin identity (TC_ACCT), unlike the display name above.
    if (a.accountUuid) console.log(`       ID:    ${a.accountUuid}`);
    if (routeTag) console.log(`       Route: ${routeTag}`);
    if (verbose && a.expiresAt) {
      const remaining = a.expiresAt - Date.now();
      if (remaining <= 0) {
        console.log(`       Token: expired`);
      } else {
        const mins = Math.floor(remaining / 60000);
        const hrs = Math.floor(mins / 60);
        const expiry = hrs > 0 ? `${hrs}h ${mins % 60}m` : `${mins}m`;
        console.log(`       Token: expires in ${expiry}`);
      }
    }
  }
}

// ── api ─────────────────────────────────────────────────────

async function apiCommand() {
  const config = await loadOrCreateConfig();
  const path = args[1];

  if (!path) {
    console.error('Usage: teamclaude api <path> [--account NAME] [--method POST] [--data JSON]');
    console.error('Example: teamclaude api /api/oauth/claude_cli/roles');
    process.exit(1);
  }

  // Find account to use
  const accountName = argValue('--account');
  const method = (argValue('--method') || 'GET').toUpperCase();
  const data = argValue('--data');

  const accounts = await resolveAccounts(config);
  let account;
  if (accountName) {
    account = resolveAccount(accounts, accountName, argValue('--org'));
    if (!account) { console.error(`Account "${accountName}" not found`); process.exit(1); }
  } else {
    // A Claude login, or for an absolute URL on a provider's own host that
    // provider's login: a pick nobody named must not put one provider's token on
    // another's host.
    const host = path.startsWith('http') && URL.canParse(path) ? new URL(path).hostname : null;
    const hostProvider = providerForHost(host);
    const wanted = hostProvider || 'anthropic';
    account = accounts.find(a => a.type === 'oauth' && providerOf(a) === wanted && !a.upstream);
    // The first account stands in only where its credential goes to its own
    // host (a path) or to a host no provider owns. On a provider's host with
    // no login of that provider, it would be another provider's token there.
    if (!account && hostProvider) {
      console.error(`No ${hostProvider} login to use on ${host}. Name the account with --account to send its credential there anyway.`);
      process.exit(1);
    }
    account ||= accounts[0];
    if (!account) { console.error('No accounts configured'); process.exit(1); }
  }

  const credential = account.accessToken || account.apiKey;
  // The account's own host and header: a Codex login's tokens are OpenAI's and
  // a backend's key is that API's, and neither belongs at the Anthropic upstream.
  const upstream = upstreamFor(account, config.upstream);
  const url = path.startsWith('http') ? path : `${upstream}${path}`;

  /** @type {Record<string, string>} */
  const headers = {};
  applyAuthHeaders(headers, { ...account, credential });

  const fetchOpts = { method, headers };
  if (data) {
    headers['Content-Type'] = 'application/json';
    fetchOpts.body = data;
  }

  // This call carries the account's credential, so it is that account's
  // traffic: it leaves by the account's own routing when it has one, and by
  // the fleet path (the upstream proxy when configured) otherwise.
  const routing = accountRouting(account, localListener(config));
  if (routing) console.error(`(via ${describeRouting(routing)})`);
  const res = await proxyFetch(url, { ...fetchOpts, routing });

  // Print response headers to stderr
  console.error(`${res.status} ${res.statusText}`);
  for (const [k, v] of res.headers.entries()) {
    console.error(`  ${k}: ${v}`);
  }
  console.error('');

  // Print body to stdout
  const body = await res.text();
  try {
    console.log(JSON.stringify(JSON.parse(body), null, 2));
  } catch {
    console.log(body);
  }
}

// ── alias ───────────────────────────────────────────────────

function aliasCommand() {
  const shell = argValue('--shell') || undefined;
  if (args.includes('--uninstall')) {
    alias.uninstallAlias({ shell });
  } else if (args.includes('--install')) {
    alias.installAlias({ shell });
  } else {
    alias.printAlias({ shell });
  }
}

// ── encryption ──────────────────────────────────────────────

async function encryptionCommand() {
  const sub = args[1] || 'status';
  // The server is what rewrites the file, on a reload or its next start.
  const reload = async () => notifyRunningServer(await loadConfig({ applyProxy: false }));
  try {
    if (sub === 'setup') {
      const done = await setupEncryption({ backend: args[2] || null, reload });
      console.log(`Stored a new key in ${done.where}.`);
    } else if (sub === 'on') {
      await enableEncryption({ reload });
    } else if (sub === 'off') {
      await disableEncryption({ reload });
    } else if (sub !== 'status') {
      console.error('Usage: teamclaude encryption [status | setup [keychain|secure-enclave|systemd-creds|clevis] | on | off]');
      process.exit(1);
    }
    const path = getConfigPath();
    if (!existsSync(path)) {
      console.log(`No config at ${path}`);
      return;
    }
    for (const line of describeEncryption(JSON.parse(readFileSync(path, 'utf-8')))) console.log(line);
  } catch (err) {
    console.error(`teamclaude encryption ${sub}: ${/** @type {Error} */ (err).message}`);
    process.exit(1);
  }
}

// ── codex-config ────────────────────────────────────────────

// The standing form of `run --codex --no-mitm`: the provider entry in the
// Codex CLI's own config file, so every Codex on the machine reaches the pool.
async function codexConfigCommand() {
  try {
    if (args.includes('--uninstall')) {
      uninstallCodexConfig();
      return;
    }
    // Read, never created: printing must not write a config as a side effect.
    const config = await loadConfig();
    if (!config) {
      console.error(`No config found at ${getConfigPath()}. Add an account first: teamclaude login --codex`);
      process.exit(1);
    }
    const port = config.proxy?.port;
    if (!args.includes('--install')) {
      printCodexConfig({ port });
      return;
    }
    installCodexConfig({ port });
    if (!(config.accounts || []).some((/** @type {any} */ a) => providerOf(a) === 'codex')) {
      console.error('[TeamClaude] Note: no Codex account in the pool yet, so nothing can serve Codex. Add one with: teamclaude login --codex');
    }
  } catch (/** @type {any} */ err) {
    console.error(`teamclaude codex-config: ${err.message}`);
    process.exit(1);
  }
}

// ── service ─────────────────────────────────────────────────

async function serviceCommand() {
  const sub = args[1] || 'status';
  const kind = serviceKind();
  if (!kind) {
    console.error(`teamclaude service: no service integration for ${process.platform}`);
    console.error('Run the proxy yourself with: teamclaude server --headless');
    process.exit(1);
  }
  // Carry an explicit config path into the unit: a service started by launchd or
  // systemd does not inherit the shell's TEAMCLAUDE_CONFIG, so a non-default
  // config would silently be ignored and the service would serve a different
  // (or empty) account list than the CLI does.
  const configPath = envVar('CONFIG') || null;

  switch (sub) {
    case 'install': {
      const res = await installService({ configPath });
      if (!res.ok) { console.error(`teamclaude service install failed: ${res.error}`); process.exit(1); }
      break;
    }
    case 'uninstall': {
      const res = await uninstallService();
      if (!res.ok) { console.error(`teamclaude service uninstall failed: ${res.error}`); process.exit(1); }
      break;
    }
    case 'print':
      process.stdout.write(renderService({ configPath }));
      break;
    case 'status': {
      const s = await serviceStatus();
      console.log(`Service:   ${s.installed ? s.file : 'not installed'}`);
      console.log(`State:     ${s.running ? `running${s.pid ? ` (pid ${s.pid})` : ''}` : s.detail}`);
      if (kind === 'launchd') console.log(`Logs:      ${logPath()}`);
      else console.log('Logs:      journalctl --user --unit teamclaude.service');
      break;
    }
    default:
      console.error('Usage: teamclaude service <install|uninstall|status|print>');
      process.exit(1);
  }
}

// ── probe ───────────────────────────────────────────────────

async function probeCommand() {
  const config = await loadOrCreateConfig();
  const arg = args[1];

  if (arg === undefined) {
    const cur = config.quotaProbeSeconds || 0;
    console.log(cur > 0 ? `Quota probe: every ${cur}s` : 'Quota probe: off (passive only)');
    console.log('Set with: teamclaude probe <off|seconds>   e.g. teamclaude probe 300');
    return;
  }

  let seconds;
  if (arg === 'off' || arg === '0') {
    seconds = 0;
  } else {
    seconds = parseInt(arg, 10);
    if (Number.isNaN(seconds) || seconds < 0) {
      console.error('Usage: teamclaude probe <off|seconds>');
      process.exit(1);
    }
  }

  const { config: saved } = await updateConfigOrExit(disk => setProbeSeconds(disk, seconds));
  console.log(seconds > 0
    ? `Quota probe set to every ${seconds}s (reads /api/oauth/usage; does not spend quota).`
    : 'Quota probe disabled (passive only).');
  await notifyRunningServer(saved);
}

// ── warmup ──────────────────────────────────────────────────

async function warmupCommand() {
  const config = await loadOrCreateConfig();
  const arg = args[1];

  if (arg === undefined) {
    if (config.warmupSchedule) {
      console.log(formatWarmupScheduleConfirmation(config.warmupSchedule));
      return;
    }
    const cur = config.warmupSeconds || 0;
    console.log(cur > 0 ? `Keep-warm: every ${cur}s` : 'Keep-warm: off');
    console.log('Set with: teamclaude warmup <off|seconds>');
    console.log('          teamclaude warmup reset HH:MM --timezone Area/City');
    console.log('          teamclaude warmup rolling HH:MM --timezone Area/City');
    console.log('Note: warming spawns a minimal `claude` per idle account and DOES spend a little quota');
    console.log('(unlike the passive quota probe). It only warms accounts whose 5h window is idle.');
    return;
  }

  if (arg === 'reset' || arg === 'rolling') {
    const resetTime = args[2];
    const timezoneFlag = args.indexOf('--timezone', 3);
    const timezone = timezoneFlag >= 0 ? args[timezoneFlag + 1] : null;
    if (!resetTime || !timezone || args.length !== 5 || timezoneFlag !== 3) {
      console.error(`Usage: teamclaude warmup ${arg} HH:MM --timezone Area/City`);
      process.exit(1);
    }
    const { config: saved } = await updateConfigOrExit(disk => setWarmupSchedule(disk, arg, { resetTime, timezone }));
    console.log(formatWarmupScheduleConfirmation(saved.warmupSchedule));
    await notifyRunningServer(saved);
    return;
  }

  let seconds;
  if (arg === 'off' || arg === '0') {
    seconds = 0;
  } else {
    seconds = parseInt(arg, 10);
    if (Number.isNaN(seconds) || seconds < 0) {
      console.error('Usage: teamclaude warmup <off|seconds>');
      process.exit(1);
    }
  }

  const { config: saved } = await updateConfigOrExit(disk => setWarmupSeconds(disk, seconds));
  console.log(seconds > 0
    ? `Keep-warm set to every ${seconds}s (spawns a minimal \`claude\` per idle account; spends a little quota).`
    : 'Keep-warm disabled.');
  await notifyRunningServer(saved);
}

// ── threshold ───────────────────────────────────────────────

function printThresholds(value) {
  const table = thresholdTable(value);
  console.log(`Switch threshold: ${formatPercent(table.default)}`);
  for (const [bucket, ratio] of Object.entries(table)) {
    if (bucket !== 'default' && typeof ratio === 'number') {
      console.log(`  ${bucket}: ${formatPercent(ratio)}`);
    }
  }
}

async function thresholdCommand() {
  const config = await loadOrCreateConfig();
  const rest = args.slice(1);

  if (!rest.length) {
    printThresholds(config.switchThreshold);
    console.log('Set with: teamclaude threshold <1-100>   e.g. teamclaude threshold 90');
    console.log('Per bucket: teamclaude threshold unified7d=90   (=default drops it again)');
    return;
  }

  const keyed = rest.filter(arg => arg.includes('='));
  if (keyed.length && keyed.length !== rest.length) {
    console.error(THRESHOLD_USAGE);
    process.exit(1);
  }

  // One number: the plain form the setting has always had, and it replaces any
  // per-bucket table rather than hiding one behind the number now in effect.
  if (!keyed.length) {
    if (rest.length > 1) {
      console.error(THRESHOLD_USAGE);
      process.exit(1);
    }
    if (thresholdRatio(rest[0]) === null) {
      console.error(THRESHOLD_USAGE);
      process.exit(1);
    }
    // What it dropped is read off the file as it is now, not off the copy
    // loaded above: a table set since then is dropped too, and named.
    const { config: saved, result: { dropped } } = await updateConfigOrExit(disk => setThreshold(disk, rest[0]));
    if (dropped.length) {
      console.log(`Dropped the per-bucket thresholds (${dropped.join(', ')}) — one number governs every bucket.`);
    }
    console.log(`Switch threshold set to ${formatPercent(saved.switchThreshold)}.`);
    await notifyRunningServer(saved);
    return;
  }

  // `bucket=default` is the command's spelling of "drop this override".
  const pairs = keyed.map(pair => {
    const at = pair.indexOf('=');
    const value = pair.slice(at + 1);
    return /** @type {[string, unknown]} */ ([pair.slice(0, at), value === 'default' ? null : value]);
  });
  // A value that is not a percentage gets the usage text, as it always has;
  // what a bucket may be called is the shared rule's to say.
  if (pairs.some(([, value]) => value !== null && thresholdRatio(value) === null)) {
    console.error(THRESHOLD_USAGE);
    process.exit(1);
  }
  const { config: saved } = await updateConfigOrExit(disk => setBucketThresholds(disk, pairs));
  printThresholds(saved.switchThreshold);
  await notifyRunningServer(saved);
}

// ── distribute ──────────────────────────────────────────────


/**
 * Split a command's arguments into positionals and the flags it knows,
 * accepting `--flag value` and `--flag=value`. A switch takes no value. Null
 * when an argument is not one of them or a value is missing.
 * @param {string[]} rest
 * @param {string[]} valued
 * @param {string[]} [switches]
 * @returns {{ positional: string[], values: Record<string, string>, set: Set<string> }|null}
 */
function parseCommandFlags(rest, valued, switches = []) {
  /** @type {string[]} */
  const positional = [];
  /** @type {Record<string, string>} */
  const values = {};
  const set = new Set();
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg.startsWith('--')) { positional.push(arg); continue; }
    const eq = arg.indexOf('=');
    const name = eq >= 0 ? arg.slice(0, eq) : arg;
    if (switches.includes(name) && eq < 0) { set.add(name); continue; }
    if (!valued.includes(name)) return null;
    const value = eq >= 0 ? arg.slice(eq + 1) : rest[++i];
    if (value === undefined || value === '') return null;
    values[name] = value;
  }
  return { positional, values, set };
}

/** The adaptive scoring a config resolves to: absent is burndown. */
function adaptiveScoring(/** @type {any} */ config) {
  const scoring = config.adaptiveDistribution?.scoring;
  return typeof scoring === 'string' ? scoring : 'burndown';
}

async function distributeCommand() {
  const config = await loadOrCreateConfig();
  const parsed = parseCommandFlags(args.slice(1), ['--scoring']);
  if (!parsed || parsed.positional.length > 1) {
    console.error(DISTRIBUTE_USAGE);
    process.exit(1);
  }
  const arg = parsed.positional[0];
  const scoring = parsed.values['--scoring'];
  // The mode, not a boolean: `!!` would report "adaptive" as a plain "on" and,
  // worse, write `true` back over it on the next set.
  const current = distributionMode(config.distributeSessions);

  if (arg === undefined && scoring === undefined) {
    console.log(`Session distribution: ${current}${current === 'adaptive' ? ` (scoring: ${adaptiveScoring(config)})` : ''}`);
    console.log('Set with: teamclaude distribute <on|off|adaptive|load>');
    console.log('On: each session stays on its account for cache reuse, and new sessions spread');
    console.log('across equal-priority accounts by load. Off: quota-driven rotation only.');
    console.log('Adaptive: concentrate new sessions on the account with the least remaining');
    console.log('weekly credit, tapering off near its threshold and backing off when it is busy.');
    console.log('Its default scoring, burndown, does not look at when a window resets; set');
    console.log('--scoring pressure to weigh remaining credit against the time to the weekly');
    console.log('reset. For reset-aware routing in any mode, see teamclaude expiry.');
    return;
  }

  let next = null;
  if (['on', 'true', 'yes', '1'].includes(arg)) next = 'even';
  else if (['off', 'false', 'no', '0'].includes(arg)) next = 'off';
  else if (arg === 'adaptive') next = 'adaptive';
  else if (arg === 'load') next = 'load';
  // The scoring belongs to adaptive mode, so it is set together with it.
  if (!next || (scoring !== undefined && next !== 'adaptive')) {
    console.error(DISTRIBUTE_USAGE);
    process.exit(1);
  }

  // An unchanged setting is not rewritten — the config file is a
  // read-modify-write shared with the running server — but the server is still
  // notified, so a config that already says `on` can be made to take effect.
  // Whether it is unchanged is judged on the file as it is under the lock, and
  // the updater throwing is what leaves that file alone.
  const unchanged = new Error('unchanged');
  /** @type {any} */
  let saved = config;
  try {
    await atomicConfigUpdate((/** @type {any} */ disk) => {
      saved = disk;
      // The scoring is checked first: a refused one leaves the mode unwritten too.
      const scoringChanged = scoring !== undefined && setAdaptiveScoring(disk, scoring);
      const modeChanged = setDistribution(disk, next);
      if (!scoringChanged && !modeChanged) throw unchanged;
    });
  } catch (err) {
    if (err instanceof ConfigOpError) {
      console.error(err.message);
      process.exit(1);
    }
    if (err !== unchanged) throw err;
  }
  console.log(DISTRIBUTE_MODES[next].said);
  if (scoring !== undefined) console.log(`Adaptive scoring: ${adaptiveScoring(saved)}.`);
  await notifyRunningServer(saved);
}

// ── expiry ──────────────────────────────────────────────────

/** One line for the `expiryRouting` setting, as the router resolves it. */
function describeExpiryRouting(/** @type {unknown} */ value) {
  const r = resolveExpiryRouting(value);
  const reclaim = r.reclaimHours > 0
    ? `reclaim within ${r.reclaimHours}h${r.reclaimAcrossOrganizations ? ', across organizations' : ''}`
    : 'reclaim off';
  return `Expiry routing: ${r.enabled ? 'on' : 'off'} (tolerance ${r.tolerance}, preempt ${r.preempt ? 'on' : 'off'}, ${reclaim})`;
}

async function expiryCommand() {
  const config = await loadOrCreateConfig();
  const parsed = parseCommandFlags(args.slice(1), ['--tolerance', '--reclaim-hours'], ['--preempt', '--no-preempt']);
  if (!parsed) {
    console.error(EXPIRY_USAGE);
    process.exit(1);
  }
  const { positional, values, set } = parsed;

  if (!positional.length && !Object.keys(values).length && !set.size) {
    console.log(describeExpiryRouting(config.expiryRouting));
    console.log('Set with: teamclaude expiry <on|off> [--tolerance <ratio>] [--reclaim-hours <hours>] [--no-preempt]');
    console.log('On: prefer the accounts whose weekly quota is ample and resets soonest, so it');
    console.log('is spent before it expires. This is what makes placement reset-aware.');
    return;
  }

  const onOff = positional[0];
  const enabled = ['on', 'true', 'yes', '1'].includes(onOff) ? true
    : ['off', 'false', 'no', '0'].includes(onOff) ? false
      : null;
  if (positional.length !== 1 || enabled === null || (set.has('--preempt') && set.has('--no-preempt'))) {
    console.error(EXPIRY_USAGE);
    process.exit(1);
  }

  /** @type {{ enabled: boolean, tolerance?: string, reclaimHours?: string, preempt?: boolean }} */
  const change = { enabled };
  if (values['--tolerance'] !== undefined) change.tolerance = values['--tolerance'];
  if (values['--reclaim-hours'] !== undefined) change.reclaimHours = values['--reclaim-hours'];
  if (set.has('--preempt')) change.preempt = true;
  if (set.has('--no-preempt')) change.preempt = false;

  // As for distribute: an unchanged setting is not rewritten, and the server is
  // notified either way.
  const unchanged = new Error('unchanged');
  /** @type {any} */
  let saved = config;
  try {
    await atomicConfigUpdate((/** @type {any} */ disk) => {
      saved = disk;
      if (!setExpiryRouting(disk, change)) throw unchanged;
    });
  } catch (err) {
    if (err instanceof ConfigOpError) {
      console.error(err.message);
      process.exit(1);
    }
    if (err !== unchanged) throw err;
  }
  console.log(describeExpiryRouting(saved.expiryRouting));
  await notifyRunningServer(saved);
}

// ── update ──────────────────────────────────────────────────

// ── callback.net ────────────────────────────────────────────

/** `Name <email>`, whichever parts the profile has. */
function describeCallbackUser(/** @type {{ id: string|null, email: string|null, name: string|null }} */ me) {
  if (me.name && me.email) return `${me.name} <${me.email}>`;
  return me.name || me.email || me.id || 'an unnamed user';
}

/**
 * One line from stdin, after `prompt` on stderr. Rejects when stdin ends (or
 * Ctrl-C is pressed) before a line arrives, so a piped-in empty stdin fails
 * rather than hangs.
 * @param {string} prompt
 * @returns {Promise<string>}
 */
function readLineFromStdin(prompt) {
  return new Promise((resolve, reject) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    let answered = false;
    let cancelled = false;
    rl.on('SIGINT', () => { cancelled = true; rl.close(); });
    rl.on('close', () => {
      if (!answered) reject(new Error(cancelled ? 'cancelled' : 'stdin closed before a code was entered'));
    });
    rl.question(prompt, (answer) => {
      answered = true;
      rl.close();
      resolve(answer);
    });
  });
}

// Sign-in to callback.net: an authorization-code flow with PKCE whose redirect
// is callback.net's show-code page (see callback-auth.js), so the browser that
// approves it can be on any machine and the user pastes the code it shows. The
// token is this install's own and lives beside the config, apart from the
// pooled accounts.
async function callbackCommand() {
  const sub = args[1];
  if (sub === 'login') {
    if (!args.includes('--force') && await loadCallbackToken()) {
      try {
        const me = await callbackWhoami();
        console.log(`Already signed in to callback.net as ${describeCallbackUser(me)}.`);
        console.log('Run `teamclaude callback logout` first, or pass --force to sign in again.');
        return;
      } catch (/** @type {any} */ err) {
        // A session the server no longer honours is replaced; anything else
        // (network down) is not a reason to throw a working token away.
        if (!err?.loginRequired) {
          console.error(`Could not check the existing callback.net session: ${err?.message || err}`);
          console.error('Pass --force to sign in again regardless.');
          process.exit(1);
        }
      }
    }
    if (!callbackClientId()) {
      console.error('No callback.net client id is configured. Set TEAMROUTER_CALLBACK_CLIENT_ID to the OAuth2 app id to sign in as.');
      process.exit(1);
    }
    let token;
    try {
      token = await loginCallback({
        onUrl: (url) => {
          for (const line of CALLBACK_PHISHING_WARNING) console.log(line);
          console.log('');
          console.log('Open this URL to sign in to callback.net:');
          console.log('');
          console.log(`  ${url}`);
          console.log('');
          // The URL is on the screen either way; over SSH a browser opened
          // here is one nobody would see.
          if (!args.includes('--no-browser') && !isRemoteSession()) openBrowser(url);
        },
        readCode: () => readLineFromStdin('Paste the code callback.net shows after you approve: '),
      });
    } catch (/** @type {any} */ err) {
      console.error(`callback.net sign-in failed: ${sanitizeText(err?.message || err)}`);
      process.exit(1);
    }
    await saveCallbackToken(token);
    const me = await callbackWhoami().catch(() => null);
    console.log(`Signed in to callback.net${me ? ` as ${describeCallbackUser(me)}` : ''}`);
    console.log(`Token saved to ${getCallbackAuthPath()}`);
    // A running server syncs on reload, so the store's accounts arrive now
    // rather than at the next start. Only an existing config names a server;
    // signing in is not a reason to create one.
    const existing = await loadConfig().catch(() => null);
    if (existing) await notifyRunningServer(existing);
    return;
  }
  if (sub === 'status' || sub === undefined) {
    try {
      const me = await callbackWhoami();
      console.log(`Signed in to callback.net as ${describeCallbackUser(me)}`);
    } catch (/** @type {any} */ err) {
      if (err?.loginRequired) {
        console.error((await loadCallbackToken())
          ? 'The callback.net session has expired. Run `teamclaude callback login`.'
          : 'Not signed in to callback.net. Run `teamclaude callback login`.');
      } else {
        console.error(`Could not reach callback.net: ${err?.message || err}`);
      }
      process.exit(1);
    }
    return;
  }
  if (sub === 'logout') {
    const { wasSignedIn, revoked } = await logoutCallback();
    if (!wasSignedIn) console.log('Not signed in to callback.net.');
    else console.log(revoked ? 'Signed out of callback.net.' : 'Signed out of callback.net locally (the session could not be revoked upstream; it expires on its own).');
    return;
  }
  if (sub === 'sync') {
    // The running server owns the fleet, so the pass runs there: a reload is
    // what triggers it. Without a server there is nothing to reconcile yet;
    // the next start does the pass.
    const config = await loadOrCreateConfig();
    if (!await isProxyUp(config.proxy.port)) {
      console.error('No server is running; it syncs with callback.net when it starts, on every reload, and daily.');
      process.exit(1);
    }
    await notifyRunningServer(config);
    // The reload hands the pass off without waiting for it, so status is read
    // after the pass has had the time a list and a few writes take.
    /** @type {any} */
    let status = null;
    for (let i = 0; i < 20 && !status?.callbackSync?.lastSyncAt && !status?.callbackSync?.lastError; i++) {
      await new Promise(resolve => setTimeout(resolve, 500));
      status = await fetch(`http://localhost:${config.proxy.port}/teamclaude/status`, { headers: { 'x-api-key': config.proxy.apiKey }, signal: AbortSignal.timeout(5_000) })
        .then(r => r.json()).catch(() => null);
    }
    const s = status?.callbackSync;
    if (!s) { console.log('Reload sent.'); return; }
    if (s.lastError) { console.error(`Sync failed: ${s.lastError}`); process.exit(1); }
    console.log(`Synced with callback.net: ${s.rows} account${s.rows === 1 ? '' : 's'} in the store${s.lastSyncAt ? ` (last pass ${new Date(s.lastSyncAt).toISOString()})` : ''}.`);
    return;
  }
  console.error(CALLBACK_USAGE);
  process.exit(1);
}

async function updateCommand() {
  const cur = currentVersion();
  console.log(`Current version: ${cur || 'unknown'}`);

  const how = await installInfo();
  if (how.kind === 'git') {
    console.log('This is a git checkout — update it with `git pull`, not npm.');
    return;
  }
  // A pnpm copy is updated with pnpm: `npm install -g` would put a second copy
  // in npm's global directory and leave this one, the one on PATH, as it is.
  // One that pnpm cannot be run for, or that is not a global install of a
  // registry release, is left for the operator, with the command.
  if (how.kind === 'pnpm' && !how.inPlace) {
    console.log(`This copy was installed with pnpm, which npm cannot update${how.why ? ` (${how.why})` : ''}. Run: ${updateCommandFor(how.kind)}`);
    return;
  }

  const info = await checkForUpdate({ force: true });
  if (!info) {
    console.error('Could not reach the npm registry to check for updates.');
    process.exitCode = 1;
    return;
  }
  if (!info.updateAvailable) {
    console.log(`Already up to date (latest is ${info.latest}).`);
    return;
  }
  // A version with a suffix is a build of the operator's own: say what would
  // replace it instead of doing it.
  if (how.inPlace && !isReleaseVersion(info.current)) {
    console.log(`${info.latest} is out, but this copy (${info.current}) is not a published release, so it is left as it is. To replace it: ${manualUpdateCommand(how)}`);
    return;
  }

  console.log(`Updating ${info.current} → ${info.latest} …`);
  let held = false;
  // `pnpmMinimumReleaseAge` is the only setting this command reads; with no
  // config, or one that cannot be read, the default applies.
  const releaseAge = how.manager === 'pnpm' ? pnpmReleaseAge(await loadConfig({ applyProxy: false }).catch(() => null)) : null;
  const ok = await runUpdate(info.latest, how.manager === 'pnpm' ? { pnpm: how.pnpm, releaseAge, onHeld: () => { held = true; } } : {});
  if (ok) {
    console.log(`Updated to ${info.latest}. Restart teamclaude to use the new version.`);
  } else if (held) {
    console.error(`pnpm is holding ${info.latest} back until it is older (${releaseAge == null ? 'its own minimumReleaseAge; "pnpmMinimumReleaseAge": 0 in the config overrides it for this update' : 'the release age "pnpmMinimumReleaseAge" asks for'}). Run this again later.`);
    process.exitCode = 1;
  } else {
    console.error(`Update failed. Try manually: ${manualUpdateCommand(how)}`);
    process.exitCode = 1;
  }
}

// ── remove ──────────────────────────────────────────────────

/**
 * Resolve a single account from a name-or-email query.
 *
 * An exact display-name match wins. Otherwise match by email (the part before a
 * " (org)" suffix), optionally narrowed by --org. If still ambiguous across
 * orgs, print the candidates and exit so the caller can disambiguate with --org.
 * Returns the matched account, or null if nothing matched.
 */
function resolveAccount(accounts, query, orgFilter) {
  const matches = matchAccounts(accounts, query, orgFilter);
  if (matches.length === 1) return matches[0];
  if (matches.length === 0) return null;
  console.error(`"${query}" matches ${matches.length} accounts — disambiguate with --org <name|uuid>:`);
  for (const a of matches) {
    console.error(`  - ${a.name}${a.orgName ? `  (org: ${a.orgName})` : ''}`);
  }
  process.exit(1);
}

/**
 * resolveAccount for use inside a config update: the same two refusals, in the
 * same words, thrown rather than printed. Thrown, the update is abandoned with
 * the file untouched, the lock is released, and updateConfigOrExit prints the
 * message. Exiting there would leave the lock file behind for the next writer
 * to find its holder gone and break (config.js).
 * @param {any[]} accounts
 * @param {string} query
 * @param {string|null} orgFilter
 */
function requireAccount(accounts, query, orgFilter) {
  const matches = matchAccounts(accounts, query, orgFilter);
  if (matches.length === 1) return matches[0];
  if (matches.length === 0) throw new ConfigOpError(`Account "${query}" not found`);
  throw new ConfigOpError([
    `"${query}" matches ${matches.length} accounts — disambiguate with --org <name|uuid>:`,
    ...matches.map((/** @type {any} */ a) => `  - ${a.name}${a.orgName ? `  (org: ${a.orgName})` : ''}`),
  ].join('\n'));
}

async function removeCommand() {
  await loadOrCreateConfig();
  const name = args[1];

  if (!name) {
    console.error('Usage: teamclaude remove <account-name|email> [--org <name|uuid>]');
    process.exit(1);
  }

  // The row is found in, and taken out of, the file as it is under the lock.
  // Saving the copy loaded at the start of the command would also put back
  // every other row as it was then, undoing a refresh token the running server
  // rotated in between (#675).
  const { config, result: account } = await updateConfigOrExit(disk => {
    const found = requireAccount(disk.accounts, name, argValue('--org'));
    disk.accounts.splice(disk.accounts.indexOf(found), 1);
    return found;
  });
  console.log(`Removed account "${account.name}"`);
  // The tombstone first, then the server: told of the removal, it finds the
  // tombstone already there and leaves it alone, or, when that one attempt
  // did not land, records it with its own wait and retries.
  await recordRemovalWithCallback(account);
  await notifyRunningServer(config);
}

// ── route ───────────────────────────────────────────────────

function splitList(value) {
  return (value || '').split(',').map(s => s.trim()).filter(Boolean);
}

async function routeCommand() {
  const sub = args[1] || 'list';
  const config = await loadOrCreateConfig();
  config.routes = Array.isArray(config.routes) ? config.routes : [];

  if (sub === 'list') {
    if (!config.routes.length) { console.log('No routes configured.'); return; }
    for (const r of config.routes) {
      const match = (Array.isArray(r.match) ? r.match : [r.match]).join(', ');
      const accts = (r.accounts && r.accounts.length) ? r.accounts.join(', ') : '(all accounts)';
      const bucket = r.bucket ? `  bucket=${r.bucket}` : '';
      const color = r.color ? `  color=${r.color}` : '';
      console.log(`${r.name || '(unnamed)'}: ${match} → ${accts}${bucket}${color}`);
    }
    return;
  }

  if (sub === 'add') {
    const name = args[2] && !args[2].startsWith('--') ? args[2] : null;
    const match = splitList(argValue('--match'));
    const accounts = splitList(argValue('--accounts'));
    const bucket = argValue('--bucket');
    const color = argValue('--color');
    if (!name || !match.length) {
      console.error(ROUTE_USAGE);
      process.exit(1);
    }
    const { config: saved, result: { route, updated, unknownAccounts } } = await updateConfigOrExit(disk => upsertRoute(disk, { name, match, accounts, bucket, color }));
    for (const a of unknownAccounts) console.error(`Warning: no account named "${a}" (yet)`);
    console.log(`${updated ? 'Updated' : 'Added'} route "${route.name}"`);
    await notifyRunningServer(saved);
    return;
  }

  if (sub === 'rm' || sub === 'remove' || sub === 'delete') {
    const name = args[2];
    const { config: saved } = await updateConfigOrExit(disk => removeRoute(disk, name));
    await notifyRunningServer(saved);
    console.log(`Removed route "${name}"`);
    return;
  }

  console.error(ROUTE_USAGE);
  process.exit(1);
}

// ── priority ────────────────────────────────────────────────

async function priorityCommand() {
  await loadOrCreateConfig();
  const name = args[1];

  if (!name) {
    console.error('Usage: teamclaude priority <account-name|email> <n> [--org <name|uuid>]');
    console.error('       teamclaude priority <account-name|email> --first | --last');
    console.error('Lower priority is preferred for rotation (default 0).');
    process.exit(1);
  }

  const orgFilter = argValue('--org');
  /** @type {{ priority?: number, place?: 'first'|'last', orgFilter?: string }} */
  const spec = { orgFilter: orgFilter ?? undefined };
  if (args.includes('--first')) {
    spec.place = 'first';
  } else if (args.includes('--last')) {
    spec.place = 'last';
  } else {
    // Accept the integer in any position (e.g. after --org) — first int-looking token.
    const numTok = args.slice(2).find(t => /^-?\d+$/.test(t));
    if (numTok != null) spec.priority = parseInt(numTok, 10);
  }

  // Applied to the file as it is under the config lock, the way the dashboard's
  // POST /teamclaude/priority does it. Saving the copy loaded at the start of
  // the command put every other field back as it was then, and a refresh token
  // the running server rotated in between was lost with them (#691). --first
  // and --last are worked out from that same fresh read.
  const { config, result } = await updateConfigOrExit(disk => {
    // An unknown account is reported before a missing number, as it always was.
    requireAccount(disk.accounts, name, orgFilter);
    // A number outside the safe-integer range is refused here too, in the
    // CLI's own words: setAccountPriority's refusal names the `priority` and
    // `place` fields that POST /teamclaude/priority (the dashboard's call)
    // sends, which no one typed.
    if (!spec.place && !Number.isSafeInteger(spec.priority)) {
      throw new ConfigOpError('Provide an integer priority, or --first / --last.');
    }
    return setAccountPriority(disk, name, spec);
  });
  console.log(`Set priority of "${result.name}" to ${result.priority} (lower = preferred)`);
  await notifyRunningServer(config);
}

// ── rename ──────────────────────────────────────────────────

async function renameCommand() {
  await loadOrCreateConfig();
  const name = args[1];
  const newName = args[2];

  if (!name || !newName || newName.startsWith('--')) {
    console.error('Usage: teamclaude rename <account-name|email> <new-name> [--org <name|uuid>]');
    process.exit(1);
  }

  const { config, result: renamed } = await updateConfigOrExit(disk => renameAccount(disk, name, newName, { orgFilter: argValue('--org') ?? undefined }));
  const routes = renamed.routes.length ? ` (updated route${renamed.routes.length > 1 ? 's' : ''}: ${renamed.routes.join(', ')})` : '';
  console.log(`Renamed "${renamed.from}" to "${renamed.name}"${routes}`);
  await notifyRunningServer(config);
}

// ── enable / disable ────────────────────────────────────────

async function setDisabledCommand(disabled) {
  await loadOrCreateConfig();
  const name = args[1];
  const verb = disabled ? 'disable' : 'enable';

  if (!name) {
    console.error(`Usage: teamclaude ${verb} <account-name|email> [--org <name|uuid>]`);
    process.exit(1);
  }

  const orgFilter = argValue('--org');
  const { config, result: account } = await updateConfigOrExit(disk => {
    requireAccount(disk.accounts, name, orgFilter);
    return setAccountDisabled(disk, name, disabled, { orgFilter: orgFilter ?? undefined });
  });
  console.log(`${disabled ? 'Disabled' : 'Enabled'} account "${account.name}"`);
  await notifyRunningServer(config);
}

// ── cordon / uncordon ─────────────────────────────────────────

/**
 * `teamclaude cordon <name>` / `uncordon <name>`: a cordoned account takes no
 * new conversation, while one already on it keeps being served there until it
 * finishes; the step before disabling or removing it. Written the way enable
 * and disable are, then picked up by a running server's reload.
 * @param {boolean} cordoned
 */
async function setCordonedCommand(cordoned) {
  await loadOrCreateConfig();
  const name = args[1];
  const verb = cordoned ? 'cordon' : 'uncordon';

  if (!name) {
    console.error(`Usage: teamclaude ${verb} <account-name|email> [--org <name|uuid>]`);
    process.exit(1);
  }

  const orgFilter = argValue('--org');
  // The row itself is handed back, not just its name: the check below asks
  // which of the accounts that were written could still take its traffic.
  const { config, result: account } = await updateConfigOrExit(disk => {
    const found = requireAccount(disk.accounts, name, orgFilter);
    setAccountCordoned(disk, name, cordoned, { orgFilter: orgFilter ?? undefined });
    return found;
  });
  console.log(cordoned
    ? `Cordoned account "${account.name}": no new conversations go to it; the ones already on it stay until they finish (teamclaude status shows how many are left)`
    : `Uncordoned account "${account.name}": it takes new conversations again`);
  await notifyRunningServer(config);
  // Every other account that could take its traffic is disabled or cordoned
  // too: say so now, rather than leave it to the next request's refusal.
  const provider = providerOf(account);
  if (cordoned && !(config.accounts || []).some((/** @type {any} */ a) => a !== account && !a.disabled && !a.cordoned && canServeProvider(a, provider))) {
    console.log(`No other account takes new ${provider} conversations now: they are refused until one is uncordoned, enabled or added.`);
  }
}

// ── ends ────────────────────────────────────────────────────

/**
 * `teamclaude ends <name> <time>` / `ends <name> --clear`: record when an
 * account stops being usable (a cancelled subscription's last paid day, the
 * end of a trial), so selection spends it before then. Written the way
 * priority is, then picked up by a running server's reload.
 */
async function endsCommand() {
  await loadOrCreateConfig();
  const usage = () => {
    console.error('Usage: teamclaude ends <account-name|email> <time> [--org <name|uuid>]');
    console.error('       teamclaude ends <account-name|email> --clear');
    console.error('<time> is an ISO 8601 date or date-time (2026-12-01, 2026-12-01T09:00:00Z) or epoch');
    console.error('milliseconds. A date alone is the start of that day in local time.');
  };
  const name = args[1] && !args[1].startsWith('--') ? args[1] : null;
  const orgFilter = argValue('--org');
  const clear = args.includes('--clear');
  // The time in any position after the name (e.g. after --org): the first
  // token that is neither a flag nor --org's own value.
  const orgAt = args.indexOf('--org');
  const time = args.slice(2).find((t, i) => !t.startsWith('--') && i + 2 !== orgAt + 1);
  if (!name || (clear ? time != null : time == null)) {
    usage();
    process.exit(1);
  }
  // Refused before the file is opened, with the usage: a time that does not
  // parse is a mistyped command, not a fact about the config.
  if (!clear && parseEndsAt(time) == null) {
    console.error(`"${safeLine(time, 80)}" is not a time.`);
    usage();
    process.exit(1);
  }

  const { config, result } = await updateConfigOrExit(disk => {
    requireAccount(disk.accounts, name, orgFilter);
    return setAccountEndsAt(disk, name, clear ? null : /** @type {string} */ (time), { orgFilter: orgFilter ?? undefined });
  });
  if (result.endsAt == null) {
    console.log(`Cleared the end time of "${result.name}"`);
  } else {
    const now = Date.now();
    console.log(`Account "${result.name}" ends ${describeEndsAt(result.endsAt, now)}`);
    // Accepted, since it is what the operator said, but it will do nothing.
    if (result.endsAt <= now) console.log('That time has already passed, so it has no effect on which account is chosen.');
  }
  await notifyRunningServer(config);
}

// ── release ─────────────────────────────────────────────────

/**
 * `teamclaude release <name>`: place the conversations pinned to an account
 * again on their next request, leaving the account in service (#643). Pins live
 * in the running server, so it is the only place that can apply this.
 */
async function releaseCommand() {
  const config = await loadOrCreateConfig();
  const port = config.proxy.port;
  const name = args[1] && !args[1].startsWith('-') ? args[1] : null;
  if (!name) {
    console.error('Usage: teamclaude release <account-name|email>');
    process.exit(1);
  }
  try {
    const res = await fetch(`http://localhost:${port}/teamclaude/account-release`, {
      method: 'POST',
      headers: { 'x-api-key': config.proxy.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: name }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      // As in switchCommand: only our own errors are strings.
      const detail = typeof data.error === 'string' ? data.error : null;
      console.error(detail || `Release failed: unexpected reply from localhost:${port} (HTTP ${res.status}).`);
      if (!detail) console.error('An older server without this endpoint answers this way; restart it to pick up the new version.');
      if (data.accounts?.length) {
        console.error('Known accounts:');
        for (const n of data.accounts) console.error(`  ${n}`);
      }
      process.exit(1);
    }
    console.log(`Released ${data.released} conversation${data.released === 1 ? '' : 's'} pinned to "${data.account}": each is placed again on its next request`);
    if (data.stillCurrent) {
      console.log(`Session distribution is off and "${data.account}" is the current account, so traffic stays on it until you run: teamclaude switch <other>`);
    }
  } catch (/** @type {any} */ err) {
    console.error('Cannot connect to proxy at localhost:' + port);
    console.error('Is the server running? Start with: teamclaude server');
    if (err?.message) console.error(`Details: ${err.message}`);
    process.exit(1);
  }
}

// ── routing ─────────────────────────────────────────────────

async function routingCommand() {
  const config = await loadOrCreateConfig();
  const name = args[1];

  if (!name) {
    console.error(ROUTING_USAGE);
    process.exit(1);
  }

  const account = resolveAccount(config.accounts, name, argValue('--org'));
  if (!account) {
    console.error(`Account "${name}" not found`);
    process.exit(1);
  }

  // The URL is positional, like priority's number; a flag here would only
  // collide with --org.
  const value = args[2] && !args[2].startsWith('--') ? args[2] : null;

  const upstreamUrl = upstreamFor(account, config.upstream);

  if (!value) {
    const current = accountRouting(account, localListener(config));
    console.log(current
      ? `${account.name}: ${describeRouting(current)}`
      : `${account.name}: no routing — the account uses the fleet egress (the upstream proxy when configured, direct otherwise)`);
    // On request only: showing a setting should not need the network.
    if (current && args.includes('--check')) {
      const check = await checkRouting(current, upstreamUrl);
      if (check.ok) {
        console.log(`Routing proxy OK: reached ${check.host} in ${check.ms}ms`);
      } else {
        console.error(`Routing proxy check failed: ${check.error}`);
        process.exit(1);
      }
    }
    return;
  }

  if (/^(none|off|-)$/i.test(value)) {
    const { config: saved, result: cleared } = await updateConfigOrExit(disk => {
      const found = requireAccount(disk.accounts, name, argValue('--org'));
      delete found.routing;
      return found;
    });
    console.log(`Cleared routing for "${cleared.name}" — it now uses the fleet egress`);
    await notifyRunningServer(saved);
    return;
  }

  /** @type {import('./account-routing.js').RoutingProxy|null} */
  let routing = null;
  try {
    routing = parseRoutingUrl(value);
  } catch (/** @type {any} */ err) {
    console.error(err.message);
    console.error('');
    console.error(ROUTING_USAGE);
    process.exit(1);
  }
  refuseSelfRouting(routing, config);
  // Before the save, not after: on a running server the change is live at
  // once, and a mistyped password would take a working account out of rotation.
  await requireWorkingRouting(routing, upstreamUrl);
  // The proxy check above can take seconds, and the running server may rotate a
  // refresh token meanwhile, so the account is looked up again in a fresh read
  // of the file and only its routing is set there.
  const { config: saved, result: routed } = await updateConfigOrExit(disk => {
    const found = requireAccount(disk.accounts, name, argValue('--org'));
    // Canonical form on disk: defaults spelled out, credentials percent-encoded.
    found.routing = routingToUrl(routing);
    return found;
  });
  console.log(`Routing "${routed.name}" via ${describeRouting(routing)} — all of its traffic now tunnels through this proxy`);
  await notifyRunningServer(saved);
}

// ── help ────────────────────────────────────────────────────

function showHelp() {
  console.log(`TeamClaude - Multi-account Claude proxy

Usage: teamclaude [command] [options]

Commands:
  server              Start the proxy server (default; --headless to skip the TUI)
  import              Import credentials from Claude Code
  login               OAuth login via browser (over SSH: copy/paste, as --token)
  login --token       OAuth login via copy/paste (no local callback; for headless/remote)
  login --long-lived --name <name>
                      Copy/paste login for a one-year token, as claude setup-token
                      makes: inference only, never refreshed, no usage reads
  login --codex       Codex (ChatGPT) login via browser; on a terminal the address
                      the browser lands on can be pasted instead (--no-browser)
  login --api         Add an API key account (a last resort by default:
                      --priority <n> to place it, 0 = level with the rest)
  env [--mitm|--no-mitm]
                      Print export lines to point Claude Code at the proxy, for
                      'eval "$(teamclaude env)"'. MITM forward-proxy unless the
                      config's defaultClientMode is "base-url"; a flag decides
                      per call. Handy for agent multiplexers that spawn claude
                      themselves instead of via 'teamclaude run'
  run [--codex] [--no-mitm] [--auto-fallback] [--no-surfaces] [--statusline] [-- args...]
                      Run Claude Code through the proxy (errors if it's down,
                      unless --auto-fallback launches claude directly instead).
                      Routes via an HTTPS forward proxy + local CA by default, so
                      even hardcoded api.anthropic.com endpoints are intercepted;
                      --no-mitm uses base-URL routing only. Set TC_ACCT to pin
                      the session to one account (see Environment below).
                      --codex runs the Codex CLI on the pool's Codex accounts
                      instead; --no-mitm then points it at the proxy with -c
                      overrides, leaving ~/.codex/config.toml alone
  alias               Print a shell alias so plain 'claude' routes via the proxy
                      (--install to write it to your shell rc; --uninstall to remove)
  codex-config        Print the config.toml entry that points every Codex CLI on
                      this machine at the proxy (--install to write it to
                      ~/.codex/config.toml, or $CODEX_HOME; --uninstall to remove).
                      With it in place Codex fails while the proxy is down
  service <sub>       Run the proxy as a user service that starts at login and
                      restarts on its own: install | uninstall | status | print
                      (LaunchAgent on macOS, systemd --user unit on Linux;
                      'print' writes the unit to stdout without touching anything)
  encryption [<sub>]  Store the config's credentials encrypted under a key kept
                      in the Secure Enclave, the login keychain or a TPM:
                      status (default) | setup [keychain|secure-enclave|
                      systemd-creds|clevis] | on | off. The running server, or
                      the next to start, rewrites the file
  status [--json]     Show rich proxy/account/probe status (live)
                      Use --color=always|never to control ANSI colors
  attach              Open the live dashboard against a running server; s
                      switches account, R reloads config, q leaves it running
  dashboard           Open the web dashboard of a running server in the browser
  accounts            List configured accounts
  switch [NAME]       Make the running server prefer one account (as 's' in the
                      TUI does); with no NAME, list accounts and mark the current
                      --session [ID] moves only that session ($CLAUDE_CODE_SESSION_ID
                      by default), as does exactly --session [ID] --to NAME (NAME
                      last, verbatim); --session --clear drops its pin; --session
                      alone prints its account and move advice (--json), and
                      --session --stay declines that advice for the cooldown
  statusline          Claude Code status line: reads its JSON on stdin, prints the
                      session's account, weekly usage per account and any move
                      advice; prints a neutral line when the server is down.
                      --chain prints the configured status line's output first
  stop-hook           Claude Code Stop hook: reads its JSON on stdin, prints a
                      notice when the move advice newly applies (nothing while
                      sessionAdvice is off); never fails the turn
  remove <name>       Remove an account (by name or email; --org to disambiguate)
  disable <name>      Temporarily exclude an account from rotation
  enable <name>       Re-enable a disabled account (also clears a stuck error)
  cordon <name>        Send no new conversations to an account; the ones already
                      on it stay there until they finish (uncordon <name> to end)
  release <name>      Unpin the conversations on an account, leaving it in service;
                      each is placed again on its next request
  priority <name> <n> Set rotation priority (lower = preferred; --first/--last)
  ends <name> <time>  Record when an account stops being usable, so it is spent
                      before then: an ISO date or date-time, or epoch ms; a date
                      alone is the start of that day, local time (--clear to unset)
  rename <name> <new> Rename an account, updating the routes that list it
  route [list|add|rm] Per-model routing: pin model globs to specific accounts
                      (add <name> --match "<glob>" [--accounts "<name>"] [--bucket <b>])
  routing <name> [url|none]
                      Per-account egress proxy: send ALL of one account's
                      traffic (completions, token refresh, quota) through its
                      own proxy — http/socks4/socks4a/socks5/socks5h, optional
                      user:pass@ auth; 'none' clears it (also: login --routing)
  threshold [pct]     Utilization at which rotation leaves an account (1-100);
                      per bucket with 'unified7d=90', and '=default' drops one
  distribute [on|off|adaptive|load]
                      Spread new sessions across equal-priority accounts, each
                      pinned to its own for cache reuse (off by default);
                      'adaptive' concentrates them by remaining weekly credit
                      and load (--scoring burndown|pressure; burndown, the
                      default, ignores reset times); 'load' places each new
                      session on the account that served the fewest requests
                      in the last ten minutes
  expiry [on|off]     Expiry-pressure routing: prefer accounts whose weekly quota
                      is ample and resets soonest (off by default; --tolerance
                      <ratio>, --reclaim-hours <hours>, --no-preempt)
  probe [off|secs]    Opt-in background quota refresh for idle accounts
                      (off by default; reads usage endpoint, spends no quota)
  warmup [off|secs]   Opt-in: keep idle accounts' 5h timers running by sending
                      a minimal claude request to each (spends a little quota)
  warmup reset HH:MM --timezone Area/City
                      Schedule daily warm-up for a target reset in an IANA zone
  warmup rolling HH:MM --timezone Area/City
                      Anchor a continuous five-hour reset cadence in an IANA zone
  api <path>          Call an API endpoint with account credentials
  callback login      Sign this install in to callback.net (prints a URL to
                      approve in a browser, then asks for the code it shows;
                      --no-browser to not open one).
                      While signed in, OAuth account tokens are kept in step
                      with every other signed-in install of yours
  callback status     Show who is signed in to callback.net
  callback sync       Reconcile the running server with the store now
  callback logout     Revoke that session and forget it
  local install       Download oxinfer for local AI (localAI.version), verify
                      its SHA-256 against the GitHub release, and install it
  local status        Show the local AI instance (state, pid, port, version)
  update              Check for a newer teamclaude and install it (with npm or
                      pnpm, whichever installed this copy)
  version             Print the installed version
  help                Show this help

Options:
  --name NAME         Set account name (import/login)
  --routing URL       Per-account egress proxy for the account being added
                      (import/login), e.g. socks5h://alice:s3cret@host:1080 —
                      every connection for it tunnels through this proxy, the
                      sign-in included. Signing in again with --name reuses the
                      routing the account already has; --routing none signs in
                      without a proxy and clears it
  --no-check          Skip the proxy test that --routing and 'routing <url>' run
                      first (for a proxy that is not up yet)
  --org NAME|UUID     Disambiguate when an email spans multiple orgs (remove/priority/api)
  --from PATH         Credentials path (import, default: ~/.claude/.credentials.json;
                      on macOS the default falls back to the Keychain)
  --json JSON         Import from inline JSON (import), e.g.:
                      --json '{"accessToken":"...","refreshToken":"...","expiresAt":1234}'
  --log-to DIR        Log requests/responses to DIR (server, one file per request)
  --log-upload        Diagnostics (server): log requests to a private directory
                      (~/.cache/teamclaude/log-upload, replacing --log-to), bundle
                      the logs into zips and upload them to callback.net, deleting
                      them once sent; what a previous run left is sent at start.
                      Sends full prompts and responses off this machine
  --activity-log FILE Append TUI activity lines to FILE (server; works in headless mode too)
  --headless          Run the server without the interactive TUI (for backgrounding)
  --no-mitm           (run) skip the forward proxy; route via ANTHROPIC_BASE_URL only
  --codex             (run) launch the Codex CLI instead of Claude Code
  --auto-fallback     (run) if the proxy is down, launch claude directly instead
                      of erroring out (bypasses the proxy: no rotation)
  --no-surfaces       (run) do not add teamclaude's plugin (/switch, Stop hook)
                      or status line to the claude session
  --statusline        (run) add teamclaude's status line (the session's account,
                      every account's usage) to the claude session; the
                      config's runStatusLine: true does it for every run

Environment:
  TC_ACCT             Pin a session to ONE account, bypassing rotation. Works in
                      both modes. Accepts accountUuid, orgUuid,
                      accountUuid/orgUuid, or a display name/email:
                        TC_ACCT=me@example.com teamclaude run
                      A comma list of API-key accounts (TC_ACCT=a,b,c) moves
                      along the list when billing refuses the current one; a
                      list of subscriptions keeps the session to them, in
                      order, moving on when one's quota is spent.
                      Prefer a UUID for anything scripted: display names are
                      rewritten when an email gains a second org. Read by 'run'
                      and 'env', then removed from the environment so it never
                      reaches claude or the tools it spawns. An unknown account
                      is refused rather than silently rotated.
  TEAMCLAUDE_CONFIG   Path to the config file (default below)
  TEAMCLAUDE_DISABLE_AUTOUPDATE=1
                      Skip the background self-update check
  Every TEAMCLAUDE_* variable is also read as TEAMROUTER_*, which wins when
  both are set: the project is being renamed to TeamRouter, and 'teamrouter'
  already runs this same CLI. See github.com/KarpelesLab/teamclaude/issues/72.

The server always accepts both base-URL and proxy/CONNECT clients, so instances
launched with and without --no-mitm can share one server.

A running server re-syncs accounts from config on POST /teamclaude/reload
(local only). add/login/enable/disable/priority trigger it automatically.
POST /teamclaude/switch {"account": "<name>"} makes one account the preferred
one, which is what 'teamclaude switch' calls.

MCP endpoint (off by default). With "proxy": { "mcp": "read" } the server
serves its status, quota and settings as MCP tools at /teamclaude/mcp; "full"
adds the tools that change them (switch, enable/disable, priority, remove,
threshold, distribute, probe, warmup, routes, routing, blocked models, client
mode).
Connect Claude Code with:
  claude mcp add --transport http teamclaude http://localhost:3456/teamclaude/mcp
Same gates as the other /teamclaude/ routes. A named client key is served
read-only even in "full" mode: the write tools answer to the shared proxy key
and to local callers. With no proxy key configured, only local callers are served.

CLIProxyAPI-compatible usage API (off by default). With
"proxy": { "cliproxyApi": "read" } a usage dashboard that reads CLIProxyAPI's
management API sees every subscription account: GET /v0/management/auth-files
lists them, and POST /v0/management/api-call answers the Claude and Codex usage
URLs from the quota the server already tracks. Nothing is relayed upstream and
no credential leaves the proxy. The dashboard's management key is the proxy key
(or a client key), sent as Authorization: Bearer.

Upstream proxy. On a host with no direct route to the internet, set
"upstreamProxy": "http://user:pass@host:3128" (or just "host:3128") and every
outbound connection — request forwarding, OAuth login, token refresh, profile
and usage — is CONNECT-tunneled through it, TLS end to end. HTTPS_PROXY /
ALL_PROXY are honored when the config says nothing, NO_PROXY exempts hosts, and
"upstreamProxy": false ignores the environment entirely. Settable live in the
TUI settings screen. Distinct from "proxy" (the local port Claude Code talks to)
and from sx.org (a specific residential-egress provider with its own policy).

Per-account routing. One account can have its own egress proxy instead: set
"routing": "socks5h://user:pass@host:1080" on the account, or run
'teamclaude routing <name> <url>', or pass --routing to login/import. Every
connection for that account — forwarding, token refresh, profile, usage and
quota — tunnels through that proxy with TLS end to end; no other account is
affected, and the account bypasses both the fleet upstream proxy and sx (its
contract is that its traffic never leaves by another path). Schemes: http
(CONNECT), socks4, socks4a, socks5, socks5h — the a/h forms resolve hostnames
at the proxy; optional user:pass@ auth (SOCKS4 takes a username only). A bare
host:port is http. Shown masked in 'accounts', status, and the TUI.
A new URL is tested before it is saved (a tunnel to the account's upstream, no
request sent); --no-check skips that, and 'routing <name> --check' tests the
one an account already has. 'login --name <account>' signs a routed account in
again through the routing it already has. If the proxy goes down, the request
fails over to the next account and the routed one sits out for 30 seconds.

Egress pin (opt-in, off unless configured). Set "egress": { "pin": "auto" } to
hold requests whenever the exit IP is not the pinned one — a VPN that dropped
mid-session otherwise sends the request from an unexpected region, and upstream
answers 403, which Claude Code reports as a dead session and demands a re-login.
"auto" pins whatever address the server sees first; an explicit IP (or a list of
them) pins those. Held requests wait up to holdSeconds (default 120), then get a
503. See config.example.json.

A global install made with npm or pnpm self-updates in the background (checked
once/day, applied on the next launch). Disable with TEAMCLAUDE_DISABLE_AUTOUPDATE=1 or
"autoUpdate": false in the config.

Config: ${getConfigPath()} (a ~/.config/teamrouter.json is used when it exists)
Crash log: ${getCrashLogPath()} (server; written when the process dies unexpectedly)
`);
}

// ── shared account upsert ────────────────────────────────────

/** Short human label for an account's organization, for disambiguating names. */
function orgLabel(a) {
  return a.orgName || (a.orgUuid ? a.orgUuid.slice(0, 8) : 'org');
}

/**
 * @param {string | null | undefined} name
 * @param {Record<string, any>} creds
 * @param {string} [source]
 * @param {import('./account-routing.js').RoutingProxy|null} [routing] - the
 * account's own egress proxy (see loginRouting). The profile lookup below (and
 * the token refresh it may need first) is already that account's traffic, so
 * it goes the same way; null leaves every call on the fleet path.
 * @param {boolean} [storeRouting] - false when `routing` was borrowed from the
 * existing entry rather than given with --routing: used, never written. True
 * with a null `routing` is `--routing none`: the entry's routing is cleared.
 * @param {{ fatal?: boolean, notify?: boolean, renew?: string | null }} [opts] The CLI exits on an
 *   unidentifiable account and pokes a running server afterwards. The TUI's
 *   login runs INSIDE that server: it must survive a failed login (`fatal:
 *   false` throws instead) and reloads itself rather than over HTTP.
 *   `renew` names the entry this sign-in is meant to renew (the dashboard's
 *   `account`): the credentials are saved onto that entry, and a sign-in that
 *   is another account or organization throws WrongAccountError with nothing
 *   written (signInMatchesEntry).
 * @returns {Promise<{ action: 'updated' | 'added', name: string }>}
 */
async function upsertOAuthAccount(name, creds, source = 'unknown', routing = null, storeRouting = false, { fatal = true, notify = true, renew = null } = {}) {
  // Fetch profile to auto-name and deduplicate by account+org identity. A
  // credentials file is routinely past its access token's hour while its
  // refresh token is still good, so a stale token is renewed first and the
  // renewed pair is what gets saved below — `creds` is the set to write.
  const userNamed = !!name;
  // A long-lived token (long-lived.js) is not asked: the profile endpoint
  // needs a scope it does not carry and would answer 403. What stands in is
  // the shape of a profile that could not be read, so the account goes by the
  // name given, which loginCommand has already required, and by the account
  // its sign-in's token response named, when it named one (startOAuthLogin).
  const longLived = creds.longLived === true;
  // The refresh goes through the callback.net lock when this install is
  // signed in there: the token being imported may be one the store holds, and
  // so one other installs hold too.
  /** @type {{ creds: Record<string, any>, profile: Record<string, any> }} */
  const identified = longLived ? { creds, profile: { error: 'a long-lived token cannot read its profile', status: null } } : await profileForCredentials(creds, routing, {
    // A renewal retires the token being imported, so the key the save may need
    // is fetched before it: a key command that fails then loses nothing.
    renew: async (c) => {
      await prepareKey(await loadConfig({ applyProxy: false }));
      const renewed = await refreshOutsideProxy({ name: name || 'imported account', type: 'oauth', accessToken: c.accessToken, refreshToken: c.refreshToken, expiresAt: c.expiresAt, refreshTokenExpiresAt: c.refreshTokenExpiresAt }, (o) => refreshAccessToken(c.refreshToken, undefined, routing, o), { force: true });
      if (!renewed) throw new Error('token not renewed');
      return renewed;
    },
  });
  creds = identified.creds;
  const profile = identified.profile;
  const profileOk = profile && !profile.error;

  if (!canUpsertOAuthAccount(profile, userNamed)) {
    // The profile error quotes the upstream's response body: one plain line.
    const why = `Could not identify OAuth account — ${profile?.error ? sanitizeText(profile.error) : 'profile unavailable'}`;
    // --name is the documented way past a profile the proxy could not read, but
    // it is not a way past a token the upstream refused: suggesting it there
    // would be pointing at the one door this no longer opens.
    const advice = isTokenRejection(profile)
      ? 'The upstream rejected this token and it could not be refreshed. Run `teamclaude login` to get a fresh one.'
      : 'Retry with valid credentials, or pass --name to add the account without profile detection.';
    // The TUI shows one line per event, so the advice rides along in the message.
    if (!fatal) throw new Error(`${why}. ${advice}`);
    console.error(why);
    console.error(advice);
    process.exit(1);
  }

  if (!longLived && !profileOk) {
    console.error(`Warning: importing named account without profile detection — ${profile?.error ? sanitizeText(profile.error) : 'profile unavailable'}`);
  }
  if (!name && profile?.email) {
    name = profile.email;
    const tier = profile.hasClaudeMax ? 'Max' : profile.hasClaudePro ? 'Pro' : null;
    if (tier) console.log(`Detected Claude ${tier} account: ${profile.email}`);
  }
  // The login or import that produced `creds` ran between the caller's config
  // load and this save — a browser flow can take minutes — and a running server
  // may have rotated another account's refresh token on disk meanwhile. Saving
  // a copy loaded before that would put the dead token back, and the account
  // would fail on its next restart. So the whole upsert runs against a fresh
  // read of the file: only this account's row (and, in the multi-org case, the
  // display name of its namesakes) changes; every other row stays as it is on
  // disk.
  /** @type {{ action: 'updated' | 'added', name: string }} */
  let outcome = { action: 'added', name: name || '' };
  /** @type {Record<string, any>|null} */
  let signedIn = null;
  // Another entry holding the name a long-lived login was given with --name,
  // when the login was saved onto a different one (see below).
  let namesake = false;
  const config = await atomicConfigUpdate(config => {
    if (!name) {
      const n = config.accounts.filter(a => a.name.startsWith('account-')).length + 1;
      name = `account-${n}`;
    }

    const account = {
      name,
      type: 'oauth',
      source,
      // A long-lived login's is what its token response named: as a profile
      // does for any other login, it decides which entry this is, so a token
      // signed in as another account is not saved under this one's ids.
      ...oauthIdentityFields(longLived ? creds : profile),
      organizationType: profile?.organizationType || null,
      rateLimitTier: profile?.rateLimitTier || creds.rateLimitTier || null,
      seatTier: profile?.seatTier || null,
      hasClaudeMax: profile?.hasClaudeMax ?? null,
      hasClaudePro: profile?.hasClaudePro ?? null,
      accessToken: creds.accessToken,
      refreshToken: creds.refreshToken,
      expiresAt: creds.expiresAt,
      // Key absent rather than null when --routing was not passed: on a
      // re-login updateAccountEntry spreads incoming over prev, so the routing
      // the entry already had survives instead of being silently cleared.
      ...(routing && storeRouting ? { routing: routingToUrl(routing) } : {}),
      ...(longLived && { longLived: true }),
    };
    // No profile was read for a long-lived login, so it states no plan. The
    // keys are left off rather than written as null: onto the entry it
    // updates, what an earlier full login learned about the account stays.
    if (longLived) {
      for (const field of ['organizationType', 'rateLimitTier', 'seatTier', 'hasClaudeMax', 'hasClaudePro']) delete (/** @type {Record<string, any>} */ (account))[field];
    }
    // When the refresh token lapses, if these credentials came with it.
    setRefreshTokenExpiry(account, creds.refreshTokenExpiresAt);

    // Deduplicate by account+org identity (same email in a different org is a
    // distinct account), then by name — but only where the name is not standing in
    // for a different account+org, which is exactly the multi-org case below.
    let idx = findUpsertTarget(config.accounts, account);
    if (renew != null) {
      // Checked against this fresh read, so an entry renamed or removed since
      // the sign-in started is not written to under its old name.
      idx = config.accounts.findIndex((/** @type {Record<string, any>} */ a) => a?.name === renew);
      if (idx < 0) throw new Error(`no account is named "${sanitizeText(renew)}" any more; nothing was saved`);
      if (!signInMatchesEntry(config.accounts, idx, account)) {
        const held = findUpsertTarget(config.accounts, account);
        const who = [profile?.email, account.orgName].filter(Boolean).map(v => sanitizeText(String(v))).join(', ') || 'another account';
        throw new WrongAccountError(`this sign-in is ${who}${held >= 0 ? `, which is the account "${sanitizeText(config.accounts[held].name)}"` : ''}, not the account "${sanitizeText(renew)}"; nothing was saved`);
      }
    }

    if (idx >= 0) {
      // Same account+org: refresh credentials and org info, but keep the existing
      // display name, entry id, and any disk-only fields (e.g. importFrom).
      const prev = config.accounts[idx];
      config.accounts[idx] = updateAccountEntry(prev, account);
      // A sign-in or an import is a new refresh token: the date the row held
      // was about the old one, so it is replaced by the one these credentials
      // came with (the login response, the credential file), or dropped.
      setRefreshTokenExpiry(config.accounts[idx], creds.refreshTokenExpiresAt);
      outcome = { action: 'updated', name: prev.name };
      namesake = longLived && userNamed && prev.name !== name && config.accounts.some((/** @type {Record<string, any>} */ a, /** @type {number} */ i) => i !== idx && a.name === name);
      if (storeRouting && !routing) delete config.accounts[idx].routing; // --routing none
      console.log(`Updated account "${prev.name}"`);
      if (!storeRouting) noteUnusedRouting(prev, routing);
    } else {
      // Not under the name it was given, or its profile's email, when an
      // API-key account holds that name (apiKeyNamed). A --name of one was
      // refused before anything was spent (refuseApiKeyName); this catches a
      // name known only now (a profile's email, or a sign-in as another
      // account than the OAuth entry of that name), whose token is then
      // dropped. The " (org)" name a second organization gets below is not
      // checked. Thrown, the update is abandoned and nothing is written.
      if (apiKeyNamed(config.accounts, account.name)) throw new ConfigOpError(apiKeyNameRefusal(account.name, fatal));
      // New org for this person: if another entry shares the accountUuid, the bare
      // email name would collide — disambiguate both with " (org)".
      if (!userNamed && account.accountUuid) {
        const collisions = config.accounts.filter(
          a => a.accountUuid === account.accountUuid && !sameIdentity(a, account)
        );
        if (collisions.length > 0) {
          for (const c of collisions) {
            if (!c.name.includes(' (')) c.name = `${c.name} (${orgLabel(c)})`;
          }
          account.name = `${name} (${orgLabel(account)})`;
        }
      }
      config.accounts.push(account);
      outcome = { action: 'added', name: account.name };
      console.log(`Added account "${account.name}"`);
    }
    signedIn = config.accounts[idx >= 0 ? idx : config.accounts.length - 1];
  }).catch((/** @type {any} */ err) => {
    // A refusal above; the TUI's login reports it as its failure.
    if (!(err instanceof ConfigOpError) || !fatal) throw err;
    console.error(err.message);
    process.exit(1);
  });
  // Said once the entry is known: one that already holds the account the
  // token answer named is renewed under its own name, not the one given.
  if (longLived) console.log(`A long-lived token serves inference only: saved as "${outcome.name}", with no profile lookup.`);
  // A renewal meant for the entry named with --name that the token answer
  // placed on another one: the named entry keeps its old token, which lapses.
  if (namesake) {
    console.log(`"${sanitizeText(name)}" was left as it is: this token is for the account "${sanitizeText(outcome.name)}" already holds. If "${sanitizeText(name)}" was an earlier long-lived login of the same account, remove it with: teamclaude remove ${JSON.stringify(sanitizeText(name))}`);
  }
  console.log(`Saved to ${getConfigPath()}`);
  // Before the server is told: its reload pass would otherwise read a tombstone
  // for an account that was just signed in again and remove it.
  if (signedIn) await recordSignInWithCallback(signedIn);
  if (notify) await notifyRunningServer(config);
  return outcome;
}

// ── config sync helpers ─────────────────────────────────────

/**
 * Find the config entry a running account came from, by entry id only; -1 when
 * no row carries its id.
 *
 * There is deliberately no identity fallback (mirroring syncRefreshedTokens).
 * sameIdentity is not one-to-one: it compares organization only when BOTH
 * records carry one and falls back to the name otherwise, so for one person
 * holding accounts in two organizations — the case the identity module exists
 * for — both rows match and the first one wins. Resolving a token write that way
 * records one account's refresh-token family against another account's row
 * (#203), and on a fleet holding other people's accounts that is a credential
 * crossing. A -1 means the write is skipped: an account the file no longer
 * describes has no row of its own, and any row picked for it would be another
 * account's.
 *
 * The id is exact and survives the refresh that rewrites the credential. A file
 * written before the field existed gets its ids persisted at startup
 * (loadConfigWithIdsOnDisk), so the in-memory ids are the on-disk ids.
 */
function findConfigAccount(diskConfig, account) {
  if (!account?.id) return -1;
  return diskConfig.accounts.findIndex(a => a?.id === account.id);
}

/**
 * The config, with any entry id the file lacked written to it first, so the ids
 * in the copy handed out are the ids on disk; a first run creates the file.
 *
 * Every later token write pairs its row by id and re-reads the file to do it. A
 * config written before the field existed has ids in memory only, and the
 * re-read would mint a second, different set — nothing would pair until the
 * next start, and refreshed tokens would never reach disk. A file that already
 * carries a complete, unique set is not written, and its read takes no lock.
 *
 * Through loadConfigEnsuringIds, which writes missing ids under the config lock
 * and hands out the read it wrote. This used to save the copy loaded first,
 * read outside the lock, over the whole file, and whatever another writer had
 * saved since that read was lost: a refresh token the running server had
 * rotated went back to its old, dead value.
 * @param {{ convertSecrets?: boolean }} [opts]
 */
async function loadConfigWithIdsOnDisk(opts) {
  // null when there is no file: the one created then has no accounts, so no
  // id to write.
  return (await loadConfigEnsuringIds(opts)) ?? await loadOrCreateConfig();
}

// ── helpers ─────────────────────────────────────────────────

// Is `url` a /tc-acct/<name> account pin aimed at OUR proxy? Parsed rather than
// prefix-matched so every local spelling counts (localhost, 127.0.0.1, [::1]),
// while a pin URL for a different host/port is not ours to honour.
function isLocalAccountPin(url, port) {
  if (!url) return false;
  let u;
  try { u = new URL(url); } catch { return false; }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  // An omitted port means the scheme default, which still matches a proxy that
  // happens to run on 80/443.
  const urlPort = u.port || (u.protocol === 'https:' ? '443' : '80');
  return isLocal && urlPort === String(port) && u.pathname.startsWith('/tc-acct/');
}

function argValue(flag) {
  const i = args.indexOf(flag);
  return (i >= 0 && args[i + 1]) ? args[i + 1] : null;
}

/**
 * Apply a settings change to the config as it is on disk now, and save it.
 *
 * The change runs inside atomicConfigUpdate, on a fresh read taken under the
 * config lock. A command that changed the copy it loaded at its start and saved
 * that replaced the whole file with it, and a refresh token the running server
 * had rotated in between went back to its old, dead value: the account failed
 * with invalid_grant at the next restart (#675, #691).
 *
 * A refused change exits with its message. The updater throwing is what leaves
 * the file unwritten, and the lock is released before the exit; so `change`
 * must throw a ConfigOpError rather than exit itself.
 * @template T
 * @param {(disk: any) => T} change
 * @returns {Promise<{ config: any, result: T }>} the config as written, and what `change` returned
 */
async function updateConfigOrExit(change) {
  /** @type {any} */
  let result;
  try {
    const config = await atomicConfigUpdate((/** @type {any} */ disk) => { result = change(disk); });
    return { config, result };
  } catch (err) {
    if (!(err instanceof ConfigOpError)) throw err;
    console.error(err.message);
    process.exit(1);
  }
}

// Keep the terminal title in sync with the active account (e.g. "teamclaude 2/4
// work") so a backgrounded or tabbed `teamclaude server` is glanceable. TTY-only
// — never emit escapes into a pipe, a `--log-to` redirect, or a systemd journal;
// opt out entirely with TEAMCLAUDE_NO_TITLE. Polls (rather than hooking every
// currentIndex mutation) and writes only when the title actually changes.
// Returns an idempotent stop() that restores the shell's previous title.
function startTerminalTitleUpdater(accountManager) {
  const out = process.stdout;
  if (!out.isTTY || envVar('NO_TITLE')) return () => {};

  let last = null;
  const render = () => {
    const total = accountManager.accounts.length;
    const index = Math.min(accountManager.currentIndex || 0, Math.max(0, total - 1));
    const name = accountManager.accounts[index]?.name || null;
    const title = formatTerminalTitle({ index, total, name });
    if (title !== last) { last = title; out.write(titleSequence(title)); }
  };

  out.write(TITLE_STACK_PUSH); // save whatever title the shell had
  render();
  const timer = setInterval(render, 2000);
  timer.unref?.();

  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    try { out.write(TITLE_STACK_POP); } catch { /* terminal gone */ }
  };
  process.on('exit', stop); // backstop for exits that bypass shutdown()
  return stop;
}

// Best-effort: tell a running server (if any) to re-sync accounts from config so
// CLI changes take effect without a restart. A closed local port refuses the
// connection immediately, so this is a no-op (and near-instant) when nothing is
// running. Reload picks up new and removed accounts, credential, priority, and
// enable/disable changes, plus eventLogging and blockedModels edits. A server
// that answers but does not reload is reported: the change then waits for its
// next start, which may fail for the same reason.
/** @returns {Promise<import('./encryption-setup.js').ReloadOutcome>} */
async function notifyRunningServer(config) {
  const port = config?.proxy?.port;
  if (!port) return { state: 'absent' };
  let res;
  try {
    res = await fetch(`http://localhost:${port}/teamclaude/reload`, {
      method: 'POST',
      headers: { 'x-api-key': config.proxy?.apiKey || '' },
    });
  } catch { return { state: 'absent' }; /* no server running — nothing to notify */ }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const reason = typeof data.error === 'string' ? data.error : `HTTP ${res.status}`;
    console.error(`[TeamClaude] The running server did not reload: ${reason}`);
    return { state: 'refused', reason };
  }
  /** @type {string[]} */
  const parts = [];
  if (data.added) parts.push(`+${data.added} new account`);
  if (data.removed) parts.push(`-${data.removed} removed account`);
  console.log(`Reloaded running server${parts.length ? ` (${parts.join(', ')})` : ''}.`);
  return { state: 'reloaded' };
}

// Quick liveness probe: is something listening on the local proxy port?
// A successful TCP connect is enough (the proxy is local). Times out fast so a
// down proxy doesn't add noticeable latency to `claude` launches via the alias.
function isProxyUp(port, timeout = 600) {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = up => { socket.destroy(); resolve(up); };
    socket.setTimeout(timeout);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => resolve(false));
  });
}

function handleServerListenError(err, port) {
  if (err.code === 'EADDRINUSE') {
    console.error(`[TeamClaude] Port ${port} is already in use.`);
    console.error('Another TeamClaude proxy may already be running.');
    console.error('Check the existing server with: teamclaude status');
    console.error(`Find the listener with: lsof -nP -iTCP:${port} -sTCP:LISTEN`);
  } else if (err.code === 'EACCES') {
    console.error(`[TeamClaude] Permission denied while listening on port ${port}.`);
    console.error('Choose a non-privileged port in the TeamClaude config.');
  } else {
    console.error(`[TeamClaude] Failed to listen on port ${port}: ${err.message}`);
  }
  process.exit(1);
}
