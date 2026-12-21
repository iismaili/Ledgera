import { Money, checkJournalBalance, type CurrencyCode } from '@ledgera/money';
import type {
  AccountingRule,
  DraftAuditEntry,
  JournalDraftLine,
  PrototypeDocument,
  RecordDraftType,
  ReviewFlag,
} from './prototype-types';

export interface JournalValidationSummary {
  readonly valid: boolean;
  readonly balanced: boolean;
  readonly totalDebit: string;
  readonly totalCredit: string;
  readonly difference: string;
  readonly errors: readonly string[];
}

/**
 * Yevmiye taslağının borç-alacak eşitliğini yalnızca @ledgera/money (Decimal) ile doğrular.
 * IEEE floating-point aritmetiği kesinlikle kullanılmaz.
 */
export function validateJournalDraft(
  lines: readonly JournalDraftLine[],
  currency: CurrencyCode = 'TRY',
): JournalValidationSummary {
  if (lines.length === 0) {
    return {
      valid: false,
      balanced: false,
      totalDebit: '0.00',
      totalCredit: '0.00',
      difference: '0.00',
      errors: ['Yevmiye fişi taslağında en az iki satır bulunmalıdır.'],
    };
  }

  const errors: string[] = [];
  const parsedLines: Array<{ debit: Money; credit: Money }> = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) {
      continue;
    }
    if (!line.accountCode.trim()) {
      errors.push(`Satır ${i + 1}: Hesap kodu boş bırakılamaz.`);
    }
    try {
      const debit = Money.fromString(line.debit.trim() || '0.00', currency);
      const credit = Money.fromString(line.credit.trim() || '0.00', currency);
      if (debit.isNegative() || credit.isNegative()) {
        errors.push(`Satır ${i + 1}: Negatif borç veya alacak tutarı girilemez.`);
        continue;
      }
      if (!debit.isZero() && !credit.isZero()) {
        errors.push(`Satır ${i + 1}: Aynı satırda hem borç hem alacak dolu olamaz.`);
        continue;
      }
      parsedLines.push({ debit, credit });
    } catch {
      errors.push(`Satır ${i + 1}: Geçersiz ondalık tutar biçimi (örn. 1250.50 kullanın).`);
    }
  }

  if (errors.length > 0) {
    return {
      valid: false,
      balanced: false,
      totalDebit: '0.00',
      totalCredit: '0.00',
      difference: '0.00',
      errors,
    };
  }

  const balance = checkJournalBalance(parsedLines, currency);
  const balanceErrors: string[] = [];
  if (!balance.balanced) {
    balanceErrors.push(
      `Borç (${balance.totalDebit.toFixed()} ${currency}) ile Alacak (${balance.totalCredit.toFixed()} ${currency}) eşit değil. Fark: ${balance.difference.abs().toFixed()} ${currency}.`,
    );
  }

  return {
    valid: balance.balanced,
    balanced: balance.balanced,
    totalDebit: balance.totalDebit.toFixed(),
    totalCredit: balance.totalCredit.toFixed(),
    difference: balance.difference.toFixed(),
    errors: balanceErrors,
  };
}

export interface BulkApprovalEligibility {
  readonly eligible: boolean;
  readonly reasons: readonly string[];
}

export const BULK_APPROVAL_CONFIDENCE_THRESHOLD = 0.95;

export function resolveRecordDraftType(doc: PrototypeDocument): RecordDraftType {
  if (doc.recordType) return doc.recordType;
  return doc.documentType === 'e_dispatch' || doc.status === 'classified_no_entry'
    ? 'dispatch_note'
    : 'journal_entry';
}

