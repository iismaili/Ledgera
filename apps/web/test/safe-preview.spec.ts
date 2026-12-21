import { describe, expect, it } from 'vitest';
import {
  clampBoundingBox,
  parseSafeXmlPreviewLines,
  sanitizeUntrustedText,
} from '../src/lib/safe-preview';

describe('safe-preview (XSS, bidi ve bbox koruması)', () => {
  it('strips control and bidi spoofing characters while keeping raw markup as plain text', () => {
    const raw = 'Fatura\u0000No:\u202E<script>alert(1)</script>\u0007';
    const clean = sanitizeUntrustedText(raw);
    expect(clean).not.toContain('\u0000');
    expect(clean).not.toContain('\u202E');
    expect(clean).not.toContain('\u0007');
    expect(clean).toContain('<script>alert(1)</script>');
  });

  it('truncates oversized untrusted OCR payloads safely', () => {
    const huge = 'A'.repeat(200);
    const truncated = sanitizeUntrustedText(huge, 50);
    expect(truncated.length).toBeLessThan(120);
    expect(truncated).toContain('kırpıldı');
  });

  it('maps XML preview lines to matching extracted field keys without executing markup', () => {
    const lines = parseSafeXmlPreviewLines(
      '<Invoice>\n  <cbc:ID>SYN2026000000101</cbc:ID>\n  <cbc:PayableAmount>12000.00</cbc:PayableAmount>\n</Invoice>',
      [
        { key: 'document_no', value: 'SYN2026000000101' },
        { key: 'payable_amount', value: '12000.00' },
      ],
    );
    expect(lines).toHaveLength(4);
    expect(lines[1]?.matchedFieldKey).toBe('document_no');
    expect(lines[2]?.matchedFieldKey).toBe('payable_amount');
  });

  it('clamps malicious or out-of-range OCR bounding boxes inside the SVG viewport', () => {
    const box = clampBoundingBox({ x: -50, y: 9999, width: 9999, height: Number.NaN }, 520, 430);
    expect(box.x).toBe(0);
    expect(box.y).toBe(429);
    expect(box.width).toBe(520);
    expect(box.height).toBe(1);
  });
});
