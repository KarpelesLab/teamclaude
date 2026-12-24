# Measuring one person's machines

This study asks what a dashboard can establish about work on several
machines. It adds no collector, control route or background task. These
findings use rounded comparisons. Machine names, token totals, project
names and the individual measurements stay with the owner.

## Recommendations

- Pair local session readings with final proxy usage by provider ID.
  Keep existing history separate where it lacks an ID.
- Collect a small set of counters where the agent runs. Use T3's linked
  environments for new sessions. Keep conversation content local.
- Store skill and server choices per machine and agent. Require a
  preview and separate approval before any change.
- Test an opt-in whole Rust build on an empty workspace first. Recheck
  the local baseline under the current load before sending work.

The owner still needs to choose which commands can run, which machines
can accept jobs or settings changes, and whether changes need a private
repository and pull request review. The GPU experiment measured
video encoding. It gives no basis for choosing a local language model.

## Usage and cost

Use both sources. Read sessions on the machine where the agent runs.
Capture account attribution where the proxy receives the provider's final
usage. Keep separate totals until a provider message or response ID links
the two observations. The forwarding machine can differ from the one that
ran the agent.

| What I checked | What happened |
| --- | --- |
| Repeated Claude records, including subagents | Some copies of one message had different totals. Taking the first copy lost tokens. I checked fork ancestry first, then preferred the main session and the most complete usage block. |
| Codex response records and cumulative snapshots | A snapshot could repeat. Counting distinct response IDs agreed with the increments of the cumulative counters on the comparison day. |
| Replay through [the proxy stream reader](../src/server.js) | The final usage record counted one message per stream. Adding cumulative output updates inflated the total. A callback supplied to the stream reader received Claude IDs. The Responses event carried an ID that the callback did not expose. |
| [Stored history](../src/usage-history.js) | Buckets grouped usage by provider, account, model and time. They lost the event ID needed to associate a historical account with a session. |
| The [dashboard event log](../src/event-log.js) | I replayed the observed daily volumes with fictional events. Reading each log once at the end returned only the latest 500 entries. They omitted the supplied provider and session IDs. Restarting cleared the log. |
| An offline comparison with ccusage | The normalized token columns matched for the same files and time zone. Some T3 usage records fell outside the CLI file set. Pricing and model aliases still needed separate checks. |

### Measurements

I compared seven complete UTC days on three Linux systems. Each of the
42 comparisons covered one agent, machine and day. I mounted the same
files read-only for offline ccusage 20.1.4. I compared uncached input,
output, cache reads and cache writes separately. All four normalized
columns agreed. On two days ccusage used a fallback model name for an
auto-review label. The token counts agreed.

On the last day, adding every Claude usage row would have reported 3.84
times the selected tokens. The proxy history across both providers had
7.64% more tokens than the standard files. Additional T3 records explained
part of that difference. Some hours had proxy usage for a model with no
file entry at all. In another day's comparison, one model had more file
records than proxy records. Both sources can miss work. The net daily
gap ranged from 7.13% to 10.40% over the week.

On the last day, the proxy counted 9.33% more Claude tokens. Cache
reads accounted for about 90% of the difference. Only 1.28% of the gap
came from model and hour combinations with no file record. The rest fell
in hours with usage on both sides.

I checked two possible explanations for the difference. Nearly every
Claude message had a single nested usage entry. In every case that entry
repeated all four parent counters. Six messages in the week had no entry
or stop reason. Their top-level usage still counted.

I also tested whether the proxy could have recorded exact copies of the
file counters more than once. I took the largest uncached input count in
any Claude file row that week, including duplicates. Even assigning that
maximum to every proxy call on the last day would cover only 1.49% of
the proxy's uncached input. Exact copies alone cannot explain this field.
This calculation cannot separate missing calls from changes to counters.
It says nothing about the larger cache-read difference.

For Codex, two extra T3 records accounted for the difference on one
model in all reported counters. A second model still had a proxy call
with no file record. Equal totals alone cannot establish which calls the
two sources share.

Across the week, T3 usage files explained 63% of the net Codex token
difference. Even with that adjustment, some model and day combinations
had excess file records while others had excess proxy calls. Compare
each direction before netting differences. Model aliases and the time
boundary can affect that comparison.

I checked the selected provider IDs across all seven days with temporary
keyed tags. I found no repeated IDs between machines or between the
standard files and T3 usage files. I kept only counts. Other machines,
including offline ones, could still have copies.

### Assigning a message to a session

I compared individual sessions on the last day. Adding up Claude messages
after deduplicating each session separately overstated tokens by 66%.
Forks kept their own copies of earlier responses. Even after grouping the
copies by message and request ID across sessions, changing the file order
could shift the same usage between sessions.

