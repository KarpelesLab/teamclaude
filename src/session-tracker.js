// Tracks live CONVERSATIONS so teamclaude can (a) report what the fleet is
// carrying and (b) optionally keep each conversation pinned to one account
// while spreading NEW ones across accounts (the opt-in fix for concurrency
// funnelling — issue #109).
//
// The key is a pin key, not a bare session id: a client's
// `x-claude-code-session-id` narrowed to the conversation within it (see
// conversation.js for how, and why). One Claude Code session emits one session
// id for its own turns AND for every subagent it launches, so keying on that
// header alone held a whole fan-out on one account — N concurrent requests
// queueing behind one account's ceiling, for a prompt cache none of them
// shared. A conversation is the thing that owns a cache, so it is the thing
// that is pinned, counted as load, and spread.
//
// Each record carries the session id it belongs to, unnarrowed, so the readout
// can still group and name what an operator recognises. Counts here are
// therefore conversations: a session that fans out nine ways is nine of them,
// which is also what its load on the fleet actually is.
//
// A session pins PER WEEKLY QUOTA BUCKET, not once overall. Quota and
// eligibility are already decided per bucket — an account whose Fable weekly is
// spent still serves Opus perfectly well — so a single pin per session lets a
// decision taken for one family relocate the whole session:
// a Fable request diverted off the pinned account re-pins the session there,
// and the next Opus request follows it onto an account that was never evaluated
// for Opus and whose Opus cache is cold. Keying each pin by the weekly bucket
// that governs the request keeps the families' affinities independent.
//
// Two windows:
//   - KNOWN: a session is remembered until it goes idle for this long, then
//     forgotten. 1h matches the maximum prompt-cache extension window — past
//     that there is no cache left to preserve, so the pin has no value.
//   - ACTIVE: a session counts as "active" (and toward per-account load) if it
//     made a request this recently. Short, so load-balancing reacts to what is
//     actually running now rather than to sessions merely lingering in the hour.
import { remapHeld, newObservation } from './rollover.js';
import { assertNever } from './band-decision.js';

export const SESSION_KNOWN_TTL_MS = 60 * 60 * 1000; // 1h idle → forgotten
export const SESSION_ACTIVE_TTL_MS = 2 * 60 * 1000; // 2min idle → no longer "active"

const SWEEP_INTERVAL_MS = 60 * 1000; // bound growth without an external timer

// A pin key is derived from client-supplied bytes — the session header and the
// conversation's opening — and every distinct value becomes a Map key that lives
// for the known window. A client minting a fresh session id per request, or one
// rewriting its first message every turn, would otherwise grow this map for an
// hour with nothing to stop it, so the tracker bounds itself: at most this many
// conversations (the idle ones go first when the cap is hit — one still in
// flight is never dropped), and no key longer than this.
//
// The cap counts conversations, so one client fanning out holds as many entries
// as it has agents in flight rather than one. That is the quantity worth
// bounding: the entries exist to hold a pin and a prompt cache each, and a
// client with ten thousand live conversations has bigger problems than this map.
export const MAX_SESSIONS = 10_000;
// The window `recentRequestsFor` counts over: long enough that a lane's turn
// cadence (one request every few seconds while it works, none while it thinks)
// averages out, short enough that a session that went quiet stops weighing on
// its account's placement score within the time a new session would notice.
export const LOAD_WINDOW_MS = 10 * 60 * 1000;
// Bound on the routed-request ring, independent of MAX_SESSIONS: a fleet of
// 40 lanes at one request every 10 s is 2,400 entries per window.
export const MAX_ROUTED = 50_000;
export const MAX_SESSION_ID_LENGTH = 128;
// The session id, the separator and the digest conversation.js appends. Bounded
// rather than derived from that module so the tracker's own guard does not
// depend on the caller it is guarding against.
export const MAX_KEY_LENGTH = MAX_SESSION_ID_LENGTH + 1 + 22;

// A message-thread continue names the message it follows and nothing else, so a
// conversation keeps the ids of its threaded messages that a continue may still
// name: the newest message of each thread running in it. That is one id for an
// ordinary conversation and one per agent for a fan-out of forks, which share
// their parent's conversation. The cap is for a client that keeps starting
// threads it never continues; the oldest id goes first. An id is an upstream
// message id, a few dozen characters, so one longer than the bound is no id.
export const MAX_THREAD_MESSAGES = 32;
const MAX_MESSAGE_ID_LENGTH = 128;

/** @param {unknown} id @returns {id is string} */
const isMessageId = (id) => typeof id === 'string' && id.length > 0 && id.length <= MAX_MESSAGE_ID_LENGTH;

// The Map key for a client-supplied pin key. Bounded here so every entry point
// keys the same way and a long key cannot hold more memory than a short one.
function keyOf(key) {
  if (typeof key !== 'string' || key.length <= MAX_KEY_LENGTH) return key;
  return key.slice(0, MAX_KEY_LENGTH);
}

// Per-session token totals, kept per weekly bucket rather than once per session.
// Fable meters into its own weekly bucket, so how much capacity a point there
// costs is a per-family quantity by construction; totals summed across families
// cannot be taken apart again afterwards, and the distinction is gone before
// anything can use it.
//
// The names map one-to-one onto the fields upstream reports in its `usage`
// object, so a reader can line them up with the wire:
// `cache_read_input_tokens`, `cache_creation_input_tokens`, `input_tokens`,
// `output_tokens`.
//
// `context` is the odd one out and is not a sum. It is the size of the last
// context upstream reported reading, which is what one request on this session
// costs to serve; summing it would answer a question nobody asks. The sums,
// read against `firstSeen` and `lastSeen`, give the session's burn rate.
//
// `reports` counts the usage objects that contributed, so a reader can tell "no
// tokens because the session is idle" from "no tokens because nothing was ever
// observed": two states that otherwise look identical at zero.
function emptyTokens() {
  return { cacheRead: 0, cacheCreation: 0, input: 0, output: 0, context: 0, reports: 0 };
}

// The counters in an aggregate sum over KNOWN sessions; the cached footprint
// only over ACTIVE ones. Two populations in one object, so the footprint is
// named for its scope. `context / reports` would otherwise read as an average
// and be a ratio of different denominators.
const COUNTERS = ['cacheRead', 'cacheCreation', 'input', 'output', 'reports'];
function emptyAggregate() {
  return { cacheRead: 0, cacheCreation: 0, input: 0, output: 0, reports: 0, activeContext: 0 };
}

// Upstream omits a field it has nothing to say about, and has been seen to send
// null. Anything that is not a finite number contributes zero, so one malformed
// report cannot turn a running total into NaN and keep it there.
function num(v) {
  return Number.isFinite(v) ? v : 0;
}

function setAndReturn(map, key, value) {
  map.set(key, value);
  return value;
}

