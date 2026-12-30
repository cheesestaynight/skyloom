import { FAL_PRESETS } from 'skyloom-core';
import { MAX_IDEAS_FILE_BYTES, parseIdeasFile } from './ideas.ts';
import type { QueueEvent } from 'skyloom-core';
import { createDemoApi } from './demoApi.ts';
import { createWebApi } from './webApi.ts';
import { searchLibrary } from './library.ts';
import { autoEditView } from './autoEditView.ts';
import { CAMERA_PRESETS } from './camera.ts';
import { composeFinalPrompts, type LockOptions } from './locks.ts';
import { FRAME_MAX_BYTES, REF_MAX_BYTES, imageToDataUrl } from './imageCompress.ts';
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
let tab: 'batch' | 'chat' | 'autoedit' | 'history' | 'providers' = 'batch';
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
  const nodes: (Node | string)[] = [`${r.text}${r.total / 1e6 > req.budgetUsd ? ': over budget, the last items will be skipped.' : ''}`];
  // The audio leg is its own line (the combined quote above already includes it).
  if (r.audio) nodes.push(h('div', {}, r.audio.text));
  const unit = req.mode === 'chain' && !req.exactStartFrame ? 'image+video pair' : 'clip';
  for (const row of r.breakdown ?? []) {
    nodes.push(h('div', {}, row.unavailable !== undefined
      ? `${row.label}: not available (${row.unavailable})`
      : `${row.label}: ${usdText(row.perItem)}/${unit} (${req.durationSec}s × ${usdText(row.perSecond ?? 0)}/s${row.audio === true ? ', with audio' : row.audio === false ? ', silent' : ''})`));
  }
  return nodes;
}

async function render(): Promise<void> {
  // Leaving the Library tab stops its 2 s poll (the batch tab's poller stops itself when idle instead).
  if (tab !== 'history' && libraryTimer) { clearInterval(libraryTimer); libraryTimer = undefined; }
  const info = await api.info();
  const body = tab === 'batch' ? await batchView() : tab === 'chat' ? await chatView() : tab === 'autoedit' ? await autoEditView(api) : tab === 'history' ? await historyView(info.mode === 'demo') : await providersView(info.mode === 'demo' || info.secureKeys, info.mode === 'demo');
  root.replaceChildren(
    h('div', { class: 'app' },
      h('header', { class: 'top' },
        h('span', { class: 'brand' }, h('img', { src: './logo-mark.svg', alt: '', class: 'brand-mark' }), 'Skyloom'),
        h('span', { class: `badge${info.mode === 'demo' ? ' warn' : ''}` }, info.mode === 'demo' ? 'Demo' : info.mode === 'web' ? 'Web' : 'Desktop'),
        h('nav', { class: 'tabs', role: 'tablist' },
          ...(['batch', 'chat', 'autoedit', 'history', 'providers'] as const).map((t) =>
            h('button', { role: 'tab', 'aria-selected': tab === t, onclick: () => { tab = t; void render(); } }, t === 'batch' ? 'Batches' : t === 'chat' ? 'Chat' : t === 'autoedit' ? 'Auto Edit' : t === 'history' ? 'Library' : 'Providers'))),
        ...(api.logout ? [h('button', { class: 'btn ghost', onclick: () => void api.logout!() }, 'Sign out')] : [])),
      ...(info.note ? [h('div', { class: 'note' }, info.note)] : []),
      body));
}

