-- Ledgera FAZ-05: Kimlik, Tenant -> Firma Hiyerarşisi, RBAC, Oturum, Kota, KVKK DSR ve RLS Genişlemesi

CREATE TYPE "UserStatus" AS ENUM ('ACTIVE', 'SUSPENDED', 'ANONYMIZED');
CREATE TYPE "TenantRole" AS ENUM ('TENANT_ADMIN', 'MEMBER');
CREATE TYPE "CompanyRole" AS ENUM ('VIEWER', 'UPLOADER', 'ACCOUNTANT', 'APPROVER');
CREATE TYPE "MembershipStatus" AS ENUM ('ACTIVE', 'REVOKED');
CREATE TYPE "OneTimeTokenPurpose" AS ENUM ('PASSWORD_RESET', 'TENANT_INVITE');
CREATE TYPE "DsrRequestType" AS ENUM ('ACCESS_EXPORT', 'ERASURE_ANONYMIZE', 'RESTRICT_PROCESSING');
CREATE TYPE "DsrRequestStatus" AS ENUM ('RECEIVED', 'COMPLETED', 'PARTIAL_LEGAL_HOLD', 'REJECTED');

-- Tenant kota ve plan alanları
ALTER TABLE "tenants"
    ADD COLUMN "plan_code" VARCHAR(48) NOT NULL DEFAULT 'mvp0_xml_only',
    ADD COLUMN "monthly_ai_doc_quota" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "daily_ai_hard_budget_usd" DECIMAL(12,2) NOT NULL DEFAULT 0.00,
    ADD COLUMN "external_ai_enabled" BOOLEAN NOT NULL DEFAULT FALSE;

-- Company kota geçersiz kılma ve KVKK/VUK saklama kilidi alanları
ALTER TABLE "companies"
    ADD COLUMN "monthly_ai_doc_quota_override" INTEGER,
    ADD COLUMN "external_ai_enabled_override" BOOLEAN,
    ADD COLUMN "legal_hold" BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN "retention_until" TIMESTAMPTZ(6),
    ADD COLUMN "processing_restricted" BOOLEAN NOT NULL DEFAULT FALSE;

-- AuditLog geriye uyumlu ek güvenlik izleme sütunları
ALTER TABLE "audit_logs"
    ADD COLUMN "actor_role" VARCHAR(32),
    ADD COLUMN "outcome" VARCHAR(16) NOT NULL DEFAULT 'success',
    ADD COLUMN "reason_code" VARCHAR(64),
    ADD COLUMN "source_ip_hash" CHAR(64),
    ADD COLUMN "user_agent_hash" CHAR(64);

-- Kullanıcılar
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "email" VARCHAR(254) NOT NULL,
    "full_name" VARCHAR(160) NOT NULL,
    "password_hash" VARCHAR(512) NOT NULL,
    "status" "UserStatus" NOT NULL DEFAULT 'ACTIVE',
    "mfa_enabled" BOOLEAN NOT NULL DEFAULT FALSE,
    "mfa_secret_encrypted" TEXT,
    "mfa_key_version" INTEGER NOT NULL DEFAULT 1,
    "mfa_recovery_code_hashes" JSONB NOT NULL DEFAULT '[]',
    "processing_restricted" BOOLEAN NOT NULL DEFAULT FALSE,
    "failed_login_count" INTEGER NOT NULL DEFAULT 0,
    "locked_until" TIMESTAMPTZ(6),
    "anonymized_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- Tenant (ofis) üyelikleri
CREATE TABLE "tenant_memberships" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "role" "TenantRole" NOT NULL DEFAULT 'MEMBER',
    "status" "MembershipStatus" NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "tenant_memberships_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "tenant_memberships_tenant_id_user_id_key" ON "tenant_memberships"("tenant_id", "user_id");
