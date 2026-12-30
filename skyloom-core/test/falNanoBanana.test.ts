import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { Budget, JobQueue, ProviderError, Registry, estimateBatch, falNanoBanana, nanoAspectRatio, runBatch, usd, validateReferenceImages, NANO_BANANA, NANO_BANANA_PRO } from '../src/index.ts';

let close: (() => Promise<void>) | undefined;
afterEach(async () => { await close?.(); close = undefined; });
interface Req { method: string; url: string; auth?: string; body: any }
async function serve(result: unknown = { images: [{ url: 'https://cdn/i.png', content_type: 'image/png' }] }, statusExtra: object = {}) {
  const log: Req[] = [];
  let origin = '';
  const server = createServer((rq, rs) => {
    let raw = '';
    rq.on('data', (d) => (raw += d));
    rq.on('end', () => {
      log.push({ method: rq.method!, url: rq.url!, auth: rq.headers.authorization, body: raw ? JSON.parse(raw) : undefined });
      rs.setHeader('content-type', 'application/json');
      if (rq.method === 'POST') rs.end(JSON.stringify({ request_id: 'r', status_url: `${origin}/m/requests/r/status`, response_url: `${origin}/m/requests/r/response` }));
      else if (rq.url!.endsWith('/status')) rs.end(JSON.stringify({ status: 'COMPLETED', ...statusExtra }));
      else rs.end(JSON.stringify(result));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  close = () => new Promise((r) => server.close(() => r()));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { origin, log };
}
const img = { kind: 'image', prompt: 'a cat', width: 576, height: 1024 } as const;
const mk = (baseUrl: string, extra = {}) => falNanoBanana({ id: 'nb', label: 'nano', apiKey: 'fal-secret', baseUrl, pollIntervalMs: 1, sleep: async () => {}, ...extra });
const smallPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

describe('falNanoBanana', () => {
  it('sends the T2I body to the classic endpoint and returns the first image', async () => {
    const s = await serve();
    const out = await mk(s.origin).run(img, new AbortController().signal);
    expect(out.media).toEqual({ url: 'https://cdn/i.png', mime: 'image/png' });
    expect(s.log[0]!.auth).toBe('Key fal-secret');
    expect(s.log[0]!.url).toBe('/fal-ai/nano-banana');
    expect(s.log[0]!.body).toEqual({ num_images: 1, aspect_ratio: '9:16', output_format: 'png', safety_tolerance: 4, prompt: 'a cat' });
  });
  it('Pro model costs $0.15/image and uses the pro endpoint', async () => {
    const s = await serve();
    const p = mk(s.origin, { model: NANO_BANANA_PRO.model });
    expect(p.estimate(img)).toBe(usd(0.15));
    await p.run(img, new AbortController().signal);
    expect(s.log[0]!.url).toBe('/fal-ai/nano-banana-pro');
  });
  it('classic model costs $0.0398/image', () => {
    expect(mk('http://x').estimate(img)).toBe(usd(0.0398));
    expect(mk('http://x').estimate({ kind: 'video', prompt: 'x', durationSec: 1, aspect: '16:9', resolution: '720p' })).toBe(0);
  });
  it('reference images switch to the /edit endpoint with image_urls', async () => {
    const s = await serve();
    await mk(s.origin).run({ ...img, imageUrls: [smallPng, 'https://example.com/ref1.jpg', 'https://example.com/ref2.jpg', 'https://example.com/ref3.jpg'] }, new AbortController().signal);
    expect(s.log[0]!.url).toBe('/fal-ai/nano-banana/edit');
    expect(s.log[0]!.body).toMatchObject({ image_urls: [smallPng, 'https://example.com/ref1.jpg', 'https://example.com/ref2.jpg', 'https://example.com/ref3.jpg'], prompt: 'a cat' }); // all 4 references sent, none dropped
  });
  it('Pro edit endpoint is used for Pro with references', async () => {
    const s = await serve();
    await mk(s.origin, { model: NANO_BANANA_PRO.model }).run({ ...img, imageUrls: [smallPng] }, new AbortController().signal);
    expect(s.log[0]!.url).toBe('/fal-ai/nano-banana-pro/edit');
  });
  it('extraInput overrides defaults but never the prompt', async () => {
    const s = await serve();
    await mk(s.origin, { extraInput: { output_format: 'jpeg', prompt: 'evil' } }).run(img, new AbortController().signal);
    expect(s.log[0]!.body).toMatchObject({ output_format: 'jpeg', prompt: 'a cat' });
  });
  it('an unknown model needs its own per-image price', () => {
    expect(() => mk('http://x', { model: 'other/model' })).toThrow(/no price known/);
    expect(mk('http://x', { model: 'other/model', usdPerImage: 0.02 }).estimate(img)).toBe(usd(0.02));
  });
  it('a COMPLETED-with-error status and a missing image are permanent failures', async () => {
    const e1 = await serve(undefined, { error: 'blocked' });
    expect(await mk(e1.origin).run(img, new AbortController().signal).catch((e) => e)).toMatchObject({ retryable: false, message: expect.stringContaining('blocked') });
    await close?.(); close = undefined;
    const e2 = await serve({ images: [] });
    const err = await mk(e2.origin).run(img, new AbortController().signal).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.retryable).toBe(false);
  });
  it('bad reference images fail locally, before any paid call', async () => {
    const s = await serve();
    const err = await mk(s.origin).run({ ...img, imageUrls: ['data:image/gif;base64,AAAA'] }, new AbortController().signal).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.retryable).toBe(false);
    expect(s.log).toHaveLength(0); // nothing was sent
  });
  it('aspect ratios map from the batch sizes', () => {
    expect(nanoAspectRatio(576, 1024)).toBe('9:16');
    expect(nanoAspectRatio(1024, 576)).toBe('16:9');
    expect(nanoAspectRatio(1024, 1024)).toBe('1:1');
    expect(nanoAspectRatio(800, 1000)).toBe('4:5');
  });
  it('listed prices match fal (2026-12-04)', () => {
    expect(NANO_BANANA.usdPerImage).toBe(0.0398);
    expect(NANO_BANANA_PRO.usdPerImage).toBe(0.15);
  });
});

describe('validateReferenceImages', () => {
  it('accepts data URIs and public https URLs', () => {
    expect(validateReferenceImages([smallPng])).toBeUndefined();
    expect(validateReferenceImages(['https://example.com/a.jpg', smallPng])).toBeUndefined();
  });
  it('rejects wrong formats, oversize images, too many, and http URLs', () => {
    expect(validateReferenceImages(['data:image/gif;base64,AAAA'])).toMatch(/jpg|png|webp/i);
    expect(validateReferenceImages(['http://example.com/a.jpg'])).toMatch(/https/);
    expect(validateReferenceImages(Array(15).fill(smallPng))).toMatch(/14/);
    expect(validateReferenceImages('not a list')).toBeTruthy();
    // A data URI whose decoded bytes exceed 50 MB.
    const big = `data:image/png;base64,${'A'.repeat(Math.ceil((50 * 1024 * 1024 * 4) / 3) + 4)}`;
    expect(validateReferenceImages([big])).toMatch(/50 MB/);
  });
});

describe('nano banana batches', () => {
  it('quote multiplies per-item × N images, expansion stays once per idea', async () => {
    const s = await serve();
    const reg = new Registry();
    reg.register(mk(s.origin));
    const spec = { ideas: ['a', 'b'], video: { durationSec: 5, aspect: '9:16' as const, resolution: '720p' as const }, kind: 'image' as const, noun: 'image', imagesPerIdea: 3 };
    const est = estimateBatch(reg, spec);
    expect(est.perItem).toBe(usd(0.0398 * 3));
    expect(est.total).toBe(usd(0.0398 * 3 * 2));
    expect(est.text).toContain('3 images per idea');
    const queue = new JobQueue({ registry: reg, budget: new Budget(usd(10)), strategy: 'cheapest', concurrency: 2, retry: { baseMs: 1 } });
    const { items } = await runBatch(queue, spec);
    expect(items).toHaveLength(6);
    expect(items.every((i) => i.ok)).toBe(true);
    expect(s.log.filter((r) => r.method === 'POST')).toHaveLength(6);
    expect(s.log.filter((r) => r.method === 'POST').map((r) => r.body.aspect_ratio)).toEqual(Array(6).fill('9:16'));
  });
  it('1 image per idea is the default and keeps the old quote shape', () => {
    const reg = new Registry();
    reg.register(mk('http://x'));
    const est = estimateBatch(reg, { ideas: ['a'], video: { durationSec: 5, aspect: '1:1' as const, resolution: '720p' as const }, kind: 'image' as const, noun: 'image' });
    expect(est.perItem).toBe(usd(0.0398));
    // formatUsd rounds amounts ≥ $0.01 to 2 decimals (existing behaviour, same as video quotes);
    // the micro-USD math underneath stays exact.
    expect(est.text).toBe('1 image × $0.04 ≈ $0.04');
  });
  it('10 images per idea quotes tenfold', () => {
    const reg = new Registry();
    reg.register(mk('http://x'));
    const est = estimateBatch(reg, { ideas: ['a'], video: { durationSec: 5, aspect: '1:1' as const, resolution: '720p' as const }, kind: 'image' as const, imagesPerIdea: 10 });
    expect(est.total).toBe(usd(0.398));
  });
  it('reference images ride on every image call of the batch', async () => {
    const s = await serve();
    const reg = new Registry();
    reg.register(mk(s.origin));
    const queue = new JobQueue({ registry: reg, budget: new Budget(usd(10)), strategy: 'cheapest', concurrency: 2, retry: { baseMs: 1 } });
    const { items } = await runBatch(queue, {
      ideas: ['a'], video: { durationSec: 5, aspect: '1:1' as const, resolution: '720p' as const },
      kind: 'image' as const, referenceImages: [smallPng],
    });
    expect(items.every((i) => i.ok)).toBe(true);
    expect(s.log.filter((r) => r.method === 'POST').map((r) => r.url)).toEqual(['/fal-ai/nano-banana/edit']);
  });
});
