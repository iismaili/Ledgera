import type {
  DocumentExtractionRecord,
  ExtractionCacheRecord,
  ProcessingJobRunRecord,
  SupplierProfileRecord,
} from './extraction.types.js';

export interface ExtractionStore {
  saveExtraction(record: DocumentExtractionRecord): Promise<DocumentExtractionRecord>;
  findLatestExtraction(
    tenantId: string,
    companyId: string,
    documentId: string,
  ): Promise<DocumentExtractionRecord | null>;
  listTenantExtractions(tenantId: string): Promise<DocumentExtractionRecord[]>;

  getCacheEntry(
    tenantId: string,
    contentHash: string,
    extractorVersion: string,
    promptVersion: string,
  ): Promise<ExtractionCacheRecord | null>;
  putCacheEntry(record: ExtractionCacheRecord): Promise<ExtractionCacheRecord>;

  upsertSupplierProfile(record: SupplierProfileRecord): Promise<SupplierProfileRecord>;
  findSupplierProfile(
    tenantId: string,
    companyId: string,
    supplierTaxNumber: string,
  ): Promise<SupplierProfileRecord | null>;
  listSupplierProfiles(tenantId: string, companyId: string): Promise<SupplierProfileRecord[]>;

  createOrGetJobRun(record: ProcessingJobRunRecord): Promise<{
    job: ProcessingJobRunRecord;
    deduplicated: boolean;
  }>;
  updateJobRun(
    tenantId: string,
    jobId: string,
    patch: Partial<ProcessingJobRunRecord>,
  ): Promise<ProcessingJobRunRecord | null>;
  listDocumentJobRuns(
    tenantId: string,
    companyId: string,
    documentId: string,
  ): Promise<ProcessingJobRunRecord[]>;
  listTenantJobRuns(tenantId: string): Promise<ProcessingJobRunRecord[]>;
}

export class InMemoryExtractionStore implements ExtractionStore {
  private readonly extractions = new Map<string, DocumentExtractionRecord[]>();
  private readonly cache = new Map<string, ExtractionCacheRecord>();
  private readonly supplierProfiles = new Map<string, SupplierProfileRecord>();
  private readonly jobRuns = new Map<string, ProcessingJobRunRecord>();
  private readonly jobByIdempotency = new Map<string, string>();

  private docScopeKey(tenantId: string, companyId: string, documentId: string): string {
    return `${tenantId}:${companyId}:${documentId}`;
  }

  private cacheScopeKey(
    tenantId: string,
    contentHash: string,
    extractorVersion: string,
    promptVersion: string,
  ): string {
    return `${tenantId}:${contentHash}:${extractorVersion}:${promptVersion}`;
  }

  private supplierScopeKey(tenantId: string, companyId: string, supplierTaxNumber: string): string {
    return `${tenantId}:${companyId}:${supplierTaxNumber}`;
  }

  async saveExtraction(record: DocumentExtractionRecord): Promise<DocumentExtractionRecord> {
    const key = this.docScopeKey(record.tenantId, record.companyId, record.documentId);
    const list = this.extractions.get(key) ?? [];
    list.push(structuredClone(record));
    this.extractions.set(key, list);
    return structuredClone(record);
  }

  async findLatestExtraction(
    tenantId: string,
    companyId: string,
    documentId: string,
  ): Promise<DocumentExtractionRecord | null> {
    const list = this.extractions.get(this.docScopeKey(tenantId, companyId, documentId));
    if (!list || list.length === 0) {
      return null;
    }
    const last = list[list.length - 1];
    return last ? structuredClone(last) : null;
  }

  async listTenantExtractions(tenantId: string): Promise<DocumentExtractionRecord[]> {
    const results: DocumentExtractionRecord[] = [];
    for (const list of this.extractions.values()) {
      for (const item of list) {
        if (item.tenantId === tenantId) {
          results.push(structuredClone(item));
        }
      }
    }
    return results;
  }

