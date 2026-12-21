import { createHash } from 'node:crypto';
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

describe('FAZ-13 E2E Kritik İş Akışı: Yükleme -> Çıkarım -> Doğrulama -> Kural -> Fiş -> Onay -> Export -> İndirme', () => {
  let harness: Harness | null = null;

  afterEach(async () => {
    if (harness) {
      await harness.app.close();
      harness = null;
    }
  });

  it('executes full invoice lifecycle with idempotency, double-entry prevention, signed download, and manifest SHA-256 verification', async () => {
    harness = await createAuthTestHarness({ enableHsts: true });
    const uploader = await harness.loginAs('uploader.a@example.invalid');
    const accountant = await harness.loginAs('accountant.a@example.invalid');
    const approverBase = await harness.loginAs('approver.a@example.invalid');
    const approver = await harness.stepUpWithPassword(approverBase);

    const companyBase = `/api/v1/companies/${SYNTHETIC_IDS.companyA1}`;

    // 1. TDHP hesap planı + cari + muhasebe kuralı oluştur ve yayınla
    await request(harness.app.getHttpServer())
      .post(`${companyBase}/chart-of-accounts/seed-tdhp`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountant.cookie)
      .set(CSRF_HEADER_NAME, accountant.csrfToken)
      .send({})
      .expect(200);

    await request(harness.app.getHttpServer())
      .post(`${companyBase}/counterparties`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountant.cookie)
      .set(CSRF_HEADER_NAME, accountant.csrfToken)
      .send({
        taxNumber: '1234567890',
        legalName: 'Sentetik Enerji Hizmetleri A.Ş.',
        role: 'SUPPLIER',
        accountCode: '320.01.001',
      })
      .expect(201);

    const ruleRes = await request(harness.app.getHttpServer())
      .post(`${companyBase}/accounting-rules`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountant.cookie)
      .set(CSRF_HEADER_NAME, accountant.csrfToken)
      .send({
        name: 'FAZ-13 E2E Sentetik Enerji Gider Kuralı',
        ruleType: 'SUPPLIER_ACCOUNT',
        priority: 10,
        effectiveFrom: '2026-01-01',
        conditions: {
          documentCategories: ['PURCHASE_INVOICE'],
          invoiceDirections: ['PURCHASE'],
          supplierTaxNumber: '1234567890',
        },
        actions: { primaryAccountCode: '770.01' },
        changeReason: 'FAZ-13 E2E kuralı',
      })
      .expect(201);

    await request(harness.app.getHttpServer())
      .post(`${companyBase}/accounting-rules/${ruleRes.body.id}/publish`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set(CSRF_HEADER_NAME, approver.csrfToken)
      .send({ approvalNote: 'E2E kural yayını onaylandı' })
      .expect(200);

    // 2. Sentetik XML yükleme + idempotency tekrarı (aynı anahtar yeni belge açmaz)
    const xmlContent = makeSyntheticXml('E2E-FAZ13-0001');
    const xmlHash = sha256(xmlContent);

    const init1 = await request(harness.app.getHttpServer())
      .post(`${companyBase}/documents/uploads/init`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'e2e-upload-idem-001')
      .send({
        fileName: 'e2e-sentetik-fatura-001.xml',
        mimeType: 'application/xml',
        sizeBytes: xmlContent.length,
        sha256: xmlHash,
      })
      .expect(201);

    // Aynı Idempotency-Key ile tekrar çağrı aynı oturumu döndürmeli
    const initReplay = await request(harness.app.getHttpServer())
      .post(`${companyBase}/documents/uploads/init`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'e2e-upload-idem-001')
      .send({
        fileName: 'e2e-sentetik-fatura-001.xml',
        mimeType: 'application/xml',
        sizeBytes: xmlContent.length,
        sha256: xmlHash,
      })
      .expect(201);
    expect(initReplay.body.session.id).toBe(init1.body.session.id);

    await harness.objectStorage.simulateClientPresignedUpload(
      init1.body.uploadInstruction.uploadToken,
      xmlContent,
    );

    const complete1 = await request(harness.app.getHttpServer())
      .post(`${companyBase}/documents/uploads/${init1.body.session.id}/complete`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .send({})
      .expect(200);
    const docId = complete1.body.document.id as string;
    expect(complete1.body.document.status).toBe('READY_FOR_PROCESSING');

    // Farklı Idempotency-Key ile aynı SHA-256 içerikli dosya yüklenirse mükerrer (duplicate) yakalanmalı
    const dupInit = await request(harness.app.getHttpServer())
      .post(`${companyBase}/documents/uploads/init`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'e2e-upload-idem-002-dup')
      .send({
        fileName: 'e2e-sentetik-fatura-001-kopya.xml',
        mimeType: 'application/xml',
        sizeBytes: xmlContent.length,
        sha256: xmlHash,
      })
      .expect(201);
    await harness.objectStorage.simulateClientPresignedUpload(
      dupInit.body.uploadInstruction.uploadToken,
      xmlContent,
    );
    const dupComplete = await request(harness.app.getHttpServer())
      .post(`${companyBase}/documents/uploads/${dupInit.body.session.id}/complete`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploader.cookie)
      .set(CSRF_HEADER_NAME, uploader.csrfToken)
      .send({})
      .expect(200);
    expect(dupComplete.body.deduplicated).toBe(true);
    expect(dupComplete.body.document.status).toBe('DUPLICATE_SKIPPED');
    expect(dupComplete.body.document.deduplicatedFromDocumentId).toBe(docId);

    // 3. Kademe 1 (UBL XML) çıkarım sonucu kaydı
    const fieldWrap = (value: string) => ({
      value,
      confidence: '1.0000',
      extractor: 'ubl_tr_xml_parser',
      tier: 1,
      source: { page: 1, bbox: null, xpath: '/Invoice', rawTextRef: 'xml' },
      verifiedByRule: true,
      supplierHintApplied: false,
    });

    await request(harness.app.getHttpServer())
      .post(`${companyBase}/documents/${docId}/extraction/result`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountant.cookie)
      .set(CSRF_HEADER_NAME, accountant.csrfToken)
      .send({
        schemaVersion: '1.0',
        documentId: docId,
        tenantId: SYNTHETIC_IDS.tenantA,
        companyId: SYNTHETIC_IDS.companyA1,
        correlationId: 'corr-e2e-faz13-001',
        contentHash: xmlHash,
        extractorVersion: 'ledgera-extract-1.0.0',
        promptVersion: 'v1.0.0',
        documentCategory: 'PURCHASE_INVOICE',
        categoryConfidence: '0.9900',
        invoiceDirection: 'PURCHASE',
        matchedCompanyTaxNumber: '1000000018',
        selectedTier: 1,
        overallConfidence: '0.9900',
        needsHumanReview: false,
        requiresHumanApproval: true,
        reviewReasons: [],
        fields: {
          documentNumber: fieldWrap('LDG2026000000013'),
          ettn: fieldWrap('e2e13131-1111-4222-8333-000000000013'),
          issueDate: fieldWrap('2026-12-19'),
          supplierTaxNumber: fieldWrap('1234567890'),
          buyerTaxNumber: fieldWrap('1000000018'),
          currency: fieldWrap('TRY'),
          taxExclusiveAmount: fieldWrap('1500.00'),
          taxAmount: fieldWrap('300.00'),
          payableAmount: fieldWrap('1800.00'),
          vatRate: fieldWrap('20'),
        },
        tierHistory: [
          {
            tier: 1,
            extractor: 'ubl_tr_xml_parser',
            attempted: true,
            exitedHere: true,
            threshold: '0.9800',
            observedConfidence: '0.9900',
            reasonCode: 'UBL_COMPLETE',
            durationMs: 2,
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
        durationMs: 3,
      })
      .expect(200);

    // 4. Deterministik doğrulama ve mutabakat
    const valRes = await request(harness.app.getHttpServer())
      .post(`${companyBase}/documents/${docId}/validate`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountant.cookie)
      .set(CSRF_HEADER_NAME, accountant.csrfToken)
      .send({})
      .expect(200);
    expect(valRes.body.validation.outcome).toBe('PASSED');
    expect(valRes.body.validation.eligibleForJournalEntry).toBe(true);

    // 5. Yevmiye fişi taslağı üretimi (borç == alacak)
    const draftRes = await request(harness.app.getHttpServer())
      .post(`${companyBase}/journal-drafts`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountant.cookie)
      .set(CSRF_HEADER_NAME, accountant.csrfToken)
      .send({
        recordType: 'JOURNAL_ENTRY',
        documentId: docId,
        overallConfidence: '0.9900',
        reconciliationStatus: 'PASSED',
        description: 'FAZ-13 E2E Elektrik Gideri',
        documentInput: {
          documentNumber: 'LDG2026000000013',
          issueDate: '2026-12-19',
          documentCategory: 'PURCHASE_INVOICE',
          invoiceDirection: 'PURCHASE',
          paymentMethod: 'CREDIT_ACCOUNT',
          counterpartyTaxNumber: '1234567890',
          counterpartyName: 'Sentetik Enerji Hizmetleri A.Ş.',
          currency: 'TRY',
          payableAmount: '1800.00',
          lines: [
            {
              lineNumber: 1,
              description: 'Elektrik tüketim bedeli',
              quantity: '1',
              lineExtensionAmount: '1500.00',
              vatRate: '20',
              vatAmount: '300.00',
              withholdingAmount: '0.00',
            },
          ],
        },
      })
      .expect(201);
    const draft = draftRes.body.draft;
    expect(draft.totalDebit).toBe('1800.00');
    expect(draft.totalCredit).toBe('1800.00');
    expect(draft.totalDebit).toBe(draft.totalCredit);

    // Aynı belge için ikinci taslak oluşturma (çift kayıt önleme) idempotent / reddedilmeli
    const dupDraftRes = await request(harness.app.getHttpServer())
      .post(`${companyBase}/journal-drafts`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountant.cookie)
      .set(CSRF_HEADER_NAME, accountant.csrfToken)
      .send({
        recordType: 'JOURNAL_ENTRY',
        documentId: docId,
        overallConfidence: '0.9900',
        reconciliationStatus: 'PASSED',
        description: 'Çift kayıt denemesi',
        documentInput: {
          documentNumber: 'LDG2026000000013',
          issueDate: '2026-12-19',
          documentCategory: 'PURCHASE_INVOICE',
          invoiceDirection: 'PURCHASE',
          paymentMethod: 'CREDIT_ACCOUNT',
          counterpartyTaxNumber: '1234567890',
          counterpartyName: 'Sentetik Enerji Hizmetleri A.Ş.',
          currency: 'TRY',
          payableAmount: '1800.00',
          lines: [
            {
              lineNumber: 1,
              description: 'Elektrik tüketim bedeli',
              quantity: '1',
              lineExtensionAmount: '1500.00',
              vatRate: '20',
              vatAmount: '300.00',
              withholdingAmount: '0.00',
            },
          ],
        },
      });
    expect([200, 409]).toContain(dupDraftRes.status);
    if (dupDraftRes.status === 200) {
      expect(dupDraftRes.body.draft.id).toBe(draft.id);
    }

    // 6. Onay öncesi export engeli (insan onayı değişmezi)
    await request(harness.app.getHttpServer())
      .post(`${companyBase}/exports`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set(CSRF_HEADER_NAME, approver.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'e2e-export-unapproved-001')
      .send({
        profileCode: 'LEDGERA_STANDARD_XLSX_V1',
        draftIds: [draft.id],
      })
      .expect(409);

    // 7. İnsan onayı (approver + step-up)
    const approveRes = await request(harness.app.getHttpServer())
      .post(`${companyBase}/journal-drafts/${draft.id}/approve`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set(CSRF_HEADER_NAME, approver.csrfToken)
      .send({
        expectedVersion: draft.version,
        reason: 'E2E onay doğrulaması',
      })
      .expect(200);
    expect(approveRes.body.status).toBe('APPROVED');

    // 8. Export üretimi + idempotency tekrarında çift export oluşmaması
    const exp1 = await request(harness.app.getHttpServer())
      .post(`${companyBase}/exports`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set(CSRF_HEADER_NAME, approver.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'e2e-export-xlsx-001')
      .send({
        profileCode: 'LEDGERA_STANDARD_XLSX_V1',
        draftIds: [draft.id],
      })
      .expect(201);

    const expReplay = await request(harness.app.getHttpServer())
      .post(`${companyBase}/exports`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set(CSRF_HEADER_NAME, approver.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'e2e-export-xlsx-001')
      .send({
        profileCode: 'LEDGERA_STANDARD_XLSX_V1',
        draftIds: [draft.id],
      })
      .expect(201);
    expect(expReplay.body.job.id).toBe(exp1.body.job.id);
    expect(exp1.body.job.manifest.totalDebit).toBe('1800.00');
    expect(exp1.body.job.manifest.totalCredit).toBe('1800.00');

    // 9. Süreli imzalı indirme bağlantısı + güvenli indirme başlıkları + SHA-256 doğrulama
    const linkRes = await request(harness.app.getHttpServer())
      .post(`${companyBase}/exports/${exp1.body.job.id}/download-link`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set(CSRF_HEADER_NAME, approver.csrfToken)
      .send({})
      .expect(200);
    expect(linkRes.body.expiresInSeconds).toBeLessThanOrEqual(120);

    const dlRes = await request(harness.app.getHttpServer())
      .get(
        `${companyBase}/exports/${exp1.body.job.id}/download?token=${encodeURIComponent(linkRes.body.downloadToken)}`,
      )
      .set('Cookie', approver.cookie)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);

    expect(dlRes.headers['content-disposition']).toMatch(/^attachment;/);
    expect(dlRes.headers['x-content-type-options']).toBe('nosniff');
    expect(dlRes.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
    const actualSha256 = createHash('sha256')
      .update(dlRes.body as Buffer)
      .digest('hex');
    expect(actualSha256).toBe(exp1.body.job.manifest.fileSha256);

    // 10. İçe aktarma onayı (kullanıcı onayıyla IMPORT_CONFIRMED işaretleme)
    const confirmRes = await request(harness.app.getHttpServer())
      .post(`${companyBase}/exports/${exp1.body.job.id}/confirm-imported`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set(CSRF_HEADER_NAME, approver.csrfToken)
      .send({
        targetApplicationName: 'Sentetik Test Muhasebe Programı',
        confirmImportNote: 'E2E mizan toplamları (1800.00 TRY) doğrulandı.',
        verifiedTotalMatch: true,
      })
      .expect(200);
    expect(confirmRes.body.job.status).toBe('IMPORT_CONFIRMED');
    expect(confirmRes.body.markedExportedDraftIds).toContain(draft.id);
  });
});
