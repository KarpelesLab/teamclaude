// The Updates card on the dashboard's Settings page (dashboard.js): what each
// machine's row says for each phase of /teamclaude/update, which machines Update
// all reaches, how linked machines are reached, and how fast the card asks again.
// The page's script runs here against a small fake DOM that keeps the tree the
// page builds, so a test reads what the card shows rather than what it calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderDashboardHtml, inlineScripts, updateRequest, updateRowView, updateOutcome } from '../src/dashboard.js';

const REV_A = 'a'.repeat(40);
const REV_B = 'b1c2d3e4f5'.padEnd(40, '0');
const RUNNING = { version: '1.1.27', revision: REV_A, startedAt: '2026-01-01T00:00:00Z' };

/** A GET answer, with `phase` and whatever else the case needs. */
const view = (phase, extra = {}) => ({ ok: true, phase, stuck: false, running: RUNNING, updater: { kind: 'systemd', every: null, installedAt: 'x' }, requestedAt: null, run: null, log: [], ...extra });
const run = (state, extra = {}) => ({ state, step: null, mode: 'handoff', from: REV_A, to: REV_B, startedAt: 'S', finishedAt: 'F', message: '', ...extra });

// ── What a row says ─────────────────────────────────────────

const ago = ts => `T+${ts}`;
const row = (status, body, extra = {}) => updateRowView({ status, body, ...extra }, ago);

test('each phase says what is happening, in the card\'s words', () => {
  const cases = [
    [view('unavailable'), 'Not set up. On its host, run `teamclaude update compose install` in the checkout docker compose builds.'],
    [view('idle'), 'Ready'],
    [view('idle', { updater: { kind: 'systemd', every: '1d', installedAt: 'x' } }), 'Ready · checks for updates every 1d'],
    [view('requested'), 'Waiting for the host to start…'],
    [view('requested', { stuck: true }), 'The host has not picked this up. Check `teamclaude update compose status` on that host.'],
    [view('running', { run: run('running', { step: 'pull' }) }), 'Pulling from GitHub…'],
    [view('running', { run: run('running', { step: 'build' }) }), 'Building the new version; the current one keeps serving…'],
    [view('running', { run: run('running', { step: 'start' }) }), 'Starting the new version beside the current one…'],
    [view('running', { run: run('running', { step: 'switch' }) }), 'Moving traffic to the new version…'],
    [view('running', { stuck: true, run: run('running', { step: 'build', startedAt: 'S' }) }), 'This update seems to have stopped (started T+S).'],
    [view('updated', { run: run('updated') }), 'Updated aaaaaaa → b1c2d3e T+F'],
    [view('current', { run: run('current', { from: REV_B, to: REV_B }) }), 'Up to date (b1c2d3e) T+F'],
    [view('failed', { run: run('failed', { message: 'build failed: exit 1' }) }), 'Update failed: build failed: exit 1'],
    [view('rolled-back', { run: run('rolled-back', { message: 'health check timed out' }) }), 'The new version did not come up; the previous one is back. health check timed out'],
  ];
  for (const [body, text] of cases) assert.equal(row(200, body).text, text);
});

test('the version column is the version with the short revision when it is known', () => {
  assert.equal(row(200, view('idle')).version, '1.1.27 (aaaaaaa)');
  assert.equal(row(200, view('idle', { running: { version: '1.1.27', revision: null, startedAt: 'x' } })).version, '1.1.27');
});

test('a machine that cannot be read says why instead of an error code', () => {
  assert.equal(row(404, { ok: false }).text, 'Runs a version without the Update button; update it once by hand.');
  assert.equal(row(502, { ok: false, unreachable: true }).text, 'Offline');
  assert.equal(row(401, {}).text, 'This key is not allowed to update this machine.');
  assert.equal(row(403, {}).text, 'This key is not allowed to update this machine.');
  assert.equal(row(500, { error: 'boom' }).text, 'Could not read its update status (HTTP 500): boom.');
  assert.equal(updateRowView(null, ago).text, 'Checking…');
});

test('a machine that vanishes while updating is reconnecting, one that was idle is offline', () => {
  const mid = view('running', { run: run('running', { step: 'switch' }) });
  assert.equal(row(0, {}, { last: mid }).text, 'Reconnecting…');
  assert.equal(row(0, {}, { last: mid }).busy, true, 'it keeps being asked quickly');
  assert.equal(row(502, { unreachable: true }, { last: mid }).text, 'Reconnecting…');
  assert.equal(row(502, { unreachable: true }, { last: view('idle') }).text, 'Offline');
  // The same failed request on a machine that was not updating is a blip, not an outage.
  assert.equal(row(0, {}, { last: view('idle') }).text, 'Reconnecting…');
  assert.equal(row(0, {}, { last: view('idle') }).busy, false);
});

