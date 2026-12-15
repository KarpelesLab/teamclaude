// The real server publishes its usage readings to linked machines (#100):
// GET /teamclaude/usage-readings is wired to the prober in index.js and
// answers with the proxy key. No probe runs here (quotaProbeSeconds is 0), so
// the list is empty and nothing reaches Anthropic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closedPort, spawnServer } from '../test-helpers/spawn-server.js';

test('a started proxy answers /teamclaude/usage-readings with its readings', async () => {
  const deadPort = await closedPort();
  const proxy = await spawnServer({
    config: () => ({
      proxy: { apiKey: 'tc-e2e-key', clientKeys: [{ name: 'laptop', key: 'tc-e2e-client' }] },
      upstream: `http://127.0.0.1:${deadPort}`,
      upstreamProxy: false,
      autoUpdate: false,
      quotaProbeSeconds: 0,
      accounts: [{ name: 'demo-a@example.com', type: 'oauth', accessToken: 'demo-token', expiresAt: Date.now() + 3600_000, accountUuid: '00000000-0000-4000-8000-000000000001', orgUuid: '00000000-0000-4000-8000-0000000000aa' }],
    }),
  });
  try {
    const get = (key) => fetch(`http://127.0.0.1:${proxy.port}/teamclaude/usage-readings`, { headers: { 'x-api-key': key } });
    const res = await get('tc-e2e-key');
    assert.equal(res.status, 200, proxy.output());
    assert.deepEqual(await res.json(), { readings: [] });
    const asClient = await get('tc-e2e-client');
    assert.equal(asClient.status, 403);
    await asClient.arrayBuffer();
  } finally {
    await proxy.stop();
  }
});
