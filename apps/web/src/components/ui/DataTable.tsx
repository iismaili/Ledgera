'use client';

import { useId, useState, type ReactNode } from 'react';
import { computePageSlice, computeVirtualWindow } from '../../lib/virtual-window';

export interface TableColumn<T> {
  readonly key: string;
  readonly header: string;
  readonly isRowHeader?: boolean;
  readonly align?: 'start' | 'end';
  readonly render: (row: T) => ReactNode;
}

export interface DataTableProps<T> {
  caption: string;
  rows: readonly T[];
  getRowKey: (row: T) => string;
  columns: readonly TableColumn<T>[];
  mode?: 'paginated' | 'virtualized';
  pageSize?: number;
  rowHeightPx?: number;
  emptyMessage?: string;
}

export function DataTable<T>({
  caption,
  rows,
  getRowKey,
  columns,
  mode = 'paginated',
  pageSize = 25,
  rowHeightPx = 52,
  emptyMessage = 'Gösterilecek kayıt bulunamadı.',
}: DataTableProps<T>) {
  const captionId = useId();
  const [page, setPage] = useState(1);
  const [scrollTop, setScrollTop] = useState(0);

  const pageSlice = computePageSlice(rows.length, page, pageSize);
  const virtualSlice = computeVirtualWindow({
    totalItems: rows.length,
    rowHeightPx,
    viewportHeightPx: 440,
    scrollTopPx: scrollTop,
    overscan: 6,
  });

  const visibleRows =
    mode === 'virtualized'
      ? rows.slice(virtualSlice.startIndex, virtualSlice.endIndex)
      : rows.slice(pageSlice.startIndex, pageSlice.endIndex);

  return (
    <div className="stack-sm">
      <div
        tabIndex={0}
        role="region"
        aria-labelledby={captionId}
        className="table-wrapper"
        onScroll={
          mode === 'virtualized'
            ? (event) => setScrollTop(event.currentTarget.scrollTop)
            : undefined
        }
      >
        <table className="data-table data-table-responsive">
          <caption id={captionId}>
            {caption} ({rows.length} kayıt
            {mode === 'virtualized'
              ? ` · DOM'da ${visibleRows.length} pencere satırı`
              : ` · Sayfa ${pageSlice.page}/${pageSlice.totalPages}`}
            )
          </caption>
          <thead>
            <tr>
              {columns.map((col) => (
                <th
                  key={col.key}
                  scope="col"
                  className={col.align === 'end' ? 'text-right' : undefined}
                >
                  {col.header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={columns.length} className="muted">
                  {emptyMessage}
                </td>
              </tr>
            ) : (
              <>
                {mode === 'virtualized' && virtualSlice.hiddenAboveCount > 0 ? (
                  <tr>
                    <td colSpan={columns.length} className="muted text-xs">
                      ↑ Yukarıda {virtualSlice.hiddenAboveCount} satır sanallaştırıldı (kaydırarak
                      görüntüleyin)
                    </td>
                  </tr>
                ) : null}

                {visibleRows.map((row, idx) => (
                  <tr key={getRowKey(row)} className={idx >= 12 ? 'deferred-row' : undefined}>
                    {columns.map((col) =>
                      col.isRowHeader ? (
                        <th key={col.key} scope="row">
                          {col.render(row)}
                        </th>
                      ) : (
                        <td
                          key={col.key}
                          data-label={col.header}
                          className={col.align === 'end' ? 'text-right' : undefined}
                        >
                          {col.render(row)}
                        </td>
                      ),
                    )}
                  </tr>
                ))}

                {mode === 'virtualized' && virtualSlice.hiddenBelowCount > 0 ? (
                  <tr>
                    <td colSpan={columns.length} className="muted text-xs">
                      ↓ Aşağıda {virtualSlice.hiddenBelowCount} satır sanallaştırıldı (kaydırarak
                      yükleyin)
                    </td>
                  </tr>
                ) : null}
              </>
            )}
          </tbody>
        </table>
      </div>

      {mode === 'paginated' && rows.length > pageSize ? (
        <nav aria-label="Tablo sayfalama" className="row-wrap">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={pageSlice.page <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
          >
            ← Önceki
          </button>
          <span className="text-xs muted mono">
            {pageSlice.startIndex + 1}–{pageSlice.endIndex} / {rows.length} (Sayfa {pageSlice.page}/
            {pageSlice.totalPages})
          </span>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={pageSlice.page >= pageSlice.totalPages}
            onClick={() => setPage((p) => Math.min(pageSlice.totalPages, p + 1))}
          >
            Sonraki →
          </button>
        </nav>
      ) : null}
    </div>
  );
}
