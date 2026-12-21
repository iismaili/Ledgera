import { createHash, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  PayloadTooLargeException,
} from '@nestjs/common';
import {
  DOCUMENT_UPLOAD_LIMITS,
  EVENT_SCHEMA_VERSION,
  type DocumentStatus,
  type DocumentType,
  type QueuePort,
  type UploadMode,
} from '@ledgera/contracts';
import { AuditService } from '../audit/audit.service.js';
import type { RequestMeta } from '../auth/auth.service.js';
import {
  AUDIT_SERVICE_TOKEN,
  CRYPTO_SERVICE_TOKEN,
  IDENTITY_STORE_TOKEN,
  RATE_LIMIT_SERVICE_TOKEN,
  type AuthenticatedContext,
} from '../auth/auth.types.js';
import { CryptoService } from '../auth/crypto.service.js';
import type { IdentityStore } from '../auth/identity.store.js';
import { AUTH_RATE_LIMITS, RateLimitService } from '../auth/rate-limit.service.js';
import { applyKeysetPagination, type CursorPageMeta } from '../common/cursor-pagination.js';
import { RESILIENCE_SERVICE_TOKEN, type ResilienceService } from '../common/resilience.service.js';
import {
  TENANT_CACHE_SERVICE_TOKEN,
  type TenantCacheService,
} from '../common/tenant-cache.service.js';
import { assertScopedStorageObjectKey } from '../database/rls.js';
import { QUEUE_PORT_TOKEN } from '../queue/in-memory-queue.adapter.js';
import type { DocumentStore } from './document.store.js';
import {
  DOCUMENT_CONFIG_TOKEN,
  DOCUMENT_STORE_TOKEN,
  type DocumentRecord,
  type DocumentRuntimeConfig,
  type UploadSessionRecord,
} from './document.types.js';
import {
  buildSafeContentDisposition,
  detectMagicMime,
  inspectAndExtractZipXmlBatch,
  inspectImageSafety,
  inspectPdfSafety,
  inspectXmlSafety,
  validateDeclaredUploadMetadata,
} from './security/content-inspector.js';
import {
  MALWARE_SCANNER_PORT_TOKEN,
  type MalwareScannerPort,
} from './security/malware-scanner.port.js';
import {
  OBJECT_STORAGE_PORT_TOKEN,
  type ObjectStoragePort,
  type PresignedUploadInstruction,
} from './storage/object-storage.port.js';

export interface InitUploadInput {
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  isMultiDocPdf?: boolean;
  preferredUploadMode?: UploadMode;
}

export interface PdfSplitRange {
  startPage: number;
  endPage: number;
  label?: string;
}

export interface CompleteUploadInput {
  parts?: Array<{ partNumber: number; etag: string }>;
  splitRanges?: PdfSplitRange[];
}

const UPLOAD_RATE_LIMIT = { limit: 60, windowMs: 60 * 1000 } as const;

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function addYears(base: Date, years: number): Date {
  const result = new Date(base.getTime());
  result.setUTCFullYear(result.getUTCFullYear() + years);
  return result;
}

function validatePdfSplitRanges(
  totalPages: number,
  ranges: ReadonlyArray<PdfSplitRange>,
): { ok: true } | { ok: false; code: string; message: string } {
  if (!Array.isArray(ranges) || ranges.length === 0) {
    return {
      ok: false,
      code: 'INVALID_SPLIT_RANGES',
      message: 'En az bir sayfa aralığı gereklidir.',
    };
  }
  const sorted = [...ranges].sort((a, b) => a.startPage - b.startPage);
  let prevEnd = 0;
  for (const r of sorted) {
    if (
      !Number.isInteger(r.startPage) ||
      !Number.isInteger(r.endPage) ||
      r.startPage < 1 ||
      r.endPage < r.startPage ||
      r.endPage > totalPages
    ) {
      return {
        ok: false,
        code: 'INVALID_SPLIT_RANGE_BOUNDS',
        message: `Sayfa aralığı [1..${totalPages}] sınırları içinde olmalıdır.`,
      };
    }
    if (r.startPage <= prevEnd) {
      return {
        ok: false,
        code: 'OVERLAPPING_SPLIT_RANGES',
        message: 'Bölme sayfa aralıkları çakışamaz.',
      };
    }
    const span = r.endPage - r.startPage + 1;
    if (span > DOCUMENT_UPLOAD_LIMITS.maxSinglePdfPages) {
      return {
        ok: false,
        code: 'SPLIT_CHILD_PAGE_LIMIT_EXCEEDED',
        message: `Her alt belge en fazla ${DOCUMENT_UPLOAD_LIMITS.maxSinglePdfPages} sayfa olabilir.`,
      };
    }
    prevEnd = r.endPage;
  }
  return { ok: true };
}

@Injectable()
export class DocumentIngestionService {
  constructor(
    @Inject(DOCUMENT_STORE_TOKEN) private readonly docStore: DocumentStore,
    @Inject(IDENTITY_STORE_TOKEN) private readonly identityStore: IdentityStore,
    @Inject(OBJECT_STORAGE_PORT_TOKEN) private readonly storage: ObjectStoragePort,
    @Inject(MALWARE_SCANNER_PORT_TOKEN) private readonly malwareScanner: MalwareScannerPort,
    @Inject(QUEUE_PORT_TOKEN) private readonly queue: QueuePort,
    @Inject(AUDIT_SERVICE_TOKEN) private readonly audit: AuditService,
    @Inject(CRYPTO_SERVICE_TOKEN) private readonly crypto: CryptoService,
    @Inject(RATE_LIMIT_SERVICE_TOKEN) private readonly rateLimit: RateLimitService,
    @Inject(DOCUMENT_CONFIG_TOKEN) private readonly config: DocumentRuntimeConfig,
    @Optional() @Inject(TENANT_CACHE_SERVICE_TOKEN) private readonly cache?: TenantCacheService,
    @Optional() @Inject(RESILIENCE_SERVICE_TOKEN) private readonly resilience?: ResilienceService,
  ) {}

  private invalidateDocumentsCache(tenantId: string, companyId: string): void {
    this.cache?.invalidateScope({ tenantId, companyId, namespace: 'documents' });
  }

  private buildUnpredictableObjectKey(
    tenantId: string,
    companyId: string,
    resourceId: string,
  ): string {
    return assertScopedStorageObjectKey(
      tenantId,
      companyId,
      `tenants/${tenantId}/companies/${companyId}/documents/${resourceId}/${randomUUID()}`,
    );
  }

  private async ensureActiveCompany(tenantId: string, companyId: string) {
    const company = await this.identityStore.findCompanyInTenant(tenantId, companyId);
    if (!company || company.status !== 'ACTIVE') {
      throw new NotFoundException({
        code: 'COMPANY_NOT_FOUND',
        message: 'Firma bulunamadı.',
      });
    }
    if (company.processingRestricted) {
      throw new ForbiddenException({
        code: 'COMPANY_PROCESSING_RESTRICTED',
        message: 'Bu firma için veri işleme geçici olarak kısıtlanmıştır.',
      });
    }
    return company;
  }

