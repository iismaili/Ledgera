"""İzole alt süreç giriş noktası — yalnızca stdin/stdout JSON ile çalışır (sıfır sır/ağ)."""

from __future__ import annotations

import base64
import json
import sys
import time

from ledgera_worker.ingestion.validators import inspect_untrusted_document


def main() -> int:
    raw = sys.stdin.read()
    payload = json.loads(raw)

    # Sadece testlerde zaman aşımı izolasyonunu doğrulamak için sentetik bekleme kancası
    sleep_seconds = payload.get("testSleepSeconds")
    if isinstance(sleep_seconds, (int, float)) and sleep_seconds > 0:
        time.sleep(min(float(sleep_seconds), 30.0))

    data = base64.b64decode(payload["contentBase64"])
    result = inspect_untrusted_document(
        data,
        declared_extension=str(payload.get("declaredExtension", "")),
        declared_mime=str(payload.get("declaredMime", "")),
        is_multi_doc_pdf=bool(payload.get("isMultiDocPdf", False)),
    )
    sys.stdout.write(json.dumps(result.to_dict(), ensure_ascii=False))
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