I checked `forkedFrom.sessionId` on each copy. Where it named another
session, I found the original in the files. Excluding inherited copies
before choosing a usage record brought all 75 Claude session reports into
agreement with ccusage, in both file orders. The hourly and daily token
totals stayed the same. One message had an inherited copy on a later UTC
day. Deduplicate across dates before splitting by day. The sample had no
orphan copies. Show an unresolved count if the original is missing.

All 78 Codex sessions also matched the normalized ccusage counts. This check
used response IDs within session metadata. The T3 scan indexes supplied
no new IDs over the week. The additional records came from T3 usage
files outside the standard CLI directories.

### Interrupted responses

I replayed twelve fictional streams with four chunk sizes and two line
endings. The 96 runs gave the same result for each sequence. When I
interrupted a Claude stream after its first usage event, the proxy kept
the reported input. A Responses stream interrupted before its terminal
usage event left no reading. A failure with explicit usage still counted.
This explains why a completed answer and a usage record are different
events. It cannot establish what caused the historical gap.

### What survives routing

I sent 24 requests through isolated copies of the proxy to a local test
server. I tested streamed and buffered replies with and without a session
header. For Claude, I also varied whether the request created a thread.
The server returned the same provider ID twice in each pair.

Every pair added two requests to usage history. The proxy ignored a
repeated terminal event within a Responses stream, but sending the same
ID in another response counted again. No history bucket kept the ID.

Only four requests passed an ID to the thread tracker. Those Claude
requests had both a session header and a thread. The optional
[session affinity snapshot](../src/session-tracker.js) retained one
pointer per such pair and no token counts. None of the three running
proxies had a saved snapshot. A future collector needs to read IDs
directly on both response paths, independently of thread routing.
This replay cannot tell how often the provider repeated an ID in real use.

### Worked example

Give the files three messages, A, B and C. Give the proxy four messages,
A, B, D and E. Repeat A in the files and deliver each proxy event twice.
Let C and D have identical counts. The stable IDs give five messages, two
with both dimensions. C has no known account. D and E have no known
machine. All 24 rotations and reversals of these 12 observations gave the
same result in the prototype.

Scope each ID by provider. Keep a request ID when available to detect
conflicts. Quarantine incompatible readings and surface missing IDs. Equal
times, model names or token counts cannot identify a message. Deduplicate
before aggregating by session. Show historical account buckets separately
where the required IDs were never saved.

Keep uncached input, output, cache read and cache write disjoint. The
[Responses normalizer](../src/responses-usage.js) already subtracts cache
reads. It leaves any writes inside the remaining input. Reasoning tokens
are part of output. Show an absent counter as unreported. Preserve cache
duration, region, service tier and context length where they affect price.

On the comparison day every standard Codex record included a cache-write
count of zero. Both extra T3 records omitted the field. Their input and
output counts were enough to compute a total.

