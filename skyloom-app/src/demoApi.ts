import type { QueueEvent } from 'skyloom-core';
import type { ConfigStore, KeyStore } from './service.ts';
import { SkyloomService } from './service.ts';
import type { HistoryEntry, LibraryAssetPatch, ProviderConfig, Schedule, ScheduleInput, ScheduleUpdate, SkyloomApi } from './shared/api.ts';

/** Run-shaped id, same shape as the real runToFolder id (ISO timestamp with ':' and '.' replaced by '-'). */
const newDemoRunId = (): string => new Date().toISOString().replace(/[:.]/g, '-');

/** In-browser stand-in used when there is no Electron bridge: memory-only, mock providers, no network. */
export function createDemoApi(): SkyloomApi {
  const listeners = new Set<(e: QueueEvent) => void>();
  let configs: ProviderConfig[] = [];
  const keys = new Map<string, string>();
  const history: HistoryEntry[] = [];
  const config: ConfigStore = { load: async () => configs, save: async (l) => { configs = l; } };
  const keyStore: KeyStore = { get: async (id) => keys.get(id), set: async (id, k) => { keys.set(id, k); }, delete: async (id) => { keys.delete(id); } };
  const svc = new SkyloomService({ keys: keyStore, config, demo: true, retryBaseMs: 300, onEvent: (e) => listeners.forEach((l) => l(e)), historyReader: async () => history });
  return {
    info: async () => ({ mode: 'demo', secureKeys: false, note: 'Chế độ chạy thử trong trình duyệt: dùng nhà cung cấp giả, không gửi gì ra ngoài, không lưu khoá.' }),
    listProviders: () => svc.listProviders(),
    saveProvider: (p) => svc.saveProvider(p),
    removeProvider: (id) => svc.removeProvider(id),
    estimate: (r) => svc.estimate(r),
    draftBatch: (r) => svc.draftBatch(r),
    run: async (r) => {
      const out = await svc.run(r);
      if (!('error' in out)) {
        // Demo saves no bytes, but the Library still needs an asset per finished
        // item: give each one a synthetic file name (videos/NNN.mp4 or
        // images/NNN.png). It is only an identifier — there is no preview or
        // share link in demo, and "first frame" reports that plainly.
        const subdir = r.mode === 'image' ? 'images' : 'videos';
        const ext = r.mode === 'image' ? 'png' : 'mp4';
        const items = out.items.map((i, n) => ({ idea: i.idea, ok: i.ok, ...(i.provider ? { provider: i.provider } : {}), ...(i.costMicro !== undefined ? { costMicro: i.costMicro } : {}), ...(i.error ? { error: i.error } : {}), ...(i.prompt ? { prompt: i.prompt } : {}), ...(i.audioUrl ? { audioUrl: i.audioUrl } : {}), ...(i.audioCostMicro !== undefined ? { audioCostMicro: i.audioCostMicro } : {}), ...(i.audioError ? { audioError: i.audioError } : {}), ...(i.ok ? { file: `${subdir}/${String(n + 1).padStart(3, '0')}.${ext}` } : {}) }));
        const id = newDemoRunId();
        const now = new Date().toISOString();
        history.unshift({ id, createdAt: now, count: items.length, okCount: items.filter((i) => i.ok).length, spentMicro: out.spentMicro, cancelled: out.cancelled, source: 'manual', items });
      }
      return out;
    },
    enqueue: (r) => svc.enqueue(r),
    listQueue: () => svc.listQueue(),
    listWebhooks: () => svc.listWebhooks(),
    rotateWebhookToken: (recipeId) => svc.rotateWebhookToken(recipeId),
    listPending: () => svc.listPending(),
    approvePending: (id) => svc.approvePending(id),
    rejectPending: (id) => svc.rejectPending(id),
    listSchedules: () => svc.listSchedules(),
    createSchedule: (input: ScheduleInput) => svc.createSchedule(input),
    updateSchedule: (id: string, update: ScheduleUpdate) => svc.updateSchedule(id, update),
    deleteSchedule: (id: string) => svc.deleteSchedule(id),
    runScheduleNow: (id: string) => svc.runScheduleNow(id),
    cancelJob: (id) => svc.cancelJob(id),
    spend: () => svc.spend(),
    listHistory: async () => history,
    listLibrary: (q) => svc.listLibrary(q),
    updateLibraryAsset: (runId: string, file: string, patch: LibraryAssetPatch) => svc.updateLibraryAsset(runId, file, patch),
    // Demo saves no bytes, so there is nothing to share: the web server's public /share route is the only place a link resolves.
    shareLibraryAsset: async () => ({ ok: false as const, error: 'Chia sẻ liên kết chỉ dùng được ở chế độ web.' }),
    openHistory: async () => {},
    cancel: () => svc.cancel(),
    onEvent: (cb) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
  };
}
