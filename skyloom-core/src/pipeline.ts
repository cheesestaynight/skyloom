import { formatUsd } from './types.ts';
import type { Aspect, Call, MicroUsd, VideoCall } from './types.ts';
import type { JobQueue, JobResult } from './queue.ts';
import type { Registry } from './registry.ts';

export interface BatchSpec {
  /** One idea per line from the user's list. */
  ideas: readonly string[];
  video: { durationSec: number; aspect: Aspect; resolution: VideoCall['resolution'] };
  /** `image` makes one still per idea (sized from `video.aspect`) instead of a clip. Default `video`. */
  kind?: 'video' | 'image';
  /** Word used in the estimate text. Default "video" / "image". */
  noun?: string;
  /** Turn each short idea into a detailed scene prompt with a text provider first. */
  expandWithText?: boolean;
  /** Images made per idea (image batches only). Default 1, max 10. */
  imagesPerIdea?: number;
  /** Reference images for image-to-image (public https URLs or base64 data URIs). */
  referenceImages?: string[];
  system?: string;
}
export interface Estimate { perItem: MicroUsd; total: MicroUsd; text: string }

/** Long edge of generated stills, px. */
const IMAGE_LONG_EDGE = 1024;
export const imageSize = (aspect: Aspect): { width: number; height: number } =>
  aspect === '9:16' ? { width: 576, height: IMAGE_LONG_EDGE } : aspect === '16:9' ? { width: IMAGE_LONG_EDGE, height: 576 } : { width: IMAGE_LONG_EDGE, height: IMAGE_LONG_EDGE };

const mediaCall = (spec: BatchSpec, prompt: string): Call =>
  spec.kind === 'image'
    ? { kind: 'image', prompt, ...imageSize(spec.video.aspect), ...(spec.referenceImages?.length ? { imageUrls: spec.referenceImages } : {}) }
    : { kind: 'video', prompt, ...spec.video };

/** Images per idea, clamped to the 1–10 the UI offers (video batches always make one clip). */
const countPerIdea = (spec: BatchSpec): number => spec.kind === 'image' ? Math.min(10, Math.max(1, Math.floor(spec.imagesPerIdea ?? 1) || 1)) : 1;

/** Price the batch with the cheapest registered providers, before a single request is sent. */
export function estimateBatch(registry: Registry, spec: BatchSpec): Estimate {
  const probe = spec.ideas[0] ?? '';
  const v = registry.cheapest(mediaCall(spec, probe)).cost;
  const t = spec.expandWithText ? registry.cheapest({ kind: 'text', prompt: probe }).cost : 0;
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
  | { idea: string; ok: true; video: JobResult; prompt: string }
  | { idea: string; ok: false; error: string };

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
