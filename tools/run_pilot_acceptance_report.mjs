#!/usr/bin/env node
/**
 * FAZ-15 Sentetik Pilot Kabul Provası, FAZ-01 Hedef Kıyaslama ve Hazırlık Doğrulama Aracı.
 * Gerçek ücretli AI/OCR API çağrısı yapmaz ve gerçek müşteri/PII verisi kullanmaz.
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createApiApp } from '../apps/api/dist/app.factory.js';
import { CryptoService } from '../apps/api/dist/auth/crypto.service.js';
import { InMemoryIdentityStore } from '../apps/api/dist/auth/identity.store.js';
import { ACCOUNTING_RULES_STORE_TOKEN } from '../apps/api/dist/accounting-rules/accounting-rules.types.js';
import { EXTRACTION_STORE_TOKEN } from '../apps/api/dist/extraction/extraction.types.js';
import { JOURNAL_DRAFTS_STORE_TOKEN } from '../apps/api/dist/journal-drafts/journal-drafts.types.js';
import { PilotService } from '../apps/api/dist/pilot/pilot.service.js';
import { VALIDATION_STORE_TOKEN } from '../apps/api/dist/validation/validation.types.js';

const ROOT = resolve(import.meta.dirname, '..');

function assert(condition, message) {
  if (!condition) {
    throw new Error(`PILOT_READINESS_ERROR: ${message}`);
  }
}

const REQUIRED_FAZ15_FILES = [
  'apps/web/src/app/help/page.tsx',
  'KARARLAR/ADR-0019-PILOT-KABUL-FIYATLANDIRMA-KOTA-VE-SURUM-YONETISIMI.md',
  'FAZLAR/FAZ-15-PILOT-VE-ILERI-URUN/PILOT-PLANI-VE-KABUL-KRITERLERI.md',
  'FAZLAR/FAZ-15-PILOT-VE-ILERI-URUN/EGITIM-ONBOARDING-VE-DESTEK.md',
  'FAZLAR/FAZ-15-PILOT-VE-ILERI-URUN/HEDEF-PROGRAM-UYUMLULUK-MATRISI.md',
  'FAZLAR/FAZ-15-PILOT-VE-ILERI-URUN/AI-MALIYET-FIYATLANDIRMA-VE-KOTA-PLANI.md',
  'FAZLAR/FAZ-15-PILOT-VE-ILERI-URUN/V2-ILERI-SURUM-YOL-HARITASI.md',
  'FAZLAR/FAZ-15-PILOT-VE-ILERI-URUN/METRIK-SLO-VE-YONETISIM-TAKVIMI.md',
];

async function main() {
  for (const rel of REQUIRED_FAZ15_FILES) {
    assert(existsSync(join(ROOT, rel)), `Eksik FAZ-15 dosyası: ${rel}`);
  }

  const now = new Date('2026-12-21T10:00:00.000Z');
  const nowIso = now.toISOString();
  const identityStore = new InMemoryIdentityStore();
  const crypto = new CryptoService({
    encryptionSecret: 'synthetic-pilot-drill-encryption-key-32bytes!',
  });

  const tenantId = '11111111-1111-4111-8111-111111111111';
  const companyId = '33333333-3333-4333-8333-333333333331';
  const adminUserId = '55555555-5555-4555-8555-555555555551';
  const ruleId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';

  await identityStore.createTenant({
    id: tenantId,
    slug: 'pilot-ofis-sentetik',
    name: 'Sentetik Pilot SMMM Ofisi',
    status: 'ACTIVE',
    dataResidencyRegion: 'tr-istanbul',
    planCode: 'pilot_cohort_v1',
    monthlyAiDocQuota: 500,
    dailyAiHardBudgetUsd: '5.00',
    monthlyAiHardBudgetUsd: '50.00',
    externalAiEnabled: false,
    createdAt: now,
    updatedAt: now,
  });

  await identityStore.createCompany({
    id: companyId,
    tenantId,
    code: 'PLT-001',
    legalName: 'Sentetik Pilot Firma A.Ş.',
    taxNumber: '1111111111',
    defaultCurrency: 'TRY',
    approvalThreshold: '50000.00',
    monthlyAiDocQuotaOverride: null,
    externalAiEnabledOverride: null,
    legalHold: false,
    retentionUntil: null,
    processingRestricted: false,
    status: 'ACTIVE',
    createdAt: now,
    updatedAt: now,
  });

  const app = await createApiApp({
    identityStore,
    cryptoService: crypto,
    authConfig: { now: () => now, allowedOrigins: ['https://app.ledgera.example'] },
  });
  await app.init();

  try {
    const pilotService = app.get(PilotService);
    const extractionStore = app.get(EXTRACTION_STORE_TOKEN);
    const validationStore = app.get(VALIDATION_STORE_TOKEN);
    const rulesStore = app.get(ACCOUNTING_RULES_STORE_TOKEN);
    const draftsStore = app.get(JOURNAL_DRAFTS_STORE_TOKEN);

    const authCtx = {
      sessionId: 'sess-pilot-drill',
      userId: adminUserId,
      tenantId,
      tenantRole: 'TENANT_ADMIN',
      activeCompanyId: companyId,
      companyMemberships: [
        {
          id: 'cm-pilot-1',
          tenantId,
          companyId,
          userId: adminUserId,
          role: 'APPROVER',
          maxApprovalAmount: null,
          canExportApproved: true,
          status: 'ACTIVE',
          createdAt: now,
          updatedAt: now,
        },
      ],
      mfaEnabled: true,
      mfaPending: false,
      mfaVerifiedAt: now,
      lastStepUpAt: now,
      csrfTokenHash: 'hash',
    };
    const meta = {
      correlationId: 'pilot-drill-corr-001',
      sourceIp: '127.0.0.1',
      userAgent: 'ledgera-pilot-drill/1.0',
    };

    // 1. Pilot kohort hazırlığı
    await pilotService.upsertCohortReadiness(
      authCtx,
      {
        cohortLabel: 'Pilot-Kohort-1-Sentetik',
        status: 'ACTIVE',
        maxCompanies: 3,
        dataProcessingNoticeAccepted: true,
        pilotAgreementSigned: true,
        accessApprovalCompleted: true,
        anonymizedOrConsentedDatasetOnly: true,
        targetProgramName: 'Ledgera Standart',
        targetProgramVersion: 'v1.0',
        notes: 'Sentetik pilot kabul provası',
      },
      meta,
    );

    // 2. 5 sentetik belge çıkarımı (Tier 0, 1, 2, 3, 4) -> ortalama maliyet $0.002093/belge
    const tierSamples = [
      { id: 'doc-p-01', tier: 0, ms: 45, cost: '0.000000', conf: '0.9950' },
      { id: 'doc-p-02', tier: 1, ms: 210, cost: '0.000000', conf: '0.9900' },
      { id: 'doc-p-03', tier: 2, ms: 640, cost: '0.000000', conf: '0.9400' },
      { id: 'doc-p-04', tier: 3, ms: 1450, cost: '0.000000', conf: '0.8900' },
      { id: 'doc-p-05', tier: 4, ms: 2100, cost: '0.010464', conf: '0.7800' },
    ];

    for (const s of tierSamples) {
      await extractionStore.saveExtraction({
        id: `ext-${s.id}`,
        tenantId,
        companyId,
        documentId: s.id,
        correlationId: meta.correlationId,
        schemaVersion: '1.0',
        extractorVersion: 'ledgera-extract-1.0.0',
        promptVersion: 'v1.0.0',
        contentHash: s.id.padEnd(64, '0'),
        documentCategory: 'E_INVOICE',
        categoryConfidence: '0.9900',
        invoiceDirection: 'PURCHASE',
        matchedCompanyTaxNumber: '1111111111',
        selectedTier: s.tier,
        overallConfidence: s.conf,
        needsHumanReview: s.tier === 4,
        requiresHumanApproval: true,
        reviewReasons: s.tier === 4 ? ['LOW_CONFIDENCE_PAYABLE_AMOUNT'] : [],
        fields: {
          documentNumber: {
            value: `PLT2026${s.id.slice(-2)}`,
            confidence: '0.9900',
            source: { page: 1, bbox: null, xpath: '/Invoice/cbc:ID', rawTextRef: null },
          },
          payableAmount: {
            value: '1200.00',
            confidence: s.conf,
            source: { page: 1, bbox: null, xpath: '/Invoice/PayableAmount', rawTextRef: null },
          },
        },
        tierHistory: [],
        costMetrics: {
          cacheHit: s.tier === 0,
          paidProviderCalls: s.tier === 4 ? 1 : 0,
          inputTokens: s.tier === 4 ? 140 : 0,
          outputTokens: s.tier === 4 ? 73 : 0,
          estimatedCostUsd: s.cost,
          providerName: s.tier === 4 ? 'mock_vision_tier4' : null,
        },
        durationMs: s.ms,
        createdAt: now,
        updatedAt: now,
      });
    }

    // 5. belgede 1 alan insan tarafından düzeltilmiş olsun
    await validationStore.saveFieldStates(tenantId, companyId, 'doc-p-05', {
      payableAmount: {
        fieldName: 'payableAmount',
        sourceValue: '1200.00',
        sourceConfidence: '0.7800',
        sourceExtractor: 'mock_vision_tier4',
        sourceTier: 4,
        sourceLocation: { page: 1, bbox: null, xpath: null, rawTextRef: null },
        ocrCandidates: [],
        hasOcrConflict: false,
        suggestedValue: null,
        suggestionReasonCode: null,
        userCorrectedValue: '1200.00',
        correctedByUserId: adminUserId,
        correctedAt: nowIso,
        correctionReason: 'Termal fiş son hane doğrulandı',
        conflictResolved: true,
        effectiveValue: '1200.00',
        validationStatus: 'VALID',
        ruleCodes: [],
      },
    });

    // 3. Muhasebe kuralı + öneri kalitesi
    await rulesStore.saveRule({
      id: ruleId,
      tenantId,
      companyId,
      ruleType: 'SUPPLIER_ACCOUNT',
      currentVersionNumber: 1,
      publishedVersionId: 'rv-1',
      status: 'PUBLISHED',
      createdByUserId: adminUserId,
      createdAt: nowIso,
      updatedAt: nowIso,
      versions: [
        {
          id: 'rv-1',
          versionNumber: 1,
          name: 'Tedarikçi 770 Genel Gider Kuralı',
          status: 'PUBLISHED',
          priority: 100,
          effectiveFromPeriodYm: '2026-01',
          effectiveToPeriodYm: null,
          conditions: {},
          actions: { primaryAccountCode: '770.01' },
          changeNote: 'Pilot başlangıç kuralı',
          createdByUserId: adminUserId,
          createdAt: nowIso,
          publishedByUserId: adminUserId,
          publishedAt: nowIso,
        },
      ],
    });

    await rulesStore.upsertRuleSuggestion({
      id: 'sug-1',
      tenantId,
      companyId,
      fingerprint: 'fp-1',
      status: 'ACCEPTED_AS_DRAFT',
      autoCreatedRule: false,
      suggestedRuleType: 'SUPPLIER_ACCOUNT',
      suggestedName: 'Kargo Gideri Önerisi',
      suggestedConditions: {},
      suggestedActions: { primaryAccountCode: '760.01' },
      evidenceCount: 4,
      consistencyRatio: '0.9500',
      evidenceDocumentIds: ['doc-p-01', 'doc-p-02'],
      explanationTr: 'Sentetik öneri 1',
      decidedByUserId: adminUserId,
      decidedAt: nowIso,
      decisionReason: 'Uygun',
      createdDraftRuleId: ruleId,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await rulesStore.upsertRuleSuggestion({
      id: 'sug-2',
      tenantId,
      companyId,
      fingerprint: 'fp-2',
      status: 'REJECTED',
      autoCreatedRule: false,
      suggestedRuleType: 'KEYWORD_EXPENSE',
      suggestedName: 'Genel Açıklama Önerisi',
      suggestedConditions: {},
      suggestedActions: { primaryAccountCode: '770.99' },
      evidenceCount: 2,
      consistencyRatio: '0.6500',
      evidenceDocumentIds: ['doc-p-03'],
      explanationTr: 'Sentetik öneri 2',
      decidedByUserId: adminUserId,
      decidedAt: nowIso,
      decisionReason: 'Fazla genel',
      createdDraftRuleId: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    // 4. 4 dengeli onaylı fiş (3 düzeltmesiz = Touchless, 1 manuel düzenlenmiş -> %75 Touchless)
    const draftConfigs = [
      { id: 'draft-p-01', docId: 'doc-p-01', edited: false, status: 'EXPORTED' },
      { id: 'draft-p-02', docId: 'doc-p-02', edited: false, status: 'EXPORTED' },
      { id: 'draft-p-03', docId: 'doc-p-03', edited: false, status: 'APPROVED' },
      { id: 'draft-p-04', docId: 'doc-p-04', edited: true, status: 'APPROVED' },
    ];

    for (const cfg of draftConfigs) {
      const initLines = [
        {
          lineNumber: 1,
          accountCode: '770.01',
          accountName: 'Genel Yönetim Giderleri',
          debit: '1000.00',
          credit: '0.00',
          sourceField: 'taxExclusiveAmount',
          appliedRuleId: ruleId,
          appliedRuleVersionNumber: 1,
          ruleTrace: 'rule:v1',
        },
        {
          lineNumber: 2,
          accountCode: '191.20',
          accountName: 'İndirilecek KDV %20',
          debit: '200.00',
          credit: '0.00',
          sourceField: 'taxAmount',
          appliedRuleId: null,
          appliedRuleVersionNumber: null,
          ruleTrace: 'vat:20',
        },
        {
          lineNumber: 3,
          accountCode: '320.01.001',
          accountName: 'Satıcılar',
          debit: '0.00',
          credit: '1200.00',
          sourceField: 'payableAmount',
          appliedRuleId: null,
          appliedRuleVersionNumber: null,
          ruleTrace: 'counterparty',
        },
      ];
      const finalAccountCode = cfg.edited ? '760.01' : '770.01';
      await draftsStore.createDraftAtomic({
        id: cfg.id,
        tenantId,
        companyId,
        documentId: cfg.docId,
        recordType: 'JOURNAL_ENTRY',
        status: cfg.status,
        revisionNumber: 1,
        supersedesDraftId: null,
        isLatestRevision: true,
        version: cfg.edited ? 3 : 2,
        idempotencyKey: `idem-${cfg.id}`,
        documentNumber: `PLT2026${cfg.id.slice(-2)}`,
        issueDate: '2026-12-20',
        fiscalPeriodYm: '2026-12',
        documentCategory: 'E_INVOICE',
        invoiceDirection: 'PURCHASE',
        currency: 'TRY',
        description: 'Sentetik pilot yevmiye fişi',
        totalDebit: '1200.00',
        totalCredit: '1200.00',
        balanceDifference: '0.00',
        isBalanced: true,
        overallConfidence: '0.9900',
        reconciliationOutcome: 'PASSED',
        requiresHumanApproval: true,
        reviewFlags: [],
        lines: initLines.map((l) => ({
          ...l,
          accountCode: l.lineNumber === 1 ? finalAccountCode : l.accountCode,
          side: l.debit !== '0.00' ? 'DEBIT' : 'CREDIT',
          currency: 'TRY',
          description: l.accountName,
          appliedRuleVersionId: l.appliedRuleId ? 'rv-1' : null,
          appliedRuleName: l.appliedRuleId ? 'Tedarikçi 770 Genel Gider Kuralı' : null,
        })),
        typedPayload: null,
        snapshotHash: 'a'.repeat(64),
        createdByUserId: adminUserId,
        updatedByUserId: adminUserId,
        approvedByUserId: adminUserId,
        approvedAt: nowIso,
        approvalReason: 'Pilot onay testi',
        rejectedByUserId: null,
        rejectedAt: null,
        rejectionReason: null,
        exportedAt: cfg.status === 'EXPORTED' ? nowIso : null,
        exportedByUserId: cfg.status === 'EXPORTED' ? adminUserId : null,
        exportBatchId: cfg.status === 'EXPORTED' ? 'batch-1' : null,
        exportedWarningAcknowledged: false,
        createdAt: nowIso,
        updatedAt: nowIso,
        revisions: [
          {
            id: `rev-create-${cfg.id}`,
            tenantId,
            companyId,
            draftId: cfg.id,
            actionType: 'CREATED',
            versionBefore: 0,
            versionAfter: 1,
            statusBefore: null,
            statusAfter: 'DRAFT_READY',
            beforeSnapshotHash: null,
            afterSnapshotHash: 'a'.repeat(64),
            beforeSnapshot: null,
            afterSnapshot: {
              recordType: 'JOURNAL_ENTRY',
              status: 'DRAFT_READY',
              revisionNumber: 1,
              version: 1,
              documentId: cfg.docId,
              documentNumber: `PLT2026${cfg.id.slice(-2)}`,
              issueDate: '2026-12-20',
              fiscalPeriodYm: '2026-12',
              currency: 'TRY',
              description: 'Sentetik',
              totalDebit: '1200.00',
              totalCredit: '1200.00',
              balanceDifference: '0.00',
              isBalanced: true,
              lines: initLines,
              reviewFlagCodes: [],
            },
            reason: 'Initial',
            actorUserId: adminUserId,
            actorRole: 'APPROVER',
            correlationId: meta.correlationId,
            createdAt: nowIso,
          },
          ...(cfg.edited
            ? [
                {
                  id: `rev-edit-${cfg.id}`,
                  tenantId,
                  companyId,
                  draftId: cfg.id,
                  actionType: 'EDITED',
                  versionBefore: 1,
                  versionAfter: 2,
                  statusBefore: 'DRAFT_READY',
                  statusAfter: 'DRAFT_READY',
                  beforeSnapshotHash: 'a'.repeat(64),
                  afterSnapshotHash: 'b'.repeat(64),
                  beforeSnapshot: null,
                  afterSnapshot: {
                    recordType: 'JOURNAL_ENTRY',
                    status: 'DRAFT_READY',
                    revisionNumber: 1,
                    version: 2,
                    documentId: cfg.docId,
                    documentNumber: `PLT2026${cfg.id.slice(-2)}`,
                    issueDate: '2026-12-20',
                    fiscalPeriodYm: '2026-12',
                    currency: 'TRY',
                    description: 'Sentetik',
                    totalDebit: '1200.00',
                    totalCredit: '1200.00',
                    balanceDifference: '0.00',
                    isBalanced: true,
                    lines: initLines.map((l) => ({
                      ...l,
                      accountCode: l.lineNumber === 1 ? '760.01' : l.accountCode,
                    })),
                    reviewFlagCodes: [],
                  },
                  reason: 'Pazarlama gideri olarak düzeltildi',
                  actorUserId: adminUserId,
                  actorRole: 'APPROVER',
                  correlationId: meta.correlationId,
                  createdAt: nowIso,
                },
              ]
            : []),
        ],
        comments: [],
      });
    }

    // 5. Görev olayları, CSAT/NPS geri bildirimi ve sınıflandırılmış bulgu
    await pilotService.recordTaskEvent(
      authCtx,
      { companyId, taskType: 'DOCUMENT_UPLOAD', outcome: 'COMPLETED', durationMs: 820 },
      meta,
    );
    await pilotService.recordTaskEvent(
      authCtx,
      { companyId, taskType: 'DRAFT_APPROVAL', outcome: 'COMPLETED', durationMs: 4100 },
      meta,
    );
    await pilotService.recordTaskEvent(
      authCtx,
      { companyId, taskType: 'EXPORT_GENERATION', outcome: 'COMPLETED', durationMs: 1300 },
      meta,
    );
    await pilotService.submitFeedback(
      authCtx,
      {
        companyId,
        category: 'REVIEW_UX',
        csatScore: 5,
        npsScore: 9,
        comment: 'Yan yana belge inceleme akışı çok hızlı.',
      },
      meta,
    );
    await pilotService.reportDefect(
      authCtx,
      {
        companyId,
        category: 'LOW_CONFIDENCE_FIELD',
        severity: 'MEDIUM',
        impactScore: 3,
        frequencyCount: 2,
        title: 'Termal fiş son hane güven skoru düşük',
        summary: 'Bulanık sentetik termal fişte payableAmount 0.78 ile incelemeye düştü.',
        fieldName: 'payableAmount',
        documentId: 'doc-p-05',
      },
      meta,
    );

    // 6. Raporları çek ve doğrula
    const [summary, ruleAnalytics, matrix, zeroTol] = await Promise.all([
      pilotService.getTelemetrySummary(authCtx),
      pilotService.getRuleUsageAnalytics(authCtx, companyId),
      pilotService.getTargetProgramCompatibilityMatrix(authCtx),
      pilotService.getZeroToleranceReport(authCtx),
    ]);

    assert(
      summary.acceptanceGateStatus === 'READY_FOR_STAKEHOLDER_REVIEW',
      'Pilot kabul kapısı hazır olmalı',
    );
    assert(summary.zeroTolerancePassed === true, 'Sıfır tolerans kapısı geçmeli');
    assert(zeroTol.confirmedBreaches.length === 0, 'Sıfır tolerans ihlali 0 olmalı');
    assert(
      summary.workflowMetrics.touchlessDraftRatePct === 75,
      `Beklenen touchless %75, ölçülen %${summary.workflowMetrics.touchlessDraftRatePct}`,
    );
    assert(
      summary.extractionMetrics.avgAiCostPerDocUsd === '0.002093',
      `Beklenen ortalama maliyet $0.002093, ölçülen $${summary.extractionMetrics.avgAiCostPerDocUsd}`,
    );
    assert(
      summary.faz01Comparison.every((c) => c.status === 'PASS'),
      'Tüm FAZ-01 kıyaslamaları PASS olmalı',
    );
    assert(ruleAnalytics.totalRuleApplications === 4, 'Kural uygulama sayısı 4 olmalı');
    assert(ruleAnalytics.rules[0]?.overriddenCount === 1, 'Düzeltilen kural satırı 1 olmalı');
    assert(
      ruleAnalytics.suggestionQuality.acceptanceRatePct === 50,
      'Öneri kabul oranı %50 olmalı',
    );

    const activeProfiles = matrix.entries.filter((e) => e.status === 'ACTIVE');
    const lockedProfiles = matrix.entries.filter(
      (e) => e.status === 'LOCKED_PENDING_OFFICIAL_TEMPLATE',
    );
    assert(activeProfiles.length >= 2, 'En az 2 aktif Ledgera Standart v1 profili olmalı');
    assert(lockedProfiles.length >= 3, 'Zirve/Logo/Luca profilleri kilitli olmalı');

    console.log(
      [
        'TAMAM: FAZ-15 Sentetik Pilot Kabul Provası ve Hazırlık Doğrulaması GEÇTİ.',
        `  • Çıkarım: ${summary.extractionMetrics.totalExtractions} belge | Tier 0-3 ($0): %${summary.extractionMetrics.tier0To3ZeroCostPct} | p95 süre: ${summary.extractionMetrics.processingDurationMs.p95} ms`,
        `  • AI Maliyet: toplam $${summary.extractionMetrics.totalAiCostUsd} | ortalama $${summary.extractionMetrics.avgAiCostPerDocUsd}/belge`,
        `  • Touchless Draft Oranı: %${summary.workflowMetrics.touchlessDraftRatePct} (${summary.workflowMetrics.touchlessApprovedDrafts}/${summary.workflowMetrics.approvedDrafts})`,
        `  • Kural Kullanımı: ${ruleAnalytics.totalRuleApplications} uygulama, ${ruleAnalytics.rules[0]?.overriddenCount ?? 0} düzeltme (%${ruleAnalytics.rules[0]?.overrideRatePct ?? 0}) | Öneri kabul: %${ruleAnalytics.suggestionQuality.acceptanceRatePct}`,
        `  • Görev Tamamlama: %${summary.userExperienceMetrics.taskCompletionRatePct} | CSAT: ${summary.userExperienceMetrics.avgCsat}/5 | NPS: ${summary.userExperienceMetrics.npsScore}`,
        `  • Hedef Program Matrisi: ${activeProfiles.length} aktif (Standart v1), ${lockedProfiles.length} kilitli (Zirve/Logo/Luca — ADR-0001/0015)`,
        `  • Sıfır Tolerans Kapısı: ${zeroTol.status} (${zeroTol.confirmedBreaches.length} ihlal)`,
      ].join('\n'),
    );
  } finally {
    await app.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
