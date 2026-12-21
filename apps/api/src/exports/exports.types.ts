import type {
  DocumentCategory,
  ExportDateFormat,
  ExportDecimalSeparator,
  ExportEncoding,
  ExportExecutionMode,
  ExportFileFormat,
  ExportJobStatus,
  ExportProfileCode,
  IntegrationBatchStatus,
  IntegrationCredentialStatus,
  IntegrationErrorQueueStatus,
  IntegrationProviderCode,
  LedgeraStandardColumn,
} from '@ledgera/contracts';
import type { JournalDraftRecord } from '../journal-drafts/journal-drafts.types.js';

export const EXPORTS_STORE_TOKEN = Symbol('EXPORTS_STORE_TOKEN');
export const EXPORTS_CONFIG_TOKEN = Symbol('EXPORTS_CONFIG_TOKEN');
export const SECRET_MANAGER_PORT_TOKEN = Symbol('SECRET_MANAGER_PORT_TOKEN');
export const EXTERNAL_INTEGRATION_REGISTRY_TOKEN = Symbol('EXTERNAL_INTEGRATION_REGISTRY_TOKEN');

export interface ExportsRuntimeConfig {
  readonly now: () => Date;
  readonly exportBucket: string;
  readonly asyncRowThreshold: number;
  readonly maxRowsPerFile: number;
  readonly maxFileBytes: number;
  readonly downloadUrlTtlSeconds: number;
  readonly downloadSigningSecret: string;
}

export const DEFAULT_EXPORTS_RUNTIME_CONFIG: ExportsRuntimeConfig = {
  now: () => new Date(),
  exportBucket: 'ledgera-exports-private',
  asyncRowThreshold: 250,
  maxRowsPerFile: 50_000,
  maxFileBytes: 25 * 1024 * 1024,
  downloadUrlTtlSeconds: 120,
  downloadSigningSecret:
    process.env.EXPORT_DOWNLOAD_SECRET ??
    process.env.SESSION_SECRET ??
    'dev-only-export-download-signing-secret-32b',
};

export interface ExportProfileColumnSpec {
  readonly index: number;
  readonly header: LedgeraStandardColumn;
  readonly sourceField: string;
  readonly dataType: 'TEXT' | 'INTEGER' | 'DECIMAL_2';
  readonly required: boolean;
  readonly maxLength: number;
  readonly preservesLeadingZeros: boolean;
  readonly formulaEscaped: boolean;
}

export interface ExportProfileDescriptor {
  readonly profileCode: ExportProfileCode;
  readonly displayName: string;
  readonly targetProgram: string;
  readonly templateVersion: string;
  readonly status: 'ACTIVE' | 'LOCKED_PENDING_OFFICIAL_TEMPLATE';
  readonly lockReasonTr: string | null;
  readonly fileFormat: ExportFileFormat;
  readonly defaultEncoding: ExportEncoding;
  readonly supportedEncodings: readonly ExportEncoding[];
  readonly defaultDateFormat: ExportDateFormat;
  readonly supportedDateFormats: readonly ExportDateFormat[];
  readonly decimalSeparator: ExportDecimalSeparator;
  readonly csvDelimiter: ';' | ',' | null;
  readonly columns: readonly ExportProfileColumnSpec[];
  readonly compatibilityNoteTr: string;
}

export interface ExportCanonicalLine {
  readonly lineNumber: number;
  readonly accountCode: string;
  readonly accountName: string;
  readonly description: string;
  readonly debit: string;
  readonly credit: string;
  readonly currency: string;
  readonly sourceDocumentId: string;
  readonly appliedRuleVersionLabel: string;
}

