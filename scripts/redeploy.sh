#!/usr/bin/env bash
# One command to update a TeamClaude that runs with docker compose from this
# checkout: pull, build, check the new version, swap it in. The new image is
# built while the old container keeps serving. When the container uses host
# networking and the image supports handoff (TEAMCLAUDE_HANDOFF=1), the new
# version is started beside the old one, the old one is stopped and finishes
# its open requests, and the port never stops accepting connections.
# Otherwise the container is restarted, which takes a few seconds. If the new
# version does not work, the previous image is put back, so a broken build
# never leaves you (or an agent that runs this) without a proxy.
#
#   scripts/redeploy.sh             pull, rebuild and switch over if anything changed
#   scripts/redeploy.sh --force     rebuild and switch over even if nothing changed
#   scripts/redeploy.sh --no-pull   rebuild what is checked out, without pulling
#
# Environment:
#   TEAMCLAUDE_SERVICE           compose service to redeploy (default: teamclaude)
#   TEAMCLAUDE_REDEPLOY_TIMEOUT  seconds to wait for the new version to answer (default: 90)
#   TEAMCLAUDE_REDEPLOY_GRACE    seconds a container gets to finish its open requests (default: 900)
#   COMPOSE_FILE                 read by docker compose itself, if your file is elsewhere
#
# Reporting to the dashboard. The unit that `teamclaude update compose install`
# writes sets these; a hand run without them reports nothing:
#   TEAMCLAUDE_UPDATE_REQUEST    the proxy writes this file to ask for a run; a run deletes it when it starts
#   TEAMCLAUDE_UPDATE_STATUS     JSON rewritten at each step: state, step, mode, from, to, message
#   TEAMCLAUDE_UPDATE_LOG        the output of the latest run

set -euo pipefail

# Everything runs inside main, which bash parses in full before running it,
# so a git pull that rewrites this file cannot change it under our feet.
main() {
service=${TEAMCLAUDE_SERVICE:-teamclaude}
timeout=${TEAMCLAUDE_REDEPLOY_TIMEOUT:-90}
grace=${TEAMCLAUDE_REDEPLOY_GRACE:-900}
request_file=${TEAMCLAUDE_UPDATE_REQUEST:-}
status_file=${TEAMCLAUDE_UPDATE_STATUS:-}
log_file=${TEAMCLAUDE_UPDATE_LOG:-}
pull=1
force=0
# What the status file says. run_state stays empty until this run owns the lock.
run_state='' mode='' from='' to='' started='' die_message=''
cid='' previous='' old_previous='' built=''

usage() { sed -n '2,/^$/s/^# \{0,1\}//p' "$0"; }

for arg in "$@"; do
  case $arg in
    --force) force=1 ;;
    --no-pull) pull=0 ;;
    -h | --help) usage; exit 0 ;;
    *) echo "redeploy: unknown option: $arg" >&2; usage >&2; exit 2 ;;
  esac
done

now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
say() { printf '==> %s\n' "$*"; }
# The message is both what the log says and what the dashboard shows, so it
# is one plain sentence. The EXIT trap below turns it into a `failed` status.
die() { die_message=$*; printf 'redeploy: %s\n' "$*" >&2; exit 1; }

