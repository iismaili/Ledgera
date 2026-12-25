import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { sanitizeUntrustedText } from './safe-preview';

const execFileAsync = promisify(execFile);

export const OCR_EXTRACTOR_VERSION = 'ledgera-local-ocr-v2';
export const MAX_OCR_FILE_BYTES = 20 * 1024 * 1024;
export const OCR_TIMEOUT_MS = 35_000;
const MAX_CACHE_ENTRIES = 128;
const MAX_PDF_OCR_PAGES = 2;

export type DetectedBinaryMime = 'image/jpeg' | 'image/png' | 'image/webp' | 'application/pdf';

export interface ServerOcrResult {
  readonly text: string;
  readonly confidence: number;
  readonly source: 'ocr' | 'pdf_text';
  readonly pagesProcessed: number;
  readonly cacheHit: boolean;
  readonly durationMs: number;
  readonly extractorVersion: string;
  readonly warnings: readonly string[];
}

export type ImageOcrRunner = (imageBuffer: Buffer) => Promise<{ text: string; confidence: number }>;

/**
 * Magic-byte tabanlı sıkı dosya biçimi doğrulaması (MIME spoofing engelleme).
 */
export function detectAllowedBinaryMime(bytes: Uint8Array): DetectedBinaryMime | null {
  if (bytes.length < 12) {
    return null;
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  // PDF: %PDF-
  if (
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  ) {
    return 'application/pdf';
  }
  return null;
}

const ocrCache = new Map<string, ServerOcrResult>();

export function clearServerOcrCache(): void {
  ocrCache.clear();
}

function getCachedResult(key: string): ServerOcrResult | null {
  const existing = ocrCache.get(key);
  if (!existing) return null;
  // LRU yenileme
  ocrCache.delete(key);
  ocrCache.set(key, existing);
  return { ...existing, cacheHit: true, durationMs: 0 };
}

function setCachedResult(key: string, result: ServerOcrResult): void {
  if (ocrCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = ocrCache.keys().next().value;
    if (oldestKey) {
      ocrCache.delete(oldestKey);
    }
  }
  ocrCache.set(key, result);
}

interface TsvWord {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly bottom: number;
  readonly centerY: number;
  readonly conf: number;
  readonly text: string;
}

interface TsvRow {
  words: TsvWord[];
  top: number;
  bottom: number;
  centerY: number;
  avgHeight: number;
}

/**
 * Tesseract TSV kelime koordinatlarından görsel yatay satırları yeniden kurar.
 * İki sütunlu faturalarda ve çizgili toplam kutularında etiket ile tutarın ayrılmasını önler.
 */
export function reconstructLinesFromTsv(tsv: string): string {
  if (!tsv || tsv.trim().length === 0) {
    return '';
  }

  const words: TsvWord[] = [];
  const rawLines = tsv.split(/\r?\n/);

  for (const rawLine of rawLines) {
    if (!rawLine) continue;
    const cols = rawLine.split('\t');
    if (cols.length < 12 || cols[0] !== '5') continue;

    const text = cols.slice(11).join(' ').trim();
    if (!text) continue;

    const left = Number(cols[6]);
    const top = Number(cols[7]);
    const width = Number(cols[8]);
    const height = Number(cols[9]);
    const conf = Number(cols[10]);

    if (
      !Number.isFinite(left) ||
      !Number.isFinite(top) ||
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width <= 0 ||
      height <= 0
    ) {
      continue;
    }

    // Tablo çizgisi / kenarlık gürültülerini temizle
    if (/^[|_=~\\/-]+$/.test(text) && (!Number.isFinite(conf) || conf < 55)) {
      continue;
    }
    if (height > 180 && text.length <= 2) {
      continue;
    }

    words.push({
      left,
      top,
      width,
      height,
      bottom: top + height,
      centerY: top + height / 2,
      conf: Number.isFinite(conf) ? conf : 0,
      text,
    });
  }

  if (words.length === 0) {
    return '';
  }

  words.sort((a, b) => a.top - b.top || a.left - b.left);

  const rows: TsvRow[] = [];
  for (const word of words) {
    let bestRow: TsvRow | null = null;
    let bestDist = Number.POSITIVE_INFINITY;

    for (const row of rows) {
      const overlap = Math.min(row.bottom, word.bottom) - Math.max(row.top, word.top);
      const minH = Math.max(1, Math.min(row.avgHeight, word.height));
      const dist = Math.abs(word.centerY - row.centerY);
      const sameLine = overlap / minH >= 0.35 || dist <= Math.max(6, minH * 0.48);
      if (sameLine && dist < bestDist) {
        bestDist = dist;
        bestRow = row;
      }
    }

    if (bestRow) {
      bestRow.words.push(word);
      const count = bestRow.words.length;
      bestRow.centerY = (bestRow.centerY * (count - 1) + word.centerY) / count;
      bestRow.avgHeight = (bestRow.avgHeight * (count - 1) + word.height) / count;
      bestRow.top = Math.min(bestRow.top, word.top);
      bestRow.bottom = Math.max(bestRow.bottom, word.bottom);
    } else {
      rows.push({
        words: [word],
        top: word.top,
        bottom: word.bottom,
        centerY: word.centerY,
        avgHeight: word.height,
      });
    }
  }

  rows.sort((a, b) => a.centerY - b.centerY);

  const renderedLines: string[] = [];
  for (const row of rows) {
    row.words.sort((a, b) => a.left - b.left);
    const columnGapThreshold = Math.max(24, row.avgHeight * 1.8);
    let lineText = '';
    let prev: TsvWord | null = null;

    for (const word of row.words) {
      if (!prev) {
        lineText = word.text;
      } else {
        const gap = word.left - (prev.left + prev.width);
        lineText += gap >= columnGapThreshold ? `    ${word.text}` : ` ${word.text}`;
      }
      prev = word;
    }

    const trimmed = lineText.trim();
    if (trimmed) {
      renderedLines.push(trimmed);
    }
  }

  return renderedLines.join('\n');
}

interface TesseractWorkerHandle {
  recognize: (
    image: Buffer,
    options?: Record<string, unknown>,
    output?: Record<string, boolean>,
  ) => Promise<{ data: { text: string; confidence: number; tsv?: string | null } }>;
  setParameters: (params: Record<string, string>) => Promise<unknown>;
  terminate: () => Promise<unknown>;
}

let sharedWorkerPromise: Promise<TesseractWorkerHandle> | null = null;
let workerQueue: Promise<void> = Promise.resolve();

function resolveLocalTurLangPath(): string {
  const req = createRequire(import.meta.url);
  const turPkg = req('@tesseract.js-data/tur') as { langPath: string };
  return turPkg.langPath;
}

async function getOrCreateTesseractWorker(): Promise<TesseractWorkerHandle> {
  if (!sharedWorkerPromise) {
    sharedWorkerPromise = (async () => {
      const tesseract = await import('tesseract.js');
      const langPath = resolveLocalTurLangPath();
      const worker = await tesseract.createWorker('tur', 1, {
        langPath,
        gzip: true,
        cacheMethod: 'none',
      });
      await worker.setParameters({
        preserve_interword_spaces: '1',
        user_defined_dpi: '300',
        tessedit_pageseg_mode: tesseract.PSM.AUTO,
      });
      return worker as unknown as TesseractWorkerHandle;
    })().catch((err) => {
      sharedWorkerPromise = null;
      throw err;
    });
  }
  return sharedWorkerPromise;
}

async function resetTesseractWorker(): Promise<void> {
  const current = sharedWorkerPromise;
  sharedWorkerPromise = null;
  if (!current) return;
  try {
    const worker = await current;
    await worker.terminate();
  } catch {
    // Kapatma hatası yoksayılır
  }
}

function scoreOcrOutcome(text: string, confidence: number): number {
  const alnumCount = (text.match(/[0-9A-Za-zÇĞİÖŞÜçğıöşü]/g) ?? []).length;
  const amountTokens = (text.match(/\d+[.,]\d{2}/g) ?? []).length;
  return alnumCount + amountTokens * 18 + confidence * 2;
}

function extractOutcomeTextAndConfidence(data: {
  text: string;
  confidence: number;
  tsv?: string | null;
}): { text: string; confidence: number } {
  const fromTsv = data.tsv ? reconstructLinesFromTsv(data.tsv) : '';
  const chosenRaw =
    fromTsv.length >= Math.floor((data.text ?? '').trim().length * 0.65)
      ? fromTsv
      : (data.text ?? '');
  const cleanText = sanitizeUntrustedText(chosenRaw, 24_000).trim();
  const rawConf = Number.isFinite(data.confidence) ? data.confidence : 0;
  const confidence = Math.max(0, Math.min(100, Math.round(rawConf)));
  return { text: cleanText, confidence };
}

export async function runLocalTesseractOcr(
  imageBuffer: Buffer,
  timeoutMs: number = OCR_TIMEOUT_MS,
): Promise<{ text: string; confidence: number }> {
  let releaseQueue: (() => void) | undefined;
  const previous = workerQueue;
  workerQueue = new Promise<void>((resolve) => {
    releaseQueue = resolve;
  });

  await previous;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const startedAt = Date.now();
  try {
    const worker = await getOrCreateTesseractWorker();
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('Yerel OCR işlemi zaman aşımına uğradı.'));
      }, timeoutMs);
    });

    const firstRaw = await Promise.race([
      worker.recognize(imageBuffer, {}, { text: true, tsv: true }),
      timeoutPromise,
    ]);
    let best = extractOutcomeTextAndConfidence(firstRaw.data);

    // Düşük güven veya yetersiz metinde tek seferlik PSM 6 (tekdüze blok) denemesi
    const remainingMs = timeoutMs - (Date.now() - startedAt);
    if ((best.text.length < 80 || best.confidence < 58) && remainingMs > 8_000) {
      try {
        await worker.setParameters({ tessedit_pageseg_mode: '6' });
        const secondRaw = await Promise.race([
          worker.recognize(imageBuffer, {}, { text: true, tsv: true }),
          timeoutPromise,
        ]);
        const alt = extractOutcomeTextAndConfidence(secondRaw.data);
        if (
          scoreOcrOutcome(alt.text, alt.confidence) > scoreOcrOutcome(best.text, best.confidence)
        ) {
          best = alt;
        }
      } finally {
        await worker.setParameters({ tessedit_pageseg_mode: '3' }).catch(() => undefined);
      }
    }

    return best;
  } catch (err) {
    await resetTesseractWorker();
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    releaseQueue?.();
  }
}

