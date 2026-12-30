# Accounts

Adding, naming, and managing the accounts TeamClaude rotates between.

## OAuth login (recommended)

```bash
teamclaude login
```

Opens your browser and uses the same OAuth flow as Claude Code. Auto-detects the account email and subscription tier. Logging in with the same account again updates its credentials.

The browser is sent back to a listener on this machine, so it has to run here. On a terminal the command also prints a second link, which works from any device: open it there, sign in, and paste the code the page shows at the prompt. Whichever arrives first is used. Over SSH, or on Linux with no display (`DISPLAY`/`WAYLAND_DISPLAY` unset), no browser is opened and the paste is the whole flow, the same as `teamclaude login --token`.

Run it once per account. You can add accounts while the server is running — press **R** in the TUI to reload.

A server that runs with no terminal can take the sign-in from its browser dashboard instead: **Add account** there shows the sign-in link, takes the pasted code, and saves the account into the config file the running server reads. It adds Claude logins only. See [Status dashboard (browser)](usage.md#status-dashboard-browser).

If the profile cannot be identified, login stops without adding a placeholder
account. Retry after confirming the credential is valid, or pass
`teamclaude login --name <name>` to add it without profile detection. A
credential the upstream rejects with 401 (and that cannot be refreshed) is
refused regardless of `--name` — log in again to get a fresh one. A login or
import whose `--name` is an API-key account's, and no Claude OAuth account's, is
refused before anything is opened, read or renewed. One that would still end up
saved under such a name (a sign-in as another account than the OAuth one of that
name, or a login or import without `--name` whose profile's email is that name)
is refused when it is saved, and its token, or the one a renewal gave it, is
dropped. Either way nothing is written: give it another `--name`, or remove or
rename that account first.

## Starting with no accounts

The server starts with no accounts, so a new install (a fresh Docker container, for example) can sign its first one in from the [dashboard](#signing-in-from-the-dashboard). Until it has one, every Claude Code and Codex request the proxy handles gets a `503` saying TeamClaude has no accounts yet. In [MITM mode](proxy-modes.md#mitm-proxy-mode-default), `chatgpt.com` is only intercepted once the pool has a Codex account, so until then a Codex client on the MITM proxy is tunnelled through untouched and uses its own login, as it is in any pool without a Codex account. It is not held for `holdSeconds`, because no quota window will bring an account back. Requests go through as soon as the first sign-in finishes. No restart is needed.

## Signing in from the dashboard

The [web dashboard](usage.md#status-dashboard-browser)'s **Accounts** page has a **Sign in** button. It opens a window that lists what can be added. Claude, Codex, Grok, OpenCode, Antigravity, Muse Code and Pi are at the top, and a search box finds every other provider and coding agent. Adding an API key or a coding agent from that window is described in [Providers and coding agents](providers.md#the-sign-in-window).

Picking Claude, Codex or Grok and pressing **Sign in** starts the same sign-in as `teamclaude login` (or `login --codex`, `login --grok`) inside the running server, and opens a panel:

1. **Open sign-in page** opens the provider's page in a new tab. Use Copy beside the masked link to open it on another device.
2. Sign in, and approve. Then paste what the browser was left with into the field, and press **Finish sign-in**:
   - Claude: the page shows a code. Paste it.
   - Codex: OpenAI sends the browser to `http://localhost:1455/auth/callback?…`. On any machine but the proxy's, that page does not load. Copy its whole address from the address bar and paste it.
   - For Grok, enter the code xAI shows in the masked field on the dashboard. Approve on xAI only when the dashboard says the codes match.

When the dashboard is open on the proxy's own machine (at `localhost` or `127.0.0.1`), the sign-in finishes by itself once you approve: the browser reaches the listener on that machine, and there is nothing to paste. The panel says which case you are in. A paste that cannot be used, such as one from another attempt, is refused with the reason, and you can paste again.

The tokens go to the account the browser signed in as, matched by identity exactly as `teamclaude login` does. Signing in as an account TeamClaude already has refreshes its sign-in instead of adding it twice. That is also what **Sign in again** does: it is on the row of a Claude, Codex or Grok login that upstream has signed out (`error`), and it opens the same panel. Each sign-in is on the Logs page as `Sign-in started (dashboard)`, then succeeded, failed, cancelled or timed out.

An account that [reads its tokens from a file](#delegating-credentials-to-a-file-importfrom) (`importFrom`) has no **Sign in again**: its file is read again on every reload, so a sign-in stored in the config would never be used. Its row says to sign in again in the tool that owns the file (`claude /login` for Claude Code, `codex login` for the Codex CLI, `grok login` for Grok Build) and then press **Reload config** on the Settings page. A sign-in from the panel that lands on such an account says the same rather than reporting it fixed. `/teamclaude/status` marks these accounts with `credentialsFromFile: true`; it never names the file.

The server runs one dashboard sign-in at a time. Starting another cancels the first, unless the first already has its code (the browser came back to the listener, or the code was pasted) and is being finished: then the new one is refused until the first is done. **Cancel** gives up and closes the listener; once the code has arrived there is nothing left to cancel, and the account is stored when the exchange ends. The panel waits five minutes. Nothing opens on the server's own screen: the link opens in the browser the dashboard runs in. The **Sign in** button is hidden for a page holding a `proxy.clientKeys` key, because signing accounts in is the operator's business. The endpoints behind them are in [Usage](usage.md#account-sign-in-and-removal-endpoints).

## How many accounts you can add

TeamClaude holds at most **20 accounts of each kind**. The kinds are counted separately:

- Claude subscriptions (OAuth logins)
- Codex subscriptions
- Grok subscriptions
- Anthropic API keys
- each third-party backend, by its upstream host (20 DeepSeek keys and 20 z.ai keys are both allowed)

An account whose `upstream` is its own provider's address (`https://chatgpt.com` on a Codex account, `https://api.anthropic.com` on an API key) counts with that provider, and so does a subscription login sent through any `upstream`.

Disabled accounts count. A running server checks the config file itself, under its lock, before it adds an account, so an account another process saved a moment ago counts too. Once a kind has 20, every way of adding another one refuses it: `teamclaude login`, `login --api`, `login --codex`, `login --grok`, `import`, the TUI, the dashboard's sign-in buttons, `teamclaude accounts import`, and accounts arriving through [account sync](#syncing-accounts-across-machines-callbacknet). The refusal says which kind is full, for example `Account limit reached: 20/20 Claude accounts. Remove one to add another.` Nothing is written when an add is refused. `login --api` refuses before it asks for the key.

Signing in again to an account you already have is an update, not an add, so it still works at the cap. An `accounts import` adds until the kind is full and lists the rest as skipped. An account that sync could not add is logged once and left in the store.

The cap stops new accounts only. A config that already holds more than 20 of a kind, from before this limit or from a hand edit, keeps all of them.

## Removing an account

**Remove** on an account's row in the dashboard's **Accounts** page signs that one account out of TeamClaude, and leaves every other account alone. The first click arms it, and the button turns into **Confirm remove** for a few seconds. The second click removes. Removing the last account leaves the server running with none, the same as a [fresh install](#starting-with-no-accounts). A removal waits for a config reload that is under way, so the two never interleave. This does the same as `teamclaude remove <name>`: the account leaves the running fleet at once, and its entry, credentials included, leaves the config file. A conversation pinned to it moves to another account on its next request.

Nothing is revoked with Anthropic or OpenAI. You stay signed in to claude.ai, ChatGPT, Claude Code and the Codex CLI wherever else you use the account. TeamClaude only forgets its copy of the tokens. This matters because an account imported from Claude Code shares that sign-in, and revoking it would sign Claude Code out too. To undo a removal, sign the account in again.

When this install is signed in to [callback.net](#syncing-accounts-across-machines-callbacknet), the removal is recorded there, as it is for `teamclaude remove`, so your other installs drop the account too.

## Long-lived login

```bash
teamclaude login --long-lived --name work
```

Signs an account in with a token that lasts a year and is never refreshed. It makes the request `claude setup-token` makes: the usual sign-in flow, on the same client id and token endpoint, asking for the scope `user:inference` alone, with `expires_in` set to one year when the code is exchanged. The flow is the copy/paste one of `login --token`. The entry is saved with `"longLived": true` and no refresh token.

Use it for an account that only has to serve completions through the proxy, where you would rather renew one login a year than depend on every refresh succeeding. For everything else, the ordinary `teamclaude login` is the better choice, because an inference-only token leaves out the following.

- **`--name` is required.** The token cannot read the account's profile, so the proxy has no email, plan or organization to name it by, and the login stops before the sign-in link is shown when `--name` is missing. The account is known by that name, and by the account and organization the token endpoint's answer names, when it names both (an answer that names no organization counts as naming no account). Unless the answer names another account, giving the name of an existing account replaces that account's token and keeps what an earlier full login recorded about it (its ids, organization and plan). An answer that names an account decides which entry the token goes to, as the profile does for `teamclaude login`: an entry that already holds that account in that organization (or with no organization recorded) is the one renewed, under its own name, and it becomes long-lived (an ordinary one stops syncing on this install). Otherwise the name given decides: an entry of that name holding no account ids is renewed and takes the answer's, one holding another account is left as it was and the sign-in is added beside it under that name, and with no entry of that name the sign-in is added under it. The login prints the name it saved the token under.
- **No usage reads.** The quota probe, the profile re-check and `teamclaude accounts` skip the account, because the usage and profile endpoints answer such a token with `403 oauth_scope_insufficient`. Its quota is what the responses to its own requests state in their headers. Until it has served a request, its bars are empty, and what only the usage read reports (extra-usage spend, banked resets) is not shown.
- **No resets.** Automatic and manual reset redemption leave the account out.
- **Re-login once a year.** Nothing renews the token. `teamclaude status` shows `Login    long-lived token expires in 200 days (2027-06-04)`. From 14 days out the row turns yellow and names the command, the TUI draws the same line under the account's row, and the server logs one line per account per day. After the date, the first request the token is refused for takes the account out of rotation as `error`, with `teamclaude login --long-lived` as the remedy. Renew it with the same `--name`. A renewal is saved onto the entry that already holds the account the token names; when that is not the entry given with `--name` (a long-lived entry saved before the account was known, next to a synced login of the same account), the command says so and the named entry is left to remove.
- **Not synced.** With [callback.net sync](#syncing-accounts-across-machines-callbacknet), the token is never stored for your other installs, and a refreshing login stored by another install never replaces it. Removing the account still travels, and it removes the account, not only this token: when the entry carries an account's ids (those its sign-in named, or an earlier full login recorded), `teamclaude remove` writes the tombstone into the store's row for that account and organization, and every other install removes it too, an ordinary sign-in of it there included. The tombstone goes only into the row stored under exactly the account and organization the entry names (an entry that names no organization goes by the row stored without one). When the store has no such row, nothing is recorded, and the store's other accounts of that person that this one kept out are added here at the next pass, as refreshing accounts; removing one of those removes it on every install. The running proxy's log says so; `teamclaude remove` itself prints nothing about it.

`teamclaude status` marks the account with a `Token` row saying so, and its `Probe` row reads `not applicable`. `GET /teamclaude/status` carries `accounts[].longLived: true` and `accounts[].expiresAt` (epoch ms) for such an account, and neither key for any other.

The login fails, and saves nothing, when the token endpoint grants a lifetime more than a day short of the year. `--long-lived` cannot be combined with `--api`, `--codex` or `--oauth`.

Claude Code's own identity and control-plane calls go out on its own login (see [MITM mode](proxy-modes.md#mitm-proxy-mode-default)), so they do not depend on this token. Any other `GET` that the token is refused for takes the [scope-denial retry](routing.md#token-scope-denials) on the client's login.

An ordinary `login` or `import` of the same account removes the mark, and the account is refreshed again. A long-lived login onto an entry that names an `importFrom` file removes that delegation, since the file would be read over the saved token on every load. On an entry that still names `importFrom`, the mark is ignored: that file is a refreshing login.

A token you already have from `claude setup-token` can be used without this command: add an entry by hand with `"type": "oauth"`, `"longLived": true` and the token as `"accessToken"` (see `config.example.json`). Without an `"expiresAt"` (epoch ms) on the entry, the proxy does not know when the token ends and cannot warn ahead of it.

## Import from Claude Code

If you already have Claude Code set up, import its credentials directly:

```bash
claude /login           # log into an account in Claude Code
teamclaude import       # import its credentials
```

Re-importing the same account updates its credentials. You can also import from a custom path:

```bash
teamclaude import --from /path/to/credentials.json
```

Automatic naming requires a successful profile lookup. If credentials are
invalid or the profile cannot be identified, the import stops without adding a
placeholder account. Pass `--name <name>` to explicitly import without profile
detection. An expired access token is refreshed on import when the file carries
a refresh token; a credential the upstream rejects with 401 (and that cannot be
refreshed) is refused regardless of `--name` — run `claude /login` and import
again, or `teamclaude login`. For a credential with a refresh token, only the
token endpoint's own refusal counts as "cannot be refreshed" (see
[Why an account is in `error`](#why-an-account-is-in-error)): a refresh that
fails otherwise, as on a page from a firewall in front of the endpoint, leaves
the credential importable with `--name`.

**An imported account shares one login with Claude Code.** `import` copies the
tokens; it does not sign in again, and nothing writes a renewed token back to
Claude Code's store. A refresh rotates the token family (see
[syncing](#syncing-accounts-across-machines-callbacknet)), so whichever side
renews first, the proxy or Claude Code, leaves the other holding a refresh
token that no longer works: Claude Code asks for a new login, or the account
goes into `error` here (`re-login` in the TUI). The first renewal can be the
import itself, when the copied access token has already expired, so Claude Code
may need a new login straight away.

## Delegating credentials to a file (`importFrom`)

Instead of storing an OAuth account's tokens in `teamclaude.json`, an account entry can name the file to read them from:

```json
{ "name": "me@example.com", "type": "oauth", "importFrom": "~/.claude/.credentials.json" }
```

The tokens (`accessToken`, `refreshToken`, `expiresAt`) are read from that file at startup and again on every config reload, so a login refreshed by Claude Code itself is picked up without re-running `teamclaude import`. Until that reload the account still holds the old tokens, so the entry and Claude Code share one login, as an [import](#import-from-claude-code) does. A renewal the proxy makes is never written to the file, so it lasts only until the proxy restarts: at start the file's tokens replace the entry's again, and unless Claude Code was signed in again since, or [account sync](#syncing-accounts-across-machines-callbacknet) holds the newer token, the refresh token among them is the one that renewal retired. Every other field on the entry (`priority`, `disabled`, `upstream`, `modelMap`, …) is kept as written. A file with no token skips the account with a message rather than sending an empty credential upstream. If the tool that owns the file signs in as someone else, the next reload sees a different login there (another ChatGPT account, another xAI user, another Claude account) and starts the account fresh: the new token goes out with the new login's ids, and the old login's quota and session pins are forgotten, as a restart would. A probe or token refresh for the old login that was still under way when the reload ran is dropped when it finishes. The entry keeps its place and its `id`, and any ids a sign-in wrote on it are updated to the new login. `teamclaude import` is the alternative: it copies the tokens into the config once.

## API key

For Anthropic API key accounts (billed via Console):

```bash
teamclaude login --api
```

A key is **metered** — every token it serves is billed — while a subscription's quota is paid for whether it is spent or not. So a key is added at `priority: 100`, the fallback tier: rotation reaches it only when every account ahead of it is spent, and leaves it the moment one of them has quota again (a higher-priority account preempts on the next selection, so a reset elsewhere moves traffic back off the key). Pass `--priority <n>` to place it yourself; `--priority 0` puts it level with the subscriptions, which is where an added key sat before 1.1.23. A key already in the config keeps whatever priority it has: `teamclaude priority <name> 100` (or `--last`) moves it to the back.

A key's `Tok`/`Req` bars are per-minute rate-limit headroom, not money. When the key draws on **prepaid credit** — the monthly API credit a Max or Ultra plan grants a linked Console organization, say — `accounts[].credit` shows how much of it is left this cycle, read from the organization's cost report with an Admin API key (zero-spend, so also for a disabled, pin-only key) or estimated from the replies the proxy served. See [Prepaid API credit](quota.md#prepaid-api-credit).

### When the key is rejected (401)

A 401 on an API-key account never reaches the client. The request fails over to the next account, and the account that answered it is held out of rotation for a cooldown, then tried again. It is not benched for good, because a 401 does not always mean the key is bad: a gateway such as LiteLLM, set as the account's `upstream`, can answer one while its own upstream is unreachable.

The hold lengthens while the key keeps being rejected: 1 minute after the first 401, then 5 minutes, 15 minutes, and 1 hour for every one after that. Any successful response from the account starts the sequence over. A key that really is revoked therefore costs one failed-over request per hour, and an account whose gateway recovers comes back by itself.

While the hold lasts, `status`, the TUI and the dashboard show the account as blocked with "upstream rejected its API key with a 401", and the server log says how long the hold is. Reloading a config that carries a different key for the account, or disabling and re-enabling it, lifts the hold at once.

An OAuth account is different. A 401 there triggers a token refresh, and an account that has no refresh token to try is taken out of rotation until it is logged in again.

## Multiple organizations

One email can hold multiple accounts across different organizations (e.g. corp + personal). Dedup is keyed on account + org, and names disambiguate as `email (Org)`.

Pass `--org <name|uuid>` to resolve a bare email when it is ambiguous:

```bash
teamclaude remove user@example.com --org Acme
```

## Managing accounts

```bash
teamclaude accounts             # list accounts with tier and token status
teamclaude accounts -v          # also show token expiry times
teamclaude remove <name>        # remove an account (by name or email)
teamclaude disable <name>       # temporarily exclude it from rotation
teamclaude enable <name>        # re-enable it (also clears a stuck error state)
teamclaude priority <name> 1    # rotation preference, lower = preferred
teamclaude priority <name> --first
teamclaude priority <name> --last
teamclaude rename <name> <new>  # rename it; routes that list it are updated too
teamclaude routing <name> <url> # route ALL of the account's traffic via its own proxy
teamclaude routing <name> none  # clear it
teamclaude routing <name> --check  # test the proxy the account already has
```

`teamclaude accounts` reads the profile, and first renews a token about to expire, only for Claude logins. Those are Anthropic's endpoints, so a Codex account's tokens and a [third-party backend](#third-party-backend-accounts)'s key are never sent there: those rows are listed as `Codex` and `third-party backend`. `teamclaude api <path>` likewise resolves a path against the account's own host: `https://chatgpt.com` for a Codex login, `upstream` for a backend. With no `--account` it uses the first Claude login, or the first Codex login for an absolute `https://chatgpt.com/…` URL; an absolute URL on a provider's own host is refused when no login of that provider is configured. Any other absolute URL is used as given, so name the account with `--account`.

A rename keeps quota readings, and an account removed and added back as a new entry starts with none. The first start after upgrading can still match them by name. Sessions launched with `TC_ACCT=<old name>` pin by name and need relaunching with the new one.

`login`, `import`, `accounts import`, `enable`, `disable`, `priority`, `rename` and `routing` notify a running server to reload, so credential, priority, enable/disable, name and routing changes are picked up live; the same reload (POST `/teamclaude/reload`, or **R** in the TUI) also applies hand edits to an account's `upstream`/`modelMap`. Account **removals** made on disk (`teamclaude remove` from another shell, or a hand edit) are applied by the same reload: a running account whose entry is gone from the file is dropped from the fleet, and the reload reports how many it added and how many it removed. An account added in the TUI is safe during the moment between its addition and its save — a reload that reads the file first leaves it alone rather than treating the missing row as a removal. Removing one from the TUI, the dashboard's [Remove](#removing-an-account) or the [MCP endpoint](usage.md#mcp-endpoint)'s `remove_account` takes effect at once.

## Syncing accounts across machines (callback.net)

A pooled OAuth token lives a few days, and then has to be signed in again — on every machine that holds a copy. Sign each install in to [callback.net](https://www.callback.net/) instead, and they keep each other's tokens:

```bash
teamclaude callback login      # prints a URL to approve, then asks for the code callback.net shows (--no-browser to not open one)
teamclaude callback status     # who this install is signed in as
teamclaude callback sync       # reconcile the running server with the store now
teamclaude callback logout     # revoke the session and stop syncing
```

**From the dashboard.** The **Settings** page has an **Account sync** card that does the same without a terminal:

- **Turn on account sync** starts the sign-in and shows the approval link (**Open callback.net**, plus the link itself to copy to another device). Approve only a link you opened yourself. Paste the code from callback.net into **Approval code** and click **Submit code**. The selected machine exchanges the code, saves the token and starts the first sync.
- When it is on, the card shows which callback.net account this machine uses, how many accounts the store holds, when it last synced, and how many accounts wait for a sign-in. **Sync now** runs a pass at once. **Sign out** (click it twice) revokes the session and stops syncing; the accounts stay on the machine.
- While this machine is signed in, the card refuses to start another sign-in. To move the machine to another callback.net account, sign out first. That way a sign-in can never quietly send this machine's tokens to a different store.
- With [linked instances](usage.md#linked-instances), the **Linked instances** table has an **Account sync** column for each machine. It shows whether that machine syncs and as whom, and warns when it uses a different callback.net account from this one (then the two share nothing). A machine where sync is off has a **Set up** button, which starts its sign-in from this page through the link. You approve it in the same way, so one dashboard can turn sync on for every machine. To see or change the full card for a linked machine, pick it in the Instance picker.

Like the other control routes that change accounts, the card is for the operator only: a [`proxy.clientKeys`](configuration.md) key does not see it, and the server refuses it every step.

An account reaches the store when a machine signs it in or next renews it, not when sync is turned on (see **Only fresh tokens are stored** below). So a machine where an account needs a sign-in picks up the working one at its first pass after the machine that holds it next renews it. **Sync now** on that machine runs the pass at once.

The sign-in is a poll-token OAuth2 flow: the URL can be opened on any machine, so it works over SSH and in a container, and no local port is listened on. The session token is this install's own and lives beside the config (`<config>.callback.json`, mode `0600`), never in the config itself. Being signed in is the whole opt-in; there is no config key. `logout` turns it off.

**What callback.net does with the data.** It stores your tokens and nothing else: the rows are the account's identity and its access and refresh tokens, encrypted in transit (TLS) and at rest, readable only with your callback.net login, and never used by the service itself — it holds them so your other installs can read them. The service is provided free of charge, as a convenience for exactly this: syncing your own tokens between your own computers. Use it for that and nothing else; in particular, it is not a place to share accounts with other people, and the pool's per-client keys and routing are the tools for sharing a proxy.

While signed in, every **OAuth** account (Claude, Codex and Grok) is kept as one row of your `User/Credential` store on callback.net, encrypted at rest and keyed by the account's identity (provider, account, organization; a Grok login by its xAI user id), so each of your installs names the same account the same way. What travels is the identity (including the account's email, which a Grok request carries) and the tokens: `priority`, `disabled`, `routing` and the display order stay on each install. API-key accounts and [third-party backends](#third-party-backend-accounts) are not synced — a key does not expire, and a backend credential is not ours to renew.

An OAuth login is shared only when it names its account: a Claude account UUID, a ChatGPT account id, or an xAI user id. A login without one, such as a Grok login read from a Grok Build file that names no user, cannot be matched on another machine, so it stays where it is. The log says so once, and the **Account sync** card names the account and how to fix it (sign in again from TeamClaude). `status --json` lists such accounts under `callbackSync.notShared`. Every machine has to run a version that syncs Grok as well. An older one neither stores its own Grok logins nor adds the ones the others share.

- **A pass** runs when the server starts, on every reload (`callback login`, `login`, `import` and `callback sync` all trigger one) and once a day. A row with no local account becomes one, so signing in on a new machine brings every account over. A row whose token is newer than the local one — the later `expiresAt`, which a renewal always pushes forward — replaces it. A local account newer than its row updates the row, and one with no row creates it — but only with a token this install just renewed (below).
- **Only fresh tokens are stored.** A token is written to the store only when the token endpoint has just minted it: a renewal on this install, or a `login` or `import`. A token read from the config at start, or from disk on a reload, may have died while the proxy was down, and one that served a request may still have been revoked since, so neither is ever stored. An account holding one only reads (it adopts newer tokens and follows tombstones); its next renewal writes the row. That renewal is still made under a lock: with no row yet, it first creates one holding only the account's identity and no token, so that two installs started from the same config renew the account once, not twice.
- **A token refresh** goes through the row's advisory lock, so one install renews and the rest adopt. A refresh rotates the token family, and two installs renewing one account at once would each invalidate the other's copy — which is exactly the "sign in again everywhere" this exists to end. With the lock taken, the row is read first (the lock answers with it): if it holds a token other than this install's, another install renewed or signed in since, and that token is adopted whatever its expiry; the provider is not called. Two kinds of row are renewed over rather than taken back, as taking them would revive a refresh token this install already used: a row holding the very tokens the proxy's last renewal of the account started from, whoever wrote that row (the renewal was made while signed out of callback.net, or every write of it failed, or another install wrote those tokens back since), until the proxy restarts, which forgets them (a command-line renewal keeps no such note); and a row this install wrote itself with an older token than it holds now, a renewal of its own that never reached the store. Refused, another install is renewing: a token that is still good (the refresh runs five minutes ahead of expiry) is simply kept, the renewal arrives through the store, and the next request asks again. A token that has already expired, or that upstream just rejected, waits instead, re-reading every 5 seconds for 30 seconds, adopts what the holder stores, and otherwise tries the lock again, three rounds in all before that refresh fails; a lock that nobody releases times out after 30 seconds.
- **An unreachable store stops renewals.** When callback.net cannot be reached, or refuses this install's session, a refresh does not wait: nothing renews a token the store holds without the lock, so a token that is still good is kept and the next request asks again, and one that has expired, or that upstream just rejected, fails that refresh at once. While the store is out of reach no OAuth account is renewed at all: each serves until its token expires, and then its refreshes fail until the store answers. `teamclaude callback logout` stops the sync, and the next refresh goes without the lock. While signed in, the only renewal made without the lock is when a read of the store finds neither a row for the account nor one holding its token, and the account is one the store cannot carry (no identity to key a row on) or one in error, which no other install can hold.
- **A sign-in** (`login`, `import`) is stored right away, over whatever the row held (not a [long-lived login](#long-lived-login), which is never stored).
- **An account in error never writes.** Once upstream has rejected an account's token (status `error`, "needs re-login"), what this install holds is dead, so it is never stored — not by a pass, not as a token change — however late its `expiresAt`. It only reads: the moment it goes into error, and at every pass after, a row holding a different token (another install renewed it, or you signed in there) is adopted whatever its expiry, and the account is back in rotation. If instead the row still holds the very refresh token that was rejected, the row is emptied: under its lock, and only if it is unchanged once locked, its refresh token becomes `""`. An empty refresh token means "needs a sign-in": no install adopts it or adds an account from it, and the first install with a working token for that account overwrites it, whatever the expiry.
- **Removal travels.** `teamclaude remove` (or the TUI, or the MCP endpoint) writes a tombstone into the account's row — `{"_deleted": "<time>"}` — and every other install removes the account at its next pass.
  - **Under the lock.** The tombstone is written under the row's lock, so a renewal another install has in progress stores its token first and the tombstone lands after it.
  - **A sign-in brings it back.** An explicit sign-in (`login`, `import`) replaces the tombstone, which is how a removed account comes back everywhere. A [long-lived login](#long-lived-login) is never stored, so it does not: the account is back on that install only, and stays removed on the others until an ordinary sign-in. A long-lived login made on the install that removed the account, while that removal is still waiting to land (below), does not end it either: the tombstone lands as it would have at once.
  - **A refresh does not.** A token refresh on an install that has not yet seen the tombstone still goes through and does not write over it, with two exceptions: a renewal whose write lands after its lock's lease ran out, and a token written without the lock (a pass pushing a renewal, or one stored after a renewal made outside the lock), in the moment between its read and its write.
  - **No row, nothing recorded.** A removal of an account the store holds no row for records nothing, so an install that still holds it and stores it later brings it back.
  - **A removal the store cannot take at once** (out of reach, or its lock held throughout) is tried again about 1, 6, 21 and 51 minutes after the removal (the last of these ends about 54 minutes in, waits for its lock included, when the store answers at once; a slow store stretches the waits, and a retry that comes round past the hour gives the removal up), then at each pass (at start, on reload, daily, and the one a renewal starts when it meets a tombstone), until it lands. Until then this install does not add the account back from its row, and a sign-in made on another install meanwhile is removed again when it lands.
  - **For one hour at most.** A removal still not recorded more than an hour after it was made is given up on, so that it cannot land days later on a sign-in made elsewhere since. So is one this install finds itself signed out of callback.net for (a removal made while signed out records nothing at all), or signed in to it again since (`callback login`, as anyone): the new session may be another user's, and the tombstone must not land on their row for the same account. Nothing is written, and the log says the removal was not recorded for your other installs. The account then comes back here from its row, if the store holds one, at the next pass that reads it: enabled, in rotation, and without the priority, routing or disabled setting it had here. Remove it again then. A restart forgets a pending removal without a line, and the next start adds the account back from its row the same way.
  - **From the command line.** `teamclaude remove` tries once, without waiting for the lock, and says so when that did not land (not for a long-lived account whose removal is given up for want of its own row, above, which only the running proxy's log mentions). A running proxy, which it then tells to reload, records the removal with those retries. With no proxy running the next start adds the account back, so remove it again then.
  - **A tombstone lasts a week.** A tombstone older than a week is deleted by whichever pass sees it. An install that ran no pass in that week (switched off, or signed out of callback.net) never saw it. If it still holds the account and its refresh token still renews, it stores it again (at its first pass after signing back in, if it renewed the token while signed out, or at its next renewal) and the other installs add it back, so remove it there too.

`teamclaude status --json` carries the sync's state under `callbackSync`: the last pass, its error if it failed, how many accounts the store holds, how many tombstones, and how many rows are emptied and waiting for a sign-in (`signInNeeded`).

## Syncing accounts through one of your own machines

The same sync works without callback.net or any other outside account. One of your TeamClaude instances keeps the store. Your other instances follow it, over the [linked-instance](usage.md#linked-instances) connection they already have. Everything else in the section above still applies: which accounts travel, the per-account lock that stops two machines renewing the same login, tombstones for removed accounts, and rows emptied for a sign-in.

**Set it up from the dashboard.** The pictures use stand-in names. `home-server` keeps the sign-ins, and `laptop` and `desk` follow it. Your Instance picker will show your own names. Link the machines first (**Settings**, **Linked instances**), and use an address each machine can reach, such as a Tailscale or LAN address. The machine that keeps the store needs a proxy key (`proxy.apiKey`), since that is how the others reach it. Pick one that is usually on, such as a server.

Each machine needs a current TeamRouter. If **Account sync** ends at the blue **Turn on account sync** button, with no **Or keep them on one of your own machines** under it, reload the page. If it is still missing, that machine is on an older version: update it, then reload.

1. Open **Settings** on the machine that will keep the sign-ins. If the page is showing another machine, pick this one in the Instance picker first.

![Settings on home-server. Account sync is off. Keep them on this machine is under the blue callback.net button. laptop and desk are linked and online.](../screenshots/account-sync-keep.png)

Click **Keep them on this machine**.

Leave the blue **Turn on account sync** button alone. That starts a callback.net sign-in. Leave **Follow** alone on this page too: the dropdown lists the other machines, and Follow here would make this machine follow one of them. The **Set up** buttons in the Linked instances table are that same callback.net sign-in, started on the machine in that row.

2. For every other machine, pick it in the Instance picker (or click **Open** on its row). On its **Account sync** card, choose the machine from step 1 in the dropdown, then click **Follow**.

![Settings showing laptop, reached through home-server. The follow dropdown is set to home-server.](../screenshots/account-sync-follow.png)

Leave **Keep them on laptop** alone. That would make the laptop the store instead of home-server. A machine that does not list home-server in the dropdown is not linked to it yet: link it first, then come back to this step. Repeat it for desk, and for any later machine.

The card checks that the chosen machine answers and is keeping the store before it saves. It then says this machine follows it:

![Account sync on laptop after Follow: it follows the accounts kept on home-server, with Sync now and Turn off.](../screenshots/account-sync-on.png)

The card then shows which machine keeps the accounts, how many accounts the store holds and when it last synced. **Sync now** runs a pass at once. **Turn off** (click it twice) stops sharing; the accounts stay where they are. **Keep them on this machine** and **Follow** do not use callback.net. A callback.net sign-in that is still waiting for approval is cancelled by either button, so it does not have to be cancelled first; an approval that arrives afterwards is not kept. A sign-in that has already been approved is left to finish saving, and a machine that is already signed in to callback.net still has to sign out before the switch. While this is on, starting a callback.net sign-in is refused, so a machine always syncs with one store only.

**Or in the config.** On the machine that keeps the store, set `"accountSync": { "mode": "host" }`. On each of the others, set `"accountSync": { "mode": "follow", "peer": "server" }`, where `server` is the name the machine is listed under in `peers` (see [Configuration](configuration.md)). Reload, or restart, to apply it.

**How it differs from callback.net.**

- **What each machine already has is shared.** With callback.net, an account is stored only when a machine signs it in or next renews it. Here, each machine's pass also stores every OAuth account the store does not hold yet with the tokens it has, as `import` would. So turning it on shares every account at once. Such a row is marked as a seed: it was read from a config, not just issued, so it may be a copy another machine has since renewed. A seed never replaces a newer token: a machine holding a later one keeps it, renews that one under the lock, and replaces the seed at its next pass. An account with no row yet gets its seed before its first renewal, so two machines that started from the same copy still renew it only once. A token that turns out to be dead is emptied by the first machine it fails on, as described above.
- **Changing the store waits for work under way.** Switching mode, or changing the address a follower reaches the store at, takes effect once any renewal already running has stored its result and released its lock in the store it started with.
- **A pending removal belongs to the store.** A removal still waiting for the store to take it (see above) is not given up when this machine signs in to callback.net or out of it, since that is not the store it was made against. Switching to another store gives it up, as a new callback.net sign-in does.
- **A pass runs every 5 minutes**, as well as at start, on reload and at **Sync now**. It is a read on your own network.
- **The store is a file** next to the config of the machine that keeps it: `<config>.sync-store.json`, mode `0600`. It holds the same tokens the config does, so treat it like the config. A follower reads and writes it through `POST /teamclaude/sync-store` on that machine. That route answers only a request carrying that machine's `proxy.apiKey`: a [client key](configuration.md) is refused, and so is a request without a key, even from the same machine, and a machine without a proxy key keeps its store closed. It answers only on the machine that keeps the store, and is never forwarded through another instance. A server and a CLI command on that machine share the file under a lock; a write never goes ahead without it, so a busy store makes a renewal wait rather than run unlocked. The tokens cross your network on the link's address, so use an address on a network you trust, such as Tailscale or your LAN, or HTTPS through a reverse proxy.
- **Rows from before count as seeds.** When a machine starts keeping the store, and each time it starts up while keeping it, every row already in the file is marked as a seed. The other machines may have renewed without it in the meantime, so an old row can't replace a newer token.
- **When the machine that keeps the store is down**, the followers keep serving with the tokens they have. A token that is still good is kept. One that has expired waits until the store answers again rather than being renewed without the lock, because renewing without it could sign the other machines out. If that machine is gone for good, turn the sync off on the others, or make one of them keep a new store. To have another machine take over by itself, use a [master and backups](#master-and-backups-failover) instead.

**Before you turn it off.** Once two machines share an account, each holds a copy of the same login. A machine where sync is off renews its copy on its own, which signs the others out of that account. So keep it on wherever a shared account is used, or remove that account from every machine but one before you turn it off. Turning it off doesn't delete the store file: `<config>.sync-store.json` still holds the tokens it had, so delete it yourself if that machine will no longer keep the store.

**Who can read the store.** On the machine that keeps it, the shared `proxy.apiKey` now reads every shared login. Give your Claude Code and Codex clients [client keys](configuration.md) instead of that key. A client key is refused by the store. While own-machine sync is on, `teamclaude callback login` is refused, so a machine never syncs with two stores.

`teamclaude status --json` reports the pass under `callbackSync` for both kinds of store.

## Master and backups (failover)

With one machine keeping the store, the others carry on when it goes down, but no sign-in that runs out can be renewed until it comes back. A master with backups removes that wait. Every member keeps the store: the master answers it, and each backup holds a copy of the master's that it keeps up to date. When the master stops answering, the next member in line takes over with that copy, and every machine moves to it on its own.

**Set it up.** Link the machines first (**Settings**, **Linked instances**), give each one a proxy key (`proxy.apiKey`), and give each an **Instance name** (Settings) that the others use for it too. In Docker, the default name is the container id, so set one. Then on each machine, in **Account sync**, enter the machines by name, the master first, and click **Use master and backups**:

```
server, hermes, desk
```

Enter the same list, in the same order, on every machine. To do it from one page, pick each machine in the Instance picker in turn. In the config it is:

```json
"accountSync": { "mode": "cluster", "members": ["server", "hermes", "desk"] }
```

A machine that runs this setting but is not in the list (a laptop, say) is a plain follower: it uses whichever member is master and keeps no copy.

**How the master is elected.** There is no vote. Every machine checks every member every 10 seconds, over the same link and key the dashboard uses (`POST /teamclaude/sync-cluster`), and works out the master on its own by walking the list from the top:

1. If it reaches its own name, it is the master: every member above it is down.
2. A member that answered is the master.
3. A member it has not heard from yet means there is no master for now. It waits rather than guess.
4. A member that has missed 3 checks in a row (30 seconds) is down, and the walk moves on to the next name. One exception: if another member answered this machine and reached that member at its own last check, the fault is only between those two machines. Then there is no master from here, and nothing takes over.

Every machine walks the same list, so they all reach the same answer. Taking over is then a handshake, so two machines that both think it is their turn never both answer. That happens, for example, when the master restarts just as its backup gives up on it:

1. The machine says it is a **candidate**. Every check of it says so from then on.
2. It checks every member again, there and then. It backs off if a member above it answers, or if any member says it is a candidate or the master. If two candidates see each other, both back off. The walk then makes the lower one a backup, and the higher one tries again at its next check.
3. It merges the copies of the store held by every member that answered, row by row. For the same account, the later token wins. A copy that another copy already contains brings nothing, so it can't restore an account deleted since. Deleted rows are also remembered for a month, so a copy from the other side of a split can't restore them either. A row locked in any copy stays locked. It then starts a new *term*, numbered above every term it has seen, and marks every row as a seed, as when a machine starts keeping the store (see above). A newer token on any machine still wins over the merged copy. A row that was locked for a renewal on the old master stays locked for a full lease (30 seconds), so that renewal can store its token first.

A master steps down when any of these happens:

- A member above it in the list is up.
- A member it reaches runs a different list, or its own list changes.
- Another member says it is a candidate or the master.
- A member holds writes its own copy lacks.

Stepping down first clears the store's *write fence*, while this machine still says it is master. From that moment, this server also takes no store call of its own. If the fence can't be cleared because the store file is busy, the step-down stays pending. The machine keeps saying it is master, so nobody takes over yet, and it tries again at each check. The store file names the machine it is answered by. Every store call checks that name inside the file lock, whether it comes from this server, from a CLI command on this machine, or from another machine. So once the fence is cleared, a renewal still running on the old master can no longer write. The copy the next master takes is then final.

Each copy remembers which terms it has taken in, and how far into each. A backup replaces its copy with the master's only when the master's copy already contains it. A copy holding writes the master lacks, such as the other side of a network split, is kept. The master steps down for it and merges it in at a new term.

So when `server` goes down, `hermes` takes over after 30 seconds and `desk` follows it. When `server` comes back, `hermes` steps down, `server` takes over the copy `hermes` kept (with everything renewed meanwhile), and `hermes` and `desk` follow `server` again.

While there is no master, the machines behave as they do when a single store machine is down. A token that is still good is used. One that has run out waits rather than being renewed without the lock. The card shows why there is no master: a member it has not heard from yet, a member it cannot place among its linked instances, a member on an older version, or a member that runs with a different list. A member list that differs between machines never lets any of them take over, so fix the list rather than waiting.

**What it cannot protect against.** If the network splits so that neither side reaches any member of the other, each side elects its own master. Both may then renew the same sign-in, which signs one side out of that account. When the split heals, both masters step down. The member higher in the list merges both sides' copies, and the next renewal or sign-in sets things right. With only two members there is no third to notice a split, so use three where you can. Up to 10 seconds of writes made just before a master dies may not have reached a backup's copy. A token renewed in that window is not lost, since the machine that renewed it stores it again at its next sync. A removal made in that window may have to be made again.

**The card.** It names the master and this machine's place. It lists every member as up, down or not heard from yet, and says when there is no master and why. The **Account sync** column of the Linked instances table says which machine is the master. **Turn off** stops sharing on that machine only.

## Moving accounts to a new machine (export / import)

Setting up another of your machines doesn't have to mean signing in to every account again. Export the accounts from a machine that already has them, copy the file over, and import it:

```bash
# on the machine that is already set up (stop its server first)
teamclaude accounts export ~/teamclaude-accounts.tcx --disable-source

# on the new machine
teamclaude accounts import ~/teamclaude-accounts.tcx
```

Both commands ask for a passphrase on the terminal: export asks twice and wants at least 8 characters. For a script, set `TEAMCLAUDE_EXPORT_PASSPHRASE` instead. The file is written with mode `0600`, and an existing file is never overwritten unless you pass `--force`. Even then it's replaced through a new private file, never by writing into the old one, so an old file's looser permissions don't apply. Delete the file once the new machine is set up. It holds live logins.

**What goes into the file.** Every account that has a stored login: Claude and Codex OAuth accounts, API keys and [third-party backends](#third-party-backend-accounts). For each one, the file holds its identity, its tokens or key (with the [date its refresh token lapses](#why-an-account-is-in-error), where known), and the settings that mean the same thing on any machine (`priority`, `disabled`, `cordoned`, `endsAt`, `switchThreshold`, `modelMap`, spending caps, a prepaid `credit` and so on). Fields this version of TeamClaude doesn't know aren't carried. What stays behind is what belongs to the machine: the entry `id`, `source`, per-account [`routing`](#per-account-routing-routing) (it names a proxy, often with a password, that the new machine may not reach) and quota readings, which are learned again from traffic. An [`importFrom`](#delegating-credentials-to-a-file-importfrom) account, or a Codex account that reads `~/.codex/auth.json`, has its tokens read from that file and written into the export, since the path means nothing on the other machine.

**Encryption.** The passphrase is stretched with scrypt and the accounts are encrypted with AES-256-GCM, using only Node's built-in crypto. The readable part of the file (format, version, export time, account count) is bound to the ciphertext, so an edited file fails to open the same way a wrong passphrase does. `--plain` writes unencrypted JSON instead, and says so. Use it only when the file never leaves your hands.

**Import never signs anything in or out.** It reads the file, merges it into the config under the config lock, and tells a running server to reload. It doesn't refresh a token, fetch a profile or talk to callback.net, so it spends no quota and rotates no tokens. Matching works as for `login`: identity first (account and organization for Claude, ChatGPT account and user for Codex), the display name only when nothing contradicts it.

- The whole file is checked first. If any record lacks the credential its type needs, has an unknown type, or holds a field of the wrong shape (`models` that isn't a list of names, for example), nothing is imported and the bad records are listed.
- An account the new machine doesn't have is added under its exported name. A name already taken by a different account gets the organization or a number appended. An OAuth login and an API key, a Claude and a Codex login, or two backends with different `upstream` addresses are never treated as one account, even when they share a name.
- An account it already has is updated only when the imported token is newer (a later `expiresAt`). Only the login and identity are updated: the name, priority, routing and other settings, a cordon or end time included, stay this machine's own. The refresh token's lapse date comes with the new login, or is cleared when the file states none. `--force` replaces the login even when this machine's own is newer, or when there's nothing to compare, such as two different API keys.
- An account that reads its login from a file here (`importFrom`) is left alone. The next reload would read that file again over anything written to it.

The summary lists each account as added, updated or skipped, with the reason for every skip.

**One login, one machine.** Claude and Codex both rotate the refresh token on every renewal. Two machines renewing the same copied login sign each other out of that account, and it lands in `error` ("needs re-login") on whichever renews second. So after exporting, stop using the accounts on the old machine. `--disable-source` does that for you: it [disables](#managing-accounts) the exported accounts on the old machine once the file is written (`teamclaude enable <name>` undoes it). It refuses to run while that machine's server is up (it looks where the server binds, `proxy.host` or `TEAMCLAUDE_HOST` included), because a running server can renew a login between the snapshot and the disable. Then the file would hold a dead login while the live one sat disabled. If a login still changes before the disable (another `teamclaude` command renewing it, say), the file is deleted, nothing is disabled, and you're asked to run the export again. It disables them rather than removing them, so a callback.net tombstone can't follow the accounts to the new machine. An `importFrom` account's login is also still held by Claude Code or the Codex CLI on the old machine, and the export says so.

If you want the same accounts live on several machines at once, use [callback.net sync](#syncing-accounts-across-machines-callbacknet) instead. It hands renewals between installs through a lock, so they never sign each other out. The two work together: import onto a new machine, then sign it in to callback.net.

The export is for moving **your own** accounts between **your own** machines. It isn't a way to hand a pool to someone else (see [compliance](compliance.md)).

## Per-account routing (`routing`)

One account can leave through its own proxy while the rest of the fleet goes direct (or through the fleet [upstream proxy](proxy-modes.md#upstream-proxy)):

```bash
teamclaude login --name "waffles@waffle.com" --routing "socks5h://alice:s3cret@proxy.example.com:1080"
teamclaude routing waffles@waffle.com socks5h://alice:s3cret@proxy.example.com:1080
teamclaude routing waffles@waffle.com        # show it (password masked)
teamclaude routing waffles@waffle.com --check  # show it, and test the proxy
teamclaude routing waffles@waffle.com none   # clear it
```

Or in the config:

```json
{ "name": "waffles@waffle.com", "type": "oauth", "routing": "socks5h://alice:s3cret@proxy.example.com:1080" }
```

**Every** connection made for that account (request forwarding, OAuth login and token refresh, profile, usage and quota probes) tunnels through the proxy with TLS end to end, and no other account is touched. A routed account bypasses both the fleet upstream proxy and sx.org: the contract is that its traffic never leaves by another path, so even a post-429 sx retry goes through the account's own proxy.

Schemes:

| Scheme | Protocol | Hostname resolution |
| --- | --- | --- |
| `http` | HTTP `CONNECT` | at the proxy |
| `socks5` | SOCKS5 | locally |
| `socks5h` | SOCKS5 | at the proxy |
| `socks4` | SOCKS4 | locally (IPv4 only) |
| `socks4a` | SOCKS4 | at the proxy |

Optional `user:pass@` auth works for `http` and `socks5`/`socks5h` (SOCKS4 carries a username only, so a password there is refused with a message). A bare `host:port` is read as `http`. The `h`/`a` forms are usually what you want for a remote exit: the proxy resolves the hostname, so the exit's DNS view matches its geography.

The value is validated when the account is read: a bad URL is reported once and ignored, never fatal, and so is a URL that names this server's own address, which would send the account's requests straight back into the proxy (the CLI, the TUI and the MCP tool refuse to store one). It shows masked in `teamclaude accounts`, `status`, the TUI and the web dashboard, and the reload note above applies to disk edits and `routing` changes alike. The proxy password is masked everywhere it is printed, error messages and the MCP write log included. `teamclaude api --account <name>` sends the account's credential, so it leaves through the account's proxy as well. Changed alongside: `teamclaude api` used to bypass the fleet [upstream proxy](proxy-modes.md#upstream-proxy) too, and now goes through it when one is configured, like every other call TeamClaude makes with an account's credential.

Besides the CLI there are two more places to set it. In the TUI, **`g`** then **Account proxy** picks an account and asks for the URL (`none` clears it). Over the [MCP endpoint](usage.md#mcp-endpoint) the tool is `set_account_routing`.

### What is not routed

Routing covers what TeamClaude does with the account's own credential. Two kinds of traffic are outside that, and both keep the fleet path:

- Claude Code's own identity calls (`/api/oauth/*`, `/v1/code/*`, the claude.ai connector list `/v1/mcp_servers`, the privacy consents `/v1/privacy-consents`, the Remote Control bridge's `/v1/environments/*`, `/v1/sessions/*`, `/v2/session_ingress/*` and `/v2/ccr-sessions/*`, and its token refresh), along with its [bootstrap, policy, feature, WebFetch and registry calls](proxy-modes.md#mitm-proxy-mode-default) unless `proxy.controlPlane` is `"pool"`, are relayed with the credential of the Claude Code login, never with a pooled account's, so they belong to no account here. That holds even when the login is the same person as a routed account.
- A sign-in or import that names no account. Which account it belongs to is only known once the profile has been read, so that lookup cannot use a proxy it has not found yet. Pass `--name` (or `--routing`) and it can.

### The proxy is tested before anything depends on it

`login --routing`, `import --routing`, `routing <name> <url>` and the TUI row all open a tunnel through the proxy to the account's upstream and finish the TLS handshake before they change anything. No request is sent, so the only credential that leaves the machine is the proxy's own. If the test fails the command stops and nothing is saved:

```
$ teamclaude routing waffles@waffle.com socks5h://alice:wrong@proxy.example.com:1080
Routing proxy check failed: account routing proxy socks5h://alice:***@proxy.example.com:1080: SOCKS5 authentication failed
Nothing was changed. Fix the proxy or the URL, or pass --no-check to skip this test.
```

For an OAuth login this is what saves the sign-in. The authorisation code works once, so a wrong proxy password found at the token exchange would cost you the whole browser flow. Pass `--no-check` when the proxy is not up yet.

`--routing URL` and `--routing=URL` both work. A `--routing` with nothing after it is an error and is never ignored: the account would otherwise be added from this machine's own address, and that is the one outcome the flag exists to prevent.

### Signing a routed account in again

`teamclaude login --name "waffles@waffle.com"` reuses the routing that account already has, so a re-login leaves through the same proxy without the URL being typed again. The stored value is only borrowed for the sign-in and is left as it was.

If that proxy is dead and the account needs a new sign-in now, add `--routing none`. That signs in without a proxy and clears the stored routing, the same way `teamclaude routing <name> none` does.

Without `--name`, TeamClaude cannot know which account a sign-in belongs to until it is over. If it turns out to be a routed account, the command says that the sign-in went out unrouted and how to route the next one.

### When the proxy is down

A proxy that refuses connections, times out or rejects its credentials takes only its own account with it. The request that found out fails over to the next account. The routed account is then held out of rotation for 30 seconds, so the requests behind it do not each wait on a dead proxy, and the first request after the hold tries the proxy again.

While the hold lasts, `status`, the TUI and the dashboard show the account as blocked with "the account's routing proxy is unreachable", and the server log names the account and its masked proxy. When every eligible account is in that state the client gets a `429` whose message says so and whose `retry-after` is the rest of the hold, not a quota reset. A request pinned to the account (`TC_ACCT`) still goes to it. Changing the account's routing lifts the hold at once.

Two fleet features reason about this machine's own exit address, which a routed account no longer uses. A `429` on a routed account does not trigger the [sx.org](proxy-modes.md#sxorg-proxy-mode) retry or its sticky window. The `egress.pin` check runs before an account is chosen, so while the machine's own exit IP is wrong it holds every request, including ones a routed account could have served.


Accounts can also be added, removed and reordered from the TUI settings screen: **`g`** → **Add account** / **Remove account** / **Reorder accounts**.

### Why an account is in `error`

An account leaves rotation as `error` when upstream rejects its refresh token, or answers 401 to a token that has none to refresh with: on a request, or on the quota probe's usage or profile read, so an idle account is caught without waiting for traffic (the usage read can answer such a token 429, the profile read says 401). The probe then stops sending that token until new tokens arrive. A 401 that says the token lacks a scope for that endpoint is not counted: the account stays in rotation (see [Token scope denials](routing.md#token-scope-denials)). The server log quotes upstream's message for each 401, so it shows why an account was taken out. `teamclaude status` names which, instead of pointing at the logs — `needs a re-login: upstream rejected its refresh token (400 invalid_grant: Refresh token expired); last good refresh 3d ago — run: teamclaude login`, with the token endpoint's own OAuth error and description when it sent them, and when the last refresh that worked happened if this process saw one — and `GET /teamclaude/status` carries the same under `accounts[].errorReason`: `code` (`refresh_rejected` or `credential_rejected`), `detail`, `since` (epoch ms), `remedy`, the login command that brings it back, and `link` (`null` here). It is `null` whenever the account is not in `error`. Both codes are kept in the state file against a digest of the account's tokens (never the tokens), so a restart does not put a rejected token back in rotation to take a 401 on its first request; a sign-in since then changes the tokens and clears it. A refusal about the account itself, below, is not kept: the first request after a restart asks upstream again. `accounts[].lastRefreshAt` (epoch ms, `null` until a refresh succeeds in this process) is the last refresh that worked: an expired token after days idle reads differently from one rotated away by a login elsewhere. The TUI names the reason in the status column (`re-login` for those two codes, `on hold` for `account_on_hold`, `refused` for upstream's other account refusals below, `error` for any other) and draws the same line under the account's row. For a Claude account, upstream rejects the refresh token only with the token endpoint's own `invalid_grant`, or with a refusal for an account on hold (`account_on_hold`, below). Any other `400`, `401` or `403` to a refresh, such as a page from a firewall or proxy in front of the endpoint, or an OAuth error about the client or the request, leaves the account in rotation with its token, as a `5xx` does. Unlike a `5xx`, it also holds that refresh token for 30 seconds: no request or probe sends it again until then, while a different one that reaches the account (a sign-in, an import, a renewal another install stored on callback.net, once a sync pass takes it) is tried at once. An account has one such hold at a time: if that different token is answered the same way, its own hold replaces the first.

**Knowing ahead of time.** A refresh token can have a lifetime of its own, counted from the sign-in and not extended by the refreshes in between; once it lapses the account needs a new login whatever state it was in. TeamClaude takes that date from where it is stated: the token endpoint's response at login or refresh (`refresh_token_expires_in`, the field Claude Code reads; `refresh_token_expires_at` is read too), or the credential file an account was imported from (Claude Code's own store carries `refreshTokenExpiresAt`). For a Claude account, a `teamclaude login` whose response states no lifetime records 30 days from the sign-in, which is what Claude Code records in the same case, and matches the 28 to 30 days measured in [#674](https://github.com/KarpelesLab/teamclaude/issues/674). One whose response states a lifetime that cannot be believed (further out than ten years, zero, or more than a day past) records none. That date is an expectation, not a statement from the provider: if a refresh still succeeds after it, the date is dropped. Nothing else is assumed: a refresh that states no lifetime leaves the date as it was, a Codex login gets one only when its response states it, and an account signed in before this was recorded shows none until its next login, which says nothing about how long its token has left. Where the date is known, `teamclaude status` prints it under the account — `Login    refresh token expires in 6 days (2026-12-10)` — and `GET /teamclaude/status` / `status --json` carry it as `accounts[].refreshTokenExpiresAt` (epoch ms; the key is absent when unknown). The MCP `get_status` tool reports it as `accounts[].loginExpiresAt`, present on every subscription login: an ISO time, or `null` when unknown, and for a [long-lived](#long-lived-login) account its token's own date. An API key or a [third-party backend](#third-party-backend-accounts) has no sign-in and no such key. From 5 days out the row turns yellow and names the login command, the TUI draws the same line under the account's row, and the running server logs one line per account per day: `Account "<name>": its refresh token expires in 3 days — run: teamclaude login`. Past the date it reads `expired` for as long as the account is still in rotation. A refresh keeps the earlier of the date held and the one newly stated; a new login or import replaces it, or clears it when it states none. With [callback.net sync](#syncing-accounts-across-machines-callbacknet), the date travels in the same row as the token it describes, between installs recent enough to write it; a token taken from an older install arrives without one.

It also leaves rotation when upstream refuses the account itself ([account refusals](routing.md#account-refusals)). Then `code` is upstream's error code, such as `verification_required` or `account_on_hold`, `detail` is upstream's message, and `link` is the address in that message when it is a plain https link on `claude.ai`, `anthropic.com` (or a subdomain of either) or `platform.claude.com`. Status reads `refused by upstream: <message> — once resolved, run: teamclaude login`: resolve it at the link, then sign in again to bring the account back. A sign-in on another install signed in to [callback.net](#syncing-accounts-across-machines-callbacknet) puts it back in rotation here too, at this install's next pass. So does any other new token for the account, since this install cannot tell one from a sign-in: one another install renewed, at the next pass, or tokens changed on disk, at the next reload. That is a trade-off: if upstream still refuses the account, the first request sent to it is refused again and fails over, which takes the account out of rotation again, and until then status shows it active, without the refusal. A refused account's refresh token failing afterwards does not replace the refusal, and a refusal replaces a dead-token error, since signing in again alone would not bring the account back.

An account Anthropic has put on hold gets its refresh refused with `error_description: "account_on_hold"`. A re-login does not lift that, so it is reported as a refusal like the ones above: `code` is `account_on_hold`, `detail` is Anthropic's own message with the appeal link (`Your account is on hold and can't use Claude Code. View details or appeal: https://claude.ai/restricted`), `link` is that appeal link, and status, the dashboard and `teamclaude switch` say upstream refused the account rather than that it needs a re-login. `remedy` is still `teamclaude login`: the refused token is not sent again, so once the hold is lifted a sign-in puts the account back.

### When a plan lapses

With the [quota probe](quota.md#quota-probe) on, each Anthropic account's OAuth profile is read again at most once an hour. When an account that showed a Claude Max or Pro plan reads as having neither, `teamclaude status` adds a line under it:

```
Plan     its OAuth profile no longer shows the Claude Max plan (since 2h ago) — renew the plan or disable the account
```

`GET /teamclaude/status` carries `accounts[].subscriptionLost`: `plan` (`Max` or `Pro`) and `since` (epoch ms, when it was first seen). It clears when the profile shows a plan again or the account gets new tokens (a `teamclaude login`; the next profile read reports the loss again if the plan is still gone), and it is kept across a restart. A failed profile read changes nothing. A change between plans (Max to Pro, or a different Max tier) is logged.

The account is not taken out of rotation for it. The profile is a second-hand view of the plan, and what the account can still serve is decided by upstream's answers to its requests, which the proxy already acts on. Disable the account if you do not want it tried.

### Signing in again from the TUI

An OAuth account whose refresh token upstream has rejected — typically because the same account was signed in somewhere else, which rotates the token and kills the copy TeamClaude holds — shows as `re-login` and stays that way until someone signs in again. Press **`l`** on the dashboard: the picker opens on the first account in `error`, and **Enter** opens the login panel for the account's provider (Claude or Codex). The panel works when the server is on another machine, reached over SSH:

- **The link.** The full sign-in URL is drawn under the label, wrapped across lines and starting at the left edge, so you can select it by hand in any terminal. It is also an OSC 8 hyperlink: click it in a terminal that supports them.
- **The clipboard.** The panel sends the link to your clipboard with OSC 52 when it opens, and again on **`c`**. Your terminal must allow OSC 52 (some, iTerm2 among them, have it off by default). `c` is a key only while the paste field is empty.
- **The paste field.** After you sign in, paste what the sign-in left you and press **Enter**:
  - Claude: the code the page shows.
  - Codex: OpenAI sends the browser to `http://localhost:1455/auth/callback`, which does not load on another machine. Copy that whole address from the browser's address bar and paste it.

  A paste that cannot be used (one from another attempt, or the link itself) is refused with the reason, and you can paste again.
- **Esc** cancels the sign-in and closes the listener.

On a local terminal a browser also opens on this machine, and the sign-in finishes by itself when you approve it there. Over SSH, or on Linux with no display, no browser is opened. For Codex, connect with `ssh -L 1455:localhost:1455 <host>` and the laptop's browser reaches the server's listener, so the sign-in finishes without the paste. The panel waits up to five minutes, and the proxy keeps serving meanwhile.

The server decides whether its terminal is remote from its own environment (`SSH_CONNECTION` or `SSH_TTY`; on Linux, no `DISPLAY` or `WAYLAND_DISPLAY`). A server that a service started inside tmux, and that you attach to over SSH later, still has the service's environment. It then opens a browser on the host as well, which nobody sees; the link and the paste work as usual. Start such a server with `TEAMCLAUDE_REMOTE=1` to say it is remote (`0` says local). Inside tmux, the clipboard and the link only reach your terminal with the tmux options in [Signing accounts in over SSH](#signing-accounts-in-over-ssh).

The tokens go to the account the browser actually signed in as, matched by identity exactly as `teamclaude login` does — not to whichever row was highlighted. Sign in as a different account and that account is updated (or added) instead, the activity pane says so, and the row you picked still needs its login. A [long-lived](#long-lived-login) account is not signed in from here: this sign-in is the ordinary one, which would make it a refreshing account, so on its row the pane names `teamclaude login --long-lived --name <name>` to run instead.

The sign-in runs in the server's process, so the key is not offered in `teamclaude attach`. You can also sign in on a machine that has a browser: if that install and the server are both signed in to [callback.net](#syncing-accounts-across-machines-callbacknet), run `teamclaude login` there, and the server takes the new token at its next pass (press **R** in its TUI, or run `teamclaude callback sync` on it, to start one now).

**Reorder accounts** sets the order the account list is drawn in — `↑`/`↓` pick an account, `←`/`→` move it up and down, each move saved as you make it. It writes a `displayOrder` on the entry and touches nothing else: an account keeps its place in the `accounts` array, so route pins, session pins and `TC_ACCT` all go on naming the same accounts, and rotation order stays `priority`'s business alone. An account with no `displayOrder` — every account, until the first time you arrange them, and every one added afterwards — lists after the ones that have one, which is where a newly added account appeared anyway. A [third-party backend](#third-party-backend-accounts) served by a local process is infrastructure rather than a seat to rotate between: the TUI keeps those at the end of the list, and the screen leaves them there.

### Signing in again from the dashboard

The dashboard sends `{"provider":"claude","account":"<name>"}` to `POST /teamclaude/login/start` for **Sign in again**. A different identity leaves the original account unchanged. Use **Try again** to start over. The separate Claude-only routes can renew one account in particular. `POST /teamclaude/claude-login/start` with `{"account": "<name>"}`, the account's name in the config, starts a sign-in whose finish saves onto that account only. If the code's sign-in is a different account or organization (an account uuid or organization that differs from the one the entry holds, or an identity another entry already holds), `POST /teamclaude/claude-login/finish` answers `409`, saves nothing, and leaves the sign-in waiting under the same id with a new link in the answer's `url`. An entry with no account uuid stored, or whose organization cannot be compared, takes the sign-in. Without `account` the finish saves whichever account signed in, as `teamclaude login` does. The routes are described under [Status dashboard (browser)](usage.md#status-dashboard-browser); a new sign-in omits `account`.

## Signing accounts in over SSH

A login normally ends with the browser sent back to a listener on the machine that started it,
and the browser on your laptop cannot reach the server's loopback. So over SSH TeamClaude opens
no browser on the host. It gives you a link to open on the laptop, and you paste the answer back:

- `teamclaude login` prints the link. Paste back the code the page shows after you sign in.
- `teamclaude login --codex` prints the link. After you sign in, the browser is sent to
  `http://localhost:1455/auth/callback`, which does not load. Paste that whole address at the
  prompt.
- **`l`** in the attached TUI opens a panel with the link (clickable, and sent to your clipboard)
  and a paste field. See [Signing in again from the TUI](#signing-in-again-from-the-tui).

TeamClaude tells an SSH session from its environment (`SSH_CONNECTION`, `SSH_TTY`), and on Linux
also treats a missing display (`DISPLAY`, `WAYLAND_DISPLAY`) as remote. A server that a service
started inside tmux never sees your SSH session: it runs with the service's environment, however
you attach to it later. It would then open a browser on the host, where nobody sees it. Start it
with `TEAMCLAUDE_REMOTE=1` to say it is remote (for example `tmux new-session -e TEAMCLAUDE_REMOTE=1 ...`);
`0` says local whatever the environment shows. `TEAMROUTER_REMOTE` is the same setting.

For Codex, forward the callback port and the sign-in finishes without the paste:

```sh
ssh -t -L 1455:localhost:1455 <host> 'tmux attach -t teamclaude'
```

The TUI sends the link to the clipboard (OSC 52) and draws it as a hyperlink (OSC 8). Inside tmux
neither reaches your terminal by default. Add these lines to `~/.tmux.conf` on the host:

```
# Accept OSC 52 from applications and pass it on. The default, external,
# drops an application's clipboard write.
set -g set-clipboard on
# Pass OSC 8 hyperlinks on (tmux 3.4 or later). The pattern is matched against
# your terminal's TERM: xterm* covers xterm-256color and xterm-ghostty, and *
# covers every terminal.
set -as terminal-features ',xterm*:hyperlinks'
```

Then run `tmux source-file ~/.tmux.conf`, and detach and attach again: tmux reads
`terminal-features` when a client attaches. OSC 52 also needs the `clipboard` feature for your
terminal; tmux's default `terminal-features` already gives it to `xterm*`. `allow-passthrough on`
carries the clipboard write too, because the TUI sends it in both forms. Your terminal must allow
OSC 52 as well; some have it off by default.

You can also sign in on the laptop. If the laptop and the server are both signed in to
callback.net (`teamclaude callback login` on each), run `teamclaude login` on the laptop. The
server takes the new token at its next pass, and **R** in its TUI starts one. The laptop's config
then holds the account too, which is safe: callback.net makes the installs take turns to refresh a
token. See [Syncing accounts across machines](#syncing-accounts-across-machines-callbacknet).

## The `id` field

Every account entry carries an `id`, added the first time the config is read and written back on the next save. It is what ties an entry to the running account built from it: entries without a usable credential are skipped at startup, so an entry's place in the file is not the account's place in the fleet, and a token refreshed for one account would otherwise be recorded against another.

Hand edits are fine. Leave the `id` alone and it keeps working; delete it and a new one is issued on the next read. If you copy an account block to make a second entry, the duplicated `id` is spotted on the next read and the later of the two gets a fresh one.

## Codex accounts (experimental)

An OpenAI Codex subscription can be pooled alongside your Claude accounts.

```bash
teamclaude login --codex     # browser sign-in, repeat per account
```

Add `--no-browser` to print the URL instead of opening one, and `--name` to
label the account yourself (it defaults to the email on the login). Over SSH,
or on Linux with no display, no browser is opened.

A login updates the row of the ChatGPT account (workspace) and user it signs
in as. One email in two workspaces, such as a Personal plan and a Business
workspace, is two accounts: the second one added without `--name` is named
`email (plan)`, for example `me@example.com (plus)`, or `email (2)` when the
plan is unknown or that name is taken too. A row that has no account id yet,
such as one that imports `~/.codex/auth.json` (below), is still matched by its
name: give it a name other than the email, or sign in with `--name`.

On a terminal you can finish the sign-in from another device. Open the URL
there and sign in. The browser is then sent to
`http://localhost:1455/auth/callback`, which does not load on that device:
copy the whole address from its address bar and paste it at the prompt. With
`ssh -L 1455:localhost:1455 <host>` the browser reaches the listener instead,
and the sign-in finishes by itself. If port 1455 is in use (a running
`codex login` holds it), the paste still works; without a terminal to paste
into, the login fails, because nothing else can finish it.

To pool a login you already have, or to add one without a browser, point an
account at the Codex CLI's own credentials file instead — it defaults to
`~/.codex/auth.json`:

```json
{ "name": "me@example.com", "type": "oauth", "provider": "codex" }
```

The Codex CLI honours `CODEX_HOME`, so several logins can be kept side by side
and pooled with `importFrom`:

```bash
CODEX_HOME=~/.codex-second codex login
```

```json
{ "name": "second", "type": "oauth", "provider": "codex",
  "importFrom": "~/.codex-second/auth.json" }
```

Then tell Codex to reach TeamClaude instead of OpenAI. `teamclaude connect codex` writes this to `~/.codex/config.toml` for you (see [Connecting your tools in one step](usage.md#connecting-your-tools-in-one-step)); by hand, it is:

```toml
model_provider = "teamclaude"

[model_providers.teamclaude]
name = "teamclaude"
base_url = "http://127.0.0.1:3456/backend-api/codex"
wire_api = "responses"
```

### Through the MITM proxy (no Codex config needed)

MITM mode intercepts `chatgpt.com` as well as `api.anthropic.com`, so a Codex CLI
launched behind the proxy is pooled with no `~/.codex/config.toml` change at all:

```bash
eval "$(teamclaude env)"   # HTTPS_PROXY + NODE_EXTRA_CA_CERTS
codex
```

Two boundaries worth knowing:

- `chatgpt.com` is intercepted **only when a Codex account is configured**. An
  Anthropic-only fleet tunnels it untouched — intercepting a host nobody asked
  the proxy to read is not a neutral default. A Codex account added while the
  proxy runs (by a login, a reload or credential sync) is pooled through MITM
  at once only if the certificate the proxy presents already names
  `chatgpt.com`, as one left by an earlier Codex account does. Otherwise that
  starts with the proxy's next restart, and until then `chatgpt.com` is
  tunnelled: the Codex CLI runs on its own ChatGPT login, nothing is pooled or
  booked against the fleet, and a `CONNECT` pinned to a Codex account, or to
  an API-key account with an `upstream` of its own, is refused with `503`.
  `teamclaude env` and `teamclaude run` warn while that restart is due (see
  [the trust model](proxy-modes.md#trust-model)).
- `ab.chatgpt.com` is never intercepted. It is OpenAI's telemetry endpoint,
  carries no inference, and there is nothing there to rewrite.
- On the intercepted `chatgpt.com`, only `/backend-api/codex/*` is pooled.
  Everything else the CLI sends there — the workspace discovery codex-cli
  0.156 makes before every turn (`/backend-api/wham/accounts/check`), its
  plugin, MCP and settings calls — goes through to `chatgpt.com` with the
  client's own login, untouched. Those calls are not inference and belong to
  that login; they used to be classified as Anthropic traffic and answered 404
  by `api.anthropic.com` ([#492](https://github.com/KarpelesLab/teamclaude/issues/492)).
- The Codex **Responses WebSocket** is refused (`501`). A WebSocket is relayed
  with the client's own headers, so a turn over it would run on the client's
  login and book nothing against the pool. Refused, the CLI falls back to
  HTTPS, where the pool serves it — the cost is its reconnect attempts before
  it does.

The base-URL route below still works and is the way to pool Codex without MITM.

`OPENAI_BASE_URL` does **not** work for this — a ChatGPT-authenticated Codex
ignores it. `model_providers` is the supported redirect.

The `/backend-api/codex` suffix matters. A Codex subscription authenticates
against the ChatGPT backend, not the OpenAI API platform — pointed at
`api.openai.com` the same token is refused with `Missing scopes:
api.responses.write`. Codex appends `/responses` and `/models` to `base_url`,
so this suffix makes it emit exactly the paths the ChatGPT backend expects and
TeamClaude forwards them verbatim.

### How it shares the port with Claude

One listener serves both CLIs, because the request path says which pool of
accounts is eligible: Claude Code posts to `/v1/messages`, Codex posts to
`/backend-api/codex/responses`. An Anthropic account is never offered a Codex
request and vice versa, so the two rotate independently on one port, one config
and one TUI.

### What differs from a Claude account

- The credential is injected as `Authorization: Bearer`, plus a
  `ChatGPT-Account-Id` header. That header is OpenAI's counterpart to the
  `account_uuid` TeamClaude patches into an Anthropic request body — so the
  Codex path performs no body rewrite at all.
- Tokens refresh against `auth.openai.com` using the Codex CLI's own client id.
- The proxy waits **5 minutes** for the response head instead of the fleet's 2,
  because the ChatGPT backend sends nothing until the model has finished
  reasoning — on a large-context turn that is minutes of silence on a perfectly
  healthy socket. The wait covers the head only: once it arrives the deadline is
  dropped and the body streams for as long as it needs.
  `TEAMCLAUDE_UPSTREAM_HEADERS_TIMEOUT_MS` overrides both figures.
- The request body is forwarded untouched. This is a passthrough, not a
  translation layer: TeamClaude never converts between the Anthropic and OpenAI
  protocols.

### Quota

Codex reports its limits on every response, and TeamClaude normalises them into
the same fields the Anthropic path fills — so the switch threshold, reset
countdowns and the TUI's quota bars work for Codex accounts too, and rotation
happens *before* upstream refuses rather than after a 429.

Two details are worth knowing if you read the raw headers:

- Limits arrive in families. The unnamed one is the account-wide limit; a family
  carrying `-limit-name` is model-scoped, the counterpart of Anthropic's Fable
  weekly bucket.
- `primary` and `secondary` are positions, not durations — the account-wide
  family can put its 7-day window in `primary` while a model-scoped family puts
  a 5-hour window there. Windows are classified by their stated
  `window-minutes`, never by position.

### Free rate-limit reset credits

OpenAI occasionally grants a ChatGPT account a free **rate-limit reset credit**:
redeeming one clears the account's spent windows ahead of their own reset. The
Codex CLI offers it as a manual action only, so a pooled account that runs dry
would otherwise sit out the rest of its week holding one.

The count an account holds comes free with the quota probe — it rides on the
same `/wham/usage` payload the quota reading does — and shows up as `RC1` on the
TUI row, a `Reset` line in `teamclaude status`, and a badge on the dashboard
card. It survives a restart, which matters because the probe is off by default.

The probe and a quota re-read after a reset refresh the count, so a reading can
outlive the credit it describes — redeemed in the Codex CLI, or expired. The `status` line therefore
says how old the reading is (`as of 3h ago`), and every surface drops it once it
is more than 7 days old.

When an account holds a credit, the same probe also reads its credit list
(`GET /wham/rate-limit-reset-credits`) to learn when each credit expires. It does
this only when the count is new to it or the dates are more than 6 hours old, so
a probe costs at most one extra read that often, and an account with no credits
costs none. A read that fails is not tried again for 30 minutes. Like the count, the dates are only read where you already run the
probe or press **Refresh quota**.

#### Being told about a credit

The dashboard tells you when a Codex account gets a credit, and when one is
about to run out:

- On the **Logs** page, under **Resets**: *Got a free reset credit: 2 left*
  when a usage read finds more credits than the last one did, and *A free reset
  credit expires in 2 days (…): use it before then* once per credit, when a
  credit read finds one expiring within three days.
- On the **Quota** page, a banner above the sections for the same two
  events: a credit granted in the last 7 days, and a credit that expires within
  three days. **Dismiss** hides that one event in this browser; a later grant or
  another credit's expiry shows again.
- Next to *resets left*, on the Quota page and in the Accounts page's **Resets
  left** column, the date the soonest credit expires (*1 reset left · expires
  Nov 12*). Once the count changes (a credit granted, spent or expired), the
  page leaves the date off until the next refresh reads the credit list again.

OpenAI says when a credit expires, but not when the next one will be granted,
so the dashboard can tell you a credit is new only after it has arrived.

The count is what the account **holds**. Whether a particular credit can be
spent is a separate question — the payload's `applicable_available_count` is
upstream's own view of how many would reset a window right now, and is named on
the `status` line when it is zero — and spending one is a manual action unless
you arm the switch below.

#### Spending one from the dashboard

On the [dashboard](usage.md#status-dashboard-browser), every Codex account with a reading
says how many resets it has left: beside its controls on the **Quota** page, in
the **Resets left** column on the **Accounts** page, and summed across accounts
on the Quota page's Codex section. An account holding one gets a **Reset usage**
button on both pages. The first click arms it; a second click within 8 seconds
spends one credit on that account, the one that expires soonest. It
sends `POST /teamclaude/reset-credits/redeem` with an `{"account": ...}` body
(plus `provider` and `org` where a name is shared), the same way **Refresh
quota** names its account.

This is your own decision, so none of the conditions below apply: it works with
`autoRedeemResets` off and whether or not the weekly window is spent. Upstream
still refuses a reset that would clear nothing (`nothing_to_reset`) without
using the credit, and the row says so. What still applies is what keeps the
spend safe: one attempt at a time across the fleet, automatic or manual; a fresh
read of the credit list before spending; and the same hold on automatic
redemptions afterwards that an automatic one arms. After a reset the account's
quota is read again, so its bars and count update on the next refresh.

The answer is a `200` when a credit was spent, a `409` with the reason when
none was, and a `502` marked `uncertain` when the request went out but no answer
came back. In that case the credit may have been spent: **Refresh quota** shows
what happened. The page says the same when the answer itself is lost on the way
to the browser, or when a [linked instance](usage.md#linked-instances)
the reset was sent to drops the connection before answering. While a reset you asked for is running, an automatic one is
turned away at once rather than made to wait for it. A page holding a `proxy.clientKeys` key has no button, and the
route refuses that key with a `403`.

#### Spending one from the TUI

To read fresh credit details and spend a chosen credit by hand, select the
account in the local TUI and press **r**. The panel shows each credit's label,
expiry and availability before confirmation. A manual spend does not need the
auto-redeem switch. A weekly window that is not exhausted and a recent fleet
hold are warnings, not blocks. Disabled or non-OAuth accounts, unavailable or
expired credits, and credits the plan cannot use are blocked. Attach mode does
not offer this action.

#### Spending one automatically

**Automatic** spending is opt-in, and the switch is fleet-wide: set
[`autoRedeemResets`](configuration.md) to `true`, or toggle it from the TUI
settings screen (**g** → **Auto-redeem**). It is `false` by default, and stays
that way until you say otherwise: a redemption cannot be undone and the credits
are scarce, so a fleet nobody has armed holds its credits for manual use however
dry it runs. The switch is fleet-scoped because the policy below is — "only when
the whole pool is dry" is a statement about the fleet, not about one account —
and it applies live, so it can be armed or killed without a restart.

One account can be exempted with `accounts[].autoRedeemReset: false`, and that
is **all** that key can do. A per-account `true` arms nothing on its own: with
`autoRedeemResets` off, no account spends anything **automatically**. The opt-out
does not prevent a manual spend.

A redemption is considered at the moment a spent weekly window turns a request
away with nothing chosen to serve it: every Codex account the request is
eligible for is out of quota, so selection refuses it before picking one and
nothing is ever sent upstream. On a pool of two this is what almost every
request gets. Only the accounts a reset would actually return to service are
considered — an account you disabled or capped stays out whatever its windows
say — and when several qualify, the one whose credit expires soonest is asked
first (under [`autoRedeemMaxShare`](#the-spending-strategy), the most exhausted
is).

While it is on, a credit is spent only when **all** of this holds:

1. The account's **weekly** window is exhausted. A spent 5-hour window never
   triggers it — that one comes back on its own within hours, while the weekly
   one is what walls an account off for days, and a full reset is too scarce to
   burn on the short window.
2. The account holds a credit that is `available` **and** supported by its plan.
3. Either every other Codex account is unavailable too — so the credit actually
   unblocks work rather than topping up an account rotation would have stepped
   past — or the credit expires within three days.

At most one credit is spent, per dry pool rather than per account. Refusals
arriving together join a single attempt rather than each starting one, and an
attempt that has spent a credit — or that failed in a way that cannot rule out
having spent one — holds **every** account off for hours afterwards, not just
the one it touched. That hold is deliberately not left to the account a
redemption returned to service making condition 3 answer "no" for the others:
that depends on a quota re-read, and a re-read can fail.

The request is then re-selected and served on the account whose windows were
just reset. The whole decision — token refresh, credit read and redemption — is
held to a 10-second budget, because the waiting client's patience for the
response head is finite and the retry needs the rest of it. Every attempt and outcome is
logged.

### The spending strategy

A Codex reset does one more thing than it says: besides clearing the spent
weekly window it **restarts the 7-day timer from the moment of redemption**
(verified on a live account; an Anthropic reset leaves the timer where it was).
That has two consequences the switch above knows nothing about.

- A credit buys the days left to the natural reset, not a week. An account
  whose reset was T days away gets T days of fresh window and then the reset it
  would have had anyway: the credit was worth **T/7 of a week**. Spent the day
  before the natural reset, it bought almost nothing.
- Redeeming several accounts at once moves all their timers to the same
  moment. A pool whose resets were spread across the week — what keeps one
  account available while another is out — collapses into a **sawtooth**: a
  full pool, then a dry fleet, together, every seven days.

Three keys shape what the switch spends, all off unless set, so a fleet that
never sets them behaves exactly as before. They narrow the automatic policy and
never widen it: every condition above still has to hold. A key set to a value
it cannot read, such as `50` for a half share or `"3d"` for three days, is off
as well, and the server names it in the log at start and at each reload.

- [`autoRedeemMinDaysToReset`](configuration.md) — never auto-redeem an
  account whose natural reset is closer than this many days. The account is
  skipped with a line in the log saying what the credit would have bought. An
  account whose reset time is not known cannot be shown to clear the floor and
  is skipped too. The floor also holds for a credit that is about to expire.
- [`autoRedeemMaxShare`](configuration.md) — of the armed accounts whose
  natural resets fall on the same UTC calendar day (a **cohort**), redeem at
  most this share (rounded up), most-exhausted first, so the rest keep their
  phase. A disabled or cordoned account, or one waiting for a sign-in, is
  never offered a reset, so it does not count towards its cohort's size unless
  it was redeemed this week; a capped one does. The cohort is sized as it was
  before any of it was redeemed this week;
  otherwise each redemption would shrink it and let the next one through. A
  cohort is a calendar day, not a 24-hour span: two resets an hour apart on
  either side of 00:00 UTC are in different cohorts. An account whose reset
  time is not known is in no cohort, and this cap does not hold it.
- [`autoRedeemMaxPerDay`](configuration.md) — at most this many automatic
  redemptions per rolling 24 hours, across all Codex accounts. The six-hour
  hold after each redemption this cap counts already keeps those to 4 in any
  24 hours, so a value of 4 or more never stops one. A consume whose answer
  was lost arms only a 30-minute hold and is not counted until a retry reads
  its answer, so it does not use up any of this cap.

A credit you spend by hand from the resets panel is not stopped by any of the
three. It is still recorded: it counts towards its cohort's share, because it
moved that account's timer like any other redemption, and it does not count
towards `autoRedeemMaxPerDay`, which limits only what is spent automatically.

The record of past redemptions covers one week and is kept in memory. A restart
forgets it: the per-day count starts again at zero and a cohort is sized on the
accounts it has at that moment. The three keys are read at each refusal, so a
change applies on the next reload without a restart.

All three concern Codex accounts only. A
[Claude banked reset](#claude-banked-usage-limit-resets) leaves the weekly
timer where it was, so none of them is applied to it.

Each account the floor or the share cap passes over is logged with its
reason. The per-day cap stops the whole fleet at once, so it is logged against
the first account it stops. A reason is logged when it first applies to an
account, and again at most every ten minutes while it stands:
`[TeamClaude] Codex rate-limit reset on "<name>" skipped — <reason>`.
The caps are asked before any account's credit rows are read, since a read
costs a token refresh and a request, so a line for a cap can name an account
that turns out to hold no credit. The share cap is asked again after the
reads: a refresh token upstream rejects during them leaves its account
waiting for a sign-in, and so out of the cohort the other accounts are
counted in.

While `autoRedeemResets` is on, `teamclaude status` prints a `Redeem` line
under each Codex account — `armed` or `exempt — <reason>`, and what a credit
spent now is worth (`credit worth 0.43 of a week (3.0d to reset)`). The JSON
carries the same under `accounts[].autoRedeem`
(`{ armed, exemptReason, creditValueWeeks, daysToReset }`, the credit's worth
in weeks to the hundredth below and the days to the natural reset to the tenth
below, as the floor's reason gives them; `null` on a non-Codex row, and on
every row while the switch is off) and the fleet's
`redeemPolicy`
(`{ minDaysToReset, maxShare, maxPerDay, redeemedLast24h }`, where
`redeemedLast24h` counts automatic redemptions). `armed` does not wait for the
account to run out: an armed account whose weekly window is still healthy is
armed and simply not exhausted. It does move with the clock, as the floor and
the caps do: under a 2-day minimum an account reads `armed` 3.5 days before its
reset and `exempt` the day before it.

## Grok accounts (experimental)

An xAI subscription (SuperGrok, or Grok through an X subscription) can be pooled
for [Grok Build](https://github.com/xai-org/grok-build), xAI's coding CLI (`grok`).

```bash
teamclaude login --grok      # device sign-in, repeat per account
```

This is the device sign-in `grok login --device-auth` uses. TeamClaude prints a
page on `accounts.x.ai` and a code. Open the page on any device, check it shows
the same code, and approve it; the sign-in then finishes by itself. Nothing is
pasted back, so it works the same over SSH. A browser is opened here unless
the session looks remote or you pass `--no-browser`. `--name` labels the
account (it defaults to the email on the login). Signing in again as an xAI
user TeamClaude already has refreshes that account instead of adding it twice.

Grok in the dashboard's **Sign in** window and the TUI's login panel run the
same sign-in and show the code beside the link.

To pool the login Grok Build already has, point an account at its credentials
file instead. It defaults to `~/.grok/auth.json`:

```json
{ "name": "me@example.com", "type": "oauth", "provider": "grok" }
```

`importFrom` names another copy of that file. xAI rotates the refresh token on
every renewal, so a login pooled from Grok Build's file and renewed by
TeamClaude signs Grok Build out of it, and the other way round, exactly as with
an imported Codex login. Give the pool its own logins with `teamclaude login
--grok` when you also use Grok Build directly.

Then point Grok Build at TeamClaude:

```bash
GROK_CLI_CHAT_PROXY_BASE_URL=http://127.0.0.1:3456/grok/v1 grok
```

`teamclaude connect grok` sets that variable for good: in your Windows user
environment, or in your shell's rc file elsewhere. Grok Build then reaches the
pool from any terminal opened afterwards (see [Connecting your tools in one
step](usage.md#connecting-your-tools-in-one-step)).

Grok Build still has to be signed in itself (`grok login`), but its token is
replaced on every request by the pooled account's.

### How it shares the port

Grok Build's own paths are `/v1/models`, `/v1/responses` and so on, which are
Anthropic's paths on this listener. So Grok is reached under a `/grok` prefix:
everything below `/grok/` draws on the Grok accounts, and the prefix is removed
before the request goes to `https://cli-chat-proxy.grok.com`. A Grok account is
never offered a Claude or Codex request, and the other way round. API-key
accounts and third-party backends never serve Grok either, even when pinned
with `TC_ACCT`: Grok Build speaks xAI's own protocol, which only xAI's proxy
answers.

In [MITM mode](proxy-modes.md#mitm-proxy-mode-default), `cli-chat-proxy.grok.com`
is intercepted once the pool has a Grok account, and every request to that host
is pooled. Whether Grok Build honours `HTTPS_PROXY` and the proxy's CA has not
been checked, so the base URL above is the supported route.

### What differs from a Claude account

- The credential is injected as `Authorization: Bearer` with
  `x-xai-token-auth: xai-grok-cli`. Grok Build also sends who is signed in
  (`x-userid`, `x-grok-user-id`, `x-email`); those are replaced with the
  serving account's, and dropped when it has none, so a request moved to
  another account never carries the first one's identity.
- Tokens refresh against `auth.x.ai` with Grok Build's own client id.
- A Grok Build run is tracked by the `x-grok-session-id` header it sends, so
  [session-aware routing](routing.md#session-aware-routing) and the session
  readout work as they do for Claude Code. Grok Build sends the header empty
  until its run has an id, and those first requests count as no session.
- The body is forwarded untouched, as for Codex.

### Quota

A Grok plan has one shared allowance per period, weekly or monthly, and no
5-hour window. Grok's responses carry no usage headers, so the allowance is
known only from the [quota probe](quota.md#quota-probe), which reads the same
billing endpoint Grok Build's usage view does. The reading fills the weekly
bar (named **Monthly** for a monthly plan; the dashboard's pooled Grok column
is called **Plan allowance** when weekly and monthly plans are pooled together), so
the switch threshold rotates a Grok account before its plan runs out. With the probe off, as it is by default,
a Grok account's usage is unknown until a request is refused. Its row on the
dashboard's Quota page says so, and its **Refresh quota** button reads the
allowance once, which spends nothing.

Grok accounts appear everywhere Claude and Codex accounts do: their own tab,
section on the Quota page, `teamclaude status`, the TUI, and
the Insights page, where Grok tokens are a provider of their own and are
priced at xAI's list prices (see [Estimated API cost](usage.md#estimated-api-cost)).
A monthly plan's outside-spend and forecast lines say "month" rather than
"week".

A 429 whose body says the plan is spent (`You ran out of credits`, `Plan limit
reached`) holds that account and moves the request to the next Grok account,
as a spent Codex window does. Any other 429 is treated as a rate limit: the
account pauses and the request takes one hop to an idle sibling. These
messages come from Grok Build's own error handling; TeamClaude has not seen
one from a live account yet.

## Claude banked usage-limit resets

Claude sometimes grants an account a **banked usage-limit reset**, shown under
**Resets** on the claude.ai usage page (for example "Full reset — Expires
Oct 23"). Spending one clears the windows named by that grant ahead of their
own reset, whenever you choose.

The [quota probe](quota.md#quota-probe) reads the count from the same
zero-spend `/api/oauth/usage` call it already makes. It asks with
`?cedar_ember=1` and a Claude Code `User-Agent`, because the endpoint only
includes the reset block for a recent Claude Code client. The count shows up on
the same surfaces as the
[Codex reset credits](#free-rate-limit-reset-credits): `RC1` on the TUI row, a
`Reset` line in `teamclaude status` with when the reset lapses
(`expires 18d 23h`), and a badge with the date on the account's dashboard row. A reset
past its expiry date is dropped from every surface, as is a reading more than
7 days old.

Since the Fable 5.2 launch (2026-11-09) there is a second kind: a **Fable
reset** (its grant `clears` only `seven_day_overage_included`, the Fable
weekly). Fable may use up to half of the shared weekly, and a Fable reset gives
back only what Fable used: on an account at 80% Opus and 20% Fable it clears
the Fable weekly and leaves the shared weekly at 80%. It is worth the most on an
account whose Fable weekly is spent. The usage payload's `weekly_scoped_shares`
says how much of the weekly Fable has used. The surfaces count the two kinds
apart: `FR3` on the TUI row (`RC1 FR2` for an account holding both), and
"Fable resets" on the `Reset` line and the dashboard badge. The two kinds lapse
on their own dates (the October resets in December, the Fable ones in March),
so an account holding both shows each date beside its kind, and one kind past
its date drops out while the other stays.

A bucket the account cannot serve from right now is marked on its own bar:
`⊘Wk` in place of `Wk`, `⊘F` in place of `F7`, `⊘S` in place of `S7`, and
`⊘Mo` in place of a third-party backend's `Mon`. Only a bucket whose bar the
row does not draw (a terminal too narrow for the family bars) falls back to the
trailing tag, `⊘ Fable`.

The probe is off by default, so the count is only as fresh as the last probe:
`p` in the TUI, or `curl -X POST localhost:3456/teamclaude/probe`, refreshes
it once (the dashboard's **Refresh quota** button does the same for one account).

### Reading and spending a reset by hand

Press **r** from the local TUI's main screen, choose an OAuth Claude or Codex
account, and press **Enter** to show its reset details. The picker starts
on the first account with a banked reset. The panel lists only grants you
still hold: weekly, Fable and session resets, or Codex reset credits. Spent
grants are not shown. Each row shows the kind in bold, the number left, the
limits it clears, its expiry and whether it is next. A held but blocked grant
stays listed, dimmed, with its reason on the same line. With no held grants,
the panel says `no banked resets`.

The selected grant's upstream label is dimmed below its row, with its warnings
in yellow. Other rows show no label or warnings. Expiry is a local date more
than a day away, with the year only if it is not the current year; within a
day it is a countdown. The header shows the limit state and local weekly
reset time. Cooldown and fleet-hold times are local too, with the day when it
is not today.

Use **↑**/**↓** or **j**/**k** to choose any held grant, not only the one
upstream names as next. **Enter** asks for confirmation; **y** or **Y** spends
one reset. Any other key cancels that confirmation. Blocked grants cannot
reach confirmation.

Opening the panel uses a reading no more than five minutes old, with no
request. Claude readings also come from the quota probe's existing usage
request; Codex detail rows come from reset-detail reads. The header shows the
reading's age (`as of 1m ago`). Reset grant ids and detail rows stay in memory
only and are never saved to config or quota files.

Within the panel, **r** reads again only after two minutes since the last
reading; otherwise it shows `read 40s ago — wait 80s` without a request. A 429
starts that two-minute wait again. An upstream `Retry-After` can extend it.
If a read fails, the last grants stay visible, marked `stale`, with their
original age and the error. An upstream retry delay shows as `retry in 90s`.
Without an earlier reading, only the error is shown. **Esc** or **q** closes it.
Closing while a spend is in progress does not cancel that spend. The result
is logged, and the panel updates if it is still open. A successful Claude
claim already re-reads quota once, so the panel uses that cached reading
without another request. If that read fails, the panel keeps the stale details
and shows the claim's own result, number left and cleared limits as a success,
not a failed claim. **r** still obeys the two-minute read floor. An uncertain
Claude claim still re-reads details to learn whether it was spent. Codex also
keeps its separate detail refresh. Attach mode does not offer this action.

Manual spending is your decision. It ignores `autoRedeemResets`, the account's
`autoRedeemReset: false` opt-out, and the fleet hold. The panel warns when no
weekly limit is exhausted, when the grant does not clear an exhausted limit,
when upstream reports a cooldown, or when a reset recently landed or may have
landed. If the grant requires a limit and the account is not at one, it warns
that upstream may still accept the claim, in which case the reset is spent. A disabled or
non-OAuth account, missing organization id, ineligible status, or an empty,
paused, unusable or expired grant is a hard block.

The token and details are refreshed again before the claim. Claude status-only
reads use `?cedar_ember=1&skip_spend=1`, as Claude Code does. These reads update
quota but never replace stored spend or extra-usage readings with missing or
partial fields; the quota probe still reads the full payload.

If the fresh Claude read fails, including HTTP 429, a manual claim can use the
same account's in-memory reading up to 15 minutes old, but only if it still
holds the chosen grant and that grant has no hard block. The fallback is
logged with the read error and the reading's age. Upstream validates the claim
and spends nothing on a refusal. A successful fresh read that says the grant
is gone or blocked always stops the claim. Without a usable recent reading,
the action declines and names the retry wait, using `Retry-After` when known.
Codex manual claims and automatic Claude claims still require a successful
fresh read.

Manual and automatic claims cannot run together for the same provider, and
only one manual claim can run at a time. Manual claims share the automatic path's
request-id replay and set its fleet hold after success or an unread verdict.
A failed claim may have spent the reset; the next attempt on that grant reuses
the same request id. A refusal with a verdict spends nothing.

### Reading and spending a reset over the control API

A headless server has no panel, so the same reads and claims are routes on the
control plane. They take the proxy key (or the loopback exemption), never a
client key, and a POST from a web page on another origin is refused like every
other control mutation.

- `GET /teamclaude/resets` lists every OAuth Claude and Codex account with its
  last in-memory reading in the panel's shape (`details`, `null` before the
  first read) and `readableAt`, the time a fresh read is allowed again (`null`
  when it is now). It sends no request upstream, so a page may poll it.
- `POST /teamclaude/resets/read` with `{"account": "<name>"}` is the panel's
  **r**: one fresh read, under the same two-minute floor and `Retry-After`.
  Inside the floor it answers from the cache with `"read": false`.
- `POST /teamclaude/resets/redeem` with `{"account": "<name>", "grantId": "<id>"}`
  spends that grant exactly as **y** in the panel does: fresh token and read
  first, one manual claim at a time, the same hard blocks. The warnings are
  in `details` for the caller to show before it asks; the route does not ask.
  A spend answers `200` with `resetsLeft` and `cleared`, a refusal `409` with
  the reason, and a claim with no verdict `502` with `"uncertain": true` (it
  may have been spent; read again to learn). Every outcome is logged.
  For an hour after a claim that landed or may have landed (the hold the
  panel shows as a warning), the route refuses another with `409`, so a
  request retried after a lost answer does not spend twice; `"force": true`
  in the body spends anyway.

With no `proxy.apiKey` set, the three routes answer only requests from this
machine that name it in `Host`, as the MCP endpoint does.

The account is named as for `teamclaude switch`. Grant ids come from the list
and stay in memory only, like the panel's.

The browser dashboard's **spend reset** button on an account card drives these
routes: a read, a confirmation, then the spend. See
[Status dashboard (browser)](usage.md#status-dashboard-browser).

### Spending a Claude reset automatically

With [`autoRedeemResets`](configuration.md) on — the same switch, and the same
**g** → **Auto-redeem** toggle, as the Codex credits — a request that no Claude
account can serve because their windows are spent may spend **one** banked
reset, at the same moment the Codex redeemer would: selection refuses the
request before choosing anyone, the redeemer spends a reset, and the request is
selected again against the account it cleared.

- It spends on the account that would otherwise wait longest for its own
  windows to reset, since that is where a reset buys the most. Only the
  windows that bar the refused request's model count (the 5-hour window, the
  all-models weekly and that model's family weekly), each at the threshold
  rotation holds that model to.
- It fires when the pool is dry and the account is in one of two states:
  upstream itself reports it **at** a limit, or the proxy is holding it out of
  rotation because a **weekly** reading is at or past the
  [`switchThreshold`](configuration.md) that applies to it (the fleet's, a
  per-bucket one, or the account's own). The second state matters on a busy
  fleet: rotation stops using an account at its threshold, so every account
  parks a little short of upstream's limit and upstream never reports a wall.
  The account's quota is re-read first, and the threshold is judged on that
  reading. If that reading shows the account can serve the refused request
  after all (the one the proxy held had gone stale), nothing is spent: the
  pool was not dry, and the request is selected again.
- **What the second state gives up:** the reset is spent while the account
  still has the last part of its week below upstream's limit — 2% at the
  default threshold of `0.98`, more with a lower one. That remainder goes with
  the reset. Rotation was not going to use it either while the threshold stood.
- Either way a **weekly** limit (the all-models week or a model family's) has
  to be what bars the account — a 5-hour wall lifts on its own and is never
  worth a grant, so an account parked only by its 5-hour window is passed over
  — and the grant has to clear every limit the account is at, since a reset
  that would leave it blocked buys the request nothing. For a parked account
  those limits are the ones behind the readings that parked it for the
  refused request's model: the all-models weekly (`seven_day`), the Fable
  weekly (`seven_day_overage_included`), and the 5-hour window too if that is
  over its threshold as well. They count beside upstream's own limits even when
  upstream reports a weekly one: an account at its Fable limit that the proxy
  also holds out on the all-models weekly needs a reset that clears both, not
  the Fable reset alone. An account parked on a reading with no known
  upstream limit name (the Sonnet weekly, a learned scoped bucket) is passed
  over, as is one out for any other reason (disabled, cordoned, capped by
  `maxUsage` or `maxSpend`, in error). A rate-limit hold, which the proxy sets
  on the 429 that usually brings word of upstream's 5-hour wall, does not hide
  the weekly reading behind it: the reset lifts the hold as well. While
  upstream reports a reset cooldown, nothing is claimed.
- An account that holds a usable reset and is passed over is named in the
  log with the reason (`Account "x": banked reset not redeemed: …`), once per
  account per cooldown (30 minutes) rather than once per refused request. A
  reason that depends on the refused request's model (whether a weekly reading
  parks the account for it) holds only for requests judged on the same
  readings: those whose model the same weekly bucket governs (the Fable
  weekly, the Sonnet weekly, or the all-models one, unless a route names
  another), and, where some account has learned a scoped weekly bucket for
  the model's family, those of that family. Passing an account over for an
  Opus request does not pass it over for a Fable one.
- Among usable, unpaused, unexpired grants that clear every exhausted limit,
  it spends the cheapest kind: **Fable**, then **session**, then **weekly**.
  Within the same kind it spends the soonest-expiring grant (no expiry comes
  last), then prefers upstream's `next_grant_id` if the expiry also ties. A
  Fable-only wall therefore spends a Fable reset rather than a weekly reset,
  even when upstream names the weekly reset as next. No grant is spent when
  none clears the whole wall. Manual selection still chooses any usable grant.
- `accounts[].autoRedeemReset: false` exempts an account, as it does for Codex;
  so does being disabled, having no organization id, or last reading zero held
  resets. An account the refused request's model route does not allow is never
  offered.

After a reset the Claude pool holds off for an hour, so one dry pool costs one
reset. A claim whose answer never arrived may still have spent the grant: its
request id is kept and replayed by the next attempt — upstream then answers
`already_used` instead of spending a second grant — and nothing else is spent
for 30 minutes. Both holds are saved with the account's quota state, so a
restart does not lift them. `cooldown`, `not_limited`, `ineligible` and `unavailable` spend
nothing.

The claim is `POST /api/organizations/<org>/reset_rate_limits` with
`{ program: "cedar_ember", grant_id, request_id }`, as Claude Code sends it.
It is not a documented API, so it is worth watching the activity log the first
time it fires. A fleet that already turned `autoRedeemResets` on for Codex
credits now spends Claude resets too; exempt an account with
`autoRedeemReset: false` if that is not wanted. With the switch off — the default — a Claude reset is still
yours to spend with **r** in the local TUI, on the claude.ai usage page, or with
`/limit-reset`.

### A last resort after the resets

A third-party backend with budget can always serve, so a pool that contains one
never runs dry, and the redeemer above never runs: its `priority` decides only
the order among accounts that can serve, and the backend serves before any
banked reset is spent. Mark such an account `"afterResets": true` to keep it
for after the resets:

```json
{
  "name": "bedrock",
  "type": "apikey",
  "apiKey": "...",
  "upstream": "https://bedrock-runtime.us-east-1.amazonaws.com/anthropic",
  "priority": 100,
  "afterResets": true
}
```

Automatic selection leaves the account out while any other account can serve
the request. When none can, the redeemer runs first, as above. The reserve
serves the request only if that does not bring an account back into service:
no reset is held, `autoRedeemResets` is off, the policy declines, the pool is
holding off after a reset, or a reset landed and still left no account
selectable. Once a reset lands and an account can serve, traffic goes back to
it and the reserve sits idle again. Before a [hold](quota.md#hold-on-exhaustion) or an inline
wait the reserve is offered first, so a request is not held while it can
serve.

A pinned request (`TC_ACCT`, `/tc-acct/<name>/`) reaches the account directly.
The flag works on any account, not only a backend, and with several marked
accounts they compete among themselves by the usual rules. `teamclaude status`
shows `after resets` next to the account. Applied live on reload.

## Third-party backend accounts

Any Anthropic-compatible API can be added as an account alongside your Claude accounts. Give it a higher `priority` value (lower = preferred, so use e.g. `100`) and it will be used as a fallback when all Claude accounts are exhausted.

```json
{
  "name": "deepseek",
  "type": "oauth",
  "accessToken": "sk-your-deepseek-api-key",
  "upstream": "https://api.deepseek.com/anthropic",
  "priority": 100,
  "modelMap": {
    "claude-haiku-4-5-20251001": "deepseek-v4-flash",
    "claude-sonnet-4-6": "deepseek-v4-pro[1m]"
  }
}
```

- **`upstream`** — base URL of the target API. Requests are sent to `upstream + /v1/messages` (etc.) for this account only. One class of request is answered by the proxy instead of being forwarded — see [message threads](#message-threads) below.
- **`modelMap`** — when a Claude model name arrives in the request body, it is rewritten to the mapped name before forwarding.
- **`messageThreads`** — set to `true` when the backend keeps Anthropic message-thread state (a relay that reaches Anthropic does). Off by default for a third-party backend — see below.

Where the provider publishes one, its own balance or quota is shown in `teamclaude status` — see [third-party backend quota](quota.md#third-party-backend-quota).

A [NanoGPT](https://docs.nano-gpt.com/integrations/claude-code) account is the same shape. Its Anthropic-compatible endpoint is `/api/v1/messages`, so the `upstream` is `https://api.nano-gpt.com/api` — Claude Code's SDK appends `/v1/messages` itself, and the `/api/v1` base in NanoGPT's integration page would double it. Claude model names are accepted as they are, so no `modelMap` is needed for Claude; a non-Claude model is named `provider/model`, for example `z-ai/glm-5.3`:

```json
{
  "name": "nano-gpt",
  "type": "oauth",
  "accessToken": "your-nanogpt-api-key",
  "upstream": "https://api.nano-gpt.com/api",
  "priority": 100
}
```

`priority: 100` makes it a fallback for **every** model once the Claude accounts are spent — Claude names included, which NanoGPT passes through to Anthropic and bills by its own rules. A [route](routing.md#model-routes) is what sends a session to it on purpose, but a route only restricts who serves the models it matches; it does not keep the account out of ordinary rotation for the rest, so leave the priority high whichever you choose:

```json
{ "name": "nano", "match": ["z-ai/*", "moonshotai/*", "deepseek/*"], "accounts": ["nano-gpt"] }
```

Which models a NanoGPT subscription covers, and which are billed from the balance on top, is set by NanoGPT and not published per model; its `Plan` line in `teamclaude status` (see [third-party backend quota](quota.md#third-party-backend-quota)) shows when a request has started to bill the balance.

A [Z.ai GLM Coding Plan](https://docs.z.ai/devpack/tool/claude) is the same shape. Its endpoint serves only its own model names, so map the Claude names your sessions send onto them, and it takes the key as a bearer exactly as Claude Code's `ANTHROPIC_AUTH_TOKEN` would send it:

```json
{
  "name": "z.ai",
  "type": "oauth",
  "accessToken": "your-z.ai-api-key",
  "upstream": "https://api.z.ai/api/anthropic",
  "priority": 100,
  "modelMap": {
    "claude-haiku-4-5-20251001": "glm-5.3-flash",
    "claude-sonnet-5": "glm-5.3",
    "claude-opus-5": "glm-5.3",
    "claude-fable-5-1": "glm-5.3"
  }
}
```

Its 5-hour and weekly windows show up in `teamclaude status` (see [third-party backend quota](quota.md#third-party-backend-quota)). `priority: 100` makes it a fallback once the Claude accounts are spent — and then the `modelMap` above rewrites the Claude names onto GLM. A [route](routing.md#model-routes) matching `glm-*` sends a session to it on purpose, but a route only restricts who serves the models it matches; it does not keep the account out of ordinary rotation for the rest, so keep the priority high either way.

[Amazon Bedrock](https://docs.aws.amazon.com/bedrock/)'s Anthropic route takes a Bedrock API key in `x-api-key`, so it is an `apikey` account with its regional `upstream` and the Bedrock model IDs in `modelMap`. Two things Claude Code sends must be stripped, or it fails on the first request: Bedrock checks `metadata.user_id` against a pattern Claude Code's value does not match, and it does not support the advisor tool (`400 tool type 'advisor_20260301' is not supported`). `tools.advisor` drops the tool along with its history and beta token, and selection then treats the account as one that cannot run the advisor (see [`stripRequestFields`](configuration.md#fields)). Bedrock also refuses `anthropic-beta` tokens it does not know (`400 Unexpected value(s)`): the `oauth-…` token of a signed-in Claude Code is dropped on every API-key account without an entry, and `beta.advanced-tool-use` drops the other one Claude Code sends that Bedrock was seen to refuse:

```json
{
  "name": "bedrock",
  "type": "apikey",
  "apiKey": "your-bedrock-api-key",
  "upstream": "https://bedrock-runtime.us-west-2.amazonaws.com/anthropic",
  "priority": 100,
  "stripRequestFields": ["metadata", "tools.advisor", "beta.advanced-tool-use"],
  "modelMap": {
    "claude-opus-5-5": "global.anthropic.claude-opus-5-5",
    "claude-haiku-5-5": "global.anthropic.claude-haiku-5-5"
  }
}
```

Reserve the backend for sessions that explicitly ask for its models with a [route](routing.md#model-routes):

```json
{ "name": "deepseek", "match": ["deepseek-*"], "accounts": ["deepseek"] }
```

Then pick the model at launch, or with `/model` inside a session:

```bash
# This session routes to DeepSeek; all other sessions still use Claude accounts.
claude --model 'deepseek-v4-pro[1m]'
```

Model names with brackets (e.g. `deepseek-v4-pro[1m]`) must be quoted in the shell.

### Message threads

Claude Code keeps the conversation on the server once a thread exists: the first `/v1/messages` body carries `thread: {"type": "create"}` with the whole messages array, and every later one carries `thread: {"type": "continue"}` with only the new delta. A backend that keeps no thread state ignores the unknown field and answers the delta on its own, so from the second turn onward the model no longer sees the conversation — and nothing anywhere reports an error.

When a thread cannot be continued Anthropic answers `400`, and Claude Code resends the whole conversation rather than giving up (observed on 2.1.269). So the proxy answers a `continue` bound for an account with a per-account `upstream` with that same `400` rather than forwarding it. The body carries `details.error_code: "thread_unsupported_request"`, which the client reads as "this model keeps no thread state": it resends the turn in full and then drops the `thread` field entirely for the rest of the session, so the refusals are counted per agent and model rather than per turn, and cost no tokens. A session running subagents pays one refusal for the main agent and one for each subagent on that model. `count_tokens` is never refused: there is no conversation to resend for a token count.

The flag the client sets is keyed on the model, not on the account serving it. If the same model name is served both by a third-party backend and by Anthropic accounts, a refusal turns threads off for that model everywhere until the session ends — the conversation still works, it just travels in full each turn.

An `upstream` whose host is Anthropic's own is left alone without any flag — a region pin or a mirror reaches the real thread store, so there is nothing to repair. The host is what decides it: a third-party API serving the Anthropic shape does that under its own host.

The effective upstream is what counts. A fleet pointed at a third-party host through the global `upstream` is covered the same way: every account without an `upstream` of its own is refused continues there. (Before 1.1.22 only a per-account `upstream` armed this; a fleet on a third-party global upstream now gets the repair without a setting.)

On Anthropic accounts session-aware routing sends a continue to the account holding its thread (see [Session-aware routing](routing.md#session-aware-routing)).

A relay that forwards to Anthropic does keep thread state, and for it the refusal is pure overhead — the client would re-send a full history each turn for nothing. Declare it with `"messageThreads": true` on the account, or at the top level of the config for the global `upstream`, and continues are forwarded untouched.

Untouched includes the proxy's tool-pair repair, which strips a `tool_use` or `tool_result` left without its counterpart so a compacted or interrupted conversation is not rejected. It reads a body as the whole conversation, and a delta is not one: after a tool call it opens with the `tool_result`, whose `tool_use` is in the thread. Through 1.1.24 the repair stripped that `tool_result`, Anthropic answered `400` (`messages.0: use the top-level 'system' parameter for the initial system prompt`), and every continue that followed a tool call was resent in full. A continue is now left to the upstream that holds its thread; a create, and a body with no thread, are repaired as before.

### `accounts[].models` is deprecated

The older per-account `models` list still works, but use a [route](routing.md#model-routes) instead. Routes are more flexible (glob matching, multiple accounts, bucket override) and less surprising: a `models` list changes eligibility across the *whole fleet* — once any account claims a model, every account that doesn't claim it is skipped for that model. The server prints a deprecation notice at startup naming the route to replace it with, and the field may be removed in a future version.
