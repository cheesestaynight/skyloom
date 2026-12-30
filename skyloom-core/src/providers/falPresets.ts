import { ProviderError } from '../types.ts';
import type { Aspect, VideoCall } from '../types.ts';

/**
 * Per-model request shapes for fal video endpoints, taken from each model's own machine-readable page
 * (https://fal.ai/models/<id>/llms.txt and its OpenAPI schema) on 2026-10-17, Veo 3.1 re-checked 2026-12-04,
 * image-to-video endpoints checked 2026-12-04 (Kling v3 Standard I2V, Veo 3.1 Standard/Fast/Lite I2V).
 * Parameter names, types and prices differ per model, so each preset says how to build that model's body.
 * Nothing here has been run against the live service with a real key.
 */

/** USD per second: flat, or split by audio when the price depends on it (Kling, Veo). */
export type FalPrice = number | { audio: number; silent: number };

export interface FalPreset {
  id: string;
  label: string;
  /** Suggested fal endpoint id; the user can change it, but then the built-in prices no longer apply. */
  model: string;
  /** Inclusive range of whole seconds the model accepts. */
  seconds: readonly [number, number];
  /** Discrete durations the model accepts (e.g. Veo 4/6/8 s). When set, it replaces the `seconds` range check. */
  durations?: readonly number[];
  /** Send `duration` as a string ("5"), a number (5), or a string with an "s" suffix ("8s"). */
  durationType: 'string' | 'number' | 'string-s';
  /** Send a `resolution` field (only for models that have one). */
  resolution: boolean;
  /** Longest prompt the model accepts. */
  maxPrompt: number;
  /** Fixed body fields sent by default (the user's extra parameters can override them). */
  fields: Record<string, unknown>;
  /** USD per second as listed by fal, by resolution; `default` when price does not depend on it. No `default` leg on Veo: a resolution with no leg (4K) has no price and fails loudly instead of mispricing. */
  usdPerSecond: { default?: FalPrice; '720p'?: FalPrice; '1080p'?: FalPrice; '4k'?: FalPrice };
  /** The listed prices only hold while these body fields keep these values; if the user overrides one, they must enter a price. */
  priceAssumes: Record<string, unknown>;
  /** Aspect ratios the model accepts; unset means any aspect the app offers. */
  aspects?: readonly Aspect[];
  /** Resolutions the model accepts; unset means any resolution the app offers. 4K stays listed here for Standard/Fast but dormant: the app's resolution type is 720p/1080p only. */
  resolutions?: readonly ('720p' | '1080p' | '4k')[];
  /** The endpoint takes no image input (text-to-video only); a call carrying one fails locally instead of sending a bad field. */
  textToVideoOnly?: boolean;
  /** The endpoint takes only image-to-video; a call without a first frame fails locally. */
  imageToVideoOnly?: boolean;
  /** Request field carrying the first frame. Default `image_url`; Kling I2V uses `start_image_url`. */
  imageField?: string;
  /** Request field carrying the locked last frame, when this endpoint supports one. Absent = end frame unsupported. */
  endImageField?: string;
  /** The endpoint requires both first and last frames (Veo first-last-frame). */
  endImageRequired?: boolean;
  /** Send an `aspect_ratio` field. Default true; Kling I2V has no such parameter (the aspect comes from the image). */
  aspectRatio?: boolean;
  /** Reference-to-video endpoint: takes `reference_image_urls` (named @Image1, @Image2, ... in the prompt), needs at least one, and takes no first frame. Absent = reference images unsupported. */
  referenceImages?: boolean;
  source: string;
}

