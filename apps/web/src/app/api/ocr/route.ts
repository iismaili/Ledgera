import { NextResponse } from 'next/server';
import { parseOcrInvoiceText } from '../../../lib/ocr-invoice-parser';
import {
  MAX_OCR_FILE_BYTES,
  detectAllowedBinaryMime,
  runServerDocumentOcr,
} from '../../../lib/server-ocr';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store',
} as const;

export async function POST(request: Request) {
  try {
    const contentType = request.headers.get('content-type') ?? '';
    if (!contentType.toLowerCase().includes('multipart/form-data')) {
      return NextResponse.json(
        { error: 'Geçersiz istek biçimi; multipart/form-data bekleniyor.' },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }

    const formData = await request.formData();
    const uploaded = formData.get('file');
    if (!(uploaded instanceof File)) {
      return NextResponse.json(
        { error: 'Analiz edilecek dosya bulunamadı.' },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }

    if (uploaded.size === 0) {
      return NextResponse.json(
        { error: 'Boş dosya analiz edilemez.' },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }

    if (uploaded.size > MAX_OCR_FILE_BYTES) {
      return NextResponse.json(
        { error: 'Dosya boyutu 20 MB üst sınırını aşıyor.' },
        { status: 413, headers: NO_STORE_HEADERS },
      );
    }

    const arrayBuffer = await uploaded.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    const detectedMime = detectAllowedBinaryMime(buffer);
    if (!detectedMime) {
      return NextResponse.json(
        {
          error:
            'Desteklenmeyen veya geçersiz dosya imzası. Yalnızca JPG, PNG, WebP veya PDF desteklenir.',
        },
        { status: 415, headers: NO_STORE_HEADERS },
      );
    }

    const ownTaxField = formData.get('ownCompanyTaxId');
    const ownCompanyTaxId = typeof ownTaxField === 'string' ? ownTaxField.slice(0, 20) : undefined;
    const origNameField = formData.get('originalFileName');
    const fileName =
      typeof origNameField === 'string' && origNameField.trim().length > 0
        ? origNameField.trim().slice(0, 180)
        : uploaded.name;

    const result = await runServerDocumentOcr(buffer);
    const parsed = result.text ? parseOcrInvoiceText(result.text, fileName, ownCompanyTaxId) : null;
    const warnings = [...result.warnings];
    if (
      parsed &&
      result.text.length > 0 &&
      (!parsed.supplierName || parsed.grandTotal === '0.00') &&
      !warnings.some((w) => w.includes('otomatik eşleştirilemedi'))
    ) {
      warnings.push(
        'Bazı fatura alanları (firma adı veya tutar) otomatik eşleştirilemedi; görsel yamuksa döndürüp "Tekrar Analiz Et" diyebilir veya elle tamamlayabilirsiniz.',
      );
    }

    return NextResponse.json(
      { ...result, warnings, parsed },
      { status: 200, headers: NO_STORE_HEADERS },
    );
  } catch (err) {
    const message =
      err instanceof Error && err.message
        ? err.message
        : 'Belge OCR analizi sırasında beklenmeyen bir hata oluştu.';
    return NextResponse.json({ error: message }, { status: 500, headers: NO_STORE_HEADERS });
  }
}
