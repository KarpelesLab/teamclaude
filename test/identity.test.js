import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  orgKey,
  sameOrg,
  sameIdentity,
  emailOf,
  matchAccounts,
  findUpsertTarget,
  signInMatchesEntry,
  updateAccountEntry,
  distinctAccounts,
  canUpsertOAuthAccount,
  isTokenRejection,
  oauthIdentityFields,
  oauthEmailField,
} from '../src/identity.js';

test('orgKey prefers orgUuid, falls back to orgName, else null', () => {
  assert.equal(orgKey({ orgUuid: 'u1', orgName: 'Acme' }), 'u1');
  assert.equal(orgKey({ orgName: 'Acme' }), 'Acme');
  assert.equal(orgKey({}), null);
  assert.equal(orgKey(null), null);
});

test('same person, same org → same identity', () => {
  const a = { accountUuid: 'p1', orgUuid: 'o1' };
  const b = { accountUuid: 'p1', orgUuid: 'o1' };
  assert.equal(sameIdentity(a, b), true);
});

test('same person, different org → distinct identities', () => {
  const a = { accountUuid: 'p1', orgUuid: 'o1' };
  const b = { accountUuid: 'p1', orgUuid: 'o2' };
  assert.equal(sameIdentity(a, b), false);
});

test('different person → distinct identities regardless of org', () => {
  const a = { accountUuid: 'p1', orgUuid: 'o1' };
  const b = { accountUuid: 'p2', orgUuid: 'o1' };
  assert.equal(sameIdentity(a, b), false);
});

test('legacy entry (no org) matches a freshly-profiled login of the same person (backfill path)', () => {
  const legacy = { accountUuid: 'p1', name: 'a@x.com' };          // no org stored yet
  const fresh = { accountUuid: 'p1', orgUuid: 'o1', name: 'a@x.com' };
  assert.equal(sameIdentity(legacy, fresh), true);
});

test('orgName falls back as discriminator when orgUuid absent', () => {
  const a = { accountUuid: 'p1', orgName: 'Acme' };
  const b = { accountUuid: 'p1', orgName: 'Personal' };
  assert.equal(sameIdentity(a, b), false);
  const c = { accountUuid: 'p1', orgName: 'Acme' };
  assert.equal(sameIdentity(a, c), true);
});

// The migration scenario end-to-end: a legacy entry exists, then two different
// orgs for the same person are added in sequence. After the first add backfills
// the legacy entry's org, the second org must be recognized as distinct.
test('legacy + two different orgs added in sequence resolves to two distinct accounts', () => {
  const accounts = [{ accountUuid: 'p1', name: 'a@x.com' }]; // legacy, org unknown

  // First login carries org o1: matches the legacy entry (one org unknown) → backfill in place.
  const first = { accountUuid: 'p1', orgUuid: 'o1', name: 'a@x.com' };
  let idx = accounts.findIndex(a => sameIdentity(a, first));
  assert.equal(idx, 0);
  accounts[idx] = { ...accounts[idx], ...first };

  // Second login carries org o2: both org keys now known and differ → new account.
  const second = { accountUuid: 'p1', orgUuid: 'o2', name: 'a@x.com' };
  idx = accounts.findIndex(a => sameIdentity(a, second));
  assert.equal(idx, -1);
  accounts.push(second);

  assert.equal(accounts.length, 2);
});

test('apikey / no-uuid accounts fall back to name matching', () => {
  assert.equal(sameIdentity({ name: 'k1' }, { name: 'k1' }), true);
  assert.equal(sameIdentity({ name: 'k1' }, { name: 'k2' }), false);
});

test('emailOf strips a " (org)" suffix', () => {
  assert.equal(emailOf({ name: 'a@x.com (Acme)' }), 'a@x.com');
  assert.equal(emailOf({ name: 'a@x.com' }), 'a@x.com');
  assert.equal(emailOf({}), '');
});

// resolveAccount in index.js is built on matchAccounts; cover the routing here.
const ACCTS = [
  { name: 'a@x.com (Acme)', accountUuid: 'p1', orgUuid: 'o-acme', orgName: 'Acme' },
  { name: 'a@x.com (Personal)', accountUuid: 'p1', orgUuid: 'o-pers', orgName: 'Personal' },
  { name: 'b@y.com', accountUuid: 'p2', orgUuid: 'o-b', orgName: 'BizCo' },
];

test('matchAccounts: exact display-name match wins', () => {
  const m = matchAccounts(ACCTS, 'a@x.com (Acme)');
  assert.equal(m.length, 1);
  assert.equal(m[0].orgName, 'Acme');
});

test('matchAccounts: bare email is ambiguous across orgs', () => {
  const m = matchAccounts(ACCTS, 'a@x.com');
  assert.equal(m.length, 2);
});

test('matchAccounts: --org narrows by org name or uuid prefix', () => {
  assert.equal(matchAccounts(ACCTS, 'a@x.com', 'Personal').length, 1);
  assert.equal(matchAccounts(ACCTS, 'a@x.com', 'o-acme').length, 1);
  assert.equal(matchAccounts(ACCTS, 'a@x.com', 'o-ac')[0].orgName, 'Acme'); // uuid prefix
});

test('matchAccounts: unique email needs no org', () => {
  assert.equal(matchAccounts(ACCTS, 'b@y.com').length, 1);
});

test('matchAccounts: no match returns empty', () => {
  assert.equal(matchAccounts(ACCTS, 'nobody@z.com').length, 0);
});

// The failure this guards against: one person, two organizations. Both entries
// are auto-named from the same email, so a name match is not evidence that the
// incoming login is the same account — and taking it as such overwrites the
// other org's entry. The account disappears from the config while the running
// server still holds it in memory, so the loss only becomes visible at the next
// restart, far from the login that caused it.
test('findUpsertTarget: a second org of the same person is a NEW entry, not an overwrite', () => {
  const accounts = [
    { name: 'a@x.com', accountUuid: 'u1', orgUuid: 'o-personal', orgName: 'Personal' },
  ];
  const incoming = { name: 'a@x.com', accountUuid: 'u1', orgUuid: 'o-acme', orgName: 'Acme' };
  assert.equal(findUpsertTarget(accounts, incoming), -1);
});

test('findUpsertTarget: the same account+org updates in place', () => {
  const accounts = [
    { name: 'a@x.com (Personal)', accountUuid: 'u1', orgUuid: 'o-personal' },
    { name: 'a@x.com (Acme)', accountUuid: 'u1', orgUuid: 'o-acme' },
  ];
  assert.equal(findUpsertTarget(accounts, { name: 'a@x.com', accountUuid: 'u1', orgUuid: 'o-acme' }), 1);
});

// A legacy entry predating stored org UUIDs must still be backfilled rather than
// duplicated — "org unknown" means cannot tell, not different.
test('findUpsertTarget: an entry with no org backfills instead of duplicating', () => {
  const accounts = [{ name: 'a@x.com', accountUuid: 'u1' }];
  assert.equal(findUpsertTarget(accounts, { name: 'a@x.com', accountUuid: 'u1', orgUuid: 'o-acme' }), 0);
});

test('findUpsertTarget: matches by name when neither side carries a UUID', () => {
  const accounts = [{ name: 'a@x.com' }];
  assert.equal(findUpsertTarget(accounts, { name: 'a@x.com', accountUuid: null }), 0);
});

// Two different people whose entries somehow share a display name must not
// collapse into one either.
test('findUpsertTarget: a different person with the same name is a new entry', () => {
  const accounts = [{ name: 'shared', accountUuid: 'u1', orgUuid: 'o1' }];
  assert.equal(findUpsertTarget(accounts, { name: 'shared', accountUuid: 'u2', orgUuid: 'o2' }), -1);
});

