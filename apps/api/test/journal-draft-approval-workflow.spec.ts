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

async function seedChartAndRuleForCompanyA1(
  h: Harness,
  accountant: { cookie: string; csrfToken: string },
  approver: { cookie: string; csrfToken: string },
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
    })
    .expect(201);

  const ruleRes = await request(h.app.getHttpServer())
    .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/accounting-rules`)
    .set('Origin', ALLOWED_ORIGIN)
    .set('Cookie', accountant.cookie)
    .set(CSRF_HEADER_NAME, accountant.csrfToken)
    .send({
      name: 'Sentetik Bulut Gider Kuralı',
      ruleType: 'SUPPLIER_ACCOUNT',
      priority: 10,
      effectiveFrom: '2026-01-01',
      conditions: {
        documentCategories: ['PURCHASE_INVOICE'],
        invoiceDirections: ['PURCHASE'],
        supplierTaxNumber: '4444444444',
      },
      actions: {
        primaryAccountCode: '770.01',
      },
      changeReason: 'FAZ-10 test kuralı',
    })
    .expect(201);

  await request(h.app.getHttpServer())
    .post(
      `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/accounting-rules/${ruleRes.body.id}/publish`,
    )
    .set('Origin', ALLOWED_ORIGIN)
    .set('Cookie', approver.cookie)
    .set(CSRF_HEADER_NAME, approver.csrfToken)
    .send({ approvalNote: 'Test yayını onaylandı' })
    .expect(200);

  return ruleRes.body.id as string;
}

function buildPurchaseDraftPayload(overrides?: {
  documentId?: string;
  documentNumber?: string;
  net?: string;
  vat?: string;
  payable?: string;
  withholding?: string;
  overallConfidence?: string;
  supplierTaxNumber?: string;
  recordType?: 'JOURNAL_ENTRY' | 'PRE_ACCOUNTING_INVOICE' | 'DISPATCH_NOTE';
  regulatoryNotes?: string[];
}) {
  const net = overrides?.net ?? '1000.00';
  const vat = overrides?.vat ?? '200.00';
  const payable = overrides?.payable ?? '1200.00';
  const withholding = overrides?.withholding ?? '0.00';
  return {
    recordType: overrides?.recordType ?? 'JOURNAL_ENTRY',
    documentId: overrides?.documentId ?? randomUUID(),
    overallConfidence: overrides?.overallConfidence ?? '0.9900',
    reconciliationStatus: 'PASSED',
    reconciliationDifference: '0.00',
    regulatoryNotes: overrides?.regulatoryNotes ?? [],
    documentInput: {
      documentNumber:
        overrides?.documentNumber ?? `SYN2026-${Math.floor(Math.random() * 900000 + 100000)}`,
      issueDate: '2026-12-18',
      documentCategory: 'PURCHASE_INVOICE',
      invoiceDirection: 'PURCHASE',
      paymentMethod: 'CREDIT_ACCOUNT',
      counterpartyTaxNumber: overrides?.supplierTaxNumber ?? '4444444444',
      counterpartyName: 'Sentetik Bulut Sunucu A.Ş.',
      currency: 'TRY',
      payableAmount: payable,
      lines: [
        {
          lineNumber: 1,
          description: 'Sentetik Bulut Barındırma',
          quantity: '1',
          lineExtensionAmount: net,
          vatRate: '20',
          vatAmount: vat,
          withholdingAmount: withholding,
          ...(withholding !== '0.00' ? { withholdingCode: '601' } : {}),
        },
      ],
    },
  };
}

describe('FAZ-10: Journal Draft Approval Workflow, Server Gate, Audit, Versioning, Bulk & Concurrency', () => {
  const harnesses: Harness[] = [];

  afterEach(async () => {
    while (harnesses.length > 0) {
      const h = harnesses.pop()!;
      await h.app.close();
    }
  });

  it('enforces end-to-end draft creation, user edits, comments, before/after audit log, RBAC amount limits and tenant isolation', async () => {
    const h = await createAuthTestHarness();
    harnesses.push(h);

    const viewerA = await h.loginAs('viewer.a@example.invalid');
    const uploaderA = await h.loginAs('uploader.a@example.invalid');
    const accountantA = await h.loginAs('accountant.a@example.invalid');
    const approverA = await h.loginAs('approver.a@example.invalid');
    const adminA = await h.loginAs('admin.a@example.invalid');
    const adminB = await h.loginAs('admin.b@example.invalid');

    const ruleId = await seedChartAndRuleForCompanyA1(h, accountantA, approverA);

    // VIEWER ve UPLOADER taslak oluşturamaz (403)
    const highValuePayload = buildPurchaseDraftPayload({
      net: '10000.00',
      vat: '2000.00',
      payable: '12000.00',
    });
    await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', viewerA.cookie)
      .set(CSRF_HEADER_NAME, viewerA.csrfToken)
      .send(highValuePayload)
      .expect(403);

    await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploaderA.cookie)
      .set(CSRF_HEADER_NAME, uploaderA.csrfToken)
      .send(highValuePayload)
      .expect(403);

    // ACCOUNTANT 12.000 TRY taslağı oluşturur
    const createdRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send(highValuePayload)
      .expect(201);

    const draft = createdRes.body.draft;
    expect(draft.isBalanced).toBe(true);
    expect(draft.totalDebit).toBe('12000.00');
    expect(draft.lines[0].appliedRuleId).toBe(ruleId);
    expect(draft.lines[0].sourceField).toBe('lines[1].lineExtensionAmount');

    // Açıklama ekle (version 1 -> 2)
    await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${draft.id}/comments`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({
        category: 'REVIEW_NOTE',
        body: 'Matrah ve KDV kaynak XML ile karşılaştırıldı.',
      })
      .expect(201);

    // Kullanıcı düzeltmesi: açıklama güncelle (version 2 -> 3)
    const editedRes = await request(h.app.getHttpServer())
      .patch(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${draft.id}`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({
        expectedVersion: 2,
        description: 'Aralık 2026 Bulut Altyapı Gideri',
        reason: 'Fiş açıklaması standartlaştırıldı',
        lines: draft.lines.map((l: Record<string, unknown>) => ({
          lineNumber: l.lineNumber,
          accountCode: l.accountCode,
          accountName: l.accountName,
          description: l.description,
          debit: l.debit,
          credit: l.credit,
          sourceDocumentLineNumber: l.sourceDocumentLineNumber,
          sourceField: l.sourceField,
          sourceFieldRef: l.sourceFieldRef,
          mappingSource: l.mappingSource,
          appliedRuleId: l.appliedRuleId,
          appliedRuleVersionId: l.appliedRuleVersionId,
          appliedRuleVersionNumber: l.appliedRuleVersionNumber,
          appliedRuleName: l.appliedRuleName,
          ruleTrace: l.ruleTrace,
        })),
      })
      .expect(200);
    expect(editedRes.body.version).toBe(3);

    // Sunucu tarafı RBAC + tutar eşiği: ACCOUNTANT limiti 10.000 TRY -> 12.000 TRY taslakta 403!
    const accExceedRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${draft.id}/approve`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({ expectedVersion: 3, reason: 'Limit üstü onay denemesi' })
      .expect(403);
    expect(accExceedRes.body.error.code).toBe('APPROVAL_AMOUNT_EXCEEDS_LIMIT');

    // Firma üyeliği olmayan TENANT_ADMIN (adminA) ve başka tenant (adminB) erişemez
    await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${draft.id}/approve`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminA.cookie)
      .set(CSRF_HEADER_NAME, adminA.csrfToken)
      .send({ expectedVersion: 3, reason: 'Yetkisiz tenant admin' })
      .expect(403);

    await request(h.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${draft.id}`)
      .set('Cookie', adminB.cookie)
      .expect(403);

    // APPROVER onaylar (version 3 -> 4)
    const approvedRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${draft.id}/approve`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approverA.cookie)
      .set(CSRF_HEADER_NAME, approverA.csrfToken)
      .send({ expectedVersion: 3, reason: 'SMMM onayı verildi' })
      .expect(200);

    expect(approvedRes.body.status).toBe('APPROVED');
    expect(approvedRes.body.approvedByUserId).toBe(SYNTHETIC_IDS.approverA);
    expect(approvedRes.body.version).toBe(4);

    // Onay öncesi ve sonrası veri, aktör, zaman ve gerekçe hem revisions hem audit log'da mevcut
    const approveRev = approvedRes.body.revisions.at(-1);
    expect(approveRev.actionType).toBe('APPROVED');
    expect(approveRev.statusBefore).toBe('DRAFT');
    expect(approveRev.statusAfter).toBe('APPROVED');
    expect(approveRev.beforeSnapshotHash).toMatch(/^[a-f0-9]{64}$/);
    expect(approveRev.afterSnapshotHash).toMatch(/^[a-f0-9]{64}$/);
    expect(approveRev.beforeSnapshot.status).toBe('DRAFT');
    expect(approveRev.afterSnapshot.status).toBe('APPROVED');
    expect(approveRev.actorUserId).toBe(SYNTHETIC_IDS.approverA);
    expect(approveRev.reason).toBe('SMMM onayı verildi');

    const auditLogs = await h.store.listAuditLogsInTenant(
      SYNTHETIC_IDS.tenantA,
      SYNTHETIC_IDS.companyA1,
    );
    const approvalAudit = auditLogs.find(
      (a) => a.action === 'journal_draft.approved' && a.resourceId === draft.id,
    );
    expect(approvalAudit).toBeDefined();
    expect(approvalAudit?.actorUserId).toBe(SYNTHETIC_IDS.approverA);
    expect(approvalAudit?.metadataJson.beforeSnapshotHash).toBe(approveRev.beforeSnapshotHash);
    expect(approvalAudit?.metadataJson.afterSnapshotHash).toBe(approveRev.afterSnapshotHash);
    expect(approvalAudit?.metadataJson.reason).toBe('SMMM onayı verildi');

    // ACCOUNTANT limiti dahilindeki (1.200 <= 10.000) taslağı onaylayabilir
    const smallRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send(buildPurchaseDraftPayload({ net: '1000.00', vat: '200.00', payable: '1200.00' }))
      .expect(201);

    const accApproved = await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${smallRes.body.draft.id}/approve`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({ expectedVersion: 1, reason: 'Limit dahilinde uzman onayı' })
      .expect(200);
    expect(accApproved.body.status).toBe('APPROVED');
  });

  it('blocks unapproved, rejected, unbalanced, and non-journal drafts from finalize/export gate (negative tests)', async () => {
    const h = await createAuthTestHarness();
    harnesses.push(h);

    const accountantA = await h.loginAs('accountant.a@example.invalid');
    const approverA = await h.loginAs('approver.a@example.invalid');
    await seedChartAndRuleForCompanyA1(h, accountantA, approverA);

    // 1. Onaylanmamış (DRAFT) taslak finalize-export-gate'ten geçemez
    const draftRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send(buildPurchaseDraftPayload())
      .expect(201);

    // Step-up olmayan APPROVER export kapısından 403 STEP_UP_REQUIRED alır
    const noStepUpRes = await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${draftRes.body.draft.id}/finalize-export-gate`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approverA.cookie)
      .set(CSRF_HEADER_NAME, approverA.csrfToken)
      .send({ expectedVersion: 1, markExported: false })
      .expect(403);
    expect(noStepUpRes.body.error.code).toBe('STEP_UP_REQUIRED');

    // Step-up doğrulama (oturum rotate olur -> yeni cookie ile devam)
    const stepUpApprover = await h.stepUpWithPassword(approverA);

    const unapprovedGateRes = await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${draftRes.body.draft.id}/finalize-export-gate`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepUpApprover.cookie)
      .set(CSRF_HEADER_NAME, stepUpApprover.csrfToken)
      .send({ expectedVersion: 1, markExported: true })
      .expect(409);
    expect(unapprovedGateRes.body.error.code).toBe('EXPORT_GATE_HUMAN_APPROVAL_REQUIRED');

    // 2. Reddedilmiş (REJECTED) taslak finalize-export-gate'ten geçemez
    await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${draftRes.body.draft.id}/reject`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepUpApprover.cookie)
      .set(CSRF_HEADER_NAME, stepUpApprover.csrfToken)
      .send({ expectedVersion: 1, reason: 'Mükerrer belge şüphesi' })
      .expect(200);

    await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${draftRes.body.draft.id}/finalize-export-gate`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepUpApprover.cookie)
      .set(CSRF_HEADER_NAME, stepUpApprover.csrfToken)
      .send({ expectedVersion: 2, markExported: true })
      .expect(409);

    // 3. Dengesiz (Borç != Alacak) taslak ne onaylanır ne export kapısından geçer
    const unbalancedRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send(buildPurchaseDraftPayload({ net: '1000.00', vat: '190.00', payable: '1200.00' }))
      .expect(201);
    expect(unbalancedRes.body.draft.isBalanced).toBe(false);

    const unbalancedApprove = await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${unbalancedRes.body.draft.id}/approve`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepUpApprover.cookie)
      .set(CSRF_HEADER_NAME, stepUpApprover.csrfToken)
      .send({ expectedVersion: 1, reason: 'Dengesiz fiş denemesi' })
      .expect(422);
    expect(unbalancedApprove.body.error.code).toBe('JOURNAL_UNBALANCED');

    await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${unbalancedRes.body.draft.id}/finalize-export-gate`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepUpApprover.cookie)
      .set(CSRF_HEADER_NAME, stepUpApprover.csrfToken)
      .send({ expectedVersion: 1, markExported: true })
      .expect(409);

    // 4. ADR-0001 DISPATCH_NOTE kaydı export kapısından geçemez
    const dispatchRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send(buildPurchaseDraftPayload({ recordType: 'DISPATCH_NOTE' }))
      .expect(201);

    const dispatchGate = await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${dispatchRes.body.draft.id}/finalize-export-gate`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepUpApprover.cookie)
      .set(CSRF_HEADER_NAME, stepUpApprover.csrfToken)
      .send({ expectedVersion: 1, markExported: true })
      .expect(409);
    expect(dispatchGate.body.error.code).toBe('EXPORT_GATE_NON_JOURNAL_RECORD');
  });

  it('supports reject->reopen, pre-export revoke-approval versioning, and post-export warning + new revision', async () => {
    const h = await createAuthTestHarness();
    harnesses.push(h);

    const accountantA = await h.loginAs('accountant.a@example.invalid');
    const approverA = await h.loginAs('approver.a@example.invalid');
    await seedChartAndRuleForCompanyA1(h, accountantA, approverA);
    const stepUpApprover = await h.stepUpWithPassword(approverA);

    const created = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send(buildPurchaseDraftPayload())
      .expect(201);
    const draftId = created.body.draft.id as string;

    // Reddet (v1 -> v2) -> doğrudan onay reddedilir (409) -> Yeniden incelemeye al (v2 -> v3)
    await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${draftId}/reject`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepUpApprover.cookie)
      .set(CSRF_HEADER_NAME, stepUpApprover.csrfToken)
      .send({ expectedVersion: 1, reason: 'Evrak açıklaması eksik' })
      .expect(200);

    await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${draftId}/approve`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepUpApprover.cookie)
      .set(CSRF_HEADER_NAME, stepUpApprover.csrfToken)
      .send({ expectedVersion: 2, reason: 'Reddedilen taslağı onaylama denemesi' })
      .expect(409);

    await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${draftId}/reopen`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({ expectedVersion: 2, reason: 'Açıklama tamamlandı, yeniden incelemeye alındı' })
      .expect(200);

    // Onayla (v3 -> v4)
    await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${draftId}/approve`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepUpApprover.cookie)
      .set(CSRF_HEADER_NAME, stepUpApprover.csrfToken)
      .send({ expectedVersion: 3, reason: 'İlk onay' })
      .expect(200);

    // Onaylı kayıt doğrudan düzenlenemez (409)
    await request(h.app.getHttpServer())
      .patch(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${draftId}`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({
        expectedVersion: 4,
        reason: 'Onaylı kaydı direkt değiştirme denemesi',
        lines: created.body.draft.lines,
      })
      .expect(409);

    // ACCOUNTANT onayı geri alamaz (403); APPROVER dışa aktarma öncesi geri alabilir (v4 -> v5, revision 1 -> 2)
    await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${draftId}/revoke-approval`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({ expectedVersion: 4, reason: 'Yetkisiz geri alma' })
      .expect(403);

    const revoked = await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${draftId}/revoke-approval`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepUpApprover.cookie)
      .set(CSRF_HEADER_NAME, stepUpApprover.csrfToken)
      .send({ expectedVersion: 4, reason: 'Dışa aktarma öncesi alt hesap güncellemesi gerekiyor' })
      .expect(200);

    expect(revoked.body.status).toBe('IN_REVIEW');
    expect(revoked.body.revisionNumber).toBe(2);
    expect(revoked.body.version).toBe(5);

    // Tekrar onayla (v5 -> v6) ve dışa aktarıldı olarak kesinleştir (v6 -> v7)
    await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${draftId}/approve`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepUpApprover.cookie)
      .set(CSRF_HEADER_NAME, stepUpApprover.csrfToken)
      .send({ expectedVersion: 5, reason: 'Revizyon 2 onayı' })
      .expect(200);

    const exportGate = await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${draftId}/finalize-export-gate`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepUpApprover.cookie)
      .set(CSRF_HEADER_NAME, stepUpApprover.csrfToken)
      .send({ expectedVersion: 6, markExported: true })
      .expect(200);
    expect(exportGate.body.allowed).toBe(true);
    expect(exportGate.body.status).toBe('EXPORTED');
    expect(exportGate.body.version).toBe(7);

    // Dışa aktarılmış kayıtta revoke-approval artık çalışmaz (409)
    await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${draftId}/revoke-approval`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepUpApprover.cookie)
      .set(CSRF_HEADER_NAME, stepUpApprover.csrfToken)
      .send({ expectedVersion: 7, reason: 'Dışa aktarılmış kayıtta geri alma denemesi' })
      .expect(409);

    // Uyarı onayı (acknowledgeExportedWarning: true) olmadan yeni sürüm açılamaz (400)
    await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${draftId}/new-revision`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepUpApprover.cookie)
      .set(CSRF_HEADER_NAME, stepUpApprover.csrfToken)
      .send({
        expectedVersion: 7,
        acknowledgeExportedWarning: false,
        reason: 'Uyarıyı kabul etmeden deneme',
      })
      .expect(400);

    // Uyarıyı onaylayarak yeni sürüm aç: önceki EXPORTED korunur, yeni revizyon (v3) oluşur
    const newRevRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${draftId}/new-revision`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepUpApprover.cookie)
      .set(CSRF_HEADER_NAME, stepUpApprover.csrfToken)
      .send({
        expectedVersion: 7,
        acknowledgeExportedWarning: true,
        reason: 'Hedef program düzeltme fişi için yeni sürüm gerekli',
      })
      .expect(201);

    expect(newRevRes.body.warningCode).toBe('EXPORTED_RECORD_MODIFICATION_WARNING');
    expect(newRevRes.body.previousExportedDraft.status).toBe('EXPORTED');
    expect(newRevRes.body.previousExportedDraft.isLatestRevision).toBe(false);
    expect(newRevRes.body.newRevisionDraft.status).toBe('IN_REVIEW');
    expect(newRevRes.body.newRevisionDraft.revisionNumber).toBe(3);
    expect(newRevRes.body.newRevisionDraft.supersedesDraftId).toBe(draftId);
    expect(newRevRes.body.newRevisionDraft.exportedWarningAcknowledged).toBe(true);
  });

  it('validates bulk approval per record on the server and records per-item audit logs', async () => {
    const h = await createAuthTestHarness();
    harnesses.push(h);

    const accountantA = await h.loginAs('accountant.a@example.invalid');
    const approverA = await h.loginAs('approver.a@example.invalid');
    await seedChartAndRuleForCompanyA1(h, accountantA, approverA);

    // 1. Uygun yüksek güvenli taslak
    const eligibleRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send(buildPurchaseDraftPayload({ overallConfidence: '0.9900' }))
      .expect(201);

    // 2. Düşük güvenli taslak (0.82 < 0.95)
    const lowConfRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send(buildPurchaseDraftPayload({ overallConfidence: '0.8200' }))
      .expect(201);

    // 3. Mevzuat kararı gerektiren tevkifatlı taslak
    const regRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send(
        buildPurchaseDraftPayload({
          net: '1000.00',
          vat: '200.00',
          withholding: '100.00',
          payable: '1100.00',
          overallConfidence: '0.9900',
        }),
      )
      .expect(201);

    // 4. Eksik hesaplı taslak (kural eşleşmeyen tedarikçi)
    const missingAccRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send(
        buildPurchaseDraftPayload({
          supplierTaxNumber: '9999999999',
          overallConfidence: '0.9900',
        }),
      )
      .expect(201);

    const bulkRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/bulk-approve`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approverA.cookie)
      .set(CSRF_HEADER_NAME, approverA.csrfToken)
      .send({
        reason: 'Dönem sonu toplu onay denetimi',
        items: [
          { draftId: eligibleRes.body.draft.id, expectedVersion: 1 },
          { draftId: lowConfRes.body.draft.id, expectedVersion: 1 },
          { draftId: regRes.body.draft.id, expectedVersion: 1 },
          { draftId: missingAccRes.body.draft.id, expectedVersion: 1 },
        ],
      })
      .expect(200);

    expect(bulkRes.body.requestedCount).toBe(4);
    expect(bulkRes.body.approvedCount).toBe(1);
    expect(bulkRes.body.rejectedCount).toBe(3);

    const byId = new Map<
      string,
      { status: string; reasonCode: string | null; auditEventId: string | null }
    >(
      bulkRes.body.results.map(
        (r: {
          draftId: string;
          status: string;
          reasonCode: string | null;
          auditEventId: string | null;
        }) => [r.draftId, r],
      ),
    );
    expect(byId.get(eligibleRes.body.draft.id)?.status).toBe('APPROVED');
    expect(byId.get(lowConfRes.body.draft.id)?.reasonCode).toBe('BULK_CONFIDENCE_BELOW_THRESHOLD');
    expect(byId.get(regRes.body.draft.id)?.reasonCode).toBe('REGULATORY_ACKNOWLEDGEMENT_REQUIRED');
    expect(byId.get(missingAccRes.body.draft.id)?.reasonCode).toBe('MISSING_LINE_ACCOUNT_CODE');

    // Audit log'da her kayıt için ayrı audit satırı yazıldığını doğrula
    const audits = await h.store.listAuditLogsInTenant(
      SYNTHETIC_IDS.tenantA,
      SYNTHETIC_IDS.companyA1,
    );
    for (const draftId of [
      eligibleRes.body.draft.id,
      lowConfRes.body.draft.id,
      regRes.body.draft.id,
      missingAccRes.body.draft.id,
    ]) {
      const eventId = byId.get(draftId)?.auditEventId;
      expect(eventId).toBeTruthy();
      expect(audits.some((a) => a.id === eventId && a.resourceId === draftId)).toBe(true);
    }
  });

  it('prevents concurrent duplicate draft creation, concurrent edits and double approval race conditions', async () => {
    const h = await createAuthTestHarness();
    harnesses.push(h);

    const accountantA = await h.loginAs('accountant.a@example.invalid');
    const approverA = await h.loginAs('approver.a@example.invalid');
    await seedChartAndRuleForCompanyA1(h, accountantA, approverA);

    // 1. Aynı belgeye eşzamanlı 5 createDraft isteği -> yalnızca 1 tanesi 201, 4 tanesi 409!
    const sharedDocId = randomUUID();
    const createPayloads = Array.from({ length: 5 }, (_, idx) =>
      buildPurchaseDraftPayload({
        documentId: sharedDocId,
        documentNumber: `SYN-RACE-${idx + 1}`,
      }),
    );

    const raceCreates = await Promise.all(
      createPayloads.map((payload) =>
        request(h.app.getHttpServer())
          .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts`)
          .set('Origin', ALLOWED_ORIGIN)
          .set('Cookie', accountantA.cookie)
          .set(CSRF_HEADER_NAME, accountantA.csrfToken)
          .send(payload),
      ),
    );
    const created201 = raceCreates.filter((r) => r.status === 201);
    const conflict409 = raceCreates.filter((r) => r.status === 409);
    expect(created201).toHaveLength(1);
    expect(conflict409).toHaveLength(4);

    const draft = created201[0]!.body.draft;

    // 2. Aynı Idempotency-Key ile 3 istek -> tek kayıt döner (çift kayıt yok)
    const idemDocId = randomUUID();
    const idemKey = `idem-race-${randomUUID()}`;
    const idemPayload = buildPurchaseDraftPayload({ documentId: idemDocId });
    const idemFirst = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, idemKey)
      .send(idemPayload)
      .expect(201);
    const idemSecond = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, idemKey)
      .send(idemPayload)
      .expect(201);
    expect(idemSecond.body.draft.id).toBe(idemFirst.body.draft.id);
    expect(idemSecond.body.deduplicated).toBe(true);

    // 3. Aynı expectedVersion=1 üzerinde eşzamanlı 2 PATCH -> yalnızca 1'i kazanır, diğeri 409
    const raceEdits = await Promise.all(
      ['Düzenleme A', 'Düzenleme B'].map((desc) =>
        request(h.app.getHttpServer())
          .patch(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${draft.id}`)
          .set('Origin', ALLOWED_ORIGIN)
          .set('Cookie', accountantA.cookie)
          .set(CSRF_HEADER_NAME, accountantA.csrfToken)
          .send({
            expectedVersion: 1,
            description: desc,
            reason: `Eşzamanlı düzenleme testi: ${desc}`,
            lines: draft.lines,
          }),
      ),
    );
    expect(raceEdits.filter((r) => r.status === 200)).toHaveLength(1);
    expect(raceEdits.filter((r) => r.status === 409)).toHaveLength(1);

    // 4. Aynı expectedVersion=2 üzerinde eşzamanlı 3 çift onay isteği -> yalnızca 1'i kazanır, 2'si 409!
    const raceApprovals = await Promise.all(
      [1, 2, 3].map((idx) =>
        request(h.app.getHttpServer())
          .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${draft.id}/approve`)
          .set('Origin', ALLOWED_ORIGIN)
          .set('Cookie', approverA.cookie)
          .set(CSRF_HEADER_NAME, approverA.csrfToken)
          .send({
            expectedVersion: 2,
            reason: `Eşzamanlı onay #${idx}`,
          }),
      ),
    );
    expect(raceApprovals.filter((r) => r.status === 200)).toHaveLength(1);
    expect(raceApprovals.filter((r) => r.status === 409)).toHaveLength(2);
  });
});
