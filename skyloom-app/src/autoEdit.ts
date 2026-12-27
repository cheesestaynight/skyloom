/**
 * Auto Edit (original Skyloom take on the "just record, the app edits" idea):
 * templates that dress a generated or uploaded clip like a human editor would
 * (caption style, frame, pacing, logo, watermark, HD export preset), plus a
 * points and tasks system that unlocks templates. Editing itself runs in the
 * browser and costs nothing; generating new clips still goes through the
 * normal metered providers and spending caps. Points never buy generation.
 *
 * This module is pure logic (catalog, points state, edit plan) so it can be
 * unit tested without a DOM. The tab UI lives in main.ts.
 */

export type ExportPreset = '720p' | '1080p';

export interface EditTemplate {
  id: string;
  name: string;
  tagline: string;
  /** Points needed to unlock. 0 means free for everyone. */
  costPoints: number;
  caption: { position: 'top' | 'center' | 'bottom'; bg: string; fg: string; scale: number; uppercase: boolean; serif: boolean };
  frame: { style: 'none' | 'line' | 'double' | 'gradient'; color: string; widthPx: number };
  /** Playback speed the edit applies. 1 is the clip as recorded. */
  pacing: number;
  /** Template has a logo slot (user text, top left). */
  logo: boolean;
  /** User may turn the Skyloom watermark off. Free templates keep it on. */
  watermarkOff: boolean;
  /** Highest export preset this template allows. */
  maxExport: ExportPreset;
  /** Template shows an end card with the user's line in the last second. */
  endCard: boolean;
}

/** Skyloom identity: sky cyan and loom purple. */
export const EDIT_TEMPLATES: EditTemplate[] = [
  {
    id: 'clean-cut', name: 'Clean Cut', tagline: 'Quiet captions, no frame. Looks hand edited, not generated.',
    costPoints: 0,
    caption: { position: 'bottom', bg: 'rgba(20,17,43,0.82)', fg: '#ffffff', scale: 1, uppercase: false, serif: false },
    frame: { style: 'none', color: '#6a58f0', widthPx: 0 },
    pacing: 1, logo: false, watermarkOff: false, maxExport: '720p', endCard: false,
  },
  {
    id: 'bold-hook', name: 'Bold Hook', tagline: 'Big hook line up top, sky frame, captions that pop.',
    costPoints: 0,
    caption: { position: 'center', bg: '#4630c8', fg: '#ffffff', scale: 1.25, uppercase: true, serif: false },
    frame: { style: 'line', color: '#8be9ff', widthPx: 10 },
    pacing: 1.05, logo: false, watermarkOff: false, maxExport: '720p', endCard: false,
  },
  {
    id: 'fast-social', name: 'Fast Social', tagline: 'Snappier pacing and HD export for short form feeds.',
    costPoints: 40,
    caption: { position: 'bottom', bg: '#8be9ff', fg: '#14112b', scale: 1.15, uppercase: true, serif: false },
    frame: { style: 'gradient', color: '#6a58f0', widthPx: 12 },
    pacing: 1.15, logo: false, watermarkOff: false, maxExport: '1080p', endCard: false,
  },
  {
    id: 'studio-frame', name: 'Studio Frame', tagline: 'Purple frame, your logo, no watermark, HD export.',
    costPoints: 60,
    caption: { position: 'bottom', bg: 'rgba(70,48,200,0.88)', fg: '#ffffff', scale: 1, uppercase: false, serif: false },
    frame: { style: 'line', color: '#6a58f0', widthPx: 14 },
    pacing: 0.98, logo: true, watermarkOff: true, maxExport: '1080p', endCard: false,
  },
  {
    id: 'calm-story', name: 'Calm Story', tagline: 'Slower pacing, serif captions, thin frame. For stories, not ads.',
    costPoints: 80,
    caption: { position: 'bottom', bg: 'rgba(244,243,251,0.92)', fg: '#14112b', scale: 1.05, uppercase: false, serif: true },
    frame: { style: 'line', color: '#8be9ff', widthPx: 4 },
    pacing: 0.9, logo: true, watermarkOff: true, maxExport: '1080p', endCard: false,
  },
  {
    id: 'pro-brand', name: 'Pro Brand', tagline: 'Double frame, logo, end card for your offer, no watermark, HD.',
    costPoints: 120,
    caption: { position: 'bottom', bg: '#14112b', fg: '#8be9ff', scale: 1.1, uppercase: false, serif: false },
    frame: { style: 'double', color: '#6a58f0', widthPx: 16 },
    pacing: 1, logo: true, watermarkOff: true, maxExport: '1080p', endCard: true,
  },
];

