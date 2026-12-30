/** Client-side image compression so oversized uploads shrink instead of erroring. */

export const FRAME_MAX_BYTES = 8 * 1024 * 1024;
export const REF_MAX_BYTES = 8 * 1024 * 1024;

/** Downscale dimensions to fit maxDim, preserving aspect. Pure, tested. */
export function fitDimensions(w: number, h: number, maxDim: number): { width: number; height: number } {
  if (w <= maxDim && h <= maxDim) return { width: w, height: h };
  const s = maxDim / Math.max(w, h);
  return { width: Math.max(1, Math.round(w * s)), height: Math.max(1, Math.round(h * s)) };
}

/** Quality/dimension steps tried in order until the data URI fits. Pure, tested. */
export function compressionPlan(): Array<{ maxDim: number; quality: number }> {
  return [
    { maxDim: 2048, quality: 0.92 },
    { maxDim: 1920, quality: 0.85 },
    { maxDim: 1600, quality: 0.78 },
    { maxDim: 1280, quality: 0.7 },
    { maxDim: 1024, quality: 0.62 },
    { maxDim: 800, quality: 0.55 },
  ];
}

const dataUrlBytes = (u: string) => Math.floor(((u.length - u.indexOf(',') - 1) * 3) / 4);

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error('Could not read the file.'));
    r.readAsDataURL(file);
  });
}

/**
 * Return a data URI for the image, auto-compressing (canvas JPEG) when it
 * exceeds maxBytes. Small images pass through untouched, so an exact start
 * frame stays pixel-exact unless it was oversized. Throws a clear error only
 * when even the smallest step cannot fit.
 */
export async function imageToDataUrl(file: File, maxBytes: number): Promise<{ dataUrl: string; compressed: boolean }> {
  if (file.size <= maxBytes) return { dataUrl: await readAsDataUrl(file), compressed: false };
  const bitmap = await createImageBitmap(file);
  try {
    for (const step of compressionPlan()) {
      const { width, height } = fitDimensions(bitmap.width, bitmap.height, step.maxDim);
      const canvas = document.createElement('canvas');
      canvas.width = width; canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) break;
      ctx.drawImage(bitmap, 0, 0, width, height);
      const dataUrl = canvas.toDataURL('image/jpeg', step.quality);
      if (dataUrlBytes(dataUrl) <= maxBytes) return { dataUrl, compressed: true };
    }
  } finally { bitmap.close(); }
  throw new Error(`${file.name} is too large even after compression. Please use a smaller image.`);
}
