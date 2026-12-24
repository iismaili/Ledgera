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
} from '../src/lib/invoice-parser';
import { DEFAULT_TDHP_ACCOUNTS, type UploadedDocument } from '../src/lib/workspace-types';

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
