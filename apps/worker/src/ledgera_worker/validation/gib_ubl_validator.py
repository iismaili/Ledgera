"""GİB UBL-TR 1.2 e-Fatura / e-İrsaliye Şema ve Şematron Doğrulayıcısı.

Güvenlik ve finansal doğruluk ilkeleri:
- Yalnızca Python standart kütüphanesi + XXE (`<!DOCTYPE`, `<!ENTITY`) reddi.
- Tüm tutar hesaplamaları `Decimal` (`ROUND_HALF_UP`) ile yapılır; floating-point kullanılmaz.
- Güncel UBL-TR 1.2 (UBLVersionID=2.1, CustomizationID=TR1.2 / TR1.2.1) yapısal + şematron
  kurallarını (ProfileID, InvoiceTypeCode, GİB 16 haneli ID, ETTN UUID, VKN/TCKN checksum,
  IBAN mod-97, satır toplamları, KDV/tevkifat/istisna kodları ve genel toplam mutabakatı) denetler.
"""

from __future__ import annotations

import re
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from datetime import date
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP

GIB_SCHEMATRON_VERSION = "UBL-TR-1.2-GIB-2026.12"

XXE_FORBIDDEN_RE = re.compile(rb"<!(?:DOCTYPE|ENTITY)\b", re.IGNORECASE)
GIB_ID_RE = re.compile(r"^[A-Z0-9]{3}20\d{2}\d{9}$")
UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.IGNORECASE
)
DATE_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$")

INVOICE_NS = "urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"
DESPATCH_NS = "urn:oasis:names:specification:ubl:schema:xsd:DespatchAdvice-2"

VALID_INVOICE_PROFILES = frozenset(
    {
        "TEMELFATURA",
        "TICARIFATURA",
        "IHRACAT",
        "YOLCUBERABERFATURA",
        "EARSIVFATURA",
        "KAMU",
        "HKS",
        "ENERJI",
        "ILAC_TIBBICIHAZ",
    }
)
VALID_DESPATCH_PROFILES = frozenset({"TEMELIRSALIYE"})
VALID_INVOICE_TYPES = frozenset(
    {
        "SATIS",
        "IADE",
        "TEVKIFAT",
        "TEVKIFATIADE",
        "ISTISNA",
        "OZELMATRAH",
        "IHRACKAYITLI",
        "SGK",
        "KOMISYONCU",
        "KONAKLAMAVERGISI",
    }
)
VALID_DESPATCH_TYPES = frozenset({"SEVK", "MATBUDAN"})
VALID_CURRENCIES = frozenset(
    {
        "TRY",
        "USD",
        "EUR",
        "GBP",
        "CHF",
        "JPY",
        "CAD",
        "AUD",
        "NOK",
        "SEK",
        "DKK",
        "SAR",
        "AED",
        "KWD",
        "QAR",
        "CNY",
        "RUB",
        "AZN",
    }
)
VALID_VAT_RATES = frozenset({"0", "1", "8", "10", "18", "20"})
VALID_WITHHOLDING_CODES: dict[str, tuple[int, int]] = {
    "601": (4, 10),
    "602": (9, 10),
    "603": (7, 10),
    "604": (5, 10),
    "605": (5, 10),
    "606": (9, 10),
    "607": (9, 10),
    "608": (9, 10),
    "609": (7, 10),
    "610": (9, 10),
    "611": (9, 10),
    "612": (9, 10),
    "613": (9, 10),
    "614": (5, 10),
    "615": (7, 10),
    "616": (5, 10),
    "617": (7, 10),
    "618": (7, 10),
    "619": (7, 10),
    "620": (7, 10),
    "621": (9, 10),
    "622": (9, 10),
    "623": (5, 10),
    "624": (2, 10),
    "625": (3, 10),
    "626": (2, 10),
    "627": (5, 10),
    "650": (10, 10),
}
VALID_EXEMPTION_CODES = frozenset(
    {
        "201",
        "202",
        "204",
        "211",
        "212",
        "215",
        "223",
        "250",
        "301",
        "302",
        "303",
        "304",
        "305",
        "306",
        "308",
        "311",
        "312",
        "316",
        "322",
        "335",
        "350",
        "351",
    }
)

