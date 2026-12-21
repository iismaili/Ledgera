import { randomUUID } from 'node:crypto';
import {
  TDHP_TEMPLATE_VERSION,
  type AccountType,
  type ChartOfAccountsEntry,
  type CompanyAccountingSettings,
  type CounterpartyCard,
  type CounterpartyRole,
} from '@ledgera/contracts';
import type {
  ChartOfAccountsCustomizationDiff,
  TdhpDefaultAccountTemplate,
} from './accounting-rules.types.js';

/**
 * Tekdüzen Hesap Planı (TDHP) salt okunur başlangıç şablonu (TDHP-2026.1).
 * Firma özelleştirmeleri bu şablonu asla değiştirmez; ayrı tenant/firma katmanında saklanır.
 */
export const TDHP_DEFAULT_CATALOG: ReadonlyArray<TdhpDefaultAccountTemplate> = [
  // 1 - Dönen Varlıklar
  {
    code: '100',
    name: 'Kasa',
    accountClass: 1,
    accountType: 'ASSET',
    parentCode: null,
    level: 1,
    isPostable: false,
  },
  {
    code: '100.01',
    name: 'Merkez TL Kasası',
    accountClass: 1,
    accountType: 'ASSET',
    parentCode: '100',
    level: 2,
    isPostable: true,
  },
  {
    code: '102',
    name: 'Bankalar',
    accountClass: 1,
    accountType: 'ASSET',
    parentCode: null,
    level: 1,
    isPostable: false,
  },
  {
    code: '102.01',
    name: 'TL Vadesiz Banka Hesapları',
    accountClass: 1,
    accountType: 'ASSET',
    parentCode: '102',
    level: 2,
    isPostable: true,
  },
  {
    code: '120',
    name: 'Alıcılar',
    accountClass: 1,
    accountType: 'ASSET',
    parentCode: null,
    level: 1,
    isPostable: false,
  },
  {
    code: '120.01',
    name: 'Yurt İçi Alıcılar',
    accountClass: 1,
    accountType: 'ASSET',
    parentCode: '120',
    level: 2,
    isPostable: false,
  },
  {
    code: '153',
    name: 'Ticari Mallar',
    accountClass: 1,
    accountType: 'ASSET',
    parentCode: null,
    level: 1,
    isPostable: false,
  },
  {
    code: '153.01',
    name: 'Yurt İçi Ticari Mal Alışları',
    accountClass: 1,
    accountType: 'ASSET',
    parentCode: '153',
    level: 2,
    isPostable: true,
  },
  {
    code: '191',
    name: 'İndirilecek KDV',
    accountClass: 1,
    accountType: 'ASSET',
    parentCode: null,
    level: 1,
    isPostable: false,
  },
  {
    code: '191.01',
    name: '%1 İndirilecek KDV',
    accountClass: 1,
    accountType: 'ASSET',
    parentCode: '191',
    level: 2,
    isPostable: true,
  },
  {
    code: '191.10',
    name: '%10 İndirilecek KDV',
    accountClass: 1,
    accountType: 'ASSET',
    parentCode: '191',
    level: 2,
    isPostable: true,
  },
  {
    code: '191.20',
    name: '%20 İndirilecek KDV',
    accountClass: 1,
    accountType: 'ASSET',
    parentCode: '191',
    level: 2,
    isPostable: true,
  },

  // 2 - Duran Varlıklar
  {
    code: '255',
    name: 'Demirbaşlar',
    accountClass: 2,
    accountType: 'ASSET',
    parentCode: null,
    level: 1,
    isPostable: false,
  },
  {
    code: '255.01',
    name: 'Ofis ve Bilişim Demirbaşları',
    accountClass: 2,
    accountType: 'ASSET',
    parentCode: '255',
    level: 2,
    isPostable: true,
  },

  // 3 - Kısa Vadeli Yabancı Kaynaklar
  {
    code: '320',
    name: 'Satıcılar',
    accountClass: 3,
    accountType: 'LIABILITY',
    parentCode: null,
    level: 1,
    isPostable: false,
  },
  {
    code: '320.01',
    name: 'Yurt İçi Satıcılar',
    accountClass: 3,
    accountType: 'LIABILITY',
    parentCode: '320',
    level: 2,
    isPostable: false,
  },
  {
    code: '360',
    name: 'Ödenecek Vergi ve Fonlar',
    accountClass: 3,
    accountType: 'LIABILITY',
    parentCode: null,
    level: 1,
    isPostable: false,
  },
  {
    code: '360.02',
    name: 'Sorumlu Sıfatıyla Ödenecek KDV (Tevkifat / KDV2)',
    accountClass: 3,
    accountType: 'LIABILITY',
    parentCode: '360',
    level: 2,
    isPostable: true,
  },
  {
    code: '391',
    name: 'Hesaplanan KDV',
    accountClass: 3,
    accountType: 'LIABILITY',
    parentCode: null,
    level: 1,
    isPostable: false,
  },
  {
    code: '391.01',
    name: '%1 Hesaplanan KDV',
    accountClass: 3,
    accountType: 'LIABILITY',
    parentCode: '391',
    level: 2,
    isPostable: true,
  },
  {
    code: '391.10',
    name: '%10 Hesaplanan KDV',
    accountClass: 3,
    accountType: 'LIABILITY',
    parentCode: '391',
    level: 2,
    isPostable: true,
  },
  {
    code: '391.20',
    name: '%20 Hesaplanan KDV',
    accountClass: 3,
    accountType: 'LIABILITY',
    parentCode: '391',
    level: 2,
    isPostable: true,
  },
  {
    code: '391.90',
    name: 'İlave Edilecek KDV (Alış İadesi vb.)',
    accountClass: 3,
    accountType: 'LIABILITY',
    parentCode: '391',
    level: 2,
    isPostable: true,
  },

  // 6 - Gelir Tablosu Hesapları
  {
    code: '600',
    name: 'Yurt İçi Satışlar',
    accountClass: 6,
    accountType: 'REVENUE',
    parentCode: null,
    level: 1,
    isPostable: false,
  },
  {
    code: '600.01',
    name: 'Yurt İçi Mal ve Hizmet Satışları',
    accountClass: 6,
    accountType: 'REVENUE',
    parentCode: '600',
    level: 2,
    isPostable: true,
  },
  {
    code: '601',
    name: 'Yurt Dışı Satışlar',
    accountClass: 6,
    accountType: 'REVENUE',
    parentCode: null,
    level: 1,
    isPostable: false,
  },
  {
    code: '601.01',
    name: 'İhracat Satışları (KDV İstisnalı)',
    accountClass: 6,
    accountType: 'REVENUE',
    parentCode: '601',
    level: 2,
    isPostable: true,
  },
  {
    code: '610',
    name: 'Satıştan İadeler (-)',
    accountClass: 6,
    accountType: 'EXPENSE',
    parentCode: null,
    level: 1,
    isPostable: false,
  },
  {
    code: '610.01',
    name: 'Yurt İçi Satıştan İadeler',
    accountClass: 6,
    accountType: 'EXPENSE',
    parentCode: '610',
    level: 2,
    isPostable: true,
  },
  {
    code: '611',
    name: 'Satış İskontoları (-)',
    accountClass: 6,
    accountType: 'EXPENSE',
    parentCode: null,
    level: 1,
    isPostable: false,
  },
  {
    code: '611.01',
    name: 'Ticari Satış İskontoları',
    accountClass: 6,
    accountType: 'EXPENSE',
    parentCode: '611',
    level: 2,
    isPostable: true,
  },

  // 7 - Maliyet Hesapları (7/A)
  {
    code: '740',
    name: 'Hizmet Üretim Maliyeti',
    accountClass: 7,
    accountType: 'COST',
    parentCode: null,
    level: 1,
    isPostable: false,
  },
  {
    code: '740.01',
    name: 'Genel Hizmet Üretim Giderleri',
    accountClass: 7,
    accountType: 'COST',
    parentCode: '740',
    level: 2,
    isPostable: true,
  },
  {
    code: '760',
    name: 'Pazarlama Satış ve Dağıtım Giderleri',
    accountClass: 7,
    accountType: 'EXPENSE',
    parentCode: null,
    level: 1,
    isPostable: false,
  },
  {
    code: '760.01',
    name: 'Kargo, Nakliye ve Dağıtım Giderleri',
    accountClass: 7,
    accountType: 'EXPENSE',
    parentCode: '760',
    level: 2,
    isPostable: true,
  },
  {
    code: '770',
    name: 'Genel Yönetim Giderleri',
    accountClass: 7,
    accountType: 'EXPENSE',
    parentCode: null,
    level: 1,
    isPostable: false,
  },
  {
    code: '770.01',
    name: 'Ofis, Kırtasiye ve İdari Giderler',
    accountClass: 7,
    accountType: 'EXPENSE',
    parentCode: '770',
    level: 2,
    isPostable: true,
  },
  {
    code: '770.02',
    name: 'Haberleşme, Yazılım ve Danışmanlık Giderleri',
    accountClass: 7,
    accountType: 'EXPENSE',
    parentCode: '770',
    level: 2,
    isPostable: true,
  },
  {
    code: '770.03',
    name: 'Yakıt, Ulaşım ve Seyahat Giderleri',
    accountClass: 7,
    accountType: 'EXPENSE',
    parentCode: '770',
    level: 2,
    isPostable: true,
  },
];

