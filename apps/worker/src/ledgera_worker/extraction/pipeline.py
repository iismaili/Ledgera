"""Kademeli belge çıkarım orkestratörü (Kademe 0–4), sınıflandırma, yön/VKN eşleştirme ve mutabakat."""

from __future__ import annotations

import hashlib
import time
from dataclasses import dataclass
from decimal import Decimal

from ledgera_worker.extraction.cache import CacheKey, ExtractionResultCache
from ledgera_worker.extraction.classifier import classify_document
from ledgera_worker.extraction.direction_and_split import match_invoice_direction
from ledgera_worker.extraction.interfaces import (
    ExtractionContext,
    PagePayload,
    ProviderPolicyViolationError,
    TransientProviderError,
)
from ledgera_worker.extraction.metrics import ExtractionMetricsCollector
from ledgera_worker.extraction.ocr_adapters import (
    PaddleOcrLocalAdapter,
    PaidExternalOcrLlmAdapter,
)
from ledgera_worker.extraction.pdf_text_extractor import PdfTextLayerExtractor
from ledgera_worker.extraction.prompts import PROMPT_VERSION
from ledgera_worker.extraction.resilience import AiQuotaTracker, CircuitBreaker
from ledgera_worker.extraction.schema import (
    CORE_INVOICE_FIELDS,
    CORE_RECEIPT_FIELDS,
    EXTRACTOR_PIPELINE_VERSION,
    CostMetrics,
    ExtractedField,
    ExtractionResult,
    TierDecision,
    format_confidence,
    reconcile_monetary_fields,
    validate_extraction_result,
)
from ledgera_worker.extraction.supplier_profile import (
    SupplierProfileStore,
    apply_supplier_profile_hints,
)
from ledgera_worker.extraction.ubl_parser import UblTrXmlExtractor
from ledgera_worker.logger import StructuredLogger


@dataclass(frozen=True)
class TierThresholds:
    tier1_ubl: Decimal = Decimal("0.9800")
    tier2_pdf_text: Decimal = Decimal("0.9000")
    tier3_local_ocr: Decimal = Decimal("0.8500")
    tier4_external_ai: Decimal = Decimal("0.8500")
    field_min_confidence: Decimal = Decimal("0.8500")


def _compute_overall_confidence(
    fields: dict[str, ExtractedField],
    required_fields: tuple[str, ...],
) -> Decimal:
    if not required_fields:
        return Decimal("0.0000")
    scores: list[Decimal] = []
    for req in required_fields:
        ef = fields.get(req)
        if ef is None or ef.value is None:
            scores.append(Decimal("0.0000"))
        else:
            scores.append(ef.confidence_decimal)
    return (sum(scores, Decimal("0")) / Decimal(len(scores))).quantize(Decimal("0.0001"))


def _missing_or_low_confidence_fields(
    fields: dict[str, ExtractedField],
    required_fields: tuple[str, ...],
    threshold: Decimal,
) -> tuple[str, ...]:
    flagged: list[str] = []
    for req in required_fields:
        ef = fields.get(req)
        if ef is None or ef.value is None or ef.confidence_decimal < threshold:
            flagged.append(req)
    return tuple(flagged)


