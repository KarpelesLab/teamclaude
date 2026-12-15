// Linked machines share Claude usage readings (#100, #101, usage-share.js). A
// fake clock drives every wait and the upstream read is scripted; nothing
// sleeps and nothing leaves the machine.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { Prober } from '../src/prober.js';
import { createProxyServer } from '../src/server.js';
import { peerRequest } from '../src/peers.js';
import { scopedWeeklyRows } from '../src/dashboard.js';
import { spendCapReached } from '../src/model.js';
import { freshestReading, parseSharedReadings, readingMatches, readPeerUsage, PEER_READINGS_TTL_MS, SHARED_READING_FRESH_MS } from '../src/usage-share.js';

const MIN = 60_000;
const UUID = '00000000-0000-4000-8000-000000000001';
const ORG = '00000000-0000-4000-8000-0000000000aa';

function oauth(name, extra = {}) {
  return { name, type: 'oauth', accessToken: 't-' + name, expiresAt: Date.now() + 3600_000, accountUuid: UUID, orgUuid: ORG, ...extra };
}

const limited = () => ({ error: 'HTTP 429: Rate limited. Please try again later.', status: 429, retryAt: null });
const usage = (u) => ({ fiveHour: { utilization: u, resetAt: 1 }, sevenDay: { utilization: u / 2, resetAt: 2 } });
const shared = (u, readAt, extra = {}) => ({ accountUuid: UUID, orgUuid: ORG, readAt, usage: usage(u), peer: 'hermes', ...extra });

/**
 * A prober over one account whose upstream read is `answer` and whose linked
 * machines hold `peers.readings`. The clock starts at the real time, so the
 * account's traffic stamps (Date.now) and the probe's reading times compare.
 */
function setup(answer, account = oauth('a')) {
  const am = new AccountManager([account], 0.98);
  const clock = { t: Date.now() };
  const calls = [];
  const peers = { readings: [], asks: 0 };
  const prober = new Prober(am, {
    jitterMs: () => 0, intervalMs: 0, now: () => clock.t, log: () => {},
    probeFn: async (cred) => { calls.push(cred); return answer(cred, clock.t); },
    peerReadingsFn: async () => { peers.asks++; return peers.readings; },
  });
  const nextCycle = (ms) => { clock.t += Math.max(ms, PEER_READINGS_TTL_MS); };
  return { am, clock, calls, peers, prober, nextCycle, row: () => prober.getStatus().accounts[0] };
}

test('a reading matches only the same account in the same organization, by uuid', () => {
  const r = { accountUuid: UUID, orgUuid: ORG };
  assert.equal(readingMatches({ accountUuid: UUID, orgUuid: ORG }, r), true);
  assert.equal(readingMatches({ accountUuid: UUID, orgUuid: 'other' }, r), false);
  assert.equal(readingMatches({ accountUuid: 'other', orgUuid: ORG }, r), false);
  assert.equal(readingMatches({ accountUuid: UUID, orgName: 'Acme' }, r), false, 'an org name is not enough: two orgs can share one');
  assert.equal(readingMatches({ accountUuid: UUID }, r), false, 'an org that cannot be compared is no match');
  assert.equal(readingMatches({ orgUuid: ORG }, r), false);
});