# $1 as a JSON string. Control characters become \u00XX; bytes above 0x7f pass
# through, which JSON allows.
json_str() {
  local s=$1 out='' ch esc k
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  if [[ $s == *[[:cntrl:]]* ]]; then
    for ((k = 0; k < ${#s}; k++)); do
      ch=${s:k:1}
      case $ch in
        [[:cntrl:]]) printf -v esc '\\u%04x' "'$ch" ;;
        *) esc=$ch ;;
      esac
      out+=$esc
    done
    s=$out
  fi
  printf '"%s"' "$s"
}
json_or_null() { if [ -n "$1" ]; then json_str "$1"; else printf null; fi; }

# A name beside $1 that nothing can have planted: the data directory is shared
# with the container, so a predictable temp name could already be a symlink to
# a file of the host's. Written with set -C (O_EXCL), so even a guessed name
# fails the write instead of following a link.
fresh_name() { printf '%s.%s.%s%s.tmp' "$1" "$$" "$RANDOM" "$RANDOM"; }

# Rename $1 over the name $2 and never into a directory found there: plain mv
# moves the file into a directory, or into the directory a link points at.
# GNU mv takes -T for that, and BSD mv (macOS) -h for a link.
place() { mv -fT "$1" "$2" 2>/dev/null || mv -fh "$1" "$2" 2>/dev/null; }

# report STATE STEP MESSAGE rewrites the status file, when the environment
# names one. STEP is pull, build, start or switch, or - once the run is over.
# The write is a fresh file and a rename, so the proxy never reads half of it
# and a link planted at the status name is replaced, not followed. It never
# fails the run: a status that cannot be written is only a status.
# umask 077 is scoped to the write: git and docker must keep the user's umask,
# or the checkout (and the image built from it) would come out mode 0600.
report() {
  run_state=$1
  [ -n "$status_file" ] || return 0
  local step=null finished=null tmp
  tmp=$(fresh_name "$status_file")
  [ "$2" = - ] || step=$(json_str "$2")
  [ "$1" = running ] || finished=$(json_str "$(now)")
  (
    umask 077
    set -C
    printf '{"state":%s,"step":%s,"mode":%s,"from":%s,"to":%s,"startedAt":%s,"finishedAt":%s,"message":%s}\n' \
      "$(json_str "$1")" "$step" "$(json_or_null "$mode")" "$(json_or_null "$from")" "$(json_or_null "$to")" \
      "$(json_str "$started")" "$finished" "$(json_str "$3")" >"$tmp" && place "$tmp" "$status_file"
  ) 2>/dev/null || rm -f "$tmp" 2>/dev/null || true
}

# An end state that is not success: say it on stderr, record it, exit 1.
fail_with() {
  printf 'redeploy: %s\n' "$2" >&2
  report "$1" - "$2"
  exit 1
}

# The request goes before anything that can fail. Left in place, it would
# start this run again at once, and again, until the service manager's start
# limit switches the path unit off for good. The continuation of a run (the
# re-exec after a pull) has nothing left to delete.
clicked=
if [ -n "$request_file" ] && [ -z "${TEAMCLAUDE_REDEPLOY_RUN:-}" ] && [ -e "$request_file" ]; then
  clicked=1
  rm -f "$request_file" 2>/dev/null || true
fi

# Run from the checkout root, wherever the script is called from, so
# docker compose finds the docker-compose.yml that sits next to the source.
cd "$(dirname "$0")/.."

# Two overlapping runs would race on the image tags. A run refused here has
# not started one: it reports only a click it refused, and never over the
# status of a holder that reports its own. The re-exec below, and the logging
# child, inherit fd 9 with the lock still held (TEAMCLAUDE_REDEPLOY_RUN says
# so), so they only re-check it.
if command -v flock >/dev/null; then
  [ -n "${TEAMCLAUDE_REDEPLOY_RUN:-}" ] || exec 9>"$(git rev-parse --git-dir)/redeploy.lock"
  if ! flock -n 9; then
    # Runs the host starts share one service unit and never overlap, so the
    # holder is usually a run by hand, which reports nothing. A click it
    # refused then says so rather than leaving the last run's result on the
    # page. A holder that reports keeps its own status.
    if [ -n "$clicked" ] && [ -n "$status_file" ] && ! grep -q '"state":"running"' "$status_file" 2>/dev/null; then
      started=$(now)
      report failed - "Another update is already running on this host; click Update again when it has finished"
    fi
    die "another redeploy is already running"
  fi

fi

# One run is everything from the first status to the final one, across the
# re-exec: the continuation keeps the start time and appends to the log.
if [ -n "${TEAMCLAUDE_REDEPLOY_RUN:-}" ]; then
  started=$TEAMCLAUDE_REDEPLOY_RUN
  run_state=running
else
  started=$(now)
  export TEAMCLAUDE_REDEPLOY_RUN=$started
  if [ "$pull" = 1 ]; then
    report running pull "Pulling the latest commits"
  else
    report running build "Starting the update"
  fi
fi

# The work runs as a child whose output goes to the log and, through tee, to
# stdout for the journal. A child, not a process substitution, so the log is
# complete before this script exits: nothing is left to be killed by the
# service manager mid-write. If tee cannot open the log, cat keeps the output
# flowing; a bad log path must not stop an update.
# The log is a fresh file, opened once here and renamed over the log's name, and
# the output goes through that open descriptor: whatever is at the name before
# or after (a link the container planted) never decides where the output goes.
if [ -n "$log_file" ] && [ -z "${TEAMCLAUDE_REDEPLOY_LOGGED:-}" ]; then
  rc=0
  log_tmp=$(fresh_name "$log_file")
  # Created and opened in one step (set -C is O_EXCL), so there is no moment
  # between the two for the name to be swapped.
  old_umask=$(umask)
  umask 077
  set -C
  if exec 3>"$log_tmp"; then logged=1; else logged=; fi
  set +C
  umask "$old_umask"
  if [ -n "$logged" ] && place "$log_tmp" "$log_file"; then
    TEAMCLAUDE_REDEPLOY_LOGGED=1 scripts/redeploy.sh "$@" 3>&- 2>&1 | { tee -a /dev/fd/3 2>/dev/null || cat; } || rc=${PIPESTATUS[0]}
  else
    # A log that cannot be made must not stop an update.
    if [ -n "$logged" ]; then rm -f "$log_tmp" 2>/dev/null || true; fi
    TEAMCLAUDE_REDEPLOY_LOGGED=1 scripts/redeploy.sh "$@" 3>&- || rc=$?
  fi
  exit "$rc"
fi

# From here this process does the work. If anything ends it while the status
# still says running (a command failed under set -e, or a die), say failed.
on_exit() {
  local rc=$?
  trap - EXIT
  if [ "$run_state" = running ]; then
    report failed - "${die_message:-The update stopped unexpectedly; the update log has the details}"
    [ "$rc" != 0 ] || rc=1
  fi
  exit "$rc"
}
trap on_exit EXIT

# 0 when $1 is a full git commit id. The image label and the status file only
# carry those; anything else (an image built by hand says "unknown") is null.
valid_sha() { [[ $1 =~ ^[0-9a-f]{40}$ ]]; }

# The service's own container. `compose ps -aq` also lists the containers
# `compose run` made (the handoff copy is one), which carry the oneoff label.
# $1 is -q for running containers or -aq for any state.
service_cid() {
  local id
  for id in $(docker compose ps "$1" "$service"); do
    if [ "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.oneoff"}}' "$id")" = False ]; then
      echo "$id"
      return 0
    fi
  done
}

