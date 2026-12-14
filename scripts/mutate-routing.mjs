#!/usr/bin/env node
// Mutation testing of the routing decision code.
//
// Each mutant is one small edit to a function in SCOPE below: a comparison
// flipped, a condition forced true or false, a block emptied, a call dropped.
// The script applies one mutant at a time and runs the test files that execute
// the mutated function on the unmodified tree, cheapest first, until one fails.
// A mutant no test file fails on survives: the suite would not notice that
// change to the code.
//
//   node scripts/mutate-routing.mjs [--only <file or function>] [--jobs N] [--json <file>]
//
//   --only   one file of the scope (`--only rollover.js`) or one function
//            (`--only AccountManager._spendLimit`)
//   --jobs   mutants run in parallel, each job in its own copy (default 1)
//   --json   also write each mutant's result, with its source offsets, to <file>
//
// Every job copies the tree, without .git and node_modules, under the system
// temp directory, so the checkout itself is never edited. Test processes get
// only PATH from the environment, and an empty HOME. Before the mutants
// run, every test file runs once on the unmodified copy with V8 coverage on,
// to find which files execute which function.
//
// Needs a POSIX shell: each test process runs under `sh -c ulimit`.
//
// Exit 0 when the run completes, survivors or not; 130 on SIGINT and 143 on
// SIGTERM; 1 for any other failure.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

// Imported with `import()`, so a missing install is reported in one line
// rather than as a module-resolution stack trace.
const acorn = await import('acorn').catch(e => {
  if (e.code === 'ERR_MODULE_NOT_FOUND') return null;
  throw e;
});

// Whole modules of the routing decision code, or the named functions of one.
const SCOPE = [
  { file: 'band-decision.js', functions: '*' },
  { file: 'rollover.js', functions: '*' },
  {
    file: 'account-manager.js',
    functions: [
      'AccountManager._pickActiveAccount',
      'AccountManager._selectForSession',
      'AccountManager._pickLeastLoaded',
      'AccountManager._pickLeastLoadedEven',
      'AccountManager._belowBandFloor',
      'AccountManager._bandedCandidates',
      'AccountManager._topPressureBand',
      'AccountManager._bandSnapshot',
      'AccountManager._rankedPressures',
      'AccountManager._rankedReset',
      'AccountManager._rankingReset',
      'AccountManager._deadline',
      'AccountManager._spendLimit',
      'AccountManager._governingBucket',
      'AccountManager._governingWindow',
      'AccountManager._governingWeekly',
      'AccountManager._scopedWeekly',
      'AccountManager._restOn',
      'AccountManager._firstSightOn',
      'AccountManager._moveObs',
      'AccountManager._anyJumped',
      'AccountManager._newRoll',
      'AccountManager.observedGeneration',
      'AccountManager.confirmStay',
      'AccountManager._releaseHeld',
      'AccountManager._restOnCurrent',
      'AccountManager._restOnPin',
      'AccountManager._pinRolledOver',
      'AccountManager._jumped',
      'AccountManager._noteHeldRollover',
      'AccountManager._heldRolloverReason',
      'AccountManager._switchOnSessionReset',
      'AccountManager.exportAffinityState',
      'AccountManager.restoreAffinityState',
      'AccountManager._affinityAccounts',
    ],
  },
  {
    file: 'session-tracker.js',
    functions: [
      'affinityRow',
      'affinityAccount',
      'SessionTracker.exportAffinity',
      'SessionTracker.restoreAffinity',
      'SessionTracker.pinnedAccount',
      'SessionTracker.refsFor',
      'SessionTracker.pinnedAccounts',
      'SessionTracker.activeCountFor',
      'SessionTracker._pinCounts',
      'SessionTracker._pinsInclude',
      'SessionTracker.touch',
      'SessionTracker._isActive',
      'SessionTracker._isExpired',
    ],
  },
];

const USAGE = 'usage: node scripts/mutate-routing.mjs [--only <file or function>] [--jobs N] [--json <file>]\n';

// ---- mutants -----------------------------------------------------------------

