import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { CompanyRole, TenantRole } from '@ledgera/contracts';
import { Money } from '@ledgera/money';
import { AuditService } from '../audit/audit.service.js';
import type { RequestMeta } from './auth.service.js';
import {
  AUDIT_SERVICE_TOKEN,
  AUTH_CONFIG_TOKEN,
  CRYPTO_SERVICE_TOKEN,
  IDENTITY_STORE_TOKEN,
  type AuthRuntimeConfig,
  type AuthenticatedContext,
} from './auth.types.js';
import { CryptoService } from './crypto.service.js';
import type { IdentityStore } from './identity.store.js';

@Injectable()
export class TenantAdminService {
  constructor(
    @Inject(IDENTITY_STORE_TOKEN) private readonly store: IdentityStore,
    @Inject(AUDIT_SERVICE_TOKEN) private readonly audit: AuditService,
    @Inject(CRYPTO_SERVICE_TOKEN) private readonly crypto: CryptoService,
    @Inject(AUTH_CONFIG_TOKEN) private readonly config: AuthRuntimeConfig,
  ) {}

  async listTenantMembers(ctx: AuthenticatedContext) {
    const memberships = await this.store.listTenantMemberships(ctx.tenantId);
    const items = [];
    for (const m of memberships) {
      const user = await this.store.findUserById(m.userId);
      const companyMemberships = await this.store.listUserCompanyMemberships(
        ctx.tenantId,
        m.userId,
      );
      items.push({
        userId: m.userId,
        fullName: user?.fullName ?? 'Bilinmiyor',
        status: user?.status ?? 'SUSPENDED',
        tenantRole: m.role,
        membershipStatus: m.status,
        mfaEnabled: user?.mfaEnabled ?? false,
        companies: companyMemberships
          .filter((cm) => cm.status === 'ACTIVE')
          .map((cm) => ({
            companyId: cm.companyId,
            role: cm.role,
            maxApprovalAmount: cm.maxApprovalAmount,
            canExportApproved: cm.canExportApproved,
          })),
      });
    }
    return items;
  }

  async updateTenantMemberRole(
    ctx: AuthenticatedContext,
    targetUserId: string,
    newRole: TenantRole,
    meta: RequestMeta,
  ) {
    if (targetUserId === ctx.userId) {
      throw new ForbiddenException({
        code: 'CANNOT_MODIFY_OWN_ROLE',
        message: 'Kullanıcı kendi yetkisini değiştiremez veya yükseltemez.',
      });
    }

    const existing = await this.store.findTenantMembership(ctx.tenantId, targetUserId);
    if (!existing || existing.status !== 'ACTIVE') {
      throw new NotFoundException({
        code: 'MEMBER_NOT_FOUND',
        message: 'Üye bu ofiste bulunamadı.',
      });
    }

    if (existing.role === 'TENANT_ADMIN' && newRole !== 'TENANT_ADMIN') {
      const allMembers = await this.store.listTenantMemberships(ctx.tenantId);
      const activeAdmins = allMembers.filter(
        (m) => m.status === 'ACTIVE' && m.role === 'TENANT_ADMIN',
      );
      if (activeAdmins.length <= 1) {
        throw new ForbiddenException({
          code: 'LAST_TENANT_ADMIN_PROTECTED',
          message: 'Ofisteki son yönetici yetkisi kaldırılamaz.',
        });
      }
    }

    const updated = await this.store.upsertTenantMembership({
      ...existing,
      role: newRole,
      updatedAt: this.config.now(),
    });

    await this.audit.record({
      tenantId: ctx.tenantId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'tenant.member_role.updated',
      resourceType: 'tenant_membership',
      resourceId: targetUserId,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      metadata: { previousRole: existing.role, newRole },
    });

    return {
      userId: updated.userId,
      tenantRole: updated.role,
      status: updated.status,
    };
  }

  async revokeTenantMember(
    ctx: AuthenticatedContext,
    targetUserId: string,
    meta: RequestMeta,
  ): Promise<{ revoked: true; sessionsRevoked: number }> {
    if (targetUserId === ctx.userId) {
      throw new ForbiddenException({
        code: 'CANNOT_REVOKE_SELF',
        message: 'Kullanıcı kendi üyeliğini iptal edemez.',
      });
    }

    const existing = await this.store.findTenantMembership(ctx.tenantId, targetUserId);
    if (!existing || existing.status !== 'ACTIVE') {
      throw new NotFoundException({
        code: 'MEMBER_NOT_FOUND',
        message: 'Üye bu ofiste bulunamadı.',
      });
    }

    if (existing.role === 'TENANT_ADMIN') {
      const allMembers = await this.store.listTenantMemberships(ctx.tenantId);
      const activeAdmins = allMembers.filter(
        (m) => m.status === 'ACTIVE' && m.role === 'TENANT_ADMIN',
      );
      if (activeAdmins.length <= 1) {
        throw new ForbiddenException({
          code: 'LAST_TENANT_ADMIN_PROTECTED',
          message: 'Ofisteki son yönetici kaldırılamaz.',
        });
      }
    }

    const now = this.config.now();
    await this.store.upsertTenantMembership({
      ...existing,
      status: 'REVOKED',
      updatedAt: now,
    });

    const companyMemberships = await this.store.listUserCompanyMemberships(
      ctx.tenantId,
      targetUserId,
    );
    for (const cm of companyMemberships) {
      if (cm.status === 'ACTIVE') {
        await this.store.upsertCompanyMembership({
          ...cm,
          status: 'REVOKED',
          updatedAt: now,
        });
      }
    }

    const sessions = await this.store.listActiveSessionsForUser(ctx.tenantId, targetUserId);
    for (const s of sessions) {
      await this.store.updateSession(s.id, { revokedAt: now, updatedAt: now });
    }

    await this.audit.record({
      tenantId: ctx.tenantId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'tenant.member.revoked',
      resourceType: 'tenant_membership',
      resourceId: targetUserId,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      metadata: { sessionsRevoked: sessions.length },
    });

    return { revoked: true, sessionsRevoked: sessions.length };
  }

