import { randomUUID } from 'node:crypto';
import { Controller, Get, Inject, Req, ServiceUnavailableException } from '@nestjs/common';
import {
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import { CORRELATION_ID_HEADER, type QueuePort } from '@ledgera/contracts';
import type { CorrelatedRequest } from '../common/correlation-id.middleware.js';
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
    const dbStatus = this.probes.checkDatabase
      ? (await this.probes.checkDatabase())
        ? 'up'
        : 'down'
      : 'skipped';
    const redisStatus = this.probes.checkRedis
      ? (await this.probes.checkRedis())
        ? 'up'
        : 'down'
      : 'skipped';
    const queueStatus = (await this.queuePort.isHealthy()) ? 'up' : 'down';

    const ready = dbStatus !== 'down' && redisStatus !== 'down' && queueStatus !== 'down';
    if (!ready) {
      throw new ServiceUnavailableException({
        code: 'SERVICE_NOT_READY',
        message: 'Bağımlı servislerden biri hazır değil.',
      });
    }

    return {
      status: 'ready',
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
