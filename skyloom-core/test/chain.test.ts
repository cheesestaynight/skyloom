import { describe, expect, it } from 'vitest';
import { Budget, JobQueue, Registry, estimateBatch, mockProvider, runBatch, stillImageUrl, usd, validateFirstFrameImage } from '../src/index.ts';
import type { Call } from '../src/index.ts';

const spec = { ideas: ['sóng biển', 'núi'], video: { durationSec: 8, aspect: '9:16', resolution: '720p' }, kind: 'chain' } as const;

describe('estimateBatch for chain batches', () => {
  it('sums image + video per idea and multiplies by the idea count', () => {
    const registry = new Registry()
      .register(mockProvider({ id: 'txt', kinds: ['text'], costPerCall: usd(0.01) }))
      .register(mockProvider({ id: 'img', kinds: ['image'], costPerCall: usd(0.04) }))
      .register(mockProvider({ id: 'vid', kinds: ['video'], costPerCall: usd(0.4) }));
    const e = estimateBatch(registry, { ...spec, expandWithText: true });
    expect(e.perItem).toBe(usd(0.45)); // 0.04 still + 0.40 clip + 0.01 expansion
    expect(e.total).toBe(usd(0.9));
    expect(e.text).toMatch(/2 image\+video pair/);
  });

  it('prices the video leg against image-to-video providers only', () => {
    // A text-to-video-only provider quotes the still but must not quote the clip: its estimate throws
    // on a call carrying imageUrl, so cheapest() skips it for the video leg.
    const t2v = mockProvider({ id: 't2v', kinds: ['video'], costPerCall: usd(0.1) });
    t2v.estimate = (c: Call) => {
      if (c.kind === 'video' && c.imageUrl) throw new Error('text-to-video only');
      return usd(0.1);
    };
    const registry = new Registry()
      .register(mockProvider({ id: 'img', kinds: ['image'], costPerCall: usd(0.04) }))
      .register(t2v)
      .register(mockProvider({ id: 'i2v', kinds: ['video'], costPerCall: usd(0.4) }));
    const e = estimateBatch(registry, spec);
    expect(e.perItem).toBe(usd(0.44)); // 0.04 + 0.40, not the 0.10 T2V quote
  });

  it('needs an image provider and a video provider that takes a first frame', () => {
    const registry = new Registry().register(mockProvider({ id: 'vid', kinds: ['video'], costPerCall: usd(0.4) }));
    expect(() => estimateBatch(registry, spec)).toThrow(/No provider registered for image/);
  });
});

describe('runBatch for chain batches', () => {
  it('runs the still first, then animates it with the still URL as the first frame', async () => {
    const img = mockProvider({ id: 'img', kinds: ['image'], costPerCall: usd(0.04) });
    const vid = mockProvider({ id: 'vid', kinds: ['video'], costPerCall: usd(0.4) });
    const seen: Call[] = [];
    const orig = vid.run.bind(vid);
    vid.run = async (c, s) => { seen.push(c); return orig(c, s); };
    const registry = new Registry().register(img).register(vid);
    const queue = new JobQueue({ registry, budget: new Budget(usd(10)), sleep: async () => {} });
    const r = await runBatch(queue, { ...spec, ideas: ['núi'] });
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({ ok: true });
    expect(r.spent).toBe(usd(0.44));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ kind: 'video', imageUrl: 'mock://img/1' });
    expect((r.items[0] as { image?: { output: { media?: { url?: string } } } }).image?.output.media?.url).toBe('mock://img/1');
  });

  it('an idea whose still fails reports the failure and sends 0 video requests', async () => {
    const img = mockProvider({ id: 'img', kinds: ['image'], costPerCall: usd(0.04), failFirst: 1, failWith: { retryable: false } });
    const vid = mockProvider({ id: 'vid', kinds: ['video'], costPerCall: usd(0.4) });
    const registry = new Registry().register(img).register(vid);
    const queue = new JobQueue({ registry, budget: new Budget(usd(10)), sleep: async () => {}, retry: { baseMs: 1 } });
    const r = await runBatch(queue, { ...spec, ideas: ['núi', 'biển'] });
    // The mock fails only its first call, so the first idea fails and the second runs end to end.
    expect(r.items.filter((i) => i.ok)).toHaveLength(1);
    expect(r.items.filter((i) => !i.ok)).toHaveLength(1);
    expect(r.items[0]!.ok).toBe(false);
    expect(vid.calls).toBe(1); // only the surviving idea's clip
    expect(r.spent).toBe(usd(0.44)); // only the surviving idea spent anything (the failed still is not billed: the queue releases its reservation)
  });

  it('a still that arrives inline as bytes becomes a data-URI first frame', () => {
    const bytes = new TextEncoder().encode('fake-png');
    expect(stillImageUrl({ provider: 'x', output: { media: { bytes, mime: 'image/png' } }, cost: 0, attempts: 1, failedAttempts: [] })).toBe(
      `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`,
    );
    expect(stillImageUrl({ provider: 'x', output: { media: { url: 'https://cdn/x.png', mime: 'image/png' } }, cost: 0, attempts: 1, failedAttempts: [] })).toBe('https://cdn/x.png');
    expect(stillImageUrl({ provider: 'x', output: {}, cost: 0, attempts: 1, failedAttempts: [] })).toBeUndefined();
  });
});