test('the button is on only when a click can start an update', () => {
  const on = (status, body, extra) => row(status, body, extra).canUpdate;
  assert.equal(on(200, view('idle')), true);
  assert.equal(on(200, view('current', { run: run('current') })), true);
  assert.equal(on(200, view('failed', { run: run('failed') })), true);
  assert.equal(on(200, view('requested')), false);
  assert.equal(on(200, view('running', { run: run('running') })), false);
  assert.equal(on(200, view('requested', { stuck: true })), true, 'a stuck one can be tried again');
  assert.equal(on(200, view('running', { stuck: true, run: run('running') })), true);
  assert.equal(on(200, view('unavailable')), false);
  assert.equal(on(404, {}), false);
  assert.equal(on(502, { unreachable: true }), false);
  assert.equal(on(403, {}), false);
  assert.equal(on(0, {}), false);
  assert.equal(on(200, view('idle'), { posting: true }), false, 'not twice while the request is on its way');
});

test('only a failed or rolled-back update offers its log', () => {
  const lines = ['pull ok', 'build: exit 1'];
  assert.deepEqual(row(200, view('failed', { run: run('failed'), log: lines })).log, lines);
  assert.deepEqual(row(200, view('rolled-back', { run: run('rolled-back'), log: lines })).log, lines);
  assert.equal(row(200, view('updated', { run: run('updated'), log: lines })).log, null);
  assert.equal(row(200, view('idle')).log, null);
});

test('a request is the same path for every machine, with the key in a header and no body', () => {
  const get = updateRequest('GET', 'k');
  assert.equal(get.url, '/teamclaude/update');
  assert.deepEqual(get.init, { method: 'GET', headers: { 'x-api-key': 'k' } });
  const post = updateRequest('POST', null);
  assert.equal(post.init.method, 'POST');
  assert.equal(post.init.headers['x-api-key'], '');
  assert.equal('body' in post.init, false);
});

test('a refused or failed start says why; an accepted one says nothing', () => {
  assert.equal(updateOutcome(202, { ok: true }), null);
  assert.deepEqual(updateOutcome(409, { ok: false, error: 'no updater is installed' }), { kind: 'error', text: 'Could not start the update: no updater is installed' });
  assert.deepEqual(updateOutcome(500, {}), { kind: 'error', text: 'Could not start the update (HTTP 500)' });
  assert.equal(updateOutcome(0, null).kind, 'error');
  assert.equal(updateOutcome(403, {}).text, 'This key is not allowed to update this machine.');
});

// ── The page ────────────────────────────────────────────────

/** A DOM element that keeps what the page builds in it. Unknown members absorb calls. */
function fakeEl(all, tag = 'div') {
  const listeners = new Map();
  let text = '';
  const target = {
    tag, style: {}, value: '', className: '', disabled: false, children: [],
    appendChild(c) { target.children.push(c); return c; },
    prepend(c) { target.children.unshift(c); return c; },
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
    listens: type => (listeners.get(type) || []).length > 0,
    fire(type, ev) { for (const fn of listeners.get(type) || []) fn.call(proxy, ev); },
    focus() {},
  };
  const proxy = new Proxy(target, {
    get(t, p) {
      if (p === 'textContent') return text + t.children.map(c => c.textContent).join('');
      return p in t ? t[p] : () => fakeEl(all);
    },
    set(t, p, v) {
      if (p === 'textContent') { text = String(v); t.children = []; } else t[p] = v;
      return true;
    },
  });
  all.push(proxy);
  return proxy;
}

/** Every descendant, depth first. */
const walk = (e) => [e, ...(e.children || []).flatMap(walk)];
const byClass = (e, cls) => walk(e).filter(x => String(x.className).split(' ').includes(cls));

/**
 * Boot the page on Settings. `routes` maps a URL to a `{status, body}`, a
 * function returning one (called at each ask), or 'fail' for a request that
 * errors the way a dropped connection does. A URL with no route never answers.
 */
