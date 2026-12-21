-- Ledgera FAZ-10: Yevmiye Taslağı, Kayıt Türleri (ADR-0001), İnsan Onayı, Optimistic Locking, Sürümleme & RLS

CREATE TYPE "RecordDraftType" AS ENUM (
    'JOURNAL_ENTRY',
    'PRE_ACCOUNTING_INVOICE',
    'DISPATCH_NOTE'
);

CREATE TYPE "JournalDraftStatus" AS ENUM (
    'DRAFT',
    'IN_REVIEW',
    'APPROVED',
    'REJECTED',
    'EXPORTED',
    'SUPERSEDED'
);

CREATE TYPE "JournalDraftActionType" AS ENUM (
    'CREATED',
    'EDITED',
    'APPROVED',
    'BULK_APPROVED',
    'REJECTED',
    'REOPENED',
    'APPROVAL_REVOKED',
    'EXPORTED',
    'REVISION_OPENED_FROM_EXPORTED'
);

CREATE TYPE "DraftCommentCategory" AS ENUM (
    'REVIEW_NOTE',
    'CORRECTION_EXPLANATION',
    'REGULATORY_NOTE',
    'REJECTION_NOTE'
);

CREATE TABLE "journal_drafts" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "record_type" "RecordDraftType" NOT NULL DEFAULT 'JOURNAL_ENTRY',
    "status" "JournalDraftStatus" NOT NULL DEFAULT 'DRAFT',
    "revision_number" INTEGER NOT NULL DEFAULT 1,
    "supersedes_draft_id" UUID,
    "is_latest_revision" BOOLEAN NOT NULL DEFAULT TRUE,
    "version" INTEGER NOT NULL DEFAULT 1,
    "idempotency_key" VARCHAR(256),
    "document_number" VARCHAR(64) NOT NULL,
    "issue_date" CHAR(10) NOT NULL,
    "fiscal_period_ym" CHAR(7) NOT NULL,
    "document_category" "DocumentCategory" NOT NULL,
    "invoice_direction" "InvoiceDirection" NOT NULL,
    "currency" CHAR(3) NOT NULL DEFAULT 'TRY',
    "description" VARCHAR(300) NOT NULL,
    "total_debit" NUMERIC(18, 2) NOT NULL DEFAULT 0.00,
    "total_credit" NUMERIC(18, 2) NOT NULL DEFAULT 0.00,
    "balance_difference" NUMERIC(18, 2) NOT NULL DEFAULT 0.00,
    "is_balanced" BOOLEAN NOT NULL DEFAULT FALSE,
    "overall_confidence" NUMERIC(5, 4) NOT NULL DEFAULT 0.0000,
    "reconciliation_outcome" "ValidationOutcome" NOT NULL DEFAULT 'NEEDS_REVIEW',
    "requires_human_approval" BOOLEAN NOT NULL DEFAULT TRUE,
    "review_flags_json" JSONB NOT NULL DEFAULT '[]',
    "typed_payload_json" JSONB,
    "snapshot_hash" CHAR(64) NOT NULL,
    "created_by_user_id" UUID NOT NULL,
    "updated_by_user_id" UUID NOT NULL,
    "approved_by_user_id" UUID,
    "approved_at" TIMESTAMPTZ(6),
    "approval_reason" VARCHAR(300),
    "rejected_by_user_id" UUID,
    "rejected_at" TIMESTAMPTZ(6),
    "rejection_reason" VARCHAR(300),
    "exported_at" TIMESTAMPTZ(6),
    "exported_by_user_id" UUID,
    "export_batch_id" UUID,
    "exported_warning_acknowledged" BOOLEAN NOT NULL DEFAULT FALSE,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "journal_drafts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "journal_drafts_version_positive_chk" CHECK ("version" >= 1),
    CONSTRAINT "journal_drafts_revision_positive_chk" CHECK ("revision_number" >= 1),
    CONSTRAINT "journal_drafts_totals_non_negative_chk" CHECK ("total_debit" >= 0 AND "total_credit" >= 0),
    CONSTRAINT "journal_drafts_requires_human_approval_chk" CHECK ("requires_human_approval" = TRUE),
    CONSTRAINT "journal_drafts_approved_invariants_chk" CHECK (
        "status" NOT IN ('APPROVED', 'EXPORTED')
        OR (
            "record_type" = 'JOURNAL_ENTRY'
            AND "is_balanced" = TRUE
            AND "total_debit" = "total_credit"
            AND "total_debit" > 0
            AND "approved_by_user_id" IS NOT NULL
            AND "approved_at" IS NOT NULL
        )
    )
);

CREATE UNIQUE INDEX "journal_drafts_tenant_company_idempotency_key"
    ON "journal_drafts"("tenant_id", "company_id", "idempotency_key");

-- Çift kayıt yarış koşulu koruması: aynı belge + kayıt türü için yalnızca tek aktif güncel revizyon
CREATE UNIQUE INDEX "journal_drafts_active_latest_unique_idx"
    ON "journal_drafts"("tenant_id", "company_id", "document_id", "record_type")
    WHERE "is_latest_revision" = TRUE AND "status" <> 'SUPERSEDED';

CREATE INDEX "journal_drafts_tenant_company_doc_type_idx"
    ON "journal_drafts"("tenant_id", "company_id", "document_id", "record_type");
CREATE INDEX "journal_drafts_tenant_company_status_idx"
    ON "journal_drafts"("tenant_id", "company_id", "status");

