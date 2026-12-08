import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { resolveAccounts } from '../src/resolve-accounts.js';
import { upstreamFor, isLocalUpstream } from '../src/provider.js';
import { refusesThreadContinue } from '../src/server.js';

// The local-AI account is opt-in: it serves the models its modelMap maps (or a
// route sends it), a pin to it, and nothing else. A request for a Claude model
// must never land on it, whatever its priority and whatever state the Claude
// accounts are in.

function claude(name, extra = {}) {
  return { name, type: 'apikey', apiKey: `sk-${name}`, ...extra };
}

// Priority -10: it would win every tie, were it an ordinary account.
function local(extra = {}) {
  return { name: 'local', type: 'apikey', localAI: true, priority: -10, modelMap: { 'local-qwen': 'qwen' }, ...extra };
}

const quiet = (fn) => {
  const log = console.log;
  console.log = () => {};
  try { return fn(); } finally { console.log = log; }
};

test('a Claude model is served by the Claude account, never by the local one', () => {
  const am = new AccountManager([claude('a'), local()], 0.98);
  assert.equal(am.getActiveAccount(null, 'claude-sonnet-4-6').name, 'a');
  assert.equal(am._isAvailable(am.accounts[1], 'claude-sonnet-4-6'), false);
  assert.equal(am.unavailableReason(am.accounts[1], 'claude-sonnet-4-6'), 'local-only');
});

test('with every Claude account out, a Claude model still does not fall to the local account', () => {
  const am = new AccountManager([claude('a', { disabled: true }), claude('b'), local()], 0.98);
  am.accounts[1].status = 'exhausted';
  // Whatever the walk makes of the spent fleet (a probe of the exhausted
  // account, or nothing), it is never the local account.
  assert.notEqual(quiet(() => am.getActiveAccount(null, 'claude-sonnet-4-6'))?.name, 'local');
  assert.equal(am.pickAlternate(new Set([0, 1]), 'claude-sonnet-4-6'), null);
  assert.notEqual(am._selectProbe(null, 'claude-sonnet-4-6')?.name, 'local');
});

test('a request that names no model never lands on the local account', () => {
  const am = new AccountManager([claude('a'), local()], 0.98);
  assert.equal(am.getActiveAccount(null, null).name, 'a');
  am.setDisabled(0, true);
  assert.notEqual(quiet(() => am.getActiveAccount(null, null))?.name, 'local');
  assert.equal(am.pickAlternate(new Set([0]), null), null);
});

test('the fleet does not start on the local account, whatever its priority', () => {
  const am = new AccountManager([local(), claude('a', { priority: 5 })], 0.98);
  quiet(() => am.selectActiveAccount());
  assert.equal(am.accounts[am.currentIndex].name, 'a');
});

test('a model its modelMap maps goes to the local account, and only there', () => {
  const am = new AccountManager([claude('a'), local()], 0.98);
  assert.equal(am.getActiveAccount(null, 'local-qwen').name, 'local');
  // Mapped onto the local instance, the model is no longer the fleet's.
  assert.equal(am._isAvailable(am.accounts[0], 'local-qwen'), false);
});

test('a Claude model name mapped onto the local account is served locally', () => {
  const am = new AccountManager([claude('a'), local({ modelMap: { 'claude-haiku-4-5': 'qwen' } })], 0.98);
  assert.equal(am.getActiveAccount(null, 'claude-haiku-4-5').name, 'local');
  assert.equal(am.getActiveAccount(null, 'claude-sonnet-4-6').name, 'a');
});

test('a route can send models to the local account, and a route can keep them away', () => {
  const routed = new AccountManager([claude('a'), local({ modelMap: {} })], 0.98, {
    routes: [{ name: 'qwen', match: ['qwen*'], accounts: ['local'] }],
  });
  assert.equal(routed.getActiveAccount(null, 'qwen3-8b').name, 'local');
  assert.equal(routed._isAvailable(routed.accounts[0], 'qwen3-8b'), false);

  // A route naming other accounts outranks the local modelMap.
  const kept = new AccountManager([claude('a'), local({ modelMap: { 'claude-haiku-4-5': 'qwen' } })], 0.98, {
    routes: [{ name: 'haiku', match: ['claude-haiku-*'], accounts: ['a'] }],
  });
  assert.equal(kept.getActiveAccount(null, 'claude-haiku-4-5').name, 'a');
  assert.equal(kept._isAvailable(kept.accounts[1], 'claude-haiku-4-5'), false);
});

test('a route that matches without listing accounts does not open the local account', () => {
  const am = new AccountManager([claude('a'), local()], 0.98, {
    routes: [{ name: 'everything', match: ['*'], bucket: 'unified7d' }],
  });
  assert.equal(am.getActiveAccount(null, 'claude-sonnet-4-6').name, 'a');
  assert.equal(am.getActiveAccount(null, 'local-qwen').name, 'local');
});

test('a pin reaches the local account for any model', () => {
  const am = new AccountManager([claude('a'), local()], 0.98);
  assert.equal(am.unavailableReason(am.accounts[1], 'claude-sonnet-4-6', null, { named: true }), null);
});

test('the status row and the eligibility read say why it is idle', () => {
  const am = new AccountManager([claude('a'), local()], 0.98);
  const row = am.getStatus().accounts[1];
  assert.equal(row.localAI, true);
  assert.equal(am.unavailableReason(am.accounts[1]), 'local-only');
});

test('resolveAccounts keeps a local-AI entry, which carries no key of its own', async () => {
  const resolved = await resolveAccounts({ accounts: [claude('a'), { id: 'x1', name: 'local', localAI: true, modelMap: { m: 'n' } }] });
  assert.equal(resolved.length, 2);
  assert.equal(resolved[1].type, 'apikey');
  assert.equal(resolved[1].id, 'x1');
});

test('its upstream is loopback, never the fleet upstream, and thread continues are refused', () => {
  const am = new AccountManager([local()], 0.98);
  const account = am.accounts[0];
  assert.equal(upstreamFor(account, 'https://api.anthropic.com'), 'http://127.0.0.1');
  assert.equal(isLocalUpstream(account), true);
  const body = Buffer.from(JSON.stringify({ model: 'local-qwen', thread: { type: 'continue' }, messages: [] }));
  // Even where the fleet declares that its upstream keeps thread state.
  assert.equal(refusesThreadContinue(body, account, '/v1/messages', 'https://relay.example', true), true);
});
