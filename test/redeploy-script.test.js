import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// scripts/redeploy.sh against a stand-in `docker` on PATH, so the tests check
// what the script asks Docker to do (tag, build, run, stop, swap, roll back)
// without a Docker daemon. The stand-in keeps a tiny model in files: which
// image :local and :previous point at, which one the service container runs
// (and whether it is running or only stopped), and the same for the handoff
// container `compose run` makes. The image called "new" (whatever the build
// produced) is unhealthy unless a test says otherwise. Marker files switch on
// the rest: host networking and the handoff flag in the container and in the
// image, a command that fails, a probe that hangs, a container that never
// answers. A stand-in `date` counts up
// one second per call, so a test can tell one run from two without a clock.
// The script itself runs from a throwaway git checkout.

const scriptPath = fileURLToPath(new URL('../scripts/redeploy.sh', import.meta.url));

const fakeDocker = `#!/usr/bin/env bash
s=$STUB_DIR
get() { cat "$s/$1" 2>/dev/null; }
# An exec call carries a whole script: log the container, the program and the
# last argument. Every other call is logged whole, one line each.
if [ "$1" = exec ]; then echo "exec $2 $3 \${!#}" >> "$s/calls"; else echo "$*" >> "$s/calls"; fi
# What the run has reported so far, and whether its request was still there.
[ -z "$TEAMCLAUDE_UPDATE_STATUS" ] || [ ! -f "$TEAMCLAUDE_UPDATE_STATUS" ] || cat "$TEAMCLAUDE_UPDATE_STATUS" >> "$s/statuses"
[ -z "$TEAMCLAUDE_UPDATE_REQUEST" ] || [ ! -e "$TEAMCLAUDE_UPDATE_REQUEST" ] || echo present >> "$s/request_seen"
# cid1 is the service container; cid2 or its name is the handoff container.
who() { case $1 in cid1) echo service ;; cid2 | tc-teamclaude-handoff) echo handoff ;; esac; }
service_exists() { [ -f "$s/running" ] || [ -f "$s/service_stopped" ]; }
if [ "$1" = compose ]; then
  shift
  case "$1 $2" in
    "config ") echo "name: tc" ;;
    "config --services") echo teamclaude ;;
    "config --images") echo teamclaude:local ;;
    "ps -q" | "ps -aq")
      # Run containers are listed too, and first: compose lists them in any order.
      if [ -f "$s/handoff" ] && { [ "$2" = -aq ] || [ -f "$s/handoff_running" ]; }; then echo cid2; fi
      if [ "$2" = -q ]; then [ ! -f "$s/running" ] || echo cid1; else ! service_exists || echo cid1; fi ;;
    build*) [ -f "$s/build_fails" ] && exit 1; echo new > "$s/local" ;;
    run*)
      [ -f "$s/run_fails" ] && exit 1
      get local > "$s/handoff"; touch "$s/handoff_running"; echo tc-teamclaude-handoff ;;
    up*)
      case "$*" in
        *--no-recreate*)
          service_exists || cp "$s/local" "$s/container"
          rm -f "$s/service_stopped"; touch "$s/running" ;;
        *)
          # up_fails_once: compose removed the old container, then failed.
          if [ -f "$s/up_fails_once" ]; then rm -f "$s/up_fails_once" "$s/running" "$s/service_stopped"; exit 1; fi
          cp "$s/local" "$s/container"; rm -f "$s/service_stopped"; touch "$s/running" ;;
      esac ;;
    logs*) echo "fake log line" ;;
  esac
  exit 0
fi
case $1 in
  container)
    # docker container inspect -f FORMAT NAME: only the handoff container is asked about.
    [ -f "$s/handoff" ] ;;
  inspect)
    case $3 in
      *oneoff*) [ "$(who "$4")" = handoff ] && echo True || echo False ;;
      *revision*) get revision ;;
      "{{.Image}}") if [ "$(who "$4")" = handoff ]; then get handoff; else get container; fi ;;
      *State.Status*) if [ "$(who "$4")" = service ] && [ -f "$s/service_stopped" ]; then echo exited; else echo running; fi ;;
      *State.Running*)
        if [ "$(who "$4")" = handoff ] && [ ! -f "$s/handoff_running" ]; then echo false
        elif [ "$(who "$4")" = service ] && [ -f "$s/service_stopped" ]; then echo false
        else echo true; fi ;;
      # A test that compares start times marks them; the rest see a placeholder.
      *State.StartedAt*) get "started_$(who "$4")" || echo "started:$(who "$4")" ;;
      *NetworkMode*) if [ -f "$s/host_network" ]; then echo host; else echo bridge; fi ;;
      *Config.Env*) if [ "$(who "$4")" = handoff ]; then get "image_env_$(get handoff)"; else get container_env; fi ;;
      *Healthcheck*) echo "true" ;;
    esac ;;
  image)
    # docker image inspect [-f FORMAT] REF: a bare image id is untagged.
    case \${!#} in
      teamclaude:local) ref=$(get local); [ -n "$ref" ] || exit 1 ;;
      teamclaude:previous) ref=$(get previous); [ -n "$ref" ] || exit 1 ;;
      *) ref= ;;
    esac
    case $4 in
      *Config.Env*) get "image_env_$ref" ;;
      *) if [ -n "$ref" ]; then echo "$ref"; else echo 0; fi ;;
    esac ;;
  tag)
    [ -f "$s/tag_fails" ] && exit 1
    src=$2
    [ "$src" = teamclaude:previous ] && src=$(get previous)
    case $3 in
      teamclaude:previous) echo "$src" > "$s/previous" ;;
      teamclaude:local) echo "$src" > "$s/local" ;;
    esac ;;
  stop)
    case "$(who "\${!#}")" in
      service) [ ! -f "$s/service_stop_fails" ] || exit 1; rm -f "$s/running"; touch "$s/service_stopped" ;;
      handoff) rm -f "$s/handoff_running" ;;
    esac ;;
  rm) rm -f "$s/handoff" "$s/handoff_running" ;;
  logs) echo "fake log line" ;;
  exec)
    image=$(get container)
    [ "$(who "$2")" != handoff ] || image=$(get handoff)
    # probe_hangs: the new image's health check never answers.
    if [ "$image" = new ] && [ -f "$s/probe_hangs" ]; then exec sleep 60; fi
    if [ "$3" = node ]; then
      # The answers check, made inside one container.
      [ "$(who "$2")" != service ] || ! [ -f "$s/service_never_answers" ] || exit 1
      [ "$image" != new ] || [ -f "$s/new_is_healthy" ] || exit 1
      [ "$(who "$2")" != service ] || [ "$image" != new ] || ! [ -f "$s/service_new_fails" ] || exit 1
      exit 0
    fi
    # The image's own HEALTHCHECK, run by the restart path. never_healthy:
    # not even the previous image passes it.
    [ ! -f "$s/never_healthy" ] || exit 1
    [ "$image" != new ] || [ -f "$s/new_is_healthy" ] ;;
esac
`;

