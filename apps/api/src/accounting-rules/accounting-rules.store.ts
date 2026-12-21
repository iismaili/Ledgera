import type {
  ChartOfAccountsEntry,
  CompanyAccountingSettings,
  CounterpartyCard,
  CounterpartyRole,
  ItemCard,
} from '@ledgera/contracts';
import type {
  AccountingRuleRecord,
  AccountingRulesStore,
  ApprovedAccountCorrectionRecord,
  RuleSuggestionRecord,
} from './accounting-rules.types.js';

function scopeKey(tenantId: string, companyId: string): string {
  return `${tenantId}:${companyId}`;
}

export class InMemoryAccountingRulesStore implements AccountingRulesStore {
  private readonly settings = new Map<string, CompanyAccountingSettings>();
  private readonly accounts = new Map<string, Map<string, ChartOfAccountsEntry>>();
  private readonly counterparties = new Map<string, Map<string, CounterpartyCard>>();
  private readonly itemCards = new Map<string, Map<string, ItemCard>>();
  private readonly rules = new Map<string, Map<string, AccountingRuleRecord>>();
  private readonly corrections = new Map<string, ApprovedAccountCorrectionRecord[]>();
  private readonly suggestions = new Map<string, Map<string, RuleSuggestionRecord>>();

  async getSettings(
    tenantId: string,
    companyId: string,
  ): Promise<CompanyAccountingSettings | null> {
    const found = this.settings.get(scopeKey(tenantId, companyId));
    return found ? structuredClone(found) : null;
  }

  async saveSettings(settings: CompanyAccountingSettings): Promise<CompanyAccountingSettings> {
    const cloned = structuredClone(settings);
    this.settings.set(scopeKey(settings.tenantId, settings.companyId), cloned);
    return structuredClone(cloned);
  }

  async listAccounts(tenantId: string, companyId: string): Promise<ChartOfAccountsEntry[]> {
    const bucket = this.accounts.get(scopeKey(tenantId, companyId));
    if (!bucket) return [];
    return Array.from(bucket.values())
      .map((entry) => structuredClone(entry))
      .sort((a, b) => a.code.localeCompare(b.code));
  }

  async findAccountByCode(
    tenantId: string,
    companyId: string,
    code: string,
  ): Promise<ChartOfAccountsEntry | null> {
    const bucket = this.accounts.get(scopeKey(tenantId, companyId));
    const found = bucket?.get(code);
    return found ? structuredClone(found) : null;
  }

  async upsertAccount(entry: ChartOfAccountsEntry): Promise<ChartOfAccountsEntry> {
    const key = scopeKey(entry.tenantId, entry.companyId);
    let bucket = this.accounts.get(key);
    if (!bucket) {
      bucket = new Map();
      this.accounts.set(key, bucket);
    }
    const cloned = structuredClone(entry);
    bucket.set(entry.code, cloned);
    return structuredClone(cloned);
  }

  async upsertAccounts(
    entries: ReadonlyArray<ChartOfAccountsEntry>,
  ): Promise<ChartOfAccountsEntry[]> {
    const saved: ChartOfAccountsEntry[] = [];
    for (const entry of entries) {
      saved.push(await this.upsertAccount(entry));
    }
    return saved;
  }

  async listCounterparties(tenantId: string, companyId: string): Promise<CounterpartyCard[]> {
    const bucket = this.counterparties.get(scopeKey(tenantId, companyId));
    if (!bucket) return [];
    return Array.from(bucket.values())
      .map((c) => structuredClone(c))
      .sort((a, b) => a.accountCode.localeCompare(b.accountCode));
  }

  async findCounterparty(
    tenantId: string,
    companyId: string,
    taxNumber: string,
    role?: CounterpartyRole,
  ): Promise<CounterpartyCard | null> {
    const list = await this.listCounterparties(tenantId, companyId);
    const found = list.find(
      (c) =>
        c.taxNumber === taxNumber && (role === undefined || c.role === role || c.role === 'BOTH'),
    );
    return found ? structuredClone(found) : null;
  }

  async saveCounterparty(card: CounterpartyCard): Promise<CounterpartyCard> {
    const key = scopeKey(card.tenantId, card.companyId);
    let bucket = this.counterparties.get(key);
    if (!bucket) {
      bucket = new Map();
      this.counterparties.set(key, bucket);
    }
    const cloned = structuredClone(card);
    bucket.set(card.id, cloned);
    return structuredClone(cloned);
  }

