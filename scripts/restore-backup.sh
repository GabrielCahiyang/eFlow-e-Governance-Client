#!/usr/bin/env bash
# Decrypt, checksum-verify, and inspect (or restore) an eFlow weekly backup archive.
#
# Usage:
#   BACKUP_ENCRYPTION_PASSPHRASE='...' ./scripts/restore-backup.sh <snapshot-dir>
#   BACKUP_ENCRYPTION_PASSPHRASE='...' RESTORE_DATABASE_URL='postgresql://...' \
#     ./scripts/restore-backup.sh <snapshot-dir> --apply
#
# Optional: decrypt a downloaded storage-mirror/files directory:
#   BACKUP_ENCRYPTION_PASSPHRASE='...' ./scripts/restore-backup.sh --decrypt-storage <enc-dir> <out-dir>

set -euo pipefail

if [ -z "${BACKUP_ENCRYPTION_PASSPHRASE:-}" ]; then
  echo "Error: set BACKUP_ENCRYPTION_PASSPHRASE in the environment (never pass it on argv)." >&2
  exit 1
fi

if [ "${1:-}" = "--decrypt-storage" ]; then
  SRC_DIR="${2:?Usage: $0 --decrypt-storage <encrypted-files-dir> <output-dir>}"
  OUT_DIR="${3:?Usage: $0 --decrypt-storage <encrypted-files-dir> <output-dir>}"
  mkdir -p "$OUT_DIR"
  COUNT=0
  while IFS= read -r -d '' enc; do
    rel="${enc#"$SRC_DIR/"}"
    dest="$OUT_DIR/${rel%.enc}"
    mkdir -p "$(dirname "$dest")"
    openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 \
      -in "$enc" -out "$dest" -pass env:BACKUP_ENCRYPTION_PASSPHRASE
    COUNT=$((COUNT + 1))
  done < <(find "$SRC_DIR" -type f -name '*.enc' -print0)
  echo "Decrypted $COUNT storage files into $OUT_DIR."
  exit 0
fi

SNAPSHOT_DIR="${1:?Usage: $0 <snapshot-dir> [--apply]}"
APPLY_MODE="${2:-}"
ENC_FILE="$SNAPSHOT_DIR/database.dump.enc"
MANIFEST="$SNAPSHOT_DIR/manifest.json"

if [ ! -f "$ENC_FILE" ] || [ ! -f "$MANIFEST" ]; then
  echo "Error: expected database.dump.enc and manifest.json inside $SNAPSHOT_DIR" >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
PLAIN_FILE="$TMP_DIR/database.dump"

echo "1. Verifying encrypted archive checksum..."
ACTUAL_ENC_SHA="$(sha256sum "$ENC_FILE" | awk '{print $1}')"
EXPECTED_ENC_SHA="$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).database.encryptedSha256)" "$MANIFEST")"
if [ "$ACTUAL_ENC_SHA" != "$EXPECTED_ENC_SHA" ]; then
  echo "Error: encrypted archive SHA-256 mismatch!" >&2
  exit 1
fi

echo "2. Decrypting archive..."
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 \
  -in "$ENC_FILE" -out "$PLAIN_FILE" -pass env:BACKUP_ENCRYPTION_PASSPHRASE

ACTUAL_PLAIN_SHA="$(sha256sum "$PLAIN_FILE" | awk '{print $1}')"
EXPECTED_PLAIN_SHA="$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).database.plainSha256)" "$MANIFEST")"
if [ "$ACTUAL_PLAIN_SHA" != "$EXPECTED_PLAIN_SHA" ]; then
  echo "Error: decrypted dump SHA-256 mismatch (wrong passphrase or corrupted file)!" >&2
  exit 1
fi

echo "3. Validating pg_restore table of contents..."
TOC_COUNT="$(pg_restore --list "$PLAIN_FILE" | wc -l | tr -d ' ')"
echo "Verified clean backup: $TOC_COUNT TOC entries, SHA-256 matches manifest."

if [ "$APPLY_MODE" != "--apply" ]; then
  echo "Dry-run verification complete. Pass --apply with RESTORE_DATABASE_URL set to restore into a target database."
  exit 0
fi

if [ -z "${RESTORE_DATABASE_URL:-}" ]; then
  echo "Error: set RESTORE_DATABASE_URL to the target PostgreSQL connection string before using --apply." >&2
  exit 1
fi

echo "4. Restoring database into target RESTORE_DATABASE_URL..."
PGSSLMODE=require pg_restore \
  --dbname="$RESTORE_DATABASE_URL" \
  --no-owner \
  --no-privileges \
  --clean \
  --if-exists \
  "$PLAIN_FILE"

echo "Database restore finished."