# Run a command in a container, cut off after what is left of wait_for's
# deadline (and never more than 10 s), so a probe that hangs cannot hold up a
# rollback. The command's exit status is the result.
bounded_exec() {
  local id=$1 limit=$((deadline - SECONDS)) probe watcher rc=0
  shift
  [ "$limit" -le 10 ] || limit=10
  [ "$limit" -ge 1 ] || limit=1
  # 9>&-: the background jobs must not inherit the redeploy lock, or the
  # watcher's leftover sleep would hold it after the script exits.
  docker exec "$id" "$@" >/dev/null 2>&1 9>&- &
  probe=$!
  { sleep "$limit"; kill "$probe"; } >/dev/null 2>&1 9>&- &
  watcher=$!
  wait "$probe" || rc=1
  kill "$watcher" 2>/dev/null || true
  return "$rc"
}

# 0: healthy. 1: not yet. 2: the container stopped or is crash-looping, so
# there is no point waiting out the timeout. The check is the image's own
# HEALTHCHECK command, run now rather than at Docker's next scheduled probe
# (every 30 s). Used by the restart path, where one process owns the port.
healthy() {
  local id check
  id=$(service_cid -aq)
  [ -n "$id" ] || return 1
  case $(docker inspect -f '{{.State.Status}}' "$id") in
    running) ;;
    exited | dead | restarting) return 2 ;;
    *) return 1 ;;
  esac
  check=$(docker inspect -f '{{with .Config.Healthcheck}}{{if eq (index .Test 0) "CMD-SHELL"}}{{index .Test 1}}{{end}}{{end}}' "$id")
  [ -n "$check" ] || return 0
  bounded_exec "$id" sh -c "$check"
}

