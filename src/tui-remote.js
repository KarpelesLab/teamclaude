import { TUI } from './tui.js';
import { SessionTitles } from './session-titles.js';
import { modelGlobMatches, resolveSwitchThreshold } from './model.js';
import { safeLine } from './safe-text.js';
import { providerOf, canServeProvider } from './provider.js';
import { sanitizeCreditView } from './api-credit.js';
/** @typedef {import('./types.js').CodedError} CodedError */

// Attach mode — the dashboard against a server running somewhere else (a
// background service, another terminal). The renderer is the same one the
// in-process TUI uses; only its data source changes, from a live AccountManager
// to a status snapshot polled over the localhost control plane.

const DEFAULT_POLL_MS = 1000;
const DEFAULT_TIMEOUT_MS = 5000;

// Ceiling on a control-plane reply. A status payload is a few KiB; the poll
// runs every second against whatever answers on the configured port, and
// buffering an unbounded body from it once a second is not a dashboard.
const MAX_REPLY_BYTES = 1024 * 1024;

// A string off the wire, fit to be drawn: coerced (a number where a name was
// expected used to throw inside strip() and kill the poll loop), stripped of
// controls, and capped. `fallback` when nothing is left.
const text = (value, max, fallback = '') => {
  if (value == null || typeof value === 'object') return fallback;
  return safeLine(value, max) || fallback;
};
const NAME_MAX = 64;
const LABEL_MAX = 32;

// Addresses that reach this machine. A server bound to one of these exempts
// loopback clients from the proxy-key gate, which changes what a 401 can mean.
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

/** Client for the server's control endpoints. */
export class RemoteControl {
  constructor({ port, apiKey = null, host = '127.0.0.1', fetchImpl = fetch, timeoutMs = null }) {
    this.port = port;
    this.apiKey = apiKey;
    this.host = host;
    // null = unset, so a caller that knows its own cadence (the attach poller)
    // can derive one; DEFAULT_TIMEOUT_MS covers the one-shot callers.
    this.timeoutMs = timeoutMs;
    this._fetch = fetchImpl;
  }

  /** The current status payload (the same one `teamclaude status` renders). */
  async status() {
    const payload = await this._call('GET', '/teamclaude/status');
    // A status reply always carries an accounts array, even when it is empty.
    // Anything else answered on this port is not this control plane, and calling
    // that "connected with no accounts" would diagnose the wrong problem.
    if (!Array.isArray(payload?.accounts)) {
      throw new Error('unexpected reply — this is not a teamclaude status endpoint');
    }
    return payload;
  }

  /** Re-read config and refresh credentials on the running server. */
  reload() {
    return this._action('POST', '/teamclaude/reload');
  }

  /**
   * Make the running server prefer `name`.
   *
   * The endpoint answers 404 for an account it cannot resolve, and a server
   * predating the endpoint has no handler for the path at all — two different
   * failures behind one status code. The control endpoints always answer with
   * `ok: false` plus a reason, so a 404 without that came from somewhere else
   * and means the feature is missing. Either way it is reported, never swallowed:
   * the dashboard must not show a switch that did not happen.
   */
  async switchAccount(name) {
    try {
      return await this._action('POST', '/teamclaude/switch', { account: name });
    } catch (err) {
      if (!err.answered && (err.status === 404 || err.status === 501)) {
        throw new Error('this server does not support switching accounts');
      }
      throw err;
    }
  }

  /**
   * A call that changes something on the server.
   *
   * The control plane confirms an applied action with `ok: true`. A 200 carrying
   * anything else did not perform it — the configured port may well be answering
   * from some other service, which will happily 200 an unknown POST — and
   * reporting success from a bare status code would invent a switch that never
   * happened.
   */
  async _action(method, path, body) {
    const payload = await this._call(method, path, body);
    if (payload?.ok !== true) throw new Error('unexpected reply — this is not a teamclaude control endpoint');
    return payload;
  }

