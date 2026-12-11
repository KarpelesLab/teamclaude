import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { betaPrefixesToStrip, betaPrefixesFor, stripBetas } from '../src/beta-sanitize.js';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';

// Issue #834. Claude Code names every beta it may use in `anthropic-beta`;
// Amazon Bedrock's Anthropic route answers 400 "Unexpected value(s)
// `oauth-2025-04-20` for the `anthropic-beta` header". `oauth-…` leaves on
// every API-key account, and the rest is opt-in per token prefix
// (`stripRequestFields: ["beta.advanced-tool-use"]`).

const CLAUDE_CODE_BETAS = 'claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,advanced-tool-use-2025-11-20,effort-2025-11-24';

test('stripRequestFields entries of the form beta.<prefix> select the prefixes', () => {
  assert.deepEqual([...betaPrefixesToStrip(['metadata', 'tools.advisor', 'beta.advanced-tool-use', 'beta.effort-2025'])], ['advanced-tool-use', 'effort-2025']);
  assert.equal(betaPrefixesToStrip(['beta.']).size, 0);
  assert.equal(betaPrefixesToStrip(undefined).size, 0);
  assert.equal(betaPrefixesToStrip([42, null]).size, 0);
});

test('an API-key account drops oauth-…; an OAuth account drops only what it lists', () => {
  assert.deepEqual([...betaPrefixesFor({ type: 'apikey' })], ['oauth-']);
  assert.deepEqual([...betaPrefixesFor({ type: 'apikey', stripRequestFields: ['beta.advanced-tool-use'] })], ['advanced-tool-use', 'oauth-']);
  assert.deepEqual([...betaPrefixesFor({ type: 'oauth' })], []);
  assert.deepEqual([...betaPrefixesFor({ type: 'oauth', stripRequestFields: ['beta.effort'] })], ['effort']);
  assert.equal(betaPrefixesFor(null).size, 0);
});

test('listed tokens leave the header, the others stay in order', () => {
  const headers = { 'anthropic-beta': 'claude-code-20250219, oauth-2025-04-20,advanced-tool-use-2025-11-20 ,effort-2025-11-24' };
  assert.equal(stripBetas(headers, ['oauth-', 'advanced-tool-use']), true);
  assert.equal(headers['anthropic-beta'], 'claude-code-20250219,effort-2025-11-24');
});

test('a prefix matches from the start of the token only', () => {
  const headers = { 'anthropic-beta': 'no-oauth-2025,oauth-2025-04-20' };
  assert.equal(stripBetas(headers, ['oauth-']), true);
  assert.equal(headers['anthropic-beta'], 'no-oauth-2025');
});

test('a header left with no token is removed; one with nothing listed is untouched', () => {
  const only = { 'anthropic-beta': 'oauth-2025-04-20' };
  assert.equal(stripBetas(only, ['oauth-']), true);
  assert.equal('anthropic-beta' in only, false);
  const other = { 'anthropic-beta': 'claude-code-20250219' };
  assert.equal(stripBetas(other, ['oauth-']), false);
  assert.equal(other['anthropic-beta'], 'claude-code-20250219');
  /** @type {Record<string, string>} */
  const none = {};
  assert.equal(stripBetas(none, ['oauth-']), false);
  assert.deepEqual(none, {});
  const unlisted = { 'anthropic-beta': 'oauth-2025-04-20' };
  assert.equal(stripBetas(unlisted, new Set()), false);
  assert.equal(unlisted['anthropic-beta'], 'oauth-2025-04-20');
});

test('a repeated header and a differently-cased name are read too', () => {
  const repeated = { 'anthropic-beta': ['claude-code-20250219', 'oauth-2025-04-20,effort-2025-11-24'] };
  assert.equal(stripBetas(repeated, ['oauth-']), true);
  assert.equal(repeated['anthropic-beta'], 'claude-code-20250219,effort-2025-11-24');
  const cased = { 'Anthropic-Beta': 'oauth-2025-04-20,effort-2025-11-24' };
  assert.equal(stripBetas(cased, ['oauth-']), true);
  assert.equal(cased['Anthropic-Beta'], 'effort-2025-11-24');
});

// What the forwarder sends, read at an upstream that records it.

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function betaSeenBy(account) {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req.headers['anthropic-beta']);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager([account], 0.98);
  const proxy = createProxyServer(am, { proxy: { apiKey: 'tc-proxy-key' }, upstream: `http://127.0.0.1:${upstreamPort}` });
  const port = await listen(proxy);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': 'tc-proxy-key',
        authorization: 'Bearer client-anthropic-oauth-token',
        'anthropic-beta': CLAUDE_CODE_BETAS,
      },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', messages: [] }),
    });
    assert.equal(res.status, 200);
    assert.equal(seen.length, 1);
    return seen[0];
  } finally {
    proxy.close();
    upstream.close();
  }
}

test('an API-key account is sent the betas without oauth-…', async () => {
  assert.equal(await betaSeenBy({ name: 'a', type: 'apikey', apiKey: 'sk-account-key' }),
    'claude-code-20250219,interleaved-thinking-2025-05-14,advanced-tool-use-2025-11-20,effort-2025-11-24');
});

test('beta.<prefix> entries drop their tokens on that account as well', async () => {
  assert.equal(await betaSeenBy({ name: 'a', type: 'apikey', apiKey: 'sk-account-key', stripRequestFields: ['metadata', 'beta.advanced-tool-use'] }),
    'claude-code-20250219,interleaved-thinking-2025-05-14,effort-2025-11-24');
});

test('an OAuth account is sent the header as the client wrote it', async () => {
  assert.equal(await betaSeenBy({ name: 'a', type: 'oauth', accessToken: 'acct-token', refreshToken: 'r', expiresAt: Date.now() + 3600_000 }),
    CLAUDE_CODE_BETAS);
});