/**
 * A rollover reading held for an account traffic left after it rolled. A
 * preemption holds the roll it pushed traffic off; a hand-back holds the roll
 * the account it leaves gained. One hold per escaped account, chained newest
 * first, so a second escape taken before the first is settled holds both
 * readings.
 *
 * A hold of either kind ends when its fleet confirms a serve on the account
 * it is held for (`_releaseHeld`), or when traffic returns to that
 * account and the reading is handed back (`_restOn`, `_firstSightOn`). A
 * preemption's hold also ends when a serve is confirmed under its gen
 * (`_releaseHeld`, subject to its fleet rule). That last release is the only
 * one the kind decides.
 *
 * @typedef {PreemptionHold | HandBackHold} Hold
 */
/**
 * @typedef {Object} PreemptionHold
 * @property {'preemption'} kind
 * @property {number} idx the account the held reading was taken on
 * @property {Map<string, number>} windows window name to that window's reset, in epoch ms
 * @property {string|null} provider the fleet whose reading this preserves, null while no walk has moved it
 * @property {number} gen the observation's gen at the move that escaped this roll
 * @property {Hold|null} prev the escape still outstanding behind this one, null at the tail
 */
/**
 * No gen: the move that leaves this roll is a move back, so a serve confirmed
 * under a move's gen is no evidence about it.
 *
 * @typedef {Object} HandBackHold
 * @property {'hand-back'} kind
 * @property {number} idx the account the held reading was taken on
 * @property {Map<string, number>} windows window name to that window's reset, in epoch ms
 * @property {string|null} provider the fleet whose reading this preserves, null when no fleet was known at the hand-back
 * @property {Hold|null} prev the escape still outstanding behind this one, null at the tail
 */
/**
 * What one sticky choice was last found resting on, and what that account's
 * windows read then. Shared by the current account and by every session pin,
 * so both stores answer a roll the same way.
 *
 * @typedef {Object} Observation
 * @property {number|null} idx the account the reading was taken on, null before one is named
 * @property {Map<string, number>} windows window name to that window's reset, in epoch ms
 * @property {Hold|null} unescaped the roll this choice was pushed off and has not escaped
 * @property {number} gen the stamp a confirmation is scoped by
 * @property {string|null} provider the fleet whose reading this is
 * @property {Map<string, number>|null} handedBack the account's windows as they stood when a hold handed this reading back, so the roll it was handed back for is not held again; null once the reading moves
 */
/** @typedef {{id: string, provider: string}} AffinityAccount */
/** @typedef {{windows: Record<string, number>, handedBack?: Record<string, number>, provider?: string}} AffinityReading */
/** @typedef {{bucket: string, account: AffinityAccount, at: number, reading?: AffinityReading}} AffinityPin */
/** @typedef {{key: string, sessionId: string|null, conversation: string|null, lastSeen: number, pins: AffinityPin[], threads: string[]}} AffinitySession */
/** @typedef {{account: AffinityAccount, minute: number, count: number}} AffinityRequests */
/** @param {unknown} value @param {number} limit @returns {value is string} */
const boundedString = (value, limit) => typeof value === 'string' && value.length > 0 && value.length <= limit;
/** @param {unknown} value @returns {value is number} */
const affinityTime = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
// Bounds on what one saved conversation may bring back. A bucket key is the
// name of a quota field, and a conversation holds one pin per weekly bucket it
// has spent, so both limits sit far above anything the tracker writes. They are
// for a damaged file, which must not restore more than a live record can hold.
const MAX_BUCKET_LENGTH = 128;
export const MAX_AFFINITY_PINS = 64;
const MAX_READING_WINDOWS = 64; // an account presents one window per weekly bucket and learned scoped family, far below this

const MINUTE_MS = 60 * 1000;

// All or nothing: a reading missing one window would first-sight that window
// on the next request and lose any roll of it since the reading was taken.
/** @param {unknown} raw @returns {Map<string, number>|null} */
function windowsIn(raw) {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const entries = Object.entries(raw);
  if (entries.length > MAX_READING_WINDOWS) return null;
  for (const [name, reset] of entries) {
    if (!boundedString(name, MAX_BUCKET_LENGTH) || !affinityTime(reset)) return null;
  }
  return new Map(entries);
}
// Written unchecked: readingIn validates on the way back in, and a reading it
// refuses restores its pin without one.
/** @param {Observation} ref @returns {AffinityReading} */
function readingOut(ref) {
  return {
    windows: Object.fromEntries(ref.windows),
    ...(ref.handedBack ? { handedBack: Object.fromEntries(ref.handedBack) } : {}),
    ...(ref.provider != null ? { provider: ref.provider } : {}),
  };
}
// Absent fields are null, not undefined, so spreading this over
// newObservation() keeps the shape it gives.
/** @param {any} raw @returns {{windows: Map<string, number>, handedBack: Map<string, number>|null, provider: string|null}|null} */
function readingIn(raw) {
  if (raw == null || typeof raw !== 'object') return null;
  const windows = windowsIn(raw.windows);
  const handedBack = raw.handedBack == null ? null : windowsIn(raw.handedBack);
  if (!windows || (raw.handedBack != null && !handedBack)) return null;
  if (raw.provider != null && !boundedString(raw.provider, MAX_BUCKET_LENGTH)) return null;
  return { windows, handedBack, provider: raw.provider ?? null };
}
/** @param {any} row @returns {row is AffinitySession} */
function affinityRow(row) {
  return row != null && boundedString(row.key, MAX_KEY_LENGTH)
    && (row.sessionId === null || boundedString(row.sessionId, MAX_SESSION_ID_LENGTH))
    && (row.conversation === null || boundedString(row.conversation, 22))
    && affinityTime(row.lastSeen)
    && Array.isArray(row.pins) && Array.isArray(row.threads);
}
/** @param {any} ref @returns {ref is AffinityAccount} */
function affinityAccount(ref) {
  return ref != null && typeof ref.id === 'string' && !!ref.id
    && typeof ref.provider === 'string' && !!ref.provider;
}
/**
 * Why a saved request bucket is not restored.
 * @typedef {'not-an-object' | 'account-invalid' | 'minute-not-integer' | 'minute-negative'
 *         | 'count-not-integer' | 'count-not-positive' | 'outside-window'
 *         | 'account-unresolved'} RoutedDropReason
 */
/**
 * @typedef {{kind: 'ok', at: number, idx: number, count: number}
 *         | {kind: 'dropped', reason: RoutedDropReason}} RoutedBucket
 */
/**
 * One saved request bucket, read at `now`. The requests come back stamped at
 * the last millisecond of their minute, so each is counted up to a minute
 * longer than the request it stands for and never leaves the window early:
 * understating an account's load would send it the next placement.
 * @param {unknown} raw
 * @param {(account: AffinityAccount) => number|null} resolveAccount
 * @param {number} now
 * @returns {RoutedBucket}
 */
