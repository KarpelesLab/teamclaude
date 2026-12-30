import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// `teamclaude update` as a subprocess, run from a copy of the package laid out
// where an installer puts it: the command reads the install kind off the
// package root it runs from and the path it was launched by. Stubs keep the run
// off the network and make an install visible. A preload answers the registry
// with a newer release; PATH holds nothing but an `npm` script that records
// each call and installs nothing; a `pnpm` script of the same kind sits where a
// test puts it. A copy that fell through to the wrong tool would leave a line
// in the other one's record.

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const PKG = '@karpeleslab/teamclaude';

const REGISTRY_STUB = "globalThis.fetch = async () => new Response(JSON.stringify({ 'dist-tags': { latest: '999.0.0' } }), { status: 200 });\n";

// `npm root -g` answers NPM_ROOT; every call is recorded in NPM_LOG.
const NPM_STUB = [
  '#!/bin/sh',
  'printf \'%s\\n\' "$*" >> "$NPM_LOG"',
  'if [ "$1" = root ]; then printf \'%s\\n\' "$NPM_ROOT"; fi',
  '',
].join('\n');

// `pnpm root -g` answers PNPM_ROOT. Each call is recorded in PNPM_LOG with what
// pnpm needs from its environment: its home, its global bin directory
// (PNPM_BIN_DIR) on PATH, without which the real one refuses global commands,
// and the release age it is told to require. PNPM_REFUSAL makes `add` fail with
// that text, as a held-back release does.
const PNPM_STUB = [
  '#!/bin/sh',
  'case ":$PATH:" in *":$PNPM_BIN_DIR:"*) onpath=yes ;; *) onpath=no ;; esac',
  'printf \'%s | home=%s | bin-on-path=%s | age=%s\\n\' "$*" "${PNPM_HOME-}" "$onpath" "${pnpm_config_minimum_release_age-unset}" >> "$PNPM_LOG"',
  'if [ "$1" = root ]; then printf \'%s\\n\' "$PNPM_ROOT"; exit 0; fi',
  'if [ -n "${PNPM_REFUSAL-}" ]; then printf \'%s\\n\' "$PNPM_REFUSAL" >&2; exit 1; fi',
  '',
].join('\n');

/**
 * Copy the package to `<tmp>/<pkgDir>` and run `teamclaude update` from it,
 * with `npm root -g` answering `<tmp>/<npmRoot>`.
 *
 * `launch` is the script path to start it by, relative to the temp directory,
 * for a copy reached through a link (`link`: `[from, to]`, both relative, made
 * before the run). `files` are written first (relative path to content), and
 * `pnpm` puts the pnpm stub at that relative path. `pnpmRoot` is what it
 * answers for its global root, and `env` adds to the environment. The copy's
 * own version is `version`, a plain release unless a test says otherwise: the
 * checkout these tests run from may carry any version, and a copy that is not
 * a release is not updated at all.
 * @param {{ pkgDir: string, npmRoot?: string, launch?: string, link?: [string, string], files?: Record<string, string>, pnpm?: string, pnpmRoot?: string, version?: string, env?: Record<string, string> }} layout
 */
