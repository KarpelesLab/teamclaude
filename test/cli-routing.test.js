import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closedPort } from '../test-helpers/spawn-server.js';
import { childEnvWithoutProxy } from '../test-helpers/env.js';

// `teamclaude routing` and `login --routing` drive the real CLI as a subprocess
// against a throwaway TEAMCLAUDE_CONFIG, so the user's real config is never
// touched. The port here is one nothing listens on: both commands notify a
// running server after a write, and that notification has to be a no-op for
// the test to be about the config file.
//
// A new routing is tested against the proxy before it is saved. The tests that
// are about the config file pass --no-check (their proxy.example.com does not
// exist); the ones about the test itself run a SOCKS5 mock, further down.

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));

// The config's own port, probed so that it refuses. After a write the CLI posts
// a reload notification there and waits for the answer, so a listener that
// never answers would hold it open. The refusing ports the tests use must
// differ from it: the CLI treats a proxy at this address as a loop. Probed on
// first use rather than at load, where a failed probe would stop every test in
// the file from registering.
/** @type {Promise<number>|undefined} */
let listenerLookup;
// A failed lookup is not kept, so a probe error is the failing test's alone.
const listenerPort = () => (listenerLookup ??= closedPort().catch(err => { listenerLookup = undefined; throw err; }));

async function writeConfig(accounts, { upstream = 'https://api.anthropic.com', upstreamProxy = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-routing-'));
  const path = join(dir, 'config.json');
  const config = {
    proxy: { port: await listenerPort(), apiKey: 'tc-test' },
    upstream,
    upstreamProxy,
    accounts,
  };
  await writeFile(path, JSON.stringify(config));
  return path;
}

function runCli(configPath, cliArgs, { stdin } = {}) {
  const child = spawn(process.execPath, [cliPath, ...cliArgs], {
    // NO_PROXY cleared: an inherited one that matches api.anthropic.com would
    // send the import's profile lookup to the real host, past the fleet proxy
    // the tests point it at.
    env: childEnvWithoutProxy({ TEAMCLAUDE_CONFIG: configPath, NO_PROXY: '', no_proxy: '' }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', c => { stdout += c; });
  child.stderr.on('data', c => { stderr += c; });
  if (stdin != null) child.stdin.write(stdin);
  child.stdin.end();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('CLI did not exit')); }, 10_000);
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('exit', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

const readAccounts = async (configPath) => JSON.parse(await readFile(configPath, 'utf8')).accounts;

// ── teamclaude routing ───────────────────────────────────────

test('routing with no account prints usage and fails', async () => {
  const configPath = await writeConfig([{ name: 'a@example.com', type: 'apikey', apiKey: 'k1' }]);
  const res = await runCli(configPath, ['routing']);
  assert.equal(res.code, 1);
  assert.match(res.stderr, /Usage: teamclaude routing/);
});

test('routing <name> shows the fleet path when the account has none', async () => {
  const configPath = await writeConfig([{ name: 'a@example.com', type: 'apikey', apiKey: 'k1' }]);
  const res = await runCli(configPath, ['routing', 'a@example.com']);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /a@example\.com: no routing — the account uses the fleet egress/);
});

test('routing <name> <url> stores the canonical URL and shows it masked', async () => {
  const configPath = await writeConfig([{ name: 'a@example.com', type: 'apikey', apiKey: 'k1' }]);

  const set = await runCli(configPath, ['routing', 'a@example.com', 'socks5h://alice:s3cret@proxy.example.com:1080', '--no-check']);
  assert.equal(set.code, 0, set.stderr);
  assert.match(set.stdout, /Routing "a@example\.com" via socks5h:\/\/alice:\*\*\*@proxy\.example\.com:1080/);
  assert.doesNotMatch(set.stdout, /s3cret/, 'the password never reaches the screen');

  const [acct] = await readAccounts(configPath);
  assert.equal(acct.routing, 'socks5h://alice:s3cret@proxy.example.com:1080', 'stored canonical, credentials intact');

  const show = await runCli(configPath, ['routing', 'a@example.com']);
  assert.equal(show.code, 0, show.stderr);
  assert.match(show.stdout, /a@example\.com: socks5h:\/\/alice:\*\*\*@proxy\.example\.com:1080/);
  assert.doesNotMatch(show.stdout, /s3cret/);
});

test('routing <name> none clears the field', async () => {
  const configPath = await writeConfig([
    { name: 'a@example.com', type: 'apikey', apiKey: 'k1', routing: 'socks5://proxy.example.com:1080' },
  ]);
  const res = await runCli(configPath, ['routing', 'a@example.com', 'none']);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /Cleared routing for "a@example\.com"/);
  const [acct] = await readAccounts(configPath);
  assert.equal(acct.routing, undefined, 'the key is gone, not null');
});

test('routing <name> <bad-url> fails and changes nothing', async () => {
  const configPath = await writeConfig([{ name: 'a@example.com', type: 'apikey', apiKey: 'k1' }]);
  const res = await runCli(configPath, ['routing', 'a@example.com', 'https://proxy.example.com:3128']);
  assert.equal(res.code, 1);
  assert.match(res.stderr, /unsupported routing protocol "https"/);
  const [acct] = await readAccounts(configPath);
  assert.equal(acct.routing, undefined);
});

test('routing <name> with a bare host:port stores http and the default port', async () => {
  const configPath = await writeConfig([{ name: 'a@example.com', type: 'apikey', apiKey: 'k1' }]);
  const res = await runCli(configPath, ['routing', 'a@example.com', 'proxy.example.com:3128', '--no-check']);
  assert.equal(res.code, 0, res.stderr);
  const [acct] = await readAccounts(configPath);
  assert.equal(acct.routing, 'http://proxy.example.com:3128');
});

test('routing for an unknown account fails', async () => {
  const configPath = await writeConfig([{ name: 'a@example.com', type: 'apikey', apiKey: 'k1' }]);
  const res = await runCli(configPath, ['routing', 'nobody@example.com', 'proxy.example.com:3128']);
  assert.equal(res.code, 1);
  assert.match(res.stderr, /Account "nobody@example\.com" not found/);
});

// ── login --api --routing ────────────────────────────────────

test('login --api --routing stores the routing on the new account', async () => {
  const configPath = await writeConfig([]);
  const res = await runCli(configPath,
    ['login', '--api', '--name', 'routed@example.com', '--routing', 'socks5h://alice:s3cret@proxy.example.com:1080', '--no-check'],
    { stdin: 'sk-ant-test\n' });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /routed via socks5h:\/\/alice:\*\*\*@proxy\.example\.com:1080/);
  const accounts = await readAccounts(configPath);
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].routing, 'socks5h://alice:s3cret@proxy.example.com:1080');
});

