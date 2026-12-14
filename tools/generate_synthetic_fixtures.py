#!/usr/bin/env python3
"""Ledgera sentetik test belgesi üreticisi ve doğrulayıcısı (yalnızca standart kütüphane).

KURAL: Bu araç yalnızca %100 sentetik/uydurma test belgeleri üretir.
Gerçek VKN/TCKN, gerçek firma, gerçek IBAN veya müşteri belgesi asla kullanılmaz.

Kullanım:
    python3 -I tools/generate_synthetic_fixtures.py          # Fixture'ları üretir
    python3 -I tools/generate_synthetic_fixtures.py --check  # Mevcut fixture manifestini doğrular
"""

from __future__ import annotations

import hashlib
import json
import struct
import sys
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "fixtures" / "synthetic"

UBL_SALES_INVOICE = """<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"
         xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"
         xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:UBLVersionID>2.1</cbc:UBLVersionID>
  <cbc:CustomizationID>TR1.2</cbc:CustomizationID>
  <cbc:ProfileID>TICARIFATURA</cbc:ProfileID>
  <cbc:ID>SYN2026000000001</cbc:ID>
  <cbc:UUID>11111111-2222-4333-8444-555555555501</cbc:UUID>
  <cbc:IssueDate>2026-12-10</cbc:IssueDate>
  <cbc:InvoiceTypeCode>SATIS</cbc:InvoiceTypeCode>
  <cbc:DocumentCurrencyCode>TRY</cbc:DocumentCurrencyCode>
  <cac:AccountingSupplierParty>
    <cac:Party>
      <cac:PartyIdentification><cbc:ID schemeID="VKN">1111111111</cbc:ID></cac:PartyIdentification>
      <cac:PartyName><cbc:Name>SENTETIK SATICI A.S. (TEST)</cbc:Name></cac:PartyName>
    </cac:Party>
  </cac:AccountingSupplierParty>
  <cac:AccountingCustomerParty>
    <cac:Party>
      <cac:PartyIdentification><cbc:ID schemeID="VKN">2222222222</cbc:ID></cac:PartyIdentification>
      <cac:PartyName><cbc:Name>SENTETIK ALICI LTD. STI. (TEST)</cbc:Name></cac:PartyName>
    </cac:Party>
  </cac:AccountingCustomerParty>
  <cac:TaxTotal>
    <cbc:TaxAmount currencyID="TRY">200.00</cbc:TaxAmount>
    <cac:TaxSubtotal>
      <cbc:TaxableAmount currencyID="TRY">1000.00</cbc:TaxableAmount>
      <cbc:TaxAmount currencyID="TRY">200.00</cbc:TaxAmount>
      <cbc:Percent>20</cbc:Percent>
      <cac:TaxCategory><cac:TaxScheme><cbc:Name>KDV</cbc:Name><cbc:TaxTypeCode>0015</cbc:TaxTypeCode></cac:TaxScheme></cac:TaxCategory>
    </cac:TaxSubtotal>
  </cac:TaxTotal>
  <cac:LegalMonetaryTotal>
    <cbc:LineExtensionAmount currencyID="TRY">1000.00</cbc:LineExtensionAmount>
    <cbc:TaxExclusiveAmount currencyID="TRY">1000.00</cbc:TaxExclusiveAmount>
    <cbc:TaxInclusiveAmount currencyID="TRY">1200.00</cbc:TaxInclusiveAmount>
    <cbc:PayableAmount currencyID="TRY">1200.00</cbc:PayableAmount>
  </cac:LegalMonetaryTotal>
  <cac:InvoiceLine>
    <cbc:ID>1</cbc:ID>
    <cbc:InvoicedQuantity unitCode="C62">10</cbc:InvoicedQuantity>
    <cbc:LineExtensionAmount currencyID="TRY">1000.00</cbc:LineExtensionAmount>
    <cac:Item><cbc:Name>SENTETIK YAZILIM LISANS HIZMETI</cbc:Name></cac:Item>
    <cac:Price><cbc:PriceAmount currencyID="TRY">100.000000</cbc:PriceAmount></cac:Price>
  </cac:InvoiceLine>
</Invoice>
"""

UBL_DESPATCH_ADVICE = """<?xml version="1.0" encoding="UTF-8"?>
<DespatchAdvice xmlns="urn:oasis:names:specification:ubl:schema:xsd:DespatchAdvice-2"
                xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"
                xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:UBLVersionID>2.1</cbc:UBLVersionID>
  <cbc:CustomizationID>TR1.2.1</cbc:CustomizationID>
  <cbc:ProfileID>TEMELIRSALIYE</cbc:ProfileID>
  <cbc:ID>IRS2026000000001</cbc:ID>
  <cbc:UUID>11111111-2222-4333-8444-555555555502</cbc:UUID>
  <cbc:IssueDate>2026-12-10</cbc:IssueDate>
  <cbc:DespatchAdviceTypeCode>SEVK</cbc:DespatchAdviceTypeCode>
  <cbc:Note>ADR-0001 kural testi: Irsaliye tek basina yevmiye fisi uretmez.</cbc:Note>
</DespatchAdvice>
"""

# Negatif güvenlik test vektörü (XXE / DTD enjeksiyonu — hiçbir parser tarafından çözülmemelidir)
UBL_XXE_NEGATIVE = """<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE foo [
  <!ENTITY xxe SYSTEM "file:///nonexistent/synthetic-security-probe">
]>
<Invoice>
  <ID>&xxe;</ID>
  <Note>NEGATIVE_SECURITY_TEST_VECTOR_ONLY</Note>
</Invoice>
"""

