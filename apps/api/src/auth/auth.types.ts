import type { CompanyRole, DsrRequestStatus, DsrRequestType, TenantRole } from '@ledgera/contracts';

export type TenantStatus = 'ACTIVE' | 'SUSPENDED' | 'OFFBOARDING';
export type CompanyStatus = 'ACTIVE' | 'ARCHIVED';
export type UserStatus = 'ACTIVE' | 'SUSPENDED' | 'ANONYMIZED';
export type MembershipStatus = 'ACTIVE' | 'REVOKED';
export type OneTimeTokenPurpose = 'PASSWORD_RESET' | 'TENANT_INVITE';

export interface TenantRecord {
  id: string;
  slug: string;
  name: string;
  status: TenantStatus;
  dataResidencyRegion: string;
  planCode: string;
  monthlyAiDocQuota: number;
  dailyAiHardBudgetUsd: string;
  monthlyAiHardBudgetUsd?: string;
  externalAiEnabled: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface CompanyRecord {
  id: string;
  tenantId: string;
  code: string;
  legalName: string;
  taxNumber: string;
  defaultCurrency: string;
  approvalThreshold: string;
  monthlyAiDocQuotaOverride: number | null;
  externalAiEnabledOverride: boolean | null;
  legalHold: boolean;
  retentionUntil: Date | null;
  processingRestricted: boolean;
  status: CompanyStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface UserRecord {
  id: string;
  email: string;
  fullName: string;
  passwordHash: string;
  status: UserStatus;
  mfaEnabled: boolean;
  mfaSecretEncrypted: string | null;
  mfaKeyVersion: number;
  mfaRecoveryCodeHashes: string[];
  processingRestricted: boolean;
  failedLoginCount: number;
  lockedUntil: Date | null;
  anonymizedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface TenantMembershipRecord {
  id: string;
  tenantId: string;
  userId: string;
  role: TenantRole;
  status: MembershipStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface CompanyMembershipRecord {
  id: string;
  tenantId: string;
  companyId: string;
  userId: string;
  role: CompanyRole;
  maxApprovalAmount: string | null;
  canExportApproved: boolean;
  status: MembershipStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface AuthSessionRecord {
  id: string;
  tokenHash: string;
  userId: string;
  tenantId: string;
  activeCompanyId: string | null;
  csrfTokenHash: string;
  mfaPending: boolean;
  mfaVerifiedAt: Date | null;
  lastStepUpAt: Date | null;
  sourceIpHash: string | null;
  userAgentHash: string | null;
  idleExpiresAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface OneTimeTokenRecord {
  id: string;
  tokenHash: string;
  purpose: OneTimeTokenPurpose;
  email: string;
  userId: string | null;
  tenantId: string | null;
  companyId: string | null;
  invitedTenantRole: TenantRole | null;
  invitedCompanyRole: CompanyRole | null;
  expiresAt: Date;
  usedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}

export interface AiQuotaUsageRecord {
  id: string;
  tenantId: string;
  companyId: string;
  periodYm: string;
  docsUsed: number;
  spentUsd: string;
  updatedAt: Date;
}

export interface DsrRequestRecord {
  id: string;
  tenantId: string;
  companyId: string | null;
  actorUserId: string;
  subjectUserId: string | null;
  subjectEmailHash: string;
  requestType: DsrRequestType;
  status: DsrRequestStatus;
  legalHoldApplied: boolean;
  legalBasisNote: string | null;
  dueAt: Date;
  resolvedAt: Date | null;
  createdAt: Date;
}

export interface CompanyFileMetadataRecord {
  id: string;
  tenantId: string;
  companyId: string;
  uploadedByUserId: string;
  storageBucket: string;
  storageObjectKey: string;
  safeFileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  quarantined: boolean;
  legalHold: boolean;
  deletedAt: Date | null;
  createdAt: Date;
}

export interface AuditLogRecord {
  id: string;
  tenantId: string;
  companyId: string | null;
  actorUserId: string | null;
  actorRole: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  outcome: 'success' | 'denied' | 'error';
  reasonCode: string | null;
  correlationId: string;
  sourceIpHash: string | null;
  userAgentHash: string | null;
  metadataJson: Record<string, unknown>;
  createdAt: Date;
}

export interface AuthenticatedContext {
  readonly sessionId: string;
  readonly userId: string;
  readonly tenantId: string;
  readonly tenantRole: TenantRole;
  readonly activeCompanyId: string | null;
  readonly companyMemberships: ReadonlyArray<CompanyMembershipRecord>;
  readonly mfaEnabled: boolean;
  readonly mfaPending: boolean;
  readonly mfaVerifiedAt: Date | null;
  readonly lastStepUpAt: Date | null;
  readonly csrfTokenHash: string;
}

export interface AuthRuntimeConfig {
  readonly secureCookies: boolean;
  readonly idleTtlSeconds: number;
  readonly absoluteTtlSeconds: number;
  readonly stepUpTtlSeconds: number;
  readonly enforceMfaForPrivilegedRoles: boolean;
  readonly exposeInviteTokenInResponse: boolean;
  readonly allowedOrigins: ReadonlyArray<string>;
  readonly now: () => Date;
}

export const DEFAULT_AUTH_RUNTIME_CONFIG: AuthRuntimeConfig = {
  secureCookies: process.env.APP_ENV === 'production' || process.env.APP_ENV === 'staging',
  idleTtlSeconds: 1800,
  absoluteTtlSeconds: 43200,
  stepUpTtlSeconds: 900,
  enforceMfaForPrivilegedRoles: false,
  exposeInviteTokenInResponse: false,
  allowedOrigins: ['http://localhost:3000'],
  now: () => new Date(),
};

export const IDENTITY_STORE_TOKEN = Symbol('IDENTITY_STORE');
export const AUTH_CONFIG_TOKEN = Symbol('AUTH_CONFIG');
export const CRYPTO_SERVICE_TOKEN = Symbol('CRYPTO_SERVICE');
export const RATE_LIMIT_SERVICE_TOKEN = Symbol('RATE_LIMIT_SERVICE');
export const AUDIT_SERVICE_TOKEN = Symbol('AUDIT_SERVICE');