test('login --api without --routing stores no routing key', async () => {
  const configPath = await writeConfig([]);
  const res = await runCli(configPath, ['login', '--api', '--name', 'plain@example.com'], { stdin: 'sk-ant-test\n' });
  assert.equal(res.code, 0, res.stderr);
  const [acct] = await readAccounts(configPath);
  assert.equal('routing' in acct, false);
});

test('login --api --routing with an invalid URL refuses before prompting', async () => {
  const configPath = await writeConfig([]);
  const res = await runCli(configPath, ['login', '--api', '--routing', 'https://proxy.example.com:3128'], { stdin: 'sk-ant-test\n' });
  assert.equal(res.code, 1);
  assert.match(res.stderr, /Invalid --routing value:.*unsupported routing protocol/);
  const accounts = await readAccounts(configPath);
  assert.equal(accounts.length, 0, 'no half-added account');
});

// ── teamclaude api ───────────────────────────────────────────

const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));

// No-auth SOCKS5 mock that records each CONNECT target (address or domain).
// It relays, or with `refuse` answers "connection refused" so that a request
// for a real host is witnessed without ever leaving this machine.
function startSocks5(connects, { refuse = false } = {}) {
  return net.createServer((client) => {
    let stage = 'greeting';
    let buf = Buffer.alloc(0);
    client.on('error', () => {});
    client.on('data', (chunk) => {
      if (stage === 'relay') return;
      buf = Buffer.concat([buf, chunk]);
      if (stage === 'greeting') {
        if (buf.length < 2 + (buf[1] || 0)) return;
        buf = buf.subarray(2 + buf[1]);
        stage = 'request';
        client.write(Buffer.from([0x05, 0x00]));
      }
      if (stage === 'request') {
        if (buf.length < 5) return;
        let host; let len;
        if (buf[3] === 0x03) {
          len = 7 + buf[4];
          if (buf.length < len) return;
          host = buf.subarray(5, 5 + buf[4]).toString();
        } else {
          len = 10;
          if (buf.length < len) return;
          host = [...buf.subarray(4, 8)].join('.');
        }
        const port = buf.readUInt16BE(len - 2);
        buf = buf.subarray(len);
        connects.push(`${host}:${port}`);
        stage = 'relay';
        if (refuse) { client.end(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0])); return; }
        const up = net.connect(port, host, () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          if (buf.length) up.write(buf);
          up.pipe(client); client.pipe(up);
        });
        up.on('error', () => client.destroy());
      }
    });
  });
}

