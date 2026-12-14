# Audit: more providers and coding agents in the dashboard sign-in

Written on 2026-12-13, before any code. It records what each requested
provider is, what TeamClaude can honestly do with it, and the design that
follows. The live status of each provider is in [providers.md](providers.md).

## The question behind the request

TeamClaude is an HTTP proxy. A client (Claude Code, the Codex CLI, Grok
Build) sends it a request, and it picks one of the owner's accounts, attaches
that account's credential and forwards the request unchanged. It does not
translate between API formats.

ACP (Agent Client Protocol) is a different thing. It is a JSON-RPC protocol
that an editor speaks to a coding-agent program over the program's standard
input and output. An ACP agent is a process on the owner's machine. It is not
an HTTP endpoint, and it has no account that a proxy could attach to someone
else's request.

So "sign in with a provider" can only mean one of three things here.

| Kind | What it is | What TeamClaude can do | What it cannot do |
|---|---|---|---|
| A. HTTP backend | A vendor API that answers Anthropic's Messages format and takes a key | Store the key, pool the account, rotate to it, apply a model map, read its quota where the vendor has a usage endpoint the proxy already knows | Serve a client that speaks another format. Translate OpenAI-format requests |
| B. Subscription sign-in | A provider whose own CLI TeamClaude already proxies (Claude, Codex, Grok) | The existing OAuth sign-in, pooling and rotation | Use the login for anything but that provider's own CLI ([compliance](compliance.md)) |
| C. ACP agent | A coding-agent program with its own login | Keep its launch command, start it when asked, read its name, version, sign-in methods and whether it reports being signed in, and ask it to run its own sign-in | Pool or rotate its account, read its quota, see or store its credentials, send it prompts |

Kind C deserves a plain statement. A subscription login belongs to the
vendor's own tool. TeamClaude does not copy that login out of the tool or
use it to serve another client. That rule is already in
[compliance.md](compliance.md), and this work keeps it. For a kind C
provider the dashboard is a launcher and a status light. The agent's account
stays inside the agent.

## What each requested name is

Sources are the vendors' own pages and the ACP registry
(`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`,
version 1.0.0, 47 agents, downloaded 2026-12-13). T3 Code's built-in drivers
are Codex, Claude, Cursor, Fx, OpenCode, Antigravity, Kiro, Pi, Muse and the
ACP registry.

| Asked for | What it is | Kind |
|---|---|---|
| Codex | OpenAI's Codex CLI. Already a TeamClaude provider | B, and C through `codex-acp` |
| Claude | Claude Code. Already a TeamClaude provider | B, and C through `claude-agent-acp` |
| Grok | Grok Build, xAI's terminal agent (`grok`). Already a TeamClaude provider | B, and C through `grok agent stdio` |
| OpenCode | An open-source terminal agent (`opencode`). It signs in to many vendors itself (`opencode auth login`) | C (`opencode acp`) |
| Antigravity | Google's agent tool. Google's docs name the CLI `agy`; the ACP registry names the binary `antigravity`. Google sign-in. No public model API was found | C |
| "Meta Code" | Muse Code, Meta's terminal coding agent (`muse`, dev.meta.ai/docs/muse-code). The registry marks its ACP mode experimental (`MUSE_EXPERIMENTAL_ACP=on`). Its model API address was not confirmed, so it is not offered as an HTTP backend | C |
| "OpenPi" | Most likely Pi, the coding agent at pi.dev (`pi`, npm `@earendil-works/pi-coding-agent`). The project literally named "openpi" is a robotics model from Physical Intelligence and is not a coding agent. Pi has no ACP mode of its own; `pi-acp` is a third-party adapter | C, through the adapter |
| Gemini | Two things. The Gemini API has no Anthropic-format endpoint, so it cannot be a backend. Gemini CLI is an ACP agent (`--acp`) | C. The API is not possible |
| Amp | Sourcegraph's agent CLI. No ACP mode of its own; `amp-acp` is a third-party adapter | C, through the adapter |
| DeepSeek | Model API with an Anthropic-format endpoint | A |
| Kimi | Three things: the Moonshot pay-as-you-go API, the Kimi Code subscription API, and the Kimi Code CLI | A twice, and C |
| GLM (z.ai) | Model API with an Anthropic-format endpoint. A third-party `glm-acp-agent` also exists | A, and C |
| OpenRouter | Model router with an Anthropic-format endpoint | A |
| Agoragentic | Identified. It is an agent marketplace and task router (agoragentic.com), not a model provider. It has no chat-completion or Messages endpoint. It is in the ACP registry as `agoragentic-mcp --acp`. Its own docs said paid routes were frozen on the day of this audit | C only |

Others worth having, from the same sources: NanoGPT, MiniMax, Alibaba Model
Studio, Fireworks, Novita, SiliconFlow, Ollama and LM Studio as kind A, and
Kiro, Cursor, GitHub Copilot CLI, Qwen Code, Goose, Cline, Auggie, Mistral
Vibe, Junie, Droid, Qoder, Kilo, MiniMax Code and Devin as kind C.