describe('validateFirstFrameImage', () => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  it('accepts a small data URI and a public https URL', () => {
    expect(validateFirstFrameImage(png)).toBeUndefined();
    expect(validateFirstFrameImage('https://cdn.example/first.jpg')).toBeUndefined();
  });
  it('rejects other data-URI types, http URLs, credentials in the URL and oversize data', () => {
    expect(validateFirstFrameImage('data:image/gif;base64,AAAA')).toMatch(/JPG, PNG or WEBP/);
    expect(validateFirstFrameImage('http://cdn.example/first.jpg')).toMatch(/https/);
    expect(validateFirstFrameImage('https://user:pw@cdn.example/first.jpg')).toMatch(/must not contain a username/);
    expect(validateFirstFrameImage('not a url')).toMatch(/https URL or image data/);
    expect(validateFirstFrameImage(42)).toMatch(/URL or image data/);
    const big = `data:image/png;base64,${'A'.repeat(Math.ceil((8 * 1024 * 1024 * 4) / 3) + 4)}`;
    expect(validateFirstFrameImage(big)).toMatch(/at most 8 MB/);
  });
});

describe('exact start frame + locked end frame', () => {
  const start = 'data:image/png;base64,START';
  const end = 'data:image/png;base64,END';
  it('exact chain never calls an image provider and passes start+end unchanged', async () => {
    const img = mockProvider({ id: 'img', kinds: ['image'], costPerCall: usd(0.04) });
    const vid = mockProvider({ id: 'vid', kinds: ['video'], costPerCall: usd(0.4) });
    const seen: Call[] = [];
    const orig = vid.run.bind(vid);
    vid.run = async (c, s) => { seen.push(c); return orig(c, s); };
    const registry = new Registry().register(img).register(vid);
    const e = estimateBatch(registry, { ...spec, ideas: ['x'], exactStartFrame: true, firstFrameImage: start, endFrameImage: end });
    expect(e.perItem).toBe(usd(0.4)); // clip only, no still leg
    const queue = new JobQueue({ registry, budget: new Budget(usd(10)), sleep: async () => {} });
    const r = await runBatch(queue, { ...spec, ideas: ['x'], exactStartFrame: true, firstFrameImage: start, endFrameImage: end });
    expect(r.items[0]).toMatchObject({ ok: true });
    expect(img.calls).toBe(0);
    expect(seen[0]).toMatchObject({ kind: 'video', imageUrl: start, endImageUrl: end });
  });
  it('exact chain without a start frame fails the item and sends no video request', async () => {
    const vid = mockProvider({ id: 'vid', kinds: ['video'], costPerCall: usd(0.4) });
    const registry = new Registry().register(vid);
    const queue = new JobQueue({ registry, budget: new Budget(usd(10)), sleep: async () => {} });
    const r = await runBatch(queue, { ...spec, ideas: ['x'], exactStartFrame: true });
    expect(r.items[0]).toMatchObject({ ok: false, error: expect.stringContaining('no start frame') });
    expect(vid.calls).toBe(0);
  });
});
