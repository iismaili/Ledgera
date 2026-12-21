"""FAZ-06 Python izole ayrıştırıcı ve güvenlik denetimi testleri."""

from __future__ import annotations

import base64
import io
import os
import struct
import unittest
import zipfile

from ledgera_worker.ingestion.isolated_runner import (
    IsolationLimits,
    inspect_child_env_isolation,
    run_isolated_inspection,
)
from ledgera_worker.ingestion.validators import inspect_untrusted_document


def _make_synthetic_pdf(page_count: int = 1, extra_tokens: str = "") -> bytes:
    pages = "\n".join(f"{i + 2} 0 obj << /Type /Page >> endobj" for i in range(page_count))
    body = (
        f"%PDF-1.7\n"
        f"1 0 obj << /Type /Pages /Count {page_count} >> endobj\n"
        f"{pages}\n"
        f"{extra_tokens}\n"
        f"%%EOF\n"
    )
    return body.encode("latin-1")


def _make_synthetic_png(width: int, height: int, trailing: bytes = b"") -> bytes:
    sig = b"\x89PNG\r\n\x1a\n"
    ihdr_data = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    ihdr = struct.pack(">I", len(ihdr_data)) + b"IHDR" + ihdr_data + b"\x00\x00\x00\x00"
    iend = struct.pack(">I", 0) + b"IEND" + b"\x00\x00\x00\x00"
    return sig + ihdr + iend + trailing


def _make_zip(entries: list[tuple[str, bytes, int, int]]) -> bytes:
    """entries: (filename, content, compression, external_attr)"""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for name, content, comp, ext_attr in entries:
            zi = zipfile.ZipInfo(name)
            zi.compress_type = comp
            zi.external_attr = ext_attr
            zf.writestr(zi, content)
    return buf.getvalue()


