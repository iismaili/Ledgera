import type { CompanyRole, Permission, TenantRole } from '@ledgera/contracts';
import { Money } from '@ledgera/money';
import type { CompanyMembershipRecord } from './auth.types.js';

const TENANT_ROLE_PERMISSIONS: Readonly<Record<TenantRole, ReadonlySet<Permission>>> = {
  TENANT_ADMIN: new Set<Permission>([
    'company:manage',
    'rules:publish',
    'tenant:members:manage',
    'tenant:quota:read',
    'tenant:quota:manage',
    'audit:read:tenant',
    'kvkk:dsr:manage',
    'quarantine:manage',
  ]),
  MEMBER: new Set<Permission>(),
};

const COMPANY_ROLE_PERMISSIONS: Readonly<Record<CompanyRole, ReadonlySet<Permission>>> = {
  VIEWER: new Set<Permission>(['company:read', 'document:read']),
  UPLOADER: new Set<Permission>(['company:read', 'document:read', 'document:upload']),
  ACCOUNTANT: new Set<Permission>([
    'company:read',
    'document:read',
    'document:upload',
    'draft:edit',
    'rules:draft',
  ]),
  APPROVER: new Set<Permission>([
    'company:read',
    'document:read',
    'document:upload',
    'draft:edit',
    'draft:approve',
    'draft:revoke_approval',
    'export:generate',
    'rules:draft',
    'rules:publish',
    'tenant:quota:read',
    'audit:read:company',
  ]),
};

/**
 * FAZ-02 Bölüm 1.2: Üretimde MFA zorunluluğu politikasına tabi ayrıcalıklı roller.
 */
export function isPrivilegedMfaRequired(
  tenantRole: TenantRole,
  companyMemberships: ReadonlyArray<CompanyMembershipRecord>,
): boolean {
  if (tenantRole === 'TENANT_ADMIN') {
    return true;
  }
  return companyMemberships.some((m) => m.status === 'ACTIVE' && m.role === 'APPROVER');
}

export interface PermissionCheckInput {
  readonly tenantRole: TenantRole;
  readonly companyMembership?: CompanyMembershipRecord | null;
  readonly permission: Permission;
  readonly amountDecimal?: string;
  readonly currency?: string;
}

/**
 * FAZ-02 Bölüm 2.2 Rol-Yetki Matrisi (deny-by-default).
 * Firma kapsamlı işlemlerde tenant_admin tek başına firma rolü olmadan işlem yapamaz;
 * açık CompanyMembership gerekir.
 */
export function evaluatePermission(input: PermissionCheckInput): {
  allowed: boolean;
  reasonCode?: string;
} {
  const { tenantRole, companyMembership, permission } = input;

  // Tenant-seviyesi izinler
  if (
    permission === 'tenant:members:manage' ||
    permission === 'tenant:quota:manage' ||
    permission === 'audit:read:tenant' ||
    permission === 'kvkk:dsr:manage' ||
    permission === 'quarantine:manage' ||
    permission === 'company:manage'
  ) {
    if (TENANT_ROLE_PERMISSIONS[tenantRole].has(permission)) {
      return { allowed: true };
    }
    return { allowed: false, reasonCode: 'FORBIDDEN_TENANT_ROLE' };
  }

  // Kota okuma: tenant_admin veya aktif approver
  if (permission === 'tenant:quota:read') {
    if (TENANT_ROLE_PERMISSIONS[tenantRole].has(permission)) {
      return { allowed: true };
    }
    if (
      companyMembership &&
      companyMembership.status === 'ACTIVE' &&
      COMPANY_ROLE_PERMISSIONS[companyMembership.role].has(permission)
    ) {
      return { allowed: true };
    }
    return { allowed: false, reasonCode: 'FORBIDDEN_QUOTA_READ' };
  }

  // Kural yayınlama: tenant_admin (politika) veya aktif approver
  if (permission === 'rules:publish') {
    if (TENANT_ROLE_PERMISSIONS[tenantRole].has(permission)) {
      return { allowed: true };
    }
    if (
      companyMembership &&
      companyMembership.status === 'ACTIVE' &&
      COMPANY_ROLE_PERMISSIONS[companyMembership.role].has(permission)
    ) {
      return { allowed: true };
    }
    return { allowed: false, reasonCode: 'FORBIDDEN_RULES_PUBLISH' };
  }

  // Firma kapsamlı işlemler: aktif firma üyeliği zorunludur (tenant_admin bile otomatik erişemez)
  if (!companyMembership || companyMembership.status !== 'ACTIVE') {
    return { allowed: false, reasonCode: 'NO_ACTIVE_COMPANY_MEMBERSHIP' };
  }

  // Koşullu izinler: ACCOUNTANT için export ve tutar eşikli onay
  if (permission === 'export:generate' && companyMembership.role === 'ACCOUNTANT') {
    if (companyMembership.canExportApproved) {
      return { allowed: true };
    }
    return { allowed: false, reasonCode: 'ACCOUNTANT_EXPORT_NOT_GRANTED' };
  }

  if (permission === 'draft:approve') {
    if (companyMembership.role === 'APPROVER') {
      return { allowed: true };
    }
    if (companyMembership.role === 'ACCOUNTANT') {
      if (!companyMembership.maxApprovalAmount) {
        return { allowed: false, reasonCode: 'ACCOUNTANT_APPROVAL_THRESHOLD_UNSET' };
      }
      if (!input.amountDecimal) {
        return { allowed: false, reasonCode: 'APPROVAL_AMOUNT_REQUIRED' };
      }
      const currency = input.currency ?? 'TRY';
      const requested = Money.fromString(input.amountDecimal, currency);
      const maxAllowed = Money.fromString(companyMembership.maxApprovalAmount, currency);
      if (requested.isNegative()) {
        return { allowed: false, reasonCode: 'NEGATIVE_APPROVAL_AMOUNT' };
      }
      if (requested.toMinorUnits() <= maxAllowed.toMinorUnits()) {
        return { allowed: true };
      }
      return { allowed: false, reasonCode: 'APPROVAL_AMOUNT_EXCEEDS_LIMIT' };
    }
    return { allowed: false, reasonCode: 'FORBIDDEN_COMPANY_ROLE' };
  }

  if (COMPANY_ROLE_PERMISSIONS[companyMembership.role].has(permission)) {
    return { allowed: true };
  }

  return { allowed: false, reasonCode: 'FORBIDDEN_COMPANY_ROLE' };
}
