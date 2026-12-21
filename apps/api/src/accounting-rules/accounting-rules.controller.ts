import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  AuthorizationGuard,
  CsrfOriginGuard,
  RequireCompanyParam,
  RequirePermission,
  SessionAuthGuard,
  type AuthenticatedRequest,
} from '../auth/auth.guards.js';
import type { RequestMeta } from '../auth/auth.service.js';
import { AccountingRulesService } from './accounting-rules.service.js';

function extractRequestMeta(req: AuthenticatedRequest): RequestMeta {
  return {
    correlationId: req.correlationId ?? 'unknown',
    sourceIp: req.ip ?? req.socket?.remoteAddress ?? '127.0.0.1',
    userAgent: req.header('user-agent') ?? 'unknown',
  };
}

@ApiTags('accounting-rules')
@Controller()
export class AccountingRulesController {
  constructor(private readonly service: AccountingRulesService) {}

  @Get('accounting-rules/tdhp-defaults')
  @UseGuards(SessionAuthGuard)
  @ApiOperation({
    summary: 'Salt okunur Tekdüzen Hesap Planı (TDHP) başlangıç şablonunu döner',
  })
  getTdhpDefaults() {
    return this.service.getTdhpDefaultsCatalog();
  }

  @Get('accounting-rules/scenario-catalog')
  @UseGuards(SessionAuthGuard)
  @ApiOperation({
    summary: 'Muhasebe uzmanı (SMMM) onay ve regression senaryo kataloğunu döner',
  })
  getScenarioCatalog() {
    return this.service.getScenarioCatalog();
  }

  // --- Hesap Planı ---