async function batchView(): Promise<HTMLElement> {
  const ideas = h('textarea', { placeholder: 'One idea per line, for example:\nOcean waves at sunset, slow motion\nProduct unboxing, camera overhead', 'aria-label': 'List of ideas' });
  const fileNote = h('div', { class: 'hint', 'aria-live': 'polite' });
  const fileInput = h('input', { type: 'file', accept: '.txt,.csv,text/plain,text/csv', hidden: true });
  /** Add the ideas from a dropped/picked .txt or .csv to the box (existing text is kept). */
  const importFile = async (file: File | undefined): Promise<void> => {
    if (!file) return;
    if (!/\.(txt|csv)$/i.test(file.name)) { fileNote.textContent = 'Only .txt or .csv files are accepted.'; return; }
    if (file.size > MAX_IDEAS_FILE_BYTES) { fileNote.textContent = 'The file is larger than 1 MB.'; return; }
    const r = parseIdeasFile(file.name, await file.text());
    if (r.ideas.length > 0) ideas.value = [ideas.value.trimEnd(), ...r.ideas].filter(Boolean).join('\n');
    fileNote.textContent = [`Added ${r.ideas.length} ideas from ${file.name}.`, ...r.notes].join(' ');
  };
  fileInput.addEventListener('change', () => { void importFile(fileInput.files?.[0]); fileInput.value = ''; });
  ideas.addEventListener('dragover', (e) => e.preventDefault());
  ideas.addEventListener('drop', (e) => { e.preventDefault(); void importFile(e.dataTransfer?.files[0]); });
  const mode = h('select', {}, h('option', { value: 'video' }, 'Video'), h('option', { value: 'image' }, 'Image'), h('option', { value: 'chain' }, 'Image to video'));
  // A first frame picked in History: the batch starts from this saved image instead of generating one.
  if (pendingFirstFrame) {
    ideas.value = pendingFirstFrame.idea;
    (mode as HTMLSelectElement).value = 'chain';
  }
  const dur = h('input', { type: 'number', min: 1, max: 120, value: 8 });
  // A Veo provider is registered: warn that Veo only makes 4/6/8 s clips and never 1:1. The free number input stays; the server-side check remains the enforcer.
  const providers = await api.listProviders();
  const hasVeo = providers.some((p) => p.kind === 'fal-video' && !!p.preset && p.preset.startsWith('veo-3.1'));
  const providerSel = h('select', {}, h('option', { value: '' }, 'Automatic (by strategy)'));
  /** Options are the providers that can serve this batch's kind (video for video/chain, image for image); the selection survives a mode change when the provider still serves the new kind. */
  const syncProviders = () => {
    const m = (mode as HTMLSelectElement).value;
    const kinds = m === 'image' ? ['fal-image', 'fal-nano-banana'] : ['fal-video', 'gemini-omni-video'];
    const prev = (providerSel as HTMLSelectElement).value;
    providerSel.replaceChildren(h('option', { value: '' }, 'Automatic (by strategy)'), ...providers.filter((p) => kinds.includes(p.kind)).map((p) => h('option', { value: p.id }, p.label)));
    (providerSel as HTMLSelectElement).value = [...(providerSel as HTMLSelectElement).options].some((o) => o.value === prev) ? prev : '';
  };
  const durField = field('Length (seconds)', dur, hasVeo ? 'Veo only makes 4, 6 or 8 second clips. The 1:1 ratio is not supported.' : undefined);
  const aspect = h('select', {}, ...['9:16', '16:9', '1:1'].map((a) => h('option', { value: a }, a)));
  const res = h('select', {}, h('option', { value: '720p' }, '720p'), h('option', { value: '1080p' }, '1080p'));
  const budget = h('input', { type: 'number', min: 0, step: 0.5, value: 1 });
  const strategy = h('select', {}, h('option', { value: 'cheapest' }, 'Cheapest first'), h('option', { value: 'priority' }, 'In provider order'));
  const expand = h('input', { type: 'checkbox', checked: true });
  // Music bed (step 9): opt-in, off by default. One Lyria track per clip, same
  // brief for the whole batch, $0.08/track flat: created after each clip, so a
  // failed track never fails the clip (the failure is recorded on the item).
  const audioCheck = h('input', { type: 'checkbox' });
  const audioPrompt = h('input', { placeholder: 'e.g. cheerful background music, light ukulele, no lyrics', 'aria-label': 'Music description' });
  const audioField = field('Music bed', audioPrompt, 'One Lyria track per clip ($0.08 per track, made with Lyria via fal.ai). If the music fails, the clip still counts as a success.');
  const audioRow = h('label', { class: 'check' }, audioCheck, 'Add a music bed to each clip (Lyria, fal.ai)');
  // Camera tools: click presets to build an ordered movement sequence for the clip.
  let cameraSeq: string[] = [];
  const cameraSeqBox = h('div', { class: 'row cam-seq', 'aria-live': 'polite' });
  const promptPreview = h('div', { class: 'estimate cam-preview', 'aria-live': 'polite' });
  const syncCamera = () => {
    const label = (id: string) => CAMERA_PRESETS.find((x) => x.id === id)?.label ?? id;
    cameraSeqBox.replaceChildren(
      ...(cameraSeq.length === 0
        ? [h('span', { class: 'hint' }, 'No camera move selected. The prompt is sent as written.')]
        : cameraSeq.map((id, i) => h('span', { class: 'cam-chip' }, `${i + 1}. ${label(id)} `,
            h('button', { class: 'cam-x', 'aria-label': `Remove ${label(id)} from the sequence`, onclick: () => { cameraSeq.splice(i, 1); syncCamera(); } }, '×')))),
      ...(cameraSeq.length ? [h('button', { class: 'btn ghost', onclick: () => { cameraSeq = []; syncCamera(); } }, 'Clear camera')] : []));
    const lines = ideas.value.split('\n').map((x) => x.trim()).filter(Boolean);
    const finals = composeFinalPrompts(lines, cameraSeq, lockOptions());
    promptPreview.replaceChildren(
      h('div', { class: 'cam-preview-title' }, 'Final prompt preview'),
      ...(finals.length === 0
        ? [h('div', {}, 'Type an idea above to see the exact prompt that will be sent.')]
        : finals.map((t, i) => h('div', {}, finals.length > 1 ? `${i + 1}. ${t}` : t))),
      ...((expand as HTMLInputElement).checked && cameraSeq.length
        ? [h('div', { class: 'hint' }, 'AI expansion is on: it may reword the idea, the camera and lock instructions above are appended to it.')]
        : []));
  };
  const cameraField = field('Camera angle and movement',
    h('div', {},
      h('div', { class: 'row cam-presets' }, ...CAMERA_PRESETS.map((preset) =>
        h('button', { class: 'btn ghost cam-btn', title: preset.direction, onclick: () => { cameraSeq.push(preset.id); syncCamera(); } }, preset.label))),
      cameraSeqBox, promptPreview),
    'Click presets in the order the camera should move. The sequence is written into the prompt as one continuous shot.');
  let refs: string[] = [];
  // Flow-style motion + character locks: strict prompt clauses, shown in the preview.
  const lockTraverse = h('input', { type: 'checkbox' });
  const lockNoTreadmill = h('input', { type: 'checkbox' });
  const lockNoDup = h('input', { type: 'checkbox' });
  const lockCount = h('input', { type: 'number', min: 0, max: 20, value: 1, 'aria-label': 'Exact character count' });
  const lockHead = h('input', { type: 'checkbox' });
  const lockHeadNote = h('input', { placeholder: 'e.g. right tip higher than the left', 'aria-label': 'Head shape note' });
  const lockLeftRight = h('input', { type: 'checkbox' });
  const lockOptions = (): LockOptions => ({
    traverse: (lockTraverse as HTMLInputElement).checked,
    noTreadmill: (lockNoTreadmill as HTMLInputElement).checked,
    noDuplication: (lockNoDup as HTMLInputElement).checked,
    characterCount: Number((lockCount as HTMLInputElement).value) || 0,
    headFixed: (lockHead as HTMLInputElement).checked,
    headNote: (lockHeadNote as HTMLInputElement).value,
    leftToRight: (lockLeftRight as HTMLInputElement).checked,
    referenceCount: refs.length,
  });
  const lockField = field('Motion and character locks',
    h('div', {},
      h('label', { class: 'check' }, lockTraverse, 'Traverse distinct objects step by step (each step lands on a new object)'),
      h('label', { class: 'check' }, lockNoTreadmill, 'No treadmill: never move in place on one object'),
      h('label', { class: 'check' }, lockNoDup, 'No character duplication or clones'),
      h('div', { class: 'row' }, h('span', { class: 'hint' }, 'Exact character count in every frame (0 = off)'), lockCount),
      h('label', { class: 'check' }, lockHead, 'Head shape fixed, identical to the start frame'),
      lockHeadNote,
      h('label', { class: 'check' }, lockLeftRight, 'Start at the left, end at the right (matches locked start and end frames)')),
    'Locks are written into the prompt as strict clauses. Combine with the exact start frame, locked end frame and camera sequence. The final prompt preview below shows everything that will be sent.');
  for (const el of [lockTraverse, lockNoTreadmill, lockNoDup, lockHead, lockLeftRight]) el.addEventListener('change', syncCamera);
  lockCount.addEventListener('input', syncCamera);
  lockHeadNote.addEventListener('input', syncCamera);
  ideas.addEventListener('input', syncCamera);
  expand.addEventListener('change', syncCamera);
  const count = h('input', { type: 'number', min: 1, max: 10, value: 1 });
  const countField = field('Images per idea', count, 'Image batches only, from 1 to 10.');
  const refNote = h('div', { class: 'hint', 'aria-live': 'polite' });
  const refInput = h('input', { type: 'file', accept: '.jpg,.jpeg,.png,.webp', multiple: true, hidden: true });
  const refField = field('Reference images', h('label', { class: 'btn ghost filebtn' }, 'Choose images (JPG, PNG or WEBP, oversized images are compressed automatically)', refInput), 'Up to 14 images. Image batches send every selected image to Nano Banana edit (FLUX is skipped). Video batches send them to Muse Video 2.0 reference-to-video: name them @Image1, @Image2, ... in the prompt. Providers without reference support are skipped or blocked, never silently dropped. Picking more images adds to the selection.');
  /** Read picked files as data URIs (the batch request carries them; no file-hosting service). Rejects wrong types and >50 MB files. */
  const importRefs = async (files: FileList | null): Promise<void> => {
    if (!files?.length) return;
    const readAsDataUrl = (file: File): Promise<string> => new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result));
      r.onerror = () => reject(new Error('Could not read the file.'));
      r.readAsDataURL(file);
    });
    const picked: string[] = [];
    const skipped: string[] = [];
    for (const file of files) {
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) { skipped.push(`${file.name} (not JPG, PNG or WEBP)`); continue; }
      try { const r = await imageToDataUrl(file, REF_MAX_BYTES); picked.push(r.dataUrl); if (r.compressed) skipped.push(`${file.name} (compressed to fit)`); } catch (e) { skipped.push(`${file.name} (${(e as Error).message})`); }
    }
    refs = [...refs, ...picked].slice(0, 14);
    refNote.textContent = [`Selected ${refs.length} reference images${refs.length ? ` (${refs.map((_, i) => `@Image${i + 1}`).join(', ')}: use these names in the prompt, for example \u201cthe character from @Image1 walks across\u201d)` : ''}.${refs.length >= 14 ? ' Only the first 14 are kept.' : ''}`, ...(skipped.length ? [`Notes: ${skipped.join('; ')}.`] : [])].join(' ');
    syncCamera();
  };
  refInput.addEventListener('change', () => { void importRefs(refInput.files); refInput.value = ''; });
  const frameName = h('span', { class: 'idea' });
  const frameField = field('First frame', h('div', { class: 'row' }, frameName, h('button', { class: 'btn ghost', onclick: () => { pendingFirstFrame = undefined; syncMode(); } }, 'Remove')), 'A saved Library image, used as the first frame for every clip in the batch.');
  // True image-to-video: upload the exact start frame (and optionally a locked end frame).
  // Exact is ON by default for chain batches; turning it off restores the old regenerate-a-still path.
  const exactCheck = h('input', { type: 'checkbox', checked: true });
  const exactRow = h('label', { class: 'check' }, exactCheck, 'Use exact start frame (animate the uploaded image as-is, no regeneration)');
  let startFrame: string | undefined;
  let endFrame: string | undefined;
  const frameNote = h('div', { class: 'hint', 'aria-live': 'polite' });
  const endWarn = h('div', { class: 'hint', 'aria-live': 'polite' });
  const readImage = async (file: File | undefined, label: string): Promise<string | undefined> => {
    if (!file) return undefined;
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) { frameNote.textContent = `${label} must be JPG, PNG or WEBP.`; return undefined; }
    try {
      const r = await imageToDataUrl(file, FRAME_MAX_BYTES);
      frameNote.textContent = r.compressed ? `${label} was oversized and has been compressed automatically to fit.` : '';
      return r.dataUrl;
    } catch (e) { frameNote.textContent = (e as Error).message; return undefined; }
  };
  const startInput = h('input', { type: 'file', accept: '.jpg,.jpeg,.png,.webp', hidden: true });
  const endInput = h('input', { type: 'file', accept: '.jpg,.jpeg,.png,.webp', hidden: true });
  const startName = h('span', { class: 'idea' }, 'No start frame chosen');
  const endName = h('span', { class: 'idea' }, 'No end frame chosen (optional)');
  startInput.addEventListener('change', async () => { const v = await readImage(startInput.files?.[0], 'Start frame'); if (v) { startFrame = v; startName.textContent = startInput.files![0]!.name; pendingFirstFrame = undefined; } startInput.value = ''; syncMode(); });
  endInput.addEventListener('change', async () => { const v = await readImage(endInput.files?.[0], 'End frame'); if (v) { endFrame = v; endName.textContent = endInput.files![0]!.name; } endInput.value = ''; syncMode(); });
  const startField = field('Start frame image', h('div', { class: 'row' }, h('label', { class: 'btn ghost filebtn' }, 'Choose start frame', startInput), startName, h('button', { class: 'btn ghost', onclick: () => { startFrame = undefined; startName.textContent = 'No start frame chosen'; syncMode(); } }, 'Remove')), 'This exact image becomes the first frame. It is not regenerated.');
  const endField = field('End frame image (optional)', h('div', { class: 'row' }, h('label', { class: 'btn ghost filebtn' }, 'Choose end frame', endInput), endName, h('button', { class: 'btn ghost', onclick: () => { endFrame = undefined; endName.textContent = 'No end frame chosen (optional)'; syncMode(); } }, 'Remove')), 'Locks the last frame. Only Kling image-to-video and Veo First + Last Frame support it; other providers are skipped or blocked with a clear warning, never silently dropped.');
  /** Warn before quoting/running when the locked end frame cannot be honoured by the chosen provider(s). */
  const syncEndWarn = () => {
    if (!endFrame) { endWarn.textContent = ''; return; }
    const pinned = providers.find((p) => p.id === (providerSel as HTMLSelectElement).value);
    const supports = (preset?: string) => !!preset && !!FAL_PRESETS.find((x) => x.id === preset)?.endImageField;
    if (pinned) {
      endWarn.textContent = supports(pinned.preset) ? '' : `Warning: ${pinned.label} does not support a locked end frame, so this batch will be blocked. Pick Kling image-to-video or Veo First + Last Frame, or remove the end frame. The end frame will not be silently dropped.`;
      return;
    }
    const videoProviders = providers.filter((p) => p.kind === 'fal-video' || p.kind === 'gemini-omni-video');
    const ok = videoProviders.filter((p) => supports(p.preset));
    endWarn.textContent = videoProviders.length && ok.length === 0
      ? 'Warning: no video provider you added supports a locked end frame, so this batch will be blocked. Add Kling image-to-video or Veo First + Last Frame, or remove the end frame.'
      : ok.length < videoProviders.length ? `End frame locked: only providers that support it (${ok.map((p) => p.label).join(', ')}) will be used; the others are skipped so the end frame is never dropped.` : '';
  };
  const estimateBox = h('div', { class: 'estimate', 'aria-live': 'polite' });
  const spendLine = h('div', { class: 'hint spend', 'aria-live': 'polite' });
  const queueList = h('ul', { class: 'items' });
  const failedList = h('ul', { class: 'items' });
  const pendingList = h('ul', { class: 'items' });
  const pendingMsg = h('div', { class: 'msg', 'aria-live': 'polite' });
  const scheduleList = h('ul', { class: 'items' });
  const scheduleMsg = h('div', { class: 'msg', 'aria-live': 'polite' });
  const schedName = h('input', { placeholder: 'e.g. Monday morning clips', 'aria-label': 'Schedule name' });
  const schedRecipe = h('select', { 'aria-label': 'Recipe' });
  const schedCron = h('input', { placeholder: '0 9 * * 1', value: '0 9 * * 1', 'aria-label': 'Cron expression (UTC)' });
  const schedIdeas = h('textarea', { rows: 3, placeholder: 'One idea per line', 'aria-label': 'Ideas for the schedule' });
  const schedIdeasField = field('Ideas', schedIdeas, 'One idea per line. The "5 clips from a blog post" recipe needs exactly 5 lines.');
  const schedPhoto = h('input', { placeholder: 'https://…/product-photo.jpg', 'aria-label': 'Product photo' });
  const schedPhotoField = field('Product photo', schedPhoto, 'Only for the product photo, 3 angles recipe.');
  const schedCreate = h('button', { class: 'btn' }, 'Add schedule');
  const list = h('ul', { class: 'items' });
  const summary = h('div', { class: 'summary', 'aria-live': 'polite' });
  const progressText = h('div', { class: 'hint', 'aria-live': 'polite' }, 'No batch running.');
  const progressFill = h('div', { class: 'ae-progress-fill' });
  const progressBar = h('div', { class: 'ae-progress', role: 'progressbar', 'aria-label': 'Batch progress' }, progressFill);
  let submitting = false;
  let batchActive = false;
  let runStartedAt = 0;
  let runTotal = 0;
  let runDone = 0;
  const syncRunBtn = () => {
    const busy = submitting || batchActive;
    (runBtn as HTMLButtonElement).disabled = busy;
    runBtn.textContent = submitting ? 'Submitting…' : batchActive ? 'Batch running…' : 'Run batch';
    if (!busy) progressText.textContent = runTotal ? progressText.textContent : 'No batch running.';
  };
  const showProgress = (label: string) => {
    const pct = runTotal ? Math.round((runDone / runTotal) * 100) : 0;
    (progressFill as HTMLElement).style.width = `${batchActive || submitting ? Math.max(pct, 4) : pct}%`;
    const elapsed = runStartedAt ? ` · ${Math.round((Date.now() - runStartedAt) / 1000)}s elapsed` : '';
    progressText.textContent = `${label}${runTotal ? ` · ${runDone}/${runTotal} items finished` : ''}${elapsed}`;
  };
  const runBtn = h('button', { class: 'btn' }, 'Run batch');
  const cancelBtn = h('button', { class: 'btn ghost', disabled: true }, 'Cancel');
  const estBtn = h('button', { class: 'btn ghost' }, 'See quote');

  /** Spend against the $10/day + $50/month caps (advisory: a failure here must not block the batch view). */
  const refreshSpend = async (): Promise<void> => {
    try {
      const s = await api.spend();
      spendLine.textContent = `Spent today ${usdText(s.spentToday)} of ${usdText(s.dailyCap)} cap. This month ${usdText(s.spentMonth)} of ${usdText(s.monthlyCap)} cap.`;
    } catch { /* ignore */ }
  };
  /** Active queued/running batches, FIFO order; returns true while anything is still waiting. */
  const refreshQueue = async (): Promise<boolean> => {
    let jobs: QueueJob[] = [];
    try { jobs = await api.listQueue(); } catch { return false; }
    // Failed batches are terminal, so they never appear in the queue above: show the
    // recent ones here instead, with the reason, so a restart-interrupted batch is visible.
    const failed = recentFailedJobs(jobs, Date.now());
    failedList.replaceChildren(...(failed.length === 0
      ? [h('li', {}, h('span', { class: 'hint' }, 'No batches failed in the last 24 hours.'))]
      : failed.map((j) => h('li', {},
        h('span', { class: 'idea', title: j.request.ideas.join(' · ') }, `${j.request.ideas[0] ?? ''}${j.request.ideas.length > 1 ? ` (+${j.request.ideas.length - 1})` : ''}`),
        h('span', { class: 'st bad' }, 'Failed'),
        h('span', { class: 'sub', title: j.error ?? '' }, `${j.error ?? 'The batch failed.'} · ${new Date(j.finishedAt ?? j.createdAt).toLocaleString('en-US')}`)))));
    const active = jobs.filter((j) => j.status === 'queued' || j.status === 'running');
    batchActive = active.length > 0;
    syncRunBtn();
    if (active.length === 0) {
      queueList.replaceChildren(h('li', {}, h('span', { class: 'hint' }, 'No batches waiting.')));
      return false;
    }
    showProgress(active.some((j) => j.status === 'running') ? 'Batch running' : 'Batch waiting in queue');
    queueList.replaceChildren(...active.map((j, i) => h('li', {},
      h('span', { class: 'idea', title: j.request.ideas.join(' · ') }, `${j.request.ideas[0] ?? ''}${j.request.ideas.length > 1 ? ` (+${j.request.ideas.length - 1})` : ''}`),
      h('span', { class: 'st warn' }, j.status === 'running' ? 'Running' : `Waiting, position ${i + 1}`),
      h('span', { class: 'sub' }, `${usdText(j.estimateMicro)} estimated`),
      h('button', { class: 'btn ghost', onclick: async () => { await api.cancelJob(j.id); void refreshQueue(); } }, 'Cancel'))));
    return true;
  };
  /** Quoted but unapproved batches (webhook triggers): returns true while any are waiting. */
  const refreshPending = async (): Promise<boolean> => {
    let items: PendingBatch[] = [];
    try { items = await api.listPending(); } catch { return false; }
    if (items.length === 0) {
      pendingList.replaceChildren(h('li', {}, h('span', { class: 'hint' }, 'No batches waiting for approval.')));
      return false;
    }
    pendingList.replaceChildren(...items.map((p) => h('li', {},
      h('span', { class: 'idea', title: p.request.ideas.join(' · ') }, `${p.recipeName} · ${p.request.ideas.length} ideas`),
      h('span', { class: 'sub' }, `${p.estimate.ok ? usdText(p.estimate.total) : ''} · ${new Date(p.createdAt).toLocaleString('en-US')}`),
      h('button', { class: 'btn', onclick: async () => {
        const r = await api.approvePending(p.id);
        if (!r.ok) { pendingMsg.className = 'msg err'; pendingMsg.textContent = r.error; return; }
        pendingMsg.className = 'msg'; pendingMsg.textContent = '';
        void refreshPending(); void refreshQueue();
      } }, 'Approve and run'),
      h('button', { class: 'btn ghost', onclick: async () => {
        const r = await api.rejectPending(p.id);
        if (!r.ok) { pendingMsg.className = 'msg err'; pendingMsg.textContent = r.error; return; }
        void refreshPending();
      } }, 'Discard'))));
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
      scheduleList.replaceChildren(h('li', {}, h('span', { class: 'hint' }, 'No schedules yet.')));
      return false;
    }
    scheduleList.replaceChildren(...items.map((s) => {
      const last = s.lastResult === 'failed' ? `Last run failed: ${s.lastError ?? ''}`
        : s.lastResult === 'queued' ? 'Last run: queued (auto run)'
        : s.lastResult === 'pending' ? 'Last run: created a batch waiting for approval'
        : s.lastRunAt ? `Last run: ${new Date(s.lastRunAt).toLocaleString('en-US')}` : 'Has not run yet.';
      const toggle = (label: string, on: boolean, title: string, fn: (v: boolean) => Promise<unknown>) =>
        h('label', { class: 'check', title }, h('input', { type: 'checkbox', checked: on, onchange: async (e: Event) => { await fn((e.target as HTMLInputElement).checked); void refreshSchedules(); } }), label);
      return h('li', {},
        h('span', { class: 'idea', title: `${s.recipeName} · ${s.cron}` }, s.name),
        h('span', { class: 'sub' }, `${s.recipeName} · ${s.cron} · next run: ${s.nextRunAt === null ? 'none (the cron never fires)' : new Date(s.nextRunAt).toLocaleString('en-US')}`),
        h('span', { class: 'sub', title: last }, last),
        toggle('On', s.enabled, 'When off, the schedule stops running but is kept.', (v) => api.updateSchedule(s.id, { enabled: v })),
        toggle('Auto run', s.autoRun, 'When on, the batch is queued and runs at the scheduled time (the $10 per day and $50 per month caps are still checked). Off by default: it only creates a batch waiting for approval.', (v) => api.updateSchedule(s.id, { autoRun: v })),
        h('button', { class: 'btn ghost', onclick: async () => { const r = await api.runScheduleNow(s.id); if (!r.ok) { scheduleMsg.className = 'msg err'; scheduleMsg.textContent = r.error; return; } scheduleMsg.className = 'msg'; scheduleMsg.textContent = ''; void refreshSchedules(); void refreshPending(); void refreshQueue(); } }, 'Run now'),
        h('button', { class: 'btn ghost', onclick: async () => { await api.deleteSchedule(s.id); void refreshSchedules(); } }, 'Delete'));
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
      ideas: m === 'image' ? ideas.value.split('\n').map((s) => s.trim()).filter(Boolean) : composeFinalPrompts(ideas.value.split('\n').map((s) => s.trim()).filter(Boolean), cameraSeq, lockOptions()),
      durationSec: Number((dur as HTMLInputElement).value), aspect: (aspect as HTMLSelectElement).value as BatchRequest['aspect'],
      resolution: (res as HTMLSelectElement).value as BatchRequest['resolution'], expandWithText: (expand as HTMLInputElement).checked,
      budgetUsd: Number((budget as HTMLInputElement).value), strategy: (strategy as HTMLSelectElement).value as BatchRequest['strategy'],
      ...((providerSel as HTMLSelectElement).value ? { provider: (providerSel as HTMLSelectElement).value } : {}),
      ...(image ? { imagesPerIdea: Math.min(10, Math.max(1, Number((count as HTMLInputElement).value) || 1)) } : {}),
      ...((image || m === 'video' || (chain && !(exactCheck as HTMLInputElement).checked)) && refs.length ? { referenceImages: [...refs] } : {}),
      ...(chain ? { exactStartFrame: (exactCheck as HTMLInputElement).checked } : {}),
      ...((m === 'video' || chain) && startFrame ? { firstFrameImage: startFrame } : {}),
      ...((m === 'video' || chain) && !startFrame && pendingFirstFrame ? { firstFrameRef: { runId: pendingFirstFrame.runId, file: pendingFirstFrame.file } } : {}),
      ...((m === 'video' || chain) && endFrame ? { endFrameImage: endFrame } : {}),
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
    if (e.type === 'start') { setStatus(i, 'Running…', 'warn', `${e.provider}, attempt ${e.attempt}`); showProgress('Batch running'); }
    else if (e.type === 'retry') setStatus(i, `Retrying in ${(e.waitMs / 1000).toFixed(1)}s`, 'warn', `${e.provider}: ${e.error}`);
    else if (e.type === 'fallback') setStatus(i, 'Switching provider', 'warn', `${e.from}: ${e.error}`);
    else if (e.type === 'done' && e.job.startsWith('video')) { runDone = Math.min(runTotal, runDone + 1); setStatus(i, `Done, ${usdText(e.cost)}`, 'ok', e.provider); showProgress('Batch running'); }
    else if (e.type === 'failed') { runDone = Math.min(runTotal, runDone + 1); setStatus(i, 'Failed', 'bad', e.error); showProgress('Batch running'); }
  });
  window.addEventListener('pagehide', off, { once: true });

  /** Main quote (the provider the chosen strategy picks) plus one line per registered video provider: its price and audio assumption, or why it cannot serve this batch. */
  function showEstimate(r: EstimateResult): void {
    estimateBox.className = `estimate${r.ok ? '' : ' err'}`;
    estimateBox.replaceChildren(...estimateNodes(r, request()));
  }

  estBtn.addEventListener('click', async () => { showEstimate(await api.estimate(request())); });
  runBtn.addEventListener('click', async () => {
    if (submitting || batchActive) return; // duplicate submit guard: one batch at a time
    submitting = true; syncRunBtn(); showProgress('Submitting batch');
    try { await submitBatch(); } finally { submitting = false; syncRunBtn(); void refreshQueue(); }
  });
  const submitBatch = async (): Promise<void> => {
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
        const st = h('span', { class: 'st' }, 'Waiting'); const sub = h('span', { class: 'sub' });
        rows.set(idx, { st, sub }); list.append(h('li', {}, h('span', { class: 'idea', title: idea }, n > 1 ? `${idea}, image ${k + 1} of ${n}` : idea), st, sub));
      }
    });
    runTotal = req.ideas.length * n; runDone = 0; runStartedAt = Date.now(); batchActive = true; syncRunBtn(); showProgress('Batch running'); (cancelBtn as HTMLButtonElement).disabled = false;
    const out = await api.run(req);
    batchActive = false; runDone = runTotal; showProgress('Batch finished'); (cancelBtn as HTMLButtonElement).disabled = true; syncRunBtn();
    void refreshSpend(); void refreshQueue();
    if ('error' in out) { summary.className = 'summary msg err'; summary.textContent = out.error; return; }
    finish(out);
  };
  cancelBtn.addEventListener('click', () => void api.cancel());

  function finish(out: BatchOutcome): void {
    out.items.forEach((it, i) => {
      if (it.ok) {
        const audioNote = it.audioFile ? ` · music: ${it.audioFile}` : it.audioError ? ` · music failed: ${it.audioError}` : it.audioUrl ? ` · music: ${it.audioUrl}` : '';
        setStatus(i, `Done, ${usdText(it.costMicro ?? 0)}`, 'ok', `${it.provider}${it.attempts?.length ? ` · tried ${it.attempts.map((a) => `${a.provider} (error: ${a.error})`).join(', ')}` : ''}${it.file ? ` · saved ${it.file}` : it.downloadError ? ` · download failed after retries: ${it.downloadError}${it.mediaUrl ? ` Clip link kept: ${it.mediaUrl}` : ''}` : it.mediaUrl ? ` · ${it.mediaUrl}` : ''}${audioNote}`);
      } else setStatus(i, 'Failed', 'bad', it.error);
    });
    const ok = out.items.filter((i) => i.ok).length;
    summary.className = 'summary';
    summary.textContent = out.cancelled ? `Cancelled. Spent ${usdText(out.spentMicro)}.` : `${ok} of ${out.items.length} succeeded. Spent ${usdText(out.spentMicro)}.${out.outputDir ? (webMode ? ' See the files in the Library tab.' : ` Saved the record to ${out.outputDir}`) : ''}`;
  }

  const view = h('div', {},
    h('div', { class: 'card' }, h('h2', {}, 'Ideas'), ideas,
      h('div', { class: 'row' }, h('label', { class: 'btn ghost filebtn' }, 'Import from a .txt or .csv file', fileInput), fileNote),
      h('div', { class: 'grid mt12' },
        field('Create', mode), durField, field('Aspect ratio', aspect), field('Resolution', res),
        field('Maximum budget (USD)', budget, 'Hard stop when the cap is reached.'), field('Provider choice', strategy),
        field('Provider', providerSel, 'Pick one specific provider: the batch runs only through that provider, and an error stops it instead of switching. Leave it on automatic to follow the strategy.'),
        countField, refField, frameField, startField, endField),
      cameraField, lockField,
      exactRow, frameNote, endWarn,
      h('div', { class: 'row' }, refNote, h('button', { class: 'btn ghost', onclick: () => { refs = []; refNote.textContent = 'Reference images cleared.'; syncCamera(); } }, 'Clear references')),
      h('label', { class: 'check' }, expand, 'Use AI text to expand each idea into a shot description first'),
      audioRow, audioField,
      h('div', { class: 'row' }, estBtn, runBtn, cancelBtn), estimateBox, spendLine),
    h('div', { class: 'card' }, h('h2', {}, 'Progress'), progressText, progressBar, list, summary),
    h('div', { class: 'card' }, h('h2', {}, 'Queue'), h('div', { class: 'hint' }, 'A new batch waits behind the running one instead of erroring. Spending caps are checked again when the batch starts.'), queueList),
    h('div', { class: 'card' }, h('h2', {}, 'Failed batches'), h('div', { class: 'hint' }, 'Interrupted batches (for example a server restart mid run) and failed batches appear here with the reason. Finished items stay in the Library.'), failedList),
    h('div', { class: 'card' }, h('h2', {}, 'Waiting for approval'), h('div', { class: 'hint' }, 'Webhook batches land here only after being quoted. Nothing has run yet. Approve to queue the batch, discard to drop it.'), pendingList, pendingMsg),
    h('div', { class: 'card' }, h('h2', {}, 'Schedules'), h('div', { class: 'hint' }, 'At the scheduled time, each schedule runs one recipe and creates a quoted batch under "Waiting for approval". It does not run by itself unless "Auto run" is on for that schedule (the $10 per day and $50 per month caps are still checked). Cron times are UTC (the server timezone).'),
      h('div', { class: 'grid mt12' }, field('Schedule name', schedName), field('Recipe', schedRecipe), field('Cron (minute hour day month weekday, UTC)', schedCron, 'e.g. 0 9 * * 1 = 09:00 UTC every Monday.'), schedIdeasField, schedPhotoField),
      h('div', { class: 'row' }, schedCreate), scheduleMsg, scheduleList));
  // Stills have no duration or resolution, and "expand with text" is only about prompts, so it stays available.
  // Chain batches make one still per idea, then one clip: duration/resolution are the video leg's, reference images are the still leg's.
  const syncMode = () => {
    const m = (mode as HTMLSelectElement).value;
    const image = m === 'image';
    const chain = m === 'chain';
    for (const el of [dur, res]) el.closest('.fld')!.toggleAttribute('hidden', image);
    for (const el of [countField]) el.toggleAttribute('hidden', !image);
    const exact = (exactCheck as HTMLInputElement).checked;
    for (const el of [refField, refNote]) el.toggleAttribute('hidden', !(image || m === 'video' || (chain && !exact)));
    exactRow.toggleAttribute('hidden', !chain);
    startField.toggleAttribute('hidden', !(chain && exact) && m !== 'video');
    endField.toggleAttribute('hidden', image);
    endWarn.toggleAttribute('hidden', image);
    frameNote.toggleAttribute('hidden', image);
    // A still has no clip to put music under: the audio option is video/chain only.
    for (const el of [audioRow, audioField]) el.toggleAttribute('hidden', image);
    frameField.toggleAttribute('hidden', image || !pendingFirstFrame || !!startFrame);
    frameName.textContent = pendingFirstFrame ? pendingFirstFrame.file : '';
    cameraField.toggleAttribute('hidden', image);
    lockField.toggleAttribute('hidden', image);
    syncCamera();
    syncProviders();
    syncEndWarn();
  };
  mode.addEventListener('change', syncMode);
  exactCheck.addEventListener('change', syncMode);
  providerSel.addEventListener('change', syncEndWarn);
  syncMode();
  return view;
}

