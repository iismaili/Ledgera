import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { CompanyRole, TenantRole } from '@ledgera/contracts';
import { AuditService } from '../audit/audit.service.js';
import {
  AUDIT_SERVICE_TOKEN,
  AUTH_CONFIG_TOKEN,
  CRYPTO_SERVICE_TOKEN,
  IDENTITY_STORE_TOKEN,
  RATE_LIMIT_SERVICE_TOKEN,
  type AuthRuntimeConfig,
  type AuthSessionRecord,
  type AuthenticatedContext,
  type OneTimeTokenRecord,
  type UserRecord,
} from './auth.types.js';
import { CryptoService } from './crypto.service.js';
import type { IdentityStore } from './identity.store.js';
import { AUTH_RATE_LIMITS, RateLimitService } from './rate-limit.service.js';
import { isPrivilegedMfaRequired } from './rbac.policy.js';

const PASSWORD_RESET_TTL_MS = 15 * 60 * 1000;
const INVITE_TOKEN_TTL_MS = 48 * 60 * 60 * 1000;
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;
const MAX_CONSECUTIVE_LOGIN_FAILURES = 5;

export interface RequestMeta {
  readonly correlationId: string;
  readonly sourceIp: string;
  readonly userAgent: string;
}

export interface LoginResult {
  readonly sessionToken: string;
  readonly csrfToken: string;
  readonly sessionId: string;
  readonly userId: string;
  readonly tenantId: string;
  readonly tenantRole: TenantRole;
  readonly activeCompanyId: string | null;
  readonly mfaRequired: boolean;
  readonly mfaEnrollmentRequired: boolean;
}

export interface SessionRotationResult {
  readonly sessionToken: string;
  readonly csrfToken: string;
  readonly sessionId: string;
}

@Injectable()
export class AuthService {
  constructor(
    @Inject(IDENTITY_STORE_TOKEN) private readonly store: IdentityStore,
    @Inject(CRYPTO_SERVICE_TOKEN) private readonly crypto: CryptoService,
    @Inject(RATE_LIMIT_SERVICE_TOKEN) private readonly rateLimit: RateLimitService,
    @Inject(AUDIT_SERVICE_TOKEN) private readonly audit: AuditService,
    @Inject(AUTH_CONFIG_TOKEN) private readonly config: AuthRuntimeConfig,
  ) {}

  private now(): Date {
    return this.config.now();
  }

  private hashMeta(value: string): string {
    return this.crypto.sha256Hex(value || 'unknown');
  }