// An API-key entry carries no UUID, so the name was all that was compared, and
// `login --name work` (or an import, or a long-lived login) onto an API-key
// account named "work" turned it into an OAuth entry that still held the key.
test('findUpsertTarget: an OAuth login never lands on an API-key entry of its name', () => {
  const accounts = [{ id: 'k', name: 'work', type: 'apikey', apiKey: 'sk-ant-api03-made-up' }];
  assert.equal(findUpsertTarget(accounts, { name: 'work', type: 'oauth' }), -1);
  assert.equal(findUpsertTarget(accounts, { name: 'work', type: 'oauth', accountUuid: 'u1', orgUuid: 'o1' }), -1);
  assert.equal(findUpsertTarget(accounts, { name: 'work', type: 'oauth', longLived: true }), -1);
  // An OAuth entry of that name further down is still the one it updates.
  const both = [...accounts, { id: 'o', name: 'work', type: 'oauth' }];
  assert.equal(findUpsertTarget(both, { name: 'work', type: 'oauth' }), 1);
});

test('distinctAccounts: unknown identity on either side is never "different"', () => {
  assert.equal(distinctAccounts({ name: 'a' }, { name: 'a', accountUuid: 'u1' }), false);
  assert.equal(distinctAccounts({ accountUuid: 'u1' }, { accountUuid: 'u1', orgUuid: 'o1' }), false);
  assert.equal(distinctAccounts({ accountUuid: 'u1', orgUuid: 'o1' }, { accountUuid: 'u1', orgUuid: 'o2' }), true);
});

test('anonymous OAuth upsert requires an identifiable profile', () => {
  assert.equal(canUpsertOAuthAccount(null, false), false);
  assert.equal(canUpsertOAuthAccount({ error: 'expired token' }, false), false);
  assert.equal(canUpsertOAuthAccount({}, false), false);
  assert.equal(canUpsertOAuthAccount({ email: 'account@example.com' }, false), true);
  assert.equal(canUpsertOAuthAccount({ accountUuid: 'account-uuid' }, false), true);
});

test('explicitly named OAuth upsert remains available without a profile', () => {
  assert.equal(canUpsertOAuthAccount(null, true), true);
  assert.equal(canUpsertOAuthAccount({ error: 'offline' }, true), true);
  // Unreachable is not refused: a 5xx or a network failure says nothing about
  // the token, and --name must still get a healthy one in from a restricted
  // network. `status: null` is what fetchProfile reports for a thrown fetch.
  assert.equal(canUpsertOAuthAccount({ error: 'HTTP 503', status: 503 }, true), true);
  assert.equal(canUpsertOAuthAccount({ error: 'getaddrinfo ENOTFOUND', status: null }, true), true);
  assert.equal(canUpsertOAuthAccount({ error: 'HTTP 500', status: 500 }, true), true);
  // Nor is a 403: the upstream answers it to a valid token from an unexpected
  // region (egress-guard.js) and under an org policy. A fresh token would get
  // the same answer, so it says nothing about this one.
  assert.equal(isTokenRejection({ error: 'HTTP 403: Request not allowed', status: 403 }), false);
  assert.equal(canUpsertOAuthAccount({ error: 'HTTP 403: Request not allowed', status: 403 }, true), true);
  assert.equal(canUpsertOAuthAccount({ error: 'HTTP 403: Request not allowed', status: 403 }, false), false);
});

test('a token the upstream refused is not importable, with or without --name', () => {
  // The whole point of the flag is to add an account the proxy could not
  // identify. It is not a way past the upstream saying the token is dead:
  // that import reports success and then 401s on every request, with nothing
  // pointing back at the account that was already known to be bad.
  assert.equal(isTokenRejection({ error: 'HTTP 401', status: 401 }), true);
  assert.equal(canUpsertOAuthAccount({ error: 'HTTP 401', status: 401 }, true), false);
  assert.equal(canUpsertOAuthAccount({ error: 'HTTP 401', status: 401 }, false), false);
  // A profile that somehow carries both a refusal and an identity is still a
  // refusal — the identity came from a token that no longer works.
  assert.equal(canUpsertOAuthAccount({ email: 'a@example.com', status: 401 }, true), false);
  // Only the status decides; the shape of the message does not.
  assert.equal(isTokenRejection({ error: 'HTTP 401' }), false);
  assert.equal(isTokenRejection(null), false);
});

