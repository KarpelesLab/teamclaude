// Only src/quota-window.js decides when a quota window ends, so no other file
// under src may write what it decides from: a window's reading, its time, the
// resets stated for it, or the stored refusal. Reading them is fine, and so is
// writing them on an object built in place, which is no account's quota.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { WINDOW_FIELDS } from '../src/quota-window.js';

// acorn is a devDependency. The publish job runs the tests without installing
// any package, so there this check is skipped; ci.yml installs it and runs it.
/** @type {typeof import('acorn').parse | null} */
const parse = await import('acorn').then(m => m.parse, () => null);
const skip = parse ? false : 'acorn is not installed';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const OWNER = 'quota-window.js';

/** @typedef {any} Node  an ESTree node */
/** @typedef {string|RegExp|null} Name  a RegExp where only part of it is written out, null where none is */
/** @typedef {{ props: Name[], fresh: boolean }} Path  the names that lead to a value, and whether they start at an object literal */

const FUNCTIONS = ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'];
const MUTATORS = ['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin'];
/** An account's quota goes by these names. @param {Name|undefined} name */
const isQuota = name => name === 'quota' || name === 'q';
/** @param {Name} name */
const isField = name => (name instanceof RegExp ? WINDOW_FIELDS.some(f => name.test(f)) : name != null && WINDOW_FIELDS.includes(name));

/** @param {Node} node @returns {Node[]} */
const children = node => Object.values(node).flat().filter(v => typeof v?.type === 'string');

/** Each name a pattern binds, with the names that lead to its value. @param {Node} p @param {Name[]} [props] @returns {[string, Name[]][]} */
function bindings(p, props = []) {
  switch (p?.type) {
    case 'Identifier': return [[p.name, props]];
    case 'AssignmentPattern': return bindings(p.left, props);
    case 'RestElement': return bindings(p.argument, props);
    case 'ArrayPattern': return p.elements.flatMap((/** @type {Node} */ e) => bindings(e, [...props, null]));
    case 'ObjectPattern': return p.properties.flatMap((/** @type {Node} */ e) => (e.type === 'RestElement'
      ? bindings(e, props) : bindings(e.value, [...props, e.computed ? null : e.key.name ?? String(e.key.value)])));
    default: return [];
  }
}

/**
 * What declares a name, looked up from the innermost of `scopes` outward.
 * @param {string} name @param {Node[]} scopes
 * @returns {{ init: Node|null, props: Name[], constant: boolean, each: boolean, scopes: Node[] }|null}
 */
function declared(name, scopes) {
  for (let i = scopes.length - 1; i >= 0; i--) {
    const s = scopes[i];
    /** @type {{ id: Node, init: Node|null, constant: boolean }[]} */
    const found = FUNCTIONS.includes(s.type) ? s.params.map((/** @type {Node} */ id) => ({ id, init: null, constant: false })) : [];
    const body = s.type === 'Program' || s.type === 'BlockStatement' ? s.body.map((/** @type {Node} */ b) => b.declaration ?? b)
      : s.type === 'SwitchCase' ? s.consequent : [s.init, s.left];
    for (const d of body) {
      if (d?.type === 'VariableDeclaration') found.push(...d.declarations.map((/** @type {Node} */ v) => ({ id: v.id, init: v.init, constant: d.kind === 'const' })));
    }
    // A loop over an object's values or entries takes its variable from that object.
    const callee = s.type === 'ForOfStatement' ? s.right.callee : null;
    const each = callee?.object?.name === 'Object' && ['values', 'entries'].includes(callee.property.name);
    for (const { id, init, constant } of found) {
      for (const [n, props] of bindings(id)) {
        if (n === name) return each ? { init: s.right.arguments[0], props: [name], constant, each, scopes: scopes.slice(0, i) } : { init, props, constant, each, scopes: scopes.slice(0, i + 1) };
      }
    }
  }
  return null;
}