export function deriveDocumentReviewFlags(
  doc: PrototypeDocument,
  minConfidence = BULK_APPROVAL_CONFIDENCE_THRESHOLD,
): readonly ReviewFlag[] {
  const flags: ReviewFlag[] = [];
  const recordType = resolveRecordDraftType(doc);
  if (recordType !== 'journal_entry') {
    flags.push({
      code: 'MVP_NON_JOURNAL_SCOPE',
      severity: 'error',
      blockingForApproval: true,
      blockingForBulk: true,
      label: recordType === 'dispatch_note' ? 'İrsaliye (Fiş Yok)' : 'Ön Muhasebe (v2)',
      message: 'ADR-0001: MVP kapsamında yevmiye fişi üretilmez.',
      remediation: 'Belgeyi v2 eşleştirmesi için saklayın.',
    });
    return flags;
  }
  if (doc.direction === 'mismatch' || doc.direction === 'unknown') {
    flags.push({
      code: 'DIRECTION_MISMATCH',
      severity: 'error',
      blockingForApproval: true,
      blockingForBulk: true,
      label: 'Yön/VKN Uyuşmazlığı',
      message: 'Belge VKN aktif firmayla uyuşmuyor.',
      remediation: 'Firmayı doğrulayın veya reddedin.',
      fieldKey: 'counterparty_tax_id',
    });
  }
  if (doc.overallConfidence < minConfidence) {
    const pct = Math.round(doc.overallConfidence * 100);
    flags.push({
      code: 'LOW_CONFIDENCE',
      severity: doc.overallConfidence < 0.8 ? 'error' : 'warning',
      blockingForApproval: false,
      blockingForBulk: true,
      label: `Düşük Güven (%${pct})`,
      message: `Güven %${pct} eşik altında.`,
      remediation: 'Kaynakla karşılaştırıp tekil onaylayın.',
      fieldKey: doc.fields.find((f) => f.confidence < 0.8)?.key,
    });
  }
  const missingAcc = doc.journalLines.find(
    (l) =>
      !l.accountCode.trim() ||
      l.accountCode.endsWith('.99.000') ||
      l.accountName.includes('Eşleşmeyen'),
  );
  if (missingAcc) {
    flags.push({
      code: 'MISSING_ACCOUNT',
      severity: 'error',
      blockingForApproval: true,
      blockingForBulk: true,
      label: 'Eksik Hesap',
      message: `Hesap eksik: ${missingAcc.accountCode || 'BOŞ'}`,
      remediation: 'Çalışır alt hesap girin.',
      fieldKey: missingAcc.sourceFieldKey ?? 'counterparty_tax_id',
    });
  }
  const balance = validateJournalDraft(doc.journalLines, doc.currency);
  if (!balance.balanced) {
    flags.push({
      code: 'RECONCILIATION_MISMATCH',
      severity: 'error',
      blockingForApproval: true,
      blockingForBulk: true,
      label: 'Mutabakat Farkı',
      message: balance.errors[0] ?? 'Borç ≠ Alacak.',
      remediation: 'Borç = Alacak yapın.',
      fieldKey: 'tax_amount',
    });
  }
  if (doc.currency !== 'TRY' || (doc.regulatoryNotes && doc.regulatoryNotes.length > 0)) {
    flags.push({
      code: 'REGULATORY_DECISION_REQUIRED',
      severity: 'warning',
      blockingForApproval: false,
      blockingForBulk: true,
      label: 'Mevzuat Kararı',
      message: doc.regulatoryNotes?.[0] ?? `${doc.currency} mevzuat onayı gerekli.`,
      remediation: 'Açık mevzuat onayı verin.',
    });
  }
  return flags;
}

export interface SingleApprovalEligibility {
  readonly eligible: boolean;
  readonly requiresRegulatoryAck: boolean;
  readonly blockingReasons: readonly string[];
}

export function evaluateSingleApprovalEligibility(
  doc: PrototypeDocument,
  options?: { acknowledgeRegulatory?: boolean },
): SingleApprovalEligibility {
  const blockingReasons: string[] = [];
  if (doc.status === 'approved' || doc.status === 'exported' || doc.status === 'rejected') {
    blockingReasons.push(`"${doc.status}" durumu onaylanamaz.`);
  }
  const flags = deriveDocumentReviewFlags(doc);
  for (const f of flags) {
    if (f.blockingForApproval) blockingReasons.push(f.message);
  }
  const requiresRegulatoryAck = flags.some((f) => f.code === 'REGULATORY_DECISION_REQUIRED');
  if (requiresRegulatoryAck && !options?.acknowledgeRegulatory) {
    blockingReasons.push('Mevzuat kararı açık onay kutusu işaretlenmelidir.');
  }
  return { eligible: blockingReasons.length === 0, requiresRegulatoryAck, blockingReasons };
}

