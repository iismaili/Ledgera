import { createHash, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { redactString } from '@ledgera/logger';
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
import {
  ACCOUNTING_RULES_STORE_TOKEN,
  type AccountingRulesStore,
} from '../accounting-rules/accounting-rules.types.js';
import { ExportsService } from '../exports/exports.service.js';
import { EXTRACTION_STORE_TOKEN } from '../extraction/extraction.types.js';
import type { ExtractionStore } from '../extraction/extraction.store.js';
import {
  JOURNAL_DRAFTS_STORE_TOKEN,
  type JournalDraftRecord,
  type JournalDraftsStore,
} from '../journal-drafts/journal-drafts.types.js';
import { VALIDATION_STORE_TOKEN, type ValidationStore } from '../validation/validation.types.js';
import {
  PILOT_CONFIG_TOKEN,
  PILOT_STORE_TOKEN,
  type Faz01BenchmarkComparison,
  type FieldAccuracyMetric,
  type PilotCohortReadinessRecord,
  type PilotCohortStatus,
  type PilotDefectCategory,
  type PilotDefectRecord,
  type PilotDefectSeverity,
  type PilotDefectStatus,
  type PilotFeedbackCategory,
  type PilotFeedbackRecord,
  type PilotRuntimeConfig,
  type PilotStore,
  type PilotTaskEventRecord,
  type PilotTaskOutcome,
  type PilotTaskType,
  type PilotTelemetrySummary,
  type RuleUsageAnalyticsReport,
  type RuleUsageItem,
  type TargetProgramCompatibilityEntry,
  type TargetProgramCompatibilityMatrix,
  type ZeroToleranceBreachItem,
  type ZeroToleranceReport,
} from './pilot.types.js';

const VALID_TASK_TYPES = new Set<PilotTaskType>([
  'DOCUMENT_UPLOAD',
  'DOCUMENT_REVIEW',
  'DRAFT_APPROVAL',
  'RULE_CREATION',
  'EXPORT_GENERATION',
]);
const VALID_TASK_OUTCOMES = new Set<PilotTaskOutcome>(['COMPLETED', 'ABANDONED', 'ERROR']);
const VALID_FEEDBACK_CATEGORIES = new Set<PilotFeedbackCategory>([
  'ONBOARDING',
  'UPLOAD_QUEUE',
  'REVIEW_UX',
  'ACCOUNTING_RULES',
  'EXPORT_IMPORT',
  'PERFORMANCE',
  'GENERAL',
]);
const VALID_DEFECT_CATEGORIES = new Set<PilotDefectCategory>([
  'FALSE_POSITIVE',
  'FALSE_NEGATIVE',
  'LOW_CONFIDENCE_FIELD',
  'ACCOUNTING_RULE_ERROR',
  'EXPORT_TEMPLATE_MISMATCH',
  'UX_FRICTION',
  'ZERO_TOLERANCE_INCIDENT',
]);
const VALID_DEFECT_SEVERITIES = new Set<PilotDefectSeverity>(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW']);
const VALID_DEFECT_STATUSES = new Set<PilotDefectStatus>([
  'OPEN',
  'TRIAGED',
  'FIXED_WITH_REGRESSION',
  'CLOSED',
]);
const VALID_COHORT_STATUSES = new Set<PilotCohortStatus>([
  'PENDING_CONSENT',
  'ACTIVE',
  'PAUSED',
  'COMPLETED',
]);

const SEVERITY_WEIGHT: Record<PilotDefectSeverity, number> = {
  CRITICAL: 100,
  HIGH: 40,
  MEDIUM: 15,
  LOW: 5,
};

const MICRO_USD_SCALE = 1_000_000n;
const DECIMAL_6_RE = /^\d+(?:\.\d{1,6})?$/;

/**
 * Exact micro-USD (10^-6 USD) integer parser — zero IEEE floating-point arithmetic.
 */
function parseUsdToMicroBigInt(raw: string): bigint {
  const trimmed = raw.trim();
  if (!DECIMAL_6_RE.test(trimmed)) {
    return 0n;
  }
  const [intPart = '0', fracPart = ''] = trimmed.split('.');
  const paddedFrac = fracPart.padEnd(6, '0').slice(0, 6);
  return BigInt(intPart) * MICRO_USD_SCALE + BigInt(paddedFrac);
}

function formatMicroBigIntToUsd(micros: bigint): string {
  const negative = micros < 0n;
  const abs = negative ? -micros : micros;
  const intPart = abs / MICRO_USD_SCALE;
  const fracPart = (abs % MICRO_USD_SCALE).toString().padStart(6, '0');
  return `${negative ? '-' : ''}${intPart.toString()}.${fracPart}`;
}

function divideMicrosRoundHalfUp(totalMicros: bigint, count: number): bigint {
  if (count <= 0) {
    return 0n;
  }
  const divisor = BigInt(count);
  return (totalMicros + divisor / 2n) / divisor;
}

function percentileInt(values: readonly number[], pct: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

function percentileBigInt(values: readonly bigint[], pct: number): bigint {
  if (values.length === 0) return 0n;
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0n;
}

function roundPct(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Math.round((numerator / denominator) * 10000) / 100;
}

function sanitizeSafeText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') {
    return '';
  }
  return redactString(raw.replace(/[\r\n\t]+/g, ' ').trim()).slice(0, maxLen);
}

function computePriorityScore(
  category: PilotDefectCategory,
  severity: PilotDefectSeverity,
  impactScore: number,
  frequencyCount: number,
): number {
  const zeroToleranceBoost = category === 'ZERO_TOLERANCE_INCIDENT' ? 1000 : 0;
  const boundedFreq = Math.min(100, Math.max(1, frequencyCount));
  return zeroToleranceBoost + SEVERITY_WEIGHT[severity] * impactScore * boundedFreq;
}

@Injectable()
export class PilotService {
  constructor(
    @Inject(PILOT_STORE_TOKEN) private readonly pilotStore: PilotStore,
    @Inject(PILOT_CONFIG_TOKEN) private readonly config: PilotRuntimeConfig,
    @Inject(IDENTITY_STORE_TOKEN) private readonly identityStore: IdentityStore,
    @Inject(EXTRACTION_STORE_TOKEN) private readonly extractionStore: ExtractionStore,
    @Inject(VALIDATION_STORE_TOKEN) private readonly validationStore: ValidationStore,
    @Inject(ACCOUNTING_RULES_STORE_TOKEN) private readonly rulesStore: AccountingRulesStore,
    @Inject(JOURNAL_DRAFTS_STORE_TOKEN) private readonly draftsStore: JournalDraftsStore,
    @Inject(ExportsService) private readonly exportsService: ExportsService,
    @Inject(AUDIT_SERVICE_TOKEN) private readonly audit: AuditService,
    @Inject(CRYPTO_SERVICE_TOKEN) private readonly crypto: CryptoService,
  ) {}

  private async assertCompanyInTenant(tenantId: string, companyId: string): Promise<void> {
    const company = await this.identityStore.findCompanyInTenant(tenantId, companyId);
    if (!company) {
      throw new NotFoundException({
        code: 'COMPANY_NOT_FOUND',
        message: 'Firma aktif tenant kapsamında bulunamadı.',
      });
    }
  }

  private assertCompanyMembership(ctx: AuthenticatedContext, companyId: string): string {
    if (ctx.tenantRole === 'TENANT_ADMIN') {
      return 'TENANT_ADMIN';
    }
    const membership = ctx.companyMemberships.find(
      (m) => m.companyId === companyId && m.status === 'ACTIVE',
    );
    if (!membership) {
      throw new ForbiddenException({
        code: 'COMPANY_MEMBERSHIP_REQUIRED',
        message: 'Bu firma için aktif yetkiniz bulunmuyor.',
      });
    }
    return membership.role;
  }

  private resolveTargetCompanyId(ctx: AuthenticatedContext, companyId?: string): string {
    const resolved = companyId ?? ctx.activeCompanyId;
    if (!resolved) {
      throw new BadRequestException({
        code: 'COMPANY_ID_REQUIRED',
        message: 'Firma kimliği (companyId) belirtilmelidir.',
      });
    }
    return resolved;
  }

  // -------------------------------------------------------------------------
  // 1. Pilot Kohort & Onay Hazırlık Kaydı
  // -------------------------------------------------------------------------

  async upsertCohortReadiness(
    ctx: AuthenticatedContext,
    input: {
      cohortLabel: string;
      status: PilotCohortStatus;
      maxCompanies?: number;
      dataProcessingNoticeAccepted: boolean;
      pilotAgreementSigned: boolean;
      accessApprovalCompleted: boolean;
      anonymizedOrConsentedDatasetOnly: boolean;
      targetProgramName?: string;
      targetProgramVersion?: string;
      notes?: string;
    },
    meta: RequestMeta,
  ): Promise<PilotCohortReadinessRecord> {
    const cohortLabel = sanitizeSafeText(input.cohortLabel, 80);
    if (cohortLabel.length < 3) {
      throw new BadRequestException({
        code: 'INVALID_COHORT_LABEL',
        message: 'Pilot kohort etiketi en az 3 karakter olmalıdır.',
      });
    }
    if (!VALID_COHORT_STATUSES.has(input.status)) {
      throw new BadRequestException({
        code: 'INVALID_COHORT_STATUS',
        message: 'Geçersiz pilot kohort durumu.',
      });
    }

    const maxCompanies = input.maxCompanies ?? 5;
    if (!Number.isInteger(maxCompanies) || maxCompanies < 1 || maxCompanies > 10) {
      throw new BadRequestException({
        code: 'INVALID_MAX_COMPANIES',
        message: 'Pilot firma sınırı 1 ile 10 arasında tam sayı olmalıdır.',
      });
    }

    const consentsComplete =
      Boolean(input.dataProcessingNoticeAccepted) &&
      Boolean(input.pilotAgreementSigned) &&
      Boolean(input.accessApprovalCompleted) &&
      Boolean(input.anonymizedOrConsentedDatasetOnly);

    if (input.status === 'ACTIVE' && !consentsComplete) {
      throw new BadRequestException({
        code: 'PILOT_CONSENT_GATE_INCOMPLETE',
        message:
          'Veri işleme bilgilendirmesi, pilot sözleşmesi, erişim onayı ve izinli/anonim veri teyidi tamamlanmadan pilot ACTIVE yapılamaz.',
      });
    }

    const nowIso = this.config.now().toISOString();
    const existing = await this.pilotStore.getCohortReadiness(ctx.tenantId);

    const record: PilotCohortReadinessRecord = {
      tenantId: ctx.tenantId,
      cohortLabel,
      status: input.status,
      maxCompanies,
      dataProcessingNoticeAccepted: Boolean(input.dataProcessingNoticeAccepted),
      pilotAgreementSigned: Boolean(input.pilotAgreementSigned),
      accessApprovalCompleted: Boolean(input.accessApprovalCompleted),
      anonymizedOrConsentedDatasetOnly: Boolean(input.anonymizedOrConsentedDatasetOnly),
      targetProgramName: sanitizeSafeText(input.targetProgramName ?? 'Ledgera Standart v1', 64),
      targetProgramVersion: sanitizeSafeText(input.targetProgramVersion ?? 'v1.0', 32),
      notes: sanitizeSafeText(input.notes ?? '', 300),
      updatedByUserId: ctx.userId,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };

    const saved = await this.pilotStore.saveCohortReadiness(record);

    await this.audit.record({
      tenantId: ctx.tenantId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'pilot.cohort.updated',
      resourceType: 'pilot_cohort',
      resourceId: ctx.tenantId,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      metadata: {
        status: saved.status,
        maxCompanies: saved.maxCompanies,
        consentsComplete,
      },
    });

    return saved;
  }

  async getCohortReadiness(ctx: AuthenticatedContext): Promise<PilotCohortReadinessRecord | null> {
    return this.pilotStore.getCohortReadiness(ctx.tenantId);
  }

  // -------------------------------------------------------------------------
  // 2. Kullanıcı Görev Telemetrisi & Memnuniyet Geri Bildirimi
  // -------------------------------------------------------------------------

  async recordTaskEvent(
    ctx: AuthenticatedContext,
    input: {
      companyId?: string;
      taskType: PilotTaskType;
      outcome: PilotTaskOutcome;
      durationMs: number;
      errorCode?: string;
      abandonedStep?: string;
    },
    meta: RequestMeta,
  ): Promise<PilotTaskEventRecord> {
    const companyId = this.resolveTargetCompanyId(ctx, input.companyId);
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const actorRole = this.assertCompanyMembership(ctx, companyId);

    if (!VALID_TASK_TYPES.has(input.taskType)) {
      throw new BadRequestException({
        code: 'INVALID_TASK_TYPE',
        message: 'Geçersiz görev türü.',
      });
    }
    if (!VALID_TASK_OUTCOMES.has(input.outcome)) {
      throw new BadRequestException({
        code: 'INVALID_TASK_OUTCOME',
        message: 'Geçersiz görev sonucu.',
      });
    }
    if (
      typeof input.durationMs !== 'number' ||
      !Number.isFinite(input.durationMs) ||
      input.durationMs < 0 ||
      input.durationMs > 86_400_000
    ) {
      throw new BadRequestException({
        code: 'INVALID_DURATION_MS',
        message: 'Görev süresi geçerli aralıkta (0..86400000 ms) olmalıdır.',
      });
    }

    const record: PilotTaskEventRecord = {
      id: randomUUID(),
      tenantId: ctx.tenantId,
      companyId,
      actorUserId: ctx.userId,
      actorRole,
      taskType: input.taskType,
      outcome: input.outcome,
      durationMs: Math.round(input.durationMs),
      errorCode: input.errorCode ? sanitizeSafeText(input.errorCode, 64) : null,
      abandonedStep: input.abandonedStep ? sanitizeSafeText(input.abandonedStep, 64) : null,
      createdAt: this.config.now().toISOString(),
    };

    const saved = await this.pilotStore.appendTaskEvent(record);
    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId,
      actorUserId: ctx.userId,
      actorRole,
      action: 'pilot.task_event.recorded',
      resourceType: 'pilot_task_event',
      resourceId: saved.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      metadata: {
        taskType: saved.taskType,
        taskOutcome: saved.outcome,
        durationMs: saved.durationMs,
      },
    });
    return saved;
  }

  async submitFeedback(
    ctx: AuthenticatedContext,
    input: {
      companyId?: string;
      category: PilotFeedbackCategory;
      csatScore: number;
      npsScore: number;
      comment?: string;
    },
    meta: RequestMeta,
  ): Promise<PilotFeedbackRecord> {
    const companyId = this.resolveTargetCompanyId(ctx, input.companyId);
    await this.assertCompanyInTenant(ctx.tenantId, companyId);
    const actorRole = this.assertCompanyMembership(ctx, companyId);

    if (!VALID_FEEDBACK_CATEGORIES.has(input.category)) {
      throw new BadRequestException({
        code: 'INVALID_FEEDBACK_CATEGORY',
        message: 'Geçersiz geri bildirim kategorisi.',
      });
    }
    if (!Number.isInteger(input.csatScore) || input.csatScore < 1 || input.csatScore > 5) {
      throw new BadRequestException({
        code: 'INVALID_CSAT_SCORE',
        message: 'CSAT puanı 1 ile 5 arasında tam sayı olmalıdır.',
      });
    }
    if (!Number.isInteger(input.npsScore) || input.npsScore < 0 || input.npsScore > 10) {
      throw new BadRequestException({
        code: 'INVALID_NPS_SCORE',
        message: 'NPS puanı 0 ile 10 arasında tam sayı olmalıdır.',
      });
    }

    const record: PilotFeedbackRecord = {
      id: randomUUID(),
      tenantId: ctx.tenantId,
      companyId,
      actorUserId: ctx.userId,
      actorRole,
      category: input.category,
      csatScore: input.csatScore,
      npsScore: input.npsScore,
      commentRedacted: sanitizeSafeText(input.comment ?? '', 500),
      createdAt: this.config.now().toISOString(),
    };

    const saved = await this.pilotStore.appendFeedback(record);
    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId,
      actorUserId: ctx.userId,
      actorRole,
      action: 'pilot.feedback.submitted',
      resourceType: 'pilot_feedback',
      resourceId: saved.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      metadata: {
        category: saved.category,
        csatScore: saved.csatScore,
        npsScore: saved.npsScore,
      },
    });
    return saved;
  }

  // -------------------------------------------------------------------------
  // 3. Pilot Bulgu Sınıflandırma, Sıfır Tolerans & Backlog Yönetimi
  // -------------------------------------------------------------------------

  async reportDefect(
    ctx: AuthenticatedContext,
    input: {
      companyId?: string;
      category: PilotDefectCategory;
      severity: PilotDefectSeverity;
      impactScore: number;
      frequencyCount?: number;
      title: string;
      summary: string;
      fieldName?: string;
      ruleId?: string;
      documentId?: string;
    },
    meta: RequestMeta,
  ): Promise<PilotDefectRecord> {
    const companyId = input.companyId ?? ctx.activeCompanyId ?? null;
    if (companyId) {
      await this.assertCompanyInTenant(ctx.tenantId, companyId);
      this.assertCompanyMembership(ctx, companyId);
    }

    if (!VALID_DEFECT_CATEGORIES.has(input.category)) {
      throw new BadRequestException({
        code: 'INVALID_DEFECT_CATEGORY',
        message: 'Geçersiz bulgu kategorisi.',
      });
    }
    if (!VALID_DEFECT_SEVERITIES.has(input.severity)) {
      throw new BadRequestException({
        code: 'INVALID_DEFECT_SEVERITY',
        message: 'Geçersiz önem derecesi.',
      });
    }
    if (!Number.isInteger(input.impactScore) || input.impactScore < 1 || input.impactScore > 5) {
      throw new BadRequestException({
        code: 'INVALID_IMPACT_SCORE',
        message: 'Etki puanı 1 ile 5 arasında tam sayı olmalıdır.',
      });
    }
    const frequencyCount = input.frequencyCount ?? 1;
    if (!Number.isInteger(frequencyCount) || frequencyCount < 1 || frequencyCount > 10_000) {
      throw new BadRequestException({
        code: 'INVALID_FREQUENCY_COUNT',
        message: 'Tekrar sıklığı 1 ile 10000 arasında tam sayı olmalıdır.',
      });
    }

    const titleRedacted = sanitizeSafeText(input.title, 140);
    const summaryRedacted = sanitizeSafeText(input.summary, 600);
    if (titleRedacted.length < 4 || summaryRedacted.length < 4) {
      throw new BadRequestException({
        code: 'INVALID_DEFECT_TEXT',
        message: 'Bulgu başlığı ve özeti en az 4 karakter olmalıdır.',
      });
    }

    const effectiveSeverity: PilotDefectSeverity =
      input.category === 'ZERO_TOLERANCE_INCIDENT' ? 'CRITICAL' : input.severity;
    const nowIso = this.config.now().toISOString();

    const record: PilotDefectRecord = {
      id: randomUUID(),
      tenantId: ctx.tenantId,
      companyId,
      category: input.category,
      severity: effectiveSeverity,
      status: 'OPEN',
      impactScore: input.impactScore,
      frequencyCount,
      priorityScore: computePriorityScore(
        input.category,
        effectiveSeverity,
        input.impactScore,
        frequencyCount,
      ),
      titleRedacted,
      summaryRedacted,
      fieldName: input.fieldName ? sanitizeSafeText(input.fieldName, 64) : null,
      ruleId: input.ruleId ? sanitizeSafeText(input.ruleId, 64) : null,
      documentId: input.documentId ? sanitizeSafeText(input.documentId, 64) : null,
      rootCauseRedacted: null,
      remediationRedacted: null,
      regressionTestRef: null,
      reportedByUserId: ctx.userId,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const saved = await this.pilotStore.saveDefect(record);

    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action:
        saved.category === 'ZERO_TOLERANCE_INCIDENT'
          ? 'pilot.zero_tolerance_incident.opened'
          : 'pilot.defect.reported',
      resourceType: 'pilot_defect',
      resourceId: saved.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      metadata: {
        category: saved.category,
        severity: saved.severity,
        priorityScore: saved.priorityScore,
      },
    });

    return saved;
  }

  async updateDefectTriage(
    ctx: AuthenticatedContext,
    defectId: string,
    input: {
      status: PilotDefectStatus;
      rootCause?: string;
      remediation?: string;
      regressionTestRef?: string;
    },
    meta: RequestMeta,
  ): Promise<PilotDefectRecord> {
    if (!VALID_DEFECT_STATUSES.has(input.status)) {
      throw new BadRequestException({
        code: 'INVALID_DEFECT_STATUS',
        message: 'Geçersiz bulgu durumu.',
      });
    }
    const existing = await this.pilotStore.findDefectById(ctx.tenantId, defectId);
    if (!existing) {
      throw new NotFoundException({
        code: 'PILOT_DEFECT_NOT_FOUND',
        message: 'Pilot bulgusu aktif tenant kapsamında bulunamadı.',
      });
    }

    const rootCauseRedacted =
      input.rootCause !== undefined
        ? sanitizeSafeText(input.rootCause, 500) || null
        : existing.rootCauseRedacted;
    const remediationRedacted =
      input.remediation !== undefined
        ? sanitizeSafeText(input.remediation, 500) || null
        : existing.remediationRedacted;
    const regressionTestRef =
      input.regressionTestRef !== undefined
        ? sanitizeSafeText(input.regressionTestRef, 160) || null
        : existing.regressionTestRef;

    if (
      existing.category === 'ZERO_TOLERANCE_INCIDENT' &&
      (input.status === 'FIXED_WITH_REGRESSION' || input.status === 'CLOSED') &&
      (!rootCauseRedacted || !remediationRedacted || !regressionTestRef)
    ) {
      throw new BadRequestException({
        code: 'ZERO_TOLERANCE_CLOSURE_EVIDENCE_REQUIRED',
        message:
          'Sıfır tolerans olayı kök neden, iyileştirme kaydı ve regresyon test referansı olmadan kapatılamaz.',
      });
    }

    const updated: PilotDefectRecord = {
      ...existing,
      status: input.status,
      rootCauseRedacted,
      remediationRedacted,
      regressionTestRef,
      updatedAt: this.config.now().toISOString(),
    };

    const saved = await this.pilotStore.saveDefect(updated);
    await this.audit.record({
      tenantId: ctx.tenantId,
      companyId: saved.companyId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'pilot.defect.updated',
      resourceType: 'pilot_defect',
      resourceId: saved.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      metadata: {
        status: saved.status,
        hasRegressionTestRef: Boolean(saved.regressionTestRef),
      },
    });
    return saved;
  }

  async listPrioritizedBacklog(
    ctx: AuthenticatedContext,
    companyId?: string,
  ): Promise<PilotDefectRecord[]> {
    if (companyId) {
      await this.assertCompanyInTenant(ctx.tenantId, companyId);
    }
    return this.pilotStore.listDefects(ctx.tenantId, companyId);
  }

  // -------------------------------------------------------------------------
  // 4. Sıfır Tolerans Güvenlik & Finansal İnceleme Kapısı
  // -------------------------------------------------------------------------

  async getZeroToleranceReport(ctx: AuthenticatedContext): Promise<ZeroToleranceReport> {
    const companies = await this.identityStore.listCompaniesInTenant(ctx.tenantId);
    const confirmedBreaches: ZeroToleranceBreachItem[] = [];

    for (const company of companies) {
      const drafts = await this.draftsStore.listByCompany(ctx.tenantId, company.id);
      const activeDocRecordKeys = new Set<string>();

      for (const draft of drafts) {
        if (!draft.isBalanced || draft.balanceDifference !== '0.00') {
          confirmedBreaches.push({
            code: 'UNBALANCED_DRAFT',
            resourceId: draft.id,
            companyId: company.id,
            detailTr: `Borç/alacak dengesizliği tespit edildi (fark: ${draft.balanceDifference}).`,
          });
        }
        if (draft.isLatestRevision && draft.status !== 'SUPERSEDED') {
          const uniqueKey = `${draft.documentId}:${draft.recordType}`;
          if (activeDocRecordKeys.has(uniqueKey)) {
            confirmedBreaches.push({
              code: 'DUPLICATE_ACTIVE_DRAFT',
              resourceId: draft.id,
              companyId: company.id,
              detailTr: 'Aynı belge ve kayıt türü için birden fazla aktif taslak tespit edildi.',
            });
          } else {
            activeDocRecordKeys.add(uniqueKey);
          }
        }
        if (draft.status === 'EXPORTED' && !draft.approvedByUserId) {
          confirmedBreaches.push({
            code: 'UNAPPROVED_EXPORTED_DRAFT',
            resourceId: draft.id,
            companyId: company.id,
            detailTr: 'İnsan onayı kaydı olmadan EXPORTED durumuna geçmiş fiş tespit edildi.',
          });
        }
      }
    }

    const defects = await this.pilotStore.listDefects(ctx.tenantId);
    let resolvedZeroToleranceDefects = 0;
    for (const defect of defects) {
      if (defect.category !== 'ZERO_TOLERANCE_INCIDENT') continue;
      if (defect.status === 'FIXED_WITH_REGRESSION' || defect.status === 'CLOSED') {
        resolvedZeroToleranceDefects += 1;
      } else {
        confirmedBreaches.push({
          code: 'OPEN_ZERO_TOLERANCE_DEFECT',
          resourceId: defect.id,
          companyId: defect.companyId,
          detailTr: `Açık sıfır tolerans olayı: ${defect.titleRedacted}`,
        });
      }
    }

    const auditLogs = await this.identityStore.listAuditLogsInTenant(ctx.tenantId);
    let crossTenantDeniedCount = 0;
    let unapprovedExportDeniedCount = 0;
    let duplicateBlockedCount = 0;

    for (const entry of auditLogs) {
      const signal = `${entry.action} ${entry.reasonCode ?? ''}`.toLowerCase();
      if (
        entry.outcome === 'denied' &&
        (signal.includes('cross_tenant') || signal.includes('tenant_isolation'))
      ) {
        crossTenantDeniedCount += 1;
      }
      if (
        entry.outcome === 'denied' &&
        signal.includes('export') &&
        (signal.includes('unapproved') ||
          signal.includes('not_approved') ||
          signal.includes('gate'))
      ) {
        unapprovedExportDeniedCount += 1;
      }
      if (signal.includes('duplicate')) {
        duplicateBlockedCount += 1;
      }
    }

    const passed = confirmedBreaches.length === 0;
    return {
      tenantId: ctx.tenantId,
      generatedAt: this.config.now().toISOString(),
      passed,
      status: passed ? 'PASS' : 'BLOCKED_ZERO_TOLERANCE',
      confirmedBreaches,
      blockedSecurityEvents: {
        crossTenantDeniedCount,
        unapprovedExportDeniedCount,
        duplicateBlockedCount,
      },
      resolvedZeroToleranceDefects,
    };
  }

  // -------------------------------------------------------------------------
  // 5. Canlı Pilot Telemetri & FAZ-01 Hedef Karşılaştırma Özeti
  // -------------------------------------------------------------------------

  async getTelemetrySummary(
    ctx: AuthenticatedContext,
    companyId?: string,
  ): Promise<PilotTelemetrySummary> {
    if (companyId) {
      await this.assertCompanyInTenant(ctx.tenantId, companyId);
      this.assertCompanyMembership(ctx, companyId);
    }

    const cohortReadiness = await this.pilotStore.getCohortReadiness(ctx.tenantId);
    const allExtractions = await this.extractionStore.listTenantExtractions(ctx.tenantId);
    const extractions = companyId
      ? allExtractions.filter((e) => e.companyId === companyId)
      : allExtractions;

    const tierDistribution: Record<'0' | '1' | '2' | '3' | '4', number> = {
      '0': 0,
      '1': 0,
      '2': 0,
      '3': 0,
      '4': 0,
    };
    const durations: number[] = [];
    const costMicrosList: bigint[] = [];
    let totalCostMicros = 0n;

    const fieldAgg = new Map<
      string,
      { samples: number; corrections: number; lowConfidence: number }
    >();

    for (const ext of extractions) {
      const tierKey = String(ext.selectedTier) as '0' | '1' | '2' | '3' | '4';
      if (tierKey in tierDistribution) {
        tierDistribution[tierKey] += 1;
      }
      durations.push(ext.durationMs);
      const costMicros = parseUsdToMicroBigInt(ext.costMetrics.estimatedCostUsd);
      costMicrosList.push(costMicros);
      totalCostMicros += costMicros;

      const fieldStates = await this.validationStore.getFieldStates(
        ctx.tenantId,
        ext.companyId,
        ext.documentId,
      );

      for (const [fieldName, extractedField] of Object.entries(ext.fields)) {
        const current = fieldAgg.get(fieldName) ?? {
          samples: 0,
          corrections: 0,
          lowConfidence: 0,
        };
        current.samples += 1;

        const confNum = Number(extractedField.confidence);
        if (Number.isFinite(confNum) && confNum < this.config.lowConfidenceThreshold) {
          current.lowConfidence += 1;
        }
        const state = fieldStates?.[fieldName];
        if (state && (state.userCorrectedValue !== null || state.correctedAt !== null)) {
          current.corrections += 1;
        }
        fieldAgg.set(fieldName, current);
      }
    }

    const fieldAccuracy: FieldAccuracyMetric[] = Array.from(fieldAgg.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([fieldName, agg]) => ({
        fieldName,
        sampleCount: agg.samples,
        manualCorrectionCount: agg.corrections,
        lowConfidenceCount: agg.lowConfidence,
        accuracyPct: roundPct(agg.samples - agg.corrections, agg.samples),
        manualCorrectionRatePct: roundPct(agg.corrections, agg.samples),
      }));

    const tier0To3Count =
      tierDistribution['0'] + tierDistribution['1'] + tierDistribution['2'] + tierDistribution['3'];
    const avgDurationMs =
      durations.length > 0
        ? Math.round(durations.reduce((acc, v) => acc + v, 0) / durations.length)
        : 0;
    const p50DurationMs = percentileInt(durations, 50);
    const p95DurationMs = percentileInt(durations, 95);
    const avgCostMicros = divideMicrosRoundHalfUp(totalCostMicros, extractions.length);
    const p95CostMicros = percentileBigInt(costMicrosList, 95);

    // Draft & Touchless Draft Rate (FAZ-01 Bölüm 2.2: N_düzeltmesiz_onaylanan / N_toplam_onaylanan * 100)
    const companies = companyId
      ? [{ id: companyId }]
      : await this.identityStore.listCompaniesInTenant(ctx.tenantId);

    const allDrafts: JournalDraftRecord[] = [];
    for (const c of companies) {
      const companyDrafts = await this.draftsStore.listByCompany(ctx.tenantId, c.id, {
        onlyLatest: true,
      });
      allDrafts.push(...companyDrafts);
    }

    let approvedDrafts = 0;
    let exportedDrafts = 0;
    let touchlessApprovedDrafts = 0;
    let manuallyEditedApprovedDrafts = 0;

    for (const draft of allDrafts) {
      if (draft.status === 'EXPORTED') {
        exportedDrafts += 1;
      }
      if (draft.status === 'APPROVED' || draft.status === 'EXPORTED') {
        approvedDrafts += 1;
        const hadManualDraftEdit = draft.revisions.some((rev) => rev.actionType === 'EDITED');
        const fieldStates = await this.validationStore.getFieldStates(
          ctx.tenantId,
          draft.companyId,
          draft.documentId,
        );
        const hadManualFieldCorrection = fieldStates
          ? Object.values(fieldStates).some(
              (st) => st.userCorrectedValue !== null || st.correctedAt !== null,
            )
          : false;

        if (!hadManualDraftEdit && !hadManualFieldCorrection) {
          touchlessApprovedDrafts += 1;
        } else {
          manuallyEditedApprovedDrafts += 1;
        }
      }
    }

    const touchlessDraftRatePct = roundPct(touchlessApprovedDrafts, approvedDrafts);

    // Kullanıcı görev & memnuniyet telemetrisi
    const taskEvents = await this.pilotStore.listTaskEvents(ctx.tenantId, companyId);
    const completedTasks = taskEvents.filter((e) => e.outcome === 'COMPLETED').length;
    const abandonedTasks = taskEvents.filter((e) => e.outcome === 'ABANDONED').length;
    const errorTasks = taskEvents.filter((e) => e.outcome === 'ERROR').length;

    const feedbackList = await this.pilotStore.listFeedback(ctx.tenantId, companyId);
    const avgCsat =
      feedbackList.length > 0
        ? Math.round(
            (feedbackList.reduce((acc, f) => acc + f.csatScore, 0) / feedbackList.length) * 100,
          ) / 100
        : null;
    let npsScore: number | null = null;
    if (feedbackList.length > 0) {
      const promoters = feedbackList.filter((f) => f.npsScore >= 9).length;
      const detractors = feedbackList.filter((f) => f.npsScore <= 6).length;
      npsScore = Math.round(((promoters - detractors) / feedbackList.length) * 100);
    }

    // Hata sınıflandırma özeti
    const defects = await this.pilotStore.listDefects(ctx.tenantId, companyId);
    const byCategory: Record<PilotDefectCategory, number> = {
      FALSE_POSITIVE: 0,
      FALSE_NEGATIVE: 0,
      LOW_CONFIDENCE_FIELD: 0,
      ACCOUNTING_RULE_ERROR: 0,
      EXPORT_TEMPLATE_MISMATCH: 0,
      UX_FRICTION: 0,
      ZERO_TOLERANCE_INCIDENT: 0,
    };
    const bySeverity: Record<PilotDefectSeverity, number> = {
      CRITICAL: 0,
      HIGH: 0,
      MEDIUM: 0,
      LOW: 0,
    };
    let openDefectCount = 0;
    for (const d of defects) {
      byCategory[d.category] += 1;
      bySeverity[d.severity] += 1;
      if (d.status === 'OPEN' || d.status === 'TRIAGED') {
        openDefectCount += 1;
      }
    }

    // Sıfır tolerans raporu
    const zeroTolerance = await this.getZeroToleranceReport(ctx);

    // FAZ-01 Hedef Karşılaştırması
    const maxAvgCostMicros = parseUsdToMicroBigInt(this.config.faz01MaxAvgAiCostUsd);
    const faz01Comparison: Faz01BenchmarkComparison[] = [
      {
        metricCode: 'FAZ01_PROCESSING_P95_MS',
        labelTr: 'Belge İşleme Süresi (p95)',
        faz01Target: `<= ${this.config.faz01XmlP95MsTarget} ms (UBL-TR XML)`,
        measuredValue: extractions.length > 0 ? `${p95DurationMs} ms` : 'Örnek yok',
        status:
          extractions.length === 0
            ? 'INSUFFICIENT_SAMPLE'
            : p95DurationMs <= this.config.faz01XmlP95MsTarget
              ? 'PASS'
              : 'FAIL',
      },
      {
        metricCode: 'FAZ01_AVG_AI_COST_USD',
        labelTr: 'Belge Başına Ortalama AI/OCR Maliyeti',
        faz01Target: `<= $${this.config.faz01MaxAvgAiCostUsd} / belge`,
        measuredValue:
          extractions.length > 0 ? `$${formatMicroBigIntToUsd(avgCostMicros)}` : 'Örnek yok',
        status:
          extractions.length === 0
            ? 'INSUFFICIENT_SAMPLE'
            : avgCostMicros <= maxAvgCostMicros
              ? 'PASS'
              : 'FAIL',
      },
      {
        metricCode: 'FAZ01_TOUCHLESS_DRAFT_RATE',
        labelTr: 'İnsan Müdahalesiz Hazır Taslak Oranı (Touchless Draft)',
        faz01Target: `>= %${this.config.faz01MinTouchlessTargetPct}`,
        measuredValue: approvedDrafts > 0 ? `%${touchlessDraftRatePct}` : 'Onaylı taslak yok',
        status:
          approvedDrafts === 0
            ? 'INSUFFICIENT_SAMPLE'
            : touchlessDraftRatePct >= this.config.faz01MinTouchlessTargetPct
              ? 'PASS'
              : 'WARN',
      },
      {
        metricCode: 'FAZ01_ZERO_TOLERANCE_GATE',
        labelTr: 'Sıfır Tolerans Finansal & Güvenlik Kapısı',
        faz01Target: '0 dengesiz fiş, 0 onaysız export, 0 açık kritik ihlal',
        measuredValue: `${zeroTolerance.confirmedBreaches.length} ihlal`,
        status: zeroTolerance.passed ? 'PASS' : 'FAIL',
      },
    ];

    let acceptanceGateStatus: PilotTelemetrySummary['acceptanceGateStatus'] =
      'READY_FOR_STAKEHOLDER_REVIEW';
    if (!zeroTolerance.passed) {
      acceptanceGateStatus = 'BLOCKED_ZERO_TOLERANCE';
    } else if (!cohortReadiness || cohortReadiness.status !== 'ACTIVE') {
      acceptanceGateStatus = 'PENDING_CONSENT_GATE';
    } else if (extractions.length === 0 || approvedDrafts === 0) {
      acceptanceGateStatus = 'INSUFFICIENT_DATA';
    }

    return {
      tenantId: ctx.tenantId,
      companyId: companyId ?? null,
      generatedAt: this.config.now().toISOString(),
      cohortReadiness,
      extractionMetrics: {
        totalExtractions: extractions.length,
        tierDistribution,
        tier0To3ZeroCostPct: roundPct(tier0To3Count, extractions.length),
        processingDurationMs: {
          avg: avgDurationMs,
          p50: p50DurationMs,
          p95: p95DurationMs,
        },
        totalAiCostUsd: formatMicroBigIntToUsd(totalCostMicros),
        avgAiCostPerDocUsd: formatMicroBigIntToUsd(avgCostMicros),
        p95AiCostPerDocUsd: formatMicroBigIntToUsd(p95CostMicros),
        fieldAccuracy,
      },
      workflowMetrics: {
        totalDrafts: allDrafts.length,
        approvedDrafts,
        exportedDrafts,
        touchlessApprovedDrafts,
        manuallyEditedApprovedDrafts,
        touchlessDraftRatePct,
      },
      userExperienceMetrics: {
        totalTaskEvents: taskEvents.length,
        taskCompletionRatePct: roundPct(completedTasks, taskEvents.length),
        taskAbandonmentRatePct: roundPct(abandonedTasks, taskEvents.length),
        taskErrorRatePct: roundPct(errorTasks, taskEvents.length),
        feedbackCount: feedbackList.length,
        avgCsat,
        npsScore,
      },
      defectSummary: {
        total: defects.length,
        openCount: openDefectCount,
        byCategory,
        bySeverity,
      },
      faz01Comparison,
      zeroTolerancePassed: zeroTolerance.passed,
      acceptanceGateStatus,
    };
  }

  // -------------------------------------------------------------------------
  // 6. Kullanıcı Kuralı / Eşleme Kullanımı ve Öneri Kalitesi Analitiği
  // -------------------------------------------------------------------------

  async getRuleUsageAnalytics(
    ctx: AuthenticatedContext,
    companyId?: string,
  ): Promise<RuleUsageAnalyticsReport> {
    const resolvedCompanyId = this.resolveTargetCompanyId(ctx, companyId);
    await this.assertCompanyInTenant(ctx.tenantId, resolvedCompanyId);
    this.assertCompanyMembership(ctx, resolvedCompanyId);

    const [rules, drafts, corrections, suggestions] = await Promise.all([
      this.rulesStore.listRules(ctx.tenantId, resolvedCompanyId),
      this.draftsStore.listByCompany(ctx.tenantId, resolvedCompanyId, { onlyLatest: true }),
      this.rulesStore.listApprovedCorrections(ctx.tenantId, resolvedCompanyId),
      this.rulesStore.listRuleSuggestions(ctx.tenantId, resolvedCompanyId),
    ]);

    const appliedCountByRule = new Map<string, number>();
    const overriddenCountByRule = new Map<string, number>();
    let totalRuleApplications = 0;

    for (const draft of drafts) {
      // İlk oluşturulan anlık görüntü (CREATED) ile son sürüm arasındaki hesap kodu değişimi override sayılır
      const initialRev = draft.revisions.find((r) => r.actionType === 'CREATED');
      const initialLines = initialRev?.afterSnapshot.lines ?? [];
      const currentLinesByNo = new Map(draft.lines.map((l) => [l.lineNumber, l]));

      if (initialLines.length > 0) {
        for (const initLine of initialLines) {
          if (!initLine.appliedRuleId) continue;
          totalRuleApplications += 1;
          appliedCountByRule.set(
            initLine.appliedRuleId,
            (appliedCountByRule.get(initLine.appliedRuleId) ?? 0) + 1,
          );
          const finalLine = currentLinesByNo.get(initLine.lineNumber);
          if (finalLine && finalLine.accountCode !== initLine.accountCode) {
            overriddenCountByRule.set(
              initLine.appliedRuleId,
              (overriddenCountByRule.get(initLine.appliedRuleId) ?? 0) + 1,
            );
          }
        }
      } else {
        for (const line of draft.lines) {
          if (!line.appliedRuleId) continue;
          totalRuleApplications += 1;
          appliedCountByRule.set(
            line.appliedRuleId,
            (appliedCountByRule.get(line.appliedRuleId) ?? 0) + 1,
          );
        }
      }
    }

    const ruleItems: RuleUsageItem[] = rules.map((rule) => {
      const latestVersion = rule.versions[rule.versions.length - 1];
      const appliedLineCount = appliedCountByRule.get(rule.id) ?? 0;
      const overriddenCount = overriddenCountByRule.get(rule.id) ?? 0;
      const overrideRatePct = roundPct(overriddenCount, appliedLineCount);
      return {
        ruleId: rule.id,
        ruleName: latestVersion?.name ?? rule.id,
        ruleType: rule.ruleType,
        status: rule.status,
        currentVersionNumber: rule.currentVersionNumber,
        appliedLineCount,
        overriddenCount,
        overrideRatePct,
        needsTuning: appliedLineCount > 0 && overrideRatePct >= 25,
      };
    });

    const pendingCount = suggestions.filter((s) => s.status === 'PENDING_REVIEW').length;
    const approvedCount = suggestions.filter((s) => s.status === 'ACCEPTED_AS_DRAFT').length;
    const rejectedCount = suggestions.filter((s) => s.status === 'REJECTED').length;
    const decidedCount = approvedCount + rejectedCount;

    let consistencySumBp = 0n;
    for (const s of suggestions) {
      const parsed = Number(s.consistencyRatio);
      if (Number.isFinite(parsed)) {
        consistencySumBp += BigInt(Math.round(parsed * 10000));
      }
    }
    const avgConsistencyBp =
      suggestions.length > 0 ? consistencySumBp / BigInt(suggestions.length) : 0n;
    const avgConsistencyRatio = (Number(avgConsistencyBp) / 10000).toFixed(4);

    return {
      tenantId: ctx.tenantId,
      companyId: resolvedCompanyId,
      generatedAt: this.config.now().toISOString(),
      totalRules: rules.length,
      publishedRules: rules.filter((r) => r.status === 'PUBLISHED').length,
      totalRuleApplications,
      totalApprovedAccountCorrections: corrections.length,
      suggestionQuality: {
        totalSuggestions: suggestions.length,
        pendingCount,
        approvedCount,
        rejectedCount,
        acceptanceRatePct: roundPct(approvedCount, decidedCount),
        avgConsistencyRatio,
      },
      rules: ruleItems.sort((a, b) => b.appliedLineCount - a.appliedLineCount),
    };
  }

  // -------------------------------------------------------------------------
  // 7. Hedef Program Sürüm & Şablon Uyumluluk Matrisi
  // -------------------------------------------------------------------------

  async getTargetProgramCompatibilityMatrix(
    ctx: AuthenticatedContext,
  ): Promise<TargetProgramCompatibilityMatrix> {
    const cohort = await this.pilotStore.getCohortReadiness(ctx.tenantId);
    const profiles = this.exportsService.listProfiles();

    const entries: TargetProgramCompatibilityEntry[] = profiles.map((profile) => {
      const schemaFingerprintSha256 = createHash('sha256')
        .update(
          JSON.stringify({
            profileCode: profile.profileCode,
            templateVersion: profile.templateVersion,
            fileFormat: profile.fileFormat,
            defaultEncoding: profile.defaultEncoding,
            decimalSeparator: profile.decimalSeparator,
            csvDelimiter: profile.csvDelimiter,
            columns: profile.columns.map((c) => ({
              index: c.index,
              header: c.header,
              dataType: c.dataType,
              required: c.required,
            })),
          }),
        )
        .digest('hex');

      const matchesPilotProgram =
        cohort &&
        cohort.targetProgramName.toLowerCase().includes(profile.targetProgram.toLowerCase());

      return {
        profileCode: profile.profileCode,
        targetProgram: profile.targetProgram,
        displayName: profile.displayName,
        templateVersion: profile.templateVersion,
        status: profile.status,
        schemaFingerprintSha256,
        fileFormat: profile.fileFormat,
        defaultEncoding: profile.defaultEncoding,
        columnCount: profile.columns.length,
        pilotRegisteredProgramVersion: matchesPilotProgram ? cohort.targetProgramVersion : null,
        changeMonitoringSopRef:
          'FAZLAR/FAZ-15-PILOT-VE-ILERI-URUN/HEDEF-PROGRAM-UYUMLULUK-MATRISI.md',
        lockReasonTr: profile.lockReasonTr,
      };
    });

    return {
      tenantId: ctx.tenantId,
      generatedAt: this.config.now().toISOString(),
      monitoringCadence: 'Aylık şablon kontrolü + her sürüm öncesi golden-file CI doğrulaması',
      policyNoteTr:
        'ADR-0001 ve ADR-0015 gereği Zirve/Logo/Luca özel adaptörleri resmî şablon ve test firması doğrulaması sağlanmadan tahminle açılmaz (fail-closed).',
      entries,
    };
  }
}
