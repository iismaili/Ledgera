"""Ayrı adım: Deterministik belge türü sınıflandırma (FAZ-07)."""

from __future__ import annotations

from dataclasses import dataclass

from ledgera_worker.extraction.schema import ExtractedField


@dataclass(frozen=True)
class ClassificationResult:
    category: str
    confidence: str
    reason_code: str
    produces_accounting_entry: bool


def classify_document(
    *,
    mime_type: str,
    raw_text: str,
    fields: dict[str, ExtractedField],
    category_hint: str | None = None,
    supplier_hint_category: str | None = None,
) -> ClassificationResult:
    """Belge türünü alan çıkarımından ayrı bir adım olarak sınıflandırır."""
    upper_text = (raw_text or "").upper()
    invoice_type = (
        (fields["invoiceTypeCode"].value or "").upper()
        if "invoiceTypeCode" in fields and fields["invoiceTypeCode"].value
        else ""
    )

    if category_hint == "DESPATCH_ADVICE" or "DESPATCHADVICE" in upper_text or "IRSALIYE" in upper_text or "İRSALİYE" in upper_text:
        return ClassificationResult(
            category="DESPATCH_ADVICE",
            confidence="0.9900",
            reason_code="UBL_OR_TEXT_DESPATCH_ADVICE",
            produces_accounting_entry=False,
        )

    if invoice_type == "IADE" or "IADE FATURA" in upper_text or "İADE FATURA" in upper_text:
        return ClassificationResult(
            category="RETURN_INVOICE",
            confidence="0.9600",
            reason_code="INVOICE_TYPE_RETURN",
            produces_accounting_entry=True,
        )

    if any(
        token in upper_text
        for token in ("PERAKENDE", "YAZARKASA", "ÖKC", "OKC", "FIS NO", "FİŞ NO", "Z RAPORU")
    ) or (mime_type.startswith("image/") and "FATURA" not in upper_text and "buyerTaxNumber" not in fields):
        return ClassificationResult(
            category="RETAIL_RECEIPT",
            confidence="0.9100",
            reason_code="RECEIPT_KEYWORD_OR_IMAGE_SIGNAL",
            produces_accounting_entry=True,
        )

    if "DEKONT" in upper_text or "HAVALE" in upper_text or "EFT" in upper_text:
        return ClassificationResult(
            category="BANK_RECEIPT",
            confidence="0.9000",
            reason_code="BANK_RECEIPT_SIGNAL",
            produces_accounting_entry=True,
        )

    if category_hint in ("SALES_INVOICE", "PURCHASE_INVOICE"):
        return ClassificationResult(
            category=category_hint,
            confidence="0.9800",
            reason_code="EXPLICIT_UBL_OR_EXTRACTOR_HINT",
            produces_accounting_entry=True,
        )

    if "FATURA" in upper_text or "INVOICE" in upper_text or "documentNumber" in fields:
        if supplier_hint_category in ("PURCHASE_INVOICE", "SALES_INVOICE", "RETAIL_RECEIPT"):
            return ClassificationResult(
                category=supplier_hint_category,
                confidence="0.9000",
                reason_code="SUPPLIER_PROFILE_HINT_APPLIED",
                produces_accounting_entry=True,
            )
        return ClassificationResult(
            category="PURCHASE_INVOICE",
            confidence="0.8600",
            reason_code="INVOICE_SIGNAL_DEFAULT_PURCHASE",
            produces_accounting_entry=True,
        )

    return ClassificationResult(
        category="OTHER",
        confidence="0.5000",
        reason_code="UNCLASSIFIED_NEEDS_REVIEW",
        produces_accounting_entry=False,
    )
