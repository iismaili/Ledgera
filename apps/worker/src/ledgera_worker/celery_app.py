"""Celery uygulama giriş noktası ve temel health/iskelet görevleri (ADR-0002 / ADR-0006)."""

from __future__ import annotations

import os
from typing import Any

from ledgera_worker.contracts import parse_event_envelope
from ledgera_worker.logger import StructuredLogger

logger = StructuredLogger(service="ledgera-worker")

DEFAULT_BROKER_URL = "amqp://ledgera_mq:replace-with-local-rabbitmq-password@127.0.0.1:5672/ledgera"


def create_celery_app() -> Any:
    """Celery kurulu ortamda RabbitMQ tabanlı dayanıklı worker oluşturur."""
    from celery import Celery  # type: ignore[import-not-found]

    broker_url = os.environ.get("RABBITMQ_URL", DEFAULT_BROKER_URL)
    app = Celery("ledgera_worker", broker=broker_url)
    app.conf.update(
        task_serializer="json",
        accept_content=["json"],
        result_serializer="json",
        timezone="UTC",
        enable_utc=True,
        task_acks_late=True,
        task_reject_on_worker_lost=True,
        worker_prefetch_multiplier=1,
        task_default_queue="ledgera.documents",
        task_time_limit=60,
        task_soft_time_limit=45,
    )

    @app.task(name="ledgera.health.ping")
    def health_ping() -> dict[str, str]:
        return {"status": "ok", "service": "ledgera-worker"}

    @app.task(name="ledgera.document.parse", max_retries=3)
    def handle_document_parse(raw_envelope: dict[str, Any]) -> dict[str, str]:
        envelope = parse_event_envelope(raw_envelope)
        logger.info(
            "Belge işleme görevi zarfı doğrulandı (FAZ-07 ayrıştırıcısına hazır)",
            {
                "correlationId": envelope.correlation_id,
                "tenantId": envelope.tenant_id,
                "companyId": envelope.company_id,
                "eventType": envelope.event_type,
                "queue": "ledgera.documents",
            },
        )
        return {
            "status": "accepted_skeleton",
            "messageId": envelope.message_id,
            "idempotencyKey": envelope.idempotency_key,
        }

    return app


def healthcheck() -> dict[str, str]:
    """Container healthcheck ve birim testleri için hafif sağlık çıktısı."""
    return {
        "status": "ok",
        "service": "ledgera-worker",
        "version": "0.1.0",
    }
