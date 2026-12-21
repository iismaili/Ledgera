import type { DocumentFieldState, DocumentValidationResult } from '@ledgera/contracts';
import type {
  DocumentValidationIndexEntry,
  DuplicateResolutionRecord,
  ValidationStore,
} from './validation.types.js';

function docScopeKey(tenantId: string, companyId: string, documentId: string): string {
  return `${tenantId}:${companyId}:${documentId}`;
}

export class InMemoryValidationStore implements ValidationStore {
  private readonly validationRuns = new Map<string, DocumentValidationResult[]>();
  private readonly fieldStates = new Map<string, Record<string, DocumentFieldState>>();
  private readonly duplicateIndex = new Map<string, DocumentValidationIndexEntry>();
  private readonly duplicateResolutions = new Map<string, DuplicateResolutionRecord[]>();

  async saveValidationRun(result: DocumentValidationResult): Promise<DocumentValidationResult> {
    const key = docScopeKey(result.tenantId, result.companyId, result.documentId);
    const list = this.validationRuns.get(key) ?? [];
    list.push(structuredClone(result));
    this.validationRuns.set(key, list);
    return structuredClone(result);
  }

  async findLatestValidationRun(
    tenantId: string,
    companyId: string,
    documentId: string,
  ): Promise<DocumentValidationResult | null> {
    const list = this.validationRuns.get(docScopeKey(tenantId, companyId, documentId));
    if (!list || list.length === 0) return null;
    return structuredClone(list[list.length - 1]!);
  }

  async listValidationRuns(
    tenantId: string,
    companyId: string,
    documentId: string,
  ): Promise<DocumentValidationResult[]> {
    const list = this.validationRuns.get(docScopeKey(tenantId, companyId, documentId)) ?? [];
    return structuredClone(list);
  }

  async getFieldStates(
    tenantId: string,
    companyId: string,
    documentId: string,
  ): Promise<Record<string, DocumentFieldState> | null> {
    const existing = this.fieldStates.get(docScopeKey(tenantId, companyId, documentId));
    return existing ? structuredClone(existing) : null;
  }

  async saveFieldStates(
    tenantId: string,
    companyId: string,
    documentId: string,
    states: Record<string, DocumentFieldState>,
  ): Promise<Record<string, DocumentFieldState>> {
    const cloned = structuredClone(states);
    this.fieldStates.set(docScopeKey(tenantId, companyId, documentId), cloned);
    return structuredClone(cloned);
  }

  async upsertDuplicateIndex(entry: DocumentValidationIndexEntry): Promise<void> {
    this.duplicateIndex.set(
      docScopeKey(entry.tenantId, entry.companyId, entry.documentId),
      structuredClone(entry),
    );
  }

  async listCompanyDuplicateIndex(
    tenantId: string,
    companyId: string,
  ): Promise<DocumentValidationIndexEntry[]> {
    const results: DocumentValidationIndexEntry[] = [];
    for (const entry of this.duplicateIndex.values()) {
      if (entry.tenantId === tenantId && entry.companyId === companyId) {
        results.push(structuredClone(entry));
      }
    }
    return results;
  }

  async saveDuplicateResolution(
    record: DuplicateResolutionRecord,
  ): Promise<DuplicateResolutionRecord> {
    const key = docScopeKey(record.tenantId, record.companyId, record.documentId);
    const list = this.duplicateResolutions.get(key) ?? [];
    const idx = list.findIndex((r) => r.matchedDocumentId === record.matchedDocumentId);
    if (idx >= 0) {
      list[idx] = structuredClone(record);
    } else {
      list.push(structuredClone(record));
    }
    this.duplicateResolutions.set(key, list);
    return structuredClone(record);
  }

  async listDuplicateResolutions(
    tenantId: string,
    companyId: string,
    documentId: string,
  ): Promise<DuplicateResolutionRecord[]> {
    const list = this.duplicateResolutions.get(docScopeKey(tenantId, companyId, documentId)) ?? [];
    return structuredClone(list);
  }
}
