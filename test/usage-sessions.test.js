import { test as nodeTest, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { SCHEMA_VERSION, schemaVersion } from '../src/usage/schema.js';
import { closeUsageStore, openUsageStore, usageStoreAvailable } from '../src/usage/db.js';
import { recordRequest } from '../src/usage/record.js';

const USAGE_STORE_AVAILABLE = usageStoreAvailable();

// node:sqlite needs Node 22.5+; on an older Node these skip (the store opens disabled there).
const test = USAGE_STORE_AVAILABLE ? nodeTest : nodeTest.skip;
const DatabaseSync = USAGE_STORE_AVAILABLE ? /** @type {any} */ (process).getBuiltinModule('node:sqlite').DatabaseSync : null;

const T0 = Date.UTC(2026, 11, 4, 12, 0, 0);
const SESSION = '3f6b2a4e-1c9d-4e8a-9b7f-0a1b2c3d4e5f';
const REQUEST = 'req_011CAbcDefGhiJklMnoPqr';

// The schema exactly as version 2 shipped it: version 1 plus the V2 columns.
// Copied rather than imported on purpose: MIGRATIONS is append-only, so a file
// in this shape is one somebody still has, and a fixture that tracked the
// current source could not prove the migration runs against it.
const V2 = `
CREATE TABLE IF NOT EXISTS dim (
  id    INTEGER PRIMARY KEY,
  kind  TEXT NOT NULL,
  label TEXT NOT NULL,
  UNIQUE (kind, label)
);

CREATE TABLE IF NOT EXISTS usage (
  ts          INTEGER NOT NULL,
  caller_id   INTEGER NOT NULL,
  model_id    INTEGER NOT NULL,
  account_id  INTEGER NOT NULL,
  tokens      INTEGER NOT NULL,
  input       INTEGER NOT NULL,
  cache_read  INTEGER NOT NULL,
  cache_write INTEGER NOT NULL,
  output      INTEGER NOT NULL,
  status      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS usage_group ON usage (caller_id, model_id, account_id, ts, tokens);
CREATE INDEX IF NOT EXISTS usage_ts ON usage (ts);

CREATE TABLE IF NOT EXISTS usage_hourly (
  caller_id   INTEGER NOT NULL,
  model_id    INTEGER NOT NULL,
  account_id  INTEGER NOT NULL,
  hour        INTEGER NOT NULL,
  req         INTEGER NOT NULL,
  tokens      INTEGER NOT NULL,
  input       INTEGER NOT NULL,
  cache_read  INTEGER NOT NULL,
  cache_write INTEGER NOT NULL,
  output      INTEGER NOT NULL,
  refusals    INTEGER NOT NULL,
  PRIMARY KEY (caller_id, model_id, account_id, hour)
) WITHOUT ROWID;

ALTER TABLE usage ADD COLUMN cost_micro INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage ADD COLUMN capped INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage_hourly ADD COLUMN capped INTEGER NOT NULL DEFAULT 0;
`;

/** @type {string[]} */
const dirs = [];
/** @type {any[]} */
const stores = [];

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'teamclaude-usage-sessions-'));
  dirs.push(dir);
  return dir;
}

/** @param {{ path?: string, sessions?: boolean }} [opts] */
function openStore({ path, sessions } = {}) {
  const store = openUsageStore({ path: path ?? join(tempDir(), 'usage.db'), now: () => T0, ...(sessions === undefined ? {} : { sessions }) });
  stores.push(store);
  return store;
}

/** A database file in the shape version 2 left behind, with `rows` usage rows. */
function writeV2File(/** @type {string} */ path, rows = 0) {
  const db = new DatabaseSync(path);
  db.exec(V2);
  db.exec("INSERT INTO dim (kind, label) VALUES ('caller', 'ci-agent'), ('model', 'claude-opus-5'), ('account', 'acct-a')");
  for (let i = 0; i < rows; i++) {
    db.prepare(`INSERT INTO usage (ts, caller_id, model_id, account_id, tokens, input, cache_read, cache_write, output, status, cost_micro, capped)
      VALUES (?, 1, 2, 3, 30, 10, 0, 0, 20, 200, 0, 0)`).run(T0 + i);
  }
  db.exec('PRAGMA user_version = 2');
  db.close();
  return path;
}

/** @param {any} store */
function idRows(store) {
  return store.db.prepare('SELECT session_id, request_id FROM usage ORDER BY ts').all().map((/** @type {any} */ r) => ({ ...r }));
}

/** @param {any} store */
function columns(store, table = 'usage') {
  return store.db.prepare(`PRAGMA table_info(${table})`).all().map((/** @type {any} */ r) => r.name);
}

