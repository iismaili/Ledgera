import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { QueuePort } from '@ledgera/contracts';
import { StructuredLogger } from '@ledgera/logger';
import { Money } from '@ledgera/money';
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
import { QuotaService } from '../auth/quota.service.js';
import { RESILIENCE_SERVICE_TOKEN, type ResilienceService } from '../common/resilience.service.js';
import {
  TENANT_CACHE_SERVICE_TOKEN,
  type TenantCacheService,
} from '../common/tenant-cache.service.js';
import { DocumentIngestionService } from '../documents/document-ingestion.service.js';
import type { DocumentStore } from '../documents/document.store.js';
import { DOCUMENT_STORE_TOKEN } from '../documents/document.types.js';
import { assertScopedStorageObjectKey } from '../database/rls.js';
import {
  OBJECT_STORAGE_PORT_TOKEN,
  type ObjectStoragePort,
} from '../documents/storage/object-storage.port.js';
import { ExportsService } from '../exports/exports.service.js';
import { HEALTH_PROBES_TOKEN, type DependencyHealthProbes } from '../health/health.controller.js';
import { QUEUE_PORT_TOKEN } from '../queue/in-memory-queue.adapter.js';
import { MetricsService } from './metrics.service.js';
import {
  METRICS_SERVICE_TOKEN,
  OPERATIONS_CONFIG_TOKEN,
  type AiBudgetStatusView,
  type CspViolationSummary,
  type MaintenanceStatus,
  type MaintenanceWindowRecord,
  type OperationsRuntimeConfig,
  type PublicStatusComponent,
  type PublicStatusResponse,
  type RetentionSweepSummary,
} from './operations.types.js';

const MAX_RECENT_CSP_REPORTS = 100;

function extractSafeOrigin(raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return 'unknown';
  }
  const trimmed = raw.trim();
  if (
    trimmed === 'inline' ||
    trimmed === 'eval' ||
    trimmed === 'data' ||
    trimmed === 'blob' ||
    trimmed === 'self'
  ) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.origin === 'null' ? `${parsed.protocol}` : parsed.origin;
  } catch {
    return trimmed.replace(/[^a-zA-Z0-9.:_-]/g, '').slice(0, 64) || 'unknown';
  }
}

function sanitizeDirective(raw: unknown): string {
  if (typeof raw !== 'string') {
    return 'unknown';
  }
  return (
    raw
      .trim()
      .toLowerCase()
      .split(/\s+/)[0]
      ?.replace(/[^a-z0-9-]/g, '')
      .slice(0, 48) || 'unknown'
  );
}

@Injectable()
export class OperationsService {
  private readonly maintenanceWindows = new Map<string, MaintenanceWindowRecord>();
  private readonly recentCspReports: CspViolationSummary[] = [];
  private readonly lastRetentionRuns = new Map<string, RetentionSweepSummary>();

  constructor(
    @Inject(OPERATIONS_CONFIG_TOKEN) private readonly config: OperationsRuntimeConfig,
    @Inject(METRICS_SERVICE_TOKEN) private readonly metrics: MetricsService,
    @Inject(IDENTITY_STORE_TOKEN) private readonly identityStore: IdentityStore,
    @Inject(DOCUMENT_STORE_TOKEN) private readonly docStore: DocumentStore,
    @Inject(OBJECT_STORAGE_PORT_TOKEN) private readonly objectStorage: ObjectStoragePort,
    @Inject(DocumentIngestionService) private readonly documentIngestion: DocumentIngestionService,
    @Inject(ExportsService) private readonly exportsService: ExportsService,
    @Inject(QuotaService) private readonly quotaService: QuotaService,
    @Inject(AUDIT_SERVICE_TOKEN) private readonly audit: AuditService,
    @Inject(CRYPTO_SERVICE_TOKEN) private readonly crypto: CryptoService,
    @Inject(QUEUE_PORT_TOKEN) private readonly queuePort: QueuePort,
    @Inject(HEALTH_PROBES_TOKEN) private readonly probes: DependencyHealthProbes,
    @Inject(RESILIENCE_SERVICE_TOKEN) private readonly resilience: ResilienceService,
    @Optional() @Inject(TENANT_CACHE_SERVICE_TOKEN) private readonly cache?: TenantCacheService,
    @Optional()
    private readonly logger: StructuredLogger = new StructuredLogger({ service: 'ledgera-api' }),
  ) {}

