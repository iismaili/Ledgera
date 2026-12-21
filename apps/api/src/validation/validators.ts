/**
 * FAZ-08 Deterministik Alan ve Kimlik Doğrulayıcıları.
 * VKN (10 hane GİB), TCKN (11 hane NVI), IBAN (ISO 13616 mod-97),
 * ETTN UUID, GİB belge numarası, takvim tarihi ve KDV/beyan dönemi uyuşmazlığı.
 */

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GIB_INVOICE_NO_RE = /^[A-Z0-9]{3}20\d{2}\d{9}$/;
const GENERAL_DOC_NO_RE = /^[A-Z0-9][A-Z0-9._/-]{1,31}$/;
const FISCAL_PERIOD_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

/**
 * Türkiye Vergi Kimlik Numarası (VKN - 10 hane) resmî mod-10 checksum doğrulaması.
 */
export function isValidTurkishVkn(raw: string): boolean {
  const value = raw.trim();
  if (!/^\d{10}$/.test(value)) {
    return false;
  }
  const digits = Array.from(value, (ch) => Number(ch));
  let sum = 0;
  for (let i = 0; i < 9; i += 1) {
    const tmp = (digits[i]! + (9 - i)) % 10;
    let part = (tmp * 2 ** (9 - i)) % 9;
    if (tmp !== 0 && part === 0) {
      part = 9;
    }
    sum += part;
  }
  const expectedCheckDigit = (10 - (sum % 10)) % 10;
  return digits[9] === expectedCheckDigit;
}

/**
 * Verilen 9 haneli ön ek için geçerli 10 haneli sentetik VKN üretir (test/property amaçlı).
 */
export function computeTurkishVknCheckDigit(nineDigits: string): string {
  if (!/^\d{9}$/.test(nineDigits)) {
    throw new Error('VKN kontrol hanesi hesabı için tam 9 rakam gereklidir.');
  }
  const digits = Array.from(nineDigits, (ch) => Number(ch));
  let sum = 0;
  for (let i = 0; i < 9; i += 1) {
    const tmp = (digits[i]! + (9 - i)) % 10;
    let part = (tmp * 2 ** (9 - i)) % 9;
    if (tmp !== 0 && part === 0) {
      part = 9;
    }
    sum += part;
  }
  const check = (10 - (sum % 10)) % 10;
  return `${nineDigits}${check}`;
}

/**
 * T.C. Kimlik Numarası (TCKN - 11 hane) resmî NVI algoritma doğrulaması.
 */
export function isValidTurkishTckn(raw: string): boolean {
  const value = raw.trim();
  if (!/^\d{11}$/.test(value) || value.startsWith('0')) {
    return false;
  }
  const d = Array.from(value, (ch) => Number(ch));
  const oddSum = d[0]! + d[2]! + d[4]! + d[6]! + d[8]!;
  const evenSum = d[1]! + d[3]! + d[5]! + d[7]!;
  const digit10 = (((oddSum * 7 - evenSum) % 10) + 10) % 10;
  if (d[9] !== digit10) {
    return false;
  }
  const firstTenSum = d.slice(0, 10).reduce((acc, n) => acc + n, 0);
  const digit11 = firstTenSum % 10;
  return d[10] === digit11;
}

/**
 * Verilen 9 haneli (0 ile başlamayan) ön ek için geçerli 11 haneli sentetik TCKN üretir.
 */
export function computeTurkishTckn(nineDigits: string): string {
  if (!/^[1-9]\d{8}$/.test(nineDigits)) {
    throw new Error('TCKN hesabı için 0 ile başlamayan tam 9 rakam gereklidir.');
  }
  const d = Array.from(nineDigits, (ch) => Number(ch));
  const oddSum = d[0]! + d[2]! + d[4]! + d[6]! + d[8]!;
  const evenSum = d[1]! + d[3]! + d[5]! + d[7]!;
  const digit10 = (((oddSum * 7 - evenSum) % 10) + 10) % 10;
  const digit11 = (d.reduce((acc, n) => acc + n, 0) + digit10) % 10;
  return `${nineDigits}${digit10}${digit11}`;
}