test('a peer reply keeps the well-formed rows and drops the rest', () => {
  const now = 1_000_000_000;
  const good = { accountUuid: UUID, orgUuid: ORG, readAt: now - MIN, usage: usage(0.4) };
  const rows = parseSharedReadings({
    readings: [
      good,
      null,
      { ...good, accountUuid: '' },
      { ...good, readAt: 'soon' },
      { ...good, readAt: now + 2 * MIN },
      { ...good, usage: [] },
      { ...good, usage: { error: 'HTTP 429' } },
      { ...good, readAt: now + 30_000 },
      { ...good, orgUuid: undefined },
      { ...good, usage: {} },
      { ...good, usage: { fiveHour: { utilization: 'lots' }, sevenDay: null } },
      { ...good, usage: { ...usage(0.4), extra: 'dropped' } },
      { ...good, usage: { fiveHour: { utilization: null, resetAt: 5 }, sevenDay: { utilization: 0.3, resetAt: 6 } } },
      { ...good, usage: { fiveHour: { utilization: null, resetAt: 5 }, sevenDay: null } },
    ],
  }, now);
  assert.deepEqual(rows, [
    { accountUuid: UUID, orgUuid: ORG, readAt: now - MIN, usage: usage(0.4) },
    { accountUuid: UUID, orgUuid: ORG, readAt: now + 30_000, usage: usage(0.4) },
    { accountUuid: UUID, orgUuid: ORG, readAt: now - MIN, usage: usage(0.4) },
    { accountUuid: UUID, orgUuid: ORG, readAt: now - MIN, usage: { fiveHour: { utilization: null, resetAt: 5 }, sevenDay: { utilization: 0.3, resetAt: 6 } } },
  ], 'a clock slightly ahead keeps its time; far ahead, no org, no figure at all or a bad bucket is dropped; unknown keys are stripped; a window named without its figure is kept');
  assert.deepEqual(parseSharedReadings({}, now), []);
  assert.deepEqual(parseSharedReadings(null, now), []);
});

test('one linked machine down or refusing costs nothing from the others', async () => {
  const now = 1_000_000_000;
  const peers = [
    { name: 'down', url: 'http://127.0.0.1:1', apiKey: 'k' },
    { name: 'old', url: 'http://127.0.0.1:2', apiKey: 'k' },
    { name: 'garbled', url: 'http://127.0.0.1:3', apiKey: 'k' },
    { name: 'hermes', url: 'http://127.0.0.1:4', apiKey: 'k' },
  ];
  const asked = [];
  const request = async (peer, rest) => {
    asked.push(`${peer.name} ${rest}`);
    if (peer.name === 'down') throw new Error('connect ECONNREFUSED');
    if (peer.name === 'old') return { status: 404, body: Buffer.from('{}') };
    if (peer.name === 'garbled') return { status: 200, body: Buffer.from('not json') };
    return { status: 200, body: Buffer.from(JSON.stringify({ readings: [{ accountUuid: UUID, orgUuid: ORG, readAt: now - MIN, usage: usage(0.4) }] })) };
  };
  const got = await readPeerUsage(peers, { request: /** @type {any} */ (request), now: () => now });
  assert.deepEqual(asked.sort(), ['down usage-readings', 'garbled usage-readings', 'hermes usage-readings', 'old usage-readings']);
  assert.deepEqual(got, [{ accountUuid: UUID, orgUuid: ORG, readAt: now - MIN, usage: usage(0.4), peer: 'hermes' }]);
});

test('a linked machine that keeps the socket busy without answering is cut off at the wall-clock limit', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const request = () => new Promise(() => {});
    const pending = readPeerUsage([{ name: 'slow', url: 'http://127.0.0.1:1', apiKey: 'k' }], { request: /** @type {any} */ (request), timeoutMs: 3000 });
    mock.timers.tick(3000);
    assert.deepEqual(await pending, []);
  } finally {
    mock.timers.reset();
  }
});

test('the freshest matching reading wins, and only one newer than ours and under the limit', () => {
  const now = 1_000_000_000;
  const account = { accountUuid: UUID, orgUuid: ORG };
  const a = shared(0.1, now - 2 * MIN, { peer: 'a' });
  const b = shared(0.2, now - MIN, { peer: 'b' });
  const wrong = shared(0.9, now - 1000, { peer: 'c', orgUuid: 'other' });
  assert.equal(freshestReading([a, b, wrong], account, { since: 0, now })?.peer, 'b');
  assert.equal(freshestReading([a, b], account, { since: now - MIN, now }), null, 'not newer than the one held');
  assert.equal(freshestReading([shared(0.1, now - SHARED_READING_FRESH_MS)], account, { since: 0, now }), null, 'too old');
});

