// Drop `anthropic-beta` tokens an account's upstream refuses.
//
// Claude Code names every beta it may use in one `anthropic-beta` header.
// Anthropic ignores a token that does not apply to the request; a stricter
// backend answers `400 Unexpected value(s) … for the anthropic-beta header` and
// refuses every request (Amazon Bedrock's Anthropic route does, issue #834).
//
// Two rules, both applied by the forwarder to the outgoing header set:
//
// - `oauth-…` leaves on every API-key account. The token goes with the OAuth
//   bearer token of a signed-in Claude Code, and the forwarder already drops
//   that `Authorization` header on an API-key account (see the header loop in
//   forwardRequest): the beta would describe a credential the request no
//   longer carries. A Claude Code signed in with an API key never sends it.
// - Anything else is the backend's business, so nothing else is dropped by
//   default: the operator lists prefixes per account as
//   `stripRequestFields: ["beta.advanced-tool-use"]`, the same opt-in as
//   `tools.<prefix>`. The entry is a PREFIX of the token, because the token
//   carries a version date that moves.
//
// The token that enables a stripped TOOL (`tools.advisor` →
// `advisor-tool-…`) is stripToolBetas's, in tool-sanitize.js.

const BETA_PREFIX = 'beta.';

// The beta a signed-in Claude Code sends with its OAuth bearer token
// (`oauth-2025-04-20`); the date moves, the prefix does not.
export const OAUTH_BETA_PREFIX = 'oauth-';

/**
 * The beta-token prefixes an account's `stripRequestFields` asks to drop: every
 * entry of the form `beta.<prefix>`.
 * @param {unknown} stripRequestFields
 * @returns {Set<string>}
 */
export function betaPrefixesToStrip(stripRequestFields) {
  /** @type {Set<string>} */
  const out = new Set();
  if (!Array.isArray(stripRequestFields)) return out;
  for (const f of stripRequestFields) {
    if (typeof f === 'string' && f.startsWith(BETA_PREFIX) && f.length > BETA_PREFIX.length) {
      out.add(f.slice(BETA_PREFIX.length));
    }
  }
  return out;
}

/**
 * The beta-token prefixes that leave a request to `account`: `oauth-` when the
 * account presents an API key, and its own `beta.<prefix>` entries.
 * @param {{ type?: unknown, stripRequestFields?: unknown }|null|undefined} account
 * @returns {Set<string>}
 */
export function betaPrefixesFor(account) {
  const out = betaPrefixesToStrip(account?.stripRequestFields);
  if (account && account.type !== 'oauth') out.add(OAUTH_BETA_PREFIX);
  return out;
}

/**
 * Remove every `anthropic-beta` token starting with one of `prefixes` from an
 * outgoing header set, in place. A header left with no token is removed.
 *
 * @param {Record<string, any>} headers upstream request headers
 * @param {Iterable<string>} prefixes from betaPrefixesFor
 * @returns {boolean} whether the header changed
 */
export function stripBetas(headers, prefixes) {
  const drop = [...(prefixes || [])].filter(p => typeof p === 'string' && p.length > 0);
  if (drop.length === 0 || !headers) return false;
  // The header loop keeps the client's own spelling of the name.
  const name = Object.keys(headers).find(k => k.toLowerCase() === 'anthropic-beta');
  const value = name == null ? null : headers[name];
  if (name == null || value == null) return false;
  const tokens = (Array.isArray(value) ? value.join(',') : String(value)).split(',').map(t => t.trim()).filter(Boolean);
  const kept = tokens.filter(t => !drop.some(d => t.startsWith(d)));
  if (kept.length === tokens.length) return false;
  if (kept.length) headers[name] = kept.join(',');
  else delete headers[name];
  return true;
}
