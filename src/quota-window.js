// When a quota window, and a refusal of it, end.
//
// This module is the only writer of what decides that: a window's reading, its
// time, the resets stated for it, and the stored refusal. Input paths turn what
// upstream said into a WindowEvent and hand it to `apply`. No end is stored, so
// none can go stale.
//
// A reading that holds the account ends within one window of when it was seen,
// unless a reset stated beside a reading or a refusal is later, or one restored
// without a readable record is.

/** @typedef {'unified5h'|'unified7d'|'unified7dSonnet'|'unified7dFable'} WindowKey */

/**
 * What upstream stated about one window beside its last reset, which is kept in
 * the window's `...Reset` field.
 * @typedef {object} WindowRecord
 * @property {number|null} own  the latest reset stated beside a reading or a refusal
 * @property {number|null} ownAt  the time of the reading `own` was stated with, or kept for
 * @property {number|null} high  the latest reset stated alone
 * @property {boolean} passedLast  one stated alone after them had passed, and changed neither
 * @property {number} [redeemed]  the reset that was stored when a Codex reset was redeemed, until it passes
 * @property {boolean} [damaged]  a reading was saved beside it and could not be read
 */

/**
 * @typedef {{kind: 'reading', key: WindowKey, utilization: number, reset: number, windowMs?: number|null}
 *   | {kind: 'reading-omits-reset', key: WindowKey, utilization: number, windowMs?: number|null}
 *   | {kind: 'reading-without-reset', key: WindowKey, utilization: number, windowMs?: number|null}
 *   | {kind: 'lone-reset', key: WindowKey, reset: number}
 *   | {kind: 'refused', windows: string[]|null, allowed: string[], resets: Record<string, number>}
 *   | {kind: 'refused-family', key: WindowKey, reset: number}
 *   | {kind: 'allowed', windows: string[]}
 *   | {kind: 'lifted', status: string|null}
 *   | {kind: 'redeemed'}
 *   | {kind: 'unmetered', key: WindowKey, explained: boolean}
 *   | {kind: 'sweep'}} WindowEvent
 */

/**
 * What the account's settings say of its windows. `gates`: the reading holds the
 * account out; `capped`: it is at a `maxUsage` cap; `ended`: told of each window
 * the clock ended.
 * @typedef {object} WindowRules
 * @property {(key: string) => number} lengthMs
 * @property {(key: string) => boolean} gates
 * @property {(key: string) => boolean} capped
 * @property {number} familyStaleMs
 * @property {number} statusStaleMs
 * @property {(end: {key: WindowKey, why: 'reset'|'bound'|'stale', gated: boolean}) => void} ended
 */

/**
 * `inferred`: no reset stated it. `certain`: an inferred end of a refusal that no
 * window's end can precede, since a reset is stated past it.
 * @typedef {{at: number, inferred: boolean, certain?: boolean}} WindowEnd
 */

/** @type {readonly WindowKey[]} */
export const WINDOW_KEYS = Object.freeze(['unified5h', 'unified7d', 'unified7dSonnet', 'unified7dFable']);
/** The shared windows, which a refusal can name. */
export const STATUS_WINDOW_OF = /** @type {Record<string, string>} */ (Object.freeze({ unified5h: '5h', unified7d: '7d' }));
const SHARED = /** @type {const} */ (['unified5h', 'unified7d']);
/** The stored quota fields only this module assigns. @type {readonly string[]} */
export const WINDOW_FIELDS = Object.freeze([
  ...WINDOW_KEYS.flatMap(key => [key, `${key}Reset`, `${key}SeenAt`]), ...SHARED.map(key => `${key}WindowMs`),
  'unifiedStatus', 'unifiedStatusSeenAt', 'unifiedStatusWindows', 'resetMarks',
]);

