import { PrismaClient } from '@prisma/client';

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
  try {
    const syntheticTenantId = '11111111-1111-4111-8111-111111111111';
    const syntheticCompanyId = '22222222-2222-4222-8222-222222222222';

    await prisma.tenant.upsert({
      where: { id: syntheticTenantId },
      update: { name: 'Sentetik SMMM Ofisi A.Ş. (Test)' },
      create: {
        id: syntheticTenantId,
        slug: 'sentetik-smmm-test',
        name: 'Sentetik SMMM Ofisi A.Ş. (Test)',
        dataResidencyRegion: 'tr-istanbul',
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
