import { describe, expect, it } from 'vitest';
import { evaluateAccountingRules } from '../src/accounting-rules/rule-engine.js';
import {
  buildSmmmCatalogFixtures,
  SMMM_ACCOUNTING_SCENARIO_CATALOG,
  SMMM_SCENARIO_CATALOG_VERSION,
} from '../src/accounting-rules/scenario-catalog.js';

describe(`FAZ-09: SMMM Accounting Scenario Catalog Regression Suite (${SMMM_SCENARIO_CATALOG_VERSION})`, () => {
  const fixtures = buildSmmmCatalogFixtures();

  for (const scenario of SMMM_ACCOUNTING_SCENARIO_CATALOG) {
    it(`[${scenario.scenarioId} / ${scenario.matrixRef}] ${scenario.titleTr}`, () => {
      const rules = [...fixtures.rules, ...(scenario.extraRules ?? [])];

      const run1 = evaluateAccountingRules({
        document: scenario.document,
        chartOfAccounts: fixtures.chartOfAccounts,
        rules,
        counterparties: fixtures.counterparties,
        itemCards: fixtures.itemCards,
        settings: fixtures.settings,
      });

      // Determinizm doğrulaması: aynı girdi her zaman birebir aynı çıktıyı üretmeli
      const run2 = evaluateAccountingRules({
        document: scenario.document,
        chartOfAccounts: fixtures.chartOfAccounts,
        rules,
        counterparties: fixtures.counterparties,
        itemCards: fixtures.itemCards,
        settings: fixtures.settings,
      });
      expect(run1).toEqual(run2);

      // Değişmez: insan onayı zorunlu
      expect(run1.requiresHumanApproval).toBe(true);
      expect(run1.outcome).toBe(scenario.expected.outcome);
      expect(run1.requiresManualSelection).toBe(scenario.expected.requiresManualSelection);
      expect(run1.counterpartyAccountCode).toBe(scenario.expected.counterpartyAccountCode);
      expect(run1.lines.map((l) => l.primaryAccountCode)).toEqual(
        scenario.expected.linePrimaryAccounts,
      );

      if (scenario.expected.lineVatAccounts) {
        expect(run1.lines.map((l) => l.vatAccountCode)).toEqual(scenario.expected.lineVatAccounts);
      }

      if (scenario.expected.expectBalancedPreview) {
        expect(run1.previewBalance).not.toBeNull();
        expect(run1.previewBalance?.balanced).toBe(true);
        expect(run1.previewBalance?.difference).toBe('0.00');
        if (scenario.expected.expectedTotalDebit) {
          expect(run1.previewBalance?.totalDebit).toBe(scenario.expected.expectedTotalDebit);
          expect(run1.previewBalance?.totalCredit).toBe(scenario.expected.expectedTotalDebit);
        }
      }

      if (scenario.expected.requiredWarningCodes) {
        const warningCodes = run1.warnings.map((w) => w.code);
        for (const reqCode of scenario.expected.requiredWarningCodes) {
          expect(warningCodes).toContain(reqCode);
        }
      }

      if (scenario.expected.expectNewCounterpartySuggestedCode) {
        expect(run1.newCounterpartySuggestion?.autoCreated).toBe(false);
        expect(run1.newCounterpartySuggestion?.suggestedAccountCode).toBe(
          scenario.expected.expectNewCounterpartySuggestedCode,
        );
      }

      if (scenario.expected.expectAmbiguousConflict) {
        expect(run1.conflicts.some((c) => c.resolution === 'AMBIGUOUS_MANUAL_REQUIRED')).toBe(true);
      }
    });
  }
});
