import { ASSET_FILE_RE, RUN_ID_RE } from './shared/api.ts';
import type { HistoryEntry, LibraryAsset, LibraryQuery } from './shared/api.ts';
import type { LibraryAnnotation } from './libraryStore.ts';

/** Key of one asset's annotation: `<runId>/<file>`. Both parts are shape-checked, so a key can never point outside the runs folder. */
export const assetKey = (runId: string, file: string): string => `${runId}/${file}`;
export const MAX_TAGS = 20;
export const MAX_TAG_CHARS = 30;
export const MAX_FOLDER_CHARS = 100;

/** Tags are stored lower-cased and trimmed, at most 20 of at most 30 chars each, deduped in order; anything else is dropped. */
export function normalizeTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  const out: string[] = [];
  for (const t of tags) {
    if (typeof t !== 'string') continue;
    const tag = t.trim().toLowerCase();
    if (!tag || tag.length > MAX_TAG_CHARS || out.includes(tag)) continue;
    out.push(tag);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

/** A folder is a plain trimmed name (no nesting), at most 100 chars; empty/blank clears it. */
export function normalizeFolder(folder: unknown): string | undefined {
  if (typeof folder !== 'string') return undefined;
  const f = folder.trim();
  return f ? f.slice(0, MAX_FOLDER_CHARS) : undefined;
}

/** Error string when a Library reference is not a well-formed saved asset, undefined when it is. */
export function validateAssetRef(runId: unknown, file: unknown): string | undefined {
  if (typeof runId !== 'string' || !RUN_ID_RE.test(runId)) return 'Mã lô không hợp lệ.';
  if (typeof file !== 'string' || !ASSET_FILE_RE.test(file)) return 'Đường dẫn file không hợp lệ.';
  return undefined;
}

export const kindOfFile = (file: string): 'image' | 'video' => (file.startsWith('images/') ? 'image' : 'video');

/** Share path for one asset carrying this token: the public /share route serves exactly this asset, nothing else. */
export const sharePath = (runId: string, file: string, token: string): string =>
  `/share/${runId}/${file.split('/').map(encodeURIComponent).join('/')}?t=${encodeURIComponent(token)}`;

/**
 * Flatten History into Library assets, newest first, merging each asset's
 * tags/folder/share token from the annotations store. Items without a saved
 * file are not assets and are skipped; runs or items saved before step 8
 * simply have no prompt/kind/source — they still list, with those fields
 * absent, instead of crashing the Library.
 */
export function buildLibrary(history: HistoryEntry[], annotations: Record<string, LibraryAnnotation>): LibraryAsset[] {
  const out: LibraryAsset[] = [];
  for (const run of history) {
    if (!run || typeof run.id !== 'string' || !RUN_ID_RE.test(run.id) || !Array.isArray(run.items)) continue;
    for (const item of run.items) {
      if (!item || typeof item !== 'object' || typeof item.file !== 'string' || !ASSET_FILE_RE.test(item.file)) continue;
      const ann = annotations[assetKey(run.id, item.file)];
      out.push({
        runId: run.id, file: item.file, kind: item.kind ?? kindOfFile(item.file),
        idea: typeof item.idea === 'string' ? item.idea : '',
        ...(typeof item.prompt === 'string' && item.prompt ? { prompt: item.prompt } : {}),
        ...(typeof item.provider === 'string' && item.provider ? { provider: item.provider } : {}),
        ...(typeof item.costMicro === 'number' && Number.isFinite(item.costMicro) ? { costMicro: item.costMicro } : {}),
        ...(typeof run.source === 'string' && run.source ? { source: run.source } : {}),
        createdAt: typeof run.createdAt === 'string' ? run.createdAt : '',
        tags: ann ? [...ann.tags] : [],
        ...(ann?.folder ? { folder: ann.folder } : {}),
        ...(ann?.shareToken ? { shareUrl: sharePath(run.id, item.file, ann.shareToken) } : {}),
      });
    }
  }
  return out;
}

/** Search/filter over built assets. Text matches idea, prompt and tags (case-insensitive substring); the rest match exactly. */
export function searchLibrary(assets: LibraryAsset[], query?: LibraryQuery): LibraryAsset[] {
  if (!query) return [...assets];
  const text = typeof query.text === 'string' ? query.text.trim().toLowerCase() : '';
  return assets.filter((a) => {
    if (text) {
      const hay = [a.idea, a.prompt ?? '', ...a.tags].join(' ').toLowerCase();
      if (!hay.includes(text)) return false;
    }
    if (query.folder !== undefined && a.folder !== query.folder) return false;
    if (query.tag !== undefined && !a.tags.includes(query.tag.toLowerCase())) return false;
    if (query.kind !== undefined && a.kind !== query.kind) return false;
    if (query.provider !== undefined && a.provider !== query.provider) return false;
    if (query.source !== undefined && a.source !== query.source) return false;
    return true;
  });
}
