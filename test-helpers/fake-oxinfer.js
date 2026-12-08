import { chmod, mkdtemp, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A stand-in for the oxinfer executable, for the local-AI tests. It is a Node
// script with this Node as its interpreter, written into a fresh directory and
// named in `localAI.binary`, so LocalAI launches it as it would the real one:
// an argument array, no shell, the environment local-ai.js builds.
//
// It does what TeamClaude relies on oxinfer doing: binds a loopback port the
// OS picks, prints the `[API: http://127.0.0.1:PORT/v1 ...]` line once bound,
// answers GET /health without a key, and requires its per-launch key
// (OXINFER_API_KEY) on everything else. It serves /v1/messages, the image and
// embeddings endpoints, and records what it was sent.
//
// Steered by marker files in its own directory, since the environment it gets
// is the allowlisted one: `exit-after-reply` makes it exit 0 once it has
// answered a request (oxinfer's idle shutdown), `crash-after-reply` exit 3.
// Each launch writes `launch-<pid>.json` (its argv and environment); each
// request is a line in `requests.jsonl`.

// A 1x1 transparent PNG.
export const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const SCRIPT = `
const http = require('http');
const fs = require('fs');
const path = require('path');
const dir = __dirname;
const key = process.env.OXINFER_API_KEY;
fs.writeFileSync(path.join(dir, 'launch-' + process.pid + '.json'), JSON.stringify({ argv: process.argv.slice(2), env: process.env }));
const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"status":"ok","degraded":false,"warnings":[]}');
    return;
  }
  const presented = req.headers['x-api-key'] || String(req.headers.authorization || '').replace(/^Bearer /, '');
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    fs.appendFileSync(path.join(dir, 'requests.jsonl'), JSON.stringify({ pid: process.pid, url: req.url, method: req.method, headers: req.headers, body, keyOk: presented === key }) + '\\n');
    if (presented !== key) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":{"type":"authentication_error","message":"bad key"}}');
      return;
    }
    const exitAfter = fs.existsSync(path.join(dir, 'exit-after-reply')) ? 0
      : fs.existsSync(path.join(dir, 'crash-after-reply')) ? 3 : null;
    if (exitAfter != null) res.on('finish', () => setImmediate(() => process.exit(exitAfter)));
    res.setHeader('connection', 'close');
    if (req.url.startsWith('/v1/messages')) {
      const model = JSON.parse(body).model;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_local', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'hi from local' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
    } else if (req.url === '/v1/images/generations') {
      const n = JSON.parse(body).n || 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ created: 0, data: Array.from({ length: n }, () => ({ b64_json: ${JSON.stringify(PNG_1X1)} })) }));
    } else if (req.url === '/v1/embeddings') {
      res.writeHead(200, { 'content-type': 'application/json', 'x-internal': 'not for the client' });
      res.end(JSON.stringify({ object: 'list', data: [{ object: 'embedding', index: 0, embedding: [0.25] }] }));
    } else {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"no such route"}}');
    }
  });
});
server.listen(0, '127.0.0.1', () => {
  process.stderr.write('[platform: fake]\\n[API: http://127.0.0.1:' + server.address().port + '/v1 (OpenAI-compatible), Authorization: Bearer KEY]\\n');
});
process.on('SIGTERM', () => process.exit(0));
`;

/**
 * Write the fake oxinfer into a fresh directory.
 * @returns {Promise<{ dir: string, binary: string }>}
 */
export async function writeFakeOxinfer() {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-fake-oxinfer-'));
  const binary = join(dir, 'oxinfer');
  await writeFile(binary, `#!${process.execPath}\n${SCRIPT}`);
  await chmod(binary, 0o755);
  return { dir, binary };
}

/** Set or clear one of the marker files. */
export async function setMarker(dir, name, on) {
  if (on) await writeFile(join(dir, name), '');
  else await rm(join(dir, name), { force: true });
}

/** The requests the fake has recorded, oldest first. */
export async function fakeRequests(dir) {
  let text = '';
  try { text = await readFile(join(dir, 'requests.jsonl'), 'utf8'); } catch { return []; }
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

/** Each launch's argv and environment. */
export async function fakeLaunches(dir) {
  const names = (await readdir(dir)).filter((n) => /^launch-\d+\.json$/.test(n));
  return Promise.all(names.map(async (n) => JSON.parse(await readFile(join(dir, n), 'utf8'))));
}
