"""Asenkron kuyruk görev zarfı doğrulayıcısı (ADR-0006)."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
    re.IGNORECASE,
)
VALID_EVENT_TYPES = frozenset(
    {
        "document.inspect.requested.v1",
        "document.parse.requested.v1",
        "document.split.requested.v1",
        "document.classify.requested.v1",
        "document.extract.requested.v1",
        "document.direction.requested.v1",
        "export.generate.requested.v1",
        "dsr.purge.requested.v1",
    }
)

RABBITMQ_QUEUES: dict[str, str] = {
    "default": "ledgera.documents",
    "xml": "ledgera.documents.xml",
    "split": "ledgera.documents.split",
    "ocr_local": "ledgera.documents.ocr_local",
    "ai_external": "ledgera.documents.ai_external",
    "dlq": "ledgera.documents.dlq",
}

EVENT_TYPE_TO_QUEUE: dict[str, str] = {
    "document.inspect.requested.v1": RABBITMQ_QUEUES["default"],
    "document.parse.requested.v1": RABBITMQ_QUEUES["xml"],
    "document.split.requested.v1": RABBITMQ_QUEUES["split"],
    "document.classify.requested.v1": RABBITMQ_QUEUES["xml"],
    "document.extract.requested.v1": RABBITMQ_QUEUES["ocr_local"],
    "document.direction.requested.v1": RABBITMQ_QUEUES["xml"],
}

DOCUMENT_PROCESSING_TRANSITIONS: dict[str, frozenset[str]] = {
    "UPLOAD_INITIATED": frozenset({"UPLOADED", "REJECTED", "DELETED"}),
    "UPLOADED": frozenset({"SCANNING", "REJECTED", "QUARANTINED"}),
    "SCANNING": frozenset({"READY_FOR_PROCESSING", "DUPLICATE_SKIPPED", "QUARANTINED", "REJECTED"}),
    "QUARANTINED": frozenset({"DELETED"}),
    "REJECTED": frozenset({"DELETED"}),
    "READY_FOR_PROCESSING": frozenset(
        {"QUEUED_FOR_EXTRACTION", "SPLIT_PARENT", "PROCESSING", "ARCHIVED", "DELETED"}
    ),
    "DUPLICATE_SKIPPED": frozenset({"ARCHIVED", "DELETED"}),
    "SPLIT_PARENT": frozenset({"ARCHIVED", "DELETED"}),
    "QUEUED_FOR_EXTRACTION": frozenset({"PROCESSING", "QUOTA_HOLD", "EXTRACTION_FAILED"}),
    "PROCESSING": frozenset(
        {"EXTRACTED_DRAFT", "NEEDS_HUMAN_REVIEW", "QUOTA_HOLD", "EXTRACTION_FAILED"}
    ),
    "EXTRACTED_DRAFT": frozenset({"NEEDS_HUMAN_REVIEW", "PROCESSING", "ARCHIVED", "DELETED"}),
    "NEEDS_HUMAN_REVIEW": frozenset({"EXTRACTED_DRAFT", "PROCESSING", "ARCHIVED", "DELETED"}),
    "QUOTA_HOLD": frozenset({"QUEUED_FOR_EXTRACTION", "NEEDS_HUMAN_REVIEW", "ARCHIVED"}),
    "EXTRACTION_FAILED": frozenset(
        {"QUEUED_FOR_EXTRACTION", "NEEDS_HUMAN_REVIEW", "QUARANTINED", "DELETED"}
    ),
    "ARCHIVED": frozenset({"DELETED"}),
    "DELETED": frozenset(),
}


def can_transition_document_status(current: str, target: str) -> bool:
    return target in DOCUMENT_PROCESSING_TRANSITIONS.get(current, frozenset())


class EnvelopeValidationError(ValueError):
    """Kuyruk mesaj zarfı sözleşme hatası."""


@dataclass(frozen=True)
class QueueEventEnvelope:
    schema_version: str
    message_id: str
    event_type: str
    occurred_at: str
    correlation_id: str
    idempotency_key: str
    tenant_id: str
    company_id: str
    actor_user_id: str
    payload: dict[str, Any]


def parse_event_envelope(raw: dict[str, Any]) -> QueueEventEnvelope:
    if not isinstance(raw, dict):
        raise EnvelopeValidationError("Mesaj zarfı sözlük (JSON object) olmalıdır.")

    schema_version = raw.get("schemaVersion")
    if schema_version != "1.0":
        raise EnvelopeValidationError(f"Desteklenmeyen schemaVersion: {schema_version!r}")

    event_type = raw.get("eventType")
    if event_type not in VALID_EVENT_TYPES:
        raise EnvelopeValidationError(f"Desteklenmeyen eventType: {event_type!r}")

    for field in ("messageId", "tenantId", "companyId", "actorUserId"):
        val = raw.get(field)
        if not isinstance(val, str) or not UUID_RE.match(val):
            raise EnvelopeValidationError(f"{field} geçerli bir UUID olmalıdır.")

    correlation_id = raw.get("correlationId")
    idempotency_key = raw.get("idempotencyKey")
    occurred_at = raw.get("occurredAt")
    payload = raw.get("payload")

    if not isinstance(correlation_id, str) or len(correlation_id) < 8:
        raise EnvelopeValidationError("correlationId en az 8 karakter olmalıdır.")
    if not isinstance(idempotency_key, str) or len(idempotency_key) < 8:
        raise EnvelopeValidationError("idempotencyKey en az 8 karakter olmalıdır.")
    if not isinstance(occurred_at, str) or "T" not in occurred_at:
        raise EnvelopeValidationError("occurredAt ISO-8601 tarih-saat dizgesi olmalıdır.")
    if not isinstance(payload, dict):
        raise EnvelopeValidationError("payload bir JSON nesnesi olmalıdır.")

    return QueueEventEnvelope(
        schema_version=schema_version,
        message_id=raw["messageId"],
        event_type=event_type,
        occurred_at=occurred_at,
        correlation_id=correlation_id,
        idempotency_key=idempotency_key,
        tenant_id=raw["tenantId"],
        company_id=raw["companyId"],
        actor_user_id=raw["actorUserId"],
        payload=payload,
    )
