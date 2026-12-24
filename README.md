# Ledgera

> **Çok kiracılı (multi-tenant), güvenlik öncelikli ve deterministik akıllı muhasebe & belge işleme otomasyonu platformu**

[![Node.js](https://img.shields.io/badge/Node.js-20.20.2-339933?logo=nodedotjs&logoColor=white)](.nvmrc)
[![pnpm](https://img.shields.io/badge/pnpm-12.16.1-F69220?logo=pnpm&logoColor=white)](package.json)
[![Python](https://img.shields.io/badge/Python-3.11%2B-3776AB?logo=python&logoColor=white)](apps/worker/pyproject.toml)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](tsconfig.base.json)
[![NestJS](https://img.shields.io/badge/API-NestJS%2012-E0234E?logo=nestjs&logoColor=white)](apps/api/package.json)
[![Next.js](https://img.shields.io/badge/Web-Next.js%2015-000000?logo=nextdotjs&logoColor=white)](apps/web/package.json)
[![Security](https://img.shields.io/badge/Security-OWASP%20ASVS%20%26%20RLS-1D4ED8)](FAZLAR/FAZ-13-TEST-GUVENLIK-SERTLESTIRME/OWASP-ASVS-API-KANIT-MATRISI.md)

**Ledgera**, SMMM ofisleri ve işletmeler için finansal belgeleri (UBL-TR 1.2 XML, dijital/taranmış PDF ve fiş görselleri) güvenli biçimde alan; kademeli ve maliyet kontrollü çıkarım hattıyla ayrıştıran; deterministik finansal mutabakattan geçiren; Türkiye Tek Düzen Hesap Planı (TDHP) ve sürümlü muhasebe kural motoruyla dengeli yevmiye fişi taslağı üreten; **zorunlu insan incelemesi ve açık onayının** ardından hedef muhasebe programlarına güvenli Excel/CSV dışa aktarımı sağlayan uçtan uca bir SaaS platformudur.

---

## İçindekiler

- [Öne Çıkan Özellikler ve Değişmez İlkeler](#öne-çıkan-özellikler-ve-değişmez-ilkeler)
- [Sistem Akışı ve Mimari](#sistem-akışı-ve-mimari)
- [Monorepo ve Depo Yapısı](#monorepo-ve-depo-yapısı)
- [Kademeli Belge Çıkarımı ve AI Maliyet Kontrolü](#kademeli-belge-çıkarımı-ve-ai-maliyet-kontrolü)
- [Faz Tamamlanma Durumu (FAZ-00 → FAZ-15)](#faz-tamamlanma-durumu-faz-00--faz-15)
- [Hızlı Başlangıç](#hızlı-başlangıç)
- [Test, Güvenlik ve Operasyon Doğrulamaları](#test-güvenlik-ve-operasyon-doğrulamaları)
- [API, Arayüz ve Sağlık Uçları](#api-arayüz-ve-sağlık-uçları)
- [Mimari Karar Kayıtları (ADR) ve Dokümantasyon](#mimari-karar-kayıtları-adr-ve-dokümantasyon)

---

## Öne Çıkan Özellikler ve Değişmez İlkeler

| Alan | Uygulanan İlke ve Mekanizma |
|---|---|
| **5 Katmanlı Tenant İzolasyonu** | Tenant ve firma (mükellef) bağlamı yalnızca sunucu tarafında oturum/üyelikten çözülür. API yetki katmanı, PostgreSQL **Row-Level Security (RLS)**, tenant kapsamlı Redis önbellek anahtarları, kuyruk zarfları ve private object storage önekleri birlikte çalışır. |
| **Sıfır Floating-Point Para Aritmetiği** | Parasal hesaplamalarda `float`/`number` kullanılmaz. TypeScript tarafında `@ledgera/money` (`decimal.js`, `ROUND_HALF_UP`), Python worker'da `decimal.Decimal` ve PostgreSQL'de `NUMERIC` kullanılır. Borç = alacak dengesi ve KDV/toplam mutabakatı deterministik kodla doğrulanır. |
| **Zorunlu İnsan Onayı Kapısı** | AI/OCR yalnızca taslak üretir; kesin muhasebe kararı vermez. Sunucu tarafında kilitli onay kapısı, optimistic locking, toplu onay sınırları ve dışa aktarma sonrası sürümleme uygulanır. Onaylanmamış kayıt kesinleştirilemez ve dışa aktarılamaz. |
| **Güvenli Belge Alımı ve Ayrıştırma** | Doğrudan presigned/multipart yükleme, uzantı + MIME + magic-byte doğrulaması, boyut/sayfa limitleri, karantina akışı, izole malware taraması ve XXE korumalı XML ayrıştırma uygulanır. |
| **Güvenli Dışa Aktarım (Export)** | Vendor-bağımsız **Ledgera Standart Excel/CSV v1** adaptörleri hazırdır; tüm hücrelerde CSV/Excel formül enjeksiyonu kaçışı, metin alanlarda baş sıfır koruması, SHA-256 manifest ve kısa ömürlü imzalı indirme uygulanır. Resmî şablon doğrulanmadan hedef program (Zirve/Logo/Luca) adaptörleri fail-closed kilitlidir (`ADR-0001`, `ADR-0015`). |
| **Web, Kimlik ve KVKK Sertleştirmesi** | `__Host-` sunucu taraflı oturum çerezi, CSRF koruması, RBAC, MFA/step-up, istek başı nonce tabanlı CSP, HSTS, allowlist JSON loglama + PII/secret redaction, CycloneDX SBOM ve Türkiye (`tr-*`) veri yerleşimi tasarlanmıştır. |

---

## Sistem Akışı ve Mimari

```mermaid
flowchart LR
    A["1. Güvenli Yükleme<br/>Presigned / Multipart<br/>Karantina & Tarama"] --> B["2. Kademeli Çıkarım<br/>Tier 0 Önbellek → Tier 1 XML<br/>Tier 2 PDF → Tier 3 OCR → Tier 4 LLM"]
    B --> C["3. Deterministik Doğrulama<br/>GİB UBL-TR 1.2, VKN/TCKN<br/>KDV & Toplam Mutabakatı"]
    C --> D["4. Hesap Planı & Kural Motoru<br/>TDHP Ayrımı, Cari/Stok<br/>Sürümlü Deterministik Kurallar"]
    D --> E["5. Yevmiye Taslağı & Onay<br/>Borç = Alacak Kontrolü<br/>İnsan İncelemesi (HITL)"]
    E --> F["6. Güvenli Dışa Aktarım<br/>Formül Kaçışlı Excel/CSV<br/>Manifest, İmzalı İndirme & Audit"]
```

### Teknoloji Yığını

- **Frontend (`apps/web`):** Next.js 15 (App Router), React 19, TypeScript, nonce tabanlı CSP middleware, WCAG 2.2 AA erişilebilirlik ve route bazlı JS bundle bütçesi
- **Backend API (`apps/api`):** NestJS 12, Prisma 6, PostgreSQL (RLS + keyset pagination + bileşik indeksler), OpenAPI 3 (`/api/v1`), Redis (tenant kapsamlı önbellek & rate-limit)
- **Asenkron Worker (`apps/worker`):** Python 3.11+, Celery 5.4, Pydantic 2, RabbitMQ (idempotency, sınırlı retry, backoff, DLQ ve adil tenant zamanlama)
- **Depolama & Altyapı (`infra/`):** S3 uyumlu private object storage (MinIO / TR bulut), Terraform (KMS, WAF/TLS, DR depolama), Kubernetes (Canary deployment, NetworkPolicy, Ingress, Retention/Backup CronJob), OpenTelemetry, Prometheus & Alertmanager

---

## Monorepo ve Depo Yapısı

```text
.
├── apps/
│   ├── web/            # Next.js 15 arayüz (/documents, /review, /rules-export, /help, /status, /legal)
│   ├── api/            # NestJS 12 REST API (auth, audit, documents, extraction, validation,
│   │                   #   accounting-rules, journal-drafts, exports, operations, pilot, health)
│   └── worker/         # Python 3 Celery worker (ingestion, extraction, validation, decimal money)
├── packages/
│   ├── money/          # decimal.js tabanlı tek para aritmetiği dönüşüm sınırı (ROUND_HALF_UP)
│   ├── config/         # zod tabanlı ortam değişkeni doğrulama şemaları (dev/test/staging/prod)
│   ├── contracts/      # API hata, sayfalama, sürümleme, X-Correlation-Id ve kuyruk zarfı sözleşmeleri
│   └── logger/         # Allowlist yapısal JSON logger ve PII/secret redaction katmanı
├── infra/
│   ├── terraform/      # KMS/Secrets, Network/WAF/TLS ve şifreli DR depolama IaC tanımları
│   ├── k8s/            # Namespace, NetworkPolicy, Canary Deployment, Ingress ve Backup/Retention CronJob
│   ├── observability/  # OpenTelemetry Collector, Prometheus SLO alarmları ve Alertmanager kuralları
│   ├── backup/         # Şifreli PostgreSQL yedekleme ve geri yükleme doğrulama betikleri
│   ├── postgres/       # Yerel/test PostgreSQL ve RLS hazırlık betikleri
│   └── minio/          # Private bucket oluşturma betikleri
├── fixtures/           # %100 sentetik test belgeleri, değerlendirme kümesi ve SHA-256 manifestleri
├── tools/              # Bundle bütçesi, gecikme smoke, güvenlik başlıkları, SBOM/lisans,
│                       #   yük/worker benchmark, GİB UBL-TR doğrulama, DR tatbikatı ve pilot raporu
├── docs/               # Sentetik çıkarım değerlendirme raporu ve CycloneDX 1.5 SBOM dosyaları
├── FAZLAR/             # FAZ-00..FAZ-15 tasarım, uygulama, güvenlik, operasyon ve pilot dokümanları
├── KARARLAR/           # ADR-0001..ADR-0019 mimari karar kayıtları
└── KONTROL_LISTELERI/  # Güvenlik yayın kapısı (SECURITY_RELEASE_GATE) ve Go-Live listesi
```

---

## Kademeli Belge Çıkarımı ve AI Maliyet Kontrolü

Ücretli AI/OCR çağrıları kademeli, tavanlı, önbellekli ve tenant kotalıdır; testlerde gerçek ücretli API çağrılmaz.

| Kademe | Yöntem | Harici AI Maliyeti | Kapsam |
|---:|---|---|---|
| **Kademe 0** | Hash tabanlı sonuç önbelleği | `$0` | Aynı belge/sürüm tekrar işlendiğinde |
| **Kademe 1** | Deterministik UBL-TR 1.2 XML ayrıştırıcı | `$0` | e-Fatura, e-Arşiv, e-İrsaliye XML |
| **Kademe 2** | PDF metin katmanı / gömülü XML | `$0` | Dijital üretilmiş fatura PDF'leri |
| **Kademe 3** | Yerel OCR (PaddleOCR) + tedarikçi profili | `$0 API` | Temiz taranmış fatura ve fişler |
| **Kademe 4** | Tavanlı & kotalı ücretli OCR/LLM | Kontrollü | Yalnızca güven eşiği (`< 0.85`) altında kalan alanlar |

Sentetik 12 örneklik karma değerlendirme kümesinde ([`docs/eval/2026-12-20.md`](docs/eval/2026-12-20.md)) belgelerin **%75'i Kademe 0–3 içinde `$0` harici AI maliyetiyle** çözülmüş, alan bazlı tam eşleşme ve mutabakat **%100**, belge başı ortalama sahte AI maliyeti **`$0.002627`** olarak ölçülmüştür.

---

## Faz Tamamlanma Durumu (FAZ-00 → FAZ-15)

Tüm mühendislik, güvenlik, altyapı, test ve pilot hazırlık fazları (`FAZ-00`–`FAZ-15`) kod, test, otomasyon ve dokümantasyon kanıtlarıyla teslim edilmiştir:

| Faz | Kapsam | Öne Çıkan Çıktılar |
|---|---|---|
| **FAZ-00 – FAZ-02** | Yönetişim, Muhasebe Analizi & Tehdit Modeli | Kapsam, personalar, alan sözlüğü, NFR'ler, STRIDE/DFD tehdit modeli, KVKK envanteri, OWASP ASVS matrisi |
| **FAZ-03 – FAZ-04** | Monorepo Altyapı & UX/Tasarım Sistemi | `pnpm` + Python monorepo, CI, Docker, Prisma RLS, WCAG 2.2 AA tasarım sistemi, JS bundle bütçesi |
| **FAZ-05 – FAZ-06** | Kimlik/RBAC & Güvenli Belge Alımı | `__Host-` oturum, CSRF, MFA/step-up, tenant/firma RBAC, KVKK DSR, presigned/karantina upload & tarama |
| **FAZ-07 – FAZ-08** | Kademeli Çıkarım & Finansal Mutabakat | Tier 0–4 çıkarım, devre kesici/kota, eval raporu, GİB UBL-TR 1.2 şematron, mükerrer & decimal mutabakat |
| **FAZ-09 – FAZ-10** | Hesap Planı, Kural Motoru & İnsan Onayı | TDHP/tenant ayrımı, cari/stok eşleme, sürümlü kural motoru, yevmiye taslağı, optimistic locking & HITL kapısı |
| **FAZ-11** | Dışa Aktarma ve Entegrasyon | Ledgera Standart Excel/CSV v1, formül kaçışı, SHA-256 manifest, süreli indirme, geri alma rehberi |
| **FAZ-12 – FAZ-13** | Performans, Ölçek & Güvenlik Sertleştirme | Keyset pagination, yük/worker benchmark, OWASP ASVS/API kanıt matrisi, CycloneDX SBOM, SAST/Trivy/ZAP CI |
| **FAZ-14 – FAZ-15** | Üretim Operasyonu & Pilot Hazırlığı | Terraform/K8s/OTel/Prometheus, şifreli DR tatbikatı (`122 ms`), `/help` merkezi, pilot telemetri & kabul raporu |

> **Canlı Ortam ve Ticari Onay Notu:** Depodaki tüm yazılım, altyapı şablonları ve sentetik doğrulama kapıları tamamlanmıştır. Gerçek Türkiye bulut ortamına kurulum, bağımsız pentest, hukuk/KVKK imzaları, resmî Zirve şablon temini ve 4 haftalık gerçek müşteri pilotu dış operasyon kapıları (`BLK-GOLIVE-01..05`, `BLK-PILOT-01..04`) olarak [`KONTROL_LISTELERI/GO_LIVE.md`](KONTROL_LISTELERI/GO_LIVE.md) ve [`FAZLAR/FAZ-15-PILOT-VE-ILERI-URUN/TODO.md`](FAZLAR/FAZ-15-PILOT-VE-ILERI-URUN/TODO.md) içinde şeffaf biçimde takip edilmektedir.

---

## Hızlı Başlangıç

### Doğrudan Kurulum ve Kullanım (Önerilen)

Uygulama örnek/sentetik kayıt olmadan tertemiz açılır; kendi XML (e-Fatura / e-Arşiv), PDF veya görsel faturalarınızı yükleyip hemen muhasebe kaydı oluşturabilirsiniz.

```bash
# 1. Depoyu indirin
git clone https://github.com/iismaili/Ledgera.git
cd Ledgera

# 2. Bağımlılıkları kurun (Node.js 20+ ve pnpm 10+)
pnpm install

# 3. Uygulamayı başlatın
pnpm dev
```

Tarayıcıda **`http://localhost:3000`** adresini açın.

> Üretim modunda çalıştırmak için: `pnpm build:web && pnpm start`

### Tam Backend Altyapısı (İsteğe Bağlı)

API (`apps/api`), PostgreSQL, Redis, RabbitMQ, MinIO ve Python Worker servislerini birlikte çalıştırmak isterseniz:

```bash
# 1. Yerel ortam değişkenlerini oluşturun (.env dosyasını asla commit etmeyin)
cp .env.example .env

# 2. Altyapı servislerini başlatın
docker compose up -d

# 3. Prisma istemcisini üretin ve migration uygulayın
pnpm db:generate
pnpm db:migrate:deploy

# 4. API servisini başlatın (http://localhost:4000/api/v1)
pnpm dev:api
```

---

## Test, Güvenlik ve Operasyon Doğrulamaları

Depoda **159 Node/TypeScript** ve **39 Python Worker** olmak üzere toplam **198 otomatik test** ile birlikte uçtan uca güvenlik, performans, SBOM ve DR doğrulama komutları yer alır:

```bash
# Kod kalitesi, tip güvenliği, sözleşme ve derleme
pnpm lint
pnpm format:check
pnpm typecheck
pnpm test
pnpm openapi:check
pnpm build

# Performans, güvenlik başlıkları, SBOM, DR ve pilot kabul doğrulamaları
pnpm budget:check       # Next.js route JS bütçesi kontrolü
pnpm smoke:latency      # API p95 gecikme smoke testi
pnpm security:headers   # Canlı güvenlik başlıkları, CORS, CSP & security.txt kontrolü
pnpm ops:verify         # Terraform, K8s, Dockerfile, observability ve CD hazırlık kontrolü
pnpm dr:drill           # Şifreli sentetik yedekleme/geri yükleme (DR) tatbikatı
pnpm sbom:check         # CycloneDX 1.5 SBOM ve lisans allowlist kontrolü
pnpm pilot:report       # Sentetik pilot kabul, kademe ve maliyet raporu

# Python Worker testleri, GİB UBL-TR ve sentetik fixture bütünlüğü
PYTHONPATH=apps/worker/src python3 -m unittest discover -s apps/worker/tests -v
python3 -I tools/generate_synthetic_fixtures.py --check
pnpm gib:check
pnpm check:antigravity
```

CI hattı (`.github/workflows/ci.yml`) ayrıca **Gitleaks**, **Semgrep SAST**, **Bandit**, **Trivy (IaC + Container)**, **OWASP ZAP Baseline DAST**, **pnpm audit / pip-audit** ve **Lighthouse Core Web Vitals** kapılarını çalıştırır.

---

## API, Arayüz ve Sağlık Uçları

### Web Uygulaması (`apps/web`)

| Yol | Açıklama |
|---|---|
| `/` | Genel bakış, KPI özeti ve son işlemler |
| `/documents` | Fatura yükleme (XML, PDF, JPG/PNG/WebP) ve belge listesi |
| `/review` | Belge önizleme ve çıkarılan verilerin yan yana incelenmesi |
| `/entries` | Yevmiye defteri, manuel fiş ekleme ve borç/alacak denge özeti |
| `/accounts` | Tekdüzen Hesap Planı (TDHP) yönetimi |
| `/rules-export` | Excel/CSV/JSON dışa aktarma ve VKN bazlı hesap eşleme kuralları |
| `/reports` | Hesap bazlı mizan ve KDV özeti |
| `/settings` | Şirket bilgileri, varsayılan hesaplar ve yedekleme/geri yükleme |
| `/api/health` | Web uygulama sağlık ucu |

### API Servisi (`apps/api`)

- **Liveness:** `GET /api/v1/health/live`
- **Readiness:** `GET /api/v1/health/ready`
- **OpenAPI / Swagger (dev):** `GET /api/v1/docs` (sözleşme: [`apps/api/openapi.json`](apps/api/openapi.json))

---

## Mimari Karar Kayıtları (ADR) ve Dokümantasyon

- **Ana Yol Haritası:** [`00-ANA-YOL-HARITASI.md`](00-ANA-YOL-HARITASI.md)
- **Tam Dosya ve Faz Dizini:** [`DIZIN.md`](DIZIN.md)
- **Mimari Karar Kayıtları (`ADR-0001` – `ADR-0019`):** [`KARARLAR/`](KARARLAR)
- **Güvenlik Yayın Kapısı:** [`KONTROL_LISTELERI/SECURITY_RELEASE_GATE.md`](KONTROL_LISTELERI/SECURITY_RELEASE_GATE.md)
- **Canlıya Geçiş Kontrol Listesi:** [`KONTROL_LISTELERI/GO_LIVE.md`](KONTROL_LISTELERI/GO_LIVE.md)
- **Operasyon Runbook'ları:** [`FAZLAR/FAZ-14-PRODUCTION-OPERASYON/RUNBOOKS.md`](FAZLAR/FAZ-14-PRODUCTION-OPERASYON/RUNBOOKS.md)
- **AI Maliyet ve Token Bütçesi Rehberi:** [`REHBERLER/AI-MALIYET-VE-TOKEN-BUTCESI.md`](REHBERLER/AI-MALIYET-VE-TOKEN-BUTCESI.md)
- **Web Güvenlik Sertleştirme Rehberi:** [`REHBERLER/WEB-GUVENLIK-SERTLESTIRME.md`](REHBERLER/WEB-GUVENLIK-SERTLESTIRME.md)

---

> **Veri Güvenliği Politikası:** Bu depoda yalnızca `%100` sentetik belge ve test verileri yer alır. Gerçek müşteri belgeleri, `.env` dosyaları, parolalar, API anahtarları veya kişisel/finansal veriler kesinlikle depoya alınmaz.
