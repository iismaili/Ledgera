import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER_NAME, TDHP_TEMPLATE_VERSION } from '@ledgera/contracts';
import {
  ALLOWED_ORIGIN,
  createAuthTestHarness,
  SYNTHETIC_IDS,
  type Harness,
} from './helpers/auth-test-harness.js';

describe('FAZ-09: Accounting Rules API, Chart of Accounts, Versioning, Dry-Run, RBAC & Tenant Isolation', () => {
  const harnesses: Harness[] = [];

  afterEach(async () => {
    while (harnesses.length > 0) {
      const h = harnesses.pop()!;
      await h.app.close();
    }
  });

  it('manages tenant Chart of Accounts separated from TDHP defaults and enforces validated CoA import & RBAC', async () => {
    const h = await createAuthTestHarness();
    harnesses.push(h);

    const viewerA = await h.loginAs('viewer.a@example.invalid');
    const accountantA = await h.loginAs('accountant.a@example.invalid');
    const approverA = await h.loginAs('approver.a@example.invalid');

    // Salt okunur katalog uç noktaları
    const tdhpRes = await request(h.app.getHttpServer())
      .get('/api/v1/accounting-rules/tdhp-defaults')
      .set('Cookie', viewerA.cookie)
      .expect(200);
    expect(tdhpRes.body.templateVersion).toBe(TDHP_TEMPLATE_VERSION);
    expect(tdhpRes.body.immutableSystemTemplate).toBe(true);
    expect(tdhpRes.body.count).toBeGreaterThanOrEqual(25);

    const catalogRes = await request(h.app.getHttpServer())
      .get('/api/v1/accounting-rules/scenario-catalog')
      .set('Cookie', viewerA.cookie)
      .expect(200);
    expect(catalogRes.body.count).toBeGreaterThanOrEqual(12);

    // VIEWER TDHP seed yapamaz (403)
    await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/chart-of-accounts/seed-tdhp`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', viewerA.cookie)
      .set(CSRF_HEADER_NAME, viewerA.csrfToken)
      .send({})
      .expect(403);

    // ACCOUNTANT TDHP başlangıç şablonunu firmaya uygular
    const seedRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/chart-of-accounts/seed-tdhp`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({})
      .expect(200);
    expect(seedRes.body.insertedCount).toBe(tdhpRes.body.count);

    // Alt hesap ekle ve mevcut TDHP hesabını özelleştir
    await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/chart-of-accounts`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({
        code: '770.01.001',
        name: 'Sentetik Kırtasiye Alt Hesabı',
        isPostable: true,
        validFromPeriodYm: '2026-01',
      })
      .expect(201);

    await request(h.app.getHttpServer())
      .patch(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/chart-of-accounts/770.01`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({
        name: 'Özelleştirilmiş Ofis Giderleri',
        reason: 'Firma hesap planı isim uyarlaması',
      })
      .expect(200);

    // Hesap planı içe aktarma: ACCOUNTANT rules:publish yetkisine sahip olmadığı için 403 almalı
    const safeCsv = [
      'hesap_kodu;hesap_adi;aktif;calisir',
      '770.02.001;Bulut Altyapı Giderleri;evet;evet',
      '320.01.005;Hedef Program Sentetik Tedarikçi;evet;evet',
    ].join('\n');

    await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/chart-of-accounts/import`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({
        sourceProgramLabel: 'TARGET_PROGRAM_CSV',
        csvContent: safeCsv,
        dryRun: true,
      })
      .expect(403);

    // APPROVER formül enjeksiyonlu CSV gönderirse reddedilir (applied: false)
    const badCsv = ['hesap_kodu;hesap_adi', '770.02.002;=SUM(A1:A5)'].join('\n');
    const badImportRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/chart-of-accounts/import`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approverA.cookie)
      .set(CSRF_HEADER_NAME, approverA.csrfToken)
      .send({
        sourceProgramLabel: 'TARGET_PROGRAM_CSV',
        csvContent: badCsv,
        dryRun: false,
      })
      .expect(200);
    expect(badImportRes.body.applied).toBe(false);
    expect(badImportRes.body.errorCount).toBe(1);
    expect(badImportRes.body.errors[0].code).toBe('COA_IMPORT_FORMULA_INJECTION_BLOCKED');

    // APPROVER temiz CSV'yi dry-run sonrası uygular
    const okImportRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/chart-of-accounts/import`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approverA.cookie)
      .set(CSRF_HEADER_NAME, approverA.csrfToken)
      .send({
        sourceProgramLabel: 'TARGET_PROGRAM_CSV',
        csvContent: safeCsv,
        dryRun: false,
      })
      .expect(200);
    expect(okImportRes.body.applied).toBe(true);
    expect(okImportRes.body.createCount).toBe(2);

    // TDHP varsayılanları ile özelleştirme farkı görünür
    const listRes = await request(h.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/chart-of-accounts`)
      .set('Cookie', viewerA.cookie)
      .expect(200);
    expect(listRes.body.customizationSummary.tdhpCustomizedCount).toBe(1);
    expect(listRes.body.customizationSummary.tenantCustomOnlyCount).toBe(1);
    expect(listRes.body.customizationSummary.importedFromTargetProgramCount).toBe(2);
  });

  it('enforces versioned rule lifecycle (draft -> dry-run -> publish), counterparty suggestion & explicit creation, and non-auto rule suggestions', async () => {
    const h = await createAuthTestHarness();
    harnesses.push(h);

    const accountantA = await h.loginAs('accountant.a@example.invalid');
    const approverA = await h.loginAs('approver.a@example.invalid');

    // TDHP başlat
    await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/chart-of-accounts/seed-tdhp`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({})
      .expect(200);

    // 1. ACCOUNTANT yeni kural taslağı (v1) oluşturur
    const draftRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/accounting-rules`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({
        name: 'Sentetik Tedarikçi Kırtasiye Kuralı',
        ruleType: 'SUPPLIER_ACCOUNT',
        priority: 50,
        effectiveFrom: '2026-01-01',
        conditions: {
          documentCategories: ['PURCHASE_INVOICE'],
          invoiceDirections: ['PURCHASE'],
          supplierTaxNumber: '1234567890',
        },
        actions: {
          primaryAccountCode: '770.01',
        },
        changeReason: 'İlk kural taslağı',
      })
      .expect(201);
    const ruleId = draftRes.body.id as string;
    expect(draftRes.body.status).toBe('DRAFT');
    expect(draftRes.body.versions).toHaveLength(1);

    // ACCOUNTANT yayınlayamaz (403)
    await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/accounting-rules/${ruleId}/publish`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({ approvalNote: 'Yetkisiz yayın denemesi' })
      .expect(403);

    // APPROVER yayınlar (v1 PUBLISHED + onay izi)
    const pub1 = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/accounting-rules/${ruleId}/publish`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approverA.cookie)
      .set(CSRF_HEADER_NAME, approverA.csrfToken)
      .send({ approvalNote: 'SMMM onaylı v1 yayını' })
      .expect(200);
    expect(pub1.body.status).toBe('PUBLISHED');
    expect(pub1.body.versions[0].approvedByUserId).toBe(SYNTHETIC_IDS.approverA);

    // 2. Dry-run: v2 adayını kalıcı kaydetmeden test et (770.01 -> 770.02 değişimini görmeli)
    const sampleDoc = {
      documentNumber: 'EVAL-001',
      issueDate: '2026-12-19',
      documentCategory: 'PURCHASE_INVOICE',
      invoiceDirection: 'PURCHASE',
      paymentMethod: 'CREDIT_ACCOUNT',
      counterpartyTaxNumber: '1234567890',
      counterpartyName: 'Sentetik Tedarikçi A.Ş.',
      currency: 'TRY',
      payableAmount: '1200.00',
      lines: [
        {
          lineNumber: 1,
          description: 'Yazılım ve Haberleşme Bedeli',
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
          suggestedAccountCode: '760.01',
          confidence: '0.8800',
          explanationTr: 'LLM önerisi asla otomatik yazılmaz.',
          modelId: 'mock-llm',
          promptVersion: 'v1',
          autoApplied: false,
        },
      ],
    };

    const dryRunRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/accounting-rules/dry-run`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({
        candidateRule: {
          name: 'Yazılım Gideri Öncelikli Kural',
          ruleType: 'DESCRIPTION_ACCOUNT',
          priority: 20,
          effectiveFrom: '2026-01-01',
          conditions: {
            invoiceDirections: ['PURCHASE'],
            descriptionKeywords: ['yazılım'],
          },
          actions: { primaryAccountCode: '770.02' },
          changeReason: 'Dry-run testi',
        },
        sampleDocuments: [sampleDoc],
      })
      .expect(200);
    expect(dryRunRes.body.persisted).toBe(false);
    expect(dryRunRes.body.impactedDocumentCount).toBe(1);
    expect(dryRunRes.body.diffs[0].lineChanges[0].beforePrimaryAccountCode).toBe('770.01');
    expect(dryRunRes.body.diffs[0].lineChanges[0].afterPrimaryAccountCode).toBe('770.02');

    // Dry-run sonrasında kural sayısı değişmemiş olmalı
    const rulesAfterDryRun = await request(h.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/accounting-rules`)
      .set('Cookie', accountantA.cookie)
      .expect(200);
    expect(rulesAfterDryRun.body.rules).toHaveLength(1);

    // 3. Yeni sürüm (v2) ekle ve yayınla -> v1 DEPRECATED, v2 PUBLISHED
    await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/accounting-rules/${ruleId}/versions`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({
        name: 'Sentetik Tedarikçi Yazılım Kuralı v2',
        ruleType: 'SUPPLIER_ACCOUNT',
        priority: 50,
        effectiveFrom: '2026-01-01',
        conditions: {
          documentCategories: ['PURCHASE_INVOICE'],
          invoiceDirections: ['PURCHASE'],
          supplierTaxNumber: '1234567890',
        },
        actions: { primaryAccountCode: '770.02' },
        changeReason: 'Tedarikçi yazılım kategorisine taşındı',
      })
      .expect(201);

    const pub2 = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/accounting-rules/${ruleId}/publish`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approverA.cookie)
      .set(CSRF_HEADER_NAME, approverA.csrfToken)
      .send({ approvalNote: 'v2 onaylandı' })
      .expect(200);
    expect(pub2.body.versions).toHaveLength(2);
    expect(pub2.body.versions[0].status).toBe('DEPRECATED');
    expect(pub2.body.versions[1].status).toBe('PUBLISHED');

    // 4. Cari henüz yok -> evaluate otomatik cari açmaz, yeni cari önerir
    const evalBeforeCp = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/accounting-rules/evaluate`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send(sampleDoc)
      .expect(200);
    expect(evalBeforeCp.body.outcome).toBe('MANUAL_SELECTION_REQUIRED');
    expect(evalBeforeCp.body.lines[0].primaryAccountCode).toBe('770.02');
    expect(evalBeforeCp.body.newCounterpartySuggestion.autoCreated).toBe(false);
    expect(evalBeforeCp.body.newCounterpartySuggestion.suggestedAccountCode).toBe('320.01.001');
    expect(evalBeforeCp.body.advisoryLlmSuggestions[0].autoApplied).toBe(false);

    // Kullanıcı öneriyi onaylayarak açıkça cari kartı oluşturur
    const cpRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/counterparties`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({
        taxNumber: '1234567890',
        legalName: 'Sentetik Tedarikçi A.Ş.',
        role: 'SUPPLIER',
      })
      .expect(201);
    expect(cpRes.body.accountCode).toBe('320.01.001');

    // Tekrar evaluate: artık MAPPED_READY_FOR_DRAFT + dengeli borç=alacak önizleme
    const evalAfterCp = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/accounting-rules/evaluate`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send(sampleDoc)
      .expect(200);
    expect(evalAfterCp.body.outcome).toBe('MAPPED_READY_FOR_DRAFT');
    expect(evalAfterCp.body.counterpartyAccountCode).toBe('320.01.001');
    expect(evalAfterCp.body.previewBalance.balanced).toBe(true);
    expect(evalAfterCp.body.previewBalance.totalDebit).toBe('1200.00');
    expect(evalAfterCp.body.requiresHumanApproval).toBe(true);

    // 5. Onaylı kullanıcı düzeltmelerinden kural önerisi (asla otomatik kural oluşturmaz)
    for (const docId of ['doc-corr-1', 'doc-corr-2']) {
      await request(h.app.getHttpServer())
        .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/accounting-rules/corrections`)
        .set('Origin', ALLOWED_ORIGIN)
        .set('Cookie', accountantA.cookie)
        .set(CSRF_HEADER_NAME, accountantA.csrfToken)
        .send({
          documentId: docId,
          lineNumber: 1,
          documentCategory: 'PURCHASE_INVOICE',
          invoiceDirection: 'PURCHASE',
          supplierTaxNumber: '8888888888',
          descriptionSample: 'Kargo Gönderim Hizmeti',
          selectedAccountCode: '760.01',
          previousAccountCode: '770.01',
          reason: 'Kargo pazarlama dağıtım gideridir',
        })
        .expect(201);
    }

    const genRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/accounting-rules/suggestions/generate`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({ minOccurrences: 2 })
      .expect(200);
    expect(genRes.body.autoCreatedRules).toBe(0);
    expect(genRes.body.suggestions).toHaveLength(1);
    expect(genRes.body.suggestions[0].status).toBe('PENDING_REVIEW');
    expect(genRes.body.suggestions[0].autoCreatedRule).toBe(false);

    // Öneri kabul edildiğinde yalnızca DRAFT kural oluşur (PUBLISHED olmaz!)
    const suggestionId = genRes.body.suggestions[0].id as string;
    const decideRes = await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/accounting-rules/suggestions/${suggestionId}/decision`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({
        decision: 'ACCEPT_AS_DRAFT',
        reason: 'Kargo tedarikçisi için taslak kural oluşturuldu',
      })
      .expect(200);
    expect(decideRes.body.suggestion.status).toBe('ACCEPTED_AS_DRAFT');
    expect(decideRes.body.createdDraftRule.status).toBe('DRAFT');
  });

  it('strictly isolates Chart of Accounts, rules, counterparties, and suggestions across tenants and keeps audit logs PII-free', async () => {
    const h = await createAuthTestHarness();
    harnesses.push(h);

    const accountantA = await h.loginAs('accountant.a@example.invalid');
    const adminB = await h.loginAs('admin.b@example.invalid');

    await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/chart-of-accounts/seed-tdhp`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({})
      .expect(200);

    await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/counterparties`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({
        taxNumber: '9999999999',
        legalName: 'Sentetik Gizli Tedarikçi Ltd.',
        role: 'SUPPLIER',
      })
      .expect(201);

    // Tenant B kullanıcısı (spoofed x-tenant-id ile bile) Tenant A kaynaklarına erişemez
    for (const path of [
      `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/chart-of-accounts`,
      `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/accounting-rules`,
      `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/counterparties`,
      `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/items`,
      `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/accounting-rules/suggestions`,
    ]) {
      await request(h.app.getHttpServer())
        .get(path)
        .set('Cookie', adminB.cookie)
        .set('x-tenant-id', SYNTHETIC_IDS.tenantA)
        .expect(403);
    }

    // Firma ayarları ve stok/hizmet kartı oluşturma (RBAC dahil)
    await request(h.app.getHttpServer())
      .patch(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/accounting-settings`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({
        counterpartyCodeStrategy: 'TAX_NUMBER_SUFFIX',
        reason: 'Yetkisiz ayar değişikliği denemesi',
      })
      .expect(403);

    const itemRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/items`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({
        itemCode: 'STK-TEST-01',
        itemName: 'Sentetik Hizmet Kalemi',
        itemKind: 'SERVICE',
        unitCode: 'C62',
        defaultVatRate: '20',
        purchaseAccountCode: '740.01',
        salesAccountCode: '600.01',
      })
      .expect(201);
    expect(itemRes.body.itemCode).toBe('STK-TEST-01');

    // Audit log hijyeni: ham VKN (9999999999) hiçbir audit log veya yapısal log satırına sızmamalı
    const auditLogs = await h.store.listAuditLogsInTenant(
      SYNTHETIC_IDS.tenantA,
      SYNTHETIC_IDS.companyA1,
    );
    expect(auditLogs.length).toBeGreaterThan(0);
    expect(JSON.stringify(auditLogs)).not.toContain('9999999999');
    expect(h.logs.join('\n')).not.toContain('9999999999');
  });
});
