import {
  createEmptyWorkspaceState,
  DEFAULT_TDHP_ACCOUNTS,
  DEFAULT_WORKSPACE_PROFILE,
  type PersistedWorkspaceState,
} from './workspace-types';

const DB_NAME = 'ledgera_workspace_db';
const STORE_STATE = 'workspace_state';
const STORE_FILES = 'document_files';
const STATE_KEY = 'primary';

function openDb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || !('indexedDB' in window)) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = window.indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_STATE)) db.createObjectStore(STORE_STATE);
        if (!db.objectStoreNames.contains(STORE_FILES)) db.createObjectStore(STORE_FILES);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function runIdb<T>(
  stores: string | string[],
  mode: IDBTransactionMode,
  fn: (tx: IDBTransaction) => IDBRequest<T> | void,
  fallback: T,
): Promise<T> {
  const db = await openDb();
  if (!db) return fallback;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(stores, mode);
      const req = fn(tx);
      if (req) {
        req.onsuccess = () => resolve((req.result as T | undefined) ?? fallback);
        req.onerror = () => resolve(fallback);
      } else {
        tx.oncomplete = () => resolve(fallback);
        tx.onerror = () => resolve(fallback);
      }
    } catch {
      resolve(fallback);
    }
  });
}

export async function loadWorkspaceState(): Promise<PersistedWorkspaceState> {
  const raw = await runIdb<Partial<PersistedWorkspaceState> | undefined>(
    STORE_STATE,
    'readonly',
    (tx) => tx.objectStore(STORE_STATE).get(STATE_KEY),
    undefined,
  );
  if (!raw) return createEmptyWorkspaceState();
  return {
    profile: { ...DEFAULT_WORKSPACE_PROFILE, ...(raw.profile ?? {}) },
    documents: Array.isArray(raw.documents) ? raw.documents : [],
    journalEntries: Array.isArray(raw.journalEntries) ? raw.journalEntries : [],
    accounts:
      Array.isArray(raw.accounts) && raw.accounts.length > 0 ? raw.accounts : DEFAULT_TDHP_ACCOUNTS,
    rules: Array.isArray(raw.rules) ? raw.rules : [],
    nextVoucherSeq: typeof raw.nextVoucherSeq === 'number' ? raw.nextVoucherSeq : 1,
  };
}

export const saveWorkspaceState = (state: PersistedWorkspaceState): Promise<void> =>
  runIdb<void>(
    STORE_STATE,
    'readwrite',
    (tx) => {
      tx.objectStore(STORE_STATE).put(state, STATE_KEY);
    },
    undefined,
  );

export const saveDocumentFileBlob = (documentId: string, file: Blob): Promise<void> =>
  runIdb<void>(
    STORE_FILES,
    'readwrite',
    (tx) => {
      tx.objectStore(STORE_FILES).put(file, documentId);
    },
    undefined,
  );

export const loadDocumentFileBlob = (documentId: string): Promise<Blob | null> =>
  runIdb<Blob | null>(
    STORE_FILES,
    'readonly',
    (tx) => tx.objectStore(STORE_FILES).get(documentId),
    null,
  );

export const deleteDocumentFileBlob = (documentId: string): Promise<void> =>
  runIdb<void>(
    STORE_FILES,
    'readwrite',
    (tx) => {
      tx.objectStore(STORE_FILES).delete(documentId);
    },
    undefined,
  );

export const clearAllWorkspaceStorage = (): Promise<void> =>
  runIdb<void>(
    [STORE_STATE, STORE_FILES],
    'readwrite',
    (tx) => {
      tx.objectStore(STORE_STATE).clear();
      tx.objectStore(STORE_FILES).clear();
    },
    undefined,
  );
