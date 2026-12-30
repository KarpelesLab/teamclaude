// MITM forward-proxy support: local cert lifecycle + terminating CONNECT proxy.
//
// When a claude instance is launched with HTTPS_PROXY pointed at teamclaude it
// sends `CONNECT api.anthropic.com:443`. Rather than byte-relaying the tunnel, we
// TERMINATE it with a real Node HTTP/2 server (allowHTTP1, so an h1 client works
// too) presenting our locally-minted leaf, then forward each request with a
// buffering, retrying client — the SAME path the base proxy uses
// (createProxyRequestListener). That gives per-request account selection, body
// account_uuid rewriting, and — critically — the ability to resend a request on a
// different account when one returns a quota 429, instead of surfacing it. A host
// routing table decides per-CONNECT behavior:
//   api.anthropic.com → terminate + forward,  www.example.org → local test server,
//   anything else      → blind tunnel (never to this machine — see forward-target.js).

import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { X509Certificate } from 'node:crypto';
import { dirname, join } from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import http2 from 'node:http2';
import { getConfigPath } from './config.js';
import { generateCertChain } from './x509.js';
import { createProxyRequestListener, resolveClientAuth, loopbackExempt, relayUpgrade, resolvePinList, describeConnectError, KEEP_ALIVE_TIMEOUT_MS, shouldStripOverageHeaders } from './server.js';
import { interceptHostsFor, isNeverIntercepted, providerForPath, providerForHost, providerOf, isSubscriptionAccount, DEFAULT_PROVIDER } from './provider.js';
import { forwardRefusal, guardedLookup, FORBIDDEN_FORWARD } from './forward-target.js';
import { safeLine } from './safe-text.js';
import { usageDimensionHeaderNames } from './client-usage.js';
/** @typedef {import('./types.js').CodedError} CodedError */

const CA_CERT = 'teamclaude-ca.pem';
const LEAF_CERT = 'teamclaude-leaf.pem';
const LEAF_KEY = 'teamclaude-leaf.key';

// A built-in host the MITM proxy always intercepts and answers itself (never
// forwarded upstream). Lets you verify the proxy + CA end-to-end with no
// credentials, e.g.:
//   curl --proxy http://localhost:3456 --cacert <ca.pem> https://www.example.org/
export const TEST_HOST = 'www.example.org';

const certDir = () => dirname(getConfigPath());
const fpath = (n) => join(certDir(), n);

/** Path to the CA cert clients should trust via NODE_EXTRA_CA_CERTS. */
export function caCertPath() {
  return fpath(CA_CERT);
}

async function readIf(p) {
  try { return await readFile(p, 'utf8'); } catch { return null; }
}

async function atomicWrite(path, data, mode) {
  const tmp = `${path}.tmp${process.pid}`;
  await writeFile(tmp, data, { mode });
  await rename(tmp, path);
}

// A stored chain is reused only while it has this much life left. Without a
// date check an expired leaf or CA was reused forever: every handshake failed
// and nothing regenerated it, so the only cure was deleting the files by hand.
// Renewing early keeps a long-running server from crossing the line mid-flight.
const MIN_CERT_REMAINING_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * How a stored chain measures up for `hosts` at `now`. `signed` is whether the
 * leaf is signed by the CA at all; `shortfall` is null when the chain can be
 * reused as it is, else why it cannot: a host the leaf does not name, or less
 * than MIN_CERT_REMAINING_MS left on either cert. Exported for tests.
 * @param {string} caCertPem
 * @param {string} leafCertPem
 * @param {string[]} hosts
 * @returns {{ signed: boolean, shortfall: string|null }}
 */
export function chainShortfall(caCertPem, leafCertPem, hosts, now = Date.now()) {
  try {
    const ca = new X509Certificate(caCertPem);
    const leaf = new X509Certificate(leafCertPem);
    if (!leaf.verify(ca.publicKey)) return { signed: false, shortfall: 'is not signed by the stored CA' };
    const names = leafDnsNames(leaf);
    const missing = hosts.filter((h) => !names.includes(h));
    if (missing.length) return { signed: true, shortfall: `does not name ${missing.join(', ')}` };
    for (const cert of [ca, leaf]) {
      const validTo = new Date(cert.validTo).getTime();
      if (!Number.isFinite(validTo) || validTo - now < MIN_CERT_REMAINING_MS) {
        const when = Number.isFinite(validTo) ? new Date(validTo).toISOString().slice(0, 10) : 'an unreadable date';
        return { signed: true, shortfall: `${validTo <= now ? 'expired' : 'expires'} on ${when}` };
      }
    }
    return { signed: true, shortfall: null };
  } catch {
    return { signed: false, shortfall: 'cannot be read' };
  }
}

/**
 * The DNS names in a leaf's subjectAltName.
 * @param {string|X509Certificate} leaf  PEM, or a parsed certificate
 * @returns {string[]}
 */
