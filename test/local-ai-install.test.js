import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installOxinfer, isAllowedDownloadUrl, platformAsset, resolveRelease } from '../src/oxinfer-install.js';
import { makeTarGz } from '../test-helpers/archive-fixtures.js';

// The installer finds a release through the GitHub API, downloads the
// platform's archive, and installs its executable only when the archive's
// SHA-256 matches the digest GitHub recorded for the asset. A local HTTP
// server stands in for both api.github.com and the asset download, and the
// URL policy is widened to it, so nothing here touches the network.

const BIN = Buffer.from('#!/bin/sh\necho fake oxinfer\n');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/**
 * A fake GitHub. `releases` are release objects without assets; `assets` maps
 * a version to the archive bytes served for it and the digest the API states.
 */
async function fakeGitHub({ releases, assets }) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    const base = `http://127.0.0.1:${server.address().port}`;
    const withAssets = (release) => {
      const version = release.tag_name.replace(/^v/, '');
      const asset = assets[version];
      const name = platformAsset(version, 'linux', 'x64').name;
      return {
        ...release,
        assets: asset ? [{
          name,
          state: 'uploaded',
          size: asset.bytes.length,
          ...(asset.digest === undefined ? {} : { digest: asset.digest }),
          browser_download_url: `${base}/KarpelesLab/oxinfer/releases/download/${release.tag_name}/${name}`,
        }] : [],
      };
    };
    if (req.url === '/repos/KarpelesLab/oxinfer/releases?per_page=20') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(releases.map(withAssets)));
      return;
    }
    const tag = /^\/repos\/KarpelesLab\/oxinfer\/releases\/tags\/(v[\d.]+)$/.exec(req.url);
    if (tag) {
      const release = releases.find((r) => r.tag_name === tag[1]);
      res.writeHead(release ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(release ? withAssets(release) : { message: 'Not Found' }));
      return;
    }
    // The download URL redirects, as GitHub's does, to where the bytes are.
    const dl = /^\/KarpelesLab\/oxinfer\/releases\/download\/v([\d.]+)\/(.+)$/.exec(req.url);
    if (dl) {
      res.writeHead(302, { location: `/assets/${dl[1]}` });
      res.end();
      return;
    }
    const blob = /^\/assets\/([\d.]+)$/.exec(req.url);
    if (blob && assets[blob[1]]) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(assets[blob[1]].bytes);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const opts = {
    apiBase: `${base}/repos/KarpelesLab/oxinfer`,
    fetchImpl: (url, init) => fetch(url, init),
    isAllowedUrl: (url) => url.startsWith(`${base}/`),
    platform: 'linux',
    arch: 'x64',
  };
  return { server, hits, opts, close: () => new Promise((resolve) => server.close(resolve)) };
}

function archiveFor() {
  return makeTarGz([
    { name: 'oxinfer-v1.2.3-linux-x86_64-static/', type: '5' },
    { name: 'oxinfer-v1.2.3-linux-x86_64-static/oxinfer', data: BIN },
    { name: 'oxinfer-v1.2.3-linux-x86_64-static/README.md', data: '# oxinfer' },
  ]);
}

const release = (tag, extra = {}) => ({ tag_name: tag, draft: false, prerelease: false, ...extra });

test('an archive whose SHA-256 matches the release digest is installed, executable only', async (t) => {
  const bytes = archiveFor();
  const gh = await fakeGitHub({ releases: [release('v1.2.3')], assets: { '1.2.3': { bytes, digest: `sha256:${sha256(bytes)}` } } });
  t.after(gh.close);
  const root = await mkdtemp(join(tmpdir(), 'teamclaude-install-'));
  const installed = await installOxinfer('1.2.3', root, gh.opts);
  assert.equal(installed.version, '1.2.3');
  assert.equal(installed.digest, sha256(bytes));
  assert.equal(installed.fresh, true);
  assert.equal(installed.binary, join(root, '1.2.3', 'oxinfer'));
  assert.deepEqual(await readFile(installed.binary), BIN);
  assert.equal((await stat(installed.binary)).mode & 0o777, 0o755);
  // Only the executable and the record of what was installed; no README, no archive.
  assert.deepEqual((await readdir(join(root, '1.2.3'))).sort(), ['install.json', 'oxinfer']);
  assert.deepEqual(await readdir(root), ['1.2.3'], 'no temporary directory is left behind');
  const record = JSON.parse(await readFile(join(root, '1.2.3', 'install.json'), 'utf8'));
  assert.equal(record.digest, sha256(bytes));
  assert.equal(record.binarySha256, sha256(BIN));

  // Installing again finds it in place: nothing is downloaded.
  const downloads = gh.hits.filter((u) => u.startsWith('/assets/')).length;
  const again = await installOxinfer('1.2.3', root, gh.opts);
  assert.equal(again.fresh, false);
  assert.equal(gh.hits.filter((u) => u.startsWith('/assets/')).length, downloads);
});

