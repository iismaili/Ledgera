-- Ledgera FAZ-08: Veri Doğrulama, Finansal Mutabakat, Katmanlı Alan Saklama, Mükerrer Kararı ve RLS

ALTER TYPE "DocumentStatus" ADD VALUE IF NOT EXISTS 'VALIDATED_READY';
ALTER TYPE "DocumentStatus" ADD VALUE IF NOT EXISTS 'VALIDATION_FAILED';
ALTER TYPE "DocumentStatus" ADD VALUE IF NOT EXISTS 'CLASSIFIED_NO_ENTRY';

CREATE TYPE "ValidationOutcome" AS ENUM (
    'PASSED',
    'NEEDS_REVIEW',
    'FAILED',
    'CLASSIFIED_NO_ENTRY'
);

CREATE TYPE "FieldValidationStatus" AS ENUM (
    'VALID',
    'WARNING',
    'ERROR'
);

CREATE TYPE "DuplicateResolutionAction" AS ENUM (
    'CONFIRMED_DUPLICATE',
    'MARKED_FALSE_POSITIVE'
);

ALTER TABLE "companies"
    ADD COLUMN IF NOT EXISTS "active_fiscal_period_ym" CHAR(7) NOT NULL DEFAULT '2026-12';

-- Deterministik doğrulama ve finansal mutabakat koşuları
CREATE TABLE "document_validation_runs" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "ruleset_version" VARCHAR(24) NOT NULL DEFAULT '2026.12.1',
    "document_category" "DocumentCategory" NOT NULL DEFAULT 'OTHER',
    "outcome" "ValidationOutcome" NOT NULL DEFAULT 'FAILED',
    "eligible_for_journal_entry" BOOLEAN NOT NULL DEFAULT FALSE,
    "requires_human_approval" BOOLEAN NOT NULL DEFAULT TRUE,
    "despatch_matching_scope" VARCHAR(32) NOT NULL DEFAULT 'NOT_APPLICABLE',
    "error_count" INTEGER NOT NULL DEFAULT 0,
    "warning_count" INTEGER NOT NULL DEFAULT 0,
    "findings_json" JSONB NOT NULL DEFAULT '[]',
    "reconciliation_json" JSONB NOT NULL DEFAULT '{}',
    "duplicates_json" JSONB NOT NULL DEFAULT '[]',
    "correlation_id" VARCHAR(128) NOT NULL,
    "validated_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "document_validation_runs_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "document_validation_runs_requires_human_approval_chk" CHECK ("requires_human_approval" = TRUE),
    CONSTRAINT "document_validation_runs_despatch_no_entry_chk" CHECK (
        "document_category" <> 'DESPATCH_ADVICE' OR "eligible_for_journal_entry" = FALSE
    )
);

CREATE INDEX "document_validation_runs_tenant_company_doc_created_idx"
    ON "document_validation_runs"("tenant_id", "company_id", "document_id", "created_at");
CREATE INDEX "document_validation_runs_tenant_outcome_idx"
    ON "document_validation_runs"("tenant_id", "outcome");

-- Katmanlı alan durumu: kaynak (immutable), öneri, kullanıcı düzeltmesi, doğrulama sonucu ayrı saklanır
CREATE TABLE "document_field_states" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "field_name" VARCHAR(64) NOT NULL,
    "source_value" TEXT,
    "source_confidence" DECIMAL(5,4) NOT NULL DEFAULT 0.0000,
    "source_extractor" VARCHAR(64) NOT NULL,
    "source_tier" INTEGER NOT NULL,
    "source_location_json" JSONB NOT NULL DEFAULT '{}',
    "ocr_candidates_json" JSONB NOT NULL DEFAULT '[]',
    "has_ocr_conflict" BOOLEAN NOT NULL DEFAULT FALSE,
    "suggested_value" TEXT,
    "suggestion_reason_code" VARCHAR(80),
    "user_corrected_value" TEXT,
    "corrected_by_user_id" UUID,
    "corrected_at" TIMESTAMPTZ(6),
    "correction_reason" VARCHAR(300),
    "conflict_resolved" BOOLEAN NOT NULL DEFAULT FALSE,
    "effective_value" TEXT,
    "validation_status" "FieldValidationStatus" NOT NULL DEFAULT 'VALID',
    "rule_codes_json" JSONB NOT NULL DEFAULT '[]',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "document_field_states_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "document_field_states_tenant_company_doc_field_key"
    ON "document_field_states"("tenant_id", "company_id", "document_id", "field_name");
CREATE INDEX "document_field_states_tenant_company_doc_idx"
    ON "document_field_states"("tenant_id", "company_id", "document_id");

-- Mükerrer belge yanlış pozitif / onay kararları
CREATE TABLE "duplicate_resolution_decisions" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "matched_document_id" UUID NOT NULL,
    "action" "DuplicateResolutionAction" NOT NULL,
    "reason" VARCHAR(300) NOT NULL,
    "decided_by_user_id" UUID NOT NULL,
    "correlation_id" VARCHAR(128) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "duplicate_resolution_decisions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "duplicate_resolution_decisions_tenant_company_doc_matched_key"
    ON "duplicate_resolution_decisions"("tenant_id", "company_id", "document_id", "matched_document_id");
CREATE INDEX "duplicate_resolution_decisions_tenant_company_doc_idx"
    ON "duplicate_resolution_decisions"("tenant_id", "company_id", "document_id");

-- Yabancı anahtarlar
ALTER TABLE "document_validation_runs" ADD CONSTRAINT "document_validation_runs_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "document_validation_runs" ADD CONSTRAINT "document_validation_runs_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "document_validation_runs" ADD CONSTRAINT "document_validation_runs_document_id_fkey"
    FOREIGN KEY ("document_id") REFERENCES "documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "document_field_states" ADD CONSTRAINT "document_field_states_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "document_field_states" ADD CONSTRAINT "document_field_states_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "document_field_states" ADD CONSTRAINT "document_field_states_document_id_fkey"
    FOREIGN KEY ("document_id") REFERENCES "documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "duplicate_resolution_decisions" ADD CONSTRAINT "duplicate_resolution_decisions_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "duplicate_resolution_decisions" ADD CONSTRAINT "duplicate_resolution_decisions_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "duplicate_resolution_decisions" ADD CONSTRAINT "duplicate_resolution_decisions_document_id_fkey"
    FOREIGN KEY ("document_id") REFERENCES "documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- PostgreSQL Row-Level Security (RLS) politikaları (ADR-0004)
ALTER TABLE "document_validation_runs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "document_validation_runs" FORCE ROW LEVEL SECURITY;
CREATE POLICY "document_validation_runs_tenant_isolation" ON "document_validation_runs"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));

ALTER TABLE "document_field_states" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "document_field_states" FORCE ROW LEVEL SECURITY;
CREATE POLICY "document_field_states_tenant_isolation" ON "document_field_states"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));

ALTER TABLE "duplicate_resolution_decisions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "duplicate_resolution_decisions" FORCE ROW LEVEL SECURITY;
CREATE POLICY "duplicate_resolution_decisions_tenant_isolation" ON "duplicate_resolution_decisions"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));