/**
 * Chat batch composer (step 5): a thin front-end over the existing queue. The user types a
 * brief, the LLM drafts ideas + the service quotes them, and only an explicit approval
 * enqueues the draft: the LLM never runs anything by itself. Drafts and the chat log live
 * in this page session only; an approved draft becomes a normal queued job (persisted in
 * queue.json like any batch).
 */
async function chatView(): Promise<HTMLElement> {
  const brief = h('textarea', { value: chatBriefText, placeholder: 'Describe the batch you want, for example:\n10 morning cafe ad clips, close up shots, warm light', 'aria-label': 'Batch brief' });
  const count = h('input', { type: 'number', min: 1, max: 100, value: 5 });
  const mode = h('select', {}, h('option', { value: 'video' }, 'Video'), h('option', { value: 'image' }, 'Image'), h('option', { value: 'chain' }, 'Image to video'));
  const dur = h('input', { type: 'number', min: 1, max: 120, value: 8 });
  const durField = field('Length (seconds)', dur);
  const aspect = h('select', {}, ...['9:16', '16:9', '1:1'].map((a) => h('option', { value: a }, a)));
  const res = h('select', {}, h('option', { value: '720p' }, '720p'), h('option', { value: '1080p' }, '1080p'));
  const resField = field('Resolution', res);
  const budget = h('input', { type: 'number', min: 0, step: 0.5, value: 1 });
  const strategy = h('select', {}, h('option', { value: 'cheapest' }, 'Cheapest first'), h('option', { value: 'priority' }, 'In provider order'));
  const chatProviders = await api.listProviders();
  const providerSel = h('select', {}, h('option', { value: '' }, 'Automatic (by strategy)'));
  /** Same picker as the batch tab: only providers that can serve this draft's kind; the pin travels in draft.request. */
  const syncProviders = () => {
    const m = (mode as HTMLSelectElement).value;
    const kinds = m === 'image' ? ['fal-image', 'fal-nano-banana'] : ['fal-video', 'gemini-omni-video'];
    const prev = (providerSel as HTMLSelectElement).value;
    providerSel.replaceChildren(h('option', { value: '' }, 'Automatic (by strategy)'), ...chatProviders.filter((p) => kinds.includes(p.kind)).map((p) => h('option', { value: p.id }, p.label)));
    (providerSel as HTMLSelectElement).value = [...(providerSel as HTMLSelectElement).options].some((o) => o.value === prev) ? prev : '';
  };
  const expand = h('input', { type: 'checkbox' });
  const msg = h('div', { class: 'msg', 'aria-live': 'polite' });
  const logBox = h('div', {});
  const draftBox = h('div', {});
  const draftBtn = h('button', { class: 'btn' }, 'Draft it');

  const renderLog = (): void => {
    logBox.replaceChildren(...chatLog.map((e) => h('div', { class: 'card' },
      h('div', { class: 'hint' }, `Brief: ${e.brief}`),
      h('div', {}, `${e.count} ideas · ${e.quote}`))));
  };
  renderLog();

  /** The draft card: every idea editable, the combined quote on show, approval enqueues exactly this draft. */
  const renderDraft = (draft: ChatDraft): void => {
    const inputs = draft.ideas.map((idea) => h('textarea', { value: idea, rows: 2, 'aria-label': 'Drafted idea' }) as HTMLTextAreaElement);
    const quote = h('div', { class: 'estimate' }, ...estimateNodes(draft.estimate, draft.request));
    const approve = h('button', { class: 'btn' }, 'Approve and run this batch');
    const redraft = h('button', { class: 'btn ghost' }, 'Discard draft');
    approve.addEventListener('click', async () => {
      const ideas = inputs.map((i) => i.value.trim()).filter(Boolean);
      if (ideas.length === 0) { msg.className = 'msg err'; msg.textContent = 'At least one idea is needed.'; return; }
      (approve as HTMLButtonElement).disabled = true;
      const enq = await api.enqueue({ ...draft.request, ideas });
      (approve as HTMLButtonElement).disabled = false;
      if (!enq.ok) { msg.className = 'msg err'; msg.textContent = enq.error; return; }
      chatDraft = undefined;
      tab = 'batch'; void render(); // the approved batch is now a normal queued job: watch it in the batch tab
    });
    redraft.addEventListener('click', () => { chatDraft = undefined; draftBox.replaceChildren(); (brief as HTMLTextAreaElement).focus(); });
    draftBox.replaceChildren(h('div', { class: 'card' }, h('h2', {}, 'Draft'),
      h('div', { class: 'hint' }, 'The AI only drafts. Nothing has run yet. Edit the ideas, then approve: the batch joins the queue at exactly this quote (spending caps are checked again at approval).'),
      ...inputs.map((inp, i) => field(`Idea ${i + 1}`, inp)),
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
    h('div', { class: 'card' }, h('h2', {}, 'Draft a batch by chat'),
      h('div', { class: 'hint' }, 'Type a brief and the AI drafts the ideas plus a combined quote. The batch runs only after you approve. The AI never runs anything by itself.'),
      brief,
      h('div', { class: 'grid mt12' },
        field('Number of ideas', count, 'From 1 to 100.'), field('Create', mode), durField, field('Aspect ratio', aspect), resField,
        field('Maximum budget (USD)', budget, 'Hard stop when the cap is reached.'), field('Provider choice', strategy), field('Provider', providerSel, 'Pick one specific provider for the drafted batch: it runs only through that provider.')),
      h('label', { class: 'check' }, expand, 'Expand each drafted idea once more before running (off by default: drafted ideas are already full descriptions)'),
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
  const search = h('input', { placeholder: 'Search by idea, prompt or tag…', 'aria-label': 'Search the Library' }) as HTMLInputElement;
  const folderSel = h('select', { 'aria-label': 'Filter by folder' }) as HTMLSelectElement;
  const tagSel = h('select', { 'aria-label': 'Filter by tag' }) as HTMLSelectElement;
  const kindSel = h('select', { 'aria-label': 'Filter by kind' }, h('option', { value: '' }, 'Images and video'), h('option', { value: 'image' }, 'Image'), h('option', { value: 'video' }, 'Video')) as HTMLSelectElement;
  const providerSel = h('select', { 'aria-label': 'Filter by provider' }) as HTMLSelectElement;
  const sourceSel = h('select', { 'aria-label': 'Filter by source' }) as HTMLSelectElement;
  const msg = h('div', { class: 'msg', 'aria-live': 'polite' });
  const list = h('div', {});
  let all: LibraryAsset[] = [];

  const showMsg = (text: string, err = false): void => { msg.className = err ? 'msg err' : 'msg'; msg.textContent = text; };
  /** Copy a share link; falls back to a plain message when the clipboard is unavailable. */
  const copyText = async (text: string): Promise<void> => {
    try { await navigator.clipboard.writeText(text); showMsg('Share link copied.'); }
    catch { showMsg('Could not copy. Select the text and copy it manually.', true); }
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
      list.replaceChildren(h('div', { class: 'hint' }, all.length === 0 ? 'No assets yet. Every finished image and video appears here with its prompt, provider and actual cost.' : 'No assets match the filters.'));
      return;
    }
    list.replaceChildren(...assets.map((a) => {
      const tagInput = h('input', { placeholder: 'Add a tag…', 'aria-label': `Add a tag to ${a.file}` }) as HTMLInputElement;
      const folderInput = h('input', { value: a.folder ?? '', placeholder: 'Folder…', 'aria-label': `Folder for ${a.file}` }) as HTMLInputElement;
      const refresh = async (): Promise<void> => { await refreshLibrary(true); };
      const card = h('div', { class: 'card' },
        h('div', { class: 'hint' }, `${new Date(a.createdAt).toLocaleString('en-US')} · ${a.kind === 'image' ? 'Image' : 'Video'} · ${a.file}`),
        h('div', {}, a.idea),
        ...(a.prompt ? [h('details', {}, h('summary', {}, 'Prompt'), h('div', { class: 'hint' }, a.prompt))] : []),
        h('div', { class: 'hint' }, `${a.provider ?? 'n/a'} · ${a.costMicro !== undefined ? `spent ${usdText(a.costMicro)}` : 'no cost yet'} · source: ${a.source ?? 'n/a'}${a.folder ? ` · folder: ${a.folder}` : ''}`),
        ...(api.mediaUrl ? [mediaPreview(api.mediaUrl(a.runId, a.file))] : []),
        h('div', { class: 'row' }, ...a.tags.map((t) => h('button', { class: 'btn ghost', title: `Remove tag ${t}`, onclick: async () => {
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
          } }, 'Add tag'),
          folderInput,
          h('button', { class: 'btn ghost', onclick: async () => {
            const r = await api.updateLibraryAsset(a.runId, a.file, { folder: folderInput.value.trim() || null });
            if (!r.ok) { showMsg(r.error, true); return; }
            showMsg(''); await refresh();
          } }, 'Save folder')),
        h('div', { class: 'row' },
          // A saved still can start a video batch: the batch tab opens with this image as the first frame and its idea prefilled.
          ...(a.kind === 'image' ? [h('button', { class: 'btn ghost', onclick: () => { pendingFirstFrame = { runId: a.runId, file: a.file, idea: a.idea }; tab = 'batch'; void render(); } }, 'Use as first frame')] : []),
          ...(api.mediaUrl ? [a.shareUrl
            ? h('button', { class: 'btn ghost', onclick: () => void copyText(a.shareUrl!) }, 'Copy link')
            : h('button', { class: 'btn ghost', onclick: async () => {
              const r = await api.shareLibraryAsset(a.runId, a.file);
              if (!r.ok) { showMsg(r.error, true); return; }
              await refresh();
              void copyText(r.shareUrl);
            } }, 'Create share link')] : []),
          ...(demo || webMode ? [] : [h('button', { class: 'btn ghost', onclick: () => void api.openHistory(a.runId) }, 'Open folder')])));
      return card;
    }));
  };
  /** Re-fetch the Library and re-render the list; `force` renders even while the user is editing (after their own save). */
  const refreshLibrary = async (force = false): Promise<void> => {
    if (!force && list.contains(document.activeElement)) return; // do not eat an in-progress tag/folder edit
    try { all = await api.listLibrary(); } catch { return; }
    fillSelect(folderSel, [...new Set(all.map((a) => a.folder).filter((f): f is string => !!f))].sort(), 'All folders');
    fillSelect(tagSel, [...new Set(all.flatMap((a) => a.tags))].sort(), 'All tags');
    fillSelect(providerSel, [...new Set(all.map((a) => a.provider).filter((p): p is string => !!p))].sort(), 'All providers');
    fillSelect(sourceSel, [...new Set(all.map((a) => a.source).filter((s): s is string => !!s))].sort(), 'All sources');
    renderList();
  };
  search.addEventListener('input', renderList);
  for (const el of [folderSel, tagSel, kindSel, providerSel, sourceSel]) el.addEventListener('change', renderList);
  if (libraryTimer) { clearInterval(libraryTimer); libraryTimer = undefined; }
  await refreshLibrary(true);
  libraryTimer = setInterval(() => void refreshLibrary(), 2000);
  window.addEventListener('pagehide', () => { if (libraryTimer) { clearInterval(libraryTimer); libraryTimer = undefined; } }, { once: true });

  return h('div', {},
    h('div', { class: 'card' }, h('h2', {}, 'Library'),
      h('div', { class: 'hint' }, 'Saved images and videos with prompt, provider, actual cost and source (manual batch, recipe or schedule). Tag, file, search and share each asset.'),
      search,
      h('div', { class: 'grid mt12' }, field('Folder', folderSel), field('Tag', tagSel), field('Kind', kindSel), field('Provider', providerSel), field('Source', sourceSel)),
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
    try { await navigator.clipboard.writeText(text); hookMsg.className = 'msg'; hookMsg.textContent = `Copied ${label}.`; }
    catch { hookMsg.className = 'msg err'; hookMsg.textContent = 'Could not copy. Select the text and copy it manually.'; }
  };
  const webhookCard = h('div', { class: 'card' }, h('h2', {}, 'Webhook'),
    h('div', { class: 'hint' }, 'Each recipe has its own webhook address and its own token. A call from n8n (or anyone with the token) creates a quoted batch under "Waiting for approval" in the Batches tab. It never runs by itself. Rotate the token if the old one leaks.'),
    h('table', {}, h('tbody', {}, ...hooks.map((hook) => h('tr', {},
      h('td', {}, `${hook.name} (v${hook.version})`),
      h('td', {}, h('code', {}, hook.webhookUrl)),
      h('td', {}, h('input', { value: hook.token, readonly: true, 'aria-label': `${hook.name} webhook token`, size: 34 })),
      h('td', {}, h('button', { class: 'btn ghost', onclick: () => void copyText(`${webMode ? location.origin : ''}${hook.webhookUrl}`, 'the webhook address') }, 'Copy URL')),
      h('td', {}, h('button', { class: 'btn ghost', onclick: () => void copyText(hook.token, 'token') }, 'Copy token')),
      h('td', {}, h('button', { class: 'btn ghost', onclick: async () => {
        const r = await api.rotateWebhookToken(hook.id);
        if (!r.ok) { hookMsg.className = 'msg err'; hookMsg.textContent = r.error; return; }
        hookMsg.className = 'msg'; hookMsg.textContent = `Rotated the ${hook.name} token. The old token no longer works.`;
        void render();
      } }, 'Rotate token')))))),
    hookMsg);
  const f = {
    kind: h('select', {}, h('option', { value: 'openai-compat-text' }, 'Text (chat completions)'), h('option', { value: 'fal-video' }, 'Video (fal.ai)'), h('option', { value: 'gemini-omni-video' }, 'Video (Gemini Omni)'), h('option', { value: 'fal-image' }, 'Image (fal.ai)'), h('option', { value: 'fal-nano-banana' }, 'Nano Banana image (fal.ai)'), h('option', { value: 'fal-lyria' }, 'Music (Lyria, fal.ai)')),
    pmp: h('input', { type: 'number', min: 0, step: 'any', placeholder: 'USD per megapixel (blank = listed flux/schnell price)' }),
    pimg: h('input', { type: 'number', min: 0, step: 'any', placeholder: 'USD per image (blank = listed Nano Banana price)' }),
    paud: h('input', { type: 'number', min: 0, step: 'any', placeholder: 'USD per track (blank = listed Lyria 3 Pro price, $0.08)' }),
    fixed: h('input', { type: 'number', min: 1, step: 'any', placeholder: 'optional, e.g. 10' }),
    preset: h('select', {}, h('option', { value: '' }, 'Custom (generic request shape)'), ...FAL_PRESETS.map((x) => h('option', { value: x.id }, x.label))),
    usdPerSecond: h('input', { type: 'number', min: 0, step: 'any', placeholder: 'USD per second (blank = listed fal preset price)' }),
    extra: h('textarea', { rows: 3, placeholder: '{"parameter": "value"} (optional)' }),
    id: h('input', { placeholder: 'e.g. nvidia-text' }), label: h('input', { placeholder: 'Display name' }),
    baseUrl: h('input', { placeholder: 'https://…/v1 (fal: blank = default)' }), model: h('input', { placeholder: 'Model name' }),
    key: h('input', { type: 'password', autocomplete: 'off', placeholder: 'Your API key' }),
    rpm: h('input', { type: 'number', min: 1, placeholder: 'e.g. 40' }),
    pin: h('input', { type: 'number', min: 0, step: 'any', placeholder: '0 if free' }), pout: h('input', { type: 'number', min: 0, step: 'any', placeholder: '0 if free' }),
  };
  const num = (el: HTMLInputElement) => (el.value === '' ? undefined : Number(el.value));
  const save = h('button', { class: 'btn' }, 'Save provider');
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
      try { extraInput = JSON.parse(f.extra.value) as Record<string, unknown>; } catch { msg.className = 'msg err'; msg.textContent = 'The extra parameters are not valid JSON.'; return; }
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
    ...(secureKeys ? [] : [h('div', { class: 'note' }, 'This machine has no secure OS key store, so the app will not save API keys.')]),
    h('div', { class: 'card' }, h('h2', {}, 'Added providers'),
      list.length === 0 ? h('div', { class: 'hint' }, 'No providers yet.') :
        h('table', {}, h('tbody', {}, ...list.map((p) => h('tr', {}, h('td', {}, p.label), h('td', {}, p.kind === 'openai-compat-text' ? 'text' : p.kind === 'fal-image' || p.kind === 'fal-nano-banana' ? 'image' : p.kind === 'fal-lyria' ? 'music' : 'video'), h('td', {}, p.model), h('td', {}, p.baseUrl),
          h('td', {}, h('button', { class: 'btn ghost', onclick: async () => { await api.removeProvider(p.id); void render(); } }, 'Delete')))))),
      h('div', { class: 'hint mt10' }, 'The API key is sent once to the main process, encrypted with the OS key store, and never read back into the interface.')),
    webhookCard,
    h('div', { class: 'card' }, h('h2', {}, 'Add a provider'),
      h('div', { class: 'grid' }, field('Kind', f.kind), field('ID', f.id), field('Name', f.label), field('API address', f.baseUrl, 'Must be https.'), field('Model', f.model, 'fal: the model endpoint ID, from the model page.'), field('API key', f.key),
        field('Request limit per minute', f.rpm), field('Input price (USD per 1M tokens)', f.pin), field('Output price (USD per 1M tokens)', f.pout),
        field('Video model preset', f.preset, 'The preset decides parameter names and supported lengths. Choosing one fills a suggestion into the Model field.'), field('Billed seconds per clip', f.fixed, 'Only when the model always makes clips of the same length: the app uses this number for quotes and the budget cap.'), field('Price per image megapixel (USD)', f.pmp, 'fal flux/schnell: $0.003 per megapixel (listed 17/10/2026), so this can stay blank. Other models need a value. A 576×1024 image is about 0.59 megapixels.'), field('Price per Nano Banana image (USD)', f.pimg, 'Nano Banana: $0.0398 per image. Pro: $0.15 per image (listed 4/12/2026), so this can stay blank. Other models need a value. The default model is fal-ai/nano-banana. Enter fal-ai/nano-banana-pro for Pro.'), field('Price per Lyria track (USD)', f.paud, 'Lyria 3 Pro: $0.08 per track (listed 5/12/2026), so this can stay blank. Other models need a value. The default model is fal-ai/lyria3/pro.'), field('Price per video second (USD)', f.usdPerSecond, 'The app uses this number for quotes and the budget cap. With a fal preset it can stay blank to use the listed price: Kling v3 Standard $0.084/s silent, $0.126/s with audio. Wan 2.7 $0.10 at 720p, $0.15 at 1080p. Veo 3.1 Lite 720p $0.05 with audio, $0.03 silent, 1080p $0.08 and $0.05. Veo 3.1 Fast $0.15 and $0.10. Veo 3.1 Standard $0.40 and $0.20. Image to video presets (Kling I2V, Veo I2V) use the same price as the matching text to video preset. Muse Video 2.0 (text, image and reference to video, 4 to 30 seconds, 720p only, audio included) is $0.08 per second standard; fal promo $0.04 per second until midnight PT Jan 1 2027, quotes use the standard rate. Veo has audio by default: leave this field and the extra parameters blank to use the listed price. Set the extra parameter {"generate_audio": false} to turn audio off and the price follows. A different model needs a value entered here.'),
        field('Extra parameters (JSON)', f.extra, 'Model specific parameters, merged into the request. By default the app sends prompt, duration, aspect_ratio and resolution.')),
      h('div', { class: 'row' }, save), msg),
    h('div', { class: 'note' }, list.some((p) => p.kind !== 'openai-compat-text') ? 'A video provider is set up. Parameter names and result shapes differ per model, so run a small test batch first. Gemini Omni takes the aspect ratio (9:16 or 16:9) and resolution from the batch but does not let you pick the clip length: the length field is only for the quote, so set "Billed seconds per clip" to the actual length you see.' : demo ? 'No video provider yet. Demo mode uses a fake provider so you can see the full flow.' : 'No video provider yet, so real batches cannot run. Add a provider of kind "Video (fal.ai)" or "Video (Gemini Omni)".'));
  syncKind();
  return wrap;
}

void render();