export function readRoutedBucket(raw, resolveAccount, now) {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return { kind: 'dropped', reason: 'not-an-object' };
  const { account, minute, count } = /** @type {Record<string, unknown>} */ (raw);
  if (!affinityAccount(account)) return { kind: 'dropped', reason: 'account-invalid' };
  if (typeof minute !== 'number' || !Number.isInteger(minute)) return { kind: 'dropped', reason: 'minute-not-integer' };
  if (minute < 0) return { kind: 'dropped', reason: 'minute-negative' };
  if (typeof count !== 'number' || !Number.isInteger(count)) return { kind: 'dropped', reason: 'count-not-integer' };
  if (count <= 0) return { kind: 'dropped', reason: 'count-not-positive' };
  // A minute after now means the clock stepped back since the save: counted
  // from now, as a pin's time is, since dropping it would understate the load.
  const at = Math.min((minute + 1) * MINUTE_MS - 1, now);
  if (at < now - LOAD_WINDOW_MS) return { kind: 'dropped', reason: 'outside-window' };
  const idx = resolveAccount(account);
  if (idx == null || !Number.isInteger(idx) || idx < 0) return { kind: 'dropped', reason: 'account-unresolved' };
  return { kind: 'ok', at, idx, count };
}

export class SessionTracker {
  /**
   * @param {Object} [opts]
   * @param {number} [opts.knownTtlMs]
   * @param {number} [opts.activeTtlMs]
   * @param {() => number} [opts.now]
   */
  constructor({ knownTtlMs, activeTtlMs, now } = {}) {
    // Requests routed per account, oldest first: [timestamp, accountIndex],
    // with a running count per account so a read is O(1) after the prune.
    // Fed by noteRouted() from recordSession(), read by recentRequestsFor().
    /** @type {Array<[number, number]>} */
    this._routed = [];
    /** @type {Map<number, number>} */
    this._routedCounts = new Map();
    // id -> { pins: Map<bucketKey, { idx, at }>,
    //         refs: Map<bucketKey, Observation>,
    //         firstSeen, lastSeen, count, inFlight, tokens: Map<bucketKey, ...>,
    //         model: the model of the last request routed for it, or null }
    this.sessions = new Map();
    this.knownTtlMs = knownTtlMs ?? SESSION_KNOWN_TTL_MS;
    this.activeTtlMs = activeTtlMs ?? SESSION_ACTIVE_TTL_MS;
    this._now = now || (() => Date.now());
    this._lastSweep = 0;
  }

  // Explicit allowlist: routing knowledge only. A pin keeps the rollover reading
  // taken on its own account, so a roll after that reading is still seen on the
  // pin's first request after a restart. The load window goes as request counts
  // per account and minute, so load mode ranks the move that roll triggers on
  // the load the accounts were carrying. Live requests, their labels and spend
  // stay out, and so do held rolls: a hold is settled under the stamp of a move
  // this process made, and no stamp survives the process.
  /** @param {(index: number) => AffinityAccount|null} identifyAccount @param {number} [now] */
  exportAffinity(identifyAccount, now = this._now()) {
    /** @type {AffinitySession[]} */
    const sessions = [];
    for (const [key, s] of this.sessions) {
      if (this._isExpired(s, now)) continue;
      const pins = [];
      for (const [bucket, pin] of s.pins) {
        const account = identifyAccount(pin.idx);
        if (pins.length < MAX_AFFINITY_PINS && affinityAccount(account) && boundedString(bucket, MAX_BUCKET_LENGTH) && affinityTime(pin.at)) {
          const ref = s.refs.get(bucket);
          const reading = ref && ref.idx === pin.idx ? readingOut(ref) : null;
          pins.push({ bucket, account: { id: account.id, provider: account.provider }, at: pin.at, ...(reading ? { reading } : {}) });
        }
      }
      const threads = [...s.threads];
      const row = { key, sessionId: s.sessionId, conversation: s.conversation, lastSeen: s.inFlight > 0 ? Math.max(s.lastSeen, now) : s.lastSeen, pins, threads };
      if ((pins.length || threads.length) && affinityRow(row)) sessions.push(row);
    }
    sessions.sort((a, b) => b.lastSeen - a.lastSeen);
    const routed = this._exportRouted(identifyAccount, now);
    return { version: 1, sessions: sessions.slice(0, MAX_SESSIONS), ...(routed.length ? { routed } : {}) };
  }

  // One bucket per account and minute that carried a request, so never more
  // buckets than the ring holds entries (MAX_ROUTED).
  /** @param {(index: number) => AffinityAccount|null} identifyAccount @param {number} now @returns {AffinityRequests[]} */
  _exportRouted(identifyAccount, now) {
    const cutoff = now - LOAD_WINDOW_MS;
    /** @type {Map<number, AffinityAccount|null>} */
    const accounts = new Map();
    /** @type {Map<string, AffinityRequests>} */
    const buckets = new Map();
    for (const [at, idx] of this._routed) {
      if (at < cutoff) continue;
      if (!accounts.has(idx)) {
        const account = identifyAccount(idx);
        accounts.set(idx, affinityAccount(account) ? { id: account.id, provider: account.provider } : null);
      }
      const account = accounts.get(idx);
      if (!account) continue;
      const minute = Math.floor(at / MINUTE_MS);
      const key = `${idx}:${minute}`;
      const bucket = buckets.get(key);
      if (bucket) bucket.count += 1;
      else buckets.set(key, { account: { ...account }, minute, count: 1 });
    }
    return [...buckets.values()];
  }

  // Newest buckets are kept first, as the ring's own cap keeps its newest.
  /** @param {unknown} raw @param {(account: AffinityAccount) => number|null} resolveAccount @param {number} now */
  _restoreRouted(raw, resolveAccount, now) {
    if (!Array.isArray(raw)) return;
    /** @type {Array<[number, number, number]>} */
    const buckets = [];
    for (const saved of raw.slice(0, MAX_ROUTED)) {
      const bucket = readRoutedBucket(saved, resolveAccount, now);
      switch (bucket.kind) {
        case 'ok': buckets.push([bucket.at, bucket.idx, bucket.count]); break;
        case 'dropped': break;
        default: assertNever(bucket, '_restoreRouted');
      }
    }
    buckets.sort((x, y) => y[0] - x[0]);
    /** @type {Array<[number, number]>} */
    const restored = [];
    let room = MAX_ROUTED - this._routed.length;
    for (const [at, idx, count] of buckets) {
      if (room <= 0) break;
      const n = Math.min(count, room);
      for (let i = 0; i < n; i++) restored.push([at, idx]);
      room -= n;
    }
    if (!restored.length) return;
    this._routed = [...restored, ...this._routed].sort((x, y) => x[0] - y[0]);
    this._routedCounts = new Map();
    for (const [, idx] of this._routed) this._routedCounts.set(idx, (this._routedCounts.get(idx) || 0) + 1);
  }

