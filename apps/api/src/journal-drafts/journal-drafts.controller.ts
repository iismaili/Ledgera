import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  IDEMPOTENCY_KEY_HEADER,
  journalDraftStatusSchema,
  recordDraftTypeSchema,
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
import { JournalDraftsService } from './journal-drafts.service.js';

function extractRequestMeta(req: AuthenticatedRequest): RequestMeta {
  return {
    correlationId: req.correlationId ?? 'unknown',
    sourceIp: req.ip ?? req.socket?.remoteAddress ?? '127.0.0.1',
    userAgent: req.header('user-agent') ?? 'unknown',
  };
}

@ApiTags('journal-drafts')
@Controller('companies/:companyId/journal-drafts')
export class JournalDraftsController {
  constructor(private readonly service: JournalDraftsService) {}

  @Post()
  @RequireCompanyParam('companyId')
  @RequirePermission('draft:edit')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Doğrulanmış belge alanları ve kural motorundan ADR-0001 uyumlu kayıt/yevmiye taslağı üretir',
  })
  createDraft(
    @Param('companyId') companyId: string,
    @Body() body: unknown,
    @Headers(IDEMPOTENCY_KEY_HEADER) idempotencyKey: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.createDraft(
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
      'Firmanın yevmiye/kayıt taslaklarını server-side filtreleme ve keyset cursor pagination ile listeler',
  })
  listDrafts(
    @Param('companyId') companyId: string,
    @Query('status') status: string | undefined,
    @Query('recordType') recordType: string | undefined,
    @Query('documentId') documentId: string | undefined,
    @Query('onlyLatest') onlyLatest: string | undefined,
    @Query('search') search: string | undefined,
    @Query('dateFrom') dateFrom: string | undefined,
    @Query('dateTo') dateTo: string | undefined,
    @Query('cursor') cursor: string | undefined,
    @Query('limit') limit: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsedStatus = status ? journalDraftStatusSchema.safeParse(status) : null;
    const parsedType = recordType ? recordDraftTypeSchema.safeParse(recordType) : null;
    return this.service.listDrafts(req.auth!, companyId, {
      status: parsedStatus?.success ? parsedStatus.data : undefined,
      recordType: parsedType?.success ? parsedType.data : undefined,
      documentId: documentId || undefined,
      onlyLatest: onlyLatest === 'true',
      search: search?.trim() || undefined,
      dateFrom: dateFrom?.trim() || undefined,
      dateTo: dateTo?.trim() || undefined,
      cursor: cursor?.trim() || undefined,
      limit,
    });
  }

  @Post('bulk-approve')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Yalnızca kural eşiklerini geçen taslakları sunucu tarafında kayıt başına doğrulayıp toplu onaylar (kayıt kayıt audit)',
  })
  bulkApprove(
    @Param('companyId') companyId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.bulkApproveDrafts(req.auth!, companyId, body, extractRequestMeta(req));
  }

  @Get(':draftId')
  @RequireCompanyParam('companyId')
  @RequirePermission('document:read')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Tekil kayıt taslağını satır izlenebilirliği, inceleme bayrakları ve sürüm geçmişiyle döner',
  })
  getDraft(
    @Param('companyId') companyId: string,
    @Param('draftId') draftId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.getDraft(req.auth!, companyId, draftId);
  }

  @Patch(':draftId')
  @RequireCompanyParam('companyId')
  @RequirePermission('draft:edit')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Kullanıcı düzeltmesini optimistic locking (expectedVersion) ve Decimal mutabakatla uygular',
  })
  editDraft(
    @Param('companyId') companyId: string,
    @Param('draftId') draftId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.editDraft(req.auth!, companyId, draftId, body, extractRequestMeta(req));
  }

  @Post(':draftId/comments')
  @RequireCompanyParam('companyId')
  @RequirePermission('draft:edit')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Taslağa inceleme, düzeltme veya mevzuat açıklaması ekler',
  })
  addComment(
    @Param('companyId') companyId: string,
    @Param('draftId') draftId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.addComment(req.auth!, companyId, draftId, body, extractRequestMeta(req));
  }

  @Post(':draftId/approve')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Sunucu tarafı rol/tutar yetkisi, borç=alacak değişmezi ve optimistic locking ile taslağı onaylar',
  })
  approveDraft(
    @Param('companyId') companyId: string,
    @Param('draftId') draftId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.approveDraft(req.auth!, companyId, draftId, body, extractRequestMeta(req));
  }

  @Post(':draftId/reject')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @RequirePermission('draft:edit')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Taslağı zorunlu gerekçe ve audit kaydıyla reddeder',
  })
  rejectDraft(
    @Param('companyId') companyId: string,
    @Param('draftId') draftId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.rejectDraft(req.auth!, companyId, draftId, body, extractRequestMeta(req));
  }

  @Post(':draftId/reopen')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @RequirePermission('draft:edit')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Reddedilmiş taslağı yeniden inceleme (IN_REVIEW) durumuna alır',
  })
  reopenDraft(
    @Param('companyId') companyId: string,
    @Param('draftId') draftId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.reopenDraft(req.auth!, companyId, draftId, body, extractRequestMeta(req));
  }

  @Post(':draftId/revoke-approval')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @RequirePermission('draft:revoke_approval')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Dışa aktarma öncesinde onayı geri alır, sürümü artırır ve taslağı yeniden incelemeye açar',
  })
  revokeApproval(
    @Param('companyId') companyId: string,
    @Param('draftId') draftId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.revokeApproval(
      req.auth!,
      companyId,
      draftId,
      body,
      extractRequestMeta(req),
    );
  }

  @Post(':draftId/new-revision')
  @RequireCompanyParam('companyId')
  @RequirePermission('draft:revoke_approval')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Dışa aktarılmış kayıt değiştiğinde açık uyarı onayıyla önceki sürümü koruyup yeni inceleme sürümü üretir',
  })
  createRevisionFromExported(
    @Param('companyId') companyId: string,
    @Param('draftId') draftId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.createRevisionFromExported(
      req.auth!,
      companyId,
      draftId,
      body,
      extractRequestMeta(req),
    );
  }

  @Post(':draftId/finalize-export-gate')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @RequirePermission('export:generate')
  @RequireStepUp()
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'FAZ-11 dışa aktarma öncesi insan onayı, borç=alacak dengesi ve step-up doğrulama kapısı',
  })
  finalizeExportGate(
    @Param('companyId') companyId: string,
    @Param('draftId') draftId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.verifyAndFinalizeExportGate(
      req.auth!,
      companyId,
      draftId,
      body,
      extractRequestMeta(req),
    );
  }
}
