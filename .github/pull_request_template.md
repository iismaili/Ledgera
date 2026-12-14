## Özet
- İlgili faz / iş paketi:
- İlgili ADR (varsa):

## Değişiklikler
- [ ] Küçük, tek amaçlı ve doğrulanabilir iş paketi

## Güvenlik ve Değişmezler Kontrolü
- [ ] Tenant bağlamı yalnızca sunucu oturumundan belirleniyor (istemci girdisine güvenilmiyor).
- [ ] Para değerlerinde floating-point kullanılmadı (`@ledgera/money` / Python `decimal` + `NUMERIC`).
- [ ] İnsan onayı kapısı atlanmadı; belge çıkarımı yalnızca taslak üretiyor.
- [ ] Gerçek belge, kişisel veri, secret veya `.env` eklenmedi (yalnızca sentetik fixture).
- [ ] Yeni paket eklendiyse `.agents/rules/dependencies.md` doğrulaması ve gerekçesi yazıldı.

## Doğrulama Komutları ve Sonuçları
- `pnpm lint` / `pnpm format:check`:
- `pnpm typecheck`:
- `pnpm test` / `pnpm openapi:check`:
- `pnpm build` / `pnpm budget:check` / `pnpm smoke:latency`:
- `python3 -I tools/check_antigravity_config.py .`:
- Worker testleri:
