import Link from 'next/link';

export default function KullanimSartlariPage() {
  return (
    <section className="page-section" aria-labelledby="terms-title">
      <header className="page-header">
        <div>
          <h1 id="terms-title">Kullanım Şartları (Taslak — Uzman Onayına Tabi)</h1>
          <p className="muted">
            Ledgera hizmet kapsamı, insan onayı sorumluluğu ve mevzuat sınırları.
          </p>
        </div>
      </header>

      <article className="card">
        <h2>1. İnsan Onayı Kapısı ve Mali Müşavir Sorumluluğu</h2>
        <p>
          Ledgera belge ayrıştırma ve muhasebe kural motoru yalnızca{' '}
          <strong>taslak yevmiye fişi</strong> üretir. Yetkili insan (SMMM veya onaylayıcı)
          incelemesi ve açık onayı olmadan hiçbir fiş kesinleştirilmez veya dış muhasebe programına
          aktarılmaz. Vergi mevzuatı ve kesin kayıt sorumluluğu ilgili mükellef ve yetkili mali
          müşavire aittir.
        </p>
        <h2>2. Yasal Saklama Sınırı</h2>
        <p>
          Ledgera, Gelir İdaresi Başkanlığı yetkili özel entegratörü veya yasal e-Arşiv saklama
          kurumu değildir. Mükellefler VUK ve TTK kapsamındaki asıl belge saklama yükümlülüklerini
          kendi yasal arşivlerinde sürdürmekle yükümlüdür.
        </p>
        <h2>3. Adil Kullanım ve Kota</h2>
        <p>
          Sistem kararlılığı için tenant bazlı hız limiti, yükleme kotası ve harici AI/OCR günlük ve
          aylık sert bütçe tavanı uygulanır.
        </p>
        <p>
          <Link href="/legal">Tüm Hukuki Metinler</Link> · <Link href="/status">Sistem Durumu</Link>
        </p>
      </article>
    </section>
  );
}
