import { randomUUID } from 'node:crypto';
import {
  LEDGERA_STANDARD_COLUMNS,
  LEDGERA_STANDARD_TEMPLATE_VERSION,
  type ExportProfileCode,
} from '@ledgera/contracts';
import { Money, checkJournalBalance } from '@ledgera/money';
import type {
  ExportAdapter,
  ExportCanonicalJournal,
  ExportJobItemRecord,
  ExportManifest,
  ExportManifestCurrencyTotal,
  ExportProfileColumnSpec,
  ExportProfileDescriptor,
  ExportRenderOptions,
  ExportRenderedArtifact,
  ExportValidationIssue,
  ExportValidationResult,
  RollbackGuide,
} from './exports.types.js';
import { buildDeterministicXlsxBuffer, type XlsxCell } from './ooxml-xlsx.writer.js';
import {
  buildSafeExportFileName,
  canonicalJsonSha256,
  encodeCsvBuffer,
  escapeCsvField,
  formatDecimalStringForCsv,
  formatIsoDateForExport,
  isValidDecimal2String,
  isValidExportAccountCode,
  isValidExportIsoDate,
  mapDocumentCategoryLabelTr,
  sanitizeSpreadsheetTextCell,
  sha256BufferHex,
} from './spreadsheet-security.js';

export const LEDGERA_STANDARD_COLUMN_SPECS: readonly ExportProfileColumnSpec[] = [
  {
    index: 1,
    header: 'FIS_GRUP_NO',
    sourceField: 'journalGroupNo',
    dataType: 'TEXT',
    required: true,
    maxLength: 64,
    preservesLeadingZeros: true,
    formulaEscaped: true,
  },
  {
    index: 2,
    header: 'SATIR_NO',
    sourceField: 'line.lineNumber',
    dataType: 'INTEGER',
    required: true,
    maxLength: 6,
    preservesLeadingZeros: false,
    formulaEscaped: false,
  },
  {
    index: 3,
    header: 'FIS_TARIHI',
    sourceField: 'draft.issueDate',
    dataType: 'TEXT',
    required: true,
    maxLength: 10,
    preservesLeadingZeros: true,
    formulaEscaped: false,
  },
  {
    index: 4,
    header: 'DONEM',
    sourceField: 'draft.fiscalPeriodYm',
    dataType: 'TEXT',
    required: true,
    maxLength: 7,
    preservesLeadingZeros: true,
    formulaEscaped: false,
  },
  {
    index: 5,
    header: 'BELGE_NO',
    sourceField: 'draft.documentNumber',
    dataType: 'TEXT',
    required: true,
    maxLength: 64,
    preservesLeadingZeros: true,
    formulaEscaped: true,
  },
  {
    index: 6,
    header: 'BELGE_TURU',
    sourceField: 'draft.documentCategory',
    dataType: 'TEXT',
    required: true,
    maxLength: 32,
    preservesLeadingZeros: false,
    formulaEscaped: false,
  },
  {
    index: 7,
    header: 'HESAP_KODU',
    sourceField: 'line.accountCode',
    dataType: 'TEXT',
    required: true,
    maxLength: 32,
    preservesLeadingZeros: true,
    formulaEscaped: true,
  },
  {
    index: 8,
    header: 'HESAP_ADI',
    sourceField: 'line.accountName',
    dataType: 'TEXT',
    required: true,
    maxLength: 200,
    preservesLeadingZeros: false,
    formulaEscaped: true,
  },
  {
    index: 9,
    header: 'ACIKLAMA',
    sourceField: 'line.description',
    dataType: 'TEXT',
    required: true,
    maxLength: 300,
    preservesLeadingZeros: false,
    formulaEscaped: true,
  },
  {
    index: 10,
    header: 'BORC',
    sourceField: 'line.debit',
    dataType: 'DECIMAL_2',
    required: true,
    maxLength: 22,
    preservesLeadingZeros: false,
    formulaEscaped: false,
  },
  {
    index: 11,
    header: 'ALACAK',
    sourceField: 'line.credit',
    dataType: 'DECIMAL_2',
    required: true,
    maxLength: 22,
    preservesLeadingZeros: false,
    formulaEscaped: false,
  },
  {
    index: 12,
    header: 'PARA_BIRIMI',
    sourceField: 'line.currency',
    dataType: 'TEXT',
    required: true,
    maxLength: 3,
    preservesLeadingZeros: false,
    formulaEscaped: false,
  },
  {
    index: 13,
    header: 'KARSI_TARAF_VKN_TCKN',
    sourceField: 'counterparty.taxNumber',
    dataType: 'TEXT',
    required: false,
    maxLength: 11,
    preservesLeadingZeros: true,
    formulaEscaped: true,
  },
  {
    index: 14,
    header: 'KARSI_TARAF_UNVAN',
    sourceField: 'counterparty.legalName',
    dataType: 'TEXT',
    required: false,
    maxLength: 200,
    preservesLeadingZeros: false,
    formulaEscaped: true,
  },
  {
    index: 15,
    header: 'KAYNAK_BELGE_ID',
    sourceField: 'line.sourceDocumentId',
    dataType: 'TEXT',
    required: true,
    maxLength: 64,
    preservesLeadingZeros: false,
    formulaEscaped: false,
  },
  {
    index: 16,
    header: 'UYGULANAN_KURAL_SURUMU',
    sourceField: 'line.appliedRuleVersionLabel',
    dataType: 'TEXT',
    required: true,
    maxLength: 64,
    preservesLeadingZeros: false,
    formulaEscaped: true,
  },
  {
    index: 17,
    header: 'ONAY_DURUMU',
    sourceField: 'constant:ONAYLI',
    dataType: 'TEXT',
    required: true,
    maxLength: 16,
    preservesLeadingZeros: false,
    formulaEscaped: false,
  },
];

