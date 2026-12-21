export const PILOT_STORE_TOKEN = Symbol('PILOT_STORE_TOKEN');
export const PILOT_CONFIG_TOKEN = Symbol('PILOT_CONFIG_TOKEN');

export type PilotCohortStatus = 'PENDING_CONSENT' | 'ACTIVE' | 'PAUSED' | 'COMPLETED';

export type PilotTaskType =
  | 'DOCUMENT_UPLOAD'
  | 'DOCUMENT_REVIEW'
  | 'DRAFT_APPROVAL'
  | 'RULE_CREATION'
  | 'EXPORT_GENERATION';

export type PilotTaskOutcome = 'COMPLETED' | 'ABANDONED' | 'ERROR';

export type PilotFeedbackCategory =
  | 'ONBOARDING'
  | 'UPLOAD_QUEUE'
  | 'REVIEW_UX'
  | 'ACCOUNTING_RULES'
  | 'EXPORT_IMPORT'
  | 'PERFORMANCE'
  | 'GENERAL';

export type PilotDefectCategory =
  | 'FALSE_POSITIVE'
  | 'FALSE_NEGATIVE'
  | 'LOW_CONFIDENCE_FIELD'
  | 'ACCOUNTING_RULE_ERROR'
  | 'EXPORT_TEMPLATE_MISMATCH'
  | 'UX_FRICTION'
  | 'ZERO_TOLERANCE_INCIDENT';

export type PilotDefectSeverity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';

export type PilotDefectStatus = 'OPEN' | 'TRIAGED' | 'FIXED_WITH_REGRESSION' | 'CLOSED';

export interface PilotCohortReadinessRecord {
  readonly tenantId: string;
  readonly cohortLabel: string;
  readonly status: PilotCohortStatus;
  readonly maxCompanies: number;
  readonly dataProcessingNoticeAccepted: boolean;
  readonly pilotAgreementSigned: boolean;
  readonly accessApprovalCompleted: boolean;
  readonly anonymizedOrConsentedDatasetOnly: boolean;
  readonly targetProgramName: string;
  readonly targetProgramVersion: string;
  readonly notes: string;
  readonly updatedByUserId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PilotTaskEventRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly actorUserId: string;
  readonly actorRole: string;
  readonly taskType: PilotTaskType;
  readonly outcome: PilotTaskOutcome;
  readonly durationMs: number;
  readonly errorCode: string | null;
  readonly abandonedStep: string | null;
  readonly createdAt: string;
}

export interface PilotFeedbackRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly actorUserId: string;
  readonly actorRole: string;
  readonly category: PilotFeedbackCategory;
  readonly csatScore: number; // 1..5
  readonly npsScore: number; // 0..10
  readonly commentRedacted: string;
  readonly createdAt: string;
}

export interface PilotDefectRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string | null;
  readonly category: PilotDefectCategory;
  readonly severity: PilotDefectSeverity;
  readonly status: PilotDefectStatus;
  readonly impactScore: number; // 1..5
  readonly frequencyCount: number; // >= 1
  readonly priorityScore: number;
  readonly titleRedacted: string;
  readonly summaryRedacted: string;
  readonly fieldName: string | null;
  readonly ruleId: string | null;
  readonly documentId: string | null;
  readonly rootCauseRedacted: string | null;
  readonly remediationRedacted: string | null;
  readonly regressionTestRef: string | null;
  readonly reportedByUserId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface FieldAccuracyMetric {
  readonly fieldName: string;
  readonly sampleCount: number;
  readonly manualCorrectionCount: number;
  readonly lowConfidenceCount: number;
  readonly accuracyPct: number;
  readonly manualCorrectionRatePct: number;
}

export interface Faz01BenchmarkComparison {
  readonly metricCode: string;
  readonly labelTr: string;
  readonly faz01Target: string;
  readonly measuredValue: string;
  readonly status: 'PASS' | 'WARN' | 'FAIL' | 'INSUFFICIENT_SAMPLE';
}

export interface PilotTelemetrySummary {
  readonly tenantId: string;
  readonly companyId: string | null;
  readonly generatedAt: string;
  readonly cohortReadiness: PilotCohortReadinessRecord | null;
  readonly extractionMetrics: {
    readonly totalExtractions: number;
    readonly tierDistribution: Record<'0' | '1' | '2' | '3' | '4', number>;
    readonly tier0To3ZeroCostPct: number;
    readonly processingDurationMs: {
      readonly avg: number;
      readonly p50: number;
      readonly p95: number;
    };
    readonly totalAiCostUsd: string;
    readonly avgAiCostPerDocUsd: string;
    readonly p95AiCostPerDocUsd: string;
    readonly fieldAccuracy: FieldAccuracyMetric[];
  };
  readonly workflowMetrics: {
    readonly totalDrafts: number;
    readonly approvedDrafts: number;
    readonly exportedDrafts: number;
    readonly touchlessApprovedDrafts: number;
    readonly manuallyEditedApprovedDrafts: number;
    readonly touchlessDraftRatePct: number;
  };
  readonly userExperienceMetrics: {
    readonly totalTaskEvents: number;
    readonly taskCompletionRatePct: number;
    readonly taskAbandonmentRatePct: number;
    readonly taskErrorRatePct: number;
    readonly feedbackCount: number;
    readonly avgCsat: number | null;
    readonly npsScore: number | null;
  };
  readonly defectSummary: {
    readonly total: number;
    readonly openCount: number;
    readonly byCategory: Record<PilotDefectCategory, number>;
    readonly bySeverity: Record<PilotDefectSeverity, number>;
  };
  readonly faz01Comparison: Faz01BenchmarkComparison[];
  readonly zeroTolerancePassed: boolean;
  readonly acceptanceGateStatus:
    | 'BLOCKED_ZERO_TOLERANCE'
    | 'PENDING_CONSENT_GATE'
    | 'INSUFFICIENT_DATA'
    | 'READY_FOR_STAKEHOLDER_REVIEW';
}

