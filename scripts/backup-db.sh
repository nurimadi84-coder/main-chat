#!/usr/bin/env bash
# Dump Postgres from the running docker compose stack.
# Usage (on the server):
#   ./scripts/backup-db.sh
#   ./scripts/backup-db.sh /var/backups/main-chat
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT_DIR="${1:-$ROOT/backups}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
FILE="$OUT_DIR/mainchat-$STAMP.sql.gz"

mkdir -p "$OUT_DIR"

# Load POSTGRES_* from .env without printing values
set -a
# shellcheck disable=SC1091
source "$ROOT/.env"
set +a

USER_NAME="${POSTGRES_USER:-mainchat}"
DB_NAME="${POSTGRES_DB:-mainchat}"

docker compose -f "$ROOT/docker-compose.yml" exec -T db \
  pg_dump -U "$USER_NAME" -d "$DB_NAME" --clean --if-exists \
  | gzip -c > "$FILE"

chmod 600 "$FILE"
echo "Backup written: $FILE"
