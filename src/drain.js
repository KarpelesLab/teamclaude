// Graceful drain: the state behind POST /teamclaude/drain and the wait on
// SIGTERM (opt-in with proxy.drainTimeoutSeconds, and always in handoff mode,
// where a newer process takes the port over: see index.js).
//
// A draining proxy refuses NEW requests through the forwarding listener with a
// 503 and leaves the ones already in flight alone, so a long streaming answer
// finishes. It is not the upstream admission gate (admission-gate.js), which
// bounds how many upstream requests run at once; this one is about whether the
// proxy takes new work at all.
//
// What is counted: each request the forwarding listener admits, from the moment
// it is admitted until the listener is done with it. That covers MITM-intercepted
// requests too, since they run through the same listener. Not counted: blind
// CONNECT tunnels (passthrough), the WebSocket relay used by Remote Control, and
// absolute-form forward-proxy requests. None of those is refused either.
//
// Refusing is the backstop, not the plan. When a newer proxy is about to take
// the port over (handoff mode, see index.js), a client that is refused here
// waits out the Retry-After for nothing, because a process that can answer is
// already listening. So when the drain starts the proxy also moves its clients
// off the connections they hold (`moveClientsOnDrain`): their next request has
// to open a new connection, and the port gives that one to the other process.

/**
 * @typedef {{ draining: boolean, since: string|null, inFlight: number }} DrainStatus
 */

// The Retry-After on a refused request: long enough that a client does not hammer a
// proxy that is going away, short enough that a restart is picked up quickly.
export const DRAIN_RETRY_AFTER_SECONDS = 5;

// The `error.type` of a refused request. Not `overloaded_error`, which it used
// to be: that is Anthropic's word for a model that is out of capacity, and
// Claude Code answers a few of those in a row by moving the conversation to
// its fallback model ("Switched to Opus 5.5 due to high demand for Fable 5.2").
// A proxy that is restarting is no reason to change model, and the fallback
// model's request would be refused just the same. Seen with Claude Code
// 2.1.350 and a `fallbackModel` set: 45 seconds of `overloaded_error` 503s
// moved the turn to the fallback model at the third refusal, and it was
// answered by that model once the proxy took requests again; the same 503s
// with `api_error` were retried on the model the turn asked for, for two
// minutes as well as for 45 seconds. What the message says does not matter to
// it, and a dropped connection does not move it either.
export const DRAIN_ERROR_TYPE = 'api_error';

/** @typedef {ReturnType<typeof createDrainState>} DrainState */

/**
 * @returns {{
 *   isDraining: () => boolean,
 *   start: () => void,
 *   onStart: (listener: () => void) => () => void,
 *   stop: () => void,
 *   status: () => DrainStatus,
 *   enter: () => () => void,
 *   waitForIdle: (timeoutMs: number) => Promise<boolean>,
 * }}
 */
export function createDrainState() {
  let draining = false;
  /** @type {string|null} */
  let since = null;
  let inFlight = 0;
  /** @type {Set<() => void>} */
  const idleWaiters = new Set();
  /** @type {Set<() => void>} */
  const startListeners = new Set();

  function notifyIfIdle() {
    if (inFlight !== 0) return;
    for (const wake of [...idleWaiters]) wake();
  }

  return {
    isDraining: () => draining,

    // A second start keeps the first moment, so `since` says when the drain
    // began, and tells the listeners nothing. Both the operator's POST and the
    // shutdown signal come through here, so a listener hears of either.
    start() {
      if (draining) return;
      draining = true;
      since = new Date().toISOString();
      for (const listener of [...startListeners]) {
        // One listener's failure must not stop the drain or the listeners after it.
        try { listener(); } catch (err) { console.error(`[TeamClaude] Drain listener failed: ${err instanceof Error ? err.message : err}`); }
      }
    },

    // Called each time a drain starts, after an undrain as well. Returns the
    // way to stop listening.
    onStart(listener) {
      startListeners.add(listener);
      return () => { startListeners.delete(listener); };
    },

    stop() {
      draining = false;
      since = null;
    },

    status() {
      return { draining, since, inFlight };
    },

    // Counts one request. The returned release uncounts it, and only the first
    // call does anything, so a path that releases twice cannot drive the count
    // below what is really in flight.
    enter() {
      inFlight++;
      let left = false;
      return () => {
        if (left) return;
        left = true;
        inFlight--;
        notifyIfIdle();
      };
    },

    // Resolves true once nothing is in flight, or false when the deadline passes
    // first. Infinity means no deadline. The deadline is a timer, not a poll.
    waitForIdle(timeoutMs) {
      if (inFlight === 0) return Promise.resolve(true);
      return new Promise(resolve => {
        /** @type {ReturnType<typeof setTimeout>|null} */
        let timer = null;
        const finish = (/** @type {boolean} */ idle) => {
          idleWaiters.delete(onIdle);
          if (timer) clearTimeout(timer);
          resolve(idle);
        };
        const onIdle = () => finish(true);
        idleWaiters.add(onIdle);
        if (Number.isFinite(timeoutMs)) timer = setTimeout(() => finish(false), timeoutMs);
      });
    },
  };
}

