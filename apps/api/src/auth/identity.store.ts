import { randomUUID } from 'node:crypto';
import type {
  AiQuotaUsageRecord,
  AuditLogRecord,
  AuthSessionRecord,
  CompanyFileMetadataRecord,
  CompanyMembershipRecord,
  CompanyRecord,
  DsrRequestRecord,
  OneTimeTokenPurpose,
  OneTimeTokenRecord,
  TenantMembershipRecord,
  TenantRecord,
  UserRecord,
} from './auth.types.js';

/**
 * Tüm iş/tenant sorguları zorunlu `tenantId` kapsamıyla çalışır (FAZ-02 Bölüm 3:
 * global/unscoped findById iş verilerinde yasaktır).
 */
export interface IdentityStore {
  // Tenant
  createTenant(tenant: TenantRecord): Promise<TenantRecord>;
  findTenantById(tenantId: string): Promise<TenantRecord | null>;
  updateTenant(
    tenantId: string,
    patch: Partial<
      Pick<
        TenantRecord,
        | 'name'
        | 'status'
        | 'planCode'
        | 'monthlyAiDocQuota'
        | 'dailyAiHardBudgetUsd'
        | 'monthlyAiHardBudgetUsd'
        | 'externalAiEnabled'
        | 'updatedAt'
      >
    >,
  ): Promise<TenantRecord | null>;

  // User
  createUser(user: UserRecord): Promise<UserRecord>;
  findUserById(userId: string): Promise<UserRecord | null>;
  findUserByEmail(email: string): Promise<UserRecord | null>;
  updateUser(
    userId: string,
    patch: Partial<Omit<UserRecord, 'id' | 'createdAt'>>,
  ): Promise<UserRecord | null>;

  // Tenant memberships (tenant-scoped)
  upsertTenantMembership(record: TenantMembershipRecord): Promise<TenantMembershipRecord>;
  findTenantMembership(tenantId: string, userId: string): Promise<TenantMembershipRecord | null>;
  listUserActiveTenantMemberships(userId: string): Promise<TenantMembershipRecord[]>;
  listTenantMemberships(tenantId: string): Promise<TenantMembershipRecord[]>;

  // Company (strictly tenant-scoped)
  createCompany(company: CompanyRecord): Promise<CompanyRecord>;
  findCompanyInTenant(tenantId: string, companyId: string): Promise<CompanyRecord | null>;
  listCompaniesInTenant(tenantId: string): Promise<CompanyRecord[]>;
  updateCompanyInTenant(
    tenantId: string,
    companyId: string,
    patch: Partial<Omit<CompanyRecord, 'id' | 'tenantId' | 'createdAt'>>,
  ): Promise<CompanyRecord | null>;
  archiveCompanyInTenant(
    tenantId: string,
    companyId: string,
    updatedAt: Date,
  ): Promise<CompanyRecord | null>;

  // Company memberships (strictly tenant-scoped)
  upsertCompanyMembership(record: CompanyMembershipRecord): Promise<CompanyMembershipRecord>;
  findCompanyMembership(
    tenantId: string,
    companyId: string,
    userId: string,
  ): Promise<CompanyMembershipRecord | null>;
  listUserCompanyMemberships(tenantId: string, userId: string): Promise<CompanyMembershipRecord[]>;
  listCompanyMemberships(tenantId: string, companyId: string): Promise<CompanyMembershipRecord[]>;

  // Sessions
  createSession(session: AuthSessionRecord): Promise<AuthSessionRecord>;
  findSessionByTokenHash(tokenHash: string): Promise<AuthSessionRecord | null>;
  findSessionByIdInTenant(tenantId: string, sessionId: string): Promise<AuthSessionRecord | null>;
  updateSession(
    sessionId: string,
    patch: Partial<Omit<AuthSessionRecord, 'id' | 'createdAt'>>,
  ): Promise<AuthSessionRecord | null>;
  listActiveSessionsForUser(tenantId: string, userId: string): Promise<AuthSessionRecord[]>;
  revokeAllSessionsForUser(userId: string, revokedAt: Date): Promise<number>;

  // One-time tokens
  createOneTimeToken(token: OneTimeTokenRecord): Promise<OneTimeTokenRecord>;
  findOneTimeTokenByHash(tokenHash: string): Promise<OneTimeTokenRecord | null>;
  markOneTimeTokenUsed(tokenId: string, usedAt: Date): Promise<void>;
  revokeOpenTokens(
    email: string,
    purpose: OneTimeTokenPurpose,
    revokedAt: Date,
    tenantId?: string,
  ): Promise<number>;

