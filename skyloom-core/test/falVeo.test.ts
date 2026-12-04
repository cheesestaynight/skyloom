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

const video = { kind: 'video', prompt: 'a cat', durationSec: 8, aspect: '9:16', resolution: '720p' } as const;
const queue = (resultBody: unknown = { video: { url: 'https://cdn/x.mp4' } }) => (r: Req, origin: string) => {
  if (r.method === 'POST') return { status: 200, body: { request_id: 'r1', status_url: `${origin}/m/requests/r1/status`, response_url: `${origin}/m/requests/r1`, cancel_url: `${origin}/m/requests/r1/cancel` } };
  if (r.url.endsWith('/status')) return { status: 200, body: { status: 'COMPLETED' } };
  return { status: 200, body: resultBody };
};
const mk = (baseUrl: string, extra = {}) => falVideo({ id: 'veo', label: 'veo', apiKey: 'fal-secret', model: 'fal-ai/veo3.1/lite', preset: 'veo-3.1-lite', baseUrl, pollIntervalMs: 1, sleep: async () => {}, ...extra });
const noPrice = (extra: object) => falVideo({ id: 'veo', label: 'veo', apiKey: 'k', baseUrl: 'http://x', ...extra } as any);

describe('veo presets', () => {
  it.each([
    ['veo-3.1-lite', 'fal-ai/veo3.1/lite', '/fal-ai/veo3.1/lite'],
    ['veo-3.1-fast', 'fal-ai/veo3.1/fast', '/fal-ai/veo3.1/fast'],
    ['veo-3.1-standard', 'fal-ai/veo3.1', '/fal-ai/veo3.1'],
  ] as const)('%s sends duration "8s", resolution, aspect_ratio and generate_audio: true by default', async (preset, model, url) => {
    const s = await serve(queue());
    const out = await mk(s.origin, { preset, model }).run(video, new AbortController().signal);
    expect(out.media).toEqual({ url: 'https://cdn/x.mp4', mime: 'video/mp4' });
    expect(s.log[0]!.url).toBe(url);
    expect(s.log[0]!.body).toEqual({ generate_audio: true, prompt: 'a cat', duration: '8s', aspect_ratio: '9:16', resolution: '720p' });
  });

  it('accepts the discrete durations 4/6/8 and rejects 5 and 7 locally, with 0 requests sent', async () => {
    const s = await serve(queue());
    for (const d of [4, 6, 8] as const) {
      await mk(s.origin).run({ ...video, durationSec: d }, new AbortController().signal);
    }
    expect(s.log.filter((r) => r.method === 'POST').map((r) => r.body.duration)).toEqual(['4s', '6s', '8s']);
    for (const d of [5, 7]) {
      const err = await mk(s.origin).run({ ...video, durationSec: d }, new AbortController().signal).catch((e) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect(err.retryable).toBe(false);
      expect(err.message).toMatch(/4, 6 or 8/);
    }
    expect(s.log.filter((r) => r.method === 'POST')).toHaveLength(3);
    expect(() => mk(s.origin).estimate({ ...video, durationSec: 5 })).toThrow(ProviderError);
  });

  it('rejects 1:1 locally, with 0 requests sent', async () => {
    const s = await serve(queue());
    const err = await mk(s.origin).run({ ...video, aspect: '1:1' }, new AbortController().signal).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.retryable).toBe(false);
    expect(err.message).toMatch(/16:9, 9:16/);
    expect(s.log).toHaveLength(0);
    expect(() => mk(s.origin).estimate({ ...video, aspect: '1:1' })).toThrow(ProviderError);
  });

  it('refuses image-to-video locally: a call carrying imageUrl fails with the step-3 message, 0 requests sent', async () => {
    const s = await serve(queue());
    const err = await mk(s.origin).run({ ...video, imageUrl: 'https://example.com/first.jpg' }, new AbortController().signal).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.retryable).toBe(false);
    expect(err.message).toMatch(/step 3/);
    expect(s.log).toHaveLength(0);
  });
});

describe('veo listed prices (fal.ai, re-checked 2026-12-04)', () => {
  // All 12 cells: 3 tiers × 2 resolutions × audio on/off. Audio is the default leg; silent via extraInput.
  const cells: Array<[string, string, '720p' | '1080p', boolean, number]> = [
    ['veo-3.1-lite', 'fal-ai/veo3.1/lite', '720p', true, 0.05], ['veo-3.1-lite', 'fal-ai/veo3.1/lite', '720p', false, 0.03],
    ['veo-3.1-lite', 'fal-ai/veo3.1/lite', '1080p', true, 0.08], ['veo-3.1-lite', 'fal-ai/veo3.1/lite', '1080p', false, 0.05],
    ['veo-3.1-fast', 'fal-ai/veo3.1/fast', '720p', true, 0.15], ['veo-3.1-fast', 'fal-ai/veo3.1/fast', '720p', false, 0.10],
    ['veo-3.1-fast', 'fal-ai/veo3.1/fast', '1080p', true, 0.15], ['veo-3.1-fast', 'fal-ai/veo3.1/fast', '1080p', false, 0.10],
    ['veo-3.1-standard', 'fal-ai/veo3.1', '720p', true, 0.40], ['veo-3.1-standard', 'fal-ai/veo3.1', '720p', false, 0.20],
    ['veo-3.1-standard', 'fal-ai/veo3.1', '1080p', true, 0.40], ['veo-3.1-standard', 'fal-ai/veo3.1', '1080p', false, 0.20],
  ];
  it.each(cells)('%s %s audio=%s costs $%s/s', (preset, model, resolution, audio, rate) => {
    const p = noPrice({ preset, model, ...(audio ? {} : { extraInput: { generate_audio: false } }) });
    expect(p.estimate({ ...video, resolution })).toBe(usd(8 * rate));
    expect(presetUsdPerSecond(falPreset(preset)!, model, audio ? undefined : { generate_audio: false }, resolution)).toBe(rate);
  });

  it('extraInput {generate_audio: false} switches to the silent leg without a manual price', () => {
    const silent = noPrice({ preset: 'veo-3.1-standard', model: 'fal-ai/veo3.1', extraInput: { generate_audio: false } });
    expect(silent.estimate({ ...video, resolution: '1080p' })).toBe(usd(8 * 0.2));
  });

  it('unknown model / changed model needs an explicit price at construction', () => {
    expect(() => noPrice({ preset: 'veo-3.1-lite', model: 'fal-ai/veo3.1/other' })).toThrow(/no price known/);
    expect(() => noPrice({ preset: 'veo-3.1-lite' })).toThrow(/no price known/);
    expect(noPrice({ preset: 'veo-3.1-lite', model: 'fal-ai/veo3.1/other', usdPerSecond: 0.07 }).estimate(video)).toBe(usd(8 * 0.07));
  });

  it('Lite has no 4K leg: a 4K resolution override via extraInput fails at construction, and a 4K call fails locally', () => {
    expect(() => noPrice({ preset: 'veo-3.1-lite', model: 'fal-ai/veo3.1/lite', extraInput: { resolution: '4k' } })).toThrow(/no price known/);
    expect(() => noPrice({ preset: 'veo-3.1-standard', model: 'fal-ai/veo3.1', extraInput: { resolution: '4k' } })).toThrow(/no price known/);
    expect(() => mk('http://x').estimate({ ...video, resolution: '4k' as any })).toThrow(ProviderError);
  });
});

