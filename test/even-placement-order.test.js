import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AccountManager } from '../src/account-manager.js';

// docs/routing.md lists the keys even placement compares, in order, and the
// rows here are generated from that list. A row ties two accounts on every key
// before the one that decides and lets it decide against a later key that
// favors the other account. Against the next key, every later key favors the
// other account where it can; against a key further on, the keys between tie,
// so a comparison that stops requiring one of them to tie changes the pick.
// Each row runs with the candidates in both orders, since the walk keeps the
// first of an exact tie and an order bug can hide behind array position.

const H = 3600_000;
const OPUS = 'claude-opus-5';
// One frozen instant, so a pressure tie is exact rather than a matter of how
// long the fixture took to build.
const START = Date.parse('2030-03-10T12:00:00Z');

/** Each docs label, the sort key the walk reads for it, and the one mode that reads it, if only one does. */
const LABELS = {
  'Priority': ['priority'],
  'Nearly spent': ['spent'],
  'Recent requests': ['requests', 'load'],
  'Active conversations': ['sessions'],
  'In flight': ['inFlight'],
  'Expiry pressure': ['pressure'],
  'Deadline': ['reset'],
};
const NAME = Object.fromEntries(Object.entries(LABELS).map(([label, [key]]) => [key, label]));
const LEAD = 'Placement compares the eligible accounts on these keys, in this order,';

/** The numbered list under LEAD, as `{ label, text }`, read as markdown reads it. */
function docsList() {
  const lines = readFileSync(new URL('../docs/routing.md', import.meta.url), 'utf8').split('\n');
  const at = lines.findIndex(l => l.startsWith(LEAD));
  assert.ok(at >= 0, `docs/routing.md no longer has the line starting "${LEAD}"`);
  const items = [];
  let blank = false;
  let end = lines.length;
  for (let n = at + 1; n < lines.length; n++) {
    const line = lines[n];
    const m = /^\d+\. \*\*(.+?)\*\*/.exec(line);
    if (m) items.push({ label: m[1], text: line });
    else if (!line.trim()) { blank = true; continue; }
    // A wrapped line continues its item; after a blank line only an indented one does.
    else if (items.length && (!blank || /^\s/.test(line))) items.at(-1).text += ` ${line.trim()}`;
    else { end = n; break; }
    blank = false;
  }
  assert.ok(items.length, `docs/routing.md: no numbered list right after the line starting "${LEAD}"`);
  const next = lines.findIndex((l, n) => n > end && (l.startsWith('#') || /^\d+\. \*\*/.test(l)));
  assert.ok(next < 0 || lines[next].startsWith('#'),
    `docs/routing.md:${end + 1} ends the list before the item at line ${next + 1}`);
  return items;
}
const LIST = docsList();

/** The keys a mode compares, in the docs order; a label the walk does not know is left to the label test. */
function order(mode) {
  return LIST.flatMap(({ label }) => {
    const [key, only] = LABELS[label] ?? [];
    return key && (!only || only === mode) ? [key] : [];
  });
}

function oauth(name) {
  return { name, type: 'oauth', accessToken: 't-' + name, refreshToken: 'r', expiresAt: START + H };
}

/**
 * One account. `used` and `hours` set the shared weekly window; `hours: null`
 * reports the utilization with no clock, which is how an account lands under
 * the band floor.
 * @typedef {{ priority: number, used: number, hours: number|null,
 *             requests: number, sessions: number, inFlight: number }} Spec
 */

/** @param {Record<string, Spec>} specs in candidate order */
function build(specs, mode) {
  const names = Object.keys(specs);
  const am = new AccountManager(names.map(oauth), 0.98,
    { distributeSessions: mode, expiryRouting: { enabled: true } });
  names.forEach((name, i) => {
    const s = specs[name];
    const a = am.accounts[i];
    a.probing = false;
    a.priority = s.priority;
    a.inFlight = s.inFlight;
    Object.assign(a.quota, { unified7d: s.used, unified7dReset: s.hours == null ? null : START + s.hours * H });
    // Recording a session routes one request, so `requests` is the total.
    assert.ok(s.requests >= s.sessions, 'fixture: each session counts as a request');
    for (let n = 0; n < s.sessions; n++) am.recordSession(`${name}-s${n}`, i, OPUS);
    for (let n = s.sessions; n < s.requests; n++) am.sessionTracker.noteRouted(i, START);
  });
  return am;
}

/** Each candidate's sort keys, read the way the walk reads them, but with requests read in every mode. */
function keysOf(am) {
  const candidates = am._bandedCandidates(null, OPUS);
  const pressures = am._rankedPressures(candidates, OPUS, START);
  const spent = am._belowBandFloor(candidates, OPUS, START);
  return Object.fromEntries(candidates.map((a, i) => [a.name, {
    priority: a.priority || 0,
    spent: spent[i],
    requests: am.sessionTracker.recentRequestsFor(a.index, START),
    sessions: am.sessionTracker.activeCountFor(a.index, START),
    inFlight: a.inFlight || 0,
    pressure: pressures[i],
    reset: am._rankedReset(a, OPUS, START),
  }]));
}

// The quota keys share one input, the weekly reading, so their fixture is
// searched for over these readings; every other key has an input of its own.
const QUOTA = ['spent', 'pressure', 'reset'];
const READINGS = [0, 0.5, 0.55, 0.75, 0.8, 0.95]
  .flatMap(used => [null, 5, 6, 10].map(hours => ({ used, hours })));

