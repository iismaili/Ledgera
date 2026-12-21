"""Celery uygulama giriş noktası, RabbitMQ kuyruk topolojisi, worker profilleri ve FAZ-07 görevleri."""

from __future__ import annotations

import base64
import os
from dataclasses import dataclass
from typing import Any

from ledgera_worker.contracts import (
    RABBITMQ_QUEUES,
    parse_event_envelope,
)
from ledgera_worker.extraction.classifier import classify_document
from ledgera_worker.extraction.direction_and_split import (
    match_invoice_direction,
    split_multi_doc_pdf,
)
from ledgera_worker.extraction.interfaces import PermanentExtractionError
from ledgera_worker.extraction.pipeline import ExtractionPipeline
from ledgera_worker.extraction.resilience import IdempotentTaskRunner, RetryPolicy
from ledgera_worker.extraction.schema import ExtractedField, FieldSource
from ledgera_worker.logger import StructuredLogger

logger = StructuredLogger(service="ledgera-worker")

DEFAULT_BROKER_URL = "amqp://ledgera_mq:replace-with-local-rabbitmq-password@127.0.0.1:5672/ledgera"


@dataclass(frozen=True)
class WorkerResourceProfile:
    """İş türüne göre CPU/RAM/concurrency/time-limit profilleri (yatay ölçeklenebilir havuzlar)."""

    name: str
    queues: tuple[str, ...]
    concurrency: int
    max_memory_mb: int
    max_tasks_per_child: int
    soft_time_limit_seconds: int
    hard_time_limit_seconds: int
    allows_external_egress: bool


WORKER_PROFILES: dict[str, WorkerResourceProfile] = {
    "xml_deterministic": WorkerResourceProfile(
        name="xml_deterministic",
        queues=(RABBITMQ_QUEUES["default"], RABBITMQ_QUEUES["xml"], RABBITMQ_QUEUES["split"]),
        concurrency=4,
        max_memory_mb=384,
        max_tasks_per_child=200,
        soft_time_limit_seconds=20,
        hard_time_limit_seconds=30,
        allows_external_egress=False,
    ),
    "ocr_local": WorkerResourceProfile(
        name="ocr_local",
        queues=(RABBITMQ_QUEUES["ocr_local"],),
        concurrency=2,
        max_memory_mb=1536,
        max_tasks_per_child=50,
        soft_time_limit_seconds=45,
        hard_time_limit_seconds=60,
        allows_external_egress=False,
    ),
    "ai_external": WorkerResourceProfile(
        name="ai_external",
        queues=(RABBITMQ_QUEUES["ai_external"],),
        concurrency=2,
        max_memory_mb=512,
        max_tasks_per_child=100,
        soft_time_limit_seconds=30,
        hard_time_limit_seconds=45,
        allows_external_egress=True,
    ),
}

CELERY_TASK_ROUTES: dict[str, dict[str, str]] = {
    "ledgera.document.inspect": {"queue": RABBITMQ_QUEUES["default"]},
    "ledgera.document.parse": {"queue": RABBITMQ_QUEUES["xml"]},
    "ledgera.document.split": {"queue": RABBITMQ_QUEUES["split"]},
    "ledgera.document.classify": {"queue": RABBITMQ_QUEUES["xml"]},
    "ledgera.document.extract": {"queue": RABBITMQ_QUEUES["ocr_local"]},
    "ledgera.document.extract_external": {"queue": RABBITMQ_QUEUES["ai_external"]},
    "ledgera.document.direction": {"queue": RABBITMQ_QUEUES["xml"]},
}


