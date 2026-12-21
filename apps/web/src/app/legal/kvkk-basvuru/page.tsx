import Link from 'next/link';

export default function KvkkBasvuruPage() {
  return (
    <section className="page-section" aria-labelledby="dsr-title">
      <header className="page-header">
        <div>
          <h1 id="dsr-title">KVKK m.11 İlgili Kişi Başvuru Kanalı</h1>
          <p className="muted">
            Erişim, düzeltme, silme/yok etme ve işleme kısıtı taleplerinin alınması ve 30 günlük
            yasal SLA içinde sonuçlandırılması süreci.
          </p>
        </div>
      </header>

      <article className="card">
        <h2>Başvuru Kanalları</h2>
        <ul>
          <li>
            <strong>Kayıtlı Kullanıcılar / Tenant Yöneticileri:</strong> Step-up MFA korumalı KVKK
            DSR API akışı (<code>POST /api/v1/kvkk/dsr-requests</code>) üzerinden erişim, düzeltme,
            silme veya işleme kısıtı talebi açabilir.
          </li>
          <li>
            <strong>E-posta / Yazılı Başvuru:</strong> Veri Sorumlusuna Başvuru Usul ve Esasları
            Hakkında Tebliğ uyarınca kimlik doğrulamalı yazılı başvurular{' '}
            <strong>kvkk@ledgera.example</strong> (canlı yayında KEP adresi ile birlikte) üzerinden
            alınır.
          </li>
        </ul>
        <h2>Değerlendirme ve Yasal Saklama Dengesi</h2>
        <p>
          Başvurular kimlik doğrulamasının ardından en geç <strong>30 gün</strong> içinde ücretsiz
          sonuçlandırılır (20. günde dahili SLA alarmı üretilir). Mali belge verileri için başvuru
          ilgili Veri Sorumlusuna (mükellef/SMMM) en geç 3 iş günü içinde iletilir. VUK/TTK yasal
          saklama kilidi (<code>legal_hold</code>) bulunan kayıtlar yasal gerekçe kaydıyla korunur.
        </p>
        <p>
          <Link href="/legal/kvkk-aydinlatma">KVKK Aydınlatma Metni</Link> ·{' '}
          <Link href="/legal">Tüm Hukuki Metinler</Link>
        </p>
      </article>
    </section>
  );
}
