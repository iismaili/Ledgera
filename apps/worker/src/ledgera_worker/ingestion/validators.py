"""Güvenilmeyen XML/PDF/görsel/ZIP belgeler için deterministik güvenlik denetleyicisi (FAZ-06)."""

from __future__ import annotations

import base64
import hashlib
import io
import re
import struct
import xml.etree.ElementTree as ET
import zipfile
from dataclasses import asdict, dataclass, field
from typing import Any

MAX_XML_BYTES = 5 * 1024 * 1024
MAX_PDF_OR_IMAGE_BYTES = 20 * 1024 * 1024
MAX_MULTI_DOC_PDF_BYTES = 50 * 1024 * 1024
MAX_ZIP_COMPRESSED_BYTES = 25 * 1024 * 1024
MAX_ZIP_UNCOMPRESSED_BYTES = 100 * 1024 * 1024
MAX_ZIP_COMPRESSION_RATIO = 20.0
MAX_ZIP_ENTRIES = 500
MAX_SINGLE_PDF_PAGES = 25
MAX_MULTI_DOC_PDF_PAGES = 100
MAX_IMAGE_DIMENSION = 16_000
MAX_IMAGE_PIXELS = 100_000_000
MAX_XML_DEPTH = 64
MAX_XML_NODES = 25_000

NESTED_ARCHIVE_RE = re.compile(r"\.(zip|tar|gz|tgz|bz2|xz|7z|rar)$", re.IGNORECASE)
PDF_ACTIVE_TOKENS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("/JavaScript", re.compile(r"/JavaScript\b", re.IGNORECASE)),
    ("/JS", re.compile(r"/JS\s*[\(<]", re.IGNORECASE)),
    ("/OpenAction", re.compile(r"/OpenAction\b", re.IGNORECASE)),
    ("/AA", re.compile(r"/AA\b")),
    ("/Launch", re.compile(r"/Launch\b", re.IGNORECASE)),
    ("/RichMedia", re.compile(r"/RichMedia\b", re.IGNORECASE)),
    ("/EmbeddedFile", re.compile(r"/EmbeddedFile\b", re.IGNORECASE)),
    ("/Filespec", re.compile(r"/Filespec\b", re.IGNORECASE)),
    ("/SubmitForm", re.compile(r"/SubmitForm\b", re.IGNORECASE)),
    ("/GoToR", re.compile(r"/GoToR\b", re.IGNORECASE)),
    ("/ImportData", re.compile(r"/ImportData\b", re.IGNORECASE)),
    ("/XFA", re.compile(r"/XFA\b", re.IGNORECASE)),
)
EMBEDDED_B64_RE = re.compile(
    r"<[^>\s]*EmbeddedDocumentBinaryObject\b[^>]*>([^<]{16,})</[^>\s]*EmbeddedDocumentBinaryObject>",
    re.IGNORECASE,
)

EXTENSION_MIME_MAP: dict[str, set[str]] = {
    ".xml": {"application/xml"},
    ".pdf": {"application/pdf"},
    ".jpg": {"image/jpeg"},
    ".jpeg": {"image/jpeg"},
    ".png": {"image/png"},
    ".webp": {"image/webp"},
    ".tif": {"image/tiff"},
    ".tiff": {"image/tiff"},
    ".zip": {"application/zip"},
}


@dataclass(frozen=True)
class DocumentInspectionResult:
    safe: bool
    quarantine: bool
    reason_code: str | None = None
    detail: str | None = None
    detected_mime: str | None = None
    sha256: str = ""
    size_bytes: int = 0
    page_count: int | None = None
    width: int | None = None
    height: int | None = None
    root_tag: str | None = None
    valid_zip_entries: list[dict[str, Any]] = field(default_factory=list)
    rejected_zip_entries: list[dict[str, str]] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def detect_magic_mime(data: bytes) -> str | None:
    if len(data) < 4:
        return None
    if data[:5] == b"%PDF-":
        return "application/pdf"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data[:4] in (b"II*\x00", b"MM\x00*"):
        return "image/tiff"
    if data[:4] in (b"PK\x03\x04", b"PK\x05\x06"):
        return "application/zip"

    probe = data[:2048]
    if b"\x00" not in probe:
        try:
            text = probe.decode("utf-8-sig", errors="strict").lstrip()
        except UnicodeDecodeError:
            return None
        if text.startswith("<?xml") or re.match(r"^<[A-Za-z_][A-Za-z0-9_.:-]*", text):
            if re.match(r"^<(?:!doctype\s+html|html\b|svg\b|script\b)", text, re.IGNORECASE):
                return None
            return "application/xml"
    return None