  async initiateUpload(
    ctx: AuthenticatedContext,
    companyId: string,
    input: InitUploadInput,
    rawIdempotencyKey: string | undefined,
    meta: RequestMeta,
  ) {
    const rate = this.rateLimit.consume(`doc_upload:user:${ctx.userId}`, UPLOAD_RATE_LIMIT);
    if (!rate.allowed) {
      throw new HttpException(
        {
          code: 'UPLOAD_RATE_LIMITED',
          message: 'Çok fazla yükleme isteği. Lütfen bekleyin.',
          retryAfterSeconds: rate.retryAfterSeconds,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    this.resilience?.consumeTenantUploadRateLimit(ctx.tenantId);
    if (this.resilience) {
      await this.resilience.assertQueueAcceptingWork(ctx.tenantId);
    }

    await this.ensureActiveCompany(ctx.tenantId, companyId);

    const idempotencyKey = (rawIdempotencyKey ?? '').trim();
    if (idempotencyKey.length < 8 || idempotencyKey.length > 200) {
      throw new BadRequestException({
        code: 'INVALID_IDEMPOTENCY_KEY',
        message: 'Yükleme için 8-200 karakter uzunluğunda Idempotency-Key gereklidir.',
      });
    }

    const expectedSha256 = (input.sha256 ?? '').trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(expectedSha256)) {
      throw new BadRequestException({
        code: 'INVALID_SHA256',
        message: 'Geçerli 64 karakterli SHA-256 özeti zorunludur.',
      });
    }

    const validation = validateDeclaredUploadMetadata({
      fileName: input.fileName,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      isMultiDocPdf: Boolean(input.isMultiDocPdf),
    });

    if (!validation.ok) {
      await this.audit.record({
        tenantId: ctx.tenantId,
        companyId,
        actorUserId: ctx.userId,
        actorRole: ctx.tenantRole,
        action: 'document.upload.init_rejected',
        resourceType: 'upload_session',
        outcome: 'denied',
        reasonCode: validation.code,
        correlationId: meta.correlationId,
        sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
        userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      });

      if (validation.code === 'FILE_TOO_LARGE') {
        throw new PayloadTooLargeException({
          code: validation.code,
          message: validation.message,
        });
      }
      throw new BadRequestException({
        code: validation.code,
        message: validation.message,
      });
    }

    // Idempotency kontrolü
    const existing = await this.docStore.findUploadSessionByIdempotencyKey(
      ctx.tenantId,
      companyId,
      idempotencyKey,
    );
    if (existing) {
      if (
        existing.expectedSha256 !== expectedSha256 ||
        existing.declaredSizeBytes !== input.sizeBytes ||
        existing.declaredMimeType !== input.mimeType.trim().toLowerCase()
      ) {
        throw new ConflictException({
          code: 'IDEMPOTENCY_KEY_CONFLICT',
          message: 'Aynı Idempotency-Key farklı bir dosya özeti/boyutu ile tekrar kullanılamaz.',
        });
      }

      let uploadInstruction: PresignedUploadInstruction | null = null;
      if (existing.status === 'INITIATED' && existing.uploadMode === 'SINGLE_PRESIGNED') {
        uploadInstruction = await this.storage.createPresignedPutUrl({
          bucket: existing.storageBucket,
          objectKey: existing.storageObjectKey,
          contentType: existing.declaredMimeType,
          contentLength: existing.declaredSizeBytes,
          sha256Hex: existing.expectedSha256,
          expiresInSeconds: this.config.presignedUploadTtlSeconds,
        });
      }

      return {
        idempotentReplay: true,
        session: this.serializeUploadSession(existing),
        uploadInstruction,
      };
    }

    const sessionId = randomUUID();
    const uploadMode: UploadMode =
      input.preferredUploadMode === 'MULTIPART_PRESIGNED' ||
      input.sizeBytes > this.config.multipartThresholdBytes
        ? 'MULTIPART_PRESIGNED'
        : 'SINGLE_PRESIGNED';

    const partSizeBytes =
      uploadMode === 'MULTIPART_PRESIGNED'
        ? Math.min(this.config.multipartPartSizeBytes, Math.max(1024, input.sizeBytes))
        : input.sizeBytes;
    const totalParts =
      uploadMode === 'MULTIPART_PRESIGNED'
        ? Math.max(1, Math.ceil(input.sizeBytes / partSizeBytes))
        : 1;

    // Tüm yeni yüklemeler önce izole private karantina/staging bucket'ına iner!
    const stagingKey = this.buildUnpredictableObjectKey(ctx.tenantId, companyId, sessionId);
    const normalizedMime = input.mimeType.trim().toLowerCase().split(';')[0]!;
    const now = this.config.now();
    const expiresAt = new Date(now.getTime() + this.config.presignedUploadTtlSeconds * 1000);

    let multipartUploadId: string | null = null;
    let uploadInstruction: PresignedUploadInstruction | null = null;

    if (uploadMode === 'MULTIPART_PRESIGNED') {
      const mp = await this.storage.initiateMultipartUpload({
        bucket: this.config.quarantineBucket,
        objectKey: stagingKey,
        contentType: normalizedMime,
      });
      multipartUploadId = mp.uploadId;
    } else {
      uploadInstruction = await this.storage.createPresignedPutUrl({
        bucket: this.config.quarantineBucket,
        objectKey: stagingKey,
        contentType: normalizedMime,
        contentLength: input.sizeBytes,
        sha256Hex: expectedSha256,
        expiresInSeconds: this.config.presignedUploadTtlSeconds,
      });
    }

    const session: UploadSessionRecord = {
      id: sessionId,
      tenantId: ctx.tenantId,
      companyId,
      userId: ctx.userId,
      idempotencyKey,
      status: 'INITIATED',
      declaredFileName: validation.safeFileName,
      declaredExtension: validation.extension,
      declaredMimeType: normalizedMime,
      declaredSizeBytes: input.sizeBytes,
      expectedSha256,
      isMultiDocPdf: Boolean(input.isMultiDocPdf),
      uploadMode,
      storageBucket: this.config.quarantineBucket,
      storageObjectKey: stagingKey,
      multipartUploadId,
      partSizeBytes,
      totalParts,
      uploadedPartsJson: [],
      documentId: null,
      expiresAt,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    const created = await this.docStore.createUploadSession(session);
    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'document.upload.initiated',
      resourceType: 'upload_session',
      resourceId: created.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      metadata: {
        uploadMode: created.uploadMode,
        declaredSizeBytes: created.declaredSizeBytes,
        totalParts: created.totalParts,
      },
    });

    return {
      idempotentReplay: false,
      session: this.serializeUploadSession(created),
      uploadInstruction,
    };
  }

  async initiateBatchUpload(
    ctx: AuthenticatedContext,
    companyId: string,
    files: ReadonlyArray<InitUploadInput>,
    batchIdempotencyKey: string | undefined,
    meta: RequestMeta,
  ) {
    if (!Array.isArray(files) || files.length === 0) {
      throw new BadRequestException({
        code: 'EMPTY_UPLOAD_BATCH',
        message: 'Toplu yükleme için en az 1 dosya belirtilmelidir.',
      });
    }
    if (files.length > DOCUMENT_UPLOAD_LIMITS.maxFilesPerBatch) {
      throw new BadRequestException({
        code: 'BATCH_FILE_COUNT_EXCEEDED',
        message: `Tek seferde en fazla ${DOCUMENT_UPLOAD_LIMITS.maxFilesPerBatch} dosya yüklenebilir.`,
      });
    }
    const baseKey = (batchIdempotencyKey ?? '').trim();
    if (baseKey.length < 8 || baseKey.length > 160) {
      throw new BadRequestException({
        code: 'INVALID_IDEMPOTENCY_KEY',
        message: 'Toplu yükleme için geçerli Idempotency-Key gereklidir.',
      });
    }

    const results = [];
    for (let i = 0; i < files.length; i += 1) {
      const itemKey = `${baseKey}:item:${i}`;
      results.push(await this.initiateUpload(ctx, companyId, files[i]!, itemKey, meta));
    }
    return { count: results.length, items: results };
  }

  async getMultipartPartUrl(
    ctx: AuthenticatedContext,
    companyId: string,
    sessionId: string,
    partNumber: number,
    contentLength: number,
    meta: RequestMeta,
  ) {
    const session = await this.docStore.findUploadSessionByIdInTenant(
      ctx.tenantId,
      companyId,
      sessionId,
    );
    if (!session) {
      throw new NotFoundException({
        code: 'UPLOAD_SESSION_NOT_FOUND',
        message: 'Yükleme oturumu bulunamadı.',
      });
    }
    if (session.userId !== ctx.userId && ctx.tenantRole !== 'TENANT_ADMIN') {
      throw new ForbiddenException({
        code: 'UPLOAD_SESSION_OWNER_MISMATCH',
        message: 'Başka bir kullanıcıya ait yükleme oturumu kullanılamaz.',
      });
    }
    if (session.uploadMode !== 'MULTIPART_PRESIGNED' || !session.multipartUploadId) {
      throw new BadRequestException({
        code: 'NOT_MULTIPART_SESSION',
        message: 'Bu oturum çok parçalı yükleme modunda değil.',
      });
    }
    if (
      session.status === 'COMPLETED' ||
      session.status === 'ABORTED' ||
      session.status === 'EXPIRED'
    ) {
      throw new ConflictException({
        code: 'UPLOAD_SESSION_CLOSED',
        message: `Yükleme oturumu kapalı (${session.status}).`,
      });
    }
    if (session.expiresAt.getTime() <= this.config.now().getTime()) {
      await this.expireSession(session, meta);
      throw new ConflictException({
        code: 'UPLOAD_SESSION_EXPIRED',
        message: 'Yükleme oturumu süresi doldu.',
      });
    }
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > session.totalParts) {
      throw new BadRequestException({
        code: 'INVALID_PART_NUMBER',
        message: `Parça numarası 1 ile ${session.totalParts} arasında olmalıdır.`,
      });
    }
    if (
      !Number.isInteger(contentLength) ||
      contentLength <= 0 ||
      contentLength > session.partSizeBytes
    ) {
      throw new BadRequestException({
        code: 'INVALID_PART_LENGTH',
        message: `Parça boyutu 1 ile ${session.partSizeBytes} bayt arasında olmalıdır.`,
      });
    }

    const instruction = await this.storage.createPresignedUploadPartUrl({
      bucket: session.storageBucket,
      objectKey: session.storageObjectKey,
      uploadId: session.multipartUploadId,
      partNumber,
      contentLength,
      expiresInSeconds: this.config.presignedUploadTtlSeconds,
    });

    if (session.status === 'INITIATED') {
      await this.docStore.updateUploadSessionInTenant(ctx.tenantId, companyId, session.id, {
        status: 'PARTS_UPLOADING',
        updatedAt: this.config.now(),
      });
    }

    return {
      sessionId: session.id,
      partNumber,
      uploadInstruction: instruction,
    };
  }

