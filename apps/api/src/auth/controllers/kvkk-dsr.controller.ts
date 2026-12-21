import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  AuthorizationGuard,
  CsrfOriginGuard,
  RequirePermission,
  RequireStepUp,
  SessionAuthGuard,
  type AuthenticatedRequest,
} from '../auth.guards.js';
import type { RequestMeta } from '../auth.service.js';
import { KvkkDsrService } from '../kvkk-dsr.service.js';

function extractRequestMeta(req: AuthenticatedRequest): RequestMeta {
  return {
    correlationId: req.correlationId ?? 'unknown',
    sourceIp: req.ip ?? req.socket?.remoteAddress ?? '127.0.0.1',
    userAgent: req.header('user-agent') ?? 'unknown',
  };
}

@ApiTags('kvkk-dsr')
@Controller('kvkk/dsr')
export class KvkkDsrController {
  constructor(private readonly kvkkService: KvkkDsrService) {}

  @Get()
  @RequirePermission('kvkk:dsr:manage')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Aktif ofis (tenant) KVKK m.11 başvuru kayıtlarını listeler' })
  async listRequests(@Req() req: AuthenticatedRequest) {
    return {
      requests: await this.kvkkService.listDsrRequests(req.auth!),
    };
  }

  @Post('export')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('kvkk:dsr:manage')
  @RequireStepUp()
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Step-up MFA ve audit iziyle KVKK m.11 ilgili kişi veri dışa aktarımı' })
  async exportSubjectData(
    @Body() body: { subjectEmail: string; companyId?: string },
    @Req() req: AuthenticatedRequest,
  ) {
    return this.kvkkService.exportDataSubjectPackage(req.auth!, body, extractRequestMeta(req));
  }

  @Post('erasure')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('kvkk:dsr:manage')
  @RequireStepUp()
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Step-up MFA ve audit iziyle KVKK m.11 silme/anonimleştirme (VUK/TTK legalHold korumalı)',
  })
  async eraseSubjectData(
    @Body() body: { subjectEmail: string; companyId?: string; legalBasisNote?: string },
    @Req() req: AuthenticatedRequest,
  ) {
    return this.kvkkService.eraseOrAnonymizeSubject(req.auth!, body, extractRequestMeta(req));
  }

  @Post('restrict')
  @HttpCode(HttpStatus.OK)
  @RequirePermission('kvkk:dsr:manage')
  @RequireStepUp()
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Step-up MFA ve audit iziyle KVKK m.11 işleme kısıtlama bayrağı' })
  async restrictProcessing(
    @Body() body: { subjectEmail?: string; companyId?: string; restricted: boolean; note?: string },
    @Req() req: AuthenticatedRequest,
  ) {
    return this.kvkkService.restrictProcessing(req.auth!, body, extractRequestMeta(req));
  }
}