async function runUpdate({ pkgDir, npmRoot = 'lib/node_modules', launch, link, files = {}, pnpm, pnpmRoot, version = '1.0.0', env = {} }) {
  // The real path: the CLI derives its package root from its own resolved URL.
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'teamclaude-update-')));
  try {
    const root = join(dir, pkgDir);
    await mkdir(root, { recursive: true });
    await cp(join(repoRoot, 'src'), join(root, 'src'), { recursive: true });
    const manifest = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'));
    await writeFile(join(root, 'package.json'), JSON.stringify({ ...manifest, version }));
    for (const [rel, content] of Object.entries(files)) {
      await mkdir(dirname(join(dir, rel)), { recursive: true });
      await writeFile(join(dir, rel), content);
    }
    if (link) {
      await mkdir(dirname(join(dir, link[0])), { recursive: true });
      await symlink(join(dir, link[1]), join(dir, link[0]));
    }
    const bin = join(dir, 'bin');
    await mkdir(bin);
    await writeFile(join(bin, 'npm'), NPM_STUB);
    await chmod(join(bin, 'npm'), 0o755);
    if (pnpm) {
      await mkdir(dirname(join(dir, pnpm)), { recursive: true });
      await writeFile(join(dir, pnpm), PNPM_STUB);
      await chmod(join(dir, pnpm), 0o755);
    }
    const stub = join(dir, 'registry-stub.mjs');
    await writeFile(stub, REGISTRY_STUB);
    const npmLog = join(dir, 'npm.log');
    const pnpmLog = join(dir, 'pnpm.log');
    const child = spawn(process.execPath, ['--import', pathToFileURL(stub).href, join(dir, launch ?? join(pkgDir, 'src', 'index.js')), 'update'], {
      env: {
        ...process.env,
        PATH: bin,
        NPM_LOG: npmLog,
        NPM_ROOT: join(dir, npmRoot),
        PNPM_LOG: pnpmLog,
        PNPM_ROOT: pnpmRoot ? join(dir, pnpmRoot) : '',
        PNPM_BIN_DIR: pnpm ? dirname(join(dir, pnpm)) : '',
        // Not the developer's own: the copy's path is what names pnpm's home.
        PNPM_HOME: '',
        TEAMCLAUDE_CONFIG: join(dir, 'config.json'),
        TEAMCLAUDE_DISABLE_AUTOUPDATE: '1',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('update command did not exit')); }, 60_000);
      child.on('error', reject);
      child.on('exit', c => { clearTimeout(timer); resolve(c); });
    });
    const npmCalls = await readFile(npmLog, 'utf8').catch(() => '');
    const pnpmCalls = (await readFile(pnpmLog, 'utf8').catch(() => '')).split(dir).join('<tmp>');
    return { code, stdout: stdout.split(dir).join('<tmp>'), stderr, npmCalls, pnpmCalls };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// The two places pnpm keeps a global package. In the first (pnpm before 11)
// its real path runs through a `.pnpm` store under the global node_modules. In
// the second each global package has a group of its own, and the real path is
// in pnpm's store: only the path it is launched by shows where it was installed.
const CLASSIC = {
  pkgDir: `pnpm/global/5/node_modules/.pnpm/@karpeleslab+teamclaude@1.1.25/node_modules/${PKG}`,
  link: /** @type {[string, string]} */ ([`pnpm/global/5/node_modules/${PKG}`, `pnpm/global/5/node_modules/.pnpm/@karpeleslab+teamclaude@1.1.25/node_modules/${PKG}`]),
  launch: `pnpm/global/5/node_modules/${PKG}/src/index.js`,
  modules: 'pnpm/global/5/node_modules',
  manifest: 'pnpm/global/5/package.json',
  pnpmRoot: 'pnpm/global/5/node_modules',
  pnpm: 'pnpm/pnpm',
};
const GROUPED = {
  pkgDir: `pnpm/store/v11/links/@karpeleslab/teamclaude/1.1.25/0a1b2c/node_modules/${PKG}`,
  link: /** @type {[string, string]} */ ([`pnpm/global/v11/4323d43b/node_modules/${PKG}`, `pnpm/store/v11/links/@karpeleslab/teamclaude/1.1.25/0a1b2c/node_modules/${PKG}`]),
  launch: `pnpm/global/v11/4323d43b/node_modules/${PKG}/src/index.js`,
  modules: 'pnpm/global/v11/4323d43b/node_modules',
  manifest: 'pnpm/global/v11/4323d43b/package.json',
  pnpmRoot: 'pnpm/global/v11',
  pnpm: 'pnpm/bin/pnpm',
};

/** A global install of `spec` in `layout`, as runUpdate's arguments. */
const pnpmGlobal = (/** @type {typeof CLASSIC} */ layout, spec = '1.1.25') => ({
  pkgDir: layout.pkgDir, link: layout.link, launch: layout.launch, pnpmRoot: layout.pnpmRoot, pnpm: layout.pnpm,
  files: { [`${layout.modules}/.modules.yaml`]: 'layoutVersion: 5\n', [layout.manifest]: JSON.stringify({ dependencies: { [PKG]: spec } }) },
});

