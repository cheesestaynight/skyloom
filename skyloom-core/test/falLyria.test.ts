import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { Budget, JobQueue, ProviderError, Registry, estimateBatch, falLyria, findAudio, mockProvider, runBatch, usd, LYRIA_3_PRO } from '../src/index.ts';

let close: (() => Promise<void>) | undefined;
afterEach(async () => { await close?.(); close = undefined; });
interface Req { method: string; url: string; auth?: string; body: any }
async function serve(result: unknown = { audio: 'https://cdn/t.mp3' }, statusExtra: object = {}) {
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
const call = { kind: 'audio', prompt: 'upbeat ukulele, cheerful, no vocals' } as const;
const mk = (baseUrl: string, extra = {}) => falLyria({ id: 'lyria', label: 'lyria', apiKey: 'fal-secret', baseUrl, pollIntervalMs: 1, sleep: async () => {}, ...extra });

describe('falLyria', () => {
  it('sends just the prompt to the Lyria 3 Pro endpoint and returns the MP3 URL', async () => {
    const s = await serve();
    const out = await mk(s.origin).run(call, new AbortController().signal);
    expect(out.media).toEqual({ url: 'https://cdn/t.mp3', mime: 'audio/mpeg' });
    expect(s.log[0]!.auth).toBe('Key fal-secret');
    expect(s.log[0]!.url).toBe('/fal-ai/lyria3/pro');
    expect(s.log[0]!.body).toEqual({ prompt: 'upbeat ukulele, cheerful, no vocals' });
  });
  it('also reads the audio URL from a file object', async () => {
    const s = await serve({ audio: { url: 'https://cdn/t2.mp3' } });
    const out = await mk(s.origin).run(call, new AbortController().signal);
    expect(out.media).toEqual({ url: 'https://cdn/t2.mp3', mime: 'audio/mpeg' });
  });
  it('one track costs $0.08 flat, whatever the clip length', () => {
    expect(mk('http://x').estimate(call)).toBe(usd(0.08));
    expect(mk('http://x').estimate({ kind: 'video', prompt: 'x', durationSec: 8, aspect: '16:9', resolution: '720p' })).toBe(0);
  });
  it('extraInput overrides defaults but never the prompt', async () => {
    const s = await serve();
    await mk(s.origin, { extraInput: { enable_safety_checker: false, prompt: 'evil' } }).run(call, new AbortController().signal);
    expect(s.log[0]!.body).toMatchObject({ enable_safety_checker: false, prompt: 'upbeat ukulele, cheerful, no vocals' });
  });
  it('an unknown model needs its own per-track price', () => {
    expect(() => mk('http://x', { model: 'other/model' })).toThrow(/no price known/);
    expect(mk('http://x', { model: 'other/model', usdPerAudio: 0.04 }).estimate(call)).toBe(usd(0.04));
  });
  it('a COMPLETED-with-error status and a missing audio URL are permanent failures', async () => {
    const e1 = await serve(undefined, { error: 'blocked' });
    expect(await mk(e1.origin).run(call, new AbortController().signal).catch((e) => e)).toMatchObject({ retryable: false, message: expect.stringContaining('blocked') });
    await close?.(); close = undefined;
    const e2 = await serve({ audio: undefined });
    const err = await mk(e2.origin).run(call, new AbortController().signal).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.retryable).toBe(false);
  });
  it('listed price matches fal (2026-12-05)', () => {
    expect(LYRIA_3_PRO.model).toBe('fal-ai/lyria3/pro');
    expect(LYRIA_3_PRO.usdPerAudio).toBe(0.08);
  });
});

describe('findAudio', () => {
  it('reads a string URL and a file object, and nothing else', () => {
    expect(findAudio({ audio: 'https://cdn/t.mp3' })).toEqual({ url: 'https://cdn/t.mp3', mime: 'audio/mpeg' });
    expect(findAudio({ audio: { url: 'https://cdn/t.mp3' } })).toEqual({ url: 'https://cdn/t.mp3', mime: 'audio/mpeg' });
    expect(findAudio({})).toBeUndefined();
    expect(findAudio({ audio: { noUrl: true } })).toBeUndefined();
  });
});

