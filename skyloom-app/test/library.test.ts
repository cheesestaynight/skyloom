import { describe, expect, it } from 'vitest';
import { buildLibrary, normalizeFolder, normalizeTags, searchLibrary, sharePath, validateAssetRef } from '../src/library.ts';
import { cleanAnnotations, memoryLibraryStore } from '../src/libraryStore.ts';
import { SkyloomService } from '../src/service.ts';
import type { ConfigStore, KeyStore } from '../src/service.ts';
import type { HistoryEntry, ProviderConfig } from '../src/shared/api.ts';
import { createDemoApi } from '../src/demoApi.ts';

const RUN_A = '2026-12-04T10-00-00-000Z';
const RUN_B = '2026-12-03T09-00-00-000Z';
/** A run saved by step 8: full per-asset metadata, including the actual settled cost (not the quote). */
const rich: HistoryEntry = {
  id: RUN_A, createdAt: '2026-12-04T10:00:00.000Z', count: 2, okCount: 2, spentMicro: 130000, cancelled: false, source: 'recipe:idea-to-video',
  items: [
    { idea: 'sunset over the harbour', ok: true, provider: 'veo-lite', costMicro: 80000, file: 'videos/001.mp4', prompt: 'A slow cinematic shot of the sun setting over the harbour, golden light on the water.', kind: 'video' },
    { idea: 'cat in a teacup', ok: true, provider: 'nano-banana', costMicro: 50000, file: 'images/002.png', prompt: 'A tiny cat curled inside a teacup, studio photo.', kind: 'image' },
  ],
};
/** A run saved before step 8: no prompt, no source, a failed item with no file — the Library must list what it can, not crash. */
const old: HistoryEntry = {
  id: RUN_B, createdAt: '2026-12-03T09:00:00.000Z', count: 2, okCount: 1, spentMicro: 100000, cancelled: false,
  items: [
    { idea: 'old clip', ok: true, provider: 'kling', costMicro: 100000, file: 'videos/001.mp4' },
    { idea: 'broken one', ok: false, error: 'boom' },
  ],
};

const memory = () => {
  let cfg: ProviderConfig[] = [];
  const keys = new Map<string, string>();
  const config: ConfigStore = { load: async () => cfg, save: async (l) => { cfg = l; } };
  const keyStore: KeyStore = { get: async (id) => keys.get(id), set: async (id, k) => { keys.set(id, k); }, delete: async (id) => { keys.delete(id); } };
  return { config, keyStore };
};
const serviceWithHistory = (history: HistoryEntry[]) => {
  const m = memory();
  return new SkyloomService({ keys: m.keyStore, config: m.config, library: memoryLibraryStore(), historyReader: async () => history, schedulerIntervalMs: 0 });
};

describe('normalizeTags / normalizeFolder', () => {
  it('lower-cases, trims, dedupes and caps tags; blanks clear a folder', () => {
    expect(normalizeTags([' Cat ', 'CAT', 'dog', '', 5, 'x'.repeat(31)])).toEqual(['cat', 'dog']);
    expect(normalizeTags('nope')).toEqual([]);
    expect(normalizeTags(Array(25).fill('t').map((t, i) => `${t}${i}`))).toHaveLength(20);
    expect(normalizeFolder('  Quảng cáo  ')).toBe('Quảng cáo');
    expect(normalizeFolder('   ')).toBeUndefined();
    expect(normalizeFolder(7)).toBeUndefined();
    expect(normalizeFolder('x'.repeat(150))).toHaveLength(100);
  });
});

describe('validateAssetRef', () => {
  it('accepts only a run-shaped id and a /media-shaped file (no traversal)', () => {
    expect(validateAssetRef(RUN_A, 'videos/001.mp4')).toBeUndefined();
    for (const [runId, file] of [
      ['..', 'videos/001.mp4'], [RUN_A, '../../etc/passwd'], [RUN_A, 'batch.json'],
      [RUN_A, 'videos/001.txt'], [RUN_A, 'other/001.mp4'], [RUN_A, 'videos/1.mp4'], [5, 'videos/001.mp4'],
    ]) expect(validateAssetRef(runId, file)).toBeTruthy();
  });
});

