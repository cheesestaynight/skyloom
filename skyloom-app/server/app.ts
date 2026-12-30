import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { extname, join } from 'node:path';
import { getRecipe } from 'skyloom-core';
import { SkyloomService, validateBatch } from '../src/service.ts';
import type { ServiceOptions } from '../src/service.ts';
import type { AppInfo, BatchOutcome, BatchRequest, DraftRequest, LibraryAssetPatch, ProviderInput, QueueJob, ScheduleInput, ScheduleUpdate } from '../src/shared/api.ts';
import { runToFolder } from '../electron/batchRun.ts';
import type { DownloadOptions } from '../electron/download.ts';
import { listHistory, readFirstFrame, RUN_ID } from '../electron/history.ts';
import { encryptedKeyStore, jsonConfigStore, jsonLedgerStore, jsonLibraryStore, jsonPendingStore, jsonQueueStore, jsonScheduleStore } from '../electron/stores.ts';
import type { createAuth } from './auth.ts';
import { createLimiter, parseCookies } from './auth.ts';
import { aesCipher } from './crypto.ts';
import { LOGIN_CSS, LOGIN_HTML, LOGIN_JS, RESET_HTML, RESET_JS } from './loginPage.ts';

export interface WebServerOptions {
  /** Persistent folder (a Railway volume): `config/` holds providers and encrypted keys, `runs/` holds finished batches. */
  dataDir: string;
  /** Folder with the built renderer (index.html + assets/). */
  staticDir: string;
  auth: ReturnType<typeof createAuth>;
  /** Same secret as the auth one; also keys the API-key encryption. */
  secret: string;
  /** Tests only. */
  serviceOptions?: Partial<ServiceOptions>;
  download?: DownloadOptions;
}

const MAX_BODY = 2 * 1024 * 1024;
const COOKIE = 'sky_session';
const MEDIA_TYPES: Record<string, string> = { '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.mp3': 'audio/mpeg' };
const ASSET_TYPES: Record<string, string> = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.map': 'application/json' };
/** Brand files that the login page needs before anyone is signed in. They hold nothing private. */
const PUBLIC_FILES: Record<string, string> = { '/favicon.svg': 'image/svg+xml', '/favicon.ico': 'image/x-icon', '/apple-touch-icon.png': 'image/png', '/logo-mark.svg': 'image/svg+xml' };
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

type Current = { state: 'idle' } | { state: 'running'; startedAt: number } | { state: 'done'; outcome: BatchOutcome } | { state: 'error'; error: string };

