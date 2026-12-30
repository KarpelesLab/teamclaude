# TeamClaude verification map

Launch [control.mjs](../SKILL.md#launch) once and enter `doctor`. Expect alpha
and beta enabled, no routes, and a 0.98 threshold. Drive each selected recipe
serially from that baseline. Restore it before moving on.

- [Live status](status.md) covers terminal, JSON and HTTP views.
- [Account availability](accounts.md) covers listing, disabling and restoring beta.
- [Model routes](routes.md) covers adding, listing and removing a rule.
- [Switch threshold](threshold.md) covers reading and changing the global cutoff.

Enter commands in the helper, including all entry points for the feature.
Both installed CLI names share the source entry point. This checks source
behavior only. Require exit 0 and verify each result in the JSONL transcript.
For a missing prerequisite, report the failed action and reason. Never count
an untried path as covered. End with [cleanup](../SKILL.md#cleanup).
