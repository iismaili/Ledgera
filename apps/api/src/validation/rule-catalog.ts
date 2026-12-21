import {
  VALIDATION_RULESET_VERSION,
  type ValidationFinding,
  type ValidationRuleDefinition,
} from '@ledgera/contracts';

/**
 * FAZ-08 Sürümlenmiş Doğrulama Kural Kataloğu.
 * Her doğrulama kuralı benzersiz kimlik (`VR-*`), sürüm, ciddiyet ve açıklanabilir Türkçe
 * düzeltme önerisi taşır. Geçersiz belgeler asla sessizce kabul edilmez.
 */
export const VALIDATION_RULE_CATALOG = {
  VAL_REQUIRED_FIELD_MISSING: {
    ruleId: 'VR-REQ-001',
    ruleVersion: '1.0.0',
    code: 'VAL_REQUIRED_FIELD_MISSING',
    category: 'REQUIRED_FIELD',
    severity: 'ERROR',
    blocking: true,
    titleTr: 'Zorunlu belge alanı eksik',
    messageTr: 'Belge türü için zorunlu olan alan çıkarılamadı veya boş bırakıldı.',
    remediationTr:
      'Orijinal belge önizlemesinden ilgili alanı kontrol edip manuel olarak doldurun.',
  },
  VAL_INVALID_DATE_FORMAT: {
    ruleId: 'VR-FMT-001',
    ruleVersion: '1.0.0',
    code: 'VAL_INVALID_DATE_FORMAT',
    category: 'FORMAT',
    severity: 'ERROR',
    blocking: true,
    titleTr: 'Geçersiz belge tarihi',
    messageTr: 'Belge tarihi geçerli bir YYYY-MM-DD takvim tarihi değil.',
    remediationTr: 'Belge tarihini YYYY-MM-DD biçiminde (geçerli ay/gün değeriyle) düzeltin.',
  },
  VAL_FUTURE_ISSUE_DATE: {
    ruleId: 'VR-FMT-002',
    ruleVersion: '1.0.0',
    code: 'VAL_FUTURE_ISSUE_DATE',
    category: 'FORMAT',
    severity: 'ERROR',
    blocking: true,
    titleTr: 'İleri tarihli belge',
    messageTr: 'Belge düzenleme tarihi bugünün tarihinden ileri bir tarih olamaz.',
    remediationTr: 'Belge tarihini orijinal fatura/fiş üzerindeki düzenleme tarihiyle doğrulayın.',
  },
  VAL_INVALID_DOCUMENT_NUMBER: {
    ruleId: 'VR-FMT-003',
    ruleVersion: '1.0.0',
    code: 'VAL_INVALID_DOCUMENT_NUMBER',
    category: 'FORMAT',
    severity: 'ERROR',
    blocking: true,
    titleTr: 'Geçersiz belge numarası biçimi',
    messageTr: 'Belge numarası ilgili belge türü için beklenen biçime uymuyor.',
    remediationTr:
      'e-Fatura/e-Arşiv belgelerinde 16 haneli GİB seri-yıl-sıra biçimini (örn. ABC2026000000001) kontrol edin.',
  },
  VAL_INVALID_ETTN_UUID: {
    ruleId: 'VR-FMT-004',
    ruleVersion: '1.0.0',
    code: 'VAL_INVALID_ETTN_UUID',
    category: 'FORMAT',
    severity: 'ERROR',
    blocking: true,
    titleTr: 'Geçersiz ETTN / UUID biçimi',
    messageTr: 'ETTN alanı standart 36 karakterlik UUID biçiminde değil.',
    remediationTr: 'e-Belge üzerindeki 8-4-4-4-12 karakterlik ETTN değerini kontrol edip düzeltin.',
  },
  VAL_INVALID_TAX_NUMBER: {
    ruleId: 'VR-COD-001',
    ruleVersion: '1.0.0',
    code: 'VAL_INVALID_TAX_NUMBER',
    category: 'OFFICIAL_CODE',
    severity: 'ERROR',
    blocking: true,
    titleTr: 'Geçersiz VKN / TCKN kontrol hanesi',
    messageTr: 'VKN (10 hane GİB) veya TCKN (11 hane NVI) algoritma doğrulaması başarısız.',
    remediationTr:
      'Satıcı veya alıcı VKN/TCKN numarasındaki olası OCR rakam hatasını orijinal belgeden düzeltin.',
  },
  VAL_INVALID_IBAN: {
    ruleId: 'VR-COD-002',
    ruleVersion: '1.0.0',
    code: 'VAL_INVALID_IBAN',
    category: 'OFFICIAL_CODE',
    severity: 'ERROR',
    blocking: true,
    titleTr: 'Geçersiz IBAN numarası',
    messageTr: 'IBAN alanı ISO 13616 (mod-97) veya TR 26 karakter kuralını geçemedi.',
    remediationTr:
      'Belgedeki IBAN bilgisini boşluksuz 26 karakter TR... biçiminde yeniden kontrol edin.',
  },
  VAL_INVALID_CURRENCY_CODE: {
    ruleId: 'VR-COD-003',
    ruleVersion: '1.0.0',
    code: 'VAL_INVALID_CURRENCY_CODE',
    category: 'OFFICIAL_CODE',
    severity: 'ERROR',
    blocking: true,
    titleTr: 'Geçersiz ISO-4217 para birimi kodu',
    messageTr: 'Para birimi kodu resmî ISO-4217 listesinde bulunmuyor.',
    remediationTr: 'Geçerli 3 harfli ISO-4217 kodunu girin (örn. TRY, USD, EUR).',
  },
  VAL_INVALID_VAT_RATE: {
    ruleId: 'VR-COD-004',
    ruleVersion: '1.0.0',
    code: 'VAL_INVALID_VAT_RATE',
    category: 'OFFICIAL_CODE',
    severity: 'ERROR',
    blocking: true,
    titleTr: 'Geçersiz KDV oranı',
    messageTr: 'KDV oranı yürürlükteki resmî GİB KDV oranları (%0, %1, %10, %20) arasında değil.',
    remediationTr: 'Satır veya belge KDV oranını belgedeki gerçek oranla doğrulayın.',
  },
  VAL_LEGACY_VAT_RATE_WARNING: {
    ruleId: 'VR-COD-005',
    ruleVersion: '1.0.0',
    code: 'VAL_LEGACY_VAT_RATE_WARNING',
    category: 'OFFICIAL_CODE',
    severity: 'WARNING',
    blocking: false,
    titleTr: 'Eski dönem KDV oranı (%8 / %18)',
    messageTr: 'Belgede 10.07.2023 öncesi eski KDV oranı (%8 veya %18) tespit edildi.',
    remediationTr: 'Belgenin geçmiş dönem / iade kapsamını doğrulayıp devam kararını onaylayın.',
  },
  VAL_INVALID_WITHHOLDING_CODE: {
    ruleId: 'VR-COD-006',
    ruleVersion: '1.0.0',
    code: 'VAL_INVALID_WITHHOLDING_CODE',
    category: 'OFFICIAL_CODE',
    severity: 'ERROR',
    blocking: true,
    titleTr: 'Geçersiz GİB tevkifat kodu',
    messageTr: 'Belirtilen tevkifat kodu resmî GİB KDV tevkifat kod listesinde yer almıyor.',
    remediationTr:
      'GİB tevkifat kodunu (örn. 601–627) faturadaki tevkifat açıklamasına göre düzeltin.',
  },
  VAL_INVALID_EXEMPTION_CODE: {
    ruleId: 'VR-COD-007',
    ruleVersion: '1.0.0',
    code: 'VAL_INVALID_EXEMPTION_CODE',
    category: 'OFFICIAL_CODE',
    severity: 'ERROR',
    blocking: true,
    titleTr: 'Geçersiz GİB KDV istisna kodu',
    messageTr: 'Belirtilen istisna kodu resmî GİB KDV istisna kod listesinde yer almıyor.',
    remediationTr: 'GİB istisna kodunu (örn. 301, 302, 351) orijinal faturadan kontrol edin.',
  },
  VAL_VAT_EXEMPTION_CODE_REQUIRED: {
    ruleId: 'VR-COD-008',
    ruleVersion: '1.0.0',
    code: 'VAL_VAT_EXEMPTION_CODE_REQUIRED',
    category: 'OFFICIAL_CODE',
    severity: 'WARNING',
    blocking: false,
    titleTr: '%0 KDV için istisna kodu belirtilmemiş',
    messageTr: 'KDV oranı %0 olarak bildirildiği halde GİB istisna kodu bulunamadı.',
    remediationTr:
      'İşlem KDV istisnası kapsamındaysa GİB istisna kodunu ekleyin; özel matrah/istisna dışı ise inceleme notu düşün.',
  },
  VAL_INVALID_MONETARY_VALUE: {
    ruleId: 'VR-REC-001',
    ruleVersion: '1.0.0',
    code: 'VAL_INVALID_MONETARY_VALUE',
    category: 'RECONCILIATION',
    severity: 'ERROR',
    blocking: true,
    titleTr: 'Geçersiz veya negatif parasal tutar',
    messageTr:
      'Parasal alan geçerli bir ondalık sayı değil veya izin verilmeyen negatif değer taşıyor.',
    remediationTr:
      'Tutarı nokta ondalık ayracıyla (örn. 1250.50) ve pozitif değer olarak düzeltin.',
  },
  VAL_LINE_AMOUNT_MISMATCH: {
    ruleId: 'VR-REC-002',
    ruleVersion: '1.0.0',
    code: 'VAL_LINE_AMOUNT_MISMATCH',
    category: 'RECONCILIATION',
    severity: 'ERROR',
    blocking: true,
    titleTr: 'Satır tutarı (Miktar × Birim Fiyat − İskonto) uyumsuz',
    messageTr:
      'Fatura satırındaki net tutar, miktar × birim fiyat − satır iskontosu hesabıyla eşleşmiyor.',
    remediationTr:
      'İlgili satırın miktar, birim fiyat, iskonto ve satır net tutarını kontrol edin.',
  },
  VAL_TAX_EXCLUSIVE_MISMATCH: {
    ruleId: 'VR-REC-003',
    ruleVersion: '1.0.0',
    code: 'VAL_TAX_EXCLUSIVE_MISMATCH',
    category: 'RECONCILIATION',
    severity: 'ERROR',
    blocking: true,
    titleTr: 'Vergi matrahı (satır toplamı − belge iskontosu + masraf) uyumsuz',
    messageTr:
      'Beyan edilen vergi matrahı, satır toplamları ve belge altı iskonto/masraf toplamıyla uyuşmuyor.',
    remediationTr:
      'Satır toplamlarını, belge altı iskontoyu ve vergi matrahı alanını karşılaştırın.',
  },
  VAL_VAT_TOTAL_MISMATCH: {
    ruleId: 'VR-REC-004',
    ruleVersion: '1.0.0',
    code: 'VAL_VAT_TOTAL_MISMATCH',
    category: 'RECONCILIATION',
    severity: 'ERROR',
    blocking: true,
    titleTr: 'KDV tutarı hesaplanan vergi toplamıyla uyumsuz',
    messageTr: 'Belgedeki toplam KDV tutarı, matrah × KDV oranı hesabıyla eşleşmiyor.',
    remediationTr:
      'Karma KDV oranlı satırları ve KDV toplam tutarını orijinal belgeden doğrulayın.',
  },
  VAL_WITHHOLDING_AMOUNT_MISMATCH: {
    ruleId: 'VR-REC-005',
    ruleVersion: '1.0.0',
    code: 'VAL_WITHHOLDING_AMOUNT_MISMATCH',
    category: 'RECONCILIATION',
    severity: 'ERROR',
    blocking: true,
    titleTr: 'KDV tevkifat tutarı resmî oranla uyumsuz',
    messageTr: 'Hesaplanan KDV tevkifat tutarı, tevkifat kodu oranıyla uyuşmuyor.',
    remediationTr: 'Tevkifat kodunu ve tevkif edilen KDV tutarını kontrol edin.',
  },
  VAL_ROUNDING_DIFF_WITHIN_BAND: {
    ruleId: 'VR-REC-006',
    ruleVersion: '1.0.0',
    code: 'VAL_ROUNDING_DIFF_WITHIN_BAND',
    category: 'RECONCILIATION',
    severity: 'WARNING',
    blocking: false,
    titleTr: 'Kuruş yuvarlama farkı (≤ 0.01) — insan incelemesi gerekli',
    messageTr:
      'Hesaplanan genel toplam ile belge toplamı arasında ±0.01 kuruş farkı tespit edildi; sessiz yuvarlama yapılmaz.',
    remediationTr:
      'Farkı orijinal belgeden doğrulayın; kuruş farkı politikası (M-07) gereği inceleme ekranında açıkça onaylayın veya düzeltin.',
  },
  VAL_TOTAL_RECONCILIATION_MISMATCH: {
    ruleId: 'VR-REC-007',
    ruleVersion: '1.0.0',
    code: 'VAL_TOTAL_RECONCILIATION_MISMATCH',
    category: 'RECONCILIATION',
    severity: 'ERROR',
    blocking: true,
    titleTr: 'Genel toplam mutabakatı başarısız',
    messageTr:
      'Matrah + KDV − Tevkifat toplamı ile ödenecek genel toplam arasındaki fark izin verilen inceleme bandını (0.01) aşıyor.',
    remediationTr:
      'Matrah, KDV, tevkifat ve ödenecek toplam alanlarını düzelterek mutabakatı sıfır farka getirin.',
  },
  VAL_FX_RATE_MISSING: {
    ruleId: 'VR-FX-001',
    ruleVersion: '1.0.0',
    code: 'VAL_FX_RATE_MISSING',
    category: 'FOREIGN_CURRENCY',
    severity: 'ERROR',
    blocking: true,
    titleTr: 'Dövizli belgede döviz kuru eksik',
    messageTr:
      'TRY dışındaki dövizli belgelerde geçerli kur bilgisi olmadan TL mutabakatı yapılamaz.',
    remediationTr:
      'Belge üzerindeki kuru veya SMMM onaylı TCMB referans kurunu (6 ondalık hassasiyetle) girin.',
  },
  VAL_FX_RATE_INVALID: {
    ruleId: 'VR-FX-002',
    ruleVersion: '1.0.0',
    code: 'VAL_FX_RATE_INVALID',
    category: 'FOREIGN_CURRENCY',
    severity: 'ERROR',
    blocking: true,
    titleTr: 'Geçersiz döviz kuru değeri',
    messageTr: 'Döviz kuru pozitif bir ondalık sayı değil.',
    remediationTr: 'Döviz kurunu pozitif ondalık biçimde (örn. 35.124500) girin.',
  },
  VAL_FX_POLICY_SMMM_CONFIRMATION_REQUIRED: {
    ruleId: 'VR-FX-003',
    ruleVersion: '1.0.0',
    code: 'VAL_FX_POLICY_SMMM_CONFIRMATION_REQUIRED',
    category: 'FOREIGN_CURRENCY',
    severity: 'WARNING',
    blocking: false,
    titleTr: 'Dövizli belge — SMMM kur politikası incelemesi gerekli',
    messageTr:
      'Dövizli belgede kur kaynağı ve kur tarihi (M-05) uzman onayı/kullanıcı incelemesi gerektirir.',
    remediationTr:
      'Kur kaynağını (Belge Kuru / TCMB Döviz Alış) ve kur tarihini doğrulayıp inceleme ekranından onaylayın.',
  },
  VAL_PERIOD_MISMATCH_PRIOR_PERIOD: {
    ruleId: 'VR-PER-001',
    ruleVersion: '1.0.0',
    code: 'VAL_PERIOD_MISMATCH_PRIOR_PERIOD',
    category: 'PERIOD',
    severity: 'WARNING',
    blocking: false,
    titleTr: 'Belge tarihi aktif KDV/beyan döneminden önceki aya ait',
    messageTr:
      'Geç gelen belge veya önceki KDV beyan dönemine ait tarih tespit edildi; kayıt kararı kullanıcıdadır.',
    remediationTr:
      'Belgenin önceki dönem düzeltmesi mi yoksa cari döneme kayıt mı olacağına mali müşavir kuralına göre karar verin.',
  },
  VAL_PERIOD_MISMATCH_FUTURE_PERIOD: {
    ruleId: 'VR-PER-002',
    ruleVersion: '1.0.0',
    code: 'VAL_PERIOD_MISMATCH_FUTURE_PERIOD',
    category: 'PERIOD',
    severity: 'WARNING',
    blocking: false,
    titleTr: 'Belge tarihi aktif dönemden sonraki aya ait',
    messageTr:
      'Belge tarihi seçili çalışma döneminden sonraki bir döneme işaret ediyor; karar kullanıcıdadır.',
    remediationTr:
      'Aktif çalışma dönemini veya belge tarihini kontrol ederek devam kararını verin.',
  },
  VAL_PERIOD_CLOSED_FISCAL_YEAR: {
    ruleId: 'VR-PER-003',
    ruleVersion: '1.0.0',
    code: 'VAL_PERIOD_CLOSED_FISCAL_YEAR',
    category: 'PERIOD',
    severity: 'WARNING',
    blocking: false,
    titleTr: 'Belge tarihi önceki mali yıla ait',
    messageTr:
      'Belge düzenleme yılı aktif mali yıldan öncedir; dönem kapatma/KDV indirimi kontrolü gerekir.',
    remediationTr: 'Önceki yıla ait belge için mali müşavir onayı ile kayıt tarihini belirleyin.',
  },
  VAL_DUPLICATE_EXACT_BLOCKING: {
    ruleId: 'VR-DUP-001',
    ruleVersion: '1.0.0',
    code: 'VAL_DUPLICATE_EXACT_BLOCKING',
    category: 'DUPLICATE',
    severity: 'ERROR',
    blocking: true,
    titleTr: 'Mükerrer belge tespit edildi',
    messageTr:
      'Aynı firma içinde aynı içerik hash, ETTN veya (Fatura No + VKN + Tarih + Tutar) iş anahtarına sahip aktif bir belge zaten mevcut.',
    remediationTr:
      'Eşleşen mevcut belgeyi inceleyin; gerçekten yanlış pozitifse gerekçe yazarak yanlış pozitif kararı kaydedin, aksi halde belgeyi arşivleyin.',
  },
  VAL_DUPLICATE_POSSIBLE_WARNING: {
    ruleId: 'VR-DUP-002',
    ruleVersion: '1.0.0',
    code: 'VAL_DUPLICATE_POSSIBLE_WARNING',
    category: 'DUPLICATE',
    severity: 'WARNING',
    blocking: false,
    titleTr: 'Olası mükerrer belge (kısmi eşleşme)',
    messageTr:
      'Aynı satıcı, tarih ve tutarla ancak farklı belge numarasıyla başka bir kayıt bulundu.',
    remediationTr:
      'Aynı gün kesilen ayrı bir fiş/fatura olduğunu doğrulayıp yanlış pozitif veya mükerrer kararını kaydedin.',
  },
  VAL_OCR_CONFLICT_UNRESOLVED: {
    ruleId: 'VR-OCR-001',
    ruleVersion: '1.0.0',
    code: 'VAL_OCR_CONFLICT_UNRESOLVED',
    category: 'OCR_CONFLICT',
    severity: 'ERROR',
    blocking: true,
    titleTr: 'Çelişkili OCR okumaları çözülmemiş',
    messageTr:
      'Birden fazla çıkarım motoru aynı alan için farklı değerler üretti; manuel düzeltme/seçim zorunlu.',
    remediationTr:
      'Orijinal belge önizlemesine bakarak doğru değeri manuel düzeltme ekranından seçin.',
  },
  VAL_LOW_CONFIDENCE_FIELD_REVIEW: {
    ruleId: 'VR-OCR-002',
    ruleVersion: '1.0.0',
    code: 'VAL_LOW_CONFIDENCE_FIELD_REVIEW',
    category: 'OCR_CONFLICT',
    severity: 'WARNING',
    blocking: false,
    titleTr: 'Düşük güvenli kritik alan — manuel doğrulama gerekli',
    messageTr: 'Kritik alanın çıkarım güven skoru 0.90 eşiğinin altında kaldı.',
    remediationTr: 'Belge önizlemesinden ilgili alanı kontrol edip onaylayın veya düzeltin.',
  },
  VAL_DESPATCH_NO_STANDALONE_JOURNAL: {
    ruleId: 'VR-DOC-001',
    ruleVersion: '1.0.0',
    code: 'VAL_DESPATCH_NO_STANDALONE_JOURNAL',
    category: 'DOCUMENT_SCOPE',
    severity: 'WARNING',
    blocking: false,
    titleTr: 'İrsaliye tek başına yevmiye fişi üretmez (ADR-0001)',
    messageTr:
      'e-İrsaliye / sevk irsaliyesi yalnızca sınıflandırılır ve saklanır; tek başına yevmiye fişi üretilmez. Fatura eşleştirmesi v2 kapsamındadır.',
    remediationTr: 'Muhasebe kaydı için ilgili e-Fatura veya fatura belgesini yükleyin.',
  },
} as const satisfies Record<string, ValidationRuleDefinition>;

