// A stand-in ACP agent for the tests: a program that speaks newline-delimited
// JSON-RPC on stdio the way a coding agent does, with one argument choosing
// how it behaves. No real agent, account or network is involved.
//
// It lives outside `test/` so `node --test` does not run it as a test file.
// Start it with `fakeAcpCommand(mode)`.

import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { fileURLToPath } from 'node:url';

/** Every way the fake can behave. */
export const FAKE_ACP_MODES = Object.freeze([
  'signed-in',     // answers initialize and opens a session
  'needs-login',   // session/new answers -32000 until `authenticate` with method "login"
  'login-fails',   // `authenticate` answers an error that quotes a token
  'terminal-auth', // offers only a terminal sign-in method, and says so on stderr if a client sends authenticate for it
  'asks-client',   // asks the client for a file first and answers initialize only once refused with -32601
  'no-session',    // session/new answers an ordinary error
  'refuses',       // answers initialize with an error
  'exits',         // prints to stderr and exits 3 without answering
  'silent',        // reads and never answers
  'stubborn',      // never answers, and ignores stdin closing and SIGTERM
  'noisy',         // prints a banner and a non-JSON line on stdout before answering
  'reports-env',   // puts what it sees of its environment and folder in its version
  'leaves-child',  // a wrapper: starts a second process, reports its pid as the version, and exits by itself once a session is open
  'leaves-stubborn-child', // the same, with a second process that ignores SIGTERM
  'floods',        // sends requests without end and never reads an answer
  'echoes-secret', // repeats FAKE_ACP_EXTRA on stderr, in its name, title and version, and in its sign-in method
  'echoes-args',   // repeats the arguments after the mode on stderr, then answers like signed-in
  'long-stderr',   // writes FAKE_ACP_EXTRA, a space, as many letters as the argument after the mode says, and a last line on stderr, then answers like signed-in
]);

/**
 * The argument list that starts the fake in one mode.
 * @param {typeof FAKE_ACP_MODES[number]} mode
 * @returns {string[]}
 */
export function fakeAcpCommand(mode) {
  return [process.execPath, fileURLToPath(import.meta.url), mode];
}

