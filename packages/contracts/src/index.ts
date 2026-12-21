import { z } from 'zod';

export const API_VERSION = 'v1';
export const API_PREFIX = `/api/${API_VERSION}`;
export const CORRELATION_ID_HEADER = 'x-correlation-id';
export const CSRF_HEADER_NAME = 'x-csrf-token';
export const IDEMPOTENCY_KEY_HEADER = 'idempotency-key';
export const SESSION_COOKIE_PROD_NAME = '__Host-ledgera_sid';
export const SESSION_COOKIE_DEV_NAME = 'ledgera_sid';
export const DEFAULT_PAGE_LIMIT = 20;
export const MAX_PAGE_LIMIT = 100;
export const EVENT_SCHEMA_VERSION = '1.0' as const;

export const tenantRoleSchema = z.enum(['TENANT_ADMIN', 'MEMBER']);
export type TenantRole = z.infer<typeof tenantRoleSchema>;

export const companyRoleSchema = z.enum(['VIEWER', 'UPLOADER', 'ACCOUNTANT', 'APPROVER']);
export type CompanyRole = z.infer<typeof companyRoleSchema>;

export const permissionSchema = z.enum([
  'company:read',
  'company:manage',
  'document:read',
  'document:upload',
  'draft:edit',
  'draft:approve',
  'draft:revoke_approval',
  'export:generate',
  'rules:draft',
  'rules:publish',
  'tenant:members:manage',
  'tenant:quota:read',
  'tenant:quota:manage',
  'audit:read:tenant',
  'audit:read:company',
  'kvkk:dsr:manage',
  'quarantine:manage',
]);
export type Permission = z.infer<typeof permissionSchema>;

export const dsrRequestTypeSchema = z.enum([
  'ACCESS_EXPORT',
  'ERASURE_ANONYMIZE',
  'RESTRICT_PROCESSING',
]);
export type DsrRequestType = z.infer<typeof dsrRequestTypeSchema>;

export const dsrRequestStatusSchema = z.enum([
  'RECEIVED',
  'COMPLETED',
  'PARTIAL_LEGAL_HOLD',
  'REJECTED',
]);
export type DsrRequestStatus = z.infer<typeof dsrRequestStatusSchema>;

export const correlationIdSchema = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9._-]+$/);

export const apiErrorDetailSchema = z.object({
  field: z.string().optional(),
  reason: z.string(),
});

export const apiErrorResponseSchema = z.object({
  statusCode: z.number().int().min(400).max(599),
  error: z.object({
    code: z.string().min(2),
    message: z.string().min(1),
    details: z.array(apiErrorDetailSchema).default([]),
  }),
  correlationId: correlationIdSchema,
  timestamp: z.string().datetime(),
  path: z.string().min(1),
});

export type ApiErrorResponse = z.infer<typeof apiErrorResponseSchema>;

export const paginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).default(DEFAULT_PAGE_LIMIT),
  cursor: z.string().min(1).max(256).optional(),
});

export type PaginationQuery = z.infer<typeof paginationQuerySchema>;

export const paginationMetaSchema = z.object({
  limit: z.number().int().min(1).max(MAX_PAGE_LIMIT),
  nextCursor: z.string().nullable(),
  hasMore: z.boolean(),
  totalCount: z.number().int().min(0).optional(),
});

export type PaginationMeta = z.infer<typeof paginationMetaSchema>;

export function createPaginatedResponseSchema<T extends z.ZodTypeAny>(itemSchema: T) {
  return z.object({
    data: z.array(itemSchema),
    meta: paginationMetaSchema,
    correlationId: correlationIdSchema,
  });
}

export const livenessResponseSchema = z.object({
  status: z.literal('ok'),
  service: z.string(),
  version: z.string(),
  timestamp: z.string().datetime(),
  correlationId: correlationIdSchema,
});

export type LivenessResponse = z.infer<typeof livenessResponseSchema>;

export const dependencyStatusSchema = z.enum(['up', 'down', 'skipped']);

export const readinessResponseSchema = z.object({
  status: z.enum(['ready', 'degraded']),
  service: z.string(),
  version: z.string(),
  checks: z.object({
    database: dependencyStatusSchema,
    redis: dependencyStatusSchema,
    queue: dependencyStatusSchema,
  }),
  timestamp: z.string().datetime(),
  correlationId: correlationIdSchema,
});

export type ReadinessResponse = z.infer<typeof readinessResponseSchema>;

export const DOCUMENT_UPLOAD_LIMITS = {
  maxFilesPerBatch: 20,
  maxXmlBytes: 5 * 1024 * 1024,
  maxPdfOrImageBytes: 20 * 1024 * 1024,
  maxMultiDocPdfBytes: 50 * 1024 * 1024,
  maxZipCompressedBytes: 25 * 1024 * 1024,
  maxZipUncompressedBytes: 100 * 1024 * 1024,
  maxZipCompressionRatio: 20,
  maxZipXmlEntries: 500,
  maxSinglePdfPages: 25,
  maxMultiDocPdfPages: 100,
  maxImagePixels: 100_000_000,
  maxImageDimension: 16_000,
  multipartThresholdBytes: 5 * 1024 * 1024,
  multipartPartSizeBytes: 5 * 1024 * 1024,
  presignedUploadTtlSeconds: 300,
  presignedDownloadTtlSeconds: 120,
  defaultRetentionYears: 10,
} as const;

export const ALLOWED_DOCUMENT_EXTENSIONS = [
  '.xml',
  '.pdf',
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.tif',
  '.tiff',
  '.zip',
] as const;

export const ALLOWED_DOCUMENT_MIME_TYPES = [
  'application/xml',
  'text/xml',
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/tiff',
  'application/zip',
] as const;

export const documentTypeSchema = z.enum([
  'UBL_TR_XML',
  'PDF_INVOICE',
  'IMAGE_RECEIPT',
  'MULTI_DOC_PDF',
  'ZIP_XML_BATCH',
  'UNKNOWN',
]);
export type DocumentType = z.infer<typeof documentTypeSchema>;

export const documentStatusSchema = z.enum([
  'UPLOAD_INITIATED',
  'UPLOADED',
  'SCANNING',
  'QUARANTINED',
  'REJECTED',
  'READY_FOR_PROCESSING',
  'DUPLICATE_SKIPPED',
  'SPLIT_PARENT',
  'QUEUED_FOR_EXTRACTION',
  'PROCESSING',
  'EXTRACTED_DRAFT',
  'NEEDS_HUMAN_REVIEW',
  'VALIDATED_READY',
  'VALIDATION_FAILED',
  'CLASSIFIED_NO_ENTRY',
  'QUOTA_HOLD',
  'EXTRACTION_FAILED',
  'ARCHIVED',
  'DELETED',
]);
export type DocumentStatus = z.infer<typeof documentStatusSchema>;

export const DOCUMENT_PROCESSING_TRANSITIONS: Readonly<
  Record<DocumentStatus, ReadonlyArray<DocumentStatus>>
> = {
  UPLOAD_INITIATED: ['UPLOADED', 'REJECTED', 'DELETED'],
  UPLOADED: ['SCANNING', 'REJECTED', 'QUARANTINED'],
  SCANNING: ['READY_FOR_PROCESSING', 'DUPLICATE_SKIPPED', 'QUARANTINED', 'REJECTED'],
  QUARANTINED: ['DELETED'],
  REJECTED: ['DELETED'],
  READY_FOR_PROCESSING: [
    'QUEUED_FOR_EXTRACTION',
    'SPLIT_PARENT',
    'PROCESSING',
    'ARCHIVED',
    'DELETED',
  ],
  DUPLICATE_SKIPPED: ['ARCHIVED', 'DELETED'],
  SPLIT_PARENT: ['ARCHIVED', 'DELETED'],
  QUEUED_FOR_EXTRACTION: ['PROCESSING', 'QUOTA_HOLD', 'EXTRACTION_FAILED'],
  PROCESSING: ['EXTRACTED_DRAFT', 'NEEDS_HUMAN_REVIEW', 'QUOTA_HOLD', 'EXTRACTION_FAILED'],
  EXTRACTED_DRAFT: [
    'VALIDATED_READY',
    'VALIDATION_FAILED',
    'CLASSIFIED_NO_ENTRY',
    'NEEDS_HUMAN_REVIEW',
    'PROCESSING',
    'ARCHIVED',
    'DELETED',
  ],
  NEEDS_HUMAN_REVIEW: [
    'EXTRACTED_DRAFT',
    'VALIDATED_READY',
    'VALIDATION_FAILED',
    'CLASSIFIED_NO_ENTRY',
    'PROCESSING',
    'ARCHIVED',
    'DELETED',
  ],
  VALIDATED_READY: ['NEEDS_HUMAN_REVIEW', 'VALIDATION_FAILED', 'ARCHIVED', 'DELETED'],
  VALIDATION_FAILED: [
    'NEEDS_HUMAN_REVIEW',
    'VALIDATED_READY',
    'CLASSIFIED_NO_ENTRY',
    'ARCHIVED',
    'DELETED',
  ],
  CLASSIFIED_NO_ENTRY: ['ARCHIVED', 'DELETED'],
  QUOTA_HOLD: ['QUEUED_FOR_EXTRACTION', 'NEEDS_HUMAN_REVIEW', 'ARCHIVED'],
  EXTRACTION_FAILED: ['QUEUED_FOR_EXTRACTION', 'NEEDS_HUMAN_REVIEW', 'QUARANTINED', 'DELETED'],
  ARCHIVED: ['DELETED'],
  DELETED: [],
};

