import { HttpException, HttpStatus, ServiceUnavailableException } from '@nestjs/common';
import type { QueuePort } from '@ledgera/contracts';
import { RateLimitService, type RateLimitPolicy } from '../auth/rate-limit.service.js';

export const RESILIENCE_SERVICE_TOKEN = Symbol('RESILIENCE_SERVICE');

export interface ResilienceConfig {
  readonly apiIpRateLimit: RateLimitPolicy;
  readonly apiTenantRateLimit: RateLimitPolicy;
  readonly uploadTenantRateLimit: RateLimitPolicy;
  readonly maxGlobalInFlightHeavy: number;
  readonly maxTenantInFlightHeavy: number;
  readonly maxQueueDepthBeforeBackpressure: number;
  readonly backpressureRetryAfterSeconds: number;
  readonly failoverRetryAfterSeconds: number;
}

export const DEFAULT_RESILIENCE_CONFIG: ResilienceConfig = {
  apiIpRateLimit: { limit: 1_200, windowMs: 60_000 },
  apiTenantRateLimit: { limit: 600, windowMs: 60_000 },
  uploadTenantRateLimit: { limit: 180, windowMs: 60_000 },
  maxGlobalInFlightHeavy: 64,
  maxTenantInFlightHeavy: 16,
  maxQueueDepthBeforeBackpressure: 2_000,
  backpressureRetryAfterSeconds: 5,
  failoverRetryAfterSeconds: 10,
};

export interface DegradationFlags {
  databaseAvailable: boolean;
  databaseReadOnly: boolean;
  queueAvailable: boolean;
  cacheAvailable: boolean;
  externalOcrDegraded: boolean;
}

export interface ResilienceMetricsSnapshot {
  readonly rateLimitRejections: number;
  readonly backpressureRejections: number;
  readonly queueOutageRejections: number;
  readonly dbFailoverRejections: number;
  readonly activeGlobalInFlight: number;
  readonly activeTenantsInFlight: number;
  readonly degradation: Readonly<DegradationFlags>;
}

export interface QueueDepthAwarePort extends QueuePort {
  getQueueDepth?(): number;
}

/**
 * Çok katmanlı rate-limit, tenant upload kotası, kuyruk/eşzamanlılık geri basıncı (backpressure)
 * ve kontrollü kademeli bozulma (graceful degradation) yöneticisi (FAZ-12).
 */
export class ResilienceService {
  readonly config: ResilienceConfig;
  private readonly rateLimit: RateLimitService;
  private readonly queuePort?: QueueDepthAwarePort;

  private globalInFlight = 0;
  private readonly tenantInFlight = new Map<string, number>();

  private rateLimitRejections = 0;
  private backpressureRejections = 0;
  private queueOutageRejections = 0;
  private dbFailoverRejections = 0;

  private readonly degradation: DegradationFlags = {
    databaseAvailable: true,
    databaseReadOnly: false,
    queueAvailable: true,
    cacheAvailable: true,
    externalOcrDegraded: false,
  };

  constructor(
    options: {
      readonly rateLimit?: RateLimitService;
      readonly queuePort?: QueueDepthAwarePort;
      readonly config?: Partial<ResilienceConfig>;
    } = {},
  ) {
    this.rateLimit = options.rateLimit ?? new RateLimitService();
    this.queuePort = options.queuePort;
    this.config = {
      ...DEFAULT_RESILIENCE_CONFIG,
      ...options.config,
    };
  }

  setDegradationFlags(patch: Partial<DegradationFlags>): void {
    Object.assign(this.degradation, patch);
  }

  getDegradationFlags(): Readonly<DegradationFlags> {
    return { ...this.degradation };
  }