Not possible as an HTTP backend, with the reason:

- Gemini API and Groq: OpenAI-format only. TeamClaude does not translate.
- xAI's API: its Anthropic-format endpoint is deprecated. Grok Build's own
  sign-in covers Grok.
- OpenCode Zen and Vercel AI Gateway: two sources gave different base
  addresses, so neither has a preset. The custom-address option covers them
  once the owner has the address from the vendor's page.
- Cerebras, Mistral, Together, Synthetic, Chutes: an Anthropic-format
  endpoint could not be confirmed.

## Design

### Kind A: a pasted key becomes a pooled account

The account shapes already exist and are already tested. This work adds no
new request-path behaviour.

- A vendor that documents `Authorization: Bearer` gets the shape
  [accounts.md](accounts.md#third-party-backend-accounts) documents:
  `type: "oauth"`, `accessToken`, `upstream`, `priority: 100`.
- A vendor that documents `x-api-key` gets `type: "apikey"`, `apiKey`,
  `upstream`, `priority: 100`.

`priority: 100` keeps a new backend behind the owner's subscriptions until
they change it. No model map is written: model names change often, and a
wrong map would fail every request. The owner adds a `modelMap` or a route
afterwards, as the accounts page describes.

Two known limits of the bearer shape, left as they are today: such an
account counts toward the Claude cap of twenty, and the dashboard lists it
with the Claude accounts. Changing either means a new per-account field in
the request path, which is a separate change.

The key is validated for shape only (printable, no spaces, at most 512
characters). It is never sent back in a reply, never logged, and never put
in an error. The address is shown to the owner before saving. A custom
address must be `https`, or `http` on this machine only (Ollama, LM Studio).

No request is made to the vendor when the key is saved. The first real
request, or the quota probe where the proxy knows the vendor's usage
endpoint, is what proves the key.

### Kind B: nothing new

Claude, Codex and Grok keep the existing dashboard sign-in. The catalog
points their tiles at it.

### Kind C: a registered ACP agent

Config gains `acpAgents`: a list of `{ id, name, command, env, catalogId,
addedAt }`. `command`
is an argument list, never a shell string. Nothing in the list is started on
its own. An agent runs only when the owner presses Check or Sign in, and it
is stopped when the answer arrives.

Adding one is two steps, because it is code execution on the owner's
machine:

1. Prepare. The dashboard sends the command. The server validates it and
   answers with the exact argument list and a one-time token.
2. Confirm. The dashboard shows that exact command and sends the token back
   only after the owner confirms. Then it is saved.

The rules for a command: an argument list of at most 32 items; the program is
a bare name found on `PATH` or an absolute path; no control characters. A
typed line is split on spaces and plain quotes, and refused if it contains
anything a shell would interpret (`|`, `&`, `;`, `$`, backticks, redirects).
The process is started without a shell. TeamClaude's own environment
variables are not passed to it.

Every ACP change and every launch is refused unless the request comes from
this machine with no forwarding header. A remote dashboard can see the list
but cannot add, remove or run an agent. The usual control-route checks still
apply (the cross-site check, and client keys are refused). Each add, remove
and launch is written to the proxy log with the command.

Check does this: start the process, send `initialize` (protocol version 1),
read the agent's name, version and sign-in methods, send `session/new` with
an empty temporary folder to learn whether the agent reports being signed in
(error code -32000 means sign-in is needed), then stop the process. It sends
no prompt, so it spends no quota.

Sign in sends `authenticate` with one of the methods the agent listed. The
agent runs its own login, which usually opens a browser on the machine
TeamClaude runs on. A method of type `terminal` cannot be driven this way
(the protocol forbids it), so the dashboard shows the command to run in a
terminal instead.

TeamClaude offers no file or terminal access to the agent, and answers any
request the agent sends it with "method not found".

### Typed commands are off until the owner turns them on at the machine

This was decided while building, after the first design above. The proxy's
own clients are coding agents, and they reach it on the loopback address. So
"the request came from this machine, from the dashboard's own origin, and
somebody confirmed" does not prove that the owner confirmed. A program that
is already running on the machine could send the same two requests and
register any command.

The rule that follows:

- An agent from the built-in list runs a fixed command with fixed settings.
  It can be added and started from the dashboard on this machine. Settings or
  a command sent along with a built-in id are dropped.
- A command the owner typed, or a built-in command with other settings, needs
  the config key `acpCustomCommands: true`. Only `teamclaude acp custom on`
  (or editing the file) sets it. No web request does. Adding, saving and
  starting each check it again against the file on disk, so turning it off
  stops typed agents that are already registered.
- `teamclaude acp add -- <program>` goes through the same check.

What stays true with the key off: a local program could still register a
built-in agent and start its check. That runs a vendor's published program
with fixed arguments and sends it no prompt. It runs only if that program is
already installed. No built-in command fetches a package (see the changes
after the second review, below).

### Reading the settings on each request

The proxy keeps no copy of `acpAgents` in memory. Each request reads the two
keys from the config file (`readAcpSettings`), so a change made from the
terminal takes effect at once and without a reload. `loadConfig` is not used
for this because it can end the process on a bad file.

### Account names for pasted keys

A pasted key with no name gets the vendor's id as its name (`deepseek`), then
a numbered one (`deepseek-2`). A name the owner chose is refused when any account in the
pool already has it, whatever its provider, because the dashboard and the
`TC_ACCT` pin refer to accounts by name.

### Terminal commands

`teamclaude providers [text]` prints the list. `teamclaude acp
list|add|check|remove|custom` manages the agents. Both read and write the
config file directly and need no running proxy.

### What "installed" means

For an agent that needs its vendor's CLI, the catalog reports whether the
program is on `PATH`. It checks the file system only. It does not run the
program.

### Changes after the first review

The first review of the backend found seven problems. Each is fixed and has a
test that fails without the fix.

1. `teamclaude accounts` asked Anthropic for a profile with every stored
   bearer token. A vendor key stored in the bearer shape (and a Codex or Grok
   token) was therefore sent to Anthropic. The command now asks only for a
   Claude subscription login. `test/cli-accounts-profile.test.js` runs the
   real command behind a recording proxy.
2. A wrapper that exits by itself could leave the agent it started running.
   The whole process group is now stopped whether or not the wrapper is still
   there. A process that calls `setsid` leaves the group; that limit is
   documented.
3. The log held a command's arguments as typed, and a client key can read the
   log. A command with an argument that looks like a credential is now
   refused at registration, and a hand-edited one is masked wherever it is
   shown or logged. Recognition is by name and shape, so it is a best guess.
4. An agent could print the value of one of its settings, in any field. Every
   text that comes from an agent now has the configured values (6 characters
   or longer) replaced before the shape-based masking runs. A sign-in method
   is shown with a cleaned id, and the agent is sent its own id.
5. An agent that sent requests and never read the answers made the answers
   pile up in memory. The run now ends when 256 KB are waiting.
6. A cancel that arrived while the temporary folder was being made was
   missed, and the agent started anyway. The cancel is now checked again
   before the start, and the folder is removed.
7. A vendor from the built-in list with an address on this machine skipped
   the check that refuses the proxy's own address. It goes through the same
   check as a typed address now.

### Changes after the second review

The second review confirmed six of the seven fixes above and found three more
problems. All three were real.

1. An agent inherits the environment the proxy runs in. A key in the owner's
   shell, under any name and in any shape, could come back in the agent's
   name, its sign-in methods or its error output. Every inherited value
   (6 characters or longer) is now replaced as well, except for a short list
   of variables that only say where things are (`PATH`, `HOME`, `LANG`,
   `TMPDIR` and the like). The password inside a web address is replaced by
   itself too.
2. `teamclaude acp check` stopped its agent on Ctrl+C only. The agent runs in
   its own process group, so `SIGTERM` or a closed terminal ended the command
   and left the agent running. All three signals now stop the agent first.
   The command then exits with 130, 143 or 129.
3. Sixteen built-in commands started with `npx`. A check could therefore
   download a package and its dependencies from npm. A fixed version in the
   command does not fix what the package depends on. That broke the rule that
   the only outside calls are a provider's own sign-in or API. Each built-in
   command now names the installed program. The catalog keeps the install
   command (`npm install -g <package>@<version>`) as text that is shown and
   never run. A missing program is reported, and nothing is fetched. A test
   refuses any future catalog command that uses a package runner. A command
   the owner types on the machine may still use one. It gets a warning.

The program names come from each package's `bin` entry on the npm registry.
No package was installed to confirm them.

### Changes after the third review

The third review accepted the three fixes above and found one more problem.
The repo allows three review rounds and then asks for a person. The owner
said to fix it. No reviewer has looked at this fix.

TeamClaude keeps only the last 4000 characters of an agent's error output.
It hid secrets after that cut. If the cut landed in the middle of a key, the
piece left over was shown, because it no longer matched the whole key. The
piece could reach the check result that the status route returns.

The fix: when anything was cut, the first line of what is kept is not shown.
`[earlier text left out]` stands in its place. That line is the only one the
cut can have split, so every line still shown is whole, and a whole key on it
is hidden as before.

Writing the test showed a second gap of the same kind. A value of several
lines, such as a private key, was only known as one piece. An agent prints it
line by line, so no line matched. Each line of such a value (6 characters or
longer) is now hidden by itself as well.

## What could not be confirmed

- Muse Code's model API address.
- Which binary name a real Antigravity install puts on `PATH` (`agy` or
  `antigravity`). The catalog tries both.
- Cursor's own ACP page could not be read. The command comes from the
  registry.
- Every backend address comes from vendor documentation read on the audit
  day. None was tried with a real key. [providers.md](providers.md) says so
  per provider.
