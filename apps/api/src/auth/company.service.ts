import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Money } from '@ledgera/money';
import { AuditService } from '../audit/audit.service.js';
import { assertScopedStorageObjectKey } from '../database/rls.js';
import type { RequestMeta } from './auth.service.js';
import {
  AUDIT_SERVICE_TOKEN,
  AUTH_CONFIG_TOKEN,
  CRYPTO_SERVICE_TOKEN,
  IDENTITY_STORE_TOKEN,
  RATE_LIMIT_SERVICE_TOKEN,
  type AuthRuntimeConfig,
  type AuthenticatedContext,
  type CompanyFileMetadataRecord,
  type CompanyMembershipRecord,
  type CompanyRecord,
} from './auth.types.js';
import { CryptoService } from './crypto.service.js';
import type { IdentityStore } from './identity.store.js';
import { AUTH_RATE_LIMITS, RateLimitService } from './rate-limit.service.js';
import { evaluatePermission } from './rbac.policy.js';

function sanitizeFileName(raw: string): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/\.+/g, '.')
    .slice(0, 120);
  if (!cleaned || cleaned === '.' || cleaned.startsWith('.')) {
    return 'document.bin';
  }
  return cleaned;
}

@Injectable()
export class CompanyService {
  constructor(
    @Inject(IDENTITY_STORE_TOKEN) private readonly store: IdentityStore,
    @Inject(AUDIT_SERVICE_TOKEN) private readonly audit: AuditService,
    @Inject(CRYPTO_SERVICE_TOKEN) private readonly crypto: CryptoService,
    @Inject(RATE_LIMIT_SERVICE_TOKEN) private readonly rateLimit: RateLimitService,
    @Inject(AUTH_CONFIG_TOKEN) private readonly config: AuthRuntimeConfig,
  ) {}

  async listAccessibleCompanies(ctx: AuthenticatedContext) {
    const tenantCompanies = await this.store.listCompaniesInTenant(ctx.tenantId);
    const membershipByCompany = new Map(
      ctx.companyMemberships.filter((m) => m.status === 'ACTIVE').map((m) => [m.companyId, m]),
    );

    const visible =
      ctx.tenantRole === 'TENANT_ADMIN'
        ? tenantCompanies
        : tenantCompanies.filter((c) => membershipByCompany.has(c.id));

    return visible.map((company) => ({
      ...this.serializeCompany(company),
      myCompanyRole: membershipByCompany.get(company.id)?.role ?? null,
    }));
  }

  async getCompanyDetail(ctx: AuthenticatedContext, companyId: string) {
    const company = await this.store.findCompanyInTenant(ctx.tenantId, companyId);
    if (!company) {
      throw new NotFoundException({
        code: 'COMPANY_NOT_FOUND',
        message: 'Firma bulunamadı.',
      });
    }
    return this.serializeCompany(company);
  }

