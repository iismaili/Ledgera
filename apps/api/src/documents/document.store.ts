import type {
  DocumentLifecycleEventRecord,
  DocumentRecord,
  UploadSessionRecord,
} from './document.types.js';

export interface DocumentStore {
  createUploadSession(record: UploadSessionRecord): Promise<UploadSessionRecord>;
  findUploadSessionByIdInTenant(
    tenantId: string,
    companyId: string,
    sessionId: string,
  ): Promise<UploadSessionRecord | null>;
  findUploadSessionByIdempotencyKey(
    tenantId: string,
    companyId: string,
    idempotencyKey: string,
  ): Promise<UploadSessionRecord | null>;
  updateUploadSessionInTenant(
    tenantId: string,
    companyId: string,
    sessionId: string,
    patch: Partial<UploadSessionRecord>,
  ): Promise<UploadSessionRecord | null>;
  listExpiredUploadSessions(tenantId: string, now: Date): Promise<UploadSessionRecord[]>;

  createDocument(record: DocumentRecord): Promise<DocumentRecord>;
  findDocumentByIdInTenant(
    tenantId: string,
    companyId: string,
    documentId: string,
  ): Promise<DocumentRecord | null>;
  listDocumentsInCompany(
    tenantId: string,
    companyId: string,
    options?: { includeQuarantined?: boolean; includeDeleted?: boolean },
  ): Promise<DocumentRecord[]>;
  findActiveCleanDocumentBySha256(
    tenantId: string,
    companyId: string,
    sha256: string,
  ): Promise<DocumentRecord | null>;
  listChildDocuments(
    tenantId: string,
    companyId: string,
    parentDocumentId: string,
  ): Promise<DocumentRecord[]>;
  updateDocumentInTenant(
    tenantId: string,
    companyId: string,
    documentId: string,
    patch: Partial<DocumentRecord>,
  ): Promise<DocumentRecord | null>;

  appendLifecycleEvent(event: DocumentLifecycleEventRecord): Promise<DocumentLifecycleEventRecord>;
  listLifecycleEvents(
    tenantId: string,
    companyId: string,
    documentId: string,
  ): Promise<DocumentLifecycleEventRecord[]>;
}

/**
 * Tenant + Firma sınırlarını her okuma/yazma metodunda zorlayan bellek içi belge deposu.
 * Prisma/PostgreSQL RLS veri modeliyle birebir aynı anahtar ve indeks kısıtlarını uygular.
 */
export class InMemoryDocumentStore implements DocumentStore {
  private readonly sessions = new Map<string, UploadSessionRecord>();
  private readonly documents = new Map<string, DocumentRecord>();
  private readonly lifecycleEvents: DocumentLifecycleEventRecord[] = [];

  async createUploadSession(record: UploadSessionRecord): Promise<UploadSessionRecord> {
    for (const existing of this.sessions.values()) {
      if (
        existing.tenantId === record.tenantId &&
        existing.companyId === record.companyId &&
        existing.idempotencyKey === record.idempotencyKey
      ) {
        throw new Error('UPLOAD_SESSION_IDEMPOTENCY_CONFLICT');
      }
    }
    const copy: UploadSessionRecord = {
      ...record,
      uploadedPartsJson: [...record.uploadedPartsJson],
    };
    this.sessions.set(copy.id, copy);
    return { ...copy, uploadedPartsJson: [...copy.uploadedPartsJson] };
  }

  async findUploadSessionByIdInTenant(
    tenantId: string,
    companyId: string,
    sessionId: string,
  ): Promise<UploadSessionRecord | null> {
    const s = this.sessions.get(sessionId);
    if (!s || s.tenantId !== tenantId || s.companyId !== companyId) {
      return null;
    }
    return { ...s, uploadedPartsJson: [...s.uploadedPartsJson] };
  }

  async findUploadSessionByIdempotencyKey(
    tenantId: string,
    companyId: string,
    idempotencyKey: string,
  ): Promise<UploadSessionRecord | null> {
    for (const s of this.sessions.values()) {
      if (
        s.tenantId === tenantId &&
        s.companyId === companyId &&
        s.idempotencyKey === idempotencyKey
      ) {
        return { ...s, uploadedPartsJson: [...s.uploadedPartsJson] };
      }
    }
    return null;
  }

