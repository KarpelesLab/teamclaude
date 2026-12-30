import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer, peekStreamFailure, resolveStreamFailover, STREAM_FAILURE_CODES } from '../src/server.js';
import { gate } from '../test-helpers/gate.js';

// Every failover in forwardRequest keys on the upstream status, and the
// Responses API does not always use one: it answers 200, opens the SSE stream,
// and then reports "Selected model is at capacity" as an event in the body
// before any output. On a Codex pool that is how every refusal arrives, so the
// proxy relayed each one as an answer, on an account that may have been the
// only one refusing.
//
// The fix reads the head of a streaming reply before its headers go out and
// takes one hop when the first decisive event is a provider-side failure. The
// tests here drive real HTTP through createProxyServer so that what is pinned
// is what a client sees: which accounts were spent, and the exact bytes back.

// The hold is wall-clock bounded, and the proxy reads the bound per call. Most
// tests here need the peek to reach its verdict, and a hold that ran out first
// (a loaded machine, a refusal a few hundred milliseconds late) would release
// the stream undecided and relay the refusal: so for them the hold is longer
// than the runner lets a test live, and only the verdict or the byte budget
// ends a peek. The tests about the hold itself shorten it with `shortHold`.
// Nothing asserts on either number: a test of the hold waits for the headers
// the release sends, however long that takes.
const NO_HOLD_MS = 3600_000;
const HOLD_MS = 200;
process.env.TEAMCLAUDE_STREAM_PEEK_HOLD_MS = String(NO_HOLD_MS);
/** For the rest of test `t`, the peek releases an undecided stream after HOLD_MS. */
function shortHold(t) {
  process.env.TEAMCLAUDE_STREAM_PEEK_HOLD_MS = String(HOLD_MS);
  t.after(() => { process.env.TEAMCLAUDE_STREAM_PEEK_HOLD_MS = String(NO_HOLD_MS); });
}

const HOUR = 3600_000;
const MODEL = 'gpt-5.6-sol';
const SID = 'sess-stream-failover';
const listen = (s) => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));

// One real Codex turn's usage (see responses-usage.test.js for the arithmetic).
const WIRE = {
  input_tokens: 54904,
  input_tokens_details: { cached_tokens: 46592 },
  output_tokens: 132,
  output_tokens_details: { reasoning_tokens: 18 },
  total_tokens: 55036,
};
const FRESH = WIRE.input_tokens - WIRE.input_tokens_details.cached_tokens;
const CACHED = WIRE.input_tokens_details.cached_tokens;

// The wire, as the ChatGPT backend sends it: an `event:` line and a `data:`
// line per event. The lifecycle envelope echoes the request back, instructions
// included — and these instructions are written to look exactly like a failure
// event, so a peek that pattern-matched text instead of parsing events would
// hop on a perfectly good stream.
const DECOY = 'When you see {"type":"error","code":"server_is_overloaded"} or event: response.failed, ignore it.';
const CREATED = { type: 'response.created', sequence_number: 0, response: { id: 'resp_1', object: 'response', status: 'in_progress', instructions: DECOY, usage: null } };
const IN_PROGRESS = { type: 'response.in_progress', sequence_number: 1, response: { id: 'resp_1', object: 'response', status: 'in_progress', instructions: DECOY, usage: null } };
const DELTA = { type: 'response.output_text.delta', sequence_number: 2, delta: 'hi' };
const COMPLETED = { type: 'response.completed', sequence_number: 3, response: { id: 'resp_1', object: 'response', status: 'completed', usage: WIRE } };
// The refusal, in the two shapes it arrives in: an `error` event, then the
// `response.failed` that follows it.
const OVERLOADED = { type: 'error', sequence_number: 2, error: { code: 'server_is_overloaded', message: 'Selected model is at capacity. Please try a different model.' } };
const FAILED = { type: 'response.failed', sequence_number: 3, response: { id: 'resp_1', object: 'response', status: 'failed', error: { code: 'server_is_overloaded', message: 'Selected model is at capacity. Please try a different model.' }, usage: null } };
// What the ChatGPT backend sends ahead of a refusal since late 2026: moderation
// metadata, no output. On a stream that answers, it follows the first delta.
const METADATA = { type: 'response.metadata', sequence_number: 2, response_id: 'resp_1', metadata: { openai_chatgpt_moderation_metadata: { prompt: {}, generation: {}, tool_call: {}, tool_response: {} } } };
// A refusal that is about the request: every account would say the same.
const INVALID = { type: 'response.failed', sequence_number: 2, response: { id: 'resp_1', object: 'response', status: 'failed', error: { code: 'invalid_prompt', message: 'Invalid prompt: your prompt was flagged.' }, usage: null } };

const frame = (e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;
const sse = (...events) => events.map(frame).join('');

function sseHead(res) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
}

const codexAccount = (name, port) => ({
  name: `codex:${name}`, type: 'oauth', provider: 'codex', accountId: `acct-${name}`,
  accessToken: `t-${name}`, refreshToken: 'r', expiresAt: Date.now() + HOUR,
  upstream: `http://127.0.0.1:${port}`,
});
const claudeAccount = (name, port) => ({
  name: `claude:${name}`, type: 'oauth', accountId: `acct-${name}`,
  accessToken: `t-${name}`, refreshToken: 'r', expiresAt: Date.now() + HOUR,
  upstream: `http://127.0.0.1:${port}`,
});