after(() => {
  for (const store of stores) closeUsageStore(store);
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

test('a v2 file gains the two id columns, and its rows read NULL in them', () => {
  const path = writeV2File(join(tempDir(), 'usage.db'), 2);

  const store = openStore({ path, sessions: true });

  assert.equal(store.disabled, false);
  assert.equal(schemaVersion(store.db), SCHEMA_VERSION);
  assert.ok(columns(store).includes('session_id'));
  assert.ok(columns(store).includes('request_id'));
  assert.deepEqual(idRows(store), [
    { session_id: null, request_id: null },
    { session_id: null, request_id: null },
  ]);
  // A new row in the migrated file is written in full.
  assert.equal(recordRequest(store, { ts: T0 + 10, caller: 'ci-agent', model: 'claude-opus-5', account: 'acct-a', sessionId: SESSION, requestId: REQUEST }), true);
  assert.deepEqual(idRows(store)[2], { session_id: SESSION, request_id: REQUEST });
});

test('the hourly rollup gains no id columns', () => {
  const store = openStore({ sessions: true });

  assert.equal(columns(store, 'usage_hourly').some((name) => /session|request/.test(name)), false);
});

test('a store opened without sessions stores NULL ids even when they are passed', () => {
  const store = openStore();

  assert.equal(store.sessions, false);
  recordRequest(store, { ts: T0, caller: 'a', model: 'm', account: 'acct-a', sessionId: SESSION, requestId: REQUEST });

  assert.deepEqual(idRows(store), [{ session_id: null, request_id: null }]);
});

test('a store opened with sessions stores well-formed ids and NULL for the rest', () => {
  const store = openStore({ sessions: true });

  const cases = [
    [SESSION, REQUEST],
    [undefined, undefined],
    [null, null],
    ['', ''],
    ['has space', 'req\n1'],
    ['x'.repeat(129), 42],
  ];
  for (const [i, [sessionId, requestId]] of cases.entries()) {
    recordRequest(store, { ts: T0 + i, caller: 'a', model: 'm', account: 'acct-a', sessionId, requestId });
  }

  assert.deepEqual(idRows(store), [
    { session_id: SESSION, request_id: REQUEST },
    ...Array.from({ length: cases.length - 1 }, () => ({ session_id: null, request_id: null })),
  ]);
});

test('two sessions in one hour still fold into one rollup row', () => {
  const store = openStore({ sessions: true });

  recordRequest(store, { ts: T0, caller: 'a', model: 'm', account: 'acct-a', input: 1, sessionId: 'session-one' });
  recordRequest(store, { ts: T0 + 1, caller: 'a', model: 'm', account: 'acct-a', input: 2, sessionId: 'session-two' });

  const hourly = store.db.prepare('SELECT req, input FROM usage_hourly').all().map((/** @type {any} */ r) => ({ ...r }));
  assert.deepEqual(hourly, [{ req: 2, input: 3 }]);
});

/** @param {http.Server} server @returns {Promise<number>} */
function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(/** @type {import('node:net').AddressInfo} */ (server.address()).port)));
}

/**
 * Send one request through a proxy whose upstream answers with a `request-id`
 * header, and return the usage row's ids once the request has ended.
 * @param {{ sessions?: boolean }} opts
 */
async function proxiedIds({ sessions }) {
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json', 'request-id': REQUEST });
      res.end(JSON.stringify({ type: 'message', usage: { input_tokens: 10, output_tokens: 5 } }));
    });
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager([{ name: 'a', type: 'apikey', apiKey: 'k-a' }], 0.98);
  const usageStore = openUsageStore({ path: ':memory:', ...(sessions === undefined ? {} : { sessions }) });
  /** @type {() => void} */
  let ended = () => {};
  const requestEnded = new Promise((resolve) => { ended = () => resolve(undefined); });
  // onRequestEnd is called after the row is written, in the same finally block.
  const proxy = createProxyServer(am, { proxy: {}, upstream: `http://127.0.0.1:${upstreamPort}` }, { onRequestEnd: () => ended() }, null, null, null, { usageStore });
  const proxyPort = await listen(proxy);
  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-claude-code-session-id': SESSION },
      body: JSON.stringify({ model: 'x', messages: [] }),
    });
    assert.equal(res.status, 200);
    await res.text();
    await requestEnded;
    return idRows(usageStore);
  } finally {
    proxy.closeAllConnections?.();
    await new Promise(r => proxy.close(r));
    upstream.closeAllConnections?.();
    await new Promise(r => upstream.close(r));
    closeUsageStore(usageStore);
  }
}

test('with sessions on, a forwarded request records the session and the upstream request id', async () => {
  assert.deepEqual(await proxiedIds({ sessions: true }), [{ session_id: SESSION, request_id: REQUEST }]);
});

test('by default, a forwarded request records neither id', async () => {
  assert.deepEqual(await proxiedIds({}), [{ session_id: null, request_id: null }]);
});