const STANDARD_COL_WIDTHS = [
  20, 10, 14, 10, 22, 18, 16, 28, 42, 16, 16, 12, 18, 30, 38, 22, 12,
] as const;

function sortJournalsDeterministically(
  journals: readonly ExportCanonicalJournal[],
): ExportCanonicalJournal[] {
  return [...journals].sort((a, b) => {
    if (a.issueDate !== b.issueDate) return a.issueDate.localeCompare(b.issueDate);
    if (a.documentNumber !== b.documentNumber) {
      return a.documentNumber.localeCompare(b.documentNumber);
    }
    return a.draftId.localeCompare(b.draftId);
  });
}

function validateStandardJournals(
  descriptor: ExportProfileDescriptor,
  journals: readonly ExportCanonicalJournal[],
  options: ExportRenderOptions,
  limits: { maxRowsPerFile: number; maxFileBytes: number },
): ExportValidationResult {
  const issues: ExportValidationIssue[] = [];

  if (!descriptor.supportedEncodings.includes(options.encoding)) {
    issues.push({
      draftId: null,
      field: 'encoding',
      code: 'UNSUPPORTED_ENCODING',
      messageTr: `${descriptor.profileCode} profili '${options.encoding}' kodlamasını desteklemez.`,
    });
  }
  if (!descriptor.supportedDateFormats.includes(options.dateFormat)) {
    issues.push({
      draftId: null,
      field: 'dateFormat',
      code: 'UNSUPPORTED_DATE_FORMAT',
      messageTr: `${descriptor.profileCode} profili '${options.dateFormat}' tarih biçimini desteklemez.`,
    });
  }

  if (journals.length === 0) {
    issues.push({
      draftId: null,
      field: 'journals',
      code: 'EMPTY_EXPORT_SELECTION',
      messageTr: 'Dışa aktarılacak en az bir onaylı yevmiye fişi bulunmalıdır.',
    });
    return { valid: false, issues };
  }

  let totalRows = 0;
  for (const journal of journals) {
    if (!isValidExportIsoDate(journal.issueDate)) {
      issues.push({
        draftId: journal.draftId,
        field: 'issueDate',
        code: 'INVALID_EXPORT_DATE',
        messageTr: `Geçersiz fiş tarihi: ${journal.issueDate}`,
      });
    }
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(journal.fiscalPeriodYm)) {
      issues.push({
        draftId: journal.draftId,
        field: 'fiscalPeriodYm',
        code: 'INVALID_FISCAL_PERIOD',
        messageTr: `Geçersiz mali dönem: ${journal.fiscalPeriodYm}`,
      });
    }
    if (journal.lines.length < 2) {
      issues.push({
        draftId: journal.draftId,
        field: 'lines',
        code: 'INSUFFICIENT_JOURNAL_LINES',
        messageTr: 'Yevmiye fişinde en az 2 satır bulunmalıdır.',
      });
      continue;
    }

    totalRows += journal.lines.length;
    const balanceInput: Array<{ debit: Money; credit: Money }> = [];

    for (const line of journal.lines) {
      if (!isValidExportAccountCode(line.accountCode)) {
        issues.push({
          draftId: journal.draftId,
          field: `lines[${line.lineNumber}].accountCode`,
          code: 'INVALID_ACCOUNT_CODE',
          messageTr: `Geçersiz hesap kodu: '${line.accountCode}'`,
        });
      }
      if (!isValidDecimal2String(line.debit) || !isValidDecimal2String(line.credit)) {
        issues.push({
          draftId: journal.draftId,
          field: `lines[${line.lineNumber}].amount`,
          code: 'INVALID_DECIMAL_AMOUNT',
          messageTr: `Satır ${line.lineNumber} tutarları 2 ondalıklı Decimal olmalıdır.`,
        });
        continue;
      }

      const debit = Money.fromString(line.debit, line.currency);
      const credit = Money.fromString(line.credit, line.currency);
      if (debit.isNegative() || credit.isNegative()) {
        issues.push({
          draftId: journal.draftId,
          field: `lines[${line.lineNumber}].amount`,
          code: 'NEGATIVE_AMOUNT_FORBIDDEN',
          messageTr: `Satır ${line.lineNumber} negatif borç/alacak içeremez.`,
        });
      }
      if (!debit.isZero() && !credit.isZero()) {
        issues.push({
          draftId: journal.draftId,
          field: `lines[${line.lineNumber}].amount`,
          code: 'DUAL_SIDE_LINE_FORBIDDEN',
          messageTr: `Satır ${line.lineNumber} aynı anda hem borç hem alacak taşıyamaz.`,
        });
      }
      balanceInput.push({ debit, credit });
    }

    if (balanceInput.length === journal.lines.length) {
      const balance = checkJournalBalance(balanceInput, journal.currency);
      if (!balance.balanced || balance.totalDebit.isZero()) {
        issues.push({
          draftId: journal.draftId,
          field: 'balance',
          code: 'UNBALANCED_JOURNAL_EXPORT_BLOCKED',
          messageTr: `Fiş borç (${balance.totalDebit.toFixed()}) ve alacak (${balance.totalCredit.toFixed()}) dengeli değil.`,
        });
      }
    }
  }

  if (totalRows > limits.maxRowsPerFile) {
    issues.push({
      draftId: null,
      field: 'rowCount',
      code: 'EXPORT_ROW_LIMIT_EXCEEDED',
      messageTr: `Toplam satır sayısı (${totalRows}) dosya limitini (${limits.maxRowsPerFile}) aşıyor.`,
    });
  }

  return { valid: issues.length === 0, issues };
}

