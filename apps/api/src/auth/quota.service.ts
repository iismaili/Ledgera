import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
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

export interface QuotaCheckResult {
  readonly allowed: boolean;
  readonly periodYm: string;
  readonly effectiveMonthlyDocQuota: number;
  readonly currentDocsUsed: number;
  readonly dailyHardBudgetUsd: string;
  readonly monthlyHardBudgetUsd: string;
  readonly currentSpentUsd: string;
  readonly budgetAlertTriggered: boolean;
  readonly externalAiEnabled: boolean;
}

@Injectable()
export class QuotaService {
  constructor(
    @Inject(IDENTITY_STORE_TOKEN) private readonly store: IdentityStore,
    @Inject(AUDIT_SERVICE_TOKEN) private readonly audit: AuditService,
    @Inject(CRYPTO_SERVICE_TOKEN) private readonly crypto: CryptoService,
    @Inject(AUTH_CONFIG_TOKEN) private readonly config: AuthRuntimeConfig,
  ) {}

  private currentPeriodYm(): string {
    const now = this.config.now();
    const year = now.getUTCFullYear();
    const month = String(now.getUTCMonth() + 1).padStart(2, '0');
    return `${year}-${month}`;
  }

  private resolveMonthlyHardBudget(tenant: {
    dailyAiHardBudgetUsd: string;
    monthlyAiHardBudgetUsd?: string;
  }): Money {
    if (tenant.monthlyAiHardBudgetUsd !== undefined) {
      return Money.fromString(tenant.monthlyAiHardBudgetUsd, 'USD');
    }
    return Money.fromMinorUnits(
      Money.fromString(tenant.dailyAiHardBudgetUsd, 'USD').toMinorUnits() * 30n,
      'USD',
    );
  }

  async getTenantQuotaSnapshot(ctx: AuthenticatedContext) {
    const tenant = await this.store.findTenantById(ctx.tenantId);
    if (!tenant) {
      throw new NotFoundException({ code: 'TENANT_NOT_FOUND', message: 'Ofis bulunamadı.' });
    }
    const periodYm = this.currentPeriodYm();
    const usages = await this.store.listTenantQuotaUsages(ctx.tenantId, periodYm);
    const totalDocsUsed = usages.reduce((acc, u) => acc + u.docsUsed, 0);
    const totalSpent = usages.reduce(
      (acc, u) => acc.add(Money.fromString(u.spentUsd, 'USD')),
      Money.zero('USD'),
    );
    const monthlyBudget = this.resolveMonthlyHardBudget(tenant);

    return {
      tenantId: tenant.id,
      planCode: tenant.planCode,
      periodYm,
      externalAiEnabled: tenant.externalAiEnabled,
      monthlyAiDocQuota: tenant.monthlyAiDocQuota,
      dailyAiHardBudgetUsd: Money.fromString(tenant.dailyAiHardBudgetUsd, 'USD').toFixed(),
      monthlyAiHardBudgetUsd: monthlyBudget.toFixed(),
      totalDocsUsed,
      totalSpentUsd: totalSpent.toFixed(),
      companyUsages: usages.map((u) => ({
        companyId: u.companyId,
        docsUsed: u.docsUsed,
        spentUsd: Money.fromString(u.spentUsd, 'USD').toFixed(),
      })),
    };
  }

