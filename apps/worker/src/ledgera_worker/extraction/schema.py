"""FAZ-07 versiyonlu belge çıkarım JSON şeması, kaynak/güven modelleri ve deterministik doğrulama."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from typing import Any

from ledgera_worker.money import Money, MoneyError

EXTRACTION_SCHEMA_VERSION = "1.0"
EXTRACTOR_PIPELINE_VERSION = "ledgera-extract-1.0.0"

CONFIDENCE_QUANT = Decimal("0.0001")
COST_QUANT = Decimal("0.000001")

VALID_DOCUMENT_CATEGORIES = frozenset(
    {
        "SALES_INVOICE",
        "PURCHASE_INVOICE",
        "RETURN_INVOICE",
        "RETAIL_RECEIPT",
        "DESPATCH_ADVICE",
        "BANK_RECEIPT",
        "OTHER",
    }
)

VALID_INVOICE_DIRECTIONS = frozenset(
    {
        "SALES",
        "PURCHASE",
        "NON_ACCOUNTING",
        "AMBIGUOUS",
        "UNKNOWN",
    }
)

CORE_INVOICE_FIELDS = (
    "documentNumber",
    "issueDate",
    "supplierTaxNumber",
    "supplierName",
    "buyerTaxNumber",
    "currency",
    "taxExclusiveAmount",
    "taxAmount",
    "payableAmount",
)

CORE_RECEIPT_FIELDS = (
    "documentNumber",
    "issueDate",
    "supplierTaxNumber",
    "currency",
    "taxAmount",
    "payableAmount",
)

DATE_ISO_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
VKN_TCKN_RE = re.compile(r"^\d{10,11}$")
CURRENCY_RE = re.compile(r"^[A-Z]{3}$")
SHA256_RE = re.compile(r"^[a-f0-9]{64}$")


class ExtractionSchemaError(ValueError):
    """Çıkarım çıktısı şema doğrulama hatası."""


def format_confidence(raw: Decimal | str) -> str:
    if isinstance(raw, float):
        raise ExtractionSchemaError("Güven skoru float olamaz; Decimal veya string kullanın.")
    val = raw if isinstance(raw, Decimal) else Decimal(str(raw))
    if not val.is_finite() or val < Decimal("0") or val > Decimal("1"):
        raise ExtractionSchemaError(f"Güven skoru [0, 1] aralığında olmalıdır: {raw!r}")
    return format(val.quantize(CONFIDENCE_QUANT, rounding=ROUND_HALF_UP), "f")


def format_cost_usd(raw: Decimal | str) -> str:
    if isinstance(raw, float):
        raise ExtractionSchemaError("Maliyet float olamaz; Decimal veya string kullanın.")
    val = raw if isinstance(raw, Decimal) else Decimal(str(raw))
    if not val.is_finite() or val < Decimal("0"):
        raise ExtractionSchemaError(f"Maliyet negatif olamaz: {raw!r}")
    return format(val.quantize(COST_QUANT, rounding=ROUND_HALF_UP), "f")


@dataclass(frozen=True)
class FieldSource:
    page: int | None = None
    bbox: tuple[int, int, int, int] | None = None
    xpath: str | None = None
    raw_text_ref: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "page": self.page,
            "bbox": list(self.bbox) if self.bbox is not None else None,
            "xpath": self.xpath,
            "rawTextRef": self.raw_text_ref,
        }


@dataclass(frozen=True)
class ExtractedField:
    value: str | None
    confidence: str
    extractor: str
    tier: int
    source: FieldSource
    verified_by_rule: bool = False
    supplier_hint_applied: bool = False

    def __post_init__(self) -> None:
        if self.tier not in (0, 1, 2, 3, 4):
            raise ExtractionSchemaError(f"Geçersiz kademe: {self.tier}")
        object.__setattr__(self, "confidence", format_confidence(self.confidence))

    @property
    def confidence_decimal(self) -> Decimal:
        return Decimal(self.confidence)

    def to_dict(self) -> dict[str, Any]:
        return {
            "value": self.value,
            "confidence": self.confidence,
            "extractor": self.extractor,
            "tier": self.tier,
            "source": self.source.to_dict(),
            "verifiedByRule": self.verified_by_rule,
            "supplierHintApplied": self.supplier_hint_applied,
        }


@dataclass(frozen=True)
class TierDecision:
    tier: int
    extractor: str
    attempted: bool
    exited_here: bool
    threshold: str
    observed_confidence: str
    reason_code: str
    duration_ms: int

    def __post_init__(self) -> None:
        object.__setattr__(self, "threshold", format_confidence(self.threshold))
        object.__setattr__(
            self, "observed_confidence", format_confidence(self.observed_confidence)
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "tier": self.tier,
            "extractor": self.extractor,
            "attempted": self.attempted,
            "exitedHere": self.exited_here,
            "threshold": self.threshold,
            "observedConfidence": self.observed_confidence,
            "reasonCode": self.reason_code,
            "durationMs": self.duration_ms,
        }


@dataclass(frozen=True)
class CostMetrics:
    ai_call_count: int = 0
    input_tokens: int = 0
    output_tokens: int = 0
    estimated_cost_usd: str = "0.000000"
    cache_hit: bool = False
    fallback_used: bool = False
    circuit_breaker_state: str = "CLOSED"
    pages_sent_external: int = 0
    fields_sent_external: tuple[str, ...] = ()

    def __post_init__(self) -> None:
        object.__setattr__(self, "estimated_cost_usd", format_cost_usd(self.estimated_cost_usd))

    def to_dict(self) -> dict[str, Any]:
        return {
            "aiCallCount": self.ai_call_count,
            "inputTokens": self.input_tokens,
            "outputTokens": self.output_tokens,
            "estimatedCostUsd": self.estimated_cost_usd,
            "cacheHit": self.cache_hit,
            "fallbackUsed": self.fallback_used,
            "circuitBreakerState": self.circuit_breaker_state,
            "pagesSentExternal": self.pages_sent_external,
            "fieldsSentExternal": list(self.fields_sent_external),
        }


@dataclass(frozen=True)
class ExtractionResult:
    document_id: str
    tenant_id: str
    company_id: str
    correlation_id: str
    content_hash: str
    extractor_version: str
    prompt_version: str
    document_category: str
    category_confidence: str
    invoice_direction: str
    matched_company_tax_number: str | None
    selected_tier: int
    overall_confidence: str
    needs_human_review: bool
    review_reasons: tuple[str, ...]
    fields: dict[str, ExtractedField]
    tier_history: tuple[TierDecision, ...]
    cost_metrics: CostMetrics
    duration_ms: int
    schema_version: str = EXTRACTION_SCHEMA_VERSION
    requires_human_approval: bool = True
    document_status: str = "EXTRACTED_DRAFT"
    extra_metadata: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "schemaVersion": self.schema_version,
            "documentId": self.document_id,
            "tenantId": self.tenant_id,
            "companyId": self.company_id,
            "correlationId": self.correlation_id,
            "contentHash": self.content_hash,
            "extractorVersion": self.extractor_version,
            "promptVersion": self.prompt_version,
            "documentCategory": self.document_category,
            "categoryConfidence": format_confidence(self.category_confidence),
            "invoiceDirection": self.invoice_direction,
            "matchedCompanyTaxNumber": self.matched_company_tax_number,
            "selectedTier": self.selected_tier,
            "overallConfidence": format_confidence(self.overall_confidence),
            "needsHumanReview": self.needs_human_review,
            "requiresHumanApproval": True,
            "reviewReasons": list(self.review_reasons),
            "fields": {k: v.to_dict() for k, v in self.fields.items()},
            "tierHistory": [t.to_dict() for t in self.tier_history],
            "costMetrics": self.cost_metrics.to_dict(),
            "durationMs": self.duration_ms,
        }


def reconcile_monetary_fields(fields: dict[str, ExtractedField]) -> tuple[bool, list[str]]:
    """Deterministik Decimal tutar ve vergi mutabakatı (LLM kararına güvenmez)."""
    reasons: list[str] = []
    currency_field = fields.get("currency")
    currency = (currency_field.value or "TRY").upper() if currency_field else "TRY"
    if not CURRENCY_RE.match(currency):
        return False, ["INVALID_CURRENCY_CODE"]

    payable_f = fields.get("payableAmount")
    tax_f = fields.get("taxAmount")
    excl_f = fields.get("taxExclusiveAmount")

    if payable_f is None or not payable_f.value:
        return False, ["MISSING_PAYABLE_AMOUNT"]

    try:
        payable = Money.from_string(payable_f.value, currency)
    except MoneyError:
        return False, ["INVALID_PAYABLE_AMOUNT"]

    if payable.is_negative():
        reasons.append("NEGATIVE_PAYABLE_AMOUNT")

    if tax_f and tax_f.value:
        try:
            tax = Money.from_string(tax_f.value, currency)
            if tax.is_negative():
                reasons.append("NEGATIVE_TAX_AMOUNT")
        except MoneyError:
            reasons.append("INVALID_TAX_AMOUNT")
            tax = None
    else:
        tax = None

    if excl_f and excl_f.value:
        try:
            excl = Money.from_string(excl_f.value, currency)
            if excl.is_negative():
                reasons.append("NEGATIVE_TAX_EXCLUSIVE_AMOUNT")
        except MoneyError:
            reasons.append("INVALID_TAX_EXCLUSIVE_AMOUNT")
            excl = None
    else:
        excl = None

    if excl is not None and tax is not None:
        expected = excl.add(tax)
        diff = abs(expected.amount - payable.amount)
        if diff > Decimal("0.01"):
            reasons.append("MONETARY_RECONCILIATION_MISMATCH")

    return len(reasons) == 0, reasons


def validate_extraction_result(result: ExtractionResult) -> list[str]:
    """Çıkarım sonucunu katı şema ve deterministik alan kurallarına göre doğrular."""
    errors: list[str] = []

    if result.schema_version != EXTRACTION_SCHEMA_VERSION:
        errors.append("UNSUPPORTED_SCHEMA_VERSION")
    if result.requires_human_approval is not True:
        errors.append("HUMAN_APPROVAL_GATE_VIOLATION")
    if not SHA256_RE.match(result.content_hash):
        errors.append("INVALID_CONTENT_HASH")
    if result.document_category not in VALID_DOCUMENT_CATEGORIES:
        errors.append("INVALID_DOCUMENT_CATEGORY")
    if result.invoice_direction not in VALID_INVOICE_DIRECTIONS:
        errors.append("INVALID_INVOICE_DIRECTION")
    if result.selected_tier not in (0, 1, 2, 3, 4):
        errors.append("INVALID_SELECTED_TIER")
    if not result.tier_history:
        errors.append("MISSING_TIER_HISTORY")

    issue_date = result.fields.get("issueDate")
    if issue_date and issue_date.value and not DATE_ISO_RE.match(issue_date.value):
        errors.append("INVALID_ISSUE_DATE_FORMAT")

    for vkn_key in ("supplierTaxNumber", "buyerTaxNumber"):
        vkn_field = result.fields.get(vkn_key)
        if vkn_field and vkn_field.value and not VKN_TCKN_RE.match(vkn_field.value):
            errors.append(f"INVALID_{vkn_key.upper()}")

    for money_key in ("taxExclusiveAmount", "taxAmount", "payableAmount"):
        mf = result.fields.get(money_key)
        if mf and mf.value is not None:
            try:
                Decimal(mf.value)
            except (InvalidOperation, TypeError):
                errors.append(f"INVALID_DECIMAL_{money_key.upper()}")

    if errors:
        raise ExtractionSchemaError(f"Çıkarım şema doğrulaması başarısız: {', '.join(errors)}")
    return errors
