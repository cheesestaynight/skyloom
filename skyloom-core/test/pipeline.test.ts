import { describe, expect, it } from 'vitest';
import { Budget, JobQueue, Registry, estimateBatch, mockProvider, pollUntilDone, runBatch, usd } from '../src/index.ts';

const spec = { ideas: ['sóng biển', 'núi', 'phố cổ'], video: { durationSec: 8, aspect: '9:16', resolution: '720p' } } as const;

describe('estimateBatch / runBatch', () => {
  it('prices the batch with the cheapest provider before running anything', () => {
    const registry = new Registry()
      .register(mockProvider({ id: 'txt', kinds: ['text'], costPerCall: usd(0.01) }))
      .register(mockProvider({ id: 'v1', kinds: ['video'], costPerCall: usd(1) }))
      .register(mockProvider({ id: 'v2', kinds: ['video'], costPerCall: usd(0.4) }));
    const e = estimateBatch(registry, { ...spec, expandWithText: true });
    expect(e.perItem).toBe(usd(0.41));
    expect(e.total).toBe(usd(1.23));
  });

  it('one failing item does not stop the others, and spend only counts successes', async () => {
    let n = 0;
    const bad = mockProvider({ id: 'v', kinds: ['video'], costPerCall: usd(1), maxConcurrent: 1 });
    const orig = bad.run.bind(bad);
    bad.run = async (c, s) => { if (++n === 2) throw new Error('boom'); return orig(c, s); };
    const registry = new Registry().register(bad);
    const queue = new JobQueue({ registry, budget: new Budget(usd(10)), sleep: async () => {}, concurrency: 1 });
    const r = await runBatch(queue, spec);
    expect(r.items.filter((i) => i.ok)).toHaveLength(2);
    expect(r.items.filter((i) => !i.ok)).toHaveLength(1);
    expect(r.spent).toBe(usd(2));
  });

  it('expands ideas with the text provider and feeds the result to video', async () => {
    const registry = new Registry().register(mockProvider({ id: 't', kinds: ['text'] })).register(mockProvider({ id: 'v', kinds: ['video'] }));
    const queue = new JobQueue({ registry, budget: new Budget(usd(1)), sleep: async () => {} });
    const r = await runBatch(queue, { ...spec, ideas: ['núi'], expandWithText: true });
    expect(r.items[0]).toMatchObject({ ok: true, prompt: 'Scene: núi' });
  });
});

describe('quote follows the chosen strategy, and the run bills through the same provider', () => {
  // The expensive provider is registered FIRST: before the fix the quote always priced the
  // cheapest one while a 'priority' run billed the first-registered one (live: FLUX $0.0018
  // quoted, Nano Banana $0.04 billed; Veo Lite $0.30 quoted, Kling $0.50 billed).
  const registry = () =>
    new Registry()
      .register(mockProvider({ id: 'txt', kinds: ['text'], costPerCall: usd(0.01) }))
      .register(mockProvider({ id: 'v1', kinds: ['video'], costPerCall: usd(1) }))
      .register(mockProvider({ id: 'v2', kinds: ['video'], costPerCall: usd(0.4) }));

  it("under 'priority' the quote prices the first registered provider, not the cheapest", () => {
    const e = estimateBatch(registry(), { ...spec, expandWithText: true }, 'priority');
    expect(e.perItem).toBe(usd(1.01));
    expect(e.total).toBe(usd(3.03));
  });

  it("under 'cheapest' the quote picks the second-registered provider AND the run bills through it", async () => {
    const reg = registry();
    const e = estimateBatch(reg, { ...spec, expandWithText: true }, 'cheapest');
    expect(e.perItem).toBe(usd(0.41));
    const queue = new JobQueue({ registry: reg, budget: new Budget(usd(10)), strategy: 'cheapest', sleep: async () => {} });
    const r = await runBatch(queue, { ...spec, expandWithText: true });
    expect(r.items.every((i) => i.ok && i.video.provider === 'v2')).toBe(true);
    expect(r.spent).toBe(usd(1.23)); // 3 × ($0.40 video + $0.01 expansion)
  });

  it("under 'priority' the run bills through the first registered provider, like the quote", async () => {
    const reg = registry();
    const queue = new JobQueue({ registry: reg, budget: new Budget(usd(10)), strategy: 'priority', sleep: async () => {} });
    const r = await runBatch(queue, { ...spec, expandWithText: true });
    expect(r.items.every((i) => i.ok && i.video.provider === 'v1')).toBe(true);
    expect(r.spent).toBe(usd(3.03)); // 3 × ($1.00 video + $0.01 expansion)
  });

  it('when the quoted provider fails, the run still falls back to the next provider', async () => {
    const reg = new Registry()
      .register(mockProvider({ id: 'v-cheap', kinds: ['video'], costPerCall: usd(0.4), failFirst: 1, failWith: { retryable: false } }))
      .register(mockProvider({ id: 'v-next', kinds: ['video'], costPerCall: usd(1) }));
    const queue = new JobQueue({ registry: reg, budget: new Budget(usd(10)), strategy: 'cheapest', sleep: async () => {} });
    const r = await runBatch(queue, { ...spec, ideas: ['núi'] });
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({ ok: true, video: { provider: 'v-next' } });
    expect(r.spent).toBe(usd(1));
  });
});

