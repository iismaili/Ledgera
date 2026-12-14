# Sentetik Test Belgesi Deposu (`fixtures/synthetic`)

> **Güvenlik Kuralı:** Bu dizindeki tüm dosyalar `tools/generate_synthetic_fixtures.py` tarafından sıfırdan üretilen **%100 sentetik** test örnekleridir. Gerçek müşteri faturası, fiş, VKN/TCKN, IBAN veya kişisel veri kesinlikle konulamaz.

## Kapsanan Test Kategorileri

| Yol | Amaç |
|---|---|
| `ubl/sales_invoice_valid.xml` | Geçerli sentetik UBL-TR satış faturası (matrah 1000.00 + %20 KDV 200.00 = 1200.00 TRY) |
| `ubl/despatch_advice_no_entry.xml` | Sentetik UBL-TR irsaliye (`ADR-0001`: tek başına yevmiye fişi üretmez) |
| `pdf/synthetic_invoice_valid.pdf` | Aktif içeriksiz, minimal geçerli sentetik PDF belgesi |
| `images/synthetic_receipt_sample.png` | Minimal sentetik perakende fiş PNG görseli |
| `negative/xxe_payload.xml` | XXE / DTD enjeksiyon negatif güvenlik test vektörü |
| `negative/corrupted_document.pdf` | Bozuk / kesik PDF negatif test dosyası |
| `negative/fake_extension_xml_magic.xml` | `.xml` uzantılı ama ikili (ELF) magic-byte taşıyan sahte dosya vektörü |
| `negative/csv_injection_vectors.json` | CSV/Excel formül enjeksiyonu (`=,+,-,@,\t,\r\n`), baştaki sıfır ve Türkçe karakter test vektörleri |
| `manifest.json` | Tüm fixture dosyalarının deterministik SHA-256 doğrulama özeti |

## Komutlar

```bash
python3 -I tools/generate_synthetic_fixtures.py          # Fixture dosyalarını üret
python3 -I tools/generate_synthetic_fixtures.py --check  # Bütünlük ve hash doğrulaması yap
```
