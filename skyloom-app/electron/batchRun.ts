import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SkyloomService } from '../src/service.ts';
import type { BatchOutcome, BatchRequest } from '../src/shared/api.ts';
import { downloadBatch, saveVideoBytes } from './download.ts';
import type { DownloadOptions } from './download.ts';

export const newRunId = (now = new Date()): string => now.toISOString().replace(/[:.]/g, '-');

/**
 * Run a batch and keep everything under `<base>/<runId>/`: media in `videos/` or `images/` (inline results are written directly,
 * hosted ones downloaded) and a `batch.json` manifest. Shared by the desktop shell and the web server.
 */
export async function runToFolder(
  service: SkyloomService,
  req: BatchRequest,
  base: string,
  dl: DownloadOptions = {},
  opts?: { jobId?: string; signal?: AbortSignal; source?: string },
): Promise<(BatchOutcome & { runId: string; dir: string }) | { error: string }> {
  const runId = newRunId();
  const dir = join(base, runId);
  const subdir = req.mode === 'image' ? 'images' : 'videos';
  const out = await service.runBatch(req, (i, bytes, mime) => saveVideoBytes(dir, i, bytes, mime, undefined, subdir), opts);
  if ('error' in out) return out;
  const saved = await downloadBatch(out, dir, { ...dl, subdir });
  await mkdir(dir, { recursive: true });
  // The run's source (manual / recipe:<id> / schedule:<id>) is recorded next to the outcome, so History — and the Library built on it — can say where each asset came from.
  await writeFile(join(dir, 'batch.json'), JSON.stringify({ request: req, outcome: saved, ...(opts?.source ? { source: opts.source } : {}) }, null, 2));
  return { ...saved, runId, dir };
}