  async getCacheEntry(
    tenantId: string,
    contentHash: string,
    extractorVersion: string,
    promptVersion: string,
  ): Promise<ExtractionCacheRecord | null> {
    const key = this.cacheScopeKey(tenantId, contentHash, extractorVersion, promptVersion);
    const found = this.cache.get(key);
    if (!found) {
      return null;
    }
    found.hitCount += 1;
    found.lastHitAt = new Date();
    return structuredClone(found);
  }

  async putCacheEntry(record: ExtractionCacheRecord): Promise<ExtractionCacheRecord> {
    const key = this.cacheScopeKey(
      record.tenantId,
      record.contentHash,
      record.extractorVersion,
      record.promptVersion,
    );
    this.cache.set(key, structuredClone(record));
    return structuredClone(record);
  }

  async upsertSupplierProfile(record: SupplierProfileRecord): Promise<SupplierProfileRecord> {
    if (record.autoApproveAllowed !== false) {
      throw new Error('autoApproveAllowed daima false olmalıdır.');
    }
    const key = this.supplierScopeKey(record.tenantId, record.companyId, record.supplierTaxNumber);
    this.supplierProfiles.set(key, structuredClone(record));
    return structuredClone(record);
  }

  async findSupplierProfile(
    tenantId: string,
    companyId: string,
    supplierTaxNumber: string,
  ): Promise<SupplierProfileRecord | null> {
    const found = this.supplierProfiles.get(
      this.supplierScopeKey(tenantId, companyId, supplierTaxNumber),
    );
    return found ? structuredClone(found) : null;
  }

  async listSupplierProfiles(
    tenantId: string,
    companyId: string,
  ): Promise<SupplierProfileRecord[]> {
    const items: SupplierProfileRecord[] = [];
    for (const profile of this.supplierProfiles.values()) {
      if (profile.tenantId === tenantId && profile.companyId === companyId) {
        items.push(structuredClone(profile));
      }
    }
    return items.sort((a, b) => a.supplierTaxNumber.localeCompare(b.supplierTaxNumber));
  }

  async createOrGetJobRun(record: ProcessingJobRunRecord): Promise<{
    job: ProcessingJobRunRecord;
    deduplicated: boolean;
  }> {
    const idemScope = `${record.tenantId}:${record.idempotencyKey}`;
    const existingId = this.jobByIdempotency.get(idemScope);
    if (existingId) {
      const existing = this.jobRuns.get(existingId);
      if (existing) {
        return { job: structuredClone(existing), deduplicated: true };
      }
    }
    this.jobRuns.set(record.id, structuredClone(record));
    this.jobByIdempotency.set(idemScope, record.id);
    return { job: structuredClone(record), deduplicated: false };
  }

  async updateJobRun(
    tenantId: string,
    jobId: string,
    patch: Partial<ProcessingJobRunRecord>,
  ): Promise<ProcessingJobRunRecord | null> {
    const existing = this.jobRuns.get(jobId);
    if (!existing || existing.tenantId !== tenantId) {
      return null;
    }
    const updated: ProcessingJobRunRecord = {
      ...existing,
      ...patch,
      id: existing.id,
      tenantId: existing.tenantId,
    };
    this.jobRuns.set(jobId, structuredClone(updated));
    return structuredClone(updated);
  }

  async listDocumentJobRuns(
    tenantId: string,
    companyId: string,
    documentId: string,
  ): Promise<ProcessingJobRunRecord[]> {
    const items: ProcessingJobRunRecord[] = [];
    for (const job of this.jobRuns.values()) {
      if (
        job.tenantId === tenantId &&
        job.companyId === companyId &&
        job.documentId === documentId
      ) {
        items.push(structuredClone(job));
      }
    }
    return items.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  async listTenantJobRuns(tenantId: string): Promise<ProcessingJobRunRecord[]> {
    const items: ProcessingJobRunRecord[] = [];
    for (const job of this.jobRuns.values()) {
      if (job.tenantId === tenantId) {
        items.push(structuredClone(job));
      }
    }
    return items;
  }
}
