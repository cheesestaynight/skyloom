import { FAL_PRESETS } from 'skyloom-core';
import { MAX_IDEAS_FILE_BYTES, parseIdeasFile } from './ideas.ts';
import type { QueueEvent } from 'skyloom-core';
import { createDemoApi } from './demoApi.ts';
import { createWebApi } from './webApi.ts';
import { searchLibrary } from './library.ts';
import { recentFailedJobs } from './queueView.ts';
import type { BatchOutcome, BatchRequest, ChatDraft, DraftRequest, EstimateResult, LibraryAsset, PendingBatch, ProviderInput, QueueJob, RecipeInfo, Schedule, ScheduleInput, SkyloomApi } from './shared/api.ts';

const webMode = document.querySelector('meta[name="skyloom-mode"]')?.getAttribute('content') === 'web'; // set by the web server
const api: SkyloomApi = window.skyloom ?? (webMode ? createWebApi() : createDemoApi());
const usdText = (micro: number) => `$${(micro / 1e6).toFixed(micro < 1e4 ? 4 : 2)}`;

// Tiny DOM helper. Text always goes through textContent, never innerHTML, so user/provider text cannot inject markup.
function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, string | boolean | number | ((e: Event) => void) | undefined> = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === false) continue;
    if (typeof v === 'function') el.addEventListener(k.replace(/^on/, ''), v);
    else if (k === 'class') el.className = String(v);
    else if (k === 'value') (el as HTMLInputElement).value = String(v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  el.append(...kids);
  return el;
}
const field = (label: string, input: HTMLElement, hint?: string) => h('div', { class: 'fld' }, h('label', {}, label), input, ...(hint ? [h('div', { class: 'hint' }, hint)] : []));

const root = document.getElementById('app')!;
let tab: 'batch' | 'chat' | 'history' | 'providers' = 'batch';
/** A Library image picked in History as the next batch's first frame: set by historyView, consumed by batchView. */
let pendingFirstFrame: { runId: string; file: string; idea: string } | undefined;
/** Queue poller for the batch tab: cleared when the tab is rebuilt or the page hides. */
let queueTimer: ReturnType<typeof setInterval> | undefined;
/** Library poller for the history tab: same 2 s rhythm as the queue cards, cleared on tab switch or page hide. */
let libraryTimer: ReturnType<typeof setInterval> | undefined;
/** Chat tab state, in-memory only: past brief → draft exchanges, the draft on screen, and the brief text (kept across tab switches). */
let chatLog: Array<{ brief: string; count: number; quote: string }> = [];
let chatDraft: ChatDraft | undefined;
let chatBriefText = '';

/** Quote lines shared by the batch tab and the chat tab: the combined quote plus one line per video provider. */
function estimateNodes(r: EstimateResult, req: BatchRequest): (Node | string)[] {
  if (!r.ok) return [r.error];
  const nodes: (Node | string)[] = [`${r.text}${r.total / 1e6 > req.budgetUsd ? ' — vượt ngân sách, các mục cuối sẽ bị bỏ qua.' : ''}`];
  // The audio leg is its own line (the combined quote above already includes it).
  if (r.audio) nodes.push(h('div', {}, r.audio.text));
  const unit = req.mode === 'chain' ? 'cặp ảnh+video' : 'clip';
  for (const row of r.breakdown ?? []) {
    nodes.push(h('div', {}, row.unavailable !== undefined
      ? `${row.label}: — (${row.unavailable})`
      : `${row.label}: ${usdText(row.perItem)}/${unit} (${req.durationSec}s × ${usdText(row.perSecond ?? 0)}/s${row.audio === true ? ', có tiếng' : row.audio === false ? ', không tiếng' : ''})`));
  }
  return nodes;
}

async function render(): Promise<void> {
  // Leaving the Library tab stops its 2 s poll (the batch tab's poller stops itself when idle instead).
  if (tab !== 'history' && libraryTimer) { clearInterval(libraryTimer); libraryTimer = undefined; }
  const info = await api.info();
  const body = tab === 'batch' ? await batchView() : tab === 'chat' ? await chatView() : tab === 'history' ? await historyView(info.mode === 'demo') : await providersView(info.mode === 'demo' || info.secureKeys, info.mode === 'demo');
  root.replaceChildren(
    h('div', { class: 'app' },
      h('header', { class: 'top' },
        h('span', { class: 'brand' }, h('img', { src: './logo-mark.svg', alt: '', class: 'brand-mark' }), 'Skyloom'),
        h('span', { class: `badge${info.mode === 'demo' ? ' warn' : ''}` }, info.mode === 'demo' ? 'Chạy thử' : info.mode === 'web' ? 'Web' : 'Máy tính'),
        h('nav', { class: 'tabs', role: 'tablist' },
          ...(['batch', 'chat', 'history', 'providers'] as const).map((t) =>
            h('button', { role: 'tab', 'aria-selected': tab === t, onclick: () => { tab = t; void render(); } }, t === 'batch' ? 'Tạo lô' : t === 'chat' ? 'Trò chuyện' : t === 'history' ? 'Thư viện' : 'Nhà cung cấp'))),
        ...(api.logout ? [h('button', { class: 'btn ghost', onclick: () => void api.logout!() }, 'Đăng xuất')] : [])),
      ...(info.note ? [h('div', { class: 'note' }, info.note)] : []),
      body));
}

