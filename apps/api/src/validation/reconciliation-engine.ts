import {
  VALIDATION_RULESET_VERSION,
  type DocumentCategory,
  type DocumentFieldState,
  type DuplicateCandidate,
  type ExchangeRateSource,
  type InvoiceLineInput,
  type ReconciliationSummary,
  type ValidationFinding,
  type ValidationOutcome,
} from '@ledgera/contracts';
import {
  Money,
  MoneyError,
  isValidNonNegativeDecimalString,
  isValidPositiveDecimalString,
  multiplyDecimalsToMoney,
  normalizeRateString,
} from '@ledgera/money';
import {
  CURRENT_GIB_VAT_RATES,
  GIB_EXEMPTION_CODES,
  GIB_WITHHOLDING_CODES,
  ISO_4217_CURRENCY_CODES,
  LEGACY_GIB_VAT_RATES,
} from './official-codes.js';
import { createValidationFinding } from './rule-catalog.js';
import {
  compareIssueDateWithFiscalPeriod,
  isValidDocumentNumber,
  isValidEttnUuid,
  isValidIban,
  isValidTaxNumber,
  parseValidIsoDate,
} from './validators.js';

export const AUTO_PASS_TOLERANCE = '0.00';
export const HUMAN_REVIEW_ROUNDING_BAND = '0.01';
export const LOW_CONFIDENCE_THRESHOLD = '0.9000';

const CRITICAL_CONFIDENCE_FIELDS: ReadonlySet<string> = new Set([
  'documentNumber',
  'issueDate',
  'supplierTaxNumber',
  'buyerTaxNumber',
  'currency',
  'taxExclusiveAmount',
  'taxAmount',
  'payableAmount',
  'withholdingTaxAmount',
  'exchangeRate',
]);

export interface DeterministicValidationInput {
  readonly documentCategory: DocumentCategory;
  readonly isUblXml: boolean;
  readonly referenceTodayIso: string;
  readonly activeFiscalPeriodYm: string;
  readonly fieldStates: Readonly<Record<string, DocumentFieldState>>;
  readonly lines?: readonly InvoiceLineInput[];
  readonly duplicates?: readonly DuplicateCandidate[];
  readonly exchangeRateSource?: ExchangeRateSource | null;
  readonly exchangeRateDate?: string | null;
  readonly smmmFxPolicyApproved?: boolean;
}

export interface DeterministicValidationOutput {
  readonly rulesetVersion: typeof VALIDATION_RULESET_VERSION;
  readonly outcome: ValidationOutcome;
  readonly eligibleForJournalEntry: boolean;
  readonly requiresHumanApproval: true;
  readonly despatchMatchingScope: 'NOT_APPLICABLE' | 'DEFERRED_V2';
  readonly errorCount: number;
  readonly warningCount: number;
  readonly findings: ValidationFinding[];
  readonly reconciliation: ReconciliationSummary;
  readonly updatedFieldStates: Record<string, DocumentFieldState>;
}

function getEffectiveValue(
  fields: Readonly<Record<string, DocumentFieldState>>,
  key: string,
): string | null {
  const f = fields[key];
  if (!f) return null;
  const val = f.effectiveValue ?? f.userCorrectedValue ?? f.suggestedValue ?? f.sourceValue;
  if (val === null || val === undefined) return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseConfidenceTenThousandths(raw: string): number {
  const trimmed = raw.trim();
  if (!/^(?:0(?:\.\d{1,4})?|1(?:\.0{1,4})?)$/.test(trimmed)) {
    return 0;
  }
  const [whole, frac = ''] = trimmed.split('.');
  return Number(whole) * 10_000 + Number(frac.padEnd(4, '0'));
}

function normalizeRateKey(rawRate: string): string {
  const trimmed = rawRate.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return trimmed;
  }
  const [intPart, fracPart] = trimmed.split('.');
  const cleanInt = String(Number(intPart));
  if (!fracPart || /^0+$/.test(fracPart)) {
    return cleanInt;
  }
  return `${cleanInt}.${fracPart.replace(/0+$/, '')}`;
}