MONEY_QUANT = Decimal("0.01")


def _q2(value: Decimal) -> Decimal:
    return value.quantize(MONEY_QUANT, rounding=ROUND_HALF_UP)


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[1] if "}" in tag else tag


def _ns(tag: str) -> str:
    if tag.startswith("{") and "}" in tag:
        return tag[1:].split("}", 1)[0]
    return ""


def _children(elem: ET.Element, name: str) -> list[ET.Element]:
    return [c for c in elem if _local(c.tag) == name]


def _child_text(elem: ET.Element | None, *path: str) -> str | None:
    curr = elem
    for seg in path:
        if curr is None:
            return None
        matches = _children(curr, seg)
        curr = matches[0] if matches else None
    if curr is None or curr.text is None:
        return None
    val = curr.text.strip()
    return val if val else None


def is_valid_vkn(raw: str) -> bool:
    val = raw.strip()
    if len(val) != 10 or not val.isdigit():
        return False
    digits = [int(ch) for ch in val]
    total = 0
    for i in range(9):
        tmp = (digits[i] + (9 - i)) % 10
        part = (tmp * (2 ** (9 - i))) % 9
        if tmp != 0 and part == 0:
            part = 9
        total += part
    expected = (10 - (total % 10)) % 10
    return digits[9] == expected


def is_valid_tckn(raw: str) -> bool:
    val = raw.strip()
    if len(val) != 11 or not val.isdigit() or val.startswith("0"):
        return False
    d = [int(ch) for ch in val]
    odd_sum = d[0] + d[2] + d[4] + d[6] + d[8]
    even_sum = d[1] + d[3] + d[5] + d[7]
    d10 = ((odd_sum * 7) - even_sum) % 10
    if d[9] != d10:
        return False
    return d[10] == (sum(d[:10]) % 10)


def is_valid_iban(raw: str) -> bool:
    norm = re.sub(r"\s+", "", raw).upper()
    if not re.match(r"^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$", norm):
        return False
    if norm.startswith("TR") and not re.match(r"^TR\d{24}$", norm):
        return False
    rearranged = norm[4:] + norm[:4]
    remainder = 0
    for ch in rearranged:
        expanded = str(ord(ch) - 55) if "A" <= ch <= "Z" else ch
        for digit in expanded:
            remainder = (remainder * 10 + (ord(digit) - 48)) % 97
    return remainder == 1


def _parse_decimal(raw: str | None) -> Decimal | None:
    if raw is None:
        return None
    try:
        d = Decimal(raw.strip())
    except InvalidOperation:
        return None
    return d if d.is_finite() else None


def _is_valid_iso_date(raw: str | None) -> bool:
    if not raw:
        return False
    m = DATE_RE.match(raw.strip())
    if not m:
        return False
    try:
        date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    except ValueError:
        return False
    return True


@dataclass(frozen=True)
class GibValidationIssue:
    rule_id: str
    severity: str  # ERROR | WARNING
    xpath: str
    message: str


@dataclass(frozen=True)
class GibValidationReport:
    valid: bool
    schematron_version: str
    root_type: str
    document_id: str | None
    ettn: str | None
    issues: tuple[GibValidationIssue, ...]

    @property
    def error_count(self) -> int:
        return sum(1 for i in self.issues if i.severity == "ERROR")


