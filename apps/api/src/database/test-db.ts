const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Test veritabanı izolasyon koruması:
 * Yanlışlıkla development veya production veritabanının sıfırlanmasını engeller.
 */
export function assertIsolatedTestDatabaseUrl(databaseUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new Error('Geçersiz TEST_DATABASE_URL formatı.');
  }

  const dbName = parsed.pathname.replace(/^\//, '');
  if (!dbName || !/(^|_)test$/i.test(dbName)) {
    throw new Error(
      `Test DB izolasyon ihlali: veritabanı adı "_test" veya "test" ile bitmelidir (bulunan: "${dbName}").`,
    );
  }

  const allowedHosts = new Set(['127.0.0.1', 'localhost', 'postgres', 'postgres-test']);
  if (!allowedHosts.has(parsed.hostname)) {
    throw new Error(
      `Test DB izolasyon ihlali: yalnızca yerel/CI test hostlarına izin verilir (bulunan: "${parsed.hostname}").`,
    );
  }

  return dbName;
}

/**
 * PostgreSQL RLS oturum değişkeni için tenant ID doğrulayıcısı (ADR-0004).
 */
export function assertValidTenantUuid(tenantId: string): string {
  if (!UUID_RE.test(tenantId)) {
    throw new Error('Geçersiz tenant UUID formatı; RLS bağlamı açılamaz.');
  }
  return tenantId;
}
