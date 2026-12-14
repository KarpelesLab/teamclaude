# Providers and coding agents

TeamClaude knows a list of providers and coding agents. This page says what
it can do with each one, how to add one, and which of them were really tried.
The reasoning behind the design is in
[providers-signin-audit.md](providers-signin-audit.md).

## Three kinds

A name on the list is one or more of these.

| Kind | What you do | What TeamClaude does |
|---|---|---|
| Subscription sign-in | Sign in with Claude, Codex or Grok | Pools the account and rotates it with the others. This is the sign-in TeamClaude already had |
| API key | Paste a key from the vendor | Saves it as an account, sends your requests to that vendor, and rotates it like any other account |
| Coding agent | Pick it from the list, or type its command | Remembers the command. On request it starts the program for a moment to see whether it answers and whether it is signed in. It can also start the agent's own sign-in |

A coding agent is a program on your machine that speaks the Agent Client
Protocol (ACP). TeamClaude is an HTTP proxy. It does not send your requests
through a coding agent, pool it, rotate it or read its quota. The agent keeps
its own login. TeamClaude never sees it.

An API key works only for a vendor that answers in Anthropic's Messages
format. TeamClaude passes requests through as they are and does not translate
between formats. That is why Groq and the Gemini API are not on the key list.

## The sign-in window

The dashboard's **Accounts** page has a **Sign in** button. It opens a window
with three parts:

- Seven tiles for the names asked for most: Claude, Codex, Grok, OpenCode,
  Antigravity, Muse Code and Pi.
- A search box over every provider and coding agent on the list. Type a few
  letters, move with the arrow keys, and press Enter. Each entry says what it
  offers: Sign in, API key, Coding agent, or Not available. Opening a name
  that is not available shows the reason.
- **Add a backend by its address**, **Add an agent by its command** and
  **See your coding agents**.

