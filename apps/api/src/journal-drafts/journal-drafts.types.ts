import type {
  DispatchNotePayload,
  DocumentCategory,
  DraftCommentCategory,
  DraftReviewFlag,
  InvoiceDirection,
  JournalDraftLine,
  JournalDraftStatus,
  PreAccountingInvoicePayload,
  RecordDraftType,
  ValidationOutcome,
} from '@ledgera/contracts';

export const JOURNAL_DRAFTS_STORE_TOKEN = Symbol('JOURNAL_DRAFTS_STORE_TOKEN');
export const JOURNAL_DRAFTS_CONFIG_TOKEN = Symbol('JOURNAL_DRAFTS_CONFIG_TOKEN');

export interface JournalDraftsRuntimeConfig {
  readonly now: () => Date;
  readonly bulkApprovalMinConfidence: string;
}

export const DEFAULT_JOURNAL_DRAFTS_RUNTIME_CONFIG: JournalDraftsRuntimeConfig = {
  now: () => new Date(),
  bulkApprovalMinConfidence: '0.9500',
};

export type JournalDraftActionType =
  | 'CREATED'
  | 'EDITED'
  | 'APPROVED'
  | 'BULK_APPROVED'
  | 'REJECTED'
  | 'REOPENED'
  | 'APPROVAL_REVOKED'
  | 'EXPORTED'
  | 'REVISION_OPENED_FROM_EXPORTED';

export interface JournalDraftSnapshot {
  readonly recordType: RecordDraftType;
  readonly status: JournalDraftStatus;
  readonly revisionNumber: number;
  readonly version: number;
  readonly documentId: string;
  readonly documentNumber: string;
  readonly issueDate: string;
  readonly fiscalPeriodYm: string;
  readonly currency: string;
  readonly description: string;
  readonly totalDebit: string;
  readonly totalCredit: string;
  readonly balanceDifference: string;
  readonly isBalanced: boolean;
  readonly lines: Array<{
    readonly lineNumber: number;
    readonly accountCode: string | null;
    readonly accountName: string;
    readonly debit: string;
    readonly credit: string;
    readonly sourceField: string;
    readonly appliedRuleId: string | null;
    readonly appliedRuleVersionNumber: number | null;
    readonly ruleTrace: string;
  }>;
  readonly reviewFlagCodes: string[];
}

export interface JournalDraftRevisionRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly draftId: string;
  readonly actionType: JournalDraftActionType;
  readonly versionBefore: number;
  readonly versionAfter: number;
  readonly statusBefore: JournalDraftStatus | null;
  readonly statusAfter: JournalDraftStatus;
  readonly beforeSnapshotHash: string | null;
  readonly afterSnapshotHash: string;
  readonly beforeSnapshot: JournalDraftSnapshot | null;
  readonly afterSnapshot: JournalDraftSnapshot;
  readonly reason: string;
  readonly actorUserId: string;
  readonly actorRole: string;
  readonly correlationId: string;
  readonly createdAt: string;
}

export interface JournalDraftCommentRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly draftId: string;
  readonly category: DraftCommentCategory;
  readonly body: string;
  readonly authorUserId: string;
  readonly authorRole: string;
  readonly createdAt: string;
}

export interface JournalDraftRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly documentId: string;
  readonly recordType: RecordDraftType;
  readonly status: JournalDraftStatus;
  readonly revisionNumber: number;
  readonly supersedesDraftId: string | null;
  readonly isLatestRevision: boolean;
  readonly version: number;
  readonly idempotencyKey: string | null;
  readonly documentNumber: string;
  readonly issueDate: string;
  readonly fiscalPeriodYm: string;
  readonly documentCategory: DocumentCategory;
  readonly invoiceDirection: InvoiceDirection;
  readonly currency: string;
  readonly description: string;
  readonly totalDebit: string;
  readonly totalCredit: string;
  readonly balanceDifference: string;
  readonly isBalanced: boolean;
  readonly overallConfidence: string;
  readonly reconciliationOutcome: ValidationOutcome;
  readonly requiresHumanApproval: true;
  readonly reviewFlags: DraftReviewFlag[];
  readonly lines: JournalDraftLine[];
  readonly typedPayload: PreAccountingInvoicePayload | DispatchNotePayload | null;
  readonly snapshotHash: string;
  readonly createdByUserId: string;
  readonly updatedByUserId: string;
  readonly approvedByUserId: string | null;
  readonly approvedAt: string | null;
  readonly approvalReason: string | null;
  readonly rejectedByUserId: string | null;
  readonly rejectedAt: string | null;
  readonly rejectionReason: string | null;
  readonly exportedAt: string | null;
  readonly exportedByUserId: string | null;
  readonly exportBatchId: string | null;
  readonly exportedWarningAcknowledged: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revisions: JournalDraftRevisionRecord[];
  readonly comments: JournalDraftCommentRecord[];
}

