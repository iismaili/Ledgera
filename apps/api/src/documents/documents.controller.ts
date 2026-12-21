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
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import {
  IDEMPOTENCY_KEY_HEADER,
  documentStatusSchema,
  documentTypeSchema,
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
import {
  DocumentIngestionService,
  type CompleteUploadInput,
  type InitUploadInput,
  type PdfSplitRange,
} from './document-ingestion.service.js';

function extractRequestMeta(req: AuthenticatedRequest): RequestMeta {
  return {
    correlationId: req.correlationId ?? 'unknown',
    sourceIp: req.ip ?? req.socket?.remoteAddress ?? '127.0.0.1',
    userAgent: req.header('user-agent') ?? 'unknown',
  };
}

@ApiTags('documents')
@Controller('companies/:companyId/documents')
export class DocumentsController {
  constructor(private readonly ingestionService: DocumentIngestionService) {}

  @Post('uploads/init')
  @RequireCompanyParam('companyId')
  @RequirePermission('document:upload')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Doğrudan private S3 presigned/multipart yükleme oturumu başlatır (dosya baytları API üzerinden geçmez)',
  })
  async initUpload(
    @Param('companyId') companyId: string,
    @Body() body: InitUploadInput & { idempotencyKey?: string },
    @Req() req: AuthenticatedRequest,
  ) {
    const idempotencyKey = req.header(IDEMPOTENCY_KEY_HEADER) ?? body?.idempotencyKey;
    return this.ingestionService.initiateUpload(
      req.auth!,
      companyId,
      body,
      idempotencyKey,
      extractRequestMeta(req),
    );
  }

  @Post('uploads/batch-init')
  @RequireCompanyParam('companyId')
  @RequirePermission('document:upload')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Dosya sayısı limitli (<=20) toplu presigned yükleme oturumu başlatır',
  })
  async initBatchUpload(
    @Param('companyId') companyId: string,
    @Body() body: { files: InitUploadInput[]; idempotencyKey?: string },
    @Req() req: AuthenticatedRequest,
  ) {
    const idempotencyKey = req.header(IDEMPOTENCY_KEY_HEADER) ?? body?.idempotencyKey;
    return this.ingestionService.initiateBatchUpload(
      req.auth!,
      companyId,
      body?.files ?? [],
      idempotencyKey,
      extractRequestMeta(req),
    );
  }

  @Post('uploads/:sessionId/parts/:partNumber/url')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @RequirePermission('document:upload')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Multipart yükleme parçası için kısa ömürlü imzalı PUT URL üretir (parça bazlı retry)',
  })
  async getMultipartPartUrl(
    @Param('companyId') companyId: string,
    @Param('sessionId') sessionId: string,
    @Param('partNumber') partNumber: string,
    @Body() body: { contentLength: number },
    @Req() req: AuthenticatedRequest,
  ) {
    return this.ingestionService.getMultipartPartUrl(
      req.auth!,
      companyId,
      sessionId,
      Number(partNumber),
      Number(body?.contentLength),
      extractRequestMeta(req),
    );
  }

  @Post('uploads/:sessionId/complete')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @RequirePermission('document:upload')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Doğrudan S3 yüklemesini sunucu tarafı checksum, malware tarama, XXE/PDF/ZIP kontrolü ve mükerrer tespitiyle tamamlar',
  })
  async completeUpload(
    @Param('companyId') companyId: string,
    @Param('sessionId') sessionId: string,
    @Body() body: CompleteUploadInput,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.ingestionService.completeUpload(
      req.auth!,
      companyId,
      sessionId,
      body ?? {},
      extractRequestMeta(req),
    );
  }

  @Delete('uploads/:sessionId')
  @RequireCompanyParam('companyId')
  @RequirePermission('document:upload')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Yarım kalan yükleme oturumunu iptal eder ve staging nesnesini temizler',
  })
  async abortUpload(
    @Param('companyId') companyId: string,
    @Param('sessionId') sessionId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.ingestionService.abortUploadSession(
      req.auth!,
      companyId,
      sessionId,
      extractRequestMeta(req),
    );
  }

  @Get()
  @RequireCompanyParam('companyId')
  @RequirePermission('document:read')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Yetkili firmanın belgelerini server-side filtreleme ve keyset cursor pagination ile listeler',
  })
  async listDocuments(
    @Param('companyId') companyId: string,
    @Query('includeQuarantined') includeQuarantined: string | undefined,
    @Query('status') status: string | undefined,
    @Query('documentType') documentType: string | undefined,
    @Query('search') search: string | undefined,
    @Query('dateFrom') dateFrom: string | undefined,
    @Query('dateTo') dateTo: string | undefined,
    @Query('cursor') cursor: string | undefined,
    @Query('limit') limit: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsedStatus = status ? documentStatusSchema.safeParse(status) : null;
    const parsedType = documentType ? documentTypeSchema.safeParse(documentType) : null;
    return this.ingestionService.listDocumentsPage(req.auth!, companyId, {
      includeQuarantined: includeQuarantined === 'true',
      status: parsedStatus?.success ? parsedStatus.data : undefined,
      documentType: parsedType?.success ? parsedType.data : undefined,
      search: search?.trim() || undefined,
      dateFrom: dateFrom?.trim() || undefined,
      dateTo: dateTo?.trim() || undefined,
      cursor: cursor?.trim() || undefined,
      limit,
    });
  }

  @Get(':documentId')
  @RequireCompanyParam('companyId')
  @RequirePermission('document:read')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Belge metadata, alt belgeler ve yaşam döngüsü olaylarını döner' })
  async getDocumentDetail(
    @Param('companyId') companyId: string,
    @Param('documentId') documentId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.ingestionService.getDocumentDetail(req.auth!, companyId, documentId);
  }

  @Post(':documentId/split')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @RequirePermission('document:upload')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Çok belgeli PDF belgesini sayfa sınırlarına göre alt belgelere böler (<=25 sayfa/alt belge)',
  })
  async splitMultiDocPdf(
    @Param('companyId') companyId: string,
    @Param('documentId') documentId: string,
    @Body() body: { splitRanges: PdfSplitRange[] },
    @Req() req: AuthenticatedRequest,
  ) {
    return this.ingestionService.splitMultiDocPdf(
      req.auth!,
      companyId,
      documentId,
      body?.splitRanges ?? [],
      extractRequestMeta(req),
    );
  }

  @Get(':documentId/download')
  @RequireCompanyParam('companyId')
  @RequirePermission('document:read')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Kontrollü streaming belge indirme (Content-Disposition attachment, nosniff, sandbox CSP ve doğrulanmış MIME)',
  })
  async downloadDocument(
    @Param('companyId') companyId: string,
    @Param('documentId') documentId: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ) {
    const payload = await this.ingestionService.prepareControlledDownload(
      req.auth!,
      companyId,
      documentId,
      extractRequestMeta(req),
    );
    res.setHeader('Content-Type', payload.contentType);
    res.setHeader('Content-Disposition', payload.contentDisposition);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Document-SHA256', payload.sha256);
    res.status(200).send(payload.body);
  }

  @Get(':documentId/download-grant')
  @RequireCompanyParam('companyId')
  @RequirePermission('document:read')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Kısa ömürlü (<=120 sn) imzalı S3 indirme izni üretir',
  })
  async authorizeDownloadGrant(
    @Param('companyId') companyId: string,
    @Param('documentId') documentId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.ingestionService.authorizeDownloadGrant(
      req.auth!,
      companyId,
      documentId,
      extractRequestMeta(req),
    );
  }

  @Patch(':documentId/lifecycle')
  @RequirePermission('quarantine:manage')
  @RequireStepUp()
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Belgenin legalHold ve retentionUntil yaşam döngüsü politikasını günceller (TENANT_ADMIN + step-up)',
  })
  async updateLifecycle(
    @Param('companyId') companyId: string,
    @Param('documentId') documentId: string,
    @Body() body: { legalHold?: boolean; retentionUntil?: string; reason?: string },
    @Req() req: AuthenticatedRequest,
  ) {
    return this.ingestionService.updateDocumentLifecycle(
      req.auth!,
      companyId,
      documentId,
      body ?? {},
      extractRequestMeta(req),
    );
  }

  @Delete(':documentId')
  @RequirePermission('quarantine:manage')
  @RequireStepUp()
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Belgeyi soft-delete eder (legalHold ve retentionUntil korumalı)',
  })
  async softDeleteDocument(
    @Param('companyId') companyId: string,
    @Param('documentId') documentId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.ingestionService.softDeleteDocument(
      req.auth!,
      companyId,
      documentId,
      extractRequestMeta(req),
    );
  }

  @Post(':documentId/purge')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('quarantine:manage')
  @RequireStepUp()
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Saklama süresi dolmuş veya karantinadaki belgeyi depolamadan kalıcı olarak imha eder',
  })
  async purgeDocument(
    @Param('companyId') companyId: string,
    @Param('documentId') documentId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.ingestionService.purgeDocument(
      req.auth!,
      companyId,
      documentId,
      extractRequestMeta(req),
    );
  }

  @Post(':documentId/backup')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('quarantine:manage')
  @RequireStepUp()
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Temiz belge için bütünlük doğrulamalı yedek anlık görüntüsü alır' })
  async createBackup(
    @Param('companyId') companyId: string,
    @Param('documentId') documentId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.ingestionService.createBackupSnapshot(
      req.auth!,
      companyId,
      documentId,
      extractRequestMeta(req),
    );
  }

  @Post(':documentId/restore')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('quarantine:manage')
  @RequireStepUp()
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Belgeyi yedek anlık görüntüsünden SHA-256 ve tenant kapsamı doğrulamasıyla geri yükler',
  })
  async restoreFromBackup(
    @Param('companyId') companyId: string,
    @Param('documentId') documentId: string,
    @Body() body: { snapshotId: string },
    @Req() req: AuthenticatedRequest,
  ) {
    return this.ingestionService.restoreDocumentFromBackup(
      req.auth!,
      companyId,
      documentId,
      body?.snapshotId ?? '',
      extractRequestMeta(req),
    );
  }
}
