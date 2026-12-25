'use client';

import { useRouter } from 'next/navigation';
import { useMemo, useState, type DragEvent } from 'react';
import {
  DocumentsIcon,
  PlusIcon,
  SearchIcon,
  TrashIcon,
  UploadIcon,
} from '../../components/ui/Icons';
import { UploadedDocBadge } from '../../components/ui/StatusBadge';
import { formatDateTr, formatMoneyTr } from '../../lib/invoice-parser';
import { useWorkspace } from '../../lib/workspace-context';
import type { UploadedDocStatus } from '../../lib/workspace-types';

const formatFileSize = (bytes: number) =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1048576
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${(bytes / 1048576).toFixed(2)} MB`;

export default function DocumentsPage() {
  const router = useRouter();
  const { documents, uploadFiles, deleteDocument, setUploadModalOpen } = useWorkspace();
  const [dragging, setDragging] = useState(false);
  const [analyzingDrop, setAnalyzingDrop] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | UploadedDocStatus>('all');

  async function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragging(false);
    const list = event.dataTransfer.files;
    if (!list || list.length === 0) return;
    setAnalyzingDrop(true);
    try {
      const outcome = await uploadFiles(Array.from(list));
      if (outcome.added.length === 1 && outcome.errors.length === 0) {
        router.push(`/review?id=${encodeURIComponent(outcome.added[0]!.id)}`);
      }
    } finally {
      setAnalyzingDrop(false);
    }
  }

  const filteredDocs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return documents.filter((doc) => {
      if (statusFilter !== 'all' && doc.status !== statusFilter) return false;
      if (!q) return true;
      return (
        doc.fileName.toLowerCase().includes(q) ||
        doc.invoiceNo.toLowerCase().includes(q) ||
        doc.supplierName.toLowerCase().includes(q) ||
        doc.supplierTaxId.includes(q)
      );
    });
  }, [documents, searchQuery, statusFilter]);

  return (
    <div className="page-stack">
      <div className="page-header">
        <div className="page-header-copy">
          <h1>Belgeler</h1>
          <p className="page-subtitle">Faturalarınızı yükleyin ve incelemeye alın.</p>
        </div>
        <button type="button" className="btn btn-primary" onClick={() => setUploadModalOpen(true)}>
          <PlusIcon />
          <span>Yeni Belge Yükle</span>
        </button>
      </div>

      <div
        className={dragging ? 'dropzone dropzone-active' : 'dropzone'}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => void handleDrop(e)}
        onClick={() => setUploadModalOpen(true)}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setUploadModalOpen(true);
          }
        }}
      >
        <div className="empty-state-icon">
          <UploadIcon size={22} />
        </div>
        <div className="stack-xs">
          <span className="font-semibold text-sm">
            {analyzingDrop
              ? 'Belge analiz ediliyor (OCR)...'
              : 'Faturalarınızı buraya sürükleyin veya dosya seçin'}
          </span>
          <span className="text-xs muted">
            UBL-TR XML (e-Fatura / e-Arşiv), PDF, JPG, PNG, WebP · Maks. 20 MB
          </span>
        </div>
      </div>

      <section className="card" aria-labelledby="docs-table-title">
        <div className="card-section-header">
          <h2 id="docs-table-title">Yüklenen Belgeler ({filteredDocs.length})</h2>
          <div className="row-wrap">
            <div className="search-box">
              <span className="search-box-icon">
                <SearchIcon />
              </span>
              <input
                type="search"
                aria-label="Belge ara"
                className="input input-compact"
                placeholder="Belge no, firma veya VKN ara"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>
            <select
              aria-label="Durum filtresi"
              className="select input-compact filter-select"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as 'all' | UploadedDocStatus)}
            >
              <option value="all">Tümü</option>
              <option value="pending_review">Bekliyor</option>
              <option value="approved">Onaylandı</option>
              <option value="rejected">Reddedildi</option>
            </select>
          </div>
        </div>

        {filteredDocs.length === 0 ? (
          <div className="empty-state">
            <div className="empty-state-icon">
              <DocumentsIcon size={22} />
            </div>
            <strong className="text-sm">
              {documents.length === 0 ? 'Yüklenmiş belge yok' : 'Sonuç bulunamadı'}
            </strong>
            <p className="text-xs muted">
              {documents.length === 0
                ? 'Yukarıdaki alandan XML, PDF veya görsel faturanızı yükleyin.'
                : 'Farklı bir arama terimi veya filtre seçin.'}
            </p>
          </div>
        ) : (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Belge</th>
                  <th scope="col">Firma</th>
                  <th scope="col">Tarih</th>
                  <th scope="col">Biçim</th>
                  <th scope="col" className="text-right">
                    Tutar
                  </th>
                  <th scope="col">Durum</th>
                  <th scope="col" className="text-right">
                    İşlem
                  </th>
                </tr>
              </thead>
              <tbody>
                {filteredDocs.map((doc) => (
                  <tr key={doc.id}>
                    <th scope="row">
                      <div className="stack-xs">
                        <span className="font-medium">{doc.invoiceNo || doc.fileName}</span>
                        <span className="text-xs muted">
                          {doc.fileName} · {formatFileSize(doc.fileSizeBytes)}
                        </span>
                      </div>
                    </th>
                    <td>{doc.supplierName || '—'}</td>
                    <td className="tabular">{formatDateTr(doc.invoiceDate)}</td>
                    <td className="text-xs muted">{doc.format.toUpperCase()}</td>
                    <td className="text-right tabular font-medium">
                      {formatMoneyTr(doc.grandTotal, doc.currency)}
                    </td>
                    <td>
                      <UploadedDocBadge status={doc.status} />
                    </td>
                    <td className="text-right">
                      <div className="row-end">
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => router.push(`/review?id=${encodeURIComponent(doc.id)}`)}
                        >
                          İncele
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          aria-label={`${doc.fileName} belgesini sil`}
                          onClick={() => void deleteDocument(doc.id)}
                        >
                          <TrashIcon size={15} />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
