import type { QueueEvent } from 'skyloom-core';
import type { AppInfo, ApprovePendingResult, BatchOutcome, CreateScheduleResult, DeleteScheduleResult, DraftRequest, DraftResult, EnqueueResult, EstimateResult, HistoryEntry, LibraryAsset, LibraryAssetPatch, LibraryQuery, PendingBatch, ProviderConfig, QueueJob, RecipeInfo, RejectPendingResult, RotateTokenResult, RunScheduleResult, Schedule, ScheduleInput, ScheduleUpdate, ShareLibraryAssetResult, SkyloomApi, SpendStatus, UpdateLibraryAssetResult, UpdateScheduleResult } from './shared/api.ts';

/** The page talks to the Skyloom web server instead of Electron. The session cookie is HttpOnly, so this code never sees it. */
export function createWebApi(): SkyloomApi {
  const post = async <T>(path: string, body: unknown): Promise<T> => {
    const res = await fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-requested-with': 'skyloom' }, body: JSON.stringify(body) });
    if (res.status === 401) { location.replace('/login'); return new Promise<T>(() => {}); }
    return (await res.json()) as T;
  };
  const get = <T>(path: string): Promise<T> => fetch(path, { credentials: 'same-origin' }).then(async (res) => {
    if (res.status === 401) { location.replace('/login'); return new Promise<T>(() => {}); }
    return (await res.json()) as T;
  });
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  return {
    info: () => get<AppInfo>('/api/info'),
    listProviders: () => get<ProviderConfig[]>('/api/providers'),
    saveProvider: (p) => post('/api/providers/save', p),
    removeProvider: async (id) => { await post('/api/providers/remove', { id }); },
    estimate: (r) => post<EstimateResult>('/api/estimate', r),
    draftBatch: (r: DraftRequest) => post<DraftResult>('/api/draft', r),
    async run(r) {
      const started = await fetch('/api/run', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-requested-with': 'skyloom' }, body: JSON.stringify(r) });
      if (started.status === 401) { location.replace('/login'); return new Promise<never>(() => {}); }
      const body = (await started.json()) as { job?: { id?: string }; error?: string };
      if (!started.ok) return { error: body.error ?? 'Could not start the batch.' };
      const jobId = body.job?.id;
      if (!jobId) return { error: 'Could not start the batch.' };
      // The batch runs on the server, possibly behind earlier batches — wait by polling the queue.
      for (;;) {
        await sleep(1500);
        const jobs = await get<QueueJob[]>('/api/queue');
        const job = jobs.find((j) => j.id === jobId);
        if (!job) return { error: 'The batch is no longer on the server (the server may have restarted).' };
        if (job.status === 'failed') return { error: job.error ?? 'The batch failed.' };
        if (job.status === 'cancelled') return { items: [], spentMicro: job.spentMicro, cancelled: true };
        if (job.status === 'done') {
          // Prefer the live outcome (full item detail); fall back to the History entry.
          const cur = await get<{ state: string; outcome?: BatchOutcome }>('/api/run/current');
          if (cur.state === 'done' && cur.outcome && cur.outcome.outputDir === job.outputDir) return cur.outcome;
          if (!job.outputDir) return { items: [], spentMicro: job.spentMicro, cancelled: false };
          const hist = await get<HistoryEntry[]>('/api/history');
          const entry = hist.find((h) => h.id === job.outputDir);
          if (!entry) return { items: [], spentMicro: job.spentMicro, cancelled: false };
          return {
            items: entry.items.map((i) => ({ idea: i.idea, ok: i.ok, ...(i.provider ? { provider: i.provider } : {}), ...(i.costMicro !== undefined ? { costMicro: i.costMicro } : {}), ...(i.error ? { error: i.error } : {}), ...(i.file ? { file: i.file } : {}) })),
            spentMicro: entry.spentMicro, cancelled: entry.cancelled, outputDir: entry.id,
          };
        }
      }
    },
    enqueue: (r) => post<EnqueueResult>('/api/run', r),
    listQueue: () => get<QueueJob[]>('/api/queue'),
    listWebhooks: () => get<RecipeInfo[]>('/api/webhooks'),
    rotateWebhookToken: (recipeId) => post<RotateTokenResult>(`/api/webhooks/${encodeURIComponent(recipeId)}/rotate`, {}),
    listPending: () => get<PendingBatch[]>('/api/pending'),
    approvePending: (id) => post<ApprovePendingResult>(`/api/pending/${encodeURIComponent(id)}/approve`, {}),
    rejectPending: (id) => post<RejectPendingResult>(`/api/pending/${encodeURIComponent(id)}/reject`, {}),
    listSchedules: () => get<Schedule[]>('/api/schedules'),
    createSchedule: (input: ScheduleInput) => post<CreateScheduleResult>('/api/schedules', input),
    updateSchedule: (id: string, update: ScheduleUpdate) => post<UpdateScheduleResult>(`/api/schedules/${encodeURIComponent(id)}/update`, update),
    deleteSchedule: (id: string) => post<DeleteScheduleResult>(`/api/schedules/${encodeURIComponent(id)}/delete`, {}),
    runScheduleNow: (id: string) => post<RunScheduleResult>(`/api/schedules/${encodeURIComponent(id)}/run-now`, {}),
    cancelJob: (id) => post<{ ok: true } | { ok: false; error: string }>('/api/queue/cancel', { id }),
    spend: () => get<SpendStatus>('/api/spend'),
    cancel: async () => { await post('/api/cancel', {}); },
    listHistory: () => get<HistoryEntry[]>('/api/history'),
    listLibrary: async (query?: LibraryQuery) => {
      const qs = new URLSearchParams();
      if (query?.text) qs.set('text', query.text);
      if (query?.folder) qs.set('folder', query.folder);
      if (query?.tag) qs.set('tag', query.tag);
      if (query?.kind) qs.set('kind', query.kind);
      if (query?.provider) qs.set('provider', query.provider);
      if (query?.source) qs.set('source', query.source);
      const q = qs.toString();
      // The server returns share paths; make them full links the owner can copy.
      const assets = await get<LibraryAsset[]>(`/api/library${q ? `?${q}` : ''}`);
      return assets.map((a) => (a.shareUrl ? { ...a, shareUrl: new URL(a.shareUrl, location.origin).href } : a));
    },
    updateLibraryAsset: async (runId: string, file: string, patch: LibraryAssetPatch) => {
      const r = await post<UpdateLibraryAssetResult>('/api/library/asset', { runId, file, patch });
      if (!r.ok || !r.asset.shareUrl) return r;
      return { ok: true, asset: { ...r.asset, shareUrl: new URL(r.asset.shareUrl, location.origin).href } };
    },
    shareLibraryAsset: async (runId: string, file: string) => {
      const r = await post<ShareLibraryAssetResult>('/api/library/share', { runId, file });
      return r.ok ? { ok: true, shareUrl: new URL(r.shareUrl, location.origin).href } : r;
    },
    openHistory: async () => {},
    logout: async () => { await fetch('/api/logout', { method: 'POST', credentials: 'same-origin', headers: { 'x-requested-with': 'skyloom' } }); location.replace('/login'); },
    mediaUrl: (runId, file) => `/media/${encodeURIComponent(runId)}/${file.split('/').map(encodeURIComponent).join('/')}`,
    onEvent(cb) {
      const es = new EventSource('/api/events');
      es.onmessage = (m) => { try { cb(JSON.parse(m.data) as QueueEvent); } catch { /* ignore malformed */ } };
      return () => es.close();
    },
  };
}
