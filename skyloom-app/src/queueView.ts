import type { QueueJob } from './shared/api.ts';

/** Failed batches stay visible for a day after they end, so a batch cut off by a server restart is seen (not silently lost). */
export const FAILED_JOBS_WINDOW_MS = 24 * 60 * 60 * 1000;
/** The failed list is a recent-failures view, not an archive: newest first, capped. */
export const FAILED_JOBS_MAX = 5;

/** Failed jobs worth showing in the batch tab: newest first, finished in the last 24 h, at most 5. */
export function recentFailedJobs(jobs: QueueJob[], nowMs: number): QueueJob[] {
  return jobs
    .filter((j) => j.status === 'failed' && (j.finishedAt ?? j.createdAt) > nowMs - FAILED_JOBS_WINDOW_MS)
    .sort((a, b) => (b.finishedAt ?? b.createdAt) - (a.finishedAt ?? a.createdAt))
    .slice(0, FAILED_JOBS_MAX);
}
