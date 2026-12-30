import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SkyloomService, validateBatch, validateDraft, validateProvider } from '../src/service.ts';
import type { ConfigStore, KeyStore } from '../src/service.ts';
import type { BatchRequest, DraftRequest, ProviderConfig, ProviderInput } from '../src/shared/api.ts';
import { memoryLedgerStore, usd } from 'skyloom-core';
import { memoryQueueStore, newJobId } from '../src/batchQueue.ts';
import type { QueueJob } from '../src/shared/api.ts';
import { jsonLedgerStore, jsonPendingStore, jsonQueueStore } from '../electron/stores.ts';

const memory = () => {
  let cfg: ProviderConfig[] = [];
  const keys = new Map<string, string>();
  const config: ConfigStore = { load: async () => cfg, save: async (l) => { cfg = l; } };
  const keyStore: KeyStore = { get: async (id) => keys.get(id), set: async (id, k) => { keys.set(id, k); }, delete: async (id) => { keys.delete(id); } };
  return { config, keyStore, keys, get cfg() { return cfg; } };
};
const req = (over: Partial<BatchRequest> = {}): BatchRequest => ({ ideas: ['a', 'b', 'c'], durationSec: 8, aspect: '9:16', resolution: '720p', expandWithText: false, budgetUsd: 10, strategy: 'cheapest', ...over });
const prov = (over: Partial<ProviderInput> = {}): ProviderInput => ({ id: 'nim', label: 'NIM', kind: 'openai-compat-text', baseUrl: 'https://example.com/v1', model: 'm', apiKey: 'sk-secret', ...over });

describe('validation', () => {
  it('requires https except loopback and rejects credentials in the URL', () => {
    expect(validateProvider(prov({ baseUrl: 'http://example.com/v1' }))).toBeTruthy();
    expect(validateProvider(prov({ baseUrl: 'http://127.0.0.1:8000/v1' }))).toBeUndefined();
    expect(validateProvider(prov({ baseUrl: 'https://user:pw@example.com/v1' }))).toBeTruthy();
    expect(validateProvider(prov({ baseUrl: 'not a url' }))).toBeTruthy();
  });
  it('rejects bad ids, empty keys and negative prices', () => {
    expect(validateProvider(prov({ id: 'Bad Id' }))).toBeTruthy();
    expect(validateProvider(prov({ apiKey: ' ' }))).toBeTruthy();
    expect(validateProvider(prov({ usdPerMillionIn: -1 }))).toBeTruthy();
  });
  it('bounds batch size, idea length, duration and budget', () => {
    expect(validateBatch(req({ ideas: [] }))).toBeTruthy();
    expect(validateBatch(req({ ideas: Array(501).fill('x') }))).toBeTruthy();
    expect(validateBatch(req({ ideas: ['x'.repeat(2001)] }))).toBeTruthy();
    expect(validateBatch(req({ durationSec: 0 }))).toBeTruthy();
    expect(validateBatch(req({ budgetUsd: -1 }))).toBeTruthy();
    expect(validateBatch(req())).toBeUndefined();
  });
});

describe('providers', () => {
  it('never returns the key and keeps it in the key store only', async () => {
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config });
    expect((await s.saveProvider(prov())).ok).toBe(true);
    expect(JSON.stringify(await s.listProviders())).not.toContain('sk-secret');
    expect(JSON.stringify(m.cfg)).not.toContain('sk-secret');
    expect(m.keys.get('nim')).toBe('sk-secret');
  });
  it('reports a key-store failure as an error result and creates no provider entry', async () => {
    const m = memory();
    const failing: KeyStore = { ...m.keyStore, set: async () => { throw new Error('no keyring'); } };
    const s = new SkyloomService({ keys: failing, config: m.config });
    expect(await s.saveProvider(prov())).toEqual({ ok: false, error: 'no keyring' });
    expect(await s.listProviders()).toEqual([]);
  });
  it('removing a provider deletes its key too', async () => {
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config });
    await s.saveProvider(prov());
    await s.removeProvider('nim');
    expect(m.keys.size).toBe(0);
    expect(await s.listProviders()).toEqual([]);
  });
});

describe('batches', () => {
  it('without demo mode and no video provider, says so instead of inventing one', async () => {
    const s = new SkyloomService({ ...(({ keyStore, config }) => ({ keys: keyStore, config }))(memory()) });
    const e = await s.estimate(req());
    expect(e.ok).toBe(false);
  });

  it('demo mode runs a whole batch, retries the first failure, and reports spend', async () => {
    const m = memory();
    const events: string[] = [];
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, demo: true, demoDelayMs: 1, retryBaseMs: 1, onEvent: (e) => events.push(e.type) });
    const e = await s.estimate(req({ ideas: ['a', 'b'] }));
    expect(e.ok && e.total).toBe(100_000); // 2 × $0.05
    const out = await s.run(req({ ideas: ['a', 'b'] }));
    if ('error' in out) throw new Error(out.error);
    expect(out.items.every((i) => i.ok)).toBe(true);
    expect(out.spentMicro).toBe(100_000);
    expect(events).toContain('retry'); // demo video provider fails its first call on purpose
  });

  it('stops at the budget cap instead of overspending', async () => {
    const s = new SkyloomService({ ...(({ keyStore, config }) => ({ keys: keyStore, config }))(memory()), demo: true, demoDelayMs: 1, retryBaseMs: 1 });
    const out = await s.run(req({ ideas: ['a', 'b', 'c', 'd'], budgetUsd: 0.1 }));
    if ('error' in out) throw new Error(out.error);
    expect(out.items.filter((i) => i.ok)).toHaveLength(2);
    expect(out.spentMicro).toBeLessThanOrEqual(100_000);
  });

  it('a second run waits in the queue instead of failing, and cancelling the first lets it run', async () => {
    const s = new SkyloomService({ ...(({ keyStore, config }) => ({ keys: keyStore, config }))(memory()), demo: true, demoDelayMs: 50, retryBaseMs: 1 });
    const first = s.run(req({ ideas: ['a', 'b', 'c', 'd', 'e', 'f'] }));
    await new Promise((r) => setTimeout(r, 10));
    const second = s.run(req());
    await new Promise((r) => setTimeout(r, 10));
    expect((await s.listQueue()).map((j) => j.status)).toEqual(['running', 'queued']);
    await s.cancel();
    const out = await first;
    expect('cancelled' in out && out.cancelled).toBe(true);
    const out2 = await second;
    if ('error' in out2) throw new Error(out2.error);
    expect(out2.items.every((i) => i.ok)).toBe(true);
  });

  it('a first-frame batch stores only the Library reference in the queue, not the inline image', async () => {
    const m = memory();
    const store = memoryQueueStore();
    const frame = `data:image/jpeg;base64,${'a'.repeat(4000)}`; // stands in for the ~2 MB data URI the Library read returns
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, demo: true, demoDelayMs: 1, retryBaseMs: 1, queue: store, firstFrameReader: async () => ({ ok: true, dataUri: frame }) });
    const out = await s.run(req({ ideas: ['a'], firstFrameRef: { runId: '2026-12-05T01-43-31-061Z', file: 'images/001.jpg' } }));
    if ('error' in out) throw new Error(out.error);
    expect(out.items.every((i) => i.ok)).toBe(true); // the worker still resolves the frame at run time
    expect(store.jobs).toHaveLength(1);
    const stored = store.jobs[0]!;
    expect(stored.request.firstFrameRef).toEqual({ runId: '2026-12-05T01-43-31-061Z', file: 'images/001.jpg' });
    expect(stored.request.firstFrameImage).toBeUndefined();
    expect(JSON.stringify(stored).length).toBeLessThan(2000); // no ~2 MB data URI in queue.json
  });
});

