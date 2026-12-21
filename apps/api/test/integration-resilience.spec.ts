import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER_NAME } from '@ledgera/contracts';
import {
  EncryptedSecretManagerAdapter,
  SecretScopeMismatchError,
} from '../dist/exports/integration-adapters.js';
import {
  ALLOWED_ORIGIN,
  createAuthTestHarness,
  SYNTHETIC_IDS,
  type Harness,
} from './helpers/auth-test-harness.js';

async function createApprovedDraft(
  h: Harness,
  accountant: { cookie: string; csrfToken: string },
  approver: { cookie: string; csrfToken: string },
  docNo: string,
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
      name: `Integration Rule ${randomUUID().slice(0, 6)}`,
      ruleType: 'SUPPLIER_ACCOUNT',
      priority: 10,
      effectiveFrom: '2026-01-01',
      conditions: {
        documentCategories: ['PURCHASE_INVOICE'],
        invoiceDirections: ['PURCHASE'],
        supplierTaxNumber: '4444444444',
      },
      actions: { primaryAccountCode: '770.01' },
      changeReason: 'FAZ-11 entegrasyon testi',
    })
    .expect(201);

  await request(h.app.getHttpServer())
    .post(
      `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/accounting-rules/${ruleRes.body.id}/publish`,
    )
    .set('Origin', ALLOWED_ORIGIN)
    .set('Cookie', approver.cookie)
    .set(CSRF_HEADER_NAME, approver.csrfToken)
    .send({ approvalNote: 'Entegrasyon testi yayını' })
    .expect(200);

  const created = await request(h.app.getHttpServer())
    .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts`)
    .set('Origin', ALLOWED_ORIGIN)
    .set('Cookie', accountant.cookie)
    .set(CSRF_HEADER_NAME, accountant.csrfToken)
    .send({
      recordType: 'JOURNAL_ENTRY',
      documentId: randomUUID(),
      overallConfidence: '0.9900',
      reconciliationStatus: 'PASSED',
      documentInput: {
        documentNumber: docNo,
        issueDate: '2026-12-18',
        documentCategory: 'PURCHASE_INVOICE',
        invoiceDirection: 'PURCHASE',
        paymentMethod: 'CREDIT_ACCOUNT',
        counterpartyTaxNumber: '4444444444',
        counterpartyName: 'Sentetik Bulut Sunucu A.Ş.',
        currency: 'TRY',
        payableAmount: '600.00',
        lines: [
          {
            lineNumber: 1,
            description: 'Sentetik Hizmet',
            quantity: '1',
            lineExtensionAmount: '500.00',
            vatRate: '20',
            vatAmount: '100.00',
            withholdingAmount: '0.00',
          },
        ],
      },
    })
    .expect(201);

  const approved = await request(h.app.getHttpServer())
    .post(
      `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/journal-drafts/${created.body.draft.id}/approve`,
    )
    .set('Origin', ALLOWED_ORIGIN)
    .set('Cookie', approver.cookie)
    .set(CSRF_HEADER_NAME, approver.csrfToken)
    .send({
      expectedVersion: created.body.draft.version,
      reason: 'Entegrasyon gönderimi için onaylandı',
    })
    .expect(200);

  return approved.body.id as string;
}

describe('FAZ-11 External Integrations — Secret Manager, Partial Failure, Timeout, Token Refresh & Error Queue', () => {
  let harness: Harness | null = null;

  afterEach(async () => {
    if (harness) {
      await harness.app.close();
      harness = null;
    }
  });

  it('encrypts credentials with tenant+company binding and never leaks plaintext secrets in responses or logs', async () => {
    harness = await createAuthTestHarness();
    const secretManager = new EncryptedSecretManagerAdapter(harness.crypto);
    const syntheticSecret = 'SYNTHETIC-SECRET-DO-NOT-LEAK-987654321';

    const sealed = secretManager.sealSecret(SYNTHETIC_IDS.tenantA, SYNTHETIC_IDS.companyA1, {
      clientSecret: syntheticSecret,
      apiKey: 'SYNTHETIC-API-KEY-12345',
    });
    expect(sealed.ciphertext).not.toContain(syntheticSecret);

    // Doğru tenant+firma bağlamında açılır
    const unsealed = secretManager.unsealSecret(
      SYNTHETIC_IDS.tenantA,
      SYNTHETIC_IDS.companyA1,
      sealed.ciphertext,
    );
    expect(unsealed.clientSecret).toBe(syntheticSecret);

    // Çapraz tenant çözme girişimi reddedilir
    expect(() =>
      secretManager.unsealSecret(SYNTHETIC_IDS.tenantB, SYNTHETIC_IDS.companyB1, sealed.ciphertext),
    ).toThrowError(SecretScopeMismatchError);

    // HTTP üzerinden kimlik kaydı — yanıt ve loglarda secret sızmaz
    const approver = await harness.stepUpWithPassword(
      await harness.loginAs('approver.a@example.invalid'),
    );
    const credRes = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports/integrations/credentials`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set(CSRF_HEADER_NAME, approver.csrfToken)
      .send({
        providerCode: 'SANDBOX_MOCK_API',
        displayName: 'Sentetik Sandbox Bağlantısı',
        endpointBaseUrl: 'https://sandbox.integration.invalid/v1',
        clientId: 'client-syn-01',
        clientSecret: syntheticSecret,
        apiKey: 'SYNTHETIC-API-KEY-12345',
      })
      .expect(201);

    expect(JSON.stringify(credRes.body)).not.toContain(syntheticSecret);
    expect(JSON.stringify(credRes.body)).not.toContain('secretCiphertext');
    expect(credRes.body.secretFingerprintPreview).toMatch(/^sha256:[a-f0-9]{12}\.\.\.$/);
    expect(harness.logs.join('\n')).not.toContain(syntheticSecret);
  });

  it('blocks unverified live API providers (Zirve/Logo/Luca) fail-closed', async () => {
    harness = await createAuthTestHarness();
    const approver = await harness.stepUpWithPassword(
      await harness.loginAs('approver.a@example.invalid'),
    );

    for (const providerCode of ['ZIRVE_API', 'LOGO_API', 'LUCA_API'] as const) {
      const res = await request(harness.app.getHttpServer())
        .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports/integrations/dispatch`)
        .set('Origin', ALLOWED_ORIGIN)
        .set('Cookie', approver.cookie)
        .set(CSRF_HEADER_NAME, approver.csrfToken)
        .send({
          providerCode,
          credentialId: randomUUID(),
          draftIds: [randomUUID()],
        })
        .expect(422);
      expect(res.body.error.code).toBe('LIVE_API_CONTRACT_UNVERIFIED');
    }
  });

  it('handles token expiry refresh, transient timeout retry, partial failure reconciliation, and error-queue recovery', async () => {
    harness = await createAuthTestHarness();
    const accountant = await harness.loginAs('accountant.a@example.invalid');
    const approver = await harness.stepUpWithPassword(
      await harness.loginAs('approver.a@example.invalid'),
    );

    const draft1 = await createApprovedDraft(harness, accountant, approver, 'INT20260001');
    const draft2 = await createApprovedDraft(harness, accountant, approver, 'INT20260002');

    const credRes = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports/integrations/credentials`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set(CSRF_HEADER_NAME, approver.csrfToken)
      .send({
        providerCode: 'SANDBOX_MOCK_API',
        displayName: 'Sandbox Dayanıklılık Bağlantısı',
        endpointBaseUrl: 'https://sandbox.integration.invalid/v1',
        clientId: 'sandbox-client-01',
        clientSecret: 'SyntheticClientSecret!2026',
        allowedScopes: ['journal:write'],
      })
      .expect(201);
    const credentialId = String(credRes.body.id);

    // 1) Token süresi dolması → otomatik token yenileme + başarılı gönderim
    harness.sandboxIntegrationAdapter.setScenarioMode('TOKEN_EXPIRED_ONCE_THEN_SUCCESS');
    const tokenRefreshRes = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports/integrations/dispatch`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set(CSRF_HEADER_NAME, approver.csrfToken)
      .send({
        providerCode: 'SANDBOX_MOCK_API',
        credentialId,
        draftIds: [draft1],
        maxRetries: 2,
      })
      .expect(200);
    expect(tokenRefreshRes.body.batch.status).toBe('COMPLETED');
    expect(tokenRefreshRes.body.batch.tokenRefreshCount).toBe(2);
    expect(tokenRefreshRes.body.batch.reconciledDebit).toBe('600.00');
    expect(tokenRefreshRes.body.batch.reconciledCredit).toBe('600.00');

    // 2) Geçici timeout → yeniden deneme ile başarılı
    harness.sandboxIntegrationAdapter.setScenarioMode('TRANSIENT_TIMEOUT_THEN_SUCCESS');
    const timeoutRes = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports/integrations/dispatch`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set(CSRF_HEADER_NAME, approver.csrfToken)
      .send({
        providerCode: 'SANDBOX_MOCK_API',
        credentialId,
        draftIds: [draft1],
        maxRetries: 2,
      })
      .expect(200);
    expect(timeoutRes.body.batch.status).toBe('COMPLETED');
    expect(timeoutRes.body.batch.itemOutcomes[0].attempts).toBe(2);

    // 3) Kısmi başarısızlık → mutabakat raporu + başarısız kayıt hata kuyruğuna düşer
    harness.sandboxIntegrationAdapter.setScenarioMode('PARTIAL_FAILURE');
    const partialRes = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports/integrations/dispatch`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set(CSRF_HEADER_NAME, approver.csrfToken)
      .send({
        providerCode: 'SANDBOX_MOCK_API',
        credentialId,
        draftIds: [draft1, draft2],
      })
      .expect(200);
    expect(partialRes.body.batch.status).toBe('PARTIAL_FAILED');
    expect(partialRes.body.batch.succeededCount).toBe(1);
    expect(partialRes.body.batch.failedCount).toBe(1);
    expect(partialRes.body.batch.reconciledDebit).toBe('600.00');
    expect(partialRes.body.batch.reconciledCredit).toBe('600.00');

    const errorQueueRes = await request(harness.app.getHttpServer())
      .get(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports/integrations/error-queue?status=PENDING_RETRY`,
      )
      .set('Cookie', approver.cookie)
      .expect(200);
    expect(errorQueueRes.body.length).toBe(1);
    const failedItemId = String(errorQueueRes.body[0].id);

    // Hata kuyruğundan kurtarma (başarılı moda geçince retry başarıyla tamamlanır)
    harness.sandboxIntegrationAdapter.setScenarioMode('SUCCESS_ALL');
    const retryRes = await request(harness.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports/integrations/error-queue/${failedItemId}/retry`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set(CSRF_HEADER_NAME, approver.csrfToken)
      .send({})
      .expect(200);
    expect(retryRes.body.status).toBe('RETRIED_SUCCEEDED');

    // 4) Kalıcı timeout → tüm kayıtlar FAILED ve hata kuyruğuna düşer
    harness.sandboxIntegrationAdapter.setScenarioMode('PERSISTENT_TIMEOUT');
    const persistentRes = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/exports/integrations/dispatch`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approver.cookie)
      .set(CSRF_HEADER_NAME, approver.csrfToken)
      .send({
        providerCode: 'SANDBOX_MOCK_API',
        credentialId,
        draftIds: [draft2],
        maxRetries: 1,
      })
      .expect(200);
    expect(persistentRes.body.batch.status).toBe('FAILED');
    expect(persistentRes.body.batch.failedCount).toBe(1);
    expect(persistentRes.body.batch.itemOutcomes[0].errorCode).toBe('UPSTREAM_TIMEOUT');
  });
});
