// pnpm as the installer of this package: where it put a copy, what it was
// asked to install, and which pnpm to run to update it.
//
// Pure path work plus a few file reads, with every one of them injectable, so
// the updater and the service unit can ask without spawning anything.
//
// Two layouts are known (observed with pnpm 12.29; the first is the one pnpm
// has used for years):
//
//   <home>/global/5/node_modules/@scope/name
//       -> .pnpm/@scope+name@1.2.3/node_modules/@scope/name
//
//   <home>/global/v11/<group>/node_modules/@scope/name
//       -> <store>/v11/links/@scope/name/1.2.3/<hash>/node_modules/@scope/name
//
// In the second, `<group>` is a symlink pnpm re-points at a new directory on
// every install, each global package has a group (a small project) of its own,
// and the real path of the package has no `.pnpm` segment at all: it lives in
// the store. Either way the `node_modules` the package was installed into
// holds pnpm's `.modules.yaml`, and the directory above it holds the
// `package.json` that records what was asked for.

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';

/** @param {string} p */
const slashes = p => String(p).split('\\').join('/');

/**
 * pnpm's home directory, read off a path inside its global directory
 * (`<home>/global/<layout>/node_modules/…` or
 * `<home>/global/<layout>/<group>/node_modules/…`), or null for any other path.
 * The match is the outermost one: a project that happens to sit under a
 * directory named `global` is told apart later, by asking pnpm.
 * @param {string|null|undefined} path
 * @returns {string|null}
 */
export function pnpmHomeOf(path) {
  if (typeof path !== 'string' || !path) return null;
  const m = /^(.*?)\/global\/[^/]+(?:\/[^/]+)?\/node_modules(?:\/|$)/.exec(slashes(path));
  return m && m[1] ? m[1] : null;
}

/**
 * Whether a dependency specifier names a registry release: a version, a range
 * or a dist-tag. Anything with a protocol or a path in it (`github:owner/repo`,
 * a git or tarball URL, `file:`, `link:`, an `npm:` alias) is a copy from
 * somewhere else, which a registry install would replace with something the
 * operator did not ask for.
 * @param {unknown} spec
 */
export function isRegistrySpec(spec) {
  return typeof spec === 'string' && spec.length > 0 && spec.length <= 64
    && !/[:/\\]/.test(spec) && /^[\w.^~<>=*| +-]+$/.test(spec);
}

/**
 * Where pnpm installed this copy, or null when pnpm did not install it.
 *
 * `entry` is the script path as launched (`argv[1]`, unresolved): pnpm's shim,
 * and a service unit written by `service install`, both name the package
 * through the `node_modules` it was installed into, which the real path no
 * longer shows in the second layout above.
 *
 * `modulesDir` is null when the copy is pnpm's but was launched by its real
 * path, so the place it was installed into cannot be read off anything.
 *
 * @param {Object} opts
 * @param {string} opts.root  the package root (real path)
 * @param {string} opts.pkgName
 * @param {string|null} [opts.entry]
 * @param {(p: string) => boolean} [opts.exists]
 * @param {(p: string) => string} [opts.realpath]
 * @param {(p: string, enc: 'utf8') => string} [opts.read]
 * @returns {{ modulesDir: string|null, home: string|null, spec: string|null }|null}
 */