  /**
   * IP düzeyi API hız limiti kontrolü. HTTP başlıkları için kalan hak bilgisini döner.
   */
  consumeApiIpRateLimit(sourceIp: string): {
    readonly limit: number;
    readonly remaining: number;
  } {
    const result = this.rateLimit.consume(
      `api_ip:${sourceIp || 'unknown'}`,
      this.config.apiIpRateLimit,
    );
    if (!result.allowed) {
      this.rateLimitRejections += 1;
      throw new HttpException(
        {
          code: 'API_RATE_LIMITED',
          message: 'İstek hızı limiti aşıldı. Lütfen belirtilen süre sonunda yeniden deneyin.',
          retryAfterSeconds: result.retryAfterSeconds,
          details: [
            {
              field: 'retryAfterSeconds',
              reason: `retryable=true; wait=${result.retryAfterSeconds}s`,
            },
          ],
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    return { limit: this.config.apiIpRateLimit.limit, remaining: result.remaining };
  }

  /**
   * Tenant bazlı API hız limiti kontrolü (bir tenant'ın diğerlerini etkilemesini önler).
   */
  consumeTenantApiRateLimit(tenantId: string): {
    readonly limit: number;
    readonly remaining: number;
  } {
    const result = this.rateLimit.consume(`api_tenant:${tenantId}`, this.config.apiTenantRateLimit);
    if (!result.allowed) {
      this.rateLimitRejections += 1;
      throw new HttpException(
        {
          code: 'TENANT_RATE_LIMITED',
          message:
            'Tenant API hız limiti geçici olarak aşıldı. İşleminiz kaybolmadı; kısa süre sonra yeniden deneyin.',
          retryAfterSeconds: result.retryAfterSeconds,
          details: [
            {
              field: 'tenantId',
              reason: `retryable=true; wait=${result.retryAfterSeconds}s`,
            },
          ],
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    return { limit: this.config.apiTenantRateLimit.limit, remaining: result.remaining };
  }

  /**
   * Tenant bazlı upload hız limiti kontrolü.
   */
  consumeTenantUploadRateLimit(tenantId: string): void {
    const result = this.rateLimit.consume(
      `upload_tenant:${tenantId}`,
      this.config.uploadTenantRateLimit,
    );
    if (!result.allowed) {
      this.rateLimitRejections += 1;
      throw new HttpException(
        {
          code: 'TENANT_UPLOAD_RATE_LIMITED',
          message:
            'Tenant belge yükleme hız limiti aşıldı. Mevcut yüklemeler işlenirken kısa süre bekleyin.',
          retryAfterSeconds: result.retryAfterSeconds,
          details: [
            {
              field: 'uploadQuota',
              reason: `retryable=true; wait=${result.retryAfterSeconds}s`,
            },
          ],
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /**
   * Veritabanı failover / salt-okunur bakım durumunda yazma ve okuma kapısı.
   */
  assertDatabaseReady(operation: 'read' | 'write'): void {
    if (!this.degradation.databaseAvailable) {
      this.dbFailoverRejections += 1;
      throw new ServiceUnavailableException({
        code: 'DATABASE_FAILOVER_IN_PROGRESS',
        message:
          'Veritabanı geçici olarak erişilemez (failover/bakım). Kayıtlarınız korunmaktadır; lütfen kısa süre sonra tekrar deneyin.',
        retryAfterSeconds: this.config.failoverRetryAfterSeconds,
        details: [
          {
            field: 'database',
            reason: `retryable=true; mode=failover; wait=${this.config.failoverRetryAfterSeconds}s`,
          },
        ],
      });
    }
    if (operation === 'write' && this.degradation.databaseReadOnly) {
      this.dbFailoverRejections += 1;
      throw new ServiceUnavailableException({
        code: 'DATABASE_READ_ONLY_DEGRADED',
        message:
          'Sistem geçici salt-okunur moddadır (DB geçişi). Okuma işlemleri devam eder; yazma işlemini kısa süre sonra tekrar deneyin.',
        retryAfterSeconds: this.config.failoverRetryAfterSeconds,
        details: [
          {
            field: 'database',
            reason: `retryable=true; mode=read_only; wait=${this.config.failoverRetryAfterSeconds}s`,
          },
        ],
      });
    }
  }

  /**
   * Kuyruk broker kesintisi ve kuyruk derinliği geri basınç (backpressure) kontrolü.
   */
  async assertQueueAcceptingWork(tenantId: string): Promise<void> {
    if (!this.degradation.queueAvailable) {
      this.queueOutageRejections += 1;
      throw new ServiceUnavailableException({
        code: 'QUEUE_BROKER_UNAVAILABLE',
        message:
          'Asenkron işleme kuyruğu geçici olarak kullanılamıyor. Yükleme/export talebi güvenli biçimde durduruldu; lütfen yeniden deneyin.',
        retryAfterSeconds: this.config.backpressureRetryAfterSeconds,
        details: [
          {
            field: 'queue',
            reason: `retryable=true; state=broker_unavailable; wait=${this.config.backpressureRetryAfterSeconds}s`,
          },
        ],
      });
    }

    if (this.queuePort) {
      const healthy = await this.queuePort.isHealthy();
      if (!healthy) {
        this.queueOutageRejections += 1;
        throw new ServiceUnavailableException({
          code: 'QUEUE_BROKER_UNAVAILABLE',
          message:
            'Kuyruk servisi geçici kesintide. İşlem veri kaybı olmadan reddedildi; aynı Idempotency-Key ile yeniden deneyebilirsiniz.',
          retryAfterSeconds: this.config.backpressureRetryAfterSeconds,
          details: [
            {
              field: 'queue',
              reason: `retryable=true; idempotencySafe=true; wait=${this.config.backpressureRetryAfterSeconds}s`,
            },
          ],
        });
      }

      const depth = this.queuePort.getQueueDepth?.() ?? 0;
      if (depth >= this.config.maxQueueDepthBeforeBackpressure) {
        this.backpressureRejections += 1;
        throw new ServiceUnavailableException({
          code: 'SYSTEM_BACKPRESSURE_ACTIVE',
          message:
            'İşleme kuyruğu yoğunluk sınırına ulaştı. Sistem kararlılığı için geri basınç uygulanıyor; lütfen kısa süre sonra tekrar deneyin.',
          retryAfterSeconds: this.config.backpressureRetryAfterSeconds,
          details: [
            {
              field: 'queueDepth',
              reason: `retryable=true; depth=${depth}; threshold=${this.config.maxQueueDepthBeforeBackpressure}`,
            },
          ],
        });
      }
    }

    const tenantCurrent = this.tenantInFlight.get(tenantId) ?? 0;
    if (
      this.globalInFlight >= this.config.maxGlobalInFlightHeavy ||
      tenantCurrent >= this.config.maxTenantInFlightHeavy
    ) {
      this.backpressureRejections += 1;
      throw new ServiceUnavailableException({
        code: 'CONCURRENCY_BACKPRESSURE_ACTIVE',
        message:
          'Eşzamanlı ağır işlem sınırı doldu. Diğer tenantların hizmet kalitesini korumak için kısa süre bekleyip tekrar deneyin.',
        retryAfterSeconds: this.config.backpressureRetryAfterSeconds,
        details: [
          {
            field: 'concurrency',
            reason: `retryable=true; tenantInFlight=${tenantCurrent}; globalInFlight=${this.globalInFlight}`,
          },
        ],
      });
    }
  }

  /**
   * Ağır iş (upload tamamlama, büyük export üretimi vb.) için eşzamanlılık slotu ayırır ve finally'de bırakır.
   */
  async withHeavyOperationSlot<T>(tenantId: string, work: () => Promise<T>): Promise<T> {
    await this.assertQueueAcceptingWork(tenantId);
    this.globalInFlight += 1;
    this.tenantInFlight.set(tenantId, (this.tenantInFlight.get(tenantId) ?? 0) + 1);
    try {
      return await work();
    } finally {
      this.globalInFlight = Math.max(0, this.globalInFlight - 1);
      const remaining = Math.max(0, (this.tenantInFlight.get(tenantId) ?? 1) - 1);
      if (remaining === 0) {
        this.tenantInFlight.delete(tenantId);
      } else {
        this.tenantInFlight.set(tenantId, remaining);
      }
    }
  }

  getMetrics(): ResilienceMetricsSnapshot {
    return {
      rateLimitRejections: this.rateLimitRejections,
      backpressureRejections: this.backpressureRejections,
      queueOutageRejections: this.queueOutageRejections,
      dbFailoverRejections: this.dbFailoverRejections,
      activeGlobalInFlight: this.globalInFlight,
      activeTenantsInFlight: this.tenantInFlight.size,
      degradation: { ...this.degradation },
    };
  }
}
