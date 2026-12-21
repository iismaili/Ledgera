import { randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import {
  AuthorizationGuard,
  CsrfOriginGuard,
  RequirePermission,
  RequireStepUp,
  SessionAuthGuard,
  type AuthenticatedRequest,
} from '../auth/auth.guards.js';
import type { RequestMeta } from '../auth/auth.service.js';
import type { CorrelatedRequest } from '../common/correlation-id.middleware.js';
import { OperationsService } from './operations.service.js';
import type { MaintenanceStatus } from './operations.types.js';

function extractRequestMeta(req: CorrelatedRequest): RequestMeta {
  return {
    correlationId: req.correlationId ?? randomUUID(),
    sourceIp: req.ip ?? req.socket?.remoteAddress ?? '127.0.0.1',
    userAgent: req.header('user-agent') ?? 'unknown',
  };
}

@ApiTags('operations')
@Controller()
export class OperationsController {
  constructor(@Inject(OperationsService) private readonly operationsService: OperationsService) {}

  @Get('status')
  @ApiOperation({ summary: 'Herkese açık, PII içermeyen sistem durum ve bakım penceresi özeti' })
  async getPublicStatus(@Req() req: CorrelatedRequest) {
    return this.operationsService.getPublicStatus(req.correlationId ?? randomUUID());
  }

  @Post('security/csp-report')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Tarayıcı CSP ihlal rapor toplayıcı (PII ve query string temizlenir)' })
  receiveCspReport(@Req() req: CorrelatedRequest, @Body() body: unknown): void {
    this.operationsService.recordCspReport(body, req.correlationId ?? randomUUID());
  }

  @Get('metrics')
  @ApiOperation({
    summary: 'Prometheus metrik ucu (yalnızca METRICS_AUTH_TOKEN taşıyan izleme erişimi)',
  })
  async getPrometheusMetrics(@Req() req: CorrelatedRequest, @Res() res: Response): Promise<void> {
    const authorized = this.operationsService.verifyMetricsBearerToken(req.header('authorization'));
    if (!authorized) {
      throw new UnauthorizedException({
        code: 'METRICS_AUTH_REQUIRED',
        message: 'Metrik ucu yalnızca yetkili izleme toplayıcısına açıktır.',
      });
    }
    const text = await this.operationsService.renderPrometheusMetrics();
    res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.status(200).send(text);
  }

  @Get('operations/ai-budget-status')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @RequirePermission('tenant:quota:read')
  @ApiOperation({ summary: 'Tenant günlük/aylık AI bütçe kullanımı ve alarm durumu' })
  async getAiBudgetStatus(@Req() req: AuthenticatedRequest) {
    return this.operationsService.getAiBudgetStatus(req.auth!);
  }

  @Post('operations/retention/run')
  @HttpCode(HttpStatus.OK)
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @RequirePermission('tenant:quota:manage')
  @RequireStepUp()
  @ApiOperation({
    summary:
      'Tenant saklama/imha zamanlayıcısını çalıştır (geçici dosya, export, karantina, süresi dolan belge)',
  })
  async runRetentionSweep(@Req() req: AuthenticatedRequest) {
    return this.operationsService.runTenantRetentionSweep(req.auth!, extractRequestMeta(req));
  }

  @Post('operations/maintenance-windows')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @RequirePermission('tenant:quota:manage')
  @ApiOperation({ summary: 'Planlı bakım penceresi duyurusu oluştur' })
  async createMaintenanceWindow(
    @Req() req: AuthenticatedRequest,
    @Body()
    body: {
      title: string;
      message: string;
      impact?: 'NONE' | 'MINOR' | 'MAJOR';
      scheduledStartAt: string;
      scheduledEndAt: string;
      affectedComponents?: string[];
    },
  ) {
    return this.operationsService.scheduleMaintenanceWindow(
      req.auth!,
      body,
      extractRequestMeta(req),
    );
  }

  @Patch('operations/maintenance-windows/:windowId')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @RequirePermission('tenant:quota:manage')
  @ApiOperation({ summary: 'Planlı bakım penceresi durumunu güncelle' })
  async updateMaintenanceWindow(
    @Req() req: AuthenticatedRequest,
    @Param('windowId') windowId: string,
    @Body() body: { status: MaintenanceStatus },
  ) {
    return this.operationsService.updateMaintenanceWindowStatus(
      req.auth!,
      windowId,
      body.status,
      extractRequestMeta(req),
    );
  }
}
