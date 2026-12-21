import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  EVENT_SCHEMA_VERSION,
  RABBITMQ_QUEUES,
  canTransitionDocumentStatus,
  extractionResultSchema,
  supplierProfileHintSchema,
  type DocumentStatus,
  type DocumentType,
  type ExtractionResult,
  type QueuePort,
  type SupplierProfileHint,
} from '@ledgera/contracts';
import { Money } from '@ledgera/money';
import { AuditService } from '../audit/audit.service.js';
import type { RequestMeta } from '../auth/auth.service.js';
import {
  AUDIT_SERVICE_TOKEN,
  CRYPTO_SERVICE_TOKEN,
  IDENTITY_STORE_TOKEN,
  type AuthenticatedContext,
} from '../auth/auth.types.js';
import { CryptoService } from '../auth/crypto.service.js';
import type { IdentityStore } from '../auth/identity.store.js';
import { QuotaService } from '../auth/quota.service.js';
import type { DocumentStore } from '../documents/document.store.js';
import { DOCUMENT_STORE_TOKEN } from '../documents/document.types.js';
import { QUEUE_PORT_TOKEN } from '../queue/in-memory-queue.adapter.js';
import type { ExtractionStore } from './extraction.store.js';
import {
  EXTRACTION_CONFIG_TOKEN,
  EXTRACTION_STORE_TOKEN,
  type DocumentExtractionRecord,
  type ExtractionRuntimeConfig,
  type ProcessingJobRunRecord,
  type SupplierProfileRecord,
} from './extraction.types.js';

function selectQueueForDocumentType(docType: DocumentType): string {
  switch (docType) {
    case 'UBL_TR_XML':
      return RABBITMQ_QUEUES.xmlParse;
    case 'MULTI_DOC_PDF':
      return RABBITMQ_QUEUES.pdfSplit;
    case 'PDF_INVOICE':
    case 'IMAGE_RECEIPT':
      return RABBITMQ_QUEUES.ocrLocal;
    default:
      return RABBITMQ_QUEUES.documentsDefault;
  }
}

@Injectable()
export class ExtractionService {
  constructor(
    @Inject(EXTRACTION_STORE_TOKEN) private readonly extractionStore: ExtractionStore,
    @Inject(DOCUMENT_STORE_TOKEN) private readonly docStore: DocumentStore,
    @Inject(IDENTITY_STORE_TOKEN) private readonly identityStore: IdentityStore,
    @Inject(QUEUE_PORT_TOKEN) private readonly queue: QueuePort,
    @Inject(AUDIT_SERVICE_TOKEN) private readonly audit: AuditService,
    @Inject(CRYPTO_SERVICE_TOKEN) private readonly crypto: CryptoService,
    @Inject(QuotaService) private readonly quotaService: QuotaService,
    @Inject(EXTRACTION_CONFIG_TOKEN) private readonly config: ExtractionRuntimeConfig,
  ) {}

