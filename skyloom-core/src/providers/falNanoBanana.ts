import { ProviderError, usd } from '../types.ts';
import type { Call, ImageCall, MicroUsd, Output, Provider } from '../types.ts';
import type { Sleep } from '../sync.ts';
import { createFalQueue } from './falQueue.ts';
import { findImage } from './falImage.ts';

/**
 * Nano Banana on fal.ai, priced from fal's own model pages (checked 2026-12-04):
 * classic $0.0398/image, Pro $0.15/image at 1K/2K ($0.30 at 4K — not offered here;
 * the default resolution is fal's own default, overridable via `extraInput`).
 * Classic (`gemini-2.5-flash-image`) was deprecated by Google, shutdown 15 Mar 2027;
 * the successor is Nano Banana 2/2.1 — classic + Pro are built here as ordered, and the
 * successor is a model-id swap away (see the step-1 PR draft).
 */
export const NANO_BANANA = {
  model: 'fal-ai/nano-banana', editModel: 'fal-ai/nano-banana/edit', usdPerImage: 0.0398,
  source: 'https://fal.ai/models/fal-ai/nano-banana',
} as const;
export const NANO_BANANA_PRO = {
  model: 'fal-ai/nano-banana-pro', editModel: 'fal-ai/nano-banana-pro/edit', usdPerImage: 0.15,
  source: 'https://fal.ai/models/fal-ai/nano-banana-pro',
} as const;
const KNOWN = [NANO_BANANA, NANO_BANANA_PRO] as const;

export interface FalNanoBananaConfig {
  id: string;
  label: string;
  apiKey: string;
  /** Default `fal-ai/nano-banana`. */
  model?: string;
  /** USD per image. Optional only for the two listed models; required for any other model. */
  usdPerImage?: number;
  /** Merged over the request body (never over `prompt`), e.g. `{ output_format: "jpeg" }`. */
  extraInput?: Record<string, unknown>;
  baseUrl?: string;
  rpm?: number;
  maxConcurrent?: number;
  pollIntervalMs?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
  sleep?: Sleep;
}

/** Reference images for image-to-image: at most 14 (fal's documented Pro cap, applied to both). */
export const MAX_REFERENCE_IMAGES = 14;
/** Reference images are capped at 50 MB each (decoded bytes). */
export const MAX_REFERENCE_BYTES = 50 * 1024 * 1024;

const DATA_URI = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/;

/**
 * Validate reference images before any paid call: each must be a JPG/PNG/WEBP data URI
 * of at most 50 MB decoded, or a public https URL (fal fetches it). Returns the error, if any.
 */
export function validateReferenceImages(images: unknown): string | undefined {
  if (!Array.isArray(images)) return 'Ảnh tham chiếu phải là một danh sách.';
  if (images.length === 0) return 'Hãy chọn ít nhất một ảnh tham chiếu.';
  if (images.length > MAX_REFERENCE_IMAGES) return `Tối đa ${MAX_REFERENCE_IMAGES} ảnh tham chiếu.`;
  for (const img of images) {
    if (typeof img !== 'string' || !img) return 'Mỗi ảnh tham chiếu phải là một địa chỉ hoặc dữ liệu ảnh.';
    const data = DATA_URI.exec(img);
    if (data) {
      const b64 = data[2]!;
      const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
      if (Math.floor((b64.length * 3) / 4) - padding > MAX_REFERENCE_BYTES) return 'Mỗi ảnh tham chiếu tối đa 50 MB.';
      continue;
    }
    if (img.startsWith('data:')) return 'Ảnh tham chiếu dạng dữ liệu phải là JPG, PNG hoặc WEBP (data:image/jpeg|png|webp;base64,...).';
    let u: URL;
    try { u = new URL(img); } catch { return 'Ảnh tham chiếu phải là địa chỉ https hoặc dữ liệu ảnh (data:image/...).'; }
    if (u.protocol !== 'https:' || u.username || u.password) return 'Ảnh tham chiếu từ địa chỉ web phải dùng https và không chứa tài khoản/mật khẩu.';
  }
  return undefined;
}

/** A first frame for image-to-video is capped at 8 MB decoded: Veo's documented input cap (fal's Veo I2V page); Kling states none, so 8 MB is the common cap. */
export const MAX_FIRST_FRAME_BYTES = 8 * 1024 * 1024;