export const TDHP_DEFAULT_BY_CODE: ReadonlyMap<string, TdhpDefaultAccountTemplate> = new Map(
  TDHP_DEFAULT_CATALOG.map((item) => [item.code, item]),
);

export function deriveAccountClassFromCode(code: string): number {
  const firstDigit = Number(code.charAt(0));
  if (!Number.isInteger(firstDigit) || firstDigit < 1 || firstDigit > 9) {
    throw new Error(`Geçersiz TDHP hesap sınıfı: ${code}`);
  }
  return firstDigit;
}

export function deriveAccountLevelFromCode(code: string): number {
  return code.split('.').length;
}

export function deriveParentCode(code: string): string | null {
  const parts = code.split('.');
  if (parts.length <= 1) {
    return null;
  }
  return parts.slice(0, -1).join('.');
}

export function deriveAccountTypeFromClass(accountClass: number, code?: string): AccountType {
  if (
    code &&
    (code.startsWith('610') ||
      code.startsWith('611') ||
      code.startsWith('612') ||
      code.startsWith('62') ||
      code.startsWith('63') ||
      code.startsWith('65') ||
      code.startsWith('66') ||
      code.startsWith('68'))
  ) {
    return 'EXPENSE';
  }
  switch (accountClass) {
    case 1:
    case 2:
      return 'ASSET';
    case 3:
    case 4:
      return 'LIABILITY';
    case 5:
      return 'EQUITY';
    case 6:
      return 'REVENUE';
    case 7:
      return code?.startsWith('740') ||
        code?.startsWith('710') ||
        code?.startsWith('720') ||
        code?.startsWith('730')
        ? 'COST'
        : 'EXPENSE';
    case 8:
      return 'COST';
    case 9:
      return 'OFF_BALANCE';
    default:
      throw new Error(`Geçersiz hesap sınıfı: ${accountClass}`);
  }
}

