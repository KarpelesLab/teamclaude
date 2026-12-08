// Download and install oxinfer (https://github.com/KarpelesLab/oxinfer), the
// local inference server behind `localAI` (local-ai.js).
//
// What this trusts, and what it does not:
//
//   - The release is found through the GitHub API, and the archive's SHA-256
//     is checked against the `digest` GitHub computed for the asset when it
//     was uploaded. An asset without a digest is refused: nothing is installed
//     that could not be checked. This catches a corrupted or truncated
//     download, and a download tampered with on the way. It does NOT protect
//     against a compromised release, whose digest is computed over whatever
//     was uploaded; an operator who wants to vet the binary themselves installs
//     it and names it in `localAI.binary`, and nothing is downloaded.
//   - Every URL (the API, the asset, and every redirect) must be https on a
//     GitHub host; the asset URL must name the oxinfer repository's releases.
//   - The download is capped in size, written to a temporary directory,
//     verified, and only then is the one executable extracted from it
//     (archive-extract.js), made 0755, and the directory renamed into place.
//
// The installed binary's own SHA-256 is recorded beside it, and checked again
// each time it is launched, so a binary changed on disk after install is not
// run.

import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, openSync, writeSync, closeSync, existsSync } from 'node:fs';
import { mkdir, readFile, writeFile, readdir, rename, rm, chmod, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { extractTarGzEntry, extractZipEntry } from './archive-extract.js';
import { proxyFetch } from './upstream-fetch.js';

/** The GitHub API base of the oxinfer repository. */
export const OXINFER_API_BASE = 'https://api.github.com/repos/KarpelesLab/oxinfer';

/** The largest archive downloaded (1 GiB). */
export const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;

const ALLOWED_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

/** Thrown when an install cannot proceed; the message says why. */
export class InstallError extends Error {}

/**
 * Whether `url` may be fetched by the installer: https, on a GitHub host.
 * @param {string} url
 */
export function isAllowedDownloadUrl(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  if (u.port && u.port !== '443') return false;
  return ALLOWED_HOSTS.has(u.hostname.toLowerCase());
}

/** A release version as written in a tag: `v0.0.36` or `0.0.36`, normalised. */
const VERSION_RE = /^v?(\d{1,6}\.\d{1,6}\.\d{1,6})$/;

/**
 * The version in `tag`, without its `v`, or null when it is not one.
 * @param {unknown} tag
 * @returns {string|null}
 */
export function parseVersion(tag) {
  if (typeof tag !== 'string') return null;
  const m = VERSION_RE.exec(tag);
  return m ? m[1] : null;
}

/**
 * Compare two versions numerically.
 * @param {string} a
 * @param {string} b
 */
export function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

/**
 * The release asset for this platform, or null where oxinfer publishes none.
 * @param {string} version without its `v`
 * @param {string} [platform]
 * @param {string} [arch]
 * @returns {{ name: string, kind: 'tar.gz'|'zip', binary: string }|null}
 */
export function platformAsset(version, platform = process.platform, arch = process.arch) {
  const v = `oxinfer-v${version}`;
  if (platform === 'linux' && arch === 'x64') return { name: `${v}-linux-x86_64-static.tar.gz`, kind: 'tar.gz', binary: 'oxinfer' };
  if (platform === 'linux' && arch === 'arm64') return { name: `${v}-linux-aarch64-static.tar.gz`, kind: 'tar.gz', binary: 'oxinfer' };
  if (platform === 'darwin' && (arch === 'x64' || arch === 'arm64')) return { name: `${v}-macos-universal.tar.gz`, kind: 'tar.gz', binary: 'oxinfer' };
  if (platform === 'win32' && arch === 'x64') return { name: `${v}-windows-x86_64.zip`, kind: 'zip', binary: 'oxinfer.exe' };
  if (platform === 'win32' && arch === 'arm64') return { name: `${v}-windows-aarch64.zip`, kind: 'zip', binary: 'oxinfer.exe' };
  return null;
}

/** The executable's file name on this platform. */
export function binaryName(platform = process.platform) {
  return platform === 'win32' ? 'oxinfer.exe' : 'oxinfer';
}

/**
 * @typedef {{
 *   apiBase?: string,
 *   fetchImpl?: (url: string, init?: Record<string, any>) => Promise<any>,
 *   isAllowedUrl?: (url: string) => boolean,
 *   platform?: string,
 *   arch?: string,
 *   maxArchiveBytes?: number,
 * }} FetchOptions
 *
 * @typedef {{
 *   version: string,
 *   assetName: string,
 *   kind: 'tar.gz'|'zip',
 *   binary: string,
 *   url: string,
 *   size: number,
 *   digest: string,
 * }} ReleaseAsset `digest` is the lowercase hex SHA-256
 */

/**
 * GET `url`, following up to five redirects by hand so each hop is checked
 * against the URL policy. Resolves with the final response.
 * @param {string} url
 * @param {Required<Pick<FetchOptions, 'fetchImpl'|'isAllowedUrl'>>} opts
 * @param {Record<string, string>} headers
 * @returns {Promise<any>}
 */
async function fetchChecked(url, { fetchImpl, isAllowedUrl }, headers) {
  let current = url;
  for (let hop = 0; hop <= 5; hop++) {
    if (!isAllowedUrl(current)) throw new InstallError(`refusing to fetch ${safeUrl(current)}: only https on a GitHub host is allowed`);
    const res = await fetchImpl(current, { headers, redirect: 'manual', signal: AbortSignal.timeout(30 * 60_000) });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      try { await res.arrayBuffer(); } catch { /* the body of a redirect is not read */ }
      if (!location) throw new InstallError(`${safeUrl(current)} redirected without a location`);
      current = new URL(location, current).toString();
      continue;
    }
    return res;
  }
  throw new InstallError(`too many redirects fetching ${safeUrl(url)}`);
}

