import 'reflect-metadata';
import { HttpException, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';
import type { NextFunction, Request, Response } from 'express';
import { StructuredLogger } from '@ledgera/logger';
import type { QueuePort } from '@ledgera/contracts';
import { AppModule } from './app.module.js';
import type { AuthRuntimeConfig } from './auth/auth.types.js';
import type { CryptoService } from './auth/crypto.service.js';
import type { IdentityStore } from './auth/identity.store.js';
import type { RateLimitService } from './auth/rate-limit.service.js';
import type { DocumentStore } from './documents/document.store.js';
import type { DocumentRuntimeConfig } from './documents/document.types.js';
import type { MalwareScannerPort } from './documents/security/malware-scanner.port.js';
import type { ObjectStoragePort } from './documents/storage/object-storage.port.js';
import type { ExportsRuntimeConfig } from './exports/exports.types.js';
import type { SandboxMockIntegrationAdapter } from './exports/integration-adapters.js';
import type { DependencyHealthProbes } from './health/health.controller.js';
import type { MetricsService } from './operations/metrics.service.js';
import {
  METRICS_SERVICE_TOKEN,
  type OperationsRuntimeConfig,
} from './operations/operations.types.js';
import type { PilotRuntimeConfig } from './pilot/pilot.types.js';
import {
  RESILIENCE_SERVICE_TOKEN,
  ResilienceService,
  type ResilienceConfig,
} from './common/resilience.service.js';
import type { TenantCacheOptions, TenantCacheService } from './common/tenant-cache.service.js';
import {
  correlationIdMiddleware,
  type CorrelatedRequest,
} from './common/correlation-id.middleware.js';
import { GlobalHttpExceptionFilter } from './common/http-exception.filter.js';
import { ApiErrorResponseDto } from './health/health.dto.js';

export interface CreateApiAppOptions {
  corsAllowedOrigins?: string[];
  logger?: StructuredLogger;
  enableHsts?: boolean;
  identityStore?: IdentityStore;
  cryptoService?: CryptoService;
  rateLimitService?: RateLimitService;
  authConfig?: Partial<AuthRuntimeConfig>;
  documentStore?: DocumentStore;
  objectStorage?: ObjectStoragePort;
  malwareScanner?: MalwareScannerPort;
  queueAdapter?: QueuePort;
  documentConfig?: Partial<DocumentRuntimeConfig>;
  exportsConfig?: Partial<ExportsRuntimeConfig>;
  sandboxIntegrationAdapter?: SandboxMockIntegrationAdapter;
  tenantCache?: TenantCacheService;
  tenantCacheOptions?: TenantCacheOptions;
  resilience?: ResilienceService;
  resilienceConfig?: Partial<ResilienceConfig>;
  healthProbes?: DependencyHealthProbes;
  operationsConfig?: Partial<OperationsRuntimeConfig>;
  pilotConfig?: Partial<PilotRuntimeConfig>;
  metrics?: MetricsService;
}

export function buildOpenApiDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('Ledgera API')
    .setDescription(
      'Ledgera çok kiracılı finansal belge işleme ve muhasebe otomasyonu REST API sözleşmesi (/api/v1).',
    )
    .setVersion('0.1.0')
    .addServer('/api/v1', 'v1 API kökü')
    .build();

  return SwaggerModule.createDocument(app, config, {
    extraModels: [ApiErrorResponseDto],
  });
}