export function canTransitionDocumentStatus(from: DocumentStatus, to: DocumentStatus): boolean {
  return DOCUMENT_PROCESSING_TRANSITIONS[from]?.includes(to) ?? false;
}

export const malwareScanStatusSchema = z.enum(['PENDING', 'CLEAN', 'INFECTED', 'ERROR']);
export type MalwareScanStatus = z.infer<typeof malwareScanStatusSchema>;

export const uploadModeSchema = z.enum(['SINGLE_PRESIGNED', 'MULTIPART_PRESIGNED']);
export type UploadMode = z.infer<typeof uploadModeSchema>;

export const uploadSessionStatusSchema = z.enum([
  'INITIATED',
  'PARTS_UPLOADING',
  'COMPLETED',
  'ABORTED',
  'EXPIRED',
]);
export type UploadSessionStatus = z.infer<typeof uploadSessionStatusSchema>;

export const RABBITMQ_QUEUES = {
  documentsDefault: 'ledgera.documents',
  xmlParse: 'ledgera.documents.xml',
  pdfSplit: 'ledgera.documents.split',
  ocrLocal: 'ledgera.documents.ocr_local',
  aiExternal: 'ledgera.documents.ai_external',
  deadLetter: 'ledgera.documents.dlq',
} as const;

export const EXTRACTION_SCHEMA_VERSION = '1.0' as const;

export const documentCategorySchema = z.enum([
  'SALES_INVOICE',
  'PURCHASE_INVOICE',
  'RETURN_INVOICE',
  'RETAIL_RECEIPT',
  'DESPATCH_ADVICE',
  'BANK_RECEIPT',
  'OTHER',
]);
export type DocumentCategory = z.infer<typeof documentCategorySchema>;

export const invoiceDirectionSchema = z.enum([
  'SALES',
  'PURCHASE',
  'NON_ACCOUNTING',
  'AMBIGUOUS',
  'UNKNOWN',
]);
export type InvoiceDirection = z.infer<typeof invoiceDirectionSchema>;

export const extractionTierSchema = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
]);
export type ExtractionTier = z.infer<typeof extractionTierSchema>;

export const extractionFieldSourceSchema = z.object({
  page: z.number().int().min(1).nullable(),
  bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]).nullable(),
  xpath: z.string().max(256).nullable(),
  rawTextRef: z.string().max(128).nullable(),
});
export type ExtractionFieldSource = z.infer<typeof extractionFieldSourceSchema>;

export const extractedFieldSchema = z.object({
  value: z.string().nullable(),
  confidence: z.string().regex(/^(?:0(?:\.\d{1,4})?|1(?:\.0{1,4})?)$/),
  extractor: z.string().min(2).max(64),
  tier: extractionTierSchema,
  source: extractionFieldSourceSchema,
  verifiedByRule: z.boolean().default(false),
  supplierHintApplied: z.boolean().default(false),
});
export type ExtractedField = z.infer<typeof extractedFieldSchema>;

export const tierDecisionSchema = z.object({
  tier: extractionTierSchema,
  extractor: z.string().min(2).max(64),
  attempted: z.boolean(),
  exitedHere: z.boolean(),
  threshold: z.string().regex(/^(?:0(?:\.\d{1,4})?|1(?:\.0{1,4})?)$/),
  observedConfidence: z.string().regex(/^(?:0(?:\.\d{1,4})?|1(?:\.0{1,4})?)$/),
  reasonCode: z.string().min(2).max(64),
  durationMs: z.number().int().min(0),
});
export type TierDecision = z.infer<typeof tierDecisionSchema>;

export const extractionCostMetricsSchema = z.object({
  aiCallCount: z.number().int().min(0),
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  estimatedCostUsd: z.string().regex(/^\d+\.\d{2,6}$/),
  cacheHit: z.boolean(),
  fallbackUsed: z.boolean(),
  circuitBreakerState: z.enum(['CLOSED', 'OPEN', 'HALF_OPEN']),
  pagesSentExternal: z.number().int().min(0),
  fieldsSentExternal: z.array(z.string()),
});
export type ExtractionCostMetrics = z.infer<typeof extractionCostMetricsSchema>;

export const extractionResultSchema = z.object({
  schemaVersion: z.literal(EXTRACTION_SCHEMA_VERSION),
  documentId: z.string().uuid(),
  tenantId: z.string().uuid(),
  companyId: z.string().uuid(),
  correlationId: correlationIdSchema,
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  extractorVersion: z.string().min(2).max(32),
  promptVersion: z.string().min(2).max(32),
  documentCategory: documentCategorySchema,
  categoryConfidence: z.string().regex(/^(?:0(?:\.\d{1,4})?|1(?:\.0{1,4})?)$/),
  invoiceDirection: invoiceDirectionSchema,
  matchedCompanyTaxNumber: z.string().max(11).nullable(),
  selectedTier: extractionTierSchema,
  overallConfidence: z.string().regex(/^(?:0(?:\.\d{1,4})?|1(?:\.0{1,4})?)$/),
  needsHumanReview: z.boolean(),
  requiresHumanApproval: z.literal(true),
  reviewReasons: z.array(z.string()),
  fields: z.record(z.string(), extractedFieldSchema),
  tierHistory: z.array(tierDecisionSchema).min(1),
  costMetrics: extractionCostMetricsSchema,
  durationMs: z.number().int().min(0),
});
export type ExtractionResult = z.infer<typeof extractionResultSchema>;

export const supplierProfileHintSchema = z.object({
  supplierTaxNumber: z.string().regex(/^\d{10,11}$/),
  supplierName: z.string().min(2).max(200),
  defaultDocumentCategory: documentCategorySchema.optional(),
  defaultVatRate: z
    .string()
    .regex(/^\d{1,2}(?:\.\d{1,2})?$/)
    .optional(),
  defaultCurrency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .default('TRY'),
  defaultExpenseAccountCode: z
    .string()
    .regex(/^\d{3}(?:\.\d{2,4})*$/)
    .optional(),
  layoutTemplateHint: z.string().max(120).optional(),
  autoApproveAllowed: z.literal(false).default(false),
});
export type SupplierProfileHint = z.infer<typeof supplierProfileHintSchema>;

export const queueEventTypeSchema = z.enum([
  'document.inspect.requested.v1',
  'document.parse.requested.v1',
  'document.split.requested.v1',
  'document.classify.requested.v1',
  'document.extract.requested.v1',
  'document.direction.requested.v1',
  'export.generate.requested.v1',
  'dsr.purge.requested.v1',
]);

export type QueueEventType = z.infer<typeof queueEventTypeSchema>;

export const documentParsePayloadSchema = z.object({
  documentId: z.string().uuid(),
  storageBucket: z.string().min(3),
  storageObjectKey: z.string().min(3).max(512),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  mimeType: z.enum([
    'application/xml',
    'text/xml',
    'application/pdf',
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/tiff',
  ]),
});

