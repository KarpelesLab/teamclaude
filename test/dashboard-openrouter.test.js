import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openRouterView, orDayLabel, openRouterKeyRequest } from '../src/dashboard.js';

// A reply shaped like GET /teamclaude/openrouter's, with `days` days at $1
// each and the two models below.
function reply({ credits = { purchased: 100, used: 40, remaining: 60 }, days = 30, models } = {}) {
  const list = models ?? [
    { model: 'anthropic/claude-sonnet-4.5', providers: ['Amazon Bedrock', 'Anthropic'], requests: 30, promptTokens: 800_000, completionTokens: 150_000, reasoningTokens: 10_000, cachedTokens: 400_000, cost: 24, byokCost: 0 },
    { model: 'openai/gpt-5', providers: ['OpenAI'], requests: 10, promptTokens: 200_000, completionTokens: 50_000, reasoningTokens: 0, cachedTokens: 100_000, cost: 6, byokCost: 0 },
  ];
  const sum = (/** @type {string} */ k) => list.reduce((n, m) => n + m[k], 0);
  return {
    configured: true,
    at: Date.now(),
    credits,
    activity: {
      days: Array.from({ length: days }, (_, i) => ({ date: `2026-11-${String(i + 1).padStart(2, '0')}`, requests: 1, tokens: 1, cost: sum('cost') / days })),
      models: list,
      total: { requests: sum('requests'), promptTokens: sum('promptTokens'), completionTokens: sum('completionTokens'), reasoningTokens: sum('reasoningTokens'), cachedTokens: sum('cachedTokens'), cost: sum('cost'), byokCost: sum('byokCost') },
    },
  };
}

test('openRouterView: the balance, the spend, the requests and the tokens, each with its note', () => {
  const v = openRouterView(reply());
  assert.deepEqual(v.errors, []);
  assert.equal(v.keyRefused, false);
  assert.deepEqual(v.tiles.map(t => [t.name, t.value, t.note]), [
    // $30 over 30 days is $1 a day, so $60 lasts 60 days.
    ['Balance left', '$60.00', '$40.00 used of $100.00 · about 60 days at your recent pace'],
    ['Spent, 30 days', '$30.00', '$1.00 a day on average'],
    ['Requests, 30 days', '40', '2 models · 3 providers'],
    ['Tokens, 30 days', '1.20M', '1.00M in (50% cached) · 200k out'],
  ]);
  assert.equal(v.tiles[0].tone, 'ok');
  assert.equal(v.tiles[0].fill, 0.6);
});

test('openRouterView: the balance turns amber, then red, as the days it lasts run short', () => {
  const at = (/** @type {number} */ remaining) => openRouterView(reply({ credits: { purchased: 100, used: 100 - remaining, remaining } })).tiles[0];
  assert.equal(at(10).tone, 'warn');
  assert.match(at(10).note, /about 10 days at your recent pace$/);
  assert.equal(at(2).tone, 'bad');
  assert.equal(at(0).tone, 'bad');
  assert.match(at(0).note, /out of credits$/);
  // Overdrawn reads as a negative amount, never as $0.
  assert.equal(at(-1.5).value, '-$1.50');
});

test('openRouterView: a quiet month says so rather than inventing a runway', () => {
  const quiet = reply({ models: [] });
  const v = openRouterView(quiet);
  assert.match(v.tiles[0].note, /nothing spent lately$/);
  assert.equal(v.tiles[0].tone, 'ok');
  assert.equal(v.chart.peak, null);
  assert.deepEqual(v.models, []);
});

test('openRouterView: a refused key is one message, and nothing reads as zero', () => {
  const error = 'This key cannot read account stats.';
  const v = openRouterView({ configured: true, at: Date.now(), credits: { error, status: 403 }, activity: { error, status: 403 } });
  assert.equal(v.keyRefused, true);
  assert.deepEqual(v.errors, [error]);
  assert.deepEqual(v.tiles.map(t => t.value), ['—', '—', '—', '—']);
  assert.equal(v.chart, null);
  assert.deepEqual(v.models, []);
});

test('openRouterView: one half failing keeps the other, and the balance claims no pace it cannot know', () => {
  const r = reply();
  r.activity = { error: 'OpenRouter answered HTTP 502', status: 502 };
  const v = openRouterView(r);
  assert.equal(v.keyRefused, false);
  assert.deepEqual(v.errors, ['OpenRouter answered HTTP 502']);
  assert.equal(v.tiles[0].value, '$60.00');
  assert.equal(v.tiles[0].note, '$40.00 used of $100.00');
  assert.deepEqual(v.tiles.slice(1).map(t => t.value), ['—', '—', '—']);
});

test('openRouterView: model rows split the author from the name and give each its share of the spend', () => {
  const v = openRouterView(reply());
  assert.deepEqual(v.models[0], {
    author: 'anthropic/', name: 'claude-sonnet-4.5', providers: 'via Amazon Bedrock, Anthropic',
    requests: '30', input: '800k', output: '150k', cost: '$24.00', share: 0.8,
  });
  assert.equal(v.models[1].share, 0.2);
});

test('orDayLabel reads the date in UTC, whatever zone the browser is in', () => {
  assert.equal(orDayLabel('2026-11-23'), 'Nov 23');
  assert.equal(orDayLabel('2026-11-23', true), 'Mon, Nov 23');
});

test('openRouterKeyRequest posts the key with the proxy key', () => {
  const r = openRouterKeyRequest('sk-or-v1-x', 'tc-k');
  assert.equal(r.url, '/teamclaude/openrouter-key');
  assert.equal(r.init.method, 'POST');
  assert.equal(r.init.headers['x-api-key'], 'tc-k');
  assert.deepEqual(JSON.parse(r.init.body), { key: 'sk-or-v1-x' });
});
