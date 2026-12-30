import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { accountCredit, cycleBounds } from '../src/api-credit.js';
import { renderStatus, unavailableLine } from '../src/status-renderer.js';
import { TUI } from '../src/tui.js';
import { RemoteAccountManager } from '../src/tui-remote.js';

// How long a billing refusal holds an API key out (#796). A key with a
// `credit` setting has spent the cycle's credit, so it is held to the cycle's
// end; any other key backs off 5 min, 15 min, 1 h, then 3 h. Every hold is
// computed at an injected `now`, so none of this reads the clock against a
// duration. Where a test goes through getStatus or the renderers, which read
// the clock themselves, the hold is set from Date.now() and asserted by shape.

const MIN = 60_000;
const H = 60 * MIN;
const DAY = 24 * H;
const at = (/** @type {string} */ s) => Date.parse(s);
const iso = (/** @type {number|null} */ ms) => (ms == null ? null : new Date(ms).toISOString());

/**
 * A manager over `entries`, with the lines markBillingRejected prints kept
 * rather than written: one line per new hold is part of the contract.
 * @param {Record<string, any>[]} entries
 */
function fleet(entries) {
  const log = console.log;
  console.log = () => {};
  try {
    const am = new AccountManager(entries, 0.98);
    /** @type {string[]} */
    const lines = [];
    /** Run `fn` with console.error captured into `lines`. */
    const quiet = (/** @type {() => any} */ fn) => {
      const err = console.error;
      console.error = (/** @type {any[]} */ ...args) => { lines.push(args.join(' ')); };
      try { return fn(); } finally { console.error = err; }
    };
    return { am, lines, quiet };
  } finally {
    console.log = log;
  }
}

const creditKey = (/** @type {string} */ cycleStart) => ({ name: 'credit-key', type: 'apikey', apiKey: 'sk-ant-api03-credit', credit: { amount: 200, cycleStart } });
const plainKey = { name: 'plain-key', type: 'apikey', apiKey: 'sk-ant-api03-plain' };

test('a credit key refused mid-cycle is held until the cycle renews', () => {
  const { am, lines, quiet } = fleet([creditKey('2026-11-02')]);
  const now = at('2026-11-20T12:00:00Z');
  const until = quiet(() => am.markBillingRejected(0, now));
  assert.equal(iso(until), '2026-12-02T00:00:00.000Z');
  assert.equal(am.accounts[0].billingHold, 'credit');
  assert.equal(am.isBillingRejected(0, at('2026-12-01T23:59:59.999Z')), true);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /credit is spent until the cycle renews\. Held until 2026-12-02T00:00:00\.000Z/);
  // The renewal instant itself lets the next request ask again.
  assert.equal(am.isBillingRejected(0, until), false);
  assert.deepEqual([am.accounts[0].billingRejectedUntil, am.accounts[0].billingHold], [null, null]);
});

test('a refusal in the first two days of a cycle backs off instead: the renewal may not have landed', () => {
  const { am, quiet } = fleet([creditKey('2026-11-02')]);
  for (const when of ['2026-11-02T00:00:00Z', '2026-11-03T23:59:59Z']) {
    am.clearBillingRejected(0);
    const now = at(when);
    assert.equal(quiet(() => am.markBillingRejected(0, now)), now + 5 * MIN, when);
    assert.equal(am.accounts[0].billingHold, 'cooldown', when);
  }
  // Two days in, it is the whole cycle again.
  const now = at('2026-11-04T00:00:00Z');
  am.clearBillingRejected(0);
  assert.equal(quiet(() => am.markBillingRejected(0, now)), cycleBounds(2, now).end);
});

test('a key without credit backs off 5 min, 15 min, 1 h, then 3 h, and starts over after a served reply', () => {
  const { am, lines, quiet } = fleet([plainKey]);
  let now = at('2026-11-20T12:00:00Z');
  /** @type {number[]} */
  const holds = [];
  for (let i = 0; i < 5; i++) {
    const until = /** @type {number} */ (quiet(() => am.markBillingRejected(0, now)));
    holds.push(until - now);
    assert.equal(am.isBillingRejected(0, until), false, 'the hold lapses at its end');
    now = until + MIN;
  }
  assert.deepEqual(holds, [5 * MIN, 15 * MIN, H, 3 * H, 3 * H]);
  assert.equal(am.accounts[0].billingHold, null);
  assert.equal(lines.length, 5);
  assert.match(lines[0], /Retrying after 5 minutes\./);
  assert.match(lines[2], /Retrying after 1 hour\./);
  assert.match(lines[3], /Retrying after 3 hours\./);
  // A completion clears the hold and the count (server.js calls this on one).
  am.clearBillingRejected(0);
  assert.equal(quiet(() => am.markBillingRejected(0, now)), now + 5 * MIN);
});

test('a refusal while the hold is live does not lengthen the back-off or log again', () => {
  const { am, lines, quiet } = fleet([plainKey]);
  const now = at('2026-11-20T12:00:00Z');
  quiet(() => am.markBillingRejected(0, now));
  // Requests sent before the hold, refused after it: the same refusal, again.
  quiet(() => am.markBillingRejected(0, now + 1000));
  quiet(() => am.markBillingRejected(0, now + 2000));
  assert.equal(am.accounts[0].billingRejections, 1);
  assert.equal(am.accounts[0].billingRejectedUntil, now + 2000 + 5 * MIN);
  assert.equal(lines.length, 1);
});

