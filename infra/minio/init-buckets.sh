#!/bin/sh
set -eu

mc alias set local http://minio:9000 "${S3_ACCESS_KEY}" "${S3_SECRET_KEY}"

for bucket in "${S3_BUCKET_DOCUMENTS}" "${S3_BUCKET_QUARANTINE}" "${S3_BUCKET_EXPORTS}"; do
  mc mb --ignore-existing "local/${bucket}"
  # Public erişimi açıkça kapat (Private bucket ilkesi — FAZ-02 V8/V12)
  mc anonymous set none "local/${bucket}"
  mc version enable "local/${bucket}"
done

echo "Private S3 bucket'ları başarıyla hazırlandı."