  async updateTenantQuotaPolicy(
    ctx: AuthenticatedContext,
    input: {
      planCode?: string;
      monthlyAiDocQuota?: number;
      dailyAiHardBudgetUsd?: string;
      monthlyAiHardBudgetUsd?: string;
      externalAiEnabled?: boolean;
    },
    meta: RequestMeta,
  ) {
    if (
      input.monthlyAiDocQuota !== undefined &&
      (!Number.isInteger(input.monthlyAiDocQuota) || input.monthlyAiDocQuota < 0)
    ) {
      throw new BadRequestException({
        code: 'INVALID_QUOTA',
        message: 'Aylık AI belge kotası 0 veya pozitif tam sayı olmalıdır.',
      });
    }

    let normalizedBudget: string | undefined;
    if (input.dailyAiHardBudgetUsd !== undefined) {
      const parsedBudget = Money.fromString(input.dailyAiHardBudgetUsd, 'USD');
      if (parsedBudget.isNegative()) {
        throw new BadRequestException({
          code: 'INVALID_BUDGET',
          message: 'Günlük AI bütçe tavanı negatif olamaz.',
        });
      }
      normalizedBudget = parsedBudget.toFixed();
    }

    let normalizedMonthlyBudget: string | undefined;
    if (input.monthlyAiHardBudgetUsd !== undefined) {
      const parsedMonthly = Money.fromString(input.monthlyAiHardBudgetUsd, 'USD');
      if (parsedMonthly.isNegative()) {
        throw new BadRequestException({
          code: 'INVALID_MONTHLY_BUDGET',
          message: 'Aylık AI bütçe tavanı negatif olamaz.',
        });
      }
      normalizedMonthlyBudget = parsedMonthly.toFixed();
    }

    const updated = await this.store.updateTenant(ctx.tenantId, {
      ...(input.planCode ? { planCode: input.planCode.trim() } : {}),
      ...(input.monthlyAiDocQuota !== undefined
        ? { monthlyAiDocQuota: input.monthlyAiDocQuota }
        : {}),
      ...(normalizedBudget !== undefined ? { dailyAiHardBudgetUsd: normalizedBudget } : {}),
      ...(normalizedMonthlyBudget !== undefined
        ? { monthlyAiHardBudgetUsd: normalizedMonthlyBudget }
        : {}),
      ...(input.externalAiEnabled !== undefined
        ? { externalAiEnabled: input.externalAiEnabled }
        : {}),
      updatedAt: this.config.now(),
    });

    if (!updated) {
      throw new NotFoundException({ code: 'TENANT_NOT_FOUND', message: 'Ofis bulunamadı.' });
    }

    const effectiveMonthlyBudget = this.resolveMonthlyHardBudget(updated).toFixed();

    await this.audit.record({
      tenantId: ctx.tenantId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'tenant.quota_policy.updated',
      resourceType: 'tenant',
      resourceId: ctx.tenantId,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      metadata: {
        planCode: updated.planCode,
        monthlyAiDocQuota: updated.monthlyAiDocQuota,
        dailyAiHardBudgetUsd: updated.dailyAiHardBudgetUsd,
        monthlyAiHardBudgetUsd: effectiveMonthlyBudget,
        externalAiEnabled: updated.externalAiEnabled,
      },
    });

    return {
      tenantId: updated.id,
      planCode: updated.planCode,
      monthlyAiDocQuota: updated.monthlyAiDocQuota,
      dailyAiHardBudgetUsd: updated.dailyAiHardBudgetUsd,
      monthlyAiHardBudgetUsd: effectiveMonthlyBudget,
      externalAiEnabled: updated.externalAiEnabled,
    };
  }

