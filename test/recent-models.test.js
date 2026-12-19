import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { renderDashboardHtml, inlineScripts, modelLabel, recentModelLabels, recentModelBadges, servingRows, fallbackRows } from '../src/dashboard.js';

const claudeAccount = (name) => ({ name, type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 });

test('updateQuota remembers the models an account served, per account', () => {
  const am = new AccountManager([claudeAccount('a'), claudeAccount('b')], 0.98);
  am.updateQuota(0, { 'anthropic-ratelimit-unified-7d-utilization': '0.1' }, 'claude-opus-5-5');
  am.updateQuota(0, { 'anthropic-ratelimit-unified-7d-utilization': '0.1' }, 'claude-haiku-4-5-20251001');
  const [a, b] = am.getStatus().accounts;
  assert.deepEqual(Object.keys(a.usage.recentModels).sort(), ['claude-haiku-4-5-20251001', 'claude-opus-5-5']);
  assert.equal(b.usage.recentModels, undefined);
});

test('a request without a model, or a hostile one, records nothing unsafe', () => {
  const am = new AccountManager([claudeAccount('a')], 0.98);
  am.updateQuota(0, {}, null);
  assert.equal(am.getStatus().accounts[0].usage.recentModels, undefined);
  am.updateQuota(0, {}, 'evil\x1b[2J\nmodel');
  assert.deepEqual(Object.keys(am.getStatus().accounts[0].usage.recentModels), ['evil model']);
});

test('the table is bounded to the most recently seen models', () => {
  const am = new AccountManager([claudeAccount('a')], 0.98);
  for (let i = 0; i < 50; i++) am.updateQuota(0, {}, `m${i}`);
  assert.equal(Object.keys(am.getStatus().accounts[0].usage.recentModels).length, 8);
});

test('modelLabel names models the way people say them', () => {
  assert.equal(modelLabel('claude-opus-5-5'), 'Opus 5.5');
  assert.equal(modelLabel('claude-opus-5-5[1m]'), 'Opus 5.5');
  assert.equal(modelLabel('claude-fable-5-1'), 'Fable 5.1');
  assert.equal(modelLabel('claude-sonnet-5'), 'Sonnet 5');
  assert.equal(modelLabel('claude-haiku-4-5-20251001'), 'Haiku 4.5');
  assert.equal(modelLabel('gpt-6.1-sol'), 'GPT 6.1 Sol');
  assert.equal(modelLabel('gpt-6.0-astra'), 'GPT 6.0 Astra');
  assert.equal(modelLabel('some-other-model'), 'some-other-model');
});

test('recentModelLabels: last 15 minutes, newest first, haiku only as a fallback', () => {
  const now = 1_000_000_000;
  const usage = { recentModels: {
    'claude-opus-5-5': now - 60_000,
    'claude-fable-5-1': now - 5_000,
    'claude-haiku-4-5-20251001': now - 1_000,
    'claude-sonnet-5': now - 16 * 60_000,
  } };
  assert.deepEqual(recentModelLabels(usage, now), ['Fable 5.1', 'Opus 5.5']);
  assert.deepEqual(recentModelLabels({ recentModels: { 'claude-haiku-4-5-20251001': now - 1_000 } }, now), ['Haiku 4.5']);
  assert.deepEqual(recentModelLabels({}, now), []);
  assert.deepEqual(recentModelLabels(undefined, now), []);
});