async function boot(routes, { peers = [], instance = { name: 'hermes', host: 'h', custom: true }, caller = { kind: 'operator', client: null, refused: [] }, storedInstance = null } = {}) {
  const all = [];
  const els = new Map();
  const byId = id => { if (!els.has(id)) els.set(id, fakeEl(all)); return els.get(id); };
  const store = new Map(storedInstance ? [['teamclaude-dashboard-instance', storedInstance]] : []);
  const localStorage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
  const calls = [];
  const table = {
    '/teamclaude/status': { status: 200, body: { accounts: [], peers, instance, caller } },
    '/teamclaude/peers': { status: 200, body: { peers, self: instance } },
    ...routes,
  };
  const fetch = (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', key: init.headers && init.headers['x-api-key'] });
    let r = table[url];
    if (typeof r === 'function') r = r({ url, method: init.method || 'GET' });
    if (r === 'fail') return Promise.reject(new TypeError('fetch failed'));
    if (!r) return new Promise(() => {});
    return Promise.resolve({ status: r.status, ok: r.status >= 200 && r.status < 300, json: async () => r.body });
  };
  const timers = [];
  const setTimeout_ = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
  const clearTimeout_ = id => { if (id) timers[id - 1] = null; };
  const documentElement = { setAttribute() {}, removeAttribute() {}, getAttribute: () => null };
  const document = { getElementById: byId, createElement: tag => fakeEl(all, tag), createElementNS: (_ns, tag) => fakeEl(all, tag), documentElement, activeElement: null };
  const location = { hash: '#settings', hostname: '', origin: '', reload() {} };
  const script = inlineScripts(renderDashboardHtml()).at(-1);
  new Function('document', 'localStorage', 'fetch', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'location', script)(
    document, localStorage, fetch, () => 1, () => {}, setTimeout_, clearTimeout_, location);
  const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(r => setImmediate(r)); };
  await flush();
  const page = {
    calls, table, byId, all, flush,
    /** What the card shows for each machine, with its button and status cell. */
    shown() {
      const names = byClass(byId('updList'), 'um');
      const versions = byClass(byId('updList'), 'uv');
      const statuses = byClass(byId('updList'), 'us');
      const buttons = byClass(byId('updList'), 'ub').map(td => td.children[0]);
      return names.map((n, i) => ({ machine: n.textContent, version: versions[i].textContent, status: statuses[i].children[0].textContent, button: buttons[i], statusCell: statuses[i] }));
    },
    pending: () => timers.filter(Boolean),
    /** Run the next pending timer and let its reads land. */
    async tick() { const t = timers.findIndex(Boolean); assert.ok(t >= 0, 'a read is scheduled'); const { fn } = timers[t]; timers[t] = null; fn(); await flush(); },
    clickLabelled: label => {
      const el = all.slice().reverse().find(e => e.textContent === label && e.listens('click'));
      assert.ok(el, `no clickable ${label}`);
      el.fire('click');
    },
  };
  return page;
}
const OK_SELF = (phase = 'idle', extra = {}) => ({ status: 200, body: view(phase, extra) });

test('the Settings page carries the Updates card, with its hint', () => {
  const html = renderDashboardHtml();
  const settings = html.slice(html.indexOf('<section id="page-settings"'));
  assert.ok(settings.includes('id="updates"'), 'the card is on the Settings page');
  assert.match(settings, /<b>Updates<\/b>/);
  assert.ok(settings.includes('id="updAll"') && settings.includes('>Update all<'));
  assert.ok(settings.includes('Each machine pulls the branch its checkout follows, builds it while the current version keeps serving, checks the new one, then moves traffic over without dropping requests.'));
});

test('this machine comes first under its instance name, then each linked machine, each read through the relay', async () => {
  const peers = [{ name: 'desk', url: 'http://100.64.0.2:3456', state: 'online' }, { name: 'my box', url: 'http://100.64.0.3:3456', state: 'online' }];
  const page = await boot({
    '/teamclaude/update': OK_SELF('idle'),
    '/teamclaude/peers/desk/update': OK_SELF('current', { run: run('current', { from: REV_B, to: REV_B, finishedAt: new Date(Date.now() - 5 * 60000).toISOString() }), running: { version: '1.1.28', revision: REV_B, startedAt: 'x' } }),
    '/teamclaude/peers/my%20box/update': { status: 404, body: { ok: false } },
  }, { peers });
  const rows = page.shown();
  assert.deepEqual(rows.map(r => r.machine), ['hermes', 'desk', 'my box']);
  assert.deepEqual(rows.map(r => r.version), ['1.1.27 (aaaaaaa)', '1.1.28 (b1c2d3e)', '—']);
  assert.deepEqual(rows.map(r => r.status), ['Ready', 'Up to date (b1c2d3e) 5m ago', 'Runs a version without the Update button; update it once by hand.']);
  assert.deepEqual(rows.map(r => r.button.disabled), [false, false, true]);
  const reads = page.calls.filter(c => c.url.endsWith('/update')).map(c => `${c.method} ${c.url}`).sort();
  assert.deepEqual(reads, ['GET /teamclaude/peers/desk/update', 'GET /teamclaude/peers/my%20box/update', 'GET /teamclaude/update']);
});

