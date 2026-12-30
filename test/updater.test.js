import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  compareVersions, installKind, installInfo, manualUpdateCommand, pnpmReleaseAge, isReleaseVersion, fetchLatestVersion, checkForUpdate, runUpdate, autoUpdate,
  resolveVersionLabel, updateAvailableFromCache, updateCommandFor, updateAdvice, PKG_NAME, RELEASES_URL, BUNDLE_MARKER,
} from '../src/updater.js';

// ── compareVersions ─────────────────────────────────────────

test('compareVersions orders x.y.z numerically and ignores pre-release', () => {
  assert.ok(compareVersions('1.2.0', '1.1.9') > 0);
  assert.ok(compareVersions('1.10.0', '1.9.0') > 0);   // numeric, not lexical
  assert.ok(compareVersions('2.0.0', '1.9.9') > 0);
  assert.equal(compareVersions('1.1.1', '1.1.1'), 0);
  assert.equal(compareVersions('1.1.1', '1.1.1-beta.2'), 0); // suffix ignored
  assert.ok(compareVersions('1.0.0', '1.0.1') < 0);
});

// ── installKind ──────────────────────────────────────────────

test('installKind detects a git checkout by a .git dir', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tc-git-'));
  mkdirSync(join(dir, '.git'));
  try {
    assert.equal(await installKind({ root: dir, globalRoot: () => '/usr/lib/node_modules' }), 'git');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('installKind flags a global npm install and distinguishes a local one', async () => {
  const gRoot = '/usr/lib/node_modules';
  const global = `${gRoot}/@karpeleslab/teamclaude`;
  const local = '/home/x/project/node_modules/@karpeleslab/teamclaude';
  assert.equal(await installKind({ root: global, globalRoot: () => gRoot }), 'global');
  assert.equal(await installKind({ root: local, globalRoot: () => gRoot }), 'local');
  // `npm root -g` is asked asynchronously now, so a probe that answers later is
  // the shape the real one has.
  assert.equal(await installKind({ root: global, globalRoot: async () => gRoot }), 'global');
});

test('installKind is unknown outside node_modules (e.g. running from source path)', async () => {
  assert.equal(await installKind({ root: '/opt/teamclaude-src', globalRoot: () => null }), 'unknown');
});

// A pnpm global install runs from pnpm's `.pnpm` store (the package root is the
// real path, and pnpm links the package out of that store). It used to read as
// 'local', so the daily notice said "Run: teamclaude update" and that command
// ran `npm install -g`: a second copy in npm's global directory, reported as
// "Updated", while the copy on PATH stayed on the old version.
test('installKind recognizes a copy pnpm manages, without asking npm', async () => {
  const root = '/home/x/.local/share/pnpm/global/v11/1b74-18deaff495f572c0-0/node_modules/.pnpm/@karpeleslab+teamclaude@1.1.25/node_modules/@karpeleslab/teamclaude';
  let asked = 0;
  assert.equal(await installKind({ root, globalRoot: () => { asked++; return '/usr/lib/node_modules'; } }), 'pnpm');
  assert.equal(asked, 0);
});

test('updateCommandFor names pnpm for a pnpm copy and teamclaude update otherwise', () => {
  assert.equal(updateCommandFor('pnpm'), `pnpm add -g ${PKG_NAME}@latest`);
  assert.equal(updateCommandFor('global'), 'teamclaude update');
  assert.equal(updateCommandFor('local'), 'teamclaude update');
  assert.equal(manualUpdateCommand({ kind: 'pnpm' }), `pnpm add -g ${PKG_NAME}@latest`);
  assert.equal(manualUpdateCommand({ kind: 'global' }), `npm install -g ${PKG_NAME}@latest`);
  assert.equal(manualUpdateCommand(null), `npm install -g ${PKG_NAME}@latest`);
});

// ── a pnpm copy: where it is, and whether pnpm may update it in place ─────

// pnpm 11 keeps a global package's real path in its store, with no `.pnpm`
// segment, and gives each global package a group directory of its own. Only the
// path the copy was launched by says where it was installed. Such a copy read
// as 'local' again, with the same wrong advice as before.
const GROUPED = {
  home: '/Users/x/Library/pnpm',
  modules: '/Users/x/Library/pnpm/global/v11/4323d43b/node_modules',
  real: '/Users/x/Library/pnpm/store/v11/links/@karpeleslab/teamclaude/1.1.35/32b0e88c/node_modules/@karpeleslab/teamclaude',
  globalRoot: '/Users/x/Library/pnpm/global/v11',
};
const CLASSIC = {
  home: '/home/x/.local/share/pnpm',
  modules: '/home/x/.local/share/pnpm/global/5/node_modules',
  real: '/home/x/.local/share/pnpm/global/5/node_modules/.pnpm/@karpeleslab+teamclaude@1.1.25/node_modules/@karpeleslab/teamclaude',
  globalRoot: '/home/x/.local/share/pnpm/global/5/node_modules',
};

/**
 * installInfo's arguments for a copy laid out as `layout`, launched through
 * the node_modules it was installed into, with `spec` recorded beside it and a
 * pnpm that names `globalRoot`. `calls` counts what was asked of npm and pnpm.
 */
function pnpmCopy(layout, { spec = '1.1.35', pnpm = true, globalRoot = layout.globalRoot, calls = { npm: 0, root: 0 } } = {}) {
  const launched = `${layout.modules}/${PKG_NAME}`;
  const found = { bin: `${layout.home}/bin/pnpm`, env: { PATH: `${layout.home}/bin` } };
  return {
    calls, found,
    opts: {
      root: layout.real,
      entry: `${launched}/src/index.js`,
      exists: (p) => p === `${layout.modules}/.modules.yaml`,
      realpath: (p) => (p === launched ? layout.real : p),
      read: (p) => {
        if (spec != null && p === `${layout.modules.replace(/\/node_modules$/, '')}/package.json`) return JSON.stringify({ dependencies: { [PKG_NAME]: spec } });
        throw new Error('ENOENT');
      },
      globalRoot: () => { calls.npm++; return '/usr/lib/node_modules'; },
      locate: ({ home }) => (pnpm && home === layout.home ? found : null),
      pnpmRoot: async (which) => { calls.root++; assert.equal(which, found); return globalRoot; },
    },
  };
}

test('installKind recognizes pnpm\'s grouped global layout, by the path it was launched by or by its real path', async () => {
  const { opts, calls } = pnpmCopy(GROUPED);
  assert.equal(await installKind(opts), 'pnpm');
  assert.equal(await installKind({ ...opts, entry: `${GROUPED.real}/src/index.js` }), 'pnpm', 'the store path alone says pnpm');
  assert.deepEqual(calls, { npm: 0, root: 0 }, 'the kind costs no probe');
});

test('installInfo: a pnpm global install of a release is updated in place, with the pnpm that owns it', async () => {
  for (const layout of [GROUPED, CLASSIC]) {
    const { opts, found, calls } = pnpmCopy(layout);
    assert.deepEqual(await installInfo(opts), { kind: 'pnpm', manager: 'pnpm', inPlace: true, why: null, pnpm: found });
    assert.deepEqual(calls, { npm: 0, root: 1 });
  }
});

test('installInfo: a pnpm copy that is not such an install is left to the operator, with the reason', async () => {
  const why = async (layout, change) => {
    const copy = pnpmCopy(layout, change);
    const info = await installInfo(copy.opts);
    assert.equal(info.kind, 'pnpm');
    assert.equal(info.inPlace, false);
    assert.equal(info.pnpm, null);
    return info.why;
  };
  // Installed from somewhere other than the registry: a release would replace it.
  assert.match(await why(GROUPED, { spec: 'github:owner/repo#0123abc' }), /^it was installed from github:owner\/repo#0123abc, not from the registry$/);
  assert.match(await why(CLASSIC, { spec: 'file:../teamclaude' }), /not from the registry$/);
  // No pnpm to run, or one that keeps its global packages somewhere else.
  assert.equal(await why(GROUPED, { pnpm: false }), 'no pnpm was found to run');
  assert.equal(await why(GROUPED, { globalRoot: '/somewhere/else/global/v11' }), 'pnpm does not name its directory as the global one');
  assert.equal(await why(GROUPED, { globalRoot: null }), 'pnpm does not name its directory as the global one');
  // A project's dependency: `pnpm add -g` would add a second, global copy.
  const project = { home: null, modules: '/home/x/app/node_modules', real: '/home/x/app/node_modules/.pnpm/@karpeleslab+teamclaude@1.1.35/node_modules/@karpeleslab/teamclaude', globalRoot: '/home/x/app/node_modules' };
  const dep = pnpmCopy(project);
  assert.equal((await installInfo(dep.opts)).why, 'it is not in pnpm\'s global directory');
  assert.equal(dep.calls.root, 0, 'pnpm is not even asked');
  // Launched by its store path: nothing says where it was installed.
  const loose = pnpmCopy(GROUPED);
  assert.equal((await installInfo({ ...loose.opts, entry: `${GROUPED.real}/src/index.js` })).why, 'it is not in pnpm\'s global directory');
});

test('installInfo: an unknown specifier does not block a pnpm global install', async () => {
  const { opts } = pnpmCopy(CLASSIC, { spec: null });
  assert.equal((await installInfo(opts)).inPlace, true);
});

test('installInfo: npm copies read as before', async () => {
  const gRoot = '/usr/lib/node_modules';
  const none = { exists: () => false, realpath: (p) => p, read: () => { throw new Error('ENOENT'); }, locate: () => { throw new Error('no pnpm is looked for'); } };
  assert.deepEqual(await installInfo({ root: `${gRoot}/${PKG_NAME}`, entry: null, globalRoot: () => gRoot, ...none }),
    { kind: 'global', manager: 'npm', inPlace: true, why: null, pnpm: null });
  assert.deepEqual(await installInfo({ root: `/home/x/app/node_modules/${PKG_NAME}`, entry: null, globalRoot: () => gRoot, ...none }),
    { kind: 'local', manager: null, inPlace: false, why: null, pnpm: null });
  assert.equal((await installInfo({ root: '/opt/src', entry: null, globalRoot: () => gRoot, ...none })).kind, 'unknown');
});

// ── fetchLatestVersion ───────────────────────────────────────

test('fetchLatestVersion reads dist-tags.latest from the registry', async () => {
  const fetchImpl = async () => ({ ok: true, json: async () => ({ 'dist-tags': { latest: '1.2.3' } }) });
  assert.equal(await fetchLatestVersion({ fetchImpl }), '1.2.3');
});

test('fetchLatestVersion returns null on a non-ok response or a throw', async () => {
  assert.equal(await fetchLatestVersion({ fetchImpl: async () => ({ ok: false }) }), null);
  assert.equal(await fetchLatestVersion({ fetchImpl: async () => { throw new Error('offline'); } }), null);
});

// ── checkForUpdate (throttle + compare) ──────────────────────

function tmpCache() {
  return join(mkdtempSync(join(tmpdir(), 'tc-upd-')), 'update-check.json');
}

test('checkForUpdate fetches when uncached and reports an available update', async () => {
  const cachePath = tmpCache();
  let calls = 0;
  const fetchImpl = async () => { calls++; return { ok: true, json: async () => ({ 'dist-tags': { latest: '2.0.0' } }) }; };
  const info = await checkForUpdate({ current: '1.0.0', cachePath, fetchImpl, now: 1_000 });
  assert.deepEqual(info, { current: '1.0.0', latest: '2.0.0', updateAvailable: true });
  assert.equal(calls, 1);
});

test('checkForUpdate does NOT hit the network while the cache is fresh', async () => {
  const cachePath = tmpCache();
  let calls = 0;
  const fetchImpl = async () => { calls++; return { ok: true, json: async () => ({ 'dist-tags': { latest: '2.0.0' } }) }; };
  // First call populates the cache at t=1000.
  await checkForUpdate({ current: '1.0.0', cachePath, fetchImpl, now: 1_000 });
  // Second call an hour later: cache still fresh → no fetch, still reports update.
  const info = await checkForUpdate({ current: '1.0.0', cachePath, fetchImpl, now: 1_000 + 3_600_000 });
  assert.equal(calls, 1, 'no second network call within the interval');
  assert.equal(info.updateAvailable, true);
});

test('checkForUpdate refetches once the interval elapses, and force overrides', async () => {
  const cachePath = tmpCache();
  let calls = 0;
  const fetchImpl = async () => { calls++; return { ok: true, json: async () => ({ 'dist-tags': { latest: '1.0.0' } }) }; };
  await checkForUpdate({ current: '1.0.0', cachePath, fetchImpl, now: 0 });
  await checkForUpdate({ current: '1.0.0', cachePath, fetchImpl, now: 25 * 3600_000 }); // > 1 day later
  assert.equal(calls, 2, 'refetched after the interval');
  await checkForUpdate({ current: '1.0.0', cachePath, fetchImpl, now: 25 * 3600_000, force: true });
  assert.equal(calls, 3, 'force bypasses the throttle');
});

test('checkForUpdate reports no update when already on the latest', async () => {
  const cachePath = tmpCache();
  const fetchImpl = async () => ({ ok: true, json: async () => ({ 'dist-tags': { latest: '1.1.1' } }) });
  const info = await checkForUpdate({ current: '1.1.1', cachePath, fetchImpl, now: 1 });
  assert.equal(info.updateAvailable, false);
});

// ── runUpdate ────────────────────────────────────────────────

// A fake `spawn`: a ChildProcess-shaped emitter that settles on the next tick
// with an exit code, or with an 'error' when `error` is given.
function fakeSpawn(calls, { code = 0, error = null } = {}) {
  return (cmd, argv, opts) => {
    calls.push([cmd, argv, opts]);
    const child = new EventEmitter();
    setImmediate(() => { if (error) child.emit('error', error); else child.emit('exit', code); });
    return child;
  };
}

test('runUpdate invokes the global npm install for the requested version', async () => {
  const calls = [];
  const ok = await runUpdate('2.3.4', { spawnImpl: fakeSpawn(calls) });
  assert.equal(ok, true);
  assert.deepEqual(calls[0].slice(0, 2), ['npm', ['install', '-g', `${PKG_NAME}@2.3.4`]]);
});

test('runUpdate resolves false when npm fails', async () => {
  assert.equal(await runUpdate('2.3.4', { spawnImpl: fakeSpawn([], { code: 1 }) }), false);
  assert.equal(await runUpdate('2.3.4', { spawnImpl: fakeSpawn([], { error: new Error('ENOENT') }) }), false);
  assert.equal(await runUpdate('2.3.4', { spawnImpl: () => { throw new Error('ENOENT'); } }), false);
});

// A copy pnpm installed is updated by that pnpm, in the environment it needs
// (its global bin directory on PATH, or it refuses every global command) and
// from the home directory, where no project's `packageManager` pin applies.
test('runUpdate runs pnpm add -g for a pnpm copy, with its pnpm, its environment and a neutral directory', async () => {
  const calls = [];
  const pnpm = { bin: '/Users/x/Library/pnpm/bin/pnpm', env: { PATH: '/Users/x/Library/pnpm/bin:/usr/bin', PNPM_HOME: '/Users/x/Library/pnpm' } };
  assert.equal(await runUpdate('2.3.4', { spawnImpl: fakeSpawn(calls), pnpm }), true);
  const [cmd, argv, opts] = calls[0];
  assert.equal(cmd, pnpm.bin);
  assert.deepEqual(argv, ['add', '-g', `${PKG_NAME}@2.3.4`]);
  assert.equal(opts.env, pnpm.env, 'no release age is named unless one is asked for');
  // The home directory where there is one (a build sandbox may have none).
  assert.equal(opts.cwd, homedir() && existsSync(homedir()) ? homedir() : undefined);
  assert.equal(opts.timeout, 180000);
  assert.equal(calls.length, 1, 'npm is not run as well');
  assert.equal(await runUpdate('2.3.4', { spawnImpl: fakeSpawn([], { code: 1 }), pnpm }), false);
  assert.equal(await runUpdate('1.2.3 || evil', { spawnImpl: fakeSpawn(calls), pnpm }), false);
  assert.equal(calls.length, 1, 'a version that is not a release reaches pnpm no more than npm');
});

// pnpm 11 can hold a release back until it is old enough. pnpm's own setting
// stays in charge of that unless the operator names an age for this package's
// update. In its environment, not as a flag: a pnpm that predates the setting
// ignores a variable, and may refuse an option it does not know.
test('runUpdate tells pnpm what release age to require, or nothing at all', async () => {
  const pnpm = { bin: 'pnpm', env: { PATH: '/p/bin' } };
  const envFor = async (releaseAge) => {
    const calls = [];
    await runUpdate('2.3.4', { spawnImpl: fakeSpawn(calls), pnpm, ...(releaseAge === undefined ? {} : { releaseAge }) });
    assert.deepEqual(calls[0][1], ['add', '-g', `${PKG_NAME}@2.3.4`], 'never a flag');
    return calls[0][2].env;
  };
  assert.equal(await envFor(undefined), pnpm.env, 'unset: pnpm\'s own setting is left in charge');
  assert.equal(await envFor(null), pnpm.env, 'inherit: pnpm\'s own setting is left in charge');
  assert.equal((await envFor(0)).pnpm_config_minimum_release_age, '0');
  assert.equal((await envFor(1440)).pnpm_config_minimum_release_age, '1440');
  // npm is told nothing: the setting is pnpm's.
  const calls = [];
  await runUpdate('2.3.4', { spawnImpl: fakeSpawn(calls), releaseAge: 1440 });
  assert.equal(calls[0][2].env, undefined);
});

test('pnpmReleaseAge reads pnpmMinimumReleaseAge: minutes, and pnpm\'s own setting (null) for anything else', () => {
  for (const config of [undefined, null, {}, { pnpmMinimumReleaseAge: undefined }, { pnpmMinimumReleaseAge: 'inherit' }, { pnpmMinimumReleaseAge: -5 }, { pnpmMinimumReleaseAge: 'soon' }, { pnpmMinimumReleaseAge: '' }, { pnpmMinimumReleaseAge: true }]) {
    assert.equal(pnpmReleaseAge(config), null, JSON.stringify(config));
  }
  assert.equal(pnpmReleaseAge({ pnpmMinimumReleaseAge: 0 }), 0);
  assert.equal(pnpmReleaseAge({ pnpmMinimumReleaseAge: '0' }), 0);
  assert.equal(pnpmReleaseAge({ pnpmMinimumReleaseAge: 1440 }), 1440);
  assert.equal(pnpmReleaseAge({ pnpmMinimumReleaseAge: '60' }), 60);
  assert.equal(pnpmReleaseAge({ pnpmMinimumReleaseAge: 90.7 }), 90);
});

// A release pnpm declines for its age is not a failure of the update. Its
// output is passed through, and the refusal is told from a failure.
test('runUpdate passes pnpm\'s output through and reports a release pnpm holds back', async () => {
  const run = async (text, code) => {
    let child;
    const spawnImpl = () => {
      child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      return child;
    };
    const seen = { out: '', err: '' };
    let held = 0;
    const pending = runUpdate('2.3.4', {
      spawnImpl, pnpm: { bin: 'pnpm', env: {} }, onHeld: () => { held++; },
      out: { write: (c) => { seen.out += c; } }, err: { write: (c) => { seen.err += c; } },
    });
    child.stdout.emit('data', Buffer.from('Progress: resolved 1\n'));
    child.stderr.emit('data', text);
    child.emit('exit', code);
    return { ok: await pending, held, seen };
  };
  const refusal = 'Error: ERR_PNPM_NO_MATURE_MATCHING_VERSION\n  1 version does not meet the minimumReleaseAge constraint\n';
  assert.deepEqual(await run(refusal, 1), { ok: false, held: 1, seen: { out: 'Progress: resolved 1\n', err: refusal } });
  assert.deepEqual((await run('ERR_PNPM_FETCH_404\n', 1)).held, 0, 'another failure is a failure');
  assert.deepEqual((await run(refusal, 0)).held, 0, 'and a success is a success, whatever was printed');
});

// The install runs inside `server --headless`, the one process every client
// depends on. A synchronous spawn parked the event loop for the whole install
// (#353); the child must run beside it.
test('runUpdate does not block the event loop while npm runs', async () => {
  const calls = [];
  let child;
  const spawnImpl = (cmd, argv, opts) => { calls.push([cmd, argv, opts]); child = new EventEmitter(); return child; };
  const pending = runUpdate('2.3.4', { spawnImpl });
  // The install is "running": the loop must still turn.
  let ticks = 0;
  await new Promise(r => { const t = setInterval(() => { if (++ticks === 3) { clearInterval(t); r(); } }, 1); });
  assert.equal(ticks, 3, 'timers ran while the install was in flight');
  assert.equal(calls[0][2].stdio, 'inherit');
  assert.equal(calls[0][2].timeout, 180000, 'a hung npm is still bounded');
  child.emit('exit', 0);
  assert.equal(await pending, true);
});

// ── the registry's "latest" is a string from the network ─────

// compareVersions parses what it can, so "99.0.0 || npm:evil" reads as newer
// than anything installed and used to go straight into `npm install -g`.
test('isReleaseVersion accepts only x.y.z', () => {
  for (const v of ['1.2.3', '0.0.1', '10.20.30']) assert.equal(isReleaseVersion(v), true, v);
  for (const v of ['99.0.0 || npm:evil', '1.2', '1.2.3-beta.1', 'latest', ' 1.2.3', '1.2.3\n', '', null, undefined, 'v1.2.3']) {
    assert.equal(isReleaseVersion(v), false, String(v));
  }
});

test('runUpdate spawns nothing for a version that is not a release version', async () => {
  const calls = [];
  const spawnImpl = fakeSpawn(calls);
  assert.equal(await runUpdate('99.0.0 || npm:evil', { spawnImpl }), false);
  assert.equal(await runUpdate('1.2.3-beta.1', { spawnImpl }), false);
  assert.equal(calls.length, 0);
  // The literal tag the manual fallback uses is still fine.
  assert.equal(await runUpdate('latest', { spawnImpl }), true);
});

// ── autoUpdate guards ────────────────────────────────────────

/** A package root that is not a git checkout, so autoUpdate gets past its first check. */
function nonGitRoot() {
  return mkdtempSync(join(tmpdir(), 'tc-root-'));
}

test('autoUpdate skips a malformed registry version with a log line and installs nothing', async () => {
  const root = nonGitRoot();
  const logs = [];
  let installed = 0;
  try {
    const res = await autoUpdate({
      root, uid: 1000, log: (m) => logs.push(m),
      check: async () => ({ current: '1.0.0', latest: '99.0.0 || npm:evil', updateAvailable: true }),
      kind: () => 'global',
      install: () => { installed++; return true; },
    });
    assert.equal(res.skipped, 'bad-version');
    assert.equal(installed, 0);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /not a release version/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('autoUpdate still installs a well-formed newer version for a global install', async () => {
  const root = nonGitRoot();
  const installs = [];
  try {
    const res = await autoUpdate({
      root, uid: 1000, log: () => {},
      check: async () => ({ current: '1.0.0', latest: '2.0.0', updateAvailable: true }),
      kind: async () => 'global',
      install: async (v) => { installs.push(v); return true; },
    });
    assert.equal(res.updated, true);
    assert.deepEqual(installs, ['2.0.0']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('autoUpdate points a pnpm copy at pnpm and installs nothing', async () => {
  const root = nonGitRoot();
  const logs = [];
  let installed = 0;
  try {
    const res = await autoUpdate({
      root, uid: 1000, log: (m) => logs.push(m),
      check: async () => ({ current: '1.0.0', latest: '2.0.0', updateAvailable: true }),
      kind: async () => 'pnpm',
      install: () => { installed++; return true; },
    });
    assert.equal(res.notified, true);
    assert.equal(installed, 0);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /Update available: 1\.0\.0 → 2\.0\.0\. Run: pnpm add -g @karpeleslab\/teamclaude@latest$/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('installKind recognizes the Windows installer copy by its marker, without asking npm', async () => {
  const root = nonGitRoot();
  writeFileSync(join(root, BUNDLE_MARKER), '');
  let asked = 0;
  try {
    assert.equal(await installKind({ root, globalRoot: () => { asked++; return '/usr/lib/node_modules'; } }), 'bundle');
    assert.equal(asked, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// The installed copy has no npm: `npm install -g` would fail, or worse, put a
// second copy in some other npm's global directory.
test('autoUpdate points the Windows installer copy at the releases page and installs nothing', async () => {
  const root = nonGitRoot();
  writeFileSync(join(root, BUNDLE_MARKER), '');
  const logs = [];
  let installed = 0;
  try {
    const res = await autoUpdate({
      root, uid: undefined, log: (m) => logs.push(m),
      check: async () => ({ current: '1.0.0', latest: '2.0.0', updateAvailable: true }),
      install: () => { installed++; return true; },
    });
    assert.equal(res.notified, true);
    assert.equal(installed, 0);
    assert.deepEqual(logs, [`[TeamClaude] Update available: 1.0.0 → 2.0.0. Download the new version from ${RELEASES_URL}`]);
    assert.equal(RELEASES_URL, 'https://github.com/KarpelesLab/teamclaude/releases');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('updateAdvice names the command for npm and pnpm copies and the releases page for the installer', () => {
  assert.equal(updateAdvice('local'), 'Run: teamclaude update');
  assert.equal(updateAdvice('pnpm'), `Run: pnpm add -g ${PKG_NAME}@latest`);
  assert.equal(updateAdvice('bundle'), `Download the new version from ${RELEASES_URL}`);
});

test('autoUpdate updates a pnpm global install with pnpm', async () => {
  const root = nonGitRoot();
  const logs = [];
  const installs = [];
  const pnpm = { bin: '/p/bin/pnpm', env: {} };
  try {
    const res = await autoUpdate({
      root, uid: 1000, log: (m) => logs.push(m),
      check: async () => ({ current: '1.0.0', latest: '2.0.0', updateAvailable: true }),
      kind: async () => ({ kind: 'pnpm', manager: 'pnpm', inPlace: true, why: null, pnpm }),
      install: async (v, opts) => { installs.push([v, opts.pnpm, opts.releaseAge]); return true; },
    });
    assert.equal(res.updated, true);
    assert.deepEqual(installs, [['2.0.0', pnpm, null]], 'pnpm\'s own release age is left in charge unless the config says otherwise');
    assert.match(logs.at(-1), /Updated to 2\.0\.0\. Restart teamclaude/);
    for (const [setting, expected] of [[0, 0], [1440, 1440], ['inherit', null]]) {
      installs.length = 0;
      await autoUpdate({
        root, uid: 1000, log: () => {}, config: { pnpmMinimumReleaseAge: setting },
        check: async () => ({ current: '1.0.0', latest: '2.0.0', updateAvailable: true }),
        kind: async () => ({ kind: 'pnpm', manager: 'pnpm', inPlace: true, why: null, pnpm }),
        install: async (v, opts) => { installs.push(opts.releaseAge); return true; },
      });
      assert.deepEqual(installs, [expected]);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('autoUpdate says so when pnpm holds the release back, and names pnpm when it fails', async () => {
  const root = nonGitRoot();
  const run = async (install) => {
    const logs = [];
    const res = await autoUpdate({
      root, uid: 1000, log: (m) => logs.push(m),
      check: async () => ({ current: '1.0.0', latest: '2.0.0', updateAvailable: true }),
      kind: async () => ({ kind: 'pnpm', manager: 'pnpm', inPlace: true, why: null, pnpm: { bin: 'pnpm', env: {} } }),
      install,
    });
    return { res, last: logs.at(-1) };
  };
  try {
    const held = await run(async (_v, opts) => { opts.onHeld(); return false; });
    assert.equal(held.res.updated, false);
    assert.equal(held.res.held, true);
    assert.match(held.last, /pnpm is holding 2\.0\.0 back until it is older \(pnpm's own minimumReleaseAge, or pnpmMinimumReleaseAge where that is set\)\. It is tried again at the next check\.$/);
    const failed = await run(async () => false);
    assert.equal(failed.res.held, undefined);
    assert.match(failed.last, /Auto-update failed\. Run manually: pnpm add -g @karpeleslab\/teamclaude@latest$/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// A version with a suffix is somebody's own build (a fork, a branch with
// patches). compareVersions ignores the suffix, so the next release reads as
// newer, and installing it would undo the build without being asked.
test('autoUpdate never replaces a copy whose version is not a plain release', async () => {
  const root = nonGitRoot();
  try {
    for (const how of ['global', { kind: 'pnpm', manager: 'pnpm', inPlace: true, why: null, pnpm: { bin: 'pnpm', env: {} } }]) {
      const logs = [];
      let installed = 0;
      const res = await autoUpdate({
        root, uid: 1000, log: (m) => logs.push(m),
        check: async () => ({ current: '1.1.35-local.2', latest: '1.1.36', updateAvailable: true }),
        kind: async () => how,
        install: () => { installed++; return true; },
      });
      assert.equal(res.notified, true);
      assert.equal(installed, 0);
      assert.equal(logs.length, 1);
      assert.match(logs[0], /Update available: 1\.1\.35-local\.2 → 1\.1\.36\. This copy is not a published release, so it is not replaced automatically\. To replace it: (npm install|pnpm add) -g @karpeleslab\/teamclaude@latest$/);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// `sudo teamclaude server` would otherwise run `npm install -g` as root every
// day, off a version string fetched from the network.
test('autoUpdate never runs as root, and says so once', async () => {
  const root = nonGitRoot();
  const logs = [];
  let checked = 0;
  try {
    const opts = {
      root, uid: 0, log: (m) => logs.push(m),
      check: async () => { checked++; return { current: '1.0.0', latest: '2.0.0', updateAvailable: true }; },
      kind: () => 'global',
      install: () => { throw new Error('must not install as root'); },
    };
    assert.equal((await autoUpdate(opts)).skipped, 'root');
    assert.equal((await autoUpdate(opts)).skipped, 'root');
    assert.equal(checked, 0, 'the registry is not even consulted');
    assert.equal(logs.filter(l => /root/.test(l)).length, 1, 'warned exactly once across calls');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// ── resolveVersionLabel ──────────────────────────────────────

function labelRoot({ git = false, version = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tc-label-'));
  if (git) mkdirSync(join(dir, '.git'));
  if (version) writeFileSync(join(dir, 'package.json'), JSON.stringify({ version }));
  return dir;
}

// Answers keyed by git subcommand; anything unlisted fails the way the real git
// does when HEAD is not on a tag, or when the checkout is shallow or broken.
function gitStub(answers, seen = []) {
  return async (file, args, opts) => {
    seen.push([file, args, opts]);
    const sub = args[0];
    if (!(sub in answers)) throw new Error(`git ${sub}: no answer`);
    return { stdout: answers[sub] };
  };
}

test('resolveVersionLabel prefers the tag HEAD sits on', async () => {
  const root = labelRoot({ git: true, version: '1.1.20' });
  try {
    const exec = gitStub({ describe: 'v1.1.20\n', 'rev-parse': 'b8bbfcc\n' });
    assert.deepEqual(await resolveVersionLabel({ root, exec }), { label: 'v1.1.20', git: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('resolveVersionLabel falls back to the short sha off a tag', async () => {
  const root = labelRoot({ git: true, version: '1.1.20' });
  try {
    const exec = gitStub({ 'rev-parse': 'b8bbfcc\n' });
    assert.deepEqual(await resolveVersionLabel({ root, exec }), { label: 'b8bbfcc', git: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// The server is started from the operator's own project directory. Resolving
// against the process cwd would report that repository's sha as ours.
test('resolveVersionLabel asks git about the package root, not the process cwd', async () => {
  const root = labelRoot({ git: true, version: '1.1.20' });
  const seen = [];
  try {
    await resolveVersionLabel({ root, exec: gitStub({ describe: 'v1.1.20\n' }, seen) });
    assert.equal(seen[0][2].cwd, root);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('resolveVersionLabel reads package.json outside a checkout, without running git', async () => {
  const root = labelRoot({ version: '1.1.20-pr378' });
  const seen = [];
  try {
    const label = await resolveVersionLabel({ root, exec: gitStub({ describe: 'v9.9.9\n' }, seen) });
    assert.deepEqual(label, { label: '1.1.20-pr378', git: false });
    assert.equal(seen.length, 0, 'no git process for an npm install');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// A shallow CI clone has no tags, and a checkout without the git binary answers
// nothing at all — package.json is still readable in both.
test('resolveVersionLabel falls through to package.json when git answers nothing', async () => {
  const root = labelRoot({ git: true, version: '1.1.20' });
  try {
    assert.deepEqual(await resolveVersionLabel({ root, exec: gitStub({}) }), { label: '1.1.20', git: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('resolveVersionLabel reports local when nothing identifies the copy', async () => {
  const root = labelRoot();
  try {
    assert.deepEqual(await resolveVersionLabel({ root, exec: gitStub({}) }), { label: 'local', git: false });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// A tag name is drawn into the operator's terminal by the dashboard header.
test('resolveVersionLabel strips control characters out of a tag name', async () => {
  const root = labelRoot({ git: true, version: '1.1.20' });
  try {
    const exec = gitStub({ describe: 'v1\x1b[2J\x07evil\n' });
    const { label } = await resolveVersionLabel({ root, exec });
    assert.doesNotMatch(label, /[\x1b\x07]/);
    assert.match(label, /v1/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// ── updateAvailableFromCache ─────────────────────────────────

test('updateAvailableFromCache answers from the cache alone', async () => {
  const cachePath = tmpCache();
  writeFileSync(cachePath, JSON.stringify({ checkedAt: 1, latest: '2.0.0' }));
  assert.equal(await updateAvailableFromCache({ current: '1.0.0', cachePath }), true);
  assert.equal(await updateAvailableFromCache({ current: '2.0.0', cachePath }), false);
  assert.equal(await updateAvailableFromCache({ current: '3.0.0', cachePath }), false);
});

test('updateAvailableFromCache is false with no cache and with no version to compare', async () => {
  assert.equal(await updateAvailableFromCache({ current: '1.0.0', cachePath: tmpCache() }), false);
  const cachePath = tmpCache();
  writeFileSync(cachePath, JSON.stringify({ checkedAt: 1, latest: '2.0.0' }));
  assert.equal(await updateAvailableFromCache({ current: null, cachePath }), false);
});

// The daily check is what refreshes the cache; a stale entry is still the last
// thing known, and reporting it is the same choice checkForUpdate makes.
test('updateAvailableFromCache ignores how old the cached answer is', async () => {
  const cachePath = tmpCache();
  writeFileSync(cachePath, JSON.stringify({ checkedAt: 0, latest: '2.0.0' }));
  assert.equal(await updateAvailableFromCache({ current: '1.0.0', cachePath }), true);
});
