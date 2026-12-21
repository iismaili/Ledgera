-- Ledgera FAZ-12: Performans, Bileşik İndeksler ve Keyset Cursor Pagination İyileştirmeleri
-- Not: Üretim veritabanında büyük tablolarda bakım penceresi dışında CONCURRENTLY seçeneği ile uygulanabilir.

-- 1) documents: tenant + company + status + created_at DESC + id DESC (liste + filtre + cursor pagination)
CREATE INDEX IF NOT EXISTS "documents_tenant_company_status_created_id_idx"
    ON "documents"("tenant_id", "company_id", "status", "created_at" DESC, "id" DESC);

-- Aktif (silinmemiş) belgeler için daraltılmış kısmi indeks (N+1/Seq Scan önleme)
CREATE INDEX IF NOT EXISTS "documents_tenant_company_active_created_id_idx"
    ON "documents"("tenant_id", "company_id", "created_at" DESC, "id" DESC)
    WHERE "deleted_at" IS NULL;

CREATE INDEX IF NOT EXISTS "documents_tenant_company_type_created_idx"
    ON "documents"("tenant_id", "company_id", "document_type", "created_at" DESC);

-- 2) journal_drafts: tenant + company + status + created_at DESC + id DESC
CREATE INDEX IF NOT EXISTS "journal_drafts_tenant_company_status_created_id_idx"
    ON "journal_drafts"("tenant_id", "company_id", "status", "created_at" DESC, "id" DESC);

CREATE INDEX IF NOT EXISTS "journal_drafts_tenant_company_created_id_idx"
    ON "journal_drafts"("tenant_id", "company_id", "created_at" DESC, "id" DESC);

-- Tarih aralığı + durum filtresi (ay sonu beyanname dönem sorguları)
CREATE INDEX IF NOT EXISTS "journal_drafts_tenant_company_issue_date_status_idx"
    ON "journal_drafts"("tenant_id", "company_id", "issue_date" DESC, "status")
    WHERE "is_latest_revision" = true;

-- 3) export_jobs: cursor pagination için tenant + company + created_at DESC + id DESC
CREATE INDEX IF NOT EXISTS "export_jobs_tenant_company_created_id_idx"
    ON "export_jobs"("tenant_id", "company_id", "created_at" DESC, "id" DESC);

-- 4) processing_job_runs: kuyruk izleme, retry ve queue lag sorguları
CREATE INDEX IF NOT EXISTS "processing_job_runs_tenant_company_status_created_idx"
    ON "processing_job_runs"("tenant_id", "company_id", "status", "created_at" DESC);

-- 5) document_extractions: kademe dağılımı ve maliyet/süre raporlama sorguları
CREATE INDEX IF NOT EXISTS "document_extractions_tenant_company_tier_created_idx"
    ON "document_extractions"("tenant_id", "company_id", "selected_tier", "created_at" DESC);

-- 6) audit_logs: firma bazlı denetim izi keyset pagination
CREATE INDEX IF NOT EXISTS "audit_logs_tenant_company_created_id_idx"
    ON "audit_logs"("tenant_id", "company_id", "created_at" DESC, "id" DESC);
