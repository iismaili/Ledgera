import type {
  AccountSource,
  AccountType,
  AccountingRuleAction,
  AccountingRuleCondition,
  AccountingRuleEvalDocumentInput,
  AccountingRuleStatus,
  AccountingRuleType,
  AccountingRuleVersion,
  ChartOfAccountsEntry,
  CompanyAccountingSettings,
  CounterpartyCard,
  CounterpartyRole,
  DocumentCategory,
  InvoiceDirection,
  ItemCard,
  LlmAccountSuggestion,
  RuleSuggestionStatus,
  SmmmSignoffStatus,
} from '@ledgera/contracts';

export const ACCOUNTING_RULES_STORE_TOKEN = Symbol('ACCOUNTING_RULES_STORE_TOKEN');
export const ACCOUNTING_RULES_CONFIG_TOKEN = Symbol('ACCOUNTING_RULES_CONFIG_TOKEN');

export interface AccountingRulesRuntimeConfig {
  readonly now: () => Date;
}

export const DEFAULT_ACCOUNTING_RULES_RUNTIME_CONFIG: AccountingRulesRuntimeConfig = {
  now: () => new Date(),
};

export interface TdhpDefaultAccountTemplate {
  readonly code: string;
  readonly name: string;
  readonly accountClass: number;
  readonly accountType: AccountType;
  readonly parentCode: string | null;
  readonly level: number;
  readonly isPostable: boolean;
  readonly notesTr?: string;
}

export interface ChartOfAccountsCustomizationDiff {
  readonly templateVersion: string;
  readonly totalTenantAccounts: number;
  readonly tdhpDefaultUnmodifiedCount: number;
  readonly tdhpCustomizedCount: number;
  readonly importedFromTargetProgramCount: number;
  readonly tenantCustomOnlyCount: number;
  readonly missingTdhpCoreCodes: string[];
  readonly customizedAccounts: Array<{
    code: string;
    tenantName: string;
    tdhpDefaultName: string | null;
    source: AccountSource;
    isActive: boolean;
  }>;
}

export interface CoaImportRowError {
  readonly rowNumber: number;
  readonly rawCode: string;
  readonly code: string;
  readonly messageTr: string;
}

export interface CoaImportNormalizedRow {
  readonly rowNumber: number;
  readonly code: string;
  readonly name: string;
  readonly accountClass: number;
  readonly accountType: AccountType;
  readonly parentCode: string | null;
  readonly level: number;
  readonly isPostable: boolean;
  readonly isActive: boolean;
  readonly validFromPeriodYm: string;
  readonly validToPeriodYm: string | null;
  readonly action: 'CREATE' | 'UPDATE';
}

export interface CoaImportPreviewResult {
  readonly sourceProgramLabel: string;
  readonly dryRun: boolean;
  readonly applied: boolean;
  readonly totalDataRows: number;
  readonly validRowCount: number;
  readonly createCount: number;
  readonly updateCount: number;
  readonly errorCount: number;
  readonly errors: CoaImportRowError[];
  readonly previewRows: CoaImportNormalizedRow[];
}

export interface AccountingRuleRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly ruleType: AccountingRuleType;
  readonly currentVersionNumber: number;
  readonly publishedVersionId: string | null;
  readonly status: AccountingRuleStatus;
  readonly createdByUserId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly versions: AccountingRuleVersion[];
}

export interface ApprovedAccountCorrectionRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly documentId: string;
  readonly lineNumber: number;
  readonly documentCategory: DocumentCategory;
  readonly invoiceDirection: InvoiceDirection;
  readonly supplierTaxNumber: string | null;
  readonly descriptionSample: string;
  readonly selectedAccountCode: string;
  readonly previousAccountCode: string | null;
  readonly vatRate: string | null;
  readonly lineAmount: string | null;
  readonly reason: string;
  readonly approvedByUserId: string;
  readonly createdAt: string;
}

export interface RuleSuggestionRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly companyId: string;
  readonly fingerprint: string;
  readonly status: RuleSuggestionStatus;
  readonly autoCreatedRule: false;
  readonly suggestedRuleType: AccountingRuleType;
  readonly suggestedName: string;
  readonly suggestedConditions: AccountingRuleCondition;
  readonly suggestedActions: AccountingRuleAction;
  readonly evidenceCount: number;
  readonly consistencyRatio: string;
  readonly evidenceDocumentIds: string[];
  readonly explanationTr: string;
  readonly decidedByUserId: string | null;
  readonly decidedAt: string | null;
  readonly decisionReason: string | null;
  readonly createdDraftRuleId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RuleWarning {
  readonly code: string;
  readonly severity: 'INFO' | 'WARNING' | 'ERROR';
  readonly lineNumber: number | null;
  readonly messageTr: string;
  readonly remediationTr: string;
  readonly metadata?: Record<string, unknown>;
}