  async abortUploadSession(
    ctx: AuthenticatedContext,
    companyId: string,
    sessionId: string,
    meta: RequestMeta,
  ) {
    const session = await this.docStore.findUploadSessionByIdInTenant(
      ctx.tenantId,
      companyId,
      sessionId,
    );
    if (!session) {
      throw new NotFoundException({
        code: 'UPLOAD_SESSION_NOT_FOUND',
        message: 'Yükleme oturumu bulunamadı.',
      });
    }
    if (session.userId !== ctx.userId && ctx.tenantRole !== 'TENANT_ADMIN') {
      throw new ForbiddenException({
        code: 'UPLOAD_SESSION_OWNER_MISMATCH',
        message: 'Başka bir kullanıcıya ait yükleme oturumu iptal edilemez.',
      });
    }
    if (session.status === 'COMPLETED') {
      throw new ConflictException({
        code: 'UPLOAD_SESSION_ALREADY_COMPLETED',
        message: 'Tamamlanmış yükleme oturumu iptal edilemez.',
      });
    }

    if (session.multipartUploadId) {
      await this.storage.abortMultipartUpload({
        bucket: session.storageBucket,
        objectKey: session.storageObjectKey,
        uploadId: session.multipartUploadId,
      });
    }
    await this.storage.deleteObject(session.storageBucket, session.storageObjectKey);

    await this.docStore.updateUploadSessionInTenant(ctx.tenantId, companyId, session.id, {
      status: 'ABORTED',
      updatedAt: this.config.now(),
    });

    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'document.upload.aborted',
      resourceType: 'upload_session',
      resourceId: session.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
    });

    return { aborted: true, sessionId: session.id };
  }

  async cleanupExpiredUploadSessions(
    tenantId: string,
    meta: RequestMeta,
  ): Promise<{ cleanedCount: number }> {
    const expired = await this.docStore.listExpiredUploadSessions(tenantId, this.config.now());
    for (const session of expired) {
      await this.expireSession(session, meta);
    }
    return { cleanedCount: expired.length };
  }

  private async expireSession(session: UploadSessionRecord, meta: RequestMeta): Promise<void> {
    if (session.multipartUploadId) {
      await this.storage.abortMultipartUpload({
        bucket: session.storageBucket,
        objectKey: session.storageObjectKey,
        uploadId: session.multipartUploadId,
      });
    }
    await this.storage.deleteObject(session.storageBucket, session.storageObjectKey);
    await this.docStore.updateUploadSessionInTenant(
      session.tenantId,
      session.companyId,
      session.id,
      {
        status: 'EXPIRED',
        updatedAt: this.config.now(),
      },
    );
    await this.audit.record({
      tenantId: session.tenantId,
      companyId: session.companyId,
      actorUserId: session.userId,
      action: 'document.upload.expired_cleaned',
      resourceType: 'upload_session',
      resourceId: session.id,
      outcome: 'success',
      correlationId: meta.correlationId,
    });
  }

  async completeUpload(
    ctx: AuthenticatedContext,
    companyId: string,
    sessionId: string,
    input: CompleteUploadInput,
    meta: RequestMeta,
  ) {
    const run = async () => {
      const result = await this.completeUploadInner(ctx, companyId, sessionId, input, meta);
      this.invalidateDocumentsCache(ctx.tenantId, companyId);
      return result;
    };
    if (this.resilience) {
      return this.resilience.withHeavyOperationSlot(ctx.tenantId, run);
    }
    return run();
  }

  private async completeUploadInner(
    ctx: AuthenticatedContext,
    companyId: string,
    sessionId: string,
    input: CompleteUploadInput,
    meta: RequestMeta,
  ) {
    const company = await this.ensureActiveCompany(ctx.tenantId, companyId);
    const session = await this.docStore.findUploadSessionByIdInTenant(
      ctx.tenantId,
      companyId,
      sessionId,
    );
    if (!session) {
      throw new NotFoundException({
        code: 'UPLOAD_SESSION_NOT_FOUND',
        message: 'Yükleme oturumu bulunamadı.',
      });
    }
    if (session.userId !== ctx.userId && ctx.tenantRole !== 'TENANT_ADMIN') {
      throw new ForbiddenException({
        code: 'UPLOAD_SESSION_OWNER_MISMATCH',
        message: 'Başka bir kullanıcıya ait yükleme oturumu tamamlanamaz.',
      });
    }

    // İdempotent tekrar tamamlama: önceden tamamlandıysa mevcut belgeyi dön
    if (session.status === 'COMPLETED' && session.documentId) {
      const existingDoc = await this.docStore.findDocumentByIdInTenant(
        ctx.tenantId,
        companyId,
        session.documentId,
      );
      if (existingDoc) {
        const children = await this.docStore.listChildDocuments(
          ctx.tenantId,
          companyId,
          existingDoc.id,
        );
        return {
          idempotentReplay: true,
          document: this.serializeDocument(existingDoc),
          childDocuments: children.map((c) => this.serializeDocument(c)),
          enqueued: false,
          deduplicated: existingDoc.status === 'DUPLICATE_SKIPPED',
          rejectedEntries: [],
        };
      }
    }

    if (session.status === 'ABORTED' || session.status === 'EXPIRED') {
      throw new ConflictException({
        code: 'UPLOAD_SESSION_CLOSED',
        message: `Yükleme oturumu kapalı (${session.status}).`,
      });
    }

    if (session.expiresAt.getTime() <= this.config.now().getTime()) {
      await this.expireSession(session, meta);
      throw new ConflictException({
        code: 'UPLOAD_SESSION_EXPIRED',
        message: 'Yükleme oturumu süresi doldu.',
      });
    }

    // Multipart ise parçaları birleştir
    if (session.uploadMode === 'MULTIPART_PRESIGNED' && session.multipartUploadId) {
      const parts = input.parts ?? [];
      if (parts.length !== session.totalParts) {
        throw new BadRequestException({
          code: 'MULTIPART_INCOMPLETE',
          message: `Tüm parçalar yüklenmedi (${parts.length}/${session.totalParts}).`,
        });
      }
      try {
        await this.storage.completeMultipartUpload({
          bucket: session.storageBucket,
          objectKey: session.storageObjectKey,
          uploadId: session.multipartUploadId,
          parts,
        });
      } catch (err) {
        throw new BadRequestException({
          code: 'MULTIPART_COMPLETE_FAILED',
          message: err instanceof Error ? err.message : 'Çok parçalı yükleme birleştirilemedi.',
        });
      }
    }

    // Önce HEAD ile gerçek nesne boyutunu doğrula (belleğe okumadan OOM / boyut baypas koruması)
    const head = await this.storage.headObject(session.storageBucket, session.storageObjectKey);
    if (!head) {
      throw new BadRequestException({
        code: 'UPLOAD_OBJECT_MISSING',
        message: 'Nesne depolamada yüklenmiş dosya bulunamadı. Yüklemeyi tamamlayın.',
      });
    }
    if (head.sizeBytes !== session.declaredSizeBytes) {
      await this.storage.deleteObject(session.storageBucket, session.storageObjectKey);
      throw new BadRequestException({
        code: 'UPLOAD_SIZE_MISMATCH',
        message: `Yüklenen dosya boyutu (${head.sizeBytes}) beyan edilen boyutla (${session.declaredSizeBytes}) uyuşmuyor.`,
      });
    }

    // Sunucu tarafı doğrulama: karantina/staging bucket'taki gerçek baytları oku
    const stored = await this.storage.getObjectBuffer(
      session.storageBucket,
      session.storageObjectKey,
    );
    if (!stored) {
      throw new BadRequestException({
        code: 'UPLOAD_OBJECT_MISSING',
        message: 'Nesne depolamada yüklenmiş dosya bulunamadı. Yüklemeyi tamamlayın.',
      });
    }

    // Boyut ve SHA-256 bütünlük doğrulaması
    const actualSize = stored.body.length;
    const actualSha256 = sha256Hex(stored.body);
    if (actualSize !== session.declaredSizeBytes) {
      await this.storage.deleteObject(session.storageBucket, session.storageObjectKey);
      throw new BadRequestException({
        code: 'UPLOAD_SIZE_MISMATCH',
        message: `Yüklenen dosya boyutu (${actualSize}) beyan edilen boyutla (${session.declaredSizeBytes}) uyuşmuyor.`,
      });
    }
    if (actualSha256 !== session.expectedSha256) {
      await this.storage.deleteObject(session.storageBucket, session.storageObjectKey);
      throw new BadRequestException({
        code: 'UPLOAD_CHECKSUM_MISMATCH',
        message: 'Yüklenen dosyanın SHA-256 özeti beyan edilen değerle uyuşmuyor.',
      });
    }

    const now = this.config.now();
    const defaultRetentionUntil =
      company.retentionUntil && company.retentionUntil.getTime() > now.getTime()
        ? company.retentionUntil
        : addYears(now, this.config.defaultRetentionYears);

    // 1) Antivirüs / Malware taraması (fail-closed)
    const scanResult = await this.malwareScanner.scanBuffer(stored.body, {
      correlationId: meta.correlationId,
    });
    if (scanResult.status === 'INFECTED' || scanResult.status === 'ERROR') {
      const quarantined = await this.recordQuarantinedDocument({
        ctx,
        companyId,
        session,
        actualSize,
        actualSha256,
        detectedMime: detectMagicMime(stored.body),
        storageVersionId: stored.metadata.versionId,
        malwareScanStatus: scanResult.status,
        malwareScanEngine: scanResult.engine,
        malwareSignature: scanResult.signature,
        quarantineReason:
          scanResult.status === 'INFECTED'
            ? `MALWARE_DETECTED:${scanResult.signature ?? 'UNKNOWN'}`
            : `MALWARE_SCANNER_FAIL_CLOSED:${scanResult.detail ?? 'ERROR'}`,
        retentionUntil: defaultRetentionUntil,
        companyLegalHold: company.legalHold,
        meta,
      });

      return {
        idempotentReplay: false,
        document: this.serializeDocument(quarantined),
        childDocuments: [],
        enqueued: false,
        deduplicated: false,
        rejectedEntries: [],
      };
    }

    // 2) Magic byte & MIME tutarlılık doğrulaması
    const detectedMime = detectMagicMime(stored.body);
    const mimeMatch = this.isDetectedMimeConsistent(session.declaredExtension, detectedMime);
    if (!detectedMime || !mimeMatch) {
      const quarantined = await this.recordQuarantinedDocument({
        ctx,
        companyId,
        session,
        actualSize,
        actualSha256,
        detectedMime,
        storageVersionId: stored.metadata.versionId,
        malwareScanStatus: 'CLEAN',
        malwareScanEngine: scanResult.engine,
        malwareSignature: null,
        quarantineReason: 'MAGIC_BYTE_MIME_MISMATCH',
        retentionUntil: defaultRetentionUntil,
        companyLegalHold: company.legalHold,
        meta,
      });

      return {
        idempotentReplay: false,
        document: this.serializeDocument(quarantined),
        childDocuments: [],
        enqueued: false,
        deduplicated: false,
        rejectedEntries: [],
      };
    }

    // 3) Tür bazlı yapısal güvenlik denetimi (XXE, PDF aktif içerik, piksel/ZIP-bomb, polyglot)
    let pageCount: number | null = null;
    if (detectedMime === 'application/xml') {
      const xmlCheck = inspectXmlSafety(stored.body);
      if (!xmlCheck.safe) {
        const quarantined = await this.recordQuarantinedDocument({
          ctx,
          companyId,
          session,
          actualSize,
          actualSha256,
          detectedMime,
          storageVersionId: stored.metadata.versionId,
          malwareScanStatus: 'CLEAN',
          malwareScanEngine: scanResult.engine,
          malwareSignature: null,
          quarantineReason: xmlCheck.reasonCode ?? 'XML_SECURITY_VIOLATION',
          retentionUntil: defaultRetentionUntil,
          companyLegalHold: company.legalHold,
          meta,
        });
        return {
          idempotentReplay: false,
          document: this.serializeDocument(quarantined),
          childDocuments: [],
          enqueued: false,
          deduplicated: false,
          rejectedEntries: [],
        };
      }
    } else if (detectedMime === 'application/pdf') {
      const pdfCheck = inspectPdfSafety(stored.body, { isMultiDocPdf: session.isMultiDocPdf });
      if (!pdfCheck.safe) {
        if (pdfCheck.reasonCode === 'PDF_PAGE_LIMIT_EXCEEDED') {
          await this.storage.deleteObject(session.storageBucket, session.storageObjectKey);
          await this.docStore.updateUploadSessionInTenant(ctx.tenantId, companyId, session.id, {
            status: 'ABORTED',
            updatedAt: now,
          });
          throw new BadRequestException({
            code: 'PDF_PAGE_LIMIT_EXCEEDED',
            message: pdfCheck.detail ?? 'PDF sayfa limiti aşıldı.',
          });
        }
        const quarantined = await this.recordQuarantinedDocument({
          ctx,
          companyId,
          session,
          actualSize,
          actualSha256,
          detectedMime,
          storageVersionId: stored.metadata.versionId,
          malwareScanStatus: 'CLEAN',
          malwareScanEngine: scanResult.engine,
          malwareSignature: null,
          quarantineReason: pdfCheck.reasonCode ?? 'PDF_SECURITY_VIOLATION',
          retentionUntil: defaultRetentionUntil,
          companyLegalHold: company.legalHold,
          meta,
        });
        return {
          idempotentReplay: false,
          document: this.serializeDocument(quarantined),
          childDocuments: [],
          enqueued: false,
          deduplicated: false,
          rejectedEntries: [],
        };
      }
      pageCount = pdfCheck.pageCount;

      // Çok belgeli PDF yüklemede bölme aralıkları verildiyse ön doğrula
      if (input.splitRanges && input.splitRanges.length > 0) {
        const rangeCheck = validatePdfSplitRanges(pageCount, input.splitRanges);
        if (!rangeCheck.ok) {
          throw new BadRequestException({
            code: rangeCheck.code,
            message: rangeCheck.message,
          });
        }
      }
    } else if (detectedMime.startsWith('image/')) {
      const imgCheck = inspectImageSafety(stored.body, detectedMime);
      if (!imgCheck.safe) {
        const quarantined = await this.recordQuarantinedDocument({
          ctx,
          companyId,
          session,
          actualSize,
          actualSha256,
          detectedMime,
          storageVersionId: stored.metadata.versionId,
          malwareScanStatus: 'CLEAN',
          malwareScanEngine: scanResult.engine,
          malwareSignature: null,
          quarantineReason: imgCheck.reasonCode ?? 'IMAGE_SECURITY_VIOLATION',
          retentionUntil: defaultRetentionUntil,
          companyLegalHold: company.legalHold,
          meta,
        });
        return {
          idempotentReplay: false,
          document: this.serializeDocument(quarantined),
          childDocuments: [],
          enqueued: false,
          deduplicated: false,
          rejectedEntries: [],
        };
      }
    } else if (detectedMime === 'application/zip') {
      return this.completeZipBatchUpload({
        ctx,
        companyId,
        session,
        body: stored.body,
        actualSize,
        actualSha256,
        storageVersionId: stored.metadata.versionId,
        scanEngine: scanResult.engine,
        retentionUntil: defaultRetentionUntil,
        companyLegalHold: company.legalHold,
        meta,
      });
    }

    // 4) OCR/AI öncesi firma kapsamlı SHA-256 mükerrer tespiti ($0 ek maliyet)
    const duplicate = await this.docStore.findActiveCleanDocumentBySha256(
      ctx.tenantId,
      companyId,
      actualSha256,
    );
    if (duplicate) {
      // Yedek/staging kopyayı sil; orijinal temiz belgeye referans ver
      await this.storage.deleteObject(session.storageBucket, session.storageObjectKey);
      const dupDocId = randomUUID();
      const dupDoc: DocumentRecord = {
        id: dupDocId,
        tenantId: ctx.tenantId,
        companyId,
        uploadedByUserId: ctx.userId,
        parentDocumentId: null,
        documentType: this.inferDocumentType(session.declaredExtension, session.isMultiDocPdf),
        status: 'DUPLICATE_SKIPPED',
        sourceChannel: 'web_upload',
        originalFileNameSafe: session.declaredFileName,
        extension: session.declaredExtension,
        declaredMimeType: session.declaredMimeType,
        detectedMimeType: detectedMime,
        sizeBytes: actualSize,
        sha256: actualSha256,
        pageCount,
        pageRangeStart: null,
        pageRangeEnd: null,
        storageBucket: duplicate.storageBucket,
        storageObjectKey: duplicate.storageObjectKey,
        storageVersionId: duplicate.storageVersionId,
        malwareScanStatus: 'CLEAN',
        malwareScanEngine: scanResult.engine,
        malwareSignature: null,
        quarantineReason: null,
        deduplicatedFromDocumentId: duplicate.id,
        idempotencyKey: session.idempotencyKey,
        retentionUntil: defaultRetentionUntil,
        legalHold: company.legalHold,
        backupVerifiedAt: null,
        deletedAt: null,
        purgedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      await this.docStore.createDocument(dupDoc);
      await this.docStore.updateUploadSessionInTenant(ctx.tenantId, companyId, session.id, {
        status: 'COMPLETED',
        documentId: dupDoc.id,
        completedAt: now,
        updatedAt: now,
      });
      await this.audit.record({
        tenantId: ctx.tenantId,
        companyId,
        actorUserId: ctx.userId,
        actorRole: ctx.tenantRole,
        action: 'document.upload.duplicate_skipped',
        resourceType: 'document',
        resourceId: dupDoc.id,
        outcome: 'success',
        correlationId: meta.correlationId,
        metadata: { deduplicatedFromDocumentId: duplicate.id },
      });

      return {
        idempotentReplay: false,
        document: this.serializeDocument(dupDoc),
        childDocuments: [],
        enqueued: false,
        deduplicated: true,
        rejectedEntries: [],
      };
    }

    // 5) Temiz belgeyi private ledgera-documents bucket'ına tahmin edilemez UUID anahtarla terfi ettir
    const documentId = randomUUID();
    const cleanKey = this.buildUnpredictableObjectKey(ctx.tenantId, companyId, documentId);
    const promoted = await this.storage.copyObject({
      sourceBucket: session.storageBucket,
      sourceKey: session.storageObjectKey,
      destBucket: this.config.documentsBucket,
      destKey: cleanKey,
      contentType: detectedMime,
    });
    await this.storage.deleteObject(session.storageBucket, session.storageObjectKey);

    const hasSplits = Boolean(
      detectedMime === 'application/pdf' && input.splitRanges && input.splitRanges.length > 0,
    );

    const docRecord: DocumentRecord = {
      id: documentId,
      tenantId: ctx.tenantId,
      companyId,
      uploadedByUserId: ctx.userId,
      parentDocumentId: null,
      documentType: this.inferDocumentType(session.declaredExtension, session.isMultiDocPdf),
      status: hasSplits ? 'SPLIT_PARENT' : 'READY_FOR_PROCESSING',
      sourceChannel: 'web_upload',
      originalFileNameSafe: session.declaredFileName,
      extension: session.declaredExtension,
      declaredMimeType: session.declaredMimeType,
      detectedMimeType: detectedMime,
      sizeBytes: actualSize,
      sha256: actualSha256,
      pageCount,
      pageRangeStart: null,
      pageRangeEnd: null,
      storageBucket: this.config.documentsBucket,
      storageObjectKey: cleanKey,
      storageVersionId: promoted.versionId,
      malwareScanStatus: 'CLEAN',
      malwareScanEngine: scanResult.engine,
      malwareSignature: null,
      quarantineReason: null,
      deduplicatedFromDocumentId: null,
      idempotencyKey: session.idempotencyKey,
      retentionUntil: defaultRetentionUntil,
      legalHold: company.legalHold,
      backupVerifiedAt: null,
      deletedAt: null,
      purgedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    await this.docStore.createDocument(docRecord);
    await this.docStore.appendLifecycleEvent({
      id: randomUUID(),
      tenantId: ctx.tenantId,
      companyId,
      documentId: docRecord.id,
      actorUserId: ctx.userId,
      eventType: 'RETENTION_SET',
      reason: 'VUK_TTK_DEFAULT_RETENTION',
      metadata: {
        retentionUntil: defaultRetentionUntil.toISOString(),
        legalHold: company.legalHold,
      },
      correlationId: meta.correlationId,
      createdAt: now,
    });

    await this.docStore.updateUploadSessionInTenant(ctx.tenantId, companyId, session.id, {
      status: 'COMPLETED',
      documentId: docRecord.id,
      completedAt: now,
      updatedAt: now,
    });

    const childDocuments: DocumentRecord[] = [];
    let enqueued = false;

    if (hasSplits && input.splitRanges) {
      const splitChildren = await this.createPdfSplitChildren(
        ctx,
        docRecord,
        input.splitRanges,
        meta,
      );
      childDocuments.push(...splitChildren);
      enqueued = splitChildren.length > 0;
    } else {
      await this.enqueueDocumentParse(ctx, docRecord, meta);
      enqueued = true;
    }

    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'document.upload.completed',
      resourceType: 'document',
      resourceId: docRecord.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      metadata: {
        documentType: docRecord.documentType,
        status: docRecord.status,
        childCount: childDocuments.length,
      },
    });

    return {
      idempotentReplay: false,
      document: this.serializeDocument(docRecord),
      childDocuments: childDocuments.map((c) => this.serializeDocument(c)),
      enqueued,
      deduplicated: false,
      rejectedEntries: [],
    };
  }

  private async completeZipBatchUpload(params: {
    ctx: AuthenticatedContext;
    companyId: string;
    session: UploadSessionRecord;
    body: Buffer;
    actualSize: number;
    actualSha256: string;
    storageVersionId: string;
    scanEngine: string;
    retentionUntil: Date;
    companyLegalHold: boolean;
    meta: RequestMeta;
  }) {
    const zipResult = inspectAndExtractZipXmlBatch(params.body);
    if (!zipResult.safe) {
      const quarantined = await this.recordQuarantinedDocument({
        ctx: params.ctx,
        companyId: params.companyId,
        session: params.session,
        actualSize: params.actualSize,
        actualSha256: params.actualSha256,
        detectedMime: 'application/zip',
        storageVersionId: params.storageVersionId,
        malwareScanStatus: 'CLEAN',
        malwareScanEngine: params.scanEngine,
        malwareSignature: null,
        quarantineReason: zipResult.fatalReasonCode ?? 'ZIP_SECURITY_VIOLATION',
        retentionUntil: params.retentionUntil,
        companyLegalHold: params.companyLegalHold,
        meta: params.meta,
      });
      return {
        idempotentReplay: false,
        document: this.serializeDocument(quarantined),
        childDocuments: [],
        enqueued: false,
        deduplicated: false,
        rejectedEntries: zipResult.rejectedEntries,
      };
    }

    const now = this.config.now();
    const parentId = randomUUID();
    const parentKey = this.buildUnpredictableObjectKey(
      params.ctx.tenantId,
      params.companyId,
      parentId,
    );
    const promotedParent = await this.storage.copyObject({
      sourceBucket: params.session.storageBucket,
      sourceKey: params.session.storageObjectKey,
      destBucket: this.config.documentsBucket,
      destKey: parentKey,
      contentType: 'application/zip',
    });
    await this.storage.deleteObject(params.session.storageBucket, params.session.storageObjectKey);

    const parentDoc: DocumentRecord = {
      id: parentId,
      tenantId: params.ctx.tenantId,
      companyId: params.companyId,
      uploadedByUserId: params.ctx.userId,
      parentDocumentId: null,
      documentType: 'ZIP_XML_BATCH',
      status: 'SPLIT_PARENT',
      sourceChannel: 'zip_batch_upload',
      originalFileNameSafe: params.session.declaredFileName,
      extension: '.zip',
      declaredMimeType: 'application/zip',
      detectedMimeType: 'application/zip',
      sizeBytes: params.actualSize,
      sha256: params.actualSha256,
      pageCount: zipResult.validXmlEntries.length,
      pageRangeStart: null,
      pageRangeEnd: null,
      storageBucket: this.config.documentsBucket,
      storageObjectKey: parentKey,
      storageVersionId: promotedParent.versionId,
      malwareScanStatus: 'CLEAN',
      malwareScanEngine: params.scanEngine,
      malwareSignature: null,
      quarantineReason: null,
      deduplicatedFromDocumentId: null,
      idempotencyKey: params.session.idempotencyKey,
      retentionUntil: params.retentionUntil,
      legalHold: params.companyLegalHold,
      backupVerifiedAt: null,
      deletedAt: null,
      purgedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    await this.docStore.createDocument(parentDoc);

    const children: DocumentRecord[] = [];
    let enqueuedAny = false;

    for (const entry of zipResult.validXmlEntries) {
      const scanChild = await this.malwareScanner.scanBuffer(entry.body, {
        correlationId: params.meta.correlationId,
      });
      if (scanChild.status !== 'CLEAN') {
        zipResult.rejectedEntries.push({
          entryName: entry.safeFileName,
          reasonCode: `MALWARE_${scanChild.status}`,
        });
        continue;
      }

      const existingDup = await this.docStore.findActiveCleanDocumentBySha256(
        params.ctx.tenantId,
        params.companyId,
        entry.sha256,
      );
      const childId = randomUUID();
      if (existingDup) {
        const dupChild: DocumentRecord = {
          id: childId,
          tenantId: params.ctx.tenantId,
          companyId: params.companyId,
          uploadedByUserId: params.ctx.userId,
          parentDocumentId: parentId,
          documentType: 'UBL_TR_XML',
          status: 'DUPLICATE_SKIPPED',
          sourceChannel: 'zip_batch_upload',
          originalFileNameSafe: entry.safeFileName,
          extension: '.xml',
          declaredMimeType: 'application/xml',
          detectedMimeType: 'application/xml',
          sizeBytes: entry.sizeBytes,
          sha256: entry.sha256,
          pageCount: 1,
          pageRangeStart: null,
          pageRangeEnd: null,
          storageBucket: existingDup.storageBucket,
          storageObjectKey: existingDup.storageObjectKey,
          storageVersionId: existingDup.storageVersionId,
          malwareScanStatus: 'CLEAN',
          malwareScanEngine: scanChild.engine,
          malwareSignature: null,
          quarantineReason: null,
          deduplicatedFromDocumentId: existingDup.id,
          idempotencyKey: null,
          retentionUntil: params.retentionUntil,
          legalHold: params.companyLegalHold,
          backupVerifiedAt: null,
          deletedAt: null,
          purgedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        await this.docStore.createDocument(dupChild);
        children.push(dupChild);
        continue;
      }

      const childKey = this.buildUnpredictableObjectKey(
        params.ctx.tenantId,
        params.companyId,
        childId,
      );
      const storedChild = await this.storage.putObjectDirect({
        bucket: this.config.documentsBucket,
        objectKey: childKey,
        body: entry.body,
        contentType: 'application/xml',
      });

      const childDoc: DocumentRecord = {
        id: childId,
        tenantId: params.ctx.tenantId,
        companyId: params.companyId,
        uploadedByUserId: params.ctx.userId,
        parentDocumentId: parentId,
        documentType: 'UBL_TR_XML',
        status: 'READY_FOR_PROCESSING',
        sourceChannel: 'zip_batch_upload',
        originalFileNameSafe: entry.safeFileName,
        extension: '.xml',
        declaredMimeType: 'application/xml',
        detectedMimeType: 'application/xml',
        sizeBytes: entry.sizeBytes,
        sha256: entry.sha256,
        pageCount: 1,
        pageRangeStart: null,
        pageRangeEnd: null,
        storageBucket: this.config.documentsBucket,
        storageObjectKey: childKey,
        storageVersionId: storedChild.versionId,
        malwareScanStatus: 'CLEAN',
        malwareScanEngine: scanChild.engine,
        malwareSignature: null,
        quarantineReason: null,
        deduplicatedFromDocumentId: null,
        idempotencyKey: null,
        retentionUntil: params.retentionUntil,
        legalHold: params.companyLegalHold,
        backupVerifiedAt: null,
        deletedAt: null,
        purgedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      await this.docStore.createDocument(childDoc);
      await this.enqueueDocumentParse(params.ctx, childDoc, params.meta);
      enqueuedAny = true;
      children.push(childDoc);
    }

    await this.docStore.updateUploadSessionInTenant(
      params.ctx.tenantId,
      params.companyId,
      params.session.id,
      {
        status: 'COMPLETED',
        documentId: parentId,
        completedAt: now,
        updatedAt: now,
      },
    );

    return {
      idempotentReplay: false,
      document: this.serializeDocument(parentDoc),
      childDocuments: children.map((c) => this.serializeDocument(c)),
      enqueued: enqueuedAny,
      deduplicated: false,
      rejectedEntries: zipResult.rejectedEntries,
    };
  }

  async splitMultiDocPdf(
    ctx: AuthenticatedContext,
    companyId: string,
    documentId: string,
    splitRanges: ReadonlyArray<PdfSplitRange>,
    meta: RequestMeta,
  ) {
    const parent = await this.docStore.findDocumentByIdInTenant(
      ctx.tenantId,
      companyId,
      documentId,
    );
    if (!parent || parent.deletedAt !== null) {
      throw new NotFoundException({ code: 'DOCUMENT_NOT_FOUND', message: 'Belge bulunamadı.' });
    }
    if (parent.status === 'QUARANTINED') {
      throw new ForbiddenException({
        code: 'QUARANTINED_DOCUMENT_BLOCKED',
        message: 'Karantinadaki belge bölünemez.',
      });
    }
    if (parent.detectedMimeType !== 'application/pdf' || !parent.pageCount) {
      throw new BadRequestException({
        code: 'DOCUMENT_NOT_SPLITTABLE_PDF',
        message: 'Yalnızca geçerli PDF belgeleri bölünebilir.',
      });
    }
    const existingChildren = await this.docStore.listChildDocuments(
      ctx.tenantId,
      companyId,
      parent.id,
    );
    if (existingChildren.length > 0) {
      throw new ConflictException({
        code: 'DOCUMENT_ALREADY_SPLIT',
        message: 'Bu çok belgeli PDF zaten alt belgelere bölünmüş.',
      });
    }

    const check = validatePdfSplitRanges(parent.pageCount, splitRanges);
    if (!check.ok) {
      throw new BadRequestException({ code: check.code, message: check.message });
    }

    await this.docStore.updateDocumentInTenant(ctx.tenantId, companyId, parent.id, {
      status: 'SPLIT_PARENT',
      documentType: 'MULTI_DOC_PDF',
      updatedAt: this.config.now(),
    });

    const children = await this.createPdfSplitChildren(ctx, parent, splitRanges, meta);
    return {
      parentDocumentId: parent.id,
      childDocuments: children.map((c) => this.serializeDocument(c)),
    };
  }

  private async createPdfSplitChildren(
    ctx: AuthenticatedContext,
    parent: DocumentRecord,
    splitRanges: ReadonlyArray<PdfSplitRange>,
    meta: RequestMeta,
  ): Promise<DocumentRecord[]> {
    const now = this.config.now();
    const children: DocumentRecord[] = [];
    for (let idx = 0; idx < splitRanges.length; idx += 1) {
      const range = splitRanges[idx]!;
      const childId = randomUUID();
      const childDoc: DocumentRecord = {
        id: childId,
        tenantId: parent.tenantId,
        companyId: parent.companyId,
        uploadedByUserId: ctx.userId,
        parentDocumentId: parent.id,
        documentType: 'PDF_INVOICE',
        status: 'READY_FOR_PROCESSING',
        sourceChannel: 'multi_doc_pdf_split',
        originalFileNameSafe: `${parent.originalFileNameSafe.replace(/\.pdf$/i, '')}_p${range.startPage}-${range.endPage}.pdf`,
        extension: '.pdf',
        declaredMimeType: 'application/pdf',
        detectedMimeType: 'application/pdf',
        sizeBytes: parent.sizeBytes,
        sha256: createHash('sha256')
          .update(`${parent.sha256}:${range.startPage}-${range.endPage}`)
          .digest('hex'),
        pageCount: range.endPage - range.startPage + 1,
        pageRangeStart: range.startPage,
        pageRangeEnd: range.endPage,
        storageBucket: parent.storageBucket,
        storageObjectKey: parent.storageObjectKey,
        storageVersionId: parent.storageVersionId,
        malwareScanStatus: 'CLEAN',
        malwareScanEngine: parent.malwareScanEngine,
        malwareSignature: null,
        quarantineReason: null,
        deduplicatedFromDocumentId: null,
        idempotencyKey: null,
        retentionUntil: parent.retentionUntil,
        legalHold: parent.legalHold,
        backupVerifiedAt: null,
        deletedAt: null,
        purgedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      await this.docStore.createDocument(childDoc);
      await this.enqueueDocumentParse(ctx, childDoc, meta);
      children.push(childDoc);
    }
    return children;
  }

  private async recordQuarantinedDocument(params: {
    ctx: AuthenticatedContext;
    companyId: string;
    session: UploadSessionRecord;
    actualSize: number;
    actualSha256: string;
    detectedMime: string | null;
    storageVersionId: string;
    malwareScanStatus: 'CLEAN' | 'INFECTED' | 'ERROR';
    malwareScanEngine: string;
    malwareSignature: string | null;
    quarantineReason: string;
    retentionUntil: Date;
    companyLegalHold: boolean;
    meta: RequestMeta;
  }): Promise<DocumentRecord> {
    const now = this.config.now();
    const docId = randomUUID();
    const record: DocumentRecord = {
      id: docId,
      tenantId: params.ctx.tenantId,
      companyId: params.companyId,
      uploadedByUserId: params.ctx.userId,
      parentDocumentId: null,
      documentType: this.inferDocumentType(
        params.session.declaredExtension,
        params.session.isMultiDocPdf,
      ),
      status: 'QUARANTINED',
      sourceChannel: 'web_upload',
      originalFileNameSafe: params.session.declaredFileName,
      extension: params.session.declaredExtension,
      declaredMimeType: params.session.declaredMimeType,
      detectedMimeType: params.detectedMime,
      sizeBytes: params.actualSize,
      sha256: params.actualSha256,
      pageCount: null,
      pageRangeStart: null,
      pageRangeEnd: null,
      storageBucket: this.config.quarantineBucket,
      storageObjectKey: params.session.storageObjectKey,
      storageVersionId: params.storageVersionId,
      malwareScanStatus: params.malwareScanStatus,
      malwareScanEngine: params.malwareScanEngine,
      malwareSignature: params.malwareSignature,
      quarantineReason: params.quarantineReason,
      deduplicatedFromDocumentId: null,
      idempotencyKey: params.session.idempotencyKey,
      retentionUntil: params.retentionUntil,
      legalHold: params.companyLegalHold,
      backupVerifiedAt: null,
      deletedAt: null,
      purgedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    await this.docStore.createDocument(record);
    await this.docStore.appendLifecycleEvent({
      id: randomUUID(),
      tenantId: params.ctx.tenantId,
      companyId: params.companyId,
      documentId: docId,
      actorUserId: params.ctx.userId,
      eventType: 'QUARANTINED',
      reason: params.quarantineReason,
      metadata: {
        malwareScanStatus: params.malwareScanStatus,
        malwareSignature: params.malwareSignature,
      },
      correlationId: params.meta.correlationId,
      createdAt: now,
    });
    await this.docStore.updateUploadSessionInTenant(
      params.ctx.tenantId,
      params.companyId,
      params.session.id,
      {
        status: 'COMPLETED',
        documentId: docId,
        completedAt: now,
        updatedAt: now,
      },
    );
    await this.audit.record({
      tenantId: params.ctx.tenantId,
      companyId: params.companyId,
      actorUserId: params.ctx.userId,
      actorRole: params.ctx.tenantRole,
      action: 'document.quarantined',
      resourceType: 'document',
      resourceId: docId,
      outcome: 'denied',
      reasonCode: params.quarantineReason,
      correlationId: params.meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(params.meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(params.meta.userAgent),
      metadata: {
        malwareScanStatus: params.malwareScanStatus,
        quarantineReason: params.quarantineReason,
      },
    });
    return record;
  }

  private async enqueueDocumentParse(
    ctx: AuthenticatedContext,
    doc: DocumentRecord,
    meta: RequestMeta,
  ): Promise<void> {
    if (!doc.detectedMimeType || doc.detectedMimeType === 'application/zip') {
      return;
    }
    await this.queue.enqueue({
      schemaVersion: EVENT_SCHEMA_VERSION,
      messageId: randomUUID(),
      eventType: 'document.parse.requested.v1',
      occurredAt: this.config.now().toISOString(),
      correlationId: meta.correlationId,
      idempotencyKey: `doc:${doc.tenantId}:${doc.companyId}:${doc.id}:parse:v1`,
      tenantId: doc.tenantId,
      companyId: doc.companyId,
      actorUserId: ctx.userId,
      payload: {
        documentId: doc.id,
        storageBucket: doc.storageBucket,
        storageObjectKey: doc.storageObjectKey,
        sha256: doc.sha256,
        mimeType: doc.detectedMimeType,
        ...(doc.pageRangeStart
          ? { pageRangeStart: doc.pageRangeStart, pageRangeEnd: doc.pageRangeEnd }
          : {}),
      },
    });
  }

  async listDocuments(
    ctx: AuthenticatedContext,
    companyId: string,
    options?: { includeQuarantined?: boolean },
  ) {
    const page = await this.listDocumentsPage(ctx, companyId, {
      includeQuarantined: options?.includeQuarantined,
      limit: 100,
    });
    return page.documents;
  }

  async listDocumentsPage(
    ctx: AuthenticatedContext,
    companyId: string,
    options?: {
      includeQuarantined?: boolean;
      status?: DocumentStatus;
      documentType?: DocumentType;
      search?: string;
      dateFrom?: string;
      dateTo?: string;
      cursor?: string;
      limit?: number | string;
    },
  ): Promise<{
    documents: ReturnType<DocumentIngestionService['serializeDocument']>[];
    meta: CursorPageMeta;
  }> {
    this.resilience?.consumeTenantApiRateLimit(ctx.tenantId);
    const company = await this.identityStore.findCompanyInTenant(ctx.tenantId, companyId);
    if (!company) {
      throw new NotFoundException({ code: 'COMPANY_NOT_FOUND', message: 'Firma bulunamadı.' });
    }
    const allowQuarantined =
      Boolean(options?.includeQuarantined) && ctx.tenantRole === 'TENANT_ADMIN';

    const cacheKeyHash = createHash('sha256')
      .update(
        JSON.stringify({
          q: allowQuarantined,
          s: options?.status ?? null,
          t: options?.documentType ?? null,
          k: options?.search ?? null,
          df: options?.dateFrom ?? null,
          dt: options?.dateTo ?? null,
          c: options?.cursor ?? null,
          l: options?.limit ?? null,
        }),
      )
      .digest('hex')
      .slice(0, 32);

    const cached = this.cache?.get<{
      documents: ReturnType<DocumentIngestionService['serializeDocument']>[];
      meta: CursorPageMeta;
    }>({
      tenantId: ctx.tenantId,
      companyId,
      namespace: 'documents',
      key: `list:${cacheKeyHash}`,
    });
    if (cached) {
      return cached;
    }

    let docs = await this.docStore.listDocumentsInCompany(ctx.tenantId, companyId, {
      includeQuarantined: allowQuarantined,
    });

    if (options?.status) {
      docs = docs.filter((d) => d.status === options.status);
    }
    if (options?.documentType) {
      docs = docs.filter((d) => d.documentType === options.documentType);
    }
    if (options?.dateFrom) {
      const fromMs = Date.parse(options.dateFrom);
      if (!Number.isNaN(fromMs)) {
        docs = docs.filter((d) => d.createdAt.getTime() >= fromMs);
      }
    }
    if (options?.dateTo) {
      const toMs = Date.parse(options.dateTo);
      if (!Number.isNaN(toMs)) {
        docs = docs.filter((d) => d.createdAt.getTime() <= toMs);
      }
    }
    if (options?.search) {
      const needle = options.search.toLowerCase();
      docs = docs.filter(
        (d) =>
          d.originalFileNameSafe.toLowerCase().includes(needle) ||
          d.sha256.toLowerCase().includes(needle) ||
          d.id.toLowerCase().includes(needle),
      );
    }

    const paged = applyKeysetPagination(docs, {
      scope: { tenantId: ctx.tenantId, companyId, resource: 'documents' },
      limit: options?.limit,
      cursor: options?.cursor,
      getCreatedAtIso: (d) => d.createdAt.toISOString(),
      getId: (d) => d.id,
    });

    const response = {
      documents: paged.items.map((d) => this.serializeDocument(d)),
      meta: paged.meta,
    };

    this.cache?.set(
      {
        tenantId: ctx.tenantId,
        companyId,
        namespace: 'documents',
        key: `list:${cacheKeyHash}`,
      },
      response,
      15_000,
    );

    return response;
  }

  async getDocumentDetail(ctx: AuthenticatedContext, companyId: string, documentId: string) {
    const doc = await this.docStore.findDocumentByIdInTenant(ctx.tenantId, companyId, documentId);
    if (!doc || doc.deletedAt !== null) {
      throw new NotFoundException({ code: 'DOCUMENT_NOT_FOUND', message: 'Belge bulunamadı.' });
    }
    const children = await this.docStore.listChildDocuments(ctx.tenantId, companyId, doc.id);
    const lifecycleEvents = await this.docStore.listLifecycleEvents(
      ctx.tenantId,
      companyId,
      doc.id,
    );
    return {
      document: this.serializeDocument(doc),
      childDocuments: children.map((c) => this.serializeDocument(c)),
      lifecycleEvents: lifecycleEvents.map((e) => ({
        id: e.id,
        eventType: e.eventType,
        reason: e.reason,
        metadata: e.metadata,
        createdAt: e.createdAt.toISOString(),
      })),
    };
  }

  async prepareControlledDownload(
    ctx: AuthenticatedContext,
    companyId: string,
    documentId: string,
    meta: RequestMeta,
  ) {
    const rate = this.rateLimit.consume(
      `file_access:user:${ctx.userId}`,
      AUTH_RATE_LIMITS.fileAccessUser,
    );
    if (!rate.allowed) {
      throw new HttpException(
        {
          code: 'FILE_ACCESS_RATE_LIMITED',
          message: 'Çok fazla indirme isteği. Lütfen bekleyin.',
          retryAfterSeconds: rate.retryAfterSeconds,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const doc = await this.docStore.findDocumentByIdInTenant(ctx.tenantId, companyId, documentId);
    if (!doc || doc.deletedAt !== null || doc.purgedAt !== null) {
      throw new NotFoundException({ code: 'DOCUMENT_NOT_FOUND', message: 'Belge bulunamadı.' });
    }
    if (doc.status === 'QUARANTINED') {
      await this.audit.record({
        tenantId: ctx.tenantId,
        companyId,
        actorUserId: ctx.userId,
        actorRole: ctx.tenantRole,
        action: 'document.download.denied',
        resourceType: 'document',
        resourceId: doc.id,
        outcome: 'denied',
        reasonCode: 'QUARANTINED_DOCUMENT_BLOCKED',
        correlationId: meta.correlationId,
      });
      throw new ForbiddenException({
        code: 'QUARANTINED_DOCUMENT_BLOCKED',
        message: 'Karantinadaki belgeler indirilemez.',
      });
    }

    const verifiedKey = assertScopedStorageObjectKey(ctx.tenantId, companyId, doc.storageObjectKey);
    const stored = await this.storage.getObjectBuffer(doc.storageBucket, verifiedKey);
    if (!stored) {
      throw new NotFoundException({
        code: 'STORAGE_OBJECT_MISSING',
        message: 'Belge içeriği nesne depolamada bulunamadı.',
      });
    }

    const contentType = doc.detectedMimeType ?? 'application/octet-stream';
    const contentDisposition = buildSafeContentDisposition(doc.originalFileNameSafe);

    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'document.download.streamed',
      resourceType: 'document',
      resourceId: doc.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
    });

    return {
      body: stored.body,
      contentType,
      contentDisposition,
      sha256: doc.sha256,
    };
  }

  async authorizeDownloadGrant(
    ctx: AuthenticatedContext,
    companyId: string,
    documentId: string,
    meta: RequestMeta,
  ) {
    const rate = this.rateLimit.consume(
      `file_access:user:${ctx.userId}`,
      AUTH_RATE_LIMITS.fileAccessUser,
    );
    if (!rate.allowed) {
      throw new HttpException(
        {
          code: 'FILE_ACCESS_RATE_LIMITED',
          message: 'Çok fazla dosya erişim isteği. Lütfen bekleyin.',
          retryAfterSeconds: rate.retryAfterSeconds,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const doc = await this.docStore.findDocumentByIdInTenant(ctx.tenantId, companyId, documentId);
    if (!doc || doc.deletedAt !== null || doc.purgedAt !== null) {
      throw new NotFoundException({ code: 'DOCUMENT_NOT_FOUND', message: 'Belge bulunamadı.' });
    }
    if (doc.status === 'QUARANTINED') {
      throw new ForbiddenException({
        code: 'QUARANTINED_DOCUMENT_BLOCKED',
        message: 'Karantinadaki belgeler için indirme izni üretilemez.',
      });
    }

    const verifiedKey = assertScopedStorageObjectKey(ctx.tenantId, companyId, doc.storageObjectKey);
    const contentType = doc.detectedMimeType ?? 'application/octet-stream';
    const contentDisposition = buildSafeContentDisposition(doc.originalFileNameSafe);
    const grant = await this.storage.createPresignedGetUrl({
      bucket: doc.storageBucket,
      objectKey: verifiedKey,
      contentDisposition,
      contentType,
      expiresInSeconds: this.config.presignedDownloadTtlSeconds,
    });

    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'document.download.grant_issued',
      resourceType: 'document',
      resourceId: doc.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
    });

    return {
      documentId: doc.id,
      url: grant.url,
      method: grant.method,
      contentDisposition,
      contentType,
      expiresInSeconds: grant.expiresInSeconds,
      expiresAt: grant.expiresAt,
      headers: {
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': contentDisposition,
        'Content-Type': contentType,
      },
    };
  }

  async updateDocumentLifecycle(
    ctx: AuthenticatedContext,
    companyId: string,
    documentId: string,
    input: { legalHold?: boolean; retentionUntil?: string; reason?: string },
    meta: RequestMeta,
  ) {
    this.invalidateDocumentsCache(ctx.tenantId, companyId);
    const doc = await this.docStore.findDocumentByIdInTenant(ctx.tenantId, companyId, documentId);
    if (!doc || doc.purgedAt !== null) {
      throw new NotFoundException({ code: 'DOCUMENT_NOT_FOUND', message: 'Belge bulunamadı.' });
    }

    const now = this.config.now();
    let nextRetentionUntil = doc.retentionUntil;
    if (input.retentionUntil !== undefined) {
      const parsed = new Date(input.retentionUntil);
      if (Number.isNaN(parsed.getTime())) {
        throw new BadRequestException({
          code: 'INVALID_RETENTION_DATE',
          message: 'Geçerli bir ISO-8601 saklama tarihi giriniz.',
        });
      }
      if (doc.legalHold && parsed.getTime() < doc.retentionUntil.getTime()) {
        throw new ConflictException({
          code: 'LEGAL_HOLD_ACTIVE',
          message: 'Yasal saklama kilidi aktifken saklama süresi kısaltılamaz.',
        });
      }
      nextRetentionUntil = parsed;
    }

    const nextLegalHold = input.legalHold !== undefined ? Boolean(input.legalHold) : doc.legalHold;
    const updated = await this.docStore.updateDocumentInTenant(ctx.tenantId, companyId, doc.id, {
      legalHold: nextLegalHold,
      retentionUntil: nextRetentionUntil,
      updatedAt: now,
    });

    if (input.legalHold !== undefined && input.legalHold !== doc.legalHold) {
      await this.docStore.appendLifecycleEvent({
        id: randomUUID(),
        tenantId: ctx.tenantId,
        companyId,
        documentId: doc.id,
        actorUserId: ctx.userId,
        eventType: nextLegalHold ? 'LEGAL_HOLD_ENABLED' : 'LEGAL_HOLD_RELEASED',
        reason: input.reason ?? null,
        metadata: { legalHold: nextLegalHold },
        correlationId: meta.correlationId,
        createdAt: now,
      });
    }
    if (input.retentionUntil !== undefined) {
      await this.docStore.appendLifecycleEvent({
        id: randomUUID(),
        tenantId: ctx.tenantId,
        companyId,
        documentId: doc.id,
        actorUserId: ctx.userId,
        eventType: 'RETENTION_SET',
        reason: input.reason ?? null,
        metadata: { retentionUntil: nextRetentionUntil.toISOString() },
        correlationId: meta.correlationId,
        createdAt: now,
      });
    }

    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'document.lifecycle.updated',
      resourceType: 'document',
      resourceId: doc.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      metadata: {
        legalHold: nextLegalHold,
        retentionUntil: nextRetentionUntil.toISOString(),
      },
    });

    return this.serializeDocument(updated!);
  }

  async softDeleteDocument(
    ctx: AuthenticatedContext,
    companyId: string,
    documentId: string,
    meta: RequestMeta,
  ) {
    this.invalidateDocumentsCache(ctx.tenantId, companyId);
    const company = await this.identityStore.findCompanyInTenant(ctx.tenantId, companyId);
    if (!company) {
      throw new NotFoundException({ code: 'COMPANY_NOT_FOUND', message: 'Firma bulunamadı.' });
    }
    const doc = await this.docStore.findDocumentByIdInTenant(ctx.tenantId, companyId, documentId);
    if (!doc || doc.deletedAt !== null) {
      throw new NotFoundException({ code: 'DOCUMENT_NOT_FOUND', message: 'Belge bulunamadı.' });
    }

    const now = this.config.now();
    if (doc.status !== 'QUARANTINED') {
      if (doc.legalHold || company.legalHold) {
        throw new ConflictException({
          code: 'LEGAL_HOLD_ACTIVE',
          message: 'Yasal saklama kilidi aktif olan belge silinemez.',
        });
      }
      if (doc.retentionUntil.getTime() > now.getTime()) {
        throw new ConflictException({
          code: 'RETENTION_PERIOD_ACTIVE',
          message: `Saklama süresi (${doc.retentionUntil.toISOString()}) dolmadan belge silinemez.`,
        });
      }
    }

    await this.docStore.updateDocumentInTenant(ctx.tenantId, companyId, doc.id, {
      status: 'DELETED',
      deletedAt: now,
      updatedAt: now,
    });
    await this.docStore.appendLifecycleEvent({
      id: randomUUID(),
      tenantId: ctx.tenantId,
      companyId,
      documentId: doc.id,
      actorUserId: ctx.userId,
      eventType: 'SOFT_DELETED',
      reason: doc.status === 'QUARANTINED' ? 'QUARANTINED_DISPOSAL' : 'RETENTION_EXPIRED',
      metadata: {},
      correlationId: meta.correlationId,
      createdAt: now,
    });
    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'document.soft_deleted',
      resourceType: 'document',
      resourceId: doc.id,
      outcome: 'success',
      correlationId: meta.correlationId,
    });

    return { deleted: true, documentId: doc.id };
  }

  async purgeDocument(
    ctx: AuthenticatedContext,
    companyId: string,
    documentId: string,
    meta: RequestMeta,
  ) {
    this.invalidateDocumentsCache(ctx.tenantId, companyId);
    const company = await this.identityStore.findCompanyInTenant(ctx.tenantId, companyId);
    if (!company) {
      throw new NotFoundException({ code: 'COMPANY_NOT_FOUND', message: 'Firma bulunamadı.' });
    }
    const doc = await this.docStore.findDocumentByIdInTenant(ctx.tenantId, companyId, documentId);
    if (!doc || doc.purgedAt !== null) {
      throw new NotFoundException({ code: 'DOCUMENT_NOT_FOUND', message: 'Belge bulunamadı.' });
    }

    const now = this.config.now();
    if (doc.legalHold || company.legalHold) {
      throw new ConflictException({
        code: 'LEGAL_HOLD_ACTIVE',
        message: 'Yasal saklama kilidi aktif olan belge kalıcı olarak imha edilemez.',
      });
    }
    if (
      doc.status !== 'QUARANTINED' &&
      (doc.deletedAt === null || doc.retentionUntil.getTime() > now.getTime())
    ) {
      throw new ConflictException({
        code: 'PURGE_PRECONDITION_FAILED',
        message:
          'Kalıcı imha için saklama süresi dolmuş ve belge silinmiş (veya karantinada) olmalıdır.',
      });
    }

    const verifiedKey = assertScopedStorageObjectKey(ctx.tenantId, companyId, doc.storageObjectKey);
    await this.storage.deleteObject(doc.storageBucket, verifiedKey);
    await this.docStore.updateDocumentInTenant(ctx.tenantId, companyId, doc.id, {
      status: 'DELETED',
      deletedAt: doc.deletedAt ?? now,
      purgedAt: now,
      updatedAt: now,
    });
    await this.docStore.appendLifecycleEvent({
      id: randomUUID(),
      tenantId: ctx.tenantId,
      companyId,
      documentId: doc.id,
      actorUserId: ctx.userId,
      eventType: 'PURGED',
      reason: 'PHYSICAL_STORAGE_PURGE',
      metadata: { bucket: doc.storageBucket },
      correlationId: meta.correlationId,
      createdAt: now,
    });
    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'document.purged',
      resourceType: 'document',
      resourceId: doc.id,
      outcome: 'success',
      correlationId: meta.correlationId,
    });

    return { purged: true, documentId: doc.id };
  }

  async createBackupSnapshot(
    ctx: AuthenticatedContext,
    companyId: string,
    documentId: string,
    meta: RequestMeta,
  ) {
    const doc = await this.docStore.findDocumentByIdInTenant(ctx.tenantId, companyId, documentId);
    if (!doc || doc.purgedAt !== null || doc.status === 'QUARANTINED') {
      throw new NotFoundException({
        code: 'DOCUMENT_NOT_BACKUP_ELIGIBLE',
        message: 'Yedeklenebilir temiz belge bulunamadı.',
      });
    }
    const verifiedKey = assertScopedStorageObjectKey(ctx.tenantId, companyId, doc.storageObjectKey);
    const snapshot = await this.storage.createBackupSnapshot(doc.storageBucket, verifiedKey);
    if (!snapshot) {
      throw new NotFoundException({
        code: 'STORAGE_OBJECT_MISSING',
        message: 'Nesne depolama içeriği bulunamadı.',
      });
    }
    const now = this.config.now();
    await this.docStore.updateDocumentInTenant(ctx.tenantId, companyId, doc.id, {
      backupVerifiedAt: now,
      updatedAt: now,
    });
    await this.docStore.appendLifecycleEvent({
      id: randomUUID(),
      tenantId: ctx.tenantId,
      companyId,
      documentId: doc.id,
      actorUserId: ctx.userId,
      eventType: 'BACKUP_VERIFIED',
      reason: 'BACKUP_SNAPSHOT_CAPTURED',
      metadata: { snapshotId: snapshot.snapshotId, sha256: snapshot.sha256 },
      correlationId: meta.correlationId,
      createdAt: now,
    });
    return {
      documentId: doc.id,
      snapshotId: snapshot.snapshotId,
      sha256: snapshot.sha256,
      sizeBytes: snapshot.sizeBytes,
      capturedAt: snapshot.capturedAt.toISOString(),
    };
  }

  async restoreDocumentFromBackup(
    ctx: AuthenticatedContext,
    companyId: string,
    documentId: string,
    snapshotId: string,
    meta: RequestMeta,
  ) {
    const doc = await this.docStore.findDocumentByIdInTenant(ctx.tenantId, companyId, documentId);
    if (!doc) {
      throw new NotFoundException({ code: 'DOCUMENT_NOT_FOUND', message: 'Belge bulunamadı.' });
    }
    const verifiedKey = assertScopedStorageObjectKey(ctx.tenantId, companyId, doc.storageObjectKey);
    let restored;
    try {
      restored = await this.storage.restoreFromBackupSnapshot(
        snapshotId,
        doc.storageBucket,
        verifiedKey,
        doc.sha256,
      );
    } catch (err) {
      const code = err instanceof Error ? err.message : 'BACKUP_RESTORE_FAILED';
      throw new ConflictException({
        code,
        message: 'Yedekten geri yükleme bütünlük veya tenant kapsamı doğrulamasından geçemedi.',
      });
    }

    const now = this.config.now();
    await this.docStore.updateDocumentInTenant(ctx.tenantId, companyId, doc.id, {
      storageVersionId: restored.versionId,
      backupVerifiedAt: now,
      updatedAt: now,
    });
    await this.docStore.appendLifecycleEvent({
      id: randomUUID(),
      tenantId: ctx.tenantId,
      companyId,
      documentId: doc.id,
      actorUserId: ctx.userId,
      eventType: 'RESTORED_FROM_BACKUP',
      reason: 'BACKUP_RESTORE_VERIFIED',
      metadata: { snapshotId, versionId: restored.versionId },
      correlationId: meta.correlationId,
      createdAt: now,
    });
    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'document.restored_from_backup',
      resourceType: 'document',
      resourceId: doc.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      metadata: { snapshotId },
    });

    return {
      restored: true,
      documentId: doc.id,
      versionId: restored.versionId,
      sha256: restored.sha256,
    };
  }

  private isDetectedMimeConsistent(extension: string, detectedMime: string | null): boolean {
    if (!detectedMime) {
      return false;
    }
    switch (extension) {
      case '.xml':
        return detectedMime === 'application/xml';
      case '.pdf':
        return detectedMime === 'application/pdf';
      case '.jpg':
      case '.jpeg':
        return detectedMime === 'image/jpeg';
      case '.png':
        return detectedMime === 'image/png';
      case '.webp':
        return detectedMime === 'image/webp';
      case '.tif':
      case '.tiff':
        return detectedMime === 'image/tiff';
      case '.zip':
        return detectedMime === 'application/zip';
      default:
        return false;
    }
  }

  private inferDocumentType(extension: string, isMultiDocPdf: boolean): DocumentType {
    if (extension === '.xml') return 'UBL_TR_XML';
    if (extension === '.pdf') return isMultiDocPdf ? 'MULTI_DOC_PDF' : 'PDF_INVOICE';
    if (extension === '.zip') return 'ZIP_XML_BATCH';
    if (['.jpg', '.jpeg', '.png', '.webp', '.tif', '.tiff'].includes(extension)) {
      return 'IMAGE_RECEIPT';
    }
    return 'UNKNOWN';
  }

  private serializeUploadSession(s: UploadSessionRecord) {
    return {
      id: s.id,
      companyId: s.companyId,
      idempotencyKey: s.idempotencyKey,
      status: s.status,
      declaredFileName: s.declaredFileName,
      declaredMimeType: s.declaredMimeType,
      declaredSizeBytes: s.declaredSizeBytes,
      expectedSha256: s.expectedSha256,
      uploadMode: s.uploadMode,
      storageBucket: s.storageBucket,
      storageObjectKey: s.storageObjectKey,
      partSizeBytes: s.partSizeBytes,
      totalParts: s.totalParts,
      documentId: s.documentId,
      expiresAt: s.expiresAt.toISOString(),
    };
  }

  private serializeDocument(d: DocumentRecord) {
    return {
      id: d.id,
      companyId: d.companyId,
      uploadedByUserId: d.uploadedByUserId,
      parentDocumentId: d.parentDocumentId,
      documentType: d.documentType,
      status: d.status,
      originalFileNameSafe: d.originalFileNameSafe,
      extension: d.extension,
      declaredMimeType: d.declaredMimeType,
      detectedMimeType: d.detectedMimeType,
      sizeBytes: d.sizeBytes,
      sha256: d.sha256,
      pageCount: d.pageCount,
      pageRangeStart: d.pageRangeStart,
      pageRangeEnd: d.pageRangeEnd,
      storageBucket: d.storageBucket,
      storageObjectKey: d.storageObjectKey,
      malwareScanStatus: d.malwareScanStatus,
      malwareScanEngine: d.malwareScanEngine,
      malwareSignature: d.malwareSignature,
      quarantineReason: d.quarantineReason,
      deduplicatedFromDocumentId: d.deduplicatedFromDocumentId,
      retentionUntil: d.retentionUntil.toISOString(),
      legalHold: d.legalHold,
      backupVerifiedAt: d.backupVerifiedAt?.toISOString() ?? null,
      deletedAt: d.deletedAt?.toISOString() ?? null,
      purgedAt: d.purgedAt?.toISOString() ?? null,
      createdAt: d.createdAt.toISOString(),
    };
  }
}
