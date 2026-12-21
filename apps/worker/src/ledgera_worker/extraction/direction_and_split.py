"""Ayrı görevler: Fatura yönü + firma VKN eşleştirme ve çok belgeli PDF bölme (FAZ-07)."""

from __future__ import annotations

from dataclasses import dataclass

from ledgera_worker.extraction.interfaces import PagePayload
from ledgera_worker.extraction.pdf_text_extractor import DOC_NO_RE, extract_pdf_text_pages
from ledgera_worker.extraction.schema import ExtractedField


@dataclass(frozen=True)
class DirectionMatchResult:
    invoice_direction: str
    resolved_category: str
    matched_company_tax_number: str | None
    needs_human_review: bool
    reason_code: str


def match_invoice_direction(
    *,
    company_tax_number: str | None,
    document_category: str,
    fields: dict[str, ExtractedField],
) -> DirectionMatchResult:
    """Aktif firma VKN'si ile satıcı/alıcı VKN'sini deterministik eşleştirerek fatura yönünü belirler."""
    if document_category == "DESPATCH_ADVICE":
        return DirectionMatchResult(
            invoice_direction="NON_ACCOUNTING",
            resolved_category="DESPATCH_ADVICE",
            matched_company_tax_number=company_tax_number,
            needs_human_review=False,
            reason_code="DESPATCH_ADVICE_NO_ACCOUNTING_ENTRY",
        )

    sup_vkn = fields.get("supplierTaxNumber").value if fields.get("supplierTaxNumber") else None
    buy_vkn = fields.get("buyerTaxNumber").value if fields.get("buyerTaxNumber") else None

    if not company_tax_number:
        return DirectionMatchResult(
            invoice_direction="UNKNOWN",
            resolved_category=document_category,
            matched_company_tax_number=None,
            needs_human_review=True,
            reason_code="COMPANY_TAX_NUMBER_MISSING",
        )

    if sup_vkn == company_tax_number and buy_vkn == company_tax_number:
        return DirectionMatchResult(
            invoice_direction="AMBIGUOUS",
            resolved_category=document_category,
            matched_company_tax_number=company_tax_number,
            needs_human_review=True,
            reason_code="SELF_INVOICE_BOTH_PARTIES_MATCH_COMPANY",
        )

    if sup_vkn == company_tax_number:
        resolved = "RETURN_INVOICE" if document_category == "RETURN_INVOICE" else "SALES_INVOICE"
        return DirectionMatchResult(
            invoice_direction="SALES",
            resolved_category=resolved,
            matched_company_tax_number=company_tax_number,
            needs_human_review=False,
            reason_code="SUPPLIER_VKN_MATCHES_COMPANY",
        )

    if buy_vkn == company_tax_number:
        resolved = "RETURN_INVOICE" if document_category == "RETURN_INVOICE" else "PURCHASE_INVOICE"
        return DirectionMatchResult(
            invoice_direction="PURCHASE",
            resolved_category=resolved,
            matched_company_tax_number=company_tax_number,
            needs_human_review=False,
            reason_code="BUYER_VKN_MATCHES_COMPANY",
        )

    if document_category == "RETAIL_RECEIPT" and sup_vkn and sup_vkn != company_tax_number:
        # Perakende yazar kasa fişlerinde alıcı VKN bulunmayabilir; alış gider fişi olarak taslaklanır
        return DirectionMatchResult(
            invoice_direction="PURCHASE",
            resolved_category="RETAIL_RECEIPT",
            matched_company_tax_number=company_tax_number,
            needs_human_review=False,
            reason_code="RETAIL_RECEIPT_EXTERNAL_SUPPLIER",
        )

    return DirectionMatchResult(
        invoice_direction="UNKNOWN",
        resolved_category=document_category,
        matched_company_tax_number=None,
        needs_human_review=True,
        reason_code="COMPANY_VKN_NOT_FOUND_ON_DOCUMENT",
    )


@dataclass(frozen=True)
class PdfSplitPlanSegment:
    segment_index: int
    start_page: int
    end_page: int
    detected_document_number: str | None
    reason: str


