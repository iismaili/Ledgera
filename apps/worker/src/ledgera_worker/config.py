"""Worker ortam değişkeni doğrulama şeması (ADR-0002 / ADR-0008)."""

from __future__ import annotations

import os
import re
from dataclasses import dataclass
from typing import Mapping

VALID_APP_ENVS = {"development", "test", "staging", "production"}
PLACEHOLDER_RE = re.compile(r"(replace-with|change-me|example|changeme)", re.IGNORECASE)


class WorkerConfigError(ValueError):
    """Worker yapılandırma doğrulama hatası."""


@dataclass(frozen=True)
class WorkerConfig:
    app_env: str
    data_residency_region: str
    log_level: str
    rabbitmq_url: str
    database_url: str
    s3_endpoint: str
    s3_bucket_documents: str
    s3_bucket_quarantine: str
    external_ai_enabled: bool
    max_retries: int = 3
    task_time_limit_seconds: int = 60


def _parse_bool(raw: str | None, default: bool = False) -> bool:
    if raw is None:
        return default
    lowered = raw.strip().lower()
    if lowered in {"true", "1", "yes"}:
        return True
    if lowered in {"false", "0", "no"}:
        return False
    raise WorkerConfigError(f"Geçersiz boolean değer: {raw!r}")


def load_worker_config(env: Mapping[str, str] | None = None) -> WorkerConfig:
    source = os.environ if env is None else env
    app_env = source.get("APP_ENV", "development").strip()
    if app_env not in VALID_APP_ENVS:
        raise WorkerConfigError(f"Geçersiz APP_ENV: {app_env!r}")

    region = source.get("DATA_RESIDENCY_REGION", "tr-istanbul").strip()
    log_level = source.get("LOG_LEVEL", "info").strip().lower()
    if log_level not in {"debug", "info", "warn", "error"}:
        raise WorkerConfigError(f"Geçersiz LOG_LEVEL: {log_level!r}")

    rabbitmq_url = source.get("RABBITMQ_URL", "").strip()
    if not rabbitmq_url.startswith(("amqp://", "amqps://")):
        raise WorkerConfigError("RABBITMQ_URL geçerli bir AMQP bağlantı dizgesi olmalıdır.")

    database_url = source.get("DATABASE_URL", "").strip()
    if not database_url.startswith(("postgresql://", "postgres://")):
        raise WorkerConfigError("DATABASE_URL geçerli bir PostgreSQL bağlantı dizgesi olmalıdır.")

    s3_endpoint = source.get("S3_ENDPOINT", "").strip()
    if not s3_endpoint.startswith(("http://", "https://")):
        raise WorkerConfigError("S3_ENDPOINT geçerli bir HTTP/HTTPS URL olmalıdır.")

    bucket_docs = source.get("S3_BUCKET_DOCUMENTS", "").strip()
    bucket_quarantine = source.get("S3_BUCKET_QUARANTINE", "").strip()
    if len(bucket_docs) < 3 or len(bucket_quarantine) < 3:
        raise WorkerConfigError("S3 bucket adları tanımlı ve en az 3 karakter olmalıdır.")

    external_ai = _parse_bool(source.get("EXTERNAL_AI_ENABLED"), default=False)

    if app_env == "production":
        if not region.startswith("tr-"):
            raise WorkerConfigError("ADR-0008 uyarınca production veri bölgesi tr-* olmalıdır.")
        if not s3_endpoint.startswith("https://"):
            raise WorkerConfigError("Production ortamında S3_ENDPOINT https:// zorunludur.")
        if not rabbitmq_url.startswith("amqps://"):
            raise WorkerConfigError("Production ortamında RABBITMQ_URL amqps:// (TLS) zorunludur.")
        if PLACEHOLDER_RE.search(rabbitmq_url) or PLACEHOLDER_RE.search(database_url):
            raise WorkerConfigError("Production bağlantı dizgelerinde placeholder parola yasaktır.")

    return WorkerConfig(
        app_env=app_env,
        data_residency_region=region,
        log_level=log_level,
        rabbitmq_url=rabbitmq_url,
        database_url=database_url,
        s3_endpoint=s3_endpoint,
        s3_bucket_documents=bucket_docs,
        s3_bucket_quarantine=bucket_quarantine,
        external_ai_enabled=external_ai,
    )