interface PreparedRow {
  readonly journalGroupNo: string;
  readonly lineNumber: number;
  readonly formattedDate: string;
  readonly fiscalPeriodYm: string;
  readonly documentNumber: string;
  readonly documentCategoryLabel: string;
  readonly accountCode: string;
  readonly accountName: string;
  readonly description: string;
  readonly debit: string;
  readonly credit: string;
  readonly currency: string;
  readonly counterpartyTaxNumber: string;
  readonly counterpartyName: string;
  readonly sourceDocumentId: string;
  readonly appliedRuleVersionLabel: string;
  readonly approvalStatus: 'ONAYLI';
}

function prepareStandardRowsAndTotals(
  journals: readonly ExportCanonicalJournal[],
  options: ExportRenderOptions,
): {
  orderedJournals: readonly ExportCanonicalJournal[];
  rows: readonly PreparedRow[];
  formulaCellsNeutralized: number;
  ruleVersionsUsed: readonly string[];
  totalDebit: string;
  totalCredit: string;
  totalVatDebit: string;
  totalVatCredit: string;
  currencyTotals: readonly ExportManifestCurrencyTotal[];
} {
  const orderedJournals = sortJournalsDeterministically(journals);
  const rows: PreparedRow[] = [];
  let formulaCellsNeutralized = 0;
  const ruleVersions = new Set<string>();

  let grandDebitMinor = 0n;
  let grandCreditMinor = 0n;
  let grandVatDebitMinor = 0n;
  let grandVatCreditMinor = 0n;

  const byCurrency = new Map<
    string,
    { debit: bigint; credit: bigint; vatDebit: bigint; vatCredit: bigint }
  >();

  const sanitize = (raw: string): string => {
    const res = sanitizeSpreadsheetTextCell(raw);
    if (res.neutralized) {
      formulaCellsNeutralized += 1;
    }
    return res.value;
  };

  for (const journal of orderedJournals) {
    const formattedDate = formatIsoDateForExport(journal.issueDate, options.dateFormat);
    const categoryLabel = mapDocumentCategoryLabelTr(journal.documentCategory);
    const orderedLines = [...journal.lines].sort((a, b) => a.lineNumber - b.lineNumber);

    for (const line of orderedLines) {
      ruleVersions.add(line.appliedRuleVersionLabel);

      const debitMoney = Money.fromString(line.debit, line.currency);
      const creditMoney = Money.fromString(line.credit, line.currency);
      const debitMinor = debitMoney.toMinorUnits();
      const creditMinor = creditMoney.toMinorUnits();

      grandDebitMinor += debitMinor;
      grandCreditMinor += creditMinor;

      const isVatAccount = line.accountCode.startsWith('191') || line.accountCode.startsWith('391');
      if (isVatAccount) {
        grandVatDebitMinor += debitMinor;
        grandVatCreditMinor += creditMinor;
      }

      const currBucket = byCurrency.get(line.currency) ?? {
        debit: 0n,
        credit: 0n,
        vatDebit: 0n,
        vatCredit: 0n,
      };
      currBucket.debit += debitMinor;
      currBucket.credit += creditMinor;
      if (isVatAccount) {
        currBucket.vatDebit += debitMinor;
        currBucket.vatCredit += creditMinor;
      }
      byCurrency.set(line.currency, currBucket);

      rows.push({
        journalGroupNo: sanitize(journal.journalGroupNo),
        lineNumber: line.lineNumber,
        formattedDate,
        fiscalPeriodYm: journal.fiscalPeriodYm,
        documentNumber: sanitize(journal.documentNumber),
        documentCategoryLabel: categoryLabel,
        accountCode: sanitize(line.accountCode),
        accountName: sanitize(line.accountName),
        description: sanitize(line.description),
        debit: debitMoney.toFixed(),
        credit: creditMoney.toFixed(),
        currency: line.currency,
        counterpartyTaxNumber: sanitize(journal.counterpartyTaxNumber),
        counterpartyName: sanitize(journal.counterpartyName),
        sourceDocumentId: line.sourceDocumentId,
        appliedRuleVersionLabel: sanitize(line.appliedRuleVersionLabel),
        approvalStatus: 'ONAYLI',
      });
    }
  }

  const currencyTotals: ExportManifestCurrencyTotal[] = [...byCurrency.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, bucket]) => ({
      currency,
      totalDebit: Money.fromMinorUnits(bucket.debit, currency).toFixed(),
      totalCredit: Money.fromMinorUnits(bucket.credit, currency).toFixed(),
      totalVatDebit: Money.fromMinorUnits(bucket.vatDebit, currency).toFixed(),
      totalVatCredit: Money.fromMinorUnits(bucket.vatCredit, currency).toFixed(),
      balanced: bucket.debit === bucket.credit,
    }));

  return {
    orderedJournals,
    rows,
    formulaCellsNeutralized,
    ruleVersionsUsed: [...ruleVersions].sort(),
    totalDebit: Money.fromMinorUnits(grandDebitMinor, 'TRY').toFixed(),
    totalCredit: Money.fromMinorUnits(grandCreditMinor, 'TRY').toFixed(),
    totalVatDebit: Money.fromMinorUnits(grandVatDebitMinor, 'TRY').toFixed(),
    totalVatCredit: Money.fromMinorUnits(grandVatCreditMinor, 'TRY').toFixed(),
    currencyTotals,
  };
}

