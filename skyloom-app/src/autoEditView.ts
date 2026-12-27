import {
  EDIT_TEMPLATES, EDITOR_CHECKLIST, POINTS_TASKS, buildEditPlan, captionAt, claimTask,
  isUnlocked, nextUnlock, parseAutoEditState, recordExport, unlockTemplate,
  type AutoEditState, type EditPlan, type EditTemplate,
} from './autoEdit.ts';
import type { SkyloomApi } from './shared/api.ts';

/**
 * Auto Edit tab: pick a generated Library clip or upload a recording, choose a
 * template, and Skyloom dresses it like a human editor would (captions, frame,
 * pacing, logo, watermark, HD preset). The export renders in the browser with
 * canvas plus MediaRecorder, so editing costs nothing. Generating new clips
 * still uses the metered providers and caps in the Batches tab. Points from
 * tasks unlock templates; points never buy generation.
 */

const STORE_KEY = 'skyloom.autoEdit.v1';
const today = (): string => new Date().toISOString().slice(0, 10);

// Tiny DOM helper, same contract as main.ts: text goes through textContent only.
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

export async function autoEditView(api: SkyloomApi): Promise<HTMLElement> {
  let state: AutoEditState = parseAutoEditState(localStorage.getItem(STORE_KEY));
  const save = (): void => { try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch { /* private mode: points just do not persist */ } };
  let selected: EditTemplate = EDIT_TEMPLATES[0]!;
  let inviteShared = false;
  let joinedCommunity = false;
  const checklist = EDITOR_CHECKLIST.map(() => false);

  const msg = h('div', { class: 'msg', 'aria-live': 'polite' });
  const showMsg = (text: string, err = false): void => { msg.className = err ? 'msg err' : 'msg ok'; msg.textContent = text; };

  // Editor inputs, kept across re-renders of the points and template cards.
  const hook = h('input', { placeholder: 'e.g. Watch this before you buy', 'aria-label': 'Hook line' }) as HTMLInputElement;
  const captions = h('textarea', { rows: 4, placeholder: 'One caption line per row. They are timed evenly across the clip.', 'aria-label': 'Caption lines' }) as HTMLTextAreaElement;
  captions.style.minHeight = '96px';
  const logoText = h('input', { placeholder: 'Your shop or channel name', 'aria-label': 'Logo text' }) as HTMLInputElement;
  const endCardText = h('input', { placeholder: 'e.g. Order today, link in bio', 'aria-label': 'End card line' }) as HTMLInputElement;
  const showLogo = h('input', { type: 'checkbox', checked: true }) as HTMLInputElement;
  const showWatermark = h('input', { type: 'checkbox', checked: true }) as HTMLInputElement;
  const trimStart = h('input', { type: 'number', min: 0, step: 0.5, value: 0 }) as HTMLInputElement;
  const trimEnd = h('input', { type: 'number', min: 0, step: 0.5, placeholder: 'End' }) as HTMLInputElement;
  const aspect = h('select', {}, ...['9:16', '16:9', '1:1'].map((a) => h('option', { value: a }, a))) as HTMLSelectElement;
  const preset = h('select', {}, h('option', { value: '720p' }, '720p'), h('option', { value: '1080p' }, '1080p HD')) as HTMLSelectElement;
  const video = h('video', { controls: true, preload: 'metadata', class: 'ae-video' }) as HTMLVideoElement;
  const overlay = h('div', { class: 'ae-overlay' });
  const stage = h('div', { class: 'ae-stage' }, video, overlay);
  const sourceSel = h('select', { 'aria-label': 'Clip source' }) as HTMLSelectElement;
  const upload = h('input', { type: 'file', accept: 'video/*', hidden: true }) as HTMLInputElement;
  const exportBtn = h('button', { class: 'btn' }, 'Export edited clip') as HTMLButtonElement;
  const exportNote = h('div', { class: 'hint', 'aria-live': 'polite' }, 'Pick a clip to start. Editing runs in your browser and costs nothing. Generating new clips still uses your provider budget and caps.');
  const downloadBox = h('div', { class: 'row' });

  // Library clips the user already generated, plus an upload option.
  let libraryVideos: Array<{ label: string; url: string }> = [];
  try {
    const assets = await api.listLibrary({ kind: 'video' });
    if (api.mediaUrl) libraryVideos = assets.map((a) => ({ label: `${a.idea} (${a.file})`, url: api.mediaUrl!(a.runId, a.file) }));
  } catch { /* Library unavailable (demo): upload still works */ }
  sourceSel.replaceChildren(
    h('option', { value: '' }, libraryVideos.length ? 'Choose a Library clip' : 'No Library clips yet, upload one below'),
    ...libraryVideos.map((v, i) => h('option', { value: String(i) }, v.label)));
  sourceSel.addEventListener('change', () => {
    const v = libraryVideos[Number(sourceSel.value)];
    if (v) { video.src = v.url; exportNote.textContent = 'Library clip loaded. Pick a template and export.'; }
  });
  upload.addEventListener('change', () => {
    const f = upload.files?.[0];
    if (!f) return;
    video.src = URL.createObjectURL(f);
    exportNote.textContent = `Uploaded ${f.name}. Pick a template and export.`;
  });

  const currentPlan = (): EditPlan => buildEditPlan(selected, video.duration || 8, {
    captionLines: captions.value.split('\n'),
    hook: hook.value, logoText: logoText.value, showLogo: showLogo.checked,
    showWatermark: showWatermark.checked, endCardText: endCardText.value,
    trimStartSec: Number(trimStart.value) || 0,
    ...(trimEnd.value ? { trimEndSec: Number(trimEnd.value) } : {}),
    exportPreset: preset.value as '720p' | '1080p',
    aspect: aspect.value as '9:16' | '16:9' | '1:1',
  });

  /** Paint the template frame, hook, caption, logo and watermark over the preview. */
  const paintOverlay = (): void => {
    const plan = currentPlan();
    const t = selected;
    stage.style.border = t.frame.style === 'none' ? '1px solid var(--line)' : `${Math.max(3, t.frame.widthPx / 2)}px ${t.frame.style === 'double' ? 'double' : 'solid'} ${t.frame.color}`;
    stage.style.aspectRatio = aspect.value.replace(':', ' / ');
    const outSec = Math.max(0, (video.currentTime - plan.trimStartSec) / plan.playbackRate);
    const cue = captionAt(plan, outSec) ?? plan.cues[0];
    const kids: Node[] = [];
    if (plan.logoText) kids.push(h('span', { class: 'ae-logo' }, plan.logoText));
    if (plan.hook && outSec < 2.5) kids.push(h('span', { class: 'ae-hook' }, plan.hook));
    if (cue) {
      const cap = h('span', { class: `ae-caption ae-cap-${t.caption.position}` }, cue.text);
      cap.style.background = t.caption.bg;
      cap.style.color = t.caption.fg;
      cap.style.fontSize = `${1.05 * t.caption.scale}rem`;
      if (t.caption.serif) cap.style.fontFamily = 'Georgia, "Times New Roman", serif';
      kids.push(cap);
    }
    if (plan.watermark) kids.push(h('span', { class: 'ae-watermark' }, 'Skyloom'));
    overlay.replaceChildren(...kids);
    showWatermark.disabled = !t.watermarkOff;
    if (!t.watermarkOff) showWatermark.checked = true;
    showLogo.disabled = !t.logo;
    (preset.options[1] as HTMLOptionElement).disabled = t.maxExport === '720p';
    if (t.maxExport === '720p') preset.value = '720p';
  };
  video.addEventListener('timeupdate', paintOverlay);
  video.addEventListener('loadedmetadata', paintOverlay);
  for (const el of [hook, captions, logoText, endCardText, showLogo, showWatermark, trimStart, trimEnd, aspect, preset]) {
    el.addEventListener('input', paintOverlay);
    el.addEventListener('change', paintOverlay);
  }

  /** Render the edit for real: draw each frame to a canvas and record it. */
  const exportClip = async (): Promise<void> => {
    if (!video.src) { showMsg('Pick a Library clip or upload a recording first.', true); return; }
    if (typeof MediaRecorder === 'undefined' || !HTMLCanvasElement.prototype.captureStream) {
      showMsg('This browser cannot record video. Try Chrome or Edge for export.', true);
      return;
    }
    const plan = currentPlan();
    const t = selected;
    const canvas = document.createElement('canvas');
    canvas.width = plan.width;
    canvas.height = plan.height;
    const g = canvas.getContext('2d')!;
    const mime = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4'].find((m) => MediaRecorder.isTypeSupported(m)) ?? '';
    const chunks: Blob[] = [];
    const stream = canvas.captureStream(30);
    // Carry the clip audio into the export when the browser exposes it (Chrome does).
    try {
      const capture = (video as HTMLVideoElement & { captureStream?: () => MediaStream }).captureStream;
      capture?.call(video).getAudioTracks().forEach((track) => stream.addTrack(track));
    } catch { /* no audio track available: export stays silent, noted in the UI copy */ }
    const recorder = new MediaRecorder(stream, { ...(mime ? { mimeType: mime } : {}), videoBitsPerSecond: plan.exportPreset === '1080p' ? 10_000_000 : 5_000_000 });
    recorder.addEventListener('dataavailable', (e) => { if (e.data.size) chunks.push(e.data); });
    const done = new Promise<void>((resolve) => recorder.addEventListener('stop', () => resolve(), { once: true }));

    const draw = (): void => {
      const W = plan.width;
      const H = plan.height;
      g.fillStyle = '#060914';
      g.fillRect(0, 0, W, H);
      // Cover-fit the clip into the export frame, like an editor reframing it.
      const vw = video.videoWidth || W;
      const vh = video.videoHeight || H;
      const scale = Math.max(W / vw, H / vh);
      g.drawImage(video, (W - vw * scale) / 2, (H - vh * scale) / 2, vw * scale, vh * scale);
      if (t.frame.style !== 'none') {
        g.strokeStyle = t.frame.color;
        g.lineWidth = t.frame.widthPx * (W / 720);
        g.strokeRect(g.lineWidth / 2, g.lineWidth / 2, W - g.lineWidth, H - g.lineWidth);
        if (t.frame.style === 'double') g.strokeRect(g.lineWidth * 1.6, g.lineWidth * 1.6, W - g.lineWidth * 3.2, H - g.lineWidth * 3.2);
      }
      const outSec = Math.max(0, (video.currentTime - plan.trimStartSec) / plan.playbackRate);
      const center = (text: string, y: number, size: number, bg: string, fg: string, serif = false): void => {
        g.font = `${serif ? '' : '700 '}${size}px ${serif ? 'Georgia, serif' : 'system-ui, sans-serif'}`;
        const w = Math.min(W * 0.9, g.measureText(text).width + size * 1.2);
        g.fillStyle = bg;
        g.beginPath();
        g.roundRect((W - w) / 2, y - size * 0.85, w, size * 1.7, size * 0.45);
        g.fill();
        g.fillStyle = fg;
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText(text, W / 2, y, W * 0.86);
      };
      const base = Math.round(W * 0.045);
      if (plan.hook && outSec < 2.5) center(plan.hook, H * 0.12, Math.round(base * 1.3), '#4630c8', '#ffffff');
      const cue = captionAt(plan, outSec);
      if (cue) {
        const y = t.caption.position === 'top' ? H * 0.16 : t.caption.position === 'center' ? H * 0.5 : H * 0.88;
        center(cue.text, y, Math.round(base * t.caption.scale), t.caption.bg, t.caption.fg, t.caption.serif);
      }
      if (plan.logoText) {
        g.font = `700 ${Math.round(base * 0.9)}px Georgia, serif`;
        g.textAlign = 'left';
        g.textBaseline = 'top';
        g.fillStyle = 'rgba(20,17,43,0.55)';
        g.fillRect(W * 0.04, H * 0.03, g.measureText(plan.logoText).width + base, base * 1.5);
        g.fillStyle = '#8be9ff';
        g.fillText(plan.logoText, W * 0.04 + base * 0.5, H * 0.03 + base * 0.25);
      }
      if (plan.watermark) {
        g.font = `600 ${Math.round(base * 0.8)}px system-ui, sans-serif`;
        g.textAlign = 'right';
        g.textBaseline = 'bottom';
        g.fillStyle = 'rgba(255,255,255,0.85)';
        g.fillText('Skyloom', W * 0.96, H * 0.97);
      }
      if (plan.endCardText && outSec > plan.outputDurationSec - 1) {
        g.fillStyle = 'rgba(20,17,43,0.88)';
        g.fillRect(0, 0, W, H);
        center(plan.endCardText, H * 0.5, Math.round(base * 1.4), '#4630c8', '#ffffff');
      }
    };

    exportBtn.disabled = true;
    downloadBox.replaceChildren();
    video.pause();
    video.playbackRate = plan.playbackRate;
    video.currentTime = plan.trimStartSec;
    await new Promise<void>((resolve) => video.addEventListener('seeked', () => resolve(), { once: true }));
    recorder.start(250);
    await video.play();
    await new Promise<void>((resolve) => {
      const tick = (): void => {
        draw();
        const pct = Math.min(100, Math.round(((video.currentTime - plan.trimStartSec) / Math.max(0.1, plan.trimEndSec - plan.trimStartSec)) * 100));
        exportNote.textContent = `Editing with ${t.name}: ${pct}% of ${plan.outputDurationSec.toFixed(1)}s at ${plan.exportPreset}.`;
        if (video.currentTime >= plan.trimEndSec || video.ended) { resolve(); return; }
        requestAnimationFrame(tick);
      };
      tick();
    });
    video.pause();
    recorder.stop();
    await done;
    exportBtn.disabled = false;
    const blob = new Blob(chunks, { type: mime || 'video/webm' });
    const ext = mime.includes('mp4') ? 'mp4' : 'webm';
    const link = h('a', { class: 'btn', href: URL.createObjectURL(blob), download: `skyloom-${t.id}.${ext}` }, `Download edited clip (${(blob.size / 1e6).toFixed(1)} MB, ${plan.exportPreset})`);
    downloadBox.replaceChildren(link);
    state = recordExport(state, today());
    save();
    exportNote.textContent = `Done. ${t.name} edit exported at ${plan.width} by ${plan.height}. Claim the daily task below for points.`;
    renderPoints();
  };
  exportBtn.addEventListener('click', () => void exportClip());

  // Points, tasks and template cards re-render together after any change.
  const pointsBox = h('div', {});
  const templatesBox = h('div', { class: 'ae-templates' });

  function renderPoints(): void {
    const next = nextUnlock(state);
    const ctx = {
      exportedToday: state.lastExportDate === today(),
      inviteShared,
      checklistDone: checklist.every(Boolean),
      joinedCommunity,
    };
    pointsBox.replaceChildren(
      h('div', { class: 'row ae-points-head' },
        h('span', { class: 'ae-points' }, `${state.points} points`),
        h('span', { class: 'hint' }, next
          ? next.needed === 0
            ? `You can unlock ${next.template.name} now (${next.template.costPoints} points).`
            : `${next.needed} more points unlock ${next.template.name} (${next.template.costPoints} points).`
          : 'Every template is unlocked. Nice work.'),
        h('span', { class: 'hint' }, `${state.exports} clips exported`)),
      ...(next ? [h('div', { class: 'ae-progress' }, h('div', { class: 'ae-progress-fill' }))] : []),
      h('ul', { class: 'items' }, ...POINTS_TASKS.map((task) => {
        const claimed = state.claims[task.id] && (task.repeat === 'once' || state.claims[task.id] === today());
        const extras: Node[] = [];
        if (task.id === 'invite-friend') {
          extras.push(h('button', { class: 'btn ghost', onclick: async () => {
            const link = `${location.origin}${location.pathname}?invite=skyloom`;
            try { await navigator.clipboard.writeText(`Make short videos with me on Skyloom: ${link}`); showMsg('Invite link copied. Share it, then claim.'); }
            catch { showMsg(`Copy this invite link: ${link}`); }
            inviteShared = true;
            renderPoints();
          } }, 'Copy invite link'));
        }
        if (task.id === 'answer-checklist') {
          extras.push(...EDITOR_CHECKLIST.map((q, i) => h('label', { class: 'check' },
            h('input', { type: 'checkbox', checked: checklist[i], onchange: (e: Event) => { checklist[i] = (e.target as HTMLInputElement).checked; renderPoints(); } }), q)));
        }
        if (task.id === 'join-community') {
          extras.push(h('label', { class: 'check' },
            h('input', { type: 'checkbox', checked: joinedCommunity, onchange: (e: Event) => { joinedCommunity = (e.target as HTMLInputElement).checked; renderPoints(); } }),
            'I joined a creator community'));
        }
        return h('li', {},
          h('span', { class: 'idea' }, `${task.name} · +${task.points} points${task.repeat === 'daily' ? ' · daily' : ''}`),
          h('button', {
            class: 'btn ghost', disabled: !!claimed,
            onclick: () => {
              const r = claimTask(state, task.id, today(), ctx);
              if (!r.ok) { showMsg(r.error, true); return; }
              state = r.state;
              save();
              showMsg(`Plus ${r.points} points. Balance: ${state.points}.`);
              renderPoints();
              renderTemplates();
            },
          }, claimed ? 'Claimed' : 'Claim'),
          h('span', { class: 'sub' }, task.detail),
          ...extras.map((n) => h('span', { class: 'sub' }, n)));
      })));
    const fill = pointsBox.querySelector('.ae-progress-fill') as HTMLElement | null;
    if (fill && next) fill.style.width = `${next.pct}%`;
  }

  function renderTemplates(): void {
    templatesBox.replaceChildren(...EDIT_TEMPLATES.map((t) => {
      const unlocked = isUnlocked(state, t);
      const chips = [
        `Captions ${t.caption.position}`,
        t.frame.style === 'none' ? 'No frame' : `${t.frame.style} frame`,
        `Pacing ${t.pacing}x`,
        t.logo ? 'Logo slot' : 'No logo',
        t.watermarkOff ? 'No watermark option' : 'Watermark on',
        t.maxExport === '1080p' ? 'HD 1080p' : '720p',
        ...(t.endCard ? ['End card'] : []),
      ];
      return h('div', { class: `ae-template${selected.id === t.id ? ' selected' : ''}${unlocked ? '' : ' locked'}` },
        h('div', { class: 'ae-template-name' }, t.name, h('span', { class: 'badge' }, t.costPoints === 0 ? 'Free' : unlocked ? 'Unlocked' : `${t.costPoints} points`)),
        h('div', { class: 'hint' }, t.tagline),
        h('div', { class: 'row ae-chips' }, ...chips.map((c) => h('span', { class: 'ae-chip' }, c))),
        unlocked
          ? h('button', { class: selected.id === t.id ? 'btn' : 'btn ghost', onclick: () => { selected = t; renderTemplates(); paintOverlay(); } }, selected.id === t.id ? 'Selected' : 'Use template')
          : h('button', {
              class: 'btn ghost', disabled: state.points < t.costPoints,
              onclick: () => {
                const r = unlockTemplate(state, t.id);
                if (!r.ok) { showMsg(r.error, true); return; }
                state = r.state;
                save();
                selected = t;
                showMsg(`${t.name} unlocked. Balance: ${state.points} points.`);
                renderPoints();
                renderTemplates();
                paintOverlay();
              },
            }, state.points < t.costPoints ? `Needs ${t.costPoints - state.points} more points` : `Unlock for ${t.costPoints} points`));
    }));
  }

  renderPoints();
  renderTemplates();
  paintOverlay();

  return h('div', {},
    h('div', { class: 'card' }, h('h2', {}, 'Auto Edit'),
      h('div', { class: 'hint' }, 'Just record or generate a clip, pick a template, and Skyloom edits it like a human editor: captions, frame, pacing, logo and export preset. No fake free generation here. New clips still come from the Batches tab at provider prices under your caps.'),
      msg, pointsBox),
    h('div', { class: 'card' }, h('h2', {}, 'Templates'),
      h('div', { class: 'hint' }, 'Free templates keep a small Skyloom watermark and export at 720p. Points from tasks unlock HD export, logo slots, end cards and the no watermark option.'),
      templatesBox),
    h('div', { class: 'card' }, h('h2', {}, 'Edit your clip'),
      h('div', { class: 'grid mt12' },
        field('Library clip', sourceSel, 'Clips you generated in Batches.'),
        field('Or upload a recording', h('label', { class: 'btn ghost filebtn' }, 'Choose a video file', upload), 'Your own recording works too. It never leaves this browser.')),
      stage,
      h('div', { class: 'grid mt12' },
        field('Hook line (first 2 seconds)', hook),
        field('Logo text', logoText, 'Templates with a logo slot only.'),
        field('End card line', endCardText, 'Pro Brand template only.'),
        field('Trim start (seconds)', trimStart),
        field('Trim end (seconds)', trimEnd, 'Blank means the end of the clip.'),
        field('Aspect ratio', aspect),
        field('Export preset', preset, 'HD 1080p needs a template that allows it.')),
      field('Captions', captions, 'One line per row, timed evenly. Short lines read best on a phone.'),
      h('label', { class: 'check' }, showLogo, 'Show my logo'),
      h('label', { class: 'check' }, showWatermark, 'Show the Skyloom watermark'),
      h('div', { class: 'row' }, exportBtn),
      exportNote, downloadBox));
}