export function evaluateBulkApprovalEligibility(
  doc: PrototypeDocument,
  minConfidence = BULK_APPROVAL_CONFIDENCE_THRESHOLD,
): BulkApprovalEligibility {
  const reasons: string[] = [];
  if (doc.documentType === 'e_dispatch' || doc.status === 'classified_no_entry') {
    reasons.push('İrsaliye toplu onaylanamaz.');
  }
  if (doc.status !== 'draft_ready') {
    reasons.push(`Durum "${doc.status}"; yalnızca Taslak Hazır toplu onaylanır.`);
  }
  if (doc.direction !== 'purchase' && doc.direction !== 'sale') {
    reasons.push('Yön/VKN uyuşmazlığı.');
  }
  if (doc.overallConfidence < minConfidence) {
    reasons.push(`Güven (%${Math.round(doc.overallConfidence * 100)}) eşik altında.`);
  }
  if (
    doc.reviewReasons.length > 0 ||
    doc.currency !== 'TRY' ||
    (doc.regulatoryNotes?.length ?? 0) > 0
  ) {
    reasons.push('Açık inceleme/mevzuat uyarısı var.');
  }
  if (!validateJournalDraft(doc.journalLines, doc.currency).balanced) {
    reasons.push('Borç ≠ Alacak.');
  }
  return { eligible: reasons.length === 0, reasons };
}

export function applyDraftLifecycleAction(
  doc: PrototypeDocument,
  action:
    | 'approve'
    | 'bulk_approve'
    | 'reject'
    | 'reopen'
    | 'revoke_approval'
    | 'mark_exported'
    | 'open_exported_revision',
  params: { actor: string; reason: string; timestamp: string },
): PrototypeDocument {
  const ver = doc.version ?? 1;
  const rev = doc.revisionNumber ?? 1;
  const bal = validateJournalDraft(doc.journalLines, doc.currency);
  let nextStatus = doc.status;
  let nextRev = rev;
  let auditAction: DraftAuditEntry['action'] = 'edited';

  if (action === 'approve' || action === 'bulk_approve') {
    nextStatus = 'approved';
    auditAction = action === 'bulk_approve' ? 'bulk_approved' : 'approved';
  } else if (action === 'reject') {
    if (doc.status === 'approved' || doc.status === 'exported') return doc;
    nextStatus = 'rejected';
    auditAction = 'rejected';
  } else if (action === 'reopen') {
    if (doc.status !== 'rejected') return doc;
    nextStatus = bal.balanced ? 'draft_ready' : 'validation_pending';
    auditAction = 'reopened';
  } else if (action === 'revoke_approval') {
    if (doc.status !== 'approved') return doc;
    nextStatus = 'draft_ready';
    nextRev = rev + 1;
    auditAction = 'approval_revoked';
  } else if (action === 'mark_exported') {
    if (doc.status !== 'approved') return doc;
    nextStatus = 'exported';
    auditAction = 'exported';
  } else if (action === 'open_exported_revision') {
    if (doc.status !== 'exported') return doc;
    nextStatus = 'draft_ready';
    nextRev = rev + 1;
    auditAction = 'revision_opened';
  }

  const nextVer = ver + 1;
  return {
    ...doc,
    status: nextStatus,
    version: nextVer,
    revisionNumber: nextRev,
    auditTrail: [
      ...(doc.auditTrail ?? []),
      {
        id: `aud-${doc.id}-${nextVer}`,
        action: auditAction,
        revisionNumber: nextRev,
        version: nextVer,
        actor: params.actor,
        timestamp: params.timestamp,
        reason: params.reason,
        beforeSummary: `${doc.status}·v${rev}`,
        afterSummary: `${nextStatus}·v${nextRev}·${bal.totalDebit}`,
      },
    ],
  };
}

export interface DryRunRuleResult {
  readonly matched: boolean;
  readonly summary: string;
  readonly previewLines: readonly JournalDraftLine[];
  readonly validation: JournalValidationSummary;
}

/**
 * Kullanıcı kuralını canlı bir örnek belge üzerinde kalıcı değişiklik yapmadan test eder (dry-run).
 */