Picking a name shows what can be done with it. Claude, Codex and Grok have a
**Sign in** button that runs the sign-in described in
[Signing in from the dashboard](accounts.md#signing-in-from-the-dashboard). A
provider with an API has a key field. A coding agent has **Add this agent**.
Some names have more than one of these.

The **Coding agents** button beside **Sign in** opens the list of agents you
have added, with **Check**, **Sign in** and **Remove** for each.

The window works with the keyboard alone and closes with Escape. On a phone
it fills the screen. It never shows a key after you typed it. A command is
shown in full, except for anything in it that looks like a credential.

The window is not offered to a page that holds a client key.

## Adding an API key

From the terminal you can list what is possible:

```sh
teamclaude providers          # everything
teamclaude providers kimi     # narrowed by a word
```

The key itself is added from [the sign-in window](#the-sign-in-window), or
with a request to the running proxy from the same machine:

```sh
curl -X POST http://127.0.0.1:3456/teamclaude/providers/backend \
  -H 'content-type: application/json' \
  -d '{"provider":"deepseek","key":"<your key>"}'
```

What happens when a key is saved:

- TeamClaude checks the shape of the key (at most 512 printable characters,
  no spaces) and saves it. It does not call the vendor to test it. The first
  real request shows whether the key works.
- The account gets `priority: 100`, so it is used after your subscription
  accounts unless you change that.
- The key is written to the config file like every other credential. It is
  never sent back to the dashboard, and it is not written to the log.
- `"provider":"custom"` takes an `upstream` address of your own and an `auth`
  of `bearer` or `x-api-key`, for a vendor that is not on the list.
- An address that points back at the proxy is refused. That includes a
  vendor from the list whose address is on this machine (Ollama, LM Studio)
  when the proxy itself listens on that port.
- `teamclaude accounts` lists such an account as
  `deepseek (backend, api.deepseek.com)`. The key is sent to that vendor only.
  The command asks Anthropic for a profile only for a Claude subscription
  login, never for a vendor key or a Codex or Grok login.

One limit to know about: a key for a vendor that wants an `Authorization:
Bearer` header is stored the way a subscription token is stored. It counts
toward the limit of 20 Claude accounts. A key for a vendor that wants an
`x-api-key` header is counted on its own, by vendor address.

## Adding a coding agent

```sh
teamclaude acp add opencode        # from the built-in list
teamclaude acp list
teamclaude acp check opencode      # starts it, asks, stops it
teamclaude acp remove opencode
```

`check` starts the program, asks its name and sign-in methods, opens an empty
session in an empty temporary folder to see whether it is signed in, and
stops it. It sends no prompt, so it uses no quota.

TeamClaude starts a program that is already on your machine. It never
downloads one. No built-in command uses `npx` or any other tool that fetches a
package before running it, because pressing Check would then download code
nobody looked at.

When the program is missing, the check says so and starts nothing. For the
agents that come from npm, `teamclaude providers`, `teamclaude acp list` and
`teamclaude acp add` print the command that installs it, with a fixed
version, for example:

```sh
npm install -g @google/gemini-cli@0.73.0
```

You run that command yourself. TeamClaude only shows it.

In the dashboard, adding an agent takes two steps. The proxy first answers
with the exact command it would save, and the window shows it with
**Yes, add this agent** and **Cancel**. Only after you confirm is it saved.
Nothing is started until you press Check or Sign in. When the program is not
installed, the window says so and shows the install command for you to run
yourself.

### Any other ACP agent

Starting a program you typed is running code on your machine. Programs on
your machine can reach the proxy too, so a confirmation in the dashboard is
not enough to make this safe. It is therefore off until you turn it on from
the machine itself:

```sh
teamclaude acp custom on
teamclaude acp add --name "My agent" -- /usr/local/bin/my-agent --acp
teamclaude acp custom off     # turn it off again
```

There is no web request that turns this on. With it off, agents from the
built-in list still work, and a typed agent that is already registered will
not start.

A typed command may start with `npx`, `bunx`, `uvx`, `pnpm dlx` or a similar
tool. Such a command downloads a package each time the agent starts, and
TeamClaude cannot check what arrives. `teamclaude acp add` prints a warning
before it asks, and `teamclaude acp list` marks the agent. Installing the
program once and typing its name is the safer choice.

Rules for a typed command:

- It is a list of arguments and is started without a shell. Anything a shell
  would interpret (`|`, `&`, `;`, `$`, backticks, redirects) is refused.
- At most 32 arguments. The program is a name found on `PATH` or a full path.
- Settings (`--env NAME=value`) are passed to the agent. Their values are
  never shown again, in the dashboard, the log or an error. If the agent
  prints a setting's value (6 characters or longer), TeamClaude replaces it
  with `[hidden]` before showing what the agent said.
- A password, key or token goes in a setting, never in an argument. A command
  line is shown and logged, and every program on the machine can read it
  while the agent runs. TeamClaude refuses to register a command when an
  argument looks like a credential: an option such as `--api-key`, `--token`,
  `--password` or `--client-secret` with a value, a value that starts like a
  known key (`sk-`, `ghp_`, `Bearer ...`), or a web address with a password
  in it. This is a best guess from names and shapes. A key with an unusual
  shape, given to an option with an unusual name, is not recognised, so the
  rule above is still yours to follow.
- If you add such an argument by editing the config file yourself, the agent
  still starts with it. The dashboard, `teamclaude acp list` and the log show
  `[hidden]` in its place.
- TeamClaude's own environment variables are not passed to the agent.
- The agent does inherit the rest of the environment the proxy runs in, as
  any program you start does. That may include a key for something else. So
  TeamClaude also replaces every inherited value (6 characters or longer) in
  what the agent says. The exceptions are variables that only say where
  things are or which language to use, such as `PATH`, `HOME`, `LANG` and
  `TMPDIR`. The cost: an ordinary word that happens to be the value of one of
  your variables shows as `[hidden]` too.
- A value of several lines, such as a private key, is hidden line by line.
- Only the last three lines of an agent's error output are shown, from the
  last 4000 characters. When older text was dropped, the first line that is
  left may be the end of a longer one, so it is replaced with
  `[earlier text left out]`.

### Who may do this

- Adding, removing, checking or signing in an agent works only from the
  machine the proxy runs on. A dashboard opened from another machine can see
  the list and nothing more.
- The same holds for a [linked instance](usage.md#linked-instances). When
  the dashboard shows another machine, it can add an API key there, but it
  only lists that machine's agents. The proxy refuses to pass an agent
  request on to a linked machine. An older TeamClaude on the passing side
  does not have this refusal, so update every linked machine. Typed commands
  stay off on each machine until `teamclaude acp custom on` is run there.
- A client key cannot add a provider key or touch an agent.
- Another web page cannot do either (the cross-site check refuses it).
- Every add, removal and start is written to the proxy log with the command.
  A client key can read that log, which is why a credential is never allowed
  in a command.

### What a check leaves behind

Nothing, as far as TeamClaude can arrange it:

- The agent runs in an empty temporary folder, which is removed afterwards.
- When the answer is in, TeamClaude stops the agent and everything the agent
  started. A wrapper program can exit and leave the real agent running,
  so TeamClaude stops the whole process group: first by closing the agent's
  input, then with a stop signal, then by force.
- `teamclaude acp check` does the same when it is interrupted. Ctrl+C, a
  closed terminal (`SIGHUP`) and a stop signal (`SIGTERM`) each stop the
  agent before the command exits. A forced kill (`SIGKILL`) gives the command
  no chance to do that.
- One limit: a program that deliberately moves itself into a new session
  (`setsid`) leaves the group, and TeamClaude cannot find it afterwards.
- Windows has no process groups, so there only the program TeamClaude started
  is stopped.
- An agent that sends requests without reading the answers is stopped once
  256 KB of answers are waiting for it, and the check reports that the
  program does not speak ACP.
- Cancelling a check before the agent has started starts nothing.

### What a coding agent cannot do here

- Its requests do not go through the proxy because it is registered. Point
  the agent at the proxy yourself if its vendor is one TeamClaude pools.
- TeamClaude does not read its quota and does not rotate it.
- A sign-in method the agent marks as `terminal` cannot be started from the
  dashboard. The dashboard shows the command to run in a terminal instead.
- Windows was not tried. Node refuses to start `.cmd` files without a shell,
  and TeamClaude never uses a shell, so an agent installed through npm is
  likely to fail to start there.

## Status of each provider

Nobody has an account with every vendor, so this table says what was really
run. The letters:

- **a**: run for real on the development machine, with a real account.
- **b**: the code path is tested against a fake server or a fake agent in the
  test suite. The real vendor or the real program was never contacted.
- **c**: needs something only you can do (an account, a key, an install).
- **d**: not possible, with the reason.

"Fake vendor" below means `test/providers-routes.test.js`, which saves a key
through the proxy and checks that a request reaches a stand-in server with
the right header. It proves the two key shapes (bearer and `x-api-key`). It
does not prove any vendor's address.

### Subscription sign-in (unchanged by this work)

| Provider | Status | Notes |
|---|---|---|
| Claude | existing | The sign-in TeamClaude already had. Not changed and not re-run for this work |
| Codex | existing | Same |
| Grok | existing | Same |

### API keys

| Provider | Status | What you need |
|---|---|---|
| DeepSeek | b, c | A DeepSeek API key |
| Z.ai (GLM) | b, c | A Z.ai key or coding plan |
| Kimi Code | b, c | A Kimi Code plan key (`x-api-key`) |
| Moonshot (Kimi API) | b, c | A Moonshot API key |
| OpenRouter | b, c | An OpenRouter key |
| NanoGPT | b, c | A NanoGPT key |
| MiniMax | b, c | A MiniMax key |
| Alibaba Coding Plan | b, c | A coding plan key |
| Fireworks AI | b, c | A Fireworks key |
| Novita AI | b, c | A Novita key |
| SiliconFlow | b, c | A SiliconFlow key (`x-api-key`) |
| Ollama (this machine) | b, c | Ollama running on the same machine. No key needed |
| LM Studio (this machine) | b, c | LM Studio's server running on the same machine. No key needed |
| Any other address | b, c | The address and a key |
| Groq | d | Groq answers OpenAI's format only, and this proxy does not translate formats |
| xAI API | d | xAI has deprecated its Anthropic-format endpoint. Sign in with Grok instead |
| Gemini API | d | Answers OpenAI's or Google's format only. Gemini CLI can be registered as a coding agent |

Every address in the built-in list was read from the vendor's documentation.
None was called with a real key.

### Coding agents

| Agent | Command | Status | What you need |
|---|---|---|---|
| Grok | `grok agent stdio` | a (check only) | Nothing more. The check ran against the installed Grok CLI and it reported being signed in. Sign-in through ACP was not run |
| Cursor | `cursor-agent acp` or `agent acp` | a (check only) | Nothing more. The check ran against the installed `agent` program and it reported being signed in. Sign-in through ACP was not run |
| Claude | `claude-agent-acp` | b, c | Install the adapter (`@agentclientprotocol/claude-agent-acp`), then press Check. It was never started here |
| Codex | `codex-acp` | b, c | Install the adapter (`@agentclientprotocol/codex-acp`), then press Check. It was never started here |
| OpenCode | `opencode acp` | b, c | Install OpenCode, then `opencode auth login` |
| Antigravity | `agy acp` or `antigravity acp` | b, c | Install Antigravity and sign in. Which program name a real install uses was not confirmed, so both are tried |
| Muse Code | `muse acp` | b, c | Install Muse Code, then `muse login` |
| Pi | `pi-acp` | b, c | Install Pi and the adapter (`pi-acp`), run `pi`, then type `/login` |
| Z.ai (GLM) | `glm-acp-agent` | b, c | Install `glm-acp-agent`. A Z.ai account |
| Kimi Code | `kimi acp` | b, c | Install `@moonshot-ai/kimi-code`. A Kimi Code account |
| MiniMax | `code-acp acp` | b, c | Install `@minimax-ai/code-acp`. A MiniMax account |
| Gemini CLI | `gemini --acp` | b, c | Install `@google/gemini-cli`. A Google account |
| Amp | `amp-acp` | b, c | Install the Amp ACP adapter and sign in to Amp |
| Kiro | `kiro-cli acp` | b, c | Install Kiro's CLI, then `kiro-cli login` |
| GitHub Copilot CLI | `copilot --acp` | b, c | Install `@github/copilot`. A Copilot subscription |
| Qwen Code | `qwen --acp --experimental-skills` | b, c | Install `@qwen-code/qwen-code`. A Qwen account |
| Goose | `goose acp` | b, c | Install Goose and set up its provider |
| Cline | `cline --acp` | b, c | Install `cline`. A Cline account or provider key |
| Auggie | `auggie --acp` | b, c | Install `@augmentcode/auggie`. An Augment account |
| Mistral Vibe | `vibe-acp` | b, c | Install Mistral Vibe and sign in |
| Junie | `junie --acp=true` | b, c | Install Junie and sign in |
| Droid | `droid exec --output-format acp-daemon` | b, c | Install `droid`. A Factory account |
| Qoder | `qodercli --acp` | b, c | Install `@qoder-ai/qodercli`. A Qoder account |
| Kilo Code | `kilo acp` | b, c | Install `@kilocode/cli`. A Kilo account |
| Devin | `devin acp` | b, c | Install the Devin CLI and sign in |
| Agoragentic | `agoragentic-mcp --acp` | b, c | Install `agoragentic-mcp`. An Agoragentic account. It is an agent marketplace, not a model provider |
| Any other ACP agent | the command you type | b | `teamclaude acp custom on` on the machine first |

Where the table says "Install", `teamclaude providers` prints the full
install command with its fixed version. Each program name was read from the
package's entry on the npm registry. None of these packages was installed or
started here.

"b" for a coding agent means the fake agent in
`test-helpers/fake-acp-agent.js`, which plays a signed-in agent, one that
needs a login, one whose login fails, one that only offers a terminal login,
and several that misbehave. No real program other than Grok and Cursor was
started.

### Names that needed checking

- "Meta Code" is Muse Code, Meta's coding agent. Its program is `muse`.
- "OpenPi" is most likely Pi, the coding agent at pi.dev. A project named
  `openpi` exists too, but it is a robotics model, not a coding agent.
- Agoragentic is an agent marketplace and task router. It has no chat
  endpoint, so it cannot be a pooled backend. It is on the ACP registry, so
  it can be registered as a coding agent.
