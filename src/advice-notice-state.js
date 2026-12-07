// The Stop hook's per-session notice state: one small JSON file per session
// under a private temp directory, so a notice fires once per transition
// rather than on every turn. Files are left for the OS's temp cleanup.

import { lstat, mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SESSION_ID_SHAPE } from './server.js';
import { stopHookOutput, EMPTY_NOTICE_STATE } from './claude-code-surface.js';

/** @typedef {import('./claude-code-surface.js').SessionAdviceReply} SessionAdviceReply */
/** @typedef {import('./claude-code-surface.js').NoticeState} NoticeState */
/** @typedef {import('./claude-code-surface.js').StopHookJson} StopHookJson */

export const NOTICE_DIR = join(tmpdir(), 'teamclaude-advice');

// A lock older than this was left by a hook that died; a live turn takes about a second (surfaceTimeoutMs).
const STALE_LOCK_MS = 10_000;

/**
 * Take the session's lock: true when taken, false when another hook holds it.
 * A stale lock is moved aside and taken once more; a hook that finds the lock
 * it moved is not the stale one it saw puts it back and yields.
 * @param {string} lock
 */
async function takeLock(lock) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await (await open(lock, 'wx', 0o600)).close();
      return true;
    } catch (/** @type {any} */ err) {
      if (err?.code !== 'EEXIST') throw err;
      const seen = await stat(lock).catch(() => null);
      if (seen && Date.now() - seen.mtimeMs < STALE_LOCK_MS) return false;
      if (!seen) continue;
      // rename moves one inode once, so of two hooks clearing the same stale lock only one moves it.
      const aside = `${lock}.${process.pid}.${Math.random().toString(36).slice(2)}.stale`;
      if (!await rename(lock, aside).then(() => true, () => false)) return false;
      const moved = await stat(aside).catch(() => null);
      if (moved && moved.ino !== seen.ino) {
        await rename(aside, lock).catch(() => {});
        return false;
      }
      await unlink(aside).catch(() => {});
    }
  }
  return false;
}

/** @param {unknown} raw @returns {NoticeState|null} */
function parseState(raw) {
  const s = /** @type {any} */ (raw);
  if (!s || typeof s !== 'object') return null;
  return {
    outOfBand: s.outOfBand === true,
    pinnedAnnounced: typeof s.pinnedAnnounced === 'string' ? s.pinnedAnnounced : null,
  };
}

/**
 * One Stop-hook turn for one session: read its state, decide, write the new
 * state, and return what to print (null: nothing). With the feature off, or an
 * id that is not a plain session id, nothing is read or written.
 * @param {string} dir
 * @param {string} sessionId
 * @param {SessionAdviceReply|null} advice
 * @returns {Promise<StopHookJson|null>}
 */
export async function stopHookTurn(dir, sessionId, advice) {
  if (!advice?.advice?.enabled || !SESSION_ID_SHAPE.test(sessionId)) return null;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // A directory someone else made (a shared /tmp) could hold planted symlinks.
  const st = await lstat(dir);
  // Owner and mode are POSIX facts: Windows has no uid and reports a mode with
  // group and other bits set for every directory, and its temp directory is
  // the user's own.
  if (!st.isDirectory() || (process.getuid && ((st.mode & 0o077) !== 0 || st.uid !== process.getuid()))) return null;
  // The suffix keeps an id such as `..` a plain file name inside `dir`.
  const file = join(dir, `${sessionId}.json`);
  // Two copies of the hook (one from the user's settings, one from the plugin)
  // run at once: the one holding the lock answers the turn, the other prints nothing.
  const lock = join(dir, `${sessionId}.lock`);
  if (!await takeLock(lock)) return null;
  try {
    /** @type {NoticeState|null} */
    let state = null;
    try {
      state = parseState(JSON.parse(await readFile(file, 'utf8')));
    } catch {
      state = null;
    }
    const { output, nextState } = stopHookOutput(advice, state);
    // Nothing on record and nothing to record: no file, so a session that is
    // never advised leaves none behind.
    if (JSON.stringify(nextState) !== JSON.stringify(state ?? EMPTY_NOTICE_STATE)) {
      await writeFile(file, JSON.stringify(nextState), { mode: 0o600 });
    }
    return output;
  } finally {
    await unlink(lock).catch(() => {});
  }
}