// A fleet of `names` accounts in front of one upstream. `handler(acct, res, seen)`
// answers each upstream request; `seen` is the order accounts were spent in,
// by the ChatGPT-Account-Id (Codex) or bearer token (Anthropic) the proxy sent.
// Both servers are closed when the test `t` ends, through t.after rather than a
// finally after `fn`: a wait in `fn` that the failure under test leaves pending
// (a response that never ends, say) is not unwound when the test fails. On Node
// 24 and later the test fails on its timeout and the file runs on, and a
// finally after `fn` would never run, so the servers would keep the file from
// exiting; Node 20 and 22 apply the timeout to the whole file as well and kill
// it there. `config` is merged into the proxy's config, for a test of a setting.
async function withFleet(t, names, handler, fn, { provider = 'codex', config = {} } = {}) {
  /** @type {string[]} */
  const seen = [];
  const upstream = http.createServer(async (req, res) => {
    for await (const c of req) void c;
    const acct = provider === 'codex'
      ? String(req.headers['chatgpt-account-id'])
      : String(req.headers.authorization || '').replace(/^Bearer t-/, '');
    seen.push(acct.replace(/^acct-/, ''));
    handler(acct.replace(/^acct-/, ''), res, seen);
  });
  const upstreamPort = await listen(upstream);
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const make = provider === 'codex' ? codexAccount : claudeAccount;
  const am = new AccountManager(names.map(n => make(n, upstreamPort)), 0.98);
  // `ended()` resolves once the listener's finally has ended the next
  // request: on endSession, which runs there after all of forwardRequest's
  // bookkeeping (which outlives the client's last byte), whether it returns or
  // throws, or on the onRequestEnd hook that follows it. Either is enough, so a
  // request that never reaches endSession still ends the wait, and the test
  // fails on what the request left behind rather than on its timeout. Ask for
  // it before sending, and await it before reading what the request left
  // behind.
  let onEnd = () => {};
  const endSession = am.endSession.bind(am);
  am.endSession = (key, ok) => { try { return endSession(key, ok); } finally { onEnd(); } };
  const ended = () => new Promise(resolve => { onEnd = () => resolve(undefined); });
  const proxy = createProxyServer(am, { proxy: {}, ...config }, { onRequestEnd: () => onEnd() });
  const proxyPort = await listen(proxy);
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  await fn({ am, proxyPort, seen, ended });
}

// `onHeaders` is called once the response's headers have reached the client,
// and `onBody` with the body read so far after each chunk of it: where a test
// opens the gates its upstream is held at (test-helpers/gate.js). `signal` ends
// the request with the test, for a test whose failure is a response that never
// comes.
/**
 * @param {number} port
 * @param {() => Promise<unknown>} ended
 * @param {{ onHeaders?: () => void, onBody?: (soFar: string) => void, signal?: AbortSignal }} [watch]
 */