/** The name a property key stands for. @param {Node} node @param {boolean} computed @param {Node[]} scopes @returns {Name} */
function nameOf(node, computed, scopes) {
  if (!computed) return node.name ?? String(node.value);
  if (node.type === 'Literal') return String(node.value);
  if (node.type === 'Identifier') {
    const d = declared(node.name, scopes);
    return d?.constant && d.init && !d.props.length ? nameOf(d.init, true, d.scopes) : null;
  }
  /** @type {(string|null)[]} */
  let parts = [];
  if (node.type === 'TemplateLiteral') parts = node.quasis.flatMap((/** @type {Node} */ q, /** @type {number} */ i) => (i ? [null, q.value.cooked] : [q.value.cooked]));
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    parts = [node.left, node.right].map(n => { const v = nameOf(n, true, scopes); return typeof v === 'string' ? v : null; });
  }
  if (!parts.some(p => p)) return null;
  return new RegExp(`^${parts.map(p => (p == null ? '.*' : p.replace(/[^\w]/g, '\\$&'))).join('')}$`);
}

/** @param {Node} node @param {Node[]} scopes @returns {Path} */
function pathOf(node, scopes) {
  switch (node?.type) {
    case 'ChainExpression': return pathOf(node.expression, scopes);
    case 'LogicalExpression': return pathOf(node.left, scopes);
    case 'AssignmentExpression': return pathOf(node.operator === '=' ? node.right : node.left, scopes);
    case 'ObjectExpression': return { props: [], fresh: true };
    case 'MemberExpression': {
      const { props, fresh } = pathOf(node.object, scopes);
      return { props: [...props, nameOf(node.property, node.computed, scopes)], fresh };
    }
    case 'Identifier': {
      const d = declared(node.name, scopes);
      const of = d?.init ? pathOf(d.init, d.scopes) : { props: [], fresh: false };
      const props = [...of.props, ...d?.props ?? []];
      const fresh = of.fresh && !!d?.constant;
      return { props: props.length || fresh ? props : [node.name], fresh };
    }
    default: return { props: [], fresh: false };
  }
}

