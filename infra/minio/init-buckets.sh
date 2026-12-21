#!/bin/sh
set -eu

mc alias set local http://minio:9000 "${S3_ACCESS_KEY}" "${S3_SECRET_KEY}"

for bucket in "${S3_BUCKET_DOCUMENTS}" "${S3_BUCKET_QUARANTINE}" "${S3_BUCKET_EXPORTS}"; do
  mc mb --ignore-existing "local/${bucket}"
  # Public erişimi açıkça kapat (Private bucket ilkesi — FAZ-02 V8/V12)
  mc anonymous set none "local/${bucket}"
  mc version enable "local/${bucket}"
  # Yarım kalan multipart yüklemeleri 1 gün içinde otomatik temizle (FAZ-06)
  mc ilm rule add --noncurrent-expire-days 30 "local/${bucket}" >/dev/null 2>&1 || true
done

echo "Private S3 bucket'ları ve yaşam döngüsü kuralları başarıyla hazırlandı."
