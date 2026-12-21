import { createHash, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  addDraftCommentInputSchema,
  approveJournalDraftInputSchema,
  bulkApproveJournalDraftsInputSchema,
  createExportedRevisionInputSchema,
  createJournalDraftInputSchema,
  finalizeExportGateInputSchema,
  patchJournalDraftInputSchema,
  rejectJournalDraftInputSchema,
  reopenJournalDraftInputSchema,
  revokeJournalApprovalInputSchema,
  type JournalDraftStatus,
  type RecordDraftType,
} from '@ledgera/contracts';
import { AccountingRulesService } from '../accounting-rules/accounting-rules.service.js';
import {
  ACCOUNTING_RULES_STORE_TOKEN,
  type AccountingRulesStore,
} from '../accounting-rules/accounting-rules.types.js';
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
import { evaluatePermission } from '../auth/rbac.policy.js';
import { applyKeysetPagination, type CursorPageMeta } from '../common/cursor-pagination.js';
import { RESILIENCE_SERVICE_TOKEN, type ResilienceService } from '../common/resilience.service.js';
import {
  TENANT_CACHE_SERVICE_TOKEN,
  type TenantCacheService,
} from '../common/tenant-cache.service.js';
import {
  buildDraftFromEvaluation,
  buildDraftSnapshot,
  computeSnapshotHash,
  recalculateEditedDraft,
} from './draft-builder.js';
import {
  evaluateBulkApprovalPolicy,
  evaluateFinalizeExportGatePolicy,
  evaluateSingleApprovalPolicy,
} from './draft-policy.js';
import {
  ActiveDraftAlreadyExistsError,
  JOURNAL_DRAFTS_CONFIG_TOKEN,
  JOURNAL_DRAFTS_STORE_TOKEN,
  OptimisticLockConflictError,
  type BulkApproveItemResult,
  type BulkApproveResult,
  type ExportGateVerificationResult,
  type JournalDraftCommentRecord,
  type JournalDraftRecord,
  type JournalDraftRevisionRecord,
  type JournalDraftsRuntimeConfig,
  type JournalDraftsStore,
} from './journal-drafts.types.js';

@Injectable()
export class JournalDraftsService {
  constructor(
    @Inject(JOURNAL_DRAFTS_STORE_TOKEN) private readonly store: JournalDraftsStore,
    @Inject(ACCOUNTING_RULES_STORE_TOKEN)
    private readonly accountingRulesStore: AccountingRulesStore,
    private readonly accountingRulesService: AccountingRulesService,
    @Inject(IDENTITY_STORE_TOKEN) private readonly identityStore: IdentityStore,
    @Inject(AUDIT_SERVICE_TOKEN) private readonly audit: AuditService,
    @Inject(CRYPTO_SERVICE_TOKEN) private readonly crypto: CryptoService,
    @Inject(JOURNAL_DRAFTS_CONFIG_TOKEN) private readonly config: JournalDraftsRuntimeConfig,
    @Optional() @Inject(TENANT_CACHE_SERVICE_TOKEN) private readonly cache?: TenantCacheService,
    @Optional() @Inject(RESILIENCE_SERVICE_TOKEN) private readonly resilience?: ResilienceService,
  ) {}

  private async assertCompanyInTenant(tenantId: string, companyId: string): Promise<void> {
    const company = await this.identityStore.findCompanyInTenant(tenantId, companyId);
    if (!company) {
      throw new NotFoundException({
        code: 'COMPANY_NOT_FOUND',
        message: 'Firma aktif tenant kapsamında bulunamadı.',
      });
    }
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
    const membership = this.resolveActiveMembership(ctx, companyId);
    return membership?.role ?? ctx.tenantRole;
  }