  /**
   * Yetki katmanında tenant/firma AI/OCR kota, bütçe ve KVKK işleme kısıtı doğrulaması.
   * Tüm parasal karşılaştırmalar `@ledgera/money` Decimal aritmetiğiyle yapılır.
   */
  async authorizeExternalAiUsage(
    ctx: AuthenticatedContext,
    companyId: string,
    input: { requestedDocs: number; estimatedCostUsd: string; consume?: boolean },
    meta: RequestMeta,
  ): Promise<QuotaCheckResult> {
    if (!Number.isInteger(input.requestedDocs) || input.requestedDocs <= 0) {
      throw new BadRequestException({
        code: 'INVALID_REQUESTED_DOCS',
        message: 'Talep edilen belge sayısı pozitif tam sayı olmalıdır.',
      });
    }

    const estimatedCost = Money.fromString(input.estimatedCostUsd, 'USD');
    if (estimatedCost.isNegative()) {
      throw new BadRequestException({
        code: 'INVALID_ESTIMATED_COST',
        message: 'Tahmini maliyet negatif olamaz.',
      });
    }

    const tenant = await this.store.findTenantById(ctx.tenantId);
    const company = await this.store.findCompanyInTenant(ctx.tenantId, companyId);
    const user = await this.store.findUserById(ctx.userId);
    if (!tenant || !company || !user) {
      throw new NotFoundException({ code: 'COMPANY_NOT_FOUND', message: 'Firma bulunamadı.' });
    }

    if (company.processingRestricted || user.processingRestricted) {
      await this.audit.record({
        tenantId: ctx.tenantId,
        companyId: company.id,
        actorUserId: ctx.userId,
        actorRole: ctx.tenantRole,
        action: 'quota.external_ai.denied',
        resourceType: 'company',
        resourceId: company.id,
        outcome: 'denied',
        reasonCode: 'PROCESSING_RESTRICTED',
        correlationId: meta.correlationId,
        sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
        userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      });
      throw new ForbiddenException({
        code: 'PROCESSING_RESTRICTED',
        message: 'KVKK işleme kısıtı nedeniyle otomatik AI/OCR işleme engellendi.',
      });
    }

    const effectiveExternalAiEnabled =
      company.externalAiEnabledOverride !== null
        ? company.externalAiEnabledOverride && tenant.externalAiEnabled
        : tenant.externalAiEnabled;

    if (!effectiveExternalAiEnabled) {
      await this.audit.record({
        tenantId: ctx.tenantId,
        companyId: company.id,
        actorUserId: ctx.userId,
        actorRole: ctx.tenantRole,
        action: 'quota.external_ai.denied',
        resourceType: 'company',
        resourceId: company.id,
        outcome: 'denied',
        reasonCode: 'EXTERNAL_AI_DISABLED',
        correlationId: meta.correlationId,
        sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
        userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      });
      throw new ForbiddenException({
        code: 'EXTERNAL_AI_DISABLED',
        message: 'Bu ofis veya firma için harici AI/OCR çağrısı kapalıdır.',
      });
    }

    const periodYm = this.currentPeriodYm();
    const now = this.config.now();
    const companyUsage = await this.store.getOrCreateQuotaUsage(
      ctx.tenantId,
      company.id,
      periodYm,
      now,
    );
    const tenantUsages = await this.store.listTenantQuotaUsages(ctx.tenantId, periodYm);
    const tenantTotalDocs = tenantUsages.reduce((acc, u) => acc + u.docsUsed, 0);
    const tenantTotalSpent = tenantUsages.reduce(
      (acc, u) => acc.add(Money.fromString(u.spentUsd, 'USD')),
      Money.zero('USD'),
    );

    const effectiveCompanyQuota = company.monthlyAiDocQuotaOverride ?? tenant.monthlyAiDocQuota;
    if (
      companyUsage.docsUsed + input.requestedDocs > effectiveCompanyQuota ||
      tenantTotalDocs + input.requestedDocs > tenant.monthlyAiDocQuota
    ) {
      await this.audit.record({
        tenantId: ctx.tenantId,
        companyId: company.id,
        actorUserId: ctx.userId,
        actorRole: ctx.tenantRole,
        action: 'quota.external_ai.denied',
        resourceType: 'company',
        resourceId: company.id,
        outcome: 'denied',
        reasonCode: 'AI_QUOTA_EXCEEDED',
        correlationId: meta.correlationId,
        sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
        userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      });
      throw new HttpException(
        {
          code: 'AI_QUOTA_EXCEEDED',
          message: 'Aylık AI/OCR belge kotası aşıldı.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const hardBudget = Money.fromString(tenant.dailyAiHardBudgetUsd, 'USD');
    const monthlyHardBudget = this.resolveMonthlyHardBudget(tenant);
    const projectedSpent = tenantTotalSpent.add(estimatedCost);
    if (
      projectedSpent.toMinorUnits() > hardBudget.toMinorUnits() ||
      projectedSpent.toMinorUnits() > monthlyHardBudget.toMinorUnits()
    ) {
      const monthlyExceeded = projectedSpent.toMinorUnits() > monthlyHardBudget.toMinorUnits();
      const reasonCode = monthlyExceeded ? 'AI_MONTHLY_BUDGET_EXCEEDED' : 'AI_BUDGET_EXCEEDED';
      await this.audit.record({
        tenantId: ctx.tenantId,
        companyId: company.id,
        actorUserId: ctx.userId,
        actorRole: ctx.tenantRole,
        action: 'ai.budget.hard_cap_exceeded',
        resourceType: 'company',
        resourceId: company.id,
        outcome: 'denied',
        reasonCode,
        correlationId: meta.correlationId,
        sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
        userAgentHash: this.crypto.sha256Hex(meta.userAgent),
        metadata: {
          dailyHardBudgetUsd: hardBudget.toFixed(),
          monthlyHardBudgetUsd: monthlyHardBudget.toFixed(),
          projectedSpentUsd: projectedSpent.toFixed(),
        },
      });
      throw new HttpException(
        {
          code: reasonCode,
          message: monthlyExceeded
            ? 'Aylık AI maliyet sert bütçe tavanı aşıldı.'
            : 'Günlük AI maliyet sert bütçe tavanı aşıldı.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const dailyMinor = hardBudget.toMinorUnits();
    const monthlyMinor = monthlyHardBudget.toMinorUnits();
    const projectedMinor = projectedSpent.toMinorUnits();
    const dailyAlertHit = dailyMinor > 0n && projectedMinor * 100n >= dailyMinor * 80n;
    const monthlyAlertHit = monthlyMinor > 0n && projectedMinor * 100n >= monthlyMinor * 80n;
    const budgetAlertTriggered = dailyAlertHit || monthlyAlertHit;

    let finalDocsUsed = companyUsage.docsUsed;
    let finalSpent = Money.fromString(companyUsage.spentUsd, 'USD');
    if (input.consume) {
      finalDocsUsed += input.requestedDocs;
      finalSpent = finalSpent.add(estimatedCost);
      await this.store.updateQuotaUsage(
        ctx.tenantId,
        company.id,
        periodYm,
        finalDocsUsed,
        finalSpent.toFixed(),
        now,
      );
    }

    if (budgetAlertTriggered) {
      await this.audit.record({
        tenantId: ctx.tenantId,
        companyId: company.id,
        actorUserId: ctx.userId,
        actorRole: ctx.tenantRole,
        action: 'ai.budget.warning',
        resourceType: 'tenant',
        resourceId: ctx.tenantId,
        outcome: 'success',
        reasonCode: 'AI_BUDGET_THRESHOLD_80_PCT',
        correlationId: meta.correlationId,
        sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
        userAgentHash: this.crypto.sha256Hex(meta.userAgent),
        metadata: {
          dailyHardBudgetUsd: hardBudget.toFixed(),
          monthlyHardBudgetUsd: monthlyHardBudget.toFixed(),
          projectedSpentUsd: projectedSpent.toFixed(),
        },
      });
    }

    return {
      allowed: true,
      periodYm,
      effectiveMonthlyDocQuota: effectiveCompanyQuota,
      currentDocsUsed: finalDocsUsed,
      dailyHardBudgetUsd: hardBudget.toFixed(),
      monthlyHardBudgetUsd: monthlyHardBudget.toFixed(),
      currentSpentUsd: finalSpent.toFixed(),
      budgetAlertTriggered,
      externalAiEnabled: true,
    };
  }
}