  // Keys are opaque, as on ingress. Owner metadata is independent: some keys
  // carry no client session or conversation, and must still retain their pins.
  //
  // No saved time is taken as later than `now`. A time ahead of the clock, from
  // a clock stepped back between the save and this start or from a damaged
  // file, would otherwise never reach its idle expiry and would be the last
  // record evicted at the cap. Clamped, it is read as "seen just now", which is
  // the longest a restored record can be owed.
  /** @param {any} snapshot @param {(account: AffinityAccount) => number|null} resolveAccount @param {number} [now] */
  restoreAffinity(snapshot, resolveAccount, now = this._now()) {
    if (snapshot?.version !== 1 || !Array.isArray(snapshot.sessions)) return;
    /** @type {Array<{row: AffinitySession, lastSeen: number}>} */
    const rows = [];
    for (const row of snapshot.sessions) {
      if (!affinityRow(row)) continue;
      const lastSeen = Math.min(row.lastSeen, now);
      if (!this._isExpired({ lastSeen, inFlight: 0 }, now)) rows.push({ row, lastSeen });
    }
    rows.sort((a, b) => b.lastSeen - a.lastSeen);
    for (const { row, lastSeen } of rows) {
      if (this.sessions.size >= MAX_SESSIONS) break;
      if (this.sessions.has(row.key)) continue;
      const pins = new Map();
      /** @type {Map<string, Observation>} */
      const refs = new Map();
      for (const pin of row.pins) {
        if (pins.size >= MAX_AFFINITY_PINS) break;
        if (!pin || !boundedString(pin.bucket, MAX_BUCKET_LENGTH) || pins.has(pin.bucket)
            || !affinityAccount(pin.account) || !affinityTime(pin.at)) continue;
        const idx = resolveAccount(pin.account);
        if (idx != null && Number.isInteger(idx) && idx >= 0) {
          pins.set(pin.bucket, { idx, at: Math.min(pin.at, now) });
          const reading = readingIn(pin.reading);
          if (reading) refs.set(pin.bucket, { ...newObservation(), idx, ...reading });
        }
      }
      // The newest ids are last, as recordThreadMessage leaves them.
      const threads = new Set(row.threads.filter(isMessageId).slice(-MAX_THREAD_MESSAGES));
      if (!pins.size && !threads.size) continue;
      const s = this._ensure(row.key, lastSeen);
      s.sessionId = row.sessionId;
      s.conversation = row.conversation;
      s.pins = pins;
      s.refs = refs;
      s.threads = threads;
    }
    this._restoreRouted(snapshot.routed, resolveAccount, now);
  }

  // Record that `sessionId` made a request served by `accountIndex`, spending
  // the weekly quota `bucket`. Refreshes lastSeen (keeping the session
  // "active"/"known") and re-pins ONLY that bucket — the session's affinity for
  // a family this request did not touch is none of this request's business.
  // Throttled sweep keeps the map bounded even in a headless server that never
  // renders status.
  //
  // A pin needs both an account and a bucket key to mean anything, so a call
  // missing either records the visit and pins nothing. The caller derives the
  // key from operator-supplied routing config and does not validate it, and a
  // key that is not a string names no quota field there either: the session
  // simply keeps re-routing rather than the request path throwing.
  touch(sessionId, accountIndex = null, bucket = null, now = this._now()) {
    if (!sessionId) return null;
    const s = this._ensure(sessionId, now);
    s.lastSeen = now;
    s.count += 1;
    if (accountIndex != null && typeof bucket === 'string' && bucket) {
      s.pins.set(bucket, { idx: accountIndex, at: now });
    }
    if (now - this._lastSweep > SWEEP_INTERVAL_MS) this.sweep(now);
    return s;
  }

  // Mark a request for this session as started. A session with any request in
  // flight counts as active (and non-expirable) for the whole request, however
  // long it streams — a 5-minute completion must not drop out of "active" or the
  // load balancer would under-count that account. Paired with endRequest.
  //
  // `metadata` (`{ client, dimensions }`) labels the session with who asked and
  // under which usage dimensions, for the per-session readout. It is attached
  // here rather than in touch() or recordSession() because this is the one call
  // that runs once per CLIENT request, with the request headers still in scope;
  // the other two run per forward attempt and per route decision.
  beginRequest(sessionId, now = this._now(), metadata = null) {
    if (!sessionId) return null;
    const s = this._ensure(sessionId, now);
    s.inFlight += 1;
    s.lastSeen = now;
    applyMetadata(s, metadata);
    // Same throttled sweep as touch(): this is the one call every client request
    // makes, so a server that never routes (all requests failing early) or never
    // renders status must still shed idle sessions from here.
    if (now - this._lastSweep > SWEEP_INTERVAL_MS) this.sweep(now);
    return s;
  }

  // Mark a request as finished (refreshes recency; releases the in-flight hold).
  //
  // Finishing also ages the pin the request was spending up to now. `pin.at` is
  // stamped when a request is ROUTED, while `lastSeen` moves again when it ends,
  // so without this a session that has just finished stays inside its active
  // window carrying a pin that aged out during the request: the account that did
  // the work drops out of `activeCountFor` and `perAccount` for as long as the
  // request took, up to the active window. Under-counting an account that just
  // finished work is the funnelling this metric exists to prevent.
  //
  // The newest pin, and only once nothing is left outstanding. Which pin a given
  // request was spending is not recorded (see `_pinCounts`), and the newest is
  // the one a session making requests in sequence just touched. Two concurrent
  // requests on different families can still refresh the wrong one, which is the
  // same limit the in-flight arm has.
  endRequest(sessionId, now = this._now()) {
    sessionId = keyOf(sessionId);
    const s = sessionId && this.sessions.get(sessionId);
    if (!s) return;
    s.inFlight = Math.max(0, s.inFlight - 1);
    if (s.inFlight === 0) {
      let newest = null;
      for (const pin of s.pins.values()) if (!newest || pin.at > newest.at) newest = pin;
      if (newest) newest.at = now;
    }
    s.lastSeen = now;
  }