export function createWebServer(o: WebServerOptions): { server: Server; service: SkyloomService } {
  const cfgDir = join(o.dataDir, 'config');
  const runsDir = join(o.dataDir, 'runs');
  const sse = new Set<ServerResponse>();
  const broadcast = (e: unknown) => { const line = `data: ${JSON.stringify(e)}\n\n`; for (const r of sse) r.write(line); };
  let current: Current = { state: 'idle' };
  const service = new SkyloomService({
    keys: encryptedKeyStore(cfgDir, aesCipher(o.secret)),
    config: jsonConfigStore(cfgDir),
    queue: jsonQueueStore(o.dataDir),
    ledger: jsonLedgerStore(o.dataDir),
    pending: jsonPendingStore(o.dataDir),
    schedules: jsonScheduleStore(o.dataDir),
    library: jsonLibraryStore(o.dataDir),
    historyReader: () => listHistory(runsDir),
    firstFrameReader: (ref) => readFirstFrame(runsDir, ref),
    onEvent: broadcast,
    // The queue worker runs each batch to its run folder; the wrapper also keeps
    // /api/run/current (the page's live poll) in step with the worker.
    runner: async (job: QueueJob, signal: AbortSignal) => {
      current = { state: 'running', startedAt: Date.now() };
      const out = await runToFolder(service, job.request, runsDir, o.download, { jobId: job.id, signal, source: job.source });
      if ('error' in out) { current = { state: 'error', error: out.error }; return { ok: false, error: out.error }; }
      const { dir: _dir, runId, ...outcome } = out;
      current = { state: 'done', outcome: { ...outcome, outputDir: runId } };
      return { ok: true, spentMicro: outcome.spentMicro, cancelled: outcome.cancelled, outputDir: runId, outcome: { ...outcome, outputDir: runId } };
    },
    ...o.serviceOptions,
  });
  // The scheduler tick lives in the service: start it here (not lazily on the
  // first request) so a due routine fires even when nobody is looking at the page.
  void service.start();
  const ipLimiter = createLimiter(8);
  const globalLimiter = createLimiter(60); // blunts a spread-out guessing attempt that rotates client addresses
  const webhookLimiter = createLimiter(10, 60_000); // 10 webhook calls per recipe per minute, counted after the token checks out
  const resetIpLimiter = createLimiter(8); // failed reset-token guesses per client
  const resetGlobalLimiter = createLimiter(120); // blunts a spread-out token-guessing attempt
  let indexHtml: string | undefined;

  const clientId = (req: IncomingMessage): string => {
    const xff = String(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    return xff.at(-1) ?? req.socket.remoteAddress ?? 'unknown'; // last hop = the proxy's view of the caller; earlier ones are client-supplied
  };
  const isHttps = (req: IncomingMessage) => req.headers['x-forwarded-proto'] === 'https' || Boolean((req.socket as { encrypted?: boolean } | null)?.encrypted);

  function baseHeaders(req: IncomingMessage): Record<string, string> {
    return {
      'content-security-policy': CSP, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
      'cross-origin-opener-policy': 'same-origin', 'permissions-policy': 'camera=(), microphone=(), geolocation=()',
      ...(isHttps(req) ? { 'strict-transport-security': 'max-age=31536000' } : {}),
    };
  }
  function send(req: IncomingMessage, res: ServerResponse, status: number, body: string | Buffer, type: string, extra: Record<string, string> = {}): void {
    res.writeHead(status, { ...baseHeaders(req), 'content-type': type, 'cache-control': 'no-store', ...extra });
    res.end(body);
  }
  const json = (req: IncomingMessage, res: ServerResponse, status: number, v: unknown, extra: Record<string, string> = {}) => send(req, res, status, JSON.stringify(v), 'application/json; charset=utf-8', extra);

  async function readJson(req: IncomingMessage): Promise<unknown> {
    if (Number(req.headers['content-length']) > MAX_BODY) throw Object.assign(new Error('too large'), { status: 413 });
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const c of req) {
      n += (c as Buffer).length;
      if (n > MAX_BODY) throw Object.assign(new Error('too large'), { status: 413 });
      chunks.push(c as Buffer);
    }
    try { return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch { throw Object.assign(new Error('bad json'), { status: 400 }); }
  }
  /** State-changing calls must come from our own page: custom header (not sendable cross-site without CORS) plus same-host Origin. */
  function sameSiteOk(req: IncomingMessage): boolean {
    if (req.headers['x-requested-with'] !== 'skyloom') return false;
    const origin = req.headers.origin;
    if (!origin) return true;
    try { return new URL(origin).host === req.headers.host; } catch { return false; }
  }

  async function serveMedia(req: IncomingMessage, res: ServerResponse, path: string, query: URLSearchParams): Promise<void> {
    // `audio` is the step-9 music bed (`audio/NNN.mp3`): same authed route as the
    // clips, so the owner can fetch a track on web. Share links stay video/image only.
    const m = /^\/media\/([^/]+)\/(videos|images|audio)\/(\d{3}\.(?:mp4|webm|mov|jpg|png|webp|mp3))$/.exec(path);
    if (!m || !RUN_ID.test(m[1]!)) return json(req, res, 404, { error: 'Không tìm thấy.' });
    const file = join(runsDir, m[1]!, m[2]!, m[3]!);
    let size: number;
    try { size = (await stat(file)).size; } catch { return json(req, res, 404, { error: 'Không tìm thấy.' }); }
    const type = MEDIA_TYPES[extname(file)] ?? 'application/octet-stream';
    let start = 0, end = size - 1, status = 200;
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
    if (range && (range[1] || range[2])) {
      if (range[1]) { start = Number(range[1]); if (range[2]) end = Math.min(end, Number(range[2])); } else { start = Math.max(0, size - Number(range[2])); }
      if (start > end || start >= size) { res.writeHead(416, { ...baseHeaders(req), 'content-range': `bytes */${size}` }); return void res.end(); }
      status = 206;
    }
    res.writeHead(status, {
      ...baseHeaders(req), 'content-type': type, 'accept-ranges': 'bytes', 'content-length': String(end - start + 1), 'cache-control': 'private, max-age=3600',
      'content-disposition': `${query.get('download') === '1' ? 'attachment' : 'inline'}; filename="${m[3]}"`,
      ...(status === 206 ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
    });
    if (req.method === 'HEAD') return void res.end();
    createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
  }

  async function serveStatic(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const name = /^\/assets\/([A-Za-z0-9._-]+)$/.exec(path)?.[1];
    if (!name) return json(req, res, 404, { error: 'Không tìm thấy.' });
    try {
      const buf = await readFile(join(o.staticDir, 'assets', name));
      send(req, res, 200, buf, ASSET_TYPES[extname(name)] ?? 'application/octet-stream', { 'cache-control': 'private, max-age=86400' });
    } catch { json(req, res, 404, { error: 'Không tìm thấy.' }); }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://x');
    const path = url.pathname;
    const method = req.method ?? 'GET';

    // ---- public
    if (path === '/healthz') return send(req, res, 200, 'ok', 'text/plain');
    if (method === 'GET' && PUBLIC_FILES[path]) {
      try { return send(req, res, 200, await readFile(join(o.staticDir, path.slice(1))), PUBLIC_FILES[path]!, { 'cache-control': 'public, max-age=86400' }); }
      catch { return json(req, res, 404, { error: 'Không tìm thấy.' }); }
    }
    if (method === 'GET' && path === '/login') return send(req, res, 200, LOGIN_HTML, 'text/html; charset=utf-8');
    if (method === 'GET' && path === '/login.css') return send(req, res, 200, LOGIN_CSS, 'text/css; charset=utf-8', { 'cache-control': 'public, max-age=3600' });
    if (method === 'GET' && path === '/login.js') return send(req, res, 200, LOGIN_JS, 'text/javascript; charset=utf-8', { 'cache-control': 'public, max-age=3600' });
    if (method === 'POST' && path === '/api/login') {
      if (!sameSiteOk(req)) return json(req, res, 403, { error: 'Yêu cầu không hợp lệ.' });
      const id = clientId(req);
      if (ipLimiter.blocked(id) || globalLimiter.blocked('all')) return json(req, res, 429, { error: 'Thử lại sau.' }, { 'retry-after': '900' });
      const b = (await readJson(req)) as { user?: unknown; password?: unknown };
      const ok = typeof b.user === 'string' && typeof b.password === 'string' && b.user.length < 200 && b.password.length < 500 && (await o.auth.checkLogin(b.user, b.password));
      if (!ok) { ipLimiter.fail(id); globalLimiter.fail('all'); return json(req, res, 401, { error: 'Sai tên đăng nhập hoặc mật khẩu.' }); }
      ipLimiter.ok(id);
      const s = o.auth.newSession();
      return json(req, res, 200, { ok: true }, { 'set-cookie': `${COOKIE}=${s.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${s.maxAgeSec}${isHttps(req) ? '; Secure' : ''}` });
    }
    // ---- one-time password reset: GET page + POST. The token comes from
    // SKYLOOM_RESET_TOKEN (set server-side by the operator, never issued by the app);
    // a successful reset persists the new scrypt hash to the data volume and spends
    // the token for good. Disabled entirely when no token is configured.
    if (method === 'GET' && path === '/reset') return send(req, res, 200, RESET_HTML, 'text/html; charset=utf-8');
    if (method === 'GET' && path === '/reset.js') return send(req, res, 200, RESET_JS, 'text/javascript; charset=utf-8', { 'cache-control': 'public, max-age=3600' });
    if (method === 'POST' && path === '/api/reset-password') {
      if (!sameSiteOk(req)) return json(req, res, 403, { error: 'Invalid request.' });
      if (!o.auth.resetEnabled) return json(req, res, 404, { error: 'Not found.' });
      const id = clientId(req);
      if (resetIpLimiter.blocked(id) || resetGlobalLimiter.blocked('all')) return json(req, res, 429, { error: 'Too many attempts. Try again later.' }, { 'retry-after': '900' });
      const b = (await readJson(req)) as { token?: unknown; password?: unknown; confirm?: unknown };
      if (typeof b.token !== 'string' || typeof b.password !== 'string' || b.token.length > 500 || b.password.length > 500) {
        return json(req, res, 400, { error: 'Invalid request.' });
      }
      if (b.confirm !== undefined && b.confirm !== b.password) return json(req, res, 400, { error: 'Passwords do not match.' });
      const r = await o.auth.resetPassword(b.token, b.password);
      if (!r.ok) {
        if (r.reason === 'weak-password') return json(req, res, 400, { error: 'Password must be at least 10 characters.' });
        resetIpLimiter.fail(id); resetGlobalLimiter.fail('all');
        return json(req, res, 401, { error: 'This reset link is invalid or has already been used.' });
      }
      resetIpLimiter.ok(id);
      // Old sessions die with the credential change (see auth.ts); clear this browser's cookie too.
      return json(req, res, 200, { ok: true }, { 'set-cookie': `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${isHttps(req) ? '; Secure' : ''}` });
    }
    if (method === 'POST' && path === '/api/logout') {
      if (!sameSiteOk(req)) return json(req, res, 403, { error: 'Yêu cầu không hợp lệ.' });
      return json(req, res, 200, { ok: true }, { 'set-cookie': `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${isHttps(req) ? '; Secure' : ''}` });
    }

    // ---- public webhook (step 6): POST /webhook/<recipe> — creates a QUOTED but
    // UNAPPROVED pending batch. It never enqueues or runs: the owner approves it in
    // the UI. One token per recipe (Bearer), constant-time check, no hint which part failed.
    const webhookMatch = method === 'POST' ? /^\/webhook\/([A-Za-z0-9][A-Za-z0-9-]{0,39})$/.exec(path) : null;
    if (webhookMatch) {
      const recipeId = webhookMatch[1]!;
      if (!getRecipe(recipeId)) return json(req, res, 404, { error: 'Không tìm thấy công thức.' });
      const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
      if (!token || !(await service.verifyWebhookToken(recipeId, token))) return json(req, res, 401, { error: 'Token webhook không hợp lệ.' });
      if (webhookLimiter.blocked(recipeId)) return json(req, res, 429, { error: 'Quá nhiều yêu cầu, thử lại sau một phút.' }, { 'retry-after': '60' });
      webhookLimiter.fail(recipeId);
      const created = await service.createPending(recipeId, await readJson(req));
      if (!created.ok) return json(req, res, 400, { error: created.error });
      return json(req, res, 202, { ok: true, pendingId: created.pending.id, recipe: recipeId, status: 'awaiting-approval', estimate: created.pending.estimate });
    }

    // ---- public share link (step 8): GET /share/<runId>/<kind>/<file>?t=<token>
    // /media needs a login, so a shared asset gets its own bearer link instead:
    // the token is a per-asset 128-bit random value stored in library.json, and
    // the route serves exactly that one asset — no session, no listing, no
    // guessing (a wrong or missing token is a plain 404, same as /media).
    // Anyone holding the link can view the asset; there is no expiry, and a
    // link dies only when its token is replaced by sharing the asset again.
    const shareMatch = method === 'GET' ? /^\/share\/([^/]+)\/(videos|images)\/(\d{3}\.(?:mp4|webm|mov|jpg|png|webp))$/.exec(path) : null;
    if (shareMatch) {
      const token = url.searchParams.get('t') ?? '';
      if (!token || !(await service.verifyShareToken(shareMatch[1]!, `${shareMatch[2]!}/${shareMatch[3]!}`, token))) return json(req, res, 404, { error: 'Không tìm thấy.' });
      return serveMedia(req, res, `/media/${shareMatch[1]!}/${shareMatch[2]!}/${shareMatch[3]!}`, url.searchParams);
    }

    // ---- everything below needs a valid session
    if (!o.auth.checkSession(parseCookies(req.headers.cookie)[COOKIE])) {
      if (method === 'GET' && (path === '/' || path === '/index.html')) { res.writeHead(302, { ...baseHeaders(req), location: '/login', 'cache-control': 'no-store' }); return void res.end(); }
      return json(req, res, 401, { error: 'Chưa đăng nhập.' });
    }
    if (method === 'GET' || method === 'HEAD') {
      if (path === '/' || path === '/index.html') {
        indexHtml ??= (await readFile(join(o.staticDir, 'index.html'), 'utf8')).replace('<head>', '<head>\n  <meta name="skyloom-mode" content="web">');
        return send(req, res, 200, indexHtml, 'text/html; charset=utf-8');
      }
      if (path.startsWith('/assets/')) return serveStatic(req, res, path);
      if (path.startsWith('/media/')) return serveMedia(req, res, path, url.searchParams);
      if (path === '/api/info') return json(req, res, 200, { mode: 'web', secureKeys: true } satisfies AppInfo);
      if (path === '/api/providers') return json(req, res, 200, await service.listProviders());
      if (path === '/api/webhooks') return json(req, res, 200, await service.listWebhooks());
      if (path === '/api/pending') return json(req, res, 200, await service.listPending());
      if (path === '/api/schedules') return json(req, res, 200, await service.listSchedules());
      if (path === '/api/history') return json(req, res, 200, await listHistory(runsDir));
      // Library (step 8): enriched assets with search/filter, same login + CSRF as the other /api/* routes.
      if (path === '/api/library') {
        return json(req, res, 200, await service.listLibrary({
          ...(url.searchParams.get('text') ? { text: url.searchParams.get('text')! } : {}),
          ...(url.searchParams.get('folder') ? { folder: url.searchParams.get('folder')! } : {}),
          ...(url.searchParams.get('tag') ? { tag: url.searchParams.get('tag')! } : {}),
          ...(url.searchParams.get('kind') === 'image' || url.searchParams.get('kind') === 'video' ? { kind: url.searchParams.get('kind') as 'image' | 'video' } : {}),
          ...(url.searchParams.get('provider') ? { provider: url.searchParams.get('provider')! } : {}),
          ...(url.searchParams.get('source') ? { source: url.searchParams.get('source')! } : {}),
        }));
      }
      if (path === '/api/queue') return json(req, res, 200, await service.listQueue());
      if (path === '/api/spend') return json(req, res, 200, await service.spend());
      if (path === '/api/run/current') return json(req, res, 200, current);
      if (path === '/api/events') {
        if (sse.size >= 20) return json(req, res, 503, { error: 'Quá nhiều kết nối.' });
        res.writeHead(200, { ...baseHeaders(req), 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
        res.write(': ok\n\n');
        sse.add(res);
        const beat = setInterval(() => res.write(': \n\n'), 20_000);
        req.on('close', () => { clearInterval(beat); sse.delete(res); });
        return;
      }
      return json(req, res, 404, { error: 'Không tìm thấy.' });
    }
    if (method === 'POST') {
      if (!sameSiteOk(req)) return json(req, res, 403, { error: 'Yêu cầu không hợp lệ.' });
      if (path === '/api/providers/save') return json(req, res, 200, await service.saveProvider((await readJson(req)) as ProviderInput));
      if (path === '/api/providers/remove') { const b = (await readJson(req)) as { id?: unknown }; await service.removeProvider(String(b.id ?? '')); return json(req, res, 200, { ok: true }); }
      if (path === '/api/estimate') return json(req, res, 200, await service.estimate((await readJson(req)) as BatchRequest));
      if (path === '/api/draft') return json(req, res, 200, await service.draftBatch((await readJson(req)) as DraftRequest));
      const rotateMatch = /^\/api\/webhooks\/([A-Za-z0-9][A-Za-z0-9-]{0,39})\/rotate$/.exec(path);
      if (rotateMatch) {
        const r = await service.rotateWebhookToken(rotateMatch[1]!);
        if (!r.ok) return json(req, res, 404, { error: r.error });
        return json(req, res, 200, r);
      }
      const pendingMatch = /^\/api\/pending\/([^/]+)\/(approve|reject)$/.exec(path);
      if (pendingMatch) {
        const id = decodeURIComponent(pendingMatch[1]!);
        const r = pendingMatch[2] === 'approve' ? await service.approvePending(id) : await service.rejectPending(id);
        if (!r.ok) return json(req, res, 'notFound' in r && r.notFound ? 404 : 400, { error: r.error });
        return json(req, res, 200, r);
      }
      // Schedules (step 7): authed management, same login + CSRF as the other /api/* routes.
      if (path === '/api/schedules') {
        const r = await service.createSchedule((await readJson(req)) as ScheduleInput);
        if (!r.ok) return json(req, res, 400, { error: r.error });
        return json(req, res, 201, r);
      }
      const scheduleMatch = /^\/api\/schedules\/([^/]+)\/(update|delete|run-now)$/.exec(path);
      if (scheduleMatch) {
        const id = decodeURIComponent(scheduleMatch[1]!);
        const action = scheduleMatch[2]!;
        const r = action === 'update' ? await service.updateSchedule(id, (await readJson(req)) as ScheduleUpdate)
          : action === 'delete' ? await service.deleteSchedule(id)
          : await service.runScheduleNow(id);
        if (!r.ok) return json(req, res, 'notFound' in r && r.notFound ? 404 : 400, { error: r.error });
        return json(req, res, 200, r);
      }
      if (path === '/api/cancel') { await service.cancel(); return json(req, res, 200, { ok: true }); }
      if (path === '/api/library/asset') {
        const b = (await readJson(req)) as { runId?: unknown; file?: unknown; patch?: unknown };
        const r = await service.updateLibraryAsset(String(b.runId ?? ''), String(b.file ?? ''), (b.patch ?? {}) as LibraryAssetPatch);
        if (!r.ok) return json(req, res, 'notFound' in r && r.notFound ? 404 : 400, { error: r.error });
        return json(req, res, 200, r);
      }
      if (path === '/api/library/share') {
        const b = (await readJson(req)) as { runId?: unknown; file?: unknown };
        const r = await service.shareLibraryAsset(String(b.runId ?? ''), String(b.file ?? ''));
        if (!r.ok) return json(req, res, 'notFound' in r && r.notFound ? 404 : 400, { error: r.error });
        return json(req, res, 200, r);
      }
      if (path === '/api/queue/cancel') {
        const b = (await readJson(req)) as { id?: unknown };
        const r = await service.cancelJob(String(b.id ?? ''));
        if (!r.ok) return json(req, res, 404, { error: r.error });
        return json(req, res, 200, { ok: true });
      }
      if (path === '/api/run') {
        const r = (await readJson(req)) as BatchRequest;
        const bad = validateBatch(r);
        if (bad) return json(req, res, 400, { error: bad });
        // Step 4: no more 409 — a batch that arrives while another runs waits FIFO in the durable queue.
        const enq = await service.enqueue(r);
        if (!enq.ok) return json(req, res, 400, { error: enq.error });
        return json(req, res, 202, { ok: true, job: { id: enq.job.id, status: enq.job.status, position: enq.position } });
      }
    }
    return json(req, res, 404, { error: 'Không tìm thấy.' });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e: { status?: number; message?: string }) => {
      if (res.headersSent) return void res.destroy();
      if (e.status === 413 || e.status === 400) {
        // Answer first, then drop the connection so an oversize upload cannot keep streaming into the server.
        json(req, res, e.status, { error: e.status === 413 ? 'Dữ liệu quá lớn.' : 'Dữ liệu không hợp lệ.' }, { connection: 'close' });
        if (e.status === 413) res.on('finish', () => req.destroy());
        return;
      }
      console.error(`${req.method} ${req.url?.split('?')[0]} failed:`, e.message); // message only: never request bodies, which can hold API keys
      json(req, res, 500, { error: 'Lỗi máy chủ.' });
    });
  });
  server.requestTimeout = 0; // SSE and slow uploads are bounded elsewhere
  return { server, service };
}
