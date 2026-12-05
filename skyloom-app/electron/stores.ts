import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { LedgerStore } from 'skyloom-core';
import { emptyLedgerData } from 'skyloom-core';
import type { ConfigStore, KeyStore } from '../src/service.ts';
import type { QueueStore } from '../src/batchQueue.ts';
import { JOB_ID_RE } from '../src/batchQueue.ts';
import type { PendingStore } from '../src/pendingStore.ts';
import { PENDING_ID_RE } from '../src/pendingStore.ts';
import type { ScheduleStore } from '../src/scheduleStore.ts';
import { isSchedule } from '../src/scheduleStore.ts';
import type { LibraryStore } from '../src/libraryStore.ts';
import { cleanAnnotations } from '../src/libraryStore.ts';
import type { PendingBatch, ProviderConfig, QueueJob, Schedule } from '../src/shared/api.ts';

/** Minimal slice of Electron's safeStorage so the stores can be tested without Electron. */
export interface Cipher {
  /** False when the OS gives no real protection (e.g. Linux without a keyring uses a fixed key). */
  available(): boolean;
  encrypt(plain: string): Buffer;
  decrypt(data: Buffer): string;
}

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try { return JSON.parse(await readFile(file, 'utf8')) as T; } catch { return fallback; }
}
/** Write-then-rename so a crash never leaves a half-written file. The temp name is unique per call: two concurrent saves (e.g. four webhook tokens generated at once) used to share one `<file>.tmp` and one rename failed with ENOENT. */
async function writeJson(file: string, data: unknown, mode?: number): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2), { ...(mode ? { mode } : {}) });
  await rename(tmp, file);
}

export const jsonConfigStore = (dir: string): ConfigStore => {
  const file = join(dir, 'providers.json');
  return { load: () => readJson<ProviderConfig[]>(file, []), save: (l) => writeJson(file, l) };
};

/**
 * Durable batch queue (step 4): `<dataDir>/queue.json`. Jobs are user-editable files, so
 * only well-formed jobs are kept; a broken file starts empty rather than failing startup.
 */
export const jsonQueueStore = (dataDir: string): QueueStore => {
  const file = join(dataDir, 'queue.json');
  return {
    load: async () => {
      const raw = await readJson<unknown>(file, []);
      if (!Array.isArray(raw)) return [];
      return raw.filter((j): j is QueueJob =>
        !!j && typeof j === 'object' && typeof (j as QueueJob).id === 'string' && JOB_ID_RE.test((j as QueueJob).id)
        && ['queued', 'running', 'done', 'failed', 'cancelled'].includes((j as QueueJob).status)
        && !!(j as QueueJob).request && typeof (j as QueueJob).request === 'object'
        && Array.isArray(((j as QueueJob).request as { ideas?: unknown }).ideas)
        && Number.isFinite((j as QueueJob).estimateMicro));
    },
    save: (jobs) => writeJson(file, jobs),
  };
};

/**
 * Pending batches (step 6): `<dataDir>/pending.json`. Quoted but unapproved batches
 * created by webhook triggers; only well-formed entries are kept, a broken file
 * starts empty rather than failing startup.
 */
export const jsonPendingStore = (dataDir: string): PendingStore => {
  const file = join(dataDir, 'pending.json');
  return {
    load: async () => {
      const raw = await readJson<unknown>(file, []);
      if (!Array.isArray(raw)) return [];
      return raw.filter((p): p is PendingBatch =>
        !!p && typeof p === 'object' && typeof (p as PendingBatch).id === 'string' && PENDING_ID_RE.test((p as PendingBatch).id)
        && typeof (p as PendingBatch).recipeId === 'string' && typeof (p as PendingBatch).recipeName === 'string'
        && !!(p as PendingBatch).request && typeof (p as PendingBatch).request === 'object'
        && Array.isArray(((p as PendingBatch).request as { ideas?: unknown }).ideas)
        && !!(p as PendingBatch).estimate && typeof (p as PendingBatch).estimate === 'object'
        && ((p as PendingBatch).estimate as { ok?: unknown }).ok === true
        && Number.isFinite((p as PendingBatch).createdAt) && ((p as PendingBatch).source === 'webhook' || (p as PendingBatch).source === 'schedule')
        && ((p as PendingBatch).scheduleId === undefined || typeof (p as PendingBatch).scheduleId === 'string'));
    },
    save: (items) => writeJson(file, items),
  };
};

