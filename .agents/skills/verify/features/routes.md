# Model routes

Operators can restrict a group of models to a named account and remove the restriction without restarting.

## Sub-features

- `route-add` creates a model glob rule.
- `route-list` shows its target.
- `route-remove` clears it.

## How to get to it (user POV)

Use the `teamclaude route add`, `route list` and `route rm` subcommands.

## Driving it with control.mjs

Preconditions: No routes and alpha enabled.

- **Add.** Enter `route add sample --match demo-* --accounts alpha`, then `doctor`. Expect sample in saved routes and a live rule matching `demo-*` targeting alpha.
- **Inspect.** Enter `route list` and confirm `sample: demo-* → alpha`.
- **Remove.** Enter `route rm sample`, then `doctor`. Both route lists should be empty on the same PID. Enter `route list` and expect `No routes configured.`

## Gotchas

The helper passes the star literally. This proves configuration and reload. Proving which account serves a model requires a responding upstream.
