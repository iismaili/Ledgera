import { Injectable } from '@nestjs/common';

const HTTP_LATENCY_BUCKETS_MS = [10, 25, 50, 100, 250, 500, 1000, 2500] as const;

export interface DependencyHealthState {
  readonly database: boolean;
  readonly redis: boolean;
  readonly queue: boolean;
}

export interface ResilienceCounterSnapshot {
  readonly rateLimitRejections: number;
  readonly backpressureRejections: number;
  readonly queueOutageRejections: number;
  readonly dbFailoverRejections: number;
  readonly activeGlobalInFlight: number;
  readonly activeTenantsInFlight: number;
  readonly externalOcrDegraded: boolean;
}

function escapePromLabelValue(input: string): string {
  return input.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

/**
 * Düşük kardinaliteli, PII/tenant bilgisi içermeyen Prometheus metrik kayıt servisi (FAZ-14).
 */
@Injectable()
export class MetricsService {
  private readonly httpRequestsTotal = new Map<string, number>();
  private readonly latencyBuckets = new Array<number>(HTTP_LATENCY_BUCKETS_MS.length).fill(0);
  private latencyCount = 0;
  private latencySumMs = 0;

  private readonly cspViolationsTotal = new Map<string, number>();
  private readonly aiBudgetAlertsTotal = new Map<'warning' | 'critical', number>([
    ['warning', 0],
    ['critical', 0],
  ]);
  private readonly retentionPurgedTotal = new Map<string, number>([
    ['upload_session', 0],
    ['export_file', 0],
    ['quarantined_document', 0],
    ['expired_document', 0],
    ['skipped_legal_hold', 0],
  ]);
  private retentionLastRunEpochSeconds = 0;

  recordHttpRequest(method: string, statusCode: number, durationMs: number): void {
    const safeMethod = method.toUpperCase().replace(/[^A-Z]/g, '') || 'OTHER';
    const statusClass = `${Math.floor(statusCode / 100)}xx`;
    const key = `${safeMethod}|${statusClass}`;
    this.httpRequestsTotal.set(key, (this.httpRequestsTotal.get(key) ?? 0) + 1);

    const safeDuration = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
    this.latencyCount += 1;
    this.latencySumMs += safeDuration;
    for (let i = 0; i < HTTP_LATENCY_BUCKETS_MS.length; i += 1) {
      const bound = HTTP_LATENCY_BUCKETS_MS[i]!;
      if (safeDuration <= bound) {
        this.latencyBuckets[i] = (this.latencyBuckets[i] ?? 0) + 1;
      }
    }
  }

  recordCspViolation(violatedDirective: string): void {
    const normalized =
      violatedDirective
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, '')
        .slice(0, 48) || 'unknown';
    this.cspViolationsTotal.set(normalized, (this.cspViolationsTotal.get(normalized) ?? 0) + 1);
  }

  recordAiBudgetAlert(severity: 'warning' | 'critical'): void {
    this.aiBudgetAlertsTotal.set(severity, (this.aiBudgetAlertsTotal.get(severity) ?? 0) + 1);
  }

  recordRetentionSweep(counts: {
    uploadSessions: number;
    exportFiles: number;
    quarantinedDocs: number;
    expiredDocs: number;
    skippedLegalHold: number;
    ranAtMs: number;
  }): void {
    this.incrementRetention('upload_session', counts.uploadSessions);
    this.incrementRetention('export_file', counts.exportFiles);
    this.incrementRetention('quarantined_document', counts.quarantinedDocs);
    this.incrementRetention('expired_document', counts.expiredDocs);
    this.incrementRetention('skipped_legal_hold', counts.skippedLegalHold);
    this.retentionLastRunEpochSeconds = Math.floor(counts.ranAtMs / 1000);
  }

  private incrementRetention(category: string, delta: number): void {
    if (delta <= 0) return;
    this.retentionPurgedTotal.set(category, (this.retentionPurgedTotal.get(category) ?? 0) + delta);
  }

  renderPrometheusText(
    dependencies: DependencyHealthState,
    resilience: ResilienceCounterSnapshot,
  ): string {
    const lines: string[] = [];

    lines.push(
      '# HELP ledgera_http_requests_total Toplam HTTP istek sayısı (metot ve durum sınıfına göre).',
    );
    lines.push('# TYPE ledgera_http_requests_total counter');
    for (const [key, count] of this.httpRequestsTotal.entries()) {
      const [method = 'OTHER', statusClass = '0xx'] = key.split('|');
      lines.push(
        `ledgera_http_requests_total{method="${escapePromLabelValue(method)}",status_class="${escapePromLabelValue(statusClass)}"} ${count}`,
      );
    }

    lines.push(
      '# HELP ledgera_http_request_duration_ms HTTP istek gecikme histogramı (milisaniye).',
    );
    lines.push('# TYPE ledgera_http_request_duration_ms histogram');
    for (let i = 0; i < HTTP_LATENCY_BUCKETS_MS.length; i += 1) {
      lines.push(
        `ledgera_http_request_duration_ms_bucket{le="${HTTP_LATENCY_BUCKETS_MS[i]}"} ${this.latencyBuckets[i]}`,
      );
    }
    lines.push(`ledgera_http_request_duration_ms_bucket{le="+Inf"} ${this.latencyCount}`);
    lines.push(`ledgera_http_request_duration_ms_sum ${this.latencySumMs.toFixed(3)}`);
    lines.push(`ledgera_http_request_duration_ms_count ${this.latencyCount}`);

    lines.push('# HELP ledgera_dependency_up Kritik bağımlılıkların sağlık durumu (1=up, 0=down).');
    lines.push('# TYPE ledgera_dependency_up gauge');
    lines.push(`ledgera_dependency_up{component="database"} ${dependencies.database ? 1 : 0}`);
    lines.push(`ledgera_dependency_up{component="redis"} ${dependencies.redis ? 1 : 0}`);
    lines.push(`ledgera_dependency_up{component="queue"} ${dependencies.queue ? 1 : 0}`);

    lines.push(
      '# HELP ledgera_resilience_rejections_total Dayanıklılık koruma katmanı ret sayıları.',
    );
    lines.push('# TYPE ledgera_resilience_rejections_total counter');
    lines.push(
      `ledgera_resilience_rejections_total{reason="rate_limit"} ${resilience.rateLimitRejections}`,
    );
    lines.push(
      `ledgera_resilience_rejections_total{reason="backpressure"} ${resilience.backpressureRejections}`,
    );
    lines.push(
      `ledgera_resilience_rejections_total{reason="queue_outage"} ${resilience.queueOutageRejections}`,
    );
    lines.push(
      `ledgera_resilience_rejections_total{reason="db_failover"} ${resilience.dbFailoverRejections}`,
    );

    lines.push('# HELP ledgera_inflight_heavy_operations Aktif ağır işlem slot sayısı.');
    lines.push('# TYPE ledgera_inflight_heavy_operations gauge');
    lines.push(`ledgera_inflight_heavy_operations ${resilience.activeGlobalInFlight}`);

    lines.push(
      '# HELP ledgera_external_ocr_degraded Harici OCR/AI kademeli bozulma durumu (1=degraded, 0=normal).',
    );
    lines.push('# TYPE ledgera_external_ocr_degraded gauge');
    lines.push(`ledgera_external_ocr_degraded ${resilience.externalOcrDegraded ? 1 : 0}`);

    lines.push('# HELP ledgera_csp_violations_total Alınan sanitize CSP ihlal raporları.');
    lines.push('# TYPE ledgera_csp_violations_total counter');
    if (this.cspViolationsTotal.size === 0) {
      lines.push('ledgera_csp_violations_total{violated_directive="none"} 0');
    } else {
      for (const [directive, count] of this.cspViolationsTotal.entries()) {
        lines.push(
          `ledgera_csp_violations_total{violated_directive="${escapePromLabelValue(directive)}"} ${count}`,
        );
      }
    }

    lines.push('# HELP ledgera_ai_budget_alerts_total AI/OCR bütçe alarm tetiklenme sayısı.');
    lines.push('# TYPE ledgera_ai_budget_alerts_total counter');
    lines.push(
      `ledgera_ai_budget_alerts_total{severity="warning"} ${this.aiBudgetAlertsTotal.get('warning') ?? 0}`,
    );
    lines.push(
      `ledgera_ai_budget_alerts_total{severity="critical"} ${this.aiBudgetAlertsTotal.get('critical') ?? 0}`,
    );

    lines.push(
      '# HELP ledgera_retention_purged_total Saklama ve imha zamanlayıcısı işlem sayaçları.',
    );
    lines.push('# TYPE ledgera_retention_purged_total counter');
    for (const [category, count] of this.retentionPurgedTotal.entries()) {
      lines.push(
        `ledgera_retention_purged_total{category="${escapePromLabelValue(category)}"} ${count}`,
      );
    }

    lines.push(
      '# HELP ledgera_retention_last_run_timestamp_seconds Son başarılı saklama taraması Unix zamanı.',
    );
    lines.push('# TYPE ledgera_retention_last_run_timestamp_seconds gauge');
    lines.push(`ledgera_retention_last_run_timestamp_seconds ${this.retentionLastRunEpochSeconds}`);

    return `${lines.join('\n')}\n`;
  }
}
