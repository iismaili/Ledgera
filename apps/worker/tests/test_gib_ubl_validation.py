"""FAZ-08 GİB UBL-TR 1.2 şema/şematron ve VKN/TCKN/IBAN doğrulama testleri."""

from __future__ import annotations

import unittest
from pathlib import Path

from ledgera_worker.validation import (
    is_valid_iban,
    is_valid_tckn,
    is_valid_vkn,
    validate_gib_ubl_xml,
)

REPO_ROOT = Path(__file__).resolve().parents[3]
GIB_FIXTURES_DIR = REPO_ROOT / "fixtures" / "gib"


class GibUblValidationTest(unittest.TestCase):
    def test_all_strict_gib_fixtures_pass(self) -> None:
        xml_files = sorted(GIB_FIXTURES_DIR.glob("*.xml"))
        self.assertGreaterEqual(len(xml_files), 4)
        for path in xml_files:
            report = validate_gib_ubl_xml(path.read_bytes(), strict_tax_checksum=True)
            self.assertTrue(
                report.valid,
                f"{path.name} geçemedi: {[f'{i.rule_id}:{i.message}' for i in report.issues]}",
            )

    def test_vkn_tckn_iban_algorithms(self) -> None:
        self.assertTrue(is_valid_vkn("1234567890"))
        self.assertTrue(is_valid_vkn("1000000018"))
        self.assertFalse(is_valid_vkn("1111111111"))
        self.assertFalse(is_valid_vkn("123456789"))

        self.assertTrue(is_valid_tckn("10000000146"))
        self.assertFalse(is_valid_tckn("10000000147"))
        self.assertFalse(is_valid_tckn("01234567890"))

        self.assertTrue(is_valid_iban("TR330006100519786457841326"))
        self.assertFalse(is_valid_iban("TR340006100519786457841326"))

    def test_rejects_xxe_doctype_payload(self) -> None:
        payload = (
            b'<?xml version="1.0"?>'
            b'<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>'
            b"<Invoice/>"
        )
        report = validate_gib_ubl_xml(payload)
        self.assertFalse(report.valid)
        self.assertEqual(report.issues[0].rule_id, "GIB-SEC-001")

    def test_rejects_invalid_vkn_and_payable_mismatch(self) -> None:
        valid_bytes = (GIB_FIXTURES_DIR / "sales_invoice_gib_valid.xml").read_bytes()
        tampered = valid_bytes.replace(b">1234567890<", b">1111111111<").replace(
            b'<cbc:PayableAmount currencyID="TRY">1200.00</cbc:PayableAmount>',
            b'<cbc:PayableAmount currencyID="TRY">1250.00</cbc:PayableAmount>',
        )
        report = validate_gib_ubl_xml(tampered, strict_tax_checksum=True)
        self.assertFalse(report.valid)
        rule_ids = {i.rule_id for i in report.issues}
        self.assertIn("GIB-PARTY-002", rule_ids)
        self.assertIn("GIB-LMT-006", rule_ids)

    def test_rejects_invalid_withholding_code_and_missing_exemption_code(self) -> None:
        wh_xml = (GIB_FIXTURES_DIR / "withholding_invoice_gib_valid.xml").read_bytes().replace(
            b">602<", b">999<"
        )
        wh_report = validate_gib_ubl_xml(wh_xml, strict_tax_checksum=True)
        self.assertFalse(wh_report.valid)
        self.assertIn("GIB-WH-003", {i.rule_id for i in wh_report.issues})

        ex_xml = (GIB_FIXTURES_DIR / "exemption_invoice_gib_valid.xml").read_bytes().replace(
            b"<cbc:TaxExemptionReasonCode>301</cbc:TaxExemptionReasonCode>", b""
        )
        ex_report = validate_gib_ubl_xml(ex_xml, strict_tax_checksum=True)
        self.assertFalse(ex_report.valid)
        self.assertIn("GIB-TAX-006", {i.rule_id for i in ex_report.issues})


if __name__ == "__main__":
    unittest.main()
