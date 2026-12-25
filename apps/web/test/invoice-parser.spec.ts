import { describe, expect, it } from 'vitest';
import { buildJournalExportContent } from '../src/lib/export-csv';
import {
  buildJournalLinesFromDocument,
  computeLineTotalDecimal,
  formatDateTr,
  formatMoneyTr,
  normalizeDecimalInput,
  parseInvoiceFieldsFromText,
  recalculateInvoiceTotals,
  resolveAccountsForDocument,
} from '../src/lib/invoice-parser';
import { inferVatRateFromAmounts, parseOcrInvoiceText } from '../src/lib/ocr-invoice-parser';
import {
  DEFAULT_TDHP_ACCOUNTS,
  DEFAULT_WORKSPACE_PROFILE,
  type UploadedDocument,
} from '../src/lib/workspace-types';

describe('invoice-parser ve export-csv (Decimal doğruluk ve formül kaçışı)', () => {
  it('normalizes Turkish and international numeric strings without floating-point errors', () => {
    expect(normalizeDecimalInput('2.490,50')).toBe('2490.50');
    expect(normalizeDecimalInput('1,234.56')).toBe('1234.56');
    expect(normalizeDecimalInput('450,00 TL')).toBe('450.00');
    expect(formatMoneyTr('2490.50', 'TRY')).toBe('2.490,50 TL');
    expect(formatDateTr('2026-12-18')).toBe('18.12.2026');
  });

  it('computes line totals and invoice totals strictly with Decimal precision', () => {
    expect(computeLineTotalDecimal('3', '0.10', 'TRY')).toBe('0.30');
    const totals = recalculateInvoiceTotals(
      [
        {
          id: '1',
          description: 'Hizmet A',
          quantity: '1',
          unitPrice: '1000.00',
          vatRate: '20',
          lineTotal: '1000.00',
        },
        {
          id: '2',
          description: 'Hizmet B',
          quantity: '2',
          unitPrice: '250.00',
          vatRate: '10',
          lineTotal: '500.00',
        },
      ],
      'TRY',
    );
    expect(totals.subtotal).toBe('1500.00');
    expect(totals.vatTotal).toBe('250.00');
    expect(totals.grandTotal).toBe('1750.00');
  });

  it('extracts Turkish invoice fields from text payloads cleanly', () => {
    const parsed = parseInvoiceFieldsFromText(
      'Fatura No: GIB2026000012345 Tarih: 18.12.2026 VKN: 1234567890 Matrah: 1.000,00 Hesaplanan KDV: 200,00 Ödenecek Tutar: 1.200,00',
      'ornek.pdf',
    );
    expect(parsed.invoiceNo).toBe('GIB2026000012345');
    expect(parsed.invoiceDate).toBe('2026-12-18');
    expect(parsed.supplierTaxId).toBe('1234567890');
    expect(parsed.subtotal).toBe('1000.00');
    expect(parsed.vatTotal).toBe('200.00');
    expect(parsed.grandTotal).toBe('1200.00');
  });

  it('extracts seller, VKN, invoice no, date, line items and totals from noisy Turkish e-Arşiv OCR text', () => {
    const syntheticOcrText = [
      'Satıcı (Şube): ORNEK YAZILIM TICARET A.Ş.',
      'Adres: HASANPAŞA MAH. TEST CAD. NO: 12 KADIKÖY İSTANBUL          e-Arşiv Fatura',
      'Vergi No / Dairesi: 4470211660 / KADIKÖY',
      'Fatura Tipi: SATIS',
      'Fatura No: EAR2024000000001',
      'Alıcı (Şube): DENEME MÜŞTERİ LTD. ŞTİ.',
      'Fatura Tarihi: 08/05/2024',
      'Vergi No / Dairesi: 1111111111 / MALTEPE',
      'Sıra Ürün / Hizmet Miktar Birim Fiyat KDV Oranı KDV Tutarı Ürün / Hizmet Tutarı',
      '1 17 MIC 2700 GR STRECH FİLM 1 Adet 10.000,00TL 920 2.000,00 TL 10.000,00 TL',
      'Ürün / Hizmet Toplam Tutarı: 10.000,00 TL',
      'K.D.V. Matrahı (420): 10.000,00 TL',
      'Hesaplanan K.D.V. (420): 2.000,00 TL',
      'Vergiler Dahil Toplam Tutar: 12.000,00 TL',
      'ÖDENECEK TUTAR: 12.000,00 TL',
    ].join('\n');

    const purchase = parseOcrInvoiceText(syntheticOcrText, 'fatura-gorsel.jpg');
    expect(purchase.direction).toBe('purchase');
    expect(purchase.supplierName).toBe('ORNEK YAZILIM TICARET A.Ş.');
    expect(purchase.supplierTaxId).toBe('4470211660');
    expect(purchase.invoiceNo).toBe('EAR2024000000001');
    expect(purchase.invoiceDate).toBe('2024-05-08');
    expect(purchase.currency).toBe('TRY');
    expect(purchase.subtotal).toBe('10000.00');
    expect(purchase.vatTotal).toBe('2000.00');
    expect(purchase.grandTotal).toBe('12000.00');
    expect(purchase.lineItems).toHaveLength(1);
    expect(purchase.lineItems[0]?.description).toContain('17 MIC 2700 GR STRECH');
    expect(purchase.lineItems[0]?.quantity).toBe('1');
    expect(purchase.lineItems[0]?.unitPrice).toBe('10000.00');
    expect(purchase.lineItems[0]?.vatRate).toBe('20');
    expect(purchase.lineItems[0]?.lineTotal).toBe('10000.00');

    // Kendi VKN satıcıyla eşleşiyorsa satış faturası olarak yönlenir ve alıcı bilgileri seçilir
    const sale = parseOcrInvoiceText(syntheticOcrText, 'fatura-gorsel.jpg', '4470211660');
    expect(sale.direction).toBe('sale');
    expect(sale.supplierName).toBe('DENEME MÜŞTERİ LTD. ŞTİ.');
    expect(sale.supplierTaxId).toBe('1111111111');
  });

  it('extracts ALL-CAPS two-column GİB e-Arşiv invoices without Satıcı label or row numbers', () => {
    const gibOcrText = [
      'ANADOLU TEKNOLOJİ VE YAZILIM A.Ş.                               e-ARŞİV FATURA',
      'Atatürk Mah. İnönü Cad. No:45 Kat:3',
      'Ümraniye / İSTANBUL                                             ÖZELLEŞTİRME NO: TR1.2',
      'Tel: 0216 555 00 11 Web: www.anadolutek.example                 SENARYO: EARSIVFATURA',
      'VERGİ DAİRESİ: ÜMRANİYE                                         FATURA TİPİ: SATIS',
      'VKN: 3210987654',
      'FATURA NO: GIB2026000045678',
      'FATURA TARİHİ: 18-12-2026',
      'SAYIN',
      'MARMARA LOJİSTİK LTD. ŞTİ.',
      'VERGİ DAİRESİ: GEBZE',
      'VKN: 9876543210',
      'Mal Hizmet Birim Fiyat KDV Oranı KDV Tutarı Mal Hizmet Tutarı',
      'Bulut Sunucu Barındırma Hizmeti    2 Adet    1.500,00 TL 600,00 TL    3.000,00 TL',
      'Yıllık Bakım ve Destek Paketi    1 Adet    2.000,00 TL 400,00 TL    2.000,00 TL',
      'MAL HİZMET TOPLAM TUTARI    5.000,00 TL',
      'TOPLAM İSKONTO    0,00 TL',
      'HESAPLANAN KDV (9620)    1.000,00 TL',
      'VERGİLER DAHİL TOPLAM TUTAR    6.000,00 TL',
      'ÖDENECEK TUTAR    6.000,00 TL',
    ].join('\n');

    const parsed = parseOcrInvoiceText(gibOcrText, 'gib-earsiv.png');
    expect(parsed.supplierName).toBe('ANADOLU TEKNOLOJİ VE YAZILIM A.Ş.');
    expect(parsed.supplierTaxId).toBe('3210987654');
    expect(parsed.invoiceNo).toBe('GIB2026000045678');
    expect(parsed.invoiceDate).toBe('2026-12-18');
    expect(parsed.subtotal).toBe('5000.00');
    expect(parsed.vatTotal).toBe('1000.00');
    expect(parsed.grandTotal).toBe('6000.00');
    expect(parsed.lineItems).toHaveLength(2);
    expect(parsed.lineItems[0]?.description).toBe('Bulut Sunucu Barındırma Hizmeti');
    expect(parsed.lineItems[0]?.quantity).toBe('2');
    expect(parsed.lineItems[0]?.unitPrice).toBe('1500.00');
    expect(parsed.lineItems[0]?.vatRate).toBe('20');
    expect(parsed.lineItems[0]?.lineTotal).toBe('3000.00');
    expect(parsed.lineItems[1]?.description).toBe('Yıllık Bakım ve Destek Paketi');
    expect(parsed.lineItems[1]?.lineTotal).toBe('2000.00');

    const sale = parseOcrInvoiceText(gibOcrText, 'gib-earsiv.png', '3210987654');
    expect(sale.direction).toBe('sale');
    expect(sale.supplierName).toBe('MARMARA LOJİSTİK LTD. ŞTİ.');
    expect(sale.supplierTaxId).toBe('9876543210');
  });

  it('extracts Turkish retail receipt fields (V.D. VKN, FİŞ NO, *amounts, TOPKDV/TOPLAM, KDV-inclusive items)', () => {
    const receiptText = [
      'YILDIZ MARKET GIDA A.Ş.',
      'KADIKÖY ŞUBESİ İSTANBUL',
      'KADIKÖY V.D. 5554443322',
      'TARİH: 20.12.2026 SAAT: 14:35',
      'FİŞ NO: 0042',
      'KAHVE ÇEKİRDEK 1KG 1 *450,00',
      'KAĞIT BARDAK 100LU 20 *120,00',
      'TOPKDV *24,46',
      'TOPLAM *570,00',
      'KREDİ KARTI 570,00',
    ].join('\n');

    const parsed = parseOcrInvoiceText(receiptText, 'fis.jpg');
    expect(parsed.supplierName).toBe('YILDIZ MARKET GIDA A.Ş.');
    expect(parsed.supplierTaxId).toBe('5554443322');
    expect(parsed.invoiceNo).toBe('0042');
    expect(parsed.invoiceDate).toBe('2026-12-20');
    expect(parsed.grandTotal).toBe('570.00');
    expect(parsed.vatTotal).toBe('24.46');
    expect(parsed.subtotal).toBe('545.54');
    expect(parsed.lineItems).toHaveLength(2);
    expect(parsed.lineItems[0]?.description).toBe('KAHVE ÇEKİRDEK 1KG');
    expect(parsed.lineItems[0]?.vatRate).toBe('1');
    expect(parsed.lineItems[0]?.lineTotal).toBe('445.54');
    expect(parsed.lineItems[1]?.description).toBe('KAĞIT BARDAK 100LU');
    expect(parsed.lineItems[1]?.vatRate).toBe('20');
    expect(parsed.lineItems[1]?.lineTotal).toBe('100.00');
  });

  it('pairs stacked totals columns and sums multi-rate VAT lines deterministically', () => {
    const stackedText = [
      'KUZEY ENERJİ VE',
      'TİCARET LİMİTED ŞİRKETİ',
      'Tel: 0532 123 45 67',
      'V.K.N.: 666 777 8899',
      'FATURA NO: KZY2026000001234',
      'FATURA TARİHİ: 21.12.2026',
      'MAL HİZMET TOPLAM TUTARI',
      'TOPLAM İSKONTO',
      'HESAPLANAN KDV (%10)',
      'HESAPLANAN KDV (%20)',
      'ÖDENECEK TUTAR',
      '2.000,00 TL',
      '0,00 TL',
      '100,00 TL',
      '200,00 TL',
      '2.300,00 TL',
    ].join('\n');

    const parsed = parseOcrInvoiceText(stackedText, 'stacked.pdf');
    expect(parsed.supplierName).toBe('KUZEY ENERJİ VE TİCARET LİMİTED ŞİRKETİ');
    expect(parsed.supplierTaxId).toBe('6667778899');
    expect(parsed.invoiceNo).toBe('KZY2026000001234');
    expect(parsed.subtotal).toBe('2000.00');
    expect(parsed.vatTotal).toBe('300.00');
    expect(parsed.grandTotal).toBe('2300.00');
  });

  it('infers VAT rate deterministically with Decimal and maps TDHP VAT accounts', () => {
    expect(inferVatRateFromAmounts('1000.00', '100.00', 'TRY')).toBe('10');
    expect(inferVatRateFromAmounts('1000.00', '10.00', 'TRY')).toBe('1');
    expect(inferVatRateFromAmounts('1000.00', '200.00', 'TRY')).toBe('20');
    expect(inferVatRateFromAmounts('1000.00', '0.00', 'TRY')).toBe('0');

    const acc10 = resolveAccountsForDocument(
      { direction: 'purchase', supplierTaxId: '', vatRate: '10' },
      [],
      DEFAULT_WORKSPACE_PROFILE,
    );
    expect(acc10.vatAccountCode).toBe('191.10');

    const acc1 = resolveAccountsForDocument(
      { direction: 'purchase', supplierTaxId: '', vatRate: '1' },
      [],
      DEFAULT_WORKSPACE_PROFILE,
    );
    expect(acc1.vatAccountCode).toBe('191.01');
  });

  it('builds balanced TDHP journal entries and escapes formula injection in CSV export', () => {
    const doc: UploadedDocument = {
      id: 'doc-1',
      fileName: 'fatura.xml',
      mimeType: 'application/xml',
      format: 'xml',
      fileSizeBytes: 1024,
      uploadedAt: '2026-12-20T10:00:00Z',
      status: 'pending_review',
      direction: 'purchase',
      extractionSource: 'xml',
      supplierName: '=HYPERLINK("http://x.invalid","Test")',
      supplierTaxId: '1234567890',
      invoiceNo: 'FAT-001',
      invoiceDate: '2026-12-18',
      currency: 'TRY',
      lineItems: [],
      subtotal: '1000.00',
      vatTotal: '200.00',
      grandTotal: '1200.00',
      expenseAccountCode: '770.01',
      vatAccountCode: '191.20',
      counterpartyAccountCode: '320.01',
    };

    const built = buildJournalLinesFromDocument(doc, DEFAULT_TDHP_ACCOUNTS);
    expect(built.balanced).toBe(true);
    expect(built.totalDebit).toBe('1200.00');
    expect(built.totalCredit).toBe('1200.00');

    const csv = buildJournalExportContent(
      [
        {
          id: 'je-1',
          voucherNo: 'FİŞ-2026-0001',
          date: '2026-12-18',
          description: doc.supplierName,
          status: 'approved',
          currency: 'TRY',
          lines: built.lines,
          createdAt: '2026-12-20T10:00:00Z',
        },
      ],
      'csv_tr_excel',
    );
    expect(csv.content).toContain("'=HYPERLINK");
  });
});