/**
 * Schedules (step 7): `<dataDir>/schedules.json`. Only well-formed entries are
 * kept; a broken file starts empty rather than failing startup. Same
 * write-then-rename as the other stores.
 */
export const jsonScheduleStore = (dataDir: string): ScheduleStore => {
  const file = join(dataDir, 'schedules.json');
  return {
    load: async () => {
      const raw = await readJson<unknown>(file, []);
      if (!Array.isArray(raw)) return [];
      return raw.filter(isSchedule);
    },
    save: (items: Schedule[]) => writeJson(file, items),
  };
};

/**
 * Library annotations (step 8): `<dataDir>/library.json`, keyed by `<runId>/<file>`.
 * Only well-formed entries are kept; a broken file starts empty rather than failing startup. Same
 * write-then-rename as the other stores.
 */
export const jsonLibraryStore = (dataDir: string): LibraryStore => {
  const file = join(dataDir, 'library.json');
  return {
    load: async () => cleanAnnotations(await readJson<unknown>(file, {})),
    save: (items) => writeJson(file, items),
  };
};

/** Persistent spend ledger (step 4): `<dataDir>/spend.json`, settled entries only. */
export const jsonLedgerStore = (dataDir: string): LedgerStore => {
  const file = join(dataDir, 'spend.json');
  return {
    load: async () => {
      const raw = await readJson<unknown>(file, emptyLedgerData());
      const list = (raw && typeof raw === 'object' && Array.isArray((raw as { entries?: unknown }).entries))
        ? (raw as { entries: unknown[] }).entries : [];
      const entries = list.filter((e): e is Record<string, unknown> => {
        if (!e || typeof e !== 'object') return false;
        const r = e as Record<string, unknown>;
        return Number.isFinite(r.at) && Number.isFinite(r.amount) && (r.amount as number) >= 0;
      })
        .map((e) => {
          const out: { at: number; amount: number; batchId?: string; label?: string } = { at: e.at as number, amount: e.amount as number };
          if (typeof e.batchId === 'string') out.batchId = e.batchId;
          if (typeof e.label === 'string') out.label = e.label;
          return out;
        });
      return { version: 1, entries };
    },
    save: (data) => writeJson(file, data),
  };
};

/**
 * API keys are encrypted with the OS keychain-backed cipher and stored base64 in keys.json (0600).
 * If real encryption is unavailable we refuse to store a key rather than fall back to plaintext.
 */
export const encryptedKeyStore = (dir: string, cipher: Cipher): KeyStore => {
  const file = join(dir, 'keys.json');
  const load = () => readJson<Record<string, string>>(file, {});
  return {
    async get(id) {
      const blob = (await load())[id];
      if (!blob || !cipher.available()) return undefined;
      try { return cipher.decrypt(Buffer.from(blob, 'base64')); } catch { return undefined; }
    },
    async set(id, key) {
      if (!cipher.available()) throw new Error('Hệ điều hành chưa có kho khoá an toàn nên Skyloom không lưu khoá API. Hãy cài/bật keyring (ví dụ gnome-keyring hoặc kwallet).');
      const all = await load();
      all[id] = cipher.encrypt(key).toString('base64');
      await writeJson(file, all, 0o600);
    },
    async delete(id) {
      const all = await load();
      delete all[id];
      await writeJson(file, all, 0o600);
    },
  };
};
