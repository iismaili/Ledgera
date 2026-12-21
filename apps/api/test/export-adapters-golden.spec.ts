import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { LEDGERA_STANDARD_COLUMNS, LEDGERA_STANDARD_TEMPLATE_VERSION } from '@ledgera/contracts';
import {
  ExportAdapterRegistry,
  OfficialTemplateRequiredError,
} from '../dist/exports/export-adapters.js';
import type { ExportCanonicalJournal } from '../dist/exports/exports.types.js';

/**
 * Minimal PKZIP okuyucu (üretilen OOXML .xlsx dosyasının gerçek ZIP + XML yapısını doğrular).
 */
function unzipEntries(zipBuffer: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 30 <= zipBuffer.length) {
    const sig = zipBuffer.readUInt32LE(offset);
    if (sig !== 0x04034b50) {
      break;
    }
    const compressionMethod = zipBuffer.readUInt16LE(offset + 8);
    const compressedSize = zipBuffer.readUInt32LE(offset + 18);
    const fileNameLen = zipBuffer.readUInt16LE(offset + 26);
    const extraLen = zipBuffer.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const name = zipBuffer.subarray(nameStart, nameStart + fileNameLen).toString('utf8');
    const dataStart = nameStart + fileNameLen + extraLen;
    const compressed = zipBuffer.subarray(dataStart, dataStart + compressedSize);
    const data = compressionMethod === 8 ? inflateRawSync(compressed) : compressed;
    entries.set(name, data);
    offset = dataStart + compressedSize;
  }
  return entries;
}

function buildSyntheticJournals(): ExportCanonicalJournal[] {
  return [
    {
      draftId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      documentId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
      draftVersion: 2,
      draftRevisionNumber: 1,
      draftSnapshotHash: '1'.repeat(64),
      journalGroupNo: 'FIS-202612-0001',
      issueDate: '2026-12-18',
      fiscalPeriodYm: '2026-12',
      documentNumber: '0000456',
      documentCategory: 'PURCHASE_INVOICE',
      currency: 'TRY',
      counterpartyTaxNumber: '0012345678',
      counterpartyName: 'ŞİRKET ÜNVANI ÇĞİÖŞÜ A.Ş.',
      approvedAt: '2026-12-20T10:00:00.000Z',
      approvedByUserId: '55555555-5555-4555-8555-555555555552',
      totalDebit: '1200.00',
      totalCredit: '1200.00',
      lines: [
        {
          lineNumber: 1,
          accountCode: '770.01',
          accountName: 'Genel Yönetim Giderleri',
          description: "=CMD|' /C calc'!A0",
          debit: '1000.00',
          credit: '0.00',
          currency: 'TRY',
          sourceDocumentId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
          appliedRuleVersionLabel: 'v1',
        },
        {
          lineNumber: 2,
          accountCode: '191.20',
          accountName: 'İndirilecek KDV %20',
          description: 'Sentetik KDV satırı çğıöşü',
          debit: '200.00',
          credit: '0.00',
          currency: 'TRY',
          sourceDocumentId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
          appliedRuleVersionLabel: 'v1',
        },
        {
          lineNumber: 3,
          accountCode: '320.01.001',
          accountName: 'Satıcılar — Sentetik',
          description: '0000456 nolu fatura cari kaydı',
          debit: '0.00',
          credit: '1200.00',
          currency: 'TRY',
          sourceDocumentId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
          appliedRuleVersionLabel: 'v1',
        },
      ],
    },
    {
      draftId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
      documentId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
      draftVersion: 2,
      draftRevisionNumber: 1,
      draftSnapshotHash: '2'.repeat(64),
      journalGroupNo: 'FIS-202612-0002',
      issueDate: '2026-12-19',
      fiscalPeriodYm: '2026-12',
      documentNumber: 'SAT2026000002',
      documentCategory: 'SALES_INVOICE',
      currency: 'TRY',
      counterpartyTaxNumber: '9988776655',
      counterpartyName: 'Sentetik Müşteri Ltd.',
      approvedAt: '2026-12-20T11:00:00.000Z',
      approvedByUserId: '55555555-5555-4555-8555-555555555552',
      totalDebit: '600.00',
      totalCredit: '600.00',
      lines: [
        {
          lineNumber: 1,
          accountCode: '120.01.001',
          accountName: 'Alıcılar',
          description: '+SUM(A1:A2)',
          debit: '600.00',
          credit: '0.00',
          currency: 'TRY',
          sourceDocumentId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
          appliedRuleVersionLabel: 'MANUAL',
        },
        {
          lineNumber: 2,
          accountCode: '600.01',
          accountName: 'Yurt İçi Satışlar',
          description: 'Satış matrahı',
          debit: '0.00',
          credit: '500.00',
          currency: 'TRY',
          sourceDocumentId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
          appliedRuleVersionLabel: 'MANUAL',
        },
        {
          lineNumber: 3,
          accountCode: '391.20',
          accountName: 'Hesaplanan KDV %20',
          description: 'Satış KDV',
          debit: '0.00',
          credit: '100.00',
          currency: 'TRY',
          sourceDocumentId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
          appliedRuleVersionLabel: 'MANUAL',
        },
      ],
    },
  ];
}

