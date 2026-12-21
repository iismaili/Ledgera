#!/usr/bin/env bash
# Ledgera Şifreli PostgreSQL Yedekleme Betiği (FAZ-14)
# Kullanım: DATABASE_URL ve BACKUP_ENCRYPTION_PASSPHRASE (Secret Manager'dan enjekte) ile çalışır.
# Asla şifresiz yedek dosyasını diskte kalıcı bırakmaz; SHA-256 manifest üretir.

set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL ortam degiskeni zorunludur}"
: "${BACKUP_ENCRYPTION_PASSPHRASE:?BACKUP_ENCRYPTION_PASSPHRASE (Secret Manager) zorunludur}"
BACKUP_DIR="${BACKUP_DIR:-/tmp/ledgera-backups}"
TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
WORK_DIR="$(mktemp -d "${BACKUP_DIR}/work-${TIMESTAMP}-XXXXXX")"

cleanup() {
  rm -rf "${WORK_DIR}"
}
trap cleanup EXIT

mkdir -p "${BACKUP_DIR}"
RAW_DUMP="${WORK_DIR}/ledgera-${TIMESTAMP}.dump"
ENC_ARCHIVE="${BACKUP_DIR}/ledgera-${TIMESTAMP}.dump.enc"
MANIFEST_FILE="${BACKUP_DIR}/ledgera-${TIMESTAMP}.manifest.json"

echo "[backup] PostgreSQL mantiksal yedek aliniyor (${TIMESTAMP})..."
pg_dump --format=custom --no-owner --no-privileges --dbname="${DATABASE_URL}" --file="${RAW_DUMP}"

RAW_SHA256="$(sha256sum "${RAW_DUMP}" | awk '{print $1}')"

echo "[backup] AES-256-CBC + PBKDF2-SHA256 sifreleme uygulaniyor..."
openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -md sha256 -salt \
  -in "${RAW_DUMP}" \
  -out "${ENC_ARCHIVE}" \
  -pass env:BACKUP_ENCRYPTION_PASSPHRASE

ENC_SHA256="$(sha256sum "${ENC_ARCHIVE}" | awk '{print $1}')"
ENC_SIZE="$(wc -c < "${ENC_ARCHIVE}")"

cat > "${MANIFEST_FILE}" <<EOF
{
  "timestampUtc": "${TIMESTAMP}",
  "cipher": "aes-256-cbc-pbkdf2-sha256-600000",
  "encryptedFile": "$(basename "${ENC_ARCHIVE}")",
  "encryptedSizeBytes": ${ENC_SIZE},
  "encryptedSha256": "${ENC_SHA256}",
  "plaintextSha256": "${RAW_SHA256}",
  "dataResidencyRegion": "${DATA_RESIDENCY_REGION:-tr-istanbul}"
}
EOF

echo "[backup] TAMAM: Sifreli yedek ve manifest uretildi: ${ENC_ARCHIVE}"
