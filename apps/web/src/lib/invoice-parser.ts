import { Money, checkJournalBalance, type CurrencyCode } from '@ledgera/money';
import { sanitizeUntrustedText } from './safe-preview';
import type {
  ChartAccount,
  InvoiceDirection,
  InvoiceLineItem,
  JournalEntryLine,
  UploadedDocFormat,
  UploadedDocument,
  VendorRule,
  WorkspaceProfile,
} from './workspace-types';

const XXE_FORBIDDEN_RE = /<!\s*(DOCTYPE|ENTITY)\b/i;

/**
 * Türkçe veya uluslararası sayı metnini güvenli ondalık string'e normalize eder (örn. "2.490,50" -> "2490.50").
 * IEEE float kullanılmaz; string tabanlı doğrulama + Money.fromString uygulanır.
 */
export function normalizeDecimalInput(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^\d.,-]/g, '')
    .replace(/(?!^)-/g, '');
  if (!cleaned) {
    return '0.00';
  }

  const lastComma = cleaned.lastIndexOf(',');
  const lastDot = cleaned.lastIndexOf('.');

  let normalized = cleaned;
  if (lastComma > -1 && lastDot > -1) {
    if (lastComma > lastDot) {
      // 1.234,56 -> 1234.56
      normalized = cleaned.replace(/\./g, '').replace(',', '.');
    } else {
      // 1,234.56 -> 1234.56
      normalized = cleaned.replace(/,/g, '');
    }
  } else if (lastComma > -1) {
    const decimals = cleaned.length - lastComma - 1;
    normalized = decimals <= 4 ? cleaned.replace(',', '.') : cleaned.replace(/,/g, '');
  } else if (lastDot > -1) {
    const parts = cleaned.split('.');
    if (parts.length > 2) {
      const last = parts.pop() ?? '';
      normalized = `${parts.join('')}.${last}`;
    }
  }

  if (!/^-?\d+(\.\d+)?$/.test(normalized)) {
    return '0.00';
  }
  return normalized;
}

export function safeMoney(raw: string, currency: CurrencyCode = 'TRY'): Money {
  try {
    return Money.fromString(normalizeDecimalInput(raw), currency);
  } catch {
    return Money.zero(currency);
  }
}

export function formatMoneyTr(raw: string, currency = 'TRY'): string {
  const normalized = safeMoney(raw, currency).toFixed();
  const isNeg = normalized.startsWith('-');
  const abs = isNeg ? normalized.slice(1) : normalized;
  const [intPart = '0', decPart = '00'] = abs.split('.');
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const suffix = currency === 'TRY' ? 'TL' : currency;
  return `${isNeg ? '-' : ''}${grouped},${decPart} ${suffix}`;
}

export function formatDateTr(isoDate: string): string {
  const trimmed = isoDate.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(trimmed);
  if (!match) {
    return trimmed || '—';
  }
  return `${match[3]}.${match[2]}.${match[1]}`;
}

