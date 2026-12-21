"""Kademe 1: XXE kapalı deterministik UBL-TR XML ayrıştırıcı ($0 AI/OCR maliyeti)."""

from __future__ import annotations

import re
import xml.etree.ElementTree as ET

from ledgera_worker.extraction.interfaces import (
    ExtractionContext,
    PermanentExtractionError,
    RawExtractionDraft,
)
from ledgera_worker.extraction.schema import ExtractedField, FieldSource

XXE_FORBIDDEN_RE = re.compile(rb"<!(?:DOCTYPE|ENTITY)\b", re.IGNORECASE)


def _local_name(tag: str) -> str:
    if "}" in tag:
        return tag.rsplit("}", 1)[1]
    return tag


def _find_child_text(elem: ET.Element | None, *path: str) -> str | None:
    curr = elem
    for segment in path:
        if curr is None:
            return None
        found = None
        for child in curr:
            if _local_name(child.tag) == segment:
                found = child
                break
        curr = found
    if curr is None or curr.text is None:
        return None
    val = curr.text.strip()
    return val if val else None


def _find_party_tax_number(root: ET.Element, party_wrapper: str) -> tuple[str | None, str]:
    xpath = f"/{_local_name(root.tag)}/{party_wrapper}/Party/PartyIdentification/ID"
    for child in root:
        if _local_name(child.tag) != party_wrapper:
            continue
        for party in child:
            if _local_name(party.tag) != "Party":
                continue
            for sub in party:
                if _local_name(sub.tag) != "PartyIdentification":
                    continue
                for id_node in sub:
                    if _local_name(id_node.tag) == "ID" and id_node.text:
                        scheme = (id_node.attrib.get("schemeID") or "").upper()
                        text = id_node.text.strip()
                        if scheme in ("VKN", "TCKN", "") and text.isdigit():
                            return text, xpath
    return None, xpath


def _find_party_name(root: ET.Element, party_wrapper: str) -> tuple[str | None, str]:
    xpath = f"/{_local_name(root.tag)}/{party_wrapper}/Party/PartyName/Name"
    name = _find_child_text(root, party_wrapper, "Party", "PartyName", "Name")
    if name:
        return name, xpath
    first = _find_child_text(root, party_wrapper, "Party", "Person", "FirstName")
    last = _find_child_text(root, party_wrapper, "Party", "Person", "FamilyName")
    if first or last:
        return " ".join(p for p in (first, last) if p), xpath
    return None, xpath


class UblTrXmlExtractor:
    """Kademe 1 deterministik UBL-TR XML ayrıştırıcı (Invoice & DespatchAdvice)."""

    name = "ubl_tr_xml_parser"
    tier = 1

    def supports(self, mime_type: str, file_bytes: bytes) -> bool:
        if mime_type in ("application/xml", "text/xml"):
            return True
        head = file_bytes.lstrip()[:128]
        return head.startswith(b"<?xml") or head.startswith(b"<Invoice") or head.startswith(
            b"<DespatchAdvice"
        )

    def extract(self, ctx: ExtractionContext) -> RawExtractionDraft:
        raw = ctx.file_bytes
        if XXE_FORBIDDEN_RE.search(raw):
            raise PermanentExtractionError("XXE_DOCTYPE_OR_ENTITY_FORBIDDEN")

        try:
            root = ET.fromstring(raw)
        except ET.ParseError as exc:
            raise PermanentExtractionError(f"XML_PARSE_ERROR: {exc}") from exc

        root_name = _local_name(root.tag)
        if root_name not in ("Invoice", "DespatchAdvice"):
            raise PermanentExtractionError(f"UNSUPPORTED_UBL_ROOT: {root_name}")

        fields: dict[str, ExtractedField] = {}

        def _put(key: str, val: str | None, xpath: str) -> None:
            if val is None:
                return
            fields[key] = ExtractedField(
                value=val,
                confidence="1.0000",
                extractor=self.name,
                tier=self.tier,
                source=FieldSource(page=None, bbox=None, xpath=xpath, raw_text_ref=f"xml:{xpath}"),
                verified_by_rule=True,
            )

        _put("documentNumber", _find_child_text(root, "ID"), f"/{root_name}/ID")
        _put("ettn", _find_child_text(root, "UUID"), f"/{root_name}/UUID")
        _put("issueDate", _find_child_text(root, "IssueDate"), f"/{root_name}/IssueDate")
        _put("profileId", _find_child_text(root, "ProfileID"), f"/{root_name}/ProfileID")

        if root_name == "DespatchAdvice":
            _put(
                "despatchAdviceTypeCode",
                _find_child_text(root, "DespatchAdviceTypeCode"),
                "/DespatchAdvice/DespatchAdviceTypeCode",
            )
            return RawExtractionDraft(
                extractor_name=self.name,
                tier=self.tier,
                fields=fields,
                document_category_hint="DESPATCH_ADVICE",
                raw_text_snippet_refs=("xml:/DespatchAdvice",),
                pages_processed=1,
            )

        invoice_type = (_find_child_text(root, "InvoiceTypeCode") or "").upper()
        _put("invoiceTypeCode", invoice_type or None, "/Invoice/InvoiceTypeCode")
        _put(
            "currency",
            (_find_child_text(root, "DocumentCurrencyCode") or "TRY").upper(),
            "/Invoice/DocumentCurrencyCode",
        )

        sup_vkn, sup_vkn_xp = _find_party_tax_number(root, "AccountingSupplierParty")
        sup_name, sup_name_xp = _find_party_name(root, "AccountingSupplierParty")
        buy_vkn, buy_vkn_xp = _find_party_tax_number(root, "AccountingCustomerParty")
        buy_name, buy_name_xp = _find_party_name(root, "AccountingCustomerParty")

        _put("supplierTaxNumber", sup_vkn, sup_vkn_xp)
        _put("supplierName", sup_name, sup_name_xp)
        _put("buyerTaxNumber", buy_vkn, buy_vkn_xp)
        _put("buyerName", buy_name, buy_name_xp)

        _put(
            "taxExclusiveAmount",
            _find_child_text(root, "LegalMonetaryTotal", "TaxExclusiveAmount"),
            "/Invoice/LegalMonetaryTotal/TaxExclusiveAmount",
        )
        _put(
            "taxAmount",
            _find_child_text(root, "TaxTotal", "TaxAmount"),
            "/Invoice/TaxTotal/TaxAmount",
        )
        _put(
            "taxInclusiveAmount",
            _find_child_text(root, "LegalMonetaryTotal", "TaxInclusiveAmount"),
            "/Invoice/LegalMonetaryTotal/TaxInclusiveAmount",
        )
        _put(
            "payableAmount",
            _find_child_text(root, "LegalMonetaryTotal", "PayableAmount"),
            "/Invoice/LegalMonetaryTotal/PayableAmount",
        )
        _put(
            "vatRate",
            _find_child_text(root, "TaxTotal", "TaxSubtotal", "Percent"),
            "/Invoice/TaxTotal/TaxSubtotal/Percent",
        )

        cat_hint = "RETURN_INVOICE" if invoice_type == "IADE" else "SALES_INVOICE"

        return RawExtractionDraft(
            extractor_name=self.name,
            tier=self.tier,
            fields=fields,
            document_category_hint=cat_hint,
            raw_text_snippet_refs=("xml:/Invoice",),
            pages_processed=1,
        )