export interface PointsTask {
  id: string;
  name: string;
  detail: string;
  points: number;
  /** 'daily' tasks can be claimed once per day, 'once' tasks only ever once. */
  repeat: 'daily' | 'once';
}

export const POINTS_TASKS: PointsTask[] = [
  { id: 'daily-create', name: 'Create a video today', detail: 'Export one Auto Edit clip, then claim. Once a day.', points: 20, repeat: 'daily' },
  { id: 'invite-friend', name: 'Invite a friend', detail: 'Copy your invite link and share it with a creator friend.', points: 30, repeat: 'once' },
  { id: 'answer-checklist', name: 'Answer the editor checklist', detail: 'Check your clip like a human editor would. Once a day.', points: 25, repeat: 'daily' },
  { id: 'join-community', name: 'Join a creator community', detail: 'Join a group where creators share clips, then tick the box.', points: 15, repeat: 'once' },
];

/** The three editor checklist questions behind the answer-checklist task. */
export const EDITOR_CHECKLIST = [
  'Does the hook land in the first 2 seconds?',
  'Can every caption be read on a phone screen?',
  'Is the logo or watermark clear of the subject?',
];

export interface AutoEditState {
  points: number;
  unlocked: string[];
  /** taskId to the ISO date (YYYY-MM-DD) it was last claimed. */
  claims: Record<string, string>;
  exports: number;
  lastExportDate?: string;
}

export const defaultAutoEditState = (): AutoEditState => ({ points: 0, unlocked: [], claims: {}, exports: 0 });

/** Parse persisted state defensively: anything malformed falls back to defaults. */
export function parseAutoEditState(raw: string | null): AutoEditState {
  if (!raw) return defaultAutoEditState();
  try {
    const v = JSON.parse(raw) as Partial<AutoEditState>;
    return {
      points: typeof v.points === 'number' && v.points >= 0 ? Math.floor(v.points) : 0,
      unlocked: Array.isArray(v.unlocked) ? v.unlocked.filter((x): x is string => typeof x === 'string') : [],
      claims: v.claims && typeof v.claims === 'object' ? Object.fromEntries(Object.entries(v.claims).filter(([, d]) => typeof d === 'string')) : {},
      exports: typeof v.exports === 'number' && v.exports >= 0 ? Math.floor(v.exports) : 0,
      ...(typeof v.lastExportDate === 'string' ? { lastExportDate: v.lastExportDate } : {}),
    };
  } catch { return defaultAutoEditState(); }
}

export const templateById = (id: string): EditTemplate | undefined => EDIT_TEMPLATES.find((t) => t.id === id);
export const isUnlocked = (state: AutoEditState, t: EditTemplate): boolean => t.costPoints === 0 || state.unlocked.includes(t.id);

/** Spend points to unlock a template for good. Returns a new state, or an error string. */
export function unlockTemplate(state: AutoEditState, templateId: string): { ok: true; state: AutoEditState } | { ok: false; error: string } {
  const t = templateById(templateId);
  if (!t) return { ok: false, error: 'That template does not exist.' };
  if (isUnlocked(state, t)) return { ok: false, error: `${t.name} is already unlocked.` };
  if (state.points < t.costPoints) return { ok: false, error: `You need ${t.costPoints - state.points} more points to unlock ${t.name}.` };
  return { ok: true, state: { ...state, points: state.points - t.costPoints, unlocked: [...state.unlocked, t.id] } };
}

/** What the user has actually done, checked before a task can be claimed. */
export interface TaskContext {
  exportedToday: boolean;
  inviteShared: boolean;
  checklistDone: boolean;
  joinedCommunity: boolean;
}

const taskGate = (taskId: string, ctx: TaskContext): string | undefined => {
  switch (taskId) {
    case 'daily-create': return ctx.exportedToday ? undefined : 'Export an Auto Edit clip first, then claim.';
    case 'invite-friend': return ctx.inviteShared ? undefined : 'Copy your invite link first, then claim.';
    case 'answer-checklist': return ctx.checklistDone ? undefined : 'Tick all three checklist answers first.';
    case 'join-community': return ctx.joinedCommunity ? undefined : 'Tick the box once you have joined a community.';
    default: return 'That task does not exist.';
  }
};

