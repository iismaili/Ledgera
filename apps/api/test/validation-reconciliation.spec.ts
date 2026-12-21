import { describe, expect, it } from 'vitest';
import type { DocumentFieldState, InvoiceLineInput } from '@ledgera/contracts';
import { Money, multiplyDecimalsToMoney } from '@ledgera/money';
import {
  evaluateDeterministicValidation,
  listValidationRuleCatalog,
  GIB_WITHHOLDING_CODES,
  computeTurkishIban,
  computeTurkishTckn,
  computeTurkishVknCheckDigit,
  isValidDocumentNumber,
  isValidEttnUuid,
  isValidIban,
  isValidTaxNumber,
  isValidTurkishTckn,
  isValidTurkishVkn,
  parseValidIsoDate,
} from '../src/validation/index.js';

/** Deterministik tohumlu PRNG (harici bağımlılık eklemeden tekrarlanabilir property-based testler) */
function createSeededRng(seed: number) {
  let state = seed >>> 0;
  return {
    nextInt(min: number, max: number): number {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      return min + (state % (max - min + 1));
    },
    pick<T>(items: readonly T[]): T {
      return items[this.nextInt(0, items.length - 1)]!;
    },
  };
}

function makeFieldState(
  fieldName: string,
  value: string | null,
  overrides: Partial<DocumentFieldState> = {},
): DocumentFieldState {
  return {
    fieldName,
    sourceValue: value,
    sourceConfidence: '1.0000',
    sourceExtractor: 'ubl_tr_xml_parser',
    sourceTier: 1,
    sourceLocation: { page: null, bbox: null, xpath: `/Invoice/${fieldName}`, rawTextRef: null },
    ocrCandidates: [],
    hasOcrConflict: false,
    suggestedValue: null,
    suggestionReasonCode: null,
    userCorrectedValue: null,
    correctedByUserId: null,
    correctedAt: null,
    correctionReason: null,
    conflictResolved: false,
    effectiveValue: value,
    validationStatus: 'VALID',
    ruleCodes: [],
    ...overrides,
  };
}

function makeBaseInvoiceFields(
  overrides: Record<string, string | null> = {},
): Record<string, DocumentFieldState> {
  const defaults: Record<string, string | null> = {
    documentNumber: 'LDG2026000000001',
    ettn: 'aaaaaaaa-1111-4222-8333-000000000001',
    issueDate: '2026-12-15',
    supplierTaxNumber: '1234567890',
    buyerTaxNumber: '1000000018',
    currency: 'TRY',
    taxExclusiveAmount: '1000.00',
    taxAmount: '200.00',
    payableAmount: '1200.00',
    vatRate: '20',
    ...overrides,
  };
  const states: Record<string, DocumentFieldState> = {};
  for (const [k, v] of Object.entries(defaults)) {
    states[k] = makeFieldState(k, v);
  }
  return states;
}

