import Link from 'next/link';

const SERVICE_COMPONENTS = [
  {
    name: 'Web & API Ağ Geçidi (/api/v1)',
    state: 'Çalışıyor',
    detail: 'TLS 1.3, katı CORS ve CSP enforce politikaları ile korunur.',
  },
  {
    name: 'Veritabanı (PostgreSQL TR — PITR)',
    state: 'Çalışıyor',
    detail: 'Türkiye bölgesi (tr-istanbul), RPO <= 5 dk, RTO <= 60 dk.',
  },
  {
    name: 'Asenkron Belge İşleme Kuyruğu (RabbitMQ / Celery)',
    state: 'Çalışıyor',
    detail: 'Tenant adil kuyruk, sınırlı retry ve dead-letter koruması aktif.',
  },
  {
    name: 'Belge Ayrıştırma Hattı (UBL-TR XML / Yerel OCR)',
    state: 'Çalışıyor',
    detail: 'MVP-0 sıfır dış AI maliyeti; sağlayıcı kesintisinde yerel hatta otomatik düşüş.',
  },
  {
    name: 'Güvenli Depolama & Dışa Aktarma (Private S3 TR)',
    state: 'Çalışıyor',
    detail: 'SSE-KMS şifreleme, kısa ömürlü imzalı URL ve otomatik saklama/imha zamanlayıcısı.',
  },
] as const;

export default function StatusPage() {
  return (
    <section className="page-section" aria-labelledby="status-title">
      <header className="page-header">
        <div>
          <h1 id="status-title">Sistem Durumu ve Bakım Penceresi</h1>
          <p className="muted">
            Ledgera platform bileşenlerinin canlı operasyonel durumu, RPO/RTO hedefleri ve planlı
            bakım duyuruları. Canlı makine okunur özet: <code>GET /api/v1/status</code>.
          </p>
        </div>
      </header>

      <article className="card" aria-label="Genel sistem durumu">
        <h2>Genel Durum: Tüm Çekirdek Bileşenler Operasyonel</h2>
        <p>
          Veri yerleşimi: <strong>Türkiye (tr-istanbul)</strong> · API Erişilebilirlik Hedefi:{' '}
          <strong>%99,5</strong> · PostgreSQL RPO: <strong>&le; 5 dk</strong> · RTO:{' '}
          <strong>&le; 60 dk</strong>.
        </p>
      </article>

      <article className="card" aria-label="Bileşen durum listesi">
        <h2>Bileşen Durumları</h2>
        <ul>
          {SERVICE_COMPONENTS.map((comp) => (
            <li key={comp.name}>
              <strong>{comp.name}</strong> — <span>{comp.state}</span>: {comp.detail}
            </li>
          ))}
        </ul>
      </article>

      <article className="card" aria-label="Bakım penceresi ve duyuru süreci">
        <h2>Planlı Bakım Penceresi ve Duyuru Süreci</h2>
        <p>
          Planlı veritabanı veya altyapı bakımları, KDV/beyanname yoğun günleri (ayın 24–28.
          günleri) dışında, Türkiye saati ile <strong>02:00 – 05:00</strong> aralığında yapılır ve
          en az <strong>72 saat önceden</strong> durum sayfası + tenant yönetici e-postası ile
          duyurulur.
        </p>
        <p>
          Acil güvenlik yamaları ve SEV-1/SEV-2 olay güncellemeleri ilk 15–30 dakika içinde bu
          sayfadan ve kayıtlı destek kanalından paylaşılır.
        </p>
        <p>
          <Link href="/legal">Hukuki Metinler</Link> ·{' '}
          <Link href="/security-policy">Güvenlik Bildirim Politikası</Link>
        </p>
      </article>
    </section>
  );
}