/** For a key with an input of its own, the `[win, lose]` values that favor each account; lower is better. */
const SIDES = { tie: [0, 0], win: [0, 1], lose: [1, 0] };

/** `win` against `lose` on one key: 'win', 'lose' or 'tie'. */
function relation(keys, key) {
  const w = keys.win[key];
  const l = keys.lose[key];
  return w < l ? 'win' : l < w ? 'lose' : 'tie';
}

const quotaReadings = new Map();
function quotaKeys(priority, win, lose) {
  const id = JSON.stringify([priority, win, lose]);
  if (!quotaReadings.has(id)) {
    const flat = { requests: 0, sessions: 0, inFlight: 0 };
    const am = build({
      win: { ...flat, ...win, priority: priority[0] },
      lose: { ...flat, ...lose, priority: priority[1] },
    }, 'even');
    quotaReadings.set(id, keysOf(am));
  }
  return quotaReadings.get(id);
}

/**
 * The pair a row wants, or null when the shared quota input cannot give it.
 * `want` says which account each key should favor; the keys in `must` have to
 * come out that way, and the search gets as many of the rest as it can.
 * @param {Record<string, 'tie'|'win'|'lose'>} want @param {string[]} must
 */
function fixture(want, must) {
  // A key the docs drop ties here, so the label test alone reports it.
  const side = (key, i) => SIDES[want[key] ?? 'tie'][i];
  // Requests start at 1 so they can cover a session on either side.
  const [win, lose] = [0, 1].map(i => ({
    priority: side('priority', i),
    requests: 1 + side('requests', i),
    sessions: side('sessions', i),
    inFlight: side('inFlight', i),
  }));
  let best = null;
  for (const w of READINGS) {
    for (const l of READINGS) {
      const k = quotaKeys([win.priority, lose.priority], w, l);
      // The band admits both, or the walk has nothing to compare.
      if (!k.win || !k.lose) continue;
      if (QUOTA.some(q => must.includes(q) && relation(k, q) !== want[q])) continue;
      const score = QUOTA.filter(q => relation(k, q) === want[q]).length;
      if (!best || score > best.score) best = { score, w, l };
    }
  }
  return best && { win: { ...win, ...best.w }, lose: { ...lose, ...best.l } };
}

function rows(mode) {
  const keys = order(mode);
  return keys.flatMap((decides, at) => {
    const base = Object.fromEntries(keys.map((k, i) => [k, i < at ? 'tie' : i === at ? 'win' : 'lose']));
    // A mode that ignores recent requests is given them against the winner.
    if (!keys.includes('requests')) base.requests = 'lose';
    const out = [{ decides, over: keys[at + 1] ?? null, want: base, must: keys.slice(0, at + 2), gap: [] }];
    for (let j = at + 2; j < keys.length; j++) {
      // The account held off as nearly spent has no window, so its pressure ranks
      // as absent: no weekly reading ties it on pressure or ranks it ahead there.
      if (decides === 'spent' && (keys[j] === 'pressure' || keys[j] === 'reset')) continue;
      const gap = keys.slice(at + 1, j);
      const want = { ...base, ...Object.fromEntries(gap.map(k => [k, 'tie'])) };
      out.push({ decides, over: keys[j], want, must: [...keys.slice(0, j + 1)], gap });
    }
    return out;
  });
}

test('the docs list names each key the walk compares, once', () => {
  const labels = LIST.map(i => i.label);
  assert.deepEqual(labels.filter(l => !(l in LABELS)), [], 'docs keys the walk does not compare');
  assert.deepEqual([...new Set(labels)], labels, 'a docs key listed twice');
  assert.deepEqual(Object.keys(LABELS).filter(l => !labels.includes(l)), [], 'keys the walk compares that the docs omit');
  for (const { label, text } of LIST) {
    const only = LABELS[label]?.[1];
    if (only) assert.ok(text.includes(`\`${only}\``), `docs item "${label}" no longer names \`${only}\` mode`);
  }
});

for (const mode of ['even', 'load']) {
  for (const row of rows(mode)) {
    const name = `${NAME[row.decides]} decides${row.over ? ` over ${NAME[row.over]}` : ''}`
      + (row.gap.length ? `, ${row.gap.map(k => NAME[k]).join(', ')} tied` : '');
    for (const first of ['win', 'lose']) {
      const second = first === 'win' ? 'lose' : 'win';
      test(`even placement (${mode}): ${name} [${first} first, ${second} second]`, t => {
        t.mock.timers.enable({ apis: ['Date'], now: START });
        const pair = fixture(row.want, row.must);
        assert.ok(pair, `no weekly reading gives ${row.must.join(', ')} as wanted`);
        const am = build({ [first]: pair[first], [second]: pair[second] }, mode);
        const read = keysOf(am);
        assert.deepEqual(Object.keys(read).sort(), ['lose', 'win'], 'the band admits both accounts');
        // Requests too: a mode that ignores them is given them against the winner.
        for (const key of [...row.must, 'requests']) assert.equal(relation(read, key), row.want[key], `fixture: ${key}`);
        assert.equal(am._pickLeastLoaded(null, OPUS).name, 'win');
      });
    }
  }
}

test('even placement: an exact tie on every key keeps the first candidate', t => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const same = { priority: 0, used: 0.5, hours: 10, requests: 1, sessions: 1, inFlight: 1 };
  const am = build({ first: same, second: same }, 'even');
  const read = keysOf(am);
  assert.deepEqual(read.first, read.second, 'fixture: every key ties');
  assert.equal(am._pickLeastLoaded(null, OPUS).name, 'first');
});