  async _call(method, path, body) {
    const deadline = this.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    /** @type {Record<string, string>} */
    const headers = {};
    if (this.apiKey) headers['x-api-key'] = this.apiKey;
    if (body !== undefined) headers['content-type'] = 'application/json';

    let res;
    try {
      res = await this._fetch(`http://${this.host}:${this.port}${path}`, {
        method, headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        // A socket that is open but silent — the server stopped, the laptop
        // suspended mid-request — would otherwise hold this call for minutes
        // while the dashboard showed a live marker over a frozen snapshot.
        signal: AbortSignal.timeout(deadline),
      });
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        throw new Error(`no reply within ${deadline}ms`);
      }
      throw err;
    }
    const raw = await readReply(res);
    let payload = null;
    try { payload = raw ? JSON.parse(raw) : null; } catch { /* not JSON — the status carries the meaning */ }

    if (!res.ok) {
      // `ok: false` + a string reason is this control plane's own error shape;
      // anything else reached a handler that is not ours (an old server forwards
      // unknown paths upstream, and Anthropic's error body looks nothing like it).
      const answered = payload?.ok === false && typeof payload.error === 'string';
      // 401/403 needs a different fix from an unreachable server — but which fix
      // depends on where we are pointed. A teamclaude server exempts loopback
      // clients from the key gate, so a 401 from there cannot be about the key
      // and blaming it would send the operator to edit a config that is fine.
      const auth = !answered && (res.status === 401 || res.status === 403);
      const err = /** @type {CodedError} */ (new Error(auth
        ? (LOOPBACK_HOSTS.has(this.host)
          ? `something other than teamclaude is answering on port ${this.port} (HTTP ${res.status})`
          : `the server rejected the proxy API key (HTTP ${res.status})`)
        : answered ? text(payload.error, 200, `HTTP ${res.status}`) : `HTTP ${res.status}`));
      err.status = res.status;
      err.answered = answered;
      throw err;
    }
    // A 200 body can still report failure (the reload endpoint does this).
    if (payload && payload.ok === false) throw new Error(text(payload.error, 200, 'request rejected'));
    return payload;
  }
}

/**
 * The reply body as text, refused past MAX_REPLY_BYTES. A declared length over
 * the cap is refused before a byte is read; an undeclared (chunked) body is
 * read off the stream and abandoned the moment it passes the cap, so a wedged
 * or hostile listener on the port cannot make the poller buffer it whole.
 * A reply without a stream (a test double, a bodiless response) reads as text.
 */