  verifyMetricsBearerToken(authorizationHeader?: string): boolean {
    const configured = this.config.metricsAuthToken;
    if (!configured || !authorizationHeader) {
      return false;
    }
    const prefix = 'Bearer ';
    if (!authorizationHeader.startsWith(prefix)) {
      return false;
    }
    const provided = authorizationHeader.slice(prefix.length).trim();
    if (!provided) {
      return false;
    }
    const expectedDigest = createHash('sha256').update(configured).digest();
    const providedDigest = createHash('sha256').update(provided).digest();
    return timingSafeEqual(expectedDigest, providedDigest);
  }

  async renderPrometheusMetrics(): Promise<string> {
    const degradation = this.resilience.getDegradationFlags();
    const dbProbeOk = this.probes.checkDatabase ? await this.probes.checkDatabase() : true;
    const redisProbeOk = this.probes.checkRedis
      ? await this.probes.checkRedis()
      : this.cache
        ? this.cache.isHealthy()
        : true;
    const queueHealthy = degradation.queueAvailable && (await this.queuePort.isHealthy());
    const snap = this.resilience.getMetrics();

    return this.metrics.renderPrometheusText(
      {
        database: degradation.databaseAvailable && dbProbeOk,
        redis: degradation.cacheAvailable && redisProbeOk,
        queue: queueHealthy,
      },
      {
        rateLimitRejections: snap.rateLimitRejections,
        backpressureRejections: snap.backpressureRejections,
        queueOutageRejections: snap.queueOutageRejections,
        dbFailoverRejections: snap.dbFailoverRejections,
        activeGlobalInFlight: snap.activeGlobalInFlight,
        activeTenantsInFlight: snap.activeTenantsInFlight,
        externalOcrDegraded: degradation.externalOcrDegraded,
      },
    );
  }

  /**
   * PII içermeyen herkese açık sistem durumu ve bakım penceresi görünümü (FAZ-14).
   */
  async getPublicStatus(correlationId: string): Promise<PublicStatusResponse> {
    const now = this.config.now();
    const degradation = this.resilience.getDegradationFlags();

    const dbProbeOk = this.probes.checkDatabase ? await this.probes.checkDatabase() : true;
    const dbUp = degradation.databaseAvailable && dbProbeOk;
    const redisProbeOk = this.probes.checkRedis
      ? await this.probes.checkRedis()
      : this.cache
        ? this.cache.isHealthy()
        : true;
    const redisUp = degradation.cacheAvailable && redisProbeOk;
    const queueUp = degradation.queueAvailable && (await this.queuePort.isHealthy());

    const activeMaintenance = [...this.maintenanceWindows.values()].filter(
      (w) => w.status === 'IN_PROGRESS',
    );
    const inMaintenance = activeMaintenance.length > 0;

    const components: PublicStatusComponent[] = [
      {
        id: 'api',
        name: 'Web & API Ağ Geçidi',
        state: inMaintenance ? 'maintenance' : 'operational',
        detail: inMaintenance
          ? 'Planlı bakım penceresi etkin.'
          : 'Tüm API uçları normal gecikme sınırlarında çalışıyor.',
      },
      {
        id: 'database',
        name: 'Veritabanı (PostgreSQL TR)',
        state: !dbUp ? 'outage' : degradation.databaseReadOnly ? 'degraded' : 'operational',
        detail: !dbUp
          ? 'Veritabanı failover/kurtarma sürecinde.'
          : degradation.databaseReadOnly
            ? 'Salt-okunur mod etkin; okuma işlemleri sürüyor.'
            : 'Birincil veritabanı sağlıklı.',
      },
      {
        id: 'queue',
        name: 'Belge İşleme Kuyruğu',
        state: queueUp ? 'operational' : 'outage',
        detail: queueUp
          ? 'Asenkron iş kuyrukları normal akışta.'
          : 'Kuyruk servisi geçici kesintide; yüklemeler güvenli biçimde duraklatıldı.',
      },
      {
        id: 'cache',
        name: 'Önbellek ve Oturum Katmanı',
        state: redisUp ? 'operational' : 'degraded',
        detail: redisUp
          ? 'Önbellek yanıt süreleri normal.'
          : 'Önbellek kademeli bozulma modunda; veritabanı üzerinden devam ediliyor.',
      },
      {
        id: 'document_processing',
        name: 'Belge Ayrıştırma (XML / Yerel OCR / AI)',
        state: !queueUp ? 'outage' : degradation.externalOcrDegraded ? 'degraded' : 'operational',
        detail: !queueUp
          ? 'Kuyruk kesintisi nedeniyle işleme bekliyor.'
          : degradation.externalOcrDegraded
            ? 'Harici OCR/AI devre kesici açık; UBL-TR XML ve yerel OCR kademeleri aktif.'
            : 'Deterministik XML ve yerel OCR hatları normal çalışıyor.',
      },
    ];

    let overallStatus: PublicStatusResponse['overallStatus'] = 'operational';
    if (inMaintenance) {
      overallStatus = 'maintenance';
    } else if (!dbUp || !queueUp) {
      overallStatus = 'partial_outage';
    } else if (degradation.databaseReadOnly || !redisUp || degradation.externalOcrDegraded) {
      overallStatus = 'degraded_performance';
    }

    const visibleWindows = [...this.maintenanceWindows.values()]
      .filter((w) => w.status !== 'CANCELLED')
      .sort((a, b) => b.scheduledStartAt.localeCompare(a.scheduledStartAt));

    return {
      overallStatus,
      service: 'ledgera-platform',
      version: '0.1.0',
      dataResidencyRegion: this.config.dataResidencyRegion,
      timestamp: now.toISOString(),
      correlationId,
      components,
      maintenanceWindows: visibleWindows,
      slaTargets: {
        apiAvailabilityTarget: '99.5%',
        rpoTargetMinutes: 5,
        rtoTargetMinutes: 60,
      },
    };
  }

