import Link from 'next/link';

export default function CerezPolitikasiPage() {
  return (
    <section className="page-section" aria-labelledby="cookie-title">
      <header className="page-header">
        <div>
          <h1 id="cookie-title">Çerez Bilgilendirmesi (Taslak — Uzman Onayına Tabi)</h1>
          <p className="muted">
            Yalnızca kesinlikle zorunlu güvenlik ve oturum çerezleri kullanılır.
          </p>
        </div>
      </header>

      <article className="card">
        <h2>Kullanılan Çerezler</h2>
        <ul>
          <li>
            <strong>__Host-ledgera_sid (Zorunlu Oturum Çerezi):</strong> <code>HttpOnly</code>,{' '}
            <code>Secure</code>, <code>SameSite=Lax</code> özellikleriyle sunucu taraflı kimlik
            doğrulama oturumunu sürdürür.
          </li>
          <li>
            <strong>CSRF Koruma Belirteci:</strong> Durum değiştiren API isteklerinde siteler arası
            istek sahteciliğini engellemek için kullanılır.
          </li>
        </ul>
        <p>Ledgera üçüncü taraf reklam, profilleme veya çapraz site izleme çerezi kullanmaz.</p>
        <p>
          <Link href="/legal/gizlilik">Gizlilik Politikası</Link> ·{' '}
          <Link href="/legal">Tüm Hukuki Metinler</Link>
        </p>
      </article>
    </section>
  );
}
