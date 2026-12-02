import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  calendarFor, checkoutFromPlist, checkoutFromService, composeUpdateAgentPath, composeUpdateLogPath,
  composeUpdatePathUnitPath, composeUpdateServicePath, composeUpdateStatus, composeUpdateTimerPath, everyFromPlist, everyFromTimer,
  composeInterpolations, envAssignments, formatEvery, installComposeUpdate, parseEvery, parseNextElapse, randomizedDelay, renderComposeUpdate,
  runningInContainer, systemdUnquote, uninstallComposeUpdate, updateLocation, updaterPath, COMPOSE_UPDATE_LABEL,
  COMPOSE_UPDATE_PATH, COMPOSE_UPDATE_SERVICE, COMPOSE_UPDATE_TIMER,
} from '../src/compose-update.js';
import { updateFiles } from '../src/host-update.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const indexPath = fileURLToPath(new URL('../src/index.js', import.meta.url));

test('parseEvery accepts 15m through 30d and rejects the rest', () => {
  assert.equal(parseEvery('15m'), 15 * 60);
  assert.equal(parseEvery('12h'), 12 * 3600);
  assert.equal(parseEvery('1d'), 86400);
  assert.equal(parseEvery('24h'), 86400);
  assert.equal(parseEvery('30d'), 30 * 86400);
  assert.equal(parseEvery(' 1d '), 86400);
  for (const bad of ['', '1', '1w', '1.5h', '0d', '14m', '31d', 'daily', '-1h']) {
    assert.equal(parseEvery(bad), null, bad);
  }
});

test('calendar expressions cover the intervals that land on the clock', () => {
  assert.equal(calendarFor(86400), 'daily');
  assert.equal(calendarFor(3600), 'hourly');
  assert.equal(calendarFor(12 * 3600), '*-*-* 00/12:00:00');
  assert.equal(calendarFor(15 * 60), '*-*-* *:00/15:00');
  assert.equal(calendarFor(90 * 60), null);
  assert.equal(calendarFor(2 * 86400), null);
  assert.equal(formatEvery(86400), '1d');
  assert.equal(formatEvery(90 * 60), '90min');
  assert.equal(randomizedDelay(86400), '15min');
  assert.equal(randomizedDelay(15 * 60), '3min');
});

test('systemdUnquote reverses quoting and percent-doubling', () => {
  assert.equal(systemdUnquote('"/tmp/a b"'), '/tmp/a b');
  assert.equal(systemdUnquote('"/tmp/a%%h"'), '/tmp/a%h');
  assert.equal(systemdUnquote('"say \\"hi\\""'), 'say "hi"');
});

test('updaterPath keeps git and docker and does not repeat a directory', () => {
  assert.equal(updaterPath('/usr/bin/git', '/usr/bin/docker'), '/usr/bin:/usr/local/bin:/bin');
});

test('runningInContainer is the docker or podman marker, not a guess', () => {
  assert.equal(runningInContainer((p) => p === '/.dockerenv'), true);
  assert.equal(runningInContainer((p) => p === '/run/.containerenv'), true);
  assert.equal(runningInContainer(() => false), false);
});

test('composeInterpolations keeps required variables and defaults apart', () => {
  const items = composeInterpolations([
    'image: ${IMAGE:-teamclaude}',
    'port: "${TAILSCALE_IP:?set it}"',
    'other: ${OPTIONAL}',
    'bare: $BARE',
    'literal: $$HOME',
    'alt: ${SET:+yes}',
  ].join('\n'));
  const byName = Object.fromEntries(items.map((item) => [item.name, item.required]));
  assert.equal(byName.IMAGE, false);
  assert.equal(byName.TAILSCALE_IP, true);
  assert.equal(byName.OPTIONAL, false);
  assert.equal(byName.BARE, false);
  assert.equal(byName.SET, false);
  assert.equal(byName.HOME, undefined);
});

test('envAssignments accepts KEY=VALUE and rejects a bare word', () => {
  const ok = envAssignments(['DOCKER_HOST=tcp://example:2375', 'TAILSCALE_IP=100.64.0.1']);
  assert.equal(ok.ok, true);
  if (!ok.ok) return;
  assert.deepEqual(ok.values, { DOCKER_HOST: 'tcp://example:2375', TAILSCALE_IP: '100.64.0.1' });
  const bad = envAssignments(['DOCKER_HOST']);
  assert.equal(bad.ok, false);
});

test('parseNextElapse reads the timestamp systemctl show actually prints', () => {
  // `show --value` prints local time. The zone abbreviation is not parsed.
  const shown = 'Fri 2026-11-06 00:00:00 CST';
  assert.equal(parseNextElapse(shown), new Date(2026, 10, 6, 0, 0, 0).toISOString());
  assert.equal(parseNextElapse(`${shown}\n`), new Date(2026, 10, 6, 0, 0, 0).toISOString());
  // A bare integer is the D-Bus microsecond property, not what show --value prints.
  assert.equal(parseNextElapse('1700000000000000'), new Date(1700000000000).toISOString());
  assert.equal(parseNextElapse('n/a'), null);
  assert.equal(parseNextElapse(''), null);
  assert.equal(parseNextElapse('0'), null);
  assert.equal(parseNextElapse('5'), null);
  assert.equal(parseNextElapse('2w 31min ago'), null);
});

/**
 * What `docker compose config --format json` prints for a service whose data
 * directory is bind-mounted, which is how this project's own compose file is.
 * @param {string} source  the host directory
 * @param {Record<string, any>} [service]
 */
function composeJson(source, service = {}) {
  return {
    name: 'teamclaude',
    services: {
      teamclaude: {
        image: 'teamclaude:local',
        network_mode: 'host',
        environment: { TEAMCLAUDE_HOST: '0.0.0.0' },
        volumes: [{ type: 'bind', source, target: '/data', bind: { create_host_path: true } }],
        ...service,
      },
    },
  };
}

/**
 * A throwaway checkout plus a home directory the units can be written into,
 * and a data directory standing in for the one Compose bind-mounts at /data.
 * `run` records systemctl and launchctl and never calls the real ones; it
 * answers `docker compose config` with `t.docker`, which a test can change.
 */