  async enqueueDocumentExtraction(
    ctx: AuthenticatedContext,
    companyId: string,
    documentId: string,
    idempotencyKey: string | undefined,
    meta: RequestMeta,
  ) {
    const doc = await this.docStore.findDocumentByIdInTenant(ctx.tenantId, companyId, documentId);
    if (!doc) {
      throw new NotFoundException({ code: 'DOCUMENT_NOT_FOUND', message: 'Belge bulunamadı.' });
    }
    const company = await this.identityStore.findCompanyInTenant(ctx.tenantId, companyId);
    if (!company) {
      throw new NotFoundException({ code: 'COMPANY_NOT_FOUND', message: 'Firma bulunamadı.' });
    }

    if (doc.status === 'QUARANTINED' || doc.status === 'REJECTED' || doc.status === 'DELETED') {
      throw new ConflictException({
        code: 'DOCUMENT_NOT_ELIGIBLE_FOR_EXTRACTION',
        message: `Belge mevcut durumunda (${doc.status}) çıkarım hattına alınamaz.`,
      });
    }

    const now = this.config.now();

    // Kademe 0: Tenant + içerik hash + extractor/prompt sürümü önbellek kontrolü
    const cached = await this.extractionStore.getCacheEntry(
      ctx.tenantId,
      doc.sha256,
      this.config.extractorVersion,
      this.config.promptVersion,
    );
    if (cached) {
      const targetStatus: DocumentStatus = cached.extraction.needsHumanReview
        ? 'NEEDS_HUMAN_REVIEW'
        : 'EXTRACTED_DRAFT';

      const clonedExtraction: DocumentExtractionRecord = {
        ...cached.extraction,
        id: randomUUID(),
        documentId: doc.id,
        companyId: doc.companyId,
        correlationId: meta.correlationId,
        selectedTier: 0,
        tierHistory: [
          {
            tier: 0,
            extractor: 'result_cache',
            attempted: true,
            exitedHere: true,
            threshold: '1.0000',
            observedConfidence: cached.extraction.overallConfidence,
            reasonCode: 'CACHE_HIT_SKIPPED_PAID_CALLS',
            durationMs: 1,
          },
        ],
        costMetrics: {
          ...cached.extraction.costMetrics,
          aiCallCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          estimatedCostUsd: '0.000000',
          cacheHit: true,
          pagesSentExternal: 0,
          fieldsSentExternal: [],
        },
        createdAt: now,
        updatedAt: now,
      };
      await this.extractionStore.saveExtraction(clonedExtraction);
      await this.docStore.updateDocumentInTenant(ctx.tenantId, companyId, doc.id, {
        status: targetStatus,
        updatedAt: now,
      });

      await this.audit.record({
        tenantId: ctx.tenantId,
        companyId,
        actorUserId: ctx.userId,
        actorRole: ctx.tenantRole,
        action: 'document.extraction.cache_hit',
        resourceType: 'document',
        resourceId: doc.id,
        outcome: 'success',
        correlationId: meta.correlationId,
        sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
        userAgentHash: this.crypto.sha256Hex(meta.userAgent),
        metadata: {
          selectedTier: 0,
          cacheHit: true,
          estimatedCostUsd: '0.000000',
          documentStatus: targetStatus,
        },
      });

      return {
        documentId: doc.id,
        status: targetStatus,
        cacheHit: true,
        queued: false,
        extraction: clonedExtraction,
      };
    }

    if (
      doc.status !== 'QUEUED_FOR_EXTRACTION' &&
      !canTransitionDocumentStatus(doc.status, 'QUEUED_FOR_EXTRACTION')
    ) {
      throw new ConflictException({
        code: 'INVALID_DOCUMENT_STATUS_TRANSITION',
        message: `${doc.status} durumundan QUEUED_FOR_EXTRACTION durumuna geçiş yapılamaz.`,
      });
    }

    const effIdemKey =
      idempotencyKey && idempotencyKey.trim().length >= 8
        ? idempotencyKey.trim()
        : `${ctx.tenantId}:${doc.id}:extract:${this.config.extractorVersion}`;
    const queueName = selectQueueForDocumentType(doc.documentType);
    const eventType =
      doc.documentType === 'MULTI_DOC_PDF'
        ? 'document.split.requested.v1'
        : 'document.extract.requested.v1';

    const jobRecord: ProcessingJobRunRecord = {
      id: randomUUID(),
      tenantId: ctx.tenantId,
      companyId,
      documentId: doc.id,
      queueName,
      eventType,
      idempotencyKey: effIdemKey,
      correlationId: meta.correlationId,
      status: 'QUEUED',
      attemptCount: 0,
      maxAttempts: this.config.defaultMaxAttempts,
      nextRetryAt: null,
      errorCode: null,
      poisonMessage: false,
      deadLetteredAt: null,
      startedAt: null,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    const { job, deduplicated } = await this.extractionStore.createOrGetJobRun(jobRecord);

    if (!deduplicated) {
      await this.docStore.updateDocumentInTenant(ctx.tenantId, companyId, doc.id, {
        status: 'QUEUED_FOR_EXTRACTION',
        updatedAt: now,
      });

      await this.queue.enqueue({
        schemaVersion: EVENT_SCHEMA_VERSION,
        messageId: randomUUID(),
        eventType,
        occurredAt: now.toISOString(),
        correlationId: meta.correlationId,
        idempotencyKey: effIdemKey,
        tenantId: ctx.tenantId,
        companyId,
        actorUserId: ctx.userId,
        payload: {
          documentId: doc.id,
          storageBucket: doc.storageBucket,
          storageObjectKey: doc.storageObjectKey,
          sha256: doc.sha256,
          mimeType: doc.detectedMimeType ?? doc.declaredMimeType,
          documentType: doc.documentType,
          queueName,
          companyTaxNumber: company.taxNumber,
        },
      });
    }

    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'document.extraction.enqueued',
      resourceType: 'document',
      resourceId: doc.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      metadata: {
        queueName,
        eventType,
        deduplicated,
        jobId: job.id,
      },
    });

