// adaptiveDistribution is applied on config reload (#784): the scoring and the
// learner settings change, and what the learners have already learned stays.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile } from 'node:fs/promises';
import { AccountManager } from '../src/account-manager.js';
import { validateAdaptiveConfig } from '../src/adaptive-distribution.js';
import { spawnServer, closedPort } from '../test-helpers/spawn-server.js';

const MIN = 60_000;
const T0 = Date.parse('2026-01-01T00:00:00Z');

function manager(adaptive = {}) {
  return new AccountManager([
    { name: 'a', type: 'apikey', apiKey: 'k1' },
    { name: 'b', type: 'apikey', apiKey: 'k2' },
  ], 0.98, { distributeSessions: 'adaptive', adaptive: validateAdaptiveConfig(adaptive) });
}

test('setAdaptive switches the scoring both ways', () => {
  const am = manager();
  assert.equal(am.scoring, 'burndown');
  am.setAdaptive(validateAdaptiveConfig({ scoring: 'pressure', pressureFiveHour: true, fiveHourSoftMargin: 0.1 }));
  assert.equal(am.scoring, 'pressure');
  assert.equal(am.pressureFiveHour, true);
  assert.equal(am.fiveHourSoftMargin, 0.1);
  // An absent block is the defaults again, not the last settings held.
  am.setAdaptive(validateAdaptiveConfig(undefined));
  assert.equal(am.scoring, 'burndown');
  assert.equal(am.pressureFiveHour, false);
  assert.equal(am.fiveHourSoftMargin, 0);
});

test('setAdaptive keeps the learned burn rate and concurrency cap', () => {
  const am = manager();
  // One burn window: 10% of the window in five minutes.
  am.burnRateLearner.observeUtilization(0, 'unified7d', 0.1, T0);
  am.burnRateLearner.observeUtilization(0, 'unified7d', 0.2, T0 + 5 * MIN);
  const rate = am.burnRateLearner.learnedRate(0, 'unified7d');
  assert.ok(rate > 0, 'a rate was learned');
  am.concurrencyLearner.restore(0, 10);
  am.concurrencyLearner.restore(1, 3);

  am.setAdaptive(validateAdaptiveConfig({ scoring: 'pressure', maxConcCap: 8, burnAlpha: 0.5 }));

  assert.equal(am.burnRateLearner.learnedRate(0, 'unified7d'), rate);
  assert.equal(am.burnRateLearner.opts.burnAlpha, 0.5, 'the next sample is weighed with the new setting');
  // A cap above the new ceiling is brought under it; one inside it is kept.
  assert.equal(am.concurrencyLearner.cap(0), 8);
  assert.equal(am.concurrencyLearner.cap(1), 3);
  assert.equal(am.concurrencyLearner.opts.maxConcCap, 8);
});

async function statusOf(port) {
  const res = await fetch(`http://127.0.0.1:${port}/teamclaude/status`);
  assert.equal(res.status, 200);
  return res.json();
}

async function reloadWith(port, configPath, mutate) {
  const edited = JSON.parse(await readFile(configPath, 'utf8'));
  mutate(edited);
  await writeFile(configPath, JSON.stringify(edited));
  const res = await fetch(`http://127.0.0.1:${port}/teamclaude/reload`, { method: 'POST' });
  const text = await res.text();
  assert.equal(res.status, 200, text);
}

test('reload hot-applies an adaptiveDistribution.scoring edit, and keeps the setting in force over a bad block', async (t) => {
  // Nothing here sends a request upstream; a closed port makes sure of it.
  const deadPort = await closedPort();
  const server = await spawnServer({
    signal: t.signal,
    config: () => ({
      proxy: { apiKey: 'tc-test' },
      upstream: `http://127.0.0.1:${deadPort}`,
      upstreamProxy: false,
      distributeSessions: 'adaptive',
      accounts: [{ name: 'a@example.com', type: 'apikey', apiKey: 'k1' }],
    }),
  });
  const { port, configPath } = server;
  try {
    assert.equal((await statusOf(port)).sessions.scoring, 'burndown', 'the default at startup');

    await reloadWith(port, configPath, c => { c.adaptiveDistribution = { scoring: 'pressure' }; });
    assert.equal((await statusOf(port)).sessions.scoring, 'pressure');

    // A block the server would refuse at startup does not stop it on reload,
    // and does not replace the settings in force.
    await reloadWith(port, configPath, c => { c.adaptiveDistribution = { scoring: 'soonest' }; });
    assert.equal((await statusOf(port)).sessions.scoring, 'pressure');

    // Removed from disk: the default, not the last value held in memory.
    await reloadWith(port, configPath, c => { delete c.adaptiveDistribution; });
    assert.equal((await statusOf(port)).sessions.scoring, 'burndown');
  } finally {
    await server.stop();
  }
});
