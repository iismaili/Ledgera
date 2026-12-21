import { describe, expect, it } from 'vitest';
import { computePdfLazyWindow } from '../src/lib/pdf-lazy-loader';

describe('pdf-lazy-loader (PDF sayfa tembel yükleme ve bellek tavanı)', () => {
  it('loads only active page plus prefetch radius instead of all pages', () => {
    const win = computePdfLazyWindow(25, 1, new Set<number>(), 1, 5);
    expect(win.activePage).toBe(1);
    expect(win.pagesToLoad).toEqual([1, 2]);
    expect(win.evictPages).toEqual([]);
  });

  it('evicts farthest pages once maxCachedPages memory cap is exceeded', () => {
    const loaded = new Set<number>([1, 2, 3, 4, 5]);
    const win = computePdfLazyWindow(25, 12, loaded, 1, 5);
    expect(win.activePage).toBe(12);
    expect(win.pagesToLoad).toEqual([11, 12, 13]);
    // 5 existing + 3 new = 8 -> 3 farthest pages evicted
    expect(win.evictPages).toHaveLength(3);
    expect(win.evictPages).toContain(1);
    expect(win.evictPages).toContain(2);
    expect(win.evictPages).toContain(3);
  });

  it('clamps out-of-range page navigation safely', () => {
    const low = computePdfLazyWindow(10, -4, new Set<number>());
    expect(low.activePage).toBe(1);
    const high = computePdfLazyWindow(10, 999, new Set<number>());
    expect(high.activePage).toBe(10);
  });
});
