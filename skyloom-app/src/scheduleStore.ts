import type { Schedule } from '../src/shared/api.ts';

/** Schedule ids are `s-<run-id shape>-<4 hex>`: unique per routine, and safe to use as a key (never a path). */
export const SCHEDULE_ID_RE = /^s-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{4}$/;
export const newScheduleId = (now = new Date()): string =>
  `s-${now.toISOString().replace(/[:.]/g, '-')}-${Math.floor(Math.random() * 0xffff).toString(16).padStart(4, '0')}`;

/** Persistence for schedules (step 7): JSON, written atomically (see electron/stores.ts). */
export interface ScheduleStore {
  load(): Promise<Schedule[]>;
  save(items: Schedule[]): Promise<void>;
}
export const memoryScheduleStore = (): ScheduleStore & { items: Schedule[] } => {
  let items: Schedule[] = [];
  return {
    get items() { return items; },
    load: async () => items,
    save: async (l) => { items = l; },
  };
};

/** A stored schedule is well-formed only if every field the service relies on is present and typed. */
export function isSchedule(value: unknown): value is Schedule {
  if (!value || typeof value !== 'object') return false;
  const s = value as Record<string, unknown>;
  return typeof s.id === 'string' && SCHEDULE_ID_RE.test(s.id)
    && typeof s.name === 'string' && !!s.name.trim()
    && typeof s.recipeId === 'string' && !!s.recipeId
    && typeof s.recipeName === 'string'
    && !!s.body && typeof s.body === 'object' && !Array.isArray(s.body)
    && typeof s.cron === 'string' && !!s.cron.trim()
    && typeof s.enabled === 'boolean' && typeof s.autoRun === 'boolean'
    && Number.isFinite(s.createdAt)
    && (s.nextRunAt === null || Number.isFinite(s.nextRunAt))
    && (s.lastRunAt === undefined || Number.isFinite(s.lastRunAt))
    && (s.lastRunMinute === undefined || Number.isInteger(s.lastRunMinute))
    && (s.lastResult === undefined || s.lastResult === 'pending' || s.lastResult === 'queued' || s.lastResult === 'failed')
    && (s.lastError === undefined || typeof s.lastError === 'string')
    && (s.lastPendingId === undefined || typeof s.lastPendingId === 'string')
    && (s.lastJobId === undefined || typeof s.lastJobId === 'string');
}
