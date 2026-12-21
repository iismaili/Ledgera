import Link from 'next/link';

export default function KvkkAydinlatmaPage() {
  return (
    <section className="page-section" aria-labelledby="kvkk-title">
      <header className="page-header">
        <div>
          <h1 id="kvkk-title">KVKK Aydınlatma Metni (Taslak — Uzman Onayına Tabi)</h1>
          <p className="muted">
            6698 sayılı Kişisel Verilerin Korunması Kanunu m.10 bilgilendirmesi.
          </p>
        </div>
      </header>

      <article className="card">
        <h2>1. Veri Sorumlusu ve Veri İşleyen Rolleri</h2>
        <p>
          Platform kullanıcı hesapları ve işlem güvenliği kayıtları bakımından Ledgera veri
          sorumlusudur. SMMM ofisleri ve KOBİ mükelleflerin sisteme yüklediği mali belgelerdeki
          gerçek kişi verileri (ör. şahıs şirketi TCKN, ad-soyad, IBAN) bakımından ilgili mükellef /
          SMMM ofisi veri sorumlusu, Ledgera ise Veri İşleme Sözleşmesi (DPA) kapsamında veri
          işleyendir.
        </p>
        <h2>2. İşlenen Kişisel Veri Kategorileri ve Amaçları</h2>
        <ul>
          <li>
            Kimlik ve iletişim verileri: hesap oluşturma, kimlik doğrulama ve rol bazlı
            yetkilendirme.
          </li>
          <li>
            İşlem güvenliği verileri: oturum güvenliği, denetim izi (audit log) ve yetkisiz erişim
            önleme.
          </li>
          <li>
            Mali belge verileri: yalnızca yetkili kullanıcının talimatıyla taslak yevmiye üretimi ve
            dışa aktarım.
          </li>
        </ul>
        <h2>3. Veri Yerleşimi ve Yurt Dışı Aktarım</h2>
        <p>
          Birincil barındırma, veritabanı, nesne depolama ve yedeklemeler Türkiye (tr-istanbul)
          bölgesinde tutulur. MVP-0 (UBL-TR XML) kapsamında harici AI/OCR kapalıdır ve yurt dışına
          veri aktarımı yapılmaz. İleride harici OCR/AI etkinleştirilmesi ancak KVKK m.9 güvencesi,
          zero-training taahhüdü ve tenant onayı ile mümkündür.
        </p>
        <h2>4. Saklama ve İmha</h2>
        <p>
          Karantina dosyaları en geç 14 gün, geçici dışa aktarma dosyaları varsayılan 90 gün sonunda
          otomatik silinir. VUK (5 yıl) ve TTK (10 yıl) yasal saklama kilidi (
          <code>legal_hold</code>) bulunan kayıtlarda yasal yükümlülük önceliklidir.
        </p>
        <p>
          <Link href="/legal/kvkk-basvuru">KVKK m.11 Başvuru Kanalı</Link> ·{' '}
          <Link href="/legal">Tüm Hukuki Metinler</Link>
        </p>
      </article>
    </section>
  );
}
