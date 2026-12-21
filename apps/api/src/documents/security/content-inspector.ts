import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import {
  ALLOWED_DOCUMENT_EXTENSIONS,
  ALLOWED_DOCUMENT_MIME_TYPES,
  DOCUMENT_UPLOAD_LIMITS,
  type DocumentType,
} from '@ledgera/contracts';

const ALLOWED_EXTENSION_SET = new Set<string>(ALLOWED_DOCUMENT_EXTENSIONS);
const ALLOWED_MIME_SET = new Set<string>(ALLOWED_DOCUMENT_MIME_TYPES);

const EXTENSION_ALLOWED_MIMES: Readonly<Record<string, ReadonlySet<string>>> = {
  '.xml': new Set(['application/xml', 'text/xml']),
  '.pdf': new Set(['application/pdf']),
  '.jpg': new Set(['image/jpeg']),
  '.jpeg': new Set(['image/jpeg']),
  '.png': new Set(['image/png']),
  '.webp': new Set(['image/webp']),
  '.tif': new Set(['image/tiff']),
  '.tiff': new Set(['image/tiff']),
  '.zip': new Set(['application/zip']),
};

const NESTED_ARCHIVE_RE = /\.(zip|tar|gz|tgz|bz2|xz|7z|rar)$/i;
const PDF_ACTIVE_CONTENT_PATTERNS: ReadonlyArray<{ token: string; pattern: RegExp }> = [
  { token: '/JavaScript', pattern: /\/JavaScript\b/i },
  { token: '/JS', pattern: /\/JS\s*[(<]/i },
  { token: '/OpenAction', pattern: /\/OpenAction\b/i },
  { token: '/AA', pattern: /\/AA\b/ },
  { token: '/Launch', pattern: /\/Launch\b/i },
  { token: '/RichMedia', pattern: /\/RichMedia\b/i },
  { token: '/EmbeddedFile', pattern: /\/EmbeddedFile\b/i },
  { token: '/Filespec', pattern: /\/Filespec\b/i },
  { token: '/SubmitForm', pattern: /\/SubmitForm\b/i },
  { token: '/GoToR', pattern: /\/GoToR\b/i },
  { token: '/ImportData', pattern: /\/ImportData\b/i },
  { token: '/XFA', pattern: /\/XFA\b/i },
];

export interface SanitizedFileNameResult {
  readonly safeFileName: string;
  readonly extension: string;
  readonly hadSuspiciousPathTokens: boolean;
}

/**
 * Kullanıcı dosya adını yalnızca görüntüleme/Content-Disposition için temizler.
 * Depolama anahtarı (S3 object key) olarak ASLA kullanılmaz.
 */
export function inspectAndSanitizeFileName(rawFileName: string): SanitizedFileNameResult {
  const raw = rawFileName ?? '';
  const hadSuspiciousPathTokens =
    raw.includes('..') ||
    raw.includes('/') ||
    raw.includes('\\') ||
    raw.includes('\0') ||
    /[\u202a-\u202e\u2066-\u2069]/.test(raw) ||
    // eslint-disable-next-line no-control-regex
    /[\x00-\x1f\x7f]/.test(raw);

  // Sadece son yol segmentini al, kontrol/bidi karakterlerini temizle
  const baseSegment = raw
    .split(/[/\\]/)
    .pop()
    // eslint-disable-next-line no-control-regex
    ?.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim();

  const cleaned = (baseSegment ?? '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+/, '')
    .slice(0, 140);

  const dotIdx = cleaned.lastIndexOf('.');
  const extension = dotIdx > 0 ? cleaned.slice(dotIdx).toLowerCase() : '';
  const safeFileName = cleaned.length > 0 ? cleaned : 'document.bin';

  return { safeFileName, extension, hadSuspiciousPathTokens };
}

export function buildSafeContentDisposition(safeFileName: string): string {
  const asciiFallback =
    safeFileName.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'document.bin';
  const rfc5987 = encodeURIComponent(asciiFallback).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${rfc5987}`;
}

export function validateDeclaredUploadMetadata(input: {
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  isMultiDocPdf?: boolean;
}): {
  ok: boolean;
  code?: string;
  message?: string;
  safeFileName: string;
  extension: string;
  documentType: DocumentType;
  maxAllowedBytes: number;
} {
  const sanitized = inspectAndSanitizeFileName(input.fileName);
  if (sanitized.hadSuspiciousPathTokens) {
    return {
      ok: false,
      code: 'UNSAFE_FILENAME_PATH_TRAVERSAL',
      message: 'Dosya adı geçersiz yol veya kontrol karakteri içeriyor.',
      safeFileName: sanitized.safeFileName,
      extension: sanitized.extension,
      documentType: 'UNKNOWN',
      maxAllowedBytes: 0,
    };
  }

  if (!ALLOWED_EXTENSION_SET.has(sanitized.extension)) {
    return {
      ok: false,
      code: 'UNSUPPORTED_FILE_EXTENSION',
      message: `Desteklenmeyen dosya uzantısı: ${sanitized.extension || '(yok)'}`,
      safeFileName: sanitized.safeFileName,
      extension: sanitized.extension,
      documentType: 'UNKNOWN',
      maxAllowedBytes: 0,
    };
  }

  const normalizedMime = (input.mimeType ?? '').trim().toLowerCase().split(';')[0] ?? '';
  if (!ALLOWED_MIME_SET.has(normalizedMime)) {
    return {
      ok: false,
      code: 'UNSUPPORTED_MIME_TYPE',
      message: `Desteklenmeyen MIME türü: ${normalizedMime || '(boş)'}`,
      safeFileName: sanitized.safeFileName,
      extension: sanitized.extension,
      documentType: 'UNKNOWN',
      maxAllowedBytes: 0,
    };
  }

  const expectedMimes = EXTENSION_ALLOWED_MIMES[sanitized.extension];
  if (!expectedMimes || !expectedMimes.has(normalizedMime)) {
    return {
      ok: false,
      code: 'EXTENSION_MIME_MISMATCH',
      message: 'Dosya uzantısı ile beyan edilen MIME türü uyuşmuyor.',
      safeFileName: sanitized.safeFileName,
      extension: sanitized.extension,
      documentType: 'UNKNOWN',
      maxAllowedBytes: 0,
    };
  }

  let documentType: DocumentType = 'UNKNOWN';
  let maxAllowedBytes: number = DOCUMENT_UPLOAD_LIMITS.maxPdfOrImageBytes;
  if (sanitized.extension === '.xml') {
    documentType = 'UBL_TR_XML';
    maxAllowedBytes = DOCUMENT_UPLOAD_LIMITS.maxXmlBytes;
  } else if (sanitized.extension === '.pdf') {
    documentType = input.isMultiDocPdf ? 'MULTI_DOC_PDF' : 'PDF_INVOICE';
    maxAllowedBytes = input.isMultiDocPdf
      ? DOCUMENT_UPLOAD_LIMITS.maxMultiDocPdfBytes
      : DOCUMENT_UPLOAD_LIMITS.maxPdfOrImageBytes;
  } else if (sanitized.extension === '.zip') {
    documentType = 'ZIP_XML_BATCH';
    maxAllowedBytes = DOCUMENT_UPLOAD_LIMITS.maxZipCompressedBytes;
  } else {
    documentType = 'IMAGE_RECEIPT';
    maxAllowedBytes = DOCUMENT_UPLOAD_LIMITS.maxPdfOrImageBytes;
  }

  if (!Number.isInteger(input.sizeBytes) || input.sizeBytes <= 0) {
    return {
      ok: false,
      code: 'INVALID_FILE_SIZE',
      message: 'Dosya boyutu pozitif bir tam sayı olmalıdır.',
      safeFileName: sanitized.safeFileName,
      extension: sanitized.extension,
      documentType,
      maxAllowedBytes,
    };
  }

  if (input.sizeBytes > maxAllowedBytes) {
    return {
      ok: false,
      code: 'FILE_TOO_LARGE',
      message: `Dosya boyutu üst sınırı aşıyor (maksimum ${maxAllowedBytes} bayt).`,
      safeFileName: sanitized.safeFileName,
      extension: sanitized.extension,
      documentType,
      maxAllowedBytes,
    };
  }

  return {
    ok: true,
    safeFileName: sanitized.safeFileName,
    extension: sanitized.extension,
    documentType,
    maxAllowedBytes,
  };
}

export function detectMagicMime(buffer: Buffer): string | null {
  if (buffer.length < 4) {
    return null;
  }

  // PDF: %PDF- (tam başta olmalı — polyglot önleme)
  if (
    buffer.length >= 5 &&
    buffer[0] === 0x25 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x44 &&
    buffer[3] === 0x46 &&
    buffer[4] === 0x2d
  ) {
    return 'application/pdf';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }

  // WEBP: RIFF....WEBP
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }

  // TIFF: II*\0 or MM\0*
  if (
    (buffer[0] === 0x49 && buffer[1] === 0x49 && buffer[2] === 0x2a && buffer[3] === 0x00) ||
    (buffer[0] === 0x4d && buffer[1] === 0x4d && buffer[2] === 0x00 && buffer[3] === 0x2a)
  ) {
    return 'image/tiff';
  }

  // ZIP: PK\x03\x04 or PK\x05\x06 (empty zip)
  if (
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    ((buffer[2] === 0x03 && buffer[3] === 0x04) || (buffer[2] === 0x05 && buffer[3] === 0x06))
  ) {
    return 'application/zip';
  }

  // XML: UTF-8 metin ve isteğe bağlı BOM sonrası `<?xml` veya `<` kök etiketi (ikili 0x00 yok)
  const probeSlice = buffer.subarray(0, Math.min(buffer.length, 2048));
  if (!probeSlice.includes(0x00)) {
    let text = probeSlice.toString('utf8');
    if (text.charCodeAt(0) === 0xfeff) {
      text = text.slice(1);
    }
    const trimmed = text.trimStart();
    if (trimmed.startsWith('<?xml') || /^<[A-Za-z_][A-Za-z0-9_.:-]*/.test(trimmed)) {
      // HTML / SVG polyglot reddi
      if (/^<(?:!doctype\s+html|html\b|svg\b|script\b)/i.test(trimmed)) {
        return null;
      }
      return 'application/xml';
    }
  }

  return null;
}

export interface XmlInspectionResult {
  readonly safe: boolean;
  readonly reasonCode?: string;
  readonly detail?: string;
}

export function inspectXmlSafety(buffer: Buffer): XmlInspectionResult {
  if (buffer.length === 0 || buffer.length > DOCUMENT_UPLOAD_LIMITS.maxXmlBytes) {
    return { safe: false, reasonCode: 'XML_SIZE_LIMIT_EXCEEDED' };
  }
  if (buffer.includes(0x00)) {
    return { safe: false, reasonCode: 'XML_BINARY_CONTENT_REJECTED' };
  }

  let text = buffer.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  const trimmed = text.trim();
  if (!trimmed.startsWith('<') || !trimmed.endsWith('>')) {
    return { safe: false, reasonCode: 'XML_MALFORMED_STRUCTURE' };
  }

  // XXE, DTD, harici varlık, billion laughs, XSLT enjeksiyonu ve HTML/SVG polyglot reddi
  if (/<!\s*DOCTYPE\b/i.test(text)) {
    return { safe: false, reasonCode: 'XML_XXE_DOCTYPE_FORBIDDEN', detail: 'DOCTYPE yasaktır.' };
  }
  if (/<!\s*ENTITY\b/i.test(text)) {
    return { safe: false, reasonCode: 'XML_XXE_ENTITY_FORBIDDEN', detail: 'ENTITY yasaktır.' };
  }
  if (/<\?\s*xml-stylesheet\b/i.test(text)) {
    return { safe: false, reasonCode: 'XML_STYLESHEET_PI_FORBIDDEN' };
  }
  if (/<\s*(?:script|html|iframe|object|embed|svg)\b/i.test(text)) {
    return { safe: false, reasonCode: 'XML_POLYGLOT_ACTIVE_TAG_FORBIDDEN' };
  }

  // UBL-TR gömülü base64 XSLT / script içerik kontrolü
  const embeddedB64Re =
    /<[^>\s]*EmbeddedDocumentBinaryObject\b[^>]*>([^<]{16,})<\/[^>\s]*EmbeddedDocumentBinaryObject>/gi;
  let b64Match: RegExpExecArray | null;
  while ((b64Match = embeddedB64Re.exec(text)) !== null) {
    const rawB64 = (b64Match[1] ?? '').replace(/\s+/g, '');
    if (rawB64.length > 0 && rawB64.length <= 2 * 1024 * 1024) {
      const decoded = Buffer.from(rawB64, 'base64').toString('utf8');
      if (/<script\b|javascript:|vbscript:|onload\s*=|onerror\s*=/i.test(decoded)) {
        return {
          safe: false,
          reasonCode: 'UBL_EMBEDDED_XSLT_SCRIPT_FORBIDDEN',
          detail: 'UBL-TR gömülü belgede aktif betik tespit edildi.',
        };
      }
    }
  }

  // Derinlik ve düğüm sayısı denetimi (billion laughs / DoS önleme)
  const MAX_DEPTH = 64;
  const MAX_NODES = 25_000;
  let depth = 0;
  let nodes = 0;
  const tagRe = /<(\/?)([A-Za-z_][A-Za-z0-9_.:-]*)(?:\s[^<>]*?)?(\/?)>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(text)) !== null) {
    const isClosing = match[1] === '/';
    const isSelfClosing = match[3] === '/';
    if (!isClosing) {
      nodes += 1;
      if (nodes > MAX_NODES) {
        return { safe: false, reasonCode: 'XML_NODE_LIMIT_EXCEEDED' };
      }
      if (!isSelfClosing) {
        depth += 1;
        if (depth > MAX_DEPTH) {
          return { safe: false, reasonCode: 'XML_DEPTH_LIMIT_EXCEEDED' };
        }
      }
    } else {
      depth -= 1;
      if (depth < 0) {
        return { safe: false, reasonCode: 'XML_UNBALANCED_TAGS' };
      }
    }
  }
  if (nodes === 0 || depth !== 0) {
    return { safe: false, reasonCode: 'XML_MALFORMED_STRUCTURE' };
  }

  return { safe: true };
}

export interface PdfInspectionResult {
  readonly safe: boolean;
  readonly reasonCode?: string;
  readonly detail?: string;
  readonly pageCount: number;
}

export function inspectPdfSafety(
  buffer: Buffer,
  options: { isMultiDocPdf: boolean },
): PdfInspectionResult {
  const maxBytes = options.isMultiDocPdf
    ? DOCUMENT_UPLOAD_LIMITS.maxMultiDocPdfBytes
    : DOCUMENT_UPLOAD_LIMITS.maxPdfOrImageBytes;
  if (buffer.length === 0 || buffer.length > maxBytes) {
    return { safe: false, reasonCode: 'FILE_TOO_LARGE', pageCount: 0 };
  }

  if (buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
    return { safe: false, reasonCode: 'PDF_INVALID_HEADER', pageCount: 0 };
  }

  // Polyglot PDF+ZIP kontrolü (PDF gövdesinde gömülü PKZIP merkezi dizin imzası)
  if (
    buffer.includes(Buffer.from([0x50, 0x4b, 0x05, 0x06])) &&
    buffer.includes(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
  ) {
    return {
      safe: false,
      reasonCode: 'POLYGLOT_PDF_ZIP_DETECTED',
      detail: 'PDF içinde gömülü ZIP arşivi tespit edildi.',
      pageCount: 0,
    };
  }

  const latin1 = buffer.toString('latin1');

  // Aktif içerik kontrolü
  for (const check of PDF_ACTIVE_CONTENT_PATTERNS) {
    if (check.pattern.test(latin1)) {
      return {
        safe: false,
        reasonCode: 'PDF_ACTIVE_CONTENT_FORBIDDEN',
        detail: `PDF aktif içerik belirteci yasaktır: ${check.token}`,
        pageCount: 0,
      };
    }
  }

  // Sayfa sayımı: /Type /Page (ancak /Type /Pages değil)
  const pageMatches = latin1.match(/\/Type\s*\/Page\b(?!s)/g);
  const countHints = [...latin1.matchAll(/\/Type\s*\/Pages[\s\S]{0,120}?\/Count\s+(\d+)/g)].map(
    (m) => Number(m[1]),
  );
  const maxCountHint = countHints.length > 0 ? Math.max(...countHints) : 0;
  const pageCount = Math.max(pageMatches ? pageMatches.length : 0, maxCountHint);

  if (pageCount <= 0) {
    return { safe: false, reasonCode: 'PDF_NO_PAGES_DETECTED', pageCount: 0 };
  }

  const pageLimit = options.isMultiDocPdf
    ? DOCUMENT_UPLOAD_LIMITS.maxMultiDocPdfPages
    : DOCUMENT_UPLOAD_LIMITS.maxSinglePdfPages;
  if (pageCount > pageLimit) {
    return {
      safe: false,
      reasonCode: 'PDF_PAGE_LIMIT_EXCEEDED',
      detail: `PDF sayfa sayısı (${pageCount}) limiti (${pageLimit}) aşıyor.`,
      pageCount,
    };
  }

  return { safe: true, pageCount };
}

export interface ImageInspectionResult {
  readonly safe: boolean;
  readonly reasonCode?: string;
  readonly width?: number;
  readonly height?: number;
}

function parseJpegDimensions(buffer: Buffer): { width: number; height: number } | null {
  let offset = 2;
  while (offset + 4 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      break;
    }
    const marker = buffer[offset + 1]!;
    if (marker === 0xd9 || marker === 0xda) {
      break;
    }
    const segLen = buffer.readUInt16BE(offset + 2);
    if (segLen < 2 || offset + 2 + segLen > buffer.length) {
      break;
    }
    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (offset + 9 <= buffer.length) {
        const height = buffer.readUInt16BE(offset + 5);
        const width = buffer.readUInt16BE(offset + 7);
        return { width, height };
      }
    }
    offset += 2 + segLen;
  }
  return null;
}

export function inspectImageSafety(buffer: Buffer, detectedMime: string): ImageInspectionResult {
  if (buffer.length === 0 || buffer.length > DOCUMENT_UPLOAD_LIMITS.maxPdfOrImageBytes) {
    return { safe: false, reasonCode: 'FILE_TOO_LARGE' };
  }

  // Görsel + HTML/script polyglot kontrolü
  const tailProbe = buffer.subarray(Math.max(0, buffer.length - 4096)).toString('latin1');
  if (/<script\b|<!doctype\s+html|<html\b/i.test(tailProbe)) {
    return { safe: false, reasonCode: 'POLYGLOT_IMAGE_SCRIPT_DETECTED' };
  }

  let dims: { width: number; height: number } | null = null;
  if (detectedMime === 'image/png' && buffer.length >= 24) {
    if (buffer.subarray(12, 16).toString('ascii') === 'IHDR') {
      dims = {
        width: buffer.readUInt32BE(16),
        height: buffer.readUInt32BE(20),
      };
    }
  } else if (detectedMime === 'image/jpeg') {
    dims = parseJpegDimensions(buffer);
  } else if (detectedMime === 'image/webp' && buffer.length >= 30) {
    const chunkType = buffer.subarray(12, 16).toString('ascii');
    if (chunkType === 'VP8X') {
      const w = 1 + (buffer[24]! | (buffer[25]! << 8) | (buffer[26]! << 16));
      const h = 1 + (buffer[27]! | (buffer[28]! << 8) | (buffer[29]! << 16));
      dims = { width: w, height: h };
    }
  }

  if (dims) {
    if (dims.width <= 0 || dims.height <= 0) {
      return { safe: false, reasonCode: 'IMAGE_CORRUPT_DIMENSIONS' };
    }
    if (
      dims.width > DOCUMENT_UPLOAD_LIMITS.maxImageDimension ||
      dims.height > DOCUMENT_UPLOAD_LIMITS.maxImageDimension ||
      dims.width * dims.height > DOCUMENT_UPLOAD_LIMITS.maxImagePixels
    ) {
      return {
        safe: false,
        reasonCode: 'IMAGE_PIXEL_BOMB_DETECTED',
        width: dims.width,
        height: dims.height,
      };
    }
  }

  return { safe: true, width: dims?.width, height: dims?.height };
}

export interface ExtractedZipXmlEntry {
  readonly safeFileName: string;
  readonly body: Buffer;
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface RejectedZipEntry {
  readonly entryName: string;
  readonly reasonCode: string;
}

export interface ZipBatchInspectionResult {
  readonly safe: boolean;
  readonly fatalReasonCode?: string;
  readonly detail?: string;
  readonly validXmlEntries: ExtractedZipXmlEntry[];
  readonly rejectedEntries: RejectedZipEntry[];
  readonly totalUncompressedBytes: number;
}

/**
 * Güvenli ZIP toplu XML denetleyici (harici kütüphane olmadan PKZIP Central Directory ayrıştırması):
 * - ZIP-slip (`../`, mutlak yol, drive, null byte) -> ölümcül red/karantina
 * - Symlink girişi -> ölümcül red/karantina
 * - İç içe arşiv (`.zip`, `.tar`, ...) -> ölümcül red/karantina
 * - Giriş sayısı > 500, toplam açılmış boyut > 100 MB, sıkıştırma oranı > 20x -> ölümcül red/karantina
 * - `inflateRawSync(..., { maxOutputLength })` ile bellek bombasına karşı sert sınır
 * - Geçerli XML girişleri ile hatalı/XXE XML girişleri için kısmi başarı desteklenir (tüm ZIP-bomb/slip ölümcüldür).
 */
export function inspectAndExtractZipXmlBatch(buffer: Buffer): ZipBatchInspectionResult {
  if (buffer.length === 0 || buffer.length > DOCUMENT_UPLOAD_LIMITS.maxZipCompressedBytes) {
    return {
      safe: false,
      fatalReasonCode: 'ZIP_COMPRESSED_SIZE_LIMIT_EXCEEDED',
      validXmlEntries: [],
      rejectedEntries: [],
      totalUncompressedBytes: 0,
    };
  }

  // End of Central Directory (EOCD) imzasını sondan ara: 0x06054b50
  const maxCommentScan = Math.min(buffer.length, 65_557);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= buffer.length - maxCommentScan; i -= 1) {
    if (i >= 0 && buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    return {
      safe: false,
      fatalReasonCode: 'ZIP_CORRUPT_EOCD',
      validXmlEntries: [],
      rejectedEntries: [],
      totalUncompressedBytes: 0,
    };
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const centralDirSize = buffer.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (totalEntries > DOCUMENT_UPLOAD_LIMITS.maxZipXmlEntries) {
    return {
      safe: false,
      fatalReasonCode: 'ZIP_ENTRY_COUNT_LIMIT_EXCEEDED',
      detail: `ZIP içindeki dosya sayısı (${totalEntries}) sınırı (${DOCUMENT_UPLOAD_LIMITS.maxZipXmlEntries}) aşıyor.`,
      validXmlEntries: [],
      rejectedEntries: [],
      totalUncompressedBytes: 0,
    };
  }

  if (centralDirOffset + centralDirSize > eocdOffset) {
    return {
      safe: false,
      fatalReasonCode: 'ZIP_CORRUPT_CENTRAL_DIR',
      validXmlEntries: [],
      rejectedEntries: [],
      totalUncompressedBytes: 0,
    };
  }

  const validXmlEntries: ExtractedZipXmlEntry[] = [];
  const rejectedEntries: RejectedZipEntry[] = [];
  let totalUncompressed = 0;
  let offset = centralDirOffset;

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
      return {
        safe: false,
        fatalReasonCode: 'ZIP_CORRUPT_ENTRY_HEADER',
        validXmlEntries: [],
        rejectedEntries: [],
        totalUncompressedBytes: totalUncompressed,
      };
    }

    const compressionMethod = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const fileNameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const externalAttr = buffer.readUInt32LE(offset + 38);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);

    const nameStart = offset + 46;
    const rawEntryName = buffer.subarray(nameStart, nameStart + fileNameLen).toString('utf8');
    offset = nameStart + fileNameLen + extraLen + commentLen;

    // Dizin girişlerini atla (ancak path traversal yine de yasaktır)
    if (
      rawEntryName.includes('..') ||
      rawEntryName.startsWith('/') ||
      rawEntryName.startsWith('\\') ||
      rawEntryName.includes('\\') ||
      rawEntryName.includes('\0') ||
      /^[A-Za-z]:/.test(rawEntryName)
    ) {
      return {
        safe: false,
        fatalReasonCode: 'ZIP_SLIP_PATH_TRAVERSAL',
        detail: 'ZIP arşivinde path traversal tespit edildi.',
        validXmlEntries: [],
        rejectedEntries: [],
        totalUncompressedBytes: totalUncompressed,
      };
    }

    // Unix symlink kontrolü (S_IFLNK = 0o120000)
    const unixMode = (externalAttr >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      return {
        safe: false,
        fatalReasonCode: 'ZIP_SYMLINK_FORBIDDEN',
        validXmlEntries: [],
        rejectedEntries: [],
        totalUncompressedBytes: totalUncompressed,
      };
    }

    if (rawEntryName.endsWith('/')) {
      continue;
    }

    // İç içe arşiv reddi
    if (NESTED_ARCHIVE_RE.test(rawEntryName)) {
      return {
        safe: false,
        fatalReasonCode: 'ZIP_NESTED_ARCHIVE_FORBIDDEN',
        validXmlEntries: [],
        rejectedEntries: [],
        totalUncompressedBytes: totalUncompressed,
      };
    }

    // Sadece .xml izinli
    if (!rawEntryName.toLowerCase().endsWith('.xml')) {
      return {
        safe: false,
        fatalReasonCode: 'ZIP_NON_XML_ENTRY_FORBIDDEN',
        validXmlEntries: [],
        rejectedEntries: [],
        totalUncompressedBytes: totalUncompressed,
      };
    }

    // Beyan edilen boyut & sıkıştırma oranı ön kontrolü
    if (
      uncompressedSize > DOCUMENT_UPLOAD_LIMITS.maxXmlBytes ||
      totalUncompressed + uncompressedSize > DOCUMENT_UPLOAD_LIMITS.maxZipUncompressedBytes
    ) {
      return {
        safe: false,
        fatalReasonCode: 'ZIP_BOMB_UNCOMPRESSED_LIMIT',
        validXmlEntries: [],
        rejectedEntries: [],
        totalUncompressedBytes: totalUncompressed,
      };
    }

    if (
      compressedSize > 0 &&
      uncompressedSize / compressedSize > DOCUMENT_UPLOAD_LIMITS.maxZipCompressionRatio
    ) {
      return {
        safe: false,
        fatalReasonCode: 'ZIP_BOMB_COMPRESSION_RATIO',
        validXmlEntries: [],
        rejectedEntries: [],
        totalUncompressedBytes: totalUncompressed,
      };
    }

    // Local file header oku
    if (
      localHeaderOffset + 30 > buffer.length ||
      buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50
    ) {
      return {
        safe: false,
        fatalReasonCode: 'ZIP_CORRUPT_LOCAL_HEADER',
        validXmlEntries: [],
        rejectedEntries: [],
        totalUncompressedBytes: totalUncompressed,
      };
    }
    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buffer.length) {
      return {
        safe: false,
        fatalReasonCode: 'ZIP_TRUNCATED_ENTRY',
        validXmlEntries: [],
        rejectedEntries: [],
        totalUncompressedBytes: totalUncompressed,
      };
    }

    const compressedSlice = buffer.subarray(dataStart, dataEnd);
    const remainingBudget = Math.min(
      DOCUMENT_UPLOAD_LIMITS.maxXmlBytes,
      DOCUMENT_UPLOAD_LIMITS.maxZipUncompressedBytes - totalUncompressed,
    );

    let extracted: Buffer;
    if (compressionMethod === 0) {
      if (compressedSlice.length > remainingBudget) {
        return {
          safe: false,
          fatalReasonCode: 'ZIP_BOMB_UNCOMPRESSED_LIMIT',
          validXmlEntries: [],
          rejectedEntries: [],
          totalUncompressedBytes: totalUncompressed,
        };
      }
      extracted = Buffer.from(compressedSlice);
    } else if (compressionMethod === 8) {
      try {
        extracted = inflateRawSync(compressedSlice, { maxOutputLength: remainingBudget });
      } catch {
        return {
          safe: false,
          fatalReasonCode: 'ZIP_BOMB_DECOMPRESSION_LIMIT',
          validXmlEntries: [],
          rejectedEntries: [],
          totalUncompressedBytes: totalUncompressed,
        };
      }
    } else {
      return {
        safe: false,
        fatalReasonCode: 'ZIP_UNSUPPORTED_COMPRESSION_METHOD',
        validXmlEntries: [],
        rejectedEntries: [],
        totalUncompressedBytes: totalUncompressed,
      };
    }

    // Gerçek açılmış boyut ve oran doğrulaması (sahte header boyutuna karşı)
    totalUncompressed += extracted.length;
    if (totalUncompressed > DOCUMENT_UPLOAD_LIMITS.maxZipUncompressedBytes) {
      return {
        safe: false,
        fatalReasonCode: 'ZIP_BOMB_UNCOMPRESSED_LIMIT',
        validXmlEntries: [],
        rejectedEntries: [],
        totalUncompressedBytes: totalUncompressed,
      };
    }
    if (
      compressedSlice.length > 0 &&
      extracted.length / compressedSlice.length > DOCUMENT_UPLOAD_LIMITS.maxZipCompressionRatio
    ) {
      return {
        safe: false,
        fatalReasonCode: 'ZIP_BOMB_COMPRESSION_RATIO',
        validXmlEntries: [],
        rejectedEntries: [],
        totalUncompressedBytes: totalUncompressed,
      };
    }

    const xmlCheck = inspectXmlSafety(extracted);
    const safeName = inspectAndSanitizeFileName(
      rawEntryName.split('/').pop() ?? 'entry.xml',
    ).safeFileName;
    if (!xmlCheck.safe) {
      rejectedEntries.push({
        entryName: safeName,
        reasonCode: xmlCheck.reasonCode ?? 'XML_UNSAFE',
      });
      continue;
    }

    validXmlEntries.push({
      safeFileName: safeName,
      body: extracted,
      sha256: createHash('sha256').update(extracted).digest('hex'),
      sizeBytes: extracted.length,
    });
  }

  return {
    safe: true,
    validXmlEntries,
    rejectedEntries,
    totalUncompressedBytes: totalUncompressed,
  };
}