  // Quota usage (strictly tenant-scoped)
  getOrCreateQuotaUsage(
    tenantId: string,
    companyId: string,
    periodYm: string,
    now: Date,
  ): Promise<AiQuotaUsageRecord>;
  updateQuotaUsage(
    tenantId: string,
    companyId: string,
    periodYm: string,
    docsUsed: number,
    spentUsd: string,
    updatedAt: Date,
  ): Promise<AiQuotaUsageRecord>;
  listTenantQuotaUsages(tenantId: string, periodYm: string): Promise<AiQuotaUsageRecord[]>;

  // Files metadata (strictly tenant-scoped)
  createCompanyFile(file: CompanyFileMetadataRecord): Promise<CompanyFileMetadataRecord>;
  findCompanyFileInTenant(
    tenantId: string,
    companyId: string,
    fileId: string,
  ): Promise<CompanyFileMetadataRecord | null>;
  listCompanyFilesInTenant(
    tenantId: string,
    companyId: string,
  ): Promise<CompanyFileMetadataRecord[]>;
  softDeleteCompanyFileInTenant(
    tenantId: string,
    companyId: string,
    fileId: string,
    deletedAt: Date,
  ): Promise<CompanyFileMetadataRecord | null>;

  // KVKK DSR (strictly tenant-scoped)
  createDsrRequest(req: DsrRequestRecord): Promise<DsrRequestRecord>;
  listDsrRequestsInTenant(tenantId: string): Promise<DsrRequestRecord[]>;

  // Append-only AuditLog (UPDATE/DELETE yok)
  appendAuditLog(entry: AuditLogRecord): Promise<AuditLogRecord>;
  listAuditLogsInTenant(tenantId: string, companyId?: string): Promise<AuditLogRecord[]>;
}

export class InMemoryIdentityStore implements IdentityStore {
  private readonly tenants = new Map<string, TenantRecord>();
  private readonly users = new Map<string, UserRecord>();
  private readonly tenantMemberships = new Map<string, TenantMembershipRecord>();
  private readonly companies = new Map<string, CompanyRecord>();
  private readonly companyMemberships = new Map<string, CompanyMembershipRecord>();
  private readonly sessions = new Map<string, AuthSessionRecord>();
  private readonly oneTimeTokens = new Map<string, OneTimeTokenRecord>();
  private readonly quotaUsages = new Map<string, AiQuotaUsageRecord>();
  private readonly companyFiles = new Map<string, CompanyFileMetadataRecord>();
  private readonly dsrRequests = new Map<string, DsrRequestRecord>();
  private readonly auditLogs: AuditLogRecord[] = [];

  async createTenant(tenant: TenantRecord): Promise<TenantRecord> {
    this.tenants.set(tenant.id, { ...tenant });
    return { ...tenant };
  }

  async findTenantById(tenantId: string): Promise<TenantRecord | null> {
    const found = this.tenants.get(tenantId);
    return found ? { ...found } : null;
  }

  async updateTenant(
    tenantId: string,
    patch: Partial<
      Pick<
        TenantRecord,
        | 'name'
        | 'status'
        | 'planCode'
        | 'monthlyAiDocQuota'
        | 'dailyAiHardBudgetUsd'
        | 'monthlyAiHardBudgetUsd'
        | 'externalAiEnabled'
        | 'updatedAt'
      >
    >,
  ): Promise<TenantRecord | null> {
    const existing = this.tenants.get(tenantId);
    if (!existing) {
      return null;
    }
    const updated: TenantRecord = { ...existing, ...patch };
    this.tenants.set(tenantId, updated);
    return { ...updated };
  }

  async createUser(user: UserRecord): Promise<UserRecord> {
    const normalizedEmail = user.email.trim().toLowerCase();
    const record: UserRecord = {
      ...user,
      email: normalizedEmail,
      mfaRecoveryCodeHashes: [...user.mfaRecoveryCodeHashes],
    };
    this.users.set(record.id, record);
    return { ...record, mfaRecoveryCodeHashes: [...record.mfaRecoveryCodeHashes] };
  }