# While two processes share the port the kernel picks one per connection, so
# the HEALTHCHECK cannot say which one answered. This asks one container. It
# runs node inside it, reads the port the way the Dockerfile's HEALTHCHECK
# does, and makes up to 20 fresh connections (agent:false: no keep-alive, so
# each one is balanced again) until a 2xx reply says server.startedAt is at
# or after the container's own start. The process in that container is the
# only one that started after its container did. (read, not $(cat <<...): the
# macOS bash 3.2 mis-parses a heredoc inside a command substitution.)
IFS= read -r -d '' answers_js <<'JS' || true
const http = require('http');
const e = process.env;
const c = (e.TEAMROUTER_CONFIG !== undefined ? e.TEAMROUTER_CONFIG : e.TEAMCLAUDE_CONFIG) || '/data/teamclaude.json';
let port = 3456;
try { port = require(c).proxy?.port || port; } catch {}
const since = Date.parse(process.argv[1]);
setTimeout(() => process.exit(1), 9500);
let tries = 0;
(function attempt() {
  if (++tries > 20) process.exit(1);
  let over = false;
  const next = () => { if (!over) { over = true; attempt(); } };
  const req = http.get({ host: '127.0.0.1', port, path: '/teamclaude/status', agent: false, timeout: 1000 }, (res) => {
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (d) => { body += d; });
    res.on('error', next);
    res.on('end', () => {
      try {
        if (res.statusCode >= 200 && res.statusCode < 300 && Date.parse(JSON.parse(body).server.startedAt) >= since) process.exit(0);
      } catch {}
      next();
    });
  });
  req.on('timeout', () => req.destroy());
  req.on('error', next);
})();
JS

# Same codes as healthy, for the container named $1.
answers() {
  case $(docker inspect -f '{{.State.Status}}' "$1" 2>/dev/null) in
    running) ;;
    exited | dead | restarting) return 2 ;;
    *) return 1 ;;
  esac
  bounded_exec "$1" node -e "$answers_js" "$(docker inspect -f '{{.State.StartedAt}}' "$1")"
}

answers_service() {
  local id
  id=$(service_cid -aq)
  [ -n "$id" ] || return 1
  answers "$id"
}

# Run "$@" until it returns 0, or 2 (stopped for good), or $timeout runs out.
wait_for() {
  local deadline=$((SECONDS + timeout)) rc
  while :; do
    rc=0
    "$@" || rc=$?
    [ "$rc" != 0 ] || return 0
    [ "$rc" != 2 ] && [ "$SECONDS" -lt "$deadline" ] || return 1
    sleep 2
  done
}

# Old builds would otherwise pile up, one per redeploy. Only an image no tag
# points at any more is removed, so :previous, the live tag and any tag of
# your own are never touched.
drop_if_untagged() {
  if [ -n "$1" ] && [ "$(docker image inspect -f '{{len .RepoTags}}' "$1" 2>/dev/null)" = 0 ]; then
    docker rmi "$1" >/dev/null 2>&1 || true
  fi
}

# Handoff is on when TEAMCLAUDE_HANDOFF is 1 in the environment lines on
# stdin; TEAMROUTER_HANDOFF wins when both are set, as in src/brand.js.
handoff_flag() {
  local line value=''
  local renamed=''
  while IFS= read -r line; do
    case $line in
      TEAMROUTER_HANDOFF=*) value=${line#*=}; renamed=1 ;;
      TEAMCLAUDE_HANDOFF=*) [ -n "$renamed" ] || value=${line#*=} ;;
    esac
  done
  [ "$value" = 1 ]
}

# A start time that sorts as text. Docker prints RFC 3339 in UTC and trims
# trailing zeros from the fraction, so the fraction is padded to nine digits.
started_key() {
  local t frac
  t=$(docker inspect -f '{{.State.StartedAt}}' "$1" 2>/dev/null) || return 1
  t=${t%Z}
  frac=
  case $t in *.*) frac=${t#*.}; t=${t%%.*} ;; esac
  frac="${frac}000000000"
  printf '%s.%s\n' "$t" "${frac:0:9}"
}

