import type { BoundingBox } from './prototype-types';

const UNSAFE_CONTROL_AND_BIDI_RE =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g;

/**
 * OCR çıktısı, XML içeriği ve kullanıcı metinleri güvenilmeyen veridir.
 * Kontrol ve bidi-spoofing karakterlerini temizler; ham HTML asla render edilmez.
 */
export function sanitizeUntrustedText(raw: string, maxLength = 20000): string {
  const cleaned = raw.replace(UNSAFE_CONTROL_AND_BIDI_RE, '');
  if (cleaned.length <= maxLength) {
    return cleaned;
  }
  return `${cleaned.slice(0, maxLength)}\n[... güvenlik limiti nedeniyle kırpıldı ...]`;
}

export interface SafeXmlLine {
  readonly lineNumber: number;
  readonly text: string;
  readonly matchedFieldKey?: string;
}

/**
 * XML belgesini DTD/XXE çalıştırmadan salt satır dizisi olarak güvenli önizlemeye hazırlar.
 */
export function parseSafeXmlPreviewLines(
  xmlSource: string,
  fieldValues: ReadonlyArray<{ key: string; value: string }>,
): SafeXmlLine[] {
  const safeText = sanitizeUntrustedText(xmlSource);
  const rawLines = safeText.split(/\r?\n/);

  return rawLines.map((line, index) => {
    const matched = fieldValues.find(
      (field) => field.value.trim().length >= 3 && line.includes(field.value.trim()),
    );
    return {
      lineNumber: index + 1,
      text: line,
      matchedFieldKey: matched?.key,
    };
  });
}

/**
 * Güvenilmeyen OCR bbox koordinatlarını SVG önizleme tuvaline güvenli biçimde sınırlar.
 */
export function clampBoundingBox(
  bbox: BoundingBox,
  viewWidth: number,
  viewHeight: number,
): BoundingBox {
  const safeW = Math.max(1, viewWidth);
  const safeH = Math.max(1, viewHeight);
  const x = Number.isFinite(bbox.x) ? Math.min(Math.max(0, bbox.x), safeW - 1) : 0;
  const y = Number.isFinite(bbox.y) ? Math.min(Math.max(0, bbox.y), safeH - 1) : 0;
  const width = Number.isFinite(bbox.width) ? Math.min(Math.max(1, bbox.width), safeW - x) : 1;
  const height = Number.isFinite(bbox.height) ? Math.min(Math.max(1, bbox.height), safeH - y) : 1;

  return { x, y, width, height };
}
