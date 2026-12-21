export interface VirtualWindowInput {
  readonly totalItems: number;
  readonly rowHeightPx: number;
  readonly viewportHeightPx: number;
  readonly scrollTopPx: number;
  readonly overscan?: number;
}

export interface VirtualWindowSlice {
  readonly startIndex: number;
  readonly endIndex: number;
  readonly visibleCount: number;
  readonly hiddenAboveCount: number;
  readonly hiddenBelowCount: number;
}

/**
 * Uzun tablolar (500+ belge satırı) için deterministik görünür pencere hesaplayıcı.
 * DOM'da yalnızca görünür + overscan satırlarını tutarak INP ve bellek kullanımını düşürür.
 */
export function computeVirtualWindow(input: VirtualWindowInput): VirtualWindowSlice {
  const total = Math.max(0, Math.floor(input.totalItems));
  if (total === 0) {
    return {
      startIndex: 0,
      endIndex: 0,
      visibleCount: 0,
      hiddenAboveCount: 0,
      hiddenBelowCount: 0,
    };
  }

  const rowHeight = Math.max(1, input.rowHeightPx);
  const viewportHeight = Math.max(rowHeight, input.viewportHeightPx);
  const scrollTop = Math.max(0, input.scrollTopPx);
  const overscan = Math.max(0, input.overscan ?? 6);

  const rawStart = Math.floor(scrollTop / rowHeight);
  const visibleRows = Math.ceil(viewportHeight / rowHeight);

  const startIndex = Math.max(0, Math.min(total - 1, rawStart - overscan));
  const endIndex = Math.min(total, rawStart + visibleRows + overscan);

  return {
    startIndex,
    endIndex,
    visibleCount: Math.max(0, endIndex - startIndex),
    hiddenAboveCount: startIndex,
    hiddenBelowCount: Math.max(0, total - endIndex),
  };
}

export interface PageSlice {
  readonly page: number;
  readonly totalPages: number;
  readonly startIndex: number;
  readonly endIndex: number;
}

export function computePageSlice(totalItems: number, page: number, pageSize: number): PageSlice {
  const safeSize = Math.max(1, Math.floor(pageSize));
  const safeTotal = Math.max(0, Math.floor(totalItems));
  const totalPages = Math.max(1, Math.ceil(safeTotal / safeSize));
  const safePage = Math.max(1, Math.min(totalPages, Math.floor(page)));
  const startIndex = (safePage - 1) * safeSize;
  const endIndex = Math.min(safeTotal, startIndex + safeSize);

  return {
    page: safePage,
    totalPages,
    startIndex,
    endIndex,
  };
}
