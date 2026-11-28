#!/bin/sh
# Align role password with POSTGRES_PASSWORD env (volume may predate .env).
# Uses psql variable interpolation — safe with quotes/special chars in the password.
set -eu
psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 \
  -v "pw=${POSTGRES_PASSWORD}" \
  -c "ALTER USER \"${POSTGRES_USER}\" WITH PASSWORD :'pw';"
echo "password_synced=ok"