test('unavailable profile fields do not erase stored OAuth identity', () => {
  const stored = { accountUuid: 'account-uuid', orgUuid: 'org-uuid', orgName: 'Example' };

  assert.deepEqual({ ...stored, ...oauthIdentityFields({ error: 'offline' }) }, stored);
  assert.deepEqual({ ...stored, ...oauthIdentityFields({ email: 'account@example.com' }) }, stored);
  assert.deepEqual(oauthIdentityFields({
    accountUuid: 'new-account',
    orgUuid: 'new-org',
    orgName: 'New Example',
  }), {
    accountUuid: 'new-account',
    orgUuid: 'new-org',
    orgName: 'New Example',
  });
});

// The merge applied at a findUpsertTarget hit. Both the CLI login/import path
// and the TUI's import go through it, and the id it pins is what a running
// server uses to find the account built from this entry: reissue it and that
// account has no entry to be saved onto, so the next token it refreshes is
// dropped instead of persisted, and the account fails on the following start
// with a credential that was already rotated away.
test('an upsert keeps the existing entry\'s id and name', () => {
  const prev = { id: 'entry-0', name: 'chosen-name', type: 'oauth', accessToken: 'old', importFrom: '~/creds.json' };
  const incoming = { name: 'profile@example.com', type: 'oauth', accessToken: 'fresh', accountUuid: 'u1' };

  const merged = updateAccountEntry(prev, incoming);

  assert.equal(merged.id, 'entry-0');
  assert.equal(merged.name, 'chosen-name');
  assert.equal(merged.accessToken, 'fresh', 'the credential is what an upsert is for');
  assert.equal(merged.accountUuid, 'u1', 'and freshly learned identity lands too');
  assert.equal(merged.importFrom, '~/creds.json', 'a disk-only field survives');
});

test('an upsert keeps the existing id even when the incoming record carries one', () => {
  const merged = updateAccountEntry({ id: 'entry-0', name: 'a' }, { id: 'minted-elsewhere', name: 'a' });
  assert.equal(merged.id, 'entry-0');
});

// A UUID match is evidence; a name match is a guess. sameIdentity makes both in
// one pass, so a namesake entry carrying no UUID used to win purely by sitting
// earlier in the list — and the incoming credential landed on it (#236).
test('findUpsertTarget prefers the UUID match over an earlier namesake', () => {
  const accounts = [
    { name: 'a@x.com' },                                  // hand-added, no UUID
    { name: 'a@x.com', accountUuid: 'u1', orgUuid: 'o1' }, // the real one
  ];
  assert.equal(findUpsertTarget(accounts, { name: 'a@x.com', accountUuid: 'u1', orgUuid: 'o1' }), 1);
});

test('findUpsertTarget still backfills a namesake when nothing contradicts it', () => {
  // No UUID anywhere else to prefer, so the bare name match remains the answer —
  // this is the legacy-entry backfill, which must keep working.
  const accounts = [{ name: 'a@x.com' }];
  assert.equal(findUpsertTarget(accounts, { name: 'a@x.com', accountUuid: 'u1', orgUuid: 'o1' }), 0);
});

test('findUpsertTarget does not let a UUID match cross organizations', () => {
  const accounts = [
    { name: 'a@x.com', accountUuid: 'u1', orgUuid: 'o-personal' },
    { name: 'a@x.com', accountUuid: 'u1', orgUuid: 'o-acme' },
  ];
  assert.equal(findUpsertTarget(accounts, { name: 'a@x.com', accountUuid: 'u1', orgUuid: 'o-acme' }), 1);
});

