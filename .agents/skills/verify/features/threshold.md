# Switch threshold

Operators can change the utilization percentage at which rotation stops selecting an account.

## Sub-features

- `threshold-read` displays the global cutoff.
- `threshold-set` applies a replacement to the running proxy.

## How to get to it (user POV)

Run `teamclaude threshold` with no argument to read or with a percentage number to change it.

## Driving it with control.mjs

Preconditions: Global threshold 98% with no bucket overrides.

- **Read.** Enter `threshold` and expect 98%.
- **Change.** Enter `threshold 85`, then `doctor`. Expect 0.85 for both saved and live switchThreshold. Enter `threshold` again and expect 85%.
- **Restore.** Enter `threshold 98`, then `doctor`. Both fractions should return to 0.98 on the original PID.

## Gotchas

The CLI takes a percentage without a percent sign. Actual rotation at that cutoff needs quota data absent from this fixture.