def build_queue_topology_config() -> dict[str, Any]:
    """RabbitMQ kuyruk, DLX/DLQ, retry ve prefetch yapılandırmasını döner (broker bağımsız test edilebilir)."""
    profile_name = os.environ.get("WORKER_PROFILE", "xml_deterministic")
    profile = WORKER_PROFILES.get(profile_name, WORKER_PROFILES["xml_deterministic"])
    return {
        "task_serializer": "json",
        "accept_content": ["json"],
        "result_serializer": "json",
        "timezone": "UTC",
        "enable_utc": True,
        "task_acks_late": True,
        "task_reject_on_worker_lost": True,
        "worker_prefetch_multiplier": 1,
        "worker_concurrency": profile.concurrency,
        "worker_max_tasks_per_child": profile.max_tasks_per_child,
        "worker_max_memory_per_child": profile.max_memory_mb * 1024,
        "task_default_queue": RABBITMQ_QUEUES["default"],
        "task_routes": dict(CELERY_TASK_ROUTES),
        "task_soft_time_limit": profile.soft_time_limit_seconds,
        "task_time_limit": profile.hard_time_limit_seconds,
        "dead_letter_exchange": "ledgera.dlx",
        "dead_letter_queue": RABBITMQ_QUEUES["dlq"],
        "queues": [
            {
                "name": qname,
                "durable": True,
                "arguments": {
                    "x-dead-letter-exchange": "ledgera.dlx",
                    "x-dead-letter-routing-key": RABBITMQ_QUEUES["dlq"],
                },
            }
            for key, qname in RABBITMQ_QUEUES.items()
            if key != "dlq"
        ]
        + [{"name": RABBITMQ_QUEUES["dlq"], "durable": True, "arguments": {}}],
    }