CREATE TABLE "journal_draft_lines" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "draft_id" UUID NOT NULL,
    "line_number" INTEGER NOT NULL,
    "account_code" VARCHAR(32),
    "account_name" VARCHAR(200) NOT NULL,
    "description" VARCHAR(300) NOT NULL,
    "debit" NUMERIC(18, 2) NOT NULL DEFAULT 0.00,
    "credit" NUMERIC(18, 2) NOT NULL DEFAULT 0.00,
    "currency" CHAR(3) NOT NULL DEFAULT 'TRY',
    "source_document_id" VARCHAR(128) NOT NULL,
    "source_document_line_number" INTEGER,
    "source_field" VARCHAR(120) NOT NULL,
    "source_field_ref" VARCHAR(256),
    "mapping_source" VARCHAR(32) NOT NULL,
    "applied_rule_id" UUID,
    "applied_rule_version_id" UUID,
    "applied_rule_version_number" INTEGER,
    "applied_rule_name" VARCHAR(160),
    "rule_trace" VARCHAR(300) NOT NULL,
    "confidence" NUMERIC(5, 4) NOT NULL DEFAULT 1.0000,
    "requires_manual_review" BOOLEAN NOT NULL DEFAULT FALSE,

    CONSTRAINT "journal_draft_lines_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "journal_draft_lines_non_negative_chk" CHECK ("debit" >= 0 AND "credit" >= 0),
    CONSTRAINT "journal_draft_lines_single_side_chk" CHECK (NOT ("debit" > 0 AND "credit" > 0)),
    CONSTRAINT "journal_draft_lines_line_number_chk" CHECK ("line_number" >= 1)
);

CREATE UNIQUE INDEX "journal_draft_lines_tenant_company_draft_line_key"
    ON "journal_draft_lines"("tenant_id", "company_id", "draft_id", "line_number");
CREATE INDEX "journal_draft_lines_tenant_company_draft_idx"
    ON "journal_draft_lines"("tenant_id", "company_id", "draft_id");

CREATE TABLE "journal_draft_revisions" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "draft_id" UUID NOT NULL,
    "action_type" "JournalDraftActionType" NOT NULL,
    "version_before" INTEGER NOT NULL,
    "version_after" INTEGER NOT NULL,
    "status_before" "JournalDraftStatus",
    "status_after" "JournalDraftStatus" NOT NULL,
    "before_snapshot_hash" CHAR(64),
    "after_snapshot_hash" CHAR(64) NOT NULL,
    "before_snapshot_json" JSONB,
    "after_snapshot_json" JSONB NOT NULL,
    "reason" VARCHAR(300) NOT NULL,
    "actor_user_id" UUID NOT NULL,
    "actor_role" VARCHAR(32) NOT NULL,
    "correlation_id" VARCHAR(128) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "journal_draft_revisions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "journal_draft_revisions_tenant_company_draft_created_idx"
    ON "journal_draft_revisions"("tenant_id", "company_id", "draft_id", "created_at");

CREATE TABLE "journal_draft_comments" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "draft_id" UUID NOT NULL,
    "category" "DraftCommentCategory" NOT NULL DEFAULT 'REVIEW_NOTE',
    "body" VARCHAR(500) NOT NULL,
    "author_user_id" UUID NOT NULL,
    "author_role" VARCHAR(32) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "journal_draft_comments_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "journal_draft_comments_tenant_company_draft_created_idx"
    ON "journal_draft_comments"("tenant_id", "company_id", "draft_id", "created_at");

-- Yabancı anahtarlar
ALTER TABLE "journal_drafts" ADD CONSTRAINT "journal_drafts_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "journal_drafts" ADD CONSTRAINT "journal_drafts_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "journal_draft_lines" ADD CONSTRAINT "journal_draft_lines_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "journal_draft_lines" ADD CONSTRAINT "journal_draft_lines_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "journal_draft_lines" ADD CONSTRAINT "journal_draft_lines_draft_id_fkey"
    FOREIGN KEY ("draft_id") REFERENCES "journal_drafts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "journal_draft_revisions" ADD CONSTRAINT "journal_draft_revisions_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "journal_draft_revisions" ADD CONSTRAINT "journal_draft_revisions_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "journal_draft_revisions" ADD CONSTRAINT "journal_draft_revisions_draft_id_fkey"
    FOREIGN KEY ("draft_id") REFERENCES "journal_drafts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "journal_draft_comments" ADD CONSTRAINT "journal_draft_comments_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "journal_draft_comments" ADD CONSTRAINT "journal_draft_comments_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "journal_draft_comments" ADD CONSTRAINT "journal_draft_comments_draft_id_fkey"
    FOREIGN KEY ("draft_id") REFERENCES "journal_drafts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- PostgreSQL Row-Level Security (RLS) politikaları (ADR-0004)
ALTER TABLE "journal_drafts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "journal_drafts" FORCE ROW LEVEL SECURITY;
CREATE POLICY "journal_drafts_tenant_isolation" ON "journal_drafts"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));

ALTER TABLE "journal_draft_lines" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "journal_draft_lines" FORCE ROW LEVEL SECURITY;
CREATE POLICY "journal_draft_lines_tenant_isolation" ON "journal_draft_lines"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));

ALTER TABLE "journal_draft_revisions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "journal_draft_revisions" FORCE ROW LEVEL SECURITY;
CREATE POLICY "journal_draft_revisions_tenant_isolation" ON "journal_draft_revisions"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));

ALTER TABLE "journal_draft_comments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "journal_draft_comments" FORCE ROW LEVEL SECURITY;
CREATE POLICY "journal_draft_comments_tenant_isolation" ON "journal_draft_comments"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));
