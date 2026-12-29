#!/usr/bin/env bash
# Starts and manages the Docker deployment. ./run.sh help lists the commands.
# For server and scenarios in one container, set COMPOSE_FILE=docker-compose.yml:docker-compose.single.yml (here or in .env).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

usage() {
  cat <<'USAGE'
usage: ./run.sh [command]

  up                               build and start everything, or update what is running (default)
  stop                             stop the containers; data is kept
  status                           show the containers
  logs [service]                   follow the logs
  token create <name> <role> [--expires-days N]
  token list | token revoke <name>
                                   manage access tokens (roles: viewer, editor, reviewer, admin)
  backup | verify | retention ...  run that tool in the app container
USAGE
}

# Runs a tool from src/server/cli next to the database, which the host cannot reach.
tool() {
  local tty=()
  [[ -t 0 && -t 1 ]] || tty=(-T)
  if [[ -n "$(docker compose ps -q --status running app)" ]]; then
    docker compose exec "${tty[@]}" app node scripts/run-cli.mjs "$@"
  else
    docker compose run --rm "${tty[@]}" app node scripts/run-cli.mjs "$@"
  fi
}

cmd="${1:-up}"
[[ $# -eq 0 ]] || shift

case "$cmd" in
  help|-h|--help) usage; exit 0 ;;
  up|stop|status|logs|token|backup|verify|retention) ;;
  *) echo "unknown command: $cmd" >&2; usage >&2; exit 2 ;;
esac

if [[ ! -f .env ]]; then
  echo "There is no .env yet. Run: cp .env.example .env, then set POSTGRES_PASSWORD and SECRET_KEY in it." >&2
  exit 1
fi

case "$cmd" in
  up)
    # Docker refuses a container that may use more processors than there are, and the worker's default is 2.
    if [[ -z "${WORKER_CPUS:-}" ]] && ! grep -qE '^[[:space:]]*WORKER_CPUS=.' .env; then
      cpus="$(docker info --format '{{.NCPU}}')"
      if [[ "$cpus" == 1 ]]; then export WORKER_CPUS=1; fi
    fi
    if ! docker compose up -d --build --wait; then
      docker compose ps -a >&2 || true
      echo "Not everything started. See ./run.sh logs and docs/RUNBOOK.md." >&2
      exit 1
    fi
    echo "Running on port $(docker compose port app 8765 | sed 's/.*://')."
    ;;
  stop) docker compose stop ;;
  status) docker compose ps -a ;;
  logs) docker compose logs -f --tail 100 "$@" ;;
  *) tool "$cmd" "$@" ;;
esac