CREATE INDEX "tenant_memberships_user_id_idx" ON "tenant_memberships"("user_id");
CREATE INDEX "tenant_memberships_tenant_id_idx" ON "tenant_memberships"("tenant_id");

-- Firma (mükellef) bazlı üyelikler ve onay eşiği
CREATE TABLE "company_memberships" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "role" "CompanyRole" NOT NULL DEFAULT 'VIEWER',
    "max_approval_amount" DECIMAL(18,2),
    "can_export_approved" BOOLEAN NOT NULL DEFAULT FALSE,
    "status" "MembershipStatus" NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "company_memberships_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "company_memberships_tenant_id_company_id_user_id_key"
    ON "company_memberships"("tenant_id", "company_id", "user_id");
CREATE INDEX "company_memberships_tenant_id_user_id_idx" ON "company_memberships"("tenant_id", "user_id");
CREATE INDEX "company_memberships_tenant_id_company_id_idx" ON "company_memberships"("tenant_id", "company_id");

-- Sunucu taraflı oturumlar (yalnızca SHA-256 token hash saklanır — ADR-0004)
CREATE TABLE "auth_sessions" (
    "id" UUID NOT NULL,
    "token_hash" CHAR(64) NOT NULL,
    "user_id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "active_company_id" UUID,
    "csrf_token_hash" CHAR(64) NOT NULL,
    "mfa_pending" BOOLEAN NOT NULL DEFAULT FALSE,
    "mfa_verified_at" TIMESTAMPTZ(6),
    "last_step_up_at" TIMESTAMPTZ(6),
    "source_ip_hash" CHAR(64),
    "user_agent_hash" CHAR(64),
    "idle_expires_at" TIMESTAMPTZ(6) NOT NULL,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "revoked_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "auth_sessions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "auth_sessions_token_hash_key" ON "auth_sessions"("token_hash");
CREATE INDEX "auth_sessions_tenant_id_user_id_idx" ON "auth_sessions"("tenant_id", "user_id");
CREATE INDEX "auth_sessions_user_id_revoked_at_idx" ON "auth_sessions"("user_id", "revoked_at");

-- Tek kullanımlık parola sıfırlama ve davet tokenları (yalnızca SHA-256 hash)
CREATE TABLE "one_time_tokens" (
    "id" UUID NOT NULL,
    "token_hash" CHAR(64) NOT NULL,
    "purpose" "OneTimeTokenPurpose" NOT NULL,
    "email" VARCHAR(254) NOT NULL,
    "user_id" UUID,
    "tenant_id" UUID,
    "company_id" UUID,
    "invited_tenant_role" "TenantRole",
    "invited_company_role" "CompanyRole",
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "used_at" TIMESTAMPTZ(6),
    "revoked_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "one_time_tokens_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "one_time_tokens_token_hash_key" ON "one_time_tokens"("token_hash");
CREATE INDEX "one_time_tokens_email_purpose_idx" ON "one_time_tokens"("email", "purpose");
CREATE INDEX "one_time_tokens_tenant_id_purpose_idx" ON "one_time_tokens"("tenant_id", "purpose");

-- Tenant/firma bazlı aylık AI/OCR kota ve bütçe kullanımı
CREATE TABLE "ai_quota_usages" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "period_ym" CHAR(7) NOT NULL,
    "docs_used" INTEGER NOT NULL DEFAULT 0,
    "spent_usd" DECIMAL(12,4) NOT NULL DEFAULT 0.0000,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "ai_quota_usages_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ai_quota_usages_tenant_id_company_id_period_ym_key"
    ON "ai_quota_usages"("tenant_id", "company_id", "period_ym");
CREATE INDEX "ai_quota_usages_tenant_id_period_ym_idx" ON "ai_quota_usages"("tenant_id", "period_ym");

-- KVKK ilgili kişi başvuru kayıtları (KVKK m.11)
CREATE TABLE "dsr_requests" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID,
    "actor_user_id" UUID NOT NULL,
    "subject_user_id" UUID,
    "subject_email_hash" CHAR(64) NOT NULL,
    "request_type" "DsrRequestType" NOT NULL,
    "status" "DsrRequestStatus" NOT NULL DEFAULT 'RECEIVED',
    "legal_hold_applied" BOOLEAN NOT NULL DEFAULT FALSE,
    "legal_basis_note" VARCHAR(500),
    "due_at" TIMESTAMPTZ(6) NOT NULL,
    "resolved_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dsr_requests_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "dsr_requests_tenant_id_created_at_idx" ON "dsr_requests"("tenant_id", "created_at");

-- Firma bazlı dosya metadata ve erişim izolasyon tablosu
CREATE TABLE "company_file_metadata" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "uploaded_by_user_id" UUID NOT NULL,
    "storage_bucket" VARCHAR(96) NOT NULL,
    "storage_object_key" VARCHAR(512) NOT NULL,
    "safe_file_name" VARCHAR(180) NOT NULL,
    "mime_type" VARCHAR(96) NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "quarantined" BOOLEAN NOT NULL DEFAULT FALSE,
    "legal_hold" BOOLEAN NOT NULL DEFAULT FALSE,
    "deleted_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "company_file_metadata_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "company_file_metadata_tenant_id_storage_object_key_key"
    ON "company_file_metadata"("tenant_id", "storage_object_key");
CREATE INDEX "company_file_metadata_tenant_id_company_id_idx"
    ON "company_file_metadata"("tenant_id", "company_id");

-- Yabancı anahtarlar
ALTER TABLE "tenant_memberships" ADD CONSTRAINT "tenant_memberships_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "tenant_memberships" ADD CONSTRAINT "tenant_memberships_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "company_memberships" ADD CONSTRAINT "company_memberships_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "company_memberships" ADD CONSTRAINT "company_memberships_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "company_memberships" ADD CONSTRAINT "company_memberships_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "auth_sessions" ADD CONSTRAINT "auth_sessions_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "auth_sessions" ADD CONSTRAINT "auth_sessions_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "one_time_tokens" ADD CONSTRAINT "one_time_tokens_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "one_time_tokens" ADD CONSTRAINT "one_time_tokens_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ai_quota_usages" ADD CONSTRAINT "ai_quota_usages_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ai_quota_usages" ADD CONSTRAINT "ai_quota_usages_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "dsr_requests" ADD CONSTRAINT "dsr_requests_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "dsr_requests" ADD CONSTRAINT "dsr_requests_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "company_file_metadata" ADD CONSTRAINT "company_file_metadata_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "company_file_metadata" ADD CONSTRAINT "company_file_metadata_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- PostgreSQL Row-Level Security (RLS) politikaları — ADR-0004 savunma derinliği
ALTER TABLE "tenant_memberships" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "tenant_memberships" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_memberships_tenant_isolation" ON "tenant_memberships"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));

ALTER TABLE "company_memberships" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "company_memberships" FORCE ROW LEVEL SECURITY;
CREATE POLICY "company_memberships_tenant_isolation" ON "company_memberships"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));

ALTER TABLE "auth_sessions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "auth_sessions" FORCE ROW LEVEL SECURITY;
CREATE POLICY "auth_sessions_tenant_isolation" ON "auth_sessions"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));

ALTER TABLE "ai_quota_usages" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ai_quota_usages" FORCE ROW LEVEL SECURITY;
CREATE POLICY "ai_quota_usages_tenant_isolation" ON "ai_quota_usages"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));

ALTER TABLE "dsr_requests" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "dsr_requests" FORCE ROW LEVEL SECURITY;
CREATE POLICY "dsr_requests_tenant_isolation" ON "dsr_requests"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));

ALTER TABLE "company_file_metadata" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "company_file_metadata" FORCE ROW LEVEL SECURITY;
CREATE POLICY "company_file_metadata_tenant_isolation" ON "company_file_metadata"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));
