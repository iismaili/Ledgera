"""Kademe 2: PDF gömülü XML ve metin katmanı deterministik ayrıştırıcısı ($0 AI/OCR maliyeti)."""

from __future__ import annotations

import re
import zlib
from decimal import Decimal, InvalidOperation

from ledgera_worker.extraction.interfaces import ExtractionContext, RawExtractionDraft
from ledgera_worker.extraction.schema import ExtractedField, FieldSource
from ledgera_worker.extraction.ubl_parser import UblTrXmlExtractor

EMBEDDED_UBL_RE = re.compile(
    rb"<(?:[A-Za-z0-9_]+:)?(?:Invoice|DespatchAdvice)\b.*?</(?:[A-Za-z0-9_]+:)?(?:Invoice|DespatchAdvice)>",
    re.DOTALL,
)
STREAM_RE = re.compile(rb"stream\r?\n(.*?)\r?\nendstream", re.DOTALL)
PDF_LITERAL_TEXT_RE = re.compile(rb"\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*(?:Tj|TJ|')")

DOC_NO_RE = re.compile(
    r"(?:FATURA\s*NO|BELGE\s*NO|FIS\s*NO|FİŞ\s*NO|INVOICE\s*NO)\s*[:#]?\s*([A-Z0-9-]{4,32})",
    re.IGNORECASE,
)
DATE_ISO_RE = re.compile(
    r"(?:TARIH|TARİH|DATE)\s*[:#]?\s*(\d{4}-\d{2}-\d{2})", re.IGNORECASE
)
DATE_TR_RE = re.compile(
    r"(?:TARIH|TARİH|DATE)\s*[:#]?\s*(\d{2})[./-](\d{2})[./-](\d{4})", re.IGNORECASE
)
SUPPLIER_VKN_RE = re.compile(
    r"(?:SATICI\s*VKN|TEDARIKCI\s*VKN|TEDARİKÇİ\s*VKN|VKN)\s*[:#]?\s*(\d{10,11})",
    re.IGNORECASE,
)
BUYER_VKN_RE = re.compile(
    r"(?:ALICI\s*VKN|MUSTERI\s*VKN|MÜŞTERİ\s*VKN|SAYIN\s*VKN)\s*[:#]?\s*(\d{10,11})",
    re.IGNORECASE,
)
SUPPLIER_NAME_RE = re.compile(
    r"(?:SATICI|UNVAN|ÜNVAN|FIRMA)\s*[:#]?\s*([A-ZÇĞİÖŞÜ0-9 .,&()\-]{3,120})",
    re.IGNORECASE,
)
CURRENCY_RE = re.compile(r"(?:PARA\s*BIRIMI|DOVIZ|CURRENCY)\s*[:#]?\s*(TRY|USD|EUR|GBP)", re.IGNORECASE)
MATRAH_RE = re.compile(
    r"(?:MATRAH|ARA\s*TOPLAM|KDV\s*HARIC|KDV\s*HARİÇ|SUBTOTAL)\s*[:#]?\s*([0-9.,]+)",
    re.IGNORECASE,
)
KDV_RE = re.compile(
    r"(?:TOPLAM\s*KDV|HESAPLANAN\s*KDV|KDV\s*(?:TUTARI)?)\s*(?:\(%\d+\))?\s*[:#]?\s*([0-9.,]+)",
    re.IGNORECASE,
)
PAYABLE_RE = re.compile(
    r"(?:ODENECEK\s*TUTAR|ÖDENECEK\s*TUTAR|GENEL\s*TOPLAM|TOPLAM\s*TUTAR|TOTAL)\s*[:#]?\s*([0-9.,]+)",
    re.IGNORECASE,
)
VAT_RATE_RE = re.compile(r"KDV\s*%?\s*(\d{1,2})\b|%\s*(\d{1,2})\s*KDV", re.IGNORECASE)