# CSV formül enjeksiyonu negatif test vektörü (FAZ-02 T-15 / export-formats.md)
CSV_INJECTION_VECTORS = json.dumps(
    {
        "description": "Sentetik CSV/Excel formul enjeksiyonu test vektorleri",
        "vectors": [
            {"raw": "=CMD|' /C calc'!A0", "expectedPrefixEscaped": True},
            {"raw": "+SUM(A1:A2)", "expectedPrefixEscaped": True},
            {"raw": "-1+1", "expectedPrefixEscaped": True},
            {"raw": "@SUM(1+1)", "expectedPrefixEscaped": True},
            {"raw": "\t=1+1", "expectedPrefixEscaped": True},
            {"raw": "\r\n=1+1", "expectedPrefixEscaped": True},
            {"raw": "0012345678", "note": "Bastaki sifir korunmali"},
            {"raw": "ŞİRKET ÜNVANI ÇĞİÖŞÜ", "note": "Turkce UTF-8 korunmali"},
        ],
    },
    indent=2,
    ensure_ascii=False,
) + "\n"


def build_minimal_valid_pdf() -> bytes:
    """Sentetik, JavaScript/aktif içerik barındırmayan minimal PDF 1.4 belgesi üretir."""
    stream = b"BT /F1 12 Tf 50 750 Td (LEDGERA SENTETIK TEST FATURASI - GERCEK VERI YOK) Tj ET\n"
    objects = [
        b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
        (
            b"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] "
            b"/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n"
        ),
        b"4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
        (
            f"5 0 obj\n<< /Length {len(stream)} >>\nstream\n".encode("ascii")
            + stream
            + b"endstream\nendobj\n"
        ),
    ]
    header = b"%PDF-1.4\n"
    body = bytearray(header)
    offsets = [0]
    for obj in objects:
        offsets.append(len(body))
        body.extend(obj)
    xref_pos = len(body)
    body.extend(f"xref\n0 {len(offsets)}\n".encode("ascii"))
    body.extend(b"0000000000 65535 f \n")
    for off in offsets[1:]:
        body.extend(f"{off:010d} 00000 n \n".encode("ascii"))
    body.extend(
        f"trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode(
            "ascii"
        )
    )
    return bytes(body)


def build_minimal_png(width: int = 32, height: int = 32) -> bytes:
    """Sentetik fiş görseli testi için minimal geçerli RGB PNG üretir."""

    def chunk(chunk_type: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)

    raw_rows = bytearray()
    for y in range(height):
        raw_rows.append(0)  # Filter type 0
        for x in range(width):
            shade = 240 if (y % 8 != 0) else 60
            raw_rows.extend((shade, shade, shade))

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    idat = zlib.compress(bytes(raw_rows), level=9)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", idat)
        + chunk(b"IEND", b"")
    )


def build_fixtures() -> dict[str, bytes]:
    return {
        "ubl/sales_invoice_valid.xml": UBL_SALES_INVOICE.encode("utf-8"),
        "ubl/despatch_advice_no_entry.xml": UBL_DESPATCH_ADVICE.encode("utf-8"),
        "negative/xxe_payload.xml": UBL_XXE_NEGATIVE.encode("utf-8"),
        "pdf/synthetic_invoice_valid.pdf": build_minimal_valid_pdf(),
        "images/synthetic_receipt_sample.png": build_minimal_png(),
        "negative/corrupted_document.pdf": b"%PDF-1.4\n%%CORRUPTED_SYNTHETIC_TRUNCATED_BODY",
        "negative/fake_extension_xml_magic.xml": b"\x7fELF\x02\x01\x01\x00SYNTHETIC_FAKE_XML",
        "negative/csv_injection_vectors.json": CSV_INJECTION_VECTORS.encode("utf-8"),
    }


def main(check_only: bool) -> int:
    fixtures = build_fixtures()
    manifest: dict[str, dict[str, object]] = {"syntheticOnly": True, "files": {}}
    files_map: dict[str, dict[str, object]] = {}

    for rel_path, content in sorted(fixtures.items()):
        sha256 = hashlib.sha256(content).hexdigest()
        files_map[rel_path] = {"bytes": len(content), "sha256": sha256}
        target = OUT_DIR / rel_path
        if check_only:
            if not target.exists():
                print(f"HATA: Eksik sentetik fixture: {rel_path}")
                return 1
            actual_hash = hashlib.sha256(target.read_bytes()).hexdigest()
            if actual_hash != sha256:
                print(f"HATA: Fixture hash uyuşmazlığı: {rel_path}")
                return 1
        else:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)

    manifest["files"] = files_map
    manifest_bytes = (json.dumps(manifest, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
    manifest_path = OUT_DIR / "manifest.json"

    if check_only:
        if not manifest_path.exists() or manifest_path.read_bytes() != manifest_bytes:
            print("HATA: fixtures/synthetic/manifest.json güncel değil.")
            return 1
        print(f"TAMAM: {len(fixtures)} sentetik test fixture dosyası doğrulandı.")
        return 0

    manifest_path.write_bytes(manifest_bytes)
    print(f"TAMAM: {len(fixtures)} sentetik test fixture dosyası üretildi -> {OUT_DIR}")
    return 0


if __name__ == "__main__":
    sys.exit(main("--check" in sys.argv))