def validate_gib_ubl_xml(
    xml_bytes: bytes, *, strict_tax_checksum: bool = True
) -> GibValidationReport:
    """GİB UBL-TR 1.2 şema + şematron doğrulamasını XXE korumalı biçimde çalıştırır."""
    issues: list[GibValidationIssue] = []

    if XXE_FORBIDDEN_RE.search(xml_bytes):
        issues.append(
            GibValidationIssue(
                "GIB-SEC-001",
                "ERROR",
                "/",
                "XML DOCTYPE/ENTITY tanımı (XXE riski) kesinlikle yasaktır.",
            )
        )
        return GibValidationReport(False, GIB_SCHEMATRON_VERSION, "UNKNOWN", None, None, tuple(issues))

    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError as exc:
        issues.append(GibValidationIssue("GIB-XSD-001", "ERROR", "/", f"XML sözdizimi hatası: {exc}"))
        return GibValidationReport(False, GIB_SCHEMATRON_VERSION, "UNKNOWN", None, None, tuple(issues))

    root_name = _local(root.tag)
    root_ns = _ns(root.tag)
    if root_name not in ("Invoice", "DespatchAdvice"):
        issues.append(
            GibValidationIssue(
                "GIB-XSD-002",
                "ERROR",
                f"/{root_name}",
                f"Desteklenmeyen UBL-TR kök elementi: {root_name}",
            )
        )
        return GibValidationReport(False, GIB_SCHEMATRON_VERSION, root_name, None, None, tuple(issues))

    expected_ns = INVOICE_NS if root_name == "Invoice" else DESPATCH_NS
    if root_ns != expected_ns:
        issues.append(
            GibValidationIssue(
                "GIB-XSD-003",
                "ERROR",
                f"/{root_name}",
                f"Geçersiz UBL-TR namespace: beklenen={expected_ns}, gelen={root_ns}",
            )
        )

    ubl_ver = _child_text(root, "UBLVersionID")
    if ubl_ver != "2.1":
        issues.append(
            GibValidationIssue(
                "GIB-SCH-001", "ERROR", f"/{root_name}/UBLVersionID", "UBLVersionID '2.1' olmalıdır."
            )
        )

    cust_id = _child_text(root, "CustomizationID")
    expected_cust = {"TR1.2"} if root_name == "Invoice" else {"TR1.2", "TR1.2.1"}
    if cust_id not in expected_cust:
        issues.append(
            GibValidationIssue(
                "GIB-SCH-002",
                "ERROR",
                f"/{root_name}/CustomizationID",
                f"CustomizationID {sorted(expected_cust)} değerlerinden biri olmalıdır.",
            )
        )

    doc_id = _child_text(root, "ID")
    if not doc_id or not GIB_ID_RE.match(doc_id):
        issues.append(
            GibValidationIssue(
                "GIB-SCH-003",
                "ERROR",
                f"/{root_name}/ID",
                f"Belge ID 16 haneli GİB biçiminde olmalıdır (örn. ABC2026000000001): {doc_id!r}",
            )
        )

    ettn = _child_text(root, "UUID")
    if not ettn or not UUID_RE.match(ettn):
        issues.append(
            GibValidationIssue(
                "GIB-SCH-004", "ERROR", f"/{root_name}/UUID", f"Geçersiz ETTN UUID: {ettn!r}"
            )
        )

    issue_date = _child_text(root, "IssueDate")
    if not _is_valid_iso_date(issue_date):
        issues.append(
            GibValidationIssue(
                "GIB-SCH-005",
                "ERROR",
                f"/{root_name}/IssueDate",
                f"Geçersiz IssueDate (YYYY-MM-DD): {issue_date!r}",
            )
        )

    profile_id = _child_text(root, "ProfileID")
    if root_name == "DespatchAdvice":
        if profile_id not in VALID_DESPATCH_PROFILES:
            issues.append(
                GibValidationIssue(
                    "GIB-DESP-001",
                    "ERROR",
                    "/DespatchAdvice/ProfileID",
                    f"Geçersiz e-İrsaliye ProfileID: {profile_id!r}",
                )
            )
        desp_type = _child_text(root, "DespatchAdviceTypeCode")
        if desp_type not in VALID_DESPATCH_TYPES:
            issues.append(
                GibValidationIssue(
                    "GIB-DESP-002",
                    "ERROR",
                    "/DespatchAdvice/DespatchAdviceTypeCode",
                    f"Geçersiz DespatchAdviceTypeCode: {desp_type!r}",
                )
            )
        has_err = any(i.severity == "ERROR" for i in issues)
        return GibValidationReport(not has_err, GIB_SCHEMATRON_VERSION, root_name, doc_id, ettn, tuple(issues))

    # --- Invoice Şematron Kuralları ---
    if profile_id not in VALID_INVOICE_PROFILES:
        issues.append(
            GibValidationIssue(
                "GIB-INV-001", "ERROR", "/Invoice/ProfileID", f"Geçersiz ProfileID: {profile_id!r}"
            )
        )

    inv_type = _child_text(root, "InvoiceTypeCode")
    if inv_type not in VALID_INVOICE_TYPES:
        issues.append(
            GibValidationIssue(
                "GIB-INV-002",
                "ERROR",
                "/Invoice/InvoiceTypeCode",
                f"Geçersiz InvoiceTypeCode: {inv_type!r}",
            )
        )

    currency = _child_text(root, "DocumentCurrencyCode")
    if not currency or currency not in VALID_CURRENCIES:
        issues.append(
            GibValidationIssue(
                "GIB-INV-003",
                "ERROR",
                "/Invoice/DocumentCurrencyCode",
                f"Geçersiz ISO-4217 DocumentCurrencyCode: {currency!r}",
            )
        )

    # Satıcı ve Alıcı VKN/TCKN checksum
    for wrapper in ("AccountingSupplierParty", "AccountingCustomerParty"):
        party_id_node = None
        for w in _children(root, wrapper):
            for p in _children(w, "Party"):
                for pid in _children(p, "PartyIdentification"):
                    for id_el in _children(pid, "ID"):
                        scheme = (id_el.attrib.get("schemeID") or "").upper()
                        if scheme in ("VKN", "TCKN"):
                            party_id_node = (scheme, (id_el.text or "").strip())
                            break
        if party_id_node is None:
            issues.append(
                GibValidationIssue(
                    "GIB-PARTY-001",
                    "ERROR",
                    f"/Invoice/{wrapper}/Party/PartyIdentification/ID",
                    f"{wrapper} için VKN veya TCKN schemeID zorunludur.",
                )
            )
        else:
            scheme, tax_val = party_id_node
            if strict_tax_checksum:
                ok = is_valid_vkn(tax_val) if scheme == "VKN" else is_valid_tckn(tax_val)
                if not ok:
                    issues.append(
                        GibValidationIssue(
                            "GIB-PARTY-002",
                            "ERROR",
                            f"/Invoice/{wrapper}/Party/PartyIdentification/ID",
                            f"{wrapper} {scheme} algoritma doğrulaması başarısız: {tax_val}",
                        )
                    )

    # Ödeme aracı IBAN varsa mod-97 kontrolü
    for pm in _children(root, "PaymentMeans"):
        iban_val = _child_text(pm, "PayeeFinancialAccount", "ID")
        if iban_val and not is_valid_iban(iban_val):
            issues.append(
                GibValidationIssue(
                    "GIB-PAY-001",
                    "ERROR",
                    "/Invoice/PaymentMeans/PayeeFinancialAccount/ID",
                    f"Geçersiz IBAN: {iban_val}",
                )
            )

    # Satır toplamları (InvoiceLine)
    lines = _children(root, "InvoiceLine")
    if not lines:
        issues.append(
            GibValidationIssue(
                "GIB-LINE-001", "ERROR", "/Invoice/InvoiceLine", "En az bir InvoiceLine zorunludur."
            )
        )

    computed_line_ext = Decimal("0.00")
    for idx, line in enumerate(lines, start=1):
        qty = _parse_decimal(_child_text(line, "InvoicedQuantity"))
        price = _parse_decimal(_child_text(line, "Price", "PriceAmount"))
        line_ext = _parse_decimal(_child_text(line, "LineExtensionAmount"))
        if qty is None or qty <= 0 or price is None or price < 0 or line_ext is None or line_ext < 0:
            issues.append(
                GibValidationIssue(
                    "GIB-LINE-002",
                    "ERROR",
                    f"/Invoice/InvoiceLine[{idx}]",
                    "Satır miktar, birim fiyat veya LineExtensionAmount geçersiz.",
                )
            )
            continue

        line_discount = Decimal("0.00")
        for ac in _children(line, "AllowanceCharge"):
            indicator = (_child_text(ac, "ChargeIndicator") or "").lower()
            amt = _parse_decimal(_child_text(ac, "Amount")) or Decimal("0.00")
            if indicator == "false":
                line_discount += amt
            elif indicator == "true":
                line_discount -= amt

        expected_line = _q2((qty * price) - line_discount)
        if abs(expected_line - _q2(line_ext)) > Decimal("0.01"):
            issues.append(
                GibValidationIssue(
                    "GIB-LINE-003",
                    "ERROR",
                    f"/Invoice/InvoiceLine[{idx}]/LineExtensionAmount",
                    f"Satır tutarı uyumsuz: beklenen={expected_line}, gelen={_q2(line_ext)}",
                )
            )
        computed_line_ext += _q2(line_ext)

    # Vergi toplamları ve resmî KDV / İstisna kodları
    tax_totals = _children(root, "TaxTotal")
    if not tax_totals:
        issues.append(
            GibValidationIssue(
                "GIB-TAX-001", "ERROR", "/Invoice/TaxTotal", "En az bir TaxTotal zorunludur."
            )
        )
    declared_tax_total = Decimal("0.00")
    has_exemption_code = False
    for tt in tax_totals:
        tt_amt = _parse_decimal(_child_text(tt, "TaxAmount"))
        if tt_amt is None or tt_amt < 0:
            issues.append(
                GibValidationIssue("GIB-TAX-002", "ERROR", "/Invoice/TaxTotal/TaxAmount", "Geçersiz TaxAmount.")
            )
            continue
        declared_tax_total += _q2(tt_amt)
        sub_sum = Decimal("0.00")
        for sub in _children(tt, "TaxSubtotal"):
            sub_tax = _parse_decimal(_child_text(sub, "TaxAmount"))
            pct = _child_text(sub, "Percent")
            ex_code = _child_text(sub, "TaxCategory", "TaxExemptionReasonCode")
            if sub_tax is not None:
                sub_sum += _q2(sub_tax)
            if pct is not None:
                norm_pct = pct.rstrip("0").rstrip(".") if "." in pct else pct
                if norm_pct not in VALID_VAT_RATES:
                    issues.append(
                        GibValidationIssue(
                            "GIB-TAX-003",
                            "ERROR",
                            "/Invoice/TaxTotal/TaxSubtotal/Percent",
                            f"Geçersiz GİB KDV oranı: {pct}",
                        )
                    )
            if ex_code:
                has_exemption_code = True
                if ex_code not in VALID_EXEMPTION_CODES:
                    issues.append(
                        GibValidationIssue(
                            "GIB-TAX-004",
                            "ERROR",
                            "/Invoice/TaxTotal/TaxSubtotal/TaxCategory/TaxExemptionReasonCode",
                            f"Geçersiz GİB KDV istisna kodu: {ex_code}",
                        )
                    )
        if _children(tt, "TaxSubtotal") and abs(sub_sum - _q2(tt_amt)) > Decimal("0.01"):
            issues.append(
                GibValidationIssue(
                    "GIB-TAX-005",
                    "ERROR",
                    "/Invoice/TaxTotal",
                    f"TaxTotal ({_q2(tt_amt)}) ile TaxSubtotal toplamı ({sub_sum}) uyuşmuyor.",
                )
            )

    if inv_type == "ISTISNA" and not has_exemption_code:
        issues.append(
            GibValidationIssue(
                "GIB-TAX-006",
                "ERROR",
                "/Invoice/TaxTotal/TaxSubtotal/TaxCategory/TaxExemptionReasonCode",
                "ISTISNA faturasında GİB TaxExemptionReasonCode zorunludur.",
            )
        )

    # Tevkifat (WithholdingTaxTotal)
    withholding_total = Decimal("0.00")
    wh_nodes = _children(root, "WithholdingTaxTotal")
    if inv_type == "TEVKIFAT" and not wh_nodes:
        issues.append(
            GibValidationIssue(
                "GIB-WH-001",
                "ERROR",
                "/Invoice/WithholdingTaxTotal",
                "TEVKIFAT faturasında WithholdingTaxTotal zorunludur.",
            )
        )
    for wh in wh_nodes:
        wh_amt = _parse_decimal(_child_text(wh, "TaxAmount"))
        if wh_amt is None or wh_amt < 0:
            issues.append(
                GibValidationIssue(
                    "GIB-WH-002", "ERROR", "/Invoice/WithholdingTaxTotal/TaxAmount", "Geçersiz tevkifat tutarı."
                )
            )
            continue
        withholding_total += _q2(wh_amt)
        for sub in _children(wh, "TaxSubtotal"):
            code = _child_text(sub, "TaxCategory", "TaxScheme", "TaxTypeCode")
            if code not in VALID_WITHHOLDING_CODES:
                issues.append(
                    GibValidationIssue(
                        "GIB-WH-003",
                        "ERROR",
                        "/Invoice/WithholdingTaxTotal/TaxSubtotal/TaxCategory/TaxScheme/TaxTypeCode",
                        f"Geçersiz GİB tevkifat kodu: {code!r}",
                    )
                )

    # LegalMonetaryTotal mutabakatı
    lmt_list = _children(root, "LegalMonetaryTotal")
    if not lmt_list:
        issues.append(
            GibValidationIssue(
                "GIB-LMT-001", "ERROR", "/Invoice/LegalMonetaryTotal", "LegalMonetaryTotal zorunludur."
            )
        )
    else:
        lmt = lmt_list[0]
        lmt_line_ext = _parse_decimal(_child_text(lmt, "LineExtensionAmount"))
        lmt_tax_excl = _parse_decimal(_child_text(lmt, "TaxExclusiveAmount"))
        lmt_tax_incl = _parse_decimal(_child_text(lmt, "TaxInclusiveAmount"))
        lmt_payable = _parse_decimal(_child_text(lmt, "PayableAmount"))
        lmt_allowance = _parse_decimal(_child_text(lmt, "AllowanceTotalAmount")) or Decimal("0.00")
        lmt_charge = _parse_decimal(_child_text(lmt, "ChargeTotalAmount")) or Decimal("0.00")

        if None in (lmt_line_ext, lmt_tax_excl, lmt_tax_incl, lmt_payable):
            issues.append(
                GibValidationIssue(
                    "GIB-LMT-002",
                    "ERROR",
                    "/Invoice/LegalMonetaryTotal",
                    "LineExtensionAmount, TaxExclusiveAmount, TaxInclusiveAmount ve PayableAmount zorunludur.",
                )
            )
        else:
            assert (
                lmt_line_ext is not None
                and lmt_tax_excl is not None
                and lmt_tax_incl is not None
                and lmt_payable is not None
            )
            if abs(_q2(lmt_line_ext) - _q2(computed_line_ext)) > Decimal("0.01"):
                issues.append(
                    GibValidationIssue(
                        "GIB-LMT-003",
                        "ERROR",
                        "/Invoice/LegalMonetaryTotal/LineExtensionAmount",
                        f"LineExtensionAmount ({_q2(lmt_line_ext)}) satır toplamıyla ({_q2(computed_line_ext)}) uyuşmuyor.",
                    )
                )
            expected_tax_excl = _q2(lmt_line_ext - lmt_allowance + lmt_charge)
            if abs(_q2(lmt_tax_excl) - expected_tax_excl) > Decimal("0.01"):
                issues.append(
                    GibValidationIssue(
                        "GIB-LMT-004",
                        "ERROR",
                        "/Invoice/LegalMonetaryTotal/TaxExclusiveAmount",
                        f"TaxExclusiveAmount ({_q2(lmt_tax_excl)}) beklenen matrahla ({expected_tax_excl}) uyuşmuyor.",
                    )
                )
            expected_tax_incl = _q2(lmt_tax_excl + declared_tax_total)
            if abs(_q2(lmt_tax_incl) - expected_tax_incl) > Decimal("0.01"):
                issues.append(
                    GibValidationIssue(
                        "GIB-LMT-005",
                        "ERROR",
                        "/Invoice/LegalMonetaryTotal/TaxInclusiveAmount",
                        f"TaxInclusiveAmount ({_q2(lmt_tax_incl)}) beklenenle ({expected_tax_incl}) uyuşmuyor.",
                    )
                )
            expected_payable = _q2(lmt_tax_incl - withholding_total)
            if abs(_q2(lmt_payable) - expected_payable) > Decimal("0.01"):
                issues.append(
                    GibValidationIssue(
                        "GIB-LMT-006",
                        "ERROR",
                        "/Invoice/LegalMonetaryTotal/PayableAmount",
                        f"PayableAmount ({_q2(lmt_payable)}) beklenen ödenecek tutarla ({expected_payable}) uyuşmuyor.",
                    )
                )

    has_err = any(i.severity == "ERROR" for i in issues)
    return GibValidationReport(not has_err, GIB_SCHEMATRON_VERSION, root_name, doc_id, ettn, tuple(issues))