test('the page carries the model helpers it calls', () => {
  const script = inlineScripts(renderDashboardHtml()).join('\n');
  assert.match(script, /function modelLabel\(/);
  assert.match(script, /function recentModelLabels\(/);
  assert.match(script, /function recentModelBadges\(/);
  assert.match(script, /function servingRows\(/);
  assert.match(script, /function fallbackRows\(/);
});

test('a reply that refused the request does not count as serving its model', () => {
  const am = new AccountManager([claudeAccount('a')], 0.98);
  am.updateQuota(0, {}, 'claude-fable-5-2', 429);
  am.updateQuota(0, {}, 'claude-fable-5-2', 404);
  assert.equal(am.getStatus().accounts[0].usage.recentModels, undefined);
  am.updateQuota(0, {}, 'claude-opus-5-5', 200);
  assert.deepEqual(Object.keys(am.getStatus().accounts[0].usage.recentModels), ['claude-opus-5-5']);
});

test('a request modelFallback moved is remembered with the model it asked for', () => {
  const am = new AccountManager([claudeAccount('a')], 0.98);
  am.updateQuota(0, {}, 'claude-opus-5-5', 200, { movedFrom: 'claude-fable-5-2\x1b[2J' });
  am.updateQuota(0, {}, 'claude-haiku-5-5', 200, { movedFrom: null });
  am.updateQuota(0, {}, 'claude-sonnet-5-5', 200, { movedFrom: 'claude-sonnet-5-5' });
  const { usage } = am.getStatus().accounts[0];
  assert.deepEqual(Object.keys(usage.recentMoved), ['claude-opus-5-5']);
  // The asked-for name is the client's text: stripped like every rendered string.
  assert.match(usage.recentMoved['claude-opus-5-5'].from, /^claude-fable-5-2/);
  assert.doesNotMatch(usage.recentMoved['claude-opus-5-5'].from, /[\x00-\x1f]/);
  for (let i = 0; i < 50; i++) am.updateQuota(0, {}, `m${i}`, 200, { movedFrom: 'claude-fable-5-2' });
  assert.equal(Object.keys(am.getStatus().accounts[0].usage.recentMoved).length, 8);
});

test('recentModelBadges says which model each one stood in for', () => {
  const now = 1_000_000_000;
  const usage = {
    recentModels: { 'claude-opus-5-5': now - 60_000, 'claude-fable-5-2': now - 5_000 },
    recentMoved: { 'claude-opus-5-5': { from: 'claude-fable-5-2', at: now - 60_000 } },
  };
  assert.deepEqual(recentModelBadges(usage, now), [{ label: 'Fable 5.2', from: null }, { label: 'Opus 5.5', from: 'Fable 5.2' }]);
  // The move is older than the window though the model was served since: as asked.
  usage.recentMoved['claude-opus-5-5'].at = now - 16 * 60_000;
  assert.deepEqual(recentModelBadges(usage, now)[1], { label: 'Opus 5.5', from: null });
});

test('servingRows: one row per model, its accounts newest first, side models last', () => {
  const now = 1_000_000_000;
  const status = { accounts: [
    { name: 'a', usage: { recentModels: { 'claude-fable-5-2': now - 5_000, 'claude-haiku-5-5': now - 1_000 } } },
    { name: 'b', usage: { recentModels: { 'claude-opus-5-5': now - 60_000 }, recentMoved: { 'claude-opus-5-5': { from: 'claude-fable-5-2', at: now - 60_000 } } } },
    { name: 'c', usage: { recentModels: { 'claude-opus-5-5': now - 30_000, 'claude-sonnet-5-5': now - 16 * 60_000 } } },
    { name: 'd', usage: {} },
    { name: 'e' },
  ] };
  const rows = servingRows(status, now);
  assert.deepEqual(rows.map(r => [r.label, r.side, r.accounts.map(a => a.name), r.movedFrom]), [
    ['Fable 5.2', false, ['a'], []],
    ['Opus 5.5', false, ['c', 'b'], ['Fable 5.2']],
    ['Haiku 5.5', true, ['a'], []],
  ]);
  assert.deepEqual(rows[1].accounts.map(a => a.from), [null, 'Fable 5.2']);
  assert.deepEqual(servingRows({}, now), []);
  assert.deepEqual(servingRows(undefined, now), []);
});

test('fallbackRows words each rule and its state', () => {
  const rows = fallbackRows({ modelFallback: [
    { family: 'fable', to: 'claude-opus-5-5', maxPriority: 2, resetFirst: true, ownOnLastResort: true, advisor: true, active: true, conversations: 3 },
    { family: 'opus', to: 'claude-sonnet-5-5', maxPriority: null, active: false, conversations: 0 },
    { family: 'x' }, null,
  ] });
  assert.deepEqual(rows, [
    { family: 'fable', text: 'Fable requests go out as Opus 5.5 once no account at priority 2 or better can serve them',
      notes: ['its own reset first', 'advisor moves too', 'own model on a last-resort account'], active: true, conversations: 3 },
    { family: 'opus', text: 'Opus requests go out as Sonnet 5.5 once no account can serve them', notes: [], active: false, conversations: 0 },
  ]);
  assert.deepEqual(fallbackRows({}), []);
});
