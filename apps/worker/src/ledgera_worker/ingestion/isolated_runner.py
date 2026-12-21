"""Kaynak limitli (RLIMIT_CPU/AS/FSIZE/NOFILE) izole alt süreç ayrıştırıcı çalıştırıcısı (FAZ-06)."""

from __future__ import annotations

import base64
import json
import os
import resource
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

from ledgera_worker.ingestion.validators import DocumentInspectionResult

WORKER_SRC_DIR = str(Path(__file__).resolve().parents[2])


@dataclass(frozen=True)
class IsolationLimits:
    cpu_seconds: int = 5
    wall_timeout_seconds: float = 10.0
    max_memory_bytes: int = 256 * 1024 * 1024
    max_file_write_bytes: int = 0
    max_open_files: int = 32


def _apply_posix_rlimits(limits: IsolationLimits) -> None:
    def _set_clamped(res_id: int, soft_target: int) -> None:
        try:
            _, hard = resource.getrlimit(res_id)
            effective_soft = soft_target if hard == resource.RLIM_INFINITY else min(soft_target, hard)
            effective_hard = effective_soft if hard == resource.RLIM_INFINITY else min(effective_soft, hard)
            resource.setrlimit(res_id, (effective_soft, effective_hard))
        except (OSError, ValueError):
            # Konteyner veya çekirdek kısıtı varsa mevcut sert limiti koru
            pass

    _set_clamped(resource.RLIMIT_CPU, limits.cpu_seconds)
    _set_clamped(resource.RLIMIT_FSIZE, limits.max_file_write_bytes)
    _set_clamped(resource.RLIMIT_NOFILE, limits.max_open_files)
    _set_clamped(resource.RLIMIT_AS, limits.max_memory_bytes)


def run_isolated_inspection(
    data: bytes,
    *,
    declared_extension: str,
    declared_mime: str,
    is_multi_doc_pdf: bool = False,
    limits: IsolationLimits | None = None,
    test_sleep_seconds: float | None = None,
) -> DocumentInspectionResult:
    """Güvenilmeyen dosyayı temizlenmiş ortam ve POSIX RLIMIT sınırları altında ayrı süreçte inceler."""
    eff_limits = limits or IsolationLimits()

    # Sır sızıntısını önlemek için temizlenmiş minimum ortam (DATABASE_URL, S3_SECRET_KEY vb. YOK)
    scrubbed_env = {
        "PYTHONPATH": WORKER_SRC_DIR,
        "PYTHONDONTWRITEBYTECODE": "1",
        "LC_ALL": "C.UTF-8",
        "LANG": "C.UTF-8",
    }

    request_payload: dict[str, object] = {
        "contentBase64": base64.b64encode(data).decode("ascii"),
        "declaredExtension": declared_extension,
        "declaredMime": declared_mime,
        "isMultiDocPdf": is_multi_doc_pdf,
    }
    if test_sleep_seconds is not None:
        request_payload["testSleepSeconds"] = test_sleep_seconds

    cmd = [sys.executable, "-I", "-m", "ledgera_worker.ingestion.sandbox_cli"]
    # `-I` PYTHONPATH ortam değişkenini yoksaydığı için sys.path'i güvenli tek argümanla ekle
    cmd = [
        sys.executable,
        "-I",
        "-c",
        (
            "import sys; "
            f"sys.path.insert(0, {WORKER_SRC_DIR!r}); "
            "from ledgera_worker.ingestion.sandbox_cli import main; "
            "raise SystemExit(main())"
        ),
    ]

    try:
        completed = subprocess.run(
            cmd,
            input=json.dumps(request_payload),
            text=True,
            capture_output=True,
            env=scrubbed_env,
            timeout=eff_limits.wall_timeout_seconds,
            preexec_fn=lambda: _apply_posix_rlimits(eff_limits),
            check=False,
        )
    except subprocess.TimeoutExpired:
        return DocumentInspectionResult(
            safe=False,
            quarantine=True,
            reason_code="ISOLATED_PARSER_TIMEOUT",
            detail="İzole belge ayrıştırıcı zaman aşımına uğradı (fail-closed).",
            size_bytes=len(data),
        )

    if completed.returncode != 0 or not completed.stdout.strip():
        return DocumentInspectionResult(
            safe=False,
            quarantine=True,
            reason_code="ISOLATED_PARSER_CRASHED",
            detail=f"İzole ayrıştırıcı hata koduyla sonlandı: {completed.returncode}",
            size_bytes=len(data),
        )

    try:
        parsed = json.loads(completed.stdout)
    except json.JSONDecodeError:
        return DocumentInspectionResult(
            safe=False,
            quarantine=True,
            reason_code="ISOLATED_PARSER_INVALID_OUTPUT",
            size_bytes=len(data),
        )

    return DocumentInspectionResult(
        safe=bool(parsed.get("safe", False)),
        quarantine=bool(parsed.get("quarantine", True)),
        reason_code=parsed.get("reason_code"),
        detail=parsed.get("detail"),
        detected_mime=parsed.get("detected_mime"),
        sha256=str(parsed.get("sha256", "")),
        size_bytes=int(parsed.get("size_bytes", len(data))),
        page_count=parsed.get("page_count"),
        width=parsed.get("width"),
        height=parsed.get("height"),
        root_tag=parsed.get("root_tag"),
        valid_zip_entries=list(parsed.get("valid_zip_entries", [])),
        rejected_zip_entries=list(parsed.get("rejected_zip_entries", [])),
    )


def inspect_child_env_isolation() -> dict[str, str]:
    """Testler için alt sürecin yalnızca temizlenmiş ortamı gördüğünü doğrular."""
    scrubbed_env = {
        "PYTHONPATH": WORKER_SRC_DIR,
        "PYTHONDONTWRITEBYTECODE": "1",
    }
    completed = subprocess.run(
        [sys.executable, "-I", "-c", "import json, os; print(json.dumps(dict(os.environ)))"],
        text=True,
        capture_output=True,
        env=scrubbed_env,
        timeout=5.0,
        check=True,
    )
    return dict(json.loads(completed.stdout))
