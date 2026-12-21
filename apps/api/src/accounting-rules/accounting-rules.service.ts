import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  accountingRuleEvalDocumentInputSchema,
  createAccountingRuleInputSchema,
  createChartAccountInputSchema,
  createCounterpartyCardInputSchema,
  createItemCardInputSchema,
  dryRunAccountingRuleInputSchema,
  generateRuleSuggestionsInputSchema,
  importChartOfAccountsInputSchema,
  publishAccountingRuleInputSchema,
  recordApprovedCorrectionInputSchema,
  ruleSuggestionDecisionInputSchema,
  TDHP_TEMPLATE_VERSION,
  updateAccountingRuleInputSchema,
  updateChartAccountInputSchema,
  updateCompanyAccountingSettingsInputSchema,
  type AccountingRuleVersion,
  type ChartOfAccountsEntry,
  type CompanyAccountingSettings,
  type CounterpartyCard,
  type ItemCard,
} from '@ledgera/contracts';
import { AuditService } from '../audit/audit.service.js';
import type { RequestMeta } from '../auth/auth.service.js';
import {
  AUDIT_SERVICE_TOKEN,
  CRYPTO_SERVICE_TOKEN,
  IDENTITY_STORE_TOKEN,
  type AuthenticatedContext,
} from '../auth/auth.types.js';
import { CryptoService } from '../auth/crypto.service.js';
import type { IdentityStore } from '../auth/identity.store.js';
import { parseAndValidateCoaImport } from './coa-importer.js';
import { evaluateAccountingRules, evaluateDryRunRule } from './rule-engine.js';
import {
  SMMM_ACCOUNTING_SCENARIO_CATALOG,
  SMMM_SCENARIO_CATALOG_VERSION,
} from './scenario-catalog.js';
import { generateRuleSuggestionsFromCorrections } from './suggestion-generator.js';
import {
  buildInitialTenantChartFromTdhp,
  createDefaultCompanyAccountingSettings,
  deriveAccountClassFromCode,
  deriveAccountLevelFromCode,
  deriveAccountTypeFromClass,
  deriveParentCode,
  diffChartWithTdhpDefaults,
  suggestNextCounterpartyAccountCode,
  TDHP_DEFAULT_BY_CODE,
  TDHP_DEFAULT_CATALOG,
} from './tdhp-defaults.js';
import {
  ACCOUNTING_RULES_CONFIG_TOKEN,
  ACCOUNTING_RULES_STORE_TOKEN,
  type AccountingRuleEvaluationResult,
  type AccountingRuleRecord,
  type AccountingRulesRuntimeConfig,
  type AccountingRulesStore,
  type ApprovedAccountCorrectionRecord,
  type CoaImportPreviewResult,
  type DryRunEvaluationResult,
  type RuleSuggestionRecord,
} from './accounting-rules.types.js';

@Injectable()
export class AccountingRulesService {
  constructor(
    @Inject(ACCOUNTING_RULES_STORE_TOKEN) private readonly store: AccountingRulesStore,
    @Inject(IDENTITY_STORE_TOKEN) private readonly identityStore: IdentityStore,
    @Inject(AUDIT_SERVICE_TOKEN) private readonly audit: AuditService,
    @Inject(CRYPTO_SERVICE_TOKEN) private readonly crypto: CryptoService,
    @Inject(ACCOUNTING_RULES_CONFIG_TOKEN) private readonly config: AccountingRulesRuntimeConfig,
  ) {}

  getTdhpDefaultsCatalog() {
    return {
      templateVersion: TDHP_TEMPLATE_VERSION,
      immutableSystemTemplate: true,
      count: TDHP_DEFAULT_CATALOG.length,
      accounts: TDHP_DEFAULT_CATALOG,
    };
  }

  getScenarioCatalog() {
    return {
      catalogVersion: SMMM_SCENARIO_CATALOG_VERSION,
      count: SMMM_ACCOUNTING_SCENARIO_CATALOG.length,
      scenarios: SMMM_ACCOUNTING_SCENARIO_CATALOG.map((s) => ({
        scenarioId: s.scenarioId,
        matrixRef: s.matrixRef,
        titleTr: s.titleTr,
        smmmSignoffStatus: s.smmmSignoffStatus,
        expectedOutcome: s.expected.outcome,
      })),
    };
  }

  private async assertCompanyInTenant(tenantId: string, companyId: string): Promise<void> {
    const company = await this.identityStore.findCompanyInTenant(tenantId, companyId);
    if (!company) {
      throw new NotFoundException({
        code: 'COMPANY_NOT_FOUND',
        message: 'Firma aktif tenant kapsamında bulunamadı.',
      });
    }
  }

  private async ensureSettings(
    tenantId: string,
    companyId: string,
  ): Promise<CompanyAccountingSettings> {
    const existing = await this.store.getSettings(tenantId, companyId);
    if (existing) {
      return existing;
    }
    const created = createDefaultCompanyAccountingSettings(
      tenantId,
      companyId,
      this.config.now().toISOString(),
    );
    return this.store.saveSettings(created);
  }

