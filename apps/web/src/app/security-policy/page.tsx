import Link from 'next/link';

export default function SecurityPolicyPage() {
  return (
    <section className="page-section" aria-labelledby="sec-policy-title">
      <header className="page-header">
        <div>
          <h1 id="sec-policy-title">Güvenlik ve Sorumlu Açık Bildirim Politikası</h1>
          <p className="muted">
            RFC 9116 uyumlu <code>/.well-known/security.txt</code> ile eşleşen güvenlik iletişim ve
            zafiyet bildirim politikası.
          </p>
        </div>
      </header>

      <article className="card">
        <h2>Güvenlik Bildirim Kanalı</h2>
        <p>
          Güvenlik açığı veya tenant izolasyonu şüphesi tespit ettiğinizde lütfen{' '}
          <strong>security@ledgera.example</strong> adresine şifreli/kısa özet ile bildirim yapın.
          Bildirimlerde gerçek müşteri verisi, parola, oturum çerezi veya finansal belge gövdesi
          paylaşmayın; yalnızca sentetik yeniden üretim adımları gönderin.
        </p>
      </article>

      <article className="card">
        <h2>Yanıt Süreleri ve Kapsam</h2>
        <ul>
          <li>İlk teyit: en geç 24 saat içinde (SEV-1 kritik bulgularda &le; 15 dakika triage).</li>
          <li>
            Kapsam içi: kimlik doğrulama/oturum, tenant izolasyonu (IDOR/BOLA), belge yükleme/XML
            ayrıştırıcı güvenliği, CSV/Excel formül enjeksiyonu ve yetkilendirme açıkları.
          </li>
          <li>
            Kapsam dışı: gerçek müşteri verilerine erişim denemeleri, servis dışı bırakma (DoS/DDoS)
            veya sosyal mühendislik testleri.
          </li>
        </ul>
        <p>
          <Link href="/status">Sistem Durumu</Link> · <Link href="/legal">Hukuki &amp; KVKK</Link>
        </p>
      </article>
    </section>
  );
}