function safeParseMoney(
  raw: string | null,
  currency: string,
  fieldName: string,
  findings: ValidationFinding[],
  options: { allowZero?: boolean } = { allowZero: true },
): Money | null {
  if (raw === null) return null;
  try {
    const money = Money.fromString(raw, currency);
    if (money.isNegative()) {
      findings.push(
        createValidationFinding('VAL_INVALID_MONETARY_VALUE', {
          field: fieldName,
          actualValue: raw,
          messageTr: `${fieldName} alanı negatif tutar (${raw}) taşıyamaz.`,
        }),
      );
      return null;
    }
    if (!options.allowZero && money.isZero()) {
      findings.push(
        createValidationFinding('VAL_INVALID_MONETARY_VALUE', {
          field: fieldName,
          actualValue: raw,
          messageTr: `${fieldName} alanı sıfırdan büyük olmalıdır.`,
        }),
      );
      return null;
    }
    return money;
  } catch (err) {
    findings.push(
      createValidationFinding('VAL_INVALID_MONETARY_VALUE', {
        field: fieldName,
        actualValue: raw,
        messageTr:
          err instanceof MoneyError
            ? `${fieldName} alanı geçersiz parasal değer içeriyor: ${raw}`
            : `${fieldName} alanı ayrıştırılamadı.`,
      }),
    );
    return null;
  }
}

function requiredFieldsForCategory(
  category: DocumentCategory,
  isUblXml: boolean,
): readonly string[] {
  if (category === 'DESPATCH_ADVICE') {
    return isUblXml ? ['documentNumber', 'issueDate', 'ettn'] : ['documentNumber', 'issueDate'];
  }
  if (category === 'RETAIL_RECEIPT') {
    return [
      'documentNumber',
      'issueDate',
      'supplierTaxNumber',
      'currency',
      'taxAmount',
      'payableAmount',
    ];
  }
  const base = [
    'documentNumber',
    'issueDate',
    'supplierTaxNumber',
    'buyerTaxNumber',
    'currency',
    'taxExclusiveAmount',
    'taxAmount',
    'payableAmount',
  ];
  return isUblXml ? [...base, 'ettn'] : base;
}

/**
 * Tekrarlanabilir, tamamen deterministik FAZ-08 doğrulama ve parasal mutabakat motoru.
 * Floating-point aritmetik kullanmaz; tüm tutarlar `@ledgera/money` Decimal sınırındadır.
 */
