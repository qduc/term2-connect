#!/usr/bin/env bash
set -euo pipefail
# An isolated Unix socket only: never point the suite at a user's database.
if [[ -d node_modules/.lab/usr/lib/postgresql/16/bin ]]; then
  export PATH="$PWD/node_modules/.lab/usr/lib/postgresql/16/bin:$PATH"
  export LD_LIBRARY_PATH="$PWD/node_modules/.lab/usr/lib/x86_64-linux-gnu${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
elif command -v pg_config >/dev/null; then
  export PATH="$(pg_config --bindir):$PATH"
fi
work=$(mktemp -d /tmp/t2pg.XXXXXXXX)
export PGHOST="$work" PGUSER=postgres PGDATABASE=postgres PGPORT=5432
unset PGHOSTADDR PG_SERVICE PGSERVICE DATABASE_URL
cleanup(){
  if [[ -f $work/db/postmaster.pid ]]; then pg_ctl -D "$work/db" -m immediate -w -t 10 stop; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
initdb -U postgres -D "$work/db" -A trust --locale=C -E UTF8 --no-sync
pg_ctl -D "$work/db" -l "$work/server.log" -w -t 15 -o "-k $work -h '' -c jit=off" start
if [[ ${TERM2_TEST_ACCOUNTS_FULL:-} == 1 ]]; then
  timeout 80 node --import ../term2/node_modules/tsx/dist/loader.mjs --test tests/accounts.flow.mts
else
  timeout 80 node --test tests/accounts.flow.mts
fi
createdb restore_check
pg_dump -Fc --no-owner --no-privileges --exclude-table-data=login_attempts --exclude-table-data=browser_sessions -f "$work/sample.dump"
pg_restore --exit-on-error --no-owner --no-privileges -d restore_check "$work/sample.dump"
test "$(psql -d restore_check -Atc 'select count(*) from accounts')" = 2
test "$(psql -d restore_check -Atc 'select count(*) from machines')" = 1
test "$(psql -d restore_check -Atc 'select (select count(*) from browser_sessions)+(select count(*) from login_attempts)')" = 0
echo 'Isolated PostgreSQL restore verified'