export function createDefaultCompanyAccountingSettings(
  tenantId: string,
  companyId: string,
  nowIso: string,
  updatedByUserId: string | null = null,
): CompanyAccountingSettings {
  return {
    tenantId,
    companyId,
    supplierParentAccountCode: '320.01',
    customerParentAccountCode: '120.01',
    counterpartyCodeStrategy: 'SEQUENTIAL_NUMERIC',
    counterpartyCodeDigits: 3,
    defaultCashAccountCode: '100.01',
    defaultBankAccountCode: '102.01',
    defaultPurchaseVatAccounts: {
      '1': '191.01',
      '10': '191.10',
      '20': '191.20',
    },
    defaultSalesVatAccounts: {
      '1': '391.01',
      '10': '391.10',
      '20': '391.20',
    },
    defaultWithholdingPayableAccountCode: '360.02',
    defaultSalesReturnAccountCode: '610.01',
    returnPurchaseVatMode: '391_ILAVE',
    unmatchedAccountBehavior: 'REQUIRE_MANUAL_SELECTION',
    smmmSignoffStatus: 'PENDING_SMMM_APPROVAL',
    updatedByUserId,
    updatedAt: nowIso,
  };
}

export function buildInitialTenantChartFromTdhp(
  tenantId: string,
  companyId: string,
  actorUserId: string | null,
  nowIso: string,
  validFromPeriodYm = '2026-01',
): ChartOfAccountsEntry[] {
  return TDHP_DEFAULT_CATALOG.map((tpl) => ({
    id: randomUUID(),
    tenantId,
    companyId,
    code: tpl.code,
    name: tpl.name,
    accountClass: tpl.accountClass,
    accountType: tpl.accountType,
    parentCode: tpl.parentCode,
    level: tpl.level,
    isPostable: tpl.isPostable,
    isActive: true,
    validFromPeriodYm,
    validToPeriodYm: null,
    source: 'TDHP_DEFAULT',
    isCustomized: false,
    defaultTemplateVersion: TDHP_TEMPLATE_VERSION,
    defaultTemplateCode: tpl.code,
    currency: 'TRY',
    createdByUserId: actorUserId,
    updatedByUserId: actorUserId,
    createdAt: nowIso,
    updatedAt: nowIso,
  }));
}

