import { credentialFileFor } from './resolve-accounts.js';
import { sameIdentity, distinctAccounts } from './identity.js';
import { safeLine } from './safe-text.js';
import { removedAccountIds, addedAccountIds, configIndexFor } from './account-pairing.js';
import { ensureAccountIds } from './account-id.js';
import { accountSwitchThreshold, accountAllowsExtraUsage, accountRouting, accountEndsAt, isLongLived } from './account-manager.js';
import { localListener } from './upstream-proxy.js';
import { providerOf } from './provider.js';
import { accountCredit } from './api-credit.js';

// A long-lived login sets `longLived` and drops `importFrom` on disk; a config
// row still holding the old pair would write it back on the next save. Only
// that login's removal of `importFrom` is mirrored: on a row that is not
// long-lived the key is left as a reload has always left it.
/** @param {Record<string, any>} cfgAcct @param {Record<string, any>} diskAcct */
function mirrorCredentialSource(cfgAcct, diskAcct) {
  if (diskAcct.longLived === true) cfgAcct.longLived = true; else delete cfgAcct.longLived;
  if (diskAcct.longLived === true && !diskAcct.importFrom) delete cfgAcct.importFrom;
}

// Mirror a disk row onto its memConfig entry: the TUI save stencil rebuilds
// diskConfig.accounts from config.accounts as `{ ...diskAcct, ...live }`,
// so a stale key there would win the spread and silently overwrite this
// disk edit on the next save — and the following reload would then revert
// the running account too. Delete-on-absence keeps the saved JSON clean,
// the same shape a hand edit produces.
/** @param {Record<string, any>} cfgAcct @param {Record<string, any>} diskAcct */
function mirrorRowOntoEntry(cfgAcct, diskAcct) {
  if (diskAcct.upstream) cfgAcct.upstream = diskAcct.upstream; else delete cfgAcct.upstream;
  if (diskAcct.modelMap) cfgAcct.modelMap = diskAcct.modelMap; else delete cfgAcct.modelMap;
  if (diskAcct.stripRequestFields) cfgAcct.stripRequestFields = diskAcct.stripRequestFields; else delete cfgAcct.stripRequestFields;
  if (diskAcct.messageThreads === true) cfgAcct.messageThreads = true; else delete cfgAcct.messageThreads;
  if (diskAcct.maxUsage != null) cfgAcct.maxUsage = diskAcct.maxUsage; else delete cfgAcct.maxUsage;
  if (diskAcct.maxSpend != null) cfgAcct.maxSpend = diskAcct.maxSpend; else delete cfgAcct.maxSpend;
  if (diskAcct.switchThreshold != null) cfgAcct.switchThreshold = diskAcct.switchThreshold; else delete cfgAcct.switchThreshold;
  if (diskAcct.routing) cfgAcct.routing = diskAcct.routing; else delete cfgAcct.routing;
  if (diskAcct.credit != null) cfgAcct.credit = diskAcct.credit; else delete cfgAcct.credit;
  if (diskAcct.priority != null) cfgAcct.priority = diskAcct.priority; else delete cfgAcct.priority;
  // The TUI's reorder writes this key onto the entry, so after one
  // arrangement every entry carries a value for a hand edit to lose to.
  if (Number.isFinite(diskAcct.displayOrder)) cfgAcct.displayOrder = diskAcct.displayOrder; else delete cfgAcct.displayOrder;
  if (diskAcct.disabled) cfgAcct.disabled = true; else delete cfgAcct.disabled;
  if (diskAcct.cordoned) cfgAcct.cordoned = true; else delete cfgAcct.cordoned;
  // As written, not as parsed: the entry keeps the operator's own text.
  if (diskAcct.endsAt != null) cfgAcct.endsAt = diskAcct.endsAt; else delete cfgAcct.endsAt;
  if (diskAcct.allowExtraUsage === true) cfgAcct.allowExtraUsage = true; else delete cfgAcct.allowExtraUsage;
  if (diskAcct.preferExtraUsage === true) cfgAcct.preferExtraUsage = true; else delete cfgAcct.preferExtraUsage;
  if (diskAcct.afterResets === true) cfgAcct.afterResets = true; else delete cfgAcct.afterResets;
  // Both polarities are mirrored, unlike the flags above: `false` is the
  // side of this key that does something, so a stale mirror of either value
  // would win the save stencil's spread and undo the disk edit.
  if (typeof diskAcct.autoRedeemReset === 'boolean') cfgAcct.autoRedeemReset = diskAcct.autoRedeemReset;
  else delete cfgAcct.autoRedeemReset;
  mirrorCredentialSource(cfgAcct, diskAcct);
}