test('a digest mismatch is refused and nothing is installed', async (t) => {
  const bytes = archiveFor();
  const gh = await fakeGitHub({ releases: [release('v1.2.3')], assets: { '1.2.3': { bytes, digest: `sha256:${'0'.repeat(64)}` } } });
  t.after(gh.close);
  const root = await mkdtemp(join(tmpdir(), 'teamclaude-install-'));
  await assert.rejects(installOxinfer('1.2.3', root, gh.opts), /does not match/);
  assert.deepEqual(await readdir(root), [], 'neither the version nor a temporary directory remains');
});

test('an asset without a digest is refused before anything is downloaded', async (t) => {
  const bytes = archiveFor();
  const gh = await fakeGitHub({ releases: [release('v1.2.3')], assets: { '1.2.3': { bytes, digest: undefined } } });
  t.after(gh.close);
  const root = await mkdtemp(join(tmpdir(), 'teamclaude-install-'));
  await assert.rejects(installOxinfer('1.2.3', root, gh.opts), /no sha256 digest/);
  assert.equal(gh.hits.some((u) => u.includes('/download/') || u.startsWith('/assets/')), false);
});

test('"latest" is the newest published release that has this platform\'s build', async (t) => {
  const bytes = archiveFor();
  const gh = await fakeGitHub({
    releases: [
      release('v1.4.0', { draft: true }),
      release('v1.3.0'), // created minutes ago: no binaries attached yet
      release('v1.2.3'),
      release('v1.2.0'),
    ],
    assets: { '1.2.3': { bytes, digest: `sha256:${sha256(bytes)}` }, '1.2.0': { bytes, digest: `sha256:${sha256(bytes)}` } },
  });
  t.after(gh.close);
  const asset = await resolveRelease('latest', gh.opts);
  assert.equal(asset.version, '1.2.3');
});

test('a redirect off the allowed hosts is refused', async (t) => {
  const bytes = archiveFor();
  const gh = await fakeGitHub({ releases: [release('v1.2.3')], assets: { '1.2.3': { bytes, digest: `sha256:${sha256(bytes)}` } } });
  t.after(gh.close);
  const root = await mkdtemp(join(tmpdir(), 'teamclaude-install-'));
  // The policy admits the API and the release path, and not where it redirects.
  const opts = { ...gh.opts, isAllowedUrl: (url) => gh.opts.isAllowedUrl(url) && !url.includes('/assets/') };
  await assert.rejects(installOxinfer('1.2.3', root, opts), /refusing to fetch/);
  assert.deepEqual(await readdir(root), []);
});

test('the default URL policy: https on GitHub hosts only', () => {
  assert.equal(isAllowedDownloadUrl('https://api.github.com/repos/KarpelesLab/oxinfer/releases'), true);
  assert.equal(isAllowedDownloadUrl('https://github.com/KarpelesLab/oxinfer/releases/download/v0.0.36/x.tar.gz'), true);
  assert.equal(isAllowedDownloadUrl('https://release-assets.githubusercontent.com/github-production-release-asset/1'), true);
  assert.equal(isAllowedDownloadUrl('https://objects.githubusercontent.com/x'), true);
  assert.equal(isAllowedDownloadUrl('http://github.com/KarpelesLab/oxinfer'), false, 'plain http');
  assert.equal(isAllowedDownloadUrl('https://evil.example/KarpelesLab/oxinfer'), false);
  assert.equal(isAllowedDownloadUrl('https://github.com.evil.example/x'), false);
  assert.equal(isAllowedDownloadUrl('https://user:pw@github.com/x'), false);
  assert.equal(isAllowedDownloadUrl('https://github.com:8443/x'), false);
  assert.equal(isAllowedDownloadUrl('not a url'), false);
});

test('platform assets are the names oxinfer publishes', () => {
  assert.deepEqual(platformAsset('0.0.36', 'linux', 'x64'), { name: 'oxinfer-v0.0.36-linux-x86_64-static.tar.gz', kind: 'tar.gz', binary: 'oxinfer' });
  assert.equal(platformAsset('0.0.36', 'linux', 'arm64').name, 'oxinfer-v0.0.36-linux-aarch64-static.tar.gz');
  assert.equal(platformAsset('0.0.36', 'darwin', 'arm64').name, 'oxinfer-v0.0.36-macos-universal.tar.gz');
  assert.deepEqual(platformAsset('0.0.36', 'win32', 'x64'), { name: 'oxinfer-v0.0.36-windows-x86_64.zip', kind: 'zip', binary: 'oxinfer.exe' });
  assert.equal(platformAsset('0.0.36', 'win32', 'arm64').name, 'oxinfer-v0.0.36-windows-aarch64.zip');
  assert.equal(platformAsset('0.0.36', 'freebsd', 'x64'), null);
});