export function diffChartWithTdhpDefaults(
  tenantAccounts: ReadonlyArray<ChartOfAccountsEntry>,
): ChartOfAccountsCustomizationDiff {
  const tenantByCode = new Map(tenantAccounts.map((acc) => [acc.code, acc]));

  let tdhpDefaultUnmodifiedCount = 0;
  let tdhpCustomizedCount = 0;
  let importedFromTargetProgramCount = 0;
  let tenantCustomOnlyCount = 0;
  const customizedAccounts: ChartOfAccountsCustomizationDiff['customizedAccounts'] = [];

  for (const acc of tenantAccounts) {
    const tpl = TDHP_DEFAULT_BY_CODE.get(acc.code) ?? null;
    if (acc.source === 'IMPORTED_TARGET_PROGRAM') {
      importedFromTargetProgramCount += 1;
      customizedAccounts.push({
        code: acc.code,
        tenantName: acc.name,
        tdhpDefaultName: tpl?.name ?? null,
        source: acc.source,
        isActive: acc.isActive,
      });
    } else if (acc.source === 'TDHP_DEFAULT' && !acc.isCustomized && tpl && tpl.name === acc.name) {
      tdhpDefaultUnmodifiedCount += 1;
    } else if (tpl) {
      tdhpCustomizedCount += 1;
      customizedAccounts.push({
        code: acc.code,
        tenantName: acc.name,
        tdhpDefaultName: tpl.name,
        source: acc.source,
        isActive: acc.isActive,
      });
    } else {
      tenantCustomOnlyCount += 1;
      customizedAccounts.push({
        code: acc.code,
        tenantName: acc.name,
        tdhpDefaultName: null,
        source: acc.source,
        isActive: acc.isActive,
      });
    }
  }

  const missingTdhpCoreCodes = TDHP_DEFAULT_CATALOG.filter(
    (tpl) => !tenantByCode.has(tpl.code),
  ).map((tpl) => tpl.code);

  customizedAccounts.sort((a, b) => a.code.localeCompare(b.code));

  return {
    templateVersion: TDHP_TEMPLATE_VERSION,
    totalTenantAccounts: tenantAccounts.length,
    tdhpDefaultUnmodifiedCount,
    tdhpCustomizedCount,
    importedFromTargetProgramCount,
    tenantCustomOnlyCount,
    missingTdhpCoreCodes,
    customizedAccounts,
  };
}

/**
 * Cari hesap kodu önerisini firma ayarlarına göre deterministik biçimde üretir.
 * Otomatik kart oluşturmaz; yalnızca kullanıcı onayına sunulacak aday kodu hesaplar.
 */
export function suggestNextCounterpartyAccountCode(params: {
  role: CounterpartyRole;
  taxNumber: string;
  settings: CompanyAccountingSettings;
  existingCounterparties: ReadonlyArray<CounterpartyCard>;
  existingChartAccounts: ReadonlyArray<ChartOfAccountsEntry>;
}): { parentAccountCode: string; suggestedAccountCode: string } {
  const parentAccountCode =
    params.role === 'CUSTOMER'
      ? params.settings.customerParentAccountCode
      : params.settings.supplierParentAccountCode;

  const occupiedCodes = new Set<string>();
  for (const cp of params.existingCounterparties) {
    occupiedCodes.add(cp.accountCode);
  }
  for (const acc of params.existingChartAccounts) {
    occupiedCodes.add(acc.code);
  }

  const digits = params.settings.counterpartyCodeDigits;
  if (params.settings.counterpartyCodeStrategy === 'TAX_NUMBER_SUFFIX') {
    const suffixLen = Math.min(digits, params.taxNumber.length);
    const suffix = params.taxNumber.slice(-suffixLen);
    const baseCandidate = `${parentAccountCode}.${suffix}`;
    if (!occupiedCodes.has(baseCandidate)) {
      return { parentAccountCode, suggestedAccountCode: baseCandidate };
    }
    // Çakışma varsa deterministik alt sıra ekle
    for (let i = 1; i <= 99; i += 1) {
      const candidate = `${baseCandidate}.${String(i).padStart(2, '0')}`;
      if (!occupiedCodes.has(candidate)) {
        return { parentAccountCode, suggestedAccountCode: candidate };
      }
    }
  }

  // SEQUENTIAL_NUMERIC
  const prefix = `${parentAccountCode}.`;
  let maxSeq = 0;
  for (const code of occupiedCodes) {
    if (!code.startsWith(prefix)) continue;
    const remainder = code.slice(prefix.length);
    if (/^\d+$/.test(remainder)) {
      const parsed = Number.parseInt(remainder, 10);
      if (Number.isSafeInteger(parsed) && parsed > maxSeq) {
        maxSeq = parsed;
      }
    }
  }

  let nextSeq = maxSeq + 1;
  while (occupiedCodes.has(`${parentAccountCode}.${String(nextSeq).padStart(digits, '0')}`)) {
    nextSeq += 1;
  }

  return {
    parentAccountCode,
    suggestedAccountCode: `${parentAccountCode}.${String(nextSeq).padStart(digits, '0')}`,
  };
}