/** Claim a task's points for `today` (YYYY-MM-DD). Daily tasks reset each day. */
export function claimTask(state: AutoEditState, taskId: string, today: string, ctx: TaskContext): { ok: true; state: AutoEditState; points: number } | { ok: false; error: string } {
  const task = POINTS_TASKS.find((t) => t.id === taskId);
  if (!task) return { ok: false, error: 'That task does not exist.' };
  const last = state.claims[taskId];
  if (last && (task.repeat === 'once' || last === today)) {
    return { ok: false, error: task.repeat === 'once' ? 'Already claimed.' : 'Already claimed today. Come back tomorrow.' };
  }
  const gate = taskGate(taskId, ctx);
  if (gate) return { ok: false, error: gate };
  return { ok: true, points: task.points, state: { ...state, points: state.points + task.points, claims: { ...state.claims, [taskId]: today } } };
}

/** Record a finished export (feeds the daily-create task). */
export function recordExport(state: AutoEditState, today: string): AutoEditState {
  return { ...state, exports: state.exports + 1, lastExportDate: today };
}

/** Progress toward the cheapest still-locked template, for the points header. */
export function nextUnlock(state: AutoEditState): { template: EditTemplate; needed: number; pct: number } | undefined {
  const locked = EDIT_TEMPLATES.filter((t) => !isUnlocked(state, t)).sort((a, b) => a.costPoints - b.costPoints);
  const t = locked[0];
  if (!t) return undefined;
  return { template: t, needed: Math.max(0, t.costPoints - state.points), pct: Math.min(100, Math.round((state.points / t.costPoints) * 100)) };
}

export interface EditOptions {
  captionLines: string[];
  hook?: string;
  logoText?: string;
  showLogo: boolean;
  showWatermark: boolean;
  endCardText?: string;
  trimStartSec: number;
  trimEndSec?: number;
  exportPreset: ExportPreset;
  aspect: '9:16' | '16:9' | '1:1';
}

export interface CaptionCue { text: string; startSec: number; endSec: number }

export interface EditPlan {
  templateId: string;
  playbackRate: number;
  trimStartSec: number;
  trimEndSec: number;
  /** Length of the exported clip after pacing. */
  outputDurationSec: number;
  /** Caption cues on the output timeline, evenly spread like a first editor pass. */
  cues: CaptionCue[];
  hook?: string;
  logoText?: string;
  watermark: boolean;
  endCardText?: string;
  exportPreset: ExportPreset;
  width: number;
  height: number;
}

/** Export dimensions for a preset and aspect. 1080p means the long side is 1920. */
export function exportDims(preset: ExportPreset, aspect: EditOptions['aspect']): { width: number; height: number } {
  const long = preset === '1080p' ? 1920 : 1280;
  const short = preset === '1080p' ? 1080 : 720;
  if (aspect === '16:9') return { width: long, height: short };
  if (aspect === '9:16') return { width: short, height: long };
  return { width: short, height: short };
}

/**
 * Turn a template plus user choices into a concrete edit plan. Template rules
 * win over toggles: a free template keeps the watermark on and caps the export
 * at 720p, and a logo only appears on templates with a logo slot.
 */
export function buildEditPlan(template: EditTemplate, durationSec: number, opts: EditOptions): EditPlan {
  const dur = Math.max(0.1, durationSec || 0.1);
  const trimStart = Math.min(Math.max(0, opts.trimStartSec || 0), Math.max(0, dur - 0.1));
  const trimEnd = Math.min(Math.max(trimStart + 0.1, opts.trimEndSec ?? dur), dur);
  const span = trimEnd - trimStart;
  const outputDurationSec = span / template.pacing;
  const lines = opts.captionLines.map((s) => s.trim()).filter(Boolean);
  const cues: CaptionCue[] = lines.map((text, i) => ({
    text: template.caption.uppercase ? text.toUpperCase() : text,
    startSec: (outputDurationSec * i) / lines.length,
    endSec: (outputDurationSec * (i + 1)) / lines.length,
  }));
  const preset: ExportPreset = template.maxExport === '720p' ? '720p' : opts.exportPreset;
  const { width, height } = exportDims(preset, opts.aspect);
  return {
    templateId: template.id,
    playbackRate: template.pacing,
    trimStartSec: trimStart,
    trimEndSec: trimEnd,
    outputDurationSec,
    cues,
    ...(opts.hook?.trim() ? { hook: opts.hook.trim() } : {}),
    ...(template.logo && opts.showLogo && opts.logoText?.trim() ? { logoText: opts.logoText.trim() } : {}),
    watermark: template.watermarkOff ? opts.showWatermark : true,
    ...(template.endCard && opts.endCardText?.trim() ? { endCardText: opts.endCardText.trim() } : {}),
    exportPreset: preset,
    width,
    height,
  };
}

/** The caption cue on screen at an output-timeline second, if any. */
export const captionAt = (plan: EditPlan, outputSec: number): CaptionCue | undefined =>
  plan.cues.find((c) => outputSec >= c.startSec && outputSec < c.endSec);
