// pnpm as the installer of this package: reading where it put a copy, what it
// was asked to install, and which pnpm to run for it (src/pnpm.js). Path work
// only: every file-system call is a fake, and nothing is spawned.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pnpmHomeOf, isRegistrySpec, pnpmPlacement, locatePnpm, pnpmServiceDirs } from '../src/pnpm.js';

const PKG = '@karpeleslab/teamclaude';

// The two layouts, as paths. `classic` is a `.pnpm` virtual store under the
// global `node_modules`; `grouped` is pnpm 11's, where each global package has
// a group of its own and the package's real path is in the store.
const classic = {
  home: '/home/x/.local/share/pnpm',
  modules: '/home/x/.local/share/pnpm/global/5/node_modules',
  real: '/home/x/.local/share/pnpm/global/5/node_modules/.pnpm/@karpeleslab+teamclaude@1.1.25/node_modules/@karpeleslab/teamclaude',
};
const grouped = {
  home: '/Users/x/Library/pnpm',
  modules: '/Users/x/Library/pnpm/global/v11/4323d43b/node_modules',
  real: '/Users/x/Library/pnpm/store/v11/links/@karpeleslab/teamclaude/1.1.35/32b0e88c/node_modules/@karpeleslab/teamclaude',
};

/**
 * A file system in which `<modules>/<PKG>` is a link to `real`, `<modules>`
 * holds pnpm's marker, and the directory above it a manifest asking for `spec`.
 * @param {{ modules: string, real: string }} layout @param {string|null} [spec]
 */
