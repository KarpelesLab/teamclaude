import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { RemoteAccountManager } from '../src/tui-remote.js';
import { TUI, bar } from '../src/tui.js';

// The label is overlaid on the bar's background, so its foreground must
// contrast with each fill color: black on green/yellow (both render light in
// many terminal themes), white only on red.
test('green and yellow fills use a black label', () => {
  assert.match(bar(0.5, 10), /\x1b\[42;30m/);
  assert.match(bar(0.8, 10), /\x1b\[43;30m/);
});

test('red fill keeps a white label', () => {
  assert.match(bar(0.95, 10), /\x1b\[41;97m/);
});

test('empty portion keeps gray-on-gray', () => {
  assert.match(bar(0.5, 10), /\x1b\[100;37m/);
});

// With a known window, color tracks burn rate: usage minus the share of the
// window already elapsed, not raw fill. A half-elapsed window (reset half the
// window away) is the fixed reference point for these.
const WINDOW = 60 * 60 * 1000;
const halfElapsedReset = () => Date.now() + WINDOW / 2; // 50% of the window gone

test('under pace is green even at high fill', () => {
  // 30% used, 50% elapsed -> diff -20 -> green, where raw 0.3 is also green but
  // the point is 0.8 flips too:
  assert.match(bar(0.3, 10, halfElapsedReset(), WINDOW), /\x1b\[42;30m/);
  // 60% used, 90% elapsed -> diff -30 -> green, though raw 0.6 would still be green;
  // use 88% used with 90% elapsed -> diff -2 -> green while raw 0.88 is red.
  assert.match(bar(0.88, 10, Date.now() + WINDOW * 0.1, WINDOW), /\x1b\[42;30m/);
});

test('slightly ahead of pace is yellow', () => {
  // 54% used, 50% elapsed -> diff 4 -> yellow.
  assert.match(bar(0.54, 10, halfElapsedReset(), WINDOW), /\x1b\[43;30m/);
});

test('well ahead of pace is orange (256-color background)', () => {
  // 62% used, 50% elapsed -> diff 12 -> orange.
  assert.match(bar(0.62, 10, halfElapsedReset(), WINDOW), /\x1b\[48;5;208;30m/);
});

test('far ahead of pace is red', () => {
  // 70% used, 50% elapsed -> diff 20 -> red.
  assert.match(bar(0.70, 10, halfElapsedReset(), WINDOW), /\x1b\[41;97m/);
});

test('without a window it falls back to raw utilization', () => {
  // Same 0.88 that read green at 10% elapsed with a window is plain yellow on
  // the raw thresholds here (0.7 <= 0.88 < 0.9), so the window genuinely changes
  // the verdict rather than the fill alone.
  assert.match(bar(0.88, 10), /\x1b\[43;30m/);
});

// Routing eligibility outranks pace. `_isNearQuota` bars an account whose bucket
// sits at or above the switch threshold, so a bar reading green there would
// contradict the `exhausted` status cell drawn next to it.
test('a bucket at the switch threshold is red however good the pace', () => {
  const almostOver = Date.now() + WINDOW * 0.01; // 99% of the window elapsed
  // 98% used against 99% elapsed: pace alone calls this green.
  assert.match(bar(0.98, 10, almostOver, WINDOW), /\x1b\[42;30m/);
  assert.match(bar(0.98, 10, almostOver, WINDOW, 0.98), /\x1b\[41;97m/);
});

test('below the threshold the pace still decides', () => {
  // 90% used against 99% elapsed, threshold 98%: still eligible, so pace rules
  // and the top end of the scale does not collapse into red.
  assert.match(bar(0.9, 10, Date.now() + WINDOW * 0.01, WINDOW, 0.98), /\x1b\[42;30m/);
});

// A window length with no reset timestamp is the same dead end as an elapsed
// one: there is no point in the window to measure against, so the raw scale
// decides rather than an elapsed share invented from a missing value.
test('a window with no reset timestamp uses the raw scale', () => {
  assert.match(bar(0.95, 10, undefined, WINDOW), /\x1b\[41;97m/);
  assert.match(bar(0.5, 10, null, WINDOW), /\x1b\[42;30m/);
});

test('the threshold also overrides the windowless raw scale', () => {
  // A token/request bar has no window, and a threshold can be set as low as 1%,
  // so raw fill under 70% can still be past the point of routing.
  assert.match(bar(0.65, 10), /\x1b\[42;30m/);
  assert.match(bar(0.65, 10, undefined, undefined, 0.6), /\x1b\[41;97m/);
});

// ── the label overlaid on the bar ───────────────────────────────────────────

// The label carries both the fill and the countdown when the bar is wide enough
// to hold them — as the CLI's quota line always has — and the countdown alone
// when it is not. At every width the row budget hands a bar, what must never
// happen is a truncated countdown: `2h3` is a different number, not a shorter
// one.

const plain = (/** @type {string} */ s) => s.replace(/\x1b\[[0-9;]*m/g, '').trim();

const H = 3600_000;
/** 2h30m away. Five columns, which is as wide as formatReset gets on the
 *  windows in play: the session bucket tops out at `4h59m` and a weekly one at
 *  `6d23h`. */
const inTwoAndAHalfHours = () => Date.now() + 2.5 * H;

test('a wide bar carries the percentage and the countdown, separated by a dot', () => {
  assert.equal(plain(bar(0.97, 20, inTwoAndAHalfHours())), '97% \u00b7 2h30m');
});

// The widest label this produces is 12 columns, so the widest bars are the ones
// that show both — and a bar at the default width does not. That is the price
// of the house separator, and it is the one the fallback exists to pay.
test('a bar exactly wide enough for both keeps both', () => {
  assert.equal(plain(bar(1, 12, inTwoAndAHalfHours())), '100% \u00b7 2h30m');
});

test('one column short, the percentage yields and the countdown stays whole', () => {
  assert.equal(plain(bar(1, 11, inTwoAndAHalfHours())), '2h30m');
  assert.equal(plain(bar(0.97, 10, inTwoAndAHalfHours())), '2h30m');
});

// Every width the row budget hands a bar, BAR_MIN through BAR_MAX. Whatever is
// drawn is one of the two fields entire, never a prefix of one — the countdown
// at its longest is exactly BAR_MIN columns, so the fallback always fits. Below
// BAR_MIN the backstop can force a narrower bar still, and there the
// pre-existing slice cuts whatever it is handed; that path is untouched.
test('no width from BAR_MIN up produces a half-drawn countdown', () => {
  for (let w = 5; w <= 20; w++) {
    const label = plain(bar(0.97, w, inTwoAndAHalfHours()));
    assert.ok(label === '97% \u00b7 2h30m' || label === '2h30m',
      `width ${w} drew "${label}", which is neither field whole`);
  }
});

// The percentage is the newer of the two fields, and the one an operator can
// send back: `quotaBarPercent: false` restores the countdown-only label.
test('the percentage can be turned off, leaving the countdown alone', () => {
  assert.equal(plain(bar(0.97, 20, inTwoAndAHalfHours(), undefined, undefined, false)), '2h30m');
});

// With no countdown there is nothing else for the bar to say, so the switch
// does not empty it.
test('turning the percentage off leaves it on a bar with no countdown', () => {
  assert.equal(plain(bar(0.45, 10, undefined, undefined, undefined, false)), '45%');
});

test('with no countdown to show, the percentage is the label', () => {
  assert.equal(plain(bar(0.45, 10)), '45%');
  assert.equal(plain(bar(0.45, 10, Date.now() - 60_000)), '45%');
});

test('a bar with no reading at all is unchanged', () => {
  assert.equal(plain(bar(null, 10)), '-');
  assert.equal(plain(bar(NaN, 10)), '-');
  // No percentage exists to pair with the countdown, so it stands alone.
  assert.equal(plain(bar(null, 10, inTwoAndAHalfHours())), '2h30m');
});

// The row renderer has to hand the live threshold to every bar it draws, or the
// clamp above never reaches the screen. Rendered, not called directly: the
// argument list is the thing under test.
function renderRow(quota, threshold = 0.98, config = {}) {
  const am = new AccountManager(
    [{ name: 'acct@example.com', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 }],
    threshold);
  Object.assign(am.accounts[0].quota, quota);
  const tui = new TUI({
    accountManager: am, config: { proxy: { port: 1 }, accounts: [], routes: [], ...config }, sx: null,
    saveConfig: async () => {}, syncAccounts: async () => 0, onQuit: () => {}, probeQuota: () => {},
  });
  const cols = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  const rows = Object.getOwnPropertyDescriptor(process.stdout, 'rows');
  Object.defineProperty(process.stdout, 'columns', { value: 100, configurable: true });
  Object.defineProperty(process.stdout, 'rows', { value: 40, configurable: true });
  let drawn = '';
  try {
    const real = tui._renderAcct.bind(tui);
    tui._renderAcct = (...args) => { const out = real(...args); drawn = out; return out; };
    tui._paint = () => {};
    tui.running = true;
    tui.render(true);
  } finally {
    if (cols) Object.defineProperty(process.stdout, 'columns', cols);
    if (rows) Object.defineProperty(process.stdout, 'rows', rows);
  }
  return drawn;
}

// The switch is read once per row and handed to every bar on it, so a row with
// the family bars drawn has four call sites to get wrong. Off is the default:
// a row with no setting reads as the switch off.
test('the row carries the percentage on every bar only when the switch is on', () => {
  const h = 3600_000;
  const quota = {
    unified5h: 0.42, unified5hReset: Date.now() + 2.5 * h,
    unified7d: 0.31, unified7dReset: Date.now() + 3 * 24 * h,
    unified7dSonnet: 0.22, unified7dSonnetReset: Date.now() + 3 * 24 * h,
    unified7dFable: 0.11, unified7dFableReset: Date.now() + 3 * 24 * h,
  };
  assert.match(plain(renderRow(quota, 0.98, { quotaBarPercent: true })), /31% \u00b7 3d/);
  const off = plain(renderRow(quota));
  assert.doesNotMatch(off, /%/);
  assert.doesNotMatch(plain(renderRow(quota, 0.98, { quotaBarPercent: false })), /%/);
  // The countdowns stay: the percentage is the only field the switch removes.
  assert.match(off, /2h30m/);
});

test('a spent session bucket renders red on the row, not just in bar()', () => {
  const h = 3600_000;
  // 99% of a 5h bucket with a minute left on the window: pace says green, and
  // the rotation has already stopped routing here.
  const spent = renderRow({ unified5h: 0.99, unified5hReset: Date.now() + 60_000, unified7d: 0.3, unified7dReset: Date.now() + 3 * 24 * h });
  assert.match(spent, /\x1b\[41;97m/);
  // Same window, same elapsed share, one point below the threshold: no red.
  const usable = renderRow({ unified5h: 0.97, unified5hReset: Date.now() + 60_000, unified7d: 0.3, unified7dReset: Date.now() + 3 * 24 * h });
  assert.doesNotMatch(usable, /\x1b\[41;97m/);
});

/** The SGR parameters of the bar drawn immediately after `label` on a row.
 *  Locating the bar by its own label keeps each assertion about one bucket,
 *  so a colour change in a neighbouring bar cannot satisfy it by accident. */
function fillAfter(row, label) {
  const rest = row.slice(row.indexOf(label) + label.length);
  const m = /\x1b\[([\d;]+)m/.exec(rest);
  return m && m[1];
}

// Each bucket is paced against its own window length, and mixing them up is
// invisible without a test: pace a five-hour bucket against a week and the
// elapsed share is always ~100%, so the bar reads green at every fill below the
// threshold — the exact failure the colouring exists to prevent.
test('the session bar is paced against five hours, not the weekly window', () => {
  const h = 3600_000;
  // Half of the session bucket spent an hour into it: 50% used, 20% elapsed,
  // diff 30 -> red. Against a seven-day window the same row reads green.
  const row = renderRow({
    unified5h: 0.5, unified5hReset: Date.now() + 4 * h,
    unified7d: 0.3, unified7dReset: Date.now() + 3 * 24 * h,
  });
  assert.equal(fillAfter(row, 'Ses '), '41;97');
});

test('the weekly bar is paced against seven days, not the session window', () => {
  const h = 3600_000;
  // 10% of the weekly bucket one day in: 14.3% elapsed, diff -4.3 -> green.
  // Against a five-hour window the elapsed share floors at 0 and it turns orange.
  const row = renderRow({
    unified5h: 0.05, unified5hReset: Date.now() + 4 * h,
    unified7d: 0.1, unified7dReset: Date.now() + 6 * 24 * h,
  });
  assert.equal(fillAfter(row, 'Wk  '), '42;30');
});

test('the family weekly bars are paced against seven days too', () => {
  const h = 3600_000;
  // Same shape as the weekly bar above, on the two buckets that carry their
  // window inline at the call site instead of through w1/w2 — and they are two
  // separate call sites, so both are asserted.
  const row = renderRow({
    unified5h: 0.05, unified5hReset: Date.now() + 4 * h,
    unified7d: 0.1, unified7dReset: Date.now() + 6 * 24 * h,
    unified7dSonnet: 0.1, unified7dSonnetReset: Date.now() + 6 * 24 * h,
    unified7dFable: 0.1, unified7dFableReset: Date.now() + 6 * 24 * h,
  });
  assert.equal(fillAfter(row, 'S7  '), '42;30');
  assert.equal(fillAfter(row, 'F7  '), '42;30');
});

// A reset timestamp in the past would give the pace arithmetic a fully-elapsed
// window and colour a nearly-spent bucket calm. In local mode it never gets the
// chance: _render calls refreshExpiredQuotas before it computes anything, so the
// bucket is already null and the bar takes the no-data fill.
test('an expired session window is cleared before the row is drawn', () => {
  const row = renderRow({
    unified5h: 0.95, unified5hReset: Date.now() - 60_000,
    unified7d: 0.3, unified7dReset: Date.now() + 3 * 24 * 3600_000,
  });
  assert.equal(fillAfter(row, 'Ses '), '100');
  assert.doesNotMatch(row, /95%/);
});

/** The same row, drawn from a server status payload instead of a local manager.
 *  Attach mode has no expiry sweep of its own — RemoteAccountManager leaves that
 *  to the server — so this is the path on which a stale window reaches a bar. */
function renderRemoteRow(quota, threshold = 0.98) {
  const am = new RemoteAccountManager();
  am.applyStatus({
    currentAccount: 'acct@example.com',
    switchThreshold: threshold,
    routes: [],
    sessions: { active: 0, known: 0, perAccount: {} },
    accounts: [{ name: 'acct@example.com', type: 'oauth', status: 'active', usage: {}, quota }],
  });
  const tui = new TUI({
    accountManager: am, config: { proxy: { port: 1 }, accounts: [], routes: [] }, sx: null,
    saveConfig: async () => {}, syncAccounts: async () => 0, onQuit: () => {},
    probeQuota: null, remote: true, applySwitch: async () => {},
  });
  const cols = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  const rows = Object.getOwnPropertyDescriptor(process.stdout, 'rows');
  Object.defineProperty(process.stdout, 'columns', { value: 100, configurable: true });
  Object.defineProperty(process.stdout, 'rows', { value: 40, configurable: true });
  let drawn = '';
  try {
    const real = tui._renderAcct.bind(tui);
    tui._renderAcct = (...args) => { const out = real(...args); drawn = out; return out; };
    tui._paint = () => {};
    tui.running = true;
    tui.render(true);
  } finally {
    if (cols) Object.defineProperty(process.stdout, 'columns', cols);
    if (rows) Object.defineProperty(process.stdout, 'rows', rows);
  }
  return drawn;
}

// An elapsed window carries no pace to measure, which is the same position as a
// bucket with no window at all — so the raw scale decides, as it does there.
// Without that, elapsed time reads as 100% of the window and every fill below
// the threshold comes out green, while the label falls back to the percentage
// because there is no countdown left: a green bar reading 95%, disagreeing with
// itself. The bar and its own label have to tell the same story whether or not
// the number under them is current.
test('an elapsed window falls back to the raw scale instead of reading green', () => {
  const row = renderRemoteRow({
    unified5h: 0.95, unified5hReset: Date.now() - 60_000,
    unified7d: 0.30, unified7dReset: Date.now() + 3 * 24 * 3600_000,
  });
  assert.equal(fillAfter(row, 'Ses '), '41;97');
  assert.match(row, /95%/);
});

// A third-party backend account's probed windows (quota.backend.windows) are
// the only quota it has: no unified readings, no metered Tok/Req. The row must
// draw them in the Ses/Wk slots, plus a Mon bar when a monthly window exists.
function renderBackendRow(backend, config = { quotaBarPercent: true }, width = 140, account = {}) {
  const am = new AccountManager(
    [{ name: 'kimi', type: 'apikey', apiKey: 'k', upstream: 'https://api.kimi.com/coding', ...account }],
    0.98);
  am.accounts[0].quota.backend = backend;
  const tui = new TUI({
    accountManager: am, config: { proxy: { port: 1 }, accounts: [], routes: [], ...config }, sx: null,
    saveConfig: async () => {}, syncAccounts: async () => 0, onQuit: () => {}, probeQuota: () => {},
  });
  const cols = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  const rows = Object.getOwnPropertyDescriptor(process.stdout, 'rows');
  Object.defineProperty(process.stdout, 'columns', { value: width, configurable: true });
  Object.defineProperty(process.stdout, 'rows', { value: 40, configurable: true });
  let drawn = '';
  let bw = null;
  try {
    const real = tui._renderAcct.bind(tui);
    // _renderAcct's second argument is the row's bar width from the budget.
    tui._renderAcct = (idx, bwArg, ...rest) => { const out = real(idx, bwArg, ...rest); drawn = out; bw = bwArg; return out; };
    tui._paint = () => {};
    tui.running = true;
    tui.render(true);
  } finally {
    if (cols) Object.defineProperty(process.stdout, 'columns', cols);
    else delete process.stdout.columns;
    if (rows) Object.defineProperty(process.stdout, 'rows', rows);
    else delete process.stdout.rows;
  }
  return { row: drawn, bw };
}

const BH = 3600_000;
const BACKEND = {
  label: 'Plan', text: 'x', utilization: 0.13, at: Date.now(),
  windows: {
    fiveHour: { utilization: 0.13, resetAt: Date.now() + 2 * BH },
    weekly: { utilization: 0.03, resetAt: Date.now() + 3 * 24 * BH },
    monthly: { utilization: 0.05, resetAt: Date.now() + 20 * 24 * BH },
  },
};

test('a backend account draws its probed windows as Ses/Wk/Mon bars', () => {
  const row = plain(renderBackendRow(BACKEND).row);
  assert.match(row, /Ses/);
  assert.match(row, /13%/, 'the five-hour window fills the Ses slot');
  assert.match(row, /Wk.*3%/);
  assert.match(row, /Mon.*5%/);
  assert.doesNotMatch(row, /Tok|Req/);
});

test('a backend account without a monthly window draws no Mon bar', () => {
  const noMonthly = { ...BACKEND, windows: { fiveHour: BACKEND.windows.fiveHour, weekly: BACKEND.windows.weekly } };
  const row = plain(renderBackendRow(noMonthly).row);
  assert.doesNotMatch(row, /Mon/);
  assert.match(row, /Ses.*13%/);
});

test('a spent monthly window in the Wk slot reddens at the weekly threshold and reads ⊘Mo', () => {
  // 99% a minute from reset: pace says green, so the red comes from the
  // threshold that holds the account.
  const raw = renderBackendRow({ ...BACKEND, windows: { fiveHour: BACKEND.windows.fiveHour,
    monthly: { utilization: 0.99, resetAt: Date.now() + 60_000 } } }).row;
  assert.match(plain(raw), /⊘Mo/);
  assert.match(raw.slice(raw.indexOf('⊘Mo')), /\x1b\[41;97m/);
});

test('a backend with no weekly window draws its monthly one in the Wk slot', () => {
  // The newer Kimi plans report 5h + monthly and no weekly window; an empty
  // Wk cell beside a missing Mon would hide the only long limit they have.
  const row = plain(renderBackendRow({ ...BACKEND, windows: { fiveHour: BACKEND.windows.fiveHour, monthly: BACKEND.windows.monthly } }).row);
  assert.doesNotMatch(row, /Wk/);
  assert.match(row, /Mon.*5%/);
  assert.match(row, /Ses.*13%/);
});

test('a balance-only backend reading keeps the metered row shape', () => {
  const row = plain(renderBackendRow({ label: 'Balance', text: '$25.81', utilization: null, at: Date.now() }).row);
  assert.doesNotMatch(row, /Ses|Mon/);
  assert.match(row, /Tok.*Req/, 'the metered slots stay');
});

// A backend row's Mon bar is budgeted in its own category: a backend account
// with a monthly window must not widen every Claude row's budget and push the
// S7/F7 family bars off a narrow terminal (#234's rule the other way around).
test('a backend monthly bar costs Claude rows nothing', () => {
  const claudeQuota = {
    unified5h: 0.42, unified5hReset: Date.now() + 2.5 * BH,
    unified7d: 0.31, unified7dReset: Date.now() + 3 * 24 * BH,
    unified7dSonnet: 0.22, unified7dSonnetReset: Date.now() + 3 * 24 * BH,
    unified7dFable: 0.11, unified7dFableReset: Date.now() + 3 * 24 * BH,
  };
  const build = (withBackend) => {
    const accounts = [{ name: 'max@example.com', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + BH }];
    if (withBackend) accounts.push({ name: 'kimi', type: 'apikey', apiKey: 'k', upstream: 'https://api.kimi.com/coding' });
    const am = new AccountManager(accounts, 0.98);
    Object.assign(am.accounts[0].quota, claudeQuota);
    if (withBackend) am.accounts[1].quota.backend = BACKEND;
    const tui = new TUI({
      accountManager: am, config: { proxy: { port: 1 }, accounts: [], routes: [], quotaBarPercent: true }, sx: null,
      saveConfig: async () => {}, syncAccounts: async () => 0, onQuit: () => {}, probeQuota: () => {},
    });
    const cols = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
    const rows = Object.getOwnPropertyDescriptor(process.stdout, 'rows');
    Object.defineProperty(process.stdout, 'columns', { value: 80, configurable: true });
    Object.defineProperty(process.stdout, 'rows', { value: 40, configurable: true });
    let claudeRow = '';
    let unifiedBw = null;
    try {
      const real = tui._renderAcct.bind(tui);
      // _renderAcct's second argument is the row's bar width, straight from
      // the category budget.
      tui._renderAcct = (idx, bw, ...rest) => {
        const out = real(idx, bw, ...rest);
        if (idx === 0) { claudeRow = out; unifiedBw = bw; }
        return out;
      };
      tui._paint = () => {};
      tui.running = true;
      tui.render(true);
    } finally {
      if (cols) Object.defineProperty(process.stdout, 'columns', cols);
      else delete process.stdout.columns;
      if (rows) Object.defineProperty(process.stdout, 'rows', rows);
      else delete process.stdout.rows;
    }
    return { claudeRow, unifiedBw };
  };
  const alone = build(false);
  const shared = build(true);
  assert.match(shared.claudeRow, /S7/, 'the family bars stay at the width where they fit without the backend');
  assert.match(shared.claudeRow, /F7/);
  assert.equal(shared.unifiedBw, alone.unifiedBw, "the Claude bars' budget is the same as without the backend");
});

test('the Mon bar honours the family budget the layout granted', () => {
  // _renderAcct(idx, bw, showBoth, routes, genRoutes, familyTarget, showFamily, ...):
  // with the family columns declined by the layout, the Mon bar must not draw
  // — the budget no longer reserves its width (#234).
  const am = new AccountManager(
    [{ name: 'kimi', type: 'apikey', apiKey: 'k', upstream: 'https://api.kimi.com/coding' }],
    0.98);
  am.accounts[0].quota.backend = BACKEND;
  const tui = new TUI({
    accountManager: am, config: { proxy: { port: 1 }, accounts: [], routes: [], quotaBarPercent: true }, sx: null,
    saveConfig: async () => {}, syncAccounts: async () => 0, onQuit: () => {}, probeQuota: () => {},
  });
  const without = plain(tui._renderAcct(0, 10, true, [], [], {}, false));
  assert.doesNotMatch(without, /Mon/);
  assert.match(without, /Ses.*13%.*Wk.*3%/s);
  const withFamily = plain(tui._renderAcct(0, 10, true, [], [], {}, true));
  assert.match(withFamily, /Mon.*5%/);
});

test('an expired monthly window reserves no Mon column', () => {
  const noMonthly = { fiveHour: BACKEND.windows.fiveHour, weekly: BACKEND.windows.weekly };
  const without = renderBackendRow({ ...BACKEND, windows: noMonthly }, undefined, 100).bw;
  const expired = renderBackendRow({ ...BACKEND, windows: { ...noMonthly, monthly: { utilization: 0.05, resetAt: Date.now() - 1000 } } }, undefined, 100).bw;
  const live = renderBackendRow({ ...BACKEND, windows: { ...noMonthly, monthly: BACKEND.windows.monthly } }, undefined, 100).bw;
  assert.equal(expired, without, 'an expired monthly window reserves no column');
  assert.ok(live < without, 'a live one does');
});

test('a bar slot filled from a backend window reddens at its own bucket\'s threshold, beside a unified one', () => {
  // A (hypothetical) upstream reporting its own weekly but no session window:
  // the Ses slot comes from the probe and holds the account as unified5h would.
  const am = new AccountManager(
    [{ name: 'kimi', type: 'apikey', apiKey: 'k', upstream: 'https://api.kimi.com/coding' }],
    0.98);
  Object.assign(am.accounts[0].quota, { unified7d: 0.3, unified7dReset: Date.now() + 3 * 24 * BH });
  am.accounts[0].quota.backend = { label: 'Plan', text: 'x', utilization: 0.99, at: Date.now(),
    windows: { fiveHour: { utilization: 0.99, resetAt: Date.now() + 60_000 } } };
  const tui = new TUI({
    accountManager: am, config: { proxy: { port: 1 }, accounts: [], routes: [], quotaBarPercent: true }, sx: null,
    saveConfig: async () => {}, syncAccounts: async () => 0, onQuit: () => {}, probeQuota: () => {},
  });
  const raw = tui._renderAcct(0, 12, true, [], [], {}, true);
  const afterSes = raw.slice(raw.indexOf('Ses'));
  const beforeWk = afterSes.slice(0, afterSes.indexOf('Wk'));
  assert.match(beforeWk, /\x1b\[41;97m/, 'the backend-filled Ses bar reddens at the fleet threshold');
});

test('an expired backend window is not drawn as current', () => {
  const expired = { ...BACKEND, windows: {
    fiveHour: { utilization: 0.95, resetAt: Date.now() - 1000 },
    weekly: BACKEND.windows.weekly,
  } };
  const row = plain(renderBackendRow(expired).row);
  assert.doesNotMatch(row, /95%/, 'a window past its reset is stale, not current');
  assert.match(row, /3%/);
});

test('backend bars redden at the threshold that holds the account', () => {
  const raw = renderBackendRow({ ...BACKEND, windows: { fiveHour: { utilization: 0.99, resetAt: Date.now() + 60_000 } } }).row;
  assert.match(raw, /\x1b\[41;97m/);
  assert.match(plain(raw), /99%/);
});

test('a spent backend weekly reads ⊘Wk, and a spent monthly beside it ⊘Mo', () => {
  const live = Date.now() + 60_000;
  const row = plain(renderBackendRow({ ...BACKEND, windows: { fiveHour: BACKEND.windows.fiveHour,
    weekly: { utilization: 1, resetAt: live }, monthly: { utilization: 1, resetAt: live } } }).row);
  assert.match(row, /⊘Wk.*⊘Mo/);
  assert.doesNotMatch(row, /⊘ /, 'both bars are drawn, so neither needs the trailing tag');
});

test('a held Mon bar reserves no width for a trailing tag the row never draws', () => {
  const live = Date.now() + 60_000;
  const beside = (/** @type {number} */ u, /** @type {number} */ w) => renderBackendRow({ ...BACKEND,
    windows: { ...BACKEND.windows, monthly: { utilization: u, resetAt: live } } }, undefined, w).bw;
  const inWkSlot = (/** @type {number} */ u, /** @type {number} */ w) => renderBackendRow({ ...BACKEND,
    windows: { fiveHour: BACKEND.windows.fiveHour, monthly: { utilization: u, resetAt: live } } }, undefined, w).bw;
  for (const w of [80, 90, 100]) {
    assert.equal(beside(0.99, w), beside(0.5, w), `a Mon column beside the weekly, ${w} columns`);
    assert.equal(inWkSlot(0.99, w), inWkSlot(0.5, w), `the month in the Wk slot, ${w} columns`);
  }
  // Two bars and no room for the Mon column: the mark becomes the tag, and is
  // budgeted. The account's own threshold widens the row with its `switch` tag
  // into the band where two bars fit and three do not.
  for (let w = 70; w <= 82; w += 2) {
    const row = plain(renderBackendRow({ ...BACKEND, windows: { ...BACKEND.windows, monthly: { utilization: 1, resetAt: live } } },
      undefined, w, { switchThreshold: 0.99 }).row);
    assert.ok([...row].length <= w, `${[...row].length} columns at ${w}: ${row}`);
  }
  // One bar: the month in the undrawn Wk slot is the tag, and is budgeted.
  const oneBar = plain(renderBackendRow({ ...BACKEND, windows: { fiveHour: BACKEND.windows.fiveHour,
    monthly: { utilization: 1, resetAt: live } } }, undefined, 60).row);
  assert.match(oneBar, /⊘ Mon/);
  assert.ok([...oneBar].length <= 60, `${[...oneBar].length} columns at 60: ${oneBar}`);
});

test('a tag held by a maxUsage cap below the threshold is budgeted, not cut off', () => {
  // One bar at 60 columns: the weekly is not drawn, so its mark is the tag.
  const width = 60;
  const { row } = renderBackendRow({ ...BACKEND, windows: { ...BACKEND.windows, weekly: { utilization: 0.6, resetAt: Date.now() + 60_000 } } },
    undefined, width, { maxUsage: { unified7d: 0.5 } });
  assert.match(plain(row), /⊘ Wk/);
  assert.ok([...plain(row)].length <= width, `${[...plain(row)].length} columns: ${plain(row)}`);
});

test('the separate Mon bar reddens at the weekly threshold', () => {
  // 99% a minute from the month's reset reads yellow by pace alone.
  const raw = renderBackendRow({ ...BACKEND, windows: { ...BACKEND.windows,
    monthly: { utilization: 0.99, resetAt: Date.now() + 60_000 } } }).row;
  // The first colour after the label's own reset is the bar's fill.
  assert.equal(/\x1b\[(?!0m)([\d;]+)m/.exec(raw.slice(raw.indexOf('⊘Mo') + 3))?.[1], '41;97');
});

test('a backend window with no reset clock carries no threshold', () => {
  // At a 0.5 threshold a 60% bar would redden; with no reset nothing gates on
  // it, so it keeps the raw-scale colour.
  const am = new AccountManager(
    [{ name: 'kimi', type: 'apikey', apiKey: 'k', upstream: 'https://api.kimi.com/coding' }],
    0.5);
  am.accounts[0].quota.backend = { label: 'Plan', text: 'x', utilization: 0.6, at: Date.now(),
    windows: { fiveHour: { utilization: 0.6, resetAt: null } } };
  const tui = new TUI({
    accountManager: am, config: { proxy: { port: 1 }, accounts: [], routes: [], quotaBarPercent: true }, sx: null,
    saveConfig: async () => {}, syncAccounts: async () => 0, onQuit: () => {}, probeQuota: () => {},
  });
  assert.doesNotMatch(tui._renderAcct(0, 12, true, [], [], {}, true), /\x1b\[41;97m/);
});

test('the percentage switch covers the backend bars too', () => {
  assert.match(plain(renderBackendRow(BACKEND).row), /13%/);
  assert.doesNotMatch(plain(renderBackendRow(BACKEND, { quotaBarPercent: false }).row), /%/);
});
