import { createHash, createHmac, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  EVENT_SCHEMA_VERSION,
  EXPORT_LIMITS,
  confirmExportImportedInputSchema,
  createDownloadLinkInputSchema,
  createExportJobInputSchema,
  dispatchIntegrationBatchInputSchema,
  upsertIntegrationCredentialInputSchema,
  type ExportJobStatus,
  type ExportProfileCode,
  type IntegrationErrorQueueStatus,
  type QueuePort,
} from '@ledgera/contracts';
import { Money } from '@ledgera/money';
import { AuditService } from '../audit/audit.service.js';
import type { RequestMeta } from '../auth/auth.service.js';
import {
  AUDIT_SERVICE_TOKEN,
  CRYPTO_SERVICE_TOKEN,
  IDENTITY_STORE_TOKEN,
  type AuthenticatedContext,
  type CompanyMembershipRecord,
} from '../auth/auth.types.js';
import { CryptoService } from '../auth/crypto.service.js';
import type { IdentityStore } from '../auth/identity.store.js';
import {
  OBJECT_STORAGE_PORT_TOKEN,
  type ObjectStoragePort,
} from '../documents/storage/object-storage.port.js';
import { evaluateFinalizeExportGatePolicy } from '../journal-drafts/draft-policy.js';
import { JournalDraftsService } from '../journal-drafts/journal-drafts.service.js';
import {
  JOURNAL_DRAFTS_STORE_TOKEN,
  type JournalDraftRecord,
  type JournalDraftsStore,
} from '../journal-drafts/journal-drafts.types.js';
import { QUEUE_PORT_TOKEN } from '../queue/in-memory-queue.adapter.js';
import { applyKeysetPagination, type CursorPageMeta } from '../common/cursor-pagination.js';
import { RESILIENCE_SERVICE_TOKEN, type ResilienceService } from '../common/resilience.service.js';
import {
  TENANT_CACHE_SERVICE_TOKEN,
  type TenantCacheService,
} from '../common/tenant-cache.service.js';
import {
  EXPORT_ROLLBACK_GUIDES,
  ExportAdapterRegistry,
  OfficialTemplateRequiredError,
} from './export-adapters.js';
import {
  EXPORTS_CONFIG_TOKEN,
  EXPORTS_STORE_TOKEN,
  EXTERNAL_INTEGRATION_REGISTRY_TOKEN,
  SECRET_MANAGER_PORT_TOKEN,
  type ExportCanonicalJournal,
  type ExportJobRecord,
  type ExportProfileDescriptor,
  type ExportsRuntimeConfig,
  type ExportsStore,
  type ExternalDispatchItemOutcome,
  type IntegrationCredentialRecord,
  type IntegrationDispatchBatchRecord,
  type IntegrationErrorQueueItemRecord,
  type PublicIntegrationCredentialView,
  type RollbackGuide,
  type SecretManagerPort,
} from './exports.types.js';
import { ExternalIntegrationError, ExternalIntegrationRegistry } from './integration-adapters.js';

interface SignedDownloadTicketPayload {
  readonly tenantId: string;
  readonly companyId: string;
  readonly jobId: string;
  readonly expEpochSec: number;
  readonly nonce: string;
}

@Injectable()
export class ExportsService {
  private readonly adapterRegistry = new ExportAdapterRegistry();

  constructor(
    @Inject(EXPORTS_STORE_TOKEN) private readonly store: ExportsStore,
    @Inject(JOURNAL_DRAFTS_STORE_TOKEN) private readonly draftsStore: JournalDraftsStore,
    private readonly journalDraftsService: JournalDraftsService,
    @Inject(OBJECT_STORAGE_PORT_TOKEN) private readonly objectStorage: ObjectStoragePort,
    @Inject(QUEUE_PORT_TOKEN) private readonly queue: QueuePort,
    @Inject(IDENTITY_STORE_TOKEN) private readonly identityStore: IdentityStore,
    @Inject(AUDIT_SERVICE_TOKEN) private readonly audit: AuditService,
    @Inject(CRYPTO_SERVICE_TOKEN) private readonly crypto: CryptoService,
    @Inject(SECRET_MANAGER_PORT_TOKEN) private readonly secretManager: SecretManagerPort,
    @Inject(EXTERNAL_INTEGRATION_REGISTRY_TOKEN)
    private readonly integrationRegistry: ExternalIntegrationRegistry,
    @Inject(EXPORTS_CONFIG_TOKEN) private readonly config: ExportsRuntimeConfig,
    @Optional() @Inject(TENANT_CACHE_SERVICE_TOKEN) private readonly cache?: TenantCacheService,
    @Optional() @Inject(RESILIENCE_SERVICE_TOKEN) private readonly resilience?: ResilienceService,
  ) {}

  private async assertCompanyInTenant(tenantId: string, companyId: string) {
    const company = await this.identityStore.findCompanyInTenant(tenantId, companyId);
    if (!company) {
      throw new NotFoundException({
        code: 'COMPANY_NOT_FOUND',
        message: 'Firma aktif tenant kapsamında bulunamadı.',
      });
    }
    return company;
  }

  private resolveActiveMembership(
    ctx: AuthenticatedContext,
    companyId: string,
  ): CompanyMembershipRecord | null {
    return (
      ctx.companyMemberships.find((m) => m.companyId === companyId && m.status === 'ACTIVE') ?? null
    );
  }

  private resolveActorRole(ctx: AuthenticatedContext, companyId: string): string {
    return this.resolveActiveMembership(ctx, companyId)?.role ?? ctx.tenantRole;
  }

  private async recordAudit(
    ctx: AuthenticatedContext,
    companyId: string,
    action: string,
    resourceType: 'export_job' | 'integration_credential' | 'integration_dispatch',
    resourceId: string,
    meta: RequestMeta,
    metadata: Record<string, unknown>,
    outcome: 'success' | 'denied' | 'error' = 'success',
    reasonCode?: string | null,
  ) {
    if (outcome === 'success') {
      this.cache?.invalidateScope({
        tenantId: ctx.tenantId,
        companyId,
        namespace: 'exports',
      });
    }
    return this.audit.record({
      tenantId: ctx.tenantId,
      companyId,
      actorUserId: ctx.userId,
      actorRole: this.resolveActorRole(ctx, companyId),
      action,
      resourceType,
      resourceId,
      outcome,
      reasonCode: reasonCode ?? null,
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      metadata,
    });
  }

  // -------------------------------------------------------------------------
  // 1. Profiller & Geri Alma Rehberleri
  // -------------------------------------------------------------------------

  listProfiles(): ExportProfileDescriptor[] {
    return this.adapterRegistry.listDescriptors();
  }

  listRollbackGuides(): readonly RollbackGuide[] {
    return EXPORT_ROLLBACK_GUIDES;
  }

  listIntegrationProviders() {
    return this.integrationRegistry.listSummaries();
  }

  // -------------------------------------------------------------------------
  // 2. Onaylı Kayıt Seçimi & Kanonik Yevmiye Dönüşümü (Fail-Closed Kapı)
  // -------------------------------------------------------------------------