function buildManifestAndItems(params: {
  descriptor: ExportProfileDescriptor;
  options: ExportRenderOptions;
  buffer: Buffer;
  fileName: string;
  contentType: string;
  orderedJournals: readonly ExportCanonicalJournal[];
  rowCount: number;
  formulaCellsNeutralized: number;
  ruleVersionsUsed: readonly string[];
  totalDebit: string;
  totalCredit: string;
  totalVatDebit: string;
  totalVatCredit: string;
  currencyTotals: readonly ExportManifestCurrencyTotal[];
}): { manifest: ExportManifest; items: readonly ExportJobItemRecord[] } {
  const fileSha256 = sha256BufferHex(params.buffer);
  const manifestCore = {
    manifestVersion: '1.0' as const,
    profileCode: params.descriptor.profileCode,
    templateVersion: params.descriptor.templateVersion,
    fileFormat: params.descriptor.fileFormat,
    encoding: params.options.encoding,
    dateFormat: params.options.dateFormat,
    decimalSeparator: params.descriptor.decimalSeparator,
    ruleVersionsUsed: params.ruleVersionsUsed,
    recordIds: params.orderedJournals.map((j) => j.draftId),
    documentIds: params.orderedJournals.map((j) => j.documentId),
    draftSnapshotHashes: params.orderedJournals.map((j) => j.draftSnapshotHash),
    journalCount: params.orderedJournals.length,
    rowCount: params.rowCount,
    formulaCellsNeutralized: params.formulaCellsNeutralized,
    totalDebit: params.totalDebit,
    totalCredit: params.totalCredit,
    totalVatDebit: params.totalVatDebit,
    totalVatCredit: params.totalVatCredit,
    balanced:
      params.totalDebit === params.totalCredit && params.currencyTotals.every((c) => c.balanced),
    currencyTotals: params.currencyTotals,
    fileName: params.fileName,
    contentType: params.contentType,
    fileSizeBytes: params.buffer.length,
    fileSha256,
  };
  const manifestSha256 = canonicalJsonSha256(manifestCore);
  const manifest: ExportManifest = { ...manifestCore, manifestSha256 };

  const items: ExportJobItemRecord[] = params.orderedJournals.map((j) => ({
    id: randomUUID(),
    tenantId: '',
    companyId: '',
    exportJobId: params.options.exportJobId,
    draftId: j.draftId,
    documentId: j.documentId,
    draftVersion: j.draftVersion,
    draftRevisionNumber: j.draftRevisionNumber,
    draftSnapshotHash: j.draftSnapshotHash,
    journalGroupNo: j.journalGroupNo,
    lineCount: j.lines.length,
    totalDebit: j.totalDebit,
    totalCredit: j.totalCredit,
    currency: j.currency,
  }));

  return { manifest, items };
}

