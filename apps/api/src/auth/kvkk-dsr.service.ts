import { randomUUID } from 'node:crypto';
import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import type { RequestMeta } from './auth.service.js';
import {
  AUDIT_SERVICE_TOKEN,
  AUTH_CONFIG_TOKEN,
  CRYPTO_SERVICE_TOKEN,
  IDENTITY_STORE_TOKEN,
  type AuthRuntimeConfig,
  type AuthenticatedContext,
  type DsrRequestRecord,
} from './auth.types.js';
import { CryptoService } from './crypto.service.js';
import type { IdentityStore } from './identity.store.js';

const KVKK_SLA_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

@Injectable()
export class KvkkDsrService {
  constructor(
    @Inject(IDENTITY_STORE_TOKEN) private readonly store: IdentityStore,
    @Inject(AUDIT_SERVICE_TOKEN) private readonly audit: AuditService,
    @Inject(CRYPTO_SERVICE_TOKEN) private readonly crypto: CryptoService,
    @Inject(AUTH_CONFIG_TOKEN) private readonly config: AuthRuntimeConfig,
  ) {}

  async listDsrRequests(ctx: AuthenticatedContext) {
    const items = await this.store.listDsrRequestsInTenant(ctx.tenantId);
    return items.map((r) => ({
      id: r.id,
      tenantId: r.tenantId,
      companyId: r.companyId,
      requestType: r.requestType,
      status: r.status,
      legalHoldApplied: r.legalHoldApplied,
      legalBasisNote: r.legalBasisNote,
      dueAt: r.dueAt.toISOString(),
      resolvedAt: r.resolvedAt?.toISOString() ?? null,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  /**
   * KVKK m.11 Erişim / Veri Dışa Aktarma uç noktası.
   * Yalnızca aktif tenant içindeki kayıtları kapsar; parola/MFA sırrı/oturum tokenı içermez.
   */
  async exportDataSubjectPackage(
    ctx: AuthenticatedContext,
    input: { subjectEmail: string; companyId?: string },
    meta: RequestMeta,
  ) {
    const normalizedEmail = (input.subjectEmail ?? '').trim().toLowerCase();
    if (!normalizedEmail || !normalizedEmail.includes('@')) {
      throw new BadRequestException({
        code: 'INVALID_SUBJECT_EMAIL',
        message: 'Geçerli bir ilgili kişi e-posta adresi girin.',
      });
    }

    const subject = await this.store.findUserByEmail(normalizedEmail);
    if (!subject) {
      throw new NotFoundException({
        code: 'DATA_SUBJECT_NOT_FOUND',
        message: 'Bu ofis kapsamında ilgili kişi kaydı bulunamadı.',
      });
    }

    const membership = await this.store.findTenantMembership(ctx.tenantId, subject.id);
    if (!membership) {
      throw new NotFoundException({
        code: 'DATA_SUBJECT_NOT_FOUND',
        message: 'Bu ofis kapsamında ilgili kişi kaydı bulunamadı.',
      });
    }

    const companyMemberships = await this.store.listUserCompanyMemberships(
      ctx.tenantId,
      subject.id,
    );
    const filteredCompanyMemberships = input.companyId
      ? companyMemberships.filter((cm) => cm.companyId === input.companyId)
      : companyMemberships;

    const uploadedFiles = [];
    for (const cm of filteredCompanyMemberships) {
      const files = await this.store.listCompanyFilesInTenant(ctx.tenantId, cm.companyId);
      for (const f of files) {
        if (f.uploadedByUserId === subject.id) {
          uploadedFiles.push({
            fileId: f.id,
            companyId: f.companyId,
            safeFileName: f.safeFileName,
            mimeType: f.mimeType,
            createdAt: f.createdAt.toISOString(),
          });
        }
      }
    }

    const now = this.config.now();
    const dsrRecord: DsrRequestRecord = {
      id: randomUUID(),
      tenantId: ctx.tenantId,
      companyId: input.companyId ?? null,
      actorUserId: ctx.userId,
      subjectUserId: subject.id,
      subjectEmailHash: this.crypto.sha256Hex(normalizedEmail),
      requestType: 'ACCESS_EXPORT',
      status: 'COMPLETED',
      legalHoldApplied: false,
      legalBasisNote: 'KVKK m.11 erişim ve bilgi talebi',
      dueAt: new Date(now.getTime() + KVKK_SLA_DAYS_MS),
      resolvedAt: now,
      createdAt: now,
    };
    await this.store.createDsrRequest(dsrRecord);

    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId: input.companyId ?? null,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'kvkk.dsr.access_exported',
      resourceType: 'dsr_request',
      resourceId: dsrRecord.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      metadata: { subjectUserId: subject.id },
    });

    return {
      dsrRequestId: dsrRecord.id,
      generatedAt: now.toISOString(),
      tenantId: ctx.tenantId,
      subject: {
        userId: subject.id,
        fullName: subject.fullName,
        status: subject.status,
        processingRestricted: subject.processingRestricted,
        createdAt: subject.createdAt.toISOString(),
      },
      tenantMembership: {
        role: membership.role,
        status: membership.status,
      },
      companyMemberships: filteredCompanyMemberships.map((cm) => ({
        companyId: cm.companyId,
        role: cm.role,
        status: cm.status,
      })),
      uploadedFiles,
    };
  }

  /**
   * KVKK m.11 Silme / Anonimleştirme uç noktası.
   * VUK/TTK yasal saklama kilidi (`legalHold` / `retentionUntil`) kontrol edilir;
   * kilit yoksa kullanıcı PII alanları anonimleştirilir, oturumları iptal edilir,
   * değiştirilemez audit log bütünlüğü korunur.
   */
  async eraseOrAnonymizeSubject(
    ctx: AuthenticatedContext,
    input: { subjectEmail: string; companyId?: string; legalBasisNote?: string },
    meta: RequestMeta,
  ) {
    const normalizedEmail = (input.subjectEmail ?? '').trim().toLowerCase();
    const subject = await this.store.findUserByEmail(normalizedEmail);
    if (!subject) {
      throw new NotFoundException({
        code: 'DATA_SUBJECT_NOT_FOUND',
        message: 'Bu ofis kapsamında ilgili kişi kaydı bulunamadı.',
      });
    }

    const membership = await this.store.findTenantMembership(ctx.tenantId, subject.id);
    if (!membership) {
      throw new NotFoundException({
        code: 'DATA_SUBJECT_NOT_FOUND',
        message: 'Bu ofis kapsamında ilgili kişi kaydı bulunamadı.',
      });
    }

    const now = this.config.now();
    const companyMemberships = await this.store.listUserCompanyMemberships(
      ctx.tenantId,
      subject.id,
    );

    let hasLegalHold = false;
    for (const cm of companyMemberships) {
      if (input.companyId && cm.companyId !== input.companyId) {
        continue;
      }
      const company = await this.store.findCompanyInTenant(ctx.tenantId, cm.companyId);
      if (
        company &&
        (company.legalHold ||
          (company.retentionUntil !== null && company.retentionUntil.getTime() > now.getTime()))
      ) {
        hasLegalHold = true;
        break;
      }
      const files = await this.store.listCompanyFilesInTenant(ctx.tenantId, cm.companyId);
      if (files.some((f) => f.uploadedByUserId === subject.id && f.legalHold)) {
        hasLegalHold = true;
        break;
      }
    }

    if (hasLegalHold) {
      const heldRecord: DsrRequestRecord = {
        id: randomUUID(),
        tenantId: ctx.tenantId,
        companyId: input.companyId ?? null,
        actorUserId: ctx.userId,
        subjectUserId: subject.id,
        subjectEmailHash: this.crypto.sha256Hex(normalizedEmail),
        requestType: 'ERASURE_ANONYMIZE',
        status: 'PARTIAL_LEGAL_HOLD',
        legalHoldApplied: true,
        legalBasisNote:
          input.legalBasisNote ??
          'VUK/TTK yasal saklama yükümlülüğü veya aktif legal_hold nedeniyle silme ertelendi.',
        dueAt: new Date(now.getTime() + KVKK_SLA_DAYS_MS),
        resolvedAt: now,
        createdAt: now,
      };
      await this.store.createDsrRequest(heldRecord);
      await this.audit.record({
        tenantId: ctx.tenantId,
        companyId: input.companyId ?? null,
        actorUserId: ctx.userId,
        actorRole: ctx.tenantRole,
        action: 'kvkk.dsr.erasure_deferred_legal_hold',
        resourceType: 'dsr_request',
        resourceId: heldRecord.id,
        outcome: 'denied',
        reasonCode: 'LEGAL_HOLD_ACTIVE',
        correlationId: meta.correlationId,
        sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
        userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      });

      return {
        dsrRequestId: heldRecord.id,
        status: heldRecord.status,
        legalHoldApplied: true,
        legalBasisNote: heldRecord.legalBasisNote,
      };
    }

    // Üyelikleri ve tüm aktif oturumları iptal et, PII alanlarını anonimleştir
    await this.store.upsertTenantMembership({
      ...membership,
      status: 'REVOKED',
      updatedAt: now,
    });
    for (const cm of companyMemberships) {
      await this.store.upsertCompanyMembership({
        ...cm,
        status: 'REVOKED',
        updatedAt: now,
      });
    }
    const revokedSessions = await this.store.revokeAllSessionsForUser(subject.id, now);
    await this.store.updateUser(subject.id, {
      email: `anon-${subject.id}@anonymized.invalid`,
      fullName: 'Anonimleştirilmiş Kullanıcı',
      status: 'ANONYMIZED',
      mfaEnabled: false,
      mfaSecretEncrypted: null,
      mfaRecoveryCodeHashes: [],
      processingRestricted: true,
      anonymizedAt: now,
      updatedAt: now,
    });

    const completedRecord: DsrRequestRecord = {
      id: randomUUID(),
      tenantId: ctx.tenantId,
      companyId: input.companyId ?? null,
      actorUserId: ctx.userId,
      subjectUserId: subject.id,
      subjectEmailHash: this.crypto.sha256Hex(normalizedEmail),
      requestType: 'ERASURE_ANONYMIZE',
      status: 'COMPLETED',
      legalHoldApplied: false,
      legalBasisNote: input.legalBasisNote ?? 'KVKK m.11 anonimleştirme tamamlandı.',
      dueAt: new Date(now.getTime() + KVKK_SLA_DAYS_MS),
      resolvedAt: now,
      createdAt: now,
    };
    await this.store.createDsrRequest(completedRecord);

    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId: input.companyId ?? null,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'kvkk.dsr.subject_anonymized',
      resourceType: 'dsr_request',
      resourceId: completedRecord.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      metadata: { revokedSessions },
    });

    return {
      dsrRequestId: completedRecord.id,
      status: completedRecord.status,
      legalHoldApplied: false,
      revokedSessions,
    };
  }

