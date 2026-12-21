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
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  AuthorizationGuard,
  CsrfOriginGuard,
  RequireCompanyParam,
  RequirePermission,
  SessionAuthGuard,
  type AuthenticatedRequest,
} from '../auth/auth.guards.js';
import type { RequestMeta } from '../auth/auth.service.js';
import type { CorrelatedRequest } from '../common/correlation-id.middleware.js';
import { PilotService } from './pilot.service.js';
import type {
  PilotCohortStatus,
  PilotDefectCategory,
  PilotDefectSeverity,
  PilotDefectStatus,
  PilotFeedbackCategory,
  PilotTaskOutcome,
  PilotTaskType,
} from './pilot.types.js';

function extractRequestMeta(req: CorrelatedRequest): RequestMeta {
  return {
    correlationId: req.correlationId ?? randomUUID(),
    sourceIp: req.ip ?? req.socket?.remoteAddress ?? '127.0.0.1',
    userAgent: req.header('user-agent') ?? 'unknown',
  };
}

@ApiTags('pilot')
@Controller('pilot')
export class PilotController {
  constructor(@Inject(PilotService) private readonly pilotService: PilotService) {}

  @Get('cohort-readiness')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @RequirePermission('tenant:quota:read')
  @ApiOperation({
    summary: 'Aktif tenant için pilot kohort, veri işleme onayı ve erişim hazırlık kaydını getir',
  })
  async getCohortReadiness(@Req() req: AuthenticatedRequest) {
    return this.pilotService.getCohortReadiness(req.auth!);
  }

  @Post('cohort-readiness')
  @HttpCode(HttpStatus.OK)
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @RequirePermission('tenant:quota:manage')
  @ApiOperation({
    summary: 'Pilot kohort ve ön onay kapılarını (KVKK/sözleşme/erişim/izinli veri) kaydet',
  })
  async upsertCohortReadiness(
    @Req() req: AuthenticatedRequest,
    @Body()
    body: {
      cohortLabel: string;
      status: PilotCohortStatus;
      maxCompanies?: number;
      dataProcessingNoticeAccepted: boolean;
      pilotAgreementSigned: boolean;
      accessApprovalCompleted: boolean;
      anonymizedOrConsentedDatasetOnly: boolean;
      targetProgramName?: string;
      targetProgramVersion?: string;
      notes?: string;
    },
  ) {
    return this.pilotService.upsertCohortReadiness(req.auth!, body, extractRequestMeta(req));
  }

  @Get('summary')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @RequirePermission('tenant:quota:read')
  @ApiOperation({
    summary:
      'Pilot telemetri özeti: alan doğruluğu, işleme süresi, touchless oranı, AI maliyeti ve FAZ-01 kıyaslaması',
  })
  async getSummary(@Req() req: AuthenticatedRequest, @Query('companyId') companyId?: string) {
    return this.pilotService.getTelemetrySummary(req.auth!, companyId);
  }

  @Get('companies/:companyId/rule-analytics')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @RequireCompanyParam('companyId')
  @RequirePermission('company:read')
  @ApiOperation({
    summary: 'Kullanıcı kuralı/eşleme kullanımı, düzeltme oranları ve kural öneri kalitesi raporu',
  })
  async getRuleAnalytics(@Req() req: AuthenticatedRequest, @Param('companyId') companyId: string) {
    return this.pilotService.getRuleUsageAnalytics(req.auth!, companyId);
  }

  @Get('compatibility-matrix')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @RequirePermission('tenant:quota:read')
  @ApiOperation({
    summary: 'Hedef muhasebe programı sürüm ve şablon uyumluluk matrisi (SHA-256 parmak izli)',
  })
  async getCompatibilityMatrix(@Req() req: AuthenticatedRequest) {
    return this.pilotService.getTargetProgramCompatibilityMatrix(req.auth!);
  }

  @Get('zero-tolerance')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @RequirePermission('tenant:quota:read')
  @ApiOperation({
    summary: 'Sıfır tolerans finansal hata, tenant ihlali, çift işlem ve onaysız export raporu',
  })
  async getZeroToleranceReport(@Req() req: AuthenticatedRequest) {
    return this.pilotService.getZeroToleranceReport(req.auth!);
  }

  @Get('backlog')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @RequirePermission('tenant:quota:read')
  @ApiOperation({ summary: 'Önem, etki ve sıklığa göre sıralanmış pilot bulgu backlog listesi' })
  async listBacklog(@Req() req: AuthenticatedRequest, @Query('companyId') companyId?: string) {
    return this.pilotService.listPrioritizedBacklog(req.auth!, companyId);
  }

  @Post('companies/:companyId/task-events')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @RequireCompanyParam('companyId')
  @RequirePermission('document:read')
  @ApiOperation({ summary: 'Kullanıcı görev tamamlama, terk veya hata telemetrisi kaydet' })
  async recordTaskEvent(
    @Req() req: AuthenticatedRequest,
    @Param('companyId') companyId: string,
    @Body()
    body: {
      taskType: PilotTaskType;
      outcome: PilotTaskOutcome;
      durationMs: number;
      errorCode?: string;
      abandonedStep?: string;
    },
  ) {
    return this.pilotService.recordTaskEvent(
      req.auth!,
      { ...body, companyId },
      extractRequestMeta(req),
    );
  }

  @Post('companies/:companyId/feedback')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @RequireCompanyParam('companyId')
  @RequirePermission('document:read')
  @ApiOperation({
    summary: 'Kullanıcı CSAT/NPS memnuniyet geri bildirimi gönder (PII otomatik temizlenir)',
  })
  async submitFeedback(
    @Req() req: AuthenticatedRequest,
    @Param('companyId') companyId: string,
    @Body()
    body: {
      category: PilotFeedbackCategory;
      csatScore: number;
      npsScore: number;
      comment?: string;
    },
  ) {
    return this.pilotService.submitFeedback(
      req.auth!,
      { ...body, companyId },
      extractRequestMeta(req),
    );
  }

  @Post('companies/:companyId/defects')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @RequireCompanyParam('companyId')
  @RequirePermission('draft:edit')
  @ApiOperation({
    summary:
      'Pilot bulgusu / yanlış pozitif-negatif / kural hatası / sıfır tolerans olayı sınıflandır',
  })
  async reportDefect(
    @Req() req: AuthenticatedRequest,
    @Param('companyId') companyId: string,
    @Body()
    body: {
      category: PilotDefectCategory;
      severity: PilotDefectSeverity;
      impactScore: number;
      frequencyCount?: number;
      title: string;
      summary: string;
      fieldName?: string;
      ruleId?: string;
      documentId?: string;
    },
  ) {
    return this.pilotService.reportDefect(
      req.auth!,
      { ...body, companyId },
      extractRequestMeta(req),
    );
  }

  @Patch('defects/:defectId')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @RequirePermission('rules:publish')
  @ApiOperation({
    summary: 'Pilot bulgusunu triyajla, kök neden/regresyon testi ekleyerek güncelle veya kapat',
  })
  async updateDefect(
    @Req() req: AuthenticatedRequest,
    @Param('defectId') defectId: string,
    @Body()
    body: {
      status: PilotDefectStatus;
      rootCause?: string;
      remediation?: string;
      regressionTestRef?: string;
    },
  ) {
    return this.pilotService.updateDefectTriage(req.auth!, defectId, body, extractRequestMeta(req));
  }
}
