import { PrismaClient } from '@prisma/client';
import { CryptoService } from '../src/auth/crypto.service.js';

/**
 * Yalnızca sentetik geliştirme ve test verisi üretir (gerçek müşteri verisi yasaktır).
 * İdempotent çalışır: tekrar çalıştırıldığında mevcut sentetik kayıtları günceller.
 */
async function main(): Promise<void> {
  const appEnv = process.env.APP_ENV ?? 'development';
  if (appEnv === 'production') {
    throw new Error('Seed scripti production ortamında çalıştırılamaz.');
  }

  const prisma = new PrismaClient();
  const crypto = new CryptoService();

  try {
    const syntheticTenantId = '11111111-1111-4111-8111-111111111111';
    const syntheticCompanyId = '22222222-2222-4222-8222-222222222222';
    const syntheticAdminUserId = '33333333-3333-4333-8333-333333333333';
    const syntheticApproverUserId = '44444444-4444-4444-8444-444444444444';

    const devPasswordHash = await crypto.hash('SyntheticDevOnlyPass!2026');

    await prisma.tenant.upsert({
      where: { id: syntheticTenantId },
      update: { name: 'Sentetik SMMM Ofisi A.Ş. (Test)' },
      create: {
        id: syntheticTenantId,
        slug: 'sentetik-smmm-test',
        name: 'Sentetik SMMM Ofisi A.Ş. (Test)',
        dataResidencyRegion: 'tr-istanbul',
        planCode: 'mvp0_xml_only',
        monthlyAiDocQuota: 0,
        dailyAiHardBudgetUsd: '0.00',
        externalAiEnabled: false,
      },
    });

    await prisma.user.upsert({
      where: { id: syntheticAdminUserId },
      update: { fullName: 'Sentetik Ofis Yöneticisi' },
      create: {
        id: syntheticAdminUserId,
        email: 'admin.sentetik@example.invalid',
        fullName: 'Sentetik Ofis Yöneticisi',
        passwordHash: devPasswordHash,
        status: 'ACTIVE',
      },
    });

    await prisma.user.upsert({
      where: { id: syntheticApproverUserId },
      update: { fullName: 'Sentetik SMMM Onaylayıcı' },
      create: {
        id: syntheticApproverUserId,
        email: 'smmm.sentetik@example.invalid',
        fullName: 'Sentetik SMMM Onaylayıcı',
        passwordHash: devPasswordHash,
        status: 'ACTIVE',
      },
    });

    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${syntheticTenantId}, true)`;

      await tx.company.upsert({
        where: { id: syntheticCompanyId },
        update: { legalName: 'Sentetik Örnek Ticaret Ltd. Şti.' },
        create: {
          id: syntheticCompanyId,
          tenantId: syntheticTenantId,
          code: 'SYN-001',
          legalName: 'Sentetik Örnek Ticaret Ltd. Şti.',
          taxNumber: '1111111111',
          defaultCurrency: 'TRY',
          approvalThreshold: '50000.00',
        },
      });

      await tx.tenantMembership.upsert({
        where: {
          tenantId_userId: { tenantId: syntheticTenantId, userId: syntheticAdminUserId },
        },
        update: { role: 'TENANT_ADMIN', status: 'ACTIVE' },
        create: {
          tenantId: syntheticTenantId,
          userId: syntheticAdminUserId,
          role: 'TENANT_ADMIN',
          status: 'ACTIVE',
        },
      });

      await tx.tenantMembership.upsert({
        where: {
          tenantId_userId: { tenantId: syntheticTenantId, userId: syntheticApproverUserId },
        },
        update: { role: 'MEMBER', status: 'ACTIVE' },
        create: {
          tenantId: syntheticTenantId,
          userId: syntheticApproverUserId,
          role: 'MEMBER',
          status: 'ACTIVE',
        },
      });

      await tx.companyMembership.upsert({
        where: {
          tenantId_companyId_userId: {
            tenantId: syntheticTenantId,
            companyId: syntheticCompanyId,
            userId: syntheticApproverUserId,
          },
        },
        update: { role: 'APPROVER', status: 'ACTIVE' },
        create: {
          tenantId: syntheticTenantId,
          companyId: syntheticCompanyId,
          userId: syntheticApproverUserId,
          role: 'APPROVER',
          canExportApproved: true,
          status: 'ACTIVE',
        },
      });
    });

    console.log('Sentetik geliştirme seed verisi başarıyla uygulandı.');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => {
  console.error('Seed hatası:', err instanceof Error ? err.message : 'Bilinmeyen hata');
  process.exit(1);
});
