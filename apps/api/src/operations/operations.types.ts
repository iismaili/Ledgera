export const OPERATIONS_CONFIG_TOKEN = Symbol('OPERATIONS_CONFIG');
export const METRICS_SERVICE_TOKEN = Symbol('METRICS_SERVICE');

export type MaintenanceStatus = 'SCHEDULED' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED';

export interface MaintenanceWindowRecord {
  readonly id: string;
  readonly title: string;
  readonly message: string;
  readonly impact: 'NONE' | 'MINOR' | 'MAJOR';
  readonly status: MaintenanceStatus;
  readonly scheduledStartAt: string;
  readonly scheduledEndAt: string;
  readonly affectedComponents: string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type PublicComponentState = 'operational' | 'degraded' | 'outage' | 'maintenance';

export interface PublicStatusComponent {
  readonly id: string;
  readonly name: string;
  readonly state: PublicComponentState;
  readonly detail: string;
}

export interface PublicStatusResponse {
  readonly overallStatus: 'operational' | 'degraded_performance' | 'partial_outage' | 'maintenance';
  readonly service: string;
  readonly version: string;
  readonly dataResidencyRegion: string;
  readonly timestamp: string;
  readonly correlationId: string;
  readonly components: PublicStatusComponent[];
  readonly maintenanceWindows: MaintenanceWindowRecord[];
  readonly slaTargets: {
    readonly apiAvailabilityTarget: string;
    readonly rpoTargetMinutes: number;
    readonly rtoTargetMinutes: number;
  };
}

export interface CspViolationSummary {
  readonly receivedAt: string;
  readonly violatedDirective: string;
  readonly disposition: string;
  readonly blockedOrigin: string;
  readonly documentOrigin: string;
  readonly correlationId: string;
}

export interface RetentionSweepSummary {
  readonly tenantId: string;
  readonly ranAt: string;
  readonly expiredUploadSessionsCleaned: number;
  readonly expiredExportFilesPurged: number;
  readonly expiredQuarantinedDocsPurged: number;
  readonly expiredDocumentsPurged: number;
  readonly skippedLegalHoldCount: number;
  readonly purgedDocumentIds: string[];
  readonly purgedExportJobIds: string[];
}

export interface AiBudgetStatusView {
  readonly tenantId: string;
  readonly periodYm: string;
  readonly externalAiEnabled: boolean;
  readonly externalOcrDegraded: boolean;
  readonly monthlyDocQuota: number;
  readonly totalDocsUsed: number;
  readonly dailyHardBudgetUsd: string;
  readonly monthlyHardBudgetUsd: string;
  readonly totalSpentUsd: string;
  readonly dailyUtilizationPct: number;
  readonly monthlyUtilizationPct: number;
  readonly alertThresholdPct: number;
  readonly alertLevel: 'NORMAL' | 'WARNING' | 'HARD_CAP_REACHED';
  readonly alertTriggered: boolean;
  readonly recommendedAction: string;
}

export interface OperationsRuntimeConfig {
  readonly now: () => Date;
  readonly dataResidencyRegion: string;
  readonly metricsAuthToken?: string;
  readonly quarantineRetentionDays: number;
  readonly aiBudgetAlertThresholdPct: number;
}

export const DEFAULT_OPERATIONS_RUNTIME_CONFIG: OperationsRuntimeConfig = {
  now: () => new Date(),
  dataResidencyRegion: 'tr-istanbul',
  metricsAuthToken: undefined,
  quarantineRetentionDays: 14,
  aiBudgetAlertThresholdPct: 80,
};