test('an account waiting out a 429 takes a linked machine\'s fresh reading at once', async () => {
  const { am, clock, calls, peers, prober, nextCycle, row } = setup(() => limited());
  await prober.probeAll();
  assert.equal(calls.length, 1);
  assert.equal(typeof row().retryAt, 'number', 'our own read was refused');
  assert.match(row().error, /429/);

  nextCycle(1000);
  const readAt = clock.t - 30_000;
  peers.readings = [shared(0.4, readAt)];
  await prober.probeAll();

  assert.equal(calls.length, 1, 'the endpoint is not asked again');
  const r = row();
  assert.equal(r.status, 'ok');
  assert.equal(r.error, null);
  assert.equal(r.retryAt, null, 'the dashboard no longer shows "Rate limited"');
  assert.equal(r.from, 'hermes');
  const q = am.accounts[0].quota;
  assert.equal(q.unified5h, 0.4);
  assert.equal(q.unified7d, 0.2);
  assert.equal(q.unified5hSeenAt, readAt, 'the bars are dated by when hermes read them, not now');
});

test('a Retry-After the usage endpoint sent is not shown while a linked reading covers the account', async () => {
  const { clock, peers, prober, nextCycle, row } = setup((_, now) => ({ ...limited(), retryAt: now + 20 * MIN }));
  await prober.probeAll();
  assert.equal(typeof row().retryAt, 'number');

  nextCycle(1000);
  peers.readings = [shared(0.4, clock.t - 10_000)];
  await prober.probeAll();
  assert.equal(row().retryAt, null, 'covered by hermes, so not "Rate limited"');
  assert.equal(typeof prober.usageRetryAt(prober.am.accounts[0]), 'number', 'the wait still holds back our own read');

  clock.t += SHARED_READING_FRESH_MS;
  assert.equal(typeof row().retryAt, 'number', 'once the copy ages out the wait shows again');
});

test('the card\'s Refresh quota button takes a linked machine\'s reading during a 429 wait', async () => {
  const { am, clock, calls, peers, prober, nextCycle } = setup(() => limited());
  await prober.probeAll();
  nextCycle(1000);
  peers.readings = [shared(0.6, clock.t - 10_000)];
  const res = await prober.probeOne(am.accounts[0]);
  assert.equal(res.probed, true);
  assert.equal(res.status.from, 'hermes');
  assert.equal(am.accounts[0].quota.unified5h, 0.6);
  assert.equal(calls.length, 1);
});

test('a fresh reading on a linked machine replaces our own read, not just our 429 wait', async () => {
  const { am, clock, calls, peers, prober } = setup(() => usage(0.9));
  peers.readings = [shared(0.3, clock.t - 20_000)];
  await prober.probeAll();
  assert.equal(calls.length, 0, 'no read of our own while hermes holds a fresh one');
  assert.equal(am.accounts[0].quota.unified5h, 0.3);
});

test('a probe that takes a linked reading still reads the account profile', async () => {
  const am = new AccountManager([oauth('a')], 0.98);
  const profiles = [];
  const prober = new Prober(am, {
    jitterMs: () => 0, intervalMs: 0, log: () => {},
    probeFn: async () => usage(0.9),
    profileFn: async (cred) => { profiles.push(cred); return { email: 'demo-a@example.com' }; },
    peerReadingsFn: async () => [shared(0.3, Date.now() - 20_000)],
  });
  await prober.probeAll();
  assert.equal(am.accounts[0].quota.unified5h, 0.3, 'the linked reading stood in');
  assert.equal(profiles.length, 1, 'the profile costs no quota, so it is read all the same');
  assert.equal(am.accounts[0].email, 'demo-a@example.com');
});

test('with no linked reading fresh enough, the probe reads for itself', async () => {
  const { am, clock, calls, peers, prober } = setup(() => usage(0.7));
  peers.readings = [shared(0.3, clock.t - SHARED_READING_FRESH_MS - 1000)];
  await prober.probeAll();
  assert.equal(calls.length, 1, 'a stale copy does not stand in');
  assert.equal(am.accounts[0].quota.unified5h, 0.7);
  assert.equal(prober.getStatus().accounts[0].from, null);
});

test('our own reading handed back by a linked machine does not stop us reading', async () => {
  const { clock, calls, peers, prober, nextCycle } = setup(() => usage(0.5));
  await prober.probeAll();
  assert.equal(calls.length, 1);
  const [mine] = prober.sharedReadings();
  peers.readings = [{ ...mine, peer: 'hermes' }];
  nextCycle(2 * MIN);
  await prober.probeAll();
  assert.equal(calls.length, 2, 'a copy of our own reading is not newer than it');
  assert.ok(prober.sharedReadings()[0].readAt > mine.readAt);
  assert.equal(clock.t, prober.sharedReadings()[0].readAt);
});

