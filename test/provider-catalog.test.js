import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROVIDER_CATALOG, CUSTOM_BACKEND_ID, catalogEntry, searchCatalog, entryKinds } from '../src/provider-catalog.js';
import { validateAcpCommand, validateAcpEnv, fetchesPackage } from '../src/acp-command.js';
import { checkBackendUpstream } from '../src/provider-signin.js';
import { PROVIDERS } from '../src/provider.js';

// The catalog is data the sign-in popup shows and acts on. Nothing in it is
// checked at run time against the vendors, so these tests hold it to the same
// rules a command or an address typed by the owner has to pass.

test('every entry has an id of its own, a name and one plain line about it', () => {
  const ids = new Set();
  for (const entry of PROVIDER_CATALOG) {
    assert.match(entry.id, /^[a-z0-9][a-z0-9-]*$/, entry.id);
    assert.ok(!ids.has(entry.id), `duplicate id ${entry.id}`);
    ids.add(entry.id);
    assert.ok(entry.name && entry.name === entry.name.trim(), entry.id);
    assert.ok(entry.about && !/\n/.test(entry.about), entry.id);
    if (entry.home) assert.equal(new URL(entry.home).protocol, 'https:', entry.id);
  }
  assert.ok(!ids.has(CUSTOM_BACKEND_ID), 'the custom backend id is not a catalog entry');
});

test('every entry says what can be done for it, or why nothing can', () => {
  for (const entry of PROVIDER_CATALOG) {
    const kinds = entryKinds(entry);
    // The reason is about pooling: Gemini cannot be a pooled backend and still
    // works as a coding agent, so a reason may sit beside "acp" but never
    // beside a key backend or a subscription sign-in.
    if (entry.unsupported) {
      assert.ok(!kinds.includes('backend') && !kinds.includes('signin'), `${entry.id} gives a reason it cannot be pooled, and offers pooling`);
      assert.ok(entry.unsupported.length > 20, `${entry.id} needs a real reason`);
    } else {
      assert.ok(kinds.length > 0, `${entry.id} offers nothing and gives no reason`);
    }
  }
  assert.deepEqual(entryKinds(/** @type {any} */ (catalogEntry('groq'))), []);
  assert.deepEqual(entryKinds(/** @type {any} */ (catalogEntry('xai-api'))), []);
  assert.deepEqual(entryKinds(/** @type {any} */ (catalogEntry('gemini'))), ['acp']);
  assert.deepEqual(entryKinds(/** @type {any} */ (catalogEntry('kimi-code'))), ['backend', 'acp']);
  assert.deepEqual(entryKinds(/** @type {any} */ (catalogEntry('claude'))), ['signin', 'acp']);
});

test('the tiles are the seven the owner asked for, in order, ahead of the rest', () => {
  const tiles = PROVIDER_CATALOG.filter((e) => e.tile).map((e) => e.id);
  assert.deepEqual(tiles, ['claude', 'codex', 'grok', 'opencode', 'antigravity', 'muse', 'pi']);
  assert.deepEqual(PROVIDER_CATALOG.slice(0, tiles.length).map((e) => e.id), tiles);
});

test('a subscription sign-in names a provider the proxy really has', () => {
  for (const entry of PROVIDER_CATALOG.filter((e) => e.signin)) {
    const provider = entry.signin === 'claude' ? 'anthropic' : entry.signin;
    assert.ok(Object.hasOwn(PROVIDERS, /** @type {string} */ (provider)), `${entry.id}: no provider "${provider}"`);
  }
  assert.deepEqual(PROVIDER_CATALOG.filter((e) => e.signin).map((e) => e.id), ['claude', 'codex', 'grok']);
});

test('every agent command passes the rules a typed command has to pass', () => {
  for (const entry of PROVIDER_CATALOG.filter((e) => e.acp)) {
    const acp = /** @type {NonNullable<typeof entry.acp>} */ (entry.acp);
    for (const command of [acp.command, ...(acp.alternates || [])]) {
      assert.deepEqual(validateAcpCommand(command), command, entry.id);
      assert.ok(!/[\\/]/.test(command[0]), `${entry.id}: a catalog program is a name on PATH, not a path`);
    }
    assert.deepEqual(validateAcpEnv(acp.env), acp.env || {}, entry.id);
    assert.ok(acp.maker === 'vendor' || acp.maker === 'third-party', entry.id);
  }
});

