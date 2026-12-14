import { API_PREFIX } from '@ledgera/contracts';

export default function HomePage() {
  return (
    <main>
      <span className="badge">FAZ-03 Altyapı İskeleti</span>
      <h1>Ledgera Muhasebe Otomasyonu</h1>
      <p className="muted">
        Çok kiracılı belge işleme, deterministik finansal doğrulama ve insan onaylı yevmiye fişi
        platformu.
      </p>
      <ul>
        <li>API Sözleşmesi: {API_PREFIX}</li>
        <li>Veri Yerleşimi: Türkiye (tr-istanbul)</li>
        <li>Belge Çıkarımı: Yalnızca taslak üretir; insan onayı zorunludur.</li>
      </ul>
    </main>
  );
}