function leafDnsNames(leaf) {
  const cert = typeof leaf === 'string' ? new X509Certificate(leaf) : leaf;
  return (cert.subjectAltName || '').split(',').map((s) => s.trim())
    .filter((s) => s.startsWith('DNS:')).map((s) => s.slice(4));
}

/**
 * Is the stored leaf signed by the stored CA, valid for every host in `hosts`,
 * and (both certs) good for at least MIN_CERT_REMAINING_MS past `now`?
 * Exported for tests.
 */
export function leafCovers(caCertPem, leafCertPem, hosts, now = Date.now()) {
  const { signed, shortfall } = chainShortfall(caCertPem, leafCertPem, hosts, now);
  return signed && !shortfall;
}

/**
 * Ensure a CA cert + a leaf for `host` exist in the config dir, generating them
 * if missing/mismatched. The CA *private* key is never persisted — we regenerate
 * the whole chain when needed, so the only on-disk secret is the leaf key (0600),
 * which only authenticates as `host` to a process that already trusts our CA.
 *
 * `keep` is for a caller that hands the CA to a client while a proxy is
 * running (`teamclaude env` and `run`). The running proxy presents the leaf it
 * read from these files, and a regenerated chain always comes with a new CA,
 * since the old CA's key is gone. Replacing the files then gave every client
 * launched afterwards a CA the proxy's leaf is not signed by, and each one
 * failed its TLS handshake until the proxy restarted. So with `keep` a stored
 * chain whose leaf the CA signed is reused even when it falls short, and
 * `renewal` says why it is due; the proxy renews it when it next starts.
 *
 * Returns { caPath, caCertPem, leafCertPem, leafKeyPem, renewal }, where
 * `renewal` is null unless a kept chain falls short.
 * @param {string|string[]} host
 * @param {{ keep?: boolean }} [opts]
 */
export async function ensureCerts(host, { keep = false } = {}) {
  const named = Array.isArray(host) ? host : [host];
  const hosts = [...new Set(named.filter(Boolean))];
  if (!hosts.includes(TEST_HOST)) hosts.push(TEST_HOST);
  const [caCertPem, leafCertPem, leafKeyPem] = await Promise.all([
    readIf(fpath(CA_CERT)), readIf(fpath(LEAF_CERT)), readIf(fpath(LEAF_KEY)),
  ]);

  if (caCertPem && leafCertPem && leafKeyPem) {
    const { signed, shortfall } = chainShortfall(caCertPem, leafCertPem, hosts);
    if (signed && (!shortfall || keep)) {
      return { caPath: fpath(CA_CERT), caCertPem, leafCertPem, leafKeyPem, renewal: shortfall };
    }
  }

  const chain = generateCertChain(hosts); // caKeyPem intentionally discarded
  await mkdir(certDir(), { recursive: true });
  await atomicWrite(fpath(CA_CERT), chain.caCertPem, 0o644);
  await atomicWrite(fpath(LEAF_CERT), chain.leafCertPem, 0o644);
  await atomicWrite(fpath(LEAF_KEY), chain.leafKeyPem, 0o600);
  return {
    caPath: fpath(CA_CERT),
    caCertPem: chain.caCertPem,
    leafCertPem: chain.leafCertPem,
    leafKeyPem: chain.leafKeyPem,
    renewal: null,
  };
}

function upstreamHostOf(config) {
  try { return new URL(config?.upstream || 'https://api.anthropic.com').hostname; }
  catch { return 'api.anthropic.com'; }
}

/** Every host the MITM leaf must be valid for, given this config. */
export function mitmHosts(config) {
  return [...new Set([upstreamHostOf(config), ...interceptHostsFor(config?.accounts || [])])];
}

/** Per-CONNECT behavior: 'rewrite' (intercept + token inject), 'test', or 'tunnel'. */
export function hostMode(host, config) {
  if (host === TEST_HOST) return 'test';
  // Explicitly never intercepted, even though it sits under a provider's domain
  // — checked before anything else so no later rule can claim it.
  if (isNeverIntercepted(host)) return 'tunnel';
  // In terminal-only mode the MITM must never terminate ChatGPT Desktop's
  // connection. Terminal Codex uses the explicit /backend-api/codex base URL;
  // this host-level bypass keeps Desktop's native auth and feature endpoints
  // outside TeamClaude entirely.
  if (config?.proxy?.terminalOnly === true && host === 'chatgpt.com') return 'tunnel';
  if (host === upstreamHostOf(config)) return 'rewrite';
  // A second provider's host, and only when an account actually uses that
  // provider. MITM is the mode that works without the client cooperating — a
  // CLI that honours only HTTPS_PROXY has no base URL to redirect — so refusing
  // to intercept here is the same as not supporting the provider at all.
  if (interceptHostsFor(config?.accounts || []).includes(host)) return 'rewrite';
  return 'tunnel';
}

