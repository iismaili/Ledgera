import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER_NAME } from '@ledgera/contracts';
import {
  ACCOUNTING_RULES_STORE_TOKEN,
  type AccountingRulesStore,
} from '../dist/accounting-rules/accounting-rules.types.js';
import type { ExtractionStore } from '../dist/extraction/extraction.store.js';
import { EXTRACTION_STORE_TOKEN } from '../dist/extraction/extraction.types.js';
import {
  JOURNAL_DRAFTS_STORE_TOKEN,
  type JournalDraftsStore,
} from '../dist/journal-drafts/journal-drafts.types.js';
import {
  VALIDATION_STORE_TOKEN,
  type ValidationStore,
} from '../dist/validation/validation.types.js';
import {
  ALLOWED_ORIGIN,
  SYNTHETIC_IDS,
  createAuthTestHarness,
  type Harness,
} from './helpers/auth-test-harness.js';

describe('FAZ-15: Pilot Telemetry, Rule Analytics, Zero-Tolerance Gate, Compatibility Matrix & Isolation', () => {
  let harness: Harness | null = null;

  afterEach(async () => {
    if (harness) {
      await harness.app.close();
      harness = null;
    }
  });

  it('enforces pre-pilot consent gates and RBAC on cohort-readiness endpoint', async () => {
    harness = await createAuthTestHarness();
    const adminA = await harness.loginAs('admin.a@example.invalid');
    const accountantA = await harness.loginAs('accountant.a@example.invalid');

    // Yetkisiz rol (ACCOUNTANT) pilot kohort ayarı yapamaz -> 403
    await request(harness.app.getHttpServer())
      .post('/api/v1/pilot/cohort-readiness')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({
        cohortLabel: 'Pilot-1',
        status: 'PENDING_CONSENT',
        dataProcessingNoticeAccepted: false,
        pilotAgreementSigned: false,
        accessApprovalCompleted: false,
        anonymizedOrConsentedDatasetOnly: false,
      })
      .expect(403);

    // 4 ön onay tamamlanmadan ACTIVE yapılamaz -> 400
    const blockedRes = await request(harness.app.getHttpServer())
      .post('/api/v1/pilot/cohort-readiness')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminA.cookie)
      .set(CSRF_HEADER_NAME, adminA.csrfToken)
      .send({
        cohortLabel: 'Pilot-Kohort-A',
        status: 'ACTIVE',
        maxCompanies: 3,
        dataProcessingNoticeAccepted: true,
        pilotAgreementSigned: false,
        accessApprovalCompleted: true,
        anonymizedOrConsentedDatasetOnly: true,
      })
      .expect(400);
    expect(blockedRes.body.error.code).toBe('PILOT_CONSENT_GATE_INCOMPLETE');

    // Tüm ön onaylar tamamlandığında ACTIVE olur
    const okRes = await request(harness.app.getHttpServer())
      .post('/api/v1/pilot/cohort-readiness')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminA.cookie)
      .set(CSRF_HEADER_NAME, adminA.csrfToken)
      .send({
        cohortLabel: 'Pilot-Kohort-A',
        status: 'ACTIVE',
        maxCompanies: 3,
        dataProcessingNoticeAccepted: true,
        pilotAgreementSigned: true,
        accessApprovalCompleted: true,
        anonymizedOrConsentedDatasetOnly: true,
        targetProgramName: 'Ledgera Standart',
        targetProgramVersion: 'v1.0',
      })
      .expect(200);
    expect(okRes.body.status).toBe('ACTIVE');
    expect(okRes.body.tenantId).toBe(SYNTHETIC_IDS.tenantA);
  });

  it('measures exact Decimal AI cost, field accuracy, touchless draft rate, FAZ-01 comparison and rule analytics', async () => {
    harness = await createAuthTestHarness();
    const adminA = await harness.loginAs('admin.a@example.invalid');
    const approverA = await harness.loginAs('approver.a@example.invalid');

    // Pilot kohortunu aktif et
    await request(harness.app.getHttpServer())
      .post('/api/v1/pilot/cohort-readiness')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminA.cookie)
      .set(CSRF_HEADER_NAME, adminA.csrfToken)
      .send({
        cohortLabel: 'Pilot-Kohort-Telemetry',
        status: 'ACTIVE',
        maxCompanies: 3,
        dataProcessingNoticeAccepted: true,
        pilotAgreementSigned: true,
        accessApprovalCompleted: true,
        anonymizedOrConsentedDatasetOnly: true,
      })
      .expect(200);

    const extractionStore = harness.app.get<ExtractionStore>(EXTRACTION_STORE_TOKEN);
    const validationStore = harness.app.get<ValidationStore>(VALIDATION_STORE_TOKEN);
    const rulesStore = harness.app.get<AccountingRulesStore>(ACCOUNTING_RULES_STORE_TOKEN);
    const draftsStore = harness.app.get<JournalDraftsStore>(JOURNAL_DRAFTS_STORE_TOKEN);
    const now = new Date(harness.nowMs);
    const nowIso = now.toISOString();
    const ruleId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9';

    // 4 çıkarım: 3 adet $0 (Tier 1, 2, 3), 1 adet Tier 4 ($0.010464) -> avg = $0.002616
    const samples = [
      { id: 'doc-t1', tier: 1 as const, ms: 180, cost: '0.000000', conf: '0.9900' },
      { id: 'doc-t2', tier: 2 as const, ms: 520, cost: '0.000000', conf: '0.9500' },
      { id: 'doc-t3', tier: 3 as const, ms: 1200, cost: '0.000000', conf: '0.8800' },
      { id: 'doc-t4', tier: 4 as const, ms: 2100, cost: '0.010464', conf: '0.7900' },
    ];
    for (const s of samples) {
      await extractionStore.saveExtraction({
        id: `ext-${s.id}`,
        tenantId: SYNTHETIC_IDS.tenantA,
        companyId: SYNTHETIC_IDS.companyA1,
        documentId: s.id,
        correlationId: 'corr-pilot-1',
        schemaVersion: '1.0',
        extractorVersion: 'ledgera-extract-1.0.0',
        promptVersion: 'v1.0.0',
        contentHash: s.id.padEnd(64, 'a'),
        documentCategory: 'E_INVOICE',
        categoryConfidence: '0.9900',
        invoiceDirection: 'PURCHASE',
        matchedCompanyTaxNumber: '1111111111',
        selectedTier: s.tier,
        overallConfidence: s.conf,
        needsHumanReview: s.tier === 4,
        requiresHumanApproval: true,
        reviewReasons: s.tier === 4 ? ['LOW_CONFIDENCE'] : [],
        fields: {
          payableAmount: {
            value: '1200.00',
            confidence: s.conf,
            source: { page: 1, bbox: null, xpath: '/Invoice/PayableAmount', rawTextRef: null },
          },
        },
        tierHistory: [],
        costMetrics: {
          cacheHit: false,
          paidProviderCalls: s.tier === 4 ? 1 : 0,
          inputTokens: s.tier === 4 ? 140 : 0,
          outputTokens: s.tier === 4 ? 73 : 0,
          estimatedCostUsd: s.cost,
          providerName: s.tier === 4 ? 'mock_vision' : null,
        },
        durationMs: s.ms,
        createdAt: now,
        updatedAt: now,
      });
    }

    // doc-t4'te payableAmount insan tarafından düzeltildi
    await validationStore.saveFieldStates(
      SYNTHETIC_IDS.tenantA,
      SYNTHETIC_IDS.companyA1,
      'doc-t4',
      {
        payableAmount: {
          fieldName: 'payableAmount',
          sourceValue: '1200.00',
          sourceConfidence: '0.7900',
          sourceExtractor: 'mock_vision',
          sourceTier: 4,
          sourceLocation: { page: 1, bbox: null, xpath: null, rawTextRef: null },
          ocrCandidates: [],
          hasOcrConflict: false,
          suggestedValue: null,
          suggestionReasonCode: null,
          userCorrectedValue: '1200.00',
          correctedByUserId: SYNTHETIC_IDS.approverA,
          correctedAt: nowIso,
          correctionReason: 'Elle doğrulandı',
          conflictResolved: true,
          effectiveValue: '1200.00',
          validationStatus: 'VALID',
          ruleCodes: [],
        },
      },
    );

    // Kural + öneriler
    await rulesStore.saveRule({
      id: ruleId,
      tenantId: SYNTHETIC_IDS.tenantA,
      companyId: SYNTHETIC_IDS.companyA1,
      ruleType: 'SUPPLIER_ACCOUNT',
      currentVersionNumber: 1,
      publishedVersionId: 'rv-9',
      status: 'PUBLISHED',
      createdByUserId: SYNTHETIC_IDS.approverA,
      createdAt: nowIso,
      updatedAt: nowIso,
      versions: [
        {
          id: 'rv-9',
          versionNumber: 1,
          name: 'Pilot Tedarikçi Kuralı',
          status: 'PUBLISHED',
          priority: 100,
          effectiveFromPeriodYm: '2026-01',
          effectiveToPeriodYm: null,
          conditions: {},
          actions: { primaryAccountCode: '770.01' },
          changeNote: 'Pilot test',
          createdByUserId: SYNTHETIC_IDS.approverA,
          createdAt: nowIso,
          publishedByUserId: SYNTHETIC_IDS.approverA,
          publishedAt: nowIso,
        },
      ],
    });
    await rulesStore.upsertRuleSuggestion({
      id: 'sug-pilot-1',
      tenantId: SYNTHETIC_IDS.tenantA,
      companyId: SYNTHETIC_IDS.companyA1,
      fingerprint: 'fp-pilot-1',
      status: 'ACCEPTED_AS_DRAFT',
      autoCreatedRule: false,
      suggestedRuleType: 'SUPPLIER_ACCOUNT',
      suggestedName: 'Öneri 1',
      suggestedConditions: {},
      suggestedActions: { primaryAccountCode: '760.01' },
      evidenceCount: 3,
      consistencyRatio: '0.9200',
      evidenceDocumentIds: ['doc-t1'],
      explanationTr: 'Sentetik öneri',
      decidedByUserId: SYNTHETIC_IDS.approverA,
      decidedAt: nowIso,
      decisionReason: 'Kabul',
      createdDraftRuleId: ruleId,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    // 4 onaylı fiş: 3 touchless, 1 kural satırı değiştirilmiş -> %75 Touchless & %25 rule override
    for (const item of [
      { id: 'dr-1', docId: 'doc-t1', edited: false },
      { id: 'dr-2', docId: 'doc-t2', edited: false },
      { id: 'dr-3', docId: 'doc-t3', edited: false },
      { id: 'dr-4', docId: 'doc-t4', edited: true },
    ]) {
      const baseLine = {
        lineNumber: 1,
        accountCode: '770.01',
        accountName: 'Genel Gider',
        debit: '1000.00',
        credit: '0.00',
        sourceField: 'taxExclusiveAmount',
        appliedRuleId: ruleId,
        appliedRuleVersionNumber: 1,
        ruleTrace: 'rule:v1',
      };
      const creditLine = {
        lineNumber: 2,
        accountCode: '320.01',
        accountName: 'Satıcılar',
        debit: '0.00',
        credit: '1000.00',
        sourceField: 'payableAmount',
        appliedRuleId: null,
        appliedRuleVersionNumber: null,
        ruleTrace: 'counterparty',
      };
      await draftsStore.createDraftAtomic({
        id: item.id,
        tenantId: SYNTHETIC_IDS.tenantA,
        companyId: SYNTHETIC_IDS.companyA1,
        documentId: item.docId,
        recordType: 'JOURNAL_ENTRY',
        status: 'APPROVED',
        revisionNumber: 1,
        supersedesDraftId: null,
        isLatestRevision: true,
        version: item.edited ? 3 : 2,
        idempotencyKey: `idem-${item.id}`,
        documentNumber: `INV-${item.id}`,
        issueDate: '2026-12-20',
        fiscalPeriodYm: '2026-12',
        documentCategory: 'E_INVOICE',
        invoiceDirection: 'PURCHASE',
        currency: 'TRY',
        description: 'Sentetik',
        totalDebit: '1000.00',
        totalCredit: '1000.00',
        balanceDifference: '0.00',
        isBalanced: true,
        overallConfidence: '0.9900',
        reconciliationOutcome: 'PASSED',
        requiresHumanApproval: true,
        reviewFlags: [],
        lines: [
          {
            ...baseLine,
            accountCode: item.edited ? '760.01' : '770.01',
            side: 'DEBIT',
            currency: 'TRY',
            description: 'Gider',
            appliedRuleVersionId: 'rv-9',
            appliedRuleName: 'Pilot Tedarikçi Kuralı',
          },
          {
            ...creditLine,
            side: 'CREDIT',
            currency: 'TRY',
            description: 'Satıcı',
            appliedRuleVersionId: null,
            appliedRuleName: null,
          },
        ],
        typedPayload: null,
        snapshotHash: 'a'.repeat(64),
        createdByUserId: SYNTHETIC_IDS.approverA,
        updatedByUserId: SYNTHETIC_IDS.approverA,
        approvedByUserId: SYNTHETIC_IDS.approverA,
        approvedAt: nowIso,
        approvalReason: 'Onaylandı',
        rejectedByUserId: null,
        rejectedAt: null,
        rejectionReason: null,
        exportedAt: null,
        exportedByUserId: null,
        exportBatchId: null,
        exportedWarningAcknowledged: false,
        createdAt: nowIso,
        updatedAt: nowIso,
        revisions: [
          {
            id: `rev-c-${item.id}`,
            tenantId: SYNTHETIC_IDS.tenantA,
            companyId: SYNTHETIC_IDS.companyA1,
            draftId: item.id,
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
              documentId: item.docId,
              documentNumber: `INV-${item.id}`,
              issueDate: '2026-12-20',
              fiscalPeriodYm: '2026-12',
              currency: 'TRY',
              description: 'Sentetik',
              totalDebit: '1000.00',
              totalCredit: '1000.00',
              balanceDifference: '0.00',
              isBalanced: true,
              lines: [baseLine, creditLine],
              reviewFlagCodes: [],
            },
            reason: 'Initial',
            actorUserId: SYNTHETIC_IDS.approverA,
            actorRole: 'APPROVER',
            correlationId: 'corr-1',
            createdAt: nowIso,
          },
          ...(item.edited
            ? [
                {
                  id: `rev-e-${item.id}`,
                  tenantId: SYNTHETIC_IDS.tenantA,
                  companyId: SYNTHETIC_IDS.companyA1,
                  draftId: item.id,
                  actionType: 'EDITED' as const,
                  versionBefore: 1,
                  versionAfter: 2,
                  statusBefore: 'DRAFT_READY' as const,
                  statusAfter: 'DRAFT_READY' as const,
                  beforeSnapshotHash: 'a'.repeat(64),
                  afterSnapshotHash: 'b'.repeat(64),
                  beforeSnapshot: null,
                  afterSnapshot: {
                    recordType: 'JOURNAL_ENTRY' as const,
                    status: 'DRAFT_READY' as const,
                    revisionNumber: 1,
                    version: 2,
                    documentId: item.docId,
                    documentNumber: `INV-${item.id}`,
                    issueDate: '2026-12-20',
                    fiscalPeriodYm: '2026-12',
                    currency: 'TRY',
                    description: 'Sentetik',
                    totalDebit: '1000.00',
                    totalCredit: '1000.00',
                    balanceDifference: '0.00',
                    isBalanced: true,
                    lines: [{ ...baseLine, accountCode: '760.01' }, creditLine],
                    reviewFlagCodes: [],
                  },
                  reason: 'Hesap düzeltmesi',
                  actorUserId: SYNTHETIC_IDS.approverA,
                  actorRole: 'APPROVER',
                  correlationId: 'corr-1',
                  createdAt: nowIso,
                },
              ]
            : []),
        ],
        comments: [],
      });
    }

    // Görev telemetrisi & PII içeren geri bildirim -> PII otomatik temizlenmeli
    await request(harness.app.getHttpServer())
      .post(`/api/v1/pilot/companies/${SYNTHETIC_IDS.companyA1}/task-events`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approverA.cookie)
      .set(CSRF_HEADER_NAME, approverA.csrfToken)
      .send({
        taskType: 'DRAFT_APPROVAL',
        outcome: 'COMPLETED',
        durationMs: 2400,
      })
      .expect(201);

    const fbRes = await request(harness.app.getHttpServer())
      .post(`/api/v1/pilot/companies/${SYNTHETIC_IDS.companyA1}/feedback`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approverA.cookie)
      .set(CSRF_HEADER_NAME, approverA.csrfToken)
      .send({
        category: 'REVIEW_UX',
        csatScore: 5,
        npsScore: 10,
        comment: 'Harika akış, iletişim test.user@ornek.invalid TR330006100519786457841326',
      })
      .expect(201);
    expect(fbRes.body.commentRedacted).not.toContain('test.user@ornek.invalid');
    expect(fbRes.body.commentRedacted).not.toContain('TR330006100519786457841326');

    // Pilot özeti kontrolü
    const summaryRes = await request(harness.app.getHttpServer())
      .get('/api/v1/pilot/summary')
      .set('Cookie', adminA.cookie)
      .expect(200);

    expect(summaryRes.body.acceptanceGateStatus).toBe('READY_FOR_STAKEHOLDER_REVIEW');
    expect(summaryRes.body.extractionMetrics.totalExtractions).toBe(4);
    expect(summaryRes.body.extractionMetrics.tier0To3ZeroCostPct).toBe(75);
    expect(summaryRes.body.extractionMetrics.avgAiCostPerDocUsd).toBe('0.002616');
    expect(summaryRes.body.extractionMetrics.fieldAccuracy[0]).toMatchObject({
      fieldName: 'payableAmount',
      sampleCount: 4,
      manualCorrectionCount: 1,
      lowConfidenceCount: 1,
      accuracyPct: 75,
      manualCorrectionRatePct: 25,
    });
    expect(summaryRes.body.workflowMetrics.touchlessDraftRatePct).toBe(75);
    expect(summaryRes.body.userExperienceMetrics.taskCompletionRatePct).toBe(100);
    expect(summaryRes.body.userExperienceMetrics.avgCsat).toBe(5);
    expect(summaryRes.body.userExperienceMetrics.npsScore).toBe(100);
    expect(
      summaryRes.body.faz01Comparison.every((row: { status: string }) => row.status === 'PASS'),
    ).toBe(true);

    // Kural kullanım analitiği kontrolü
    const ruleRes = await request(harness.app.getHttpServer())
      .get(`/api/v1/pilot/companies/${SYNTHETIC_IDS.companyA1}/rule-analytics`)
      .set('Cookie', approverA.cookie)
      .expect(200);

    expect(ruleRes.body.totalRules).toBe(1);
    expect(ruleRes.body.totalRuleApplications).toBe(4);
    expect(ruleRes.body.rules[0]).toMatchObject({
      ruleId,
      appliedLineCount: 4,
      overriddenCount: 1,
      overrideRatePct: 25,
      needsTuning: true,
    });
    expect(ruleRes.body.suggestionQuality).toMatchObject({
      totalSuggestions: 1,
      approvedCount: 1,
      acceptanceRatePct: 100,
    });
  });

  it('blocks pilot acceptance fail-closed on ZERO_TOLERANCE_INCIDENT and enforces closure evidence + tenant isolation', async () => {
    harness = await createAuthTestHarness();
    const adminA = await harness.loginAs('admin.a@example.invalid');
    const approverA = await harness.loginAs('approver.a@example.invalid');
    const adminB = await harness.loginAs('admin.b@example.invalid');

    const viewerA = await harness.loginAs('viewer.a@example.invalid');

    // VIEWER rolü bulgu açamaz -> 403 deny-by-default
    await request(harness.app.getHttpServer())
      .post(`/api/v1/pilot/companies/${SYNTHETIC_IDS.companyA1}/defects`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', viewerA.cookie)
      .set(CSRF_HEADER_NAME, viewerA.csrfToken)
      .send({
        category: 'UX_FRICTION',
        severity: 'LOW',
        impactScore: 1,
        title: 'Yetkisiz deneme',
        summary: 'Viewer rolü engellenmelidir.',
      })
      .expect(403);

    // Cross-tenant firma parametresi reddedilir -> 403
    await request(harness.app.getHttpServer())
      .get(`/api/v1/pilot/companies/${SYNTHETIC_IDS.companyB1}/rule-analytics`)
      .set('Cookie', approverA.cookie)
      .expect(403);

    // Sıfır tolerans olayı + normal bulgu kaydet
    const normalDefect = await request(harness.app.getHttpServer())
      .post(`/api/v1/pilot/companies/${SYNTHETIC_IDS.companyA1}/defects`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approverA.cookie)
      .set(CSRF_HEADER_NAME, approverA.csrfToken)
      .send({
        category: 'UX_FRICTION',
        severity: 'LOW',
        impactScore: 2,
        frequencyCount: 1,
        title: 'Klavye kısayol ipucu',
        summary: 'İnceleme ekranında kısa yol ipucu belirginleştirilebilir.',
      })
      .expect(201);

    const ztDefect = await request(harness.app.getHttpServer())
      .post(`/api/v1/pilot/companies/${SYNTHETIC_IDS.companyA1}/defects`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approverA.cookie)
      .set(CSRF_HEADER_NAME, approverA.csrfToken)
      .send({
        category: 'ZERO_TOLERANCE_INCIDENT',
        severity: 'LOW', // Sunucu otomatik CRITICAL yükseltir
        impactScore: 5,
        frequencyCount: 1,
        title: 'Çift işlem şüphesi testi',
        summary: 'Sentetik sıfır tolerans blokaj doğrulama kaydı.',
      })
      .expect(201);

    expect(ztDefect.body.severity).toBe('CRITICAL');
    expect(ztDefect.body.priorityScore).toBeGreaterThan(normalDefect.body.priorityScore);

    // Sıfır tolerans raporu BLOCKED_ZERO_TOLERANCE olmalı
    const ztBlocked = await request(harness.app.getHttpServer())
      .get('/api/v1/pilot/zero-tolerance')
      .set('Cookie', adminA.cookie)
      .expect(200);
    expect(ztBlocked.body.passed).toBe(false);
    expect(ztBlocked.body.status).toBe('BLOCKED_ZERO_TOLERANCE');

    // Tenant B, Tenant A'nın bulgusunu göremez veya güncelleyemez -> izolasyon
    const backlogB = await request(harness.app.getHttpServer())
      .get('/api/v1/pilot/backlog')
      .set('Cookie', adminB.cookie)
      .expect(200);
    expect(backlogB.body).toHaveLength(0);

    await request(harness.app.getHttpServer())
      .patch(`/api/v1/pilot/defects/${ztDefect.body.id}`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminB.cookie)
      .set(CSRF_HEADER_NAME, adminB.csrfToken)
      .send({
        status: 'CLOSED',
        rootCause: 'x',
        remediation: 'y',
        regressionTestRef: 'z',
      })
      .expect(404);

    // Kök neden / regresyon testi olmadan kapatma reddedilir -> 400
    await request(harness.app.getHttpServer())
      .patch(`/api/v1/pilot/defects/${ztDefect.body.id}`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminA.cookie)
      .set(CSRF_HEADER_NAME, adminA.csrfToken)
      .send({
        status: 'CLOSED',
        rootCause: 'Eksik kanıt',
      })
      .expect(400);

    // Kanıtlı kapatma sonrası sıfır tolerans tekrar PASS olur
    await request(harness.app.getHttpServer())
      .patch(`/api/v1/pilot/defects/${ztDefect.body.id}`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminA.cookie)
      .set(CSRF_HEADER_NAME, adminA.csrfToken)
      .send({
        status: 'FIXED_WITH_REGRESSION',
        rootCause: 'Sentetik simülasyon kaydı incelendi',
        remediation: 'Idempotency kilidi doğrulandı',
        regressionTestRef: 'apps/api/test/pilot-telemetry-acceptance-faz15.spec.ts',
      })
      .expect(200);

    const ztRecovered = await request(harness.app.getHttpServer())
      .get('/api/v1/pilot/zero-tolerance')
      .set('Cookie', adminA.cookie)
      .expect(200);
    expect(ztRecovered.body.passed).toBe(true);
    expect(ztRecovered.body.resolvedZeroToleranceDefects).toBe(1);

    // Hedef program uyumluluk matrisi: Standart v1 aktif, Zirve/Logo/Luca kilitli (ADR-0001/0015)
    const matrixRes = await request(harness.app.getHttpServer())
      .get('/api/v1/pilot/compatibility-matrix')
      .set('Cookie', adminA.cookie)
      .expect(200);

    const entries = matrixRes.body.entries as Array<{
      profileCode: string;
      status: string;
      schemaFingerprintSha256: string;
    }>;
    expect(
      entries.some((e) => e.profileCode === 'LEDGERA_STANDARD_XLSX_V1' && e.status === 'ACTIVE'),
    ).toBe(true);
    expect(
      entries.some(
        (e) => e.profileCode === 'LEDGERA_STANDARD_CSV_UTF8_V1' && e.status === 'ACTIVE',
      ),
    ).toBe(true);
    expect(
      entries.some(
        (e) => e.profileCode === 'LEDGERA_STANDARD_CSV_TR_EXCEL_V1' && e.status === 'ACTIVE',
      ),
    ).toBe(true);
    expect(
      entries
        .filter((e) =>
          ['ZIRVE_V1_PENDING', 'LOGO_V1_PENDING', 'LUCA_V1_PENDING'].includes(e.profileCode),
        )
        .every((e) => e.status === 'LOCKED_PENDING_OFFICIAL_TEMPLATE'),
    ).toBe(true);
    expect(entries.every((e) => /^[0-9a-f]{64}$/.test(e.schemaFingerprintSha256))).toBe(true);
  });
});