/** Run as a program: the agent itself. */
function main() {
  const mode = process.argv[2] || 'signed-in';
  let authenticated = false;
  let askedClient = false;
  /** @type {Record<string, any>|null} */
  let heldInitialize = null;

  const send = (/** @type {Record<string, any>} */ message) => { process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`); };

  if (mode === 'exits') {
    process.stderr.write('fake agent: cannot start, token=sk-demo-should-be-hidden\n');
    process.exit(3);
  }
  if (mode === 'stubborn') {
    process.on('SIGTERM', () => {});
    // Something to keep the process alive after stdin closes.
    setInterval(() => {}, 1 << 30);
  }
  // A test that needs this process's id, and cannot read it from an answer
  // because the mode gives none, listens on a port and is told here. It is
  // sent after the handlers above are in place, so a signal that follows the
  // report finds the process ready for it.
  const reportPort = Number(process.env.FAKE_ACP_REPORT_PORT);
  if (Number.isInteger(reportPort) && reportPort > 0) {
    const socket = connect(reportPort, '127.0.0.1', () => socket.end(`${process.pid}\n`));
    socket.on('error', () => {});
  }
  if (mode === 'noisy') {
    process.stdout.write('Fake Agent v1 starting\n');
    process.stdout.write('{not json\n');
  }
  if (mode === 'floods') {
    // Stdin is never read, so the client's answers pile up on its side.
    let n = 0;
    const pump = () => {
      for (let i = 0; i < 200; i++) send({ id: n++, method: 'fs/read_text_file', params: { path: '/etc/hostname' } });
      setImmediate(pump);
    };
    process.stdout.on('error', () => process.exit(0));
    pump();
    return;
  }

  // The process a wrapper leaves behind. It shares none of the client's pipes
  // (the way a daemonised helper closes what it inherited), stays in the
  // wrapper's process group, and gives up by itself after a minute so a
  // failing test cannot leave it running for good.
  const wrapper = mode === 'leaves-child' || mode === 'leaves-stubborn-child';
  /** @type {import('node:child_process').ChildProcess|null} */
  let left = null;
  /** @type {Promise<void>} */
  let leftReady = Promise.resolve();
  if (wrapper) {
    const script = `${mode === 'leaves-stubborn-child' ? "process.on('SIGTERM', () => {});" : ''}
      setTimeout(() => process.exit(0), 60000);
      process.stdout.write('ready\\n');`;
    left = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
    // Answer nothing until the second process has its signal handler in place.
    leftReady = new Promise((resolve) => { left?.stdout?.once('data', () => resolve()); });
  }

  const secret = process.env.FAKE_ACP_EXTRA ?? '';
  if (mode === 'echoes-secret') process.stderr.write(`fake agent: started with ${secret}\n`);
  if (mode === 'echoes-args') process.stderr.write(`fake agent: arguments ${process.argv.slice(3).join(' ')}\n`);
  if (mode === 'long-stderr') process.stderr.write(`${secret} ${'y'.repeat(Number(process.argv[3]) || 0)}\nfake agent: last line\n`);

  let authMethods = mode === 'terminal-auth'
    ? [{ id: 'tty', name: 'Sign in from a terminal', type: 'terminal' }]
    : [{ id: 'login', name: 'Sign in with Fake', description: 'Opens the fake sign-in' }];
  if (mode === 'echoes-secret') {
    authMethods = [{ id: `login ${secret}`, name: `Sign in as ${secret}`, description: `Uses ${secret}` }];
  }

  const answerInitialize = (/** @type {Record<string, any>} */ message) => {
    // Short on purpose: a client is free to shorten a version it shows.
    const seen = [
      `vars=${Object.keys(process.env).filter((n) => /^(TEAMCLAUDE|TEAMROUTER)_/i.test(n)).length}`,
      `extra=${process.env.FAKE_ACP_EXTRA ?? 'none'}`,
      `fs=${message.params?.clientCapabilities?.fs?.readTextFile}`,
      `term=${message.params?.clientCapabilities?.terminal}`,
    ].join(' ');
    send({
      id: message.id,
      result: {
        protocolVersion: 1,
        agentInfo: mode === 'echoes-secret'
          ? { name: `fake ${secret}`, title: `Fake ${secret}`, version: `1 ${secret}` }
          : { name: 'fake-agent', title: 'Fake Agent', version: wrapper ? String(left?.pid) : mode === 'reports-env' ? seen : '1.2.3' },
        authMethods,
      },
    });
  };

  const onMessage = (/** @type {Record<string, any>} */ message) => {
    if (mode === 'silent' || mode === 'stubborn') return;
    // The client's answer to the request this agent made.
    if (message.method === undefined && message.id === 'ask-1') {
      if (heldInitialize && message.error?.code === -32601) answerInitialize(heldInitialize);
      return;
    }
    if (message.method === 'initialize') {
      if (mode === 'refuses') return send({ id: message.id, error: { code: -32600, message: 'unsupported client' } });
      if (mode === 'asks-client' && !askedClient) {
        askedClient = true;
        heldInitialize = message;
        // A notification first (no id, so no answer is due), then a request.
        send({ method: 'session/update', params: { note: 'hello' } });
        return send({ id: 'ask-1', method: 'fs/read_text_file', params: { path: '/etc/hostname' } });
      }
      if (wrapper) return void leftReady.then(() => answerInitialize(message));
      return answerInitialize(message);
    }
    if (mode === 'echoes-secret' && message.method === 'authenticate') {
      // Only the id exactly as this agent offered it signs in.
      authenticated = message.params?.methodId === `login ${secret}`;
      return send(authenticated ? { id: message.id, result: {} } : { id: message.id, error: { code: -32602, message: `no method for ${secret}` } });
    }
    if (message.method === 'authenticate') {
      if (mode === 'terminal-auth') process.stderr.write('fake agent: a client sent authenticate for a terminal method\n');
      if (mode === 'login-fails') return send({ id: message.id, error: { code: -32603, message: 'sign-in failed for token=sk-demo-should-be-hidden' } });
      authenticated = message.params?.methodId === 'login';
      return send(authenticated ? { id: message.id, result: {} } : { id: message.id, error: { code: -32602, message: 'unknown method' } });
    }
    if (message.method === 'session/new') {
      if (mode === 'no-session') return send({ id: message.id, error: { code: -32603, message: 'workspace is not trusted' } });
      if ((mode === 'needs-login' || mode === 'login-fails' || mode === 'terminal-auth' || mode === 'echoes-secret') && !authenticated) {
        return send({ id: message.id, error: { code: -32000, message: 'Authentication required' } });
      }
      if (wrapper) {
        // The wrapper is done once the session is open, and leaves its second
        // process running.
        return void process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'fake-session-1' } })}\n`, () => process.exit(0));
      }
      return send({ id: message.id, result: { sessionId: 'fake-session-1' } });
    }
    if (message.id != null) send({ id: message.id, error: { code: -32601, message: 'Method not found' } });
  };

  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (!line.trim()) continue;
      try { onMessage(JSON.parse(line)); } catch { /* not a message */ }
    }
  });
  // An agent ends when its client closes stdin.
  process.stdin.on('end', () => { if (mode !== 'stubborn') process.exit(0); });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