export const FAL_PRESETS: readonly FalPreset[] = [
  {
    id: 'kling-v3-standard', label: 'Kling v3 Standard', model: 'fal-ai/kling-video/v3/standard/text-to-video',
    seconds: [3, 15], durationType: 'string', resolution: false, maxPrompt: 2500,
    // fal lists $0.084/s with audio off and $0.126/s with audio on; audio defaults to OFF in our body.
    fields: { generate_audio: false }, usdPerSecond: { default: { audio: 0.126, silent: 0.084 } }, priceAssumes: {},
    source: 'https://fal.ai/models/fal-ai/kling-video/v3/standard/text-to-video/llms.txt',
  },
  {
    id: 'kling-v3-standard-i2v', label: 'Kling v3 Standard (image-to-video)', model: 'fal-ai/kling-video/v3/standard/image-to-video',
    // Separate endpoint from T2V (checked 2026-12-04): the first frame goes in `start_image_url` (there is no
    // `image_url`, `aspect_ratio` or `resolution` field — the aspect comes from the image). Durations 3–15 s
    // and prices ($0.084/s silent, $0.126/s audio) match T2V. Audio defaults to OFF in our body, as for T2V.
    seconds: [3, 15], durationType: 'string', resolution: false, maxPrompt: 2500,
    fields: { generate_audio: false }, usdPerSecond: { default: { audio: 0.126, silent: 0.084 } }, priceAssumes: {},
    imageToVideoOnly: true, imageField: 'start_image_url', endImageField: 'end_image_url', aspectRatio: false,
    source: 'https://fal.ai/models/fal-ai/kling-video/v3/standard/image-to-video/llms.txt',
  },
  {
    id: 'wan-v2.7', label: 'Wan 2.7', model: 'fal-ai/wan/v2.7/text-to-video',
    seconds: [2, 15], durationType: 'number', resolution: true, maxPrompt: 5000,
    fields: {}, usdPerSecond: { '720p': 0.1, '1080p': 0.15 }, priceAssumes: {},
    source: 'https://fal.ai/models/fal-ai/wan/v2.7/text-to-video/llms.txt',
  },
  {
    id: 'veo-3.1-lite', label: 'Veo 3.1 Lite', model: 'fal-ai/veo3.1/lite',
    // fal's Lite page (re-checked 2026-12-04): durations 4/6/8 s only, 720p/1080p only (no 4K), 16:9/9:16 only, audio on by default.
    // The T2V page still omits prices, but fal's own Lite IMAGE-TO-VIDEO page (checked 2026-12-04) lists the same
    // table — $0.05/$0.03 (720p) and $0.08/$0.05 (1080p) — so these are fal-listed now, not secondary-source.
    // fal lists no prompt limit for Veo; 20000 comes from a secondary source (Versely, citing the fal schema) — do not lower without a fal source.
    seconds: [4, 8], durations: [4, 6, 8], durationType: 'string-s', resolution: true, maxPrompt: 20000,
    fields: { generate_audio: true }, usdPerSecond: { '720p': { audio: 0.05, silent: 0.03 }, '1080p': { audio: 0.08, silent: 0.05 } }, priceAssumes: {},
    aspects: ['16:9', '9:16'], resolutions: ['720p', '1080p'], textToVideoOnly: true,
    source: 'https://fal.ai/models/fal-ai/veo3.1/lite/api',
  },
  {
    id: 'veo-3.1-fast', label: 'Veo 3.1 Fast', model: 'fal-ai/veo3.1/fast',
    // fal's Fast page (re-checked 2026-12-04): durations 4/6/8 s, 720p/1080p/4k, 16:9/9:16 only, audio on by default.
    // fal lists no prompt limit for Veo; 20000 comes from a secondary source (Versely, citing the fal schema) — do not lower without a fal source.
    seconds: [4, 8], durations: [4, 6, 8], durationType: 'string-s', resolution: true, maxPrompt: 20000,
    fields: { generate_audio: true }, usdPerSecond: { '720p': { audio: 0.15, silent: 0.1 }, '1080p': { audio: 0.15, silent: 0.1 } }, priceAssumes: {},
    aspects: ['16:9', '9:16'], resolutions: ['720p', '1080p', '4k'], textToVideoOnly: true,
    source: 'https://fal.ai/models/fal-ai/veo3.1/fast/api',
  },
  {
    id: 'veo-3.1-standard', label: 'Veo 3.1 Standard (Quality)', model: 'fal-ai/veo3.1',
    // fal's Standard page (re-checked 2026-12-04): durations 4/6/8 s, 720p/1080p/4k, 16:9/9:16 only, audio on by default.
    // "Quality" is the owner's word for fal's Standard tier.
    // fal lists no prompt limit for Veo; 20000 comes from a secondary source (Versely, citing the fal schema) — do not lower without a fal source.
    seconds: [4, 8], durations: [4, 6, 8], durationType: 'string-s', resolution: true, maxPrompt: 20000,
    fields: { generate_audio: true }, usdPerSecond: { '720p': { audio: 0.4, silent: 0.2 }, '1080p': { audio: 0.4, silent: 0.2 } }, priceAssumes: {},
    aspects: ['16:9', '9:16'], resolutions: ['720p', '1080p', '4k'], textToVideoOnly: true,
    source: 'https://fal.ai/models/fal-ai/veo3.1/api',
  },
  {
    id: 'veo-3.1-lite-i2v', label: 'Veo 3.1 Lite (image-to-video)', model: 'fal-ai/veo3.1/lite/image-to-video',
    // Separate endpoint from T2V (checked 2026-12-04): same durations 4/6/8 s, 720p/1080p only, 16:9/9:16 only,
    // audio on by default, and the same prices — listed on fal's own I2V page this time, which also confirms the T2V table.
    seconds: [4, 8], durations: [4, 6, 8], durationType: 'string-s', resolution: true, maxPrompt: 20000,
    fields: { generate_audio: true }, usdPerSecond: { '720p': { audio: 0.05, silent: 0.03 }, '1080p': { audio: 0.08, silent: 0.05 } }, priceAssumes: {},
    aspects: ['16:9', '9:16'], resolutions: ['720p', '1080p'], imageToVideoOnly: true,
    source: 'https://fal.ai/models/fal-ai/veo3.1/lite/image-to-video/llms.txt',
  },
  {
    id: 'veo-3.1-fast-i2v', label: 'Veo 3.1 Fast (image-to-video)', model: 'fal-ai/veo3.1/fast/image-to-video',
    // Separate endpoint from T2V (checked 2026-12-04): same durations 4/6/8 s, 720p/1080p/4k, 16:9/9:16 only,
    // audio on by default, same prices as T2V Fast ($0.15/$0.10 at 720p/1080p; 4K unpriced here, as for T2V).
    seconds: [4, 8], durations: [4, 6, 8], durationType: 'string-s', resolution: true, maxPrompt: 20000,
    fields: { generate_audio: true }, usdPerSecond: { '720p': { audio: 0.15, silent: 0.1 }, '1080p': { audio: 0.15, silent: 0.1 } }, priceAssumes: {},
    aspects: ['16:9', '9:16'], resolutions: ['720p', '1080p', '4k'], imageToVideoOnly: true,
    source: 'https://fal.ai/models/fal-ai/veo3.1/fast/image-to-video/llms.txt',
  },
  {
    id: 'veo-3.1-standard-i2v', label: 'Veo 3.1 Standard (image-to-video)', model: 'fal-ai/veo3.1/image-to-video',
    // Separate endpoint from T2V (checked 2026-12-04): same durations 4/6/8 s, 720p/1080p/4k, 16:9/9:16 only,
    // audio on by default, same prices as T2V Standard ($0.40/$0.20 at 720p/1080p; 4K unpriced here, as for T2V).
    // Input images up to 8 MB (fal's I2V page); a chain still is a ~1 MB PNG, a Library frame is capped at 8 MB on read.
    seconds: [4, 8], durations: [4, 6, 8], durationType: 'string-s', resolution: true, maxPrompt: 20000,
    fields: { generate_audio: true }, usdPerSecond: { '720p': { audio: 0.4, silent: 0.2 }, '1080p': { audio: 0.4, silent: 0.2 } }, priceAssumes: {},
    aspects: ['16:9', '9:16'], resolutions: ['720p', '1080p', '4k'], imageToVideoOnly: true,
    source: 'https://fal.ai/models/fal-ai/veo3.1/image-to-video/llms.txt',
  },
  {
    id: 'veo-3.1-first-last-frame', label: 'Veo 3.1 First + Last Frame', model: 'fal-ai/veo3.1/first-last-frame-to-video',
    // Dedicated fal endpoint (checked 2026-12-29): first_frame_url + last_frame_url, both required,
    // durations 4/6/8 s, 720p/1080p, 16:9/9:16, $0.40/s with audio / $0.20/s silent at 720p and 1080p.
    seconds: [4, 8], durations: [4, 6, 8], durationType: 'string-s', resolution: true, maxPrompt: 20000,
    fields: { generate_audio: true }, usdPerSecond: { '720p': { audio: 0.4, silent: 0.2 }, '1080p': { audio: 0.4, silent: 0.2 } }, priceAssumes: {},
    aspects: ['16:9', '9:16'], resolutions: ['720p', '1080p'], imageToVideoOnly: true,
    imageField: 'first_frame_url', endImageField: 'last_frame_url', endImageRequired: true,
    source: 'https://fal.ai/models/fal-ai/veo3.1/first-last-frame-to-video/api',
  },
  {
    id: 'muse-video-2', label: 'Muse Video 2.0', model: 'meta/muse-video-2/text-to-video',
    // fal OpenAPI checked 2026-12-30: prompt (max 32000), duration 4-30 whole seconds (number),
    // resolution 720p only, aspect 16:9/9:16/1:1/4:3/3:4/21:9 (app offers the first three), audio included.
    // Price $0.08/s standard; fal runs 50% off ($0.04/s) until midnight PT Jan 1 2027.
    // Quotes use the standard rate so caps stay safe after the promo ends.
    seconds: [4, 30], durationType: 'number', resolution: true, maxPrompt: 32000,
    fields: {}, usdPerSecond: { default: 0.08 }, priceAssumes: {},
    aspects: ['16:9', '9:16', '1:1'], resolutions: ['720p'], textToVideoOnly: true,
    source: 'https://fal.ai/models/meta/muse-video-2/text-to-video/api',
  },
  {
    id: 'muse-video-2-i2v', label: 'Muse Video 2.0 (image-to-video)', model: 'meta/muse-video-2/image-to-video',
    // fal OpenAPI checked 2026-12-30: prompt (max 31964) + required image_url first frame (exact uploaded
    // image, no regeneration), duration 4-30 whole seconds (number), resolution 720p only, optional
    // aspect_ratio. No end-frame field: a locked end frame is blocked, never dropped.
    // Price $0.08/s standard ($0.04/s promo until midnight PT Jan 1 2027); quotes use standard.
    seconds: [4, 30], durationType: 'number', resolution: true, maxPrompt: 31964,
    fields: {}, usdPerSecond: { default: 0.08 }, priceAssumes: {},
    aspects: ['16:9', '9:16', '1:1'], resolutions: ['720p'], imageToVideoOnly: true,
    source: 'https://fal.ai/models/meta/muse-video-2/image-to-video/api',
  },
  {
    id: 'muse-video-2-reference', label: 'Muse Video 2.0 (reference-to-video)', model: 'meta/muse-video-2/reference-to-video',
    // fal OpenAPI checked 2026-12-30: prompt (max 32000, name inputs @Image1, @Image2, ...) +
    // reference_image_urls up to 20 (Skyloom cap 14) + optional reference_audio_urls (not wired),
    // duration 4-30 whole seconds (number), resolution 720p only. No first/end frame field.
    // Price $0.08/s standard ($0.04/s promo until midnight PT Jan 1 2027); quotes use standard.
    seconds: [4, 30], durationType: 'number', resolution: true, maxPrompt: 32000,
    fields: {}, usdPerSecond: { default: 0.08 }, priceAssumes: {},
    aspects: ['16:9', '9:16', '1:1'], resolutions: ['720p'], referenceImages: true,
    source: 'https://fal.ai/models/meta/muse-video-2/reference-to-video/api',
  },
];