describe('missing text provider means no expansion, not a failed batch', () => {
  it('quotes the media price only, with expansion on and zero text providers', () => {
    const registry = new Registry().register(mockProvider({ id: 'v', kinds: ['video'], costPerCall: usd(0.4) }));
    const e = estimateBatch(registry, { ...spec, expandWithText: true });
    expect(e.perItem).toBe(usd(0.4));
    expect(e.total).toBe(usd(1.2));
  });

  it('runs with the unexpanded ideas and spends media only', async () => {
    const registry = new Registry().register(mockProvider({ id: 'v', kinds: ['video'], costPerCall: usd(0.4) }));
    const queue = new JobQueue({ registry, budget: new Budget(usd(10)), sleep: async () => {} });
    const r = await runBatch(queue, { ...spec, ideas: ['núi'], expandWithText: true });
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({ ok: true, prompt: 'núi' });
    expect(r.spent).toBe(usd(0.4));
  });

  it('a chain batch with expansion on and zero text providers quotes still + clip only', () => {
    const registry = new Registry()
      .register(mockProvider({ id: 'img', kinds: ['image'], costPerCall: usd(0.04) }))
      .register(mockProvider({ id: 'vid', kinds: ['video'], costPerCall: usd(0.4) }));
    const e = estimateBatch(registry, { ideas: ['núi'], video: { durationSec: 8, aspect: '9:16', resolution: '720p' }, kind: 'chain', expandWithText: true });
    expect(e.perItem).toBe(usd(0.44));
  });

  it('a real text provider failure still fails the item instead of silently skipping expansion', async () => {
    const registry = new Registry()
      .register(mockProvider({ id: 't', kinds: ['text'], failFirst: 1, failWith: { retryable: false } }))
      .register(mockProvider({ id: 'v', kinds: ['video'], costPerCall: usd(0.4) }));
    const queue = new JobQueue({ registry, budget: new Budget(usd(10)), sleep: async () => {} });
    const r = await runBatch(queue, { ...spec, ideas: ['núi'], expandWithText: true });
    expect(r.items).toHaveLength(1);
    expect(r.items[0]!.ok).toBe(false);
    expect(r.spent).toBe(usd(0));
  });
});

const fail = (p: Promise<unknown>) => p.then(() => { throw new Error('expected a rejection'); }, (e: unknown) => e as { retryable: boolean });

describe('pollUntilDone', () => {
  it('polls until done', async () => {
    let n = 0;
    const v = await pollUntilDone(async () => (++n < 3 ? { done: false } : { done: true, value: 'ok' }), { intervalMs: 1, timeoutMs: 1000, sleep: async () => {} });
    expect(v).toBe('ok');
    expect(n).toBe(3);
  });
  it('times out as a retryable error', async () => {
    let t = 0;
    const err = await fail(pollUntilDone(async () => ({ done: false }), { intervalMs: 10, timeoutMs: 25, now: () => t, sleep: async (ms) => { t += ms; } }));
    expect(err.retryable).toBe(true);
  });
  it('a remote failure is permanent', async () => {
    const err = await fail(pollUntilDone(async () => ({ done: true, error: 'rejected' }), { intervalMs: 1, timeoutMs: 100, sleep: async () => {} }));
    expect(err.retryable).toBe(false);
  });
});
