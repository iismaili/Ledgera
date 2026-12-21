import {
  Body,
  Controller,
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
} from '../auth/auth.guards.js';
import type { RequestMeta } from '../auth/auth.service.js';
import { ValidationService } from './validation.service.js';

function extractRequestMeta(req: AuthenticatedRequest): RequestMeta {
  return {
    correlationId: req.correlationId ?? 'unknown',
    sourceIp: req.ip ?? req.socket?.remoteAddress ?? '127.0.0.1',
    userAgent: req.header('user-agent') ?? 'unknown',
  };
}

@ApiTags('validation')
@Controller()
export class ValidationController {
  constructor(private readonly validationService: ValidationService) {}

  @Get('validation/rule-catalog')
  @UseGuards(SessionAuthGuard)
  @ApiOperation({
    summary:
      'Sürümlenmiş doğrulama kural kataloğunu (kural kimliği, sürüm, açıklanabilir hata kodu ve düzeltme önerisi) döner',
  })
  getRuleCatalog() {
    return this.validationService.getRuleCatalog();
  }

  @Post('companies/:companyId/documents/:documentId/validate')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @RequirePermission('draft:edit')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Belge üzerinde deterministik alan, resmî kod, finansal mutabakat, dönem ve mükerrer doğrulamasını çalıştırır',
  })
  async validateDocument(
    @Param('companyId') companyId: string,
    @Param('documentId') documentId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.validationService.validateDocument(
      req.auth!,
      companyId,
      documentId,
      body,
      extractRequestMeta(req),
    );
  }

  @Get('companies/:companyId/documents/:documentId/validation')
  @RequireCompanyParam('companyId')
  @RequirePermission('document:read')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Belgenin son doğrulama sonucunu, katmanlı alan durumlarını (kaynak/öneri/düzeltme) ve mükerrer kararlarını döner',
  })
  async getValidation(
    @Param('companyId') companyId: string,
    @Param('documentId') documentId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.validationService.getDocumentValidation(req.auth!, companyId, documentId);
  }

  @Patch('companies/:companyId/documents/:documentId/fields')
  @RequireCompanyParam('companyId')
  @RequirePermission('draft:edit')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Çelişkili veya düşük güvenli belge alanları için kaynak değeri koruyarak manuel düzeltme uygular ve yeniden doğrular',
  })
  async patchDocumentFields(
    @Param('companyId') companyId: string,
    @Param('documentId') documentId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.validationService.patchDocumentFields(
      req.auth!,
      companyId,
      documentId,
      body,
      extractRequestMeta(req),
    );
  }

  @Post('companies/:companyId/documents/:documentId/duplicate-resolution')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @RequirePermission('draft:edit')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Mükerrer belge eşleşmesini gerekçeli olarak yanlış pozitif işaretler veya mükerrer olarak onaylar',
  })
  async resolveDuplicate(
    @Param('companyId') companyId: string,
    @Param('documentId') documentId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.validationService.resolveDuplicateDecision(
      req.auth!,
      companyId,
      documentId,
      body,
      extractRequestMeta(req),
    );
  }

  @Post('companies/:companyId/documents/:documentId/journal-eligibility-check')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @RequirePermission('document:read')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Belgenin yevmiye fişi taslağı üretimine uygunluğunu deterministik kapıyla kontrol eder (irsaliye ve mutabakatsız belge reddedilir)',
  })
  async checkJournalEligibility(
    @Param('companyId') companyId: string,
    @Param('documentId') documentId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    const validation = await this.validationService.assertEligibleForJournalEntry(
      req.auth!,
      companyId,
      documentId,
    );
    return {
      eligibleForJournalEntry: true,
      requiresHumanApproval: true,
      validationRunId: validation.validationRunId,
      outcome: validation.outcome,
    };
  }
}