/**
 * The URL without its query, for messages: a signed asset URL carries a token.
 * @param {string} url
 */
function safeUrl(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname}`.slice(0, 200);
  } catch {
    return '(not a URL)';
  }
}

const API_HEADERS = {
  accept: 'application/vnd.github+json',
  'x-github-api-version': '2022-11-28',
  'user-agent': 'teamclaude-local-ai',
};

/**
 * GET a GitHub API path, parsed.
 * @param {string} path
 * @param {Required<Pick<FetchOptions, 'apiBase'|'fetchImpl'|'isAllowedUrl'>>} opts
 * @returns {Promise<any>}
 */
async function apiGet(path, opts) {
  const res = await fetchChecked(`${opts.apiBase}${path}`, opts, API_HEADERS);
  if (res.status === 404) {
    try { await res.arrayBuffer(); } catch { /* not read */ }
    return null;
  }
  if (!res.ok) {
    try { await res.arrayBuffer(); } catch { /* not read */ }
    throw new InstallError(`the GitHub API answered ${res.status} for ${path}`);
  }
  return res.json();
}

/**
 * The asset of `release` for this platform, or null when it has none (yet:
 * binaries appear some minutes after a release is created).
 * @param {any} release
 * @param {string} platform
 * @param {string} arch
 * @returns {ReleaseAsset|null}
 */
function assetOf(release, platform, arch) {
  if (!release || release.draft) return null;
  const version = parseVersion(release.tag_name);
  if (!version) return null;
  const want = platformAsset(version, platform, arch);
  if (!want) throw new InstallError(`oxinfer publishes no build for ${platform}/${arch}; install it yourself and set localAI.binary`);
  const asset = Array.isArray(release.assets)
    ? release.assets.find((/** @type {any} */ a) => a && a.name === want.name && (a.state == null || a.state === 'uploaded'))
    : null;
  if (!asset) return null;
  const m = /^sha256:([0-9a-fA-F]{64})$/.exec(typeof asset.digest === 'string' ? asset.digest : '');
  if (!m) throw new InstallError(`release v${version}'s ${want.name} carries no sha256 digest; refusing to install what cannot be checked`);
  const url = asset.browser_download_url;
  if (typeof url !== 'string' || !isReleaseDownloadPath(url)) throw new InstallError(`release v${version}'s ${want.name} has an unexpected download URL`);
  return {
    version,
    assetName: want.name,
    kind: want.kind,
    binary: want.binary,
    url,
    size: Number.isSafeInteger(asset.size) && asset.size > 0 ? asset.size : 0,
    digest: m[1].toLowerCase(),
  };
}

/**
 * Whether `url`'s path is a download from oxinfer's own releases. The host is
 * left to the URL policy, so a test can stand in for GitHub.
 * @param {string} url
 */
function isReleaseDownloadPath(url) {
  try {
    return new URL(url).pathname.startsWith('/KarpelesLab/oxinfer/releases/download/');
  } catch {
    return false;
  }
}