export function pnpmPlacement({ root, pkgName, entry = process.argv[1], exists = existsSync, realpath = realpathSync, read = readFileSync }) {
  /** @param {string} p */
  const real = (p) => { try { return slashes(realpath(p)); } catch { return null; } };
  const suffix = `/node_modules/${pkgName}`;
  const realRoot = real(root) ?? slashes(root);

  /** @type {string|null} */
  let modulesDir = null;
  // As launched: `<modules>/<pkg>/src/index.js`, when that is this very copy.
  if (typeof entry === 'string' && entry) {
    const launched = slashes(resolve(dirname(entry), '..'));
    if (launched.endsWith(suffix) && real(launched) === realRoot) {
      const dir = launched.slice(0, -pkgName.length - 1);
      if (exists(join(dir, '.modules.yaml'))) modulesDir = dir;
    }
  }
  if (!modulesDir) {
    // By its real path: inside a `.pnpm` virtual store, the `node_modules`
    // that holds it. Inside the global store's `links`, nothing says where.
    const at = realRoot.indexOf('/node_modules/.pnpm/');
    if (at >= 0) modulesDir = realRoot.slice(0, at + '/node_modules'.length);
    else if (!/\/links\/(?:@[^/]+\/)?[^/]+\/[^/]+\/[^/]+\/node_modules\//.test(realRoot)) return null;
  }
  if (!modulesDir) return { modulesDir: null, home: null, spec: null };

  /** @type {string|null} */
  let spec = null;
  try {
    const manifest = JSON.parse(read(join(dirname(modulesDir), 'package.json'), 'utf8'));
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      const value = manifest?.[field]?.[pkgName];
      if (typeof value === 'string') { spec = value; break; }
    }
  } catch { /* no manifest beside it: what was asked for is unknown */ }
  return { modulesDir, home: pnpmHomeOf(modulesDir), spec };
}

/**
 * The pnpm to run for a copy under `home`, and the environment to run it in,
 * or null when none is found. Its own binary directory first (a standalone
 * pnpm lives in its home), then PATH.
 *
 * The environment matters as much as the binary: pnpm refuses every global
 * command when its global bin directory is not on PATH
 * (`ERR_PNPM_GLOBAL_BIN_DIR_NOT_IN_PATH`), and a service started by launchd or
 * systemd has neither that directory on PATH nor `PNPM_HOME` set. That
 * directory is `<home>/bin`, or `<home>` itself for a pnpm before 11.
 *
 * Not on Windows: there `pnpm` is a `.cmd` shim, which needs a shell to run.
 *
 * @param {Object} opts
 * @param {string|null} opts.home
 * @param {Record<string, string|undefined>} [opts.env]
 * @param {(p: string) => boolean} [opts.exists]
 * @param {string} [opts.platform]
 * @returns {{ bin: string, env: Record<string, string|undefined> }|null}
 */
export function locatePnpm({ home, env = process.env, exists = existsSync, platform = process.platform }) {
  if (platform === 'win32') return null;
  const pathDirs = String(env.PATH || '').split(delimiter).filter(Boolean);
  const own = home ? [join(home, 'bin'), home] : [];
  const bin = [...own, ...pathDirs].map(dir => join(dir, 'pnpm')).find(candidate => exists(candidate));
  if (!bin) return null;
  const path = [...new Set([...own, dirname(bin), ...pathDirs])].join(delimiter);
  return { bin, env: { ...env, PATH: path, ...(home && !env.PNPM_HOME ? { PNPM_HOME: home } : {}) } };
}

/**
 * The directories a service's PATH needs for pnpm to update a copy launched as
 * `entry`: pnpm's global bin directory (see locatePnpm) and wherever the
 * `pnpm` on the installing shell's PATH lives. Empty for a copy pnpm does not
 * manage.
 * @param {Object} opts
 * @param {string} opts.entry
 * @param {string} [opts.pathEnv]
 * @param {(p: string) => boolean} [opts.exists]
 * @returns {string[]}
 */
export function pnpmServiceDirs({ entry, pathEnv = process.env.PATH || '', exists = existsSync }) {
  const home = pnpmHomeOf(slashes(resolve(entry)));
  if (!home) return [];
  // `<home>/bin` where there is one; before pnpm 11 the home is the bin directory.
  const dirs = exists(join(home, 'bin')) ? [join(home, 'bin')] : exists(home) ? [home] : [];
  const onPath = String(pathEnv).split(delimiter).filter(Boolean).find(dir => exists(join(dir, 'pnpm')));
  if (onPath) dirs.push(onPath);
  return [...new Set(dirs)];
}
