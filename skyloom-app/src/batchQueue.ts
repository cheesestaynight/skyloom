import { BudgetExceededError } from 'skyloom-core';
import type { SpendLedger } from 'skyloom-core';
import type { BatchOutcome, BatchRequest, QueueJob, QueueJobStatus } from './shared/api.ts';

/** Job ids are `q-<run-id shape>-<4 hex>`: unique per enqueue, and safe to use as a key (never a path). */
export const JOB_ID_RE = /^q-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{4}$/;
export const newJobId = (now = new Date()): string =>
  `q-${now.toISOString().replace(/[:.]/g, '-')}-${Math.floor(Math.random() * 0xffff).toString(16).padStart(4, '0')}`;

/** Persistence for the queue: JSON, written atomically (see electron/stores.ts). */
export interface QueueStore {
  load(): Promise<QueueJob[]>;
  save(jobs: QueueJob[]): Promise<void>;
}
export const memoryQueueStore = (): QueueStore & { jobs: QueueJob[] } => {
  let jobs: QueueJob[] = [];
  return {
    get jobs() { return jobs; },
    load: async () => jobs,
    save: async (l) => { jobs = l; },
  };
};

export type RunnerResult =
  | { ok: true; spentMicro: number; cancelled: boolean; outputDir?: string; outcome?: BatchOutcome }
  | { ok: false; error: string };
export type BatchRunner = (job: QueueJob, signal: AbortSignal) => Promise<RunnerResult>;
export interface JobCompletion { job: QueueJob; result: RunnerResult | undefined }

export interface DurableBatchQueueOptions {
  store: QueueStore;
  ledger: SpendLedger;
  runner: BatchRunner;
  /** Batches running at once. Default 1: the caps are per-day/per-month, and one batch at a time keeps the dequeue check exact. */
  maxConcurrentBatches?: number;
  now?: () => number;
  onChange?: (jobs: QueueJob[]) => void;
}

const STATUSES: QueueJobStatus[] = ['queued', 'running', 'done', 'failed', 'cancelled'];

/** Terminal jobs are kept for a week after they end, then dropped on the next start: the queue is the live work list, not the archive (finished runs live in the Library). This also bounds queue.json — a first-frame batch used to persist its ~2 MB inline image here. */
export const TERMINAL_JOB_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Durable FIFO batch queue (step 4, replaces the 409). Approved batches wait instead of
 * failing when a batch is already running. Jobs persist in the store, so a server restart
 * keeps queued batches and marks interrupted running ones failed (never silently re-runs
 * them — that would double-spend). Caps are checked at DEQUEUE time as well as approval
 * time: a batch approved yesterday must not blow today's $10 cap.
 */
export class DurableBatchQueue {
  #o: Required<Omit<DurableBatchQueueOptions, 'onChange'>> & { onChange?: (jobs: QueueJob[]) => void };
  #jobs: QueueJob[] = [];
  #running = new Map<string, { ac: AbortController }>();
  #waiters = new Map<string, Set<(c: JobCompletion) => void>>();
  #lastResults = new Map<string, RunnerResult>();
  #started = false;
  #pumping = false;

