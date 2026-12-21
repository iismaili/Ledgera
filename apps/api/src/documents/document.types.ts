import type {
  DocumentStatus,
  DocumentType,
  MalwareScanStatus,
  UploadMode,
  UploadSessionStatus,
} from '@ledgera/contracts';

export const DOCUMENT_STORE_TOKEN = Symbol('DOCUMENT_STORE');
export const DOCUMENT_CONFIG_TOKEN = Symbol('DOCUMENT_CONFIG');

export type LifecycleEventType =
  | 'RETENTION_SET'
  | 'LEGAL_HOLD_ENABLED'
  | 'LEGAL_HOLD_RELEASED'
  | 'SOFT_DELETED'
  | 'PURGED'
  | 'BACKUP_VERIFIED'
  | 'RESTORED_FROM_BACKUP'
  | 'QUARANTINED';

export interface DocumentRecord {
  id: string;
  tenantId: string;
  companyId: string;
  uploadedByUserId: string;
  parentDocumentId: string | null;
  documentType: DocumentType;
  status: DocumentStatus;
  sourceChannel: string;
  originalFileNameSafe: string;
  extension: string;
  declaredMimeType: string;
  detectedMimeType: string | null;
  sizeBytes: number;
  sha256: string;
  pageCount: number | null;
  pageRangeStart: number | null;
  pageRangeEnd: number | null;
  storageBucket: string;
  storageObjectKey: string;
  storageVersionId: string | null;
  malwareScanStatus: MalwareScanStatus;
  malwareScanEngine: string | null;
  malwareSignature: string | null;
  quarantineReason: string | null;
  deduplicatedFromDocumentId: string | null;
  idempotencyKey: string | null;
  retentionUntil: Date;
  legalHold: boolean;
  backupVerifiedAt: Date | null;
  deletedAt: Date | null;
  purgedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface UploadSessionRecord {
  id: string;
  tenantId: string;
  companyId: string;
  userId: string;
  idempotencyKey: string;
  status: UploadSessionStatus;
  declaredFileName: string;
  declaredExtension: string;
  declaredMimeType: string;
  declaredSizeBytes: number;
  expectedSha256: string;
  isMultiDocPdf: boolean;
  uploadMode: UploadMode;
  storageBucket: string;
  storageObjectKey: string;
  multipartUploadId: string | null;
  partSizeBytes: number;
  totalParts: number;
  uploadedPartsJson: Array<{ partNumber: number; etag: string }>;
  documentId: string | null;
  expiresAt: Date;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface DocumentLifecycleEventRecord {
  id: string;
  tenantId: string;
  companyId: string;
  documentId: string;
  actorUserId: string | null;
  eventType: LifecycleEventType;
  reason: string | null;
  metadata: Record<string, unknown>;
  correlationId: string;
  createdAt: Date;
}

export interface DocumentRuntimeConfig {
  readonly documentsBucket: string;
  readonly quarantineBucket: string;
  readonly defaultRetentionYears: number;
  readonly presignedUploadTtlSeconds: number;
  readonly presignedDownloadTtlSeconds: number;
  readonly multipartThresholdBytes: number;
  readonly multipartPartSizeBytes: number;
  readonly now: () => Date;
}

export const DEFAULT_DOCUMENT_RUNTIME_CONFIG: DocumentRuntimeConfig = {
  documentsBucket: 'ledgera-documents',
  quarantineBucket: 'ledgera-quarantine',
  defaultRetentionYears: 10,
  presignedUploadTtlSeconds: 300,
  presignedDownloadTtlSeconds: 120,
  multipartThresholdBytes: 5 * 1024 * 1024,
  multipartPartSizeBytes: 5 * 1024 * 1024,
  now: () => new Date(),
};