function startOrigin(seen = []) {
  return http.createServer((req, res) => {
    seen.push(req.headers['x-api-key']);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
}

test('api sends the account\'s credential through that account\'s routing, and only that account\'s', async () => {
  const seen = [];
  const origin = startOrigin(seen);
  const originPort = await listen(origin);
  const connects = [];
  const socks = startSocks5(connects);
  const socksPort = await listen(socks);
  try {
    const configPath = await writeConfig([
      { name: 'routed', type: 'apikey', apiKey: 'sk-routed', routing: `socks5://alice:s3cret@127.0.0.1:${socksPort}` },
      { name: 'direct', type: 'apikey', apiKey: 'sk-direct' },
    ]);
    const url = `http://127.0.0.1:${originPort}/v1/models`;

    const routed = await runCli(configPath, ['api', url, '--account', 'routed']);
    assert.equal(routed.code, 0, routed.stderr);
    assert.deepEqual(JSON.parse(routed.stdout), { ok: true });
    assert.deepEqual(connects, [`127.0.0.1:${originPort}`], 'the call left through the account\'s proxy');
    assert.match(routed.stderr, /^\(via socks5:\/\/alice:\*\*\*@127\.0\.0\.1:\d+\)$/m, 'it says so, password masked');
    // The node:http path has no Response of its own; the status line must still read properly.
    assert.match(routed.stderr, /^200 OK$/m, routed.stderr);

    const direct = await runCli(configPath, ['api', url, '--account', 'direct']);
    assert.equal(direct.code, 0, direct.stderr);
    assert.equal(connects.length, 1, 'an account without routing does not touch the proxy');
    assert.equal(/via socks5/.test(direct.stderr), false);
    assert.deepEqual(seen, ['sk-routed', 'sk-direct']);
  } finally {
    origin.close(); socks.close();
    origin.closeAllConnections?.();
  }
});

// ── the proxy test that runs before a routing is saved ───────

test('routing <name> <url> tests the proxy first, and saves one that answers', async () => {
  const origin = startOrigin();
  const originPort = await listen(origin);
  const connects = [];
  const socks = startSocks5(connects);
  const socksPort = await listen(socks);
  try {
    const configPath = await writeConfig([{ name: 'a@example.com', type: 'apikey', apiKey: 'k1' }], { upstream: `http://127.0.0.1:${originPort}` });
    const res = await runCli(configPath, ['routing', 'a@example.com', `socks5://127.0.0.1:${socksPort}`]);
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, new RegExp(`Routing proxy OK: reached 127\\.0\\.0\\.1:${originPort} through socks5://127\\.0\\.0\\.1:${socksPort} in \\d+ms`));
    assert.deepEqual(connects, [`127.0.0.1:${originPort}`], 'the test dialled the account\'s own upstream through the proxy');
    assert.equal((await readAccounts(configPath))[0].routing, `socks5://127.0.0.1:${socksPort}`);
  } finally {
    origin.close(); socks.close();
  }
});

test('routing <name> <url> refuses a proxy that does not answer, and changes nothing', async () => {
  const dead = await closedPort({ exclude: [await listenerPort()] });
  const configPath = await writeConfig([
    { name: 'a@example.com', type: 'apikey', apiKey: 'k1', routing: 'socks5://working.example.com:1080' },
  ]);
  const res = await runCli(configPath, ['routing', 'a@example.com', `socks5://alice:s3cret@127.0.0.1:${dead}`]);
  assert.equal(res.code, 1);
  // The failure names the proxy (credentials masked), whatever the reason.
  // Usually that is ECONNREFUSED, but `node --test` runs files in parallel and
  // a neighbour's server can take the port between closedPort() and the
  // check; then the reason is "not a SOCKS5 proxy". Both are a failed check.
  assert.match(res.stderr, new RegExp(`Routing proxy check failed: account routing proxy socks5://alice:\\*\\*\\*@127\\.0\\.0\\.1:${dead}: `));
  assert.match(res.stderr, /Nothing was changed\..*--no-check/);
  assert.doesNotMatch(res.stderr + res.stdout, /s3cret/);
  assert.equal((await readAccounts(configPath))[0].routing, 'socks5://working.example.com:1080', 'the routing it had is still there');

  // The operator who knows the proxy is not up yet can say so.
  const forced = await runCli(configPath, ['routing', 'a@example.com', `socks5://alice:s3cret@127.0.0.1:${dead}`, '--no-check']);
  assert.equal(forced.code, 0, forced.stderr);
  assert.equal((await readAccounts(configPath))[0].routing, `socks5://alice:s3cret@127.0.0.1:${dead}`);
});

test('routing <name> --check tests the stored routing on request, and only on request', async () => {
  const dead = await closedPort({ exclude: [await listenerPort()] });
  const origin = startOrigin();
  const originPort = await listen(origin);
  const connects = [];
  const socks = startSocks5(connects);
  const socksPort = await listen(socks);
  try {
    const configPath = await writeConfig([
      { name: 'up@example.com', type: 'apikey', apiKey: 'k1', routing: `socks5://127.0.0.1:${socksPort}` },
      { name: 'down@example.com', type: 'apikey', apiKey: 'k2', routing: `socks5://127.0.0.1:${dead}` },
    ], { upstream: `http://127.0.0.1:${originPort}` });

    const shown = await runCli(configPath, ['routing', 'up@example.com']);
    assert.equal(shown.code, 0, shown.stderr);
    assert.deepEqual(connects, [], 'showing a setting does not touch the network');

    const up = await runCli(configPath, ['routing', 'up@example.com', '--check']);
    assert.equal(up.code, 0, up.stderr);
    assert.match(up.stdout, /Routing proxy OK: reached 127\.0\.0\.1:\d+ in \d+ms/);
    assert.equal(connects.length, 1);

    const down = await runCli(configPath, ['routing', 'down@example.com', '--check']);
    assert.equal(down.code, 1);
    // Not asserting ECONNREFUSED: see the test above for why the reason varies.
    assert.match(down.stderr, new RegExp(`Routing proxy check failed: account routing proxy socks5://127\\.0\\.0\\.1:${dead}: `));
  } finally {
    origin.close(); socks.close();
  }
});

// ── the flag itself ──────────────────────────────────────────

test('--routing=URL is read, and a --routing with no URL is refused rather than ignored', async () => {
  const configPath = await writeConfig([]);
  const inline = await runCli(configPath,
    ['login', '--api', '--name', 'inline@example.com', '--routing=socks5h://alice:s3cret@proxy.example.com:1080', '--no-check'],
    { stdin: 'sk-ant-test\n' });
  assert.equal(inline.code, 0, inline.stderr);
  assert.equal((await readAccounts(configPath))[0].routing, 'socks5h://alice:s3cret@proxy.example.com:1080');

  // Ignoring either of these would add the account on this machine's own
  // address: the one outcome the flag exists to prevent.
  for (const tail of [['--routing'], ['--routing', '--no-check'], ['--routing=']]) {
    const res = await runCli(configPath, ['login', '--api', '--name', 'bare@example.com', ...tail], { stdin: 'sk-ant-test\n' });
    assert.equal(res.code, 1, `${tail.join(' ')} → ${res.stdout}`);
    assert.match(res.stderr, /--routing needs a proxy URL/);
  }
  assert.equal((await readAccounts(configPath)).length, 1, 'nothing was added by the refused runs');
});

test('login --api --routing refuses a proxy that does not answer, before it asks for the key', async () => {
  const dead = await closedPort({ exclude: [await listenerPort()] });
  const configPath = await writeConfig([]);
  const res = await runCli(configPath, ['login', '--api', '--name', 'r@example.com', '--routing', `socks5://127.0.0.1:${dead}`], { stdin: 'sk-ant-test\n' });
  assert.equal(res.code, 1);
  assert.match(res.stderr, /Routing proxy check failed/);
  assert.doesNotMatch(res.stderr, /Anthropic API key/, 'it never got as far as the prompt');
  assert.equal((await readAccounts(configPath)).length, 0);
});

// ── signing an already-routed account in again ───────────────

test('import --name <routed account> leaves through the routing that account already has', async () => {
  // The mock refuses every CONNECT after recording it, so the profile lookup
  // for api.anthropic.com is witnessed without reaching the real host. The
  // lookup then fails, and --name lets the import go ahead without it.
  const connects = [];
  const socks = startSocks5(connects, { refuse: true });
  const socksPort = await listen(socks);
  try {
    const stored = `socks5h://127.0.0.1:${socksPort}`;
    const configPath = await writeConfig([
      { name: 'routed@example.com', type: 'oauth', accessToken: 'old-token', refreshToken: 'old-refresh', routing: stored },
    ]);
    const json = JSON.stringify({ accessToken: 'new-token', refreshToken: 'new-refresh', expiresAt: Date.now() + 3600_000 });
    const res = await runCli(configPath, ['import', '--json', json, '--name', 'routed@example.com', '--no-check']);
    assert.equal(res.code, 0, res.stderr + res.stdout);
    assert.match(res.stdout, new RegExp(`Using the routing stored on "routed@example\\.com": socks5h://127\\.0\\.0\\.1:${socksPort}`));
    assert.deepEqual(connects, ['api.anthropic.com:443'], 'the profile lookup went to the account\'s proxy, by name (socks5h)');

    const accounts = await readAccounts(configPath);
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0].accessToken, 'new-token');
    assert.equal(accounts[0].routing, stored, 'a borrowed routing is used, not rewritten');
  } finally {
    socks.close();
  }
});