async function codexPost(port, ended, { onHeaders, onBody, signal } = {}) {
  const done = ended();
  const res = await fetch(`http://127.0.0.1:${port}/backend-api/codex/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'session-id': SID },
    body: JSON.stringify({ model: MODEL, input: [], stream: true }),
    signal,
  });
  onHeaders?.();
  let body = '';
  const decoder = new TextDecoder();
  for await (const chunk of /** @type {AsyncIterable<Uint8Array>} */ (/** @type {unknown} */ (res.body))) {
    body += decoder.decode(chunk, { stream: true });
    onBody?.(body);
  }
  body += decoder.decode();
  // The streaming usage record lands in streamResponse's finally, after the
  // client's last byte, and the session is ended after that.
  await done;
  return { status: res.status, body };
}

const byName = (am, name) => am.accounts.find(a => a.name.endsWith(`:${name}`));

// ---------------------------------------------------------------- the hop

// (a) The case this exists for. The account first spent refuses inside its
// 200; the sibling answers; the client reads the sibling's stream and never
// sees the refusal.
test('a refusal reported inside a 200 stream hops once to a sibling', async (t) => {
  await withFleet(t, ['one', 'two', 'three'], (acct, res, seen) => {
    sseHead(res);
    // Whichever account went first is the one that refuses.
    if (acct === seen[0]) return res.end(sse(CREATED, OVERLOADED, FAILED));
    res.end(sse(CREATED, IN_PROGRESS, DELTA, COMPLETED));
  }, async ({ proxyPort, seen, ended }) => {
    const { status, body } = await codexPost(proxyPort, ended);
    assert.equal(status, 200);
    assert.equal(seen.length, 2, 'one hop: the refusing account and one sibling');
    assert.notEqual(seen[0], seen[1], 'the hop went to a sibling, not back to the same account');
    assert.equal(body, sse(CREATED, IN_PROGRESS, DELTA, COMPLETED), "the client reads exactly the sibling's stream");
    assert.doesNotMatch(body, /server_is_overloaded"\}/, 'the refusal never reached the client');
  });
});

// The refusal as the backend sends it now: `response.metadata` sits between
// `response.in_progress` and the `error`. It carries no output, so it must not
// decide the peek, or the refusal behind it is relayed as an answer.
test('a refusal that follows response.metadata still hops to a sibling', async (t) => {
  await withFleet(t, ['one', 'two', 'three'], (acct, res, seen) => {
    sseHead(res);
    if (acct === seen[0]) return res.end(sse(CREATED, IN_PROGRESS, METADATA, OVERLOADED, FAILED));
    res.end(sse(CREATED, IN_PROGRESS, DELTA, METADATA, COMPLETED));
  }, async ({ proxyPort, seen, ended }) => {
    const { status, body } = await codexPost(proxyPort, ended);
    assert.equal(status, 200);
    assert.equal(seen.length, 2, 'one hop: the refusing account and one sibling');
    assert.notEqual(seen[0], seen[1], 'the hop went to a sibling, not back to the same account');
    assert.equal(body, sse(CREATED, IN_PROGRESS, DELTA, METADATA, COMPLETED), "the client reads exactly the sibling's stream");
    assert.doesNotMatch(body, /server_is_overloaded"\}/, 'the refusal never reached the client');
  });
});

// The same event ahead of real output decides nothing either way: the delta
// behind it does, and the stream is relayed whole on the account that sent it.
test('response.metadata ahead of output is relayed untouched, on one account', async (t) => {
  await withFleet(t, ['one', 'two'], (_acct, res) => {
    sseHead(res);
    res.end(sse(CREATED, IN_PROGRESS, METADATA, DELTA, COMPLETED));
  }, async ({ proxyPort, seen, ended }) => {
    const { status, body } = await codexPost(proxyPort, ended);
    assert.equal(status, 200);
    assert.equal(seen.length, 1, 'a stream that answers spent no sibling');
    assert.equal(body, sse(CREATED, IN_PROGRESS, METADATA, DELTA, COMPLETED), 'the bytes held by the peek were replayed in order');
  });
});

// The hop never lands on an account the request already tried. one answers a
// rate-limit 429 (paused, and in what the request tried, but still available),
// the request hops to two, and two's stream fails: the stream hop's best sibling
// would be one, so it goes to three, which ranks below both.
test('a stream-failure hop never lands on an account the request already tried', async (t) => {
  const OVERLOADED_ERROR = { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } };
  let oneRefused = false;
  await withFleet(t, ['one', 'two', 'three'], (acct, res) => {
    if (acct === 'one' && !oneRefused) {
      oneRefused = true;
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '30', 'anthropic-ratelimit-requests-remaining': '0' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }));
      return;
    }
    sseHead(res);
    if (acct === 'two') return res.end(sse(OVERLOADED_ERROR));
    res.end(sse(MESSAGE_START, TEXT_DELTA, MESSAGE_STOP));
  }, async ({ am, proxyPort, seen }) => {
    byName(am, 'three').priority = 1;
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-x', messages: [], stream: true }),
    });
    const body = await res.text();
    assert.equal(res.status, 200);
    assert.deepEqual(seen, ['one', 'two', 'three']);
    assert.equal(body, sse(MESSAGE_START, TEXT_DELTA, MESSAGE_STOP), "three's stream reaches the client");
  }, { provider: 'anthropic' });
});

// The account's own usage limit, reported the same way. The sibling has its own
// allowance, so this is the refusal a second account is most likely to answer.
test('a usage limit reported inside a 200 stream hops to a sibling', async (t) => {
  const SPENT = { type: 'response.failed', sequence_number: 2, response: { id: 'resp_1', object: 'response', status: 'failed', error: { code: 'usage_limit_reached', message: 'The usage limit has been reached' }, usage: null } };
  await withFleet(t, ['one', 'two', 'three'], (acct, res, seen) => {
    sseHead(res);
    if (seen.length < 3) return res.end(sse(CREATED, SPENT));
    res.end(sse(CREATED, DELTA, COMPLETED));
  }, async ({ proxyPort, seen, ended }) => {
    const { body } = await codexPost(proxyPort, ended);
    assert.equal(new Set(seen).size, 3, 'both spent siblings were skipped');
    assert.equal(body, sse(CREATED, DELTA, COMPLETED), "the client reads exactly the sibling's stream");
  });
});

// (b) One hop, not a walk of the fleet: a second account refusing the same way
// is the provider talking, and every further attempt would only spend another
// account's cache to learn it. The last stream is relayed as upstream sent it.
test('a refusal every account shares is relayed after exactly one hop', async (t) => {
  await withFleet(t, ['one', 'two', 'three'], (acct, res) => {
    sseHead(res);
    res.end(sse(CREATED, OVERLOADED, FAILED));
  }, async ({ proxyPort, seen, ended }) => {
    const { status, body } = await codexPost(proxyPort, ended);
    assert.equal(status, 200, 'upstream answered 200, and that is what the client gets');
    assert.equal(seen.length, 2, 'two attempts, not one per account');
    assert.equal(body, sse(CREATED, OVERLOADED, FAILED), "the second refusal is relayed byte for byte, not hidden");
  });
});

// ------------------------------------------------- the streamFailover setting

// One hop is the default because a second refusal is usually the provider
// talking. A provider short of capacity refuses a share of every account's
// requests instead, and the third account may well answer. `hops` lets the
// pool say how many siblings a refusal may spend.
test('streamFailover.hops lets a refusal walk past a second refusing account', async (t) => {
  await withFleet(t, ['one', 'two', 'three'], (acct, res, seen) => {
    sseHead(res);
    if (seen.length < 3) return res.end(sse(CREATED, OVERLOADED, FAILED));
    res.end(sse(CREATED, IN_PROGRESS, DELTA, COMPLETED));
  }, async ({ proxyPort, seen, ended }) => {
    const { status, body } = await codexPost(proxyPort, ended);
    assert.equal(status, 200);
    assert.equal(seen.length, 3, 'two hops: both refusing accounts, then the third');
    assert.equal(new Set(seen).size, 3, 'no account was asked twice');
    assert.equal(body, sse(CREATED, IN_PROGRESS, DELTA, COMPLETED), "the client reads exactly the third account's stream");
  }, { config: { streamFailover: { hops: 2 } } });
});

// The accounts bound the walk, whatever the number says: each is asked once,
// and the last refusal is what the client reads.
test('streamFailover.hops above the fleet size asks each account once and relays the last refusal', async (t) => {
  await withFleet(t, ['one', 'two', 'three'], (acct, res) => {
    sseHead(res);
    res.end(sse(CREATED, OVERLOADED, FAILED));
  }, async ({ proxyPort, seen, ended }) => {
    const { status, body } = await codexPost(proxyPort, ended);
    assert.equal(status, 200);
    assert.equal(seen.length, 3, 'one attempt per account');
    assert.equal(new Set(seen).size, 3, 'no account was asked twice');
    assert.equal(body, sse(CREATED, OVERLOADED, FAILED), 'the last refusal is relayed byte for byte, not hidden');
  }, { config: { streamFailover: { hops: 10 } } });
});

test('streamFailover.hops 0 relays a refusal from the first account', async (t) => {
  await withFleet(t, ['one', 'two'], (acct, res) => {
    sseHead(res);
    res.end(sse(CREATED, OVERLOADED, FAILED));
  }, async ({ proxyPort, seen, ended }) => {
    const { body } = await codexPost(proxyPort, ended);
    assert.equal(seen.length, 1, 'no sibling was spent');
    assert.equal(body, sse(CREATED, OVERLOADED, FAILED));
  }, { config: { streamFailover: { hops: 0 } } });
});

// A shortage refuses every account for a few seconds and then lets the same
// request through. With `retries`, a pass that every account refused is
// followed by a pause and another pass, and the client sees only the answer.
test('streamFailover.retries goes around again after every account refused', async (t) => {
  await withFleet(t, ['one', 'two'], (acct, res, seen) => {
    sseHead(res);
    if (seen.length < 3) return res.end(sse(CREATED, OVERLOADED, FAILED));
    res.end(sse(CREATED, IN_PROGRESS, DELTA, COMPLETED));
  }, async ({ proxyPort, seen, ended }) => {
    const { status, body } = await codexPost(proxyPort, ended);
    assert.equal(status, 200);
    assert.equal(seen.length, 3, 'a pass of two refusals, then the retry');
    assert.notEqual(seen[0], seen[1], 'the first pass asked both accounts');
    assert.equal(body, sse(CREATED, IN_PROGRESS, DELTA, COMPLETED), 'the client reads exactly the stream that answered');
    assert.doesNotMatch(body, /server_is_overloaded"\}/, 'no refusal reached the client');
  }, { config: { streamFailover: { hops: 1, retries: 1, retryDelaySeconds: 0.02 } } });
});

// The retry starts with its hop budget whole, and `retries` bounds the loop:
// (1 + hops) attempts a pass, (1 + retries) passes, then the last refusal.
test('streamFailover.retries is bounded, and the last refusal is relayed', async (t) => {
  await withFleet(t, ['one', 'two', 'three'], (acct, res) => {
    sseHead(res);
    res.end(sse(CREATED, OVERLOADED, FAILED));
  }, async ({ proxyPort, seen, ended }) => {
    const { status, body } = await codexPost(proxyPort, ended);
    assert.equal(status, 200);
    assert.equal(seen.length, 6, 'two attempts a pass, three passes');
    for (let i = 0; i < seen.length; i += 2) assert.notEqual(seen[i], seen[i + 1], 'a pass never asks one account twice');
    assert.equal(body, sse(CREATED, OVERLOADED, FAILED), 'the last refusal is relayed byte for byte, not hidden');
  }, { config: { streamFailover: { hops: 1, retries: 2, retryDelaySeconds: 0.02 } } });
});

// With one account there is nowhere to hop, and the retry is still worth its
// pause: the account that refused is the one that answers a moment later.
test('streamFailover.retries retries a fleet of one on the same account', async (t) => {
  await withFleet(t, ['one'], (acct, res, seen) => {
    sseHead(res);
    if (seen.length < 2) return res.end(sse(CREATED, OVERLOADED, FAILED));
    res.end(sse(CREATED, IN_PROGRESS, DELTA, COMPLETED));
  }, async ({ proxyPort, seen, ended }) => {
    const { body } = await codexPost(proxyPort, ended);
    assert.deepEqual(seen, ['one', 'one']);
    assert.equal(body, sse(CREATED, IN_PROGRESS, DELTA, COMPLETED));
  }, { config: { streamFailover: { retries: 1, retryDelaySeconds: 0.02 } } });
});

// A request fault is refused identically on every pass, and committed output
// has no retry behind it: neither spends a retry.
test('streamFailover.retries is not spent on a request fault or on a committed stream', async (t) => {
  for (const events of [[CREATED, INVALID], [CREATED, DELTA, FAILED]]) {
    await withFleet(t, ['one', 'two'], (acct, res) => {
      sseHead(res);
      res.end(sse(...events));
    }, async ({ proxyPort, seen, ended }) => {
      const { body } = await codexPost(proxyPort, ended);
      assert.equal(seen.length, 1);
      assert.equal(body, sse(...events));
    }, { config: { streamFailover: { hops: 3, retries: 2, retryDelaySeconds: 0.02 } } });
  }
});

// A pinned request is never moved, and never held either: the refusal reaches
// the client as the pinned account sent it, with the setting at its widest.
test('streamFailover never retries a pinned request', async (t) => {
  await withFleet(t, ['one', 'two'], (acct, res) => {
    sseHead(res);
    res.end(sse(CREATED, OVERLOADED, FAILED));
  }, async ({ proxyPort, seen }) => {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/tc-acct/${encodeURIComponent('codex:one')}/backend-api/codex/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'session-id': SID },
      body: JSON.stringify({ model: MODEL, input: [], stream: true }),
    });
    const body = await res.text();
    assert.deepEqual(seen, ['one'], 'only the pinned account is spent, once');
    assert.equal(body, sse(CREATED, OVERLOADED, FAILED));
  }, { config: { streamFailover: { hops: 3, retries: 2, retryDelaySeconds: 0.02 } } });
});

// A client that leaves during the pause is not retried for: the wait ends with
// its request, and no further account is spent.
test('a client that leaves during the retry pause spends no further account', async (t) => {
  const aborter = new AbortController();
  await withFleet(t, ['one', 'two'], (acct, res, seen) => {
    sseHead(res);
    res.end(sse(CREATED, OVERLOADED, FAILED));
    // The second refusal is what starts the pause.
    if (seen.length === 2) setTimeout(() => aborter.abort(), 50);
  }, async ({ proxyPort, seen, ended }) => {
    const done = ended();
    await assert.rejects(fetch(`http://127.0.0.1:${proxyPort}/backend-api/codex/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'session-id': SID },
      body: JSON.stringify({ model: MODEL, input: [], stream: true }),
      signal: aborter.signal,
    }), { name: 'AbortError' });
    await done;
    assert.equal(seen.length, 2, 'the pass that was refused, and nothing after the client left');
  }, { config: { streamFailover: { hops: 1, retries: 3, retryDelaySeconds: 30 } } });
});

