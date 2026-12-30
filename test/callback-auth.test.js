import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  approvalUrl, callbackBase, callbackClientId, CALLBACK_CLIENT_ID, loginCallback, pkcePair, pkceChallenge, refreshCallbackToken,
  getCallbackAuthPath, loadCallbackToken, saveCallbackToken, clearCallbackToken,
  CALLBACK_PHISHING_WARNING, callbackCall, callbackApi, callbackWhoami, logoutCallback, callbackTokenLapsed,
  saveCallbackTokenIn, callbackSessionEpoch,
} from '../src/callback-auth.js';

// Sign-in to callback.net: an authorization-code flow with PKCE whose
// redirect_uri is `showcode:`. The client prints a URL carrying the S256
// challenge; callback.net shows the code once the user approves; the user pastes
// it; the code and the verifier buy a token. Everything here runs against a
// stand-in for the platform that speaks its real shapes: the `{ result, data }`
// envelope, a BARE token document from the form-posted OAuth2:token, bare
// OpenID claims from OAuth2:me, and `invalid_request_token` / `token_expired`
// for an access token that has lapsed. "Opening" the approval URL against the
// stand-in is approving it: it answers with the code it would show.

const CLIENT = 'oaap-test00-aaaa-bbbb-cccc-dddddddd';
const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

/**
 * The stand-in API. `state` is the test's to read and to steer: `access` is the
 * access token the API currently honours, `refresh` the refresh token it
 * accepts. `codes` maps each code the approval page has shown to the request
 * that page was opened with; a code is good once.
 */
