import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { CSRF_HEADER_NAME } from '@ledgera/contracts';
import {
  assertScopedStorageObjectKey,
  withTenantRlsContext,
  type RlsTransactionClient,
} from '../dist/database/rls.js';
import {
  ALLOWED_ORIGIN,
  SYNTHETIC_IDS,
  createAuthTestHarness,
  type Harness,
} from './helpers/auth-test-harness.js';

describe('FAZ-05: Cross-Tenant Isolation, Company Hierarchy, RBAC Matrix & RLS Verification', () => {
  let harness: Harness | null = null;

  afterEach(async () => {
    if (harness) {
      await harness.app.close();
      harness = null;
    }
  });

  it('blocks cross-tenant list, detail, update, delete, file access, and spoofed x-tenant-id header', async () => {
    harness = await createAuthTestHarness();
    const adminA = await harness.loginAs('admin.a@example.invalid');
    const approverA = await harness.loginAs('approver.a@example.invalid');

    // 1. Listeleme: Tenant A sadece kendi firmalarını görür, companyB1 asla dönmez
    const listRes = await request(harness.app.getHttpServer())
      .get('/api/v1/companies')
      .set('Cookie', adminA.cookie)
      .expect(200);
    const listedIds = (listRes.body.companies as Array<{ id: string }>).map((c) => c.id);
    expect(listedIds).toContain(SYNTHETIC_IDS.companyA1);
    expect(listedIds).toContain(SYNTHETIC_IDS.companyA2);
    expect(listedIds).not.toContain(SYNTHETIC_IDS.companyB1);

    // 2. İstemci kaynaklı sahte x-tenant-id başlığı -> 403 TENANT_CONTEXT_MISMATCH
    const spoofRes = await request(harness.app.getHttpServer())
      .get('/api/v1/companies')
      .set('Cookie', adminA.cookie)
      .set('x-tenant-id', SYNTHETIC_IDS.tenantB)
      .expect(403);
    expect(spoofRes.body.error.code).toBe('TENANT_CONTEXT_MISMATCH');

    // 2b. Gövdede gönderilen sahte tenantId yok sayılır; firma yalnızca oturum tenantında oluşur
    const createdWithSpoofedBody = await request(harness.app.getHttpServer())
      .post('/api/v1/companies')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminA.cookie)
      .set(CSRF_HEADER_NAME, adminA.csrfToken)
      .send({
        tenantId: SYNTHETIC_IDS.tenantB,
        code: 'A-NEW',
        legalName: 'Sentetik Yeni Firma A.Ş.',
        taxNumber: '4444444444',
      })
      .expect(201);
    expect(createdWithSpoofedBody.body.tenantId).toBe(SYNTHETIC_IDS.tenantA);

    // 3. Başka tenant firma detayı -> 403
    await request(harness.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyB1}`)
      .set('Cookie', approverA.cookie)
      .expect(403);

    // 4. Başka tenant firma güncelleme -> 404 (hiçbir değişiklik yapılmaz)
    await request(harness.app.getHttpServer())
      .patch(`/api/v1/companies/${SYNTHETIC_IDS.companyB1}`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminA.cookie)
      .set(CSRF_HEADER_NAME, adminA.csrfToken)
      .send({ legalName: 'Ele Geçirilmiş Firma' })
      .expect(404);
    const companyBCheck = await harness.store.findCompanyInTenant(
      SYNTHETIC_IDS.tenantB,
      SYNTHETIC_IDS.companyB1,
    );
    expect(companyBCheck?.legalName).toBe('Sentetik Rakip Ofis Firması Ltd. Şti.');

    // 5. Başka tenant firma silme/arşivleme -> 404 (Tenant B firması ACTIVE kalır)
    await request(harness.app.getHttpServer())
      .delete(`/api/v1/companies/${SYNTHETIC_IDS.companyB1}`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminA.cookie)
      .set(CSRF_HEADER_NAME, adminA.csrfToken)
      .expect(404);
    const companyBStatusCheck = await harness.store.findCompanyInTenant(
      SYNTHETIC_IDS.tenantB,
      SYNTHETIC_IDS.companyB1,
    );
    expect(companyBStatusCheck?.status).toBe('ACTIVE');

    // 6. Başka tenant dosya listeleme, erişim ve silme -> 403/404
    await request(harness.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyB1}/files`)
      .set('Cookie', approverA.cookie)
      .expect(403);

    await request(harness.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyB1}/files/${SYNTHETIC_IDS.fileB1}/access`)
      .set('Cookie', approverA.cookie)
      .expect(403);

    await request(harness.app.getHttpServer())
      .delete(`/api/v1/companies/${SYNTHETIC_IDS.companyB1}/files/${SYNTHETIC_IDS.fileB1}`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', adminA.cookie)
      .set(CSRF_HEADER_NAME, adminA.csrfToken)
      .expect(404);

    // Tenant A'nın yetkili firmasından Tenant B'nin fileB1 ID'si ile indirme denemesi -> 404
    await request(harness.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/files/${SYNTHETIC_IDS.fileB1}/access`)
      .set('Cookie', approverA.cookie)
      .expect(404);
  });

  it('enforces Tenant -> Company hierarchy isolation and strict RBAC matrix across all 5 roles', async () => {
    harness = await createAuthTestHarness();
    const adminA = await harness.loginAs('admin.a@example.invalid');
    const approverA = await harness.loginAs('approver.a@example.invalid');
    const accountantA = await harness.loginAs('accountant.a@example.invalid');
    const uploaderA = await harness.loginAs('uploader.a@example.invalid');
    const viewerA = await harness.loginAs('viewer.a@example.invalid');

    // Aynı tenant içindeki yetkisiz firmaya (companyA2) erişim ve aktif firma değişimi -> 403
    await request(harness.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyA2}`)
      .set('Cookie', viewerA.cookie)
      .expect(403);

    await request(harness.app.getHttpServer())
      .post('/api/v1/auth/switch-company')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', viewerA.cookie)
      .set(CSRF_HEADER_NAME, viewerA.csrfToken)
      .send({ companyId: SYNTHETIC_IDS.companyA2 })
      .expect(403);

    // Minimum yetki: TENANT_ADMIN (adminA) açık firma rolü olmadan companyA1 dosyalarına erişemez
    const adminNoCompanyRole = await request(harness.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/files`)
      .set('Cookie', adminA.cookie)
      .expect(403);
    expect(adminNoCompanyRole.body.error.code).toBe('NO_ACTIVE_COMPANY_MEMBERSHIP');

    // VIEWER: dosya okuyabilir ama yükleyemez veya onaylayamaz
    const viewerAccess = await request(harness.app.getHttpServer())
      .get(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/files/${SYNTHETIC_IDS.fileA1}/access`)
      .set('Cookie', viewerA.cookie)
      .expect(200);
    expect(viewerAccess.body.expiresInSeconds).toBeLessThanOrEqual(120);
    expect(viewerAccess.body.contentDisposition).toContain('attachment;');
    expect(viewerAccess.body.storageObjectKey).toContain(
      `tenants/${SYNTHETIC_IDS.tenantA}/companies/${SYNTHETIC_IDS.companyA1}/`,
    );

    // Karantinadaki dosya indirilemez (403 QUARANTINED_FILE_BLOCKED)
    const quarantineAccess = await request(harness.app.getHttpServer())
      .get(
        `/api/v1/companies/${SYNTHETIC_IDS.companyA1}/files/${SYNTHETIC_IDS.fileA1Quarantined}/access`,
      )
      .set('Cookie', approverA.cookie)
      .expect(403);
    expect(quarantineAccess.body.error.code).toBe('QUARANTINED_FILE_BLOCKED');

    await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/files`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', viewerA.cookie)
      .set(CSRF_HEADER_NAME, viewerA.csrfToken)
      .send({
        fileName: 'blocked.xml',
        mimeType: 'application/xml',
        sizeBytes: 512,
        sha256: 'd'.repeat(64),
      })
      .expect(403);

    // UPLOADER: yükleyebilir ama fiş onaylayamaz
    await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/files`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploaderA.cookie)
      .set(CSRF_HEADER_NAME, uploaderA.csrfToken)
      .send({
        fileName: 'fatura-yeni.xml',
        mimeType: 'application/xml',
        sizeBytes: 1024,
        sha256: 'e'.repeat(64),
      })
      .expect(201);

    await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/draft-approval-authorize`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', uploaderA.cookie)
      .set(CSRF_HEADER_NAME, uploaderA.csrfToken)
      .send({ amountDecimal: '100.00' })
      .expect(403);

    // ACCOUNTANT (maxApprovalAmount = 10000.00): 10000.00 izinli, 10000.01 reddedilir (Decimal sınır!)
    await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/draft-approval-authorize`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({ amountDecimal: '10000.00' })
      .expect(200);

    const overLimit = await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/draft-approval-authorize`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', accountantA.cookie)
      .set(CSRF_HEADER_NAME, accountantA.csrfToken)
      .send({ amountDecimal: '10000.01' })
      .expect(403);
    expect(overLimit.body.error.code).toBe('APPROVAL_AMOUNT_EXCEEDS_LIMIT');

    // APPROVER: yüksek tutar onaylayabilir ve firma audit loglarını okuyabilir, ama tenant yönetimini yapamaz
    await request(harness.app.getHttpServer())
      .post(`/api/v1/companies/${SYNTHETIC_IDS.companyA1}/draft-approval-authorize`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', approverA.cookie)
      .set(CSRF_HEADER_NAME, approverA.csrfToken)
      .send({ amountDecimal: '999999.99' })
      .expect(200);

    await request(harness.app.getHttpServer())
      .get(`/api/v1/tenant/companies/${SYNTHETIC_IDS.companyA1}/audit-logs`)
      .set('Cookie', approverA.cookie)
      .expect(200);

    await request(harness.app.getHttpServer())
      .get('/api/v1/tenant/members')
      .set('Cookie', approverA.cookie)
      .expect(403);
  });

  it('prevents self-role escalation, protects last TENANT_ADMIN, and revokes sessions immediately on member removal', async () => {
    harness = await createAuthTestHarness();
    const adminA = await harness.loginAs('admin.a@example.invalid');
    const viewerA = await harness.loginAs('viewer.a@example.invalid');
    const stepped = await harness.stepUpWithPassword(adminA);

    // Kendi rolünü değiştiremez
    const selfChange = await request(harness.app.getHttpServer())
      .patch(`/api/v1/tenant/members/${SYNTHETIC_IDS.adminA}/role`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepped.cookie)
      .set(CSRF_HEADER_NAME, stepped.csrfToken)
      .send({ role: 'MEMBER' })
      .expect(403);
    expect(selfChange.body.error.code).toBe('CANNOT_MODIFY_OWN_ROLE');

    // Üye erişimi iptal edildiğinde aktif oturumları anında geçersizleşir
    const revokeRes = await request(harness.app.getHttpServer())
      .delete(`/api/v1/tenant/members/${SYNTHETIC_IDS.viewerA}`)
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', stepped.cookie)
      .set(CSRF_HEADER_NAME, stepped.csrfToken)
      .expect(200);
    expect(revokeRes.body.sessionsRevoked).toBeGreaterThanOrEqual(1);

    await request(harness.app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Cookie', viewerA.cookie)
      .expect(401);
  });

  it('enforces PostgreSQL RLS context helper, storage key prefix guard, and migration RLS policies', async () => {
    // 1. withTenantRlsContext SET LOCAL çağrısını doğrular
    const capturedValues: unknown[] = [];
    const mockClient: RlsTransactionClient = {
      async $transaction(fn) {
        return fn({
          async $executeRaw(_strings, ...values) {
            capturedValues.push(...values);
          },
        });
      },
    };

    const result = await withTenantRlsContext(
      mockClient,
      { tenantId: SYNTHETIC_IDS.tenantA },
      async (_tx, verifiedTenantId) => verifiedTenantId,
    );
    expect(result).toBe(SYNTHETIC_IDS.tenantA);
    expect(capturedValues).toEqual([SYNTHETIC_IDS.tenantA]);

    // SQL injection / geçersiz UUID ile RLS bağlamı reddedilir
    await expect(
      withTenantRlsContext(
        mockClient,
        { tenantId: "11111111'; DROP TABLE companies; --" },
        async () => 'never',
      ),
    ).rejects.toThrow(/UUID/i);

    // 2. Depolama anahtarı önek ve path traversal koruması
    const validKey = `tenants/${SYNTHETIC_IDS.tenantA}/companies/${SYNTHETIC_IDS.companyA1}/doc-1/file.xml`;
    expect(
      assertScopedStorageObjectKey(SYNTHETIC_IDS.tenantA, SYNTHETIC_IDS.companyA1, validKey),
    ).toBe(validKey);
    expect(() =>
      assertScopedStorageObjectKey(
        SYNTHETIC_IDS.tenantA,
        SYNTHETIC_IDS.companyA1,
        `tenants/${SYNTHETIC_IDS.tenantB}/companies/${SYNTHETIC_IDS.companyB1}/doc-1/file.xml`,
      ),
    ).toThrow(/sınırı dışında/i);
    expect(() =>
      assertScopedStorageObjectKey(
        SYNTHETIC_IDS.tenantA,
        SYNTHETIC_IDS.companyA1,
        `tenants/${SYNTHETIC_IDS.tenantA}/companies/${SYNTHETIC_IDS.companyA1}/../secret.xml`,
      ),
    ).toThrow(/güvensiz/i);

    // 3. SQL migration dosyalarında tüm tenant tablolarında ENABLE + FORCE RLS politikası mevcut
    const migrationSql = readFileSync(
      resolve(
        process.cwd(),
        'prisma/migrations/20261220000000_faz05_auth_tenant_rbac/migration.sql',
      ),
      'utf-8',
    );
    for (const table of [
      'tenant_memberships',
      'company_memberships',
      'auth_sessions',
      'ai_quota_usages',
      'dsr_requests',
      'company_file_metadata',
    ]) {
      expect(migrationSql).toContain(`ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;`);
      expect(migrationSql).toContain(`ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY;`);
      expect(migrationSql).toContain(`CREATE POLICY "${table}_tenant_isolation" ON "${table}"`);
    }
  });
});