def inspect_xml_bytes(data: bytes) -> DocumentInspectionResult:
    digest = hashlib.sha256(data).hexdigest()
    if len(data) == 0 or len(data) > MAX_XML_BYTES:
        return DocumentInspectionResult(
            safe=False,
            quarantine=True,
            reason_code="XML_SIZE_LIMIT_EXCEEDED",
            detected_mime="application/xml",
            sha256=digest,
            size_bytes=len(data),
        )
    if b"\x00" in data:
        return DocumentInspectionResult(
            safe=False,
            quarantine=True,
            reason_code="XML_BINARY_CONTENT_REJECTED",
            detected_mime="application/xml",
            sha256=digest,
            size_bytes=len(data),
        )
    try:
        text = data.decode("utf-8-sig", errors="strict")
    except UnicodeDecodeError:
        return DocumentInspectionResult(
            safe=False,
            quarantine=True,
            reason_code="XML_INVALID_UTF8",
            detected_mime="application/xml",
            sha256=digest,
            size_bytes=len(data),
        )

    # XXE / DTD / ENTITY / XSLT / HTML-SVG polyglot engeli (parser'a girmeden)
    if re.search(r"<!\s*DOCTYPE\b", text, re.IGNORECASE):
        return DocumentInspectionResult(
            safe=False,
            quarantine=True,
            reason_code="XML_XXE_DOCTYPE_FORBIDDEN",
            detail="DOCTYPE yasaktır (XXE/SSRF koruması).",
            detected_mime="application/xml",
            sha256=digest,
            size_bytes=len(data),
        )
    if re.search(r"<!\s*ENTITY\b", text, re.IGNORECASE):
        return DocumentInspectionResult(
            safe=False,
            quarantine=True,
            reason_code="XML_XXE_ENTITY_FORBIDDEN",
            detail="ENTITY yasaktır (XXE/billion laughs koruması).",
            detected_mime="application/xml",
            sha256=digest,
            size_bytes=len(data),
        )
    if re.search(r"<\?\s*xml-stylesheet\b", text, re.IGNORECASE):
        return DocumentInspectionResult(
            safe=False,
            quarantine=True,
            reason_code="XML_STYLESHEET_PI_FORBIDDEN",
            detected_mime="application/xml",
            sha256=digest,
            size_bytes=len(data),
        )
    if re.search(r"<\s*(?:script|html|iframe|object|embed|svg)\b", text, re.IGNORECASE):
        return DocumentInspectionResult(
            safe=False,
            quarantine=True,
            reason_code="XML_POLYGLOT_ACTIVE_TAG_FORBIDDEN",
            detected_mime="application/xml",
            sha256=digest,
            size_bytes=len(data),
        )

    for match in EMBEDDED_B64_RE.finditer(text):
        raw_b64 = re.sub(r"\s+", "", match.group(1))
        if 0 < len(raw_b64) <= 2 * 1024 * 1024:
            try:
                decoded = base64.b64decode(raw_b64, validate=False).decode("utf-8", errors="ignore")
            except Exception:
                decoded = ""
            if re.search(r"<script\b|javascript:|vbscript:|onload\s*=|onerror\s*=", decoded, re.IGNORECASE):
                return DocumentInspectionResult(
                    safe=False,
                    quarantine=True,
                    reason_code="UBL_EMBEDDED_XSLT_SCRIPT_FORBIDDEN",
                    detected_mime="application/xml",
                    sha256=digest,
                    size_bytes=len(data),
                )

    # Güvenli iteratif ayrıştırma (harici varlık çözücüsü yok + derinlik/düğüm sınırı)
    depth = 0
    nodes = 0
    root_tag: str | None = None
    try:
        for event, elem in ET.iterparse(io.BytesIO(text.encode("utf-8")), events=("start", "end")):
            if event == "start":
                nodes += 1
                depth += 1
                if root_tag is None:
                    root_tag = elem.tag
                if nodes > MAX_XML_NODES:
                    return DocumentInspectionResult(
                        safe=False,
                        quarantine=True,
                        reason_code="XML_NODE_LIMIT_EXCEEDED",
                        detected_mime="application/xml",
                        sha256=digest,
                        size_bytes=len(data),
                    )
                if depth > MAX_XML_DEPTH:
                    return DocumentInspectionResult(
                        safe=False,
                        quarantine=True,
                        reason_code="XML_DEPTH_LIMIT_EXCEEDED",
                        detected_mime="application/xml",
                        sha256=digest,
                        size_bytes=len(data),
                    )
            else:
                depth -= 1
                elem.clear()
    except ET.ParseError:
        return DocumentInspectionResult(
            safe=False,
            quarantine=True,
            reason_code="XML_MALFORMED_STRUCTURE",
            detected_mime="application/xml",
            sha256=digest,
            size_bytes=len(data),
        )

    return DocumentInspectionResult(
        safe=True,
        quarantine=False,
        detected_mime="application/xml",
        sha256=digest,
        size_bytes=len(data),
        root_tag=root_tag,
    )