The [Anthropic rate table](../src/anthropic-pricing.js) lacked Opus 5.6
when I checked the [published schedule](https://platform.claude.com/docs/en/about-claude/pricing).
The offline reference also assigned it no cost. Applying the missing rate
and the observed region adjustment reconciled the estimates for that day.
Compare with the [OpenAI schedule](https://developers.openai.com/api/docs/pricing/)
separately. Label public-rate calculations as API-price estimates. Show
unpriced tokens beside the known subtotal. Only a provider charge supports
the label "billed". A subscription limit percentage cannot establish a cost.

## Machine readings

Put headline totals above a list of components. Each row needs a value,
status and the age of that component's own last reading. A heartbeat cannot
refresh the age of a failed GPU query. Show unavailable for a missing
reading. An old value on an offline machine needs its original time.

| Prototype | Observation | Recommendation |
| --- | --- | --- |
| Local collector | A temporary Linux sender delivered a fixed reading over a local socket in 0.9 to 33 ms at the median, including collection. The GPU query ran on the slowest sender. These times exclude network delivery. | Have each enrolled machine send a fixed set of readings. Include the scope, sample time and interval. |
| Central SSH | Reusing SSH reduced median time from 178 to 36 ms on one peer and 205 to 64 ms on the other. An offline target took 6 seconds. The Windows login was unavailable. | Use for diagnostics where already authorized. Keep credentials out of the proxy. |
| Read-only mounts | Under LXCFS, the mounted memory figure changed with the reader's limit. A container also missed a GPU visible to the host. | Report the operating system the user can run work on. Keep outer host, container and process limits separate. |
| T3 linked environments | A linked Windows machine reported CPU, memory and free disk. The summary lacked GPU readings and source timestamps. | Use as a reachability check. Label receipt time separately when the sample time is unknown. |

In the LXC experiment, a mounted memory file reported 192, 512 and 256
MiB as I changed the reader's limit. The LXC memory total stayed fixed.
The proxy's own CPU count and memory total differed from the LXC view.
Use the scope where the agent runs for placement decisions.

I compared CPU tick deltas with three one-second `vmstat` intervals at
a time. The quietest and busiest samples included idle cores and a
saturated machine. Memory and disk totals matched `free` and `df`.
Available bytes could change between the two reads. During a short video
encode, all eight GPU comparisons agreed with a second `nvidia-smi`
query. Encoder use rose even as general GPU use fell. Label the engines
separately. This test says nothing about inference speed.

I also stopped three temporary senders. With test thresholds of 30 seconds
for stale and 90 for offline, withholding disk updates first marked only
disk stale among CPU, memory and disk. Stopping each sender then marked
the machine offline. Each fresh connection supplied new readings. A
delayed packet from the old connection could not replace them. Choose
production thresholds against the actual reporting interval.

A real worker stopped responding during a build. Network presence still
said online when the native query timed out. A later last-seen timestamp
lay in the future. When native readings resumed, T3 still reported that
the environment was unreachable. Show the collector and T3 states
separately. Measure silence on the receiver's monotonic clock and preserve
the original sample time for each component.

The requester received no verified result. After the machine came back,
I found a finish marker and an archive on the worker. Losing contact
does not prove the process stopped. Record an unknown outcome, expire the
lease and reconcile the job ID before retrying any work with side effects.

T3 can start separate work on a linked machine. Its handoff operation can
move an existing thread and edits. The study exercised a new task without
moving an existing conversation. Reuse the linked environment to start
new work that the owner chooses. Do not relay prompts, tool content or
transcripts to provide activity indicators. A process name alone cannot
distinguish a tool call, a model wait and an idle agent.

## Configuration

I ran the fleet sync in a temporary home with local mirrors of the
pinned repositories. An unchanged second sync produced the same tree
hash. I removed all 85 managed skill links across the two clients. The
next sync restored them all. Deleting a link cannot persist a disable.

One installed skill had a matching entry file but a different directory
tree. Compare the files the skill uses as well as its entry point. On two
machines, the clients had local MCP definitions despite an empty list in
the linked environment. Show each source separately. An entry in a
configuration file cannot establish that a client loaded the server.

Record enablement per machine and agent in the fleet repository. Apply
that policy in both the installer and the sync path, including pack links.
Compare against the reviewed revision. In this sample the current installer
removed managed text that the installed revisions would have added.
Preserve personal text and allow a missing global file. Preview additions,
changes, removals and unmanaged entries separately. Test the effective set
in fresh clients. Keep secrets on the machine, including during preview
and rollback. The [threat model](fleet-threat-model.md) covers approval
and recovery.

## Build experiment

I found two Cargo profiles and a Vite build in real sessions. I also
tested a TypeScript build. Its original shell call ran for over a minute,
but the compile itself took less than a second. I used fixed recipes on
isolated copies of the same revisions. No session text went to a worker.
The commands were `cargo build --locked`, the same command with
`--release`, and `npm run build` in each JavaScript project.

### Dependencies present

These are median seconds on Linux x86-64. Each cell lists the requester,
worker A and worker B in that order. Each Rust cell has three trials per
machine. Each JavaScript cell has five. Clean means the project output
was empty. For an edit I required a changed executable, JavaScript or CSS
file with the expected marker. I also checked the Rust compile step.

| Build | Clean output | No change | One edit |
| --- | ---: | ---: | ---: |
| Rust debug | 87.13 / 97.57 / 86.82 | 0.23 / 3.07 / 3.11 | 13.36 / 21.44 / 31.89 |
| Rust release | 111.38 / 155.73 / 108.07 | 0.21 / 0.67 / 1.28 | 31.15 / 38.52 / 29.01 |
| Vite | 4.55 / 3.45 / 4.76 | 4.29 / 3.24 / 4.55 | 4.22 / 3.37 / 4.61 |
| TypeScript | 0.40 / 0.77 / 1.23 | 0.40 / 0.59 / 1.05 | 0.40 / 0.58 / 1.05 |

I timed remote jobs at the requester. Each included preparing the source,
upload, extraction, execution, packaging, return and file verification.
For example, worker A spent 3.03 seconds building Vite on a clean output
tree. Sending took 0.16 seconds and receiving took 0.03 seconds. Other
work included checking the returned files. Clean remote jobs opened a
new connection on the clock. The next two runs could reuse it. Tests ran
separately. I left the operating system page cache alone.

I looked for a remote range entirely below the local range with at least
three trials on each side. Only worker A with a prepared Vite project
cleared this threshold for all three states. The median saving was 0.85
to 1.10 seconds. Another half second of delay would erase the separation
between the fastest local clean build and the slowest remote one.

I repeated the prepared Vite experiment in five alternating pairs per
state. Before each remote job I waited for a fresh one-second CPU sample
over SSH. The median wait was 1.24 seconds. That exceeds the 1.10 seconds
saved on a clean build in the first series.

In this second series, a clean build took 8.29 seconds locally and 4.88
seconds on worker A including the check. Worker A won 14 of 15 pairs.
Only clean builds still had entirely separate ranges. In the lost pair
the requester took 9.00 seconds to pack the edit. The worker built it in
2.86 seconds. The network transfers took 0.044 seconds combined. Include
preparation and return when comparing machines.

### Empty workspaces

I timed first use with an empty workspace and offline dependencies.
The requester had its source and tools and unpacked the dependencies.
Workers had their base images. Their times include a fresh connection,
packing and sending the dependencies, execution and returning the files.
Each entry gives the median and range in seconds over three trials.

| Build | Requester | Worker A | Worker B |
| --- | ---: | ---: | ---: |
| Rust debug | 171.20 (109.67 to 195.36) | 100.15 (99.87 to 117.17) | 95.50 (81.73 to 95.60) |
| Rust release | 203.08 (173.84 to 212.22) | 215.25 (158.59 to 224.83) | 106.98 (99.37 to 133.67) |
| Vite | 20.52 (4.82 to 22.88) | 7.41 (6.70 to 8.60) | 9.44 (8.63 to 9.97) |
| TypeScript | 1.08 (1.06 to 1.44) | 5.08 (4.79 to 7.83) | 5.16 (5.08 to 5.30) |

Worker B beat every local result for both Rust profiles on first use.
The smallest margin exceeded 14 seconds for debug and 40 seconds for
release. The ranges overlapped when I reused the workspace. The caller
experienced storage stalls during some trials. The measurements cannot
isolate the effect of the machine from changes in load. Vite's first-use
ranges overlapped. Installing tools for the short TypeScript compile cost
more than running it locally.

### Compiler trials

I removed Cargo output before both sccache runs. The first started with
an empty compiler cache. The second reused it. I kept the second output
for the edit. Each cell is one run in seconds. The filled cache recorded
502 hits for debug and 509 for release. Linking and other work remained.

| Build and cache | Requester | Worker A | Worker B |
| --- | ---: | ---: | ---: |
| Rust debug, empty | 92.29 | 118.00 | 113.97 |
| Rust debug, filled | 68.96 | 42.03 | 41.33 |
| Rust debug, edit | 17.77 | 21.16 | 26.08 |
| Rust release, empty | 297.54 | 176.20 | 120.79 |
| Rust release, filled | 46.71 | 55.86 | 43.60 |
| Rust release, edit | 30.53 | 38.56 | 28.00 |

For distcc I kept Rust and linking on the requester. Worker A had the
same GCC version. Worker B did not. I sent 260 compatible C compiles
over SSH for every clean build. The unchanged builds and Rust edits sent
none. These are median seconds. The clock includes the compiler traffic.

| Build | Trials | Clean output | No change | One edit |
| --- | ---: | ---: | ---: | ---: |
| Rust debug | 3 | 106.64 | 0.57 | 6.59 |
| Rust release | 2 | 242.13 | 1.56 | 79.87 |

Neither tool applied to the JavaScript commands. The small cache samples
and the limited C work give little reason to route these builds by
compiler cache.

### Checking results

I ran project tests on a sample of the returned files. I mounted them
read-only in isolation and checked their hashes again after testing. I
skipped the TypeScript setup step that would rebuild the files locally.
The TypeScript suite passed 206 tests. Vite passed 143 unit tests with
one skipped, plus six browser tests. I ran the Rust update harness on
both workers' edited and unchanged output for both profiles. All eight
cases passed upgrade, rollback and rejection of a corrupt download. The
harness used the same build in both version slots. It cannot establish
compatibility between two releases.

The strongest candidate for opt-in remote work was a whole Rust build
on worker B with an empty workspace. Prepared Rust builds and the short
TypeScript compile should stay local. The prepared Vite result depends
on the time spent choosing a worker. The requester ran Rust 1.98.1.
The workers ran 1.100.1. A control using the same compiler on all three
machines also had different CPU limits and storage. These measurements
cannot predict performance on a different setup.

## Limits

I could not verify a day on the providers' usage pages. The historical
Claude gap exceeds 2% and remains unexplained. The Windows collector
passed fixtures in PowerShell on Linux. Native Windows files, counters
and transports remain unverified. One machine stayed offline. I tested
disconnects and recovery without unplugging a computer. I did not test
a live rollout, fresh agent discovery, job cancellation or an approval
service. Both jobs and configuration changes should start disabled.