class LedgeraStandardXlsxV1Adapter implements ExportAdapter {
  readonly descriptor: ExportProfileDescriptor = {
    profileCode: 'LEDGERA_STANDARD_XLSX_V1',
    displayName: 'Ledgera Standart Yevmiye Excel (.xlsx) v1',
    targetProgram: 'UNIVERSAL_EXCEL',
    templateVersion: LEDGERA_STANDARD_TEMPLATE_VERSION,
    status: 'ACTIVE',
    lockReasonTr: null,
    fileFormat: 'XLSX',
    defaultEncoding: 'OOXML_UTF8',
    supportedEncodings: ['OOXML_UTF8'],
    defaultDateFormat: 'ISO_YYYY_MM_DD',
    supportedDateFormats: ['ISO_YYYY_MM_DD', 'TR_DD_MM_YYYY'],
    decimalSeparator: 'DOT',
    csvDelimiter: null,
    columns: LEDGERA_STANDARD_COLUMN_SPECS,
    compatibilityNoteTr:
      'Vendor-bağımsız standart OOXML .xlsx: Excel, LibreOffice, Google Sheets ve Zirve/Logo/Luca/Mikro genel Excel içe aktarma sihirbazlarıyla uyumludur.',
  };

  validate(
    journals: readonly ExportCanonicalJournal[],
    options: ExportRenderOptions,
    limits: { maxRowsPerFile: number; maxFileBytes: number },
  ): ExportValidationResult {
    return validateStandardJournals(this.descriptor, journals, options, limits);
  }