  async scheduleMaintenanceWindow(
    ctx: AuthenticatedContext,
    input: {
      title: string;
      message: string;
      impact?: 'NONE' | 'MINOR' | 'MAJOR';
      scheduledStartAt: string;
      scheduledEndAt: string;
      affectedComponents?: string[];
    },
    meta: RequestMeta,
  ): Promise<MaintenanceWindowRecord> {
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    const message = typeof input.message === 'string' ? input.message.trim() : '';
    if (title.length < 4 || title.length > 140) {
      throw new BadRequestException({
        code: 'INVALID_MAINTENANCE_TITLE',
        message: 'Bakım başlığı 4-140 karakter arasında olmalıdır.',
      });
    }
    if (message.length < 8 || message.length > 500) {
      throw new BadRequestException({
        code: 'INVALID_MAINTENANCE_MESSAGE',
        message: 'Bakım duyuru metni 8-500 karakter arasında olmalıdır.',
      });
    }
    const startMs = Date.parse(input.scheduledStartAt);
    const endMs = Date.parse(input.scheduledEndAt);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      throw new BadRequestException({
        code: 'INVALID_MAINTENANCE_SCHEDULE',
        message: 'Bakım bitiş zamanı başlangıç zamanından sonra ve geçerli ISO tarih olmalıdır.',
      });
    }

    const nowIso = this.config.now().toISOString();
    const record: MaintenanceWindowRecord = {
      id: randomUUID(),
      title,
      message,
      impact: input.impact ?? 'MINOR',
      status: 'SCHEDULED',
      scheduledStartAt: new Date(startMs).toISOString(),
      scheduledEndAt: new Date(endMs).toISOString(),
      affectedComponents: (input.affectedComponents ?? ['api']).slice(0, 8),
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.maintenanceWindows.set(record.id, record);
    await this.audit.record({
      tenantId: ctx.tenantId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'operations.maintenance.scheduled',
      resourceType: 'maintenance_window',
      resourceId: record.id,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      metadata: {
        impact: record.impact,
        scheduledStartAt: record.scheduledStartAt,
        scheduledEndAt: record.scheduledEndAt,
      },
    });
    return record;
  }

  async updateMaintenanceWindowStatus(
    ctx: AuthenticatedContext,
    windowId: string,
    status: MaintenanceStatus,
    meta: RequestMeta,
  ): Promise<MaintenanceWindowRecord> {
    const existing = this.maintenanceWindows.get(windowId);
    if (!existing) {
      throw new NotFoundException({
        code: 'MAINTENANCE_WINDOW_NOT_FOUND',
        message: 'Bakım penceresi bulunamadı.',
      });
    }
    const validStatuses: MaintenanceStatus[] = [
      'SCHEDULED',
      'IN_PROGRESS',
      'COMPLETED',
      'CANCELLED',
    ];
    if (!validStatuses.includes(status)) {
      throw new BadRequestException({
        code: 'INVALID_MAINTENANCE_STATUS',
        message: 'Geçersiz bakım durumu.',
      });
    }

    const updated: MaintenanceWindowRecord = {
      ...existing,
      status,
      updatedAt: this.config.now().toISOString(),
    };
    this.maintenanceWindows.set(windowId, updated);
    await this.audit.record({
      tenantId: ctx.tenantId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'operations.maintenance.status_updated',
      resourceType: 'maintenance_window',
      resourceId: windowId,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      metadata: { status },
    });
    return updated;
  }

