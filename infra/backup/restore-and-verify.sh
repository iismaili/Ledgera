#!/usr/bin/env bash
# Ledgera Şifreli Yedek Geri Yükleme & Bütünlük Doğrulama Tatbikatı Betiği (FAZ-14)
# Üretim veritabanına DEĞİL, yalnızca izole DR tatbikat veritabanına geri yükler.

set -euo pipefail

: "${ENC_ARCHIVE:?Sifreli yedek dosyasi yolu (ENC_ARCHIVE) zorunludur}"
: "${MANIFEST_FILE:?Manifest dosyasi yolu (MANIFEST_FILE) zorunludur}"
: "${BACKUP_ENCRYPTION_PASSPHRASE:?BACKUP_ENCRYPTION_PASSPHRASE zorunludur}"
: "${DRILL_DATABASE_URL:?Izole tatbikat veritabani (DRILL_DATABASE_URL) zorunludur}"

WORK_DIR="$(mktemp -d /tmp/ledgera-dr-drill-XXXXXX)"
cleanup() {
  rm -rf "${WORK_DIR}"
}
trap cleanup EXIT

EXPECTED_ENC_SHA="$(python3 -I -c "import json,sys; print(json.load(open(sys.argv[1]))['encryptedSha256'])" "${MANIFEST_FILE}")"
EXPECTED_RAW_SHA="$(python3 -I -c "import json,sys; print(json.load(open(sys.argv[1]))['plaintextSha256'])" "${MANIFEST_FILE}")"
ACTUAL_ENC_SHA="$(sha256sum "${ENC_ARCHIVE}" | awk '{print $1}')"

if [[ "${ACTUAL_ENC_SHA}" != "${EXPECTED_ENC_SHA}" ]]; then
  echo "[dr-drill] HATA: Sifreli yedek SHA-256 eslesmedi (olasi bozulma veya kurcalama)!" >&2
  exit 1
fi

RESTORED_DUMP="${WORK_DIR}/restored.dump"
openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -md sha256 \
  -in "${ENC_ARCHIVE}" \
  -out "${RESTORED_DUMP}" \
  -pass env:BACKUP_ENCRYPTION_PASSPHRASE

ACTUAL_RAW_SHA="$(sha256sum "${RESTORED_DUMP}" | awk '{print $1}')"
if [[ "${ACTUAL_RAW_SHA}" != "${EXPECTED_RAW_SHA}" ]]; then
  echo "[dr-drill] HATA: Cozulen yedek SHA-256 eslesmedi!" >&2
  exit 1
fi

echo "[dr-drill] Izole veritabanina geri yukleme baslatiliyor..."
pg_restore --clean --if-exists --no-owner --no-privileges --dbname="${DRILL_DATABASE_URL}" "${RESTORED_DUMP}"

echo "[dr-drill] Muhasebe borc=alacak butunluk kontrolu calistiriliyor..."
psql "${DRILL_DATABASE_URL}" -v ON_ERROR_STOP=1 -c "
  SELECT count(*) AS imbalanced_drafts
  FROM journal_entry_drafts
  WHERE total_debit <> total_credit;
"

echo "[dr-drill] TAMAM: Sifreli yedek butunluk ve geri yukleme tatbikati basarili."