  /**
   * Add one upstream usage report to a session's running totals, under the
   * weekly quota bucket the request was governed by.
   *
   * Records only what the report carries. A streaming response splits its usage
   * across two events, and the caller merges those into one object before
   * getting here, so this is called once per upstream message however many
   * events that message took to arrive.
   *
   * Four cases this deliberately does NOT special-case, because the tokens were
   * spent upstream whether or not the request finished:
   *
   *   - a stream that fails after `message_start`: the context read happened and
   *     was charged, so it stays counted;
   *   - a request the client abandoned: same, the client leaving does not refund
   *     anything;
   *   - an advisor request: one report covers the whole request, and the
   *     advisor's sub-inference is not separable from the executor's inside it,
   *     so it lands on the executing model's bucket. Splitting it across the two
   *     buckets a request can touch would be inventing a division upstream did
   *     not report;
   *   - a session the tracker has already forgotten: its totals went with its
   *     record, and this will NOT resurrect one. The id is a client-supplied
   *     header, so creating records here would let usage reports repopulate a
   *     map the idle window exists to drain. A report for a session that is gone
   *     is dropped.
   */
  recordTokens(sessionId, bucket, usage, now = this._now()) {
    const s = this._live(sessionId, now);
    if (!s || !usage || !bucket) return null;
    const t = s.tokens.get(bucket) || setAndReturn(s.tokens, bucket, emptyTokens());
    const read = num(usage.cache_read_input_tokens);
    const creation = num(usage.cache_creation_input_tokens);
    const input = num(usage.input_tokens);
    t.cacheRead += read;
    t.cacheCreation += creation;
    t.input += input;
    t.output += num(usage.output_tokens);
    // Only a report that carries the input side describes a context. A
    // `message_delta` carries output alone and would otherwise reset this to 0.
    if (read || creation || input) t.context = read + creation + input;
    t.reports += 1;
    return t;
  }

  /**
   * Record how ONE client request ended. `usable` true resets the streak,
   * false advances it; an outcome nobody can attribute — the client walked
   * away mid-stream — is not reported here at all, because a session cannot be
   * called starved for an answer it stopped waiting for.
   *
   * Deliberately NOT derived from the token counters. `reports` counts upstream
   * usage objects, which is a different question: `count_tokens` and a
   * third-party upstream both answer correctly while reporting none, and a
   * stream that dies after `message_start` reports one while delivering
   * nothing. Only the request path knows how a request ended.
   *
   * Like recordTokens, `_live` never resurrects a forgotten session: the id is
   * a client-supplied header, and the idle window exists to drain that map.
   */
  recordOutcome(sessionId, usable, now = this._now()) {
    const s = this._live(sessionId, now);
    if (!s) return null;
    s.starved = usable ? 0 : s.starved + 1;
    return s.starved;
  }

  /**
   * Record one client request's outcome against EVERY live conversation of a
   * session, for the exits that refuse a request before its body is read: an
   * unreachable egress, a dot-segment path, an unknown account pin. They can
   * name the session that asked but not the conversation within it, because the
   * conversation is named by a body nobody has read yet.
   *
   * Refusing them all is the honest reading rather than a convenient one: what
   * those exits refuse is the SESSION's request, on grounds that have nothing to
   * do with which of its conversations sent it — an egress that is not up is not
   * up for any of them. Attributing it to one conversation would need a guess,
   * and dropping it entirely would let a proxy refusing everything report that
   * nothing is starving.
   *
   * Walks rather than keeping an index: these exits are rare, the map is bounded
   * by MAX_SESSIONS, and a second map keyed by session id would need its own
   * lifetime and its own sweep to stay in step with this one.
   *
   * @param {string|null} sessionId
   * @param {boolean} usable
   * @param {number} [now]
   * @returns {number} how many conversations took the outcome
   */
  recordOutcomeForSession(sessionId, usable, now = this._now()) {
    if (!sessionId) return 0;
    let touched = 0;
    // Deleting the entry a Map iterator is on is defined behaviour, so the
    // expired ones are dropped in place without copying the map first.
    for (const [key, s] of this.sessions) {
      if (this._isExpired(s, now)) { this.sessions.delete(key); continue; }
      if (s.sessionId !== sessionId) continue;
      s.starved = usable ? 0 : s.starved + 1;
      touched += 1;
    }
    return touched;
  }

  /**
   * Record that a threaded request filed under `key` was answered with message
   * `messageId`, after `previousId` when it continued a thread. The id it
   * followed is dropped: a continue moves its thread to the new message, and
   * the next continue names that one.
   *
   * Like recordTokens this never creates a record. The request that produced
   * the message opened its conversation before it was forwarded, so a missing
   * record is one already forgotten.
   *
   * @param {string|null} key
   * @param {string} messageId
   * @param {string|null} [previousId]
   * @param {number} [now]
   */
  recordThreadMessage(key, messageId, previousId = null, now = this._now()) {
    const s = this._live(key, now);
    if (!s || !isMessageId(messageId)) return;
    if (previousId) s.threads.delete(previousId);
    s.threads.delete(messageId);
    s.threads.add(messageId);
    while (s.threads.size > MAX_THREAD_MESSAGES) s.threads.delete(s.threads.values().next().value);
  }

  /**
   * The conversation a thread continue belongs to: the one, within the same
   * client session, that produced the message the continue names. Null when no
   * live conversation of that session did.
   *
   * The body of a continue carries only the turn's delta, so its opening names
   * nothing and the conversation has to be found through the message id. The id
   * comes from the client, so the walk stays inside the client session that sent
   * it: it can move a request between that session's own conversations, never
   * into another one.
   *
   * Walks rather than keeping an index, like recordOutcomeForSession: the map is
   * bounded by MAX_SESSIONS, and an index keyed by message id would need its own
   * lifetime and its own sweep to stay in step with the records holding them.
   * One walk per continue is one per agent turn.
   *
   * @param {string|null} sessionId
   * @param {unknown} messageId
   * @param {number} [now]
   * @returns {{ key: string, conversation: string|null }|null}
   */
  threadOwner(sessionId, messageId, now = this._now()) {
    if (!sessionId || !isMessageId(messageId)) return null;
    for (const [key, s] of this.sessions) {
      if (s.sessionId !== sessionId || !s.threads.has(messageId)) continue;
      if (this._isExpired(s, now)) { this.sessions.delete(key); return null; }
      return { key, conversation: s.conversation };
    }
    return null;
  }

  // A known, non-expired session's record, or null. Never creates one, and
  // drops an expired one on read like pinnedAccount does.
  _live(sessionId, now) {
    sessionId = keyOf(sessionId);
    const s = sessionId && this.sessions.get(sessionId);
    if (!s) return null;
    if (this._isExpired(s, now)) {
      this.sessions.delete(sessionId);
      return null;
    }
    return s;
  }

