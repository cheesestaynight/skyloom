import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { FIRST_FRAME_FILE_RE, RUN_ID_RE } from '../src/shared/api.ts';
import type { FirstFrameRef, HistoryEntry, HistoryItem } from '../src/shared/api.ts';

/** Batch folders are named from an ISO timestamp with ':' and '.' replaced by '-', e.g. 2026-10-17T06-28-31-123Z. */
export const RUN_ID = RUN_ID_RE;
const MAX_MANIFEST_BYTES = 5 * 1024 * 1024;
const text = (v: unknown, max = 2000): string | undefined => (typeof v === 'string' ? v.slice(0, max) : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

export const runIdToDate = (id: string): string => id.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, 'T$1:$2:$3.$4Z');

/** Folder of a run, only if `id` has the exact shape we create (so a renderer-supplied id can never point elsewhere). */
export const runDir = (base: string, id: unknown): string | undefined => (typeof id === 'string' && RUN_ID.test(id) ? join(base, id) : undefined);

/** A Library image used as a first frame is capped at 8 MB: Veo's documented input cap (fal's Veo I2V page); Kling states none, so 8 MB is the common cap. */
export const MAX_FIRST_FRAME_BYTES = 8 * 1024 * 1024;
const FIRST_FRAME_MIME: Record<string, string> = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

/**
 * Read a saved Library image as a data URI for a video call. Both the run id and the file path are
 * shape-checked, so a renderer-supplied reference can never point outside the runs folder.
 */
export async function readFirstFrame(base: string, ref: FirstFrameRef): Promise<{ ok: true; dataUri: string; name: string } | { ok: false; error: string }> {
  if (!RUN_ID.test(ref.runId) || !FIRST_FRAME_FILE_RE.test(ref.file)) return { ok: false, error: 'Ảnh khung hình đầu không hợp lệ.' };
  const ext = ref.file.split('.').pop()!;
  const mime = FIRST_FRAME_MIME[ext]!;
  let buf: Buffer;
  try {
    const size = (await stat(join(base, ref.runId, ref.file))).size;
    if (size > MAX_FIRST_FRAME_BYTES) return { ok: false, error: 'Ảnh khung hình đầu lớn hơn 8 MB (giới hạn của Veo).' };
    buf = await readFile(join(base, ref.runId, ref.file));
  } catch {
    return { ok: false, error: 'Không đọc được ảnh đã lưu.' };
  }
  return { ok: true, dataUri: `data:${mime};base64,${buf.toString('base64')}`, name: ref.file.split('/').pop()! };
}

/**
 * Read past runs from `<base>/<run>/batch.json`. Files are user-editable, so every field is type-checked and only known fields are
 * kept; a broken or oversized file is skipped rather than failing the whole list.
 */
export async function listHistory(base: string, limit = 100): Promise<HistoryEntry[]> {
  let names: string[];
  try { names = await readdir(base); } catch { return []; }
  const ids = names.filter((n) => RUN_ID.test(n)).sort().reverse().slice(0, limit);
  const out: HistoryEntry[] = [];
  for (const id of ids) {
    const file = join(base, id, 'batch.json');
    try {
      if ((await stat(file)).size > MAX_MANIFEST_BYTES) continue;
      const j = JSON.parse(await readFile(file, 'utf8')) as { outcome?: { items?: unknown; spentMicro?: unknown; cancelled?: unknown }; source?: unknown };
      const source = text(j.source, 100);
      const raw = Array.isArray(j.outcome?.items) ? (j.outcome!.items as unknown[]) : [];
      const items: HistoryItem[] = raw.slice(0, 500).map((r) => {
        const o = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
        const provider = text(o.provider, 100), file = text(o.file, 300), error = text(o.error) ?? text(o.downloadError), cost = num(o.costMicro);
        const prompt = text(o.prompt);
        const audioFile = text(o.audioFile, 300), audioUrl = text(o.audioUrl, 2000), audioCost = num(o.audioCostMicro), audioError = text(o.audioError);
        // Failed attempts recorded in batch.json (this fix): [{provider, error}]; anything else is dropped.
        const attempts = Array.isArray(o.attempts)
          ? o.attempts.map((a) => {
              const x = (a && typeof a === 'object' ? a : {}) as Record<string, unknown>;
              const p = text(x.provider, 100), e = text(x.error);
              return p && e ? { provider: p, error: e } : undefined;
            }).filter((a): a is { provider: string; error: string } => a !== undefined)
          : [];
        // Kind comes from the saved file's folder; a batch saved before step 8 has no prompt, and an item with no file has no kind.
        const kind = typeof file === 'string' && file.startsWith('images/') ? 'image' as const : typeof file === 'string' && file.startsWith('videos/') ? 'video' as const : undefined;
        return { idea: text(o.idea) ?? '', ok: o.ok === true, ...(provider ? { provider } : {}), ...(cost !== undefined ? { costMicro: cost } : {}), ...(file ? { file } : {}), ...(error ? { error } : {}), ...(attempts.length ? { attempts } : {}), ...(prompt ? { prompt } : {}), ...(kind ? { kind } : {}),
          ...(audioFile ? { audioFile } : {}), ...(audioUrl ? { audioUrl } : {}), ...(audioCost !== undefined ? { audioCostMicro: audioCost } : {}), ...(audioError ? { audioError } : {}) };
      });
      out.push({ id, createdAt: runIdToDate(id), count: items.length, okCount: items.filter((i) => i.ok).length, spentMicro: num(j.outcome?.spentMicro) ?? 0, cancelled: j.outcome?.cancelled === true, ...(source ? { source } : {}), items });
    } catch { /* unreadable or not JSON: skip */ }
  }
  return out;
}