  private async recordAudit(
    ctx: AuthenticatedContext,
    companyId: string,
    action: string,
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
        namespace: 'journal_drafts',
      });
    }
    return this.audit.record({
      tenantId: ctx.tenantId,
      companyId,
      actorUserId: ctx.userId,
      actorRole: this.resolveActorRole(ctx, companyId),
      action,
      resourceType: 'journal_draft',
      resourceId,
      outcome,
      reasonCode: reasonCode ?? null,
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      metadata,
    });
  }

  private async getDraftOrThrow(
    tenantId: string,
    companyId: string,
    draftId: string,
  ): Promise<JournalDraftRecord> {
    const draft = await this.store.findById(tenantId, companyId, draftId);
    if (!draft) {
      throw new NotFoundException({
        code: 'JOURNAL_DRAFT_NOT_FOUND',
        message: 'Yevmiye/kayıt taslağı aktif firma kapsamında bulunamadı.',
      });
    }
    return draft;
  }

  private handleStoreError(err: unknown): never {
    if (err instanceof OptimisticLockConflictError) {
      throw new ConflictException({
        code: 'OPTIMISTIC_LOCK_CONFLICT',
        message: err.message,
        details: [
          {
            field: 'expectedVersion',
            reason: `expected=${err.expectedVersion}, actual=${err.actualVersion}`,
          },
        ],
      });
    }
    if (err instanceof ActiveDraftAlreadyExistsError) {
      throw new ConflictException({
        code: 'ACTIVE_DRAFT_ALREADY_EXISTS',
        message: err.message,
        details: [{ field: 'documentId', reason: `existingDraftId=${err.existingDraftId}` }],
      });
    }
    if (err instanceof Error && err.message.startsWith('DRAFT_NOT_FOUND:')) {
      throw new NotFoundException({
        code: 'JOURNAL_DRAFT_NOT_FOUND',
        message: 'Yevmiye/kayıt taslağı bulunamadı.',
      });
    }
    throw err;
  }

  // -------------------------------------------------------------------------
  // 1. Taslak Oluşturma Servis Sınırı (ADR-0001 Kayıt Türü + Kural Motoru)
  // -------------------------------------------------------------------------

  async createDraft(
    ctx: AuthenticatedContext,
    companyId: string,
    rawBody: unknown,
    headerIdempotencyKey: string | undefined,
    meta: RequestMeta,
  ): Promise<{ draft: JournalDraftRecord; deduplicated: boolean }> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const parsed = createJournalDraftInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_JOURNAL_DRAFT_INPUT',
        message: 'Kayıt taslağı oluşturma girdisi doğrulanamadı.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }
    const input = parsed.data;
    const idempotencyKey = headerIdempotencyKey?.trim() || input.idempotencyKey || null;

    if (idempotencyKey) {
      const existing = await this.store.findByIdempotencyKey(
        ctx.tenantId,
        companyId,
        idempotencyKey,
      );
      if (existing) {
        return { draft: existing, deduplicated: true };
      }
    }

    // FAZ-09 deterministik kural motorunu çalıştır
    const evaluation = await this.accountingRulesService.evaluateDocument(ctx, companyId, {
      ...input.documentInput,
      documentId: input.documentId,
    });
    const chartOfAccounts = await this.accountingRulesStore.listAccounts(ctx.tenantId, companyId);

    const draft = buildDraftFromEvaluation({
      tenantId: ctx.tenantId,
      companyId,
      documentId: input.documentId,
      recordType: input.recordType,
      idempotencyKey,
      documentInput: input.documentInput,
      evaluation,
      chartOfAccounts,
      overallConfidence: input.overallConfidence,
      reconciliationOutcome: input.reconciliationStatus,
      reconciliationDifference: input.reconciliationDifference,
      regulatoryNotes: input.regulatoryNotes,
      description: input.description,
      preAccountingInvoicePayload: input.preAccountingInvoicePayload,
      dispatchNotePayload: input.dispatchNotePayload,
      actorUserId: ctx.userId,
      actorRole: this.resolveActorRole(ctx, companyId),
      correlationId: meta.correlationId,
      nowIso: this.config.now().toISOString(),
      bulkMinConfidence: this.config.bulkApprovalMinConfidence,
    });

    let result: { draft: JournalDraftRecord; deduplicated: boolean };
    try {
      result = await this.store.createDraftAtomic(draft);
    } catch (err) {
      this.handleStoreError(err);
    }

    if (!result.deduplicated) {
      await this.recordAudit(ctx, companyId, 'journal_draft.created', result.draft.id, meta, {
        documentId: result.draft.documentId,
        recordType: result.draft.recordType,
        status: result.draft.status,
        version: result.draft.version,
        revisionNumber: result.draft.revisionNumber,
        isBalanced: result.draft.isBalanced,
        totalDebit: result.draft.totalDebit,
        totalCredit: result.draft.totalCredit,
        reviewFlagCount: result.draft.reviewFlags.length,
        afterSnapshotHash: result.draft.snapshotHash,
      });
    }

    return result;
  }

  // -------------------------------------------------------------------------
  // 2. Listeleme & Detay
  // -------------------------------------------------------------------------

  async listDrafts(
    ctx: AuthenticatedContext,
    companyId: string,
    query: {
      status?: JournalDraftStatus;
      recordType?: RecordDraftType;
      documentId?: string;
      onlyLatest?: boolean;
      search?: string;
      dateFrom?: string;
      dateTo?: string;
      cursor?: string;
      limit?: number | string;
    },
  ): Promise<{
    count: number;
    drafts: JournalDraftRecord[];
    meta: CursorPageMeta;
  }> {
    this.resilience?.consumeTenantApiRateLimit(ctx.tenantId);
    await this.assertCompanyInTenant(ctx.tenantId, companyId);

    const cacheKeyHash = createHash('sha256')
      .update(
        JSON.stringify({
          s: query.status ?? null,
          rt: query.recordType ?? null,
          d: query.documentId ?? null,
          ol: Boolean(query.onlyLatest),
          q: query.search ?? null,
          df: query.dateFrom ?? null,
          dt: query.dateTo ?? null,
          c: query.cursor ?? null,
          l: query.limit ?? null,
        }),
      )
      .digest('hex')
      .slice(0, 32);

    const cached = this.cache?.get<{
      count: number;
      drafts: JournalDraftRecord[];
      meta: CursorPageMeta;
    }>({
      tenantId: ctx.tenantId,
      companyId,
      namespace: 'journal_drafts',
      key: `list:${cacheKeyHash}`,
    });
    if (cached) {
      return cached;
    }

    let drafts = await this.store.listByCompany(ctx.tenantId, companyId, query);
    if (query.dateFrom) {
      drafts = drafts.filter((d) => d.issueDate >= query.dateFrom!);
    }
    if (query.dateTo) {
      drafts = drafts.filter((d) => d.issueDate <= query.dateTo!);
    }
    if (query.search) {
      const needle = query.search.toLowerCase();
      drafts = drafts.filter(
        (d) =>
          d.documentNumber.toLowerCase().includes(needle) ||
          d.description.toLowerCase().includes(needle) ||
          d.id.toLowerCase().includes(needle),
      );
    }

    const paged = applyKeysetPagination(drafts, {
      scope: { tenantId: ctx.tenantId, companyId, resource: 'journal_drafts' },
      limit: query.limit,
      cursor: query.cursor,
      getCreatedAtIso: (d) => d.createdAt,
      getId: (d) => d.id,
    });

    const response = {
      count: paged.items.length,
      drafts: paged.items,
      meta: paged.meta,
    };

    this.cache?.set(
      {
        tenantId: ctx.tenantId,
        companyId,
        namespace: 'journal_drafts',
        key: `list:${cacheKeyHash}`,
      },
      response,
      15_000,
    );

    return response;
  }

  async getDraft(
    ctx: AuthenticatedContext,
    companyId: string,
    draftId: string,
  ): Promise<JournalDraftRecord> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    return this.getDraftOrThrow(ctx.tenantId, companyId, draftId);
  }

  // -------------------------------------------------------------------------
  // 3. Kullanıcı Düzeltmesi (Optimistic Locking + Öncesi/Sonrası Audit)
  // -------------------------------------------------------------------------

  async editDraft(
    ctx: AuthenticatedContext,
    companyId: string,
    draftId: string,
    rawBody: unknown,
    meta: RequestMeta,
  ): Promise<JournalDraftRecord> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const parsed = patchJournalDraftInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_JOURNAL_DRAFT_EDIT',
        message: 'Taslak düzeltme verileri doğrulanamadı.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }
    const input = parsed.data;
    const existing = await this.getDraftOrThrow(ctx.tenantId, companyId, draftId);

    if (existing.recordType !== 'JOURNAL_ENTRY') {
      throw new UnprocessableEntityException({
        code: 'NON_JOURNAL_DRAFT_NOT_EDITABLE_AS_JOURNAL',
        message: `Kayıt türü (${existing.recordType}) yevmiye satırı olarak düzenlenemez.`,
      });
    }

    if (existing.status === 'APPROVED') {
      throw new ConflictException({
        code: 'APPROVED_DRAFT_LOCKED',
        message: 'Onaylanmış fiş doğrudan düzenlenemez; önce onayı geri alın (revoke-approval).',
      });
    }

    if (existing.status === 'EXPORTED') {
      throw new ConflictException({
        code: 'EXPORTED_DRAFT_IMMUTABLE_OPEN_NEW_REVISION',
        message:
          'Dışa aktarılmış kayıt değiştirilemez; uyarıyı onaylayarak yeni sürüm (new-revision) açmalısınız.',
      });
    }

    if (existing.status === 'REJECTED' || existing.status === 'SUPERSEDED') {
      throw new ConflictException({
        code: 'DRAFT_STATUS_NOT_EDITABLE',
        message: `Mevcut durumdaki (${existing.status}) taslak doğrudan düzenlenemez.`,
      });
    }

    const chartOfAccounts = await this.accountingRulesStore.listAccounts(ctx.tenantId, companyId);
    const actorRole = this.resolveActorRole(ctx, companyId);
    const nowIso = this.config.now().toISOString();

    let beforeHash = '';
    let beforeTotalDebit = '';
    let updated: JournalDraftRecord;

    try {
      updated = await this.store.compareAndSwapDraft(
        ctx.tenantId,
        companyId,
        draftId,
        input.expectedVersion,
        (current) => {
          if (current.status !== 'DRAFT' && current.status !== 'IN_REVIEW') {
            throw new ConflictException({
              code: 'DRAFT_STATUS_CHANGED_CONCURRENTLY',
              message: `Taslak eşzamanlı olarak ${current.status} durumuna geçti.`,
            });
          }
          const beforeSnapshot = buildDraftSnapshot(current);
          beforeHash = current.snapshotHash;
          beforeTotalDebit = current.totalDebit;

          const recalc = recalculateEditedDraft({
            current,
            editedLines: input.lines,
            description: input.description,
            chartOfAccounts,
            bulkMinConfidence: this.config.bulkApprovalMinConfidence,
          });

          const nextVersion = current.version + 1;
          const nextStatus: JournalDraftStatus =
            recalc.balance.balanced && recalc.reviewFlags.length === 0 ? 'DRAFT' : 'IN_REVIEW';

          const nextDraftBase: Omit<JournalDraftRecord, 'snapshotHash' | 'revisions'> = {
            ...current,
            status: nextStatus,
            version: nextVersion,
            description: recalc.description,
            lines: recalc.lines,
            totalDebit: recalc.balance.totalDebit,
            totalCredit: recalc.balance.totalCredit,
            balanceDifference: recalc.balance.difference,
            isBalanced: recalc.balance.balanced,
            reviewFlags: recalc.reviewFlags,
            updatedByUserId: ctx.userId,
            updatedAt: nowIso,
            comments: input.regulatoryResolutionNote
              ? [
                  ...current.comments,
                  {
                    id: randomUUID(),
                    tenantId: ctx.tenantId,
                    companyId,
                    draftId: current.id,
                    category: 'REGULATORY_NOTE',
                    body: input.regulatoryResolutionNote,
                    authorUserId: ctx.userId,
                    authorRole: actorRole,
                    createdAt: nowIso,
                  },
                ]
              : current.comments,
          };

          const afterSnapshot = buildDraftSnapshot(nextDraftBase);
          const afterHash = computeSnapshotHash(afterSnapshot);
          const revision: JournalDraftRevisionRecord = {
            id: randomUUID(),
            tenantId: ctx.tenantId,
            companyId,
            draftId: current.id,
            actionType: 'EDITED',
            versionBefore: current.version,
            versionAfter: nextVersion,
            statusBefore: current.status,
            statusAfter: nextStatus,
            beforeSnapshotHash: beforeHash,
            afterSnapshotHash: afterHash,
            beforeSnapshot,
            afterSnapshot,
            reason: input.reason,
            actorUserId: ctx.userId,
            actorRole,
            correlationId: meta.correlationId,
            createdAt: nowIso,
          };

          return {
            ...nextDraftBase,
            snapshotHash: afterHash,
            revisions: [...current.revisions, revision],
          };
        },
      );
    } catch (err) {
      this.handleStoreError(err);
    }

    await this.recordAudit(ctx, companyId, 'journal_draft.edited', updated.id, meta, {
      versionBefore: input.expectedVersion,
      versionAfter: updated.version,
      beforeTotalDebit,
      afterTotalDebit: updated.totalDebit,
      isBalanced: updated.isBalanced,
      beforeSnapshotHash: beforeHash,
      afterSnapshotHash: updated.snapshotHash,
      reason: input.reason,
    });

    return updated;
  }

  // -------------------------------------------------------------------------
  // 4. Açıklama / İnceleme Notu Ekleme
  // -------------------------------------------------------------------------

  async addComment(
    ctx: AuthenticatedContext,
    companyId: string,
    draftId: string,
    rawBody: unknown,
    meta: RequestMeta,
  ): Promise<JournalDraftCommentRecord> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const parsed = addDraftCommentInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_DRAFT_COMMENT',
        message: 'Açıklama metni doğrulanamadı.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }

    const existing = await this.getDraftOrThrow(ctx.tenantId, companyId, draftId);
    const nowIso = this.config.now().toISOString();
    const actorRole = this.resolveActorRole(ctx, companyId);
    const comment: JournalDraftCommentRecord = {
      id: randomUUID(),
      tenantId: ctx.tenantId,
      companyId,
      draftId,
      category: parsed.data.category,
      body: parsed.data.body,
      authorUserId: ctx.userId,
      authorRole: actorRole,
      createdAt: nowIso,
    };

    try {
      await this.store.compareAndSwapDraft(
        ctx.tenantId,
        companyId,
        draftId,
        existing.version,
        (current) => ({
          ...current,
          version: current.version + 1,
          updatedByUserId: ctx.userId,
          updatedAt: nowIso,
          comments: [...current.comments, comment],
        }),
      );
    } catch (err) {
      this.handleStoreError(err);
    }

    await this.recordAudit(ctx, companyId, 'journal_draft.comment.added', draftId, meta, {
      commentId: comment.id,
      category: comment.category,
    });

    return comment;
  }

  // -------------------------------------------------------------------------
  // 5. Tekil İnsan Onayı (Sunucu Kapısı + Tutar Limiti + Optimistic Locking)
  // -------------------------------------------------------------------------

  private async assertApprovePermissionForAmount(
    ctx: AuthenticatedContext,
    companyId: string,
    draft: JournalDraftRecord,
    meta: RequestMeta,
  ): Promise<{ allowed: boolean; reasonCode?: string }> {
    const membership = this.resolveActiveMembership(ctx, companyId);
    const decision = evaluatePermission({
      tenantRole: ctx.tenantRole,
      companyMembership: membership,
      permission: 'draft:approve',
      amountDecimal: draft.totalDebit,
      currency: draft.currency,
    });

    if (!decision.allowed) {
      await this.recordAudit(
        ctx,
        companyId,
        'journal_draft.approve.denied',
        draft.id,
        meta,
        {
          totalDebit: draft.totalDebit,
          currency: draft.currency,
        },
        'denied',
        decision.reasonCode ?? 'FORBIDDEN_APPROVE',
      );
    }
    return decision;
  }

  async approveDraft(
    ctx: AuthenticatedContext,
    companyId: string,
    draftId: string,
    rawBody: unknown,
    meta: RequestMeta,
  ): Promise<JournalDraftRecord> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const parsed = approveJournalDraftInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_APPROVE_INPUT',
        message: 'Onay isteği doğrulanamadı.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }
    const input = parsed.data;
    const current = await this.getDraftOrThrow(ctx.tenantId, companyId, draftId);

    // 1. Sunucu tarafı rol + tutar eşiği yetki kontrolü
    const perm = await this.assertApprovePermissionForAmount(ctx, companyId, current, meta);
    if (!perm.allowed) {
      throw new ForbiddenException({
        code: perm.reasonCode ?? 'FORBIDDEN_APPROVE',
        message: 'Bu tutardaki fiş taslağını onaylama yetkiniz bulunmuyor.',
      });
    }

    // 2. Sunucu tarafı domain + borç=alacak + bayrak + mevzuat onayı politikası
    const policy = evaluateSingleApprovalPolicy(current, {
      acknowledgeRegulatoryDecisions: input.acknowledgeRegulatoryDecisions,
    });
    if (!policy.allowed) {
      await this.recordAudit(
        ctx,
        companyId,
        'journal_draft.approve.denied',
        current.id,
        meta,
        {
          status: current.status,
          isBalanced: current.isBalanced,
          recordType: current.recordType,
        },
        'denied',
        policy.reasonCode,
      );
      if (
        policy.reasonCode === 'DRAFT_ALREADY_APPROVED' ||
        policy.reasonCode === 'DRAFT_ALREADY_EXPORTED' ||
        policy.reasonCode === 'DRAFT_REJECTED_MUST_REOPEN' ||
        policy.reasonCode === 'DRAFT_SUPERSEDED'
      ) {
        throw new ConflictException({
          code: policy.reasonCode,
          message: policy.messageTr,
        });
      }
      throw new UnprocessableEntityException({
        code: policy.reasonCode ?? 'APPROVAL_POLICY_REJECTED',
        message: policy.messageTr,
      });
    }

    const nowIso = this.config.now().toISOString();
    const actorRole = this.resolveActorRole(ctx, companyId);
    let beforeHash = '';
    let approved: JournalDraftRecord;

    try {
      approved = await this.store.compareAndSwapDraft(
        ctx.tenantId,
        companyId,
        draftId,
        input.expectedVersion,
        (latest) => {
          // Atomik kritik bölgede yeniden doğrula (çift onay yarış koşuluna karşı)
          const recheck = evaluateSingleApprovalPolicy(latest, {
            acknowledgeRegulatoryDecisions: input.acknowledgeRegulatoryDecisions,
          });
          if (!recheck.allowed) {
            throw new ConflictException({
              code: recheck.reasonCode ?? 'CONCURRENT_APPROVAL_REJECTED',
              message: recheck.messageTr,
            });
          }

          const beforeSnapshot = buildDraftSnapshot(latest);
          beforeHash = latest.snapshotHash;
          const nextVersion = latest.version + 1;

          const nextDraftBase: Omit<JournalDraftRecord, 'snapshotHash' | 'revisions'> = {
            ...latest,
            status: 'APPROVED',
            version: nextVersion,
            updatedByUserId: ctx.userId,
            updatedAt: nowIso,
            approvedByUserId: ctx.userId,
            approvedAt: nowIso,
            approvalReason: input.reason,
            rejectedByUserId: null,
            rejectedAt: null,
            rejectionReason: null,
          };

          const afterSnapshot = buildDraftSnapshot(nextDraftBase);
          const afterHash = computeSnapshotHash(afterSnapshot);
          const revision: JournalDraftRevisionRecord = {
            id: randomUUID(),
            tenantId: ctx.tenantId,
            companyId,
            draftId: latest.id,
            actionType: 'APPROVED',
            versionBefore: latest.version,
            versionAfter: nextVersion,
            statusBefore: latest.status,
            statusAfter: 'APPROVED',
            beforeSnapshotHash: beforeHash,
            afterSnapshotHash: afterHash,
            beforeSnapshot,
            afterSnapshot,
            reason: input.reason,
            actorUserId: ctx.userId,
            actorRole,
            correlationId: meta.correlationId,
            createdAt: nowIso,
          };

          return {
            ...nextDraftBase,
            snapshotHash: afterHash,
            revisions: [...latest.revisions, revision],
          };
        },
      );
    } catch (err) {
      if (err instanceof OptimisticLockConflictError) {
        await this.recordAudit(
          ctx,
          companyId,
          'journal_draft.approve.conflict',
          draftId,
          meta,
          { expectedVersion: err.expectedVersion, actualVersion: err.actualVersion },
          'denied',
          'OPTIMISTIC_LOCK_CONFLICT',
        );
      }
      this.handleStoreError(err);
    }

    await this.recordAudit(ctx, companyId, 'journal_draft.approved', approved.id, meta, {
      versionBefore: input.expectedVersion,
      versionAfter: approved.version,
      revisionNumber: approved.revisionNumber,
      totalDebit: approved.totalDebit,
      totalCredit: approved.totalCredit,
      currency: approved.currency,
      beforeSnapshotHash: beforeHash,
      afterSnapshotHash: approved.snapshotHash,
      reason: input.reason,
      acknowledgeRegulatoryDecisions: input.acknowledgeRegulatoryDecisions,
    });

    return approved;
  }

  // -------------------------------------------------------------------------
  // 6. Reddetme & Yeniden İncelemeye Alma
  // -------------------------------------------------------------------------

  async rejectDraft(
    ctx: AuthenticatedContext,
    companyId: string,
    draftId: string,
    rawBody: unknown,
    meta: RequestMeta,
  ): Promise<JournalDraftRecord> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const parsed = rejectJournalDraftInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_REJECT_INPUT',
        message: 'Reddetme gerekçesi en az 5 karakter olmalıdır.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }
    const input = parsed.data;
    const existing = await this.getDraftOrThrow(ctx.tenantId, companyId, draftId);
    if (existing.status !== 'DRAFT' && existing.status !== 'IN_REVIEW') {
      throw new ConflictException({
        code: 'DRAFT_CANNOT_BE_REJECTED_IN_CURRENT_STATUS',
        message: `Mevcut durumdaki (${existing.status}) taslak reddedilemez.`,
      });
    }

    const nowIso = this.config.now().toISOString();
    const actorRole = this.resolveActorRole(ctx, companyId);
    let beforeHash = '';
    let rejected: JournalDraftRecord;

    try {
      rejected = await this.store.compareAndSwapDraft(
        ctx.tenantId,
        companyId,
        draftId,
        input.expectedVersion,
        (current) => {
          if (current.status !== 'DRAFT' && current.status !== 'IN_REVIEW') {
            throw new ConflictException({
              code: 'DRAFT_CANNOT_BE_REJECTED_IN_CURRENT_STATUS',
              message: `Taslak eşzamanlı olarak ${current.status} durumuna geçti.`,
            });
          }
          const beforeSnapshot = buildDraftSnapshot(current);
          beforeHash = current.snapshotHash;
          const nextVersion = current.version + 1;

          const nextDraftBase: Omit<JournalDraftRecord, 'snapshotHash' | 'revisions'> = {
            ...current,
            status: 'REJECTED',
            version: nextVersion,
            updatedByUserId: ctx.userId,
            updatedAt: nowIso,
            rejectedByUserId: ctx.userId,
            rejectedAt: nowIso,
            rejectionReason: input.reason,
            comments: [
              ...current.comments,
              {
                id: randomUUID(),
                tenantId: ctx.tenantId,
                companyId,
                draftId: current.id,
                category: 'REJECTION_NOTE',
                body: input.reason,
                authorUserId: ctx.userId,
                authorRole: actorRole,
                createdAt: nowIso,
              },
            ],
          };

          const afterSnapshot = buildDraftSnapshot(nextDraftBase);
          const afterHash = computeSnapshotHash(afterSnapshot);
          const revision: JournalDraftRevisionRecord = {
            id: randomUUID(),
            tenantId: ctx.tenantId,
            companyId,
            draftId: current.id,
            actionType: 'REJECTED',
            versionBefore: current.version,
            versionAfter: nextVersion,
            statusBefore: current.status,
            statusAfter: 'REJECTED',
            beforeSnapshotHash: beforeHash,
            afterSnapshotHash: afterHash,
            beforeSnapshot,
            afterSnapshot,
            reason: input.reason,
            actorUserId: ctx.userId,
            actorRole,
            correlationId: meta.correlationId,
            createdAt: nowIso,
          };

          return {
            ...nextDraftBase,
            snapshotHash: afterHash,
            revisions: [...current.revisions, revision],
          };
        },
      );
    } catch (err) {
      this.handleStoreError(err);
    }

    await this.recordAudit(ctx, companyId, 'journal_draft.rejected', rejected.id, meta, {
      versionBefore: input.expectedVersion,
      versionAfter: rejected.version,
      beforeSnapshotHash: beforeHash,
      afterSnapshotHash: rejected.snapshotHash,
      reason: input.reason,
    });

    return rejected;
  }

  async reopenDraft(
    ctx: AuthenticatedContext,
    companyId: string,
    draftId: string,
    rawBody: unknown,
    meta: RequestMeta,
  ): Promise<JournalDraftRecord> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const parsed = reopenJournalDraftInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_REOPEN_INPUT',
        message: 'Yeniden inceleme gerekçesi en az 5 karakter olmalıdır.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }
    const input = parsed.data;
    const existing = await this.getDraftOrThrow(ctx.tenantId, companyId, draftId);
    if (existing.status !== 'REJECTED') {
      throw new ConflictException({
        code: 'ONLY_REJECTED_DRAFT_CAN_REOPEN',
        message: `Yalnızca REJECTED taslak yeniden incelemeye alınabilir (mevcut: ${existing.status}).`,
      });
    }

    const nowIso = this.config.now().toISOString();
    const actorRole = this.resolveActorRole(ctx, companyId);
    let beforeHash = '';
    let reopened: JournalDraftRecord;

    try {
      reopened = await this.store.compareAndSwapDraft(
        ctx.tenantId,
        companyId,
        draftId,
        input.expectedVersion,
        (current) => {
          if (current.status !== 'REJECTED') {
            throw new ConflictException({
              code: 'ONLY_REJECTED_DRAFT_CAN_REOPEN',
              message: `Taslak eşzamanlı olarak ${current.status} durumuna geçti.`,
            });
          }
          const beforeSnapshot = buildDraftSnapshot(current);
          beforeHash = current.snapshotHash;
          const nextVersion = current.version + 1;

          const nextDraftBase: Omit<JournalDraftRecord, 'snapshotHash' | 'revisions'> = {
            ...current,
            status: 'IN_REVIEW',
            version: nextVersion,
            updatedByUserId: ctx.userId,
            updatedAt: nowIso,
            rejectedByUserId: null,
            rejectedAt: null,
            rejectionReason: null,
          };

          const afterSnapshot = buildDraftSnapshot(nextDraftBase);
          const afterHash = computeSnapshotHash(afterSnapshot);
          const revision: JournalDraftRevisionRecord = {
            id: randomUUID(),
            tenantId: ctx.tenantId,
            companyId,
            draftId: current.id,
            actionType: 'REOPENED',
            versionBefore: current.version,
            versionAfter: nextVersion,
            statusBefore: current.status,
            statusAfter: 'IN_REVIEW',
            beforeSnapshotHash: beforeHash,
            afterSnapshotHash: afterHash,
            beforeSnapshot,
            afterSnapshot,
            reason: input.reason,
            actorUserId: ctx.userId,
            actorRole,
            correlationId: meta.correlationId,
            createdAt: nowIso,
          };

          return {
            ...nextDraftBase,
            snapshotHash: afterHash,
            revisions: [...current.revisions, revision],
          };
        },
      );
    } catch (err) {
      this.handleStoreError(err);
    }

    await this.recordAudit(ctx, companyId, 'journal_draft.reopened', reopened.id, meta, {
      versionBefore: input.expectedVersion,
      versionAfter: reopened.version,
      beforeSnapshotHash: beforeHash,
      afterSnapshotHash: reopened.snapshotHash,
      reason: input.reason,
    });

    return reopened;
  }

  // -------------------------------------------------------------------------
  // 7. [EK] Onayı Geri Al / Yeniden Aç (Dışa Aktarmaya Kadar) + Versiyonlama
  // -------------------------------------------------------------------------

  async revokeApproval(
    ctx: AuthenticatedContext,
    companyId: string,
    draftId: string,
    rawBody: unknown,
    meta: RequestMeta,
  ): Promise<JournalDraftRecord> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const parsed = revokeJournalApprovalInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_REVOKE_APPROVAL_INPUT',
        message: 'Onay geri alma gerekçesi en az 5 karakter olmalıdır.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }
    const input = parsed.data;
    const existing = await this.getDraftOrThrow(ctx.tenantId, companyId, draftId);

    if (existing.status === 'EXPORTED') {
      throw new ConflictException({
        code: 'EXPORTED_CANNOT_REVOKE_OPEN_NEW_REVISION',
        message:
          'Bu kayıt dışa aktarıldı; onay geri alınamaz. Değişiklik gerekiyorsa uyarıyı onaylayıp yeni sürüm (new-revision) oluşturun.',
      });
    }

    if (existing.status !== 'APPROVED') {
      throw new ConflictException({
        code: 'ONLY_APPROVED_CAN_BE_REVOKED',
        message: `Yalnızca APPROVED durumundaki kaydın onayı geri alınabilir (mevcut: ${existing.status}).`,
      });
    }

    const nowIso = this.config.now().toISOString();
    const actorRole = this.resolveActorRole(ctx, companyId);
    let beforeHash = '';
    let revoked: JournalDraftRecord;

    try {
      revoked = await this.store.compareAndSwapDraft(
        ctx.tenantId,
        companyId,
        draftId,
        input.expectedVersion,
        (current) => {
          if (current.status !== 'APPROVED') {
            throw new ConflictException({
              code: 'ONLY_APPROVED_CAN_BE_REVOKED',
              message: `Kayıt eşzamanlı olarak ${current.status} durumuna geçti.`,
            });
          }
          const beforeSnapshot = buildDraftSnapshot(current);
          beforeHash = current.snapshotHash;
          const nextVersion = current.version + 1;

          const nextDraftBase: Omit<JournalDraftRecord, 'snapshotHash' | 'revisions'> = {
            ...current,
            status: 'IN_REVIEW',
            version: nextVersion,
            revisionNumber: current.revisionNumber + 1,
            updatedByUserId: ctx.userId,
            updatedAt: nowIso,
            approvedByUserId: null,
            approvedAt: null,
            approvalReason: null,
          };

          const afterSnapshot = buildDraftSnapshot(nextDraftBase);
          const afterHash = computeSnapshotHash(afterSnapshot);
          const revision: JournalDraftRevisionRecord = {
            id: randomUUID(),
            tenantId: ctx.tenantId,
            companyId,
            draftId: current.id,
            actionType: 'APPROVAL_REVOKED',
            versionBefore: current.version,
            versionAfter: nextVersion,
            statusBefore: current.status,
            statusAfter: 'IN_REVIEW',
            beforeSnapshotHash: beforeHash,
            afterSnapshotHash: afterHash,
            beforeSnapshot,
            afterSnapshot,
            reason: input.reason,
            actorUserId: ctx.userId,
            actorRole,
            correlationId: meta.correlationId,
            createdAt: nowIso,
          };

          return {
            ...nextDraftBase,
            snapshotHash: afterHash,
            revisions: [...current.revisions, revision],
          };
        },
      );
    } catch (err) {
      this.handleStoreError(err);
    }

    await this.recordAudit(ctx, companyId, 'journal_draft.approval_revoked', revoked.id, meta, {
      versionBefore: input.expectedVersion,
      versionAfter: revoked.version,
      revisionNumber: revoked.revisionNumber,
      beforeSnapshotHash: beforeHash,
      afterSnapshotHash: revoked.snapshotHash,
      reason: input.reason,
    });

    return revoked;
  }

  // -------------------------------------------------------------------------
  // 8. [EK] Dışa Aktarılmış Kayıt Değişirse Uyarı + Yeni Sürüm Üretimi
  // -------------------------------------------------------------------------

  async createRevisionFromExported(
    ctx: AuthenticatedContext,
    companyId: string,
    exportedDraftId: string,
    rawBody: unknown,
    meta: RequestMeta,
  ): Promise<{
    warningCode: 'EXPORTED_RECORD_MODIFICATION_WARNING';
    warningMessageTr: string;
    previousExportedDraft: JournalDraftRecord;
    newRevisionDraft: JournalDraftRecord;
  }> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const parsed = createExportedRevisionInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'EXPORTED_WARNING_ACKNOWLEDGEMENT_REQUIRED',
        message:
          'Dışa aktarılmış kayıtta yeni sürüm açmak için acknowledgeExportedWarning=true ve en az 5 karakter gerekçe zorunludur.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }
    const input = parsed.data;
    const existing = await this.getDraftOrThrow(ctx.tenantId, companyId, exportedDraftId);

    if (existing.status !== 'EXPORTED') {
      throw new ConflictException({
        code: 'ONLY_EXPORTED_DRAFT_REQUIRES_NEW_REVISION',
        message: `Yeni sürüm akışı yalnızca EXPORTED kayıtlar içindir (mevcut: ${existing.status}).`,
      });
    }

    if (!existing.isLatestRevision) {
      throw new ConflictException({
        code: 'EXPORTED_DRAFT_ALREADY_SUPERSEDED',
        message: 'Bu dışa aktarılmış kayıt için zaten yeni bir sürüm açılmış.',
      });
    }

    const nowIso = this.config.now().toISOString();
    const actorRole = this.resolveActorRole(ctx, companyId);
    const newDraftId = randomUUID();

    let pair: {
      previousExportedDraft: JournalDraftRecord;
      newRevisionDraft: JournalDraftRecord;
    };

    try {
      pair = await this.store.openRevisionFromExportedAtomic(
        ctx.tenantId,
        companyId,
        exportedDraftId,
        input.expectedVersion,
        (exported) => {
          if (exported.status !== 'EXPORTED' || !exported.isLatestRevision) {
            throw new ConflictException({
              code: 'EXPORTED_DRAFT_ALREADY_SUPERSEDED',
              message: 'Dışa aktarılmış kayıt eşzamanlı olarak yeni sürümle değiştirilmiş.',
            });
          }

          const updatedExported: JournalDraftRecord = {
            ...exported,
            isLatestRevision: false,
            version: exported.version + 1,
            updatedAt: nowIso,
          };

          const clonedLines = exported.lines.map((line) => ({
            ...line,
            id: randomUUID(),
          }));

          const newRevNumber = exported.revisionNumber + 1;
          const newBase: Omit<JournalDraftRecord, 'snapshotHash' | 'revisions'> = {
            ...exported,
            id: newDraftId,
            status: 'IN_REVIEW',
            revisionNumber: newRevNumber,
            supersedesDraftId: exported.id,
            isLatestRevision: true,
            version: 1,
            idempotencyKey: null,
            lines: clonedLines,
            updatedByUserId: ctx.userId,
            createdByUserId: ctx.userId,
            approvedByUserId: null,
            approvedAt: null,
            approvalReason: null,
            rejectedByUserId: null,
            rejectedAt: null,
            rejectionReason: null,
            exportedAt: null,
            exportedByUserId: null,
            exportBatchId: null,
            exportedWarningAcknowledged: true,
            createdAt: nowIso,
            updatedAt: nowIso,
            comments: [
              {
                id: randomUUID(),
                tenantId: ctx.tenantId,
                companyId,
                draftId: newDraftId,
                category: 'REVIEW_NOTE',
                body: `Dışa aktarılmış v${exported.revisionNumber} kaydından yeni sürüm (v${newRevNumber}) açıldı: ${input.reason}`,
                authorUserId: ctx.userId,
                authorRole: actorRole,
                createdAt: nowIso,
              },
            ],
          };

          const beforeSnapshot = buildDraftSnapshot(exported);
          const afterSnapshot = buildDraftSnapshot(newBase);
          const afterHash = computeSnapshotHash(afterSnapshot);

          const revRecord: JournalDraftRevisionRecord = {
            id: randomUUID(),
            tenantId: ctx.tenantId,
            companyId,
            draftId: newDraftId,
            actionType: 'REVISION_OPENED_FROM_EXPORTED',
            versionBefore: exported.version,
            versionAfter: 1,
            statusBefore: 'EXPORTED',
            statusAfter: 'IN_REVIEW',
            beforeSnapshotHash: exported.snapshotHash,
            afterSnapshotHash: afterHash,
            beforeSnapshot,
            afterSnapshot,
            reason: input.reason,
            actorUserId: ctx.userId,
            actorRole,
            correlationId: meta.correlationId,
            createdAt: nowIso,
          };

          return {
            updatedExported,
            newRevision: {
              ...newBase,
              snapshotHash: afterHash,
              revisions: [revRecord],
            },
          };
        },
      );
    } catch (err) {
      this.handleStoreError(err);
    }

    await this.recordAudit(
      ctx,
      companyId,
      'journal_draft.exported_revision_opened',
      pair.newRevisionDraft.id,
      meta,
      {
        supersedesDraftId: pair.previousExportedDraft.id,
        previousRevisionNumber: pair.previousExportedDraft.revisionNumber,
        newRevisionNumber: pair.newRevisionDraft.revisionNumber,
        beforeSnapshotHash: pair.previousExportedDraft.snapshotHash,
        afterSnapshotHash: pair.newRevisionDraft.snapshotHash,
        reason: input.reason,
      },
    );

    return {
      warningCode: 'EXPORTED_RECORD_MODIFICATION_WARNING',
      warningMessageTr: `Dışa aktarılmış v${pair.previousExportedDraft.revisionNumber} kaydı korunarak yeni v${pair.newRevisionDraft.revisionNumber} inceleme sürümü açıldı. Hedef muhasebe programındaki önceki aktarımı kontrol etmelisiniz.`,
      previousExportedDraft: pair.previousExportedDraft,
      newRevisionDraft: pair.newRevisionDraft,
    };
  }

  // -------------------------------------------------------------------------
  // 9. [EK] Toplu Onay: Sunucu Tarafında Kayıt Başına Doğrulama + Kayıt Kayıt Audit
  // -------------------------------------------------------------------------

  async bulkApproveDrafts(
    ctx: AuthenticatedContext,
    companyId: string,
    rawBody: unknown,
    meta: RequestMeta,
  ): Promise<BulkApproveResult> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const parsed = bulkApproveJournalDraftsInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_BULK_APPROVE_INPUT',
        message: 'Toplu onay isteği doğrulanamadı.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }

    const input = parsed.data;
    const bulkBatchId = randomUUID();
    const actorRole = this.resolveActorRole(ctx, companyId);
    const results: BulkApproveItemResult[] = [];
    let approvedCount = 0;
    let rejectedCount = 0;

    for (const item of input.items) {
      const current = await this.store.findById(ctx.tenantId, companyId, item.draftId);
      if (!current) {
        const auditEntry = await this.recordAudit(
          ctx,
          companyId,
          'journal_draft.bulk_approve.item_denied',
          item.draftId,
          meta,
          { bulkBatchId },
          'denied',
          'JOURNAL_DRAFT_NOT_FOUND',
        );
        rejectedCount += 1;
        results.push({
          draftId: item.draftId,
          status: 'REJECTED',
          reasonCode: 'JOURNAL_DRAFT_NOT_FOUND',
          messageTr: 'Kayıt aktif firma kapsamında bulunamadı.',
          newVersion: null,
          auditEventId: auditEntry.id,
        });
        continue;
      }

      // 1. Kayıt başına rol + tutar yetkisi
      const perm = await this.assertApprovePermissionForAmount(ctx, companyId, current, meta);
      if (!perm.allowed) {
        const auditEntry = await this.recordAudit(
          ctx,
          companyId,
          'journal_draft.bulk_approve.item_denied',
          current.id,
          meta,
          { bulkBatchId, totalDebit: current.totalDebit, currency: current.currency },
          'denied',
          perm.reasonCode ?? 'FORBIDDEN_APPROVE',
        );
        rejectedCount += 1;
        results.push({
          draftId: current.id,
          status: 'REJECTED',
          reasonCode: perm.reasonCode ?? 'FORBIDDEN_APPROVE',
          messageTr: 'Bu kaydın tutarı veya rolünüz onay yetkisi dışında.',
          newVersion: null,
          auditEventId: auditEntry.id,
        });
        continue;
      }

      // 2. Kayıt başına toplu onay eşik ve kural kontrolü
      const policy = evaluateBulkApprovalPolicy(current, this.config.bulkApprovalMinConfidence);
      if (!policy.allowed) {
        const auditEntry = await this.recordAudit(
          ctx,
          companyId,
          'journal_draft.bulk_approve.item_denied',
          current.id,
          meta,
          {
            bulkBatchId,
            overallConfidence: current.overallConfidence,
            isBalanced: current.isBalanced,
            reviewFlagCount: current.reviewFlags.length,
          },
          'denied',
          policy.reasonCode,
        );
        rejectedCount += 1;
        results.push({
          draftId: current.id,
          status: 'REJECTED',
          reasonCode: policy.reasonCode,
          messageTr: policy.messageTr,
          newVersion: null,
          auditEventId: auditEntry.id,
        });
        continue;
      }

      const nowIso = this.config.now().toISOString();
      let beforeHash = '';

      try {
        const approved = await this.store.compareAndSwapDraft(
          ctx.tenantId,
          companyId,
          current.id,
          item.expectedVersion,
          (latest) => {
            const recheck = evaluateBulkApprovalPolicy(
              latest,
              this.config.bulkApprovalMinConfidence,
            );
            if (!recheck.allowed) {
              throw new Error(`POLICY_CHANGED:${recheck.reasonCode ?? 'REJECTED'}`);
            }

            const beforeSnapshot = buildDraftSnapshot(latest);
            beforeHash = latest.snapshotHash;
            const nextVersion = latest.version + 1;

            const nextBase: Omit<JournalDraftRecord, 'snapshotHash' | 'revisions'> = {
              ...latest,
              status: 'APPROVED',
              version: nextVersion,
              updatedByUserId: ctx.userId,
              updatedAt: nowIso,
              approvedByUserId: ctx.userId,
              approvedAt: nowIso,
              approvalReason: `[Toplu Onay:${bulkBatchId}] ${input.reason}`,
            };

            const afterSnapshot = buildDraftSnapshot(nextBase);
            const afterHash = computeSnapshotHash(afterSnapshot);
            const revision: JournalDraftRevisionRecord = {
              id: randomUUID(),
              tenantId: ctx.tenantId,
              companyId,
              draftId: latest.id,
              actionType: 'BULK_APPROVED',
              versionBefore: latest.version,
              versionAfter: nextVersion,
              statusBefore: latest.status,
              statusAfter: 'APPROVED',
              beforeSnapshotHash: beforeHash,
              afterSnapshotHash: afterHash,
              beforeSnapshot,
              afterSnapshot,
              reason: `[Toplu Onay] ${input.reason}`,
              actorUserId: ctx.userId,
              actorRole,
              correlationId: meta.correlationId,
              createdAt: nowIso,
            };

            return {
              ...nextBase,
              snapshotHash: afterHash,
              revisions: [...latest.revisions, revision],
            };
          },
        );

        // Her onaylanan kayıt için ayrı audit log kaydı (FAZ-10 [EK] zorunlu gereksinim)
        const auditEntry = await this.recordAudit(
          ctx,
          companyId,
          'journal_draft.bulk_approved',
          approved.id,
          meta,
          {
            bulkBatchId,
            versionBefore: item.expectedVersion,
            versionAfter: approved.version,
            totalDebit: approved.totalDebit,
            totalCredit: approved.totalCredit,
            currency: approved.currency,
            beforeSnapshotHash: beforeHash,
            afterSnapshotHash: approved.snapshotHash,
            reason: input.reason,
          },
        );

        approvedCount += 1;
        results.push({
          draftId: approved.id,
          status: 'APPROVED',
          reasonCode: null,
          messageTr: 'Kayıt sunucu eşiklerini geçerek onaylandı.',
          newVersion: approved.version,
          auditEventId: auditEntry.id,
        });
      } catch (err) {
        const reasonCode =
          err instanceof OptimisticLockConflictError
            ? 'OPTIMISTIC_LOCK_CONFLICT'
            : 'BULK_ITEM_CONCURRENT_REJECTED';
        const auditEntry = await this.recordAudit(
          ctx,
          companyId,
          'journal_draft.bulk_approve.item_denied',
          current.id,
          meta,
          { bulkBatchId, expectedVersion: item.expectedVersion },
          'denied',
          reasonCode,
        );
        rejectedCount += 1;
        results.push({
          draftId: current.id,
          status: 'REJECTED',
          reasonCode,
          messageTr:
            err instanceof Error
              ? err.message
              : 'Eşzamanlı değişiklik nedeniyle kayıt toplu onaylanamadı.',
          newVersion: null,
          auditEventId: auditEntry.id,
        });
      }
    }

    return {
      requestedCount: input.items.length,
      approvedCount,
      rejectedCount,
      results,
    };
  }

  // -------------------------------------------------------------------------
  // 10. Kesinleştirme / Export Kapısı (İnsan Onayı Zorunluluğu Sunucu Koruması)
  // -------------------------------------------------------------------------

  async verifyAndFinalizeExportGate(
    ctx: AuthenticatedContext,
    companyId: string,
    draftId: string,
    rawBody: unknown,
    meta: RequestMeta,
  ): Promise<ExportGateVerificationResult> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const parsed = finalizeExportGateInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_EXPORT_GATE_INPUT',
        message: 'Kesinleştirme/export kapısı girdisi doğrulanamadı.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }
    const input = parsed.data;
    const current = await this.getDraftOrThrow(ctx.tenantId, companyId, draftId);

    const gate = evaluateFinalizeExportGatePolicy(current);
    if (!gate.allowed) {
      await this.recordAudit(
        ctx,
        companyId,
        'journal_draft.export_gate.denied',
        current.id,
        meta,
        {
          status: current.status,
          recordType: current.recordType,
          isBalanced: current.isBalanced,
          targetProgram: input.targetProgram,
        },
        'denied',
        gate.reasonCode,
      );
      throw new ConflictException({
        code: gate.reasonCode ?? 'EXPORT_GATE_REJECTED',
        message: gate.messageTr,
      });
    }

    if (!input.markExported) {
      if (current.version !== input.expectedVersion) {
        throw new ConflictException({
          code: 'OPTIMISTIC_LOCK_CONFLICT',
          message: `Eşzamanlı değişiklik çakışması: beklenen sürüm ${input.expectedVersion}, güncel sürüm ${current.version}.`,
        });
      }
      await this.recordAudit(
        ctx,
        companyId,
        'journal_draft.export_gate.verified',
        current.id,
        meta,
        {
          version: current.version,
          targetProgram: input.targetProgram,
          snapshotHash: current.snapshotHash,
        },
      );
      return {
        allowed: true,
        draftId: current.id,
        documentId: current.documentId,
        recordType: 'JOURNAL_ENTRY',
        status: current.status,
        version: current.version,
        revisionNumber: current.revisionNumber,
        totalDebit: current.totalDebit,
        totalCredit: current.totalCredit,
        currency: current.currency,
        approvedByUserId: current.approvedByUserId!,
        approvedAt: current.approvedAt!,
        snapshotHash: current.snapshotHash,
        targetProgram: input.targetProgram,
        markedExported: false,
        exportBatchId: null,
      };
    }

    const nowIso = this.config.now().toISOString();
    const actorRole = this.resolveActorRole(ctx, companyId);
    const batchId = input.exportBatchId ?? randomUUID();
    let beforeHash = '';
    let exported: JournalDraftRecord;

    try {
      exported = await this.store.compareAndSwapDraft(
        ctx.tenantId,
        companyId,
        draftId,
        input.expectedVersion,
        (latest) => {
          const recheck = evaluateFinalizeExportGatePolicy(latest);
          if (!recheck.allowed) {
            throw new ConflictException({
              code: recheck.reasonCode ?? 'EXPORT_GATE_REJECTED',
              message: recheck.messageTr,
            });
          }

          const beforeSnapshot = buildDraftSnapshot(latest);
          beforeHash = latest.snapshotHash;
          const nextVersion = latest.version + 1;

          const nextBase: Omit<JournalDraftRecord, 'snapshotHash' | 'revisions'> = {
            ...latest,
            status: 'EXPORTED',
            version: nextVersion,
            updatedByUserId: ctx.userId,
            updatedAt: nowIso,
            exportedAt: nowIso,
            exportedByUserId: ctx.userId,
            exportBatchId: batchId,
          };

          const afterSnapshot = buildDraftSnapshot(nextBase);
          const afterHash = computeSnapshotHash(afterSnapshot);
          const revision: JournalDraftRevisionRecord = {
            id: randomUUID(),
            tenantId: ctx.tenantId,
            companyId,
            draftId: latest.id,
            actionType: 'EXPORTED',
            versionBefore: latest.version,
            versionAfter: nextVersion,
            statusBefore: latest.status,
            statusAfter: 'EXPORTED',
            beforeSnapshotHash: beforeHash,
            afterSnapshotHash: afterHash,
            beforeSnapshot,
            afterSnapshot,
            reason: `Dışa aktarıldı (${input.targetProgram}, batch=${batchId})`,
            actorUserId: ctx.userId,
            actorRole,
            correlationId: meta.correlationId,
            createdAt: nowIso,
          };

          return {
            ...nextBase,
            snapshotHash: afterHash,
            revisions: [...latest.revisions, revision],
          };
        },
      );
    } catch (err) {
      this.handleStoreError(err);
    }

    await this.recordAudit(ctx, companyId, 'journal_draft.exported', exported.id, meta, {
      versionBefore: input.expectedVersion,
      versionAfter: exported.version,
      exportBatchId: batchId,
      targetProgram: input.targetProgram,
      beforeSnapshotHash: beforeHash,
      afterSnapshotHash: exported.snapshotHash,
    });

    return {
      allowed: true,
      draftId: exported.id,
      documentId: exported.documentId,
      recordType: 'JOURNAL_ENTRY',
      status: exported.status,
      version: exported.version,
      revisionNumber: exported.revisionNumber,
      totalDebit: exported.totalDebit,
      totalCredit: exported.totalCredit,
      currency: exported.currency,
      approvedByUserId: exported.approvedByUserId!,
      approvedAt: exported.approvedAt!,
      snapshotHash: exported.snapshotHash,
      targetProgram: input.targetProgram,
      markedExported: true,
      exportBatchId: batchId,
    };
  }
}