describe('buildLibrary', () => {
  it('merges history with annotations: prompt, provider, actual cost, kind and source per asset', () => {
    const assets = buildLibrary([rich, old], { [`${RUN_A}/videos/001.mp4`]: { tags: ['Harbour', 'Ad'], folder: 'Quảng cáo' } });
    expect(assets).toHaveLength(3); // the failed item has no file and is not an asset
    const clip = assets[0]!;
    expect(clip).toMatchObject({ runId: RUN_A, file: 'videos/001.mp4', kind: 'video', idea: 'sunset over the harbour', provider: 'veo-lite', costMicro: 80000, source: 'recipe:idea-to-video', tags: ['Harbour', 'Ad'], folder: 'Quảng cáo' });
    expect(clip.prompt).toContain('golden light');
    expect(assets[1]).toMatchObject({ file: 'images/002.png', kind: 'image', provider: 'nano-banana', costMicro: 50000, tags: [] });
    expect(assets[1]!.shareUrl).toBeUndefined();
  });
  it('old assets without metadata list fine with those fields absent, and kind falls back to the file folder', () => {
    const assets = buildLibrary([old], {});
    expect(assets).toHaveLength(1);
    expect(assets[0]).toMatchObject({ kind: 'video', provider: 'kling', costMicro: 100000 });
    expect(assets[0]!.prompt).toBeUndefined();
    expect(assets[0]!.source).toBeUndefined();
    expect(buildLibrary([{ ...old, id: 'not-a-run', items: old.items }], {})).toEqual([]);
    expect(buildLibrary([{ ...old, items: 'nope' as unknown as HistoryEntry['items'] }], {})).toEqual([]);
  });
  it('exposes a share path only when a token is stored', () => {
    const token = 'a'.repeat(32);
    const assets = buildLibrary([rich], { [`${RUN_A}/videos/001.mp4`]: { tags: [], shareToken: token } });
    expect(assets[0]!.shareUrl).toBe(sharePath(RUN_A, 'videos/001.mp4', token));
    expect(assets[0]!.shareUrl).toContain(`t=${token}`);
  });
});

describe('searchLibrary', () => {
  const assets = buildLibrary([rich, old], { [`${RUN_A}/videos/001.mp4`]: { tags: ['harbour', 'ad'], folder: 'Quảng cáo' } });
  it('searches idea, prompt and tags case-insensitively', () => {
    expect(searchLibrary(assets, { text: 'GOLDEN' }).map((a) => a.file)).toEqual(['videos/001.mp4']);
    expect(searchLibrary(assets, { text: 'teacup' }).map((a) => a.file)).toEqual(['images/002.png']);
    expect(searchLibrary(assets, { text: 'harbour' })).toHaveLength(1);
    expect(searchLibrary(assets, { text: 'zzz' })).toEqual([]);
  });
  it('filters by folder, tag, kind, provider and source, combined', () => {
    expect(searchLibrary(assets, { folder: 'Quảng cáo' })).toHaveLength(1);
    expect(searchLibrary(assets, { tag: 'AD' })).toHaveLength(1);
    expect(searchLibrary(assets, { kind: 'image' }).map((a) => a.file)).toEqual(['images/002.png']);
    expect(searchLibrary(assets, { provider: 'kling' })).toHaveLength(1);
    expect(searchLibrary(assets, { source: 'recipe:idea-to-video' })).toHaveLength(2);
    expect(searchLibrary(assets, { kind: 'video', provider: 'kling' })).toHaveLength(1);
    expect(searchLibrary(assets, {})).toHaveLength(3);
    expect(searchLibrary(assets)).toHaveLength(3);
  });
});

describe('cleanAnnotations', () => {
  it('keeps only well-formed annotations and drops empty or broken ones', () => {
    const out = cleanAnnotations({
      [`${RUN_A}/videos/001.mp4`]: { tags: [' A ', 'a', 'b'], folder: ' F ' },
      [`${RUN_A}/images/002.png`]: { tags: [], shareToken: 'b'.repeat(32) },
      [`${RUN_A}/videos/003.mp4`]: { tags: [] },
      'bad-key': { tags: ['x'] },
      [`${RUN_A}/videos/001.mp4`.replace('001', 'x')]: { tags: ['x'] },
      [`${RUN_A}/videos/002.mp4`]: { tags: 'nope' },
      [`${RUN_A}/videos/004.mp4`]: { tags: [], shareToken: 'short' },
    });
    expect(Object.keys(out).sort()).toEqual([`${RUN_A}/images/002.png`, `${RUN_A}/videos/001.mp4`]);
    expect(out[`${RUN_A}/videos/001.mp4`]).toEqual({ tags: ['a', 'b'], folder: 'F' });
    expect(cleanAnnotations('{broken')).toEqual({});
    expect(cleanAnnotations(null)).toEqual({});
  });
});

