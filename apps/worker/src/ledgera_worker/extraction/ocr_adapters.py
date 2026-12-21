"""Kademe 3 (Yerel PaddleOCR adaptörü) ve Kademe 4 (Ücretli Azure DI / LLM-Vision adaptörleri)."""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal
import re
from typing import Callable

from ledgera_worker.extraction.interfaces import (
    ExternalProviderPolicy,
    ExtractionContext,
    PagePayload,
    RawExtractionDraft,
    TransientProviderError,
)
from ledgera_worker.extraction.pdf_text_extractor import parse_turkish_document_text
from ledgera_worker.extraction.preprocessor import (
    ImagePreprocessPolicy,
    preprocess_page_image,
    select_minimal_pages_for_external_call,
)
from ledgera_worker.extraction.prompts import (
    build_minimal_extraction_prompt,
    detect_prompt_injection,
)
from ledgera_worker.extraction.schema import ExtractedField, FieldSource


@dataclass(frozen=True)
class LocalOcrBox:
    text: str
    confidence: str
    bbox: tuple[int, int, int, int]
    page: int


LocalOcrEngineFn = Callable[[PagePayload], list[LocalOcrBox]]


def default_local_ocr_engine(page: PagePayload) -> list[LocalOcrBox]:
    """Yerel OCR portu için deterministik/test-dostu varsayılan tarayıcı (dış ağ çağrısı yapmaz)."""
    text = page.text_hint or ""
    if not text and page.image_bytes:
        # Sentetik görsel/PDF testlerinde gömülü tEXt veya ASCII OCR metin ipucu (varsa)
        marker = b"LEDGERA_OCR_TEXT:"
        idx = page.image_bytes.find(marker)
        if idx != -1:
            tail = page.image_bytes[idx + len(marker) :]
            end = tail.find(b"\x00")
            raw_str = tail[:end] if end != -1 else tail[:1024]
            text = raw_str.decode("utf-8", errors="ignore")
    if not text.strip():
        return []
    boxes: list[LocalOcrBox] = []
    for line_idx, line in enumerate(text.splitlines()):
        stripped = line.strip()
        if not stripped:
            continue
        conf = "0.8700"
        if "[LOW_CONF]" in stripped:
            conf = "0.6200"
            stripped = stripped.replace("[LOW_CONF]", "").strip()
        elif "[BLUR]" in stripped:
            conf = "0.5500"
            stripped = stripped.replace("[BLUR]", "").strip()
        boxes.append(
            LocalOcrBox(
                text=stripped,
                confidence=conf,
                bbox=(40, 40 + line_idx * 36, 920, 72 + line_idx * 36),
                page=page.page_number,
            )
        )
    return boxes


class PaddleOcrLocalAdapter:
    """Kademe 3: Yerel PaddleOCR + görsel ön işleme + kural tabanlı alan çıkarımı ($0 API maliyeti)."""

    name = "paddleocr_local"
    tier = 3

    def __init__(
        self,
        *,
        engine_fn: LocalOcrEngineFn | None = None,
        preprocess_policy: ImagePreprocessPolicy | None = None,
    ) -> None:
        self._engine_fn = engine_fn or default_local_ocr_engine
        self._policy = preprocess_policy or ImagePreprocessPolicy()

    def supports(self, mime_type: str, file_bytes: bytes) -> bool:
        return mime_type in (
            "application/pdf",
            "image/png",
            "image/jpeg",
            "image/webp",
            "image/tiff",
        )

    def extract(self, ctx: ExtractionContext) -> RawExtractionDraft:
        pages = ctx.pages or (
            PagePayload(page_number=1, image_bytes=ctx.file_bytes),
        )
        merged: dict[str, ExtractedField] = {}
        refs: list[str] = []
        warnings: list[str] = []
        injection_flag = False

        for raw_page in pages:
            norm_page, report = preprocess_page_image(raw_page, self._policy)
            boxes = self._engine_fn(norm_page)
            if not boxes:
                warnings.append(f"LOCAL_OCR_EMPTY_PAGE_{norm_page.page_number}")
                continue

            combined_text = "\n".join(b.text for b in boxes)
            if detect_prompt_injection(combined_text):
                injection_flag = True
                warnings.append("PROMPT_INJECTION_CONTENT_DETECTED_IN_OCR")

            # Sayfa bazlı minimum kutu güvenini referans al
            box_confs = [Decimal(b.confidence) for b in boxes]
            min_conf = min(box_confs) if box_confs else Decimal("0.5000")
            base_conf = format(min_conf, "f")

            parsed = parse_turkish_document_text(
                combined_text,
                page=norm_page.page_number,
                extractor_name=self.name,
                tier=self.tier,
                base_confidence=base_conf,
            )
            for k, v in parsed.items():
                # Bbox ve güven skorunu ilgili değeri (noktalı veya TR virgüllü) tam sayı/kelime sınırıyla içeren kutudan ata
                val_patterns: list[re.Pattern[str]] = []
                if v.value:
                    for cand in (v.value, v.value.replace(".", ",")):
                        val_patterns.append(
                            re.compile(rf"(?<![0-9A-Za-z.,]){re.escape(cand)}(?![0-9A-Za-z.,])")
                        )
                matched_box = next(
                    (b for b in boxes if any(pat.search(b.text) for pat in val_patterns)),
                    None,
                )
                eff_conf = matched_box.confidence if matched_box else base_conf
                eff_bbox = matched_box.bbox if matched_box else boxes[0].bbox
                merged[k] = ExtractedField(
                    value=v.value,
                    confidence=eff_conf,
                    extractor=self.name,
                    tier=self.tier,
                    source=FieldSource(
                        page=norm_page.page_number,
                        bbox=eff_bbox,
                        xpath=None,
                        raw_text_ref=f"ocr:p{norm_page.page_number}:dpi{report.effective_dpi}",
                    ),
                    verified_by_rule=v.verified_by_rule,
                )
            refs.append(f"local_ocr:p{norm_page.page_number}")

        return RawExtractionDraft(
            extractor_name=self.name,
            tier=self.tier,
            fields=merged,
            raw_text_snippet_refs=tuple(refs),
            warnings=tuple(warnings),
            pages_processed=len(pages),
            prompt_injection_detected=injection_flag,
        )


