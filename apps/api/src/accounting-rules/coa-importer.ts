import {
  chartAccountCodeSchema,
  fiscalPeriodYmSchema,
  type ChartOfAccountsEntry,
  type CoaImportColumnMapping,
  type ImportChartOfAccountsInput,
} from '@ledgera/contracts';
import type {
  CoaImportNormalizedRow,
  CoaImportPreviewResult,
  CoaImportRowError,
} from './accounting-rules.types.js';
import {
  deriveAccountClassFromCode,
  deriveAccountLevelFromCode,
  deriveAccountTypeFromClass,
  deriveParentCode,
} from './tdhp-defaults.js';

export const MAX_COA_IMPORT_ROWS = 5_000;
const DANGEROUS_FORMULA_PREFIX_RE = /^[\t\r ]*[=+\-@]/;

function hasUnsafeControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      (code >= 0 && code <= 8) ||
      code === 11 ||
      code === 12 ||
      (code >= 14 && code <= 31) ||
      code === 127
    ) {
      return true;
    }
  }
  return false;
}

function normalizeHeaderName(value: string): string {
  return value
    .replace(/^\uFEFF/, '')
    .trim()
    .toLocaleLowerCase('tr-TR')
    .replace(/\s+/g, '_');
}

function detectDelimiter(headerLine: string, preferred?: ';' | ',' | '\t'): ';' | ',' | '\t' {
  if (preferred) {
    return preferred;
  }
  const semiCount = (headerLine.match(/;/g) ?? []).length;
  const commaCount = (headerLine.match(/,/g) ?? []).length;
  const tabCount = (headerLine.match(/\t/g) ?? []).length;
  if (tabCount >= semiCount && tabCount >= commaCount && tabCount > 0) return '\t';
  if (semiCount >= commaCount && semiCount > 0) return ';';
  return ',';
}