  private buildCanonicalJournals(drafts: readonly JournalDraftRecord[]): ExportCanonicalJournal[] {
    const sorted = [...drafts].sort((a, b) => {
      if (a.issueDate !== b.issueDate) return a.issueDate.localeCompare(b.issueDate);
      if (a.documentNumber !== b.documentNumber) {
        return a.documentNumber.localeCompare(b.documentNumber);
      }
      return a.id.localeCompare(b.id);
    });

    return sorted.map((draft, index) => {
      const seq = String(index + 1).padStart(4, '0');
      const ymCompact = draft.fiscalPeriodYm.replace('-', '');
      const journalGroupNo = `FIS-${ymCompact}-${seq}`;

      // Karşı taraf bilgisi taslak payload'ında varsa oradan, yoksa deterministik boş string
      const counterpartyTaxNumber =
        draft.typedPayload && 'counterpartyTaxNumber' in draft.typedPayload
          ? (draft.typedPayload.counterpartyTaxNumber ?? '')
          : '';
      const counterpartyName =
        draft.typedPayload && 'counterpartyName' in draft.typedPayload
          ? draft.typedPayload.counterpartyName
          : '';

      return {
        draftId: draft.id,
        documentId: draft.documentId,
        draftVersion: draft.version,
        draftRevisionNumber: draft.revisionNumber,
        draftSnapshotHash: draft.snapshotHash,
        journalGroupNo,
        issueDate: draft.issueDate,
        fiscalPeriodYm: draft.fiscalPeriodYm,
        documentNumber: draft.documentNumber,
        documentCategory: draft.documentCategory,
        currency: draft.currency,
        counterpartyTaxNumber,
        counterpartyName,
        approvedAt: draft.approvedAt!,
        approvedByUserId: draft.approvedByUserId!,
        totalDebit: draft.totalDebit,
        totalCredit: draft.totalCredit,
        lines: draft.lines.map((line) => ({
          lineNumber: line.lineNumber,
          accountCode: line.accountCode ?? '',
          accountName: line.accountName,
          description: line.description,
          debit: line.debit,
          credit: line.credit,
          currency: line.currency,
          sourceDocumentId: line.sourceDocumentId,
          appliedRuleVersionLabel:
            line.appliedRuleVersionNumber !== null
              ? `v${line.appliedRuleVersionNumber}`
              : line.mappingSource === 'MANUAL_USER_OVERRIDE'
                ? 'MANUAL'
                : line.mappingSource,
        })),
      };
    });
  }

  private async selectAndVerifyApprovedDrafts(params: {
    ctx: AuthenticatedContext;
    companyId: string;
    draftIds?: readonly string[];
    fiscalPeriodYm?: string;
    dateFrom?: string;
    dateTo?: string;
    allowReExportOfExported: boolean;
    meta: RequestMeta;
    auditActionOnDeny: string;
  }): Promise<JournalDraftRecord[]> {
    const candidates: JournalDraftRecord[] = [];

    if (params.draftIds && params.draftIds.length > 0) {
      const uniqueIds = [...new Set(params.draftIds)];
      for (const draftId of uniqueIds) {
        const draft = await this.draftsStore.findById(
          params.ctx.tenantId,
          params.companyId,
          draftId,
        );
        if (!draft) {
          await this.recordAudit(
            params.ctx,
            params.companyId,
            params.auditActionOnDeny,
            'export_job',
            draftId,
            params.meta,
            { reason: 'DRAFT_NOT_FOUND_IN_COMPANY' },
            'denied',
            'JOURNAL_DRAFT_NOT_FOUND',
          );
          throw new NotFoundException({
            code: 'JOURNAL_DRAFT_NOT_FOUND',
            message: `Taslak (${draftId}) aktif firma kapsamında bulunamadı.`,
          });
        }
        candidates.push(draft);
      }
    } else {
      const allLatest = await this.draftsStore.listByCompany(
        params.ctx.tenantId,
        params.companyId,
        { onlyLatest: true },
      );
      for (const draft of allLatest) {
        if (
          draft.status !== 'APPROVED' &&
          !(params.allowReExportOfExported && draft.status === 'EXPORTED')
        ) {
          continue;
        }
        if (params.fiscalPeriodYm && draft.fiscalPeriodYm !== params.fiscalPeriodYm) continue;
        if (params.dateFrom && draft.issueDate < params.dateFrom) continue;
        if (params.dateTo && draft.issueDate > params.dateTo) continue;
        candidates.push(draft);
      }
    }

    if (candidates.length === 0) {
      throw new UnprocessableEntityException({
        code: 'NO_EXPORTABLE_APPROVED_RECORDS',
        message: 'Seçilen filtrede dışa aktarılabilir onaylı yevmiye fişi bulunamadı.',
      });
    }

    const rejectedReasons: Array<{ field: string; reason: string }> = [];
    for (const draft of candidates) {
      const isAllowedReExport = params.allowReExportOfExported && draft.status === 'EXPORTED';
      if (isAllowedReExport) {
        // Re-export edilen kayıt yine de dengeli, JOURNAL_ENTRY ve onaylı meta veriye sahip olmalıdır
        if (
          draft.recordType !== 'JOURNAL_ENTRY' ||
          !draft.isBalanced ||
          !draft.approvedByUserId ||
          !draft.approvedAt
        ) {
          rejectedReasons.push({
            field: `draftIds.${draft.id}`,
            reason: 'EXPORTED_RECORD_INVARIANT_FAILED',
          });
        }
        continue;
      }

      const gate = evaluateFinalizeExportGatePolicy(draft);
      if (!gate.allowed) {
        rejectedReasons.push({
          field: `draftIds.${draft.id}`,
          reason: `${gate.reasonCode ?? 'EXPORT_GATE_REJECTED'}: ${gate.messageTr}`,
        });
      }
    }

    if (rejectedReasons.length > 0) {
      await this.recordAudit(
        params.ctx,
        params.companyId,
        params.auditActionOnDeny,
        'export_job',
        candidates[0]?.id ?? 'batch',
        params.meta,
        { rejectedCount: rejectedReasons.length, rejectedReasons },
        'denied',
        'UNAPPROVED_OR_UNEXPORTABLE_RECORD',
      );
      throw new ConflictException({
        code: 'UNAPPROVED_OR_UNEXPORTABLE_RECORD',
        message:
          'Yalnızca onaylı (APPROVED), dengeli ve yevmiye türündeki kayıtlar dışa aktarılabilir.',
        details: rejectedReasons,
      });
    }

    return candidates;
  }

  // -------------------------------------------------------------------------
  // 3. Export Job Oluşturma (Senkron / Asenkron Kuyruk + Idempotency + Manifest)
  // -------------------------------------------------------------------------

