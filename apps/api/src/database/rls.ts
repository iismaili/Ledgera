import { assertValidTenantUuid } from './test-db.js';

export interface ScopedTenantContext {
  readonly tenantId: string;
  readonly companyId?: string;
  readonly actorUserId?: string;
}

export interface RlsQueryExecutor {
  $executeRaw(strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown>;
}

export interface RlsTransactionClient {
  $transaction<T>(fn: (tx: RlsQueryExecutor) => Promise<T>): Promise<T>;
}

/**
 * Her tenant-kapsamlı PostgreSQL transaction başında `SET LOCAL app.current_tenant_id`
 * bağlamını zorunlu kılan yardımcı (ADR-0004).
 */
export async function withTenantRlsContext<T>(
  client: RlsTransactionClient,
  context: ScopedTenantContext,
  work: (tx: RlsQueryExecutor, verifiedTenantId: string) => Promise<T>,
): Promise<T> {
  const verifiedTenantId = assertValidTenantUuid(context.tenantId);
  return client.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${verifiedTenantId}, true)`;
    return work(tx, verifiedTenantId);
  });
}

/**
 * S3 nesne anahtarının beklenen tenant ve firma önekini zorunlu olarak taşıdığını doğrular.
 * Path traversal (`..`, backslash, null byte) ve başka tenant/firma öneklerini reddeder.
 */
export function assertScopedStorageObjectKey(
  tenantId: string,
  companyId: string,
  objectKey: string,
): string {
  const verifiedTenantId = assertValidTenantUuid(tenantId);
  const verifiedCompanyId = assertValidTenantUuid(companyId);

  if (
    !objectKey ||
    objectKey.includes('..') ||
    objectKey.includes('\\') ||
    objectKey.includes('\0')
  ) {
    throw new Error('Geçersiz veya güvensiz dosya depolama anahtarı.');
  }

  const expectedPrefix = `tenants/${verifiedTenantId}/companies/${verifiedCompanyId}/`;
  if (!objectKey.startsWith(expectedPrefix) || objectKey.length <= expectedPrefix.length) {
    throw new Error('Dosya depolama anahtarı aktif tenant/firma sınırı dışında.');
  }

  return objectKey;
}
