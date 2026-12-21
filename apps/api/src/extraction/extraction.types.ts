import type {
  DocumentCategory,
  ExtractedField,
  ExtractionCostMetrics,
  ExtractionTier,
  InvoiceDirection,
  SupplierProfileHint,
  TierDecision,
} from '@ledgera/contracts';

export const EXTRACTION_STORE_TOKEN = Symbol('EXTRACTION_STORE');
export const EXTRACTION_CONFIG_TOKEN = Symbol('EXTRACTION_CONFIG');

export type ProcessingJobStatus =
  | 'QUEUED'
  | 'RUNNING'
  | 'SUCCEEDED'
  | 'RETRY_SCHEDULED'
  | 'QUOTA_HOLD'
  | 'DEAD_LETTERED';

export interface DocumentExtractionRecord {
  id: string;
  tenantId: string;
  companyId: string;
  documentId: string;
  correlationId: string;
  schemaVersion: '1.0';
  extractorVersion: string;
  promptVersion: string;
  contentHash: string;
  documentCategory: DocumentCategory;
  categoryConfidence: string;
  invoiceDirection: InvoiceDirection;
  matchedCompanyTaxNumber: string | null;
  selectedTier: ExtractionTier;
  overallConfidence: string;
  needsHumanReview: boolean;
  requiresHumanApproval: true;
  reviewReasons: string[];
  fields: Record<string, ExtractedField>;
  tierHistory: TierDecision[];
  costMetrics: ExtractionCostMetrics;
  durationMs: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface ExtractionCacheRecord {
  tenantId: string;
  contentHash: string;
  extractorVersion: string;
  promptVersion: string;
  extraction: DocumentExtractionRecord;
  hitCount: number;
  createdAt: Date;
  lastHitAt: Date;
}

export interface SupplierProfileRecord {
  id: string;
  tenantId: string;
  companyId: string;
  supplierTaxNumber: string;
  supplierName: string;
  hints: SupplierProfileHint;
  approvedSampleCount: number;
  autoApproveAllowed: false;
  lastApprovedByUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ProcessingJobRunRecord {
  id: string;
  tenantId: string;
  companyId: string;
  documentId: string;
  queueName: string;
  eventType: string;
  idempotencyKey: string;
  correlationId: string;
  status: ProcessingJobStatus;
  attemptCount: number;
  maxAttempts: number;
  nextRetryAt: Date | null;
  errorCode: string | null;
  poisonMessage: boolean;
  deadLetteredAt: Date | null;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ExtractionRuntimeConfig {
  readonly extractorVersion: string;
  readonly promptVersion: string;
  readonly defaultMaxAttempts: number;
  readonly now: () => Date;
}

export const DEFAULT_EXTRACTION_RUNTIME_CONFIG: ExtractionRuntimeConfig = {
  extractorVersion: 'ledgera-extract-1.0.0',
  promptVersion: 'v1.0.0',
  defaultMaxAttempts: 3,
  now: () => new Date(),
};