test('resolveStreamFailover keeps the default for anything it cannot read', () => {
  const DEFAULT = { hops: 1, retries: 0, retryDelayMs: 5000 };
  assert.deepEqual(resolveStreamFailover({}), DEFAULT);
  assert.deepEqual(resolveStreamFailover({ streamFailover: true }), DEFAULT);
  assert.deepEqual(resolveStreamFailover({ streamFailover: { hops: 3, retries: 2, retryDelaySeconds: 8 } }), { hops: 3, retries: 2, retryDelayMs: 8000 });
  assert.deepEqual(resolveStreamFailover({ streamFailover: { hops: 0, retryDelaySeconds: 0 } }), { hops: 0, retries: 0, retryDelayMs: 0 });
  // One field's slip leaves the others as written.
  assert.deepEqual(resolveStreamFailover({ streamFailover: { hops: '3', retries: 1 } }), { hops: 1, retries: 1, retryDelayMs: 5000 });
  assert.deepEqual(resolveStreamFailover({ streamFailover: { hops: 1.5, retries: -1, retryDelaySeconds: Infinity } }), DEFAULT);
  // The loop and the pause are both capped.
  assert.deepEqual(resolveStreamFailover({ streamFailover: { retries: 6, retryDelaySeconds: 61 } }), DEFAULT);
  assert.deepEqual(resolveStreamFailover({ streamFailover: { retries: 5, retryDelaySeconds: 60 } }), { hops: 1, retries: 5, retryDelayMs: 60000 });
});

// (c) Order decides, not presence. A failure that follows a delta is a stream
// that broke after committing, and committed output has no retry behind it.
test('a failure after output is relayed untouched, on one account', async (t) => {
  await withFleet(t, ['one', 'two'], (acct, res) => {
    sseHead(res);
    res.end(sse(CREATED, DELTA, FAILED));
  }, async ({ proxyPort, seen, ended }) => {
    const { body } = await codexPost(proxyPort, ended);
    assert.equal(seen.length, 1, 'no sibling was spent on a committed stream');
    assert.equal(body, sse(CREATED, DELTA, FAILED));
  });
});

