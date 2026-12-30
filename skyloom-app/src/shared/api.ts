import type { Aspect, QueueEvent, SpendSummary, Strategy } from 'skyloom-core';

/** Stored in plain JSON. Deliberately has no key field: keys live in the OS-encrypted key store. */
export interface ProviderConfig {
  id: string;
  label: string;
  kind: 'openai-compat-text' | 'fal-video' | 'gemini-omni-video' | 'fal-image' | 'fal-nano-banana' | 'fal-lyria';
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
  /** fal-lyria: USD per music track. Optional only for the listed model (Lyria 3 Pro $0.08). */
  usdPerAudio?: number;
  /** gemini-omni-video: seconds billed per clip when the model makes fixed-length clips. */
  fixedSeconds?: number;
  /** fal-video: built-in model preset id (request shape and allowed durations). Empty = generic shape. */
  preset?: string;
  /** fal-video / gemini-omni-video: extra request fields specific to the model. */
  extraInput?: Record<string, unknown>;
}
/** Only ever sent renderer → main, once, when saving. */
export interface ProviderInput extends ProviderConfig { apiKey: string }

/** Batch folders are named from an ISO timestamp with ':' and '.' replaced by '-', e.g. 2026-10-17T06-28-31-123Z. */
export const RUN_ID_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;
/** A saved image file inside a run folder, e.g. `images/001.png` — the only shape a first-frame reference may point at. */
export const FIRST_FRAME_FILE_RE = /^(videos|images)\/\d{3}\.(?:jpg|png|webp)$/;
/** Any saved Library asset file inside a run folder, e.g. `videos/001.mp4` or `images/001.png` — the only shape a Library reference may point at. Same extension list the web server's /media route serves. */
export const ASSET_FILE_RE = /^(videos|images)\/\d{3}\.(?:mp4|webm|mov|jpg|png|webp)$/;

/** A saved Library image used as a first frame: the run it was saved in and its path inside that run's folder. The main process / server resolves it to a data URI at run time, so no image bytes cross the request. */
export interface FirstFrameRef { runId: string; file: string; }

export interface BatchRequest {
  /** What each idea becomes. Default video. Images use `aspect` only (duration and resolution are ignored). `chain` makes one still per idea (Nano Banana) and animates it into a clip. */
  mode?: 'video' | 'image' | 'chain';
  ideas: string[];
  durationSec: number;
  aspect: Aspect;
  resolution: '720p' | '1080p';
  expandWithText: boolean;
  budgetUsd: number;
  strategy: Strategy;
  /** Pin the media leg to one provider id (no cross-provider fallback for that leg; a chain pins the video leg). Absent = route by strategy. */
  provider?: string;
  /** Image batches only: images made per idea. Default 1, max 10. */
  imagesPerIdea?: number;
  /** Image batches and chain batches: reference images for image-to-image (public https URLs or base64 data URIs). */
  referenceImages?: string[];
  /** A fixed first frame (a data URI or public https URL): video batches, and chain batches with `exactStartFrame` on. */
  firstFrameImage?: string;
  /** A saved Library image to use as the first frame (resolved server-side): video batches, and chain batches with `exactStartFrame` on. Mutually exclusive with `firstFrameImage`. */
  firstFrameRef?: FirstFrameRef;
  /** Chain only, default on in the UI: animate the uploaded first frame exactly, no image regeneration. Off = old path (generate a still from the idea/reference images, then animate it). */
  exactStartFrame?: boolean;
  /** Optional locked last frame (data URI or public https URL) for video/chain batches. Providers without end-frame support are skipped or fail with a clear error; it is never silently dropped. */
  endFrameImage?: string;
  /**
   * Optional music bed (step 9): one Lyria track per idea, same brief for every
   * item, $0.08/track flat. Off when absent. Video and chain batches only.
   */
  audio?: { prompt: string };
}
export type EstimateResult = { ok: true; perItem: number; total: number; text: string; /** Own line for the audio leg, when the batch has one (perItem/total already include it). */ audio?: { perItem: number; total: number; text: string }; breakdown?: BreakdownRow[] } | { ok: false; error: string };

