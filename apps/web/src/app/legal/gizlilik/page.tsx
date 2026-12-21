import Link from 'next/link';

export default function GizlilikPolitikasiPage() {
  return (
    <section className="page-section" aria-labelledby="privacy-title">
      <header className="page-header">
        <div>
          <h1 id="privacy-title">Gizlilik Politikası (Taslak — Uzman Onayına Tabi)</h1>
          <p className="muted">
            Ledgera çok kiracılı finansal belge işleme platformu gizlilik ilkeleri.
          </p>
        </div>
      </header>

      <article className="card">
        <h2>Veri İzolasyonu ve Güvenlik Tedbirleri</h2>
        <ul>
          <li>
            Her ofis (tenant) ve firma verisi sunucu tarafında doğrulanan oturum kapsamıyla izole
            edilir.
          </li>
          <li>
            Tüm iletişim TLS 1.2+/1.3 ile, depolanan belgeler ve yedekler AES-256 / KMS ile
            şifrelenir.
          </li>
          <li>
            Sistem loglarında parola, token, TCKN/VKN, IBAN, e-posta ve belge içeriği maskelenir.
          </li>
          <li>
            Belge dosyaları herkese açık URL ile sunulmaz; yalnızca kısa ömürlü imzalı bağlantılar
            kullanılır.
          </li>
          <li>
            Gerçek müşteri belgeleri yapay zeka modeli eğitimi veya geliştirme/test ortamı için
            kullanılmaz.
          </li>
        </ul>
        <p>
          <Link href="/legal/kvkk-aydinlatma">KVKK Aydınlatma Metni</Link> ·{' '}
          <Link href="/legal/cerez-politikasi">Çerez Bilgilendirmesi</Link>
        </p>
      </article>
    </section>
  );
}