/**
 * Sync accounts from disk config: add new accounts and refresh credentials
 * for existing ones (handles re-imported OAuth tokens, rotated API keys, etc.).
 * Returns { added, removed }: accounts picked up from disk, and running
 * accounts dropped because their disk entry is gone.
 * @param {Record<string, any>} diskConfig
 * @param {Record<string, any>} memConfig
 * @param {import('./account-manager.js').AccountManager} accountManager
 */
export async function syncAccountsFromDisk(diskConfig, memConfig, accountManager) {
  let added = 0;
  // Greedy 1:1 pairing of disk entries to in-memory accounts, account+org aware.
  // Each disk entry claims at most one unclaimed manager account, so multiple
  // same-person/different-org entries pair correctly instead of all matching the
  // first one with that accountUuid.
  const claimed = new Set();
  const claim = (/** @type {Record<string, any>} */ diskAcct) => {
    const byId = fileBackedById(accountManager.accounts, claimed, diskAcct);
    if (byId >= 0) {
      claimed.add(byId);
      return byId;
    }
    for (let i = 0; i < accountManager.accounts.length; i++) {
      if (!claimed.has(i) && sameIdentity(accountManager.accounts[i], diskAcct)) {
        claimed.add(i);
        return i;
      }
    }
    return -1;
  };

  // The memConfig list needs the same greedy 1:1 pairing, for the same reason
  // and then some: it is not index-aligned with the manager (resolveAccounts
  // drops credential-less entries at startup, shifting every later index), and
  // its entries never receive the org backfill below, so a first-match scan
  // pairs an unorged entry with whichever same-uuid disk entry comes first.
  const cfgClaimed = new Set();
  const claimConfig = (/** @type {Record<string, any>} */ diskAcct) => {
    const byId = fileBackedById(memConfig.accounts, cfgClaimed, diskAcct);
    if (byId >= 0) {
      cfgClaimed.add(byId);
      return memConfig.accounts[byId];
    }
    for (let i = 0; i < memConfig.accounts.length; i++) {
      if (!cfgClaimed.has(i) && sameIdentity(memConfig.accounts[i], diskAcct)) {
        cfgClaimed.add(i);
        return memConfig.accounts[i];
      }
    }
    return null;
  };

  // The TUI's remove changes memory first and saves second. A reload landing
  // between the two reads the file the save has not rewritten yet, finds a row
  // with no running account, and would add it straight back — after which the
  // save writes it back too. The ids are recorded for exactly that window
  // (cleared once the save lands), so a row naming one is the removal itself,
  // not a new account (#422).
  const removed = removedAccountIds(memConfig);
  for (const diskAcct of diskConfig.accounts) {
    if (diskAcct?.id && removed.has(diskAcct.id)) continue;
    const mgrIdx = claim(diskAcct);
    // Claimed once per disk entry and reused below. Calling claimConfig twice
    // for one entry would consume two different config rows.
    const cfgAcct = claimConfig(diskAcct);

    if (mgrIdx < 0) {
      // No manager account — which is NOT the same as "not yet known".
      // resolveAccounts drops every entry without a usable credential (an oauth
      // entry with no token, or an importFrom whose file has gone away — what
      // logging out of Claude Code produces), so such an entry has no account
      // for the life of the process. Pushing a config row for it on every pass
      // grew the list without bound: the save carried the duplicate to disk, the
      // next reload found another unclaimable row, and the pair compounded
      // (#200, #235).
      //
      // The account is still added, so an entry whose credential reappears heals
      // on the next reload rather than needing a restart. Only the duplicate
      // config row is suppressed.
      if (!cfgAcct) {
        // Genuinely new. Both lists take the same object, so the account is
        // built carrying its entry's id and the two pair from the moment they
        // exist. ensureAccountIds runs between the two: a hand-copied section
        // arrives holding an id this list already uses, and re-minting it before
        // the account is built keeps the pair correct.
        memConfig.accounts.push(diskAcct);
        ensureAccountIds(memConfig.accounts);
        cfgClaimed.add(memConfig.accounts.length - 1);
      } else {
        mirrorCredentialSource(cfgAcct, diskAcct);
        // A known entry, its account built from the row just below. The entry
        // takes the row's name and settings as a paired one does, or the next
        // save writes its own back over the row. An entry left out at startup
        // (no usable credential) gets here on its first reload, so a `rename`,
        // `priority` or `enable` whose notify was that reload came undone.
        // Only from its own row, by id: this pairing goes by identity, and
        // where that is ambiguous (one account uuid in two organizations, a
        // row that does not name its organization) the row can be another
        // account's, whose name and settings would then land on this entry.
        if (cfgAcct.id === diskAcct.id) {
          if (diskAcct.name) cfgAcct.name = diskAcct.name;
          mirrorRowOntoEntry(cfgAcct, diskAcct);
        }
      }
      accountManager.addAccount(diskAcct);
      claimed.add(accountManager.accounts.length - 1);
      added++;
      console.log(cfgAcct
        ? `[TeamClaude] Re-admitting known account "${diskAcct.name}" from config`
        : `[TeamClaude] Picked up new account "${diskAcct.name}" from config`);
      accountManager.events?.add({
        kind: 'control', type: 'account_added', provider: providerOf(diskAcct), account: diskAcct.name,
        message: cfgAcct ? 'Back in the pool from the config file' : 'Added to the pool from the config file',
      });
      continue;
    }

    const mgr = accountManager.accounts[mgrIdx];

    // Backfill org identity and pick up renames/priority onto the running
    // account (e.g. after disk-side org disambiguation or a `priority` change).
    if (diskAcct.orgUuid && !mgr.orgUuid) mgr.orgUuid = diskAcct.orgUuid;
    // The account id too: a long-lived login learns it from its token answer,
    // onto an entry that had none, and a removal made in the running server
    // (the TUI, the MCP endpoint) is recorded under it.
    if (diskAcct.accountUuid && !mgr.accountUuid) mgr.accountUuid = diskAcct.accountUuid;
    if (diskAcct.orgName && !mgr.orgName) mgr.orgName = diskAcct.orgName;
    // Unlike the org, an email written by `teamclaude accounts` or a re-login
    // replaces the running one: it is display-only, so nothing keys on it.
    if (diskAcct.email && mgr.email !== diskAcct.email) mgr.email = diskAcct.email;
    // Only a disk edit is new information. An unchanged field can be older
    // than the running value learned from a profile probe.
    if (cfgAcct) {
      /** @type {Record<string, any>} */
      const planChanges = {};
      for (const field of ['organizationType', 'rateLimitTier', 'seatTier', 'hasClaudeMax', 'hasClaudePro']) {
        if (diskAcct[field] === cfgAcct[field]) continue;
        planChanges[field] = diskAcct[field];
        if (Object.hasOwn(diskAcct, field)) cfgAcct[field] = diskAcct[field];
        else delete cfgAcct[field];
      }
      if (Object.keys(planChanges).length) accountManager.updatePlanMetadata(mgr, planChanges);
    }
    if (diskAcct.name && mgr.name !== diskAcct.name) {
      // A session pin names its account, so it follows the rename (#543).
      accountManager.sessionPins?.rename(mgr.name, diskAcct.name);
      mgr.name = diskAcct.name;
      // So does its entry. Left with the old name, the next save wrote it back
      // over a `teamclaude rename`, while the routes the rename updated kept
      // the new one, which then named no account. Only on a rename: a name the
      // TUI has just given the entry in memory (an import's " (org)") is not on
      // disk yet, and stays until its own save writes it. And only from the
      // entry's own row, by id, for the reason the re-admission above gives.
      if (cfgAcct && cfgAcct.id === diskAcct.id) cfgAcct.name = diskAcct.name;
    }
    // Read as makeAccount reads it, so deleting the key returns the account to
    // the default tier instead of leaving it at the priority it last held (#640).
    const priority = diskAcct.priority || 0;
    if (mgr.priority !== priority) accountManager.setPriority(mgr.index, priority);
    // A list position edited on disk applies on reload for the same reason a
    // priority edit does, and `null` rather than `??` so deleting the field
    // puts the account back among the unplaced instead of leaving it stuck at
    // the position it last held. Display only — see makeAccount.
    mgr.displayOrder = Number.isFinite(diskAcct.displayOrder) ? diskAcct.displayOrder : null;
    // A cap edit applies live for the same reason priority does: it is an
    // operator decision about a running fleet, and waiting for a restart to
    // honour a budget defeats the budget.
    mgr.maxUsage = diskAcct.maxUsage ?? null;
    // A cordon applies on reload too: placement reads it at the next request,
    // and a conversation already on the account is kept there (account-manager.js).
    accountManager.setCordoned(mgr.index, !!diskAcct.cordoned);
    // An end time set, moved or cleared on disk (`teamclaude ends`) is read by
    // the very next selection. Through the constructor's own parse, so a value
    // refused at startup is refused here, and a removed key clears it.
    mgr.endsAt = accountEndsAt(diskAcct);
    mgr.maxSpend = diskAcct.maxSpend ?? null;
    // Same for a per-account switch threshold (#409): thresholdFor() reads it
    // straight off the account, so a disk edit takes effect on the very next
    // selection without a restart, exactly like the fleet-wide setting does.
    // Through the constructor's own range check, so an edit to `98` is refused
    // and reported here as it would be at startup. The config entry below keeps
    // the operator's text as written: this only decides what the gate reads.
    mgr.switchThreshold = accountSwitchThreshold(diskAcct);
    // Same for the extra-usage opt-in, and more so: it decides whether the
    // fleet may spend money, so turning it off on disk must stop that now.
    // Through the constructor's own test, so an entry the fallback cannot bill
    // (an API key, a third-party backend, a Codex login) stays opted out on
    // reload as it was at startup; the warning was makeAccount's to give.
    mgr.allowExtraUsage = accountAllowsExtraUsage(diskAcct);
    mgr.preferExtraUsage = mgr.allowExtraUsage && diskAcct.preferExtraUsage === true;
    // Same for a per-account routing proxy: it is read per request off this
    // object (server.js forwardRequest, ensureTokenFresh, the prober), so a
    // disk edit or a `teamclaude routing` change takes effect on the very next
    // request without a restart. Through the constructor's own parse, so a bad
    // URL is refused and reported here as it would be at startup, and so is
    // one that points back at this server's own listener (memConfig's port is
    // the one the server is bound to; a port edit on disk needs a restart).
    accountManager.setRouting(mgr.index, accountRouting(diskAcct, localListener(memConfig)));
    // Same for the prepaid-credit setting (api-credit.js), through the
    // constructor's own validation: an amount or a renewal day corrected on
    // disk shows on the next status read, and a replaced admin key is read at
    // once rather than after the old key's backoff.
    accountManager.setCreditConfig(mgr.index, accountCredit(diskAcct));
    // Read at the moment a refusal asks whether to spend a reset credit, so a
    // disk edit must land here to bind — and an operator who has just exempted
    // an account is doing so precisely because they do not want the next
    // refusal to spend its credit. Negative-only (see makeAccount): only `false`
    // says anything, so removing the key returns the account to following the
    // fleet-wide `autoRedeemResets`.
    mgr.autoRedeemReset = diskAcct.autoRedeemReset !== false;
    // Read per request by selection (_excludeReserve), so marking or unmarking
    // a last-resort account on disk binds from the next request.
    mgr.afterResets = diskAcct.afterResets === true;
    // Third-party-backend bindings are read per request off this object
    // (`account.upstream || upstream`, `account.modelMap` in server.js), so a
    // disk edit must land here to take effect on reload. `|| null` mirrors the
    // constructor's normalization, letting a removal on disk revert the account
    // to the fleet default instead of sticking on the old value.
    // Re-arm the one-shot operator line whenever either input it reports on
    // changes — the setting, or the upstream it was reported for. An operator
    // who takes `messageThreads` back off, or who moves the account to a
    // different backend, needs to be told again that continues are refused;
    // otherwise their only signal stays silent. Read before the assignments
    // below, which are what it compares against.
    if (mgr.upstream !== (diskAcct.upstream || null)
      || mgr.messageThreads !== (diskAcct.messageThreads === true)) mgr.threadRefusalReported = false;
    mgr.upstream = diskAcct.upstream || null;
    mgr.modelMap = diskAcct.modelMap || null;
    // Read per request like the two above (server.js rewriteRequestBody), and
    // missing from this sync until #374: an edit waited for a restart.
    mgr.stripRequestFields = diskAcct.stripRequestFields || null;
    mgr.messageThreads = diskAcct.messageThreads === true;
    // Where its tokens come from decides what a sign-in can fix (the
    // dashboard's Sign in again), so an importFrom added or dropped on disk
    // shows at once.
    mgr.credentialsFromFile = !!diskAcct.importFrom;
    // Mirror onto the memConfig entry: the TUI save stencil rebuilds
    // diskConfig.accounts from config.accounts as `{ ...diskAcct, ...live }`,
    // so a stale key there would win the spread and silently overwrite this
    // disk edit on the next save — and the following reload would then revert
    // the running account too. Delete-on-absence keeps the saved JSON clean,
    // the same shape a hand edit produces.
    if (cfgAcct) {
      if (diskAcct.upstream) cfgAcct.upstream = diskAcct.upstream; else delete cfgAcct.upstream;
      if (diskAcct.modelMap) cfgAcct.modelMap = diskAcct.modelMap; else delete cfgAcct.modelMap;
      if (diskAcct.stripRequestFields) cfgAcct.stripRequestFields = diskAcct.stripRequestFields; else delete cfgAcct.stripRequestFields;
      if (diskAcct.messageThreads === true) cfgAcct.messageThreads = true; else delete cfgAcct.messageThreads;
      if (diskAcct.maxUsage != null) cfgAcct.maxUsage = diskAcct.maxUsage; else delete cfgAcct.maxUsage;
      if (diskAcct.maxSpend != null) cfgAcct.maxSpend = diskAcct.maxSpend; else delete cfgAcct.maxSpend;
      if (diskAcct.switchThreshold != null) cfgAcct.switchThreshold = diskAcct.switchThreshold; else delete cfgAcct.switchThreshold;
      if (diskAcct.routing) cfgAcct.routing = diskAcct.routing; else delete cfgAcct.routing;
      if (diskAcct.credit != null) cfgAcct.credit = diskAcct.credit; else delete cfgAcct.credit;
      if (diskAcct.priority != null) cfgAcct.priority = diskAcct.priority; else delete cfgAcct.priority;
      // A re-login or `teamclaude accounts` rewrites it on disk, and the entry
      // still holding the old one would put it back on the next save.
      if (diskAcct.email) cfgAcct.email = diskAcct.email; else delete cfgAcct.email;
      // The TUI's reorder writes this key onto the entry, so after one
      // arrangement every entry carries a value for a hand edit to lose to.
      if (Number.isFinite(diskAcct.displayOrder)) cfgAcct.displayOrder = diskAcct.displayOrder; else delete cfgAcct.displayOrder;
      if (diskAcct.disabled) cfgAcct.disabled = true; else delete cfgAcct.disabled;
      if (diskAcct.cordoned) cfgAcct.cordoned = true; else delete cfgAcct.cordoned;
      // As written, not as parsed: the entry keeps the operator's own text.
      if (diskAcct.endsAt != null) cfgAcct.endsAt = diskAcct.endsAt; else delete cfgAcct.endsAt;
      if (diskAcct.allowExtraUsage === true) cfgAcct.allowExtraUsage = true; else delete cfgAcct.allowExtraUsage;
      if (diskAcct.preferExtraUsage === true) cfgAcct.preferExtraUsage = true; else delete cfgAcct.preferExtraUsage;
      // Both polarities are mirrored, unlike the flags above: `false` is the
      // side of this key that does something, so a stale mirror of either value
      // would win the save stencil's spread and undo the disk edit.
      if (typeof diskAcct.autoRedeemReset === 'boolean') cfgAcct.autoRedeemReset = diskAcct.autoRedeemReset;
      else delete cfgAcct.autoRedeemReset;
      mirrorCredentialSource(cfgAcct, diskAcct);
    }
    if (cfgAcct) mirrorRowOntoEntry(cfgAcct, diskAcct);
    // Pick up enable/disable toggles; re-enabling clears a stuck error state.
    const wantDisabled = !!diskAcct.disabled;
    if (mgr.disabled !== wantDisabled) accountManager.setDisabled(mgr.index, wantDisabled);

    // Existing account — resolve fresh credentials from disk
    /** @type {{ accessToken?: string, refreshToken?: string, expiresAt?: number, refreshTokenExpiresAt?: number, apiKey?: string }|null} */
    let freshCred = null;
    if (diskAcct.type === 'oauth' && diskAcct.importFrom) {
      try {
        // The file's own format, as resolveAccounts reads it at startup: the
        // Claude reader finds no token in a Codex auth.json, so a Codex login
        // refreshed in its file reached the fleet only on a restart.
        const creds = await credentialFileFor(diskAcct).read(diskAcct.importFrom);
        // The file's CLI signed in as someone else since it was last read. Its
        // token belongs to that login, and so must the identity it is sent with
        // (Codex scopes it with chatgpt-account-id, Grok with x-userid): the old
        // login's ids beside the new token are a request upstream refuses or
        // misattributes. Nor is anything learned about the old login true of
        // this one, so the slot starts fresh, as a restart would start it.
        if (creds.accessToken && distinctAccounts(mgr, { ...mgr, ...identityOf(creds) })) {
          accountManager.replaceAccount(mgrIdx, { ...diskAcct, ...creds });
          // The running config row may name the old login (a sign-in wrote its
          // ids there); left so, the next save would put them back on disk.
          if (cfgAcct) {
            for (const field of [...IDENTITY_FIELDS, 'email']) {
              if (!(field in cfgAcct)) continue;
              if (creds[field]) cfgAcct[field] = creds[field]; else delete cfgAcct[field];
            }
          }
          console.log(`[TeamClaude] "${safeLine(mgr.name, 64)}": ${safeLine(diskAcct.importFrom, 120)} now holds a different login; started it fresh`);
          accountManager.events?.add({ kind: 'signin', type: 'credentials_updated', provider: providerOf(mgr), account: mgr.name, message: 'A different login in its credentials file; started fresh' });
          continue;
        }
        // The same login: ids the running account lacked travel with its token.
        const ids = /** @type {Record<string, any>} */ (mgr);
        for (const [field, value] of Object.entries(identityOf(creds))) if (!ids[field]) ids[field] = value;
        if (creds.email) mgr.email = creds.email;
        // A Codex auth.json carries no expiry; the staleness check below then
        // leaves the file's token to win, as a fresh login there should. The
        // refresh token's own expiry rides with the token it describes: a newer
        // sign-in on disk brings its date (or none), and a staler copy never
        // gets as far as updateAccountTokens.
        freshCred = { accessToken: creds.accessToken, refreshToken: creds.refreshToken, expiresAt: 'expiresAt' in creds ? creds.expiresAt : undefined, refreshTokenExpiresAt: creds.refreshTokenExpiresAt };
      } catch (/** @type {any} */ err) {
        console.error(`[TeamClaude] Re-import failed for "${safeLine(diskAcct.name, 64)}": ${err.message}`);
      }
    } else if (diskAcct.type === 'oauth' && diskAcct.accessToken) {
      freshCred = { accessToken: diskAcct.accessToken, refreshToken: diskAcct.refreshToken, expiresAt: diskAcct.expiresAt, refreshTokenExpiresAt: diskAcct.refreshTokenExpiresAt };
    } else if (diskAcct.type === 'apikey' && diskAcct.apiKey) {
      freshCred = { apiKey: diskAcct.apiKey };
    }

    if (!freshCred) continue;

    if (freshCred.accessToken) {
      // Only a login writes `longLived`, so a change to it is a newer credential
      // whatever the expiries say: a year-long token outlasts any ordinary one.
      const wantLongLived = isLongLived(diskAcct);
      const modeChanged = mgr.longLived !== wantLongLived;
      const changed = modeChanged || mgr.credential !== freshCred.accessToken ||
        (mgr.refreshToken || null) !== (wantLongLived ? null : freshCred.refreshToken || null);
      // Don't overwrite in-memory credentials with staler ones from disk
      // (e.g. after a TUI import updated the AM before saveConfig wrote to disk)
      const diskIsStaler = !modeChanged && freshCred.expiresAt && mgr.expiresAt &&
        freshCred.expiresAt < mgr.expiresAt;
      if (changed && !diskIsStaler) {
        mgr.longLived = wantLongLived;
        if (wantLongLived) mgr.refreshToken = null;
        accountManager.updateAccountTokens(mgr.index, freshCred);
        console.log(`[TeamClaude] Refreshed credentials for "${safeLine(mgr.name, 64)}"`);
        // How a `teamclaude login` in another terminal reaches this server: it
        // writes the config and asks for a reload.
        accountManager.events?.add({ kind: 'signin', type: 'credentials_updated', provider: providerOf(mgr), account: mgr.name, message: 'New credentials from the config file' });
      }
    } else if (freshCred.apiKey && mgr.credential !== freshCred.apiKey) {
      mgr.credential = freshCred.apiKey;
      if (mgr.status === 'error') mgr.status = 'active';
      // A different key is a different credential: the 401 hold was about the
      // old one, and the operator who just fixed it should not wait it out.
      accountManager.clearCredentialRejected(mgr.index);
      accountManager.clearBillingRejected(mgr.index);
      console.log(`[TeamClaude] Updated API key for "${safeLine(mgr.name, 64)}"`);
    }
  }
  // Accounts running here that no disk row claims any more were removed on
  // disk (a `teamclaude remove` from another process, or a hand edit). A reload
  // used to add only and leave them serving until the next restart, so an
  // operator's removal did not take effect when they asked for it. Drop them
  // from the manager and from the in-memory config, highest index first so
  // the indices already claimed stay valid. The TUI's own in-flight removal
  // (memory first, disk second) is the opposite direction and untouched.
  //
  // The mirror image of the removal window above: the TUI and the MCP endpoint
  // add into memory first and save second, so a reload landing between the two
  // finds a running account the file does not list yet. Those ids are recorded
  // for exactly that window (cleared once the save lands), and an account
  // naming one is the addition itself, not a removal.
  //
  // The config row goes by id (configIndexFor), resolved before removeAccount
  // splices and renumbers the manager list — the same order the TUI's remove
  // uses. Matching by identity instead could take a namesake's row: the two
  // lists are not positionally aligned, and resolveAccounts may have dropped a
  // credential-less entry that agrees with this account on everything else.
  const pendingAdds = addedAccountIds(memConfig);
  let dropped = 0;
  for (let i = accountManager.accounts.length - 1; i >= 0; i--) {
    const gone = accountManager.accounts[i];
    if (claimed.has(i) || pendingAdds.has(gone.id)) continue;
    const cfgIdx = configIndexFor(memConfig.accounts, accountManager.accounts, i);
    console.log(`[TeamClaude] Removed account "${safeLine(gone.name, 64)}": its config entry is gone from disk`);
    accountManager.events?.add({ kind: 'control', type: 'account_removed', provider: providerOf(gone), account: gone.name, message: 'Removed: its config entry is gone' });
    accountManager.removeAccount(i);
    if (cfgIdx >= 0) memConfig.accounts.splice(cfgIdx, 1);
    dropped++;
  }
  return { added, removed: dropped };
}