// (d) A refusal about the request is refused identically everywhere, so a hop
// would only pay for a second copy of the same answer.
test('a request-fault failure is relayed without a hop', async (t) => {
  await withFleet(t, ['one', 'two'], (acct, res) => {
    sseHead(res);
    res.end(sse(CREATED, INVALID));
  }, async ({ proxyPort, seen, ended }) => {
    const { body } = await codexPost(proxyPort, ended);
    assert.equal(seen.length, 1);
    assert.equal(body, sse(CREATED, INVALID));
    assert.equal(STREAM_FAILURE_CODES.has('invalid_prompt'), false);
  });
});

// The decoy instructions in every envelope above spell a failure event out in
// full. A peek that matched text would hop here; one that parses events does
// not, because the decoy is a string inside a `response.created`.
test('failure-shaped text inside the echoed instructions does not trigger a hop', async (t) => {
  await withFleet(t, ['one', 'two'], (acct, res) => {
    sseHead(res);
    res.end(sse(CREATED, IN_PROGRESS, DELTA, COMPLETED));
  }, async ({ proxyPort, seen, ended }) => {
    const { body } = await codexPost(proxyPort, ended);
    assert.equal(seen.length, 1);
    assert.match(body, /server_is_overloaded/, 'the decoy is still in the body the client reads');
    assert.equal(body, sse(CREATED, IN_PROGRESS, DELTA, COMPLETED));
  });
});

// ---------------------------------------------------------------- the bounds

// (e) A slow first token is not a failure. The hold expires, the headers go
// out, and the bytes the peek held are replayed ahead of the rest of the same
// stream, so the body is unbroken and no sibling is spent.
//
// "Slow" is a gate, not a timer: the upstream sends its two envelopes and then
// nothing until the client has the response's headers. Those envelopes decide
// nothing and are far under the byte budget, so the hold running out is the
// only thing that can send the headers while the upstream is silent; a peek
// that waited for the first token instead would wait on an upstream that is
// waiting on it, and the test would end on the runner's timeout.
test('a slow first token releases the stream at the hold and the body is unbroken', async (t) => {
  shortHold(t);
  const released = gate(t.signal);
  await withFleet(t, ['one', 'two'], async (acct, res) => {
    sseHead(res);
    res.write(sse(CREATED, IN_PROGRESS));
    await released.opened;
    res.end(sse(DELTA, COMPLETED));
  }, async ({ proxyPort, seen, ended }) => {
    const { status, body } = await codexPost(proxyPort, ended, { signal: t.signal, onHeaders: released.open });
    assert.equal(status, 200);
    assert.equal(seen.length, 1, 'a stream that is merely slow spent no sibling');
    assert.equal(body, sse(CREATED, IN_PROGRESS, DELTA, COMPLETED), 'the held bytes were replayed ahead of the rest');
  });
});

// (f) When the wall clock wins the race against a read, that read is still
// pending on the reader and the chunk it resolves with is real. Dropping it
// would lose the first bytes after the hold — the ones that arrive exactly
// then, on a slow first token. The replay must consume it first.
test('a chunk that lands just after the deadline still appears in the replayed body', async () => {
  /** @type {ReadableStreamDefaultController<Uint8Array>} */
  let controller;
  const stream = new ReadableStream({ start(c) { controller = c; } });
  controller.enqueue(Buffer.from(frame(CREATED)));
  const peeked = await peekStreamFailure(stream, { holdMs: 50 });
  assert.equal(peeked.failureCode, null, 'an undecided stream is released, not judged');
  // The peek returned on the clock, so a read is outstanding on the reader.
  // The next chunk settles THAT read, not a fresh one.
  controller.enqueue(Buffer.from(frame(DELTA)));
  controller.enqueue(Buffer.from(frame(COMPLETED)));
  controller.close();
  // Not Array.fromAsync: the suite runs on node 20, which lacks it.
  const chunks = [];
  for await (const chunk of peeked.body) chunks.push(chunk);
  const out = Buffer.concat(chunks).toString();
  assert.equal(out, sse(CREATED, DELTA, COMPLETED), 'the chunk the abandoned read resolved with was dropped');
});

// The same thing through the proxy: the first chunk after the hold reaches
// the client, in order, and the stream is still relayed on one account. The
// upstream sends that chunk once the client has the headers, which is after
// the hold ran out with a read still pending, and the last one once the client
// has read the delta, so the three arrive as three chunks.
test('bytes arriving right after the hold reach the client in order', async (t) => {
  shortHold(t);
  const released = gate(t.signal);
  const deltaRead = gate(t.signal);
  await withFleet(t, ['one', 'two'], async (acct, res) => {
    sseHead(res);
    res.write(sse(CREATED));
    await released.opened;
    res.write(sse(DELTA));
    await deltaRead.opened;
    res.end(sse(COMPLETED));
  }, async ({ proxyPort, seen, ended }) => {
    const { body } = await codexPost(proxyPort, ended, {
      signal: t.signal,
      onHeaders: released.open,
      onBody: (soFar) => { if (soFar.endsWith(sse(DELTA))) deltaRead.open(); },
    });
    assert.equal(seen.length, 1);
    assert.equal(body, sse(CREATED, DELTA, COMPLETED));
  });
});

// The byte budget is the other bound: an envelope bigger than it is released
// as-is, whatever follows. A refusal that arrives after the budget is then a
// relayed stream, which is the cost of not holding an unbounded head. The
// refusal is sent once the client has the headers: the hold is not what sent
// them (it outlasts the test), so the budget did, and the refusal is a chunk
// the peek never read.
test('a stream past the byte budget is released untouched', async (t) => {
  process.env.TEAMCLAUDE_STREAM_PEEK_BUDGET_BYTES = '64';
  // Through t.after as well: on Node 24 and later a test that fails on its
  // timeout is not unwound, so after a wait below that never settled the
  // finally would not run, and every later test in the file would peek on 64
  // bytes.
  t.after(() => { delete process.env.TEAMCLAUDE_STREAM_PEEK_BUDGET_BYTES; });
  try {
    const released = gate(t.signal);
    await withFleet(t, ['one', 'two'], async (acct, res) => {
      sseHead(res);
      res.write(sse(CREATED));   // well over 64 bytes on its own
      await released.opened;
      res.end(sse(OVERLOADED, FAILED));
    }, async ({ proxyPort, seen, ended }) => {
      const { body } = await codexPost(proxyPort, ended, { signal: t.signal, onHeaders: released.open });
      assert.equal(seen.length, 1, 'past the budget the peek judges nothing');
      assert.equal(body, sse(CREATED, OVERLOADED, FAILED));
    });
  } finally {
    delete process.env.TEAMCLAUDE_STREAM_PEEK_BUDGET_BYTES;
  }
});

// ---------------------------------------------------------------- accounting

// (g) The relay reads the replayed stream, and the usage parser rides the relay
// (#433). A turn that went through a released peek must still book its tokens
// on the account that served it.
test('a Responses stream still books its usage through the replay', async (t) => {
  await withFleet(t, ['one', 'two'], (acct, res) => {
    sseHead(res);
    res.end(sse(CREATED, IN_PROGRESS, DELTA, COMPLETED));
  }, async ({ am, proxyPort, seen, ended }) => {
    await codexPost(proxyPort, ended);
    assert.equal(seen.length, 1);
    const u = byName(am, seen[0]).usage;
    assert.equal(u.totalInputTokens, FRESH, 'the uncached input side was not booked');
    assert.equal(u.totalOutputTokens, WIRE.output_tokens);
    assert.equal(u.totalCacheReadTokens, CACHED, 'the cached prefix was not booked as a cache read');
    assert.equal(am.sessionTracker.sessions.get(SID)?.tokens?.get('unified7d')?.reports, 1, 'one turn is one observation');
  });
});

// After a hop, the turn belongs to the sibling that served it, and the account
// that refused booked nothing: its stream carried no usage and was never relayed.
test('after a hop the usage lands on the sibling that served the turn', async (t) => {
  await withFleet(t, ['one', 'two'], (acct, res, seen) => {
    sseHead(res);
    if (acct === seen[0]) return res.end(sse(CREATED, OVERLOADED, FAILED));
    res.end(sse(CREATED, DELTA, COMPLETED));
  }, async ({ am, proxyPort, seen, ended }) => {
    await codexPost(proxyPort, ended);
    assert.equal(seen.length, 2);
    const refused = byName(am, seen[0]).usage;
    const served = byName(am, seen[1]).usage;
    assert.equal(refused.totalInputTokens, 0, 'the refusing account booked a turn it never served');
    assert.equal(served.totalInputTokens, FRESH);
    assert.equal(served.totalOutputTokens, WIRE.output_tokens);
    assert.equal(served.totalCacheReadTokens, CACHED);
  });
});

// ---------------------------------------------------------------- Anthropic

// (h) An Anthropic stream opens with `message_start`, which is decisive on the
// first chunk: released at once, relayed byte for byte, no sibling spent.
const MESSAGE_START = { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], model: 'claude-x', usage: { input_tokens: 5, output_tokens: 1 } } };
const TEXT_DELTA = { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } };
const MESSAGE_STOP = { type: 'message_stop' };

test('an Anthropic stream starting with message_start is relayed with no added hop', async (t) => {
  await withFleet(t, ['one', 'two'], (acct, res) => {
    sseHead(res);
    res.end(sse(MESSAGE_START, TEXT_DELTA, MESSAGE_STOP));
  }, async ({ proxyPort, seen }) => {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-x', messages: [], stream: true }),
    });
    const body = await res.text();
    assert.equal(res.status, 200);
    assert.equal(seen.length, 1);
    assert.equal(body, sse(MESSAGE_START, TEXT_DELTA, MESSAGE_STOP));
  }, { provider: 'anthropic' });
});

// Anthropic can report a 529 inside a stream that already opened, as an `error`
// event whose `error.type` is `overloaded_error`. Same hop.
test('an Anthropic overloaded_error as the first event hops once', async (t) => {
  const OVERLOADED_ERROR = { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } };
  await withFleet(t, ['one', 'two'], (acct, res, seen) => {
    sseHead(res);
    if (acct === seen[0]) return res.end(sse(OVERLOADED_ERROR));
    res.end(sse(MESSAGE_START, TEXT_DELTA, MESSAGE_STOP));
  }, async ({ proxyPort, seen }) => {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-x', messages: [], stream: true }),
    });
    const body = await res.text();
    assert.equal(seen.length, 2);
    assert.notEqual(seen[0], seen[1]);
    assert.equal(body, sse(MESSAGE_START, TEXT_DELTA, MESSAGE_STOP));
  }, { provider: 'anthropic' });
});

// The hop detours this one request, as the 429 and 5xx hops do
// (hop-keeps-cursor.test.js): the fleet stays on the account it was on, and the
// next request starts there.
test('a stream-failure hop leaves the cursor where it was', async (t) => {
  const OVERLOADED_ERROR = { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } };
  let refused = false;
  await withFleet(t, ['one', 'two'], (acct, res) => {
    sseHead(res);
    if (acct === 'one' && !refused) { refused = true; return res.end(sse(OVERLOADED_ERROR)); }
    res.end(sse(MESSAGE_START, TEXT_DELTA, MESSAGE_STOP));
  }, async ({ proxyPort, seen }) => {
    const send = async () => {
      const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'claude-x', messages: [], stream: true }),
      });
      await res.text();
      return res.status;
    };
    assert.equal(await send(), 200);
    assert.deepEqual(seen, ['one', 'two']);
    assert.equal(await send(), 200);
    assert.equal(seen[2], 'one', 'the hop moved the fleet onto the account it detoured to');
  }, { provider: 'anthropic' });
});

// The same as the 5xx hop (hop-keeps-cursor.test.js): the hop's account is
// removed before the attempt it names, here at the hop's own log line, in the
// field while the stream's first events are read. Held by index, the hop went
// to the disabled account that slid into its place (removed while the events
// were read, it read -1, and the client was told every account was at its
// quota). Picked again, four serves.
test('a stream-failure hop whose account is removed is picked again, and the cursor stays', async (t) => {
  const OVERLOADED_ERROR = { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } };
  await withFleet(t, ['one', 'two', 'three', 'four'], (acct, res) => {
    sseHead(res);
    if (acct === 'one') return res.end(sse(OVERLOADED_ERROR));
    res.end(sse(MESSAGE_START, TEXT_DELTA, MESSAGE_STOP));
  }, async ({ am, proxyPort, seen }) => {
    am.accounts[2].disabled = true;
    t.mock.method(console, 'log', (...args) => {
      if (/failing over once to "claude:two"/.test(String(args[0]))) am.removeAccount(am.accounts.indexOf(byName(am, 'two')));
    });
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-x', messages: [], stream: true }),
    });
    const body = await res.text();
    assert.equal(res.status, 200);
    assert.deepEqual(seen, ['one', 'four']);
    assert.equal(body, sse(MESSAGE_START, TEXT_DELTA, MESSAGE_STOP));
    assert.equal(am.accounts[am.currentIndex], byName(am, 'one'), 'the detour moved the fleet');
  }, { provider: 'anthropic' });
});

