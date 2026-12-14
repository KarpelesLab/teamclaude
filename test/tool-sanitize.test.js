import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeTools, toolPrefixesToStrip, stripToolBetas, stripsAdvisorTool } from '../src/tool-sanitize.js';

// Issue #814. Claude Code declares its advisor tool (`advisor_20260301`) on
// every request; Amazon Bedrock's Anthropic route answers 400 "tool type
// 'advisor_20260301' is not supported". The strip is opt-in per tool-type
// prefix (`stripRequestFields: ["tools.advisor"]`) and takes the tool's
// tool_choice, history blocks and beta token with it.

const MESSAGES = '/v1/messages';
const JSON_CT = 'application/json';
const ADVISOR = new Set(['advisor']);
const buf = (obj) => Buffer.from(JSON.stringify(obj), 'utf8');
const parse = (b) => JSON.parse(b.toString('utf8'));
const run = (obj, drop = ADVISOR, url = MESSAGES, ct = JSON_CT) => sanitizeTools(buf(obj), url, ct, drop);

const bash = { name: 'Bash', description: 'run', input_schema: { type: 'object' } };
const advisor = (extra = {}) => ({ type: 'advisor_20260301', name: 'advisor', model: 'claude-fable-5-2', ...extra });
const EPHEMERAL = { type: 'ephemeral', ttl: '1h' };

test('stripRequestFields entries of the form tools.<prefix> select the prefixes', () => {
  assert.deepEqual([...toolPrefixesToStrip(['metadata', 'content.tool_addition', 'cache_control.scope', 'tools.advisor'])], ['advisor']);
  assert.equal(toolPrefixesToStrip(['tools.']).size, 0);
  assert.equal(toolPrefixesToStrip(undefined).size, 0);
  assert.equal(toolPrefixesToStrip([42, null]).size, 0);
});

test('stripsAdvisorTool reads the account entry', () => {
  assert.equal(stripsAdvisorTool({ stripRequestFields: ['metadata', 'tools.advisor'] }), true);
  assert.equal(stripsAdvisorTool({ stripRequestFields: ['tools.advisor_2026'] }), true);
  assert.equal(stripsAdvisorTool({ stripRequestFields: ['tools.web_search'] }), false);
  assert.equal(stripsAdvisorTool({ stripRequestFields: ['metadata'] }), false);
  assert.equal(stripsAdvisorTool({}), false);
  assert.equal(stripsAdvisorTool(null), false);
});

test('the reported case: the advisor entry leaves, every other tool stays', () => {
  const out = parse(run({ model: 'm', tools: [bash, advisor()], messages: [{ role: 'user', content: 'hi' }] }));
  assert.deepEqual(out.tools, [bash]);
  assert.deepEqual(out.messages, [{ role: 'user', content: 'hi' }]);
});

test('the tools breakpoint a dropped tool carried moves to the last tool left', () => {
  const out = parse(run({ model: 'm', tools: [bash, advisor({ cache_control: EPHEMERAL })], messages: [] }));
  assert.deepEqual(out.tools, [{ ...bash, cache_control: EPHEMERAL }]);
});

test('tool_choice naming the dropped tool goes; one naming another tool stays', () => {
  const named = parse(run({ model: 'm', tools: [bash, advisor()], tool_choice: { type: 'tool', name: 'advisor' }, messages: [] }));
  assert.equal('tool_choice' in named, false);
  const other = parse(run({ model: 'm', tools: [bash, advisor()], tool_choice: { type: 'tool', name: 'Bash' }, messages: [] }));
  assert.deepEqual(other.tool_choice, { type: 'tool', name: 'Bash' });
  const auto = parse(run({ model: 'm', tools: [bash, advisor()], tool_choice: { type: 'auto' }, messages: [] }));
  assert.deepEqual(auto.tool_choice, { type: 'auto' });
});

test('a body whose only tool leaves loses tools and tool_choice entirely', () => {
  const out = parse(run({ model: 'm', tools: [advisor()], tool_choice: { type: 'any' }, messages: [] }));
  assert.equal('tools' in out, false);
  assert.equal('tool_choice' in out, false);
});

test('the advisor history leaves with the tool: its calls and their results', () => {
  const out = parse(run({ model: 'm', tools: [bash, advisor()], messages: [
    { role: 'user', content: 'plan it' },
    { role: 'assistant', content: [
      { type: 'text', text: 'Let me ask.' },
      { type: 'server_tool_use', id: 'srvtoolu_1', name: 'advisor', input: {} },
      { type: 'advisor_tool_result', tool_use_id: 'srvtoolu_1', content: { type: 'advisor_result', text: 'do X' } },
      { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' }, cache_control: EPHEMERAL },
    ] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'a b' }] },
    { role: 'assistant', content: [
      { type: 'server_tool_use', id: 'srvtoolu_2', name: 'advisor', input: {}, cache_control: EPHEMERAL },
      { type: 'advisor_tool_result', tool_use_id: 'srvtoolu_2', content: { type: 'advisor_result', text: 'ok' } },
    ] },
  ] }));
  assert.deepEqual(out.messages, [
    { role: 'user', content: 'plan it' },
    { role: 'assistant', content: [
      { type: 'text', text: 'Let me ask.' },
      { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' }, cache_control: EPHEMERAL },
    ] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'a b' }] },
  ], 'a message left empty is dropped, not sent with an empty array');
});