/** The writes of an owned field in one file, as `line: source`. @param {string} text */
function writesIn(text) {
  /** @type {Set<string>} */
  const found = new Set();
  /** @type {Node[]} */
  const stack = [];
  const report = (/** @type {Node} */ node) => found.add(`${node.loc.start.line}: ${text.slice(node.start, node.end).replace(/\s+/g, ' ').slice(0, 120)}`);

  /** Whether the walk is past `if (WINDOW_FIELDS.includes(key)) continue;` for this key. @param {Node|undefined} key */
  const skipsOwned = key => key?.type === 'Identifier' && stack.some((s, i) => s.type === 'BlockStatement'
    && s.body.slice(0, s.body.indexOf(stack[i + 1])).some((/** @type {Node} */ b) => {
      if (b.type !== 'IfStatement' || b.consequent.type !== 'ContinueStatement' || b.test.type !== 'CallExpression') return false;
      const { callee, arguments: args } = b.test;
      return callee.object?.name === 'WINDOW_FIELDS' && callee.property.name === 'includes' && args[0]?.name === key.name;
    }));

  /** @param {Node} node  the write @param {Path} path  what it writes @param {Node} [key]  the last name, where computed */
  const check = (node, { props, fresh }, key) => {
    // A field of the literal itself. What the literal holds can still be shared.
    if (fresh && props.length < 2) return;
    const last = props.at(-1);
    if (props.some(isField) || last === 'quota' || (last === null && isQuota(props.at(-2)) && !skipsOwned(key))) report(node);
  };

  /** @param {Node} node  the write @param {Node} to */
  const target = (node, to) => {
    switch (to?.type) {
      case 'MemberExpression': return check(node, pathOf(to, stack), to.computed ? to.property : undefined);
      case 'ChainExpression': return target(node, to.expression);
      case 'AssignmentPattern': return target(node, to.left);
      case 'RestElement': return target(node, to.argument);
      case 'ArrayPattern': return to.elements.forEach((/** @type {Node} */ e) => target(node, e));
      case 'ObjectPattern': return to.properties.forEach((/** @type {Node} */ p) => target(node, p.value ?? p));
    }
  };

  /** Whether an object literal names an owned field, or a whole quota. @param {Node} o @returns {boolean} */
  const names = o => o.type === 'ObjectExpression' && o.properties.some((/** @type {Node} */ p) => {
    if (p.type === 'SpreadElement') return names(p.argument);
    const name = nameOf(p.key, p.computed, stack);
    return isField(name) || name === 'quota';
  });

  /** @param {Node} node */
  const call = node => {
    const { callee, arguments: args } = node;
    if (callee.type !== 'MemberExpression') return;
    const on = callee.object.name;
    const method = String(nameOf(callee.property, callee.computed, stack));
    if (on === 'Object' && (method === 'assign' || method === 'defineProperties')) {
      const { props, fresh } = pathOf(args[0], stack);
      if (fresh && !props.length) return;
      const from = args.slice(1);
      const written = from.every((/** @type {Node} */ a) => a.type === 'ObjectExpression' && a.properties.every((/** @type {Node} */ p) => p.type === 'Property' && nameOf(p.key, p.computed, stack) != null));
      if (from.some(names) || props.some(isField) || (isQuota(props.at(-1)) && !written)) report(node);
    } else if (['Object', 'Reflect'].includes(on) && ['set', 'deleteProperty', 'defineProperty'].includes(method)) {
      const { props, fresh } = pathOf(args[0], stack);
      check(node, { props: [...props, nameOf(args[1], true, stack)], fresh }, args[1]);
    } else if (MUTATORS.includes(method) && pathOf(callee.object, stack).props.some(isField)) report(node);
  };

  /** @param {Node} node */
  const visit = node => {
    stack.push(node);
    if (node.operator === '??=' && pathOf(node.left, stack).props.at(-1) === 'quota' && node.right.type === 'ObjectExpression' && !node.right.properties.length) { /* an empty quota where there is none */ }
    else if (node.type === 'AssignmentExpression' || node.type === 'ForOfStatement' || node.type === 'ForInStatement') target(node, node.left);
    else if (node.type === 'UpdateExpression' || (node.type === 'UnaryExpression' && node.operator === 'delete')) target(node, node.argument);
    else if (node.type === 'CallExpression') call(node);
    else if (node.type === 'Property' && node.value.type === 'ObjectExpression' && nameOf(node.key, node.computed, stack) === 'quota') {
      // An account's quota copied into a new account with a field changed.
      if (names(node.value) && node.value.properties.some((/** @type {Node} */ p) => p.type === 'SpreadElement' && isQuota(pathOf(p.argument, stack).props.at(-1)))) report(node);
    }
    children(node).forEach(visit);
    stack.pop();
  };
  visit(/** @type {NonNullable<typeof parse>} */ (parse)(text, { ecmaVersion: 'latest', sourceType: 'module', locations: true }));
  return [...found];
}

test('only the window owner writes what decides when a window ends', { skip }, () => {
  const files = readdirSync(SRC, { recursive: true }).map(String).filter(f => /\.[cm]?js$/.test(f) && f !== OWNER);
  assert.ok(files.includes('account-manager.js'));
  assert.deepEqual(files.flatMap(f => writesIn(readFileSync(SRC + f, 'utf8')).map(w => `${f}:${w}`)), []);
});