  async updateUploadSessionInTenant(
    tenantId: string,
    companyId: string,
    sessionId: string,
    patch: Partial<UploadSessionRecord>,
  ): Promise<UploadSessionRecord | null> {
    const existing = this.sessions.get(sessionId);
    if (!existing || existing.tenantId !== tenantId || existing.companyId !== companyId) {
      return null;
    }
    const updated: UploadSessionRecord = {
      ...existing,
      ...patch,
      id: existing.id,
      tenantId: existing.tenantId,
      companyId: existing.companyId,
      uploadedPartsJson: patch.uploadedPartsJson
        ? [...patch.uploadedPartsJson]
        : [...existing.uploadedPartsJson],
    };
    this.sessions.set(sessionId, updated);
    return { ...updated, uploadedPartsJson: [...updated.uploadedPartsJson] };
  }

  async listExpiredUploadSessions(tenantId: string, now: Date): Promise<UploadSessionRecord[]> {
    const nowMs = now.getTime();
    return [...this.sessions.values()]
      .filter(
        (s) =>
          s.tenantId === tenantId &&
          (s.status === 'INITIATED' || s.status === 'PARTS_UPLOADING') &&
          s.expiresAt.getTime() <= nowMs,
      )
      .map((s) => ({ ...s, uploadedPartsJson: [...s.uploadedPartsJson] }));
  }

  async createDocument(record: DocumentRecord): Promise<DocumentRecord> {
    const copy: DocumentRecord = { ...record };
    this.documents.set(copy.id, copy);
    return { ...copy };
  }

  async findDocumentByIdInTenant(
    tenantId: string,
    companyId: string,
    documentId: string,
  ): Promise<DocumentRecord | null> {
    const d = this.documents.get(documentId);
    if (!d || d.tenantId !== tenantId || d.companyId !== companyId) {
      return null;
    }
    return { ...d };
  }

  async listDocumentsInCompany(
    tenantId: string,
    companyId: string,
    options?: { includeQuarantined?: boolean; includeDeleted?: boolean },
  ): Promise<DocumentRecord[]> {
    return [...this.documents.values()]
      .filter((d) => {
        if (d.tenantId !== tenantId || d.companyId !== companyId) {
          return false;
        }
        if (!options?.includeQuarantined && d.status === 'QUARANTINED') {
          return false;
        }
        if (!options?.includeDeleted && d.deletedAt !== null) {
          return false;
        }
        return true;
      })
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((d) => ({ ...d }));
  }

  async findActiveCleanDocumentBySha256(
    tenantId: string,
    companyId: string,
    sha256: string,
  ): Promise<DocumentRecord | null> {
    const normalized = sha256.toLowerCase();
    for (const d of this.documents.values()) {
      if (
        d.tenantId === tenantId &&
        d.companyId === companyId &&
        d.sha256 === normalized &&
        d.deletedAt === null &&
        (d.status === 'READY_FOR_PROCESSING' || d.status === 'SPLIT_PARENT')
      ) {
        return { ...d };
      }
    }
    return null;
  }

  async listChildDocuments(
    tenantId: string,
    companyId: string,
    parentDocumentId: string,
  ): Promise<DocumentRecord[]> {
    return [...this.documents.values()]
      .filter(
        (d) =>
          d.tenantId === tenantId &&
          d.companyId === companyId &&
          d.parentDocumentId === parentDocumentId,
      )
      .sort((a, b) => (a.pageRangeStart ?? 0) - (b.pageRangeStart ?? 0))
      .map((d) => ({ ...d }));
  }

  async updateDocumentInTenant(
    tenantId: string,
    companyId: string,
    documentId: string,
    patch: Partial<DocumentRecord>,
  ): Promise<DocumentRecord | null> {
    const existing = this.documents.get(documentId);
    if (!existing || existing.tenantId !== tenantId || existing.companyId !== companyId) {
      return null;
    }
    const updated: DocumentRecord = {
      ...existing,
      ...patch,
      id: existing.id,
      tenantId: existing.tenantId,
      companyId: existing.companyId,
    };
    this.documents.set(documentId, updated);
    return { ...updated };
  }

  async appendLifecycleEvent(
    event: DocumentLifecycleEventRecord,
  ): Promise<DocumentLifecycleEventRecord> {
    const copy: DocumentLifecycleEventRecord = { ...event, metadata: { ...event.metadata } };
    this.lifecycleEvents.push(copy);
    return { ...copy, metadata: { ...copy.metadata } };
  }

  async listLifecycleEvents(
    tenantId: string,
    companyId: string,
    documentId: string,
  ): Promise<DocumentLifecycleEventRecord[]> {
    return this.lifecycleEvents
      .filter(
        (e) => e.tenantId === tenantId && e.companyId === companyId && e.documentId === documentId,
      )
      .map((e) => ({ ...e, metadata: { ...e.metadata } }));
  }
}