def inspect_pdf_bytes(data: bytes, *, is_multi_doc_pdf: bool = False) -> DocumentInspectionResult:
    digest = hashlib.sha256(data).hexdigest()
    max_bytes = MAX_MULTI_DOC_PDF_BYTES if is_multi_doc_pdf else MAX_PDF_OR_IMAGE_BYTES
    if len(data) == 0 or len(data) > max_bytes:
        return DocumentInspectionResult(
            safe=False,
            quarantine=False,
            reason_code="FILE_TOO_LARGE",
            detected_mime="application/pdf",
            sha256=digest,
            size_bytes=len(data),
        )
    if data[:5] != b"%PDF-":
        return DocumentInspectionResult(
            safe=False,
            quarantine=True,
            reason_code="PDF_INVALID_HEADER",
            detected_mime=None,
            sha256=digest,
            size_bytes=len(data),
        )
    if b"PK\x05\x06" in data and b"PK\x01\x02" in data:
        return DocumentInspectionResult(
            safe=False,
            quarantine=True,
            reason_code="POLYGLOT_PDF_ZIP_DETECTED",
            detected_mime="application/pdf",
            sha256=digest,
            size_bytes=len(data),
        )

    latin1 = data.decode("latin-1")
    for token, pattern in PDF_ACTIVE_TOKENS:
        if pattern.search(latin1):
            return DocumentInspectionResult(
                safe=False,
                quarantine=True,
                reason_code="PDF_ACTIVE_CONTENT_FORBIDDEN",
                detail=f"PDF aktif içerik yasaktır: {token}",
                detected_mime="application/pdf",
                sha256=digest,
                size_bytes=len(data),
            )

    page_matches = re.findall(r"/Type\s*/Page\b(?!s)", latin1)
    count_hints = [int(m) for m in re.findall(r"/Type\s*/Pages[\s\S]{0,120}?/Count\s+(\d+)", latin1)]
    page_count = max(len(page_matches), max(count_hints) if count_hints else 0)
    if page_count <= 0:
        return DocumentInspectionResult(
            safe=False,
            quarantine=True,
            reason_code="PDF_NO_PAGES_DETECTED",
            detected_mime="application/pdf",
            sha256=digest,
            size_bytes=len(data),
        )

    page_limit = MAX_MULTI_DOC_PDF_PAGES if is_multi_doc_pdf else MAX_SINGLE_PDF_PAGES
    if page_count > page_limit:
        return DocumentInspectionResult(
            safe=False,
            quarantine=False,
            reason_code="PDF_PAGE_LIMIT_EXCEEDED",
            detail=f"PDF sayfa sayısı ({page_count}) limiti ({page_limit}) aşıyor.",
            detected_mime="application/pdf",
            sha256=digest,
            size_bytes=len(data),
            page_count=page_count,
        )

    return DocumentInspectionResult(
        safe=True,
        quarantine=False,
        detected_mime="application/pdf",
        sha256=digest,
        size_bytes=len(data),
        page_count=page_count,
    )


def _parse_jpeg_dimensions(data: bytes) -> tuple[int, int] | None:
    offset = 2
    while offset + 4 < len(data):
        if data[offset] != 0xFF:
            break
        marker = data[offset + 1]
        if marker in (0xD9, 0xDA):
            break
        seg_len = struct.unpack(">H", data[offset + 2 : offset + 4])[0]
        if seg_len < 2 or offset + 2 + seg_len > len(data):
            break
        if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
            if offset + 9 <= len(data):
                height, width = struct.unpack(">HH", data[offset + 5 : offset + 9])
                return (width, height)
        offset += 2 + seg_len
    return None


