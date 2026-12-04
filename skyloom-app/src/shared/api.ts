import type { Aspect, QueueEvent, Strategy } from 'skyloom-core';

/** Stored in plain JSON. Deliberately has no key field: keys live in the OS-encrypted key store. */
export interface ProviderConfig {
  id: string;
  label: string;
  kind: 'openai-compat-text' | 'fal-video' | 'gemini-omni-video' | 'fal-image' | 'fal-nano-banana';
  /** For fal-video, empty means the default https://queue.fal.run. */
  baseUrl: string;
  model: string;
  rpm?: number;
  usdPerMillionIn?: number;
  usdPerMillionOut?: number;
  /** fal-video: USD per second of video, from the model's page. */
  usdPerSecond?: number;
  /** fal-image: USD per megapixel of output. Optional only for the default model (fal-ai/flux/schnell). */
  usdPerMegapixel?: number;
  /** fal-nano-banana: USD per image. Optional only for the listed models (classic $0.0398, Pro $0.15). */
  usdPerImage?: number;
  /** gemini-omni-video: seconds billed per clip when the model makes fixed-length clips. */
  fixedSeconds?: number;
  /** fal-video: built-in model preset id (request shape and allowed durations). Empty = generic shape. */
  preset?: string;
  /** fal-video / gemini-omni-video: extra request fields specific to the model. */
  extraInput?: Record<string, unknown>;
}
/** Only ever sent renderer → main, once, when saving. */
export interface ProviderInput extends ProviderConfig { apiKey: string }

export interface BatchRequest {
  /** What each idea becomes. Default video. Images use `aspect` only (duration and resolution are ignored). */
  mode?: 'video' | 'image';
  ideas: string[];
  durationSec: number;
  aspect: Aspect;
  resolution: '720p' | '1080p';
  expandWithText: boolean;
  budgetUsd: number;
  strategy: Strategy;
  /** Image batches only: images made per idea. Default 1, max 10. */
  imagesPerIdea?: number;
  /** Image batches only: reference images for image-to-image (public https URLs or base64 data URIs). */
  referenceImages?: string[];
}
export type EstimateResult = { ok: true; perItem: number; total: number; text: string; breakdown?: BreakdownRow[] } | { ok: false; error: string };

/** One registered video provider's price for the same batch (video batches only). `perSecond` is the video-only rate in micro-USD/s and `audio` the effective audio setting when the provider's price depends on it; both are omitted on rows that cannot serve the batch. */
export interface BreakdownRow {
  provider: string;
  label: string;
  perItem: number;
  total: number;
  unavailable?: string;
  perSecond?: number;
  audio?: boolean;
}

export interface ItemOutcome { idea: string; ok: boolean; error?: string; provider?: string; costMicro?: number; prompt?: string; mediaUrl?: string;
  /** Path of the saved video relative to the batch folder (desktop only). */
  file?: string; downloadError?: string }
export interface BatchOutcome { items: ItemOutcome[]; spentMicro: number; cancelled: boolean; outputDir?: string }

export interface HistoryItem { idea: string; ok: boolean; provider?: string; costMicro?: number; file?: string; error?: string }
/** A past batch, read back from its batch.json. `id` is the folder name. */
export interface HistoryEntry { id: string; createdAt: string; count: number; okCount: number; spentMicro: number; cancelled: boolean; items: HistoryItem[] }

export interface AppInfo { mode: 'desktop' | 'demo' | 'web'; secureKeys: boolean; note?: string }

/** The only surface the renderer can use. Everything else (keys, network, disk) stays in the main process. */
export interface SkyloomApi {
  info(): Promise<AppInfo>;
  listProviders(): Promise<ProviderConfig[]>;
  saveProvider(p: ProviderInput): Promise<{ ok: true } | { ok: false; error: string }>;
  removeProvider(id: string): Promise<void>;
  estimate(req: BatchRequest): Promise<EstimateResult>;
  run(req: BatchRequest): Promise<BatchOutcome | { error: string }>;
  cancel(): Promise<void>;
  /** Past batches, newest first. */
  listHistory(): Promise<HistoryEntry[]>;
  /** Open a past batch's folder in the system file manager (desktop only). */
  openHistory(id: string): Promise<void>;
  /** Web only: end the session. */
  logout?(): Promise<void>;
  /** Web only: URL of a saved file of a past batch (the page cannot open folders on the server). */
  mediaUrl?(runId: string, file: string): string;
  onEvent(cb: (e: QueueEvent) => void): () => void;
}
declare global {
  interface Window { skyloom?: SkyloomApi }
}
