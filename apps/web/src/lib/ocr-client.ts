import type { RotationDegrees } from './image-preprocess';
import type { ParsedInvoiceResult } from './invoice-parser';

export type ClientOcrOutcome =
  | {
      readonly ok: true;
      readonly text: string;
      readonly confidence: number;
      readonly source: 'ocr' | 'pdf_text';
      readonly warnings: readonly string[];
      readonly parsed: ParsedInvoiceResult | null;
    }
  | { readonly ok: false; readonly error: string };

async function prepareImageBlobForOcr(file: Blob, rotation: RotationDegrees = 0): Promise<Blob> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') return file;
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((res, rej) => {
      const el = new Image();
      el.onload = () => res(el);
      el.onerror = () => rej(new Error('Görsel okunamadı.'));
      el.src = url;
    });
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (w <= 0 || h <= 0 || w > 12000 || h > 12000) {
      throw new Error('Görsel çözünürlüğü güvenlik sınırını aşıyor.');
    }
    const edge = Math.max(w, h);
    const scale = edge < 2200 ? Math.min(2.5, 2200 / edge) : edge > 3000 ? 3000 / edge : 1;
    const sw = Math.max(1, Math.round(w * scale));
    const sh = Math.max(1, Math.round(h * scale));
    const swap = rotation === 90 || rotation === 270;
    const c = document.createElement('canvas');
    c.width = swap ? sh : sw;
    c.height = swap ? sw : sh;
    const ctx = c.getContext('2d');
    if (!ctx) return file;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    if ('filter' in ctx) ctx.filter = 'grayscale(1) contrast(1.28)';
    ctx.translate(c.width / 2, c.height / 2);
    ctx.rotate((rotation * Math.PI) / 180);
    ctx.drawImage(img, -sw / 2, -sh / 2, sw, sh);
    return (await new Promise<Blob | null>((r) => c.toBlob(r, 'image/png'))) ?? file;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function requestDocumentOcr(
  file: Blob,
  fileName: string,
  opts: { isImage: boolean; rotation?: RotationDegrees; ownCompanyTaxId?: string },
): Promise<ClientOcrOutcome> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 45_000);
  try {
    const body = new FormData();
    body.append(
      'file',
      opts.isImage ? await prepareImageBlobForOcr(file, opts.rotation) : file,
      opts.isImage ? `${fileName.replace(/\.[^.]+$/, '')}.png` : fileName,
    );
    body.append('originalFileName', fileName);
    if (opts.ownCompanyTaxId) body.append('ownCompanyTaxId', opts.ownCompanyTaxId);

    const res = await fetch('/api/ocr', { method: 'POST', body, signal: ac.signal });
    const d = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok || !d) {
      return {
        ok: false,
        error: typeof d?.error === 'string' ? d.error : `OCR hatası (${res.status}).`,
      };
    }
    return {
      ok: true,
      text: typeof d.text === 'string' ? d.text : '',
      confidence: typeof d.confidence === 'number' ? d.confidence : 0,
      source: d.source === 'pdf_text' ? 'pdf_text' : 'ocr',
      warnings: Array.isArray(d.warnings)
        ? d.warnings.filter((w): w is string => typeof w === 'string')
        : [],
      parsed: d.parsed && typeof d.parsed === 'object' ? (d.parsed as ParsedInvoiceResult) : null,
    };
  } catch (err) {
    if (err instanceof Error && err.message.includes('güvenlik sınırını')) throw err;
    return { ok: false, error: 'OCR analizi tamamlanamadı.' };
  } finally {
    clearTimeout(timer);
  }
}
