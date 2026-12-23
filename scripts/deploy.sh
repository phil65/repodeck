#!/usr/bin/env bash
# Deploys origin/main to phil65.cloud: /opt/repodeck, compose project `repodeck`
# (tailnet-only via `tailscale serve` on https://phil65-cloud.tail374e5d.ts.net:8444),
# then rebuilds and restarts the local user `repodeck.service` if installed.
# Run locally from a clean checkout whose `main` is pushed: `scripts/deploy.sh`.
set -euo pipefail

HOST=phil65-cloud
DIR=/opt/repodeck
HEALTH_URL=https://phil65-cloud.tail374e5d.ts.net:8444/api/health
LOCAL_SERVICE=repodeck.service

fail() {
  echo "deploy: $*" >&2
  exit 1
}

cd "$(dirname "$0")/.."

branch=$(git symbolic-ref -q --short HEAD) || fail "detached HEAD; check out main first"
[[ "$branch" == main ]] || fail "on branch $branch; check out main first"
if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
  fail "uncommitted changes to tracked files (git status); commit or discard them first"
fi
git fetch -q origin
local_main=$(git rev-parse main)
remote_main=$(git rev-parse origin/main)
if [[ "$local_main" != "$remote_main" ]]; then
  fail "local main (${local_main:0:7}) isn't origin/main (${remote_main:0:7}): push or pull first"
fi
echo "deploy: origin/main is ${remote_main:0:7}"

# shellcheck disable=SC2329
on_exit() {
  local status=$?
  if ((status != 0)); then
    echo "deploy: failed (exit $status); container logs:" >&2
    # shellcheck disable=SC2029
    ssh "$HOST" "cd $DIR && docker compose logs --no-color --tail 40 repodeck-app" >&2 || true
  fi
}
trap on_exit EXIT

ssh "$HOST" DIR="$DIR" COMMIT="$remote_main" bash -s <<'REMOTE'
set -euo pipefail
cd "$DIR"
git fetch -q origin
if ! git merge-base --is-ancestor "$COMMIT" origin/main 2>/dev/null; then
  echo "deploy: commit $COMMIT isn't on the server's origin/main after fetching" >&2
  exit 1
fi
git reset -q --hard "$COMMIT"
# Eval results from `bun run eval sync` (compose mounts it read-only): made here, by this user,
# so Docker doesn't make it as root on the first start
mkdir -p eval-sync
APP_COMMIT=$(git rev-parse --short HEAD)
export APP_COMMIT
echo "deploy: building and starting $APP_COMMIT on $(hostname)"
docker compose build repodeck-app
docker compose up -d --wait --wait-timeout 180
REMOTE

wait_for_health() {
  local url=$1 expected=$2 label=$3
  local attempts=10 attempt problem="" live="" response="" code=""
  for ((attempt = 1; attempt <= attempts; attempt++)); do
    live=""
    if response=$(curl -s --max-time 10 -w '\n%{http_code}' "$url"); then
      code=${response##*$'\n'}
      if [[ "$code" == 200 ]]; then
        live=$(sed -n 's/.*"commit":"\([0-9a-f]*\)".*/\1/p' <<<"${response%$'\n'*}")
        if [[ -n "$live" && "$expected" == "$live"* ]]; then
          echo "deploy: $label ($url), commit $live"
          return 0
        fi
        problem="answers with commit '${live:-none}'"
      else
        problem="answers with HTTP $code"
      fi
    else
      problem="unreachable (curl exit $?)"
    fi
    echo "deploy: $url $problem, expected ${expected:0:7} ($attempt/$attempts)"
    if ((attempt < attempts)); then sleep 2; fi
  done
  fail "$url $problem after $attempts attempts, expected ${expected:0:7}"
}

wait_for_health "$HEALTH_URL" "$remote_main" "live on tailnet"
trap - EXIT

# shellcheck disable=SC2329
on_local_exit() {
  local status=$?
  if ((status != 0)); then
    echo "deploy: local $LOCAL_SERVICE restart failed (exit $status); journal logs:" >&2
    journalctl --user -u "$LOCAL_SERVICE" -n 30 --no-pager >&2 || true
  fi
}

restart_local_service() {
  command -v systemctl >/dev/null 2>&1 || return 0
  systemctl --user is-active --quiet "$LOCAL_SERVICE" 2>/dev/null \
    || systemctl --user is-enabled --quiet "$LOCAL_SERVICE" 2>/dev/null \
    || return 0

  trap on_local_exit EXIT
  echo "deploy: rebuilding and restarting local $LOCAL_SERVICE"
  bun install --frozen-lockfile
  bun run build
  systemctl --user restart "$LOCAL_SERVICE"

  local env_line local_host=127.0.0.1 local_port=3000 token
  local -a env_tokens=()
  env_line=$(systemctl --user show -p Environment --value "$LOCAL_SERVICE" 2>/dev/null || true)
  read -ra env_tokens <<<"$env_line"
  for token in "${env_tokens[@]}"; do
    case "$token" in
      HOST=*) local_host=${token#HOST=} ;;
      PORT=*) local_port=${token#PORT=} ;;
    esac
  done
  if [[ "$local_host" == "0.0.0.0" || "$local_host" == "::" ]]; then
    local_host=127.0.0.1
  fi
  wait_for_health "http://${local_host}:${local_port}/api/health" "$remote_main" "local $LOCAL_SERVICE live"
  trap - EXIT
}

restart_local_service