def normalize_tr_decimal(raw: str) -> str | None:
    cleaned = raw.strip().replace(" ", "")
    if not cleaned:
        return None
    if "," in cleaned and "." in cleaned:
        # 1.250,50 -> 1250.50  veya  1,250.50 -> 1250.50
        if cleaned.rfind(",") > cleaned.rfind("."):
            cleaned = cleaned.replace(".", "").replace(",", ".")
        else:
            cleaned = cleaned.replace(",", "")
    elif "," in cleaned:
        cleaned = cleaned.replace(",", ".")
    try:
        dec = Decimal(cleaned)
    except InvalidOperation:
        return None
    if not dec.is_finite():
        return None
    return format(dec.quantize(Decimal("0.01")), "f")


def extract_pdf_text_pages(pdf_bytes: bytes) -> list[tuple[int, str]]:
    """PDF metin akışlarından (sıkıştırılmamış ve FlateDecode) sayfa bazlı ham metin çıkarır."""
    chunks: list[str] = []

    def _collect_from_buffer(buf: bytes) -> None:
        for match in PDF_LITERAL_TEXT_RE.finditer(buf):
            raw_lit = match.group(1)
            unescaped = (
                raw_lit.replace(rb"\(", b"(")
                .replace(rb"\)", b")")
                .replace(rb"\\", b"\\")
                .replace(rb"\n", b"\n")
            )
            text = unescaped.decode("utf-8", errors="ignore").strip()
            if text:
                chunks.append(text)

    _collect_from_buffer(pdf_bytes)
    for sm in STREAM_RE.finditer(pdf_bytes):
        stream_data = sm.group(1)
        try:
            # Decompression bomb koruması: maksimum 4 MB açılmış metin akışı
            decomp = zlib.decompressobj()
            inflated = decomp.decompress(stream_data, 4 * 1024 * 1024)
            _collect_from_buffer(inflated)
        except zlib.error:
            continue

    if not chunks:
        return []

    # Sayfa ayırıcısı varsa böl, yoksa tek sayfa olarak topla
    full_text = "\n".join(chunks)
    if "---PAGE_BREAK---" in full_text:
        parts = [p.strip() for p in full_text.split("---PAGE_BREAK---") if p.strip()]
        return [(idx + 1, part) for idx, part in enumerate(parts)]
    return [(1, full_text)]


def parse_turkish_document_text(
    text: str,
    *,
    page: int,
    extractor_name: str,
    tier: int,
    base_confidence: str,
) -> dict[str, ExtractedField]:
    """Deterministik regex + Decimal tabanlı Türkçe fatura/fiş metin ayrıştırması."""
    fields: dict[str, ExtractedField] = {}

    def _add(key: str, val: str | None, conf: str, ref_tag: str, verified: bool = False) -> None:
        if not val:
            return
        fields[key] = ExtractedField(
            value=val,
            confidence=conf,
            extractor=extractor_name,
            tier=tier,
            source=FieldSource(
                page=page,
                bbox=None,
                xpath=None,
                raw_text_ref=f"p{page}:{ref_tag}",
            ),
            verified_by_rule=verified,
        )

    if m := DOC_NO_RE.search(text):
        _add("documentNumber", m.group(1).strip().upper(), base_confidence, "doc_no", True)

    if m := DATE_ISO_RE.search(text):
        _add("issueDate", m.group(1), base_confidence, "date_iso", True)
    elif m := DATE_TR_RE.search(text):
        _add("issueDate", f"{m.group(3)}-{m.group(2)}-{m.group(1)}", base_confidence, "date_tr", True)

    if m := SUPPLIER_VKN_RE.search(text):
        _add("supplierTaxNumber", m.group(1), base_confidence, "supplier_vkn", True)

    if m := BUYER_VKN_RE.search(text):
        _add("buyerTaxNumber", m.group(1), base_confidence, "buyer_vkn", True)

    if m := SUPPLIER_NAME_RE.search(text):
        clean_name = m.group(1).splitlines()[0].strip()
        if clean_name:
            _add("supplierName", clean_name, base_confidence, "supplier_name", False)

    if m := CURRENCY_RE.search(text):
        _add("currency", m.group(1).upper(), base_confidence, "currency", True)
    elif "TL" in text.upper() or "TRY" in text.upper() or "₺" in text:
        _add("currency", "TRY", base_confidence, "currency_tr", True)

    if m := MATRAH_RE.search(text):
        norm = normalize_tr_decimal(m.group(1))
        if norm:
            _add("taxExclusiveAmount", norm, base_confidence, "matrah", True)

    if m := KDV_RE.search(text):
        norm = normalize_tr_decimal(m.group(1))
        if norm:
            _add("taxAmount", norm, base_confidence, "kdv", True)

    if m := PAYABLE_RE.search(text):
        norm = normalize_tr_decimal(m.group(1))
        if norm:
            _add("payableAmount", norm, base_confidence, "payable", True)

    if m := VAT_RATE_RE.search(text):
        rate = m.group(1) or m.group(2)
        if rate:
            _add("vatRate", rate, base_confidence, "vat_rate", True)

    return fields


