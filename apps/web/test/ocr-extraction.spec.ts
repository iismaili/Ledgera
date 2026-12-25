import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as ocrRoutePost } from '../src/app/api/ocr/route';
import {
  clearServerOcrCache,
  detectAllowedBinaryMime,
  MAX_OCR_FILE_BYTES,
  reconstructLinesFromTsv,
  runServerDocumentOcr,
} from '../src/lib/server-ocr';

const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const VALID_JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);
const VALID_WEBP_BYTES = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);
const VALID_PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF', 'ascii');

describe('Sunucu yerel OCR motoru güvenlik, önbellek ve API doğrulaması', () => {
  beforeEach(() => {
    clearServerOcrCache();
  });

  it('validates binary magic bytes strictly and rejects spoofed/unsupported payloads', () => {
    expect(detectAllowedBinaryMime(VALID_PNG_BYTES)).toBe('image/png');
    expect(detectAllowedBinaryMime(VALID_JPEG_BYTES)).toBe('image/jpeg');
    expect(detectAllowedBinaryMime(VALID_WEBP_BYTES)).toBe('image/webp');
    expect(detectAllowedBinaryMime(VALID_PDF_BYTES)).toBe('application/pdf');

    const htmlSpoof = Buffer.from('<html><body><script>alert(1)</script></body></html>');
    const svgSpoof = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    expect(detectAllowedBinaryMime(htmlSpoof)).toBeNull();
    expect(detectAllowedBinaryMime(svgSpoof)).toBeNull();
    expect(detectAllowedBinaryMime(Buffer.from([0x89, 0x50]))).toBeNull();
  });

  it('rejects empty files, oversized files, and invalid file signatures', async () => {
    await expect(runServerDocumentOcr(Buffer.alloc(0))).rejects.toThrow(/Boş dosya/i);

    const oversized = Buffer.alloc(MAX_OCR_FILE_BYTES + 1);
    VALID_PNG_BYTES.copy(oversized, 0);
    await expect(runServerDocumentOcr(oversized)).rejects.toThrow(/20 MB/i);

    const fakePng = Buffer.from('NOT_A_REAL_PNG_FILE_CONTENT_1234567890');
    await expect(runServerDocumentOcr(fakePng)).rejects.toThrow(/Desteklenmeyen/i);
  });

  it('caches identical image OCR results by SHA-256 content hash (Tier 0 cache hit)', async () => {
    const mockRunner = vi.fn().mockResolvedValue({
      text: 'Fatura No: EAR2026000000099\nÖDENECEK TUTAR: 1.200,00 TL',
      confidence: 92,
    });

    const first = await runServerDocumentOcr(VALID_PNG_BYTES, { runner: mockRunner });
    expect(first.cacheHit).toBe(false);
    expect(first.source).toBe('ocr');
    expect(first.confidence).toBe(92);
    expect(first.warnings).toHaveLength(0);

    const second = await runServerDocumentOcr(VALID_PNG_BYTES, { runner: mockRunner });
    expect(second.cacheHit).toBe(true);
    expect(second.text).toBe(first.text);
    expect(mockRunner).toHaveBeenCalledTimes(1);
  });

  it('emits review warnings when OCR confidence is low or empty text is returned', async () => {
    const lowConfRunner = vi.fn().mockResolvedValue({ text: '', confidence: 35 });
    const res = await runServerDocumentOcr(VALID_JPEG_BYTES, { runner: lowConfRunner });
    expect(res.confidence).toBe(35);
    expect(res.warnings.length).toBeGreaterThanOrEqual(2);
  });

  it('enforces multipart content type, MIME signature check (415) and no-store header on POST /api/ocr', async () => {
    const wrongTypeReq = new Request('http://localhost:3000/api/ocr', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ file: 'test' }),
    });
    const wrongTypeRes = await ocrRoutePost(wrongTypeReq);
    expect(wrongTypeRes.status).toBe(400);
    expect(wrongTypeRes.headers.get('cache-control')).toBe('no-store');

    const spoofForm = new FormData();
    spoofForm.append(
      'file',
      new File(['<html><script>alert(1)</script></html>'], 'invoice.png', { type: 'image/png' }),
    );
    const spoofReq = new Request('http://localhost:3000/api/ocr', {
      method: 'POST',
      body: spoofForm,
    });
    const spoofRes = await ocrRoutePost(spoofReq);
    expect(spoofRes.status).toBe(415);
    expect(spoofRes.headers.get('cache-control')).toBe('no-store');
  });

  it('reconstructs aligned horizontal rows from split-block Tesseract TSV word boxes', () => {
    const sampleTsv = [
      'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
      // Blok 1: Sol etiket sütunu
      '5\t1\t1\t1\t1\t1\t730\t1200\t120\t22\t95\tÖDENECEK',
      '5\t1\t1\t1\t1\t2\t860\t1200\t80\t22\t95\tTUTAR',
      '5\t1\t1\t2\t1\t1\t730\t1160\t130\t22\t95\tHESAPLANAN',
      '5\t1\t1\t2\t1\t2\t870\t1160\t55\t22\t95\tKDV',
      // Blok 2: Sağ tutar sütunu (Tesseract bunu ayrı blokta göndermiş olsa bile aynı Y satırına birleşmeli)
      '5\t1\t2\t1\t1\t1\t1150\t1162\t105\t20\t96\t1.000,00',
      '5\t1\t2\t1\t1\t2\t1265\t1162\t28\t20\t94\tTL',
      '5\t1\t2\t2\t1\t1\t1150\t1201\t105\t20\t96\t6.000,00',
      '5\t1\t2\t2\t1\t2\t1265\t1201\t28\t20\t94\tTL',
      // Kenarlık gürültüsü
      '5\t1\t3\t1\t1\t1\t1135\t1160\t2\t22\t12\t|',
    ].join('\n');

    const reconstructed = reconstructLinesFromTsv(sampleTsv);
    expect(reconstructed).toBe('HESAPLANAN KDV    1.000,00 TL\nÖDENECEK TUTAR    6.000,00 TL');
  });
});