export const falPreset = (id: string): FalPreset | undefined => FAL_PRESETS.find((p) => p.id === id);

/** Listed price for a clip, or undefined when the preset's price table does not apply (other model, a price-changing field overridden, or a resolution with no leg). Audio defaults to the preset's own `generate_audio` field, then on. */
export function presetUsdPerSecond(p: FalPreset, model: string, extra: Record<string, unknown> | undefined, resolution: string): number | undefined {
  if (model !== p.model) return undefined;
  for (const [k, v] of Object.entries(p.priceAssumes)) if (extra && k in extra && extra[k] !== v) return undefined;
  const entry = p.usdPerSecond[resolution as '720p' | '1080p' | '4k'] ?? p.usdPerSecond.default;
  if (entry === undefined) return undefined;
  if (typeof entry === 'number') return entry;
  const audio = extra?.generate_audio ?? p.fields.generate_audio ?? true;
  if (typeof audio !== 'boolean') return undefined;
  return audio ? entry.audio : entry.silent;
}
/** True when every resolution the app can ask for has a listed price, for both audio legs (audio is user-flippable, so one priced leg is not enough). */
export const presetCanPrice = (p: FalPreset, model: string, extra?: Record<string, unknown>): boolean =>
  (['720p', '1080p'] as const).every((r) =>
    presetUsdPerSecond(p, model, { ...extra, generate_audio: true }, r) !== undefined &&
    presetUsdPerSecond(p, model, { ...extra, generate_audio: false }, r) !== undefined);