const EQ = { '<': ['<=', '>='], '<=': ['<', '>'], '>': ['>=', '<='], '>=': ['>', '<'], '===': ['!=='], '!==': ['==='], '==': ['!='], '!=': ['=='] };
const AR = { '+': ['-'], '-': ['+'], '*': ['/'], '/': ['*'], '%': ['*'] };
const LG = { '&&': ['||'], '||': ['&&'], '??': ['&&'] };
const AS = { '+=': ['-='], '-=': ['+='], '*=': ['/='], '/=': ['*='], '&&=': ['||='], '||=': ['&&='], '??=': ['&&='] };
const ME = { some: 'every', every: 'some', startsWith: 'endsWith', endsWith: 'startsWith', min: 'max', max: 'min', trimStart: 'trimEnd', trimEnd: 'trimStart' };
const ME_DROP = new Set(['filter', 'sort', 'reverse', 'slice', 'toSorted', 'toReversed']);
const PARSE = { ecmaVersion: 'latest', sourceType: 'module' };

const norm = s => s.replace(/\s+/g, ' ').trim();
const short = s => (s.length > 120 ? `${s.slice(0, 60)}...${createHash('sha256').update(s).digest('hex').slice(0, 10)}` : s);
const isFunction = n => /Function/.test(n.type);
const isConsoleCall = n => n.type === 'CallExpression' && n.callee.type === 'MemberExpression' && n.callee.object.name === 'console';
const isModuleDecl = n => n.type === 'ImportDeclaration' || n.type === 'ExportAllDeclaration' || (n.type === 'ExportNamedDeclaration' && n.source);

// Pre-order in acorn's own key order, so the mutants of a file always list in
// the same order.
function walk(node, parent, stack, visit) {
  if (!node || typeof node.type !== 'string') return;
  if (visit(node, parent, stack) === false) return;
  stack.push(node);
  for (const k of Object.keys(node)) {
    if (k === 'loc' || k === 'start' || k === 'end') continue;
    const v = node[k];
    if (Array.isArray(v)) for (const c of v) walk(c, node, stack, visit);
    else if (v && typeof v.type === 'string') walk(v, node, stack, visit);
  }
  stack.pop();
}