  private async recordAudit(
    ctx: AuthenticatedContext,
    companyId: string,
    action: string,
    resourceType: string,
    resourceId: string | null,
    meta: RequestMeta,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action,
      resourceType,
      resourceId,
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      metadata,
    });
  }

  // -------------------------------------------------------------------------
  // Hesap Planı Yönetimi (Tenant Bazlı + TDHP Ayrımı + Doğrulamalı İçe Aktarma)
  // -------------------------------------------------------------------------

  async listChartOfAccounts(ctx: AuthenticatedContext, companyId: string) {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const accounts = await this.store.listAccounts(ctx.tenantId, companyId);
    return {
      tenantId: ctx.tenantId,
      companyId,
      templateVersion: TDHP_TEMPLATE_VERSION,
      accounts,
      customizationSummary: diffChartWithTdhpDefaults(accounts),
    };
  }

  async seedChartFromTdhpDefaults(ctx: AuthenticatedContext, companyId: string, meta: RequestMeta) {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const existing = await this.store.listAccounts(ctx.tenantId, companyId);
    const existingCodes = new Set(existing.map((a) => a.code));
    const nowIso = this.config.now().toISOString();

    const defaults = buildInitialTenantChartFromTdhp(
      ctx.tenantId,
      companyId,
      ctx.userId,
      nowIso,
    ).filter((tpl) => !existingCodes.has(tpl.code));

    if (defaults.length > 0) {
      await this.store.upsertAccounts(defaults);
    }

    await this.ensureSettings(ctx.tenantId, companyId);
    const updated = await this.store.listAccounts(ctx.tenantId, companyId);

    await this.recordAudit(
      ctx,
      companyId,
      'coa.tdhp.seeded',
      'chart_of_accounts',
      companyId,
      meta,
      {
        templateVersion: TDHP_TEMPLATE_VERSION,
        insertedCount: defaults.length,
        totalAccounts: updated.length,
      },
    );

    return {
      templateVersion: TDHP_TEMPLATE_VERSION,
      insertedCount: defaults.length,
      totalAccounts: updated.length,
      accounts: updated,
    };
  }

  async createChartAccount(
    ctx: AuthenticatedContext,
    companyId: string,
    rawBody: unknown,
    meta: RequestMeta,
  ): Promise<ChartOfAccountsEntry> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const parsed = createChartAccountInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_CHART_ACCOUNT_INPUT',
        message: 'Hesap planı girişi doğrulanamadı.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }
    const input = parsed.data;

    if (input.validToPeriodYm !== null && input.validToPeriodYm < input.validFromPeriodYm) {
      throw new BadRequestException({
        code: 'INVALID_ACCOUNT_PERIOD_RANGE',
        message: 'Bitiş dönemi başlangıç döneminden küçük olamaz.',
      });
    }

    const existing = await this.store.findAccountByCode(ctx.tenantId, companyId, input.code);
    if (existing) {
      throw new ConflictException({
        code: 'CHART_ACCOUNT_ALREADY_EXISTS',
        message: `Hesap kodu (${input.code}) firma hesap planında zaten mevcut.`,
      });
    }

    const parentCode =
      input.parentCode !== undefined ? input.parentCode : deriveParentCode(input.code);
    if (parentCode !== null) {
      const parent = await this.store.findAccountByCode(ctx.tenantId, companyId, parentCode);
      if (!parent) {
        throw new BadRequestException({
          code: 'PARENT_ACCOUNT_NOT_FOUND',
          message: `Üst hesap kodu (${parentCode}) firma hesap planında bulunamadı.`,
        });
      }
    }

    const nowIso = this.config.now().toISOString();
    const accountClass = deriveAccountClassFromCode(input.code);
    const accountType = input.accountType ?? deriveAccountTypeFromClass(accountClass, input.code);
    const tdhpTpl = TDHP_DEFAULT_BY_CODE.get(input.code) ?? null;

    const entry: ChartOfAccountsEntry = {
      id: randomUUID(),
      tenantId: ctx.tenantId,
      companyId,
      code: input.code,
      name: input.name,
      accountClass,
      accountType,
      parentCode,
      level: deriveAccountLevelFromCode(input.code),
      isPostable: input.isPostable,
      isActive: input.isActive,
      validFromPeriodYm: input.validFromPeriodYm,
      validToPeriodYm: input.validToPeriodYm,
      source: 'TENANT_CUSTOM',
      isCustomized: true,
      defaultTemplateVersion: tdhpTpl ? TDHP_TEMPLATE_VERSION : null,
      defaultTemplateCode: tdhpTpl ? tdhpTpl.code : null,
      currency: input.currency,
      createdByUserId: ctx.userId,
      updatedByUserId: ctx.userId,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const saved = await this.store.upsertAccount(entry);
    await this.recordAudit(
      ctx,
      companyId,
      'coa.account.created',
      'chart_of_accounts',
      saved.id,
      meta,
      {
        accountCode: saved.code,
        accountClass: saved.accountClass,
        isPostable: saved.isPostable,
      },
    );
    return saved;
  }

  async updateChartAccount(
    ctx: AuthenticatedContext,
    companyId: string,
    code: string,
    rawBody: unknown,
    meta: RequestMeta,
  ): Promise<ChartOfAccountsEntry> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const parsed = updateChartAccountInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_CHART_ACCOUNT_UPDATE',
        message: 'Hesap güncelleme isteği geçersiz.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }
    const existing = await this.store.findAccountByCode(ctx.tenantId, companyId, code);
    if (!existing) {
      throw new NotFoundException({
        code: 'CHART_ACCOUNT_NOT_FOUND',
        message: `Hesap kodu (${code}) firma hesap planında bulunamadı.`,
      });
    }

    const input = parsed.data;
    const validFrom = input.validFromPeriodYm ?? existing.validFromPeriodYm;
    const validTo =
      input.validToPeriodYm !== undefined ? input.validToPeriodYm : existing.validToPeriodYm;
    if (validTo !== null && validTo < validFrom) {
      throw new BadRequestException({
        code: 'INVALID_ACCOUNT_PERIOD_RANGE',
        message: 'Bitiş dönemi başlangıç döneminden küçük olamaz.',
      });
    }

    const updated: ChartOfAccountsEntry = {
      ...existing,
      name: input.name ?? existing.name,
      isPostable: input.isPostable ?? existing.isPostable,
      isActive: input.isActive ?? existing.isActive,
      validFromPeriodYm: validFrom,
      validToPeriodYm: validTo,
      isCustomized: true,
      updatedByUserId: ctx.userId,
      updatedAt: this.config.now().toISOString(),
    };

    const saved = await this.store.upsertAccount(updated);
    await this.recordAudit(
      ctx,
      companyId,
      'coa.account.updated',
      'chart_of_accounts',
      saved.id,
      meta,
      {
        accountCode: saved.code,
        isActive: saved.isActive,
        reason: input.reason,
      },
    );
    return saved;
  }

  async importChartOfAccounts(
    ctx: AuthenticatedContext,
    companyId: string,
    rawBody: unknown,
    meta: RequestMeta,
  ): Promise<CoaImportPreviewResult> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const parsed = importChartOfAccountsInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_COA_IMPORT_INPUT',
        message: 'Hesap planı içe aktarma isteği doğrulanamadı.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }

    const existing = await this.store.listAccounts(ctx.tenantId, companyId);
    const existingByCode = new Map(existing.map((a) => [a.code, a]));
    const preview = parseAndValidateCoaImport(parsed.data, existing);

    if (parsed.data.dryRun || preview.errorCount > 0) {
      await this.recordAudit(
        ctx,
        companyId,
        preview.errorCount > 0 ? 'coa.import.validation_failed' : 'coa.import.dry_run',
        'chart_of_accounts',
        companyId,
        meta,
        {
          sourceProgramLabel: preview.sourceProgramLabel,
          totalDataRows: preview.totalDataRows,
          errorCount: preview.errorCount,
          dryRun: parsed.data.dryRun,
        },
      );
      return preview;
    }

    const nowIso = this.config.now().toISOString();
    const toSave: ChartOfAccountsEntry[] = preview.previewRows.map((row) => {
      const prev = existingByCode.get(row.code);
      const tdhpTpl = TDHP_DEFAULT_BY_CODE.get(row.code) ?? null;
      return {
        id: prev?.id ?? randomUUID(),
        tenantId: ctx.tenantId,
        companyId,
        code: row.code,
        name: row.name,
        accountClass: row.accountClass,
        accountType: row.accountType,
        parentCode: row.parentCode,
        level: row.level,
        isPostable: row.isPostable,
        isActive: row.isActive,
        validFromPeriodYm: row.validFromPeriodYm,
        validToPeriodYm: row.validToPeriodYm,
        source: 'IMPORTED_TARGET_PROGRAM',
        isCustomized: true,
        defaultTemplateVersion: tdhpTpl ? TDHP_TEMPLATE_VERSION : null,
        defaultTemplateCode: tdhpTpl ? tdhpTpl.code : null,
        currency: prev?.currency ?? 'TRY',
        createdByUserId: prev?.createdByUserId ?? ctx.userId,
        updatedByUserId: ctx.userId,
        createdAt: prev?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };
    });

    await this.store.upsertAccounts(toSave);
    await this.recordAudit(
      ctx,
      companyId,
      'coa.import.applied',
      'chart_of_accounts',
      companyId,
      meta,
      {
        sourceProgramLabel: preview.sourceProgramLabel,
        createCount: preview.createCount,
        updateCount: preview.updateCount,
      },
    );

    return {
      ...preview,
      applied: true,
    };
  }

  // -------------------------------------------------------------------------
  // Firma Muhasebe Ayarları
  // -------------------------------------------------------------------------

  async getAccountingSettings(
    ctx: AuthenticatedContext,
    companyId: string,
  ): Promise<CompanyAccountingSettings> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    return this.ensureSettings(ctx.tenantId, companyId);
  }

  async updateAccountingSettings(
    ctx: AuthenticatedContext,
    companyId: string,
    rawBody: unknown,
    meta: RequestMeta,
  ): Promise<CompanyAccountingSettings> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const parsed = updateCompanyAccountingSettingsInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_ACCOUNTING_SETTINGS',
        message: 'Firma muhasebe ayarları doğrulanamadı.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }
    const current = await this.ensureSettings(ctx.tenantId, companyId);
    const input = parsed.data;
    const updated: CompanyAccountingSettings = {
      ...current,
      supplierParentAccountCode:
        input.supplierParentAccountCode ?? current.supplierParentAccountCode,
      customerParentAccountCode:
        input.customerParentAccountCode ?? current.customerParentAccountCode,
      counterpartyCodeStrategy: input.counterpartyCodeStrategy ?? current.counterpartyCodeStrategy,
      counterpartyCodeDigits: input.counterpartyCodeDigits ?? current.counterpartyCodeDigits,
      defaultCashAccountCode: input.defaultCashAccountCode ?? current.defaultCashAccountCode,
      defaultBankAccountCode: input.defaultBankAccountCode ?? current.defaultBankAccountCode,
      defaultPurchaseVatAccounts:
        input.defaultPurchaseVatAccounts ?? current.defaultPurchaseVatAccounts,
      defaultSalesVatAccounts: input.defaultSalesVatAccounts ?? current.defaultSalesVatAccounts,
      defaultWithholdingPayableAccountCode:
        input.defaultWithholdingPayableAccountCode ?? current.defaultWithholdingPayableAccountCode,
      defaultSalesReturnAccountCode:
        input.defaultSalesReturnAccountCode ?? current.defaultSalesReturnAccountCode,
      returnPurchaseVatMode: input.returnPurchaseVatMode ?? current.returnPurchaseVatMode,
      unmatchedAccountBehavior: 'REQUIRE_MANUAL_SELECTION',
      updatedByUserId: ctx.userId,
      updatedAt: this.config.now().toISOString(),
    };
    const saved = await this.store.saveSettings(updated);
    await this.recordAudit(
      ctx,
      companyId,
      'accounting.settings.updated',
      'company_accounting_settings',
      companyId,
      meta,
      {
        counterpartyCodeStrategy: saved.counterpartyCodeStrategy,
        returnPurchaseVatMode: saved.returnPurchaseVatMode,
        reason: input.reason,
      },
    );
    return saved;
  }

  // -------------------------------------------------------------------------
  // Cari & Stok/Hizmet Kartları (Deterministik Eşleme — Otomatik Üretim Yok)
  // -------------------------------------------------------------------------

  async listCounterparties(ctx: AuthenticatedContext, companyId: string) {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    return {
      counterparties: await this.store.listCounterparties(ctx.tenantId, companyId),
    };
  }

  async createCounterparty(
    ctx: AuthenticatedContext,
    companyId: string,
    rawBody: unknown,
    meta: RequestMeta,
  ): Promise<CounterpartyCard> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const parsed = createCounterpartyCardInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_COUNTERPARTY_INPUT',
        message: 'Cari kartı bilgileri doğrulanamadı.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }
    const input = parsed.data;
    const duplicate = await this.store.findCounterparty(
      ctx.tenantId,
      companyId,
      input.taxNumber,
      input.role,
    );
    if (duplicate) {
      throw new ConflictException({
        code: 'COUNTERPARTY_ALREADY_EXISTS',
        message: 'Aynı VKN/TCKN ve rol için cari kartı zaten mevcut.',
      });
    }

    const settings = await this.ensureSettings(ctx.tenantId, companyId);
    const existingCounterparties = await this.store.listCounterparties(ctx.tenantId, companyId);
    const existingChart = await this.store.listAccounts(ctx.tenantId, companyId);
    const nowIso = this.config.now().toISOString();

    let accountCode = input.accountCode;
    if (!accountCode) {
      const suggestion = suggestNextCounterpartyAccountCode({
        role: input.role,
        taxNumber: input.taxNumber,
        settings,
        existingCounterparties,
        existingChartAccounts: existingChart,
      });
      accountCode = suggestion.suggestedAccountCode;
    }

    // Hesap planında bu muavin cari hesabı yoksa, üst hesabın varlığını doğrula ve açık kullanıcı onayıyla oluştur
    const chartAccount = await this.store.findAccountByCode(ctx.tenantId, companyId, accountCode);
    if (!chartAccount) {
      const parentCode = deriveParentCode(accountCode);
      if (parentCode) {
        const parent = await this.store.findAccountByCode(ctx.tenantId, companyId, parentCode);
        if (!parent) {
          throw new BadRequestException({
            code: 'COUNTERPARTY_PARENT_ACCOUNT_MISSING',
            message: `Cari alt hesabı için üst hesap (${parentCode}) firma hesap planında bulunamadı.`,
          });
        }
      }
      const accountClass = deriveAccountClassFromCode(accountCode);
      await this.store.upsertAccount({
        id: randomUUID(),
        tenantId: ctx.tenantId,
        companyId,
        code: accountCode,
        name: input.legalName,
        accountClass,
        accountType: deriveAccountTypeFromClass(accountClass, accountCode),
        parentCode,
        level: deriveAccountLevelFromCode(accountCode),
        isPostable: true,
        isActive: input.isActive,
        validFromPeriodYm: '2026-01',
        validToPeriodYm: null,
        source: 'TENANT_CUSTOM',
        isCustomized: true,
        defaultTemplateVersion: null,
        defaultTemplateCode: null,
        currency: 'TRY',
        createdByUserId: ctx.userId,
        updatedByUserId: ctx.userId,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    } else if (!chartAccount.isPostable || !chartAccount.isActive) {
      throw new BadRequestException({
        code: 'COUNTERPARTY_ACCOUNT_NOT_USABLE',
        message: `Cari kartı için seçilen hesap (${accountCode}) aktif ve çalışır bir muavin hesap olmalıdır.`,
      });
    }

    const card: CounterpartyCard = {
      id: randomUUID(),
      tenantId: ctx.tenantId,
      companyId,
      taxNumber: input.taxNumber,
      legalName: input.legalName,
      role: input.role,
      accountCode,
      isActive: input.isActive,
      createdByUserId: ctx.userId,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const saved = await this.store.saveCounterparty(card);
    await this.recordAudit(
      ctx,
      companyId,
      'counterparty.card.created',
      'counterparty_card',
      saved.id,
      meta,
      {
        accountCode: saved.accountCode,
        role: saved.role,
      },
    );
    return saved;
  }

  async listItemCards(ctx: AuthenticatedContext, companyId: string) {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    return {
      items: await this.store.listItemCards(ctx.tenantId, companyId),
    };
  }

  async createItemCard(
    ctx: AuthenticatedContext,
    companyId: string,
    rawBody: unknown,
    meta: RequestMeta,
  ): Promise<ItemCard> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const parsed = createItemCardInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_ITEM_CARD_INPUT',
        message: 'Stok/hizmet kartı bilgileri doğrulanamadı.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }
    const input = parsed.data;
    const duplicate = await this.store.findItemCardByCode(ctx.tenantId, companyId, input.itemCode);
    if (duplicate) {
      throw new ConflictException({
        code: 'ITEM_CARD_ALREADY_EXISTS',
        message: `Stok/hizmet kodu (${input.itemCode}) zaten kayıtlı.`,
      });
    }

    for (const code of [input.purchaseAccountCode, input.salesAccountCode]) {
      if (!code) continue;
      const acc = await this.store.findAccountByCode(ctx.tenantId, companyId, code);
      if (!acc || !acc.isActive || !acc.isPostable) {
        throw new BadRequestException({
          code: 'ITEM_CARD_ACCOUNT_INVALID',
          message: `Stok/hizmet kartındaki hesap kodu (${code}) aktif ve çalışır bir muavin hesap değil.`,
        });
      }
    }

    const nowIso = this.config.now().toISOString();
    const card: ItemCard = {
      id: randomUUID(),
      tenantId: ctx.tenantId,
      companyId,
      itemCode: input.itemCode,
      itemName: input.itemName,
      itemKind: input.itemKind,
      unitCode: input.unitCode,
      defaultVatRate: input.defaultVatRate,
      purchaseAccountCode: input.purchaseAccountCode,
      salesAccountCode: input.salesAccountCode,
      aliases: input.aliases,
      isActive: input.isActive,
      createdByUserId: ctx.userId,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const saved = await this.store.saveItemCard(card);
    await this.recordAudit(ctx, companyId, 'item.card.created', 'item_card', saved.id, meta, {
      itemCode: saved.itemCode,
      itemKind: saved.itemKind,
      unitCode: saved.unitCode,
    });
    return saved;
  }

  // -------------------------------------------------------------------------
  // Sürümlü Muhasebe Kuralları (Draft -> Version -> Publish -> Evaluate / Dry-Run)
  // -------------------------------------------------------------------------

  private async validateRuleTargetAccounts(
    tenantId: string,
    companyId: string,
    actions: {
      primaryAccountCode?: string;
      vatAccountCode?: string;
      counterpartyAccountCode?: string;
      withholdingAccountCode?: string;
    },
  ): Promise<void> {
    const targetCodes = [
      actions.primaryAccountCode,
      actions.vatAccountCode,
      actions.counterpartyAccountCode,
      actions.withholdingAccountCode,
    ].filter((c): c is string => Boolean(c));

    if (targetCodes.length === 0) {
      throw new BadRequestException({
        code: 'RULE_ACTION_REQUIRED',
        message:
          'Kural en az bir hedef hesap kodu (ana, KDV, karşı veya tevkifat hesabı) tanımlamalıdır.',
      });
    }

    for (const code of targetCodes) {
      const account = await this.store.findAccountByCode(tenantId, companyId, code);
      if (!account) {
        throw new BadRequestException({
          code: 'RULE_TARGET_ACCOUNT_MISSING',
          message: `Kural hedef hesabı (${code}) firma hesap planında bulunamadı.`,
        });
      }
      if (!account.isPostable) {
        throw new BadRequestException({
          code: 'RULE_TARGET_ACCOUNT_NOT_POSTABLE',
          message: `Kural hedef hesabı (${code}) ana/grup hesaptır; çalışır muavin hesap seçilmelidir.`,
        });
      }
    }
  }

  async listRules(ctx: AuthenticatedContext, companyId: string) {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const rules = await this.store.listRules(ctx.tenantId, companyId);
    return { rules };
  }

  async createRuleDraft(
    ctx: AuthenticatedContext,
    companyId: string,
    rawBody: unknown,
    meta: RequestMeta,
  ): Promise<AccountingRuleRecord> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const parsed = createAccountingRuleInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_ACCOUNTING_RULE_INPUT',
        message: 'Muhasebe kuralı doğrulanamadı.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }
    const input = parsed.data;
    if (input.effectiveTo !== null && input.effectiveTo < input.effectiveFrom) {
      throw new BadRequestException({
        code: 'INVALID_RULE_EFFECTIVE_DATE_RANGE',
        message: 'Kural bitiş tarihi başlangıç tarihinden küçük olamaz.',
      });
    }

    await this.validateRuleTargetAccounts(ctx.tenantId, companyId, input.actions);

    const nowIso = this.config.now().toISOString();
    const ruleId = randomUUID();
    const version: AccountingRuleVersion = {
      versionId: randomUUID(),
      ruleId,
      versionNumber: 1,
      status: 'DRAFT',
      name: input.name,
      description: input.description,
      ruleType: input.ruleType,
      priority: input.priority,
      effectiveFrom: input.effectiveFrom,
      effectiveTo: input.effectiveTo,
      conditions: input.conditions,
      actions: input.actions,
      changeReason: input.changeReason,
      smmmSignoffStatus: 'PENDING_SMMM_APPROVAL',
      createdByUserId: ctx.userId,
      createdAt: nowIso,
      approvedByUserId: null,
      approvedAt: null,
      approvalNote: null,
    };

    const record: AccountingRuleRecord = {
      id: ruleId,
      tenantId: ctx.tenantId,
      companyId,
      ruleType: input.ruleType,
      currentVersionNumber: 1,
      publishedVersionId: null,
      status: 'DRAFT',
      createdByUserId: ctx.userId,
      createdAt: nowIso,
      updatedAt: nowIso,
      versions: [version],
    };

    const saved = await this.store.saveRule(record);
    await this.recordAudit(
      ctx,
      companyId,
      'accounting_rule.draft.created',
      'accounting_rule',
      saved.id,
      meta,
      {
        ruleType: saved.ruleType,
        versionNumber: 1,
        priority: input.priority,
      },
    );
    return saved;
  }

  async createRuleNewVersion(
    ctx: AuthenticatedContext,
    companyId: string,
    ruleId: string,
    rawBody: unknown,
    meta: RequestMeta,
  ): Promise<AccountingRuleRecord> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const existing = await this.store.findRuleById(ctx.tenantId, companyId, ruleId);
    if (!existing) {
      throw new NotFoundException({
        code: 'ACCOUNTING_RULE_NOT_FOUND',
        message: 'Muhasebe kuralı bulunamadı.',
      });
    }

    const parsed = updateAccountingRuleInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_ACCOUNTING_RULE_INPUT',
        message: 'Yeni kural sürümü doğrulanamadı.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }
    const input = parsed.data;
    if (input.effectiveTo !== null && input.effectiveTo < input.effectiveFrom) {
      throw new BadRequestException({
        code: 'INVALID_RULE_EFFECTIVE_DATE_RANGE',
        message: 'Kural bitiş tarihi başlangıç tarihinden küçük olamaz.',
      });
    }

    await this.validateRuleTargetAccounts(ctx.tenantId, companyId, input.actions);

    const nowIso = this.config.now().toISOString();
    const nextVersionNumber = existing.currentVersionNumber + 1;
    const newVersion: AccountingRuleVersion = {
      versionId: randomUUID(),
      ruleId: existing.id,
      versionNumber: nextVersionNumber,
      status: 'DRAFT',
      name: input.name,
      description: input.description,
      ruleType: input.ruleType,
      priority: input.priority,
      effectiveFrom: input.effectiveFrom,
      effectiveTo: input.effectiveTo,
      conditions: input.conditions,
      actions: input.actions,
      changeReason: input.changeReason,
      smmmSignoffStatus: 'PENDING_SMMM_APPROVAL',
      createdByUserId: ctx.userId,
      createdAt: nowIso,
      approvedByUserId: null,
      approvedAt: null,
      approvalNote: null,
    };

    const updated: AccountingRuleRecord = {
      ...existing,
      ruleType: input.ruleType,
      currentVersionNumber: nextVersionNumber,
      updatedAt: nowIso,
      versions: [...existing.versions, newVersion],
    };

    const saved = await this.store.saveRule(updated);
    await this.recordAudit(
      ctx,
      companyId,
      'accounting_rule.version.created',
      'accounting_rule',
      saved.id,
      meta,
      {
        versionNumber: nextVersionNumber,
        priority: input.priority,
        changeReason: input.changeReason,
      },
    );
    return saved;
  }

  async publishRuleVersion(
    ctx: AuthenticatedContext,
    companyId: string,
    ruleId: string,
    rawBody: unknown,
    meta: RequestMeta,
  ): Promise<AccountingRuleRecord> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const existing = await this.store.findRuleById(ctx.tenantId, companyId, ruleId);
    if (!existing) {
      throw new NotFoundException({
        code: 'ACCOUNTING_RULE_NOT_FOUND',
        message: 'Muhasebe kuralı bulunamadı.',
      });
    }

    const parsed = publishAccountingRuleInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_RULE_PUBLISH_INPUT',
        message: 'Kural yayınlama onayı geçersiz.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }

    const latestVersion = existing.versions[existing.versions.length - 1];
    if (!latestVersion || latestVersion.status !== 'DRAFT') {
      throw new ConflictException({
        code: 'NO_DRAFT_VERSION_TO_PUBLISH',
        message: 'Yayınlanacak taslak (DRAFT) kural sürümü bulunmuyor.',
      });
    }

    // Yayınlamadan önce hedef hesapların hala aktif ve çalışır olduğunu doğrula
    await this.validateRuleTargetAccounts(ctx.tenantId, companyId, latestVersion.actions);

    const nowIso = this.config.now().toISOString();
    const updatedVersions: AccountingRuleVersion[] = existing.versions.map((v) => {
      if (v.versionId === latestVersion.versionId) {
        return {
          ...v,
          status: 'PUBLISHED',
          approvedByUserId: ctx.userId,
          approvedAt: nowIso,
          approvalNote: parsed.data.approvalNote,
          smmmSignoffStatus: parsed.data.smmmSignoffStatus ?? v.smmmSignoffStatus,
        };
      }
      if (v.status === 'PUBLISHED') {
        return {
          ...v,
          status: 'DEPRECATED',
        };
      }
      return v;
    });

    const updated: AccountingRuleRecord = {
      ...existing,
      status: 'PUBLISHED',
      publishedVersionId: latestVersion.versionId,
      updatedAt: nowIso,
      versions: updatedVersions,
    };

    const saved = await this.store.saveRule(updated);
    await this.recordAudit(
      ctx,
      companyId,
      'accounting_rule.version.published',
      'accounting_rule',
      saved.id,
      meta,
      {
        versionNumber: latestVersion.versionNumber,
        versionId: latestVersion.versionId,
        approvalNote: parsed.data.approvalNote,
      },
    );
    return saved;
  }

  private async getPublishedRuleVersions(
    tenantId: string,
    companyId: string,
  ): Promise<AccountingRuleVersion[]> {
    const records = await this.store.listRules(tenantId, companyId);
    const active: AccountingRuleVersion[] = [];
    for (const rule of records) {
      if (rule.status !== 'PUBLISHED' || !rule.publishedVersionId) continue;
      const version = rule.versions.find(
        (v) => v.versionId === rule.publishedVersionId && v.status === 'PUBLISHED',
      );
      if (version) {
        active.push(version);
      }
    }
    return active;
  }

  async dryRunRule(
    ctx: AuthenticatedContext,
    companyId: string,
    rawBody: unknown,
  ): Promise<DryRunEvaluationResult> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const parsed = dryRunAccountingRuleInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_DRY_RUN_INPUT',
        message: 'Dry-run isteği doğrulanamadı.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }

    const [chartOfAccounts, existingPublishedRules, counterparties, itemCards, settings] =
      await Promise.all([
        this.store.listAccounts(ctx.tenantId, companyId),
        this.getPublishedRuleVersions(ctx.tenantId, companyId),
        this.store.listCounterparties(ctx.tenantId, companyId),
        this.store.listItemCards(ctx.tenantId, companyId),
        this.ensureSettings(ctx.tenantId, companyId),
      ]);

    const nowIso = this.config.now().toISOString();
    const candidate = parsed.data.candidateRule;
    const candidateVersion: AccountingRuleVersion = {
      versionId: randomUUID(),
      ruleId: randomUUID(),
      versionNumber: 1,
      status: 'DRAFT',
      name: candidate.name,
      description: candidate.description,
      ruleType: candidate.ruleType,
      priority: candidate.priority,
      effectiveFrom: candidate.effectiveFrom,
      effectiveTo: candidate.effectiveTo,
      conditions: candidate.conditions,
      actions: candidate.actions,
      changeReason: candidate.changeReason,
      smmmSignoffStatus: 'PENDING_SMMM_APPROVAL',
      createdByUserId: ctx.userId,
      createdAt: nowIso,
      approvedByUserId: null,
      approvedAt: null,
      approvalNote: null,
    };

    return evaluateDryRunRule({
      candidateRule: candidateVersion,
      existingPublishedRules,
      sampleDocuments: parsed.data.sampleDocuments,
      chartOfAccounts,
      counterparties,
      itemCards,
      settings,
    });
  }

  async evaluateDocument(
    ctx: AuthenticatedContext,
    companyId: string,
    rawBody: unknown,
  ): Promise<AccountingRuleEvaluationResult> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const parsed = accountingRuleEvalDocumentInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_EVAL_DOCUMENT_INPUT',
        message: 'Kural değerlendirme belgesi doğrulanamadı.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }

    const [chartOfAccounts, publishedRules, counterparties, itemCards, settings] =
      await Promise.all([
        this.store.listAccounts(ctx.tenantId, companyId),
        this.getPublishedRuleVersions(ctx.tenantId, companyId),
        this.store.listCounterparties(ctx.tenantId, companyId),
        this.store.listItemCards(ctx.tenantId, companyId),
        this.ensureSettings(ctx.tenantId, companyId),
      ]);

    return evaluateAccountingRules({
      document: parsed.data,
      chartOfAccounts,
      rules: publishedRules,
      counterparties,
      itemCards,
      settings,
    });
  }

  // -------------------------------------------------------------------------
  // Onaylı Kullanıcı Düzeltmelerinden Kural Önerisi (Asla Otomatik Kural Yok)
  // -------------------------------------------------------------------------

  async recordApprovedCorrection(
    ctx: AuthenticatedContext,
    companyId: string,
    rawBody: unknown,
    meta: RequestMeta,
  ): Promise<ApprovedAccountCorrectionRecord> {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const parsed = recordApprovedCorrectionInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_APPROVED_CORRECTION_INPUT',
        message: 'Onaylı hesap düzeltmesi doğrulanamadı.',
        details: parsed.error.issues.map((i) => ({ field: i.path.join('.'), reason: i.message })),
      });
    }
    const input = parsed.data;
    const acc = await this.store.findAccountByCode(
      ctx.tenantId,
      companyId,
      input.selectedAccountCode,
    );
    if (!acc || !acc.isActive || !acc.isPostable) {
      throw new BadRequestException({
        code: 'SELECTED_ACCOUNT_NOT_USABLE',
        message: `Seçilen hesap kodu (${input.selectedAccountCode}) aktif ve çalışır bir muavin hesap değil.`,
      });
    }

    const record: ApprovedAccountCorrectionRecord = {
      id: randomUUID(),
      tenantId: ctx.tenantId,
      companyId,
      documentId: input.documentId,
      lineNumber: input.lineNumber,
      documentCategory: input.documentCategory,
      invoiceDirection: input.invoiceDirection,
      supplierTaxNumber: input.supplierTaxNumber ?? null,
      descriptionSample: input.descriptionSample,
      selectedAccountCode: input.selectedAccountCode,
      previousAccountCode: input.previousAccountCode,
      vatRate: input.vatRate ?? null,
      lineAmount: input.lineAmount ?? null,
      reason: input.reason,
      approvedByUserId: ctx.userId,
      createdAt: this.config.now().toISOString(),
    };

    const saved = await this.store.saveApprovedCorrection(record);
    await this.recordAudit(
      ctx,
      companyId,
      'accounting_rule.correction.recorded',
      'approved_account_correction',
      saved.id,
      meta,
      {
        selectedAccountCode: saved.selectedAccountCode,
        documentCategory: saved.documentCategory,
      },
    );
    return saved;
  }

  async generateRuleSuggestions(
    ctx: AuthenticatedContext,
    companyId: string,
    rawBody: unknown,
    meta: RequestMeta,
  ) {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const parsed = generateRuleSuggestionsInputSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_SUGGESTION_GENERATE_INPUT',
        message: 'Kural önerisi parametreleri geçersiz.',
      });
    }

    const corrections = await this.store.listApprovedCorrections(ctx.tenantId, companyId);
    const generated = generateRuleSuggestionsFromCorrections({
      tenantId: ctx.tenantId,
      companyId,
      corrections,
      minOccurrences: parsed.data.minOccurrences,
      nowIso: this.config.now().toISOString(),
    });

    const stored: RuleSuggestionRecord[] = [];
    for (const suggestion of generated) {
      stored.push(await this.store.upsertRuleSuggestion(suggestion));
    }

    await this.recordAudit(
      ctx,
      companyId,
      'accounting_rule.suggestions.generated',
      'rule_suggestion',
      companyId,
      meta,
      {
        generatedCount: stored.length,
        autoCreatedRules: 0,
      },
    );

    return {
      autoCreatedRules: 0,
      suggestions: stored,
    };
  }

  async listRuleSuggestions(ctx: AuthenticatedContext, companyId: string) {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    return {
      suggestions: await this.store.listRuleSuggestions(ctx.tenantId, companyId),
    };
  }

  async decideRuleSuggestion(
    ctx: AuthenticatedContext,
    companyId: string,
    suggestionId: string,
    rawBody: unknown,
    meta: RequestMeta,
  ) {
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const suggestion = await this.store.findRuleSuggestionById(
      ctx.tenantId,
      companyId,
      suggestionId,
    );
    if (!suggestion) {
      throw new NotFoundException({
        code: 'RULE_SUGGESTION_NOT_FOUND',
        message: 'Kural önerisi bulunamadı.',
      });
    }
    if (suggestion.status !== 'PENDING_REVIEW') {
      throw new ConflictException({
        code: 'RULE_SUGGESTION_ALREADY_DECIDED',
        message: 'Bu kural önerisi için karar daha önce verilmiş.',
      });
    }

    const parsed = ruleSuggestionDecisionInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'INVALID_SUGGESTION_DECISION_INPUT',
        message: 'Kural önerisi kararı geçersiz.',
      });
    }
    const input = parsed.data;
    const nowIso = this.config.now().toISOString();

    let createdDraftRule: AccountingRuleRecord | null = null;
    if (input.decision === 'ACCEPT_AS_DRAFT') {
      // Yalnızca DRAFT kural oluşturur; aktif yayınlama için ayrı `rules:publish` onayı zorunludur!
      createdDraftRule = await this.createRuleDraft(
        ctx,
        companyId,
        {
          name: suggestion.suggestedName,
          description: suggestion.explanationTr,
          ruleType: suggestion.suggestedRuleType,
          priority: input.priority ?? 80,
          effectiveFrom: input.effectiveFrom ?? nowIso.slice(0, 10),
          effectiveTo: null,
          conditions: suggestion.suggestedConditions,
          actions: suggestion.suggestedActions,
          changeReason: `Kural önerisi kabulü (taslak): ${input.reason}`,
        },
        meta,
      );
    }

    const updatedSuggestion: RuleSuggestionRecord = {
      ...suggestion,
      status: input.decision === 'ACCEPT_AS_DRAFT' ? 'ACCEPTED_AS_DRAFT' : 'REJECTED',
      decidedByUserId: ctx.userId,
      decidedAt: nowIso,
      decisionReason: input.reason,
      createdDraftRuleId: createdDraftRule?.id ?? null,
      updatedAt: nowIso,
    };

    const saved = await this.store.upsertRuleSuggestion(updatedSuggestion);
    await this.recordAudit(
      ctx,
      companyId,
      `accounting_rule.suggestion.${input.decision.toLowerCase()}`,
      'rule_suggestion',
      saved.id,
      meta,
      {
        decision: input.decision,
        createdDraftRuleId: saved.createdDraftRuleId,
      },
    );

    return {
      suggestion: saved,
      createdDraftRule,
    };
  }
}