test('every kind of write is found, for each field', { skip }, () => {
  /** @type {Record<string, (f: string) => string>} */
  const writes = {
    'an assignment': f => `account.quota.${f} = v;`,
    'an assignment through a local name': f => `const held = account.quota; held.${f} = v;`,
    'an assignment through a parameter': f => `function set(q) { q.${f} ??= v; }`,
    'an assignment through a destructured name': f => `const { quota: mine } = account; mine.${f} = v;`,
    'an assignment inside the field': f => `account.quota.${f}.own = v;`,
    'an assignment inside a field taken out first': f => `const { ${f}: held } = account.quota; held[key] = v;`,
    'an assignment to a quoted name': f => `account.quota['${f}'] = v;`,
    'an assignment to a name held in a constant': f => `const f = '${f}'; account.quota[f] = v;`,
    'an increment': f => `account.quota.${f}++;`,
    'a destructuring assignment': f => `({ a: account.quota.${f} } = v);`,
    'a delete': f => `delete account.quota.${f};`,
    'an optional delete': f => `delete account?.quota?.${f};`,
    'Object.assign': f => `Object.assign(account.quota, { ${f}: v });`,
    'Object.assign of the whole quota': f => `Object.assign(account, { quota: { ...account.quota, ${f}: v } });`,
    'Object.defineProperty': f => `Object.defineProperty(account.quota, '${f}', { value: v });`,
    'Reflect.set': f => `Reflect.set(account.quota, '${f}', v);`,
    'a spread into the quota': f => `account.quota = { ...account.quota, ${f}: v };`,
    'a spread into a copy of the account': f => `accounts[0] = { ...account, quota: { ...account.quota, ${f}: v } };`,
  };
  const missed = Object.entries(writes).flatMap(([kind, write]) => WINDOW_FIELDS.filter(f => !writesIn(write(f)).length).map(f => `${kind}: ${f}`));
  assert.deepEqual(missed, []);
});

test('a write whose field is not written out is found', { skip }, () => {
  const missed = [
    'account.quota[`${key}Reset`] = v;',
    'const q = account.quota; q[`${key}SeenAt`] = v;',
    "account.quota[key + 'Reset'] = v;",
    'delete account.quota[`unified${w}`];',
    'account.quota[key] = v;',
    'for (const f of FIELDS) account.quota[f] = saved[f];',
    'for (const f of FIELDS) { if (OTHER.includes(f)) continue; account.quota[f] = v; }',
    'for (const f of FIELDS) { if (WINDOW_FIELDS.includes(g)) continue; account.quota[f] = v; }',
    'Object.assign(account.quota, parsed);',
    'Object.assign(account.quota, { ...parsed });',
    'Object.assign(account.quota, { [key]: v });',
    'account.quota = parsed;',
    'account.quota.resetMarks ??= {};',
    'const q = (account.quota ??= {}); q.unified5hReset = null;',
    'account.quota.unifiedStatusWindows.push(w);',
    'const copy = { ...account.quota }; copy.resetMarks.unified5h = v;',
    'let quota = {}; quota = account.quota; quota.unified5h = v;',
    'for (const mark of Object.values(account.quota.resetMarks ?? {})) mark.own = null;',
    'for (const [, mark] of Object.entries(account.quota.resetMarks)) mark.own = null;',
    'for (const [, { quota }] of Object.entries(accounts)) quota.unified5h = v;',
    'for (const q of Object.values(quotas)) q[key] = v;',
  ].filter(code => !writesIn(code).length);
  assert.deepEqual(missed, []);
});

test('a read, a copy and another field are not writes', { skip }, () => {
  const flagged = [
    'const end = account.quota.unified5hReset;',
    'if (account.quota.unified5h === v) use(account.quota[`${key}Reset`]);',
    'const view = { ...account.quota, unified5hReset: v };',
    'const quota = {}; quota.unified5h = v; quota[`${key}Reset`] = v;',
    'account.quota.tokensLimit = v;',
    'account.quota ??= {};',
    'const limits = (account.quota.codexModelLimits ??= {}); limits[key] = v;',
    'delete account.quota.scopedWeekly[family];',
    'Object.assign(account.quota, { tokensLimit: v });',
    'for (const limit of Object.values(account.quota.codexModelLimits)) limit.used = v;',
    'for (const f of FIELDS) { if (WINDOW_FIELDS.includes(f)) continue; account.quota[f] = v; }',
  ].filter(code => writesIn(code).length);
  assert.deepEqual(flagged, []);
});
