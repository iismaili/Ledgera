import { Money, type CurrencyCode } from '@ledgera/money';
import {
  computeLineTotalDecimal,
  normalizeDecimalInput,
  recalculateInvoiceTotals,
  safeMoney,
  todayIsoDate,
  type ParsedInvoiceResult,
} from './invoice-parser';
import { sanitizeUntrustedText } from './safe-preview';
import type { InvoiceDirection, InvoiceLineItem } from './workspace-types';

const STANDARD_TR_VAT_RATES = ['0', '1', '8', '10', '18', '20'] as const;

const TR_FOLD_MAP: Record<string, string> = {
  İ: 'i',
  I: 'i',
  ı: 'i',
  Ş: 's',
  ş: 's',
  Ğ: 'g',
  ğ: 'g',
  Ü: 'u',
  ü: 'u',
  Ö: 'o',
  ö: 'o',
  Ç: 'c',
  ç: 'c',
};

/**
 * Türkçe büyük/küçük harf ve noktalı/noktasız I/İ farklarını tekdüze ASCII küçük harfe indirger.
 * JavaScript'te `/Hizmet/i` regex'inin `HİZMET` ile eşleşmemesi sorununu kesin olarak çözer.
 */
export function foldTurkish(input: string): string {
  return input
    .normalize('NFC')
    .replace(/[İIıŞşĞğÜüÖöÇç]/g, (ch) => TR_FOLD_MAP[ch] ?? ch)
    .toLowerCase()
    .replace(/\u0307/g, '');
}

/**
 * Matrah ve KDV tutarından @ledgera/money Decimal aritmetiği ile deterministik KDV oranını çıkarır.
 * OCR'ın "%20" ifadesini "(420)" veya "(9620)" gibi hatalı okuduğu durumlarda kesin doğrulama sağlar.
 */
