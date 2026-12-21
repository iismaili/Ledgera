import type {
  DocumentFieldState,
  DocumentValidationResult,
  DuplicateResolutionAction,
} from '@ledgera/contracts';

export const VALIDATION_STORE_TOKEN = Symbol('VALIDATION_STORE');
export const VALIDATION_CONFIG_TOKEN = Symbol('VALIDATION_CONFIG');

export interface DuplicateResolutionRecord {
  id: string;
  tenantId: string;
  companyId: string;
  documentId: string;
  matchedDocumentId: string;
  action: DuplicateResolutionAction;
  reason: string;
  decidedByUserId: string;
  correlationId: string;
  createdAt: Date;
}

export interface DocumentValidationIndexEntry {
  tenantId: string;
  companyId: string;
  documentId: string;
  contentHash: string;
  documentCategory: string;
  invoiceDirection: string;
  ettn: string | null;
  documentNumber: string | null;
  supplierTaxNumber: string | null;
  issueDate: string | null;
  payableAmount: string | null;
  currency: string;
}

export interface ValidationRuntimeConfig {
  readonly defaultActiveFiscalPeriodYm: string;
  readonly now: () => Date;
}

export const DEFAULT_VALIDATION_RUNTIME_CONFIG: ValidationRuntimeConfig = {
  defaultActiveFiscalPeriodYm: '2026-12',
  now: () => new Date(),
};

export interface ValidationStore {
  saveValidationRun(result: DocumentValidationResult): Promise<DocumentValidationResult>;
  findLatestValidationRun(
    tenantId: string,
    companyId: string,
    documentId: string,
  ): Promise<DocumentValidationResult | null>;
  listValidationRuns(
    tenantId: string,
    companyId: string,
    documentId: string,
  ): Promise<DocumentValidationResult[]>;

  getFieldStates(
    tenantId: string,
    companyId: string,
    documentId: string,
  ): Promise<Record<string, DocumentFieldState> | null>;
  saveFieldStates(
    tenantId: string,
    companyId: string,
    documentId: string,
    states: Record<string, DocumentFieldState>,
  ): Promise<Record<string, DocumentFieldState>>;

  upsertDuplicateIndex(entry: DocumentValidationIndexEntry): Promise<void>;
  listCompanyDuplicateIndex(
    tenantId: string,
    companyId: string,
  ): Promise<DocumentValidationIndexEntry[]>;

  saveDuplicateResolution(record: DuplicateResolutionRecord): Promise<DuplicateResolutionRecord>;
  listDuplicateResolutions(
    tenantId: string,
    companyId: string,
    documentId: string,
  ): Promise<DuplicateResolutionRecord[]>;
}