  /**
   * Tarayıcı CSP ihlal raporlarını PII ve query string sızdırmadan toplar (FAZ-14).
   */
  recordCspReport(rawBody: unknown, correlationId: string): { acceptedCount: number } {
    const items: Array<Record<string, unknown>> = [];

    if (Array.isArray(rawBody)) {
      for (const entry of rawBody.slice(0, 10)) {
        if (entry && typeof entry === 'object') {
          const rec = entry as Record<string, unknown>;
          if (rec.body && typeof rec.body === 'object') {
            items.push(rec.body as Record<string, unknown>);
          } else {
            items.push(rec);
          }
        }
      }
    } else if (rawBody && typeof rawBody === 'object') {
      const rec = rawBody as Record<string, unknown>;
      if (rec['csp-report'] && typeof rec['csp-report'] === 'object') {
        items.push(rec['csp-report'] as Record<string, unknown>);
      } else {
        items.push(rec);
      }
    }

    const receivedAt = this.config.now().toISOString();
    let acceptedCount = 0;

    for (const report of items) {
      const violatedDirective = sanitizeDirective(
        report['effective-directive'] ??
          report['violated-directive'] ??
          report.effectiveDirective ??
          report.violatedDirective,
      );
      const dispositionRaw = report.disposition;
      const disposition =
        dispositionRaw === 'enforce' || dispositionRaw === 'report' ? dispositionRaw : 'report';
      const blockedOrigin = extractSafeOrigin(report['blocked-uri'] ?? report.blockedURL);
      const documentOrigin = extractSafeOrigin(report['document-uri'] ?? report.documentURL);

      const summary: CspViolationSummary = {
        receivedAt,
        violatedDirective,
        disposition,
        blockedOrigin,
        documentOrigin,
        correlationId,
      };
      this.recentCspReports.push(summary);
      if (this.recentCspReports.length > MAX_RECENT_CSP_REPORTS) {
        this.recentCspReports.shift();
      }
      this.metrics.recordCspViolation(violatedDirective);
      this.logger.warn('security.csp_violation', {
        correlationId,
        component: 'csp-report',
        violatedDirective,
        alertSeverity: disposition === 'enforce' ? 'high' : 'low',
      });
      acceptedCount += 1;
    }

    return { acceptedCount };
  }

  listRecentCspReports(): readonly CspViolationSummary[] {
    return [...this.recentCspReports];
  }

