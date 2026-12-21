import type { JournalDraftStatus, RecordDraftType } from '@ledgera/contracts';
import {
  ActiveDraftAlreadyExistsError,
  OptimisticLockConflictError,
  type JournalDraftRecord,
  type JournalDraftsStore,
} from './journal-drafts.types.js';

function cloneRecord(record: JournalDraftRecord): JournalDraftRecord {
  return structuredClone(record);
}

/**
 * Tenant-izole ve atomik optimistic locking / çift kayıt korumalı bellek içi store.
 * Üretimde PostgreSQL transaction + `WHERE version = $expectedVersion` + partial unique index
 * (`journal_drafts_active_latest_unique_idx`) ile aynı garantiyi sağlar.
 */
export class InMemoryJournalDraftsStore implements JournalDraftsStore {
  private readonly drafts = new Map<string, JournalDraftRecord>();
  private readonly idempotencyIndex = new Map<string, string>();
  private readonly activeLatestIndex = new Map<string, string>();

  private draftKey(tenantId: string, companyId: string, draftId: string): string {
    return `${tenantId}:${companyId}:${draftId}`;
  }

  private idempotencyMapKey(tenantId: string, companyId: string, key: string): string {
    return `${tenantId}:${companyId}:${key}`;
  }

  private activeLatestMapKey(
    tenantId: string,
    companyId: string,
    documentId: string,
    recordType: RecordDraftType,
  ): string {
    return `${tenantId}:${companyId}:${documentId}:${recordType}`;
  }

  async createDraftAtomic(record: JournalDraftRecord): Promise<{
    draft: JournalDraftRecord;
    deduplicated: boolean;
  }> {
    if (record.idempotencyKey) {
      const idemKey = this.idempotencyMapKey(
        record.tenantId,
        record.companyId,
        record.idempotencyKey,
      );
      const existingId = this.idempotencyIndex.get(idemKey);
      if (existingId) {
        const existing = this.drafts.get(
          this.draftKey(record.tenantId, record.companyId, existingId),
        );
        if (existing) {
          return { draft: cloneRecord(existing), deduplicated: true };
        }
      }
    }

    const activeKey = this.activeLatestMapKey(
      record.tenantId,
      record.companyId,
      record.documentId,
      record.recordType,
    );
    const existingActiveId = this.activeLatestIndex.get(activeKey);
    if (existingActiveId) {
      throw new ActiveDraftAlreadyExistsError(
        existingActiveId,
        record.documentId,
        record.recordType,
      );
    }

    const stored = cloneRecord(record);
    this.drafts.set(this.draftKey(record.tenantId, record.companyId, record.id), stored);
    if (stored.isLatestRevision && stored.status !== 'SUPERSEDED') {
      this.activeLatestIndex.set(activeKey, stored.id);
    }
    if (stored.idempotencyKey) {
      this.idempotencyIndex.set(
        this.idempotencyMapKey(stored.tenantId, stored.companyId, stored.idempotencyKey),
        stored.id,
      );
    }
    return { draft: cloneRecord(stored), deduplicated: false };
  }

  async findById(
    tenantId: string,
    companyId: string,
    draftId: string,
  ): Promise<JournalDraftRecord | null> {
    const found = this.drafts.get(this.draftKey(tenantId, companyId, draftId));
    return found ? cloneRecord(found) : null;
  }

  async findByIdempotencyKey(
    tenantId: string,
    companyId: string,
    idempotencyKey: string,
  ): Promise<JournalDraftRecord | null> {
    const existingId = this.idempotencyIndex.get(
      this.idempotencyMapKey(tenantId, companyId, idempotencyKey),
    );
    if (!existingId) return null;
    return this.findById(tenantId, companyId, existingId);
  }

  async listByCompany(
    tenantId: string,
    companyId: string,
    filters?: {
      status?: JournalDraftStatus;
      recordType?: RecordDraftType;
      documentId?: string;
      onlyLatest?: boolean;
    },
  ): Promise<JournalDraftRecord[]> {
    const prefix = `${tenantId}:${companyId}:`;
    const items: JournalDraftRecord[] = [];
    for (const [key, value] of this.drafts.entries()) {
      if (!key.startsWith(prefix)) continue;
      if (filters?.status && value.status !== filters.status) continue;
      if (filters?.recordType && value.recordType !== filters.recordType) continue;
      if (filters?.documentId && value.documentId !== filters.documentId) continue;
      if (filters?.onlyLatest && !value.isLatestRevision) continue;
      items.push(cloneRecord(value));
    }
    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async compareAndSwapDraft(
    tenantId: string,
    companyId: string,
    draftId: string,
    expectedVersion: number,
    mutator: (current: JournalDraftRecord) => JournalDraftRecord,
  ): Promise<JournalDraftRecord> {
    const key = this.draftKey(tenantId, companyId, draftId);
    const current = this.drafts.get(key);
    if (!current) {
      throw new Error(`DRAFT_NOT_FOUND:${draftId}`);
    }
    if (current.version !== expectedVersion) {
      throw new OptimisticLockConflictError(expectedVersion, current.version);
    }

    const updated = cloneRecord(mutator(cloneRecord(current)));
    if (updated.version !== expectedVersion + 1) {
      throw new Error('INVARIANT_VIOLATION: Optimistic lock mutator must increment version by 1.');
    }

    this.drafts.set(key, updated);
    return cloneRecord(updated);
  }

  async openRevisionFromExportedAtomic(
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
  }> {
    const oldKey = this.draftKey(tenantId, companyId, exportedDraftId);
    const current = this.drafts.get(oldKey);
    if (!current) {
      throw new Error(`DRAFT_NOT_FOUND:${exportedDraftId}`);
    }
    if (current.version !== expectedVersion) {
      throw new OptimisticLockConflictError(expectedVersion, current.version);
    }

    const { updatedExported, newRevision } = buildPair(cloneRecord(current));
    const storedOld = cloneRecord(updatedExported);
    const storedNew = cloneRecord(newRevision);

    this.drafts.set(oldKey, storedOld);
    this.drafts.set(this.draftKey(tenantId, companyId, storedNew.id), storedNew);

    const activeKey = this.activeLatestMapKey(
      tenantId,
      companyId,
      storedNew.documentId,
      storedNew.recordType,
    );
    this.activeLatestIndex.set(activeKey, storedNew.id);

    return {
      previousExportedDraft: cloneRecord(storedOld),
      newRevisionDraft: cloneRecord(storedNew),
    };
  }
}