  render(
    journals: readonly ExportCanonicalJournal[],
    options: ExportRenderOptions,
  ): ExportRenderedArtifact {
    const prepared = prepareStandardRowsAndTotals(journals, options);
    const xlsxRows: XlsxCell[][] = prepared.rows.map((r) => [
      { kind: 'text', value: r.journalGroupNo },
      { kind: 'integer', value: r.lineNumber },
      { kind: 'text', value: r.formattedDate },
      { kind: 'text', value: r.fiscalPeriodYm },
      { kind: 'text', value: r.documentNumber },
      { kind: 'text', value: r.documentCategoryLabel },
      { kind: 'text', value: r.accountCode },
      { kind: 'text', value: r.accountName },
      { kind: 'text', value: r.description },
      { kind: 'decimal', value: r.debit },
      { kind: 'decimal', value: r.credit },
      { kind: 'text', value: r.currency },
      { kind: 'text', value: r.counterpartyTaxNumber },
      { kind: 'text', value: r.counterpartyName },
      { kind: 'text', value: r.sourceDocumentId },
      { kind: 'text', value: r.appliedRuleVersionLabel },
      { kind: 'text', value: r.approvalStatus },
    ]);

    const buffer = buildDeterministicXlsxBuffer({
      sheetName: 'Yevmiye',
      headers: LEDGERA_STANDARD_COLUMNS,
      rows: xlsxRows,
      colWidths: STANDARD_COL_WIDTHS,
    });

    const fileName = buildSafeExportFileName({
      profileCode: this.descriptor.profileCode,
      companyCode: options.companyCode,
      exportJobId: options.exportJobId,
      extension: 'xlsx',
    });
    const contentType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

    const { manifest, items } = buildManifestAndItems({
      descriptor: this.descriptor,
      options,
      buffer,
      fileName,
      contentType,
      orderedJournals: prepared.orderedJournals,
      rowCount: prepared.rows.length,
      formulaCellsNeutralized: prepared.formulaCellsNeutralized,
      ruleVersionsUsed: prepared.ruleVersionsUsed,
      totalDebit: prepared.totalDebit,
      totalCredit: prepared.totalCredit,
      totalVatDebit: prepared.totalVatDebit,
      totalVatCredit: prepared.totalVatCredit,
      currencyTotals: prepared.currencyTotals,
    });

    return { buffer, fileName, contentType, manifest, items };
  }
}

class LedgeraStandardCsvAdapter implements ExportAdapter {
  constructor(readonly descriptor: ExportProfileDescriptor) {}

  validate(
    journals: readonly ExportCanonicalJournal[],
    options: ExportRenderOptions,
    limits: { maxRowsPerFile: number; maxFileBytes: number },
  ): ExportValidationResult {
    return validateStandardJournals(this.descriptor, journals, options, limits);
  }

  render(
    journals: readonly ExportCanonicalJournal[],
    options: ExportRenderOptions,
  ): ExportRenderedArtifact {
    const delimiter = this.descriptor.csvDelimiter ?? ';';
    const prepared = prepareStandardRowsAndTotals(journals, options);

    const lines: string[] = [LEDGERA_STANDARD_COLUMNS.join(delimiter)];
    for (const r of prepared.rows) {
      const cells = [
        escapeCsvField(r.journalGroupNo, delimiter),
        String(r.lineNumber),
        escapeCsvField(r.formattedDate, delimiter),
        escapeCsvField(r.fiscalPeriodYm, delimiter),
        escapeCsvField(r.documentNumber, delimiter),
        escapeCsvField(r.documentCategoryLabel, delimiter),
        escapeCsvField(r.accountCode, delimiter),
        escapeCsvField(r.accountName, delimiter),
        escapeCsvField(r.description, delimiter),
        formatDecimalStringForCsv(r.debit, this.descriptor.decimalSeparator),
        formatDecimalStringForCsv(r.credit, this.descriptor.decimalSeparator),
        escapeCsvField(r.currency, delimiter),
        escapeCsvField(r.counterpartyTaxNumber, delimiter),
        escapeCsvField(r.counterpartyName, delimiter),
        escapeCsvField(r.sourceDocumentId, delimiter),
        escapeCsvField(r.appliedRuleVersionLabel, delimiter),
        escapeCsvField(r.approvalStatus, delimiter),
      ];
      lines.push(cells.join(delimiter));
    }

    const csvText = `${lines.join('\r\n')}\r\n`;
    const buffer = encodeCsvBuffer(csvText, options.encoding);

    const fileName = buildSafeExportFileName({
      profileCode: this.descriptor.profileCode,
      companyCode: options.companyCode,
      exportJobId: options.exportJobId,
      extension: 'csv',
    });
    const contentType =
      options.encoding === 'WINDOWS_1254'
        ? 'text/csv; charset=windows-1254'
        : 'text/csv; charset=utf-8';

    const { manifest, items } = buildManifestAndItems({
      descriptor: this.descriptor,
      options,
      buffer,
      fileName,
      contentType,
      orderedJournals: prepared.orderedJournals,
      rowCount: prepared.rows.length,
      formulaCellsNeutralized: prepared.formulaCellsNeutralized,
      ruleVersionsUsed: prepared.ruleVersionsUsed,
      totalDebit: prepared.totalDebit,
      totalCredit: prepared.totalCredit,
      totalVatDebit: prepared.totalVatDebit,
      totalVatCredit: prepared.totalVatCredit,
      currencyTotals: prepared.currencyTotals,
    });

    return { buffer, fileName, contentType, manifest, items };
  }
}