describe('audio add-on batches', () => {
  const spec = { ideas: ['sóng biển', 'núi', 'phố cổ'], video: { durationSec: 8, aspect: '9:16', resolution: '720p' }, audio: { prompt: 'nhạc nền vui vẻ' } } as const;
  const registry = () =>
    new Registry()
      .register(mockProvider({ id: 'v', kinds: ['video'], costPerCall: usd(0.4) }))
      .register(mockProvider({ id: 'a', kinds: ['audio'], costPerCall: usd(0.08) }));

  it('quotes video + one track per idea, with the audio leg on its own line', () => {
    const e = estimateBatch(registry(), spec);
    expect(e.perItem).toBe(usd(0.48));
    expect(e.total).toBe(usd(1.44));
    expect(e.audio).toEqual({ perItem: usd(0.08), total: usd(0.24), text: expect.stringContaining('Lyria background music') });
    expect(e.text).toBe('3 video × $0.48 ≈ $1.44');
  });
  it('without an audio provider, asking for music fails the quote instead of running silent', () => {
    const reg = new Registry().register(mockProvider({ id: 'v', kinds: ['video'], costPerCall: usd(0.4) }));
    expect(() => estimateBatch(reg, spec)).toThrow(/No provider registered for audio/);
  });
  it('without audio asked for, the quote is unchanged and has no audio line', () => {
    const e = estimateBatch(registry(), { ideas: ['a'], video: { durationSec: 8, aspect: '9:16', resolution: '720p' } });
    expect(e.perItem).toBe(usd(0.4));
    expect(e.audio).toBeUndefined();
  });
  it('runs one track per idea after the clip, and the spend counts both legs', async () => {
    const reg = registry();
    const queue = new JobQueue({ registry: reg, budget: new Budget(usd(10)), sleep: async () => {} });
    const { items, spent } = await runBatch(queue, spec);
    expect(items).toHaveLength(3);
    expect(items.every((i) => i.ok && i.audio?.provider === 'a' && i.audio.cost === usd(0.08))).toBe(true);
    expect(spent).toBe(usd(1.44));
  });
  it('DECIDED: an audio failure never fails the item — the clip succeeds and records the audio error', async () => {
    const reg = new Registry()
      .register(mockProvider({ id: 'v', kinds: ['video'], costPerCall: usd(0.4) }))
      .register(mockProvider({ id: 'a', kinds: ['audio'], costPerCall: usd(0.08), failFirst: 1, failWith: { retryable: false } }));
    const queue = new JobQueue({ registry: reg, budget: new Budget(usd(10)), sleep: async () => {} });
    const { items, spent } = await runBatch(queue, { ...spec, ideas: ['núi'] });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ ok: true, video: { provider: 'v' } });
    expect(items[0]!.ok && items[0]!.audio).toBeUndefined();
    expect(items[0]!.ok && items[0]!.audioError).toMatch(/mock a failure/);
    expect(spent).toBe(usd(0.4)); // video only: the failed track is never billed
  });
  it('no track is bought for a clip that failed', async () => {
    const audio = mockProvider({ id: 'a', kinds: ['audio'], costPerCall: usd(0.08) });
    const reg = new Registry()
      .register(mockProvider({ id: 'v', kinds: ['video'], costPerCall: usd(0.4), failFirst: 1, failWith: { retryable: false } }))
      .register(audio);
    const queue = new JobQueue({ registry: reg, budget: new Budget(usd(10)), sleep: async () => {} });
    const { items, spent } = await runBatch(queue, { ...spec, ideas: ['núi'] });
    expect(items[0]!.ok).toBe(false);
    expect(audio.calls).toBe(0);
    expect(spent).toBe(usd(0));
  });
  it('a chain batch with audio pays still + clip + track, all three legs', async () => {
    const reg = new Registry()
      .register(mockProvider({ id: 'img', kinds: ['image'], costPerCall: usd(0.04) }))
      .register(mockProvider({ id: 'vid', kinds: ['video'], costPerCall: usd(0.4) }))
      .register(mockProvider({ id: 'a', kinds: ['audio'], costPerCall: usd(0.08) }));
    const e = estimateBatch(reg, { ideas: ['núi'], video: { durationSec: 8, aspect: '9:16', resolution: '720p' }, kind: 'chain', audio: { prompt: 'nhạc nền vui vẻ' } });
    expect(e.perItem).toBe(usd(0.52));
    expect(e.audio?.total).toBe(usd(0.08));
    const queue = new JobQueue({ registry: reg, budget: new Budget(usd(10)), sleep: async () => {} });
    const { items, spent } = await runBatch(queue, { ideas: ['núi'], video: { durationSec: 8, aspect: '9:16', resolution: '720p' }, kind: 'chain', audio: { prompt: 'nhạc nền vui vẻ' } });
    expect(items[0]).toMatchObject({ ok: true, audio: { provider: 'a' } });
    expect(spent).toBe(usd(0.52));
  });
});
