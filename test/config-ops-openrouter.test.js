import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigOpError, setOpenRouterKey } from '../src/config-ops.js';

// setOpenRouterKey is the pure setter behind POST /teamclaude/openrouter-key.

test('a key is trimmed and stored under openRouter.managementKey', () => {
  const config = { openRouter: { managementKey: 'old' }, other: 1 };
  assert.equal(setOpenRouterKey(config, '  sk-or-v1-abc123  '), true);
  assert.deepEqual(config, { openRouter: { managementKey: 'sk-or-v1-abc123' }, other: 1 });
});

test('an empty key removes openRouter', () => {
  const config = { openRouter: { managementKey: 'k' }, other: 1 };
  assert.equal(setOpenRouterKey(config, '   '), false);
  assert.deepEqual(config, { other: 1 });
  assert.equal(setOpenRouterKey(config, ''), false);
});

test('anything but a plain printable key is refused and leaves the config alone', () => {
  for (const bad of [5, null, undefined, {}, 'has space', 'tab\there', 'new\nline', 'café', 'x'.repeat(257)]) {
    const config = { openRouter: { managementKey: 'keep' } };
    assert.throws(() => setOpenRouterKey(config, bad), ConfigOpError);
    assert.deepEqual(config, { openRouter: { managementKey: 'keep' } });
  }
  assert.equal(setOpenRouterKey({}, 'x'.repeat(256)), true);
});