// The fields of a credentials file that say whose login it holds.
const IDENTITY_FIELDS = ['accountId', 'userId', 'accountUuid', 'orgUuid'];

/**
 * The fields of a credentials file that say whose login it holds, as identity.js
 * compares them. Only the ones the file states: an absent one means "cannot
 * tell", never "different".
 * @param {Record<string, any>} creds
 * @returns {Record<string, string>}
 */
function identityOf(creds) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const field of IDENTITY_FIELDS) {
    if (typeof creds[field] === 'string' && creds[field]) out[field] = creds[field];
  }
  return out;
}

/**
 * The unclaimed entry in `list` that a file-backed disk row pairs with by its
 * config id, or -1. Such a row's login is whatever its file holds now, so the
 * ids it carries (written by the sign-in that created it) can name a login the
 * file no longer has. Pairing by those would orphan the account the reload
 * itself put in its place on the previous pass. The id is the row's own,
 * stable through any change of login. Rows that hold their own tokens still
 * pair by identity, as before.
 * @param {Array<Record<string, any>>} list
 * @param {Set<number>} taken
 * @param {Record<string, any>} diskAcct
 */
function fileBackedById(list, taken, diskAcct) {
  if (!diskAcct.importFrom || !diskAcct.id) return -1;
  return list.findIndex((a, i) => !taken.has(i) && a.id === diskAcct.id && providerOf(a) === providerOf(diskAcct));
}
