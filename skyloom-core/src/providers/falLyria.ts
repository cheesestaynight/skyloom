import { ProviderError, usd } from '../types.ts';
import type { Call, MicroUsd, Output, Provider } from '../types.ts';
import type { Sleep } from '../sync.ts';
import { createFalQueue } from './falQueue.ts';

/**
 * Lyria 3 Pro music on fal.ai, priced from fal's own model page (checked 2026-12-05):
 * $0.08 per audio — flat per track, whatever its length. The model decides the
 * track's length (fal's guide: full songs up to ~3 minutes); there is no duration
 * parameter, so the quote is exact: one track per idea, $0.08 each.
 * Input is just `{ prompt }` (+ optional `image_url` / `enable_safety_checker`,
 * which the app never sends); output is `{ audio: <mp3 url>, lyrics? }`.
 * Named truthfully: "generates with Lyria via fal.ai" — Google's model, fal's API.
 */
export const LYRIA_3_PRO = {
  model: 'fal-ai/lyria3/pro', usdPerAudio: 0.08,
  source: 'https://fal.ai/models/fal-ai/lyria3/pro/llms.txt',
} as const;

export interface FalLyriaConfig {
  id: string;
  label: string;
  apiKey: string;
  /** Default `fal-ai/lyria3/pro`. */
  model?: string;
  /** USD per track. Optional only for the listed model; required for any other model. */
  usdPerAudio?: number;
  /** Merged over the request body (never over `prompt`). */
  extraInput?: Record<string, unknown>;
  baseUrl?: string;
  rpm?: number;
  maxConcurrent?: number;
  pollIntervalMs?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
  sleep?: Sleep;
}

/** Pull the generated track out of a fal audio result: `audio` is a plain URL string, or a file object with a `url`. */
export function findAudio(result: unknown): { url: string; mime: string } | undefined {
  const a = (result as { audio?: unknown } | null)?.audio;
  if (typeof a === 'string') return { url: a, mime: 'audio/mpeg' };
  if (a && typeof a === 'object' && typeof (a as { url?: unknown }).url === 'string') {
    return { url: (a as { url: string }).url, mime: 'audio/mpeg' };
  }
  return undefined;
}

/** Music provider for fal's queue API (one track per call), mirroring `falNanoBanana`. */
export function falLyria(c: FalLyriaConfig): Provider {
  const model = c.model ?? LYRIA_3_PRO.model;
  const rate = c.usdPerAudio ?? (model === LYRIA_3_PRO.model ? LYRIA_3_PRO.usdPerAudio : undefined);
  if (rate === undefined) throw new Error(`${c.id}: no price known. Enter the USD per track for ${model}.`);
  const queue = createFalQueue(c);
  return {
    id: c.id,
    label: c.label,
    kinds: ['audio'],
    ...(c.rpm !== undefined ? { rpm: c.rpm } : {}),
    maxConcurrent: c.maxConcurrent ?? 3,
    estimate(call: Call): MicroUsd {
      return call.kind === 'audio' ? usd(rate) : 0;
    },
    async run(call: Call, signal: AbortSignal): Promise<Output> {
      if (call.kind !== 'audio') throw new ProviderError(`${c.id} only serves audio.`, { retryable: false });
      const result = await queue.run(model, { ...c.extraInput, prompt: call.prompt }, signal);
      const audio = findAudio(result);
      if (!audio) throw new ProviderError(`${c.id} finished without an audio URL.`, { retryable: false });
      return { media: { url: audio.url, mime: audio.mime } };
    },
  };
}
