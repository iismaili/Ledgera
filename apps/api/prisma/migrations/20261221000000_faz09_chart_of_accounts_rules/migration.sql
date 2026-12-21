-- Ledgera FAZ-09: Hesap Planı, Firma Muhasebe Ayarları, Cari/Stok Kartları, Sürümlü Kural Motoru ve Öneriler + RLS

CREATE TYPE "AccountType" AS ENUM (
    'ASSET',
    'LIABILITY',
    'EQUITY',
    'REVENUE',
    'EXPENSE',
    'COST',
    'OFF_BALANCE'
);

CREATE TYPE "AccountSource" AS ENUM (
    'TDHP_DEFAULT',
    'IMPORTED_TARGET_PROGRAM',
    'TENANT_CUSTOM'
);

CREATE TYPE "CounterpartyRole" AS ENUM (
    'SUPPLIER',
    'CUSTOMER',
    'BOTH'
);

CREATE TYPE "ItemKind" AS ENUM (
    'GOODS',
    'SERVICE',
    'EXPENSE',
    'FIXED_ASSET'
);

CREATE TYPE "AccountingRuleType" AS ENUM (
    'SUPPLIER_ACCOUNT',
    'DESCRIPTION_ACCOUNT',
    'AMOUNT_THRESHOLD',
    'DOCUMENT_CATEGORY_DEFAULT',
    'COUNTERPARTY_SETTLEMENT'
);

CREATE TYPE "AccountingRuleStatus" AS ENUM (
    'DRAFT',
    'PUBLISHED',
    'DEPRECATED',
    'ARCHIVED'
);

CREATE TYPE "SmmmSignoffStatus" AS ENUM (
    'PENDING_SMMM_APPROVAL',
    'APPROVED'
);

CREATE TYPE "RuleSuggestionStatus" AS ENUM (
    'PENDING_REVIEW',
    'ACCEPTED_AS_DRAFT',
    'REJECTED'
);

-- Firma bazlı muhasebe ayarları (cari kodu kuralı, karşı hesap varsayılanları, KDV alt hesapları)
CREATE TABLE "company_accounting_settings" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "supplier_parent_account_code" VARCHAR(32) NOT NULL DEFAULT '320.01',
    "customer_parent_account_code" VARCHAR(32) NOT NULL DEFAULT '120.01',
    "counterparty_code_strategy" VARCHAR(32) NOT NULL DEFAULT 'SEQUENTIAL_NUMERIC',
    "counterparty_code_digits" INTEGER NOT NULL DEFAULT 3,
    "default_cash_account_code" VARCHAR(32) NOT NULL DEFAULT '100.01',
    "default_bank_account_code" VARCHAR(32) NOT NULL DEFAULT '102.01',
    "default_purchase_vat_accounts_json" JSONB NOT NULL DEFAULT '{}',
    "default_sales_vat_accounts_json" JSONB NOT NULL DEFAULT '{}',
    "default_withholding_payable_account_code" VARCHAR(32) NOT NULL DEFAULT '360.02',
    "default_sales_return_account_code" VARCHAR(32) NOT NULL DEFAULT '610.01',
    "return_purchase_vat_mode" VARCHAR(24) NOT NULL DEFAULT '391_ILAVE',
    "unmatched_account_behavior" VARCHAR(32) NOT NULL DEFAULT 'REQUIRE_MANUAL_SELECTION',
    "smmm_signoff_status" "SmmmSignoffStatus" NOT NULL DEFAULT 'PENDING_SMMM_APPROVAL',
    "updated_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "company_accounting_settings_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "company_accounting_settings_unmatched_chk" CHECK ("unmatched_account_behavior" = 'REQUIRE_MANUAL_SELECTION'),
    CONSTRAINT "company_accounting_settings_digits_chk" CHECK ("counterparty_code_digits" BETWEEN 3 AND 6)
);

CREATE UNIQUE INDEX "company_accounting_settings_company_id_key" ON "company_accounting_settings"("company_id");
CREATE UNIQUE INDEX "company_accounting_settings_tenant_company_key" ON "company_accounting_settings"("tenant_id", "company_id");
CREATE INDEX "company_accounting_settings_tenant_idx" ON "company_accounting_settings"("tenant_id");

