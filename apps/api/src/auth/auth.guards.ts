import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { CSRF_HEADER_NAME, type Permission } from '@ledgera/contracts';
import type { CorrelatedRequest } from '../common/correlation-id.middleware.js';
import { AuditService } from '../audit/audit.service.js';
import { AuthService } from './auth.service.js';
import {
  AUDIT_SERVICE_TOKEN,
  AUTH_CONFIG_TOKEN,
  CRYPTO_SERVICE_TOKEN,
  type AuthRuntimeConfig,
  type AuthenticatedContext,
  type CompanyMembershipRecord,
} from './auth.types.js';
import { getSessionCookieName, parseCookieHeader } from './cookie.util.js';
import { CryptoService } from './crypto.service.js';
import { evaluatePermission } from './rbac.policy.js';

export const ALLOW_MFA_PENDING_KEY = 'auth:allow_mfa_pending';
export const REQUIRE_PERMISSION_KEY = 'auth:require_permission';
export const REQUIRE_STEP_UP_KEY = 'auth:require_step_up';
export const REQUIRE_COMPANY_PARAM_KEY = 'auth:require_company_param';

export const AllowMfaPending = () => SetMetadata(ALLOW_MFA_PENDING_KEY, true);
export const RequirePermission = (permission: Permission) =>
  SetMetadata(REQUIRE_PERMISSION_KEY, permission);
export const RequireStepUp = () => SetMetadata(REQUIRE_STEP_UP_KEY, true);
export const RequireCompanyParam = (paramName = 'companyId') =>
  SetMetadata(REQUIRE_COMPANY_PARAM_KEY, paramName);

export interface AuthenticatedRequest extends CorrelatedRequest {
  auth?: AuthenticatedContext;
  activeCompanyMembership?: CompanyMembershipRecord;
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function extractRequestOrigin(req: CorrelatedRequest): string | null {
  const origin = req.header('origin');
  if (origin) {
    return origin.trim();
  }
  const referer = req.header('referer');
  if (referer) {
    try {
      return new URL(referer).origin;
    } catch {
      return 'INVALID_REFERER';
    }
  }
  return null;
}

/**
 * Tüm durum değiştiren isteklerde Origin/Referer allowlist doğrulaması (FAZ-02 Bölüm 1.5).
 * Oturum açılmış isteklerde ayrıca oturuma bağlı `X-CSRF-Token` zorunludur.
 */
@Injectable()
export class CsrfOriginGuard implements CanActivate {
  constructor(
    @Inject(AuthService) private readonly authService: AuthService,
    @Inject(AUTH_CONFIG_TOKEN) private readonly config: AuthRuntimeConfig,
    @Inject(AUDIT_SERVICE_TOKEN) private readonly audit: AuditService,
    @Inject(CRYPTO_SERVICE_TOKEN) private readonly crypto: CryptoService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    if (!MUTATING_METHODS.has(req.method.toUpperCase())) {
      return true;
    }

    const requestOrigin = extractRequestOrigin(req);
    if (requestOrigin !== null && !this.config.allowedOrigins.includes(requestOrigin)) {
      if (req.auth) {
        await this.audit.record({
          tenantId: req.auth.tenantId,
          actorUserId: req.auth.userId,
          actorRole: req.auth.tenantRole,
          action: 'security.origin.denied',
          resourceType: 'http_request',
          resourceId: req.path,
          outcome: 'denied',
          reasonCode: 'INVALID_ORIGIN',
          correlationId: req.correlationId ?? 'unknown',
          sourceIpHash: this.crypto.sha256Hex(req.ip ?? 'unknown'),
          userAgentHash: this.crypto.sha256Hex(req.header('user-agent') ?? 'unknown'),
        });
      }
      throw new ForbiddenException({
        code: 'INVALID_ORIGIN',
        message: 'İstek kaynağı izin listesinde değil.',
      });
    }

    const contentLength = Number(req.header('content-length') ?? '0');
    if (contentLength > 0) {
      const contentType = (req.header('content-type') ?? '').toLowerCase();
      if (!contentType.startsWith('application/json')) {
        throw new ForbiddenException({
          code: 'UNSUPPORTED_CONTENT_TYPE',
          message: 'JSON API uçları yalnızca application/json içerik tipini kabul eder.',
        });
      }
    }

    if (req.auth) {
      const csrfHeader = req.header(CSRF_HEADER_NAME);
      if (!this.authService.verifyCsrfToken(req.auth, csrfHeader)) {
        await this.audit.record({
          tenantId: req.auth.tenantId,
          actorUserId: req.auth.userId,
          actorRole: req.auth.tenantRole,
          action: 'security.csrf.denied',
          resourceType: 'http_request',
          resourceId: req.path,
          outcome: 'denied',
          reasonCode: 'INVALID_CSRF_TOKEN',
          correlationId: req.correlationId ?? 'unknown',
          sourceIpHash: this.crypto.sha256Hex(req.ip ?? 'unknown'),
          userAgentHash: this.crypto.sha256Hex(req.header('user-agent') ?? 'unknown'),
        });
        throw new ForbiddenException({
          code: 'INVALID_CSRF_TOKEN',
          message: 'Geçerli X-CSRF-Token başlığı gereklidir.',
        });
      }
    }

    return true;
  }
}

/**
 * Sunucu taraflı oturum çözümleme ve tenant bağlamı kurma guard'ı.
 * İstemcinin gönderdiği `x-tenant-id` başlığına veya gövde `tenantId` alanına asla güvenmez.
 */
@Injectable()
export class SessionAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(AuthService) private readonly authService: AuthService,
    @Inject(AUTH_CONFIG_TOKEN) private readonly config: AuthRuntimeConfig,
    @Inject(AUDIT_SERVICE_TOKEN) private readonly audit: AuditService,
    @Inject(CRYPTO_SERVICE_TOKEN) private readonly crypto: CryptoService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const cookies = parseCookieHeader(req.header('cookie'));
    const expectedCookieName = getSessionCookieName(this.config.secureCookies);
    const rawToken = cookies[expectedCookieName];