function parseCsvLine(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseBooleanCell(raw: string | undefined, defaultValue: boolean): boolean | null {
  if (raw === undefined || raw.trim() === '') return defaultValue;
  const norm = raw.trim().toLocaleLowerCase('tr-TR');
  if (['1', 'true', 'evet', 'aktif', 'yes', 'e', 'a'].includes(norm)) return true;
  if (['0', 'false', 'hayir', 'hayır', 'pasif', 'no', 'h', 'p'].includes(norm)) return false;
  return null;
}

/**
 * Hedef muhasebe programından alınan hesap planı CSV/TSV dosyasını doğrular ve önizler.
 * Güvenlik ilkeleri:
 * - Formül enjeksiyonu öneki (=, +, -, @) ve kontrol karakterleri reddedilir.
 * - Satır limiti (MAX_COA_IMPORT_ROWS) aşılırsa dosya reddedilir.
 * - Hatalı satır varsa kısmi içe aktarım yapılmaz (fail-closed).
 * - Hedef program sütunları tahmin edilmez; açık `columnMapping` veya standart başlıklar kullanılır.
 */
export function parseAndValidateCoaImport(
  input: ImportChartOfAccountsInput,
  existingAccounts: ReadonlyArray<ChartOfAccountsEntry>,
): CoaImportPreviewResult {
  const cleanedContent = input.csvContent.replace(/^\uFEFF/, '');
  const rawLines = cleanedContent
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (rawLines.length < 2) {
    return {
      sourceProgramLabel: input.sourceProgramLabel,
      dryRun: input.dryRun,
      applied: false,
      totalDataRows: 0,
      validRowCount: 0,
      createCount: 0,
      updateCount: 0,
      errorCount: 1,
      errors: [
        {
          rowNumber: 1,
          rawCode: '',
          code: 'COA_IMPORT_EMPTY',
          messageTr: 'Hesap planı dosyası en az bir başlık satırı ve bir veri satırı içermelidir.',
        },
      ],
      previewRows: [],
    };
  }

  const dataRowCount = rawLines.length - 1;
  if (dataRowCount > MAX_COA_IMPORT_ROWS) {
    return {
      sourceProgramLabel: input.sourceProgramLabel,
      dryRun: input.dryRun,
      applied: false,
      totalDataRows: dataRowCount,
      validRowCount: 0,
      createCount: 0,
      updateCount: 0,
      errorCount: 1,
      errors: [
        {
          rowNumber: 1,
          rawCode: '',
          code: 'COA_IMPORT_ROW_LIMIT_EXCEEDED',
          messageTr: `Tek seferde en fazla ${MAX_COA_IMPORT_ROWS} hesap satırı içe aktarılabilir.`,
        },
      ],
      previewRows: [],
    };
  }

  const delimiter = detectDelimiter(rawLines[0]!, input.delimiter);
  const headers = parseCsvLine(rawLines[0]!, delimiter).map(normalizeHeaderName);

  const mapping: CoaImportColumnMapping = input.columnMapping ?? {
    codeColumn: 'hesap_kodu',
    nameColumn: 'hesap_adi',
  };

  const findColumnIndex = (preferredName: string | undefined, fallbacks: string[]): number => {
    const candidates = [preferredName, ...fallbacks]
      .filter((v): v is string => Boolean(v))
      .map(normalizeHeaderName);
    for (const candidate of candidates) {
      const idx = headers.indexOf(candidate);
      if (idx >= 0) return idx;
    }
    return -1;
  };

  const codeIdx = findColumnIndex(mapping.codeColumn, ['hesap_kodu', 'code', 'account_code']);
  const nameIdx = findColumnIndex(mapping.nameColumn, ['hesap_adi', 'name', 'account_name']);
  const parentIdx = findColumnIndex(mapping.parentCodeColumn, ['ust_hesap_kodu', 'parent_code']);
  const activeIdx = findColumnIndex(mapping.isActiveColumn, ['aktif', 'is_active']);
  const postableIdx = findColumnIndex(mapping.isPostableColumn, [
    'calisir',
    'is_postable',
    'muavin',
  ]);
  const validFromIdx = findColumnIndex(mapping.validFromColumn, ['baslangic_donemi', 'valid_from']);
  const validToIdx = findColumnIndex(mapping.validToColumn, ['bitis_donemi', 'valid_to']);

  const errors: CoaImportRowError[] = [];
  if (codeIdx < 0 || nameIdx < 0) {
    return {
      sourceProgramLabel: input.sourceProgramLabel,
      dryRun: input.dryRun,
      applied: false,
      totalDataRows: dataRowCount,
      validRowCount: 0,
      createCount: 0,
      updateCount: 0,
      errorCount: 1,
      errors: [
        {
          rowNumber: 1,
          rawCode: '',
          code: 'COA_IMPORT_MISSING_REQUIRED_COLUMNS',
          messageTr: `Zorunlu başlık sütunları bulunamadı (${mapping.codeColumn}, ${mapping.nameColumn}).`,
        },
      ],
      previewRows: [],
    };
  }

  const existingByCode = new Map(existingAccounts.map((acc) => [acc.code, acc]));
  const seenCodesInFile = new Set<string>();
  const normalizedRows: CoaImportNormalizedRow[] = [];

  for (let i = 1; i < rawLines.length; i += 1) {
    const rowNumber = i + 1;
    const cells = parseCsvLine(rawLines[i]!, delimiter);
    const rawCode = (cells[codeIdx] ?? '').trim();
    const rawName = (cells[nameIdx] ?? '').trim();

    if (hasUnsafeControlChar(rawCode) || hasUnsafeControlChar(rawName)) {
      errors.push({
        rowNumber,
        rawCode,
        code: 'COA_IMPORT_UNSAFE_CONTROL_CHAR',
        messageTr: 'Satırda güvensiz kontrol karakteri tespit edildi.',
      });
      continue;
    }

    if (DANGEROUS_FORMULA_PREFIX_RE.test(rawCode) || DANGEROUS_FORMULA_PREFIX_RE.test(rawName)) {
      errors.push({
        rowNumber,
        rawCode,
        code: 'COA_IMPORT_FORMULA_INJECTION_BLOCKED',
        messageTr: 'Hesap kodu veya adı formül enjeksiyonu karakteri (=, +, -, @) ile başlayamaz.',
      });
      continue;
    }

    const codeCheck = chartAccountCodeSchema.safeParse(rawCode);
    if (!codeCheck.success) {
      errors.push({
        rowNumber,
        rawCode,
        code: 'COA_IMPORT_INVALID_ACCOUNT_CODE',
        messageTr: `Geçersiz hesap kodu biçimi: "${rawCode}".`,
      });
      continue;
    }
    const code = codeCheck.data;

    if (rawName.length < 2 || rawName.length > 200) {
      errors.push({
        rowNumber,
        rawCode: code,
        code: 'COA_IMPORT_INVALID_ACCOUNT_NAME',
        messageTr: 'Hesap adı 2 ile 200 karakter arasında olmalıdır.',
      });
      continue;
    }

    if (seenCodesInFile.has(code)) {
      errors.push({
        rowNumber,
        rawCode: code,
        code: 'COA_IMPORT_DUPLICATE_CODE_IN_FILE',
        messageTr: `Hesap kodu dosya içinde mükerrer geçiyor: ${code}.`,
      });
      continue;
    }
    seenCodesInFile.add(code);

    const rawParent = parentIdx >= 0 ? (cells[parentIdx] ?? '').trim() : '';
    let parentCode = rawParent.length > 0 ? rawParent : deriveParentCode(code);
    if (parentCode !== null) {
      const parentCheck = chartAccountCodeSchema.safeParse(parentCode);
      if (!parentCheck.success) {
        errors.push({
          rowNumber,
          rawCode: code,
          code: 'COA_IMPORT_INVALID_PARENT_CODE',
          messageTr: `Geçersiz üst hesap kodu: "${parentCode}".`,
        });
        continue;
      }
      parentCode = parentCheck.data;
    }

    const isActive = parseBooleanCell(activeIdx >= 0 ? cells[activeIdx] : undefined, true);
    if (isActive === null) {
      errors.push({
        rowNumber,
        rawCode: code,
        code: 'COA_IMPORT_INVALID_ACTIVE_FLAG',
        messageTr: 'Aktiflik sütunu geçerli bir boolean/evet-hayır değeri içermiyor.',
      });
      continue;
    }

    const level = deriveAccountLevelFromCode(code);
    const defaultPostable = level >= 2;
    const isPostable = parseBooleanCell(
      postableIdx >= 0 ? cells[postableIdx] : undefined,
      defaultPostable,
    );
    if (isPostable === null) {
      errors.push({
        rowNumber,
        rawCode: code,
        code: 'COA_IMPORT_INVALID_POSTABLE_FLAG',
        messageTr: 'Çalışır/muavin hesap sütunu geçerli bir değer içermiyor.',
      });
      continue;
    }

    const rawValidFrom =
      validFromIdx >= 0 && (cells[validFromIdx] ?? '').trim().length > 0
        ? (cells[validFromIdx] ?? '').trim()
        : input.defaultValidFromPeriodYm;
    if (!fiscalPeriodYmSchema.safeParse(rawValidFrom).success) {
      errors.push({
        rowNumber,
        rawCode: code,
        code: 'COA_IMPORT_INVALID_VALID_FROM',
        messageTr: `Geçersiz başlangıç dönemi (YYYY-AA beklenir): "${rawValidFrom}".`,
      });
      continue;
    }

    const rawValidTo =
      validToIdx >= 0 && (cells[validToIdx] ?? '').trim().length > 0
        ? (cells[validToIdx] ?? '').trim()
        : null;
    if (rawValidTo !== null && !fiscalPeriodYmSchema.safeParse(rawValidTo).success) {
      errors.push({
        rowNumber,
        rawCode: code,
        code: 'COA_IMPORT_INVALID_VALID_TO',
        messageTr: `Geçersiz bitiş dönemi (YYYY-AA beklenir): "${rawValidTo}".`,
      });
      continue;
    }
    if (rawValidTo !== null && rawValidTo < rawValidFrom) {
      errors.push({
        rowNumber,
        rawCode: code,
        code: 'COA_IMPORT_PERIOD_RANGE_INVALID',
        messageTr: 'Bitiş dönemi başlangıç döneminden küçük olamaz.',
      });
      continue;
    }

    const accountClass = deriveAccountClassFromCode(code);
    const accountType = deriveAccountTypeFromClass(accountClass, code);

    normalizedRows.push({
      rowNumber,
      code,
      name: rawName,
      accountClass,
      accountType,
      parentCode,
      level,
      isPostable,
      isActive,
      validFromPeriodYm: rawValidFrom,
      validToPeriodYm: rawValidTo,
      action: existingByCode.has(code) ? 'UPDATE' : 'CREATE',
    });
  }

  // Üst hesap (parentCode) tutarlılığı kontrolü: dosyanın kendisinde veya mevcut hesap planında olmalı
  const combinedCodes = new Set<string>([...existingByCode.keys(), ...seenCodesInFile]);
  for (const row of normalizedRows) {
    if (row.parentCode && !combinedCodes.has(row.parentCode)) {
      errors.push({
        rowNumber: row.rowNumber,
        rawCode: row.code,
        code: 'COA_IMPORT_PARENT_NOT_FOUND',
        messageTr: `Üst hesap kodu (${row.parentCode}) ne dosyada ne de firma hesap planında bulundu.`,
      });
    }
  }

  const createCount = normalizedRows.filter((r) => r.action === 'CREATE').length;
  const updateCount = normalizedRows.filter((r) => r.action === 'UPDATE').length;

  return {
    sourceProgramLabel: input.sourceProgramLabel,
    dryRun: input.dryRun,
    applied: false,
    totalDataRows: dataRowCount,
    validRowCount: errors.length === 0 ? normalizedRows.length : 0,
    createCount,
    updateCount,
    errorCount: errors.length,
    errors,
    previewRows: normalizedRows,
  };
}