/**
 * Find the release to install: the newest published (not draft, not
 * prerelease) release that has this platform's asset for "latest", or the
 * named version.
 * @param {string} version "latest" or a version such as "0.0.36"
 * @param {FetchOptions} [opts]
 * @returns {Promise<ReleaseAsset>}
 */
export async function resolveRelease(version, opts = {}) {
  const o = withDefaults(opts);
  if (version === 'latest') {
    const list = await apiGet('/releases?per_page=20', o);
    if (!Array.isArray(list)) throw new InstallError('the GitHub API did not answer with a release list');
    /** @type {any[]} */
    const releases = list;
    const candidates = releases
      .filter((/** @type {any} */ r) => r && !r.draft && !r.prerelease && parseVersion(r.tag_name))
      .sort((/** @type {any} */ a, /** @type {any} */ b) => compareVersions(String(parseVersion(b.tag_name)), String(parseVersion(a.tag_name))));
    for (const release of candidates) {
      const asset = assetOf(release, o.platform, o.arch);
      if (asset) return asset;
    }
    throw new InstallError(`no oxinfer release has a build for ${o.platform}/${o.arch} yet`);
  }
  const wanted = parseVersion(version);
  if (!wanted) throw new InstallError(`"${version}" is not a version (use "latest" or e.g. "0.0.36")`);
  const release = await apiGet(`/releases/tags/v${wanted}`, o);
  if (!release) throw new InstallError(`oxinfer has no release v${wanted}`);
  const asset = assetOf(release, o.platform, o.arch);
  if (!asset) throw new InstallError(`oxinfer v${wanted} has no build for ${o.platform}/${o.arch} (yet: builds are attached some minutes after a release)`);
  return asset;
}

/**
 * @param {FetchOptions} opts
 * @returns {Required<FetchOptions>}
 */
function withDefaults(opts) {
  return {
    apiBase: opts.apiBase ?? OXINFER_API_BASE,
    fetchImpl: opts.fetchImpl ?? ((url, init) => proxyFetch(url, init)),
    isAllowedUrl: opts.isAllowedUrl ?? isAllowedDownloadUrl,
    platform: opts.platform ?? process.platform,
    arch: opts.arch ?? process.arch,
    maxArchiveBytes: opts.maxArchiveBytes ?? MAX_ARCHIVE_BYTES,
  };
}

/**
 * Download `asset` to `dest` (created new), checking its SHA-256 against the
 * digest GitHub recorded and its size against the cap. On any failure the
 * partial file is removed.
 * @param {ReleaseAsset} asset
 * @param {string} dest
 * @param {FetchOptions} [opts]
 * @returns {Promise<void>}
 */
export async function downloadVerified(asset, dest, opts = {}) {
  const o = withDefaults(opts);
  const cap = asset.size > 0 ? Math.min(asset.size, o.maxArchiveBytes) : o.maxArchiveBytes;
  const res = await fetchChecked(asset.url, o, { accept: 'application/octet-stream', 'user-agent': API_HEADERS['user-agent'] });
  if (!res.ok || !res.body) {
    try { await res.arrayBuffer(); } catch { /* not read */ }
    throw new InstallError(`downloading ${asset.assetName} failed: ${res.status}`);
  }
  const hash = createHash('sha256');
  const fd = openSync(dest, 'wx', 0o600);
  let bytes = 0;
  let ok = false;
  try {
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        bytes += chunk.length;
        if (bytes > cap) throw new InstallError(`${asset.assetName} is larger than ${cap} bytes; refusing it`);
        hash.update(chunk);
        writeSync(fd, chunk);
      }
    } finally {
      try { reader.releaseLock(); } catch { /* already released */ }
    }
    if (asset.size > 0 && bytes !== asset.size) throw new InstallError(`${asset.assetName}: got ${bytes} bytes, the release says ${asset.size}`);
    const got = hash.digest('hex');
    if (got !== asset.digest) throw new InstallError(`${asset.assetName}: SHA-256 ${got} does not match the release's ${asset.digest}; not installed`);
    ok = true;
  } finally {
    closeSync(fd);
    if (!ok) await unlink(dest).catch(() => {});
  }
}

/**
 * The SHA-256 of the file at `path`, hex.
 * @param {string} path
 * @returns {Promise<string>}
 */
export async function sha256File(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(/** @type {Buffer} */ (chunk));
  return hash.digest('hex');
}

/**
 * @typedef {{
 *   version: string,
 *   digest: string,
 *   asset: string,
 *   binary: string,
 *   binarySha256: string,
 *   installedAt: string,
 *   dir: string,
 * }} Installed `binary` is the executable's absolute path
 */