async function batchView(): Promise<HTMLElement> {
  const ideas = h('textarea', { placeholder: 'Mỗi dòng một ý tưởng, ví dụ:\nSóng biển lúc hoàng hôn, quay chậm\nMở hộp sản phẩm, máy quay từ trên xuống', 'aria-label': 'Danh sách ý tưởng' });
  const fileNote = h('div', { class: 'hint', 'aria-live': 'polite' });
  const fileInput = h('input', { type: 'file', accept: '.txt,.csv,text/plain,text/csv', hidden: true });
  /** Add the ideas from a dropped/picked .txt or .csv to the box (existing text is kept). */
  const importFile = async (file: File | undefined): Promise<void> => {
    if (!file) return;
    if (!/\.(txt|csv)$/i.test(file.name)) { fileNote.textContent = 'Chỉ nhận file .txt hoặc .csv.'; return; }
    if (file.size > MAX_IDEAS_FILE_BYTES) { fileNote.textContent = 'File lớn hơn 1 MB.'; return; }
    const r = parseIdeasFile(file.name, await file.text());
    if (r.ideas.length > 0) ideas.value = [ideas.value.trimEnd(), ...r.ideas].filter(Boolean).join('\n');
    fileNote.textContent = [`Đã thêm ${r.ideas.length} ý tưởng từ ${file.name}.`, ...r.notes].join(' ');
  };
  fileInput.addEventListener('change', () => { void importFile(fileInput.files?.[0]); fileInput.value = ''; });
  ideas.addEventListener('dragover', (e) => e.preventDefault());
  ideas.addEventListener('drop', (e) => { e.preventDefault(); void importFile(e.dataTransfer?.files[0]); });
  const mode = h('select', {}, h('option', { value: 'video' }, 'Video'), h('option', { value: 'image' }, 'Ảnh'), h('option', { value: 'chain' }, 'Ảnh → Video'));
  // A first frame picked in History: the batch starts from this saved image instead of generating one.
  if (pendingFirstFrame) {
    ideas.value = pendingFirstFrame.idea;
    (mode as HTMLSelectElement).value = 'video';
  }
  const dur = h('input', { type: 'number', min: 1, max: 120, value: 8 });
  // A Veo provider is registered: warn that Veo only makes 4/6/8 s clips and never 1:1. The free number input stays; the server-side check remains the enforcer.
  const providers = await api.listProviders();
  const hasVeo = providers.some((p) => p.kind === 'fal-video' && !!p.preset && p.preset.startsWith('veo-3.1'));
  const providerSel = h('select', {}, h('option', { value: '' }, 'Tự động (theo chiến lược)'));
  /** Options are the providers that can serve this batch's kind (video for video/chain, image for image); the selection survives a mode change when the provider still serves the new kind. */
  const syncProviders = () => {
    const m = (mode as HTMLSelectElement).value;
    const kinds = m === 'image' ? ['fal-image', 'fal-nano-banana'] : ['fal-video', 'gemini-omni-video'];
    const prev = (providerSel as HTMLSelectElement).value;
    providerSel.replaceChildren(h('option', { value: '' }, 'Tự động (theo chiến lược)'), ...providers.filter((p) => kinds.includes(p.kind)).map((p) => h('option', { value: p.id }, p.label)));
    (providerSel as HTMLSelectElement).value = [...(providerSel as HTMLSelectElement).options].some((o) => o.value === prev) ? prev : '';
  };
  const durField = field('Độ dài (giây)', dur, hasVeo ? 'Veo chỉ làm clip 4/6/8 giây; tỉ lệ 1:1 không hỗ trợ' : undefined);
  const aspect = h('select', {}, ...['9:16', '16:9', '1:1'].map((a) => h('option', { value: a }, a)));
  const res = h('select', {}, h('option', { value: '720p' }, '720p'), h('option', { value: '1080p' }, '1080p'));
  const budget = h('input', { type: 'number', min: 0, step: 0.5, value: 1 });
  const strategy = h('select', {}, h('option', { value: 'cheapest' }, 'Rẻ nhất trước'), h('option', { value: 'priority' }, 'Theo thứ tự nhà cung cấp'));
  const expand = h('input', { type: 'checkbox', checked: true });
  // Music bed (step 9): opt-in, off by default. One Lyria track per clip, same
  // brief for the whole batch, $0.08/track flat — created after each clip, so a
  // failed track never fails the clip (the failure is recorded on the item).
  const audioCheck = h('input', { type: 'checkbox' });
  const audioPrompt = h('input', { placeholder: 'vd: nhạc nền vui vẻ, ukulele nhẹ, không lời', 'aria-label': 'Mô tả nhạc nền' });
  const audioField = field('Nhạc nền', audioPrompt, 'Một bản nhạc Lyria cho mỗi clip ($0.08/bản, tạo bằng Lyria qua fal.ai). Nhạc lỗi thì clip vẫn tính là thành công.');
  const audioRow = h('label', { class: 'check' }, audioCheck, 'Thêm nhạc nền cho mỗi clip (Lyria, fal.ai)');
  const count = h('input', { type: 'number', min: 1, max: 10, value: 1 });
  const countField = field('Số ảnh mỗi ý tưởng', count, 'Chỉ cho lô ảnh, từ 1 đến 10.');
  const refNote = h('div', { class: 'hint', 'aria-live': 'polite' });
  const refInput = h('input', { type: 'file', accept: '.jpg,.jpeg,.png,.webp', multiple: true, hidden: true });
  const refField = field('Ảnh tham chiếu', h('label', { class: 'btn ghost filebtn' }, 'Chọn ảnh (JPG/PNG/WEBP, ≤ 50 MB)', refInput), 'Tối đa 14 ảnh, dùng để tạo ảnh từ ảnh tham chiếu (Nano Banana edit).');
  let refs: string[] = [];
  /** Read picked files as data URIs (the batch request carries them; no file-hosting service). Rejects wrong types and >50 MB files. */
  const importRefs = async (files: FileList | null): Promise<void> => {
    if (!files?.length) return;
    const readAsDataUrl = (file: File): Promise<string> => new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result));
      r.onerror = () => reject(new Error('Không đọc được file.'));
      r.readAsDataURL(file);
    });
    const picked: string[] = [];
    const skipped: string[] = [];
    for (const file of files) {
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) { skipped.push(`${file.name} (không phải JPG/PNG/WEBP)`); continue; }
      if (file.size > 50 * 1024 * 1024) { skipped.push(`${file.name} (lớn hơn 50 MB)`); continue; }
      try { picked.push(await readAsDataUrl(file)); } catch { skipped.push(`${file.name} (không đọc được)`); }
    }
    refs = picked.slice(0, 14);
    refNote.textContent = [`Đã chọn ${refs.length} ảnh tham chiếu.${picked.length > 14 ? ' Chỉ giữ 14 ảnh đầu.' : ''}`, ...(skipped.length ? [`Bỏ qua: ${skipped.join('; ')}.`] : [])].join(' ');
  };
  refInput.addEventListener('change', () => { void importRefs(refInput.files); refInput.value = ''; });
  const frameName = h('span', { class: 'idea' });
  const frameField = field('Khung hình đầu', h('div', { class: 'row' }, frameName, h('button', { class: 'btn ghost', onclick: () => { pendingFirstFrame = undefined; syncMode(); } }, 'Bỏ')), 'Ảnh đã lưu trong Thư viện, dùng làm khung hình đầu cho mọi clip trong lô.');
  const estimateBox = h('div', { class: 'estimate', 'aria-live': 'polite' });
  const spendLine = h('div', { class: 'hint', 'aria-live': 'polite' });
  const queueList = h('ul', { class: 'items' });
  const failedList = h('ul', { class: 'items' });
  const pendingList = h('ul', { class: 'items' });
  const pendingMsg = h('div', { class: 'msg', 'aria-live': 'polite' });
  const scheduleList = h('ul', { class: 'items' });
  const scheduleMsg = h('div', { class: 'msg', 'aria-live': 'polite' });
  const schedName = h('input', { placeholder: 'vd: Clip sáng thứ 2', 'aria-label': 'Tên lịch chạy' });
  const schedRecipe = h('select', { 'aria-label': 'Công thức' });
  const schedCron = h('input', { placeholder: '0 9 * * 1', value: '0 9 * * 1', 'aria-label': 'Biểu thức cron (UTC)' });
  const schedIdeas = h('textarea', { rows: 3, placeholder: 'Mỗi dòng một ý tưởng', 'aria-label': 'Ý tưởng cho lịch chạy' });
  const schedIdeasField = field('Ý tưởng', schedIdeas, 'Mỗi dòng một ý tưởng; công thức "5 clip từ bài blog" cần đúng 5 dòng.');
  const schedPhoto = h('input', { placeholder: 'https://…/anh-san-pham.jpg', 'aria-label': 'Ảnh sản phẩm' });
  const schedPhotoField = field('Ảnh sản phẩm', schedPhoto, 'Chỉ cho công thức ảnh sản phẩm 3 góc.');
  const schedCreate = h('button', { class: 'btn' }, 'Thêm lịch chạy');
  const list = h('ul', { class: 'items' });
  const summary = h('div', { class: 'summary', 'aria-live': 'polite' });
  const runBtn = h('button', { class: 'btn' }, 'Chạy lô');
  const cancelBtn = h('button', { class: 'btn ghost', disabled: true }, 'Huỷ');
  const estBtn = h('button', { class: 'btn ghost' }, 'Xem báo giá');

  /** Spend against the $10/day + $50/month caps (advisory: a failure here must not block the batch view). */
  const refreshSpend = async (): Promise<void> => {
    try {
      const s = await api.spend();
      spendLine.textContent = `Hôm nay đã tiêu ${usdText(s.spentToday)} / ${usdText(s.dailyCap)} · tháng này ${usdText(s.spentMonth)} / ${usdText(s.monthlyCap)}.`;
    } catch { /* ignore */ }
  };
  /** Active queued/running batches, FIFO order; returns true while anything is still waiting. */
  const refreshQueue = async (): Promise<boolean> => {
    let jobs: QueueJob[] = [];
    try { jobs = await api.listQueue(); } catch { return false; }
    // Failed batches are terminal, so they never appear in the queue above — show the
    // recent ones here instead, with the reason, so a restart-interrupted batch is visible.
    const failed = recentFailedJobs(jobs, Date.now());
    failedList.replaceChildren(...(failed.length === 0
      ? [h('li', {}, h('span', { class: 'hint' }, 'Không có lô nào thất bại trong 24 giờ qua.'))]
      : failed.map((j) => h('li', {},
        h('span', { class: 'idea', title: j.request.ideas.join(' · ') }, `${j.request.ideas[0] ?? ''}${j.request.ideas.length > 1 ? ` (+${j.request.ideas.length - 1})` : ''}`),
        h('span', { class: 'st bad' }, 'Thất bại'),
        h('span', { class: 'sub', title: j.error ?? '' }, `${j.error ?? 'Lô chạy lỗi.'} · ${new Date(j.finishedAt ?? j.createdAt).toLocaleString('vi-VN')}`)))));
    const active = jobs.filter((j) => j.status === 'queued' || j.status === 'running');
    if (active.length === 0) {
      queueList.replaceChildren(h('li', {}, h('span', { class: 'hint' }, 'Không có lô nào đang chờ.')));
      return false;
    }
    queueList.replaceChildren(...active.map((j, i) => h('li', {},
      h('span', { class: 'idea', title: j.request.ideas.join(' · ') }, `${j.request.ideas[0] ?? ''}${j.request.ideas.length > 1 ? ` (+${j.request.ideas.length - 1})` : ''}`),
      h('span', { class: 'st warn' }, j.status === 'running' ? 'Đang chạy' : `Chờ · vị trí ${i + 1}`),
      h('span', { class: 'sub' }, `${usdText(j.estimateMicro)} dự kiến`),
      h('button', { class: 'btn ghost', onclick: async () => { await api.cancelJob(j.id); void refreshQueue(); } }, 'Huỷ'))));
    return true;
  };
  /** Quoted but unapproved batches (webhook triggers): returns true while any are waiting. */
  const refreshPending = async (): Promise<boolean> => {
    let items: PendingBatch[] = [];
    try { items = await api.listPending(); } catch { return false; }
    if (items.length === 0) {
      pendingList.replaceChildren(h('li', {}, h('span', { class: 'hint' }, 'Không có lô nào chờ duyệt.')));
      return false;
    }
    pendingList.replaceChildren(...items.map((p) => h('li', {},
      h('span', { class: 'idea', title: p.request.ideas.join(' · ') }, `${p.recipeName} · ${p.request.ideas.length} ý tưởng`),
      h('span', { class: 'sub' }, `${p.estimate.ok ? usdText(p.estimate.total) : ''} · ${new Date(p.createdAt).toLocaleString('vi-VN')}`),
      h('button', { class: 'btn', onclick: async () => {
        const r = await api.approvePending(p.id);
        if (!r.ok) { pendingMsg.className = 'msg err'; pendingMsg.textContent = r.error; return; }
        pendingMsg.className = 'msg'; pendingMsg.textContent = '';
        void refreshPending(); void refreshQueue();
      } }, 'Duyệt & chạy'),
      h('button', { class: 'btn ghost', onclick: async () => {
        const r = await api.rejectPending(p.id);
        if (!r.ok) { pendingMsg.className = 'msg err'; pendingMsg.textContent = r.error; return; }
        void refreshPending();
      } }, 'Bỏ'))));
    return true;
  };
  /** Scheduled routines (step 7): recipe + cron (UTC) + next run + toggles + last result. Returns true while any routine exists (keeps the 2 s poll alive). */
  const refreshSchedules = async (): Promise<boolean> => {
    let items: Schedule[] = [];
    try { items = await api.listSchedules(); } catch { return false; }
    const recipes: RecipeInfo[] = [];
    const sel = schedRecipe as HTMLSelectElement;
    if (sel.options.length === 0) {
      try { recipes.push(...(await api.listWebhooks())); } catch { /* the form still renders; creation will report the error */ }
      sel.replaceChildren(...recipes.map((r) => h('option', { value: r.id }, `${r.name} (v${r.version})`)));
    }
    const syncPhoto = () => { schedPhotoField.toggleAttribute('hidden', sel.value !== 'product-photo-3-angles'); schedIdeasField.toggleAttribute('hidden', sel.value === 'product-photo-3-angles'); };
    sel.onchange = syncPhoto;
    syncPhoto();
    if (items.length === 0) {
      scheduleList.replaceChildren(h('li', {}, h('span', { class: 'hint' }, 'Chưa có lịch chạy nào.')));
      return false;
    }
    scheduleList.replaceChildren(...items.map((s) => {
      const last = s.lastResult === 'failed' ? `Lỗi lần chạy cuối: ${s.lastError ?? ''}`
        : s.lastResult === 'queued' ? 'Lần chạy cuối: đã vào hàng chờ (tự chạy)'
        : s.lastResult === 'pending' ? 'Lần chạy cuối: đã tạo lô chờ duyệt'
        : s.lastRunAt ? `Chạy cuối: ${new Date(s.lastRunAt).toLocaleString('vi-VN')}` : 'Chưa chạy lần nào.';
      const toggle = (label: string, on: boolean, title: string, fn: (v: boolean) => Promise<unknown>) =>
        h('label', { class: 'check', title }, h('input', { type: 'checkbox', checked: on, onchange: async (e: Event) => { await fn((e.target as HTMLInputElement).checked); void refreshSchedules(); } }), label);
      return h('li', {},
        h('span', { class: 'idea', title: `${s.recipeName} · ${s.cron}` }, s.name),
        h('span', { class: 'sub' }, `${s.recipeName} · ${s.cron} · chạy tiếp: ${s.nextRunAt === null ? 'không có (cron không xảy ra)' : new Date(s.nextRunAt).toLocaleString('vi-VN')}`),
        h('span', { class: 'sub', title: last }, last),
        toggle('Bật', s.enabled, 'Tắt thì lịch không chạy nữa, nhưng vẫn giữ lại.', (v) => api.updateSchedule(s.id, { enabled: v })),
        toggle('Tự chạy', s.autoRun, 'Bật thì lô vào hàng chờ và chạy luôn khi tới giờ (vẫn kiểm tra trần $10/ngày + $50/tháng). Mặc định tắt: chỉ tạo lô chờ duyệt.', (v) => api.updateSchedule(s.id, { autoRun: v })),
        h('button', { class: 'btn ghost', onclick: async () => { const r = await api.runScheduleNow(s.id); if (!r.ok) { scheduleMsg.className = 'msg err'; scheduleMsg.textContent = r.error; return; } scheduleMsg.className = 'msg'; scheduleMsg.textContent = ''; void refreshSchedules(); void refreshPending(); void refreshQueue(); } }, 'Chạy ngay'),
        h('button', { class: 'btn ghost', onclick: async () => { await api.deleteSchedule(s.id); void refreshSchedules(); } }, 'Xoá'));
    }));
    return true;
  };
  schedCreate.addEventListener('click', async () => {
    const recipeId = (schedRecipe as HTMLSelectElement).value;
    const body: Record<string, unknown> = recipeId === 'product-photo-3-angles'
      ? { photoUrl: (schedPhoto as HTMLInputElement).value.trim(), ...(schedIdeas.value.trim() ? { idea: schedIdeas.value.trim() } : {}) }
      : { ideas: schedIdeas.value.split('\n').map((x) => x.trim()).filter(Boolean) };
    const input: ScheduleInput = { name: (schedName as HTMLInputElement).value.trim(), recipeId, body, cron: (schedCron as HTMLInputElement).value.trim() };
    const r = await api.createSchedule(input);
    if (!r.ok) { scheduleMsg.className = 'msg err'; scheduleMsg.textContent = r.error; return; }
    scheduleMsg.className = 'msg'; scheduleMsg.textContent = '';
    (schedName as HTMLInputElement).value = ''; schedIdeas.value = ''; (schedPhoto as HTMLInputElement).value = '';
    void refreshSchedules();
  });
  const pollQueue = async (): Promise<void> => {
    await refreshSpend();
    const busy = await refreshQueue();
    const waiting = await refreshPending();
    const hasSchedules = await refreshSchedules();
    if (!busy && !waiting && !hasSchedules && queueTimer) { clearInterval(queueTimer); queueTimer = undefined; }
  };
  if (queueTimer) { clearInterval(queueTimer); queueTimer = undefined; }
  void pollQueue();
  queueTimer = setInterval(() => void pollQueue(), 2000);
  window.addEventListener('pagehide', () => { if (queueTimer) { clearInterval(queueTimer); queueTimer = undefined; } }, { once: true });

  const request = (): BatchRequest => {
    const m = (mode as HTMLSelectElement).value as 'video' | 'image' | 'chain';
    const image = m === 'image';
    const chain = m === 'chain';
    return {
      mode: m,
      ideas: ideas.value.split('\n').map((s) => s.trim()).filter(Boolean),
      durationSec: Number((dur as HTMLInputElement).value), aspect: (aspect as HTMLSelectElement).value as BatchRequest['aspect'],
      resolution: (res as HTMLSelectElement).value as BatchRequest['resolution'], expandWithText: (expand as HTMLInputElement).checked,
      budgetUsd: Number((budget as HTMLInputElement).value), strategy: (strategy as HTMLSelectElement).value as BatchRequest['strategy'],
      ...((providerSel as HTMLSelectElement).value ? { provider: (providerSel as HTMLSelectElement).value } : {}),
      ...(image ? { imagesPerIdea: Math.min(10, Math.max(1, Number((count as HTMLInputElement).value) || 1)) } : {}),
      ...((image || chain) && refs.length ? { referenceImages: [...refs] } : {}),
      ...(m === 'video' && pendingFirstFrame ? { firstFrameRef: { runId: pendingFirstFrame.runId, file: pendingFirstFrame.file } } : {}),
      ...(m !== 'image' && (audioCheck as HTMLInputElement).checked && (audioPrompt as HTMLInputElement).value.trim() ? { audio: { prompt: (audioPrompt as HTMLInputElement).value.trim() } } : {}),
    };
  };
  const rows = new Map<number, { st: HTMLElement; sub: HTMLElement }>();
  const setStatus = (i: number, text: string, cls = '', sub?: string) => {
    const r = rows.get(i); if (!r) return;
    r.st.textContent = text; r.st.className = `st ${cls}`; if (sub !== undefined) r.sub.textContent = sub;
  };
  const jobIndex = (job: string) => Number(job.split('-')[1]);
  const off = api.onEvent((e: QueueEvent) => {
    const i = jobIndex(e.job);
    if (e.type === 'start') setStatus(i, 'Đang chạy…', 'warn', `${e.provider} · lần ${e.attempt}`);
    else if (e.type === 'retry') setStatus(i, `Thử lại sau ${(e.waitMs / 1000).toFixed(1)}s`, 'warn', `${e.provider}: ${e.error}`);
    else if (e.type === 'fallback') setStatus(i, 'Chuyển nhà cung cấp', 'warn', `${e.from}: ${e.error}`);
    else if (e.type === 'done' && e.job.startsWith('video')) setStatus(i, `Xong · ${usdText(e.cost)}`, 'ok', e.provider);
    else if (e.type === 'failed') setStatus(i, 'Lỗi', 'bad', e.error);
  });
  window.addEventListener('pagehide', off, { once: true });

  /** Main quote (the provider the chosen strategy picks) plus one line per registered video provider: its price and audio assumption, or why it cannot serve this batch. */
  function showEstimate(r: EstimateResult): void {
    estimateBox.className = `estimate${r.ok ? '' : ' err'}`;
    estimateBox.replaceChildren(...estimateNodes(r, request()));
  }

  estBtn.addEventListener('click', async () => { showEstimate(await api.estimate(request())); });
  runBtn.addEventListener('click', async () => {
    const req = request();
    const est = await api.estimate(req);
    if (!est.ok) { showEstimate(est); return; }
    showEstimate(est);
    rows.clear(); list.replaceChildren(); summary.textContent = '';
    // One row per generated image: with N images per idea the rows run flat in the same order
    // runBatch returns items, so each outcome lands on its own row.
    const n = req.mode === 'image' ? (req.imagesPerIdea ?? 1) : 1;
    req.ideas.forEach((idea, i) => {
      for (let k = 0; k < n; k++) {
        const idx = i * n + k;
        const st = h('span', { class: 'st' }, 'Đang chờ'); const sub = h('span', { class: 'sub' });
        rows.set(idx, { st, sub }); list.append(h('li', {}, h('span', { class: 'idea', title: idea }, n > 1 ? `${idea} · ảnh ${k + 1}/${n}` : idea), st, sub));
      }
    });
    (runBtn as HTMLButtonElement).disabled = true; (cancelBtn as HTMLButtonElement).disabled = false;
    const out = await api.run(req);
    (runBtn as HTMLButtonElement).disabled = false; (cancelBtn as HTMLButtonElement).disabled = true;
    void refreshSpend(); void refreshQueue();
    if ('error' in out) { summary.className = 'summary msg err'; summary.textContent = out.error; return; }
    finish(out);
  });
  cancelBtn.addEventListener('click', () => void api.cancel());

  function finish(out: BatchOutcome): void {
    out.items.forEach((it, i) => {
      if (it.ok) {
        const audioNote = it.audioFile ? ` · nhạc: ${it.audioFile}` : it.audioError ? ` · nhạc lỗi: ${it.audioError}` : it.audioUrl ? ` · nhạc: ${it.audioUrl}` : '';
        setStatus(i, `Xong · ${usdText(it.costMicro ?? 0)}`, 'ok', `${it.provider}${it.attempts?.length ? ` · đã thử ${it.attempts.map((a) => `${a.provider} (lỗi: ${a.error})`).join(', ')}` : ''}${it.file ? ` · đã lưu ${it.file}` : it.downloadError ? ` · không tải được: ${it.downloadError}` : it.mediaUrl ? ` · ${it.mediaUrl}` : ''}${audioNote}`);
      } else setStatus(i, 'Lỗi', 'bad', it.error);
    });
    const ok = out.items.filter((i) => i.ok).length;
    summary.className = 'summary';
    summary.textContent = out.cancelled ? `Đã huỷ. Đã tiêu ${usdText(out.spentMicro)}.` : `${ok}/${out.items.length} thành công. Đã tiêu ${usdText(out.spentMicro)}.${out.outputDir ? (webMode ? ' Xem file trong tab Thư viện.' : ` Đã lưu bản ghi vào ${out.outputDir}`) : ''}`;
  }

  const view = h('div', {},
    h('div', { class: 'card' }, h('h2', {}, 'Ý tưởng'), ideas,
      h('div', { class: 'row' }, h('label', { class: 'btn ghost filebtn' }, 'Nhập từ file .txt / .csv', fileInput), fileNote),
      h('div', { class: 'grid mt12' },
        field('Tạo', mode), durField, field('Tỉ lệ', aspect), field('Độ nét', res),
        field('Ngân sách tối đa (USD)', budget, 'Dừng cứng khi chạm trần.'), field('Chọn nhà cung cấp', strategy),
        field('Nhà cung cấp', providerSel, 'Chọn một nhà cung cấp cụ thể — lô chỉ chạy qua nhà cung cấp đó, lỗi thì dừng chứ không chuyển sang nhà khác. Để tự động thì chạy theo chiến lược.'),
        countField, refField, frameField),
      refNote,
      h('label', { class: 'check' }, expand, 'Dùng văn bản AI mở rộng mỗi ý tưởng thành mô tả cảnh quay trước'),
      audioRow, audioField,
      h('div', { class: 'row' }, estBtn, runBtn, cancelBtn), estimateBox, spendLine),
    h('div', { class: 'card' }, h('h2', {}, 'Tiến độ'), list, summary),
    h('div', { class: 'card' }, h('h2', {}, 'Hàng chờ'), h('div', { class: 'hint' }, 'Lô mới chờ sau lô đang chạy thay vì báo lỗi; trần chi tiêu được kiểm lại lúc lô bắt đầu chạy.'), queueList),
    h('div', { class: 'card' }, h('h2', {}, 'Lô thất bại'), h('div', { class: 'hint' }, 'Lô bị gián đoạn (ví dụ máy chủ khởi động lại giữa chừng) hoặc chạy lỗi hiện ở đây kèm lý do; các mục đã chạy xong vẫn nằm trong Thư viện.'), failedList),
    h('div', { class: 'card' }, h('h2', {}, 'Chờ duyệt'), h('div', { class: 'hint' }, 'Lô webhook gửi tới chỉ nằm đây sau khi đã báo giá — chưa chạy gì cả. Duyệt thì lô vào hàng chờ, bỏ thì mất.'), pendingList, pendingMsg),
    h('div', { class: 'card' }, h('h2', {}, 'Lịch chạy'), h('div', { class: 'hint' }, 'Tới giờ, mỗi lịch chạy một công thức rồi tạo một lô đã báo giá nằm ở "Chờ duyệt" — không tự chạy, trừ khi bật "Tự chạy" cho riêng lịch đó (vẫn kiểm tra trần $10/ngày + $50/tháng). Giờ cron là giờ UTC (múi giờ của máy chủ).'),
      h('div', { class: 'grid mt12' }, field('Tên lịch', schedName), field('Công thức', schedRecipe), field('Cron (phút giờ ngày tháng thứ, UTC)', schedCron, 'vd: 0 9 * * 1 = 09:00 UTC mỗi thứ 2.'), schedIdeasField, schedPhotoField),
      h('div', { class: 'row' }, schedCreate), scheduleMsg, scheduleList));
  // Stills have no duration or resolution, and "expand with text" is only about prompts, so it stays available.
  // Chain batches make one still per idea, then one clip: duration/resolution are the video leg's, reference images are the still leg's.
  const syncMode = () => {
    const m = (mode as HTMLSelectElement).value;
    const image = m === 'image';
    const chain = m === 'chain';
    for (const el of [dur, res]) el.closest('.fld')!.toggleAttribute('hidden', image);
    for (const el of [countField]) el.toggleAttribute('hidden', !image);
    for (const el of [refField, refNote]) el.toggleAttribute('hidden', !(image || chain));
    // A still has no clip to put music under: the audio option is video/chain only.
    for (const el of [audioRow, audioField]) el.toggleAttribute('hidden', image);
    frameField.toggleAttribute('hidden', m !== 'video' || !pendingFirstFrame);
    frameName.textContent = pendingFirstFrame ? pendingFirstFrame.file : '';
    syncProviders();
  };
  mode.addEventListener('change', syncMode);
  syncMode();
  return view;
}

