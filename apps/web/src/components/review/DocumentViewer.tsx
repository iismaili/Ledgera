'use client';

import { useEffect, useState } from 'react';
import { formatDateTr, formatMoneyTr } from '../../lib/invoice-parser';
import { sanitizeUntrustedText } from '../../lib/safe-preview';
import { useWorkspace } from '../../lib/workspace-context';
import type { UploadedDocument } from '../../lib/workspace-types';
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  RotateIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from '../ui/Icons';

const ZOOM_STEPS = [75, 100, 125, 150] as const;

export interface DocumentViewerProps {
  document: UploadedDocument;
  onRotate?: (nextRotation: 0 | 90 | 180 | 270) => void;
}

export function DocumentViewer({ document: doc, onRotate }: DocumentViewerProps) {
  const { loadDocumentBlob } = useWorkspace();
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [zoomIndex, setZoomIndex] = useState(1);
  const [xmlRawMode, setXmlRawMode] = useState(false);

  useEffect(() => {
    let active = true;
    let createdUrl: string | null = null;
    setBlobUrl(null);
    setZoomIndex(1);

    if (doc.format === 'image' || doc.format === 'pdf') {
      void loadDocumentBlob(doc.id).then((blob) => {
        if (!active || !blob) return;
        createdUrl = URL.createObjectURL(blob);
        setBlobUrl(createdUrl);
      });
    }

    return () => {
      active = false;
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [doc.id, doc.format, loadDocumentBlob]);

  const zoom = ZOOM_STEPS[zoomIndex] ?? 100;
  const zoomClass = `zoom-${zoom}`;
  const rotation = doc.previewRotation ?? 0;
  const rotateClass = rotation === 0 ? '' : `rotate-${rotation}`;

  function handleRotate() {
    const next = ((rotation + 90) % 360) as 0 | 90 | 180 | 270;
    onRotate?.(next);
  }

  return (
    <section className="card" aria-label="Belge Ön İzleme">
      <div className="preview-toolbar">
        <span className="font-semibold text-sm">Belge Ön İzleme</span>

        <div className="row-wrap">
          {doc.format === 'pdf' && blobUrl ? (
            <a
              href={blobUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-secondary btn-sm"
            >
              Yeni Sekmede Aç
            </a>
          ) : null}

          {doc.format === 'xml' ? (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setXmlRawMode((v) => !v)}
            >
              {xmlRawMode ? 'Fatura Görünümü' : 'XML Kaynağı'}
            </button>
          ) : null}

          {doc.format === 'image' ? (
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              aria-label="90 derece döndür"
              title="Döndür"
              onClick={handleRotate}
            >
              <RotateIcon />
            </button>
          ) : null}

          <button
            type="button"
            className="btn btn-ghost btn-icon"
            aria-label="Uzaklaştır"
            disabled={zoomIndex <= 0}
            onClick={() => setZoomIndex((i) => Math.max(0, i - 1))}
          >
            <ZoomOutIcon />
          </button>

          <button
            type="button"
            className="btn btn-ghost btn-icon"
            aria-label="Yakınlaştır"
            disabled={zoomIndex >= ZOOM_STEPS.length - 1}
            onClick={() => setZoomIndex((i) => Math.min(ZOOM_STEPS.length - 1, i + 1))}
          >
            <ZoomInIcon />
          </button>

          <span className="text-xs muted tabular">Sayfa 1 / 1</span>

          <button
            type="button"
            className="btn btn-ghost btn-icon"
            aria-label="Önceki sayfa"
            disabled
          >
            <ChevronLeftIcon />
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            aria-label="Sonraki sayfa"
            disabled
          >
            <ChevronRightIcon />
          </button>
        </div>
      </div>

      <div className="preview-stage">
        {doc.format === 'image' ? (
          blobUrl ? (
            <img
              src={blobUrl}
              alt={doc.fileName}
              className={`preview-image ${zoomClass} ${rotateClass}`}
            />
          ) : (
            <p className="text-sm muted">Görsel yükleniyor...</p>
          )
        ) : doc.format === 'pdf' ? (
          blobUrl ? (
            <iframe src={blobUrl} title={doc.fileName} className="preview-pdf-frame" />
          ) : (
            <p className="text-sm muted">PDF önizlemesi hazırlanıyor...</p>
          )
        ) : xmlRawMode ? (
          <pre className="xml-code-box">{sanitizeUntrustedText(doc.xmlText ?? '', 20000)}</pre>
        ) : (
          <div className={`preview-paper ${zoomClass}`}>
            <div className="row-between">
              <div className="stack-xs">
                <strong className="text-sm">
                  {sanitizeUntrustedText(doc.supplierName || 'Satıcı Belirtilmedi', 120)}
                </strong>
                {doc.supplierTaxId ? (
                  <span className="text-xs muted mono">VKN: {doc.supplierTaxId}</span>
                ) : null}
              </div>
              <div className="stack-xs text-right">
                <strong className="text-sm">FATURA</strong>
                <span className="text-xs muted mono">
                  {sanitizeUntrustedText(doc.invoiceNo || doc.fileName, 60)}
                </span>
                <span className="text-xs muted tabular">{formatDateTr(doc.invoiceDate)}</span>
              </div>
            </div>

            <table className="items-edit-table">
              <thead>
                <tr>
                  <th>Açıklama</th>
                  <th className="text-right">Miktar</th>
                  <th className="text-right">Birim</th>
                  <th className="text-right">KDV</th>
                  <th className="text-right">Tutar</th>
                </tr>
              </thead>
              <tbody>
                {doc.lineItems.map((item) => (
                  <tr key={item.id}>
                    <td>{sanitizeUntrustedText(item.description || '—', 120)}</td>
                    <td className="text-right tabular">{item.quantity}</td>
                    <td className="text-right tabular">
                      {formatMoneyTr(item.unitPrice, doc.currency)}
                    </td>
                    <td className="text-right tabular">%{item.vatRate}</td>
                    <td className="text-right tabular">
                      {formatMoneyTr(item.lineTotal, doc.currency)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>

            <div className="summary-box">
              <div className="summary-row">
                <span>Ara Toplam</span>
                <span className="tabular">{formatMoneyTr(doc.subtotal, doc.currency)}</span>
              </div>
              <div className="summary-row">
                <span>KDV Toplamı</span>
                <span className="tabular">{formatMoneyTr(doc.vatTotal, doc.currency)}</span>
              </div>
              <div className="summary-row summary-row-total">
                <span>Genel Toplam</span>
                <span className="tabular">{formatMoneyTr(doc.grandTotal, doc.currency)}</span>
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
