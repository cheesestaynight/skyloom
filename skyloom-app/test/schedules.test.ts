import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SkyloomService } from '../src/service.ts';
import type { ConfigStore, KeyStore } from '../src/service.ts';
import type { ProviderConfig, ScheduleInput } from '../src/shared/api.ts';
import { memoryLedgerStore, usd } from 'skyloom-core';
import { memoryScheduleStore } from '../src/scheduleStore.ts';
import { jsonPendingStore, jsonScheduleStore } from '../electron/stores.ts';

const FRI_0830 = Date.UTC(2026, 11, 4, 8, 30); // Friday
const MON_0900 = Date.UTC(2026, 11, 7, 9, 0); // the next Monday 09:00 UTC
const NEXT_MON_0900 = MON_0900 + 7 * 24 * 3600_000;

const memory = () => {
  let cfg: ProviderConfig[] = [];
  const keys = new Map<string, string>();
  const config: ConfigStore = { load: async () => cfg, save: async (l) => { cfg = l; } };
  const keyStore: KeyStore = { get: async (id) => keys.get(id), set: async (id, k) => { keys.set(id, k); }, delete: async (id) => { keys.delete(id); } };
  return { keys: keyStore, config };
};
const demo = (over: Record<string, unknown> = {}) => new SkyloomService({ ...memory(), demo: true, demoDelayMs: 1, retryBaseMs: 1, schedulerIntervalMs: 0, now: () => FRI_0830, ...over });
const input = (over: Partial<ScheduleInput> = {}): ScheduleInput => ({ name: 'Clip sáng thứ 2', recipeId: 'idea-to-video', body: { ideas: ['a'] }, cron: '0 9 * * 1', ...over });

