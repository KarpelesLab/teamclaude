import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOpenRouterReader, summarizeActivity } from '../src/openrouter.js';

// The OpenRouter page's data: the pure summary of the activity rows, and the
// reader that fetches balance and activity with a management key. The fetch is
// injected, so nothing here reaches openrouter.ai or an upstream proxy.

const DAY = 86_400_000;
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const yesterdayMs = (now) => Math.floor(now / DAY) * DAY - DAY;

const row = (over = {}) => ({
  date: isoDay(yesterdayMs(Date.now())), model: 'openai/gpt-4.1', model_permaslug: 'openai/gpt-4.1-2025-04-14',
  endpoint_id: 'e1', provider_name: 'OpenAI', usage: 1, byok_usage_inference: 0, requests: 2,
  prompt_tokens: 100, completion_tokens: 50, reasoning_tokens: 10, cached_tokens: 20, ...over,
});

test('rows are summed per model, sorted by cost, then requests, then name', () => {
  const now = Date.now();
  const d = isoDay(yesterdayMs(now));
  const { models, total } = summarizeActivity([
    row({ date: d, model: 'b/model', provider_name: 'Zed', usage: 1, requests: 1 }),
    row({ date: d, model: 'a/model', provider_name: 'Zed', usage: 1, requests: 1 }),
    row({ date: d, model: 'c/model', provider_name: 'Acme', usage: 1, requests: 9 }),
    row({ date: d, model: 'big/model', provider_name: 'B', usage: 5, requests: 1, byok_usage_inference: 0.5 }),
    row({ date: d, model: 'big/model', provider_name: 'A', usage: 2, requests: 3, byok_usage_inference: 0.25 }),
    row({ date: d, model: 'big/model', provider_name: 'A', usage: 0, requests: 0 }),
  ], now);
  assert.deepEqual(models.map((m) => m.model), ['big/model', 'c/model', 'a/model', 'b/model']);
  const big = models[0];
  assert.deepEqual(big.providers, ['A', 'B']);
  assert.equal(big.cost, 7);
  assert.equal(big.byokCost, 0.75);
  assert.equal(big.requests, 4);
  assert.equal(big.promptTokens, 300);
  assert.equal(big.completionTokens, 150);
  assert.equal(big.reasoningTokens, 30);
  assert.equal(big.cachedTokens, 60);
  assert.equal(total.cost, 10);
});

test('the day frame is 30 UTC days ending yesterday, zero-filled, and adds up to the total', () => {
  const now = Date.now();
  const y = yesterdayMs(now);
  const { days, total } = summarizeActivity([
    row({ date: isoDay(y), requests: 3, usage: 2 }),
    row({ date: isoDay(y - 10 * DAY) + 'T00:00:00Z', requests: 4, usage: 1 }),
  ], now);
  assert.equal(days.length, 30);
  assert.equal(days.at(-1).date, isoDay(y));
  assert.equal(days[0].date, isoDay(y - 29 * DAY));
  assert.deepEqual(days.map((x) => x.date), [...days.map((x) => x.date)].sort());
  assert.equal(days.at(-1).requests, 3);
  assert.equal(days.at(-1).tokens, 150, 'tokens are prompt plus completion, not reasoning or cached again');
  assert.equal(days.find((x) => x.date === isoDay(y - 5 * DAY)).requests, 0);
  assert.equal(days.reduce((s, x) => s + x.requests, 0), total.requests);
  assert.equal(days.reduce((s, x) => s + x.cost, 0), total.cost);
});

test('a row outside the frame widens it so the days still sum to the total', () => {
  const now = Date.now();
  const y = yesterdayMs(now);
  const { days, total } = summarizeActivity([
    row({ date: isoDay(y - 40 * DAY), requests: 5 }),
    row({ date: isoDay(y + 2 * DAY), requests: 7 }),
  ], now);
  assert.equal(days[0].date, isoDay(y - 40 * DAY));
  assert.equal(days.at(-1).date, isoDay(y + 2 * DAY));
  assert.equal(days.length, 43);
  assert.equal(days.reduce((s, x) => s + x.requests, 0), total.requests);
  assert.equal(total.requests, 12);
});

test('malformed rows and numbers are skipped or counted as zero', () => {
  const now = Date.now();
  const { models, total, days } = summarizeActivity([
    null, 'x', {}, row({ date: 'yesterday' }), row({ date: undefined }), row({ date: '2025-13-45' }),
    row({ requests: -4, usage: NaN, prompt_tokens: '12', completion_tokens: Infinity, byok_usage_inference: null, reasoning_tokens: 3, cached_tokens: 1 }),
    row({ model: undefined, requests: 1, usage: 0, prompt_tokens: 0, completion_tokens: 0, reasoning_tokens: 0, cached_tokens: 0 }),
  ], now);
  assert.equal(models.length, 2);
  assert.equal(models.find((m) => m.model === 'openai/gpt-4.1-2025-04-14').requests, 1, 'falls back to the permaslug');
  assert.equal(total.requests, 1);
  assert.equal(total.promptTokens, 0);
  assert.equal(total.cost, 0);
  assert.equal(total.reasoningTokens, 3);
  assert.equal(days.length, 30);
  assert.deepEqual(summarizeActivity('nope', now).models, []);
});

