import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { rewriteRequestBody } from '../src/server.js';

// Issue #814, wiring and selection. rewriteRequestBody must drop the advisor
// tool on a leg that OPTS IN via `stripRequestFields: ["tools.advisor"]` and
// leave every other account's body byte-identical. Selection treats such an
// account as one that cannot run the advisor.

const MESSAGES = '/v1/messages';
const JSON_CT = 'application/json';
const OPUS = 'claude-opus-5-5';
const FABLE = 'claude-fable-5-2';
const buf = (obj) => Buffer.from(JSON.stringify(obj), 'utf8');
const parse = (b) => JSON.parse(b.toString('utf8'));

const advisorBody = () => buf({
  model: OPUS,
  metadata: { user_id: 'user_x' },
  tools: [
    { name: 'Bash', input_schema: { type: 'object' } },
    { type: 'advisor_20260301', name: 'advisor', model: FABLE, cache_control: { type: 'ephemeral', scope: 'global' } },
  ],
  messages: [{ role: 'user', content: 'hi' }],
});

function oauth(name, extra = {}) {
  return { name, type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000, ...extra };
}

const BEDROCK = { name: 'bedrock', type: 'apikey', apiKey: 'k1', upstream: 'https://bedrock.example/anthropic', stripRequestFields: ['metadata', 'tools.advisor', 'cache_control.scope'] };

test('opted-in leg: the advisor leaves and the other strips apply to what is left', () => {
  const [bedrock] = new AccountManager([BEDROCK], 0.98).accounts;
  const out = parse(rewriteRequestBody(advisorBody(), bedrock, MESSAGES, JSON_CT));
  assert.deepEqual(out.tools, [{ name: 'Bash', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral' } }],
    'the breakpoint moves to the remaining tool and loses the scope the same account strips');
  assert.equal('metadata' in out, false, 'the top-level entry still applies');
});

test('accounts that did not opt in keep the advisor, byte for byte', () => {
  const [claude, relay] = new AccountManager([
    { name: 'claude', type: 'apikey', apiKey: 'k2' },
    { name: 'relay', type: 'apikey', apiKey: 'k3', upstream: 'https://mirror.example', stripRequestFields: ['content.tool_addition'] },
  ], 0.98).accounts;
  for (const account of [claude, relay]) {
    const body = advisorBody();
    assert.equal(rewriteRequestBody(body, account, MESSAGES, JSON_CT), body);
  }
});

test('strict: an advisor request stays off the account that drops the advisor while another can serve it', () => {
  const am = new AccountManager([{ ...BEDROCK, priority: 1 }, oauth('max', { priority: 2 })], 0.98);
  assert.equal(am.unavailableReason(am.accounts[0], OPUS, FABLE), 'advisor-stripped');
  assert.equal(am.unavailableReason(am.accounts[0], OPUS, FABLE, { named: true }), null, 'a pin is served without the advisor');
  assert.equal(am.unavailableReason(am.accounts[0], OPUS), null, 'a request without an advisor is unaffected');
  assert.equal(am.getActiveAccount(null, OPUS, FABLE).name, 'max');
  assert.equal(am.getActiveAccount(null, OPUS).name, 'bedrock');
});

test('strict: with no account able to run the advisor, the stripping account serves on the main model', () => {
  const am = new AccountManager([oauth('max', { priority: 1 }), { ...BEDROCK, priority: 2 }], 0.98);
  am.accounts[0].disabled = true;
  assert.equal(am.getActiveAccount(null, OPUS, FABLE).name, 'bedrock');
});

test('the advisor family cap of an account that never runs the advisor does not bar it', () => {
  const am = new AccountManager([{ ...BEDROCK, maxUsage: { unified7dFable: 0.5 } }], 0.98);
  const [bedrock] = am.accounts;
  bedrock.quota.unified7dFable = 0.9;
  bedrock.quota.unified7dFableReset = Date.now() + 3600_000;
  assert.equal(am.capBars(bedrock, OPUS, FABLE, { pinned: true }), null);
  // The same cap on an account that runs the advisor does bar it.
  const other = new AccountManager([{ ...BEDROCK, stripRequestFields: ['metadata'], maxUsage: { unified7dFable: 0.5 } }], 0.98);
  const [runs] = other.accounts;
  runs.quota.unified7dFable = 0.9;
  runs.quota.unified7dFableReset = Date.now() + 3600_000;
  assert.notEqual(other.capBars(runs, OPUS, FABLE, { pinned: true }), null);
});