export interface RuleUsageItem {
  readonly ruleId: string;
  readonly ruleName: string;
  readonly ruleType: string;
  readonly status: string;
  readonly currentVersionNumber: number;
  readonly appliedLineCount: number;
  readonly overriddenCount: number;
  readonly overrideRatePct: number;
  readonly needsTuning: boolean;
}

export interface RuleUsageAnalyticsReport {
  readonly tenantId: string;
  readonly companyId: string;
  readonly generatedAt: string;
  readonly totalRules: number;
  readonly publishedRules: number;
  readonly totalRuleApplications: number;
  readonly totalApprovedAccountCorrections: number;
  readonly suggestionQuality: {
    readonly totalSuggestions: number;
    readonly pendingCount: number;
    readonly approvedCount: number;
    readonly rejectedCount: number;
    readonly acceptanceRatePct: number;
    readonly avgConsistencyRatio: string;
  };
  readonly rules: RuleUsageItem[];
}

export interface ZeroToleranceBreachItem {
  readonly code:
    | 'UNBALANCED_DRAFT'
    | 'DUPLICATE_ACTIVE_DRAFT'
    | 'UNAPPROVED_EXPORTED_DRAFT'
    | 'OPEN_ZERO_TOLERANCE_DEFECT';
  readonly resourceId: string;
  readonly companyId: string | null;
  readonly detailTr: string;
}

export interface ZeroToleranceReport {
  readonly tenantId: string;
  readonly generatedAt: string;
  readonly passed: boolean;
  readonly status: 'PASS' | 'BLOCKED_ZERO_TOLERANCE';
  readonly confirmedBreaches: ZeroToleranceBreachItem[];
  readonly blockedSecurityEvents: {
    readonly crossTenantDeniedCount: number;
    readonly unapprovedExportDeniedCount: number;
    readonly duplicateBlockedCount: number;
  };
  readonly resolvedZeroToleranceDefects: number;
}

export interface TargetProgramCompatibilityEntry {
  readonly profileCode: string;
  readonly targetProgram: string;
  readonly displayName: string;
  readonly templateVersion: string;
  readonly status: 'ACTIVE' | 'LOCKED_PENDING_OFFICIAL_TEMPLATE';
  readonly schemaFingerprintSha256: string;
  readonly fileFormat: string;
  readonly defaultEncoding: string;
  readonly columnCount: number;
  readonly pilotRegisteredProgramVersion: string | null;
  readonly changeMonitoringSopRef: string;
  readonly lockReasonTr: string | null;
}

export interface TargetProgramCompatibilityMatrix {
  readonly tenantId: string;
  readonly generatedAt: string;
  readonly monitoringCadence: string;
  readonly policyNoteTr: string;
  readonly entries: TargetProgramCompatibilityEntry[];
}

export interface PilotRuntimeConfig {
  readonly now: () => Date;
  readonly lowConfidenceThreshold: number;
  readonly faz01XmlP95MsTarget: number;
  readonly faz01MaxAvgAiCostUsd: string;
  readonly faz01MinTouchlessTargetPct: number;
}

export const DEFAULT_PILOT_RUNTIME_CONFIG: PilotRuntimeConfig = {
  now: () => new Date(),
  lowConfidenceThreshold: 0.85,
  faz01XmlP95MsTarget: 3000,
  faz01MaxAvgAiCostUsd: '0.015000',
  faz01MinTouchlessTargetPct: 70,
};

export interface PilotStore {
  getCohortReadiness(tenantId: string): Promise<PilotCohortReadinessRecord | null>;
  saveCohortReadiness(record: PilotCohortReadinessRecord): Promise<PilotCohortReadinessRecord>;

  appendTaskEvent(event: PilotTaskEventRecord): Promise<PilotTaskEventRecord>;
  listTaskEvents(tenantId: string, companyId?: string): Promise<PilotTaskEventRecord[]>;

  appendFeedback(feedback: PilotFeedbackRecord): Promise<PilotFeedbackRecord>;
  listFeedback(tenantId: string, companyId?: string): Promise<PilotFeedbackRecord[]>;

  saveDefect(defect: PilotDefectRecord): Promise<PilotDefectRecord>;
  findDefectById(tenantId: string, defectId: string): Promise<PilotDefectRecord | null>;
  listDefects(tenantId: string, companyId?: string): Promise<PilotDefectRecord[]>;
}
