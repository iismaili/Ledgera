export type UploadedDocFormat = 'xml' | 'pdf' | 'image';

export type UploadedDocStatus = 'processing' | 'pending_review' | 'approved' | 'rejected';

export type InvoiceDirection = 'purchase' | 'sale';

export type ExtractionSource = 'xml' | 'pdf_text' | 'ocr' | 'manual';

export interface InvoiceLineItem {
  readonly id: string;
  readonly description: string;
  readonly quantity: string;
  readonly unitPrice: string;
  readonly vatRate: string;
  readonly lineTotal: string;
}

export interface UploadedDocument {
  readonly id: string;
  readonly fileName: string;
  readonly mimeType: string;
  readonly format: UploadedDocFormat;
  readonly fileSizeBytes: number;
  readonly uploadedAt: string;
  readonly status: UploadedDocStatus;
  readonly direction: InvoiceDirection;
  readonly extractionSource: ExtractionSource;
  readonly supplierName: string;
  readonly supplierTaxId: string;
  readonly invoiceNo: string;
  readonly invoiceDate: string;
  readonly currency: string;
  readonly lineItems: readonly InvoiceLineItem[];
  readonly subtotal: string;
  readonly vatTotal: string;
  readonly grandTotal: string;
  readonly expenseAccountCode: string;
  readonly vatAccountCode: string;
  readonly counterpartyAccountCode: string;
  readonly xmlText?: string;
  readonly extractedText?: string;
  readonly ocrConfidence?: number;
  readonly ocrWarnings?: readonly string[];
  readonly previewRotation?: 0 | 90 | 180 | 270;
  readonly notes?: string;
  readonly journalEntryId?: string;
}

export type JournalEntryStatus = 'draft' | 'approved' | 'exported';

export interface JournalEntryLine {
  readonly id: string;
  readonly accountCode: string;
  readonly accountName: string;
  readonly description: string;
  readonly debit: string;
  readonly credit: string;
}

export interface JournalEntry {
  readonly id: string;
  readonly voucherNo: string;
  readonly date: string;
  readonly documentId?: string;
  readonly documentName?: string;
  readonly description: string;
  readonly status: JournalEntryStatus;
  readonly currency: string;
  readonly lines: readonly JournalEntryLine[];
  readonly createdAt: string;
}

export type AccountCategory = 'varlik' | 'kaynak' | 'gelir' | 'gider' | 'vergi';

export interface ChartAccount {
  readonly code: string;
  readonly name: string;
  readonly category: AccountCategory;
}

export interface VendorRule {
  readonly id: string;
  readonly name: string;
  readonly taxId: string;
  readonly direction: InvoiceDirection;
  readonly expenseAccountCode: string;
  readonly vatAccountCode: string;
  readonly counterpartyAccountCode: string;
}

export interface WorkspaceProfile {
  readonly companyName: string;
  readonly taxId: string;
  readonly userName: string;
  readonly defaultCurrency: string;
  readonly defaultExpenseAccount: string;
  readonly defaultRevenueAccount: string;
  readonly defaultPurchaseVatAccount: string;
  readonly defaultSalesVatAccount: string;
  readonly defaultVendorAccount: string;
  readonly defaultCustomerAccount: string;
}

export interface PersistedWorkspaceState {
  readonly profile: WorkspaceProfile;
  readonly documents: readonly UploadedDocument[];
  readonly journalEntries: readonly JournalEntry[];
  readonly accounts: readonly ChartAccount[];
  readonly rules: readonly VendorRule[];
  readonly nextVoucherSeq: number;
}

/** Standart Türk Tekdüzen Hesap Planı (TDHP) temel hesapları — sentetik fatura/firma verisi değildir. */
export const DEFAULT_TDHP_ACCOUNTS: readonly ChartAccount[] = [
  { code: '100.01', name: 'Merkez Kasa', category: 'varlik' },
  { code: '102.01', name: 'Bankalar - Vadesiz TL', category: 'varlik' },
  { code: '120.01', name: 'Alıcılar', category: 'varlik' },
  { code: '150.01', name: 'İlk Madde ve Malzeme', category: 'varlik' },
  { code: '153.01', name: 'Ticari Mallar', category: 'varlik' },
  { code: '191.01', name: 'İndirilecek KDV (%1)', category: 'vergi' },
  { code: '191.10', name: 'İndirilecek KDV (%10)', category: 'vergi' },
  { code: '191.20', name: 'İndirilecek KDV (%20)', category: 'vergi' },
  { code: '320.01', name: 'Satıcılar', category: 'kaynak' },
  { code: '360.01', name: 'Ödenecek Vergi ve Fonlar', category: 'vergi' },
  { code: '391.20', name: 'Hesaplanan KDV (%20)', category: 'vergi' },
  { code: '600.01', name: 'Yurtiçi Satışlar', category: 'gelir' },
  { code: '740.01', name: 'Hizmet Üretim Maliyeti', category: 'gider' },
  { code: '760.01', name: 'Pazarlama Satış ve Dağıtım Giderleri', category: 'gider' },
  { code: '770.01', name: 'Genel Yönetim Giderleri', category: 'gider' },
];

export const DEFAULT_WORKSPACE_PROFILE: WorkspaceProfile = {
  companyName: 'Şirketim',
  taxId: '',
  userName: 'Kullanıcı',
  defaultCurrency: 'TRY',
  defaultExpenseAccount: '770.01',
  defaultRevenueAccount: '600.01',
  defaultPurchaseVatAccount: '191.20',
  defaultSalesVatAccount: '391.20',
  defaultVendorAccount: '320.01',
  defaultCustomerAccount: '120.01',
};

export function createEmptyWorkspaceState(): PersistedWorkspaceState {
  return {
    profile: DEFAULT_WORKSPACE_PROFILE,
    documents: [],
    journalEntries: [],
    accounts: DEFAULT_TDHP_ACCOUNTS,
    rules: [],
    nextVoucherSeq: 1,
  };
}
