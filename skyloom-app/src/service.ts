import { Budget, JobQueue, NoProviderError, Registry, SpendLedger, computeNextRunAt, draftIdeas, nextCronRun, estimateBatch, getRecipe, listRecipes, mapRecipeInput, memoryLedgerStore, mockProvider, parseCron, MAX_BRIEF_CHARS, MAX_DRAFT_COUNT, CHAIN_PROBE_IMAGE, FAL_PRESETS, FLUX_SCHNELL, NANO_BANANA, NANO_BANANA_PRO, falImage, falLyria, falNanoBanana, falPreset, falVideo, imageCall, audioCall, presetCanPrice, presetDurationText, presetUsdPerSecond, geminiOmniVideo, openAiCompatText, runBatch, usd, validateFirstFrameImage, validateReferenceImages, LYRIA_3_PRO, videoCall } from 'skyloom-core';
import type { BatchSpec, Kind, LedgerStore, QueueEvent, SpendSummary, VideoCall } from 'skyloom-core';
import { DurableBatchQueue, memoryQueueStore, newJobId } from './batchQueue.ts';
import type { BatchRunner, QueueStore, RunnerResult } from './batchQueue.ts';
import { memoryPendingStore, newPendingId, PENDING_ID_RE } from './pendingStore.ts';
import type { PendingStore } from './pendingStore.ts';
import { isSchedule, memoryScheduleStore, newScheduleId } from './scheduleStore.ts';
import type { ScheduleStore } from './scheduleStore.ts';
import { assetKey, buildLibrary, normalizeFolder, normalizeTags, searchLibrary, sharePath, validateAssetRef } from './library.ts';
import { cleanAnnotations, memoryLibraryStore } from './libraryStore.ts';
import type { LibraryAnnotation, LibraryStore } from './libraryStore.ts';
import { FIRST_FRAME_FILE_RE, RUN_ID_RE } from './shared/api.ts';
import type { ApprovePendingResult, BatchOutcome, BatchRequest, BreakdownRow, ChatDraft, CreatePendingResult, CreateScheduleResult, DeleteScheduleResult, DraftRequest, DraftResult, EnqueueResult, EstimateResult, FirstFrameRef, HistoryEntry, ItemOutcome, LibraryAsset, LibraryAssetPatch, LibraryQuery, PendingBatch, ProviderConfig, ProviderInput, QueueJob, RecipeInfo, RejectPendingResult, RotateTokenResult, RunScheduleResult, Schedule, ScheduleInput, ScheduleUpdate, ShareLibraryAssetResult, SpendStatus, UpdateLibraryAssetResult, UpdateScheduleResult } from './shared/api.ts';

export interface KeyStore {
  get(id: string): Promise<string | undefined>;
  set(id: string, key: string): Promise<void>;
  delete(id: string): Promise<void>;
}
export interface ConfigStore {
  load(): Promise<ProviderConfig[]>;
  save(list: ProviderConfig[]): Promise<void>;
}
export interface ServiceOptions {
  keys: KeyStore;
  config: ConfigStore;
  /** Demo mode adds free offline mock providers so the whole flow can be tried without any key. */
  demo?: boolean;
  fetch?: typeof fetch;
  /** Mock latency in demo mode, ms. */
  demoDelayMs?: number;
  retryBaseMs?: number;
  /** Poll interval for async video jobs, ms. */
  pollIntervalMs?: number;
  /** Reads a saved Library image as a data URI for a first-frame reference. Absent in demo mode (no saved files). */
  firstFrameReader?: (ref: FirstFrameRef) => Promise<{ ok: true; dataUri: string } | { ok: false; error: string }>;
  onEvent?: (e: QueueEvent) => void;
  /** Durable queue + spend ledger stores. In-memory when absent (demo mode, tests). */
  queue?: QueueStore;
  ledger?: LedgerStore;
  /** Durable pending (quoted, unapproved) batches. In-memory when absent (demo mode, tests). */
  pending?: PendingStore;
  /** Durable schedules (step 7). In-memory when absent (demo mode, tests). */
  schedules?: ScheduleStore;
  /** Durable Library annotations (step 8: tags/folders/share tokens). In-memory when absent (demo mode, tests). */
  library?: LibraryStore;
  /** Reads past batches for the Library (step 8): the web server and desktop pass listHistory over their runs folder; demo passes its in-memory history. Absent in tests that do not need the Library. */
  historyReader?: () => Promise<HistoryEntry[]>;
  /** In-app scheduler tick, ms. Default 60_000; 0 disables the automatic tick (tests drive tickSchedules directly). */
  schedulerIntervalMs?: number;
  now?: () => number;
  /** Batches running at once. Default 1. */
  maxConcurrentBatches?: number;
  /** Runs one queued batch to its destination (e.g. runToFolder). Default: run it in memory. */
  runner?: BatchRunner;
}

const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const FAL_DEFAULT_URL = 'https://queue.fal.run';
export const FAL_IMAGE_DEFAULT_MODEL = FLUX_SCHNELL.model;
export const FAL_NANO_BANANA_DEFAULT_MODEL = NANO_BANANA.model;
export const FAL_LYRIA_DEFAULT_MODEL = LYRIA_3_PRO.model;
export const OMNI_DEFAULT_URL = 'https://generativelanguage.googleapis.com';
export const OMNI_DEFAULT_MODEL = 'gemini-omni-1.2-flash';

/** One webhook token per recipe, stored in the encrypted KeyStore under this prefix. Never logged, never returned except through the authed list/rotate endpoints. */
export const WEBHOOK_KEY_PREFIX = 'webhook-';
/** 32 hex chars (128 bits) from the platform CSPRNG — available in Node and in the browser demo, so no node:crypto import here (the service is also bundled for the renderer). */
export function newWebhookToken(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}
/** Constant-time string compare, portable to the browser demo (no node:crypto here). */
export function safeEqualToken(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

/** Keys are only sent over https, except to a loopback address (local gateways, tests). */
export function validateProvider(p: ProviderInput): string | undefined {
  if (!ID.test(p.id)) return 'Provider id may only contain lowercase letters, numbers and hyphens (up to 40 characters).';
  if (!p.label.trim()) return 'Enter a display name.';
  if (!p.model.trim() && p.kind !== 'gemini-omni-video' && p.kind !== 'fal-image' && p.kind !== 'fal-nano-banana' && p.kind !== 'fal-lyria') return 'Enter a model name.';
  if (!p.apiKey.trim()) return 'Enter an API key.';
  if (p.kind !== 'openai-compat-text' && p.kind !== 'fal-video' && p.kind !== 'gemini-omni-video' && p.kind !== 'fal-image' && p.kind !== 'fal-nano-banana' && p.kind !== 'fal-lyria') return 'Provider type is not valid.';
  const fal = p.kind === 'fal-video';
  const omni = p.kind === 'gemini-omni-video';
  const image = p.kind === 'fal-image';
  const nano = p.kind === 'fal-nano-banana';
  const lyria = p.kind === 'fal-lyria';
  let u: URL;
  try { u = new URL((fal || omni || image || nano || lyria) && !p.baseUrl.trim() ? (omni ? OMNI_DEFAULT_URL : FAL_DEFAULT_URL) : p.baseUrl); } catch { return 'API address is not valid.'; }
  const loopback = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) return 'API address must use https (http only for localhost).';
  if (u.username || u.password) return 'Do not put a username or password in the API address.';
  for (const [k, v] of [['rpm', p.rpm], ['input price', p.usdPerMillionIn], ['output price', p.usdPerMillionOut], ['price per second', p.usdPerSecond], ['price per megapixel', p.usdPerMegapixel], ['price per image', p.usdPerImage], ['price per track', p.usdPerAudio], ['billed seconds', p.fixedSeconds]] as const) {
    if (v !== undefined && (!Number.isFinite(v) || v < 0)) return `The "${k}" value is not valid.`;
  }
  if (image) {
    // The listed price only covers the default model; any other model needs the user's number.
    if (p.usdPerMegapixel === undefined && (p.model.trim() || FAL_IMAGE_DEFAULT_MODEL) !== FAL_IMAGE_DEFAULT_MODEL) return 'For this model, enter a price per megapixel (see the model page on fal).';
    if (p.extraInput !== undefined && (typeof p.extraInput !== 'object' || p.extraInput === null || Array.isArray(p.extraInput) || JSON.stringify(p.extraInput).length > 4000)) return 'Extra parameters must be a small JSON object.';
  }
  if (nano) {
    // Listed prices only cover the two Nano Banana models; any other model needs the user's number.
    const model = p.model.trim() || FAL_NANO_BANANA_DEFAULT_MODEL;
    if (p.usdPerImage === undefined && model !== NANO_BANANA.model && model !== NANO_BANANA_PRO.model) return 'For this model, enter a price per image (see the model page on fal).';
    if (p.extraInput !== undefined && (typeof p.extraInput !== 'object' || p.extraInput === null || Array.isArray(p.extraInput) || JSON.stringify(p.extraInput).length > 4000)) return 'Extra parameters must be a small JSON object.';
  }
  if (lyria) {
    // The listed price only covers Lyria 3 Pro ($0.08/track, fal's own model page); any other model needs the user's number.
    const model = p.model.trim() || FAL_LYRIA_DEFAULT_MODEL;
    if (p.usdPerAudio === undefined && model !== LYRIA_3_PRO.model) return 'For this model, enter a price per track (see the model page on fal).';
    if (p.extraInput !== undefined && (typeof p.extraInput !== 'object' || p.extraInput === null || Array.isArray(p.extraInput) || JSON.stringify(p.extraInput).length > 4000)) return 'Extra parameters must be a small JSON object.';
  }
  if (omni && p.fixedSeconds !== undefined && p.fixedSeconds <= 0) return 'Billed seconds must be greater than 0.';
  if (fal || omni) {
    // A video call that looks free would defeat the budget cap, so the price must be stated explicitly.
    const pr = fal && p.preset ? falPreset(p.preset) : undefined;
    if (fal && p.preset && !pr) return 'Model preset is not valid.';
    // Listed prices only cover the preset's own model with its default options; anything else needs the user's number.
    if (p.usdPerSecond === undefined && !(pr && presetCanPrice(pr, p.model.trim(), p.extraInput))) {
      return pr ? 'The preset has no listed price for this model and these options: enter a price per second (see the model page on fal).' : 'Enter the model price per second (see the provider pricing page).';
    }
    if (p.extraInput !== undefined && (typeof p.extraInput !== 'object' || p.extraInput === null || Array.isArray(p.extraInput) || JSON.stringify(p.extraInput).length > 4000)) return 'Extra parameters must be a small JSON object.';
  }
  return undefined;
}