class PdfTextLayerExtractor:
    """Kademe 2: PDF gömülü UBL XML veya metin katmanı deterministik çıkarıcısı."""

    name = "pdf_text_layer_extractor"
    tier = 2

    def __init__(self) -> None:
        self._ubl_extractor = UblTrXmlExtractor()

    def supports(self, mime_type: str, file_bytes: bytes) -> bool:
        return mime_type == "application/pdf" or file_bytes.startswith(b"%PDF-")

    def _find_embedded_ubl(self, pdf_bytes: bytes) -> bytes | None:
        match = EMBEDDED_UBL_RE.search(pdf_bytes)
        if match:
            return match.group(0)
        for sm in STREAM_RE.finditer(pdf_bytes):
            try:
                decomp = zlib.decompressobj()
                inflated = decomp.decompress(sm.group(1), 2 * 1024 * 1024)
            except zlib.error:
                continue
            m2 = EMBEDDED_UBL_RE.search(inflated)
            if m2:
                return m2.group(0)
        return None

    def extract(self, ctx: ExtractionContext) -> RawExtractionDraft:
        # 2a. Önce gömülü UBL-TR XML var mı kontrol et
        embedded_xml = self._find_embedded_ubl(ctx.file_bytes)
        if embedded_xml is not None:
            xml_ctx = ExtractionContext(
                tenant_id=ctx.tenant_id,
                company_id=ctx.company_id,
                document_id=ctx.document_id,
                correlation_id=ctx.correlation_id,
                content_hash=ctx.content_hash,
                mime_type="application/xml",
                file_bytes=embedded_xml,
                company_tax_number=ctx.company_tax_number,
            )
            xml_draft = self._ubl_extractor.extract(xml_ctx)
            promoted_fields = {
                k: ExtractedField(
                    value=v.value,
                    confidence="0.9900",
                    extractor="pdf_embedded_ubl_xml",
                    tier=self.tier,
                    source=v.source,
                    verified_by_rule=True,
                )
                for k, v in xml_draft.fields.items()
            }
            return RawExtractionDraft(
                extractor_name="pdf_embedded_ubl_xml",
                tier=self.tier,
                fields=promoted_fields,
                document_category_hint=xml_draft.document_category_hint,
                raw_text_snippet_refs=("pdf:embedded_ubl_xml",),
                pages_processed=1,
            )

        # 2b. PDF metin katmanı ayrıştırma (yalnızca gerçek PDF metin akışı; tarama görsel OCR ipuçlarını atlar)
        pages = extract_pdf_text_pages(ctx.file_bytes)

        merged: dict[str, ExtractedField] = {}
        refs: list[str] = []
        for page_no, page_text in pages:
            page_fields = parse_turkish_document_text(
                page_text,
                page=page_no,
                extractor_name=self.name,
                tier=self.tier,
                base_confidence="0.9200",
            )
            for k, v in page_fields.items():
                if k not in merged:
                    merged[k] = v
            refs.append(f"pdf_text:p{page_no}")

        return RawExtractionDraft(
            extractor_name=self.name,
            tier=self.tier,
            fields=merged,
            raw_text_snippet_refs=tuple(refs),
            pages_processed=len(pages),
        )
