#!/bin/sh
# Dumps the local compose Postgres into a dated gzip and prunes old dumps.
set -eu

if [ "$#" -lt 1 ]; then
  echo "usage: $0 <backup-dir>" >&2
  exit 1
fi

KEEP=14

cd "$(dirname "$0")/.."
COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.infra.yml}"

mkdir -p "$1"
BACKUP_DIR=$(cd "$1" && pwd)
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
RAW="$BACKUP_DIR/.booking_db-$STAMP.sql"
OUT="$BACKUP_DIR/booking_db-$STAMP.sql.gz"
trap 'rm -f "$RAW"' EXIT

# Credentials are expanded inside the container so they never appear in this
# script's argv, shell history or output.
docker compose -f "$COMPOSE_FILE" exec -T postgres \
  sh -c 'pg_dump --no-owner -U "$POSTGRES_USER" "$POSTGRES_DB"' > "$RAW"

gzip -c "$RAW" > "$OUT"

ls -1 "$BACKUP_DIR"/booking_db-*.sql.gz | sort -r | tail -n +$((KEEP + 1)) |
  while IFS= read -r old; do
    rm -f -- "$old"
  done

echo "$OUT"
