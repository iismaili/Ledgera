-- Ledgera FAZ-07: Kademeli Belge Çıkarımı, Sonuç Önbelleği, Tedarikçi Profili, İş Durumu/DLQ ve RLS

ALTER TYPE "DocumentStatus" ADD VALUE IF NOT EXISTS 'QUEUED_FOR_EXTRACTION';
ALTER TYPE "DocumentStatus" ADD VALUE IF NOT EXISTS 'PROCESSING';
ALTER TYPE "DocumentStatus" ADD VALUE IF NOT EXISTS 'EXTRACTED_DRAFT';
ALTER TYPE "DocumentStatus" ADD VALUE IF NOT EXISTS 'NEEDS_HUMAN_REVIEW';
ALTER TYPE "DocumentStatus" ADD VALUE IF NOT EXISTS 'QUOTA_HOLD';
ALTER TYPE "DocumentStatus" ADD VALUE IF NOT EXISTS 'EXTRACTION_FAILED';

CREATE TYPE "DocumentCategory" AS ENUM (
    'SALES_INVOICE',
    'PURCHASE_INVOICE',
    'RETURN_INVOICE',
    'RETAIL_RECEIPT',
    'DESPATCH_ADVICE',
    'BANK_RECEIPT',
    'OTHER'
);

CREATE TYPE "InvoiceDirection" AS ENUM (
    'SALES',
    'PURCHASE',
    'NON_ACCOUNTING',
    'AMBIGUOUS',
    'UNKNOWN'
);

CREATE TYPE "ProcessingJobStatus" AS ENUM (
    'QUEUED',
    'RUNNING',
    'SUCCEEDED',
    'RETRY_SCHEDULED',
    'QUOTA_HOLD',
    'DEAD_LETTERED'
);

-- Belge çıkarım sonuçları (versiyonlu şema, alan kaynağı/güveni, kademe geçmişi, maliyet metriği)
CREATE TABLE "document_extractions" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "correlation_id" VARCHAR(128) NOT NULL,
    "schema_version" VARCHAR(16) NOT NULL DEFAULT '1.0',
    "extractor_version" VARCHAR(32) NOT NULL,
    "prompt_version" VARCHAR(32) NOT NULL,
    "content_hash" CHAR(64) NOT NULL,
    "document_category" "DocumentCategory" NOT NULL DEFAULT 'OTHER',
    "category_confidence" DECIMAL(5,4) NOT NULL DEFAULT 0.0000,
    "invoice_direction" "InvoiceDirection" NOT NULL DEFAULT 'UNKNOWN',
    "matched_company_tax_number" VARCHAR(11),
    "selected_tier" INTEGER NOT NULL,
    "overall_confidence" DECIMAL(5,4) NOT NULL DEFAULT 0.0000,
    "needs_human_review" BOOLEAN NOT NULL DEFAULT TRUE,
    "requires_human_approval" BOOLEAN NOT NULL DEFAULT TRUE,
    "review_reasons_json" JSONB NOT NULL DEFAULT '[]',
    "fields_json" JSONB NOT NULL DEFAULT '{}',
    "tier_history_json" JSONB NOT NULL DEFAULT '[]',
    "ai_call_count" INTEGER NOT NULL DEFAULT 0,
    "input_tokens" INTEGER NOT NULL DEFAULT 0,
    "output_tokens" INTEGER NOT NULL DEFAULT 0,
    "estimated_cost_usd" DECIMAL(12,6) NOT NULL DEFAULT 0.000000,
    "cache_hit" BOOLEAN NOT NULL DEFAULT FALSE,
    "fallback_used" BOOLEAN NOT NULL DEFAULT FALSE,
    "duration_ms" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "document_extractions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "document_extractions_requires_human_approval_chk" CHECK ("requires_human_approval" = TRUE),
    CONSTRAINT "document_extractions_selected_tier_chk" CHECK ("selected_tier" >= 0 AND "selected_tier" <= 4)
);

CREATE INDEX "document_extractions_tenant_id_company_id_document_id_idx"
    ON "document_extractions"("tenant_id", "company_id", "document_id");
CREATE INDEX "document_extractions_tenant_id_content_hash_idx"
    ON "document_extractions"("tenant_id", "content_hash");
CREATE INDEX "document_extractions_tenant_id_selected_tier_created_at_idx"
    ON "document_extractions"("tenant_id", "selected_tier", "created_at");