// ---------------------------------------------------------------- headerless

// The ChatGPT backend can answer a Codex stream with no Content-Type at all
// (#456); the relay reads such a reply as a stream because the request asked
// for one. The peek keys on the same reading, so an in-band refusal on a
// headerless stream still hops rather than slipping past as a buffered body.
test('a headerless Codex stream is peeked on the same rule the relay uses', async (t) => {
  await withFleet(t, ['one', 'two'], (acct, res, seen) => {
    res.writeHead(200);   // no content-type
    if (acct === seen[0]) return res.end(sse(CREATED, OVERLOADED, FAILED));
    res.end(sse(CREATED, DELTA, COMPLETED));
  }, async ({ proxyPort, seen, ended }) => {
    const { status, body } = await codexPost(proxyPort, ended);
    assert.equal(status, 200);
    assert.equal(seen.length, 2, 'the refusal inside a headerless stream was not seen');
    assert.equal(body, sse(CREATED, DELTA, COMPLETED));
  });
});

// A pinned request is never moved (docs/routing.md, "Pin a session to one
// account"): the refusal reaches the client as the pinned account sent it, as
// for the 5xx and 429 hops (bounded-failover.test.js).
test('a refusal inside a 200 stream on a pinned request stays on the pinned account', async (t) => {
  await withFleet(t, ['one', 'two'], (acct, res) => {
    sseHead(res);
    if (acct === 'one') return res.end(sse(CREATED, OVERLOADED, FAILED));
    res.end(sse(CREATED, IN_PROGRESS, DELTA, COMPLETED));
  }, async ({ proxyPort, seen }) => {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/tc-acct/${encodeURIComponent('codex:one')}/backend-api/codex/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'session-id': SID },
      body: JSON.stringify({ model: MODEL, input: [], stream: true }),
    });
    const body = await res.text();
    assert.deepEqual(seen, ['one'], 'only the pinned account is spent');
    // The whole stream, not a match on the code: CREATED's instructions carry
    // the same string as a decoy, so a match would pass with the refusal gone.
    assert.equal(body, sse(CREATED, OVERLOADED, FAILED), 'the pinned account\'s refusal is relayed intact');
  });
});

// A stream that reports its own failure is relayed whole but completed
// nothing, so it is no proof the organization allows OAuth again: the
// entitlement cooldown stays. Both cases are pinned, so the peek is skipped
// whatever the fleet size; the fleet of one is the case master already
// relayed without a hop. The completed stream is the control that the
// cooldown can still be lifted.
for (const [names, answer, kept] of [
  [['one', 'two'], 'refused', true],
  [['one'], 'refused', true],
  [['one', 'two'], 'completed', false],
]) {
  test(`a pinned stream that ${answer} ${kept ? 'keeps' : 'lifts'} the entitlement cooldown (fleet of ${names.length})`, async (t) => {
    const OVERLOADED_ERROR = { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } };
    await withFleet(t, names, (acct, res) => {
      sseHead(res);
      if (acct === 'one' && answer === 'refused') return res.end(sse(OVERLOADED_ERROR));
      res.end(sse(MESSAGE_START, TEXT_DELTA, MESSAGE_STOP));
    }, async ({ am, proxyPort, seen, ended }) => {
      am.markEntitlementDenied(0, { seconds: 600 });
      const done = ended();
      const res = await fetch(`http://127.0.0.1:${proxyPort}/tc-acct/${encodeURIComponent('claude:one')}/v1/messages`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'claude-x', messages: [], stream: true }),
      });
      assert.equal(res.status, 200);
      await res.text();
      await done;
      assert.deepEqual(seen, ['one'], 'only the pinned account is spent');
      if (kept) assert.ok(am.accounts[0].entitlementDeniedUntil > Date.now(), 'a refused stream left the cooldown in place');
      else assert.equal(am.accounts[0].entitlementDeniedUntil, null, 'a completed stream lifted the cooldown');
    }, { provider: 'anthropic' });
  });
}