export function validateDraft(d: DraftRequest): string | undefined {
  if (typeof d.brief !== 'string' || !d.brief.trim() || d.brief.length > MAX_BRIEF_CHARS) return 'Enter a brief, up to 2000 characters.';
  if (!Number.isInteger(d.count) || d.count < 1 || d.count > MAX_DRAFT_COUNT) return 'Number of ideas must be from 1 to 100.';
  if (d.provider !== undefined && (typeof d.provider !== 'string' || !ID.test(d.provider))) return 'Selected provider id is not valid.';
  if (!Number.isFinite(d.durationSec) || d.durationSec < 1 || d.durationSec > 120) return 'Clip length must be from 1 to 120 seconds.';
  if (!Number.isFinite(d.budgetUsd) || d.budgetUsd < 0 || d.budgetUsd > 100_000) return 'Budget is not valid.';
  if (d.mode === 'image' && d.imagesPerIdea !== undefined && (!Number.isInteger(d.imagesPerIdea) || d.imagesPerIdea < 1 || d.imagesPerIdea > 10)) return 'Images per idea must be from 1 to 10.';
  if (d.referenceImages !== undefined) {
    const bad = validateReferenceImages(d.referenceImages);
    if (bad) return bad;
  }
  return undefined;
}

export function validateBatch(r: BatchRequest): string | undefined {
  if (!Array.isArray(r.ideas) || r.ideas.length === 0) return 'Enter at least one idea.';
  if (r.ideas.length > 500) return 'At most 500 ideas per batch.';
  if (r.ideas.some((i) => typeof i !== 'string' || i.length === 0 || i.length > 2000)) return 'Each idea needs text and can be at most 2000 characters.';
  if (!Number.isFinite(r.durationSec) || r.durationSec < 1 || r.durationSec > 120) return 'Clip length must be from 1 to 120 seconds.';
  if (!Number.isFinite(r.budgetUsd) || r.budgetUsd < 0 || r.budgetUsd > 100_000) return 'Budget is not valid.';
  if (r.provider !== undefined && (typeof r.provider !== 'string' || !ID.test(r.provider))) return 'Selected provider id is not valid.';
  if (r.exactStartFrame !== undefined && typeof r.exactStartFrame !== 'boolean') return 'Use exact start frame must be on or off.';
  if (r.endFrameImage !== undefined) {
    if (r.mode === 'image') return 'An end frame is only for video and image to video batches.';
    const bad = validateFirstFrameImage(r.endFrameImage);
    if (bad) return bad.replace('first frame', 'end frame').replace('First frame', 'End frame');
  }
  if (r.mode === 'image') {
    if (r.imagesPerIdea !== undefined && (!Number.isInteger(r.imagesPerIdea) || r.imagesPerIdea < 1 || r.imagesPerIdea > 10)) return 'Images per idea must be from 1 to 10.';
    if (r.referenceImages !== undefined) {
      const bad = validateReferenceImages(r.referenceImages);
      if (bad) return bad;
    }
    if (r.firstFrameImage !== undefined || r.firstFrameRef !== undefined) return 'A first frame is only for video and image to video batches.';
    if (r.exactStartFrame !== undefined) return 'Use exact start frame is only for image to video batches.';
  } else if (r.mode === 'chain') {
    // Exact start frame (the UI default): the uploaded image is animated as-is, no regeneration.
    // A first frame attached without the toggle means exact too; the old regenerate path is explicit off.
    const exact = r.exactStartFrame ?? (r.firstFrameImage !== undefined || r.firstFrameRef !== undefined);
    if (exact && r.firstFrameImage === undefined && r.firstFrameRef === undefined) return 'Use exact start frame is on: upload a start frame image, or turn it off to generate a still first.';
    if (!exact && (r.firstFrameImage !== undefined || r.firstFrameRef !== undefined)) return 'A start frame image is attached but Use exact start frame is off, so it would be ignored. Turn it on to animate that exact image, or remove the start frame.';
    if (exact && r.referenceImages?.length) return 'Reference images cannot be sent with Use exact start frame on (the start and end frames are the locked images). Remove the reference images, or turn Use exact start frame off to regenerate a still from them.';
    if (r.referenceImages !== undefined) {
      const bad = validateReferenceImages(r.referenceImages);
      if (bad) return bad;
    }
    if (r.firstFrameImage !== undefined && r.firstFrameRef !== undefined) return 'Choose only one first frame: an uploaded image or a saved image.';
    if (r.firstFrameImage !== undefined) {
      const bad = validateFirstFrameImage(r.firstFrameImage);
      if (bad) return bad;
    }
    if (r.firstFrameRef !== undefined) {
      if (typeof r.firstFrameRef !== 'object' || r.firstFrameRef === null || !RUN_ID_RE.test(r.firstFrameRef.runId) || !FIRST_FRAME_FILE_RE.test(r.firstFrameRef.file)) return 'First frame is not valid.';
    }
  } else {
    if (r.referenceImages !== undefined) {
      const bad = validateReferenceImages(r.referenceImages);
      if (bad) return bad;
    }
    if (r.exactStartFrame !== undefined) return 'Use exact start frame is only for image to video batches.';
    if (r.endFrameImage !== undefined && r.firstFrameImage === undefined && r.firstFrameRef === undefined) return 'A locked end frame needs a start frame too: upload both images.';
    if (r.firstFrameImage !== undefined && r.firstFrameRef !== undefined) return 'Choose only one first frame: an uploaded image or a saved image.';
    if (r.firstFrameImage !== undefined) {
      const bad = validateFirstFrameImage(r.firstFrameImage);
      if (bad) return bad;
    }
    if (r.firstFrameRef !== undefined) {
      if (typeof r.firstFrameRef !== 'object' || r.firstFrameRef === null || !RUN_ID_RE.test(r.firstFrameRef.runId) || !FIRST_FRAME_FILE_RE.test(r.firstFrameRef.file)) return 'First frame is not valid.';
    }
  }
  if (r.audio !== undefined) {
    // A music bed needs a clip to sit under: video and chain batches only.
    // fal lists no prompt limit for Lyria; the 2000-char cap matches the idea cap (app-side).
    if (r.mode === 'image') return 'Background music is only for video batches (image to video batches also work).';
    if (typeof r.audio !== 'object' || r.audio === null || typeof (r.audio as { prompt?: unknown }).prompt !== 'string' || !(r.audio as { prompt: string }).prompt.trim() || (r.audio as { prompt: string }).prompt.length > 2000) return 'Background music needs a short description (up to 2000 characters).';
  }
  return undefined;
}