  private assertNotRateLimited(
    result: { allowed: boolean; retryAfterSeconds: number },
    code: string,
    message: string,
  ): void {
    if (!result.allowed) {
      throw new HttpException(
        {
          code,
          message,
          retryAfterSeconds: result.retryAfterSeconds,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  async login(
    input: { email: string; password: string; tenantSlug?: string },
    meta: RequestMeta,
  ): Promise<LoginResult> {
    const normalizedEmail = (input.email ?? '').trim().toLowerCase();
    const emailHash = this.crypto.sha256Hex(normalizedEmail);
    const ipHash = this.hashMeta(meta.sourceIp);
    const uaHash = this.hashMeta(meta.userAgent);

    const ipLimit = this.rateLimit.consume(`login:ip:${ipHash}`, AUTH_RATE_LIMITS.loginIp);
    this.assertNotRateLimited(
      ipLimit,
      'RATE_LIMIT_EXCEEDED',
      'Çok fazla giriş denemesi. Lütfen daha sonra tekrar deneyin.',
    );

    const accountIpKey = `login:acct_ip:${emailHash}:${ipHash}`;
    const accountIpCheck = this.rateLimit.check(accountIpKey, AUTH_RATE_LIMITS.loginAccountIp);
    this.assertNotRateLimited(
      accountIpCheck,
      'LOGIN_THROTTLED',
      'Çok fazla başarısız giriş denemesi. Hesap geçici olarak sınırlandı.',
    );

    const user = await this.store.findUserByEmail(normalizedEmail);
    const now = this.now();

    if (!user || user.status !== 'ACTIVE') {
      await this.crypto.verifyDummy(input.password ?? '');
      this.rateLimit.consume(accountIpKey, AUTH_RATE_LIMITS.loginAccountIp);
      throw new UnauthorizedException({
        code: 'INVALID_CREDENTIALS',
        message: 'E-posta veya parola geçersiz.',
      });
    }

    if (user.lockedUntil && user.lockedUntil.getTime() > now.getTime()) {
      const memberships = await this.store.listUserActiveTenantMemberships(user.id);
      if (memberships[0]) {
        await this.audit.record({
          tenantId: memberships[0].tenantId,
          actorUserId: user.id,
          action: 'auth.login.blocked_locked',
          resourceType: 'user',
          resourceId: user.id,
          outcome: 'denied',
          reasonCode: 'ACCOUNT_LOCKED',
          correlationId: meta.correlationId,
          sourceIpHash: ipHash,
          userAgentHash: uaHash,
        });
      }
      throw new HttpException(
        {
          code: 'ACCOUNT_LOCKED',
          message: 'Çok fazla başarısız deneme nedeniyle hesap geçici olarak kilitlendi.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const passwordOk = await this.crypto.verify(input.password ?? '', user.passwordHash);
    if (!passwordOk) {
      this.rateLimit.consume(accountIpKey, AUTH_RATE_LIMITS.loginAccountIp);
      const nextFailures = user.failedLoginCount + 1;
      const lockedUntil =
        nextFailures >= MAX_CONSECUTIVE_LOGIN_FAILURES
          ? new Date(now.getTime() + LOGIN_LOCKOUT_MS)
          : null;
      await this.store.updateUser(user.id, {
        failedLoginCount: nextFailures,
        lockedUntil,
        updatedAt: now,
      });

      const memberships = await this.store.listUserActiveTenantMemberships(user.id);
      if (memberships[0]) {
        await this.audit.record({
          tenantId: memberships[0].tenantId,
          actorUserId: user.id,
          action: 'auth.login.failed',
          resourceType: 'user',
          resourceId: user.id,
          outcome: 'denied',
          reasonCode: lockedUntil ? 'ACCOUNT_LOCKED' : 'INVALID_CREDENTIALS',
          correlationId: meta.correlationId,
          sourceIpHash: ipHash,
          userAgentHash: uaHash,
          metadata: { failedCount: nextFailures },
        });
      }

      throw new UnauthorizedException({
        code: 'INVALID_CREDENTIALS',
        message: 'E-posta veya parola geçersiz.',
      });
    }

    const activeMemberships = await this.store.listUserActiveTenantMemberships(user.id);
    let selectedMembership = activeMemberships[0];
    if (!selectedMembership) {
      throw new UnauthorizedException({
        code: 'INVALID_CREDENTIALS',
        message: 'E-posta veya parola geçersiz.',
      });
    }
    if (input.tenantSlug) {
      let matched = null;
      for (const m of activeMemberships) {
        const t = await this.store.findTenantById(m.tenantId);
        if (t && t.slug === input.tenantSlug && t.status === 'ACTIVE') {
          matched = m;
          break;
        }
      }
      if (!matched) {
        throw new UnauthorizedException({
          code: 'INVALID_CREDENTIALS',
          message: 'E-posta veya parola geçersiz.',
        });
      }
      selectedMembership = matched;
    }

    const tenant = await this.store.findTenantById(selectedMembership.tenantId);
    if (!tenant || tenant.status !== 'ACTIVE') {
      throw new ForbiddenException({
        code: 'TENANT_INACTIVE',
        message: 'Bağlı ofis hesabı aktif değil.',
      });
    }

    // Başarılı giriş: kilit/sayaç sıfırlanır
    this.rateLimit.reset(accountIpKey);
    await this.store.updateUser(user.id, {
      failedLoginCount: 0,
      lockedUntil: null,
      updatedAt: now,
    });

    const companyMemberships = (
      await this.store.listUserCompanyMemberships(tenant.id, user.id)
    ).filter((m) => m.status === 'ACTIVE');

    const mfaEnrollmentRequired =
      !user.mfaEnabled &&
      this.config.enforceMfaForPrivilegedRoles &&
      isPrivilegedMfaRequired(selectedMembership.role, companyMemberships);
    const mfaPending = user.mfaEnabled || mfaEnrollmentRequired;

    const sessionToken = this.crypto.generateOpaqueToken(32);
    const csrfToken = this.crypto.generateOpaqueToken(32);
    const session: AuthSessionRecord = {
      id: randomUUID(),
      tokenHash: this.crypto.sha256Hex(sessionToken),
      userId: user.id,
      tenantId: tenant.id,
      activeCompanyId: companyMemberships[0]?.companyId ?? null,
      csrfTokenHash: this.crypto.sha256Hex(csrfToken),
      mfaPending,
      mfaVerifiedAt: null,
      lastStepUpAt: null,
      sourceIpHash: ipHash,
      userAgentHash: uaHash,
      idleExpiresAt: new Date(now.getTime() + this.config.idleTtlSeconds * 1000),
      expiresAt: new Date(now.getTime() + this.config.absoluteTtlSeconds * 1000),
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    await this.store.createSession(session);
    await this.audit.record({
      tenantId: tenant.id,
      companyId: session.activeCompanyId,
      actorUserId: user.id,
      actorRole: selectedMembership.role,
      action: 'auth.login.succeeded',
      resourceType: 'auth_session',
      resourceId: session.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: ipHash,
      userAgentHash: uaHash,
      metadata: { mfaPending, mfaEnrollmentRequired },
    });

    return {
      sessionToken,
      csrfToken,
      sessionId: session.id,
      userId: user.id,
      tenantId: tenant.id,
      tenantRole: selectedMembership.role,
      activeCompanyId: session.activeCompanyId,
      mfaRequired: user.mfaEnabled,
      mfaEnrollmentRequired,
    };
  }

  /**
   * Her istekte sunucu tarafında oturum + güncel tenant/firma üyeliklerini çözer.
   * İstemciden gelen tenantId/role bilgisi hiçbir zaman kullanılmaz.
   */
  async resolveSession(rawSessionToken: string): Promise<AuthenticatedContext | null> {
    if (!rawSessionToken || rawSessionToken.length < 16) {
      return null;
    }

    const tokenHash = this.crypto.sha256Hex(rawSessionToken);
    const session = await this.store.findSessionByTokenHash(tokenHash);
    if (!session || session.revokedAt !== null) {
      return null;
    }

    const now = this.now();
    if (
      now.getTime() >= session.expiresAt.getTime() ||
      now.getTime() >= session.idleExpiresAt.getTime()
    ) {
      await this.store.updateSession(session.id, { revokedAt: now, updatedAt: now });
      return null;
    }

    const user = await this.store.findUserById(session.userId);
    if (!user || user.status !== 'ACTIVE') {
      await this.store.updateSession(session.id, { revokedAt: now, updatedAt: now });
      return null;
    }

    const tenant = await this.store.findTenantById(session.tenantId);
    if (!tenant || tenant.status !== 'ACTIVE') {
      return null;
    }

    const tenantMembership = await this.store.findTenantMembership(session.tenantId, user.id);
    if (!tenantMembership || tenantMembership.status !== 'ACTIVE') {
      await this.store.updateSession(session.id, { revokedAt: now, updatedAt: now });
      return null;
    }

    const companyMemberships = (
      await this.store.listUserCompanyMemberships(session.tenantId, user.id)
    ).filter((m) => m.status === 'ACTIVE');

    let activeCompanyId = session.activeCompanyId;
    if (
      activeCompanyId &&
      !companyMemberships.some((m) => m.companyId === activeCompanyId && m.status === 'ACTIVE')
    ) {
      activeCompanyId = null;
    }

    // Kayan hareketsizlik (idle) penceresini güncelle, mutlak üst sınırı aşma
    const nextIdleMs = Math.min(
      now.getTime() + this.config.idleTtlSeconds * 1000,
      session.expiresAt.getTime(),
    );
    await this.store.updateSession(session.id, {
      activeCompanyId,
      idleExpiresAt: new Date(nextIdleMs),
      updatedAt: now,
    });

    const mfaRequiredNow =
      session.mfaPending ||
      (this.config.enforceMfaForPrivilegedRoles &&
        isPrivilegedMfaRequired(tenantMembership.role, companyMemberships) &&
        (!user.mfaEnabled || session.mfaVerifiedAt === null));

    return {
      sessionId: session.id,
      userId: user.id,
      tenantId: tenant.id,
      tenantRole: tenantMembership.role,
      activeCompanyId,
      companyMemberships,
      mfaEnabled: user.mfaEnabled,
      mfaPending: mfaRequiredNow,
      mfaVerifiedAt: session.mfaVerifiedAt,
      lastStepUpAt: session.lastStepUpAt,
      csrfTokenHash: session.csrfTokenHash,
    };
  }

  verifyCsrfToken(ctx: AuthenticatedContext, providedToken: string | undefined): boolean {
    if (!providedToken || providedToken.length < 16) {
      return false;
    }
    const providedHash = this.crypto.sha256Hex(providedToken);
    return this.crypto.timingSafeEqualStrings(providedHash, ctx.csrfTokenHash);
  }

  isStepUpFresh(ctx: AuthenticatedContext): boolean {
    if (!ctx.lastStepUpAt) {
      return false;
    }
    const elapsedMs = this.now().getTime() - ctx.lastStepUpAt.getTime();
    return elapsedMs >= 0 && elapsedMs <= this.config.stepUpTtlSeconds * 1000;
  }

  private async rotateSessionTokens(
    sessionId: string,
    extraPatch: Partial<Omit<AuthSessionRecord, 'id' | 'createdAt'>>,
  ): Promise<SessionRotationResult> {
    const newSessionToken = this.crypto.generateOpaqueToken(32);
    const newCsrfToken = this.crypto.generateOpaqueToken(32);
    const now = this.now();

    await this.store.updateSession(sessionId, {
      ...extraPatch,
      tokenHash: this.crypto.sha256Hex(newSessionToken),
      csrfTokenHash: this.crypto.sha256Hex(newCsrfToken),
      updatedAt: now,
    });

    return {
      sessionToken: newSessionToken,
      csrfToken: newCsrfToken,
      sessionId,
    };
  }

  async setupMfa(
    ctx: AuthenticatedContext,
    meta: RequestMeta,
  ): Promise<{ otpauthUri: string; secretBase32: string; recoveryCodes: string[] }> {
    const user = await this.store.findUserById(ctx.userId);
    if (!user) {
      throw new UnauthorizedException({ code: 'USER_NOT_FOUND', message: 'Kullanıcı bulunamadı.' });
    }

    const secretBase32 = this.crypto.generateTotpSecret();
    const encrypted = this.crypto.encryptSecret(secretBase32);
    const { plainCodes, hashes } = this.crypto.generateRecoveryCodes(8);

    await this.store.updateUser(user.id, {
      mfaSecretEncrypted: encrypted.ciphertext,
      mfaKeyVersion: encrypted.keyVersion,
      mfaRecoveryCodeHashes: hashes,
      updatedAt: this.now(),
    });

    await this.audit.record({
      tenantId: ctx.tenantId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'auth.mfa.setup_initiated',
      resourceType: 'user',
      resourceId: user.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.hashMeta(meta.sourceIp),
      userAgentHash: this.hashMeta(meta.userAgent),
      metadata: { keyVersion: encrypted.keyVersion },
    });

    return {
      otpauthUri: this.crypto.buildOtpAuthUri(user.email, secretBase32),
      secretBase32,
      recoveryCodes: plainCodes,
    };
  }

  async verifyMfa(
    ctx: AuthenticatedContext,
    input: { code?: string; recoveryCode?: string },
    meta: RequestMeta,
  ): Promise<SessionRotationResult> {
    const rateKey = `mfa:session:${ctx.sessionId}`;
    const limitResult = this.rateLimit.consume(rateKey, AUTH_RATE_LIMITS.mfaSession);
    if (!limitResult.allowed) {
      const now = this.now();
      await this.store.updateSession(ctx.sessionId, { revokedAt: now, updatedAt: now });
      await this.audit.record({
        tenantId: ctx.tenantId,
        actorUserId: ctx.userId,
        actorRole: ctx.tenantRole,
        action: 'auth.mfa.challenge_revoked',
        resourceType: 'auth_session',
        resourceId: ctx.sessionId,
        outcome: 'denied',
        reasonCode: 'MFA_MAX_ATTEMPTS_EXCEEDED',
        correlationId: meta.correlationId,
        sourceIpHash: this.hashMeta(meta.sourceIp),
        userAgentHash: this.hashMeta(meta.userAgent),
      });
      throw new HttpException(
        {
          code: 'MFA_CHALLENGE_REVOKED',
          message: 'Çok fazla hatalı MFA denemesi. Oturum iptal edildi; yeniden giriş yapın.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const user = await this.store.findUserById(ctx.userId);
    if (!user || !user.mfaSecretEncrypted) {
      throw new BadRequestException({
        code: 'MFA_NOT_CONFIGURED',
        message: 'MFA kurulumu yapılmamış.',
      });
    }

    const matched = await this.verifyMfaSecretOrRecovery(user, input);
    if (!matched) {
      await this.audit.record({
        tenantId: ctx.tenantId,
        actorUserId: ctx.userId,
        actorRole: ctx.tenantRole,
        action: 'auth.mfa.verify_failed',
        resourceType: 'auth_session',
        resourceId: ctx.sessionId,
        outcome: 'denied',
        reasonCode: 'INVALID_MFA_CODE',
        correlationId: meta.correlationId,
        sourceIpHash: this.hashMeta(meta.sourceIp),
        userAgentHash: this.hashMeta(meta.userAgent),
      });
      throw new UnauthorizedException({
        code: 'INVALID_MFA_CODE',
        message: 'MFA doğrulama kodu geçersiz.',
      });
    }

    this.rateLimit.reset(rateKey);
    const now = this.now();
    if (!user.mfaEnabled) {
      await this.store.updateUser(user.id, { mfaEnabled: true, updatedAt: now });
    }

    // Session ID & CSRF rotation (session fixation koruması)
    const rotated = await this.rotateSessionTokens(ctx.sessionId, {
      mfaPending: false,
      mfaVerifiedAt: now,
      lastStepUpAt: now,
    });

    await this.audit.record({
      tenantId: ctx.tenantId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'auth.mfa.verified',
      resourceType: 'auth_session',
      resourceId: ctx.sessionId,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.hashMeta(meta.sourceIp),
      userAgentHash: this.hashMeta(meta.userAgent),
    });

    return rotated;
  }

  async disableMfa(ctx: AuthenticatedContext, meta: RequestMeta): Promise<void> {
    if (!this.isStepUpFresh(ctx)) {
      throw new ForbiddenException({
        code: 'STEP_UP_REQUIRED',
        message: 'Bu işlem için son 15 dakika içinde yeniden doğrulama gereklidir.',
      });
    }

    if (
      this.config.enforceMfaForPrivilegedRoles &&
      isPrivilegedMfaRequired(ctx.tenantRole, ctx.companyMemberships)
    ) {
      await this.audit.record({
        tenantId: ctx.tenantId,
        actorUserId: ctx.userId,
        actorRole: ctx.tenantRole,
        action: 'auth.mfa.disable_denied',
        resourceType: 'user',
        resourceId: ctx.userId,
        outcome: 'denied',
        reasonCode: 'MFA_REQUIRED_BY_POLICY',
        correlationId: meta.correlationId,
        sourceIpHash: this.hashMeta(meta.sourceIp),
        userAgentHash: this.hashMeta(meta.userAgent),
      });
      throw new ForbiddenException({
        code: 'MFA_REQUIRED_BY_POLICY',
        message: 'Ayrıcalıklı rollerde MFA politika gereği kapatılamaz.',
      });
    }

    await this.store.updateUser(ctx.userId, {
      mfaEnabled: false,
      mfaSecretEncrypted: null,
      mfaRecoveryCodeHashes: [],
      updatedAt: this.now(),
    });

    await this.audit.record({
      tenantId: ctx.tenantId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'auth.mfa.disabled',
      resourceType: 'user',
      resourceId: ctx.userId,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.hashMeta(meta.sourceIp),
      userAgentHash: this.hashMeta(meta.userAgent),
    });
  }

  async verifyStepUp(
    ctx: AuthenticatedContext,
    input: { password?: string; totpCode?: string; recoveryCode?: string },
    meta: RequestMeta,
  ): Promise<SessionRotationResult> {
    const user = await this.store.findUserById(ctx.userId);
    if (!user) {
      throw new UnauthorizedException({ code: 'USER_NOT_FOUND', message: 'Kullanıcı bulunamadı.' });
    }

    let verified = false;
    if (user.mfaEnabled && user.mfaSecretEncrypted) {
      verified = await this.verifyMfaSecretOrRecovery(user, {
        code: input.totpCode,
        recoveryCode: input.recoveryCode,
      });
    } else if (input.password) {
      verified = await this.crypto.verify(input.password, user.passwordHash);
    }

    if (!verified) {
      await this.audit.record({
        tenantId: ctx.tenantId,
        actorUserId: ctx.userId,
        actorRole: ctx.tenantRole,
        action: 'auth.step_up.failed',
        resourceType: 'auth_session',
        resourceId: ctx.sessionId,
        outcome: 'denied',
        reasonCode: 'STEP_UP_VERIFICATION_FAILED',
        correlationId: meta.correlationId,
        sourceIpHash: this.hashMeta(meta.sourceIp),
        userAgentHash: this.hashMeta(meta.userAgent),
      });
      throw new UnauthorizedException({
        code: 'STEP_UP_VERIFICATION_FAILED',
        message: 'Yeniden doğrulama başarısız oldu.',
      });
    }

    const now = this.now();
    const rotated = await this.rotateSessionTokens(ctx.sessionId, {
      lastStepUpAt: now,
    });

    await this.audit.record({
      tenantId: ctx.tenantId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'auth.step_up.verified',
      resourceType: 'auth_session',
      resourceId: ctx.sessionId,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.hashMeta(meta.sourceIp),
      userAgentHash: this.hashMeta(meta.userAgent),
    });

    return rotated;
  }

  private async verifyMfaSecretOrRecovery(
    user: UserRecord,
    input: { code?: string; recoveryCode?: string },
  ): Promise<boolean> {
    if (input.code && user.mfaSecretEncrypted) {
      const secretBase32 = this.crypto.decryptSecret(user.mfaSecretEncrypted);
      return this.crypto.verifyTotpCode(secretBase32, input.code, this.now().getTime(), 1);
    }

    if (input.recoveryCode) {
      const normalized = input.recoveryCode.trim().toUpperCase();
      const candidateHash = this.crypto.sha256Hex(normalized);
      const matchIndex = user.mfaRecoveryCodeHashes.findIndex((h) =>
        this.crypto.timingSafeEqualStrings(h, candidateHash),
      );
      if (matchIndex !== -1) {
        const remaining = [...user.mfaRecoveryCodeHashes];
        remaining.splice(matchIndex, 1);
        await this.store.updateUser(user.id, {
          mfaRecoveryCodeHashes: remaining,
          updatedAt: this.now(),
        });
        return true;
      }
    }

    return false;
  }

  async switchActiveCompany(
    ctx: AuthenticatedContext,
    targetCompanyId: string,
    meta: RequestMeta,
  ): Promise<{ activeCompanyId: string; companyRole: CompanyRole }> {
    const company = await this.store.findCompanyInTenant(ctx.tenantId, targetCompanyId);
    const membership = await this.store.findCompanyMembership(
      ctx.tenantId,
      targetCompanyId,
      ctx.userId,
    );

    if (!company || company.status !== 'ACTIVE' || !membership || membership.status !== 'ACTIVE') {
      await this.audit.record({
        tenantId: ctx.tenantId,
        companyId: company ? company.id : null,
        actorUserId: ctx.userId,
        actorRole: ctx.tenantRole,
        action: 'auth.company_switch.denied',
        resourceType: 'company',
        resourceId: targetCompanyId,
        outcome: 'denied',
        reasonCode: 'FORBIDDEN_COMPANY_ACCESS',
        correlationId: meta.correlationId,
        sourceIpHash: this.hashMeta(meta.sourceIp),
        userAgentHash: this.hashMeta(meta.userAgent),
      });
      throw new ForbiddenException({
        code: 'FORBIDDEN_COMPANY_ACCESS',
        message: 'Bu firmaya erişim yetkiniz bulunmuyor.',
      });
    }

    await this.store.updateSession(ctx.sessionId, {
      activeCompanyId: company.id,
      updatedAt: this.now(),
    });

    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId: company.id,
      actorUserId: ctx.userId,
      actorRole: membership.role,
      action: 'auth.company_switch.succeeded',
      resourceType: 'company',
      resourceId: company.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.hashMeta(meta.sourceIp),
      userAgentHash: this.hashMeta(meta.userAgent),
    });

    return { activeCompanyId: company.id, companyRole: membership.role };
  }

  async logout(ctx: AuthenticatedContext, meta: RequestMeta): Promise<void> {
    const now = this.now();
    await this.store.updateSession(ctx.sessionId, { revokedAt: now, updatedAt: now });
    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId: ctx.activeCompanyId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'auth.logout',
      resourceType: 'auth_session',
      resourceId: ctx.sessionId,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.hashMeta(meta.sourceIp),
      userAgentHash: this.hashMeta(meta.userAgent),
    });
  }

  async logoutAll(ctx: AuthenticatedContext, meta: RequestMeta): Promise<{ revokedCount: number }> {
    const now = this.now();
    const revokedCount = await this.store.revokeAllSessionsForUser(ctx.userId, now);
    await this.audit.record({
      tenantId: ctx.tenantId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'auth.logout_all',
      resourceType: 'user',
      resourceId: ctx.userId,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.hashMeta(meta.sourceIp),
      userAgentHash: this.hashMeta(meta.userAgent),
      metadata: { revokedCount },
    });
    return { revokedCount };
  }

  async listSessions(ctx: AuthenticatedContext) {
    const sessions = await this.store.listActiveSessionsForUser(ctx.tenantId, ctx.userId);
    return sessions.map((s) => ({
      sessionId: s.id,
      current: s.id === ctx.sessionId,
      activeCompanyId: s.activeCompanyId,
      mfaVerifiedAt: s.mfaVerifiedAt?.toISOString() ?? null,
      idleExpiresAt: s.idleExpiresAt.toISOString(),
      expiresAt: s.expiresAt.toISOString(),
      createdAt: s.createdAt.toISOString(),
    }));
  }

  async requestPasswordReset(
    email: string,
    meta: RequestMeta,
  ): Promise<{ accepted: true; issuedTokenForTesting?: string }> {
    const normalizedEmail = (email ?? '').trim().toLowerCase();
    const emailHash = this.crypto.sha256Hex(normalizedEmail);
    const ipHash = this.hashMeta(meta.sourceIp);

    const ipLimit = this.rateLimit.consume(`recovery:ip:${ipHash}`, AUTH_RATE_LIMITS.recoveryIp);
    this.assertNotRateLimited(
      ipLimit,
      'RATE_LIMIT_EXCEEDED',
      'Çok fazla kurtarma talebi. Lütfen daha sonra tekrar deneyin.',
    );

    const emailLimit = this.rateLimit.consume(
      `recovery:email:${emailHash}`,
      AUTH_RATE_LIMITS.recoveryEmail,
    );
    this.assertNotRateLimited(
      emailLimit,
      'RATE_LIMIT_EXCEEDED',
      'Çok fazla kurtarma talebi. Lütfen daha sonra tekrar deneyin.',
    );

    const user = await this.store.findUserByEmail(normalizedEmail);
    if (!user || user.status !== 'ACTIVE') {
      // Anti-enumeration: hesap olmasa dahi aynı başarılı yanıt
      return { accepted: true };
    }

    const now = this.now();
    await this.store.revokeOpenTokens(normalizedEmail, 'PASSWORD_RESET', now);

    const plainToken = this.crypto.generateOpaqueToken(32);
    const tokenRecord: OneTimeTokenRecord = {
      id: randomUUID(),
      tokenHash: this.crypto.sha256Hex(plainToken),
      purpose: 'PASSWORD_RESET',
      email: normalizedEmail,
      userId: user.id,
      tenantId: null,
      companyId: null,
      invitedTenantRole: null,
      invitedCompanyRole: null,
      expiresAt: new Date(now.getTime() + PASSWORD_RESET_TTL_MS),
      usedAt: null,
      revokedAt: null,
      createdAt: now,
    };
    await this.store.createOneTimeToken(tokenRecord);

    const memberships = await this.store.listUserActiveTenantMemberships(user.id);
    if (memberships[0]) {
      await this.audit.record({
        tenantId: memberships[0].tenantId,
        actorUserId: user.id,
        action: 'auth.password_reset.requested',
        resourceType: 'one_time_token',
        resourceId: tokenRecord.id,
        outcome: 'success',
        correlationId: meta.correlationId,
        sourceIpHash: ipHash,
        userAgentHash: this.hashMeta(meta.userAgent),
      });
    }

    // Üretimde SMTP üzerinden iletilir; API yanıtında dışa dönülmez.
    return { accepted: true, issuedTokenForTesting: plainToken };
  }

  async confirmPasswordReset(
    input: { token: string; newPassword: string },
    meta: RequestMeta,
  ): Promise<void> {
    const policy = this.crypto.validatePasswordPolicy(input.newPassword);
    if (!policy.valid) {
      throw new BadRequestException({
        code: 'WEAK_PASSWORD',
        message: policy.reason ?? 'Parola politikasına uymuyor.',
      });
    }

    const tokenHash = this.crypto.sha256Hex(input.token ?? '');
    const record = await this.store.findOneTimeTokenByHash(tokenHash);
    const now = this.now();

    if (
      !record ||
      record.purpose !== 'PASSWORD_RESET' ||
      record.usedAt !== null ||
      record.revokedAt !== null ||
      record.expiresAt.getTime() <= now.getTime() ||
      !record.userId
    ) {
      throw new BadRequestException({
        code: 'INVALID_OR_EXPIRED_TOKEN',
        message: 'Sıfırlama bağlantısı geçersiz veya süresi dolmuş.',
      });
    }

    const newHash = await this.crypto.hash(input.newPassword);
    await this.store.markOneTimeTokenUsed(record.id, now);
    await this.store.updateUser(record.userId, {
      passwordHash: newHash,
      failedLoginCount: 0,
      lockedUntil: null,
      updatedAt: now,
    });
    const revokedSessions = await this.store.revokeAllSessionsForUser(record.userId, now);

    const memberships = await this.store.listUserActiveTenantMemberships(record.userId);
    if (memberships[0]) {
      await this.audit.record({
        tenantId: memberships[0].tenantId,
        actorUserId: record.userId,
        action: 'auth.password_reset.completed',
        resourceType: 'user',
        resourceId: record.userId,
        outcome: 'success',
        correlationId: meta.correlationId,
        sourceIpHash: this.hashMeta(meta.sourceIp),
        userAgentHash: this.hashMeta(meta.userAgent),
        metadata: { revokedSessions },
      });
    }
  }

  async createInvite(
    ctx: AuthenticatedContext,
    input: {
      email: string;
      tenantRole: TenantRole;
      companyId?: string;
      companyRole?: CompanyRole;
    },
    meta: RequestMeta,
  ): Promise<{ inviteId: string; expiresAt: string; inviteToken: string }> {
    const normalizedEmail = (input.email ?? '').trim().toLowerCase();
    if (!normalizedEmail || !normalizedEmail.includes('@')) {
      throw new BadRequestException({
        code: 'INVALID_EMAIL',
        message: 'Geçerli bir e-posta adresi girin.',
      });
    }

    const ipHash = this.hashMeta(meta.sourceIp);
    const emailHash = this.crypto.sha256Hex(normalizedEmail);
    this.assertNotRateLimited(
      this.rateLimit.consume(`invite:ip:${ipHash}`, AUTH_RATE_LIMITS.recoveryIp),
      'RATE_LIMIT_EXCEEDED',
      'Çok fazla davet isteği.',
    );
    this.assertNotRateLimited(
      this.rateLimit.consume(`invite:email:${emailHash}`, AUTH_RATE_LIMITS.recoveryEmail),
      'RATE_LIMIT_EXCEEDED',
      'Bu adres için çok fazla davet isteği oluşturuldu.',
    );

    if (input.companyId) {
      const company = await this.store.findCompanyInTenant(ctx.tenantId, input.companyId);
      if (!company) {
        throw new ForbiddenException({
          code: 'COMPANY_OUT_OF_TENANT_SCOPE',
          message: 'Seçilen firma bu ofis kapsamı dışında.',
        });
      }
      if (!input.companyRole) {
        throw new BadRequestException({
          code: 'COMPANY_ROLE_REQUIRED',
          message: 'Firma atamasında firma rolü zorunludur.',
        });
      }
    }

    const now = this.now();
    await this.store.revokeOpenTokens(normalizedEmail, 'TENANT_INVITE', now, ctx.tenantId);

    const inviteToken = this.crypto.generateOpaqueToken(32);
    const tokenRecord: OneTimeTokenRecord = {
      id: randomUUID(),
      tokenHash: this.crypto.sha256Hex(inviteToken),
      purpose: 'TENANT_INVITE',
      email: normalizedEmail,
      userId: null,
      tenantId: ctx.tenantId,
      companyId: input.companyId ?? null,
      invitedTenantRole: input.tenantRole,
      invitedCompanyRole: input.companyRole ?? null,
      expiresAt: new Date(now.getTime() + INVITE_TOKEN_TTL_MS),
      usedAt: null,
      revokedAt: null,
      createdAt: now,
    };
    await this.store.createOneTimeToken(tokenRecord);

    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId: input.companyId ?? null,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'tenant.invite.created',
      resourceType: 'one_time_token',
      resourceId: tokenRecord.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: ipHash,
      userAgentHash: this.hashMeta(meta.userAgent),
      metadata: {
        invitedTenantRole: input.tenantRole,
        invitedCompanyRole: input.companyRole ?? null,
      },
    });

    return {
      inviteId: tokenRecord.id,
      expiresAt: tokenRecord.expiresAt.toISOString(),
      inviteToken,
    };
  }

  async acceptInvite(
    input: { token: string; fullName: string; password: string },
    meta: RequestMeta,
  ): Promise<{ userId: string; tenantId: string; tenantRole: TenantRole }> {
    const policy = this.crypto.validatePasswordPolicy(input.password);
    if (!policy.valid) {
      throw new BadRequestException({
        code: 'WEAK_PASSWORD',
        message: policy.reason ?? 'Parola politikasına uymuyor.',
      });
    }

    const tokenHash = this.crypto.sha256Hex(input.token ?? '');
    const record = await this.store.findOneTimeTokenByHash(tokenHash);
    const now = this.now();

    if (
      !record ||
      record.purpose !== 'TENANT_INVITE' ||
      record.usedAt !== null ||
      record.revokedAt !== null ||
      record.expiresAt.getTime() <= now.getTime() ||
      !record.tenantId ||
      !record.invitedTenantRole
    ) {
      throw new BadRequestException({
        code: 'INVALID_OR_EXPIRED_INVITE',
        message: 'Davet bağlantısı geçersiz veya süresi dolmuş.',
      });
    }

    const passwordHash = await this.crypto.hash(input.password);
    let user = await this.store.findUserByEmail(record.email);
    if (!user) {
      user = await this.store.createUser({
        id: randomUUID(),
        email: record.email,
        fullName: (input.fullName ?? '').trim() || 'Yeni Kullanıcı',
        passwordHash,
        status: 'ACTIVE',
        mfaEnabled: false,
        mfaSecretEncrypted: null,
        mfaKeyVersion: 1,
        mfaRecoveryCodeHashes: [],
        processingRestricted: false,
        failedLoginCount: 0,
        lockedUntil: null,
        anonymizedAt: null,
        createdAt: now,
        updatedAt: now,
      });
    } else {
      await this.store.updateUser(user.id, {
        fullName: (input.fullName ?? '').trim() || user.fullName,
        passwordHash,
        status: 'ACTIVE',
        updatedAt: now,
      });
    }

    await this.store.upsertTenantMembership({
      id: randomUUID(),
      tenantId: record.tenantId,
      userId: user.id,
      role: record.invitedTenantRole,
      status: 'ACTIVE',
      createdAt: now,
      updatedAt: now,
    });

    if (record.companyId && record.invitedCompanyRole) {
      await this.store.upsertCompanyMembership({
        id: randomUUID(),
        tenantId: record.tenantId,
        companyId: record.companyId,
        userId: user.id,
        role: record.invitedCompanyRole,
        maxApprovalAmount: null,
        canExportApproved: false,
        status: 'ACTIVE',
        createdAt: now,
        updatedAt: now,
      });
    }

    await this.store.markOneTimeTokenUsed(record.id, now);

    await this.audit.record({
      tenantId: record.tenantId,
      companyId: record.companyId,
      actorUserId: user.id,
      actorRole: record.invitedTenantRole,
      action: 'tenant.invite.accepted',
      resourceType: 'tenant_membership',
      resourceId: user.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.hashMeta(meta.sourceIp),
      userAgentHash: this.hashMeta(meta.userAgent),
      metadata: {
        invitedTenantRole: record.invitedTenantRole,
        invitedCompanyRole: record.invitedCompanyRole,
      },
    });

    return {
      userId: user.id,
      tenantId: record.tenantId,
      tenantRole: record.invitedTenantRole,
    };
  }
}
