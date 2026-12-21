/**
 * PostgreSQL bağlantı havuzu (connection pool) ve sorgu zaman aşımı sınırları (FAZ-12).
 *
 * Amaç:
 * - Prisma / PostgreSQL bağlantı havuzunun sınırsız büyümesini engellemek
 * - Yavaş sorguların veya uzun açık transaction'ların havuzu kilitlemesini önlemek
 * - PgBouncer (transaction pooling) uyumluluğunu ve güvenli timeout parametrelerini doğrulamak
 */

export interface DatabasePoolConfig {
  readonly connectionLimit: number;
  readonly poolTimeoutSeconds: number;
  readonly connectTimeoutSeconds: number;
  readonly statementTimeoutMs: number;
  readonly idleInTransactionTimeoutMs: number;
  readonly lockTimeoutMs: number;
  readonly pgbouncer: boolean;
}

export const DATABASE_POOL_LIMITS = {
  minConnectionLimit: 2,
  maxConnectionLimit: 50,
  defaultApiConnectionLimit: 10,
  defaultWorkerConnectionLimit: 4,
  minPoolTimeoutSeconds: 2,
  maxPoolTimeoutSeconds: 30,
  defaultPoolTimeoutSeconds: 10,
  defaultConnectTimeoutSeconds: 5,
  minStatementTimeoutMs: 1_000,
  maxStatementTimeoutMs: 30_000,
  defaultStatementTimeoutMs: 10_000,
  defaultIdleInTransactionTimeoutMs: 15_000,
  defaultLockTimeoutMs: 5_000,
} as const;

export const DEFAULT_API_POOL_CONFIG: DatabasePoolConfig = {
  connectionLimit: DATABASE_POOL_LIMITS.defaultApiConnectionLimit,
  poolTimeoutSeconds: DATABASE_POOL_LIMITS.defaultPoolTimeoutSeconds,
  connectTimeoutSeconds: DATABASE_POOL_LIMITS.defaultConnectTimeoutSeconds,
  statementTimeoutMs: DATABASE_POOL_LIMITS.defaultStatementTimeoutMs,
  idleInTransactionTimeoutMs: DATABASE_POOL_LIMITS.defaultIdleInTransactionTimeoutMs,
  lockTimeoutMs: DATABASE_POOL_LIMITS.defaultLockTimeoutMs,
  pgbouncer: false,
};

export interface PoolValidationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly normalized: DatabasePoolConfig;
}

export function validateDatabasePoolConfig(
  input: Partial<DatabasePoolConfig>,
): PoolValidationResult {
  const normalized: DatabasePoolConfig = {
    connectionLimit: input.connectionLimit ?? DEFAULT_API_POOL_CONFIG.connectionLimit,
    poolTimeoutSeconds: input.poolTimeoutSeconds ?? DEFAULT_API_POOL_CONFIG.poolTimeoutSeconds,
    connectTimeoutSeconds:
      input.connectTimeoutSeconds ?? DEFAULT_API_POOL_CONFIG.connectTimeoutSeconds,
    statementTimeoutMs: input.statementTimeoutMs ?? DEFAULT_API_POOL_CONFIG.statementTimeoutMs,
    idleInTransactionTimeoutMs:
      input.idleInTransactionTimeoutMs ?? DEFAULT_API_POOL_CONFIG.idleInTransactionTimeoutMs,
    lockTimeoutMs: input.lockTimeoutMs ?? DEFAULT_API_POOL_CONFIG.lockTimeoutMs,
    pgbouncer: input.pgbouncer ?? DEFAULT_API_POOL_CONFIG.pgbouncer,
  };

  const errors: string[] = [];
  if (
    !Number.isInteger(normalized.connectionLimit) ||
    normalized.connectionLimit < DATABASE_POOL_LIMITS.minConnectionLimit ||
    normalized.connectionLimit > DATABASE_POOL_LIMITS.maxConnectionLimit
  ) {
    errors.push(
      `connectionLimit [${DATABASE_POOL_LIMITS.minConnectionLimit}..${DATABASE_POOL_LIMITS.maxConnectionLimit}] aralığında olmalıdır.`,
    );
  }
  if (
    !Number.isInteger(normalized.poolTimeoutSeconds) ||
    normalized.poolTimeoutSeconds < DATABASE_POOL_LIMITS.minPoolTimeoutSeconds ||
    normalized.poolTimeoutSeconds > DATABASE_POOL_LIMITS.maxPoolTimeoutSeconds
  ) {
    errors.push(
      `poolTimeoutSeconds [${DATABASE_POOL_LIMITS.minPoolTimeoutSeconds}..${DATABASE_POOL_LIMITS.maxPoolTimeoutSeconds}] aralığında olmalıdır.`,
    );
  }
  if (
    !Number.isInteger(normalized.statementTimeoutMs) ||
    normalized.statementTimeoutMs < DATABASE_POOL_LIMITS.minStatementTimeoutMs ||
    normalized.statementTimeoutMs > DATABASE_POOL_LIMITS.maxStatementTimeoutMs
  ) {
    errors.push(
      `statementTimeoutMs [${DATABASE_POOL_LIMITS.minStatementTimeoutMs}..${DATABASE_POOL_LIMITS.maxStatementTimeoutMs}] aralığında olmalıdır.`,
    );
  }
  if (
    !Number.isInteger(normalized.lockTimeoutMs) ||
    normalized.lockTimeoutMs < 500 ||
    normalized.lockTimeoutMs > normalized.statementTimeoutMs
  ) {
    errors.push('lockTimeoutMs 500ms ile statementTimeoutMs arasında olmalıdır.');
  }
  if (
    !Number.isInteger(normalized.idleInTransactionTimeoutMs) ||
    normalized.idleInTransactionTimeoutMs < 1_000 ||
    normalized.idleInTransactionTimeoutMs > 60_000
  ) {
    errors.push('idleInTransactionTimeoutMs 1000..60000 ms aralığında olmalıdır.');
  }

  return {
    valid: errors.length === 0,
    errors,
    normalized,
  };
}

