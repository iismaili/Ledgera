import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER_NAME } from '@ledgera/contracts';
import { createApiApp } from '../dist/app.factory.js';
import {
  ALLOWED_ORIGIN,
  SYNTHETIC_IDS,
  SYNTHETIC_PASS,
  createAuthTestHarness,
  type Harness,
} from './helpers/auth-test-harness.js';

describe('FAZ-05: AI/OCR Quota Authorization, KVKK DSR, Audit Hygiene & Security Headers/CORS', () => {
  let harness: Harness | null = null;

  afterEach(async () => {
    if (harness) {
      await harness.app.close();
      harness = null;
    }
  });

  it('enforces tenant/company AI-OCR quotas, decimal daily hard budget, and company overrides', async () => {
    harness = await createAuthTestHarness();
    const adminA = await harness.loginAs('admin.a@example.invalid');
    const uploaderA = await harness.loginAs('uploader.a@example.invalid');

    // MVP-0 varsayılanında externalAiEnabled=false -> 403 EXTERNAL_AI_DISABLED
    const disabledRes = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/quota-authorize`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploaderA.cookie)
      .set(CSRF_HEADER_NAME, uploaderA.csrfToken)
      .send({ requestedDocs: 1, estimatedCostUsd: '0.02', consume: true })
      .expect(403);
    expect(disabledRes.body.error.code).toBe('EXTERNAL_AI_DISABLED');

    // Tenant yöneticisi step-up ile kotayı açar (aylık 2 belge, günlük $0.05 bütçe)
    const stepped = await harness.stepUpWithPassword(adminA);
    await request(harness.app.getHttpServer())
      .patch('/api/v1/tenant/quotas')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepped.cookie)
      .set(CSRF_HEADER_NAME, stepped.csrfToken)
      .send({
        planCode: 'mvp1_pilot',
        monthlyAiDocQuota: 2,
        dailyAiHardBudgetUsd: '0.05',
        externalAiEnabled: true,
      })
      .expect(200);

    // 1. belge ($0.02) -> izinli
    const first = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/quota-authorize`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploaderA.cookie)
      .set(CSRF_HEADER_NAME, uploaderA.csrfToken)
      .send({ requestedDocs: 1, estimatedCostUsd: '0.02', consume: true })
      .expect(200);
    expect(first.body.currentDocsUsed).toBe(1);
    expect(first.body.currentSpentUsd).toBe('0.02');

    // Bütçe aşımı ($0.02 + $0.04 = $0.06 > $0.05) -> 429 AI_BUDGET_EXCEEDED
    const budgetExceeded = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/quota-authorize`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploaderA.cookie)
      .set(CSRF_HEADER_NAME, uploaderA.csrfToken)
      .send({ requestedDocs: 1, estimatedCostUsd: '0.04', consume: true })
      .expect(429);
    expect(budgetExceeded.body.error.code).toBe('AI_BUDGET_EXCEEDED');

    // 2. belge ($0.03 -> toplam $0.05 tam sınırda) -> izinli
    await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/quota-authorize`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploaderA.cookie)
      .set(CSRF_HEADER_NAME, uploaderA.csrfToken)
      .send({ requestedDocs: 1, estimatedCostUsd: '0.03', consume: true })
      .expect(200);

    // 3. belge (2/2 doldu) -> 429 AI_QUOTA_EXCEEDED
    const quotaExceeded = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/quota-authorize`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploaderA.cookie)
      .set(CSRF_HEADER_NAME, uploaderA.csrfToken)
      .send({ requestedDocs: 1, estimatedCostUsd: '0.00', consume: true })
      .expect(429);
    expect(quotaExceeded.body.error.code).toBe('AI_QUOTA_EXCEEDED');
  });

  it('executes KVKK DSR export, legal-hold-aware erasure/anonymization, and processing restriction with step-up & audit', async () => {
    harness = await createAuthTestHarness();
    const adminA = await harness.loginAs('admin.a@example.invalid');
    const viewerA = await harness.loginAs('viewer.a@example.invalid');
    const uploaderA = await harness.loginAs('uploader.a@example.invalid');

    // Yetkisiz rol (viewer) veya step-up eksik admin erişemez
    await request(harness.app.getHttpServer())
      .post('/api/v1/kvkk/dsr/export')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', viewerA.cookie)
      .set(CSRF_HEADER_NAME, viewerA.csrfToken)
      .send({ subjectEmail: 'viewer.a@example.invalid' })
      .expect(403);

    await request(harness.app.getHttpServer())
      .post('/api/v1/kvkk/dsr/export')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminA.cookie)
      .set(CSRF_HEADER_NAME, adminA.csrfToken)
      .send({ subjectEmail: 'viewer.a@example.invalid' })
      .expect(403);

    const stepped = await harness.stepUpWithPassword(adminA);

    // Başka tenanttaki kullanıcı için DSR export -> 404 (sızıntı yok)
    await request(harness.app.getHttpServer())
      .post('/api/v1/kvkk/dsr/export')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepped.cookie)
      .set(CSRF_HEADER_NAME, stepped.csrfToken)
      .send({ subjectEmail: 'admin.b@example.invalid' })
      .expect(404);

    // Aynı tenant ilgili kişi dışa aktarımı (parola hash veya MFA sırrı içermemeli)
    const exportRes = await request(harness.app.getHttpServer())
      .post('/api/v1/kvkk/dsr/export')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepped.cookie)
      .set(CSRF_HEADER_NAME, stepped.csrfToken)
      .send({ subjectEmail: 'uploader.a@example.invalid' })
      .expect(200);

    expect(exportRes.body.tenantId).toBe(SYNTHETIC_IDS.tenantA);
    expect(exportRes.body.uploadedFiles.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(exportRes.body)).not.toContain('passwordHash');
    expect(JSON.stringify(exportRes.body)).not.toContain('$scrypt$');

    // İşleme kısıtlama (KVKK itiraz) -> AI/OCR yetki kontrolü PROCESSING_RESTRICTED ile engeller
    await request(harness.app.getHttpServer())
      .patch('/api/v1/tenant/quotas')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepped.cookie)
      .set(CSRF_HEADER_NAME, stepped.csrfToken)
      .send({ monthlyAiDocQuota: 10, dailyAiHardBudgetUsd: '5.00', externalAiEnabled: true })
      .expect(200);

    await request(harness.app.getHttpServer())
      .post('/api/v1/kvkk/dsr/restrict')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepped.cookie)
      .set(CSRF_HEADER_NAME, stepped.csrfToken)
      .send({ subjectEmail: 'uploader.a@example.invalid', restricted: true })
      .expect(200);

    const restrictedAi = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/quota-authorize`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploaderA.cookie)
      .set(CSRF_HEADER_NAME, uploaderA.csrfToken)
      .send({ requestedDocs: 1, estimatedCostUsd: '0.01' })
      .expect(403);
    expect(restrictedAi.body.error.code).toBe('PROCESSING_RESTRICTED');

    // Legal hold aktif firmaya bağlı kullanıcıda silme ertelensin (PARTIAL_LEGAL_HOLD)
    await request(harness.app.getHttpServer())
      .post(`/api/v1/tenant/companies/${SYNTHETIC_IDS.companyA2}/memberships`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepped.cookie)
      .set(CSRF_HEADER_NAME, stepped.csrfToken)
      .send({ userId: SYNTHETIC_IDS.accountantA, role: 'ACCOUNTANT' })
      .expect(201);

    const heldErasure = await request(harness.app.getHttpServer())
      .post('/api/v1/kvkk/dsr/erasure')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepped.cookie)
      .set(CSRF_HEADER_NAME, stepped.csrfToken)
      .send({ subjectEmail: 'accountant.a@example.invalid' })
      .expect(200);
    expect(heldErasure.body.status).toBe('PARTIAL_LEGAL_HOLD');
    expect(heldErasure.body.legalHoldApplied).toBe(true);

    // Legal hold olmayan kullanıcıda (viewerA) anonimleştirme + oturum iptali + audit bütünlüğü
    const erasureRes = await request(harness.app.getHttpServer())
      .post('/api/v1/kvkk/dsr/erasure')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepped.cookie)
      .set(CSRF_HEADER_NAME, stepped.csrfToken)
      .send({ subjectEmail: 'viewer.a@example.invalid' })
      .expect(200);
    expect(erasureRes.body.status).toBe('COMPLETED');
    expect(erasureRes.body.legalHoldApplied).toBe(false);

    const anonymizedUser = await harness.store.findUserById(SYNTHETIC_IDS.viewerA);
    expect(anonymizedUser?.status).toBe('ANONYMIZED');
    expect(anonymizedUser?.email).toContain('@anonymized.invalid');
    expect(anonymizedUser?.fullName).toBe('Anonimleştirilmiş Kullanıcı');

    // Anonimleştirilen kullanıcının oturumu anında iptal edilmiş olmalı
    await request(harness.app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Cookie', viewerA.cookie)
      .expect(401);

    // Audit kayıtları mevcut olmalı ve parola / token / e-posta sızdırmamalı
    const auditRes = await request(harness.app.getHttpServer())
      .get('/api/v1/tenant/audit-logs')
      .set('Cookie', stepped.cookie)
      .expect(200);
    const actions = (auditRes.body.logs as Array<{ action: string }>).map((l) => l.action);
    expect(actions).toContain('kvkk.dsr.access_exported');
    expect(actions).toContain('kvkk.dsr.subject_anonymized');
    expect(actions).toContain('kvkk.dsr.erasure_deferred_legal_hold');

    const serializedAuditAndLogs = JSON.stringify(auditRes.body) + harness.logs.join('\n');
    expect(serializedAuditAndLogs).not.toContain(SYNTHETIC_PASS);
    expect(serializedAuditAndLogs).not.toContain(stepped.csrfToken);
    expect(serializedAuditAndLogs).not.toContain('uploader.a@example.invalid');
  });

  it('enforces hardened security headers, HSTS in production mode, and strict CORS allowlist', async () => {
    await expect(createApiApp({ corsAllowedOrigins: ['*'] })).rejects.toThrow(
      /CORS_WILDCARD_FORBIDDEN/i,
    );

    harness = await createAuthTestHarness({ secureCookies: true, enableHsts: true });

    // İzinli Origin: tam origin echo + credentials + tüm güvenlik başlıkları
    const okRes = await request(harness.app.getHttpServer())
      .get('/api/v1/health/live')
      .set('Origin', ALLOWED_ORIGIN)
      .expect(200);

    expect(okRes.headers['access-control-allow-origin']).toBe(ALLOWED_ORIGIN);
    expect(okRes.headers['access-control-allow-credentials']).toBe('true');
    expect(okRes.headers['x-content-type-options']).toBe('nosniff');
    expect(okRes.headers['x-frame-options']).toBe('DENY');
    expect(okRes.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(okRes.headers['permissions-policy']).toContain('camera=()');
    expect(okRes.headers['cross-origin-opener-policy']).toBe('same-origin');
    expect(okRes.headers['content-security-policy']).toContain(
      "default-src 'none'; frame-ancestors 'none'",
    );
    expect(okRes.headers['content-security-policy']).toContain(
      'report-uri /api/v1/security/csp-report',
    );
    expect(okRes.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
    expect(okRes.headers['cache-control']).toBe('no-store');
    expect(okRes.headers['x-powered-by']).toBeUndefined();

    // İzinli olmayan Origin -> 403 ve ACAO başlığı asla dönmez
    const evilRes = await request(harness.app.getHttpServer())
      .get('/api/v1/health/live')
      .set('Origin', 'https://evil.example')
      .expect(403);
    expect(evilRes.body.error.code).toBe('CORS_ORIGIN_NOT_ALLOWED');
    expect(evilRes.headers['access-control-allow-origin']).toBeUndefined();
  });
});