@dataclass(frozen=True)
class PdfSplitTaskResult:
    parent_document_id: str
    total_pages: int
    segments: tuple[PdfSplitPlanSegment, ...]
    needs_manual_split_review: bool


def split_multi_doc_pdf(
    *,
    parent_document_id: str,
    pdf_bytes: bytes,
    pages: tuple[PagePayload, ...] = (),
    explicit_ranges: list[tuple[int, int]] | None = None,
    max_pages_per_child: int = 25,
    max_total_pages: int = 100,
) -> PdfSplitTaskResult:
    """Çok belgeli PDF'i belge numarası/başlık sınırlarına veya açık aralıklara göre alt görevlere böler."""
    if explicit_ranges:
        segments: list[PdfSplitPlanSegment] = []
        total = max(end for _, end in explicit_ranges)
        if total > max_total_pages:
            raise ValueError(f"Toplam sayfa sayısı sınırı aşıldı: {total} > {max_total_pages}")
        for idx, (start_p, end_p) in enumerate(sorted(explicit_ranges), start=1):
            if start_p < 1 or end_p < start_p:
                raise ValueError("Geçersiz sayfa aralığı.")
            if (end_p - start_p + 1) > max_pages_per_child:
                raise ValueError(f"Alt belge sayfa sınırı aşıldı ({max_pages_per_child}).")
            segments.append(
                PdfSplitPlanSegment(
                    segment_index=idx,
                    start_page=start_p,
                    end_page=end_p,
                    detected_document_number=None,
                    reason="EXPLICIT_USER_RANGE",
                )
            )
        return PdfSplitTaskResult(
            parent_document_id=parent_document_id,
            total_pages=total,
            segments=tuple(segments),
            needs_manual_split_review=False,
        )

    page_texts: list[tuple[int, str]]
    if pages:
        page_texts = [(p.page_number, p.text_hint or "") for p in pages]
    else:
        page_texts = extract_pdf_text_pages(pdf_bytes)

    if not page_texts:
        return PdfSplitTaskResult(
            parent_document_id=parent_document_id,
            total_pages=1,
            segments=(
                PdfSplitPlanSegment(
                    segment_index=1,
                    start_page=1,
                    end_page=1,
                    detected_document_number=None,
                    reason="NO_TEXT_LAYER_MANUAL_REVIEW",
                ),
            ),
            needs_manual_split_review=True,
        )

    if len(page_texts) > max_total_pages:
        raise ValueError(f"Toplam sayfa sayısı sınırı aşıldı: {len(page_texts)} > {max_total_pages}")

    segments = []
    cur_start = page_texts[0][0]
    cur_doc_no: str | None = None
    needs_review = False

    for idx, (page_no, text) in enumerate(page_texts):
        match = DOC_NO_RE.search(text)
        found_no = match.group(1).strip().upper() if match else None
        if idx == 0:
            cur_doc_no = found_no
            continue

        # Yeni farklı belge numarası tespit edildiğinde veya alt sayfa sınırı dolduğunda böl
        span_so_far = page_no - cur_start
        if (found_no and cur_doc_no and found_no != cur_doc_no) or span_so_far >= max_pages_per_child:
            segments.append(
                PdfSplitPlanSegment(
                    segment_index=len(segments) + 1,
                    start_page=cur_start,
                    end_page=page_no - 1,
                    detected_document_number=cur_doc_no,
                    reason="DOCUMENT_NUMBER_BOUNDARY" if found_no != cur_doc_no else "CHILD_PAGE_LIMIT",
                )
            )
            cur_start = page_no
            cur_doc_no = found_no
        elif found_no and cur_doc_no is None:
            cur_doc_no = found_no
        elif found_no is None:
            needs_review = True

    segments.append(
        PdfSplitPlanSegment(
            segment_index=len(segments) + 1,
            start_page=cur_start,
            end_page=page_texts[-1][0],
            detected_document_number=cur_doc_no,
            reason="FINAL_SEGMENT",
        )
    )

    return PdfSplitTaskResult(
        parent_document_id=parent_document_id,
        total_pages=len(page_texts),
        segments=tuple(segments),
        needs_manual_split_review=needs_review and len(segments) == 1,
    )
