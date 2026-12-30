import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { ProviderError, falVideo, presetUsdPerSecond, usd } from '../src/index.ts';
import { falPreset } from '../src/providers/falPresets.ts';

let close: (() => Promise<void>) | undefined;
afterEach(async () => { await close?.(); close = undefined; });

interface Req { method: string; url: string; auth?: string; body: any }
async function serve(handler: (r: Req, origin: string) => { status: number; body: unknown }) {
  const log: Req[] = [];
  let origin = '';
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const r: Req = { method: req.method!, url: req.url!, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : undefined };
      log.push(r);
      const out = handler(r, origin);
      res.writeHead(out.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  close = () => new Promise((r) => server.close(() => r()));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { origin, log };
}

const frame = 'https://cdn.example/first.jpg';
const dataUri = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const video = { kind: 'video', prompt: 'a cat', durationSec: 8, aspect: '9:16', resolution: '720p', imageUrl: frame } as const;
const queue = (resultBody: unknown = { video: { url: 'https://cdn/x.mp4' } }) => (r: Req, origin: string) => {
  if (r.method === 'POST') return { status: 200, body: { request_id: 'r1', status_url: `${origin}/m/requests/r1/status`, response_url: `${origin}/m/requests/r1`, cancel_url: `${origin}/m/requests/r1/cancel` } };
  if (r.url.endsWith('/status')) return { status: 200, body: { status: 'COMPLETED' } };
  return { status: 200, body: resultBody };
};
const mk = (baseUrl: string, extra = {}) => falVideo({ id: 'i2v', label: 'i2v', apiKey: 'fal-secret', model: 'fal-ai/veo3.1/lite/image-to-video', preset: 'veo-3.1-lite-i2v', baseUrl, pollIntervalMs: 1, sleep: async () => {}, ...extra });
const noPrice = (extra: object) => falVideo({ id: 'i2v', label: 'i2v', apiKey: 'k', baseUrl: 'http://x', ...extra } as any);

describe('veo image-to-video presets', () => {
  it.each([
    ['veo-3.1-lite-i2v', 'fal-ai/veo3.1/lite/image-to-video', '/fal-ai/veo3.1/lite/image-to-video'],
    ['veo-3.1-fast-i2v', 'fal-ai/veo3.1/fast/image-to-video', '/fal-ai/veo3.1/fast/image-to-video'],
    ['veo-3.1-standard-i2v', 'fal-ai/veo3.1/image-to-video', '/fal-ai/veo3.1/image-to-video'],
  ] as const)('%s calls its own image-to-video endpoint with image_url, duration "8s", resolution and audio on', async (preset, model, url) => {
    const s = await serve(queue());
    const out = await mk(s.origin, { preset, model }).run(video, new AbortController().signal);
    expect(out.media).toEqual({ url: 'https://cdn/x.mp4', mime: 'video/mp4' });
    expect(s.log[0]!.url).toBe(url);
    expect(s.log[0]!.body).toEqual({ generate_audio: true, prompt: 'a cat', duration: '8s', aspect_ratio: '9:16', resolution: '720p', image_url: frame });
  });

  it('a base64 data URI passes through as image_url unchanged', async () => {
    const s = await serve(queue());
    await mk(s.origin).run({ ...video, imageUrl: dataUri }, new AbortController().signal);
    expect(s.log[0]!.body.image_url).toBe(dataUri);
  });

  it('refuses a text-to-video call locally: no first frame, 0 requests sent', async () => {
    const s = await serve(queue());
    const { imageUrl: _omit, ...t2v } = video;
    const err = await mk(s.origin).run(t2v, new AbortController().signal).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.retryable).toBe(false);
    expect(err.message).toMatch(/image-to-video only/);
    expect(s.log).toHaveLength(0);
    expect(() => mk(s.origin).estimate(t2v)).toThrow(ProviderError);
  });

  it('accepts the discrete durations 4/6/8 and rejects 5 locally, with 0 requests sent', async () => {
    const s = await serve(queue());
    for (const d of [4, 6, 8] as const) {
      await mk(s.origin).run({ ...video, durationSec: d }, new AbortController().signal);
    }
    expect(s.log.filter((r) => r.method === 'POST').map((r) => r.body.duration)).toEqual(['4s', '6s', '8s']);
    const err = await mk(s.origin).run({ ...video, durationSec: 5 }, new AbortController().signal).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.message).toMatch(/4, 6 or 8/);
    expect(s.log.filter((r) => r.method === 'POST')).toHaveLength(3);
  });
});

