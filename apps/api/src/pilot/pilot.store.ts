import type {
  PilotCohortReadinessRecord,
  PilotDefectRecord,
  PilotFeedbackRecord,
  PilotStore,
  PilotTaskEventRecord,
} from './pilot.types.js';

/**
 * Tenant-izole pilot telemetri, geri bildirim, hata sınıflandırma ve kohort onay deposu.
 * Tüm anahtarlar zorunlu olarak tenantId öneki taşır; global/unscoped erişim yoktur.
 */
export class InMemoryPilotStore implements PilotStore {
  private readonly cohorts = new Map<string, PilotCohortReadinessRecord>();
  private readonly taskEvents = new Map<string, PilotTaskEventRecord[]>();
  private readonly feedback = new Map<string, PilotFeedbackRecord[]>();
  private readonly defects = new Map<string, Map<string, PilotDefectRecord>>();

  async getCohortReadiness(tenantId: string): Promise<PilotCohortReadinessRecord | null> {
    const found = this.cohorts.get(tenantId);
    return found ? structuredClone(found) : null;
  }

  async saveCohortReadiness(
    record: PilotCohortReadinessRecord,
  ): Promise<PilotCohortReadinessRecord> {
    const cloned = structuredClone(record);
    this.cohorts.set(record.tenantId, cloned);
    return structuredClone(cloned);
  }

  async appendTaskEvent(event: PilotTaskEventRecord): Promise<PilotTaskEventRecord> {
    const list = this.taskEvents.get(event.tenantId) ?? [];
    const cloned = structuredClone(event);
    list.push(cloned);
    this.taskEvents.set(event.tenantId, list);
    return structuredClone(cloned);
  }

  async listTaskEvents(tenantId: string, companyId?: string): Promise<PilotTaskEventRecord[]> {
    const list = this.taskEvents.get(tenantId) ?? [];
    const filtered = companyId ? list.filter((e) => e.companyId === companyId) : list;
    return filtered.map((e) => structuredClone(e));
  }

  async appendFeedback(item: PilotFeedbackRecord): Promise<PilotFeedbackRecord> {
    const list = this.feedback.get(item.tenantId) ?? [];
    const cloned = structuredClone(item);
    list.push(cloned);
    this.feedback.set(item.tenantId, list);
    return structuredClone(cloned);
  }

  async listFeedback(tenantId: string, companyId?: string): Promise<PilotFeedbackRecord[]> {
    const list = this.feedback.get(tenantId) ?? [];
    const filtered = companyId ? list.filter((f) => f.companyId === companyId) : list;
    return filtered.map((f) => structuredClone(f));
  }

  async saveDefect(defect: PilotDefectRecord): Promise<PilotDefectRecord> {
    let bucket = this.defects.get(defect.tenantId);
    if (!bucket) {
      bucket = new Map();
      this.defects.set(defect.tenantId, bucket);
    }
    const cloned = structuredClone(defect);
    bucket.set(defect.id, cloned);
    return structuredClone(cloned);
  }

  async findDefectById(tenantId: string, defectId: string): Promise<PilotDefectRecord | null> {
    const found = this.defects.get(tenantId)?.get(defectId);
    return found ? structuredClone(found) : null;
  }

  async listDefects(tenantId: string, companyId?: string): Promise<PilotDefectRecord[]> {
    const bucket = this.defects.get(tenantId);
    if (!bucket) {
      return [];
    }
    const items = Array.from(bucket.values());
    const filtered = companyId ? items.filter((d) => d.companyId === companyId) : items;
    return filtered
      .map((d) => structuredClone(d))
      .sort((a, b) => {
        if (b.priorityScore !== a.priorityScore) {
          return b.priorityScore - a.priorityScore;
        }
        return b.createdAt.localeCompare(a.createdAt);
      });
  }
}
