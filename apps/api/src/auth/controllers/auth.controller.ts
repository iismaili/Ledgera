import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import {
  AllowMfaPending,
  AuthorizationGuard,
  CsrfOriginGuard,
  RequireStepUp,
  SessionAuthGuard,
  type AuthenticatedRequest,
} from '../auth.guards.js';
import { AuthService, type RequestMeta } from '../auth.service.js';
import { AUTH_CONFIG_TOKEN, type AuthRuntimeConfig } from '../auth.types.js';
import { buildClearSessionCookieHeader, buildSessionCookieHeader } from '../cookie.util.js';

function extractRequestMeta(req: AuthenticatedRequest): RequestMeta {
  return {
    correlationId: req.correlationId ?? 'unknown',
    sourceIp: req.ip ?? req.socket?.remoteAddress ?? '127.0.0.1',
    userAgent: req.header('user-agent') ?? 'unknown',
  };
}

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    @Inject(AUTH_CONFIG_TOKEN) private readonly config: AuthRuntimeConfig,
  ) {}

  private setSessionCookie(res: Response, sessionToken: string): void {
    res.setHeader(
      'Set-Cookie',
      buildSessionCookieHeader(sessionToken, {
        secureCookies: this.config.secureCookies,
        sameSite: 'Lax',
        maxAgeSeconds: this.config.absoluteTtlSeconds,
      }),
    );
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @UseGuards(CsrfOriginGuard)
  @ApiOperation({ summary: 'Kimlik doğrulama ve sunucu taraflı oturum başlatma' })
  async login(
    @Body() body: { email: string; password: string; tenantSlug?: string },
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.authService.login(body ?? {}, extractRequestMeta(req));
    this.setSessionCookie(res, result.sessionToken);
    return {
      sessionId: result.sessionId,
      userId: result.userId,
      tenantId: result.tenantId,
      tenantRole: result.tenantRole,
      activeCompanyId: result.activeCompanyId,
      mfaRequired: result.mfaRequired,
      mfaEnrollmentRequired: result.mfaEnrollmentRequired,
      csrfToken: result.csrfToken,
    };
  }

  @Get('me')
  @AllowMfaPending()
  @UseGuards(SessionAuthGuard)
  @ApiOperation({ summary: 'Aktif oturum, tenant ve firma yetki bağlamını döner' })
  getMe(@Req() req: AuthenticatedRequest) {
    const auth = req.auth!;
    return {
      sessionId: auth.sessionId,
      userId: auth.userId,
      tenantId: auth.tenantId,
      tenantRole: auth.tenantRole,
      activeCompanyId: auth.activeCompanyId,
      mfaEnabled: auth.mfaEnabled,
      mfaPending: auth.mfaPending,
      stepUpFresh: this.authService.isStepUpFresh(auth),
      companies: auth.companyMemberships.map((m) => ({
        companyId: m.companyId,
        role: m.role,
        maxApprovalAmount: m.maxApprovalAmount,
        canExportApproved: m.canExportApproved,
      })),
    };
  }

  @Get('sessions')
  @UseGuards(SessionAuthGuard)
  @ApiOperation({ summary: 'Kullanıcının aktif oturumlarını listeler' })
  async listSessions(@Req() req: AuthenticatedRequest) {
    return {
      sessions: await this.authService.listSessions(req.auth!),
    };
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @AllowMfaPending()
  @UseGuards(SessionAuthGuard, CsrfOriginGuard)
  @ApiOperation({ summary: 'Aktif oturumu sunucuda anında iptal eder ve çerezi temizler' })
  async logout(@Req() req: AuthenticatedRequest, @Res({ passthrough: true }) res: Response) {
    await this.authService.logout(req.auth!, extractRequestMeta(req));
    res.setHeader('Set-Cookie', buildClearSessionCookieHeader(this.config.secureCookies));
    return { loggedOut: true };
  }

  @Post('logout-all')
  @HttpCode(HttpStatus.OK)
  @UseGuards(SessionAuthGuard, CsrfOriginGuard)
  @ApiOperation({ summary: 'Kullanıcının tüm cihazlardaki oturumlarını iptal eder' })
  async logoutAll(@Req() req: AuthenticatedRequest, @Res({ passthrough: true }) res: Response) {
    const result = await this.authService.logoutAll(req.auth!, extractRequestMeta(req));
    res.setHeader('Set-Cookie', buildClearSessionCookieHeader(this.config.secureCookies));
    return { loggedOutAll: true, revokedCount: result.revokedCount };
  }

  @Post('switch-company')
  @HttpCode(HttpStatus.OK)
  @UseGuards(SessionAuthGuard, CsrfOriginGuard)
  @ApiOperation({ summary: 'Üyelik doğrulamalı aktif firma bağlamı değişimi' })
  async switchCompany(@Body() body: { companyId: string }, @Req() req: AuthenticatedRequest) {
    return this.authService.switchActiveCompany(
      req.auth!,
      body?.companyId ?? '',
      extractRequestMeta(req),
    );
  }

  @Post('mfa/setup')
  @HttpCode(HttpStatus.OK)
  @AllowMfaPending()
  @UseGuards(SessionAuthGuard, CsrfOriginGuard)
  @ApiOperation({ summary: 'TOTP MFA kurulumunu başlatır ve tek seferlik kurtarma kodları üretir' })
  async setupMfa(@Req() req: AuthenticatedRequest) {
    return this.authService.setupMfa(req.auth!, extractRequestMeta(req));
  }

  @Post('mfa/verify')
  @HttpCode(HttpStatus.OK)
  @AllowMfaPending()
  @UseGuards(SessionAuthGuard, CsrfOriginGuard)
  @ApiOperation({
    summary: 'TOTP veya kurtarma koduyla MFA doğrular ve oturumu döndürür (rotation)',
  })
  async verifyMfa(
    @Body() body: { code?: string; recoveryCode?: string },
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const rotated = await this.authService.verifyMfa(
      req.auth!,
      body ?? {},
      extractRequestMeta(req),
    );
    this.setSessionCookie(res, rotated.sessionToken);
    return {
      mfaVerified: true,
      sessionId: rotated.sessionId,
      csrfToken: rotated.csrfToken,
    };
  }

  @Post('mfa/disable')
  @HttpCode(HttpStatus.OK)
  @RequireStepUp()
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Step-up doğrulama ile MFA devre dışı bırakma' })
  async disableMfa(@Req() req: AuthenticatedRequest) {
    await this.authService.disableMfa(req.auth!, extractRequestMeta(req));
    return { mfaEnabled: false };
  }

  @Post('step-up')
  @HttpCode(HttpStatus.OK)
  @UseGuards(SessionAuthGuard, CsrfOriginGuard)
  @ApiOperation({ summary: 'Kritik eylemler için 15 dakikalık step-up yeniden doğrulama' })
  async verifyStepUp(
    @Body() body: { password?: string; totpCode?: string; recoveryCode?: string },
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const rotated = await this.authService.verifyStepUp(
      req.auth!,
      body ?? {},
      extractRequestMeta(req),
    );
    this.setSessionCookie(res, rotated.sessionToken);
    return {
      stepUpVerified: true,
      sessionId: rotated.sessionId,
      csrfToken: rotated.csrfToken,
    };
  }

  @Post('password-reset/request')
  @HttpCode(HttpStatus.OK)
  @UseGuards(CsrfOriginGuard)
  @ApiOperation({
    summary: 'Anti-enumeration parola sıfırlama talebi (15 dk tek kullanımlık token)',
  })
  async requestPasswordReset(@Body() body: { email: string }, @Req() req: AuthenticatedRequest) {
    await this.authService.requestPasswordReset(body?.email ?? '', extractRequestMeta(req));
    return {
      accepted: true,
      message: 'Eğer hesap mevcutsa parola sıfırlama yönergesi iletildi.',
    };
  }

  @Post('password-reset/confirm')
  @HttpCode(HttpStatus.OK)
  @UseGuards(CsrfOriginGuard)
  @ApiOperation({ summary: 'Tek kullanımlık token ile parola sıfırlama ve tüm oturumları iptal' })
  async confirmPasswordReset(
    @Body() body: { token: string; newPassword: string },
    @Req() req: AuthenticatedRequest,
  ) {
    await this.authService.confirmPasswordReset(
      { token: body?.token ?? '', newPassword: body?.newPassword ?? '' },
      extractRequestMeta(req),
    );
    return { passwordReset: true };
  }

  @Post('invites/accept')
  @HttpCode(HttpStatus.OK)
  @UseGuards(CsrfOriginGuard)
  @ApiOperation({ summary: '48 saatlik tek kullanımlık davet tokenı ile hesap ve üyelik kabulü' })
  async acceptInvite(
    @Body() body: { token: string; fullName: string; password: string },
    @Req() req: AuthenticatedRequest,
  ) {
    return this.authService.acceptInvite(
      {
        token: body?.token ?? '',
        fullName: body?.fullName ?? '',
        password: body?.password ?? '',
      },
      extractRequestMeta(req),
    );
  }
}
