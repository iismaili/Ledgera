-- Ledgera FAZ-06: Belge Alımı, Doğrudan Multipart Yükleme Oturumları, Karantina, Yaşam Döngüsü ve RLS

CREATE TYPE "DocumentType" AS ENUM (
    'UBL_TR_XML',
    'PDF_INVOICE',
    'IMAGE_RECEIPT',
    'MULTI_DOC_PDF',
    'ZIP_XML_BATCH',
    'UNKNOWN'
);

CREATE TYPE "DocumentStatus" AS ENUM (
    'UPLOAD_INITIATED',
    'UPLOADED',
    'SCANNING',
    'QUARANTINED',
    'REJECTED',
    'READY_FOR_PROCESSING',
    'DUPLICATE_SKIPPED',
    'SPLIT_PARENT',
    'ARCHIVED',
    'DELETED'
);

CREATE TYPE "MalwareScanStatus" AS ENUM (
    'PENDING',
    'CLEAN',
    'INFECTED',
    'ERROR'
);

CREATE TYPE "UploadMode" AS ENUM (
    'SINGLE_PRESIGNED',
    'MULTIPART_PRESIGNED'
);

CREATE TYPE "UploadSessionStatus" AS ENUM (
    'INITIATED',
    'PARTS_UPLOADING',
    'COMPLETED',
    'ABORTED',
    'EXPIRED'
);

CREATE TYPE "LifecycleEventType" AS ENUM (
    'RETENTION_SET',
    'LEGAL_HOLD_ENABLED',
    'LEGAL_HOLD_RELEASED',
    'SOFT_DELETED',
    'PURGED',
    'BACKUP_VERIFIED',
    'RESTORED_FROM_BACKUP',
    'QUARANTINED'
);

-- Belgeler (tenant + firma kapsamlı, tahmin edilemez UUID object key, SHA-256, karantina, retention/legalHold)
CREATE TABLE "documents" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "uploaded_by_user_id" UUID NOT NULL,
    "parent_document_id" UUID,
    "document_type" "DocumentType" NOT NULL DEFAULT 'UNKNOWN',
    "status" "DocumentStatus" NOT NULL DEFAULT 'UPLOAD_INITIATED',
    "source_channel" VARCHAR(32) NOT NULL DEFAULT 'web_upload',
    "original_file_name_safe" VARCHAR(180) NOT NULL,
    "extension" VARCHAR(16) NOT NULL,
    "declared_mime_type" VARCHAR(96) NOT NULL,
    "detected_mime_type" VARCHAR(96),
    "size_bytes" INTEGER NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "page_count" INTEGER,
    "page_range_start" INTEGER,
    "page_range_end" INTEGER,
    "storage_bucket" VARCHAR(96) NOT NULL,
    "storage_object_key" VARCHAR(512) NOT NULL,
    "storage_version_id" VARCHAR(128),
    "malware_scan_status" "MalwareScanStatus" NOT NULL DEFAULT 'PENDING',
    "malware_scan_engine" VARCHAR(64),
    "malware_signature" VARCHAR(160),
    "quarantine_reason" VARCHAR(256),
    "deduplicated_from_document_id" UUID,
    "idempotency_key" VARCHAR(256),
    "retention_until" TIMESTAMPTZ(6) NOT NULL,
    "legal_hold" BOOLEAN NOT NULL DEFAULT FALSE,
    "backup_verified_at" TIMESTAMPTZ(6),
    "deleted_at" TIMESTAMPTZ(6),
    "purged_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "documents_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "documents_tenant_id_storage_object_key_key"
    ON "documents"("tenant_id", "storage_object_key");
CREATE INDEX "documents_tenant_id_company_id_sha256_idx"
    ON "documents"("tenant_id", "company_id", "sha256");
CREATE INDEX "documents_tenant_id_company_id_status_idx"
    ON "documents"("tenant_id", "company_id", "status");
CREATE INDEX "documents_tenant_id_parent_document_id_idx"
    ON "documents"("tenant_id", "parent_document_id");