# A run that died between starting the temporary copy and retiring it leaves
# that container behind, beside a service container in any state: untouched,
# draining, stopped, or already recreated. Everything is derived from what
# exists, so the next run settles whichever point the last one died at, and
# nothing that serves is stopped before something else answers.
reconcile() {
  docker container inspect "$handoff_name" >/dev/null 2>&1 || return 0
  say "$handoff_name was left by an update that did not finish; settling it first"
  report running start "Cleaning up after an update that did not finish"
  local svc serving
  # A copy that does not answer never took over, so the service container is
  # what serves: the copy goes, and the service container is left as it is.
  if ! wait_for answers "$handoff_name"; then
    docker rm -f "$handoff_name" >/dev/null 2>&1 || true
    docker compose up -d --no-build --no-recreate "$service" && wait_for answers_service \
      || die "an earlier update did not finish and $service does not answer"
    serving=$(docker inspect -f '{{.Image}}' "$(service_cid -aq)")
  else
    # The copy answers. The service container's own answer can be trusted only
    # when it started after the copy: an older one is the container the
    # interrupted run was retiring, and what answered for it may be the copy.
    svc=$(service_cid -aq)
    if [ -n "$svc" ] && [ "$(docker inspect -f '{{.State.Running}}' "$svc")" = true ] \
      && [[ $(started_key "$svc") > $(started_key "$handoff_name") ]] && wait_for answers_service; then
      serving=$(docker inspect -f '{{.Image}}' "$svc")
    else
      # Finish what the interrupted run started: the old container drains, and
      # a new service container runs the copy's image, the one that answered.
      if [ -n "$svc" ]; then
        docker stop -t "$grace" "$svc" >/dev/null || die "an earlier update did not finish and the old $service container could not be stopped; $handoff_name was left running beside it"
      fi
      serving=$(docker inspect -f '{{.Image}}' "$handoff_name")
      docker tag "$serving" "$image"
      docker compose up -d --no-build --force-recreate "$service" && wait_for answers_service \
        || die "an earlier update did not finish and a new $service container does not answer; $handoff_name was left running so something keeps serving"
    fi
    retire_handoff || die "$service answers again, but $handoff_name could not be removed; remove it with 'docker rm -f $handoff_name'"
  fi
  # The tag names what is serving, so a later `compose up` cannot start a build
  # that was never checked.
  [ "$(docker image inspect -f '{{.Id}}' "$image" 2>/dev/null)" = "$serving" ] || docker tag "$serving" "$image"
}

# The temporary copy stops accepting connections at once and exits when its
# open requests are done, up to $grace seconds.
retire_handoff() {
  say "Retiring $handoff_name; it finishes its open requests first (up to ${grace}s)"
  docker stop -t "$grace" "$handoff_name" >/dev/null && docker rm "$handoff_name" >/dev/null
}

# Handoff needs a running container on the host network (two containers on
# the host network share the port through SO_REUSEPORT; behind a published
# port they cannot) whose environment and whose new image both turn it on.
handoff_possible() {
  [ -n "$cid" ] || return 1
  [ "$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$cid")" = host ] || return 1
  docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$cid" | handoff_flag || return 1
  docker image inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$image" | handoff_flag
}

# The new version runs beside the old one, and the old one is touched only
# once the new one has answered, so the port always has a listener.
handoff_update() {
  mode=handoff
  report running start "Starting $new beside $old"
  say "Starting $new as $handoff_name beside $old, which keeps serving"
  if ! { docker compose run -d --no-deps --name "$handoff_name" "$service" && wait_for answers "$handoff_name"; }; then
    echo "redeploy: $handoff_name did not start. Last log lines:" >&2
    docker logs --tail 40 "$handoff_name" >&2 || true
    docker rm -f "$handoff_name" >/dev/null 2>&1 || true
    # Without this a later `compose up` would start the build that just failed.
    docker tag "$previous" "$image"
    drop_if_untagged "$built"
    fail_with failed "The new version did not start; $old is still serving"
  fi

  report running switch "Moving traffic to $new; $old finishes its open requests first"
  say "Stopping $service ($old); it finishes its open requests first (up to ${grace}s)"
  docker stop -t "$grace" "$cid" >/dev/null \
    || die "could not stop the old container; $handoff_name is still running beside it, and the next update cleans that up"
  if docker compose up -d --no-build --force-recreate "$service" && wait_for answers_service; then
    retire_handoff || say "warning: could not remove $handoff_name; the next update removes it"
    drop_if_untagged "$old_previous"
    say "Done: $service answers on $new, and $handoff_name is retired"
    report updated - "Updated ${from:+${from:0:7} }to $new"
    exit 0
  fi

  echo "redeploy: $service did not answer after the switch. Last log lines:" >&2
  local failing
  failing=$(service_cid -aq)
  if [ -n "$failing" ]; then docker logs --tail 40 "$failing" >&2 || true; fi
  say "Rolling back to the previous image; $handoff_name keeps serving meanwhile"
  docker tag "$previous" "$image"
  if docker compose up -d --no-build --force-recreate "$service" && wait_for answers_service; then
    retire_handoff || say "warning: could not remove $handoff_name; the next update removes it"
    drop_if_untagged "$built"
    drop_if_untagged "$old_previous"
    fail_with rolled-back "The new version failed after the switch; rolled back, and $old is serving again. The checkout stays at $new so you can fix it and re-run."
  fi
  local left=''
  if [ "$(docker inspect -f '{{.State.Running}}' "$handoff_name" 2>/dev/null)" = true ]; then left=" $handoff_name was left serving."; fi
  fail_with failed "The new version failed after the switch and $old did not come back.$left Check 'docker compose logs $service'."
}

