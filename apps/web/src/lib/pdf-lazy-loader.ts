export interface PdfLazyWindow {
  readonly activePage: number;
  readonly totalPages: number;
  readonly pagesToLoad: readonly number[];
  readonly evictPages: readonly number[];
}

/**
 * Çok sayfalı PDF önizlemelerinde yalnızca aktif sayfa ± prefetchRadius sayfalarını yükler,
 * uzaktaki sayfaları bellekten boşaltarak RAM ve INP bütçesini korur (FAZ-12).
 */
export function computePdfLazyWindow(
  totalPages: number,
  requestedPage: number,
  loadedPages: ReadonlySet<number>,
  prefetchRadius = 1,
  maxCachedPages = 5,
): PdfLazyWindow {
  const safeTotal = Math.max(1, Math.floor(totalPages));
  const activePage = Math.max(1, Math.min(safeTotal, Math.floor(requestedPage)));
  const radius = Math.max(0, Math.floor(prefetchRadius));
  const keepSet = new Set<number>();

  for (
    let p = Math.max(1, activePage - radius);
    p <= Math.min(safeTotal, activePage + radius);
    p += 1
  ) {
    keepSet.add(p);
  }

  const pagesToLoad: number[] = [];
  for (const p of keepSet) {
    if (!loadedPages.has(p)) {
      pagesToLoad.push(p);
    }
  }

  const combined = new Set<number>([...loadedPages, ...keepSet]);
  const evictPages: number[] = [];
  if (combined.size > Math.max(keepSet.size, maxCachedPages)) {
    const candidates = [...combined]
      .filter((p) => !keepSet.has(p))
      .sort((a, b) => Math.abs(b - activePage) - Math.abs(a - activePage));
    const excess = combined.size - Math.max(keepSet.size, maxCachedPages);
    evictPages.push(...candidates.slice(0, excess));
  }

  return { activePage, totalPages: safeTotal, pagesToLoad, evictPages };
}