/**
 * Chat batch composer (step 5): a thin front-end over the existing queue. The user types a
 * brief, the LLM drafts ideas + the service quotes them, and only an explicit approval
 * enqueues the draft — the LLM never runs anything by itself. Drafts and the chat log live
 * in this page session only; an approved draft becomes a normal queued job (persisted in
 * queue.json like any batch).
 */
async function chatView(): Promise<HTMLElement> {
  const brief = h('textarea', { value: chatBriefText, placeholder: 'Mô tả lô bạn muốn, ví dụ:\n10 clip quảng cáo quán cà phê buổi sáng, quay cận cảnh, ấm áp', 'aria-label': 'Dàn ý cho lô' });
  const count = h('input', { type: 'number', min: 1, max: 100, value: 5 });
  const mode = h('select', {}, h('option', { value: 'video' }, 'Video'), h('option', { value: 'image' }, 'Ảnh'), h('option', { value: 'chain' }, 'Ảnh → Video'));
  const dur = h('input', { type: 'number', min: 1, max: 120, value: 8 });
  const durField = field('Độ dài (giây)', dur);
  const aspect = h('select', {}, ...['9:16', '16:9', '1:1'].map((a) => h('option', { value: a }, a)));
  const res = h('select', {}, h('option', { value: '720p' }, '720p'), h('option', { value: '1080p' }, '1080p'));
  const resField = field('Độ nét', res);
  const budget = h('input', { type: 'number', min: 0, step: 0.5, value: 1 });
  const strategy = h('select', {}, h('option', { value: 'cheapest' }, 'Rẻ nhất trước'), h('option', { value: 'priority' }, 'Theo thứ tự nhà cung cấp'));
  const chatProviders = await api.listProviders();
  const providerSel = h('select', {}, h('option', { value: '' }, 'Tự động (theo chiến lược)'));
  /** Same picker as the batch tab: only providers that can serve this draft's kind; the pin travels in draft.request. */
  const syncProviders = () => {
    const m = (mode as HTMLSelectElement).value;
    const kinds = m === 'image' ? ['fal-image', 'fal-nano-banana'] : ['fal-video', 'gemini-omni-video'];
    const prev = (providerSel as HTMLSelectElement).value;
    providerSel.replaceChildren(h('option', { value: '' }, 'Tự động (theo chiến lược)'), ...chatProviders.filter((p) => kinds.includes(p.kind)).map((p) => h('option', { value: p.id }, p.label)));
    (providerSel as HTMLSelectElement).value = [...(providerSel as HTMLSelectElement).options].some((o) => o.value === prev) ? prev : '';
  };
  const expand = h('input', { type: 'checkbox' });
  const msg = h('div', { class: 'msg', 'aria-live': 'polite' });
  const logBox = h('div', {});
  const draftBox = h('div', {});
  const draftBtn = h('button', { class: 'btn' }, 'Soạn thảo');

  const renderLog = (): void => {
    logBox.replaceChildren(...chatLog.map((e) => h('div', { class: 'card' },
      h('div', { class: 'hint' }, `Dàn ý: ${e.brief}`),
      h('div', {}, `${e.count} ý tưởng · ${e.quote}`))));
  };
  renderLog();

  /** The draft card: every idea editable, the combined quote on show, approval enqueues exactly this draft. */
  const renderDraft = (draft: ChatDraft): void => {
    const inputs = draft.ideas.map((idea) => h('textarea', { value: idea, rows: 2, 'aria-label': 'Ý tưởng đã soạn' }) as HTMLTextAreaElement);
    const quote = h('div', { class: 'estimate' }, ...estimateNodes(draft.estimate, draft.request));
    const approve = h('button', { class: 'btn' }, 'Duyệt & chạy lô này');
    const redraft = h('button', { class: 'btn ghost' }, 'Soạn lại');
    approve.addEventListener('click', async () => {
      const ideas = inputs.map((i) => i.value.trim()).filter(Boolean);
      if (ideas.length === 0) { msg.className = 'msg err'; msg.textContent = 'Cần ít nhất một ý tưởng.'; return; }
      (approve as HTMLButtonElement).disabled = true;
      const enq = await api.enqueue({ ...draft.request, ideas });
      (approve as HTMLButtonElement).disabled = false;
      if (!enq.ok) { msg.className = 'msg err'; msg.textContent = enq.error; return; }
      chatDraft = undefined;
      tab = 'batch'; void render(); // the approved batch is now a normal queued job: watch it in the batch tab
    });
    redraft.addEventListener('click', () => { chatDraft = undefined; draftBox.replaceChildren(); (brief as HTMLTextAreaElement).focus(); });
    draftBox.replaceChildren(h('div', { class: 'card' }, h('h2', {}, 'Bản soạn thảo'),
      h('div', { class: 'hint' }, 'AI chỉ soạn thảo — chưa chạy gì cả. Sửa ý tưởng rồi duyệt, lô sẽ vào hàng chờ với đúng báo giá này (trần chi tiêu kiểm lại lúc duyệt).'),
      ...inputs.map((inp, i) => field(`Ý tưởng ${i + 1}`, inp)),
      quote, h('div', { class: 'row' }, approve, redraft)));
  };
  if (chatDraft) renderDraft(chatDraft);

  draftBtn.addEventListener('click', async () => {
    chatBriefText = (brief as HTMLTextAreaElement).value;
    const d: DraftRequest = {
      brief: chatBriefText, count: Math.min(100, Math.max(1, Number((count as HTMLInputElement).value) || 5)),
      mode: (mode as HTMLSelectElement).value as DraftRequest['mode'], durationSec: Number((dur as HTMLInputElement).value),
      aspect: (aspect as HTMLSelectElement).value as DraftRequest['aspect'], resolution: (res as HTMLSelectElement).value as DraftRequest['resolution'],
      expandWithText: (expand as HTMLInputElement).checked, budgetUsd: Number((budget as HTMLInputElement).value),
      strategy: (strategy as HTMLSelectElement).value as DraftRequest['strategy'],
      ...((providerSel as HTMLSelectElement).value ? { provider: (providerSel as HTMLSelectElement).value } : {}),
    };
    (draftBtn as HTMLButtonElement).disabled = true;
    const r = await api.draftBatch(d);
    (draftBtn as HTMLButtonElement).disabled = false;
    if (!r.ok) { msg.className = 'msg err'; msg.textContent = r.error; return; }
    msg.className = 'msg'; msg.textContent = '';
    chatDraft = r.draft;
    chatLog.unshift({ brief: r.draft.brief, count: r.draft.ideas.length, quote: r.draft.estimate.ok ? r.draft.estimate.text : '' });
    renderLog();
    renderDraft(r.draft);
  });

  // Stills have no duration or resolution.
  const syncMode = () => {
    const image = (mode as HTMLSelectElement).value === 'image';
    for (const el of [durField, resField]) el.toggleAttribute('hidden', image);
    syncProviders();
  };
  mode.addEventListener('change', syncMode);
  syncMode();

  return h('div', {},
    logBox,
    h('div', { class: 'card' }, h('h2', {}, 'Soạn lô bằng chat'),
      h('div', { class: 'hint' }, 'Gõ dàn ý, AI soạn sẵn các ý tưởng + báo giá gộp. Bạn duyệt rồi lô mới chạy — AI không tự chạy.'),
      brief,
      h('div', { class: 'grid mt12' },
        field('Số ý tưởng', count, 'Từ 1 đến 100.'), field('Tạo', mode), durField, field('Tỉ lệ', aspect), resField,
        field('Ngân sách tối đa (USD)', budget, 'Dừng cứng khi chạm trần.'), field('Chọn nhà cung cấp', strategy), field('Nhà cung cấp', providerSel, 'Chọn một nhà cung cấp cụ thể cho lô đã soạn — lô chỉ chạy qua nhà cung cấp đó.')),
      h('label', { class: 'check' }, expand, 'Mở rộng mỗi ý tưởng đã soạn thêm một lần nữa trước khi chạy (mặc định tắt: ý tưởng đã soạn là mô tả đầy đủ)'),
      h('div', { class: 'row' }, draftBtn), msg),
    draftBox);
}

