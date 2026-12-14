# Progress checkpoint: providers sign-in

Branch `providers-signin`. Updated as the work moves. The audit is in
[providers-signin-audit.md](providers-signin-audit.md).

## Baseline, before any change (commit `0b9459c`, Node 20.19.2, this machine)

- `npm test`: 5351 tests, 5347 pass, 3 fail, 1 skipped.
  - `test/mitm-drain.test.js` "a new request on an h2 session that has
    received GOAWAY cannot be made on it" fails alone as well
    (`ERR_HTTP2_GOAWAY_SESSION`).
  - `test/server-drain.test.js` "a client key, scoped or not, cannot drain or
    undrain" fails alone as well (`fetch failed`).
  - `test/stream-failure-failover.test.js` "a refusal every account shares is
    relayed after exactly one hop" failed in the full run and passed alone.
  - None of the three is touched by this work.
- `npm run lint`: clean.
- `npm run typecheck`: clean.
- `npm run typecheck:strict`: 1596 diagnostics, base 1596.

## Steps

- [x] Read the repo rules and the code the change touches
- [x] Audit written
- [x] Provider catalog (`src/provider-catalog.js`)
- [x] Key-based backend sign-in (`src/provider-signin.js`)
- [x] ACP agent registry, client, check and sign-in (`src/acp-command.js`,
      `src/acp-client.js`, `src/acp-agents.js`)
- [x] Control routes (`src/server.js`) and CLI (`src/providers-cli.js`,
      `src/index.js`)
