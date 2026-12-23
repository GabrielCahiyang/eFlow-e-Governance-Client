export type ImageCompressionPreset = 'receipt' | 'evidence' | 'avatar';

export interface ImageCompressionResult {
  file: File;
  originalBytes: number;
  finalBytes: number;
  compressed: boolean;
}

interface PresetConfig {
  maxDimension: number;
  initialQuality: number;
  minQuality: number;
  qualityStep: number;
  targetBytes: number;
  skipBelowBytes: number;
}

const PRESETS: Record<ImageCompressionPreset, PresetConfig> = {
  // Keeps thermal receipt TIN, OR numbers, dates, and totals sharp for COA review/printing.
  receipt: {
    maxDimension: 1600,
    initialQuality: 0.82,
    minQuality: 0.70,
    qualityStep: 0.06,
    targetBytes: 350 * 1024,
    skipBelowBytes: 220 * 1024,
  },
  evidence: {
    maxDimension: 1600,
    initialQuality: 0.80,
    minQuality: 0.70,
    qualityStep: 0.05,
    targetBytes: 350 * 1024,
    skipBelowBytes: 220 * 1024,
  },
  avatar: {
    maxDimension: 512,
    initialQuality: 0.82,
    minQuality: 0.72,
    qualityStep: 0.05,
    targetBytes: 120 * 1024,
    skipBelowBytes: 80 * 1024,
  },
};

const COMPRESSIBLE_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MIN_SAVINGS_RATIO = 0.9; // Require at least 10% savings before replacing original.
const processedFiles = new WeakSet<File>();

export function isCompressibleImage(file: File): boolean {
  const mime = (file.type || '').toLowerCase();
  if (COMPRESSIBLE_MIME_TYPES.has(mime)) return true;
  if (!mime || mime === 'application/octet-stream') {
    const ext = file.name.split('.').pop()?.toLowerCase() || '';
    return ext === 'jpg' || ext === 'jpeg' || ext === 'png' || ext === 'webp';
  }
  return false;
}

export function needsImageCompression(
  file: File | null | undefined,
  preset: ImageCompressionPreset = 'evidence',
): boolean {
  if (!file || typeof file.size !== 'number' || file.size <= 0) return false;
  if (processedFiles.has(file)) return false;
  return isCompressibleImage(file) && file.size > PRESETS[preset].skipBelowBytes;
}

function toJpegFileName(name: string): string {
  const trimmed = name.trim() || 'image';
  if (/\.(jpe?g)$/i.test(trimmed)) return trimmed;
  if (/\.[a-z0-9]+$/i.test(trimmed)) return trimmed.replace(/\.[a-z0-9]+$/i, '.jpg');
  return `${trimmed}.jpg`;
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export function formatCompressionSummary(result: ImageCompressionResult): string {
  if (!result.compressed) return '';
  return `Optimized for storage: ${formatByteSize(result.originalBytes)} → ${formatByteSize(result.finalBytes)}`;
}

interface DecodedSource {
  source: CanvasImageSource;
  width: number;
  height: number;
  cleanup: () => void;
}

async function decodeImage(file: File): Promise<DecodedSource | null> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        cleanup: () => {
          if (typeof bitmap.close === 'function') bitmap.close();
        },
      };
    } catch {
      // Fall through to HTMLImageElement loader below.
    }
  }

  if (typeof Image === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return null;
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Image decode failed.'));
      el.src = objectUrl;
    });
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      cleanup: () => URL.revokeObjectURL(objectUrl),
    };
  } catch {
    URL.revokeObjectURL(objectUrl);
    return null;
  }
}

function encodeCanvasBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    if (typeof canvas.toBlob !== 'function') {
      resolve(null);
      return;
    }
    canvas.toBlob((blob) => resolve(blob), 'image/jpeg', quality);
  });
}

function untouched(file: File): ImageCompressionResult {
  return {
    file,
    originalBytes: file.size,
    finalBytes: file.size,
    compressed: false,
  };
}

/**
 * Compresses large JPEG/PNG/WebP images client-side once before upload/hashing.
 * Always passes PDFs, Office docs, GIFs, already-small images, and non-DOM runtimes
 * through untouched, and never re-compresses an already processed File on retry.
 */
export async function compressImageWithInfo(
  file: File,
  preset: ImageCompressionPreset = 'evidence',
): Promise<ImageCompressionResult> {
  if (!file || typeof file.size !== 'number' || file.size <= 0) {
    return untouched(file);
  }
  if (processedFiles.has(file)) {
    return untouched(file);
  }
  const config = PRESETS[preset];
  if (!isCompressibleImage(file) || file.size <= config.skipBelowBytes) {
    processedFiles.add(file);
    return untouched(file);
  }
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return untouched(file);
  }

  let decoded: DecodedSource | null = null;
  try {
    decoded = await decodeImage(file);
    if (!decoded || decoded.width <= 0 || decoded.height <= 0) {
      return untouched(file);
    }

    const longestEdge = Math.max(decoded.width, decoded.height);
    const scale = longestEdge > config.maxDimension ? config.maxDimension / longestEdge : 1;
    const width = Math.max(1, Math.round(decoded.width * scale));
    const height = Math.max(1, Math.round(decoded.height * scale));

    const canvas = document.createElement('canvas');
    if (!canvas || typeof canvas.getContext !== 'function') {
      return untouched(file);
    }
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return untouched(file);
    }

    // Fill white background before drawing so transparent PNGs never turn black in JPEG.
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(decoded.source, 0, 0, width, height);

    let bestBlob: Blob | null = null;
    for (
      let quality = config.initialQuality;
      quality >= config.minQuality - 0.001;
      quality = Math.round((quality - config.qualityStep) * 100) / 100
    ) {
      const clamped = Math.max(config.minQuality, quality);
      const candidate = await encodeCanvasBlob(canvas, clamped);
      if (!candidate || candidate.size <= 0) break;
      bestBlob = candidate;
      if (candidate.size <= config.targetBytes || clamped <= config.minQuality) break;
    }

    if (!bestBlob || bestBlob.size <= 0 || bestBlob.size > file.size * MIN_SAVINGS_RATIO) {
      processedFiles.add(file);
      return untouched(file);
    }

    const optimized = new File([bestBlob], toJpegFileName(file.name), {
      type: 'image/jpeg',
      lastModified: file.lastModified || Date.now(),
    });
    processedFiles.add(optimized);
    return {
      file: optimized,
      originalBytes: file.size,
      finalBytes: optimized.size,
      compressed: true,
    };
  } catch {
    return untouched(file);
  } finally {
    decoded?.cleanup();
  }
}

export async function compressImageFile(
  file: File,
  preset: ImageCompressionPreset = 'evidence',
): Promise<File> {
  return (await compressImageWithInfo(file, preset)).file;
}

export async function compressImageFiles(
  files: File[],
  preset: ImageCompressionPreset = 'evidence',
): Promise<File[]> {
  return Promise.all(files.map((file) => compressImageFile(file, preset)));
}
