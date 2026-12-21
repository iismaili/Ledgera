import { randomUUID } from 'node:crypto';
import { StructuredLogger, REDACTED, redactString } from '@ledgera/logger';
import type { AuditLogRecord } from '../auth/auth.types.js';
import type { IdentityStore } from '../auth/identity.store.js';

const FORBIDDEN_AUDIT_METADATA_KEY_RE =
  /(password|passwd|secret|token|cookie|authorization|email|phone|tckn|vkn|iban|ocr|raw|body)/i;

const CRITICAL_SECURITY_ALERT_RE =
  /(cross_tenant|tenant_isolation|malware|quarantine|xxe|ssrf|privilege_escalation|session_hijack|ai_budget_exceeded|hard_cap_exceeded)/i;
const HIGH_SECURITY_ALERT_RE =
  /(blocked_locked|brute_force|csrf_denied|quota_exceeded|circuit_open|rate_limit|tamper|denied|ai\.budget\.warning)/i;

export function classifySecurityAlertSeverity(
  action: string,
  outcome: 'success' | 'denied' | 'error',
  reasonCode?: string | null,
): 'critical' | 'high' | null {
  const signal = `${action} ${reasonCode ?? ''}`;
  if (CRITICAL_SECURITY_ALERT_RE.test(signal)) {
    return 'critical';
  }
  if (outcome === 'denied' && HIGH_SECURITY_ALERT_RE.test(signal)) {
    return 'high';
  }
  if (HIGH_SECURITY_ALERT_RE.test(signal) && outcome !== 'success') {
    return 'high';
  }
  return null;
}

export interface RecordAuditInput {
  readonly tenantId: string;
  readonly companyId?: string | null;
  readonly actorUserId?: string | null;
  readonly actorRole?: string | null;
  readonly action: string;
  readonly resourceType: string;
  readonly resourceId?: string | null;
  readonly outcome?: 'success' | 'denied' | 'error';
  readonly reasonCode?: string | null;
  readonly correlationId: string;
  readonly sourceIpHash?: string | null;
  readonly userAgentHash?: string | null;
  readonly metadata?: Record<string, unknown>;
}

function sanitizeAuditMetadata(input?: Record<string, unknown>): Record<string, unknown> {
  if (!input) {
    return {};
  }
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (FORBIDDEN_AUDIT_METADATA_KEY_RE.test(key)) {
      safe[key] = REDACTED;
      continue;
    }
    if (typeof value === 'string') {
      safe[key] = redactString(value).slice(0, 200);
    } else if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
      safe[key] = value;
    }
  }
  return safe;
}

/**
 * Append-only güvenlik ve uyumluluk denetim izi servisi (FAZ-02 Bölüm 5).
 * Asla parola, token, ham e-posta, TCKN/VKN veya belge gövdesi kaydetmez.
 */
export class AuditService {
  constructor(
    private readonly store: IdentityStore,
    private readonly logger: StructuredLogger,
    private readonly nowFn: () => Date = () => new Date(),
  ) {}

  async record(input: RecordAuditInput): Promise<AuditLogRecord> {
    const entry: AuditLogRecord = {
      id: randomUUID(),
      tenantId: input.tenantId,
      companyId: input.companyId ?? null,
      actorUserId: input.actorUserId ?? null,
      actorRole: input.actorRole ?? null,
      action: input.action,
      resourceType: input.resourceType,
      resourceId: input.resourceId ?? null,
      outcome: input.outcome ?? 'success',
      reasonCode: input.reasonCode ?? null,
      correlationId: input.correlationId,
      sourceIpHash: input.sourceIpHash ?? null,
      userAgentHash: input.userAgentHash ?? null,
      metadataJson: sanitizeAuditMetadata(input.metadata),
      createdAt: this.nowFn(),
    };

    const saved = await this.store.appendAuditLog(entry);
    const alertSeverity = classifySecurityAlertSeverity(
      entry.action,
      entry.outcome,
      entry.reasonCode,
    );
    const logMeta = {
      correlationId: entry.correlationId,
      tenantId: entry.tenantId,
      companyId: entry.companyId ?? undefined,
      actorUserId: entry.actorUserId ?? undefined,
      component: 'audit',
      eventType: entry.action,
      outcome: entry.outcome,
      errorCode: entry.reasonCode ?? undefined,
      alertSeverity: alertSeverity ?? undefined,
    };
    if (alertSeverity) {
      this.logger.warn(`security.alert:${entry.action}`, logMeta);
    } else {
      this.logger.info(`audit:${entry.action}`, logMeta);
    }
    return saved;
  }
}