  _ensure(sessionId, now) {
    sessionId = keyOf(sessionId);
    let s = this.sessions.get(sessionId);
    // A record idle past the known window is forgotten, as every read of it
    // (_live, pinnedAccount, the sweep) already treats it. Without this the
    // conversation's own next request, which reaches the record through here
    // first, brought it back with its pins, unless a sweep happened to run in
    // between (#763).
    if (s && this._isExpired(s, now)) {
      this.sessions.delete(sessionId);
      s = undefined;
    }
    if (!s) {
      this._makeRoom(now);
      s = {
        pins: new Map(), refs: new Map(), firstSeen: now, lastSeen: now, count: 0, inFlight: 0,
        // bucket -> emptyTokens(). On the session's own record rather than in a
        // map beside it, so there is one lifetime and one eviction policy for
        // everything scoped to a session: a second map keyed by session id would
        // need its own bound and its own sweep to stay in step with this one.
        // The same key space as `pins`, so a family's spend and the account it
        // is pinned to are looked up by one bucket key.
        tokens: new Map(),
        // Ids of the threaded messages a continue may name (see
        // MAX_THREAD_MESSAGES), oldest first. On the record for the same reason
        // as `tokens`: a thread lives exactly as long as its conversation does.
        threads: new Set(),
        // Consecutive CLIENT requests that ended without a usable answer; any
        // usable answer resets it. A streak rather than a total, so a blip
        // during an upstream wobble never accumulates on a session that is
        // otherwise working, while one that is genuinely getting nothing climbs
        // monotonically — and no denominator is needed, which keeps `count`
        // (forward attempts, inflated by retries) out of the question entirely.
        starved: 0,
        // Labels from the request that opened the conversation (see
        // beginRequest). `sessionId` is the client session this conversation is
        // one of — what the readout groups by, and the only name of it an
        // operator would recognise.
        sessionId: null,
        conversation: null,
        client: null,
        dimensions: null,
        model: null,
      };
      this.sessions.set(sessionId, s);
    }
    return s;
  }

  // Keep the map under MAX_SESSIONS before a new session is added. Expired
  // entries go first (the ordinary sweep); if the cap still binds, the idle
  // session seen longest ago is dropped — its pin is an hour of cache affinity
  // at most, and losing one is the price of a flood of unique ids not being
  // able to grow the map without bound. A session with a request in flight is
  // never evicted, so under a genuine 10k-concurrent load the cap yields rather
  // than the accounting breaking.
  _makeRoom(now) {
    if (this.sessions.size < MAX_SESSIONS) return;
    this.sweep(now);
    while (this.sessions.size >= MAX_SESSIONS) {
      let oldestId = null;
      let oldestSeen = Infinity;
      for (const [id, s] of this.sessions) {
        if (s.inFlight === 0 && s.lastSeen < oldestSeen) { oldestSeen = s.lastSeen; oldestId = id; }
      }
      if (oldestId === null) return;
      this.sessions.delete(oldestId);
    }
  }

  // Active = a request in flight now, or one seen within the active window.
  _isActive(s, now) {
    return s.inFlight > 0 || now - s.lastSeen <= this.activeTtlMs;
  }

  // Expired = idle past the known window AND nothing in flight (a long-running
  // request keeps the session alive no matter how old lastSeen is).
  _isExpired(s, now) {
    return s.inFlight === 0 && now - s.lastSeen > this.knownTtlMs;
  }

  // The account a known (non-expired) session is pinned to for `bucket` — the
  // weekly quota bucket governing the request being routed — or null when the
  // session is unknown/forgotten or has no pin for that bucket yet.
  // Expired-on-read entries are dropped. A bucket is required: "which account is
  // this session on" is precisely the question with no single answer, and
  // answering it anyway is what used to move a session wholesale.
  pinnedAccount(sessionId, bucket, now = this._now()) {
    sessionId = keyOf(sessionId);
    const s = sessionId && this.sessions.get(sessionId);
    if (!s) return null;
    if (this._isExpired(s, now)) {
      this.sessions.delete(sessionId);
      return null;
    }
    return s.pins.get(bucket)?.idx ?? null;
  }

  /**
   * The rollover observation this session holds for `bucket`: the account
   * traffic was last found resting on and what its windows read then. Kept
   * beside the pin rather than on it because it outlives a relocation — a pin
   * just moved off an account is not evidence about that account, and the
   * observation has to still be there when the traffic comes back. It dies
   * with the session.
   *
   * @param {string|null} sessionId
   * @param {string|null} bucket
   * @param {boolean} [create]
   * @param {number} [now]
   * @returns {Observation|null}
   */
  refsFor(sessionId, bucket, create = false, now = this._now()) {
    sessionId = keyOf(sessionId);
    const s = sessionId && this.sessions.get(sessionId);
    if (!s) return null;
    if (this._isExpired(s, now)) {
      this.sessions.delete(sessionId);
      return null;
    }
    /** @type {Observation|null} */
    let ref = s.refs.get(bucket);
    if (!ref && create) s.refs.set(bucket, ref = newObservation());
    return ref || null;
  }

  // Every pin a live session holds, as { sessionId, bucket, idx }. Expired
  // sessions are dropped on the way past, as every other read here does.
  livePins(now = this._now()) {
    const out = [];
    for (const [sessionId, s] of [...this.sessions]) {
      if (this._isExpired(s, now)) {
        this.sessions.delete(sessionId);
        continue;
      }
      for (const [bucket, pin] of s.pins) out.push({ sessionId, bucket, idx: pin.idx });
    }
    return out;
  }

  // Drop every session's rollover observations, leaving the pins alone. While
  // preemption is off (AccountManager.setExpiryRouting) the daemon keeps
  // routing, so a pin can move to an account its reading was not taken on, and
  // no reading may survive that interval. A restart keeps them: nothing routes
  // while the daemon is down, so each pin is still where its reading was taken.
  clearObservations() {
    for (const s of this.sessions.values()) s.refs.clear();
  }

  // Every account a known session is pinned to across its buckets, most recent
  // pin first — what selection falls back to when a request's own bucket has no
  // pin yet, so the session stays where it already is. Empty for an unknown or
  // expired session (expired-on-read entries are dropped).
  pinnedAccounts(sessionId, now = this._now()) {
    sessionId = keyOf(sessionId);
    const s = sessionId && this.sessions.get(sessionId);
    if (!s) return [];
    if (this._isExpired(s, now)) {
      this.sessions.delete(sessionId);
      return [];
    }
    return [...s.pins.values()].sort((a, b) => b.at - a.at).map(p => p.idx);
  }

  // Delete every pin naming this account, on the operator's say-so (`teamclaude
  // release`): each conversation is placed again on its next request. Answers how
  // many live conversations held one. Their rollover observations stay, since
  // those are about the account and not about the pin.
  /** @param {number} accountIndex */
  releaseAccount(accountIndex, now = this._now()) {
    let released = 0;
    for (const s of this.sessions.values()) {
      if (this._isExpired(s, now)) continue;
      let held = false;
      for (const [bucket, pin] of [...s.pins]) {
        if (pin.idx !== accountIndex) continue;
        s.pins.delete(bucket);
        held = true;
      }
      if (held) released++;
    }
    return released;
  }

