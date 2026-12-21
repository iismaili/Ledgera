import {
  ACCOUNTING_RULE_ENGINE_VERSION,
  type AccountingRuleEvalDocumentInput,
  type AccountingRuleEvalLineInput,
  type AccountingRuleVersion,
  type ChartOfAccountsEntry,
  type CompanyAccountingSettings,
  type CounterpartyCard,
  type CounterpartyRole,
  type ItemCard,
} from '@ledgera/contracts';
import { checkJournalBalance, Money, type JournalBalanceLine } from '@ledgera/money';
import type {
  AccountingRuleEvaluationResult,
  AdvisoryLlmSuggestionResult,
  DryRunDocumentDiff,
  DryRunEvaluationResult,
  EvaluateRulesContext,
  MatchedRuleCandidate,
  NewCounterpartySuggestion,
  PreviewJournalLine,
  ResolvedItemMatch,
  ResolvedLineMapping,
  RuleConflictReport,
  RuleWarning,
} from './accounting-rules.types.js';
import { suggestNextCounterpartyAccountCode } from './tdhp-defaults.js';

function normalizeTr(text: string): string {
  return text.trim().toLocaleLowerCase('tr-TR').replace(/\s+/g, ' ');
}

function normalizeVatKey(vatRate: string): string {
  const num = Number(vatRate);
  if (!Number.isFinite(num)) return vatRate.trim();
  return Number.isInteger(num) ? String(num) : String(num);
}

function isZeroVat(vatRate: string): boolean {
  return Money.fromString(vatRate).isZero();
}

function isRuleEffectiveOnDate(rule: AccountingRuleVersion, issueDate: string): boolean {
  if (rule.status !== 'PUBLISHED') {
    return false;
  }
  if (issueDate < rule.effectiveFrom) {
    return false;
  }
  if (rule.effectiveTo !== null && issueDate > rule.effectiveTo) {
    return false;
  }
  return true;
}

interface AccountValidationCheck {
  readonly usable: boolean;
  readonly entry: ChartOfAccountsEntry | null;
  readonly errorCode: string | null;
  readonly messageTr: string | null;
}

function validateChartAccountUsability(
  accountCode: string,
  chartByCode: ReadonlyMap<string, ChartOfAccountsEntry>,
  fiscalPeriodYm: string,
): AccountValidationCheck {
  const entry = chartByCode.get(accountCode) ?? null;
  if (!entry) {
    return {
      usable: false,
      entry: null,
      errorCode: 'ACCOUNT_NOT_FOUND_IN_CHART',
      messageTr: `Hesap kodu (${accountCode}) firma hesap planında bulunamadı.`,
    };
  }
  if (!entry.isActive) {
    return {
      usable: false,
      entry,
      errorCode: 'ACCOUNT_INACTIVE',
      messageTr: `Hesap kodu (${accountCode} - ${entry.name}) pasif durumda; kullanılamaz.`,
    };
  }
  if (!entry.isPostable) {
    return {
      usable: false,
      entry,
      errorCode: 'ACCOUNT_NOT_POSTABLE',
      messageTr: `Hesap kodu (${accountCode} - ${entry.name}) ana/grup hesaptır; doğrudan fiş satırına yazılamaz.`,
    };
  }
  if (
    fiscalPeriodYm < entry.validFromPeriodYm ||
    (entry.validToPeriodYm !== null && fiscalPeriodYm > entry.validToPeriodYm)
  ) {
    return {
      usable: false,
      entry,
      errorCode: 'ACCOUNT_OUT_OF_FISCAL_PERIOD',
      messageTr: `Hesap kodu (${accountCode}) ${fiscalPeriodYm} dönemi için geçerli değil (${entry.validFromPeriodYm}..${entry.validToPeriodYm ?? 'açık'}).`,
    };
  }
  return {
    usable: true,
    entry,
    errorCode: null,
    messageTr: null,
  };
}

function matchItemCard(
  line: AccountingRuleEvalLineInput,
  itemCards: ReadonlyArray<ItemCard>,
  direction: AccountingRuleEvalDocumentInput['invoiceDirection'],
): ResolvedItemMatch {
  const activeItems = itemCards.filter((item) => item.isActive);
  let matchedCard: ItemCard | null = null;
  let matchedBy: ResolvedItemMatch['matchedBy'] = null;

  if (line.itemCode) {
    const targetCode = normalizeTr(line.itemCode);
    const byCode = activeItems.find((c) => normalizeTr(c.itemCode) === targetCode);
    if (byCode) {
      matchedCard = byCode;
      matchedBy = 'ITEM_CODE';
    }
  }

  const normalizedDesc = normalizeTr(line.description);
  if (!matchedCard) {
    const byName = activeItems.find((c) => normalizeTr(c.itemName) === normalizedDesc);
    if (byName) {
      matchedCard = byName;
      matchedBy = 'EXACT_NAME';
    }
  }

  if (!matchedCard) {
    const byAlias = activeItems.find((c) =>
      c.aliases.some((alias) => normalizeTr(alias) === normalizedDesc),
    );
    if (byAlias) {
      matchedCard = byAlias;
      matchedBy = 'ALIAS';
    }
  }

  if (!matchedCard) {
    return {
      matched: false,
      itemCardId: null,
      itemCode: null,
      itemName: null,
      matchedBy: null,
      unitMismatch: false,
      vatRateMismatch: false,
      suggestedAccountCode: null,
    };
  }

  const unitMismatch = Boolean(
    line.unitCode && normalizeTr(line.unitCode) !== normalizeTr(matchedCard.unitCode),
  );
  const vatRateMismatch =
    normalizeVatKey(line.vatRate) !== normalizeVatKey(matchedCard.defaultVatRate);

  const suggestedAccountCode =
    direction === 'SALES' ? matchedCard.salesAccountCode : matchedCard.purchaseAccountCode;

  return {
    matched: true,
    itemCardId: matchedCard.id,
    itemCode: matchedCard.itemCode,
    itemName: matchedCard.itemName,
    matchedBy,
    unitMismatch,
    vatRateMismatch,
    suggestedAccountCode,
  };
}