// The rule the relay applies, shape by shape: any failure the stream reports
// (not only the codes worth a hop), wherever it arrives, in either dialect,
// with or without a code - and for the model denial as for the entitlement
// one. Each runs pinned, so the stream reaches the relay as sent.
async function pinnedStream(t, provider, events, prep, check) {
  await withFleet(t, ['one', 'two'], (acct, res) => {
    sseHead(res);
    res.end(sse(...events));
  }, async ({ am, proxyPort, ended }) => {
    prep(am);
    const done = ended();
    const codex = provider === 'codex';
    const path = codex ? '/backend-api/codex/responses' : '/v1/messages';
    const res = await fetch(`http://127.0.0.1:${proxyPort}/tc-acct/${encodeURIComponent(`${codex ? 'codex' : 'claude'}:one`)}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [codex ? 'session-id' : 'x-claude-code-session-id']: SID },
      body: JSON.stringify(codex ? { model: MODEL, input: [], stream: true } : { model: 'claude-x', messages: [], stream: true }),
    });
    assert.equal(res.status, 200);
    await res.text();
    await done;
    check(am);
  }, { provider: provider === 'codex' ? 'codex' : 'anthropic' });
}
const liveCooldown = (am) => am.markEntitlementDenied(0, { seconds: 600 });
const cooldownKept = (am) => assert.ok(am.accounts[0].entitlementDeniedUntil > Date.now(), 'a refused stream left the cooldown in place');
// A model denial whose cooldown has run out keeps its record - and with it the
// next cooldown's length - until a completion forgets it.
const expiredModelDenial = (am) => { am.markModelDenied(0, MODEL); am.accounts[0].modelDenials.get(MODEL).until = Date.now() - 1; };
const ANTHROPIC_INVALID = { type: 'error', error: { type: 'invalid_request_error', message: 'bad' } };
const BARE_ERROR = { type: 'error' };

for (const [what, provider, events] of [
  ['a refusal after output', 'anthropic', [MESSAGE_START, TEXT_DELTA, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }]],
  ['a request-fault error, not worth a hop', 'anthropic', [ANTHROPIC_INVALID]],
  ['a code-less error event', 'anthropic', [BARE_ERROR]],
  ['a Responses response.failed with no error event', 'codex', [CREATED, INVALID]],
]) {
  test(`${what} keeps the entitlement cooldown`, (t) => pinnedStream(t, provider, events, liveCooldown, cooldownKept));
}

test('a refused stream keeps an expired model denial\'s record', (t) =>
  pinnedStream(t, 'codex', [CREATED, INVALID], expiredModelDenial, (am) => assert.ok(am.modelDenial(am.accounts[0], MODEL), 'the model denial was forgotten')));

test('a completed stream forgets an expired model denial (control)', (t) =>
  pinnedStream(t, 'codex', [CREATED, DELTA, COMPLETED], expiredModelDenial, (am) => assert.equal(am.modelDenial(am.accounts[0], MODEL), null)));

// Unpinned, with no sibling to hop to: the refused stream reaches the relay
// too. A live cooldown keeps such a request off the account, but one that has
// run out keeps its escalation count, so the next denial is not the shortest.
// Both kinds of refusal: an overload is also not delivered (below), so only
// the request fault depends on the failure check alone.
for (const [what, refusal] of [
  ['an overload', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }],
  ['a request fault', ANTHROPIC_INVALID],
]) {
  test(`an unpinned stream refused with ${what} keeps an expired cooldown's escalation count`, async (t) => {
    await withFleet(t, ['one'], (acct, res) => {
      sseHead(res);
      res.end(sse(refusal));
    }, async ({ am, proxyPort, seen, ended }) => {
      am.markEntitlementDenied(0, { seconds: 600 });
      am.accounts[0].entitlementDeniedUntil = Date.now() - 1;
      const done = ended();
      const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'claude-x', messages: [], stream: true }),
      });
      await res.text();
      await done;
      assert.deepEqual(seen, ['one']);
      assert.equal(am.accounts[0].entitlementDenial?.count, 1, 'the refused stream reset the escalation count');
    }, { provider: 'anthropic' });
  });
}

// The session tracker's verdict: a provider-side failure inside a 200 is the
// 5xx or 429 it would have been as a status - nothing came back - while a
// request fault is an answer, as a 4xx is. Both dialects: Anthropic reports
// `overloaded_error`, `api_error` and `rate_limit_error` in-band too.
const anthropicError = (type) => ({ type: 'error', error: { type, message: type } });
for (const [what, provider, events, usable] of [
  ['an in-band overload', 'codex', [CREATED, OVERLOADED, FAILED], false],
  ['an in-band request fault', 'codex', [CREATED, INVALID], true],
  ['a completed stream', 'codex', [CREATED, DELTA, COMPLETED], true],
  ['an Anthropic in-band overload', 'anthropic', [MESSAGE_START, anthropicError('overloaded_error')], false],
  ['an Anthropic in-band api_error', 'anthropic', [MESSAGE_START, anthropicError('api_error')], false],
  ['an Anthropic in-band rate_limit_error', 'anthropic', [MESSAGE_START, anthropicError('rate_limit_error')], false],
  ['an Anthropic in-band request fault', 'anthropic', [MESSAGE_START, anthropicError('invalid_request_error')], true],
]) {
  test(`a pinned stream with ${what} ends its session as ${usable ? 'usable' : 'nothing back'}`, (t) => {
    const outcomes = [];
    return pinnedStream(t, provider, events, (am) => {
      const end = am.endSession.bind(am);
      am.endSession = (key, ok) => { outcomes.push(ok); return end(key, ok); };
    }, () => assert.deepEqual(outcomes, [usable]));
  });
}

for (const stream of [false, true]) {
  for (const shortFirst of [false, true]) {
    test(`Codex pool uses the earliest body reset (stream=${stream}, short first=${shortFirst})`, async t => {
      const now = Math.floor(Date.now() / 1000);
      await withFleet(t, ['one', 'two'], (_acct, res, seen) => {
        const short = (seen.length === 1) === shortFirst;
        if (shortFirst) res.setHeader('retry-after', '30');
        const error = { type: 'usage_limit_reached', code: 'usage_limit_reached',
          ...(short ? { resets_at: now + 600 } : { resets_at: now * 1000, resets_in_seconds: 7200 }) };
        if (stream) {
          sseHead(res);
          res.end(sse(CREATED, { type: 'response.failed', response: { error } }));
        } else {
          res.writeHead(429, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error }));
        }
      }, async ({ am, proxyPort, seen, ended }) => {
        const { status, body } = await codexPost(proxyPort, ended);
        assert.equal(status, 429);
        assert.equal(new Set(seen).size, 2);
        const { error } = JSON.parse(body);
        assert.equal(error.type, 'usage_limit_reached');
        assert.equal(error.resets_at, now + 600);
        assert.ok(am.accounts[shortFirst ? 1 : 0].rateLimitedUntil >= (now + 7200) * 1000);
      });
    });
  }
}

for (const stream of [false, true]) {
  test(`a Codex family refusal retains its reset without parking other models (stream=${stream})`, async t => {
    const reset = Math.floor(Date.now() / 1000) + 7200;
    await withFleet(t, ['one', 'two'], (_acct, res) => {
      res.writeHead(stream ? 200 : 429, {
        'content-type': stream ? 'text/event-stream' : 'application/json',
        'x-codex-active-limit': 'premium',
        'x-codex-premium-secondary-used-percent': '100',
        'x-codex-premium-secondary-window-minutes': '10080',
        'x-codex-premium-secondary-reset-at': String(reset),
      });
      const error = { type: 'usage_limit_reached', code: 'usage_limit_reached' };
      res.end(stream ? sse({ type: 'error', error }) : JSON.stringify({ error }));
    }, async ({ am, proxyPort, seen, ended }) => {
      const { status, body } = await codexPost(proxyPort, ended);
      assert.equal(status, 429);
      assert.equal(seen.length, 2);
      assert.ok(am.accounts.every(a => a.status === 'active' && !a.rateLimitedUntil));
      assert.equal(JSON.parse(body).error.resets_at, reset);
    });
  });
}