export class SkyloomService {
  #o: ServiceOptions;
  #ledger: SpendLedger;
  #queue: DurableBatchQueue;
  #pendingStore: PendingStore;
  #pending: PendingBatch[] = [];
  #scheduleStore: ScheduleStore;
  #schedules: Schedule[] = [];
  #libraryStore: LibraryStore;
  #library: Record<string, LibraryAnnotation> = {};
  /** The in-app scheduler timer (start() only); unref'd so a service never keeps a process alive on its own. */
  #schedulerTimer: ReturnType<typeof setInterval> | undefined;
  /** Serialises scheduler ticks: a slow fire never overlaps the next tick. */
  #ticking = false;
  /** Serialises webhook-token writes: two callers generating tokens at once used to load the same keys.json and lose one token. */
  #tokenChain: Promise<void> = Promise.resolve();
  #started: Promise<void> | undefined;
  /** Inline-byte savers registered by run() callers (tests, desktop): the queue persists jobs, functions cannot persist with them. */
  #savers = new Map<string, (index: number, bytes: Uint8Array, mime: string) => Promise<string>>();
  constructor(o: ServiceOptions) {
    this.#o = o;
    const now = o.now ?? Date.now;
    this.#ledger = new SpendLedger(o.ledger ?? memoryLedgerStore(), now);
    this.#pendingStore = o.pending ?? memoryPendingStore();
    this.#scheduleStore = o.schedules ?? memoryScheduleStore();
    this.#libraryStore = o.library ?? memoryLibraryStore();
    this.#queue = new DurableBatchQueue({
      store: o.queue ?? memoryQueueStore(),
      ledger: this.#ledger,
      runner: (job, signal) => this.#runJob(job, signal),
      maxConcurrentBatches: o.maxConcurrentBatches ?? 1,
      now,
    });
  }

  /** Load the ledger + queue + pending list + schedules, recover interrupted jobs, start the worker and the scheduler tick. Idempotent; also called lazily by every public method. A failed start is retried on the next call. */
  async start(): Promise<void> {
    if (!this.#started) {
      this.#started = (async () => {
        await this.#ledger.load();
        await this.#queue.start();
        await this.#loadPending();
        await this.#loadSchedules();
        await this.#loadLibrary();
        this.#startScheduler();
      })();
      this.#started.catch(() => { this.#started = undefined; });
    }
    return this.#started;
  }
  #ensureStarted(): Promise<void> {
    return this.start();
  }
  /** Start the once-a-minute scheduler tick (no-op when disabled or already running). */
  #startScheduler(): void {
    if (this.#schedulerTimer !== undefined) return;
    const interval = this.#o.schedulerIntervalMs ?? 60_000;
    if (interval <= 0) return;
    this.#schedulerTimer = setInterval(() => {
      void this.tickSchedules().catch(() => { /* a failed tick is recorded on the schedule, never thrown */ });
    }, interval);
    (this.#schedulerTimer as unknown as { unref?: () => void }).unref?.();
  }
  /** Stop the scheduler tick (tests, shutdown). Schedules stay persisted and resume on the next start(). */
  stopScheduler(): void {
    if (this.#schedulerTimer !== undefined) { clearInterval(this.#schedulerTimer); this.#schedulerTimer = undefined; }
  }

  /** Load persisted pending batches; a broken file starts empty rather than failing startup (same rule as the queue). */
  async #loadPending(): Promise<void> {
    const raw = await this.#pendingStore.load().catch(() => [] as PendingBatch[]);
    this.#pending = (Array.isArray(raw) ? raw : []).filter((p): p is PendingBatch =>
      !!p && typeof p === 'object' && typeof p.id === 'string' && PENDING_ID_RE.test(p.id)
      && typeof p.recipeId === 'string' && typeof p.recipeName === 'string'
      && !!p.request && typeof p.request === 'object' && Array.isArray((p.request as { ideas?: unknown }).ideas)
      && !!p.estimate && typeof p.estimate === 'object' && (p.estimate as { ok?: unknown }).ok === true
      && Number.isFinite(p.createdAt) && (p.source === 'webhook' || p.source === 'schedule')
      && ((p as PendingBatch).scheduleId === undefined || typeof (p as PendingBatch).scheduleId === 'string'));
  }
  async #savePending(): Promise<void> {
    await this.#pendingStore.save(this.#pending);
  }

  /** Load persisted schedules; a broken file starts empty rather than failing startup (same rule as the queue). */
  async #loadSchedules(): Promise<void> {
    const raw = await this.#scheduleStore.load().catch(() => [] as Schedule[]);
    this.#schedules = (Array.isArray(raw) ? raw : []).filter(isSchedule);
  }
  async #saveSchedules(): Promise<void> {
    await this.#scheduleStore.save(this.#schedules);
  }

  /** Load persisted Library annotations; a broken file starts empty rather than failing startup (same rule as the queue). */
  async #loadLibrary(): Promise<void> {
    const raw = await this.#libraryStore.load().catch(() => ({} as Record<string, LibraryAnnotation>));
    this.#library = cleanAnnotations(raw);
  }
  async #saveLibrary(): Promise<void> {
    await this.#libraryStore.save(this.#library);
  }
  /** Past batches for the Library; empty when no history reader is wired (tests that do not need it). */
  async #history(): Promise<HistoryEntry[]> {
    if (!this.#o.historyReader) return [];
    try { return await this.#o.historyReader(); } catch { return []; }
  }
  /** The one Library asset for this reference, or undefined when the run/item is not in History. */
  async #findAsset(runId: string, file: string): Promise<LibraryAsset | undefined> {
    return buildLibrary(await this.#history(), this.#library).find((a) => a.runId === runId && a.file === file);
  }

  /** The Library (step 8): every saved asset with its prompt, provider, actual settled cost, source, tags and folder. */
  async listLibrary(query?: LibraryQuery): Promise<LibraryAsset[]> {
    await this.#ensureStarted();
    return searchLibrary(buildLibrary(await this.#history(), this.#library), query);
  }
  /**
   * Change one asset's tags and/or folder (`folder: null` clears it). The asset
   * must exist in History; an entry left with no tags, folder or share token is
   * removed rather than stored empty.
   */
  async updateLibraryAsset(runId: string, file: string, patch: LibraryAssetPatch): Promise<UpdateLibraryAssetResult> {
    const bad = validateAssetRef(runId, file);
    if (bad) return { ok: false, error: bad };
    if (!patch || typeof patch !== 'object') return { ok: false, error: 'The change is not valid.' };
    await this.#ensureStarted();
    const asset = await this.#findAsset(runId, file);
    if (!asset) return { ok: false, error: 'Asset not found in the Library.', notFound: true };
    const key = assetKey(runId, file);
    const prev = this.#library[key];
    const next: LibraryAnnotation = { tags: patch.tags !== undefined ? normalizeTags(patch.tags) : (prev?.tags ?? []) };
    const folder = patch.folder !== undefined ? normalizeFolder(patch.folder) : prev?.folder;
    if (folder) next.folder = folder;
    if (prev?.shareToken) next.shareToken = prev.shareToken;
    if (next.tags.length === 0 && !next.folder && !next.shareToken) delete this.#library[key];
    else this.#library[key] = next;
    await this.#saveLibrary();
    const updated = await this.#findAsset(runId, file);
    return { ok: true, asset: updated! };
  }
  /**
   * Create (or return the existing) share link for one asset. The token is a
   * 128-bit random value stored with the annotation; the public /share route
   * serves exactly this asset to whoever holds it. The service returns the
   * path — the web UI prefixes the page origin to make the full link.
   */
  async shareLibraryAsset(runId: string, file: string): Promise<ShareLibraryAssetResult> {
    const bad = validateAssetRef(runId, file);
    if (bad) return { ok: false, error: bad };
    await this.#ensureStarted();
    if (!(await this.#findAsset(runId, file))) return { ok: false, error: 'Asset not found in the Library.', notFound: true };
    const key = assetKey(runId, file);
    const prev = this.#library[key];
    const token = prev?.shareToken ?? newWebhookToken();
    this.#library[key] = { tags: prev?.tags ?? [], ...(prev?.folder ? { folder: prev.folder } : {}), shareToken: token };
    await this.#saveLibrary();
    return { ok: true, shareUrl: sharePath(runId, file, token) };
  }
  /** Constant-time check for the public /share route: the token, run and file must all match a stored annotation. No token is ever auto-generated here. */
  async verifyShareToken(runId: string, file: string, token: string): Promise<boolean> {
    if (validateAssetRef(runId, file) || !token) return false;
    await this.#ensureStarted();
    const stored = this.#library[assetKey(runId, file)]?.shareToken;
    if (!stored) return false;
    return safeEqualToken(token, stored);
  }
  /** Schedules as stored, newest last (creation order). Bodies are copied so callers cannot mutate the stored routine. */
  #copySchedule(s: Schedule): Schedule {
    return { ...s, body: { ...s.body } };
  }

  /** The worker's runner: an injected destination (runToFolder) or an in-memory run. */
  async #runJob(job: QueueJob, signal: AbortSignal): Promise<RunnerResult> {
    if (this.#o.runner) return this.#o.runner(job, signal);
    const out = await this.runBatch(job.request, this.#savers.get(job.id), { jobId: job.id, signal });
    if ('error' in out) return { ok: false, error: out.error };
    return { ok: true, spentMicro: out.spentMicro, cancelled: out.cancelled, outcome: out };
  }

  listQueue(): Promise<QueueJob[]> {
    return this.#ensureStarted().then(() => this.#queue.jobs());
  }
  async cancelJob(id: string): Promise<{ ok: true } | { ok: false; error: string }> {
    await this.#ensureStarted();
    return this.#queue.cancel(id);
  }

  /**
   * Webhook trigger (step 6): map a recipe body to a batch, quote it, and store it
   * as a QUOTED but UNAPPROVED pending batch. This never enqueues or runs anything:
   * the owner approves it in the UI (approvePending), which re-quotes and re-checks
   * the caps through the normal queue path. The quote-time cap check happens here.
   */
  async createPending(recipeId: string, body: unknown): Promise<CreatePendingResult> {
    return this.#createPending(recipeId, body, 'webhook');
  }
  async #createPending(recipeId: string, body: unknown, source: PendingBatch['source'], scheduleId?: string): Promise<CreatePendingResult> {
    const recipe = getRecipe(recipeId);
    if (!recipe) return { ok: false, error: 'Recipe not found.' };
    const mapped = mapRecipeInput(recipe, body);
    if ('error' in mapped) return { ok: false, error: mapped.error };
    const p = await this.#prepare(mapped.request);
    if ('error' in p) return { ok: false, error: p.error };
    if (!p.estimate.ok) return { ok: false, error: p.estimate.error };
    await this.#ensureStarted();
    const pending: PendingBatch = {
      id: newPendingId(), recipeId: recipe.id, recipeName: recipe.name, request: p.req,
      estimate: p.estimate, createdAt: (this.#o.now ?? Date.now)(), source,
      ...(scheduleId ? { scheduleId } : {}),
    };
    this.#pending.push(pending);
    await this.#savePending();
    return { ok: true, pending };
  }
  async listPending(): Promise<PendingBatch[]> {
    await this.#ensureStarted();
    return this.#pending.map((p) => ({ ...p, request: p.request, estimate: p.estimate }));
  }
  /**
   * Approve a pending batch: re-quote + re-check the caps via the SAME #prepare path
   * as a manual enqueue (a cap that moved since the trigger refuses here, and the
   * pending batch stays for a later retry or a reject). On success the pending entry
   * is removed and the batch waits FIFO in the normal queue.
   */
  async approvePending(id: string): Promise<ApprovePendingResult> {
    await this.#ensureStarted();
    const p = this.#pending.find((x) => x.id === id);
    if (!p) return { ok: false, error: 'Pending batch not found.', notFound: true };
    // The run keeps its origin: a schedule routine's batch is `schedule:<id>`, a webhook trigger's is `recipe:<id>`.
    const enq = await this.enqueue(p.request, undefined, p.scheduleId ? `schedule:${p.scheduleId}` : `recipe:${p.recipeId}`);
    if (!enq.ok) return { ok: false, error: enq.error };
    this.#pending = this.#pending.filter((x) => x.id !== id);
    await this.#savePending();
    return { ok: true, job: enq.job, position: enq.position };
  }
  async rejectPending(id: string): Promise<RejectPendingResult> {
    await this.#ensureStarted();
    if (!this.#pending.some((x) => x.id === id)) return { ok: false, error: 'Pending batch not found.', notFound: true };
    this.#pending = this.#pending.filter((x) => x.id !== id);
    await this.#savePending();
    return { ok: true };
  }

  /**
   * Scheduled routines (step 7): a recipe + input body + 5-field cron (UTC).
   * The body is validated against the recipe at creation/update time (same
   * mapRecipeInput the webhook trigger uses), so a routine can never be
   * stored with input its recipe rejects — a fire then only fails on the
   * quote/cap check, which is recorded on the schedule instead of crashing.
   */
  async listSchedules(): Promise<Schedule[]> {
    await this.#ensureStarted();
    return this.#schedules.map((s) => this.#copySchedule(s));
  }
  async createSchedule(input: ScheduleInput): Promise<CreateScheduleResult> {
    if (!input || typeof input !== 'object') return { ok: false, error: 'Schedule is not valid.' };
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > 100) return { ok: false, error: 'A schedule needs a display name (up to 100 characters).' };
    const recipe = typeof input.recipeId === 'string' ? getRecipe(input.recipeId) : undefined;
    if (!recipe) return { ok: false, error: 'Recipe not found.' };
    if (!input.body || typeof input.body !== 'object' || Array.isArray(input.body)) return { ok: false, error: 'Schedule content must be a JSON object.' };
    const mapped = mapRecipeInput(recipe, input.body);
    if ('error' in mapped) return { ok: false, error: mapped.error };
    const parsed = parseCron(input.cron);
    if ('error' in parsed) return { ok: false, error: parsed.error };
    await this.#ensureStarted();
    const now = (this.#o.now ?? Date.now)();
    const schedule: Schedule = {
      id: newScheduleId(), name, recipeId: recipe.id, recipeName: recipe.name, body: { ...input.body },
      cron: parsed.schedule.expression, enabled: input.enabled !== false,
      // autoRun is OFF unless the owner explicitly passes true for this routine.
      autoRun: input.autoRun === true, createdAt: now,
      nextRunAt: nextCronRun(parsed.schedule, now),
    };
    this.#schedules.push(schedule);
    await this.#saveSchedules();
    return { ok: true, schedule: this.#copySchedule(schedule) };
  }
  async updateSchedule(id: string, update: ScheduleUpdate): Promise<UpdateScheduleResult> {
    await this.#ensureStarted();
    const s = this.#schedules.find((x) => x.id === id);
    if (!s) return { ok: false, error: 'Schedule not found.', notFound: true };
    if (!update || typeof update !== 'object') return { ok: false, error: 'The change is not valid.' };
    let recipe = getRecipe(s.recipeId)!;
    let recomputeNext = false;
    if (update.name !== undefined) {
      const name = typeof update.name === 'string' ? update.name.trim() : '';
      if (!name || name.length > 100) return { ok: false, error: 'A schedule needs a display name (up to 100 characters).' };
      s.name = name;
    }
    if (update.recipeId !== undefined) {
      const next = typeof update.recipeId === 'string' ? getRecipe(update.recipeId) : undefined;
      if (!next) return { ok: false, error: 'Recipe not found.' };
      recipe = next;
      s.recipeId = next.id;
      s.recipeName = next.name;
      recomputeNext = true;
    }
    if (update.body !== undefined) {
      if (!update.body || typeof update.body !== 'object' || Array.isArray(update.body)) return { ok: false, error: 'Schedule content must be a JSON object.' };
      const mapped = mapRecipeInput(recipe, update.body);
      if ('error' in mapped) return { ok: false, error: mapped.error };
      s.body = { ...update.body };
      recomputeNext = true;
    }
    if (update.cron !== undefined) {
      const parsed = parseCron(update.cron);
      if ('error' in parsed) return { ok: false, error: parsed.error };
      s.cron = parsed.schedule.expression;
      recomputeNext = true;
    }
    if (update.enabled !== undefined) s.enabled = update.enabled === true;
    if (update.autoRun !== undefined) s.autoRun = update.autoRun === true;
    if (recomputeNext) {
      const parsed = parseCron(s.cron);
      s.nextRunAt = 'error' in parsed ? null : nextCronRun(parsed.schedule, (this.#o.now ?? Date.now)());
    }
    await this.#saveSchedules();
    return { ok: true, schedule: this.#copySchedule(s) };
  }
  async deleteSchedule(id: string): Promise<DeleteScheduleResult> {
    await this.#ensureStarted();
    if (!this.#schedules.some((x) => x.id === id)) return { ok: false, error: 'Schedule not found.', notFound: true };
    this.#schedules = this.#schedules.filter((x) => x.id !== id);
    await this.#saveSchedules();
    return { ok: true };
  }
  /** Fire one routine right now (testing): same path as a due tick, bypassing the due time but still recording the result on the schedule. */
  async runScheduleNow(id: string): Promise<RunScheduleResult> {
    await this.#ensureStarted();
    const s = this.#schedules.find((x) => x.id === id);
    if (!s) return { ok: false, error: 'Schedule not found.', notFound: true };
    const now = (this.#o.now ?? Date.now)();
    await this.#fireSchedule(s, now, now, true);
    return { ok: true, schedule: this.#copySchedule(s) };
  }

  /**
   * One scheduler tick: fire every enabled routine whose next run is due.
   * Never throws and never double-fires: a routine fires at most once per
   * DUE minute — `lastRunMinute` records the due minute already fired, so a
   * second tick in the same minute, or a restart before `nextRunAt` was
   * advanced, skips the fire and just advances the next run. A fire whose
   * quote/cap check fails creates no pending batch and records the failure
   * (`lastResult: 'failed'` + `lastError`) on the schedule instead.
   * After a fire the next run is computed strictly after now, so a routine
   * that fires late never catch-up-fires the missed minutes.
   */
  async tickSchedules(nowMs?: number): Promise<Schedule[]> {
    await this.#ensureStarted();
    if (this.#ticking) return this.listSchedules();
    this.#ticking = true;
    try {
      const now = nowMs ?? (this.#o.now ?? Date.now)();
      for (const s of this.#schedules) {
        if (!s.enabled || s.nextRunAt === null || s.nextRunAt > now) continue;
        const dueMinute = Math.floor(s.nextRunAt / 60_000);
        if (s.lastRunMinute === dueMinute) {
          // Already fired for this due minute (second tick, or a restart before nextRunAt advanced): skip the fire, just advance.
          s.nextRunAt = this.#nextAfter(s.cron, now);
          await this.#saveSchedules();
          continue;
        }
        await this.#fireSchedule(s, now, s.nextRunAt, false);
        s.nextRunAt = this.#nextAfter(s.cron, now);
        await this.#saveSchedules();
      }
      return this.listSchedules();
    } finally {
      this.#ticking = false;
    }
  }
  #nextAfter(cron: string, fromMs: number): number | null {
    const next = computeNextRunAt(cron, fromMs);
    return 'error' in next ? null : next.nextRunAt;
  }

  /**
   * Fire one routine: run its recipe input through the SAME path as the
   * step-6 webhook trigger (validate + estimate + $10/day + $50/month cap
   * check). By default that creates a QUOTED pending batch (never auto-run);
   * with `autoRun` explicitly enabled for this routine it enqueues through
   * the normal durable queue instead (caps re-checked at enqueue, and again
   * at dequeue per step 4). The per-due-minute guard is persisted BEFORE
   * running, so a concurrent tick or a restart mid-fire cannot fire twice.
   * Any failure is recorded on the schedule; this method never throws.
   */
  async #fireSchedule(s: Schedule, nowMs: number, dueMs: number, force: boolean): Promise<void> {
    const dueMinute = Math.floor(dueMs / 60_000);
    if (!force && s.lastRunMinute === dueMinute) return;
    s.lastRunMinute = dueMinute;
    s.lastRunAt = nowMs;
    s.lastResult = undefined;
    s.lastError = undefined;
    s.lastPendingId = undefined;
    s.lastJobId = undefined;
    await this.#saveSchedules();
    try {
      const recipe = getRecipe(s.recipeId);
      if (!recipe) throw new Error('Recipe not found.');
      const mapped = mapRecipeInput(recipe, s.body);
      if ('error' in mapped) throw new Error(mapped.error);
      if (s.autoRun) {
        const enq = await this.enqueue(mapped.request, undefined, `schedule:${s.id}`);
        if (!enq.ok) throw new Error(enq.error);
        s.lastResult = 'queued';
        s.lastJobId = enq.job.id;
      } else {
        const created = await this.#createPending(recipe.id, s.body, 'schedule', s.id);
        if (!created.ok) throw new Error(created.error);
        s.lastResult = 'pending';
        s.lastPendingId = created.pending.id;
      }
    } catch (e) {
      s.lastResult = 'failed';
      s.lastError = (e as Error).message;
    }
    await this.#saveSchedules();
  }

  /** One token per recipe, auto-generated (and stored encrypted) on first use. Serialised: concurrent callers must not generate from the same stale keys snapshot. */
  async #webhookToken(recipeId: string): Promise<string> {
    return this.#withTokenLock(async () => {
      const keyId = `${WEBHOOK_KEY_PREFIX}${recipeId}`;
      const existing = await this.#o.keys.get(keyId);
      if (existing) return existing;
      const token = newWebhookToken();
      await this.#o.keys.set(keyId, token);
      return token;
    });
  }
  async #withTokenLock<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((r) => { release = r; });
    const prev = this.#tokenChain;
    this.#tokenChain = this.#tokenChain.then(() => next);
    await prev;
    try { return await fn(); } finally { release(); }
  }
  /** Constant-time token check for the public webhook route. No token is ever auto-generated here: the operator must have taken it from the authed list endpoint first. */
  async verifyWebhookToken(recipeId: string, token: string): Promise<boolean> {
    if (!getRecipe(recipeId) || !token) return false;
    const stored = await this.#o.keys.get(`${WEBHOOK_KEY_PREFIX}${recipeId}`);
    if (!stored) return false;
    return safeEqualToken(token, stored);
  }
  /** Authed management list: every recipe with its webhook path + token, so the operator can copy URL + token into n8n. */
  async listWebhooks(): Promise<RecipeInfo[]> {
    return Promise.all(listRecipes().map(async (r) => ({
      id: r.id, version: r.version, name: r.name, description: r.description, kind: r.kind,
      webhookUrl: `/webhook/${r.id}`, token: await this.#webhookToken(r.id),
    })));
  }
  /** Replace one recipe's token and return the new one (once): the old token stops working immediately. */
  async rotateWebhookToken(recipeId: string): Promise<RotateTokenResult> {
    if (!getRecipe(recipeId)) return { ok: false, error: 'Recipe not found.' };
    const token = await this.#withTokenLock(async () => {
      const t = newWebhookToken();
      await this.#o.keys.set(`${WEBHOOK_KEY_PREFIX}${recipeId}`, t);
      return t;
    });
    return { ok: true, token };
  }
  async spend(): Promise<SpendStatus> {
    await this.#ensureStarted();
    return this.#ledger.summary();
  }

  listProviders(): Promise<ProviderConfig[]> {
    return this.#o.config.load();
  }
  async saveProvider(p: ProviderInput): Promise<{ ok: true } | { ok: false; error: string }> {
    const error = validateProvider(p);
    if (error) return { ok: false, error };
    const { apiKey, ...rest } = p;
    const cfg: ProviderConfig = p.kind === 'fal-video' ? { ...rest, baseUrl: rest.baseUrl.trim() || FAL_DEFAULT_URL }
      : p.kind === 'fal-image' ? { ...rest, baseUrl: rest.baseUrl.trim() || FAL_DEFAULT_URL, model: rest.model.trim() || FAL_IMAGE_DEFAULT_MODEL }
      : p.kind === 'fal-nano-banana' ? { ...rest, baseUrl: rest.baseUrl.trim() || FAL_DEFAULT_URL, model: rest.model.trim() || FAL_NANO_BANANA_DEFAULT_MODEL }
      : p.kind === 'fal-lyria' ? { ...rest, baseUrl: rest.baseUrl.trim() || FAL_DEFAULT_URL, model: rest.model.trim() || FAL_LYRIA_DEFAULT_MODEL }
      : p.kind === 'gemini-omni-video' ? { ...rest, baseUrl: rest.baseUrl.trim() || OMNI_DEFAULT_URL, model: rest.model.trim() || OMNI_DEFAULT_MODEL }
      : rest;
    const list = (await this.#o.config.load()).filter((x) => x.id !== cfg.id);
    try {
      // Key first: if it cannot be stored safely, no provider entry is created.
      await this.#o.keys.set(cfg.id, apiKey);
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
    await this.#o.config.save([...list, cfg]);
    return { ok: true };
  }
  async removeProvider(id: string): Promise<void> {
    await this.#o.keys.delete(id);
    await this.#o.config.save((await this.#o.config.load()).filter((x) => x.id !== id));
  }

  async #registry(): Promise<Registry> {
    const registry = new Registry();
    for (const c of await this.#o.config.load()) {
      const apiKey = await this.#o.keys.get(c.id);
      if (!apiKey) continue; // a provider without a key is simply unavailable
      const f = this.#o.fetch ? { fetch: this.#o.fetch } : {};
      try {
      if (c.kind === 'fal-image') {
        registry.register(falImage({
          id: c.id, label: c.label, apiKey, model: c.model || FAL_IMAGE_DEFAULT_MODEL, baseUrl: c.baseUrl || FAL_DEFAULT_URL,
          ...(c.usdPerMegapixel !== undefined ? { usdPerMegapixel: c.usdPerMegapixel } : {}), ...(c.extraInput ? { extraInput: c.extraInput } : {}),
          ...(c.rpm !== undefined ? { rpm: c.rpm } : {}), ...(this.#o.pollIntervalMs !== undefined ? { pollIntervalMs: this.#o.pollIntervalMs } : {}), ...f,
        }));
      } else if (c.kind === 'fal-nano-banana') {
        registry.register(falNanoBanana({
          id: c.id, label: c.label, apiKey, model: c.model || FAL_NANO_BANANA_DEFAULT_MODEL, baseUrl: c.baseUrl || FAL_DEFAULT_URL,
          ...(c.usdPerImage !== undefined ? { usdPerImage: c.usdPerImage } : {}), ...(c.extraInput ? { extraInput: c.extraInput } : {}),
          ...(c.rpm !== undefined ? { rpm: c.rpm } : {}), ...(this.#o.pollIntervalMs !== undefined ? { pollIntervalMs: this.#o.pollIntervalMs } : {}), ...f,
        }));
      } else if (c.kind === 'fal-lyria') {
        registry.register(falLyria({
          id: c.id, label: c.label, apiKey, model: c.model || FAL_LYRIA_DEFAULT_MODEL, baseUrl: c.baseUrl || FAL_DEFAULT_URL,
          ...(c.usdPerAudio !== undefined ? { usdPerAudio: c.usdPerAudio } : {}), ...(c.extraInput ? { extraInput: c.extraInput } : {}),
          ...(c.rpm !== undefined ? { rpm: c.rpm } : {}), ...(this.#o.pollIntervalMs !== undefined ? { pollIntervalMs: this.#o.pollIntervalMs } : {}), ...f,
        }));
      } else if (c.kind === 'gemini-omni-video') {
        registry.register(geminiOmniVideo({
          id: c.id, label: c.label, apiKey, model: c.model || OMNI_DEFAULT_MODEL, usdPerSecond: c.usdPerSecond ?? 0, baseUrl: c.baseUrl || OMNI_DEFAULT_URL,
          ...(c.fixedSeconds !== undefined ? { fixedSeconds: c.fixedSeconds } : {}), ...(c.extraInput ? { extraBody: c.extraInput } : {}), ...(c.rpm !== undefined ? { rpm: c.rpm } : {}),
          ...(this.#o.pollIntervalMs !== undefined ? { pollIntervalMs: this.#o.pollIntervalMs } : {}), ...f,
        }));
      } else if (c.kind === 'fal-video') {
        registry.register(falVideo({
          id: c.id, label: c.label, apiKey, model: c.model, baseUrl: c.baseUrl || FAL_DEFAULT_URL,
          ...(c.usdPerSecond !== undefined ? { usdPerSecond: c.usdPerSecond } : {}),
          ...(c.extraInput ? { extraInput: c.extraInput } : {}), ...(c.preset ? { preset: c.preset } : {}), ...(c.rpm !== undefined ? { rpm: c.rpm } : {}),
          ...(this.#o.pollIntervalMs !== undefined ? { pollIntervalMs: this.#o.pollIntervalMs } : {}), ...f,
        }));
      } else {
        registry.register(openAiCompatText({ ...c, apiKey, ...f }));
      }
      } catch { /* a provider whose config can no longer be priced is skipped rather than run with a guessed cost */ }
    }
    if (this.#o.demo) {
      const delay = () => new Promise<void>((r) => setTimeout(r, this.#o.demoDelayMs ?? 400));
      if (!registry.list().some((p) => p.kinds.includes('text'))) registry.register(mockProvider({ id: 'demo-text', kinds: ['text'], delay, maxConcurrent: 4 }));
      if (!registry.list().some((p) => p.kinds.includes('video'))) registry.register(mockProvider({ id: 'demo-video', kinds: ['video', 'image'], costPerCall: usd(0.05), failFirst: 1, delay, maxConcurrent: 3 }));
      // A chain needs a still provider even when a real video provider is already registered (demo-video only appears when no video provider exists).
      if (!registry.list().some((p) => p.kinds.includes('image'))) registry.register(mockProvider({ id: 'demo-image', kinds: ['image'], costPerCall: usd(0.05), delay, maxConcurrent: 3 }));
      // The audio add-on in demo mode: one $0.08 mock track per idea, same flat price as Lyria 3 Pro.
      if (!registry.list().some((p) => p.kinds.includes('audio'))) registry.register(mockProvider({ id: 'demo-audio', kinds: ['audio'], costPerCall: usd(0.08), delay, maxConcurrent: 3 }));
    }
    return registry;
  }
  #spec(r: BatchRequest): BatchSpec {
    const image = r.mode === 'image';
    const chain = r.mode === 'chain';
    return {
      ideas: r.ideas, video: { durationSec: r.durationSec, aspect: r.aspect, resolution: r.resolution }, expandWithText: r.expandWithText,
      ...(r.provider ? { provider: r.provider } : {}),
      ...(image ? { kind: 'image' as const, noun: 'image', ...(r.imagesPerIdea !== undefined ? { imagesPerIdea: r.imagesPerIdea } : {}), ...(r.referenceImages?.length ? { referenceImages: r.referenceImages } : {}) } : {}),
      ...(chain ? { kind: 'chain' as const, ...(r.referenceImages?.length ? { referenceImages: r.referenceImages } : {}), ...((r.exactStartFrame ?? !!r.firstFrameImage) ? { exactStartFrame: true } : {}) } : {}),
      ...(!image && !chain && r.referenceImages?.length ? { referenceImages: r.referenceImages } : {}),
      ...(!image && r.firstFrameImage ? { firstFrameImage: r.firstFrameImage } : {}),
      ...(!image && r.endFrameImage ? { endFrameImage: r.endFrameImage } : {}),
      ...(r.audio ? { audio: { prompt: r.audio.prompt } } : {}),
    };
  }

  /** Resolve a Library first-frame reference to the data URI the video call carries. Returns the request with `firstFrameImage` set, or the error to report. */
  async #resolveFirstFrame(r: BatchRequest): Promise<{ req: BatchRequest } | { error: string }> {
    if (!r.firstFrameRef) return { req: r };
    if (!this.#o.firstFrameReader) return { error: 'This mode cannot read saved images.' };
    const res = await this.#o.firstFrameReader(r.firstFrameRef);
    if (!res.ok) return { error: res.error };
    const bad = validateFirstFrameImage(res.dataUri);
    if (bad) return { error: bad };
    const { firstFrameRef: _ref, ...rest } = r;
    return { req: { ...rest, firstFrameImage: res.dataUri } };
  }

  /** Video providers whose preset cannot do this clip length would fail every item; say so up front instead. */
  async #durationProblem(r: BatchRequest): Promise<string | undefined> {
    if (r.mode === 'image') return undefined; // stills have no duration
    // A chain or first-frame batch needs an image-to-video provider: a text-to-video-only preset (Veo T2V, Kling T2V)
    // or Gemini Omni cannot serve it, so they do not count here.
    const needsFrame = r.mode === 'chain' || !!r.firstFrameImage || !!r.endFrameImage;
    const hasRefs = r.mode === 'video' && !!r.referenceImages?.length;
    const canServe = (c: ProviderConfig): boolean => {
      if (c.kind === 'gemini-omni-video') return !needsFrame && !hasRefs;
      if (c.kind !== 'fal-video') return false;
      const pr = c.preset ? falPreset(c.preset) : undefined;
      if (!pr) return !hasRefs;
      if (pr.referenceImages) return hasRefs && !needsFrame;
      if (hasRefs) return false;
      return needsFrame ? !pr.textToVideoOnly : !pr.imageToVideoOnly;
    };
    const all = (await this.#o.config.load()).filter((c) => c.kind === 'fal-video' || c.kind === 'gemini-omni-video');
    let servable = all.filter(canServe);
    // A locked end frame is never dropped: only providers whose preset has an end-frame field count.
    if (r.endFrameImage) {
      const withEnd = servable.filter((c) => c.kind === 'fal-video' && !!c.preset && !!falPreset(c.preset)?.endImageField);
      if (all.length > 0 && withEnd.length === 0) return 'No video provider you added supports a locked end frame, so it would be dropped. Add Kling image-to-video or Veo First + Last Frame, or remove the end frame.';
      servable = withEnd;
    }
    if (all.length > 0 && servable.length === 0) {
      return hasRefs
        ? 'No video provider accepts reference images. Add the Muse Video 2.0 (reference-to-video) preset, or remove the reference images.'
        : needsFrame
        ? 'No video provider accepts a first frame. Add a fal image-to-video preset (Kling I2V, Veo I2V or Muse Video 2.0 image-to-video).'
        : 'The video providers you added only make video from an image and need a first frame.';
    }
    // A 1:1 batch can never succeed when no registered video provider takes 1:1
    // (Omni and Veo only list 9:16/16:9; a preset without an aspect allowlist is assumed to take any).
    if (servable.length > 0 && r.aspect === '1:1' && servable.every((c) => {
      if (c.kind === 'gemini-omni-video') return true;
      const pr = c.preset ? falPreset(c.preset) : undefined;
      return !!pr?.aspects && !pr.aspects.includes('1:1');
    })) return 'The 1:1 aspect ratio is not supported by the video providers you added (only 9:16 and 16:9).';
    // Omni takes whole seconds from 3 to 15 (response_format.duration); a batch outside that fails every item.
    const omni = servable.some((c) => c.kind === 'gemini-omni-video');
    const omniOk = omni && Number.isInteger(r.durationSec) && r.durationSec >= 3 && r.durationSec <= 15;
    const video = servable.filter((c) => c.kind === 'fal-video');
    if (video.length === 0) {
      if (!omni) return undefined;
      return omniOk ? undefined : `A ${r.durationSec} second clip length is not supported by Gemini Omni (Omni: 3 to 15 seconds).`;
    }
    const ok = omniOk || video.some((c) => {
      const pr = c.preset ? falPreset(c.preset) : undefined;
      // A preset with discrete durations (Veo: 4/6/8 s) serves only those; otherwise its range applies.
      return !pr || (Number.isInteger(r.durationSec) && (pr.durations ? pr.durations.includes(r.durationSec) : r.durationSec >= pr.seconds[0] && r.durationSec <= pr.seconds[1]));
    });
    if (ok) return undefined;
    const ranges = video.map((c) => falPreset(c.preset ?? '')).filter((x) => x !== undefined).map((x) => `${x.label}: ${presetDurationText(x)} seconds`).join('; ');
    return `A ${r.durationSec} second clip length is not supported by the video providers you added (${ranges}${omni ? '; Gemini Omni: 3 to 15 seconds' : ''}).`;
  }

  /** Effective audio setting, only when this provider's listed price actually depends on it. */
  #audioRow(cfg: ProviderConfig | undefined, resolution: '720p' | '1080p'): { audio: boolean } | undefined {
    if (!cfg || cfg.kind !== 'fal-video' || !cfg.preset) return undefined;
    const pr = falPreset(cfg.preset);
    if (!pr) return undefined;
    const on = presetUsdPerSecond(pr, cfg.model, { ...cfg.extraInput, generate_audio: true }, resolution);
    const off = presetUsdPerSecond(pr, cfg.model, { ...cfg.extraInput, generate_audio: false }, resolution);
    if (on === undefined || off === undefined || on === off) return undefined;
    const audio = cfg.extraInput?.generate_audio ?? pr.fields.generate_audio ?? true;
    return typeof audio === 'boolean' ? { audio } : undefined;
  }

  /** Validate the pinned provider at quote time (exists + can serve + can price the media leg), so a bad pin fails before enqueue, not mid-batch. Returns the error to report, or undefined when the pin is fine (or absent). */
  #pinProblem(registry: Registry, spec: BatchSpec): string | undefined {
    if (!spec.provider) return undefined;
    const pinned = registry.get(spec.provider);
    if (!pinned) return `Provider "${spec.provider}" not found.`;
    // The pin covers the media leg only: video for video/chain batches, image for image batches. A chain's still leg still follows the strategy.
    const call = spec.kind === 'image' ? imageCall(spec, spec.ideas[0] ?? '') : spec.kind === 'chain' ? videoCall(spec, spec.ideas[0] ?? '', CHAIN_PROBE_IMAGE) : videoCall(spec, spec.ideas[0] ?? '');
    if (!pinned.kinds.includes(call.kind)) return `Provider "${pinned.label}" does not make ${call.kind === 'image' ? 'images' : 'video'}.`;
    try { pinned.estimate(call); } catch (e) { return `Provider "${pinned.label}" cannot serve this batch: ${(e as Error).message}`; }
    return undefined;
  }

  /** Short reason a video provider cannot serve this batch, for the quote breakdown. */
  #unservableReason(cfg: ProviderConfig | undefined, spec: BatchSpec): string | undefined {
    if (!cfg || cfg.kind !== 'fal-video' || !cfg.preset) return undefined;
    const pr = falPreset(cfg.preset);
    if (!pr) return undefined;
    if (pr.textToVideoOnly && (spec.kind === 'chain' || spec.firstFrameImage)) return 'text to video only, does not accept a first frame';
    if (pr.imageToVideoOnly && spec.kind !== 'chain' && !spec.firstFrameImage) return 'image to video only, needs a first frame';
    if (spec.kind !== 'chain' && spec.referenceImages?.length && !pr.referenceImages) return 'does not support reference images (they would be dropped)';
    if (pr.referenceImages && !(spec.kind !== 'chain' && spec.referenceImages?.length)) return 'reference to video only, needs reference images (@Image1, ...)';
    if (spec.endFrameImage && !pr.endImageField) return 'does not support a locked end frame (it would be dropped)';
    if (pr.endImageRequired && !spec.endFrameImage) return 'needs both a first frame and a locked end frame';
    if (pr.durations && !pr.durations.includes(spec.video.durationSec)) return `Veo only makes ${pr.durations.join('/')} second clips`;
    if (pr.aspects && !pr.aspects.includes(spec.video.aspect)) return `does not support aspect ratio ${spec.video.aspect}`;
    if (pr.resolutions && !pr.resolutions.includes(spec.video.resolution)) return `does not support resolution ${spec.video.resolution}`;
    return undefined;
  }

  /** Price the same media call against every registered video provider, in registration order. A provider that cannot serve it shows why instead of a price. */
  async #breakdown(registry: Registry, spec: BatchSpec, strategy: BatchRequest['strategy']): Promise<BreakdownRow[]> {
    const configs = new Map((await this.#o.config.load()).map((c) => [c.id, c]));
    const probe = spec.ideas[0] ?? '';
    // The probe carries a first frame for chain batches (a dummy that is never sent) and for fixed-frame
    // video batches, so each row prices its image-to-video leg — or says why it cannot serve it.
    const mediaCall: VideoCall = { kind: 'video', prompt: probe, ...spec.video, ...(spec.kind === 'chain' ? { imageUrl: spec.firstFrameImage ?? CHAIN_PROBE_IMAGE } : spec.firstFrameImage ? { imageUrl: spec.firstFrameImage } : {}), ...(spec.endFrameImage ? { endImageUrl: spec.endFrameImage } : {}), ...(spec.kind !== 'chain' && spec.referenceImages?.length ? { referenceImageUrls: [...spec.referenceImages] } : {}) };
    // Text expansion costs the same whatever video provider runs, so it is added to every row for comparability.
    // No text provider means "no expansion" (cost 0), not a failed quote — only NoProviderError is swallowed here.
    // A chain's still is priced with the same strategy the run will use, so the row total matches the run.
    let text = 0;
    if (spec.expandWithText) {
      try { text = registry.pick({ kind: 'text', prompt: probe }, strategy).cost; } catch (e) { if (!(e instanceof NoProviderError)) throw e; }
    }
    // A chain's still costs the same whatever video provider runs, so it is added to every row too.
    const image = spec.kind === 'chain' && !spec.exactStartFrame ? registry.pick(imageCall(spec, probe), strategy).cost : 0;
    // Same for the music leg: one flat track per idea, provider-independent, added to every row
    // so each row's total matches the combined quote (the estimate's own audio line shows the split).
    const audio = spec.audio ? registry.pick(audioCall(spec), strategy).cost : 0;
    return registry.list().filter((p) => p.kinds.includes('video')).map((p) => {
      try {
        const videoCost = p.estimate(mediaCall);
        const perItem = videoCost + text + image + audio;
        return { provider: p.id, label: p.label, perItem, total: perItem * spec.ideas.length, perSecond: Math.round(videoCost / spec.video.durationSec), ...this.#audioRow(configs.get(p.id), spec.video.resolution) };
      } catch (err) {
        return { provider: p.id, label: p.label, perItem: 0, total: 0, unavailable: this.#unservableReason(configs.get(p.id), spec) ?? (err as Error).message };
      }
    });
  }

  /** Validate + quote a batch, and check the $10/day + $50/month caps at approval time (the dequeue check enforces them again when the batch actually starts). */
  async #prepare(r: BatchRequest): Promise<{ req: BatchRequest; estimate: EstimateResult } | { error: string }> {
    await this.#ensureStarted();
    const bad = validateBatch(r);
    if (bad) return { error: bad };
    const resolved = await this.#resolveFirstFrame(r);
    if ('error' in resolved) return { error: resolved.error };
    const bad2 = await this.#durationProblem(resolved.req);
    if (bad2) return { error: bad2 };
    try {
      const registry = await this.#registry();
      const spec = this.#spec(resolved.req);
      const pinBad = this.#pinProblem(registry, spec);
      if (pinBad) return { error: pinBad };
      // The quote prices the providers the chosen strategy picks, so it names the provider the run will use first.
      const e = estimateBatch(registry, spec, resolved.req.strategy);
      const estimate: EstimateResult = r.mode === 'image' ? { ok: true, ...e } : { ok: true, ...e, breakdown: await this.#breakdown(registry, spec, resolved.req.strategy) };
      try {
        this.#ledger.check(e.total);
      } catch (err) {
        return { error: (err as Error).message };
      }
      return { req: resolved.req, estimate };
    } catch (err) {
      if (err instanceof NoProviderError) return { error: 'No provider is set up for this kind of work yet. Add one in the "Providers" tab (video needs a video provider, images need an image provider, background music needs a Lyria music provider).' };
      throw err;
    }
  }

  async estimate(r: BatchRequest): Promise<EstimateResult> {
    const p = await this.#prepare(r);
    return 'error' in p ? { ok: false, error: p.error } : p.estimate;
  }

  /**
   * Chat batch composer (step 5): draft a batch from a brief, then quote it — the LLM only
   * proposes, nothing is enqueued or run. The draft goes through the cheapest registered
   * text provider (the same openai-compat-text hook as Enhance Prompt, e.g. Gemini Flash
   * with the user's own key); no new key or provider kind is added. The draft text call
   * itself is not settled into the spend ledger (sub-cent; the estimate path is free too).
   * The draft is not stored server-side: approving it enqueues the returned `request`
   * (with any edits the user made) through the normal queue path, which re-quotes and
   * re-checks the caps at approval time.
   */
  async draftBatch(d: DraftRequest): Promise<DraftResult> {
    const bad = validateDraft(d);
    if (bad) return { ok: false, error: bad };
    try {
      const registry = await this.#registry();
      // Do not spend a draft call on a batch that cannot run: a chain needs an image
      // provider and a video provider, an image batch needs an image provider, the rest need video.
      const kinds = registry.kindsCovered();
      const need: Kind[] = d.mode === 'chain' ? ['image', 'video'] : [d.mode === 'image' ? 'image' : 'video'];
      if (!need.every((k) => kinds.includes(k))) return { ok: false, error: 'No provider is set up for this kind of work yet. Add one in the "Providers" tab (video needs a video provider, images need an image provider).' };
      const brief = d.brief.trim();
      const ideas = await draftIdeas(registry, brief, d.count, d.mode ?? 'video');
      const request: BatchRequest = {
        mode: d.mode ?? 'video', ideas, durationSec: d.durationSec, aspect: d.aspect, resolution: d.resolution,
        expandWithText: d.expandWithText ?? false, budgetUsd: d.budgetUsd, strategy: d.strategy,
        ...(d.provider ? { provider: d.provider } : {}),
        ...(d.mode === 'image' && d.imagesPerIdea !== undefined ? { imagesPerIdea: d.imagesPerIdea } : {}),
        ...((d.mode === 'image' || d.mode === 'chain') && d.referenceImages?.length ? { referenceImages: d.referenceImages } : {}),
      };
      const p = await this.#prepare(request);
      if ('error' in p) return { ok: false, error: p.error };
      if (!p.estimate.ok) return { ok: false, error: p.estimate.error };
      const draft: ChatDraft = { brief, ideas, request, estimate: p.estimate };
      return { ok: true, draft };
    } catch (err) {
      if (err instanceof NoProviderError) return { ok: false, error: 'No text provider yet. Add one in the "Providers" tab (text type) to draft with chat.' };
      return { ok: false, error: (err as Error).message };
    }
  }

  /** Enqueue a batch (validate + quote + approval-time cap check). It waits FIFO instead of failing when a batch is already running. `source` records the batch's origin for the Library; a manual batch is 'manual'. */
  async enqueue(r: BatchRequest, saveBytes?: (index: number, bytes: Uint8Array, mime: string) => Promise<string>, source = 'manual'): Promise<EnqueueResult> {
    const p = await this.#prepare(r);
    if ('error' in p) return { ok: false, error: p.error };
    if (!p.estimate.ok) return { ok: false, error: p.estimate.error };
    // The saver must be registered BEFORE the queue can start the job: the worker may run
    // it on the next microtask, before run() gets a chance to register it afterwards.
    const id = newJobId();
    if (saveBytes) this.#savers.set(id, saveBytes);
    try {
      // Store the batch as submitted, not the resolved request: the first-frame reference stays a small { runId, file } pointer and the ~2 MB inline image is resolved again when the worker runs it (runBatch re-resolves it). Persisting the resolved request put a base64 data URI in queue.json for every first-frame batch — four of them grew the live file to ~7 MB, and the 2 s /api/queue poll re-stringified it until the server ran out of memory (2026-12-06).
      const { job, position } = await this.#queue.enqueue(r, p.estimate.total, id, source);
      return { ok: true, job, position };
    } catch (e) {
      this.#savers.delete(id);
      throw e;
    }
  }

  /** Enqueue a batch and wait until it finishes (it may wait behind earlier batches). */
  async run(r: BatchRequest, saveBytes?: (index: number, bytes: Uint8Array, mime: string) => Promise<string>, source = 'manual'): Promise<BatchOutcome | { error: string }> {
    const enq = await this.enqueue(r, saveBytes, source);
    if (!enq.ok) return { error: enq.error };
    try {
      const { job, result } = await this.#queue.waitFor(enq.job.id);
      if (job.status === 'cancelled') return { items: [], spentMicro: job.spentMicro, cancelled: true };
      if (!result || !result.ok) return { error: result?.error ?? job.error ?? 'The batch failed.' };
      if (result.outcome) return result.outcome;
      return { items: [], spentMicro: result.spentMicro, cancelled: result.cancelled };
    } finally {
      this.#savers.delete(enq.job.id);
    }
  }

  /**
   * Run one batch right now (the queue worker's primitive; callers should use run()/enqueue()
   * so batches wait FIFO instead of colliding). `saveBytes` stores a video the provider returned
   * inline (not as a URL) and gives back its path relative to the batch folder. When `jobId` is
   * given, each finished item's cost is settled into the spend ledger as it completes.
   */
  async runBatch(r: BatchRequest, saveBytes?: (index: number, bytes: Uint8Array, mime: string) => Promise<string>, opts?: { jobId?: string; signal?: AbortSignal }): Promise<BatchOutcome | { error: string }> {
    const bad = validateBatch(r);
    if (bad) return { error: bad };
    const resolved = await this.#resolveFirstFrame(r);
    if ('error' in resolved) return { error: resolved.error };
    const bad2 = await this.#durationProblem(resolved.req);
    if (bad2) return { error: bad2 };
    const registry = await this.#registry();
    const budget = new Budget(usd(r.budgetUsd));
    const queue = new JobQueue({ registry, budget, strategy: r.strategy, ...(resolved.req.provider ? { provider: resolved.req.provider } : {}), concurrency: 3, retry: { baseMs: this.#o.retryBaseMs ?? 1000 } });
    if (this.#o.onEvent) queue.on(this.#o.onEvent);
    if (opts?.jobId) {
      const jobId = opts.jobId;
      queue.on((e) => {
        // The service clock (injected `now` in tests, real time in production) stamps the
        // entry: a bare Date.now() here landed spend on the real UTC day while the
        // ledger's day/month windows used the injected clock, so a batch run just
        // after midnight UTC vanished from spentToday (failed step-4/6 tests 5/12).
        if (e.type === 'done') this.#ledger.commit(jobId, e.cost, (this.#o.now ?? Date.now)(), e.provider);
      });
    }
    const signal = opts?.signal ?? new AbortController().signal;
    try {
      // Text expansion ("Enhance Prompt") runs through the strategy's text provider
      // (openai-compat-text); the system prompt just differs by output kind. No new key is needed:
      // the same text provider the user configured for video expansion serves image batches too.
      // With no text provider at all, expansion is skipped and the original idea runs (see pipeline).
      const { items } = await runBatch(queue, { ...this.#spec(resolved.req), system: r.mode === 'image' ? 'Viết một mô tả ảnh chi tiết, cụ thể, bằng một đoạn văn.' : 'Viết một mô tả cảnh quay ngắn, cụ thể, bằng một đoạn văn.' }, signal);
      return {
        spentMicro: budget.spent,
        cancelled: false,
        items: await Promise.all(items.map(async (i, n): Promise<ItemOutcome> => {
          if (!i.ok) return { idea: i.idea, ok: false, error: i.error };
          const media = i.video.output.media;
          // The failed attempts are recorded on the outcome (empty when the first attempt succeeded),
          // so batch.json shows a fallback instead of only the final provider.
          const base: ItemOutcome = { idea: i.idea, ok: true, provider: i.video.provider, costMicro: i.video.cost, prompt: i.prompt, attempts: i.video.failedAttempts.map((a) => ({ provider: a.provider, error: a.error })), ...(media?.url ? { mediaUrl: media.url } : {}), ...(i.image?.output.media?.url ? { stillUrl: i.image.output.media.url } : {}),
            // The music leg (step 9): a hosted track URL rides along; a track that
            // arrived inline as bytes has no saver here, so it is recorded as an
            // audio failure instead of silently dropping the track (fal returns a URL).
            ...(i.audio?.output.media?.url ? { audioUrl: i.audio.output.media.url, audioCostMicro: i.audio.cost } : {}),
            ...(i.audio?.output.media && !i.audio.output.media.url ? { audioError: 'The provider returned the music inline, but there is nowhere to save it (this mode only saves music from a URL).' } : {}),
            ...(i.audioError ? { audioError: i.audioError } : {}) };
          if (media?.bytes && !media.url) {
            if (!saveBytes) return { ...base, downloadError: 'The provider returned the video inline, but there is nowhere to save it (this mode does not save files).' };
            try { return { ...base, file: await saveBytes(n, media.bytes, media.mime) }; } catch (e) { return { ...base, downloadError: (e as Error).message }; }
          }
          return base;
        })),
      };
    } catch (err) {
      if (signal.aborted) return { items: [], spentMicro: budget.spent, cancelled: true };
      return { error: (err as Error).message };
    }
  }
  /** Cancel every batch currently running (queued batches keep waiting). */
  async cancel(): Promise<void> {
    await this.#ensureStarted();
    await this.#queue.cancelAllRunning();
  }
}