class ExtractionPipeline:
    """FAZ-07 Maliyet kademeli (Tier 0 -> 1 -> 2 -> 3 -> 4) deterministik + opt-in AI çıkarım hattı."""

    def __init__(
        self,
        *,
        cache: ExtractionResultCache | None = None,
        supplier_profiles: SupplierProfileStore | None = None,
        quota_tracker: AiQuotaTracker | None = None,
        circuit_breaker: CircuitBreaker | None = None,
        metrics: ExtractionMetricsCollector | None = None,
        ubl_extractor: UblTrXmlExtractor | None = None,
        pdf_extractor: PdfTextLayerExtractor | None = None,
        local_ocr: PaddleOcrLocalAdapter | None = None,
        external_ai: PaidExternalOcrLlmAdapter | None = None,
        thresholds: TierThresholds | None = None,
        logger: StructuredLogger | None = None,
    ) -> None:
        self.cache = cache or ExtractionResultCache()
        self.supplier_profiles = supplier_profiles or SupplierProfileStore()
        self.quota_tracker = quota_tracker or AiQuotaTracker()
        self.circuit_breaker = circuit_breaker or CircuitBreaker()
        self.metrics = metrics or ExtractionMetricsCollector()
        self.ubl_extractor = ubl_extractor or UblTrXmlExtractor()
        self.pdf_extractor = pdf_extractor or PdfTextLayerExtractor()
        self.local_ocr = local_ocr or PaddleOcrLocalAdapter()
        self.external_ai = external_ai or PaidExternalOcrLlmAdapter()
        self.thresholds = thresholds or TierThresholds()
        self.logger = logger or StructuredLogger(service="ledgera-worker")

    def process(
        self,
        *,
        tenant_id: str,
        company_id: str,
        document_id: str,
        correlation_id: str,
        mime_type: str,
        file_bytes: bytes,
        company_tax_number: str | None = None,
        pages: tuple[PagePayload, ...] = (),
        content_hash: str | None = None,
    ) -> ExtractionResult:
        t_start = time.monotonic()
        sha = content_hash or hashlib.sha256(file_bytes).hexdigest()

        # Kademe 0: Sonuç Önbelleği (tenant + içerik hash + extractor sürümü + prompt sürümü)
        cache_key = CacheKey(
            tenant_id=tenant_id,
            content_hash=sha,
            extractor_version=EXTRACTOR_PIPELINE_VERSION,
            prompt_version=PROMPT_VERSION,
        )
        cached = self.cache.get(cache_key)
        if cached is not None:
            elapsed_ms = max(1, int((time.monotonic() - t_start) * 1000))
            cached_result = ExtractionResult(
                document_id=document_id,
                tenant_id=tenant_id,
                company_id=company_id,
                correlation_id=correlation_id,
                content_hash=sha,
                extractor_version=EXTRACTOR_PIPELINE_VERSION,
                prompt_version=PROMPT_VERSION,
                document_category=cached.document_category,
                category_confidence=cached.category_confidence,
                invoice_direction=cached.invoice_direction,
                matched_company_tax_number=cached.matched_company_tax_number,
                selected_tier=0,
                overall_confidence=cached.overall_confidence,
                needs_human_review=cached.needs_human_review,
                review_reasons=cached.review_reasons,
                fields=cached.fields,
                tier_history=(
                    TierDecision(
                        tier=0,
                        extractor="result_cache",
                        attempted=True,
                        exited_here=True,
                        threshold="1.0000",
                        observed_confidence=cached.overall_confidence,
                        reason_code="CACHE_HIT_SKIPPED_PAID_CALLS",
                        duration_ms=elapsed_ms,
                    ),
                ),
                cost_metrics=CostMetrics(
                    ai_call_count=0,
                    input_tokens=0,
                    output_tokens=0,
                    estimated_cost_usd="0.000000",
                    cache_hit=True,
                    fallback_used=False,
                    circuit_breaker_state=self.circuit_breaker.state,
                    pages_sent_external=0,
                    fields_sent_external=(),
                ),
                duration_ms=elapsed_ms,
                document_status=cached.document_status,
            )
            self.metrics.record_extraction(cached_result)
            self.logger.info(
                "Kademe 0 önbellek isabeti; belge yeniden ücretli işlenmedi",
                {
                    "correlationId": correlation_id,
                    "tenantId": tenant_id,
                    "companyId": company_id,
                    "documentId": document_id,
                    "tier": 0,
                    "cacheHit": True,
                    "aiCallCount": 0,
                    "estimatedCostUsd": "0.000000",
                    "durationMs": elapsed_ms,
                },
            )
            return cached_result

        ctx = ExtractionContext(
            tenant_id=tenant_id,
            company_id=company_id,
            document_id=document_id,
            correlation_id=correlation_id,
            content_hash=sha,
            mime_type=mime_type,
            file_bytes=file_bytes,
            company_tax_number=company_tax_number,
            pages=pages,
        )

        tier_history: list[TierDecision] = [
            TierDecision(
                tier=0,
                extractor="result_cache",
                attempted=True,
                exited_here=False,
                threshold="1.0000",
                observed_confidence="0.0000",
                reason_code="CACHE_MISS",
                duration_ms=0,
            )
        ]

        fields: dict[str, ExtractedField] = {}
        category_hint: str | None = None
        selected_tier = 1
        review_reasons: list[str] = []
        raw_text_for_classification = "\n".join(p.text_hint or "" for p in pages)
        ai_call_count = 0
        input_tokens = 0
        output_tokens = 0
        estimated_cost = Decimal("0.000000")
        fallback_used = False
        pages_sent_external = 0
        fields_sent_external: tuple[str, ...] = ()
        quota_hold = False
        exited = False

        # Kademe 1: UBL-TR XML
        if self.ubl_extractor.supports(mime_type, file_bytes):
            t1 = time.monotonic()
            draft1 = self.ubl_extractor.extract(ctx)
            fields.update(draft1.fields)
            category_hint = draft1.document_category_hint
            d1_ms = max(1, int((time.monotonic() - t1) * 1000))
            if category_hint == "DESPATCH_ADVICE":
                obs = Decimal("1.0000")
                reconciled_ok = True
            else:
                obs = _compute_overall_confidence(fields, CORE_INVOICE_FIELDS)
                reconciled_ok, _ = reconcile_monetary_fields(fields)

            if obs >= self.thresholds.tier1_ubl and reconciled_ok:
                selected_tier = 1
                exited = True
                tier_history.append(
                    TierDecision(
                        tier=1,
                        extractor=draft1.extractor_name,
                        attempted=True,
                        exited_here=True,
                        threshold=format_confidence(self.thresholds.tier1_ubl),
                        observed_confidence=format_confidence(obs),
                        reason_code="UBL_DETERMINISTIC_COMPLETE",
                        duration_ms=d1_ms,
                    )
                )
            else:
                tier_history.append(
                    TierDecision(
                        tier=1,
                        extractor=draft1.extractor_name,
                        attempted=True,
                        exited_here=False,
                        threshold=format_confidence(self.thresholds.tier1_ubl),
                        observed_confidence=format_confidence(obs),
                        reason_code="UBL_INCOMPLETE_OR_RECONCILIATION_MISMATCH",
                        duration_ms=d1_ms,
                    )
                )

        # Kademe 2: PDF metin katmanı veya gömülü XML
        if not exited and self.pdf_extractor.supports(mime_type, file_bytes):
            t2 = time.monotonic()
            draft2 = self.pdf_extractor.extract(ctx)
            for k, v in draft2.fields.items():
                fields.setdefault(k, v)
            if draft2.document_category_hint:
                category_hint = draft2.document_category_hint
            d2_ms = max(1, int((time.monotonic() - t2) * 1000))

            # Tedarikçi profilini Kademe 2'den sonra uygula
            sup_vkn_val = fields["supplierTaxNumber"].value if "supplierTaxNumber" in fields else None
            profile = self.supplier_profiles.find(tenant_id, company_id, sup_vkn_val)
            fields, _ = apply_supplier_profile_hints(fields=fields, profile=profile)

            req_fields = (
                CORE_RECEIPT_FIELDS if category_hint == "RETAIL_RECEIPT" else CORE_INVOICE_FIELDS
            )
            obs2 = _compute_overall_confidence(fields, req_fields)
            rec2_ok, _ = reconcile_monetary_fields(fields)
            if category_hint == "DESPATCH_ADVICE":
                obs2 = Decimal("0.9900")
                rec2_ok = True

            if obs2 >= self.thresholds.tier2_pdf_text and rec2_ok:
                selected_tier = 2
                exited = True
                tier_history.append(
                    TierDecision(
                        tier=2,
                        extractor=draft2.extractor_name,
                        attempted=True,
                        exited_here=True,
                        threshold=format_confidence(self.thresholds.tier2_pdf_text),
                        observed_confidence=format_confidence(obs2),
                        reason_code="PDF_TEXT_OR_EMBEDDED_XML_SUFFICIENT",
                        duration_ms=d2_ms,
                    )
                )
            else:
                tier_history.append(
                    TierDecision(
                        tier=2,
                        extractor=draft2.extractor_name,
                        attempted=True,
                        exited_here=False,
                        threshold=format_confidence(self.thresholds.tier2_pdf_text),
                        observed_confidence=format_confidence(obs2),
                        reason_code="PDF_TEXT_BELOW_THRESHOLD_ESCALATE_LOCAL_OCR",
                        duration_ms=d2_ms,
                    )
                )

        # Kademe 3: Yerel OCR (PaddleOCR) + görsel ön işleme + tedarikçi profili ipucu
        if not exited and self.local_ocr.supports(mime_type, file_bytes):
            t3 = time.monotonic()
            draft3 = self.local_ocr.extract(ctx)
            for k, v in draft3.fields.items():
                if k not in fields or v.confidence_decimal > fields[k].confidence_decimal:
                    fields[k] = v
            if draft3.prompt_injection_detected:
                review_reasons.append("PROMPT_INJECTION_DETECTED_IN_DOCUMENT")

            sup_vkn_val = fields["supplierTaxNumber"].value if "supplierTaxNumber" in fields else None
            profile = self.supplier_profiles.find(tenant_id, company_id, sup_vkn_val)
            fields, applied_hints = apply_supplier_profile_hints(fields=fields, profile=profile)
            if profile and profile.default_document_category and not category_hint:
                category_hint = profile.default_document_category

            is_receipt_like = mime_type.startswith("image/") and "buyerTaxNumber" not in fields
            req_fields = CORE_RECEIPT_FIELDS if is_receipt_like else CORE_INVOICE_FIELDS
            obs3 = _compute_overall_confidence(fields, req_fields)
            rec3_ok, _ = reconcile_monetary_fields(fields)
            low_fields = _missing_or_low_confidence_fields(
                fields, req_fields, self.thresholds.field_min_confidence
            )
            d3_ms = max(1, int((time.monotonic() - t3) * 1000))

            if obs3 >= self.thresholds.tier3_local_ocr and rec3_ok and not low_fields:
                selected_tier = 3
                exited = True
                tier_history.append(
                    TierDecision(
                        tier=3,
                        extractor=draft3.extractor_name,
                        attempted=True,
                        exited_here=True,
                        threshold=format_confidence(self.thresholds.tier3_local_ocr),
                        observed_confidence=format_confidence(obs3),
                        reason_code=(
                            "LOCAL_OCR_WITH_SUPPLIER_PROFILE_SUFFICIENT"
                            if applied_hints
                            else "LOCAL_OCR_SUFFICIENT"
                        ),
                        duration_ms=d3_ms,
                    )
                )
            else:
                selected_tier = 3
                tier_history.append(
                    TierDecision(
                        tier=3,
                        extractor=draft3.extractor_name,
                        attempted=True,
                        exited_here=False,
                        threshold=format_confidence(self.thresholds.tier3_local_ocr),
                        observed_confidence=format_confidence(obs3),
                        reason_code="LOCAL_OCR_BELOW_THRESHOLD_CHECK_TIER4",
                        duration_ms=d3_ms,
                    )
                )

                # Kademe 4: Ücretli OCR / LLM-Vision (YALNIZCA eksik/düşük güvenli alanlar + kota + devre kesici)
                t4 = time.monotonic()
                target_fields = low_fields or ("payableAmount", "taxAmount")
                est_call_cost = Decimal("0.015000")
                quota_dec = self.quota_tracker.check_before_external_call(
                    tenant_id=tenant_id,
                    company_id=company_id,
                    estimated_cost_usd=est_call_cost,
                )

                if not quota_dec.allowed:
                    fallback_used = True
                    if quota_dec.reason_code in (
                        "AI_QUOTA_EXCEEDED",
                        "AI_BUDGET_EXCEEDED",
                        "PER_DOCUMENT_COST_CAP_EXCEEDED",
                    ):
                        quota_hold = True
                    review_reasons.append(f"TIER4_BLOCKED_{quota_dec.reason_code}")
                    tier_history.append(
                        TierDecision(
                            tier=4,
                            extractor=self.external_ai.name,
                            attempted=False,
                            exited_here=False,
                            threshold=format_confidence(self.thresholds.tier4_external_ai),
                            observed_confidence=format_confidence(obs3),
                            reason_code=quota_dec.reason_code,
                            duration_ms=0,
                        )
                    )
                elif not self.circuit_breaker.allow_request():
                    fallback_used = True
                    review_reasons.append("TIER4_CIRCUIT_BREAKER_OPEN_FALLBACK_LOCAL")
                    tier_history.append(
                        TierDecision(
                            tier=4,
                            extractor=self.external_ai.name,
                            attempted=False,
                            exited_here=False,
                            threshold=format_confidence(self.thresholds.tier4_external_ai),
                            observed_confidence=format_confidence(obs3),
                            reason_code="CIRCUIT_BREAKER_OPEN_FALLBACK_LOCAL_OCR",
                            duration_ms=0,
                        )
                    )
                else:
                    ext_ctx = ExtractionContext(
                        tenant_id=tenant_id,
                        company_id=company_id,
                        document_id=document_id,
                        correlation_id=correlation_id,
                        content_hash=sha,
                        mime_type=mime_type,
                        file_bytes=file_bytes,
                        company_tax_number=company_tax_number,
                        pages=pages,
                        target_fields=target_fields,
                        prior_failure_reasons=("LOCAL_OCR_LOW_CONFIDENCE",),
                    )
                    try:
                        draft4 = self.external_ai.extract(ext_ctx)
                        self.circuit_breaker.record_success()
                        ai_call_count += 1
                        input_tokens += draft4.input_tokens
                        output_tokens += draft4.output_tokens
                        call_cost = Decimal(draft4.estimated_cost_usd)
                        estimated_cost += call_cost
                        pages_sent_external = draft4.pages_processed
                        fields_sent_external = draft4.fields_requested
                        self.quota_tracker.record_consumption(
                            tenant_id=tenant_id,
                            company_id=company_id,
                            actual_cost_usd=call_cost,
                        )
                        for k, v in draft4.fields.items():
                            if k not in fields or v.confidence_decimal >= fields[k].confidence_decimal:
                                fields[k] = v
                        if draft4.prompt_injection_detected:
                            review_reasons.append("PROMPT_INJECTION_ISOLATED_AT_TIER4")

                        obs4 = _compute_overall_confidence(fields, req_fields)
                        d4_ms = max(1, int((time.monotonic() - t4) * 1000))
                        selected_tier = 4
                        tier_history.append(
                            TierDecision(
                                tier=4,
                                extractor=draft4.extractor_name,
                                attempted=True,
                                exited_here=True,
                                threshold=format_confidence(self.thresholds.tier4_external_ai),
                                observed_confidence=format_confidence(obs4),
                                reason_code="EXTERNAL_AI_TARGETED_FIELDS_COMPLETED",
                                duration_ms=d4_ms,
                            )
                        )
                    except (TransientProviderError, ProviderPolicyViolationError) as exc:
                        self.circuit_breaker.record_failure()
                        fallback_used = True
                        err_code = (
                            "PROVIDER_POLICY_VIOLATION"
                            if isinstance(exc, ProviderPolicyViolationError)
                            else "EXTERNAL_PROVIDER_OUTAGE_FALLBACK_LOCAL"
                        )
                        review_reasons.append(err_code)
                        d4_ms = max(1, int((time.monotonic() - t4) * 1000))
                        tier_history.append(
                            TierDecision(
                                tier=4,
                                extractor=self.external_ai.name,
                                attempted=True,
                                exited_here=False,
                                threshold=format_confidence(self.thresholds.tier4_external_ai),
                                observed_confidence=format_confidence(obs3),
                                reason_code=err_code,
                                duration_ms=d4_ms,
                            )
                        )

        # Ayrı Adım: Belge Türü Sınıflandırma
        sup_vkn_final = fields["supplierTaxNumber"].value if "supplierTaxNumber" in fields else None
        final_profile = self.supplier_profiles.find(tenant_id, company_id, sup_vkn_final)
        classification = classify_document(
            mime_type=mime_type,
            raw_text=raw_text_for_classification,
            fields=fields,
            category_hint=category_hint,
            supplier_hint_category=(
                final_profile.default_document_category if final_profile else None
            ),
        )

        # Ayrı Adım: Fatura Yönü ve Aktif Firma VKN Eşleştirme
        direction = match_invoice_direction(
            company_tax_number=company_tax_number,
            document_category=classification.category,
            fields=fields,
        )
        if direction.needs_human_review:
            review_reasons.append(direction.reason_code)

        # Deterministik Mutabakat ve Güven Eşiği Kontrolü
        if direction.resolved_category != "DESPATCH_ADVICE":
            reconciled_ok, rec_reasons = reconcile_monetary_fields(fields)
            if not reconciled_ok:
                review_reasons.extend(rec_reasons)
            req_fields_final = (
                CORE_RECEIPT_FIELDS
                if direction.resolved_category == "RETAIL_RECEIPT"
                else CORE_INVOICE_FIELDS
            )
            overall_conf = _compute_overall_confidence(fields, req_fields_final)
            still_low = _missing_or_low_confidence_fields(
                fields, req_fields_final, self.thresholds.field_min_confidence
            )
            if still_low:
                review_reasons.append(f"LOW_CONFIDENCE_FIELDS:{','.join(still_low)}")
        else:
            overall_conf = Decimal("1.0000")

        dedup_reasons = tuple(dict.fromkeys(review_reasons))
        needs_human_review = len(dedup_reasons) > 0
        if quota_hold:
            doc_status = "QUOTA_HOLD"
        elif needs_human_review:
            doc_status = "NEEDS_HUMAN_REVIEW"
        else:
            doc_status = "EXTRACTED_DRAFT"

        elapsed_total_ms = max(1, int((time.monotonic() - t_start) * 1000))

        result = ExtractionResult(
            document_id=document_id,
            tenant_id=tenant_id,
            company_id=company_id,
            correlation_id=correlation_id,
            content_hash=sha,
            extractor_version=EXTRACTOR_PIPELINE_VERSION,
            prompt_version=PROMPT_VERSION,
            document_category=direction.resolved_category,
            category_confidence=classification.confidence,
            invoice_direction=direction.invoice_direction,
            matched_company_tax_number=direction.matched_company_tax_number,
            selected_tier=selected_tier,
            overall_confidence=format_confidence(overall_conf),
            needs_human_review=needs_human_review,
            review_reasons=dedup_reasons,
            fields=fields,
            tier_history=tuple(tier_history),
            cost_metrics=CostMetrics(
                ai_call_count=ai_call_count,
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                estimated_cost_usd=format(estimated_cost, "f"),
                cache_hit=False,
                fallback_used=fallback_used,
                circuit_breaker_state=self.circuit_breaker.state,
                pages_sent_external=pages_sent_external,
                fields_sent_external=fields_sent_external,
            ),
            duration_ms=elapsed_total_ms,
            requires_human_approval=True,
            document_status=doc_status,
        )

        # Katı şema doğrulaması (uyumsuz çıktı üretimden önce reddedilir)
        validate_extraction_result(result)

        # Yalnızca kota bekletmesi / geçici kesinti olmayan sonuçları önbelleğe yaz
        if not quota_hold and not fallback_used:
            self.cache.put(cache_key, result)

        self.metrics.record_extraction(result)
        self.logger.info(
            "Belge kademeli çıkarımı tamamlandı",
            {
                "correlationId": correlation_id,
                "tenantId": tenant_id,
                "companyId": company_id,
                "documentId": document_id,
                "tier": selected_tier,
                "cacheHit": False,
                "aiCallCount": ai_call_count,
                "aiInputUnits": input_tokens,
                "aiOutputUnits": output_tokens,
                "estimatedCostUsd": format(estimated_cost, "f"),
                "fallbackUsed": fallback_used,
                "circuitState": self.circuit_breaker.state,
                "status": doc_status,
                "durationMs": elapsed_total_ms,
            },
        )
        return result
