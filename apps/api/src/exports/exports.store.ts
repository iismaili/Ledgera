import type {
  ExportJobStatus,
  ExportProfileCode,
  IntegrationErrorQueueStatus,
} from '@ledgera/contracts';
import type {
  ExportJobRecord,
  ExportsStore,
  IntegrationCredentialRecord,
  IntegrationDispatchBatchRecord,
  IntegrationErrorQueueItemRecord,
} from './exports.types.js';

export class InMemoryExportsStore implements ExportsStore {
  private readonly jobs = new Map<string, ExportJobRecord>();
  private readonly jobIdempotency = new Map<string, string>();
  private readonly credentials = new Map<string, IntegrationCredentialRecord>();
  private readonly dispatchBatches = new Map<string, IntegrationDispatchBatchRecord>();
  private readonly dispatchIdempotency = new Map<string, string>();
  private readonly errorQueue = new Map<string, IntegrationErrorQueueItemRecord>();

  private scopeKey(tenantId: string, companyId: string, id: string): string {
    return `${tenantId}:${companyId}:${id}`;
  }

  private idempotencyScopeKey(tenantId: string, companyId: string, key: string): string {
    return `${tenantId}:${companyId}:idem:${key}`;
  }

  async createJobAtomic(
    job: ExportJobRecord,
  ): Promise<{ job: ExportJobRecord; deduplicated: boolean }> {
    if (job.idempotencyKey) {
      const idemKey = this.idempotencyScopeKey(job.tenantId, job.companyId, job.idempotencyKey);
      const existingId = this.jobIdempotency.get(idemKey);
      if (existingId) {
        const existing = this.jobs.get(this.scopeKey(job.tenantId, job.companyId, existingId));
        if (existing) {
          return { job: structuredClone(existing), deduplicated: true };
        }
      }
      this.jobIdempotency.set(idemKey, job.id);
    }

    const stored = structuredClone(job);
    this.jobs.set(this.scopeKey(job.tenantId, job.companyId, job.id), stored);
    return { job: structuredClone(stored), deduplicated: false };
  }

  async updateJob(job: ExportJobRecord): Promise<ExportJobRecord> {
    const key = this.scopeKey(job.tenantId, job.companyId, job.id);
    if (!this.jobs.has(key)) {
      throw new Error(`EXPORT_JOB_NOT_FOUND:${job.id}`);
    }
    const stored = structuredClone(job);
    this.jobs.set(key, stored);
    return structuredClone(stored);
  }

  async findJobById(
    tenantId: string,
    companyId: string,
    jobId: string,
  ): Promise<ExportJobRecord | null> {
    const found = this.jobs.get(this.scopeKey(tenantId, companyId, jobId));
    return found ? structuredClone(found) : null;
  }

  async findJobByIdempotencyKey(
    tenantId: string,
    companyId: string,
    idempotencyKey: string,
  ): Promise<ExportJobRecord | null> {
    const existingId = this.jobIdempotency.get(
      this.idempotencyScopeKey(tenantId, companyId, idempotencyKey),
    );
    if (!existingId) {
      return null;
    }
    return this.findJobById(tenantId, companyId, existingId);
  }

  async listJobsByCompany(
    tenantId: string,
    companyId: string,
    filters?: { status?: ExportJobStatus; profileCode?: ExportProfileCode },
  ): Promise<ExportJobRecord[]> {
    const results: ExportJobRecord[] = [];
    for (const job of this.jobs.values()) {
      if (job.tenantId !== tenantId || job.companyId !== companyId) continue;
      if (filters?.status && job.status !== filters.status) continue;
      if (filters?.profileCode && job.profileCode !== filters.profileCode) continue;
      results.push(structuredClone(job));
    }
    return results.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async listExpiredJobs(nowIso: string): Promise<ExportJobRecord[]> {
    const results: ExportJobRecord[] = [];
    for (const job of this.jobs.values()) {
      if (
        job.purgedAt === null &&
        job.storageBucket !== null &&
        job.storageObjectKey !== null &&
        job.retentionExpiresAt <= nowIso
      ) {
        results.push(structuredClone(job));
      }
    }
    return results;
  }

  async saveCredential(cred: IntegrationCredentialRecord): Promise<IntegrationCredentialRecord> {
    const stored = structuredClone(cred);
    this.credentials.set(this.scopeKey(cred.tenantId, cred.companyId, cred.id), stored);
    return structuredClone(stored);
  }

  async findCredentialById(
    tenantId: string,
    companyId: string,
    credentialId: string,
  ): Promise<IntegrationCredentialRecord | null> {
    const found = this.credentials.get(this.scopeKey(tenantId, companyId, credentialId));
    return found ? structuredClone(found) : null;
  }

  async listCredentials(
    tenantId: string,
    companyId: string,
  ): Promise<IntegrationCredentialRecord[]> {
    const results: IntegrationCredentialRecord[] = [];
    for (const cred of this.credentials.values()) {
      if (cred.tenantId === tenantId && cred.companyId === companyId) {
        results.push(structuredClone(cred));
      }
    }
    return results.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async saveDispatchBatch(
    batch: IntegrationDispatchBatchRecord,
  ): Promise<IntegrationDispatchBatchRecord> {
    const stored = structuredClone(batch);
    this.dispatchBatches.set(this.scopeKey(batch.tenantId, batch.companyId, batch.id), stored);
    if (batch.idempotencyKey) {
      this.dispatchIdempotency.set(
        this.idempotencyScopeKey(batch.tenantId, batch.companyId, batch.idempotencyKey),
        batch.id,
      );
    }
    return structuredClone(stored);
  }

  async findDispatchBatchByIdempotencyKey(
    tenantId: string,
    companyId: string,
    idempotencyKey: string,
  ): Promise<IntegrationDispatchBatchRecord | null> {
    const id = this.dispatchIdempotency.get(
      this.idempotencyScopeKey(tenantId, companyId, idempotencyKey),
    );
    if (!id) return null;
    const found = this.dispatchBatches.get(this.scopeKey(tenantId, companyId, id));
    return found ? structuredClone(found) : null;
  }

  async listDispatchBatches(
    tenantId: string,
    companyId: string,
  ): Promise<IntegrationDispatchBatchRecord[]> {
    const results: IntegrationDispatchBatchRecord[] = [];
    for (const batch of this.dispatchBatches.values()) {
      if (batch.tenantId === tenantId && batch.companyId === companyId) {
        results.push(structuredClone(batch));
      }
    }
    return results.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async saveErrorQueueItem(
    item: IntegrationErrorQueueItemRecord,
  ): Promise<IntegrationErrorQueueItemRecord> {
    const stored = structuredClone(item);
    this.errorQueue.set(this.scopeKey(item.tenantId, item.companyId, item.id), stored);
    return structuredClone(stored);
  }

  async findErrorQueueItemById(
    tenantId: string,
    companyId: string,
    itemId: string,
  ): Promise<IntegrationErrorQueueItemRecord | null> {
    const found = this.errorQueue.get(this.scopeKey(tenantId, companyId, itemId));
    return found ? structuredClone(found) : null;
  }

  async listErrorQueueItems(
    tenantId: string,
    companyId: string,
    status?: IntegrationErrorQueueStatus,
  ): Promise<IntegrationErrorQueueItemRecord[]> {
    const results: IntegrationErrorQueueItemRecord[] = [];
    for (const item of this.errorQueue.values()) {
      if (item.tenantId !== tenantId || item.companyId !== companyId) continue;
      if (status && item.status !== status) continue;
      results.push(structuredClone(item));
    }
    return results.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
}