    return {
      documentId: doc.id,
      status: 'QUEUED_FOR_EXTRACTION' as DocumentStatus,
      cacheHit: false,
      queued: true,
      deduplicated,
      queueName,
      job,
    };
  }

  async recordExtractionResult(
    ctx: AuthenticatedContext,
    companyId: string,
    documentId: string,
    rawResult: unknown,
    meta: RequestMeta,
  ) {
    const doc = await this.docStore.findDocumentByIdInTenant(ctx.tenantId, companyId, documentId);
    if (!doc) {
      throw new NotFoundException({ code: 'DOCUMENT_NOT_FOUND', message: 'Belge bulunamadı.' });
    }

    const parsed = extractionResultSchema.safeParse(rawResult);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_EXTRACTION_RESULT_SCHEMA',
        message: 'Çıkarım çıktısı şema doğrulamasından geçemedi.',
        details: parsed.error.issues.map((i) => ({
          field: i.path.join('.'),
          reason: i.message,
        })),
      });
    }
    const result: ExtractionResult = parsed.data;

    // Tenant / firma / belge sınırı sunucu bağlamıyla birebir eşleşmelidir
    if (
      result.tenantId !== ctx.tenantId ||
      result.companyId !== companyId ||
      result.documentId !== documentId
    ) {
      throw new BadRequestException({
        code: 'EXTRACTION_SCOPE_MISMATCH',
        message: 'Çıkarım sonucu aktif tenant, firma veya belge kimliğiyle eşleşmiyor.',
      });
    }

    const now = this.config.now();
    const costMoney = Money.fromString(
      Money.fromString(
        result.costMetrics.estimatedCostUsd.slice(
          0,
          result.costMetrics.estimatedCostUsd.indexOf('.') + 3,
        ),
        'USD',
      ).toFixed(),
      'USD',
    );

    // Ücretli dış AI çağrısı yapıldıysa sunucu taraflı kota tüketimini doğrula
    let quotaHold = false;
    if (result.costMetrics.aiCallCount > 0) {
      try {
        await this.quotaService.authorizeExternalAiUsage(
          ctx,
          companyId,
          {
            requestedDocs: 1,
            estimatedCostUsd: costMoney.toFixed(),
            consume: true,
          },
          meta,
        );
      } catch {
        quotaHold = true;
      }
    }

    const targetStatus: DocumentStatus = quotaHold
      ? 'QUOTA_HOLD'
      : result.needsHumanReview
        ? 'NEEDS_HUMAN_REVIEW'
        : 'EXTRACTED_DRAFT';

    const record: DocumentExtractionRecord = {
      id: randomUUID(),
      tenantId: ctx.tenantId,
      companyId,
      documentId,
      correlationId: result.correlationId,
      schemaVersion: result.schemaVersion,
      extractorVersion: result.extractorVersion,
      promptVersion: result.promptVersion,
      contentHash: result.contentHash,
      documentCategory: result.documentCategory,
      categoryConfidence: result.categoryConfidence,
      invoiceDirection: result.invoiceDirection,
      matchedCompanyTaxNumber: result.matchedCompanyTaxNumber,
      selectedTier: result.selectedTier,
      overallConfidence: result.overallConfidence,
      needsHumanReview: quotaHold ? true : result.needsHumanReview,
      requiresHumanApproval: true,
      reviewReasons: quotaHold
        ? [...result.reviewReasons, 'QUOTA_HOLD_APPLIED']
        : result.reviewReasons,
      fields: result.fields,
      tierHistory: result.tierHistory,
      costMetrics: result.costMetrics,
      durationMs: result.durationMs,
      createdAt: now,
      updatedAt: now,
    };

    const saved = await this.extractionStore.saveExtraction(record);

    if (!quotaHold && !result.costMetrics.fallbackUsed) {
      await this.extractionStore.putCacheEntry({
        tenantId: ctx.tenantId,
        contentHash: result.contentHash,
        extractorVersion: result.extractorVersion,
        promptVersion: result.promptVersion,
        extraction: saved,
        hitCount: 0,
        createdAt: now,
        lastHitAt: now,
      });
    }

    await this.docStore.updateDocumentInTenant(ctx.tenantId, companyId, doc.id, {
      status: targetStatus,
      updatedAt: now,
    });

    const jobs = await this.extractionStore.listDocumentJobRuns(ctx.tenantId, companyId, doc.id);
    const activeJob = jobs.at(-1);
    if (activeJob) {
      await this.extractionStore.updateJobRun(ctx.tenantId, activeJob.id, {
        status: quotaHold ? 'QUOTA_HOLD' : 'SUCCEEDED',
        attemptCount: Math.max(1, activeJob.attemptCount),
        completedAt: now,
        updatedAt: now,
      });
    }

    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'document.extraction.recorded',
      resourceType: 'document',
      resourceId: doc.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      metadata: {
        selectedTier: saved.selectedTier,
        overallConfidence: saved.overallConfidence,
        needsHumanReview: saved.needsHumanReview,
        aiCallCount: saved.costMetrics.aiCallCount,
        estimatedCostUsd: saved.costMetrics.estimatedCostUsd,
        documentStatus: targetStatus,
      },
    });

    return {
      documentId: doc.id,
      status: targetStatus,
      extraction: saved,
    };
  }

  async getDocumentExtraction(ctx: AuthenticatedContext, companyId: string, documentId: string) {
    const doc = await this.docStore.findDocumentByIdInTenant(ctx.tenantId, companyId, documentId);
    if (!doc) {
      throw new NotFoundException({ code: 'DOCUMENT_NOT_FOUND', message: 'Belge bulunamadı.' });
    }
    const extraction = await this.extractionStore.findLatestExtraction(
      ctx.tenantId,
      companyId,
      documentId,
    );
    const jobRuns = await this.extractionStore.listDocumentJobRuns(
      ctx.tenantId,
      companyId,
      documentId,
    );

    return {
      documentId: doc.id,
      documentStatus: doc.status,
      documentType: doc.documentType,
      extraction,
      jobRuns,
    };
  }

  async upsertSupplierProfile(
    ctx: AuthenticatedContext,
    companyId: string,
    supplierTaxNumber: string,
    rawInput: unknown,
    meta: RequestMeta,
  ): Promise<SupplierProfileRecord> {
    const company = await this.identityStore.findCompanyInTenant(ctx.tenantId, companyId);
    if (!company) {
      throw new NotFoundException({ code: 'COMPANY_NOT_FOUND', message: 'Firma bulunamadı.' });
    }

    const inputObj =
      rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {};
    const parsed = supplierProfileHintSchema.safeParse({
      ...inputObj,
      supplierTaxNumber,
      autoApproveAllowed: false,
    });
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_SUPPLIER_PROFILE',
        message: 'Tedarikçi profili geçersiz alanlar içeriyor.',
        details: parsed.error.issues.map((i) => ({
          field: i.path.join('.'),
          reason: i.message,
        })),
      });
    }
    if (inputObj.autoApproveAllowed === true) {
      throw new BadRequestException({
        code: 'AUTO_APPROVE_FORBIDDEN',
        message: 'Tedarikçi profilinde otomatik kesinleştirme kesinlikle yasaktır.',
      });
    }

    const hints: SupplierProfileHint = parsed.data;
    const now = this.config.now();
    const existing = await this.extractionStore.findSupplierProfile(
      ctx.tenantId,
      companyId,
      hints.supplierTaxNumber,
    );

    const record: SupplierProfileRecord = {
      id: existing?.id ?? randomUUID(),
      tenantId: ctx.tenantId,
      companyId,
      supplierTaxNumber: hints.supplierTaxNumber,
      supplierName: hints.supplierName,
      hints,
      approvedSampleCount: (existing?.approvedSampleCount ?? 0) + 1,
      autoApproveAllowed: false,
      lastApprovedByUserId: ctx.userId,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    const saved = await this.extractionStore.upsertSupplierProfile(record);

    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'supplier_profile.upserted',
      resourceType: 'supplier_profile',
      resourceId: saved.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      metadata: {
        approvedSampleCount: saved.approvedSampleCount,
        autoApproveAllowed: false,
      },
    });

    return saved;
  }

  async listSupplierProfiles(ctx: AuthenticatedContext, companyId: string) {
    const company = await this.identityStore.findCompanyInTenant(ctx.tenantId, companyId);
    if (!company) {
      throw new NotFoundException({ code: 'COMPANY_NOT_FOUND', message: 'Firma bulunamadı.' });
    }
    const items = await this.extractionStore.listSupplierProfiles(ctx.tenantId, companyId);
    return {
      companyId,
      data: items,
    };
  }

  async getTenantExtractionMetrics(ctx: AuthenticatedContext) {
    const extractions = await this.extractionStore.listTenantExtractions(ctx.tenantId);
    const jobs = await this.extractionStore.listTenantJobRuns(ctx.tenantId);

    const tierDistribution: Record<string, number> = {
      '0': 0,
      '1': 0,
      '2': 0,
      '3': 0,
      '4': 0,
    };
    let cacheHits = 0;
    let humanReviewCount = 0;
    let fallbackCount = 0;
    let totalAiCalls = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCostCents = Money.zero('USD');

    for (const ex of extractions) {
      const tierKey = String(ex.selectedTier);
      tierDistribution[tierKey] = (tierDistribution[tierKey] ?? 0) + 1;
      if (ex.costMetrics.cacheHit) cacheHits += 1;
      if (ex.needsHumanReview) humanReviewCount += 1;
      if (ex.costMetrics.fallbackUsed) fallbackCount += 1;
      totalAiCalls += ex.costMetrics.aiCallCount;
      totalInputTokens += ex.costMetrics.inputTokens;
      totalOutputTokens += ex.costMetrics.outputTokens;
      const truncated = ex.costMetrics.estimatedCostUsd.includes('.')
        ? ex.costMetrics.estimatedCostUsd.slice(0, ex.costMetrics.estimatedCostUsd.indexOf('.') + 3)
        : ex.costMetrics.estimatedCostUsd;
      totalCostCents = totalCostCents.add(Money.fromString(truncated, 'USD'));
    }

    const total = extractions.length;
    const queuedJobs = jobs.filter((j) => j.status === 'QUEUED').length;
    const dlqJobs = jobs.filter((j) => j.status === 'DEAD_LETTERED').length;
    const quotaHoldJobs = jobs.filter((j) => j.status === 'QUOTA_HOLD').length;

    return {
      tenantId: ctx.tenantId,
      totalExtractions: total,
      tierDistribution,
      cacheHits,
      cacheHitRate: total > 0 ? Number((cacheHits / total).toFixed(4)) : 0,
      humanReviewCount,
      humanReviewRate: total > 0 ? Number((humanReviewCount / total).toFixed(4)) : 0,
      fallbackCount,
      totalAiCalls,
      totalInputTokens,
      totalOutputTokens,
      totalEstimatedCostUsd: totalCostCents.toFixed(),
      queueSummary: {
        queued: queuedJobs,
        deadLettered: dlqJobs,
        quotaHold: quotaHoldJobs,
        totalJobs: jobs.length,
      },
    };
  }
}