export interface MatchedRuleCandidate {
  readonly ruleId: string;
  readonly versionId: string;
  readonly versionNumber: number;
  readonly name: string;
  readonly ruleType: AccountingRuleType;
  readonly priority: number;
  readonly primaryAccountCode: string | null;
  readonly vatAccountCode: string | null;
  readonly counterpartyAccountCode: string | null;
  readonly matchedCriteria: string[];
}

export interface RuleConflictReport {
  readonly lineNumber: number | null;
  readonly slot: 'PRIMARY_ACCOUNT' | 'VAT_ACCOUNT' | 'COUNTERPARTY_ACCOUNT';
  readonly resolution: 'RESOLVED_BY_PRIORITY' | 'AMBIGUOUS_MANUAL_REQUIRED';
  readonly winningRuleId: string | null;
  readonly winningVersionNumber: number | null;
  readonly candidates: MatchedRuleCandidate[];
  readonly messageTr: string;
}

export interface NewCounterpartySuggestion {
  readonly taxNumber: string;
  readonly legalName: string;
  readonly role: CounterpartyRole;
  readonly suggestedAccountCode: string;
  readonly parentAccountCode: string;
  readonly strategy: CompanyAccountingSettings['counterpartyCodeStrategy'];
  readonly autoCreated: false;
  readonly reasonTr: string;
}

export interface AdvisoryLlmSuggestionResult {
  readonly lineNumber: number;
  readonly suggestedAccountCode: string;
  readonly confidence: string;
  readonly explanationTr: string;
  readonly modelId: string;
  readonly promptVersion: string;
  readonly autoApplied: false;
  readonly accountExistsInChart: boolean;
  readonly accountUsableForPeriod: boolean;
  readonly chartAccountName: string | null;
  readonly advisoryWarningTr: string | null;
}

export interface ResolvedItemMatch {
  readonly matched: boolean;
  readonly itemCardId: string | null;
  readonly itemCode: string | null;
  readonly itemName: string | null;
  readonly matchedBy: 'ITEM_CODE' | 'EXACT_NAME' | 'ALIAS' | null;
  readonly unitMismatch: boolean;
  readonly vatRateMismatch: boolean;
  readonly suggestedAccountCode: string | null;
}

export interface ResolvedLineMapping {
  readonly lineNumber: number;
  readonly description: string;
  readonly lineExtensionAmount: string;
  readonly vatRate: string;
  readonly vatAmount: string;
  readonly withholdingAmount: string;
  readonly primaryAccountCode: string | null;
  readonly primaryAccountName: string | null;
  readonly primarySource: 'RULE' | 'ITEM_CARD' | 'RETURN_DEFAULT' | 'MANUAL_REQUIRED';
  readonly appliedRuleId: string | null;
  readonly appliedRuleVersionId: string | null;
  readonly appliedRuleVersionNumber: number | null;
  readonly appliedRuleName: string | null;
  readonly vatAccountCode: string | null;
  readonly vatAccountName: string | null;
  readonly withholdingAccountCode: string | null;
  readonly itemMatch: ResolvedItemMatch;
  readonly requiresManualSelection: boolean;
  readonly manualSelectionReasons: string[];
}

export interface PreviewJournalLine {
  readonly lineNumber: number;
  readonly accountCode: string;
  readonly accountName: string;
  readonly side: 'DEBIT' | 'CREDIT';
  readonly debit: string;
  readonly credit: string;
  readonly currency: string;
  readonly sourceField: string;
  readonly ruleTrace: string;
}

export interface AccountingRuleEvaluationResult {
  readonly engineVersion: string;
  readonly documentId: string | null;
  readonly documentNumber: string;
  readonly issueDate: string;
  readonly fiscalPeriodYm: string;
  readonly documentCategory: DocumentCategory;
  readonly invoiceDirection: InvoiceDirection;
  readonly outcome: 'MAPPED_READY_FOR_DRAFT' | 'MANUAL_SELECTION_REQUIRED' | 'CLASSIFIED_NO_ENTRY';
  readonly requiresManualSelection: boolean;
  readonly requiresHumanApproval: true;
  readonly counterpartyAccountCode: string | null;
  readonly counterpartyAccountName: string | null;
  readonly counterpartyResolution:
    | 'COUNTERPARTY_CARD'
    | 'RULE_OVERRIDE'
    | 'CASH_DEFAULT'
    | 'BANK_DEFAULT'
    | 'MANUAL_REQUIRED'
    | 'NOT_APPLICABLE';
  readonly matchedCounterpartyCardId: string | null;
  readonly newCounterpartySuggestion: NewCounterpartySuggestion | null;
  readonly lines: ResolvedLineMapping[];
  readonly conflicts: RuleConflictReport[];
  readonly warnings: RuleWarning[];
  readonly advisoryLlmSuggestions: AdvisoryLlmSuggestionResult[];
  readonly previewJournalLines: PreviewJournalLine[];
  readonly previewBalance: {
    readonly balanced: boolean;
    readonly totalDebit: string;
    readonly totalCredit: string;
    readonly difference: string;
    readonly currency: string;
  } | null;
  readonly smmmSignoffStatus: SmmmSignoffStatus;
}

