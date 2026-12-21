'use client';

import Link from 'next/link';
import { useMemo } from 'react';
import { ConfidenceBadge, DocumentStatusBadge, StatusBadge } from '../components/ui/StatusBadge';
import { SYNTHETIC_DOCUMENTS } from '../lib/prototype-data';
import { useWorkspace } from '../lib/workspace-context';

const API_V1_PREFIX = '/api/v1';

export default function HomePage() {
  const { activeTenant, activeCompany } = useWorkspace();

  const companyDocs = useMemo(
    () =>
      SYNTHETIC_DOCUMENTS.filter(
        (doc) => doc.tenantId === activeTenant.id && doc.companyId === activeCompany.id,
      ),
    [activeTenant.id, activeCompany.id],
  );

  const stats = useMemo(() => {
    const draftReady = companyDocs.filter((d) => d.status === 'draft_ready').length;
    const needsReview = companyDocs.filter(
      (d) => d.status === 'validation_pending' || d.status === 'quota_paused',
    ).length;
    const bulkEligible = companyDocs.filter(
      (d) =>
        d.status === 'draft_ready' &&
        d.documentType !== 'e_dispatch' &&
        (d.direction === 'purchase' || d.direction === 'sale') &&
        d.overallConfidence >= 0.95 &&
        d.reviewReasons.length === 0,
    ).length;
    const noEntry = companyDocs.filter((d) => d.status === 'classified_no_entry').length;
    return { draftReady, needsReview, bulkEligible, noEntry };
  }, [companyDocs]);

  const quotaPct = Math.round(
    (activeCompany.quotaUsed / Math.max(1, activeCompany.quotaLimit)) * 100,
  );

  return (
    <div className="stack-lg">
      <div className="page-header">
        <div className="page-header-copy">
          <h1>Çalışma Alanı Genel Bakışı</h1>
          <p className="muted text-sm">
            {activeTenant.name} · <strong>{activeCompany.name}</strong> (VKN:{' '}
            <span className="mono">{activeCompany.taxId}</span>)
          </p>
        </div>
        <div className="page-actions">
          <Link href="/documents" className="btn btn-secondary">
            Belge Yükle &amp; Kuyruğu Aç
          </Link>
          <Link href="/review" className="btn btn-primary">
            İnceleme Kuyruğuna Başla
          </Link>
        </div>
      </div>

      {quotaPct >= 85 ? (
        <div className="banner banner-warning" role="status">
          <div className="stack-sm">
            <strong>AI/OCR Aylık Kotası Eşik Yakınında (%{quotaPct})</strong>
            <span>
              Ücretli Vision/LLM kademesi yalnızca eşik altı belgelerde tetiklenir; kota dolduğunda
              belgeler kaybolmaz, <span className="mono">quota_paused</span> durumunda manuel girişe
              açık kalır.
            </span>
          </div>
          <Link href="/documents" className="btn btn-secondary btn-sm">
            Kuyruktaki Belgeleri Gör
          </Link>
        </div>
      ) : null}

      <section aria-labelledby="kpi-heading" className="stack-sm">
        <h2 id="kpi-heading">Aktif Firma Kuyruk Özeti</h2>
        <div className="kpi-grid">
          <article className="card stack-sm">
            <span className="text-xs muted">Taslak Hazır (Onay Bekliyor)</span>
            <span className="kpi-value">{stats.draftReady}</span>
            <StatusBadge tone="info" symbol="◔" label="İnsan onayı zorunlu" />
          </article>
          <article className="card stack-sm">
            <span className="text-xs muted">Toplu Onaya Uygun (≥ %95)</span>
            <span className="kpi-value">{stats.bulkEligible}</span>
            <StatusBadge tone="success" symbol="✓" label="Sunucu tarafı yeniden doğrulanır" />
          </article>
          <article className="card stack-sm">
            <span className="text-xs muted">Doğrulama / Kota Bekleyen</span>
            <span className="kpi-value">{stats.needsReview}</span>
            <StatusBadge tone="warning" symbol="!" label="Tekil inceleme gerekli" />
          </article>
          <article className="card stack-sm">
            <span className="text-xs muted">İrsaliye (Fiş Üretilmez)</span>
            <span className="kpi-value">{stats.noEntry}</span>
            <StatusBadge tone="neutral" symbol="≡" label="ADR-0001 MVP sınırı" />
          </article>
        </div>
      </section>

      <section aria-labelledby="recent-docs-heading" className="card stack-md">
        <div className="card-header">
          <div>
            <h2 id="recent-docs-heading">Aktif Firmadaki Örnek Belgeler</h2>
            <p className="text-xs muted">
              Üst çubuktan farklı bir firma seçtiğinizde liste yalnızca yetkili firmanın verilerini
              gösterir.
            </p>
          </div>
          <Link href="/review" className="btn btn-secondary btn-sm">
            Yan Yana İncele →
          </Link>
        </div>

        <div
          className="table-wrapper"
          tabIndex={0}
          role="region"
          aria-labelledby="recent-docs-heading"
        >
          <table className="data-table data-table-responsive">
            <caption className="visually-hidden">
              Aktif firmaya ait son yüklenen sentetik belgeler
            </caption>
            <thead>
              <tr>
                <th scope="col">Belge No</th>
                <th scope="col">Karşı Taraf</th>
                <th scope="col">Tarih</th>
                <th scope="col" className="text-right">
                  Toplam
                </th>
                <th scope="col">Güven</th>
                <th scope="col">Durum</th>
              </tr>
            </thead>
            <tbody>
              {companyDocs.map((doc) => (
                <tr key={doc.id}>
                  <th scope="row" className="mono">
                    {doc.documentNo}
                  </th>
                  <td data-label="Karşı Taraf">{doc.counterpartyName}</td>
                  <td data-label="Tarih" className="mono">
                    {doc.issueDate}
                  </td>
                  <td data-label="Toplam" className="mono text-right">
                    {doc.totalAmount} {doc.currency}
                  </td>
                  <td data-label="Güven">
                    <ConfidenceBadge confidence={doc.overallConfidence} />
                  </td>
                  <td data-label="Durum">
                    <DocumentStatusBadge status={doc.status} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section aria-labelledby="architecture-notes-heading" className="card stack-sm">
        <h2 id="architecture-notes-heading">Sistem İlkeleri &amp; Prototip Rotaları</h2>
        <p className="text-sm muted">
          API: <span className="mono">{API_V1_PREFIX}</span> · Tenant/firma yetkisi sunucuda
          doğrulanır · Çıkarım yalnızca taslak üretir, insan onayı zorunludur · Önizlemede ham HTML
          yoktur.
        </p>
        <div className="row-wrap text-sm">
          <Link href="/documents">Belge Yükleme &amp; 500 Satırlı Kuyruk</Link>
          <span aria-hidden="true">·</span>
          <Link href="/review">Yan Yana İnceleme &amp; Toplu Onay</Link>
          <span aria-hidden="true">·</span>
          <Link href="/rules-export">Kural Dry-Run &amp; Export Profili</Link>
        </div>
      </section>
    </div>
  );
}
