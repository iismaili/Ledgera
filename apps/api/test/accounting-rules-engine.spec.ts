import { describe, expect, it } from 'vitest';
import { TDHP_TEMPLATE_VERSION } from '@ledgera/contracts';
import { parseAndValidateCoaImport } from '../src/accounting-rules/coa-importer.js';
import {
  evaluateAccountingRules,
  evaluateDryRunRule,
} from '../src/accounting-rules/rule-engine.js';
import { buildSmmmCatalogFixtures } from '../src/accounting-rules/scenario-catalog.js';
import { generateRuleSuggestionsFromCorrections } from '../src/accounting-rules/suggestion-generator.js';
import {
  buildInitialTenantChartFromTdhp,
  diffChartWithTdhpDefaults,
  suggestNextCounterpartyAccountCode,
  TDHP_DEFAULT_CATALOG,
} from '../src/accounting-rules/tdhp-defaults.js';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const COMPANY_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '44444444-4444-4444-8444-444444444444';
const NOW_ISO = '2026-12-20T12:00:00.000Z';

describe('FAZ-09: TDHP Defaults, CoA Importer, Rule Engine & Suggestions (Pure Domain)', () => {
  it('separates immutable TDHP defaults from tenant customizations and imported accounts', () => {
    const initial = buildInitialTenantChartFromTdhp(TENANT_ID, COMPANY_ID, USER_ID, NOW_ISO);
    expect(initial.length).toBe(TDHP_DEFAULT_CATALOG.length);

    // Tenant bir TDHP hesabını özelleştirir + yeni muavin hesap ekler + bir hesabı hedeften içe aktarır
    const mutated = initial.map((acc) =>
      acc.code === '770.01'
        ? { ...acc, name: 'Özelleştirilmiş Ofis Giderleri', isCustomized: true }
        : acc,
    );
    mutated.push({
      id: '99990001-0000-4000-8000-000000000001',
      tenantId: TENANT_ID,
      companyId: COMPANY_ID,
      code: '770.01.099',
      name: 'Özel Bulut Sunucu Giderleri',
      accountClass: 7,
      accountType: 'EXPENSE',
      parentCode: '770.01',
      level: 3,
      isPostable: true,
      isActive: true,
      validFromPeriodYm: '2026-01',
      validToPeriodYm: null,
      source: 'TENANT_CUSTOM',
      isCustomized: true,
      defaultTemplateVersion: null,
      defaultTemplateCode: null,
      currency: 'TRY',
      createdByUserId: USER_ID,
      updatedByUserId: USER_ID,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    });
    mutated.push({
      id: '99990001-0000-4000-8000-000000000002',
      tenantId: TENANT_ID,
      companyId: COMPANY_ID,
      code: '320.01.500',
      name: 'Zirve Aktarılan Sentetik Tedarikçi',
      accountClass: 3,
      accountType: 'LIABILITY',
      parentCode: '320.01',
      level: 3,
      isPostable: true,
      isActive: true,
      validFromPeriodYm: '2026-01',
      validToPeriodYm: null,
      source: 'IMPORTED_TARGET_PROGRAM',
      isCustomized: true,
      defaultTemplateVersion: null,
      defaultTemplateCode: null,
      currency: 'TRY',
      createdByUserId: USER_ID,
      updatedByUserId: USER_ID,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    });

    const diff = diffChartWithTdhpDefaults(mutated);
    expect(diff.templateVersion).toBe(TDHP_TEMPLATE_VERSION);
    expect(diff.tdhpCustomizedCount).toBe(1);
    expect(diff.tenantCustomOnlyCount).toBe(1);
    expect(diff.importedFromTargetProgramCount).toBe(1);
    expect(diff.tdhpDefaultUnmodifiedCount).toBe(TDHP_DEFAULT_CATALOG.length - 1);
    expect(diff.missingTdhpCoreCodes).toEqual([]);
  });

  it('validates target-program CoA CSV import, blocks formula injection, duplicates, and missing parents', () => {
    const existing = buildInitialTenantChartFromTdhp(TENANT_ID, COMPANY_ID, USER_ID, NOW_ISO);

    const validCsv = [
      'hesap_kodu;hesap_adi;aktif;calisir',
      '770.01.001;Kırtasiye ve Kağıt Giderleri;evet;evet',
      '320.01.010;Sentetik İçe Aktarılan Tedarikçi Ltd.;1;1',
      '770.01;Güncellenmiş Ofis ve İdari Giderler;evet;evet',
    ].join('\n');

    const okPreview = parseAndValidateCoaImport(
      {
        sourceProgramLabel: 'HEDEF_PROGRAM_TEST',
        csvContent: validCsv,
        dryRun: true,
        defaultValidFromPeriodYm: '2026-01',
      },
      existing,
    );
    expect(okPreview.errorCount).toBe(0);
    expect(okPreview.validRowCount).toBe(3);
    expect(okPreview.createCount).toBe(2);
    expect(okPreview.updateCount).toBe(1);
    expect(okPreview.applied).toBe(false);

    // Negatif test: formül enjeksiyonu, mükerrer kod ve eksik üst hesap aynı dosyada yakalanmalı
    const maliciousCsv = [
      'hesap_kodu;hesap_adi;aktif;calisir',
      '770.01.002;=CMD("calc");evet;evet',
      '770.01.003;Normal Hesap;evet;evet',
      '770.01.003;Mükerrer Kod;evet;evet',
      '770.99.001;Üst Hesabı Olmayan Alt Hesap;evet;evet',
    ].join('\n');

    const badPreview = parseAndValidateCoaImport(
      {
        sourceProgramLabel: 'HEDEF_PROGRAM_TEST',
        csvContent: maliciousCsv,
        dryRun: false,
        defaultValidFromPeriodYm: '2026-01',
      },
      existing,
    );
    expect(badPreview.errorCount).toBe(3);
    expect(badPreview.validRowCount).toBe(0);
    const codes = badPreview.errors.map((e) => e.code);
    expect(codes).toContain('COA_IMPORT_FORMULA_INJECTION_BLOCKED');
    expect(codes).toContain('COA_IMPORT_DUPLICATE_CODE_IN_FILE');
    expect(codes).toContain('COA_IMPORT_PARENT_NOT_FOUND');
  });

  it('rejects inactive, non-postable, out-of-period, and out-of-effective-date rules deterministically', () => {
    const fixtures = buildSmmmCatalogFixtures();
    // 770.01'i pasif yap ve dönem kısıtlı hesap ekle
    const chart = fixtures.chartOfAccounts.map((a) =>
      a.code === '770.01' ? { ...a, isActive: false } : a,
    );

    const resInactive = evaluateAccountingRules({
      document: {
        documentNumber: 'INACT-01',
        issueDate: '2026-12-15',
        documentCategory: 'PURCHASE_INVOICE',
        invoiceDirection: 'PURCHASE',
        paymentMethod: 'CREDIT_ACCOUNT',
        counterpartyTaxNumber: '1234567890',
        counterpartyName: 'Sentetik Ofis Tedarik A.Ş.',
        currency: 'TRY',
        payableAmount: '1200.00',
        lines: [
          {
            lineNumber: 1,
            description: 'Kırtasiye',
            quantity: '1',
            lineExtensionAmount: '1000.00',
            vatRate: '20',
            vatAmount: '200.00',
            withholdingAmount: '0.00',
          },
        ],
        llmSuggestions: [
          {
            lineNumber: 1,
            suggestedAccountCode: '770', // grup hesap (non-postable)
            confidence: '0.8500',
            explanationTr: 'Grup hesap önerisi test',
            modelId: 'mock-llm',
            promptVersion: 'v1',
            autoApplied: false,
          },
        ],
      },
      chartOfAccounts: chart,
      rules: fixtures.rules,
      counterparties: fixtures.counterparties,
      itemCards: fixtures.itemCards,
      settings: fixtures.settings,
    });

    expect(resInactive.outcome).toBe('MANUAL_SELECTION_REQUIRED');
    expect(resInactive.lines[0]?.primaryAccountCode).toBeNull();
    expect(resInactive.warnings.map((w) => w.code)).toContain('ACCOUNT_INACTIVE');
    expect(resInactive.warnings.map((w) => w.code)).toContain('LLM_SUGGESTED_ACCOUNT_INVALID');
    expect(resInactive.advisoryLlmSuggestions[0]?.autoApplied).toBe(false);
    expect(resInactive.advisoryLlmSuggestions[0]?.accountUsableForPeriod).toBe(false);

    // Kural geçerlilik tarihi dışındaki belgeye kural uygulanmamalı
    const resOutOfDate = evaluateAccountingRules({
      document: {
        documentNumber: 'OLD-2025-01',
        issueDate: '2025-12-31',
        fiscalPeriodYm: '2025-12',
        documentCategory: 'PURCHASE_INVOICE',
        invoiceDirection: 'PURCHASE',
        paymentMethod: 'CREDIT_ACCOUNT',
        counterpartyTaxNumber: '1234567890',
        counterpartyName: 'Sentetik Ofis Tedarik A.Ş.',
        currency: 'TRY',
        payableAmount: '1200.00',
        lines: [
          {
            lineNumber: 1,
            description: 'Kırtasiye',
            quantity: '1',
            lineExtensionAmount: '1000.00',
            vatRate: '20',
            vatAmount: '200.00',
            withholdingAmount: '0.00',
          },
        ],
        llmSuggestions: [],
      },
      chartOfAccounts: fixtures.chartOfAccounts,
      rules: fixtures.rules,
      counterparties: fixtures.counterparties,
      itemCards: fixtures.itemCards,
      settings: fixtures.settings,
    });
    expect(resOutOfDate.outcome).toBe('MANUAL_SELECTION_REQUIRED');
    expect(resOutOfDate.lines[0]?.appliedRuleId).toBeNull();
    expect(resOutOfDate.warnings.map((w) => w.code)).toContain('ACCOUNT_OUT_OF_FISCAL_PERIOD');
  });

  it('detects item card unit & VAT mismatches and generates counterparty codes per company strategy', () => {
    const fixtures = buildSmmmCatalogFixtures();

    const mismatchRes = evaluateAccountingRules({
      document: {
        documentNumber: 'ITEM-MISMATCH-01',
        issueDate: '2026-12-15',
        documentCategory: 'PURCHASE_INVOICE',
        invoiceDirection: 'PURCHASE',
        paymentMethod: 'CREDIT_ACCOUNT',
        counterpartyTaxNumber: '2222222222',
        counterpartyName: 'Sentetik Toptan Gıda ve Mal Ltd.',
        currency: 'TRY',
        payableAmount: '1200.00',
        lines: [
          {
            lineNumber: 1,
            itemCode: 'STK-MAL-001',
            description: 'Ticari Sarf Malzemesi Paketi',
            unitCode: 'KGM', // kartta C62
            quantity: '1',
            lineExtensionAmount: '1000.00',
            vatRate: '20', // kartta 10
            vatAmount: '200.00',
            withholdingAmount: '0.00',
          },
        ],
        llmSuggestions: [],
      },
      chartOfAccounts: fixtures.chartOfAccounts,
      rules: fixtures.rules,
      counterparties: fixtures.counterparties,
      itemCards: fixtures.itemCards,
      settings: fixtures.settings,
    });

    expect(mismatchRes.lines[0]?.itemMatch.matched).toBe(true);
    expect(mismatchRes.lines[0]?.itemMatch.unitMismatch).toBe(true);
    expect(mismatchRes.lines[0]?.itemMatch.vatRateMismatch).toBe(true);
    expect(mismatchRes.warnings.map((w) => w.code)).toContain('ITEM_UNIT_MISMATCH');
    expect(mismatchRes.warnings.map((w) => w.code)).toContain('ITEM_VAT_RATE_MISMATCH');

    // Cari kodu stratejisi: SEQUENTIAL_NUMERIC vs TAX_NUMBER_SUFFIX
    const seqSuggestion = suggestNextCounterpartyAccountCode({
      role: 'SUPPLIER',
      taxNumber: '7777778888',
      settings: fixtures.settings,
      existingCounterparties: fixtures.counterparties,
      existingChartAccounts: fixtures.chartOfAccounts,
    });
    expect(seqSuggestion.suggestedAccountCode).toBe('320.01.003');

    const taxSuffixSuggestion = suggestNextCounterpartyAccountCode({
      role: 'SUPPLIER',
      taxNumber: '7777778888',
      settings: {
        ...fixtures.settings,
        counterpartyCodeStrategy: 'TAX_NUMBER_SUFFIX',
        counterpartyCodeDigits: 4,
      },
      existingCounterparties: fixtures.counterparties,
      existingChartAccounts: fixtures.chartOfAccounts,
    });
    expect(taxSuffixSuggestion.suggestedAccountCode).toBe('320.01.8888');
  });

  it('previews candidate rule impact via dry-run without persisting and generates non-auto rule suggestions', () => {
    const fixtures = buildSmmmCatalogFixtures();
    const dryRun = evaluateDryRunRule({
      candidateRule: {
        versionId: 'dry-ver-1',
        ruleId: 'dry-rule-1',
        versionNumber: 1,
        status: 'DRAFT',
        name: 'Yazılım Giderleri -> 770.02',
        description: 'Dry-run test kuralı',
        ruleType: 'DESCRIPTION_ACCOUNT',
        priority: 30,
        effectiveFrom: '2026-01-01',
        effectiveTo: null,
        conditions: {
          invoiceDirections: ['PURCHASE'],
          descriptionKeywords: ['bulut', 'lisans'],
          descriptionMatchMode: 'ANY',
        },
        actions: {
          primaryAccountCode: '770.02',
          requireManualReview: false,
        },
        changeReason: 'Dry-run önizleme',
        smmmSignoffStatus: 'PENDING_SMMM_APPROVAL',
        createdByUserId: USER_ID,
        createdAt: NOW_ISO,
        approvedByUserId: null,
        approvedAt: null,
        approvalNote: null,
      },
      existingPublishedRules: fixtures.rules,
      sampleDocuments: [
        {
          documentNumber: 'DRY-001',
          issueDate: '2026-12-18',
          documentCategory: 'PURCHASE_INVOICE',
          invoiceDirection: 'PURCHASE',
          paymentMethod: 'CREDIT_ACCOUNT',
          counterpartyTaxNumber: '1234567890',
          counterpartyName: 'Sentetik Ofis Tedarik A.Ş.',
          currency: 'TRY',
          payableAmount: '1200.00',
          lines: [
            {
              lineNumber: 1,
              description: 'Aylık Bulut Lisans Bedeli',
              quantity: '1',
              lineExtensionAmount: '1000.00',
              vatRate: '20',
              vatAmount: '200.00',
              withholdingAmount: '0.00',
            },
          ],
          llmSuggestions: [],
        },
      ],
      chartOfAccounts: fixtures.chartOfAccounts,
      counterparties: fixtures.counterparties,
      itemCards: fixtures.itemCards,
      settings: fixtures.settings,
    });

    expect(dryRun.persisted).toBe(false);
    expect(dryRun.impactedDocumentCount).toBe(1);
    expect(dryRun.diffs[0]?.lineChanges[0]).toEqual({
      lineNumber: 1,
      beforePrimaryAccountCode: '770.01',
      afterPrimaryAccountCode: '770.02',
      beforeVatAccountCode: '191.20',
      afterVatAccountCode: '191.20',
    });

    // Onaylı kullanıcı düzeltmelerinden kural önerisi (asla otomatik kural değil)
    const suggestions = generateRuleSuggestionsFromCorrections({
      tenantId: TENANT_ID,
      companyId: COMPANY_ID,
      minOccurrences: 2,
      nowIso: NOW_ISO,
      corrections: [
        {
          id: 'c1',
          tenantId: TENANT_ID,
          companyId: COMPANY_ID,
          documentId: 'doc-1',
          lineNumber: 1,
          documentCategory: 'PURCHASE_INVOICE',
          invoiceDirection: 'PURCHASE',
          supplierTaxNumber: '5555555555',
          descriptionSample: 'Kargo Dağıtım Bedeli',
          selectedAccountCode: '760.01',
          previousAccountCode: '770.01',
          vatRate: '20',
          lineAmount: '450.00',
          reason: 'Kargo pazarlama dağıtım gideridir',
          approvedByUserId: USER_ID,
          createdAt: NOW_ISO,
        },
        {
          id: 'c2',
          tenantId: TENANT_ID,
          companyId: COMPANY_ID,
          documentId: 'doc-2',
          lineNumber: 1,
          documentCategory: 'PURCHASE_INVOICE',
          invoiceDirection: 'PURCHASE',
          supplierTaxNumber: '5555555555',
          descriptionSample: 'Hızlı Kargo Gönderisi',
          selectedAccountCode: '760.01',
          previousAccountCode: '770.01',
          vatRate: '20',
          lineAmount: '320.00',
          reason: 'Kargo pazarlama dağıtım gideridir',
          approvedByUserId: USER_ID,
          createdAt: NOW_ISO,
        },
      ],
    });

    expect(suggestions.length).toBe(1);
    expect(suggestions[0]?.autoCreatedRule).toBe(false);
    expect(suggestions[0]?.status).toBe('PENDING_REVIEW');
    expect(suggestions[0]?.suggestedRuleType).toBe('SUPPLIER_ACCOUNT');
    expect(suggestions[0]?.suggestedActions.primaryAccountCode).toBe('760.01');
    expect(suggestions[0]?.evidenceCount).toBe(2);
  });
});