export type ValidationRuleCode = keyof typeof VALIDATION_RULE_CATALOG;

export function listValidationRuleCatalog(): {
  rulesetVersion: typeof VALIDATION_RULESET_VERSION;
  rules: ValidationRuleDefinition[];
} {
  return {
    rulesetVersion: VALIDATION_RULESET_VERSION,
    rules: Object.values(VALIDATION_RULE_CATALOG),
  };
}

export function createValidationFinding(
  code: ValidationRuleCode,
  options: {
    field?: string | null;
    messageTr?: string;
    remediationTr?: string;
    expectedValue?: string | null;
    actualValue?: string | null;
    differenceAmount?: string | null;
    metadata?: Record<string, unknown>;
  } = {},
): ValidationFinding {
  const def: ValidationRuleDefinition = VALIDATION_RULE_CATALOG[code];
  return {
    ruleId: def.ruleId,
    ruleVersion: def.ruleVersion,
    code: def.code,
    severity: def.severity,
    blocking: def.blocking,
    field: options.field ?? null,
    messageTr: options.messageTr ?? def.messageTr,
    remediationTr: options.remediationTr ?? def.remediationTr,
    expectedValue: options.expectedValue ?? null,
    actualValue: options.actualValue ?? null,
    differenceAmount: options.differenceAmount ?? null,
    metadata: options.metadata ?? {},
  };
}