export interface ExportCanonicalJournal {
  readonly draftId: string;
  readonly documentId: string;
  readonly draftVersion: number;
  readonly draftRevisionNumber: number;
  readonly draftSnapshotHash: string;
  readonly journalGroupNo: string;
  readonly issueDate: string;
  readonly fiscalPeriodYm: string;
  readonly documentNumber: string;
  readonly documentCategory: DocumentCategory;
  readonly currency: string;
  readonly counterpartyTaxNumber: string;
  readonly counterpartyName: string;
  readonly approvedAt: string;
  readonly approvedByUserId: string;
  readonly totalDebit: string;
  readonly totalCredit: string;
  readonly lines: readonly ExportCanonicalLine[];
}

export interface ExportRenderOptions {
  readonly encoding: ExportEncoding;
  readonly dateFormat: ExportDateFormat;
  readonly companyCode: string;
  readonly exportJobId: string;
}

export interface ExportValidationIssue {
  readonly draftId: string | null;
  readonly field: string;
  readonly code: string;
  readonly messageTr: string;
}

export interface ExportValidationResult {
  readonly valid: boolean;
  readonly issues: readonly ExportValidationIssue[];
}

export interface ExportManifestCurrencyTotal {
  readonly currency: string;
  readonly totalDebit: string;
  readonly totalCredit: string;
  readonly totalVatDebit: string;
  readonly totalVatCredit: string;
  readonly balanced: boolean;
}

export interface ExportManifest {
  readonly manifestVersion: '1.0';
  readonly profileCode: ExportProfileCode;
  readonly templateVersion: string;
  readonly fileFormat: ExportFileFormat;
  readonly encoding: ExportEncoding;
  readonly dateFormat: ExportDateFormat;
  readonly decimalSeparator: ExportDecimalSeparator;
  readonly ruleVersionsUsed: readonly string[];
  readonly recordIds: readonly string[];
  readonly documentIds: readonly string[];
  readonly draftSnapshotHashes: readonly string[];
  readonly journalCount: number;
  readonly rowCount: number;
  readonly formulaCellsNeutralized: number;
  readonly totalDebit: string;
  readonly totalCredit: string;
  readonly totalVatDebit: string;
  readonly totalVatCredit: string;
  readonly balanced: boolean;
  readonly currencyTotals: readonly ExportManifestCurrencyTotal[];
  readonly fileName: string;
  readonly contentType: string;
  readonly fileSizeBytes: number;
  readonly fileSha256: string;
  readonly manifestSha256: string;
}

export interface ExportRenderedArtifact {
  readonly buffer: Buffer;
  readonly fileName: string;
  readonly contentType: string;
  readonly manifest: ExportManifest;
  readonly items: readonly ExportJobItemRecord[];
}

export interface ExportAdapter {
  readonly descriptor: ExportProfileDescriptor;
  validate(
    journals: readonly ExportCanonicalJournal[],
    options: ExportRenderOptions,
    limits: { maxRowsPerFile: number; maxFileBytes: number },
  ): ExportValidationResult;
  render(
    journals: readonly ExportCanonicalJournal[],
    options: ExportRenderOptions,
  ): ExportRenderedArtifact;
}

export interface ExportJobItemRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly exportJobId: string;
  readonly draftId: string;
  readonly documentId: string;
  readonly draftVersion: number;
  readonly draftRevisionNumber: number;
  readonly draftSnapshotHash: string;
  readonly journalGroupNo: string;
  readonly lineCount: number;
  readonly totalDebit: string;
  readonly totalCredit: string;
  readonly currency: string;
}

export interface ExportJobFilterSnapshot {
  readonly draftIds?: readonly string[];
  readonly fiscalPeriodYm?: string;
  readonly dateFrom?: string;
  readonly dateTo?: string;
  readonly allowReExportOfExported: boolean;
  readonly regenerateReason?: string;
}