export function evaluateDeterministicValidation(
  input: DeterministicValidationInput,
): DeterministicValidationOutput {
  const findings: ValidationFinding[] = [];
  const fields = input.fieldStates;
  const isDespatch = input.documentCategory === 'DESPATCH_ADVICE';

  // 1. OCR çelişkisi ve düşük güven denetimi
  for (const [fieldName, state] of Object.entries(fields)) {
    if (state.hasOcrConflict && !state.conflictResolved) {
      findings.push(
        createValidationFinding('VAL_OCR_CONFLICT_UNRESOLVED', {
          field: fieldName,
          actualValue: state.effectiveValue,
          metadata: {
            candidates: state.ocrCandidates,
          },
        }),
      );
    }
    if (
      CRITICAL_CONFIDENCE_FIELDS.has(fieldName) &&
      state.userCorrectedValue === null &&
      parseConfidenceTenThousandths(state.sourceConfidence) <
        parseConfidenceTenThousandths(LOW_CONFIDENCE_THRESHOLD)
    ) {
      findings.push(
        createValidationFinding('VAL_LOW_CONFIDENCE_FIELD_REVIEW', {
          field: fieldName,
          actualValue: state.effectiveValue,
          metadata: {
            sourceConfidence: state.sourceConfidence,
            threshold: LOW_CONFIDENCE_THRESHOLD,
          },
        }),
      );
    }
  }

  // 2. Zorunlu alanlar
  for (const reqField of requiredFieldsForCategory(input.documentCategory, input.isUblXml)) {
    const val = getEffectiveValue(fields, reqField);
    if (!val) {
      findings.push(
        createValidationFinding('VAL_REQUIRED_FIELD_MISSING', {
          field: reqField,
          messageTr: `Zorunlu '${reqField}' alanı eksik veya boş.`,
        }),
      );
    }
  }

  // 3. Tarih, ileri tarih ve KDV/beyan dönemi uyuşmazlığı
  const issueDate = getEffectiveValue(fields, 'issueDate');
  if (issueDate) {
    const parsedIssue = parseValidIsoDate(issueDate);
    if (!parsedIssue) {
      findings.push(
        createValidationFinding('VAL_INVALID_DATE_FORMAT', {
          field: 'issueDate',
          actualValue: issueDate,
        }),
      );
    } else {
      const parsedToday = parseValidIsoDate(input.referenceTodayIso);
      if (parsedToday && issueDate > input.referenceTodayIso) {
        findings.push(
          createValidationFinding('VAL_FUTURE_ISSUE_DATE', {
            field: 'issueDate',
            actualValue: issueDate,
            expectedValue: `<= ${input.referenceTodayIso}`,
          }),
        );
      }
      const periodCmp = compareIssueDateWithFiscalPeriod(issueDate, input.activeFiscalPeriodYm);
      if (periodCmp === 'CLOSED_FISCAL_YEAR') {
        findings.push(
          createValidationFinding('VAL_PERIOD_CLOSED_FISCAL_YEAR', {
            field: 'issueDate',
            actualValue: parsedIssue.ym,
            expectedValue: input.activeFiscalPeriodYm,
          }),
        );
      } else if (periodCmp === 'PRIOR_PERIOD') {
        findings.push(
          createValidationFinding('VAL_PERIOD_MISMATCH_PRIOR_PERIOD', {
            field: 'issueDate',
            actualValue: parsedIssue.ym,
            expectedValue: input.activeFiscalPeriodYm,
          }),
        );
      } else if (periodCmp === 'FUTURE_PERIOD') {
        findings.push(
          createValidationFinding('VAL_PERIOD_MISMATCH_FUTURE_PERIOD', {
            field: 'issueDate',
            actualValue: parsedIssue.ym,
            expectedValue: input.activeFiscalPeriodYm,
          }),
        );
      }
    }
  }

  // 4. Belge numarası ve ETTN UUID biçimi
  const documentNumber = getEffectiveValue(fields, 'documentNumber');
  if (
    documentNumber &&
    !isValidDocumentNumber(documentNumber, {
      requireGib16Format: input.isUblXml,
    })
  ) {
    findings.push(
      createValidationFinding('VAL_INVALID_DOCUMENT_NUMBER', {
        field: 'documentNumber',
        actualValue: documentNumber,
      }),
    );
  }

  const ettn = getEffectiveValue(fields, 'ettn');
  if (ettn && !isValidEttnUuid(ettn)) {
    findings.push(
      createValidationFinding('VAL_INVALID_ETTN_UUID', {
        field: 'ettn',
        actualValue: ettn,
      }),
    );
  }

  // 5. VKN/TCKN ve IBAN resmî algoritma doğrulaması
  for (const taxField of ['supplierTaxNumber', 'buyerTaxNumber'] as const) {
    const rawTax = getEffectiveValue(fields, taxField);
    if (rawTax) {
      const check = isValidTaxNumber(rawTax);
      if (!check.valid) {
        findings.push(
          createValidationFinding('VAL_INVALID_TAX_NUMBER', {
            field: taxField,
            actualValue: rawTax,
          }),
        );
      }
    }
  }

  for (const ibanField of ['supplierIban', 'iban'] as const) {
    const rawIban = getEffectiveValue(fields, ibanField);
    if (rawIban && !isValidIban(rawIban)) {
      findings.push(
        createValidationFinding('VAL_INVALID_IBAN', {
          field: ibanField,
          actualValue: rawIban,
        }),
      );
    }
  }

  // 6. Para birimi kodu (ISO-4217)
  const rawCurrency = getEffectiveValue(fields, 'currency');
  const currencyCandidate = (rawCurrency ?? 'TRY').toUpperCase();
  const currencyValid = ISO_4217_CURRENCY_CODES.has(currencyCandidate);
  if (rawCurrency && !currencyValid) {
    findings.push(
      createValidationFinding('VAL_INVALID_CURRENCY_CODE', {
        field: 'currency',
        actualValue: rawCurrency,
      }),
    );
  }
  const currency = currencyValid ? currencyCandidate : 'TRY';

  // 7. İrsaliye kapsam kuralı (ADR-0001)
  if (isDespatch) {
    findings.push(
      createValidationFinding('VAL_DESPATCH_NO_STANDALONE_JOURNAL', {
        field: null,
        metadata: { matchingScope: 'DEFERRED_V2' },
      }),
    );
  }

  // 8. Finansal Mutabakat (Satırlar, İskonto, Matrah, KDV, Tevkifat, İstisna, Toplam, Döviz)
  const reviewBandMoney = Money.fromString(HUMAN_REVIEW_ROUNDING_BAND, currency);
  const declaredAllowance =
    safeParseMoney(
      getEffectiveValue(fields, 'allowanceTotalAmount'),
      currency,
      'allowanceTotalAmount',
      findings,
    ) ?? Money.zero(currency);
  const declaredCharge =
    safeParseMoney(
      getEffectiveValue(fields, 'chargeTotalAmount'),
      currency,
      'chargeTotalAmount',
      findings,
    ) ?? Money.zero(currency);
  const declaredLineExt = safeParseMoney(
    getEffectiveValue(fields, 'lineExtensionAmount'),
    currency,
    'lineExtensionAmount',
    findings,
  );
  const declaredTaxExcl = safeParseMoney(
    getEffectiveValue(fields, 'taxExclusiveAmount'),
    currency,
    'taxExclusiveAmount',
    findings,
  );
  const declaredTax = safeParseMoney(
    getEffectiveValue(fields, 'taxAmount'),
    currency,
    'taxAmount',
    findings,
  );
  const declaredWithholding =
    safeParseMoney(
      getEffectiveValue(fields, 'withholdingTaxAmount'),
      currency,
      'withholdingTaxAmount',
      findings,
    ) ?? Money.zero(currency);
  const declaredPayable = safeParseMoney(
    getEffectiveValue(fields, 'payableAmount'),
    currency,
    'payableAmount',
    findings,
  );

  let computedLineExtTotal: Money | null = null;
  let computedTaxExcl: Money | null = null;
  let computedTaxTotal: Money | null = null;
  let computedWithholdingTotal = Money.zero(currency);
  let computedPayable: Money | null = null;
  let payableDiff: Money | null = null;

  const docWithholdingCode = getEffectiveValue(fields, 'withholdingCode');
  const docExemptionCode = getEffectiveValue(fields, 'exemptionCode');
  const docVatRateRaw = getEffectiveValue(fields, 'vatRate');

  const checkVatRateAndExemption = (
    rawRate: string,
    exemptionCode: string | null,
    fieldPath: string,
  ) => {
    const rateKey = normalizeRateKey(rawRate);
    if (CURRENT_GIB_VAT_RATES.has(rateKey)) {
      if (rateKey === '0') {
        if (!exemptionCode) {
          findings.push(
            createValidationFinding('VAL_VAT_EXEMPTION_CODE_REQUIRED', {
              field: fieldPath,
              actualValue: rateKey,
            }),
          );
        } else if (!GIB_EXEMPTION_CODES[exemptionCode]) {
          findings.push(
            createValidationFinding('VAL_INVALID_EXEMPTION_CODE', {
              field: fieldPath,
              actualValue: exemptionCode,
            }),
          );
        }
      }
      return true;
    }
    if (LEGACY_GIB_VAT_RATES.has(rateKey)) {
      findings.push(
        createValidationFinding('VAL_LEGACY_VAT_RATE_WARNING', {
          field: fieldPath,
          actualValue: rateKey,
        }),
      );
      return true;
    }
    findings.push(
      createValidationFinding('VAL_INVALID_VAT_RATE', {
        field: fieldPath,
        actualValue: rawRate,
      }),
    );
    return false;
  };

  if (docExemptionCode && !GIB_EXEMPTION_CODES[docExemptionCode]) {
    findings.push(
      createValidationFinding('VAL_INVALID_EXEMPTION_CODE', {
        field: 'exemptionCode',
        actualValue: docExemptionCode,
      }),
    );
  }

  if (docWithholdingCode && !GIB_WITHHOLDING_CODES[docWithholdingCode]) {
    findings.push(
      createValidationFinding('VAL_INVALID_WITHHOLDING_CODE', {
        field: 'withholdingCode',
        actualValue: docWithholdingCode,
      }),
    );
  }

  if (!isDespatch) {
    if (input.lines && input.lines.length > 0) {
      let lineExtSum = Money.zero(currency);
      let lineTaxSum = Money.zero(currency);
      let lineWithholdingSum = Money.zero(currency);

      for (const line of input.lines) {
        const lineField = `lines[${line.lineNumber}]`;
        if (
          !isValidPositiveDecimalString(line.quantity) ||
          !isValidNonNegativeDecimalString(line.unitPrice)
        ) {
          findings.push(
            createValidationFinding('VAL_INVALID_MONETARY_VALUE', {
              field: lineField,
              messageTr: `Satır ${line.lineNumber} miktar veya birim fiyat geçersiz.`,
            }),
          );
          continue;
        }
        const grossLine = multiplyDecimalsToMoney(line.quantity, line.unitPrice, currency);
        const lineDiscount = line.discountAmount
          ? (safeParseMoney(
              line.discountAmount,
              currency,
              `${lineField}.discountAmount`,
              findings,
            ) ?? Money.zero(currency))
          : Money.zero(currency);
        const expectedNetLine = grossLine.subtract(lineDiscount);
        const declaredNetLine = safeParseMoney(
          line.lineExtensionAmount,
          currency,
          `${lineField}.lineExtensionAmount`,
          findings,
        );

        if (expectedNetLine.isNegative()) {
          findings.push(
            createValidationFinding('VAL_INVALID_MONETARY_VALUE', {
              field: `${lineField}.discountAmount`,
              messageTr: `Satır ${line.lineNumber} iskontosu satır brüt tutarını aşıyor.`,
            }),
          );
          continue;
        }

        if (declaredNetLine) {
          const lineDiff = expectedNetLine.subtract(declaredNetLine).abs();
          if (!lineDiff.isZero()) {
            findings.push(
              createValidationFinding('VAL_LINE_AMOUNT_MISMATCH', {
                field: `${lineField}.lineExtensionAmount`,
                expectedValue: expectedNetLine.toFixed(),
                actualValue: declaredNetLine.toFixed(),
                differenceAmount: lineDiff.toFixed(),
              }),
            );
          }
          lineExtSum = lineExtSum.add(declaredNetLine);
        } else {
          lineExtSum = lineExtSum.add(expectedNetLine);
        }

        const lineVatValid = checkVatRateAndExemption(
          line.vatRate,
          line.exemptionCode ?? docExemptionCode,
          `${lineField}.vatRate`,
        );

        const baseForVat = declaredNetLine ?? expectedNetLine;
        const expectedLineVat = lineVatValid
          ? baseForVat.percentage(normalizeRateKey(line.vatRate))
          : Money.zero(currency);
        if (line.vatAmount) {
          const declaredLineVat = safeParseMoney(
            line.vatAmount,
            currency,
            `${lineField}.vatAmount`,
            findings,
          );
          if (declaredLineVat) {
            const vatLineDiff = expectedLineVat.subtract(declaredLineVat).abs();
            if (vatLineDiff.compare(reviewBandMoney) === 1) {
              findings.push(
                createValidationFinding('VAL_VAT_TOTAL_MISMATCH', {
                  field: `${lineField}.vatAmount`,
                  expectedValue: expectedLineVat.toFixed(),
                  actualValue: declaredLineVat.toFixed(),
                  differenceAmount: vatLineDiff.toFixed(),
                }),
              );
            }
          }
        }
        lineTaxSum = lineTaxSum.add(expectedLineVat);

        const effWhCode = line.withholdingCode ?? docWithholdingCode;
        if (effWhCode) {
          const whDef = GIB_WITHHOLDING_CODES[effWhCode];
          if (!whDef) {
            findings.push(
              createValidationFinding('VAL_INVALID_WITHHOLDING_CODE', {
                field: `${lineField}.withholdingCode`,
                actualValue: effWhCode,
              }),
            );
          } else {
            const expectedLineWh = expectedLineVat.fraction(whDef.numerator, whDef.denominator);
            lineWithholdingSum = lineWithholdingSum.add(expectedLineWh);
            if (line.withholdingAmount) {
              const declLineWh = safeParseMoney(
                line.withholdingAmount,
                currency,
                `${lineField}.withholdingAmount`,
                findings,
              );
              if (
                declLineWh &&
                declLineWh.subtract(expectedLineWh).abs().compare(reviewBandMoney) === 1
              ) {
                findings.push(
                  createValidationFinding('VAL_WITHHOLDING_AMOUNT_MISMATCH', {
                    field: `${lineField}.withholdingAmount`,
                    expectedValue: expectedLineWh.toFixed(),
                    actualValue: declLineWh.toFixed(),
                    differenceAmount: declLineWh.subtract(expectedLineWh).abs().toFixed(),
                  }),
                );
              }
            }
          }
        }
      }

      computedLineExtTotal = lineExtSum;
      if (declaredLineExt) {
        const extDiff = computedLineExtTotal.subtract(declaredLineExt).abs();
        if (!extDiff.isZero()) {
          findings.push(
            createValidationFinding('VAL_TAX_EXCLUSIVE_MISMATCH', {
              field: 'lineExtensionAmount',
              expectedValue: computedLineExtTotal.toFixed(),
              actualValue: declaredLineExt.toFixed(),
              differenceAmount: extDiff.toFixed(),
            }),
          );
        }
      }

      const rawComputedTaxExcl = computedLineExtTotal
        .subtract(declaredAllowance)
        .add(declaredCharge);
      if (rawComputedTaxExcl.isNegative()) {
        findings.push(
          createValidationFinding('VAL_INVALID_MONETARY_VALUE', {
            field: 'allowanceTotalAmount',
            messageTr: 'Belge altı iskonto toplamı satır toplamını aşamaz.',
          }),
        );
      } else {
        computedTaxExcl = rawComputedTaxExcl;
      }

      if (computedTaxExcl && declaredTaxExcl) {
        const matrahDiff = computedTaxExcl.subtract(declaredTaxExcl).abs();
        if (matrahDiff.compare(reviewBandMoney) === 1) {
          findings.push(
            createValidationFinding('VAL_TAX_EXCLUSIVE_MISMATCH', {
              field: 'taxExclusiveAmount',
              expectedValue: computedTaxExcl.toFixed(),
              actualValue: declaredTaxExcl.toFixed(),
              differenceAmount: matrahDiff.toFixed(),
            }),
          );
        }
      }

      // Belge altı iskonto varsa KDV satır bazlı brüt yerine oranlı düzeltme yoksa doğrudan satır KDV toplamı kullanılır;
      // belge iskontosu sıfırsa satır KDV toplamı birebir kontrol edilir.
      if (declaredAllowance.isZero() && declaredCharge.isZero()) {
        computedTaxTotal = lineTaxSum;
      } else if (
        docVatRateRaw &&
        computedTaxExcl &&
        CURRENT_GIB_VAT_RATES.has(normalizeRateKey(docVatRateRaw))
      ) {
        computedTaxTotal = computedTaxExcl.percentage(normalizeRateKey(docVatRateRaw));
      } else {
        computedTaxTotal = lineTaxSum;
      }
      computedWithholdingTotal = lineWithholdingSum;
    } else {
      // Satır detayı yoksa belge başlığı üzerinden deterministik kontrol
      if (docVatRateRaw) {
        const rateValid = checkVatRateAndExemption(docVatRateRaw, docExemptionCode, 'vatRate');
        if (rateValid && declaredTaxExcl) {
          computedTaxTotal = declaredTaxExcl.percentage(normalizeRateKey(docVatRateRaw));
        }
      }
      if (declaredLineExt) {
        const candidateTaxExcl = declaredLineExt.subtract(declaredAllowance).add(declaredCharge);
        if (!candidateTaxExcl.isNegative()) {
          computedTaxExcl = candidateTaxExcl;
          if (declaredTaxExcl) {
            const diff = computedTaxExcl.subtract(declaredTaxExcl).abs();
            if (diff.compare(reviewBandMoney) === 1) {
              findings.push(
                createValidationFinding('VAL_TAX_EXCLUSIVE_MISMATCH', {
                  field: 'taxExclusiveAmount',
                  expectedValue: computedTaxExcl.toFixed(),
                  actualValue: declaredTaxExcl.toFixed(),
                  differenceAmount: diff.toFixed(),
                }),
              );
            }
          }
        }
      } else if (declaredTaxExcl) {
        computedTaxExcl = declaredTaxExcl;
      }

      if (docWithholdingCode && GIB_WITHHOLDING_CODES[docWithholdingCode]) {
        const whDef = GIB_WITHHOLDING_CODES[docWithholdingCode]!;
        const taxBaseForWh = computedTaxTotal ?? declaredTax;
        if (taxBaseForWh) {
          computedWithholdingTotal = taxBaseForWh.fraction(whDef.numerator, whDef.denominator);
        }
      }
    }

    // KDV tutarı mutabakatı
    if (computedTaxTotal && declaredTax) {
      const vatDiff = computedTaxTotal.subtract(declaredTax).abs();
      if (vatDiff.compare(reviewBandMoney) === 1) {
        findings.push(
          createValidationFinding('VAL_VAT_TOTAL_MISMATCH', {
            field: 'taxAmount',
            expectedValue: computedTaxTotal.toFixed(),
            actualValue: declaredTax.toFixed(),
            differenceAmount: vatDiff.toFixed(),
          }),
        );
      }
    }

    // Tevkifat tutarı mutabakatı
    if (docWithholdingCode && GIB_WITHHOLDING_CODES[docWithholdingCode]) {
      const whDiff = computedWithholdingTotal.subtract(declaredWithholding).abs();
      if (whDiff.compare(reviewBandMoney) === 1) {
        findings.push(
          createValidationFinding('VAL_WITHHOLDING_AMOUNT_MISMATCH', {
            field: 'withholdingTaxAmount',
            expectedValue: computedWithholdingTotal.toFixed(),
            actualValue: declaredWithholding.toFixed(),
            differenceAmount: whDiff.toFixed(),
          }),
        );
      }
    }

    // Genel toplam mutabakatı: Payable = TaxExclusive + Tax - Withholding
    const effTaxExcl = declaredTaxExcl ?? computedTaxExcl;
    const effTax = declaredTax ?? computedTaxTotal;
    const effWh =
      !declaredWithholding.isZero() || !docWithholdingCode
        ? declaredWithholding
        : computedWithholdingTotal;

    if (effTaxExcl && effTax) {
      computedPayable = effTaxExcl.add(effTax).subtract(effWh);
      if (declaredPayable) {
        payableDiff = computedPayable.subtract(declaredPayable).abs();
        if (!payableDiff.isZero()) {
          if (payableDiff.compare(reviewBandMoney) <= 0) {
            findings.push(
              createValidationFinding('VAL_ROUNDING_DIFF_WITHIN_BAND', {
                field: 'payableAmount',
                expectedValue: computedPayable.toFixed(),
                actualValue: declaredPayable.toFixed(),
                differenceAmount: payableDiff.toFixed(),
              }),
            );
          } else {
            findings.push(
              createValidationFinding('VAL_TOTAL_RECONCILIATION_MISMATCH', {
                field: 'payableAmount',
                expectedValue: computedPayable.toFixed(),
                actualValue: declaredPayable.toFixed(),
                differenceAmount: payableDiff.toFixed(),
              }),
            );
          }
        }
      }
    }
  }

  // 9. Dövizli Belge Kur, Hassasiyet (6 ondalık) ve SMMM Politikası Kontrolü (M-05)
  let normalizedRate: string | null = null;
  let tryEquivalentPayable: string | null = null;
  const rawExchangeRate = getEffectiveValue(fields, 'exchangeRate');
  const effRateDate =
    input.exchangeRateDate ?? getEffectiveValue(fields, 'exchangeRateDate') ?? issueDate;
  const effRateSource = input.exchangeRateSource ?? (rawExchangeRate ? 'DOCUMENT_DECLARED' : null);

  if (!isDespatch && currency !== 'TRY') {
    if (!rawExchangeRate) {
      findings.push(
        createValidationFinding('VAL_FX_RATE_MISSING', {
          field: 'exchangeRate',
          actualValue: null,
          metadata: { currency },
        }),
      );
    } else if (!isValidPositiveDecimalString(rawExchangeRate)) {
      findings.push(
        createValidationFinding('VAL_FX_RATE_INVALID', {
          field: 'exchangeRate',
          actualValue: rawExchangeRate,
        }),
      );
    } else {
      normalizedRate = normalizeRateString(rawExchangeRate);
      if (declaredPayable) {
        tryEquivalentPayable = declaredPayable.convertCurrency(normalizedRate, 'TRY').toFixed();
      }
      if (!input.smmmFxPolicyApproved) {
        findings.push(
          createValidationFinding('VAL_FX_POLICY_SMMM_CONFIRMATION_REQUIRED', {
            field: 'exchangeRate',
            actualValue: normalizedRate,
            metadata: {
              currency,
              exchangeRateSource: effRateSource,
              exchangeRateDate: effRateDate,
              tryEquivalentPayable,
            },
          }),
        );
      }
    }
  } else if (!isDespatch && declaredPayable) {
    tryEquivalentPayable = declaredPayable.toFixed();
  }

  // 10. Mükerrer belge bulguları
  for (const dup of input.duplicates ?? []) {
    if (dup.resolvedAsFalsePositive) {
      continue;
    }
    if (dup.blocking) {
      findings.push(
        createValidationFinding('VAL_DUPLICATE_EXACT_BLOCKING', {
          field: dup.matchKind === 'EXACT_ETTN_UUID' ? 'ettn' : 'documentNumber',
          metadata: {
            matchedDocumentId: dup.matchedDocumentId,
            matchKind: dup.matchKind,
            matchedFields: dup.matchedFields,
          },
        }),
      );
    } else {
      findings.push(
        createValidationFinding('VAL_DUPLICATE_POSSIBLE_WARNING', {
          field: 'documentNumber',
          metadata: {
            matchedDocumentId: dup.matchedDocumentId,
            matchKind: dup.matchKind,
            matchedFields: dup.matchedFields,
          },
        }),
      );
    }
  }

  // 11. Alan bazlı doğrulama durumlarını güncelle (kaynak/öneri/düzeltme korunarak)
  const updatedFieldStates: Record<string, DocumentFieldState> = {};
  for (const [name, state] of Object.entries(fields)) {
    const related = findings.filter((f) => f.field === name);
    const hasError = related.some((f) => f.severity === 'ERROR');
    const hasWarning = related.some((f) => f.severity === 'WARNING');
    updatedFieldStates[name] = {
      ...state,
      effectiveValue: state.userCorrectedValue ?? state.suggestedValue ?? state.sourceValue,
      validationStatus: hasError ? 'ERROR' : hasWarning ? 'WARNING' : 'VALID',
      ruleCodes: related.map((f) => f.code),
    };
  }

  const errorCount = findings.filter((f) => f.severity === 'ERROR').length;
  const warningCount = findings.filter((f) => f.severity === 'WARNING').length;
  const hasBlocking = findings.some((f) => f.blocking);

  let outcome: ValidationOutcome;
  if (hasBlocking || errorCount > 0) {
    outcome = 'FAILED';
  } else if (isDespatch) {
    outcome = 'CLASSIFIED_NO_ENTRY';
  } else if (warningCount > 0) {
    outcome = 'NEEDS_REVIEW';
  } else {
    outcome = 'PASSED';
  }

  const eligibleForJournalEntry = !isDespatch && outcome === 'PASSED';

  const reconciliation: ReconciliationSummary = {
    currency,
    computedLineExtensionTotal: computedLineExtTotal ? computedLineExtTotal.toFixed() : null,
    declaredLineExtensionTotal: declaredLineExt ? declaredLineExt.toFixed() : null,
    declaredAllowanceTotal: declaredAllowance.toFixed(),
    declaredChargeTotal: declaredCharge.toFixed(),
    computedTaxExclusiveAmount: computedTaxExcl ? computedTaxExcl.toFixed() : null,
    declaredTaxExclusiveAmount: declaredTaxExcl ? declaredTaxExcl.toFixed() : null,
    computedTaxAmount: computedTaxTotal ? computedTaxTotal.toFixed() : null,
    declaredTaxAmount: declaredTax ? declaredTax.toFixed() : null,
    computedWithholdingTaxAmount: computedWithholdingTotal.toFixed(),
    declaredWithholdingTaxAmount: declaredWithholding.toFixed(),
    computedPayableAmount: computedPayable ? computedPayable.toFixed() : null,
    declaredPayableAmount: declaredPayable ? declaredPayable.toFixed() : null,
    payableDifference: payableDiff ? payableDiff.toFixed() : null,
    autoPassTolerance: AUTO_PASS_TOLERANCE,
    humanReviewBand: HUMAN_REVIEW_ROUNDING_BAND,
    exchangeRate: normalizedRate,
    exchangeRateDate: currency !== 'TRY' ? effRateDate : null,
    exchangeRateSource: currency !== 'TRY' ? effRateSource : null,
    tryEquivalentPayable,
    smmmPolicyStatus: input.smmmFxPolicyApproved ? 'APPROVED' : 'PENDING_SMMM_APPROVAL',
  };

  return {
    rulesetVersion: VALIDATION_RULESET_VERSION,
    outcome,
    eligibleForJournalEntry,
    requiresHumanApproval: true,
    despatchMatchingScope: isDespatch ? 'DEFERRED_V2' : 'NOT_APPLICABLE',
    errorCount,
    warningCount,
    findings,
    reconciliation,
    updatedFieldStates,
  };
}
