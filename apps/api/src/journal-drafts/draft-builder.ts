import { createHash, randomUUID } from 'node:crypto';
import {
  BULK_APPROVAL_MIN_CONFIDENCE,
  type AccountingRuleEvalDocumentInput,
  type ChartOfAccountsEntry,
  type DispatchNotePayload,
  type DraftReviewFlag,
  type EditJournalDraftLineInput,
  type JournalDraftLine,
  type JournalDraftStatus,
  type PreAccountingInvoicePayload,
  type RecordDraftType,
  type ValidationOutcome,
} from '@ledgera/contracts';
import { Money, checkJournalBalance, type CurrencyCode } from '@ledgera/money';
import type { AccountingRuleEvaluationResult } from '../accounting-rules/accounting-rules.types.js';
import type { JournalDraftRecord, JournalDraftSnapshot } from './journal-drafts.types.js';

export interface JournalLinesBalanceSummary {
  readonly valid: boolean;
  readonly balanced: boolean;
  readonly totalDebit: string;
  readonly totalCredit: string;
  readonly difference: string;
  readonly currency: CurrencyCode;
  readonly errors: string[];
}

export function compareDecimalStrings(left: string, right: string): -1 | 0 | 1 {
  const scale = 6;
  const toScaledBigInt = (raw: string): bigint => {
    const trimmed = raw.trim();
    const negative = trimmed.startsWith('-');
    const clean = negative || trimmed.startsWith('+') ? trimmed.slice(1) : trimmed;
    const [whole = '0', frac = ''] = clean.split('.');
    const padded = frac.padEnd(scale, '0').slice(0, scale);
    const val = BigInt(`${whole || '0'}${padded}`);
    return negative ? -val : val;
  };
  const a = toScaledBigInt(left);
  const b = toScaledBigInt(right);
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Yevmiye satırlarının borç=alacak eşitliğini yalnızca @ledgera/money (Decimal) ile hesaplar.
 * Floating-point (number) aritmetiği kullanılmaz.
 */
export function evaluateJournalLinesBalance(
  lines: ReadonlyArray<Pick<JournalDraftLine, 'lineNumber' | 'debit' | 'credit'>>,
  currency: CurrencyCode = 'TRY',
): JournalLinesBalanceSummary {
  if (lines.length === 0) {
    return {
      valid: false,
      balanced: false,
      totalDebit: '0.00',
      totalCredit: '0.00',
      difference: '0.00',
      currency,
      errors: ['Yevmiye fişi taslağında en az iki satır bulunmalıdır.'],
    };
  }

  const errors: string[] = [];
  const parsed: Array<{ debit: Money; credit: Money }> = [];

  for (const line of lines) {
    try {
      const debit = Money.fromString(line.debit, currency);
      const credit = Money.fromString(line.credit, currency);
      if (debit.isNegative() || credit.isNegative()) {
        errors.push(`Satır ${line.lineNumber}: Negatif borç veya alacak tutarı olamaz.`);
        continue;
      }
      if (!debit.isZero() && !credit.isZero()) {
        errors.push(`Satır ${line.lineNumber}: Tek satırda hem borç hem alacak dolu olamaz.`);
        continue;
      }
      if (debit.isZero() && credit.isZero()) {
        errors.push(
          `Satır ${line.lineNumber}: Borç ve alacak tutarının ikisi birden sıfır olamaz.`,
        );
        continue;
      }
      parsed.push({ debit, credit });
    } catch {
      errors.push(`Satır ${line.lineNumber}: Geçersiz ondalık tutar biçimi.`);
    }
  }

  if (errors.length > 0) {
    return {
      valid: false,
      balanced: false,
      totalDebit: '0.00',
      totalCredit: '0.00',
      difference: '0.00',
      currency,
      errors,
    };
  }

  const result = checkJournalBalance(parsed, currency);
  if (lines.length < 2) {
    errors.push('Yevmiye fişi en az iki satırdan (borç ve alacak) oluşmalıdır.');
  }
  if (!result.balanced) {
    errors.push(
      `Borç (${result.totalDebit.toFixed()} ${currency}) ve Alacak (${result.totalCredit.toFixed()} ${currency}) eşit değil; fark ${result.difference.abs().toFixed()} ${currency}.`,
    );
  }

  return {
    valid: errors.length === 0 && result.balanced,
    balanced: result.balanced && lines.length >= 2,
    totalDebit: result.totalDebit.toFixed(),
    totalCredit: result.totalCredit.toFixed(),
    difference: result.difference.toFixed(),
    currency,
    errors,
  };
}

export function buildDraftSnapshot(
  draft: Pick<
    JournalDraftRecord,
    | 'recordType'
    | 'status'
    | 'revisionNumber'
    | 'version'
    | 'documentId'
    | 'documentNumber'
    | 'issueDate'
    | 'fiscalPeriodYm'
    | 'currency'
    | 'description'
    | 'totalDebit'
    | 'totalCredit'
    | 'balanceDifference'
    | 'isBalanced'
    | 'lines'
    | 'reviewFlags'
  >,
): JournalDraftSnapshot {
  return {
    recordType: draft.recordType,
    status: draft.status,
    revisionNumber: draft.revisionNumber,
    version: draft.version,
    documentId: draft.documentId,
    documentNumber: draft.documentNumber,
    issueDate: draft.issueDate,
    fiscalPeriodYm: draft.fiscalPeriodYm,
    currency: draft.currency,
    description: draft.description,
    totalDebit: draft.totalDebit,
    totalCredit: draft.totalCredit,
    balanceDifference: draft.balanceDifference,
    isBalanced: draft.isBalanced,
    lines: draft.lines.map((line) => ({
      lineNumber: line.lineNumber,
      accountCode: line.accountCode,
      accountName: line.accountName,
      debit: line.debit,
      credit: line.credit,
      sourceField: line.sourceField,
      appliedRuleId: line.appliedRuleId,
      appliedRuleVersionNumber: line.appliedRuleVersionNumber,
      ruleTrace: line.ruleTrace,
    })),
    reviewFlagCodes: draft.reviewFlags.map((flag) => flag.code),
  };
}

export function computeSnapshotHash(snapshot: JournalDraftSnapshot): string {
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

function isAccountUsableInPeriod(
  account: ChartOfAccountsEntry | undefined,
  fiscalPeriodYm: string,
): { usable: boolean; reasonTr: string | null } {
  if (!account) {
    return { usable: false, reasonTr: 'Hesap kodu firma hesap planında bulunamadı.' };
  }
  if (!account.isActive) {
    return { usable: false, reasonTr: `Hesap (${account.code}) pasif durumda.` };
  }
  if (!account.isPostable) {
    return {
      usable: false,
      reasonTr: `Hesap (${account.code}) ana/grup hesaptır; doğrudan fiş kaydı atılamaz.`,
    };
  }
  if (
    fiscalPeriodYm < account.validFromPeriodYm ||
    (account.validToPeriodYm !== null && fiscalPeriodYm > account.validToPeriodYm)
  ) {
    return {
      usable: false,
      reasonTr: `Hesap (${account.code}) ${fiscalPeriodYm} dönemi için geçerli aralıkta değil.`,
    };
  }
  return { usable: true, reasonTr: null };
}

export interface BuildDraftFromEvaluationInput {
  readonly draftId?: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly documentId: string;
  readonly recordType: RecordDraftType;
  readonly idempotencyKey: string | null;
  readonly documentInput: AccountingRuleEvalDocumentInput;
  readonly evaluation: AccountingRuleEvaluationResult;
  readonly chartOfAccounts: ReadonlyArray<ChartOfAccountsEntry>;
  readonly overallConfidence: string;
  readonly reconciliationOutcome: ValidationOutcome;
  readonly reconciliationDifference: string;
  readonly regulatoryNotes: ReadonlyArray<string>;
  readonly description?: string;
  readonly preAccountingInvoicePayload?: PreAccountingInvoicePayload;
  readonly dispatchNotePayload?: DispatchNotePayload;
  readonly actorUserId: string;
  readonly actorRole: string;
  readonly correlationId: string;
  readonly nowIso: string;
  readonly bulkMinConfidence?: string;
}

/**
 * Doğrulanmış belge alanları ve FAZ-09 kural motoru sonucundan deterministik,
 * kaynağa ve kural sürümüne izlenebilir kayıt taslağı üretir (ADR-0001 uyumlu).
 */
export function buildDraftFromEvaluation(input: BuildDraftFromEvaluationInput): JournalDraftRecord {
  const {
    tenantId,
    companyId,
    documentId,
    recordType,
    documentInput,
    evaluation,
    chartOfAccounts,
    overallConfidence,
    reconciliationOutcome,
    reconciliationDifference,
    regulatoryNotes,
    actorUserId,
    actorRole,
    correlationId,
    nowIso,
  } = input;

  const bulkMinConfidence = input.bulkMinConfidence ?? BULK_APPROVAL_MIN_CONFIDENCE;
  const currency = documentInput.currency;
  const fiscalPeriodYm = evaluation.fiscalPeriodYm;
  const chartByCode = new Map(chartOfAccounts.map((acc) => [acc.code, acc]));
  const reviewFlags: DraftReviewFlag[] = [];
  const draftId = input.draftId ?? randomUUID();
  const draftDescription =
    input.description?.trim() ||
    `${documentInput.documentNumber} · ${documentInput.counterpartyName ?? 'Cari'}`;

  // ADR-0001: Ön muhasebe fatura veya irsaliye kaydı (MVP'de yevmiye fişi üretmez)
  if (recordType === 'DISPATCH_NOTE' || recordType === 'PRE_ACCOUNTING_INVOICE') {
    const typedPayload =
      recordType === 'DISPATCH_NOTE'
        ? (input.dispatchNotePayload ?? {
            dispatchNumber: documentInput.documentNumber,
            issueDate: documentInput.issueDate,
            shipperTaxNumber: documentInput.counterpartyTaxNumber ?? null,
            recipientTaxNumber: null,
            recipientName: documentInput.counterpartyName ?? 'Bilinmeyen Alıcı',
            linkedInvoiceNumber: null,
            items: documentInput.lines.map((l) => ({
              lineNumber: l.lineNumber,
              itemCode: l.itemCode ?? null,
              description: l.description,
              quantity: l.quantity,
              unitCode: l.unitCode ?? 'C62',
            })),
          })
        : (input.preAccountingInvoicePayload ?? {
            documentNumber: documentInput.documentNumber,
            issueDate: documentInput.issueDate,
            invoiceDirection: documentInput.invoiceDirection,
            counterpartyTaxNumber: documentInput.counterpartyTaxNumber ?? null,
            counterpartyName: documentInput.counterpartyName ?? 'Bilinmeyen Cari',
            currency,
            taxExclusiveAmount: documentInput.lines
              .reduce(
                (acc, l) => acc.add(Money.fromString(l.lineExtensionAmount, currency)),
                Money.zero(currency),
              )
              .toFixed(),
            taxAmount: documentInput.lines
              .reduce(
                (acc, l) => acc.add(Money.fromString(l.vatAmount, currency)),
                Money.zero(currency),
              )
              .toFixed(),
            payableAmount: Money.fromString(documentInput.payableAmount, currency).toFixed(),
            lines: documentInput.lines.map((l) => ({
              lineNumber: l.lineNumber,
              itemCode: l.itemCode ?? null,
              description: l.description,
              quantity: l.quantity,
              unitCode: l.unitCode ?? 'C62',
              unitPrice: l.lineExtensionAmount,
              lineExtensionAmount: Money.fromString(l.lineExtensionAmount, currency).toFixed(),
              vatRate: l.vatRate,
              vatAmount: Money.fromString(l.vatAmount, currency).toFixed(),
            })),
          });

    reviewFlags.push({
      code: 'MVP_NON_JOURNAL_SCOPE',
      severity: 'ERROR',
      blockingForApproval: true,
      blockingForBulkApproval: true,
      field: 'recordType',
      lineNumber: null,
      messageTr:
        recordType === 'DISPATCH_NOTE'
          ? 'ADR-0001 uyarınca irsaliye kaydı MVP kapsamında yevmiye fişi üretmez ve muhasebe onay/export hattından geçmez.'
          : 'ADR-0001 uyarınca ön muhasebe fatura kaydı v2 kapsamındadır; MVP yevmiye onay/export hattından geçmez.',
      remediationTr:
        recordType === 'DISPATCH_NOTE'
          ? 'İrsaliyeyi yalnızca ilişkili fatura ile v2 aşamasında eşleştirin.'
          : 'MVP çıktısı için kayıt türünü JOURNAL_ENTRY olarak oluşturun.',
    });

    const baseDraft: Omit<JournalDraftRecord, 'snapshotHash' | 'revisions'> = {
      id: draftId,
      tenantId,
      companyId,
      documentId,
      recordType,
      status: 'IN_REVIEW',
      revisionNumber: 1,
      supersedesDraftId: null,
      isLatestRevision: true,
      version: 1,
      idempotencyKey: input.idempotencyKey,
      documentNumber: documentInput.documentNumber,
      issueDate: documentInput.issueDate,
      fiscalPeriodYm,
      documentCategory: documentInput.documentCategory,
      invoiceDirection: documentInput.invoiceDirection,
      currency,
      description: draftDescription,
      totalDebit: '0.00',
      totalCredit: '0.00',
      balanceDifference: '0.00',
      isBalanced: false,
      overallConfidence,
      reconciliationOutcome,
      requiresHumanApproval: true,
      reviewFlags,
      lines: [],
      typedPayload,
      createdByUserId: actorUserId,
      updatedByUserId: actorUserId,
      approvedByUserId: null,
      approvedAt: null,
      approvalReason: null,
      rejectedByUserId: null,
      rejectedAt: null,
      rejectionReason: null,
      exportedAt: null,
      exportedByUserId: null,
      exportBatchId: null,
      exportedWarningAcknowledged: false,
      createdAt: nowIso,
      updatedAt: nowIso,
      comments: [],
    };
    const snapshot = buildDraftSnapshot(baseDraft);
    const snapshotHash = computeSnapshotHash(snapshot);
    return {
      ...baseDraft,
      snapshotHash,
      revisions: [
        {
          id: randomUUID(),
          tenantId,
          companyId,
          draftId,
          actionType: 'CREATED',
          versionBefore: 0,
          versionAfter: 1,
          statusBefore: null,
          statusAfter: baseDraft.status,
          beforeSnapshotHash: null,
          afterSnapshotHash: snapshotHash,
          beforeSnapshot: null,
          afterSnapshot: snapshot,
          reason: `ADR-0001 ${recordType} taslağı oluşturuldu`,
          actorUserId,
          actorRole,
          correlationId,
          createdAt: nowIso,
        },
      ],
    };
  }

  // JOURNAL_ENTRY: İrsaliye belgesi yanlışlıkla JOURNAL_ENTRY istendiyse koruma
  if (
    documentInput.documentCategory === 'DESPATCH_ADVICE' ||
    evaluation.outcome === 'CLASSIFIED_NO_ENTRY'
  ) {
    reviewFlags.push({
      code: 'MVP_NON_JOURNAL_SCOPE',
      severity: 'ERROR',
      blockingForApproval: true,
      blockingForBulkApproval: true,
      field: 'documentCategory',
      lineNumber: null,
      messageTr: 'e-İrsaliye belgeleri MVP kapsamında tek başına yevmiye fişi üretemez (ADR-0001).',
      remediationTr: 'Bu belge için kayıt türünü DISPATCH_NOTE olarak saklayın.',
    });
  }

  // Yön / VKN uyuşmazlığı kontrolü
  if (
    documentInput.invoiceDirection === 'AMBIGUOUS' ||
    documentInput.invoiceDirection === 'UNKNOWN' ||
    documentInput.invoiceDirection === 'NON_ACCOUNTING'
  ) {
    reviewFlags.push({
      code: 'DIRECTION_MISMATCH',
      severity: 'ERROR',
      blockingForApproval: true,
      blockingForBulkApproval: true,
      field: 'invoiceDirection',
      lineNumber: null,
      messageTr: `Belge yönü (${documentInput.invoiceDirection}) yevmiye fişi üretimi için doğrulanamadı.`,
      remediationTr: 'Aktif firma VKN eşleşmesini ve belge yönünü doğrulayıp düzeltin.',
    });
  }

  // Satırları kural motoru sonucundan deterministik Decimal ile oluştur
  const lines: JournalDraftLine[] = [];
  let nextLineNo = 1;

  const isPurchaseSide =
    documentInput.invoiceDirection === 'PURCHASE' &&
    documentInput.documentCategory !== 'RETURN_INVOICE';
  const isPurchaseReturn =
    documentInput.invoiceDirection === 'PURCHASE' &&
    documentInput.documentCategory === 'RETURN_INVOICE';
  const isSalesSide =
    documentInput.invoiceDirection === 'SALES' &&
    documentInput.documentCategory !== 'RETURN_INVOICE';
  const isSalesReturn =
    documentInput.invoiceDirection === 'SALES' &&
    documentInput.documentCategory === 'RETURN_INVOICE';

  const canBuildLines =
    documentInput.documentCategory !== 'DESPATCH_ADVICE' &&
    (isPurchaseSide || isPurchaseReturn || isSalesSide || isSalesReturn);

  if (canBuildLines) {
    let totalWithholding = Money.zero(currency);

    for (const resolved of evaluation.lines) {
      const baseAmount = Money.fromString(resolved.lineExtensionAmount, currency);
      const vatAmount = Money.fromString(resolved.vatAmount, currency);
      const withholdingAmount = Money.fromString(resolved.withholdingAmount, currency);
      totalWithholding = totalWithholding.add(withholdingAmount);

      const primaryMappingSource: JournalDraftLine['mappingSource'] =
        resolved.primarySource === 'RULE'
          ? 'RULE'
          : resolved.primarySource === 'ITEM_CARD'
            ? 'ITEM_CARD'
            : resolved.primarySource === 'RETURN_DEFAULT'
              ? 'RETURN_DEFAULT'
              : 'MANUAL_USER_OVERRIDE';

      const primaryRuleTrace = resolved.appliedRuleName
        ? `Kural: ${resolved.appliedRuleName} (v${resolved.appliedRuleVersionNumber ?? 1})`
        : resolved.primarySource === 'ITEM_CARD'
          ? `Stok/Hizmet kartı: ${resolved.itemMatch.itemCode ?? '-'}`
          : resolved.primarySource === 'RETURN_DEFAULT'
            ? 'İade varsayılan hesap eşlemesi'
            : 'Hesap eşleşmedi — manuel seçim zorunlu';

      if (!baseAmount.isZero()) {
        const primaryOnDebit = isPurchaseSide || isSalesReturn;
        lines.push({
          id: randomUUID(),
          lineNumber: nextLineNo++,
          accountCode: resolved.primaryAccountCode,
          accountName: resolved.primaryAccountName ?? 'EKSİK HESAP — MANUEL SEÇİM GEREKLİ',
          description: `${documentInput.documentNumber} · ${resolved.description}`,
          debit: primaryOnDebit ? baseAmount.toFixed() : '0.00',
          credit: primaryOnDebit ? '0.00' : baseAmount.toFixed(),
          currency,
          sourceDocumentId: documentId,
          sourceDocumentLineNumber: resolved.lineNumber,
          sourceField: `lines[${resolved.lineNumber}].lineExtensionAmount`,
          sourceFieldRef: `/Invoice/cac:InvoiceLine[${resolved.lineNumber}]/cbc:LineExtensionAmount`,
          mappingSource: primaryMappingSource,
          appliedRuleId: resolved.appliedRuleId,
          appliedRuleVersionId: resolved.appliedRuleVersionId,
          appliedRuleVersionNumber: resolved.appliedRuleVersionNumber,
          appliedRuleName: resolved.appliedRuleName,
          ruleTrace: primaryRuleTrace,
          confidence: overallConfidence,
          requiresManualReview:
            resolved.requiresManualSelection || resolved.primaryAccountCode === null,
        });
      }

      if (!vatAmount.isZero()) {
        const vatOnDebit = isPurchaseSide || isSalesReturn;
        lines.push({
          id: randomUUID(),
          lineNumber: nextLineNo++,
          accountCode: resolved.vatAccountCode,
          accountName: resolved.vatAccountName ?? `EKSİK KDV HESABI (%${resolved.vatRate})`,
          description: `${documentInput.documentNumber} · KDV %${resolved.vatRate}`,
          debit: vatOnDebit ? vatAmount.toFixed() : '0.00',
          credit: vatOnDebit ? '0.00' : vatAmount.toFixed(),
          currency,
          sourceDocumentId: documentId,
          sourceDocumentLineNumber: resolved.lineNumber,
          sourceField: `lines[${resolved.lineNumber}].vatAmount`,
          sourceFieldRef: `/Invoice/cac:InvoiceLine[${resolved.lineNumber}]/cac:TaxTotal/cbc:TaxAmount`,
          mappingSource: resolved.appliedRuleId ? 'RULE' : 'RETURN_DEFAULT',
          appliedRuleId: resolved.appliedRuleId,
          appliedRuleVersionId: resolved.appliedRuleVersionId,
          appliedRuleVersionNumber: resolved.appliedRuleVersionNumber,
          appliedRuleName: resolved.appliedRuleName,
          ruleTrace: `KDV %${resolved.vatRate} firma ayarı / kural eşlemesi`,
          confidence: overallConfidence,
          requiresManualReview: resolved.vatAccountCode === null,
        });
      }

      if (!withholdingAmount.isZero()) {
        const whOnCredit = isPurchaseSide;
        lines.push({
          id: randomUUID(),
          lineNumber: nextLineNo++,
          accountCode: resolved.withholdingAccountCode,
          accountName:
            (resolved.withholdingAccountCode
              ? chartByCode.get(resolved.withholdingAccountCode)?.name
              : null) ?? 'Sorumlu Sıfatıyla Ödenecek KDV (Tevkifat)',
          description: `${documentInput.documentNumber} · KDV Tevkifatı`,
          debit: whOnCredit ? '0.00' : withholdingAmount.toFixed(),
          credit: whOnCredit ? withholdingAmount.toFixed() : '0.00',
          currency,
          sourceDocumentId: documentId,
          sourceDocumentLineNumber: resolved.lineNumber,
          sourceField: `lines[${resolved.lineNumber}].withholdingAmount`,
          sourceFieldRef: `/Invoice/cac:WithholdingTaxTotal/cbc:TaxAmount`,
          mappingSource: 'RULE',
          appliedRuleId: resolved.appliedRuleId,
          appliedRuleVersionId: resolved.appliedRuleVersionId,
          appliedRuleVersionNumber: resolved.appliedRuleVersionNumber,
          appliedRuleName: resolved.appliedRuleName,
          ruleTrace: 'KDV Tevkifatı firma muhasebe ayarı',
          confidence: overallConfidence,
          requiresManualReview: resolved.withholdingAccountCode === null,
        });
      }
    }

    // Karşı hesap (Cari / Kasa / Banka)
    const payable = Money.fromString(documentInput.payableAmount, currency);
    if (!payable.isZero()) {
      const counterpartyOnCredit = isPurchaseSide || isSalesReturn;
      const cpMappingSource: JournalDraftLine['mappingSource'] =
        evaluation.counterpartyResolution === 'COUNTERPARTY_CARD'
          ? 'COUNTERPARTY_CARD'
          : evaluation.counterpartyResolution === 'RULE_OVERRIDE'
            ? 'RULE'
            : evaluation.counterpartyResolution === 'CASH_DEFAULT'
              ? 'CASH_DEFAULT'
              : evaluation.counterpartyResolution === 'BANK_DEFAULT'
                ? 'BANK_DEFAULT'
                : 'MANUAL_USER_OVERRIDE';

      lines.push({
        id: randomUUID(),
        lineNumber: nextLineNo++,
        accountCode: evaluation.counterpartyAccountCode,
        accountName:
          evaluation.counterpartyAccountName ?? 'EKSİK KARŞI HESAP — CARİ/ÖDEME SEÇİMİ GEREKLİ',
        description: `${documentInput.documentNumber} · ${documentInput.counterpartyName ?? 'Karşı Hesap'}`,
        debit: counterpartyOnCredit ? '0.00' : payable.toFixed(),
        credit: counterpartyOnCredit ? payable.toFixed() : '0.00',
        currency,
        sourceDocumentId: documentId,
        sourceDocumentLineNumber: null,
        sourceField: 'payableAmount',
        sourceFieldRef: '/Invoice/cac:LegalMonetaryTotal/cbc:PayableAmount',
        mappingSource: cpMappingSource,
        appliedRuleId: null,
        appliedRuleVersionId: null,
        appliedRuleVersionNumber: null,
        appliedRuleName: null,
        ruleTrace: `Karşı hesap çözümü: ${evaluation.counterpartyResolution}${
          evaluation.matchedCounterpartyCardId
            ? ` (CariKart:${evaluation.matchedCounterpartyCardId})`
            : ''
        }`,
        confidence: overallConfidence,
        requiresManualReview: evaluation.counterpartyAccountCode === null,
      });
    }

    // Mevzuat kararı gerektiren durumlar (tevkifat, istisna, iade, döviz, harici notlar)
    const hasExemption = documentInput.lines.some((l) => Boolean(l.exemptionCode));
    if (!totalWithholding.isZero()) {
      reviewFlags.push({
        code: 'REGULATORY_DECISION_REQUIRED',
        severity: 'WARNING',
        blockingForApproval: false,
        blockingForBulkApproval: true,
        field: 'withholdingAmount',
        lineNumber: null,
        messageTr: `Belgede ${totalWithholding.toFixed()} ${currency} KDV tevkifatı bulunuyor; KDV-2 ve oran doğrulaması için mevzuat kontrolü gereklidir.`,
        remediationTr:
          'Tevkifat oranını ve 360.xx hesabını doğrulayıp açık mevzuat onayıyla onaylayın.',
      });
    }
    if (hasExemption) {
      reviewFlags.push({
        code: 'REGULATORY_DECISION_REQUIRED',
        severity: 'WARNING',
        blockingForApproval: false,
        blockingForBulkApproval: true,
        field: 'exemptionCode',
        lineNumber: null,
        messageTr:
          'Belgede KDV istisna kodu bulunuyor; istisna kapsamı SMMM/uzman doğrulaması gerektirir.',
        remediationTr: 'KDV istisna kodunu ve beyanname eşleşmesini doğrulayıp açık onay verin.',
      });
    }
    if (documentInput.documentCategory === 'RETURN_INVOICE') {
      reviewFlags.push({
        code: 'REGULATORY_DECISION_REQUIRED',
        severity: 'WARNING',
        blockingForApproval: false,
        blockingForBulkApproval: true,
        field: 'documentCategory',
        lineNumber: null,
        messageTr:
          'İade faturası KDV işleme yöntemi (391 ilave vs. 191 alacak) mevzuat kontrolü gerektirir.',
        remediationTr: 'İade KDV hesabını kontrol ederek açık onay verin.',
      });
    }
    if (currency !== 'TRY') {
      reviewFlags.push({
        code: 'REGULATORY_DECISION_REQUIRED',
        severity: 'WARNING',
        blockingForApproval: false,
        blockingForBulkApproval: true,
        field: 'currency',
        lineNumber: null,
        messageTr: `Yabancı para (${currency}) belge kur ve kur farkı mevzuat doğrulaması gerektirir.`,
        remediationTr: 'TCMB döviz alış kuru ve TL karşılığını doğrulayıp onaylayın.',
      });
    }
  }

  for (const note of regulatoryNotes) {
    reviewFlags.push({
      code: 'REGULATORY_DECISION_REQUIRED',
      severity: 'WARNING',
      blockingForApproval: false,
      blockingForBulkApproval: true,
      field: null,
      lineNumber: null,
      messageTr: note,
      remediationTr: 'Mevzuat kararını inceleyip açık onay ile kaydedin.',
    });
  }

  // Kural çakışmaları
  for (const conflict of evaluation.conflicts) {
    if (conflict.resolution === 'AMBIGUOUS_MANUAL_REQUIRED') {
      reviewFlags.push({
        code: 'RULE_CONFLICT_AMBIGUOUS',
        severity: 'ERROR',
        blockingForApproval: true,
        blockingForBulkApproval: true,
        field: 'accountCode',
        lineNumber: conflict.lineNumber,
        messageTr: conflict.messageTr,
        remediationTr: 'Çakışan kurallar yerine doğru hesap kodunu manuel seçip kaydedin.',
      });
    }
  }

  // Güven skoru bayrağı
  if (compareDecimalStrings(overallConfidence, bulkMinConfidence) < 0) {
    reviewFlags.push({
      code: 'LOW_CONFIDENCE',
      severity: 'WARNING',
      blockingForApproval: false,
      blockingForBulkApproval: true,
      field: 'overallConfidence',
      lineNumber: null,
      messageTr: `Belge güven skoru (${overallConfidence}) toplu onay eşiğinin (${bulkMinConfidence}) altında.`,
      remediationTr: 'Kaynak belge ile çıkarılan alanları yan yana kontrol edip tekil onay verin.',
    });
  }

  // Satır hesap planı & eksik hesap bayrakları + borç/alacak dengesi
  const balance = evaluateJournalLinesBalance(lines, currency);
  appendAccountAndBalanceFlags({
    lines,
    chartByCode,
    fiscalPeriodYm,
    balance,
    reconciliationOutcome,
    reconciliationDifference,
    reviewFlags,
  });

  const hasAnyFlags = reviewFlags.length > 0;
  const initialStatus: JournalDraftStatus =
    hasAnyFlags || !balance.balanced ? 'IN_REVIEW' : 'DRAFT';

  const baseDraft: Omit<JournalDraftRecord, 'snapshotHash' | 'revisions'> = {
    id: draftId,
    tenantId,
    companyId,
    documentId,
    recordType,
    status: initialStatus,
    revisionNumber: 1,
    supersedesDraftId: null,
    isLatestRevision: true,
    version: 1,
    idempotencyKey: input.idempotencyKey,
    documentNumber: documentInput.documentNumber,
    issueDate: documentInput.issueDate,
    fiscalPeriodYm,
    documentCategory: documentInput.documentCategory,
    invoiceDirection: documentInput.invoiceDirection,
    currency,
    description: draftDescription,
    totalDebit: balance.totalDebit,
    totalCredit: balance.totalCredit,
    balanceDifference: balance.difference,
    isBalanced: balance.balanced,
    overallConfidence,
    reconciliationOutcome,
    requiresHumanApproval: true,
    reviewFlags,
    lines,
    typedPayload: null,
    createdByUserId: actorUserId,
    updatedByUserId: actorUserId,
    approvedByUserId: null,
    approvedAt: null,
    approvalReason: null,
    rejectedByUserId: null,
    rejectedAt: null,
    rejectionReason: null,
    exportedAt: null,
    exportedByUserId: null,
    exportBatchId: null,
    exportedWarningAcknowledged: false,
    createdAt: nowIso,
    updatedAt: nowIso,
    comments: [],
  };

  const snapshot = buildDraftSnapshot(baseDraft);
  const snapshotHash = computeSnapshotHash(snapshot);

  return {
    ...baseDraft,
    snapshotHash,
    revisions: [
      {
        id: randomUUID(),
        tenantId,
        companyId,
        draftId,
        actionType: 'CREATED',
        versionBefore: 0,
        versionAfter: 1,
        statusBefore: null,
        statusAfter: initialStatus,
        beforeSnapshotHash: null,
        afterSnapshotHash: snapshotHash,
        beforeSnapshot: null,
        afterSnapshot: snapshot,
        reason: 'Doğrulanmış belge alanları ve kural motorundan taslak üretildi',
        actorUserId,
        actorRole,
        correlationId,
        createdAt: nowIso,
      },
    ],
  };
}

function appendAccountAndBalanceFlags(params: {
  lines: ReadonlyArray<JournalDraftLine>;
  chartByCode: ReadonlyMap<string, ChartOfAccountsEntry>;
  fiscalPeriodYm: string;
  balance: JournalLinesBalanceSummary;
  reconciliationOutcome: ValidationOutcome;
  reconciliationDifference: string;
  reviewFlags: DraftReviewFlag[];
}): void {
  const {
    lines,
    chartByCode,
    fiscalPeriodYm,
    balance,
    reconciliationOutcome,
    reconciliationDifference,
    reviewFlags,
  } = params;

  for (const line of lines) {
    if (!line.accountCode) {
      reviewFlags.push({
        code: 'MISSING_ACCOUNT',
        severity: 'ERROR',
        blockingForApproval: true,
        blockingForBulkApproval: true,
        field: `lines[${line.lineNumber}].accountCode`,
        lineNumber: line.lineNumber,
        messageTr: `Satır ${line.lineNumber} için hesap kodu eşleşmedi.`,
        remediationTr: 'Firma hesap planından aktif ve çalışır bir alt hesap seçin.',
      });
    } else if (chartByCode.size > 0) {
      const check = isAccountUsableInPeriod(chartByCode.get(line.accountCode), fiscalPeriodYm);
      if (!check.usable) {
        reviewFlags.push({
          code: 'MISSING_ACCOUNT',
          severity: 'ERROR',
          blockingForApproval: true,
          blockingForBulkApproval: true,
          field: `lines[${line.lineNumber}].accountCode`,
          lineNumber: line.lineNumber,
          messageTr: `Satır ${line.lineNumber}: ${check.reasonTr}`,
          remediationTr: 'Hesap planında geçerli, aktif ve çalışır bir hesap kodu seçin.',
        });
      }
    }
  }

  const hasDocReconDiff =
    reconciliationOutcome === 'FAILED' ||
    compareDecimalStrings(reconciliationDifference, '0.00') !== 0;

  if (!balance.balanced || hasDocReconDiff) {
    reviewFlags.push({
      code: 'RECONCILIATION_MISMATCH',
      severity: 'ERROR',
      blockingForApproval: true,
      blockingForBulkApproval: true,
      field: 'balance',
      lineNumber: null,
      messageTr: !balance.balanced
        ? (balance.errors[0] ?? 'Borç ve alacak toplamları eşit değil.')
        : `Belge mutabakat farkı (${reconciliationDifference}) veya başarısız doğrulama nedeniyle onay kilitli.`,
      remediationTr: 'Borç = Alacak eşitliğini ve belge toplam mutabakatını sağlayın.',
    });
  }
}

/**
 * Kullanıcı taslak satırlarını düzenlediğinde tüm Decimal toplamları, hesap planı
 * geçerliliğini ve inceleme bayraklarını deterministik olarak yeniden hesaplar.
 */
export function recalculateEditedDraft(params: {
  current: JournalDraftRecord;
  editedLines: ReadonlyArray<EditJournalDraftLineInput>;
  description?: string;
  chartOfAccounts: ReadonlyArray<ChartOfAccountsEntry>;
  bulkMinConfidence?: string;
}): {
  lines: JournalDraftLine[];
  balance: JournalLinesBalanceSummary;
  reviewFlags: DraftReviewFlag[];
  description: string;
} {
  const { current, editedLines, chartOfAccounts } = params;
  const bulkMinConfidence = params.bulkMinConfidence ?? BULK_APPROVAL_MIN_CONFIDENCE;
  const chartByCode = new Map(chartOfAccounts.map((acc) => [acc.code, acc]));

  const lines: JournalDraftLine[] = editedLines.map((item) => {
    const chartAcc = item.accountCode ? chartByCode.get(item.accountCode) : undefined;
    return {
      id: randomUUID(),
      lineNumber: item.lineNumber,
      accountCode: item.accountCode,
      accountName: chartAcc?.name ?? item.accountName,
      description: item.description,
      debit: item.debit,
      credit: item.credit,
      currency: current.currency,
      sourceDocumentId: current.documentId,
      sourceDocumentLineNumber: item.sourceDocumentLineNumber,
      sourceField: item.sourceField,
      sourceFieldRef: item.sourceFieldRef,
      mappingSource: item.mappingSource,
      appliedRuleId: item.appliedRuleId,
      appliedRuleVersionId: item.appliedRuleVersionId,
      appliedRuleVersionNumber: item.appliedRuleVersionNumber,
      appliedRuleName: item.appliedRuleName,
      ruleTrace: item.ruleTrace,
      confidence: current.overallConfidence,
      requiresManualReview: item.accountCode === null,
    };
  });

  const balance = evaluateJournalLinesBalance(lines, current.currency);

  // Mevcut mevzuat / yön / kapsam bayraklarını koru; hesap & mutabakat & kural çakışmasını yeniden değerlendir
  const preservedFlags = current.reviewFlags.filter(
    (f) =>
      f.code === 'REGULATORY_DECISION_REQUIRED' ||
      f.code === 'DIRECTION_MISMATCH' ||
      f.code === 'MVP_NON_JOURNAL_SCOPE',
  );
  const reviewFlags: DraftReviewFlag[] = [...preservedFlags];

  if (compareDecimalStrings(current.overallConfidence, bulkMinConfidence) < 0) {
    reviewFlags.push({
      code: 'LOW_CONFIDENCE',
      severity: 'WARNING',
      blockingForApproval: false,
      blockingForBulkApproval: true,
      field: 'overallConfidence',
      lineNumber: null,
      messageTr: `Belge güven skoru (${current.overallConfidence}) toplu onay eşiğinin (${bulkMinConfidence}) altında.`,
      remediationTr: 'Tekil inceleme ve açık onay ile ilerleyin.',
    });
  }

  appendAccountAndBalanceFlags({
    lines,
    chartByCode,
    fiscalPeriodYm: current.fiscalPeriodYm,
    balance,
    reconciliationOutcome:
      current.reconciliationOutcome === 'FAILED' && balance.balanced
        ? 'NEEDS_REVIEW'
        : current.reconciliationOutcome,
    reconciliationDifference: '0.00',
    reviewFlags,
  });

  return {
    lines,
    balance,
    reviewFlags,
    description: params.description?.trim() || current.description,
  };
}