async function tryExtractPdfTextWithPoppler(pdfPath: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      'pdftotext',
      ['-layout', '-enc', 'UTF-8', '-f', '1', '-l', String(MAX_PDF_OCR_PAGES), pdfPath, '-'],
      {
        timeout: 10_000,
        maxBuffer: 2 * 1024 * 1024,
      },
    );
    return sanitizeUntrustedText(stdout ?? '', 24_000).trim();
  } catch {
    return '';
  }
}

async function renderPdfPagesToPng(pdfPath: string, outDir: string): Promise<Buffer[]> {
  const outPrefix = join(outDir, 'page');
  await execFileAsync(
    'pdftoppm',
    ['-png', '-r', '260', '-f', '1', '-l', String(MAX_PDF_OCR_PAGES), pdfPath, outPrefix],
    {
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
    },
  );
  const files = (await readdir(outDir))
    .filter((name) => name.startsWith('page-') && name.endsWith('.png'))
    .sort((a, b) => a.localeCompare(b, 'en'));

  const buffers: Buffer[] = [];
  for (const name of files.slice(0, MAX_PDF_OCR_PAGES)) {
    buffers.push(await readFile(join(outDir, name)));
  }
  return buffers;
}

export async function runServerDocumentOcr(
  fileBuffer: Buffer,
  options: {
    readonly runner?: ImageOcrRunner;
    readonly bypassCache?: boolean;
  } = {},
): Promise<ServerOcrResult> {
  const startedAt = Date.now();
  if (fileBuffer.length === 0) {
    throw new Error('Boş dosya analiz edilemez.');
  }
  if (fileBuffer.length > MAX_OCR_FILE_BYTES) {
    throw new Error('Dosya boyutu 20 MB sınırını aşıyor.');
  }

  const detectedMime = detectAllowedBinaryMime(fileBuffer);
  if (!detectedMime) {
    throw new Error(
      'Desteklenmeyen veya geçersiz dosya biçimi (yalnızca JPG, PNG, WebP veya PDF).',
    );
  }

  const contentHash = createHash('sha256').update(fileBuffer).digest('hex');
  const cacheKey = `${OCR_EXTRACTOR_VERSION}:${contentHash}`;
  if (!options.bypassCache) {
    const cached = getCachedResult(cacheKey);
    if (cached) {
      return cached;
    }
  }

  const runner = options.runner ?? runLocalTesseractOcr;
  const warnings: string[] = [];

  if (detectedMime === 'application/pdf') {
    const workDir = await mkdtemp(join(tmpdir(), 'ledgera-ocr-'));
    try {
      const pdfPath = join(workDir, 'input.pdf');
      await writeFile(pdfPath, fileBuffer);

      // Önce ucuz/deterministik Kademe 2: PDF metin katmanı
      const pdfText = await tryExtractPdfTextWithPoppler(pdfPath);
      const hasMeaningfulPdfText =
        pdfText.length >= 120 ||
        (pdfText.length >= 40 && /(?:\d+[.,]\d{2}|\d{10,11})/.test(pdfText));
      if (hasMeaningfulPdfText) {
        const result: ServerOcrResult = {
          text: pdfText,
          confidence: 95,
          source: 'pdf_text',
          pagesProcessed: 1,
          cacheHit: false,
          durationMs: Math.max(1, Date.now() - startedAt),
          extractorVersion: OCR_EXTRACTOR_VERSION,
          warnings,
        };
        setCachedResult(cacheKey, result);
        return result;
      }

      // Metin katmanı yoksa veya zayıfsa Kademe 3: Sayfaları PNG'ye çevirip yerel OCR uygula
      let pageBuffers: Buffer[] = [];
      try {
        pageBuffers = await renderPdfPagesToPng(pdfPath, workDir);
      } catch {
        warnings.push('PDF sayfaları görsele dönüştürülemedi; manuel inceleme gerekiyor.');
      }

      if (pageBuffers.length === 0) {
        if (pdfText.length > 0) {
          return {
            text: pdfText,
            confidence: 70,
            source: 'pdf_text',
            pagesProcessed: 1,
            cacheHit: false,
            durationMs: Math.max(1, Date.now() - startedAt),
            extractorVersion: OCR_EXTRACTOR_VERSION,
            warnings,
          };
        }
        return {
          text: '',
          confidence: 0,
          source: 'ocr',
          pagesProcessed: 0,
          cacheHit: false,
          durationMs: Math.max(1, Date.now() - startedAt),
          extractorVersion: OCR_EXTRACTOR_VERSION,
          warnings:
            warnings.length > 0
              ? warnings
              : ['PDF belgesinde okunabilir metin veya sayfa bulunamadı.'],
        };
      }

      const pageTexts: string[] = [];
      let confSum = 0;
      for (const pngBuf of pageBuffers) {
        const pageRes = await runner(pngBuf);
        if (pageRes.text) {
          pageTexts.push(pageRes.text);
        }
        confSum += pageRes.confidence;
      }

      const combinedOcr = sanitizeUntrustedText(pageTexts.join('\n\n'), 24_000).trim();
      const usePdfFallback = pdfText.length > combinedOcr.length && combinedOcr.length < 40;
      const finalText = usePdfFallback ? pdfText : combinedOcr;
      const avgConf = usePdfFallback ? 75 : Math.round(confSum / pageBuffers.length);

      if (avgConf < 65) {
        warnings.push('OCR güven skoru düşük; alanları belgeden doğrulayın.');
      }

      const result: ServerOcrResult = {
        text: finalText,
        confidence: avgConf,
        source: usePdfFallback ? 'pdf_text' : 'ocr',
        pagesProcessed: pageBuffers.length,
        cacheHit: false,
        durationMs: Math.max(1, Date.now() - startedAt),
        extractorVersion: OCR_EXTRACTOR_VERSION,
        warnings,
      };
      if (finalText.length > 0) {
        setCachedResult(cacheKey, result);
      }
      return result;
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }

  // Görsel dosyaları (JPG, PNG, WebP) — Kademe 3 Yerel OCR
  const ocrOutcome = await runner(fileBuffer);
  if (ocrOutcome.confidence < 65) {
    warnings.push('OCR güven skoru düşük; çıkarılan alanları belgeden doğrulayın.');
  }
  if (!ocrOutcome.text) {
    warnings.push(
      'Görselden okunabilir metin çıkarılamadı; görseli döndürüp tekrar deneyebilirsiniz.',
    );
  }

  const result: ServerOcrResult = {
    text: ocrOutcome.text,
    confidence: ocrOutcome.confidence,
    source: 'ocr',
    pagesProcessed: 1,
    cacheHit: false,
    durationMs: Math.max(1, Date.now() - startedAt),
    extractorVersion: OCR_EXTRACTOR_VERSION,
    warnings,
  };
  if (ocrOutcome.text.length > 0) {
    setCachedResult(cacheKey, result);
  }
  return result;
}