- [x] Tests with fake servers and a fake ACP agent (9 test files, 142 tests)
- [x] `docs/providers.md`, configuration and example config
- [x] All four checks (results below)
- [x] Dashboard popup. Built after the dashboard overhaul (PR #89) merged
      and `master` was merged into this branch. See "The popup" below
- [x] README, `docs/accounts.md`, `docs/usage.md` and `docs/windows.md`
      name the one **Sign in** button
- [x] Review rounds. All three done, see below. The round 3 finding was
      fixed afterwards and that fix is unreviewed
- [x] Pull request #90. A draft, labelled `needs-human-review`. Not merged

## Real runs

On the development machine, with a throwaway config, `teamclaude acp check`
was run against the installed Grok CLI (`grok agent stdio`) and Cursor's
`agent acp`. Both answered and reported being signed in. No prompt was sent.
Nothing else was run against a real vendor or a real program.

## Review rounds

Reviewer: Codex `gpt-6-astra`, effort `high`. The change is large, so up to
three rounds.

### Round 1, on commit `c856eed`

Seven blocking findings. All seven are fixed, each with a test that fails
without the fix. The details are in the audit under "Changes after the first
review".

1. `teamclaude accounts` sent vendor keys to Anthropic's profile address.
   Fixed in `src/index.js`.
2. A wrapper that exits left the agent running. Fixed in `src/acp-client.js`.
3. Credentials among a command's arguments reached the log, which a client
   key can read. Fixed in `src/acp-command.js` and `src/acp-agents.js`.
4. An agent could print the value of a setting. Fixed in `src/acp-client.js`.
5. Answers piled up when an agent never read them. Fixed in
   `src/acp-client.js`.
6. A cancel during the temporary-folder step was missed. Fixed in
   `src/acp-client.js`.
7. A built-in vendor on this machine skipped the own-address check. Fixed in
   `src/provider-signin.js`.

### Checks after the round 1 fixes (Node 20.19.2, this machine)

- `npm test`: 5481 tests, 5478 pass, 2 fail, 1 skipped. The two failures are
  the `mitm-drain` and `server-drain` tests that fail on the baseline.
- `npm run lint`: clean.
- `npm run typecheck`: clean.
- `npm run typecheck:strict`: 1596 diagnostics, base 1596.

### Round 2, on commit `98fa69b`

The reviewer confirmed the round 1 fixes and found three more blocking
problems. All three are fixed, each with a test. None was disputed. The
details are in the audit under "Changes after the second review".

1. A key in the environment the agent inherits could come back in what the
   agent says. Fixed in `src/acp-client.js` (`inheritedSecrets`).
2. `teamclaude acp check` left its agent running after `SIGTERM` or a closed
   terminal. Fixed in `src/index.js`. `test/cli-acp-signals.test.js` runs the
   real command and sends both signals.
3. Sixteen built-in commands used `npx`, so a check could download packages.
   Each now names an installed program, and the install command is shown as
   text. Fixed in `src/provider-catalog.js`, `src/acp-command.js`
   (`fetchesPackage`), `src/acp-agents.js` and `src/providers-cli.js`.

### Checks after the round 2 fixes (Node 20.19.2, this machine)

- `npm test`, run twice: 5490 tests. Second run: 5487 pass, 2 fail,
  1 skipped. The two failures are the `mitm-drain` and `server-drain` tests
  that fail on the baseline. The first run had one more failure, in
  `test/server-429.test.js`, a file this branch does not change. That test
  passed in the second run and in three runs on its own.
- `npm run lint`: clean.
- `npm run typecheck`: clean.
- `npm run typecheck:strict`: 1596 diagnostics, base 1596.

### Round 3, on commit `132443f`

The reviewer judged all three round 2 fixes adequate and found one more
blocking problem. Three rounds is the limit in `AGENTS.md`, so the pull
request was opened as a draft with this finding open.

1. `src/acp-client.js` kept only the last 4000 characters of what an agent
   writes to its error output, and hid secrets after that cut. When the cut
   fell inside a key, the piece that was left no longer matched the key, so
   it was shown. The reviewer saw a made-up key lose its first character and
   the other 23 appear in the check result.

### After round 3

The owner said to fix the round 3 finding. No reviewer has looked at this
fix, so the pull request stays a draft labelled `needs-human-review`.

- Fixed in `src/acp-client.js` (`stderrTail`): when anything was cut, the
  first line of what is kept is replaced with `[earlier text left out]`.
  `test/acp-client.test.js` cuts a setting's value and an inherited value at
  three places each. Run against the old code, that test showed
  `lain demo value`.
- Found while writing the test, same kind of gap: a value of several lines
  was only known as one piece, and an agent prints it line by line. Each line
  is now hidden by itself (`agentTextCleaner`).

### Checks after the fix (Node 20.19.2, this machine)

- `npm test`: 5493 tests, 5490 pass, 2 fail, 1 skipped. The two failures are
  the `mitm-drain` and `server-drain` tests that fail on the baseline.
- `test/acp-client.test.js` on its own: 32 tests, 32 pass.
- `npm run lint`: clean.
- `npm run typecheck`: clean.
- `npm run typecheck:strict`: 1596 diagnostics, base 1596.

## The popup

Built after the dashboard overhaul (PR #89) merged. `master` (`1cd9667`) was
merged into this branch first. No reviewer has looked at the popup: the three
review rounds that `AGENTS.md` allows were used before it existed.

What was built, all in `src/dashboard.js`:

- The Accounts page has one **Sign in** button where it had three
  ("Sign in to Claude", "Sign in to Codex", "Sign in to Grok"), and a
  **Coding agents** button next to it.
- **Sign in** opens a native `<dialog>`. It shows seven tiles (Claude, Codex,
  Grok, OpenCode, Antigravity, Muse Code, Pi), a search box over the whole
  list of 38, and three more doors: add a backend by its address, add an
  agent by its command, see your coding agents.
- A provider with an API opens a form for a key. The key field is a password
  field, and the key is never drawn on the page again.
- A coding agent opens a page with its exact command, then a second
  "Add this agent?" step with the command and where the program was found.
  Nothing is added before that second step.
- The typed-command page says typed commands are turned off, and gives the
  one command (`teamclaude acp custom on`) that turns them on from the
  machine itself.

Fixed along the way:

- `src/peers.js` would have passed `acp/*` requests on to a linked instance.
  Starting a program on another machine from a browser is not something this
  change allows, so `acp` is now in the list that is never relayed.
  `test/peers.test.js` checks `acp/prepare`, `acp/confirm`, `acp/run` and
  `acp/remove`.
- Pi's install text (`npm install -g pi-acp@…`) was drawn as a hidden email.
  Commands now go through `commandDisplay`, which leaves a package name with
  a version alone and hides everything else that looks like a secret.
- A search result's label was drawn as `[redacted]`. Fixed the same way.
- On a wide screen the popup sat in the top-left corner. The page's
  `* { margin: 0 }` reset cancels the margin a dialog centres itself with.
  The popup now sets `margin:auto` itself, with a test.
- After the popup closed, the keyboard could start again from the top of the
  page. Every way of closing now puts focus back on the button that opened
  it, with a test.

Known limit, not changed: the "Found on this machine" line goes through the
same secret-hiding as all other page text. A folder whose name starts with
`tc-` or `sk-` looks like a key to it, so `/tmp/tc-x/bin/opencode` is drawn
as `/tmp/[redacted]`. Usual install folders (`/usr/local/bin`,
`~/.local/bin`, nvm, Homebrew, bun, Windows `AppData`) were tried and are
drawn in full. The command itself is always drawn in full.

### Browser check (fake data only)

Run in a real browser against a throwaway config on its own port, with two
demo API-key accounts and two fake agent programs built on
`test-helpers/fake-acp-agent.js`. No real account, key or email was used.

- 390px wide: the popup fills the screen. Escape closes it and focus goes
  back to **Sign in**.
- 1280px wide: the popup is centred.
- Search: "deep" lists DeepSeek only. Arrow Down selects it while the cursor
  stays in the box. Enter opens it.
- DeepSeek with a made-up key: the account appears on the Accounts page, and
  the page's HTML does not contain the key.
- OpenCode (fake program, signed in): added after the second step. **Check**
  reports "The agent started and opened a session: it is signed in."
- Gemini CLI (fake program, not signed in): **Check** reports "The agent
  started and says it needs a sign-in." and offers a sign-in button.
- "Add an agent by its command" shows the turned-off page.
- "Add a backend by its address" shows its form, with the key as a password
  field.

Not tried: any real provider or real agent program.

### Checks with the popup (Node 20.19.2, this machine)

- `npm test`: 5531 tests, 5530 pass, 0 fail, 1 skipped.
- `test/dashboard.test.js` on its own: 364 tests, 364 pass.
- `test/peers.test.js` on its own: 15 tests, 15 pass.
- `npm run lint`: clean.
- `npm run typecheck`: clean.
- `npm run typecheck:strict`: 1596 diagnostics, base `1cd9667` 1596.