/** Small preview of a saved result; loaded only when scrolled to (video preload=none), same-origin only. */
function mediaPreview(src: string): HTMLElement {
  return /\.(mp4|webm|mov)$/i.test(src) ? h('video', { src, controls: true, preload: 'none', class: 'preview' }) : h('img', { src, loading: 'lazy', alt: '', class: 'preview' });
}

/**
 * Library (step 8): every saved asset with its prompt, provider, actual cost
 * and source, plus tags/folders and a share link. The list polls every 2 s
 * like the queue cards; filters apply client-side over the fetched list so
 * typing stays instant, and a poll tick is skipped while the user is editing
 * a tag or folder inside the list (otherwise the re-render would eat the input).
 */
async function historyView(demo: boolean): Promise<HTMLElement> {
  const search = h('input', { placeholder: 'Tìm theo ý tưởng, prompt hoặc thẻ…', 'aria-label': 'Tìm trong Thư viện' }) as HTMLInputElement;
  const folderSel = h('select', { 'aria-label': 'Lọc theo thư mục' }) as HTMLSelectElement;
  const tagSel = h('select', { 'aria-label': 'Lọc theo thẻ' }) as HTMLSelectElement;
  const kindSel = h('select', { 'aria-label': 'Lọc theo loại' }, h('option', { value: '' }, 'Ảnh + video'), h('option', { value: 'image' }, 'Ảnh'), h('option', { value: 'video' }, 'Video')) as HTMLSelectElement;
  const providerSel = h('select', { 'aria-label': 'Lọc theo nhà cung cấp' }) as HTMLSelectElement;
  const sourceSel = h('select', { 'aria-label': 'Lọc theo nguồn' }) as HTMLSelectElement;
  const msg = h('div', { class: 'msg', 'aria-live': 'polite' });
  const list = h('div', {});
  let all: LibraryAsset[] = [];

  const showMsg = (text: string, err = false): void => { msg.className = err ? 'msg err' : 'msg'; msg.textContent = text; };
  /** Copy a share link; falls back to a plain message when the clipboard is unavailable. */
  const copyText = async (text: string): Promise<void> => {
    try { await navigator.clipboard.writeText(text); showMsg('Đã sao chép liên kết chia sẻ.'); }
    catch { showMsg('Không sao chép được — hãy bôi đen rồi sao chép tay.', true); }
  };
  const fillSelect = (sel: HTMLSelectElement, values: string[], allLabel: string): void => {
    const cur = sel.value;
    sel.replaceChildren(h('option', { value: '' }, allLabel), ...values.map((v) => h('option', { value: v }, v)));
    sel.value = values.includes(cur) ? cur : '';
  };
  const currentQuery = () => ({
    ...(search.value.trim() ? { text: search.value.trim() } : {}),
    ...(folderSel.value ? { folder: folderSel.value } : {}),
    ...(tagSel.value ? { tag: tagSel.value } : {}),
    ...(kindSel.value === 'image' || kindSel.value === 'video' ? { kind: kindSel.value as 'image' | 'video' } : {}),
    ...(providerSel.value ? { provider: providerSel.value } : {}),
    ...(sourceSel.value ? { source: sourceSel.value } : {}),
  });
  const renderList = (): void => {
    const assets = searchLibrary(all, currentQuery());
    if (assets.length === 0) {
      list.replaceChildren(h('div', { class: 'hint' }, all.length === 0 ? 'Chưa có tài sản nào. Mỗi ảnh/video đã chạy xong sẽ hiện ở đây, kèm prompt, nhà cung cấp và chi phí thực tế.' : 'Không có tài sản nào khớp với bộ lọc.'));
      return;
    }
    list.replaceChildren(...assets.map((a) => {
      const tagInput = h('input', { placeholder: 'Thêm thẻ…', 'aria-label': `Thêm thẻ cho ${a.file}` }) as HTMLInputElement;
      const folderInput = h('input', { value: a.folder ?? '', placeholder: 'Thư mục…', 'aria-label': `Thư mục cho ${a.file}` }) as HTMLInputElement;
      const refresh = async (): Promise<void> => { await refreshLibrary(true); };
      const card = h('div', { class: 'card' },
        h('div', { class: 'hint' }, `${new Date(a.createdAt).toLocaleString('vi-VN')} · ${a.kind === 'image' ? 'Ảnh' : 'Video'} · ${a.file}`),
        h('div', {}, a.idea),
        ...(a.prompt ? [h('details', {}, h('summary', {}, 'Prompt'), h('div', { class: 'hint' }, a.prompt))] : []),
        h('div', { class: 'hint' }, `${a.provider ?? '—'} · ${a.costMicro !== undefined ? `đã tiêu ${usdText(a.costMicro)}` : 'chưa có chi phí'} · nguồn: ${a.source ?? '—'}${a.folder ? ` · thư mục: ${a.folder}` : ''}`),
        ...(api.mediaUrl ? [mediaPreview(api.mediaUrl(a.runId, a.file))] : []),
        h('div', { class: 'row' }, ...a.tags.map((t) => h('button', { class: 'btn ghost', title: `Gỡ thẻ ${t}`, onclick: async () => {
          const r = await api.updateLibraryAsset(a.runId, a.file, { tags: a.tags.filter((x) => x !== t) });
          if (!r.ok) { showMsg(r.error, true); return; }
          showMsg(''); await refresh();
        } }, `${t} ×`))),
        h('div', { class: 'row' }, tagInput,
          h('button', { class: 'btn ghost', onclick: async () => {
            const tag = tagInput.value.trim();
            if (!tag) return;
            const r = await api.updateLibraryAsset(a.runId, a.file, { tags: [...a.tags, tag] });
            if (!r.ok) { showMsg(r.error, true); return; }
            showMsg(''); await refresh();
          } }, 'Thêm thẻ'),
          folderInput,
          h('button', { class: 'btn ghost', onclick: async () => {
            const r = await api.updateLibraryAsset(a.runId, a.file, { folder: folderInput.value.trim() || null });
            if (!r.ok) { showMsg(r.error, true); return; }
            showMsg(''); await refresh();
          } }, 'Lưu thư mục')),
        h('div', { class: 'row' },
          // A saved still can start a video batch: the batch tab opens with this image as the first frame and its idea prefilled.
          ...(a.kind === 'image' ? [h('button', { class: 'btn ghost', onclick: () => { pendingFirstFrame = { runId: a.runId, file: a.file, idea: a.idea }; tab = 'batch'; void render(); } }, 'Dùng làm khung hình đầu')] : []),
          ...(api.mediaUrl ? [a.shareUrl
            ? h('button', { class: 'btn ghost', onclick: () => void copyText(a.shareUrl!) }, 'Sao chép liên kết')
            : h('button', { class: 'btn ghost', onclick: async () => {
              const r = await api.shareLibraryAsset(a.runId, a.file);
              if (!r.ok) { showMsg(r.error, true); return; }
              await refresh();
              void copyText(r.shareUrl);
            } }, 'Tạo liên kết chia sẻ')] : []),
          ...(demo || webMode ? [] : [h('button', { class: 'btn ghost', onclick: () => void api.openHistory(a.runId) }, 'Mở thư mục')])));
      return card;
    }));
  };
  /** Re-fetch the Library and re-render the list; `force` renders even while the user is editing (after their own save). */
  const refreshLibrary = async (force = false): Promise<void> => {
    if (!force && list.contains(document.activeElement)) return; // do not eat an in-progress tag/folder edit
    try { all = await api.listLibrary(); } catch { return; }
    fillSelect(folderSel, [...new Set(all.map((a) => a.folder).filter((f): f is string => !!f))].sort(), 'Mọi thư mục');
    fillSelect(tagSel, [...new Set(all.flatMap((a) => a.tags))].sort(), 'Mọi thẻ');
    fillSelect(providerSel, [...new Set(all.map((a) => a.provider).filter((p): p is string => !!p))].sort(), 'Mọi nhà cung cấp');
    fillSelect(sourceSel, [...new Set(all.map((a) => a.source).filter((s): s is string => !!s))].sort(), 'Mọi nguồn');
    renderList();
  };
  search.addEventListener('input', renderList);
  for (const el of [folderSel, tagSel, kindSel, providerSel, sourceSel]) el.addEventListener('change', renderList);
  if (libraryTimer) { clearInterval(libraryTimer); libraryTimer = undefined; }
  await refreshLibrary(true);
  libraryTimer = setInterval(() => void refreshLibrary(), 2000);
  window.addEventListener('pagehide', () => { if (libraryTimer) { clearInterval(libraryTimer); libraryTimer = undefined; } }, { once: true });

  return h('div', {},
    h('div', { class: 'card' }, h('h2', {}, 'Thư viện'),
      h('div', { class: 'hint' }, 'Ảnh/video đã lưu, kèm prompt, nhà cung cấp, chi phí thực tế và nguồn (lô tay / công thức / lịch chạy). Gắn thẻ, xếp thư mục, tìm kiếm và chia sẻ từng tài sản.'),
      search,
      h('div', { class: 'grid mt12' }, field('Thư mục', folderSel), field('Thẻ', tagSel), field('Loại', kindSel), field('Nhà cung cấp', providerSel), field('Nguồn', sourceSel)),
      msg),
    list);
}