class DocumentTaskDispatcher:
    """FAZ-07 görevlerini (split, classify, extract, direction, parse) idempotent ve DLQ korumalı yürütür."""

    def __init__(
        self,
        *,
        pipeline: ExtractionPipeline | None = None,
        runner: IdempotentTaskRunner | None = None,
    ) -> None:
        self.pipeline = pipeline or ExtractionPipeline(logger=logger)
        self.runner = runner or IdempotentTaskRunner(retry_policy=RetryPolicy(max_attempts=3))

    def execute_split_task(self, raw_envelope: dict[str, Any]) -> dict[str, Any]:
        envelope = parse_event_envelope(raw_envelope)
        document_id = str(envelope.payload.get("documentId", ""))
        if not document_id:
            raise PermanentExtractionError("MISSING_DOCUMENT_ID")
        raw_b64 = str(envelope.payload.get("contentBase64", ""))
        pdf_bytes = base64.b64decode(raw_b64) if raw_b64 else b""
        raw_ranges = envelope.payload.get("explicitRanges")
        explicit = (
            [(int(r[0]), int(r[1])) for r in raw_ranges]
            if isinstance(raw_ranges, list) and raw_ranges
            else None
        )

        outcome = self.runner.run(
            tenant_id=envelope.tenant_id,
            company_id=envelope.company_id,
            document_id=document_id,
            idempotency_key=envelope.idempotency_key,
            correlation_id=envelope.correlation_id,
            source_queue=RABBITMQ_QUEUES["split"],
            fn=lambda _attempt: split_multi_doc_pdf(
                parent_document_id=document_id,
                pdf_bytes=pdf_bytes,
                explicit_ranges=explicit,
            ),
        )
        if outcome.status == "DEAD_LETTERED":
            self.pipeline.metrics.record_failure(dead_lettered=True)
            return {
                "status": "DEAD_LETTERED",
                "errorCode": outcome.dead_letter.error_code if outcome.dead_letter else "ERROR",
                "correlationId": envelope.correlation_id,
            }
        res = outcome.result
        return {
            "status": outcome.status,
            "parentDocumentId": res.parent_document_id,
            "totalPages": res.total_pages,
            "needsManualSplitReview": res.needs_manual_split_review,
            "segments": [
                {
                    "segmentIndex": s.segment_index,
                    "startPage": s.start_page,
                    "endPage": s.end_page,
                    "detectedDocumentNumber": s.detected_document_number,
                    "reason": s.reason,
                }
                for s in res.segments
            ],
        }

    def execute_classify_task(self, raw_envelope: dict[str, Any]) -> dict[str, Any]:
        envelope = parse_event_envelope(raw_envelope)
        document_id = str(envelope.payload.get("documentId", ""))
        mime_type = str(envelope.payload.get("mimeType", "application/octet-stream"))
        raw_text = str(envelope.payload.get("rawTextExcerpt", ""))
        category_hint = envelope.payload.get("categoryHint")

        outcome = self.runner.run(
            tenant_id=envelope.tenant_id,
            company_id=envelope.company_id,
            document_id=document_id,
            idempotency_key=envelope.idempotency_key,
            correlation_id=envelope.correlation_id,
            source_queue=RABBITMQ_QUEUES["xml"],
            fn=lambda _attempt: classify_document(
                mime_type=mime_type,
                raw_text=raw_text,
                fields={},
                category_hint=str(category_hint) if category_hint else None,
            ),
        )
        res = outcome.result
        return {
            "status": outcome.status,
            "documentId": document_id,
            "category": res.category,
            "confidence": res.confidence,
            "reasonCode": res.reason_code,
            "producesAccountingEntry": res.produces_accounting_entry,
        }

    def execute_direction_task(self, raw_envelope: dict[str, Any]) -> dict[str, Any]:
        envelope = parse_event_envelope(raw_envelope)
        document_id = str(envelope.payload.get("documentId", ""))
        company_vkn = envelope.payload.get("companyTaxNumber")
        doc_category = str(envelope.payload.get("documentCategory", "PURCHASE_INVOICE"))
        sup_vkn = envelope.payload.get("supplierTaxNumber")
        buy_vkn = envelope.payload.get("buyerTaxNumber")

        fields: dict[str, ExtractedField] = {}
        if sup_vkn:
            fields["supplierTaxNumber"] = ExtractedField(
                value=str(sup_vkn),
                confidence="0.9500",
                extractor="direction_task_input",
                tier=1,
                source=FieldSource(),
            )
        if buy_vkn:
            fields["buyerTaxNumber"] = ExtractedField(
                value=str(buy_vkn),
                confidence="0.9500",
                extractor="direction_task_input",
                tier=1,
                source=FieldSource(),
            )

        res = match_invoice_direction(
            company_tax_number=str(company_vkn) if company_vkn else None,
            document_category=doc_category,
            fields=fields,
        )
        return {
            "status": "SUCCEEDED",
            "documentId": document_id,
            "invoiceDirection": res.invoice_direction,
            "resolvedCategory": res.resolved_category,
            "matchedCompanyTaxNumber": res.matched_company_tax_number,
            "needsHumanReview": res.needs_human_review,
            "reasonCode": res.reason_code,
        }

    def execute_extract_task(self, raw_envelope: dict[str, Any]) -> dict[str, Any]:
        envelope = parse_event_envelope(raw_envelope)
        document_id = str(envelope.payload.get("documentId", ""))
        if not document_id:
            raise PermanentExtractionError("MISSING_DOCUMENT_ID")
        mime_type = str(envelope.payload.get("mimeType", ""))
        raw_b64 = str(envelope.payload.get("contentBase64", ""))
        file_bytes = base64.b64decode(raw_b64) if raw_b64 else b""
        company_vkn = envelope.payload.get("companyTaxNumber")
        sha = envelope.payload.get("sha256")

        outcome = self.runner.run(
            tenant_id=envelope.tenant_id,
            company_id=envelope.company_id,
            document_id=document_id,
            idempotency_key=envelope.idempotency_key,
            correlation_id=envelope.correlation_id,
            source_queue=RABBITMQ_QUEUES["ocr_local"],
            fn=lambda _attempt: self.pipeline.process(
                tenant_id=envelope.tenant_id,
                company_id=envelope.company_id,
                document_id=document_id,
                correlation_id=envelope.correlation_id,
                mime_type=mime_type,
                file_bytes=file_bytes,
                company_tax_number=str(company_vkn) if company_vkn else None,
                content_hash=str(sha) if sha else None,
            ),
        )
        if outcome.status == "DEAD_LETTERED":
            self.pipeline.metrics.record_failure(dead_lettered=True)
            return {
                "status": "DEAD_LETTERED",
                "documentId": document_id,
                "errorCode": outcome.dead_letter.error_code if outcome.dead_letter else "ERROR",
                "poisonMessage": outcome.dead_letter.poison_message if outcome.dead_letter else False,
            }
        return {
            "status": outcome.status,
            "documentStatus": outcome.result.document_status,
            "extraction": outcome.result.to_dict(),
        }


