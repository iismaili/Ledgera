import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER_NAME, IDEMPOTENCY_KEY_HEADER } from '@ledgera/contracts';
import {
  ALLOWED_ORIGIN,
  createAuthTestHarness,
  SYNTHETIC_IDS,
  type Harness,
} from './helpers/auth-test-harness.js';
import { makeSyntheticXml, sha256 } from './helpers/synthetic-files.js';

describe('FAZ-07: Tiered Extraction Queue, Cache, Supplier Profiles, Quotas, RBAC & Tenant Isolation', () => {
  const harnesses: Harness[] = [];

  afterEach(async () => {
    while (harnesses.length > 0) {
      const h = harnesses.pop()!;
      await h.app.close();
    }
  });

  async function uploadCleanXml(
    h: Harness,
    session: { cookie: string; csrfToken: string },
    companyId: string,
    fileName: string,
    idempotencyKey: string,
    invoiceId: string,
  ) {
    const content = makeSyntheticXml(invoiceId);
    const hash = sha256(content);
    const init = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${companyId}/documents/uploads/init`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', session.cookie)
      .set(CSRF_HEADER_NAME, session.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, idempotencyKey)
      .send({
        fileName,
        mimeType: 'application/xml',
        sizeBytes: content.length,
        sha256: hash,
      })
      .expect(201);
    await h.objectStorage.simulateClientPresignedUpload(
      init.body.uploadInstruction.uploadToken,
      content,
    );
    const comp = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${companyId}/documents/uploads/${init.body.session.id}/complete`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', session.cookie)
      .set(CSRF_HEADER_NAME, session.csrfToken)
      .send({})
      .expect(200);
    return { doc: comp.body.document, hash };
  }

  function makeValidExtractionPayload(params: {
    tenantId: string;
    companyId: string;
    documentId: string;
    contentHash: string;
    selectedTier?: 1 | 2 | 3 | 4;
    aiCallCount?: number;
    estimatedCostUsd?: string;
    needsHumanReview?: boolean;
  }) {
    const tier = params.selectedTier ?? 1;
    const aiCallCount = params.aiCallCount ?? 0;
    const estimatedCostUsd = params.estimatedCostUsd ?? '0.000000';
    return {
      schemaVersion: '1.0',
      documentId: params.documentId,
      tenantId: params.tenantId,
      companyId: params.companyId,
      correlationId: 'corr-faz07-api-001',
      contentHash: params.contentHash,
      extractorVersion: 'ledgera-extract-1.0.0',
      promptVersion: 'v1.0.0',
      documentCategory: 'SALES_INVOICE',
      categoryConfidence: '0.9900',
      invoiceDirection: 'SALES',
      matchedCompanyTaxNumber: '1111111111',
      selectedTier: tier,
      overallConfidence: '1.0000',
      needsHumanReview: params.needsHumanReview ?? false,
      requiresHumanApproval: true,
      reviewReasons: params.needsHumanReview ? ['LOW_CONFIDENCE_FIELDS:taxAmount'] : [],
      fields: {
        payableAmount: {
          value: '1200.00',
          confidence: '1.0000',
          extractor: 'ubl_tr_xml_parser',
          tier,
          source: {
            page: null,
            bbox: null,
            xpath: '/Invoice/LegalMonetaryTotal/PayableAmount',
            rawTextRef: 'xml:/Invoice/LegalMonetaryTotal/PayableAmount',
          },
          verifiedByRule: true,
          supplierHintApplied: false,
        },
      },
      tierHistory: [
        {
          tier,
          extractor: 'ubl_tr_xml_parser',
          attempted: true,
          exitedHere: true,
          threshold: '0.9800',
          observedConfidence: '1.0000',
          reasonCode: 'UBL_DETERMINISTIC_COMPLETE',
          durationMs: 4,
        },
      ],
      costMetrics: {
        aiCallCount,
        inputTokens: aiCallCount > 0 ? 450 : 0,
        outputTokens: aiCallCount > 0 ? 90 : 0,
        estimatedCostUsd,
        cacheHit: false,
        fallbackUsed: false,
        circuitBreakerState: 'CLOSED',
        pagesSentExternal: aiCallCount > 0 ? 1 : 0,
        fieldsSentExternal: aiCallCount > 0 ? ['taxAmount'] : [],
      },
      durationMs: 6,
    };
  }

  it('enqueues idempotent extraction, records validated result, serves Tier 0 cache hit, and reports tenant metrics', async () => {
    const h = await createAuthTestHarness();
    harnesses.push(h);
    const uploaderA = await h.loginAs('uploader.a@example.invalid');
    const accountantA = await h.loginAs('accountant.a@example.invalid');
    const adminA = await h.loginAs('admin.a@example.invalid');
    const viewerA = await h.loginAs('viewer.a@example.invalid');
    const adminB = await h.loginAs('admin.b@example.invalid');

    const { doc: doc1, hash } = await uploadCleanXml(
      h,
      uploaderA,
      SYNTHETIC_IDS.companyA1,
      'fatura-01.xml',
      'idem-ex-up-01',
      'EX-2026-001',
    );

    // VIEWER çıkarım başlatamaz (RBAC 403)
    await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc1.id}/extract`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', viewerA.cookie)
      .set(CSRF_HEADER_NAME, viewerA.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'idem-viewer-blocked')
      .send({})
      .expect(403);

    // 1. Kuyruğa ekleme (idempotent)
    const q1 = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc1.id}/extract`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploaderA.cookie)
      .set(CSRF_HEADER_NAME, uploaderA.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'idem-extract-job-001')
      .send({})
      .expect(202);
    expect(q1.body.queued).toBe(true);
    expect(q1.body.deduplicated).toBe(false);
    expect(q1.body.queueName).toBe('ledgera.documents.xml');

    // Aynı idempotency key ile ikinci çağrı tekrar mesaj eklemez
    const q2 = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc1.id}/extract`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploaderA.cookie)
      .set(CSRF_HEADER_NAME, uploaderA.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'idem-extract-job-001')
      .send({})
      .expect(202);
    expect(q2.body.deduplicated).toBe(true);

    // İnsan onayı kapısını atlamaya çalışan sonuç reddedilir (400)
    const badApproval = makeValidExtractionPayload({
      tenantId: SYNTHETIC_IDS.tenantA,
      companyId: SYNTHETIC_IDS.companyA1,
      documentId: doc1.id,
      contentHash: hash,
    });
    await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc1.id}/extraction/result`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({ ...badApproval, requiresHumanApproval: false })
      .expect(400);

    // Geçerli çıkarım sonucunu kaydet
    const rec = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc1.id}/extraction/result`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send(badApproval)
      .expect(200);
    expect(rec.body.status).toBe('EXTRACTED_DRAFT');
    expect(rec.body.extraction.requiresHumanApproval).toBe(true);

    // VIEWER çıkarım sonucunu okuyabilir
    const getRes = await request(h.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc1.id}/extraction`)
      .set('Cookie', viewerA.cookie)
      .expect(200);
    expect(getRes.body.extraction.fields.payableAmount.value).toBe('1200.00');
    expect(getRes.body.jobRuns).toHaveLength(1);
    expect(getRes.body.jobRuns[0].status).toBe('SUCCEEDED');

    // Cross-tenant erişim engellenir (403)
    await request(h.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc1.id}/extraction`)
      .set('Cookie', adminB.cookie)
      .expect(403);

    // Aynı tenant içinde farklı firmaya yüklenen aynı hash'li belgede Kademe 0 önbellek isabeti ($0)
    await h.store.upsertCompanyMembership({
      id: '99999999-0000-4000-8000-000000000022',
      tenantId: SYNTHETIC_IDS.tenantA,
      companyId: SYNTHETIC_IDS.companyA2,
      userId: SYNTHETIC_IDS.adminA,
      role: 'UPLOADER',
      maxApprovalAmount: null,
      canExportApproved: false,
      status: 'ACTIVE',
      createdAt: new Date('2026-12-20T12:00:00.000Z'),
      updatedAt: new Date('2026-12-20T12:00:00.000Z'),
    });
    const { doc: doc2 } = await uploadCleanXml(
      h,
      adminA,
      SYNTHETIC_IDS.companyA2,
      'fatura-01-kopya.xml',
      'idem-ex-up-02',
      'EX-2026-001',
    );
    const cacheRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA2}/documents/${doc2.id}/extract`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminA.cookie)
      .set(CSRF_HEADER_NAME, adminA.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'idem-extract-job-002')
      .send({})
      .expect(202);
    expect(cacheRes.body.cacheHit).toBe(true);
    expect(cacheRes.body.queued).toBe(false);
    expect(cacheRes.body.extraction.selectedTier).toBe(0);
    expect(cacheRes.body.extraction.costMetrics.estimatedCostUsd).toBe('0.000000');

    // Tenant metrik uç noktası
    const metricsRes = await request(h.app.getHttpServer())
      .get('/api/v1/tenants/current/extraction-metrics')
      .set('Cookie', adminA.cookie)
      .expect(200);
    expect(metricsRes.body.totalExtractions).toBe(2);
    expect(metricsRes.body.tierDistribution['0']).toBe(1);
    expect(metricsRes.body.tierDistribution['1']).toBe(1);
    expect(metricsRes.body.cacheHits).toBe(1);
    expect(metricsRes.body.totalEstimatedCostUsd).toBe('0.00');
  });

  it('enforces quota hold when external AI is disabled and manages supplier profiles without auto-approval', async () => {
    const h = await createAuthTestHarness();
    harnesses.push(h);
    const uploaderA = await h.loginAs('uploader.a@example.invalid');
    const accountantA = await h.loginAs('accountant.a@example.invalid');
    const viewerA = await h.loginAs('viewer.a@example.invalid');

    const { doc, hash } = await uploadCleanXml(
      h,
      uploaderA,
      SYNTHETIC_IDS.companyA1,
      'fatura-quota.xml',
      'idem-ex-q-01',
      'EX-2026-Q1',
    );

    // Tenant A'da externalAiEnabled=false olduğu için ücretli AI sonucu QUOTA_HOLD durumuna alınır (belge kaybolmaz)
    const paidPayload = makeValidExtractionPayload({
      tenantId: SYNTHETIC_IDS.tenantA,
      companyId: SYNTHETIC_IDS.companyA1,
      documentId: doc.id,
      contentHash: hash,
      selectedTier: 4,
      aiCallCount: 1,
      estimatedCostUsd: '0.020000',
    });
    const rec = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc.id}/extraction/result`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send(paidPayload)
      .expect(200);
    expect(rec.body.status).toBe('QUOTA_HOLD');
    expect(rec.body.extraction.needsHumanReview).toBe(true);

    // Tedarikçi profili: autoApproveAllowed=true kesinlikle reddedilir
    await request(h.app.getHttpServer())
      .put(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/supplier-profiles/9876543210`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({
        supplierName: 'Sentetik Tedarikçi A.Ş.',
        defaultVatRate: '20',
        autoApproveAllowed: true,
      })
      .expect(400);

    // Geçerli tedarikçi profili ipucu kaydı
    const sp = await request(h.app.getHttpServer())
      .put(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/supplier-profiles/9876543210`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({
        supplierName: 'Sentetik Tedarikçi A.Ş.',
        defaultDocumentCategory: 'PURCHASE_INVOICE',
        defaultVatRate: '20',
        defaultCurrency: 'TRY',
        defaultExpenseAccountCode: '770.01',
      })
      .expect(200);
    expect(sp.body.autoApproveAllowed).toBe(false);
    expect(sp.body.approvedSampleCount).toBe(1);

    // VIEWER tedarikçi profillerini listeleyebilir ama güncelleyemez
    const listRes = await request(h.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/supplier-profiles`)
      .set('Cookie', viewerA.cookie)
      .expect(200);
    expect(listRes.body.data).toHaveLength(1);

    await request(h.app.getHttpServer())
      .put(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/supplier-profiles/9876543210`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', viewerA.cookie)
      .set(CSRF_HEADER_NAME, viewerA.csrfToken)
      .send({ supplierName: 'Yetkisiz Deneme' })
      .expect(403);
  });
});
