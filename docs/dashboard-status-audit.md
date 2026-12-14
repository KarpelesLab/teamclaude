# What the dashboard knows

The browser reads the selected TeamRouter proxy. A green connection means that proxy answered. A quota reading may be older than the connection. The proxy learns limits on requests and through usage checks. A dashboard refresh does not refresh every provider.

This audit uses the six pages in #85, Overview in #86 and the reset and warning views in #88 as its starting point. The new Overview compares Claude and Codex, shows the coverage of each reading and adds backend details to account health. Settings now includes a T3 Code tab. The browser uses the same local status response for both changes.

## What changed on Home

Next resets now sorts all accounts, including disabled ones, by their first reported reset. Numbers identify accounts on the next 24 hours and seven days of the timeline. Shared API limits with the same time get one mark. The calendar includes structured backend resets, prepaid credit cycles and model-specific windows. It cannot turn a balance or a relative time embedded in text into a scheduled reset. The four upcoming windows and the 72-hour return estimate still cover enabled accounts.

Each row gives the local time and countdown, a ring for the highest current fraction used and bars for individual windows. Codex rows show reset credits separately. A low window with an hour or less left gets a warning. A recent reset means the reported deadline passed within 30 minutes. The page remembers that deadline while open. It cannot verify the new allowance until another reading arrives. Expired backend readings lose their percentages too. No recorded use means the proxy reports zero requests and no last use.

The seven-day account lines use daily tokens from the existing local Insights request. The cost area uses daily API-equivalent estimates for priced traffic. The 24-hour Insights range adds a heatmap of hourly request counts. The last bucket is incomplete. No additional provider requests are needed.

## What each account can tell you

| Account | What the dashboard shows | Other information and gaps |
|---|---|---|
| Claude subscriptions, including Max | Overview shows the highest five-hour and seven-day use among enabled sign-ins. Limits shows remaining capacity, reset times, model limits such as Fable, reading age, estimated outside use and forecasts. Sign-ins shows the plan and account state. | An absent reading cannot tell you how many messages remain. A plan can explicitly lack a window. Weekly exhaustion can block a fresh five-hour window. Limits shows usable capacity in this case, while Overview keeps the two reported percentages separate. |
| Claude resets and spend | Account badges distinguish general and Fable resets and give expiry when known. Overview includes reported extra usage. The extra-usage badge marks a fallback that can cost money. | The terminal reset panel can inspect individual grants, their conditions and the limits they clear. The dashboard has no Claude grant picker. Status can carry the spending cap and the provider's spend figures. The dashboard does not show a complete billing statement. |
| Codex and ChatGPT subscriptions | Limits shows session, weekly and model readings, reset times, available reset credits, alerts and the two-step Reset usage action. Overview adds up fresh holdings and flags partial totals. Insights counts recorded requests and tokens. | A credit held may be inapplicable. Status can report applicable counts and the automatic redemption policy. The browser does not explain every policy decision. The usage response gives percentages, not a remaining prompt count or a ChatGPT invoice. |
| API keys | Token and request limits, remaining budgets and their shared reset appear when the upstream sends them. A configured prepaid credit has a separate cycle and balance. | The credit source can be an administrator cost report or a local estimate. Local counts miss requests that bypass the proxy. An arbitrary compatible API may expose no quota or balance. |
| DeepSeek | The balance and any unavailable flag come from the first balance entry in the user balance reply. | That reply supplies no five-hour or weekly allowance and no reset time. |
| z.ai and GLM | The monitor can return five-hour and weekly token or credit use with resets. The adapter can also read a monetary balance. | TeamRouter takes the fuller reading for duplicate windows. It excludes the monthly tool allowance. A failed or absent monitor reading gives no reliable usage percentage. |
| NanoGPT | The plan summary can include day, week or trial use, reset countdowns, degraded readings and advice about billing the balance. | The adapter returns summary text and the highest fraction. It does not expose those windows as separate scheduled resets or return a cash balance here. |
| OpenRouter | Usage & Cost shows credits bought and spent, balance, daily activity, models, tokens and requests with a management key. | Balance includes today. Activity covers the last 30 completed UTC days. An inference key alone cannot read these management reports. The tab reads the existing proxy endpoint. Overview reuses its result after the tab has loaded. |

The [quota summary](../src/quota-summary.js) weights known Claude tiers at 1, 5 or 20. Its aggregates exclude unknown weights and backend windows. There is no common unit for a Claude percentage, Codex percentage and cash balance. Overview takes a maximum **per window**. Different accounts can set the two maxima. It excludes readings whose reported reset has passed. An unread window stays unknown.

[Codex headers](../src/codex-quota.js) identify windows by duration. The [usage parser](../src/codex-usage.js) prefers a shared five-hour reading and can fall back to the tightest additional five-hour limit. A model-specific reading may therefore describe fewer models than the whole subscription. [Credit expiry](../src/codex-reset-credits.js) and the [dashboard](../src/dashboard.js) distinguish expired credits, missing counts and holdings older than seven days. [Claude grants](../src/claude-resets.js) have separate rules. The proxy keeps redemption details in [memory](../src/reset-readings.js).