export const queueEventEnvelopeSchema = z.object({
  schemaVersion: z.literal(EVENT_SCHEMA_VERSION),
  messageId: z.string().uuid(),
  eventType: queueEventTypeSchema,
  occurredAt: z.string().datetime(),
  correlationId: correlationIdSchema,
  idempotencyKey: z.string().min(8).max(256),
  tenantId: z.string().uuid(),
  companyId: z.string().uuid(),
  actorUserId: z.string().uuid(),
  payload: z.record(z.string(), z.unknown()),
});

export type QueueEventEnvelope = z.infer<typeof queueEventEnvelopeSchema>;

export interface QueueEnqueueResult {
  messageId: string;
  idempotencyKey: string;
  accepted: boolean;
  deduplicated: boolean;
}

export interface QueuePort {
  enqueue(envelope: QueueEventEnvelope): Promise<QueueEnqueueResult>;
  isHealthy(): Promise<boolean>;
}

// ============================================================================
// FAZ-08: Veri Doğrulama, Finansal Mutabakat, Katmanlı Alan Saklama & Mükerrer
// ============================================================================

export const VALIDATION_RULESET_VERSION = '2026.12.1' as const;

export const validationSeveritySchema = z.enum(['ERROR', 'WARNING']);
export type ValidationSeverity = z.infer<typeof validationSeveritySchema>;

export const validationOutcomeSchema = z.enum([
  'PASSED',
  'NEEDS_REVIEW',
  'FAILED',
  'CLASSIFIED_NO_ENTRY',
]);
export type ValidationOutcome = z.infer<typeof validationOutcomeSchema>;

export const fieldValidationStatusSchema = z.enum(['VALID', 'WARNING', 'ERROR']);
export type FieldValidationStatus = z.infer<typeof fieldValidationStatusSchema>;

export const exchangeRateSourceSchema = z.enum([
  'DOCUMENT_DECLARED',
  'TCMB_PREVIOUS_BUSINESS_DAY_BUYING',
  'USER_SUPPLIED',
]);
export type ExchangeRateSource = z.infer<typeof exchangeRateSourceSchema>;

export const duplicateMatchKindSchema = z.enum([
  'EXACT_CONTENT_HASH',
  'EXACT_ETTN_UUID',
  'EXACT_BUSINESS_KEY',
  'POSSIBLE_DUPLICATE_PARTIAL',
]);
export type DuplicateMatchKind = z.infer<typeof duplicateMatchKindSchema>;

export const duplicateResolutionActionSchema = z.enum([
  'CONFIRMED_DUPLICATE',
  'MARKED_FALSE_POSITIVE',
]);
export type DuplicateResolutionAction = z.infer<typeof duplicateResolutionActionSchema>;

export const validationRuleDefinitionSchema = z.object({
  ruleId: z.string().regex(/^VR-[A-Z]+-\d{3}$/),
  ruleVersion: z.string().min(3).max(24),
  code: z.string().min(3).max(80),
  category: z.enum([
    'REQUIRED_FIELD',
    'FORMAT',
    'OFFICIAL_CODE',
    'RECONCILIATION',
    'FOREIGN_CURRENCY',
    'PERIOD',
    'DUPLICATE',
    'OCR_CONFLICT',
    'DOCUMENT_SCOPE',
  ]),
  severity: validationSeveritySchema,
  blocking: z.boolean(),
  titleTr: z.string().min(3).max(160),
  messageTr: z.string().min(5).max(500),
  remediationTr: z.string().min(5).max(500),
});
export type ValidationRuleDefinition = z.infer<typeof validationRuleDefinitionSchema>;

export const validationFindingSchema = z.object({
  ruleId: z.string().regex(/^VR-[A-Z]+-\d{3}$/),
  ruleVersion: z.string().min(3).max(24),
  code: z.string().min(3).max(80),
  severity: validationSeveritySchema,
  blocking: z.boolean(),
  field: z.string().nullable(),
  messageTr: z.string().min(3).max(500),
  remediationTr: z.string().min(3).max(500),
  expectedValue: z.string().nullable().optional(),
  actualValue: z.string().nullable().optional(),
  differenceAmount: z.string().nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
});
export type ValidationFinding = z.infer<typeof validationFindingSchema>;

export const ocrCandidateSchema = z.object({
  value: z.string().nullable(),
  confidence: z.string().regex(/^(?:0(?:\.\d{1,4})?|1(?:\.0{1,4})?)$/),
  extractor: z.string().min(2).max(64),
  tier: extractionTierSchema,
});
export type OcrCandidate = z.infer<typeof ocrCandidateSchema>;

export const documentFieldStateSchema = z.object({
  fieldName: z.string().min(1).max(64),
  sourceValue: z.string().nullable(),
  sourceConfidence: z.string().regex(/^(?:0(?:\.\d{1,4})?|1(?:\.0{1,4})?)$/),
  sourceExtractor: z.string().min(2).max(64),
  sourceTier: extractionTierSchema,
  sourceLocation: extractionFieldSourceSchema,
  ocrCandidates: z.array(ocrCandidateSchema).default([]),
  hasOcrConflict: z.boolean().default(false),
  suggestedValue: z.string().nullable(),
  suggestionReasonCode: z.string().max(80).nullable(),
  userCorrectedValue: z.string().nullable(),
  correctedByUserId: z.string().uuid().nullable(),
  correctedAt: z.string().datetime().nullable(),
  correctionReason: z.string().max(300).nullable(),
  conflictResolved: z.boolean().default(false),
  effectiveValue: z.string().nullable(),
  validationStatus: fieldValidationStatusSchema,
  ruleCodes: z.array(z.string()),
});
export type DocumentFieldState = z.infer<typeof documentFieldStateSchema>;

export const invoiceLineInputSchema = z.object({
  lineNumber: z.number().int().min(1),
  description: z.string().max(300).optional(),
  quantity: z.string().min(1).max(32),
  unitPrice: z.string().min(1).max(32),
  discountAmount: z.string().max(32).optional(),
  lineExtensionAmount: z.string().min(1).max(32),
  vatRate: z.string().min(1).max(16),
  vatAmount: z.string().max(32).optional(),
  withholdingCode: z.string().max(16).optional(),
  withholdingAmount: z.string().max(32).optional(),
  exemptionCode: z.string().max(16).optional(),
});
export type InvoiceLineInput = z.infer<typeof invoiceLineInputSchema>;

export const reconciliationSummarySchema = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/),
  computedLineExtensionTotal: z.string().nullable(),
  declaredLineExtensionTotal: z.string().nullable(),
  declaredAllowanceTotal: z.string(),
  declaredChargeTotal: z.string(),
  computedTaxExclusiveAmount: z.string().nullable(),
  declaredTaxExclusiveAmount: z.string().nullable(),
  computedTaxAmount: z.string().nullable(),
  declaredTaxAmount: z.string().nullable(),
  computedWithholdingTaxAmount: z.string(),
  declaredWithholdingTaxAmount: z.string(),
  computedPayableAmount: z.string().nullable(),
  declaredPayableAmount: z.string().nullable(),
  payableDifference: z.string().nullable(),
  autoPassTolerance: z.string(),
  humanReviewBand: z.string(),
  exchangeRate: z.string().nullable(),
  exchangeRateDate: z.string().nullable(),
  exchangeRateSource: exchangeRateSourceSchema.nullable(),
  tryEquivalentPayable: z.string().nullable(),
  smmmPolicyStatus: z.enum(['PENDING_SMMM_APPROVAL', 'APPROVED']),
});
export type ReconciliationSummary = z.infer<typeof reconciliationSummarySchema>;

export const duplicateCandidateSchema = z.object({
  matchedDocumentId: z.string().uuid(),
  matchKind: duplicateMatchKindSchema,
  blocking: z.boolean(),
  matchedFields: z.array(z.string()),
  resolvedAsFalsePositive: z.boolean().default(false),
  resolutionReason: z.string().max(300).nullable().default(null),
});
export type DuplicateCandidate = z.infer<typeof duplicateCandidateSchema>;

