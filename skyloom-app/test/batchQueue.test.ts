import { describe, expect, it } from 'vitest';
import { SpendLedger, memoryLedgerStore } from 'skyloom-core';
import { DurableBatchQueue, memoryQueueStore, newJobId } from '../src/batchQueue.ts';
import type { BatchRequest, QueueJob } from '../src/shared/api.ts';

const req = (ideas: string[]): BatchRequest => ({ ideas, durationSec: 4, aspect: '9:16', resolution: '720p', expandWithText: false, budgetUsd: 10, strategy: 'cheapest' });
const TODAY = Date.UTC(2026, 11, 4, 12);

describe('DurableBatchQueue (step 4)', () => {
  it('checks the caps at dequeue time: a batch that no longer fits fails, the queue moves on', async () => {
    const store = memoryLedgerStore();
    await store.save({ version: 1, entries: [{ at: TODAY, amount: 9_950_000 }] }); // $9.95 spent today
    const ledger = new SpendLedger(store, () => TODAY);
    await ledger.load();
    const q = new DurableBatchQueue({
      store: memoryQueueStore(),
      ledger,
      now: () => TODAY,
      // The runner settles each finished item at its actual cost, like the service does.
      runner: async (job) => {
        if (job.estimateMicro > 0) ledger.commit(job.id, job.estimateMicro, TODAY);
        return { ok: true, spentMicro: job.estimateMicro, cancelled: false };
      },
    });
    await q.start();
    const j1 = await q.enqueue(req(['a']), 50_000); // $0.05: fits ($9.95 + $0.05 = $10.00)
    const j2 = await q.enqueue(req(['b']), 50_000); // fits at approval, but job 1 settles first
    const j3 = await q.enqueue(req(['c']), 0); // $0: always fits
    const [r1, r2, r3] = await Promise.all([q.waitFor(j1.job.id), q.waitFor(j2.job.id), q.waitFor(j3.job.id)]);
    expect(r1.job.status).toBe('done');
    expect(r2.job.status).toBe('failed');
    expect(r2.job.error).toMatch(/10.*ngày|ngày.*10/);
    expect(r3.job.status).toBe('done'); // the queue moved on past the failed job
    expect(ledger.spentToday(TODAY)).toBe(10_000_000);
  });

  it('restart recovery marks an interrupted running job failed and keeps queued jobs', async () => {
    // Seed the persisted store directly: one job cut off mid-run, one still queued.
    const store = memoryQueueStore();
    const runningJob: QueueJob = { id: newJobId(new Date(TODAY)), createdAt: TODAY, startedAt: TODAY, status: 'running', request: req(['a']), estimateMicro: 0, spentMicro: 0 };
    const queuedJob: QueueJob = { id: newJobId(new Date(TODAY + 1000)), createdAt: TODAY, status: 'queued', request: req(['b']), estimateMicro: 0, spentMicro: 0 };
    store.jobs.push(runningJob, queuedJob);
    const q2 = new DurableBatchQueue({
      store,
      ledger: new SpendLedger(memoryLedgerStore(), () => TODAY),
      now: () => TODAY,
      runner: async () => ({ ok: true, spentMicro: 0, cancelled: false }),
    });
    await q2.start();
    await new Promise((r) => setTimeout(r, 20));
    const jobs = q2.jobs();
    expect(jobs).toHaveLength(2);
    const interrupted = jobs.find((j) => j.id === runningJob.id)!;
    expect(interrupted.status).toBe('failed');
    expect(interrupted.error).toMatch(/khởi động lại/);
    const wasQueued = jobs.find((j) => j.id === queuedJob.id)!;
    expect(wasQueued.status).toBe('done'); // queued jobs survive the restart and run
  });

  it('cancel removes a queued job without running it', async () => {
    const ran: string[] = [];
    const q = new DurableBatchQueue({
      store: memoryQueueStore(),
      ledger: new SpendLedger(memoryLedgerStore(), () => TODAY),
      now: () => TODAY,
      runner: async (job) => {
        await new Promise((r) => setTimeout(r, 30));
        ran.push(job.id);
        return { ok: true, spentMicro: 0, cancelled: false };
      },
    });
    await q.start();
    const j1 = await q.enqueue(req(['a']), 0);
    const j2 = await q.enqueue(req(['b']), 0);
    await new Promise((r) => setTimeout(r, 5));
    expect((await q.cancel(j2.job.id)).ok).toBe(true);
    await q.waitFor(j1.job.id);
    const done = await q.waitFor(j2.job.id);
    expect(done.job.status).toBe('cancelled');
    expect(ran).toEqual([j1.job.id]); // the cancelled job never ran
    expect((await q.cancel('q-2026-01-01T00-00-00-000Z-0000')).ok).toBe(false);
  });

  it('start() prunes terminal jobs older than 7 days and keeps recent ones (bounds queue.json)', async () => {
    const store = memoryQueueStore();
    const DAY = 24 * 60 * 60 * 1000;
    const mk = (status: QueueJob['status'], finishedAt: number): QueueJob => ({
      id: newJobId(new Date(finishedAt)), createdAt: finishedAt, finishedAt, status, request: req(['x']), estimateMicro: 0, spentMicro: 0,
    });
    const oldDone = mk('done', TODAY - 8 * DAY);
    const oldFailed = mk('failed', TODAY - 30 * DAY);
    const recentFailed = mk('failed', TODAY - 3600_000);
    const recentDone = mk('done', TODAY - 6 * DAY);
    store.jobs.push(oldDone, oldFailed, recentFailed, recentDone);
    const q = new DurableBatchQueue({
      store,
      ledger: new SpendLedger(memoryLedgerStore(), () => TODAY),
      now: () => TODAY,
      runner: async () => ({ ok: true, spentMicro: 0, cancelled: false }),
    });
    await q.start();
    expect(q.jobs().map((j) => j.id).sort()).toEqual([recentDone.id, recentFailed.id].sort());
    expect(store.jobs.map((j) => j.id).sort()).toEqual([recentDone.id, recentFailed.id].sort()); // the prune persists
  });
});