  async createExportJob(
    ctx: AuthenticatedContext,
    companyId: string,
    rawBody: unknown,
    headerIdempotencyKey: string | undefined,
    meta: RequestMeta,
  ): Promise<{ job: ExportJobRecord; deduplicated: boolean }> {
    const company = await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const parsed = createExportJobInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_EXPORT_JOB_INPUT',
        message: 'Dışa aktarma isteği doğrulanamadı.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }
    const input = parsed.data;
    const idempotencyKey = headerIdempotencyKey?.trim() || input.idempotencyKey || null;

    if (idempotencyKey) {
      const existing = await this.store.findJobByIdempotencyKey(
        ctx.tenantId,
        companyId,
        idempotencyKey,
      );
      if (existing) {
        return { job: existing, deduplicated: true };
      }
    }

    // Bilinmeyen profil veya şablon sürümü uyuşmazlığında sessiz fallback YOK
    const adapter = this.adapterRegistry.get(input.profileCode);
    if (!adapter) {
      await this.recordAudit(
        ctx,
        companyId,
        'export.job.denied',
        'export_job',
        input.profileCode,
        meta,
        { profileCode: input.profileCode },
        'denied',
        'UNKNOWN_EXPORT_PROFILE',
      );
      throw new BadRequestException({
        code: 'UNKNOWN_EXPORT_PROFILE',
        message: `Bilinmeyen dışa aktarma profili: '${input.profileCode}'. Sessiz varsayılan profil uygulanmaz.`,
      });
    }

    if (adapter.descriptor.status === 'LOCKED_PENDING_OFFICIAL_TEMPLATE') {
      await this.recordAudit(
        ctx,
        companyId,
        'export.job.denied',
        'export_job',
        adapter.descriptor.profileCode,
        meta,
        { profileCode: adapter.descriptor.profileCode },
        'denied',
        'OFFICIAL_TEMPLATE_REQUIRED',
      );
      throw new UnprocessableEntityException({
        code: 'OFFICIAL_TEMPLATE_REQUIRED',
        message:
          adapter.descriptor.lockReasonTr ??
          'Hedef programın resmî şablonu sağlanmadan dışa aktarma yapılamaz.',
      });
    }

    if (input.templateVersion && input.templateVersion !== adapter.descriptor.templateVersion) {
      throw new UnprocessableEntityException({
        code: 'TEMPLATE_VERSION_MISMATCH',
        message: `İstenen şablon sürümü (${input.templateVersion}) profilin aktif sürümü (${adapter.descriptor.templateVersion}) ile uyuşmuyor.`,
      });
    }

    if (input.allowReExportOfExported && !input.regenerateReason) {
      throw new BadRequestException({
        code: 'REGENERATE_REASON_REQUIRED',
        message:
          'Daha önce dışa aktarılmış kayıtları yeniden üretmek için açık gerekçe (regenerateReason) zorunludur.',
      });
    }

    const encoding = input.encodingOverride ?? adapter.descriptor.defaultEncoding;
    const dateFormat = input.dateFormatOverride ?? adapter.descriptor.defaultDateFormat;

    const approvedDrafts = await this.selectAndVerifyApprovedDrafts({
      ctx,
      companyId,
      draftIds: input.draftIds,
      fiscalPeriodYm: input.fiscalPeriodYm,
      dateFrom: input.dateFrom,
      dateTo: input.dateTo,
      allowReExportOfExported: input.allowReExportOfExported,
      meta,
      auditActionOnDeny: 'export.job.denied',
    });

    const canonicalJournals = this.buildCanonicalJournals(approvedDrafts);
    const totalLineCount = canonicalJournals.reduce((acc, j) => acc + j.lines.length, 0);
    const jobId = randomUUID();

    const validation = adapter.validate(
      canonicalJournals,
      { encoding, dateFormat, companyCode: company.code, exportJobId: jobId },
      {
        maxRowsPerFile: this.config.maxRowsPerFile,
        maxFileBytes: this.config.maxFileBytes,
      },
    );
    if (!validation.valid) {
      await this.recordAudit(
        ctx,
        companyId,
        'export.job.validation_failed',
        'export_job',
        jobId,
        meta,
        { profileCode: adapter.descriptor.profileCode, issues: validation.issues },
        'denied',
        'EXPORT_VALIDATION_FAILED',
      );
      throw new UnprocessableEntityException({
        code: 'EXPORT_VALIDATION_FAILED',
        message: 'Export dosyası şema/kodlama/hesap kodu/denge doğrulamasından geçemedi.',
        details: validation.issues.map((i) => ({
          field: i.field,
          reason: `${i.code}: ${i.messageTr}`,
        })),
      });
    }

    const nowDate = this.config.now();
    const nowIso = nowDate.toISOString();
    const retentionExpiresAt = new Date(
      nowDate.getTime() + input.retentionDays * 24 * 60 * 60 * 1000,
    ).toISOString();

    const shouldRunAsync =
      input.executionMode === 'ASYNC' ||
      (input.executionMode === 'AUTO' && totalLineCount >= this.config.asyncRowThreshold);

    const initialJob: ExportJobRecord = {
      id: jobId,
      tenantId: ctx.tenantId,
      companyId,
      profileCode: adapter.descriptor.profileCode,
      templateVersion: adapter.descriptor.templateVersion,
      fileFormat: adapter.descriptor.fileFormat,
      encoding,
      dateFormat,
      status: shouldRunAsync ? 'QUEUED' : 'PROCESSING',
      executionMode: shouldRunAsync ? 'ASYNC' : 'SYNC',
      idempotencyKey,
      filter: {
        draftIds: input.draftIds,
        fiscalPeriodYm: input.fiscalPeriodYm,
        dateFrom: input.dateFrom,
        dateTo: input.dateTo,
        allowReExportOfExported: input.allowReExportOfExported,
        regenerateReason: input.regenerateReason,
      },
      storageBucket: null,
      storageObjectKey: null,
      safeFileName: null,
      contentType: null,
      fileSizeBytes: 0,
      fileSha256: null,
      manifestSha256: null,
      manifest: null,
      journalCount: canonicalJournals.length,
      rowCount: totalLineCount,
      totalDebit: '0.00',
      totalCredit: '0.00',
      totalVatDebit: '0.00',
      totalVatCredit: '0.00',
      errorCode: null,
      errorMessage: null,
      createdByUserId: ctx.userId,
      createdByRole: this.resolveActorRole(ctx, companyId),
      importConfirmedByUserId: null,
      importConfirmedAt: null,
      importConfirmNote: null,
      targetApplicationName: null,
      retentionExpiresAt,
      purgedAt: null,
      completedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      items: [],
      pendingDraftIds: canonicalJournals.map((j) => j.draftId),
    };

    const created = await this.store.createJobAtomic(initialJob);
    if (created.deduplicated) {
      return created;
    }

    if (shouldRunAsync) {
      if (this.resilience) {
        await this.resilience.assertQueueAcceptingWork(ctx.tenantId);
      }
      await this.queue.enqueue({
        schemaVersion: EVENT_SCHEMA_VERSION,
        messageId: randomUUID(),
        eventType: 'export.generate.requested.v1',
        occurredAt: nowIso,
        correlationId: meta.correlationId,
        idempotencyKey: `export-job:${created.job.id}`,
        tenantId: ctx.tenantId,
        companyId,
        actorUserId: ctx.userId,
        payload: {
          exportJobId: created.job.id,
          profileCode: created.job.profileCode,
          templateVersion: created.job.templateVersion,
          rowCount: totalLineCount,
        },
      });

      await this.recordAudit(
        ctx,
        companyId,
        'export.job.queued',
        'export_job',
        created.job.id,
        meta,
        {
          profileCode: created.job.profileCode,
          templateVersion: created.job.templateVersion,
          journalCount: canonicalJournals.length,
          rowCount: totalLineCount,
        },
      );

      return { job: created.job, deduplicated: false };
    }

    const completedJob = await this.executeRenderAndStore(
      ctx,
      company.code,
      created.job,
      canonicalJournals,
      meta,
    );
    return { job: completedJob, deduplicated: false };
  }