// pnpm is not on PATH in any of these, as it is not in a service started by
// launchd or systemd: it is found in the copy's own pnpm home.
for (const [name, layout] of /** @type {const} */ ([['a .pnpm store under the global node_modules', CLASSIC], ['a group of its own and a real path in the store', GROUPED]])) {
  test(`update from a pnpm global install (${name}) runs that pnpm, never npm`, { skip: process.platform === 'win32' }, async () => {
    const result = await runUpdate(pnpmGlobal(layout));
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^Updating 1\.0\.0 → 999\.0\.0 …$/m);
    assert.match(result.stdout, /^Updated to 999\.0\.0\./m);
    assert.equal(result.npmCalls, '');
    assert.deepEqual(result.pnpmCalls.trim().split('\n'), [
      'root -g | home=<tmp>/pnpm | bin-on-path=yes | age=unset',
      `add -g ${PKG}@999.0.0 | home=<tmp>/pnpm | bin-on-path=yes | age=unset`,
    ]);
  });
}

// pnpm 11 can hold a release back. The update leaves that to pnpm's own
// setting unless `pnpmMinimumReleaseAge` names an age.
test('update tells pnpm the release age the config asks for, or leaves it to pnpm', { skip: process.platform === 'win32' }, async () => {
  const ages = async (/** @type {unknown} */ setting) => {
    const result = await runUpdate({ ...pnpmGlobal(GROUPED), files: { ...pnpmGlobal(GROUPED).files, 'config.json': JSON.stringify({ accounts: [], pnpmMinimumReleaseAge: setting }) } });
    assert.equal(result.code, 0, result.stderr);
    return result.pnpmCalls.trim().split('\n').at(-1)?.split(' | ').at(-1);
  };
  assert.equal(await ages(1440), 'age=1440');
  assert.equal(await ages(0), 'age=0');
  assert.equal(await ages('inherit'), 'age=unset');
  assert.equal(await ages(undefined), 'age=unset');
});

// `npm install -g` would put a second copy in npm's global directory, report
// "Updated", and leave the pnpm copy, the one on PATH, on the old version. With
// no pnpm to run, the command is named instead.
test('update from a pnpm copy with no pnpm to run names the pnpm command and never runs npm', { skip: process.platform === 'win32' }, async () => {
  const result = await runUpdate({ ...pnpmGlobal(GROUPED), pnpm: undefined });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^This copy was installed with pnpm, which npm cannot update \(no pnpm was found to run\)\. Run: pnpm add -g @karpeleslab\/teamclaude@latest$/m);
  assert.doesNotMatch(result.stdout, /Updat(?:ing|ed) /);
  assert.equal(result.npmCalls, '');
  assert.equal(result.pnpmCalls, '');
});

// Launched by its real path, a `.pnpm` copy still reads as pnpm's (the test
// this file began with); pnpm is found beside it and asked.
test('update from a pnpm copy launched by its real path is still pnpm\'s', { skip: process.platform === 'win32' }, async () => {
  const result = await runUpdate({ ...pnpmGlobal(CLASSIC), launch: undefined });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^Updated to 999\.0\.0\./m);
  assert.equal(result.npmCalls, '');
});