  constructor(o: DurableBatchQueueOptions) {
    this.#o = {
      store: o.store, ledger: o.ledger, runner: o.runner,
      maxConcurrentBatches: o.maxConcurrentBatches ?? 1,
      now: o.now ?? Date.now,
      ...(o.onChange ? { onChange: o.onChange } : {}),
    };
  }

  /** Load persisted jobs, mark interrupted running ones failed, and start the worker. Idempotent. */
  async start(): Promise<void> {
    if (this.#started) return;
    this.#started = true;
    const raw = await this.#o.store.load().catch(() => [] as QueueJob[]);
    const now = this.#o.now();
    this.#jobs = (Array.isArray(raw) ? raw : []).filter((j): j is QueueJob =>
      !!j && typeof j === 'object' && typeof j.id === 'string' && JOB_ID_RE.test(j.id) && STATUSES.includes(j.status)
      && !!j.request && typeof j.request === 'object' && Array.isArray((j.request as { ideas?: unknown }).ideas)
      && Number.isFinite(j.estimateMicro) && (j.estimateMicro as number) >= 0);
    let changed = false;
    for (const j of this.#jobs) {
      if (j.status === 'running') {
        // The batch was cut off mid-run: some items may already be saved in History. Fail it
        // explicitly instead of re-running it — a re-run would charge the finished items twice.
        j.status = 'failed';
        j.error = 'The batch was interrupted when the server restarted. Check the Library for items that finished.';
        j.finishedAt = now;
        changed = true;
      }
    }
    const cutoff = now - TERMINAL_JOB_RETENTION_MS;
    const kept = this.#jobs.filter((j) => (j.status !== 'done' && j.status !== 'failed' && j.status !== 'cancelled') || (j.finishedAt ?? j.createdAt) > cutoff);
    if (kept.length !== this.#jobs.length) { this.#jobs = kept; changed = true; }
    if (changed) await this.#save();
    this.#pump();
  }

  jobs(): QueueJob[] {
    return this.#jobs.map((j) => ({ ...j, request: j.request }));
  }

  async enqueue(request: BatchRequest, estimateMicro: number, id: string = newJobId(), source?: string): Promise<{ job: QueueJob; position: number }> {
    const now = this.#o.now();
    const job: QueueJob = { id, createdAt: now, status: 'queued', request, estimateMicro, spentMicro: 0, ...(source ? { source } : {}) };
    this.#jobs.push(job);
    await this.#save();
    this.#notify(job);
    this.#pump();
    const active = this.#jobs.filter((j) => j.status === 'queued' || j.status === 'running');
    return { job: { ...job }, position: active.indexOf(job) + 1 };
  }

  async cancel(id: string): Promise<{ ok: true } | { ok: false; error: string }> {
    if (!JOB_ID_RE.test(id)) return { ok: false, error: 'Batch not found.' };
    const job = this.#jobs.find((j) => j.id === id);
    if (!job) return { ok: false, error: 'Batch not found.' };
    if (job.status === 'queued') {
      job.status = 'cancelled';
      job.finishedAt = this.#o.now();
      await this.#save();
      this.#notify(job);
      return { ok: true };
    }
    if (job.status === 'running') {
      this.#running.get(id)?.ac.abort(new Error('cancelled'));
      return { ok: true };
    }
    return { ok: false, error: 'This batch has already finished.' };
  }

  /** Abort every running batch (the old single-batch Cancel button). */
  async cancelAllRunning(): Promise<void> {
    for (const { ac } of this.#running.values()) ac.abort(new Error('cancelled'));
  }

  /** Resolve when the job reaches a terminal state (done/failed/cancelled). */
  waitFor(id: string): Promise<JobCompletion> {
    const job = this.#jobs.find((j) => j.id === id);
    if (!job) return Promise.resolve({ job: { id, createdAt: 0, status: 'failed', request: { ideas: [], durationSec: 0, aspect: '9:16', resolution: '720p', expandWithText: false, budgetUsd: 0, strategy: 'cheapest' }, estimateMicro: 0, spentMicro: 0, error: 'Batch not found.' }, result: { ok: false, error: 'Batch not found.' } });
    if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') {
      return Promise.resolve({ job: { ...job }, result: this.#lastResults.get(id) });
    }
    return new Promise<JobCompletion>((resolve) => {
      let set = this.#waiters.get(id);
      if (!set) { set = new Set(); this.#waiters.set(id, set); }
      set.add(resolve);
    });
  }

  #notify(job: QueueJob): void {
    if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') {
      const set = this.#waiters.get(job.id);
      if (set) {
        this.#waiters.delete(job.id);
        const completion: JobCompletion = { job: { ...job }, result: this.#lastResults.get(job.id) };
        for (const resolve of set) resolve(completion);
      }
    }
    this.#o.onChange?.(this.jobs());
  }

  async #save(): Promise<void> {
    await this.#o.store.save(this.#jobs);
  }

  #pump(): void {
    if (this.#pumping) return;
    this.#pumping = true;
    void this.#pumpLoop().finally(() => { this.#pumping = false; });
  }

  async #pumpLoop(): Promise<void> {
    for (;;) {
      if (this.#running.size >= this.#o.maxConcurrentBatches) return;
      const job = this.#jobs.find((j) => j.status === 'queued');
      if (!job) return;
      // Dequeue-time cap check (synchronous reserve, so two batches starting in the same
      // tick cannot both pass): a batch approved yesterday must not blow today's cap.
      // An over-cap job fails here with the cap error and the queue moves on to the next —
      // it never blocks the queue behind a batch that cannot run today.
      try {
        this.#o.ledger.reserve(job.id, job.estimateMicro, this.#o.now());
      } catch (e) {
        job.status = 'failed';
        job.error = e instanceof BudgetExceededError ? e.message : (e as Error).message;
        job.finishedAt = this.#o.now();
        await this.#save();
        this.#notify(job);
        continue;
      }
      void this.#runJob(job);
    }
  }

  async #runJob(job: QueueJob): Promise<void> {
    const ac = new AbortController();
    this.#running.set(job.id, { ac });
    job.status = 'running';
    job.startedAt = this.#o.now();
    await this.#save();
    try {
      const result = await this.#o.runner(job, ac.signal);
      this.#lastResults.set(job.id, result);
      if (result.ok) {
        job.status = result.cancelled ? 'cancelled' : 'done';
        job.spentMicro = result.spentMicro;
        job.finishedAt = this.#o.now();
        if (result.outputDir) job.outputDir = result.outputDir;
      } else {
        job.status = 'failed';
        job.error = result.error;
        job.finishedAt = this.#o.now();
      }
    } catch (e) {
      if (ac.signal.aborted) {
        job.status = 'cancelled';
        job.error = undefined;
      } else {
        job.status = 'failed';
        job.error = (e as Error).message;
      }
      job.finishedAt = this.#o.now();
      this.#lastResults.set(job.id, { ok: false, error: job.error ?? 'The batch failed with an unexpected error.' });
    } finally {
      this.#o.ledger.release(job.id);
      await this.#o.ledger.flush().catch(() => { /* ledger persistence must never fail a batch */ });
      this.#running.delete(job.id);
      await this.#save();
      this.#notify(job);
      this.#pump();
    }
  }
}
