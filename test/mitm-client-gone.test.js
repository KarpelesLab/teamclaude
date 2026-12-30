import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import tls from 'node:tls';
import { once } from 'node:events';
import { generateCertChain } from '../src/x509.js';
import { createConnectHandler } from '../src/mitm.js';
import { AccountManager } from '../src/account-manager.js';
import { allowLoopbackForward } from '../src/forward-target.js';
import { setUpstreamProxy, resolveUpstreamProxy, resetUpstreamProxy } from '../src/upstream-proxy.js';

// A client that exits while a response is held back by its flow control must
// take the upstream request with it. Inside the MITM tunnel it did not over
// HTTP/2: the socket came from an http.Server, which accepts half-open, so the
// client's FIN ended nothing. The upstream socket then stayed open, unread, for
// the life of the proxy, and enough of them use up the kernel's socket buffers.

test.beforeEach(() => setUpstreamProxy(resolveUpstreamProxy({ upstreamProxy: false }, {})));
test.afterEach(() => resetUpstreamProxy());

/** @returns {Promise<number>} */
const listen = (/** @type {net.Server} */ server) => new Promise(resolve => {
  server.listen(0, '127.0.0.1', () => resolve(/** @type {net.AddressInfo} */ (server.address()).port));
});

/** A TLS connection to `target` through the proxy's CONNECT, and the socket under it. */
async function connectThrough(/** @type {number} */ proxyPort, /** @type {string} */ target, /** @type {string} */ ca, /** @type {string} */ alpn, /** @type {AbortSignal} */ signal) {
  const raw = net.connect(proxyPort, '127.0.0.1');
  raw.on('error', () => {});
  signal.addEventListener('abort', () => raw.destroy(), { once: true });
  raw.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
  const [reply] = await once(raw, 'data', { signal });
  assert.match(String(reply), /^HTTP\/1\.1 200 /);
  const secure = tls.connect({ socket: raw, servername: 'localhost', ca: [ca], ALPNProtocols: [alpn] });
  secure.on('error', () => {});
  await once(secure, 'secureConnect', { signal });
  assert.equal(secure.alpnProtocol, alpn);
  return { raw, secure };
}

const BODY = JSON.stringify({ model: 'claude-test', stream: true, messages: [] });

for (const alpn of ['h2', 'http/1.1']) {
  test(`a client that exits mid-response over ${alpn} releases the upstream request`, async (t) => {
    const { caCertPem, leafCertPem, leafKeyPem } = generateCertChain('localhost');
    // An answer without end, so the relay is always waiting on the client.
    const upstream = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const event = `: ${'x'.repeat(65536)}\n\n`;
      const fill = () => { while (!res.destroyed && res.write(event)); };
      res.on('drain', fill);
      fill();
    });
    const proxy = http.createServer();
    // The proxy's own list drops a socket once 'connect' has it.
    /** @type {net.Socket[]} */
    const accepted = [];
    proxy.on('connection', socket => { accepted.push(socket); });
    t.after(() => {
      for (const socket of accepted) socket.destroy();
      for (const server of [proxy, upstream]) { server.closeAllConnections(); server.close(); }
    });
    const target = `127.0.0.1:${await listen(upstream)}`;
    const accounts = [{ name: 'a', type: 'apikey', apiKey: 'sk-test' }];
    proxy.on('connect', createConnectHandler({
      config: { upstream: `http://${target}`, accounts },
      accountManager: new AccountManager(accounts, 0.98),
      ensureLeaf: async () => ({ key: leafKeyPem, cert: leafCertPem }),
      log: () => {},
    }));
    allowLoopbackForward(proxy);

    const { raw, secure } = await connectThrough(await listen(proxy), target, caCertPem, alpn, t.signal);
    const asked = once(upstream, 'request', { signal: t.signal });
    if (alpn === 'h2') {
      const session = http2.connect(`https://${target}`, { createConnection: () => secure, settings: { initialWindowSize: 0 } });
      session.on('error', () => {});
      const stream = session.request({ ':method': 'POST', ':path': '/v1/messages', 'content-type': 'application/json' });
      stream.on('error', () => {});
      stream.end(BODY);
      // With no window, the head arrives and no body can follow. The ping comes
      // back behind all that was sent: with nothing left unread on the socket,
      // closing it sends a FIN and not a reset, which the proxy would notice
      // either way.
      await once(stream, 'response', { signal: t.signal });
      await new Promise(resolve => { session.ping(resolve); });
    } else {
      secure.write(`POST /v1/messages HTTP/1.1\r\nHost: ${target}\r\ncontent-type: application/json\r\ncontent-length: ${BODY.length}\r\n\r\n${BODY}`);
      await once(secure, 'readable', { signal: t.signal });
    }
    const [, answer] = await asked;
    const released = once(answer, 'close', { signal: t.signal });
    raw.destroy();
    await released; // hangs, until the runner's timeout, if the client's exit goes unnoticed
  });
}