/** A chat-composer request: a brief for the LLM to draft into batch ideas. `mode`/`durationSec`/… are the batch the draft will become; `count` is how many ideas to draft (1–100). */
export interface DraftRequest {
  brief: string;
  count: number;
  mode?: 'video' | 'image' | 'chain';
  durationSec: number;
  aspect: Aspect;
  resolution: '720p' | '1080p';
  /** Drafted ideas are already full prompts, so this defaults to false; the user can still ask for one more expansion pass at run time. */
  expandWithText?: boolean;
  budgetUsd: number;
  strategy: Strategy;
  /** Pin the media leg to one provider id (carried into the draft's request). Absent = route by strategy. */
  provider?: string;
  /** Image batches only: images made per idea. Default 1, max 10. */
  imagesPerIdea?: number;
  /** Image batches and chain batches: reference images for image-to-image. */
  referenceImages?: string[];
}
/** A drafted batch, shown with its combined quote before any approval. Approving it enqueues `request` (edited ideas included) — the draft itself is never run and is not stored server-side. */
export interface ChatDraft {
  brief: string;
  ideas: string[];
  request: BatchRequest;
  estimate: EstimateResult;
}
export type DraftResult = { ok: true; draft: ChatDraft } | { ok: false; error: string };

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
  /** Failed attempts before the winning provider (empty when the first attempt succeeded): the provider + fal's error of each, so a fallback is visible in batch.json instead of living only in the transient UI event. */
  attempts?: { provider: string; error: string }[];
  /** Chain batches only: the still that was animated (a hosted URL, recorded in the manifest, not downloaded). */
  stillUrl?: string;
  /** Path of the saved video relative to the batch folder (desktop only). */
  file?: string; downloadError?: string;
  /** Music bed (step 9): the track's hosted URL, its settled cost, and the path of the saved MP3 relative to the batch folder (`audio/NNN.mp3`). */
  audioUrl?: string; audioCostMicro?: number; audioFile?: string;
  /** Why the music leg failed. The item still counts as a success — audio is an add-on, not a blocker. */
  audioError?: string }
export interface BatchOutcome { items: ItemOutcome[]; spentMicro: number; cancelled: boolean; outputDir?: string }

export interface HistoryItem {
  idea: string; ok: boolean; provider?: string; costMicro?: number; file?: string; error?: string;
  /** Failed attempts before the winning provider (kept from batch.json when present; absent on batches saved before this fix, or when the first attempt succeeded with no failures recorded). */
  attempts?: { provider: string; error: string }[];
  /** The full prompt the provider ran (step 8): recorded per item in batch.json, so the Library — and the MindFerry sync reading /api/history — can show what actually ran, not just the short idea. Absent on batches saved before step 8. */
  prompt?: string;
  /** Image or video, derived from the saved file's folder. Absent when there is no file. */
  kind?: 'image' | 'video';
  /** Music bed (step 9): the saved MP3's path, its hosted URL, settled cost, and failure reason when the track failed (the item itself still succeeded). */
  audioFile?: string; audioUrl?: string; audioCostMicro?: number; audioError?: string;
}
/** A past batch, read back from its batch.json. `id` is the folder name. */
export interface HistoryEntry {
  id: string; createdAt: string; count: number; okCount: number; spentMicro: number; cancelled: boolean; items: HistoryItem[];
  /** Where the batch came from (step 8): 'manual', `recipe:<id>` (webhook trigger, approved in the UI) or `schedule:<id>` (routine, auto-run or approved). Absent on batches saved before step 8. */
  source?: string;
}

/** One saved Library asset (step 8): a History item with a file, enriched with its tags/folder and a share link when one exists. */
export interface LibraryAsset {
  runId: string; file: string; kind: 'image' | 'video';
  idea: string; prompt?: string; provider?: string; costMicro?: number; source?: string; createdAt: string;
  tags: string[]; folder?: string;
  /** Path of the public share link (`/share/…?t=…`), when a share token exists for this asset. The web UI prefixes the page origin; desktop/demo never show it. */
  shareUrl?: string;
}
/** Search/filter for the Library: text matches idea, prompt and tags (case-insensitive substring); the rest match exactly. All fields optional; an empty query returns everything. */
export interface LibraryQuery { text?: string; folder?: string; tag?: string; kind?: 'image' | 'video'; provider?: string; source?: string }
/** Editable Library fields for one asset: `tags` replaces the whole tag list; `folder: null` clears the folder. */
export interface LibraryAssetPatch { tags?: string[]; folder?: string | null }
export type UpdateLibraryAssetResult = { ok: true; asset: LibraryAsset } | { ok: false; error: string; notFound?: boolean };
export type ShareLibraryAssetResult = { ok: true; shareUrl: string } | { ok: false; error: string; notFound?: boolean };