describe('FAZ-11 Export Adapters — Standard Excel/CSV v1, Golden-File, Injection & Vendor Lock', () => {
  const registry = new ExportAdapterRegistry();
  const goldenDir = resolve(process.cwd(), '../../fixtures/templates/ledgera-standard/v1');
  const injectionFixturePath = resolve(
    process.cwd(),
    '../../fixtures/synthetic/negative/csv_injection_vectors.json',
  );

  it('exposes exact 17-column standard header order and matches golden UTF-8 CSV byte-for-byte', () => {
    const adapter = registry.get('LEDGERA_STANDARD_CSV_UTF8_V1')!;
    expect(adapter.descriptor.templateVersion).toBe(LEDGERA_STANDARD_TEMPLATE_VERSION);
    expect(adapter.descriptor.columns.map((c) => c.header)).toEqual([...LEDGERA_STANDARD_COLUMNS]);

    const journals = buildSyntheticJournals();
    const validation = adapter.validate(
      journals,
      {
        encoding: 'UTF8_BOM',
        dateFormat: 'ISO_YYYY_MM_DD',
        companyCode: 'A-001',
        exportJobId: '00000000-0000-4000-8000-000000000001',
      },
      { maxRowsPerFile: 50_000, maxFileBytes: 25 * 1024 * 1024 },
    );
    expect(validation.valid).toBe(true);

    const rendered = adapter.render(journals, {
      encoding: 'UTF8_BOM',
      dateFormat: 'ISO_YYYY_MM_DD',
      companyCode: 'A-001',
      exportJobId: '00000000-0000-4000-8000-000000000001',
    });

    // UTF-8 BOM kontrolü
    expect(rendered.buffer[0]).toBe(0xef);
    expect(rendered.buffer[1]).toBe(0xbb);
    expect(rendered.buffer[2]).toBe(0xbf);

    const goldenUtf8 = readFileSync(resolve(goldenDir, 'golden_journal_utf8.csv'));
    expect(rendered.buffer.equals(goldenUtf8)).toBe(true);

    // Manifest borç/alacak ve KDV toplam kontrolü
    expect(rendered.manifest.journalCount).toBe(2);
    expect(rendered.manifest.rowCount).toBe(6);
    expect(rendered.manifest.totalDebit).toBe('1800.00');
    expect(rendered.manifest.totalCredit).toBe('1800.00');
    expect(rendered.manifest.totalVatDebit).toBe('200.00');
    expect(rendered.manifest.totalVatCredit).toBe('100.00');
    expect(rendered.manifest.balanced).toBe(true);
    expect(rendered.manifest.formulaCellsNeutralized).toBe(2);
  });

  it('matches golden TR Excel CSV (DD.MM.YYYY, comma decimals, semicolon) and supports Windows-1254', () => {
    const adapter = registry.get('LEDGERA_STANDARD_CSV_TR_EXCEL_V1')!;
    const journals = buildSyntheticJournals();
    const renderedUtf8 = adapter.render(journals, {
      encoding: 'UTF8_BOM',
      dateFormat: 'TR_DD_MM_YYYY',
      companyCode: 'A-001',
      exportJobId: '00000000-0000-4000-8000-000000000001',
    });

    const goldenTr = readFileSync(resolve(goldenDir, 'golden_journal_tr_excel.csv'));
    expect(renderedUtf8.buffer.equals(goldenTr)).toBe(true);

    // Windows-1254 kodlama doğrulaması: Türkçe karakterler doğru CP1254 baytlarıyla yazılır
    const renderedCp1254 = adapter.render(journals, {
      encoding: 'WINDOWS_1254',
      dateFormat: 'TR_DD_MM_YYYY',
      companyCode: 'A-001',
      exportJobId: '00000000-0000-4000-8000-000000000001',
    });
    expect(renderedCp1254.contentType).toBe('text/csv; charset=windows-1254');
    // UTF-8 BOM olmamalı
    expect(renderedCp1254.buffer[0]).not.toBe(0xef);
    // Ş (0xDE), Ğ (0xD0), İ (0xDD), ş (0xFE), ğ (0xF0), ı (0xFD) CP1254 baytları mevcut olmalı
    expect(renderedCp1254.buffer.includes(0xde)).toBe(true);
    expect(renderedCp1254.buffer.includes(0xd0)).toBe(true);
    expect(renderedCp1254.buffer.includes(0xdd)).toBe(true);
    expect(renderedCp1254.buffer.includes(0xfe)).toBe(true);
    expect(renderedCp1254.buffer.includes(0xf0)).toBe(true);
    expect(renderedCp1254.buffer.includes(0xfd)).toBe(true);
  });

  it('produces valid, deterministic OOXML .xlsx with text @ styles (preserving leading zeros) and numeric Decimal cells', () => {
    const adapter = registry.get('LEDGERA_STANDARD_XLSX_V1')!;
    const journals = buildSyntheticJournals();
    const reversedJournals = [...journals].reverse();

    const first = adapter.render(journals, {
      encoding: 'OOXML_UTF8',
      dateFormat: 'ISO_YYYY_MM_DD',
      companyCode: 'A-001',
      exportJobId: '00000000-0000-4000-8000-000000000001',
    });
    const second = adapter.render(reversedJournals, {
      encoding: 'OOXML_UTF8',
      dateFormat: 'ISO_YYYY_MM_DD',
      companyCode: 'A-001',
      exportJobId: '00000000-0000-4000-8000-000000000001',
    });

    // Determinizm: girdi sırası farklı olsa bile byte-for-byte aynı .xlsx ve aynı SHA-256
    expect(first.buffer.equals(second.buffer)).toBe(true);
    expect(first.manifest.fileSha256).toBe(second.manifest.fileSha256);
    expect(first.manifest.manifestSha256).toBe(second.manifest.manifestSha256);

    // ZIP + OOXML yapısal doğrulama
    expect(first.buffer.subarray(0, 4).toString('hex')).toBe('504b0304');
    const entries = unzipEntries(first.buffer);
    expect([...entries.keys()].sort()).toEqual([
      '[Content_Types].xml',
      '_rels/.rels',
      'xl/_rels/workbook.xml.rels',
      'xl/styles.xml',
      'xl/workbook.xml',
      'xl/worksheets/sheet1.xml',
    ]);

    const sheetXml = entries.get('xl/worksheets/sheet1.xml')!.toString('utf8');
    // Tüm 17 başlık sırasıyla mevcut
    for (const col of LEDGERA_STANDARD_COLUMNS) {
      expect(sheetXml).toContain(`<t xml:space="preserve">${col}</t>`);
    }
    // Baştaki sıfırlar metin (@ s="2") hücresinde korunur
    expect(sheetXml).toContain('t="inlineStr" s="2"><is><t xml:space="preserve">0000456</t>');
    expect(sheetXml).toContain('t="inlineStr" s="2"><is><t xml:space="preserve">0012345678</t>');
    // Türkçe UTF-8 korunur
    expect(sheetXml).toContain('ŞİRKET ÜNVANI ÇĞİÖŞÜ A.Ş.');
    // Sayısal borç/alacak hücreleri gerçek sayı (t="n" s="3") ve Decimal string
    expect(sheetXml).toContain('t="n" s="3"><v>1000.00</v></c>');
    expect(sheetXml).toContain('t="n" s="3"><v>0.00</v></c>');
    expect(sheetXml).toContain('t="n" s="3"><v>1200.00</v></c>');
    // Tehlikeli formül tek tırnak ile kaçışlanmış
    expect(sheetXml).toContain('&apos;=CMD|');
    expect(sheetXml).toContain('&apos;+SUM(A1:A2)');
  });

  it('neutralizes every formula injection vector from synthetic negative fixture in both CSV and XLSX', () => {
    const fixture = JSON.parse(readFileSync(injectionFixturePath, 'utf8')) as {
      vectors: Array<{ raw: string; expectedPrefixEscaped?: boolean }>;
    };
    const dangerousVectors = fixture.vectors.filter((v) => v.expectedPrefixEscaped);
    expect(dangerousVectors.length).toBeGreaterThanOrEqual(6);

    const journals: ExportCanonicalJournal[] = dangerousVectors.map((vec, i) => ({
      draftId: `cccccccc-cccc-4ccc-8ccc-ccccccccccc${i}`,
      documentId: `dddddddd-dddd-4ddd-8ddd-ddddddddddd${i}`,
      draftVersion: 1,
      draftRevisionNumber: 1,
      draftSnapshotHash: '3'.repeat(64),
      journalGroupNo: `FIS-202612-010${i}`,
      issueDate: '2026-12-20',
      fiscalPeriodYm: '2026-12',
      documentNumber: `00099${i}`,
      documentCategory: 'PURCHASE_INVOICE',
      currency: 'TRY',
      counterpartyTaxNumber: '0012345678',
      counterpartyName: 'Sentetik Enjeksiyon Testi',
      approvedAt: '2026-12-20T12:00:00.000Z',
      approvedByUserId: '55555555-5555-4555-8555-555555555552',
      totalDebit: '100.00',
      totalCredit: '100.00',
      lines: [
        {
          lineNumber: 1,
          accountCode: '770.01',
          accountName: 'Gider',
          description: vec.raw,
          debit: '100.00',
          credit: '0.00',
          currency: 'TRY',
          sourceDocumentId: `dddddddd-dddd-4ddd-8ddd-ddddddddddd${i}`,
          appliedRuleVersionLabel: 'v1',
        },
        {
          lineNumber: 2,
          accountCode: '320.01',
          accountName: 'Satıcılar',
          description: 'Karşı satır',
          debit: '0.00',
          credit: '100.00',
          currency: 'TRY',
          sourceDocumentId: `dddddddd-dddd-4ddd-8ddd-ddddddddddd${i}`,
          appliedRuleVersionLabel: 'v1',
        },
      ],
    }));

    const csvAdapter = registry.get('LEDGERA_STANDARD_CSV_UTF8_V1')!;
    const csvRendered = csvAdapter.render(journals, {
      encoding: 'UTF8_BOM',
      dateFormat: 'ISO_YYYY_MM_DD',
      companyCode: 'A-001',
      exportJobId: '00000000-0000-4000-8000-000000000099',
    });
    expect(csvRendered.manifest.formulaCellsNeutralized).toBe(dangerousVectors.length);
    const csvBody = csvRendered.buffer.subarray(3).toString('utf8');
    // Hiçbir veri satırında kaçışsız ";=..." / ";+..." / ";-..." / ";@..." başlamamalı
    const dataLines = csvBody.trim().split('\r\n').slice(1);
    expect(dataLines.length).toBe(dangerousVectors.length * 2);
    for (const line of dataLines) {
      expect(line).not.toMatch(/;[=+\-@]/);
    }

    const xlsxAdapter = registry.get('LEDGERA_STANDARD_XLSX_V1')!;
    const xlsxRendered = xlsxAdapter.render(journals, {
      encoding: 'OOXML_UTF8',
      dateFormat: 'ISO_YYYY_MM_DD',
      companyCode: 'A-001',
      exportJobId: '00000000-0000-4000-8000-000000000099',
    });
    expect(xlsxRendered.manifest.formulaCellsNeutralized).toBe(dangerousVectors.length);
  });

  it('rejects unbalanced journals, invalid account codes, invalid dates, and row limit overflow', () => {
    const adapter = registry.get('LEDGERA_STANDARD_XLSX_V1')!;
    const broken = buildSyntheticJournals()[0]!;
    const badJournal: ExportCanonicalJournal = {
      ...broken,
      issueDate: '2026-02-30',
      lines: [
        { ...broken.lines[0]!, accountCode: 'INVALID CODE', debit: '999.00' },
        { ...broken.lines[2]!, credit: '1200.00' },
      ],
    };

    const res = adapter.validate(
      [badJournal],
      {
        encoding: 'OOXML_UTF8',
        dateFormat: 'ISO_YYYY_MM_DD',
        companyCode: 'A-001',
        exportJobId: '00000000-0000-4000-8000-000000000002',
      },
      { maxRowsPerFile: 1, maxFileBytes: 1024 },
    );

    expect(res.valid).toBe(false);
    const codes = res.issues.map((i) => i.code);
    expect(codes).toContain('INVALID_EXPORT_DATE');
    expect(codes).toContain('INVALID_ACCOUNT_CODE');
    expect(codes).toContain('UNBALANCED_JOURNAL_EXPORT_BLOCKED');
    expect(codes).toContain('EXPORT_ROW_LIMIT_EXCEEDED');
  });

  it('keeps Zirve, Logo, and Luca template adapters fail-closed until official templates are provided (ADR-0001/ADR-0015)', () => {
    for (const code of ['ZIRVE_V1_PENDING', 'LOGO_V1_PENDING', 'LUCA_V1_PENDING'] as const) {
      const adapter = registry.get(code)!;
      expect(adapter.descriptor.status).toBe('LOCKED_PENDING_OFFICIAL_TEMPLATE');
      expect(adapter.descriptor.columns).toEqual([]);
      const val = adapter.validate(
        buildSyntheticJournals(),
        {
          encoding: 'OOXML_UTF8',
          dateFormat: 'TR_DD_MM_YYYY',
          companyCode: 'A-001',
          exportJobId: '00000000-0000-4000-8000-000000000003',
        },
        { maxRowsPerFile: 50_000, maxFileBytes: 25 * 1024 * 1024 },
      );
      expect(val.valid).toBe(false);
      expect(val.issues[0]?.code).toBe('OFFICIAL_TEMPLATE_REQUIRED');

      expect(() =>
        adapter.render(buildSyntheticJournals(), {
          encoding: 'OOXML_UTF8',
          dateFormat: 'TR_DD_MM_YYYY',
          companyCode: 'A-001',
          exportJobId: '00000000-0000-4000-8000-000000000003',
        }),
      ).toThrowError(OfficialTemplateRequiredError);
    }
  });
});
