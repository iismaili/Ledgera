'use client';

import { useMemo, useState, type ChangeEvent } from 'react';
import { DataTable, type TableColumn } from '../../components/ui/DataTable';
import { ConfidenceBadge, DocumentStatusBadge, StatusBadge } from '../../components/ui/StatusBadge';
import { ToastBanner } from '../../components/ui/ToastBanner';
import {
  evaluateImagePreprocess,
  preprocessImageFileInBrowser,
  type ImagePreprocessAssessment,
  type RotationDegrees,
} from '../../lib/image-preprocess';
import { buildSyntheticBulkDocuments, type SyntheticBulkRow } from '../../lib/prototype-data';
import type { DocumentStatus } from '../../lib/prototype-types';
import { useWorkspace } from '../../lib/workspace-context';

interface UploadQueueItem {
  readonly id: string;
  readonly fileName: string;
  readonly stage: 'uploading' | 'queued' | 'partial_error' | 'quota_paused' | 'ready';
  readonly progressPct: number;
  readonly detail: string;
  readonly supportCode?: string;
}

const INITIAL_UPLOAD_QUEUE: readonly UploadQueueItem[] = [
  {
    id: 'up-1',
    fileName: 'aralik-efatura-paketi.zip (48/50 XML)',
    stage: 'partial_error',
    progressPct: 100,
    detail: '48 XML kuyrukta. 2 red: bozuk XML (XML_SYNTAX_ERROR) ve .exe (karantina).',
    supportCode: 'ERR-ZIP-PARTIAL-4802',
  },
  {
    id: 'up-2',
    fileName: 'toplu-tarama-kargo-12sayfa.pdf',
    stage: 'queued',
    progressPct: 68,
    detail: 'Kademe 2 yerel OCR kuyruğunda (tahmini 14 sn).',
  },
  {
    id: 'up-3',
    fileName: 'akaryakit-fisi-006.png',
    stage: 'quota_paused',
    progressPct: 100,
    detail: 'Vision kotası doldu; manuel giriş veya kota artırımı sonrası yeniden deneme açık.',
    supportCode: 'ERR-AI-QUOTA-PAUSED',
  },
];