    if (!rawToken) {
      throw new UnauthorizedException({
        code: 'UNAUTHENTICATED',
        message: 'Oturum açmanız gerekiyor.',
      });
    }

    const auth = await this.authService.resolveSession(rawToken);
    if (!auth) {
      throw new UnauthorizedException({
        code: 'SESSION_INVALID_OR_EXPIRED',
        message: 'Oturum geçersiz veya süresi dolmuş.',
      });
    }

    // İstemcinin farklı bir tenant ID enjekte etme girişimini açıkça yakala ve reddet
    const spoofedHeaderTenant = req.header('x-tenant-id')?.trim();
    if (spoofedHeaderTenant && spoofedHeaderTenant !== auth.tenantId) {
      await this.audit.record({
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        actorRole: auth.tenantRole,
        action: 'security.tenant_spoof.denied',
        resourceType: 'http_request',
        resourceId: req.path,
        outcome: 'denied',
        reasonCode: 'TENANT_CONTEXT_MISMATCH',
        correlationId: req.correlationId ?? 'unknown',
        sourceIpHash: this.crypto.sha256Hex(req.ip ?? 'unknown'),
        userAgentHash: this.crypto.sha256Hex(req.header('user-agent') ?? 'unknown'),
      });
      throw new ForbiddenException({
        code: 'TENANT_CONTEXT_MISMATCH',
        message: 'İstemci kaynaklı tenant bağlamı reddedildi.',
      });
    }

    req.auth = auth;

    const allowMfaPending = this.reflector.getAllAndOverride<boolean>(ALLOW_MFA_PENDING_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (auth.mfaPending && !allowMfaPending) {
      throw new ForbiddenException({
        code: 'MFA_REQUIRED',
        message: 'Devam etmek için çok faktörlü doğrulamayı tamamlayın.',
      });
    }

    return true;
  }
}

/**
 * Rol-yetki matrisi, firma üyeliği kapsamı ve step-up MFA zorlayıcı guard (deny-by-default).
 */
@Injectable()
export class AuthorizationGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(AuthService) private readonly authService: AuthService,
    @Inject(AUDIT_SERVICE_TOKEN) private readonly audit: AuditService,
    @Inject(CRYPTO_SERVICE_TOKEN) private readonly crypto: CryptoService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const auth = req.auth;
    if (!auth) {
      throw new UnauthorizedException({
        code: 'UNAUTHENTICATED',
        message: 'Oturum açmanız gerekiyor.',
      });
    }

    const requireStepUp = this.reflector.getAllAndOverride<boolean>(REQUIRE_STEP_UP_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (requireStepUp && !this.authService.isStepUpFresh(auth)) {
      await this.audit.record({
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        actorRole: auth.tenantRole,
        action: 'security.step_up.denied',
        resourceType: 'http_request',
        resourceId: req.path,
        outcome: 'denied',
        reasonCode: 'STEP_UP_REQUIRED',
        correlationId: req.correlationId ?? 'unknown',
        sourceIpHash: this.crypto.sha256Hex(req.ip ?? 'unknown'),
        userAgentHash: this.crypto.sha256Hex(req.header('user-agent') ?? 'unknown'),
      });
      throw new ForbiddenException({
        code: 'STEP_UP_REQUIRED',
        message: 'Bu kritik işlem için son 15 dakika içinde yeniden doğrulama gereklidir.',
      });
    }

    const companyParamName = this.reflector.getAllAndOverride<string | undefined>(
      REQUIRE_COMPANY_PARAM_KEY,
      [context.getHandler(), context.getClass()],
    );
    let companyMembership: CompanyMembershipRecord | null = null;
    if (companyParamName) {
      const targetCompanyId = req.params?.[companyParamName];
      if (!targetCompanyId) {
        throw new ForbiddenException({
          code: 'COMPANY_SCOPE_REQUIRED',
          message: 'Firma bağlamı belirtilmelidir.',
        });
      }
      companyMembership =
        auth.companyMemberships.find(
          (m) => m.companyId === targetCompanyId && m.status === 'ACTIVE',
        ) ?? null;
      if (companyMembership) {
        req.activeCompanyMembership = companyMembership;
      }
    }

    const requiredPermission = this.reflector.getAllAndOverride<Permission | undefined>(
      REQUIRE_PERMISSION_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (requiredPermission) {
      const decision = evaluatePermission({
        tenantRole: auth.tenantRole,
        companyMembership,
        permission: requiredPermission,
      });

      if (!decision.allowed) {
        await this.audit.record({
          tenantId: auth.tenantId,
          companyId: companyMembership?.companyId ?? null,
          actorUserId: auth.userId,
          actorRole: companyMembership?.role ?? auth.tenantRole,
          action: 'security.permission.denied',
          resourceType: 'permission',
          resourceId: requiredPermission,
          outcome: 'denied',
          reasonCode: decision.reasonCode ?? 'FORBIDDEN',
          correlationId: req.correlationId ?? 'unknown',
          sourceIpHash: this.crypto.sha256Hex(req.ip ?? 'unknown'),
          userAgentHash: this.crypto.sha256Hex(req.header('user-agent') ?? 'unknown'),
        });
        throw new ForbiddenException({
          code: decision.reasonCode ?? 'FORBIDDEN',
          message: 'Bu işlem için yetkiniz bulunmuyor.',
        });
      }
    }

    return true;
  }
}