  async createCompany(
    ctx: AuthenticatedContext,
    input: {
      code: string;
      legalName: string;
      taxNumber: string;
      defaultCurrency?: string;
      approvalThreshold?: string;
      monthlyAiDocQuotaOverride?: number | null;
      externalAiEnabledOverride?: boolean | null;
    },
    meta: RequestMeta,
  ) {
    const code = (input.code ?? '').trim();
    const legalName = (input.legalName ?? '').trim();
    const taxNumber = (input.taxNumber ?? '').trim();
    if (!code || !legalName || !/^\d{10,11}$/.test(taxNumber)) {
      throw new BadRequestException({
        code: 'INVALID_COMPANY_PAYLOAD',
        message: 'Firma kodu, unvanı ve 10/11 haneli VKN/TCKN zorunludur.',
      });
    }

    const currency = (input.defaultCurrency ?? 'TRY').trim().toUpperCase();
    const threshold = Money.fromString(input.approvalThreshold ?? '0.00', currency);
    if (threshold.isNegative()) {
      throw new BadRequestException({
        code: 'INVALID_APPROVAL_THRESHOLD',
        message: 'Onay eşiği negatif olamaz.',
      });
    }

    const now = this.config.now();
    const record: CompanyRecord = {
      id: randomUUID(),
      tenantId: ctx.tenantId,
      code,
      legalName,
      taxNumber,
      defaultCurrency: currency,
      approvalThreshold: threshold.toFixed(),
      monthlyAiDocQuotaOverride: input.monthlyAiDocQuotaOverride ?? null,
      externalAiEnabledOverride: input.externalAiEnabledOverride ?? null,
      legalHold: false,
      retentionUntil: null,
      processingRestricted: false,
      status: 'ACTIVE',
      createdAt: now,
      updatedAt: now,
    };

    const created = await this.store.createCompany(record);
    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId: created.id,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'company.created',
      resourceType: 'company',
      resourceId: created.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
    });

    return this.serializeCompany(created);
  }

  async updateCompany(
    ctx: AuthenticatedContext,
    companyId: string,
    input: {
      legalName?: string;
      approvalThreshold?: string;
      monthlyAiDocQuotaOverride?: number | null;
      externalAiEnabledOverride?: boolean | null;
      legalHold?: boolean;
      retentionUntil?: string | null;
    },
    meta: RequestMeta,
  ) {
    const existing = await this.store.findCompanyInTenant(ctx.tenantId, companyId);
    if (!existing) {
      throw new NotFoundException({
        code: 'COMPANY_NOT_FOUND',
        message: 'Firma bulunamadı.',
      });
    }

    let normalizedThreshold: string | undefined;
    if (input.approvalThreshold !== undefined) {
      const parsed = Money.fromString(input.approvalThreshold, existing.defaultCurrency);
      if (parsed.isNegative()) {
        throw new BadRequestException({
          code: 'INVALID_APPROVAL_THRESHOLD',
          message: 'Onay eşiği negatif olamaz.',
        });
      }
      normalizedThreshold = parsed.toFixed();
    }

    const updated = await this.store.updateCompanyInTenant(ctx.tenantId, companyId, {
      ...(input.legalName ? { legalName: input.legalName.trim() } : {}),
      ...(normalizedThreshold !== undefined ? { approvalThreshold: normalizedThreshold } : {}),
      ...(input.monthlyAiDocQuotaOverride !== undefined
        ? { monthlyAiDocQuotaOverride: input.monthlyAiDocQuotaOverride }
        : {}),
      ...(input.externalAiEnabledOverride !== undefined
        ? { externalAiEnabledOverride: input.externalAiEnabledOverride }
        : {}),
      ...(input.legalHold !== undefined ? { legalHold: input.legalHold } : {}),
      ...(input.retentionUntil !== undefined
        ? { retentionUntil: input.retentionUntil ? new Date(input.retentionUntil) : null }
        : {}),
      updatedAt: this.config.now(),
    });

    if (!updated) {
      throw new NotFoundException({ code: 'COMPANY_NOT_FOUND', message: 'Firma bulunamadı.' });
    }

    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId: updated.id,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'company.updated',
      resourceType: 'company',
      resourceId: updated.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
    });

    return this.serializeCompany(updated);
  }

  async archiveCompany(ctx: AuthenticatedContext, companyId: string, meta: RequestMeta) {
    const existing = await this.store.findCompanyInTenant(ctx.tenantId, companyId);
    if (!existing) {
      throw new NotFoundException({
        code: 'COMPANY_NOT_FOUND',
        message: 'Firma bulunamadı.',
      });
    }

    if (existing.legalHold) {
      throw new ConflictException({
        code: 'LEGAL_HOLD_ACTIVE',
        message: 'Yasal saklama kilidi aktif olan firma arşivlenemez/silinemez.',
      });
    }

    const archived = await this.store.archiveCompanyInTenant(
      ctx.tenantId,
      companyId,
      this.config.now(),
    );
    if (!archived) {
      throw new NotFoundException({ code: 'COMPANY_NOT_FOUND', message: 'Firma bulunamadı.' });
    }

    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId: archived.id,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'company.archived',
      resourceType: 'company',
      resourceId: archived.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
    });

    return this.serializeCompany(archived);
  }

  async registerFileMetadata(
    ctx: AuthenticatedContext,
    companyId: string,
    input: {
      fileName: string;
      mimeType: string;
      sizeBytes: number;
      sha256: string;
      quarantined?: boolean;
    },
    meta: RequestMeta,
  ) {
    const company = await this.store.findCompanyInTenant(ctx.tenantId, companyId);
    if (!company || company.status !== 'ACTIVE') {
      throw new NotFoundException({ code: 'COMPANY_NOT_FOUND', message: 'Firma bulunamadı.' });
    }

    if (!/^[a-f0-9]{64}$/i.test(input.sha256 ?? '')) {
      throw new BadRequestException({
        code: 'INVALID_SHA256',
        message: 'Geçerli 64 karakterli SHA-256 özeti gereklidir.',
      });
    }

    const fileId = randomUUID();
    const safeFileName = sanitizeFileName(input.fileName ?? 'document.xml');
    const storageObjectKey = assertScopedStorageObjectKey(
      ctx.tenantId,
      company.id,
      `tenants/${ctx.tenantId}/companies/${company.id}/${fileId}/${randomUUID()}`,
    );

    const record: CompanyFileMetadataRecord = {
      id: fileId,
      tenantId: ctx.tenantId,
      companyId: company.id,
      uploadedByUserId: ctx.userId,
      storageBucket: input.quarantined ? 'ledgera-quarantine' : 'ledgera-documents',
      storageObjectKey,
      safeFileName,
      mimeType: input.mimeType,
      sizeBytes: Math.max(0, Math.floor(input.sizeBytes)),
      sha256: input.sha256.toLowerCase(),
      quarantined: Boolean(input.quarantined),
      legalHold: false,
      deletedAt: null,
      createdAt: this.config.now(),
    };

    const created = await this.store.createCompanyFile(record);
    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId: company.id,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'company.file.registered',
      resourceType: 'company_file',
      resourceId: created.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      metadata: { quarantined: created.quarantined, mimeType: created.mimeType },
    });

    return this.serializeFile(created);
  }

  async listCompanyFiles(ctx: AuthenticatedContext, companyId: string) {
    const company = await this.store.findCompanyInTenant(ctx.tenantId, companyId);
    if (!company) {
      throw new NotFoundException({ code: 'COMPANY_NOT_FOUND', message: 'Firma bulunamadı.' });
    }
    const files = await this.store.listCompanyFilesInTenant(ctx.tenantId, companyId);
    return files.map((f) => this.serializeFile(f));
  }

  async authorizeFileAccess(
    ctx: AuthenticatedContext,
    companyId: string,
    fileId: string,
    meta: RequestMeta,
  ) {
    const rateCheck = this.rateLimit.consume(
      `file_access:user:${ctx.userId}`,
      AUTH_RATE_LIMITS.fileAccessUser,
    );
    if (!rateCheck.allowed) {
      throw new HttpException(
        {
          code: 'FILE_ACCESS_RATE_LIMITED',
          message: 'Çok fazla dosya erişim isteği. Lütfen bekleyin.',
          retryAfterSeconds: rateCheck.retryAfterSeconds,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const file = await this.store.findCompanyFileInTenant(ctx.tenantId, companyId, fileId);
    if (!file || file.deletedAt !== null) {
      await this.audit.record({
        tenantId: ctx.tenantId,
        companyId,
        actorUserId: ctx.userId,
        actorRole: ctx.tenantRole,
        action: 'company.file.access_denied',
        resourceType: 'company_file',
        resourceId: fileId,
        outcome: 'denied',
        reasonCode: 'FILE_NOT_FOUND',
        correlationId: meta.correlationId,
        sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
        userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      });
      throw new NotFoundException({
        code: 'FILE_NOT_FOUND',
        message: 'Dosya bulunamadı.',
      });
    }

    if (file.quarantined) {
      await this.audit.record({
        tenantId: ctx.tenantId,
        companyId,
        actorUserId: ctx.userId,
        actorRole: ctx.tenantRole,
        action: 'company.file.access_denied',
        resourceType: 'company_file',
        resourceId: file.id,
        outcome: 'denied',
        reasonCode: 'QUARANTINED_FILE_BLOCKED',
        correlationId: meta.correlationId,
        sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
        userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      });
      throw new ForbiddenException({
        code: 'QUARANTINED_FILE_BLOCKED',
        message: 'Karantinadaki dosyalar indirilemez.',
      });
    }

    const verifiedKey = assertScopedStorageObjectKey(
      ctx.tenantId,
      companyId,
      file.storageObjectKey,
    );
    const expiresAt = new Date(this.config.now().getTime() + 120 * 1000);

    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'company.file.access_granted',
      resourceType: 'company_file',
      resourceId: file.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
    });

    return {
      fileId: file.id,
      storageBucket: file.storageBucket,
      storageObjectKey: verifiedKey,
      contentDisposition: `attachment; filename="${file.safeFileName}"`,
      contentType: file.mimeType,
      expiresInSeconds: 120,
      expiresAt: expiresAt.toISOString(),
    };
  }

  async deleteCompanyFile(
    ctx: AuthenticatedContext,
    companyId: string,
    fileId: string,
    meta: RequestMeta,
  ) {
    const file = await this.store.findCompanyFileInTenant(ctx.tenantId, companyId, fileId);
    if (!file || file.deletedAt !== null) {
      throw new NotFoundException({ code: 'FILE_NOT_FOUND', message: 'Dosya bulunamadı.' });
    }
    if (file.legalHold) {
      throw new ConflictException({
        code: 'LEGAL_HOLD_ACTIVE',
        message: 'Yasal saklama kilidi aktif olan dosya silinemez.',
      });
    }

    await this.store.softDeleteCompanyFileInTenant(
      ctx.tenantId,
      companyId,
      fileId,
      this.config.now(),
    );

    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'company.file.deleted',
      resourceType: 'company_file',
      resourceId: fileId,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
    });

    return { deleted: true, fileId };
  }

  async evaluateDraftApproval(
    ctx: AuthenticatedContext,
    companyId: string,
    membership: CompanyMembershipRecord | undefined,
    input: { amountDecimal: string; currency?: string },
    meta: RequestMeta,
  ) {
    const company = await this.store.findCompanyInTenant(ctx.tenantId, companyId);
    if (!company) {
      throw new NotFoundException({ code: 'COMPANY_NOT_FOUND', message: 'Firma bulunamadı.' });
    }

    const currency = (input.currency ?? company.defaultCurrency).toUpperCase();
    const parsedAmount = Money.fromString(input.amountDecimal, currency);
    const decision = evaluatePermission({
      tenantRole: ctx.tenantRole,
      companyMembership: membership,
      permission: 'draft:approve',
      amountDecimal: parsedAmount.toFixed(),
      currency,
    });

    if (!decision.allowed) {
      await this.audit.record({
        tenantId: ctx.tenantId,
        companyId,
        actorUserId: ctx.userId,
        actorRole: membership?.role ?? ctx.tenantRole,
        action: 'draft.approval_check.denied',
        resourceType: 'company',
        resourceId: companyId,
        outcome: 'denied',
        reasonCode: decision.reasonCode ?? 'FORBIDDEN',
        correlationId: meta.correlationId,
        sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
        userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      });
      throw new ForbiddenException({
        code: decision.reasonCode ?? 'FORBIDDEN',
        message: 'Bu tutar için fiş onay yetkiniz bulunmuyor.',
      });
    }

    return {
      authorized: true,
      companyId,
      role: membership?.role,
      amount: parsedAmount.toFixed(),
      currency,
    };
  }

  private serializeCompany(c: CompanyRecord) {
    return {
      id: c.id,
      tenantId: c.tenantId,
      code: c.code,
      legalName: c.legalName,
      taxNumber: c.taxNumber,
      defaultCurrency: c.defaultCurrency,
      approvalThreshold: c.approvalThreshold,
      monthlyAiDocQuotaOverride: c.monthlyAiDocQuotaOverride,
      externalAiEnabledOverride: c.externalAiEnabledOverride,
      legalHold: c.legalHold,
      retentionUntil: c.retentionUntil?.toISOString() ?? null,
      processingRestricted: c.processingRestricted,
      status: c.status,
    };
  }

  private serializeFile(f: CompanyFileMetadataRecord) {
    return {
      id: f.id,
      companyId: f.companyId,
      safeFileName: f.safeFileName,
      mimeType: f.mimeType,
      sizeBytes: f.sizeBytes,
      sha256: f.sha256,
      quarantined: f.quarantined,
      legalHold: f.legalHold,
      createdAt: f.createdAt.toISOString(),
    };
  }
}