  async findUserById(userId: string): Promise<UserRecord | null> {
    const found = this.users.get(userId);
    return found ? { ...found, mfaRecoveryCodeHashes: [...found.mfaRecoveryCodeHashes] } : null;
  }

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    const normalized = email.trim().toLowerCase();
    for (const user of this.users.values()) {
      if (user.email === normalized) {
        return { ...user, mfaRecoveryCodeHashes: [...user.mfaRecoveryCodeHashes] };
      }
    }
    return null;
  }

  async updateUser(
    userId: string,
    patch: Partial<Omit<UserRecord, 'id' | 'createdAt'>>,
  ): Promise<UserRecord | null> {
    const existing = this.users.get(userId);
    if (!existing) {
      return null;
    }
    const updated: UserRecord = {
      ...existing,
      ...patch,
      email: patch.email ? patch.email.trim().toLowerCase() : existing.email,
      mfaRecoveryCodeHashes: patch.mfaRecoveryCodeHashes
        ? [...patch.mfaRecoveryCodeHashes]
        : [...existing.mfaRecoveryCodeHashes],
    };
    this.users.set(userId, updated);
    return { ...updated, mfaRecoveryCodeHashes: [...updated.mfaRecoveryCodeHashes] };
  }

  async upsertTenantMembership(record: TenantMembershipRecord): Promise<TenantMembershipRecord> {
    const key = `${record.tenantId}:${record.userId}`;
    const existing = this.tenantMemberships.get(key);
    const saved: TenantMembershipRecord = existing
      ? { ...existing, ...record, id: existing.id, createdAt: existing.createdAt }
      : { ...record };
    this.tenantMemberships.set(key, saved);
    return { ...saved };
  }

  async findTenantMembership(
    tenantId: string,
    userId: string,
  ): Promise<TenantMembershipRecord | null> {
    const found = this.tenantMemberships.get(`${tenantId}:${userId}`);
    return found ? { ...found } : null;
  }

  async listUserActiveTenantMemberships(userId: string): Promise<TenantMembershipRecord[]> {
    const out: TenantMembershipRecord[] = [];
    for (const m of this.tenantMemberships.values()) {
      if (m.userId === userId && m.status === 'ACTIVE') {
        out.push({ ...m });
      }
    }
    return out;
  }

  async listTenantMemberships(tenantId: string): Promise<TenantMembershipRecord[]> {
    const out: TenantMembershipRecord[] = [];
    for (const m of this.tenantMemberships.values()) {
      if (m.tenantId === tenantId) {
        out.push({ ...m });
      }
    }
    return out;
  }

  async createCompany(company: CompanyRecord): Promise<CompanyRecord> {
    this.companies.set(company.id, { ...company });
    return { ...company };
  }

  async findCompanyInTenant(tenantId: string, companyId: string): Promise<CompanyRecord | null> {
    const found = this.companies.get(companyId);
    if (!found || found.tenantId !== tenantId) {
      return null;
    }
    return { ...found };
  }

  async listCompaniesInTenant(tenantId: string): Promise<CompanyRecord[]> {
    const out: CompanyRecord[] = [];
    for (const company of this.companies.values()) {
      if (company.tenantId === tenantId) {
        out.push({ ...company });
      }
    }
    return out;
  }

  async updateCompanyInTenant(
    tenantId: string,
    companyId: string,
    patch: Partial<Omit<CompanyRecord, 'id' | 'tenantId' | 'createdAt'>>,
  ): Promise<CompanyRecord | null> {
    const existing = this.companies.get(companyId);
    if (!existing || existing.tenantId !== tenantId) {
      return null;
    }
    const updated: CompanyRecord = { ...existing, ...patch };
    this.companies.set(companyId, updated);
    return { ...updated };
  }

  async archiveCompanyInTenant(
    tenantId: string,
    companyId: string,
    updatedAt: Date,
  ): Promise<CompanyRecord | null> {
    return this.updateCompanyInTenant(tenantId, companyId, { status: 'ARCHIVED', updatedAt });
  }

  async upsertCompanyMembership(record: CompanyMembershipRecord): Promise<CompanyMembershipRecord> {
    const key = `${record.tenantId}:${record.companyId}:${record.userId}`;
    const existing = this.companyMemberships.get(key);
    const saved: CompanyMembershipRecord = existing
      ? { ...existing, ...record, id: existing.id, createdAt: existing.createdAt }
      : { ...record };
    this.companyMemberships.set(key, saved);
    return { ...saved };
  }

  async findCompanyMembership(
    tenantId: string,
    companyId: string,
    userId: string,
  ): Promise<CompanyMembershipRecord | null> {
    const found = this.companyMemberships.get(`${tenantId}:${companyId}:${userId}`);
    return found ? { ...found } : null;
  }

  async listUserCompanyMemberships(
    tenantId: string,
    userId: string,
  ): Promise<CompanyMembershipRecord[]> {
    const out: CompanyMembershipRecord[] = [];
    for (const m of this.companyMemberships.values()) {
      if (m.tenantId === tenantId && m.userId === userId) {
        out.push({ ...m });
      }
    }
    return out;
  }

  async listCompanyMemberships(
    tenantId: string,
    companyId: string,
  ): Promise<CompanyMembershipRecord[]> {
    const out: CompanyMembershipRecord[] = [];
    for (const m of this.companyMemberships.values()) {
      if (m.tenantId === tenantId && m.companyId === companyId) {
        out.push({ ...m });
      }
    }
    return out;
  }

  async createSession(session: AuthSessionRecord): Promise<AuthSessionRecord> {
    this.sessions.set(session.id, { ...session });
    return { ...session };
  }

  async findSessionByTokenHash(tokenHash: string): Promise<AuthSessionRecord | null> {
    for (const s of this.sessions.values()) {
      if (s.tokenHash === tokenHash) {
        return { ...s };
      }
    }
    return null;
  }

  async findSessionByIdInTenant(
    tenantId: string,
    sessionId: string,
  ): Promise<AuthSessionRecord | null> {
    const found = this.sessions.get(sessionId);
    if (!found || found.tenantId !== tenantId) {
      return null;
    }
    return { ...found };
  }

  async updateSession(
    sessionId: string,
    patch: Partial<Omit<AuthSessionRecord, 'id' | 'createdAt'>>,
  ): Promise<AuthSessionRecord | null> {
    const existing = this.sessions.get(sessionId);
    if (!existing) {
      return null;
    }
    const updated: AuthSessionRecord = { ...existing, ...patch };
    this.sessions.set(sessionId, updated);
    return { ...updated };
  }

  async listActiveSessionsForUser(tenantId: string, userId: string): Promise<AuthSessionRecord[]> {
    const out: AuthSessionRecord[] = [];
    for (const s of this.sessions.values()) {
      if (s.tenantId === tenantId && s.userId === userId && s.revokedAt === null) {
        out.push({ ...s });
      }
    }
    return out;
  }

  async revokeAllSessionsForUser(userId: string, revokedAt: Date): Promise<number> {
    let count = 0;
    for (const [id, session] of this.sessions.entries()) {
      if (session.userId === userId && session.revokedAt === null) {
        this.sessions.set(id, { ...session, revokedAt, updatedAt: revokedAt });
        count += 1;
      }
    }
    return count;
  }

  async createOneTimeToken(token: OneTimeTokenRecord): Promise<OneTimeTokenRecord> {
    this.oneTimeTokens.set(token.id, { ...token });
    return { ...token };
  }

  async findOneTimeTokenByHash(tokenHash: string): Promise<OneTimeTokenRecord | null> {
    for (const t of this.oneTimeTokens.values()) {
      if (t.tokenHash === tokenHash) {
        return { ...t };
      }
    }
    return null;
  }

  async markOneTimeTokenUsed(tokenId: string, usedAt: Date): Promise<void> {
    const existing = this.oneTimeTokens.get(tokenId);
    if (existing) {
      this.oneTimeTokens.set(tokenId, { ...existing, usedAt });
    }
  }

  async revokeOpenTokens(
    email: string,
    purpose: OneTimeTokenPurpose,
    revokedAt: Date,
    tenantId?: string,
  ): Promise<number> {
    const normalized = email.trim().toLowerCase();
    let count = 0;
    for (const [id, t] of this.oneTimeTokens.entries()) {
      if (
        t.email === normalized &&
        t.purpose === purpose &&
        t.usedAt === null &&
        t.revokedAt === null &&
        (tenantId === undefined || t.tenantId === tenantId)
      ) {
        this.oneTimeTokens.set(id, { ...t, revokedAt });
        count += 1;
      }
    }
    return count;
  }

  async getOrCreateQuotaUsage(
    tenantId: string,
    companyId: string,
    periodYm: string,
    now: Date,
  ): Promise<AiQuotaUsageRecord> {
    const key = `${tenantId}:${companyId}:${periodYm}`;
    const existing = this.quotaUsages.get(key);
    if (existing) {
      return { ...existing };
    }
    const created: AiQuotaUsageRecord = {
      id: randomUUID(),
      tenantId,
      companyId,
      periodYm,
      docsUsed: 0,
      spentUsd: '0.0000',
      updatedAt: now,
    };
    this.quotaUsages.set(key, created);
    return { ...created };
  }

  async updateQuotaUsage(
    tenantId: string,
    companyId: string,
    periodYm: string,
    docsUsed: number,
    spentUsd: string,
    updatedAt: Date,
  ): Promise<AiQuotaUsageRecord> {
    const existing = await this.getOrCreateQuotaUsage(tenantId, companyId, periodYm, updatedAt);
    const updated: AiQuotaUsageRecord = {
      ...existing,
      docsUsed,
      spentUsd,
      updatedAt,
    };
    this.quotaUsages.set(`${tenantId}:${companyId}:${periodYm}`, updated);
    return { ...updated };
  }

  async listTenantQuotaUsages(tenantId: string, periodYm: string): Promise<AiQuotaUsageRecord[]> {
    const out: AiQuotaUsageRecord[] = [];
    for (const usage of this.quotaUsages.values()) {
      if (usage.tenantId === tenantId && usage.periodYm === periodYm) {
        out.push({ ...usage });
      }
    }
    return out;
  }

  async createCompanyFile(file: CompanyFileMetadataRecord): Promise<CompanyFileMetadataRecord> {
    this.companyFiles.set(file.id, { ...file });
    return { ...file };
  }

  async findCompanyFileInTenant(
    tenantId: string,
    companyId: string,
    fileId: string,
  ): Promise<CompanyFileMetadataRecord | null> {
    const found = this.companyFiles.get(fileId);
    if (!found || found.tenantId !== tenantId || found.companyId !== companyId) {
      return null;
    }
    return { ...found };
  }

  async listCompanyFilesInTenant(
    tenantId: string,
    companyId: string,
  ): Promise<CompanyFileMetadataRecord[]> {
    const out: CompanyFileMetadataRecord[] = [];
    for (const file of this.companyFiles.values()) {
      if (file.tenantId === tenantId && file.companyId === companyId && file.deletedAt === null) {
        out.push({ ...file });
      }
    }
    return out;
  }

  async softDeleteCompanyFileInTenant(
    tenantId: string,
    companyId: string,
    fileId: string,
    deletedAt: Date,
  ): Promise<CompanyFileMetadataRecord | null> {
    const found = this.companyFiles.get(fileId);
    if (!found || found.tenantId !== tenantId || found.companyId !== companyId) {
      return null;
    }
    const updated: CompanyFileMetadataRecord = { ...found, deletedAt };
    this.companyFiles.set(fileId, updated);
    return { ...updated };
  }

  async createDsrRequest(req: DsrRequestRecord): Promise<DsrRequestRecord> {
    this.dsrRequests.set(req.id, { ...req });
    return { ...req };
  }

  async listDsrRequestsInTenant(tenantId: string): Promise<DsrRequestRecord[]> {
    const out: DsrRequestRecord[] = [];
    for (const req of this.dsrRequests.values()) {
      if (req.tenantId === tenantId) {
        out.push({ ...req });
      }
    }
    return out;
  }

  async appendAuditLog(entry: AuditLogRecord): Promise<AuditLogRecord> {
    const frozenCopy: AuditLogRecord = {
      ...entry,
      metadataJson: { ...entry.metadataJson },
    };
    this.auditLogs.push(frozenCopy);
    return { ...frozenCopy, metadataJson: { ...frozenCopy.metadataJson } };
  }

  async listAuditLogsInTenant(tenantId: string, companyId?: string): Promise<AuditLogRecord[]> {
    return this.auditLogs
      .filter((entry) => {
        if (entry.tenantId !== tenantId) {
          return false;
        }
        if (companyId !== undefined) {
          return entry.companyId === companyId;
        }
        return true;
      })
      .map((entry) => ({ ...entry, metadataJson: { ...entry.metadataJson } }));
  }
}
