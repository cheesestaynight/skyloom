import { describe, expect, it } from 'vitest';
import { FAILED_JOBS_MAX, FAILED_JOBS_WINDOW_MS, recentFailedJobs } from '../src/queueView.ts';
import type { BatchRequest, QueueJob } from '../src/shared/api.ts';

const req = (ideas: string[]): BatchRequest => ({ ideas, durationSec: 8, aspect: '9:16', resolution: '720p', expandWithText: false, budgetUsd: 10, strategy: 'cheapest' });
const NOW = Date.UTC(2026, 11, 7, 4);
let n = 0;
const job = (over: Partial<QueueJob> & { ideas: string[] }): QueueJob => ({
  id: `q-2026-12-07T04-00-00-000Z-${String(++n).padStart(4, '0')}`,
  createdAt: NOW - 3600_000,
  status: 'failed',
  request: req(over.ideas),
  estimateMicro: 240_000,
  spentMicro: 0,
  ...over,
});

describe('recentFailedJobs (restart-interrupted batches stay visible)', () => {
  it('shows a failed job with its error, newest first', () => {
    const old = job({ ideas: ['a'], finishedAt: NOW - 3600_000, error: 'Lô bị gián đoạn khi máy chủ khởi động lại — xem Thư viện để biết các mục đã chạy xong.' });
    const fresh = job({ ideas: ['b'], finishedAt: NOW - 1000, error: 'Lỗi mạng.' });
    const out = recentFailedJobs([old, fresh], NOW);
    expect(out.map((j) => j.request.ideas[0])).toEqual(['b', 'a']);
    expect(out.map((j) => j.error)).toEqual(['Lỗi mạng.', 'Lô bị gián đoạn khi máy chủ khởi động lại — xem Thư viện để biết các mục đã chạy xong.']);
  });

  it('excludes non-failed jobs and failures older than 24 h', () => {
    const jobs = [
      job({ ideas: ['done'], status: 'done', finishedAt: NOW - 1000 }),
      job({ ideas: ['running'], status: 'running', finishedAt: undefined }),
      job({ ideas: ['queued'], status: 'queued', finishedAt: undefined }),
      job({ ideas: ['cancelled'], status: 'cancelled', finishedAt: NOW - 1000 }),
      job({ ideas: ['stale'], finishedAt: NOW - FAILED_JOBS_WINDOW_MS - 1000 }),
      job({ ideas: ['edge'], finishedAt: NOW - FAILED_JOBS_WINDOW_MS + 1000 }),
    ];
    expect(recentFailedJobs(jobs, NOW).map((j) => j.request.ideas[0])).toEqual(['edge']);
  });

  it('caps at 5, newest first', () => {
    const jobs = Array.from({ length: 7 }, (_, i) => job({ ideas: [`f${i}`], finishedAt: NOW - i * 1000 }));
    const out = recentFailedJobs(jobs, NOW);
    expect(out).toHaveLength(FAILED_JOBS_MAX);
    expect(out.map((j) => j.request.ideas[0])).toEqual(['f0', 'f1', 'f2', 'f3', 'f4']);
  });
});
