import { describe, expect, it } from 'vitest';
import {
  applyDraftLifecycleAction,
  deriveDocumentReviewFlags,
  dryRunAccountingRule,
  escapeSpreadsheetCell,
  evaluateBulkApprovalEligibility,
  evaluateSingleApprovalEligibility,
  validateJournalDraft,
} from '../src/lib/journal-draft';
import { SYNTHETIC_DOCUMENTS, SYNTHETIC_RULES } from '../src/lib/prototype-data';

describe('journal-draft (Decimal mutabakat, toplu onay kapısı, dry-run ve formül kaçışı)', () => {
  it('validates balanced journal entries with strict Decimal precision (0.10 + 0.20 == 0.30)', () => {
    const result = validateJournalDraft([
      {
        id: '1',
        accountCode: '770.01',
        accountName: 'Gider',
        description: 'Matrah',
        debit: '0.10',
        credit: '0.00',
        provenance: 'test',
      },
      {
        id: '2',
        accountCode: '191.20',
        accountName: 'KDV',
        description: 'KDV',
        debit: '0.20',
        credit: '0.00',
        provenance: 'test',
      },
      {
        id: '3',
        accountCode: '320.01',
        accountName: 'Cari',
        description: 'Cari',
        debit: '0.00',
        credit: '0.30',
        provenance: 'test',
      },
    ]);
    expect(result.valid).toBe(true);
    expect(result.balanced).toBe(true);
    expect(result.totalDebit).toBe('0.30');
    expect(result.totalCredit).toBe('0.30');
    expect(result.difference).toBe('0.00');
  });

  it('rejects unbalanced, negative, dual-sided, or malformed journal lines', () => {
    const unbalanced = validateJournalDraft([
      {
        id: '1',
        accountCode: '770.01',
        accountName: 'Gider',
        description: 'x',
        debit: '100.00',
        credit: '0.00',
        provenance: 'test',
      },
      {
        id: '2',
        accountCode: '320.01',
        accountName: 'Cari',
        description: 'x',
        debit: '0.00',
        credit: '99.99',
        provenance: 'test',
      },
    ]);
    expect(unbalanced.balanced).toBe(false);
    expect(unbalanced.difference).toBe('0.01');

    const malformed = validateJournalDraft([
      {
        id: '1',
        accountCode: '770.01',
        accountName: 'Gider',
        description: 'x',
        debit: '12,34abc',
        credit: '0.00',
        provenance: 'test',
      },
    ]);
    expect(malformed.valid).toBe(false);
    expect(malformed.errors[0]).toContain('Geçersiz ondalık');

    const dualSided = validateJournalDraft([
      {
        id: '1',
        accountCode: '770.01',
        accountName: 'Gider',
        description: 'x',
        debit: '10.00',
        credit: '10.00',
        provenance: 'test',
      },
    ]);
    expect(dualSided.valid).toBe(false);
  });

  it('enforces bulk approval gate strictly: allows only high-confidence balanced draft_ready docs', () => {
    const validDoc = SYNTHETIC_DOCUMENTS.find((d) => d.id === 'doc-syn-001');
    const lowConfDoc = SYNTHETIC_DOCUMENTS.find((d) => d.id === 'doc-syn-002');
    const mismatchDoc = SYNTHETIC_DOCUMENTS.find((d) => d.id === 'doc-syn-004');
    const dispatchDoc = SYNTHETIC_DOCUMENTS.find((d) => d.id === 'doc-syn-005');
    const quotaPausedDoc = SYNTHETIC_DOCUMENTS.find((d) => d.id === 'doc-syn-006');

    expect(validDoc).toBeDefined();
    expect(lowConfDoc).toBeDefined();
    expect(mismatchDoc).toBeDefined();
    expect(dispatchDoc).toBeDefined();
    expect(quotaPausedDoc).toBeDefined();

    expect(evaluateBulkApprovalEligibility(validDoc!).eligible).toBe(true);
    expect(evaluateBulkApprovalEligibility(lowConfDoc!).eligible).toBe(false);
    expect(evaluateBulkApprovalEligibility(mismatchDoc!).eligible).toBe(false);
    expect(evaluateBulkApprovalEligibility(dispatchDoc!).eligible).toBe(false);
    expect(evaluateBulkApprovalEligibility(quotaPausedDoc!).eligible).toBe(false);
  });

  it('produces balanced preview lines on matching dry-run rule and rejects mismatched taxId', () => {
    const doc = SYNTHETIC_DOCUMENTS[0];
    const matchingRule = SYNTHETIC_RULES[0];
    const nonMatchingRule = SYNTHETIC_RULES[1];
    expect(doc).toBeDefined();
    expect(matchingRule).toBeDefined();
    expect(nonMatchingRule).toBeDefined();
    if (!doc || !matchingRule || !nonMatchingRule) {
      return;
    }

    const matched = dryRunAccountingRule(matchingRule, doc);
    expect(matched.matched).toBe(true);
    expect(matched.validation.balanced).toBe(true);
    expect(matched.previewLines).toHaveLength(3);

    const missed = dryRunAccountingRule(nonMatchingRule, doc);
    expect(missed.matched).toBe(false);
    expect(missed.previewLines).toHaveLength(0);
  });

  it('neutralizes CSV/Excel formula injection prefixes while preserving Turkish text', () => {
    for (const payload of [
      '=HYPERLINK("http://x","y")',
      '+CMD|" /C calc"!A0',
      '-2+3',
      '@SUM(A1:A2)',
      '  =1+1',
      '\t=1+1',
    ]) {
      const res = escapeSpreadsheetCell(payload);
      expect(res.wasNeutralized).toBe(true);
      expect(res.escaped.startsWith("'")).toBe(true);
    }

    const safe = escapeSpreadsheetCell('Sentetik Öğün Gideri — 00123');
    expect(safe.wasNeutralized).toBe(false);
    expect(safe.escaped).toBe('Sentetik Öğün Gideri — 00123');
  });

  it('highlights low confidence, missing account, reconciliation mismatch and regulatory flags (FAZ-10)', () => {
    const lowConfDoc = SYNTHETIC_DOCUMENTS.find((d) => d.id === 'doc-syn-002')!;
    const lowFlags = deriveDocumentReviewFlags(lowConfDoc);
    const lowCodes = lowFlags.map((f) => f.code);
    expect(lowCodes).toContain('LOW_CONFIDENCE');
    expect(lowCodes).toContain('MISSING_ACCOUNT');
    expect(lowCodes).toContain('RECONCILIATION_MISMATCH');
    expect(evaluateSingleApprovalEligibility(lowConfDoc).eligible).toBe(false);

    const regulatoryDoc = SYNTHETIC_DOCUMENTS.find((d) => d.id === 'doc-syn-008')!;
    const regFlags = deriveDocumentReviewFlags(regulatoryDoc);
    expect(regFlags.map((f) => f.code)).toContain('REGULATORY_DECISION_REQUIRED');
    // Toplu onay kapalı, açık mevzuat onayı olmadan tekil onay da kapalı
    expect(evaluateBulkApprovalEligibility(regulatoryDoc).eligible).toBe(false);
    expect(evaluateSingleApprovalEligibility(regulatoryDoc).eligible).toBe(false);
    expect(
      evaluateSingleApprovalEligibility(regulatoryDoc, { acknowledgeRegulatory: true }).eligible,
    ).toBe(true);
  });

  it('supports reject, reopen, revoke-approval versioning, and exported new-revision lifecycle', () => {
    const baseDoc = SYNTHETIC_DOCUMENTS.find((d) => d.id === 'doc-syn-001')!;
    const rejected = applyDraftLifecycleAction(baseDoc, 'reject', {
      actor: 'APPROVER',
      reason: 'Tedarikçi faturası iptal edildi',
      timestamp: '2026-12-20T19:00:00Z',
    });
    expect(rejected.status).toBe('rejected');
    expect(rejected.auditTrail?.at(-1)?.action).toBe('rejected');

    const reopened = applyDraftLifecycleAction(rejected, 'reopen', {
      actor: 'ACCOUNTANT',
      reason: 'Güncel belge teyit edildi',
      timestamp: '2026-12-20T19:05:00Z',
    });
    expect(reopened.status).toBe('draft_ready');

    const exportedDoc = SYNTHETIC_DOCUMENTS.find((d) => d.id === 'doc-syn-009')!;
    expect(exportedDoc.status).toBe('exported');
    // Dışa aktarılmış kayıtta onay geri alma çalışmaz
    const cannotRevoke = applyDraftLifecycleAction(exportedDoc, 'revoke_approval', {
      actor: 'APPROVER',
      reason: 'Deneme',
      timestamp: '2026-12-20T19:10:00Z',
    });
    expect(cannotRevoke.status).toBe('exported');

    // Dışa aktarılmış kayıtta yeni sürüm açma revizyonu artırır
    const newRev = applyDraftLifecycleAction(exportedDoc, 'open_exported_revision', {
      actor: 'APPROVER',
      reason: 'Hedef program düzeltme kaydı için v2 açıldı',
      timestamp: '2026-12-20T19:15:00Z',
    });
    expect(newRev.status).toBe('draft_ready');
    expect(newRev.revisionNumber).toBe(2);
    expect(newRev.auditTrail?.at(-1)?.action).toBe('revision_opened');
  });
});