ExternalProviderCallable = Callable[
    [tuple[PagePayload, ...], tuple[str, ...], str],
    dict[str, tuple[str | None, str, int | None]],
]


class PaidExternalOcrLlmAdapter:
    """Kademe 4: Yalnızca eşik altı alan/sayfalar için veri-minimized, tavanlı ücretli OCR/LLM adaptörü.

    Test ve geliştirme ortamlarında gerçek ücretli API çağrısı yapmaz (ai-cost.md / testing.md);
    sahte/mock sağlayıcı fonksiyonu üzerinden deterministik doğrulama ve maliyet sayımı sunar.
    """

    tier = 4

    def __init__(
        self,
        *,
        name: str = "azure_di_llm_fallback",
        policy: ExternalProviderPolicy | None = None,
        preprocess_policy: ImagePreprocessPolicy | None = None,
        provider_fn: ExternalProviderCallable | None = None,
        price_per_page_usd: Decimal = Decimal("0.010000"),
        price_per_1k_input_tokens_usd: Decimal = Decimal("0.001500"),
        price_per_1k_output_tokens_usd: Decimal = Decimal("0.006000"),
        simulate_outage: bool = False,
    ) -> None:
        self.name = name
        self.policy = policy or ExternalProviderPolicy(
            provider_name=name,
            data_region="tr-istanbul",
            training_disabled=True,
            zero_data_retention=True,
            max_pages_per_call=3,
            max_input_tokens=2000,
            max_output_tokens=512,
            temperature="0.0",
        )
        self._preprocess_policy = preprocess_policy or ImagePreprocessPolicy()
        self._provider_fn = provider_fn
        self._price_per_page = price_per_page_usd
        self._price_in_1k = price_per_1k_input_tokens_usd
        self._price_out_1k = price_per_1k_output_tokens_usd
        self.simulate_outage = simulate_outage
        self.call_log: list[dict[str, object]] = []

    def supports(self, mime_type: str, file_bytes: bytes) -> bool:
        return mime_type in (
            "application/pdf",
            "image/png",
            "image/jpeg",
            "image/webp",
            "image/tiff",
        )

    def extract(self, ctx: ExtractionContext) -> RawExtractionDraft:
        # 1. Eğitim ve veri saklama kapalı + bölge uyumu zorunlu kontrolü
        self.policy.assert_compliant()

        if self.simulate_outage:
            raise TransientProviderError(f"{self.name}: harici sağlayıcı erişilemiyor (timeout/503).")

        # 2. Veri minimizasyonu: yalnızca gereken alanlar ve işaretli/limitli sayfalar
        requested_fields = ctx.target_fields or ("payableAmount", "taxAmount", "issueDate")
        all_pages = ctx.pages or (PagePayload(page_number=1, image_bytes=ctx.file_bytes),)
        flagged_pages = {p.page_number for p in all_pages if p.text_hint and "[LOW_CONF]" in p.text_hint}
        minimal_pages = select_minimal_pages_for_external_call(
            all_pages, flagged_pages, self._preprocess_policy
        )

        # Sayfa ön işleme tavanı
        preprocessed_pages: list[PagePayload] = []
        for p in minimal_pages[: self.policy.max_pages_per_call]:
            np, _ = preprocess_page_image(p, self._preprocess_policy)
            preprocessed_pages.append(np)

        excerpt = "\n".join(
            f"[PAGE {p.page_number}] {p.text_hint or ''}" for p in preprocessed_pages
        ).strip()
        prompt = build_minimal_extraction_prompt(
            requested_fields=requested_fields,
            untrusted_ocr_excerpt=excerpt,
            prior_failure_reasons=ctx.prior_failure_reasons,
            max_input_tokens=self.policy.max_input_tokens,
            max_output_tokens=self.policy.max_output_tokens,
        )

        # 3. Sağlayıcı çağrısı (yalnızca enjekte edilmiş sahte/port sağlayıcı)
        if self._provider_fn is not None:
            raw_map = self._provider_fn(
                tuple(preprocessed_pages), prompt.requested_fields, prompt.user_payload
            )
        else:
            # Varsayılan deterministik sahte çıkarıcı: belge içeriğindeki talimatlara ASLA uymaz,
            # yalnızca güvenilir alan örüntülerini çıkarır.
            parsed_fallback = parse_turkish_document_text(
                excerpt.replace("[LOW_CONF]", "").replace("[BLUR]", ""),
                page=preprocessed_pages[0].page_number if preprocessed_pages else 1,
                extractor_name=self.name,
                tier=self.tier,
                base_confidence="0.9300",
            )
            raw_map = {
                fn: (
                    parsed_fallback[fn].value if fn in parsed_fallback else None,
                    "0.9300" if fn in parsed_fallback else "0.0000",
                    preprocessed_pages[0].page_number if preprocessed_pages else 1,
                )
                for fn in prompt.requested_fields
            }

        # Yalnızca istenen alanları kabul et (şema dışı ekstra alanları reddet)
        fields: dict[str, ExtractedField] = {}
        for field_name in prompt.requested_fields:
            if field_name not in raw_map:
                continue
            val, conf, page_no = raw_map[field_name]
            if val is None:
                continue
            fields[field_name] = ExtractedField(
                value=val,
                confidence=conf,
                extractor=self.name,
                tier=self.tier,
                source=FieldSource(
                    page=page_no,
                    bbox=None,
                    xpath=None,
                    raw_text_ref=f"external:{self.name}:p{page_no or 1}",
                ),
                verified_by_rule=False,
            )

        out_tokens = min(
            self.policy.max_output_tokens,
            max(32, len(fields) * 28),
        )
        in_tokens = prompt.estimated_input_tokens
        pages_count = len(preprocessed_pages)

        cost = (
            self._price_per_page * Decimal(pages_count)
            + (self._price_in_1k * Decimal(in_tokens) / Decimal(1000))
            + (self._price_out_1k * Decimal(out_tokens) / Decimal(1000))
        ).quantize(Decimal("0.000001"))

        # PII / ham belge içeriği olmadan denetim kaydı
        self.call_log.append(
            {
                "documentId": ctx.document_id,
                "tenantId": ctx.tenant_id,
                "pagesSent": pages_count,
                "fieldsRequested": list(prompt.requested_fields),
                "inputTokens": in_tokens,
                "outputTokens": out_tokens,
                "estimatedCostUsd": format(cost, "f"),
                "promptVersion": prompt.prompt_version,
                "temperature": prompt.temperature,
                "maxOutputTokens": prompt.max_output_tokens,
                "trainingDisabled": self.policy.training_disabled,
                "zeroDataRetention": self.policy.zero_data_retention,
            }
        )

        warnings = ("PROMPT_INJECTION_ISOLATED",) if prompt.prompt_injection_detected else ()
        return RawExtractionDraft(
            extractor_name=self.name,
            tier=self.tier,
            fields=fields,
            raw_text_snippet_refs=tuple(f"external:p{p.page_number}" for p in preprocessed_pages),
            warnings=warnings,
            input_tokens=in_tokens,
            output_tokens=out_tokens,
            estimated_cost_usd=format(cost, "f"),
            pages_processed=pages_count,
            fields_requested=prompt.requested_fields,
            prompt_injection_detected=prompt.prompt_injection_detected,
        )