/** Human-readable duration allowance, e.g. "4, 6 or 8" for discrete sets, "3 to 15" for ranges. */
export function presetDurationText(p: FalPreset, or = 'or'): string {
  return p.durations ? p.durations.join(', ').replace(/, ([^,]*)$/, ` ${or} $1`) : `${p.seconds[0]} to ${p.seconds[1]}`;
}

/** Why this preset cannot serve this call, or undefined when it can. Purely local: no request is sent. */
export function presetUnservable(p: FalPreset, c: VideoCall): string | undefined {
  const d = c.durationSec;
  if (p.durations) {
    if (!Number.isInteger(d) || !p.durations.includes(d)) return `${p.label} accepts ${presetDurationText(p)} seconds, got ${d}.`;
  } else if (!Number.isInteger(d) || d < p.seconds[0] || d > p.seconds[1]) {
    return `${p.label} accepts ${p.seconds[0]} to ${p.seconds[1]} whole seconds, got ${d}.`;
  }
  if (p.textToVideoOnly && c.imageUrl) return `${p.label} is text-to-video only; it does not accept a first frame.`;
  if (c.referenceImageUrls?.length && !p.referenceImages) return `${p.label} does not support reference images; none of the ${c.referenceImageUrls.length} attached image(s) would be used. Choose Muse Video 2.0 (reference-to-video), or remove the reference images.`;
  if (c.referenceImageUrls && c.referenceImageUrls.length > 20) return `${p.label} accepts at most 20 reference images, got ${c.referenceImageUrls.length}.`;
  if (p.referenceImages && !c.referenceImageUrls?.length) return `${p.label} is reference-to-video; it needs at least one reference image (named @Image1, @Image2, ... in the prompt).`;
  if (p.referenceImages && c.imageUrl) return `${p.label} takes reference images, not a first frame. Attach the image as a reference (@Image1), or use Muse Video 2.0 (image-to-video) for an exact start frame.`;
  if (c.endImageUrl && !p.endImageField) return `${p.label} does not support a locked end frame. Choose Kling image-to-video or Veo First + Last Frame, or remove the end frame.`;
  if (p.endImageRequired && !c.endImageUrl) return `${p.label} needs both a first frame and a locked end frame.`;
  if (p.imageToVideoOnly && !c.imageUrl) return `${p.label} is image-to-video only; it needs a first frame.`;
  if (p.aspects && !p.aspects.includes(c.aspect)) return `${p.label} supports aspect ratios ${p.aspects.join(', ')}, got ${c.aspect}.`;
  if (p.resolutions && !p.resolutions.includes(c.resolution)) return `${p.label} supports resolutions ${p.resolutions.join(', ')}, got ${c.resolution}.`;
  if (c.prompt.length > p.maxPrompt) return `${p.label} accepts prompts up to ${p.maxPrompt} characters, got ${c.prompt.length}.`;
  return undefined;
}

/** Build the request body for a preset. Unservable calls fail locally and permanently, instead of paying for a 422 round trip. */
export function presetInput(p: FalPreset, c: VideoCall): Record<string, unknown> {
  const why = presetUnservable(p, c);
  if (why) throw new ProviderError(why, { retryable: false });
  return {
    ...p.fields,
    prompt: c.prompt,
    duration: p.durationType === 'string' ? String(c.durationSec) : p.durationType === 'string-s' ? `${c.durationSec}s` : c.durationSec,
    ...(p.aspectRatio !== false ? { aspect_ratio: c.aspect } : {}),
    ...(p.resolution ? { resolution: c.resolution } : {}),
    ...(c.imageUrl ? { [p.imageField ?? 'image_url']: c.imageUrl } : {}),
    ...(c.endImageUrl && p.endImageField ? { [p.endImageField]: c.endImageUrl } : {}),
    ...(c.referenceImageUrls?.length && p.referenceImages ? { reference_image_urls: [...c.referenceImageUrls] } : {}),
  };
}
