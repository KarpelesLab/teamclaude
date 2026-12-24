# Fleet jobs and settings

This is a design review for one person's machines. Both remote builds and
settings changes start disabled. No fleet controls ship with this study.

## Who can act

The owner approves a specific action on a named machine. Treat the proxy,
its dashboard, the network, other machines, repository contents and build
outputs as untrusted. Protect student records, source files, provider
credentials, local rules and the tools an agent loads. Limit telemetry to
counters and approved metadata. Keep prompts and tool content on the source
machine. Block any handoff that would copy them.

Keep approval in a separate owner interface with its own origin and
sign-in. Enroll each machine locally. A collector can submit readings only
for itself. The worker checks an owner signature over the machine, action,
input digest, policy version, single-use ID and expiry. It checks local
policy again just before acting. Keep signing keys outside the proxy.
Possession of a proxy key, a loopback connection or a valid reading grants
no right to run jobs, write files or approve changes.

## Where harm could occur

| Risk | Required safeguard |
| --- | --- |
| A forged or replayed request changes a machine | Authenticate both ends. Check origin and CSRF tokens. Reject expired, repeated, revoked or misdirected approvals even after a restart. Each machine can revoke jobs and writes independently. |
| A build script reads private files or takes over the host | Allow fixed recipes, typed arguments and approved repositories. Reject shell fragments. Verify the exact source snapshot. Run unprivileged with an empty home, isolated caches, resource limits and no network, host sockets, credentials or session directories. |
| A lost job keeps running or returns unsafe output | Use a short lease. Kill the process group on cancel or expiry. Check job status before retrying. Stage results separately. Check paths, types, sizes and hashes. Stream redacted text only to the owner over an authenticated channel. |
| A rule, skill or MCP change enables code execution | Preview each machine's diff against its current hash. Bind approval to the reviewed revision and destination. Pin installer code separately. Use only secret references in the repository and preview. Reject path traversal, links outside managed roots and changed files. |
| A partial sync destroys personal settings | Lock each target, back up locally with restricted access, write atomically and verify the result. Record per-machine outcomes. Undo checks for intervening changes before restoring. |

## What to test before enabling either action

Use disposable machines. Try both operations with just a proxy key, then
with a revoked machine or a stale approval. Expect no process and no changed
file. Disconnect mid-build and interrupt a write. Check cleanup, recovery
and a second sync. Audit approvals, refusals, digests, results and undo by
opaque IDs. Exclude prompts, tool content, secrets and raw output. Even
authorized builds can produce malicious artifacts. Never run returned
files automatically on the host. Verify them in isolation.