test('re-enabling the account lifts a credit hold', () => {
  const { am, quiet } = fleet([creditKey('2026-11-02')]);
  const now = at('2026-11-20T12:00:00Z');
  quiet(() => am.markBillingRejected(0, now));
  am.setDisabled(0, false);
  assert.equal(am.isBillingRejected(0, now), false);
  assert.equal(am.accounts[0].billingHold, null);
});

test('a reload lifts a credit hold only when the credit setting it was worked out from changed', () => {
  const { am, quiet } = fleet([creditKey('2026-11-02')]);
  const now = at('2026-11-20T12:00:00Z');
  const reload = (/** @type {Record<string, any>} */ entry) => {
    const log = console.log;
    console.log = () => {};
    try { am.setCreditConfig(0, accountCredit(entry)); } finally { console.log = log; }
  };
  const held = () => am.isBillingRejected(0, now);

  quiet(() => am.markBillingRejected(0, now));
  reload(creditKey('2026-11-02'));
  assert.equal(held(), true, 'a reload that leaves the setting as it was keeps it');
  reload(creditKey('2026-10-02'));
  assert.equal(held(), true, 'the same renewal day in another month is the same setting');

  reload(creditKey('2026-11-05'));
  assert.equal(held(), false, 'a corrected renewal day lifts it');

  quiet(() => am.markBillingRejected(0, now));
  reload({ ...creditKey('2026-11-05'), credit: { amount: 100, cycleStart: '2026-11-05' } });
  assert.equal(held(), false, 'a corrected amount lifts it');

  quiet(() => am.markBillingRejected(0, now));
  reload({ ...plainKey, name: 'credit-key' });
  assert.equal(held(), false, 'removing the setting lifts it');
});

test('a reload leaves a plain key\'s back-off alone', () => {
  const { am, quiet } = fleet([plainKey]);
  const now = at('2026-11-20T12:00:00Z');
  quiet(() => am.markBillingRejected(0, now));
  am.setCreditConfig(0, null);
  assert.equal(am.isBillingRejected(0, now), true);
});

test('the hold is not persisted: the quota state a restart reads carries none of it', () => {
  const { am, quiet } = fleet([creditKey('2026-11-02')]);
  quiet(() => am.markBillingRejected(0));
  const saved = JSON.stringify(am.exportQuotaState());
  assert.doesNotMatch(saved, /billingRejected|billingHold/);
});

test('status says until when a credit key is held, and why', () => {
  const { am, quiet } = fleet([creditKey(new Date(Date.now() - 10 * DAY).toISOString().slice(0, 10)), plainKey]);
  quiet(() => { am.markBillingRejected(0); am.markBillingRejected(1); });
  const status = am.getStatus();
  const [credit, plain] = status.accounts;
  assert.equal(credit.billingHold, 'credit');
  assert.equal(credit.billingRejectedUntil, iso(am.accounts[0].billingRejectedUntil));
  assert.equal(plain.billingHold, 'cooldown');

  const text = renderStatus(status, { color: false });
  const day = /** @type {string} */ (credit.billingRejectedUntil).slice(0, 10);
  assert.match(text, new RegExp(`credit spent, held until ${day} 00:00 UTC \\(in \\d+d`));
  assert.match(text, /billing refused, retry in \d+m/);
  const plainPaint = { dim: (/** @type {string} */ s) => s, yellow: (/** @type {string} */ s) => s, red: (/** @type {string} */ s) => s };
  assert.match(/** @type {string} */ (unavailableLine(credit, plainPaint)), /credit is spent until the cycle renews/);
  assert.match(/** @type {string} */ (unavailableLine(plain, plainPaint)), /check billing or purchase credits/);
});

/** Render every account row at 120 columns, as render() draws them. */
function renderRows(/** @type {any} */ am, remote = false) {
  const tui = new TUI({
    accountManager: am, config: { proxy: { port: 1 }, accounts: [], routes: [] }, sx: null,
    saveConfig: async () => {}, syncAccounts: async () => 0, onQuit: () => {}, probeQuota: () => {}, remote,
  });
  const cols = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  const rows = Object.getOwnPropertyDescriptor(process.stdout, 'rows');
  Object.defineProperty(process.stdout, 'columns', { value: 120, configurable: true });
  Object.defineProperty(process.stdout, 'rows', { value: 60, configurable: true });
  /** @type {string[]} */
  const drawn = [];
  try {
    const real = tui._renderAcct.bind(tui);
    tui._renderAcct = (/** @type {any[]} */ ...args) => { const out = real(...args); drawn.push(out); return out; };
    tui._paint = () => {};
    tui.running = true;
    tui.render(true);
  } finally {
    if (cols) Object.defineProperty(process.stdout, 'columns', cols);
    if (rows) Object.defineProperty(process.stdout, 'rows', rows);
  }
  return drawn.map(r => r.replace(/\x1b\[[0-9;]*m/g, ''));
}

test('the TUI status column says how long the key is held, live and attached', () => {
  const { am, quiet } = fleet([creditKey(new Date(Date.now() - 10 * DAY).toISOString().slice(0, 10)), plainKey]);
  quiet(() => { am.markBillingRejected(0); am.markBillingRejected(1); });
  const remote = new RemoteAccountManager();
  remote.applyStatus(JSON.parse(JSON.stringify(am.getStatus())));
  for (const [where, rows] of /** @type {const} */ ([['live', renderRows(am)], ['attached', renderRows(remote, true)]])) {
    const row = (/** @type {string} */ name) => rows.find(r => r.includes(name)) ?? '';
    assert.match(row('credit-key'), /\bbill \d+d\b/, where);
    assert.match(row('plain-key'), /\bbill \d+m\b/, where);
  }
});