test('the breakpoint on a dropped history block moves to the last block left', () => {
  const out = parse(run({ model: 'm', tools: [bash, advisor()], messages: [
    { role: 'assistant', content: [
      { type: 'text', text: 'Asking.' },
      { type: 'server_tool_use', id: 'srvtoolu_1', name: 'advisor', input: {} },
      { type: 'advisor_tool_result', tool_use_id: 'srvtoolu_1', content: { type: 'advisor_result', text: 'x' }, cache_control: EPHEMERAL },
    ] },
  ] }));
  assert.deepEqual(out.messages[0].content, [{ type: 'text', text: 'Asking.', cache_control: EPHEMERAL }]);
});

test("another server tool and its result are not the dropped tool's history", () => {
  const search = { type: 'web_search_20250305', name: 'web_search' };
  const history = [
    { role: 'assistant', content: [
      { type: 'server_tool_use', id: 'srvtoolu_9', name: 'web_search', input: { query: 'q' } },
      { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_9', content: [] },
      { type: 'text', text: 'found' },
    ] },
  ];
  const out = parse(run({ model: 'm', tools: [search, advisor()], messages: history }));
  assert.deepEqual(out.tools, [search]);
  assert.deepEqual(out.messages, history);
});

test('nothing to drop: the same Buffer comes back', () => {
  const cases = [
    { model: 'm', messages: [{ role: 'user', content: 'hi' }] },
    { model: 'm', tools: [bash], messages: [] },
    // An advisor mention in text is not a declared tool.
    { model: 'm', tools: [bash], messages: [{ role: 'user', content: 'type "advisor_20260301"' }] },
    // History alone, without the tool declared, is left as it is.
    { model: 'm', tools: [bash], messages: [{ role: 'assistant', content: [{ type: 'server_tool_use', id: 's', name: 'advisor', input: {} }] }] },
  ];
  for (const obj of cases) {
    const body = buf(obj);
    assert.equal(sanitizeTools(body, MESSAGES, JSON_CT, ADVISOR), body);
  }
});

test('no prefixes, another path, a non-JSON type or an unparseable body: untouched', () => {
  const body = buf({ model: 'm', tools: [bash, advisor()], messages: [] });
  assert.equal(sanitizeTools(body, MESSAGES, JSON_CT, new Set()), body);
  assert.equal(sanitizeTools(body, '/v1/models', JSON_CT, ADVISOR), body);
  assert.equal(sanitizeTools(body, MESSAGES, 'text/plain', ADVISOR), body);
  const broken = Buffer.from('{"tools":[{"type":"advisor_20260301"', 'utf8');
  assert.equal(sanitizeTools(broken, MESSAGES, JSON_CT, ADVISOR), broken);
});

test('a tool only NAMED like the prefix is kept: the type decides', () => {
  const body = buf({ model: 'm', tools: [bash, { type: 'custom', name: 'advisor' }], messages: [] });
  assert.equal(sanitizeTools(body, MESSAGES, JSON_CT, ADVISOR), body);
});

test('the advisor beta token leaves the header, the others stay', () => {
  const headers = { 'anthropic-beta': 'claude-code-20250219, advisor-tool-2026-03-01,interleaved-thinking-2025-05-14' };
  assert.equal(stripToolBetas(headers, ADVISOR), true);
  assert.equal(headers['anthropic-beta'], 'claude-code-20250219,interleaved-thinking-2025-05-14');
});

test('a header left with no token is removed; one without the token is untouched', () => {
  const only = { 'anthropic-beta': 'advisor-tool-2026-03-01' };
  assert.equal(stripToolBetas(only, ADVISOR), true);
  assert.equal('anthropic-beta' in only, false);
  const other = { 'anthropic-beta': 'claude-code-20250219' };
  assert.equal(stripToolBetas(other, ADVISOR), false);
  assert.equal(other['anthropic-beta'], 'claude-code-20250219');
  /** @type {Record<string, string>} */
  const none = {};
  assert.equal(stripToolBetas(none, ADVISOR), false);
  assert.deepEqual(none, {});
  const unlisted = { 'anthropic-beta': 'advisor-tool-2026-03-01' };
  assert.equal(stripToolBetas(unlisted, new Set()), false);
});