export class OfficialTemplateRequiredError extends Error {
  readonly code = 'OFFICIAL_TEMPLATE_REQUIRED';
  constructor(
    readonly profileCode: ExportProfileCode,
    readonly targetProgram: string,
    messageTr: string,
  ) {
    super(messageTr);
    this.name = 'OfficialTemplateRequiredError';
  }
}

/**
 * Zirve / Logo / Luca gibi hedef programlar için ortak ExportAdapter arayüzü arkasında
 * fail-closed kilitli adaptör (ADR-0001 & ADR-0015). Resmî şablon sağlanmadan tahmini sütun üretmez.
 */
class LockedVendorTemplateAdapter implements ExportAdapter {
  constructor(readonly descriptor: ExportProfileDescriptor) {}

  validate(): ExportValidationResult {
    return {
      valid: false,
      issues: [
        {
          draftId: null,
          field: 'profileCode',
          code: 'OFFICIAL_TEMPLATE_REQUIRED',
          messageTr:
            this.descriptor.lockReasonTr ??
            `${this.descriptor.targetProgram} resmî şablonu sağlanmadan dışa aktarma yapılamaz.`,
        },
      ],
    };
  }

  render(): ExportRenderedArtifact {
    throw new OfficialTemplateRequiredError(
      this.descriptor.profileCode,
      this.descriptor.targetProgram,
      this.descriptor.lockReasonTr ??
        `${this.descriptor.targetProgram} resmî şablonu sağlanmadan tahmini sütun üretilemez (ADR-0001 / ADR-0015). Genel kullanım için LEDGERA_STANDARD_XLSX_V1 seçin.`,
    );
  }
}

export class ExportAdapterRegistry {
  private readonly adapters = new Map<ExportProfileCode, ExportAdapter>();

  constructor() {
    this.register(new LedgeraStandardXlsxV1Adapter());
    this.register(
      new LedgeraStandardCsvAdapter({
        profileCode: 'LEDGERA_STANDARD_CSV_UTF8_V1',
        displayName: 'Ledgera Standart Yevmiye CSV (UTF-8 BOM / ISO) v1',
        targetProgram: 'UNIVERSAL_CSV_UTF8',
        templateVersion: LEDGERA_STANDARD_TEMPLATE_VERSION,
        status: 'ACTIVE',
        lockReasonTr: null,
        fileFormat: 'CSV',
        defaultEncoding: 'UTF8_BOM',
        supportedEncodings: ['UTF8_BOM'],
        defaultDateFormat: 'ISO_YYYY_MM_DD',
        supportedDateFormats: ['ISO_YYYY_MM_DD', 'TR_DD_MM_YYYY'],
        decimalSeparator: 'DOT',
        csvDelimiter: ';',
        columns: LEDGERA_STANDARD_COLUMN_SPECS,
        compatibilityNoteTr:
          'UTF-8 BOM, ISO tarih (YYYY-MM-DD) ve nokta ondalık: Google Sheets, LibreOffice, ETL ve evrensel muhasebe aktarımları için.',
      }),
    );
    this.register(
      new LedgeraStandardCsvAdapter({
        profileCode: 'LEDGERA_STANDARD_CSV_TR_EXCEL_V1',
        displayName: 'Ledgera Standart Yevmiye CSV (Türkiye Excel / Yerel) v1',
        targetProgram: 'UNIVERSAL_CSV_TR',
        templateVersion: LEDGERA_STANDARD_TEMPLATE_VERSION,
        status: 'ACTIVE',
        lockReasonTr: null,
        fileFormat: 'CSV',
        defaultEncoding: 'UTF8_BOM',
        supportedEncodings: ['UTF8_BOM', 'WINDOWS_1254'],
        defaultDateFormat: 'TR_DD_MM_YYYY',
        supportedDateFormats: ['TR_DD_MM_YYYY', 'ISO_YYYY_MM_DD'],
        decimalSeparator: 'COMMA',
        csvDelimiter: ';',
        columns: LEDGERA_STANDARD_COLUMN_SPECS,
        compatibilityNoteTr:
          'Türkiye yerel Microsoft Excel için noktalı virgül (;), DD.MM.YYYY tarih, virgül (,) ondalık ve isteğe bağlı Windows-1254 kodlama desteği.',
      }),
    );

    const lockedTargets: Array<{ code: ExportProfileCode; name: string; target: string }> = [
      { code: 'ZIRVE_V1_PENDING', name: 'Zirve Yevmiye (Resmî Şablon Bekliyor)', target: 'ZIRVE' },
      { code: 'LOGO_V1_PENDING', name: 'Logo Yevmiye (Resmî Şablon Bekliyor)', target: 'LOGO' },
      { code: 'LUCA_V1_PENDING', name: 'Luca Yevmiye (Resmî Şablon Bekliyor)', target: 'LUCA' },
    ];
    for (const item of lockedTargets) {
      this.register(
        new LockedVendorTemplateAdapter({
          profileCode: item.code,
          displayName: item.name,
          targetProgram: item.target,
          templateVersion: `${item.target.toLowerCase()}-pending-official-template`,
          status: 'LOCKED_PENDING_OFFICIAL_TEMPLATE',
          lockReasonTr: `${item.target} için resmî içe aktarma şablonu temin edilmediği için tahminle sütun üretimi kilitlidir (ADR-0001 / ADR-0015). Vendor-bağımsız aktarım için LEDGERA_STANDARD_XLSX_V1 veya CSV profillerini kullanın.`,
          fileFormat: 'XLSX',
          defaultEncoding: 'OOXML_UTF8',
          supportedEncodings: ['OOXML_UTF8'],
          defaultDateFormat: 'TR_DD_MM_YYYY',
          supportedDateFormats: ['TR_DD_MM_YYYY'],
          decimalSeparator: 'COMMA',
          csvDelimiter: null,
          columns: [],
          compatibilityNoteTr:
            'Resmî şablon dosyası fixtures/templates altına eklenip test firmasında doğrulandığında etkinleştirilir.',
        }),
      );
    }
  }