async function mockApi(t, overrides = {}) {
  const state = {
    access: 'at-1', refresh: 'rt-1', nextAccess: 2, nextCode: 1, codes: new Map(),
    seen: [], revoked: [], refuseRefresh: false, tokenReply: null,
    ...overrides,
  };
  const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const oauthError = (res, error, description) => json(res, 400, { result: 'error', code: 400, token: `error_${error}`, error: description });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/_rest/OAuth2:auth') {
      // The approval page, approved: it shows the code, bound to what the URL asked.
      const q = Object.fromEntries(url.searchParams);
      if (q.client_id !== CLIENT) return oauthError(res, 'invalid_client_id', 'Invalid value for client_id');
      const code = `code-${state.nextCode++}`;
      state.codes.set(code, q);
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end(code);
    }
    const path = url.pathname.replace('/_special/rest/', '');
    const raw = await readBody(req);
    const auth = req.headers.authorization || null;
    state.seen.push({ method: req.method, path, auth, raw, type: req.headers['content-type'] || null, rest: req.headers['sec-rest-http'] || null });

    if (path === 'OAuth2:token') {
      const form = Object.fromEntries(new URLSearchParams(raw));
      if (form.client_id !== CLIENT) return oauthError(res, 'invalid_client_id', 'Invalid value for client_id on field client_id');
      if (form.grant_type === 'authorization_code') {
        const shown = state.codes.get(form.code);
        if (!shown) return oauthError(res, 'invalid_grant', 'Invalid grant');
        state.codes.delete(form.code);
        if (form.redirect_uri !== 'showcode:' || shown.redirect_uri !== 'showcode:') return oauthError(res, 'invalid_grant', 'redirect_uri mismatch');
        if (shown.code_challenge_method !== 'S256' || typeof form.code_verifier !== 'string'
          || createHash('sha256').update(form.code_verifier).digest('base64url') !== shown.code_challenge) {
          return oauthError(res, 'invalid_grant', 'PKCE verification failed');
        }
        return json(res, 200, state.tokenReply ?? { access_token: state.access, refresh_token: state.refresh, token_type: 'Bearer', expires_in: 3600 });
      }
      if (form.grant_type === 'refresh_token' && form.refresh_token === state.refresh && !state.refuseRefresh) {
        state.access = `at-${state.nextAccess++}`;
        // No refresh_token restated: the old one stays good.
        return json(res, 200, { access_token: state.access, token_type: 'Bearer', expires_in: 3600 });
      }
      return oauthError(res, 'invalid_grant', 'Invalid grant');
    }
    if (path === 'OAuth2:me') {
      if (!auth) return json(res, 403, { result: 'redirect', code: 403, exception: 'Exception\\Login', error: 'Identification required to access private API', redirect_url: '/login' });
      if (auth !== `Bearer ${state.access}`) return json(res, 401, { result: 'error', code: 401, token: 'invalid_request_token', extra: 'token_expired', error: 'The access token has expired' });
      // OpenID claims, no envelope — the shape the live endpoint answers with.
      return json(res, 200, { iss: 'https://x', sub: 'oaur-1', aud: [CLIENT], exp: 1, iat: 0, email: 'someone@example.com', name: 'Some\x1b[2JOne' });
    }
    if (path === 'User/Credential/c1:lock') {
      // Not every endpoint says token_expired: this one, given a lapsed token,
      // answers the way the live :lock does.
      if (auth !== `Bearer ${state.access}`) return json(res, 403, { result: 'error', code: 403, token: 'error_access_denied', error: 'Access denied' });
      return json(res, 200, { result: 'success', data: { User_Credential__: 'c1' } });
    }
    if (path === 'User/@') {
      return json(res, 403, { result: 'error', code: 403, token: 'error_access_denied', error: 'Access denied to this API, missing appropriate scope' });
    }
    if (path === 'OAuth2:revoke') {
      state.revoked.push(JSON.parse(raw).token);
      return json(res, 200, { result: 'success', data: true });
    }
    return json(res, 404, { result: 'error', code: 404, token: 'error_not_found', error: 'Not Found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return { state, base: `http://127.0.0.1:${server.address().port}` };
}

// The token file sits beside the config, so each test that touches it gets a
// config path of its own.
async function tempConfig(t) {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-callback-'));
  const prev = { c: process.env.TEAMCLAUDE_CONFIG, r: process.env.TEAMROUTER_CONFIG };
  delete process.env.TEAMROUTER_CONFIG;
  process.env.TEAMCLAUDE_CONFIG = join(dir, 'config.json');
  t.after(async () => {
    if (prev.c === undefined) delete process.env.TEAMCLAUDE_CONFIG; else process.env.TEAMCLAUDE_CONFIG = prev.c;
    if (prev.r !== undefined) process.env.TEAMROUTER_CONFIG = prev.r;
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

/** Approve a sign-in URL the way the user would, and read the code it shows. */
async function approve(url) {
  const res = await fetch(url);
  assert.equal(res.status, 200, `approving ${url}`);
  return res.text();
}

// ── the pieces ───────────────────────────────────────────────

test('the approval URL is the API\'s own, asks for showcode:, and carries the S256 challenge', () => {
  const base = 'https://www.callback.net';
  const { verifier, challenge } = pkcePair();
  // 32 random bytes, base64url without padding; the challenge is its SHA-256.
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(challenge, createHash('sha256').update(verifier).digest('base64url'));
  assert.equal(pkceChallenge(verifier), challenge);
  assert.notEqual(pkcePair().verifier, verifier, 'a fresh verifier each time');

  const u = new URL(approvalUrl(base, CLIENT, challenge));
  assert.equal(u.origin, base);
  assert.equal(u.pathname, '/_rest/OAuth2:auth');
  assert.deepEqual(Object.fromEntries(u.searchParams), {
    response_type: 'code', client_id: CLIENT, redirect_uri: 'showcode:', scope: 'profile user_credentials',
    code_challenge: challenge, code_challenge_method: 'S256',
  });
});

test('the API origin can only be overridden to https, or to plain http on this machine', () => {
  const at = (v) => callbackBase(v === undefined ? {} : { TEAMCLAUDE_CALLBACK_API_BASE: v });
  assert.equal(at(undefined), 'https://www.callback.net');
  assert.equal(at('https://staging.example.net/'), 'https://staging.example.net');
  assert.equal(at('http://127.0.0.1:8080'), 'http://127.0.0.1:8080');
  // An override that is set but not acceptable is refused, never replaced by the
  // default: that would send this install's token to a host it was not meant for.
  assert.throws(() => at('http://staging.example.net'), /CALLBACK_API_BASE.*must be https/);
  assert.throws(() => at('not a url'), /CALLBACK_API_BASE/);
  // The new prefix wins, as for every other variable.
  assert.equal(callbackBase({ TEAMROUTER_CALLBACK_API_BASE: 'https://a.example', TEAMCLAUDE_CALLBACK_API_BASE: 'https://b.example' }), 'https://a.example');
});

test('the client id is the built-in one unless the environment names another', () => {
  assert.equal(callbackClientId({}), CALLBACK_CLIENT_ID);
  assert.match(CALLBACK_CLIENT_ID, /^oaap-[a-z0-9-]+$/);
  assert.equal(callbackClientId({ TEAMCLAUDE_CALLBACK_CLIENT_ID: ' oaap-other ' }), 'oaap-other');
});

// ── signing in ───────────────────────────────────────────────

test('sign-in shows the URL, takes the pasted code, and trades it with the verifier for a token', async (t) => {
  const api = await mockApi(t);
  const urls = [];
  const token = await loginCallback({
    clientId: CLIENT, base: api.base, now: () => 1_000_000,
    onUrl: (url) => urls.push(url),
    // Pasted with the stray whitespace a terminal paste brings along.
    readCode: async () => `  ${await approve(urls[0])}\n`,
  });
  assert.equal(urls.length, 1);
  const shown = new URL(urls[0]);
  assert.equal(`${shown.origin}${shown.pathname}`, `${api.base}/_rest/OAuth2:auth`);
  assert.equal(shown.searchParams.get('redirect_uri'), 'showcode:');
  assert.equal(shown.searchParams.get('code_challenge_method'), 'S256');
  // Stamped with when it was signed in, which tells this sign-in from the next.
  assert.deepEqual(token, { access_token: 'at-1', refresh_token: 'rt-1', token_type: 'Bearer', expires_in: 3600, client_id: CLIENT, obtained_at: 1_000_000, signed_in_at: 1_000_000 });

  // One call: the exchange, a form post naming showcode: and the verifier that
  // hashes to the challenge the URL carried.
  assert.deepEqual(api.state.seen.map((s) => s.path), ['OAuth2:token']);
  const exchange = api.state.seen[0];
  assert.equal(exchange.type, 'application/x-www-form-urlencoded');
  const { code_verifier: verifier, ...form } = Object.fromEntries(new URLSearchParams(exchange.raw));
  assert.deepEqual(form, { client_id: CLIENT, grant_type: 'authorization_code', code: 'code-1', redirect_uri: 'showcode:' });
  assert.equal(pkceChallenge(verifier), shown.searchParams.get('code_challenge'));
  assert.ok(api.state.seen.every((s) => s.auth === null), 'nothing is sent as anyone before the token exists');
});

test('a code shown for someone else\'s sign-in is refused: it does not match this verifier', async (t) => {
  const api = await mockApi(t);
  // The phisher's sign-in: their URL, approved by the victim, and the code it showed.
  const theirs = pkcePair();
  const stolen = await approve(approvalUrl(api.base, CLIENT, theirs.challenge));
  await assert.rejects(
    loginCallback({ clientId: CLIENT, base: api.base, readCode: async () => stolen }),
    (err) => err.token === 'error_invalid_grant' && /PKCE/.test(err.message),
  );
  // And an exchange that leaves the verifier out is refused too.
  let url = '';
  const noVerifier = (target, init) => {
    const form = new URLSearchParams(init.body);
    form.delete('code_verifier');
    return fetch(target, { ...init, body: form.toString() });
  };
  await assert.rejects(
    loginCallback({ clientId: CLIENT, base: api.base, fetchImpl: noVerifier, onUrl: (u) => { url = u; }, readCode: () => approve(url) }),
    (err) => err.token === 'error_invalid_grant' && /PKCE/.test(err.message),
  );
});

test('an empty pasted code is an error, and nothing is exchanged', async (t) => {
  const api = await mockApi(t);
  for (const pasted of ['', '   \n', undefined]) {
    await assert.rejects(loginCallback({ clientId: CLIENT, base: api.base, readCode: async () => pasted }), /no authorization code was entered/);
  }
  assert.deepEqual(api.state.seen, []);
});

test('a reply that is not what the flow expects is an error, never a token', async (t) => {
  const api = await mockApi(t, { tokenReply: { token_type: 'Bearer' } });
  let url = '';
  await assert.rejects(
    loginCallback({ clientId: CLIENT, base: api.base, onUrl: (u) => { url = u; }, readCode: () => approve(url) }),
    /without an access token/,
  );
  await assert.rejects(loginCallback({ clientId: 'oaap-nope', base: api.base, readCode: async () => 'code-1' }), (err) => {
    assert.equal(err.token, 'error_invalid_client_id');
    assert.equal(err.code, 400);
    return true;
  });
  await assert.rejects(loginCallback({ clientId: '', base: api.base }), /no callback\.net client id/);
});

// ── the stored token ─────────────────────────────────────────

test('the token is kept beside the config, private, and a damaged file reads as signed out', async (t) => {
  const dir = await tempConfig(t);
  assert.equal(getCallbackAuthPath(), join(dir, 'config.callback.json'));
  assert.equal(await loadCallbackToken(), null);

  const token = { access_token: 'at-1', refresh_token: 'rt-1', client_id: CLIENT, obtained_at: 1 };
  await saveCallbackToken(token);
  assert.deepEqual(await loadCallbackToken(), token);
  if (process.platform !== 'win32') assert.equal((await stat(getCallbackAuthPath())).mode & 0o777, 0o600);

  for (const damaged of ['', '{not json', '[]', '{"access_token":""}', '{"refresh_token":"rt-1"}']) {
    await writeFile(getCallbackAuthPath(), damaged);
    assert.equal(await loadCallbackToken(), null, JSON.stringify(damaged));
  }
  await clearCallbackToken();
  await clearCallbackToken(); // nothing there: still not an error
  await assert.rejects(stat(getCallbackAuthPath()), { code: 'ENOENT' });
});

// ── using it ─────────────────────────────────────────────────

test('an expired access token is renewed once, saved, and the call repeated', async (t) => {
  await tempConfig(t);
  const api = await mockApi(t, { access: 'at-current' });
  await saveCallbackToken({ access_token: 'at-stale', refresh_token: 'rt-1', client_id: CLIENT, obtained_at: 1, signed_in_at: 1 });

  const me = await callbackWhoami({ base: api.base, now: () => 5 });
  // The display name carried a terminal escape; it does not reach the caller.
  assert.deepEqual(me, { id: 'oaur-1', email: 'someone@example.com', name: 'Some One' });
  assert.deepEqual(api.state.seen.map((s) => [s.path, s.auth]), [
    ['OAuth2:me', 'Bearer at-stale'],
    ['OAuth2:token', null],
    ['OAuth2:me', 'Bearer at-2'],
  ]);
  // The refresh token was not restated by the server and is kept, and so is
  // the sign-in it renews.
  assert.deepEqual(await loadCallbackToken(), { access_token: 'at-2', refresh_token: 'rt-1', token_type: 'Bearer', expires_in: 3600, client_id: CLIENT, obtained_at: 5, signed_in_at: 1 });
});

test('a token near the end of its stated lifetime is renewed before the call, not after a refusal', async (t) => {
  await tempConfig(t);
  const api = await mockApi(t, { access: 'at-1' });
  const HOUR = 3600 * 1000;
  // Still honoured, but two minutes or less from the end of its hour.
  await saveCallbackToken({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600, client_id: CLIENT, obtained_at: 0 });
  await callbackCall('POST', 'User/Credential/c1:lock', {}, { base: api.base, now: () => HOUR - 60_000 });
  assert.deepEqual(api.state.seen.map((s) => [s.path, s.auth]), [
    ['OAuth2:token', null],
    ['User/Credential/c1:lock', 'Bearer at-2'],
  ]);
  assert.equal((await loadCallbackToken()).obtained_at, HOUR - 60_000);

  // Well inside its lifetime: no renewal.
  api.state.seen.length = 0;
  await callbackCall('POST', 'User/Credential/c1:lock', {}, { base: api.base, now: () => HOUR });
  assert.deepEqual(api.state.seen.map((s) => s.path), ['User/Credential/c1:lock']);
});

test('a refusal within the token\'s stated lifetime is a refusal, not a lapse', async (t) => {
  await tempConfig(t);
  const api = await mockApi(t, { access: 'at-current' });
  await saveCallbackToken({ access_token: 'at-other', refresh_token: 'rt-1', expires_in: 3600, client_id: CLIENT, obtained_at: 0 });
  await assert.rejects(
    callbackCall('POST', 'User/Credential/c1:lock', {}, { base: api.base, now: () => 1000 }),
    (err) => err.token === 'error_access_denied' && !err.loginRequired,
  );
  assert.deepEqual(api.state.seen.map((s) => s.path), ['User/Credential/c1:lock']);
});

test('renewing ahead that cannot reach the server still makes the call; refused past its lifetime, it renews then', async (t) => {
  await tempConfig(t);
  const api = await mockApi(t, { access: 'at-current' });
  const HOUR = 3600 * 1000;
  let tokenCalls = 0;
  // OAuth2:token unreachable the first time only.
  const fetchImpl = (url, init) => {
    if (String(url).endsWith('OAuth2:token') && tokenCalls++ === 0) return Promise.reject(new TypeError('fetch failed'));
    return fetch(url, init);
  };
  await saveCallbackToken({ access_token: 'at-stale', refresh_token: 'rt-1', expires_in: 3600, client_id: CLIENT, obtained_at: 0 });
  await callbackCall('POST', 'User/Credential/c1:lock', {}, { base: api.base, fetchImpl, now: () => HOUR + 1 });
  assert.deepEqual(api.state.seen.map((s) => [s.path, s.auth]), [
    ['User/Credential/c1:lock', 'Bearer at-stale'],
    ['OAuth2:token', null],
    ['User/Credential/c1:lock', 'Bearer at-2'],
  ]);
  assert.equal((await loadCallbackToken()).access_token, 'at-2');

  // Refused ahead: the session is over, and the call is not made.
  api.state.seen.length = 0;
  api.state.refuseRefresh = true;
  await saveCallbackToken({ access_token: 'at-stale', refresh_token: 'rt-1', expires_in: 3600, client_id: CLIENT, obtained_at: 0 });
  await assert.rejects(callbackCall('POST', 'User/Credential/c1:lock', {}, { base: api.base, now: () => HOUR + 1 }), (err) => err.loginRequired === true);
  assert.deepEqual(api.state.seen.map((s) => s.path), ['OAuth2:token']);
});

test('calls that find the token lapsed together share one renewal', async (t) => {
  await tempConfig(t);
  const api = await mockApi(t, { access: 'at-1' });
  await saveCallbackToken({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600, client_id: CLIENT, obtained_at: 0 });
  const opts = { base: api.base, now: () => 3600 * 1000 };
  await Promise.all([1, 2, 3].map(() => callbackCall('POST', 'User/Credential/c1:lock', {}, opts)));
  assert.equal(api.state.seen.filter((s) => s.path === 'OAuth2:token').length, 1);
  assert.deepEqual(api.state.seen.filter((s) => s.path !== 'OAuth2:token').map((s) => s.auth), ['Bearer at-2', 'Bearer at-2', 'Bearer at-2']);
});

test('a token that states no lifetime is never taken as lapsed', () => {
  assert.equal(callbackTokenLapsed({ access_token: 'a', client_id: CLIENT, obtained_at: 0 }, 1e15), false);
  assert.equal(callbackTokenLapsed({ access_token: 'a', client_id: CLIENT, expires_in: 3600 }, 1e15), false);
  assert.equal(callbackTokenLapsed({ access_token: 'a', client_id: CLIENT, expires_in: 3600, obtained_at: 0 }, 3599_999), false);
  assert.equal(callbackTokenLapsed({ access_token: 'a', client_id: CLIENT, expires_in: 3600, obtained_at: 0 }, 3600_000), true);
  assert.equal(callbackTokenLapsed({ access_token: 'a', client_id: CLIENT, expires_in: 3600, obtained_at: 0 }, 3480_000, 120_000), true);
});

test('a session the server will not renew asks for a new sign-in; no token at all does too', async (t) => {
  await tempConfig(t);
  const api = await mockApi(t, { refuseRefresh: true });
  await assert.rejects(callbackCall('GET', 'OAuth2:me', null, { base: api.base }), (err) => err.loginRequired === true && /not signed in/.test(err.message));

  const stale = { access_token: 'at-stale', refresh_token: 'rt-1', client_id: CLIENT, obtained_at: 1 };
  await saveCallbackToken(stale);
  await assert.rejects(callbackCall('GET', 'OAuth2:me', null, { base: api.base }), (err) => err.loginRequired === true && err.token === 'error_invalid_grant');
  // The stored token is left alone: refusing is the server's word, deleting is the user's.
  assert.deepEqual(await loadCallbackToken(), stale);

  await saveCallbackToken({ access_token: 'at-stale', client_id: CLIENT, obtained_at: 1 });
  await assert.rejects(callbackCall('GET', 'OAuth2:me', null, { base: api.base }), /expired and cannot be renewed/);
  // An endpoint the grant does not cover is a plain refusal, not a sign-in prompt.
  await saveCallbackToken({ access_token: 'at-1', refresh_token: 'rt-1', client_id: CLIENT, obtained_at: 1 });
  await assert.rejects(callbackCall('GET', 'User/@', null, { base: api.base }), (err) => err.token === 'error_access_denied' && !err.loginRequired);
  await assert.rejects(refreshCallbackToken({ access_token: 'a', refresh_token: 'wrong', client_id: CLIENT, obtained_at: 1 }, { base: api.base }), (err) => err.code === 400);
});

test('signing out revokes the grant and forgets the token, reachable server or not', async (t) => {
  await tempConfig(t);
  const api = await mockApi(t);
  assert.deepEqual(await logoutCallback({ base: api.base }), { wasSignedIn: false, revoked: false });

  await saveCallbackToken({ access_token: 'at-1', refresh_token: 'rt-1', client_id: CLIENT, obtained_at: 1 });
  assert.deepEqual(await logoutCallback({ base: api.base }), { wasSignedIn: true, revoked: true });
  assert.deepEqual(api.state.revoked, ['rt-1'], 'the refresh token: revoking it ends the whole grant');
  assert.equal(await loadCallbackToken(), null);

  // A server that cannot be reached must not keep the token on disk.
  await saveCallbackToken({ access_token: 'at-1', refresh_token: 'rt-1', client_id: CLIENT, obtained_at: 1 });
  const dead = async () => { throw new TypeError('fetch failed'); };
  assert.deepEqual(await logoutCallback({ base: api.base, fetchImpl: dead }), { wasSignedIn: true, revoked: false });
  assert.equal(await loadCallbackToken(), null);
});

// ── signing out against writes still running ────────────────

/**
 * A fetch that holds the renewal (OAuth2:token) until released, and fails the
 * revoke when asked to; the rest goes to the stand-in API as usual.
 */
function heldRenewal({ revokeFails = false } = {}) {
  let release = () => {};
  const held = new Promise((resolve) => { release = resolve; });
  let entered = () => {};
  const reached = new Promise((resolve) => { entered = resolve; });
  const fetchImpl = async (url, init) => {
    const path = String(url);
    if (path.endsWith('OAuth2:token')) { entered(); await held; }
    if (revokeFails && path.endsWith('OAuth2:revoke')) throw new TypeError('fetch failed');
    return fetch(url, init);
  };
  return { fetchImpl, reached, release };
}

for (const revokeFails of [false, true]) {
  test(`a renewal in flight when sign-out begins cannot write its token back (revoke ${revokeFails ? 'unreachable' : 'ok'})`, async (t) => {
    await tempConfig(t);
    const api = await mockApi(t, { access: 'at-1' });
    // Past its stated lifetime: the next call renews first.
    await saveCallbackToken({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600, client_id: CLIENT, obtained_at: 0 });
    const h = heldRenewal({ revokeFails });
    const opts = { base: api.base, now: () => 3600 * 1000, fetchImpl: h.fetchImpl };
    const call = callbackWhoami(opts).then(() => 'ok', (err) => err);
    await h.reached;
    let signedOut = false;
    const out = logoutCallback(opts).then((r) => { signedOut = true; return r; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(signedOut, false, 'the sign-out waits for the renewal');
    h.release();
    assert.deepEqual(await out, { wasSignedIn: true, revoked: !revokeFails });
    const result = await call;
    assert.ok(result instanceof Error && result.loginRequired, 'the call learns the session is gone');
    assert.equal(await loadCallbackToken(), null, 'nothing was written back');
  });
}

test('a renewal that would start during a sign-out is refused', async (t) => {
  await tempConfig(t);
  const api = await mockApi(t, { access: 'at-1' });
  await saveCallbackToken({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600, client_id: CLIENT, obtained_at: 0 });
  // The revoke is held, so the sign-out is still running when the call comes.
  let releaseRevoke = () => {};
  const revokeHeld = new Promise((resolve) => { releaseRevoke = resolve; });
  let revokeReached = () => {};
  const atRevoke = new Promise((resolve) => { revokeReached = resolve; });
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith('OAuth2:revoke')) { revokeReached(); await revokeHeld; }
    return fetch(url, init);
  };
  const out = logoutCallback({ base: api.base, fetchImpl });
  await atRevoke;
  const call = await callbackWhoami({ base: api.base, now: () => 3600 * 1000, fetchImpl }).then(() => 'ok', (err) => err);
  assert.ok(call instanceof Error && call.loginRequired);
  assert.equal(api.state.seen.filter((s) => s.path === 'OAuth2:token').length, 0, 'no renewal was sent');
  releaseRevoke();
  await out;
  assert.equal(await loadCallbackToken(), null);
});

test('a write under way when sign-out begins finishes first, and the sign-out deletes it', async (t) => {
  await tempConfig(t);
  const api = await mockApi(t);
  const write = saveCallbackTokenIn({ access_token: 'at-new', refresh_token: 'rt-new', client_id: CLIENT, obtained_at: 1 }, callbackSessionEpoch());
  const out = await logoutCallback({ base: api.base });
  await write;
  assert.deepEqual(out, { wasSignedIn: true, revoked: true }, 'it saw the token the write left');
  assert.deepEqual(api.state.revoked, ['rt-new']);
  assert.equal(await loadCallbackToken(), null);
});

test('a write from before a sign-out is refused afterwards', async (t) => {
  await tempConfig(t);
  const api = await mockApi(t);
  const epoch = callbackSessionEpoch();
  await logoutCallback({ base: api.base });
  await assert.rejects(saveCallbackTokenIn({ access_token: 'a', refresh_token: 'r', client_id: CLIENT, obtained_at: 1 }, epoch), (err) => err.loginRequired === true);
  assert.equal(await loadCallbackToken(), null);
  // A writer that began after the sign-out writes as usual.
  await saveCallbackTokenIn({ access_token: 'a', refresh_token: 'r', client_id: CLIENT, obtained_at: 1 }, callbackSessionEpoch());
  assert.equal((await loadCallbackToken()).access_token, 'a');
});

test('a reply held past a sign-out cannot renew the old session back', async (t) => {
  await tempConfig(t);
  // The API honours another token, so the held reply says this one expired.
  const api = await mockApi(t, { access: 'at-current' });
  await saveCallbackToken({ access_token: 'at-stale', refresh_token: 'rt-1', expires_in: 3600, client_id: CLIENT, obtained_at: 1 });
  let release = () => {};
  const held = new Promise((resolve) => { release = resolve; });
  let reached = () => {};
  const atMe = new Promise((resolve) => { reached = resolve; });
  let first = true;
  const fetchImpl = async (url, init) => {
    const path = String(url);
    if (path.endsWith('OAuth2:me') && first) { first = false; reached(); const res = await fetch(url, init); await held; return res; }
    // The revoke cannot be reached: the session is only forgotten locally.
    if (path.endsWith('OAuth2:revoke')) throw new TypeError('fetch failed');
    return fetch(url, init);
  };
  const call = callbackWhoami({ base: api.base, now: () => 5, fetchImpl }).then(() => 'ok', (err) => err);
  await atMe;
  assert.deepEqual(await logoutCallback({ base: api.base, fetchImpl }), { wasSignedIn: true, revoked: false });
  release();
  const result = await call;
  assert.ok(result instanceof Error && result.loginRequired, 'the call learns the session is gone');
  assert.equal(api.state.seen.filter((x) => x.path === 'OAuth2:token').length, 0, 'no renewal was sent');
  assert.equal(await loadCallbackToken(), null, 'nothing was written back');
});

test('overlapping sign-outs share one, and a sign-in after them stays', async (t) => {
  await tempConfig(t);
  const api = await mockApi(t);
  await saveCallbackToken({ access_token: 'at-1', refresh_token: 'rt-1', client_id: CLIENT, obtained_at: 1 });
  let releaseRevoke = () => {};
  const revokeHeld = new Promise((resolve) => { releaseRevoke = resolve; });
  let atRevoke = () => {};
  const revoking = new Promise((resolve) => { atRevoke = resolve; });
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith('OAuth2:revoke')) { atRevoke(); await revokeHeld; }
    return fetch(url, init);
  };
  const a = logoutCallback({ base: api.base, fetchImpl });
  await revoking;
  let bDone = false;
  const b = logoutCallback({ base: api.base, fetchImpl }).then((r) => { bDone = true; return r; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(bDone, false, 'the second sign-out does not finish before the first');
  // While they run, no session can be written.
  await assert.rejects(saveCallbackTokenIn({ access_token: 'at-new', refresh_token: 'rt-new', client_id: CLIENT, obtained_at: 2 }, callbackSessionEpoch()), (err) => err.loginRequired === true);
  releaseRevoke();
  const [ra, rb] = await Promise.all([a, b]);
  assert.deepEqual(ra, { wasSignedIn: true, revoked: true });
  assert.deepEqual(rb, ra, 'one sign-out, one result');
  assert.deepEqual(api.state.revoked, ['rt-1'], 'revoked once');
  // A sign-in after both: nothing still running deletes it.
  await saveCallbackTokenIn({ access_token: 'at-new', refresh_token: 'rt-new', client_id: CLIENT, obtained_at: 2 }, callbackSessionEpoch());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await loadCallbackToken())?.access_token, 'at-new');
});

// ── the command ──────────────────────────────────────────────

/**
 * Run `teamclaude callback ...`. By default the child's stdin is closed at once;
 * with `approve`, the approval URL the child prints is approved and the code it
 * shows is typed in, as the user would.
 */
function runCli(configPath, base, cliArgs, { approve: approveUrl = null } = {}) {
  // The child must not inherit a proxy from the shell: see test/README.md.
  const env = {
    ...process.env, TEAMCLAUDE_CONFIG: configPath, TEAMCLAUDE_DISABLE_AUTOUPDATE: '1',
    TEAMCLAUDE_CALLBACK_API_BASE: base, TEAMCLAUDE_CALLBACK_CLIENT_ID: CLIENT,
  };
  for (const key of Object.keys(env)) if (/^(https?|all|no)_proxy$/i.test(key) || /^TEAMROUTER_/.test(key)) delete env[key];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, 'callback', ...cliArgs], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let answered = false;
    child.stdin.on('error', () => {}); // a child that exits without reading
    if (!approveUrl) child.stdin.end();
    child.stdout.setEncoding('utf8').on('data', (c) => {
      stdout += c;
      const url = !answered && approveUrl && /^ {2}(http\S+\/_rest\/OAuth2:auth\S*)$/m.exec(stdout)?.[1];
      if (!url) return;
      answered = true;
      approveUrl(url).then((code) => child.stdin.end(`${code}\n`), (err) => { child.kill(); reject(err); });
    });
    child.stderr.setEncoding('utf8').on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('teamclaude callback: login prints the URL and saves the token, status names the user, logout forgets', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-callback-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'config.json');
  const tokenPath = join(dir, 'config.callback.json');
  const api = await mockApi(t);

  const before = await runCli(configPath, api.base, ['status']);
  assert.equal(before.code, 1);
  assert.match(before.stderr, /Not signed in to callback\.net/);

  // Nothing pasted: stdin ends before a code arrives, and the sign-in fails
  // rather than waits.
  const closed = await runCli(configPath, api.base, ['login', '--no-browser']);
  assert.equal(closed.code, 1, closed.stdout);
  assert.match(closed.stderr, /callback\.net sign-in failed: stdin closed before a code was entered/);
  await assert.rejects(stat(tokenPath), { code: 'ENOENT' });

  const login = await runCli(configPath, api.base, ['login', '--no-browser'], { approve });
  assert.equal(login.code, 0, login.stderr);
  // The phishing warning comes before the URL, so it is read before approving.
  const warnedAt = login.stdout.indexOf(CALLBACK_PHISHING_WARNING[0]);
  assert.ok(warnedAt >= 0 && warnedAt < login.stdout.indexOf('Open this URL'), login.stdout);
  assert.ok(login.stdout.includes(`${api.base}/_rest/OAuth2:auth?response_type=code&client_id=${CLIENT}&redirect_uri=showcode%3A&`), login.stdout);
  assert.match(login.stderr, /Paste the code callback\.net shows after you approve: /);
  assert.doesNotMatch(login.stdout, /Waiting for approval/);
  assert.match(login.stdout, /Signed in to callback\.net as Some One <someone@example\.com>/);
  const saved = JSON.parse(await readFile(tokenPath, 'utf8'));
  assert.equal(saved.access_token, 'at-1');
  assert.equal(saved.client_id, CLIENT);
  await assert.rejects(stat(configPath), { code: 'ENOENT' }, 'signing in does not create or touch the config');

  const status = await runCli(configPath, api.base, ['status']);
  assert.equal(status.code, 0, status.stderr);
  assert.match(status.stdout, /Signed in to callback\.net as Some One <someone@example\.com>/);

  // Already signed in: nothing is replaced unless asked.
  const again = await runCli(configPath, api.base, ['login', '--no-browser']);
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, /Already signed in to callback\.net as Some One/);
  assert.equal(api.state.seen.filter((s) => s.path === 'OAuth2:token').length, 1);

  const logout = await runCli(configPath, api.base, ['logout']);
  assert.equal(logout.code, 0, logout.stderr);
  assert.match(logout.stdout, /Signed out of callback\.net\./);
  assert.deepEqual(api.state.revoked, ['rt-1']);
  await assert.rejects(stat(tokenPath), { code: 'ENOENT' });

  const bad = await runCli(configPath, api.base, ['frobnicate']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /Usage: teamclaude callback login/);
});

test('a CALLBACK_API_BASE that is set but not acceptable sends nothing, to the default or anywhere', async () => {
  const before = process.env.TEAMROUTER_CALLBACK_API_BASE;
  process.env.TEAMROUTER_CALLBACK_API_BASE = 'http://store.example.net';
  const sent = [];
  try {
    const err = await callbackApi('GET', 'User/Credential', null, {
      accessToken: 'our-token',
      fetchImpl: async (url) => { sent.push(String(url)); throw new TypeError('fetch failed'); },
    }).catch((e) => e);
    assert.ok(err instanceof Error, 'the call is refused');
    assert.match(err.message, /CALLBACK_API_BASE/);
    assert.deepEqual(sent, [], 'and the token went nowhere');
  } finally {
    if (before === undefined) delete process.env.TEAMROUTER_CALLBACK_API_BASE;
    else process.env.TEAMROUTER_CALLBACK_API_BASE = before;
  }
});