export interface AppInfo { mode: 'desktop' | 'demo' | 'web'; secureKeys: boolean; note?: string }

/** One batch in the durable queue. `estimateMicro` is the approved quote the dequeue cap check uses; `spentMicro` is what actually ran. */
export type QueueJobStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
export interface QueueJob {
  id: string;
  createdAt: number;
  status: QueueJobStatus;
  request: BatchRequest;
  estimateMicro: number;
  spentMicro: number;
  error?: string;
  startedAt?: number;
  finishedAt?: number;
  /** Run folder id in History, once the batch ran. */
  outputDir?: string;
  /** Where the batch came from (step 8), recorded into batch.json as the run's source: 'manual', `recipe:<id>` or `schedule:<id>`. */
  source?: string;
}
export type SpendStatus = SpendSummary;
export type EnqueueResult = { ok: true; job: QueueJob; position: number } | { ok: false; error: string };

/** One preset recipe, as served to the owner: the webhook URL path plus the token to copy into n8n. Tokens are only ever returned by this authed list endpoint (and rotate). */
export interface RecipeInfo {
  id: string;
  version: number;
  name: string;
  description: string;
  kind: 'video' | 'image' | 'chain';
  /** Path only (`/webhook/<id>`): the page prefixes its own origin when copying. */
  webhookUrl: string;
  token: string;
}

/** A quoted but UNAPPROVED batch (step 6): created by a webhook trigger or a schedule, it waits here until the owner approves it in the UI. It is never enqueued or run by the trigger. */
export interface PendingBatch {
  id: string;
  recipeId: string;
  recipeName: string;
  request: BatchRequest;
  estimate: EstimateResult;
  createdAt: number;
  /** 'webhook' = step-6 trigger; 'schedule' = step-7 routine. */
  source: 'webhook' | 'schedule';
  /** Only when created by a routine: the schedule it came from, so approving it records `schedule:<id>` as the run's source (step 8). */
  scheduleId?: string;
}
export type CreatePendingResult = { ok: true; pending: PendingBatch } | { ok: false; error: string };
export type ApprovePendingResult = { ok: true; job: QueueJob; position: number } | { ok: false; error: string; notFound?: boolean };
export type RejectPendingResult = { ok: true } | { ok: false; error: string; notFound?: boolean };
export type RotateTokenResult = { ok: true; token: string } | { ok: false; error: string };

/**
 * A scheduled routine (step 7): a step-6 recipe + its input body, fired by a
 * 5-field cron expression (UTC). Firing runs the recipe through the same
 * quote + cap path as a webhook trigger and creates a QUOTED pending batch —
 * never auto-runs, unless the owner explicitly turned `autoRun` on for THIS
 * routine, in which case the batch enqueues through the normal durable queue
 * (caps re-checked at enqueue and again at dequeue). `nextRunAt` is the next
 * firing minute (UTC ms) or null when the cron can never occur (e.g. 31/2);
 * `lastRunMinute` is the epoch minute of the last fire — the no-double-fire
 * guard (a routine fires at most once per due minute, across ticks and restarts).
 */
export interface Schedule {
  id: string;
  name: string;
  recipeId: string;
  recipeName: string;
  /** The recipe's input body (same shape a webhook POST would carry). */
  body: Record<string, unknown>;
  /** 5-field cron, UTC (minute hour day month weekday). */
  cron: string;
  enabled: boolean;
  /** OFF by default; only an explicit per-routine opt-in turns it on. */
  autoRun: boolean;
  createdAt: number;
  nextRunAt: number | null;
  lastRunAt?: number;
  lastRunMinute?: number;
  lastResult?: 'pending' | 'queued' | 'failed';
  lastError?: string;
  lastPendingId?: string;
  lastJobId?: string;
}
export interface ScheduleInput {
  name: string;
  recipeId: string;
  body: Record<string, unknown>;
  cron: string;
  enabled?: boolean;
  /** Must be passed explicitly as true to enable; absent/false = off. */
  autoRun?: boolean;
}
export interface ScheduleUpdate {
  name?: string;
  recipeId?: string;
  body?: Record<string, unknown>;
  cron?: string;
  enabled?: boolean;
  autoRun?: boolean;
}
export type CreateScheduleResult = { ok: true; schedule: Schedule } | { ok: false; error: string };
export type UpdateScheduleResult = { ok: true; schedule: Schedule } | { ok: false; error: string; notFound?: boolean };
export type DeleteScheduleResult = { ok: true } | { ok: false; error: string; notFound?: boolean };
export type RunScheduleResult = { ok: true; schedule: Schedule } | { ok: false; error: string; notFound?: boolean };

