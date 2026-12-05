import { describe, expect, it } from 'vitest';
import { Budget, JobQueue, NoProviderError, Registry, estimateBatch, falImage, falNanoBanana, falVideo, mockProvider, pollUntilDone, runBatch, usd } from '../src/index.ts';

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

describe('pinned provider (fix round 2)', () => {
  const veoSpec = { ideas: ['mèo'], video: { durationSec: 8, aspect: '9:16', resolution: '1080p' } } as const;
  const veoAudio = () => falVideo({ id: 'veo-audio', label: 'Veo Lite', apiKey: 'k', model: 'fal-ai/veo3.1/lite', preset: 'veo-3.1-lite', baseUrl: 'http://127.0.0.1:1', pollIntervalMs: 1, sleep: async () => {} });
  const veoSilent = () => falVideo({ id: 'veo-silent', label: 'Veo Lite (không tiếng)', apiKey: 'k', model: 'fal-ai/veo3.1/lite', preset: 'veo-3.1-lite', baseUrl: 'http://127.0.0.1:1', extraInput: { generate_audio: false }, pollIntervalMs: 1, sleep: async () => {} });
  const cheapKling = () => falVideo({ id: 'kling', label: 'Kling', apiKey: 'k', model: 'fal-ai/kling-video/v3/standard/text-to-video', preset: 'kling-v3-standard', baseUrl: 'http://127.0.0.1:1', usdPerSecond: 0.01, pollIntervalMs: 1, sleep: async () => {} });
  const veoRegistry = () => new Registry().register(veoAudio()).register(veoSilent()).register(cheapKling());

  it('audio selection quotes $0.64 pinned to Veo Lite audio, $0.40 pinned to the silent entry', () => {
    expect(estimateBatch(veoRegistry(), { ...veoSpec, provider: 'veo-audio' }).total).toBe(usd(0.64));
    expect(estimateBatch(veoRegistry(), { ...veoSpec, provider: 'veo-silent' }).total).toBe(usd(0.40));
  });

  it('unpinned cheapest still quotes the cheapest provider, not the pinned one', () => {
    expect(estimateBatch(veoRegistry(), veoSpec).total).toBe(usd(0.08)); // Kling at $0.01/s
  });

  it('an unknown pinned id throws NoProviderError instead of falling through to the cheapest', () => {
    expect(() => estimateBatch(veoRegistry(), { ...veoSpec, provider: 'ghost' })).toThrow(NoProviderError);
  });

  it('a pinned provider that cannot serve the call throws instead of falling through', () => {
    // Veo only makes 4/6/8 s clips: a 5 s batch pinned to Veo must fail, not quote Kling.
    expect(() => estimateBatch(veoRegistry(), { ...veoSpec, video: { durationSec: 5, aspect: '9:16', resolution: '1080p' }, provider: 'veo-audio' })).toThrow(NoProviderError);
  });

  it('Pro is selectable: an image batch pinned to Pro quotes $0.15 even though FLUX and classic are cheaper', () => {
    const reg = new Registry()
      .register(falImage({ id: 'flux', label: 'FLUX', apiKey: 'k', baseUrl: 'http://127.0.0.1:1' }))
      .register(falNanoBanana({ id: 'classic', label: 'Classic', apiKey: 'k', model: 'fal-ai/nano-banana', baseUrl: 'http://127.0.0.1:1' }))
      .register(falNanoBanana({ id: 'pro', label: 'Pro', apiKey: 'k', model: 'fal-ai/nano-banana-pro', baseUrl: 'http://127.0.0.1:1' }));
    const spec = { ideas: ['mèo'], video: { durationSec: 8, aspect: '9:16', resolution: '720p' }, kind: 'image', provider: 'pro' } as const;
    expect(estimateBatch(reg, spec).total).toBe(usd(0.15));
    expect(estimateBatch(reg, { ...spec, provider: undefined }).total).toBe(1769); // unpinned cheapest is FLUX: 576×1024 px × $0.003/MP
  });

  it('a pinned image run bills the pinned provider, not the cheapest', async () => {
    const reg = new Registry()
      .register(mockProvider({ id: 'flux', kinds: ['image'], costPerCall: usd(0.0018) }))
      .register(mockProvider({ id: 'classic', kinds: ['image'], costPerCall: usd(0.0398) }))
      .register(mockProvider({ id: 'pro', kinds: ['image'], costPerCall: usd(0.15) }));
    const queue = new JobQueue({ registry: reg, budget: new Budget(usd(10)), strategy: 'cheapest', provider: 'pro', sleep: async () => {} });
    const r = await runBatch(queue, { ideas: ['mèo'], video: { durationSec: 8, aspect: '9:16', resolution: '720p' }, kind: 'image', provider: 'pro' });
    expect(r.items[0]).toMatchObject({ ok: true, video: { provider: 'pro' } });
    expect(r.spent).toBe(usd(0.15));
  });

  it('a chain pins the video leg only: the still still follows the strategy', () => {
    const reg = new Registry()
      .register(mockProvider({ id: 'img-cheap', kinds: ['image'], costPerCall: usd(0.01) }))
      .register(mockProvider({ id: 'img-pricey', kinds: ['image'], costPerCall: usd(0.04) }))
      .register(mockProvider({ id: 'veo', kinds: ['video'], costPerCall: usd(0.64) }))
      .register(mockProvider({ id: 'kling', kinds: ['video'], costPerCall: usd(0.08) }));
    const e = estimateBatch(reg, { ideas: ['mèo'], video: { durationSec: 8, aspect: '9:16', resolution: '1080p' }, kind: 'chain', provider: 'veo' });
    expect(e.perItem).toBe(usd(0.65)); // cheapest still $0.01 + pinned video $0.64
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