describe('service listLibrary / updateLibraryAsset', () => {
  it('lists assets with actual cost + provider + prompt + source, and old runs do not crash it', async () => {
    const s = serviceWithHistory([rich, old]);
    const assets = await s.listLibrary();
    expect(assets).toHaveLength(3);
    expect(assets.find((a) => a.file === 'videos/001.mp4' && a.runId === RUN_A)).toMatchObject({ costMicro: 80000, provider: 'veo-lite', source: 'recipe:idea-to-video' });
    expect(assets.find((a) => a.runId === RUN_B)).toMatchObject({ provider: 'kling' });
    expect(await s.listLibrary({ text: 'teacup' })).toHaveLength(1);
    expect(await s.listLibrary({ kind: 'image' })).toHaveLength(1);
  });
  it('tags/folders CRUD: set, normalise, clear the folder, remove the entry when emptied', async () => {
    const s = serviceWithHistory([rich]);
    const ref = [RUN_A, 'videos/001.mp4'] as const;
    const set = await s.updateLibraryAsset(...ref, { tags: [' Ad ', 'AD', 'cat'], folder: ' Quảng cáo ' });
    expect(set).toMatchObject({ ok: true });
    if (set.ok) expect(set.asset).toMatchObject({ tags: ['ad', 'cat'], folder: 'Quảng cáo' });
    expect((await s.listLibrary())[0]).toMatchObject({ tags: ['ad', 'cat'], folder: 'Quảng cáo' });
    const cleared = await s.updateLibraryAsset(...ref, { folder: null });
    expect(cleared.ok && cleared.asset.folder).toBeUndefined();
    expect(cleared.ok && cleared.asset.tags).toEqual(['ad', 'cat']);
    const emptied = await s.updateLibraryAsset(...ref, { tags: [] });
    expect(emptied.ok && emptied.asset.tags).toEqual([]);
    expect(emptied.ok && emptied.asset.folder).toBeUndefined();
    // The annotation is gone, but the asset itself still lists.
    expect(await s.listLibrary()).toHaveLength(2);
  });
  it('rejects unknown assets and bad references', async () => {
    const s = serviceWithHistory([rich]);
    expect(await s.updateLibraryAsset(RUN_A, 'videos/009.mp4', { tags: ['x'] })).toMatchObject({ ok: false, notFound: true });
    expect(await s.updateLibraryAsset('..', 'videos/001.mp4', { tags: ['x'] })).toMatchObject({ ok: false });
    expect(await s.updateLibraryAsset(RUN_A, '../../etc/passwd', { tags: ['x'] })).toMatchObject({ ok: false });
    expect(await s.shareLibraryAsset(RUN_A, 'videos/009.mp4')).toMatchObject({ ok: false, notFound: true });
  });
  it('annotations survive a restart through the same store', async () => {
    const store = memoryLibraryStore();
    const m = memory();
    const s1 = new SkyloomService({ keys: m.keyStore, config: m.config, library: store, historyReader: async () => [rich], schedulerIntervalMs: 0 });
    await s1.updateLibraryAsset(RUN_A, 'videos/001.mp4', { tags: ['keep'], folder: 'F' });
    const s2 = new SkyloomService({ keys: m.keyStore, config: m.config, library: store, historyReader: async () => [rich], schedulerIntervalMs: 0 });
    const kept = (await s2.listLibrary()).find((a) => a.file === 'videos/001.mp4');
    expect(kept).toMatchObject({ tags: ['keep'], folder: 'F' });
  });
});

describe('service shareLibraryAsset / verifyShareToken', () => {
  it('creates a stable per-asset token; only that token, run and file verify', async () => {
    const s = serviceWithHistory([rich]);
    const first = await s.shareLibraryAsset(RUN_A, 'videos/001.mp4');
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error('share failed');
    expect(first.shareUrl).toMatch(new RegExp(`^/share/${RUN_A}/videos/001\\.mp4\\?t=[0-9a-f]{32}$`));
    const token = new URL(first.shareUrl, 'http://x').searchParams.get('t')!;
    const second = await s.shareLibraryAsset(RUN_A, 'videos/001.mp4');
    expect(second).toEqual(first); // same token: the link does not rotate on every call
    expect(await s.verifyShareToken(RUN_A, 'videos/001.mp4', token)).toBe(true);
    expect(await s.verifyShareToken(RUN_A, 'videos/001.mp4', '0'.repeat(32))).toBe(false);
    expect(await s.verifyShareToken(RUN_A, 'images/002.png', token)).toBe(false);
    expect(await s.verifyShareToken(RUN_B, 'videos/001.mp4', token)).toBe(false);
    expect(await s.verifyShareToken(RUN_A, 'videos/001.mp4', '')).toBe(false);
    // The list now carries the share link for the shared asset only.
    const assets = await s.listLibrary();
    expect(assets.find((a) => a.file === 'videos/001.mp4')!.shareUrl).toBe(first.shareUrl);
    expect(assets.find((a) => a.file === 'images/002.png')!.shareUrl).toBeUndefined();
    // Sharing does not wipe tags/folders, and editing tags does not rotate the token.
    await s.updateLibraryAsset(RUN_A, 'videos/001.mp4', { tags: ['ad'] });
    expect((await s.shareLibraryAsset(RUN_A, 'videos/001.mp4'))).toEqual(first);
    expect((await s.listLibrary()).find((a) => a.file === 'videos/001.mp4')).toMatchObject({ tags: ['ad'] });
  });
  it('without a history reader the Library is empty and sharing reports not found', async () => {
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, schedulerIntervalMs: 0 });
    expect(await s.listLibrary()).toEqual([]);
    expect(await s.shareLibraryAsset(RUN_A, 'videos/001.mp4')).toMatchObject({ ok: false, notFound: true });
    expect(await s.verifyShareToken(RUN_A, 'videos/001.mp4', 'a'.repeat(32))).toBe(false);
  });
});

