-- Ledgera FAZ-11: Dışa Aktarma İşleri, Manifestler, Entegrasyon Kimlikleri, Mutabakat & Hata Kuyruğu + RLS

CREATE TYPE "ExportJobStatus" AS ENUM (
    'QUEUED',
    'PROCESSING',
    'COMPLETED',
    'FAILED',
    'IMPORT_CONFIRMED',
    'EXPIRED_PURGED'
);

CREATE TYPE "ExportFileFormat" AS ENUM (
    'XLSX',
    'CSV'
);

CREATE TYPE "ExportEncoding" AS ENUM (
    'UTF8_BOM',
    'WINDOWS_1254',
    'OOXML_UTF8'
);

CREATE TYPE "IntegrationCredentialStatus" AS ENUM (
    'ACTIVE',
    'ROTATING',
    'REVOKED'
);

CREATE TYPE "IntegrationBatchStatus" AS ENUM (
    'COMPLETED',
    'PARTIAL_FAILED',
    'FAILED',
    'BLOCKED_UNVERIFIED_CONTRACT'
);

CREATE TYPE "IntegrationErrorQueueStatus" AS ENUM (
    'PENDING_RETRY',
    'RETRIED_SUCCEEDED',
    'DEAD_LETTERED',
    'RESOLVED_MANUALLY'
);

CREATE TABLE "export_jobs" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "profile_code" VARCHAR(64) NOT NULL,
    "template_version" VARCHAR(64) NOT NULL,
    "file_format" "ExportFileFormat" NOT NULL,
    "encoding" "ExportEncoding" NOT NULL,
    "status" "ExportJobStatus" NOT NULL DEFAULT 'QUEUED',
    "execution_mode" VARCHAR(16) NOT NULL,
    "idempotency_key" VARCHAR(256),
    "filter_json" JSONB NOT NULL DEFAULT '{}',
    "storage_bucket" VARCHAR(128),
    "storage_object_key" VARCHAR(512),
    "safe_file_name" VARCHAR(160),
    "content_type" VARCHAR(128),
    "file_size_bytes" INTEGER NOT NULL DEFAULT 0,
    "file_sha256" CHAR(64),
    "manifest_sha256" CHAR(64),
    "manifest_json" JSONB,
    "journal_count" INTEGER NOT NULL DEFAULT 0,
    "row_count" INTEGER NOT NULL DEFAULT 0,
    "total_debit" NUMERIC(18, 2) NOT NULL DEFAULT 0.00,
    "total_credit" NUMERIC(18, 2) NOT NULL DEFAULT 0.00,
    "total_vat_debit" NUMERIC(18, 2) NOT NULL DEFAULT 0.00,
    "total_vat_credit" NUMERIC(18, 2) NOT NULL DEFAULT 0.00,
    "error_code" VARCHAR(64),
    "error_message" VARCHAR(500),
    "created_by_user_id" UUID NOT NULL,
    "created_by_role" VARCHAR(32) NOT NULL,
    "import_confirmed_by_user_id" UUID,
    "import_confirmed_at" TIMESTAMPTZ(6),
    "import_confirm_note" VARCHAR(300),
    "target_application_name" VARCHAR(120),
    "retention_expires_at" TIMESTAMPTZ(6) NOT NULL,
    "purged_at" TIMESTAMPTZ(6),
    "completed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "export_jobs_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "export_jobs_non_negative_counts_chk" CHECK (
        "file_size_bytes" >= 0
        AND "journal_count" >= 0
        AND "row_count" >= 0
        AND "total_debit" >= 0
        AND "total_credit" >= 0
        AND "total_vat_debit" >= 0
        AND "total_vat_credit" >= 0
    ),
    CONSTRAINT "export_jobs_completed_balanced_chk" CHECK (
        "status" NOT IN ('COMPLETED', 'IMPORT_CONFIRMED')
        OR (
            "total_debit" = "total_credit"
            AND "total_debit" > 0
            AND "row_count" > 0
            AND "file_sha256" IS NOT NULL
            AND "manifest_sha256" IS NOT NULL
        )
    )
);

CREATE UNIQUE INDEX "export_jobs_tenant_company_idempotency_key"
    ON "export_jobs"("tenant_id", "company_id", "idempotency_key");
CREATE INDEX "export_jobs_tenant_company_status_created_idx"
    ON "export_jobs"("tenant_id", "company_id", "status", "created_at");
CREATE INDEX "export_jobs_retention_expires_idx"
    ON "export_jobs"("retention_expires_at");

CREATE TABLE "export_job_items" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "export_job_id" UUID NOT NULL,
    "draft_id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "draft_version" INTEGER NOT NULL,
    "draft_revision_number" INTEGER NOT NULL,
    "draft_snapshot_hash" CHAR(64) NOT NULL,
    "journal_group_no" VARCHAR(64) NOT NULL,
    "line_count" INTEGER NOT NULL,
    "total_debit" NUMERIC(18, 2) NOT NULL DEFAULT 0.00,
    "total_credit" NUMERIC(18, 2) NOT NULL DEFAULT 0.00,
    "currency" CHAR(3) NOT NULL DEFAULT 'TRY',

    CONSTRAINT "export_job_items_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "export_job_items_balanced_chk" CHECK (
        "line_count" >= 1
        AND "total_debit" = "total_credit"
        AND "total_debit" > 0
    )
);

CREATE UNIQUE INDEX "export_job_items_tenant_company_job_draft_key"
    ON "export_job_items"("tenant_id", "company_id", "export_job_id", "draft_id");
CREATE INDEX "export_job_items_tenant_company_job_idx"
    ON "export_job_items"("tenant_id", "company_id", "export_job_id");

CREATE TABLE "integration_credentials" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "provider_code" VARCHAR(48) NOT NULL,
    "display_name" VARCHAR(120) NOT NULL,
    "endpoint_base_url" VARCHAR(300) NOT NULL,
    "client_id" VARCHAR(128) NOT NULL,
    "secret_ciphertext" TEXT NOT NULL,
    "secret_key_version" INTEGER NOT NULL DEFAULT 1,
    "secret_fingerprint" CHAR(64) NOT NULL,
    "allowed_scopes_json" JSONB NOT NULL DEFAULT '[]',
    "status" "IntegrationCredentialStatus" NOT NULL DEFAULT 'ACTIVE',
    "created_by_user_id" UUID NOT NULL,
    "rotated_at" TIMESTAMPTZ(6),
    "revoked_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "integration_credentials_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "integration_credentials_tenant_company_provider_status_idx"
    ON "integration_credentials"("tenant_id", "company_id", "provider_code", "status");

CREATE TABLE "integration_dispatch_batches" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "provider_code" VARCHAR(48) NOT NULL,
    "credential_id" UUID NOT NULL,
    "export_job_id" UUID,
    "idempotency_key" VARCHAR(256),
    "status" "IntegrationBatchStatus" NOT NULL,
    "total_requested" INTEGER NOT NULL DEFAULT 0,
    "succeeded_count" INTEGER NOT NULL DEFAULT 0,
    "failed_count" INTEGER NOT NULL DEFAULT 0,
    "reconciled_debit" NUMERIC(18, 2) NOT NULL DEFAULT 0.00,
    "reconciled_credit" NUMERIC(18, 2) NOT NULL DEFAULT 0.00,
    "token_refresh_count" INTEGER NOT NULL DEFAULT 0,
    "report_json" JSONB NOT NULL DEFAULT '{}',
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "integration_dispatch_batches_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "integration_dispatch_batches_counts_chk" CHECK (
        "total_requested" >= 0
        AND "succeeded_count" >= 0
        AND "failed_count" >= 0
        AND "reconciled_debit" = "reconciled_credit"
    )
);

CREATE UNIQUE INDEX "integration_dispatch_batches_tenant_company_idempotency_key"
    ON "integration_dispatch_batches"("tenant_id", "company_id", "idempotency_key");
CREATE INDEX "integration_dispatch_batches_tenant_company_provider_created_idx"
    ON "integration_dispatch_batches"("tenant_id", "company_id", "provider_code", "created_at");

CREATE TABLE "integration_error_queue" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "provider_code" VARCHAR(48) NOT NULL,
    "credential_id" UUID NOT NULL,
    "draft_id" UUID NOT NULL,
    "error_code" VARCHAR(64) NOT NULL,
    "error_message" VARCHAR(500) NOT NULL,
    "retryable" BOOLEAN NOT NULL DEFAULT TRUE,
    "attempt_count" INTEGER NOT NULL DEFAULT 1,
    "max_attempts" INTEGER NOT NULL DEFAULT 3,
    "status" "IntegrationErrorQueueStatus" NOT NULL DEFAULT 'PENDING_RETRY',
    "last_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "integration_error_queue_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "integration_error_queue_attempts_chk" CHECK ("attempt_count" >= 1 AND "max_attempts" >= 1)
);

CREATE INDEX "integration_error_queue_tenant_company_status_created_idx"
    ON "integration_error_queue"("tenant_id", "company_id", "status", "created_at");

-- Yabancı anahtarlar
ALTER TABLE "export_jobs" ADD CONSTRAINT "export_jobs_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "export_jobs" ADD CONSTRAINT "export_jobs_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "export_job_items" ADD CONSTRAINT "export_job_items_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "export_job_items" ADD CONSTRAINT "export_job_items_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "export_job_items" ADD CONSTRAINT "export_job_items_export_job_id_fkey"
    FOREIGN KEY ("export_job_id") REFERENCES "export_jobs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "integration_credentials" ADD CONSTRAINT "integration_credentials_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "integration_credentials" ADD CONSTRAINT "integration_credentials_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "integration_dispatch_batches" ADD CONSTRAINT "integration_dispatch_batches_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "integration_dispatch_batches" ADD CONSTRAINT "integration_dispatch_batches_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "integration_error_queue" ADD CONSTRAINT "integration_error_queue_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "integration_error_queue" ADD CONSTRAINT "integration_error_queue_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- PostgreSQL Row-Level Security (RLS) politikaları (ADR-0004)
ALTER TABLE "export_jobs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "export_jobs" FORCE ROW LEVEL SECURITY;
CREATE POLICY "export_jobs_tenant_isolation" ON "export_jobs"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));

ALTER TABLE "export_job_items" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "export_job_items" FORCE ROW LEVEL SECURITY;
CREATE POLICY "export_job_items_tenant_isolation" ON "export_job_items"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));

ALTER TABLE "integration_credentials" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "integration_credentials" FORCE ROW LEVEL SECURITY;
CREATE POLICY "integration_credentials_tenant_isolation" ON "integration_credentials"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));

ALTER TABLE "integration_dispatch_batches" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "integration_dispatch_batches" FORCE ROW LEVEL SECURITY;
CREATE POLICY "integration_dispatch_batches_tenant_isolation" ON "integration_dispatch_batches"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));

ALTER TABLE "integration_error_queue" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "integration_error_queue" FORCE ROW LEVEL SECURITY;
CREATE POLICY "integration_error_queue_tenant_isolation" ON "integration_error_queue"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));