// Which org field a record carries depends on what the profile returned when
// the account was added, so the uuid form and the name form of one organization
// are both in circulation. Keyed through orgKey they compared unequal, and on
// the config-to-disk axis neither record claimed the other's row, so the row
// was carried over and the account appeared twice after an upgrade (#328).
test('sameOrg: the uuid and name forms of one organization agree', () => {
  const byUuid = { accountUuid: 'u1', orgUuid: 'O' };
  const byName = { accountUuid: 'u1', orgName: 'Acme' };
  assert.equal(sameOrg(byUuid, byName), null, 'a uuid against a name is no evidence either way');
  assert.equal(sameIdentity(byUuid, byName), true);
  assert.equal(distinctAccounts(byUuid, byName), false);
});

test('sameOrg: the uuid decides when both sides carry one, the name only when they do not', () => {
  assert.equal(sameOrg({ orgUuid: 'O', orgName: 'Acme' }, { orgUuid: 'O', orgName: 'Acme Renamed' }), true);
  assert.equal(sameOrg({ orgUuid: 'O1', orgName: 'Acme' }, { orgUuid: 'O2', orgName: 'Acme' }), false);
  assert.equal(sameOrg({ orgUuid: 'O', orgName: 'Acme' }, { orgName: 'Acme' }), true);
  assert.equal(sameOrg({ orgUuid: 'O', orgName: 'Acme' }, { orgName: 'Other' }), false);
  assert.equal(sameOrg({}, { orgUuid: 'O' }), null);
  assert.equal(sameOrg(null, undefined), null);
});

// findUpsertTarget's uuid pass takes sameIdentity's tolerant answer, which says
// yes to an entry that never stored an organization — so a legacy entry sitting
// earlier in the list won over the one whose organization actually matched, and
// a login for a known organization landed its credential on the legacy row
// (#327).
test('findUpsertTarget prefers the entry whose organization matches over an earlier legacy entry', () => {
  const accounts = [
    { name: 'a@x.com', accountUuid: 'u1' },                 // no org stored: hand-added, or never probed
    { name: 'a@x.com', accountUuid: 'u1', orgUuid: 'o2' },  // the one this login is for
  ];
  assert.equal(findUpsertTarget(accounts, { name: 'a@x.com', accountUuid: 'u1', orgUuid: 'o2' }), 1);
  // The same organization under its name form is still the exact match.
  const named = [
    { name: 'a@x.com', accountUuid: 'u1' },
    { name: 'a@x.com', accountUuid: 'u1', orgName: 'Acme' },
  ];
  assert.equal(findUpsertTarget(named, { name: 'a@x.com', accountUuid: 'u1', orgName: 'Acme' }), 1);
});

test('findUpsertTarget still backfills the legacy entry when no entry names the organization', () => {
  const accounts = [
    { name: 'a@x.com', accountUuid: 'u1' },
    { name: 'a@x.com', accountUuid: 'u1', orgUuid: 'o-other' },
  ];
  assert.equal(findUpsertTarget(accounts, { name: 'a@x.com', accountUuid: 'u1', orgUuid: 'o2' }), 0);
});

test('findUpsertTarget still adds a genuinely new account', () => {
  const accounts = [{ name: 'a@x.com', accountUuid: 'u1', orgUuid: 'o1' }];
  assert.equal(findUpsertTarget(accounts, { name: 'b@x.com', accountUuid: 'u2', orgUuid: 'o2' }), -1);
});

// findConfigAccount used to take the first sameIdentity hit, and sameIdentity
// compares organization only when both records carry one — so for one person
// holding accounts in two orgs, both rows matched and a refreshed token was
// written to whichever came first, recording one account's refresh-token family
// against another account's row (#203). The entry id is exact.
test('a token write resolves the right row for one person in two orgs', async () => {
  const { AccountManager } = await import('../src/account-manager.js');
  const rows = [
    { id: 'i-personal', name: 'a@x.com', type: 'oauth', accountUuid: 'u1', orgUuid: 'o-personal', accessToken: 'p' },
    { id: 'i-acme', name: 'a@x.com', type: 'oauth', accountUuid: 'u1', orgUuid: 'o-acme', accessToken: 'a' },
  ];
  const am = new AccountManager(rows, 0.98);
  const acme = am.accounts.find(a => a.orgUuid === 'o-acme');
  assert.equal(acme.id, 'i-acme', 'the account must carry its entry id');
  // The row the write should land on is the one whose id matches, not the first
  // identity match (which would be the personal row).
  assert.equal(rows.findIndex(r => r.id === acme.id), 1);
});

