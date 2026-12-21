import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER_NAME, IDEMPOTENCY_KEY_HEADER } from '@ledgera/contracts';
import {
  ALLOWED_ORIGIN,
  createAuthTestHarness,
  SYNTHETIC_IDS,
  type Harness,
} from './helpers/auth-test-harness.js';

async function seedCompanyA1RulesAndCreateDraft(
  h: Harness,
  accountant: { cookie: string; csrfToken: string },
  approver: { cookie: string; csrfToken: string },
  options?: {
    approve?: boolean;
    documentNumber?: string;
    recordType?: 'JOURNAL_ENTRY' | 'DISPATCH_NOTE';
    description?: string;
  },
) {
  await request(h.app.getHttpServer())
    .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/chart-of-accounts/seed-tdhp`)
    .set('Origin', ALLOWED_ORIGIN)
    .set('Cookie', accountant.cookie)
    .set(CSRF_HEADER_NAME, accountant.csrfToken)
    .send({})
    .expect(200);

  await request(h.app.getHttpServer())
    .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/counterparties`)
    .set('Origin', ALLOWED_ORIGIN)
    .set('Cookie', accountant.cookie)
    .set(CSRF_HEADER_NAME, accountant.csrfToken)
    .send({
      taxNumber: '4444444444',
      legalName: 'Sentetik Bulut Sunucu A.Ş.',
      role: 'SUPPLIER',
      accountCode: '320.01.001',
    });

  const ruleRes = await request(h.app.getHttpServer())
    .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/accounting-rules`)
    .set('Origin', ALLOWED_ORIGIN)
    .set('Cookie', accountant.cookie)
    .set(CSRF_HEADER_NAME, accountant.csrfToken)
    .send({
      name: `Export Test Kuralı ${randomUUID().slice(0, 6)}`,
      ruleType: 'SUPPLIER_ACCOUNT',
      priority: 10,
      effectiveFrom: '2026-01-01',
      conditions: {
        documentCategories: ['PURCHASE_INVOICE'],
        invoiceDirections: ['PURCHASE'],
        supplierTaxNumber: '4444444444',
      },
      actions: { primaryAccountCode: '770.01' },
      changeReason: 'FAZ-11 export testi',
    })
    .expect(201);

  await request(h.app.getHttpServer())
    .post(
      `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/accounting-rules/${ruleRes.body.id}/publish`,
    )
    .set('Origin', ALLOWED_ORIGIN)
    .set('Cookie', approver.cookie)
    .set(CSRF_HEADER_NAME, approver.csrfToken)
    .send({ approvalNote: 'FAZ-11 test yayını' })
    .expect(200);

  const docNo = options?.documentNumber ?? `000${Math.floor(10000 + Math.random() * 89999)}`;
  const isDispatch = options?.recordType === 'DISPATCH_NOTE';
  const createRes = await request(h.app.getHttpServer())
    .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts`)
    .set('Origin', ALLOWED_ORIGIN)
    .set('Cookie', accountant.cookie)
    .set(CSRF_HEADER_NAME, accountant.csrfToken)
    .send({
      recordType: isDispatch ? 'DISPATCH_NOTE' : 'JOURNAL_ENTRY',
      documentId: randomUUID(),
      overallConfidence: '0.9900',
      reconciliationStatus: 'PASSED',
      description: options?.description ?? '=CMD|Sentetik Fatura Açıklaması',
      documentInput: {
        documentNumber: docNo,
        issueDate: '2026-12-18',
        documentCategory: isDispatch ? 'DESPATCH_ADVICE' : 'PURCHASE_INVOICE',
        invoiceDirection: isDispatch ? 'NON_ACCOUNTING' : 'PURCHASE',
        paymentMethod: 'CREDIT_ACCOUNT',
        counterpartyTaxNumber: '4444444444',
        counterpartyName: 'Sentetik Bulut Sunucu A.Ş.',
        currency: 'TRY',
        payableAmount: '1200.00',
        lines: [
          {
            lineNumber: 1,
            description: options?.description ?? '=CMD|Sentetik Gider Kalemi',
            quantity: '1',
            lineExtensionAmount: '1000.00',
            vatRate: '20',
            vatAmount: '200.00',
            withholdingAmount: '0.00',
          },
        ],
      },
      ...(isDispatch
        ? {
            dispatchNotePayload: {
              dispatchNumber: docNo,
              issueDate: '2026-12-18',
              shipperTaxNumber: '4444444444',
              recipientTaxNumber: '1111111111',
              recipientName: 'Sentetik Alfa',
              items: [
                { lineNumber: 1, description: 'Test Malzeme', quantity: '1', unitCode: 'C62' },
              ],
            },
          }
        : {}),
    })
    .expect(201);

  let draft = createRes.body.draft;
  if (options?.approve && !isDispatch) {
    // Satır 1 açıklamasını formül enjeksiyonu testi için '=' ile başlat (uçtan uca nötralizasyon testi)
    const editedLines = (draft.lines as Array<Record<string, unknown>>).map((line, idx) => ({
      lineNumber: line.lineNumber,
      accountCode: line.accountCode,
      accountName: line.accountName,
      description: idx === 0 ? '=CMD|Sentetik Enjeksiyon Testi' : line.description,
      debit: line.debit,
      credit: line.credit,
      sourceDocumentLineNumber: line.sourceDocumentLineNumber ?? null,
      sourceField: line.sourceField,
      sourceFieldRef: line.sourceFieldRef ?? null,
      mappingSource: line.mappingSource,
      appliedRuleId: line.appliedRuleId ?? null,
      appliedRuleVersionId: line.appliedRuleVersionId ?? null,
      appliedRuleVersionNumber: line.appliedRuleVersionNumber ?? null,
      appliedRuleName: line.appliedRuleName ?? null,
      ruleTrace: line.ruleTrace,
    }));
    const patchRes = await request(h.app.getHttpServer())
      .patch(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${draft.id}`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountant.cookie)
      .set(CSRF_HEADER_NAME, accountant.csrfToken)
      .send({
        expectedVersion: draft.version,
        lines: editedLines,
        reason: 'Formül enjeksiyonu uçtan uca testi için açıklama güncellemesi',
      })
      .expect(200);
    draft = patchRes.body;

    const approveRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${draft.id}/approve`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set(CSRF_HEADER_NAME, approver.csrfToken)
      .send({
        expectedVersion: draft.version,
        reason: 'FAZ-11 export testi için onaylandı',
      })
      .expect(200);
    draft = approveRes.body;
  }
  return draft as { id: string; version: number; status: string; documentNumber: string };
}

