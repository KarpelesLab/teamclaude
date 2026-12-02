// The dashboard's Update button, on the proxy's side of the container wall.
//
// The proxy in the image cannot update itself: it has no git checkout, no
// Docker socket and no npm, and it must not grow any of them. So it only
// asks. A click writes a request file next to the config, in the directory
// the host bind-mounts at /data. The host's updater (`teamclaude update
// compose install`, src/compose-update.js) watches for that file and runs
// scripts/redeploy.sh, which reports back through a status file and a log in
// the same directory. The request carries no parameters: whoever can click
// can ask for the checked-out branch to be pulled and deployed, never choose
// what runs.
//
// Each file has exactly one writer:
//   request  the proxy (POST /teamclaude/update); the host deletes it when a run starts
//   updater  `update compose install` on the host; `uninstall` removes it
//   status   scripts/redeploy.sh, rewritten at every step
//   log      scripts/redeploy.sh, the output of the latest run

/**
 * @typedef {Object} UpdateFiles
 * @property {string} request  the proxy writes it to ask for an update
 * @property {string} updater  the host writes it when its updater is installed
 * @property {string} status   redeploy.sh writes the run's state here
 * @property {string} log      redeploy.sh writes the run's output here
 */

/**
 * The update files that sit beside a config file, named the way the state
 * file is (config.js): `/data/teamclaude.json` gives `/data/teamclaude.update.json`
 * and so on. The proxy and the host installer both call this, each with the
 * config path as it sees it, so the two agree on the names.
 *
 * @param {string} configPath
 * @returns {UpdateFiles}
 */
export function updateFiles(configPath) {
  const base = configPath.endsWith('.json') ? configPath.slice(0, -'.json'.length) : configPath;
  return {
    request: `${base}.update-request.json`,
    updater: `${base}.updater.json`,
    status: `${base}.update.json`,
    log: `${base}.update.log`,
  };
}