  /**
   * AI/OCR günlük ve aylık sert bütçe tavanı ile harcama alarmı değerlendirmesi (FAZ-14).
   */
  async getAiBudgetStatus(ctx: AuthenticatedContext): Promise<AiBudgetStatusView> {
    const snap = await this.quotaService.getTenantQuotaSnapshot(ctx);
    const spent = Money.fromString(snap.totalSpentUsd, 'USD');
    const dailyCap = Money.fromString(snap.dailyAiHardBudgetUsd, 'USD');
    const monthlyCap = Money.fromString(snap.monthlyAiHardBudgetUsd, 'USD');

    const calcPct = (usedMinor: bigint, capMinor: bigint): number => {
      if (capMinor <= 0n) {
        return usedMinor > 0n ? 100 : 0;
      }
      const pct = Number((usedMinor * 10000n) / capMinor) / 100;
      return Math.min(999, Math.round(pct * 100) / 100);
    };

    const dailyUtilizationPct = calcPct(spent.toMinorUnits(), dailyCap.toMinorUnits());
    const monthlyUtilizationPct = calcPct(spent.toMinorUnits(), monthlyCap.toMinorUnits());
    const maxPct = Math.max(dailyUtilizationPct, monthlyUtilizationPct);
    const threshold = this.config.aiBudgetAlertThresholdPct;

    let alertLevel: AiBudgetStatusView['alertLevel'] = 'NORMAL';
    if (
      (dailyCap.toMinorUnits() > 0n && spent.toMinorUnits() >= dailyCap.toMinorUnits()) ||
      (monthlyCap.toMinorUnits() > 0n && spent.toMinorUnits() >= monthlyCap.toMinorUnits())
    ) {
      alertLevel = 'HARD_CAP_REACHED';
      this.metrics.recordAiBudgetAlert('critical');
    } else if (maxPct >= threshold) {
      alertLevel = 'WARNING';
      this.metrics.recordAiBudgetAlert('warning');
    }

    const degradation = this.resilience.getDegradationFlags();
    let recommendedAction = 'Normal çalışma — UBL-TR XML ve yerel OCR öncelikli.';
    if (!snap.externalAiEnabled) {
      recommendedAction = 'Harici AI/OCR kapalı (MVP-0 sıfır dış maliyet modu).';
    } else if (degradation.externalOcrDegraded) {
      recommendedAction =
        'Sağlayıcı kesintisi aktif — otomatik olarak Kademe 1-3 yerel hatta düşüldü (RUNBOOKS.md #5).';
    } else if (alertLevel === 'HARD_CAP_REACHED') {
      recommendedAction =
        'Sert bütçe tavanına ulaşıldı — harici AI çağrıları bloke edildi, manuel inceleme kuyruğuna yönlendiriliyor.';
    } else if (alertLevel === 'WARNING') {
      recommendedAction = `Bütçe kullanım oranı %${threshold} eşiğini aştı — harcama ve tekrar yükleme önbelleğini inceleyin.`;
    }

    return {
      tenantId: ctx.tenantId,
      periodYm: snap.periodYm,
      externalAiEnabled: snap.externalAiEnabled,
      externalOcrDegraded: degradation.externalOcrDegraded,
      monthlyDocQuota: snap.monthlyAiDocQuota,
      totalDocsUsed: snap.totalDocsUsed,
      dailyHardBudgetUsd: dailyCap.toFixed(),
      monthlyHardBudgetUsd: monthlyCap.toFixed(),
      totalSpentUsd: spent.toFixed(),
      dailyUtilizationPct,
      monthlyUtilizationPct,
      alertThresholdPct: threshold,
      alertLevel,
      alertTriggered: alertLevel !== 'NORMAL',
      recommendedAction,
    };
  }

