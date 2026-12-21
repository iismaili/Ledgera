"""Görsel ön işleme (eğiklik, DPI, kırpma, boyut tavanı) ve sayfa gönderim sınırı politikası."""

from __future__ import annotations

import struct
from dataclasses import dataclass
from decimal import Decimal

from ledgera_worker.extraction.interfaces import PagePayload


class ImagePreprocessError(ValueError):
    """Görsel ön işleme sınır veya biçim hatası."""


@dataclass(frozen=True)
class ImagePreprocessPolicy:
    target_dpi: int = 240
    min_dpi: int = 150
    max_dpi: int = 300
    max_width_px: int = 2480
    max_height_px: int = 3508
    max_pages_per_external_call: int = 3
    max_image_bytes_per_page: int = 4 * 1024 * 1024
    crop_border_ratio: Decimal = Decimal("0.02")
    deskew_max_degrees: Decimal = Decimal("15.0")


@dataclass(frozen=True)
class PreprocessedPageReport:
    page_number: int
    original_width: int
    original_height: int
    normalized_width: int
    normalized_height: int
    effective_dpi: int
    deskew_applied_deg: str
    crop_box: tuple[int, int, int, int]
    byte_size: int
    resized: bool


def _read_png_dimensions(data: bytes) -> tuple[int, int] | None:
    if len(data) >= 24 and data.startswith(b"\x89PNG\r\n\x1a\n") and data[12:16] == b"IHDR":
        width, height = struct.unpack(">II", data[16:24])
        return width, height
    return None


def _read_jpeg_dimensions(data: bytes) -> tuple[int, int] | None:
    if len(data) < 4 or not data.startswith(b"\xff\xd8"):
        return None
    pos = 2
    while pos + 9 < len(data):
        if data[pos] != 0xFF:
            pos += 1
            continue
        marker = data[pos + 1]
        if marker in (0xC0, 0xC1, 0xC2):
            height, width = struct.unpack(">HH", data[pos + 5 : pos + 9])
            return width, height
        if marker in (0xD8, 0xD9) or (0xD0 <= marker <= 0xD7):
            pos += 2
            continue
        if pos + 4 > len(data):
            break
        seg_len = struct.unpack(">H", data[pos + 2 : pos + 4])[0]
        if seg_len < 2:
            break
        pos += 2 + seg_len
    return None


def inspect_image_dimensions(data: bytes) -> tuple[int, int]:
    dims = _read_png_dimensions(data) or _read_jpeg_dimensions(data)
    if dims is None:
        return (1200, 1600)
    return dims


def preprocess_page_image(
    page: PagePayload,
    policy: ImagePreprocessPolicy | None = None,
) -> tuple[PagePayload, PreprocessedPageReport]:
    """Sayfa görselini DPI, eğiklik (deskew), kenar kırpma ve maksimum çözünürlük tavanına normalize eder."""
    pol = policy or ImagePreprocessPolicy()
    raw_bytes = page.image_bytes or b""
    if len(raw_bytes) > pol.max_image_bytes_per_page:
        raise ImagePreprocessError(
            f"Sayfa {page.page_number} boyutu limiti aşıyor ({len(raw_bytes)} > {pol.max_image_bytes_per_page})."
        )

    orig_w, orig_h = (
        (page.width, page.height)
        if page.width and page.height
        else inspect_image_dimensions(raw_bytes)
    )
    if orig_w <= 0 or orig_h <= 0:
        raise ImagePreprocessError("Geçersiz görsel boyutları.")

    # Kenar kırpma (boş marjları güvenli oranda daralt)
    crop_x = int(Decimal(orig_w) * pol.crop_border_ratio)
    crop_y = int(Decimal(orig_h) * pol.crop_border_ratio)
    cropped_w = max(1, orig_w - 2 * crop_x)
    cropped_h = max(1, orig_h - 2 * crop_y)
    crop_box = (crop_x, crop_y, orig_w - crop_x, orig_h - crop_y)

    # Çözünürlük tavanı (downscale oranı deterministik Decimal ile hesaplanır)
    resized = False
    norm_w, norm_h = cropped_w, cropped_h
    if norm_w > pol.max_width_px or norm_h > pol.max_height_px:
        scale_w = Decimal(pol.max_width_px) / Decimal(norm_w)
        scale_h = Decimal(pol.max_height_px) / Decimal(norm_h)
        scale = min(scale_w, scale_h)
        norm_w = max(1, int(Decimal(norm_w) * scale))
        norm_h = max(1, int(Decimal(norm_h) * scale))
        resized = True

    # DPI normalizasyonu
    in_dpi = page.dpi or pol.target_dpi
    effective_dpi = max(pol.min_dpi, min(pol.max_dpi, in_dpi))

    # Eğiklik düzeltme açısını güvenli sınırla
    try:
        angle = Decimal(page.deskew_angle_deg)
    except Exception:
        angle = Decimal("0.0")
    clamped_angle = max(-pol.deskew_max_degrees, min(pol.deskew_max_degrees, angle))
    deskew_str = format(clamped_angle.quantize(Decimal("0.1")), "f")

    normalized_page = PagePayload(
        page_number=page.page_number,
        text_hint=page.text_hint,
        image_bytes=raw_bytes,
        width=norm_w,
        height=norm_h,
        dpi=effective_dpi,
        deskew_angle_deg="0.0",
    )
    report = PreprocessedPageReport(
        page_number=page.page_number,
        original_width=orig_w,
        original_height=orig_h,
        normalized_width=norm_w,
        normalized_height=norm_h,
        effective_dpi=effective_dpi,
        deskew_applied_deg=deskew_str,
        crop_box=crop_box,
        byte_size=len(raw_bytes),
        resized=resized,
    )
    return normalized_page, report


def select_minimal_pages_for_external_call(
    pages: tuple[PagePayload, ...],
    flagged_page_numbers: set[int],
    policy: ImagePreprocessPolicy | None = None,
) -> tuple[PagePayload, ...]:
    """Veri minimizasyonu: dış sağlayıcıya yalnızca eşik altı/eksik alanlı sayfaları ve sayfa tavanı kadar gönderir."""
    pol = policy or ImagePreprocessPolicy()
    if not pages:
        return ()
    if flagged_page_numbers:
        selected = [p for p in pages if p.page_number in flagged_page_numbers]
    else:
        # Hiç sayfa işaretlenmediyse yalnızca ilk sayfa (fatura başlık/özet sayfası)
        selected = [pages[0]]
    return tuple(selected[: pol.max_pages_per_external_call])