async function readReply(res) {
  const declared = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > MAX_REPLY_BYTES) {
    throw new Error(`reply too large (${declared} bytes)`);
  }
  if (typeof res.body?.getReader !== 'function') return res.text();
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_REPLY_BYTES) {
      reader.cancel().catch(() => {});
      throw new Error(`reply too large (over ${MAX_REPLY_BYTES} bytes)`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * The read surface the dashboard renders from, filled from a status payload.
 *
 * Deliberately not an AccountManager: attach mode has no rotation state of its
 * own, and anything the payload does not carry stays absent rather than being
 * guessed at.
 */
export class RemoteAccountManager {
  constructor() {
    this.accounts = [];
    this.currentIndex = -1;
    // Provider → current account, from a server that reports one per pool: by
    // position when the server sends it, else by name.
    /** @type {Record<string, string|null>|null} */
    this.currentAccounts = null;
    /** @type {Record<string, number|null>|null} */
    this.currentIndexes = null;
    // Provider → default target, the same two ways.
    /** @type {Record<string, string|null>|null} */
    this.defaultTargets = null;
    /** @type {Record<string, number|null>|null} */
    this.defaultIndexes = null;
    this.switchThreshold = 0.98;
    // The per-bucket table when the server sent one, so the attached dashboard
    // marks the same families blocked as the server's own TUI does.
    this.switchThresholds = null;
    this.distributeSessions = false;
    this.distributionMode = 'off';
    this.routes = [];
    this.sessions = { active: 0, known: 0, perAccount: {} };
    this.connected = false;   // false ⇒ the view is a stale snapshot
    this.lastError = null;
    this.status = null;
    // Empty until the first poll, so the header shows no version rather than
    // this process's own — in attach mode that would name the wrong machine.
    this.versionLabel = '';
    this.updateAvailable = false;
  }

  /** Mirrors AccountManager.onExtraUsage off the payload's per-account flag,
   * so the shared row renderer asks one question of either manager.
   * @param {number} index */
  onExtraUsage(index) {
    return this.accounts[index]?.onExtraUsage === true;
  }

  /** Per-bucket threshold lookup, mirroring AccountManager.thresholdFor so the
   * shared renderer works against either. `account`, when given, is one of the
   * plain objects `applyStatus` builds off `status.accounts` — its own
   * `switchThreshold` (#409) is resolved with the SAME `resolveSwitchThreshold`
   * the live server uses, so the attached dashboard reddens a bar at exactly
   * the value the server is gating on.
   * @param {string} bucket
   * @param {any} [account] */
  thresholdFor(bucket, account = null) {
    return resolveSwitchThreshold(account?.switchThreshold, bucket, this._fleetThresholdFor(bucket));
  }

  /** @param {string} bucket */
  _fleetThresholdFor(bucket) {
    const t = this.switchThresholds;
    if (t && typeof t === 'object') {
      const v = t[bucket] ?? t.default;
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    }
    return typeof this.switchThreshold === 'number' ? this.switchThreshold : 0.98;
  }

  get effectiveThreshold() {
    return this.thresholdFor('default');
  }

  applyStatus(status) {
    const accounts = Array.isArray(status?.accounts) ? status.accounts : [];
    // The payload crosses a process boundary, and the renderer calls string
    // methods on name/type unguarded: a malformed reply (wrong port, older or
    // newer server) should read as unknown, not take the dashboard down. The
    // same strings are drawn straight into the frame, so whatever answered on
    // that port must not be able to put an escape sequence there either.
    this.accounts = accounts.map((a, index) => ({
      ...a,
      index,
      name: text(a?.name, NAME_MAX, '(unnamed)'),
      type: text(a?.type, 16, '?'),
      status: text(a?.status, 16, a?.status == null ? undefined : '?'),
      orgName: a?.orgName == null ? a?.orgName : text(a.orgName, NAME_MAX),
      unavailable: a?.unavailable == null ? a?.unavailable : text(a.unavailable, 64),
      // Its detail, remedy and link are drawn under the row; anything but an object reads as no reason.
      // The detail can carry a whole appeal link (up to 2048 characters), so it is not cut short.
      errorReason: a?.errorReason && typeof a.errorReason === 'object'
        ? {
          code: text(a.errorReason.code, 64),
          detail: text(a.errorReason.detail, 2200),
          remedy: text(a.errorReason.remedy, 64),
          link: a.errorReason.link == null ? null : text(a.errorReason.link, 2048),
        }
        : null,
      // Booleans that decide a red "billing" tag: anything but a literal true
      // from the other end reads as off, never as a claim that money moves.
      allowExtraUsage: a?.allowExtraUsage === true,
      onExtraUsage: a?.onExtraUsage === true,
      // Already password-masked by the server; still a payload string drawn
      // into the frame, so it gets the same scrub as everything else.
      routing: a?.routing == null ? a?.routing : text(a.routing, 128),
      quota: { ...(a?.quota || {}) },
      // Prepaid credit: its currency, source and error text are drawn into the
      // row, so the view is rebuilt from known fields rather than spread.
      credit: sanitizeCreditView(a?.credit),
    }));
    // -1 when the payload names an account that is no longer listed: nothing is
    // marked current, which is the truth, rather than defaulting to the first row.
    this.currentIndex = this.accounts.findIndex(a => a.name === text(status?.currentAccount, NAME_MAX));
    // Anything but an object reads as absent.
    const byProvider = (/** @type {unknown} */ table, /** @type {(v: any) => any} */ read) => table && typeof table === 'object' && !Array.isArray(table)
      ? Object.fromEntries(Object.entries(table).map(([p, v]) => [p, read(v)]))
      : null;
    const nameOf = (/** @type {unknown} */ name) => name == null ? null : text(name, NAME_MAX);
    const indexOf = (/** @type {any} */ i) => Number.isInteger(i) && i >= 0 && i < this.accounts.length ? i : null;
    this.currentAccounts = byProvider(status?.currentAccounts, nameOf);
    this.currentIndexes = byProvider(status?.currentIndexes, indexOf);
    this.defaultTargets = byProvider(status?.defaultTargets, nameOf);
    this.defaultIndexes = byProvider(status?.defaultIndexes, indexOf);
    if (status?.switchThreshold != null) this.switchThreshold = status.switchThreshold;
    this.switchThresholds = status?.switchThresholds || null;

    const sessions = status?.sessions || {};
    this.sessions = {
      active: sessions.active || 0,
      known: sessions.known || 0,
      perAccount: sessions.perAccount || {},
      // Only when the server actually sent one: an older server sends no
      // `mode`, and carrying an explicit undefined would change the shape of a
      // payload the dashboard compares structurally.
      ...(sessions.mode ? { mode: sessions.mode } : {}),
    };
    this.distributeSessions = !!sessions.distribute;
    // A server too old to send `mode` still reports `distribute`, so fall back
    // to the behaviour that flag alone used to mean rather than showing 'off'.
    this.distributionMode = sessions.mode || (sessions.distribute ? 'even' : 'off');
    // Same rule as the accounts above, and for the same reason: the renderer
    // walks route.accounts and route.match directly, so a route the payload
    // leaves half-specified would take the whole dashboard down mid-frame.
    this.routes = (Array.isArray(status?.routes) ? status.routes : []).map(r => ({
      ...r,
      name: text(r?.name, NAME_MAX, '(unnamed)'),
      color: r?.color == null ? r?.color : text(r.color, 16),
      bucket: r?.bucket == null ? r?.bucket : text(r.bucket, 32),
      pinned: r?.pinned == null ? r?.pinned : text(r.pinned, NAME_MAX),
      target: r?.target == null ? r?.target : text(r.target, NAME_MAX),
      match: (Array.isArray(r?.match) ? r.match : []).map(g => text(g, 64)).filter(Boolean),
      accounts: (Array.isArray(r?.accounts) ? r.accounts : [])
        .map(a => ({ ...a, name: text(a?.name, NAME_MAX, '?'), eligible: !!a?.eligible })),
    }));
    // A server too old to send versionLabel still sends version; one older than
    // both leaves the label empty and the header simply omits it.
    this.versionLabel = text(status?.server?.versionLabel ?? status?.server?.version, LABEL_MAX);
    this.updateAvailable = !!status?.server?.updateAvailable;
    this.status = status;
    this.connected = true;
    this.lastError = null;
  }

  markDisconnected(err) {
    this.connected = false;
    this.lastError = err?.message || String(err);
  }

  sessionStats() {
    return { ...this.sessions };
  }

  getRoutes() {
    return this.routes;
  }

  /** Mirrors AccountManager.currentIndexFor: by `currentIndexes`, else by name and
   * provider, else the one cursor an older server sends. */
  currentIndexFor(/** @type {string} */ provider) {
    if (this.currentIndexes && provider in this.currentIndexes) return this.currentIndexes[provider];
    if (!this.currentAccounts) {
      const cur = this.accounts[this.currentIndex];
      return cur && providerOf(cur) === provider ? this.currentIndex : null;
    }
    const name = this.currentAccounts[provider];
    if (name == null) return null;
    const idx = this.accounts.findIndex(a => a.name === name && providerOf(a) === provider);
    return idx >= 0 ? idx : null;
  }

  /** Mirrors AccountManager.defaultIndexFor: by `defaultIndexes`. A server
   * without it sends names (`defaultTargets`), followed when one row answers to
   * the name; an older one sends neither, and the cursor stands in. */
  defaultIndexFor(/** @type {string} */ provider) {
    if (this.defaultIndexes && provider in this.defaultIndexes) return this.defaultIndexes[provider];
    if (!this.defaultTargets || !(provider in this.defaultTargets)) return this.currentIndexFor(provider);
    const name = this.defaultTargets[provider];
    if (name == null) return null;
    // An API key serves either pool, so it answers to a Codex target as well.
    const rows = this.accounts.flatMap((a, i) => a.name === name && canServeProvider(a, provider) ? [i] : []);
    return rows.length > 1 ? this.currentIndexFor(provider) : rows[0] ?? null;
  }

  /** Mirrors AccountManager.fallbackIndexFor, by the `fallbackTier` each account
   * in the payload carries. */
  fallbackIndexFor(/** @type {string} */ provider) {
    const index = this.currentIndexFor(provider);
    const tier = index == null ? null : this.accounts[index]?.fallbackTier;
    return tier === 'free' || tier === 'paid' ? index : null;
  }

  /** The account index a request for `model` would land on, from the route
   * target the server published, or null when no route matches or none can
   * serve it. */
  previewRouteIndex(model) {
    const route = this.routes.find(r => (r.match || []).some(g => modelGlobMatches(g, model)));
    if (!route?.target) return null;
    const idx = this.accounts.findIndex(a => a.name === route.target);
    return idx >= 0 ? idx : null;
  }

  /** Quota windows expire on the server, which re-reports them; nothing to do. */
  refreshExpiredQuotas() {}
}

/**
 * Wire a dashboard to a remote server: polling, control actions and quit.
 * Returns the pieces so a caller (or a test) can drive the poll itself.
 */
export function createAttachSession({ control, config, onQuit, pollMs = DEFAULT_POLL_MS }) {
  const am = new RemoteAccountManager();
  let timer = null;
  let polling = false;
  // A poll still outstanding after a few intervals is not going to arrive, and
  // holding it hides an outage behind the last good frame. An explicitly
  // configured deadline wins.
  control.timeoutMs ??= Math.max(2000, pollMs * 3);

  const stop = () => {
    if (timer) { clearInterval(timer); timer = null; }
  };

  const tui = new TUI({
    accountManager: am,
    config,
    remote: true,
    resetActions: null,
    // Titles come from this machine's Claude Code sessions. Attaching to a
    // server on another host leaves the ids unresolved, which shows the short
    // id rather than a wrong name.
    sessionTitles: new SessionTitles(config?.sessionTitles),
    // Every screen that writes config is unreachable in attach mode; if one ever
    // becomes reachable, this fails loudly instead of silently dropping a save.
    saveConfig: async () => { throw new Error('attach mode cannot write config'); },
    syncAccounts: async () => (await control.reload())?.added || 0,
    applySwitch: name => control.switchAccount(name),
    onQuit: () => { stop(); onQuit?.(); },
  });

  const poll = async () => {
    // A server that accepts the connection and then never answers would other-
    // wise collect one pending request per tick, for as long as it stays wedged.
    if (polling) return;
    polling = true;
    try {
      const status = await control.status();
      const recovered = !am.connected && am.lastError != null;
      am.applyStatus(status);
      if (recovered) tui._addLog('Reconnected to the server');
    } catch (err) {
      // One line per outage, not one per second.
      if (am.connected || am.lastError == null) {
        tui._addLog(`Lost contact with the server: ${err.message}`);
      }
      am.markDisconnected(err);
    } finally {
      polling = false;
    }
    tui.render();
  };

  const start = () => {
    tui.start();
    poll();
    timer = setInterval(poll, pollMs);
  };

  return { tui, am, poll, start, stop };
}