describe('batch source (step 8)', () => {
  const req = { ideas: ['a'], durationSec: 8, aspect: '9:16' as const, resolution: '720p' as const, expandWithText: false, budgetUsd: 10, strategy: 'cheapest' as const };
  it('a manual enqueue records source manual; an explicit source is kept on the job', async () => {
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, demo: true, demoDelayMs: 1, retryBaseMs: 1, schedulerIntervalMs: 0 });
    const a = await s.enqueue(req);
    expect(a.ok && a.job.source).toBe('manual');
    const b = await s.enqueue(req, undefined, 'recipe:idea-to-video');
    expect(b.ok && b.job.source).toBe('recipe:idea-to-video');
    expect((await s.listQueue()).map((j) => j.source)).toEqual(['manual', 'recipe:idea-to-video']);
  });
  it('approving a webhook pending records recipe:<id>; a routine auto-run records schedule:<id>', async () => {
    const m = memory();
    const s = new SkyloomService({ keys: m.keyStore, config: m.config, demo: true, demoDelayMs: 1, retryBaseMs: 1, schedulerIntervalMs: 0 });
    const p = await s.createPending('idea-to-video', { ideas: ['a'] });
    expect(p.ok).toBe(true);
    if (!p.ok) throw new Error('pending failed');
    const approved = await s.approvePending(p.pending.id);
    expect(approved.ok).toBe(true);
    const created = await s.createSchedule({ name: 'Routine', recipeId: 'idea-to-video', body: { ideas: ['a'] }, cron: '0 9 * * 1', autoRun: true });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('schedule failed');
    await s.runScheduleNow(created.schedule.id);
    const sources = (await s.listQueue()).map((j) => j.source);
    expect(sources).toContain('recipe:idea-to-video');
    expect(sources).toContain(`schedule:${created.schedule.id}`);
  });
});

describe('demo API Library end-to-end', () => {
  it('a demo batch lands in the Library with a file, prompt and actual cost, and tags stick', async () => {
    const api = createDemoApi();
    const out = await api.run({ ideas: ['demo sunset'], durationSec: 8, aspect: '9:16', resolution: '720p', expandWithText: false, budgetUsd: 10, strategy: 'cheapest' });
    expect('error' in out).toBe(false);
    const assets = await api.listLibrary();
    expect(assets).toHaveLength(1);
    expect(assets[0]).toMatchObject({ idea: 'demo sunset', file: 'videos/001.mp4', kind: 'video', source: 'manual' });
    expect(typeof assets[0]!.prompt).toBe('string');
    expect(assets[0]!.prompt!.length).toBeGreaterThan(0);
    expect(typeof assets[0]!.costMicro).toBe('number');
    expect((assets[0]!.costMicro ?? 0)).toBeGreaterThan(0);
    const updated = await api.updateLibraryAsset(assets[0]!.runId, 'videos/001.mp4', { tags: ['demo'], folder: 'Thử' });
    expect(updated.ok).toBe(true);
    expect(await api.listLibrary({ tag: 'demo' })).toHaveLength(1);
    expect(await api.listLibrary({ text: 'nope' })).toHaveLength(0);
    // Demo saves no bytes, so sharing honestly reports that it needs the web server.
    expect(await api.shareLibraryAsset(assets[0]!.runId, 'videos/001.mp4')).toMatchObject({ ok: false });
  }, 30_000);
});