export const documentValidationResultSchema = z.object({
  validationRunId: z.string().uuid(),
  rulesetVersion: z.literal(VALIDATION_RULESET_VERSION),
  documentId: z.string().uuid(),
  tenantId: z.string().uuid(),
  companyId: z.string().uuid(),
  documentCategory: documentCategorySchema,
  outcome: validationOutcomeSchema,
  eligibleForJournalEntry: z.boolean(),
  requiresHumanApproval: z.literal(true),
  despatchMatchingScope: z.enum(['NOT_APPLICABLE', 'DEFERRED_V2']),
  errorCount: z.number().int().min(0),
  warningCount: z.number().int().min(0),
  findings: z.array(validationFindingSchema),
  reconciliation: reconciliationSummarySchema,
  duplicates: z.array(duplicateCandidateSchema),
  fieldStates: z.record(z.string(), documentFieldStateSchema),
  validatedAt: z.string().datetime(),
});
export type DocumentValidationResult = z.infer<typeof documentValidationResultSchema>;

export const manualFieldCorrectionItemSchema = z.object({
  fieldName: z.string().min(1).max(64),
  value: z.string().max(500).nullable(),
  reason: z.string().min(3).max(300),
  resolveOcrConflict: z.boolean().optional(),
});

export const patchDocumentFieldsSchema = z.object({
  corrections: z.array(manualFieldCorrectionItemSchema).min(1).max(40),
  lines: z.array(invoiceLineInputSchema).optional(),
  activeFiscalPeriodYm: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
    .optional(),
});
export type PatchDocumentFieldsInput = z.infer<typeof patchDocumentFieldsSchema>;

export const runValidationInputSchema = z.object({
  lines: z.array(invoiceLineInputSchema).optional(),
  activeFiscalPeriodYm: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
    .optional(),
  exchangeRateSource: exchangeRateSourceSchema.optional(),
  exchangeRateDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  ocrConflicts: z.record(z.string(), z.array(ocrCandidateSchema)).optional(),
  smmmFxPolicyApproved: z.boolean().optional(),
});
export type RunValidationInput = z.infer<typeof runValidationInputSchema>;

export const resolveDuplicateInputSchema = z.object({
  matchedDocumentId: z.string().uuid(),
  action: duplicateResolutionActionSchema,
  reason: z.string().min(5).max(300),
});
export type ResolveDuplicateInput = z.infer<typeof resolveDuplicateInputSchema>;

// ============================================================================
// FAZ-09: Hesap Planı, Cari/Stok Eşleme & Sürümlü Deterministik Kural Motoru
// ============================================================================

export const TDHP_TEMPLATE_VERSION = 'TDHP-2026.1' as const;
export const ACCOUNTING_RULE_ENGINE_VERSION = '2026.12.1' as const;

export const chartAccountCodeSchema = z
  .string()
  .trim()
  .regex(/^[1-9]\d{2}(?:\.[0-9A-Za-z]{1,6}){0,4}$/, 'Geçersiz Tekdüzen/muavin hesap kodu biçimi.');

export const fiscalPeriodYmSchema = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Dönem YYYY-AA biçiminde olmalıdır.');

export const accountTypeSchema = z.enum([
  'ASSET',
  'LIABILITY',
  'EQUITY',
  'REVENUE',
  'EXPENSE',
  'COST',
  'OFF_BALANCE',
]);
export type AccountType = z.infer<typeof accountTypeSchema>;

export const accountSourceSchema = z.enum([
  'TDHP_DEFAULT',
  'IMPORTED_TARGET_PROGRAM',
  'TENANT_CUSTOM',
]);
export type AccountSource = z.infer<typeof accountSourceSchema>;

export const smmmSignoffStatusSchema = z.enum(['PENDING_SMMM_APPROVAL', 'APPROVED']);
export type SmmmSignoffStatus = z.infer<typeof smmmSignoffStatusSchema>;

export const chartOfAccountsEntrySchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().uuid(),
  companyId: z.string().uuid(),
  code: chartAccountCodeSchema,
  name: z.string().min(2).max(200),
  accountClass: z.number().int().min(1).max(9),
  accountType: accountTypeSchema,
  parentCode: chartAccountCodeSchema.nullable(),
  level: z.number().int().min(1).max(5),
  isPostable: z.boolean(),
  isActive: z.boolean(),
  validFromPeriodYm: fiscalPeriodYmSchema,
  validToPeriodYm: fiscalPeriodYmSchema.nullable(),
  source: accountSourceSchema,
  isCustomized: z.boolean(),
  defaultTemplateVersion: z.string().max(32).nullable(),
  defaultTemplateCode: z.string().max(32).nullable(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .default('TRY'),
  createdByUserId: z.string().uuid().nullable(),
  updatedByUserId: z.string().uuid().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type ChartOfAccountsEntry = z.infer<typeof chartOfAccountsEntrySchema>;

export const createChartAccountInputSchema = z.object({
  code: chartAccountCodeSchema,
  name: z.string().trim().min(2).max(200),
  accountType: accountTypeSchema.optional(),
  parentCode: chartAccountCodeSchema.nullable().optional(),
  isPostable: z.boolean().default(true),
  isActive: z.boolean().default(true),
  validFromPeriodYm: fiscalPeriodYmSchema.default('2026-01'),
  validToPeriodYm: fiscalPeriodYmSchema.nullable().default(null),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .default('TRY'),
});
export type CreateChartAccountInput = z.infer<typeof createChartAccountInputSchema>;

export const updateChartAccountInputSchema = z.object({
  name: z.string().trim().min(2).max(200).optional(),
  isPostable: z.boolean().optional(),
  isActive: z.boolean().optional(),
  validFromPeriodYm: fiscalPeriodYmSchema.optional(),
  validToPeriodYm: fiscalPeriodYmSchema.nullable().optional(),
  reason: z.string().trim().min(3).max(300),
});
export type UpdateChartAccountInput = z.infer<typeof updateChartAccountInputSchema>;

export const coaImportColumnMappingSchema = z.object({
  codeColumn: z.string().trim().min(1).max(64).default('hesap_kodu'),
  nameColumn: z.string().trim().min(1).max(64).default('hesap_adi'),
  parentCodeColumn: z.string().trim().min(1).max(64).optional(),
  isActiveColumn: z.string().trim().min(1).max(64).optional(),
  isPostableColumn: z.string().trim().min(1).max(64).optional(),
  validFromColumn: z.string().trim().min(1).max(64).optional(),
  validToColumn: z.string().trim().min(1).max(64).optional(),
});
export type CoaImportColumnMapping = z.infer<typeof coaImportColumnMappingSchema>;

export const importChartOfAccountsInputSchema = z.object({
  sourceProgramLabel: z.string().trim().min(2).max(80).default('TARGET_PROGRAM_CSV'),
  delimiter: z.enum([';', ',', '\t']).optional(),
  csvContent: z.string().min(3).max(2_000_000),
  dryRun: z.boolean().default(true),
  columnMapping: coaImportColumnMappingSchema.optional(),
  defaultValidFromPeriodYm: fiscalPeriodYmSchema.default('2026-01'),
});
export type ImportChartOfAccountsInput = z.infer<typeof importChartOfAccountsInputSchema>;

export const counterpartyRoleSchema = z.enum(['SUPPLIER', 'CUSTOMER', 'BOTH']);
export type CounterpartyRole = z.infer<typeof counterpartyRoleSchema>;

export const counterpartyCardSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().uuid(),
  companyId: z.string().uuid(),
  taxNumber: z.string().regex(/^\d{10,11}$/),
  legalName: z.string().min(2).max(200),
  role: counterpartyRoleSchema,
  accountCode: chartAccountCodeSchema,
  isActive: z.boolean(),
  createdByUserId: z.string().uuid().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type CounterpartyCard = z.infer<typeof counterpartyCardSchema>;

export const createCounterpartyCardInputSchema = z.object({
  taxNumber: z
    .string()
    .trim()
    .regex(/^\d{10,11}$/),
  legalName: z.string().trim().min(2).max(200),
  role: counterpartyRoleSchema.default('SUPPLIER'),
  accountCode: chartAccountCodeSchema.optional(),
  isActive: z.boolean().default(true),
});
export type CreateCounterpartyCardInput = z.infer<typeof createCounterpartyCardInputSchema>;

export const itemKindSchema = z.enum(['GOODS', 'SERVICE', 'EXPENSE', 'FIXED_ASSET']);
export type ItemKind = z.infer<typeof itemKindSchema>;

export const itemCardSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().uuid(),
  companyId: z.string().uuid(),
  itemCode: z.string().min(1).max(64),
  itemName: z.string().min(2).max(200),
  itemKind: itemKindSchema,
  unitCode: z.string().min(1).max(16),
  defaultVatRate: z.string().regex(/^\d{1,2}(?:\.\d{1,2})?$/),
  purchaseAccountCode: chartAccountCodeSchema.nullable(),
  salesAccountCode: chartAccountCodeSchema.nullable(),
  aliases: z.array(z.string().min(1).max(120)).default([]),
  isActive: z.boolean(),
  createdByUserId: z.string().uuid().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type ItemCard = z.infer<typeof itemCardSchema>;

export const createItemCardInputSchema = z.object({
  itemCode: z.string().trim().min(1).max(64),
  itemName: z.string().trim().min(2).max(200),
  itemKind: itemKindSchema,
  unitCode: z.string().trim().min(1).max(16),
  defaultVatRate: z
    .string()
    .trim()
    .regex(/^\d{1,2}(?:\.\d{1,2})?$/),
  purchaseAccountCode: chartAccountCodeSchema.nullable().default(null),
  salesAccountCode: chartAccountCodeSchema.nullable().default(null),
  aliases: z.array(z.string().trim().min(1).max(120)).max(20).default([]),
  isActive: z.boolean().default(true),
});
export type CreateItemCardInput = z.infer<typeof createItemCardInputSchema>;

export const counterpartyCodeStrategySchema = z.enum(['SEQUENTIAL_NUMERIC', 'TAX_NUMBER_SUFFIX']);
export type CounterpartyCodeStrategy = z.infer<typeof counterpartyCodeStrategySchema>;

export const companyAccountingSettingsSchema = z.object({
  tenantId: z.string().uuid(),
  companyId: z.string().uuid(),
  supplierParentAccountCode: chartAccountCodeSchema.default('320.01'),
  customerParentAccountCode: chartAccountCodeSchema.default('120.01'),
  counterpartyCodeStrategy: counterpartyCodeStrategySchema.default('SEQUENTIAL_NUMERIC'),
  counterpartyCodeDigits: z.number().int().min(3).max(6).default(3),
  defaultCashAccountCode: chartAccountCodeSchema.default('100.01'),
  defaultBankAccountCode: chartAccountCodeSchema.default('102.01'),
  defaultPurchaseVatAccounts: z.record(z.string(), chartAccountCodeSchema),
  defaultSalesVatAccounts: z.record(z.string(), chartAccountCodeSchema),
  defaultWithholdingPayableAccountCode: chartAccountCodeSchema.default('360.02'),
  defaultSalesReturnAccountCode: chartAccountCodeSchema.default('610.01'),
  returnPurchaseVatMode: z.enum(['391_ILAVE', '191_ALACAK']).default('391_ILAVE'),
  unmatchedAccountBehavior: z
    .literal('REQUIRE_MANUAL_SELECTION')
    .default('REQUIRE_MANUAL_SELECTION'),
  smmmSignoffStatus: smmmSignoffStatusSchema.default('PENDING_SMMM_APPROVAL'),
  updatedByUserId: z.string().uuid().nullable(),
  updatedAt: z.string().datetime(),
});
export type CompanyAccountingSettings = z.infer<typeof companyAccountingSettingsSchema>;

export const updateCompanyAccountingSettingsInputSchema = z.object({
  supplierParentAccountCode: chartAccountCodeSchema.optional(),
  customerParentAccountCode: chartAccountCodeSchema.optional(),
  counterpartyCodeStrategy: counterpartyCodeStrategySchema.optional(),
  counterpartyCodeDigits: z.number().int().min(3).max(6).optional(),
  defaultCashAccountCode: chartAccountCodeSchema.optional(),
  defaultBankAccountCode: chartAccountCodeSchema.optional(),
  defaultPurchaseVatAccounts: z.record(z.string(), chartAccountCodeSchema).optional(),
  defaultSalesVatAccounts: z.record(z.string(), chartAccountCodeSchema).optional(),
  defaultWithholdingPayableAccountCode: chartAccountCodeSchema.optional(),
  defaultSalesReturnAccountCode: chartAccountCodeSchema.optional(),
  returnPurchaseVatMode: z.enum(['391_ILAVE', '191_ALACAK']).optional(),
  reason: z.string().trim().min(3).max(300),
});
export type UpdateCompanyAccountingSettingsInput = z.infer<
  typeof updateCompanyAccountingSettingsInputSchema
>;

export const accountingRuleTypeSchema = z.enum([
  'SUPPLIER_ACCOUNT',
  'DESCRIPTION_ACCOUNT',
  'AMOUNT_THRESHOLD',
  'DOCUMENT_CATEGORY_DEFAULT',
  'COUNTERPARTY_SETTLEMENT',
]);
export type AccountingRuleType = z.infer<typeof accountingRuleTypeSchema>;

export const accountingRuleStatusSchema = z.enum(['DRAFT', 'PUBLISHED', 'DEPRECATED', 'ARCHIVED']);
export type AccountingRuleStatus = z.infer<typeof accountingRuleStatusSchema>;

export const paymentMethodSchema = z.enum(['CREDIT_ACCOUNT', 'CASH', 'BANK', 'CARD', 'UNKNOWN']);
export type PaymentMethod = z.infer<typeof paymentMethodSchema>;

export const accountingRuleConditionSchema = z.object({
  documentCategories: z.array(documentCategorySchema).max(7).optional(),
  invoiceDirections: z.array(invoiceDirectionSchema).max(5).optional(),
  lineItemKinds: z.array(itemKindSchema).max(4).optional(),
  supplierTaxNumber: z
    .string()
    .regex(/^\d{10,11}$/)
    .optional(),
  descriptionKeywords: z.array(z.string().trim().min(2).max(80)).max(15).optional(),
  descriptionMatchMode: z.enum(['ANY', 'ALL']).default('ANY'),
  vatRates: z
    .array(z.string().regex(/^\d{1,2}(?:\.\d{1,2})?$/))
    .max(8)
    .optional(),
  exemptionCode: z.string().trim().min(2).max(16).optional(),
  hasWithholding: z.boolean().optional(),
  paymentMethods: z.array(paymentMethodSchema).max(5).optional(),
  minLineAmount: z
    .string()
    .regex(/^\d+(?:\.\d{1,2})?$/)
    .optional(),
  maxLineAmount: z
    .string()
    .regex(/^\d+(?:\.\d{1,2})?$/)
    .optional(),
  minDocumentTotal: z
    .string()
    .regex(/^\d+(?:\.\d{1,2})?$/)
    .optional(),
  maxDocumentTotal: z
    .string()
    .regex(/^\d+(?:\.\d{1,2})?$/)
    .optional(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .optional(),
});
export type AccountingRuleCondition = z.infer<typeof accountingRuleConditionSchema>;

export const accountingRuleActionSchema = z.object({
  primaryAccountCode: chartAccountCodeSchema.optional(),
  vatAccountCode: chartAccountCodeSchema.optional(),
  counterpartyAccountCode: chartAccountCodeSchema.optional(),
  withholdingAccountCode: chartAccountCodeSchema.optional(),
  requireManualReview: z.boolean().default(false),
  noteTr: z.string().trim().max(300).optional(),
});
export type AccountingRuleAction = z.infer<typeof accountingRuleActionSchema>;

export const accountingRuleVersionSchema = z.object({
  versionId: z.string().uuid(),
  ruleId: z.string().uuid(),
  versionNumber: z.number().int().min(1),
  status: accountingRuleStatusSchema,
  name: z.string().min(3).max(160),
  description: z.string().max(500).nullable(),
  ruleType: accountingRuleTypeSchema,
  priority: z.number().int().min(1).max(1000),
  effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  effectiveTo: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable(),
  conditions: accountingRuleConditionSchema,
  actions: accountingRuleActionSchema,
  changeReason: z.string().min(3).max(300),
  smmmSignoffStatus: smmmSignoffStatusSchema,
  createdByUserId: z.string().uuid(),
  createdAt: z.string().datetime(),
  approvedByUserId: z.string().uuid().nullable(),
  approvedAt: z.string().datetime().nullable(),
  approvalNote: z.string().max(300).nullable(),
});
export type AccountingRuleVersion = z.infer<typeof accountingRuleVersionSchema>;

export const createAccountingRuleInputSchema = z.object({
  name: z.string().trim().min(3).max(160),
  description: z.string().trim().max(500).nullable().default(null),
  ruleType: accountingRuleTypeSchema,
  priority: z.number().int().min(1).max(1000).default(100),
  effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  effectiveTo: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .default(null),
  conditions: accountingRuleConditionSchema,
  actions: accountingRuleActionSchema,
  changeReason: z.string().trim().min(3).max(300),
});
export type CreateAccountingRuleInput = z.infer<typeof createAccountingRuleInputSchema>;

export const updateAccountingRuleInputSchema = createAccountingRuleInputSchema;
export type UpdateAccountingRuleInput = z.infer<typeof updateAccountingRuleInputSchema>;

export const publishAccountingRuleInputSchema = z.object({
  approvalNote: z.string().trim().min(3).max(300),
  smmmSignoffStatus: smmmSignoffStatusSchema.optional(),
});
export type PublishAccountingRuleInput = z.infer<typeof publishAccountingRuleInputSchema>;

export const llmAccountSuggestionSchema = z.object({
  lineNumber: z.number().int().min(1),
  suggestedAccountCode: z.string().trim().min(3).max(32),
  confidence: z.string().regex(/^(?:0(?:\.\d{1,4})?|1(?:\.0{1,4})?)$/),
  explanationTr: z.string().min(5).max(500),
  modelId: z.string().min(2).max(80),
  promptVersion: z.string().min(2).max(32),
  autoApplied: z.literal(false).default(false),
});
export type LlmAccountSuggestion = z.infer<typeof llmAccountSuggestionSchema>;

export const accountingRuleEvalLineInputSchema = z.object({
  lineNumber: z.number().int().min(1),
  itemCode: z.string().trim().max(64).optional(),
  description: z.string().trim().min(1).max(300),
  itemKind: itemKindSchema.optional(),
  unitCode: z.string().trim().max(16).optional(),
  quantity: z
    .string()
    .regex(/^\d+(?:\.\d{1,6})?$/)
    .default('1'),
  lineExtensionAmount: z.string().regex(/^\d+(?:\.\d{1,2})?$/),
  vatRate: z.string().regex(/^\d{1,2}(?:\.\d{1,2})?$/),
  vatAmount: z.string().regex(/^\d+(?:\.\d{1,2})?$/),
  withholdingAmount: z
    .string()
    .regex(/^\d+(?:\.\d{1,2})?$/)
    .default('0.00'),
  withholdingCode: z.string().trim().max(16).optional(),
  exemptionCode: z.string().trim().max(16).optional(),
});
export type AccountingRuleEvalLineInput = z.infer<typeof accountingRuleEvalLineInputSchema>;

export const accountingRuleEvalDocumentInputSchema = z.object({
  documentId: z.string().min(1).max(128).optional(),
  documentNumber: z.string().trim().min(1).max(64),
  issueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  fiscalPeriodYm: fiscalPeriodYmSchema.optional(),
  documentCategory: documentCategorySchema,
  invoiceDirection: invoiceDirectionSchema,
  paymentMethod: paymentMethodSchema.default('CREDIT_ACCOUNT'),
  counterpartyTaxNumber: z
    .string()
    .trim()
    .regex(/^\d{10,11}$/)
    .nullable()
    .optional(),
  counterpartyName: z.string().trim().max(200).nullable().optional(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .default('TRY'),
  payableAmount: z.string().regex(/^\d+(?:\.\d{1,2})?$/),
  lines: z.array(accountingRuleEvalLineInputSchema).min(1).max(200),
  llmSuggestions: z.array(llmAccountSuggestionSchema).max(200).default([]),
});
export type AccountingRuleEvalDocumentInput = z.infer<typeof accountingRuleEvalDocumentInputSchema>;

export const dryRunAccountingRuleInputSchema = z.object({
  candidateRule: createAccountingRuleInputSchema,
  sampleDocuments: z.array(accountingRuleEvalDocumentInputSchema).min(1).max(25),
});
export type DryRunAccountingRuleInput = z.infer<typeof dryRunAccountingRuleInputSchema>;

export const recordApprovedCorrectionInputSchema = z.object({
  documentId: z.string().min(1).max(128),
  lineNumber: z.number().int().min(1).default(1),
  documentCategory: documentCategorySchema,
  invoiceDirection: invoiceDirectionSchema,
  supplierTaxNumber: z
    .string()
    .trim()
    .regex(/^\d{10,11}$/)
    .nullable()
    .optional(),
  descriptionSample: z.string().trim().min(2).max(300),
  selectedAccountCode: chartAccountCodeSchema,
  previousAccountCode: chartAccountCodeSchema.nullable().default(null),
  vatRate: z
    .string()
    .regex(/^\d{1,2}(?:\.\d{1,2})?$/)
    .optional(),
  lineAmount: z
    .string()
    .regex(/^\d+(?:\.\d{1,2})?$/)
    .optional(),
  reason: z.string().trim().min(3).max(300),
});
export type RecordApprovedCorrectionInput = z.infer<typeof recordApprovedCorrectionInputSchema>;

export const generateRuleSuggestionsInputSchema = z.object({
  minOccurrences: z.number().int().min(2).max(20).default(2),
});
export type GenerateRuleSuggestionsInput = z.infer<typeof generateRuleSuggestionsInputSchema>;

export const ruleSuggestionStatusSchema = z.enum([
  'PENDING_REVIEW',
  'ACCEPTED_AS_DRAFT',
  'REJECTED',
]);
export type RuleSuggestionStatus = z.infer<typeof ruleSuggestionStatusSchema>;

export const ruleSuggestionDecisionInputSchema = z.object({
  decision: z.enum(['ACCEPT_AS_DRAFT', 'REJECT']),
  reason: z.string().trim().min(3).max(300),
  effectiveFrom: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  priority: z.number().int().min(1).max(1000).optional(),
});
export type RuleSuggestionDecisionInput = z.infer<typeof ruleSuggestionDecisionInputSchema>;

// ============================================================================
// FAZ-10: Yevmiye Taslağı, Kayıt Türleri (ADR-0001), İnsan Onayı & Versiyonlama
// ============================================================================

export const JOURNAL_DRAFT_SCHEMA_VERSION = '2026.12.1' as const;
export const BULK_APPROVAL_MIN_CONFIDENCE = '0.9500' as const;

export const recordDraftTypeSchema = z.enum([
  'JOURNAL_ENTRY',
  'PRE_ACCOUNTING_INVOICE',
  'DISPATCH_NOTE',
]);
export type RecordDraftType = z.infer<typeof recordDraftTypeSchema>;

export const journalDraftStatusSchema = z.enum([
  'DRAFT',
  'IN_REVIEW',
  'APPROVED',
  'REJECTED',
  'EXPORTED',
  'SUPERSEDED',
]);
export type JournalDraftStatus = z.infer<typeof journalDraftStatusSchema>;

export const draftReviewFlagCodeSchema = z.enum([
  'LOW_CONFIDENCE',
  'MISSING_ACCOUNT',
  'RECONCILIATION_MISMATCH',
  'REGULATORY_DECISION_REQUIRED',
  'RULE_CONFLICT_AMBIGUOUS',
  'DIRECTION_MISMATCH',
  'MVP_NON_JOURNAL_SCOPE',
]);
export type DraftReviewFlagCode = z.infer<typeof draftReviewFlagCodeSchema>;

export const draftReviewFlagSchema = z.object({
  code: draftReviewFlagCodeSchema,
  severity: z.enum(['WARNING', 'ERROR']),
  blockingForApproval: z.boolean(),
  blockingForBulkApproval: z.boolean(),
  field: z.string().max(80).nullable(),
  lineNumber: z.number().int().min(1).nullable(),
  messageTr: z.string().min(3).max(500),
  remediationTr: z.string().min(3).max(500),
});
export type DraftReviewFlag = z.infer<typeof draftReviewFlagSchema>;

export const journalDraftLineMappingSourceSchema = z.enum([
  'RULE',
  'ITEM_CARD',
  'COUNTERPARTY_CARD',
  'RETURN_DEFAULT',
  'CASH_DEFAULT',
  'BANK_DEFAULT',
  'MANUAL_USER_OVERRIDE',
]);
export type JournalDraftLineMappingSource = z.infer<typeof journalDraftLineMappingSourceSchema>;

export const decimalAmount2Schema = z
  .string()
  .trim()
  .regex(
    /^\d+\.\d{2}$/,
    'Tutar tam olarak 2 ondalık basamaklı pozitif/sıfır string olmalıdır (örn. 1250.50).',
  );

export const confidenceScore4Schema = z.string().regex(/^(?:0(?:\.\d{1,4})?|1(?:\.0{1,4})?)$/);

export const journalDraftLineSchema = z.object({
  id: z.string().uuid(),
  lineNumber: z.number().int().min(1),
  accountCode: chartAccountCodeSchema.nullable(),
  accountName: z.string().min(1).max(200),
  description: z.string().min(1).max(300),
  debit: decimalAmount2Schema,
  credit: decimalAmount2Schema,
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .default('TRY'),
  sourceDocumentId: z.string().min(1).max(128),
  sourceDocumentLineNumber: z.number().int().min(1).nullable(),
  sourceField: z.string().min(2).max(120),
  sourceFieldRef: z.string().max(256).nullable(),
  mappingSource: journalDraftLineMappingSourceSchema,
  appliedRuleId: z.string().uuid().nullable(),
  appliedRuleVersionId: z.string().uuid().nullable(),
  appliedRuleVersionNumber: z.number().int().min(1).nullable(),
  appliedRuleName: z.string().max(160).nullable(),
  ruleTrace: z.string().min(2).max(300),
  confidence: confidenceScore4Schema.default('1.0000'),
  requiresManualReview: z.boolean().default(false),
});
export type JournalDraftLine = z.infer<typeof journalDraftLineSchema>;

export const preAccountingInvoiceLineSchema = z.object({
  lineNumber: z.number().int().min(1),
  itemCode: z.string().max(64).nullable().default(null),
  description: z.string().min(1).max(300),
  quantity: z.string().regex(/^\d+(?:\.\d{1,6})?$/),
  unitCode: z.string().min(1).max(16).default('C62'),
  unitPrice: z.string().regex(/^\d+(?:\.\d{1,6})?$/),
  lineExtensionAmount: decimalAmount2Schema,
  vatRate: z.string().regex(/^\d{1,2}(?:\.\d{1,2})?$/),
  vatAmount: decimalAmount2Schema,
});
export type PreAccountingInvoiceLine = z.infer<typeof preAccountingInvoiceLineSchema>;

export const preAccountingInvoicePayloadSchema = z.object({
  documentNumber: z.string().min(1).max(64),
  issueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  invoiceDirection: invoiceDirectionSchema,
  counterpartyTaxNumber: z
    .string()
    .regex(/^\d{10,11}$/)
    .nullable(),
  counterpartyName: z.string().min(1).max(200),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .default('TRY'),
  taxExclusiveAmount: decimalAmount2Schema,
  taxAmount: decimalAmount2Schema,
  payableAmount: decimalAmount2Schema,
  lines: z.array(preAccountingInvoiceLineSchema).min(1).max(200),
});
export type PreAccountingInvoicePayload = z.infer<typeof preAccountingInvoicePayloadSchema>;

export const dispatchNoteItemSchema = z.object({
  lineNumber: z.number().int().min(1),
  itemCode: z.string().max(64).nullable().default(null),
  description: z.string().min(1).max(300),
  quantity: z.string().regex(/^\d+(?:\.\d{1,6})?$/),
  unitCode: z.string().min(1).max(16).default('C62'),
});
export type DispatchNoteItem = z.infer<typeof dispatchNoteItemSchema>;

export const dispatchNotePayloadSchema = z.object({
  dispatchNumber: z.string().min(1).max(64),
  issueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  shipperTaxNumber: z
    .string()
    .regex(/^\d{10,11}$/)
    .nullable(),
  recipientTaxNumber: z
    .string()
    .regex(/^\d{10,11}$/)
    .nullable(),
  recipientName: z.string().min(1).max(200),
  linkedInvoiceNumber: z.string().max(64).nullable().default(null),
  items: z.array(dispatchNoteItemSchema).min(1).max(200),
});
export type DispatchNotePayload = z.infer<typeof dispatchNotePayloadSchema>;

export const draftCommentCategorySchema = z.enum([
  'REVIEW_NOTE',
  'CORRECTION_EXPLANATION',
  'REGULATORY_NOTE',
  'REJECTION_NOTE',
]);
export type DraftCommentCategory = z.infer<typeof draftCommentCategorySchema>;

export const createJournalDraftInputSchema = z.object({
  recordType: recordDraftTypeSchema.default('JOURNAL_ENTRY'),
  documentId: z.string().uuid(),
  idempotencyKey: z.string().trim().min(8).max(256).optional(),
  documentInput: accountingRuleEvalDocumentInputSchema,
  overallConfidence: confidenceScore4Schema.default('1.0000'),
  reconciliationStatus: validationOutcomeSchema.default('PASSED'),
  reconciliationDifference: decimalAmount2Schema.default('0.00'),
  regulatoryNotes: z.array(z.string().trim().min(3).max(300)).max(20).default([]),
  description: z.string().trim().min(2).max(300).optional(),
  preAccountingInvoicePayload: preAccountingInvoicePayloadSchema.optional(),
  dispatchNotePayload: dispatchNotePayloadSchema.optional(),
});
export type CreateJournalDraftInput = z.infer<typeof createJournalDraftInputSchema>;

export const editJournalDraftLineInputSchema = z.object({
  lineNumber: z.number().int().min(1),
  accountCode: chartAccountCodeSchema.nullable(),
  accountName: z.string().trim().min(1).max(200),
  description: z.string().trim().min(1).max(300),
  debit: decimalAmount2Schema,
  credit: decimalAmount2Schema,
  sourceDocumentLineNumber: z.number().int().min(1).nullable().default(null),
  sourceField: z.string().trim().min(2).max(120),
  sourceFieldRef: z.string().trim().max(256).nullable().default(null),
  mappingSource: journalDraftLineMappingSourceSchema.default('MANUAL_USER_OVERRIDE'),
  appliedRuleId: z.string().uuid().nullable().default(null),
  appliedRuleVersionId: z.string().uuid().nullable().default(null),
  appliedRuleVersionNumber: z.number().int().min(1).nullable().default(null),
  appliedRuleName: z.string().trim().max(160).nullable().default(null),
  ruleTrace: z.string().trim().min(2).max(300).default('Kullanıcı manuel düzeltmesi'),
});
export type EditJournalDraftLineInput = z.infer<typeof editJournalDraftLineInputSchema>;

export const patchJournalDraftInputSchema = z.object({
  expectedVersion: z.number().int().min(1),
  description: z.string().trim().min(2).max(300).optional(),
  lines: z.array(editJournalDraftLineInputSchema).min(1).max(300),
  reason: z.string().trim().min(3).max(300),
  regulatoryResolutionNote: z.string().trim().min(3).max(300).optional(),
});
export type PatchJournalDraftInput = z.infer<typeof patchJournalDraftInputSchema>;

export const addDraftCommentInputSchema = z.object({
  body: z.string().trim().min(2).max(500),
  category: draftCommentCategorySchema.default('REVIEW_NOTE'),
});
export type AddDraftCommentInput = z.infer<typeof addDraftCommentInputSchema>;

export const approveJournalDraftInputSchema = z.object({
  expectedVersion: z.number().int().min(1),
  reason: z.string().trim().min(3).max(300),
  acknowledgeRegulatoryDecisions: z.boolean().default(false),
});
export type ApproveJournalDraftInput = z.infer<typeof approveJournalDraftInputSchema>;

export const rejectJournalDraftInputSchema = z.object({
  expectedVersion: z.number().int().min(1),
  reason: z.string().trim().min(5).max(300),
});
export type RejectJournalDraftInput = z.infer<typeof rejectJournalDraftInputSchema>;

export const reopenJournalDraftInputSchema = z.object({
  expectedVersion: z.number().int().min(1),
  reason: z.string().trim().min(5).max(300),
});
export type ReopenJournalDraftInput = z.infer<typeof reopenJournalDraftInputSchema>;

export const revokeJournalApprovalInputSchema = z.object({
  expectedVersion: z.number().int().min(1),
  reason: z.string().trim().min(5).max(300),
});
export type RevokeJournalApprovalInput = z.infer<typeof revokeJournalApprovalInputSchema>;

export const createExportedRevisionInputSchema = z.object({
  expectedVersion: z.number().int().min(1),
  acknowledgeExportedWarning: z.literal(true),
  reason: z.string().trim().min(5).max(300),
});
export type CreateExportedRevisionInput = z.infer<typeof createExportedRevisionInputSchema>;

export const bulkApproveItemInputSchema = z.object({
  draftId: z.string().uuid(),
  expectedVersion: z.number().int().min(1),
});

export const bulkApproveJournalDraftsInputSchema = z.object({
  items: z.array(bulkApproveItemInputSchema).min(1).max(100),
  reason: z.string().trim().min(3).max(300),
});
export type BulkApproveJournalDraftsInput = z.infer<typeof bulkApproveJournalDraftsInputSchema>;

export const finalizeExportGateInputSchema = z.object({
  expectedVersion: z.number().int().min(1),
  targetProgram: z.string().trim().min(2).max(64).default('LEDGERA_STANDARD_XLSX_V1'),
  markExported: z.boolean().default(false),
  exportBatchId: z.string().uuid().optional(),
});
export type FinalizeExportGateInput = z.infer<typeof finalizeExportGateInputSchema>;

// ============================================================================
// FAZ-11: Dışa Aktarma (Vendor-Bağımsız Excel/CSV v1) & Entegrasyon Sözleşmeleri
// ============================================================================

export const EXPORT_LIMITS = {
  maxRowsPerFile: 50_000,
  maxFileBytes: 25 * 1024 * 1024,
  asyncRowThreshold: 250,
  downloadUrlTtlSeconds: 120,
  defaultRetentionDays: 30,
  maxDraftIdsPerJob: 5_000,
} as const;

export const LEDGERA_STANDARD_TEMPLATE_VERSION = 'ledgera-standard-journal/v1.0.0' as const;

export const LEDGERA_STANDARD_COLUMNS = [
  'FIS_GRUP_NO',
  'SATIR_NO',
  'FIS_TARIHI',
  'DONEM',
  'BELGE_NO',
  'BELGE_TURU',
  'HESAP_KODU',
  'HESAP_ADI',
  'ACIKLAMA',
  'BORC',
  'ALACAK',
  'PARA_BIRIMI',
  'KARSI_TARAF_VKN_TCKN',
  'KARSI_TARAF_UNVAN',
  'KAYNAK_BELGE_ID',
  'UYGULANAN_KURAL_SURUMU',
  'ONAY_DURUMU',
] as const;
export type LedgeraStandardColumn = (typeof LEDGERA_STANDARD_COLUMNS)[number];

export const exportProfileCodeSchema = z.enum([
  'LEDGERA_STANDARD_XLSX_V1',
  'LEDGERA_STANDARD_CSV_UTF8_V1',
  'LEDGERA_STANDARD_CSV_TR_EXCEL_V1',
  'ZIRVE_V1_PENDING',
  'LOGO_V1_PENDING',
  'LUCA_V1_PENDING',
]);
export type ExportProfileCode = z.infer<typeof exportProfileCodeSchema>;

export const exportFileFormatSchema = z.enum(['XLSX', 'CSV']);
export type ExportFileFormat = z.infer<typeof exportFileFormatSchema>;

export const exportEncodingSchema = z.enum(['UTF8_BOM', 'WINDOWS_1254', 'OOXML_UTF8']);
export type ExportEncoding = z.infer<typeof exportEncodingSchema>;

export const exportDateFormatSchema = z.enum(['ISO_YYYY_MM_DD', 'TR_DD_MM_YYYY']);
export type ExportDateFormat = z.infer<typeof exportDateFormatSchema>;

export const exportDecimalSeparatorSchema = z.enum(['DOT', 'COMMA']);
export type ExportDecimalSeparator = z.infer<typeof exportDecimalSeparatorSchema>;

export const exportJobStatusSchema = z.enum([
  'QUEUED',
  'PROCESSING',
  'COMPLETED',
  'FAILED',
  'IMPORT_CONFIRMED',
  'EXPIRED_PURGED',
]);
export type ExportJobStatus = z.infer<typeof exportJobStatusSchema>;

export const exportExecutionModeSchema = z.enum(['AUTO', 'SYNC', 'ASYNC']);
export type ExportExecutionMode = z.infer<typeof exportExecutionModeSchema>;

export const createExportJobInputSchema = z.object({
  profileCode: z.string().trim().min(2).max(64),
  templateVersion: z.string().trim().min(2).max(64).optional(),
  draftIds: z.array(z.string().uuid()).min(1).max(EXPORT_LIMITS.maxDraftIdsPerJob).optional(),
  fiscalPeriodYm: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
    .optional(),
  dateFrom: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  dateTo: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  encodingOverride: exportEncodingSchema.optional(),
  dateFormatOverride: exportDateFormatSchema.optional(),
  executionMode: exportExecutionModeSchema.default('AUTO'),
  allowReExportOfExported: z.boolean().default(false),
  regenerateReason: z.string().trim().min(5).max(300).optional(),
  retentionDays: z.number().int().min(1).max(365).default(EXPORT_LIMITS.defaultRetentionDays),
  idempotencyKey: z.string().trim().min(8).max(256).optional(),
});
export type CreateExportJobInput = z.infer<typeof createExportJobInputSchema>;

export const confirmExportImportedInputSchema = z.object({
  confirmImportNote: z.string().trim().min(5).max(300),
  targetApplicationName: z.string().trim().min(2).max(120),
  verifiedTotalMatch: z.literal(true),
});
export type ConfirmExportImportedInput = z.infer<typeof confirmExportImportedInputSchema>;

export const createDownloadLinkInputSchema = z.object({
  expiresInSeconds: z
    .number()
    .int()
    .min(15)
    .max(EXPORT_LIMITS.downloadUrlTtlSeconds)
    .default(EXPORT_LIMITS.downloadUrlTtlSeconds),
});
export type CreateDownloadLinkInput = z.infer<typeof createDownloadLinkInputSchema>;

export const integrationProviderCodeSchema = z.enum([
  'ZIRVE_API',
  'LOGO_API',
  'LUCA_API',
  'SANDBOX_MOCK_API',
]);
export type IntegrationProviderCode = z.infer<typeof integrationProviderCodeSchema>;

export const integrationCredentialStatusSchema = z.enum(['ACTIVE', 'ROTATING', 'REVOKED']);
export type IntegrationCredentialStatus = z.infer<typeof integrationCredentialStatusSchema>;

export const upsertIntegrationCredentialInputSchema = z.object({
  providerCode: integrationProviderCodeSchema,
  displayName: z.string().trim().min(2).max(120),
  endpointBaseUrl: z.string().url().max(300),
  clientId: z.string().trim().min(2).max(128),
  clientSecret: z.string().trim().min(8).max(512),
  apiKey: z.string().trim().min(8).max(512).optional(),
  allowedScopes: z
    .array(z.string().trim().min(2).max(64))
    .min(1)
    .max(20)
    .default(['journal:write']),
});
export type UpsertIntegrationCredentialInput = z.infer<
  typeof upsertIntegrationCredentialInputSchema
>;

export const dispatchIntegrationBatchInputSchema = z.object({
  providerCode: integrationProviderCodeSchema,
  credentialId: z.string().uuid(),
  exportJobId: z.string().uuid().optional(),
  draftIds: z.array(z.string().uuid()).min(1).max(500).optional(),
  idempotencyKey: z.string().trim().min(8).max(256).optional(),
  maxRetries: z.number().int().min(0).max(5).default(2),
});
export type DispatchIntegrationBatchInput = z.infer<typeof dispatchIntegrationBatchInputSchema>;

export const integrationBatchStatusSchema = z.enum([
  'COMPLETED',
  'PARTIAL_FAILED',
  'FAILED',
  'BLOCKED_UNVERIFIED_CONTRACT',
]);
export type IntegrationBatchStatus = z.infer<typeof integrationBatchStatusSchema>;

export const integrationErrorQueueStatusSchema = z.enum([
  'PENDING_RETRY',
  'RETRIED_SUCCEEDED',
  'DEAD_LETTERED',
  'RESOLVED_MANUALLY',
]);
export type IntegrationErrorQueueStatus = z.infer<typeof integrationErrorQueueStatusSchema>;