  /**
   * Asenkron kuyruğa alınan büyük export işini işler (worker veya admin tetiklemesi).
   */
  async processQueuedExportJob(
    ctx: AuthenticatedContext,
    companyId: string,
    jobId: string,
    meta: RequestMeta,
  ): Promise<ExportJobRecord> {
    const company = await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const job = await this.store.findJobById(ctx.tenantId, companyId, jobId);
    if (!job) {
      throw new NotFoundException({
        code: 'EXPORT_JOB_NOT_FOUND',
        message: 'Dışa aktarma işi aktif firma kapsamında bulunamadı.',
      });
    }
    if (job.status === 'COMPLETED' || job.status === 'IMPORT_CONFIRMED') {
      return job;
    }
    if (job.status !== 'QUEUED') {
      throw new ConflictException({
        code: 'EXPORT_JOB_NOT_QUEUED',
        message: `Export işi işlenebilir durumda değil (mevcut durum: ${job.status}).`,
      });
    }

    const drafts = await this.selectAndVerifyApprovedDrafts({
      ctx,
      companyId,
      draftIds: job.pendingDraftIds,
      allowReExportOfExported: job.filter.allowReExportOfExported,
      meta,
      auditActionOnDeny: 'export.job.async_denied',
    });
    const canonicalJournals = this.buildCanonicalJournals(drafts);
    return this.executeRenderAndStore(ctx, company.code, job, canonicalJournals, meta);
  }

  private async executeRenderAndStore(
    ctx: AuthenticatedContext,
    companyCode: string,
    job: ExportJobRecord,
    canonicalJournals: readonly ExportCanonicalJournal[],
    meta: RequestMeta,
  ): Promise<ExportJobRecord> {
    const adapter = this.adapterRegistry.get(job.profileCode);
    if (!adapter) {
      throw new BadRequestException({
        code: 'UNKNOWN_EXPORT_PROFILE',
        message: `Export adaptörü bulunamadı: ${job.profileCode}`,
      });
    }

    let rendered;
    try {
      rendered = adapter.render(canonicalJournals, {
        encoding: job.encoding,
        dateFormat: job.dateFormat,
        companyCode,
        exportJobId: job.id,
      });
    } catch (err) {
      const failNow = this.config.now().toISOString();
      const failedJob = await this.store.updateJob({
        ...job,
        status: 'FAILED',
        errorCode: err instanceof OfficialTemplateRequiredError ? err.code : 'EXPORT_RENDER_FAILED',
        errorMessage: err instanceof Error ? err.message : 'Export üretimi başarısız.',
        updatedAt: failNow,
      });
      await this.recordAudit(
        ctx,
        job.companyId,
        'export.job.failed',
        'export_job',
        job.id,
        meta,
        { errorCode: failedJob.errorCode },
        'error',
        failedJob.errorCode,
      );
      throw err;
    }

    if (rendered.buffer.length > this.config.maxFileBytes) {
      const failNow = this.config.now().toISOString();
      await this.store.updateJob({
        ...job,
        status: 'FAILED',
        errorCode: 'EXPORT_FILE_SIZE_LIMIT_EXCEEDED',
        errorMessage: `Export dosya boyutu (${rendered.buffer.length} bayt) üst sınırı (${this.config.maxFileBytes}) aşıyor.`,
        updatedAt: failNow,
      });
      throw new UnprocessableEntityException({
        code: 'EXPORT_FILE_SIZE_LIMIT_EXCEEDED',
        message: 'Üretilen dışa aktarma dosyası maksimum boyut sınırını aşıyor.',
      });
    }

    const storageObjectKey = `exports/${job.tenantId}/${job.companyId}/${job.id}/${rendered.fileName}`;
    await this.objectStorage.putObjectDirect({
      bucket: this.config.exportBucket,
      objectKey: storageObjectKey,
      body: rendered.buffer,
      contentType: rendered.contentType,
    });

    const completedAt = this.config.now().toISOString();
    const scopedItems = rendered.items.map((item) => ({
      ...item,
      tenantId: job.tenantId,
      companyId: job.companyId,
    }));

    const completedJob = await this.store.updateJob({
      ...job,
      status: 'COMPLETED',
      storageBucket: this.config.exportBucket,
      storageObjectKey,
      safeFileName: rendered.fileName,
      contentType: rendered.contentType,
      fileSizeBytes: rendered.buffer.length,
      fileSha256: rendered.manifest.fileSha256,
      manifestSha256: rendered.manifest.manifestSha256,
      manifest: rendered.manifest,
      journalCount: rendered.manifest.journalCount,
      rowCount: rendered.manifest.rowCount,
      totalDebit: rendered.manifest.totalDebit,
      totalCredit: rendered.manifest.totalCredit,
      totalVatDebit: rendered.manifest.totalVatDebit,
      totalVatCredit: rendered.manifest.totalVatCredit,
      items: scopedItems,
      completedAt,
      updatedAt: completedAt,
    });

    await this.recordAudit(ctx, job.companyId, 'export.job.completed', 'export_job', job.id, meta, {
      profileCode: completedJob.profileCode,
      templateVersion: completedJob.templateVersion,
      fileFormat: completedJob.fileFormat,
      encoding: completedJob.encoding,
      journalCount: completedJob.journalCount,
      rowCount: completedJob.rowCount,
      totalDebit: completedJob.totalDebit,
      totalCredit: completedJob.totalCredit,
      totalVatDebit: completedJob.totalVatDebit,
      totalVatCredit: completedJob.totalVatCredit,
      fileSha256: completedJob.fileSha256,
      manifestSha256: completedJob.manifestSha256,
      formulaCellsNeutralized: completedJob.manifest?.formulaCellsNeutralized ?? 0,
    });

    return completedJob;
  }

  // -------------------------------------------------------------------------
  // 4. Geçmiş, Detay, Süreli Yetkili İndirme & Saklama Süresi Sonu Temizlik
  // -------------------------------------------------------------------------

  async listExportJobs(
    ctx: AuthenticatedContext,
    companyId: string,
    filters?: { status?: ExportJobStatus; profileCode?: ExportProfileCode },
  ): Promise<ExportJobRecord[]> {
    const page = await this.listExportJobsPage(ctx, companyId, {
      ...filters,
      limit: 100,
    });
    return page.jobs;
  }

  async listExportJobsPage(
    ctx: AuthenticatedContext,
    companyId: string,
    filters?: {
      status?: ExportJobStatus;
      profileCode?: ExportProfileCode;
      dateFrom?: string;
      dateTo?: string;
      cursor?: string;
      limit?: number | string;
    },
  ): Promise<{ jobs: ExportJobRecord[]; meta: CursorPageMeta }> {
    this.resilience?.consumeTenantApiRateLimit(ctx.tenantId);
    await this.assertCompanyInTenant(ctx.tenantId, companyId);

    const cacheKeyHash = createHash('sha256')
      .update(
        JSON.stringify({
          s: filters?.status ?? null,
          p: filters?.profileCode ?? null,
          df: filters?.dateFrom ?? null,
          dt: filters?.dateTo ?? null,
          c: filters?.cursor ?? null,
          l: filters?.limit ?? null,
        }),
      )
      .digest('hex')
      .slice(0, 32);

    const cached = this.cache?.get<{ jobs: ExportJobRecord[]; meta: CursorPageMeta }>({
      tenantId: ctx.tenantId,
      companyId,
      namespace: 'exports',
      key: `list:${cacheKeyHash}`,
    });
    if (cached) {
      return cached;
    }

    let jobs = await this.store.listJobsByCompany(ctx.tenantId, companyId, {
      status: filters?.status,
      profileCode: filters?.profileCode,
    });
    if (filters?.dateFrom) {
      jobs = jobs.filter((j) => j.createdAt >= filters.dateFrom!);
    }
    if (filters?.dateTo) {
      jobs = jobs.filter((j) => j.createdAt <= filters.dateTo!);
    }

    const paged = applyKeysetPagination(jobs, {
      scope: { tenantId: ctx.tenantId, companyId, resource: 'exports' },
      limit: filters?.limit,
      cursor: filters?.cursor,
      getCreatedAtIso: (j) => j.createdAt,
      getId: (j) => j.id,
    });

    const response = {
      jobs: paged.items,
      meta: paged.meta,
    };

    this.cache?.set(
      {
        tenantId: ctx.tenantId,
        companyId,
        namespace: 'exports',
        key: `list:${cacheKeyHash}`,
      },
      response,
      15_000,
    );

    return response;
  }