def inspect_image_bytes(data: bytes, detected_mime: str) -> DocumentInspectionResult:
    digest = hashlib.sha256(data).hexdigest()
    if len(data) == 0 or len(data) > MAX_PDF_OR_IMAGE_BYTES:
        return DocumentInspectionResult(
            safe=False,
            quarantine=False,
            reason_code="FILE_TOO_LARGE",
            detected_mime=detected_mime,
            sha256=digest,
            size_bytes=len(data),
        )

    tail = data[-4096:].decode("latin-1")
    if re.search(r"<script\b|<!doctype\s+html|<html\b", tail, re.IGNORECASE):
        return DocumentInspectionResult(
            safe=False,
            quarantine=True,
            reason_code="POLYGLOT_IMAGE_SCRIPT_DETECTED",
            detected_mime=detected_mime,
            sha256=digest,
            size_bytes=len(data),
        )

    dims: tuple[int, int] | None = None
    if detected_mime == "image/png" and len(data) >= 24 and data[12:16] == b"IHDR":
        dims = struct.unpack(">II", data[16:24])
    elif detected_mime == "image/jpeg":
        dims = _parse_jpeg_dimensions(data)
    elif detected_mime == "image/webp" and len(data) >= 30 and data[12:16] == b"VP8X":
        w = 1 + (data[24] | (data[25] << 8) | (data[26] << 16))
        h = 1 + (data[27] | (data[28] << 8) | (data[29] << 16))
        dims = (w, h)

    if dims is not None:
        w, h = dims
        if w <= 0 or h <= 0:
            return DocumentInspectionResult(
                safe=False,
                quarantine=True,
                reason_code="IMAGE_CORRUPT_DIMENSIONS",
                detected_mime=detected_mime,
                sha256=digest,
                size_bytes=len(data),
            )
        if w > MAX_IMAGE_DIMENSION or h > MAX_IMAGE_DIMENSION or w * h > MAX_IMAGE_PIXELS:
            return DocumentInspectionResult(
                safe=False,
                quarantine=True,
                reason_code="IMAGE_PIXEL_BOMB_DETECTED",
                detected_mime=detected_mime,
                sha256=digest,
                size_bytes=len(data),
                width=w,
                height=h,
            )

    return DocumentInspectionResult(
        safe=True,
        quarantine=False,
        detected_mime=detected_mime,
        sha256=digest,
        size_bytes=len(data),
        width=dims[0] if dims else None,
        height=dims[1] if dims else None,
    )


