import { createHash } from 'node:crypto';
import type {
  DocumentCategory,
  ExportDateFormat,
  ExportDecimalSeparator,
  ExportEncoding,
} from '@ledgera/contracts';

const DANGEROUS_FORMULA_PREFIX_RE = /^[=+\-@\t\r\n]/;
const ACCOUNT_CODE_RE = /^[0-9]{3}(?:[.-][0-9A-Za-z]{1,12})*$/;
const ISO_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const DECIMAL_2_RE = /^\d+\.\d{2}$/;

/**
 * CSV / Excel formül enjeksiyonu koruması (.agents/rules/export-formats.md).
 * `=`, `+`, `-`, `@`, sekme (`\t`) veya satır başı (`\r`, `\n`) ile başlayan ya da baştaki
 * boşluklardan sonra bu karakterlerle başlayan her metni tek tırnak (`'`) ile nötralize eder.
 */
export function sanitizeSpreadsheetTextCell(raw: string): {
  value: string;
  neutralized: boolean;
} {
  if (raw.length === 0) {
    return { value: '', neutralized: false };
  }

  const startsDangerousRaw = DANGEROUS_FORMULA_PREFIX_RE.test(raw);
  const trimmedStart = raw.replace(/^ +/, '');
  const startsDangerousAfterSpaces =
    trimmedStart.length > 0 && DANGEROUS_FORMULA_PREFIX_RE.test(trimmedStart);

  // Çok satırlı CR/LF veya sekme kaçaklarını tek satırda güvenli biçimde koru (CSV satır kırılmasını engelle)
  const flattened = raw
    .replace(/\r\n/g, ' ')
    .replace(/[\r\n\t]/g, ' ')
    // XML 1.0 geçersiz kontrol karakterlerini (0x00-0x08, 0x0B, 0x0C, 0x0E-0x1F) temizle
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');

  if (startsDangerousRaw || startsDangerousAfterSpaces) {
    const cleaned = flattened.trimStart();
    return {
      value: `'${cleaned}`,
      neutralized: true,
    };
  }

  return {
    value: flattened,
    neutralized: false,
  };
}

export function escapeCsvField(value: string, delimiter: ';' | ','): string {
  const mustQuote =
    value.includes(delimiter) ||
    value.includes('"') ||
    value.includes('\n') ||
    value.includes('\r') ||
    value.startsWith("'");
  if (!mustQuote) {
    return value;
  }
  return `"${value.replace(/"/g, '""')}"`;
}

export function formatIsoDateForExport(isoDate: string, format: ExportDateFormat): string {
  if (!ISO_DATE_RE.test(isoDate)) {
    throw new Error(`Geçersiz ISO tarih biçimi: ${isoDate}`);
  }
  if (format === 'ISO_YYYY_MM_DD') {
    return isoDate;
  }
  const [year, month, day] = isoDate.split('-');
  return `${day}.${month}.${year}`;
}

export function formatDecimalStringForCsv(
  decimalStr: string,
  separator: ExportDecimalSeparator,
): string {
  if (!DECIMAL_2_RE.test(decimalStr)) {
    throw new Error(`Geçersiz 2 haneli Decimal tutar: ${decimalStr}`);
  }
  return separator === 'COMMA' ? decimalStr.replace('.', ',') : decimalStr;
}

export function isValidExportAccountCode(code: string): boolean {
  return ACCOUNT_CODE_RE.test(code);
}

