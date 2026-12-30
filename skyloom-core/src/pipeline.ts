import { formatUsd, NoProviderError } from './types.ts';
import type { Aspect, Call, MicroUsd, VideoCall } from './types.ts';
import type { JobQueue, JobResult } from './queue.ts';
import type { Registry, Strategy } from './registry.ts';

export interface BatchSpec {
  /** One idea per line from the user's list. */
  ideas: readonly string[];
  video: { durationSec: number; aspect: Aspect; resolution: VideoCall['resolution'] };
  /** `image` makes one still per idea (sized from `video.aspect`) instead of a clip. `chain` makes one still per idea, then animates it into a clip. Default `video`. */
  kind?: 'video' | 'image' | 'chain';
  /** Word used in the estimate text. Default "video" / "image" / "image+video pair". */
  noun?: string;
  /** Turn each short idea into a detailed scene prompt with a text provider first. */
  expandWithText?: boolean;
  /** Images made per idea (image batches only). Default 1, max 10. */
  imagesPerIdea?: number;
  /** Reference images: image-to-image for image/chain-regenerate batches, reference-to-video (@Image1, ...) for plain video batches. */
  referenceImages?: string[];
  /** Fixed first frame: a public https URL or a base64 data URI. Video batches animate it; chain batches animate it exactly when `exactStartFrame` is on. */
  firstFrameImage?: string;
  /** Chain only: animate `firstFrameImage` exactly as uploaded, with no image generation/regeneration leg. Off/absent = old path: generate a still per idea (from referenceImages when attached), then animate that. */
  exactStartFrame?: boolean;
  /** Optional locked last frame for video/chain batches. Unsupported providers fail locally; it is never silently dropped. */
  endFrameImage?: string;
  /**
   * Optional music bed (step 9): one Lyria track per idea, same brief for every
   * item, billed flat per track. Off when absent. Video and chain batches only —
   * a still has no clip to put music under.
   */
  audio?: { prompt: string };
  /** Pin the media leg to one provider id (no cross-provider fallback for that leg). A chain pins the video leg; its still leg still follows the strategy. Absent = route by strategy. */
  provider?: string;
  system?: string;
}
export interface Estimate { perItem: MicroUsd; total: MicroUsd; text: string; /** Own line for the audio leg, when the batch has one: the combined perItem/total above already include it. */ audio?: { perItem: MicroUsd; total: MicroUsd; text: string } }

/** Long edge of generated stills, px. */
const IMAGE_LONG_EDGE = 1024;
export const imageSize = (aspect: Aspect): { width: number; height: number } =>
  aspect === '9:16' ? { width: 576, height: IMAGE_LONG_EDGE } : aspect === '16:9' ? { width: IMAGE_LONG_EDGE, height: 576 } : { width: IMAGE_LONG_EDGE, height: IMAGE_LONG_EDGE };

/** A 1×1 transparent PNG. Only ever used to price a chain's video leg (the probe is never sent): a video call carrying an imageUrl prices against image-to-video providers only. */
export const CHAIN_PROBE_IMAGE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

export const imageCall = (spec: BatchSpec, prompt: string): Call =>
  ({ kind: 'image', prompt, ...imageSize(spec.video.aspect), ...(spec.referenceImages?.length ? { imageUrls: spec.referenceImages } : {}) });

export const videoCall = (spec: BatchSpec, prompt: string, imageUrl?: string): Call =>
  ({ kind: 'video', prompt, ...spec.video, ...(imageUrl ?? spec.firstFrameImage ? { imageUrl: imageUrl ?? spec.firstFrameImage } : {}), ...(spec.endFrameImage ? { endImageUrl: spec.endFrameImage } : {}), ...(spec.kind !== 'chain' && spec.kind !== 'image' && spec.referenceImages?.length ? { referenceImageUrls: [...spec.referenceImages] } : {}) });

/** One Lyria track per idea, on the batch's music brief. */
export const audioCall = (spec: BatchSpec): Call => ({ kind: 'audio', prompt: spec.audio!.prompt });

/** Cost of the audio leg for one idea. A missing audio provider is NOT swallowed: the owner explicitly asked for music, so the quote must fail up front instead of running a silent batch. Only NoProviderError from a non-audio leg is ever swallowed (see textCost). */
const audioCost = (registry: Registry, spec: BatchSpec, strategy: Strategy): MicroUsd =>
  spec.audio ? registry.pick(audioCall(spec), strategy).cost : 0;

const mediaCall = (spec: BatchSpec, prompt: string): Call =>
  spec.kind === 'image' ? imageCall(spec, prompt) : videoCall(spec, prompt);