-- Tenant/firma bazlı hesap planı (TDHP varsayılanları ve tenant özelleştirmeleri ayrıştırılmış)
CREATE TABLE "chart_of_accounts_entries" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "code" VARCHAR(32) NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "account_class" INTEGER NOT NULL,
    "account_type" "AccountType" NOT NULL,
    "parent_code" VARCHAR(32),
    "level" INTEGER NOT NULL DEFAULT 1,
    "is_postable" BOOLEAN NOT NULL DEFAULT TRUE,
    "is_active" BOOLEAN NOT NULL DEFAULT TRUE,
    "valid_from_period_ym" CHAR(7) NOT NULL DEFAULT '2026-01',
    "valid_to_period_ym" CHAR(7),
    "source" "AccountSource" NOT NULL DEFAULT 'TENANT_CUSTOM',
    "is_customized" BOOLEAN NOT NULL DEFAULT FALSE,
    "default_template_version" VARCHAR(32),
    "default_template_code" VARCHAR(32),
    "currency" CHAR(3) NOT NULL DEFAULT 'TRY',
    "created_by_user_id" UUID,
    "updated_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "chart_of_accounts_entries_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chart_of_accounts_class_chk" CHECK ("account_class" BETWEEN 1 AND 9),
    CONSTRAINT "chart_of_accounts_level_chk" CHECK ("level" BETWEEN 1 AND 5),
    CONSTRAINT "chart_of_accounts_period_order_chk" CHECK ("valid_to_period_ym" IS NULL OR "valid_to_period_ym" >= "valid_from_period_ym")
);

CREATE UNIQUE INDEX "chart_of_accounts_tenant_company_code_key" ON "chart_of_accounts_entries"("tenant_id", "company_id", "code");
CREATE INDEX "chart_of_accounts_tenant_company_class_idx" ON "chart_of_accounts_entries"("tenant_id", "company_id", "account_class");
CREATE INDEX "chart_of_accounts_tenant_company_active_idx" ON "chart_of_accounts_entries"("tenant_id", "company_id", "is_active");

-- Cari hesap kartları (VKN/TCKN ile deterministik eşleme)
CREATE TABLE "counterparty_cards" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "tax_number" VARCHAR(11) NOT NULL,
    "legal_name" VARCHAR(200) NOT NULL,
    "role" "CounterpartyRole" NOT NULL DEFAULT 'SUPPLIER',
    "account_code" VARCHAR(32) NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT TRUE,
    "created_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "counterparty_cards_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "counterparty_cards_tenant_company_tax_role_key" ON "counterparty_cards"("tenant_id", "company_id", "tax_number", "role");
CREATE INDEX "counterparty_cards_tenant_company_tax_idx" ON "counterparty_cards"("tenant_id", "company_id", "tax_number");
CREATE INDEX "counterparty_cards_tenant_company_account_idx" ON "counterparty_cards"("tenant_id", "company_id", "account_code");

-- Stok / hizmet kartları (birim ve KDV eşlemesi)
CREATE TABLE "item_cards" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "item_code" VARCHAR(64) NOT NULL,
    "item_name" VARCHAR(200) NOT NULL,
    "item_kind" "ItemKind" NOT NULL,
    "unit_code" VARCHAR(16) NOT NULL,
    "default_vat_rate" DECIMAL(5,2) NOT NULL,
    "purchase_account_code" VARCHAR(32),
    "sales_account_code" VARCHAR(32),
    "aliases_json" JSONB NOT NULL DEFAULT '[]',
    "is_active" BOOLEAN NOT NULL DEFAULT TRUE,
    "created_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "item_cards_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "item_cards_vat_rate_chk" CHECK ("default_vat_rate" >= 0 AND "default_vat_rate" <= 100)
);

CREATE UNIQUE INDEX "item_cards_tenant_company_code_key" ON "item_cards"("tenant_id", "company_id", "item_code");
CREATE INDEX "item_cards_tenant_company_active_idx" ON "item_cards"("tenant_id", "company_id", "is_active");

