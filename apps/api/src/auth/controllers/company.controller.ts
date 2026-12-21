import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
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
} from '../auth.guards.js';
import type { RequestMeta } from '../auth.service.js';
import { CompanyService } from '../company.service.js';
import { QuotaService } from '../quota.service.js';

function extractRequestMeta(req: AuthenticatedRequest): RequestMeta {
  return {
    correlationId: req.correlationId ?? 'unknown',
    sourceIp: req.ip ?? req.socket?.remoteAddress ?? '127.0.0.1',
    userAgent: req.header('user-agent') ?? 'unknown',
  };
}

@ApiTags('companies')
@Controller('companies')
export class CompanyController {
  constructor(
    private readonly companyService: CompanyService,
    private readonly quotaService: QuotaService,
  ) {}

  @Get()
  @UseGuards(SessionAuthGuard)
  @ApiOperation({ summary: 'Kullanıcının aktif tenant içinde erişebildiği firmaları listeler' })
  async listCompanies(@Req() req: AuthenticatedRequest) {
    return {
      companies: await this.companyService.listAccessibleCompanies(req.auth!),
    };
  }

  @Post()
  @RequirePermission('company:manage')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Aktif ofis (tenant) altında yeni mükellef firma oluşturur' })
  async createCompany(
    @Body()
    body: {
      code: string;
      legalName: string;
      taxNumber: string;
      defaultCurrency?: string;
      approvalThreshold?: string;
      monthlyAiDocQuotaOverride?: number | null;
      externalAiEnabledOverride?: boolean | null;
    },
    @Req() req: AuthenticatedRequest,
  ) {
    return this.companyService.createCompany(req.auth!, body, extractRequestMeta(req));
  }

  @Get(':companyId')
  @RequireCompanyParam('companyId')
  @RequirePermission('company:read')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Yetkili firma detayını döner (sunucu tarafı tenant+firma doğrulamalı)',
  })
  async getCompanyDetail(@Param('companyId') companyId: string, @Req() req: AuthenticatedRequest) {
    return this.companyService.getCompanyDetail(req.auth!, companyId);
  }

  @Patch(':companyId')
  @RequirePermission('company:manage')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Aktif tenant içindeki firma bilgilerini günceller' })
  async updateCompany(
    @Param('companyId') companyId: string,
    @Body()
    body: {
      legalName?: string;
      approvalThreshold?: string;
      monthlyAiDocQuotaOverride?: number | null;
      externalAiEnabledOverride?: boolean | null;
      legalHold?: boolean;
      retentionUntil?: string | null;
    },
    @Req() req: AuthenticatedRequest,
  ) {
    return this.companyService.updateCompany(
      req.auth!,
      companyId,
      body ?? {},
      extractRequestMeta(req),
    );
  }

  @Delete(':companyId')
  @RequirePermission('company:manage')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Aktif tenant içindeki firmayı arşivler (legalHold kontrolüyle)' })
  async archiveCompany(@Param('companyId') companyId: string, @Req() req: AuthenticatedRequest) {
    return this.companyService.archiveCompany(req.auth!, companyId, extractRequestMeta(req));
  }

  @Get(':companyId/files')
  @RequireCompanyParam('companyId')
  @RequirePermission('document:read')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Yetkili firmanın dosya metadata kayıtlarını listeler' })
  async listCompanyFiles(@Param('companyId') companyId: string, @Req() req: AuthenticatedRequest) {
    return {
      files: await this.companyService.listCompanyFiles(req.auth!, companyId),
    };
  }

  @Post(':companyId/files')
  @RequireCompanyParam('companyId')
  @RequirePermission('document:upload')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Yetkili firmaya kapsamlı depolama anahtarıyla dosya metadata kaydı ekler',
  })
  async registerFile(
    @Param('companyId') companyId: string,
    @Body()
    body: {
      fileName: string;
      mimeType: string;
      sizeBytes: number;
      sha256: string;
      quarantined?: boolean;
    },
    @Req() req: AuthenticatedRequest,
  ) {
    return this.companyService.registerFileMetadata(
      req.auth!,
      companyId,
      body,
      extractRequestMeta(req),
    );
  }

  @Get(':companyId/files/:fileId/access')
  @RequireCompanyParam('companyId')
  @RequirePermission('document:read')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Tenant+firma+rol doğrulamalı süreli (<=120 sn) güvenli dosya erişim izni üretir',
  })
  async authorizeFileAccess(
    @Param('companyId') companyId: string,
    @Param('fileId') fileId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.companyService.authorizeFileAccess(
      req.auth!,
      companyId,
      fileId,
      extractRequestMeta(req),
    );
  }

  @Delete(':companyId/files/:fileId')
  @RequirePermission('quarantine:manage')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Aktif tenant içindeki dosya kaydını siler (legalHold korumalı)' })
  async deleteFile(
    @Param('companyId') companyId: string,
    @Param('fileId') fileId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.companyService.deleteCompanyFile(
      req.auth!,
      companyId,
      fileId,
      extractRequestMeta(req),
    );
  }

  @Post(':companyId/quota-authorize')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @RequirePermission('document:upload')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Firma için AI/OCR kota ve günlük maliyet tavanı yetki kontrolü' })
  async authorizeCompanyAiQuota(
    @Param('companyId') companyId: string,
    @Body() body: { requestedDocs: number; estimatedCostUsd: string; consume?: boolean },
    @Req() req: AuthenticatedRequest,
  ) {
    return this.quotaService.authorizeExternalAiUsage(
      req.auth!,
      companyId,
      body,
      extractRequestMeta(req),
    );
  }

  @Post(':companyId/draft-approval-authorize')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Decimal tutar eşiğiyle fiş onay yetkisi doğrulaması (APPROVER/ACCOUNTANT)',
  })
  async authorizeDraftApproval(
    @Param('companyId') companyId: string,
    @Body() body: { amountDecimal: string; currency?: string },
    @Req() req: AuthenticatedRequest,
  ) {
    return this.companyService.evaluateDraftApproval(
      req.auth!,
      companyId,
      req.activeCompanyMembership,
      body,
      extractRequestMeta(req),
    );
  }
}
