// Run the proxy as a user service — `teamclaude service install`.
//
// npm has no equivalent of `brew services`, and a postinstall hook is the wrong
// place for this (it is skipped under --ignore-scripts, surprises CI, and
// installs system state nobody asked for). So the CLI does it explicitly, the
// same way `teamclaude alias --install` handles the shell alias.
//
// macOS gets a LaunchAgent, Linux a systemd --user unit. Both are per-user: no
// root, no system-wide daemon, and the proxy runs as the user whose accounts and
// config it serves.

import { writeFile, mkdir, rm, readFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { pnpmServiceDirs } from './pnpm.js';

export const LABEL = 'com.karpeleslab.teamclaude';
export const UNIT_NAME = 'teamclaude.service';

/** Which service manager to target, or null where we have nothing to offer. */
export function serviceKind(platform = process.platform) {
  if (platform === 'darwin') return 'launchd';
  if (platform === 'linux') return 'systemd';
  return null;
}

export function launchAgentPath(home = homedir()) {
  return join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`);
}

export function systemdUnitPath(home = homedir(), xdgConfig = process.env.XDG_CONFIG_HOME) {
  return join(xdgConfig || join(home, '.config'), 'systemd', 'user', UNIT_NAME);
}

export function logPath(home = homedir(), platform = process.platform) {
  return platform === 'darwin'
    ? join(home, 'Library', 'Logs', 'teamclaude.log')
    : join(home, '.local', 'state', 'teamclaude.log');
}

/**
 * The interpreter and script to bake into the unit.
 *
 * `process.execPath` is NOT usable as-is: on a Homebrew install it points into
 * the versioned Cellar directory (…/Cellar/node/26.5.0_1/bin/node), which the
 * next `brew upgrade node` deletes — the service would then fail to start with
 * no obvious connection to the upgrade. Prefer a `node` on PATH that resolves to
 * the same binary, since that is the stable symlink maintained across upgrades.
 *
 * The script is `argv[1]` unresolved for the same reason: the bin symlink
 * survives a package reinstall, the versioned path inside node_modules may not.
 */
export function resolveExec({
  execPath = process.execPath,
  argv1 = process.argv[1],
  pathEnv = process.env.PATH || '',
  realpath = realpathSync,
  exists = existsSync,
} = {}) {
  const same = (candidate) => {
    try { return realpath(candidate) === realpath(execPath); } catch { return false; }
  };
  let node = execPath;
  for (const dir of pathEnv.split(':')) {
    if (!dir) continue;
    const candidate = join(dir, 'node');
    if (exists(candidate) && same(candidate)) { node = candidate; break; }
  }
  return { node, entry: argv1 };
}

/**
 * PATH for the service. launchd starts with an empty environment, so without
 * this the background self-update cannot find npm, and any child process the
 * proxy spawns inherits nothing. Built from the directories that actually
 * matter rather than copying the interactive shell's PATH, which is full of
 * per-session entries that mean nothing to a daemon.
 *
 * `~/.local/bin` is the native Claude Code install location. Keep-warm spawns
 * `claude` by name, and a login shell only has that directory because the
 * shell rc adds it. Include it when it exists so a freshly installed service
 * can find the binary. An agent installed before this still works: the warmer
 * checks the same directory itself at spawn time.
 *
 * A copy pnpm installed needs two more to update itself: pnpm's global bin
 * directory, without which pnpm refuses every global command, and the
 * directory of the `pnpm` on the installing shell's PATH (`pathEnv`), which is
 * not next to `node` the way npm is. A service installed before this finds a
 * pnpm in its own home at update time, or falls back to the notice.
 */
export function servicePath({ node, entry, home = homedir(), exists = existsSync, pathEnv = process.env.PATH || '' }) {
  const dirs = [dirname(node), dirname(entry), ...pnpmServiceDirs({ entry, pathEnv, exists }), '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  const localBin = home ? join(home, '.local', 'bin') : '';
  if (localBin && exists(localBin)) dirs.push(localBin);
  return [...new Set(dirs.filter(Boolean))].join(':');
}

const xmlEscape = (s) => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// ProcessType picks the launchd scheduling class for the proxy:
//
//   - Not `Background`: it carries a QoS clamp (utility/background tier) that
//     starved the proxy under host contention — identical work measured 5.14 s
//     under Background versus 90 ms outside it on an affected host — showing up
//     as `teamclaude status` timeouts and multi-second event-loop lag while the
//     process was otherwise healthy.
//   - Not `Standard`: it is the same as leaving the key out, which
//     launchd.plist(5) describes as light resource limits, "throttling its CPU
//     usage and I/O bandwidth". Measured on macOS 27: scheduling priority 20,
//     against 31 for a process started from a terminal. The sessions this proxy
//     serves run at 31, so on a busy host they are scheduled ahead of it, and
//     every one of them waits on it.
//   - `Interactive` is the class without those limits: priority 31, level with
//     the sessions and not above them.
//
// A source change alone does not affect an already-installed LaunchAgent: the
// plist is only regenerated by `teamclaude service install`.
export function renderLaunchAgent({ node, entry, log, path, configPath = null }) {
  const args = [node, entry, 'server', '--headless'];
  const env = [`    <key>PATH</key>\n    <string>${xmlEscape(path)}</string>`];
  if (configPath) env.push(`    <key>TEAMCLAUDE_CONFIG</key>\n    <string>${xmlEscape(configPath)}</string>`);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map(a => `    <string>${xmlEscape(a)}</string>`).join('\n')}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>${xmlEscape(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(log)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${env.join('\n')}
  </dict>
</dict>
</plist>
`;
}

/**
 * One word of a systemd unit value, double-quoted the way systemd.syntax(7)
 * reads it: `\` and `"` escaped inside the quotes. Unquoted, a path with a
 * space split into two words (ExecStart would run the wrong program), and a
 * newline anywhere started a new line of the unit — so a TEAMCLAUDE_CONFIG
 * carrying "\n" injected directives of its own into [Service]. Control
 * characters are refused outright: systemd has no escape that makes them safe
 * in a path, and no real path holds one.
 */
export function systemdQuote(value) {
  const s = String(value);
  if (/[\x00-\x1f\x7f]/.test(s)) {
    throw new Error(`Cannot write a systemd unit with a control character in ${JSON.stringify(s)}`);
  }
  return `"${s.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
}

export function renderSystemdUnit({ node, entry, path, configPath = null }) {
  // Environment= takes whole VAR=VALUE assignments as its words, so the quotes
  // wrap the assignment, not just the value.
  const environment = [`Environment=${systemdQuote(`PATH=${path}`)}`];
  if (configPath) environment.push(`Environment=${systemdQuote(`TEAMCLAUDE_CONFIG=${configPath}`)}`);
  return `[Unit]
Description=TeamClaude multi-account Claude proxy
Documentation=https://github.com/KarpelesLab/teamclaude
After=network-online.target

[Service]
ExecStart=${systemdQuote(node)} ${systemdQuote(entry)} server --headless
Restart=always
RestartSec=5
${environment.join('\n')}

[Install]
WantedBy=default.target
`;
}

/** Run a command, returning { code, stdout, stderr }. Injected in tests. */
function runCommand(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  return { code: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || '' };
}

/** `gui/<uid>` — the launchd domain a per-user agent lives in. */
const guiDomain = (uid = process.getuid?.() ?? 0) => `gui/${uid}`;

// launchd lets go of a booted-out agent on its own schedule: `bootout` can
// return while the old process is still exiting, and a `bootstrap` sent before
// launchd is done with the label fails with "Bootstrap failed: 5: Input/output
// error". By then the old agent is gone and the new one never loaded, so the
// reinstall stopped the proxy instead of restarting it. The install therefore
// waits until `launchctl print` no longer finds the label, and retries a
// bootstrap that still answers EIO.
//
// The wait ends as soon as the label is gone, so its cap only matters when it
// is not. The default shutdown saves its quota state and exits within a 2 s
// grace. A proxy draining under proxy.drainTimeoutSeconds can take longer,
// until launchd sends SIGKILL after its ExitTimeOut: 20 s by default in the
// launchd.plist(5) of Apple's open-source launchd, "system-defined" in the
// current man page. 30 s outlasts that.
export const LAUNCHD_UNLOAD_WAIT_MS = 30_000;
const LAUNCHD_UNLOAD_POLL_MS = 250;
// launchctl exits with the errno it reports, so EIO is exit status 5.
const BOOTSTRAP_EIO = 5;
const BOOTSTRAP_RETRY_PAUSES_MS = [1000, 2000];

export async function installService({
  kind = serviceKind(), home = homedir(), platform = process.platform,
  exec = resolveExec(), run = runCommand, configPath = null, log = console.log,
  xdgConfig = process.env.XDG_CONFIG_HOME,
  sleep = (/** @type {number} */ ms) => new Promise((resolve) => { setTimeout(resolve, ms); }), now = Date.now,
} = {}) {
  if (!kind) return { ok: false, error: `No service integration for ${platform}` };
  const logFile = logPath(home, platform);
  const path = servicePath({ ...exec, home });

  if (kind === 'launchd') {
    const plist = launchAgentPath(home);
    await mkdir(dirname(plist), { recursive: true });
    await mkdir(dirname(logFile), { recursive: true });
    await writeFile(plist, renderLaunchAgent({ ...exec, log: logFile, path, configPath }), { mode: 0o644 });
    // Replace any previous registration first: bootstrap fails outright when the
    // label is already loaded, and an install that reports success while the old
    // definition keeps running is worse than a loud failure.
    const target = `${guiDomain()}/${LABEL}`;
    run('launchctl', ['bootout', target]);
    // Then wait for launchd to let go of it (see LAUNCHD_UNLOAD_WAIT_MS). A
    // nonzero `print` is what serviceStatus reports as "not loaded"; on a fresh
    // install it is the first answer, so nothing waits.
    const deadline = now() + LAUNCHD_UNLOAD_WAIT_MS;
    while (run('launchctl', ['print', target]).code === 0 && now() < deadline) {
      await sleep(LAUNCHD_UNLOAD_POLL_MS);
    }
    let boot = run('launchctl', ['bootstrap', guiDomain(), plist]);
    for (const pause of BOOTSTRAP_RETRY_PAUSES_MS) {
      if (boot.code !== BOOTSTRAP_EIO) break;
      await sleep(pause);
      boot = run('launchctl', ['bootstrap', guiDomain(), plist]);
    }
    if (boot.code === BOOTSTRAP_EIO) {
      // The first line is the error; launchctl's hint under it is about getting
      // richer errors as root, not a way out. Say what is.
      const said = boot.stderr.trim().split('\n')[0] || 'launchctl bootstrap exited 5 (EIO)';
      return {
        ok: false, file: plist,
        error: `${said} (tried ${BOOTSTRAP_RETRY_PAUSES_MS.length + 1} times). launchd may still be removing the previous service; `
          + 'once `teamclaude service status` reads "not loaded", run `teamclaude service install` again',
      };
    }
    if (boot.code !== 0) return { ok: false, error: boot.stderr.trim() || `launchctl bootstrap exited ${boot.code}`, file: plist };
    log(`[TeamClaude] Service installed: ${plist}`);
    log(`[TeamClaude] Logs: ${logFile}`);
    return { ok: true, file: plist, logFile };
  }

  const unit = systemdUnitPath(home, xdgConfig);
  await mkdir(dirname(unit), { recursive: true });
  await writeFile(unit, renderSystemdUnit({ ...exec, path, configPath }), { mode: 0o644 });
  run('systemctl', ['--user', 'daemon-reload']);
  const enable = run('systemctl', ['--user', 'enable', UNIT_NAME]);
  if (enable.code !== 0) return { ok: false, error: enable.stderr.trim() || `systemctl exited ${enable.code}`, file: unit };
  // Restart, not `enable --now`: that only starts the unit, and starting a
  // unit that is already running does nothing, so a reinstall left the old
  // process on the old ExecStart and Environment while reporting success, the
  // case the bootout above exists to avoid. `restart` starts a stopped unit too.
  const restart = run('systemctl', ['--user', 'restart', UNIT_NAME]);
  if (restart.code !== 0) return { ok: false, error: restart.stderr.trim() || `systemctl restart exited ${restart.code}`, file: unit };
  log(`[TeamClaude] Service installed: ${unit}`);
  log('[TeamClaude] Logs: journalctl --user --unit teamclaude.service --follow');
  // Without lingering the unit dies with the last login session, which is not
  // what "install a service" is expected to mean.
  log('[TeamClaude] To keep it running with no session open: loginctl enable-linger $USER');
  return { ok: true, file: unit, logFile: null };
}

export async function uninstallService({
  kind = serviceKind(), home = homedir(), run = runCommand, log = console.log,
  xdgConfig = process.env.XDG_CONFIG_HOME,
} = {}) {
  if (!kind) return { ok: false, error: 'No service integration for this platform' };
  if (kind === 'launchd') {
    const plist = launchAgentPath(home);
    run('launchctl', ['bootout', `${guiDomain()}/${LABEL}`]);
    await rm(plist, { force: true });
    log(`[TeamClaude] Service removed: ${plist}`);
    return { ok: true, file: plist };
  }
  const unit = systemdUnitPath(home, xdgConfig);
  run('systemctl', ['--user', 'disable', '--now', UNIT_NAME]);
  await rm(unit, { force: true });
  run('systemctl', ['--user', 'daemon-reload']);
  log(`[TeamClaude] Service removed: ${unit}`);
  return { ok: true, file: unit };
}

export async function serviceStatus({
  kind = serviceKind(), home = homedir(), run = runCommand,
  xdgConfig = process.env.XDG_CONFIG_HOME,
} = {}) {
  if (!kind) return { installed: false, running: false, detail: 'unsupported platform' };
  if (kind === 'launchd') {
    const plist = launchAgentPath(home);
    const installed = existsSync(plist);
    const r = run('launchctl', ['print', `${guiDomain()}/${LABEL}`]);
    const pid = /\bpid = (\d+)/.exec(r.stdout)?.[1] || null;
    return { installed, running: r.code === 0 && !!pid, pid, file: plist, detail: r.code === 0 ? 'loaded' : 'not loaded' };
  }
  const unit = systemdUnitPath(home, xdgConfig);
  const r = run('systemctl', ['--user', 'is-active', UNIT_NAME]);
  return { installed: existsSync(unit), running: r.stdout.trim() === 'active', file: unit, detail: r.stdout.trim() || r.stderr.trim() };
}

/** The unit file contents, for `service print` — inspect before installing. */
export function renderService({ kind = serviceKind(), home = homedir(), platform = process.platform, exec = resolveExec(), configPath = null } = {}) {
  if (!kind) return null;
  const path = servicePath({ ...exec, home });
  return kind === 'launchd'
    ? renderLaunchAgent({ ...exec, log: logPath(home, platform), path, configPath })
    : renderSystemdUnit({ ...exec, path, configPath });
}

/** Read back what is installed, for diffing against what we would write now. */
export async function readInstalled({
  kind = serviceKind(), home = homedir(), xdgConfig = process.env.XDG_CONFIG_HOME,
} = {}) {
  if (!kind) return null;
  const file = kind === 'launchd' ? launchAgentPath(home) : systemdUnitPath(home, xdgConfig);
  return readFile(file, 'utf8').catch(() => null);
}