export interface BulkApproveItemResult {
  readonly draftId: string;
  readonly status: 'APPROVED' | 'REJECTED';
  readonly reasonCode: string | null;
  readonly messageTr: string;
  readonly newVersion: number | null;
  readonly auditEventId: string | null;
}

export interface BulkApproveResult {
  readonly requestedCount: number;
  readonly approvedCount: number;
  readonly rejectedCount: number;
  readonly results: BulkApproveItemResult[];
}

export interface ExportGateVerificationResult {
  readonly allowed: true;
  readonly draftId: string;
  readonly documentId: string;
  readonly recordType: 'JOURNAL_ENTRY';
  readonly status: JournalDraftStatus;
  readonly version: number;
  readonly revisionNumber: number;
  readonly totalDebit: string;
  readonly totalCredit: string;
  readonly currency: string;
  readonly approvedByUserId: string;
  readonly approvedAt: string;
  readonly snapshotHash: string;
  readonly targetProgram: string;
  readonly markedExported: boolean;
  readonly exportBatchId: string | null;
}

export class OptimisticLockConflictError extends Error {
  constructor(
    public readonly expectedVersion: number,
    public readonly actualVersion: number,
  ) {
    super(
      `Eşzamanlı değişiklik çakışması: beklenen sürüm ${expectedVersion}, güncel sürüm ${actualVersion}.`,
    );
    this.name = 'OptimisticLockConflictError';
  }
}

export class ActiveDraftAlreadyExistsError extends Error {
  constructor(
    public readonly existingDraftId: string,
    public readonly documentId: string,
    public readonly recordType: RecordDraftType,
  ) {
    super(
      `Belge (${documentId}) ve kayıt türü (${recordType}) için zaten aktif bir taslak mevcut (${existingDraftId}).`,
    );
    this.name = 'ActiveDraftAlreadyExistsError';
  }
}

export interface JournalDraftsStore {
  createDraftAtomic(record: JournalDraftRecord): Promise<{
    draft: JournalDraftRecord;
    deduplicated: boolean;
  }>;

  findById(
    tenantId: string,
    companyId: string,
    draftId: string,
  ): Promise<JournalDraftRecord | null>;

  findByIdempotencyKey(
    tenantId: string,
    companyId: string,
    idempotencyKey: string,
  ): Promise<JournalDraftRecord | null>;

  listByCompany(
    tenantId: string,
    companyId: string,
    filters?: {
      status?: JournalDraftStatus;
      recordType?: RecordDraftType;
      documentId?: string;
      onlyLatest?: boolean;
    },
  ): Promise<JournalDraftRecord[]>;

  compareAndSwapDraft(
    tenantId: string,
    companyId: string,
    draftId: string,
    expectedVersion: number,
    mutator: (current: JournalDraftRecord) => JournalDraftRecord,
  ): Promise<JournalDraftRecord>;

  openRevisionFromExportedAtomic(
    tenantId: string,
    companyId: string,
    exportedDraftId: string,
    expectedVersion: number,
    buildPair: (exported: JournalDraftRecord) => {
      updatedExported: JournalDraftRecord;
      newRevision: JournalDraftRecord;
    },
  ): Promise<{
    previousExportedDraft: JournalDraftRecord;
    newRevisionDraft: JournalDraftRecord;
  }>;
}