export interface DryRunDocumentDiff {
  readonly documentNumber: string;
  readonly baselineOutcome: AccountingRuleEvaluationResult['outcome'];
  readonly candidateOutcome: AccountingRuleEvaluationResult['outcome'];
  readonly changedLineNumbers: number[];
  readonly counterpartyChanged: boolean;
  readonly baselineCounterpartyAccountCode: string | null;
  readonly candidateCounterpartyAccountCode: string | null;
  readonly lineChanges: Array<{
    lineNumber: number;
    beforePrimaryAccountCode: string | null;
    afterPrimaryAccountCode: string | null;
    beforeVatAccountCode: string | null;
    afterVatAccountCode: string | null;
  }>;
  readonly candidateResult: AccountingRuleEvaluationResult;
}

export interface DryRunEvaluationResult {
  readonly engineVersion: string;
  readonly candidateRuleName: string;
  readonly persisted: false;
  readonly evaluatedDocumentCount: number;
  readonly impactedDocumentCount: number;
  readonly diffs: DryRunDocumentDiff[];
}

export interface EvaluateRulesContext {
  readonly document: AccountingRuleEvalDocumentInput;
  readonly chartOfAccounts: ReadonlyArray<ChartOfAccountsEntry>;
  readonly rules: ReadonlyArray<AccountingRuleVersion>;
  readonly counterparties: ReadonlyArray<CounterpartyCard>;
  readonly itemCards: ReadonlyArray<ItemCard>;
  readonly settings: CompanyAccountingSettings;
  readonly llmSuggestions?: ReadonlyArray<LlmAccountSuggestion>;
}

export interface AccountingRulesStore {
  getSettings(tenantId: string, companyId: string): Promise<CompanyAccountingSettings | null>;
  saveSettings(settings: CompanyAccountingSettings): Promise<CompanyAccountingSettings>;

  listAccounts(tenantId: string, companyId: string): Promise<ChartOfAccountsEntry[]>;
  findAccountByCode(
    tenantId: string,
    companyId: string,
    code: string,
  ): Promise<ChartOfAccountsEntry | null>;
  upsertAccount(entry: ChartOfAccountsEntry): Promise<ChartOfAccountsEntry>;
  upsertAccounts(entries: ReadonlyArray<ChartOfAccountsEntry>): Promise<ChartOfAccountsEntry[]>;

  listCounterparties(tenantId: string, companyId: string): Promise<CounterpartyCard[]>;
  findCounterparty(
    tenantId: string,
    companyId: string,
    taxNumber: string,
    role?: CounterpartyRole,
  ): Promise<CounterpartyCard | null>;
  saveCounterparty(card: CounterpartyCard): Promise<CounterpartyCard>;

  listItemCards(tenantId: string, companyId: string): Promise<ItemCard[]>;
  findItemCardByCode(
    tenantId: string,
    companyId: string,
    itemCode: string,
  ): Promise<ItemCard | null>;
  saveItemCard(card: ItemCard): Promise<ItemCard>;

  listRules(tenantId: string, companyId: string): Promise<AccountingRuleRecord[]>;
  findRuleById(
    tenantId: string,
    companyId: string,
    ruleId: string,
  ): Promise<AccountingRuleRecord | null>;
  saveRule(record: AccountingRuleRecord): Promise<AccountingRuleRecord>;

  listApprovedCorrections(
    tenantId: string,
    companyId: string,
  ): Promise<ApprovedAccountCorrectionRecord[]>;
  saveApprovedCorrection(
    record: ApprovedAccountCorrectionRecord,
  ): Promise<ApprovedAccountCorrectionRecord>;

  listRuleSuggestions(tenantId: string, companyId: string): Promise<RuleSuggestionRecord[]>;
  findRuleSuggestionById(
    tenantId: string,
    companyId: string,
    suggestionId: string,
  ): Promise<RuleSuggestionRecord | null>;
  upsertRuleSuggestion(record: RuleSuggestionRecord): Promise<RuleSuggestionRecord>;
}
