import { ASSET_FILE_RE, RUN_ID_RE } from './shared/api.ts';
import { normalizeFolder, normalizeTags } from './library.ts';

/** One asset's Library enrichment (step 8), keyed by `<runId>/<file>` in library.json. */
export interface LibraryAnnotation {
  tags: string[];
  folder?: string;
  /** Per-asset share token (128-bit random hex): whoever holds the /share link can view this one asset, nothing else. */
  shareToken?: string;
}

/** Persistence for Library annotations: JSON, written atomically (see electron/stores.ts). */
export interface LibraryStore {
  load(): Promise<Record<string, LibraryAnnotation>>;
  save(items: Record<string, LibraryAnnotation>): Promise<void>;
}
export const memoryLibraryStore = (): LibraryStore & { items: Record<string, LibraryAnnotation> } => {
  let items: Record<string, LibraryAnnotation> = {};
  return {
    get items() { return items; },
    load: async () => items,
    save: async (l) => { items = l; },
  };
};

/** A stored annotation is well-formed only if its key is a real asset reference and its fields are typed. */
export function isLibraryAnnotation(key: unknown, value: unknown): value is LibraryAnnotation {
  if (typeof key !== 'string') return false;
  const [runId, ...rest] = key.split('/');
  const file = rest.join('/');
  if (!runId || !RUN_ID_RE.test(runId) || !ASSET_FILE_RE.test(file)) return false;
  if (!value || typeof value !== 'object') return false;
  const a = value as Record<string, unknown>;
  return Array.isArray(a.tags) && a.tags.every((t) => typeof t === 'string')
    && (a.folder === undefined || typeof a.folder === 'string')
    && (a.shareToken === undefined || (typeof a.shareToken === 'string' && /^[0-9a-f]{32}$/.test(a.shareToken)));
}

/** Keep only well-formed annotations from a loaded file, normalising tags/folders; a broken file starts empty rather than failing startup (same rule as the queue). */
export function cleanAnnotations(raw: unknown): Record<string, LibraryAnnotation> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, LibraryAnnotation> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isLibraryAnnotation(key, value)) continue;
    const a = value as LibraryAnnotation;
    const tags = normalizeTags(a.tags);
    const folder = normalizeFolder(a.folder);
    const ann: LibraryAnnotation = { tags };
    if (folder) ann.folder = folder;
    if (typeof a.shareToken === 'string') ann.shareToken = a.shareToken;
    // An entry with nothing left (no tags, folder or token) carries no information: drop it.
    if (ann.tags.length === 0 && !ann.folder && !ann.shareToken) continue;
    out[key] = ann;
  }
  return out;
}
