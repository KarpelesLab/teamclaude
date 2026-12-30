// Drop configured tools from `tools[]` so a body Claude Code legitimately sends
// validates on a third-party upstream that does not support them.
//
// Claude Code declares its advisor tool (`{ type: "advisor_20260301", name:
// "advisor", model: "…" }`) on every request once an advisor model is set.
// Anthropic serves it; a backend without the advisor (Amazon Bedrock's
// Anthropic route answers `400 tool type 'advisor_20260301' is not supported`)
// refuses every request, and dropping all of `tools` would break the client.
// Which tools a backend lacks is that backend's business, so nothing is dropped
// by default: the operator lists them per account as
// `stripRequestFields: ["tools.advisor"]`, the same opt-in as `content.<type>`
// and `cache_control.<subfield>`. The entry is a PREFIX of the tool's `type`,
// because the type carries a version date that moves.
//
// When a tool leaves, what only makes sense with it leaves too:
// - `tool_choice` naming it (a choice of a tool the request no longer declares
//   is itself a 400), and `tool_choice` altogether when no tool is left;
// - its history: the `server_tool_use` blocks that called it (by name), the
//   result blocks answering those calls (by `tool_use_id`), and any block whose
//   type starts with the prefix (`advisor_tool_result`). A conversation that
//   fails over to this account mid-session would otherwise carry them along.
// The matching `anthropic-beta` token is the header's business: see
// stripToolBetas, applied by the forwarder.
//
// A body with nothing to strip is returned as the SAME Buffer instance, so the
// forwarder's `sendBody !== body` check keeps it a no-op with zero
// re-serialization cost on the hot path.

import { isMessagesRequest, isPlainObject } from './cache-control-sanitize.js';
import { dropBlocks } from './content-block-sanitize.js';

const TOOL_PREFIX = 'tools.';

// The advisor tool's type as Claude Code sends it (see AdvisorModelFinder in
// model.js), for telling whether an account's entries drop it.
const ADVISOR_TOOL_TYPE = 'advisor_20260301';

// Every body declaring tools carries this exact JSON substring.
const TOOLS_MARKER = Buffer.from('"tools"');

/**
 * The tool-type prefixes an account's `stripRequestFields` asks to drop: every
 * entry of the form `tools.<prefix>`.
 * @param {unknown} stripRequestFields
 * @returns {Set<string>}
 */
export function toolPrefixesToStrip(stripRequestFields) {
  /** @type {Set<string>} */
  const out = new Set();
  if (!Array.isArray(stripRequestFields)) return out;
  for (const f of stripRequestFields) {
    if (typeof f === 'string' && f.startsWith(TOOL_PREFIX) && f.length > TOOL_PREFIX.length) {
      out.add(f.slice(TOOL_PREFIX.length));
    }
  }
  return out;
}

/**
 * Whether the account drops Claude Code's advisor tool, so the advisor never
 * runs on it whatever the request declares.
 * @param {{ stripRequestFields?: unknown }|null|undefined} account
 */
