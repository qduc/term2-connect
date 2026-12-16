#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
script="$PWD/ops.sh"
compose() { docker compose --file compose.yaml "$@"; }
case "${1:-}" in
  prepare)
    mkdir -p -m 700 secrets backups
    [[ $(stat -c '%a' secrets) == 700 && ! -L secrets ]] || exit 1
    for key in admin_password db_password; do
      if [[ ! -e secrets/$key ]]; then (set -C; openssl rand -hex 32 > "secrets/$key"); chmod 0444 "secrets/$key"; fi
    done
    echo 'Supply secrets/oauth_secret and .env separately. No services were started.'
    ;;
  check)
    test -s ../ui.json
    [[ $(stat -c '%a' secrets) == 700 && ! -L secrets ]] || exit 1
    for key in admin_password db_password oauth_secret; do
      [[ -s secrets/$key && ! -L secrets/$key && $(stat -c '%a' "secrets/$key") == 444 ]] || exit 1
    done
    compose config -q
    ;;
  up)
    "$script" check
    compose up -d --build --wait --wait-timeout 150
    ;;
  status) compose ps ;;
  backup)
    mkdir -p -m 700 backups
    out=$(mktemp backups/connect-XXXXXXXX.dump)
    compose exec -T database pg_dump -U postgres -d connect -Fc --no-owner --no-privileges \
      --exclude-table-data=login_attempts --exclude-table-data=browser_sessions | tee "$out" | compose exec -T database pg_restore --list > /dev/null
    echo "$out"
    ;;
  restore-check)
    test -f "${2:?Specify a dump path relative to deploy}"
    db="check_$(openssl rand -hex 6)"
    compose exec -T database createdb -U postgres -O connect_app "$db"
    trap 'compose exec -T database dropdb -U postgres "$db"' EXIT
    compose exec -T database pg_restore -U postgres --role=connect_app -d "$db" --no-owner --no-privileges --exit-on-error < "$2"
    compose exec -T database psql -X -U postgres -d "$db" -v ON_ERROR_STOP=1 -c 'select count(*) as registered_machines from machines'
    ;;
  *) echo 'Usage: ops.sh prepare|check|up|status|backup|restore-check [archive]' >&2; exit 2;;
esac
