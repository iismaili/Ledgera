/**
 * FAZ-08 Resmî Kod Listeleri (GİB UBL-TR 1.2 & ISO-4217).
 * Sürümlenmiş, deterministik katalog; mali müşavir/mevzuat değişikliğinde sürüm artırılır.
 */

export const OFFICIAL_CODE_LIST_VERSION = '2026.12.1' as const;

export const ISO_4217_CURRENCY_CODES: ReadonlySet<string> = new Set([
  'TRY',
  'USD',
  'EUR',
  'GBP',
  'CHF',
  'JPY',
  'CAD',
  'AUD',
  'NOK',
  'SEK',
  'DKK',
  'SAR',
  'AED',
  'KWD',
  'QAR',
  'BHD',
  'CNY',
  'RUB',
  'AZN',
  'BGN',
  'RON',
  'PLN',
  'CZK',
  'HUF',
  'ILS',
  'KRW',
  'INR',
  'SGD',
  'HKD',
  'NZD',
  'ZAR',
  'BRL',
  'MXN',
]);

/** 10 Temmuz 2023 sonrası yürürlükteki standart Türkiye KDV oranları */
export const CURRENT_GIB_VAT_RATES: ReadonlySet<string> = new Set(['0', '1', '10', '20']);

/** Eski dönem belgelerinde (2023-07-10 öncesi) geçerli olan geçmiş KDV oranları */
export const LEGACY_GIB_VAT_RATES: ReadonlySet<string> = new Set(['8', '18']);

export interface GibWithholdingCodeEntry {
  readonly code: string;
  readonly numerator: number;
  readonly denominator: number;
  readonly descriptionTr: string;
}

/** GİB KDV Tevkifat Kodları (KDV Genel Uygulama Tebliği) */
export const GIB_WITHHOLDING_CODES: Readonly<Record<string, GibWithholdingCodeEntry>> = {
  '601': {
    code: '601',
    numerator: 4,
    denominator: 10,
    descriptionTr:
      'Yapım İşleri ile Bu İşlerle Birlikte İfa Edilen Mühendislik-Mimarlık ve Etüt-Proje Hizmetleri',
  },
  '602': {
    code: '602',
    numerator: 9,
    denominator: 10,
    descriptionTr: 'Etüt, Plan-Proje, Danışmanlık, Denetim ve Benzeri Hizmetler',
  },
  '603': {
    code: '603',
    numerator: 7,
    denominator: 10,
    descriptionTr: 'Makine, Teçhizat, Demirbaş ve Taşıtlara Ait Tadil, Bakım ve Onarım Hizmetleri',
  },
  '604': { code: '604', numerator: 5, denominator: 10, descriptionTr: 'Yemek Servis Hizmeti' },
  '605': { code: '605', numerator: 5, denominator: 10, descriptionTr: 'Organizasyon Hizmeti' },
  '606': { code: '606', numerator: 9, denominator: 10, descriptionTr: 'İşgücü Temin Hizmetleri' },
  '607': { code: '607', numerator: 9, denominator: 10, descriptionTr: 'Özel Güvenlik Hizmeti' },
  '608': { code: '608', numerator: 9, denominator: 10, descriptionTr: 'Yapı Denetim Hizmetleri' },
  '609': {
    code: '609',
    numerator: 7,
    denominator: 10,
    descriptionTr:
      'Fason Olarak Yaptırılan Tekstil ve Konfeksiyon İşleri, Çanta ve Ayakkabı Dikim İşleri',
  },
  '610': {
    code: '610',
    numerator: 9,
    denominator: 10,
    descriptionTr: 'Turistik Mağazalara Verilen Müşteri Bulma / Götürme Hizmetleri',
  },
  '611': {
    code: '611',
    numerator: 9,
    denominator: 10,
    descriptionTr: 'Spor Kulüplerinin Yayın, Reklam ve İsim Hakkı Gelirlerine Konu İşlemleri',
  },
  '612': { code: '612', numerator: 9, denominator: 10, descriptionTr: 'Temizlik Hizmeti' },
  '613': {
    code: '613',
    numerator: 9,
    denominator: 10,
    descriptionTr: 'Çevre ve Bahçe Bakım Hizmetleri',
  },
  '614': {
    code: '614',
    numerator: 5,
    denominator: 10,
    descriptionTr: 'Servis Taşımacılığı Hizmeti',
  },
  '615': {
    code: '615',
    numerator: 7,
    denominator: 10,
    descriptionTr: 'Her Türlü Baskı ve Basım Hizmetleri',
  },
  '616': {
    code: '616',
    numerator: 5,
    denominator: 10,
    descriptionTr: 'Diğer Hizmetler (Belirlenmiş Alıcılara)',
  },
  '617': {
    code: '617',
    numerator: 7,
    denominator: 10,
    descriptionTr: 'Hurda Metalden Elde Edilen Külçe Teslimleri',
  },
  '618': {
    code: '618',
    numerator: 7,
    denominator: 10,
    descriptionTr:
      'Hurda Metalden Elde Edilenler Dışındaki Bakır, Çinko, Demir Çelik, Alüminyum ve Kurşun Külçe Teslimi',
  },
  '619': {
    code: '619',
    numerator: 7,
    denominator: 10,
    descriptionTr: 'Bakır, Çinko ve Alüminyum Ürünlerinin Teslimi',
  },
  '620': {
    code: '620',
    numerator: 7,
    denominator: 10,
    descriptionTr: 'İstisnadan Vazgeçenlerin Hurda ve Atık Teslimi',
  },
  '621': {
    code: '621',
    numerator: 9,
    denominator: 10,
    descriptionTr:
      'Metal, Plastik, Lastik, Kauçuk, Kâğıt ve Cam Hurda ve Atıklarından Elde Edilen Hammadde Teslimi',
  },
  '622': {
    code: '622',
    numerator: 9,
    denominator: 10,
    descriptionTr: 'Pamuk, Tiftik, Yün ve Yapağı ile Ham Post ve Deri Teslimleri',
  },
  '623': {
    code: '623',
    numerator: 5,
    denominator: 10,
    descriptionTr: 'Ağaç ve Orman Ürünleri Teslimi',
  },
  '624': { code: '624', numerator: 2, denominator: 10, descriptionTr: 'Yük Taşımacılığı Hizmeti' },
  '625': { code: '625', numerator: 3, denominator: 10, descriptionTr: 'Ticari Reklam Hizmetleri' },
  '626': {
    code: '626',
    numerator: 2,
    denominator: 10,
    descriptionTr: 'Diğer Teslimler (Belirlenmiş Alıcılara)',
  },
  '627': {
    code: '627',
    numerator: 5,
    denominator: 10,
    descriptionTr: 'Demir-Çelik Ürünlerinin Teslimi',
  },
  '650': {
    code: '650',
    numerator: 10,
    denominator: 10,
    descriptionTr: 'Diğer / Tam Tevkifat (Özel Mevzuat)',
  },
};