export function dryRunAccountingRule(
  rule: AccountingRule,
  doc: PrototypeDocument,
): DryRunRuleResult {
  const taxIdMatches = rule.matchTaxId.trim() === doc.counterpartyTaxId.trim();
  const directionMatches = rule.direction === doc.direction;

  if (!taxIdMatches || !directionMatches) {
    return {
      matched: false,
      summary: !taxIdMatches
        ? `Kural eşleşmedi: Kural VKN (${rule.matchTaxId}) ≠ Belge VKN (${doc.counterpartyTaxId}).`
        : `Kural eşleşmedi: Kural yönü (${rule.direction}) ≠ Belge yönü (${doc.direction}).`,
      previewLines: [],
      validation: validateJournalDraft([], doc.currency),
    };
  }

  const netField = doc.fields.find((f) => f.key === 'tax_exclusive_amount')?.value;
  const vatField = doc.fields.find((f) => f.key === 'tax_amount')?.value;
  const totalMoney = Money.fromString(doc.totalAmount, doc.currency);

  let netMoney: Money;
  let vatMoney: Money;
  if (netField && vatField) {
    netMoney = Money.fromString(netField, doc.currency);
    vatMoney = Money.fromString(vatField, doc.currency);
    if (!netMoney.add(vatMoney).equals(totalMoney)) {
      vatMoney = totalMoney.subtract(netMoney);
    }
  } else {
    // Örnek dry-run ayrıştırması (%20 varsayılan gösterim; kesin oran belge satırından gelir)
    netMoney = totalMoney.multiplyByRate('0.833333');
    vatMoney = totalMoney.subtract(netMoney);
  }

  const isPurchase = rule.direction === 'purchase';
  const previewLines: JournalDraftLine[] = isPurchase
    ? [
        {
          id: 'dry-1',
          accountCode: rule.expenseOrRevenueAccount,
          accountName: `${rule.name} — Matrah`,
          description: `${doc.documentNo} ${doc.counterpartyName}`,
          debit: netMoney.toFixed(),
          credit: '0.00',
          provenance: `Dry-Run · Kural ${rule.version}`,
        },
        {
          id: 'dry-2',
          accountCode: rule.vatAccount,
          accountName: 'İndirilecek KDV',
          description: `${doc.documentNo} KDV`,
          debit: vatMoney.toFixed(),
          credit: '0.00',
          provenance: `Dry-Run · Kural ${rule.version}`,
        },
        {
          id: 'dry-3',
          accountCode: rule.counterpartyAccount,
          accountName: `Cari — ${doc.counterpartyName}`,
          description: `${doc.documentNo} Cari Alacak`,
          debit: '0.00',
          credit: totalMoney.toFixed(),
          provenance: `Dry-Run · VKN ${rule.matchTaxId}`,
        },
      ]
    : [
        {
          id: 'dry-1',
          accountCode: rule.counterpartyAccount,
          accountName: `Alıcı — ${doc.counterpartyName}`,
          description: `${doc.documentNo} Cari Borç`,
          debit: totalMoney.toFixed(),
          credit: '0.00',
          provenance: `Dry-Run · VKN ${rule.matchTaxId}`,
        },
        {
          id: 'dry-2',
          accountCode: rule.expenseOrRevenueAccount,
          accountName: `${rule.name} — Gelir`,
          description: `${doc.documentNo} Satış`,
          debit: '0.00',
          credit: netMoney.toFixed(),
          provenance: `Dry-Run · Kural ${rule.version}`,
        },
        {
          id: 'dry-3',
          accountCode: rule.vatAccount,
          accountName: 'Hesaplanan KDV',
          description: `${doc.documentNo} KDV`,
          debit: '0.00',
          credit: vatMoney.toFixed(),
          provenance: `Dry-Run · Kural ${rule.version}`,
        },
      ];

  const validation = validateJournalDraft(previewLines, doc.currency);

  return {
    matched: true,
    summary: `Kural eşleşti (${rule.version}): ${previewLines.length} dengeli yevmiye satırı önizlendi.`,
    previewLines,
    validation,
  };
}

const FORMULA_TRIGGER_RE = /^[\s]*[=+\-@\t\r]/;

/**
 * CSV/Excel formül enjeksiyonu kaçışı (.agents/rules/export-formats.md).
 * Export önizlemesinde de hangi hücrelerin güvenli kaçışa alındığını şeffaf gösterir.
 */
export function escapeSpreadsheetCell(raw: string): { escaped: string; wasNeutralized: boolean } {
  if (FORMULA_TRIGGER_RE.test(raw)) {
    return { escaped: `'${raw}`, wasNeutralized: true };
  }
  return { escaped: raw, wasNeutralized: false };
}
