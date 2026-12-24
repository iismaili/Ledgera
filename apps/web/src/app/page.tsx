'use client';

import { useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import { DocumentsIcon, PlusIcon, SearchIcon } from '../components/ui/Icons';
import { UploadedDocBadge } from '../components/ui/StatusBadge';
import { formatDateTr, formatMoneyTr } from '../lib/invoice-parser';
import { useWorkspace } from '../lib/workspace-context';
import type { UploadedDocStatus } from '../lib/workspace-types';

type DateRangeFilter = 'all' | '7d' | '30d' | 'month';

function matchesDateRange(isoDate: string, range: DateRangeFilter): boolean {
  if (range === 'all') return true;
  const parsed = new Date(isoDate);
  if (Number.isNaN(parsed.getTime())) return true;
  const now = new Date();
  const diffDays = (now.getTime() - parsed.getTime()) / (1000 * 60 * 60 * 24);
  if (range === '7d') return diffDays <= 7;
  if (range === '30d') return diffDays <= 30;
  return parsed.getMonth() === now.getMonth() && parsed.getFullYear() === now.getFullYear();
}

export default function DashboardPage() {
  const router = useRouter();
  const { documents, journalEntries, setUploadModalOpen } = useWorkspace();

  const [dateRange, setDateRange] = useState<DateRangeFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | UploadedDocStatus>('all');

  const rangedDocs = useMemo(
    () => documents.filter((d) => matchesDateRange(d.invoiceDate || d.uploadedAt, dateRange)),
    [documents, dateRange],
  );

  const stats = useMemo(() => {
    const total = rangedDocs.length;
    const processing = rangedDocs.filter((d) => d.status === 'processing').length;
    const pendingReview = rangedDocs.filter((d) => d.status === 'pending_review').length;
    const accounted = journalEntries.length;
    return { total, processing, pendingReview, accounted };
  }, [rangedDocs, journalEntries.length]);

  const filteredDocs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return rangedDocs.filter((doc) => {
      if (statusFilter !== 'all' && doc.status !== statusFilter) {
        return false;
      }
      if (!q) return true;
      return (
        doc.fileName.toLowerCase().includes(q) ||
        doc.invoiceNo.toLowerCase().includes(q) ||
        doc.supplierName.toLowerCase().includes(q) ||
        doc.supplierTaxId.includes(q)
      );
    });
  }, [rangedDocs, searchQuery, statusFilter]);

  return (
    <div className="page-stack">
      <div className="page-header">
        <div className="page-header-copy">
          <h1>Genel Bakış</h1>
          <p className="page-subtitle">Muhasebe süreçlerinizi tek yerden yönetin.</p>
        </div>

        <div className="page-actions">
          <select
            aria-label="Tarih aralığı"
            className="select filter-select"
            value={dateRange}
            onChange={(e) => setDateRange(e.target.value as DateRangeFilter)}
          >
            <option value="all">Tüm Zamanlar</option>
            <option value="7d">Son 7 Gün</option>
            <option value="30d">Son 30 Gün</option>
            <option value="month">Bu Ay</option>
          </select>

          <button
            type="button"
            className="btn btn-primary"
            onClick={() => setUploadModalOpen(true)}
          >
            <PlusIcon />
            <span>Yeni Belge Yükle</span>
          </button>
        </div>
      </div>

      <section className="kpi-grid" aria-label="Özet göstergeler">
        <article className="kpi-card">
          <span className="kpi-label">Toplam Belge</span>
          <span className="kpi-value">{stats.total}</span>
          <span className="kpi-meta">Yüklenen fatura ve belgeler</span>
        </article>

        <article className="kpi-card">
          <span className="kpi-label">İşlem Bekleyen</span>
          <span className="kpi-value">{stats.processing}</span>
          <span className="kpi-meta">Sırada bekleyen</span>
        </article>

        <article className="kpi-card">
          <span className="kpi-label">Onay Bekleyen</span>
          <span className="kpi-value">{stats.pendingReview}</span>
          <span className="kpi-meta">İncelemede</span>
        </article>

        <article className="kpi-card">
          <span className="kpi-label">Muhasebeleştirilen</span>
          <span className="kpi-value">{stats.accounted}</span>
          <span className={stats.accounted > 0 ? 'kpi-meta kpi-meta-positive' : 'kpi-meta'}>
            Yevmiye fişi oluşturulan
          </span>
        </article>
      </section>

      <section className="card" aria-labelledby="recent-title">
        <div className="card-section-header">
          <h2 id="recent-title">Son İşlemler</h2>

          <div className="row-wrap">
            <div className="search-box">
              <span className="search-box-icon">
                <SearchIcon />
              </span>
              <input
                type="search"
                aria-label="Belge veya firma ara"
                className="input input-compact"
                placeholder="Ara"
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
              <option value="all">Filtre: Tümü</option>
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
            <div className="stack-xs">
              <strong className="text-sm">
                {documents.length === 0 ? 'Henüz belge yüklenmedi' : 'Eşleşen belge bulunamadı'}
              </strong>
              <p className="text-xs muted">
                {documents.length === 0
                  ? 'İlk faturanızı yükleyerek belge inceleme ve muhasebe kaydına başlayabilirsiniz.'
                  : 'Arama veya filtre kriterlerinizi değiştirerek tekrar deneyin.'}
              </p>
            </div>
            {documents.length === 0 ? (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => setUploadModalOpen(true)}
              >
                <PlusIcon size={14} />
                <span>Yeni Belge Yükle</span>
              </button>
            ) : null}
          </div>
        ) : (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Belge Adı</th>
                  <th scope="col">Firma</th>
                  <th scope="col">Belge Tarihi</th>
                  <th scope="col" className="text-right">
                    Tutar
                  </th>
                  <th scope="col">Durum</th>
                </tr>
              </thead>
              <tbody>
                {filteredDocs.map((doc) => (
                  <tr
                    key={doc.id}
                    className="row-clickable"
                    onClick={() => router.push(`/review?id=${encodeURIComponent(doc.id)}`)}
                  >
                    <th scope="row" className="font-medium">
                      {doc.invoiceNo || doc.fileName}
                    </th>
                    <td>{doc.supplierName || '—'}</td>
                    <td className="tabular">{formatDateTr(doc.invoiceDate)}</td>
                    <td className="text-right tabular font-medium">
                      {formatMoneyTr(doc.grandTotal, doc.currency)}
                    </td>
                    <td>
                      <UploadedDocBadge status={doc.status} />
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