  async listItemCards(tenantId: string, companyId: string): Promise<ItemCard[]> {
    const bucket = this.itemCards.get(scopeKey(tenantId, companyId));
    if (!bucket) return [];
    return Array.from(bucket.values())
      .map((item) => structuredClone(item))
      .sort((a, b) => a.itemCode.localeCompare(b.itemCode));
  }

  async findItemCardByCode(
    tenantId: string,
    companyId: string,
    itemCode: string,
  ): Promise<ItemCard | null> {
    const list = await this.listItemCards(tenantId, companyId);
    const found = list.find((item) => item.itemCode === itemCode);
    return found ? structuredClone(found) : null;
  }

  async saveItemCard(card: ItemCard): Promise<ItemCard> {
    const key = scopeKey(card.tenantId, card.companyId);
    let bucket = this.itemCards.get(key);
    if (!bucket) {
      bucket = new Map();
      this.itemCards.set(key, bucket);
    }
    const cloned = structuredClone(card);
    bucket.set(card.id, cloned);
    return structuredClone(cloned);
  }

  async listRules(tenantId: string, companyId: string): Promise<AccountingRuleRecord[]> {
    const bucket = this.rules.get(scopeKey(tenantId, companyId));
    if (!bucket) return [];
    return Array.from(bucket.values())
      .map((rule) => structuredClone(rule))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async findRuleById(
    tenantId: string,
    companyId: string,
    ruleId: string,
  ): Promise<AccountingRuleRecord | null> {
    const bucket = this.rules.get(scopeKey(tenantId, companyId));
    const found = bucket?.get(ruleId);
    return found ? structuredClone(found) : null;
  }

  async saveRule(record: AccountingRuleRecord): Promise<AccountingRuleRecord> {
    const key = scopeKey(record.tenantId, record.companyId);
    let bucket = this.rules.get(key);
    if (!bucket) {
      bucket = new Map();
      this.rules.set(key, bucket);
    }
    const cloned = structuredClone(record);
    bucket.set(record.id, cloned);
    return structuredClone(cloned);
  }

  async listApprovedCorrections(
    tenantId: string,
    companyId: string,
  ): Promise<ApprovedAccountCorrectionRecord[]> {
    const list = this.corrections.get(scopeKey(tenantId, companyId)) ?? [];
    return structuredClone(list);
  }

  async saveApprovedCorrection(
    record: ApprovedAccountCorrectionRecord,
  ): Promise<ApprovedAccountCorrectionRecord> {
    const key = scopeKey(record.tenantId, record.companyId);
    const list = this.corrections.get(key) ?? [];
    list.push(structuredClone(record));
    this.corrections.set(key, list);
    return structuredClone(record);
  }

  async listRuleSuggestions(tenantId: string, companyId: string): Promise<RuleSuggestionRecord[]> {
    const bucket = this.suggestions.get(scopeKey(tenantId, companyId));
    if (!bucket) return [];
    return Array.from(bucket.values())
      .map((s) => structuredClone(s))
      .sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));
  }

  async findRuleSuggestionById(
    tenantId: string,
    companyId: string,
    suggestionId: string,
  ): Promise<RuleSuggestionRecord | null> {
    const bucket = this.suggestions.get(scopeKey(tenantId, companyId));
    const found = bucket?.get(suggestionId);
    return found ? structuredClone(found) : null;
  }

  async upsertRuleSuggestion(record: RuleSuggestionRecord): Promise<RuleSuggestionRecord> {
    const key = scopeKey(record.tenantId, record.companyId);
    let bucket = this.suggestions.get(key);
    if (!bucket) {
      bucket = new Map();
      this.suggestions.set(key, bucket);
    }
    // Aynı fingerprint varsa mevcut kaydı koru (karar verilmişse üzerine yazma)
    const existingByFingerprint = Array.from(bucket.values()).find(
      (s) => s.fingerprint === record.fingerprint && s.id !== record.id,
    );
    if (existingByFingerprint) {
      return structuredClone(existingByFingerprint);
    }
    const cloned = structuredClone(record);
    bucket.set(record.id, cloned);
    return structuredClone(cloned);
  }
}
