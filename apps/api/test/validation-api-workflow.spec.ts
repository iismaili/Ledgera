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

describe('FAZ-08: Validation API, Layered Field Corrections, Duplicate Detection & Tenant Isolation', () => {
  const harnesses: Harness[] = [];

  afterEach(async () => {
    while (harnesses.length > 0) {
      const h = harnesses.pop()!;
      await h.app.close();
    }
  });

  async function uploadAndExtractDoc(
    h: Harness,
    uploader: { cookie: string; csrfToken: string },
    accountant: { cookie: string; csrfToken: string },
    params: {
      companyId: string;
      tenantId: string;
      fileName: string;
      idempotencyKey: string;
      xmlSeed: string;
      documentCategory?:
        | 'PURCHASE_INVOICE'
        | 'SALES_INVOICE'
        | 'DESPATCH_ADVICE'
        | 'RETURN_INVOICE';
      fields: Record<string, { value: string | null; confidence?: string }>;
    },
  ) {
    const content = makeSyntheticXml(params.xmlSeed);
    const hash = sha256(content);
    const init = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${params.companyId}/documents/uploads/init`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, params.idempotencyKey)
      .send({
        fileName: params.fileName,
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
      .post(
        `/api/v1/companies/${params.companyId}/documents/uploads/${init.body.session.id}/complete`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .send({})
      .expect(200);
    const doc = comp.body.document;

    const mappedFields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(params.fields)) {
      mappedFields[k] = {
        value: v.value,
        confidence: v.confidence ?? '1.0000',
        extractor: 'ubl_tr_xml_parser',
        tier: 1,
        source: { page: 1, bbox: null, xpath: `/Invoice/${k}`, rawTextRef: `xml:${k}` },
        verifiedByRule: true,
        supplierHintApplied: false,
      };
    }

    await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${params.companyId}/documents/${doc.id}/extraction/result`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountant.cookie)
      .set(CSRF_HEADER_NAME, accountant.csrfToken)
      .send({
        schemaVersion: '1.0',
        documentId: doc.id,
        tenantId: params.tenantId,
        companyId: params.companyId,
        correlationId: `corr-${params.idempotencyKey}`,
        contentHash: hash,
        extractorVersion: 'ledgera-extract-1.0.0',
        promptVersion: 'v1.0.0',
        documentCategory: params.documentCategory ?? 'PURCHASE_INVOICE',
        categoryConfidence: '0.9900',
        invoiceDirection:
          params.documentCategory === 'DESPATCH_ADVICE' ? 'NON_ACCOUNTING' : 'PURCHASE',
        matchedCompanyTaxNumber: '1000000018',
        selectedTier: 1,
        overallConfidence: '0.9900',
        needsHumanReview: false,
        requiresHumanApproval: true,
        reviewReasons: [],
        fields: mappedFields,
        tierHistory: [
          {
            tier: 1,
            extractor: 'ubl_tr_xml_parser',
            attempted: true,
            exitedHere: true,
            threshold: '0.9800',
            observedConfidence: '0.9900',
            reasonCode: 'UBL_COMPLETE',
            durationMs: 3,
          },
        ],
        costMetrics: {
          aiCallCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          estimatedCostUsd: '0.000000',
          cacheHit: false,
          fallbackUsed: false,
          circuitBreakerState: 'CLOSED',
          pagesSentExternal: 0,
          fieldsSentExternal: [],
        },
        durationMs: 4,
      })
      .expect(200);

    return { doc, hash };
  }

  it('tracks immutable sourceValue, suggestedValue, userCorrectedValue separately and resolves OCR conflicts', async () => {
    const h = await createAuthTestHarness();
    harnesses.push(h);
    const uploaderA = await h.loginAs('uploader.a@example.invalid');
    const accountantA = await h.loginAs('accountant.a@example.invalid');
    const viewerA = await h.loginAs('viewer.a@example.invalid');
    const adminB = await h.loginAs('admin.b@example.invalid');

    // Kural kataloğu uç noktası
    const catRes = await request(h.app.getHttpServer())
      .get('/api/v1/validation/rule-catalog')
      .set('Cookie', viewerA.cookie)
      .expect(200);
    expect(catRes.body.rulesetVersion).toBe('2026.12.1');
    expect(catRes.body.rules.length).toBeGreaterThanOrEqual(25);

    const { doc } = await uploadAndExtractDoc(h, uploaderA, accountantA, {
      companyId: SYNTHETIC_IDS.companyA1,
      tenantId: SYNTHETIC_IDS.tenantA,
      fileName: 'ocr-conflict-01.xml',
      idempotencyKey: 'idem-val-01',
      xmlSeed: 'VAL-CONFLICT-001',
      fields: {
        documentNumber: { value: ' ldg2026000000010 ' },
        ettn: { value: 'bbbbbbbb-1111-4222-8333-000000000010' },
        issueDate: { value: '2026-12-15' },
        supplierTaxNumber: { value: '1234567890' },
        buyerTaxNumber: { value: '1000000018' },
        currency: { value: 'try' },
        taxExclusiveAmount: { value: '1000.00' },
        taxAmount: { value: '200.00', confidence: '0.7200' },
        payableAmount: { value: '1250.00' }, // kasıtlı 50 TL sapma
        vatRate: { value: '20' },
      },
    });

    // 1. Doğrulama: OCR çelişkisi + tutar sapması -> VALIDATION_FAILED
    const val1 = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc.id}/validate`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({
        ocrConflicts: {
          payableAmount: [
            { value: '1250.00', confidence: '0.7800', extractor: 'paddleocr_local', tier: 3 },
            { value: '1200.00', confidence: '0.9200', extractor: 'azure_di', tier: 4 },
          ],
        },
      })
      .expect(200);
    expect(val1.body.documentStatus).toBe('VALIDATION_FAILED');
    expect(val1.body.validation.outcome).toBe('FAILED');
    expect(val1.body.validation.eligibleForJournalEntry).toBe(false);
    expect(val1.body.validation.fieldStates.currency.sourceValue).toBe('try');
    expect(val1.body.validation.fieldStates.currency.suggestedValue).toBe('TRY');
    expect(val1.body.validation.fieldStates.payableAmount.hasOcrConflict).toBe(true);

    // Mutabakatsız belge için fiş uygunluk kapısı 409 döner
    await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc.id}/journal-eligibility-check`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({})
      .expect(409);

    // VIEWER manuel alan düzeltmesi yapamaz (RBAC 403)
    await request(h.app.getHttpServer())
      .patch(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc.id}/fields`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', viewerA.cookie)
      .set(CSRF_HEADER_NAME, viewerA.csrfToken)
      .send({
        corrections: [{ fieldName: 'payableAmount', value: '1200.00', reason: 'Yetkisiz deneme' }],
      })
      .expect(403);

    // Cross-tenant erişim 403
    await request(h.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc.id}/validation`)
      .set('Cookie', adminB.cookie)
      .expect(403);

    // 2. Muhasebe personeli manuel düzeltme yapar -> kaynak değer korunur, doğrulama PASSED olur
    const patchRes = await request(h.app.getHttpServer())
      .patch(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc.id}/fields`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({
        corrections: [
          {
            fieldName: 'payableAmount',
            value: '1200.00',
            reason: 'Orijinal PDF önizlemesinden 1200.00 olarak doğrulandı',
            resolveOcrConflict: true,
          },
          {
            fieldName: 'taxAmount',
            value: '200.00',
            reason: 'KDV tutarı belgeden teyit edildi',
          },
        ],
      })
      .expect(200);

    expect(patchRes.body.documentStatus).toBe('VALIDATED_READY');
    expect(patchRes.body.validation.outcome).toBe('PASSED');
    expect(patchRes.body.validation.eligibleForJournalEntry).toBe(true);
    expect(patchRes.body.validation.requiresHumanApproval).toBe(true);
    // Kaynak değer (immutable) asla ezilmez
    const payableState = patchRes.body.validation.fieldStates.payableAmount;
    expect(payableState.sourceValue).toBe('1250.00');
    expect(payableState.userCorrectedValue).toBe('1200.00');
    expect(payableState.effectiveValue).toBe('1200.00');
    expect(payableState.conflictResolved).toBe(true);
    expect(payableState.validationStatus).toBe('VALID');

    // Fiş uygunluk kapısı artık geçer
    const elig = await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc.id}/journal-eligibility-check`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({})
      .expect(200);
    expect(elig.body.eligibleForJournalEntry).toBe(true);
    expect(elig.body.requiresHumanApproval).toBe(true);
  });

  it('detects ETTN and business-key duplicates, prevents false positives across companies/categories, and blocks despatch journal entries', async () => {
    const h = await createAuthTestHarness();
    harnesses.push(h);
    const uploaderA = await h.loginAs('uploader.a@example.invalid');
    const accountantA = await h.loginAs('accountant.a@example.invalid');

    const baseFields = {
      documentNumber: { value: 'LDG2026000000050' },
      ettn: { value: 'cccccccc-1111-4222-8333-000000000050' },
      issueDate: { value: '2026-12-15' },
      supplierTaxNumber: { value: '1234567890' },
      buyerTaxNumber: { value: '1000000018' },
      currency: { value: 'TRY' },
      taxExclusiveAmount: { value: '500.00' },
      taxAmount: { value: '100.00' },
      payableAmount: { value: '600.00' },
      vatRate: { value: '20' },
    };

    // İlk fatura
    const { doc: doc1 } = await uploadAndExtractDoc(h, uploaderA, accountantA, {
      companyId: SYNTHETIC_IDS.companyA1,
      tenantId: SYNTHETIC_IDS.tenantA,
      fileName: 'dup-orig.xml',
      idempotencyKey: 'idem-dup-1',
      xmlSeed: 'DUP-ORIG-01',
      fields: baseFields,
    });
    const v1 = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc1.id}/validate`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({})
      .expect(200);
    expect(v1.body.validation.outcome).toBe('PASSED');

    // İkinci belge: farklı dosya içeriği ama aynı ETTN -> bloklayıcı mükerrer!
    const { doc: doc2 } = await uploadAndExtractDoc(h, uploaderA, accountantA, {
      companyId: SYNTHETIC_IDS.companyA1,
      tenantId: SYNTHETIC_IDS.tenantA,
      fileName: 'dup-same-ettn.xml',
      idempotencyKey: 'idem-dup-2',
      xmlSeed: 'DUP-SAME-ETTN-02',
      fields: baseFields,
    });
    const v2 = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc2.id}/validate`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({})
      .expect(200);
    expect(v2.body.validation.outcome).toBe('FAILED');
    expect(v2.body.validation.duplicates[0].matchKind).toBe('EXACT_ETTN_UUID');
    expect(
      v2.body.validation.findings.some(
        (f: { code: string }) => f.code === 'VAL_DUPLICATE_EXACT_BLOCKING',
      ),
    ).toBe(true);

    // Üçüncü belge: aynı gün, aynı satıcı, aynı tutar, farklı belge no/ETTN -> olası mükerrer (uyarı, yanlış pozitif çözülebilir)
    const { doc: doc3 } = await uploadAndExtractDoc(h, uploaderA, accountantA, {
      companyId: SYNTHETIC_IDS.companyA1,
      tenantId: SYNTHETIC_IDS.tenantA,
      fileName: 'dup-partial.xml',
      idempotencyKey: 'idem-dup-3',
      xmlSeed: 'DUP-PARTIAL-03',
      fields: {
        ...baseFields,
        documentNumber: { value: 'LDG2026000000051' },
        ettn: { value: 'cccccccc-1111-4222-8333-000000000051' },
      },
    });
    const v3 = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc3.id}/validate`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({})
      .expect(200);
    expect(v3.body.validation.outcome).toBe('NEEDS_REVIEW');
    expect(v3.body.validation.duplicates[0].matchKind).toBe('POSSIBLE_DUPLICATE_PARTIAL');

    // Kullanıcı gerekçe ile yanlış pozitif işaretler -> PASSED olur
    const resolved = await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc3.id}/duplicate-resolution`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({
        matchedDocumentId: doc1.id,
        action: 'MARKED_FALSE_POSITIVE',
        reason: 'Aynı gün kesilen ikinci ayrı teslimat faturası doğrulandı',
      })
      .expect(200);
    expect(resolved.body.validation.outcome).toBe('PASSED');

    // Dördüncü belge: İrsaliye (DESPATCH_ADVICE) aynı belge numarasıyla gelse bile yanlış pozitif vermez
    // ve tek başına fiş üretimine izin vermez (ADR-0001)
    const { doc: despatchDoc } = await uploadAndExtractDoc(h, uploaderA, accountantA, {
      companyId: SYNTHETIC_IDS.companyA1,
      tenantId: SYNTHETIC_IDS.tenantA,
      fileName: 'irsaliye-01.xml',
      idempotencyKey: 'idem-desp-1',
      xmlSeed: 'DESP-001',
      documentCategory: 'DESPATCH_ADVICE',
      fields: {
        documentNumber: { value: 'LDG2026000000050' },
        ettn: { value: 'dddddddd-1111-4222-8333-000000000050' },
        issueDate: { value: '2026-12-15' },
      },
    });
    const vDesp = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${despatchDoc.id}/validate`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({})
      .expect(200);
    expect(vDesp.body.documentStatus).toBe('CLASSIFIED_NO_ENTRY');
    expect(vDesp.body.validation.outcome).toBe('CLASSIFIED_NO_ENTRY');
    expect(vDesp.body.validation.eligibleForJournalEntry).toBe(false);
    expect(vDesp.body.validation.duplicates).toHaveLength(0);

    const despGate = await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${despatchDoc.id}/journal-eligibility-check`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({})
      .expect(409);
    expect(despGate.body.error.code).toBe('DESPATCH_NO_STANDALONE_JOURNAL_ENTRY');
  });
});