-- Doğrudan S3 presigned / multipart yükleme oturumları (idempotency + parça retry + temizlik)
CREATE TABLE "upload_sessions" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "idempotency_key" VARCHAR(256) NOT NULL,
    "status" "UploadSessionStatus" NOT NULL DEFAULT 'INITIATED',
    "declared_file_name" VARCHAR(180) NOT NULL,
    "declared_extension" VARCHAR(16) NOT NULL,
    "declared_mime_type" VARCHAR(96) NOT NULL,
    "declared_size_bytes" INTEGER NOT NULL,
    "expected_sha256" CHAR(64) NOT NULL,
    "is_multi_doc_pdf" BOOLEAN NOT NULL DEFAULT FALSE,
    "upload_mode" "UploadMode" NOT NULL,
    "storage_bucket" VARCHAR(96) NOT NULL,
    "storage_object_key" VARCHAR(512) NOT NULL,
    "multipart_upload_id" VARCHAR(256),
    "part_size_bytes" INTEGER NOT NULL,
    "total_parts" INTEGER NOT NULL,
    "uploaded_parts_json" JSONB NOT NULL DEFAULT '[]',
    "document_id" UUID,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "completed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "upload_sessions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "upload_sessions_tenant_id_company_id_idempotency_key_key"
    ON "upload_sessions"("tenant_id", "company_id", "idempotency_key");
CREATE INDEX "upload_sessions_tenant_id_company_id_status_idx"
    ON "upload_sessions"("tenant_id", "company_id", "status");
CREATE INDEX "upload_sessions_expires_at_idx"
    ON "upload_sessions"("expires_at");

-- Belge yaşam döngüsü olay günlüğü (retention, legal hold, silme, purge, yedek/geri yükleme)
CREATE TABLE "document_lifecycle_events" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "actor_user_id" UUID,
    "event_type" "LifecycleEventType" NOT NULL,
    "reason" VARCHAR(256),
    "metadata_json" JSONB NOT NULL DEFAULT '{}',
    "correlation_id" VARCHAR(128) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "document_lifecycle_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "document_lifecycle_events_tenant_id_document_id_created_at_idx"
    ON "document_lifecycle_events"("tenant_id", "document_id", "created_at");

-- Yabancı anahtarlar
ALTER TABLE "documents" ADD CONSTRAINT "documents_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "documents" ADD CONSTRAINT "documents_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "documents" ADD CONSTRAINT "documents_uploaded_by_user_id_fkey"
    FOREIGN KEY ("uploaded_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "documents" ADD CONSTRAINT "documents_parent_document_id_fkey"
    FOREIGN KEY ("parent_document_id") REFERENCES "documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "upload_sessions" ADD CONSTRAINT "upload_sessions_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "upload_sessions" ADD CONSTRAINT "upload_sessions_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "upload_sessions" ADD CONSTRAINT "upload_sessions_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "document_lifecycle_events" ADD CONSTRAINT "document_lifecycle_events_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "document_lifecycle_events" ADD CONSTRAINT "document_lifecycle_events_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "document_lifecycle_events" ADD CONSTRAINT "document_lifecycle_events_document_id_fkey"
    FOREIGN KEY ("document_id") REFERENCES "documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- PostgreSQL Row-Level Security (RLS) politikaları — ADR-0004 savunma derinliği
ALTER TABLE "documents" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "documents" FORCE ROW LEVEL SECURITY;
CREATE POLICY "documents_tenant_isolation" ON "documents"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));

ALTER TABLE "upload_sessions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "upload_sessions" FORCE ROW LEVEL SECURITY;
CREATE POLICY "upload_sessions_tenant_isolation" ON "upload_sessions"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));

ALTER TABLE "document_lifecycle_events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "document_lifecycle_events" FORCE ROW LEVEL SECURITY;
CREATE POLICY "document_lifecycle_events_tenant_isolation" ON "document_lifecycle_events"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));
