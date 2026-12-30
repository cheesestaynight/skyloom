import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { falVideo, presetUsdPerSecond, usd } from '../src/index.ts';
import { falPreset, presetInput, presetUnservable } from '../src/providers/falPresets.ts';
import type { VideoCall } from '../src/types.ts';

let close: (() => Promise<void>) | undefined;
afterEach(async () => { await close?.(); close = undefined; });

const base: VideoCall = { kind: 'video', prompt: 'a cat walks, camera: slow push in', durationSec: 10, aspect: '9:16', resolution: '720p' };
const frame = 'https://cdn.example/first.jpg';
const refs = ['https://cdn.example/a.jpg', 'https://cdn.example/b.jpg', 'https://cdn.example/c.jpg', 'https://cdn.example/d.jpg'];

describe('Muse Video 2.0 presets (fal OpenAPI checked 2026-12-30)', () => {
  it('text-to-video body: prompt, numeric duration 4-30, 720p, aspect', () => {
    const p = falPreset('muse-video-2')!;
    expect(p.model).toBe('meta/muse-video-2/text-to-video');
    expect(presetInput(p, base)).toEqual({ prompt: base.prompt, duration: 10, aspect_ratio: '9:16', resolution: '720p' });
    expect(presetUnservable(p, { ...base, durationSec: 3 })).toMatch(/4 to 30/);
    expect(presetUnservable(p, { ...base, durationSec: 31 })).toMatch(/4 to 30/);
    expect(presetUnservable(p, { ...base, resolution: '1080p' })).toMatch(/720p/);
    expect(presetUnservable(p, { ...base, imageUrl: frame })).toMatch(/text-to-video only/);
  });

  it('image-to-video sends the exact uploaded image as image_url, no regeneration fields', () => {
    const p = falPreset('muse-video-2-i2v')!;
    expect(p.model).toBe('meta/muse-video-2/image-to-video');
    expect(presetInput(p, { ...base, imageUrl: frame })).toEqual({ prompt: base.prompt, duration: 10, aspect_ratio: '9:16', resolution: '720p', image_url: frame });
    expect(presetUnservable(p, base)).toMatch(/needs a first frame/);
  });

  it('reference-to-video sends every reference image as reference_image_urls (@Image1, ...)', () => {
    const p = falPreset('muse-video-2-reference')!;
    expect(p.model).toBe('meta/muse-video-2/reference-to-video');
    const call = { ...base, prompt: '@Image1 walks into @Image2', referenceImageUrls: refs };
    expect(presetInput(p, call)).toEqual({ prompt: call.prompt, duration: 10, aspect_ratio: '9:16', resolution: '720p', reference_image_urls: refs });
    expect(presetUnservable(p, base)).toMatch(/at least one reference image/);
    expect(presetUnservable(p, { ...call, imageUrl: frame })).toMatch(/not a first frame/);
  });

  it('reference images are never silently dropped by other presets', () => {
    const call = { ...base, referenceImageUrls: refs };
    expect(presetUnservable(falPreset('muse-video-2')!, call)).toMatch(/does not support reference images/);
    expect(presetUnservable(falPreset('kling-v3-standard')!, call)).toMatch(/does not support reference images/);
    expect(presetUnservable(falPreset('veo-3.1-lite-i2v')!, { ...call, imageUrl: frame, durationSec: 8 })).toMatch(/does not support reference images/);
  });

  it('locked end frame is blocked with a warning, never dropped (no end-frame field)', () => {
    const call = { ...base, imageUrl: frame, endImageUrl: 'https://cdn.example/last.jpg' };
    expect(presetUnservable(falPreset('muse-video-2-i2v')!, call)).toMatch(/does not support a locked end frame/);
    expect(presetUnservable(falPreset('muse-video-2-reference')!, { ...base, referenceImageUrls: refs, endImageUrl: call.endImageUrl })).toMatch(/does not support a locked end frame/);
  });

  it('quotes the standard $0.08/s (promo $0.04/s until Jan 1 2027 PT is not baked in)', () => {
    for (const id of ['muse-video-2', 'muse-video-2-i2v', 'muse-video-2-reference']) {
      const p = falPreset(id)!;
      expect(presetUsdPerSecond(p, p.model, undefined, '720p')).toBe(0.08);
    }
    const v = falVideo({ id: 'muse', label: 'Muse Video 2.0', apiKey: 'k', model: 'meta/muse-video-2/text-to-video', preset: 'muse-video-2', baseUrl: 'http://x' });
    expect(v.estimate(base)).toBe(usd(0.8));
    expect(() => v.estimate({ ...base, referenceImageUrls: refs })).toThrow(/does not support reference images/);
  });

  it('runs reference-to-video through the queue with the exact body', async () => {
    const log: Array<{ url: string; body: any }> = [];
    let origin = '';
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', () => {
        log.push({ url: req.url!, body: raw ? JSON.parse(raw) : undefined });
        const body = req.method === 'POST'
          ? { request_id: 'r1', status_url: `${origin}/m/requests/r1/status`, response_url: `${origin}/m/requests/r1`, cancel_url: `${origin}/m/requests/r1/cancel` }
          : req.url!.endsWith('/status') ? { status: 'COMPLETED' } : { video: { url: 'https://cdn/x.mp4' } };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    close = () => new Promise((r) => server.close(() => r()));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const v = falVideo({ id: 'muse-ref', label: 'Muse Video 2.0 (reference-to-video)', apiKey: 'k', model: 'meta/muse-video-2/reference-to-video', preset: 'muse-video-2-reference', baseUrl: origin, pollIntervalMs: 1, sleep: async () => {} });
    const out = await v.run({ ...base, prompt: '@Image1 waves', referenceImageUrls: refs }, new AbortController().signal);
    expect(out.media).toEqual({ url: 'https://cdn/x.mp4', mime: 'video/mp4' });
    expect(log[0]!.url).toBe('/meta/muse-video-2/reference-to-video');
    expect(log[0]!.body).toEqual({ prompt: '@Image1 waves', duration: 10, aspect_ratio: '9:16', resolution: '720p', reference_image_urls: refs });
  });
});