test('a copy held from a linked machine stands in until it is too old, then we read', async () => {
  const { clock, calls, peers, prober, nextCycle, row } = setup(() => usage(0.8));
  const readAt = clock.t - 10_000;
  peers.readings = [shared(0.2, readAt)];
  await prober.probeAll();
  assert.equal(calls.length, 0);

  peers.readings = [];
  nextCycle(MIN);
  await prober.probeAll();
  assert.equal(calls.length, 0, 'reading now would only take hermes\'s slot');
  assert.equal(row().from, 'hermes');

  clock.t = readAt + SHARED_READING_FRESH_MS;
  await prober.probeAll();
  assert.equal(calls.length, 1, 'the copy aged out, so this machine takes over the reads');
  assert.equal(row().from, null);
});

test('a linked reading older than the account\'s own traffic does not move the bars back', async () => {
  const { am, clock, calls, peers, prober } = setup(() => usage(0.9));
  const q = am.accounts[0].quota;
  q.unified5h = 0.55;
  q.unified5hSeenAt = clock.t - 5_000;
  peers.readings = [shared(0.1, clock.t - 60_000)];
  await prober.probeAll();
  assert.equal(calls.length, 0);
  assert.equal(q.unified5h, 0.55, 'the newer traffic header stands');
  assert.equal(q.unified5hSeenAt, clock.t - 5_000);
});

test('a linked reading older than a Fable header this proxy saw leaves that bucket alone', async () => {
  const { am, clock, peers, prober } = setup(() => usage(0.9));
  const q = am.accounts[0].quota;
  q.unified7dFable = 0.5;
  q.unified7dFableSeenAt = clock.t - 5_000;
  q.unified7dSonnet = 0.3;
  q.unified7dSonnetSeenAt = clock.t - 5_000;
  const older = { ...usage(0.2), sevenDayFable: { utilization: 0.1, resetAt: 3 }, scopedWeeklyListed: true };
  peers.readings = [{ ...shared(0.2, clock.t - 60_000), usage: older }];
  await prober.probeAll();
  assert.equal(q.unified5h, 0.2, 'the session and weekly bars, older on this machine, take the reading');
  assert.equal(q.unified7dFable, 0.5, 'not overwritten by the older figure');
  assert.equal(q.unified7dSonnet, 0.3, 'not cleared by a payload older than it');
});

test('a linked reading older than our bars still brings its spend, and leaves the session window alone', async () => {
  const { am, clock, peers, prober } = setup(() => usage(0.9));
  const q = am.accounts[0].quota;
  q.unified5h = 0.55;
  q.unified5hSeenAt = clock.t - 5_000;
  q.unified7d = 0.3;
  q.unified7dSeenAt = clock.t - 5_000;
  q.spend = { enabled: true, usedMinor: 1900, limitMinor: null, currency: 'USD', exponent: 2 };
  const spend = { enabled: true, usedMinor: 2500, limitMinor: null, currency: 'USD', exponent: 2 };
  // A weekly-only payload: applied as fresh it would say the session window is gone.
  const older = { fiveHour: null, sevenDay: { utilization: 0.1, resetAt: 2 }, spend };
  peers.readings = [{ ...shared(0, clock.t - 60_000), usage: older }];
  await prober.probeAll();
  assert.equal(q.unified5h, 0.55, 'the newer session reading is not cleared');
  assert.equal(q.unified7d, 0.3, 'the newer weekly reading stands');
  assert.deepEqual(q.spend, spend, 'no header carries spend, so the newest reading of it is this one');
  assert.equal(spendCapReached(20, q.spend), true, 'a $20 cap now binds');
});