  register(adapter: ExportAdapter): void {
    this.adapters.set(adapter.descriptor.profileCode, adapter);
  }

  listDescriptors(): ExportProfileDescriptor[] {
    return [...this.adapters.values()].map((a) => a.descriptor);
  }

  get(profileCode: string): ExportAdapter | null {
    return this.adapters.get(profileCode as ExportProfileCode) ?? null;
  }
}

export const EXPORT_ROLLBACK_GUIDES: readonly RollbackGuide[] = [
  {
    guideId: 'universal-excel-csv-v1',
    targetScope: 'Genel Excel / CSV İçe Aktarma (Tüm Muhasebe Programları)',
    version: '1.0.0',
    warningTr:
      'Dönem kapatıldıysa veya e-Defter beratı üretildiyse fişleri asla silmeyin; SMMM onayıyla ters kayıt (storno) düzenleyin.',
    steps: [
      {
        step: 1,
        title: 'Tekrar yüklemeyi durdurun',
        detail:
          'Kısmi veya hatalı aktarım tespit edildiğinde aynı dosyayı ikinci kez yüklemeyin; mükerrer fiş riskini önleyin.',
      },
      {
        step: 2,
        title: 'Aktarılan fişleri manifest ile eşleştirin',
        detail:
          'Ledgera export manifestindeki FIS_GRUP_NO, BELGE_NO ve tarih aralığını kullanarak hedef programda aktarılan fişleri listeleyin.',
      },
      {
        step: 3,
        title: 'Toplu silme, yedekten dönüş veya storno seçin',
        detail:
          'Açık dönemde ilgili fişleri toplu iptal/silme ekranından kaldırın veya aktarım öncesi yedeğe dönün; kapalı dönemde ters kayıt (storno) fişi kesin.',
      },
      {
        step: 4,
        title: 'Ledgera üzerinde taslağı düzeltin',
        detail:
          'Kayıt henüz aktarıldı onaylanmadıysa Onayı Geri Al ile; onaylandıysa Yeni Revizyon Aç ile önceki denetim izini koruyarak düzeltilmiş sürümü üretin.',
      },
      {
        step: 5,
        title: 'Mizan ve KDV toplam mutabakatı yapın',
        detail:
          'Yeni export manifestindeki toplam borç, toplam alacak, 191/391 KDV toplamları ile hedef program mizanının birebir eşitliğini doğrulayın.',
      },
    ],
  },
];