/** Images per idea, clamped to the 1–10 the UI offers (video and chain batches always make one clip). */
const countPerIdea = (spec: BatchSpec): number => spec.kind === 'image' ? Math.min(10, Math.max(1, Math.floor(spec.imagesPerIdea ?? 1) || 1)) : 1;

/** Cost of expanding one idea with the strategy's text provider. No text provider registered (or none that can price the call) means "no expansion", cost 0 — never a failed batch. Only NoProviderError is swallowed: a provider that exists but fails at run time surfaces as JobFailedError in runBatch instead. */
const textCost = (registry: Registry, probe: string, strategy: Strategy): MicroUsd => {
  try {
    return registry.pick({ kind: 'text', prompt: probe }, strategy).cost;
  } catch (e) {
    if (e instanceof NoProviderError) return 0;
    throw e;
  }
};

/** Price the media leg from the pinned provider only: an unknown id, a provider that cannot serve the call, or one that cannot price it throws NoProviderError with that provider's reason — never a silent fallthrough to the cheapest provider. Unpinned, this is the strategy pick. */
const pickMedia = (registry: Registry, spec: BatchSpec, strategy: Strategy): MicroUsd => {
  if (!spec.provider) return registry.pick(mediaCall(spec, spec.ideas[0] ?? ''), strategy).cost;
  const pinned = registry.get(spec.provider);
  if (!pinned) throw new NoProviderError(`No provider registered with id ${spec.provider}.`);
  const call = mediaCall(spec, spec.ideas[0] ?? '');
  if (!pinned.kinds.includes(call.kind)) throw new NoProviderError(`Provider ${pinned.id} does not serve ${call.kind} batches.`);
  try { return pinned.estimate(call); } catch (e) { throw new NoProviderError(`Provider ${pinned.id} cannot serve this batch: ${(e as Error).message}`); }
};

/** Price the video leg of a chain from the pinned provider only (same rule as pickMedia); the still leg always follows the strategy. */
const pickVideo = (registry: Registry, spec: BatchSpec, strategy: Strategy): MicroUsd => {
  if (!spec.provider) return registry.pick(videoCall(spec, spec.ideas[0] ?? '', CHAIN_PROBE_IMAGE), strategy).cost;
  const pinned = registry.get(spec.provider);
  if (!pinned) throw new NoProviderError(`No provider registered with id ${spec.provider}.`);
  const call = videoCall(spec, spec.ideas[0] ?? '', CHAIN_PROBE_IMAGE);
  if (!pinned.kinds.includes('video')) throw new NoProviderError(`Provider ${pinned.id} does not serve video batches.`);
  try { return pinned.estimate(call); } catch (e) { throw new NoProviderError(`Provider ${pinned.id} cannot serve this batch: ${(e as Error).message}`); }
};

/** Price the batch with the providers the chosen strategy picks, before a single request is sent. The run routes with the same strategy, so the quote names the provider the run will use first: 'priority' quotes the first registered provider that can serve each leg, 'cheapest' the cheapest one. A missing text provider means "no expansion" (cost 0), not a failed batch — the deployment has no text provider and the UI defaults expansion on. A missing MEDIA provider still throws NoProviderError, so the caller can say so up front. A pinned provider prices the media leg alone (unknown/unservable → NoProviderError, never a silent fallthrough). */
export function estimateBatch(registry: Registry, spec: BatchSpec, strategy: Strategy = 'cheapest'): Estimate {
  const probe = spec.ideas[0] ?? '';
  const t = spec.expandWithText ? textCost(registry, probe, strategy) : 0;
  const a = audioCost(registry, spec, strategy);
  const audioLine = spec.audio ? { perItem: a, total: a * spec.ideas.length, text: `Lyria background music: ${spec.ideas.length} tracks × ${formatUsd(a)} ≈ ${formatUsd(a * spec.ideas.length)}` } : undefined;
  if (spec.kind === 'chain') {
    // Exact start frame: no still is generated, so no image leg is priced (and no image provider is needed).
    // Otherwise one still + one clip per idea, priced as one unit: the quote is the combined total, and the budget cap is checked against it.
    const image = spec.exactStartFrame ? 0 : registry.pick(imageCall(spec, probe), strategy).cost;
    const video = pickVideo(registry, spec, strategy);
    const perItem = image + video + t + a;
    const total = perItem * spec.ideas.length;
    const noun = spec.noun ?? (spec.exactStartFrame ? 'clip' : 'image+video pair');
    return { perItem, total, text: `${spec.ideas.length} ${noun} × ${formatUsd(perItem)} ≈ ${formatUsd(total)}`, ...(audioLine ? { audio: audioLine } : {}) };
  }
  const v = pickMedia(registry, spec, strategy);
  const n = countPerIdea(spec);
  const perItem = v * n + t + a; // text expansion runs once per idea, not once per image — and so does the music track
  const total = perItem * spec.ideas.length;
  const noun = spec.noun ?? (spec.kind === 'image' ? 'image' : 'video');
  const text = n > 1
    ? `${spec.ideas.length} ${noun} (${n} images per idea) × ${formatUsd(perItem)} ≈ ${formatUsd(total)}`
    : `${spec.ideas.length} ${noun} × ${formatUsd(perItem)} ≈ ${formatUsd(total)}`;
  return { perItem, total, text, ...(audioLine ? { audio: audioLine } : {}) };
}