  async assignCompanyMembership(
    ctx: AuthenticatedContext,
    input: {
      companyId: string;
      userId: string;
      role: CompanyRole;
      maxApprovalAmount?: string | null;
      canExportApproved?: boolean;
    },
    meta: RequestMeta,
  ) {
    const company = await this.store.findCompanyInTenant(ctx.tenantId, input.companyId);
    if (!company || company.status !== 'ACTIVE') {
      throw new NotFoundException({
        code: 'COMPANY_NOT_FOUND',
        message: 'Firma bu ofis içinde bulunamadı.',
      });
    }

    const tenantMembership = await this.store.findTenantMembership(ctx.tenantId, input.userId);
    if (!tenantMembership || tenantMembership.status !== 'ACTIVE') {
      throw new NotFoundException({
        code: 'MEMBER_NOT_FOUND',
        message: 'Hedef kullanıcı bu ofisin aktif üyesi değil.',
      });
    }

    let normalizedMaxApproval: string | null = null;
    if (input.maxApprovalAmount !== undefined && input.maxApprovalAmount !== null) {
      const parsed = Money.fromString(input.maxApprovalAmount, company.defaultCurrency);
      if (parsed.isNegative()) {
        throw new BadRequestException({
          code: 'INVALID_APPROVAL_LIMIT',
          message: 'Onay eşiği negatif olamaz.',
        });
      }
      normalizedMaxApproval = parsed.toFixed();
    }

    const now = this.config.now();
    const saved = await this.store.upsertCompanyMembership({
      id: randomUUID(),
      tenantId: ctx.tenantId,
      companyId: company.id,
      userId: input.userId,
      role: input.role,
      maxApprovalAmount: normalizedMaxApproval,
      canExportApproved: Boolean(input.canExportApproved),
      status: 'ACTIVE',
      createdAt: now,
      updatedAt: now,
    });

    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId: company.id,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'company.membership.assigned',
      resourceType: 'company_membership',
      resourceId: `${company.id}:${input.userId}`,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      metadata: {
        targetRole: saved.role,
        maxApprovalAmount: saved.maxApprovalAmount,
        canExportApproved: saved.canExportApproved,
      },
    });

    return {
      companyId: saved.companyId,
      userId: saved.userId,
      role: saved.role,
      maxApprovalAmount: saved.maxApprovalAmount,
      canExportApproved: saved.canExportApproved,
      status: saved.status,
    };
  }

  async revokeCompanyMembership(
    ctx: AuthenticatedContext,
    companyId: string,
    targetUserId: string,
    meta: RequestMeta,
  ) {
    const existing = await this.store.findCompanyMembership(ctx.tenantId, companyId, targetUserId);
    if (!existing || existing.status !== 'ACTIVE') {
      throw new NotFoundException({
        code: 'COMPANY_MEMBERSHIP_NOT_FOUND',
        message: 'Firma üyeliği bulunamadı.',
      });
    }

    await this.store.upsertCompanyMembership({
      ...existing,
      status: 'REVOKED',
      updatedAt: this.config.now(),
    });

    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'company.membership.revoked',
      resourceType: 'company_membership',
      resourceId: `${companyId}:${targetUserId}`,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
    });

    return { revoked: true };
  }

  async listAuditLogs(ctx: AuthenticatedContext, companyId?: string) {
    const logs = await this.store.listAuditLogsInTenant(ctx.tenantId, companyId);
    return logs.map((entry) => ({
      id: entry.id,
      tenantId: entry.tenantId,
      companyId: entry.companyId,
      actorUserId: entry.actorUserId,
      actorRole: entry.actorRole,
      action: entry.action,
      resourceType: entry.resourceType,
      resourceId: entry.resourceId,
      outcome: entry.outcome,
      reasonCode: entry.reasonCode,
      correlationId: entry.correlationId,
      metadata: entry.metadataJson,
      createdAt: entry.createdAt.toISOString(),
    }));
  }
}