// One second per call, from 00:00:00. The script only ever asks for `date -u +FORMAT`.
const fakeDate = `#!/usr/bin/env bash
n=$(cat "$STUB_DIR/clock" 2>/dev/null || echo 0)
echo $((n + 1)) > "$STUB_DIR/clock"
printf '2000-01-01T%02d:%02d:%02dZ\\n' $((n / 3600)) $((n / 60 % 60)) $((n % 60))
`;

const gitEnv = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

/** @param {string} cwd @param {...string} args */
function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, env: { ...process.env, ...gitEnv }, encoding: 'utf8' }).trim();
}

/**
 * A checkout holding the script and a package.json, committed, plus the
 * stand-in docker. The container starts out running image "old", built from
 * some other commit.
 * @param {{ running?: boolean }} [opts]
 */
async function setup({ running = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'tc-redeploy-'));
  const repo = join(root, 'repo');
  const bin = join(root, 'bin');
  const stub = join(root, 'stub');
  const data = join(root, 'data');
  await Promise.all([mkdir(join(repo, 'scripts'), { recursive: true }), mkdir(bin), mkdir(stub), mkdir(data)]);
  await copyFile(scriptPath, join(repo, 'scripts', 'redeploy.sh'));
  await chmod(join(repo, 'scripts', 'redeploy.sh'), 0o755);
  await writeFile(join(repo, 'package.json'), '{\n  "name": "x",\n  "version": "9.8.7"\n}\n');
  git(repo, 'init', '-q', '-b', 'master');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  await writeFile(join(bin, 'docker'), fakeDocker);
  await chmod(join(bin, 'docker'), 0o755);
  await writeFile(join(bin, 'date'), fakeDate);
  await chmod(join(bin, 'date'), 0o755);
  await writeFile(join(stub, 'local'), 'old\n');
  await writeFile(join(stub, 'container'), 'old\n');
  await writeFile(join(stub, 'revision'), 'some-older-commit\n');
  if (running) await writeFile(join(stub, 'running'), '');
  const files = { request: join(data, 'tc.update-request.json'), status: join(data, 'tc.update.json'), log: join(data, 'tc.update.log') };

  /** @param {Record<string, string>} [extra] */
  const envFor = (extra = {}) => {
    const env = { ...process.env, ...gitEnv, PATH: `${bin}:${process.env.PATH}`, STUB_DIR: stub, TEAMCLAUDE_REDEPLOY_TIMEOUT: '0', ...extra };
    for (const key of ['COMPOSE_FILE', 'COMPOSE_PROJECT_NAME', 'TEAMCLAUDE_SERVICE', 'TEAMCLAUDE_REDEPLOY_RUN', 'TEAMCLAUDE_REDEPLOY_LOGGED',
      'TEAMCLAUDE_UPDATE_REQUEST', 'TEAMCLAUDE_UPDATE_STATUS', 'TEAMCLAUDE_UPDATE_LOG', 'TEAMCLAUDE_REDEPLOY_GRACE']) {
      if (!(key in extra)) delete env[key];
    }
    return env;
  };
  const reporting = { TEAMCLAUDE_UPDATE_REQUEST: files.request, TEAMCLAUDE_UPDATE_STATUS: files.status, TEAMCLAUDE_UPDATE_LOG: files.log };

  return {
    root,
    repo,
    stub,
    files,
    envFor,
    reporting,
    /** @param {...string} args */
    run: (...args) => spawnSync(join(repo, 'scripts', 'redeploy.sh'), args, { cwd: root, env: envFor(), encoding: 'utf8', timeout: 30_000 }),
    /** @param {Record<string, string>} extra @param {...string} args */
    runWith: (extra, ...args) => spawnSync(join(repo, 'scripts', 'redeploy.sh'), args, { cwd: root, env: envFor(extra), encoding: 'utf8', timeout: 30_000 }),
    calls: async () => (await readFile(join(stub, 'calls'), 'utf8')).trim().split('\n'),
    state: async (/** @type {string} */ name) => (await readFile(join(stub, name), 'utf8')).trim(),
    /** @param {string} name @param {string} [text] */
    mark: (name, text = '') => writeFile(join(stub, name), text),
    /** The status file, parsed. */
    status: async () => JSON.parse(await readFile(files.status, 'utf8')),
    /** Every distinct status the stand-in docker saw, in order. */
    statusesSeen: async () => {
      const lines = (await readFile(join(stub, 'statuses'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean);
      return lines.filter((l, i) => l !== lines[i - 1]).map((l) => JSON.parse(l));
    },
    /** A container that runs the handoff flag on the host network, and a new image that has it too. */
    allowHandoff: async () => {
      await writeFile(join(stub, 'host_network'), '');
      await writeFile(join(stub, 'container_env'), 'PATH=/usr/bin\nTEAMCLAUDE_HANDOFF=1\n');
      await writeFile(join(stub, 'image_env_new'), 'TEAMCLAUDE_HANDOFF=1\n');
      await writeFile(join(stub, 'new_is_healthy'), '');
    },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

test('builds while the old container runs, swaps, and stamps the build with the commit', async () => {
  const t = await setup();
  try {
    await writeFile(join(t.stub, 'new_is_healthy'), '');
    const r = t.run('--no-pull');
    assert.equal(r.status, 0, r.stderr);
    const calls = await t.calls();
    const tag = calls.indexOf('tag old teamclaude:previous');
    const build = calls.findIndex((c) => c.startsWith('compose build'));
    const up = calls.indexOf('compose up -d --no-build teamclaude');
    assert.ok(tag >= 0 && tag < build && build < up, calls.join('\n'));
    assert.match(calls[build], new RegExp(`VCS_REF=${git(t.repo, 'rev-parse', 'HEAD')}`));
    assert.match(calls[build], /VERSION=9\.8\.7/);
    assert.equal(await t.state('container'), 'new');
    assert.equal(await t.state('previous'), 'old');
    assert.match(r.stdout, /Done: teamclaude is healthy/);
  } finally {
    await t.cleanup();
  }
});

test('an unhealthy new container is rolled back to the previous image', async () => {
  const t = await setup();
  try {
    const r = t.run('--no-pull');
    assert.equal(r.status, 1);
    const calls = await t.calls();
    assert.ok(calls.includes('tag teamclaude:previous teamclaude:local'), calls.join('\n'));
    assert.equal(calls.filter((c) => c === 'compose up -d --no-build teamclaude').length, 2);
    assert.equal(await t.state('container'), 'old');
    assert.equal(await t.state('local'), 'old');
    assert.match(r.stderr, /fake log line/);
    assert.match(r.stderr, /rolled back/);
  } finally {
    await t.cleanup();
  }
});

test('a failed compose up is rolled back too, even with the old container gone', async () => {
  const t = await setup();
  try {
    await writeFile(join(t.stub, 'up_fails_once'), '');
    const r = t.run('--no-pull');
    assert.equal(r.status, 1);
    assert.ok((await t.calls()).includes('tag teamclaude:previous teamclaude:local'));
    assert.ok(existsSync(join(t.stub, 'running')));
    assert.equal(await t.state('container'), 'old');
    assert.match(r.stderr, /rolled back/);
  } finally {
    await t.cleanup();
  }
});

test('a health probe that never answers is cut off and rolled back', async () => {
  const t = await setup();
  try {
    // The stand-in probe would block for 60 s; the spawn timeout (30 s) fails
    // the test unless the script stops waiting for it on its own.
    await writeFile(join(t.stub, 'probe_hangs'), '');
    const r = t.run('--no-pull');
    assert.equal(r.error, undefined);
    assert.equal(r.status, 1);
    assert.equal(await t.state('container'), 'old');
    assert.match(r.stderr, /rolled back/);
  } finally {
    await t.cleanup();
  }
});

test('a failed build leaves the running container alone', async () => {
  const t = await setup();
  try {
    await writeFile(join(t.stub, 'build_fails'), '');
    const r = t.run('--no-pull');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /build failed/);
    assert.ok(!(await t.calls()).some((c) => c.startsWith('compose up')));
    assert.equal(await t.state('container'), 'old');
  } finally {
    await t.cleanup();
  }
});

test('does nothing when the container already runs the checked-out commit, unless forced', async () => {
  const t = await setup();
  try {
    await writeFile(join(t.stub, 'revision'), git(t.repo, 'rev-parse', 'HEAD'));
    await writeFile(join(t.stub, 'new_is_healthy'), '');
    const idle = t.run('--no-pull');
    assert.equal(idle.status, 0, idle.stderr);
    assert.match(idle.stdout, /nothing to do/);
    assert.ok(!(await t.calls()).some((c) => c.startsWith('compose build')));

    const forced = t.run('--no-pull', '--force');
    assert.equal(forced.status, 0, forced.stderr);
    assert.ok((await t.calls()).some((c) => c.startsWith('compose build')));
    assert.equal(await t.state('container'), 'new');
  } finally {
    await t.cleanup();
  }
});

test('a second run straight after a successful one is not locked out', async () => {
  const t = await setup();
  try {
    await writeFile(join(t.stub, 'new_is_healthy'), '');
    const first = t.run('--no-pull', '--force');
    assert.equal(first.status, 0, first.stderr);
    const second = t.run('--no-pull', '--force');
    assert.equal(second.status, 0, second.stderr);
    assert.doesNotMatch(second.stderr, /already running/);
  } finally {
    await t.cleanup();
  }
});

test('a first deploy with no container or image has nothing to tag as previous', async () => {
  const t = await setup({ running: false });
  try {
    await rm(join(t.stub, 'local'));
    await writeFile(join(t.stub, 'new_is_healthy'), '');
    const r = t.run('--no-pull');
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!(await t.calls()).some((c) => c.startsWith('tag')));
    assert.ok(!existsSync(join(t.stub, 'previous')));
  } finally {
    await t.cleanup();
  }
});

/**
 * The deploy checkout is a clone of the repo; a second clone pushes a commit
 * that changes the script itself, so a pull has something to re-exec into.
 * @param {Awaited<ReturnType<typeof setup>>} t
 */
async function deployBehindOrigin(t) {
  const origin = join(t.root, 'origin.git');
  const deploy = join(t.root, 'deploy');
  const other = join(t.root, 'other');
  git(t.root, 'clone', '-q', '--bare', t.repo, origin);
  git(t.root, 'clone', '-q', origin, deploy);
  git(t.root, 'clone', '-q', origin, other);
  const script = join(other, 'scripts', 'redeploy.sh');
  const body = await readFile(script, 'utf8');
  await writeFile(script, body.replace(/\nmain "\$@"\n$/, '\necho pulled-script-ran >&2\nmain "$@"\n'));
  git(other, 'commit', '-q', '-am', 'change the script');
  git(other, 'push', '-q', 'origin', 'master');
  return { deploy, pushed: git(other, 'rev-parse', 'HEAD') };
}

test('pulls new commits and finishes with the pulled version of the script', async () => {
  const t = await setup();
  try {
    await writeFile(join(t.stub, 'new_is_healthy'), '');
    const { deploy, pushed } = await deployBehindOrigin(t);
    const r = spawnSync(join(deploy, 'scripts', 'redeploy.sh'), [], { cwd: t.root, env: t.envFor(), encoding: 'utf8', timeout: 60_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Updated [0-9a-f]+ -> [0-9a-f]+/);
    assert.match(r.stderr, /pulled-script-ran/);
    assert.equal(git(deploy, 'rev-parse', 'HEAD'), pushed);
    assert.ok((await t.calls()).some((c) => c.startsWith('compose build') && c.includes(`VCS_REF=${pushed}`)));
  } finally {
    await t.cleanup();
  }
});

test('the re-exec after a pull is the same run: one start time, one log, one build', async () => {
  const t = await setup();
  try {
    await t.mark('new_is_healthy');
    await writeFile(t.files.request, '{"requestedAt":"x"}');
    const { deploy, pushed } = await deployBehindOrigin(t);
    const r = spawnSync(join(deploy, 'scripts', 'redeploy.sh'), [], { cwd: t.root, env: t.envFor(t.reporting), encoding: 'utf8', timeout: 60_000 });
    assert.equal(r.status, 0, r.stderr);
    // The first process printed the pull, the second the build: the second
    // did not truncate what the first had logged.
    const log = await readFile(t.files.log, 'utf8');
    assert.match(log, /Updated [0-9a-f]+ -> [0-9a-f]+/);
    assert.match(log, /pulled-script-ran/);
    assert.match(log, /Done: teamclaude is healthy/);
    assert.equal(log, r.stdout);
    // The stand-in clock moves on at every call, so a second start would show.
    const seen = await t.statusesSeen();
    assert.equal(seen[0].state, 'running');
    assert.equal(seen[0].step, 'pull');
    const final = await t.status();
    assert.deepEqual([...new Set([...seen, final].map((x) => x.startedAt))].length, 1);
    assert.equal(final.state, 'updated');
    assert.equal(final.to, pushed);
    assert.equal((await t.calls()).filter((c) => c.startsWith('compose build')).length, 1);
    // Deleted when the run began, and not deleted a second time by the continuation.
    assert.equal(existsSync(t.files.request), false);
    assert.equal(existsSync(join(t.stub, 'request_seen')), false);
  } finally {
    await t.cleanup();
  }
});

test('refuses to run where there is no matching compose service', async () => {
  const t = await setup();
  try {
    const r = spawnSync(join(t.repo, 'scripts', 'redeploy.sh'), ['--no-pull'], {
      cwd: t.root,
      env: { ...process.env, PATH: `${join(t.root, 'bin')}:${process.env.PATH}`, STUB_DIR: t.stub, TEAMCLAUDE_SERVICE: 'nope' },
      encoding: 'utf8',
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /no compose service named 'nope'/);
  } finally {
    await t.cleanup();
  }
});

const sha = (/** @type {string} */ c) => c.repeat(40);

test('reports each step and ends on a final state, with the log and the journal getting the same lines', async () => {
  const t = await setup();
  try {
    await t.mark('new_is_healthy');
    await t.mark('revision', `${sha('a')}\n`);
    await writeFile(t.files.request, '{"requestedAt":"x"}');
    await writeFile(t.files.log, 'stale output from the last run\n');
    const r = t.runWith(t.reporting, '--no-pull');
    assert.equal(r.status, 0, r.stderr);

    // The request was gone before the first docker call; the log was started over.
    assert.equal(existsSync(t.files.request), false);
    assert.equal(existsSync(join(t.stub, 'request_seen')), false);
    const log = await readFile(t.files.log, 'utf8');
    assert.doesNotMatch(log, /stale output/);
    assert.match(log, /Building teamclaude:local/);
    assert.equal(log, r.stdout);

    const head = git(t.repo, 'rev-parse', 'HEAD');
    const final = await t.status();
    assert.deepEqual(Object.keys(final), ['state', 'step', 'mode', 'from', 'to', 'startedAt', 'finishedAt', 'message']);
    assert.equal(final.state, 'updated');
    assert.equal(final.step, null);
    assert.equal(final.mode, 'restart');
    assert.equal(final.from, sha('a'));
    assert.equal(final.to, head);
    assert.match(final.message, new RegExp(`^Updated aaaaaaa to ${head.slice(0, 7)}`));
    assert.match(final.startedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.match(final.finishedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.notEqual(final.finishedAt, final.startedAt);

    // The step moved on as the run did, and the mode was null until it was decided.
    const seen = await t.statusesSeen();
    assert.deepEqual(
      seen.map((x) => `${x.state}/${x.step}/${x.mode}`).filter((x, i, all) => x !== all[i - 1]),
      ['running/build/null', 'running/switch/restart'],
    );
    assert.ok(seen.some((x) => /^Building [0-9a-f]+; aaaaaaa keeps serving$/.test(x.message)), JSON.stringify(seen));
    assert.ok(seen.every((x) => x.startedAt === final.startedAt));
  } finally {
    await t.cleanup();
  }
});

test('a link planted at the status or log name is replaced, never followed', async () => {
  // The data directory is shared with the container, so a compromised proxy
  // could point these names at a file of the host's.
  const t = await setup();
  try {
    await t.mark('new_is_healthy');
    const hostFile = join(t.root, 'host-file');
    await writeFile(hostFile, 'the host\'s own content\n');
    await symlink(hostFile, t.reporting.TEAMCLAUDE_UPDATE_STATUS);
    await symlink(hostFile, t.reporting.TEAMCLAUDE_UPDATE_LOG);
    const r = t.runWith(t.reporting, '--no-pull');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(await readFile(hostFile, 'utf8'), 'the host\'s own content\n');
    for (const name of [t.reporting.TEAMCLAUDE_UPDATE_STATUS, t.reporting.TEAMCLAUDE_UPDATE_LOG]) {
      assert.ok((await lstat(name)).isFile(), `${name} is a file of its own now`);
    }
    assert.equal((await t.status()).state, 'updated');
    assert.match(await readFile(t.reporting.TEAMCLAUDE_UPDATE_LOG, 'utf8'), /Done:/);
  } finally {
    await t.cleanup();
  }
});

test('a hand run without the reporting variables writes no status and no log', async () => {
  const t = await setup();
  try {
    await t.mark('new_is_healthy');
    const r = t.run('--no-pull');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(existsSync(t.files.status), false);
    assert.equal(existsSync(t.files.log), false);
  } finally {
    await t.cleanup();
  }
});

test('reporting that cannot be written does not stop the update', async () => {
  const t = await setup();
  try {
    await t.mark('new_is_healthy');
    const nowhere = join(t.root, 'no', 'such', 'dir');
    const r = t.runWith({
      TEAMCLAUDE_UPDATE_REQUEST: join(nowhere, 'r'),
      TEAMCLAUDE_UPDATE_STATUS: join(nowhere, 's'),
      TEAMCLAUDE_UPDATE_LOG: join(nowhere, 'l'),
    }, '--no-pull');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Done: teamclaude is healthy/);
    assert.equal(await t.state('container'), 'new');
  } finally {
    await t.cleanup();
  }
});

test('the status file is private and carries a message with quotes and control characters intact', async () => {
  const t = await setup();
  try {
    await t.mark('new_is_healthy');
    // COMPOSE_FILE is not a service name, but the error message that names the
    // service goes into the status as it is.
    const odd = 'odd"name\\with\ttab';
    const r = t.runWith({ ...t.reporting, TEAMCLAUDE_SERVICE: odd }, '--no-pull');
    assert.equal(r.status, 1);
    const final = await t.status();
    assert.equal(final.state, 'failed');
    assert.ok(final.message.includes(odd), final.message);
    assert.equal((await stat(t.files.status)).mode & 0o777, 0o600);
    assert.equal((await stat(t.files.log)).mode & 0o777, 0o600);
  } finally {
    await t.cleanup();
  }
});

test('nothing new is reported as current, and it exits before building', async () => {
  const t = await setup();
  try {
    const head = git(t.repo, 'rev-parse', 'HEAD');
    await t.mark('revision', `${head}\n`);
    const r = t.runWith(t.reporting, '--no-pull');
    assert.equal(r.status, 0, r.stderr);
    const final = await t.status();
    assert.equal(final.state, 'current');
    assert.equal(final.step, null);
    assert.equal(final.mode, null);
    assert.equal(final.from, head);
    assert.equal(final.to, head);
    assert.equal(final.message, `Already running ${head.slice(0, 7)}`);
    assert.ok(final.finishedAt);
    assert.ok(!(await t.calls()).some((c) => c.startsWith('compose build')));
  } finally {
    await t.cleanup();
  }
});

test('a build that fails and a command that dies under set -e both end as failed', async () => {
  const t = await setup();
  try {
    await t.mark('build_fails');
    const failed = t.runWith(t.reporting, '--no-pull');
    assert.equal(failed.status, 1);
    const one = await t.status();
    assert.equal(one.state, 'failed');
    assert.equal(one.step, null);
    assert.match(one.message, /build failed/);
    assert.ok(one.finishedAt);

    // Nobody called die for this one: the script just stopped. The status must
    // not be left saying running.
    await rm(join(t.stub, 'build_fails'));
    await t.mark('tag_fails');
    const died = t.runWith(t.reporting, '--no-pull');
    assert.equal(died.status, 1);
    const two = await t.status();
    assert.equal(two.state, 'failed');
    assert.match(two.message, /stopped unexpectedly/);
  } finally {
    await t.cleanup();
  }
});

test('a click a hand run refuses says so, rather than leaving the last result on the page', async (tc) => {
  if (spawnSync('flock', ['--version']).error) {
    tc.skip('flock is not installed');
    return;
  }
  const t = await setup();
  /** @type {import('node:child_process').ChildProcess | undefined} */
  let holder;
  try {
    await mkdir(join(t.repo, '.git'), { recursive: true });
    holder = spawn('flock', [join(t.repo, '.git', 'redeploy.lock'), 'sh', '-c', 'echo held; exec sleep 60'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise((resolve) => holder?.stdout?.once('data', resolve));
    // The last run finished; the one holding the lock now was started by hand and reports nothing.
    await writeFile(t.files.status, '{"state":"updated"}\n');
    await writeFile(t.files.request, '{}');
    const r = t.runWith(t.reporting, '--no-pull');
    assert.equal(r.status, 1);
    const final = await t.status();
    assert.equal(final.state, 'failed');
    assert.match(final.message, /Another update is already running/);
    assert.equal(existsSync(t.files.request), false);
  } finally {
    if (holder?.pid) process.kill(-holder.pid, 'SIGKILL');
    await t.cleanup();
  }
});

test('a directory, or a link to one, planted at the status or log name is never written into', async () => {
  const t = await setup();
  try {
    await t.mark('new_is_healthy');
    const hostDir = join(t.root, 'host-dir');
    await mkdir(hostDir);
    await symlink(hostDir, t.reporting.TEAMCLAUDE_UPDATE_STATUS);
    await mkdir(t.reporting.TEAMCLAUDE_UPDATE_LOG);
    const r = t.runWith(t.reporting, '--no-pull');
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(await readdir(hostDir), [], 'nothing lands in the host directory the link pointed at');
    assert.deepEqual(await readdir(t.reporting.TEAMCLAUDE_UPDATE_LOG), [], 'nothing lands in a directory at the log name');
    // The link was a name in the data directory, and the status replaced it.
    assert.ok((await lstat(t.reporting.TEAMCLAUDE_UPDATE_STATUS)).isFile());
    assert.equal((await t.status()).state, 'updated');
  } finally {
    await t.cleanup();
  }
});

test('a run the lock refuses leaves the status and the log of the running one alone, and answers the request', async (tc) => {
  if (spawnSync('flock', ['--version']).error) {
    tc.skip('flock is not installed');
    return;
  }
  const t = await setup();
  /** @type {import('node:child_process').ChildProcess | undefined} */
  let holder;
  try {
    await mkdir(join(t.repo, '.git'), { recursive: true });
    holder = spawn('flock', [join(t.repo, '.git', 'redeploy.lock'), 'sh', '-c', 'echo held; exec sleep 60'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise((resolve) => holder?.stdout?.once('data', resolve));
    await writeFile(t.files.status, '{"state":"running","from":"theirs"}\n');
    await writeFile(t.files.log, 'their output\n');
    await writeFile(t.files.request, 'their request');
    const r = t.runWith(t.reporting, '--no-pull');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /another redeploy is already running/);
    assert.equal(await readFile(t.files.status, 'utf8'), '{"state":"running","from":"theirs"}\n');
    assert.equal(await readFile(t.files.log, 'utf8'), 'their output\n');
    // The click is answered by the run that holds the lock. A request left in
    // place would start the service again at once, and the path unit with it.
    assert.equal(existsSync(t.files.request), false);
    assert.equal(existsSync(join(t.stub, 'calls')), false);
  } finally {
    if (holder?.pid) process.kill(-holder.pid, 'SIGKILL');
    await t.cleanup();
  }
});

/**
 * The docker calls that change something, in order, with the long ones cut
 * down. Reading the service's container id with `inspect` and `ps` is left out.
 * @param {Awaited<ReturnType<typeof setup>>} t
 */
async function changes(t) {
  return (await t.calls())
    .filter((c) => /^(tag |compose (build|run|up)|stop |rm |logs |exec )/.test(c))
    .map((c) => c.replace(/^compose build .*/, 'compose build'));
}

test('handoff: the new version starts beside the old, the old drains, and the copy is retired', async () => {
  const t = await setup();
  try {
    await t.allowHandoff();
    await t.mark('revision', `${sha('b')}\n`);
    const r = t.runWith({ ...t.reporting, TEAMCLAUDE_REDEPLOY_GRACE: '7' }, '--no-pull');
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(await changes(t), [
      'tag old teamclaude:previous',
      'compose build',
      'compose run -d --no-deps --name tc-teamclaude-handoff teamclaude',
      // Each container is asked on its own, with its own start time.
      'exec tc-teamclaude-handoff node started:handoff',
      'stop -t 7 cid1',
      'compose up -d --no-build --force-recreate teamclaude',
      // The handoff container is listed first by `compose ps`; the service
      // container is still the one that is asked.
      'exec cid1 node started:service',
      'stop -t 7 tc-teamclaude-handoff',
      'rm tc-teamclaude-handoff',
    ]);
    assert.equal(await t.state('container'), 'new');
    assert.equal(await t.state('previous'), 'old');
    assert.equal(existsSync(join(t.stub, 'handoff')), false);

    const head = git(t.repo, 'rev-parse', 'HEAD');
    const short = head.slice(0, 7);
    const final = await t.status();
    assert.equal(final.state, 'updated');
    assert.equal(final.mode, 'handoff');
    assert.equal(final.message, `Updated bbbbbbb to ${short}`);
    const seen = await t.statusesSeen();
    assert.deepEqual(
      seen.map((x) => `${x.state}/${x.step}/${x.mode}`).filter((x, i, all) => x !== all[i - 1]),
      ['running/build/null', 'running/start/handoff', 'running/switch/handoff'],
    );
    const messages = seen.map((x) => x.message);
    assert.ok(messages.includes(`Starting ${short} beside bbbbbbb`), messages.join('\n'));
    assert.ok(messages.includes(`Moving traffic to ${short}; bbbbbbb finishes its open requests first`), messages.join('\n'));
  } finally {
    await t.cleanup();
  }
});

test('handoff: the old container drains for 900 seconds unless told otherwise', async () => {
  const t = await setup();
  try {
    await t.allowHandoff();
    const r = t.run('--no-pull');
    assert.equal(r.status, 0, r.stderr);
    const stops = (await changes(t)).filter((c) => c.startsWith('stop '));
    assert.deepEqual(stops, ['stop -t 900 cid1', 'stop -t 900 tc-teamclaude-handoff']);
  } finally {
    await t.cleanup();
  }
});

test('handoff: a new version that does not start leaves the old container untouched and the old tag back', async () => {
  const t = await setup();
  try {
    await t.allowHandoff();
    await rm(join(t.stub, 'new_is_healthy'));
    await t.mark('revision', `${sha('b')}\n`);
    const r = t.runWith(t.reporting, '--no-pull');
    assert.equal(r.status, 1);
    const calls = await changes(t);
    assert.deepEqual(calls, [
      'tag old teamclaude:previous',
      'compose build',
      'compose run -d --no-deps --name tc-teamclaude-handoff teamclaude',
      'exec tc-teamclaude-handoff node started:handoff',
      'logs --tail 40 tc-teamclaude-handoff',
      'rm -f tc-teamclaude-handoff',
      'tag teamclaude:previous teamclaude:local',
    ]);
    assert.match(r.stdout, /fake log line/);
    assert.equal(await t.state('container'), 'old');
    assert.equal(await t.state('local'), 'old');
    assert.ok(existsSync(join(t.stub, 'running')));
    assert.equal(existsSync(join(t.stub, 'handoff')), false);
    const final = await t.status();
    assert.equal(final.state, 'failed');
    assert.equal(final.step, null);
    assert.equal(final.mode, 'handoff');
    assert.equal(final.message, 'The new version did not start; bbbbbbb is still serving');
  } finally {
    await t.cleanup();
  }
});

test('handoff: a copy that cannot even be created is the same failure', async () => {
  const t = await setup();
  try {
    await t.allowHandoff();
    await t.mark('run_fails');
    const r = t.runWith(t.reporting, '--no-pull');
    assert.equal(r.status, 1);
    const calls = await changes(t);
    assert.ok(!calls.some((c) => c.startsWith('stop ') || c.startsWith('compose up')), calls.join('\n'));
    assert.equal(await t.state('local'), 'old');
    assert.equal((await t.status()).state, 'failed');
  } finally {
    await t.cleanup();
  }
});

test('handoff: a service container that fails after the switch is rolled back while the copy keeps serving', async () => {
  const t = await setup();
  try {
    await t.allowHandoff();
    await t.mark('service_new_fails');
    await t.mark('revision', `${sha('b')}\n`);
    const r = t.runWith(t.reporting, '--no-pull');
    assert.equal(r.status, 1);
    assert.deepEqual(await changes(t), [
      'tag old teamclaude:previous',
      'compose build',
      'compose run -d --no-deps --name tc-teamclaude-handoff teamclaude',
      'exec tc-teamclaude-handoff node started:handoff',
      'stop -t 900 cid1',
      'compose up -d --no-build --force-recreate teamclaude',
      'exec cid1 node started:service',
      'logs --tail 40 cid1',
      'tag teamclaude:previous teamclaude:local',
      'compose up -d --no-build --force-recreate teamclaude',
      'exec cid1 node started:service',
      // Only after the previous image answers is the copy let go.
      'stop -t 900 tc-teamclaude-handoff',
      'rm tc-teamclaude-handoff',
    ]);
    assert.equal(await t.state('container'), 'old');
    assert.equal(await t.state('local'), 'old');
    // With a log configured the script's stderr is part of its output.
    assert.match(r.stdout, /rolled back/);
    const final = await t.status();
    assert.equal(final.state, 'rolled-back');
    assert.equal(final.step, null);
    assert.equal(final.mode, 'handoff');
    assert.match(final.message, /rolled back, and bbbbbbb is serving again/);
  } finally {
    await t.cleanup();
  }
});

test('handoff: if the previous image does not answer either, the copy is left serving and the status says so', async () => {
  const t = await setup();
  try {
    await t.allowHandoff();
    await t.mark('service_never_answers');
    const r = t.runWith(t.reporting, '--no-pull');
    assert.equal(r.status, 1);
    const calls = await changes(t);
    assert.ok(!calls.includes('stop -t 900 tc-teamclaude-handoff'), calls.join('\n'));
    assert.ok(existsSync(join(t.stub, 'handoff_running')));
    const final = await t.status();
    assert.equal(final.state, 'failed');
    assert.match(final.message, /did not come back/);
    assert.match(final.message, /tc-teamclaude-handoff was left serving/);
  } finally {
    await t.cleanup();
  }
});

test('handoff: a container that cannot be stopped keeps both copies running and fails the run', async () => {
  const t = await setup();
  try {
    await t.allowHandoff();
    await t.mark('service_stop_fails');
    const r = t.runWith(t.reporting, '--no-pull');
    assert.equal(r.status, 1);
    const calls = await changes(t);
    assert.ok(!calls.some((c) => c.startsWith('compose up')), calls.join('\n'));
    assert.ok(existsSync(join(t.stub, 'handoff_running')));
    const final = await t.status();
    assert.equal(final.state, 'failed');
    assert.match(final.message, /could not stop the old container/);
  } finally {
    await t.cleanup();
  }
});

const restartCases = /** @type {[string, (t: Awaited<ReturnType<typeof setup>>) => Promise<void>][]} */ ([
  ['the container is not on the host network', (t) => rm(join(t.stub, 'host_network'))],
  ['the container does not turn handoff on', (t) => t.mark('container_env', 'PATH=/usr/bin\n')],
  ['the container has it switched off', (t) => t.mark('container_env', 'TEAMCLAUDE_HANDOFF=0\n')],
  ['the new image does not turn handoff on', (t) => rm(join(t.stub, 'image_env_new'))],
  ['TEAMROUTER_HANDOFF=0 overrides TEAMCLAUDE_HANDOFF=1', (t) => t.mark('container_env', 'TEAMCLAUDE_HANDOFF=1\nTEAMROUTER_HANDOFF=0\n')],
  ['TEAMROUTER_HANDOFF=0 overrides TEAMCLAUDE_HANDOFF=1, in either order', (t) => t.mark('container_env', 'TEAMROUTER_HANDOFF=0\nTEAMCLAUDE_HANDOFF=1\n')],
]);

for (const [name, undo] of restartCases) {
  test(`handoff is not used when ${name}: the container is restarted`, async () => {
    const t = await setup();
    try {
      await t.allowHandoff();
      await undo(t);
      const r = t.runWith(t.reporting, '--no-pull');
      assert.equal(r.status, 0, r.stderr);
      const calls = await changes(t);
      assert.ok(!calls.some((c) => c.startsWith('compose run') || c.startsWith('stop ')), calls.join('\n'));
      assert.ok(calls.includes('compose up -d --no-build teamclaude'), calls.join('\n'));
      const final = await t.status();
      assert.equal(final.state, 'updated');
      assert.equal(final.mode, 'restart');
      assert.equal(await t.state('container'), 'new');
    } finally {
      await t.cleanup();
    }
  });
}

test('handoff is not used when nothing is running yet', async () => {
  const t = await setup({ running: false });
  try {
    await t.allowHandoff();
    const r = t.runWith(t.reporting, '--no-pull');
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!(await changes(t)).some((c) => c.startsWith('compose run')));
    assert.equal((await t.status()).mode, 'restart');
  } finally {
    await t.cleanup();
  }
});

test('handoff: TEAMROUTER_HANDOFF alone turns it on', async () => {
  const t = await setup();
  try {
    await t.allowHandoff();
    await t.mark('container_env', 'TEAMROUTER_HANDOFF=1\n');
    await t.mark('image_env_new', 'TEAMROUTER_HANDOFF=1\n');
    const r = t.runWith(t.reporting, '--no-pull');
    assert.equal(r.status, 0, r.stderr);
    assert.equal((await t.status()).mode, 'handoff');
  } finally {
    await t.cleanup();
  }
});

test('the restart path reports a rollback and a rollback that cannot be done', async () => {
  const t = await setup();
  try {
    const rolled = t.runWith(t.reporting, '--no-pull');
    assert.equal(rolled.status, 1);
    const one = await t.status();
    assert.equal(one.state, 'rolled-back');
    assert.equal(one.mode, 'restart');
    assert.equal(one.step, null);
    assert.match(one.message, /rolled back/);

    // Same again, but the previous image is not healthy either: there is
    // nothing left to say except that.
    await t.mark('local', 'old\n');
    await t.mark('container', 'old\n');
    await t.mark('never_healthy');
    const stuck = t.runWith(t.reporting, '--no-pull');
    assert.equal(stuck.status, 1);
    const two = await t.status();
    assert.equal(two.state, 'failed');
    assert.match(two.message, /previous image did not either/);
  } finally {
    await t.cleanup();
  }
});

/**
 * A leftover handoff container, as an interrupted run leaves it: it runs the
 * new image, it answered before the run went on, and it started after the
 * service container did.
 */
async function leftover(/** @type {Awaited<ReturnType<typeof setup>>} */ t) {
  await t.allowHandoff();
  await t.mark('local', 'new\n');
  await t.mark('handoff', 'new\n');
  await t.mark('handoff_running');
  await t.mark('new_is_healthy');
  await t.mark('started_service', '2000-01-01T00:00:00Z\n');
  await t.mark('started_handoff', '2000-01-01T00:00:05.5Z\n');
  // The checkout is already what the service container runs, so once the
  // leftover is settled the run has nothing else to do.
  await t.mark('revision', `${git(t.repo, 'rev-parse', 'HEAD')}\n`);
}

test('reconcile: an old service container is retired and recreated on the copy\'s image before the copy goes', async () => {
  const t = await setup();
  try {
    await leftover(t);
    const r = t.runWith(t.reporting, '--no-pull');
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(await changes(t), [
      'exec tc-teamclaude-handoff node 2000-01-01T00:00:05.5Z',
      // Older than the copy: it is the container the interrupted run was retiring.
      'stop -t 900 cid1',
      'tag new teamclaude:local',
      'compose up -d --no-build --force-recreate teamclaude',
      'exec cid1 node 2000-01-01T00:00:00Z',
      'stop -t 900 tc-teamclaude-handoff',
      'rm tc-teamclaude-handoff',
    ]);
    assert.equal(existsSync(join(t.stub, 'handoff')), false);
    assert.equal(await t.state('container'), 'new');
    assert.equal((await t.status()).state, 'current');
  } finally {
    await t.cleanup();
  }
});

test('reconcile: a service container newer than the copy is trusted, and only the copy goes', async () => {
  const t = await setup();
  try {
    await leftover(t);
    // The run died after it recreated the service container on the new image.
    await t.mark('container', 'new\n');
    await t.mark('started_service', '2000-01-01T00:00:10.25Z\n');
    const r = t.runWith(t.reporting, '--no-pull');
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(await changes(t), [
      'exec tc-teamclaude-handoff node 2000-01-01T00:00:05.5Z',
      'exec cid1 node 2000-01-01T00:00:10.25Z',
      'stop -t 900 tc-teamclaude-handoff',
      'rm tc-teamclaude-handoff',
    ]);
    assert.equal(await t.state('container'), 'new');
  } finally {
    await t.cleanup();
  }
});

test('reconcile: start times compare by value, not by how many digits Docker printed', async () => {
  const t = await setup();
  try {
    await leftover(t);
    await t.mark('container', 'new\n');
    // .5 is later than .25, though "5" sorts before "25" as text without padding.
    await t.mark('started_handoff', '2000-01-01T00:00:05.25Z\n');
    await t.mark('started_service', '2000-01-01T00:00:05.5Z\n');
    const r = t.runWith(t.reporting, '--no-pull');
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!(await changes(t)).includes('stop -t 900 cid1'), 'the newer service container is not retired');
  } finally {
    await t.cleanup();
  }
});

test('reconcile: a stopped service container is recreated on the copy\'s image before the copy goes', async () => {
  const t = await setup();
  try {
    await leftover(t);
    // The run died after it stopped the old container and before it made the new one.
    await rm(join(t.stub, 'running'));
    await t.mark('service_stopped');
    const r = t.runWith(t.reporting, '--no-pull');
    assert.equal(r.status, 0, r.stderr);
    const calls = await changes(t);
    assert.ok(calls.indexOf('compose up -d --no-build --force-recreate teamclaude') < calls.indexOf('stop -t 900 tc-teamclaude-handoff'), calls.join('\n'));
    assert.equal(await t.state('container'), 'new');
    assert.ok(existsSync(join(t.stub, 'running')));
    assert.equal(existsSync(join(t.stub, 'handoff')), false);
  } finally {
    await t.cleanup();
  }
});

test('reconcile: the copy is kept when the new service container does not answer, because it may be all that serves', async () => {
  const t = await setup();
  try {
    await leftover(t);
    await t.mark('service_never_answers');
    const r = t.runWith(t.reporting, '--no-pull');
    assert.equal(r.status, 1);
    const calls = await changes(t);
    assert.ok(!calls.some((c) => c.endsWith('tc-teamclaude-handoff') && (c.startsWith('stop ') || c.startsWith('rm '))), calls.join('\n'));
    assert.ok(existsSync(join(t.stub, 'handoff_running')));
    const final = await t.status();
    assert.equal(final.state, 'failed');
    assert.match(final.message, /tc-teamclaude-handoff was left running/);
  } finally {
    await t.cleanup();
  }
});

test('reconcile: a copy that does not answer never took over, so it goes and the service container is left as it is', async () => {
  const t = await setup();
  try {
    await leftover(t);
    await rm(join(t.stub, 'new_is_healthy'));
    const r = t.runWith(t.reporting, '--no-pull');
    assert.equal(r.status, 0, r.stderr);
    const calls = await changes(t);
    assert.ok(calls.includes('rm -f tc-teamclaude-handoff'), calls.join('\n'));
    assert.ok(calls.includes('compose up -d --no-build --no-recreate teamclaude'), calls.join('\n'));
    assert.ok(!calls.includes('stop -t 900 cid1'), 'the serving container is not touched');
    assert.equal(await t.state('container'), 'old');
    // The tag goes back to what serves, so a later compose up cannot start the unchecked build.
    assert.equal(await t.state('local'), 'old');
  } finally {
    await t.cleanup();
  }
});

test('reconcile: then the run carries on and updates as usual', async () => {
  const t = await setup();
  try {
    await leftover(t);
    await t.mark('revision', `${sha('b')}\n`);
    const r = t.runWith(t.reporting, '--no-pull');
    assert.equal(r.status, 0, r.stderr);
    const calls = await changes(t);
    // The leftover is gone before anything is built, and a fresh handoff follows.
    assert.ok(calls.indexOf('rm tc-teamclaude-handoff') < calls.findIndex((c) => c === 'compose build'), calls.join('\n'));
    assert.ok(calls.some((c) => c.startsWith('compose run')), calls.join('\n'));
    assert.equal(await t.state('container'), 'new');
    assert.equal((await t.status()).state, 'updated');
  } finally {
    await t.cleanup();
  }
});

// The check that runs inside the container is the heredoc in the script. These
// run that text with node against real sockets, so what is tested is the code
// that ships and not a copy of it.
const answersJs = (() => {
  const m = /read -r -d '' answers_js <<'JS' \|\| true\n([\s\S]*?)\nJS\n/.exec(readFileSync(scriptPath, 'utf8'));
  if (!m) throw new Error('answers_js not found in scripts/redeploy.sh');
  return m[1];
})();

/**
 * A status server whose replies come from `reply(n)`, n counting connections.
 * @param {(n: number, req: import('node:http').IncomingMessage) => { code: number, startedAt: string | null }} reply
 */
async function statusServer(reply) {
  let connections = 0;
  const sockets = new Set();
  const server = createServer((req, res) => {
    const out = reply(connections, req);
    res.writeHead(out.code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ server: { startedAt: out.startedAt } }));
  });
  server.on('connection', (socket) => { connections++; sockets.add(socket); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  return {
    port,
    connections: () => connections,
    close: () => new Promise((resolve) => { server.close(() => resolve(undefined)); server.closeAllConnections(); }),
  };
}

/**
 * @param {number} port @param {string} since
 * @param {NodeJS.ProcessEnv} [extra]
 */
async function runAnswers(port, since, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'tc-answers-'));
  try {
    const config = join(dir, 'teamclaude.json');
    await writeFile(config, JSON.stringify({ proxy: { port } }));
    const env = { ...process.env, TEAMCLAUDE_CONFIG: config, ...extra };
    for (const key of ['TEAMROUTER_CONFIG', 'HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NODE_USE_ENV_PROXY']) {
      if (!(key in extra)) delete env[key];
    }
    // Not spawnSync: the status server lives in this process and has to answer.
    return await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', answersJs, since], { env, stdio: 'ignore' });
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('the check did not end')); }, 20_000);
      child.on('error', reject);
      child.on('exit', (code) => { clearTimeout(timer); resolve(code); });
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('the answers check keeps making fresh connections until the process it wants replies', async () => {
  const since = Date.now();
  // The first three connections land on the old process, which started
  // before; n counts connections, this one included.
  const server = await statusServer((n) => ({ code: 200, startedAt: new Date(n <= 3 ? since - 60_000 : since + 1).toISOString() }));
  try {
    assert.equal(await runAnswers(server.port, new Date(since).toISOString()), 0);
    assert.equal(server.connections(), 4);
  } finally {
    await server.close();
  }
});

test('the answers check gives up after 20 connections when only the old process answers', async () => {
  const since = Date.now();
  const server = await statusServer(() => ({ code: 200, startedAt: new Date(since - 1).toISOString() }));
  try {
    assert.equal(await runAnswers(server.port, new Date(since).toISOString()), 1);
    assert.equal(server.connections(), 20);
  } finally {
    await server.close();
  }
});

test('the answers check takes a start time equal to the container start, and needs a 2xx', async () => {
  const since = Date.now();
  const same = await statusServer(() => ({ code: 200, startedAt: new Date(since).toISOString() }));
  const refusing = await statusServer(() => ({ code: 503, startedAt: new Date(since + 5).toISOString() }));
  try {
    assert.equal(await runAnswers(same.port, new Date(since).toISOString()), 0);
    // Docker prints nanoseconds; Date.parse reads them.
    assert.equal(await runAnswers(same.port, `${new Date(since).toISOString().replace('Z', '')}999Z`), 0);
    assert.equal(await runAnswers(refusing.port, new Date(since).toISOString()), 1);
  } finally {
    await same.close();
    await refusing.close();
  }
});

test('the answers check fails when nothing listens, and reads TEAMROUTER_CONFIG before TEAMCLAUDE_CONFIG', async () => {
  const closed = await statusServer(() => ({ code: 200, startedAt: new Date().toISOString() }));
  const { port } = closed;
  await closed.close();
  assert.equal(await runAnswers(port, new Date(0).toISOString()), 1);

  const since = Date.now();
  const server = await statusServer(() => ({ code: 200, startedAt: new Date(since + 1).toISOString() }));
  const dir = await mkdtemp(join(tmpdir(), 'tc-answers-'));
  try {
    const renamed = join(dir, 'renamed.json');
    await writeFile(renamed, JSON.stringify({ proxy: { port: server.port } }));
    // TEAMCLAUDE_CONFIG (set by runAnswers) names a port with nothing on it.
    assert.equal(await runAnswers(port, new Date(since).toISOString(), { TEAMROUTER_CONFIG: renamed }), 0);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
