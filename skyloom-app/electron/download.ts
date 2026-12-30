import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { BatchOutcome, ItemOutcome } from '../src/shared/api.ts';

export interface DownloadOptions {
  fetch?: typeof fetch;
  /** Per-file cap. Default 1 GiB. */
  maxBytes?: number;
  timeoutMs?: number;
  /** Tests only: allow http://127.0.0.1. Real downloads are https only. */
  allowLoopbackHttp?: boolean;
  /** Folder under the batch folder. Default `videos`; stills use `images`. */
  subdir?: string;
  signal?: AbortSignal;
  /** Download attempts with resume (default 3). */
  attempts?: number;
  /** Backoff sleep, injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
}

const EXT: Record<string, string> = { 'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov', 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'audio/mpeg': '.mp3' };
const isLoopback = (h: string) => h === 'localhost' || h === '127.0.0.1' || h === '[::1]';

function checkUrl(u: URL, o: DownloadOptions): void {
  if (u.username || u.password) throw new Error('Địa chỉ video chứa tài khoản/mật khẩu.');
  if (u.protocol === 'https:') return;
  if (u.protocol === 'http:' && o.allowLoopbackHttp && isLoopback(u.hostname)) return;
  throw new Error('Chỉ tải video qua https.');
}

/** Download one video to `<destNoExt><ext>`; returns the final path. Writes to a .part file and renames, so no half-files remain. Transient failures retry and resume from the .part bytes with a Range request; a server that ignores Range restarts cleanly. */
export async function downloadVideo(url: string, destNoExt: string, o: DownloadOptions = {}): Promise<string> {
  const attempts = Math.max(1, o.attempts ?? 3);
  const sleep = o.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  let lastError: Error | undefined;
  let used = 0;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    used = attempt;
    try { return await downloadOnce(url, destNoExt, o); }
    catch (e) {
      lastError = e as Error;
      const retryable = (e as { retryable?: boolean }).retryable === true;
      if (!retryable || attempt === attempts) break;
      await sleep(Math.min(8000, 500 * 2 ** (attempt - 1)));
    }
  }
  throw new Error(`Download failed after ${used} attempt${used === 1 ? '' : 's'}: ${lastError?.message ?? 'unknown error'} The clip link is kept on the item, so it can be downloaded again.`);
}

async function downloadOnce(url: string, destNoExt: string, o: DownloadOptions): Promise<string> {
  const f = o.fetch ?? fetch;
  const max = o.maxBytes ?? 1024 ** 3;
  const signal = AbortSignal.any([AbortSignal.timeout(o.timeoutMs ?? 10 * 60_000), ...(o.signal ? [o.signal] : [])]);
  const part = `${destNoExt}.part`;
  let have = 0;
  try { have = (await stat(part)).size; } catch { have = 0; }
  if (have > max) { await rm(part, { force: true }); have = 0; }
  let cur = new URL(url);
  let res: Response | undefined;
  try {
    for (let hop = 0; hop <= 3; hop++) {
      checkUrl(cur, o);
      res = await f(cur, { signal, redirect: 'manual', ...(have > 0 ? { headers: { range: `bytes=${have}-` } } : {}) });
      const loc = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      if (!loc) break;
      await res.body?.cancel();
      cur = new URL(loc, cur);
      res = undefined;
    }
  } catch (e) {
    if (o.signal?.aborted) throw e;
    throw Object.assign(new Error(`network error (${(e as Error).message})`), { retryable: true });
  }
  if (!res) throw new Error('Too many redirects.');
  if (res.status === 416 && have > 0) { await res.body?.cancel(); await rm(part, { force: true }); throw Object.assign(new Error('saved partial file no longer matches the clip'), { retryable: true }); }
  if (!res.ok || !res.body) {
    const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
    await res.body?.cancel();
    throw Object.assign(new Error(`HTTP ${res.status}`), { retryable });
  }
  const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  if (type && !type.startsWith('video/') && !type.startsWith('image/') && !type.startsWith('audio/') && type !== 'application/octet-stream') {
    await res.body.cancel();
    throw new Error(`the host returned "${type}", not a video, image or audio file`);
  }
  const resuming = have > 0 && res.status === 206;
  if (have > 0 && !resuming) have = 0; // server ignored Range: restart from zero
  if (resuming) {
    const range = res.headers.get('content-range') ?? '';
    const start = Number(/bytes (\d+)-/.exec(range)?.[1]);
    if (start !== have) { await res.body.cancel(); await rm(part, { force: true }); throw Object.assign(new Error('resume offset mismatch'), { retryable: true }); }
  }
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && have + declared > max) { await res.body.cancel(); throw new Error('the file is larger than the size limit'); }
  const dest = `${destNoExt}${EXT[type] ?? (type.startsWith('image/') ? '.jpg' : '.mp4')}`;
  let n = have;
  const cap = new Transform({ transform(chunk: Buffer, _e, cb) { n += chunk.length; n > max ? cb(new Error('the file is larger than the size limit')) : cb(null, chunk); } });
  try {
    await pipeline(Readable.fromWeb(res.body as never), cap, createWriteStream(part, { flags: resuming ? 'a' : 'w' }), { signal });
    await rename(part, dest);
  } catch (e) {
    if ((e as Error).message.includes('size limit')) { await rm(part, { force: true }); throw e; }
    // Keep .part so the next attempt resumes instead of restarting.
    throw Object.assign(new Error(`connection interrupted (${(e as Error).message})`), { retryable: true });
  }
  return dest;
}