// The import's profile lookup was refused at the fleet proxy's closed port. A
// lookup that bypassed the proxy would fail some other way, or not at all.
function assertRefusedAtFleet(/** @type {{ stdout: string, stderr: string }} */ res, /** @type {number} */ fleet) {
  assert.match(res.stdout + res.stderr, new RegExp(`without profile detection — connect ECONNREFUSED 127\\.0\\.0\\.1:${fleet}$`, 'm'));
}

test('import --name <unrouted account> borrows nothing', async () => {
  // The fleet path is pointed at a port nothing listens on, so the unrouted
  // profile lookup fails there instead of reaching the real host.
  const fleet = await closedPort({ exclude: [await listenerPort()] });
  const connects = [];
  const socks = startSocks5(connects, { refuse: true });
  const socksPort = await listen(socks);
  try {
    const configPath = await writeConfig([
      { name: 'routed@example.com', type: 'oauth', accessToken: 'a', refreshToken: 'b', routing: `socks5h://127.0.0.1:${socksPort}` },
    ], { upstreamProxy: `http://127.0.0.1:${fleet}` });
    // A different name: a new entry, which must not inherit a neighbour's proxy.
    const json = JSON.stringify({ accessToken: 'new-token', refreshToken: 'new-refresh', expiresAt: Date.now() + 3600_000 });
    const res = await runCli(configPath, ['import', '--json', json, '--name', 'other@example.com']);
    assert.equal(res.code, 0, res.stderr + res.stdout);
    assert.doesNotMatch(res.stdout, /Using the routing stored/);
    assertRefusedAtFleet(res, fleet);
    assert.deepEqual(connects, [], 'the routed account\'s proxy saw nothing of it');
    const other = (await readAccounts(configPath)).find(a => a.name === 'other@example.com');
    assert.ok(other, 'the new entry was added');
    assert.equal('routing' in other, false);
  } finally {
    socks.close();
  }
});