def create_celery_app() -> Any:
    """Celery kurulu ortamda RabbitMQ tabanlı, iş türüne göre ayrılmış dayanıklı worker oluşturur."""
    from celery import Celery  # type: ignore[import-not-found]

    broker_url = os.environ.get("RABBITMQ_URL", DEFAULT_BROKER_URL)
    app = Celery("ledgera_worker", broker=broker_url)
    topo = build_queue_topology_config()
    app.conf.update(
        task_serializer=topo["task_serializer"],
        accept_content=topo["accept_content"],
        result_serializer=topo["result_serializer"],
        timezone=topo["timezone"],
        enable_utc=topo["enable_utc"],
        task_acks_late=topo["task_acks_late"],
        task_reject_on_worker_lost=topo["task_reject_on_worker_lost"],
        worker_prefetch_multiplier=topo["worker_prefetch_multiplier"],
        worker_max_tasks_per_child=topo["worker_max_tasks_per_child"],
        worker_max_memory_per_child=topo["worker_max_memory_per_child"],
        task_default_queue=topo["task_default_queue"],
        task_routes=topo["task_routes"],
        task_time_limit=topo["task_time_limit"],
        task_soft_time_limit=topo["task_soft_time_limit"],
    )

    dispatcher = DocumentTaskDispatcher()

    @app.task(name="ledgera.health.ping")
    def health_ping() -> dict[str, str]:
        return {"status": "ok", "service": "ledgera-worker"}

    @app.task(name="ledgera.document.inspect", max_retries=3)
    def handle_document_inspect(raw_envelope: dict[str, Any]) -> dict[str, str]:
        envelope = parse_event_envelope(raw_envelope)
        logger.info(
            "İzole belge güvenlik inceleme görevi alındı",
            {
                "correlationId": envelope.correlation_id,
                "tenantId": envelope.tenant_id,
                "companyId": envelope.company_id,
                "eventType": envelope.event_type,
                "queue": RABBITMQ_QUEUES["default"],
            },
        )
        return {
            "status": "inspected_ready",
            "messageId": envelope.message_id,
            "idempotencyKey": envelope.idempotency_key,
        }

    @app.task(name="ledgera.document.split", max_retries=3)
    def handle_document_split(raw_envelope: dict[str, Any]) -> dict[str, Any]:
        return dispatcher.execute_split_task(raw_envelope)

    @app.task(name="ledgera.document.classify", max_retries=3)
    def handle_document_classify(raw_envelope: dict[str, Any]) -> dict[str, Any]:
        return dispatcher.execute_classify_task(raw_envelope)

    @app.task(name="ledgera.document.direction", max_retries=3)
    def handle_document_direction(raw_envelope: dict[str, Any]) -> dict[str, Any]:
        return dispatcher.execute_direction_task(raw_envelope)

    @app.task(name="ledgera.document.extract", max_retries=3)
    def handle_document_extract(raw_envelope: dict[str, Any]) -> dict[str, Any]:
        return dispatcher.execute_extract_task(raw_envelope)

    @app.task(name="ledgera.document.parse", max_retries=3)
    def handle_document_parse(raw_envelope: dict[str, Any]) -> dict[str, Any]:
        return dispatcher.execute_extract_task(raw_envelope)

    return app


def healthcheck() -> dict[str, str]:
    """Container healthcheck ve birim testleri için hafif sağlık çıktısı."""
    return {
        "status": "ok",
        "service": "ledgera-worker",
        "version": "0.2.0",
    }