The [backend adapters](../src/backend-quota.js) also recognize Kimi and Moonshot hosts. The [OpenRouter reader](../src/openrouter.js) handles management reports separately. These limits describe the replies TeamRouter knows how to read. Other provider reports may exist outside the app.

## Estimates, routing and activity

- The next-reset list includes model windows. The 72-hour chart counts each account once after its last known blocking shared limit and cooldown. A missing return time stays out of the count. A reset cannot repair a rejected login.
- The [per-account forecast](../src/forecast.js) estimates when a weekly window reaches the switching threshold at the learned rate. It stops at 14 days. Missing data, a zero rate or an already reached threshold can leave it blank. The Claude pool forecast needs 48 hours of samples. Neither forecast predicts a future workload.
- [Insights](../src/usage-history.js) estimates API-equivalent costs for recorded model usage. A subscription fee, an unpriced model and spending elsewhere cannot be reconstructed from that chart. The [outside-use estimate](../src/outside-spend.js) cannot identify the other app.
- Routing shows distribution, pacing, rule targets and recent rotations. Limits shows drain order. The header shows current accounts, sessions, completed requests per minute and requests waiting for pacing. [Status](../src/account-manager.js) also contains recent per-account request counts, pressure, adaptive placement statistics and advisor decisions that the browser does not list in full. A current account need not serve every model or conversation.
- [Sessions](../src/session-tracker.js) counts a conversation as active for two minutes after activity and keeps it known for an hour. Several conversations can share a session. With session detail enabled, the table shows assignments, clients, projects and token counts. [Client usage](../src/client-usage.js) tracks named keys and configured dimensions with five-hour and 24-hour windows. A shared key cannot distinguish two apps by itself.
- Diagnostics reads the [in-memory event log](../src/event-log.js). It holds 2,000 events and returns at most 500 per read. A restart starts a new log. The JSON download omits prompts and free-form messages. Prompt recording is optional. Keep it off for sensitive work. Pattern masking cannot recognize every secret someone might type into arbitrary text.

## What T3 Code can read

An authorized tool in T3 Code can use the same [control routes](../src/server.js) as other clients. The tab describes those routes and shows the selected proxy's conversation count, pacing and reported MCP mode. It makes no connection to T3 Code. The proxy has no T3 thread list, task state, check results or proof that a particular app is connected.

| Read | What it returns |
|---|---|
| `GET /teamclaude/status` | Server state, current accounts, their quota and usage, forecasts, route eligibility, session counts and optional detail, client usage, traffic, the last warning and pacing. Operators also see dashboard settings and linked machines. |
| `GET /teamclaude/quota` | Cached account buckets and reset times, credit where configured, weighted aggregates and unknown tiers. No provider call. |
| `GET /teamclaude/insights?range=7d` | Recorded usage and estimated cost. Other ranges are `24h`, `30d`, `90d` and `all`. Adding `scope=all` asks linked machines and requires operator access. |
| `GET /teamclaude/logs?after=0` | Recent events. Use the returned last ID for the next read and start over when the generation changes. |
| `GET /teamclaude/openrouter` | Operator-only management report. This read can contact OpenRouter through the proxy. |
| `GET /teamclaude/peer-links`, `GET /teamclaude/account-sync`, `GET /teamclaude/clients/connect` | Linked-machine setup, account sync state and local tool configuration, subject to the caller and host restrictions. Configuration alone does not prove a tool is running. |
| `teamclaude status` and `teamclaude status --json` | The [CLI](../src/index.js) reads the running proxy's status. The [terminal renderer](../src/status-renderer.js) explains limits, spend caps and credit policy. JSON gives the underlying fields. Both binary names work. |
| MCP `get_status` | Compact account eligibility, priorities, session counts, known quotas, prepaid credit, probe and warmup state. No session table. |
| MCP `get_quota` | The same summary as the quota route. |
| MCP `get_settings` | Switch thresholds, distribution, schedules, routes, blocked models, client mode and MCP mode. |

[MCP](../src/mcp.js) accepts JSON-RPC at `POST /teamclaude/mcp`. It defaults to off. Use `tools/list` to discover [available tools](../src/mcp-tools.js) and `tools/call` to run one. Read mode exposes the three reads above. Full mode allows operator changes, including account removal. Named client keys are limited to reads over MCP. Inference-only keys cannot use the control plane. No MCP read lists individual T3 threads or downloads event history.

The existing loopback, key, host and browser origin checks still apply. Treat raw status and tool replies as private. They can contain account names needed to address an account, even when the browser masks those names. Reading status does not spend a quota reset. The existing `POST /teamclaude/probe` can contact providers and `POST /teamclaude/reset-credits/redeem` can spend a Codex credit. Neither is needed to read this page.