export function inferVatRateFromAmounts(
  subtotalRaw: string,
  vatTotalRaw: string,
  currency: CurrencyCode = 'TRY',
): string {
  const sub = safeMoney(subtotalRaw, currency);
  const vat = safeMoney(vatTotalRaw, currency);
  if (sub.isZero() || sub.isNegative()) {
    return vat.isZero() ? '0' : '20';
  }
  if (vat.isZero()) {
    return '0';
  }

  const tolerance = Money.fromString('0.08', currency);
  for (const rate of STANDARD_TR_VAT_RATES) {
    if (rate === '0') continue;
    const expectedVat = sub.percentage(rate);
    const diff = expectedVat.subtract(vat).abs();
    if (diff.compare(tolerance) <= 0) {
      return rate;
    }
  }
  return '20';
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 2000 || year > 2099 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

function normalizeParsedDate(raw: string): string | null {
  const compact = raw.replace(/\s+/g, '').trim();
  const iso = /^(\d{4})[./-](\d{1,2})[./-](\d{1,2})$/.exec(compact);
  if (iso) {
    const y = Number(iso[1]);
    const m = Number(iso[2]);
    const d = Number(iso[3]);
    if (isValidCalendarDate(y, m, d)) {
      return `${String(y)}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
    return null;
  }
  const tr = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/.exec(compact);
  if (tr) {
    const d = Number(tr[1]);
    const m = Number(tr[2]);
    const y = Number(tr[3]);
    if (isValidCalendarDate(y, m, d)) {
      return `${String(y)}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }
  return null;
}

interface ParsedOcrLine {
  readonly raw: string;
  readonly folded: string;
  readonly leftRaw: string;
  readonly leftFolded: string;
}

const RIGHT_COLUMN_META_RE =
  /\s{2,}(?:e-?\s*arsiv|e-?\s*fatura|ozellestirme|senaryo|fatura\s*(?:tipi|no|tarihi)|belge\s*(?:no|tarihi)|ettn|tarih\s*[:#.-]|saat\s*[:#.-]|irsaliye|siparis|sayfa\s*\d)/;

function splitLeftColumn(rawLine: string): { leftRaw: string; leftFolded: string } {
  const folded = foldTurkish(rawLine);
  const match = RIGHT_COLUMN_META_RE.exec(folded);
  if (match && match.index > 0) {
    const leftRaw = rawLine.slice(0, match.index).trim();
    return { leftRaw, leftFolded: foldTurkish(leftRaw) };
  }
  // Çok geniş sütun boşluğu varsa (örn. sol şirket adı, sağda kod/başlık) yalnızca sol sütunu al
  const wideGap = /\s{4,}/.exec(rawLine);
  if (wideGap && wideGap.index >= 4) {
    const rightFold = foldTurkish(rawLine.slice(wideGap.index));
    if (
      /(?:fatura|arsiv|senaryo|tipi|tarih|vkn|tckn|ettn|ozellestirme|gib|tr1\.2|satis|iade|temel|ticari|no\s*:)/.test(
        rightFold,
      )
    ) {
      const leftRaw = rawLine.slice(0, wideGap.index).trim();
      return { leftRaw, leftFolded: foldTurkish(leftRaw) };
    }
  }
  const trimmed = rawLine.trim();
  return { leftRaw: trimmed, leftFolded: folded.trim() };
}

function stripPartyPrefix(raw: string): string {
  const folded = foldTurkish(raw);
  const prefixMatch =
    /^(?:satici|alici|sayin|musteri|tedarikci|firma\s*unvani?|unvani?)\s*(?:\([^)]*\))?\s*[:#.-]?\s*/.exec(
      folded,
    );
  const cut = prefixMatch ? raw.slice(prefixMatch[0].length) : raw;
  return sanitizeUntrustedText(cut.replace(/\s+/g, ' ').trim(), 140).trim();
}

function cleanPartyName(raw: string): string {
  const { leftRaw } = splitLeftColumn(raw);
  return stripPartyPrefix(leftRaw);
}

const NON_PARTY_PREFIX_RE =
  /^(?:adres|mah\.?|mahalle|cad\.?|cadde|sok\.?|sokak|bulv|no\s*:|kat\s*:|daire|e-?posta|eposta|mail|web|www\.|http|tel(?:efon)?|fax|faks|cep|gsm|mersis|ticaret\s*sicil|sicil\s*no|vergi|v\.?\s*k\.?\s*n|v\.?\s*d\.?|t\.?\s*c\.?\s*k\.?\s*n|tckn|ettn|fatura|e-?\s*fatura|e-?\s*arsiv|ozellestirme|senaryo|tarih|saat|fis\s*no|belge\s*no|irsaliye|siparis|sayfa|t\.?\s*c\.?\s*$|gelir\s*idaresi|maliye\s*bakanligi|gib\b|bilgi\s*fisi|mali\s*degeri|tesekkur|hos\s*geldin|kasa|kasiyer|sube\s*kodu|iban|hesap\s*no)/;

const COMPANY_KEYWORD_RE =
  /(?:^|[\s.,/-])(?:a\.?\s*s\.?|ltd\.?(?:\s*sti\.?)?|sti\.?|limited|anonim|sirketi|ticaret|tic\.?|sanayi|san\.?|holding|insaat|gida|turizm|lojistik|teknoloji|yazilim|elektronik|otomotiv|tekstil|medikal|eczane|market|magazacilik|akaryakit|enerji|iletisim|telekom|kargo|muhendislik|danismanlik|hizmetleri|dagitim|pazarlama|ithalat|ihracat|kooperatifi|koop\.?|vakfi|dernegi|belediyesi|hastanesi|otelcilik|restoran)(?=$|[\s.,/-])/;

const COMPANY_CONTINUATION_RE =
  /^(?:ve\s+|tic\.?|ticaret|san\.?|sanayi|ltd\.?|limited|anonim|a\.?\s*s\.?|sti\.?|sirketi|hizmetleri|pazarlama|dagitim|ith\.?|ihr\.?)/;

function isPlausiblePartyName(raw: string): boolean {
  const cleaned = cleanPartyName(raw);
  if (cleaned.length < 3) return false;
  const folded = foldTurkish(cleaned);
  if (NON_PARTY_PREFIX_RE.test(folded)) return false;
  const letters = (folded.match(/[a-z]/g) ?? []).length;
  const digits = (folded.match(/\d/g) ?? []).length;
  return letters >= 3 && letters > digits;
}

function detectCurrencyFromText(foldedText: string, rawText: string): CurrencyCode {
  if (/\b(?:usd|abd\s*dolari?)\b/.test(foldedText) || /(?:\$|us\$)\s*\d/i.test(rawText)) {
    return 'USD';
  }
  if (/\b(?:eur|euro|avro)\b/.test(foldedText) || /€\s*\d/.test(rawText)) {
    return 'EUR';
  }
  if (/\b(?:gbp|sterlin)\b/.test(foldedText) || /£\s*\d/.test(rawText)) {
    return 'GBP';
  }
  return 'TRY';
}

/**
 * OCR çıktısındaki yaygın sayı gürültülerini güvenli biçimde temizler:
 * - Yazar kasa fişlerindeki başlangıç yıldızı (`*570,00` -> `570,00`)
 * - Ondalık ayracı sonrası boşluk (`1.200, 00` -> `1.200,00`)
 * - Binlik ayracı olarak boşluk (`5 000,00` -> `5.000,00`)
 */
function preprocessAmountFragment(fragment: string): string {
  return fragment
    .replace(/\*\s*(?=\d)/g, ' ')
    .replace(/(\d)[,.]\s+(\d{2})(?=$|[^\d])/g, '$1,$2')
    .replace(/(?<![\d.,])(\d{1,3})\s(\d{3}),(\d{2})(?![\d.,])/g, '$1.$2,$3');
}

function extractAmountMatches(fragment: string): string[] {
  const prepped = preprocessAmountFragment(fragment);
  const results: string[] = [];
  const re =
    /(?<![\d.,/-])(\d{1,3}(?:\.\d{3})*,\d{2}|\d+,\d{2}|\d{1,3}(?:,\d{3})*\.\d{2}|\d{1,3}(?:\.\d{3})+\.\d{2}|\d+\.\d{2})(?![\d.,/-])/g;
  let m: RegExpExecArray | null = re.exec(prepped);
  while (m !== null) {
    if (m[1]) {
      results.push(m[1]);
    }
    m = re.exec(prepped);
  }
  return results;
}

function extractAmountAfterLabel(
  rawLine: string,
  matchEndIndex: number,
  currency: CurrencyCode,
): string | null {
  const tail = rawLine
    .slice(matchEndIndex)
    // KDV oranı parantezini veya %20 etiketini tutar olarak yakalamamak için temizle
    .replace(/\([^)]{0,12}\)/g, ' ')
    .replace(/%\s*\d{1,2}\b/g, ' ');
  const amounts = extractAmountMatches(tail);
  if (amounts.length === 0) return null;
  const candidate = amounts[amounts.length - 1] ?? '';
  const money = safeMoney(candidate, currency);
  return money.isNegative() ? null : money.toFixed();
}

function extractStandaloneLineAmount(rawLine: string, currency: CurrencyCode): string | null {
  const prepped = preprocessAmountFragment(rawLine).trim();
  const stripped = prepped
    .replace(/\b(?:TL|TRY|USD|EUR|GBP)\b/gi, '')
    .replace(/[₺$€£:|=-]/g, ' ')
    .trim();
  if (!stripped || /[a-zA-ZÇĞİÖŞÜçğıöşü]/.test(stripped)) {
    return null;
  }
  const amounts = extractAmountMatches(stripped);
  if (amounts.length !== 1) return null;
  const money = safeMoney(amounts[0]!, currency);
  return money.isNegative() ? null : money.toFixed();
}

type TotalLabelKind =
  | 'grand_primary'
  | 'grand_receipt'
  | 'grand_payment'
  | 'vat_calc'
  | 'vat_total'
  | 'subtotal'
  | 'discount';

interface ClassifiedTotalLine {
  readonly index: number;
  readonly kind: TotalLabelKind;
  readonly matchEnd: number;
  readonly inlineAmount: string | null;
}

const TOTAL_LABEL_RULES: ReadonlyArray<{ kind: TotalLabelKind; re: RegExp }> = [
  // Grand total (en yüksek öncelik)
  { kind: 'grand_primary', re: /(?:odenecek|0denecek)\s*(?:toplam\s*)?tutar[i]?/ },
  { kind: 'grand_primary', re: /odenecek(?=\s*[:#*=-]|\s+\d|\s*$)/ },
  { kind: 'grand_primary', re: /vergiler\s*dahil\s*toplam\s*(?:tutar[i]?)?/ },
  { kind: 'grand_primary', re: /k\.?d\.?v\.?\s*dahil\s*toplam\s*(?:tutar[i]?)?/ },
  { kind: 'grand_primary', re: /genel\s*toplam(?:\s*tutar[i]?)?/ },
  { kind: 'grand_primary', re: /fatura\s*(?:toplam\s*)?tutar[i]/ },
  // KDV tutarı
  { kind: 'vat_calc', re: /hesaplanan\s*k\.?\s*d\.?\s*v\.?/ },
  { kind: 'vat_total', re: /top\s*k\.?\s*d\.?\s*v\.?/ },
  { kind: 'vat_total', re: /toplam\s*k\.?\s*d\.?\s*v\.?/ },
  { kind: 'vat_total', re: /k\.?\s*d\.?\s*v\.?\s*tutar[i]/ },
  { kind: 'vat_calc', re: /^k\.?\s*d\.?\s*v\.?\s*(?:\([^)]*\)|%\s*\d{1,2})/ },
  // Matrah / Ara toplam
  { kind: 'subtotal', re: /mal\s*(?:ve\s*)?hizmet\s*toplam\s*(?:tutar[i]?)?/ },
  { kind: 'subtotal', re: /urun\s*(?:\/|\s*ve\s*)?\s*hizmet\s*toplam\s*(?:tutar[i]?)?/ },
  { kind: 'subtotal', re: /k\.?\s*d\.?\s*v\.?\s*matrah[i]/ },
  { kind: 'subtotal', re: /vergiler\s*haric\s*toplam\s*(?:tutar[i]?)?/ },
  { kind: 'subtotal', re: /k\.?\s*d\.?\s*v\.?\s*haric\s*toplam\s*(?:tutar[i]?)?/ },
  { kind: 'subtotal', re: /(?:ara\s*toplam|net\s*tutar|matrah)(?=\s*[:#*=-]|\s*\(|\s+\d|\s*$)/ },
  // İskonto (yanlışlıkla toplam olarak alınmaması için ayrı sınıflandırılır)
  { kind: 'discount', re: /(?:toplam\s*)?iskonto/ },
  // Fiş toplamı (sadece önünde ara/mal/hizmet/iskonto/kdv olmayan satır başı "TOPLAM")
  { kind: 'grand_receipt', re: /^toplam(?:\s*tutar[i]?)?(?=\s*[:#*=-]|\s+\d|\s*$)/ },
  // Son çare ödeme satırı (fişte TOPLAM okunamadıysa)
  { kind: 'grand_payment', re: /^(?:kredi\s*karti|nakit|pos|kart)(?=\s*[:#*=-]|\s+\d)/ },
];

function classifyTotalLine(
  line: ParsedOcrLine,
  index: number,
  currency: CurrencyCode,
): ClassifiedTotalLine | null {
  // Tablo başlık satırlarını toplam satırı sanma
  if (/(?:sira\s*no|birim\s*fiyat|kdv\s*orani)/.test(line.folded)) {
    return null;
  }

  for (const rule of TOTAL_LABEL_RULES) {
    const m = rule.re.exec(line.folded);
    if (m) {
      const matchEnd = m.index + m[0].length;
      const inlineAmount = extractAmountAfterLabel(line.raw, matchEnd, currency);
      return { index, kind: rule.kind, matchEnd, inlineAmount };
    }
  }
  return null;
}

function extractTotalsFromOcrLines(
  lines: readonly ParsedOcrLine[],
  currency: CurrencyCode,
): { subtotal: string; vatTotal: string; grandTotal: string } {
  const classified: ClassifiedTotalLine[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const hit = classifyTotalLine(lines[i]!, i, currency);
    if (hit) {
      classified.push(hit);
    }
  }

  // Aynı satırda tutarı olmayan etiketler için:
  // 1) Yığılmış sütun eşleştirmesi (sol sütunda N etiket alt alta, altında N bağımsız tutar)
  const resolvedAmounts = new Map<number, string>();
  for (const c of classified) {
    if (c.inlineAmount !== null) {
      resolvedAmounts.set(c.index, c.inlineAmount);
    }
  }

  // Ardışık tutarsız etiket bloklarını bul ve hemen altındaki tutar bloğuyla eşleştir
  let cursor = 0;
  while (cursor < classified.length) {
    if (resolvedAmounts.has(classified[cursor]!.index)) {
      cursor += 1;
      continue;
    }
    const block: ClassifiedTotalLine[] = [classified[cursor]!];
    let nextCursor = cursor + 1;
    while (
      nextCursor < classified.length &&
      !resolvedAmounts.has(classified[nextCursor]!.index) &&
      classified[nextCursor]!.index - block[block.length - 1]!.index <= 2
    ) {
      block.push(classified[nextCursor]!);
      nextCursor += 1;
    }

    const lastLabelIdx = block[block.length - 1]!.index;
    const standaloneCluster: string[] = [];
    for (
      let j = lastLabelIdx + 1;
      j < Math.min(lines.length, lastLabelIdx + 1 + block.length + 3);
      j += 1
    ) {
      const amt = extractStandaloneLineAmount(lines[j]!.raw, currency);
      if (amt !== null) {
        standaloneCluster.push(amt);
        if (standaloneCluster.length === block.length) break;
      } else if (standaloneCluster.length > 0) {
        break;
      }
    }

    if (standaloneCluster.length === block.length) {
      for (let k = 0; k < block.length; k += 1) {
        resolvedAmounts.set(block[k]!.index, standaloneCluster[k]!);
      }
    } else if (block.length === 1 && lastLabelIdx + 1 < lines.length) {
      // Tek etiket + hemen sonraki satırda tutar
      const nextAmt = extractStandaloneLineAmount(lines[lastLabelIdx + 1]!.raw, currency);
      if (nextAmt !== null) {
        resolvedAmounts.set(block[0]!.index, nextAmt);
      }
    }
    cursor = nextCursor;
  }

  let grandPrimary: string | null = null;
  let grandReceipt: string | null = null;
  let grandPayment: string | null = null;
  const vatCalcList: string[] = [];
  let vatTotalExplicit: string | null = null;
  let subtotalExplicit: string | null = null;
  const matrahList: string[] = [];

  for (const c of classified) {
    const amt = resolvedAmounts.get(c.index);
    if (amt === undefined) continue;
    const lineFolded = lines[c.index]!.folded;

    if (c.kind === 'grand_primary') {
      // "Ödenecek Tutar" her zaman en yüksek önceliklidir
      if (!grandPrimary || /(?:odenecek|0denecek)/.test(lineFolded)) {
        grandPrimary = amt;
      }
    } else if (c.kind === 'grand_receipt') {
      grandReceipt = amt;
    } else if (c.kind === 'grand_payment') {
      if (!grandPayment) grandPayment = amt;
    } else if (c.kind === 'vat_calc') {
      vatCalcList.push(amt);
    } else if (c.kind === 'vat_total') {
      vatTotalExplicit = amt;
    } else if (c.kind === 'subtotal') {
      if (/matrah/.test(lineFolded)) {
        matrahList.push(amt);
      } else if (
        !subtotalExplicit ||
        /(?:mal|urun)\s*(?:\/|\s*ve\s*)?\s*hizmet\s*toplam/.test(lineFolded)
      ) {
        subtotalExplicit = amt;
      }
    }
  }

  // Çoklu KDV oranlı faturalarda (ör. %10 + %20) hesaplanan KDV satırlarını Decimal ile topla
  let vatTotal = '0.00';
  if (vatTotalExplicit !== null && !safeMoney(vatTotalExplicit, currency).isZero()) {
    vatTotal = vatTotalExplicit;
  } else if (vatCalcList.length > 0) {
    let sum = Money.zero(currency);
    for (const v of vatCalcList) {
      sum = sum.add(safeMoney(v, currency));
    }
    vatTotal = sum.toFixed();
  } else if (vatTotalExplicit !== null) {
    vatTotal = vatTotalExplicit;
  }

  let subtotal = '0.00';
  if (subtotalExplicit !== null) {
    subtotal = subtotalExplicit;
  } else if (matrahList.length > 0) {
    let sum = Money.zero(currency);
    for (const m of matrahList) {
      sum = sum.add(safeMoney(m, currency));
    }
    subtotal = sum.toFixed();
  }

  let grandTotal = grandPrimary ?? grandReceipt ?? grandPayment ?? '0.00';

  const subMoney = safeMoney(subtotal, currency);
  const vatMoney = safeMoney(vatTotal, currency);
  const grandMoney = safeMoney(grandTotal, currency);

  if (subMoney.isZero() && !grandMoney.isZero()) {
    const diff = grandMoney.subtract(vatMoney);
    subtotal = diff.isNegative() ? grandMoney.toFixed() : diff.toFixed();
  } else if (vatMoney.isZero() && !grandMoney.isZero() && !subMoney.isZero()) {
    const diff = grandMoney.subtract(subMoney);
    if (!diff.isNegative()) {
      vatTotal = diff.toFixed();
    }
  } else if (grandMoney.isZero() && !subMoney.isZero()) {
    grandTotal = subMoney.add(vatMoney).toFixed();
  }

  return { subtotal, vatTotal, grandTotal };
}

function isSummaryOrHeaderLine(folded: string): boolean {
  return (
    /(?:toplam\s*tutar|matrah|hesaplanan\s*k\.?\s*d\.?\s*v|odenecek|vergiler\s*dahil|vergiler\s*haric|genel\s*toplam|ara\s*toplam|top\s*kdv|toplam\s*kdv|toplam\s*iskonto|kredi\s*karti|nakit|yalniz\s*:)/.test(
      folded,
    ) ||
    /^toplam(?:\s*[:#*=-]|\s+\d)/.test(folded) ||
    /(?:sira\s*no|birim\s*fiyat|kdv\s*orani|mal\s*hizmet\s*tutari)/.test(folded)
  );
}

function extractLineItemsFromOcrLines(
  lines: readonly ParsedOcrLine[],
  itemsStartIdx: number,
  currency: CurrencyCode,
  subtotal: string,
  vatTotal: string,
  grandTotal: string,
  fallbackVatRate: string,
): InvoiceLineItem[] {
  const items: InvoiceLineItem[] = [];

  // Desen 1: Birimli fatura satırı (sıra numarası isteğe bağlı — Tesseract tablo çizgisinde sıra no'yu atlayabilir)
  // Açıklama açgözlü `(.+)` ile alınır ve birimden hemen sonra parasal birim fiyat gelmesi beklenir
  // (böylece ürün adı içindeki "2700 GR" veya "1KG" miktar sütunu sanılmaz).
  const unitRe =
    /^(?:[|Il]?\s*\d{1,3}[.)]?\s+)?(.+)\s+(\d+(?:[.,]\d+)?)\s*(?:adet|ad\.?|kg\.?|gr\.?|lt\.?|mt\.?|m2|m3|saat|gun|ay|kutu|paket|pkt\.?|set|birim|hizmet|takim|koli|ton|c62|kgm|niu)(?=\s+(?:(?:tl|try|usd|eur|gbp|[₺$€£])\s*)?\d[\d.,]*[.,]\d{2})(.*)$/;

  for (const line of lines) {
    if (line.raw.length < 10 || isSummaryOrHeaderLine(line.folded)) continue;
    const m = unitRe.exec(line.folded);
    if (!m) continue;

    const foldedDesc = m[1] ?? '';
    const descStart = line.folded.indexOf(foldedDesc);
    const rawDesc =
      descStart >= 0 ? line.raw.slice(descStart, descStart + foldedDesc.length) : foldedDesc;
    const description = sanitizeUntrustedText(rawDesc.replace(/\s+/g, ' ').trim(), 160);
    const quantity = normalizeDecimalInput(m[2] ?? '1');
    const tailOffset = (m[0]?.length ?? line.folded.length) - (m[3]?.length ?? 0);
    const tailRaw = line.raw.slice(Math.max(0, tailOffset));
    const amounts = extractAmountMatches(tailRaw);
    if (!description || amounts.length === 0) continue;

    const unitPriceRaw = amounts[0] ?? '0.00';
    const lastAmountRaw = amounts[amounts.length - 1] ?? unitPriceRaw;
    const unitPriceMoney = safeMoney(unitPriceRaw, currency);
    const lineTotalMoney = safeMoney(lastAmountRaw, currency);
    if (unitPriceMoney.isZero() && lineTotalMoney.isZero()) continue;

    const effectiveLineTotal = !lineTotalMoney.isZero()
      ? lineTotalMoney.toFixed()
      : computeLineTotalDecimal(quantity, unitPriceMoney.toFixed(), currency);
    const effectiveUnitPrice = !unitPriceMoney.isZero()
      ? unitPriceMoney.toFixed()
      : effectiveLineTotal;

    const pctMatch = /%\s*(\d{1,2})\b/.exec(tailRaw);
    let vatRate = fallbackVatRate;
    if (pctMatch?.[1] && (STANDARD_TR_VAT_RATES as readonly string[]).includes(pctMatch[1])) {
      vatRate = pctMatch[1];
    } else if (amounts.length >= 3) {
      const possibleVat = amounts[amounts.length - 2] ?? '0.00';
      const inferred = inferVatRateFromAmounts(effectiveLineTotal, possibleVat, currency);
      if (inferred !== '0' || safeMoney(possibleVat, currency).isZero()) {
        vatRate = inferred;
      }
    }

    items.push({
      id: `line-${items.length + 1}`,
      description,
      quantity,
      unitPrice: effectiveUnitPrice,
      vatRate,
      lineTotal: effectiveLineTotal,
    });
  }

  if (items.length > 0) {
    return items;
  }

  // Desen 2: Tablo bölümü içindeki birimsiz kalem satırları (en az 2 parasal tutar içeren satırlar)
  if (itemsStartIdx >= 0) {
    for (let i = itemsStartIdx + 1; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (isSummaryOrHeaderLine(line.folded)) {
        if (items.length > 0) break;
        continue;
      }
      const amounts = extractAmountMatches(line.raw);
      if (amounts.length < 2) continue;

      const firstAmtIdx = line.raw.indexOf(amounts[0]!);
      const rawDesc = firstAmtIdx > 0 ? line.raw.slice(0, firstAmtIdx) : '';
      const cleanedDesc = rawDesc
        .replace(/^\s*[|Il]?\s*\d{1,3}[.)]?\s+/, '')
        .replace(/\s+\d+(?:[.,]\d+)?\s*$/, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (cleanedDesc.length < 2) continue;

      const unitPriceMoney = safeMoney(amounts[0]!, currency);
      const lineTotalMoney = safeMoney(amounts[amounts.length - 1]!, currency);
      if (unitPriceMoney.isZero() && lineTotalMoney.isZero()) continue;

      let vatRate = fallbackVatRate;
      const pctMatch = /%\s*(\d{1,2})\b/.exec(line.raw);
      if (pctMatch?.[1] && (STANDARD_TR_VAT_RATES as readonly string[]).includes(pctMatch[1])) {
        vatRate = pctMatch[1];
      } else if (amounts.length >= 3) {
        vatRate = inferVatRateFromAmounts(
          lineTotalMoney.toFixed(),
          amounts[amounts.length - 2]!,
          currency,
        );
      }

      items.push({
        id: `line-${items.length + 1}`,
        description: sanitizeUntrustedText(cleanedDesc, 160),
        quantity: '1',
        unitPrice: unitPriceMoney.isZero() ? lineTotalMoney.toFixed() : unitPriceMoney.toFixed(),
        vatRate,
        lineTotal: lineTotalMoney.isZero() ? unitPriceMoney.toFixed() : lineTotalMoney.toFixed(),
      });
    }
  }

  if (items.length > 0) {
    return items;
  }

  // Desen 3: Yazar kasa / perakende fiş kalemleri (örn. "KAHVE ÇEKİRDEK 1KG %1 *450,00")
  const receiptItems: Array<{ description: string; gross: Money; vatRate: string }> = [];
  for (const line of lines) {
    if (isSummaryOrHeaderLine(line.folded)) {
      if (receiptItems.length > 0) break;
      continue;
    }
    if (NON_PARTY_PREFIX_RE.test(line.folded)) continue;
    const amounts = extractAmountMatches(line.raw);
    if (amounts.length !== 1) continue;

    const amtToken = amounts[0]!;
    const amtMoney = safeMoney(amtToken, currency);
    if (amtMoney.isZero() || amtMoney.isNegative()) continue;

    // Tutar öncesi açıklamayı ve varsa KDV oranını ayır
    const prepped = preprocessAmountFragment(line.raw);
    const amtIdx = prepped.lastIndexOf(amtToken);
    if (amtIdx <= 2) continue;
    let descPart = prepped
      .slice(0, amtIdx)
      .replace(/[₺$€£*]+/g, ' ')
      .trim();

    let vatRate = fallbackVatRate;
    const rateMatch = /(?:\s+(?:%|%0|96|4|9|[“"']6)\s*|\s+)(0|1|8|10|18|20)\s*$/.exec(descPart);
    if (rateMatch?.[1]) {
      vatRate = rateMatch[1];
      descPart = descPart.slice(0, rateMatch.index).trim();
    }

    const letters = (foldTurkish(descPart).match(/[a-z]/g) ?? []).length;
    if (letters < 3) continue;

    receiptItems.push({
      description: sanitizeUntrustedText(descPart.replace(/\s+/g, ' '), 160),
      gross: amtMoney,
      vatRate,
    });
  }

  if (receiptItems.length > 0) {
    const grossSum = receiptItems.reduce((acc, r) => acc.add(r.gross), Money.zero(currency));
    const grandMoney = safeMoney(grandTotal, currency);
    const subMoney = safeMoney(subtotal, currency);
    const vatMoney = safeMoney(vatTotal, currency);
    const tol = Money.fromString('0.10', currency);

    // Fiş satırları KDV dahilse ve toplam genel toplama eşitse, Decimal ile KDV hariç nete çevir
    const isVatInclusive =
      !vatMoney.isZero() &&
      !grandMoney.isZero() &&
      grossSum.subtract(grandMoney).abs().compare(tol) <= 0;

    if (isVatInclusive) {
      const converted: InvoiceLineItem[] = [];
      let runningNet = Money.zero(currency);

      for (let idx = 0; idx < receiptItems.length; idx += 1) {
        const item = receiptItems[idx]!;
        const rateInt = Number.parseInt(item.vatRate, 10) || 0;
        let netMoney = item.gross.fraction(100, 100 + rateInt);
        if (idx === receiptItems.length - 1 && !subMoney.isZero()) {
          const remainder = subMoney.subtract(runningNet);
          if (!remainder.isNegative() && remainder.subtract(netMoney).abs().compare(tol) <= 0) {
            netMoney = remainder;
          }
        }
        runningNet = runningNet.add(netMoney);
        converted.push({
          id: `line-${idx + 1}`,
          description: item.description,
          quantity: '1',
          unitPrice: netMoney.toFixed(),
          vatRate: item.vatRate,
          lineTotal: netMoney.toFixed(),
        });
      }
      return converted;
    }

    return receiptItems.map((item, idx) => ({
      id: `line-${idx + 1}`,
      description: item.description,
      quantity: '1',
      unitPrice: item.gross.toFixed(),
      vatRate: item.vatRate,
      lineTotal: item.gross.toFixed(),
    }));
  }

  const hasAmount = !safeMoney(subtotal, currency).isZero();
  return [
    {
      id: 'line-1',
      description: hasAmount ? 'Fatura Kalemi' : '',
      quantity: '1',
      unitPrice: subtotal,
      vatRate: hasAmount ? fallbackVatRate : '20',
      lineTotal: subtotal,
    },
  ];
}

function isValidTaxIdCandidate(digits: string): boolean {
  if (digits.length === 10) {
    return true;
  }
  // Geçerli Türkiye TCKN asla 0 ile başlamaz (0216/0532 gibi telefon numaralarını ayıklar)
  if (digits.length === 11 && !digits.startsWith('0')) {
    return true;
  }
  return false;
}

const TAX_LABEL_VALUE_RE =
  /(?:v\.?\s*k\.?\s*n\.?|t\.?\s*c\.?\s*k\.?\s*n\.?|v\.?\s*n\.?|vno|vergi\s*(?:kimlik\s*)?no(?:\s*\/\s*dairesi)?|vergi\s*dairesi\s*\/\s*no|t\.?\s*c\.?\s*(?:kimlik\s*)?no)\s*[:#./-]?\s*(?:[a-z\s/.-]{0,28})?(\d[\d\s]{8,13}\d)/;

const VD_NUMBER_RE =
  /(?:v\.?\s*d\.?|vergi\s*dairesi)\s*[:#./-]?\s*(?:[a-z\s/.-]{0,24})?(\d[\d\s]{8,13}\d)/;

const TAX_LABEL_ONLY_RE =
  /^(?:v\.?\s*k\.?\s*n\.?|t\.?\s*c\.?\s*k\.?\s*n\.?|vergi\s*(?:kimlik\s*)?no|t\.?\s*c\.?\s*kimlik\s*no)\s*[:#.-]?$/;

function extractTaxIdFromSection(sectionLines: readonly ParsedOcrLine[]): string {
  for (let i = 0; i < sectionLines.length; i += 1) {
    const line = sectionLines[i]!;
    const target = line.leftFolded;
    if (
      /\b(?:tel|telefon|fax|faks|cep|gsm|mersis|iban|hesap\s*no)\b/.test(target) &&
      !/(?:v\.?\s*k\.?\s*n|tckn|vergi|v\.?\s*d\.?)/.test(target)
    ) {
      continue;
    }

    for (const candidateStr of [line.leftFolded, line.folded]) {
      const m = TAX_LABEL_VALUE_RE.exec(candidateStr) ?? VD_NUMBER_RE.exec(candidateStr);
      if (m?.[1]) {
        const digits = m[1].replace(/\D/g, '');
        if (isValidTaxIdCandidate(digits)) {
          return digits;
        }
      }
    }

    // Etiket bu satırda, 10-11 haneli numara hemen bir sonraki satırda olabilir
    if (TAX_LABEL_ONLY_RE.test(target) && i + 1 < sectionLines.length) {
      const nextDigits = sectionLines[i + 1]!.leftFolded.replace(/\D/g, '');
      if (
        sectionLines[i + 1]!.leftFolded.replace(/[\d\s-]/g, '').length === 0 &&
        isValidTaxIdCandidate(nextDigits)
      ) {
        return nextDigits;
      }
    }
  }
  return '';
}

function extractPartyNameFromLines(
  sectionLines: readonly ParsedOcrLine[],
  mode: 'seller' | 'buyer',
): string {
  if (sectionLines.length === 0) return '';

  if (mode === 'buyer') {
    const first = sectionLines[0]!;
    const inline = cleanPartyName(first.leftRaw);
    if (inline && isPlausiblePartyName(inline)) {
      const next = sectionLines[1];
      if (
        next &&
        COMPANY_CONTINUATION_RE.test(next.leftFolded) &&
        isPlausiblePartyName(next.leftRaw)
      ) {
        return sanitizeUntrustedText(`${inline} ${cleanPartyName(next.leftRaw)}`, 140).trim();
      }
      return inline;
    }
    for (let i = 1; i < Math.min(sectionLines.length, 4); i += 1) {
      const cand = sectionLines[i]!;
      if (isPlausiblePartyName(cand.leftRaw)) {
        let name = cleanPartyName(cand.leftRaw);
        const next = sectionLines[i + 1];
        if (
          next &&
          COMPANY_CONTINUATION_RE.test(next.leftFolded) &&
          isPlausiblePartyName(next.leftRaw)
        ) {
          name = sanitizeUntrustedText(`${name} ${cleanPartyName(next.leftRaw)}`, 140).trim();
        }
        return name;
      }
    }
    return '';
  }

  // Satıcı: 1) Açık etiketli satır (Satıcı:, Tedarikçi:, Firma Ünvanı:)
  const labeledIdx = sectionLines.findIndex((l) =>
    /^(?:satici\s*(?:\([^)]*\))?|tedarikci|firma\s*unvani?|unvani?)\s*[:#.-]/.test(l.leftFolded),
  );
  if (labeledIdx >= 0) {
    const inline = cleanPartyName(sectionLines[labeledIdx]!.leftRaw);
    if (inline.length >= 2) {
      return inline;
    }
    const next = sectionLines[labeledIdx + 1];
    if (next && isPlausiblePartyName(next.leftRaw)) {
      return cleanPartyName(next.leftRaw);
    }
  }

  // Satıcı: 2) Şirket eki veya sektör anahtar kelimesi içeren ilk geçerli satır
  const companyIdx = sectionLines.findIndex(
    (l) => COMPANY_KEYWORD_RE.test(l.leftFolded) && isPlausiblePartyName(l.leftRaw),
  );
  if (companyIdx >= 0) {
    let name = cleanPartyName(sectionLines[companyIdx]!.leftRaw);
    // Önceki satır şirket ünvanının ilk yarısıysa birleştir
    if (
      companyIdx > 0 &&
      COMPANY_CONTINUATION_RE.test(sectionLines[companyIdx]!.leftFolded) &&
      isPlausiblePartyName(sectionLines[companyIdx - 1]!.leftRaw)
    ) {
      name = `${cleanPartyName(sectionLines[companyIdx - 1]!.leftRaw)} ${name}`;
    } else if (
      companyIdx + 1 < sectionLines.length &&
      COMPANY_CONTINUATION_RE.test(sectionLines[companyIdx + 1]!.leftFolded) &&
      isPlausiblePartyName(sectionLines[companyIdx + 1]!.leftRaw)
    ) {
      name = `${name} ${cleanPartyName(sectionLines[companyIdx + 1]!.leftRaw)}`;
    }
    return sanitizeUntrustedText(name.replace(/\s+/g, ' ').trim(), 140).trim();
  }

  // Satıcı: 3) Şahıs şirketi / küçük esnaf / fiş yedeği — üst bölümdeki ilk anlamlı metin satırı
  for (let i = 0; i < Math.min(sectionLines.length, 8); i += 1) {
    const cand = sectionLines[i]!;
    if (isPlausiblePartyName(cand.leftRaw)) {
      return cleanPartyName(cand.leftRaw);
    }
  }

  return '';
}

function extractInvoiceNumber(
  lines: readonly ParsedOcrLine[],
  rawText: string,
  foldedText: string,
): string {
  const labeledRe =
    /(?:fatura\s*no|belge\s*no|fis\s*no|seri\s*(?:\/|\s*-\s*)?\s*sira\s*no|invoice\s*no)\s*[:#.-]?\s*([a-z0-9][a-z0-9/-]{2,24})/;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const m = labeledRe.exec(line.folded);
    if (m?.[1]) {
      const tokenStart = m.index + m[0].length - m[1].length;
      const rawToken = line.raw
        .slice(tokenStart, tokenStart + m[1].length)
        .trim()
        .toUpperCase();
      if (/\d/.test(rawToken) && !/^\d{2}[./-]\d{2}[./-]\d{4}$/.test(rawToken)) {
        return rawToken;
      }
    }

    if (
      /^(?:fatura\s*no|belge\s*no|fis\s*no)\s*[:#.-]?$/.test(line.folded) &&
      i + 1 < lines.length
    ) {
      const nextToken = lines[i + 1]!.raw.trim().split(/\s+/)[0]?.toUpperCase() ?? '';
      if (/^[A-Z0-9][A-Z0-9/-]{2,24}$/.test(nextToken) && /\d/.test(nextToken)) {
        return nextToken;
      }
    }
  }

  const textLabeled = labeledRe.exec(foldedText);
  if (textLabeled?.[1] && /\d/.test(textLabeled[1])) {
    return textLabeled[1].toUpperCase();
  }

  // Standart 16 haneli GİB e-Fatura / e-Arşiv numarası (ör. GIB2026000045678, EAR2024000000001)
  const gibMatch = /\b([A-Z0-9]{3}20\d{2}\d{8,10})\b/.exec(rawText);
  if (gibMatch?.[1]) {
    return gibMatch[1].toUpperCase();
  }

  return '';
}

function extractInvoiceDate(foldedText: string): string {
  const labeledDateMatch =
    /(?:fatura\s*tarihi|duzenleme\s*tarihi|belge\s*tarihi|tarih|date)\s*[:#.-]?\s*(\d{1,2}\s*[./-]\s*\d{1,2}\s*[./-]\s*20\d{2}|20\d{2}\s*[./-]\s*\d{1,2}\s*[./-]\s*\d{1,2})/.exec(
      foldedText,
    );
  if (labeledDateMatch?.[1]) {
    const parsed = normalizeParsedDate(labeledDateMatch[1]);
    if (parsed) return parsed;
  }

  const anyDateMatch =
    /\b(\d{1,2}\s*[./-]\s*\d{1,2}\s*[./-]\s*20\d{2})\b/.exec(foldedText) ??
    /\b(20\d{2}\s*[./-]\s*\d{1,2}\s*[./-]\s*\d{1,2})\b/.exec(foldedText);
  if (anyDateMatch?.[1]) {
    const parsed = normalizeParsedDate(anyDateMatch[1]);
    if (parsed) return parsed;
  }

  return todayIsoDate();
}

/**
 * Sunucu tarafı Türkçe e-Arşiv / e-Fatura / perakende fiş OCR metin ayrıştırıcısı.
 * Tüm parasal mutabakatlar @ledgera/money Decimal ile deterministik yapılır.
 */
export function parseOcrInvoiceText(
  rawText: string,
  fileName: string,
  ownCompanyTaxId?: string,
): ParsedInvoiceResult {
  const text = sanitizeUntrustedText(rawText, 24_000);
  const foldedText = foldTurkish(text);

  const lines: ParsedOcrLine[] = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((raw) => {
      const folded = foldTurkish(raw);
      const { leftRaw, leftFolded } = splitLeftColumn(raw);
      return { raw, folded, leftRaw, leftFolded };
    });

  const currency = detectCurrencyFromText(foldedText, text);

  const buyerStartIdx = lines.findIndex((l) =>
    /^(?:alici\s*(?:\([^)]*\))?\s*[:#.-]?|sayin(?:\s|$|:)|musteri\s*[:#.-])/.test(l.leftFolded),
  );
  const itemsStartIdx = lines.findIndex(
    (l) =>
      /(?:sira\b.*(?:urun|mal|hizmet|aciklama|cinsi)|mal\s*hizmet.*(?:miktar|birim|fiyat|tutar)|urun\s*\/?\s*hizmet.*(?:miktar|birim|fiyat|tutar))/.test(
        l.folded,
      ) && !/(?:toplam\s*tutari)/.test(l.folded),
  );

  const sellerEndIdx =
    buyerStartIdx > 0
      ? buyerStartIdx
      : itemsStartIdx > 0
        ? itemsStartIdx
        : Math.min(lines.length, 14);
  const sellerLines = lines.slice(0, sellerEndIdx);
  const buyerLines =
    buyerStartIdx >= 0
      ? lines.slice(
          buyerStartIdx,
          itemsStartIdx > buyerStartIdx
            ? itemsStartIdx
            : Math.min(lines.length, buyerStartIdx + 10),
        )
      : [];

  const sellerName = extractPartyNameFromLines(sellerLines, 'seller');
  const buyerName = extractPartyNameFromLines(buyerLines, 'buyer');

  const explicitSellerVkn =
    /(?:satici\s*v\.?k\.?n\.?|tedarikci\s*v\.?k\.?n\.?)\s*[:#.-]?\s*(\d{10,11})\b/.exec(
      foldedText,
    )?.[1] ?? '';
  const explicitBuyerVkn =
    /(?:alici\s*v\.?k\.?n\.?|musteri\s*v\.?k\.?n\.?)\s*[:#.-]?\s*(\d{10,11})\b/.exec(
      foldedText,
    )?.[1] ?? '';

  let sellerTaxId = explicitSellerVkn || extractTaxIdFromSection(sellerLines);
  const buyerTaxId = explicitBuyerVkn || extractTaxIdFromSection(buyerLines);
  if (!sellerTaxId) {
    sellerTaxId = extractTaxIdFromSection(lines);
  }

  const ownVkn = (ownCompanyTaxId ?? '').replace(/\D/g, '');
  const direction: InvoiceDirection =
    ownVkn.length >= 10 && sellerTaxId === ownVkn ? 'sale' : 'purchase';
  const counterpartyName = direction === 'sale' ? buyerName || sellerName : sellerName;
  const counterpartyTaxId = direction === 'sale' ? buyerTaxId || sellerTaxId : sellerTaxId;

  const candidateInvoiceNo = extractInvoiceNumber(lines, text, foldedText);
  const invoiceDate = extractInvoiceDate(foldedText);

  let { subtotal, vatTotal, grandTotal } = extractTotalsFromOcrLines(lines, currency);
  const inferredVatRate = inferVatRateFromAmounts(subtotal, vatTotal, currency);

  const lineItems = extractLineItemsFromOcrLines(
    lines,
    itemsStartIdx,
    currency,
    subtotal,
    vatTotal,
    grandTotal,
    inferredVatRate,
  );

  if (safeMoney(grandTotal, currency).isZero() && lineItems.length > 0) {
    const recomputed = recalculateInvoiceTotals(lineItems, currency);
    if (!safeMoney(recomputed.grandTotal, currency).isZero()) {
      subtotal = recomputed.subtotal;
      vatTotal = recomputed.vatTotal;
      grandTotal = recomputed.grandTotal;
    }
  }

  const stemName = fileName.replace(/\.[^.]+$/, '');

  return {
    direction,
    supplierName: counterpartyName,
    supplierTaxId: counterpartyTaxId,
    invoiceNo: candidateInvoiceNo || stemName,
    invoiceDate,
    currency,
    lineItems,
    subtotal,
    vatTotal,
    grandTotal,
    extractedText: text || undefined,
  };
}