/** @param {unknown} v @returns {v is number} */
const isTime = v => typeof v === 'number' && Number.isFinite(v) && v > 0;
/** One before March 1973 in milliseconds is in another unit, or damage. */
export const EARLIEST_STAMP_MS = 1e11;
/** No window's reset is this far ahead of the clock that stated it. */
const LATEST_RESET_AHEAD_MS = 30 * 24 * 3600_000;
/** @param {(number|null|undefined)[]} vs */
const latest = (...vs) => {
  const known = vs.filter(v => v != null);
  return known.length ? Math.max(.../** @type {number[]} */ (known)) : null;
};
/** @param {unknown} v @returns {v is Record<string, any>} */
const isRecord = v => v != null && typeof v === 'object' && !Array.isArray(v);

/**
 * The shared windows whose reading was restored with neither a time nor a reset,
 * by the quota that holds them. Never saved: a restart finds them again.
 * @type {WeakMap<object, Set<string>>}
 */
const restoredUndated = new WeakMap();

export class QuotaWindows {
  /**
   * @param {Record<string, any>} q  the account's stored quota
   * @param {WindowRules} rules
   */
  constructor(q, rules) {
    this.q = q;
    this.rules = rules;
  }

  /** @param {string} key @returns {number|null} */
  #last(key) {
    // 0 is an unset reset. One before it is damage, and has passed.
    return this.q[`${key}Reset`] || null;
  }

  /**
   * A reset with no record, as an older version stores it, was stated with the
   * reading beside it.
   * @param {string} key @returns {WindowRecord}
   */
  #record(key) {
    return this.q.resetMarks?.[key] ?? { own: this.#last(key), ownAt: this.#seen(key), high: null, passedLast: false };
  }

  /** @param {string} key @param {number|null} last @param {WindowRecord|null} record */
  #write(key, last, record) {
    restoredUndated.get(this.q)?.delete(key);
    this.q[`${key}Reset`] = last;
    const records = { ...this.q.resetMarks };
    delete records[key];
    if (record) records[key] = record;
    this.q.resetMarks = Object.keys(records).length ? records : null;
  }

  /** @param {string} key */
  #seen(key) {
    const v = this.q[`${key}SeenAt`];
    return isTime(v) ? v : null;
  }

  /** @param {string} key */
  #reads(key) {
    return this.q[key] != null || !!this.q.resetMarks?.[key]?.damaged;
  }

  /** The latest end the stated resets give a sighting. @param {string} key @param {number|null} seen */
  #top(key, seen) {
    const { own, high } = this.#record(key);
    return latest(own, high == null || seen == null ? high : Math.min(high, seen + this.rules.lengthMs(key)));
  }

  /** Whether an end is the bound a later window's reset was cut to. @param {string} key @param {number} at */
  #clamped(key, at) {
    const { own, high } = this.#record(key);
    return at !== own && at !== high;
  }

  /**
   * Whether the stored refusal is about a shared window. One naming none is
   * about every shared window the plan meters, and about one it does not where
   * the refusing response read it.
   * @param {string} key
   */
  refuses(key) {
    const { unifiedStatus, unifiedStatusWindows: named, sessionWindowStated, weeklyWindowStated } = this.q;
    if (unifiedStatus !== 'rejected' || !STATUS_WINDOW_OF[key]) return false;
    const stated = key === 'unified5h' ? sessionWindowStated : weeklyWindowStated;
    return named ? named.includes(STATUS_WINDOW_OF[key]) : stated !== false
      || (isTime(this.q.unifiedStatusSeenAt) && this.#record(key).ownAt === this.q.unifiedStatusSeenAt);
  }

  /**
   * When the stated resets end a window, or null where they do not date its
   * reading. With no reading it is the last reset stated.
   * @param {string} key @returns {number|null}
   */
  statedEnd(key) {
    const last = this.#last(key);
    if (last == null || !this.#reads(key)) return last;
    const seen = this.#seen(key);
    const { own, ownAt } = this.#record(key);
    return seen == null || last > seen || (own != null && ownAt === seen) ? this.#top(key, seen) : null;
  }

  /**
   * When a window's reading ends, or null where nothing dates it, as for a
   * reading of 0% with no reset, which says that no window is running.
   * @param {string} key @returns {WindowEnd|null}
   */
  readingEnd(key) {
    const at = this.statedEnd(key);
    if (!this.#reads(key)) return at == null ? null : { at, inferred: false };
    const seen = this.#seen(key);
    const shared = !!STATUS_WINDOW_OF[key];
    // Only a request for a family refreshes its reading, and a gating one stops
    // those, so it is held no longer than it stays fresh. A cap is the
    // operator's decision, which a fresh reading cannot correct.
    const fresh = shared || seen == null || this.rules.capped(key) ? Infinity : seen + this.rules.familyStaleMs;
    // One that gates nothing keeps its last stated end, though that is a later
    // window's: it holds the account from nothing, and its reset is raised then.
    if (at != null && !this.rules.gates(key)) return { at: /** @type {number} */ (this.#top(key, null)), inferred: false };
    if (at != null) return fresh < at ? { at: fresh, inferred: true } : { at, inferred: this.#clamped(key, at) };
    if (seen == null || !(this.q[key] > 0)) return null;
    return { at: Math.min(seen + this.rules.lengthMs(key), fresh), inferred: true };
  }

  /**
   * When the stored refusal ends for one shared window, or null where it is not
   * about that window.
   * @param {string} key @returns {WindowEnd|null}
   */
  refusalEnd(key) {
    const seen = this.q.unifiedStatusSeenAt;
    if (!this.refuses(key) || !isTime(seen)) return null;
    const bound = seen + this.rules.statusStaleMs;
    const last = this.#last(key);
    if (last == null || last <= seen) return { at: bound, inferred: true };
    // Its staleness bounds it, not the window's length.
    const at = /** @type {number} */ (this.#top(key, null));
    return at < bound ? { at, inferred: false } : { at: bound, inferred: true, certain: true };
  }

  /**
   * When the stored refusal ends, and with which window: the last window it
   * names, or the first to end where it names none.
   * @returns {(WindowEnd & {key: string})|null}
   */
  wholeRefusalEnd() {
    const ends = SHARED.flatMap(key => { const end = this.refusalEnd(key); return end ? [{ ...end, key }] : []; })
      .sort((a, b) => a.at - b.at);
    const end = this.q.unifiedStatusWindows ? ends.at(-1) : ends[0];
    if (!end?.inferred) return end ?? null;
    return { ...end, certain: this.q.unifiedStatusWindows ? ends.some(e => e.certain) : ends.every(e => e.certain) };
  }

  /**
   * The one way the stored state changes.
   * @param {WindowEvent} e @param {number} now
   */
  apply(e, now) {
    switch (e.kind) {
      case 'reading':
      case 'reading-omits-reset':
      case 'reading-without-reset':
        // One that states a reset is the next window's, and takes the place of the
        // reading that ended, so no window is told to have ended.
        this.#sweep(e.key, now, { quiet: e.kind === 'reading' });
        return this.#read(e, now);
      case 'lone-reset':
        this.#sweepUnlessExtended(e.key, e.reset, now);
        return this.#add(e.key, e.reset, now);
      case 'refused': return this.#refuse(e, now);
      case 'refused-family':
        this.#sweepUnlessExtended(e.key, e.reset, now);
        return e.reset > now ? this.#own(e.key, e.reset) : this.#add(e.key, e.reset, now);
      case 'allowed':
        e.windows.forEach(w => this.#lift(w));
        if (this.q.unifiedStatus !== 'rejected') this.#clearRefusal('allowed', now);
        return;
      case 'lifted': return this.#clearRefusal(e.status, now);
      case 'redeemed':
        for (const key of SHARED) {
          const last = this.#last(key);
          if (last != null) this.#write(key, last, { ...this.#record(key), redeemed: last });
        }
        return;
      case 'unmetered': {
        this.#sweep(e.key, now);
        // A reading alone does not tie the refusal to this window.
        const last = this.#last(e.key);
        const ahead = !!STATUS_WINDOW_OF[e.key] && last != null && last > now && !this.#record(e.key).passedLast;
        this.#drop(e.key);
        this.#clear(e.key, now);
        // A refusal naming no window goes whole, as it does when one of them ends.
        if (ahead && !e.explained && this.q.unifiedStatus === 'rejected') this.#endRefusalOf(e.key);
        return;
      }
      case 'sweep':
        for (const key of WINDOW_KEYS) this.#sweep(key, now, { idle: true });
        return;
      default: {
        /** @type {never} */
        const unknown = e;
        throw new TypeError(`unknown quota window event: ${JSON.stringify(unknown)}`);
      }
    }
  }

  /** @param {Extract<WindowEvent, {utilization: number}>} e @param {number} now */
  #read(e, now) {
    const { key } = e;
    const reset = e.kind === 'reading' ? e.reset : null;
    const { own, ownAt, high, passedLast } = this.#record(key);
    const before = this.#beforeRedemption(key, now);
    // A Codex session reading is the tightest of several limits and does not say
    // which, so one with no reset can be another limit's than the one read
    // before, and does not end sooner. With room left too: the longer limit can
    // be the one that is spent next.
    const held = key === 'unified5h' && reset == null ? this.readingEnd(key) : null;
    if (e.windowMs !== undefined) {
      const ms = e.windowMs;
      // Measured from the sighting where the clock has gone back since, so that
      // the length kept is never longer than one upstream states.
      // One restored without its time, or its value, can have been read just now.
      const lost = key === 'unified5h' && reset == null && this.#reads(key) && (this.#seen(key) == null || this.q[key] == null);
      this.q[`${key}WindowMs`] = ms && held?.inferred ? Math.max(ms, held.at - Math.max(now, this.#seen(key) ?? now))
        : ms && lost ? Math.max(ms, this.q[`${key}WindowMs`] ?? 0) : ms;
    }
    const last = this.#last(key);
    // A usage probe lists each family, so one with no reset withdraws it.
    const kept = !!STATUS_WINDOW_OF[key] || e.kind === 'reading-omits-reset';
    if (kept && reset == null && e.utilization > 0 && !before.states(last) && !before.states(own) && own != null && own > now + this.rules.lengthMs(key)) {
      // Stated beside a reading or a refusal, so no later window's: it holds the
      // account past this reading's bound. The last reset stays, so that this one
      // dates no later reading whose bound passes it.
      this.#write(key, last, { own, ownAt: now, high, passedLast, ...before.kept });
    } else if (reset != null) {
      this.#write(key, reset, { own: reset, ownAt: now, high: null, passedLast: false, ...before.kept });
    } else if (e.kind === 'reading-without-reset' || (e.utilization === 0 && !this.refuses(key)) || before.states(last) || last == null || last <= now) {
      this.#clear(key, now);
    } else {
      // Written out, so that a record an older version left keeps the time its
      // own reading was seen. Also at 0% while a refusal holds the window: that
      // reading says no window is running, not when the refusal ends.
      this.#write(key, last, { own: before.states(own) ? null : own, ownAt, high, passedLast, ...before.kept });
    }
    this.q[key] = e.utilization;
    this.q[`${key}SeenAt`] = now;
  }

  /** @param {string} key @param {number} reset @param {number} now */
  #add(key, reset, now) {
    // One that has passed is about a window that ended by then. It dates only
    // what was seen before it, and does not take the place of a reset still
    // ahead that dates what was seen since.
    const seen = [this.#reads(key) ? this.#seen(key) : null, this.refuses(key) ? this.q.unifiedStatusSeenAt : null].filter(at => at != null);
    const ahead = (this.#last(key) ?? 0) > now;
    const dated = seen.filter(at => at < reset).length;
    const record = this.#record(key);
    if (reset <= now && (!dated || (ahead && dated < seen.length))) {
      if (key === 'unified5h' && ahead) this.#write(key, this.#last(key), { ...record, passedLast: true });
      return;
    }
    if (this.#beforeRedemption(key, now).states(reset)) return;
    // One restated in whole seconds is the same reset. A full second sooner is
    // another, which would end a stated reading early.
    if (record.own != null && Math.abs(record.own - reset) < 1000) this.#write(key, reset, { ...record, own: reset, high: null, passedLast: false });
    else this.#write(key, reset, { ...record, own: record.own != null && record.own < EARLIEST_STAMP_MS ? null : record.own, high: latest(record.high, reset), passedLast: false });
  }

  /** A reset still ahead, stated with a refusal. @param {string} key @param {number} reset */
  #own(key, reset) {
    const record = { ...this.#record(key), passedLast: false };
    this.#write(key, reset, record.own != null && record.own >= reset ? record : { ...record, own: reset, ownAt: null });
  }

  /**
   * The windows the stored refusal still holds. One naming none is about the
   * window whose stated reset ends it, and about none where only its staleness
   * does.
   * @param {number} now @returns {string[]}
   */
  #refusedUntilAhead(now) {
    if (this.q.unifiedStatusWindows) return SHARED.filter(key => this.refuses(key) && !((this.refusalEnd(key)?.at ?? Infinity) <= now));
    const end = this.wholeRefusalEnd();
    return end && !end.inferred && end.at > now ? [end.key] : [];
  }

  /** @param {Extract<WindowEvent, {kind: 'refused'}>} e @param {number} now */
  #refuse(e, now) {
    for (const key of SHARED) this.#sweepUnlessExtended(key, e.resets[STATUS_WINDOW_OF[key]], now);
    // A window refused before stays refused until its own end, unless this
    // response allows it.
    const held = this.#refusedUntilAhead(now).map(key => STATUS_WINDOW_OF[key]).filter(w => !e.allowed.includes(w));
    for (const key of SHARED) {
      const reset = e.resets[STATUS_WINDOW_OF[key]];
      if (reset != null) this.#own(key, reset);
    }
    this.q.unifiedStatus = 'rejected';
    this.q.unifiedStatusSeenAt = now;
    this.q.unifiedStatusWindows = null;
    // One naming no window is about the window whose reset it states first, of
    // those the plan meters, so that no reset stated elsewhere ends it.
    const metered = SHARED.filter(key => this.refuses(key)).map(key => STATUS_WINDOW_OF[key]);
    const first = metered.filter(w => e.resets[w] != null).sort((a, b) => e.resets[a] - e.resets[b]).slice(0, 1);
    // Stating none, it can be about a window still held only where the plan meters that one.
    const named = e.windows ?? (first.length || !held.length || held.some(w => metered.includes(w)) ? first : metered);
    const windows = Object.values(STATUS_WINDOW_OF).filter(w => named.includes(w) || held.includes(w));
    if (windows.length) this.q.unifiedStatusWindows = windows;
  }

  /**
   * The reset stored when a Codex reset was redeemed, which upstream can repeat
   * after it. It ends a reading it is stated with and dates no other.
   * @param {string} key @param {number} now
   */
  #beforeRedemption(key, now) {
    const { redeemed } = this.#record(key);
    return {
      kept: redeemed != null && redeemed > now ? { redeemed } : {},
      // Upstream can round a reset to the next second.
      states: (/** @type {number|null} */ reset) => redeemed != null && reset != null && Math.abs(reset - redeemed) <= 1000,
    };
  }

  /** @param {string} key @param {number} now */
  #clear(key, now) {
    const { kept } = this.#beforeRedemption(key, now);
    this.#write(key, null, kept.redeemed ? { own: null, ownAt: null, high: null, passedLast: false, ...kept } : null);
  }

  /** @param {string} key */
  #drop(key) {
    this.q[key] = null;
    this.q[`${key}SeenAt`] = null;
    const record = this.q.resetMarks?.[key];
    if (record?.damaged) this.#write(key, this.#last(key), { ...record, damaged: undefined });
  }

  /** The refusal no longer holds one window. @param {string} w  '5h' or '7d' */
  #lift(w) {
    const held = SHARED.filter(key => this.refuses(key)).map(key => STATUS_WINDOW_OF[key]);
    const rest = held.filter(v => v !== w);
    if (rest.length === held.length) return;
    if (!rest.length) return this.#clearRefusal(null, null);
    this.q.unifiedStatusWindows = rest;
  }

  /** One naming no window ends with the first of them (see wholeRefusalEnd). @param {string} key  a shared window that ended */
  #endRefusalOf(key) {
    if (this.q.unifiedStatusWindows) this.#lift(STATUS_WINDOW_OF[key]);
    else this.#clearRefusal(null, null);
  }

  /** @param {string|null} status  what upstream said instead, if anything @param {number|null} now */
  #clearRefusal(status, now) {
    this.q.unifiedStatus = status;
    this.q.unifiedStatusSeenAt = status == null ? null : now;
    this.q.unifiedStatusWindows = null;
  }

  /**
   * A reset still ahead and within one window of the held reading extends that
   * reading, even where its end passed unseen.
   * @param {WindowKey} key @param {number|undefined} reset @param {number} now
   */
  #sweepUnlessExtended(key, reset, now) {
    const seen = this.#reads(key) ? this.#seen(key) : null;
    if (reset != null && reset > now && seen != null && reset <= seen + this.rules.lengthMs(key)) return;
    this.#sweep(key, now);
  }

  /**
   * A gating reading nothing dates is dated from when it is first met: a
   * family's, or a shared one that was restored so.
   * @param {string} key @param {number} now
   */
  #dateUndated(key, now) {
    const last = this.#last(key);
    if (!this.rules.gates(key) || this.#seen(key) != null || (STATUS_WINDOW_OF[key] && !restoredUndated.get(this.q)?.has(key))) return;
    const record = this.#record(key);
    this.q[`${key}SeenAt`] = now;
    if (last != null) this.#write(key, last, { ...record, ownAt: record.ownAt ?? now });
  }

  /**
   * End what the clock has ended for one window.
   * @param {WindowKey} key @param {number} now
   * @param {object} [opts]
   * @param {boolean} [opts.idle]  nothing was stated: a refusal whose window has a
   *   reset and no reading is left to the fallback, which ramps the account
   * @param {boolean} [opts.quiet]  tell of no window that ended
   */
  #sweep(key, now, { idle = false, quiet = false } = {}) {
    const { q, rules } = this;
    const gated = rules.gates(key);
    const last = this.#last(key);
    const refusal = this.refusalEnd(key);
    const forFallback = idle && !!refusal && !this.#reads(key);

    this.#dateUndated(key, now);
    const read = this.#reads(key);
    const end = read ? this.readingEnd(key) : null;
    // A refusal with no reading is left to the fallback, so a reading that ended
    // first stays until its refusal does: a poll in between changes no end.
    const goesWithRefusal = !!refusal && !refusal.inferred && refusal.at > now;
    if (end != null && end.at <= now && !goesWithRefusal && (!end.inferred || gated)) {
      // Only a family under no cap goes stale; one at its cap ends with its week.
      const why = !end.inferred ? 'reset' : STATUS_WINDOW_OF[key] || rules.capped(key) ? 'bound' : 'stale';
      this.#drop(key);
      // A statement that follows can still be about the reset stored for it.
      if (idle && why === 'stale') this.#clear(key, now);
      if (!quiet) rules.ended({ key, why, gated });
    } else if (key === 'unified5h' && q.sessionWindowStated === false && q[key] != null && last == null && !gated) {
      this.#drop(key);
    }

    if (refusal && now >= refusal.at && !forFallback) {
      if (!quiet && !read && !refusal.inferred) rules.ended({ key, why: 'reset', gated: true });
      this.#endRefusalOf(key);
    }
    if (q.unifiedStatus != null && STATUS_WINDOW_OF[key]) {
      if (!isTime(q.unifiedStatusSeenAt)) q.unifiedStatusSeenAt = now;
      else if (now >= q.unifiedStatusSeenAt + rules.statusStaleMs) this.#clearRefusal(null, null);
    }
    // One saved alone by an older version ended nothing here. It stays, since the
    // accounts are ranked by it.
    const stored = last ?? q.resetMarks?.[key]?.redeemed;
    if (stored != null && stored <= now && (read || refusal || q.resetMarks?.[key]) && !this.#reads(key) && !this.refuses(key)) this.#clear(key, now);
  }

  /**
   * A saved record as the writers above leave one, or null where any part of it
   * cannot be: its latest reset is never sooner than the last one stated.
   * @param {string} key @param {unknown} m @param {(field: string, value: unknown) => any} check @param {number} now
   * @returns {WindowRecord|null}
   */
  #readable(key, m, check, now) {
    if (!isRecord(m) || !('own' in m && 'ownAt' in m && 'high' in m)) return null;
    const last = this.#last(key);
    /** @type {Record<string, number|null>} */
    const resets = {};
    for (const field of ['own', 'high', 'redeemed']) {
      const v = m[field] == null ? null : check(`${key}Reset`, m[field]);
      if (m[field] != null && (v == null || (v !== last && (v < EARLIEST_STAMP_MS || v > now + LATEST_RESET_AHEAD_MS)))) return null;
      resets[field] = v;
    }
    const { own, high, redeemed } = resets;
    const ownAt = m.ownAt == null ? null : check(`${key}SeenAt`, m.ownAt);
    if ((m.ownAt != null && ownAt == null) || (m.damaged != null && m.damaged !== true)) return null;
    // A redeemed reset is kept after what was stated with it was withdrawn.
    if (last == null ? own != null || high != null || redeemed == null : last > (latest(own, high) ?? -Infinity)) return null;
    // An unreadable `passedLast` counts as true, here and in `restore`, so that
    // losing it lets no probe end a refusal.
    return { own, ownAt, high, passedLast: m.passedLast !== false, ...(redeemed != null ? { redeemed } : {}), ...(m.damaged ? { damaged: true } : {}) };
  }

  /**
   * Take a saved row's windows. A record, and a refusal's list of windows, is
   * whole or unreadable. A window whose record is unreadable ends at the latest
   * of its bound and every reset still readable for it, since any of them can be
   * the one that held it. An unreadable list is of every shared window. An older
   * version saved no record.
   * @param {Record<string, any>} saved  the row as saved
   * @param {(field: string, value: unknown) => any} check  a saved value of a field, or null where it cannot be one
   * @param {number} now
   */
  restore(saved, check, now) {
    const { q } = this;
    for (const field of WINDOW_FIELDS) {
      const value = field === 'resetMarks' ? null : check(field, saved[field]);
      if (value != null) q[field] = value;
    }
    // Only a refusal names windows.
    const named = saved.unifiedStatusWindows != null;
    if (named || (saved.unifiedStatus != null && typeof saved.unifiedStatus !== 'string')) q.unifiedStatus = 'rejected';
    if (named) q.unifiedStatusWindows ??= Object.values(STATUS_WINDOW_OF);
    const records = saved.resetMarks ?? {};
    q.resetMarks = null;
    for (const key of WINDOW_KEYS) {
      const m = isRecord(records) ? records[key] : records;
      const last = this.#last(key);
      const damaged = /** @type {{damaged?: boolean}} */ (saved[key] != null && q[key] == null ? { damaged: true } : {});
      if (m !== undefined) {
        const record = this.#readable(key, m, check, now);
        if (record) { this.#write(key, last, { ...record, ...damaged }); continue; }
        const bound = (this.#seen(key) ?? now) + this.rules.lengthMs(key);
        const kept = latest(...[last, m?.own, m?.high].map(at => check(`${key}Reset`, at)).filter(at => at > bound && at <= now + LATEST_RESET_AHEAD_MS));
        this.#write(key, kept, kept == null ? null : { own: kept, ownAt: this.#seen(key), high: null, passedLast: true });
      } else if (last != null && damaged.damaged) {
        this.#write(key, last, { ...this.#record(key), ...damaged });
      } else if (q[key] != null && last != null && last >= EARLIEST_STAMP_MS && last <= (this.#seen(key) ?? 0)) {
        // The reset had passed when the reading came in, so it is an earlier
        // window's (#855). A refusal seen before it ended with it.
        if (last <= now && this.refusalEnd(key)?.at === last) this.#endRefusalOf(key);
        this.#write(key, null, null);
      }
    }
    // One that lost its time would otherwise be dated when first asked about.
    if (q.unifiedStatus === 'rejected' && !isTime(q.unifiedStatusSeenAt)) q.unifiedStatusSeenAt = now;
    restoredUndated.set(q, new Set(SHARED.filter(key => q[key] != null && this.#seen(key) == null && this.#last(key) == null)));
    // A second restart before anything asks would lose the time of the first.
    for (const key of SHARED) this.#dateUndated(key, now);
  }
}
