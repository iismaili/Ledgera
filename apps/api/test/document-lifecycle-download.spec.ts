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

describe('FAZ-06: Controlled Downloads, Cross-Tenant Isolation, Retention, Legal Hold & Backup Restore', () => {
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
    fileName: string,
    idempotencyKey: string,
    invoiceId: string,
  ) {
    const content = makeSyntheticXml(invoiceId);
    const init = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/init`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', session.cookie)
      .set(CSRF_HEADER_NAME, session.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, idempotencyKey)
      .send({
        fileName,
        mimeType: 'application/xml',
        sizeBytes: content.length,
        sha256: sha256(content),
      })
      .expect(201);
    await h.objectStorage.simulateClientPresignedUpload(
      init.body.uploadInstruction.uploadToken,
      content,
    );
    const comp = await request(h.app.getHttpServer())
      .post(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/${init.body.session.id}/complete`,
      )
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', session.cookie)
      .set(CSRF_HEADER_NAME, session.csrfToken)
      .send({})
      .expect(200);
    return { doc: comp.body.document, content };
  }

  it('serves downloads with strict security headers, short-lived SigV4 grant, and blocks cross-tenant access', async () => {
    const h = await createAuthTestHarness();
    harnesses.push(h);
    const uploaderA = await h.loginAs('uploader.a@example.invalid');
    const viewerA = await h.loginAs('viewer.a@example.invalid');
    const adminB = await h.loginAs('admin.b@example.invalid');

    const { doc, content } = await uploadCleanXml(
      h,
      uploaderA,
      'satis-faturasi-01.xml',
      'idem-dl-001',
      'DL-2026-001',
    );

    // Depolama anahtarı kullanıcı dosya adını asla içermez
    expect(doc.storageObjectKey).toMatch(
      new RegExp(
        `^tenants/${SYNTHETIC_IDS.tenantA}/companies/${SYNTHETIC_IDS.companyA1}/documents/`,
      ),
    );
    expect(doc.storageObjectKey).not.toContain('satis-faturasi-01.xml');

    // VIEWER indirebilir ama yükleyemez
    await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/uploads/init`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', viewerA.cookie)
      .set(CSRF_HEADER_NAME, viewerA.csrfToken)
      .set(IDEMPOTENCY_KEY_HEADER, 'idem-viewer-forbidden')
      .send({
        fileName: 'x.xml',
        mimeType: 'application/xml',
        sizeBytes: content.length,
        sha256: sha256(content),
      })
      .expect(403);

    // Kontrollü streaming indirme güvenlik başlıkları
    const dlRes = await request(h.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc.id}/download`)
      .set('Cookie', viewerA.cookie)
      .expect(200);

    expect(dlRes.headers['x-content-type-options']).toBe('nosniff');
    expect(dlRes.headers['content-type']).toContain('application/xml');
    expect(dlRes.headers['content-disposition']).toContain('attachment;');
    expect(dlRes.headers['content-disposition']).toContain('filename="satis-faturasi-01.xml"');
    expect(dlRes.headers['content-security-policy']).toContain('sandbox');
    expect(dlRes.headers['cache-control']).toBe('no-store');
    expect(dlRes.text).toBe(content.toString('utf8'));

    // Kısa ömürlü (<=120 sn) imzalı indirme izni (AWS SigV4)
    const grantRes = await request(h.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc.id}/download-grant`)
      .set('Cookie', viewerA.cookie)
      .expect(200);
    expect(grantRes.body.expiresInSeconds).toBeLessThanOrEqual(120);
    expect(grantRes.body.url).toContain('X-Amz-Algorithm=AWS4-HMAC-SHA256');
    expect(grantRes.body.url).toContain('X-Amz-Expires=120');
    expect(grantRes.body.headers['X-Content-Type-Options']).toBe('nosniff');

    // Başka tenant (Tenant B) belgeye erişemez, indiremez, yaşam döngüsünü değiştiremez
    await request(h.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc.id}`)
      .set('Cookie', adminB.cookie)
      .expect(403);
    await request(h.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc.id}/download`)
      .set('Cookie', adminB.cookie)
      .expect(403);
    await request(h.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc.id}/download-grant`)
      .set('Cookie', adminB.cookie)
      .expect(403);
  });

  it('enforces retention, legal hold, step-up MFA on lifecycle changes, physical purge, and verified backup restore', async () => {
    const h = await createAuthTestHarness();
    harnesses.push(h);
    const uploaderA = await h.loginAs('uploader.a@example.invalid');
    const adminA = await h.loginAs('admin.a@example.invalid');

    const { doc, content } = await uploadCleanXml(
      h,
      uploaderA,
      'vuk-belge.xml',
      'idem-life-001',
      'LIFE-2026-001',
    );

    // Step-up MFA olmadan yaşam döngüsü güncellemesi reddedilir (403 STEP_UP_REQUIRED)
    const noStepUp = await request(h.app.getHttpServer())
      .patch(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc.id}/lifecycle`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminA.cookie)
      .set(CSRF_HEADER_NAME, adminA.csrfToken)
      .send({ legalHold: true })
      .expect(403);
    expect(noStepUp.body.error.code).toBe('STEP_UP_REQUIRED');

    const adminStepped = await h.stepUpWithPassword(adminA);

    // 1) Varsayılan 10 yıllık VUK saklama süresi dolmadan silme engellenir (409 RETENTION_PERIOD_ACTIVE)
    const earlyDelete = await request(h.app.getHttpServer())
      .delete(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc.id}`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminStepped.cookie)
      .set(CSRF_HEADER_NAME, adminStepped.csrfToken)
      .expect(409);
    expect(earlyDelete.body.error.code).toBe('RETENTION_PERIOD_ACTIVE');

    // 2) Legal hold etkinleştir -> saklama süresi kısaltılamaz ve silinemez
    await request(h.app.getHttpServer())
      .patch(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc.id}/lifecycle`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminStepped.cookie)
      .set(CSRF_HEADER_NAME, adminStepped.csrfToken)
      .send({ legalHold: true, reason: 'VERGI_INCELEMESI' })
      .expect(200);

    const shortenUnderHold = await request(h.app.getHttpServer())
      .patch(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc.id}/lifecycle`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminStepped.cookie)
      .set(CSRF_HEADER_NAME, adminStepped.csrfToken)
      .send({ retentionUntil: '2025-01-01T00:00:00.000Z' })
      .expect(409);
    expect(shortenUnderHold.body.error.code).toBe('LEGAL_HOLD_ACTIVE');

    // 3) Yedek al, depolama nesnesini simüle ederek sil, SHA-256 doğrulamalı yedekten geri yükle
    const backupRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc.id}/backup`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminStepped.cookie)
      .set(CSRF_HEADER_NAME, adminStepped.csrfToken)
      .send({})
      .expect(200);
    expect(backupRes.body.sha256).toBe(sha256(content));

    // Simüle veri kaybı
    await h.objectStorage.deleteObject(doc.storageBucket, doc.storageObjectKey);
    expect(await h.objectStorage.headObject(doc.storageBucket, doc.storageObjectKey)).toBeNull();

    // Yedekten geri yükle
    const restoreRes = await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc.id}/restore`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminStepped.cookie)
      .set(CSRF_HEADER_NAME, adminStepped.csrfToken)
      .send({ snapshotId: backupRes.body.snapshotId })
      .expect(200);
    expect(restoreRes.body.restored).toBe(true);
    expect(restoreRes.body.sha256).toBe(sha256(content));
    expect(
      await h.objectStorage.headObject(doc.storageBucket, doc.storageObjectKey),
    ).not.toBeNull();

    // 4) Legal hold kaldır + geçmiş saklama tarihi -> soft-delete -> fiziksel purge
    await request(h.app.getHttpServer())
      .patch(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc.id}/lifecycle`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminStepped.cookie)
      .set(CSRF_HEADER_NAME, adminStepped.csrfToken)
      .send({ legalHold: false, reason: 'INCELEME_TAMAMLANDI' })
      .expect(200);

    await request(h.app.getHttpServer())
      .patch(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc.id}/lifecycle`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminStepped.cookie)
      .set(CSRF_HEADER_NAME, adminStepped.csrfToken)
      .send({ retentionUntil: '2026-01-01T00:00:00.000Z' })
      .expect(200);

    await request(h.app.getHttpServer())
      .delete(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc.id}`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminStepped.cookie)
      .set(CSRF_HEADER_NAME, adminStepped.csrfToken)
      .expect(200);

    await request(h.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/documents/${doc.id}/purge`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminStepped.cookie)
      .set(CSRF_HEADER_NAME, adminStepped.csrfToken)
      .send({})
      .expect(200);

    // Fiziksel nesne silinmiş olmalı
    expect(await h.objectStorage.headObject(doc.storageBucket, doc.storageObjectKey)).toBeNull();
  });
});