  async getExportJob(
    ctx: AuthenticatedContext,
    companyId: string,
    jobId: string,
  ): Promise<ExportJobRecord> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const job = await this.store.findJobById(ctx.tenantId, companyId, jobId);
    if (!job) {
      throw new NotFoundException({
        code: 'EXPORT_JOB_NOT_FOUND',
        message: 'Dışa aktarma işi aktif firma kapsamında bulunamadı.',
      });
    }
    return job;
  }

  private signDownloadTicket(payload: SignedDownloadTicketPayload): string {
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = createHmac('sha256', this.config.downloadSigningSecret)
      .update(encoded, 'utf8')
      .digest('base64url');
    return `${encoded}.${sig}`;
  }

  private verifyDownloadTicket(token: string): SignedDownloadTicketPayload | null {
    const parts = token.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return null;
    }
    const [encoded, sig] = parts;
    const expectedSig = createHmac('sha256', this.config.downloadSigningSecret)
      .update(encoded, 'utf8')
      .digest('base64url');
    if (!this.crypto.timingSafeEqualStrings(sig, expectedSig)) {
      return null;
    }
    try {
      const parsed = JSON.parse(
        Buffer.from(encoded, 'base64url').toString('utf8'),
      ) as SignedDownloadTicketPayload;
      if (
        !parsed.tenantId ||
        !parsed.companyId ||
        !parsed.jobId ||
        typeof parsed.expEpochSec !== 'number'
      ) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  async createSignedDownloadLink(
    ctx: AuthenticatedContext,
    companyId: string,
    jobId: string,
    rawBody: unknown,
    meta: RequestMeta,
  ) {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const parsed = createDownloadLinkInputSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_DOWNLOAD_LINK_INPUT',
        message: 'İndirme bağlantısı süresi doğrulanamadı.',
      });
    }
    const job = await this.getExportJob(ctx, companyId, jobId);

    if (job.status === 'EXPIRED_PURGED' || job.purgedAt !== null) {
      throw new GoneException({
        code: 'EXPORT_RETENTION_PURGED',
        message: 'Dışa aktarma dosyası saklama süresi dolduğu için silinmiştir.',
      });
    }
    if (
      (job.status !== 'COMPLETED' && job.status !== 'IMPORT_CONFIRMED') ||
      !job.storageBucket ||
      !job.storageObjectKey ||
      !job.safeFileName ||
      !job.contentType
    ) {
      throw new ConflictException({
        code: 'EXPORT_FILE_NOT_READY',
        message: `Dışa aktarma dosyası henüz indirmeye hazır değil (durum: ${job.status}).`,
      });
    }

    const nowMs = this.config.now().getTime();
    if (new Date(job.retentionExpiresAt).getTime() <= nowMs) {
      throw new GoneException({
        code: 'EXPORT_RETENTION_EXPIRED',
        message: 'Dışa aktarma dosyasının saklama süresi dolmuştur.',
      });
    }

    const ttlSeconds = Math.min(
      parsed.data.expiresInSeconds,
      this.config.downloadUrlTtlSeconds,
      EXPORT_LIMITS.downloadUrlTtlSeconds,
    );
    const expEpochSec = Math.floor(nowMs / 1000) + ttlSeconds;
    const expiresAt = new Date(expEpochSec * 1000).toISOString();

    const downloadToken = this.signDownloadTicket({
      tenantId: ctx.tenantId,
      companyId,
      jobId: job.id,
      expEpochSec,
      nonce: randomUUID(),
    });

    const presignedStorage = await this.objectStorage.createPresignedGetUrl({
      bucket: job.storageBucket,
      objectKey: job.storageObjectKey,
      contentDisposition: `attachment; filename="${job.safeFileName}"`,
      contentType: job.contentType,
      expiresInSeconds: ttlSeconds,
    });

    await this.recordAudit(
      ctx,
      companyId,
      'export.download_link.created',
      'export_job',
      job.id,
      meta,
      {
        ttlSeconds,
        expiresAt,
        fileSha256: job.fileSha256,
      },
    );

    return {
      exportJobId: job.id,
      fileName: job.safeFileName,
      contentType: job.contentType,
      fileSha256: job.fileSha256,
      expiresInSeconds: ttlSeconds,
      expiresAt,
      downloadToken,
      apiDownloadPath: `/api/v1/companies/${companyId}/exports/${job.id}/download?token=${encodeURIComponent(downloadToken)}`,
      storagePresignedUrl: presignedStorage.url,
    };
  }

  async downloadExportFile(
    ctx: AuthenticatedContext,
    companyId: string,
    jobId: string,
    token: string | undefined,
    meta: RequestMeta,
  ): Promise<{
    buffer: Buffer;
    fileName: string;
    contentType: string;
    fileSha256: string;
  }> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    if (!token) {
      throw new ForbiddenException({
        code: 'EXPORT_DOWNLOAD_TOKEN_REQUIRED',
        message: 'Süreli indirme bileti (token) zorunludur.',
      });
    }

    const claims = this.verifyDownloadTicket(token);
    if (
      !claims ||
      claims.tenantId !== ctx.tenantId ||
      claims.companyId !== companyId ||
      claims.jobId !== jobId
    ) {
      await this.recordAudit(
        ctx,
        companyId,
        'export.file.download_denied',
        'export_job',
        jobId,
        meta,
        { reason: 'INVALID_OR_SCOPE_MISMATCH_TOKEN' },
        'denied',
        'INVALID_EXPORT_DOWNLOAD_TOKEN',
      );
      throw new ForbiddenException({
        code: 'INVALID_EXPORT_DOWNLOAD_TOKEN',
        message: 'İndirme bileti geçersiz veya bu tenant/firma için yetkili değil.',
      });
    }

    const nowEpochSec = Math.floor(this.config.now().getTime() / 1000);
    if (claims.expEpochSec < nowEpochSec) {
      throw new GoneException({
        code: 'EXPORT_DOWNLOAD_LINK_EXPIRED',
        message: 'İndirme bağlantısının süresi dolmuş; yeni süreli bağlantı oluşturun.',
      });
    }

    const job = await this.getExportJob(ctx, companyId, jobId);
    if (
      job.status === 'EXPIRED_PURGED' ||
      job.purgedAt !== null ||
      !job.storageBucket ||
      !job.storageObjectKey
    ) {
      throw new GoneException({
        code: 'EXPORT_RETENTION_PURGED',
        message: 'Dışa aktarma dosyası saklama süresi sonunda silinmiştir.',
      });
    }

    const stored = await this.objectStorage.getObjectBuffer(
      job.storageBucket,
      job.storageObjectKey,
    );
    if (!stored) {
      throw new GoneException({
        code: 'EXPORT_OBJECT_MISSING',
        message: 'Dışa aktarma nesnesi depolamada bulunamadı.',
      });
    }

    await this.recordAudit(ctx, companyId, 'export.file.downloaded', 'export_job', job.id, meta, {
      fileName: job.safeFileName,
      fileSha256: job.fileSha256,
      fileSizeBytes: stored.body.length,
    });

    return {
      buffer: stored.body,
      fileName: job.safeFileName ?? 'ledgera_export.bin',
      contentType: job.contentType ?? 'application/octet-stream',
      fileSha256: job.fileSha256 ?? stored.metadata.sha256,
    };
  }

  // -------------------------------------------------------------------------
  // 5. Kullanıcı Onayıyla "Aktarıldı" İşaretleme (FAZ-10 Export Kapısıyla Entegre)
  // -------------------------------------------------------------------------

  async confirmExportImported(
    ctx: AuthenticatedContext,
    companyId: string,
    jobId: string,
    rawBody: unknown,
    meta: RequestMeta,
  ): Promise<{ job: ExportJobRecord; markedExportedDraftIds: string[] }> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const parsed = confirmExportImportedInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_IMPORT_CONFIRM_INPUT',
        message:
          'Aktarım onayı için hedef uygulama adı, açıklama ve toplam eşleşme teyidi (verifiedTotalMatch=true) zorunludur.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }
    const input = parsed.data;
    const job = await this.getExportJob(ctx, companyId, jobId);

    if (job.status === 'IMPORT_CONFIRMED') {
      return {
        job,
        markedExportedDraftIds: job.items.map((i) => i.draftId),
      };
    }
    if (job.status !== 'COMPLETED') {
      throw new ConflictException({
        code: 'EXPORT_JOB_NOT_COMPLETED',
        message: `Yalnızca tamamlanmış (COMPLETED) export işleri 'aktarıldı' olarak onaylanabilir (mevcut: ${job.status}).`,
      });
    }

    const markedExportedDraftIds: string[] = [];
    for (const item of job.items) {
      const currentDraft = await this.draftsStore.findById(ctx.tenantId, companyId, item.draftId);
      if (!currentDraft) {
        continue;
      }
      if (currentDraft.status === 'EXPORTED') {
        markedExportedDraftIds.push(currentDraft.id);
        continue;
      }
      await this.journalDraftsService.verifyAndFinalizeExportGate(
        ctx,
        companyId,
        currentDraft.id,
        {
          expectedVersion: currentDraft.version,
          targetProgram: `${job.profileCode}:${input.targetApplicationName}`,
          markExported: true,
          exportBatchId: job.id,
        },
        meta,
      );
      markedExportedDraftIds.push(currentDraft.id);
    }

    const nowIso = this.config.now().toISOString();
    const confirmedJob = await this.store.updateJob({
      ...job,
      status: 'IMPORT_CONFIRMED',
      importConfirmedByUserId: ctx.userId,
      importConfirmedAt: nowIso,
      importConfirmNote: input.confirmImportNote,
      targetApplicationName: input.targetApplicationName,
      updatedAt: nowIso,
    });

    await this.recordAudit(ctx, companyId, 'export.import_confirmed', 'export_job', job.id, meta, {
      targetApplicationName: input.targetApplicationName,
      confirmImportNote: input.confirmImportNote,
      markedExportedCount: markedExportedDraftIds.length,
      fileSha256: job.fileSha256,
    });

    return { job: confirmedJob, markedExportedDraftIds };
  }

  /**
   * Saklama süresi dolmuş export dosyalarını depolamadan siler; manifest ve audit izini korur.
   */
  async purgeExpiredExportsForCompany(
    ctx: AuthenticatedContext,
    companyId: string,
    meta: RequestMeta,
  ): Promise<{ purgedJobIds: string[]; scannedCount: number }> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const nowIso = this.config.now().toISOString();
    const expiredAll = await this.store.listExpiredJobs(nowIso);
    const scopedExpired = expiredAll.filter(
      (j) => j.tenantId === ctx.tenantId && j.companyId === companyId,
    );

    const purgedJobIds: string[] = [];
    for (const job of scopedExpired) {
      if (job.storageBucket && job.storageObjectKey) {
        await this.objectStorage.deleteObject(job.storageBucket, job.storageObjectKey);
      }
      await this.store.updateJob({
        ...job,
        status: 'EXPIRED_PURGED',
        purgedAt: nowIso,
        updatedAt: nowIso,
      });
      await this.recordAudit(
        ctx,
        companyId,
        'export.file.retention_purged',
        'export_job',
        job.id,
        meta,
        { retentionExpiresAt: job.retentionExpiresAt, fileSha256: job.fileSha256 },
      );
      purgedJobIds.push(job.id);
    }

    return { purgedJobIds, scannedCount: scopedExpired.length };
  }

  // -------------------------------------------------------------------------
  // 6. Entegrasyon Kimlikleri (Secret Manager), Gönderim, Mutabakat & Hata Kuyruğu
  // -------------------------------------------------------------------------

  private toPublicCredentialView(
    cred: IntegrationCredentialRecord,
  ): PublicIntegrationCredentialView {
    return {
      id: cred.id,
      tenantId: cred.tenantId,
      companyId: cred.companyId,
      providerCode: cred.providerCode,
      displayName: cred.displayName,
      endpointBaseUrl: cred.endpointBaseUrl,
      clientId: cred.clientId,
      secretKeyVersion: cred.secretKeyVersion,
      secretFingerprintPreview: `sha256:${cred.secretFingerprint.slice(0, 12)}...`,
      allowedScopes: cred.allowedScopes,
      status: cred.status,
      rotatedAt: cred.rotatedAt,
      revokedAt: cred.revokedAt,
      createdAt: cred.createdAt,
      updatedAt: cred.updatedAt,
    };
  }

  async upsertIntegrationCredential(
    ctx: AuthenticatedContext,
    companyId: string,
    rawBody: unknown,
    meta: RequestMeta,
  ): Promise<PublicIntegrationCredentialView> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const parsed = upsertIntegrationCredentialInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_INTEGRATION_CREDENTIAL_INPUT',
        message: 'Entegrasyon kimlik bilgileri doğrulanamadı.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }
    const input = parsed.data;
    const sealed = this.secretManager.sealSecret(ctx.tenantId, companyId, {
      clientSecret: input.clientSecret,
      apiKey: input.apiKey,
    });

    const nowIso = this.config.now().toISOString();
    const record: IntegrationCredentialRecord = {
      id: randomUUID(),
      tenantId: ctx.tenantId,
      companyId,
      providerCode: input.providerCode,
      displayName: input.displayName,
      endpointBaseUrl: input.endpointBaseUrl,
      clientId: input.clientId,
      secretCiphertext: sealed.ciphertext,
      secretKeyVersion: sealed.keyVersion,
      secretFingerprint: sealed.fingerprint,
      allowedScopes: input.allowedScopes,
      status: 'ACTIVE',
      createdByUserId: ctx.userId,
      rotatedAt: null,
      revokedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const saved = await this.store.saveCredential(record);
    await this.recordAudit(
      ctx,
      companyId,
      'integration.credential.created',
      'integration_credential',
      saved.id,
      meta,
      {
        providerCode: saved.providerCode,
        clientId: saved.clientId,
        secretKeyVersion: saved.secretKeyVersion,
        allowedScopes: saved.allowedScopes,
      },
    );

    return this.toPublicCredentialView(saved);
  }

  async listIntegrationCredentials(
    ctx: AuthenticatedContext,
    companyId: string,
  ): Promise<PublicIntegrationCredentialView[]> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const list = await this.store.listCredentials(ctx.tenantId, companyId);
    return list.map((c) => this.toPublicCredentialView(c));
  }

  async revokeIntegrationCredential(
    ctx: AuthenticatedContext,
    companyId: string,
    credentialId: string,
    meta: RequestMeta,
  ): Promise<PublicIntegrationCredentialView> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const existing = await this.store.findCredentialById(ctx.tenantId, companyId, credentialId);
    if (!existing) {
      throw new NotFoundException({
        code: 'INTEGRATION_CREDENTIAL_NOT_FOUND',
        message: 'Entegrasyon kimliği aktif firma kapsamında bulunamadı.',
      });
    }
    const nowIso = this.config.now().toISOString();
    const revoked = await this.store.saveCredential({
      ...existing,
      status: 'REVOKED',
      revokedAt: nowIso,
      updatedAt: nowIso,
    });
    await this.recordAudit(
      ctx,
      companyId,
      'integration.credential.revoked',
      'integration_credential',
      revoked.id,
      meta,
      { providerCode: revoked.providerCode },
    );
    return this.toPublicCredentialView(revoked);
  }

  async dispatchToExternalIntegration(
    ctx: AuthenticatedContext,
    companyId: string,
    rawBody: unknown,
    headerIdempotencyKey: string | undefined,
    meta: RequestMeta,
  ): Promise<{ batch: IntegrationDispatchBatchRecord; deduplicated: boolean }> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const parsed = dispatchIntegrationBatchInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_INTEGRATION_DISPATCH_INPUT',
        message: 'Harici entegrasyon gönderim girdisi doğrulanamadı.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }
    const input = parsed.data;
    const idempotencyKey = headerIdempotencyKey?.trim() || input.idempotencyKey || null;

    if (idempotencyKey) {
      const existing = await this.store.findDispatchBatchByIdempotencyKey(
        ctx.tenantId,
        companyId,
        idempotencyKey,
      );
      if (existing) {
        return { batch: existing, deduplicated: true };
      }
    }

    const adapter = this.integrationRegistry.get(input.providerCode);
    if (!adapter) {
      throw new BadRequestException({
        code: 'UNKNOWN_INTEGRATION_PROVIDER',
        message: `Bilinmeyen entegrasyon sağlayıcısı: ${input.providerCode}`,
      });
    }

    if (!adapter.liveContractVerified) {
      await this.recordAudit(
        ctx,
        companyId,
        'integration.dispatch.blocked',
        'integration_dispatch',
        input.providerCode,
        meta,
        { providerCode: input.providerCode },
        'denied',
        'LIVE_API_CONTRACT_UNVERIFIED',
      );
      throw new UnprocessableEntityException({
        code: 'LIVE_API_CONTRACT_UNVERIFIED',
        message: adapter.contractStatusNoteTr,
      });
    }

    const credential = await this.store.findCredentialById(
      ctx.tenantId,
      companyId,
      input.credentialId,
    );
    if (!credential || credential.status !== 'ACTIVE') {
      throw new ForbiddenException({
        code: 'INTEGRATION_CREDENTIAL_INACTIVE',
        message: 'Aktif ve yetkili entegrasyon kimliği bulunamadı.',
      });
    }
    if (credential.providerCode !== input.providerCode) {
      throw new BadRequestException({
        code: 'INTEGRATION_PROVIDER_CREDENTIAL_MISMATCH',
        message: 'Seçilen kimlik bilgisi hedef entegrasyon sağlayıcısıyla eşleşmiyor.',
      });
    }
    if (!credential.allowedScopes.includes('journal:write')) {
      throw new ForbiddenException({
        code: 'INTEGRATION_SCOPE_DENIED',
        message: 'Entegrasyon kimliğinde journal:write kapsamı yetkisi bulunmuyor.',
      });
    }

    let draftIdsToSend = input.draftIds;
    if (!draftIdsToSend && input.exportJobId) {
      const job = await this.getExportJob(ctx, companyId, input.exportJobId);
      draftIdsToSend = job.items.map((i) => i.draftId);
    }
    if (!draftIdsToSend || draftIdsToSend.length === 0) {
      throw new BadRequestException({
        code: 'DISPATCH_RECORDS_REQUIRED',
        message: 'Gönderilecek en az bir onaylı kayıt veya exportJobId belirtilmelidir.',
      });
    }

    const approvedDrafts = await this.selectAndVerifyApprovedDrafts({
      ctx,
      companyId,
      draftIds: draftIdsToSend,
      allowReExportOfExported: false,
      meta,
      auditActionOnDeny: 'integration.dispatch.denied',
    });
    const canonicalJournals = this.buildCanonicalJournals(approvedDrafts);

    const secret = this.secretManager.unsealSecret(
      ctx.tenantId,
      companyId,
      credential.secretCiphertext,
    );

    const batchId = randomUUID();
    const effectiveIdemKey = idempotencyKey ?? `dispatch:${batchId}`;
    let tokenRefreshCount = 0;
    let activeToken = secret.accessToken ?? '';
    if (!activeToken) {
      const issued = await adapter.refreshAccessToken({
        tenantId: ctx.tenantId,
        companyId,
        credential,
        secret,
      });
      activeToken = issued.accessToken;
      tokenRefreshCount += 1;
    }

    let outcomes: ExternalDispatchItemOutcome[] = [];
    let lastError: ExternalIntegrationError | null = null;
    const maxAttempts = input.maxRetries + 1;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const res = await adapter.sendJournals({
          tenantId: ctx.tenantId,
          companyId,
          credential,
          accessToken: activeToken,
          journals: canonicalJournals,
          idempotencyKey: effectiveIdemKey,
        });
        outcomes = [...res.itemResults];
        lastError = null;
        break;
      } catch (err) {
        if (err instanceof ExternalIntegrationError) {
          lastError = err;
          if (err.code === 'TOKEN_EXPIRED' && attempt < maxAttempts) {
            const refreshed = await adapter.refreshAccessToken({
              tenantId: ctx.tenantId,
              companyId,
              credential,
              secret,
            });
            activeToken = refreshed.accessToken;
            tokenRefreshCount += 1;
            continue;
          }
          if (err.retryable && attempt < maxAttempts) {
            continue;
          }
          break;
        }
        lastError = new ExternalIntegrationError(
          'UPSTREAM_REJECTED',
          err instanceof Error ? err.message : 'Bilinmeyen harici entegrasyon hatası.',
          false,
        );
        break;
      }
    }

    const nowIso = this.config.now().toISOString();
    if (lastError !== null) {
      outcomes = canonicalJournals.map((j) => ({
        draftId: j.draftId,
        documentNumber: j.documentNumber,
        status: 'FAILED',
        externalRefId: null,
        errorCode: lastError!.code,
        errorMessage: lastError!.message,
        retryable: lastError!.retryable,
        attempts: maxAttempts,
        totalDebit: j.totalDebit,
        totalCredit: j.totalCredit,
        currency: j.currency,
      }));
    }

    let succeededCount = 0;
    let failedCount = 0;
    let reconciledDebitMinor = 0n;
    let reconciledCreditMinor = 0n;

    for (const item of outcomes) {
      if (item.status === 'SUCCEEDED') {
        succeededCount += 1;
        reconciledDebitMinor += Money.fromString(item.totalDebit, item.currency).toMinorUnits();
        reconciledCreditMinor += Money.fromString(item.totalCredit, item.currency).toMinorUnits();
      } else {
        failedCount += 1;
        await this.store.saveErrorQueueItem({
          id: randomUUID(),
          tenantId: ctx.tenantId,
          companyId,
          batchId,
          providerCode: input.providerCode,
          credentialId: credential.id,
          draftId: item.draftId,
          errorCode: item.errorCode ?? 'DISPATCH_FAILED',
          errorMessage: item.errorMessage ?? 'Harici gönderim başarısız.',
          retryable: item.retryable,
          attemptCount: item.attempts,
          maxAttempts: Math.max(3, maxAttempts + 1),
          status: item.retryable ? 'PENDING_RETRY' : 'DEAD_LETTERED',
          lastAttemptAt: nowIso,
          resolvedAt: null,
          createdAt: nowIso,
        });
      }
    }

    const status =
      failedCount === 0 ? 'COMPLETED' : succeededCount > 0 ? 'PARTIAL_FAILED' : 'FAILED';

    const batch: IntegrationDispatchBatchRecord = {
      id: batchId,
      tenantId: ctx.tenantId,
      companyId,
      providerCode: input.providerCode,
      credentialId: credential.id,
      exportJobId: input.exportJobId ?? null,
      idempotencyKey,
      status,
      totalRequested: canonicalJournals.length,
      succeededCount,
      failedCount,
      reconciledDebit: Money.fromMinorUnits(reconciledDebitMinor, 'TRY').toFixed(),
      reconciledCredit: Money.fromMinorUnits(reconciledCreditMinor, 'TRY').toFixed(),
      tokenRefreshCount,
      itemOutcomes: outcomes,
      createdByUserId: ctx.userId,
      createdAt: nowIso,
    };

    const savedBatch = await this.store.saveDispatchBatch(batch);
    await this.recordAudit(
      ctx,
      companyId,
      'integration.dispatch.completed',
      'integration_dispatch',
      savedBatch.id,
      meta,
      {
        providerCode: savedBatch.providerCode,
        status: savedBatch.status,
        totalRequested: savedBatch.totalRequested,
        succeededCount: savedBatch.succeededCount,
        failedCount: savedBatch.failedCount,
        reconciledDebit: savedBatch.reconciledDebit,
        reconciledCredit: savedBatch.reconciledCredit,
        tokenRefreshCount: savedBatch.tokenRefreshCount,
      },
      failedCount === 0 ? 'success' : 'error',
      failedCount === 0 ? null : status,
    );

    return { batch: savedBatch, deduplicated: false };
  }

  async listDispatchBatches(
    ctx: AuthenticatedContext,
    companyId: string,
  ): Promise<IntegrationDispatchBatchRecord[]> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    return this.store.listDispatchBatches(ctx.tenantId, companyId);
  }

  async listErrorQueueItems(
    ctx: AuthenticatedContext,
    companyId: string,
    status?: IntegrationErrorQueueStatus,
  ): Promise<IntegrationErrorQueueItemRecord[]> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    return this.store.listErrorQueueItems(ctx.tenantId, companyId, status);
  }

  async retryErrorQueueItem(
    ctx: AuthenticatedContext,
    companyId: string,
    itemId: string,
    meta: RequestMeta,
  ): Promise<IntegrationErrorQueueItemRecord> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const item = await this.store.findErrorQueueItemById(ctx.tenantId, companyId, itemId);
    if (!item) {
      throw new NotFoundException({
        code: 'INTEGRATION_ERROR_QUEUE_ITEM_NOT_FOUND',
        message: 'Hata kuyruğu kaydı aktif firma kapsamında bulunamadı.',
      });
    }
    if (item.status !== 'PENDING_RETRY') {
      throw new ConflictException({
        code: 'ERROR_QUEUE_ITEM_NOT_RETRYABLE',
        message: `Hata kuyruğu kaydı yeniden denenebilir durumda değil (${item.status}).`,
      });
    }

    const adapter = this.integrationRegistry.get(item.providerCode);
    const credential = await this.store.findCredentialById(
      ctx.tenantId,
      companyId,
      item.credentialId,
    );
    if (
      !adapter ||
      !adapter.liveContractVerified ||
      !credential ||
      credential.status !== 'ACTIVE'
    ) {
      throw new ConflictException({
        code: 'INTEGRATION_RETRY_PREREQUISITE_FAILED',
        message: 'Yeniden deneme için aktif adaptör veya kimlik bilgisi hazır değil.',
      });
    }

    const drafts = await this.selectAndVerifyApprovedDrafts({
      ctx,
      companyId,
      draftIds: [item.draftId],
      allowReExportOfExported: false,
      meta,
      auditActionOnDeny: 'integration.error_queue.retry_denied',
    });
    const canonicalJournals = this.buildCanonicalJournals(drafts);
    const secret = this.secretManager.unsealSecret(
      ctx.tenantId,
      companyId,
      credential.secretCiphertext,
    );
    const issued = await adapter.refreshAccessToken({
      tenantId: ctx.tenantId,
      companyId,
      credential,
      secret,
    });

    const nextAttempt = item.attemptCount + 1;
    const nowIso = this.config.now().toISOString();

    try {
      const res = await adapter.sendJournals({
        tenantId: ctx.tenantId,
        companyId,
        credential,
        accessToken: issued.accessToken,
        journals: canonicalJournals,
        idempotencyKey: `retry:${item.id}:${nextAttempt}`,
      });
      const outcome = res.itemResults[0];
      if (outcome && outcome.status === 'SUCCEEDED') {
        const updated = await this.store.saveErrorQueueItem({
          ...item,
          attemptCount: nextAttempt,
          status: 'RETRIED_SUCCEEDED',
          lastAttemptAt: nowIso,
          resolvedAt: nowIso,
        });
        await this.recordAudit(
          ctx,
          companyId,
          'integration.error_queue.retried_succeeded',
          'integration_dispatch',
          item.id,
          meta,
          { draftId: item.draftId, externalRefId: outcome.externalRefId },
        );
        return updated;
      }

      const exhausted = nextAttempt >= item.maxAttempts || !(outcome?.retryable ?? false);
      return this.store.saveErrorQueueItem({
        ...item,
        attemptCount: nextAttempt,
        errorCode: outcome?.errorCode ?? item.errorCode,
        errorMessage: outcome?.errorMessage ?? item.errorMessage,
        status: exhausted ? 'DEAD_LETTERED' : 'PENDING_RETRY',
        lastAttemptAt: nowIso,
      });
    } catch (err) {
      const exhausted = nextAttempt >= item.maxAttempts;
      return this.store.saveErrorQueueItem({
        ...item,
        attemptCount: nextAttempt,
        errorCode: err instanceof ExternalIntegrationError ? err.code : 'RETRY_FAILED',
        errorMessage: err instanceof Error ? err.message : 'Yeniden deneme başarısız.',
        status: exhausted ? 'DEAD_LETTERED' : 'PENDING_RETRY',
        lastAttemptAt: nowIso,
      });
    }
  }
}