describe('veo image-to-video listed prices (fal.ai I2V pages, 2026-12-04)', () => {
  // Same table as T2V: 3 tiers × 2 resolutions × audio on/off. The Lite I2V page lists the prices on fal itself,
  // which also confirms the T2V Lite table the step-2 preset carried from secondary sources.
  const cells: Array<[string, string, '720p' | '1080p', boolean, number]> = [
    ['veo-3.1-lite-i2v', 'fal-ai/veo3.1/lite/image-to-video', '720p', true, 0.05], ['veo-3.1-lite-i2v', 'fal-ai/veo3.1/lite/image-to-video', '720p', false, 0.03],
    ['veo-3.1-lite-i2v', 'fal-ai/veo3.1/lite/image-to-video', '1080p', true, 0.08], ['veo-3.1-lite-i2v', 'fal-ai/veo3.1/lite/image-to-video', '1080p', false, 0.05],
    ['veo-3.1-fast-i2v', 'fal-ai/veo3.1/fast/image-to-video', '720p', true, 0.15], ['veo-3.1-fast-i2v', 'fal-ai/veo3.1/fast/image-to-video', '720p', false, 0.10],
    ['veo-3.1-fast-i2v', 'fal-ai/veo3.1/fast/image-to-video', '1080p', true, 0.15], ['veo-3.1-fast-i2v', 'fal-ai/veo3.1/fast/image-to-video', '1080p', false, 0.10],
    ['veo-3.1-standard-i2v', 'fal-ai/veo3.1/image-to-video', '720p', true, 0.40], ['veo-3.1-standard-i2v', 'fal-ai/veo3.1/image-to-video', '720p', false, 0.20],
    ['veo-3.1-standard-i2v', 'fal-ai/veo3.1/image-to-video', '1080p', true, 0.40], ['veo-3.1-standard-i2v', 'fal-ai/veo3.1/image-to-video', '1080p', false, 0.20],
  ];
  it.each(cells)('%s %s audio=%s costs $%s/s', (preset, model, resolution, audio, rate) => {
    const p = noPrice({ preset, model, ...(audio ? {} : { extraInput: { generate_audio: false } }) });
    expect(p.estimate({ ...video, resolution })).toBe(usd(8 * rate));
    expect(presetUsdPerSecond(falPreset(preset)!, model, audio ? undefined : { generate_audio: false }, resolution)).toBe(rate);
  });

  it('unknown model needs an explicit price at construction', () => {
    expect(() => noPrice({ preset: 'veo-3.1-lite-i2v', model: 'fal-ai/veo3.1/lite' })).toThrow(/no price known/);
  });
});

