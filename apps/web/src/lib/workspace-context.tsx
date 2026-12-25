'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  buildJournalLinesFromDocument,
  detectFileFormat,
  parseUblTrXml,
  resolveAccountsForDocument,
  todayIsoDate,
  type ParsedInvoiceResult,
} from './invoice-parser';
import { requestDocumentOcr } from './ocr-client';
import {
  clearAllWorkspaceStorage,
  deleteDocumentFileBlob,
  loadDocumentFileBlob,
  loadWorkspaceState,
  saveDocumentFileBlob,
  saveWorkspaceState,
} from './workspace-storage';
import {
  createEmptyWorkspaceState,
  type ChartAccount,
  type JournalEntry,
  type JournalEntryLine,
  type PersistedWorkspaceState,
  type UploadedDocument,
  type VendorRule,
  type WorkspaceProfile,
} from './workspace-types';

const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

export interface UploadOutcome {
  readonly added: readonly UploadedDocument[];
  readonly errors: readonly string[];
}

interface WorkspaceContextValue {
  readonly hydrated: boolean;
  readonly profile: WorkspaceProfile;
  readonly documents: readonly UploadedDocument[];
  readonly journalEntries: readonly JournalEntry[];
  readonly accounts: readonly ChartAccount[];
  readonly rules: readonly VendorRule[];
  readonly uploadModalOpen: boolean;
  readonly setUploadModalOpen: (open: boolean) => void;
  readonly uploadFiles: (files: readonly File[]) => Promise<UploadOutcome>;
  readonly reanalyzeDocument: (docId: string) => Promise<{ ok: boolean; message: string }>;
  readonly updateDocument: (docId: string, patch: Partial<UploadedDocument>) => void;
  readonly deleteDocument: (docId: string) => Promise<void>;
  readonly createJournalFromDocument: (docId: string) => JournalEntry | null;
  readonly reopenDocument: (docId: string) => void;
  readonly addManualJournalEntry: (input: {
    date: string;
    description: string;
    currency: string;
    lines: readonly JournalEntryLine[];
  }) => JournalEntry;
  readonly markEntriesExported: (entryIds: readonly string[]) => void;
  readonly deleteJournalEntry: (entryId: string) => void;
  readonly addAccount: (account: ChartAccount) => boolean;
  readonly deleteAccount: (code: string) => void;
  readonly addRule: (rule: Omit<VendorRule, 'id'>) => void;
  readonly deleteRule: (ruleId: string) => void;
  readonly updateProfile: (patch: Partial<WorkspaceProfile>) => void;
  readonly exportWorkspaceBackup: () => string;
  readonly importWorkspaceBackup: (rawJson: string) => boolean;
  readonly resetAllData: () => Promise<void>;
  readonly loadDocumentBlob: (documentId: string) => Promise<Blob | null>;
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

function buildDocFieldsFromParsed(
  parsed: ParsedInvoiceResult | null,
  fileName: string,
  rules: readonly VendorRule[],
  profile: WorkspaceProfile,
) {
  const direction = parsed?.direction ?? 'purchase';
  const supplierTaxId = parsed?.supplierTaxId ?? '';
  const accs = resolveAccountsForDocument(
    { direction, supplierTaxId, vatRate: parsed?.lineItems[0]?.vatRate },
    rules,
    profile,
  );
  return {
    direction,
    supplierName: parsed?.supplierName ?? '',
    supplierTaxId,
    invoiceNo: parsed?.invoiceNo || fileName.replace(/\.[^.]+$/, ''),
    invoiceDate: parsed?.invoiceDate ?? todayIsoDate(),
    currency: parsed?.currency ?? profile.defaultCurrency,
    lineItems: parsed?.lineItems ?? [
      {
        id: 'line-1',
        description: '',
        quantity: '1',
        unitPrice: '0.00',
        vatRate: '20',
        lineTotal: '0.00',
      },
    ],
    subtotal: parsed?.subtotal ?? '0.00',
    vatTotal: parsed?.vatTotal ?? '0.00',
    grandTotal: parsed?.grandTotal ?? '0.00',
    ...accs,
    extractedText: parsed?.extractedText,
  };
}

function makeId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<PersistedWorkspaceState>(() => createEmptyWorkspaceState());
  const [hydrated, setHydrated] = useState(false);
  const [uploadModalOpen, setUploadModalOpen] = useState(false);
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    let active = true;
    void loadWorkspaceState().then((loaded) => {
      if (!active) return;
      setState(loaded);
      setHydrated(true);
    });
    return () => {
      active = false;
    };
  }, []);

  const commitState = useCallback(
    (updater: (prev: PersistedWorkspaceState) => PersistedWorkspaceState) => {
      setState((prev) => {
        const next = updater(prev);
        void saveWorkspaceState(next);
        return next;
      });
    },
    [],
  );

  const uploadFiles = useCallback(
    async (files: readonly File[]): Promise<UploadOutcome> => {
      const added: UploadedDocument[] = [];
      const errors: string[] = [];
      const current = stateRef.current;

      for (const file of files) {
        if (file.size === 0) {
          errors.push(`${file.name}: Boş dosya yüklenemez.`);
          continue;
        }
        if (file.size > MAX_UPLOAD_BYTES) {
          errors.push(`${file.name}: Dosya 20 MB sınırını aşıyor.`);
          continue;
        }

        const format = detectFileFormat(file);
        if (!format) {
          errors.push(`${file.name}: Yalnızca XML, PDF, JPG, PNG veya WebP yüklenebilir.`);
          continue;
        }

        const id = makeId('doc');
        const uploadedAt = new Date().toISOString();

        try {
          if (format === 'xml') {
            const rawXml = await file.text();
            const parsed = parseUblTrXml(rawXml, current.profile.taxId);
            const docRecord: UploadedDocument = {
              id,
              fileName: file.name,
              mimeType: file.type || 'application/xml',
              format: 'xml',
              fileSizeBytes: file.size,
              uploadedAt,
              status: 'pending_review',
              extractionSource: 'xml',
              ...buildDocFieldsFromParsed(parsed, file.name, current.rules, current.profile),
              xmlText: rawXml,
            };
            await saveDocumentFileBlob(id, file);
            added.push(docRecord);
          } else {
            const isImage = format === 'image';
            const ocrOutcome = await requestDocumentOcr(file, file.name, {
              isImage,
              rotation: 0,
              ownCompanyTaxId: current.profile.taxId,
            });
            const parsed = ocrOutcome.ok ? ocrOutcome.parsed : null;
            const docRecord: UploadedDocument = {
              id,
              fileName: file.name,
              mimeType: isImage ? file.type || 'image/jpeg' : 'application/pdf',
              format,
              fileSizeBytes: file.size,
              uploadedAt,
              status: 'pending_review',
              extractionSource: parsed && ocrOutcome.ok ? ocrOutcome.source : 'manual',
              ...buildDocFieldsFromParsed(parsed, file.name, current.rules, current.profile),
              ocrConfidence: ocrOutcome.ok ? ocrOutcome.confidence : undefined,
              ocrWarnings: ocrOutcome.ok
                ? ocrOutcome.warnings.length > 0
                  ? ocrOutcome.warnings
                  : undefined
                : [ocrOutcome.error],
              ...(isImage ? { previewRotation: 0 as const } : {}),
            };
            await saveDocumentFileBlob(id, file);
            added.push(docRecord);
          }
        } catch (err) {
          errors.push(`${file.name}: ${err instanceof Error ? err.message : 'Dosya işlenemedi.'}`);
        }
      }

      if (added.length > 0) {
        commitState((prev) => ({
          ...prev,
          documents: [...added, ...prev.documents],
        }));
      }

      return { added, errors };
    },
    [commitState],
  );

  const updateDocument = useCallback(
    (docId: string, patch: Partial<UploadedDocument>) => {
      commitState((prev) => ({
        ...prev,
        documents: prev.documents.map((doc) => (doc.id === docId ? { ...doc, ...patch } : doc)),
      }));
    },
    [commitState],
  );

  const reanalyzeDocument = useCallback(
    async (docId: string): Promise<{ ok: boolean; message: string }> => {
      const cur = stateRef.current;
      const doc = cur.documents.find((d) => d.id === docId);
      if (!doc || doc.format === 'xml') {
        return { ok: false, message: 'Bu belge yeniden OCR analizine uygun değil.' };
      }
      const blob = await loadDocumentFileBlob(docId);
      if (!blob) {
        return { ok: false, message: 'Orijinal dosya bulunamadı; belgeyi yeniden yükleyin.' };
      }
      const res = await requestDocumentOcr(blob, doc.fileName, {
        isImage: doc.format === 'image',
        rotation: doc.previewRotation ?? 0,
        ownCompanyTaxId: cur.profile.taxId,
      });
      if (!res.ok || !res.parsed) {
        const msg = res.ok ? 'Belgeden okunabilir metin çıkarılamadı.' : res.error;
        updateDocument(docId, {
          ocrConfidence: res.ok ? res.confidence : undefined,
          ocrWarnings: [msg],
        });
        return { ok: false, message: msg };
      }
      updateDocument(docId, {
        extractionSource: res.source,
        ...buildDocFieldsFromParsed(res.parsed, doc.fileName, cur.rules, cur.profile),
        ocrConfidence: res.confidence,
        ocrWarnings: res.warnings.length > 0 ? res.warnings : undefined,
      });
      return {
        ok: true,
        message: `Belge analiz edildi (güven: %${res.confidence}).`,
      };
    },
    [updateDocument],
  );

  const deleteDocument = useCallback(
    async (docId: string) => {
      await deleteDocumentFileBlob(docId);
      commitState((prev) => ({
        ...prev,
        documents: prev.documents.filter((doc) => doc.id !== docId),
      }));
    },
    [commitState],
  );

  const createJournalFromDocument = useCallback(
    (docId: string): JournalEntry | null => {
      const current = stateRef.current;
      const doc = current.documents.find((d) => d.id === docId);
      if (!doc) {
        return null;
      }
      const built = buildJournalLinesFromDocument(doc, current.accounts);
      if (!built.balanced || built.lines.length < 2) {
        return null;
      }

      const year = (doc.invoiceDate || todayIsoDate()).slice(0, 4);
      const seq = current.nextVoucherSeq;
      const voucherNo = `FİŞ-${year}-${String(seq).padStart(4, '0')}`;
      const entryId = makeId('je');
      const entry: JournalEntry = {
        id: entryId,
        voucherNo,
        date: doc.invoiceDate || todayIsoDate(),
        documentId: doc.id,
        documentName: doc.invoiceNo || doc.fileName,
        description:
          [doc.supplierName || doc.fileName, doc.invoiceNo].filter(Boolean).join(' — ') ||
          'Fatura Kaydı',
        status: 'approved',
        currency: doc.currency || current.profile.defaultCurrency,
        lines: built.lines,
        createdAt: new Date().toISOString(),
      };

      commitState((prev) => ({
        ...prev,
        nextVoucherSeq: prev.nextVoucherSeq + 1,
        journalEntries: [entry, ...prev.journalEntries],
        documents: prev.documents.map((d) =>
          d.id === docId ? { ...d, status: 'approved', journalEntryId: entryId } : d,
        ),
      }));

      return entry;
    },
    [commitState],
  );

  const addManualJournalEntry = useCallback(
    (input: {
      date: string;
      description: string;
      currency: string;
      lines: readonly JournalEntryLine[];
    }): JournalEntry => {
      const current = stateRef.current;
      const year = (input.date || todayIsoDate()).slice(0, 4);
      const seq = current.nextVoucherSeq;
      const entry: JournalEntry = {
        id: makeId('je'),
        voucherNo: `FİŞ-${year}-${String(seq).padStart(4, '0')}`,
        date: input.date || todayIsoDate(),
        description: input.description.trim() || 'Manuel Yevmiye Fişi',
        status: 'approved',
        currency: input.currency || current.profile.defaultCurrency,
        lines: input.lines,
        createdAt: new Date().toISOString(),
      };

      commitState((prev) => ({
        ...prev,
        nextVoucherSeq: prev.nextVoucherSeq + 1,
        journalEntries: [entry, ...prev.journalEntries],
      }));

      return entry;
    },
    [commitState],
  );

  const reopenDocument = useCallback(
    (docId: string) => {
      commitState((prev) => {
        const target = prev.documents.find((d) => d.id === docId);
        if (!target) return prev;
        return {
          ...prev,
          journalEntries: target.journalEntryId
            ? prev.journalEntries.filter((e) => e.id !== target.journalEntryId)
            : prev.journalEntries,
          documents: prev.documents.map((d) =>
            d.id === docId ? { ...d, status: 'pending_review', journalEntryId: undefined } : d,
          ),
        };
      });
    },
    [commitState],
  );

  const markEntriesExported = useCallback(
    (entryIds: readonly string[]) => {
      const idSet = new Set(entryIds);
      commitState((prev) => ({
        ...prev,
        journalEntries: prev.journalEntries.map((entry) =>
          idSet.has(entry.id) ? { ...entry, status: 'exported' } : entry,
        ),
      }));
    },
    [commitState],
  );

  const deleteJournalEntry = useCallback(
    (entryId: string) => {
      commitState((prev) => ({
        ...prev,
        journalEntries: prev.journalEntries.filter((entry) => entry.id !== entryId),
      }));
    },
    [commitState],
  );

  const addAccount = useCallback(
    (account: ChartAccount): boolean => {
      const cleanCode = account.code.trim();
      const cleanName = account.name.trim();
      if (!cleanCode || !cleanName) {
        return false;
      }
      if (stateRef.current.accounts.some((a) => a.code === cleanCode)) {
        return false;
      }
      commitState((prev) => ({
        ...prev,
        accounts: [...prev.accounts, { ...account, code: cleanCode, name: cleanName }].sort(
          (a, b) => a.code.localeCompare(b.code, 'tr'),
        ),
      }));
      return true;
    },
    [commitState],
  );

  const deleteAccount = useCallback(
    (code: string) => {
      commitState((prev) => ({
        ...prev,
        accounts: prev.accounts.filter((a) => a.code !== code),
      }));
    },
    [commitState],
  );

  const addRule = useCallback(
    (rule: Omit<VendorRule, 'id'>) => {
      const created: VendorRule = { ...rule, id: makeId('rule') };
      commitState((prev) => ({
        ...prev,
        rules: [created, ...prev.rules],
      }));
    },
    [commitState],
  );

  const deleteRule = useCallback(
    (ruleId: string) => {
      commitState((prev) => ({
        ...prev,
        rules: prev.rules.filter((r) => r.id !== ruleId),
      }));
    },
    [commitState],
  );

  const updateProfile = useCallback(
    (patch: Partial<WorkspaceProfile>) => {
      commitState((prev) => ({
        ...prev,
        profile: { ...prev.profile, ...patch },
      }));
    },
    [commitState],
  );

  const exportWorkspaceBackup = useCallback(() => {
    return JSON.stringify(stateRef.current, null, 2);
  }, []);

  const importWorkspaceBackup = useCallback(
    (rawJson: string): boolean => {
      try {
        const parsed = JSON.parse(rawJson) as Partial<PersistedWorkspaceState>;
        if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.documents)) {
          return false;
        }
        const base = createEmptyWorkspaceState();
        const next: PersistedWorkspaceState = {
          profile: { ...base.profile, ...(parsed.profile ?? {}) },
          documents: parsed.documents,
          journalEntries: Array.isArray(parsed.journalEntries) ? parsed.journalEntries : [],
          accounts:
            Array.isArray(parsed.accounts) && parsed.accounts.length > 0
              ? parsed.accounts
              : base.accounts,
          rules: Array.isArray(parsed.rules) ? parsed.rules : [],
          nextVoucherSeq:
            typeof parsed.nextVoucherSeq === 'number' && parsed.nextVoucherSeq >= 1
              ? parsed.nextVoucherSeq
              : 1,
        };
        commitState(() => next);
        return true;
      } catch {
        return false;
      }
    },
    [commitState],
  );

  const resetAllData = useCallback(async () => {
    await clearAllWorkspaceStorage();
    setState(createEmptyWorkspaceState());
  }, []);

  const loadDocumentBlob = useCallback((documentId: string) => {
    return loadDocumentFileBlob(documentId);
  }, []);

  const value = useMemo<WorkspaceContextValue>(
    () => ({
      hydrated,
      profile: state.profile,
      documents: state.documents,
      journalEntries: state.journalEntries,
      accounts: state.accounts,
      rules: state.rules,
      uploadModalOpen,
      setUploadModalOpen,
      uploadFiles,
      reanalyzeDocument,
      updateDocument,
      deleteDocument,
      createJournalFromDocument,
      reopenDocument,
      addManualJournalEntry,
      markEntriesExported,
      deleteJournalEntry,
      addAccount,
      deleteAccount,
      addRule,
      deleteRule,
      updateProfile,
      exportWorkspaceBackup,
      importWorkspaceBackup,
      resetAllData,
      loadDocumentBlob,
    }),
    [
      hydrated,
      state,
      uploadModalOpen,
      uploadFiles,
      reanalyzeDocument,
      updateDocument,
      deleteDocument,
      createJournalFromDocument,
      reopenDocument,
      addManualJournalEntry,
      markEntriesExported,
      deleteJournalEntry,
      addAccount,
      deleteAccount,
      addRule,
      deleteRule,
      updateProfile,
      exportWorkspaceBackup,
      importWorkspaceBackup,
      resetAllData,
      loadDocumentBlob,
    ],
  );

  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

export function useWorkspace(): WorkspaceContextValue {
  const ctx = useContext(WorkspaceContext);
  if (!ctx) {
    throw new Error('useWorkspace yalnızca WorkspaceProvider içinde kullanılabilir.');
  }
  return ctx;
}