// The name a function node is known by, or null for an anonymous one.
function fnName(node, parent, stack) {
  if (node.type === 'FunctionDeclaration' && node.id) return node.id.name;
  if (parent?.type === 'MethodDefinition' && parent.value === node) {
    const c = stack[stack.length - 3]?.id?.name ?? '<class>';
    const k = parent.key.name ?? parent.key.value ?? '<computed>';
    const pre = parent.kind === 'get' || parent.kind === 'set' ? `${parent.kind} ` : parent.static ? 'static ' : '';
    return `${c}.${pre}${k}`;
  }
  if ((node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression') && parent?.type === 'VariableDeclarator' && parent.id.type === 'Identifier') {
    // A local arrow belongs to its enclosing function, not to a scope of its own.
    return stack.some(isFunction) ? null : parent.id.name;
  }
  return null;
}

/**
 * The mutants of `text`. `functions` is '*' (every function; a mutant's scope
 * is its innermost named function, `<outer>::<inner>` when nested, or
 * `<module>`) or a list of names (the scope is the outermost listed function).
 * @param {string} text
 * @param {string} file
 * @param {'*' | string[]} functions
 */
function listMutants(text, file, functions) {
  const tokens = [];
  const ast = acorn.parse(text, { ...PARSE, locations: true, onToken: tokens });
  const wanted = functions === '*' ? null : new Set(functions);
  const found = new Set();
  const ambiguous = new Set();
  const candidates = [];
  const scopes = new WeakMap();
  // Logical expressions that form an if/ternary/loop test, reached from the
  // test through && and || only.
  const testLogic = new WeakSet();

  const add = (node, scope, op, start, end, replacement) => {
    candidates.push({
      file, scope, op,
      from: short(norm(text.slice(start, end))),
      to: short(norm(replacement)),
      line: node.loc.start.line,
      start, end, replacement,
    });
  };
  // Tokens skip comments, which may contain the operator's text.
  const tokenAt = (from, to, value) => {
    let lo = 0;
    let hi = tokens.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tokens[mid].start < from) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < tokens.length && tokens[i].end <= to; i++) {
      if (tokens[i].value === value) return tokens[i].start;
    }
    return null;
  };
  const operatorAt = node => tokenAt(node.left.end, node.right.start, node.operator);
  const swapOperator = (node, at, r) => text.slice(node.start, at) + r + text.slice(at + node.operator.length, node.end);
  const reparse = (node, bare) => {
    try {
      return acorn.parse(text.slice(0, node.start) + bare + text.slice(node.end), PARSE);
    } catch {
      return null;
    }
  };
  // Text put in place of a node can regroup with its neighbors; parenthesize it
  // unless it reparses as one node.
  const group = (node, bare) => {
    const ast = reparse(node, bare);
    const end = node.start + bare.length;
    let intact = false;
    if (ast) {
      walk(ast, null, [], n => {
        if (n.start === node.start && n.end === end) intact = true;
        return !intact && n.start <= node.start && n.end >= end;
      });
    }
    return intact ? bare : `(${bare})`;
  };
  const unwrap = (node, inner) => group(node, text.slice(inner.start, inner.end));
  // && binds tighter than ||, and ?? mixes with neither unparenthesized, so a
  // logical swap can regroup with the expression around it or with its operands.
  const swapLogical = (node, at, r) => {
    const swapped = group(node, swapOperator(node, at, r));
    if (reparse(node, swapped)) return swapped;
    const side = n => (n.type === 'LogicalExpression' ? `(${text.slice(n.start, n.end)})` : text.slice(n.start, n.end));
    return group(node, text.slice(node.start, node.left.start) + side(node.left) + text.slice(node.left.end, at) + r
      + text.slice(at + node.operator.length, node.right.start) + side(node.right) + text.slice(node.right.end, node.end));
  };
  const markTest = t => {
    if (t?.type === 'LogicalExpression' && t.operator !== '??') testLogic.add(t);
  };

  walk(ast, null, [], (node, parent, stack) => {
    let sc = parent ? scopes.get(parent) : wanted ? null : '<module>';
    if (isFunction(node)) {
      const n = fnName(node, parent, stack);
      const label = !n ? null : !wanted ? (sc !== '<module>' ? `${sc}::${n}` : n) : !sc && wanted.has(n) ? n : null;
      if (label) {
        if (found.has(label)) ambiguous.add(label);
        sc = label;
        found.add(label);
      }
    }
    scopes.set(node, sc);
    if (!sc) return;
    // A log line is not a routing decision.
    if (isConsoleCall(node) || isModuleDecl(node)) return false;
    // A mutant that replaces all of `n`.
    const put = (op, r, n = node) => add(n, sc, op, n.start, n.end, r);
    const o = node.operator;
    switch (node.type) {
      case 'BinaryExpression': {
        const at = operatorAt(node);
        if (at === null) break;
        for (const r of EQ[o] ?? []) put('EqualityOperator', swapOperator(node, at, r));
        const strOperand = [node.left, node.right].some(n => (n.type === 'Literal' && typeof n.value === 'string') || n.type === 'TemplateLiteral');
        if (!strOperand) {
          for (const r of AR[o] ?? []) put('ArithmeticOperator', swapOperator(node, at, r));
        }
        break;
      }
      case 'LogicalExpression': {
        const at = operatorAt(node);
        if (at !== null) {
          for (const r of LG[o]) put('LogicalOperator', swapLogical(node, at, r));
        }
        if (!testLogic.has(node)) break;
        // true for an && operand and false for an || one: the other value
        // short-circuits the whole test, which ConditionalExpression covers.
        const r = o === '&&' ? 'true' : 'false';
        for (const operand of [node.left, node.right]) {
          markTest(operand);
          if (norm(text.slice(operand.start, operand.end)) !== r) put('LogicalOperand', r, operand);
        }
        break;
      }
      case 'IfStatement':
      case 'ConditionalExpression':
        markTest(node.test);
        put('ConditionalExpression', 'true', node.test);
        put('ConditionalExpression', 'false', node.test);
        break;
      case 'WhileStatement':
      case 'DoWhileStatement':
      case 'ForStatement':
        markTest(node.test);
        if (node.test) put('ConditionalExpression', 'false', node.test);
        break;
      case 'Literal':
        if (typeof node.value === 'boolean') put('BooleanLiteral', String(!node.value));
        break;
      case 'UnaryExpression':
        if (o === '!') put('BooleanLiteral', unwrap(node, node.argument));
        if (o === '-' || o === '+') put('UnaryOperator', (o === '-' ? '+' : '-') + text.slice(node.argument.start, node.end));
        break;
      case 'UpdateExpression': {
        const r = o === '++' ? '--' : '++';
        put('UpdateOperator', node.prefix ? r + text.slice(node.argument.start, node.end) : text.slice(node.start, node.argument.end) + r);
        break;
      }
      case 'AssignmentExpression': {
        const at = AS[o] ? operatorAt(node) : null;
        if (at !== null) {
          for (const r of AS[o]) put('AssignmentOperator', swapOperator(node, at, r));
        }
        break;
      }
      case 'BlockStatement':
        if (node.body.length) put('BlockStatement', '{}');
        break;
      case 'MemberExpression': {
        const s = node.optional ? tokenAt(node.object.end, node.property.start, '?.') : null;
        if (s !== null) put('OptionalChaining', text.slice(node.start, s) + (node.computed ? '' : '.') + text.slice(s + 2, node.end));
        break;
      }
      case 'CallExpression': {
        const c = node.callee;
        if (c.type !== 'MemberExpression' || c.computed || c.property.type !== 'Identifier') break;
        const m = c.property.name;
        if (ME[m]) put('MethodExpression', text.slice(node.start, c.property.start) + ME[m] + text.slice(c.property.end, node.end));
        if (ME_DROP.has(m)) put('MethodExpression', unwrap(node, c.object));
        break;
      }
      case 'SwitchCase':
        if (node.consequent.length) {
          add(node, sc, 'SwitchCase', node.consequent[0].start, node.consequent.at(-1).end, '');
        }
        break;
      case 'ExpressionStatement': {
        const e = node.expression.type === 'ChainExpression' ? node.expression.expression : node.expression;
        if (e.type === 'CallExpression' && !isConsoleCall(e)) put('CallStatement', ';');
        break;
      }
      case 'ArrowFunctionExpression':
        if (node.expression && !(node.body.type === 'Identifier' && node.body.name === 'undefined')) {
          add(node, sc, 'ArrowFunction', node.body.start, node.body.end, 'undefined');
        }
        break;
    }
  });

  const parses = m => {
    try {
      acorn.parse(applyMutant(text, m), PARSE);
      return true;
    } catch {
      return false;
    }
  };
  const mutants = candidates.filter(parses);
  const missing = wanted ? [...wanted].filter(n => !found.has(n)) : [];
  return { mutants, dropped: candidates.length - mutants.length, missing, ambiguous: [...ambiguous] };
}

