import { randomUUID } from 'node:crypto';
import {
  Controller,
  Get,
  Inject,
  Optional,
  Req,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import { CORRELATION_ID_HEADER, type QueuePort } from '@ledgera/contracts';
import type { CorrelatedRequest } from '../common/correlation-id.middleware.js';
import { RESILIENCE_SERVICE_TOKEN, type ResilienceService } from '../common/resilience.service.js';
import {
  TENANT_CACHE_SERVICE_TOKEN,
  type TenantCacheService,
} from '../common/tenant-cache.service.js';
import { QUEUE_PORT_TOKEN } from '../queue/in-memory-queue.adapter.js';
import { ApiErrorResponseDto, LivenessResponseDto, ReadinessResponseDto } from './health.dto.js';

export interface DependencyHealthProbes {
  checkDatabase?: () => Promise<boolean>;
  checkRedis?: () => Promise<boolean>;
}

export const HEALTH_PROBES_TOKEN = Symbol('HEALTH_PROBES');

@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(
    @Inject(QUEUE_PORT_TOKEN) private readonly queuePort: QueuePort,
    @Inject(HEALTH_PROBES_TOKEN) private readonly probes: DependencyHealthProbes,
    @Optional() @Inject(TENANT_CACHE_SERVICE_TOKEN) private readonly cache?: TenantCacheService,
    @Optional() @Inject(RESILIENCE_SERVICE_TOKEN) private readonly resilience?: ResilienceService,
  ) {}

  @Get('live')
  @ApiOperation({ summary: 'API süreç canlılık kontrolü (liveness)' })
  @ApiHeader({
    name: CORRELATION_ID_HEADER,
    required: false,
    description: 'İstek korelasyon kimliği (yoksa sunucu UUID üretir).',
  })
  @ApiOkResponse({ type: LivenessResponseDto })
  getLiveness(@Req() req: CorrelatedRequest): LivenessResponseDto {
    return {
      status: 'ok',
      service: 'ledgera-api',
      version: '0.1.0',
      timestamp: new Date().toISOString(),
      correlationId: req.correlationId ?? randomUUID(),
    };
  }

  @Get('ready')
  @ApiOperation({ summary: 'API bağımlılık hazırlık kontrolü (readiness)' })
  @ApiHeader({
    name: CORRELATION_ID_HEADER,
    required: false,
    description: 'İstek korelasyon kimliği (yoksa sunucu UUID üretir).',
  })
  @ApiOkResponse({ type: ReadinessResponseDto })
  @ApiServiceUnavailableResponse({ type: ApiErrorResponseDto })
  async getReadiness(@Req() req: CorrelatedRequest): Promise<ReadinessResponseDto> {
    const degradation = this.resilience?.getDegradationFlags();
    const dbProbeOk = this.probes.checkDatabase ? await this.probes.checkDatabase() : null;
    const dbStatus =
      degradation && !degradation.databaseAvailable
        ? 'down'
        : dbProbeOk === null
          ? 'skipped'
          : dbProbeOk
            ? 'up'
            : 'down';

    const redisProbeOk = this.probes.checkRedis
      ? await this.probes.checkRedis()
      : this.cache
        ? this.cache.isHealthy()
        : null;
    const redisStatus =
      degradation && !degradation.cacheAvailable
        ? 'down'
        : redisProbeOk === null
          ? 'skipped'
          : redisProbeOk
            ? 'up'
            : 'down';

    const queueHealthy =
      (degradation ? degradation.queueAvailable : true) && (await this.queuePort.isHealthy());
    const queueStatus = queueHealthy ? 'up' : 'down';

    const ready = dbStatus !== 'down' && queueStatus !== 'down';
    if (!ready) {
      throw new ServiceUnavailableException({
        code: 'SERVICE_NOT_READY',
        message: 'Kritik bağımlı servislerden biri hazır değil (DB veya kuyruk).',
        retryAfterSeconds: this.resilience?.config.failoverRetryAfterSeconds ?? 5,
      });
    }

    const isDegraded =
      redisStatus === 'down' ||
      Boolean(degradation?.databaseReadOnly) ||
      Boolean(degradation?.externalOcrDegraded);

    return {
      status: isDegraded ? 'degraded' : 'ready',
      service: 'ledgera-api',
      version: '0.1.0',
      checks: {
        database: dbStatus,
        redis: redisStatus,
        queue: queueStatus,
      },
      timestamp: new Date().toISOString(),
      correlationId: req.correlationId ?? randomUUID(),
    };
  }
}