export async function createApiApp(options: CreateApiAppOptions = {}): Promise<INestApplication> {
  const logger = options.logger ?? new StructuredLogger({ service: 'ledgera-api' });
  const allowedOrigins = options.corsAllowedOrigins ?? ['http://localhost:3000'];

  if (allowedOrigins.includes('*')) {
    throw new Error('CORS_WILDCARD_FORBIDDEN: Wildcard (*) origin izin listesinde kullanılamaz.');
  }

  const secureCookies =
    options.authConfig?.secureCookies ??
    (process.env.APP_ENV === 'production' || process.env.APP_ENV === 'staging');
  const enableHsts = options.enableHsts ?? secureCookies;

  const app = await NestFactory.create(
    AppModule.register({
      auth: {
        store: options.identityStore,
        crypto: options.cryptoService,
        rateLimit: options.rateLimitService,
        logger,
        config: {
          ...options.authConfig,
          secureCookies,
          allowedOrigins,
        },
      },
      documents: {
        store: options.documentStore,
        storage: options.objectStorage,
        scanner: options.malwareScanner,
        queue: options.queueAdapter,
        config: {
          ...(options.authConfig?.now ? { now: options.authConfig.now } : {}),
          ...options.documentConfig,
        },
      },
      validation: {
        config: {
          ...(options.authConfig?.now ? { now: options.authConfig.now } : {}),
        },
      },
      accountingRules: {
        config: {
          ...(options.authConfig?.now ? { now: options.authConfig.now } : {}),
        },
      },
      journalDrafts: {
        config: {
          ...(options.authConfig?.now ? { now: options.authConfig.now } : {}),
        },
      },
      exports: {
        sandboxAdapter: options.sandboxIntegrationAdapter,
        config: {
          ...(options.authConfig?.now ? { now: options.authConfig.now } : {}),
          ...options.exportsConfig,
        },
      },
      operations: {
        logger,
        metrics: options.metrics,
        config: {
          ...(options.authConfig?.now ? { now: options.authConfig.now } : {}),
          ...options.operationsConfig,
        },
      },
      pilot: {
        config: {
          ...(options.authConfig?.now ? { now: options.authConfig.now } : {}),
          ...options.pilotConfig,
        },
      },
      tenantCache: options.tenantCache,
      tenantCacheOptions: options.tenantCacheOptions,
      resilience: options.resilience,
      resilienceConfig: options.resilienceConfig,
      healthProbes: options.healthProbes,
    }),
    { logger: false },
  );

  app.setGlobalPrefix('api/v1');
  app.use(correlationIdMiddleware);
  app.use('/api/v1/security/csp-report', (req: Request, res: Response, next: NextFunction) => {
    const ct = (req.header('content-type') ?? '').toLowerCase();
    if (
      req.method !== 'POST' ||
      (!ct.startsWith('application/csp-report') && !ct.startsWith('application/reports+json'))
    ) {
      next();
      return;
    }
    const MAX_CSP_REPORT_BYTES = 16 * 1024;
    let totalBytes = 0;
    const chunks: Buffer[] = [];
    let aborted = false;

    req.on('data', (chunk: Buffer | string) => {
      if (aborted) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      totalBytes += buf.length;
      if (totalBytes > MAX_CSP_REPORT_BYTES) {
        aborted = true;
        res.status(413).json({
          statusCode: 413,
          error: {
            code: 'CSP_REPORT_TOO_LARGE',
            message: 'CSP rapor boyutu 16 KB sınırını aşıyor.',
            details: [],
          },
          correlationId: (req as CorrelatedRequest).correlationId ?? 'unknown',
          timestamp: new Date().toISOString(),
          path: req.originalUrl || req.url,
        });
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (aborted) return;
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        req.body = raw.length > 0 ? (JSON.parse(raw) as unknown) : {};
        next();
      } catch {
        res.status(400).json({
          statusCode: 400,
          error: {
            code: 'INVALID_CSP_REPORT_JSON',
            message: 'Geçersiz CSP rapor JSON gövdesi.',
            details: [],
          },
          correlationId: (req as CorrelatedRequest).correlationId ?? 'unknown',
          timestamp: new Date().toISOString(),
          path: req.originalUrl || req.url,
        });
      }
    });
  });

  // FAZ-14: Düşük kardinaliteli HTTP metrik toplayıcısı (PII / path parametresi içermez)
  const metricsService = app.get<MetricsService>(METRICS_SERVICE_TOKEN);
  app.use((req: Request, res: Response, next: NextFunction) => {
    const startNs = process.hrtime.bigint();
    res.on('finish', () => {
      const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
      metricsService.recordHttpRequest(req.method, res.statusCode, elapsedMs);
    });
    next();
  });

  // FAZ-12: API IP hız limiti & DB failover/salt-okunur kademeli bozulma katmanı (health/status/metrics muaf)
  const resilienceService = app.get<ResilienceService>(RESILIENCE_SERVICE_TOKEN);
  app.use((req: CorrelatedRequest, res: Response, next: NextFunction) => {
    const path = req.originalUrl || req.url || '';
    if (
      path.startsWith('/api/v1/health') ||
      path.startsWith('/api/v1/status') ||
      path.startsWith('/api/v1/metrics')
    ) {
      next();
      return;
    }

    try {
      const sourceIp = req.ip ?? req.socket?.remoteAddress ?? '127.0.0.1';
      const rate = resilienceService.consumeApiIpRateLimit(sourceIp);
      res.setHeader('X-RateLimit-Limit', String(rate.limit));
      res.setHeader('X-RateLimit-Remaining', String(rate.remaining));

      const isWriteMethod =
        req.method === 'POST' ||
        req.method === 'PUT' ||
        req.method === 'PATCH' ||
        req.method === 'DELETE';
      resilienceService.assertDatabaseReady(isWriteMethod ? 'write' : 'read');
      next();
    } catch (err) {
      if (err instanceof HttpException) {
        const statusCode = err.getStatus();
        const body = err.getResponse();
        const rec =
          typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
        if (typeof rec.retryAfterSeconds === 'number' && rec.retryAfterSeconds > 0) {
          res.setHeader('Retry-After', String(Math.ceil(rec.retryAfterSeconds)));
        }
        res.status(statusCode).json({
          statusCode,
          error: {
            code: typeof rec.code === 'string' ? rec.code : `HTTP_${statusCode}`,
            message:
              typeof rec.message === 'string' ? rec.message : 'İstek geçici olarak işlenemedi.',
            details: Array.isArray(rec.details) ? rec.details : [],
          },
          correlationId: req.correlationId ?? 'unknown',
          timestamp: new Date().toISOString(),
          path,
        });
        return;
      }
      next(err);
    }
  });

  // Güvenlik başlıkları (FAZ-02 Bölüm 6 & WEB-GUVENLIK-SERTLESTIRME.md)
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.removeHeader('X-Powered-By');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Reporting-Endpoints', 'csp-endpoint="/api/v1/security/csp-report"');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; frame-ancestors 'none'; report-uri /api/v1/security/csp-report; report-to csp-endpoint",
    );
    res.setHeader('Cache-Control', 'no-store');
    if (enableHsts) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  // Katı CORS izin listesi (credentials: true ile wildcard kesinlikle yasak)
  app.use((req: CorrelatedRequest, res: Response, next: NextFunction) => {
    const origin = req.header('origin');
    if (origin) {
      if (!allowedOrigins.includes(origin)) {
        res.status(403).json({
          statusCode: 403,
          error: {
            code: 'CORS_ORIGIN_NOT_ALLOWED',
            message: 'Origin izin listesinde bulunmuyor.',
            details: [],
          },
          correlationId: req.correlationId ?? 'unknown',
          timestamp: new Date().toISOString(),
          path: req.originalUrl || req.url,
        });
        return;
      }

      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, X-CSRF-Token, X-Correlation-Id, Idempotency-Key',
      );
    }

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }

    next();
  });

  app.useGlobalFilters(new GlobalHttpExceptionFilter(logger));
  return app;
}