/**
 * Validate a fixed first frame before any paid call: a JPG/PNG/WEBP data URI of at most 8 MB decoded,
 * or a public https URL (fal fetches it). fal accepts base64 data URIs for file inputs
 * (its model pages' "Files" section), so a Library image read from disk travels as a data URI.
 */
export function validateFirstFrameImage(image: unknown): string | undefined {
  if (typeof image !== 'string' || !image) return 'Khung hình đầu phải là một địa chỉ hoặc dữ liệu ảnh.';
  const data = DATA_URI.exec(image);
  if (data) {
    const b64 = data[2]!;
    const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
    if (Math.floor((b64.length * 3) / 4) - padding > MAX_FIRST_FRAME_BYTES) return 'Khung hình đầu tối đa 8 MB.';
    return undefined;
  }
  if (image.startsWith('data:')) return 'Khung hình đầu dạng dữ liệu phải là JPG, PNG hoặc WEBP (data:image/jpeg|png|webp;base64,...).';
  let u: URL;
  try { u = new URL(image); } catch { return 'Khung hình đầu phải là địa chỉ https hoặc dữ liệu ảnh (data:image/...).'; }
  if (u.protocol !== 'https:' || u.username || u.password) return 'Khung hình đầu từ địa chỉ web phải dùng https và không chứa tài khoản/mật khẩu.';
  return undefined;
}

/** fal's aspect ratios for Nano Banana (plus `auto`, which the app never sends). */
const ASPECT_RATIOS = ['21:9', '16:9', '3:2', '4:3', '5:4', '1:1', '4:5', '3:4', '2:3', '9:16'] as const;

/** Pick the listed aspect ratio closest to the requested size (the batch sizes map exactly). */
export function nanoAspectRatio(width: number, height: number): string {
  const want = Math.log(width / height);
  let best: (typeof ASPECT_RATIOS)[number] = ASPECT_RATIOS[0]!;
  let bestDiff = Infinity;
  for (const r of ASPECT_RATIOS) {
    const [w, h] = r.split(':').map(Number) as [number, number];
    const diff = Math.abs(Math.log(w / h) - want);
    if (diff < bestDiff) { bestDiff = diff; best = r; }
  }
  return best;
}

/**
 * Image provider for fal's queue API (one image per call), mirroring `falImage`.
 * With reference images it calls the `/edit` endpoint (image-to-image); otherwise text-to-image.
 * `maxConcurrent` is 3 like FLUX: the queue reserves budget per attempt, so concurrency
 * cannot overspend — it only bounds how many fal jobs run at once.
 */
export function falNanoBanana(c: FalNanoBananaConfig): Provider {
  const model = c.model ?? NANO_BANANA.model;
  const known = KNOWN.find((k) => k.model === model);
  const rate = c.usdPerImage ?? known?.usdPerImage;
  if (rate === undefined) throw new Error(`${c.id}: no price known. Enter the USD per image for ${model}.`);
  const queue = createFalQueue(c);
  return {
    id: c.id,
    label: c.label,
    kinds: ['image'],
    ...(c.rpm !== undefined ? { rpm: c.rpm } : {}),
    maxConcurrent: c.maxConcurrent ?? 3,
    estimate(call: Call): MicroUsd {
      return call.kind === 'image' ? usd(rate) : 0;
    },
    async run(call: Call, signal: AbortSignal): Promise<Output> {
      if (call.kind !== 'image') throw new ProviderError(`${c.id} only serves images.`, { retryable: false });
      const refs = (call as ImageCall).imageUrls;
      if (refs !== undefined) {
        const bad = validateReferenceImages(refs);
        if (bad) throw new ProviderError(`${c.id}: ${bad}`, { retryable: false });
      }
      const edit = refs !== undefined && refs.length > 0;
      const endpoint = edit ? (known?.editModel ?? `${model}/edit`) : model;
      const result = await queue.run(endpoint, {
        num_images: 1,
        aspect_ratio: nanoAspectRatio(call.width ?? 1024, call.height ?? 1024),
        output_format: 'png',
        safety_tolerance: 4,
        ...c.extraInput,
        ...(edit ? { image_urls: refs } : {}),
        prompt: call.prompt,
      }, signal);
      const img = findImage(result);
      if (!img) throw new ProviderError(`${c.id} finished without an image URL.`, { retryable: false });
      return { media: { url: img.url, mime: img.mime } };
    },
  };
}