/** The only surface the renderer can use. Everything else (keys, network, disk) stays in the main process. */
export interface SkyloomApi {
  info(): Promise<AppInfo>;
  listProviders(): Promise<ProviderConfig[]>;
  saveProvider(p: ProviderInput): Promise<{ ok: true } | { ok: false; error: string }>;
  removeProvider(id: string): Promise<void>;
  estimate(req: BatchRequest): Promise<EstimateResult>;
  /** Draft a batch from a brief: the LLM proposes ideas, the service quotes them. Nothing is enqueued or run. */
  draftBatch(req: DraftRequest): Promise<DraftResult>;
  /** Enqueue a batch and wait until it finishes (it may wait behind earlier batches). */
  run(req: BatchRequest): Promise<BatchOutcome | { error: string }>;
  /** Enqueue without waiting. `position` is 1-based among queued/running batches. */
  enqueue(req: BatchRequest): Promise<EnqueueResult>;
  /** The durable queue, FIFO order. */
  listQueue(): Promise<QueueJob[]>;
  /** Recipes as webhooks: list each recipe's URL path + token (auto-generated on first use, one per recipe). */
  listWebhooks(): Promise<RecipeInfo[]>;
  /** Replace one recipe's webhook token and return the new one (once). The old token stops working immediately. */
  rotateWebhookToken(recipeId: string): Promise<RotateTokenResult>;
  /** Quoted but unapproved batches, waiting for the owner (newest last, creation order). */
  listPending(): Promise<PendingBatch[]>;
  /** Approve a pending batch: re-quotes and re-checks the caps, then enqueues it through the normal queue. */
  approvePending(id: string): Promise<ApprovePendingResult>;
  /** Drop a pending batch without running it. */
  rejectPending(id: string): Promise<RejectPendingResult>;
  /** Scheduled routines (step 7): recipe + input body + 5-field cron (UTC). */
  listSchedules(): Promise<Schedule[]>;
  /** Create a routine. `autoRun` defaults to off and only turns on when passed as true. */
  createSchedule(input: ScheduleInput): Promise<CreateScheduleResult>;
  /** Change a routine (name/recipe/body/cron/enabled/autoRun). Changing the cron or body re-computes the next run. */
  updateSchedule(id: string, update: ScheduleUpdate): Promise<UpdateScheduleResult>;
  /** Delete a routine. Pending batches it already created are untouched. */
  deleteSchedule(id: string): Promise<DeleteScheduleResult>;
  /** Fire a routine right now (testing): same quote/cap path as a due tick, bypassing the due time. */
  runScheduleNow(id: string): Promise<RunScheduleResult>;
  /** Cancel one queued or running batch. */
  cancelJob(id: string): Promise<{ ok: true } | { ok: false; error: string }>;
  /** Spend so far against the $10/day + $50/month caps. */
  spend(): Promise<SpendStatus>;
  cancel(): Promise<void>;
  /** Past batches, newest first. */
  listHistory(): Promise<HistoryEntry[]>;
  /** The Library (step 8): every saved asset with its prompt, provider, actual cost, source, tags and folder. `query` filters server-side; omit it to list everything. */
  listLibrary(query?: LibraryQuery): Promise<LibraryAsset[]>;
  /** Change one asset's tags and/or folder (`folder: null` clears it). Tags replace the whole list. */
  updateLibraryAsset(runId: string, file: string, patch: LibraryAssetPatch): Promise<UpdateLibraryAssetResult>;
  /** Create (or return the existing) share link for one asset. Web only: desktop/demo report that sharing needs the web server. */
  shareLibraryAsset(runId: string, file: string): Promise<ShareLibraryAssetResult>;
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
