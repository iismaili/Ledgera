-- Ledgera FAZ-12: PostgreSQL Sorgu Planı (EXPLAIN ANALYZE, BUFFERS) Doğrulama Seti
-- Kullanım: psql "$TEST_DATABASE_URL" -f infra/postgres/explain-check.sql
-- Hedef: Tüm tenant+firma liste ve cursor pagination sorgularında Index Scan / Index Only Scan görmek;
--         büyük tablolarda Seq Scan veya yüksek bellekli Sort oluşmamalıdır.

BEGIN;

-- RLS bağlamı (sentetik örnek UUID)
SELECT set_config('app.current_tenant_id', '11111111-1111-4111-8111-111111111111', true);

-- 1. Belge listesi: tenant + company + status + keyset cursor pagination
EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
SELECT id, status, document_type, original_file_name_safe, created_at
FROM documents
WHERE tenant_id = '11111111-1111-4111-8111-111111111111'
  AND company_id = '22222222-2222-4222-8222-222222222222'
  AND status = 'READY_FOR_PROCESSING'
  AND deleted_at IS NULL
  AND (created_at, id) < ('2026-12-21T23:59:59.000Z'::timestamptz, 'ffffffff-ffff-4fff-8fff-ffffffffffff'::uuid)
ORDER BY created_at DESC, id DESC
LIMIT 21;

-- 2. Yevmiye taslak listesi: tenant + company + status + keyset cursor pagination
EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
SELECT id, status, document_number, issue_date, total_debit, total_credit, created_at
FROM journal_drafts
WHERE tenant_id = '11111111-1111-4111-8111-111111111111'
  AND company_id = '22222222-2222-4222-8222-222222222222'
  AND status = 'APPROVED'
  AND is_latest_revision = true
ORDER BY created_at DESC, id DESC
LIMIT 21;

-- 3. Dönemsel yevmiye taslak filtresi: issue_date aralığı + durum
EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
SELECT id, document_number, issue_date, total_debit, total_credit
FROM journal_drafts
WHERE tenant_id = '11111111-1111-4111-8111-111111111111'
  AND company_id = '22222222-2222-4222-8222-222222222222'
  AND is_latest_revision = true
  AND issue_date BETWEEN '2026-12-01' AND '2026-12-31'
  AND status IN ('APPROVED', 'EXPORTED')
ORDER BY issue_date DESC
LIMIT 50;

-- 4. Export geçmişi listesi: tenant + company + status + created_at DESC
EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
SELECT id, profile_code, status, row_count, total_debit, created_at
FROM export_jobs
WHERE tenant_id = '11111111-1111-4111-8111-111111111111'
  AND company_id = '22222222-2222-4222-8222-222222222222'
  AND status = 'COMPLETED'
ORDER BY created_at DESC, id DESC
LIMIT 21;

-- 5. Kuyruk lag ve durum takibi: processing_job_runs
EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
SELECT id, queue_name, status, attempt_count, created_at
FROM processing_job_runs
WHERE tenant_id = '11111111-1111-4111-8111-111111111111'
  AND company_id = '22222222-2222-4222-8222-222222222222'
  AND status IN ('QUEUED', 'RETRY_SCHEDULED')
ORDER BY created_at DESC
LIMIT 50;

-- 6. AI/OCR kademe dağılımı ve maliyet raporu: document_extractions
EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
SELECT selected_tier, COUNT(*) AS doc_count, SUM(estimated_cost_usd) AS total_cost_usd
FROM document_extractions
WHERE tenant_id = '11111111-1111-4111-8111-111111111111'
  AND company_id = '22222222-2222-4222-8222-222222222222'
  AND created_at >= '2026-12-01T00:00:00Z'::timestamptz
GROUP BY selected_tier;

ROLLBACK;
