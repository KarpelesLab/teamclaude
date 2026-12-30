---
name: verify
description: Verify TeamClaude (TeamRouter) CLI and local proxy behavior with a disposable running server. Use for live status, account rotation settings, model routes and threshold changes.
---

# Verify TeamClaude

Read the [feature map](features/README.md) first. The primary driver exercises
the CLI shipped as both `teamclaude` and `teamrouter` against one real proxy.
The dashboard, interactive TUI and upstream inference require separate proof.

## Launch

From the checkout root on a POSIX system with Node 20+, run this in a terminal
with stdin kept open. No install, build, existing config or login is needed.

```sh
.agents/skills/verify/control.mjs
```

Keep the printed Evidence path. Wait for a successful GET followed by
`Ready` and a private home path. The repository's spawnServer helper launches
`node src/index.js server --headless` on a fresh loopback port. Each run has
its own home, both config variables set, two synthetic API-key accounts,
updates and upstream proxy disabled, and a loopback upstream on port 1.
Parallel runs can coexist. Never attach to an existing service. End with `quit`.

## Doctor

Enter `doctor` in the helper. It reads the saved settings and GETs
`/teamclaude/status` without credentials using the loopback exemption.
Require HTTP 200, the live child's PID and port, the checkout package version
and exactly alpha and beta. This runs at launch and before every action.
After unexpected output run it again. On failure the helper exits, so
relaunch and confirm the initial state before retrying.

## Drive

Type one line at a time from the map into the helper. It runs a fresh
`node src/index.js` with those arguments in the same disposable environment.
Use literal arguments without shell quoting. Only mapped commands are accepted.
A complete noninteractive status drive is also possible from the repo root.

```sh
printf '%s\n' doctor status 'status --json' quit | .agents/skills/verify/control.mjs
```

## Evidence

Use the absolute `teamclaude-proof-*/actions.jsonl` path printed under the
system temporary directory. Each line pairs an action with either CLI stdout,
stderr and exit status or a snapshot of live and saved state. Check the
feature's expected values yourself. A zero exit alone proves too little.
Follow each mutation with `doctor` and compare the disk fields under `saved`
with the live fields and original PID. Report the feature ID, entry point,
proof path and any unmet precondition. Keep raw artifacts local.

Exercise public commands and routes. Avoid internal setters and test endpoints.
Only substitute an external service at its production boundary. For dry runs
observe the relevant files, network activity or refs before claiming an action
was skipped. This fixture cannot prove provider behavior or real quota use.

## Cleanup

Enter `quit` or close stdin, including after a failed drive. The helper stops
only its child and removes its private home in a finally block. Require
`Cleaned`, check the printed home is gone and confirm the Evidence file is
still nonempty. Copy it to durable storage if needed before OS temp cleanup.
Never kill by process name or delete a shared config directory.

## Helpers

[control.mjs](control.mjs) is the only executable. Use the Launch or Drive
invocation above. Its stdin commands are local to this process. Running the
same CLI commands directly in another shell can change the operator's config.
