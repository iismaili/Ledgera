import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IDEMPOTENCY_KEY_HEADER } from '@ledgera/contracts';
import {
  AuthorizationGuard,
  CsrfOriginGuard,
  RequireCompanyParam,
  RequirePermission,
  SessionAuthGuard,
  type AuthenticatedRequest,
} from '../auth/auth.guards.js';
import type { RequestMeta } from '../auth/auth.service.js';
import { ExtractionService } from './extraction.service.js';

function extractRequestMeta(req: AuthenticatedRequest): RequestMeta {
  return {
    correlationId: req.correlationId ?? 'unknown',
    sourceIp: req.ip ?? req.socket?.remoteAddress ?? '127.0.0.1',
    userAgent: req.header('user-agent') ?? 'unknown',
  };
}

@ApiTags('extraction')
@Controller()
export class ExtractionController {
  constructor(private readonly extractionService: ExtractionService) {}

  @Post('companies/:companyId/documents/:documentId/extract')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequireCompanyParam('companyId')
  @RequirePermission('document:upload')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Belgeyi Kademe 0 önbellek denetimi sonrası RabbitMQ kademeli çıkarım kuyruğuna (idempotent) ekler',
  })
  async enqueueExtraction(
    @Param('companyId') companyId: string,
    @Param('documentId') documentId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.extractionService.enqueueDocumentExtraction(
      req.auth!,
      companyId,
      documentId,
      req.header(IDEMPOTENCY_KEY_HEADER),
      extractRequestMeta(req),
    );
  }

  @Get('companies/:companyId/documents/:documentId/extraction')
  @RequireCompanyParam('companyId')
  @RequirePermission('document:read')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Belgenin versiyonlu çıkarım sonucunu, alan kaynağı/güven skorlarını ve iş durumunu döner',
  })
  async getExtraction(
    @Param('companyId') companyId: string,
    @Param('documentId') documentId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.extractionService.getDocumentExtraction(req.auth!, companyId, documentId);
  }

  @Post('companies/:companyId/documents/:documentId/extraction/result')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @RequirePermission('draft:edit')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Worker kademeli çıkarım çıktısını katı şema doğrulaması ve kota kontrolüyle kaydeder',
  })
  async recordExtractionResult(
    @Param('companyId') companyId: string,
    @Param('documentId') documentId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.extractionService.recordExtractionResult(
      req.auth!,
      companyId,
      documentId,
      body,
      extractRequestMeta(req),
    );
  }

  @Get('companies/:companyId/supplier-profiles')
  @RequireCompanyParam('companyId')
  @RequirePermission('document:read')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Firmaya ait onaylı tedarikçi profili ipuçlarını listeler',
  })
  async listSupplierProfiles(
    @Param('companyId') companyId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.extractionService.listSupplierProfiles(req.auth!, companyId);
  }

  @Put('companies/:companyId/supplier-profiles/:taxNumber')
  @RequireCompanyParam('companyId')
  @RequirePermission('rules:draft')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'VKN bazlı onaylı tedarikçi profili ipucu kaydeder (otomatik kesinleştirme daima kapalı)',
  })
  async upsertSupplierProfile(
    @Param('companyId') companyId: string,
    @Param('taxNumber') taxNumber: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.extractionService.upsertSupplierProfile(
      req.auth!,
      companyId,
      taxNumber,
      body,
      extractRequestMeta(req),
    );
  }

  @Get('tenants/current/extraction-metrics')
  @RequirePermission('tenant:quota:read')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Aktif ofis için kademe dağılımı, önbellek isabeti, AI maliyeti ve kuyruk metriklerini döner',
  })
  async getTenantMetrics(@Req() req: AuthenticatedRequest) {
    return this.extractionService.getTenantExtractionMetrics(req.auth!);
  }
}