  async restrictProcessing(
    ctx: AuthenticatedContext,
    input: { subjectEmail?: string; companyId?: string; restricted: boolean; note?: string },
    meta: RequestMeta,
  ) {
    const now = this.config.now();
    let subjectUserId: string | null = null;
    let emailHash = this.crypto.sha256Hex('company-scope');

    if (input.companyId) {
      const updatedCompany = await this.store.updateCompanyInTenant(ctx.tenantId, input.companyId, {
        processingRestricted: input.restricted,
        updatedAt: now,
      });
      if (!updatedCompany) {
        throw new NotFoundException({ code: 'COMPANY_NOT_FOUND', message: 'Firma bulunamadı.' });
      }
    }

    if (input.subjectEmail) {
      const normalized = input.subjectEmail.trim().toLowerCase();
      emailHash = this.crypto.sha256Hex(normalized);
      const user = await this.store.findUserByEmail(normalized);
      const membership = user ? await this.store.findTenantMembership(ctx.tenantId, user.id) : null;
      if (!user || !membership) {
        throw new NotFoundException({
          code: 'DATA_SUBJECT_NOT_FOUND',
          message: 'Bu ofis kapsamında ilgili kişi kaydı bulunamadı.',
        });
      }
      subjectUserId = user.id;
      await this.store.updateUser(user.id, {
        processingRestricted: input.restricted,
        updatedAt: now,
      });
    }

    if (!input.companyId && !input.subjectEmail) {
      throw new BadRequestException({
        code: 'RESTRICTION_TARGET_REQUIRED',
        message: 'Kısıtlanacak firma veya ilgili kişi belirtilmelidir.',
      });
    }

    const record: DsrRequestRecord = {
      id: randomUUID(),
      tenantId: ctx.tenantId,
      companyId: input.companyId ?? null,
      actorUserId: ctx.userId,
      subjectUserId,
      subjectEmailHash: emailHash,
      requestType: 'RESTRICT_PROCESSING',
      status: 'COMPLETED',
      legalHoldApplied: false,
      legalBasisNote: input.note ?? 'KVKK m.11 işleme itirazı/kısıtlama',
      dueAt: new Date(now.getTime() + KVKK_SLA_DAYS_MS),
      resolvedAt: now,
      createdAt: now,
    };
    await this.store.createDsrRequest(record);

    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId: input.companyId ?? null,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'kvkk.dsr.processing_restricted',
      resourceType: 'dsr_request',
      resourceId: record.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      metadata: { restricted: input.restricted },
    });

    return {
      dsrRequestId: record.id,
      status: record.status,
      restricted: input.restricted,
    };
  }
}