function formatKb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export default function DocumentsPage() {
  const { activeCompany, announce } = useWorkspace();

  const [queueItems, setQueueItems] = useState<readonly UploadQueueItem[]>(INITIAL_UPLOAD_QUEUE);
  const [banner, setBanner] = useState<{
    tone: 'info' | 'warning' | 'danger' | 'success';
    title: string;
    message: string;
  } | null>(null);

  // İstemci tarafı görüntü ön işleme durumu
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [rotation, setRotation] = useState<RotationDegrees>(0);
  const [maxEdgePx, setMaxEdgePx] = useState<number>(2048);
  const [quality, setQuality] = useState<number>(0.82);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [actualOutputBytes, setActualOutputBytes] = useState<number | null>(null);
  const [simulatedMeta, setSimulatedMeta] = useState<{
    name: string;
    width: number;
    height: number;
    bytes: number;
  }>({
    name: 'sentetik-egik-fatura-4000x3000.jpg',
    width: 4000,
    height: 3000,
    bytes: 4_850_000,
  });

  const assessment: ImagePreprocessAssessment = useMemo(
    () =>
      evaluateImagePreprocess({
        width: simulatedMeta.width,
        height: simulatedMeta.height,
        bytes: simulatedMeta.bytes,
        rotation,
        targetMaxEdgePx: maxEdgePx,
        quality,
      }),
    [simulatedMeta, rotation, maxEdgePx, quality],
  );

  // Uzun tablo sanallaştırma / sayfalama prototipi (500 sentetik belge)
  const [tableMode, setTableMode] = useState<'virtualized' | 'paginated'>('virtualized');
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | DocumentStatus>('all');

  const allBulkRows = useMemo(
    () => buildSyntheticBulkDocuments(activeCompany.id, 500),
    [activeCompany.id],
  );

  const filteredRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allBulkRows.filter((row) => {
      if (statusFilter !== 'all' && row.status !== statusFilter) {
        return false;
      }
      if (!q) {
        return true;
      }
      return (
        row.documentNo.toLowerCase().includes(q) ||
        row.counterpartyName.toLowerCase().includes(q) ||
        row.counterpartyTaxId.includes(q) ||
        row.fileName.toLowerCase().includes(q)
      );
    });
  }, [allBulkRows, searchQuery, statusFilter]);

  async function runBrowserPreprocess(
    file: File,
    nextRotation: RotationDegrees,
    nextMaxEdge: number,
    nextQuality: number,
  ) {
    try {
      const result = await preprocessImageFileInBrowser(
        file,
        nextRotation,
        nextMaxEdge,
        nextQuality,
      );
      setPreviewUrl(result.previewDataUrl);
      setActualOutputBytes(result.actualOutputBytes);
      setSimulatedMeta({
        name: file.name,
        width: result.assessment.outputWidth || 1200,
        height: result.assessment.outputHeight || 900,
        bytes: file.size,
      });
      if (!result.assessment.allowed && result.assessment.blockingReason) {
        setBanner({
          tone: 'danger',
          title: 'Görsel Ön İşleme Engellendi',
          message: result.assessment.blockingReason,
        });
      }
    } catch (error) {
      setBanner({
        tone: 'danger',
        title: 'Dosya Açılamadı',
        message: error instanceof Error ? error.message : 'Bilinmeyen görsel okuma hatası.',
      });
    }
  }

  function handleFileInput(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) {
      return;
    }
    setSelectedFile(file);
    if (file.type.startsWith('image/')) {
      void runBrowserPreprocess(file, rotation, maxEdgePx, quality);
    } else {
      setPreviewUrl(null);
      setActualOutputBytes(null);
      setQueueItems((prev) => [
        {
          id: `up-${Date.now()}`,
          fileName: file.name,
          stage: 'queued',
          progressPct: 100,
          detail: `${formatKb(file.size)} · Sunucu magic-byte ve malware tarama kuyruğuna eklendi.`,
        },
        ...prev,
      ]);
      announce(`${file.name} kuyruğa eklendi.`);
    }
  }

  function applySamplePreset(preset: 'highres' | 'lowres' | 'pixelbomb') {
    setSelectedFile(null);
    setPreviewUrl(null);
    setActualOutputBytes(null);
    if (preset === 'highres') {
      setSimulatedMeta({
        name: 'sentetik-egik-fatura-4000x3000.jpg',
        width: 4000,
        height: 3000,
        bytes: 4_850_000,
      });
    } else if (preset === 'lowres') {
      setSimulatedMeta({
        name: 'sentetik-bulanik-fis-420x580.jpg',
        width: 420,
        height: 580,
        bytes: 95_000,
      });
    } else {
      setSimulatedMeta({
        name: 'sentetik-piksel-bombasi-15000x15000.png',
        width: 15000,
        height: 15000,
        bytes: 18_000_000,
      });
    }
  }

  function handleRotate90() {
    const next = ((rotation + 90) % 360) as RotationDegrees;
    setRotation(next);
    if (selectedFile && selectedFile.type.startsWith('image/')) {
      void runBrowserPreprocess(selectedFile, next, maxEdgePx, quality);
    }
  }

  function handleEnqueuePreprocessed() {
    if (!assessment.allowed) {
      setBanner({
        tone: 'danger',
        title: 'Yükleme Engellendi',
        message: assessment.blockingReason ?? 'Dosya güvenlik veya boyut limitini aşıyor.',
      });
      return;
    }

    const outBytes = actualOutputBytes ?? assessment.estimatedOutputBytes;
    const item: UploadQueueItem = {
      id: `up-${Date.now()}`,
      fileName: `${simulatedMeta.name} (ön işlenmiş · ${assessment.outputWidth}x${assessment.outputHeight} · ${rotation}°)`,
      stage: 'queued',
      progressPct: 100,
      detail: `Orijinal ${formatKb(simulatedMeta.bytes)} → ${formatKb(outBytes)} (%${assessment.estimatedSavingsPct} boyut/OCR tasarrufu). Kuyruğa alındı.`,
    };
    setQueueItems((prev) => [item, ...prev]);
    setBanner({
      tone: 'success',
      title: 'Ön İşlenmiş Belge Kuyruğa Eklendi',
      message: `${item.fileName} aktif firma (${activeCompany.name}) bağlamında işleme alındı.`,
    });
    announce('Ön işlenmiş belge yükleme kuyruğuna eklendi.');
  }

  function handleRetryItem(id: string) {
    setQueueItems((prev) =>
      prev.map((item) =>
        item.id === id
          ? {
              ...item,
              stage: 'queued',
              progressPct: 45,
              detail: 'Yeniden deneme kuyruğa alındı (idempotency anahtarı korundu, deneme #2/3).',
            }
          : item,
      ),
    );
    announce('Belge yeniden deneme kuyruğuna alındı.');
  }

  const columns: readonly TableColumn<SyntheticBulkRow>[] = [
    {
      key: 'documentNo',
      header: 'Belge No',
      isRowHeader: true,
      render: (row) => <span className="mono">{row.documentNo}</span>,
    },
    {
      key: 'fileName',
      header: 'Dosya',
      render: (row) => <span className="mono text-xs">{row.fileName}</span>,
    },
    {
      key: 'counterparty',
      header: 'Karşı Taraf / VKN',
      render: (row) => (
        <div className="stack-sm">
          <span>{row.counterpartyName}</span>
          <span className="text-xs muted mono">VKN {row.counterpartyTaxId}</span>
        </div>
      ),
    },
    {
      key: 'issueDate',
      header: 'Tarih',
      render: (row) => <span className="mono">{row.issueDate}</span>,
    },
    {
      key: 'totalAmount',
      header: 'Tutar (TRY)',
      align: 'end',
      render: (row) => <span className="mono">{row.totalAmount}</span>,
    },
    {
      key: 'confidence',
      header: 'Güven',
      render: (row) => <ConfidenceBadge confidence={row.confidence} />,
    },
    {
      key: 'status',
      header: 'Durum & Hata Bilgisi',
      render: (row) => (
        <div className="stack-sm">
          <DocumentStatusBadge status={row.status} />
          {row.errorHint ? <span className="text-xs muted">{row.errorHint}</span> : null}
        </div>
      ),
    },
  ];

  return (
    <div className="stack-lg">
      <div className="page-header">
        <div className="page-header-copy">
          <h1>Belge Yükleme, Ön İşleme ve İşleme Kuyruğu</h1>
          <p className="muted text-sm">
            Aktif hedef firma: <strong>{activeCompany.name}</strong> (VKN:{' '}
            <span className="mono">{activeCompany.taxId}</span>) · İzinli türler: XML, PDF, JPG,
            PNG, WebP, ZIP (toplu XML)
          </p>
        </div>
      </div>

      {banner ? (
        <ToastBanner
          tone={banner.tone}
          title={banner.title}
          message={banner.message}
          onDismiss={() => setBanner(null)}
        />
      ) : null}

      <div className="two-col-grid">
        <section aria-labelledby="preprocess-heading" className="card stack-md">
          <div className="card-header">
            <h2 id="preprocess-heading">İstemci Tarafı Görüntü Ön İşleme &amp; Yükleme</h2>
            <StatusBadge tone="info" symbol="⇣" label="OCR Maliyet Azaltıcı" />
          </div>

          <div className="upload-zone">
            <div className="form-field">
              <label htmlFor="document-file-input" className="form-label">
                Belge veya Görsel Seçin (Orijinal dosya bozulmaz)
              </label>
              <input
                id="document-file-input"
                type="file"
                className="input"
                accept=".xml,.pdf,.jpg,.jpeg,.png,.webp,.zip"
                onChange={handleFileInput}
              />
              <span className="field-hint">
                Limitler: XML maks 5 MB · PDF/Görsel maks 20 MB · Piksel üst sınırı 12.000×12.000
                px.
              </span>
            </div>

            <div className="row-wrap" role="group" aria-label="Sentetik test görseli senaryoları">
              <span className="text-xs muted">Hızlı sentetik ön işleme testi:</span>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => applySamplePreset('highres')}
              >
                4000×3000 Fatura
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => applySamplePreset('lowres')}
              >
                Düşük Çözünürlük (420px)
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => applySamplePreset('pixelbomb')}
              >
                Piksel Bombası (Reddedilir)
              </button>
            </div>
          </div>

          <div className="card-subtle stack-sm">
            <div className="row-wrap">
              <strong className="text-sm mono">{simulatedMeta.name}</strong>
              <span className="text-xs muted">
                Orijinal: {simulatedMeta.width}×{simulatedMeta.height} px ·{' '}
                {formatKb(simulatedMeta.bytes)}
              </span>
            </div>

            <div className="row-wrap">
              <button type="button" className="btn btn-secondary btn-sm" onClick={handleRotate90}>
                ↻ 90° Döndür (Şu an: {rotation}°)
              </button>

              <label className="text-xs row-wrap" htmlFor="max-edge-select">
                <span>Maks. Uzun Kenar:</span>
                <select
                  id="max-edge-select"
                  className="context-select"
                  value={maxEdgePx}
                  onChange={(e) => {
                    const next = Number(e.target.value);
                    setMaxEdgePx(next);
                    if (selectedFile && selectedFile.type.startsWith('image/')) {
                      void runBrowserPreprocess(selectedFile, rotation, next, quality);
                    }
                  }}
                >
                  <option value={2048}>2048 px (Önerilen)</option>
                  <option value={1600}>1600 px (Ekonomik OCR)</option>
                  <option value={1200}>1200 px (Hızlı)</option>
                </select>
              </label>

              <label className="text-xs row-wrap" htmlFor="quality-select">
                <span>Sıkıştırma:</span>
                <select
                  id="quality-select"
                  className="context-select"
                  value={quality}
                  onChange={(e) => {
                    const next = Number(e.target.value);
                    setQuality(next);
                    if (selectedFile && selectedFile.type.startsWith('image/')) {
                      void runBrowserPreprocess(selectedFile, rotation, maxEdgePx, next);
                    }
                  }}
                >
                  <option value={0.82}>WebP %82 (Dengeli)</option>
                  <option value={0.72}>WebP %72 (Düşük Boyut)</option>
                  <option value={0.9}>WebP %90 (Yüksek Netlik)</option>
                </select>
              </label>
            </div>

            {previewUrl ? (
              <img
                src={previewUrl}
                alt={`Ön işlenmiş belge önizlemesi: ${simulatedMeta.name}`}
                className="preview-img"
              />
            ) : null}

            {!assessment.allowed ? (
              <div className="banner banner-danger" role="alert">
                <strong>Güvenlik / Limit Reddi:</strong> {assessment.blockingReason}
              </div>
            ) : (
              <div className="stack-sm">
                <p className="text-sm">
                  Ön işleme çıktısı:{' '}
                  <strong className="mono">
                    {assessment.outputWidth}×{assessment.outputHeight} px
                  </strong>{' '}
                  · Tahmini boyut:{' '}
                  <strong className="mono">
                    {formatKb(actualOutputBytes ?? assessment.estimatedOutputBytes)}
                  </strong>{' '}
                  (<strong>%{assessment.estimatedSavingsPct} tasarruf</strong>)
                </p>

                {assessment.warnings.map((warning) => (
                  <div key={warning} className="banner banner-warning" role="status">
                    <span>{warning}</span>
                  </div>
                ))}

                <div className="row-wrap">
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={handleEnqueuePreprocessed}
                  >
                    Ön İşlenmiş Kopyayı Kuyruğa Yükle
                  </button>
                </div>
              </div>
            )}
          </div>
        </section>

        <section aria-labelledby="queue-status-heading" className="card stack-md">
          <div className="card-header">
            <h2 id="queue-status-heading">
              Yükleme İlerlemesi, Kısmi Hata ve Yeniden Deneme Kuyruğu
            </h2>
            <span className="text-xs muted">{queueItems.length} aktif iş</span>
          </div>

          <ul className="queue-list">
            {queueItems.map((item) => (
              <li key={item.id} className="card-subtle stack-sm">
                <div className="card-header">
                  <strong className="text-sm mono">{item.fileName}</strong>
                  {item.stage === 'partial_error' ? (
                    <StatusBadge tone="warning" symbol="!" label="Kısmi Hata" />
                  ) : item.stage === 'quota_paused' ? (
                    <StatusBadge tone="warning" symbol="⏸" label="Kota Bekliyor" />
                  ) : item.stage === 'queued' ? (
                    <StatusBadge tone="info" symbol="⋯" label="Kuyrukta" />
                  ) : (
                    <StatusBadge tone="success" symbol="✓" label="Hazır" />
                  )}
                </div>

                <progress
                  className="progress-bar"
                  value={item.progressPct}
                  max={100}
                  aria-label={`${item.fileName} ilerleme yüzde ${item.progressPct}`}
                />

                <p className="text-xs">{item.detail}</p>

                {item.supportCode ? (
                  <p className="text-xs muted">
                    Destek Referans Kodu: <span className="mono">{item.supportCode}</span> (Belge
                    içeriği loglanmaz; bu kodla teknik destek açılabilir.)
                  </p>
                ) : null}

                {item.stage === 'partial_error' || item.stage === 'quota_paused' ? (
                  <div className="row-wrap">
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => handleRetryItem(item.id)}
                    >
                      ↻ Başarısızları Yeniden Dene
                    </button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      </div>

      <section aria-labelledby="bulk-table-heading" className="card stack-md">
        <div className="card-header">
          <div>
            <h2 id="bulk-table-heading">Uzun Belge Tablosu (500 Sentetik Kayıt Prototipi)</h2>
            <p className="text-xs muted">
              Büyük ay sonu listelerinde DOM ve INP bütçesini korumak için sanallaştırılmış pencere
              veya sayfalama arasında geçiş yapabilirsiniz.
            </p>
          </div>
          <div className="row-wrap" role="group" aria-label="Tablo performans modu">
            <button
              type="button"
              className={
                tableMode === 'virtualized' ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm'
              }
              aria-pressed={tableMode === 'virtualized'}
              onClick={() => setTableMode('virtualized')}
            >
              Sanallaştırılmış Pencere
            </button>
            <button
              type="button"
              className={
                tableMode === 'paginated' ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm'
              }
              aria-pressed={tableMode === 'paginated'}
              onClick={() => setTableMode('paginated')}
            >
              Sayfalanmış (25/sayfa)
            </button>
          </div>
        </div>

        <search>
          <div className="row-wrap">
            <div className="form-field">
              <label htmlFor="bulk-search" className="form-label">
                Belge No, VKN veya Karşı Taraf Ara
              </label>
              <input
                id="bulk-search"
                type="search"
                className="input input-compact"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Örn. SYN2026000000010 veya 4444444444"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
              />
            </div>

            <div className="form-field">
              <label htmlFor="bulk-status-filter" className="form-label">
                Durum Filtresi
              </label>
              <select
                id="bulk-status-filter"
                className="select input-compact"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as 'all' | DocumentStatus)}
              >
                <option value="all">Tüm Durumlar ({allBulkRows.length})</option>
                <option value="draft_ready">Taslak Hazır</option>
                <option value="validation_pending">Doğrulama Bekliyor</option>
                <option value="approved">Onaylandı</option>
                <option value="extracting">Çıkarılıyor</option>
                <option value="quota_paused">Kota Bekliyor</option>
                <option value="failed">Hata</option>
                <option value="classified_no_entry">İrsaliye (Fiş Yok)</option>
              </select>
            </div>
          </div>
        </search>

        <DataTable
          caption="Aktif Firma Sentetik Belge Kuyruğu"
          rows={filteredRows}
          getRowKey={(row) => row.id}
          columns={columns}
          mode={tableMode}
          pageSize={25}
        />
      </section>
    </div>
  );
}
