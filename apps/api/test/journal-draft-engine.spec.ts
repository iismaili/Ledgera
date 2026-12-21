import { describe, expect, it } from 'vitest';
import {
  TDHP_TEMPLATE_VERSION,
  type AccountingRuleEvalDocumentInput,
  type AccountingRuleVersion,
  type ChartOfAccountsEntry,
  type CompanyAccountingSettings,
  type CounterpartyCard,
} from '@ledgera/contracts';
import { Money } from '@ledgera/money';
import { evaluateAccountingRules } from '../dist/accounting-rules/rule-engine.js';
import {
  buildInitialTenantChartFromTdhp,
  createDefaultCompanyAccountingSettings,
} from '../dist/accounting-rules/tdhp-defaults.js';
import {
  buildDraftFromEvaluation,
  evaluateJournalLinesBalance,
  recalculateEditedDraft,
} from '../dist/journal-drafts/draft-builder.js';
import {
  evaluateBulkApprovalPolicy,
  evaluateFinalizeExportGatePolicy,
  evaluateSingleApprovalPolicy,
} from '../dist/journal-drafts/draft-policy.js';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const COMPANY_ID = '33333333-3333-4333-8333-333333333331';
const USER_ID = '55555555-5555-4555-8555-555555555552';
const DOC_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const RULE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const RULE_VERSION_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const NOW_ISO = '2026-12-20T12:00:00.000Z';

function buildBaseContext(): {
  chart: ChartOfAccountsEntry[];
  settings: CompanyAccountingSettings;
  counterparties: CounterpartyCard[];
  rules: AccountingRuleVersion[];
} {
  const chart = buildInitialTenantChartFromTdhp(TENANT_ID, COMPANY_ID, USER_ID, NOW_ISO);
  chart.push({
    id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    tenantId: TENANT_ID,
    companyId: COMPANY_ID,
    code: '320.01.001',
    name: 'Sentetik Bulut A.Ş.',
    accountClass: 3,
    accountType: 'LIABILITY',
    parentCode: '320.01',
    level: 3,
    isPostable: true,
    isActive: true,
    validFromPeriodYm: '2026-01',
    validToPeriodYm: null,
    source: 'TENANT_CUSTOM',
    isCustomized: true,
    defaultTemplateVersion: TDHP_TEMPLATE_VERSION,
    defaultTemplateCode: null,
    currency: 'TRY',
    createdByUserId: USER_ID,
    updatedByUserId: USER_ID,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  });

  const settings = createDefaultCompanyAccountingSettings(TENANT_ID, COMPANY_ID, NOW_ISO);
  const counterparties: CounterpartyCard[] = [
    {
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      tenantId: TENANT_ID,
      companyId: COMPANY_ID,
      taxNumber: '4444444444',
      legalName: 'Sentetik Bulut A.Ş.',
      role: 'SUPPLIER',
      accountCode: '320.01.001',
      isActive: true,
      createdByUserId: USER_ID,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    },
  ];
  const rules: AccountingRuleVersion[] = [
    {
      versionId: RULE_VERSION_ID,
      ruleId: RULE_ID,
      versionNumber: 2,
      status: 'PUBLISHED',
      name: 'Sentetik Bulut Gider Kuralı',
      description: 'Bulut faturalarını 770.01 hesabına yönlendirir',
      ruleType: 'SUPPLIER_ACCOUNT',
      priority: 10,
      effectiveFrom: '2026-01-01',
      effectiveTo: null,
      conditions: {
        documentCategories: ['PURCHASE_INVOICE'],
        invoiceDirections: ['PURCHASE'],
        supplierTaxNumber: '4444444444',
        descriptionMatchMode: 'ANY',
      },
      actions: {
        primaryAccountCode: '770.01',
        requireManualReview: false,
      },
      changeReason: 'Test kuralı',
      smmmSignoffStatus: 'APPROVED',
      createdByUserId: USER_ID,
      createdAt: NOW_ISO,
      approvedByUserId: USER_ID,
      approvedAt: NOW_ISO,
      approvalNote: 'Onaylı',
    },
  ];

  return { chart, settings, counterparties, rules };
}