describe('kling image-to-video preset', () => {
  const kling = (baseUrl: string, extra = {}) => falVideo({ id: 'kling-i2v', label: 'kling i2v', apiKey: 'fal-secret', model: 'fal-ai/kling-video/v3/standard/image-to-video', preset: 'kling-v3-standard-i2v', baseUrl, pollIntervalMs: 1, sleep: async () => {}, ...extra });

  it('calls the separate image-to-video endpoint with start_image_url, no aspect_ratio or resolution, duration "5"', async () => {
    const s = await serve(queue());
    const out = await kling(s.origin).run({ ...video, durationSec: 5 }, new AbortController().signal);
    expect(out.media).toEqual({ url: 'https://cdn/x.mp4', mime: 'video/mp4' });
    expect(s.log[0]!.url).toBe('/fal-ai/kling-video/v3/standard/image-to-video');
    expect(s.log[0]!.body).toEqual({ generate_audio: false, prompt: 'a cat', duration: '5', start_image_url: frame });
  });

  it('a base64 data URI passes through as start_image_url unchanged', async () => {
    const s = await serve(queue());
    await kling(s.origin).run({ ...video, imageUrl: dataUri }, new AbortController().signal);
    expect(s.log[0]!.body.start_image_url).toBe(dataUri);
    expect(s.log[0]!.body).not.toHaveProperty('image_url');
  });

  it('prices $0.084/s silent and $0.126/s with audio, like T2V', () => {
    const silent = noPrice({ preset: 'kling-v3-standard-i2v', model: 'fal-ai/kling-video/v3/standard/image-to-video' });
    expect(silent.estimate(video)).toBe(usd(8 * 0.084));
    const audio = noPrice({ preset: 'kling-v3-standard-i2v', model: 'fal-ai/kling-video/v3/standard/image-to-video', extraInput: { generate_audio: true } });
    expect(audio.estimate(video)).toBe(usd(8 * 0.126));
  });

  it('accepts durations 3 to 15 and rejects 2 and 16 locally, with 0 requests sent for the rejects', async () => {
    const s = await serve(queue());
    await kling(s.origin).run({ ...video, durationSec: 3 }, new AbortController().signal);
    await kling(s.origin).run({ ...video, durationSec: 15 }, new AbortController().signal);
    expect(s.log.filter((r) => r.method === 'POST').map((r) => r.body.duration)).toEqual(['3', '15']);
    for (const d of [2, 16]) {
      const err = await kling(s.origin).run({ ...video, durationSec: d }, new AbortController().signal).catch((e) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect(err.retryable).toBe(false);
      expect(err.message).toMatch(/3 to 15/);
    }
    expect(s.log.filter((r) => r.method === 'POST')).toHaveLength(2);
  });

  it('refuses a text-to-video call locally: no first frame, 0 requests sent', async () => {
    const s = await serve(queue());
    const { imageUrl: _omit, ...t2v } = video;
    const err = await kling(s.origin).run(t2v, new AbortController().signal).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.message).toMatch(/image-to-video only/);
    expect(s.log).toHaveLength(0);
  });
});

describe('locked end frame', () => {
  const end = 'https://cdn.example/last.jpg';
  const kling = (baseUrl: string) => falVideo({ id: 'kling-i2v', label: 'kling i2v', apiKey: 'fal-secret', model: 'fal-ai/kling-video/v3/standard/image-to-video', preset: 'kling-v3-standard-i2v', baseUrl, pollIntervalMs: 1, sleep: async () => {} });
  it('Kling sends start_image_url + end_image_url', async () => {
    const s = await serve(queue());
    await kling(s.origin).run({ ...video, durationSec: 5, endImageUrl: end }, new AbortController().signal);
    expect(s.log[0]!.body).toMatchObject({ start_image_url: frame, end_image_url: end });
  });
  it('Veo I2V rejects an end frame locally, 0 requests, clear error', async () => {
    const s = await serve(queue());
    const err = await mk(s.origin).run({ ...video, endImageUrl: end }, new AbortController().signal).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.message).toMatch(/does not support a locked end frame/);
    expect(s.log).toHaveLength(0);
    expect(() => mk(s.origin).estimate({ ...video, endImageUrl: end })).toThrow(/locked end frame/);
  });
  it('Veo First + Last Frame sends first_frame_url + last_frame_url and requires both', async () => {
    const s = await serve(queue());
    const p = falVideo({ id: 'veo-fl', label: 'veo fl', apiKey: 'k', model: 'fal-ai/veo3.1/first-last-frame-to-video', preset: 'veo-3.1-first-last-frame', baseUrl: s.origin, pollIntervalMs: 1, sleep: async () => {} });
    await p.run({ ...video, endImageUrl: end }, new AbortController().signal);
    expect(s.log[0]!.url).toBe('/fal-ai/veo3.1/first-last-frame-to-video');
    expect(s.log[0]!.body).toMatchObject({ first_frame_url: frame, last_frame_url: end, duration: '8s' });
    expect(() => p.estimate(video)).toThrow(/needs both/);
  });
  it('generic fal shape rejects an end frame instead of dropping it', () => {
    const p = falVideo({ id: 'gen', label: 'gen', apiKey: 'k', model: 'vendor/model', usdPerSecond: 0.1, baseUrl: 'http://x' });
    expect(() => p.estimate({ ...video, endImageUrl: end })).toThrow(/would be dropped/);
  });
});
