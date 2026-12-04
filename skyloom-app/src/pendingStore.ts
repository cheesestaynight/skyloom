import type { PendingBatch } from './shared/api.ts';

/** Pending ids are `p-<run-id shape>-<4 hex>`: unique per trigger, and safe to use as a key (never a path). */
export const PENDING_ID_RE = /^p-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{4}$/;
export const newPendingId = (now = new Date()): string =>
  `p-${now.toISOString().replace(/[:.]/g, '-')}-${Math.floor(Math.random() * 0xffff).toString(16).padStart(4, '0')}`;

/** Persistence for the pending (quoted, unapproved) batches: JSON, written atomically (see electron/stores.ts). */
export interface PendingStore {
  load(): Promise<PendingBatch[]>;
  save(items: PendingBatch[]): Promise<void>;
}
export const memoryPendingStore = (): PendingStore & { items: PendingBatch[] } => {
  let items: PendingBatch[] = [];
  return {
    get items() { return items; },
    load: async () => items,
    save: async (l) => { items = l; },
  };
};