/**
 * The drain window in seconds, from `proxy.drainTimeoutSeconds`, or null when
 * graceful shutdown is off. Only a positive finite number turns it on. A quoted
 * number counts, as with the other proxy numeric settings, and a blank string,
 * 0, a negative number, a boolean, an object or a non-number is treated as unset.
 *
 * @param {any} config
 * @returns {number|null}
 */
export function resolveDrainTimeoutSeconds(config) {
  const raw = config?.proxy?.drainTimeoutSeconds;
  const seconds = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

/**
 * Moves the clients of one server off it when the drain starts, so that their
 * next request opens a new connection instead of reusing one to a process that
 * is going away.
 *
 * The listener refuses new requests with a 503 while draining, but a client
 * that reuses a keep-alive connection reaches that refusal and waits out its
 * Retry-After, and an HTTP/2 client has no `Connection: close` to take the
 * hint from and stays on its session until the process exits. Where another
 * process is listening on the same port, the right outcome is a new connection.
 *
 *  - HTTP/1: a socket with no response open is ended when the drain starts. One
 *    with a response open is ended when the last of them closes, so an answer
 *    that is still streaming is not cut. Where a response has not sent its
 *    headers yet (the one that answers the drain request itself, or any control
 *    request made during the drain), it says `Connection: close`, so the client
 *    does not reuse a connection that is about to go.
 *  - HTTP/2: every session gets a GOAWAY (`session.close()`), which lets the
 *    streams already open finish and refuses new ones; a session that arrives
 *    after the drain began gets it at once.
 *
 * Only sockets that carried an ordinary request are touched. A CONNECT tunnel
 * (the MITM path) or an Upgrade (the WebSocket relay) hands its socket to
 * something else after the event and never fires 'request' on it again, so
 * from here it looks idle. Ending it would cut a tunnel with streams in
 * flight, so those sockets are forgotten the moment they are handed over.
 *
 * @param {import('node:events').EventEmitter} server  an http.Server, or an Http2SecureServer with allowHTTP1
 * @param {DrainState} drain
 * @param {('connect'|'upgrade')[]} handOvers  the events on which this server gives a socket to
 *   a handler of its own. Only those are listened to: a listener on any other
 *   would change what Node does with it (an unhandled CONNECT is destroyed).
 * @returns {void}
 */
export function moveClientsOnDrain(server, drain, handOvers) {
  /**
   * HTTP/1 sockets that have carried a request, with the responses still open on each.
   * @type {Map<import('node:net').Socket, Set<import('node:http').ServerResponse>>}
   */
  const h1 = new Map();
  /** @type {Set<import('node:http2').ServerHttp2Session>} */
  const sessions = new Set();

  // Ahead of the server's own listener, which may answer within this same emit:
  // after that the response can no longer be told to close.
  server.prependListener('request', (/** @type {import('node:http').IncomingMessage} */ req, /** @type {import('node:http').ServerResponse} */ res) => {
    // An HTTP/2 stream is the session's business, handled below.
    if (req.httpVersionMajor >= 2) return;
    const socket = req.socket;
    let open = h1.get(socket);
    if (!open) {
      open = new Set();
      h1.set(socket, open);
      socket.once('close', () => { h1.delete(socket); });
    }
    const mine = open;
    mine.add(res);
    if (drain.isDraining()) res.setHeader('Connection', 'close');
    res.once('close', () => {
      mine.delete(res);
      // Not the socket's set any more: it closed, or was handed to a tunnel.
      if (mine.size === 0 && h1.get(socket) === mine && drain.isDraining()) socket.destroySoon();
    });
  });
  const handedOver = (/** @type {unknown} */ _req, /** @type {import('node:net').Socket} */ socket) => { h1.delete(socket); };
  for (const event of handOvers) server.on(event, handedOver);

  server.on('session', (/** @type {import('node:http2').ServerHttp2Session} */ session) => {
    if (drain.isDraining()) { session.close(); return; }
    sessions.add(session);
    session.once('close', () => { sessions.delete(session); });
  });

  drain.onStart(() => {
    for (const [socket, open] of h1) {
      if (open.size === 0) { socket.destroySoon(); continue; }
      for (const res of open) if (!res.headersSent) res.setHeader('Connection', 'close');
    }
    for (const session of sessions) session.close();
  });
}
