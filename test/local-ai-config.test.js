import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  LocalAIConfigError, buildOxinferArgs, buildOxinferEnv, localAIHome, parseApiLine, resolveLocalAIConfig, isLocalAIPath, imageKind,
} from '../src/local-ai.js';

// What reaches oxinfer's command line and environment. Every value comes from
// a validated field; anything that could split a `--model ID=SOURCE,k=v`
// value, start a new flag, or carry TeamClaude's own secrets is refused.

const home = '/home/me/.config/teamclaude-local-ai';
const resolve = (raw) => resolveLocalAIConfig(raw, { home });

test('defaults: idle shutdown after 30 minutes, autoStart on, images under the config dir', () => {
  const cfg = resolve({ enabled: true, models: { qwen: 'Qwen/Qwen3-0.6B' } });
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.version, 'latest');
  assert.equal(cfg.binary, null);
  assert.equal(cfg.idleShutdownMinutes, 30);
  assert.equal(cfg.autoStart, true);
  assert.equal(cfg.outputDir, join(home, 'images'));
  assert.equal(resolve(undefined), null);
  assert.equal(resolve({}).enabled, false);
  assert.equal(localAIHome('/home/me/.config/teamclaude.json'), join('/home/me/.config', 'teamclaude-local-ai'));
});

test('the command line: loopback, no TLS, no local admin, no updates, listed models only, idle shutdown', () => {
  const cfg = resolve({
    enabled: true,
    version: 'v0.0.36',
    models: {
      qwen: 'Qwen/Qwen3-0.6B',
      flux: { source: 'black-forest-labs/FLUX.1-schnell:Q4_K_M', options: { kind: 'image', max_context: 4096, think: true } },
      mine: '/models/my model dir',
    },
    imageModel: 'flux',
    memoryGb: 24,
    parallel: 2,
    idleShutdownMinutes: 15,
    cacheDir: '/data/oxinfer-cache',
  });
  assert.equal(cfg.version, '0.0.36');
  assert.deepEqual(buildOxinferArgs(cfg), [
    'serve',
    '--host', '127.0.0.1',
    '--port', '0',
    '--no-tls',
    '--no-local-admin',
    '--no-update-check',
    '--no-auto-models',
    '--no-cluster',
    '--quiet',
    '--idle-shutdown', '15',
    '--memory-gb', '24',
    '--parallel', '2',
    '--cache-dir', '/data/oxinfer-cache',
    '--model', 'qwen=Qwen/Qwen3-0.6B',
    '--model', 'flux=black-forest-labs/FLUX.1-schnell:Q4_K_M,kind=image,max_context=4096,think=1',
    '--model', 'mine=/models/my model dir',
  ]);
});

test('the key never goes on the command line', () => {
  const cfg = resolve({ enabled: true, models: { qwen: 'Qwen/Qwen3-0.6B' } });
  const args = buildOxinferArgs(cfg);
  assert.equal(args.some((a) => /api-key/.test(a)), false);
});

test('injection attempts in the model table are refused', () => {
  const bad = [
    { models: { 'a,kind=image': 'Qwen/Qwen3' } },
    { models: { 'a=b': 'Qwen/Qwen3' } },
    { models: { '--preload': 'Qwen/Qwen3' } },
    { models: { 'a b': 'Qwen/Qwen3' } },
    { models: { 'a@profile': 'Qwen/Qwen3' } },
    { models: { qwen: 'Qwen/Qwen3,device=cpu' } },
    { models: { qwen: 'Qwen/Qwen3=x' } },
    { models: { qwen: '--download' } },
    { models: { qwen: 'relative/path/../x y' } },
    { models: { qwen: 'models/sub/qwen.gguf' } },
    { models: { qwen: '/models/a,b' } },
    { models: { qwen: '/models/a\nb' } },
    { models: { qwen: 42 } },
    { models: { qwen: { source: 'Qwen/Qwen3', options: { 'Bad-Key': 'x' } } } },
    { models: { qwen: { source: 'Qwen/Qwen3', options: { device: 'cpu,mmap=0' } } } },
    { models: { qwen: { source: 'Qwen/Qwen3', options: { system: 'be nice' } } } },
    { models: { qwen: { source: 'Qwen/Qwen3', options: { device: 'a=b' } } } },
    { models: { qwen: { source: 'Qwen/Qwen3', options: { device: null } } } },
    { models: { qwen: { source: 'Qwen/Qwen3', extra: 1 } } },
    { models: [] },
  ];
  for (const raw of bad) {
    assert.throws(() => resolve({ enabled: true, ...raw }), LocalAIConfigError, JSON.stringify(raw));
  }
});