-- Sürümlü muhasebe kuralları üst kaydı
CREATE TABLE "accounting_rules" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "rule_type" "AccountingRuleType" NOT NULL,
    "current_version_number" INTEGER NOT NULL DEFAULT 1,
    "published_version_id" UUID,
    "status" "AccountingRuleStatus" NOT NULL DEFAULT 'DRAFT',
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "accounting_rules_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "accounting_rules_tenant_company_status_idx" ON "accounting_rules"("tenant_id", "company_id", "status");

-- Sürümlü muhasebe kural versiyonları (değiştirilemez geçmiş + onay izi)
CREATE TABLE "accounting_rule_versions" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "rule_id" UUID NOT NULL,
    "version_number" INTEGER NOT NULL,
    "status" "AccountingRuleStatus" NOT NULL DEFAULT 'DRAFT',
    "name" VARCHAR(160) NOT NULL,
    "description" VARCHAR(500),
    "rule_type" "AccountingRuleType" NOT NULL,
    "priority" INTEGER NOT NULL DEFAULT 100,
    "effective_from" CHAR(10) NOT NULL,
    "effective_to" CHAR(10),
    "conditions_json" JSONB NOT NULL DEFAULT '{}',
    "actions_json" JSONB NOT NULL DEFAULT '{}',
    "change_reason" VARCHAR(300) NOT NULL,
    "smmm_signoff_status" "SmmmSignoffStatus" NOT NULL DEFAULT 'PENDING_SMMM_APPROVAL',
    "created_by_user_id" UUID NOT NULL,
    "approved_by_user_id" UUID,
    "approved_at" TIMESTAMPTZ(6),
    "approval_note" VARCHAR(300),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "accounting_rule_versions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "accounting_rule_versions_priority_chk" CHECK ("priority" BETWEEN 1 AND 1000),
    CONSTRAINT "accounting_rule_versions_effective_chk" CHECK ("effective_to" IS NULL OR "effective_to" >= "effective_from"),
    CONSTRAINT "accounting_rule_versions_publish_approval_chk" CHECK (
        "status" <> 'PUBLISHED' OR ("approved_by_user_id" IS NOT NULL AND "approved_at" IS NOT NULL)
    )
);

CREATE UNIQUE INDEX "accounting_rule_versions_tenant_company_rule_ver_key"
    ON "accounting_rule_versions"("tenant_id", "company_id", "rule_id", "version_number");
CREATE INDEX "accounting_rule_versions_tenant_company_status_prio_idx"
    ON "accounting_rule_versions"("tenant_id", "company_id", "status", "priority");

-- Onaylı kullanıcı hesap düzeltmeleri (kural önerisi girdisi)
CREATE TABLE "approved_account_corrections" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "document_id" VARCHAR(128) NOT NULL,
    "line_number" INTEGER NOT NULL DEFAULT 1,
    "document_category" "DocumentCategory" NOT NULL,
    "invoice_direction" "InvoiceDirection" NOT NULL,
    "supplier_tax_number" VARCHAR(11),
    "description_sample" VARCHAR(300) NOT NULL,
    "selected_account_code" VARCHAR(32) NOT NULL,
    "previous_account_code" VARCHAR(32),
    "vat_rate" DECIMAL(5,2),
    "line_amount" DECIMAL(18,2),
    "reason" VARCHAR(300) NOT NULL,
    "approved_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "approved_account_corrections_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "approved_account_corrections_tenant_company_supplier_idx"
    ON "approved_account_corrections"("tenant_id", "company_id", "supplier_tax_number");
CREATE INDEX "approved_account_corrections_tenant_company_created_idx"
    ON "approved_account_corrections"("tenant_id", "company_id", "created_at");

-- Kullanıcı düzeltmelerinden üretilen kural önerileri (asla otomatik kural oluşturmaz)
CREATE TABLE "rule_suggestions" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "fingerprint" VARCHAR(160) NOT NULL,
    "status" "RuleSuggestionStatus" NOT NULL DEFAULT 'PENDING_REVIEW',
    "auto_created_rule" BOOLEAN NOT NULL DEFAULT FALSE,
    "suggested_rule_type" "AccountingRuleType" NOT NULL,
    "suggested_name" VARCHAR(160) NOT NULL,
    "suggested_conditions_json" JSONB NOT NULL DEFAULT '{}',
    "suggested_actions_json" JSONB NOT NULL DEFAULT '{}',
    "evidence_count" INTEGER NOT NULL,
    "consistency_ratio" DECIMAL(5,4) NOT NULL,
    "evidence_document_ids_json" JSONB NOT NULL DEFAULT '[]',
    "explanation_tr" VARCHAR(500) NOT NULL,
    "decided_by_user_id" UUID,
    "decided_at" TIMESTAMPTZ(6),
    "decision_reason" VARCHAR(300),
    "created_draft_rule_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "rule_suggestions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "rule_suggestions_no_auto_create_chk" CHECK ("auto_created_rule" = FALSE)
);