export function stripsAdvisorTool(account) {
  if (!account) return false;
  for (const prefix of toolPrefixesToStrip(account.stripRequestFields)) {
    if (ADVISOR_TOOL_TYPE.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Drop `tools[]` entries whose `type` starts with one of `prefixes`, and what
 * goes with them (see the header), from a buffered /v1/messages body.
 *
 * @param {Buffer} body fully-buffered request body
 * @param {string} url req.url (only /v1/messages bodies are inspected)
 * @param {string|undefined} contentType the request's content-type header
 * @param {Iterable<string>} prefixes tool-type prefixes (e.g. `advisor`)
 * @returns {Buffer} the original buffer when no tool was dropped (or on any
 *   parse / shape surprise), else a re-serialized buffer without them.
 */
export function sanitizeTools(body, url, contentType, prefixes) {
  const drop = [...(prefixes || [])].filter(p => typeof p === 'string' && p.length > 0);
  if (drop.length === 0) return body;
  if (!Buffer.isBuffer(body) || body.length === 0) return body;
  if (!isMessagesRequest(url, contentType)) return body;
  // Fast path: a listed tool puts `"tools"` and its type's opening `"<prefix>`
  // in the body, so without both the parse is skipped.
  if (!body.includes(TOOLS_MARKER) || !drop.some(p => body.includes(`"${p}`))) return body;

  let payload;
  try {
    payload = JSON.parse(body.toString('utf8'));
  } catch {
    return body; // not JSON we can reason about — never break it
  }
  if (!isPlainObject(payload) || !Array.isArray(payload.tools)) return body;

  try {
    if (!dropTools(payload, drop)) return body;
    return Buffer.from(JSON.stringify(payload), 'utf8');
  } catch {
    return body; // any surprise → forward the original untouched
  }
}

/**
 * @param {string} type
 * @param {string[]} prefixes
 */
function matchesPrefix(type, prefixes) {
  return prefixes.some(p => type.startsWith(p));
}

/**
 * @param {any} payload
 * @param {string[]} prefixes
 * @returns {boolean} whether a tool was dropped
 */
function dropTools(payload, prefixes) {
  /** @type {Set<string>} */
  const names = new Set();
  /** @type {any} */
  let orphanedBreakpoint;
  const kept = payload.tools.filter((/** @type {any} */ tool) => {
    if (!isPlainObject(tool) || typeof tool.type !== 'string' || !matchesPrefix(tool.type, prefixes)) return true;
    if (typeof tool.name === 'string') names.add(tool.name);
    if (tool.cache_control) orphanedBreakpoint = tool.cache_control;
    return false;
  });
  if (kept.length === payload.tools.length) return false;

  if (kept.length === 0) {
    // An empty `tools` array, or a tool_choice with nothing to choose from, is
    // itself a 400 on a strict schema.
    delete payload.tools;
    delete payload.tool_choice;
  } else {
    // The tools' cache breakpoint sits on the last one; losing it costs the
    // cache hit for the whole prefix, so it moves to the last tool left.
    const last = kept[kept.length - 1];
    if (orphanedBreakpoint && isPlainObject(last) && !last.cache_control) last.cache_control = orphanedBreakpoint;
    payload.tools = kept;
    const choice = payload.tool_choice;
    if (isPlainObject(choice) && typeof choice.name === 'string' && names.has(choice.name)) delete payload.tool_choice;
  }

  if (Array.isArray(payload.messages)) {
    // The calls first, so their ids are known when the results are judged:
    // a result can sit in a later message than its call.
    /** @type {Set<string>} */
    const callIds = new Set();
    for (const message of payload.messages) {
      if (!isPlainObject(message) || !Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (isPlainObject(block) && block.type === 'server_tool_use' && names.has(block.name) && typeof block.id === 'string') callIds.add(block.id);
      }
    }
    dropBlocks(payload, block => (block.type === 'server_tool_use' && names.has(block.name))
      || (typeof block.tool_use_id === 'string' && callIds.has(block.tool_use_id))
      || (typeof block.type === 'string' && matchesPrefix(block.type, prefixes)));
  }
  return true;
}

/**
 * Remove the `anthropic-beta` tokens that enable a dropped tool (`advisor` →
 * `advisor-tool-2026-03-01`) from an outgoing header set, in place. A header
 * left with no token is removed.
 *
 * @param {Record<string, any>} headers upstream request headers (lower-case keys)
 * @param {Iterable<string>} prefixes tool-type prefixes from toolPrefixesToStrip
 * @returns {boolean} whether the header changed
 */
export function stripToolBetas(headers, prefixes) {
  const drop = [...(prefixes || [])].filter(p => typeof p === 'string' && p.length > 0).map(p => `${p}-tool-`);
  const value = headers?.['anthropic-beta'];
  if (drop.length === 0 || value == null) return false;
  const tokens = (Array.isArray(value) ? value.join(',') : String(value)).split(',').map(t => t.trim()).filter(Boolean);
  const kept = tokens.filter(t => !drop.some(d => t.startsWith(d)));
  if (kept.length === tokens.length) return false;
  if (kept.length) headers['anthropic-beta'] = kept.join(',');
  else delete headers['anthropic-beta'];
  return true;
}