describe('real text provider path', () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => { await close?.(); close = undefined; });
  it('uses the saved key to call the provider and feeds its text to the video step', async () => {
    let auth: string | undefined;
    const server = createServer((rq, rs) => { auth = rq.headers.authorization; rs.setHeader('content-type', 'application/json'); rs.end(JSON.stringify({ choices: [{ message: { content: 'cảnh chi tiết' } }] })); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    close = () => new Promise((r) => server.close(() => r()));
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, demo: true, demoDelayMs: 1, retryBaseMs: 1 });
    await s.saveProvider(prov({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` }));
    const out = await s.run(req({ ideas: ['núi'], expandWithText: true }));
    if ('error' in out) throw new Error(out.error);
    expect(auth).toBe('Bearer sk-secret');
    expect(out.items[0]).toMatchObject({ ok: true, prompt: 'cảnh chi tiết' });
  });
});

describe('fal video provider', () => {
  const fal = (over: Partial<ProviderInput> = {}): ProviderInput => ({ id: 'fal-wan', label: 'fal', kind: 'fal-video', baseUrl: '', model: 'vendor/model', usdPerSecond: 0.1, apiKey: 'fal-secret', ...over });
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => { await close?.(); close = undefined; });

  it('validates: price is required, kind is checked, empty address means the https default', () => {
    expect(validateProvider(fal())).toBeUndefined();
    const { usdPerSecond: _omit, ...noPrice } = fal();
    expect(validateProvider(noPrice)).toMatch(/price per second/);
    expect(validateProvider(fal({ kind: 'nope' as any }))).toMatch(/Provider type/);
    expect(validateProvider(fal({ baseUrl: 'http://example.com' }))).toMatch(/https/);
    expect(validateProvider(fal({ extraInput: [] as any }))).toMatch(/JSON/);
  });

  it('a preset with listed prices needs no price; changing the model does, enabling Kling audio does not', async () => {
    const { usdPerSecond: _u, ...base } = fal();
    const wan = { ...base, preset: 'wan-v2.7', model: 'fal-ai/wan/v2.7/text-to-video' };
    expect(validateProvider(wan)).toBeUndefined();
    expect(validateProvider({ ...wan, model: 'fal-ai/wan/v2.7/other' })).toMatch(/price/);
    const kling = { ...base, preset: 'kling-v3-standard', model: 'fal-ai/kling-video/v3/standard/text-to-video' };
    expect(validateProvider(kling)).toBeUndefined();
    // Audio-on Kling is priced from the preset ($0.126/s), so no manual price is needed for it either.
    expect(validateProvider({ ...kling, extraInput: { generate_audio: true } })).toBeUndefined();
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config });
    await s.saveProvider(wan);
    expect(await s.estimate(req({ durationSec: 5, resolution: '1080p' }))).toMatchObject({ ok: true, perItem: 750_000 }); // 5 s × $0.15
  });

  it('stores the default address, keeps the key out of config, and shows up as the only video provider', async () => {
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, demo: true, demoDelayMs: 1 });
    expect((await s.saveProvider(fal())).ok).toBe(true);
    expect(m.cfg[0]).toMatchObject({ kind: 'fal-video', baseUrl: 'https://queue.fal.run', usdPerSecond: 0.1 });
    expect(JSON.stringify(m.cfg)).not.toContain('fal-secret');
    const est = await s.estimate(req({ ideas: ['a'], durationSec: 5 }));
    expect(est).toMatchObject({ ok: true, perItem: 500_000 }); // 5 s × $0.10, not the demo provider's price
  });

  it('runs a batch against a fake fal queue and charges seconds × price', async () => {
    const seen: { auth?: string; body?: any }[] = [];
    let origin = '';
    const server = createServer((rq, rs) => {
      let raw = '';
      rq.on('data', (d) => (raw += d));
      rq.on('end', () => {
        rs.setHeader('content-type', 'application/json');
        if (rq.method === 'POST') {
          seen.push({ auth: rq.headers.authorization, body: JSON.parse(raw) });
          rs.end(JSON.stringify({ request_id: 'r', status_url: `${origin}/v/m/requests/r/status`, response_url: `${origin}/v/m/requests/r` }));
        } else if (rq.url!.endsWith('/status')) rs.end(JSON.stringify({ status: 'COMPLETED' }));
        else rs.end(JSON.stringify({ video: { url: 'https://cdn.example/v.mp4' } }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    close = () => new Promise((r) => server.close(() => r()));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, retryBaseMs: 1, pollIntervalMs: 1 });
    await s.saveProvider(fal({ baseUrl: origin, model: 'v/m', extraInput: { seed: 7 } }));
    const out = await s.run(req({ ideas: ['núi'], durationSec: 5 }));
    if ('error' in out) throw new Error(out.error);
    expect(out.items[0]).toMatchObject({ ok: true, provider: 'fal-wan', mediaUrl: 'https://cdn.example/v.mp4' });
    expect(out.spentMicro).toBe(500_000);
    expect(seen[0]!.auth).toBe('Key fal-secret');
    expect(seen[0]!.body).toMatchObject({ prompt: 'núi', duration: 5, seed: 7 });
  });

  it('with expansion on and no text provider, the batch runs with the original idea instead of failing', async () => {
    const seen: { body?: any }[] = [];
    let origin = '';
    const server = createServer((rq, rs) => {
      let raw = '';
      rq.on('data', (d) => (raw += d));
      rq.on('end', () => {
        rs.setHeader('content-type', 'application/json');
        if (rq.method === 'POST') {
          seen.push({ body: JSON.parse(raw) });
          rs.end(JSON.stringify({ request_id: 'r', status_url: `${origin}/v/m/requests/r/status`, response_url: `${origin}/v/m/requests/r` }));
        } else if (rq.url!.endsWith('/status')) rs.end(JSON.stringify({ status: 'COMPLETED' }));
        else rs.end(JSON.stringify({ video: { url: 'https://cdn.example/v.mp4' } }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    close = () => new Promise((r) => server.close(() => r()));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, retryBaseMs: 1, pollIntervalMs: 1 });
    await s.saveProvider(fal({ baseUrl: origin, model: 'v/m' }));
    const out = await s.run(req({ ideas: ['núi'], durationSec: 5, expandWithText: true }));
    if ('error' in out) throw new Error(out.error);
    expect(out.items[0]).toMatchObject({ ok: true, provider: 'fal-wan', prompt: 'núi' });
    expect(out.spentMicro).toBe(500_000); // video only: 5 s × $0.10, no expansion cost
    expect(seen[0]!.body).toMatchObject({ prompt: 'núi' });
  });

  it('presets: rejects unknown ids and refuses a clip length the model cannot make, before spending anything', async () => {
    expect(validateProvider(fal({ preset: 'nope' }))).toMatch(/preset/);
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config });
    await s.saveProvider(fal({ preset: 'kling-v3-standard' }));
    expect(await s.estimate(req({ durationSec: 2 }))).toMatchObject({ ok: false, error: expect.stringContaining('3 to 15') });
    expect(await s.run(req({ durationSec: 20 }))).toMatchObject({ error: expect.stringContaining('3 to 15') });
    expect(await s.estimate(req({ durationSec: 8 }))).toMatchObject({ ok: true });
  });
});

describe('veo video provider', () => {
  const base: ProviderInput = { id: 'fal-veo', label: 'veo', kind: 'fal-video', baseUrl: '', model: 'fal-ai/veo3.1/lite', apiKey: 'fal-secret' };
  const lite = (over: Partial<ProviderInput> = {}): ProviderInput => ({ ...base, id: 'veo-lite', label: 'Veo 3.1 Lite', preset: 'veo-3.1-lite', ...over });
  const fast = (over: Partial<ProviderInput> = {}): ProviderInput => ({ ...base, id: 'veo-fast', label: 'Veo 3.1 Fast', preset: 'veo-3.1-fast', model: 'fal-ai/veo3.1/fast', ...over });
  const kling = (over: Partial<ProviderInput> = {}): ProviderInput => ({ ...base, id: 'kling', label: 'Kling', preset: 'kling-v3-standard', model: 'fal-ai/kling-video/v3/standard/text-to-video', ...over });

  it('listed prices need no price; wrong model needs one; silent extraInput is still listed', async () => {
    expect(validateProvider(lite())).toBeUndefined();
    expect(validateProvider(fast())).toBeUndefined();
    expect(validateProvider(lite({ model: 'fal-ai/veo3.1/other' }))).toMatch(/price/);
    expect(validateProvider(lite({ extraInput: { generate_audio: false } }))).toBeUndefined();
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config });
    expect((await s.saveProvider(lite())).ok).toBe(true);
    expect(await s.estimate(req({ ideas: ['a'], durationSec: 8, resolution: '720p' }))).toMatchObject({ ok: true, perItem: 400_000 }); // 8 s × $0.05 audio
    expect(await s.estimate(req({ ideas: ['a'], durationSec: 8, resolution: '1080p' }))).toMatchObject({ ok: true, perItem: 640_000 }); // 8 s × $0.08 audio
  });

  it('duration/aspect rules: 5 s and 1:1 rejected for Veo-only; Kling+Veo passes at 5 s and quotes Kling', async () => {
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config });
    await s.saveProvider(lite());
    expect(await s.estimate(req({ durationSec: 5 }))).toMatchObject({ ok: false, error: expect.stringContaining('4, 6 or 8 seconds') });
    expect(await s.run(req({ durationSec: 5 }))).toMatchObject({ error: expect.stringContaining('4, 6 or 8 seconds') });
    expect(await s.estimate(req({ aspect: '1:1' }))).toMatchObject({ ok: false, error: expect.stringContaining('9:16') });
    expect(await s.estimate(req({ durationSec: 8 }))).toMatchObject({ ok: true });
    await s.saveProvider(kling());
    expect(await s.estimate(req({ durationSec: 5 }))).toMatchObject({ ok: true, perItem: 420_000 }); // 5 s × $0.084 Kling silent
    expect(await s.estimate(req({ aspect: '1:1', durationSec: 8 }))).toMatchObject({ ok: true, perItem: 672_000 }); // Kling serves 1:1
  });

  it('estimate quotes every video provider: cheapest is Lite at 720p, and a 5 s batch marks both Veo rows unavailable', async () => {
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config });
    await s.saveProvider(kling());
    await s.saveProvider(fast());
    await s.saveProvider(lite());
    const est = await s.estimate(req({ ideas: ['a'], durationSec: 8, resolution: '720p' }));
    expect(est).toMatchObject({ ok: true, perItem: 400_000, total: 400_000 });
    const bd = (est as any).breakdown;
    expect(bd.map((r: any) => r.provider)).toEqual(['kling', 'veo-fast', 'veo-lite']); // registration order
    expect(bd.map((r: any) => r.perItem)).toEqual([672_000, 1_200_000, 400_000]); // Kling silent 8×$0.084; Fast audio 8×$0.15; Lite audio 8×$0.05
    expect(bd.map((r: any) => r.audio)).toEqual([false, true, true]);
    expect(bd.map((r: any) => r.perSecond)).toEqual([84_000, 150_000, 50_000]);
    expect(bd.every((r: any) => r.unavailable === undefined)).toBe(true);
    const five = await s.estimate(req({ ideas: ['a'], durationSec: 5, resolution: '720p' }));
    expect(five).toMatchObject({ ok: true, perItem: 420_000 }); // Kling wins the 5 s batch
    const bd5 = (five as any).breakdown;
    expect(bd5[0]).toMatchObject({ provider: 'kling', perItem: 420_000 });
    expect(bd5[0].unavailable).toBeUndefined();
    expect(bd5[1].unavailable).toMatch(/4\/6\/8/);
    expect(bd5[2].unavailable).toMatch(/4\/6\/8/);
  });
});

describe('quote follows the chosen strategy; missing text provider means no expansion', () => {
  const base: ProviderInput = { id: 'fal-veo', label: 'veo', kind: 'fal-video', baseUrl: '', model: 'fal-ai/veo3.1/lite', apiKey: 'fal-secret' };
  const lite = (over: Partial<ProviderInput> = {}): ProviderInput => ({ ...base, id: 'veo-lite', label: 'Veo 3.1 Lite', preset: 'veo-3.1-lite', ...over });
  const kling = (over: Partial<ProviderInput> = {}): ProviderInput => ({ ...base, id: 'kling', label: 'Kling', preset: 'kling-v3-standard', model: 'fal-ai/kling-video/v3/standard/text-to-video', ...over });

  it("under 'priority' the quote prices the first registered provider (Kling), not the cheapest (Veo Lite)", async () => {
    // Live: the quote always priced cheapest (Veo Lite $0.30) while a 'priority' run billed the
    // first-registered provider (Kling $0.50). Kling is registered first here on purpose.
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config });
    await s.saveProvider(kling());
    await s.saveProvider(lite());
    expect(await s.estimate(req({ ideas: ['a'], durationSec: 8, resolution: '720p', strategy: 'priority' }))).toMatchObject({ ok: true, perItem: 672_000 }); // 8 s × $0.084 Kling silent
    expect(await s.estimate(req({ ideas: ['a'], durationSec: 8, resolution: '720p', strategy: 'cheapest' }))).toMatchObject({ ok: true, perItem: 400_000 }); // 8 s × $0.05 Lite audio
  });

  it('with expansion on and no text provider, the quote is the media price only — not an error', async () => {
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config });
    await s.saveProvider(lite());
    expect(await s.estimate(req({ ideas: ['a'], durationSec: 8, resolution: '720p', expandWithText: true }))).toMatchObject({ ok: true, perItem: 400_000 });
  });

  it('with expansion on and no provider at all, the quote still says no provider serves this batch', async () => {
    const s = new SkyloomService({ ...(({ keyStore, config }) => ({ keys: keyStore, config }))(memory()) });
    expect(await s.estimate(req({ expandWithText: true }))).toMatchObject({ ok: false });
  });
});

describe('gemini omni video provider', () => {
  const omni = (over: Partial<ProviderInput> = {}): ProviderInput => ({ id: 'omni', label: 'Omni', kind: 'gemini-omni-video', baseUrl: '', model: '', usdPerSecond: 0.1, apiKey: 'g-secret', ...over });
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => { await close?.(); close = undefined; });

  it('validates and stores defaults: no model needed, price required, fixedSeconds positive', async () => {
    expect(validateProvider(omni())).toBeUndefined();
    const { usdPerSecond: _u, ...noPrice } = omni();
    expect(validateProvider(noPrice)).toMatch(/price per second/);
    expect(validateProvider(omni({ fixedSeconds: 0 }))).toMatch(/greater than 0/);
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config });
    expect((await s.saveProvider(omni())).ok).toBe(true);
    expect(m.cfg[0]).toMatchObject({ baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-omni-1.2-flash' });
    expect(JSON.stringify(m.cfg)).not.toContain('g-secret');
  });

  it('runs a batch, hands inline video bytes to the saver, bills fixedSeconds', async () => {
    const server = createServer((rq, rs) => {
      rq.resume();
      rq.on('end', () => {
        rs.setHeader('content-type', 'application/json');
        rs.end(JSON.stringify({ steps: [{ content: [{ type: 'video', mime_type: 'video/mp4', data: Buffer.from('VID').toString('base64') }] }] }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    close = () => new Promise((r) => server.close(() => r()));
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, retryBaseMs: 1 });
    await s.saveProvider(omni({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, fixedSeconds: 10 }));
    const saved: Array<[number, string, string]> = [];
    const out = await s.run(req({ ideas: ['a', 'b'], durationSec: 5 }), async (i, bytes, mime) => { saved.push([i, Buffer.from(bytes).toString(), mime]); return `videos/00${i + 1}.mp4`; });
    if ('error' in out) throw new Error(out.error);
    expect(saved.sort()).toEqual([[0, 'VID', 'video/mp4'], [1, 'VID', 'video/mp4']]);
    expect(out.items.map((i) => i.file)).toEqual(['videos/001.mp4', 'videos/002.mp4']);
    expect(out.spentMicro).toBe(2_000_000); // 2 clips × 10 s × $0.10
  });

  it('refuses 1:1 when Omni is the only video provider', async () => {
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config });
    await s.saveProvider(omni());
    expect(await s.estimate(req({ aspect: '1:1' }))).toMatchObject({ ok: false, error: expect.stringContaining('9:16') });
  });

  it('refuses a clip length Omni cannot make (3 to 15 s) when Omni is the only video provider', async () => {
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config });
    await s.saveProvider(omni());
    expect(await s.estimate(req({ durationSec: 2 }))).toMatchObject({ ok: false, error: expect.stringContaining('3 to 15') });
    expect(await s.run(req({ durationSec: 20 }))).toMatchObject({ error: expect.stringContaining('3 to 15') });
    expect(await s.estimate(req({ durationSec: 8 }))).toMatchObject({ ok: true });
  });

  it('says so when a video arrives inline but there is nowhere to save it', async () => {
    const server = createServer((rq, rs) => { rq.resume(); rq.on('end', () => { rs.setHeader('content-type', 'application/json'); rs.end(JSON.stringify({ x: { mime_type: 'video/mp4', data: 'VklE' } })); }); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    close = () => new Promise((r) => server.close(() => r()));
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, retryBaseMs: 1 });
    await s.saveProvider(omni({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
    const out = await s.run(req({ ideas: ['a'] }));
    if ('error' in out) throw new Error(out.error);
    expect(out.items[0]).toMatchObject({ ok: true, downloadError: expect.stringContaining('nowhere to save it') });
  });
});

describe('fal image provider', () => {
  const image = (over: Partial<ProviderInput> = {}): ProviderInput => ({ id: 'fal-img', label: 'fal img', kind: 'fal-image', baseUrl: '', model: '', apiKey: 'fal-secret', ...over });
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => { await close?.(); close = undefined; });

  it('default model needs no price; another model does; defaults are stored and the key is not', async () => {
    expect(validateProvider(image())).toBeUndefined();
    expect(validateProvider(image({ model: 'vendor/other' }))).toMatch(/megapixel/);
    expect(validateProvider(image({ model: 'vendor/other', usdPerMegapixel: 0.01 }))).toBeUndefined();
    expect(validateProvider(image({ usdPerMegapixel: -1 }))).toMatch(/not valid/);
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config });
    expect((await s.saveProvider(image())).ok).toBe(true);
    expect(m.cfg[0]).toMatchObject({ kind: 'fal-image', baseUrl: 'https://queue.fal.run', model: 'fal-ai/flux/schnell' });
    expect(JSON.stringify(m.cfg)).not.toContain('fal-secret');
  });

  it('image mode: estimates by megapixel, ignores duration limits, and runs against a fake fal queue', async () => {
    const seen: any[] = [];
    let origin = '';
    const server = createServer((rq, rs) => {
      let raw = '';
      rq.on('data', (d) => (raw += d));
      rq.on('end', () => {
        rs.setHeader('content-type', 'application/json');
        if (rq.method === 'POST') { seen.push(JSON.parse(raw)); rs.end(JSON.stringify({ request_id: 'r', status_url: `${origin}/m/requests/r/status`, response_url: `${origin}/m/requests/r/response` })); }
        else if (rq.url!.endsWith('/status')) rs.end(JSON.stringify({ status: 'COMPLETED' }));
        else rs.end(JSON.stringify({ images: [{ url: 'https://cdn.example/i.png', content_type: 'image/png' }] }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    close = () => new Promise((r) => server.close(() => r()));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, retryBaseMs: 1, pollIntervalMs: 1 });
    await s.saveProvider(image({ baseUrl: origin }));
    await s.saveProvider({ id: 'fal-k', label: 'k', kind: 'fal-video', baseUrl: origin, model: 'fal-ai/kling-video/v3/standard/text-to-video', preset: 'kling-v3-standard', apiKey: 'k2' });
    const r = req({ mode: 'image', ideas: ['núi', 'biển'], durationSec: 1, aspect: '9:16', budgetUsd: 0.05 });
    const est = await s.estimate(r);
    expect(est).toMatchObject({ ok: true, perItem: Math.round(0.576 * 1.024 * 0.003 * 1e6) });
    expect((est as any).text).toContain('2 image');
    const out = await s.run(r);
    if ('error' in out) throw new Error(out.error);
    expect(out.items.map((i) => [i.ok, i.provider, i.mediaUrl])).toEqual([[true, 'fal-img', 'https://cdn.example/i.png'], [true, 'fal-img', 'https://cdn.example/i.png']]);
    expect(seen.map((b) => b.image_size)).toEqual([{ width: 576, height: 1024 }, { width: 576, height: 1024 }]);
    // the same duration that is valid for images is rejected for the video-only Kling preset
    expect(await s.estimate(req({ durationSec: 1 }))).toMatchObject({ ok: false });
  });
});

describe('fal nano banana provider', () => {
  const nano = (over: Partial<ProviderInput> = {}): ProviderInput => ({ id: 'fal-nb', label: 'nano', kind: 'fal-nano-banana', baseUrl: '', model: '', apiKey: 'fal-secret', ...over });
  const smallPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => { await close?.(); close = undefined; });

  it('listed models need no price; another model does; defaults are stored and the key is not', async () => {
    expect(validateProvider(nano())).toBeUndefined();
    expect(validateProvider(nano({ model: 'fal-ai/nano-banana-pro' }))).toBeUndefined();
    expect(validateProvider(nano({ model: 'vendor/other' }))).toMatch(/per image/);
    expect(validateProvider(nano({ model: 'vendor/other', usdPerImage: 0.02 }))).toBeUndefined();
    expect(validateProvider(nano({ usdPerImage: -1 }))).toMatch(/not valid/);
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config });
    expect((await s.saveProvider(nano())).ok).toBe(true);
    expect(m.cfg[0]).toMatchObject({ kind: 'fal-nano-banana', baseUrl: 'https://queue.fal.run', model: 'fal-ai/nano-banana' });
    expect(JSON.stringify(m.cfg)).not.toContain('fal-secret');
  });

  it('batch validation bounds the count and the reference images', () => {
    expect(validateBatch(req({ mode: 'image', imagesPerIdea: 0 }))).toMatch(/1 to 10/);
    expect(validateBatch(req({ mode: 'image', imagesPerIdea: 11 }))).toMatch(/1 to 10/);
    expect(validateBatch(req({ mode: 'image', imagesPerIdea: 10 }))).toBeUndefined();
    expect(validateBatch(req({ mode: 'image', referenceImages: ['data:image/gif;base64,AAAA'] }))).toMatch(/JPG, PNG/);
    expect(validateBatch(req({ mode: 'image', referenceImages: [smallPng] }))).toBeUndefined();
    // Video batches accept reference images too (Muse Video 2.0 reference-to-video, @Image1, ...).
    expect(validateBatch(req({ referenceImages: [smallPng] }))).toBeUndefined();
    expect(validateBatch(req({ referenceImages: ['data:image/gif;base64,AAAA'] }))).toMatch(/JPG, PNG/);
  });

  it('image mode: quotes per image × count, runs N images per idea, edit endpoint with references', async () => {
    const seen: any[] = [];
    let origin = '';
    const server = createServer((rq, rs) => {
      let raw = '';
      rq.on('data', (d) => (raw += d));
      rq.on('end', () => {
        rs.setHeader('content-type', 'application/json');
        if (rq.method === 'POST') { seen.push({ url: rq.url, body: JSON.parse(raw) }); rs.end(JSON.stringify({ request_id: 'r', status_url: `${origin}/m/requests/r/status`, response_url: `${origin}/m/requests/r/response` })); }
        else if (rq.url!.endsWith('/status')) rs.end(JSON.stringify({ status: 'COMPLETED' }));
        else rs.end(JSON.stringify({ images: [{ url: 'https://cdn.example/nb.png', content_type: 'image/png' }] }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    close = () => new Promise((r) => server.close(() => r()));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, retryBaseMs: 1, pollIntervalMs: 1 });
    await s.saveProvider(nano({ baseUrl: origin }));
    const r = req({ mode: 'image', ideas: ['mèo', 'chó'], durationSec: 1, aspect: '1:1', budgetUsd: 10, imagesPerIdea: 3, referenceImages: [smallPng] });
    const est = await s.estimate(r);
    expect(est).toMatchObject({ ok: true, perItem: Math.round(0.0398 * 3 * 1e6), total: Math.round(0.0398 * 3 * 2 * 1e6) });
    expect((est as any).text).toContain('3 images per idea');
    const out = await s.run(r);
    if ('error' in out) throw new Error(out.error);
    expect(out.items).toHaveLength(6);
    expect(out.items.map((i) => [i.ok, i.provider, i.mediaUrl])).toEqual(Array(6).fill([true, 'fal-nb', 'https://cdn.example/nb.png']));
    expect(seen.map((x) => x.url)).toEqual(Array(6).fill('/fal-ai/nano-banana/edit'));
    expect(seen.every((x) => x.body.image_urls?.length === 1 && x.body.num_images === 1)).toBe(true);
    expect(out.spentMicro).toBe(Math.round(0.0398 * 6 * 1e6));
  });
});

describe('chain batches (step 3)', () => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const liteI2v = (over: Partial<ProviderInput> = {}): ProviderInput => ({ id: 'veo-i2v', label: 'Veo I2V', kind: 'fal-video', baseUrl: '', model: 'fal-ai/veo3.1/lite/image-to-video', preset: 'veo-3.1-lite-i2v', apiKey: 'fal-secret', ...over });
  const liteT2v = (over: Partial<ProviderInput> = {}): ProviderInput => ({ id: 'veo-t2v', label: 'Veo T2V', kind: 'fal-video', baseUrl: '', model: 'fal-ai/veo3.1/lite', preset: 'veo-3.1-lite', apiKey: 'fal-secret', ...over });

  it('validates the new request shapes', () => {
    const ref = { runId: '2026-12-04T10-00-00-000Z', file: 'images/001.png' };
    expect(validateBatch(req({ mode: 'chain', firstFrameRef: ref }))).toBeUndefined(); // exact start frame from Library
    expect(validateBatch(req({ mode: 'chain', exactStartFrame: true, firstFrameImage: png }))).toBeUndefined();
    expect(validateBatch(req({ mode: 'chain', exactStartFrame: true }))).toMatch(/upload a start frame/);
    expect(validateBatch(req({ mode: 'chain', exactStartFrame: false, firstFrameImage: png }))).toMatch(/would be ignored/);
    expect(validateBatch(req({ mode: 'chain', exactStartFrame: true, firstFrameImage: png, referenceImages: [png] }))).toMatch(/Reference images cannot be sent/);
    expect(validateBatch(req({ mode: 'chain', exactStartFrame: true, firstFrameImage: png, endFrameImage: png }))).toBeUndefined();
    expect(validateBatch(req({ endFrameImage: png }))).toMatch(/needs a start frame/);
    expect(validateBatch(req({ mode: 'image', endFrameImage: png }))).toMatch(/only for video/);
    expect(validateBatch(req({ mode: 'image', firstFrameRef: ref }))).toMatch(/only for video and image to video batches/);
    expect(validateBatch(req({ firstFrameImage: png, firstFrameRef: ref }))).toMatch(/Choose only one first frame/);
    expect(validateBatch(req({ firstFrameRef: { runId: 'nope', file: 'images/001.png' } }))).toMatch(/not valid/);
    expect(validateBatch(req({ firstFrameRef: { runId: ref.runId, file: '../../etc/passwd' } }))).toMatch(/not valid/);
    expect(validateBatch(req({ firstFrameRef: { runId: ref.runId, file: 'videos/001.mp4' } }))).toMatch(/not valid/);
    expect(validateBatch(req({ firstFrameImage: 'data:image/gif;base64,AAAA' }))).toMatch(/JPG, PNG or WEBP/);
    expect(validateBatch(req({ firstFrameRef: ref }))).toBeUndefined();
    expect(validateBatch(req({ mode: 'chain', referenceImages: [png] }))).toBeUndefined();
  });

  it('demo mode quotes image + video as one combined total and runs both legs', async () => {
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, demo: true, demoDelayMs: 1, retryBaseMs: 1 });
    const est = await s.estimate(req({ mode: 'chain', ideas: ['a', 'b'] }));
    expect(est).toMatchObject({ ok: true, perItem: 100_000, total: 200_000 }); // 2 × ($0.05 still + $0.05 clip)
    expect((est as any).text).toMatch(/image\+video pair/);
    const out = await s.run(req({ mode: 'chain', ideas: ['a', 'b'] }));
    if ('error' in out) throw new Error(out.error);
    expect(out.items.every((i) => i.ok)).toBe(true);
    expect(out.spentMicro).toBe(200_000);
    for (const it of out.items) {
      expect(it.stillUrl).toMatch(/^mock:\/\/demo-video\//);
      expect(it.mediaUrl).toMatch(/^mock:\/\/demo-video\//);
      expect(it.stillUrl).not.toBe(it.mediaUrl);
    }
  });

  it('exact start frame quotes and runs the clip only, no still leg, end frame accepted', async () => {
    const s = new SkyloomService({ ...(({ keyStore, config }) => ({ keys: keyStore, config }))(memory()), demo: true, demoDelayMs: 1, retryBaseMs: 1 });
    const r = req({ mode: 'chain', ideas: ['a'], exactStartFrame: true, firstFrameImage: png, endFrameImage: png });
    const est = await s.estimate(r);
    expect(est).toMatchObject({ ok: true, perItem: 50_000, total: 50_000 });
    const out = await s.run(r);
    if ('error' in out) throw new Error(out.error);
    expect(out.items[0]).toMatchObject({ ok: true });
    expect(out.items[0]!.stillUrl).toBeUndefined();
    expect(out.spentMicro).toBe(50_000);
  });

  it('the budget cap is checked on the combined total, not per leg', async () => {
    const s = new SkyloomService({ ...(({ keyStore, config }) => ({ keys: keyStore, config }))(memory()), demo: true, demoDelayMs: 1, retryBaseMs: 1 });
    const out = await s.run(req({ mode: 'chain', ideas: ['a', 'b'], budgetUsd: 0.15 }));
    if ('error' in out) throw new Error(out.error);
    expect(out.items.filter((i) => i.ok)).toHaveLength(1); // first pair $0.10 fits; the second clip would pass $0.15
    expect(out.spentMicro).toBe(150_000);
  });

  it('a text-to-video-only provider cannot serve a chain: the quote says so before spending anything', async () => {
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config });
    await s.saveProvider(liteT2v());
    expect(await s.estimate(req({ mode: 'chain', ideas: ['a'] }))).toMatchObject({ ok: false, error: expect.stringContaining('accepts a first frame') });
    expect(await s.run(req({ mode: 'chain', ideas: ['a'] }))).toMatchObject({ error: expect.stringContaining('accepts a first frame') });
  });

  it('an image-to-video preset quotes the chain and shows its price in the breakdown', async () => {
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, demo: true, demoDelayMs: 1, retryBaseMs: 1 });
    await s.saveProvider(liteI2v());
    const est = await s.estimate(req({ mode: 'chain', ideas: ['a'], durationSec: 8, resolution: '720p' }));
    expect(est).toMatchObject({ ok: true, perItem: 450_000 }); // $0.05 demo still + 8 s × $0.05 Veo Lite I2V audio
    const bd = (est as any).breakdown;
    expect(bd.map((r: any) => r.provider)).toEqual(['veo-i2v']); // demo-video only appears when no video provider is registered
    expect(bd[0]).toMatchObject({ perItem: 450_000, perSecond: 50_000, audio: true });
    expect(bd[0].unavailable).toBeUndefined();
    // The same I2V row is unavailable for a plain text-to-video batch (with a T2V provider present so the batch itself can run).
    await s.saveProvider(liteT2v());
    const plain = await s.estimate(req({ ideas: ['a'], durationSec: 8, resolution: '720p' }));
    const plainBd = (plain as any).breakdown;
    expect(plainBd.find((r: any) => r.provider === 'veo-i2v').unavailable).toMatch(/needs a first frame/);
    expect(plainBd.find((r: any) => r.provider === 'veo-t2v').unavailable).toBeUndefined();
  });

  it('a chain without an image provider reports that instead of inventing one', async () => {
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config });
    await s.saveProvider(liteI2v());
    expect(await s.estimate(req({ mode: 'chain', ideas: ['a'] }))).toMatchObject({ ok: false, error: expect.stringContaining('No provider') });
  });
});

describe('first frame from a Library image (step 3)', () => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const ref = { runId: '2026-12-04T10-00-00-000Z', file: 'images/001.png' };
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => { await close?.(); close = undefined; });

  it('resolves the reference and sends the image as image_url to a Veo I2V endpoint', async () => {
    const seen: any[] = [];
    let origin = '';
    const server = createServer((rq, rs) => {
      let raw = '';
      rq.on('data', (d) => (raw += d));
      rq.on('end', () => {
        rs.setHeader('content-type', 'application/json');
        if (rq.method === 'POST') {
          seen.push(JSON.parse(raw));
          rs.end(JSON.stringify({ request_id: 'r', status_url: `${origin}/m/requests/r/status`, response_url: `${origin}/m/requests/r` }));
        } else if (rq.url!.endsWith('/status')) rs.end(JSON.stringify({ status: 'COMPLETED' }));
        else rs.end(JSON.stringify({ video: { url: 'https://cdn.example/v.mp4' } }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    close = () => new Promise((r) => server.close(() => r()));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, retryBaseMs: 1, pollIntervalMs: 1, firstFrameReader: async () => ({ ok: true, dataUri: png }) });
    await s.saveProvider({ id: 'veo-i2v', label: 'Veo I2V', kind: 'fal-video', baseUrl: origin, model: 'fal-ai/veo3.1/lite/image-to-video', preset: 'veo-3.1-lite-i2v', apiKey: 'fal-secret' });
    const est = await s.estimate(req({ ideas: ['núi'], firstFrameRef: ref }));
    expect(est).toMatchObject({ ok: true, perItem: 400_000 }); // 8 s × $0.05 Lite I2V audio
    const out = await s.run(req({ ideas: ['núi'], firstFrameRef: ref }));
    if ('error' in out) throw new Error(out.error);
    expect(out.items[0]).toMatchObject({ ok: true, mediaUrl: 'https://cdn.example/v.mp4' });
    expect(seen[0]).toMatchObject({ image_url: png, duration: '8s' });
  });

  it('without a reader (demo mode) a reference fails with a clear error and spends nothing', async () => {
    const s = new SkyloomService({ ...(({ keyStore, config }) => ({ keys: keyStore, config }))(memory()), demo: true, demoDelayMs: 1, retryBaseMs: 1 });
    expect(await s.estimate(req({ ideas: ['a'], firstFrameRef: ref }))).toMatchObject({ ok: false, error: expect.stringContaining('cannot read saved images') });
    expect(await s.run(req({ ideas: ['a'], firstFrameRef: ref }))).toMatchObject({ error: expect.stringContaining('cannot read saved images') });
  });

  it('a reader failure is reported, not retried as a generation', async () => {
    const s = new SkyloomService({ ...(({ keyStore, config }) => ({ keys: keyStore, config }))(memory()), firstFrameReader: async () => ({ ok: false, error: 'Không đọc được ảnh đã lưu.' }) });
    expect(await s.estimate(req({ ideas: ['a'], firstFrameRef: ref }))).toMatchObject({ ok: false, error: 'Không đọc được ảnh đã lưu.' });
  });
});

describe('durable queue + spend ledger (step 4)', () => {
  const seededLedger = async (entries: { at: number; amount: number }[]) => {
    const store = memoryLedgerStore();
    await store.save({ version: 1, entries });
    return store;
  };
  const today = (h = 12) => Date.UTC(2026, 11, 4, h);

  it('runs two batches FIFO: the second finishes after the first', async () => {
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, demo: true, demoDelayMs: 60, retryBaseMs: 1 });
    const slow = s.run(req({ ideas: ['a', 'b', 'c', 'd', 'e', 'f'] }));
    const fast = s.run(req({ ideas: ['z'] }));
    const [o1, o2] = await Promise.all([slow, fast]);
    if ('error' in o1) throw new Error(o1.error);
    if ('error' in o2) throw new Error(o2.error);
    const jobs = await s.listQueue();
    expect(jobs.map((j) => j.status)).toEqual(['done', 'done']);
    expect(jobs[0]!.finishedAt).toBeLessThanOrEqual(jobs[1]!.finishedAt!);
    expect(jobs[1]!.spentMicro).toBe(50_000); // 1 idea × $0.05
  });

  it('the day cap blocks an enqueue at $10/day, naming the cap', async () => {
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, demo: true, retryBaseMs: 1, ledger: await seededLedger([{ at: today(), amount: 9_990_000 }]), now: () => today() });
    const enq = await s.enqueue(req({ ideas: ['a'] }));
    expect(enq.ok).toBe(false);
    if (enq.ok) throw new Error('should have failed');
    expect(enq.error).toMatch(/\$10 per day/);
  });

  it('the month cap blocks an enqueue at $50/month even when today has room', async () => {
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, demo: true, retryBaseMs: 1, ledger: await seededLedger([{ at: Date.UTC(2026, 11, 1, 12), amount: 49_980_000 }]), now: () => today() });
    const enq = await s.enqueue(req({ ideas: ['a'] }));
    expect(enq.ok).toBe(false);
    if (enq.ok) throw new Error('should have failed');
    expect(enq.error).toMatch(/\$50 per month/);
  });

  it('spend() reports today + this month after a demo batch', async () => {
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, demo: true, retryBaseMs: 1, now: () => today() });
    const out = await s.run(req({ ideas: ['a', 'b'] }));
    if ('error' in out) throw new Error(out.error);
    const spend = await s.spend();
    expect(spend.spentToday).toBe(100_000);
    expect(spend.remainingToday).toBe(9_900_000);
    expect(spend.spentMonth).toBe(100_000);
    expect(spend.remainingMonth).toBe(49_900_000);
  });

  it('a queued job can be cancelled while waiting; the first batch still completes', async () => {
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, demo: true, demoDelayMs: 60, retryBaseMs: 1 });
    const first = s.run(req({ ideas: ['a', 'b', 'c', 'd'] }));
    const second = s.run(req({ ideas: ['z'] }));
    await new Promise((r) => setTimeout(r, 10));
    const queued = (await s.listQueue()).find((j) => j.status === 'queued');
    expect(queued).toBeTruthy();
    expect((await s.cancelJob(queued!.id)).ok).toBe(true);
    const o2 = await second;
    expect('cancelled' in o2 && o2.cancelled).toBe(true);
    const o1 = await first;
    if ('error' in o1) throw new Error(o1.error);
    expect(o1.items.every((i) => i.ok)).toBe(true);
  });

  it('restart recovery: an interrupted running job is marked failed, a queued job is not stuck', async () => {
    const qstore = memoryQueueStore();
    const runningJob: QueueJob = { id: newJobId(new Date(today())), createdAt: today(), startedAt: today(), status: 'running', request: req({ ideas: ['a'] }), estimateMicro: 50_000, spentMicro: 0 };
    const queuedJob: QueueJob = { id: newJobId(new Date(today() + 1000)), createdAt: today(), status: 'queued', request: req({ ideas: ['b'] }), estimateMicro: 50_000, spentMicro: 0 };
    qstore.jobs.push(runningJob, queuedJob);
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, queue: qstore, retryBaseMs: 1, now: () => today() });
    await s.start();
    await new Promise((r) => setTimeout(r, 50));
    const jobs = await s.listQueue();
    const interrupted = jobs.find((j) => j.id === runningJob.id)!;
    expect(interrupted.status).toBe('failed');
    expect(interrupted.error).toMatch(/server restarted/);
    const wasQueued = jobs.find((j) => j.id === queuedJob.id)!;
    expect(['failed', 'done']).toContain(wasQueued.status);
  });

  it('the ledger survives a restart through the JSON file store', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'skyloom-step4-'));
    try {
      const m1 = memory();
      const s1 = new SkyloomService({ keys: m1.keyStore, config: m1.config, demo: true, retryBaseMs: 1, ledger: jsonLedgerStore(dir), queue: jsonQueueStore(dir), now: () => today() });
      const out = await s1.run(req({ ideas: ['a'] }));
      if ('error' in out) throw new Error(out.error);
      const m2 = memory();
      const s2 = new SkyloomService({ keys: m2.keyStore, config: m2.config, demo: true, retryBaseMs: 1, ledger: jsonLedgerStore(dir), queue: jsonQueueStore(dir), now: () => today() });
      const spend = await s2.spend();
      expect(spend.spentToday).toBe(50_000);
      expect(spend.spentMonth).toBe(50_000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('a broken queue.json starts empty instead of crashing the service', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'skyloom-step4-'));
    try {
      const { writeFile } = await import('node:fs/promises');
      await writeFile(join(dir, 'queue.json'), '{ not json', 'utf8');
      const m = memory();
      const s = new SkyloomService({ keys: m.keyStore, config: m.config, demo: true, retryBaseMs: 1, queue: jsonQueueStore(dir), now: () => today() });
      const out = await s.run(req({ ideas: ['a'] }));
      if ('error' in out) throw new Error(out.error);
      expect((await s.listQueue()).map((j) => j.status)).toEqual(['done']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('chat draft (step 5)', () => {
  const draft = (over: Partial<DraftRequest> = {}): DraftRequest => ({ brief: 'quán cà phê buổi sáng', count: 3, durationSec: 8, aspect: '9:16', resolution: '720p', budgetUsd: 10, strategy: 'cheapest', ...over });
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => { await close?.(); close = undefined; });

  it('validates the brief and the count', () => {
    expect(validateDraft(draft({ brief: ' ' }))).toBeTruthy();
    expect(validateDraft(draft({ brief: 'x'.repeat(2001) }))).toBeTruthy();
    expect(validateDraft(draft({ count: 0 }))).toBeTruthy();
    expect(validateDraft(draft({ count: 101 }))).toBeTruthy();
    expect(validateDraft(draft())).toBeUndefined();
  });

  it('without any provider, says a media provider is needed first', async () => {
    const s = new SkyloomService({ ...(({ keyStore, config }) => ({ keys: keyStore, config }))(memory()) });
    expect(await s.draftBatch(draft())).toMatchObject({ ok: false, error: expect.stringContaining('provider') });
  });

  it('with a video provider but no text provider, says a text provider is needed', async () => {
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config });
    await s.saveProvider({ id: 'fal-v', label: 'v', kind: 'fal-video', baseUrl: '', model: 'v/m', usdPerSecond: 0.1, apiKey: 'x' });
    expect(await s.draftBatch(draft())).toMatchObject({ ok: false, error: expect.stringContaining('text provider') });
  });

  it('with a text provider but no video provider, refuses before spending a draft call', async () => {
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config });
    await s.saveProvider(prov());
    expect(await s.draftBatch(draft())).toMatchObject({ ok: false, error: expect.stringContaining('provider') });
  });

  it('a chain draft needs an image provider too', async () => {
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config });
    await s.saveProvider(prov());
    expect(await s.draftBatch(draft({ mode: 'chain' }))).toMatchObject({ ok: false, error: expect.stringContaining('provider') });
  });

  it('drafts ideas from the text provider and quotes them like a batch', async () => {
    const ideas = ['Cà phê phin nhỏ giọt buổi sáng', 'Bàn gỗ, nắng xiên qua cửa sổ', 'Barista rót sữa tạo hình trái tim'];
    const server = createServer((rq, rs) => { rs.setHeader('content-type', 'application/json'); rs.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(ideas) } }] })); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    close = () => new Promise((r) => server.close(() => r()));
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, demo: true, demoDelayMs: 1, retryBaseMs: 1 });
    await s.saveProvider(prov({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` }));
    const r = await s.draftBatch(draft());
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('expected ok');
    expect(r.draft.ideas).toEqual(ideas);
    expect(r.draft.request.expandWithText).toBe(false);
    expect(r.draft.request.ideas).toEqual(ideas);
    expect(r.draft.estimate).toMatchObject({ ok: true, total: 150_000 }); // 3 × $0.05 demo video
  });

  it('demo mode drafts one idea from the mock text provider (single line, not JSON)', async () => {
    const s = new SkyloomService({ ...(({ keyStore, config }) => ({ keys: keyStore, config }))(memory()), demo: true, demoDelayMs: 1, retryBaseMs: 1 });
    const r = await s.draftBatch(draft({ count: 5 }));
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('expected ok');
    expect(r.draft.ideas).toHaveLength(1);
    expect(r.draft.estimate).toMatchObject({ ok: true, total: 50_000 });
  });

  it('refuses a draft whose combined quote breaks the $10/day cap', async () => {
    const now = Date.now();
    const ledger = memoryLedgerStore();
    ledger.data.entries.push({ at: now, amount: usd(9.96) });
    const s = new SkyloomService({ ...(({ keyStore, config }) => ({ keys: keyStore, config }))(memory()), demo: true, demoDelayMs: 1, retryBaseMs: 1, ledger, now: () => now });
    const r = await s.draftBatch(draft({ count: 3 })); // the mock drafts 1 idea × $0.05, only $0.04 left today
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('$10 per day') });
  });

  it('an approved draft enqueues through the normal queue path', async () => {
    const ideas = ['a', 'b'];
    const server = createServer((rq, rs) => { rs.setHeader('content-type', 'application/json'); rs.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(ideas) } }] })); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    close = () => new Promise((r) => server.close(() => r()));
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, demo: true, demoDelayMs: 1, retryBaseMs: 1 });
    await s.saveProvider(prov({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` }));
    const r = await s.draftBatch(draft({ count: 2 }));
    if (!r.ok) throw new Error('expected ok');
    const enq = await s.enqueue(r.draft.request);
    expect(enq.ok).toBe(true);
    if (!enq.ok) throw new Error('expected enqueue ok');
    expect(enq.job.request.ideas).toEqual(ideas);
    expect(enq.job.estimateMicro).toBe(100_000);
  });
});

describe('recipes + webhook pending (step 6)', () => {
  const today = (h = 12) => Date.UTC(2026, 11, 4, h);
  const seededLedger = async (entries: { at: number; amount: number }[]) => {
    const store = memoryLedgerStore();
    await store.save({ version: 1, entries });
    return store;
  };
  const demo = (over: Record<string, unknown> = {}) => new SkyloomService({ ...(({ keyStore, config }) => ({ keys: keyStore, config }))(memory()), demo: true, demoDelayMs: 1, retryBaseMs: 1, ...over });
  const photo = 'https://example.com/product.jpg';

  it('lists four webhooks with one stable 32-hex token each', async () => {
    const s = demo();
    const list = await s.listWebhooks();
    expect(list.map((w) => w.id).sort()).toEqual(['blog-post-5-clips', 'idea-to-image', 'idea-to-video', 'product-photo-3-angles']);
    for (const w of list) {
      expect(w.webhookUrl).toBe(`/webhook/${w.id}`);
      expect(w.token).toMatch(/^[0-9a-f]{32}$/);
      expect(w.version).toBe(1);
    }
    const again = await s.listWebhooks();
    expect(again.map((w) => w.token)).toEqual(list.map((w) => w.token)); // stable until rotated
    expect(new Set(list.map((w) => w.token)).size).toBe(4); // one token per recipe, not one shared token
    // Two concurrent lists must agree: token generation is serialised, so no call gets a token another call overwrote.
    const [first, second] = await Promise.all([s.listWebhooks(), s.listWebhooks()]);
    expect(first.map((w) => w.token)).toEqual(second.map((w) => w.token));
    expect(first.map((w) => w.token)).toEqual(list.map((w) => w.token));
    for (const w of first) expect(await s.verifyWebhookToken(w.id, w.token)).toBe(true);
  });

  it('verifies only the right token, and rotate replaces it', async () => {
    const s = demo();
    const [a] = await s.listWebhooks();
    const other = (await s.listWebhooks())[1]!;
    expect(await s.verifyWebhookToken(a!.id, a!.token)).toBe(true);
    expect(await s.verifyWebhookToken(a!.id, '0'.repeat(32))).toBe(false);
    expect(await s.verifyWebhookToken(a!.id, other.token)).toBe(false); // another recipe's token does not work here
    expect(await s.verifyWebhookToken(a!.id, '')).toBe(false);
    expect(await s.verifyWebhookToken('no-such-recipe', a!.token)).toBe(false);
    // No token exists yet for a fresh service: verify fails rather than auto-generating one on the public path.
    const fresh = demo();
    expect(await fresh.verifyWebhookToken('idea-to-video', 'a'.repeat(32))).toBe(false);
    const rotated = await s.rotateWebhookToken(a!.id);
    expect(rotated.ok).toBe(true);
    if (!rotated.ok) throw new Error('expected ok');
    expect(rotated.token).toMatch(/^[0-9a-f]{32}$/);
    expect(rotated.token).not.toBe(a!.token);
    expect(await s.verifyWebhookToken(a!.id, a!.token)).toBe(false); // old token stops working immediately
    expect(await s.verifyWebhookToken(a!.id, rotated.token)).toBe(true);
    expect((await s.listWebhooks()).find((w) => w.id === a!.id)?.token).toBe(rotated.token);
    expect(await s.rotateWebhookToken('no-such-recipe')).toMatchObject({ ok: false });
  });

  it('createPending quotes a chain batch and leaves the queue empty (a trigger never enqueues)', async () => {
    const s = demo();
    const r = await s.createPending('idea-to-video', { ideas: ['a', 'b'] });
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('expected ok');
    expect(r.pending).toMatchObject({ recipeId: 'idea-to-video', recipeName: 'Idea → Video', source: 'webhook' });
    expect(r.pending.id).toMatch(/^p-/);
    expect(r.pending.request).toMatchObject({ mode: 'chain', ideas: ['a', 'b'] });
    expect(r.pending.estimate).toMatchObject({ ok: true, total: 200_000 }); // 2 × ($0.05 still + $0.05 video)
    expect(await s.listQueue()).toEqual([]);
    expect(await s.listPending()).toHaveLength(1);
    expect(JSON.stringify(await s.listPending())).not.toContain((await s.listWebhooks())[0]!.token); // no token leaks into pending
  });

  it('maps all four recipes through the trigger path', async () => {
    const s = demo();
    const blog = await s.createPending('blog-post-5-clips', { ideas: ['a', 'b', 'c', 'd', 'e'] });
    expect(blog.ok).toBe(true);
    if (blog.ok) expect(blog.pending.estimate).toMatchObject({ ok: true, total: 250_000 }); // 5 × $0.05 video
    expect(await s.createPending('blog-post-5-clips', { ideas: ['a', 'b', 'c', 'd'] })).toMatchObject({ ok: false, error: expect.stringContaining('exactly 5') });
    const angles = await s.createPending('product-photo-3-angles', { photoUrl: photo, idea: 'bình gốm' });
    expect(angles.ok).toBe(true);
    if (angles.ok) {
      expect(angles.pending.request).toMatchObject({
        mode: 'chain', referenceImages: [photo],
        ideas: ['bình gốm, front angle', 'bình gốm, three-quarter angle', 'bình gốm, top-down angle'],
      });
      expect(angles.pending.estimate).toMatchObject({ ok: true, total: 300_000 }); // 3 × $0.10 chain
    }
    const img = await s.createPending('idea-to-image', { ideas: ['x'] });
    expect(img.ok).toBe(true);
    if (img.ok) {
      expect(img.pending.request).toMatchObject({ mode: 'image', ideas: ['x'], imagesPerIdea: 1 });
      expect(img.pending.estimate).toMatchObject({ ok: true, total: 50_000 });
    }
    expect(await s.listPending()).toHaveLength(3);
    expect(await s.listQueue()).toEqual([]);
  });

  it('refuses an unknown recipe, unknown body fields and a bad photo URL', async () => {
    const s = demo();
    expect(await s.createPending('no-such-recipe', { ideas: ['a'] })).toMatchObject({ ok: false, error: expect.stringContaining('Recipe not found') });
    expect(await s.createPending('idea-to-video', { ideas: ['a'], typo: 1 })).toMatchObject({ ok: false, error: expect.stringContaining('typo') });
    expect(await s.createPending('idea-to-video', { ideas: [] })).toMatchObject({ ok: false, error: expect.stringContaining('At least one idea') });
    expect(await s.createPending('product-photo-3-angles', { photoUrl: 'http://example.com/p.jpg' })).toMatchObject({ ok: false, error: expect.stringContaining('https') });
    expect(await s.listPending()).toEqual([]);
  });

  it('approve enqueues through the normal queue and the mock batch runs; reject drops it', async () => {
    const s = demo();
    const r = await s.createPending('idea-to-video', { ideas: ['a'] });
    if (!r.ok) throw new Error('expected ok');
    const approved = await s.approvePending(r.pending.id);
    expect(approved.ok).toBe(true);
    if (!approved.ok) throw new Error('expected ok');
    expect(approved.position).toBe(1);
    expect(approved.job.request.ideas).toEqual(['a']);
    expect(await s.listPending()).toEqual([]);
    let jobs = await s.listQueue();
    for (let i = 0; i < 100 && jobs[0]?.status !== 'done'; i++) { await new Promise((r2) => setTimeout(r2, 20)); jobs = await s.listQueue(); }
    expect(jobs[0]?.status).toBe('done');
    expect(jobs[0]?.spentMicro).toBe(100_000); // 1 chain idea: $0.05 still + $0.05 video
    expect((await s.spend()).spentToday).toBe(100_000);

    const r2 = await s.createPending('idea-to-image', { ideas: ['x'] });
    if (!r2.ok) throw new Error('expected ok');
    expect(await s.rejectPending(r2.pending.id)).toEqual({ ok: true });
    expect(await s.listPending()).toEqual([]);
    expect((await s.listQueue()).filter((j) => j.status === 'queued' || j.status === 'running')).toEqual([]); // rejected, never queued
  });

  it('approve/reject of an unknown id report not-found', async () => {
    const s = demo();
    const id = 'p-2026-01-01T00-00-00-000Z-0000';
    expect(await s.approvePending(id)).toMatchObject({ ok: false, notFound: true });
    expect(await s.rejectPending(id)).toMatchObject({ ok: false, notFound: true });
  });

  it('the trigger-time cap check refuses a quote that breaks $10/day', async () => {
    const s = demo({ ledger: await seededLedger([{ at: today(), amount: usd(9.96) }]), now: () => today() });
    const r = await s.createPending('idea-to-video', { ideas: ['a'] }); // $0.10 quote, only $0.04 left today
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('$10 per day') });
    expect(await s.listPending()).toEqual([]);
  });

  it('approval re-quotes and re-checks the cap: spend that moved since the trigger refuses, pending stays', async () => {
    const s = demo({ ledger: await seededLedger([{ at: today(), amount: usd(9.85) }]), now: () => today() });
    const r = await s.createPending('idea-to-video', { ideas: ['a'] }); // $0.10 quote, $0.15 left today: fits
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('expected ok');
    const spent = await s.run(req({ ideas: ['a', 'b', 'c'] })); // 3 × $0.05 video: today is now spent in full
    if ('error' in spent) throw new Error(spent.error);
    expect((await s.spend()).spentToday).toBe(10_000_000);
    expect(await s.approvePending(r.pending.id)).toMatchObject({ ok: false, error: expect.stringContaining('$10 per day') });
    expect(await s.listPending()).toHaveLength(1); // still there for a later retry or a reject
    expect((await s.listQueue()).filter((j) => j.request.ideas.includes('a') && j.status === 'queued')).toEqual([]);
  });

  it('pending batches survive a restart through pending.json', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'skyloom-step6-'));
    try {
      const s1 = demo({ pending: jsonPendingStore(dir) });
      const r = await s1.createPending('idea-to-video', { ideas: ['a'] });
      if (!r.ok) throw new Error('expected ok');
      const s2 = demo({ pending: jsonPendingStore(dir) });
      const pending = await s2.listPending();
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({ id: r.pending.id, recipeId: 'idea-to-video' });
      expect((await s2.approvePending(r.pending.id)).ok).toBe(true);
      const s3 = demo({ pending: jsonPendingStore(dir) });
      expect(await s3.listPending()).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('audio add-on: Lyria music bed (step 9)', () => {
  const lyria = (over: Partial<ProviderInput> = {}): ProviderInput => ({ id: 'fal-lyria', label: 'lyria', kind: 'fal-lyria', baseUrl: '', model: '', apiKey: 'fal-secret', ...over });
  const kling = (over: Partial<ProviderInput> = {}): ProviderInput => ({ id: 'kling', label: 'kling', kind: 'fal-video', baseUrl: '', model: 'fal-ai/kling-video/v3/standard/text-to-video', preset: 'kling-v3-standard', apiKey: 'fal-secret', ...over });

  it('listed model needs no price; another model does; defaults are stored and the key is not', async () => {
    expect(validateProvider(lyria())).toBeUndefined();
    expect(validateProvider(lyria({ model: 'vendor/other' }))).toMatch(/per track/);
    expect(validateProvider(lyria({ model: 'vendor/other', usdPerAudio: 0.04 }))).toBeUndefined();
    expect(validateProvider(lyria({ usdPerAudio: -1 }))).toMatch(/not valid/);
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config });
    expect((await s.saveProvider(lyria())).ok).toBe(true);
    expect(m.cfg[0]).toMatchObject({ kind: 'fal-lyria', baseUrl: 'https://queue.fal.run', model: 'fal-ai/lyria3/pro' });
    expect(JSON.stringify(m.cfg)).not.toContain('fal-secret');
  });

  it('batch validation: music needs a brief, and only video/chain batches take it', () => {
    expect(validateBatch(req({ audio: { prompt: ' ' } }))).toMatch(/short description/);
    expect(validateBatch(req({ audio: { prompt: 'x'.repeat(2001) } }))).toMatch(/short description/);
    expect(validateBatch(req({ mode: 'image', audio: { prompt: 'nhạc vui' } }))).toMatch(/only for video batches/);
    expect(validateBatch(req({ audio: { prompt: 'nhạc vui' } }))).toBeUndefined();
    expect(validateBatch(req({ mode: 'chain', audio: { prompt: 'nhạc vui' } }))).toBeUndefined();
  });

  it('demo mode quotes video + $0.08/track on its own line, and the combined total is cap-checked', async () => {
    const s = new SkyloomService({ ...(({ keyStore, config }) => ({ keys: keyStore, config }))(memory()), demo: true, demoDelayMs: 1, retryBaseMs: 1 });
    const est = await s.estimate(req({ ideas: ['a', 'b'], audio: { prompt: 'nhạc vui' } }));
    expect(est).toMatchObject({ ok: true, perItem: 130_000, total: 260_000 }); // 2 × ($0.05 demo clip + $0.08 demo track)
    expect((est as any).audio).toEqual({ perItem: 80_000, total: 160_000, text: expect.stringContaining('Lyria background music') });
    // The breakdown rows carry the audio leg too, so a row total matches the combined quote.
    expect((est as any).breakdown[0]).toMatchObject({ perItem: 130_000, total: 260_000 });
    // A $0.25 budget fits one combined item ($0.13) plus the second clip ($0.05) — but not its
    // track ($0.08): the budget stops the AUDIO leg, and the decided failure semantics mean
    // the second clip still succeeds, recorded with an audio error instead of music.
    const out = await s.run(req({ ideas: ['a', 'b'], budgetUsd: 0.25, audio: { prompt: 'nhạc vui' } }));
    if ('error' in out) throw new Error(out.error);
    expect(out.items.filter((i) => i.ok)).toHaveLength(2);
    expect(out.spentMicro).toBe(180_000); // $0.13 + $0.05: the second track was never bought
    // Which idea's track loses the race is timing-dependent (both ideas run
    // concurrently), so assert the shape, not the order: exactly one track bought.
    const withTrack = out.items.filter((i) => i.audioUrl !== undefined);
    const withoutTrack = out.items.filter((i) => i.audioUrl === undefined);
    expect(withTrack).toHaveLength(1);
    expect(withTrack[0]).toMatchObject({ ok: true, audioUrl: expect.stringContaining('mock://demo-audio/'), audioCostMicro: 80_000 });
    expect(withoutTrack).toHaveLength(1);
    expect(withoutTrack[0]).toMatchObject({ ok: true, audioError: expect.stringContaining('remain') });
  });

  it('demo mode runs the track after each clip and records its URL + cost on the item', async () => {
    const s = new SkyloomService({ ...(({ keyStore, config }) => ({ keys: keyStore, config }))(memory()), demo: true, demoDelayMs: 1, retryBaseMs: 1 });
    const out = await s.run(req({ ideas: ['a', 'b'], audio: { prompt: 'nhạc vui' } }));
    if ('error' in out) throw new Error(out.error);
    expect(out.items.every((i) => i.ok)).toBe(true);
    for (const it of out.items) {
      expect(it.audioUrl).toMatch(/^mock:\/\/demo-audio\//);
      expect(it.audioCostMicro).toBe(80_000);
      expect(it.audioError).toBeUndefined();
    }
    expect(out.spentMicro).toBe(260_000);
    expect((await s.spend()).spentToday).toBe(260_000); // ledger settles the audio leg too
  });

  it('asking for music with no audio provider fails the quote instead of running silent', async () => {
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, retryBaseMs: 1, pollIntervalMs: 1 });
    // A real video provider is registered, so the video leg alone would quote — but the music leg has no provider.
    await s.saveProvider(kling());
    expect(await s.estimate(req({ ideas: ['a'], durationSec: 5, audio: { prompt: 'nhạc vui' } }))).toMatchObject({ ok: false, error: expect.stringContaining('Lyria music provider') });
  });

  it('a real Lyria provider serves the track: body is just the prompt, cost is $0.08', async () => {
    const seen: any[] = [];
    let origin = '';
    const server = createServer((rq, rs) => {
      let raw = '';
      rq.on('data', (d) => (raw += d));
      rq.on('end', () => {
        rs.setHeader('content-type', 'application/json');
        if (rq.method === 'POST') { seen.push({ url: rq.url, body: JSON.parse(raw) }); rs.end(JSON.stringify({ request_id: 'r', status_url: `${origin}/m/requests/r/status`, response_url: `${origin}/m/requests/r/response` })); }
        else if (rq.url!.endsWith('/status')) rs.end(JSON.stringify({ status: 'COMPLETED' }));
        else rs.end(JSON.stringify(seen[seen.length - 1]!.url === '/fal-ai/lyria3/pro' ? { audio: 'https://cdn.example/t.mp3' } : { video: { url: 'https://cdn.example/v.mp4' } }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const close = (): Promise<void> => new Promise((r) => server.close(() => r()));
    try {
      origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const m = memory();
      const s = new SkyloomService({ keys: m.keyStore, config: m.config, retryBaseMs: 1, pollIntervalMs: 1 });
      await s.saveProvider(kling({ baseUrl: origin }));
      await s.saveProvider(lyria({ baseUrl: origin }));
      const est = await s.estimate(req({ ideas: ['a'], durationSec: 5, audio: { prompt: 'nhạc vui' } }));
      expect(est).toMatchObject({ ok: true, perItem: 500_000 }); // 5 s × $0.084 Kling + $0.08 Lyria
      expect((est as any).audio).toEqual({ perItem: 80_000, total: 80_000, text: expect.stringContaining('$0.08') });
      const out = await s.run(req({ ideas: ['a'], durationSec: 5, audio: { prompt: 'nhạc vui' } }));
      if ('error' in out) throw new Error(out.error);
      expect(out.items).toHaveLength(1);
      expect(out.items[0]).toMatchObject({ ok: true, mediaUrl: 'https://cdn.example/v.mp4', audioUrl: 'https://cdn.example/t.mp3', audioCostMicro: 80_000 });
      expect(out.spentMicro).toBe(500_000);
      const track = seen.find((x) => x.url === '/fal-ai/lyria3/pro');
      expect(track.body).toEqual({ prompt: 'nhạc vui' });
    } finally { await close(); }
  });
});
describe('pinned provider + recorded fallbacks (fix round 2)', () => {
  const nano = (over: Partial<ProviderInput> = {}): ProviderInput => ({ id: 'fal-nb', label: 'nano', kind: 'fal-nano-banana', baseUrl: '', model: '', apiKey: 'fal-secret', ...over });
  const flux = (over: Partial<ProviderInput> = {}): ProviderInput => ({ id: 'fal-flux', label: 'flux', kind: 'fal-image', baseUrl: '', model: '', apiKey: 'fal-secret', ...over });
  let closes: Array<() => Promise<void>> = [];
  afterEach(async () => { for (const c of closes) await c(); closes = []; });

  /** A fake fal queue: POST submits, GET /status completes, GET result returns the media. `failUrls` (substring match) get a 400 instead. */
  async function fakeFal(failUrls: string[] = [], result: unknown = { video: { url: 'https://cdn.example/v.mp4' } }) {
    const posts: string[] = [];
    let origin = '';
    const server = createServer((rq, rs) => {
      let raw = '';
      rq.on('data', (d) => (raw += d));
      rq.on('end', () => {
        rs.setHeader('content-type', 'application/json');
        if (rq.method === 'POST') {
          posts.push(rq.url!);
          if (failUrls.some((u) => rq.url!.includes(u))) { rs.writeHead(400); rs.end(JSON.stringify({ detail: 'fal rejected this model' })); return; }
          rs.end(JSON.stringify({ request_id: 'r', status_url: `${origin}/m/requests/r/status`, response_url: `${origin}/m/requests/r/response` }));
        } else if (rq.url!.endsWith('/status')) rs.end(JSON.stringify({ status: 'COMPLETED' }));
        else rs.end(JSON.stringify(result));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    closes.push(() => new Promise((r) => server.close(() => r())));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { origin, posts };
  }

  it('estimate with provider pro quotes $0.15; an unknown id or a wrong-kind pin fails instead of falling through', async () => {
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config });
    await s.saveProvider(flux());
    await s.saveProvider(nano());
    await s.saveProvider(nano({ id: 'pro', label: 'Pro', model: 'fal-ai/nano-banana-pro' }));
    const img = req({ mode: 'image', ideas: ['mèo'], aspect: '1:1', provider: 'pro' });
    expect(await s.estimate(img)).toMatchObject({ ok: true, total: 150_000 });
    expect(await s.estimate(req({ mode: 'image', ideas: ['mèo'], aspect: '1:1', provider: 'ghost' }))).toMatchObject({ ok: false });
    // Pro is an image provider: pinning it to a video batch must fail, not quote a video provider.
    expect(await s.estimate(req({ ideas: ['mèo'], provider: 'pro' }))).toMatchObject({ ok: false });
    expect(validateBatch(req({ provider: 'Bad Id' }))).toMatch(/not valid/);
    expect(validateBatch(req({ provider: 'pro' }))).toBeUndefined();
  });

  it('a pinned Veo-audio run bills Veo $0.64 and the outcome carries attempts: []', async () => {
    const { origin, posts } = await fakeFal();
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, retryBaseMs: 1, pollIntervalMs: 1 });
    // Kling is deliberately cheaper ($0.01/s) than Veo audio ($0.08/s): cheapest-first would bill Kling.
    await s.saveProvider({ id: 'kling', label: 'Kling', kind: 'fal-video', baseUrl: origin, model: 'fal-ai/kling-video/v3/standard/text-to-video', preset: 'kling-v3-standard', usdPerSecond: 0.01, apiKey: 'fal-secret' });
    await s.saveProvider({ id: 'veo-audio', label: 'Veo Lite', kind: 'fal-video', baseUrl: origin, model: 'fal-ai/veo3.1/lite', preset: 'veo-3.1-lite', apiKey: 'fal-secret' });
    const r = req({ ideas: ['núi'], durationSec: 8, resolution: '1080p', provider: 'veo-audio' });
    expect(await s.estimate(r)).toMatchObject({ ok: true, total: 640_000 });
    const out = await s.run(r);
    if ('error' in out) throw new Error(out.error);
    expect(out.items[0]).toMatchObject({ ok: true, provider: 'veo-audio', attempts: [] });
    expect(out.spentMicro).toBe(640_000);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain('veo3.1/lite');
  });

  it('a pinned failing provider fails the item and bills nothing else', async () => {
    const good = await fakeFal();
    const bad = await fakeFal(['veo3.1/lite']);
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, retryBaseMs: 1, pollIntervalMs: 1 });
    await s.saveProvider({ id: 'kling', label: 'Kling', kind: 'fal-video', baseUrl: good.origin, model: 'fal-ai/kling-video/v3/standard/text-to-video', preset: 'kling-v3-standard', usdPerSecond: 0.01, apiKey: 'fal-secret' });
    await s.saveProvider({ id: 'veo-audio', label: 'Veo Lite', kind: 'fal-video', baseUrl: bad.origin, model: 'fal-ai/veo3.1/lite', preset: 'veo-3.1-lite', apiKey: 'fal-secret' });
    const out = await s.run(req({ ideas: ['núi'], durationSec: 8, resolution: '1080p', provider: 'veo-audio' }));
    if ('error' in out) throw new Error(out.error);
    expect(out.items).toHaveLength(1);
    expect(out.items[0]!.ok).toBe(false);
    expect(out.items[0]!.error).toMatch(/veo-audio/);
    expect(out.spentMicro).toBe(0);
    expect(good.posts).toHaveLength(0); // the cheap fallback was never tried
  });

  it('an unpinned run records the failed FLUX attempt visibly and bills the fallback', async () => {
    const { origin } = await fakeFal(['flux'], { images: [{ url: 'https://cdn.example/nb.png', content_type: 'image/png' }] });
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, retryBaseMs: 1, pollIntervalMs: 1 });
    await s.saveProvider(flux({ baseUrl: origin }));
    await s.saveProvider(nano({ baseUrl: origin }));
    const out = await s.run(req({ mode: 'image', ideas: ['mèo'], aspect: '1:1' }));
    if ('error' in out) throw new Error(out.error);
    expect(out.items[0]).toMatchObject({ ok: true, provider: 'fal-nb', mediaUrl: 'https://cdn.example/nb.png' });
    expect(out.items[0]!.attempts).toHaveLength(1);
    expect(out.items[0]!.attempts![0]!.provider).toBe('fal-flux');
    expect(out.items[0]!.attempts![0]!.error).toMatch(/HTTP 400/);
    expect(out.spentMicro).toBe(39_800); // only the Nano Banana fallback is billed
  });

  it('a chat draft carries the pin into its request', async () => {
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, demo: true, demoDelayMs: 1, retryBaseMs: 1 });
    const d = await s.draftBatch({ brief: 'mèo', count: 1, mode: 'image', durationSec: 8, aspect: '1:1', resolution: '720p', budgetUsd: 10, strategy: 'cheapest', provider: 'demo-video' });
    if (!d.ok) throw new Error(d.error);
    expect(d.draft.request.provider).toBe('demo-video');
    expect(d.draft.estimate.ok).toBe(true);
  });
});