  @Get('companies/:companyId/chart-of-accounts')
  @RequireCompanyParam('companyId')
  @RequirePermission('company:read')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Firma hesap planını ve TDHP varsayılanlarıyla özelleştirme fark özetini döner',
  })
  listChartOfAccounts(@Param('companyId') companyId: string, @Req() req: AuthenticatedRequest) {
    return this.service.listChartOfAccounts(req.auth!, companyId);
  }

  @Post('companies/:companyId/chart-of-accounts/seed-tdhp')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @RequirePermission('rules:draft')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Firma hesap planını Tekdüzen Hesap Planı başlangıç şablonuyla başlatır',
  })
  seedTdhpDefaults(@Param('companyId') companyId: string, @Req() req: AuthenticatedRequest) {
    return this.service.seedChartFromTdhpDefaults(req.auth!, companyId, extractRequestMeta(req));
  }

  @Post('companies/:companyId/chart-of-accounts')
  @RequireCompanyParam('companyId')
  @RequirePermission('rules:draft')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Firma hesap planına yeni alt/muavin hesap ekler',
  })
  createChartAccount(
    @Param('companyId') companyId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.createChartAccount(req.auth!, companyId, body, extractRequestMeta(req));
  }

  @Patch('companies/:companyId/chart-of-accounts/:code')
  @RequireCompanyParam('companyId')
  @RequirePermission('rules:draft')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Firma hesap planındaki bir hesabın adını, aktifliğini veya dönem aralığını günceller',
  })
  updateChartAccount(
    @Param('companyId') companyId: string,
    @Param('code') code: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.updateChartAccount(
      req.auth!,
      companyId,
      code,
      body,
      extractRequestMeta(req),
    );
  }

  @Post('companies/:companyId/chart-of-accounts/import')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @RequirePermission('rules:publish')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Hedef programdan alınan hesap planını doğrulamalı ve dry-run destekli içe aktarır',
  })
  importChartOfAccounts(
    @Param('companyId') companyId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.importChartOfAccounts(req.auth!, companyId, body, extractRequestMeta(req));
  }

  // --- Firma Muhasebe Ayarları ---

  @Get('companies/:companyId/accounting-settings')
  @RequireCompanyParam('companyId')
  @RequirePermission('company:read')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Firmanın cari kodu, karşı hesap ve KDV alt hesap ayarlarını döner',
  })
  getAccountingSettings(@Param('companyId') companyId: string, @Req() req: AuthenticatedRequest) {
    return this.service.getAccountingSettings(req.auth!, companyId);
  }

  @Patch('companies/:companyId/accounting-settings')
  @RequireCompanyParam('companyId')
  @RequirePermission('rules:publish')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Firmanın muhasebe ayarlarını günceller (denetim izli)',
  })
  updateAccountingSettings(
    @Param('companyId') companyId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.updateAccountingSettings(
      req.auth!,
      companyId,
      body,
      extractRequestMeta(req),
    );
  }

  // --- Cari & Stok/Hizmet Kartları ---

  @Get('companies/:companyId/counterparties')
  @RequireCompanyParam('companyId')
  @RequirePermission('company:read')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Firma cari kartlarını listeler' })
  listCounterparties(@Param('companyId') companyId: string, @Req() req: AuthenticatedRequest) {
    return this.service.listCounterparties(req.auth!, companyId);
  }

  @Post('companies/:companyId/counterparties')
  @RequireCompanyParam('companyId')
  @RequirePermission('rules:draft')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Açık kullanıcı onayıyla yeni cari kartı ve bağlı muavin cari hesabı oluşturur',
  })
  createCounterparty(
    @Param('companyId') companyId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.createCounterparty(req.auth!, companyId, body, extractRequestMeta(req));
  }

  @Get('companies/:companyId/items')
  @RequireCompanyParam('companyId')
  @RequirePermission('company:read')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Firma stok/hizmet kartlarını listeler' })
  listItems(@Param('companyId') companyId: string, @Req() req: AuthenticatedRequest) {
    return this.service.listItemCards(req.auth!, companyId);
  }

  @Post('companies/:companyId/items')
  @RequireCompanyParam('companyId')
  @RequirePermission('rules:draft')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Stok/hizmet kartı ve birim/KDV/hesap eşlemesi oluşturur' })
  createItem(
    @Param('companyId') companyId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.createItemCard(req.auth!, companyId, body, extractRequestMeta(req));
  }

  // --- Sürümlü Muhasebe Kuralları, Dry-Run ve Değerlendirme ---

  @Get('companies/:companyId/accounting-rules')
  @RequireCompanyParam('companyId')
  @RequirePermission('company:read')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Firma muhasebe kurallarını tüm sürüm geçmişi ve onay izleriyle listeler',
  })
  listRules(@Param('companyId') companyId: string, @Req() req: AuthenticatedRequest) {
    return this.service.listRules(req.auth!, companyId);
  }

  @Post('companies/:companyId/accounting-rules')
  @RequireCompanyParam('companyId')
  @RequirePermission('rules:draft')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Yeni sürümlü muhasebe kuralı taslağı (v1 DRAFT) oluşturur' })
  createRuleDraft(
    @Param('companyId') companyId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.createRuleDraft(req.auth!, companyId, body, extractRequestMeta(req));
  }

  @Post('companies/:companyId/accounting-rules/:ruleId/versions')
  @RequireCompanyParam('companyId')
  @RequirePermission('rules:draft')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Mevcut muhasebe kuralına eski sürümleri bozmadan yeni taslak sürüm ekler',
  })
  createRuleVersion(
    @Param('companyId') companyId: string,
    @Param('ruleId') ruleId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.createRuleNewVersion(
      req.auth!,
      companyId,
      ruleId,
      body,
      extractRequestMeta(req),
    );
  }

  @Post('companies/:companyId/accounting-rules/:ruleId/publish')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @RequirePermission('rules:publish')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Taslak kural sürümünü onaylayarak yayınlar ve önceki sürümü DEPRECATED yapar',
  })
  publishRuleVersion(
    @Param('companyId') companyId: string,
    @Param('ruleId') ruleId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.publishRuleVersion(
      req.auth!,
      companyId,
      ruleId,
      body,
      extractRequestMeta(req),
    );
  }

  @Post('companies/:companyId/accounting-rules/dry-run')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @RequirePermission('rules:draft')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary:
      'Aday kuralı kalıcı değişiklik yapmadan örnek belgeler üzerinde mevcut kurallarla karşılaştırır',
  })
  dryRunRule(
    @Param('companyId') companyId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.dryRunRule(req.auth!, companyId, body);
  }

  @Post('companies/:companyId/accounting-rules/evaluate')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @RequirePermission('draft:edit')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Belge için deterministik kural motorunu çalıştırır (otomatik kesin kayıt yapmaz)',
  })
  evaluateDocument(
    @Param('companyId') companyId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.evaluateDocument(req.auth!, companyId, body);
  }

  // --- Onaylı Düzeltmeler ve Kural Önerileri ---

  @Post('companies/:companyId/accounting-rules/corrections')
  @RequireCompanyParam('companyId')
  @RequirePermission('draft:edit')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Onaylı kullanıcı hesap düzeltmesini kaydeder (kural önerisi girdisi)',
  })
  recordApprovedCorrection(
    @Param('companyId') companyId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.recordApprovedCorrection(
      req.auth!,
      companyId,
      body,
      extractRequestMeta(req),
    );
  }

  @Post('companies/:companyId/accounting-rules/suggestions/generate')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @RequirePermission('rules:draft')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Onaylı düzeltmelerden kural önerileri üretir (asla otomatik kural oluşturmaz)',
  })
  generateSuggestions(
    @Param('companyId') companyId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.generateRuleSuggestions(
      req.auth!,
      companyId,
      body,
      extractRequestMeta(req),
    );
  }

  @Get('companies/:companyId/accounting-rules/suggestions')
  @RequireCompanyParam('companyId')
  @RequirePermission('company:read')
  @UseGuards(SessionAuthGuard, AuthorizationGuard)
  @ApiOperation({ summary: 'Üretilmiş kural önerilerini listeler' })
  listSuggestions(@Param('companyId') companyId: string, @Req() req: AuthenticatedRequest) {
    return this.service.listRuleSuggestions(req.auth!, companyId);
  }

  @Post('companies/:companyId/accounting-rules/suggestions/:suggestionId/decision')
  @HttpCode(HttpStatus.OK)
  @RequireCompanyParam('companyId')
  @RequirePermission('rules:draft')
  @UseGuards(SessionAuthGuard, CsrfOriginGuard, AuthorizationGuard)
  @ApiOperation({
    summary: 'Kural önerisini taslak kural olarak kabul eder (DRAFT) veya reddeder',
  })
  decideSuggestion(
    @Param('companyId') companyId: string,
    @Param('suggestionId') suggestionId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.decideRuleSuggestion(
      req.auth!,
      companyId,
      suggestionId,
      body,
      extractRequestMeta(req),
    );
  }
}
