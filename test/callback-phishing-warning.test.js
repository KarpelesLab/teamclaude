import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CALLBACK_PHISHING_WARNING } from '../src/callback-auth.js';
import { closedPort, spawnServer } from '../test-helpers/spawn-server.js';

// The code callback.net shows for an approved sign-in finishes the sign-in of
// whoever started it, so a phisher who gets a signed-in user to approve their
// URL and hand over the code gets every synced token. The server repeats the warning at every start while the install is
// signed in (`callback login` prints it above the URL; see callback-auth.test.js).

const CLIENT = 'oaap-test00-aaaa-bbbb-cccc-dddddddd';

/**
 * Resolves once the server's output matches `pattern`: waits on output events
 * rather than a timer, and rejects once the test has ended (test/README.md).
 * @param {any} server
 * @param {RegExp} pattern
 * @param {AbortSignal} signal
 */
function said(server, pattern, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => {
      server.child.stdout.off('data', look);
      server.child.stderr.off('data', look);
      signal.removeEventListener('abort', ended);
    };
    const look = () => { if (pattern.test(server.output())) { stop(); resolve(undefined); } };
    const ended = () => { stop(); reject(new Error(`the server never said ${pattern}`)); };
    server.child.stdout.on('data', look);
    server.child.stderr.on('data', look);
    signal.addEventListener('abort', ended);
    look();
  });
}

const escape = (/** @type {string} */ s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('a server signed in to callback.net warns about phishing at start', { timeout: 60_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-phishing-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // The session token lives beside the config; the store itself is a dead
  // port, so the sync pass fails offline and nothing leaves the machine.
  await writeFile(join(dir, 'config.callback.json'), JSON.stringify({ access_token: 'at-1', refresh_token: 'rt-1', client_id: CLIENT, obtained_at: 1 }), { mode: 0o600 });
  const server = await spawnServer({
    dir,
    config: () => ({ proxy: { apiKey: 'tc-test' }, upstreamProxy: false, accounts: [{ name: 'a', type: 'apikey', apiKey: 'k-a' }] }),
    env: { TEAMCLAUDE_CALLBACK_API_BASE: `http://127.0.0.1:${await closedPort()}`, TEAMCLAUDE_CALLBACK_CLIENT_ID: CLIENT },
  });
  try {
    await said(server, /Signed in to callback\.net: account tokens are synced/, t.signal);
    for (const line of CALLBACK_PHISHING_WARNING) await said(server, new RegExp(escape(line)), t.signal);
  } finally {
    await server.stop();
  }
});