export type ItemResult =
  | { idea: string; ok: true; video: JobResult; prompt: string; /** The still a chain animated (absent for plain video batches). */ image?: JobResult; /** The music track for this idea, when the batch asked for one and it succeeded. */ audio?: JobResult; /** Why the music leg failed (absent when it succeeded or was never asked for): the item still counts as a success — audio is an add-on, not a blocker. */ audioError?: string }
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
          try {
            const t = await queue.run(`text-${i}`, { kind: 'text', prompt: idea, ...(spec.system ? { system: spec.system } : {}), maxTokens: 300 }, signal);
            spent += t.cost;
            prompt = t.output.text ?? idea;
          } catch (e) {
            // No text provider configured means "no expansion": run with the original idea.
            // Only the absence of a provider is swallowed — a real provider failure
            // (JobFailedError) rethrows and fails the item, as before.
            if (!(e instanceof NoProviderError)) throw e;
          }
        }
        // The music leg runs once per idea, AFTER the media leg succeeds: no track
        // is bought for a clip that failed. An audio failure never fails the item —
        // audio is an add-on, not a blocker — it is recorded on the first row of
        // the idea instead (`audioError`), and the clip still counts as a success.
        // (Image batches make one row per image; the track still runs once per idea
        // and rides on the first row.)
        const addAudio = async (rows: Extract<ItemResult, { ok: true }>[]): Promise<ItemResult[]> => {
          if (!spec.audio || rows.length === 0) return rows;
          try {
            const audio = await queue.run(`audio-${i}`, audioCall(spec), signal);
            spent += audio.cost;
            const first = rows[0]!;
            return [{ ...first, ok: true as const, audio }, ...rows.slice(1)];
          } catch (e) {
            if (signal?.aborted) throw e;
            const first = rows[0]!;
            return [{ ...first, ok: true as const, audioError: (e as Error).message }, ...rows.slice(1)];
          }
        };
        if (spec.kind === 'chain' && spec.exactStartFrame) {
          // True image-to-video: the uploaded image is the start frame byte-for-byte.
          // No image provider is called, so the character cannot drift through a regenerated still.
          if (!spec.firstFrameImage) throw new Error('Use exact start frame is on, but no start frame image was uploaded.');
          const video = await queue.run(`video-${i}`, videoCall(spec, prompt, spec.firstFrameImage), signal);
          spent += video.cost;
          return addAudio([{ idea, ok: true as const, video, prompt }]);
        }
        if (spec.kind === 'chain') {
          // An idea fails as a unit when its still fails: the video leg cannot run without a first frame,
          // so no video request is sent for it — the same rule as step 1's N-images batches.
          const still = await queue.run(`image-${i}`, imageCall(spec, prompt), signal);
          spent += still.cost;
          const firstFrame = stillImageUrl(still);
          if (!firstFrame) throw new Error('The generated image has no URL to use as the first frame.');
          const video = await queue.run(`video-${i}`, videoCall(spec, prompt, firstFrame), signal);
          spent += video.cost;
          return addAudio([{ idea, ok: true as const, video, prompt, image: still }]);
        }
        // One media job per image: each is priced, retried and saved on its own. An idea fails as a
        // unit when any of its images fails, so one row per idea stays one row per outcome.
        // The job id keeps the "video-" prefix for stills too: it is only an internal label that UIs parse the index from.
        const videos = await Promise.all(
          Array.from({ length: n }, (_, k) => queue.run(`video-${i * n + k}`, mediaCall(spec, prompt), signal)),
        );
        return addAudio(videos.map((video) => {
          spent += video.cost;
          return { idea, ok: true as const, video, prompt };
        }));
      } catch (e) {
        if (signal?.aborted) throw e;
        return [{ idea, ok: false as const, error: (e as Error).message }];
      }
    }),
  );
  return { items: nested.flat(), spent };
}