# The container is replaced in place, so the port is closed for a few seconds.
restart_update() {
  mode=restart
  report running switch "Restarting on $new; the proxy is unavailable for a few seconds"
  # A failed `up` goes through the rollback too: compose may already have
  # removed the old container when it fails to start the new one.
  say "Restarting $service"
  if docker compose up -d --no-build "$service" && wait_for healthy; then
    drop_if_untagged "$old_previous"
    say "Done: $service is healthy on $new"
    report updated - "Updated ${from:+${from:0:7} }to $new"
    exit 0
  fi

  echo "redeploy: $service did not come up healthy. Last log lines:" >&2
  docker compose logs --tail 40 "$service" >&2 || true
  [ -n "$previous" ] || fail_with failed "The new version did not come up healthy and there is no previous image to roll back to"

  say "Rolling back to the previous image"
  docker tag "$previous" "$image"
  if docker compose up -d --no-build "$service" && wait_for healthy; then
    drop_if_untagged "$built"
    drop_if_untagged "$old_previous"
    fail_with rolled-back "The new version did not come up healthy; rolled back, and the proxy is running the previous image. The checkout stays at $new so you can fix it and re-run."
  fi
  fail_with failed "The new version did not come up healthy and the previous image did not either; check 'docker compose logs $service'"
}

docker compose config --services 2>/dev/null | grep -qx "$service" \
  || die "no compose service named '$service' here ($(pwd)). Run this from the checkout that has your docker-compose.yml, or set TEAMCLAUDE_SERVICE / COMPOSE_FILE."
image=$(docker compose config --images "$service")
[ -n "$image" ] || die "service '$service' has no image name to tag"
# Container names are global to the Docker host, so the temporary copy's name
# carries the compose project: two projects with the same service name never
# start, settle or retire each other's copy.
project=$(docker compose config 2>/dev/null | sed -n 's/^name: *//p' | head -n 1)
handoff_name=${project:+$project-}$service-handoff

# teamclaude:local -> teamclaude:previous (the tag is only stripped when it
# is after the last slash, so a registry port is not mistaken for one).
repo=$image
case ${image##*/} in *:*) repo=${image%:*} ;; esac
previous="$repo:previous"

reconcile

cid=$(service_cid -q)
running=''
if [ -n "$cid" ]; then
  running=$(docker inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$cid")
  if valid_sha "$running"; then from=$running; fi
fi
old=${from:+${from:0:7}}
old=${old:-the old version}

if [ "$pull" = 1 ]; then
  before=$(git rev-parse --short HEAD)
  say "Pulling $(git rev-parse --abbrev-ref HEAD)"
  git pull --ff-only || die "git pull failed; nothing was changed"
  after=$(git rev-parse --short HEAD)
  if [ "$before" = "$after" ]; then say "No new commits"; else say "Updated $before -> $after"; fi
  # Carry on with the version of this script that was just pulled. It is the
  # same run: the markers in the environment keep the start time, the lock and
  # the log.
  if ! git diff --quiet "$before" "$after" -- scripts/redeploy.sh; then
    exec scripts/redeploy.sh --no-pull "$@"
  fi
fi
head=$(git rev-parse HEAD)
to=$head
new=$(git rev-parse --short HEAD)

if [ -n "$cid" ] && [ "$force" = 0 ] && [ "$running" = "$head" ]; then
  say "Already running $new; nothing to do (use --force to rebuild anyway)"
  report current - "Already running $new"
  exit 0
fi

# Keep what is running now as the rollback target.
old_previous=$(docker image inspect -f '{{.Id}}' "$previous" 2>/dev/null || true)
if [ -n "$cid" ]; then
  docker tag "$(docker inspect -f '{{.Image}}' "$cid")" "$previous"
elif docker image inspect "$image" >/dev/null 2>&1; then
  docker tag "$image" "$previous"
else
  previous=
fi

version=$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' package.json | head -n 1)
report running build "Building $new; $old keeps serving"
say "Building $image ($version, $new); the proxy keeps running meanwhile"
docker compose build \
  --build-arg "VERSION=${version:-dev}" \
  --build-arg "VCS_REF=$head" \
  --build-arg "BUILD_DATE=$(now)" \
  "$service" || die "build failed; the running proxy was not touched"
built=$(docker image inspect -f '{{.Id}}' "$image")

if handoff_possible; then handoff_update; else restart_update; fi
}

main "$@"
