import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArchiveError, extractTarGzEntry, extractZipEntry, safeEntrySegments } from '../src/archive-extract.js';
import { makeTarGz, makeZip } from '../test-helpers/archive-fixtures.js';

// The installer pulls one file, the oxinfer executable, out of a release
// archive. Only that entry is ever written, to the path the caller names; an
// archive with an entry that could land outside its directory, or a link
// under the executable's name, is refused whole.

async function scratch() {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-archive-'));
  const out = await mkdtemp(join(tmpdir(), 'teamclaude-archive-out-'));
  return { dir, out };
}

async function tarCase(entries) {
  const { dir, out } = await scratch();
  const archive = join(dir, 'a.tar.gz');
  await writeFile(archive, makeTarGz(entries));
  return { archive, out, dest: join(out, 'oxinfer') };
}

async function zipCase(entries) {
  const { dir, out } = await scratch();
  const archive = join(dir, 'a.zip');
  await writeFile(archive, makeZip(entries));
  return { archive, out, dest: join(out, 'oxinfer.exe') };
}

const BIN = Buffer.from('\x7fELF fake executable '.repeat(100));

test('tar.gz: the executable inside a top-level directory is extracted, and nothing else', async () => {
  const { archive, out, dest } = await tarCase([
    { name: 'oxinfer-v0.0.36-linux-x86_64-static/', type: '5' },
    { name: 'oxinfer-v0.0.36-linux-x86_64-static/README.md', data: '# readme' },
    { name: 'oxinfer-v0.0.36-linux-x86_64-static/oxinfer', data: BIN },
    { name: 'oxinfer-v0.0.36-linux-x86_64-static/LICENSE', data: 'MIT' },
  ]);
  const size = await extractTarGzEntry(archive, 'oxinfer', dest);
  assert.equal(size, BIN.length);
  assert.deepEqual(await readFile(dest), BIN);
  assert.deepEqual(await readdir(out), ['oxinfer'], 'only the executable is written');
});

test('tar.gz: the executable at the top level, after a GNU long name, is found', async () => {
  const { archive, dest } = await tarCase([
    { name: `${'d'.repeat(120)}/notes.txt`, data: 'x' },
    { name: './oxinfer', data: BIN },
  ]);
  await extractTarGzEntry(archive, 'oxinfer', dest);
  assert.deepEqual(await readFile(dest), BIN);
});

test('tar.gz: an entry that climbs out with .. refuses the whole archive', async () => {
  const { archive, out, dest } = await tarCase([
    { name: 'oxinfer', data: BIN },
    { name: '../evil', data: 'pwned' },
  ]);
  await assert.rejects(extractTarGzEntry(archive, 'oxinfer', dest), (err) => err instanceof ArchiveError && /climbs out/.test(err.message));
  // The executable came first and was being written: it is removed with the refusal.
  assert.deepEqual(await readdir(out), []);
});

test('tar.gz: an absolute entry name refuses the archive', async () => {
  const { archive, dest } = await tarCase([{ name: '/etc/oxinfer', data: BIN }]);
  await assert.rejects(extractTarGzEntry(archive, 'oxinfer', dest), /absolute path/);
});

test('tar.gz: a symlink under the executable\'s name is refused', async () => {
  const { archive, out, dest } = await tarCase([{ name: 'oxinfer', type: '2', linkname: '/bin/sh' }]);
  await assert.rejects(extractTarGzEntry(archive, 'oxinfer', dest), /is a symlink/);
  assert.deepEqual(await readdir(out), []);
});

test('tar.gz: a hardlink under the executable\'s name is refused', async () => {
  const { archive, dest } = await tarCase([{ name: 'README.md', data: 'x' }, { name: 'oxinfer', type: '1', linkname: 'README.md' }]);
  await assert.rejects(extractTarGzEntry(archive, 'oxinfer', dest), /is a hardlink/);
});

test('tar.gz: an archive without the executable is refused', async () => {
  const { archive, out, dest } = await tarCase([{ name: 'README.md', data: 'x' }]);
  await assert.rejects(extractTarGzEntry(archive, 'oxinfer', dest), /holds no "oxinfer"/);
  assert.deepEqual(await readdir(out), []);
});

test('tar.gz: the executable deeper than one directory is not taken', async () => {
  const { archive, dest } = await tarCase([{ name: 'a/b/oxinfer', data: BIN }]);
  await assert.rejects(extractTarGzEntry(archive, 'oxinfer', dest), /holds no "oxinfer"/);
});

test('tar.gz: a garbage file is not read as a tar', async () => {
  const { dir, out } = await scratch();
  const archive = join(dir, 'a.tar.gz');
  const { gzipSync } = await import('node:zlib');
  await writeFile(archive, gzipSync(Buffer.alloc(2048, 0x41)));
  await assert.rejects(extractTarGzEntry(archive, 'oxinfer', join(out, 'oxinfer')), /checksum/);
});

test('zip: a deflated executable is extracted, and nothing else', async () => {
  const { archive, out, dest } = await zipCase([
    { name: 'oxinfer-v0.0.36-windows-x86_64/', stored: true },
    { name: 'oxinfer-v0.0.36-windows-x86_64/README.md', data: '# readme' },
    { name: 'oxinfer-v0.0.36-windows-x86_64/oxinfer.exe', data: BIN },
  ]);
  assert.equal(await extractZipEntry(archive, 'oxinfer.exe', dest), BIN.length);
  assert.deepEqual(await readFile(dest), BIN);
  assert.deepEqual(await readdir(out), ['oxinfer.exe']);
});

test('zip: a stored executable is extracted', async () => {
  const { archive, dest } = await zipCase([{ name: 'oxinfer.exe', data: BIN, stored: true }]);
  await extractZipEntry(archive, 'oxinfer.exe', dest);
  assert.deepEqual(await readFile(dest), BIN);
});

test('zip: an entry that climbs out with .. refuses the whole archive', async () => {
  const { archive, out, dest } = await zipCase([{ name: 'oxinfer.exe', data: BIN }, { name: '../../evil.dll', data: 'x' }]);
  await assert.rejects(extractZipEntry(archive, 'oxinfer.exe', dest), /climbs out/);
  assert.deepEqual(await readdir(out), []);
});

test('zip: a symlink under the executable\'s name is refused', async () => {
  const { archive, dest } = await zipCase([{ name: 'oxinfer.exe', data: 'C:/Windows/System32/cmd.exe', symlink: true }]);
  await assert.rejects(extractZipEntry(archive, 'oxinfer.exe', dest), /is a symlink/);
});

test('zip: an archive without the executable is refused', async () => {
  const { archive, dest } = await zipCase([{ name: 'README.md', data: 'x' }]);
  await assert.rejects(extractZipEntry(archive, 'oxinfer.exe', dest), /holds no "oxinfer.exe"/);
});

test('zip: a CRC-32 mismatch is refused', async () => {
  const { archive, dest } = await zipCase([{ name: 'oxinfer.exe', data: BIN, badCrc: true }]);
  await assert.rejects(extractZipEntry(archive, 'oxinfer.exe', dest), /CRC-32/);
});

test('entry names: what is refused and what is kept', () => {
  assert.deepEqual(safeEntrySegments('./a/b'), ['a', 'b']);
  assert.deepEqual(safeEntrySegments('dir/'), ['dir']);
  for (const bad of ['../x', 'a/../../x', '/abs', 'C:/x', 'a\\b', 'a//b', 'a\0b']) {
    assert.throws(() => safeEntrySegments(bad), ArchiveError, bad);
  }
});
