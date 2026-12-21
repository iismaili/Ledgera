"""Ortak belge çıkarım (extraction) arayüzü ve harici sağlayıcı gizlilik sözleşmesi."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Protocol, runtime_checkable

from ledgera_worker.extraction.schema import ExtractedField


class ProviderPolicyViolationError(RuntimeError):
    """Sağlayıcı gizlilik, veri bölgesi veya eğitim/saklama sözleşmesi ihlali."""


class TransientProviderError(RuntimeError):
    """Tekrar denenebilir harici sağlayıcı / ağ / zaman aşımı hatası."""


class PermanentExtractionError(RuntimeError):
    """Tekrar denenmemesi gereken bozuk veri / şema / poison-message hatası."""


@dataclass(frozen=True)
class ExternalProviderPolicy:
    """Harici OCR/LLM sağlayıcıları için zorunlu gizlilik ve tavan politikası."""

    provider_name: str
    data_region: str
    training_disabled: bool
    zero_data_retention: bool
    allowed_regions: tuple[str, ...] = ("tr-istanbul", "tr-ankara", "eu-central-1", "westeurope")
    max_pages_per_call: int = 3
    max_input_tokens: int = 2000
    max_output_tokens: int = 512
    temperature: str = "0.0"
    timeout_seconds: float = 15.0

    def assert_compliant(self) -> None:
        if not self.training_disabled:
            raise ProviderPolicyViolationError(
                f"{self.provider_name}: sağlayıcıda eğitim kapalı (training_disabled=True) zorunludur."
            )
        if not self.zero_data_retention:
            raise ProviderPolicyViolationError(
                f"{self.provider_name}: sağlayıcıda veri saklama kapalı (zero_data_retention=True) zorunludur."
            )
        if self.data_region not in self.allowed_regions:
            raise ProviderPolicyViolationError(
                f"{self.provider_name}: izin verilmeyen veri bölgesi ({self.data_region})."
            )
        if self.max_pages_per_call < 1 or self.max_pages_per_call > 5:
            raise ProviderPolicyViolationError("Sayfa gönderim tavanı [1..5] aralığında olmalıdır.")
        if self.max_output_tokens < 64 or self.max_output_tokens > 1024:
            raise ProviderPolicyViolationError("max_output_tokens [64..1024] aralığında olmalıdır.")


@dataclass(frozen=True)
class PagePayload:
    page_number: int
    text_hint: str | None = None
    image_bytes: bytes | None = None
    width: int | None = None
    height: int | None = None
    dpi: int | None = None
    deskew_angle_deg: str = "0.0"


@dataclass(frozen=True)
class ExtractionContext:
    tenant_id: str
    company_id: str
    document_id: str
    correlation_id: str
    content_hash: str
    mime_type: str
    file_bytes: bytes
    company_tax_number: str | None = None
    pages: tuple[PagePayload, ...] = ()
    target_fields: tuple[str, ...] = ()
    prior_failure_reasons: tuple[str, ...] = ()
    supplier_hints: dict[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class RawExtractionDraft:
    extractor_name: str
    tier: int
    fields: dict[str, ExtractedField]
    document_category_hint: str | None = None
    raw_text_snippet_refs: tuple[str, ...] = ()
    warnings: tuple[str, ...] = ()
    input_tokens: int = 0
    output_tokens: int = 0
    estimated_cost_usd: str = "0.000000"
    pages_processed: int = 0
    fields_requested: tuple[str, ...] = ()
    prompt_injection_detected: bool = False


@runtime_checkable
class DocumentExtractor(Protocol):
    """UBL-TR XML, PDF metin katmanı, yerel OCR ve ücretli OCR/LLM için ortak arayüz."""

    name: str
    tier: int

    def supports(self, mime_type: str, file_bytes: bytes) -> bool:
        ...

    def extract(self, ctx: ExtractionContext) -> RawExtractionDraft:
        ...
