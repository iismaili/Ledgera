export type DocumentStatus =
  | 'uploaded'
  | 'scanning'
  | 'quarantined'
  | 'extracting'
  | 'quota_paused'
  | 'validation_pending'
  | 'classified_no_entry'
  | 'draft_ready'
  | 'approved'
  | 'rejected'
  | 'exported'
  | 'failed';

export type RecordDraftType = 'journal_entry' | 'pre_accounting_invoice' | 'dispatch_note';

export type ReviewFlagCode =
  | 'LOW_CONFIDENCE'
  | 'MISSING_ACCOUNT'
  | 'RECONCILIATION_MISMATCH'
  | 'REGULATORY_DECISION_REQUIRED'
  | 'DIRECTION_MISMATCH'
  | 'MVP_NON_JOURNAL_SCOPE';

export interface ReviewFlag {
  readonly code: ReviewFlagCode;
  readonly severity: 'warning' | 'error';
  readonly blockingForApproval: boolean;
  readonly blockingForBulk: boolean;
  readonly label: string;
  readonly message: string;
  readonly remediation: string;
  readonly fieldKey?: string;
}

export interface DraftAuditEntry {
  readonly id: string;
  readonly action:
    | 'created'
    | 'edited'
    | 'approved'
    | 'bulk_approved'
    | 'rejected'
    | 'reopened'
    | 'approval_revoked'
    | 'exported'
    | 'revision_opened';
  readonly revisionNumber: number;
  readonly version: number;
  readonly actor: string;
  readonly timestamp: string;
  readonly reason: string;
  readonly beforeSummary?: string;
  readonly afterSummary: string;
}

export interface DraftComment {
  readonly id: string;
  readonly category:
    | 'review_note'
    | 'correction_explanation'
    | 'regulatory_note'
    | 'rejection_note';
  readonly author: string;
  readonly timestamp: string;
  readonly body: string;
}

export type DocumentType =
  | 'e_invoice'
  | 'e_archive'
  | 'paper_invoice'
  | 'retail_receipt'
  | 'e_dispatch';

export type DocumentDirection = 'purchase' | 'sale' | 'unknown' | 'mismatch';

export type SourceTier = 1 | 2 | 3 | 4 | 'manual';

export interface BoundingBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface ExtractedField {
  readonly key: string;
  readonly label: string;
  readonly value: string;
  readonly originalValue: string;
  readonly sourceTier: SourceTier;
  readonly confidence: number;
  readonly sourceRef: string;
  readonly bbox?: BoundingBox;
  readonly editedBy?: string;
  readonly editedAt?: string;
  readonly warning?: string;
}

export interface JournalDraftLine {
  readonly id: string;
  readonly accountCode: string;
  readonly accountName: string;
  readonly description: string;
  readonly debit: string;
  readonly credit: string;
  readonly provenance: string;
  readonly sourceFieldKey?: string;
  readonly ruleVersion?: string;
}

export interface PrototypeDocument {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly fileName: string;
  readonly format: 'xml' | 'pdf' | 'image';
  readonly pageCount?: number;
  readonly documentType: DocumentType;
  readonly direction: DocumentDirection;
  readonly status: DocumentStatus;
  readonly uploadedAt: string;
  readonly documentNo: string;
  readonly issueDate: string;
  readonly counterpartyName: string;
  readonly counterpartyTaxId: string;
  readonly totalAmount: string;
  readonly currency: string;
  readonly overallConfidence: number;
  readonly ruleVersion: string;
  readonly reviewReasons: readonly string[];
  readonly errorCode?: string;
  readonly errorHint?: string;
  readonly ocrRawText?: string;
  readonly xmlSource?: string;
  readonly fields: readonly ExtractedField[];
  readonly journalLines: readonly JournalDraftLine[];
  readonly recordType?: RecordDraftType;
  readonly revisionNumber?: number;
  readonly version?: number;
  readonly regulatoryNotes?: readonly string[];
  readonly auditTrail?: readonly DraftAuditEntry[];
  readonly comments?: readonly DraftComment[];
}

export interface CompanyInfo {
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly taxId: string;
  readonly role: 'tenant_admin' | 'approver' | 'accountant' | 'uploader' | 'viewer';
  readonly quotaUsed: number;
  readonly quotaLimit: number;
  readonly quotaResetDate: string;
}

export interface TenantInfo {
  readonly id: string;
  readonly name: string;
  readonly kind: 'smmm_office' | 'sme';
  readonly companies: readonly CompanyInfo[];
}

export interface AccountingRule {
  readonly id: string;
  readonly version: string;
  readonly name: string;
  readonly matchTaxId: string;
  readonly direction: 'purchase' | 'sale';
  readonly expenseOrRevenueAccount: string;
  readonly vatAccount: string;
  readonly counterpartyAccount: string;
  readonly active: boolean;
}

export interface ExportColumnMapping {
  readonly targetColumn: string;
  readonly sourceField: string;
  readonly formatRule: string;
  readonly required: boolean;
  readonly status: 'draft_placeholder' | 'verified';
}
