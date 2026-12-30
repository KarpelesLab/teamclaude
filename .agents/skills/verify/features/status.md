# Live status

Operators can see the active account and rotation cutoff in human-readable or machine-readable form.

## Sub-features

- `status-text` shows the pool in the terminal.
- `status-json` exposes the same running instance to scripts.
- `status-http` reads the proxy directly.

## How to get to it (user POV)

Run `teamclaude status`, add `--json`, or GET `/teamclaude/status` on the proxy.

## Driving it with control.mjs

Preconditions: Fresh baseline with no traffic.

- **HTTP.** Enter `doctor`. Record the PID, both enabled accounts and 0.98 cutoff.
- **Terminal.** Enter `status`. Expect both names, active alpha and 98%.
- **JSON.** Enter `status --json`. Parse stdout and match `server.pid`, account names and `switchThreshold` to the HTTP result.

## Gotchas

Unknown quota is expected for unused synthetic keys. A real usage reading requires provider traffic.