test('a linked reading older than a Fable header does not move the dashboard\'s Fable row back', async () => {
  const { am, clock, peers, prober } = setup(() => usage(0.9));
  const q = am.accounts[0].quota;
  q.unified7dFable = 0.75;
  q.unified7dFableSeenAt = clock.t - 5_000;
  q.scopedWeekly = { fable: { utilization: 0.75, resetAt: 3 } };
  const older = {
    ...usage(0.2),
    sevenDayFable: { utilization: 0.1, resetAt: 3 },
    scopedWeekly: { fable: { utilization: 0.1, resetAt: 3 }, opus: { utilization: 0.4, resetAt: 4 } },
    scopedWeeklyListed: true,
  };
  peers.readings = [{ ...shared(0.2, clock.t - 60_000), usage: older }];
  await prober.probeAll();
  const rows = Object.fromEntries(scopedWeeklyRows(q).map(r => [r.family, r.utilization]));
  assert.deepEqual(rows, { fable: 0.75, opus: 0.4 }, 'the Fable row keeps the header figure; the other family takes the reading');
});

test('a linked reading does not cancel our own 429 backoff once the copy goes stale', async () => {
  const { am, clock, calls, peers, prober, nextCycle, row } = setup(() => limited());
  const account = am.accounts[0];
  // Three refusals in a row: the backoff doubles to longer than a copy stays fresh.
  for (let i = 0; i < 3; i++) {
    await prober.probeAll();
    if (i < 2) clock.t = /** @type {number} */ (prober.usageRetryAt(account));
  }
  assert.equal(calls.length, 3);
  const until = /** @type {number} */ (prober.usageRetryAt(account));

  nextCycle(1000);
  const readAt = clock.t - 10_000;
  peers.readings = [shared(0.4, readAt)];
  await prober.probeAll();
  assert.equal(row().retryAt, null, 'covered by hermes');

  peers.readings = [];
  clock.t = readAt + SHARED_READING_FRESH_MS;
  assert.ok(clock.t < until, 'the copy ages out before our backoff does');
  await prober.probeAll();
  assert.equal(calls.length, 3, 'no read of our own before the backoff ends');
  assert.equal(row().retryAt, until, 'and the wait shows again');

  clock.t = until;
  await prober.probeAll();
  assert.equal(calls.length, 4);
});

test('a reading from a clock a little ahead is dated now and not taken twice', async () => {
  const { am, clock, peers, prober, nextCycle } = setup(() => usage(0.9));
  const readAt = clock.t + 30_000;
  peers.readings = [shared(0.4, readAt)];
  await prober.probeAll();
  const q = am.accounts[0].quota;
  assert.equal(q.unified5hSeenAt, clock.t, 'the bars are never dated in the future');
  assert.equal(prober.sharedReadings()[0].readAt, readAt, 'passed on with the time its source gave it');

  q.unified5h = 0.6;
  nextCycle(1000);
  await prober.probeAll();
  assert.equal(q.unified5h, 0.6, 'the same sample offered again is not applied again');
});

test('a reading of the same account in another organization is not used', async () => {
  const { am, clock, calls, peers, prober } = setup(() => usage(0.7));
  peers.readings = [shared(0.1, clock.t - 10_000, { orgUuid: 'another-org' })];
  await prober.probeAll();
  assert.equal(calls.length, 1);
  assert.equal(am.accounts[0].quota.unified5h, 0.7);
});

test('the linked machines are asked once per cycle, not once per account', async () => {
  const am = new AccountManager([oauth('a'), oauth('b', { accountUuid: '00000000-0000-4000-8000-000000000002' }), oauth('c', { accountUuid: '00000000-0000-4000-8000-000000000003' })], 0.98);
  let asks = 0;
  const prober = new Prober(am, {
    jitterMs: () => 0, intervalMs: 0, log: () => {},
    probeFn: async () => usage(0.5),
    peerReadingsFn: async () => { asks++; return []; },
  });
  await prober.probeAll();
  assert.equal(asks, 1);
});

test('a linked machine that throws leaves the probe reading for itself', async () => {
  const am = new AccountManager([oauth('a')], 0.98);
  let calls = 0;
  const prober = new Prober(am, {
    jitterMs: () => 0, intervalMs: 0, log: () => {},
    probeFn: async () => { calls++; return usage(0.5); },
    peerReadingsFn: async () => { throw new Error('boom'); },
  });
  await prober.probeAll();
  assert.equal(calls, 1);
  assert.equal(am.accounts[0].quota.unified5h, 0.5);
});