export interface ExportJobRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly profileCode: ExportProfileCode;
  readonly templateVersion: string;
  readonly fileFormat: ExportFileFormat;
  readonly encoding: ExportEncoding;
  readonly dateFormat: ExportDateFormat;
  readonly status: ExportJobStatus;
  readonly executionMode: ExportExecutionMode;
  readonly idempotencyKey: string | null;
  readonly filter: ExportJobFilterSnapshot;
  readonly storageBucket: string | null;
  readonly storageObjectKey: string | null;
  readonly safeFileName: string | null;
  readonly contentType: string | null;
  readonly fileSizeBytes: number;
  readonly fileSha256: string | null;
  readonly manifestSha256: string | null;
  readonly manifest: ExportManifest | null;
  readonly journalCount: number;
  readonly rowCount: number;
  readonly totalDebit: string;
  readonly totalCredit: string;
  readonly totalVatDebit: string;
  readonly totalVatCredit: string;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly createdByUserId: string;
  readonly createdByRole: string;
  readonly importConfirmedByUserId: string | null;
  readonly importConfirmedAt: string | null;
  readonly importConfirmNote: string | null;
  readonly targetApplicationName: string | null;
  readonly retentionExpiresAt: string;
  readonly purgedAt: string | null;
  readonly completedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly items: readonly ExportJobItemRecord[];
  readonly pendingDraftIds: readonly string[];
}

export interface RollbackGuideStep {
  readonly step: number;
  readonly title: string;
  readonly detail: string;
}

export interface RollbackGuide {
  readonly guideId: string;
  readonly targetScope: string;
  readonly version: string;
  readonly warningTr: string;
  readonly steps: readonly RollbackGuideStep[];
}

// ============================================================================
// Entegrasyon Secret Manager, Harici Adaptör, Mutabakat & Hata Kuyruğu Tipleri
// ============================================================================

export interface IntegrationSecretPayload {
  readonly clientSecret: string;
  readonly apiKey?: string;
  readonly accessToken?: string;
  readonly accessTokenExpiresAt?: string;
}

export interface StoredSecretEnvelope {
  readonly ciphertext: string;
  readonly keyVersion: number;
  readonly fingerprint: string;
}

export interface SecretManagerPort {
  sealSecret(
    tenantId: string,
    companyId: string,
    payload: IntegrationSecretPayload,
  ): StoredSecretEnvelope;
  unsealSecret(tenantId: string, companyId: string, ciphertext: string): IntegrationSecretPayload;
}

export interface IntegrationCredentialRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly providerCode: IntegrationProviderCode;
  readonly displayName: string;
  readonly endpointBaseUrl: string;
  readonly clientId: string;
  readonly secretCiphertext: string;
  readonly secretKeyVersion: number;
  readonly secretFingerprint: string;
  readonly allowedScopes: readonly string[];
  readonly status: IntegrationCredentialStatus;
  readonly createdByUserId: string;
  readonly rotatedAt: string | null;
  readonly revokedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PublicIntegrationCredentialView {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly providerCode: IntegrationProviderCode;
  readonly displayName: string;
  readonly endpointBaseUrl: string;
  readonly clientId: string;
  readonly secretKeyVersion: number;
  readonly secretFingerprintPreview: string;
  readonly allowedScopes: readonly string[];
  readonly status: IntegrationCredentialStatus;
  readonly rotatedAt: string | null;
  readonly revokedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ExternalDispatchItemOutcome {
  readonly draftId: string;
  readonly documentNumber: string;
  readonly status: 'SUCCEEDED' | 'FAILED';
  readonly externalRefId: string | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly retryable: boolean;
  readonly attempts: number;
  readonly totalDebit: string;
  readonly totalCredit: string;
  readonly currency: string;
}

export interface ExternalIntegrationDispatchResult {
  readonly itemResults: readonly ExternalDispatchItemOutcome[];
  readonly tokenRefreshed: boolean;
}

export interface ExternalIntegrationAdapter {
  readonly providerCode: IntegrationProviderCode;
  readonly liveContractVerified: boolean;
  readonly contractStatusNoteTr: string;
  refreshAccessToken(params: {
    tenantId: string;
    companyId: string;
    credential: IntegrationCredentialRecord;
    secret: IntegrationSecretPayload;
  }): Promise<{ accessToken: string; expiresAt: string }>;
  sendJournals(params: {
    tenantId: string;
    companyId: string;
    credential: IntegrationCredentialRecord;
    accessToken: string;
    journals: readonly ExportCanonicalJournal[];
    idempotencyKey: string;
  }): Promise<ExternalIntegrationDispatchResult>;
}

export interface IntegrationDispatchBatchRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly providerCode: IntegrationProviderCode;
  readonly credentialId: string;
  readonly exportJobId: string | null;
  readonly idempotencyKey: string | null;
  readonly status: IntegrationBatchStatus;
  readonly totalRequested: number;
  readonly succeededCount: number;
  readonly failedCount: number;
  readonly reconciledDebit: string;
  readonly reconciledCredit: string;
  readonly tokenRefreshCount: number;
  readonly itemOutcomes: readonly ExternalDispatchItemOutcome[];
  readonly createdByUserId: string;
  readonly createdAt: string;
}

export interface IntegrationErrorQueueItemRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly batchId: string;
  readonly providerCode: IntegrationProviderCode;
  readonly credentialId: string;
  readonly draftId: string;
  readonly errorCode: string;
  readonly errorMessage: string;
  readonly retryable: boolean;
  readonly attemptCount: number;
  readonly maxAttempts: number;
  readonly status: IntegrationErrorQueueStatus;
  readonly lastAttemptAt: string;
  readonly resolvedAt: string | null;
  readonly createdAt: string;
}

export interface ExportsStore {
  createJobAtomic(job: ExportJobRecord): Promise<{ job: ExportJobRecord; deduplicated: boolean }>;
  updateJob(job: ExportJobRecord): Promise<ExportJobRecord>;
  findJobById(tenantId: string, companyId: string, jobId: string): Promise<ExportJobRecord | null>;
  findJobByIdempotencyKey(
    tenantId: string,
    companyId: string,
    idempotencyKey: string,
  ): Promise<ExportJobRecord | null>;
  listJobsByCompany(
    tenantId: string,
    companyId: string,
    filters?: { status?: ExportJobStatus; profileCode?: ExportProfileCode },
  ): Promise<ExportJobRecord[]>;
  listExpiredJobs(nowIso: string): Promise<ExportJobRecord[]>;

  saveCredential(cred: IntegrationCredentialRecord): Promise<IntegrationCredentialRecord>;
  findCredentialById(
    tenantId: string,
    companyId: string,
    credentialId: string,
  ): Promise<IntegrationCredentialRecord | null>;
  listCredentials(tenantId: string, companyId: string): Promise<IntegrationCredentialRecord[]>;

  saveDispatchBatch(batch: IntegrationDispatchBatchRecord): Promise<IntegrationDispatchBatchRecord>;
  findDispatchBatchByIdempotencyKey(
    tenantId: string,
    companyId: string,
    idempotencyKey: string,
  ): Promise<IntegrationDispatchBatchRecord | null>;
  listDispatchBatches(
    tenantId: string,
    companyId: string,
  ): Promise<IntegrationDispatchBatchRecord[]>;

  saveErrorQueueItem(
    item: IntegrationErrorQueueItemRecord,
  ): Promise<IntegrationErrorQueueItemRecord>;
  findErrorQueueItemById(
    tenantId: string,
    companyId: string,
    itemId: string,
  ): Promise<IntegrationErrorQueueItemRecord | null>;
  listErrorQueueItems(
    tenantId: string,
    companyId: string,
    status?: IntegrationErrorQueueStatus,
  ): Promise<IntegrationErrorQueueItemRecord[]>;
}

export type CanonicalDraftSource = {
  readonly draft: JournalDraftRecord;
  readonly counterpartyTaxNumber: string;
  readonly counterpartyName: string;
};