  /**
   * Birleşik veri saklama ve imha zamanlayıcısı (FAZ-14):
   * 1) Süresi dolan geçici upload oturumları
   * 2) Saklama süresi dolan export dosyaları (manifest korunur)
   * 3) Karantina süresi (varsayılan 14 gün) dolan karantina dosyaları
   * 4) Saklama süresi (`retentionUntil`) dolan ve `legalHold=false` olan belgeler
   */
  async runTenantRetentionSweep(
    ctx: AuthenticatedContext,
    meta: RequestMeta,
  ): Promise<RetentionSweepSummary> {
    const now = this.config.now();
    const nowMs = now.getTime();
    const quarantineCutoffMs = nowMs - this.config.quarantineRetentionDays * 24 * 60 * 60 * 1000;

    // 1. Süresi dolan geçici yükleme oturumları
    const { cleanedCount: expiredUploadSessionsCleaned } =
      await this.documentIngestion.cleanupExpiredUploadSessions(ctx.tenantId, meta);

    // 2. Tenant içindeki tüm firmalar için export dosyaları + karantina + süresi dolan belgeler
    const companies = await this.identityStore.listCompaniesInTenant(ctx.tenantId);
    const purgedExportJobIds: string[] = [];
    const purgedDocumentIds: string[] = [];
    let expiredQuarantinedDocsPurged = 0;
    let expiredDocumentsPurged = 0;
    let skippedLegalHoldCount = 0;

    for (const company of companies) {
      const exportResult = await this.exportsService.purgeExpiredExportsForCompany(
        ctx,
        company.id,
        meta,
      );
      purgedExportJobIds.push(...exportResult.purgedJobIds);

      const docs = await this.docStore.listDocumentsInCompany(ctx.tenantId, company.id, {
        includeQuarantined: true,
        includeDeleted: true,
      });

      for (const doc of docs) {
        if (doc.purgedAt !== null) {
          continue;
        }

        const isExpiredQuarantine =
          doc.status === 'QUARANTINED' && doc.createdAt.getTime() <= quarantineCutoffMs;
        const isRetentionExpired = doc.retentionUntil.getTime() <= nowMs;

        if (!isExpiredQuarantine && !isRetentionExpired) {
          continue;
        }

        // VUK/TTK legal_hold koruması: yasal saklama kilidi aktif olan belge ASLA otomatik imha edilmez
        if (doc.legalHold || company.legalHold) {
          skippedLegalHoldCount += 1;
          await this.audit.record({
            tenantId: ctx.tenantId,
            companyId: company.id,
            actorUserId: ctx.userId,
            actorRole: ctx.tenantRole,
            action: 'retention.document.skipped_legal_hold',
            resourceType: 'document',
            resourceId: doc.id,
            outcome: 'success',
            reasonCode: 'LEGAL_HOLD_ACTIVE',
            correlationId: meta.correlationId,
            metadata: {
              retentionUntil: doc.retentionUntil.toISOString(),
            },
          });
          continue;
        }

        const verifiedKey = assertScopedStorageObjectKey(
          ctx.tenantId,
          company.id,
          doc.storageObjectKey,
        );
        await this.objectStorage.deleteObject(doc.storageBucket, verifiedKey);
        await this.docStore.updateDocumentInTenant(ctx.tenantId, company.id, doc.id, {
          status: 'DELETED',
          deletedAt: doc.deletedAt ?? now,
          purgedAt: now,
          updatedAt: now,
        });
        await this.docStore.appendLifecycleEvent({
          id: randomUUID(),
          tenantId: ctx.tenantId,
          companyId: company.id,
          documentId: doc.id,
          actorUserId: ctx.userId,
          eventType: 'PURGED',
          reason: isExpiredQuarantine
            ? 'QUARANTINE_RETENTION_EXPIRED'
            : 'DOCUMENT_RETENTION_EXPIRED',
          metadata: { bucket: doc.storageBucket },
          correlationId: meta.correlationId,
          createdAt: now,
        });
        await this.audit.record({
          tenantId: ctx.tenantId,
          companyId: company.id,
          actorUserId: ctx.userId,
          actorRole: ctx.tenantRole,
          action: isExpiredQuarantine ? 'retention.quarantine.purged' : 'retention.document.purged',
          resourceType: 'document',
          resourceId: doc.id,
          outcome: 'success',
          correlationId: meta.correlationId,
        });

        purgedDocumentIds.push(doc.id);
        if (isExpiredQuarantine) {
          expiredQuarantinedDocsPurged += 1;
        } else {
          expiredDocumentsPurged += 1;
        }
      }
    }

    const summary: RetentionSweepSummary = {
      tenantId: ctx.tenantId,
      ranAt: now.toISOString(),
      expiredUploadSessionsCleaned,
      expiredExportFilesPurged: purgedExportJobIds.length,
      expiredQuarantinedDocsPurged,
      expiredDocumentsPurged,
      skippedLegalHoldCount,
      purgedDocumentIds,
      purgedExportJobIds,
    };

    this.lastRetentionRuns.set(ctx.tenantId, summary);
    this.metrics.recordRetentionSweep({
      uploadSessions: expiredUploadSessionsCleaned,
      exportFiles: purgedExportJobIds.length,
      quarantinedDocs: expiredQuarantinedDocsPurged,
      expiredDocs: expiredDocumentsPurged,
      skippedLegalHold: skippedLegalHoldCount,
      ranAtMs: nowMs,
    });

    await this.audit.record({
      tenantId: ctx.tenantId,
      actorUserId: ctx.userId,
      actorRole: ctx.tenantRole,
      action: 'operations.retention_sweep.completed',
      resourceType: 'tenant',
      resourceId: ctx.tenantId,
      outcome: 'success',
      correlationId: meta.correlationId,
      sourceIpHash: this.crypto.sha256Hex(meta.sourceIp),
      userAgentHash: this.crypto.sha256Hex(meta.userAgent),
      metadata: {
        expiredUploadSessionsCleaned,
        expiredExportFilesPurged: purgedExportJobIds.length,
        expiredQuarantinedDocsPurged,
        expiredDocumentsPurged,
        skippedLegalHoldCount,
      },
    });

    return summary;
  }

  getLastRetentionSummary(tenantId: string): RetentionSweepSummary | null {
    return this.lastRetentionRuns.get(tenantId) ?? null;
  }
}