test('other fields are validated too', () => {
  const bad = [
    { idleShutdownMinutes: 0 },
    { idleShutdownMinutes: 1.5 },
    { idleShutdownMinutes: '30' },
    { parallel: 0 },
    { memoryGb: -1 },
    { memoryGb: '8' },
    { version: 'nightly' },
    { version: '1.2' },
    { binary: 'oxinfer' },
    { binary: './bin/oxinfer' },
    { binary: '/opt/ox,infer' },
    { outputDir: 'images' },
    { cacheDir: '-rf' },
    { imageModel: 'flux' },
    { enabled: 'yes' },
    { autoStart: 1 },
    { hfToken: 'has space' },
    { extraArgs: ['--allow-plain-http'] },
  ];
  for (const raw of bad) {
    assert.throws(() => resolve({ enabled: true, models: { qwen: 'Qwen/Qwen3-0.6B' }, ...raw }), LocalAIConfigError, JSON.stringify(raw));
  }
  assert.equal(resolve({ idleShutdownMinutes: 1 }).idleShutdownMinutes, 1);
  assert.equal(resolve({ binary: '/opt/oxinfer/oxinfer' }).binary, '/opt/oxinfer/oxinfer');
});

test('the environment: an allowlist, the key, and HF_TOKEN only when configured', () => {
  const parent = {
    PATH: '/usr/bin',
    HOME: '/home/me',
    OXINFER_CACHE: '/cache',
    TEAMCLAUDE_CONFIG: '/home/me/.config/teamclaude.json',
    ANTHROPIC_API_KEY: 'sk-ant-secret',
    HF_TOKEN: 'hf_from_the_shell',
    OXINFER_API_KEY: 'someone-elses-key',
    HTTPS_PROXY: 'http://proxy:3128',
    LD_PRELOAD: '/tmp/evil.so',
  };
  const plain = resolve({ enabled: true });
  const env = buildOxinferEnv(plain, 'per-launch-key', parent);
  assert.deepEqual(env, { PATH: '/usr/bin', HOME: '/home/me', OXINFER_CACHE: '/cache', OXINFER_API_KEY: 'per-launch-key' });
  const withToken = buildOxinferEnv(resolve({ enabled: true, hfToken: 'hf_configured_token' }), 'k', parent);
  assert.equal(withToken.HF_TOKEN, 'hf_configured_token');
});

test('the address line oxinfer prints once bound', () => {
  assert.equal(parseApiLine('[API: http://127.0.0.1:41234/v1 (OpenAI-compatible), Authorization: Bearer KEY]'), 41234);
  assert.equal(parseApiLine('[API: http://127.0.0.1:8080/v1 (OpenAI-compatible)]'), 8080);
  assert.equal(parseApiLine('[GUI: http://127.0.0.1:8080/]'), null);
  assert.equal(parseApiLine('[API: http://10.0.0.5:8080/v1 (OpenAI-compatible)]'), null, 'never a non-loopback address');
  assert.equal(parseApiLine('[API: http://127.0.0.1:0/v1 (OpenAI-compatible)]'), null);
  assert.equal(parseApiLine('some model said [API: http://127.0.0.1:1/v1 ]'), null);
});

test('the passthrough namespace', () => {
  for (const p of ['/v1/embeddings', '/v1/images/generations', '/v1/images/edits', '/v1/audio/speech', '/v1/audio/voices', '/v1/images/anything']) {
    assert.equal(isLocalAIPath(p), true, p);
  }
  for (const p of ['/v1/messages', '/v1/models', '/v1/imagesx', '/v1/audiox/y', '/api/oauth/usage']) {
    assert.equal(isLocalAIPath(p), false, p);
  }
});

test('image data is recognised by its magic number', () => {
  assert.equal(imageKind(Buffer.from('89504e470d0a1a0a0000', 'hex')).mimeType, 'image/png');
  assert.equal(imageKind(Buffer.from('ffd8ffe000', 'hex')).mimeType, 'image/jpeg');
  assert.equal(imageKind(Buffer.from('<html>not an image</html>')), null);
});
