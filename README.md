# Ledgera

Çok kiracılı (multi-tenant) akıllı muhasebe ve belge işleme otomasyonu platformu.

## Mimari Genel Bakış

Monorepo yapısı (`pnpm` workspaces + Python worker):

- `apps/web` — Next.js (App Router, TypeScript), istek başı nonce tabanlı CSP & güvenlik başlıkları
- `apps/api` — NestJS + Prisma (PostgreSQL Row-Level Security) + OpenAPI (`/api/v1`)
- `apps/worker` — Python 3 + Celery/RabbitMQ asenkron belge işleme worker'ı
- `packages/money` — `decimal.js` tabanlı tek para aritmetiği dönüşüm sınırı (`ROUND_HALF_UP`, `NUMERIC`)
- `packages/config` — `zod` tabanlı ortam değişkeni doğrulama şemaları (`development` / `test` / `staging` / `production`)
- `packages/contracts` — API hata, sayfalama, sürümleme, `X-Correlation-Id` ve asenkron kuyruk zarfı sözleşmeleri
- `packages/logger` — Allowlist yapısal JSON logger ve PII/secret redaction katmanı
- `fixtures/synthetic` — Yalnızca `%100` sentetik test belgeleri ve SHA-256 doğrulama manifesti
- `infra` — Yerel PostgreSQL test DB ve MinIO private bucket hazırlık betikleri
- `tools` — Sentetik fixture üreticisi, Next.js bundle bütçesi ve API gecikme smoke testi

## Temel İlkeler

- **Çok kiracılı izolasyon:** Tenant bağlamı yalnızca sunucu tarafında çözülür; PostgreSQL RLS + uygulama kapsamı birlikte uygulanır.
- **Finansal doğruluk:** Para hesaplarında floating-point kullanılmaz (`@ledgera/money`, Python `decimal`, PostgreSQL `NUMERIC`). Borç = alacak ve vergi mutabakatı deterministik kodla doğrulanır.
- **İnsan onayı kapısı:** Belge çıkarımı yalnızca taslak üretir; açık insan onayı olmadan kesinleştirme veya dışa aktarım yapılmaz.
- **Güvenlik ve veri yerleşimi:** Depoda yalnızca sentetik test belgeleri bulunur; `.env` ve gerçek müşteri belgeleri yasaktır. Üretim veri yerleşimi Türkiye (`tr-*`) bölgesidir.

## Hızlı Başlangıç

### Gereksinimler
- Node.js `20.20.2` (`.nvmrc`) ve `pnpm` `12.16.1`
- Python `3.11+`
- Docker & Docker Compose v2+

### Kurulum ve Doğrulama

```bash
# 1. Yerel ortam değişkenlerini oluşturun (.env dosyasını asla commit etmeyin)
cp .env.example .env

# 2. Yerel altyapıyı başlatın (PostgreSQL, Redis, RabbitMQ, Private MinIO)
docker compose up -d

# 3. Node/TS bağımlılıklarını lockfile ile ve script çalıştırmadan kurun
pnpm install --frozen-lockfile --ignore-scripts

# 4. Prisma istemcisini üretin, migration ve sentetik seed uygulayın
pnpm db:generate
pnpm db:migrate:deploy
pnpm db:seed

# 5. Doğrulama ve testleri çalıştırın
pnpm lint
pnpm format:check
pnpm typecheck
pnpm test
pnpm openapi:check
pnpm build
pnpm budget:check
pnpm smoke:latency

# 6. Python worker testlerini ve sentetik fixture doğrulamasını çalıştırın
PYTHONPATH=apps/worker/src python3 -m unittest discover -s apps/worker/tests -v
python3 -I tools/generate_synthetic_fixtures.py --check
```

## Sağlık ve Sözleşme Uçları

- API Liveness: `GET /api/v1/health/live`
- API Readiness: `GET /api/v1/health/ready`
- API OpenAPI (development): `GET /api/v1/docs` (şema dosyası: `apps/api/openapi.json`)
- Web Health: `GET /api/health`