describe('FAZ-10: Journal Draft Engine, Decimal Invariants, Traceability & ADR-0001 Record Types', () => {
  it('enforces exact Decimal debit=credit invariant across property-based cent combinations', () => {
    // 0.10 + 0.20 == 0.30 klasik IEEE-754 float tuzağı
    const exact = evaluateJournalLinesBalance([
      { lineNumber: 1, debit: '0.10', credit: '0.00' },
      { lineNumber: 2, debit: '0.20', credit: '0.00' },
      { lineNumber: 3, debit: '0.00', credit: '0.30' },
    ]);
    expect(exact.balanced).toBe(true);
    expect(exact.totalDebit).toBe('0.30');
    expect(exact.totalCredit).toBe('0.30');
    expect(exact.difference).toBe('0.00');

    // 50 deterministik çok-satırlı property testi (kuruş hassasiyetinde eşitlik ve 0.01 bozulma testi)
    for (let seed = 1; seed <= 50; seed += 1) {
      const minor1 = BigInt(seed * 137 + 19);
      const minor2 = BigInt(seed * 293 + 7);
      const minor3 = BigInt(seed * 41 + 3);
      const total = minor1 + minor2 + minor3;

      const balanced = evaluateJournalLinesBalance([
        { lineNumber: 1, debit: Money.fromMinorUnits(minor1).toFixed(), credit: '0.00' },
        { lineNumber: 2, debit: Money.fromMinorUnits(minor2).toFixed(), credit: '0.00' },
        { lineNumber: 3, debit: Money.fromMinorUnits(minor3).toFixed(), credit: '0.00' },
        { lineNumber: 4, debit: '0.00', credit: Money.fromMinorUnits(total).toFixed() },
      ]);
      expect(balanced.balanced).toBe(true);
      expect(balanced.difference).toBe('0.00');

      const offByOneCent = evaluateJournalLinesBalance([
        { lineNumber: 1, debit: Money.fromMinorUnits(minor1).toFixed(), credit: '0.00' },
        { lineNumber: 2, debit: Money.fromMinorUnits(minor2).toFixed(), credit: '0.00' },
        { lineNumber: 3, debit: Money.fromMinorUnits(minor3).toFixed(), credit: '0.00' },
        { lineNumber: 4, debit: '0.00', credit: Money.fromMinorUnits(total - 1n).toFixed() },
      ]);
      expect(offByOneCent.balanced).toBe(false);
      expect(offByOneCent.difference).toBe('0.01');
    }

    // Negatif, çift taraflı ve sıfır satırlar reddedilir
    expect(
      evaluateJournalLinesBalance([
        { lineNumber: 1, debit: '-10.00', credit: '0.00' },
        { lineNumber: 2, debit: '0.00', credit: '-10.00' },
      ]).balanced,
    ).toBe(false);
    expect(
      evaluateJournalLinesBalance([
        { lineNumber: 1, debit: '10.00', credit: '10.00' },
        { lineNumber: 2, debit: '0.00', credit: '0.00' },
      ]).balanced,
    ).toBe(false);
  });

  it('builds balanced JOURNAL_ENTRY draft linking every line to source document field and applied rule version', () => {
    const { chart, settings, counterparties, rules } = buildBaseContext();
    const docInput: AccountingRuleEvalDocumentInput = {
      documentId: DOC_ID,
      documentNumber: 'SYN2026000010',
      issueDate: '2026-12-18',
      documentCategory: 'PURCHASE_INVOICE',
      invoiceDirection: 'PURCHASE',
      paymentMethod: 'CREDIT_ACCOUNT',
      counterpartyTaxNumber: '4444444444',
      counterpartyName: 'Sentetik Bulut A.Ş.',
      currency: 'TRY',
      payableAmount: '1200.00',
      lines: [
        {
          lineNumber: 1,
          description: 'Sunucu kiralama',
          quantity: '1',
          lineExtensionAmount: '1000.00',
          vatRate: '20',
          vatAmount: '200.00',
          withholdingAmount: '0.00',
        },
      ],
      llmSuggestions: [],
    };

    const evaluation = evaluateAccountingRules({
      document: docInput,
      chartOfAccounts: chart,
      rules,
      counterparties,
      itemCards: [],
      settings,
    });

    const draft = buildDraftFromEvaluation({
      tenantId: TENANT_ID,
      companyId: COMPANY_ID,
      documentId: DOC_ID,
      recordType: 'JOURNAL_ENTRY',
      idempotencyKey: 'idem-engine-001',
      documentInput: docInput,
      evaluation,
      chartOfAccounts: chart,
      overallConfidence: '0.9900',
      reconciliationOutcome: 'PASSED',
      reconciliationDifference: '0.00',
      regulatoryNotes: [],
      actorUserId: USER_ID,
      actorRole: 'ACCOUNTANT',
      correlationId: 'corr-engine-001',
      nowIso: NOW_ISO,
    });

    expect(draft.recordType).toBe('JOURNAL_ENTRY');
    expect(draft.isBalanced).toBe(true);
    expect(draft.totalDebit).toBe('1200.00');
    expect(draft.totalCredit).toBe('1200.00');
    expect(draft.lines).toHaveLength(3);
    expect(draft.reviewFlags).toHaveLength(0);
    expect(draft.status).toBe('DRAFT');

    const expenseLine = draft.lines[0]!;
    expect(expenseLine.accountCode).toBe('770.01');
    expect(expenseLine.sourceDocumentId).toBe(DOC_ID);
    expect(expenseLine.sourceDocumentLineNumber).toBe(1);
    expect(expenseLine.sourceField).toBe('lines[1].lineExtensionAmount');
    expect(expenseLine.appliedRuleId).toBe(RULE_ID);
    expect(expenseLine.appliedRuleVersionId).toBe(RULE_VERSION_ID);
    expect(expenseLine.appliedRuleVersionNumber).toBe(2);

    const vatLine = draft.lines[1]!;
    expect(vatLine.sourceField).toBe('lines[1].vatAmount');

    const cpLine = draft.lines[2]!;
    expect(cpLine.accountCode).toBe('320.01.001');
    expect(cpLine.sourceField).toBe('payableAmount');
    expect(cpLine.mappingSource).toBe('COUNTERPARTY_CARD');

    // Toplu onay politikasından geçer, ancak onaylanmadan export kapısından geçemez!
    expect(evaluateBulkApprovalPolicy(draft).allowed).toBe(true);
    expect(evaluateFinalizeExportGatePolicy(draft).allowed).toBe(false);
    expect(evaluateFinalizeExportGatePolicy(draft).reasonCode).toBe(
      'EXPORT_GATE_HUMAN_APPROVAL_REQUIRED',
    );
  });

  it('flags low confidence, missing account, reconciliation diff and regulatory decisions; blocks unsafe approval', () => {
    const { chart, settings } = buildBaseContext();
    const docInput: AccountingRuleEvalDocumentInput = {
      documentId: DOC_ID,
      documentNumber: 'SYN2026TEV001',
      issueDate: '2026-12-18',
      documentCategory: 'PURCHASE_INVOICE',
      invoiceDirection: 'PURCHASE',
      paymentMethod: 'CREDIT_ACCOUNT',
      counterpartyTaxNumber: '9876543210',
      counterpartyName: 'Eşleşmeyen Sentetik Tedarikçi',
      currency: 'USD',
      payableAmount: '1100.00',
      lines: [
        {
          lineNumber: 1,
          description: 'Özel danışmanlık hizmeti',
          quantity: '1',
          lineExtensionAmount: '1000.00',
          vatRate: '20',
          vatAmount: '200.00',
          withholdingAmount: '100.00',
          withholdingCode: '601',
        },
      ],
      llmSuggestions: [],
    };

    const evaluation = evaluateAccountingRules({
      document: docInput,
      chartOfAccounts: chart,
      rules: [],
      counterparties: [],
      itemCards: [],
      settings,
    });

    const draft = buildDraftFromEvaluation({
      tenantId: TENANT_ID,
      companyId: COMPANY_ID,
      documentId: DOC_ID,
      recordType: 'JOURNAL_ENTRY',
      idempotencyKey: null,
      documentInput: docInput,
      evaluation,
      chartOfAccounts: chart,
      overallConfidence: '0.7800',
      reconciliationOutcome: 'NEEDS_REVIEW',
      reconciliationDifference: '0.00',
      regulatoryNotes: ['Tevkifat beyan kontrolü zorunlu'],
      actorUserId: USER_ID,
      actorRole: 'ACCOUNTANT',
      correlationId: 'corr-engine-002',
      nowIso: NOW_ISO,
    });

    const flagCodes = draft.reviewFlags.map((f) => f.code);
    expect(flagCodes).toContain('LOW_CONFIDENCE');
    expect(flagCodes).toContain('MISSING_ACCOUNT');
    expect(flagCodes).toContain('REGULATORY_DECISION_REQUIRED');

    // Eksik hesap olduğu için hem tekil hem toplu onay engellenir
    expect(
      evaluateSingleApprovalPolicy(draft, { acknowledgeRegulatoryDecisions: true }).allowed,
    ).toBe(false);
    expect(evaluateBulkApprovalPolicy(draft).allowed).toBe(false);

    // Kullanıcı eksik hesapları çalışır alt hesaplarla (320.01.001 ve 770.01) düzeltir
    const recalc = recalculateEditedDraft({
      current: draft,
      editedLines: draft.lines.map((line) => ({
        lineNumber: line.lineNumber,
        accountCode: line.accountCode ?? (line.credit !== '0.00' ? '320.01.001' : '770.01'),
        accountName: line.accountName,
        description: line.description,
        debit: line.debit,
        credit: line.credit,
        sourceDocumentLineNumber: line.sourceDocumentLineNumber,
        sourceField: line.sourceField,
        sourceFieldRef: line.sourceFieldRef,
        mappingSource: 'MANUAL_USER_OVERRIDE',
        appliedRuleId: line.appliedRuleId,
        appliedRuleVersionId: line.appliedRuleVersionId,
        appliedRuleVersionNumber: line.appliedRuleVersionNumber,
        appliedRuleName: line.appliedRuleName,
        ruleTrace: 'Manuel düzeltme',
      })),
      chartOfAccounts: chart,
    });

    const fixedDraft = {
      ...draft,
      lines: recalc.lines,
      totalDebit: recalc.balance.totalDebit,
      totalCredit: recalc.balance.totalCredit,
      balanceDifference: recalc.balance.difference,
      isBalanced: recalc.balance.balanced,
      reviewFlags: recalc.reviewFlags,
    };

    // Mevzuat onayı olmadan hala reddedilir, açık mevzuat onayı ile tekil onay açılır, toplu onay yine kapalı kalır!
    expect(
      evaluateSingleApprovalPolicy(fixedDraft, { acknowledgeRegulatoryDecisions: false })
        .reasonCode,
    ).toBe('REGULATORY_ACKNOWLEDGEMENT_REQUIRED');
    expect(
      evaluateSingleApprovalPolicy(fixedDraft, { acknowledgeRegulatoryDecisions: true }).allowed,
    ).toBe(true);
    expect(evaluateBulkApprovalPolicy(fixedDraft).allowed).toBe(false);
  });

  it('models ADR-0001 DISPATCH_NOTE and PRE_ACCOUNTING_INVOICE record types and locks MVP journal approval/export', () => {
    const { chart, settings } = buildBaseContext();
    const docInput: AccountingRuleEvalDocumentInput = {
      documentId: DOC_ID,
      documentNumber: 'IRS2026000012',
      issueDate: '2026-12-19',
      documentCategory: 'DESPATCH_ADVICE',
      invoiceDirection: 'NON_ACCOUNTING',
      paymentMethod: 'UNKNOWN',
      counterpartyTaxNumber: '4444444444',
      counterpartyName: 'Sentetik Lojistik A.Ş.',
      currency: 'TRY',
      payableAmount: '0.00',
      lines: [
        {
          lineNumber: 1,
          description: 'Koli sevkiyatı',
          quantity: '10',
          unitCode: 'C62',
          lineExtensionAmount: '0.00',
          vatRate: '0',
          vatAmount: '0.00',
          withholdingAmount: '0.00',
        },
      ],
      llmSuggestions: [],
    };
    const evaluation = evaluateAccountingRules({
      document: docInput,
      chartOfAccounts: chart,
      rules: [],
      counterparties: [],
      itemCards: [],
      settings,
    });

    const dispatchDraft = buildDraftFromEvaluation({
      tenantId: TENANT_ID,
      companyId: COMPANY_ID,
      documentId: DOC_ID,
      recordType: 'DISPATCH_NOTE',
      idempotencyKey: null,
      documentInput: docInput,
      evaluation,
      chartOfAccounts: chart,
      overallConfidence: '1.0000',
      reconciliationOutcome: 'CLASSIFIED_NO_ENTRY',
      reconciliationDifference: '0.00',
      regulatoryNotes: [],
      actorUserId: USER_ID,
      actorRole: 'ACCOUNTANT',
      correlationId: 'corr-engine-003',
      nowIso: NOW_ISO,
    });

    expect(dispatchDraft.recordType).toBe('DISPATCH_NOTE');
    expect(dispatchDraft.lines).toHaveLength(0);
    expect(dispatchDraft.typedPayload).not.toBeNull();
    expect(dispatchDraft.reviewFlags.map((f) => f.code)).toContain('MVP_NON_JOURNAL_SCOPE');
    expect(
      evaluateSingleApprovalPolicy(dispatchDraft, { acknowledgeRegulatoryDecisions: true }).allowed,
    ).toBe(false);
    expect(evaluateFinalizeExportGatePolicy(dispatchDraft).allowed).toBe(false);

    const preAccDraft = buildDraftFromEvaluation({
      tenantId: TENANT_ID,
      companyId: COMPANY_ID,
      documentId: DOC_ID,
      recordType: 'PRE_ACCOUNTING_INVOICE',
      idempotencyKey: null,
      documentInput: {
        ...docInput,
        documentCategory: 'PURCHASE_INVOICE',
        invoiceDirection: 'PURCHASE',
        payableAmount: '1200.00',
        lines: [
          {
            lineNumber: 1,
            description: 'Malzeme',
            quantity: '1',
            unitCode: 'C62',
            lineExtensionAmount: '1000.00',
            vatRate: '20',
            vatAmount: '200.00',
            withholdingAmount: '0.00',
          },
        ],
      },
      evaluation,
      chartOfAccounts: chart,
      overallConfidence: '1.0000',
      reconciliationOutcome: 'PASSED',
      reconciliationDifference: '0.00',
      regulatoryNotes: [],
      actorUserId: USER_ID,
      actorRole: 'ACCOUNTANT',
      correlationId: 'corr-engine-004',
      nowIso: NOW_ISO,
    });

    expect(preAccDraft.recordType).toBe('PRE_ACCOUNTING_INVOICE');
    expect(preAccDraft.typedPayload).not.toBeNull();
    expect(evaluateFinalizeExportGatePolicy(preAccDraft).reasonCode).toBe(
      'EXPORT_GATE_NON_JOURNAL_RECORD',
    );
  });
});
