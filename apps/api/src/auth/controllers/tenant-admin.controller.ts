import {
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { CompanyRole, TenantRole } from '@ledgera/contracts';
import {
  AuthorizationGuard,
  CsrfOriginGuard,
  RequireCompanyParam,
  RequirePermission,
  RequireStepUp,
  SessionAuthGuard,
  type AuthenticatedRequest,
} from '../auth.guards.js';
import { AuthService, type RequestMeta } from '../auth.service.js';
import { AUTH_CONFIG_TOKEN, type AuthRuntimeConfig } from '../auth.types.js';
import { QuotaService } from '../quota.service.js';
import { TenantAdminService } from '../tenant-admin.service.js';

function extractRequestMeta(req: AuthenticatedRequest): RequestMeta {
  return {
    correlationId: req.correlationId ?? 'unknown',
    sourceIp: req.ip ?? req.socket?.remoteAddress ?? '127.0.0.1',
    userAgent: req.header('user-agent') ?? 'unknown',
  };
}

@ApiTags('tenant-admin')
@Controller('tenant')
export class TenantAdminController {
  constructor(
    private readonly tenantAdmin: TenantAdminService,
    private readonly authService: AuthService,
    private readonly quotaService: QuotaService,
    @Inject(AUTH_CONFIG_TOKEN) private readonly config: AuthRuntimeConfig,
  ) {}

  @Get('members')
  @RequirePermission('tenant:members:manage')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Aktif ofis (tenant) üyelerini ve firma rollerini listeler' })
  async listMembers(@Req() req: AuthenticatedRequest) {
    return {
      members: await this.tenantAdmin.listTenantMembers(req.auth!),
    };
  }

  @Post('invites')
  @RequirePermission('tenant:members:manage')
  @RequireStepUp()
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Step-up MFA ile ofise/firmaya kullanıcı davet tokenı üretir' })
  async createInvite(
    @Body()
    body: {
      email: string;
      tenantRole: TenantRole;
      companyId?: string;
      companyRole?: CompanyRole;
    },
    @Req() req: AuthenticatedRequest,
  ) {
    const invite = await this.authService.createInvite(req.auth!, body, extractRequestMeta(req));
    return {
      inviteId: invite.inviteId,
      expiresAt: invite.expiresAt,
      ...(this.config.exposeInviteTokenInResponse ? { inviteToken: invite.inviteToken } : {}),
    };
  }

  @Patch('members/:userId/role')
  @RequirePermission('tenant:members:manage')
  @RequireStepUp()
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Step-up MFA ile tenant üyesi rolünü günceller' })
  async updateMemberRole(
    @Param('userId') userId: string,
    @Body() body: { role: TenantRole },
    @Req() req: AuthenticatedRequest,
  ) {
    return this.tenantAdmin.updateTenantMemberRole(
      req.auth!,
      userId,
      body.role,
      extractRequestMeta(req),
    );
  }

  @Delete('members/:userId')
  @RequirePermission('tenant:members:manage')
  @RequireStepUp()
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Step-up MFA ile tenant üyesinin erişimini ve oturumlarını iptal eder' })
  async revokeMember(@Param('userId') userId: string, @Req() req: AuthenticatedRequest) {
    return this.tenantAdmin.revokeTenantMember(req.auth!, userId, extractRequestMeta(req));
  }

  @Post('companies/:companyId/memberships')
  @RequirePermission('tenant:members:manage')
  @RequireStepUp()
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Step-up MFA ile kullanıcıya firma rolü ve onay eşiği atar' })
  async assignCompanyMembership(
    @Param('companyId') companyId: string,
    @Body()
    body: {
      userId: string;
      role: CompanyRole;
      maxApprovalAmount?: string | null;
      canExportApproved?: boolean;
    },
    @Req() req: AuthenticatedRequest,
  ) {
    return this.tenantAdmin.assignCompanyMembership(
      req.auth!,
      {
        companyId,
        userId: body.userId,
        role: body.role,
        maxApprovalAmount: body.maxApprovalAmount,
        canExportApproved: body.canExportApproved,
      },
      extractRequestMeta(req),
    );
  }

  @Delete('companies/:companyId/memberships/:userId')
  @RequirePermission('tenant:members:manage')
  @RequireStepUp()
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Step-up MFA ile kullanıcının firma üyeliğini iptal eder' })
  async revokeCompanyMembership(
    @Param('companyId') companyId: string,
    @Param('userId') userId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.tenantAdmin.revokeCompanyMembership(
      req.auth!,
      companyId,
      userId,
      extractRequestMeta(req),
    );
  }

  @Get('quotas')
  @RequirePermission('tenant:quota:read')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Tenant ve firma bazlı AI/OCR kota ve harcama durumunu döner' })
  async getQuotaSnapshot(@Req() req: AuthenticatedRequest) {
    return this.quotaService.getTenantQuotaSnapshot(req.auth!);
  }

  @Patch('quotas')
  @RequirePermission('tenant:quota:manage')
  @RequireStepUp()
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Step-up MFA ile tenant AI/OCR kota ve plan limitlerini günceller' })
  async updateQuotaPolicy(
    @Body()
    body: {
      planCode?: string;
      monthlyAiDocQuota?: number;
      dailyAiHardBudgetUsd?: string;
      externalAiEnabled?: boolean;
    },
    @Req() req: AuthenticatedRequest,
  ) {
    return this.quotaService.updateTenantQuotaPolicy(
      req.auth!,
      body ?? {},
      extractRequestMeta(req),
    );
  }

  @Get('audit-logs')
  @RequirePermission('audit:read:tenant')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Tenant genelindeki append-only denetim kayıtlarını listeler' })
  async listTenantAuditLogs(@Req() req: AuthenticatedRequest) {
    return {
      logs: await this.tenantAdmin.listAuditLogs(req.auth!),
    };
  }

  @Get('companies/:companyId/audit-logs')
  @RequireCompanyParam('companyId')
  @RequirePermission('audit:read:company')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Yetkili firma kapsamındaki denetim kayıtlarını listeler (APPROVER)' })
  async listCompanyAuditLogs(
    @Param('companyId') companyId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return {
      logs: await this.tenantAdmin.listAuditLogs(req.auth!, companyId),
    };
  }
}