test('a command in a status is shown as code, so it can be read and copied', async () => {
  const page = await boot({ '/teamclaude/update': OK_SELF('unavailable') });
  const cell = page.shown()[0].statusCell;
  assert.deepEqual(walk(cell).filter(e => e.tag === 'code').map(e => e.textContent), ['teamclaude update compose install']);
  assert.equal(page.shown()[0].status, 'Not set up. On its host, run teamclaude update compose install in the checkout docker compose builds.');
  assert.equal(page.shown()[0].button.disabled, true);
});

test('an unreachable linked machine reads Offline, and a key without access says so', async () => {
  const peers = [{ name: 'desk', url: 'u', state: 'offline' }, { name: 'nas', url: 'u', state: 'online' }];
  const page = await boot({
    '/teamclaude/update': OK_SELF('idle'),
    '/teamclaude/peers/desk/update': { status: 502, body: { ok: false, unreachable: true } },
    '/teamclaude/peers/nas/update': { status: 403, body: { ok: false } },
  }, { peers });
  const rows = page.shown();
  assert.deepEqual(rows.map(r => r.status), ['Ready', 'Offline', 'This key is not allowed to update this machine.']);
  assert.deepEqual(rows.map(r => r.button.disabled), [false, true, true]);
});

test('a caller who may not use the update control is not shown the card or asked anything', async () => {
  const page = await boot({}, { caller: { kind: 'client', client: 'laptop', refused: ['/teamclaude/update'] } });
  assert.equal(page.byId('updates').style.display, 'none');
  assert.deepEqual(page.calls.filter(c => c.url.endsWith('/update')), []);
});

test('a page showing a linked machine updates that one, through the relay', async () => {
  const peers = [{ name: 'desk', url: 'u', state: 'online' }];
  const page = await boot({
    '/teamclaude/peers/desk/status': { status: 200, body: { accounts: [], peers: [{ name: 'its-own-link', url: 'u', state: 'online' }], caller: { kind: 'operator', client: null, refused: [] } } },
    '/teamclaude/peers/desk/update': OK_SELF('idle'),
  }, { storedInstance: 'desk', peers });
  assert.deepEqual(page.shown().map(r => r.machine), ['desk']);
  // Its own links are not this page's to reach.
  assert.deepEqual(page.calls.filter(c => c.url.endsWith('/update')).map(c => c.url), ['/teamclaude/peers/desk/update']);
});

test('Update all posts to every machine whose button is on, and only those', async () => {
  const peers = ['busy', 'old', 'down', 'ready'].map(name => ({ name, url: 'u', state: 'online' }));
  const page = await boot({
    '/teamclaude/update': OK_SELF('idle'),
    '/teamclaude/peers/busy/update': OK_SELF('running', { run: run('running', { step: 'build' }) }),
    '/teamclaude/peers/old/update': { status: 404, body: {} },
    '/teamclaude/peers/down/update': { status: 502, body: { unreachable: true } },
    '/teamclaude/peers/ready/update': OK_SELF('failed', { run: run('failed', { message: 'm' }) }),
  }, { peers });
  assert.equal(page.byId('updAll').disabled, false);
  page.calls.length = 0;
  page.byId('updAll').fire('click');
  const posts = page.calls.filter(c => c.method === 'POST').map(c => c.url).sort();
  assert.deepEqual(posts, ['/teamclaude/peers/ready/update', '/teamclaude/update']);
  assert.ok(page.calls.filter(c => c.method === 'POST').every(c => c.key !== undefined), 'each carries the key header');
});

test('one machine refusing does not stop the others, and says why beside its row', async () => {
  const peers = [{ name: 'a', url: 'u', state: 'online' }, { name: 'b', url: 'u', state: 'online' }];
  let selfPhase = 'idle';
  const page = await boot({
    '/teamclaude/update': ({ method }) => {
      if (method === 'POST') { selfPhase = 'requested'; return { status: 202, body: { ok: true } }; }
      return { status: 200, body: view(selfPhase) };
    },
    '/teamclaude/peers/a/update': ({ method }) => (method === 'POST' ? { status: 409, body: { ok: false, error: 'no updater is installed' } } : OK_SELF('idle')),
    '/teamclaude/peers/b/update': ({ method }) => (method === 'POST' ? 'fail' : OK_SELF('idle')),
  }, { peers });
  page.byId('updAll').fire('click');
  await page.flush();
  const rows = page.shown();
  assert.equal(rows[0].status, 'Waiting for the host to start…', 'the machine that accepted shows its new phase');
  assert.match(rows[1].statusCell.textContent, /Could not start the update: no updater is installed/);
  assert.match(rows[2].statusCell.textContent, /Could not send the request/);
  assert.deepEqual(page.calls.filter(c => c.method === 'POST').map(c => c.url).sort(), ['/teamclaude/peers/a/update', '/teamclaude/peers/b/update', '/teamclaude/update']);
  assert.equal(rows[0].button.disabled, true, 'a second click is not offered while it waits');
});

