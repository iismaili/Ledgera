-- Ledgera FAZ-03 çekirdek çok kiracılı şema ve PostgreSQL RLS savunma derinliği (ADR-0004)

CREATE TYPE "TenantStatus" AS ENUM ('ACTIVE', 'SUSPENDED', 'OFFBOARDING');
CREATE TYPE "CompanyStatus" AS ENUM ('ACTIVE', 'ARCHIVED');

CREATE TABLE "tenants" (
    "id" UUID NOT NULL,
    "slug" VARCHAR(64) NOT NULL,
    "name" VARCHAR(160) NOT NULL,
    "status" "TenantStatus" NOT NULL DEFAULT 'ACTIVE',
    "data_residency_region" VARCHAR(32) NOT NULL DEFAULT 'tr-istanbul',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "tenants_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "tenants_slug_key" ON "tenants"("slug");

CREATE TABLE "companies" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "code" VARCHAR(32) NOT NULL,
    "legal_name" VARCHAR(200) NOT NULL,
    "tax_number" VARCHAR(11) NOT NULL,
    "default_currency" CHAR(3) NOT NULL DEFAULT 'TRY',
    "approval_threshold" DECIMAL(18,2) NOT NULL DEFAULT 0.00,
    "status" "CompanyStatus" NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "companies_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "companies_tenant_id_idx" ON "companies"("tenant_id");
CREATE UNIQUE INDEX "companies_tenant_id_code_key" ON "companies"("tenant_id", "code");
CREATE UNIQUE INDEX "companies_tenant_id_tax_number_key" ON "companies"("tenant_id", "tax_number");

CREATE TABLE "audit_logs" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "company_id" UUID,
    "actor_user_id" UUID,
    "action" VARCHAR(96) NOT NULL,
    "resource_type" VARCHAR(64) NOT NULL,
    "resource_id" VARCHAR(128),
    "correlation_id" VARCHAR(128) NOT NULL,
    "metadata_json" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "audit_logs_tenant_id_created_at_idx" ON "audit_logs"("tenant_id", "created_at");
CREATE INDEX "audit_logs_correlation_id_idx" ON "audit_logs"("correlation_id");

CREATE TABLE "job_idempotencies" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "idempotency_key" VARCHAR(256) NOT NULL,
    "event_type" VARCHAR(96) NOT NULL,
    "status" VARCHAR(32) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "job_idempotencies_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "job_idempotencies_tenant_id_created_at_idx" ON "job_idempotencies"("tenant_id", "created_at");
CREATE UNIQUE INDEX "job_idempotencies_tenant_id_idempotency_key_key" ON "job_idempotencies"("tenant_id", "idempotency_key");

ALTER TABLE "companies" ADD CONSTRAINT "companies_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "job_idempotencies" ADD CONSTRAINT "job_idempotencies_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Append-only koruma: audit_logs üzerinde UPDATE ve DELETE engellenir
CREATE OR REPLACE FUNCTION prevent_audit_log_mutation() RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'audit_logs tablosu append-only olarak korunur; UPDATE/DELETE yasaktır.';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_audit_logs_no_update
    BEFORE UPDATE ON "audit_logs"
    FOR EACH ROW EXECUTE FUNCTION prevent_audit_log_mutation();

CREATE TRIGGER trg_audit_logs_no_delete
    BEFORE DELETE ON "audit_logs"
    FOR EACH ROW EXECUTE FUNCTION prevent_audit_log_mutation();

-- PostgreSQL Row-Level Security (RLS) — ADR-0004 savunma derinliği
-- Uygulama her transaction içinde SET LOCAL app.current_tenant_id = '<uuid>'; uygular.
ALTER TABLE "companies" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "companies" FORCE ROW LEVEL SECURITY;
CREATE POLICY "companies_tenant_isolation" ON "companies"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));

ALTER TABLE "audit_logs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "audit_logs" FORCE ROW LEVEL SECURITY;
CREATE POLICY "audit_logs_tenant_isolation" ON "audit_logs"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));

ALTER TABLE "job_idempotencies" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "job_idempotencies" FORCE ROW LEVEL SECURITY;
CREATE POLICY "job_idempotencies_tenant_isolation" ON "job_idempotencies"
    USING ("tenant_id"::text = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenant_id"::text = current_setting('app.current_tenant_id', true));