CREATE UNIQUE INDEX "rule_suggestions_tenant_company_fingerprint_key"
    ON "rule_suggestions"("tenant_id", "company_id", "fingerprint");
CREATE INDEX "rule_suggestions_tenant_company_status_idx"
    ON "rule_suggestions"("tenant_id", "company_id", "status");

-- Yabancı anahtarlar
ALTER TABLE "company_accounting_settings" ADD CONSTRAINT "company_accounting_settings_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "company_accounting_settings" ADD CONSTRAINT "company_accounting_settings_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "chart_of_accounts_entries" ADD CONSTRAINT "chart_of_accounts_entries_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "chart_of_accounts_entries" ADD CONSTRAINT "chart_of_accounts_entries_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "counterparty_cards" ADD CONSTRAINT "counterparty_cards_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "counterparty_cards" ADD CONSTRAINT "counterparty_cards_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "item_cards" ADD CONSTRAINT "item_cards_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "item_cards" ADD CONSTRAINT "item_cards_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "accounting_rules" ADD CONSTRAINT "accounting_rules_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "accounting_rules" ADD CONSTRAINT "accounting_rules_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "accounting_rule_versions" ADD CONSTRAINT "accounting_rule_versions_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "accounting_rule_versions" ADD CONSTRAINT "accounting_rule_versions_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "accounting_rule_versions" ADD CONSTRAINT "accounting_rule_versions_rule_id_fkey"
    FOREIGN KEY ("rule_id") REFERENCES "accounting_rules"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "approved_account_corrections" ADD CONSTRAINT "approved_account_corrections_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "approved_account_corrections" ADD CONSTRAINT "approved_account_corrections_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "rule_suggestions" ADD CONSTRAINT "rule_suggestions_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "rule_suggestions" ADD CONSTRAINT "rule_suggestions_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- PostgreSQL Row-Level Security (RLS) politikaları (ADR-0004)
ALTER TABLE "company_accounting_settings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "company_accounting_settings" FORCE ROW LEVEL SECURITY;
CREATE POLICY "company_accounting_settings_tenant_isolation" ON "company_accounting_settings"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));

ALTER TABLE "chart_of_accounts_entries" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "chart_of_accounts_entries" FORCE ROW LEVEL SECURITY;
CREATE POLICY "chart_of_accounts_entries_tenant_isolation" ON "chart_of_accounts_entries"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));

ALTER TABLE "counterparty_cards" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "counterparty_cards" FORCE ROW LEVEL SECURITY;
CREATE POLICY "counterparty_cards_tenant_isolation" ON "counterparty_cards"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));

ALTER TABLE "item_cards" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "item_cards" FORCE ROW LEVEL SECURITY;
CREATE POLICY "item_cards_tenant_isolation" ON "item_cards"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));

ALTER TABLE "accounting_rules" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "accounting_rules" FORCE ROW LEVEL SECURITY;
CREATE POLICY "accounting_rules_tenant_isolation" ON "accounting_rules"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));

ALTER TABLE "accounting_rule_versions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "accounting_rule_versions" FORCE ROW LEVEL SECURITY;
CREATE POLICY "accounting_rule_versions_tenant_isolation" ON "accounting_rule_versions"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));

ALTER TABLE "approved_account_corrections" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "approved_account_corrections" FORCE ROW LEVEL SECURITY;
CREATE POLICY "approved_account_corrections_tenant_isolation" ON "approved_account_corrections"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));

ALTER TABLE "rule_suggestions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "rule_suggestions" FORCE ROW LEVEL SECURITY;
CREATE POLICY "rule_suggestions_tenant_isolation" ON "rule_suggestions"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));