test('the email rides along as its own field, and only from a profile that has one', () => {
  assert.deepEqual(oauthEmailField({ email: 'a@example.com', accountUuid: 'u' }), { email: 'a@example.com' });
  // Absent, not null: spread over a stored entry, a failed or empty profile
  // must keep the email the entry already has.
  const stored = { name: 'work', email: 'a@example.com' };
  for (const profile of [null, undefined, { error: 'offline' }, { email: '' }, { email: 7 }, {}]) {
    assert.deepEqual({ ...stored, ...oauthEmailField(profile) }, stored);
  }
  // Identity matching still ignores it.
  assert.deepEqual(oauthIdentityFields({ email: 'a@example.com' }), {});
});

// #797: the dashboard's sign-in for a named account saves onto that entry only.
test('signInMatchesEntry: the same account and org may renew the entry', () => {
  const accounts = [
    { name: 'home', type: 'oauth', accountUuid: 'p1', orgUuid: 'o1' },
    { name: 'work', type: 'oauth', accountUuid: 'p1', orgUuid: 'o2' },
  ];
  assert.equal(signInMatchesEntry(accounts, 1, { name: 'a@x.com', type: 'oauth', accountUuid: 'p1', orgUuid: 'o2' }), true);
  assert.equal(signInMatchesEntry(accounts, 0, { name: 'a@x.com', type: 'oauth', accountUuid: 'p1', orgUuid: 'o1' }), true);
});

test('signInMatchesEntry: another account, or the same person in another org, may not', () => {
  const accounts = [{ name: 'work', type: 'oauth', accountUuid: 'p1', orgUuid: 'o1' }];
  assert.equal(signInMatchesEntry(accounts, 0, { name: 'e@x.com', type: 'oauth', accountUuid: 'p2', orgUuid: 'o1' }), false);
  assert.equal(signInMatchesEntry(accounts, 0, { name: 'a@x.com', type: 'oauth', accountUuid: 'p1', orgUuid: 'o9' }), false);
});

test('signInMatchesEntry: an identity another entry holds may not renew this one', () => {
  const accounts = [
    { name: 'legacy', type: 'oauth' },
    { name: 'other', type: 'oauth', accountUuid: 'p2', orgUuid: 'o2' },
  ];
  assert.equal(signInMatchesEntry(accounts, 0, { name: 'e@x.com', type: 'oauth', accountUuid: 'p2', orgUuid: 'o2' }), false);
});

test('signInMatchesEntry: an entry that cannot be told apart takes the sign-in', () => {
  // No uuid stored, and an org that cannot be compared (uuid against name).
  const accounts = [
    { name: 'legacy', type: 'oauth' },
    { name: 'old-org', type: 'oauth', accountUuid: 'p3', orgName: 'Acme' },
  ];
  assert.equal(signInMatchesEntry(accounts, 0, { name: 'n@x.com', type: 'oauth', accountUuid: 'p9', orgUuid: 'o9' }), true);
  assert.equal(signInMatchesEntry(accounts, 1, { name: 'm@x.com', type: 'oauth', accountUuid: 'p3', orgUuid: 'o3' }), true);
});

test('signInMatchesEntry: an API-key or Codex entry, or no entry, may not', () => {
  const accounts = [
    { name: 'key', type: 'apikey', apiKey: 'k' },
    { name: 'cx', type: 'oauth', provider: 'codex', accountId: 'c1' },
  ];
  const incoming = { name: 'key', type: 'oauth', accountUuid: 'p1', orgUuid: 'o1' };
  assert.equal(signInMatchesEntry(accounts, 0, incoming), false);
  assert.equal(signInMatchesEntry(accounts, 1, incoming), false);
  assert.equal(signInMatchesEntry(accounts, 2, incoming), false);
});
