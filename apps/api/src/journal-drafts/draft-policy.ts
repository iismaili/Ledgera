import { BULK_APPROVAL_MIN_CONFIDENCE } from '@ledgera/contracts';
import { compareDecimalStrings, evaluateJournalLinesBalance } from './draft-builder.js';
import type { JournalDraftRecord } from './journal-drafts.types.js';

export interface PolicyDecision {
  readonly allowed: boolean;
  readonly reasonCode: string | null;
  readonly messageTr: string;
}

/**
 * Tekil insan onayı sunucu kapısı.
 * Frontend buton gizleme asla güvenlik kontrolü değildir; tüm değişmezler burada doğrulanır.
 */
export function evaluateSingleApprovalPolicy(
  draft: JournalDraftRecord,
  options: { acknowledgeRegulatoryDecisions: boolean },
): PolicyDecision {
  if (draft.recordType !== 'JOURNAL_ENTRY') {
    return {
      allowed: false,
      reasonCode: 'MVP_NON_JOURNAL_RECORD_TYPE',
      messageTr: `Kayıt türü (${draft.recordType}) MVP yevmiye onay akışında onaylanamaz (ADR-0001).`,
    };
  }

  if (draft.status === 'APPROVED') {
    return {
      allowed: false,
      reasonCode: 'DRAFT_ALREADY_APPROVED',
      messageTr: 'Bu fiş taslağı zaten onaylanmış.',
    };
  }

  if (draft.status === 'EXPORTED') {
    return {
      allowed: false,
      reasonCode: 'DRAFT_ALREADY_EXPORTED',
      messageTr:
        'Dışa aktarılmış kayıt tekrar onaylanamaz; değişiklik için yeni sürüm açılmalıdır.',
    };
  }

  if (draft.status === 'REJECTED') {
    return {
      allowed: false,
      reasonCode: 'DRAFT_REJECTED_MUST_REOPEN',
      messageTr: 'Reddedilmiş taslak doğrudan onaylanamaz; önce yeniden incelemeye alınmalıdır.',
    };
  }

  if (draft.status === 'SUPERSEDED') {
    return {
      allowed: false,
      reasonCode: 'DRAFT_SUPERSEDED',
      messageTr: 'Yerine yeni sürüm açılmış eski taslak onaylanamaz.',
    };
  }

  const liveBalance = evaluateJournalLinesBalance(draft.lines, draft.currency);
  if (!liveBalance.balanced || !draft.isBalanced) {
    return {
      allowed: false,
      reasonCode: 'JOURNAL_UNBALANCED',
      messageTr: liveBalance.errors[0] ?? 'Borç ve alacak toplamları eşit olmadan fiş onaylanamaz.',
    };
  }

  for (const line of draft.lines) {
    if (!line.accountCode) {
      return {
        allowed: false,
        reasonCode: 'MISSING_LINE_ACCOUNT_CODE',
        messageTr: `Satır ${line.lineNumber} için hesap kodu eksik; manuel hesap seçilmeden onaylanamaz.`,
      };
    }
    if (!line.sourceField.trim()) {
      return {
        allowed: false,
        reasonCode: 'MISSING_LINE_SOURCE_TRACEABILITY',
        messageTr: `Satır ${line.lineNumber} kaynak belge alanına bağlı değil.`,
      };
    }
  }

  const blockingFlag = draft.reviewFlags.find((f) => f.blockingForApproval);
  if (blockingFlag) {
    return {
      allowed: false,
      reasonCode: `BLOCKING_FLAG_${blockingFlag.code}`,
      messageTr: blockingFlag.messageTr,
    };
  }

  const hasRegulatoryFlag = draft.reviewFlags.some(
    (f) => f.code === 'REGULATORY_DECISION_REQUIRED',
  );
  if (hasRegulatoryFlag && !options.acknowledgeRegulatoryDecisions) {
    return {
      allowed: false,
      reasonCode: 'REGULATORY_ACKNOWLEDGEMENT_REQUIRED',
      messageTr:
        'Bu fiş mevzuat kararı gerektiren kalemler (tevkifat/istisna/iade/döviz) içeriyor; açık mevzuat onayı (acknowledgeRegulatoryDecisions=true) zorunludur.',
    };
  }

  return { allowed: true, reasonCode: null, messageTr: 'Onay kapısı doğrulandı.' };
}