test('what a proxy publishes is the normalized reading and the ids, never a token', async () => {
  const { prober, clock } = setup(() => usage(0.5));
  await prober.probeAll();
  const out = prober.sharedReadings();
  assert.deepEqual(out, [{ accountUuid: UUID, orgUuid: ORG, readAt: clock.t, usage: usage(0.5) }]);
  assert.doesNotMatch(JSON.stringify(out), /t-a/);
});

test('an account without an accountUuid or orgUuid is not published, since no peer could match it', async () => {
  for (const missing of [{ accountUuid: undefined }, { orgUuid: undefined }]) {
    const { prober } = setup(() => usage(0.5), oauth('a', missing));
    await prober.probeAll();
    assert.deepEqual(prober.sharedReadings(), []);
  }
});

const listen = (s) => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));

/** One proxy, in process, with its own prober publishing on its control route. */
async function machine(name, { answer, peers = [] }) {
  const account = oauth(`${name}@example.com`);
  const am = new AccountManager([account], 0.98);
  const calls = [];
  const config = {
    proxy: { apiKey: `tc-${name}`, trustLoopback: false, clientKeys: [{ name: 'laptop', key: `tc-${name}-client` }] },
    upstream: 'http://127.0.0.1:1', upstreamProxy: false, autoUpdate: false,
  };
  const hooks = {};
  const prober = new Prober(am, {
    jitterMs: () => 0, intervalMs: 0, log: () => {},
    probeFn: async (cred) => { calls.push(cred); return answer(); },
    peerReadingsFn: () => readPeerUsage(peers, { request: peerRequest }),
  });
  hooks.sharedUsageReadings = () => prober.sharedReadings();
  const server = createProxyServer(am, config, hooks);
  const port = await listen(server);
  const stop = () => { server.closeAllConnections?.(); server.close(); };
  return { am, prober, calls, port, stop, url: `http://127.0.0.1:${port}`, key: config.proxy.apiKey, client: `tc-${name}-client` };
}

test('the route answers the proxy key, and refuses a client key and no key', async () => {
  const hermes = await machine('hermes', { answer: () => usage(0.4) });
  try {
    await hermes.prober.probeAll();
    const get = (key) => fetch(`${hermes.url}/teamclaude/usage-readings`, { headers: key ? { 'x-api-key': key } : {} });
    const ok = await get(hermes.key);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    const body = await ok.json();
    assert.equal(body.readings.length, 1);
    assert.equal(body.readings[0].accountUuid, UUID);
    assert.deepEqual(body.readings[0].usage, usage(0.4));
    assert.doesNotMatch(JSON.stringify(body), /t-hermes/);

    const asClient = await get(hermes.client);
    assert.equal(asClient.status, 403);
    await asClient.arrayBuffer();
    const noKey = await get(null);
    assert.equal(noKey.status, 401);
    await noKey.arrayBuffer();
  } finally {
    hermes.stop();
  }
});

test('two linked proxies over HTTP: one reads upstream, the other copies it instead of getting 429', async () => {
  const hermes = await machine('hermes', { answer: () => usage(0.42) });
  let hubble;
  try {
    hubble = await machine('hubble', { answer: () => limited(), peers: [{ name: 'hermes', url: hermes.url, apiKey: hermes.key }] });
    await hermes.prober.probeAll();
    assert.equal(hermes.calls.length, 1);

    await hubble.prober.probeAll();
    assert.equal(hubble.calls.length, 0, 'hubble never asked the endpoint');
    const row = hubble.prober.getStatus().accounts[0];
    assert.equal(row.status, 'ok');
    assert.equal(row.retryAt, null);
    assert.equal(row.from, 'hermes');
    assert.equal(hubble.am.accounts[0].quota.unified5h, 0.42);

    const [copy] = hubble.prober.sharedReadings();
    assert.equal(copy.readAt, hermes.prober.sharedReadings()[0].readAt);
  } finally {
    hubble?.stop();
    hermes.stop();
  }
});
