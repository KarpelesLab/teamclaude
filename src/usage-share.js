// Claude usage readings shared between linked instances (peers.js).
//
// Anthropic's usage endpoint allows about one read per access token every two
// minutes, and every machine holding that token shares the allowance (#97's premise test).
// Linked instances usually hold the same accounts with the same tokens, so
// when each probes on its own clock, the first one to read takes the slot and
// the others get 429 for as long as it keeps reading. Each proxy therefore
// publishes the last reading it holds for each Claude account at
// GET /teamclaude/usage-readings, and its prober asks the linked machines for
// theirs before reading upstream (prober.js). A reading under
// SHARED_READING_FRESH_MS old is used instead of a read of its own.
//
// A reading carries the time it was first read upstream, and keeps it when a
// machine passes on a copy, so a copy never looks newer than its source and
// two machines cannot hand one reading back and forth as new. No machine is
// chosen to read: whichever finds no fresh copy reads for itself, so when the
// one doing the reads goes offline, the next to look takes over.
//
// Only the normalized usage object is shared, never the raw payload: the raw
// payload holds the handles that spend a banked reset (oauth.js
// normalizeUsagePayload), and no token or credential is ever part of it.

import { peerRequest } from './peers.js';

// How old a shared reading may be and still stand in for a read of our own.
// The endpoint's allowance is about one read per two minutes, and a peer on a
// 120-second probe holds readings up to that old plus its cycle's length.
export const SHARED_READING_FRESH_MS = 3 * 60_000;
export const PEER_READINGS_TTL_MS = 15_000;
const PEER_TIMEOUT_MS = 3_000;
const MAX_CLOCK_SKEW_MS = 60_000;

// The keys oauth.js normalizeUsagePayload returns. Anything else in a peer's
// usage object is dropped before it reaches applyUsageData.
const USAGE_KEYS = ['fiveHour', 'sevenDay', 'sevenDaySonnet', 'sevenDayFable', 'scopedWeekly', 'spend', 'scopedWeeklyListed', 'sessionListed', 'resetCredits'];

/**
 * @typedef {{ accountUuid: string, orgUuid: string, readAt: number, usage: Record<string, any> }} SharedReading
 * @typedef {SharedReading & { peer: string }} PeerReading
 */

/**
 * Whether a shared reading is of this account: the same Anthropic account in
 * the same organization, both named by uuid. Stricter than identity.js
 * sameIdentity, which treats an unknown organization as a match, and than an
 * org name, which two organizations can share: a reading applied to the wrong
 * seat shows one seat's usage on another.
 * @param {{ accountUuid?: string|null, orgUuid?: string|null }} account
 * @param {{ accountUuid: string, orgUuid: string }} reading
 */
export function readingMatches(account, reading) {
  return !!account.accountUuid && !!account.orgUuid
    && account.accountUuid === reading.accountUuid && account.orgUuid === reading.orgUuid;
}

/**
 * Whether this is a usage bucket: null, or an object whose utilization is a
 * finite number or null. A null one is a partial reading, such as a window
 * named with its reset but no figure, which applyUsageData handles.
 * @param {unknown} b
 */
const isBucket = (b) => b == null || (typeof b === 'object' && !Array.isArray(b)
  && (/** @type {any} */ (b).utilization === null || Number.isFinite(/** @type {any} */ (b).utilization)));

/** @param {any} b */
const hasFigure = (b) => b != null && Number.isFinite(b.utilization);

/**
 * The usage object with only the keys a usage read produces, or null when it
 * holds no session or weekly reading. An empty object would otherwise pass as
 * a fresh reading and stop every machine from reading for itself.
 * @param {unknown} usage
 * @returns {Record<string, any>|null}
 */
function parseUsage(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const u = /** @type {Record<string, any>} */ (usage);
  if (!isBucket(u.fiveHour) || !isBucket(u.sevenDay)) return null;
  if (!hasFigure(u.fiveHour) && !hasFigure(u.sevenDay)) return null;
  /** @type {Record<string, any>} */
  const out = {};
  for (const key of USAGE_KEYS) if (key in u) out[key] = u[key];
  return out;
}

/**
 * The readings in a peer's /teamclaude/usage-readings reply that are well
 * formed. Anything else is dropped one entry at a time, so one bad row never
 * costs the rest.
 * @param {unknown} body  the parsed reply
 * @param {number} now
 * @returns {SharedReading[]}
 */
export function parseSharedReadings(body, now) {
  const rows = /** @type {any} */ (body)?.readings;
  if (!Array.isArray(rows)) return [];
  /** @type {SharedReading[]} */
  const out = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const { accountUuid, orgUuid, readAt } = row;
    if (typeof accountUuid !== 'string' || !accountUuid || typeof orgUuid !== 'string' || !orgUuid) continue;
    if (!Number.isFinite(readAt) || readAt > now + MAX_CLOCK_SKEW_MS) continue;
    const usage = parseUsage(row.usage);
    if (!usage) continue;
    // readAt is kept as the source wrote it, even a little ahead of our clock:
    // rewriting it would make the next copy of the same sample look newer.
    out.push({ accountUuid, orgUuid, readAt, usage });
  }
  return out;
}

/**
 * Ask every linked machine for its readings, in parallel. A peer that is
 * down, slow, refuses the key or runs a version without the route adds
 * nothing; the rest still count. Each ask is cut off at timeoutMs of wall
 * time: peerRequest's own timeout only fires on a silent socket, and a peer
 * trickling bytes would otherwise hold up every probe cycle.
 * @param {import('./peers.js').Peer[]} peers
 * @param {{ request?: typeof peerRequest, timeoutMs?: number, now?: () => number }} [opts]
 * @returns {Promise<PeerReading[]>}
 */
export async function readPeerUsage(peers, { request = peerRequest, timeoutMs = PEER_TIMEOUT_MS, now = Date.now } = {}) {
  const replies = await Promise.all(peers.map(async (peer) => {
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), timeoutMs); });
    try {
      const { status, body } = await Promise.race([request(peer, 'usage-readings', { timeoutMs }), late]);
      if (status !== 200) return [];
      return parseSharedReadings(JSON.parse(body.toString('utf8')), now()).map(r => ({ ...r, peer: peer.name }));
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }));
  return replies.flat();
}

/**
 * The freshest reading of this account among the peers' that is newer than
 * `since` and younger than SHARED_READING_FRESH_MS, or null.
 * @param {PeerReading[]} readings
 * @param {any} account
 * @param {{ since: number, now: number }} opts
 * @returns {PeerReading|null}
 */
export function freshestReading(readings, account, { since, now }) {
  /** @type {PeerReading|null} */
  let best = null;
  for (const r of readings) {
    if (r.readAt <= since || now - r.readAt >= SHARED_READING_FRESH_MS) continue;
    if (!readingMatches(account, r)) continue;
    if (!best || r.readAt > best.readAt) best = r;
  }
  return best;
}