/**
 * Toplu onay sunucu kapısı: yalnızca yüksek güven, uyarısız, mevzuat kararı gerektirmeyen,
 * borç=alacak mutabık JOURNAL_ENTRY taslakları kayıt başına onaylanabilir.
 */
export function evaluateBulkApprovalPolicy(
  draft: JournalDraftRecord,
  minConfidence: string = BULK_APPROVAL_MIN_CONFIDENCE,
): PolicyDecision {
  const singleCheck = evaluateSingleApprovalPolicy(draft, {
    acknowledgeRegulatoryDecisions: false,
  });
  if (!singleCheck.allowed) {
    return singleCheck;
  }

  if (draft.reconciliationOutcome !== 'PASSED') {
    return {
      allowed: false,
      reasonCode: 'BULK_RECONCILIATION_NOT_PASSED',
      messageTr: `Belge mutabakat durumu "${draft.reconciliationOutcome}"; toplu onay yalnızca PASSED belgeler içindir.`,
    };
  }

  if (compareDecimalStrings(draft.overallConfidence, minConfidence) < 0) {
    return {
      allowed: false,
      reasonCode: 'BULK_CONFIDENCE_BELOW_THRESHOLD',
      messageTr: `Güven skoru (${draft.overallConfidence}) toplu onay eşiğinin (${minConfidence}) altında.`,
    };
  }

  const bulkBlocking = draft.reviewFlags.find((f) => f.blockingForBulkApproval);
  if (bulkBlocking) {
    return {
      allowed: false,
      reasonCode: `BULK_BLOCKED_${bulkBlocking.code}`,
      messageTr: `Toplu onay engellendi (${bulkBlocking.code}): ${bulkBlocking.messageTr}`,
    };
  }

  return { allowed: true, reasonCode: null, messageTr: 'Toplu onay eşiklerini geçiyor.' };
}

/**
 * Kesinleştirme / Dışa Aktarma (FAZ-11) öncesi sunucu tarafı insan onayı zorunluluk kapısı.
 * Onaylanmamış, reddedilmiş, dengesiz veya irsaliye kayıtlar bu kapıdan asla geçemez.
 */
export function evaluateFinalizeExportGatePolicy(draft: JournalDraftRecord): PolicyDecision {
  if (draft.recordType !== 'JOURNAL_ENTRY') {
    return {
      allowed: false,
      reasonCode: 'EXPORT_GATE_NON_JOURNAL_RECORD',
      messageTr: `Kayıt türü (${draft.recordType}) MVP yevmiye dışa aktarma kapısından geçemez.`,
    };
  }

  if (draft.status === 'EXPORTED') {
    return {
      allowed: false,
      reasonCode: 'EXPORT_GATE_ALREADY_EXPORTED',
      messageTr: 'Bu sürüm zaten dışa aktarılmış; tekrar dışa aktarma için yeni sürüm açılmalıdır.',
    };
  }

  if (draft.status !== 'APPROVED') {
    return {
      allowed: false,
      reasonCode: 'EXPORT_GATE_HUMAN_APPROVAL_REQUIRED',
      messageTr: `İnsan onayı olmadan dışa aktarma/kesinleştirme yasaktır (mevcut durum: ${draft.status}).`,
    };
  }

  if (!draft.approvedByUserId || !draft.approvedAt) {
    return {
      allowed: false,
      reasonCode: 'EXPORT_GATE_MISSING_APPROVAL_PROOF',
      messageTr: 'Onay aktörü veya onay zaman damgası eksik; dışa aktarma engellendi.',
    };
  }

  const liveBalance = evaluateJournalLinesBalance(draft.lines, draft.currency);
  if (!liveBalance.balanced || !draft.isBalanced) {
    return {
      allowed: false,
      reasonCode: 'EXPORT_GATE_UNBALANCED_JOURNAL',
      messageTr: 'Dengesiz yevmiye fişi kesinleştirilemez/dışa aktarılamaz.',
    };
  }

  const blocking = draft.reviewFlags.find((f) => f.blockingForApproval);
  if (blocking) {
    return {
      allowed: false,
      reasonCode: `EXPORT_GATE_BLOCKING_FLAG_${blocking.code}`,
      messageTr: blocking.messageTr,
    };
  }

  return {
    allowed: true,
    reasonCode: null,
    messageTr: 'İnsan onayı ve borç=alacak değişmezi sunucu tarafında doğrulandı.',
  };
}
