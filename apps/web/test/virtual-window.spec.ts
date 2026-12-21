import { describe, expect, it } from 'vitest';
import { computePageSlice, computeVirtualWindow } from '../src/lib/virtual-window';

describe('virtual-window (uzun tablo sanallaştırma ve sayfalama)', () => {
  it('computes bounded visible slice for 500 rows with overscan', () => {
    const top = computeVirtualWindow({
      totalItems: 500,
      rowHeightPx: 52,
      viewportHeightPx: 440,
      scrollTopPx: 0,
      overscan: 6,
    });
    expect(top.startIndex).toBe(0);
    expect(top.endIndex).toBe(15);
    expect(top.hiddenAboveCount).toBe(0);
    expect(top.hiddenBelowCount).toBe(485);

    const mid = computeVirtualWindow({
      totalItems: 500,
      rowHeightPx: 52,
      viewportHeightPx: 440,
      scrollTopPx: 5200,
      overscan: 4,
    });
    expect(mid.startIndex).toBe(96);
    expect(mid.endIndex).toBe(113);
    expect(mid.visibleCount).toBe(17);
  });

  it('handles empty list and page boundary clamping safely', () => {
    const empty = computeVirtualWindow({
      totalItems: 0,
      rowHeightPx: 52,
      viewportHeightPx: 400,
      scrollTopPx: 200,
    });
    expect(empty.visibleCount).toBe(0);

    const page = computePageSlice(500, 99, 25);
    expect(page.page).toBe(20);
    expect(page.totalPages).toBe(20);
    expect(page.startIndex).toBe(475);
    expect(page.endIndex).toBe(500);
  });

  it('keeps virtualized DOM slice bounded and sub-millisecond even for 5000 rows', () => {
    const start = performance.now();
    for (let offset = 0; offset <= 250_000; offset += 2500) {
      const slice = computeVirtualWindow({
        totalItems: 5000,
        rowHeightPx: 52,
        viewportHeightPx: 440,
        scrollTopPx: offset,
        overscan: 6,
      });
      expect(slice.visibleCount).toBeLessThanOrEqual(21);
    }
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(25);
  });
});