function applyMutant(text, m) {
  return text.slice(0, m.start) + m.replacement + text.slice(m.end);
}

// Exported so the mutant list can be checked without running anything.
export { SCOPE, listMutants, applyMutant };

// ---- running -----------------------------------------------------------------

function die(code, msg) {
  process.stderr.write(`mutate-routing: ${msg}\n`);
  process.exit(code);
}

async function main() {
  const options = {
    only: { type: 'string' },
    jobs: { type: 'string', default: '1' },
    json: { type: 'string' },
    help: { type: 'boolean' },
  };
  let args;
  try {
    args = parseArgs({ options }).values;
  } catch (e) {
    die(1, `${e.message}\n${USAGE}`);
  }
  if (args.help) {
    process.stdout.write(USAGE);
    return;
  }
  const jobs = Number(args.jobs);
  if (!Number.isInteger(jobs) || jobs < 1) die(1, '--jobs must be a positive integer');
  if (!acorn) die(1, 'acorn is not installed; run `npm install` first');

  const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const srcText = new Map();
  const all = [];
  let dropped = 0;
  for (const { file, functions } of SCOPE) {
    let text;
    try {
      text = readFileSync(join(root, 'src', file), 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') die(1, `SCOPE names src/${file}, which does not exist`);
      throw e;
    }
    srcText.set(file, text);
    const r = listMutants(text, file, functions);
    if (r.missing.length) die(1, `src/${file}: scope names not found: ${r.missing.join(', ')}`);
    if (r.ambiguous.length) die(1, `src/${file}: scope names ambiguous: ${r.ambiguous.join(', ')}`);
    all.push(...r.mutants);
    dropped += r.dropped;
  }
  const mutants = args.only ? all.filter(m => m.file === args.only || m.scope === args.only) : all;
  if (!mutants.length) die(1, `--only ${args.only} names no file or function of the scope`);

  // Real path, because coverage reports the module URLs node resolved.
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'tc-mutate-')));
  const children = new Set();
  const killGroup = child => {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // The group has already exited.
    }
  };
  const cleanup = () => {
    for (const c of children) killGroup(c);
    rmSync(work, { recursive: true, force: true });
  };
  const fail = msg => {
    cleanup();
    die(1, msg);
  };
  process.on('SIGINT', () => {
    cleanup();
    process.exit(130);
  });
  process.on('SIGTERM', () => {
    cleanup();
    process.exit(143);
  });
  process.stderr.write(`mutate-routing: ${mutants.length} mutants, ${jobs} job(s), working in ${work}\n`);
  try {
    await run({ root, srcText, all, mutants, dropped, jobs, work, children, killGroup, fail, json: args.json });
  } catch (e) {
    fail(e.message);
  }
  cleanup();
}