describe('FAZ-11 Export Workflow, Approval Gate, Signed Download, Async Queue & Tenant Security', () => {
  let harness: Harness | null = null;

  afterEach(async () => {
    if (harness) {
      await harness.app.close();
      harness = null;
    }
  });

  it('blocks unapproved drafts, dispatch notes, unknown profiles, and locked Zirve profile', async () => {
    harness = await createAuthTestHarness();
    const accountant = await harness.loginAs('accountant.a@example.invalid');
    const approverBase = await harness.loginAs('approver.a@example.invalid');
    const approver = await harness.stepUpWithPassword(approverBase);

    const unapprovedDraft = await seedCompanyA1RulesAndCreateDraft(harness, accountant, approver, {
      approve: false,
    });
    const dispatchDraft = await seedCompanyA1RulesAndCreateDraft(harness, accountant, approver, {
      approve: false,
      recordType: 'DISPATCH_NOTE',
    });

    // Onaysız kayıt reddi
    const unapprovedRes = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set(CSRF_HEADER_NAME, approver.csrfToken)
      .send({
        profileCode: 'LEDGERA_STANDARD_XLSX_V1',
        draftIds: [unapprovedDraft.id],
      })
      .expect(409);
    expect(unapprovedRes.body.error.code).toBe('UNAPPROVED_OR_UNEXPORTABLE_RECORD');

    // İrsaliye (DISPATCH_NOTE) reddi
    const dispatchRes = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set(CSRF_HEADER_NAME, approver.csrfToken)
      .send({
        profileCode: 'LEDGERA_STANDARD_XLSX_V1',
        draftIds: [dispatchDraft.id],
      })
      .expect(409);
    expect(dispatchRes.body.error.code).toBe('UNAPPROVED_OR_UNEXPORTABLE_RECORD');

    // Bilinmeyen profilde sessiz fallback YOK
    const unknownRes = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set(CSRF_HEADER_NAME, approver.csrfToken)
      .send({
        profileCode: 'NON_EXISTENT_PROFILE_V99',
        draftIds: [unapprovedDraft.id],
      })
      .expect(400);
    expect(unknownRes.body.error.code).toBe('UNKNOWN_EXPORT_PROFILE');

    // Zirve kilitli profili fail-closed reddedilir
    const zirveRes = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set(CSRF_HEADER_NAME, approver.csrfToken)
      .send({
        profileCode: 'ZIRVE_V1_PENDING',
        draftIds: [unapprovedDraft.id],
      })
      .expect(422);
    expect(zirveRes.body.error.code).toBe('OFFICIAL_TEMPLATE_REQUIRED');
  });

  it('enforces RBAC, step-up auth, tenant isolation, signed TTL downloads, user import confirmation, and retention purge', async () => {
    harness = await createAuthTestHarness();
    const accountant = await harness.loginAs('accountant.a@example.invalid');
    const viewer = await harness.loginAs('viewer.a@example.invalid');
    const approver = await harness.stepUpWithPassword(
      await harness.loginAs('approver.a@example.invalid'),
    );
    const approverNoStepUp = await harness.loginAs('approver.a@example.invalid');
    const tenantBAdmin = await harness.loginAs('admin.b@example.invalid');

    const approvedDraft = await seedCompanyA1RulesAndCreateDraft(harness, accountant, approver, {
      approve: true,
      documentNumber: '0007788',
    });

    // Step-up olmadan export reddedilir
    await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approverNoStepUp.cookie)
      .set(CSRF_HEADER_NAME, approverNoStepUp.csrfToken)
      .send({
        profileCode: 'LEDGERA_STANDARD_XLSX_V1',
        draftIds: [approvedDraft.id],
      })
      .expect(403);

    // VIEWER rolü export üretemez
    await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', viewer.cookie)
      .set(CSRF_HEADER_NAME, viewer.csrfToken)
      .send({
        profileCode: 'LEDGERA_STANDARD_XLSX_V1',
        draftIds: [approvedDraft.id],
      })
      .expect(403);

    // Yetkili APPROVER + step-up ile standart XLSX export + Idempotency-Key
    const idemKey = `export-idem-${randomUUID()}`;
    const createRes = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set(CSRF_HEADER_NAME, approver.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, idemKey)
      .send({
        profileCode: 'LEDGERA_STANDARD_XLSX_V1',
        draftIds: [approvedDraft.id],
        retentionDays: 30,
      })
      .expect(201);

    expect(createRes.body.deduplicated).toBe(false);
    const job = createRes.body.job;
    expect(job.status).toBe('COMPLETED');
    expect(job.fileFormat).toBe('XLSX');
    expect(job.totalDebit).toBe('1200.00');
    expect(job.totalCredit).toBe('1200.00');
    expect(job.totalVatDebit).toBe('200.00');
    expect(job.fileSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(job.manifestSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(job.manifest.formulaCellsNeutralized).toBeGreaterThanOrEqual(1);

    // Aynı Idempotency-Key ile tekrar çağrı mevcut job'ı döner (yeni dosya üretmez)
    const dupRes = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set(CSRF_HEADER_NAME, approver.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, idemKey)
      .send({
        profileCode: 'LEDGERA_STANDARD_XLSX_V1',
        draftIds: [approvedDraft.id],
      })
      .expect(201);
    expect(dupRes.body.deduplicated).toBe(true);
    expect(dupRes.body.job.id).toBe(job.id);

    // Export üretmek kaydı otomatik EXPORTED yapmaz (kullanıcı onayı beklenir)
    const draftBeforeConfirm = await request(harness.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${approvedDraft.id}`)
      .set('Cookie', approver.cookie)
      .expect(200);
    expect(draftBeforeConfirm.body.status).toBe('APPROVED');

    // Süreli imzalı indirme bileti al ve dosyayı indir
    const linkRes = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports/${job.id}/download-link`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set(CSRF_HEADER_NAME, approver.csrfToken)
      .send({ expiresInSeconds: 60 })
      .expect(200);
    expect(linkRes.body.expiresInSeconds).toBe(60);
    const downloadToken = String(linkRes.body.downloadToken);

    const dlRes = await request(harness.app.getHttpServer())
      .get(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports/${job.id}/download?token=${encodeURIComponent(downloadToken)}`,
      )
      .set('Cookie', approver.cookie)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(dlRes.headers['content-disposition']).toContain('attachment; filename=');
    expect(dlRes.headers['x-content-type-options']).toBe('nosniff');
    expect(dlRes.headers['x-export-file-sha256']).toBe(job.fileSha256);
    expect((dlRes.body as Buffer).subarray(0, 4).toString('hex')).toBe('504b0304');

    // Tenant B çapraz erişimi reddedilir
    await request(harness.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports/${job.id}`)
      .set('Cookie', tenantBAdmin.cookie)
      .expect(403);
    await request(harness.app.getHttpServer())
      .get(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports/${job.id}/download?token=${encodeURIComponent(downloadToken)}`,
      )
      .set('Cookie', tenantBAdmin.cookie)
      .expect(403);

    // İndirme bileti süresi (60 sn) dolunca 410 EXPORT_DOWNLOAD_LINK_EXPIRED
    harness.advanceSeconds(65);
    const expiredLinkRes = await request(harness.app.getHttpServer())
      .get(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports/${job.id}/download?token=${encodeURIComponent(downloadToken)}`,
      )
      .set('Cookie', approver.cookie)
      .expect(410);
    expect(expiredLinkRes.body.error.code).toBe('EXPORT_DOWNLOAD_LINK_EXPIRED');

    // Kullanıcı onayıyla "aktarıldı" işaretleme → taslak EXPORTED olur
    const confirmRes = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports/${job.id}/confirm-imported`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set(CSRF_HEADER_NAME, approver.csrfToken)
      .send({
        targetApplicationName: 'Logo Tiger / Excel Sihirbazı',
        confirmImportNote: 'Mizan toplamları (1200.00 TRY) doğrulandı ve aktarıldı.',
        verifiedTotalMatch: true,
      })
      .expect(200);
    expect(confirmRes.body.job.status).toBe('IMPORT_CONFIRMED');
    expect(confirmRes.body.markedExportedDraftIds).toContain(approvedDraft.id);

    const draftAfterConfirm = await request(harness.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${approvedDraft.id}`)
      .set('Cookie', approver.cookie)
      .expect(200);
    expect(draftAfterConfirm.body.status).toBe('EXPORTED');

    // EXPORTED kaydı yeniden üretmek için regenerateReason zorunlu; gerekçe ile yeniden üretim başarılı
    await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set(CSRF_HEADER_NAME, approver.csrfToken)
      .send({
        profileCode: 'LEDGERA_STANDARD_CSV_TR_EXCEL_V1',
        draftIds: [approvedDraft.id],
        allowReExportOfExported: true,
      })
      .expect(400);

    const reExportRes = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set(CSRF_HEADER_NAME, approver.csrfToken)
      .send({
        profileCode: 'LEDGERA_STANDARD_CSV_TR_EXCEL_V1',
        draftIds: [approvedDraft.id],
        allowReExportOfExported: true,
        regenerateReason: 'İkinci program (Excel TR) için yeniden çıktı gerekti.',
      })
      .expect(201);
    expect(reExportRes.body.job.status).toBe('COMPLETED');

    // Saklama süresi (30 gün) dolduğunda purge-expired dosyayı siler, manifest korunur
    harness.advanceSeconds(31 * 24 * 60 * 60);
    const freshApprover = await harness.stepUpWithPassword(
      await harness.loginAs('approver.a@example.invalid'),
    );
    const purgeRes = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports/purge-expired`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', freshApprover.cookie)
      .set(CSRF_HEADER_NAME, freshApprover.csrfToken)
      .send({})
      .expect(200);
    expect(purgeRes.body.purgedJobIds).toContain(job.id);

    const purgedJobRes = await request(harness.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports/${job.id}`)
      .set('Cookie', freshApprover.cookie)
      .expect(200);
    expect(purgedJobRes.body.status).toBe('EXPIRED_PURGED');
    expect(purgedJobRes.body.manifestSha256).toBe(job.manifestSha256);

    await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports/${job.id}/download-link`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', freshApprover.cookie)
      .set(CSRF_HEADER_NAME, freshApprover.csrfToken)
      .send({})
      .expect(410);
  });

  it('queues large or ASYNC export jobs on QueuePort and completes via worker process endpoint', async () => {
    harness = await createAuthTestHarness({ exportsConfig: { asyncRowThreshold: 2 } });
    const accountant = await harness.loginAs('accountant.a@example.invalid');
    const approver = await harness.stepUpWithPassword(
      await harness.loginAs('approver.a@example.invalid'),
    );

    const approvedDraft = await seedCompanyA1RulesAndCreateDraft(harness, accountant, approver, {
      approve: true,
    });

    // 3 satırlı fiş asyncRowThreshold=2 eşiğinden büyük → otomatik ASYNC QUEUED
    const createRes = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set(CSRF_HEADER_NAME, approver.csrfToken)
      .send({
        profileCode: 'LEDGERA_STANDARD_XLSX_V1',
        draftIds: [approvedDraft.id],
      })
      .expect(201);

    expect(createRes.body.job.status).toBe('QUEUED');
    expect(createRes.body.job.executionMode).toBe('ASYNC');

    const queuedEvents = harness.queue.listEnqueued();
    expect(queuedEvents.some((e) => e.eventType === 'export.generate.requested.v1')).toBe(true);

    // Worker işleme ucu dosyayı üretip COMPLETED durumuna taşır
    const processedRes = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports/${createRes.body.job.id}/process`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set(CSRF_HEADER_NAME, approver.csrfToken)
      .send({})
      .expect(200);

    expect(processedRes.body.status).toBe('COMPLETED');
    expect(processedRes.body.fileSha256).toMatch(/^[a-f0-9]{64}$/);

    // Rollback rehberleri ve profil listesi erişilebilir
    const guidesRes = await request(harness.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports/rollback-guides`)
      .set('Cookie', approver.cookie)
      .expect(200);
    expect(guidesRes.body.guides.length).toBeGreaterThanOrEqual(1);
  });
});
