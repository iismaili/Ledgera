export type RotationDegrees = 0 | 90 | 180 | 270;

export const MIN_RECOMMENDED_SHORT_EDGE_PX = 600;
export const MAX_ALLOWED_EDGE_PX = 12_000;
export const MAX_IMAGE_FILE_BYTES = 20 * 1024 * 1024;
export const TARGET_MAX_LONG_EDGE_PX = 2048;

export interface ImageMetadataInput {
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
  readonly rotation?: RotationDegrees;
  readonly targetMaxEdgePx?: number;
  readonly quality?: number;
}

export interface ImagePreprocessAssessment {
  readonly allowed: boolean;
  readonly blockingReason?: string;
  readonly warnings: readonly string[];
  readonly outputWidth: number;
  readonly outputHeight: number;
  readonly estimatedOutputBytes: number;
  readonly estimatedSavingsPct: number;
}

/**
 * FAZ-01 & FAZ-04 görsel kalite ve güvenlik (piksel bombası / boyut limiti) değerlendiricisi.
 * Orijinal dosyayı bozmadan istemci tarafı boyutlandırma/sıkıştırma hedeflerini hesaplar.
 */
export function evaluateImagePreprocess(input: ImageMetadataInput): ImagePreprocessAssessment {
  const width = Math.floor(input.width);
  const height = Math.floor(input.height);
  const bytes = Math.floor(input.bytes);
  const rotation: RotationDegrees = input.rotation ?? 0;
  const targetMaxEdge = Math.max(
    MIN_RECOMMENDED_SHORT_EDGE_PX,
    Math.min(TARGET_MAX_LONG_EDGE_PX, input.targetMaxEdgePx ?? TARGET_MAX_LONG_EDGE_PX),
  );
  const quality = Math.min(0.95, Math.max(0.5, input.quality ?? 0.82));

  if (width <= 0 || height <= 0 || bytes <= 0) {
    return {
      allowed: false,
      blockingReason: 'Geçersiz veya boş görsel boyutu; dosya işlenemedi.',
      warnings: [],
      outputWidth: 0,
      outputHeight: 0,
      estimatedOutputBytes: 0,
      estimatedSavingsPct: 0,
    };
  }

  if (bytes > MAX_IMAGE_FILE_BYTES) {
    return {
      allowed: false,
      blockingReason: 'Dosya boyutu 20 MB üst sınırını aşıyor (HTTP 413 politikası).',
      warnings: [],
      outputWidth: 0,
      outputHeight: 0,
      estimatedOutputBytes: 0,
      estimatedSavingsPct: 0,
    };
  }

  if (width > MAX_ALLOWED_EDGE_PX || height > MAX_ALLOWED_EDGE_PX) {
    return {
      allowed: false,
      blockingReason:
        'Görsel çözünürlüğü 12.000 x 12.000 px piksel bombası sınırını aştığı için reddedildi.',
      warnings: [],
      outputWidth: 0,
      outputHeight: 0,
      estimatedOutputBytes: 0,
      estimatedSavingsPct: 0,
    };
  }

  const warnings: string[] = [];
  const shortEdge = Math.min(width, height);
  const longEdge = Math.max(width, height);

  if (shortEdge < MIN_RECOMMENDED_SHORT_EDGE_PX) {
    warnings.push(
      `Düşük çözünürlük uyarısı: Kısa kenar ${shortEdge} px (önerilen en az ${MIN_RECOMMENDED_SHORT_EDGE_PX} px). OCR doğruluğu düşebilir ve belge zorunlu incelemeye düşer.`,
    );
  }

  const aspectRatio = longEdge / shortEdge;
  if (aspectRatio > 4.5) {
    warnings.push('Çok uzun/dar fiş oranı tespit edildi; kırpma veya net çekim önerilir.');
  }

  const scale = longEdge > targetMaxEdge ? targetMaxEdge / longEdge : 1;
  const scaledW = Math.max(1, Math.round(width * scale));
  const scaledH = Math.max(1, Math.round(height * scale));
  const swapped = rotation === 90 || rotation === 270;
  const outputWidth = swapped ? scaledH : scaledW;
  const outputHeight = swapped ? scaledW : scaledH;

  const pixelRatio = (outputWidth * outputHeight) / (width * height);
  const compressionFactor = Math.min(0.95, 0.32 + quality * 0.52);
  const estimatedOutputBytes = Math.max(
    1024,
    Math.min(bytes, Math.round(bytes * pixelRatio * compressionFactor)),
  );
  const estimatedSavingsPct = Math.max(
    0,
    Math.round(((bytes - estimatedOutputBytes) / bytes) * 100),
  );

  return {
    allowed: true,
    warnings,
    outputWidth,
    outputHeight,
    estimatedOutputBytes,
    estimatedSavingsPct,
  };
}

export interface BrowserPreprocessResult {
  readonly assessment: ImagePreprocessAssessment;
  readonly previewDataUrl: string | null;
  readonly actualOutputBytes: number | null;
  readonly mimeType: string;
}

/**
 * Tarayıcıda HTMLCanvasElement kullanarak orijinal dosyayı bozmadan ön işleme uygular.
 */
export async function preprocessImageFileInBrowser(
  file: File,
  rotation: RotationDegrees,
  targetMaxEdgePx = TARGET_MAX_LONG_EDGE_PX,
  quality = 0.82,
): Promise<BrowserPreprocessResult> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Görsel tarayıcıda açılamadı (bozuk dosya olabilir).'));
      el.src = objectUrl;
    });

    const assessment = evaluateImagePreprocess({
      width: img.naturalWidth,
      height: img.naturalHeight,
      bytes: file.size,
      rotation,
      targetMaxEdgePx,
      quality,
    });

    if (!assessment.allowed) {
      return {
        assessment,
        previewDataUrl: null,
        actualOutputBytes: null,
        mimeType: file.type || 'image/jpeg',
      };
    }

    const canvas = document.createElement('canvas');
    canvas.width = assessment.outputWidth;
    canvas.height = assessment.outputHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return {
        assessment,
        previewDataUrl: null,
        actualOutputBytes: null,
        mimeType: file.type || 'image/jpeg',
      };
    }

    ctx.translate(canvas.width / 2, canvas.height / 2);
    ctx.rotate((rotation * Math.PI) / 180);
    const drawW = rotation === 90 || rotation === 270 ? canvas.height : canvas.width;
    const drawH = rotation === 90 || rotation === 270 ? canvas.width : canvas.height;
    ctx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);

    const outputMime = 'image/webp';
    const previewDataUrl = canvas.toDataURL(outputMime, quality);
    const base64Length = previewDataUrl.split(',')[1]?.length ?? 0;
    const actualOutputBytes = Math.round((base64Length * 3) / 4);

    return {
      assessment,
      previewDataUrl,
      actualOutputBytes,
      mimeType: outputMime,
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