function fsFor(layout, spec = '1.1.35') {
  const launched = `${layout.modules}/${PKG}`;
  return {
    exists: (/** @type {string} */ p) => p === `${layout.modules}/.modules.yaml`,
    realpath: (/** @type {string} */ p) => (p === launched || p === layout.real ? layout.real : p),
    read: (/** @type {string} */ p) => {
      if (spec != null && p === `${layout.modules.replace(/\/node_modules$/, '')}/package.json`) return JSON.stringify({ dependencies: { [PKG]: spec } });
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
  };
}

test('pnpmHomeOf reads pnpm\'s home off a path in its global directory', () => {
  assert.equal(pnpmHomeOf(`${classic.modules}/${PKG}/src/index.js`), classic.home);
  assert.equal(pnpmHomeOf(classic.modules), classic.home);
  assert.equal(pnpmHomeOf(`${grouped.modules}/${PKG}/src/index.js`), grouped.home);
  assert.equal(pnpmHomeOf('C:\\Users\\x\\AppData\\Local\\pnpm\\global\\5\\node_modules\\x'), 'C:/Users/x/AppData/Local/pnpm');
  for (const other of ['/home/x/project/node_modules/x', '/usr/lib/node_modules/x', grouped.real, '/global/5/node_modules/x', '', null, undefined]) {
    assert.equal(pnpmHomeOf(other), null, String(other));
  }
});

test('isRegistrySpec tells a release, a range or a tag from a copy fetched elsewhere', () => {
  for (const spec of ['1.1.35', '^1.1.35', '~1.2', '>=1 <2', 'latest', 'next', '1.2.0-rc.1', '*']) assert.equal(isRegistrySpec(spec), true, spec);
  for (const spec of [
    'github:owner/repo#0123abc', 'owner/repo', 'git+https://github.com/owner/repo.git', 'https://example.com/pkg.tgz',
    'file:../pkg', 'link:../pkg', 'npm:other@1.0.0', 'workspace:*', '', null, undefined, 42, 'x'.repeat(65),
  ]) assert.equal(isRegistrySpec(spec), false, String(spec));
});

test('pnpmPlacement: a classic global install, launched through its link', () => {
  const placed = pnpmPlacement({ root: classic.real, pkgName: PKG, entry: `${classic.modules}/${PKG}/src/index.js`, ...fsFor(classic, '^1.1.25') });
  assert.deepEqual(placed, { modulesDir: classic.modules, home: classic.home, spec: '^1.1.25' });
});

test('pnpmPlacement: a classic install is recognized by its real path alone', () => {
  // Launched by the real path (or by anything else): the `.pnpm` segment says
  // which node_modules it was installed into.
  const fs = fsFor(classic);
  for (const entry of [`${classic.real}/src/index.js`, '/somewhere/else/cli.js', null]) {
    assert.deepEqual(pnpmPlacement({ root: classic.real, pkgName: PKG, entry, ...fs }), { modulesDir: classic.modules, home: classic.home, spec: '1.1.35' });
  }
});

// pnpm 11 moved a global package's real path into the store: no `.pnpm`
// segment, so only the path it was launched by says where it was installed.
test('pnpmPlacement: a grouped global install, launched through its group', () => {
  const fs = fsFor(grouped);
  // As pnpm's shim spells it: through the bin directory and back out.
  const entry = `${grouped.home}/bin/../global/v11/4323d43b/node_modules/${PKG}/src/index.js`;
  assert.deepEqual(pnpmPlacement({ root: grouped.real, pkgName: PKG, entry, ...fs }), { modulesDir: grouped.modules, home: grouped.home, spec: '1.1.35' });
});

test('pnpmPlacement: a grouped install launched by its real path is pnpm\'s, place unknown', () => {
  const fs = fsFor(grouped);
  assert.deepEqual(pnpmPlacement({ root: grouped.real, pkgName: PKG, entry: `${grouped.real}/src/index.js`, ...fs }), { modulesDir: null, home: null, spec: null });
});

test('pnpmPlacement: a project dependency has a place and no pnpm home', () => {
  const project = { modules: '/home/x/app/node_modules', real: '/home/x/app/node_modules/.pnpm/@karpeleslab+teamclaude@1.1.35/node_modules/@karpeleslab/teamclaude' };
  const placed = pnpmPlacement({ root: project.real, pkgName: PKG, entry: `${project.modules}/${PKG}/src/index.js`, ...fsFor(project, '^1.1.35') });
  assert.deepEqual(placed, { modulesDir: project.modules, home: null, spec: '^1.1.35' });
});

test('pnpmPlacement: what was asked for is read from any dependency field, or is unknown', () => {
  const fs = fsFor(grouped, null);
  const entry = `${grouped.modules}/${PKG}/src/index.js`;
  assert.equal(pnpmPlacement({ root: grouped.real, pkgName: PKG, entry, ...fs })?.spec, null);
  const dev = { ...fs, read: () => JSON.stringify({ devDependencies: { [PKG]: 'github:owner/repo#abc' } }) };
  assert.equal(pnpmPlacement({ root: grouped.real, pkgName: PKG, entry, ...dev })?.spec, 'github:owner/repo#abc');
  const junk = { ...fs, read: () => '{ not json' };
  assert.equal(pnpmPlacement({ root: grouped.real, pkgName: PKG, entry, ...junk })?.spec, null);
});

test('pnpmPlacement: a copy npm installed, or one launched as another copy, is not pnpm\'s', () => {
  const none = { exists: () => false, realpath: (/** @type {string} */ p) => p, read: () => { throw new Error('ENOENT'); } };
  const npm = '/usr/lib/node_modules/@karpeleslab/teamclaude';
  assert.equal(pnpmPlacement({ root: npm, pkgName: PKG, entry: `${npm}/src/index.js`, ...none }), null);
  assert.equal(pnpmPlacement({ root: '/home/x/app/node_modules/@karpeleslab/teamclaude', pkgName: PKG, entry: null, ...none }), null);
  // The entry names a pnpm install of the package, but it is not this copy.
  const fs = fsFor(grouped);
  assert.equal(pnpmPlacement({ root: npm, pkgName: PKG, entry: `${grouped.modules}/${PKG}/src/index.js`, ...fs }), null);
  // A realpath that throws (a path that is gone) reads as no match, not a crash.
  const gone = { ...none, realpath: () => { throw new Error('ENOENT'); } };
  assert.equal(pnpmPlacement({ root: npm, pkgName: PKG, entry: `${npm}/src/index.js`, ...gone }), null);
});

test('locatePnpm prefers the pnpm in the copy\'s own home, and gives it its bin directory and home', () => {
  const env = { PATH: '/usr/bin:/bin', OTHER: '1' };
  const found = locatePnpm({ home: grouped.home, env, exists: p => p === `${grouped.home}/bin/pnpm`, platform: 'darwin' });
  assert.equal(found?.bin, `${grouped.home}/bin/pnpm`);
  assert.equal(found?.env.PATH, `${grouped.home}/bin:${grouped.home}:/usr/bin:/bin`);
  assert.equal(found?.env.PNPM_HOME, grouped.home);
  assert.equal(found?.env.OTHER, '1');
  // Before pnpm 11 the home is the bin directory.
  assert.equal(locatePnpm({ home: classic.home, env, exists: p => p === `${classic.home}/pnpm`, platform: 'linux' })?.bin, `${classic.home}/pnpm`);
});

test('locatePnpm falls back to PATH, keeps a PNPM_HOME that is set, and gives up cleanly', () => {
  const env = { PATH: '/opt/homebrew/bin:/usr/bin', PNPM_HOME: '/custom/pnpm' };
  const found = locatePnpm({ home: grouped.home, env, exists: p => p === '/opt/homebrew/bin/pnpm', platform: 'darwin' });
  assert.equal(found?.bin, '/opt/homebrew/bin/pnpm');
  assert.equal(found?.env.PATH, `${grouped.home}/bin:${grouped.home}:/opt/homebrew/bin:/usr/bin`, 'the global bin directory is on PATH even so');
  assert.equal(found?.env.PNPM_HOME, '/custom/pnpm');
  assert.equal(locatePnpm({ home: null, env, exists: p => p === '/opt/homebrew/bin/pnpm', platform: 'darwin' })?.env.PNPM_HOME, '/custom/pnpm');
  assert.equal(locatePnpm({ home: grouped.home, env, exists: () => false, platform: 'darwin' }), null);
  assert.equal(locatePnpm({ home: grouped.home, env, exists: () => true, platform: 'win32' }), null, 'a .cmd shim needs a shell');
});

test('pnpmServiceDirs: what a service needs on PATH for pnpm to update the copy', () => {
  const entry = `${grouped.modules}/${PKG}/src/index.js`;
  const dirs = pnpmServiceDirs({ entry, pathEnv: '/usr/bin:/opt/homebrew/bin', exists: p => [`${grouped.home}/bin`, '/opt/homebrew/bin/pnpm'].includes(p) });
  assert.deepEqual(dirs, [`${grouped.home}/bin`, '/opt/homebrew/bin']);
  // Before pnpm 11: the home itself, where pnpm also lives.
  const old = pnpmServiceDirs({ entry: `${classic.modules}/${PKG}/src/index.js`, pathEnv: `${classic.home}:/usr/bin`, exists: p => [classic.home, `${classic.home}/pnpm`].includes(p) });
  assert.deepEqual(old, [classic.home]);
  assert.deepEqual(pnpmServiceDirs({ entry: '/opt/homebrew/bin/teamclaude', pathEnv: '/opt/homebrew/bin', exists: () => true }), [], 'not a pnpm copy');
});