/**
 * Parse a CONNECT request-target (authority-form, `host:port`) into
 * { host, port }, or null when it is not one we will dial.
 *
 * A naive `split(':')` got every awkward spelling wrong, and each one landed
 * on the blind tunnel: `[::1]:443` became host `[`; `:443` an empty host,
 * which Node dials as localhost; `API.ANTHROPIC.COM:443` and
 * `api.anthropic.com.:443` missed hostMode's exact match and were tunnelled
 * instead of intercepted. So the host goes through the URL parser (lowercase,
 * IDNA, character validation), a root dot is dropped, IPv6 brackets are
 * removed, and an empty host or an out-of-range port is refused. The port
 * defaults to 443 as before; authority-form nominally requires one, but
 * refusing its absence would break nothing and help nobody.
 */
export function parseConnectAuthority(target) {
  const m = /^(\[[^\]]*\]|[^:[\]/?#@\s]+)(?::(\d{1,5}))?$/.exec(String(target || ''));
  if (!m) return null;
  let host;
  try { host = new URL(`http://${m[1]}`).hostname; } catch { return null; }
  host = host.toLowerCase().replace(/\.$/, '');
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (!host) return null;
  const port = m[2] == null ? 443 : Number(m[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

/**
 * Where a WebSocket Upgrade that arrived inside a terminated tunnel is relayed.
 *
 * The terminating server is shared by every intercepted host — it is keyed by
 * pin and client, not by host — and the 'request' path routes each request by
 * its path (providerForPath). An Upgrade had no such routing: it went to the
 * configured upstream whatever host the client had tunnelled to, so a
 * WebSocket a Codex client opened against chatgpt.com was delivered, its own
 * Authorization header included, to api.anthropic.com. Route it by the Host
 * the client wrote instead, which under a terminated tunnel is the CONNECT
 * authority as the client sees it: the configured upstream (scheme and port
 * included) for its own host, https://<host> for another provider host this
 * config intercepts, and null — refuse, do not guess — for anything else. A
 * host this proxy never terminates cannot legitimately reach this listener, so
 * a request naming one is a spoofed or confused header, not traffic to route.
 */
export function upgradeUpstreamFor(hostHeader, config, upstream) {
  const host = parseConnectAuthority(hostHeader)?.host;
  if (!host) return null;
  if (host === upstreamHostOf(config)) return upstream;
  if (hostMode(host, config) === 'rewrite') return `https://${host}`;
  return null;
}

/**
 * Build a `connect` event handler implementing the terminating MITM described at
 * the top of this file.
 * @param {Object} opts
 * @param {Object} opts.config
 * @param {import('./account-manager.js').AccountManager} opts.accountManager
 * @param {() => Promise<{ key: string, cert: string }>} opts.ensureLeaf  current leaf PEMs. Once a
 *   call resolves, every later call resolves to the same leaf: each terminating server keeps the
 *   one it got, and the check below reads it again (createProxyServer's memo guarantees this)
 * @param {string[]|null} [opts.leafHosts]  hosts the leaf is known to name; a host hostMode
 *   would intercept that is not among them is terminated only if the leaf `ensureLeaf`
 *   returns (the one every terminating server presents) names it, and otherwise tunnelled,
 *   or refused when its pin names an account of the host's provider or an API key with an
 *   upstream of its own (null: no check)
 * @param {string|null} [opts.logDir]
 * @param {Object} [opts.hooks]
 * @param {(line: string) => void} [opts.log]
 * @param {Object|null} [opts.sx]
 * @param {Object|null} [opts.egress]
 * @param {Object|null} [opts.clientUsage]
 * @param {Object|null} [opts.dimensionUsage]
 * @param {import('./drain.js').DrainState|null} [opts.drain]  the shared drain state (drain.js), handed to each MITM listener
 * @param {any} [opts.limiter]  the server's weekly key-limit counter (src/usage/limits.js)
 * @param {any} [opts.usageStore]  SQLite usage store (src/usage/db.js); threaded straight
 *   into createProxyRequestListener so a request forwarded through a terminated tunnel
 *   writes a usage row the same way the base HTTP listener does — no separate write path.
 */
export function createConnectHandler({ config, accountManager, ensureLeaf, leafHosts = null, logDir = null, hooks = {}, log = () => {}, sx = null, egress = null, clientUsage = null, dimensionUsage = null, drain = null, usageStore = undefined, limiter = undefined }) {
  const upstream = config.upstream || 'https://api.anthropic.com';
  const holdMs = (config.holdSeconds || 0) * 1000;
  // Host and reason pairs already reported as tunnelled for want of a leaf
  // that names the host: once per host for a leaf that does not, and once per
  // distinct load error for one that could not be loaded.
  const unnamedReported = new Set();

  // One terminating h2/h1 server per pin, minted lazily on the first intercepted
  // CONNECT that needs it (key '' = unpinned, the common case).
  // TLS uses our leaf; ALPN negotiates h2 or http/1.1 (allowHTTP1) with whatever
  // the client offers. It emits 'request' for BOTH protocols, so `forward` — the
  // shared buffering/retrying proxy listener — handles them identically. Each
  // CONNECT feeds it the raw tunnel socket; the client keeps the tunnel open and
  // multiplexes many requests over it, each independently account-selected.
  //
  // Keying by pin is what carries a TC_ACCT pin from the CONNECT to the requests
  // inside the tunnel. The alternative — tagging the raw socket and reading it
  // back from the request — means digging through a TLSSocket and, under h2, a
  // Proxy over the session socket. A listener bound to the account is the same
  // information with none of that. The client identity from the CONNECT's
  // Proxy-Authorization rides the same mechanism (a listener bound to the
  // client), for the same reason. The map is bounded by accounts × client keys,
  // both operator-controlled.
  const serverPromises = new Map();
  const getServer = (pin = '', client = null) => {
    const mapKey = `${pin}\u0000${client || ''}`;
    let p = serverPromises.get(mapKey);
    if (p) return p;
    p = (async () => {
    const { key, cert } = await ensureLeaf();
    // ALPN. Remote Control's real-time channel is a WebSocket, and a WebSocket
    // over HTTP/2 needs RFC 8441 extended CONNECT, which Node does not offer
    // here — so a client that negotiates h2 has no way to open one and the
    // handshake is dropped with no error on either side. That is exactly the
    // reported symptom: the session syncs one way and messages from the phone
    // stay grey forever, while the desktop still reports bridge_state:
    // connected (#164).
    //
    // `mitm.http1Only` forces http/1.1 so the Upgrade reaches 'upgrade' below.
    // The cost is client→proxy multiplexing on a loopback hop, which is not
    // where throughput is won; upstream is already pooled HTTP/1.1 (#106).
    const http1Only = config.mitm?.http1Only === true;
    const srv = http2.createSecureServer({
      key, cert, allowHTTP1: true,
      ...(http1Only ? { ALPNProtocols: ['http/1.1'] } : {}),
    });
    // The same client pools sit in front of this server as the base listener,
    // so it holds an idle connection for the same time. Set on the h2 server,
    // which passes it to the internal HTTP/1 server that `allowHTTP1` clients
    // actually land on. Left unset, the two halves of one proxy disagree:
    // measured on node 24, the base listener advertises `Keep-Alive:
    // timeout=120` and this one advertises nothing at all, so the idle window
    // is whatever that runtime happens to default to (node 26: 5s).
    // @types/node does not declare keepAliveTimeout on Http2SecureServer, but
    // the runtime honours it for the HTTP/1 connections allowHTTP1 accepts —
    // asserted end-to-end through a real tunnel in mitm-integration.test.js,
    // so the cast is checked by a test rather than taken on trust.
    /** @type {any} */ (srv).keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
    // Node 24.6 adds this buffer when an HTTP/1 response finishes, but its
    // HTTP/2 server leaves it undefined; timeout + undefined would be NaN.
    /** @type {any} */ (srv).keepAliveTimeoutBuffer ??= 1_000;
    srv.on('request', createProxyRequestListener({ accountManager, upstream, logDir, hooks, sx, holdMs, config, forcedPin: pin || null, egress, clientUsage, forcedClient: client, dimensionUsage, drain, usageStore, limiter }));
    // Remote Control's real-time channel is a WebSocket (Upgrade handshake),
    // which never fires 'request' — only 'upgrade', with a raw socket instead
    // of a response object (h1-only; falls back to blind h2 passthrough is not
    // needed since WS clients negotiate h1 for the handshake).
    // Guarded for the same reason the listener in server.js is: an uncaught
    // throw here exits the process (#340).
    srv.on('upgrade', (req, socket, head) => {
      try {
        const target = upgradeUpstreamFor(req.headers.host, config, upstream);
        if (!target) {
          log(`[TeamClaude] MITM: refusing a WebSocket Upgrade for host ${JSON.stringify(safeLine(req.headers.host, 64))}, which this proxy does not intercept`);
          try { socket.write('HTTP/1.1 421 Misdirected Request\r\nConnection: close\r\n\r\n'); } catch { /* client already gone */ }
          socket.destroy();
          return;
        }
        // A provider's inference over a WebSocket — the Codex Responses channel
        // — cannot be pooled here: relayUpgrade carries the client's own headers,
        // so the turn would run on the client's login with nothing booked
        // against the fleet (#492: a 12,727-token turn, 0 booked). Refused with
        // a status the client reads as "no WebSocket here", so it falls back to
        // HTTPS, where the pool serves it. Anthropic's path is the Remote
        // Control channel, which is the client's own and still relayed.
        const wsProvider = providerForPath(req.url);
        if (wsProvider !== DEFAULT_PROVIDER) {
          log(`[TeamClaude] MITM: refusing a ${wsProvider} WebSocket for ${safeLine(req.url, 96)} — it would run on the client's own login, not the pool; the client falls back to HTTPS`);
          try { socket.write('HTTP/1.1 501 Not Implemented\r\nConnection: close\r\n\r\n'); } catch { /* client already gone */ }
          socket.destroy();
          return;
        }
        // The CONNECT's client identity is bound to this listener (see getServer),
        // so the channel is attributed the way the requests in the tunnel are.
        relayUpgrade(req, socket, head, target, sx, { client, clientUsage, log, stripOverage: shouldStripOverageHeaders(config), strip: usageDimensionHeaderNames(/** @type {any} */ (config).proxy) });
      } catch (err) {
        log(`[TeamClaude] MITM: WebSocket upgrade handler failed for ${safeLine(req?.url)}: ${err?.message || err}`);
        try { socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch { /* client already gone */ }
        socket.destroy();
      }
    });
    // Make the h2-WebSocket dead end audible. Without this the only evidence is
    // a message that never arrives, which is what made #164 cost a day to
    // isolate rather than a minute.
    if (!http1Only) {
      srv.on('stream', (stream, headers) => {
        if (headers[':method'] === 'CONNECT' || headers[':protocol']) {
          log('[TeamClaude] A client tried to open a WebSocket over HTTP/2, which this proxy cannot relay. '
            + 'Remote Control will appear connected and silently deliver nothing. '
            + 'Set "mitm": { "http1Only": true } in the config to force HTTP/1.1 (see #164).');
        }
      });
    }
    srv.on('sessionError', (e) => log(`[TeamClaude] MITM session error: ${e.message}`));
    srv.on('clientError', (e, sock) => { try { sock.destroy(); } catch { /* already gone */ } });
    return srv;
    })().catch((err) => {
      // Don't let a transient cert/disk failure poison the memo forever: drop it
      // so the next intercepted CONNECT retries instead of re-awaiting a cached
      // rejection (which would leave the MITM path dead until a restart).
      serverPromises.delete(mapKey);
      throw err;
    });
    serverPromises.set(mapKey, p);
    return p;
  };

  return (req, clientSocket, head) => {
    clientSocket.on('error', () => {});

    // Auth gate — mirror the HTTP path: loopback is exempt, everything else must
    // present the proxy apiKey (or a clientKeys entry) via Proxy-Authorization.
    // Without this, a remote client can CONNECT api.anthropic.com and have a
    // rotated ACCOUNT TOKEN injected (token theft), or blind-tunnel to arbitrary
    // hosts (open relay / SSRF) — the HTTP path already blocks the equivalent
    // for remote clients. config.proxy is read per CONNECT so a reload that
    // edits clientKeys applies to a running server, matching the HTTP gate.
    const auth = resolveConnectAuth(req, clientSocket, config.proxy);
    if (!auth.ok) {
      try {
        clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="teamclaude"\r\nConnection: close\r\n\r\n');
      } catch { /* client already gone */ }
      clientSocket.destroy();
      return;
    }

    const authority = parseConnectAuthority(req.url);
    if (!authority) {
      refuseRaw(clientSocket, '400 Bad Request');
      return;
    }
    const { host, port } = authority;
    const mode = hostMode(host, config);

    // A blind tunnel: every host hostMode does not claim, and a claimed one the
    // presented leaf does not name (see the rewrite path below). `onEstablished`
    // runs once the destination policy has passed and the dial is up.
    const tunnel = (/** @type {(() => void)|null} */ onEstablished = null) => {
      // Destination policy (see forward-target.js): a tunnel may not reach
      // this machine's loopback, the unspecified address, or link-local — that
      // is how a remote client with only a low-trust key would reach our own
      // listener as a "local" caller, or a cloud metadata endpoint. Refused by
      // name here so the obvious case never dials; refused by resolved address
      // in the lookup below so a DNS alias for 127.0.0.1 does not get past.
      const refused = forwardRefusal(host, null, clientSocket);
      if (refused) {
        log(`[TeamClaude] CONNECT ${host}:${port} refused: ${refused}`);
        refuseRaw(clientSocket, '403 Forbidden');
        return;
      }
      // Until the upstream connects we still owe the client a CONNECT status
      // line. If we tore the socket down on an upstream failure without one,
      // the client reports "Proxy connection ended before receiving CONNECT
      // response" — so before the tunnel is live, surface failures as a real
      // proxy error status instead of a silent drop.
      let established = false, closed = false;
      // Tear down BOTH sockets when either errors or closes, so a one-sided
      // failure can't leave the paired socket lingering (FD leak). The `closed`
      // guard makes it idempotent (error+close both fire) and ensures we write
      // at most one status line.
      const teardown = (statusLine) => {
        if (closed) return;
        closed = true;
        if (!established && statusLine) {
          try { clientSocket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`); } catch { /* client already gone */ }
        }
        up.destroy(); clientSocket.destroy();
      };
      const up = net.connect({ port, host, lookup: guardedLookup(clientSocket) }, () => {
        // The lookup already vetted every resolved address; this re-checks the
        // one actually connected (cheap, and independent of how the dial got
        // there). A tunnel back to our own listener — any local address, our
        // port — is a request loop with nothing legitimate behind it, whether
        // or not the address class would otherwise pass.
        const ownPort = clientSocket.server?.address?.()?.port;
        const refusedAfter = forwardRefusal(host, up.remoteAddress, clientSocket)
          || (up.remotePort === ownPort && up.localAddress === up.remoteAddress ? 'that is this proxy\'s own listener' : null);
        if (refusedAfter) {
          log(`[TeamClaude] CONNECT ${host}:${port} refused: ${refusedAfter}`);
          teardown('403 Forbidden');
          return;
        }
        established = true;
        onEstablished?.();
        reply200Raw(clientSocket);
        if (head && head.length) up.write(head);
        up.pipe(clientSocket); clientSocket.pipe(up);
      });
      up.on('error', (/** @type {CodedError} */ err) => {
        if (err.code === FORBIDDEN_FORWARD) {
          log(`[TeamClaude] CONNECT ${host}:${port} refused: ${err.message}`);
          teardown('403 Forbidden');
          return;
        }
        if (!established) log(`[TeamClaude] tunnel ${host}:${port} failed: ${describeConnectError(err)}`);
        teardown('502 Bad Gateway');
      });
      // A FIN before the tunnel is live (no preceding 'error') is still a failed
      // dial from the client's view — surface a 502 rather than a silent drop.
      up.on('close', () => teardown('502 Bad Gateway'));
      clientSocket.on('close', () => teardown()); // client gone: nothing to write
      up.setTimeout(30_000, () => teardown('504 Gateway Timeout')); // bound a stalled connect/idle tunnel
    };

    if (mode === 'tunnel') {
      tunnel();
      return;
    }

    if (mode === 'test') {
      // The built-in test host is answered locally, never forwarded upstream.
      ensureLeaf().then(({ key, cert }) => {
        reply200Raw(clientSocket);
        serveTest(termClaude(clientSocket, head, key, cert, ['http/1.1']));
      }).catch((err) => { log(`[TeamClaude] MITM ${host}: ${err.message}`); reply502Raw(clientSocket); clientSocket.destroy(); });
      return;
    }

    // rewrite: terminate the tunnel and forward each request with buffering +
    // retry. Reply 200, hand the raw socket (ClientHello and all) to the h2/h1
    // server, which does TLS + protocol negotiation itself. If the terminating
    // server can't be minted (cert/disk/TLS-init failure) we haven't replied yet
    // — send a 502 so the client sees a real proxy error instead of "Proxy
    // connection ended before receiving CONNECT response".
    // Pin resolution is deliberately confined to `rewrite`. Clients send
    // Proxy-Authorization on EVERY CONNECT, including blind-tunneled third-party
    // hosts, where an account pin is meaningless — rejecting there would take
    // down unrelated traffic over a typo meant for Anthropic.
    const { pin, pins, error } = resolveConnectPin(req, accountManager, config.proxy);
    if (error) {
      log(`[TeamClaude] CONNECT ${host}: ${error}`);
      try {
        clientSocket.write(`HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="teamclaude"\r\nConnection: close\r\n\r\n`);
      } catch { /* client already gone */ }
      clientSocket.destroy();
      return;
    }

    const intercept = () => getServer(pin || '', auth.client).then((srv) => {
      reply200Raw(clientSocket);
      if (head && head.length) clientSocket.unshift(head);
      // An http.Server accepts its sockets half-open; the server taking this one
      // over never ends its side. Left so, a client that exits while an h2
      // response waits on it goes unnoticed: no 'close' reaches the response,
      // and the upstream socket stays open with its unread data in the kernel.
      clientSocket.allowHalfOpen = false;
      srv.emit('connection', clientSocket);
    }).catch((err) => { log(`[TeamClaude] MITM ${host}: ${err.message}`); reply502Raw(clientSocket); clientSocket.destroy(); });

    // hostMode reads the accounts live, so a reload that adds the first Codex
    // account makes chatgpt.com an intercepted host at once. The leaf is read
    // at the first intercepted CONNECT, for the hosts the accounts needed when
    // the proxy started (a stored chain that names more is reused), and every
    // terminating server presents that one leaf. A leaf naming another host
    // would come with a new CA (its key is never kept, see ensureCerts), which
    // every client launched before it refuses. So a host off that list is
    // terminated only if the leaf names it, since the client's handshake would
    // fail on the name. If it does not, or the leaf cannot be loaded at all,
    // an unpinned CONNECT is tunnelled until a restart renews the chain, or,
    // when the leaf could not be loaded, until it can be; the client runs on
    // its own login, with nothing pooled or booked. A CONNECT whose pin names
    // an account of the host's provider, or an API key with an upstream of its
    // own, is refused, with 503 since this proxy cannot serve it until then:
    // that pin asks for accounts of the pool, and a tunnel would drop it
    // unsaid. Any other pin is tunnelled, as it was before the account was
    // added, because the pool does not serve that pin on this host: another
    // provider's subscription, or a plain API key (no upstream of its own),
    // such as the one `teamclaude login --api` writes. TC_ACCT rides
    // HTTPS_PROXY into whatever a session starts. Which pin is refused is
    // decided now, on the accounts resolveConnectPin resolved it to, before
    // ensureLeaf() is called: a reload while the leaf loads can remove or
    // rename the pinned account, and the pin, resolved again after it, would
    // name nothing and be tunnelled. A CONNECT already waiting keeps its 503
    // even when that reload removes every account of the provider; the next
    // one is tunnelled, since the host is no longer intercepted. Decided
    // before a terminating server is built, too, so a refusal builds none.
    if (leafHosts && !leafHosts.includes(host)) {
      const provider = providerForHost(host);
      const pinWantsPool = pins.some((i) => {
        const account = accountManager.accounts[i];
        return providerOf(account) === provider || (!isSubscriptionAccount(account) && !!account?.upstream);
      });
      ensureLeaf()
        .then(({ cert }) => ({ named: leafDnsNames(cert).includes(host), until: ', until the proxy restarts', why: 'the certificate this proxy presents does not name it' }))
        .catch((err) => ({ named: false, until: '', why: `this proxy's certificate could not be loaded (${safeLine(err?.message || err, 160)})` }))
        .then(({ named, until, why }) => {
          if (named) return intercept();
          if (pinWantsPool) {
            log(`[TeamClaude] CONNECT ${host} refused for pin ${redactToken(pin)}: it arrived naming an account of that host's provider or an API key with an upstream of its own, and ${why}; a tunnel would serve the pin outside the pool`);
            refuseRaw(clientSocket, '503 Service Unavailable');
            return;
          }
          // Said once the tunnel is up, so a dial the destination policy refuses
          // is not reported as a tunnel.
          tunnel(() => {
            const key = `${host}\u0000${why}`;
            if (unnamedReported.has(key)) return;
            unnamedReported.add(key);
            log(`[TeamClaude] MITM: tunnelling ${host} untouched, on the client's own login${until}: it arrived while an account added since the proxy started needed that host, and ${why}`);
          });
        })
        .catch((err) => { log(`[TeamClaude] MITM ${host}: ${err?.message || err}`); reply502Raw(clientSocket); clientSocket.destroy(); });
      return;
    }
    intercept();
  };
}

// The Basic username from a CONNECT's `Proxy-Authorization`, or null. This is
// the only pin channel expressible in an HTTPS_PROXY URL, which is what
// `teamclaude run` has to work with in MITM mode (there is no request path to
// carry a `/tc-acct/` prefix — inside the tunnel the path is the real upstream
// one). Clients send this preemptively on every CONNECT.
export function connectPinToken(req) {
  const header = (req?.headers?.['proxy-authorization'] || '').trim();
  if (!header.toLowerCase().startsWith('basic ')) return null;
  const dec = Buffer.from(header.slice('basic '.length).trim(), 'base64').toString('utf8'); // "user:pass"
  const colon = dec.indexOf(':');
  return (colon >= 0 ? dec.slice(0, colon) : dec) || null;
}

/**
 * Resolve the account pin on a CONNECT, or a rejection reason.
 *
 * The username slot is overloaded: the documented remote form is
 * `--proxy http://<key>@host:port`, where it holds the proxy apiKey, not an
 * account. So the key wins over any account of the same name — an operator who
 * names an account after their proxy key gets auth, not a surprise pin.
 *
 * An unrecognized username is an ERROR rather than a silently ignored pin: a
 * typo'd account name that quietly served from the wrong account is exactly the
 * failure mode this feature exists to remove. The same holds for every name of
 * a pin that lists several accounts in order (`a,b`, see resolvePinList); the
 * pin is passed on as written and resolved again per request.
 *
 * `pins` is what the pin resolved to here, the indices of the accounts it names
 * in order (none without a pin), so that what the CONNECT itself decides rests
 * on the same resolution as its 407.
 *
 * @returns {{pin: string|null, pins: number[], error: string|null}}
 */
export function resolveConnectPin(req, accountManager, proxyConfig) {
  // Historically this took the bare apiKey string; accept both so existing
  // callers/tests keep working while the handler passes the full proxy config
  // (needed to recognize clientKeys entries in the username slot).
  const proxy = typeof proxyConfig === 'string' ? { apiKey: proxyConfig } : proxyConfig;
  const token = connectPinToken(req);
  if (!token) return { pin: null, pins: [], error: null };
  if (resolveClientAuth(proxy, token).ok && (proxy?.apiKey || proxy?.clientKeys?.length)) {
    return { pin: null, pins: [], error: null };
  }
  const pins = resolvePinList(accountManager, token);
  if (pins == null) {
    return { pin: null, pins: [], error: `Unknown account pin ${redactToken(token)}` };
  }
  return { pin: token, pins, error: null };
}

// An unrecognized CONNECT username reaches the log, and it is not necessarily a
// typo'd account name: HTTPS_PROXY=http://<secret>@host:port is the documented
// remote form, so a wrong key — or some other tool's credential inherited from
// the environment — would be written out verbatim. Enough to spot the typo
// (first two characters, length), stripped of anything that could forge a log
// line, and never the whole value.
function redactToken(token) {
  const s = String(token);
  return `"${safeLine(s.slice(0, 2), 2)}…" (${s.length} chars)`;
}

/**
 * Authorize a CONNECT and resolve which client identity it carries — the
 * CONNECT-side counterpart of server.js's resolveClientAuth, sharing its
 * semantics: no keys configured → open; loopback exempt (both unattributed);
 * otherwise the proxy apiKey or a clientKeys entry must be presented via
 * `Proxy-Authorization` (Bearer <key>, or Basic where the key is the username
 * or password — so `--proxy http://<key>@host:port` works).
 * Returns { ok, client }.
 */
export function resolveConnectAuth(req, socket, proxyConfig) {
  const hasKeys = !!(proxyConfig?.apiKey || (Array.isArray(proxyConfig?.clientKeys) && proxyConfig.clientKeys.length));
  if (!hasKeys) return { ok: true, client: null };
  const m = /^\s*(basic|bearer)\s+(.+?)\s*$/i.exec(req?.headers?.['proxy-authorization'] || '');
  let auth = { ok: false, client: null };
  if (m) {
    let presented = m[2];
    if (m[1].toLowerCase() === 'basic') {
      const dec = Buffer.from(m[2], 'base64').toString('utf8'); // "user:pass"
      const i = dec.indexOf(':');
      const user = i >= 0 ? dec.slice(0, i) : dec;
      const pass = i >= 0 ? dec.slice(i + 1) : '';
      // Try both slots: the documented remote form carries the key in either.
      auth = resolveClientAuth(proxyConfig, pass || user);
      if (!auth.ok && pass && user) auth = resolveClientAuth(proxyConfig, user);
    } else {
      auth = resolveClientAuth(proxyConfig, presented);
    }
  }
  // Loopback is exempt from the key requirement, but a valid key it DID present
  // still names it (matching the HTTP gate, where a local caller with a client
  // key is attributed like any other). Same exemption as the other two gates,
  // so a forwarded request or `trustLoopback: false` closes it here too.
  if (!auth.ok && loopbackExempt(req?.headers, socket?.remoteAddress, proxyConfig)) return { ok: true, client: null };
  return auth;
}

// Boolean back-compat wrapper (pre-clientKeys signature). Exported for tests.
export function connectAuthorized(req, socket, proxyApiKey) {
  return resolveConnectAuth(req, socket, { apiKey: proxyApiKey }).ok;
}

function reply200Raw(sock) { sock.write('HTTP/1.1 200 Connection Established\r\n\r\n'); }
function reply502Raw(sock) { refuseRaw(sock, '502 Bad Gateway'); }
// Answer a CONNECT with a final status line and close — the client never gets a tunnel.
function refuseRaw(sock, statusLine) {
  try { sock.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`); } catch { /* client already gone */ }
  sock.destroy();
}

// How long a client has to complete the TLS handshake on a locally-terminated
// tunnel, and how long the test host waits for a request. A raw TLSSocket has no
// handshakeTimeout of its own, so a client that CONNECTs and then sends nothing
// held a socket (and the tunnel behind it) open for ever.
const HANDSHAKE_TIMEOUT_MS = 30_000;

function termClaude(clientSocket, head, key, cert, alpn) {
  if (head && head.length) clientSocket.unshift(head);
  const t = new tls.TLSSocket(clientSocket, { isServer: true, key, cert, ALPNProtocols: alpn });
  t.on('error', () => t.destroy());
  // Scoped to the handshake only: an idle timer on a live session would cut a
  // long-lived connection that is legitimately quiet. Cleared on 'secure'.
  const timer = setTimeout(() => t.destroy(), HANDSHAKE_TIMEOUT_MS);
  t.once('secure', () => clearTimeout(timer));
  t.once('close', () => clearTimeout(timer));
  return t;
}

// Answer the built-in test host locally over h1 with a canned JSON response.
function serveTest(tlsSock) {
  // One request, one response: a peer that never sends the request is done.
  tlsSock.setTimeout(HANDSHAKE_TIMEOUT_MS, () => tlsSock.destroy());
  let buf = Buffer.alloc(0);
  const onData = (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    const idx = buf.indexOf('\r\n\r\n');
    if (idx < 0) { if (buf.length > 65536) tlsSock.destroy(); return; }
    tlsSock.removeListener('data', onData);
    const reqLine = buf.subarray(0, buf.indexOf('\r\n')).toString('latin1');
    const path = reqLine.split(' ')[1] || '/';
    const body = JSON.stringify({ teamclaude: 'mitm-proxy-ok', host: TEST_HOST, path });
    tlsSock.end(
      `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
    );
  };
  tlsSock.on('data', onData);
  tlsSock.on('error', () => tlsSock.destroy());
}
