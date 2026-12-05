import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listHistory, readFirstFrame, runDir, runIdToDate } from '../electron/history.ts';

let base: string;
beforeEach(async () => { base = await mkdtemp(join(tmpdir(), 'sky-h-')); });
afterEach(async () => { await rm(base, { recursive: true, force: true }); });
const run = async (id: string, content: unknown) => { await mkdir(join(base, id), { recursive: true }); await writeFile(join(base, id, 'batch.json'), typeof content === 'string' ? content : JSON.stringify(content)); };

describe('listHistory', () => {
  it('lists runs newest first with counts, spend and per-item details', async () => {
    await run('2026-10-16T01-00-00-000Z', { outcome: { spentMicro: 100, items: [{ idea: 'a', ok: true, provider: 'p', costMicro: 100, file: 'videos/001.mp4' }] } });
    await run('2026-10-17T06-28-31-123Z', { outcome: { spentMicro: 600000, cancelled: false, items: [{ idea: 'x', ok: true, provider: 'fal', costMicro: 200000, file: 'videos/001.mp4' }, { idea: 'y', ok: false, error: 'boom' }] } });
    const h = await listHistory(base);
    expect(h.map((e) => e.id)).toEqual(['2026-10-17T06-28-31-123Z', '2026-10-16T01-00-00-000Z']);
    expect(h[0]).toMatchObject({ createdAt: '2026-10-17T06:28:31.123Z', count: 2, okCount: 1, spentMicro: 600000, cancelled: false });
    expect(h[0]!.items[1]).toEqual({ idea: 'y', ok: false, error: 'boom' });
  });
  it('skips broken/oversize files and unrelated folders, keeps only known typed fields', async () => {
    await run('2026-10-17T00-00-00-000Z', 'not json');
    await run('2026-10-17T00-00-01-000Z', { outcome: { items: [{ idea: 5, ok: 'yes', provider: { x: 1 }, costMicro: 'a', file: ['x'], secret: 'k' }, null, 7], spentMicro: 'x' } });
    await mkdir(join(base, 'random-folder'));
    await run('2026-10-17T00-00-02-000Z', { outcome: { items: 'nope' } });
    const h = await listHistory(base);
    expect(h.map((e) => e.id)).toEqual(['2026-10-17T00-00-02-000Z', '2026-10-17T00-00-01-000Z']);
    expect(h[1]!.items).toEqual([{ idea: '', ok: false }, { idea: '', ok: false }, { idea: '', ok: false }]);
    expect(h[1]!.spentMicro).toBe(0);
    expect(JSON.stringify(h)).not.toContain('"k"');
    expect(h[0]!.count).toBe(0);
  });
  it('returns [] when the folder does not exist yet, and respects the limit', async () => {
    expect(await listHistory(join(base, 'nope'))).toEqual([]);
    for (let i = 0; i < 5; i++) await run(`2026-10-17T00-00-0${i}-000Z`, { outcome: { items: [] } });
    expect(await listHistory(base, 2)).toHaveLength(2);
  });
  it('reads per-asset metadata (step 8): prompt, kind and the run source; old manifests without them list fine', async () => {
    await run('2026-12-04T10-00-00-000Z', {
      source: 'schedule:s-2026-12-04T00-00-00-000Z-0000',
      outcome: { spentMicro: 130000, items: [
        { idea: 'sunset', ok: true, provider: 'veo-lite', costMicro: 80000, file: 'videos/001.mp4', prompt: 'A slow cinematic shot of the sun setting.' },
        { idea: 'cat', ok: true, provider: 'nano', costMicro: 50000, file: 'images/002.png', prompt: 'A cat in a teacup.' },
      ] },
    });
    await run('2026-12-03T09-00-00-000Z', { outcome: { spentMicro: 100000, items: [{ idea: 'old', ok: true, provider: 'kling', costMicro: 100000, file: 'videos/001.mp4' }] } });
    const h = await listHistory(base);
    expect(h[0]).toMatchObject({ source: 'schedule:s-2026-12-04T00-00-00-000Z-0000' });
    expect(h[0]!.items[0]).toEqual({ idea: 'sunset', ok: true, provider: 'veo-lite', costMicro: 80000, file: 'videos/001.mp4', prompt: 'A slow cinematic shot of the sun setting.', kind: 'video' });
    expect(h[0]!.items[1]).toMatchObject({ kind: 'image', prompt: 'A cat in a teacup.' });
    expect(h[1]!.items[0]).toMatchObject({ kind: 'video', provider: 'kling' });
    expect(h[1]!.items[0]!.prompt).toBeUndefined();
    expect(h[1]!.source).toBeUndefined();
  });
});

describe('runDir', () => {
  it('only accepts the exact folder-name shape (no traversal)', () => {
    expect(runDir('/b', '2026-10-17T06-28-31-123Z')).toBe(join('/b', '2026-10-17T06-28-31-123Z'));
    for (const bad of ['..', '../x', '/etc', '2026-10-17T06-28-31-123Z/../..', '', 5, null]) expect(runDir('/b', bad)).toBeUndefined();
    expect(runIdToDate('2026-10-17T06-28-31-123Z')).toBe('2026-10-17T06:28:31.123Z');
  });
});

describe('readFirstFrame', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const seed = async () => {
    await mkdir(join(base, '2026-12-04T10-00-00-000Z', 'images'), { recursive: true });
    await writeFile(join(base, '2026-12-04T10-00-00-000Z', 'images', '001.png'), png);
  };
  it('reads a saved still as a data URI with its file name', async () => {
    await seed();
    const r = await readFirstFrame(base, { runId: '2026-12-04T10-00-00-000Z', file: 'images/001.png' });
    expect(r).toEqual({ ok: true, dataUri: `data:image/png;base64,${png.toString('base64')}`, name: '001.png' });
  });
  it('rejects bad run ids, traversal, non-images and missing files', async () => {
    await seed();
    for (const ref of [
      { runId: '..', file: 'images/001.png' },
      { runId: '2026-12-04T10-00-00-000Z', file: '../../etc/passwd' },
      { runId: '2026-12-04T10-00-00-000Z', file: 'images/001.mp4' },
      { runId: '2026-12-04T10-00-00-000Z', file: 'batch.json' },
      { runId: '2026-12-04T10-00-00-000Z', file: 'images/002.png' },
      { runId: '2026-12-05T10-00-00-000Z', file: 'images/001.png' },
    ]) expect(await readFirstFrame(base, ref)).toMatchObject({ ok: false });
  });
});

describe('music beds in history (step 9)', () => {
  it('reads audio fields back from batch.json', async () => {
    await run('2026-12-05T00-00-00-000Z', { outcome: { spentMicro: 100, cancelled: false, items: [
      { idea: 'a', ok: true, provider: 'kling', costMicro: 420_000, file: 'videos/001.mp4', audioUrl: 'https://cdn/t.mp3', audioCostMicro: 80_000, audioFile: 'audio/001.mp3' },
      { idea: 'b', ok: true, provider: 'kling', costMicro: 420_000, file: 'videos/002.mp4', audioError: 'nhạc lỗi' },
    ] } });
    const entries = await listHistory(base);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.items[0]).toMatchObject({ audioFile: 'audio/001.mp3', audioUrl: 'https://cdn/t.mp3', audioCostMicro: 80_000 });
    expect(entries[0]!.items[1]).toMatchObject({ audioError: 'nhạc lỗi' });
  });
});
