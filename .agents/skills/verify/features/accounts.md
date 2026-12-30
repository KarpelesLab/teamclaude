# Account availability

An operator can temporarily take beta out of rotation without deleting its configuration.

## Sub-features

- `account-list` identifies the configured accounts.
- `account-disable` and `account-enable` change eligibility on the running proxy.

## How to get to it (user POV)

Use `teamclaude accounts`, `teamclaude disable beta` and `teamclaude enable beta`.

## Driving it with control.mjs

Preconditions: Both accounts enabled.

- **List.** Enter `accounts`. Expect alpha and beta as API-key accounts.
- **Exclude.** Enter `disable beta`, then `doctor`. Only beta should have `disabled: true` and `saved.disabled` should contain only beta. Repeat `accounts` and confirm both remain listed.
- **Restore.** Enter `enable beta`, then `doctor`. Both flags should be false and the saved disabled list empty on the same PID.

## Gotchas

An account can report active status while disabled. Check the separate disabled flag. The list alone cannot establish eligibility.