async function setup() {
  const home = await mkdtemp(join(tmpdir(), 'tc-compose-update-'));
  const checkout = join(home, 'checkout');
  const data = join(home, 'data');
  await mkdir(join(checkout, 'scripts'), { recursive: true });
  await mkdir(data);
  await writeFile(join(checkout, 'scripts', 'redeploy.sh'), '#!/usr/bin/env bash\nexit 0\n');
  await writeFile(join(checkout, 'docker-compose.yml'), 'name: teamclaude\n');
  await writeFile(join(checkout, '.git'), 'gitdir: /nowhere\n');
  const calls = [];
  /** What each `docker compose config` was run with. */
  const composeRuns = [];
  const docker = { code: 0, stdout: JSON.stringify(composeJson(data)), stderr: '' };
  const run = (cmd, args, options) => {
    calls.push([cmd, ...args].join(' '));
    if (args[0] === 'compose') {
      composeRuns.push({ cmd, args, options });
      return { ...docker };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  const logs = [];
  const base = {
    root: checkout,
    home,
    xdgConfig: join(home, 'xdg'),
    kind: /** @type {'systemd'} */ ('systemd'),
    uid: 1000,
    inContainer: false,
    platform: 'linux',
    env: /** @type {NodeJS.ProcessEnv} */ ({}),
    lookup: (/** @type {string} */ name) => (name === 'git' ? '/usr/bin/git' : name === 'docker' ? '/usr/local/bin/docker' : null),
    run,
    log: (/** @type {string} */ line) => { logs.push(line); },
    now: () => new Date('2030-01-02T03:04:05.000Z'),
  };
  return {
    home,
    checkout,
    data,
    files: updateFiles(join(data, 'teamclaude.json')),
    calls,
    composeRuns,
    docker,
    logs,
    base,
    cleanup: () => rm(home, { recursive: true, force: true }),
  };
}

const dockerCall = '/usr/local/bin/docker compose config --format json';

test('install writes a timer that runs redeploy.sh and does not start the oneshot', async () => {
  const t = await setup();
  try {
    const res = await installComposeUpdate(t.base);
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.every, '1d');
    assert.equal(res.file, composeUpdateTimerPath(t.home, t.base.xdgConfig));
    const service = await readFile(composeUpdateServicePath(t.home, t.base.xdgConfig), 'utf8');
    const timer = await readFile(res.file, 'utf8');
    const script = join(t.checkout, 'scripts', 'redeploy.sh');
    assert.match(service, new RegExp(`ExecStart="${script}"`));
    assert.match(service, /TimeoutStartSec=infinity/);
    assert.doesNotMatch(service, /TimeoutStartSec=30min/);
    assert.match(service, /Type=oneshot/);
    assert.doesNotMatch(service, /\/bin\/sh|RemainAfterExit=yes|--force/);
    assert.match(service, /git pull, docker compose build, and docker compose up -d/);
    assert.equal(checkoutFromService(service), t.checkout);
    assert.match(timer, /OnCalendar=daily/);
    assert.match(timer, /Persistent=true/);
    assert.doesNotMatch(timer, /OnStartupSec=/);
    assert.equal(everyFromTimer(timer), '1d');
    assert.deepEqual(t.calls, [
      dockerCall,
      'systemctl --user daemon-reload',
      `systemctl --user enable --now ${COMPOSE_UPDATE_TIMER}`,
      `systemctl --user enable --now ${COMPOSE_UPDATE_PATH}`,
    ]);
  } finally {
    await t.cleanup();
  }
});

test('a 12h interval is a calendar and a 90m interval is monotonic', async () => {
  const t = await setup();
  try {
    const half = await renderComposeUpdate({ ...t.base, every: '12h' });
    assert.equal(half.ok, true);
    if (!half.ok) return;
    assert.match(half.text, /OnCalendar=\*-\*-\* 00\/12:00:00/);
    assert.match(half.text, /# teamclaude-compose-every=12h/);
    const odd = await renderComposeUpdate({ ...t.base, every: '90m' });
    assert.equal(odd.ok, true);
    if (!odd.ok) return;
    assert.match(odd.text, /OnStartupSec=90min/);
    assert.match(odd.text, /OnUnitActiveSec=90min/);
    assert.doesNotMatch(odd.text, /OnCalendar=/);
  } finally {
    await t.cleanup();
  }
});

test('WorkingDirectory is an unquoted path, and ExecStart stays quoted', async () => {
  const t = await setup();
  try {
    const spaced = join(t.home, 'a b');
    await mkdir(join(spaced, 'scripts'), { recursive: true });
    await writeFile(join(spaced, 'scripts', 'redeploy.sh'), '#!/bin/bash\n');
    await writeFile(join(spaced, 'docker-compose.yml'), 'x\n');
    await writeFile(join(spaced, '.git'), 'gitdir: x\n');
    const res = await renderComposeUpdate({ ...t.base, root: spaced });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.match(res.text, /^WorkingDirectory=\/.*\/a b$/m);
    assert.doesNotMatch(res.text, /^WorkingDirectory="/m);
    assert.match(res.text, /^ExecStart="\/.*\/a b\/scripts\/redeploy\.sh"$/m);
    assert.equal(checkoutFromService(res.text), spaced);

    const percent = join(t.home, 'a%b');
    await mkdir(join(percent, 'scripts'), { recursive: true });
    await writeFile(join(percent, 'scripts', 'redeploy.sh'), '#!/bin/bash\n');
    await writeFile(join(percent, 'docker-compose.yml'), 'x\n');
    await writeFile(join(percent, '.git'), 'gitdir: x\n');
    const again = await renderComposeUpdate({ ...t.base, root: percent });
    assert.equal(again.ok, true);
    if (!again.ok) return;
    assert.match(again.text, /^WorkingDirectory=\/.*\/a%%b$/m);
    assert.match(again.text, /^ExecStart="\/.*\/a%%b\/scripts\/redeploy\.sh"$/m);
    assert.equal(checkoutFromService(again.text), percent);
  } finally {
    await t.cleanup();
  }
});

test('a checkout path that would break the unit line is refused', async () => {
  const t = await setup();
  try {
    const res = await renderComposeUpdate({ ...t.base, root: '/tmp/checkout\\', exists: () => true });
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.match(res.error, /backslash/);
    assert.equal(t.calls.length, 0);
  } finally {
    await t.cleanup();
  }
});

test('a control character in the checkout path is refused and nothing is written', async () => {
  const t = await setup();
  try {
    const res = await installComposeUpdate({
      ...t.base,
      root: `/tmp/bad\npath`,
      exists: () => true,
    });
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.match(res.error, /control character/);
    assert.equal(t.calls.length, 0);
  } finally {
    await t.cleanup();
  }
});

test('COMPOSE_FILE and TEAMROUTER_SERVICE are baked in, and the renamed variable wins', async () => {
  const t = await setup();
  try {
    const alt = join(t.checkout, 'docker', 'preview.yml');
    await mkdir(join(t.checkout, 'docker'), { recursive: true });
    await writeFile(alt, 'name: preview\n');
    const res = await renderComposeUpdate({
      ...t.base,
      env: { COMPOSE_FILE: 'docker/preview.yml:docker/missing.yml', TEAMCLAUDE_SERVICE: 'teamclaude', TEAMROUTER_SERVICE: 'preview' },
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.match(res.text, /COMPOSE_FILE=docker\/preview.yml:docker\/missing.yml/);
    assert.match(res.text, /TEAMCLAUDE_SERVICE=preview/);
    assert.doesNotMatch(res.text, /TEAMCLAUDE_SERVICE=teamclaude/);
  } finally {
    await t.cleanup();
  }
});

test('install is refused for root, a container, a missing tool, or a checkout that is not compose', async () => {
  const t = await setup();
  try {
    const cases = [
      [{ uid: 0 }, /root/],
      [{ inContainer: true }, /inside the container/],
      [{ lookup: () => null }, /git was not found/],
      [{ lookup: (/** @type {string} */ name) => (name === 'git' ? '/usr/bin/git' : null) }, /docker was not found/],
      [{ root: t.home }, /redeploy.sh/],
      [{ every: '1m' }, /15m and 30d/],
      [{ kind: null, platform: 'win32' }, /No timer integration/],
    ];
    for (const [extra, pattern] of cases) {
      const res = await installComposeUpdate({ ...t.base, ...extra });
      assert.equal(res.ok, false, JSON.stringify(extra));
      if (res.ok) continue;
      assert.match(res.error, pattern, JSON.stringify(extra));
    }
    assert.equal(t.calls.length, 0);
    await rm(join(t.checkout, 'docker-compose.yml'));
    const missing = await installComposeUpdate(t.base);
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.match(missing.error, /No compose file/);
  } finally {
    await t.cleanup();
  }
});

test('a missing compose file named by COMPOSE_FILE is refused', async () => {
  const t = await setup();
  try {
    const res = await installComposeUpdate({ ...t.base, env: { COMPOSE_FILE: 'nope.yml' } });
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.match(res.error, /nope.yml/);
    assert.equal(t.calls.length, 0);
  } finally {
    await t.cleanup();
  }
});

test('a failed systemctl enable leaves the error and does not pretend the timer is armed', async () => {
  const t = await setup();
  try {
    const res = await installComposeUpdate({
      ...t.base,
      run: (cmd, args) => {
        t.calls.push([cmd, ...args].join(' '));
        if (args.includes('enable')) return { code: 1, stdout: '', stderr: 'enable failed' };
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.match(res.error, /enable failed/);
  } finally {
    await t.cleanup();
  }
});

test('status reads the installed timer and uninstall removes every unit', async () => {
  const t = await setup();
  try {
    assert.equal((await installComposeUpdate(t.base)).ok, true);
    const status = await composeUpdateStatus({
      ...t.base,
      run: (cmd, args) => {
        if (args.includes('is-active')) return { code: 0, stdout: 'active\n', stderr: '' };
        if (args.includes('show')) return { code: 0, stdout: 'Fri 2026-11-06 00:00:00 CST\n', stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(status.installed, true);
    assert.equal(status.active, true);
    assert.equal(status.every, '1d');
    assert.equal(status.checkout, t.checkout);
    assert.equal(status.next, new Date(2026, 10, 6, 0, 0, 0).toISOString());
    assert.match(status.logs || '', new RegExp(COMPOSE_UPDATE_SERVICE));

    t.calls.length = 0;
    const gone = await uninstallComposeUpdate(t.base);
    assert.equal(gone.ok, true);
    assert.deepEqual(t.calls, [
      `systemctl --user disable --now ${COMPOSE_UPDATE_TIMER}`,
      `systemctl --user disable --now ${COMPOSE_UPDATE_PATH}`,
      `systemctl --user clean ${COMPOSE_UPDATE_TIMER} --what=state`,
      'systemctl --user daemon-reload',
    ]);
    const after = await readFile(composeUpdateTimerPath(t.home, t.base.xdgConfig), 'utf8').catch((e) => e.code);
    assert.equal(after, 'ENOENT');
    const bare = await composeUpdateStatus({ ...t.base, run: () => ({ code: 3, stdout: 'inactive\n', stderr: '' }) });
    assert.equal(bare.installed, false);
    assert.equal(bare.detail, 'not installed');
  } finally {
    await t.cleanup();
  }
});

test('uninstall stops when systemctl cannot reach the user manager', async () => {
  const t = await setup();
  try {
    assert.equal((await installComposeUpdate(t.base)).ok, true);
    const timer = composeUpdateTimerPath(t.home, t.base.xdgConfig);
    t.calls.length = 0;
    const gone = await uninstallComposeUpdate({
      ...t.base,
      run: (cmd, args) => {
        t.calls.push([cmd, ...args].join(' '));
        if (args.includes('disable')) return { code: 1, stdout: '', stderr: 'Failed to connect to bus: No such file or directory' };
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(gone.ok, false);
    if (gone.ok) return;
    assert.match(gone.error, /Failed to connect to bus/);
    assert.deepEqual(t.calls, [`systemctl --user disable --now ${COMPOSE_UPDATE_TIMER}`]);
    assert.match(await readFile(timer, 'utf8'), /OnCalendar=daily/);

    t.calls.length = 0;
    const cleaned = await uninstallComposeUpdate({
      ...t.base,
      run: (cmd, args) => {
        t.calls.push([cmd, ...args].join(' '));
        if (args.includes('clean')) return { code: 1, stdout: '', stderr: 'Failed to connect to bus: No such file or directory' };
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(cleaned.ok, false);
    if (cleaned.ok) return;
    assert.match(cleaned.error, /Failed to connect to bus/);
    assert.deepEqual(t.calls, [
      `systemctl --user disable --now ${COMPOSE_UPDATE_TIMER}`,
      `systemctl --user disable --now ${COMPOSE_UPDATE_PATH}`,
      `systemctl --user clean ${COMPOSE_UPDATE_TIMER} --what=state`,
    ]);
    assert.match(await readFile(timer, 'utf8'), /OnCalendar=daily/);
  } finally {
    await t.cleanup();
  }
});

test('uninstall of a timer that is not loaded still removes the unit files', async () => {
  const t = await setup();
  try {
    assert.equal((await installComposeUpdate(t.base)).ok, true);
    const gone = await uninstallComposeUpdate({
      ...t.base,
      run: (cmd, args) => {
        t.calls.push([cmd, ...args].join(' '));
        if (args.includes('disable')) return { code: 1, stdout: '', stderr: `Failed to disable unit: Unit ${COMPOSE_UPDATE_TIMER} does not exist` };
        if (args.includes('clean')) return { code: 1, stdout: '', stderr: `Failed to add reference to unit ${COMPOSE_UPDATE_TIMER}: Unit ${COMPOSE_UPDATE_TIMER} not found.` };
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(gone.ok, true);
    const after = await readFile(composeUpdateTimerPath(t.home, t.base.xdgConfig), 'utf8').catch((e) => e.code);
    assert.equal(after, 'ENOENT');
  } finally {
    await t.cleanup();
  }
});

test('a failed daemon-reload is not reported as a finished uninstall', async () => {
  const t = await setup();
  try {
    assert.equal((await installComposeUpdate(t.base)).ok, true);
    const gone = await uninstallComposeUpdate({
      ...t.base,
      run: (cmd, args) => {
        t.calls.push([cmd, ...args].join(' '));
        if (args.includes('daemon-reload')) return { code: 1, stdout: '', stderr: 'Failed to reload: Connection reset by peer' };
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(gone.ok, false);
    if (gone.ok) return;
    assert.match(gone.error, /Connection reset/);
    const after = await readFile(composeUpdateTimerPath(t.home, t.base.xdgConfig), 'utf8').catch((e) => e.code);
    assert.equal(after, 'ENOENT');
  } finally {
    await t.cleanup();
  }
});

test('launchd installs one agent that waits out the interval and does not run at load', async () => {
  const t = await setup();
  try {
    const res = await installComposeUpdate({ ...t.base, kind: 'launchd', platform: 'darwin' });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    const file = composeUpdateAgentPath(t.home);
    assert.equal(res.file, file);
    const plist = await readFile(file, 'utf8');
    assert.match(plist, new RegExp(`<string>${COMPOSE_UPDATE_LABEL}</string>`));
    assert.match(plist, /<key>RunAtLoad<\/key>\s*<false\/>/);
    assert.match(plist, /<key>StartInterval<\/key>\s*<integer>86400<\/integer>/);
    assert.doesNotMatch(plist, /<key>KeepAlive<\/key>/);
    assert.equal(checkoutFromPlist(plist), t.checkout);
    assert.equal(everyFromPlist(plist), '1d');
    assert.match(plist, /<string>\/usr\/bin:\/usr\/local\/bin:\/bin<\/string>/);
    assert.deepEqual(t.calls, [
      `launchctl print gui/1000/${COMPOSE_UPDATE_LABEL}`,
      `launchctl bootout gui/1000/${COMPOSE_UPDATE_LABEL}`,
      `launchctl bootstrap gui/1000 ${file}`,
    ]);
    const status = await composeUpdateStatus({
      ...t.base,
      kind: 'launchd',
      platform: 'darwin',
      run: () => ({ code: 0, stdout: 'loaded', stderr: '' }),
    });
    assert.equal(status.active, true);
    assert.equal(status.logs, composeUpdateLogPath(t.home));
  } finally {
    await t.cleanup();
  }
});

test('a running redeploy is not unloaded by install or uninstall', async () => {
  const t = await setup();
  try {
    const running = (/** @type {string} */ cmd, /** @type {string[]} */ args) => {
      t.calls.push([cmd, ...args].join(' '));
      if (args[0] === 'print') return { code: 0, stdout: 'state = running\npid = 4242\n', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
    const res = await installComposeUpdate({ ...t.base, kind: 'launchd', platform: 'darwin', run: running });
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.match(res.error, /still running/);
    assert.deepEqual(t.calls, [`launchctl print gui/1000/${COMPOSE_UPDATE_LABEL}`]);
    const file = composeUpdateAgentPath(t.home);
    assert.equal(await readFile(file, 'utf8').catch((e) => e.code), 'ENOENT');

    t.calls.length = 0;
    const idle = await installComposeUpdate({
      ...t.base,
      kind: 'launchd',
      platform: 'darwin',
      run: (cmd, args) => {
        t.calls.push([cmd, ...args].join(' '));
        if (args[0] === 'print') return { code: 0, stdout: 'state = waiting\n', stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(idle.ok, true);
    // Waiting is not a running redeploy, so the plist is written and loaded.
    assert.match(await readFile(file, 'utf8'), new RegExp(COMPOSE_UPDATE_LABEL));

    t.calls.length = 0;
    const gone = await uninstallComposeUpdate({
      ...t.base,
      kind: 'launchd',
      platform: 'darwin',
      run: running,
    });
    assert.equal(gone.ok, false);
    if (gone.ok) return;
    assert.match(gone.error, /still running/);
    assert.deepEqual(t.calls, [`launchctl print gui/1000/${COMPOSE_UPDATE_LABEL}`]);
    assert.match(await readFile(file, 'utf8'), new RegExp(COMPOSE_UPDATE_LABEL));
  } finally {
    await t.cleanup();
  }
});

test('the timer keeps the Docker target and a required compose variable', async () => {
  const t = await setup();
  try {
    await writeFile(join(t.checkout, 'docker-compose.yml'), 'name: teamclaude\nports:\n  - "${TAILSCALE_IP:?set it}:3466:3456"\n');
    const missing = await renderComposeUpdate(t.base);
    assert.equal(missing.ok, false);
    if (missing.ok) return;
    assert.match(missing.error, /TAILSCALE_IP/);
    assert.match(missing.error, /--env/);
    assert.equal(t.calls.length, 0);

    const env = {
      DOCKER_HOST: 'tcp://example:2375',
      COMPOSE_PROJECT_NAME: 'preview',
      TAILSCALE_IP: '100.64.0.1',
      AWS_SECRET_ACCESS_KEY: 'do-not-copy',
      IMAGE: 'custom:latest',
    };
    await writeFile(join(t.checkout, 'docker-compose.yml'), 'name: teamclaude\nimage: ${IMAGE:-teamclaude}\nports:\n  - "${TAILSCALE_IP:?set it}:3466:3456"\n');
    const res = await renderComposeUpdate({ ...t.base, env });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.match(res.text, /DOCKER_HOST=tcp:\/\/example:2375/);
    assert.match(res.text, /COMPOSE_PROJECT_NAME=preview/);
    assert.match(res.text, /TAILSCALE_IP=100\.64\.0\.1/);
    assert.match(res.text, /IMAGE=custom:latest/);
    assert.doesNotMatch(res.text, /do-not-copy/);
    assert.doesNotMatch(res.text, /AWS_SECRET_ACCESS_KEY/);

    const plist = await renderComposeUpdate({ ...t.base, env, kind: 'launchd', platform: 'darwin' });
    assert.equal(plist.ok, true);
    if (!plist.ok) return;
    assert.match(plist.text, /<key>DOCKER_HOST<\/key>\s*<string>tcp:\/\/example:2375<\/string>/);
    assert.match(plist.text, /<key>TAILSCALE_IP<\/key>\s*<string>100\.64\.0\.1<\/string>/);
    assert.doesNotMatch(plist.text, /do-not-copy/);

    await mkdir(join(t.checkout, 'docker'), { recursive: true });
    await writeFile(join(t.checkout, 'docker', 'preview.yml'), 'ports:\n  - "${TAILSCALE_IP:?set it}:3466:3456"\n');
    await writeFile(join(t.checkout, 'docker', '.env'), 'TAILSCALE_IP=100.64.0.2\n');
    await writeFile(join(t.checkout, '.env'), 'TAILSCALE_IP=100.64.0.9\n');
    const fromFile = await renderComposeUpdate({
      ...t.base,
      env: { COMPOSE_FILE: 'docker/preview.yml' },
    });
    assert.equal(fromFile.ok, true);
    if (!fromFile.ok) return;
    assert.doesNotMatch(fromFile.text, /TAILSCALE_IP=/);
    assert.match(fromFile.text, /COMPOSE_FILE=docker\/preview.yml/);
  } finally {
    await t.cleanup();
  }
});

test('uninstall on launchd reports a bootout failure and keeps the plist', async () => {
  const t = await setup();
  try {
    const res = await installComposeUpdate({ ...t.base, kind: 'launchd', platform: 'darwin' });
    assert.equal(res.ok, true);
    const file = composeUpdateAgentPath(t.home);
    const gone = await uninstallComposeUpdate({
      ...t.base,
      kind: 'launchd',
      platform: 'darwin',
      run: () => ({ code: 5, stdout: '', stderr: 'Boot-out failed: 5: Input/output error' }),
    });
    assert.equal(gone.ok, false);
    if (gone.ok) return;
    assert.match(gone.error, /Input\/output error/);
    assert.match(await readFile(file, 'utf8'), new RegExp(COMPOSE_UPDATE_LABEL));
  } finally {
    await t.cleanup();
  }
});

test('uninstall on launchd removes a plist whose job is not loaded', async () => {
  const t = await setup();
  try {
    const res = await installComposeUpdate({ ...t.base, kind: 'launchd', platform: 'darwin' });
    assert.equal(res.ok, true);
    const file = composeUpdateAgentPath(t.home);
    const gone = await uninstallComposeUpdate({
      ...t.base,
      kind: 'launchd',
      platform: 'darwin',
      run: () => ({ code: 3, stdout: '', stderr: 'Boot-out failed: 3: No such process' }),
    });
    assert.equal(gone.ok, true);
    const after = await readFile(file, 'utf8').catch((e) => e.code);
    assert.equal(after, 'ENOENT');
  } finally {
    await t.cleanup();
  }
});

test('systemd-analyze accepts the unit and rejects a quoted WorkingDirectory', async (t) => {
  const probe = spawnSync('systemd-analyze', ['--version'], { encoding: 'utf8' });
  if (probe.error) {
    t.skip('systemd-analyze is not installed');
    return;
  }
  const home = await setup();
  try {
    const root = join(home.home, 'a b%c');
    await mkdir(join(root, 'scripts'), { recursive: true });
    const script = join(root, 'scripts', 'redeploy.sh');
    await writeFile(script, '#!/bin/sh\nexit 0\n');
    await chmod(script, 0o755);
    await writeFile(join(root, 'docker-compose.yml'), 'ports:\n  - "${TAILSCALE_IP:?set it}:3466:3456"\n');
    await writeFile(join(root, '.git'), 'gitdir: x\n');
    const res = await installComposeUpdate({
      ...home.base,
      root,
      env: {
        DOCKER_HOST: 'tcp://example:2375',
        COMPOSE_PROJECT_NAME: 'a b',
        TAILSCALE_IP: '100.64.0.1',
      },
    });
    assert.equal(res.ok, true);
    const file = composeUpdateServicePath(home.home, home.base.xdgConfig);
    const text = await readFile(file, 'utf8');
    assert.match(text, /^WorkingDirectory=.*\/a b%%c$/m);
    assert.doesNotMatch(text, /^WorkingDirectory="/m);
    assert.match(text, /Environment="DOCKER_HOST=tcp:\/\/example:2375"/);
    assert.match(text, /Environment="COMPOSE_PROJECT_NAME=a b"/);
    assert.match(text, /Environment="TAILSCALE_IP=100\.64\.0\.1"/);
    const ok = spawnSync('systemd-analyze', ['verify', file], { encoding: 'utf8' });
    assert.equal(ok.status, 0, `${ok.stderr}\n${ok.stdout}`);
    const quoted = text.replace(/^(WorkingDirectory=)(.*)$/m, '$1"$2"');
    const bad = join(home.home, 'quoted.service');
    await writeFile(bad, quoted);
    const fail = spawnSync('systemd-analyze', ['verify', bad], { encoding: 'utf8' });
    assert.notEqual(fail.status, 0);
    assert.match(`${fail.stdout}\n${fail.stderr}`, /path is not absolute/);
  } finally {
    await home.cleanup();
  }
});

test('status and uninstall from inside a container do not call systemctl', async () => {
  const t = await setup();
  try {
    const status = await composeUpdateStatus({ ...t.base, inContainer: true });
    assert.equal(status.refused, true);
    const gone = await uninstallComposeUpdate({ ...t.base, inContainer: true });
    assert.equal(gone.ok, false);
    assert.equal(t.calls.length, 0);
  } finally {
    await t.cleanup();
  }
});

/**
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} [env]
 */
function runCli(args, env = {}) {
  const child = spawn(process.execPath, [indexPath, ...args], {
    cwd: repoRoot,
    env: {
      ...process.env,
      TEAMROUTER_CONFIG: join(tmpdir(), 'tc-compose-update-unused.json'),
      TEAMCLAUDE_CONFIG: join(tmpdir(), 'tc-compose-update-unused.json'),
      TEAMCLAUDE_DISABLE_AUTOUPDATE: '1',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`timed out: ${args.join(' ')}`)); }, 30_000);
    child.on('error', reject);
    child.on('exit', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

test('an unknown compose subcommand prints usage and does not install anything', async () => {
  const r = await runCli(['update', 'compose', 'nope']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Usage: teamclaude update compose/);
  assert.match(r.stderr, /git pull, docker compose build, docker compose up -d/);
  assert.match(r.stderr, /--every 1d\|off/);
  assert.match(r.stderr, /Update in the dashboard/);
});

test('update on this git checkout points at the compose timer and does not run npm', async () => {
  const r = await runCli(['update']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /npm will not update it/);
  assert.match(r.stdout, /update compose install/);
  assert.match(r.stdout, /git pull, docker compose build, docker compose up -d/);
  assert.doesNotMatch(r.stdout + r.stderr, /Updating|npm install/);
});

test('help mentions the compose updater and the dashboard button', async () => {
  const r = await runCli(['help']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /update compose/);
  assert.match(r.stdout, /Update button/);
  assert.match(r.stdout, /--every 1d\|off/);
  assert.match(r.stdout, /--env KEY=VALUE/);
});

test('update compose --env rejects a missing or bare value', async () => {
  const missing = await runCli(['update', 'compose', 'print', '--env']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /--env needs KEY=VALUE/);
  const bare = await runCli(['update', 'compose', 'print', '--env', 'TAILSCALE_IP']);
  assert.equal(bare.code, 1);
  assert.match(bare.stderr, /not KEY=VALUE/);
});

// ── the dashboard's Update button ───────────────────────────────────────────

/** @param {Record<string, any>[]} volumes @param {Record<string, any>} [more] */
const withVolumes = (volumes, more = {}) => ({ services: { teamclaude: { volumes, ...more } } });

test('updateLocation maps the config file onto the host through the bind mount that holds it', () => {
  const found = updateLocation(composeJson('/srv/tc/data'), 'teamclaude');
  assert.equal(found.ok, true);
  if (!found.ok) return;
  // The image's own default, /data/teamclaude.json, is what is mapped.
  assert.equal(found.containerPath, '/data/teamclaude.json');
  assert.equal(found.configPath, '/srv/tc/data/teamclaude.json');
  assert.deepEqual(found.files, updateFiles('/srv/tc/data/teamclaude.json'));
  assert.equal(found.files.request, '/srv/tc/data/teamclaude.update-request.json');
  assert.equal(found.files.updater, '/srv/tc/data/teamclaude.updater.json');
});

test('updateLocation follows the config path the container is told, and the renamed variable wins', () => {
  const volumes = [{ type: 'bind', source: '/srv/tc/data', target: '/data' }];
  const nested = updateLocation(withVolumes(volumes, { environment: { TEAMCLAUDE_CONFIG: '/data/sub/tc.json' } }), 'teamclaude');
  assert.equal(nested.ok && nested.configPath, '/srv/tc/data/sub/tc.json');
  const both = updateLocation(withVolumes(volumes, { environment: { TEAMCLAUDE_CONFIG: '/data/old.json', TEAMROUTER_CONFIG: '/data/new.json' } }), 'teamclaude');
  assert.equal(both.ok && both.configPath, '/srv/tc/data/new.json');
  // Compose prints a map, and accepts a list in the file; both are read.
  const list = updateLocation(withVolumes(volumes, { environment: ['TEAMCLAUDE_HOST=0.0.0.0', 'TEAMCLAUDE_CONFIG=/data/listed.json'] }), 'teamclaude');
  assert.equal(list.ok && list.configPath, '/srv/tc/data/listed.json');
  // Set but empty is "not given", as everywhere else the variable is read.
  const empty = updateLocation(withVolumes(volumes, { environment: { TEAMROUTER_CONFIG: '' } }), 'teamclaude');
  assert.equal(empty.ok && empty.configPath, '/srv/tc/data/teamclaude.json');
});

test('updateLocation accepts a mount of a parent directory, a trailing slash, and picks the most specific mount', () => {
  const parent = updateLocation(withVolumes([{ type: 'bind', source: '/srv/tc', target: '/srv' }], { environment: { TEAMCLAUDE_CONFIG: '/srv/app/tc.json' } }), 'teamclaude');
  assert.equal(parent.ok && parent.configPath, '/srv/tc/app/tc.json');
  const slashes = updateLocation(withVolumes([{ type: 'bind', source: '/srv/tc/', target: '/data/' }]), 'teamclaude');
  assert.equal(slashes.ok && slashes.configPath, '/srv/tc/teamclaude.json');
  const specific = updateLocation(withVolumes([
    { type: 'bind', source: '/srv/outer', target: '/data' },
    { type: 'bind', source: '/srv/inner', target: '/data/sub' },
  ], { environment: { TEAMCLAUDE_CONFIG: '/data/sub/tc.json' } }), 'teamclaude');
  assert.equal(specific.ok && specific.configPath, '/srv/inner/tc.json');
  // A mount that only shares a name prefix with the directory does not cover it.
  const lookalike = updateLocation(withVolumes([{ type: 'bind', source: '/srv/x', target: '/dat' }]), 'teamclaude');
  assert.equal(lookalike.ok, false);
});

test('updateLocation says why there is no host path to watch', () => {
  /** @type {[unknown, string, RegExp][]} */
  const cases = [
    [composeJson('/x', { volumes: [{ type: 'volume', source: 'teamclaude-data', target: '/data' }] }), 'teamclaude', /\/data is a named volume \(teamclaude-data\).*bind-mount/],
    [composeJson('/x', { volumes: [{ type: 'tmpfs', target: '/data' }] }), 'teamclaude', /tmpfs mount/],
    [composeJson('/x', { volumes: [] }), 'teamclaude', /nothing is mounted at \/data/],
    [composeJson('/x', { volumes: undefined }), 'teamclaude', /nothing is mounted at \/data/],
    [composeJson('/x', { volumes: [{ type: 'bind', source: '/x', target: '/other' }] }), 'teamclaude', /nothing is mounted at \/data/],
    [composeJson('/x', { volumes: [{ type: 'bind', source: '/x/tc.json', target: '/data/teamclaude.json' }] }), 'teamclaude', /single file/],
    [composeJson('/x', { environment: { TEAMCLAUDE_CONFIG: 'tc.json' } }), 'teamclaude', /not absolute/],
    [composeJson('/x'), 'preview', /no service named "preview"/],
    [composeJson('relative/dir'), 'teamclaude', /no absolute host path/],
    [composeJson('/x\ny'), 'teamclaude', /control character/],
    [{}, 'teamclaude', /no service named/],
    [null, 'teamclaude', /no service named/],
    ['text', 'teamclaude', /no service named/],
  ];
  for (const [compose, service, pattern] of cases) {
    const found = updateLocation(compose, service);
    assert.equal(found.ok, false, JSON.stringify(compose));
    if (found.ok) continue;
    assert.match(found.reason, pattern);
  }
});

test('install asks Compose with the environment the unit gets, from the checkout', async () => {
  const t = await setup();
  try {
    await writeFile(join(t.checkout, 'docker-compose.yml'), 'ports:\n  - "${TAILSCALE_IP:?set it}:3466:3456"\n');
    const res = await installComposeUpdate({
      ...t.base,
      env: { COMPOSE_FILE: 'docker-compose.yml', TAILSCALE_IP: '100.64.0.1', DOCKER_HOST: 'tcp://example:2375', AWS_SECRET_ACCESS_KEY: 'do-not-copy' },
    });
    assert.equal(res.ok, true);
    assert.equal(t.composeRuns.length, 1);
    const [seen] = t.composeRuns;
    assert.equal(seen.cmd, '/usr/local/bin/docker');
    assert.deepEqual(seen.args, ['compose', 'config', '--format', 'json']);
    assert.equal(seen.options.cwd, t.checkout);
    assert.equal(seen.options.env.COMPOSE_FILE, 'docker-compose.yml');
    assert.equal(seen.options.env.TAILSCALE_IP, '100.64.0.1');
    assert.equal(seen.options.env.DOCKER_HOST, 'tcp://example:2375');
    assert.equal(seen.options.env.PATH, '/usr/bin:/usr/local/bin:/bin');
    assert.equal(seen.options.env.HOME, t.home);
    assert.equal(seen.options.env.AWS_SECRET_ACCESS_KEY, undefined);
  } finally {
    await t.cleanup();
  }
});

test('install looks up the service the unit will update, not always teamclaude', async () => {
  const t = await setup();
  try {
    const compose = { services: { preview: composeJson(t.data).services.teamclaude } };
    t.docker.stdout = JSON.stringify(compose);
    const named = await installComposeUpdate({ ...t.base, env: { TEAMCLAUDE_SERVICE: 'preview' } });
    assert.equal(named.ok && named.dashboard !== null, true);
    const unnamed = await installComposeUpdate(t.base);
    assert.equal(unnamed.ok, true);
    if (!unnamed.ok) return;
    assert.equal(unnamed.dashboard, null);
    assert.match(unnamed.dashboardNote || '', /no service named "teamclaude"/);
  } finally {
    await t.cleanup();
  }
});

test('install sets up the button: a path unit, the reporting variables, and an updater file', async () => {
  const t = await setup();
  try {
    const res = await installComposeUpdate({ ...t.base, every: '12h' });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.deepEqual(res.dashboard, { request: t.files.request, updater: t.files.updater });
    assert.equal(res.dashboardNote, null);

    const pathUnit = await readFile(composeUpdatePathUnitPath(t.home, t.base.xdgConfig), 'utf8');
    assert.match(pathUnit, /^\[Path\]$/m);
    assert.match(pathUnit, new RegExp(`^PathExists=${t.files.request.replaceAll('.', '\\.')}$`, 'm'));
    assert.match(pathUnit, new RegExp(`^Unit=${COMPOSE_UPDATE_SERVICE.replaceAll('.', '\\.')}$`, 'm'));
    assert.match(pathUnit, /^WantedBy=paths\.target$/m);

    const service = await readFile(composeUpdateServicePath(t.home, t.base.xdgConfig), 'utf8');
    assert.match(service, new RegExp(`^Environment="TEAMCLAUDE_UPDATE_REQUEST=${t.files.request.replaceAll('.', '\\.')}"$`, 'm'));
    assert.match(service, new RegExp(`^Environment="TEAMCLAUDE_UPDATE_STATUS=${t.files.status.replaceAll('.', '\\.')}"$`, 'm'));
    assert.match(service, new RegExp(`^Environment="TEAMCLAUDE_UPDATE_LOG=${t.files.log.replaceAll('.', '\\.')}"$`, 'm'));

    // The file the proxy looks for, in the shape the proxy reads.
    const updater = join(t.data, 'teamclaude.updater.json');
    assert.deepEqual(JSON.parse(await readFile(updater, 'utf8')), { kind: 'systemd', every: '12h', installedAt: '2030-01-02T03:04:05.000Z' });
    assert.equal((await stat(updater)).mode & 0o777, 0o600);
    // Written by rename, so nothing half-written and nothing left behind.
    assert.deepEqual((await readdir(t.data)).sort(), ['teamclaude.updater.json']);

    assert.ok(t.logs.some((line) => /Dashboard Update button: on/.test(line)), t.logs.join('\n'));
  } finally {
    await t.cleanup();
  }
});

test('print shows the path unit and the variables, and writes nothing', async () => {
  const t = await setup();
  try {
    const res = renderComposeUpdate(t.base);
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.match(res.text, new RegExp(`# .*${COMPOSE_UPDATE_PATH.replaceAll('.', '\\.')}`));
    assert.match(res.text, /^PathExists=/m);
    assert.match(res.text, /TEAMCLAUDE_UPDATE_REQUEST=/);
    assert.deepEqual(await readdir(t.data), []);
    assert.ok(!t.calls.some((c) => c.startsWith('systemctl')), t.calls.join('\n'));
  } finally {
    await t.cleanup();
  }
});

test('the rendered units pass systemd-analyze, the path unit included', async (tc) => {
  if (spawnSync('systemd-analyze', ['--version'], { encoding: 'utf8' }).error) {
    tc.skip('systemd-analyze is not installed');
    return;
  }
  const t = await setup();
  try {
    // A data directory with a space and a percent sign in it: both have to be escaped.
    const data = join(t.home, 'my data%1');
    await mkdir(data);
    await chmod(join(t.checkout, 'scripts', 'redeploy.sh'), 0o755);
    t.docker.stdout = JSON.stringify(composeJson(data));
    assert.equal((await installComposeUpdate(t.base)).ok, true);
    const dir = dirname(composeUpdateServicePath(t.home, t.base.xdgConfig));
    const pathText = await readFile(composeUpdatePathUnitPath(t.home, t.base.xdgConfig), 'utf8');
    assert.match(pathText, /^PathExists=.*\/my data%%1\/teamclaude\.update-request\.json$/m);
    const verified = spawnSync('systemd-analyze', ['--user', 'verify',
      join(dir, COMPOSE_UPDATE_SERVICE), join(dir, COMPOSE_UPDATE_TIMER), join(dir, COMPOSE_UPDATE_PATH)], { encoding: 'utf8' });
    assert.equal(verified.status, 0, `${verified.stdout}\n${verified.stderr}`);
  } finally {
    await t.cleanup();
  }
});

test('--every off installs the path unit and no timer', async () => {
  const t = await setup();
  try {
    const res = await installComposeUpdate({ ...t.base, every: 'off' });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.every, 'off');
    assert.equal(res.file, composeUpdatePathUnitPath(t.home, t.base.xdgConfig));
    assert.equal(await readFile(composeUpdateTimerPath(t.home, t.base.xdgConfig), 'utf8').catch((e) => e.code), 'ENOENT');
    // A timer that was never there is not touched.
    assert.deepEqual(t.calls, [dockerCall, 'systemctl --user daemon-reload', `systemctl --user enable --now ${COMPOSE_UPDATE_PATH}`]);
    assert.equal(JSON.parse(await readFile(t.files.updater, 'utf8')).every, null);
    assert.ok(t.logs.some((line) => /--every off/.test(line)), t.logs.join('\n'));
    // The wording is not case-sensitive.
    assert.equal((await installComposeUpdate({ ...t.base, every: ' OFF ' })).ok, true);
  } finally {
    await t.cleanup();
  }
});

test('--every off after a timed install disables the timer and removes its file', async () => {
  const t = await setup();
  try {
    assert.equal((await installComposeUpdate(t.base)).ok, true);
    const timer = composeUpdateTimerPath(t.home, t.base.xdgConfig);
    assert.match(await readFile(timer, 'utf8'), /OnCalendar=daily/);
    t.calls.length = 0;
    assert.equal((await installComposeUpdate({ ...t.base, every: 'off' })).ok, true);
    assert.deepEqual(t.calls, [
      dockerCall,
      `systemctl --user disable --now ${COMPOSE_UPDATE_TIMER}`,
      `systemctl --user clean ${COMPOSE_UPDATE_TIMER} --what=state`,
      'systemctl --user daemon-reload',
      `systemctl --user enable --now ${COMPOSE_UPDATE_PATH}`,
    ]);
    assert.equal(await readFile(timer, 'utf8').catch((e) => e.code), 'ENOENT');
    const status = await composeUpdateStatus({ ...t.base, run: () => ({ code: 0, stdout: 'active\n', stderr: '' }) });
    assert.equal(status.installed, true);
    assert.equal(status.every, null);
    assert.equal(status.file, composeUpdatePathUnitPath(t.home, t.base.xdgConfig));
  } finally {
    await t.cleanup();
  }
});

test('--every off with a timer that cannot be disabled stops and leaves the timer in place', async () => {
  const t = await setup();
  try {
    assert.equal((await installComposeUpdate(t.base)).ok, true);
    const res = await installComposeUpdate({
      ...t.base,
      every: 'off',
      run: (cmd, args, options) => {
        if (args.includes('disable')) return { code: 1, stdout: '', stderr: 'Failed to connect to bus' };
        return t.base.run(cmd, args, options);
      },
    });
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.match(res.error, /Failed to connect to bus/);
    assert.match(await readFile(composeUpdateTimerPath(t.home, t.base.xdgConfig), 'utf8'), /OnCalendar=daily/);
    // The proxy is not told to offer a button that nothing will answer.
    assert.equal(await readFile(t.files.updater, 'utf8').catch((e) => e.code), 'ENOENT');
  } finally {
    await t.cleanup();
  }
});

/** What the location step can run into, and the words install gives for each. */
const noLocation = /** @type {[string, (t: Awaited<ReturnType<typeof setup>>) => void, RegExp][]} */ ([
  ['compose config fails', (t) => { t.docker.code = 1; t.docker.stdout = ''; t.docker.stderr = 'no configuration file provided: not found\nsecond line'; }, /docker compose config failed \(no configuration file provided: not found\)/],
  ['compose config prints something else', (t) => { t.docker.stdout = 'name: teamclaude'; }, /did not print JSON/],
  ['the data directory is a named volume', (t) => { t.docker.stdout = JSON.stringify(composeJson('', { volumes: [{ type: 'volume', source: 'tc-data', target: '/data' }] })); }, /named volume \(tc-data\)/],
  ['nothing is mounted', (t) => { t.docker.stdout = JSON.stringify(composeJson('', { volumes: [] })); }, /nothing is mounted at \/data/],
  ['the bind source does not exist yet', (t) => { t.docker.stdout = JSON.stringify(composeJson(join(t.home, 'not-created'))); }, /not-created does not exist yet/],
]);

for (const [name, arrange, reason] of noLocation) {
  test(`when ${name}, the timer is installed and install says the button will not work`, async () => {
    const t = await setup();
    try {
      arrange(t);
      const res = await installComposeUpdate(t.base);
      assert.equal(res.ok, true);
      if (!res.ok) return;
      assert.equal(res.dashboard, null);
      assert.match(res.dashboardNote || '', reason);
      assert.ok(t.logs.some((line) => /Update button will not work/.test(line) && reason.test(line)), t.logs.join('\n'));
      // Exactly as before the button existed.
      assert.deepEqual(t.calls, [dockerCall, 'systemctl --user daemon-reload', `systemctl --user enable --now ${COMPOSE_UPDATE_TIMER}`]);
      const service = await readFile(composeUpdateServicePath(t.home, t.base.xdgConfig), 'utf8');
      assert.doesNotMatch(service, /TEAMCLAUDE_UPDATE_|compose-updater/);
      assert.equal(await readFile(composeUpdatePathUnitPath(t.home, t.base.xdgConfig), 'utf8').catch((e) => e.code), 'ENOENT');
      assert.deepEqual(await readdir(t.data), []);
      assert.match(await readFile(composeUpdateTimerPath(t.home, t.base.xdgConfig), 'utf8'), /OnCalendar=daily/);
    } finally {
      await t.cleanup();
    }
  });

  test(`when ${name}, --every off is an error and nothing is written`, async () => {
    const t = await setup();
    try {
      arrange(t);
      const res = await installComposeUpdate({ ...t.base, every: 'off' });
      assert.equal(res.ok, false);
      if (res.ok) return;
      assert.match(res.error, /--every off/);
      assert.match(res.error, reason);
      assert.deepEqual(t.calls, [dockerCall]);
      assert.equal(await readFile(composeUpdateServicePath(t.home, t.base.xdgConfig), 'utf8').catch((e) => e.code), 'ENOENT');
      assert.deepEqual(await readdir(t.data), []);
    } finally {
      await t.cleanup();
    }
  });
}

test('print says when the button will not work', async () => {
  const t = await setup();
  try {
    t.docker.stdout = JSON.stringify(composeJson('', { volumes: [{ type: 'volume', source: 'tc-data', target: '/data' }] }));
    const res = renderComposeUpdate(t.base);
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.match(res.text, /^# The dashboard's Update button will not work: .*named volume/m);
    assert.doesNotMatch(res.text, /PathExists/);
  } finally {
    await t.cleanup();
  }
});

test('an updater file that cannot be written means no button, and an error with --every off', async () => {
  const t = await setup();
  try {
    // A directory where the file goes: the rename onto it fails.
    await mkdir(join(t.data, 'teamclaude.updater.json'));
    const timed = await installComposeUpdate(t.base);
    assert.equal(timed.ok, true);
    if (!timed.ok) return;
    assert.equal(timed.dashboard, null);
    assert.match(timed.dashboardNote || '', /could not write .*teamclaude\.updater\.json/);
    assert.equal(await readFile(composeUpdatePathUnitPath(t.home, t.base.xdgConfig), 'utf8').catch((e) => e.code), 'ENOENT');
    assert.doesNotMatch(await readFile(composeUpdateServicePath(t.home, t.base.xdgConfig), 'utf8'), /TEAMCLAUDE_UPDATE_/);
    assert.ok(!t.calls.includes(`systemctl --user enable --now ${COMPOSE_UPDATE_PATH}`));
    assert.deepEqual((await readdir(t.data)).sort(), ['teamclaude.updater.json']);

    const off = await installComposeUpdate({ ...t.base, every: 'off' });
    assert.equal(off.ok, false);
    if (off.ok) return;
    assert.match(off.error, /--every off/);
    assert.match(off.error, /could not write/);
  } finally {
    await t.cleanup();
  }
});

test('a path unit that cannot be enabled takes the updater file back, so the proxy offers no dead button', async () => {
  const t = await setup();
  try {
    const res = await installComposeUpdate({
      ...t.base,
      run: (cmd, args, options) => {
        if (args.includes('enable') && args.includes(COMPOSE_UPDATE_PATH)) return { code: 1, stdout: '', stderr: 'enable failed' };
        return t.base.run(cmd, args, options);
      },
    });
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.match(res.error, /enable failed/);
    assert.equal(await readFile(t.files.updater, 'utf8').catch((e) => e.code), 'ENOENT');
  } finally {
    await t.cleanup();
  }
});

test('installing again where the button cannot work takes the old button down', async () => {
  const t = await setup();
  try {
    assert.equal((await installComposeUpdate(t.base)).ok, true);
    const pathUnit = composeUpdatePathUnitPath(t.home, t.base.xdgConfig);
    assert.ok(existsSync(pathUnit) && existsSync(t.files.updater));
    // The data directory is no longer a bind mount Compose reports.
    t.docker.code = 1;
    t.calls.length = 0;
    const again = await installComposeUpdate(t.base);
    assert.equal(again.ok, true);
    if (!again.ok) return;
    assert.equal(again.dashboard, null);
    // Left in place, the path unit would start a service that no longer
    // deletes the request, again and again, and the proxy would still offer the button.
    assert.ok(t.calls.includes(`systemctl --user disable --now ${COMPOSE_UPDATE_PATH}`), t.calls.join('\n'));
    assert.equal(existsSync(pathUnit), false);
    assert.equal(existsSync(t.files.updater), false);
    assert.doesNotMatch(await readFile(composeUpdateServicePath(t.home, t.base.xdgConfig), 'utf8'), /TEAMCLAUDE_UPDATE_REQUEST/);
  } finally {
    await t.cleanup();
  }
});

test('installing again after the data directory moved removes the updater file at the old place', async () => {
  const t = await setup();
  try {
    assert.equal((await installComposeUpdate(t.base)).ok, true);
    const moved = join(t.home, 'data2');
    await mkdir(moved);
    t.docker.stdout = JSON.stringify(composeJson(moved));
    const again = await installComposeUpdate(t.base);
    assert.equal(again.ok, true);
    assert.equal(existsSync(t.files.updater), false, 'no proxy finds a button at the old place');
    assert.ok(existsSync(updateFiles(join(moved, 'teamclaude.json')).updater));
  } finally {
    await t.cleanup();
  }
});

test('installing again in the same place keeps the updater file', async () => {
  const t = await setup();
  try {
    assert.equal((await installComposeUpdate(t.base)).ok, true);
    assert.equal((await installComposeUpdate(t.base)).ok, true);
    assert.ok(existsSync(t.files.updater));
  } finally {
    await t.cleanup();
  }
});

test('installing again with the data directory spelled another way keeps the button', async () => {
  const t = await setup();
  try {
    assert.equal((await installComposeUpdate(t.base)).ok, true);
    // The same directory through a link: the earlier units name one spelling, this install another.
    const alias = join(t.home, 'data-link');
    await symlink(t.data, alias);
    t.docker.stdout = JSON.stringify(composeJson(alias));
    assert.equal((await installComposeUpdate(t.base)).ok, true);
    assert.ok(existsSync(t.files.updater), 'the file this install wrote is still there');
  } finally {
    await t.cleanup();
  }
});

test('uninstall removes the path unit and the updater file as well', async () => {
  const t = await setup();
  try {
    assert.equal((await installComposeUpdate(t.base)).ok, true);
    const dir = dirname(composeUpdateServicePath(t.home, t.base.xdgConfig));
    assert.deepEqual((await readdir(dir)).sort(), [COMPOSE_UPDATE_PATH, COMPOSE_UPDATE_SERVICE, COMPOSE_UPDATE_TIMER]);
    assert.equal(JSON.parse(await readFile(t.files.updater, 'utf8')).kind, 'systemd');
    // Compose is not consulted again: the units remember where the file is.
    t.docker.code = 1;
    t.calls.length = 0;
    const gone = await uninstallComposeUpdate(t.base);
    assert.equal(gone.ok, true);
    assert.deepEqual(await readdir(dir), []);
    assert.equal(await readFile(t.files.updater, 'utf8').catch((e) => e.code), 'ENOENT');
    assert.ok(!t.calls.includes(dockerCall));
    assert.ok(t.calls.includes(`systemctl --user disable --now ${COMPOSE_UPDATE_PATH}`), t.calls.join('\n'));
  } finally {
    await t.cleanup();
  }
});

test('uninstall of an off install, and of one made before the button existed, both work', async () => {
  const t = await setup();
  try {
    assert.equal((await installComposeUpdate({ ...t.base, every: 'off' })).ok, true);
    assert.equal((await uninstallComposeUpdate(t.base)).ok, true);
    assert.equal(await readFile(t.files.updater, 'utf8').catch((e) => e.code), 'ENOENT');

    // An old install: a service and a timer with no markers, and some unrelated file in the data directory.
    t.docker.code = 1;
    assert.equal((await installComposeUpdate(t.base)).ok, true);
    await writeFile(join(t.data, 'teamclaude.json'), '{}');
    const gone = await uninstallComposeUpdate(t.base);
    assert.equal(gone.ok, true);
    assert.deepEqual(await readdir(t.data), ['teamclaude.json']);
  } finally {
    await t.cleanup();
  }
});

test('uninstall says so when the updater file cannot be removed, since the button would stay', async () => {
  const t = await setup();
  try {
    assert.equal((await installComposeUpdate(t.base)).ok, true);
    // Replace the file with a non-empty directory: rm without recursion refuses it.
    await rm(t.files.updater);
    await mkdir(join(t.files.updater, 'inside'), { recursive: true });
    const gone = await uninstallComposeUpdate(t.base);
    assert.equal(gone.ok, false);
    if (gone.ok) return;
    assert.match(gone.error, /teamclaude\.updater\.json is not/);
    assert.match(gone.error, /Update button that does nothing/);
  } finally {
    await t.cleanup();
  }
});

test('status reports the path unit and where the request file is', async () => {
  const t = await setup();
  try {
    assert.equal((await installComposeUpdate(t.base)).ok, true);
    const status = await composeUpdateStatus({
      ...t.base,
      run: (cmd, args) => {
        if (args.includes('is-active')) return { code: 0, stdout: args.includes(COMPOSE_UPDATE_PATH) ? 'active\n' : 'inactive\n', stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    assert.deepEqual(status.dashboard, {
      installed: true,
      active: true,
      file: composeUpdatePathUnitPath(t.home, t.base.xdgConfig),
      request: t.files.request,
      updater: t.files.updater,
      updaterPresent: true,
    });
    // The timer is stopped but the button still works: the updater is active.
    assert.equal(status.active, true);

    await rm(t.files.updater);
    const lost = await composeUpdateStatus(t.base);
    assert.equal(lost.dashboard?.updaterPresent, false);
    assert.equal(lost.dashboard?.request, t.files.request);

    await uninstallComposeUpdate(t.base);
    const bare = await composeUpdateStatus({ ...t.base, run: () => ({ code: 3, stdout: 'inactive\n', stderr: '' }) });
    assert.equal(bare.installed, false);
    assert.equal(bare.dashboard?.installed, false);
    assert.equal(bare.dashboard?.request, null);
  } finally {
    await t.cleanup();
  }
});

test('on macOS the timer is installed as before and the button is said to need Linux', async () => {
  const t = await setup();
  try {
    const res = await installComposeUpdate({ ...t.base, kind: 'launchd', platform: 'darwin' });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.dashboard, null);
    assert.match(res.dashboardNote || '', /needs Linux/);
    assert.ok(t.logs.some((line) => /Update button needs Linux for now/.test(line)), t.logs.join('\n'));
    // Compose is not asked, nothing is written for the proxy, and no unit but the plist exists.
    assert.ok(!t.calls.includes(dockerCall));
    assert.deepEqual(await readdir(t.data), []);
    assert.doesNotMatch(await readFile(composeUpdateAgentPath(t.home), 'utf8'), /TEAMCLAUDE_UPDATE_/);

    const off = await installComposeUpdate({ ...t.base, kind: 'launchd', platform: 'darwin', every: 'off' });
    assert.equal(off.ok, false);
    if (off.ok) return;
    assert.match(off.error, /needs Linux/);

    const status = await composeUpdateStatus({ ...t.base, kind: 'launchd', platform: 'darwin', run: () => ({ code: 0, stdout: 'loaded', stderr: '' }) });
    assert.equal(status.dashboard, null);
  } finally {
    await t.cleanup();
  }
});

test('TEAMCLAUDE_REDEPLOY_GRACE is copied into the unit when it is set', async () => {
  const t = await setup();
  try {
    const set = renderComposeUpdate({ ...t.base, env: { TEAMCLAUDE_REDEPLOY_GRACE: '120' } });
    assert.equal(set.ok, true);
    if (!set.ok) return;
    assert.match(set.text, /^Environment="TEAMCLAUDE_REDEPLOY_GRACE=120"$/m);
    const unset = renderComposeUpdate(t.base);
    assert.equal(unset.ok && /REDEPLOY_GRACE/.test(unset.text), false);
  } finally {
    await t.cleanup();
  }
});