export function isValidExportIsoDate(isoDate: string): boolean {
  if (!ISO_DATE_RE.test(isoDate)) {
    return false;
  }
  const [yStr, mStr, dStr] = isoDate.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function isValidDecimal2String(value: string): boolean {
  return DECIMAL_2_RE.test(value);
}

export function mapDocumentCategoryLabelTr(category: DocumentCategory): string {
  switch (category) {
    case 'PURCHASE_INVOICE':
      return 'ALIS_FATURASI';
    case 'SALES_INVOICE':
      return 'SATIS_FATURASI';
    case 'RETURN_INVOICE':
      return 'IADE_FATURASI';
    case 'RETAIL_RECEIPT':
      return 'PERAKENDE_FIS';
    case 'BANK_RECEIPT':
      return 'BANKA_DEKONTU';
    case 'DESPATCH_ADVICE':
      return 'IRSALIYE';
    default:
      return 'DIGER';
  }
}

/**
 * Windows-1254 (CP1254 — Türkçe) deterministik bayt kodlayıcı.
 * Harici paket gerektirmeden Türkçe karakterleri (`ÇĞİÖŞÜçğıöşü`, `€`) birebir kodlar.
 */
const WINDOWS_1254_MAP: Readonly<Record<number, number>> = {
  0x20ac: 0x80, // €
  0x201a: 0x82,
  0x0192: 0x83,
  0x201e: 0x84,
  0x2026: 0x85,
  0x2020: 0x86,
  0x2021: 0x87,
  0x02c6: 0x88,
  0x2030: 0x89,
  0x0160: 0x8a,
  0x2039: 0x8b,
  0x0152: 0x8c,
  0x2018: 0x91,
  0x2019: 0x92,
  0x201c: 0x93,
  0x201d: 0x94,
  0x2022: 0x95,
  0x2013: 0x96,
  0x2014: 0x97,
  0x02dc: 0x98,
  0x2122: 0x99,
  0x0161: 0x9a,
  0x203a: 0x9b,
  0x0153: 0x9c,
  0x0178: 0x9f,
  0x011e: 0xd0, // Ğ
  0x0130: 0xdd, // İ
  0x015e: 0xde, // Ş
  0x011f: 0xf0, // ğ
  0x0131: 0xfd, // ı
  0x015f: 0xfe, // ş
};

export function encodeCsvBuffer(text: string, encoding: ExportEncoding): Buffer {
  if (encoding === 'UTF8_BOM' || encoding === 'OOXML_UTF8') {
    return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]);
  }

  // WINDOWS_1254
  const bytes: number[] = [];
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0x3f;
    if (code <= 0x7f) {
      bytes.push(code);
    } else if (code === 0x20ba) {
      // ₺ sembolü Windows-1254'te yoktur; veri kaybını önlemek için "TL" yazılır
      bytes.push(0x54, 0x4c);
    } else if (WINDOWS_1254_MAP[code] !== undefined) {
      bytes.push(WINDOWS_1254_MAP[code]!);
    } else if (
      code >= 0xa0 &&
      code <= 0xff &&
      code !== 0xd0 &&
      code !== 0xdd &&
      code !== 0xde &&
      code !== 0xf0 &&
      code !== 0xfd &&
      code !== 0xfe
    ) {
      // Latin-1 ortak bölgesi (Ç, Ö, Ü, ç, ö, ü dahil)
      bytes.push(code);
    } else {
      bytes.push(0x3f); // '?'
    }
  }
  return Buffer.from(bytes);
}

/**
 * Kullanıcı kaynaklı hiçbir değerden dosya adı/yolu üretmez; yalnızca allowlist karakterlerle
 * path-traversal'a karşı bağışık güvenli export dosya adı döner.
 */
export function buildSafeExportFileName(params: {
  profileCode: string;
  companyCode: string;
  exportJobId: string;
  extension: 'xlsx' | 'csv';
}): string {
  const cleanProfile = params.profileCode
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 40);
  const cleanCompany = params.companyCode
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 24);
  const cleanJobShort = params.exportJobId
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 12);
  return `ledgera_${cleanCompany || 'firma'}_${cleanProfile || 'export'}_${cleanJobShort || 'batch'}.${params.extension}`;
}

export function sha256BufferHex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

export function canonicalJsonSha256(value: unknown): string {
  const canonical = JSON.stringify(sortObjectKeysDeep(value));
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function sortObjectKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortObjectKeysDeep);
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = sortObjectKeysDeep((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}