test('names that reach the page lose control characters and are bounded', () => {
  const { models } = summarizeActivity([
    row({ model: 'evil\x1b[31m/model\n', provider_name: 'P‮x' + 'y'.repeat(500) }),
  ], Date.now());
  assert.equal(models[0].model, 'evil /model');
  assert.ok(models[0].providers[0].length <= 120);
  assert.ok(!/[\x00-\x1f‮]/.test(models[0].providers[0]));
});

// --- the reader ---

const json = (status, body) => ({ ok: status >= 200 && status < 300, status, headers: { get: () => null }, json: async () => body });
const goodFetch = (calls = []) => async (url, opts) => {
  calls.push({ url, auth: opts?.headers?.Authorization });
  if (url.endsWith('/credits')) return json(200, { data: { total_credits: 25, total_usage: 10.5 } });
  return json(200, { data: [row({ requests: 6 })] });
};

test('without a key nothing is fetched', async () => {
  const calls = [];
  const reader = createOpenRouterReader({ fetchImpl: goodFetch(calls) });
  for (const key of [undefined, null, '']) assert.deepEqual(await reader.read(key), { configured: false });
  assert.equal(calls.length, 0);
});

test('both endpoints are read with the key as a bearer token, and remaining is purchased minus used', async () => {
  const calls = [];
  const before = Date.now();
  const stats = await createOpenRouterReader({ fetchImpl: goodFetch(calls) }).read('sk-or-test');
  assert.deepEqual(calls.map((c) => c.url).sort(), ['https://openrouter.ai/api/v1/activity', 'https://openrouter.ai/api/v1/credits']);
  assert.ok(calls.every((c) => c.auth === 'Bearer sk-or-test'));
  assert.equal(stats.configured, true);
  assert.ok(stats.at >= before && stats.at <= Date.now());
  assert.deepEqual(stats.credits, { purchased: 25, used: 10.5, remaining: 14.5 });
  assert.equal(stats.activity.total.requests, 6);
  assert.equal(stats.activity.days.length, 30);
});

test('401 and 403 become plain messages with their status', async () => {
  for (const [status, text] of [[401, /did not accept this key/], [403, /only to a management key/]]) {
    const stats = await createOpenRouterReader({
      fetchImpl: async () => json(status, { error: { code: status, message: 'Only management keys can perform this operation' } }),
    }).read('k');
    for (const part of [stats.credits, stats.activity]) {
      assert.equal(part.status, status);
      assert.match(part.error, text);
      assert.ok(!part.error.includes('Only management keys can perform'), 'the page shows our words, not the raw reply');
    }
  }
});

test('other statuses carry the reply message; network errors say OpenRouter was not reached', async () => {
  const http = await createOpenRouterReader({ fetchImpl: async () => json(502, { error: { message: 'bad\ngateway' } }) }).read('k');
  assert.deepEqual(http.credits, { status: 502, error: 'OpenRouter answered HTTP 502: bad gateway' });
  const bare = await createOpenRouterReader({ fetchImpl: async () => json(500, null) }).read('k');
  assert.deepEqual(bare.credits, { status: 500, error: 'OpenRouter answered HTTP 500' });
  const net = await createOpenRouterReader({ fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); } }).read('k');
  assert.deepEqual(net.activity, { status: null, error: 'Could not reach OpenRouter: connect ECONNREFUSED' });
});

test('a 200 reply of the wrong shape is reported, and the other endpoint is kept', async () => {
  const stats = await createOpenRouterReader({
    fetchImpl: async (url) => (url.endsWith('/credits') ? json(200, { data: { total_credits: 'lots' } }) : json(200, { data: [row({ requests: 2 })] })),
  }).read('k');
  assert.deepEqual(stats.credits, { status: 200, error: 'OpenRouter sent a reply this version does not understand.' });
  assert.equal(stats.activity.total.requests, 2);
  const flipped = await createOpenRouterReader({
    fetchImpl: async (url) => (url.endsWith('/credits') ? json(200, { data: { total_credits: 3, total_usage: 1 } }) : json(200, { data: { not: 'a list' } })),
  }).read('k');
  assert.equal(flipped.credits.remaining, 2);
  assert.match(flipped.activity.error, /does not understand/);
});

test('one endpoint failing keeps the other', async () => {
  const stats = await createOpenRouterReader({
    fetchImpl: async (url) => (url.endsWith('/activity') ? json(403, {}) : json(200, { data: { total_credits: 4, total_usage: 1 } })),
  }).read('k');
  assert.equal(stats.credits.remaining, 3);
  assert.equal(stats.activity.status, 403);
});

test('a result, failures included, is reused until the key changes or the time is up', async () => {
  const calls = [];
  const failing = async (url) => { calls.push(url); return json(401, {}); };
  const reader = createOpenRouterReader({ fetchImpl: failing, ttlMs: 60_000 });
  const [a, b] = await Promise.all([reader.read('k1'), reader.read('k1')]);
  assert.equal(a, b, 'one in-flight result is shared');
  await reader.read('k1');
  assert.equal(calls.length, 2, 'two endpoints, once');
  await reader.read('k2');
  assert.equal(calls.length, 4, 'a different key fetches afresh');

  const expiring = createOpenRouterReader({ fetchImpl: goodFetch(calls), ttlMs: 0 });
  const before = calls.length;
  await expiring.read('k1');
  await expiring.read('k1');
  assert.equal(calls.length - before, 4, 'a zero ttl never reuses');
});