/** GİB KDV İstisna Kodları (Tam ve Kısmi İstisna) */
export const GIB_EXEMPTION_CODES: Readonly<Record<string, string>> = {
  '201': '17/1 Kültür ve Eğitim Amacı Taşıyan İşlemler',
  '202': '17/2-a Sağlık, Çevre ve Sosyal Yardım Amaçlı İşlemler',
  '204':
    '17/2-c Yabancı Diplomatik Organ ve Hayır Kurumlarının Yapacakları Bağışlarla İlgili Mal ve Hizmetler',
  '211': '17/4-e Banka ve Sigorta Muameleleri Vergisi Kapsamına Giren İşlemler',
  '212': '17/4-f Darphane ve Damga Matbaası Tarafından Yapılan Teslim ve Hizmetler',
  '215': '17/4-ı Serbest Bölgelerde Verilen Hizmetler',
  '223': 'Geçici 20/1 Teknoloji Geliştirme Bölgelerinde Yapılan İşlemler',
  '250': 'Diğerleri (Kısmi İstisna)',
  '301': '11/1-a Mal İhracatı',
  '302': '11/1-a Hizmet İhracatı',
  '303': '11/1-a Roaming Hizmetleri',
  '304': '13/a Deniz, Hava ve Demiryolu Taşıma Araçlarının Teslimi ve Hizmetleri',
  '305': '13/b Deniz ve Hava Taşıma Araçları İçin Liman ve Hava Meydanlarında Yapılan Hizmetler',
  '306':
    '13/c Petrol Aramaları ve Petrol Boru Hatlarının İnşa ve Modernizasyonuna İlişkin Teslim ve Hizmetler',
  '308': '13/d Teşvikli Yatırım Mallarının Teslimi',
  '311': '14/1 Uluslararası Taşımacılık',
  '312': '15/a Diplomatik Organ ve Misyonlara Yapılan Teslim ve Hizmetler',
  '316': '11/1-a Serbest Bölgelerdeki Müşteriler İçin Yapılan Fason Hizmetler',
  '322': "11/1-a Türkiye'de İkamet Etmeyenlere Özel Fatura ile Yapılan Teslimler (Bavul Ticareti)",
  '335': '13/n Basılı Kitap ve Süreli Yayınların Teslimleri',
  '350': 'Diğerleri (Tam İstisna)',
  '351': 'İstisna Olmayan Diğer (KDV 0% Özel Durum)',
};

export const GIB_INVOICE_PROFILE_IDS: ReadonlySet<string> = new Set([
  'TEMELFATURA',
  'TICARIFATURA',
  'IHRACAT',
  'YOLCUBERABERFATURA',
  'EARSIVFATURA',
  'KAMU',
  'HKS',
  'ENERJI',
  'ILAC_TIBBICIHAZ',
]);

export const GIB_INVOICE_TYPE_CODES: ReadonlySet<string> = new Set([
  'SATIS',
  'IADE',
  'TEVKIFAT',
  'TEVKIFATIADE',
  'ISTISNA',
  'OZELMATRAH',
  'IHRACKAYITLI',
  'SGK',
  'KOMISYONCU',
  'KONAKLAMAVERGISI',
]);