function evaluateRuleConditionMatch(
  rule: AccountingRuleVersion,
  doc: AccountingRuleEvalDocumentInput,
  line: AccountingRuleEvalLineInput,
  resolvedItemKind: AccountingRuleEvalLineInput['itemKind'] | null,
): string[] | null {
  const c = rule.conditions;
  const matchedCriteria: string[] = [];

  if (c.documentCategories && c.documentCategories.length > 0) {
    if (!c.documentCategories.includes(doc.documentCategory)) return null;
    matchedCriteria.push(`documentCategory=${doc.documentCategory}`);
  }

  if (c.invoiceDirections && c.invoiceDirections.length > 0) {
    if (!c.invoiceDirections.includes(doc.invoiceDirection)) return null;
    matchedCriteria.push(`invoiceDirection=${doc.invoiceDirection}`);
  }

  if (c.lineItemKinds && c.lineItemKinds.length > 0) {
    const effectiveKind = line.itemKind ?? resolvedItemKind ?? null;
    if (!effectiveKind || !c.lineItemKinds.includes(effectiveKind)) return null;
    matchedCriteria.push(`itemKind=${effectiveKind}`);
  }

  if (c.supplierTaxNumber) {
    if (!doc.counterpartyTaxNumber || doc.counterpartyTaxNumber !== c.supplierTaxNumber) {
      return null;
    }
    matchedCriteria.push(`supplierTaxNumber=${c.supplierTaxNumber}`);
  }

  if (c.descriptionKeywords && c.descriptionKeywords.length > 0) {
    const descNorm = normalizeTr(line.description);
    const keywordsNorm = c.descriptionKeywords.map(normalizeTr);
    const hits = keywordsNorm.filter((kw) => descNorm.includes(kw));
    if (c.descriptionMatchMode === 'ALL') {
      if (hits.length !== keywordsNorm.length) return null;
    } else if (hits.length === 0) {
      return null;
    }
    matchedCriteria.push(`descriptionKeywords=[${hits.join(',')}]`);
  }

  if (c.vatRates && c.vatRates.length > 0) {
    const lineVatNorm = normalizeVatKey(line.vatRate);
    const matchesVat = c.vatRates.some((r) => normalizeVatKey(r) === lineVatNorm);
    if (!matchesVat) return null;
    matchedCriteria.push(`vatRate=${lineVatNorm}`);
  }

  if (c.exemptionCode) {
    if (!line.exemptionCode || line.exemptionCode.trim() !== c.exemptionCode.trim()) {
      return null;
    }
    matchedCriteria.push(`exemptionCode=${c.exemptionCode}`);
  }

  if (c.hasWithholding !== undefined) {
    const lineHasWh =
      !Money.fromString(line.withholdingAmount, doc.currency).isZero() ||
      Boolean(line.withholdingCode);
    if (lineHasWh !== c.hasWithholding) return null;
    matchedCriteria.push(`hasWithholding=${String(lineHasWh)}`);
  }

  if (c.paymentMethods && c.paymentMethods.length > 0) {
    if (!c.paymentMethods.includes(doc.paymentMethod)) return null;
    matchedCriteria.push(`paymentMethod=${doc.paymentMethod}`);
  }

  if (c.currency) {
    if (doc.currency !== c.currency) return null;
    matchedCriteria.push(`currency=${doc.currency}`);
  }

  const lineAmount = Money.fromString(line.lineExtensionAmount, doc.currency);
  if (c.minLineAmount) {
    const min = Money.fromString(c.minLineAmount, doc.currency);
    if (lineAmount.compare(min) < 0) return null;
    matchedCriteria.push(`lineAmount>=${min.toFixed()}`);
  }
  if (c.maxLineAmount) {
    const max = Money.fromString(c.maxLineAmount, doc.currency);
    if (lineAmount.compare(max) > 0) return null;
    matchedCriteria.push(`lineAmount<=${max.toFixed()}`);
  }

  const docTotal = Money.fromString(doc.payableAmount, doc.currency);
  if (c.minDocumentTotal) {
    const minDoc = Money.fromString(c.minDocumentTotal, doc.currency);
    if (docTotal.compare(minDoc) < 0) return null;
    matchedCriteria.push(`docTotal>=${minDoc.toFixed()}`);
  }
  if (c.maxDocumentTotal) {
    const maxDoc = Money.fromString(c.maxDocumentTotal, doc.currency);
    if (docTotal.compare(maxDoc) > 0) return null;
    matchedCriteria.push(`docTotal<=${maxDoc.toFixed()}`);
  }

  return matchedCriteria;
}

function resolveSlotFromCandidates(params: {
  slot: RuleConflictReport['slot'];
  lineNumber: number | null;
  candidates: ReadonlyArray<MatchedRuleCandidate>;
  extractCode: (candidate: MatchedRuleCandidate) => string | null;
}): {
  winner: MatchedRuleCandidate | null;
  ambiguous: boolean;
  conflict: RuleConflictReport | null;
} {
  const relevant = params.candidates.filter((c) => params.extractCode(c) !== null);
  if (relevant.length === 0) {
    return { winner: null, ambiguous: false, conflict: null };
  }

  // Deterministik sıralama: küçük priority = daha yüksek öncelik; eşitse versionNumber DESC, ruleId ASC
  const sorted = [...relevant].sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (a.versionNumber !== b.versionNumber) return b.versionNumber - a.versionNumber;
    return a.ruleId.localeCompare(b.ruleId);
  });

  if (sorted.length === 1) {
    return { winner: sorted[0]!, ambiguous: false, conflict: null };
  }

  const topPriority = sorted[0]!.priority;
  const topPriorityGroup = sorted.filter((c) => c.priority === topPriority);
  const distinctTopAccounts = new Set(topPriorityGroup.map((c) => params.extractCode(c)));

  if (distinctTopAccounts.size > 1) {
    // Aynı öncelikte farklı hesap kodları çakışıyor: fail-closed -> manuel seçim zorunlu!
    return {
      winner: null,
      ambiguous: true,
      conflict: {
        lineNumber: params.lineNumber,
        slot: params.slot,
        resolution: 'AMBIGUOUS_MANUAL_REQUIRED',
        winningRuleId: null,
        winningVersionNumber: null,
        candidates: sorted,
        messageTr: `Aynı öncelikte (${topPriority}) birden fazla kural farklı hesap öneriyor (${[...distinctTopAccounts].join(', ')}); manuel seçim zorunludur.`,
      },
    };
  }

  const winner = sorted[0]!;
  const distinctAllAccounts = new Set(sorted.map((c) => params.extractCode(c)));
  if (distinctAllAccounts.size > 1) {
    return {
      winner,
      ambiguous: false,
      conflict: {
        lineNumber: params.lineNumber,
        slot: params.slot,
        resolution: 'RESOLVED_BY_PRIORITY',
        winningRuleId: winner.ruleId,
        winningVersionNumber: winner.versionNumber,
        candidates: sorted,
        messageTr: `Birden fazla kural eşleşti; öncelik sırası (priority=${winner.priority}) ile "${winner.name}" (v${winner.versionNumber}) seçildi.`,
      },
    };
  }

  return { winner, ambiguous: false, conflict: null };
}

function selectCounterpartyRole(
  direction: AccountingRuleEvalDocumentInput['invoiceDirection'],
): CounterpartyRole {
  return direction === 'SALES' ? 'CUSTOMER' : 'SUPPLIER';
}

/**
 * Deterministik, yan etkisiz, sürümlenmiş muhasebe kural motoru (FAZ-09).
 * - İrsaliye belgelerinde hesap eşlemesi ve fiş önizlemesi üretmez (`CLASSIFIED_NO_ENTRY`).
 * - Eksik, pasif, dönem dışı veya belirsiz çakışmalı durumlarda fail-closed çalışır (`MANUAL_SELECTION_REQUIRED`).
 * - Cari/stok eşleşmesi yoksa asla otomatik kart uydurmaz; yeni cari kodu önerisi sunar.
 * - LLM önerilerini yalnızca açıklanabilir öneri olarak döner; asla otomatik uygulamaz.
 * - Tüm parasal hesaplamalar `@ledgera/money` (`Decimal`, `ROUND_HALF_UP`) ile yapılır.
 */
export function evaluateAccountingRules(
  context: EvaluateRulesContext,
): AccountingRuleEvaluationResult {
  const { document: doc, chartOfAccounts, rules, counterparties, itemCards, settings } = context;
  const fiscalPeriodYm = doc.fiscalPeriodYm ?? doc.issueDate.slice(0, 7);
  const chartByCode = new Map(chartOfAccounts.map((acc) => [acc.code, acc]));
  const warnings: RuleWarning[] = [];
  const conflicts: RuleConflictReport[] = [];

  // 1. İrsaliye kilidi (ADR-0001): tek başına yevmiye/hesap kaydı üretilmez
  if (doc.documentCategory === 'DESPATCH_ADVICE' || doc.invoiceDirection === 'NON_ACCOUNTING') {
    warnings.push({
      code: 'DESPATCH_NO_JOURNAL_ENTRY',
      severity: 'INFO',
      lineNumber: null,
      messageTr:
        'İrsaliye belgesi yalnızca sınıflandırılır; tek başına yevmiye fişi ve hesap eşlemesi üretilmez (ADR-0001).',
      remediationTr: 'İrsaliye eşleştirmesi v2 ön muhasebe kapsamındadır; ilgili faturayı işleyin.',
    });
    return {
      engineVersion: ACCOUNTING_RULE_ENGINE_VERSION,
      documentId: doc.documentId ?? null,
      documentNumber: doc.documentNumber,
      issueDate: doc.issueDate,
      fiscalPeriodYm,
      documentCategory: doc.documentCategory,
      invoiceDirection: doc.invoiceDirection,
      outcome: 'CLASSIFIED_NO_ENTRY',
      requiresManualSelection: false,
      requiresHumanApproval: true,
      counterpartyAccountCode: null,
      counterpartyAccountName: null,
      counterpartyResolution: 'NOT_APPLICABLE',
      matchedCounterpartyCardId: null,
      newCounterpartySuggestion: null,
      lines: [],
      conflicts: [],
      warnings,
      advisoryLlmSuggestions: [],
      previewJournalLines: [],
      previewBalance: null,
      smmmSignoffStatus: settings.smmmSignoffStatus,
    };
  }

  const effectiveRules = rules.filter((r) => isRuleEffectiveOnDate(r, doc.issueDate));

  // 2. LLM önerilerini doğrulayıp yalnızca açıklanabilir öneri olarak hazırla (asla otomatik uygulanmaz!)
  const rawLlmSuggestions = context.llmSuggestions ?? doc.llmSuggestions ?? [];
  const advisoryLlmSuggestions: AdvisoryLlmSuggestionResult[] = rawLlmSuggestions.map((s) => {
    const check = validateChartAccountUsability(
      s.suggestedAccountCode,
      chartByCode,
      fiscalPeriodYm,
    );
    if (!check.usable) {
      warnings.push({
        code: 'LLM_SUGGESTED_ACCOUNT_INVALID',
        severity: 'WARNING',
        lineNumber: s.lineNumber,
        messageTr: `LLM önerisi (${s.suggestedAccountCode}) firma hesap planında kullanılabilir değil: ${check.messageTr ?? ''}`,
        remediationTr: 'LLM önerisi otomatik uygulanmadı; geçerli bir muavin hesap seçin.',
      });
    }
    return {
      lineNumber: s.lineNumber,
      suggestedAccountCode: s.suggestedAccountCode,
      confidence: s.confidence,
      explanationTr: s.explanationTr,
      modelId: s.modelId,
      promptVersion: s.promptVersion,
      autoApplied: false,
      accountExistsInChart: check.entry !== null,
      accountUsableForPeriod: check.usable,
      chartAccountName: check.entry?.name ?? null,
      advisoryWarningTr: check.usable ? null : check.messageTr,
    };
  });

  // 3. Satır bazlı kural, stok/hizmet ve KDV/tevkifat/istisna değerlendirmesi
  const resolvedLines: ResolvedLineMapping[] = [];
  const allDocCounterpartyRuleCandidates: MatchedRuleCandidate[] = [];
  let anyManualSelectionRequired = false;

  const isReturn = doc.documentCategory === 'RETURN_INVOICE';
  const isSales = doc.invoiceDirection === 'SALES';
  const isPurchase = doc.invoiceDirection === 'PURCHASE';

  if (doc.currency !== 'TRY') {
    warnings.push({
      code: 'FOREIGN_CURRENCY_SMMM_REVIEW',
      severity: 'WARNING',
      lineNumber: null,
      messageTr: `Dövizli belge (${doc.currency}): TL karşılığı ve kur politikası SMMM onayı gerektirir (M-05 / ADR-0012).`,
      remediationTr: 'Kur kaynağını ve TL karşılığını doğrulayarak manuel onaylayın.',
    });
  }

  for (const line of doc.lines) {
    const lineManualReasons: string[] = [];
    const itemMatch = matchItemCard(line, itemCards, doc.invoiceDirection);
    const matchedItemCard = itemMatch.itemCardId
      ? (itemCards.find((c) => c.id === itemMatch.itemCardId) ?? null)
      : null;

    if (itemMatch.matched) {
      if (itemMatch.unitMismatch) {
        warnings.push({
          code: 'ITEM_UNIT_MISMATCH',
          severity: 'WARNING',
          lineNumber: line.lineNumber,
          messageTr: `Satır ${line.lineNumber} birimi (${line.unitCode}) stok/hizmet kartı birimiyle (${matchedItemCard?.unitCode}) uyuşmuyor.`,
          remediationTr: 'Birim dönüşümünü veya doğru stok/hizmet kartını kontrol edin.',
        });
      }
      if (itemMatch.vatRateMismatch) {
        warnings.push({
          code: 'ITEM_VAT_RATE_MISMATCH',
          severity: 'WARNING',
          lineNumber: line.lineNumber,
          messageTr: `Satır ${line.lineNumber} KDV oranı (%${line.vatRate}) kart varsayılanıyla (%${matchedItemCard?.defaultVatRate}) uyuşmuyor.`,
          remediationTr: 'Belgedeki KDV oranının doğruluğunu ve kart KDV ayarını kontrol edin.',
        });
      }
    } else if (line.itemCode) {
      warnings.push({
        code: 'ITEM_MAPPING_NOT_FOUND',
        severity: 'WARNING',
        lineNumber: line.lineNumber,
        messageTr: `Satır ${line.lineNumber} için stok/hizmet kodu (${line.itemCode}) kartlarda bulunamadı; otomatik kart oluşturulmadı.`,
        remediationTr: 'Mevcut stok/hizmet kartını eşleyin veya manuel hesap seçin.',
      });
    }

    // Kuralları değerlendir
    const matchedCandidates: MatchedRuleCandidate[] = [];
    for (const rule of effectiveRules) {
      const matchedCriteria = evaluateRuleConditionMatch(
        rule,
        doc,
        line,
        matchedItemCard?.itemKind ?? null,
      );
      if (matchedCriteria === null) continue;
      const candidate: MatchedRuleCandidate = {
        ruleId: rule.ruleId,
        versionId: rule.versionId,
        versionNumber: rule.versionNumber,
        name: rule.name,
        ruleType: rule.ruleType,
        priority: rule.priority,
        primaryAccountCode: rule.actions.primaryAccountCode ?? null,
        vatAccountCode: rule.actions.vatAccountCode ?? null,
        counterpartyAccountCode: rule.actions.counterpartyAccountCode ?? null,
        matchedCriteria,
      };
      matchedCandidates.push(candidate);
      if (candidate.counterpartyAccountCode) {
        allDocCounterpartyRuleCandidates.push(candidate);
      }
    }

    // 3a. Ana gider/gelir/stok hesabı seçimi
    const primarySlot = resolveSlotFromCandidates({
      slot: 'PRIMARY_ACCOUNT',
      lineNumber: line.lineNumber,
      candidates: matchedCandidates,
      extractCode: (c) => c.primaryAccountCode,
    });
    if (primarySlot.conflict) {
      conflicts.push(primarySlot.conflict);
      warnings.push({
        code:
          primarySlot.conflict.resolution === 'AMBIGUOUS_MANUAL_REQUIRED'
            ? 'RULE_CONFLICT_AMBIGUOUS'
            : 'RULE_CONFLICT_RESOLVED_BY_PRIORITY',
        severity:
          primarySlot.conflict.resolution === 'AMBIGUOUS_MANUAL_REQUIRED' ? 'ERROR' : 'INFO',
        lineNumber: line.lineNumber,
        messageTr: primarySlot.conflict.messageTr,
        remediationTr:
          primarySlot.conflict.resolution === 'AMBIGUOUS_MANUAL_REQUIRED'
            ? 'Çakışan kuralların önceliklerini düzenleyin veya satır için manuel hesap seçin.'
            : 'Öncelik sıralamasını doğrulamak isterseniz kural listesini inceleyin.',
      });
    }

    let primaryAccountCode: string | null = null;
    let primaryAccountName: string | null = null;
    let primarySource: ResolvedLineMapping['primarySource'] = 'MANUAL_REQUIRED';
    let appliedRuleId: string | null = null;
    let appliedRuleVersionId: string | null = null;
    let appliedRuleVersionNumber: number | null = null;
    let appliedRuleName: string | null = null;

    if (primarySlot.ambiguous) {
      lineManualReasons.push('RULE_CONFLICT_AMBIGUOUS');
    } else if (primarySlot.winner && primarySlot.winner.primaryAccountCode) {
      const winner = primarySlot.winner;
      const ruleObj = effectiveRules.find((r) => r.versionId === winner.versionId);
      const check = validateChartAccountUsability(
        winner.primaryAccountCode!,
        chartByCode,
        fiscalPeriodYm,
      );
      if (check.usable && check.entry) {
        primaryAccountCode = check.entry.code;
        primaryAccountName = check.entry.name;
        primarySource = 'RULE';
        appliedRuleId = winner.ruleId;
        appliedRuleVersionId = winner.versionId;
        appliedRuleVersionNumber = winner.versionNumber;
        appliedRuleName = winner.name;
        if (ruleObj?.actions.requireManualReview) {
          lineManualReasons.push('RULE_REQUIRES_MANUAL_REVIEW');
          warnings.push({
            code: 'RULE_REQUIRES_MANUAL_REVIEW',
            severity: 'WARNING',
            lineNumber: line.lineNumber,
            messageTr: `"${winner.name}" kuralı bu satır için zorunlu kullanıcı incelemesi işaretlemiştir.`,
            remediationTr: 'Önerilen hesabı kontrol ederek onaylayın veya değiştirin.',
          });
        }
      } else {
        lineManualReasons.push(check.errorCode ?? 'RULE_TARGET_ACCOUNT_INVALID');
        warnings.push({
          code: check.errorCode ?? 'RULE_TARGET_ACCOUNT_INVALID',
          severity: 'ERROR',
          lineNumber: line.lineNumber,
          messageTr: `"${winner.name}" (v${winner.versionNumber}) kuralının hedef hesabı geçersiz: ${check.messageTr ?? ''}`,
          remediationTr:
            'Kuraldaki hesap kodunu aktif/çalışır bir muavin hesapla güncelleyin veya manuel seçim yapın.',
        });
      }
    } else if (isReturn && isSales) {
      // Satış iadesinde firma ayarı: 610.xx (SMMM onayı bekleyen standart öneri)
      const check = validateChartAccountUsability(
        settings.defaultSalesReturnAccountCode,
        chartByCode,
        fiscalPeriodYm,
      );
      if (check.usable && check.entry) {
        primaryAccountCode = check.entry.code;
        primaryAccountName = check.entry.name;
        primarySource = 'RETURN_DEFAULT';
        warnings.push({
          code: 'RETURN_INVOICE_MANUAL_REVIEW_RECOMMENDED',
          severity: 'WARNING',
          lineNumber: line.lineNumber,
          messageTr: `Satış iadesi için varsayılan ${check.entry.code} (${check.entry.name}) önerildi (M-06).`,
          remediationTr: 'İade faturasının ilgili dönem ve hesap eşlemesini doğrulayın.',
        });
      } else {
        lineManualReasons.push(check.errorCode ?? 'RETURN_ACCOUNT_INVALID');
      }
    } else if (itemMatch.matched && itemMatch.suggestedAccountCode) {
      const check = validateChartAccountUsability(
        itemMatch.suggestedAccountCode,
        chartByCode,
        fiscalPeriodYm,
      );
      if (check.usable && check.entry) {
        primaryAccountCode = check.entry.code;
        primaryAccountName = check.entry.name;
        primarySource = 'ITEM_CARD';
      } else {
        lineManualReasons.push(check.errorCode ?? 'ITEM_CARD_ACCOUNT_INVALID');
        warnings.push({
          code: check.errorCode ?? 'ITEM_CARD_ACCOUNT_INVALID',
          severity: 'ERROR',
          lineNumber: line.lineNumber,
          messageTr: `Stok/hizmet kartındaki (${itemMatch.itemCode}) hesap kodu geçersiz: ${check.messageTr ?? ''}`,
          remediationTr: 'Stok/hizmet kartı hesabını güncelleyin veya manuel seçim yapın.',
        });
      }
    } else {
      lineManualReasons.push('MISSING_PRIMARY_ACCOUNT_MAPPING');
      warnings.push({
        code: 'MISSING_PRIMARY_ACCOUNT_MAPPING',
        severity: 'WARNING',
        lineNumber: line.lineNumber,
        messageTr: `Satır ${line.lineNumber} ("${line.description}") için eşleşen kural veya stok/hizmet kartı bulunamadı; otomatik hesap uydurulmadı.`,
        remediationTr:
          'Firma hesap planından manuel olarak muavin hesap seçin veya yeni kural tanımlayın.',
      });
    }

    // 3b. KDV & İstisna & Tevkifat hesap eşlemesi
    const lineVatMoney = Money.fromString(line.vatAmount, doc.currency);
    const lineWhMoney = Money.fromString(line.withholdingAmount, doc.currency);
    let vatAccountCode: string | null = null;
    let vatAccountName: string | null = null;
    let withholdingAccountCode: string | null = null;

    const vatSlot = resolveSlotFromCandidates({
      slot: 'VAT_ACCOUNT',
      lineNumber: line.lineNumber,
      candidates: matchedCandidates,
      extractCode: (c) => c.vatAccountCode,
    });
    if (vatSlot.conflict) {
      conflicts.push(vatSlot.conflict);
    }

    if (isZeroVat(line.vatRate) && lineVatMoney.isZero()) {
      if (line.exemptionCode) {
        warnings.push({
          code: 'VAT_EXEMPTION_APPLIED_NO_VAT_LINE',
          severity: 'INFO',
          lineNumber: line.lineNumber,
          messageTr: `Satır ${line.lineNumber} %0 KDV + GİB istisna kodu (${line.exemptionCode}) içeriyor; KDV satırı oluşturulmadı (M-03).`,
          remediationTr:
            'İstisna kodunun (ihracat/yurt içi) gelir/gider hesabıyla uyumunu kontrol edin.',
        });
      }
    } else if (!lineVatMoney.isZero()) {
      const vatKey = normalizeVatKey(line.vatRate);
      let candidateVatCode: string | null = null;

      if (vatSlot.ambiguous) {
        lineManualReasons.push('VAT_RULE_CONFLICT_AMBIGUOUS');
      } else if (vatSlot.winner?.vatAccountCode) {
        candidateVatCode = vatSlot.winner.vatAccountCode;
      } else if (isReturn && isPurchase) {
        // Alış iadesi KDV: firma ayarına göre 391.90 (İlave Edilecek KDV) veya 191.xx
        candidateVatCode =
          settings.returnPurchaseVatMode === '391_ILAVE'
            ? '391.90'
            : (settings.defaultPurchaseVatAccounts[vatKey] ?? null);
        warnings.push({
          code: 'PURCHASE_RETURN_VAT_POLICY_NOTE',
          severity: 'WARNING',
          lineNumber: line.lineNumber,
          messageTr: `Alış iadesi KDV hesabı firma ayarına (${settings.returnPurchaseVatMode}) göre ${candidateVatCode ?? 'belirsiz'} seçildi (M-06).`,
          remediationTr: 'Mali müşavirinizin alış iade KDV tercihiyle uyumu doğrulayın.',
        });
      } else if (isReturn && isSales) {
        // Satış iadesinde indirilecek KDV (191.xx)
        candidateVatCode = settings.defaultPurchaseVatAccounts[vatKey] ?? null;
      } else if (isSales) {
        candidateVatCode = settings.defaultSalesVatAccounts[vatKey] ?? null;
      } else {
        candidateVatCode = settings.defaultPurchaseVatAccounts[vatKey] ?? null;
      }

      if (candidateVatCode) {
        const vatCheck = validateChartAccountUsability(
          candidateVatCode,
          chartByCode,
          fiscalPeriodYm,
        );
        if (vatCheck.usable && vatCheck.entry) {
          vatAccountCode = vatCheck.entry.code;
          vatAccountName = vatCheck.entry.name;
        } else {
          lineManualReasons.push(vatCheck.errorCode ?? 'VAT_ACCOUNT_INVALID');
          warnings.push({
            code: vatCheck.errorCode ?? 'VAT_ACCOUNT_INVALID',
            severity: 'ERROR',
            lineNumber: line.lineNumber,
            messageTr: `KDV (%${vatKey}) için hedef hesap (${candidateVatCode}) kullanılamıyor: ${vatCheck.messageTr ?? ''}`,
            remediationTr:
              'Firma KDV hesap eşlemesini aktif bir 191/391 alt hesabıyla güncelleyin.',
          });
        }
      } else if (!vatSlot.ambiguous) {
        lineManualReasons.push('MISSING_VAT_ACCOUNT_MAPPING');
        warnings.push({
          code: 'MISSING_VAT_ACCOUNT_MAPPING',
          severity: 'ERROR',
          lineNumber: line.lineNumber,
          messageTr: `KDV oranı (%${vatKey}) için firma ayarlarında eşlenmiş KDV alt hesabı bulunamadı.`,
          remediationTr:
            'Firma ayarlarından ilgili KDV oranı için 191/391 alt hesabını tanımlayın.',
        });
      }
    }

    // Tevkifat kontrolü (M-02)
    if (!lineWhMoney.isZero() || line.withholdingCode) {
      const whRuleCode =
        matchedCandidates.find((c) => {
          const r = effectiveRules.find((er) => er.versionId === c.versionId);
          return Boolean(r?.actions.withholdingAccountCode);
        }) ?? null;
      const targetWhCode =
        (whRuleCode
          ? effectiveRules.find((er) => er.versionId === whRuleCode.versionId)?.actions
              .withholdingAccountCode
          : null) ?? settings.defaultWithholdingPayableAccountCode;

      if (isPurchase) {
        const whCheck = validateChartAccountUsability(targetWhCode, chartByCode, fiscalPeriodYm);
        if (whCheck.usable && whCheck.entry) {
          withholdingAccountCode = whCheck.entry.code;
        } else {
          lineManualReasons.push('WITHHOLDING_ACCOUNT_INVALID');
          warnings.push({
            code: 'WITHHOLDING_ACCOUNT_INVALID',
            severity: 'ERROR',
            lineNumber: line.lineNumber,
            messageTr: `Tevkifat hesabı (${targetWhCode}) firma hesap planında geçerli değil.`,
            remediationTr: '360.xx sorumlu sıfatıyla KDV alt hesabını aktif edin.',
          });
        }
      }

      warnings.push({
        code: 'WITHHOLDING_SMMM_REVIEW_REQUIRED',
        severity: 'WARNING',
        lineNumber: line.lineNumber,
        messageTr: `Satır ${line.lineNumber} KDV tevkifatı (${line.withholdingCode ?? 'kodsuz'}, tutar ${lineWhMoney.toFixed()}) içeriyor; KDV2 ve alt hesap ayrımı SMMM onayı gerektirir (M-02).`,
        remediationTr: 'Tevkifatlı KDV satırlarını mali müşavir politikasıyla doğrulayın.',
      });
    }

    const lineRequiresManual = lineManualReasons.length > 0;
    if (lineRequiresManual) {
      anyManualSelectionRequired = true;
    }

    resolvedLines.push({
      lineNumber: line.lineNumber,
      description: line.description,
      lineExtensionAmount: Money.fromString(line.lineExtensionAmount, doc.currency).toFixed(),
      vatRate: line.vatRate,
      vatAmount: lineVatMoney.toFixed(),
      withholdingAmount: lineWhMoney.toFixed(),
      primaryAccountCode,
      primaryAccountName,
      primarySource,
      appliedRuleId,
      appliedRuleVersionId,
      appliedRuleVersionNumber,
      appliedRuleName,
      vatAccountCode,
      vatAccountName,
      withholdingAccountCode,
      itemMatch,
      requiresManualSelection: lineRequiresManual,
      manualSelectionReasons: lineManualReasons,
    });
  }

  // 4. Karşı hesap seçimi (100 Kasa / 102 Banka / 320 Satıcılar / 120 Alıcılar / Kural override)
  let counterpartyAccountCode: string | null = null;
  let counterpartyAccountName: string | null = null;
  let counterpartyResolution: AccountingRuleEvaluationResult['counterpartyResolution'] =
    'MANUAL_REQUIRED';
  let matchedCounterpartyCardId: string | null = null;
  let newCounterpartySuggestion: NewCounterpartySuggestion | null = null;

  // Deduplicate candidate rules by versionId for document-level counterparty slot
  const uniqueCounterpartyCandidates = Array.from(
    new Map(allDocCounterpartyRuleCandidates.map((c) => [c.versionId, c])).values(),
  );
  const cpSlot = resolveSlotFromCandidates({
    slot: 'COUNTERPARTY_ACCOUNT',
    lineNumber: null,
    candidates: uniqueCounterpartyCandidates,
    extractCode: (c) => c.counterpartyAccountCode,
  });
  if (cpSlot.conflict) {
    conflicts.push(cpSlot.conflict);
    warnings.push({
      code:
        cpSlot.conflict.resolution === 'AMBIGUOUS_MANUAL_REQUIRED'
          ? 'COUNTERPARTY_RULE_CONFLICT_AMBIGUOUS'
          : 'COUNTERPARTY_RULE_CONFLICT_RESOLVED',
      severity: cpSlot.conflict.resolution === 'AMBIGUOUS_MANUAL_REQUIRED' ? 'ERROR' : 'INFO',
      lineNumber: null,
      messageTr: cpSlot.conflict.messageTr,
      remediationTr:
        'Karşı hesap kurallarının önceliğini düzenleyin veya manuel karşı hesap seçin.',
    });
  }

  if (cpSlot.ambiguous) {
    anyManualSelectionRequired = true;
  } else if (cpSlot.winner?.counterpartyAccountCode) {
    const check = validateChartAccountUsability(
      cpSlot.winner.counterpartyAccountCode,
      chartByCode,
      fiscalPeriodYm,
    );
    if (check.usable && check.entry) {
      counterpartyAccountCode = check.entry.code;
      counterpartyAccountName = check.entry.name;
      counterpartyResolution = 'RULE_OVERRIDE';
    } else {
      anyManualSelectionRequired = true;
      warnings.push({
        code: check.errorCode ?? 'COUNTERPARTY_RULE_ACCOUNT_INVALID',
        severity: 'ERROR',
        lineNumber: null,
        messageTr: `Karşı hesap kuralının hedef hesabı geçersiz: ${check.messageTr ?? ''}`,
        remediationTr: 'Aktif bir muavin karşı hesap seçin.',
      });
    }
  } else if (doc.documentCategory === 'RETAIL_RECEIPT' || doc.paymentMethod === 'CASH') {
    const cashCheck = validateChartAccountUsability(
      settings.defaultCashAccountCode,
      chartByCode,
      fiscalPeriodYm,
    );
    if (cashCheck.usable && cashCheck.entry) {
      counterpartyAccountCode = cashCheck.entry.code;
      counterpartyAccountName = cashCheck.entry.name;
      counterpartyResolution = 'CASH_DEFAULT';
    } else {
      anyManualSelectionRequired = true;
      warnings.push({
        code: cashCheck.errorCode ?? 'DEFAULT_CASH_ACCOUNT_INVALID',
        severity: 'ERROR',
        lineNumber: null,
        messageTr: `Varsayılan kasa hesabı (${settings.defaultCashAccountCode}) kullanılamıyor.`,
        remediationTr: 'Firma ayarlarından aktif bir 100.xx kasa alt hesabı seçin.',
      });
    }
  } else if (doc.paymentMethod === 'BANK') {
    const bankCheck = validateChartAccountUsability(
      settings.defaultBankAccountCode,
      chartByCode,
      fiscalPeriodYm,
    );
    if (bankCheck.usable && bankCheck.entry) {
      counterpartyAccountCode = bankCheck.entry.code;
      counterpartyAccountName = bankCheck.entry.name;
      counterpartyResolution = 'BANK_DEFAULT';
    } else {
      anyManualSelectionRequired = true;
      warnings.push({
        code: bankCheck.errorCode ?? 'DEFAULT_BANK_ACCOUNT_INVALID',
        severity: 'ERROR',
        lineNumber: null,
        messageTr: `Varsayılan banka hesabı (${settings.defaultBankAccountCode}) kullanılamıyor.`,
        remediationTr: 'Firma ayarlarından aktif bir 102.xx banka alt hesabı seçin.',
      });
    }
  } else {
    // Cari hesap eşleme: VKN/TCKN ile mevcut cari kartı bul; bulunamazsa otomatik kart uydurma, yeni cari öner!
    const expectedRole = selectCounterpartyRole(doc.invoiceDirection);
    const taxNumber = doc.counterpartyTaxNumber ?? null;

    if (!taxNumber) {
      anyManualSelectionRequired = true;
      warnings.push({
        code: 'COUNTERPARTY_TAX_NUMBER_MISSING',
        severity: 'ERROR',
        lineNumber: null,
        messageTr: 'Karşı taraf VKN/TCKN bilgisi eksik; cari hesap eşleştirilemedi.',
        remediationTr:
          'Belge üzerindeki VKN/TCKN alanını tamamlayın veya manuel karşı hesap seçin.',
      });
    } else {
      const matchedCard =
        counterparties.find(
          (cp) =>
            cp.isActive &&
            cp.taxNumber === taxNumber &&
            (cp.role === expectedRole || cp.role === 'BOTH'),
        ) ?? null;

      if (matchedCard) {
        const cpCheck = validateChartAccountUsability(
          matchedCard.accountCode,
          chartByCode,
          fiscalPeriodYm,
        );
        if (cpCheck.usable && cpCheck.entry) {
          counterpartyAccountCode = cpCheck.entry.code;
          counterpartyAccountName = cpCheck.entry.name;
          counterpartyResolution = 'COUNTERPARTY_CARD';
          matchedCounterpartyCardId = matchedCard.id;
        } else {
          anyManualSelectionRequired = true;
          warnings.push({
            code: cpCheck.errorCode ?? 'COUNTERPARTY_CARD_ACCOUNT_INVALID',
            severity: 'ERROR',
            lineNumber: null,
            messageTr: `Cari kart (${matchedCard.legalName}) hesap kodu (${matchedCard.accountCode}) geçersiz: ${cpCheck.messageTr ?? ''}`,
            remediationTr:
              'Cari kartın bağlı olduğu muavin hesabı aktif hale getirin veya güncelleyin.',
          });
        }
      } else {
        anyManualSelectionRequired = true;
        const suggestion = suggestNextCounterpartyAccountCode({
          role: expectedRole,
          taxNumber,
          settings,
          existingCounterparties: counterparties,
          existingChartAccounts: chartOfAccounts,
        });
        newCounterpartySuggestion = {
          taxNumber,
          legalName: doc.counterpartyName?.trim() || `Yeni Cari (${taxNumber})`,
          role: expectedRole,
          suggestedAccountCode: suggestion.suggestedAccountCode,
          parentAccountCode: suggestion.parentAccountCode,
          strategy: settings.counterpartyCodeStrategy,
          autoCreated: false,
          reasonTr: `VKN/TCKN (${taxNumber}) için mevcut cari kart bulunamadı. Firma kuralına göre "${suggestion.suggestedAccountCode}" yeni cari kartı önerildi; onayınız olmadan kart açılmaz.`,
        };
        warnings.push({
          code: 'COUNTERPARTY_NOT_FOUND_SUGGEST_NEW',
          severity: 'WARNING',
          lineNumber: null,
          messageTr: newCounterpartySuggestion.reasonTr,
          remediationTr:
            'Önerilen yeni cari kartını onaylayarak oluşturun veya mevcut bir cari hesap seçin.',
        });
      }
    }
  }

  // 5. Tüm satırlar ve karşı hesap çözüldüyse önizleme yevmiye satırları + borç-alacak denge kontrolü
  const previewJournalLines: PreviewJournalLine[] = [];
  let previewBalance: AccountingRuleEvaluationResult['previewBalance'] = null;

  const canBuildPreview =
    !anyManualSelectionRequired &&
    counterpartyAccountCode !== null &&
    counterpartyAccountName !== null &&
    resolvedLines.every((l) => l.primaryAccountCode !== null);

  if (canBuildPreview) {
    let previewLineNo = 1;
    const balanceLines: JournalBalanceLine[] = [];
    let netCounterpartyTotal = Money.zero(doc.currency);

    // Normal alış: Ana & KDV BORÇ, Tevkifat (varsa) & Karşı Hesap ALACAK
    // Alış iadesi: Karşı Hesap BORÇ, Ana & KDV ALACAK
    // Normal satış: Karşı Hesap BORÇ, Ana & KDV ALACAK
    // Satış iadesi: Ana (610) & KDV (191) BORÇ, Karşı Hesap ALACAK
    const primaryIsDebit = (isPurchase && !isReturn) || (isSales && isReturn);

    for (const rl of resolvedLines) {
      const baseAmount = Money.fromString(rl.lineExtensionAmount, doc.currency);
      const vatAmount = Money.fromString(rl.vatAmount, doc.currency);
      const whAmount = Money.fromString(rl.withholdingAmount, doc.currency);
      const trace = rl.appliedRuleId
        ? `rule:${rl.appliedRuleId}@v${rl.appliedRuleVersionNumber}`
        : rl.primarySource;

      if (!baseAmount.isZero() && rl.primaryAccountCode && rl.primaryAccountName) {
        const debit = primaryIsDebit ? baseAmount : Money.zero(doc.currency);
        const credit = primaryIsDebit ? Money.zero(doc.currency) : baseAmount;
        balanceLines.push({ debit, credit });
        previewJournalLines.push({
          lineNumber: previewLineNo++,
          accountCode: rl.primaryAccountCode,
          accountName: rl.primaryAccountName,
          side: primaryIsDebit ? 'DEBIT' : 'CREDIT',
          debit: debit.toFixed(),
          credit: credit.toFixed(),
          currency: doc.currency,
          sourceField: `lines[${rl.lineNumber}].lineExtensionAmount`,
          ruleTrace: trace,
        });
      }

      if (!vatAmount.isZero() && rl.vatAccountCode && rl.vatAccountName) {
        const debit = primaryIsDebit ? vatAmount : Money.zero(doc.currency);
        const credit = primaryIsDebit ? Money.zero(doc.currency) : vatAmount;
        balanceLines.push({ debit, credit });
        previewJournalLines.push({
          lineNumber: previewLineNo++,
          accountCode: rl.vatAccountCode,
          accountName: rl.vatAccountName,
          side: primaryIsDebit ? 'DEBIT' : 'CREDIT',
          debit: debit.toFixed(),
          credit: credit.toFixed(),
          currency: doc.currency,
          sourceField: `lines[${rl.lineNumber}].vatAmount`,
          ruleTrace: `vat:${rl.vatRate}%`,
        });
      }

      if (!whAmount.isZero() && rl.withholdingAccountCode && isPurchase && !isReturn) {
        const whAcc = chartByCode.get(rl.withholdingAccountCode);
        const debit = Money.zero(doc.currency);
        const credit = whAmount;
        balanceLines.push({ debit, credit });
        previewJournalLines.push({
          lineNumber: previewLineNo++,
          accountCode: rl.withholdingAccountCode,
          accountName: whAcc?.name ?? 'Sorumlu Sıfatıyla Ödenecek KDV',
          side: 'CREDIT',
          debit: debit.toFixed(),
          credit: credit.toFixed(),
          currency: doc.currency,
          sourceField: `lines[${rl.lineNumber}].withholdingAmount`,
          ruleTrace: 'withholding:M-02',
        });
      }

      // Karşı hesaba düşen net satır tutarı: matrah + KDV - (alışta tevkifat)
      const lineNet = baseAmount
        .add(vatAmount)
        .subtract(isPurchase && !isReturn ? whAmount : Money.zero(doc.currency));
      netCounterpartyTotal = netCounterpartyTotal.add(lineNet);
    }

    if (!netCounterpartyTotal.isZero()) {
      const cpDebit = primaryIsDebit ? Money.zero(doc.currency) : netCounterpartyTotal;
      const cpCredit = primaryIsDebit ? netCounterpartyTotal : Money.zero(doc.currency);
      balanceLines.push({ debit: cpDebit, credit: cpCredit });
      previewJournalLines.push({
        lineNumber: previewLineNo++,
        accountCode: counterpartyAccountCode!,
        accountName: counterpartyAccountName!,
        side: primaryIsDebit ? 'CREDIT' : 'DEBIT',
        debit: cpDebit.toFixed(),
        credit: cpCredit.toFixed(),
        currency: doc.currency,
        sourceField: 'document.payableAmount',
        ruleTrace: `counterparty:${counterpartyResolution}`,
      });
    }

    const balance = checkJournalBalance(balanceLines, doc.currency);
    previewBalance = {
      balanced: balance.balanced,
      totalDebit: balance.totalDebit.toFixed(),
      totalCredit: balance.totalCredit.toFixed(),
      difference: balance.difference.toFixed(),
      currency: doc.currency,
    };

    if (!balance.balanced) {
      anyManualSelectionRequired = true;
      warnings.push({
        code: 'PREVIEW_JOURNAL_UNBALANCED',
        severity: 'ERROR',
        lineNumber: null,
        messageTr: `Önizleme borç (${balance.totalDebit.toFixed()}) ve alacak (${balance.totalCredit.toFixed()}) tutarları eşit değil.`,
        remediationTr: 'Belge toplamlarını ve satır eşlemelerini kontrol edin.',
      });
    }
  }

  return {
    engineVersion: ACCOUNTING_RULE_ENGINE_VERSION,
    documentId: doc.documentId ?? null,
    documentNumber: doc.documentNumber,
    issueDate: doc.issueDate,
    fiscalPeriodYm,
    documentCategory: doc.documentCategory,
    invoiceDirection: doc.invoiceDirection,
    outcome: anyManualSelectionRequired ? 'MANUAL_SELECTION_REQUIRED' : 'MAPPED_READY_FOR_DRAFT',
    requiresManualSelection: anyManualSelectionRequired,
    requiresHumanApproval: true,
    counterpartyAccountCode,
    counterpartyAccountName,
    counterpartyResolution,
    matchedCounterpartyCardId,
    newCounterpartySuggestion,
    lines: resolvedLines,
    conflicts,
    warnings,
    advisoryLlmSuggestions,
    previewJournalLines,
    previewBalance,
    smmmSignoffStatus: settings.smmmSignoffStatus,
  };
}

