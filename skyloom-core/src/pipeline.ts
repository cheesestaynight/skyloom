import { formatUsd } from './types.ts';
import type { Aspect, Call, MicroUsd, VideoCall } from './types.ts';
import type { JobQueue, JobResult } from './queue.ts';
import type { Registry } from './registry.ts';

export interface BatchSpec {
  /** One idea per line from the user's list. */
  ideas: readonly string[];
  video: { durationSec: number; aspect: Aspect; resolution: VideoCall['resolution'] };
  /** `image` makes one still per idea (sized from `video.aspect`) instead of a clip. `chain` makes one still per idea, then animates it into a clip. Default `video`. */
  kind?: 'video' | 'image' | 'chain';
  /** Word used in the estimate text. Default "video" / "image" / "cặp ảnh+video". */
  noun?: string;
  /** Turn each short idea into a detailed scene prompt with a text provider first. */
  expandWithText?: boolean;
  /** Images made per idea (image batches only). Default 1, max 10. */
  imagesPerIdea?: number;
  /** Reference images for image-to-image (public https URLs or base64 data URIs). */
  referenceImages?: string[];
  /** Fixed first frame for video batches (a Library image): a public https URL or a base64 data URI. Chain batches generate their own still per idea instead. */
  firstFrameImage?: string;
  system?: string;
}
export interface Estimate { perItem: MicroUsd; total: MicroUsd; text: string }

/** Long edge of generated stills, px. */
const IMAGE_LONG_EDGE = 1024;
export const imageSize = (aspect: Aspect): { width: number; height: number } =>
  aspect === '9:16' ? { width: 576, height: IMAGE_LONG_EDGE } : aspect === '16:9' ? { width: IMAGE_LONG_EDGE, height: 576 } : { width: IMAGE_LONG_EDGE, height: IMAGE_LONG_EDGE };

/** A 1×1 transparent PNG. Only ever used to price a chain's video leg (the probe is never sent): a video call carrying an imageUrl prices against image-to-video providers only. */
export const CHAIN_PROBE_IMAGE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

export const imageCall = (spec: BatchSpec, prompt: string): Call =>
  ({ kind: 'image', prompt, ...imageSize(spec.video.aspect), ...(spec.referenceImages?.length ? { imageUrls: spec.referenceImages } : {}) });

export const videoCall = (spec: BatchSpec, prompt: string, imageUrl?: string): Call =>
  ({ kind: 'video', prompt, ...spec.video, ...(imageUrl ?? spec.firstFrameImage ? { imageUrl: imageUrl ?? spec.firstFrameImage } : {}) });

const mediaCall = (spec: BatchSpec, prompt: string): Call =>
  spec.kind === 'image' ? imageCall(spec, prompt) : videoCall(spec, prompt);

/** Images per idea, clamped to the 1–10 the UI offers (video and chain batches always make one clip). */
const countPerIdea = (spec: BatchSpec): number => spec.kind === 'image' ? Math.min(10, Math.max(1, Math.floor(spec.imagesPerIdea ?? 1) || 1)) : 1;

/** Price the batch with the cheapest registered providers, before a single request is sent. */
export function estimateBatch(registry: Registry, spec: BatchSpec): Estimate {
  const probe = spec.ideas[0] ?? '';
  const t = spec.expandWithText ? registry.cheapest({ kind: 'text', prompt: probe }).cost : 0;
  if (spec.kind === 'chain') {
    // One still + one clip per idea, priced as one unit: the quote is the combined total, and the budget cap is checked against it.
    const image = registry.cheapest(imageCall(spec, probe)).cost;
    const video = registry.cheapest(videoCall(spec, probe, CHAIN_PROBE_IMAGE)).cost;
    const perItem = image + video + t;
    const total = perItem * spec.ideas.length;
    const noun = spec.noun ?? 'cặp ảnh+video';
    return { perItem, total, text: `${spec.ideas.length} ${noun} × ${formatUsd(perItem)} ≈ ${formatUsd(total)}` };
  }
  const v = registry.cheapest(mediaCall(spec, probe)).cost;
  const n = countPerIdea(spec);
  const perItem = v * n + t; // text expansion runs once per idea, not once per image
  const total = perItem * spec.ideas.length;
  const noun = spec.noun ?? (spec.kind === 'image' ? 'image' : 'video');
  const text = n > 1
    ? `${spec.ideas.length} ${noun} (${n} ảnh mỗi ý tưởng) × ${formatUsd(perItem)} ≈ ${formatUsd(total)}`
    : `${spec.ideas.length} ${noun} × ${formatUsd(perItem)} ≈ ${formatUsd(total)}`;
  return { perItem, total, text };
}

export type ItemResult =
  | { idea: string; ok: true; video: JobResult; prompt: string; /** The still a chain animated (absent for plain video batches). */ image?: JobResult }
  | { idea: string; ok: false; error: string };

/** The still a chain animates, as the video call's first frame: its hosted URL, or a data URI when it arrived inline as bytes. */
export const stillImageUrl = (still: JobResult): string | undefined => {
  const m = still.output.media;
  if (!m) return undefined;
  if (m.url) return m.url;
  if (!m.bytes) return undefined;
  const b64 = typeof Buffer !== 'undefined' ? Buffer.from(m.bytes).toString('base64') : btoa(String.fromCharCode(...m.bytes));
  return `data:${m.mime};base64,${b64}`;
};

/** Runs every idea through (optional) text expansion then video. One item failing never stops the batch. */
export async function runBatch(queue: JobQueue, spec: BatchSpec, signal?: AbortSignal): Promise<{ items: ItemResult[]; spent: MicroUsd }> {
  let spent = 0;
  const n = countPerIdea(spec);
  const nested = await Promise.all(
    spec.ideas.map(async (idea, i): Promise<ItemResult[]> => {
      try {
        let prompt = idea;
        if (spec.expandWithText) {
          const t = await queue.run(`text-${i}`, { kind: 'text', prompt: idea, ...(spec.system ? { system: spec.system } : {}), maxTokens: 300 }, signal);
          spent += t.cost;
          prompt = t.output.text ?? idea;
        }
        if (spec.kind === 'chain') {
          // An idea fails as a unit when its still fails: the video leg cannot run without a first frame,
          // so no video request is sent for it — the same rule as step 1's N-images batches.
          const still = await queue.run(`image-${i}`, imageCall(spec, prompt), signal);
          spent += still.cost;
          const firstFrame = stillImageUrl(still);
          if (!firstFrame) throw new Error('Ảnh tạo ra không có địa chỉ để làm khung hình đầu.');
          const video = await queue.run(`video-${i}`, videoCall(spec, prompt, firstFrame), signal);
          spent += video.cost;
          return [{ idea, ok: true as const, video, prompt, image: still }];
        }
        // One media job per image: each is priced, retried and saved on its own. An idea fails as a
        // unit when any of its images fails, so one row per idea stays one row per outcome.
        // The job id keeps the "video-" prefix for stills too: it is only an internal label that UIs parse the index from.
        const videos = await Promise.all(
          Array.from({ length: n }, (_, k) => queue.run(`video-${i * n + k}`, mediaCall(spec, prompt), signal)),
        );
        return videos.map((video) => {
          spent += video.cost;
          return { idea, ok: true as const, video, prompt };
        });
      } catch (e) {
        if (signal?.aborted) throw e;
        return [{ idea, ok: false as const, error: (e as Error).message }];
      }
    }),
  );
  return { items: nested.flat(), spent };
}
