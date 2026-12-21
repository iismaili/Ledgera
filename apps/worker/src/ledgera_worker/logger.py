"""Allowlist yapısal JSON logger ve PII/secret redaction katmanı (FAZ-02 V7)."""

from __future__ import annotations

import json
import re
import sys
from datetime import datetime, timezone
from typing import Any, Callable

REDACTED = "[REDACTED]"

SENSITIVE_KEY_RE = re.compile(
    r"(password|passwd|secret|token|cookie|authorization|api[_-]?key|private[_-]?key|"
    r"tckn|vkn|iban|ocr[_-]?text|raw[_-]?xml|document[_-]?body|email|phone)",
    re.IGNORECASE,
)

ALLOWED_META_KEYS = frozenset(
    {
        "correlationId",
        "traceId",
        "spanId",
        "tenantId",
        "companyId",
        "actorUserId",
        "documentId",
        "jobId",
        "eventType",
        "queue",
        "attempt",
        "durationMs",
        "errorCode",
        "component",
        "version",
        "tier",
        "cacheHit",
        "aiCallCount",
        "aiInputUnits",
        "aiOutputUnits",
        "estimatedCostUsd",
        "circuitState",
        "reasonCode",
        "queueDepth",
        "fallbackUsed",
        "status",
        "alertSeverity",
    }
)

INLINE_PATTERNS = (
    re.compile(r"Bearer\s+[A-Za-z0-9._~+/-]+=*", re.IGNORECASE),
    re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b"),
    re.compile(r"\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b"),
    re.compile(r"\b(?:AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b"),
    re.compile(
        r"(?:__Host-ledgera_sid|ledgera_sid|__Host-ledgera_session|ledgera_session|session_token|password|api_key)=[^;\s&]+",
        re.IGNORECASE,
    ),
    re.compile(r"TR\d{2}(?:\s?\d{4}){5}\s?\d{2}\b", re.IGNORECASE),
    re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b"),
    re.compile(r"(?:postgres(?:ql)?|redis|amqps?)://[^:\s]+:[^@\s]+@", re.IGNORECASE),
)


def redact_text(value: str) -> str:
    result = value
    for pattern in INLINE_PATTERNS:
        result = pattern.sub(REDACTED, result)
    return result


def sanitize_meta(meta: dict[str, Any] | None) -> dict[str, Any]:
    if not meta:
        return {}
    clean: dict[str, Any] = {}
    for key, val in meta.items():
        if SENSITIVE_KEY_RE.search(key):
            clean[key] = REDACTED
            continue
        if key not in ALLOWED_META_KEYS:
            continue
        if isinstance(val, str):
            clean[key] = redact_text(val)
        elif isinstance(val, (int, float, bool)) or val is None:
            clean[key] = val
    return clean


class StructuredLogger:
    def __init__(
        self,
        service: str = "ledgera-worker",
        sink: Callable[[str], None] | None = None,
    ) -> None:
        self.service = service
        self._sink = sink or (lambda line: sys.stdout.write(f"{line}\n"))

    def log(self, level: str, message: str, meta: dict[str, Any] | None = None) -> None:
        payload = {
            "timestamp": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            "level": level,
            "service": self.service,
            "message": redact_text(message),
            "meta": sanitize_meta(meta),
        }
        self._sink(json.dumps(payload, ensure_ascii=False))

    def info(self, message: str, meta: dict[str, Any] | None = None) -> None:
        self.log("info", message, meta)

    def error(self, message: str, meta: dict[str, Any] | None = None) -> None:
        self.log("error", message, meta)
