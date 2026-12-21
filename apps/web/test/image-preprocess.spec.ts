import { describe, expect, it } from 'vitest';
import {
  evaluateImagePreprocess,
  MAX_ALLOWED_EDGE_PX,
  MAX_IMAGE_FILE_BYTES,
} from '../src/lib/image-preprocess';

describe('image-preprocess (istemci ön işleme ve piksel bombası koruması)', () => {
  it('scales down large images, swaps dimensions on 90deg rotation, and estimates savings', () => {
    const res = evaluateImagePreprocess({
      width: 4000,
      height: 3000,
      bytes: 4_800_000,
      rotation: 90,
      targetMaxEdgePx: 2048,
      quality: 0.82,
    });
    expect(res.allowed).toBe(true);
    expect(res.warnings).toHaveLength(0);
    expect(res.outputWidth).toBe(1536);
    expect(res.outputHeight).toBe(2048);
    expect(res.estimatedOutputBytes).toBeLessThan(4_800_000);
    expect(res.estimatedSavingsPct).toBeGreaterThan(50);
  });

  it('emits quality warning for low-resolution images (< 600px short edge)', () => {
    const res = evaluateImagePreprocess({
      width: 420,
      height: 580,
      bytes: 95_000,
    });
    expect(res.allowed).toBe(true);
    expect(res.warnings.length).toBeGreaterThan(0);
    expect(res.warnings[0]).toContain('600 px');
  });

  it('rejects pixel bombs and oversized files', () => {
    const bomb = evaluateImagePreprocess({
      width: MAX_ALLOWED_EDGE_PX + 1,
      height: 2000,
      bytes: 1_000_000,
    });
    expect(bomb.allowed).toBe(false);
    expect(bomb.blockingReason).toContain('piksel bombası');

    const tooLarge = evaluateImagePreprocess({
      width: 2000,
      height: 1500,
      bytes: MAX_IMAGE_FILE_BYTES + 1,
    });
    expect(tooLarge.allowed).toBe(false);
    expect(tooLarge.blockingReason).toContain('20 MB');

    const zeroDim = evaluateImagePreprocess({ width: 0, height: 100, bytes: 1000 });
    expect(zeroDim.allowed).toBe(false);
  });
});