test('the card asks every 3 seconds while a machine updates and every minute otherwise, then follows the update through to the end', async () => {
  let phase = view('requested');
  const page = await boot({ '/teamclaude/update': () => ({ status: 200, body: phase }) });
  const delay = () => page.pending().map(t => t.ms);
  assert.deepEqual(delay(), [3000]);
  phase = view('running', { run: run('running', { step: 'build' }) });
  await page.tick();
  assert.equal(page.shown()[0].status, 'Building the new version; the current one keeps serving…');
  assert.deepEqual(delay(), [3000]);
  phase = view('updated', { run: run('updated', { finishedAt: new Date().toISOString() }) });
  await page.tick();
  assert.match(page.shown()[0].status, /^Updated aaaaaaa → b1c2d3e /);
  assert.deepEqual(delay(), [60000]);
});

test('a read that fails mid-update shows Reconnecting and keeps asking quickly', async () => {
  let answer = OK_SELF('running', { run: run('running', { step: 'switch' }) });
  const page = await boot({ '/teamclaude/update': () => answer });
  assert.equal(page.shown()[0].status, 'Moving traffic to the new version…');
  answer = 'fail';
  await page.tick();
  assert.equal(page.shown()[0].status, 'Reconnecting…');
  assert.equal(page.shown()[0].version, '1.1.27 (aaaaaaa)', 'the version it had stays in view');
  assert.deepEqual(page.pending().map(t => t.ms), [3000]);
  answer = OK_SELF('updated', { run: run('updated', { finishedAt: new Date().toISOString() }) });
  await page.tick();
  assert.match(page.shown()[0].status, /^Updated /);
});

test('a machine that is down while another updates does not stop the other\'s row', async () => {
  const peers = [{ name: 'desk', url: 'u', state: 'online' }, { name: 'nas', url: 'u', state: 'online' }];
  const page = await boot({
    '/teamclaude/update': OK_SELF('running', { run: run('running', { step: 'pull' }) }),
    '/teamclaude/peers/desk/update': 'fail',
    '/teamclaude/peers/nas/update': OK_SELF('idle'),
  }, { peers });
  assert.deepEqual(page.shown().map(r => r.status), ['Pulling from GitHub…', 'Reconnecting…', 'Ready']);
});

test('Show log opens the lines as plain text, under the machine, and Hide log closes them', async () => {
  const lines = ['pull ok', 'build: <b>exit 1</b>'];
  const page = await boot({ '/teamclaude/update': OK_SELF('failed', { run: run('failed', { message: 'build failed' }), log: lines }) });
  const logs = () => byClass(page.byId('updList'), 'log');
  assert.equal(logs().length, 0, 'closed to start with');
  page.clickLabelled('Show log');
  const pre = logs();
  assert.equal(pre.length, 1);
  assert.equal(pre[0].textContent, 'pull ok\nbuild: <b>exit 1</b>', 'set as text, so the markup in a line is not read as markup');
  assert.equal(pre[0].tag, 'pre');
  assert.equal(byClass(page.shown()[0].statusCell, 'log').length, 0, 'in a row of its own, not squeezed into the status cell');
  assert.equal(page.shown().length, 1, 'the log row is not a machine');
  page.clickLabelled('Hide log');
  assert.equal(logs().length, 0);
});

test('the card reads again when Settings is shown, and stops asking when it is left', async () => {
  const page = await boot({ '/teamclaude/update': OK_SELF('idle') });
  assert.equal(page.pending().length, 1);
  page.clickLabelled('Overview');
  assert.equal(page.pending().length, 0, 'nothing is asked while another page shows');
  const before = page.calls.filter(c => c.url === '/teamclaude/update').length;
  page.clickLabelled('Settings');
  await page.flush();
  assert.equal(page.calls.filter(c => c.url === '/teamclaude/update').length, before + 1, 'read afresh on return');
  assert.equal(page.pending().length, 1);
});

test('on a phone the table stacks, with no horizontal scroll', () => {
  const css = renderDashboardHtml();
  assert.match(css, /@media \(max-width: 560px\) \{\s*#updList \{ display: block; \}/);
});
