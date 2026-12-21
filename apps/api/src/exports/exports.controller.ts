import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import {
  IDEMPOTENCY_KEY_HEADER,
  exportJobStatusSchema,
  exportProfileCodeSchema,
  integrationErrorQueueStatusSchema,
} from '@ledgera/contracts';
import {
  AuthorizationGuard,
  CsrfOriginGuard,
  RequireCompanyParam,
  RequirePermission,
  RequireStepUp,
  SessionAuthGuard,
  type AuthenticatedRequest,
} from '../auth/auth.guards.js';
import type { RequestMeta } from '../auth/auth.service.js';
import { ExportsService } from './exports.service.js';

function extractRequestMeta(req: AuthenticatedRequest): RequestMeta {
  return {
    correlationId: req.correlationId ?? 'unknown',
    sourceIp: req.ip ?? req.socket?.remoteAddress ?? '127.0.0.1',
    userAgent: req.header('user-agent') ?? 'unknown',
  };
}

@ApiTags('exports')
@Controller('companies/:companyId/exports')
export class ExportsController {
  constructor(private readonly service: ExportsService) {}

  @Get('profiles')
  @RequireCompanyParam('companyId')
  @RequirePermission('document:read')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Kullanıcı tarafından seçilebilir sürümlü dışa aktarma profillerini (Standart Excel/CSV v1 ve kilitli Zirve/Logo/Luca) listeler',
  })
  listProfiles() {
    return {
      profiles: this.service.listProfiles(),
      integrationProviders: this.service.listIntegrationProviders(),
    };
  }

  @Get('rollback-guides')
  @RequireCompanyParam('companyId')
  @RequirePermission('document:read')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Hedef muhasebe programında yanlış içe aktarma için adım adım geri alma rehberini döner',
  })
  listRollbackGuides() {
    return {
      guides: this.service.listRollbackGuides(),
    };
  }

  @Post()
  @RequireCompanyParam('companyId')
  @RequirePermission('export:generate')
  @RequireStepUp()
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Yalnızca onaylı ve dengeli yevmiye fişlerinden güvenli, manifestli ve deterministik Excel/CSV dışa aktarma işi başlatır',
  })
  createExportJob(
    @Param('companyId') companyId: string,
    @Body() body: unknown,
    @Headers(IDEMPOTENCY_KEY_HEADER) idempotencyKey: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.createExportJob(
      req.auth!,
      companyId,
      body,
      idempotencyKey,
      extractRequestMeta(req),
    );
  }

  @Get()
  @RequireCompanyParam('companyId')
  @RequirePermission('document:read')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Firmanın dışa aktarma geçmişini server-side filtreleme ve keyset cursor pagination ile listeler',
  })
  listExportJobs(
    @Param('companyId') companyId: string,
    @Query('status') status: string | undefined,
    @Query('profileCode') profileCode: string | undefined,
    @Query('dateFrom') dateFrom: string | undefined,
    @Query('dateTo') dateTo: string | undefined,
    @Query('cursor') cursor: string | undefined,
    @Query('limit') limit: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsedStatus = status ? exportJobStatusSchema.safeParse(status) : null;
    const parsedProfile = profileCode ? exportProfileCodeSchema.safeParse(profileCode) : null;
    return this.service.listExportJobsPage(req.auth!, companyId, {
      status: parsedStatus?.success ? parsedStatus.data : undefined,
      profileCode: parsedProfile?.success ? parsedProfile.data : undefined,
      dateFrom: dateFrom?.trim() || undefined,
      dateTo: dateTo?.trim() || undefined,
      cursor: cursor?.trim() || undefined,
      limit,
    });
  }

  @Post('purge-expired')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @RequirePermission('export:generate')
  @RequireStepUp()
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Saklama süresi dolan export dosyalarını depolamadan siler (manifest/audit korunur)',
  })
  purgeExpired(@Param('companyId') companyId: string, @Req() req: AuthenticatedRequest) {
    return this.service.purgeExpiredExportsForCompany(
      req.auth!,
      companyId,
      extractRequestMeta(req),
    );
  }

  @Post('integrations/credentials')
  @RequireCompanyParam('companyId')
  @RequirePermission('export:generate')
  @RequireStepUp()
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Harici muhasebe programı entegrasyon kimlik bilgilerini AES-256-GCM Secret Manager içinde şifreleyerek kaydeder',
  })
  upsertCredential(
    @Param('companyId') companyId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.upsertIntegrationCredential(
      req.auth!,
      companyId,
      body,
      extractRequestMeta(req),
    );
  }

  @Get('integrations/credentials')
  @RequireCompanyParam('companyId')
  @RequirePermission('export:generate')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Firmanın entegrasyon kimlik özetlerini listeler (gizli değerler asla dönmez)',
  })
  listCredentials(@Param('companyId') companyId: string, @Req() req: AuthenticatedRequest) {
    return this.service.listIntegrationCredentials(req.auth!, companyId);
  }

  @Post('integrations/credentials/:credentialId/revoke')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @RequirePermission('export:generate')
  @RequireStepUp()
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Entegrasyon kimliğini iptal eder' })
  revokeCredential(
    @Param('companyId') companyId: string,
    @Param('credentialId') credentialId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.revokeIntegrationCredential(
      req.auth!,
      companyId,
      credentialId,
      extractRequestMeta(req),
    );
  }

  @Post('integrations/dispatch')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @RequirePermission('export:generate')
  @RequireStepUp()
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Onaylı yevmiye kayıtlarını ortak harici entegrasyon arayüzü üzerinden gönderir, mutabakat raporu ve hata kuyruğu üretir',
  })
  dispatchIntegration(
    @Param('companyId') companyId: string,
    @Body() body: unknown,
    @Headers(IDEMPOTENCY_KEY_HEADER) idempotencyKey: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.dispatchToExternalIntegration(
      req.auth!,
      companyId,
      body,
      idempotencyKey,
      extractRequestMeta(req),
    );
  }

  @Get('integrations/dispatch-batches')
  @RequireCompanyParam('companyId')
  @RequirePermission('document:read')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Harici entegrasyon gönderim ve mutabakat raporlarını listeler' })
  listDispatchBatches(@Param('companyId') companyId: string, @Req() req: AuthenticatedRequest) {
    return this.service.listDispatchBatches(req.auth!, companyId);
  }

  @Get('integrations/error-queue')
  @RequireCompanyParam('companyId')
  @RequirePermission('document:read')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Harici entegrasyon hata kuyruğu kayıtlarını listeler' })
  listErrorQueue(
    @Param('companyId') companyId: string,
    @Query('status') status: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = status ? integrationErrorQueueStatusSchema.safeParse(status) : null;
    return this.service.listErrorQueueItems(
      req.auth!,
      companyId,
      parsed?.success ? parsed.data : undefined,
    );
  }

  @Post('integrations/error-queue/:itemId/retry')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @RequirePermission('export:generate')
  @RequireStepUp()
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Hata kuyruğundaki yeniden denenebilir entegrasyon kaydını tekrar dener',
  })
  retryErrorQueueItem(
    @Param('companyId') companyId: string,
    @Param('itemId') itemId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.retryErrorQueueItem(req.auth!, companyId, itemId, extractRequestMeta(req));
  }

  @Get(':jobId')
  @RequireCompanyParam('companyId')
  @RequirePermission('document:read')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Tekil export işini, manifestini ve kayıt dökümünü döner' })
  getExportJob(
    @Param('companyId') companyId: string,
    @Param('jobId') jobId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.getExportJob(req.auth!, companyId, jobId);
  }

  @Post(':jobId/process')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @RequirePermission('export:generate')
  @RequireStepUp()
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Asenkron kuyruktaki büyük export işini işler ve dosyayı üretir' })
  processQueuedJob(
    @Param('companyId') companyId: string,
    @Param('jobId') jobId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.processQueuedExportJob(
      req.auth!,
      companyId,
      jobId,
      extractRequestMeta(req),
    );
  }

  @Post(':jobId/download-link')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @RequirePermission('export:generate')
  @RequireStepUp()
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Tenant yetkili ve süreli (<=120 sn) imzalı export indirme bileti üretir',
  })
  createDownloadLink(
    @Param('companyId') companyId: string,
    @Param('jobId') jobId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.createSignedDownloadLink(
      req.auth!,
      companyId,
      jobId,
      body,
      extractRequestMeta(req),
    );
  }

  @Get(':jobId/download')
  @RequireCompanyParam('companyId')
  @RequirePermission('export:generate')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Süreli imzalı bilet ve aktif oturum tenant/firma yetkisi doğrulanarak export dosyasını indirir',
  })
  async downloadExportFile(
    @Param('companyId') companyId: string,
    @Param('jobId') jobId: string,
    @Query('token') token: string | undefined,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ) {
    const file = await this.service.downloadExportFile(
      req.auth!,
      companyId,
      jobId,
      token,
      extractRequestMeta(req),
    );
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${file.fileName}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('X-Export-File-Sha256', file.fileSha256);
    res.status(HttpStatus.OK).send(file.buffer);
  }

  @Post(':jobId/confirm-imported')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @RequirePermission('export:generate')
  @RequireStepUp()
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Kullanıcı hedef programa aktarımı teyit ettiğinde ilişkili fişleri atomik olarak EXPORTED işaretler',
  })
  confirmImported(
    @Param('companyId') companyId: string,
    @Param('jobId') jobId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.confirmExportImported(
      req.auth!,
      companyId,
      jobId,
      body,
      extractRequestMeta(req),
    );
  }
}