  // Re-point every pin through `mapFn` after the account list is renumbered (see
  // AccountManager.removeAccount). A pin is a bare position in that list, so a
  // removal one slot below silently hands the session to a different account;
  // returning null drops the pin instead, and that bucket re-routes on the
  // session's next request. Every bucket is mapped, since a session may hold
  // pins on several accounts and the removal shifts all of them.
  remapAccounts(mapFn) {
    for (const s of this.sessions.values()) {
      for (const [bucket, pin] of [...s.pins]) {
        const moved = mapFn(pin.idx);
        if (moved == null) s.pins.delete(bucket);
        else pin.idx = moved;
      }
      // An observation names its account by the same position, so it follows the
      // same shift. One naming the account that went away is dropped only if it
      // holds nothing. Left behind it would be read against whatever inherits
      // the slot, but the rolls it holds for OTHER accounts are still owed to
      // them, so a reading naming nobody carries them until each is handed back.
      for (const [bucket, ref] of [...s.refs]) {
        const moved = ref.idx == null ? null : mapFn(ref.idx);
        const held = remapHeld(ref.unescaped, mapFn);
        if (moved == null) {
          // The one factory builds the nameless reading in both stores, so a
          // field the shape gains cannot miss one. Nothing owed is nothing to keep.
          if (held) s.refs.set(bucket, { ...newObservation(), unescaped: held });
          else s.refs.delete(bucket);
          continue;
        }
        ref.idx = moved;
        ref.unescaped = held;
      }
    }
    // The routed ring follows the same shift; a removed account's entries go.
    /** @type {Array<[number, number]>} */
    const routed = [];
    this._routedCounts = new Map();
    for (const [at, idx] of this._routed) {
      const moved = mapFn(idx);
      if (moved == null) continue;
      routed.push([at, moved]);
      this._routedCounts.set(moved, (this._routedCounts.get(moved) || 0) + 1);
    }
    this._routed = routed;
  }

  // Does this pin count as load on `accountIndex` right now? A pin outlives the
  // active window by design — it holds the cache affinity for the whole known
  // hour — so freshness is asked of the PIN and not of the session: one diverted
  // Fable request half an hour ago is not load on that account for the rest of
  // the hour, and counting it there skews the very signal that spreads new
  // sessions. A request in flight keeps the session's pins counted however long
  // it streams, since a 5-minute completion must not read as idle.
  _pinCounts(s, pin, accountIndex, now) {
    return pin.idx === accountIndex && (now - pin.at <= this.activeTtlMs || s.inFlight > 0);
  }

  _pinsInclude(s, accountIndex, now) {
    for (const pin of s.pins.values()) {
      if (this._pinCounts(s, pin, accountIndex, now)) return true;
    }
    return false;
  }

  // The accounts a session counts as load on right now — at most once each,
  // however many of its buckets point at the same one.
  _loadedAccounts(s, now) {
    const out = new Set();
    for (const pin of s.pins.values()) {
      if (this._pinCounts(s, pin, pin.idx, now)) out.add(pin.idx);
    }
    return out;
  }

  /** Record that a request was routed to an account. One entry per forward
   * decision, which is what the proxy charges upstream, so the count is in the
   * unit the account's rate limits are in. Pruned to LOAD_WINDOW_MS on read and
   * capped at MAX_ROUTED on write (oldest dropped), so the ring is bounded even
   * when nothing reads it.
   * @param {number|null|undefined} accountIndex
   * @param {number} [now] */
  noteRouted(accountIndex, now = this._now()) {
    if (accountIndex == null) return;
    this._routed.push([now, accountIndex]);
    this._routedCounts.set(accountIndex, (this._routedCounts.get(accountIndex) || 0) + 1);
    if (this._routed.length > MAX_ROUTED) this._dropRouted(this._routed.length - MAX_ROUTED);
  }

  /** Requests routed to `accountIndex` within the last LOAD_WINDOW_MS. The
   * load an account is actually carrying, as opposed to activeCountFor's
   * session count: a lane that fires a request every ten seconds and a TUI
   * that fires one a minute are both one session, and the difference between
   * them is what this measures.
   * @param {number} accountIndex
   * @param {number} [now] */
  recentRequestsFor(accountIndex, now = this._now()) {
    this._pruneRouted(now);
    return this._routedCounts.get(accountIndex) || 0;
  }

  // Drop entries older than the window. Entries are appended in time order,
  // so the stale ones are a prefix.
  /** @param {number} now */
  _pruneRouted(now) {
    const cutoff = now - LOAD_WINDOW_MS;
    let i = 0;
    while (i < this._routed.length && this._routed[i][0] < cutoff) i += 1;
    if (i > 0) this._dropRouted(i);
  }

  // Remove the oldest `n` entries, keeping the per-account counts in step.
  /** @param {number} n */
  _dropRouted(n) {
    for (const [, idx] of this._routed.splice(0, n)) {
      const left = (this._routedCounts.get(idx) || 1) - 1;
      if (left > 0) this._routedCounts.set(idx, left); else this._routedCounts.delete(idx);
    }
  }

  // Active sessions currently pinned to `accountIndex` — the load metric used to
  // spread new sessions across accounts. Counts in-flight sessions regardless of
  // how long their request has been streaming. A session spending two accounts
  // is load on both: it counts once per account, not once overall.
  activeCountFor(accountIndex, now = this._now()) {
    let n = 0;
    for (const s of this.sessions.values()) {
      if (this._isActive(s, now) && this._pinsInclude(s, accountIndex, now)) n += 1;
    }
    return n;
  }

  // Ids of every known (non-expired) session that carries a pin. Snapshotted when
  // session distribution is turned off, so those sessions can be drained on their
  // existing accounts while new ones route by plain rotation. Expired-on-read
  // entries are dropped, same as pinnedAccount.
  pinnedSessionIds(now = this._now()) {
    const ids = [];
    for (const [id, s] of this.sessions) {
      if (this._isExpired(s, now)) { this.sessions.delete(id); continue; }
      if (s.pins.size) ids.push(id);
    }
    return ids;
  }

  // Whether a client session with this id has made a request within the known
  // window. Records are keyed by conversation, so it is matched against the
  // session id each one carries, and against the key for one that names no
  // conversation. A scan, for the control plane only: never on the request path.
  /** @param {string|null} sessionId */
  knowsSession(sessionId, now = this._now()) {
    if (!sessionId) return false;
    for (const [id, s] of this.sessions) {
      if (this._isExpired(s, now)) continue;
      if (id === sessionId || s.sessionId === sessionId) return true;
    }
    return false;
  }

  // Every live conversation of a client session, matched the way knowsSession
  // matches: a readout row plus its routed model and the bucket of its newest
  // pin, which the status payload leaves out. A scan, for the control plane only.
  /** @param {string|null} sessionId */
  conversationsOf(sessionId, now = this._now()) {
    if (!sessionId) return [];
    const out = [];
    for (const [id, s] of this.sessions) {
      if (this._isExpired(s, now)) continue;
      if (id !== sessionId && s.sessionId !== sessionId) continue;
      let pinBucket = null;
      let at = -Infinity;
      for (const [bucket, pin] of s.pins) {
        if (pin.at > at) {
          at = pin.at;
          pinBucket = bucket;
        }
      }
      out.push({ ...sessionItem(id, s, this._isActive(s, now)), model: s.model, pinBucket });
    }
    return out;
  }