/** Save a video that arrived inline as bytes. Same size cap and naming as downloads; returns the path relative to the batch folder. */
export async function saveVideoBytes(dir: string, index: number, bytes: Uint8Array, mime: string, maxBytes = 1024 ** 3, subdir = 'videos'): Promise<string> {
  if (bytes.length > maxBytes) throw new Error('Video lớn hơn giới hạn cho phép.');
  const vdir = join(dir, subdir);
  await mkdir(vdir, { recursive: true });
  const rel = `${subdir}/${String(index + 1).padStart(3, '0')}${EXT[mime.toLowerCase()] ?? '.mp4'}`;
  const part = join(dir, `${rel}.part`);
  await writeFile(part, bytes, { flag: 'wx' });
  await rename(part, join(dir, rel));
  return rel;
}

/** Save every finished item's video under `<dir>/videos/NN.<ext>`, and its music bed (step 9) under `<dir>/audio/NN.mp3`. File names never come from the URL. Failures are recorded per item; a failed track download never fails the item. */
export async function downloadBatch(out: BatchOutcome, dir: string, o: DownloadOptions = {}): Promise<BatchOutcome> {
  const sub = o.subdir ?? 'videos';
  const vdir = join(dir, sub);
  const items: ItemOutcome[] = [...out.items];
  const todo = items.map((it, i) => ({ it, i })).filter((x) => x.it.ok && x.it.mediaUrl && !x.it.file);
  const audioTodo = items.map((it, i) => ({ it, i })).filter((x) => x.it.ok && x.it.audioUrl && !x.it.audioFile);
  if (todo.length === 0 && audioTodo.length === 0) return out;
  if (todo.length > 0) {
    await mkdir(vdir, { recursive: true });
    let next = 0;
    const worker = async () => {
      for (let k = next++; k < todo.length; k = next++) {
        const { it, i } = todo[k]!;
        const name = String(i + 1).padStart(3, '0');
        try {
          const path = await downloadVideo(it.mediaUrl!, join(vdir, name), o);
          items[i] = { ...it, file: `${sub}/${path.split(/[\\/]/).pop()}`, downloadError: undefined };
        } catch (e) {
          items[i] = { ...it, downloadError: (e as Error).message };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, todo.length) }, worker));
  }
  if (audioTodo.length > 0) {
    await mkdir(join(dir, 'audio'), { recursive: true });
    let nextA = 0;
    const workerA = async () => {
      for (let k = nextA++; k < audioTodo.length; k = nextA++) {
        const { i } = audioTodo[k]!;
        const name = String(i + 1).padStart(3, '0');
        // Read the CURRENT item, not the pre-video-pass snapshot: an item in
        // both passes would otherwise lose the `file` the video pass just set.
        const cur = items[i]!;
        try {
          const path = await downloadVideo(cur.audioUrl!, join(dir, 'audio', name), o);
          items[i] = { ...cur, audioFile: `audio/${path.split(/[\\/]/).pop()}` };
        } catch (e) {
          items[i] = { ...cur, audioError: (e as Error).message };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, audioTodo.length) }, workerA));
  }
  return { ...out, items };
}
