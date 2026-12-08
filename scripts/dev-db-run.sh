#!/bin/sh
# =============================================================================================
# dev-db-run.sh — the ONLY way to run the plan-32 demo SQL files, and only against the DEV project
# (prompts/32-demo-doctors-and-appointments.md, revision 3, section 2.4).
#
# Usage (start the line with a space to keep it out of zsh history):
#    DEMO_PROJECT_REF=<dev ref> PROTECTED_PROJECT_REFS=<current ref>[,<other>] \
#      sh backend/scripts/dev-db-run.sh backend/sql/dev-seed-demo-doctors.sql
# If DEMO_ADMIN_DATABASE_URL is not set, it is asked for at a hidden prompt.
#
# It never reads backend/.env or any other env file, never prints a URL, password or token, and
# refuses — before psql is ever started — unless every check below passes.
# =============================================================================================
set -eu

refuse() {
  printf 'dev-db-run: refused: %s\n' "$1" >&2
  exit 2
}

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
BACKEND_DIR=$(dirname -- "$SCRIPT_DIR")

# ---- 1. Exactly one argument: one of the three plan-32 files --------------------------------
[ "$#" -eq 1 ] || refuse "pass exactly one SQL file and no other arguments"
FILE=$1
case "$(basename -- "$FILE")" in
  dev-seed-demo-doctors.sql | dev-seed-demo-past-visits.sql | dev-cleanup-demo-data.sql) ;;
  *) refuse "only dev-seed-demo-doctors.sql, dev-seed-demo-past-visits.sql or dev-cleanup-demo-data.sql may be run" ;;
esac
[ -f "$FILE" ] || refuse "SQL file not found"

# ---- 2. Environment ---------------------------------------------------------------------------
[ -z "${CI:-}" ] || refuse "CI is set"
[ "${NODE_ENV:-}" != "production" ] || refuse "NODE_ENV is production"

REF=${DEMO_PROJECT_REF:-}
PROTECTED=${PROTECTED_PROJECT_REFS:-}
[ -n "$REF" ] || refuse "DEMO_PROJECT_REF is empty"
[ -n "$PROTECTED" ] || refuse "PROTECTED_PROJECT_REFS is empty (enter the current project's ref)"
case "$REF" in *[!a-z0-9]*) refuse "DEMO_PROJECT_REF must be lowercase letters and digits" ;; esac
[ "${#REF}" -eq 20 ] || refuse "DEMO_PROJECT_REF must be 20 characters"

# Each protected ref must be well-formed and differ from the dev ref.
OLD_IFS=$IFS
IFS=,
for P in $PROTECTED; do
  P=$(printf '%s' "$P" | tr -d ' ')
  [ -n "$P" ] || continue
  case "$P" in *[!a-z0-9]*) IFS=$OLD_IFS; refuse "PROTECTED_PROJECT_REFS has a malformed ref" ;; esac
  [ "$P" != "$REF" ] || { IFS=$OLD_IFS; refuse "DEMO_PROJECT_REF is a protected project"; }
done
IFS=$OLD_IFS

CA_CERT=${DEMO_CA_CERT:-$BACKEND_DIR/certs/dev-supabase-ca.crt}
[ -f "$CA_CERT" ] || refuse "dev CA certificate not found (backend/certs/dev-supabase-ca.crt or DEMO_CA_CERT)"

[ -t 0 ] || refuse "stdin is not a terminal; run this by hand"

# ---- 3. The dev postgres URL: from the shell, or a hidden prompt ---------------------------
URL=${DEMO_ADMIN_DATABASE_URL:-}
if [ -z "$URL" ]; then
  # Echo goes off BEFORE the prompt appears, and comes back even on Ctrl+C.
  stty -echo
  trap 'stty echo' EXIT INT TERM
  printf 'Dev project postgres connection string (hidden): ' >&2
  IFS= read -r URL || URL=
  stty echo
  trap - EXIT INT TERM
  printf '\n' >&2
fi
[ -n "$URL" ] || refuse "DEMO_ADMIN_DATABASE_URL is empty"

case "$URL" in
  postgres://* | postgresql://*) ;;
  *) refuse "the connection string must start with postgres:// or postgresql://" ;;
esac
REST=${URL#*://}
case "$REST" in *@*) ;; *) refuse "the connection string has no user" ;; esac
USERINFO=${REST%@*}
HOSTPART=${REST##*@}
DB_USER=${USERINFO%%:*}
DB_HOST=${HOSTPART%%[:/?]*}

[ "$DB_USER" = "postgres.$REF" ] || refuse "connection user is not postgres.<DEMO_PROJECT_REF>"
case "$DB_HOST" in
  *.supabase.com) ;;
  *) refuse "connection host is not a supabase.com host" ;;
esac
IFS=,
for P in $PROTECTED; do
  P=$(printf '%s' "$P" | tr -d ' ')
  [ -n "$P" ] || continue
  case "$URL" in *"$P"*) IFS=$OLD_IFS; refuse "the connection string mentions a protected project" ;; esac
done
IFS=$OLD_IFS

# ---- 4. Confirm by typing the full dev ref ----------------------------------------------------
SHORT=$(printf '%s' "$REF" | cut -c1-4)
printf 'Target: dev project %s…  File: %s\n' "$SHORT" "$(basename -- "$FILE")" >&2
printf 'Type the full dev project ref to continue: ' >&2
IFS= read -r CONFIRM || CONFIRM=
[ "$CONFIRM" = "$REF" ] || refuse "confirmation did not match"

# ---- 5. No libpq fallbacks: only the URL named above can be used ------------------------------
unset PGHOST PGHOSTADDR PGPORT PGUSER PGPASSWORD PGDATABASE PGSERVICE PGSERVICEFILE PGPASSFILE \
  PGOPTIONS PGAPPNAME PGCONNECT_TIMEOUT PGTARGETSESSIONATTRS PGREQUIRESSL PGREQUIREAUTH \
  PGSSLMODE PGSSLROOTCERT PGSSLCERT PGSSLKEY PGSSLCRL PGSSLCRLDIR PGSSLSNI PGSSLCOMPRESSION \
  PGSSLMINPROTOCOLVERSION PGSSLMAXPROTOCOLVERSION PGSSLNEGOTIATION PGSSLCERTMODE PGGSSENCMODE \
  PGKRBSRVNAME PGGSSLIB PGCHANNELBINDING PGLOADBALANCEHOSTS PGSYSCONFDIR PGLOCALEDIR PGCLIENTENCODING \
  PGDATESTYLE PGTZ PGGEQO PSQL_HISTORY 2>/dev/null || true
PSQLRC=/dev/null
PGSSLMODE=verify-full
PGSSLROOTCERT=$CA_CERT
export PSQLRC PGSSLMODE PGSSLROOTCERT

command -v psql >/dev/null 2>&1 || refuse "psql is not installed"

# The connection string is passed as an argument; it is never echoed.
exec psql -X -q -v ON_ERROR_STOP=1 --single-transaction \
  -v "expected_ref=$REF" -d "$URL" -f "$FILE"
