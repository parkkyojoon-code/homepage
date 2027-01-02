#!/bin/sh
set -eu
umask 077

# A web check never falls back to a connected service or the production DB.
if [ -n "${DATABASE_URL:-}${DAECHION_DATABASE_URL:-}${LECTURES_DATABASE_URL:-}" ]; then
  echo 'LINK_CHECK_EXTERNAL_DATABASE' >&2
  exit 1
fi
unset PGDATABASE PGHOSTADDR PGSERVICE PGSERVICEFILE PGPASSWORD PGPASSFILE PGOPTIONS PGSSLMODE PGUSER PGPORT PGHOST PGDATA
if [ -n "${REGULAR27_LINK_PAID_MODE:-}${REGULAR27_LINK_DB_PASSWORD:-}" ]; then
  # Paid preview has its own persistent DB and no onsite operator or automatic sends.
  exec node /app/workers/regular/link-check/server.cjs
fi
export PGHOST=/tmp PGPORT=5432 PGUSER=postgres PGDATABASE=regular27_link_check
export DAECHION_DATABASE_URL='postgresql://postgres@localhost:5432/regular27_link_check?host=%2Ftmp'
data="$(mktemp -d /tmp/regular27-link.XXXXXXXX)"

# PostgreSQL and its utilities do not inherit the web or provider environment.
local_pg() {
  env -i PATH=/usr/lib/postgresql/17/bin:/usr/bin:/bin HOME=/var/lib/postgresql \
    LANG=C.UTF-8 PGHOST=/tmp PGPORT=5432 PGUSER=postgres "$@"
}
local_pg initdb --auth-local=peer --auth-host=reject --locale=C.UTF-8 -E UTF8 -D "$data" >/dev/null
local_pg pg_ctl -D "$data" -o "-h '' -k /tmp -c unix_socket_permissions=0700 -c log_statement=none -c log_min_error_statement=panic" \
  -l "$data/check.log" -w start >/dev/null
trap 'local_pg pg_ctl -m fast -D "$data" -w stop >/dev/null' EXIT
local_pg createdb "$PGDATABASE"
env -i PATH="$PATH" NODE_ENV=production node /app/workers/regular/link-check/seed.cjs

# The private CLI is deliberately never invoked at startup.
node /app/workers/regular/link-check/server.cjs &
web=$!
trap 'kill -TERM "$web" 2>/dev/null || true; wait "$web" || true; exit 0' TERM INT HUP
wait "$web"