async function run({ root, srcText, all, mutants, dropped, jobs, work, children, killGroup, fail, json }) {
  const jobDirs = Array.from({ length: jobs }, (_, j) => {
    const d = join(work, `j${j}`);
    // Links are copied as files: a copied link would point back into the
    // checkout, so a mutant would be written there and coverage would report
    // the checkout's path rather than the copy's.
    cpSync(root, join(d, 'tree'), {
      recursive: true,
      dereference: true,
      filter: p => !['.git', 'node_modules'].includes(basename(p)),
    });
    mkdirSync(join(d, 'home'));
    return d;
  });

  // Tests read many variables (a config path, a proxy, a filter that narrows a
  // model's rows), and one exported for other work would change what the tests
  // check.
  const baseEnv = { PATH: process.env.PATH };
  const envFor = (d, extra = {}) => ({ ...baseEnv, HOME: join(d, 'home'), ...extra });

  // Each test process runs in its own process group, so a timeout also ends
  // the processes it spawns. The limit is CPU time, which leaves out time spent
  // waiting for a core on a busy machine; RLIMIT_CPU binds each process alone,
  // so a failing run whose processes used the limit between them counts as
  // timed out too. The wall clock only ends a run that waits without computing.
  // A limit that cannot be set (a lower hard limit is inherited) would leave
  // the lower one in force and turn timeouts into kills.
  const LIMITED = 'ulimit -t "$1" || { echo nolimit >&3; exit 1; }; shift; "$@" 3>&-; s=$?; times >&3; exit $s';
  // A test process the host ended (the OOM killer, a stop) says nothing about
  // the mutant, and read as a kill it would hide a survivor. A process that
  // aborts or crashes by itself still counts as a kill.
  const EXTERNAL = new Set(['SIGKILL', 'SIGTERM', 'SIGINT', 'SIGHUP']);
  const signalName = n => Object.keys(constants.signals).find(k => constants.signals[k] === n);
  // The test runner reports a test file's process ended by a signal in that
  // file's TAP diagnostics.
  const TAP_SIGNAL = /^\s+signal: '(SIG[A-Z0-9]+)'\s*$/;
  // The runner itself exits 1 on SIGTERM or SIGINT without reporting either,
  // so a failure counts only when some test reported one. A TODO test that
  // fails prints `not ok` too, and is not a failure.
  const TAP_NOT_OK = /^\s*not ok /;
  const TAP_TODO = /(?<!\\)#\s*(TODO|SKIP)\b/i;
  // No per-test timeout: one would end a slow test by wall time and count it
  // as a kill, so a test that hangs is left to the CPU limit.
  const testCmd = file => [process.execPath, '--test', '--import', './test-helpers/isolate-env.js', '--test-reporter=tap', file];

  const exec = (cmd, d, env, { cpu, wall }, what) => new Promise(done => {
    const t0 = Date.now();
    const limit = Math.ceil(cpu);
    const child = spawn('sh', ['-c', LIMITED, 'test', String(limit), ...cmd],
      { cwd: join(d, 'tree'), env, detached: true, stdio: ['ignore', 'pipe', 'ignore', 'pipe'] });
    children.add(child);
    let times = '';
    let line = '';
    let tapSignal = null;
    let notOk = false;
    let walled = false;
    child.on('error', e => fail(`${what}: ${e.message}`));
    child.stdout.on('data', b => {
      const lines = (line + b).split('\n');
      line = lines.pop();
      for (const l of lines) {
        tapSignal ??= l.match(TAP_SIGNAL)?.[1] ?? null;
        if (TAP_NOT_OK.test(l) && !TAP_TODO.test(l)) notOk = true;
      }
    });
    child.stdio[3].on('data', b => {
      times += b;
    });
    const timer = setTimeout(() => {
      walled = true;
      killGroup(child);
    }, wall * 1000);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      children.delete(child);
      if (times === 'nolimit\n') fail(`${what}: could not set its CPU time limit to ${limit} s`);
      // `times` prints the shell's user and system time, then its children's,
      // with the locale's decimal separator.
      const t = [...times.matchAll(/(\d+)m(\d+(?:[.,]\d+)?)s/g)].map(m => 60 * Number(m[1]) + Number(m[2].replace(',', '.')));
      const used = t.length === 4 ? Math.round((t[2] + t[3]) * 1000) / 1000 : null;
      // A process the limit ended can be accounted a few milliseconds under it.
      const timedOut = walled || (code !== 0 && used !== null && used > limit - 0.5);
      const sig = code === null ? signal : code > 128 ? signalName(code - 128) : null;
      const ended = [sig, tapSignal].find(s => EXTERNAL.has(s));
      if (!timedOut && ended) fail(`${what}: ended by ${ended}, which this script did not send`);
      // Without the CPU time a timeout cannot be told from a kill.
      if (!walled && used === null) fail(`${what}: could not read the CPU time it used from ${JSON.stringify(times)}`);
      if (!timedOut && code !== 0 && !notOk) fail(`${what}: exited ${code ?? signal} with no failing test reported`);
      done({ exit: timedOut ? 'timeout' : code, cpu: used, secs: (Date.now() - t0) / 1000 });
    });
  });
  // A surviving mutant runs each test file to the end, as the unmodified run
  // did. The limit is a multiple of that run's CPU time, measured with every
  // job running at once; the floor covers files that take under ten seconds.
  const limits = cpu => {
    const c = Math.max(3 * cpu, 30);
    return { cpu: c, wall: 3 * c };
  };
  const BASELINE = { cpu: 900, wall: 900 };
  const pool = (items, fn) => {
    let next = 0;
    const worker = async d => {
      while (next < items.length) {
        const i = next++;
        await fn(items[i], d, i);
      }
    };
    return Promise.all(jobDirs.map(worker));
  };

  // Each test file runs alone on the unmodified tree with its own coverage
  // directory, which the processes it spawns inherit. A file covers a scope
  // when a function of that name enclosing the scope's first mutant ran.
  const key = m => `${m.file}|${m.scope}`;
  const firstAt = new Map();
  for (const m of all) firstAt.set(key(m), Math.min(firstAt.get(key(m)) ?? Infinity, m.start));
  const scopes = [...new Set(mutants.map(key))];
  const testFiles = readdirSync(join(root, 'test'))
    .filter(f => f.endsWith('.test.js') || f.endsWith('.test.mjs'))
    .map(f => `test/${f}`)
    .sort();
  const cost = new Map();
  const unusable = [];
  const covers = new Map(scopes.map(k => [k, []]));
  process.stderr.write(`mutate-routing: coverage pass over ${testFiles.length} test files\n`);
  await pool(testFiles, async (f, d, i) => {
    const cov = join(work, `cov${i}`);
    const r = await exec(testCmd(f), d, envFor(d, { NODE_V8_COVERAGE: cov }), BASELINE, `${f} on the unmodified tree`);
    const entries = existsSync(cov) ? readdirSync(cov).flatMap(c => JSON.parse(readFileSync(join(cov, c), 'utf8')).result) : [];
    rmSync(cov, { recursive: true, force: true });
    if (r.exit !== 0) {
      unusable.push(f);
      return;
    }
    cost.set(f, r.cpu ?? r.secs);
    for (const k of scopes) {
      const [file, scope] = k.split('|');
      const url = pathToFileURL(join(d, 'tree', 'src', file)).href;
      // V8 names a method by its bare name, a class method sometimes as `Class.name`.
      const name = scope.split('::').pop().split('.').pop().replace(/^(static |get |set )+/, '');
      const at = firstAt.get(k);
      const ran = entries.filter(e => e.url === url).some(e => scope === '<module>' || e.functions.some(fn =>
        (fn.functionName === name || fn.functionName.endsWith(` ${name}`)) && fn.ranges[0].count > 0
        && fn.ranges[0].startOffset <= at && at < fn.ranges[0].endOffset));
      if (ran) covers.get(k).push(f);
    }
  });
  unusable.sort();
  if (!cost.size) fail('no test file passes on the unmodified tree');
  for (const fs of covers.values()) fs.sort((a, b) => cost.get(a) - cost.get(b) || (a < b ? -1 : 1));

  const results = new Array(mutants.length);
  await pool(mutants, async (m, d, i) => {
    const path = join(d, 'tree', 'src', m.file);
    const text = srcText.get(m.file);
    // This also catches a copy that a previous mutant's restore left wrong.
    if (readFileSync(path, 'utf8') !== text) fail(`${path} no longer matches the source the mutants were listed from`);
    const res = { outcome: 'survived', test: null, covered: covers.get(key(m)).length > 0 };
    try {
      writeFileSync(path, applyMutant(text, m));
      for (const f of covers.get(key(m))) {
        const r = await exec(testCmd(f), d, envFor(d), limits(cost.get(f)), `${f} on src/${m.file}:${m.line}`);
        if (r.exit === 0) continue;
        res.outcome = r.exit === 'timeout' ? 'timeout' : 'killed';
        res.test = f;
        break;
      }
    } finally {
      writeFileSync(path, text);
    }
    results[i] = res;
    const how = res.outcome === 'survived'
      ? (res.covered ? '' : ' (no test file runs it)')
      : ` ${res.outcome === 'killed' ? 'by' : 'in'} ${res.test}`;
    process.stdout.write(`src/${m.file}:${m.line} ${m.op} ${JSON.stringify(m.from)} -> ${JSON.stringify(m.to)} ${res.outcome}${how}\n`);
  });

  const rows = mutants.map((m, i) => ({ ...m, ...results[i] }));
  const count = o => rows.filter(r => r.outcome === o).length;
  const uncovered = rows.filter(r => !r.covered).length;
  process.stdout.write(`\n${rows.length} mutants: ${count('killed')} killed, ${count('survived')} survived`
    + ` (${uncovered} run by no test file), ${count('timeout')} timed out (not counted as killed)\n`);
  if (dropped) process.stdout.write(`${dropped} mutants that do not parse were skipped\n`);
  if (unusable.length) process.stdout.write(`failing or timing out on the unmodified tree, so not used: ${unusable.join(' ')}\n`);
  if (json) writeFileSync(json, JSON.stringify(rows, null, 1) + '\n');
}

const real = p => {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
};
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) await main();
