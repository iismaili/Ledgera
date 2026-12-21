import Link from 'next/link';

const ONBOARDING_STEPS = [
  {
    step: '1. Firma ve Hesap Planı Hazırlığı',
    detail:
      'Aktif tenant altında pilot firmanızı seçin, Tek Düzen Hesap Planı (TDHP) temelini ve firmanıza özel alt hesapları içe aktarın.',
  },
  {
    step: '2. Tedarikçi & Muhasebe Kurallarını Tanımlama',
    detail:
      'Sık çalıştığınız tedarikçiler için taslak kural oluşturun, Dry-Run önizlemesi ile kalıcı veri değiştirmeden test edip yayınlayın.',
  },
  {
    step: '3. Belge Yükleme ve Kuyruk Takibi',
    detail:
      'UBL-TR e-Fatura/e-Arşiv XML veya izinli/anonimleştirilmiş PDF/görsel belgeleri yükleyin; sistem önce $0 maliyetli deterministik katmanları çalıştırır.',
  },
  {
    step: '4. Yan Yana İnceleme ve Açık İnsan Onayı',
    detail:
      'Düşük güvenli alanları veya mutabakat uyarılarını kaynak belgeyle yan yana kontrol edin. Borç = Alacak eşitliği sağlanmadan ve açık onay verilmeden fiş kesinleşmez.',
  },
  {
    step: '5. Güvenli Dışa Aktarma ve İçe Aktarma Doğrulaması',
    detail:
      'Yalnızca onaylı fişleri Ledgera Standart Excel/CSV v1 (veya resmî şablonu doğrulanmış hedef program profili) ile dışa aktarın; manifest toplamlarını hedef programda teyit edin.',
  },
] as const;

const ROLE_GUIDES = [
  {
    role: 'Tenant Yöneticisi',
    scope: 'Üyelik, MFA zorunluluğu, AI/OCR kota limitleri, KVKK talepleri ve pilot onay kapısı.',
  },
  {
    role: 'SMMM / Onaylayıcı',
    scope: 'Hesap planı/kural yayınlama, eşik üstü yevmiye fişi onayı, dışa aktarma ve geri alma.',
  },
  {
    role: 'Muhasebe Personeli',
    scope: 'Belge inceleme, alan düzeltme, taslak kural önerisi ve tanımlı tutar eşiği içi onay.',
  },
  {
    role: 'Belge Yükleyici / Görüntüleyici',
    scope: 'Yalnızca yetkili firmaya belge yükleme veya salt okunur denetim görüntüleme.',
  },
] as const;

export default function HelpCenterPage() {
  return (
    <section className="page-section" aria-labelledby="help-center-title">
      <header className="page-header">
        <div>
          <h1 id="help-center-title">Yardım Merkezi, Onboarding ve Pilot Destek</h1>
          <p className="muted">
            Ledgera pilot kullanıcıları için adım adım başlangıç rehberi, rol bazlı kullanım özeti,
            hedef program uyumluluk notları ve güvenli destek kanalları.
          </p>
        </div>
      </header>

      <article className="card" aria-label="5 adımda hızlı başlangıç">
        <h2>5 Adımda Pilot Onboarding Kontrol Listesi</h2>
        <ol>
          {ONBOARDING_STEPS.map((item) => (
            <li key={item.step}>
              <strong>{item.step}:</strong> {item.detail}
            </li>
          ))}
        </ol>
        <p>
          Hızlı geçiş: <Link href="/documents">Belge Yükleme &amp; Kuyruk</Link> ·{' '}
          <Link href="/review">Belge İnceleme &amp; Onay</Link> ·{' '}
          <Link href="/rules-export">Kurallar &amp; Dışa Aktarma</Link>
        </p>
      </article>

      <article className="card" aria-label="Rol bazlı eğitim rehberi">
        <h2>Rol Bazlı Yetki ve Eğitim Özeti</h2>
        <ul>
          {ROLE_GUIDES.map((item) => (
            <li key={item.role}>
              <strong>{item.role}:</strong> {item.scope}
            </li>
          ))}
        </ul>
      </article>

      <article className="card" aria-label="Pilot destek kanalı ve SLA">
        <h2>Pilot Destek Kanalı, SLA ve Geri Bildirim</h2>
        <ul>
          <li>
            <strong>Birincil Pilot Destek:</strong> <code>pilot-destek@ledgera.example</code> (Hafta
            içi 09:00–18:00 TR; kritik finansal/güvenlik olaylarında 7/24 acil eskalasyon).
          </li>
          <li>
            <strong>Hedef İlk Yanıt Süreleri (Pilot SLA):</strong> Kritik/Sıfır Tolerans{' '}
            <strong>&le; 30 dk</strong> · Yüksek (iş akışı engeli) <strong>&le; 2 saat</strong> ·
            Normal soru/iyileştirme <strong>&le; 1 iş günü</strong>.
          </li>
          <li>
            <strong>Güvenlik / Veri İhlali Bildirimi:</strong>{' '}
            <Link href="/security-policy">Güvenlik Bildirim Politikası</Link> ·{' '}
            <code>security@ledgera.example</code>.
          </li>
          <li>
            <strong>KVKK Uyarısı:</strong> E-posta veya destek taleplerine ham fatura PDF&apos;i,
            gerçek TCKN/VKN, IBAN veya oturum çerezi eklemeyin; yalnızca <code>correlationId</code>{' '}
            ve belge/taslak ID bilgisini paylaşın.
          </li>
        </ul>
      </article>

      <article className="card" aria-label="Hedef program uyumluluk notları">
        <h2>Hedef Muhasebe Programı ve Dışa Aktarma Notları</h2>
        <p>
          Pilot başlangıcında tüm onaylı yevmiye fişleri vendor-bağımsız{' '}
          <strong>Ledgera Standart Excel/CSV v1</strong> profili ile formül enjeksiyonuna karşı
          korumalı ve SHA-256 manifestli olarak üretilir. Zirve, Logo ve Luca özel profilleri
          (ADR-0001 / ADR-0015 gereği) resmî şablon ve test firması içe aktarma doğrulaması
          tamamlanmadan kilitli tutulur.
        </p>
        <p>
          İrsaliyeler (e-İrsaliye / kâğıt irsaliye) MVP kapsamında yalnızca sınıflandırılır; tek
          başına yevmiye fişi üretmez ve dışa aktarma paketine girmez.
        </p>
        <p>
          <Link href="/status">Sistem Durumu</Link> · <Link href="/legal">Hukuki &amp; KVKK</Link>
        </p>
      </article>
    </section>
  );
}