class IsolatedDocumentIngestionTests(unittest.TestCase):
    def test_accepts_clean_ubl_xml_in_isolated_subprocess(self) -> None:
        xml = b'<?xml version="1.0" encoding="UTF-8"?><Invoice><ID>SYN2026000001</ID></Invoice>'
        res = run_isolated_inspection(
            xml,
            declared_extension=".xml",
            declared_mime="application/xml",
        )
        self.assertTrue(res.safe)
        self.assertFalse(res.quarantine)
        self.assertEqual(res.detected_mime, "application/xml")
        self.assertEqual(res.root_tag, "Invoice")

    def test_blocks_xxe_ssrf_billion_laughs_and_embedded_xslt_script(self) -> None:
        xxe_ssrf = (
            b'<?xml version="1.0"?>'
            b'<!DOCTYPE foo [ <!ENTITY xxe SYSTEM "http://169.254.169.254/latest/meta-data/"> ]>'
            b"<Invoice><Note>&xxe;</Note></Invoice>"
        )
        res = run_isolated_inspection(
            xxe_ssrf,
            declared_extension=".xml",
            declared_mime="application/xml",
        )
        self.assertFalse(res.safe)
        self.assertTrue(res.quarantine)
        self.assertEqual(res.reason_code, "XML_XXE_DOCTYPE_FORBIDDEN")

        malicious_xslt = base64.b64encode(b"<xsl:stylesheet><script>alert(1)</script></xsl:stylesheet>")
        ubl_xslt = (
            b'<?xml version="1.0"?><Invoice><EmbeddedDocumentBinaryObject>'
            + malicious_xslt
            + b"</EmbeddedDocumentBinaryObject></Invoice>"
        )
        res_xslt = inspect_untrusted_document(
            ubl_xslt, declared_extension=".xml", declared_mime="application/xml"
        )
        self.assertFalse(res_xslt.safe)
        self.assertEqual(res_xslt.reason_code, "UBL_EMBEDDED_XSLT_SCRIPT_FORBIDDEN")

    def test_blocks_pdf_active_content_polyglot_and_page_limits(self) -> None:
        js_pdf = _make_synthetic_pdf(1, "/OpenAction << /S /JavaScript /JS (app.alert(1)) >>")
        res = run_isolated_inspection(
            js_pdf, declared_extension=".pdf", declared_mime="application/pdf"
        )
        self.assertFalse(res.safe)
        self.assertTrue(res.quarantine)
        self.assertEqual(res.reason_code, "PDF_ACTIVE_CONTENT_FORBIDDEN")

        too_many_pages = _make_synthetic_pdf(26)
        res_pages = inspect_untrusted_document(
            too_many_pages,
            declared_extension=".pdf",
            declared_mime="application/pdf",
            is_multi_doc_pdf=False,
        )
        self.assertFalse(res_pages.safe)
        self.assertEqual(res_pages.reason_code, "PDF_PAGE_LIMIT_EXCEEDED")

        # Aynı 26 sayfalık PDF çok belgeli modda (<=100 sayfa) geçer
        res_multi = inspect_untrusted_document(
            too_many_pages,
            declared_extension=".pdf",
            declared_mime="application/pdf",
            is_multi_doc_pdf=True,
        )
        self.assertTrue(res_multi.safe)
        self.assertEqual(res_multi.page_count, 26)

    def test_blocks_image_pixel_bomb_and_polyglot_script(self) -> None:
        bomb = _make_synthetic_png(20_000, 10_000)
        res = inspect_untrusted_document(bomb, declared_extension=".png", declared_mime="image/png")
        self.assertFalse(res.safe)
        self.assertEqual(res.reason_code, "IMAGE_PIXEL_BOMB_DETECTED")

        poly = _make_synthetic_png(400, 300, trailing=b"<html><script>alert(1)</script></html>")
        res_poly = inspect_untrusted_document(
            poly, declared_extension=".png", declared_mime="image/png"
        )
        self.assertFalse(res_poly.safe)
        self.assertEqual(res_poly.reason_code, "POLYGLOT_IMAGE_SCRIPT_DETECTED")

    def test_blocks_zip_slip_symlink_nested_zip_and_zip_bomb(self) -> None:
        clean_xml = b'<?xml version="1.0"?><Invoice><ID>1</ID></Invoice>'

        zip_slip = _make_zip([("../../etc/evil.xml", clean_xml, zipfile.ZIP_STORED, 0)])
        res_slip = inspect_untrusted_document(
            zip_slip, declared_extension=".zip", declared_mime="application/zip"
        )
        self.assertFalse(res_slip.safe)
        self.assertEqual(res_slip.reason_code, "ZIP_SLIP_PATH_TRAVERSAL")

        symlink_attr = (0o120777 << 16)
        zip_sym = _make_zip([("link.xml", b"/etc/passwd", zipfile.ZIP_STORED, symlink_attr)])
        res_sym = inspect_untrusted_document(
            zip_sym, declared_extension=".zip", declared_mime="application/zip"
        )
        self.assertFalse(res_sym.safe)
        self.assertEqual(res_sym.reason_code, "ZIP_SYMLINK_FORBIDDEN")

        nested_zip = _make_zip([("inner.zip", b"PK\x05\x06" + b"\x00" * 18, zipfile.ZIP_STORED, 0)])
        res_nested = inspect_untrusted_document(
            nested_zip, declared_extension=".zip", declared_mime="application/zip"
        )
        self.assertFalse(res_nested.safe)
        self.assertEqual(res_nested.reason_code, "ZIP_NESTED_ARCHIVE_FORBIDDEN")

        # Yüksek sıkıştırma oranlı (>20x) ZIP bombası
        repetitive_xml = b'<?xml version="1.0"?><Invoice>' + (b"A" * 200_000) + b"</Invoice>"
        zip_bomb = _make_zip([("bomb.xml", repetitive_xml, zipfile.ZIP_DEFLATED, 0)])
        res_bomb = inspect_untrusted_document(
            zip_bomb, declared_extension=".zip", declared_mime="application/zip"
        )
        self.assertFalse(res_bomb.safe)
        self.assertEqual(res_bomb.reason_code, "ZIP_BOMB_COMPRESSION_RATIO")

    def test_isolated_subprocess_scrubs_secrets_and_enforces_timeout(self) -> None:
        os.environ["LEDGERA_TEST_SECRET_MUST_NOT_LEAK"] = "top-secret-value"
        try:
            child_env = inspect_child_env_isolation()
            self.assertNotIn("LEDGERA_TEST_SECRET_MUST_NOT_LEAK", child_env)
        finally:
            os.environ.pop("LEDGERA_TEST_SECRET_MUST_NOT_LEAK", None)

        xml = b'<?xml version="1.0"?><Invoice><ID>TIMEOUT</ID></Invoice>'
        res = run_isolated_inspection(
            xml,
            declared_extension=".xml",
            declared_mime="application/xml",
            limits=IsolationLimits(wall_timeout_seconds=0.25),
            test_sleep_seconds=2.0,
        )
        self.assertFalse(res.safe)
        self.assertTrue(res.quarantine)
        self.assertEqual(res.reason_code, "ISOLATED_PARSER_TIMEOUT")


if __name__ == "__main__":
    unittest.main()