describe('FAZ-08: Deterministik Alan, Resmî Kod ve Finansal Mutabakat Motoru', () => {
  it('exposes versioned validation rule catalog with Turkish explanations and remediation', () => {
    const catalog = listValidationRuleCatalog();
    expect(catalog.rulesetVersion).toBe('2026.12.1');
    expect(catalog.rules.length).toBeGreaterThanOrEqual(25);
    const ids = new Set(catalog.rules.map((r) => r.ruleId));
    expect(ids.size).toBe(catalog.rules.length);
    for (const rule of catalog.rules) {
      expect(rule.ruleId).toMatch(/^VR-[A-Z]+-\d{3}$/);
      expect(rule.messageTr.length).toBeGreaterThan(10);
      expect(rule.remediationTr.length).toBeGreaterThan(10);
    }
  });

  it('validates VKN, TCKN, IBAN, ETTN, document number and real calendar dates strictly', () => {
    expect(isValidTurkishVkn('1234567890')).toBe(true);
    expect(isValidTurkishVkn('1000000018')).toBe(true);
    expect(isValidTurkishVkn('1111111111')).toBe(false);
    expect(isValidTurkishVkn('123456789')).toBe(false);

    const syntheticTckn = computeTurkishTckn('100000001');
    expect(isValidTurkishTckn(syntheticTckn)).toBe(true);
    expect(isValidTurkishTckn('00000000000')).toBe(false);
    expect(
      isValidTurkishTckn(`${syntheticTckn.slice(0, 10)}${(Number(syntheticTckn[10]) + 1) % 10}`),
    ).toBe(false);

    expect(isValidTaxNumber('1234567890')).toEqual({ valid: true, kind: 'VKN' });
    expect(isValidTaxNumber(syntheticTckn)).toEqual({ valid: true, kind: 'TCKN' });
    expect(isValidTaxNumber('9999999999')).toEqual({ valid: false, kind: 'INVALID' });

    const validIban = computeTurkishIban('0006100519786457841326');
    expect(validIban).toBe('TR330006100519786457841326');
    expect(isValidIban(validIban)).toBe(true);
    expect(isValidIban('TR33 0006 1005 1978 6457 8413 26')).toBe(true);
    expect(isValidIban('TR340006100519786457841326')).toBe(false);
    expect(isValidIban('TR33000610051978645784132')).toBe(false);

    expect(isValidEttnUuid('aaaaaaaa-1111-4222-8333-000000000001')).toBe(true);
    expect(isValidEttnUuid('not-a-uuid')).toBe(false);

    expect(isValidDocumentNumber('LDG2026000000001', { requireGib16Format: true })).toBe(true);
    expect(isValidDocumentNumber('FAT-2026-01', { requireGib16Format: true })).toBe(false);
    expect(isValidDocumentNumber('FAT-2026-01', { requireGib16Format: false })).toBe(true);

    expect(parseValidIsoDate('2024-02-29')?.valid).toBe(true);
    expect(parseValidIsoDate('2026-02-29')).toBeNull();
    expect(parseValidIsoDate('2026-02-30')).toBeNull();
    expect(parseValidIsoDate('2026-13-01')).toBeNull();
  });

  it('enforces zero silent rounding: 0.00 passes, ±0.01 requires human review, >0.01 blocks', () => {
    const exact = evaluateDeterministicValidation({
      documentCategory: 'PURCHASE_INVOICE',
      isUblXml: true,
      referenceTodayIso: '2026-12-20',
      activeFiscalPeriodYm: '2026-12',
      fieldStates: makeBaseInvoiceFields(),
    });
    expect(exact.outcome).toBe('PASSED');
    expect(exact.eligibleForJournalEntry).toBe(true);
    expect(exact.reconciliation.payableDifference).toBe('0.00');

    // ±0.01 kuruş farkı sessizce kabul EDİLMEZ; inceleme uyarısına düşer
    const oneKurus = evaluateDeterministicValidation({
      documentCategory: 'PURCHASE_INVOICE',
      isUblXml: true,
      referenceTodayIso: '2026-12-20',
      activeFiscalPeriodYm: '2026-12',
      fieldStates: makeBaseInvoiceFields({ payableAmount: '1200.01' }),
    });
    expect(oneKurus.outcome).toBe('NEEDS_REVIEW');
    expect(oneKurus.eligibleForJournalEntry).toBe(false);
    expect(oneKurus.findings.some((f) => f.code === 'VAL_ROUNDING_DIFF_WITHIN_BAND')).toBe(true);

    // 0.02 kuruş sapma bloklayıcı hatadır
    const twoKurus = evaluateDeterministicValidation({
      documentCategory: 'PURCHASE_INVOICE',
      isUblXml: true,
      referenceTodayIso: '2026-12-20',
      activeFiscalPeriodYm: '2026-12',
      fieldStates: makeBaseInvoiceFields({ payableAmount: '1200.02' }),
    });
    expect(twoKurus.outcome).toBe('FAILED');
    expect(twoKurus.eligibleForJournalEntry).toBe(false);
    expect(twoKurus.findings.some((f) => f.code === 'VAL_TOTAL_RECONCILIATION_MISMATCH')).toBe(
      true,
    );
  });

  it('validates withholding (tevkifat), exemption (istisna), foreign currency (FX) and period mismatch', () => {
    // 1. Tevkifatlı fatura (602 -> 9/10)
    const whOk = evaluateDeterministicValidation({
      documentCategory: 'PURCHASE_INVOICE',
      isUblXml: true,
      referenceTodayIso: '2026-12-20',
      activeFiscalPeriodYm: '2026-12',
      fieldStates: makeBaseInvoiceFields({
        taxExclusiveAmount: '1000.00',
        taxAmount: '200.00',
        withholdingCode: '602',
        withholdingTaxAmount: '180.00',
        payableAmount: '1020.00',
      }),
    });
    expect(whOk.outcome).toBe('PASSED');
    expect(whOk.reconciliation.computedWithholdingTaxAmount).toBe('180.00');

    // Geçersiz tevkifat kodu reddedilir
    const whBad = evaluateDeterministicValidation({
      documentCategory: 'PURCHASE_INVOICE',
      isUblXml: true,
      referenceTodayIso: '2026-12-20',
      activeFiscalPeriodYm: '2026-12',
      fieldStates: makeBaseInvoiceFields({
        withholdingCode: '999',
        withholdingTaxAmount: '180.00',
        payableAmount: '1020.00',
      }),
    });
    expect(whBad.outcome).toBe('FAILED');
    expect(whBad.findings.some((f) => f.code === 'VAL_INVALID_WITHHOLDING_CODE')).toBe(true);

    // 2. KDV İstisnası (%0 + 301 geçerli; istisna kodsuz %0 uyarır)
    const exOk = evaluateDeterministicValidation({
      documentCategory: 'SALES_INVOICE',
      isUblXml: true,
      referenceTodayIso: '2026-12-20',
      activeFiscalPeriodYm: '2026-12',
      fieldStates: makeBaseInvoiceFields({
        vatRate: '0',
        exemptionCode: '301',
        taxExclusiveAmount: '500.00',
        taxAmount: '0.00',
        payableAmount: '500.00',
      }),
    });
    expect(exOk.outcome).toBe('PASSED');

    const exMissingCode = evaluateDeterministicValidation({
      documentCategory: 'SALES_INVOICE',
      isUblXml: true,
      referenceTodayIso: '2026-12-20',
      activeFiscalPeriodYm: '2026-12',
      fieldStates: makeBaseInvoiceFields({
        vatRate: '0',
        taxExclusiveAmount: '500.00',
        taxAmount: '0.00',
        payableAmount: '500.00',
      }),
    });
    expect(exMissingCode.outcome).toBe('NEEDS_REVIEW');
    expect(exMissingCode.findings.some((f) => f.code === 'VAL_VAT_EXEMPTION_CODE_REQUIRED')).toBe(
      true,
    );

    // 3. Dövizli belge (USD): kur eksik -> FAILED; kur var + SMMM onayı yok -> NEEDS_REVIEW; onaylı -> PASSED
    const fxNoRate = evaluateDeterministicValidation({
      documentCategory: 'PURCHASE_INVOICE',
      isUblXml: true,
      referenceTodayIso: '2026-12-20',
      activeFiscalPeriodYm: '2026-12',
      fieldStates: makeBaseInvoiceFields({ currency: 'USD' }),
    });
    expect(fxNoRate.outcome).toBe('FAILED');
    expect(fxNoRate.findings.some((f) => f.code === 'VAL_FX_RATE_MISSING')).toBe(true);

    const fxWithRatePending = evaluateDeterministicValidation({
      documentCategory: 'PURCHASE_INVOICE',
      isUblXml: true,
      referenceTodayIso: '2026-12-20',
      activeFiscalPeriodYm: '2026-12',
      fieldStates: makeBaseInvoiceFields({ currency: 'USD', exchangeRate: '35.125000' }),
      exchangeRateSource: 'DOCUMENT_DECLARED',
      smmmFxPolicyApproved: false,
    });
    expect(fxWithRatePending.outcome).toBe('NEEDS_REVIEW');
    expect(fxWithRatePending.reconciliation.exchangeRate).toBe('35.125000');
    expect(fxWithRatePending.reconciliation.tryEquivalentPayable).toBe('42150.00');
    expect(
      fxWithRatePending.findings.some((f) => f.code === 'VAL_FX_POLICY_SMMM_CONFIRMATION_REQUIRED'),
    ).toBe(true);

    const fxApproved = evaluateDeterministicValidation({
      documentCategory: 'PURCHASE_INVOICE',
      isUblXml: true,
      referenceTodayIso: '2026-12-20',
      activeFiscalPeriodYm: '2026-12',
      fieldStates: makeBaseInvoiceFields({ currency: 'USD', exchangeRate: '35.125000' }),
      exchangeRateSource: 'TCMB_PREVIOUS_BUSINESS_DAY_BUYING',
      smmmFxPolicyApproved: true,
    });
    expect(fxApproved.outcome).toBe('PASSED');
    expect(fxApproved.reconciliation.smmmPolicyStatus).toBe('APPROVED');

    // 4. Dönem / KDV beyan dönemi uyuşmazlığı -> uyarı (karar kullanıcıdadır)
    const priorPeriod = evaluateDeterministicValidation({
      documentCategory: 'PURCHASE_INVOICE',
      isUblXml: true,
      referenceTodayIso: '2026-12-20',
      activeFiscalPeriodYm: '2026-12',
      fieldStates: makeBaseInvoiceFields({ issueDate: '2026-11-28' }),
    });
    expect(priorPeriod.outcome).toBe('NEEDS_REVIEW');
    expect(priorPeriod.findings.some((f) => f.code === 'VAL_PERIOD_MISMATCH_PRIOR_PERIOD')).toBe(
      true,
    );

    const closedYear = evaluateDeterministicValidation({
      documentCategory: 'PURCHASE_INVOICE',
      isUblXml: true,
      referenceTodayIso: '2026-12-20',
      activeFiscalPeriodYm: '2026-12',
      fieldStates: makeBaseInvoiceFields({ issueDate: '2025-12-31' }),
    });
    expect(closedYear.findings.some((f) => f.code === 'VAL_PERIOD_CLOSED_FISCAL_YEAR')).toBe(true);

    // 5. İrsaliye (DESPATCH_ADVICE) tek başına fiş üretmez
    const despatch = evaluateDeterministicValidation({
      documentCategory: 'DESPATCH_ADVICE',
      isUblXml: true,
      referenceTodayIso: '2026-12-20',
      activeFiscalPeriodYm: '2026-12',
      fieldStates: {
        documentNumber: makeFieldState('documentNumber', 'LDG2026000000999'),
        ettn: makeFieldState('ettn', 'aaaaaaaa-1111-4222-8333-000000000999'),
        issueDate: makeFieldState('issueDate', '2026-12-18'),
      },
    });
    expect(despatch.outcome).toBe('CLASSIFIED_NO_ENTRY');
    expect(despatch.eligibleForJournalEntry).toBe(false);
    expect(despatch.despatchMatchingScope).toBe('DEFERRED_V2');
  });

  it('property-based: 150 seeded multi-line invoices with discounts, mixed VAT and withholding preserve exact reconciliation invariants', () => {
    const rng = createSeededRng(20261220);
    const vatChoices = ['0', '1', '10', '20'] as const;
    const whCodes = Object.keys(GIB_WITHHOLDING_CODES);

    for (let trial = 0; trial < 150; trial += 1) {
      const lineCount = rng.nextInt(1, 6);
      const lines: InvoiceLineInput[] = [];
      let totalLineExt = Money.zero('TRY');
      let totalVat = Money.zero('TRY');
      let totalWh = Money.zero('TRY');
      const useWithholding = trial % 4 === 0;
      const whCode = useWithholding ? rng.pick(whCodes) : undefined;
      const whDef = whCode ? GIB_WITHHOLDING_CODES[whCode] : undefined;

      for (let idx = 1; idx <= lineCount; idx += 1) {
        const qtyInt = rng.nextInt(1, 50);
        const qtyFrac = rng.nextInt(0, 99);
        const qtyStr = `${qtyInt}.${String(qtyFrac).padStart(2, '0')}`;
        const priceInt = rng.nextInt(1, 2500);
        const priceFrac = rng.nextInt(0, 9999);
        const priceStr = `${priceInt}.${String(priceFrac).padStart(4, '0')}`;
        const gross = multiplyDecimalsToMoney(qtyStr, priceStr, 'TRY');
        const discountPct = rng.nextInt(0, 15);
        const discount = gross.percentage(String(discountPct));
        const net = gross.subtract(discount);
        const vatRate = rng.pick(vatChoices);
        const vat = net.percentage(vatRate);
        const lineWh = whDef ? vat.fraction(whDef.numerator, whDef.denominator) : Money.zero('TRY');

        lines.push({
          lineNumber: idx,
          quantity: qtyStr,
          unitPrice: priceStr,
          discountAmount: discount.toFixed(),
          lineExtensionAmount: net.toFixed(),
          vatRate,
          vatAmount: vat.toFixed(),
          exemptionCode: vatRate === '0' ? '301' : undefined,
          withholdingCode: whCode,
          withholdingAmount: whCode ? lineWh.toFixed() : undefined,
        });
        totalLineExt = totalLineExt.add(net);
        totalVat = totalVat.add(vat);
        totalWh = totalWh.add(lineWh);
      }

      const payable = totalLineExt.add(totalVat).subtract(totalWh);
      const vknSupplier = computeTurkishVknCheckDigit(
        String(100000000 + rng.nextInt(0, 899999999)),
      );
      const vknBuyer = computeTurkishVknCheckDigit(String(100000000 + rng.nextInt(0, 899999999)));

      const baseFields = makeBaseInvoiceFields({
        supplierTaxNumber: vknSupplier,
        buyerTaxNumber: vknBuyer,
        lineExtensionAmount: totalLineExt.toFixed(),
        taxExclusiveAmount: totalLineExt.toFixed(),
        taxAmount: totalVat.toFixed(),
        withholdingCode: whCode ?? null,
        withholdingTaxAmount: totalWh.toFixed(),
        payableAmount: payable.toFixed(),
        vatRate: null,
      });

      // Invariant 1: Geçerli fatura her zaman PASSED + 0.00 fark + tekrarlanabilir (deterministik)
      const res1 = evaluateDeterministicValidation({
        documentCategory: 'PURCHASE_INVOICE',
        isUblXml: true,
        referenceTodayIso: '2026-12-20',
        activeFiscalPeriodYm: '2026-12',
        fieldStates: baseFields,
        lines,
      });
      const res2 = evaluateDeterministicValidation({
        documentCategory: 'PURCHASE_INVOICE',
        isUblXml: true,
        referenceTodayIso: '2026-12-20',
        activeFiscalPeriodYm: '2026-12',
        fieldStates: baseFields,
        lines,
      });
      expect(res1.outcome).toBe('PASSED');
      expect(res1.reconciliation.payableDifference).toBe('0.00');
      expect(res1).toEqual(res2);

      // Invariant 2: +0.01 kuruş farkı asla sessizce PASSED olamaz
      const plusOneCent = payable.add(Money.fromString('0.01', 'TRY'));
      const resOneCent = evaluateDeterministicValidation({
        documentCategory: 'PURCHASE_INVOICE',
        isUblXml: true,
        referenceTodayIso: '2026-12-20',
        activeFiscalPeriodYm: '2026-12',
        fieldStates: {
          ...baseFields,
          payableAmount: makeFieldState('payableAmount', plusOneCent.toFixed()),
        },
        lines,
      });
      expect(resOneCent.outcome).toBe('NEEDS_REVIEW');
      expect(resOneCent.eligibleForJournalEntry).toBe(false);

      // Invariant 3: +0.02 veya daha büyük sapma daima FAILED olur
      const deltaCents = rng.nextInt(2, 500);
      const corrupted = payable.add(Money.fromMinorUnits(BigInt(deltaCents), 'TRY'));
      const resCorrupted = evaluateDeterministicValidation({
        documentCategory: 'PURCHASE_INVOICE',
        isUblXml: true,
        referenceTodayIso: '2026-12-20',
        activeFiscalPeriodYm: '2026-12',
        fieldStates: {
          ...baseFields,
          payableAmount: makeFieldState('payableAmount', corrupted.toFixed()),
        },
        lines,
      });
      expect(resCorrupted.outcome).toBe('FAILED');
      expect(resCorrupted.eligibleForJournalEntry).toBe(false);
    }
  });

  it('property-based: 100 generated VKN, TCKN and TR IBAN values pass and reject single-digit tampering', () => {
    const rng = createSeededRng(424242);
    for (let i = 0; i < 100; i += 1) {
      const prefix9 = String(100000000 + rng.nextInt(0, 899999999));
      const vkn = computeTurkishVknCheckDigit(prefix9);
      expect(isValidTurkishVkn(vkn)).toBe(true);
      const tamperedVkn = `${vkn.slice(0, 9)}${(Number(vkn[9]) + 1) % 10}`;
      expect(isValidTurkishVkn(tamperedVkn)).toBe(false);

      const tckn = computeTurkishTckn(prefix9);
      expect(isValidTurkishTckn(tckn)).toBe(true);
      const tamperedTckn = `${tckn.slice(0, 10)}${(Number(tckn[10]) + 1) % 10}`;
      expect(isValidTurkishTckn(tamperedTckn)).toBe(false);

      const bban = `${prefix9}${String(1000000000000 + rng.nextInt(0, 899999999))}`.slice(0, 22);
      const iban = computeTurkishIban(bban);
      expect(isValidIban(iban)).toBe(true);
      const lastChar = Number(iban[25]);
      const tamperedIban = `${iban.slice(0, 25)}${(lastChar + 1) % 10}`;
      expect(isValidIban(tamperedIban)).toBe(false);
    }
  });

  it('handles monetary boundary values (0.005 half-up, 999999999.99, 100% discount)', () => {
    // 0.005 ROUND_HALF_UP -> 0.01 (0.05 * 10% = 0.005 -> 0.01)
    const halfUp = evaluateDeterministicValidation({
      documentCategory: 'PURCHASE_INVOICE',
      isUblXml: true,
      referenceTodayIso: '2026-12-20',
      activeFiscalPeriodYm: '2026-12',
      fieldStates: makeBaseInvoiceFields({
        taxExclusiveAmount: '0.05',
        vatRate: '10',
        taxAmount: '0.01',
        payableAmount: '0.06',
      }),
    });
    expect(halfUp.outcome).toBe('PASSED');

    // Büyük tutar: 999999999.99 + %20 KDV (200000000.00) = 1199999999.99
    const large = evaluateDeterministicValidation({
      documentCategory: 'PURCHASE_INVOICE',
      isUblXml: true,
      referenceTodayIso: '2026-12-20',
      activeFiscalPeriodYm: '2026-12',
      fieldStates: makeBaseInvoiceFields({
        taxExclusiveAmount: '999999999.99',
        vatRate: '20',
        taxAmount: '200000000.00',
        payableAmount: '1199999999.99',
      }),
    });
    expect(large.outcome).toBe('PASSED');

    // %100 iskonto (net 0.00)
    const fullDiscount = evaluateDeterministicValidation({
      documentCategory: 'PURCHASE_INVOICE',
      isUblXml: true,
      referenceTodayIso: '2026-12-20',
      activeFiscalPeriodYm: '2026-12',
      fieldStates: makeBaseInvoiceFields({
        lineExtensionAmount: '100.00',
        allowanceTotalAmount: '100.00',
        taxExclusiveAmount: '0.00',
        vatRate: '20',
        taxAmount: '0.00',
        payableAmount: '0.00',
      }),
    });
    expect(fullDiscount.outcome).toBe('PASSED');
  });
});