def inspect_zip_bytes(data: bytes) -> DocumentInspectionResult:
    digest = hashlib.sha256(data).hexdigest()
    if len(data) == 0 or len(data) > MAX_ZIP_COMPRESSED_BYTES:
        return DocumentInspectionResult(
            safe=False,
            quarantine=True,
            reason_code="ZIP_COMPRESSED_SIZE_LIMIT_EXCEEDED",
            detected_mime="application/zip",
            sha256=digest,
            size_bytes=len(data),
        )

    try:
        zf = zipfile.ZipFile(io.BytesIO(data), "r")
    except zipfile.BadZipFile:
        return DocumentInspectionResult(
            safe=False,
            quarantine=True,
            reason_code="ZIP_CORRUPT_ARCHIVE",
            detected_mime="application/zip",
            sha256=digest,
            size_bytes=len(data),
        )

    valid_entries: list[dict[str, Any]] = []
    rejected_entries: list[dict[str, str]] = []
    total_uncompressed = 0

    with zf:
        infos = zf.infolist()
        if len(infos) > MAX_ZIP_ENTRIES:
            return DocumentInspectionResult(
                safe=False,
                quarantine=True,
                reason_code="ZIP_ENTRY_COUNT_LIMIT_EXCEEDED",
                detected_mime="application/zip",
                sha256=digest,
                size_bytes=len(data),
            )

        for info in infos:
            name = info.filename
            if (
                ".." in name
                or name.startswith("/")
                or "\\" in name
                or "\x00" in name
                or re.match(r"^[A-Za-z]:", name)
            ):
                return DocumentInspectionResult(
                    safe=False,
                    quarantine=True,
                    reason_code="ZIP_SLIP_PATH_TRAVERSAL",
                    detected_mime="application/zip",
                    sha256=digest,
                    size_bytes=len(data),
                )

            unix_mode = (info.external_attr >> 16) & 0o170000
            if unix_mode == 0o120000:
                return DocumentInspectionResult(
                    safe=False,
                    quarantine=True,
                    reason_code="ZIP_SYMLINK_FORBIDDEN",
                    detected_mime="application/zip",
                    sha256=digest,
                    size_bytes=len(data),
                )

            if info.is_dir():
                continue

            if NESTED_ARCHIVE_RE.search(name):
                return DocumentInspectionResult(
                    safe=False,
                    quarantine=True,
                    reason_code="ZIP_NESTED_ARCHIVE_FORBIDDEN",
                    detected_mime="application/zip",
                    sha256=digest,
                    size_bytes=len(data),
                )

            if not name.lower().endswith(".xml"):
                return DocumentInspectionResult(
                    safe=False,
                    quarantine=True,
                    reason_code="ZIP_NON_XML_ENTRY_FORBIDDEN",
                    detected_mime="application/zip",
                    sha256=digest,
                    size_bytes=len(data),
                )

            if info.file_size > MAX_XML_BYTES or total_uncompressed + info.file_size > MAX_ZIP_UNCOMPRESSED_BYTES:
                return DocumentInspectionResult(
                    safe=False,
                    quarantine=True,
                    reason_code="ZIP_BOMB_UNCOMPRESSED_LIMIT",
                    detected_mime="application/zip",
                    sha256=digest,
                    size_bytes=len(data),
                )

            if info.compress_size > 0 and (info.file_size / info.compress_size) > MAX_ZIP_COMPRESSION_RATIO:
                return DocumentInspectionResult(
                    safe=False,
                    quarantine=True,
                    reason_code="ZIP_BOMB_COMPRESSION_RATIO",
                    detected_mime="application/zip",
                    sha256=digest,
                    size_bytes=len(data),
                )

            # Parçalı okuma ile sahte ZIP başlığına karşı kesin bellek tavanı
            entry_limit = min(MAX_XML_BYTES, MAX_ZIP_UNCOMPRESSED_BYTES - total_uncompressed)
            chunks: list[bytes] = []
            read_so_far = 0
            with zf.open(info, "r") as stream:
                while True:
                    chunk = stream.read(65_536)
                    if not chunk:
                        break
                    read_so_far += len(chunk)
                    if read_so_far > entry_limit:
                        return DocumentInspectionResult(
                            safe=False,
                            quarantine=True,
                            reason_code="ZIP_BOMB_DECOMPRESSION_LIMIT",
                            detected_mime="application/zip",
                            sha256=digest,
                            size_bytes=len(data),
                        )
                    chunks.append(chunk)

            extracted = b"".join(chunks)
            total_uncompressed += len(extracted)
            if info.compress_size > 0 and (len(extracted) / info.compress_size) > MAX_ZIP_COMPRESSION_RATIO:
                return DocumentInspectionResult(
                    safe=False,
                    quarantine=True,
                    reason_code="ZIP_BOMB_COMPRESSION_RATIO",
                    detected_mime="application/zip",
                    sha256=digest,
                    size_bytes=len(data),
                )

            xml_res = inspect_xml_bytes(extracted)
            base_name = name.rsplit("/", 1)[-1]
            if not xml_res.safe:
                rejected_entries.append(
                    {"entryName": base_name, "reasonCode": xml_res.reason_code or "XML_UNSAFE"}
                )
            else:
                valid_entries.append(
                    {
                        "entryName": base_name,
                        "sha256": xml_res.sha256,
                        "sizeBytes": xml_res.size_bytes,
                        "rootTag": xml_res.root_tag,
                    }
                )

    return DocumentInspectionResult(
        safe=True,
        quarantine=False,
        detected_mime="application/zip",
        sha256=digest,
        size_bytes=len(data),
        valid_zip_entries=valid_entries,
        rejected_zip_entries=rejected_entries,
    )


def inspect_untrusted_document(
    data: bytes,
    *,
    declared_extension: str,
    declared_mime: str,
    is_multi_doc_pdf: bool = False,
) -> DocumentInspectionResult:
    digest = hashlib.sha256(data).hexdigest()
    ext = declared_extension.strip().lower()
    if ext not in EXTENSION_MIME_MAP:
        return DocumentInspectionResult(
            safe=False,
            quarantine=True,
            reason_code="UNSUPPORTED_FILE_EXTENSION",
            sha256=digest,
            size_bytes=len(data),
        )

    detected_mime = detect_magic_mime(data)
    if detected_mime is None or detected_mime not in EXTENSION_MIME_MAP[ext]:
        return DocumentInspectionResult(
            safe=False,
            quarantine=True,
            reason_code="MAGIC_BYTE_MIME_MISMATCH",
            detail=f"Beklenen {ext} ({declared_mime}), tespit edilen: {detected_mime}",
            detected_mime=detected_mime,
            sha256=digest,
            size_bytes=len(data),
        )

    if detected_mime == "application/xml":
        return inspect_xml_bytes(data)
    if detected_mime == "application/pdf":
        return inspect_pdf_bytes(data, is_multi_doc_pdf=is_multi_doc_pdf)
    if detected_mime == "application/zip":
        return inspect_zip_bytes(data)
    if detected_mime.startswith("image/"):
        return inspect_image_bytes(data, detected_mime)

    return DocumentInspectionResult(
        safe=False,
        quarantine=True,
        reason_code="UNSUPPORTED_MIME_TYPE",
        detected_mime=detected_mime,
        sha256=digest,
        size_bytes=len(data),
    )
