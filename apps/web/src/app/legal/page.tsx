import Link from 'next/link';

const LEGAL_PAGES = [
  {
    href: '/legal/kvkk-aydinlatma',
    title: 'KVKK Aydınlatma Metni',
    desc: '6698 sayılı KVKK m.10 kapsamında işlenen veriler, amaçlar, veri yerleşimi ve saklama süreleri.',
  },
  {
    href: '/legal/gizlilik',
    title: 'Gizlilik Politikası',
    desc: 'Çok kiracılı veri izolasyonu, şifreleme, alt işleyenler ve güvenlik önlemleri.',
  },
  {
    href: '/legal/kullanim-sartlari',
    title: 'Kullanım Şartları',
    desc: 'İnsan onayı zorunluluğu, mali müşavir sorumluluğu ve yasal e-Arşiv saklama sınırı.',
  },
  {
    href: '/legal/cerez-politikasi',
    title: 'Çerez Bilgilendirmesi',
    desc: 'Yalnızca zorunlu oturum/CSRF çerezleri; üçüncü taraf reklam veya takip çerezi kullanılmaz.',
  },
  {
    href: '/legal/kvkk-basvuru',
    title: 'KVKK m.11 İlgili Kişi Başvuru Kanalı',
    desc: 'Erişim, düzeltme, silme, itiraz başvurusu ve 30 günlük yasal yanıt prosedürü.',
  },
] as const;

export default function LegalIndexPage() {
  return (
    <section className="page-section" aria-labelledby="legal-index-title">
      <header className="page-header">
        <div>
          <h1 id="legal-index-title">Hukuki Metinler ve KVKK Merkezi</h1>
          <p className="muted">
            Bu metinler teknik tasarıma uygun <strong>uzman incelemesine hazır taslak</strong>{' '}
            niteliğindedir; canlı müşteri kabulünden önce hukuk/KVKK uzmanı onayı ile
            kesinleştirilir.
          </p>
        </div>
      </header>

      <article className="card">
        <h2>Yayınlanan Hukuki Sayfalar</h2>
        <ul>
          {LEGAL_PAGES.map((page) => (
            <li key={page.href}>
              <Link href={page.href}>
                <strong>{page.title}</strong>
              </Link>{' '}
              — {page.desc}
            </li>
          ))}
        </ul>
      </article>
    </section>
  );
}
