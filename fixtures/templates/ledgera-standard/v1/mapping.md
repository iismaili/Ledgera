# Ledgera Standart Yevmiye İçe/Dışa Aktarma Şablonu (`ledgera-standard-journal/v1.0.0`)

Bu şablon, `ADR-0015` kapsamında herhangi bir muhasebe programına bağımlı olmadan Microsoft Excel, LibreOffice Calc, Google Sheets ve Zirve / Logo / Luca / Mikro / Paraşüt gibi uygulamaların genel Excel/CSV içe aktarma sihirbazlarıyla kullanılmak üzere tanımlanmış resmî Ledgera v1 sözleşmesidir.

## Desteklenen Profiller

| Profil Kodu | Biçim | Kodlama | Alan Ayracı | Tarih Biçimi | Ondalık Ayracı | Kullanım |
|---|---|---|---|---|---|---|
| `LEDGERA_STANDARD_XLSX_V1` | OOXML `.xlsx` | UTF-8 XML | — | `YYYY-MM-DD` (veya `DD.MM.YYYY`) | Excel sayısal (`0.00`) | Genel Excel / tüm muhasebe yazılımları |
| `LEDGERA_STANDARD_CSV_UTF8_V1` | CSV `.csv` | UTF-8 BOM | `;` | `YYYY-MM-DD` | `.` | Uluslararası araçlar, Google Sheets, ETL |
| `LEDGERA_STANDARD_CSV_TR_EXCEL_V1` | CSV `.csv` | UTF-8 BOM veya Windows-1254 | `;` | `DD.MM.YYYY` | `,` | Türkiye yerel ayarlı Excel / yerel muhasebe programları |

## Sütun Tanımları (Kesin Sıra — 17 Sütun)

| Sıra | Başlık | Zorunlu | Tip | Maks. Uzunluk | Biçim / Güvenlik Kuralı |
|---:|---|:---:|---|---:|---|
| 1 | `FIS_GRUP_NO` | Evet | Metin (`@`) | 64 | Aynı yevmiye fişine ait satırları gruplar (`FIS-YYYYMM-0001`). Baştaki sıfır korunur. |
| 2 | `SATIR_NO` | Evet | Tamsayı | 6 | Fiş içi 1'den başlayan sıralı satır numarası (`1`, `2`, ...). |
| 3 | `FIS_TARIHI` | Evet | Metin (`@`) | 10 | Profile göre `YYYY-MM-DD` veya `DD.MM.YYYY`. |
| 4 | `DONEM` | Evet | Metin (`@`) | 7 | Mali dönem `YYYY-MM`. |
| 5 | `BELGE_NO` | Evet | Metin (`@`) | 64 | Fatura/fiş seri-sıra no. Metin tipi, baştaki sıfır korunur. Formül kaçışlı. |
| 6 | `BELGE_TURU` | Evet | Metin (`@`) | 32 | `ALIS_FATURASI`, `SATIS_FATURASI`, `PERAKENDE_FIS`, `SERBEST_MESLEK`, `DIGER`. |
| 7 | `HESAP_KODU` | Evet | Metin (`@`) | 32 | TDHP / firma kırılım hesap kodu (`^[0-9]{3}(?:[.-][0-9A-Za-z]{1,12})*$`). Baştaki sıfır korunur. |
| 8 | `HESAP_ADI` | Evet | Metin (`@`) | 200 | Hesap planındaki ad. Formül kaçışlı. |
| 9 | `ACIKLAMA` | Evet | Metin (`@`) | 300 | Satır/fiş açıklaması. Formül enjeksiyonuna karşı kaçışlı (`=`, `+`, `-`, `@`, `\t`, `\r`, `\n`). |
| 10 | `BORC` | Evet | Decimal(18,2) | 22 | Negatif olamaz. XLSX'te gerçek sayı (`t="n"`, `0.00`); CSV'de profile göre `.` veya `,`. |
| 11 | `ALACAK` | Evet | Decimal(18,2) | 22 | Negatif olamaz. Aynı satırda hem BORC > 0 hem ALACAK > 0 olamaz. |
| 12 | `PARA_BIRIMI` | Evet | Metin (`@`) | 3 | ISO 4217 (`TRY`, `USD`, `EUR`). |
| 13 | `KARSI_TARAF_VKN_TCKN` | Hayır | Metin (`@`) | 11 | 10 haneli VKN veya 11 haneli TCKN. Metin tipi, baştaki sıfır korunur (`0012345678`). |
| 14 | `KARSI_TARAF_UNVAN` | Hayır | Metin (`@`) | 200 | Karşı taraf ünvanı. Formül kaçışlı. |
| 15 | `KAYNAK_BELGE_ID` | Evet | Metin (`@`) | 64 | Ledgera kaynak belge UUID'si (denetim izi). |
| 16 | `UYGULANAN_KURAL_SURUMU` | Evet | Metin (`@`) | 64 | Uygulanan kural sürümü (örn. `v1`) veya `MANUAL`. |
| 17 | `ONAY_DURUMU` | Evet | Metin (`@`) | 16 | Yalnızca onaylı kayıtlar aktarılabilir; değer daima `ONAYLI`. |

## Limitler ve Değişmezler

- **Maksimum satır / dosya:** 50.000 satır (üstünde dosya bölme veya dönem filtresi zorunlu).
- **Maksimum dosya boyutu:** 25 MB.
- **Borç = Alacak değişmezi:** Hem her `FIS_GRUP_NO` için hem toplam dosya için `SUM(BORC) == SUM(ALACAK)` (Decimal).
- **KDV kontrol toplamı:** `191.*` (İndirilecek KDV) ve `391.*` (Hesaplanan KDV) satır toplamları export manifestinde ayrıca raporlanır.
- **Determinizm:** Aynı onaylı fiş kümesi ve aynı profil, satır sırası (`issueDate`, `documentNumber`, `draftId`, `lineNumber`) ve sabit ZIP metadata sayesinde her seferinde birebir aynı `SHA-256` özetini üretir.
- **Gerçek firma verisi yasağı:** Bu klasördeki tüm örnek ve golden dosyalar %100 sentetiktir.