/**
 * Bir aday kuralı kalıcı kayıt oluşturmadan örnek belgeler üzerinde mevcut yayınlanmış kurallarla
 * karşılaştırmalı olarak çalıştırır (Dry-Run).
 */
export function evaluateDryRunRule(params: {
  candidateRule: AccountingRuleVersion;
  existingPublishedRules: ReadonlyArray<AccountingRuleVersion>;
  sampleDocuments: ReadonlyArray<AccountingRuleEvalDocumentInput>;
  chartOfAccounts: ReadonlyArray<ChartOfAccountsEntry>;
  counterparties: ReadonlyArray<CounterpartyCard>;
  itemCards: ReadonlyArray<ItemCard>;
  settings: CompanyAccountingSettings;
}): DryRunEvaluationResult {
  const simulatedPublishedCandidate: AccountingRuleVersion = {
    ...params.candidateRule,
    status: 'PUBLISHED',
  };
  const combinedRules = [
    ...params.existingPublishedRules.filter((r) => r.ruleId !== params.candidateRule.ruleId),
    simulatedPublishedCandidate,
  ];

  const diffs: DryRunDocumentDiff[] = [];
  let impactedDocumentCount = 0;

  for (const sampleDoc of params.sampleDocuments) {
    const baseline = evaluateAccountingRules({
      document: sampleDoc,
      chartOfAccounts: params.chartOfAccounts,
      rules: params.existingPublishedRules,
      counterparties: params.counterparties,
      itemCards: params.itemCards,
      settings: params.settings,
    });
    const candidate = evaluateAccountingRules({
      document: sampleDoc,
      chartOfAccounts: params.chartOfAccounts,
      rules: combinedRules,
      counterparties: params.counterparties,
      itemCards: params.itemCards,
      settings: params.settings,
    });

    const lineChanges: DryRunDocumentDiff['lineChanges'] = [];
    const changedLineNumbers: number[] = [];

    for (const cLine of candidate.lines) {
      const bLine = baseline.lines.find((l) => l.lineNumber === cLine.lineNumber);
      const beforePrimary = bLine?.primaryAccountCode ?? null;
      const beforeVat = bLine?.vatAccountCode ?? null;
      if (beforePrimary !== cLine.primaryAccountCode || beforeVat !== cLine.vatAccountCode) {
        changedLineNumbers.push(cLine.lineNumber);
        lineChanges.push({
          lineNumber: cLine.lineNumber,
          beforePrimaryAccountCode: beforePrimary,
          afterPrimaryAccountCode: cLine.primaryAccountCode,
          beforeVatAccountCode: beforeVat,
          afterVatAccountCode: cLine.vatAccountCode,
        });
      }
    }

    const counterpartyChanged =
      baseline.counterpartyAccountCode !== candidate.counterpartyAccountCode;
    const outcomeChanged = baseline.outcome !== candidate.outcome;

    if (changedLineNumbers.length > 0 || counterpartyChanged || outcomeChanged) {
      impactedDocumentCount += 1;
    }

    diffs.push({
      documentNumber: sampleDoc.documentNumber,
      baselineOutcome: baseline.outcome,
      candidateOutcome: candidate.outcome,
      changedLineNumbers,
      counterpartyChanged,
      baselineCounterpartyAccountCode: baseline.counterpartyAccountCode,
      candidateCounterpartyAccountCode: candidate.counterpartyAccountCode,
      lineChanges,
      candidateResult: candidate,
    });
  }

  return {
    engineVersion: ACCOUNTING_RULE_ENGINE_VERSION,
    candidateRuleName: params.candidateRule.name,
    persisted: false,
    evaluatedDocumentCount: params.sampleDocuments.length,
    impactedDocumentCount,
    diffs,
  };
}