/** VKN (10 hane) veya TCKN (11 hane) doğrulaması */
export function isValidTaxNumber(raw: string): {
  valid: boolean;
  kind: 'VKN' | 'TCKN' | 'INVALID';
} {
  const cleaned = raw.trim();
  if (cleaned.length === 10 && isValidTurkishVkn(cleaned)) {
    return { valid: true, kind: 'VKN' };
  }
  if (cleaned.length === 11 && isValidTurkishTckn(cleaned)) {
    return { valid: true, kind: 'TCKN' };
  }
  return { valid: false, kind: 'INVALID' };
}

/**
 * ISO 13616 (mod-97) IBAN doğrulaması; TR IBAN için ek olarak 26 karakter ve rakam kuralı zorunludur.
 */
export function isValidIban(raw: string): boolean {
  const normalized = raw.replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(normalized)) {
    return false;
  }
  if (normalized.startsWith('TR') && !/^TR\d{24}$/.test(normalized)) {
    return false;
  }
  const rearranged = `${normalized.slice(4)}${normalized.slice(0, 4)}`;
  let remainder = 0;
  for (const ch of rearranged) {
    const code = ch.charCodeAt(0);
    const expanded = code >= 65 && code <= 90 ? String(code - 55) : ch;
    for (const digit of expanded) {
      remainder = (remainder * 10 + (digit.charCodeAt(0) - 48)) % 97;
    }
  }
  return remainder === 1;
}

/** Verilen 22 haneli BBAN ile geçerli 26 haneli sentetik TR IBAN üretir. */
export function computeTurkishIban(bban22Digits: string): string {
  if (!/^\d{22}$/.test(bban22Digits)) {
    throw new Error('TR IBAN için tam 22 rakamlık BBAN gereklidir.');
  }
  const rearranged = `${bban22Digits}292700`; // T=29, R=27, check=00
  let remainder = 0;
  for (const digit of rearranged) {
    remainder = (remainder * 10 + (digit.charCodeAt(0) - 48)) % 97;
  }
  const check = String(98 - remainder).padStart(2, '0');
  return `TR${check}${bban22Digits}`;
}

export function isValidEttnUuid(raw: string): boolean {
  return UUID_RE.test(raw.trim());
}

export function isValidDocumentNumber(
  raw: string,
  options: { requireGib16Format?: boolean } = {},
): boolean {
  const normalized = raw.trim().toUpperCase();
  if (!normalized) return false;
  if (options.requireGib16Format) {
    return GIB_INVOICE_NO_RE.test(normalized);
  }
  return GIB_INVOICE_NO_RE.test(normalized) || GENERAL_DOC_NO_RE.test(normalized);
}

/** Gerçek takvim tarihi doğrulaması (örn. 2026-02-30 veya 2026-13-01 reddedilir). */
export function parseValidIsoDate(raw: string): {
  valid: boolean;
  year: number;
  month: number;
  day: number;
  ym: string;
} | null {
  const m = ISO_DATE_RE.exec(raw.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return null;
  }
  return {
    valid: true,
    year,
    month,
    day,
    ym: `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`,
  };
}

export type PeriodComparisonResult =
  | 'MATCH'
  | 'PRIOR_PERIOD'
  | 'FUTURE_PERIOD'
  | 'CLOSED_FISCAL_YEAR';

export function compareIssueDateWithFiscalPeriod(
  issueDateIso: string,
  activeFiscalPeriodYm: string,
): PeriodComparisonResult | null {
  const parsedDate = parseValidIsoDate(issueDateIso);
  const periodMatch = FISCAL_PERIOD_RE.exec(activeFiscalPeriodYm.trim());
  if (!parsedDate || !periodMatch) {
    return null;
  }
  const activeYear = Number(periodMatch[1]);
  const activeMonth = Number(periodMatch[2]);

  if (parsedDate.year < activeYear) {
    return 'CLOSED_FISCAL_YEAR';
  }
  if (parsedDate.year > activeYear) {
    return 'FUTURE_PERIOD';
  }
  if (parsedDate.month < activeMonth) {
    return 'PRIOR_PERIOD';
  }
  if (parsedDate.month > activeMonth) {
    return 'FUTURE_PERIOD';
  }
  return 'MATCH';
}