-- Sonuç önbelleği (tenant + içerik hash + extractor sürümü + prompt sürümü)
CREATE TABLE "extraction_cache_entries" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "content_hash" CHAR(64) NOT NULL,
    "extractor_version" VARCHAR(32) NOT NULL,
    "prompt_version" VARCHAR(32) NOT NULL,
    "result_json" JSONB NOT NULL,
    "hit_count" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_hit_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "extraction_cache_entries_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "extraction_cache_entries_tenant_hash_ver_key"
    ON "extraction_cache_entries"("tenant_id", "content_hash", "extractor_version", "prompt_version");
CREATE INDEX "extraction_cache_entries_tenant_id_last_hit_at_idx"
    ON "extraction_cache_entries"("tenant_id", "last_hit_at");

-- Tedarikçi profili (VKN'ye bağlı onaylı deterministik ipuçları; otomatik kesinleştirme yasak)
CREATE TABLE "supplier_profiles" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "supplier_tax_number" VARCHAR(11) NOT NULL,
    "supplier_name" VARCHAR(200) NOT NULL,
    "approved_hints_json" JSONB NOT NULL DEFAULT '{}',
    "approved_sample_count" INTEGER NOT NULL DEFAULT 0,
    "auto_approve_allowed" BOOLEAN NOT NULL DEFAULT FALSE,
    "last_approved_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "supplier_profiles_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "supplier_profiles_auto_approve_false_chk" CHECK ("auto_approve_allowed" = FALSE)
);

CREATE UNIQUE INDEX "supplier_profiles_tenant_id_company_id_supplier_tax_number_key"
    ON "supplier_profiles"("tenant_id", "company_id", "supplier_tax_number");
CREATE INDEX "supplier_profiles_tenant_id_company_id_idx"
    ON "supplier_profiles"("tenant_id", "company_id");

-- Kuyruk iş takibi (idempotency, bounded retry, backoff, poison message / DLQ)
CREATE TABLE "processing_job_runs" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "queue_name" VARCHAR(96) NOT NULL,
    "event_type" VARCHAR(96) NOT NULL,
    "idempotency_key" VARCHAR(256) NOT NULL,
    "correlation_id" VARCHAR(128) NOT NULL,
    "status" "ProcessingJobStatus" NOT NULL DEFAULT 'QUEUED',
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL DEFAULT 3,
    "next_retry_at" TIMESTAMPTZ(6),
    "error_code" VARCHAR(64),
    "poison_message" BOOLEAN NOT NULL DEFAULT FALSE,
    "dead_lettered_at" TIMESTAMPTZ(6),
    "started_at" TIMESTAMPTZ(6),
    "completed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "processing_job_runs_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "processing_job_runs_tenant_id_idempotency_key_key"
    ON "processing_job_runs"("tenant_id", "idempotency_key");
CREATE INDEX "processing_job_runs_tenant_id_company_id_document_id_idx"
    ON "processing_job_runs"("tenant_id", "company_id", "document_id");
CREATE INDEX "processing_job_runs_tenant_id_status_queue_name_idx"
    ON "processing_job_runs"("tenant_id", "status", "queue_name");

-- Yabancı anahtarlar
ALTER TABLE "document_extractions" ADD CONSTRAINT "document_extractions_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "document_extractions" ADD CONSTRAINT "document_extractions_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "document_extractions" ADD CONSTRAINT "document_extractions_document_id_fkey"
    FOREIGN KEY ("document_id") REFERENCES "documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "extraction_cache_entries" ADD CONSTRAINT "extraction_cache_entries_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "supplier_profiles" ADD CONSTRAINT "supplier_profiles_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_profiles" ADD CONSTRAINT "supplier_profiles_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "processing_job_runs" ADD CONSTRAINT "processing_job_runs_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "processing_job_runs" ADD CONSTRAINT "processing_job_runs_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "processing_job_runs" ADD CONSTRAINT "processing_job_runs_document_id_fkey"
    FOREIGN KEY ("document_id") REFERENCES "documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- PostgreSQL Row-Level Security (RLS) politikaları (ADR-0004)
ALTER TABLE "document_extractions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "document_extractions" FORCE ROW LEVEL SECURITY;
CREATE POLICY "document_extractions_tenant_isolation" ON "document_extractions"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));

ALTER TABLE "extraction_cache_entries" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "extraction_cache_entries" FORCE ROW LEVEL SECURITY;
CREATE POLICY "extraction_cache_entries_tenant_isolation" ON "extraction_cache_entries"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));

ALTER TABLE "supplier_profiles" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "supplier_profiles" FORCE ROW LEVEL SECURITY;
CREATE POLICY "supplier_profiles_tenant_isolation" ON "supplier_profiles"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));

ALTER TABLE "processing_job_runs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "processing_job_runs" FORCE ROW LEVEL SECURITY;
CREATE POLICY "processing_job_runs_tenant_isolation" ON "processing_job_runs"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));