// A copy installed from a repository or a tarball is somebody's own build: the
// registry release would replace it with something they did not ask for.
test('update leaves a pnpm copy installed from a repository alone', { skip: process.platform === 'win32' }, async () => {
  const result = await runUpdate(pnpmGlobal(GROUPED, 'github:owner/repo#0123abc'));
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^This copy was installed with pnpm, which npm cannot update \(it was installed from github:owner\/repo#0123abc, not from the registry\)\. Run: pnpm add -g/m);
  assert.equal(result.npmCalls, '');
  assert.equal(result.pnpmCalls, '', 'pnpm is not even asked');
});

// A project's dependency: `pnpm add -g` would add a second, global copy.
test('update leaves a pnpm project dependency alone', { skip: process.platform === 'win32' }, async () => {
  const result = await runUpdate({
    pkgDir: `app/node_modules/.pnpm/@karpeleslab+teamclaude@1.1.25/node_modules/${PKG}`,
    link: [`app/node_modules/${PKG}`, `app/node_modules/.pnpm/@karpeleslab+teamclaude@1.1.25/node_modules/${PKG}`],
    launch: `app/node_modules/${PKG}/src/index.js`,
    files: { 'app/node_modules/.modules.yaml': 'layoutVersion: 5\n', 'app/package.json': JSON.stringify({ dependencies: { [PKG]: '^1.1.25' } }) },
    pnpm: 'pnpm/bin/pnpm', pnpmRoot: 'pnpm/global/v11', env: { PATH_EXTRA: '' },
  });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /\(it is not in pnpm's global directory\)\. Run: pnpm add -g/);
  assert.equal(result.npmCalls, '');
  assert.equal(result.pnpmCalls, '');
});

// A pnpm that keeps its global packages elsewhere does not own this copy.
test('update does not run a pnpm that names another global directory', { skip: process.platform === 'win32' }, async () => {
  const result = await runUpdate({ ...pnpmGlobal(GROUPED), pnpmRoot: 'elsewhere/global/v11' });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /\(pnpm does not name its directory as the global one\)\. Run: pnpm add -g/);
  assert.deepEqual(result.pnpmCalls.trim().split('\n'), ['root -g | home=<tmp>/pnpm | bin-on-path=yes | age=unset']);
});

// pnpm refuses a release younger than the age it requires. That is not a
// failure of the update, and the line says what it is.
test('update says so when pnpm holds the release back for its age', { skip: process.platform === 'win32' }, async () => {
  const refusal = 'Error: ERR_PNPM_NO_MATURE_MATCHING_VERSION  1 version does not meet the minimumReleaseAge constraint';
  const result = await runUpdate({ ...pnpmGlobal(GROUPED), env: { PNPM_REFUSAL: refusal } });
  assert.equal(result.code, 1, 'a script running the update can tell it did not happen');
  assert.match(result.stderr, /ERR_PNPM_NO_MATURE_MATCHING_VERSION/, 'pnpm\'s own words are passed through');
  assert.match(result.stderr, /^pnpm is holding 999\.0\.0 back until it is older \(its own minimumReleaseAge; "pnpmMinimumReleaseAge": 0 in the config overrides it for this update\)\. Run this again later\.$/m);
  assert.doesNotMatch(result.stdout, /^Updated to/m);
  const failed = await runUpdate({ ...pnpmGlobal(GROUPED), env: { PNPM_REFUSAL: 'ERR_PNPM_FETCH_404' } });
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /^Update failed\. Try manually: pnpm add -g @karpeleslab\/teamclaude@latest$/m);
});

// The same harness on a copy npm installed globally: the stubs do see an npm
// install, so the empty records above are the command's doing.
test('update from an npm global copy still installs with npm', { skip: process.platform === 'win32' }, async () => {
  const result = await runUpdate({
    pkgDir: 'lib/node_modules/@karpeleslab/teamclaude',
    npmRoot: 'lib/node_modules',
  });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^Updated to 999\.0\.0\./m);
  assert.match(result.npmCalls, /^install -g @karpeleslab\/teamclaude@999\.0\.0$/m);
  assert.equal(result.pnpmCalls, '');
});

// A version with a suffix is a build of the operator's own (a fork, a branch
// with patches on it). The next release reads as newer, and installing it
// would undo the build: the command says what would replace it instead.
for (const [tool, layout] of /** @type {const} */ ([['npm', { pkgDir: `lib/node_modules/${PKG}` }], ['pnpm', pnpmGlobal(GROUPED)]])) {
  test(`update leaves a ${tool} copy that is not a published release as it is`, { skip: process.platform === 'win32' }, async () => {
    const result = await runUpdate({ ...layout, version: '1.1.35-local.2' });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`^999\\.0\\.0 is out, but this copy \\(1\\.1\\.35-local\\.2\\) is not a published release, so it is left as it is\\. To replace it: ${tool === 'npm' ? 'npm install' : 'pnpm add'} -g @karpeleslab/teamclaude@latest$`, 'm'));
    assert.doesNotMatch(result.npmCalls, /install/);
    assert.doesNotMatch(result.pnpmCalls, /add/);
  });
}
