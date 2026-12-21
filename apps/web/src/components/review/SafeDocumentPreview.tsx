'use client';

import { useState } from 'react';
import type { PrototypeDocument } from '../../lib/prototype-types';
import { computePdfLazyWindow } from '../../lib/pdf-lazy-loader';
import {
  clampBoundingBox,
  parseSafeXmlPreviewLines,
  sanitizeUntrustedText,
} from '../../lib/safe-preview';
import { StatusBadge } from '../ui/StatusBadge';

const SVG_WIDTH = 520;
const SVG_HEIGHT = 430;

export interface SafeDocumentPreviewProps {
  document: PrototypeDocument;
  activeFieldKey: string | null;
  onSelectField: (fieldKey: string) => void;
}

/**
 * Güvenli belge önizleme bileşeni:
 * - Ham HTML (innerHTML / dangerouslySetInnerHTML) kesinlikle kullanılmaz.
 * - XML belgeleri salt metin satırlarıyla; görsel/PDF belgeleri SVG viewBox bbox katmanıyla render edilir.
 * - OCR ham metni her zaman sanitizeUntrustedText + React text node ile kaçışlı gösterilir.
 */
export function SafeDocumentPreview({
  document: doc,
  activeFieldKey,
  onSelectField,
}: SafeDocumentPreviewProps) {
  const totalPages = doc.format === 'pdf' ? Math.max(1, doc.pageCount ?? 3) : 1;
  const [activePage, setActivePage] = useState(1);
  const [loadedPages, setLoadedPages] = useState<readonly number[]>([1, Math.min(2, totalPages)]);

  const lazyWin = computePdfLazyWindow(totalPages, activePage, new Set(loadedPages));
  const safePage = lazyWin.activePage;

  function goToPage(nextPage: number) {
    const win = computePdfLazyWindow(totalPages, nextPage, new Set(loadedPages));
    const nextLoaded = new Set(loadedPages);
    for (const p of win.pagesToLoad) nextLoaded.add(p);
    for (const p of win.evictPages) nextLoaded.delete(p);
    setActivePage(win.activePage);
    setLoadedPages([...nextLoaded].sort((a, b) => a - b));
  }

  const xmlLines =
    doc.format === 'xml' && doc.xmlSource
      ? parseSafeXmlPreviewLines(
          doc.xmlSource,
          doc.fields.map((f) => ({ key: f.key, value: f.originalValue })),
        )
      : [];

  const safeOcrText = doc.ocrRawText ? sanitizeUntrustedText(doc.ocrRawText) : null;

  return (
    <section aria-labelledby="preview-heading" className="card stack-md">
      <div className="card-header">
        <div>
          <h2 id="preview-heading">Güvenli Belge Önizleme</h2>
          <p className="text-xs muted mono">
            {doc.fileName} · {doc.format.toUpperCase()}
          </p>
        </div>
        <StatusBadge tone="success" symbol="✓" label="Sandboxed · Ham HTML Yok" />
      </div>

      {doc.format === 'xml' ? (
        <div className="stack-sm">
          <p className="text-xs muted">
            UBL-TR XML yapısal görünümü (XXE/DTD kapalı). Bir alana tıkladığınızda ilgili kaynak
            satırı vurgulanır.
          </p>
          <div className="xml-tree" role="region" aria-label="UBL-TR XML yapısal önizleme">
            {xmlLines.map((line) => {
              const isMatched =
                line.matchedFieldKey !== undefined && line.matchedFieldKey === activeFieldKey;
              return (
                <div
                  key={line.lineNumber}
                  className={isMatched ? 'xml-row xml-row-active' : 'xml-row'}
                >
                  <span className="muted">{String(line.lineNumber).padStart(2, '0')}</span>
                  <span>{line.text}</span>
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="stack-sm">
          {doc.format === 'pdf' && totalPages > 1 ? (
            <nav aria-label="PDF tembel sayfa gezinme" className="row-wrap">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={safePage <= 1}
                onClick={() => goToPage(safePage - 1)}
              >
                ← Önceki Sayfa
              </button>
              <span className="text-xs muted mono">
                Sayfa {safePage}/{totalPages} · Tembel önbellek: {loadedPages.length}/{totalPages}
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={safePage >= totalPages}
                onClick={() => goToPage(safePage + 1)}
              >
                Sonraki Sayfa →
              </button>
            </nav>
          ) : null}
          <p className="text-xs muted">
            Taranmış belge katmanı (PDF.js / görsel canvas karşılığı). Kaynak bölgelere tıklayarak
            çıkarılan alana odaklanabilirsiniz.
          </p>
          <div className="preview-canvas-box">
            <svg
              role="img"
              viewBox={`0 0 ${SVG_WIDTH} ${SVG_HEIGHT}`}
              className="preview-svg"
              aria-label={`${doc.fileName} kaynak bölge haritası`}
            >
              <title>{doc.fileName} sentetik belge önizlemesi ve OCR kaynak bölgeleri</title>
              <rect x="12" y="12" width="496" height="406" fill="#ffffff" stroke="#cbd5e1" />
              <text x="40" y="44" fontSize="15" fontWeight="700" fill="#0f172a">
                {sanitizeUntrustedText(doc.counterpartyName, 80)}
              </text>
              <text x="40" y="90" fontSize="13" fill="#334155">
                Belge No: {sanitizeUntrustedText(doc.documentNo, 40)}
              </text>
              <text x="324" y="90" fontSize="13" fill="#334155">
                Tarih: {sanitizeUntrustedText(doc.issueDate, 20)}
              </text>
              <text x="40" y="142" fontSize="13" fill="#334155">
                VKN: {sanitizeUntrustedText(doc.counterpartyTaxId, 20)}
              </text>
              <line x1="32" y1="176" x2="488" y2="176" stroke="#e2e8f0" />
              <text x="40" y="210" fontSize="12" fill="#475569">
                Hizmet / Malzeme Satırı (Sentetik Belge Örneği)
              </text>
              <line x1="32" y1="238" x2="488" y2="238" stroke="#e2e8f0" />
              <text x="286" y="280" fontSize="13" fill="#0f172a">
                Matrah:{' '}
                {doc.fields.find((f) => f.key === 'tax_exclusive_amount')?.originalValue ?? '-'}
              </text>
              <text x="286" y="324" fontSize="13" fill="#7f1d1d">
                KDV: {doc.fields.find((f) => f.key === 'tax_amount')?.originalValue ?? '-'}
              </text>
              <text x="286" y="370" fontSize="14" fontWeight="700" fill="#0f172a">
                Toplam: {sanitizeUntrustedText(doc.totalAmount, 24)} {doc.currency}
              </text>

              {doc.fields.map((field) => {
                if (!field.bbox) {
                  return null;
                }
                const box = clampBoundingBox(field.bbox, SVG_WIDTH, SVG_HEIGHT);
                const isActive = activeFieldKey === field.key;
                const isLow = field.confidence < 0.8;
                const cls = isActive
                  ? 'bbox-rect bbox-rect-active'
                  : isLow
                    ? 'bbox-rect bbox-rect-low'
                    : 'bbox-rect';
                return (
                  <g
                    key={field.key}
                    onClick={() => onSelectField(field.key)}
                    aria-label={`Kaynak bölge: ${field.label}`}
                  >
                    <rect
                      x={box.x}
                      y={box.y}
                      width={box.width}
                      height={box.height}
                      rx="4"
                      className={cls}
                    />
                  </g>
                );
              })}
            </svg>
          </div>
        </div>
      )}

      {safeOcrText ? (
        <div className="stack-sm">
          <h3 className="text-sm">Kaçışlanmış Ham OCR Metni (Yalnızca Salt Metin)</h3>
          <pre className="xml-tree">{safeOcrText}</pre>
          <p className="text-xs muted">
            Güvenlik notu: OCR çıktısı güvenilmeyen veridir; içindeki olası HTML/script ifadeleri
            asla çalıştırılmaz, düz metin olarak gösterilir.
          </p>
        </div>
      ) : null}
    </section>
  );
}
