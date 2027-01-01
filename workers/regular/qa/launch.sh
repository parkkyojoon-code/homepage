#!/bin/sh
set -eu
umask 077
export PGDATA="$(mktemp -d /tmp/regular27.XXXXXXXX)"
export PGHOST=/tmp PGPORT=5432 PGUSER=postgres
unset PGDATABASE PGHOSTADDR PGSERVICE PGPASSWORD PGOPTIONS
# Postgres receives no Sheets credential. There is no TCP listener or volume.
readonly_input="$(printenv REGULAR27_QA_CARD_READ || true)"
unset REGULAR27_QA_CARD_READ
initdb --auth-local=peer --auth-host=reject --locale=C.UTF-8 -E UTF8 -D "$PGDATA" >/dev/null
pg_ctl -D "$PGDATA" -o "-h '' -k /tmp -c log_min_error_statement=panic -c log_statement=none" -l "$PGDATA/qa.log" -w start >/dev/null
trap 'pg_ctl -m fast -D "$PGDATA" -w stop >/dev/null' EXIT
createdb regular27_qa
if [ -z "$readonly_input" ]; then
  # Exercise the real job SQL with synthetic providers on an isolated local DB.
  # The original live Sheets read-only probe never enters this path.
  createdb regular27_journey
  REGULAR27_QA_SOCKET=journey node --test /app/tests/regular-journey.test.mjs
  printf '%s\n' '{"syntheticIntake":"passed","routes":3}'
  createdb regular27_paid_qa
  REGULAR27_QA_SOCKET=paid node --test /app/tests/regular-paid-journey.test.mjs
  printf '%s\n' '{"syntheticPaidJourney":"passed","orders":1}'
fi
REGULAR27_QA_CARD_READ="$readonly_input" node /app/workers/regular/qa/verify.cjs