test('--routing none sends the profile lookup through fleet egress and clears the stored routing', async () => {
  // The way out when a stored proxy is dead and the account needs a new
  // sign-in. Read before the URL parse, which takes a bare word for a proxy
  // HOST: `none` would otherwise become http://none:8080.
  const fleet = await closedPort({ exclude: [await listenerPort()] });
  const connects = [];
  const socks = startSocks5(connects, { refuse: true });
  const socksPort = await listen(socks);
  try {
    const configPath = await writeConfig([
      { name: 'routed@example.com', type: 'oauth', accessToken: 'old-token', refreshToken: 'old-refresh', routing: `socks5h://127.0.0.1:${socksPort}` },
    ], { upstreamProxy: `http://127.0.0.1:${fleet}` });
    const json = JSON.stringify({ accessToken: 'new-token', refreshToken: 'new-refresh', expiresAt: Date.now() + 3600_000 });
    const res = await runCli(configPath, ['import', '--json', json, '--name', 'routed@example.com', '--routing', 'none']);
    assert.equal(res.code, 0, res.stderr + res.stdout);
    assert.doesNotMatch(res.stdout, /Using the routing stored/);
    assertRefusedAtFleet(res, fleet);
    assert.deepEqual(connects, [], 'the stored proxy was not used');
    const [acct] = await readAccounts(configPath);
    assert.equal(acct.accessToken, 'new-token');
    assert.equal('routing' in acct, false, 'cleared, and the key is gone rather than null');
  } finally {
    socks.close();
  }

  const fresh = await writeConfig([]);
  const added = await runCli(fresh, ['login', '--api', '--name', 'plain@example.com', '--routing=none'], { stdin: 'sk-ant-test\n' });
  assert.equal(added.code, 0, added.stderr);
  assert.equal('routing' in (await readAccounts(fresh))[0], false, 'not a proxy named "none"');
});
