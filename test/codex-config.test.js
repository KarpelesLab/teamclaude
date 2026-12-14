import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, chmod, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyCodexConfig, removeCodexConfig, codexConfigBlocks, codexConfigPath, installCodexConfig, uninstallCodexConfig } from '../src/codex-config.js';

const OWN = 'model = "gpt-x"\npersonality = "pragmatic"\n\n[projects."/home/u/a"]\ntrust_level = "trusted"\n';

/** The lines of `text` that are settings: no comments, no blanks. */
const settings = (/** @type {string} */ text) => text.split('\n').filter((line) => line && !line.startsWith('#'));

test('codexConfigPath follows CODEX_HOME, else ~/.codex', () => {
  assert.equal(codexConfigPath({ CODEX_HOME: '/x/codex-second' }), join('/x/codex-second', 'config.toml'));
  assert.match(codexConfigPath({}), /[\\/]\.codex[\\/]config\.toml$/);
});

// model_provider is a top-level key: written after a table header it would
// belong to that table, and Codex would never see it.
test('install puts model_provider above the first table and the provider table last', () => {
  const lines = settings(applyCodexConfig(OWN, 3456));
  assert.deepEqual(lines, [
    'model_provider = "teamclaude"',
    'model = "gpt-x"',
    'personality = "pragmatic"',
    '[projects."/home/u/a"]',
    'trust_level = "trusted"',
    '[model_providers.teamclaude]',
    'name = "teamclaude"',
    'base_url = "http://127.0.0.1:3456/backend-api/codex"',
    'wire_api = "responses"',
  ]);
});

test('an empty or missing file gets just the entry', () => {
  for (const text of ['', '\n']) {
    assert.deepEqual(settings(applyCodexConfig(text, 8080)), [
      'model_provider = "teamclaude"',
      '[model_providers.teamclaude]',
      'name = "teamclaude"',
      'base_url = "http://127.0.0.1:8080/backend-api/codex"',
      'wire_api = "responses"',
    ]);
  }
});

test('uninstall gives back the file as it was, with or without a final newline', () => {
  for (const own of [OWN, OWN.trimEnd(), 'model = "gpt-x"\n', '[a]\nb = 1\n']) {
    const { text, found } = removeCodexConfig(applyCodexConfig(own, 3456));
    assert.equal(found, true);
    assert.equal(text.trimEnd(), own.trimEnd());
  }
  assert.deepEqual(removeCodexConfig(applyCodexConfig('', 3456)), { text: '', found: true });
});

test('installing again is a no-op, and a new port replaces the entry instead of adding one', () => {
  const once = applyCodexConfig(OWN, 3456);
  assert.equal(applyCodexConfig(once, 3456), once);
  const moved = applyCodexConfig(once, 4000);
  assert.equal(moved, applyCodexConfig(OWN, 4000));
  assert.equal(moved.match(/\[model_providers\.teamclaude\]/g)?.length, 1);
  assert.equal(moved.match(/^model_provider = /gm)?.length, 1);
});

// TOML refuses a key or a table given twice, and Codex then refuses the file.
test('a file that already chooses a provider, or defines ours, is refused', () => {
  assert.throws(() => applyCodexConfig('model_provider = "openai"\n[a]\nb = 1\n', 3456), /already sets model_provider = "openai"; remove that line first/);
  assert.throws(() => applyCodexConfig('  model_provider="oss"\n', 3456), /already sets model_provider="oss"/);
  for (const clash of [
    '[model_providers.teamclaude]\nname = "mine"\n',
    '[ model_providers . "teamclaude" ]\nname = "mine"\n',
    '[model_providers.teamclaude.http_headers]\nx = "y"\n',
    'model_providers.teamclaude.name = "mine"\n',
    'model_providers = { teamclaude = { name = "mine" } }\n',
  ]) {
    assert.throws(() => applyCodexConfig(clash, 3456), /already defines a "teamclaude" provider/, clash);
  }
});

test('what only looks like a clash is not one', () => {
  for (const fine of [
    '[model_providers.teamclaude2]\nname = "other"\n',
    '[model_providers.other]\nname = "other"\n',
    '[profiles.work]\nmodel_provider = "openai"\n',
    '# model_provider = "openai"\n',
  ]) {
    assert.doesNotThrow(() => applyCodexConfig(fine, 3456), fine);
  }
});

test('a port that is not a port is refused', () => {
  assert.throws(() => codexConfigBlocks('3456"\nx = "y'), /proxy\.port must be an integer between 1 and 65535/);
});

test('a begin marker with no end is left alone, not taken for a block', () => {
  const begin = applyCodexConfig('', 3456).split('\n')[0];
  const text = `${begin}\nmodel = "gpt-x"\n`;
  assert.deepEqual(removeCodexConfig(text), { text, found: false });
});

test('install and uninstall on disk: the file round-trips and keeps its mode', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tc-codex-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.method(console, 'log', () => {});
  const path = join(dir, 'config.toml');
  await writeFile(path, OWN);
  await chmod(path, 0o600);

  installCodexConfig({ port: 3456, path });
  assert.equal(await readFile(path, 'utf8'), applyCodexConfig(OWN, 3456));
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);

  uninstallCodexConfig({ path });
  assert.equal(await readFile(path, 'utf8'), OWN);

  // A clash leaves the file exactly as it was, and names it.
  const clash = `model_provider = "openai"\n${OWN}`;
  await writeFile(path, clash);
  assert.throws(() => installCodexConfig({ port: 3456, path }), /was not changed: it already sets model_provider = "openai"/);
  assert.equal(await readFile(path, 'utf8'), clash);
});

test('install creates the Codex home when it is missing; uninstall of a missing file is quiet', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tc-codex-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.method(console, 'log', () => {});
  const path = join(dir, 'home', 'config.toml');
  uninstallCodexConfig({ path });
  assert.equal(existsSync(path), false);
  installCodexConfig({ port: 3456, path });
  assert.equal(await readFile(path, 'utf8'), applyCodexConfig('', 3456));
});
