import { assertValidTenantUuid } from '../database/test-db.js';

export const TENANT_CACHE_SERVICE_TOKEN = Symbol('TENANT_CACHE_SERVICE');

export interface TenantCacheKeySpec {
  readonly tenantId: string;
  readonly companyId?: string;
  readonly namespace: string;
  readonly key: string;
}

export interface TenantCacheMetricsSnapshot {
  readonly hits: number;
  readonly misses: number;
  readonly sets: number;
  readonly invalidations: number;
  readonly evictions: number;
  readonly expiredEvictions: number;
  readonly currentEntries: number;
  readonly maxEntries: number;
  readonly hitRate: number;
  readonly healthy: boolean;
}

interface CacheEntry {
  readonly serialized: string;
  readonly expiresAtMs: number;
  readonly tenantId: string;
  readonly companyId: string;
  readonly namespace: string;
}

const SAFE_SEGMENT_RE = /^[a-zA-Z0-9._:-]{1,128}$/;

/**
 * Tenant + firma kapsamlı önbellek anahtarı üretir.
 * Kurallar:
 * - `tenantId` zorunlu geçerli UUID olmalıdır.
 * - Anahtar parçaları path/wildcard injection karakterleri (`*`, `?`, `[`, `]`, boşluk, newline) içeremez.
 * - Finansal doğruluk için cache asla tek doğruluk kaynağı olarak kullanılmaz (yalnızca okuma hızlandırma).
 */
export function buildScopedCacheKey(spec: TenantCacheKeySpec): string {
  const tenantId = assertValidTenantUuid(spec.tenantId);
  const companySegment = spec.companyId ? assertValidTenantUuid(spec.companyId) : '_tenant';
  if (!SAFE_SEGMENT_RE.test(spec.namespace)) {
    throw new Error(`INVALID_CACHE_NAMESPACE: "${spec.namespace}"`);
  }
  if (!SAFE_SEGMENT_RE.test(spec.key)) {
    throw new Error(`INVALID_CACHE_KEY: "${spec.key}"`);
  }
  return `ledgera:v1:tenant:${tenantId}:company:${companySegment}:ns:${spec.namespace}:k:${spec.key}`;
}

export interface TenantCacheOptions {
  readonly maxEntries?: number;
  readonly defaultTtlMs?: number;
  readonly nowFn?: () => number;
}

/**
 * Redis uyumlu, tenant-izole, LRU sınırlı ve namespace invalidation destekli önbellek servisi.
 * Bellek/Redis kesintisinde fail-open okuma (DB'ye düşme) ve metrik toplama sağlar.
 */
export class TenantCacheService {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly maxEntries: number;
  private readonly defaultTtlMs: number;
  private readonly nowFn: () => number;
  private healthy = true;

  private hits = 0;
  private misses = 0;
  private sets = 0;
  private invalidations = 0;
  private evictions = 0;
  private expiredEvictions = 0;

  constructor(options: TenantCacheOptions = {}) {
    this.maxEntries = Math.max(16, options.maxEntries ?? 2_000);
    this.defaultTtlMs = Math.max(1_000, options.defaultTtlMs ?? 30_000);
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  setHealthy(isHealthy: boolean): void {
    this.healthy = isHealthy;
  }

  isHealthy(): boolean {
    return this.healthy;
  }

  get<T>(spec: TenantCacheKeySpec): T | null {
    if (!this.healthy) {
      this.misses += 1;
      return null;
    }

    const fullKey = buildScopedCacheKey(spec);
    const entry = this.entries.get(fullKey);
    if (!entry) {
      this.misses += 1;
      return null;
    }

    if (this.nowFn() >= entry.expiresAtMs) {
      this.entries.delete(fullKey);
      this.expiredEvictions += 1;
      this.misses += 1;
      return null;
    }

    // LRU tazeleme: sona taşı
    this.entries.delete(fullKey);
    this.entries.set(fullKey, entry);
    this.hits += 1;
    return JSON.parse(entry.serialized) as T;
  }

  set<T>(spec: TenantCacheKeySpec, value: T, ttlMs?: number): void {
    if (!this.healthy) {
      return;
    }

    const fullKey = buildScopedCacheKey(spec);
    const effectiveTtl = Math.max(100, ttlMs ?? this.defaultTtlMs);
    const serialized = JSON.stringify(value);

    if (this.entries.has(fullKey)) {
      this.entries.delete(fullKey);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
        this.evictions += 1;
      }
    }

    this.entries.set(fullKey, {
      serialized,
      expiresAtMs: this.nowFn() + effectiveTtl,
      tenantId: spec.tenantId,
      companyId: spec.companyId ?? '_tenant',
      namespace: spec.namespace,
    });
    this.sets += 1;
  }

  /**
   * Yalnızca belirtilen tenant (+ opsiyonel firma + opsiyonel namespace) anahtarlarını temizler.
   * Başka tenantların önbellek girdilerine asla dokunmaz.
   */
  invalidateScope(scope: {
    readonly tenantId: string;
    readonly companyId?: string;
    readonly namespace?: string;
  }): number {
    const tenantId = assertValidTenantUuid(scope.tenantId);
    const companyId = scope.companyId ? assertValidTenantUuid(scope.companyId) : undefined;
    let removed = 0;

    for (const [k, entry] of this.entries.entries()) {
      if (entry.tenantId !== tenantId) continue;
      if (companyId && entry.companyId !== companyId) continue;
      if (scope.namespace && entry.namespace !== scope.namespace) continue;
      this.entries.delete(k);
      removed += 1;
    }

    this.invalidations += removed;
    return removed;
  }

  getMetrics(): TenantCacheMetricsSnapshot {
    const totalLookups = this.hits + this.misses;
    return {
      hits: this.hits,
      misses: this.misses,
      sets: this.sets,
      invalidations: this.invalidations,
      evictions: this.evictions,
      expiredEvictions: this.expiredEvictions,
      currentEntries: this.entries.size,
      maxEntries: this.maxEntries,
      hitRate: totalLookups > 0 ? Number((this.hits / totalLookups).toFixed(4)) : 0,
      healthy: this.healthy,
    };
  }

  clearAll(): void {
    this.entries.clear();
  }
}