  // Drop sessions idle longer than the known window (but never one still in flight).
  sweep(now = this._now()) {
    this._pruneRouted(now);
    this._lastSweep = now;
    for (const [id, s] of this.sessions) {
      if (this._isExpired(s, now)) this.sessions.delete(id);
    }
  }

  // { known, active, perAccount: { [index]: activeCount }, perAccountBucket, tokens }
  // — for status/TUI. Sweeps as it goes so a long-lived headless server stays bounded.
  // The token totals come out of the walk this already does: the status endpoint
  // is read on every TUI frame, so nothing here may add a second pass.
  //
  // `tokens` sums the sessions still KNOWN, while `activeContext` beside it sums
  // only the ACTIVE ones, because the two answer different questions: what this
  // fleet has spent, and what it is carrying now. `byBucket` is the same pair
  // per weekly family, which is the only view in which a fleet spending its Opus
  // and its Fable windows at different rates is visible at all.
  //
  // `items` is the same walk, per session instead of summed — off unless the
  // operator asks for it (see `stats({ detail: true })`), because it names every
  // session id, client and project value to whoever reads status.
  stats(now = this._now(), { detail = false } = {}) {
    this._lastSweep = now;
    let known = 0;
    let active = 0;
    const agents = new Set();
    const perAccount = {};
    const knownPerAccount = {};
    // { [index]: { [bucket]: activeCount } }. `perAccount` counts a session once
    // per account however many families it holds there, which is right for load
    // — one session is one client — but it cannot answer which FAMILY those
    // sessions are on. A pin is per weekly bucket, so that is the grain the
    // answer exists at, and an operator checking that distribution went where
    // intended needs it: an account carrying three Opus sessions and one
    // carrying three Fable sessions are not the same picture, and `3 sess` on
    // both says they are.
    const perAccountBucket = {};
    const tokens = emptyAggregate();
    const byBucket = {};
    const items = detail ? [] : null;
    let activeContext = 0;
    // The worst streak among ACTIVE sessions, so a reader without
    // proxy.sessionDetail still sees that something is starving — and so it
    // clears itself once the session stops trying, rather than lingering on a
    // record the idle window has not yet dropped.
    let starvedMax = 0;
    for (const [id, s] of this.sessions) {
      if (this._isExpired(s, now)) {
        this.sessions.delete(id);
        continue;
      }
      known += 1;
      if (items) items.push(sessionItem(id, s, this._isActive(s, now)));
      // A pin remains useful for the whole known hour even after it stops
      // counting as live load. Attribute that quieter population separately so
      // status can distinguish an idle session from no observed session at all.
      const knownAccounts = new Set([...s.pins.values()].map(pin => pin.idx));
      for (const idx of knownAccounts) knownPerAccount[idx] = (knownPerAccount[idx] || 0) + 1;
      for (const [bucket, t] of s.tokens) {
        const per = byBucket[bucket] || (byBucket[bucket] = emptyAggregate());
        for (const k of COUNTERS) {
          tokens[k] += t[k];
          per[k] += t[k];
        }
      }
      if (this._isActive(s, now)) {
        active += 1;
        agents.add(s.sessionId || id);
        if (s.starved > starvedMax) starvedMax = s.starved;
        // Once per account, on every account this session is currently
        // spending, so the per-account counts can sum to more than `active`.
        for (const idx of this._loadedAccounts(s, now)) {
          perAccount[idx] = (perAccount[idx] || 0) + 1;
        }
        // Per family, from the same predicate `_loadedAccounts` applies, so the
        // breakdown can never disagree with the total it sits under. A session
        // holding two families on one account counts once in each of them —
        // hence these sum to at least the account's `perAccount` figure.
        for (const [bucket, pin] of s.pins) {
          if (!this._pinCounts(s, pin, pin.idx, now)) continue;
          const per = perAccountBucket[pin.idx] || (perAccountBucket[pin.idx] = {});
          per[bucket] = (per[bucket] || 0) + 1;
        }
        // The live cached footprint, per family and in total. A session holding
        // a big Opus context and a small Fable one contributes to both.
        for (const [bucket, t] of s.tokens) {
          const per = byBucket[bucket] || (byBucket[bucket] = emptyAggregate());
          per.activeContext += t.context;
          activeContext += t.context;
        }
      }
    }
    tokens.activeContext = activeContext;
    tokens.byBucket = byBucket;
    const base = { known, active, agents: agents.size, perAccount, knownPerAccount, perAccountBucket, tokens, starvedMax };
    // Newest first: a per-session table is read top-down for what is happening
    // now, and the list is capped by the same TTLs as the map behind it.
    if (items) items.sort((a, b) => b.lastSeen - a.lastSeen);
    return items ? { ...base, items } : base;
  }
}

// One row of the per-session readout. `pins` replaces what used to be a single
// accountIndex: a session holds one pin per weekly bucket, so a session
// spending two families is served by two accounts at once and naming only one
// of them would be wrong rather than merely incomplete.
function sessionItem(id, s, active) {
  return {
    id,
    active,
    inFlight: s.inFlight,
    requests: s.count,
    starved: s.starved,
    firstSeen: s.firstSeen,
    lastSeen: s.lastSeen,
    session: s.sessionId,
    conversation: s.conversation,
    client: s.client,
    dimensions: s.dimensions ? { ...s.dimensions } : null,
    pins: Object.fromEntries([...s.pins].map(([bucket, p]) => [bucket, p.idx])),
    // #192's numbers, per weekly bucket: what the responses actually reported,
    // cache included. An input+output sum understates a cached session by
    // orders of magnitude, which is why this is not counted from request headers.
    tokens: Object.fromEntries([...s.tokens].map(([bucket, t]) => [bucket, { ...t }])),
  };
}

// Labels are last-write-wins: a session is one client's, and a caller that
// changes the project mid-session means the new one. Absent fields leave the
// existing label alone, so a request without the header does not erase it.
function applyMetadata(s, metadata) {
  if (!metadata || typeof metadata !== 'object') return;
  if (typeof metadata.client === 'string' && metadata.client) s.client = metadata.client;
  if (typeof metadata.sessionId === 'string' && metadata.sessionId) s.sessionId = metadata.sessionId;
  if (typeof metadata.conversation === 'string' && metadata.conversation) s.conversation = metadata.conversation;
  const dims = metadata.dimensions;
  if (dims && typeof dims === 'object' && Object.keys(dims).length) {
    s.dimensions = { ...(s.dimensions || {}), ...dims };
  }
}
