import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isSameOriginControlRequest } from '../src/server.js';

function request(headers = {}, { encrypted = false, localAddress = '127.0.0.1', localPort } = {}) {
  const socket = { encrypted, localAddress };
  if (localPort !== undefined) socket.localPort = localPort;
  return { headers, socket };
}

test('keeps headerless CLI and approved fetch-metadata requests allowed', () => {
  assert.equal(isSameOriginControlRequest(request()), true);
  assert.equal(isSameOriginControlRequest(request({ 'sec-fetch-site': 'same-origin' })), true);
  assert.equal(isSameOriginControlRequest(request({ 'sec-fetch-site': 'none' })), true);
});

test('accepts an exact LAN Origin when Host names the socket local address', () => {
  const headers = { origin: 'http://192.168.2.46:3460', host: '192.168.2.46:3460' };
  assert.equal(isSameOriginControlRequest(request(headers, { localAddress: '192.168.2.46', localPort: 3460 })), true);
  assert.equal(isSameOriginControlRequest(request(headers, { localAddress: '192.168.2.47', localPort: 3460 })), false);
  assert.equal(isSameOriginControlRequest(request(headers, { localAddress: '192.168.2.46', localPort: 9999 })), false);
});

test('accepts an exact HTTPS Origin on a TLS socket and configured bind name', () => {
  const headers = { origin: 'https://proxy.example.com', host: 'proxy.example.com' };
  assert.equal(isSameOriginControlRequest(request(headers, { encrypted: true, localPort: 443 }), { boundHost: 'proxy.example.com' }), true);
  assert.equal(isSameOriginControlRequest(request(headers, { localPort: 443 }), { boundHost: 'proxy.example.com' }), false);
});

test('rejects a different Origin hostname, port, or scheme', () => {
  for (const origin of [
    'http://attacker.example:3460',
    'http://192.168.2.46:9999',
    'https://192.168.2.46:3460',
  ]) {
    const req = request(
      { origin, host: '192.168.2.46:3460' },
      { localAddress: '192.168.2.46', localPort: 3460 },
    );
    assert.equal(isSameOriginControlRequest(req), false);
  }
});

test('rejects malformed, opaque, userinfo, and non-HTTP Origins', () => {
  for (const origin of [
    'null',
    'not a URL',
    'http://user@192.168.2.46:3460',
    'file://192.168.2.46:3460',
    'http://192.168.2.46:3460/unexpected-path',
  ]) {
    const req = request(
      { origin, host: '192.168.2.46:3460' },
      { localAddress: '192.168.2.46', localPort: 3460 },
    );
    assert.equal(isSameOriginControlRequest(req), false);
  }
});

test('requires a request authority for the Origin fallback', () => {
  assert.equal(isSameOriginControlRequest(request({ origin: 'http://192.168.2.46:3460' })), false);
  assert.equal(isSameOriginControlRequest(request({
    origin: 'http://192.168.2.46:3460',
    ':authority': '192.168.2.46:3460',
  }, { localAddress: '192.168.2.46', localPort: 3460 })), true);
});

test('explicit cross-site metadata still wins over a matching Origin', () => {
  const req = request({
    'sec-fetch-site': 'cross-site',
    origin: 'http://192.168.2.46:3460',
    host: '192.168.2.46:3460',
  }, { localAddress: '192.168.2.46', localPort: 3460 });
  assert.equal(isSameOriginControlRequest(req), false);
});

test('does not trust forwarded headers to invent a same-origin match', () => {
  const req = request({
    origin: 'https://192.168.2.46:3460',
    host: '192.168.2.46:3460',
    'x-forwarded-proto': 'https',
    forwarded: 'proto=https;host=192.168.2.46:3460',
  }, { localAddress: '192.168.2.46', localPort: 3460 });
  assert.equal(isSameOriginControlRequest(req), false);
});

test('rejects a rebound name even when Origin and Host match exactly', () => {
  const req = request({
    origin: 'http://attacker.example:3460',
    host: 'attacker.example:3460',
  }, { localAddress: '127.0.0.1', localPort: 3460 });
  assert.equal(isSameOriginControlRequest(req), false);
});

test('compares default ports by origin rather than by their spelling', () => {
  const req = request({
    origin: 'http://127.0.0.1',
    host: '127.0.0.1:80',
  }, { localPort: 80 });
  assert.equal(isSameOriginControlRequest(req), true);
});