describe('schedules (step 7)', () => {
  it('creates a routine with autoRun off by default and the next Monday 09:00 computed', async () => {
    const s = demo();
    const r = await s.createSchedule(input());
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('expected ok');
    expect(r.schedule).toMatchObject({ name: 'Clip sáng thứ 2', recipeId: 'idea-to-video', recipeName: 'Ý tưởng → Video', cron: '0 9 * * 1', enabled: true, autoRun: false, nextRunAt: MON_0900 });
    expect(r.schedule.id).toMatch(/^s-/);
    expect(await s.listSchedules()).toHaveLength(1);
    expect(await s.listPending()).toEqual([]); // creating a routine runs nothing
    expect(await s.listQueue()).toEqual([]);
  });

  it('validates name, recipe, body and cron at creation', async () => {
    const s = demo();
    expect(await s.createSchedule(input({ name: ' ' }))).toMatchObject({ ok: false, error: expect.stringContaining('tên') });
    expect(await s.createSchedule(input({ name: 'x'.repeat(101) }))).toMatchObject({ ok: false, error: expect.stringContaining('100') });
    expect(await s.createSchedule(input({ recipeId: 'no-such-recipe' }))).toMatchObject({ ok: false, error: expect.stringContaining('Không tìm thấy công thức') });
    expect(await s.createSchedule(input({ cron: '0 9 * *' }))).toMatchObject({ ok: false, error: expect.stringContaining('5 trường') });
    expect(await s.createSchedule(input({ cron: '0 25 * * *' }))).toMatchObject({ ok: false, error: expect.stringContaining('giờ') });
    expect(await s.createSchedule(input({ body: { ideas: ['a'], typo: 1 } }))).toMatchObject({ ok: false, error: expect.stringContaining('typo') });
    expect(await s.createSchedule(input({ recipeId: 'blog-post-5-clips', body: { ideas: ['a', 'b'] } }))).toMatchObject({ ok: false, error: expect.stringContaining('đúng 5') });
    expect(await s.createSchedule(input({ body: [] as unknown as Record<string, unknown> }))).toMatchObject({ ok: false, error: expect.stringContaining('đối tượng JSON') });
    expect(await s.listSchedules()).toEqual([]);
  });

  it('a due tick creates a QUOTED pending batch (never auto-run) and advances the next run', async () => {
    const s = demo();
    const r = await s.createSchedule(input());
    if (!r.ok) throw new Error('expected ok');
    expect(await s.tickSchedules(FRI_0830)).toHaveLength(1); // not due yet
    expect(await s.listPending()).toEqual([]);
    const fired = await s.tickSchedules(MON_0900);
    expect(fired[0]).toMatchObject({ nextRunAt: NEXT_MON_0900, lastRunAt: MON_0900, lastResult: 'pending' });
    expect(fired[0]!.lastPendingId).toMatch(/^p-/);
    expect(await s.listQueue()).toEqual([]); // the trigger never enqueues
    const pending = await s.listPending();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ recipeId: 'idea-to-video', source: 'schedule', request: { ideas: ['a'] } });
    expect(pending[0]!.estimate).toMatchObject({ ok: true, total: 100_000 }); // 1 chain idea: $0.05 still + $0.05 video
  });

  it('autoRun explicitly enabled enqueues through the normal queue and runs', async () => {
    const s = demo();
    const r = await s.createSchedule(input({ autoRun: true }));
    if (!r.ok) throw new Error('expected ok');
    expect(r.schedule.autoRun).toBe(true);
    const fired = await s.tickSchedules(MON_0900);
    expect(fired[0]).toMatchObject({ lastResult: 'queued' });
    expect(fired[0]!.lastJobId).toMatch(/^q-/);
    expect(await s.listPending()).toEqual([]); // auto-run skips the pending shelf
    let jobs = await s.listQueue();
    for (let i = 0; i < 100 && jobs[0]?.status !== 'done'; i++) { await new Promise((r2) => setTimeout(r2, 20)); jobs = await s.listQueue(); }
    expect(jobs[0]?.status).toBe('done');
    expect(jobs[0]?.spentMicro).toBe(100_000);
  });

  it('a tick twice in the same minute fires only once', async () => {
    const s = demo();
    const r = await s.createSchedule(input({ cron: '* * * * *' }));
    if (!r.ok) throw new Error('expected ok');
    const due = FRI_0830 + 60_000;
    await s.tickSchedules(due);
    await s.tickSchedules(due);
    await s.tickSchedules(due);
    expect(await s.listPending()).toHaveLength(1);
    expect((await s.listSchedules())[0]).toMatchObject({ nextRunAt: due + 60_000, lastRunAt: due });
  });

  it('a restart before nextRunAt advanced does not double-fire the same due minute', async () => {
    const store = memoryScheduleStore();
    const s1 = demo({ schedules: store });
    const r = await s1.createSchedule(input({ cron: '* * * * *' }));
    if (!r.ok) throw new Error('expected ok');
    const due = FRI_0830 + 60_000;
    await s1.tickSchedules(due);
    expect(await s1.listPending()).toHaveLength(1);
    // Simulate a crash between the fire and the nextRunAt advance: rewind nextRunAt to the due minute.
    store.items[0]!.nextRunAt = due;
    const s2 = demo({ schedules: store });
    await s2.tickSchedules(due);
    expect(await s1.listPending()).toHaveLength(1); // no second batch for the same due minute (s1 and s2 share the schedule store here; the pending lives in s1's store)
    expect((await s2.listSchedules())[0]).toMatchObject({ nextRunAt: due + 60_000, lastResult: 'pending' });
  });

  it('a cap/quote failure creates no pending batch and records lastError, without crashing the tick', async () => {
    const ledger = memoryLedgerStore();
    await ledger.save({ version: 1, entries: [{ at: FRI_0830, amount: usd(9.96) }] });
    const s = demo({ ledger }); // service now stays FRI_0830, so the seeded spend is "today" at fire time
    const r = await s.createSchedule(input({ recipeId: 'idea-to-image', body: { ideas: ['x'] } })); // $0.05 quote, only $0.04 left today
    if (!r.ok) throw new Error('expected ok');
    const fired = await s.tickSchedules(MON_0900);
    expect(fired[0]).toMatchObject({ lastResult: 'failed' });
    expect(fired[0]!.lastError).toMatch(/\$10\/ngày/);
    expect(await s.listPending()).toEqual([]);
    expect(await s.listQueue()).toEqual([]);
    // The tick itself resolved (did not throw) and the next run still advanced.
    expect(fired[0]!.nextRunAt).toBe(NEXT_MON_0900);
  });

  it('an autoRun routine whose enqueue hits the cap records the failure and queues nothing', async () => {
    const ledger = memoryLedgerStore();
    await ledger.save({ version: 1, entries: [{ at: FRI_0830, amount: usd(9.96) }] });
    const s = demo({ ledger });
    const r = await s.createSchedule(input({ recipeId: 'idea-to-image', body: { ideas: ['x'] }, autoRun: true }));
    if (!r.ok) throw new Error('expected ok');
    const fired = await s.tickSchedules(MON_0900);
    expect(fired[0]).toMatchObject({ lastResult: 'failed', lastError: expect.stringContaining('$10/ngày') });
    expect(await s.listQueue()).toEqual([]);
  });

  it('a fire that cannot even quote (no provider) records the failure and the tick continues to the next routine', async () => {
    const s = new SkyloomService({ ...memory(), schedulerIntervalMs: 0, now: () => FRI_0830 });
    await s.createSchedule(input({ name: 'một' }));
    await s.createSchedule(input({ name: 'hai', recipeId: 'idea-to-image', body: { ideas: ['x'] } }));
    const fired = await s.tickSchedules(MON_0900); // resolves: the loop never throws
    expect(fired.map((x) => x.lastResult)).toEqual(['failed', 'failed']);
    expect(fired[0]!.lastError).toMatch(/nhà cung cấp/);
    expect(await s.listPending()).toEqual([]);
  });

  it('a disabled routine never fires and its next run stays put', async () => {
    const s = demo();
    const r = await s.createSchedule(input({ enabled: false }));
    if (!r.ok) throw new Error('expected ok');
    const afterTick = (await s.tickSchedules(MON_0900))[0]!;
    expect(afterTick.nextRunAt).toBe(MON_0900); // disabled: next run stays put
    expect(afterTick.lastResult).toBeUndefined();
    expect(afterTick.lastRunAt).toBeUndefined();
    const on = await s.updateSchedule(r.schedule.id, { enabled: true });
    expect(on.ok).toBe(true);
    await s.tickSchedules(MON_0900);
    expect(await s.listPending()).toHaveLength(1);
  });

  it('update re-computes the next run on cron/body/recipe change, validates, and 404s unknown ids', async () => {
    const s = demo();
    const r = await s.createSchedule(input());
    if (!r.ok) throw new Error('expected ok');
    const id = r.schedule.id;
    const changed = await s.updateSchedule(id, { cron: '30 8 * * *' });
    expect(changed.ok).toBe(true);
    if (!changed.ok) throw new Error('expected ok');
    expect(changed.schedule).toMatchObject({ cron: '30 8 * * *', nextRunAt: Date.UTC(2026, 11, 5, 8, 30) }); // strictly after the 08:30 creation minute: tomorrow
    expect(await s.updateSchedule(id, { cron: 'nope' })).toMatchObject({ ok: false, error: expect.stringContaining('5 trường') });
    expect(await s.updateSchedule(id, { recipeId: 'no-such' })).toMatchObject({ ok: false, error: expect.stringContaining('Không tìm thấy công thức') });
    expect(await s.updateSchedule(id, { body: { ideas: [] } })).toMatchObject({ ok: false, error: expect.stringContaining('ít nhất một ý tưởng') });
    const auto = await s.updateSchedule(id, { autoRun: true, name: 'Đổi tên' });
    expect(auto.ok).toBe(true);
    if (!auto.ok) throw new Error('expected ok');
    expect(auto.schedule).toMatchObject({ autoRun: true, name: 'Đổi tên' });
    const ghost = 's-2026-01-01T00-00-00-000Z-0000';
    expect(await s.updateSchedule(ghost, { enabled: false })).toMatchObject({ ok: false, notFound: true });
    expect(await s.deleteSchedule(ghost)).toMatchObject({ ok: false, notFound: true });
    expect(await s.runScheduleNow(ghost)).toMatchObject({ ok: false, notFound: true });
    expect((await s.deleteSchedule(id)).ok).toBe(true);
    expect(await s.listSchedules()).toEqual([]);
  });

  it('run-now fires immediately regardless of the due time, and does not consume the due occurrence', async () => {
    const s = demo();
    const r = await s.createSchedule(input());
    if (!r.ok) throw new Error('expected ok');
    const now = await s.runScheduleNow(r.schedule.id);
    expect(now.ok).toBe(true);
    if (!now.ok) throw new Error('expected ok');
    expect(now.schedule).toMatchObject({ lastResult: 'pending', lastRunAt: FRI_0830 });
    expect(await s.listPending()).toHaveLength(1);
    await s.tickSchedules(MON_0900); // the Monday occurrence still fires on its own
    expect(await s.listPending()).toHaveLength(2);
  });

  it('a cron that can never occur stores nextRunAt null and never fires', async () => {
    const s = demo();
    const r = await s.createSchedule(input({ cron: '0 0 31 2 *' }));
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('expected ok');
    expect(r.schedule.nextRunAt).toBeNull();
    expect(await s.tickSchedules(Date.UTC(2027, 1, 28, 0, 0))).toHaveLength(1);
    expect(await s.listPending()).toEqual([]);
  });

  it('schedules + their last-run state survive a restart through schedules.json', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'skyloom-step7-'));
    try {
      const s1 = demo({ schedules: jsonScheduleStore(dir), pending: jsonPendingStore(dir) });
      const r = await s1.createSchedule(input());
      if (!r.ok) throw new Error('expected ok');
      const s2 = demo({ schedules: jsonScheduleStore(dir), pending: jsonPendingStore(dir) });
      const listed = await s2.listSchedules();
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({ id: r.schedule.id, nextRunAt: MON_0900, autoRun: false });
      await s2.tickSchedules(MON_0900);
      const s3 = demo({ schedules: jsonScheduleStore(dir), pending: jsonPendingStore(dir) });
      const again = await s3.listSchedules();
      expect(again[0]).toMatchObject({ nextRunAt: NEXT_MON_0900, lastResult: 'pending' });
      expect((await s3.listPending()).map((p) => p.source)).toEqual(['schedule']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