async function providersView(secureKeys: boolean, demo: boolean): Promise<HTMLElement> {
  const list = await api.listProviders();
  const hooks = await api.listWebhooks();
  const msg = h('div', { class: 'msg', 'aria-live': 'polite' });
  const hookMsg = h('div', { class: 'msg', 'aria-live': 'polite' });
  /** Copy a webhook URL or token; falls back to a plain message when the clipboard is unavailable. */
  const copyText = async (text: string, label: string): Promise<void> => {
    try { await navigator.clipboard.writeText(text); hookMsg.className = 'msg'; hookMsg.textContent = `Đã sao chép ${label}.`; }
    catch { hookMsg.className = 'msg err'; hookMsg.textContent = 'Không sao chép được — hãy bôi đen rồi sao chép tay.'; }
  };
  const webhookCard = h('div', { class: 'card' }, h('h2', {}, 'Webhook'),
    h('div', { class: 'hint' }, 'Mỗi công thức có một địa chỉ webhook riêng + một token riêng. n8n (hoặc bất kỳ ai có token) gọi tới sẽ tạo một lô đã báo giá, nằm ở "Chờ duyệt" trong tab Tạo lô — không tự chạy. Xoay token khi token cũ lộ.'),
    h('table', {}, h('tbody', {}, ...hooks.map((hook) => h('tr', {},
      h('td', {}, `${hook.name} (v${hook.version})`),
      h('td', {}, h('code', {}, hook.webhookUrl)),
      h('td', {}, h('input', { value: hook.token, readonly: true, 'aria-label': `Token webhook ${hook.name}`, size: 34 })),
      h('td', {}, h('button', { class: 'btn ghost', onclick: () => void copyText(`${webMode ? location.origin : ''}${hook.webhookUrl}`, 'địa chỉ webhook') }, 'Sao chép URL')),
      h('td', {}, h('button', { class: 'btn ghost', onclick: () => void copyText(hook.token, 'token') }, 'Sao chép token')),
      h('td', {}, h('button', { class: 'btn ghost', onclick: async () => {
        const r = await api.rotateWebhookToken(hook.id);
        if (!r.ok) { hookMsg.className = 'msg err'; hookMsg.textContent = r.error; return; }
        hookMsg.className = 'msg'; hookMsg.textContent = `Đã xoay token ${hook.name} — token cũ không còn dùng được.`;
        void render();
      } }, 'Xoay token')))))),
    hookMsg);
  const f = {
    kind: h('select', {}, h('option', { value: 'openai-compat-text' }, 'Văn bản (chat-completions)'), h('option', { value: 'fal-video' }, 'Video (fal.ai)'), h('option', { value: 'gemini-omni-video' }, 'Video (Gemini Omni)'), h('option', { value: 'fal-image' }, 'Ảnh (fal.ai)'), h('option', { value: 'fal-nano-banana' }, 'Ảnh Nano Banana (fal.ai)'), h('option', { value: 'fal-lyria' }, 'Nhạc (Lyria, fal.ai)')),
    pmp: h('input', { type: 'number', min: 0, step: 'any', placeholder: 'USD/megapixel (để trống = giá niêm yết của flux/schnell)' }),
    pimg: h('input', { type: 'number', min: 0, step: 'any', placeholder: 'USD/ảnh (để trống = giá niêm yết Nano Banana)' }),
    paud: h('input', { type: 'number', min: 0, step: 'any', placeholder: 'USD/bản nhạc (để trống = giá niêm yết Lyria 3 Pro $0.08)' }),
    fixed: h('input', { type: 'number', min: 1, step: 'any', placeholder: 'tuỳ chọn, vd: 10' }),
    preset: h('select', {}, h('option', { value: '' }, 'Tuỳ chỉnh (dạng request chung)'), ...FAL_PRESETS.map((x) => h('option', { value: x.id }, x.label))),
    usdPerSecond: h('input', { type: 'number', min: 0, step: 'any', placeholder: 'USD/giây (để trống = giá niêm yết của mẫu fal)' }),
    extra: h('textarea', { rows: 3, placeholder: '{"tham_số": "giá trị"} (tuỳ chọn)' }),
    id: h('input', { placeholder: 'vd: nvidia-text' }), label: h('input', { placeholder: 'Tên hiển thị' }),
    baseUrl: h('input', { placeholder: 'https://…/v1 (fal: để trống = mặc định)' }), model: h('input', { placeholder: 'Tên model' }),
    key: h('input', { type: 'password', autocomplete: 'off', placeholder: 'Khoá API của bạn' }),
    rpm: h('input', { type: 'number', min: 1, placeholder: 'vd: 40' }),
    pin: h('input', { type: 'number', min: 0, step: 'any', placeholder: '0 nếu miễn phí' }), pout: h('input', { type: 'number', min: 0, step: 'any', placeholder: '0 nếu miễn phí' }),
  };
  const num = (el: HTMLInputElement) => (el.value === '' ? undefined : Number(el.value));
  const save = h('button', { class: 'btn' }, 'Lưu nhà cung cấp');
  const textOnly = [f.pin, f.pout];
  const syncKind = () => {
    const k = f.kind.value;
    const show = (el: HTMLElement, on: boolean) => el.closest('.fld')!.toggleAttribute('hidden', !on);
    show(f.preset, k === 'fal-video');
    show(f.fixed, k === 'gemini-omni-video');
    show(f.usdPerSecond, k === 'fal-video' || k === 'gemini-omni-video');
    show(f.pmp, k === 'fal-image');
    show(f.pimg, k === 'fal-nano-banana');
    show(f.paud, k === 'fal-lyria');
    show(f.extra, k !== 'openai-compat-text');
    for (const el of textOnly) show(el, k === 'openai-compat-text');
  };
  f.kind.addEventListener('change', syncKind);
  f.preset.addEventListener('change', () => {
    const x = FAL_PRESETS.find((q) => q.id === f.preset.value);
    if (x) f.model.value = x.model; // suggestion only: the user can still edit it (e.g. standard → pro)
  });
  save.addEventListener('click', async () => {
    let extraInput: Record<string, unknown> | undefined;
    if (f.kind.value !== 'openai-compat-text' && f.extra.value.trim()) {
      try { extraInput = JSON.parse(f.extra.value) as Record<string, unknown>; } catch { msg.className = 'msg err'; msg.textContent = 'Tham số bổ sung không phải JSON hợp lệ.'; return; }
    }
    const video = f.kind.value === 'fal-video' || f.kind.value === 'gemini-omni-video';
    const p: ProviderInput = {
      id: f.id.value.trim(), label: f.label.value.trim(), kind: f.kind.value as ProviderInput['kind'], baseUrl: f.baseUrl.value.trim(), model: f.model.value.trim(), apiKey: f.key.value,
      ...(num(f.rpm) !== undefined ? { rpm: num(f.rpm)! } : {}), ...(f.kind.value === 'openai-compat-text' && num(f.pin) !== undefined ? { usdPerMillionIn: num(f.pin)! } : {}), ...(f.kind.value === 'openai-compat-text' && num(f.pout) !== undefined ? { usdPerMillionOut: num(f.pout)! } : {}),
      ...(f.kind.value === 'fal-video' && f.preset.value ? { preset: f.preset.value } : {}), ...(f.kind.value === 'gemini-omni-video' && num(f.fixed) !== undefined ? { fixedSeconds: num(f.fixed)! } : {}), ...(video && num(f.usdPerSecond) !== undefined ? { usdPerSecond: num(f.usdPerSecond)! } : {}), ...(f.kind.value === 'fal-image' && num(f.pmp) !== undefined ? { usdPerMegapixel: num(f.pmp)! } : {}), ...(f.kind.value === 'fal-nano-banana' && num(f.pimg) !== undefined ? { usdPerImage: num(f.pimg)! } : {}), ...(f.kind.value === 'fal-lyria' && num(f.paud) !== undefined ? { usdPerAudio: num(f.paud)! } : {}), ...(extraInput ? { extraInput } : {}),
    };
    const r = await api.saveProvider(p);
    f.key.value = ''; // never keep the key in the page after sending it
    if (!r.ok) { msg.className = 'msg err'; msg.textContent = r.error; return; }
    tab = 'providers'; void render();
  });
  const wrap = h('div', {},
    ...(secureKeys ? [] : [h('div', { class: 'note' }, 'Máy này chưa có kho khoá an toàn của hệ điều hành, nên ứng dụng sẽ không lưu khoá API.')]),
    h('div', { class: 'card' }, h('h2', {}, 'Nhà cung cấp đã thêm'),
      list.length === 0 ? h('div', { class: 'hint' }, 'Chưa có nhà cung cấp nào.') :
        h('table', {}, h('tbody', {}, ...list.map((p) => h('tr', {}, h('td', {}, p.label), h('td', {}, p.kind === 'openai-compat-text' ? 'văn bản' : p.kind === 'fal-image' || p.kind === 'fal-nano-banana' ? 'ảnh' : p.kind === 'fal-lyria' ? 'nhạc' : 'video'), h('td', {}, p.model), h('td', {}, p.baseUrl),
          h('td', {}, h('button', { class: 'btn ghost', onclick: async () => { await api.removeProvider(p.id); void render(); } }, 'Xoá')))))),
      h('div', { class: 'hint mt10' }, 'Khoá API được gửi một lần tới tiến trình chính, mã hoá bằng kho khoá hệ điều hành và không bao giờ đọc ngược lại ra giao diện.')),
    webhookCard,
    h('div', { class: 'card' }, h('h2', {}, 'Thêm nhà cung cấp'),
      h('div', { class: 'grid' }, field('Loại', f.kind), field('Mã', f.id), field('Tên', f.label), field('Địa chỉ API', f.baseUrl, 'Phải là https.'), field('Model', f.model, 'fal: mã endpoint của model, lấy từ trang model.'), field('Khoá API', f.key),
        field('Giới hạn request/phút', f.rpm), field('Giá vào (USD/1M token)', f.pin), field('Giá ra (USD/1M token)', f.pout),
        field('Mẫu model video', f.preset, 'Mẫu quyết định tên tham số và độ dài hỗ trợ. Chọn mẫu sẽ điền gợi ý vào ô Model.'), field('Số giây tính tiền mỗi clip', f.fixed, 'Chỉ khi model luôn làm clip cùng độ dài: app dùng số này để báo giá và giữ trần ngân sách.'), field('Giá mỗi megapixel ảnh (USD)', f.pmp, 'fal flux/schnell: $0.003 mỗi megapixel (niêm yết 17/10/2026) nên có thể để trống; model khác phải tự nhập. Ảnh 576×1024 ≈ 0,59 megapixel.'), field('Giá mỗi ảnh Nano Banana (USD)', f.pimg, 'Nano Banana: $0,0398/ảnh; Pro: $0,15/ảnh (niêm yết 4/12/2026) nên có thể để trống; model khác phải tự nhập. Model mặc định là fal-ai/nano-banana; nhập fal-ai/nano-banana-pro để dùng Pro.'), field('Giá mỗi bản nhạc Lyria (USD)', f.paud, 'Lyria 3 Pro: $0,08/bản (niêm yết 5/12/2026) nên có thể để trống; model khác phải tự nhập. Model mặc định là fal-ai/lyria3/pro.'), field('Giá mỗi giây video (USD)', f.usdPerSecond, 'App dùng số này để báo giá và giữ trần ngân sách. Với mẫu fal có thể để trống để dùng giá niêm yết: Kling v3 Standard $0.084/s tắt tiếng, $0.126/s có tiếng; Wan 2.7 $0.10 ở 720p, $0.15 ở 1080p; Veo 3.1 Lite 720p $0.05 có tiếng / $0.03 không tiếng, 1080p $0.08/$0.05; Veo 3.1 Fast $0.15/$0.10; Veo 3.1 Standard $0.40/$0.20. Các mẫu image-to-video (Kling I2V, Veo I2V) dùng cùng giá với mẫu text-to-video tương ứng. Veo mặc định có tiếng — để trống ô này và tham số bổ sung để dùng giá niêm yết; đặt tham số bổ sung {"generate_audio": false} để tắt tiếng, giá tự đổi theo. Đổi model khác thì phải tự nhập.'),
        field('Tham số bổ sung (JSON)', f.extra, 'Tham số riêng của model, gộp vào request. Mặc định app gửi prompt, duration, aspect_ratio, resolution.')),
      h('div', { class: 'row' }, save), msg),
    h('div', { class: 'note' }, list.some((p) => p.kind !== 'openai-compat-text') ? 'Đã có nhà cung cấp video. Tên tham số và dạng kết quả khác nhau theo từng model: hãy chạy thử một lô nhỏ trước. Gemini Omni nhận tỉ lệ (9:16 hoặc 16:9) và độ nét từ lô, nhưng không cho chọn độ dài clip: ô "độ dài" chỉ dùng để báo giá, nên hãy điền "Số giây tính tiền mỗi clip" theo độ dài thực tế bạn thấy.' : demo ? 'Chưa có nhà cung cấp video. Chế độ chạy thử dùng nhà cung cấp giả để bạn xem trọn luồng.' : 'Chưa có nhà cung cấp video nên chưa chạy được lô thật. Hãy thêm một nhà cung cấp loại "Video (fal.ai)" hoặc "Video (Gemini Omni)".'));
  syncKind();
  return wrap;
}

void render();