test('no catalog command downloads anything: each names a program that is already installed', () => {
  // Starting one from the dashboard must not be a download nobody confirmed.
  for (const entry of PROVIDER_CATALOG.filter((e) => e.acp)) {
    const acp = /** @type {NonNullable<typeof entry.acp>} */ (entry.acp);
    for (const command of [acp.command, ...(acp.alternates || [])]) {
      assert.equal(fetchesPackage(command), false, `${entry.id}: ${command.join(' ')} fetches a package`);
      assert.ok(!/^(?:npx|bunx|pnpx|uvx|pipx|npm|pnpm|yarn|bun|uv|deno)$/.test(command[0]), `${entry.id}: ${command[0]} is a package tool, not the agent`);
      assert.ok(!command.some((part) => /@\d+\.\d+/.test(part)), `${entry.id}: a package spec is not an argument of an installed program`);
    }
  }
});

test('an install hint is one npm install of one package at an exact version', () => {
  const hinted = PROVIDER_CATALOG.filter((e) => e.acp?.install);
  assert.ok(hinted.length >= 10, 'the agents that come from npm say how to get them');
  for (const entry of hinted) {
    assert.match(String(entry.acp?.install), /^npm install -g (?:@[a-z0-9-]+\/)?[a-z0-9-]+@\d+\.\d+\.\d+$/, entry.id);
  }
});

test('every key backend has an address the custom-backend rules accept, and a known header', () => {
  for (const entry of PROVIDER_CATALOG.filter((e) => e.backend)) {
    const backend = /** @type {NonNullable<typeof entry.backend>} */ (entry.backend);
    assert.equal(checkBackendUpstream(backend.upstream), backend.upstream, `${entry.id}: the address is not in its normal form`);
    assert.ok(backend.auth === 'bearer' || backend.auth === 'x-api-key', entry.id);
    if (backend.keyUrl) assert.equal(new URL(backend.keyUrl).protocol, 'https:', entry.id);
    // Only a server on this machine may go without a key.
    if (backend.keyOptional) assert.match(new URL(backend.upstream).hostname, /^(localhost|127\.0\.0\.1)$/, entry.id);
    else assert.equal(new URL(backend.upstream).protocol, 'https:', entry.id);
  }
});

test('the providers the owner named are all in the catalog', () => {
  for (const id of ['gemini', 'amp', 'deepseek', 'kimi-code', 'zai', 'openrouter', 'agoragentic']) {
    assert.ok(catalogEntry(id), id);
  }
});

test('catalogEntry answers null for anything that is not an id', () => {
  assert.equal(catalogEntry('deepseek')?.name, 'DeepSeek');
  for (const bad of ['', 'nope', null, undefined, 7, {}, 'constructor', '__proto__']) assert.equal(catalogEntry(bad), null);
});

test('search matches every typed word against the name, the id and the aliases', () => {
  assert.equal(searchCatalog('').length, PROVIDER_CATALOG.length);
  assert.equal(searchCatalog('   ').length, PROVIDER_CATALOG.length);
  assert.deepEqual(searchCatalog('glm').map((e) => e.id), ['zai']);
  assert.deepEqual(searchCatalog('META code').map((e) => e.id), ['muse']);
  assert.deepEqual(searchCatalog('openpi').map((e) => e.id), ['pi']);
  assert.ok(searchCatalog('kimi').map((e) => e.id).includes('kimi-code'));
  assert.ok(searchCatalog('kimi').map((e) => e.id).includes('moonshot'));
  assert.deepEqual(searchCatalog('no-such-provider-xyz'), []);
  assert.deepEqual(searchCatalog('deep', [/** @type {any} */ ({ id: 'a', name: 'Deep Thought' })]).map((e) => e.id), ['a']);
});

test('the catalog cannot be changed by code that reads it', () => {
  assert.ok(Object.isFrozen(PROVIDER_CATALOG));
  assert.throws(() => { /** @type {any[]} */ (/** @type {unknown} */ (PROVIDER_CATALOG)).push({}); }, TypeError);
});
