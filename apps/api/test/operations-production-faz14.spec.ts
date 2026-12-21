import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER_NAME } from '@ledgera/contracts';
import { EXPORTS_STORE_TOKEN, type ExportsStore } from '../dist/exports/exports.types.js';
import { OperationsService } from '../dist/operations/operations.service.js';
import {
  ALLOWED_ORIGIN,
  SYNTHETIC_IDS,
  createAuthTestHarness,
  type Harness,
} from './helpers/auth-test-harness.js';

const SYNTHETIC_METRICS_TOKEN = 'synthetic-metrics-scrape-token-32chars-safe';

describe('FAZ-14: Production Observability, CSP Reporting, Public Status, AI Budget Alarms & Retention Scheduler', () => {
  let harness: Harness | null = null;

  afterEach(async () => {
    if (harness) {
      await harness.app.close();
      harness = null;
    }
  });

  it('propagates W3C traceparent and X-Correlation-Id safely while regenerating invalid trace headers', async () => {
    harness = await createAuthTestHarness();
    const incomingTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const incomingParentSpan = '00f067aa0ba902b7';
    const incomingTraceparent = `00-${incomingTraceId}-${incomingParentSpan}-01`;

    const res = await request(harness.app.getHttpServer())
      .get('/api/v1/health/live')
      .set('traceparent', incomingTraceparent)
      .expect(200);

    const outTraceparent = res.headers.traceparent as string;
    expect(outTraceparent).toMatch(new RegExp(`^00-${incomingTraceId}-[0-9a-f]{16}-01$`));
    expect(outTraceparent).not.toBe(incomingTraceparent);
    expect(res.headers['x-correlation-id']).toBeDefined();

    // Geçersiz veya enjeksiyonlu traceparent reddedilip sunucuda yenisi üretilir
    const invalidRes = await request(harness.app.getHttpServer())
      .get('/api/v1/health/live')
      .set('traceparent', '00-00000000000000000000000000000000-0000000000000000-01')
      .expect(200);
    expect(invalidRes.headers.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(invalidRes.headers.traceparent).not.toContain('00000000000000000000000000000000');
  });

  it('protects /api/v1/metrics as deny-by-default and exports PII-free Prometheus metrics with valid token', async () => {
    harness = await createAuthTestHarness({
      operationsConfig: { metricsAuthToken: SYNTHETIC_METRICS_TOKEN },
    });

    // Yetkisiz erişim -> 401
    await request(harness.app.getHttpServer()).get('/api/v1/metrics').expect(401);
    await request(harness.app.getHttpServer())
      .get('/api/v1/metrics')
      .set('Authorization', 'Bearer wrong-token-value')
      .expect(401);

    // Trafik üret
    await request(harness.app.getHttpServer()).get('/api/v1/health/live').expect(200);

    // Yetkili izleme toplayıcısı -> 200 Prometheus exposition
    const metricsRes = await request(harness.app.getHttpServer())
      .get('/api/v1/metrics')
      .set('Authorization', `Bearer ${SYNTHETIC_METRICS_TOKEN}`)
      .expect(200);

    expect(metricsRes.headers['content-type']).toContain('text/plain');
    expect(metricsRes.text).toContain('ledgera_http_requests_total');
    expect(metricsRes.text).toContain('ledgera_dependency_up{component="database"} 1');
    expect(metricsRes.text).toContain('ledgera_ai_budget_alerts_total{severity="warning"}');
    expect(metricsRes.text).toContain('ledgera_retention_purged_total');
    expect(metricsRes.text).not.toContain('admin.a@example.invalid');
    expect(metricsRes.text).not.toContain(SYNTHETIC_METRICS_TOKEN);
  });

  it('collects CSP violation reports, strips sensitive query strings, and rejects oversized payloads', async () => {
    harness = await createAuthTestHarness({
      operationsConfig: { metricsAuthToken: SYNTHETIC_METRICS_TOKEN },
    });

    await request(harness.app.getHttpServer())
      .post('/api/v1/security/csp-report')
      .set('Content-Type', 'application/csp-report')
      .send(
        JSON.stringify({
          'csp-report': {
            'document-uri':
              'https://app.ledgera.example/review?token=secret_value_123&email=a@b.com',
            'blocked-uri': 'https://evil.invalid/inject.js?session=abc',
            'violated-directive': 'script-src',
            disposition: 'enforce',
          },
        }),
      )
      .expect(204);

    // Reporting API v1 array formatı da desteklenir
    await request(harness.app.getHttpServer())
      .post('/api/v1/security/csp-report')
      .set('Content-Type', 'application/reports+json')
      .send(
        JSON.stringify([
          {
            type: 'csp-violation',
            body: {
              effectiveDirective: 'style-src',
              blockedURL: 'inline',
              documentURL: 'https://app.ledgera.example/documents?vkn=1234567890',
              disposition: 'report',
            },
          },
        ]),
      )
      .expect(204);

    const ops = harness.app.get(OperationsService);
    const reports = ops.listRecentCspReports();
    expect(reports).toHaveLength(2);
    expect(reports[0]?.violatedDirective).toBe('script-src');
    expect(reports[0]?.documentOrigin).toBe('https://app.ledgera.example');
    expect(reports[0]?.blockedOrigin).toBe('https://evil.invalid');
    expect(JSON.stringify(reports)).not.toContain('secret_value_123');
    expect(JSON.stringify(reports)).not.toContain('1234567890');
    expect(harness.logs.join('\n')).not.toContain('secret_value_123');

    // 16 KB üzeri rapor reddedilir -> 413
    const huge = JSON.stringify({ 'csp-report': { 'violated-directive': 'x'.repeat(20_000) } });
    await request(harness.app.getHttpServer())
      .post('/api/v1/security/csp-report')
      .set('Content-Type', 'application/csp-report')
      .send(huge)
      .expect(413);
  });

  it('serves public PII-free /api/v1/status across healthy, degraded, DB-outage and maintenance states', async () => {
    harness = await createAuthTestHarness();

    const healthy = await request(harness.app.getHttpServer()).get('/api/v1/status').expect(200);
    expect(healthy.body.overallStatus).toBe('operational');
    expect(healthy.body.dataResidencyRegion).toBe('tr-istanbul');
    expect(healthy.body.slaTargets.rpoTargetMinutes).toBe(5);
    expect(healthy.body.slaTargets.rtoTargetMinutes).toBe(60);

    // Harici OCR devre kesici açılınca durum degraded_performance olur
    harness.resilience.setDegradationFlags({ externalOcrDegraded: true });
    const degraded = await request(harness.app.getHttpServer()).get('/api/v1/status').expect(200);
    expect(degraded.body.overallStatus).toBe('degraded_performance');

    // DB failover durumunda bile /api/v1/status 200 dönerek kesintiyi duyurur
    harness.resilience.setDegradationFlags({
      databaseAvailable: false,
      externalOcrDegraded: false,
    });
    const outage = await request(harness.app.getHttpServer()).get('/api/v1/status').expect(200);
    expect(outage.body.overallStatus).toBe('partial_outage');

    // Normale döndür ve bakım penceresi akışını doğrula
    harness.resilience.setDegradationFlags({ databaseAvailable: true });
    const adminA = await harness.loginAs('admin.a@example.invalid');
    const uploaderA = await harness.loginAs('uploader.a@example.invalid');

    // Yetkisiz rol bakım penceresi açamaz -> 403
    await request(harness.app.getHttpServer())
      .post('/api/v1/operations/maintenance-windows')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploaderA.cookie)
      .set(CSRF_HEADER_NAME, uploaderA.csrfToken)
      .send({
        title: 'Yetkisiz Bakım',
        message: 'Yetkisiz kullanıcı denemesi.',
        scheduledStartAt: '2026-12-22T02:00:00.000Z',
        scheduledEndAt: '2026-12-22T03:00:00.000Z',
      })
      .expect(403);

    const created = await request(harness.app.getHttpServer())
      .post('/api/v1/operations/maintenance-windows')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminA.cookie)
      .set(CSRF_HEADER_NAME, adminA.csrfToken)
      .send({
        title: 'PostgreSQL 16 Güvenlik Bakımı',
        message: 'Planlı 30 dakikalık bakım penceresi uygulanacaktır.',
        impact: 'MINOR',
        scheduledStartAt: '2026-12-22T02:00:00.000Z',
        scheduledEndAt: '2026-12-22T02:30:00.000Z',
        affectedComponents: ['database', 'api'],
      })
      .expect(201);

    await request(harness.app.getHttpServer())
      .patch(`/api/v1/operations/maintenance-windows/${created.body.id}`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminA.cookie)
      .set(CSRF_HEADER_NAME, adminA.csrfToken)
      .send({ status: 'IN_PROGRESS' })
      .expect(200);

    const maintenanceStatus = await request(harness.app.getHttpServer())
      .get('/api/v1/status')
      .expect(200);
    expect(maintenanceStatus.body.overallStatus).toBe('maintenance');
    expect(maintenanceStatus.body.maintenanceWindows).toHaveLength(1);
  });

  it('triggers 80% AI budget warning alert and enforces both daily and monthly hard budget caps', async () => {
    harness = await createAuthTestHarness();
    const adminA = await harness.loginAs('admin.a@example.invalid');
    const uploaderA = await harness.loginAs('uploader.a@example.invalid');
    const stepped = await harness.stepUpWithPassword(adminA);

    // Günlük $1.00, aylık $1.20 sert bütçe ayarla
    await request(harness.app.getHttpServer())
      .patch('/api/v1/tenant/quotas')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepped.cookie)
      .set(CSRF_HEADER_NAME, stepped.csrfToken)
      .send({
        planCode: 'prod_guarded',
        monthlyAiDocQuota: 100,
        dailyAiHardBudgetUsd: '1.00',
        monthlyAiHardBudgetUsd: '1.20',
        externalAiEnabled: true,
      })
      .expect(200);

    // $0.85 harcama -> %85 kullanım -> izinli ama 80% uyarı alarmı tetiklenir
    const warnRes = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/quota-authorize`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploaderA.cookie)
      .set(CSRF_HEADER_NAME, uploaderA.csrfToken)
      .send({ requestedDocs: 1, estimatedCostUsd: '0.85', consume: true })
      .expect(200);
    expect(warnRes.body.budgetAlertTriggered).toBe(true);

    const statusWarn = await request(harness.app.getHttpServer())
      .get('/api/v1/operations/ai-budget-status')
      .set('Cookie', stepped.cookie)
      .expect(200);
    expect(statusWarn.body.alertLevel).toBe('WARNING');
    expect(statusWarn.body.dailyUtilizationPct).toBe(85);
    expect(statusWarn.body.monthlyHardBudgetUsd).toBe('1.20');

    // Günlük tavanı aşan istek ($0.85 + $0.20 = $1.05 > $1.00) -> 429 AI_BUDGET_EXCEEDED
    const dailyExceeded = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/quota-authorize`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploaderA.cookie)
      .set(CSRF_HEADER_NAME, uploaderA.csrfToken)
      .send({ requestedDocs: 1, estimatedCostUsd: '0.20', consume: true })
      .expect(429);
    expect(dailyExceeded.body.error.code).toBe('AI_BUDGET_EXCEEDED');

    // Günlük tavanı $5.00'e çıkarıp aylık $1.20 tavanını test et ($0.85 + $0.50 = $1.35 > $1.20)
    await request(harness.app.getHttpServer())
      .patch('/api/v1/tenant/quotas')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepped.cookie)
      .set(CSRF_HEADER_NAME, stepped.csrfToken)
      .send({ dailyAiHardBudgetUsd: '5.00', monthlyAiHardBudgetUsd: '1.20' })
      .expect(200);

    const monthlyExceeded = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/quota-authorize`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploaderA.cookie)
      .set(CSRF_HEADER_NAME, uploaderA.csrfToken)
      .send({ requestedDocs: 1, estimatedCostUsd: '0.50', consume: true })
      .expect(429);
    expect(monthlyExceeded.body.error.code).toBe('AI_MONTHLY_BUDGET_EXCEEDED');

    const auditLogs = await harness.store.listAuditLogsInTenant(SYNTHETIC_IDS.tenantA);
    expect(auditLogs.some((a) => a.action === 'ai.budget.warning')).toBe(true);
    expect(auditLogs.some((a) => a.action === 'ai.budget.hard_cap_exceeded')).toBe(true);
  });

  it('executes tenant-scoped retention scheduler across temp sessions, exports, quarantine and expired docs while preserving legalHold and cross-tenant isolation', async () => {
    harness = await createAuthTestHarness();
    const adminA = await harness.loginAs('admin.a@example.invalid');
    const uploaderA = await harness.loginAs('uploader.a@example.invalid');
    const exportsStore = harness.app.get<ExportsStore>(EXPORTS_STORE_TOKEN);

    const now = new Date(harness.nowMs);
    const past20Days = new Date(harness.nowMs - 20 * 24 * 60 * 60 * 1000);
    const past1Day = new Date(harness.nowMs - 24 * 60 * 60 * 1000);

    // 1. Süresi dolmuş geçici upload oturumu (Tenant A)
    const expSessionKey = `tenants/${SYNTHETIC_IDS.tenantA}/companies/${SYNTHETIC_IDS.companyA1}/uploads/temp-expired.xml`;
    await harness.objectStorage.putObjectDirect({
      bucket: 'ledgera-quarantine-dev',
      objectKey: expSessionKey,
      body: Buffer.from('<temp/>'),
      contentType: 'application/xml',
    });
    await harness.documentStore.createUploadSession({
      id: randomUUID(),
      tenantId: SYNTHETIC_IDS.tenantA,
      companyId: SYNTHETIC_IDS.companyA1,
      userId: SYNTHETIC_IDS.uploaderA,
      idempotencyKey: 'idem-expired-session-01',
      uploadMode: 'SINGLE',
      originalFileName: 'temp.xml',
      safeFileName: 'temp.xml',
      declaredMimeType: 'application/xml',
      declaredSizeBytes: 7,
      declaredSha256: '1'.repeat(64),
      storageBucket: 'ledgera-quarantine-dev',
      storageObjectKey: expSessionKey,
      multipartUploadId: null,
      uploadedPartsJson: [],
      status: 'INITIATED',
      expiresAt: past1Day,
      completedDocumentId: null,
      createdAt: past20Days,
      updatedAt: past20Days,
    });

    // 2. Saklama süresi dolmuş export dosyası (Tenant A) + Tenant B kontrol export'u
    const exportKeyA = `tenants/${SYNTHETIC_IDS.tenantA}/companies/${SYNTHETIC_IDS.companyA1}/exports/old-export.csv`;
    const exportKeyB = `tenants/${SYNTHETIC_IDS.tenantB}/companies/${SYNTHETIC_IDS.companyB1}/exports/old-export-b.csv`;
    await harness.objectStorage.putObjectDirect({
      bucket: 'ledgera-exports-dev',
      objectKey: exportKeyA,
      body: Buffer.from('a,b\n1,2'),
      contentType: 'text/csv',
    });
    await harness.objectStorage.putObjectDirect({
      bucket: 'ledgera-exports-dev',
      objectKey: exportKeyB,
      body: Buffer.from('a,b\n1,2'),
      contentType: 'text/csv',
    });
    const expJobAId = randomUUID();
    const expJobBId = randomUUID();
    for (const [id, tenantId, companyId, key] of [
      [expJobAId, SYNTHETIC_IDS.tenantA, SYNTHETIC_IDS.companyA1, exportKeyA],
      [expJobBId, SYNTHETIC_IDS.tenantB, SYNTHETIC_IDS.companyB1, exportKeyB],
    ] as const) {
      await exportsStore.createJobAtomic({
        id,
        tenantId,
        companyId,
        createdByUserId: SYNTHETIC_IDS.adminA,
        profileCode: 'LEDGERA_STANDARD_CSV_V1',
        profileVersion: '1.0.0',
        format: 'CSV',
        status: 'READY',
        draftIds: [randomUUID()],
        idempotencyKey: null,
        fileName: 'old-export.csv',
        contentType: 'text/csv',
        storageBucket: 'ledgera-exports-dev',
        storageObjectKey: key,
        fileSizeBytes: 7,
        fileSha256: '2'.repeat(64),
        rowCount: 1,
        totalDebit: '100.00',
        totalCredit: '100.00',
        currency: 'TRY',
        manifest: {
          schemaVersion: '1.0.0',
          exportJobId: id,
          tenantId,
          companyId,
          profileCode: 'LEDGERA_STANDARD_CSV_V1',
          profileVersion: '1.0.0',
          format: 'CSV',
          generatedAt: past20Days.toISOString(),
          fileName: 'old-export.csv',
          fileSha256: '2'.repeat(64),
          rowCount: 1,
          draftCount: 1,
          totalDebit: '100.00',
          totalCredit: '100.00',
          currency: 'TRY',
          formulaSanitizedCellCount: 0,
          entries: [],
        },
        retentionExpiresAt: past1Day.toISOString(),
        purgedAt: null,
        downloadCount: 0,
        lastDownloadedAt: null,
        externalConfirmedAt: null,
        externalReference: null,
        createdAt: past20Days.toISOString(),
        updatedAt: past20Days.toISOString(),
      });
    }

    // 3. Karantina süresi (14 gün) dolmuş belge (Tenant A)
    const quarantineDocId = randomUUID();
    const quarantineKey = `tenants/${SYNTHETIC_IDS.tenantA}/companies/${SYNTHETIC_IDS.companyA1}/${quarantineDocId}/quarantined.pdf`;
    await harness.objectStorage.putObjectDirect({
      bucket: 'ledgera-quarantine-dev',
      objectKey: quarantineKey,
      body: Buffer.from('%PDF-1.4'),
      contentType: 'application/pdf',
    });
    await harness.documentStore.createDocument({
      id: quarantineDocId,
      tenantId: SYNTHETIC_IDS.tenantA,
      companyId: SYNTHETIC_IDS.companyA1,
      uploadedByUserId: SYNTHETIC_IDS.uploaderA,
      parentDocumentId: null,
      pageRangeStart: null,
      pageRangeEnd: null,
      originalFileName: 'quarantined.pdf',
      safeFileName: 'quarantined.pdf',
      documentType: 'PDF_INVOICE',
      declaredMimeType: 'application/pdf',
      detectedMimeType: 'application/pdf',
      sizeBytes: 8,
      pageCount: 1,
      sha256: '3'.repeat(64),
      storageBucket: 'ledgera-quarantine-dev',
      storageObjectKey: quarantineKey,
      status: 'QUARANTINED',
      quarantineReason: 'EICAR_TEST_SIGNATURE',
      duplicateOfDocumentId: null,
      legalHold: false,
      retentionUntil: new Date(harness.nowMs + 365 * 24 * 60 * 60 * 1000),
      deletedAt: null,
      purgedAt: null,
      createdAt: past20Days,
      updatedAt: past20Days,
    });

    // 4. Saklama süresi dolmuş normal belge (imha edilmeli) + legalHold=true belge (KORUNMALI)
    const expiredDocId = randomUUID();
    const expiredKey = `tenants/${SYNTHETIC_IDS.tenantA}/companies/${SYNTHETIC_IDS.companyA1}/${expiredDocId}/expired.xml`;
    await harness.objectStorage.putObjectDirect({
      bucket: 'ledgera-documents-dev',
      objectKey: expiredKey,
      body: Buffer.from('<Invoice/>'),
      contentType: 'application/xml',
    });
    await harness.documentStore.createDocument({
      id: expiredDocId,
      tenantId: SYNTHETIC_IDS.tenantA,
      companyId: SYNTHETIC_IDS.companyA1,
      uploadedByUserId: SYNTHETIC_IDS.uploaderA,
      parentDocumentId: null,
      pageRangeStart: null,
      pageRangeEnd: null,
      originalFileName: 'expired.xml',
      safeFileName: 'expired.xml',
      documentType: 'UBL_TR_XML',
      declaredMimeType: 'application/xml',
      detectedMimeType: 'application/xml',
      sizeBytes: 10,
      pageCount: 1,
      sha256: '4'.repeat(64),
      storageBucket: 'ledgera-documents-dev',
      storageObjectKey: expiredKey,
      status: 'READY_FOR_PROCESSING',
      quarantineReason: null,
      duplicateOfDocumentId: null,
      legalHold: false,
      retentionUntil: past1Day,
      deletedAt: null,
      purgedAt: null,
      createdAt: past20Days,
      updatedAt: past20Days,
    });

    const legalHoldDocId = randomUUID();
    const legalHoldKey = `tenants/${SYNTHETIC_IDS.tenantA}/companies/${SYNTHETIC_IDS.companyA1}/${legalHoldDocId}/vuk-held.xml`;
    await harness.objectStorage.putObjectDirect({
      bucket: 'ledgera-documents-dev',
      objectKey: legalHoldKey,
      body: Buffer.from('<Invoice/>'),
      contentType: 'application/xml',
    });
    await harness.documentStore.createDocument({
      id: legalHoldDocId,
      tenantId: SYNTHETIC_IDS.tenantA,
      companyId: SYNTHETIC_IDS.companyA1,
      uploadedByUserId: SYNTHETIC_IDS.uploaderA,
      parentDocumentId: null,
      pageRangeStart: null,
      pageRangeEnd: null,
      originalFileName: 'vuk-held.xml',
      safeFileName: 'vuk-held.xml',
      documentType: 'UBL_TR_XML',
      declaredMimeType: 'application/xml',
      detectedMimeType: 'application/xml',
      sizeBytes: 10,
      pageCount: 1,
      sha256: '5'.repeat(64),
      storageBucket: 'ledgera-documents-dev',
      storageObjectKey: legalHoldKey,
      status: 'READY_FOR_PROCESSING',
      quarantineReason: null,
      duplicateOfDocumentId: null,
      legalHold: true,
      retentionUntil: past1Day,
      deletedAt: null,
      purgedAt: null,
      createdAt: past20Days,
      updatedAt: past20Days,
    });

    // Yetkisiz rol (uploader) ve step-up'sız admin reddedilir -> 403
    await request(harness.app.getHttpServer())
      .post('/api/v1/operations/retention/run')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploaderA.cookie)
      .set(CSRF_HEADER_NAME, uploaderA.csrfToken)
      .send({})
      .expect(403);

    await request(harness.app.getHttpServer())
      .post('/api/v1/operations/retention/run')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminA.cookie)
      .set(CSRF_HEADER_NAME, adminA.csrfToken)
      .send({})
      .expect(403);

    // Step-up MFA tamamlayan Tenant A yöneticisi zamanlayıcıyı çalıştırır
    const stepped = await harness.stepUpWithPassword(adminA);
    const sweepRes = await request(harness.app.getHttpServer())
      .post('/api/v1/operations/retention/run')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepped.cookie)
      .set(CSRF_HEADER_NAME, stepped.csrfToken)
      .send({})
      .expect(200);

    expect(sweepRes.body.expiredUploadSessionsCleaned).toBe(1);
    expect(sweepRes.body.expiredExportFilesPurged).toBe(1);
    expect(sweepRes.body.expiredQuarantinedDocsPurged).toBe(1);
    expect(sweepRes.body.expiredDocumentsPurged).toBe(1);
    expect(sweepRes.body.skippedLegalHoldCount).toBe(1);
    expect(sweepRes.body.purgedExportJobIds).toEqual([expJobAId]);

    // VUK/TTK legalHold belge silinmemiş olmalı!
    const heldDoc = await harness.documentStore.findDocumentByIdInTenant(
      SYNTHETIC_IDS.tenantA,
      SYNTHETIC_IDS.companyA1,
      legalHoldDocId,
    );
    expect(heldDoc?.purgedAt).toBeNull();
    expect(
      await harness.objectStorage.headObject('ledgera-documents-dev', legalHoldKey),
    ).not.toBeNull();

    // Tenant B export dosyasına kesinlikle dokunulmamış olmalı!
    const jobB = await exportsStore.findJobById(
      SYNTHETIC_IDS.tenantB,
      SYNTHETIC_IDS.companyB1,
      expJobBId,
    );
    expect(jobB?.purgedAt).toBeNull();
    expect(
      await harness.objectStorage.headObject('ledgera-exports-dev', exportKeyB),
    ).not.toBeNull();
    expect(now.getTime()).toBeGreaterThan(0);
  });
});