/**
 * Prisma DATABASE_URL dizesine güvenli havuz ve zaman aşımı parametrelerini enjekte eder.
 * Parola veya kullanıcı adını loglamaz.
 */
export function applyPoolConfigToDatabaseUrl(
  rawDatabaseUrl: string,
  config: Partial<DatabasePoolConfig> = {},
): string {
  const validation = validateDatabasePoolConfig(config);
  if (!validation.valid) {
    throw new Error(`INVALID_DATABASE_POOL_CONFIG: ${validation.errors.join(' ')}`);
  }

  const parsed = new URL(rawDatabaseUrl);
  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new Error('INVALID_DATABASE_URL_PROTOCOL: Yalnızca postgresql:// desteklenir.');
  }

  const cfg = validation.normalized;
  parsed.searchParams.set('connection_limit', String(cfg.connectionLimit));
  parsed.searchParams.set('pool_timeout', String(cfg.poolTimeoutSeconds));
  parsed.searchParams.set('connect_timeout', String(cfg.connectTimeoutSeconds));
  parsed.searchParams.set('statement_timeout', String(cfg.statementTimeoutMs));
  if (cfg.pgbouncer) {
    parsed.searchParams.set('pgbouncer', 'true');
  }
  return parsed.toString();
}

/**
 * Uygulama başlatma ve kapasite planı için toplam DB bağlantı bütçesini doğrular.
 * PostgreSQL max_connections tavanını aşan topolojileri erken yakalar.
 */
export function evaluateClusterConnectionBudget(params: {
  readonly apiReplicas: number;
  readonly apiPoolPerReplica: number;
  readonly workerReplicas: number;
  readonly workerPoolPerReplica: number;
  readonly postgresMaxConnections: number;
  readonly reservedAdminConnections?: number;
}): {
  readonly totalRequested: number;
  readonly availableForApp: number;
  readonly utilizationRatio: number;
  readonly withinBudget: boolean;
} {
  const reserved = params.reservedAdminConnections ?? 15;
  const availableForApp = Math.max(1, params.postgresMaxConnections - reserved);
  const totalRequested =
    params.apiReplicas * params.apiPoolPerReplica +
    params.workerReplicas * params.workerPoolPerReplica;
  const utilizationRatio = Number((totalRequested / availableForApp).toFixed(4));
  return {
    totalRequested,
    availableForApp,
    utilizationRatio,
    withinBudget: totalRequested <= availableForApp,
  };
}