export function todayIsoDate(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function computeLineTotalDecimal(
  quantity: string,
  unitPrice: string,
  currency: CurrencyCode = 'TRY',
): string {
  const qty = normalizeDecimalInput(quantity || '1');
  const price = safeMoney(unitPrice, currency);
  try {
    return price.multiplyByRate(qty).toFixed();
  } catch {
    return '0.00';
  }
}

export function recalculateInvoiceTotals(
  lineItems: readonly InvoiceLineItem[],
  currency: CurrencyCode = 'TRY',
): { subtotal: string; vatTotal: string; grandTotal: string } {
  let subtotal = Money.zero(currency);
  let vatTotal = Money.zero(currency);

  for (const item of lineItems) {
    const lineNet = safeMoney(item.lineTotal, currency);
    subtotal = subtotal.add(lineNet);
    const rateNum = normalizeDecimalInput(item.vatRate || '0');
    try {
      // KDV = Matrah * (Oran / 100) — tam ondalık bölme
      const rateFraction = safeMoney(rateNum, currency).multiplyByRate('0.01').toFixed();
      const lineVat = lineNet.multiplyByRate(rateFraction);
      vatTotal = vatTotal.add(lineVat);
    } catch {
      // Geçersiz oran 0 kabul edilir
    }
  }

  const grandTotal = subtotal.add(vatTotal);
  return {
    subtotal: subtotal.toFixed(),
    vatTotal: vatTotal.toFixed(),
    grandTotal: grandTotal.toFixed(),
  };
}

function getElementsByLocalName(root: Document | Element, localName: string): Element[] {
  const out: Element[] = [];
  const all = root.getElementsByTagName('*');
  for (let i = 0; i < all.length; i += 1) {
    const el = all.item(i);
    if (el && el.localName === localName) {
      out.push(el);
    }
  }
  return out;
}

function getFirstText(root: Document | Element, localName: string): string {
  const matches = getElementsByLocalName(root, localName);
  const text = matches[0]?.textContent?.trim() ?? '';
  return sanitizeUntrustedText(text, 240).trim();
}

function extractPartyInfo(partyContainer: Element | undefined): { name: string; taxId: string } {
  if (!partyContainer) {
    return { name: '', taxId: '' };
  }
  const partyName = getFirstText(partyContainer, 'Name');
  const firstName = getFirstText(partyContainer, 'FirstName');
  const familyName = getFirstText(partyContainer, 'FamilyName');
  const name = partyName || [firstName, familyName].filter(Boolean).join(' ').trim();

  const ids = getElementsByLocalName(partyContainer, 'ID');
  let taxId = '';
  for (const idEl of ids) {
    const scheme = (idEl.getAttribute('schemeID') ?? '').toUpperCase();
    const val = (idEl.textContent ?? '').replace(/\D/g, '');
    if ((scheme === 'VKN' || scheme === 'TCKN') && (val.length === 10 || val.length === 11)) {
      taxId = val;
      break;
    }
    if (!taxId && (val.length === 10 || val.length === 11)) {
      taxId = val;
    }
  }
  return { name, taxId };
}

export interface ParsedInvoiceResult {
  readonly direction: InvoiceDirection;
  readonly supplierName: string;
  readonly supplierTaxId: string;
  readonly invoiceNo: string;
  readonly invoiceDate: string;
  readonly currency: string;
  readonly lineItems: readonly InvoiceLineItem[];
  readonly subtotal: string;
  readonly vatTotal: string;
  readonly grandTotal: string;
  readonly extractedText?: string;
}

/**
 * XXE korumalı istemci tarafı UBL-TR e-Fatura / e-Arşiv XML ayrıştırıcı.
 */
export function parseUblTrXml(
  rawXml: string,
  ownCompanyTaxId?: string,
): ParsedInvoiceResult | null {
  if (XXE_FORBIDDEN_RE.test(rawXml)) {
    throw new Error('XML içinde DTD/ENTITY bildirimi güvenlik nedeniyle engellendi.');
  }
  if (typeof DOMParser === 'undefined') {
    return null;
  }

  const parser = new DOMParser();
  const doc = parser.parseFromString(rawXml, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length > 0) {
    throw new Error('XML belgesi ayrıştırılamadı. Dosya biçimini kontrol edin.');
  }

  const invoiceNo = getFirstText(doc, 'ID');
  const invoiceDate = getFirstText(doc, 'IssueDate') || todayIsoDate();
  const currency = (getFirstText(doc, 'DocumentCurrencyCode') || 'TRY').toUpperCase();

  const supplierEl = getElementsByLocalName(doc, 'AccountingSupplierParty')[0];
  const customerEl = getElementsByLocalName(doc, 'AccountingCustomerParty')[0];
  const supplier = extractPartyInfo(supplierEl);
  const customer = extractPartyInfo(customerEl);

  const ownVkn = (ownCompanyTaxId ?? '').replace(/\D/g, '');
  const direction: InvoiceDirection =
    ownVkn.length >= 10 && supplier.taxId === ownVkn ? 'sale' : 'purchase';

  const counterparty = direction === 'sale' ? customer : supplier;

  const xmlLines = getElementsByLocalName(doc, 'InvoiceLine');
  const lineItems: InvoiceLineItem[] = xmlLines.map((lineEl, index) => {
    const itemEl = getElementsByLocalName(lineEl, 'Item')[0];
    const desc =
      (itemEl ? getFirstText(itemEl, 'Name') : '') ||
      getFirstText(lineEl, 'Note') ||
      `Kalem ${index + 1}`;
    const qty = normalizeDecimalInput(getFirstText(lineEl, 'InvoicedQuantity') || '1');
    const lineExt = normalizeDecimalInput(getFirstText(lineEl, 'LineExtensionAmount') || '0');
    const priceEl = getElementsByLocalName(lineEl, 'Price')[0];
    const unitPriceRaw = priceEl ? getFirstText(priceEl, 'PriceAmount') : '';
    const unitPrice = unitPriceRaw ? normalizeDecimalInput(unitPriceRaw) : lineExt;
    const taxSubEl = getElementsByLocalName(lineEl, 'TaxSubtotal')[0];
    const vatRate = normalizeDecimalInput(
      (taxSubEl ? getFirstText(taxSubEl, 'Percent') : '') ||
        getFirstText(lineEl, 'Percent') ||
        '20',
    );
    const lineTotal =
      safeMoney(lineExt, currency).isZero() && !safeMoney(unitPrice, currency).isZero()
        ? computeLineTotalDecimal(qty, unitPrice, currency)
        : safeMoney(lineExt, currency).toFixed();

    return {
      id: `line-${index + 1}`,
      description: desc,
      quantity: qty,
      unitPrice: safeMoney(unitPrice, currency).toFixed(),
      vatRate: String(Math.round(Number(vatRate) || 0)),
      lineTotal,
    };
  });

  const monetaryEl = getElementsByLocalName(doc, 'LegalMonetaryTotal')[0];
  const xmlSubtotal = monetaryEl ? getFirstText(monetaryEl, 'TaxExclusiveAmount') : '';
  const xmlPayable = monetaryEl
    ? getFirstText(monetaryEl, 'PayableAmount') || getFirstText(monetaryEl, 'TaxInclusiveAmount')
    : '';
  const topTaxTotals = Array.from(doc.documentElement.children).filter(
    (el) => el.localName === 'TaxTotal',
  );
  const xmlVat = topTaxTotals[0] ? getFirstText(topTaxTotals[0], 'TaxAmount') : '';

  const computed = recalculateInvoiceTotals(lineItems, currency);
  const subtotal = xmlSubtotal ? safeMoney(xmlSubtotal, currency).toFixed() : computed.subtotal;
  const vatTotal = xmlVat ? safeMoney(xmlVat, currency).toFixed() : computed.vatTotal;
  const grandTotal = xmlPayable
    ? safeMoney(xmlPayable, currency).toFixed()
    : safeMoney(subtotal, currency).add(safeMoney(vatTotal, currency)).toFixed();

  const finalItems: InvoiceLineItem[] =
    lineItems.length > 0
      ? lineItems
      : [
          {
            id: 'line-1',
            description: 'Fatura Kalemi',
            quantity: '1',
            unitPrice: subtotal,
            vatRate: '20',
            lineTotal: subtotal,
          },
        ];

  return {
    direction,
    supplierName: counterparty.name,
    supplierTaxId: counterparty.taxId,
    invoiceNo,
    invoiceDate,
    currency,
    lineItems: finalItems,
    subtotal,
    vatTotal,
    grandTotal,
  };
}

function decodePdfLiteralStrings(chunk: string): string[] {
  const pieces: string[] = [];
  let i = 0;
  while (i < chunk.length) {
    if (chunk[i] === '(') {
      let depth = 1;
      let buf = '';
      i += 1;
      while (i < chunk.length && depth > 0) {
        const ch = chunk[i];
        if (ch === '\\' && i + 1 < chunk.length) {
          const next = chunk[i + 1];
          if (next === 'n') buf += '\n';
          else if (next === 'r') buf += '\r';
          else if (next === 't') buf += '\t';
          else buf += next;
          i += 2;
          continue;
        }
        if (ch === '(') depth += 1;
        else if (ch === ')') depth -= 1;
        if (depth > 0) buf += ch;
        i += 1;
      }
      if (buf.trim().length > 0) {
        pieces.push(buf);
      }
    } else {
      i += 1;
    }
  }
  return pieces;
}

async function tryInflateStream(bytes: Uint8Array): Promise<string> {
  if (typeof DecompressionStream === 'undefined') {
    return '';
  }
  try {
    const stream = new DecompressionStream('deflate');
    const writer = stream.writable.getWriter();
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    void writer.write(copy);
    void writer.close();
    const response = new Response(stream.readable);
    const buffer = await response.arrayBuffer();
    return new TextDecoder('latin1').decode(buffer);
  } catch {
    return '';
  }
}

/**
 * Bağımlılıksız, hafif istemci tarafı PDF metin çıkarıcı (metin katmanlı e-Fatura/e-Arşiv PDF'leri için).
 * Taranmış (yalnızca görsel) PDF'lerde boş metin döner; kullanıcı yan önizlemeden doğrudan düzenler.
 */
export async function extractTextFromPdfBuffer(buffer: ArrayBuffer): Promise<string> {
  const bytes = new Uint8Array(buffer);
  const latin = new TextDecoder('latin1').decode(bytes);
  const extractedChunks: string[] = [];

  // 1. Sıkıştırılmamış BT...ET blokları
  const btRe = /BT([\s\S]{1,8000}?)ET/g;
  let m: RegExpExecArray | null = btRe.exec(latin);
  while (m !== null && extractedChunks.length < 400) {
    const inner = m[1] ?? '';
    extractedChunks.push(...decodePdfLiteralStrings(inner));
    m = btRe.exec(latin);
  }

  // 2. FlateDecode akışlarını açıp metin ara (en fazla ilk 12 akış — hızlı ve güvenli)
  let streamIdx = 0;
  let pos = 0;
  while (streamIdx < 12) {
    const start = latin.indexOf('stream', pos);
    if (start < 0) break;
    let dataStart = start + 6;
    if (latin[dataStart] === '\r' && latin[dataStart + 1] === '\n') dataStart += 2;
    else if (latin[dataStart] === '\n') dataStart += 1;
    const end = latin.indexOf('endstream', dataStart);
    if (end < 0) break;

    const headerSlice = latin.slice(Math.max(0, start - 200), start);
    if (/FlateDecode/i.test(headerSlice) && end - dataStart > 8 && end - dataStart < 250_000) {
      const inflated = await tryInflateStream(bytes.subarray(dataStart, end));
      if (inflated) {
        const innerRe = /BT([\s\S]{1,16000}?)ET/g;
        let im: RegExpExecArray | null = innerRe.exec(inflated);
        while (im !== null && extractedChunks.length < 600) {
          extractedChunks.push(...decodePdfLiteralStrings(im[1] ?? ''));
          im = innerRe.exec(inflated);
        }
      }
    }

    pos = end + 9;
    streamIdx += 1;
  }

  return sanitizeUntrustedText(extractedChunks.join(' ').replace(/\s+/g, ' ').trim(), 12000);
}

/**
 * PDF metin katmanından temel Türkçe fatura alanlarını sezgisel olarak yakalar.
 */
export function parseInvoiceFieldsFromText(rawText: string, fileName: string): ParsedInvoiceResult {
  const text = sanitizeUntrustedText(rawText, 12000);

  const invoiceNoMatch =
    /(?:Fatura\s*No|Belge\s*No|Invoice\s*No)\s*[:#-]?\s*([A-Z0-9-]{6,22})/i.exec(text) ??
    /\b([A-Z]{3}20\d{2}\d{6,10})\b/.exec(text);

  const dateMatch =
    /(?:Fatura\s*Tarihi|Düzenleme\s*Tarihi|Tarih)\s*[:-]?\s*(\d{2}[./-]\d{2}[./-]\d{4}|\d{4}-\d{2}-\d{2})/i.exec(
      text,
    ) ?? /\b(\d{2}[./]\d{2}[./]20\d{2})\b/.exec(text);

  let invoiceDate = todayIsoDate();
  if (dateMatch?.[1]) {
    const rawDate = dateMatch[1];
    const trDate = /^(\d{2})[./-](\d{2})[./-](\d{4})$/.exec(rawDate);
    if (trDate) {
      invoiceDate = `${trDate[3]}-${trDate[2]}-${trDate[1]}`;
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
      invoiceDate = rawDate;
    }
  }

  const vknMatch = /(?:VKN|Vergi\s*No|TCKN)\s*[:-]?\s*(\d{10,11})/i.exec(text);
  const totalMatch =
    /(?:Ödenecek\s*Tutar|Genel\s*Toplam|Vergiler\s*Dahil\s*Toplam)\s*[:-]?\s*([\d.,]+)/i.exec(text);
  const vatMatch = /(?:Hesaplanan\s*KDV|Toplam\s*KDV|KDV\s*Tutarı)\s*[:-]?\s*([\d.,]+)/i.exec(text);
  const netMatch = /(?:Mal\s*Hizmet\s*Toplam|Ara\s*Toplam|Matrah)\s*[:-]?\s*([\d.,]+)/i.exec(text);

  const grandTotal = totalMatch?.[1] ? safeMoney(totalMatch[1]).toFixed() : '0.00';
  const vatTotal = vatMatch?.[1] ? safeMoney(vatMatch[1]).toFixed() : '0.00';
  let subtotal = netMatch?.[1] ? safeMoney(netMatch[1]).toFixed() : '0.00';

  if (subtotal === '0.00' && grandTotal !== '0.00') {
    const diff = safeMoney(grandTotal).subtract(safeMoney(vatTotal));
    subtotal = diff.isNegative() ? grandTotal : diff.toFixed();
  }

  const stemName = fileName.replace(/\.[^.]+$/, '');

  return {
    direction: 'purchase',
    supplierName: '',
    supplierTaxId: vknMatch?.[1] ?? '',
    invoiceNo: invoiceNoMatch?.[1] ?? stemName,
    invoiceDate,
    currency: 'TRY',
    lineItems: [
      {
        id: 'line-1',
        description: 'Fatura Kalemi',
        quantity: '1',
        unitPrice: subtotal,
        vatRate: vatTotal !== '0.00' ? '20' : '0',
        lineTotal: subtotal,
      },
    ],
    subtotal,
    vatTotal,
    grandTotal,
    extractedText: text || undefined,
  };
}

export function detectFileFormat(file: File): UploadedDocFormat | null {
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.xml') || file.type === 'application/xml' || file.type === 'text/xml') {
    return 'xml';
  }
  if (lower.endsWith('.pdf') || file.type === 'application/pdf') {
    return 'pdf';
  }
  if (
    lower.endsWith('.jpg') ||
    lower.endsWith('.jpeg') ||
    lower.endsWith('.png') ||
    lower.endsWith('.webp') ||
    file.type.startsWith('image/')
  ) {
    return 'image';
  }
  return null;
}

export function resolveAccountsForDocument(
  doc: Pick<UploadedDocument, 'direction' | 'supplierTaxId'>,
  rules: readonly VendorRule[],
  profile: WorkspaceProfile,
): { expenseAccountCode: string; vatAccountCode: string; counterpartyAccountCode: string } {
  const cleanTax = doc.supplierTaxId.replace(/\D/g, '');
  const matched = cleanTax
    ? rules.find((r) => r.taxId.replace(/\D/g, '') === cleanTax && r.direction === doc.direction)
    : undefined;

  if (matched) {
    return {
      expenseAccountCode: matched.expenseAccountCode,
      vatAccountCode: matched.vatAccountCode,
      counterpartyAccountCode: matched.counterpartyAccountCode,
    };
  }

  if (doc.direction === 'sale') {
    return {
      expenseAccountCode: profile.defaultRevenueAccount,
      vatAccountCode: profile.defaultSalesVatAccount,
      counterpartyAccountCode: profile.defaultCustomerAccount,
    };
  }

  return {
    expenseAccountCode: profile.defaultExpenseAccount,
    vatAccountCode: profile.defaultPurchaseVatAccount,
    counterpartyAccountCode: profile.defaultVendorAccount,
  };
}

export function findAccountName(code: string, accounts: readonly ChartAccount[]): string {
  return accounts.find((a) => a.code === code)?.name ?? `Hesap ${code}`;
}

/**
 * İncelenmiş belgeden @ledgera/money Decimal ile birebir dengeli yevmiye satırları üretir.
 */
export function buildJournalLinesFromDocument(
  doc: UploadedDocument,
  accounts: readonly ChartAccount[],
): {
  lines: readonly JournalEntryLine[];
  balanced: boolean;
  totalDebit: string;
  totalCredit: string;
} {
  const currency = doc.currency || 'TRY';
  const net = safeMoney(doc.subtotal, currency);
  const vat = safeMoney(doc.vatTotal, currency);
  const computedTotal = net.add(vat);
  const grand = safeMoney(doc.grandTotal, currency);
  const effectiveTotal = grand.equals(computedTotal) ? grand : computedTotal;

  const baseDesc = [doc.supplierName || doc.fileName, doc.invoiceNo].filter(Boolean).join(' — ');
  const lines: JournalEntryLine[] = [];

  if (doc.direction === 'purchase') {
    if (!net.isZero()) {
      lines.push({
        id: `${doc.id}-l1`,
        accountCode: doc.expenseAccountCode,
        accountName: findAccountName(doc.expenseAccountCode, accounts),
        description: baseDesc,
        debit: net.toFixed(),
        credit: '0.00',
      });
    }
    if (!vat.isZero()) {
      lines.push({
        id: `${doc.id}-l2`,
        accountCode: doc.vatAccountCode,
        accountName: findAccountName(doc.vatAccountCode, accounts),
        description: `${baseDesc} KDV`,
        debit: vat.toFixed(),
        credit: '0.00',
      });
    }
    if (!effectiveTotal.isZero()) {
      lines.push({
        id: `${doc.id}-l3`,
        accountCode: doc.counterpartyAccountCode,
        accountName: doc.supplierName
          ? `${findAccountName(doc.counterpartyAccountCode, accounts)} - ${doc.supplierName}`
          : findAccountName(doc.counterpartyAccountCode, accounts),
        description: baseDesc,
        debit: '0.00',
        credit: effectiveTotal.toFixed(),
      });
    }
  } else {
    if (!effectiveTotal.isZero()) {
      lines.push({
        id: `${doc.id}-l1`,
        accountCode: doc.counterpartyAccountCode,
        accountName: doc.supplierName
          ? `${findAccountName(doc.counterpartyAccountCode, accounts)} - ${doc.supplierName}`
          : findAccountName(doc.counterpartyAccountCode, accounts),
        description: baseDesc,
        debit: effectiveTotal.toFixed(),
        credit: '0.00',
      });
    }
    if (!net.isZero()) {
      lines.push({
        id: `${doc.id}-l2`,
        accountCode: doc.expenseAccountCode,
        accountName: findAccountName(doc.expenseAccountCode, accounts),
        description: baseDesc,
        debit: '0.00',
        credit: net.toFixed(),
      });
    }
    if (!vat.isZero()) {
      lines.push({
        id: `${doc.id}-l3`,
        accountCode: doc.vatAccountCode,
        accountName: findAccountName(doc.vatAccountCode, accounts),
        description: `${baseDesc} KDV`,
        debit: '0.00',
        credit: vat.toFixed(),
      });
    }
  }

  const check = checkJournalBalance(
    lines.map((l) => ({
      debit: safeMoney(l.debit, currency),
      credit: safeMoney(l.credit, currency),
    })),
    currency,
  );

  return {
    lines,
    balanced: check.balanced && lines.length >= 2,
    totalDebit: check.totalDebit.toFixed(),
    totalCredit: check.totalCredit.toFixed(),
  };
}
