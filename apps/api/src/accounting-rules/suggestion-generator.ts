import { randomUUID } from 'node:crypto';
import type {
  AccountingRuleAction,
  AccountingRuleCondition,
  AccountingRuleType,
} from '@ledgera/contracts';
import type {
  ApprovedAccountCorrectionRecord,
  RuleSuggestionRecord,
} from './accounting-rules.types.js';

const STOP_WORDS_TR = new Set([
  've',
  'ile',
  'icin',
  'için',
  'fatura',
  'bedeli',
  'hizmet',
  'urun',
  'ürün',
  'adet',
  'kdv',
  'fisi',
  'fişi',
]);

function extractSignatureKeyword(description: string): string | null {
  const tokens = description
    .trim()
    .toLocaleLowerCase('tr-TR')
    .replace(/[^a-zçğıöşü0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length >= 4 && !/^\d+$/.test(token) && !STOP_WORDS_TR.has(token));

  return tokens[0] ?? null;
}

/**
 * Onaylı kullanıcı hesap düzeltmelerinden deterministik "kural önerisi" üretir.
 * Değişmez: `autoCreatedRule: false` — öneri asla otomatik olarak aktif kurala dönüştürülmez.
 */
export function generateRuleSuggestionsFromCorrections(params: {
  tenantId: string;
  companyId: string;
  corrections: ReadonlyArray<ApprovedAccountCorrectionRecord>;
  minOccurrences: number;
  nowIso: string;
}): RuleSuggestionRecord[] {
  const { tenantId, companyId, corrections, minOccurrences, nowIso } = params;
  const results: RuleSuggestionRecord[] = [];

  // 1. Tedarikçi VKN + belge yönü bazlı kümeler
  const bySupplier = new Map<string, ApprovedAccountCorrectionRecord[]>();
  for (const corr of corrections) {
    if (!corr.supplierTaxNumber) continue;
    const key = `SUPPLIER:${corr.invoiceDirection}:${corr.supplierTaxNumber}`;
    const list = bySupplier.get(key) ?? [];
    list.push(corr);
    bySupplier.set(key, list);
  }

  for (const [groupKey, group] of bySupplier.entries()) {
    if (group.length < minOccurrences) continue;
    const counts = new Map<string, ApprovedAccountCorrectionRecord[]>();
    for (const item of group) {
      const list = counts.get(item.selectedAccountCode) ?? [];
      list.push(item);
      counts.set(item.selectedAccountCode, list);
    }

    const sortedAccounts = [...counts.entries()].sort((a, b) => {
      if (b[1].length !== a[1].length) return b[1].length - a[1].length;
      return a[0].localeCompare(b[0]);
    });
    const [topAccountCode, topItems] = sortedAccounts[0]!;
    const ratio = topItems.length / group.length;
    if (topItems.length < minOccurrences || ratio < 0.8) continue;

    const sample = topItems[0]!;
    const uniqueDocIds = Array.from(new Set(topItems.map((i) => i.documentId))).sort();
    const suggestedRuleType: AccountingRuleType = 'SUPPLIER_ACCOUNT';
    const suggestedConditions: AccountingRuleCondition = {
      invoiceDirections: [sample.invoiceDirection],
      supplierTaxNumber: sample.supplierTaxNumber!,
      descriptionMatchMode: 'ANY',
    };
    const suggestedActions: AccountingRuleAction = {
      primaryAccountCode: topAccountCode,
      requireManualReview: false,
    };

    results.push({
      id: randomUUID(),
      tenantId,
      companyId,
      fingerprint: `${groupKey}:${topAccountCode}`,
      status: 'PENDING_REVIEW',
      autoCreatedRule: false,
      suggestedRuleType,
      suggestedName: `Önerilen Tedarikçi Kuralı (${sample.supplierTaxNumber} -> ${topAccountCode})`,
      suggestedConditions,
      suggestedActions,
      evidenceCount: topItems.length,
      consistencyRatio: ratio.toFixed(4),
      evidenceDocumentIds: uniqueDocIds,
      explanationTr: `VKN ${sample.supplierTaxNumber} için onaylı ${group.length} düzeltmenin ${topItems.length} tanesi (${(ratio * 100).toFixed(0)}%) ${topAccountCode} hesabına yönlendirildi. Yalnızca öneridir; onayınız olmadan kural oluşturulmaz.`,
      decidedByUserId: null,
      decidedAt: null,
      decisionReason: null,
      createdDraftRuleId: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
  }

  // 2. Açıklama anahtar kelimesi + belge yönü bazlı kümeler (tedarikçisiz veya çoklu tedarikçili kalıplar)
  const byKeyword = new Map<string, ApprovedAccountCorrectionRecord[]>();
  for (const corr of corrections) {
    const keyword = extractSignatureKeyword(corr.descriptionSample);
    if (!keyword) continue;
    const key = `DESC:${corr.invoiceDirection}:${keyword}`;
    const list = byKeyword.get(key) ?? [];
    list.push(corr);
    byKeyword.set(key, list);
  }

  for (const [groupKey, group] of byKeyword.entries()) {
    if (group.length < minOccurrences) continue;
    // Tek tedarikçiden gelen ve zaten supplier önerisi üreten tekrarları yalnızca farklı tedarikçiler veya tedarikçisiz örneklerde öner
    const distinctSuppliers = new Set(group.map((g) => g.supplierTaxNumber ?? 'NONE'));
    if (distinctSuppliers.size === 1 && !distinctSuppliers.has('NONE')) {
      continue;
    }

    const counts = new Map<string, ApprovedAccountCorrectionRecord[]>();
    for (const item of group) {
      const list = counts.get(item.selectedAccountCode) ?? [];
      list.push(item);
      counts.set(item.selectedAccountCode, list);
    }

    const sortedAccounts = [...counts.entries()].sort((a, b) => {
      if (b[1].length !== a[1].length) return b[1].length - a[1].length;
      return a[0].localeCompare(b[0]);
    });
    const [topAccountCode, topItems] = sortedAccounts[0]!;
    const ratio = topItems.length / group.length;
    if (topItems.length < minOccurrences || ratio < 0.8) continue;

    const sample = topItems[0]!;
    const keyword = groupKey.split(':')[2]!;
    const uniqueDocIds = Array.from(new Set(topItems.map((i) => i.documentId))).sort();

    results.push({
      id: randomUUID(),
      tenantId,
      companyId,
      fingerprint: `${groupKey}:${topAccountCode}`,
      status: 'PENDING_REVIEW',
      autoCreatedRule: false,
      suggestedRuleType: 'DESCRIPTION_ACCOUNT',
      suggestedName: `Önerilen Açıklama Kuralı ("${keyword}" -> ${topAccountCode})`,
      suggestedConditions: {
        invoiceDirections: [sample.invoiceDirection],
        descriptionKeywords: [keyword],
        descriptionMatchMode: 'ANY',
      },
      suggestedActions: {
        primaryAccountCode: topAccountCode,
        requireManualReview: false,
      },
      evidenceCount: topItems.length,
      consistencyRatio: ratio.toFixed(4),
      evidenceDocumentIds: uniqueDocIds,
      explanationTr: `"${keyword}" açıklamasını içeren onaylı ${group.length} düzeltmenin ${topItems.length} tanesi ${topAccountCode} hesabına yönlendirildi. Yalnızca öneridir; onayınız olmadan kural oluşturulmaz.`,
      decidedByUserId: null,
      decidedAt: null,
      decisionReason: null,
      createdDraftRuleId: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
  }

  return results.sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));
}