/**
 * The install recorded in `dir`, or null when there is none to use.
 * @param {string} dir
 * @returns {Promise<Installed|null>}
 */
async function readInstall(dir) {
  try {
    const record = JSON.parse(await readFile(join(dir, 'install.json'), 'utf8'));
    if (!record || typeof record !== 'object') return null;
    const version = parseVersion(record.version);
    const binary = typeof record.binaryName === 'string' && (record.binaryName === 'oxinfer' || record.binaryName === 'oxinfer.exe')
      ? join(dir, record.binaryName) : null;
    if (!version || !binary || !existsSync(binary)) return null;
    if (typeof record.binarySha256 !== 'string' || !/^[0-9a-f]{64}$/.test(record.binarySha256)) return null;
    return {
      version,
      digest: String(record.digest || ''),
      asset: String(record.asset || ''),
      binary,
      binarySha256: record.binarySha256,
      installedAt: String(record.installedAt || ''),
      dir,
    };
  } catch {
    return null;
  }
}

/**
 * The installs under `root`, newest first.
 * @param {string} root
 * @returns {Promise<Installed[]>}
 */
export async function listInstalled(root) {
  /** @type {string[]} */
  let names;
  try { names = await readdir(root); } catch { return []; }
  /** @type {Installed[]} */
  const out = [];
  for (const name of names) {
    if (!VERSION_RE.test(name) || name.startsWith('v')) continue;
    const install = await readInstall(join(root, name));
    if (install && install.version === name) out.push(install);
  }
  return out.sort((a, b) => compareVersions(b.version, a.version));
}

/**
 * Whether the installed binary is still the one that was installed.
 * @param {Installed} install
 */
export async function verifyInstalled(install) {
  try {
    return (await sha256File(install.binary)) === install.binarySha256;
  } catch {
    return false;
  }
}

/**
 * Install `version` ("latest" or e.g. "0.0.36") under `root`, as
 * `<root>/<version>/oxinfer`. An install already there with the same release
 * digest, whose binary still hashes as recorded, is kept as it is.
 * @param {string} version
 * @param {string} root
 * @param {FetchOptions & { log?: (line: string) => void }} [opts]
 * @returns {Promise<Installed & { fresh: boolean }>}
 */
export async function installOxinfer(version, root, opts = {}) {
  const log = opts.log ?? (() => {});
  const asset = await resolveRelease(version, opts);
  const finalDir = join(root, asset.version);
  const existing = await readInstall(finalDir);
  if (existing && existing.digest === asset.digest && await verifyInstalled(existing)) return { ...existing, fresh: false };

  await mkdir(root, { recursive: true, mode: 0o700 });
  const tmp = join(root, `.tmp-${asset.version}-${randomBytes(6).toString('hex')}`);
  await mkdir(tmp, { mode: 0o700 });
  try {
    const archive = join(tmp, asset.kind === 'zip' ? 'archive.zip' : 'archive.tar.gz');
    log(`[TeamClaude] Local AI: downloading ${asset.assetName}`);
    await downloadVerified(asset, archive, opts);
    const binary = join(tmp, asset.binary);
    if (asset.kind === 'zip') await extractZipEntry(archive, asset.binary, binary);
    else await extractTarGzEntry(archive, asset.binary, binary);
    await unlink(archive);
    await chmod(binary, 0o755);
    const binarySha256 = await sha256File(binary);
    const installedAt = new Date().toISOString();
    await writeFile(join(tmp, 'install.json'), `${JSON.stringify({
      version: asset.version,
      digest: asset.digest,
      asset: asset.assetName,
      binaryName: asset.binary,
      binarySha256,
      installedAt,
    }, null, 2)}\n`, { mode: 0o600 });
    await rm(finalDir, { recursive: true, force: true });
    await rename(tmp, finalDir);
    log(`[TeamClaude] Local AI: installed oxinfer ${asset.version} (sha256 ${asset.digest})`);
    return {
      version: asset.version,
      digest: asset.digest,
      asset: asset.assetName,
      binary: join(finalDir, asset.binary),
      binarySha256,
      installedAt,
      dir: finalDir,
      fresh: true,
    };
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Remove every install under `root` but `keep`. Only directories named as a
 * version are touched.
 * @param {string} root
 * @param {string} keep
 */
export async function pruneInstalls(root, keep) {
  for (const install of await listInstalled(root)) {
    if (install.version !== keep) await rm(install.dir, { recursive: true, force: true }).catch(() => {});
  }
}
