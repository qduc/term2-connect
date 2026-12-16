#!/usr/bin/env bash
set -euo pipefail
# Executed only on first cluster initialization, as the Postgres container user.
export APP_PASSWORD
APP_PASSWORD=$(< /run/secrets/db_password)
psql -X -v ON_ERROR_STOP=1 -U postgres -d connect <<'SQL'
\getenv pwd APP_PASSWORD
CREATE ROLE connect_app LOGIN PASSWORD :'pwd' NOSUPERUSER NOCREATEROLE NOCREATEDB;
GRANT CONNECT ON DATABASE connect TO connect_app;
GRANT USAGE,CREATE ON SCHEMA public TO connect_app;
SQL
