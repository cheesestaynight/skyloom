import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAuth, createLimiter, hashPassword, resetTokenFingerprint } from '../server/auth.ts';
import type { PasswordResetRecord } from '../server/auth.ts';
import { createWebServer } from '../server/app.ts';
import { loadAuthOverride, saveAuthOverride } from '../server/passwordStore.ts';
import { aesCipher } from '../server/crypto.ts';

const SECRET = 'x'.repeat(40);
let dir: string;
let base: string;
let closeServer: (() => Promise<void>) | undefined;
let nowMs = 1_800_000_000_000;

async function start(over: { password?: string; resetToken?: string; consumedResetTokenFingerprint?: string } = {}) {
  dir = await mkdtemp(join(tmpdir(), 'sky-web-'));
  await mkdir(join(dir, 'static', 'assets'), { recursive: true });
  await writeFile(join(dir, 'static', 'index.html'), '<!doctype html><html><head><title>S</title></head><body></body></html>');
  await writeFile(join(dir, 'static', 'assets', 'a.js'), 'console.log(1)');
  await writeFile(join(dir, 'static', 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  await writeFile(join(dir, 'static', 'secret.txt'), 'nope');
  const auth = createAuth({
    user: 'owner', passwordHash: await hashPassword(over.password ?? 'correct horse battery'), secret: SECRET, now: () => nowMs,
    ...(over.resetToken ? { resetToken: over.resetToken, onPasswordReset: (r: PasswordResetRecord) => saveAuthOverride(join(dir, 'data'), r) } : {}),
    ...(over.consumedResetTokenFingerprint ? { consumedResetTokenFingerprint: over.consumedResetTokenFingerprint } : {}),
  });
  const { server } = createWebServer({ dataDir: join(dir, 'data'), staticDir: join(dir, 'static'), auth, secret: SECRET, serviceOptions: { demo: true, demoDelayMs: 1, retryBaseMs: 1 } });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  closeServer = () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); });
}
beforeEach(() => { nowMs = 1_800_000_000_000; });
afterEach(async () => { await closeServer?.(); closeServer = undefined; if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

const XHR = { 'x-requested-with': 'skyloom', 'content-type': 'application/json' };
const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(base + path, { method: 'POST', headers: { ...XHR, ...headers }, body: JSON.stringify(body) });
async function login(headers: Record<string, string> = {}): Promise<string> {
  const r = await post('/api/login', { user: 'owner', password: 'correct horse battery' }, headers);
  expect(r.status).toBe(200);
  return r.headers.get('set-cookie')!.split(';')[0]!;
}
const get = (path: string, cookie?: string, headers: Record<string, string> = {}) => fetch(base + path, { redirect: 'manual', headers: { ...(cookie ? { cookie } : {}), ...headers } });

describe('auth gate', () => {
  it('serves health and login publicly, everything else needs a session', async () => {
    await start();
    expect((await get('/healthz')).status).toBe(200);
    expect((await get('/login')).status).toBe(200);
    expect((await get('/login.js')).status).toBe(200);
    const fav = await get('/favicon.svg');
    expect(fav.status).toBe(200);
    expect(fav.headers.get('content-type')).toBe('image/svg+xml');
    expect((await get('/apple-touch-icon.png')).status).toBe(404); // allowed name but absent: clean 404
    expect((await get('/secret.txt')).status).toBe(401); // other files in the static folder stay behind the login
    expect((await get('/logo-mark.svg/../secret.txt')).status).toBe(401);
    const home = await get('/');
    expect(home.status).toBe(302);
    expect(home.headers.get('location')).toBe('/login');
    for (const p of ['/api/info', '/api/providers', '/api/history', '/api/queue', '/api/spend', '/api/events', '/api/webhooks', '/api/pending', '/assets/a.js', '/media/x/videos/001.mp4']) expect((await get(p)).status, p).toBe(401);
    expect((await post('/api/run', {})).status).toBe(401);
    expect((await post('/api/draft', {})).status).toBe(401);
    expect((await post('/api/webhooks/idea-to-video/rotate', {})).status).toBe(401);
    expect((await post('/api/pending/p-2026-01-01T00-00-00-000Z-0000/approve', {})).status).toBe(401);
    expect((await post('/api/pending/p-2026-01-01T00-00-00-000Z-0000/reject', {})).status).toBe(401);
    expect((await post('/api/schedules', { name: 'x', recipeId: 'idea-to-video', body: { ideas: ['a'] }, cron: '0 9 * * 1' })).status).toBe(401);
    expect((await post('/api/schedules/s-2026-01-01T00-00-00-000Z-0000/update', { enabled: false })).status).toBe(401);
    expect((await post('/api/schedules/s-2026-01-01T00-00-00-000Z-0000/delete', {})).status).toBe(401);
    expect((await post('/api/schedules/s-2026-01-01T00-00-00-000Z-0000/run-now', {})).status).toBe(401);
    expect((await get('/api/schedules')).status).toBe(401);
    expect((await fetch(base + '/webhook/idea-to-video', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(401); // public path, but still needs its token
    expect((await post('/api/queue/cancel', { id: 'q-2026-01-01T00-00-00-000Z-0000' })).status).toBe(401);
  });

  it('login sets an HttpOnly SameSite=Strict cookie (Secure behind https) and unlocks the app with the web-mode marker', async () => {
    await start();
    const r = await post('/api/login', { user: 'owner', password: 'correct horse battery' });
    const c = r.headers.get('set-cookie')!;
    expect(c).toMatch(/HttpOnly/); expect(c).toMatch(/SameSite=Strict/); expect(c).not.toMatch(/Secure/);
    const secure = await post('/api/login', { user: 'owner', password: 'correct horse battery' }, { 'x-forwarded-proto': 'https' });
    expect(secure.headers.get('set-cookie')).toMatch(/Secure/);
    expect(secure.headers.get('strict-transport-security')).toBeTruthy();
    const cookie = c.split(';')[0]!;
    const html = await (await get('/', cookie)).text();
    expect(html).toContain('<meta name="skyloom-mode" content="web">');
    expect((await get('/assets/a.js', cookie)).status).toBe(200);
    expect(await (await get('/api/info', cookie)).json()).toEqual({ mode: 'web', secureKeys: true });
    const h = (await get('/', cookie)).headers;
    expect(h.get('content-security-policy')).toContain("default-src 'none'");
    expect(h.get('x-frame-options')).toBe('DENY');
  });

  it('rejects wrong credentials, then blocks the client after repeated failures', async () => {
    await start();
    expect((await post('/api/login', { user: 'owner', password: 'nope' })).status).toBe(401);
    expect((await post('/api/login', { user: 'someone', password: 'correct horse battery' })).status).toBe(401);
    expect((await post('/api/login', { user: 5, password: {} })).status).toBe(401);
    for (let i = 0; i < 6; i++) await post('/api/login', { user: 'owner', password: 'bad' + i });
    expect((await post('/api/login', { user: 'owner', password: 'correct horse battery' })).status).toBe(429); // even the right password
  });

  it('rejects forged, expired or tampered session cookies', async () => {
    await start();
    const cookie = await login();
    expect((await get('/api/info', cookie)).status).toBe(200);
    expect((await get('/api/info', cookie.slice(0, -2) + 'xx')).status).toBe(401);
    expect((await get('/api/info', 'sky_session=9999999999999.AAAA')).status).toBe(401);
    nowMs += 8 * 24 * 3600_000;
    expect((await get('/api/info', cookie)).status).toBe(401);
  });

  it('refuses state-changing calls without the custom header or from another origin (CSRF)', async () => {
    await start();
    const cookie = await login();
    const noHeader = await fetch(base + '/api/cancel', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' });
    expect(noHeader.status).toBe(403);
    expect((await post('/api/cancel', {}, { cookie, origin: 'https://evil.example' })).status).toBe(403);
    expect((await post('/api/cancel', {}, { cookie, origin: base })).status).toBe(200);
    expect((await post('/api/login', { user: 'owner', password: 'correct horse battery' }, { origin: 'https://evil.example' })).status).toBe(403);
  });

  it('logout clears the cookie', async () => {
    await start();
    const r = await post('/api/logout', {});
    expect(r.headers.get('set-cookie')).toMatch(/Max-Age=0/);
  });

  it('rejects oversize and malformed bodies cleanly', async () => {
    await start();
    const cookie = await login();
    // The server answers 413 and then drops the connection; on Windows the client can see the reset before the response, so accept either.
    const big = await post('/api/estimate', { x: 'a'.repeat(3 * 1024 * 1024) }, { cookie }).then((r) => r.status, (e: Error) => (/fetch failed/.test(e.message) ? 'reset' : e.message));
    expect([413, 'reset']).toContain(big);
    const bad = await fetch(base + '/api/estimate', { method: 'POST', headers: { ...XHR, cookie }, body: '{not json' });
    expect(bad.status).toBe(400);
  });
});

describe('one-time password reset', () => {
  const TOKEN = 'reset-token-' + 'a'.repeat(52);
  const NEW = 'a brand new password';

  it('is disabled without SKYLOOM_RESET_TOKEN: page renders, POST is 404', async () => {
    await start();
    expect((await get('/reset')).status).toBe(200);
    expect((await get('/reset.js')).status).toBe(200);
    expect((await post('/api/reset-password', { token: TOKEN, password: NEW })).status).toBe(404);
  });

  it('spends the token once, persists only hash + fingerprint, kills old password and sessions', async () => {
    await start({ resetToken: TOKEN });
    const oldCookie = await login();
    expect((await get('/api/info', oldCookie)).status).toBe(200);
    // Wrong token, weak password and mismatched repeat all fail without spending the token.
    expect((await post('/api/reset-password', { token: 'wrong-' + 'b'.repeat(52), password: NEW })).status).toBe(401);
    expect((await post('/api/reset-password', { token: TOKEN, password: 'short' })).status).toBe(400);
    expect((await post('/api/reset-password', { token: TOKEN, password: NEW, confirm: NEW + 'x' })).status).toBe(400);
    const ok = await post('/api/reset-password', { token: TOKEN, password: NEW, confirm: NEW });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('set-cookie')).toMatch(/Max-Age=0/);
    // Same token again: dead, even with another valid password.
    expect((await post('/api/reset-password', { token: TOKEN, password: 'yet another password' })).status).toBe(401);
    // Old password and pre-reset session are dead; the new password works.
    expect((await post('/api/login', { user: 'owner', password: 'correct horse battery' })).status).toBe(401);
    expect((await get('/api/info', oldCookie)).status).toBe(401);
    expect((await post('/api/login', { user: 'owner', password: NEW })).status).toBe(200);
    // The volume file holds a scrypt hash and the token fingerprint only, mode 0600.
    const file = join(dir, 'data', 'config', 'auth-override.json');
    const raw = await readFile(file, 'utf8');
    expect(raw).not.toContain(TOKEN);
    expect(raw).not.toContain(NEW);
    const saved = JSON.parse(raw) as PasswordResetRecord;
    expect(saved.passwordHash).toMatch(/^scrypt\$/);
    expect(saved.consumedResetTokenFingerprint).toBe(createHash('sha256').update(TOKEN).digest('hex'));
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await loadAuthOverride(join(dir, 'data'))).toEqual(saved);
  });

  it('survives a restart: override hash wins over env, spent token stays dead, a fresh token works', async () => {
    await start({ resetToken: TOKEN });
    expect((await post('/api/reset-password', { token: TOKEN, password: NEW })).status).toBe(200);
    const saved = (await loadAuthOverride(join(dir, 'data')))!;
    // Simulate main.ts after restart with the same env token still set.
    const auth = createAuth({
      user: 'admin', passwordHash: saved.passwordHash, secret: SECRET, resetToken: TOKEN,
      consumedResetTokenFingerprint: saved.consumedResetTokenFingerprint,
      onPasswordReset: async () => undefined,
    });
    expect(await auth.checkLogin('admin', NEW)).toBe(true);
    expect(await auth.resetPassword(TOKEN, 'second new password')).toEqual({ ok: false, reason: 'invalid-token' });
    const fresh = createAuth({
      user: 'admin', passwordHash: saved.passwordHash, secret: SECRET, resetToken: 'fresh-token-' + 'c'.repeat(52),
      consumedResetTokenFingerprint: saved.consumedResetTokenFingerprint,
      onPasswordReset: async () => undefined,
    });
    expect(await fresh.resetPassword('fresh-token-' + 'c'.repeat(52), 'second new password')).toEqual({ ok: true });
    expect(await fresh.checkLogin('admin', 'second new password')).toBe(true);
  });

  it('refuses a short reset token and a token with nowhere to persist', async () => {
    expect(() => createAuth({ user: 'a', password: 'x', secret: SECRET, resetToken: 'short', onPasswordReset: async () => undefined })).toThrow(/RESET_TOKEN/);
    expect(() => createAuth({ user: 'a', password: 'x', secret: SECRET, resetToken: TOKEN })).toThrow(/persistence/);
    expect(resetTokenFingerprint(TOKEN)).toBe(createHash('sha256').update(TOKEN).digest('hex'));
  });

  it('a failed persist leaves the old password working and the token unspent', async () => {
    let fail = true;
    const auth = createAuth({
      user: 'admin', passwordHash: await hashPassword('correct horse battery'), secret: SECRET, resetToken: TOKEN,
      onPasswordReset: async () => { if (fail) throw new Error('disk full'); },
    });
    await expect(auth.resetPassword(TOKEN, NEW)).rejects.toThrow(/disk full/);
    expect(await auth.checkLogin('admin', 'correct horse battery')).toBe(true);
    fail = false;
    expect(await auth.resetPassword(TOKEN, NEW)).toEqual({ ok: true });
    expect(await auth.checkLogin('admin', NEW)).toBe(true);
  });
});

describe('api', () => {
  it('stores provider keys encrypted and never returns them', async () => {
    await start();
    const cookie = await login();
    const saved = await (await post('/api/providers/save', { id: 'fal-img', label: 'img', kind: 'fal-image', baseUrl: '', model: '', apiKey: 'fal-very-secret' }, { cookie })).json();
    expect(saved).toEqual({ ok: true });
    const listed = JSON.stringify(await (await get('/api/providers', cookie)).json());
    expect(listed).toContain('fal-img');
    expect(listed).not.toContain('fal-very-secret');
    expect(await readFile(join(dir, 'data', 'config', 'keys.json'), 'utf8')).not.toContain('fal-very-secret');
    expect(await readFile(join(dir, 'data', 'config', 'providers.json'), 'utf8')).not.toContain('fal-very-secret');
    await post('/api/providers/remove', { id: 'fal-img' }, { cookie });
    expect(await (await get('/api/providers', cookie)).json()).toEqual([]);
  });

  it('queues a second batch instead of 409, runs both FIFO, and reports spend', async () => {
    await start();
    const cookie = await login();
    const req = { ideas: ['biển', 'núi'], durationSec: 4, aspect: '9:16', resolution: '720p', expandWithText: false, budgetUsd: 1, strategy: 'cheapest' };
    expect((await post('/api/estimate', req, { cookie }).then((r) => r.json())).ok).toBe(true);
    expect((await post('/api/run', { ...req, ideas: [] }, { cookie })).status).toBe(400);
    const first = await (await post('/api/run', req, { cookie })).json();
    expect(first.job.position).toBe(1);
    const second = await (await post('/api/run', req, { cookie })).json();
    expect(second.job.position).toBe(2); // no more 409: the second batch waits its turn
    let jobs: any[] = [];
    for (let i = 0; i < 100; i++) { jobs = await (await get('/api/queue', cookie)).json(); if (jobs.length === 2 && jobs.every((j) => j.status === 'done')) break; await new Promise((r) => setTimeout(r, 50)); }
    expect(jobs.map((j) => j.status)).toEqual(['done', 'done']);
    expect(jobs[0].finishedAt).toBeLessThanOrEqual(jobs[1].finishedAt);
    const cur: any = await (await get('/api/run/current', cookie)).json();
    expect(cur.state).toBe('done');
    expect(cur.outcome.items).toHaveLength(2);
    expect(cur.outcome.outputDir).toMatch(/^\d{4}-\d{2}-\d{2}T/); // a run id, not a server path
    expect(JSON.stringify(cur)).not.toContain(dir);
    const hist = (await (await get('/api/history', cookie)).json()) as Array<{ id: string; count: number }>;
    expect(hist).toHaveLength(2);
    expect(hist[0]).toMatchObject({ id: cur.outcome.outputDir, count: 2 });
    const spend: any = await (await get('/api/spend', cookie)).json();
    expect(spend.spentToday).toBe(200_000); // 2 batches × 2 ideas × $0.05
    expect(spend.remainingToday).toBe(9_800_000);
    // unknown ids cannot be cancelled
    expect((await post('/api/queue/cancel', { id: 'q-2026-01-01T00-00-00-000Z-0000' }, { cookie })).status).toBe(404);
  });

  it('drafts a batch from a brief in demo mode and refuses an empty brief', async () => {
    await start();
    const cookie = await login();
    const body = { brief: 'quán cà phê buổi sáng', count: 3, durationSec: 4, aspect: '9:16', resolution: '720p', budgetUsd: 1, strategy: 'cheapest' };
    const r = await (await post('/api/draft', body, { cookie })).json();
    expect(r.ok).toBe(true);
    expect(r.draft.ideas).toHaveLength(1); // demo text provider returns a single line, not JSON
    expect(r.draft.estimate).toMatchObject({ ok: true, total: 50_000 });
    expect(r.draft.request.expandWithText).toBe(false);
    const bad = await (await post('/api/draft', { ...body, brief: ' ' }, { cookie })).json();
    expect(bad).toMatchObject({ ok: false, error: expect.stringContaining('brief') });
  });

  it('streams queue events over SSE to a logged-in client only', async () => {
    await start();
    const cookie = await login();
    const ac = new AbortController();
    const res = await fetch(base + '/api/events', { headers: { cookie }, signal: ac.signal });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    await post('/api/run', { ideas: ['a'], durationSec: 4, aspect: '9:16', resolution: '720p', expandWithText: false, budgetUsd: 1, strategy: 'cheapest' }, { cookie });
    let text = '';
    const dec = new TextDecoder();
    for (let i = 0; i < 20 && !text.includes('"type":"done"'); i++) text += dec.decode((await reader.read()).value);
    expect(text).toContain('"type":"start"');
    expect(text).toContain('"type":"done"');
    ac.abort();
    // let the batch finish writing its files before the temp folder is removed
    for (let i = 0; i < 100; i++) { const cur = (await (await get('/api/run/current', cookie)).json()) as { state: string }; if (cur.state !== 'running') break; await new Promise((r) => setTimeout(r, 50)); }
  });
});

describe('media', () => {
  const RUN = '2026-10-17T06-28-31-123Z';
  async function seed() {
    await mkdir(join(dir, 'data', 'runs', RUN, 'videos'), { recursive: true });
    await writeFile(join(dir, 'data', 'runs', RUN, 'videos', '001.mp4'), '0123456789');
    await writeFile(join(dir, 'data', 'runs', RUN, 'batch.json'), '{"secret":"do not serve"}');
  }
  it('serves saved files with types, ranges and a download option', async () => {
    await start(); await seed();
    const cookie = await login();
    const full = await get(`/media/${RUN}/videos/001.mp4`, cookie);
    expect(full.status).toBe(200);
    expect(full.headers.get('content-type')).toBe('video/mp4');
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    expect(await full.text()).toBe('0123456789');
    const part = await get(`/media/${RUN}/videos/001.mp4`, cookie, { range: 'bytes=2-4' });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe('bytes 2-4/10');
    expect(await part.text()).toBe('234');
    expect((await get(`/media/${RUN}/videos/001.mp4`, cookie, { range: 'bytes=50-60' })).status).toBe(416);
    expect((await get(`/media/${RUN}/videos/001.mp4?download=1`, cookie)).headers.get('content-disposition')).toMatch(/^attachment/);
  });
  it('only serves the expected shapes: no traversal, no manifest, no other extensions', async () => {
    await start(); await seed();
    const cookie = await login();
    for (const p of [`/media/${RUN}/batch.json`, `/media/${RUN}/videos/../batch.json`, `/media/..%2F..%2Fconfig/videos/001.mp4`, `/media/${RUN}/videos/001.txt`, '/media/not-a-run/videos/001.mp4', `/media/${RUN}/videos/%2e%2e%2fbatch.json`, `/media/${RUN}/other/001.mp4`]) {
      expect((await get(p, cookie)).status, p).toBe(404);
    }
  });
});

describe('primitives', () => {
  it('aesCipher round-trips, uses a fresh IV, and fails closed on tampering or another secret', () => {
    const c = aesCipher(SECRET);
    const a = c.encrypt('sk-abc'), b = c.encrypt('sk-abc');
    expect(a.equals(b)).toBe(false);
    expect(c.decrypt(a)).toBe('sk-abc');
    const t = Buffer.from(a); t[t.length - 1]! ^= 1;
    expect(() => c.decrypt(t)).toThrow();
    expect(() => aesCipher('y'.repeat(40)).decrypt(a)).toThrow();
    expect(() => aesCipher('short')).toThrow(/32/);
  });
  it('createAuth demands a strong secret and a password', async () => {
    expect(() => createAuth({ user: 'a', password: 'x', secret: 'short' })).toThrow(/32/);
    expect(() => createAuth({ user: 'a', secret: SECRET })).toThrow(/PASSWORD/);
    const a = createAuth({ user: 'a', password: 'plain-pass', secret: SECRET });
    expect(await a.checkLogin('a', 'plain-pass')).toBe(true);
    expect(await a.checkLogin('a', 'plain-pasS')).toBe(false);
  });
  it('limiter forgets after its window', () => {
    let t = 0;
    const l = createLimiter(2, 1000, () => t);
    l.fail('ip'); l.fail('ip');
    expect(l.blocked('ip')).toBe(true);
    t = 1001;
    expect(l.blocked('ip')).toBe(false);
  });
});

describe('webhooks + pending (step 6)', () => {
  const hook = (path: string, token?: string, body: unknown = {}) => fetch(base + path, { method: 'POST', headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' }, body: JSON.stringify(body) });
  async function tokens(cookie: string): Promise<Record<string, string>> {
    const list = await (await get('/api/webhooks', cookie)).json() as Array<{ id: string; token: string }>;
    expect(list).toHaveLength(4);
    return Object.fromEntries(list.map((w) => [w.id, w.token]));
  }
  const pendingIds = async (cookie: string) => (await (await get('/api/pending', cookie)).json()) as Array<{ id: string }>;

  it('trigger creates a quoted pending batch, never enqueues; approve runs it in demo mode', async () => {
    await start();
    const cookie = await login();
    const tk = await tokens(cookie);
    const r = await hook('/webhook/idea-to-video', tk['idea-to-video'], { ideas: ['a'] });
    expect(r.status).toBe(202);
    const body = await r.json() as { ok: boolean; pendingId: string; recipe: string; status: string; estimate: { ok: boolean; total: number } };
    expect(body).toMatchObject({ ok: true, recipe: 'idea-to-video', status: 'awaiting-approval', estimate: { ok: true, total: 100_000 } });
    expect(body.pendingId).toMatch(/^p-/);
    expect(JSON.stringify(body)).not.toContain(tk['idea-to-video']); // the token is never in a webhook response
    expect(await (await get('/api/queue', cookie)).json()).toEqual([]); // nothing enqueued by the trigger
    const pending = await (await get('/api/pending', cookie)).json() as Array<{ id: string; recipeId: string; request: { ideas: string[] } }>;
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ id: body.pendingId, recipeId: 'idea-to-video', request: { ideas: ['a'] } });
    const approved = await post(`/api/pending/${body.pendingId}/approve`, {}, { cookie });
    expect(approved.status).toBe(200);
    expect(await approved.json()).toMatchObject({ ok: true, position: 1 });
    expect(await pendingIds(cookie)).toEqual([]);
    let jobs: Array<{ id: string; status: string; spentMicro: number }> = [];
    for (let i = 0; i < 100; i++) { jobs = await (await get('/api/queue', cookie)).json(); if (jobs[0]?.status === 'done') break; await new Promise((r2) => setTimeout(r2, 50)); }
    expect(jobs[0]?.status).toBe('done');
    expect(jobs[0]?.spentMicro).toBe(100_000);
    expect((await (await get('/api/spend', cookie)).json() as { spentToday: number }).spentToday).toBe(100_000);

    // A rejected pending batch never reaches the queue.
    const r2 = await hook('/webhook/idea-to-image', tk['idea-to-image'], { ideas: ['x'] });
    expect(r2.status).toBe(202);
    const id2 = ((await r2.json()) as { pendingId: string }).pendingId;
    expect((await post(`/api/pending/${id2}/reject`, {}, { cookie })).status).toBe(200);
    expect(await pendingIds(cookie)).toEqual([]);
    expect((await (await get('/api/queue', cookie)).json() as unknown[]).length).toBe(1); // still only the approved job
  });

  it('rejects a missing, wrong or other-recipe token with 401 and never leaks the token', async () => {
    await start();
    const cookie = await login();
    const tk = await tokens(cookie);
    for (const bad of [undefined, '0'.repeat(32), tk['idea-to-image']]) {
      const r = await hook('/webhook/idea-to-video', bad, { ideas: ['a'] });
      expect(r.status).toBe(401);
      expect(JSON.stringify(await r.json())).not.toContain(tk['idea-to-video']);
    }
    expect(await pendingIds(cookie)).toEqual([]);
  });

  it('unknown recipe 404s; bad bodies 400', async () => {
    await start();
    const cookie = await login();
    const tk = await tokens(cookie);
    expect((await hook('/webhook/no-such-recipe', tk['idea-to-video'], { ideas: ['a'] })).status).toBe(404);
    const bad = async (path: string, body: unknown) => {
      const r = await hook(path, tk[path.split('/')[2]!], body);
      expect(r.status).toBe(400);
      expect((await r.json() as { error: string }).error).toBeTruthy();
    };
    await bad('/webhook/idea-to-video', { ideas: [] });
    await bad('/webhook/idea-to-video', { ideas: ['a'], typo: 1 });
    await bad('/webhook/blog-post-5-clips', { ideas: ['a', 'b', 'c', 'd'] });
    await bad('/webhook/product-photo-3-angles', { photoUrl: 'http://example.com/p.jpg' });
    expect(await pendingIds(cookie)).toEqual([]);
  });

  it('rate-limits the 11th call in a minute with 429 + Retry-After', async () => {
    await start();
    const cookie = await login();
    const tk = await tokens(cookie);
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await hook('/webhook/idea-to-image', tk['idea-to-image'], { ideas: ['x'] })).status);
    expect(statuses.slice(0, 10)).toEqual(Array(10).fill(202));
    expect(statuses[10]).toBe(429);
    const r = await hook('/webhook/idea-to-image', tk['idea-to-image'], { ideas: ['x'] });
    expect(r.status).toBe(429);
    expect(r.headers.get('retry-after')).toBe('60');
    expect(await pendingIds(cookie)).toHaveLength(10); // the 10 accepted calls each made one pending batch
  });

  it('rotate replaces the token: old 401s, new works; unknown recipe 404s', async () => {
    await start();
    const cookie = await login();
    const tk = await tokens(cookie);
    const old = tk['idea-to-image']!;
    const rotated = await (await post('/api/webhooks/idea-to-image/rotate', {}, { cookie })).json() as { ok: boolean; token: string };
    expect(rotated.ok).toBe(true);
    expect(rotated.token).toMatch(/^[0-9a-f]{32}$/);
    expect(rotated.token).not.toBe(old);
    expect((await hook('/webhook/idea-to-image', old, { ideas: ['x'] })).status).toBe(401);
    expect((await hook('/webhook/idea-to-image', rotated.token, { ideas: ['x'] })).status).toBe(202);
    expect((await post('/api/webhooks/no-such-recipe/rotate', {}, { cookie })).status).toBe(404);
    expect((await post('/api/webhooks/idea-to-image/rotate', {})).status).toBe(401); // needs the session
    const noHeader = await fetch(base + '/api/webhooks/idea-to-image/rotate', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' });
    expect(noHeader.status).toBe(403); // same CSRF header as the other state-changing /api/* routes
  });

  it('pending approve/reject of unknown ids 404, and need the CSRF header', async () => {
    await start();
    const cookie = await login();
    const id = 'p-2026-01-01T00-00-00-000Z-0000';
    expect((await post(`/api/pending/${id}/approve`, {}, { cookie })).status).toBe(404);
    expect((await post(`/api/pending/${id}/reject`, {}, { cookie })).status).toBe(404);
    const noHeader = await fetch(base + `/api/pending/${id}/approve`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' });
    expect(noHeader.status).toBe(403);
    expect((await get('/api/pending')).status).toBe(401);
    // Schedules: same CSRF rule, unknown ids 404.
    const sid = 's-2026-01-01T00-00-00-000Z-0000';
    expect((await post(`/api/schedules/${sid}/update`, { enabled: false }, { cookie })).status).toBe(404);
    expect((await post(`/api/schedules/${sid}/delete`, {}, { cookie })).status).toBe(404);
    expect((await post(`/api/schedules/${sid}/run-now`, {}, { cookie })).status).toBe(404);
    const noHeaderSched = await fetch(base + `/api/schedules/${sid}/run-now`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' });
    expect(noHeaderSched.status).toBe(403);
  });
});

describe('schedules (step 7)', () => {
  const body = { name: 'Clip sáng thứ 2', recipeId: 'idea-to-video', body: { ideas: ['a'] }, cron: '0 9 * * 1' };
  const list = async (cookie: string) => (await (await get('/api/schedules', cookie)).json()) as Array<{ id: string }>;

  it('creates, lists, updates, runs now and deletes a routine end-to-end in demo mode', async () => {
    await start();
    const cookie = await login();
    expect(await list(cookie)).toEqual([]);
    const created = await post('/api/schedules', body, { cookie });
    expect(created.status).toBe(201);
    const c = await created.json() as { ok: boolean; schedule: { id: string; autoRun: boolean; nextRunAt: number } };
    expect(c).toMatchObject({ ok: true, schedule: { autoRun: false } });
    expect(c.schedule.id).toMatch(/^s-/);
    expect(typeof c.schedule.nextRunAt).toBe('number');
    expect((await list(cookie)).map((s) => s.id)).toEqual([c.schedule.id]);
    // run-now fires immediately: a quoted pending batch appears, nothing is queued.
    const ran = await post(`/api/schedules/${c.schedule.id}/run-now`, {}, { cookie });
    expect(ran.status).toBe(200);
    const r = await ran.json() as { ok: boolean; schedule: { lastResult: string; lastPendingId: string } };
    expect(r).toMatchObject({ ok: true, schedule: { lastResult: 'pending' } });
    expect(r.schedule.lastPendingId).toMatch(/^p-/);
    expect((await (await get('/api/pending', cookie)).json() as Array<{ source: string }>).map((p) => p.source)).toEqual(['schedule']);
    expect(await (await get('/api/queue', cookie)).json()).toEqual([]);
    // Enable auto-run, then run-now enqueues instead of pending.
    const upd = await post(`/api/schedules/${c.schedule.id}/update`, { autoRun: true }, { cookie });
    expect(upd.status).toBe(200);
    expect((await upd.json() as { schedule: { autoRun: boolean } }).schedule.autoRun).toBe(true);
    const ran2 = await post(`/api/schedules/${c.schedule.id}/run-now`, {}, { cookie });
    expect(ran2.status).toBe(200);
    expect((await ran2.json() as { schedule: { lastResult: string } }).schedule.lastResult).toBe('queued');
    let jobs: Array<{ status: string }> = [];
    for (let i = 0; i < 100; i++) { jobs = await (await get('/api/queue', cookie)).json(); if (jobs[0]?.status === 'done') break; await new Promise((r2) => setTimeout(r2, 50)); }
    expect(jobs[0]?.status).toBe('done');
    // Disable, then delete.
    expect((await post(`/api/schedules/${c.schedule.id}/update`, { enabled: false }, { cookie })).status).toBe(200);
    expect((await post(`/api/schedules/${c.schedule.id}/delete`, {}, { cookie })).status).toBe(200);
    expect(await list(cookie)).toEqual([]);
  });

  it('validates cron, recipe id and body with 400', async () => {
    await start();
    const cookie = await login();
    const bad = async (b: unknown) => {
      const r = await post('/api/schedules', b, { cookie });
      expect(r.status).toBe(400);
      expect((await r.json() as { error: string }).error).toBeTruthy();
    };
    await bad({ ...body, cron: '0 9 * *' });
    await bad({ ...body, cron: '0 25 * * *' });
    await bad({ ...body, recipeId: 'no-such-recipe' });
    await bad({ ...body, body: { ideas: [] } });
    await bad({ ...body, body: { ideas: ['a'], typo: 1 } });
    await bad({ ...body, name: ' ' });
    await bad({ ...body, recipeId: 'blog-post-5-clips', body: { ideas: ['a', 'b'] } });
    expect(await list(cookie)).toEqual([]);
    // An invalid update is also 400, and the routine is unchanged.
    const created = await (await post('/api/schedules', body, { cookie })).json() as { schedule: { id: string } };
    expect((await post(`/api/schedules/${created.schedule.id}/update`, { cron: 'x' }, { cookie })).status).toBe(400);
    expect((await list(cookie))).toHaveLength(1);
  });
});

describe('library (step 8)', () => {
  const RUN = '2026-12-04T10-00-00-000Z';
  async function seed() {
    await mkdir(join(dir, 'data', 'runs', RUN, 'videos'), { recursive: true });
    await mkdir(join(dir, 'data', 'runs', RUN, 'images'), { recursive: true });
    await writeFile(join(dir, 'data', 'runs', RUN, 'videos', '001.mp4'), '0123456789');
    await writeFile(join(dir, 'data', 'runs', RUN, 'images', '002.png'), 'PNGDATA');
    await writeFile(join(dir, 'data', 'runs', RUN, 'batch.json'), JSON.stringify({
      source: 'manual',
      outcome: { spentMicro: 130000, items: [
        { idea: 'sunset', ok: true, provider: 'veo-lite', costMicro: 80000, file: 'videos/001.mp4', prompt: 'A slow cinematic shot of the sun setting.' },
        { idea: 'cat', ok: true, provider: 'nano', costMicro: 50000, file: 'images/002.png', prompt: 'A cat in a teacup.' },
      ] },
    }));
  }
  it('needs a session for the Library API; the share route needs its token instead', async () => {
    await start(); await seed();
    expect((await get('/api/library')).status).toBe(401);
    expect((await post('/api/library/asset', {})).status).toBe(401);
    expect((await post('/api/library/share', {})).status).toBe(401);
    expect((await get(`/share/${RUN}/videos/001.mp4`)).status).toBe(404); // no token: same 404 as /media for a missing file
    expect((await get(`/share/${RUN}/videos/001.mp4?t=${'0'.repeat(32)}`)).status).toBe(404);
  });
  it('lists assets with prompt, provider, actual cost and source, and filters server-side', async () => {
    await start(); await seed();
    const cookie = await login();
    const all = await (await get('/api/library', cookie)).json() as Array<Record<string, unknown>>;
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({ runId: RUN, file: 'videos/001.mp4', kind: 'video', provider: 'veo-lite', costMicro: 80000, source: 'manual', tags: [] });
    expect(all[0]!.prompt).toContain('sun setting');
    expect(all[1]).toMatchObject({ file: 'images/002.png', kind: 'image', provider: 'nano', costMicro: 50000 });
    const images = await (await get('/api/library?kind=image', cookie)).json() as unknown[];
    expect(images).toHaveLength(1);
    const found = await (await get('/api/library?text=teacup', cookie)).json() as unknown[];
    expect(found).toHaveLength(1);
    expect(await (await get('/api/library?text=zzz', cookie)).json()).toEqual([]);
    expect(await (await get('/api/library?provider=veo-lite', cookie)).json()).toHaveLength(1);
  });
  it('updates tags/folders, and the change survives in library.json', async () => {
    await start(); await seed();
    const cookie = await login();
    const r = await post('/api/library/asset', { runId: RUN, file: 'videos/001.mp4', patch: { tags: ['Ad', ' harbour '], folder: 'Quảng cáo' } }, { cookie });
    expect(r.status).toBe(200);
    const updated = (await r.json() as { asset: Record<string, unknown> }).asset;
    expect(updated).toMatchObject({ tags: ['ad', 'harbour'], folder: 'Quảng cáo' });
    const listed = await (await get('/api/library?tag=ad', cookie)).json() as Array<Record<string, unknown>>;
    expect(listed).toHaveLength(1);
    expect(JSON.parse(await readFile(join(dir, 'data', 'library.json'), 'utf8'))).toMatchObject({ [`${RUN}/videos/001.mp4`]: { tags: ['ad', 'harbour'], folder: 'Quảng cáo' } });
    expect((await post('/api/library/asset', { runId: RUN, file: 'videos/009.mp4', patch: { tags: ['x'] } }, { cookie })).status).toBe(404);
    expect((await post('/api/library/asset', { runId: RUN, file: '../../etc/passwd', patch: { tags: ['x'] } }, { cookie })).status).toBe(400);
  });
  it('a share link resolves to the asset without a session, and only to that asset', async () => {
    await start(); await seed();
    const cookie = await login();
    const shared = await (await post('/api/library/share', { runId: RUN, file: 'videos/001.mp4' }, { cookie })).json() as { ok: boolean; shareUrl: string };
    expect(shared.ok).toBe(true);
    expect(shared.shareUrl).toMatch(new RegExp(`^/share/${RUN}/videos/001\\.mp4\\?t=[0-9a-f]{32}$`));
    // No session needed — but /media still is (the share link is the only public way in).
    expect((await get(`/media/${RUN}/videos/001.mp4`)).status).toBe(401);
    const res = await get(shared.shareUrl);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('video/mp4');
    expect(await res.text()).toBe('0123456789');
    const token = new URL(shared.shareUrl, 'http://x').searchParams.get('t')!;
    expect((await get(`/share/${RUN}/videos/001.mp4?t=${'0'.repeat(32)}`)).status).toBe(404); // wrong token
    expect((await get(`/share/${RUN}/images/002.png?t=${token}`)).status).toBe(404); // right token, wrong asset
    expect((await get(`/share/${RUN}/videos/%2e%2e%2fbatch.json?t=${token}`, cookie)).status).toBe(404); // traversal (encoded, like the /media test)
    expect((await get(`/share/not-a-run/videos/001.mp4?t=${token}`)).status).toBe(404);
    // Sharing again returns the same link (the token is stable, not rotated per call).
    const again = await (await post('/api/library/share', { runId: RUN, file: 'videos/001.mp4' }, { cookie })).json() as { shareUrl: string };
    expect(again.shareUrl).toBe(shared.shareUrl);
    expect((await post('/api/library/share', { runId: RUN, file: 'videos/009.mp4' }, { cookie })).status).toBe(404);
  });
});

describe('music beds on /media (step 9)', () => {
  const RUN = '2026-10-17T06-28-31-123Z';
  it('serves a saved track as audio/mpeg, still authed, and never via a share link', async () => {
    await start();
    await mkdir(join(dir, 'data', 'runs', RUN, 'audio'), { recursive: true });
    await writeFile(join(dir, 'data', 'runs', RUN, 'audio', '001.mp3'), '0123456789');
    const cookie = await login();
    const full = await get(`/media/${RUN}/audio/001.mp3`, cookie);
    expect(full.status).toBe(200);
    expect(full.headers.get('content-type')).toBe('audio/mpeg');
    expect(await full.text()).toBe('0123456789');
    expect((await get(`/media/${RUN}/audio/001.mp3`)).status).toBe(401); // still needs a login
    expect((await get(`/media/${RUN}/audio/001.mp3?download=1`, cookie)).headers.get('content-disposition')).toMatch(/^attachment/);
    expect((await get(`/share/${RUN}/audio/001.mp3?t=x`, cookie)).status).toBe(404); // share links stay video/image only
    expect((await get(`/media/${RUN}/audio/001.txt`, cookie)).status).toBe(404);
  });
});
