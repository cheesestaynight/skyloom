import { describe, expect, it } from 'vitest';
import {
  EDIT_TEMPLATES, buildEditPlan, captionAt, claimTask, defaultAutoEditState, exportDims,
  isUnlocked, nextUnlock, parseAutoEditState, recordExport, templateById, unlockTemplate,
  type TaskContext,
} from '../src/autoEdit.ts';

const ctx = (over: Partial<TaskContext> = {}): TaskContext => ({ exportedToday: false, inviteShared: false, checklistDone: false, joinedCommunity: false, ...over });
const opts = (over = {}) => ({
  captionLines: ['First line', 'Second line'], showLogo: true, logoText: 'My Shop',
  showWatermark: false, trimStartSec: 0, exportPreset: '1080p' as const, aspect: '9:16' as const, ...over,
});

describe('templates', () => {
  it('has free templates and points-locked templates, all Skyloom styled', () => {
    expect(EDIT_TEMPLATES.filter((t) => t.costPoints === 0).length).toBeGreaterThanOrEqual(2);
    expect(EDIT_TEMPLATES.filter((t) => t.costPoints > 0).length).toBeGreaterThanOrEqual(3);
    for (const t of EDIT_TEMPLATES) expect(t.name + t.tagline).not.toMatch(/[–—]/);
  });
  it('free templates keep the watermark and cap export at 720p', () => {
    for (const t of EDIT_TEMPLATES.filter((x) => x.costPoints === 0)) {
      expect(t.watermarkOff).toBe(false);
      expect(t.maxExport).toBe('720p');
    }
  });
});

describe('points and unlocks', () => {
  it('unlock spends points once and refuses when short', () => {
    const s = { ...defaultAutoEditState(), points: 50 };
    const short = unlockTemplate(s, 'studio-frame');
    expect(short.ok).toBe(false);
    const ok = unlockTemplate(s, 'fast-social');
    expect(ok.ok && ok.state.points).toBe(10);
    if (ok.ok) {
      expect(isUnlocked(ok.state, templateById('fast-social')!)).toBe(true);
      expect(unlockTemplate(ok.state, 'fast-social').ok).toBe(false);
    }
  });
  it('nextUnlock points at the cheapest locked template', () => {
    const n = nextUnlock({ ...defaultAutoEditState(), points: 20 });
    expect(n?.template.id).toBe('fast-social');
    expect(n?.needed).toBe(20);
    expect(n?.pct).toBe(50);
  });
  it('parseAutoEditState survives junk', () => {
    expect(parseAutoEditState('not json').points).toBe(0);
    expect(parseAutoEditState('{"points":-5,"unlocked":[1,"x"]}')).toMatchObject({ points: 0, unlocked: ['x'] });
  });
});

describe('tasks', () => {
  it('daily create needs a real export today and claims once a day', () => {
    let s = defaultAutoEditState();
    expect(claimTask(s, 'daily-create', '2026-12-27', ctx()).ok).toBe(false);
    s = recordExport(s, '2026-12-27');
    const claimed = claimTask(s, 'daily-create', '2026-12-27', ctx({ exportedToday: s.lastExportDate === '2026-12-27' }));
    expect(claimed.ok && claimed.state.points).toBe(20);
    if (claimed.ok) {
      expect(claimTask(claimed.state, 'daily-create', '2026-12-27', ctx({ exportedToday: true })).ok).toBe(false);
      expect(claimTask(claimed.state, 'daily-create', '2026-12-28', ctx({ exportedToday: true })).ok).toBe(true);
    }
  });
  it('invite and community are one-time, checklist needs all answers', () => {
    let s = defaultAutoEditState();
    expect(claimTask(s, 'answer-checklist', '2026-12-27', ctx()).ok).toBe(false);
    const inv = claimTask(s, 'invite-friend', '2026-12-27', ctx({ inviteShared: true }));
    expect(inv.ok).toBe(true);
    if (inv.ok) {
      s = inv.state;
      expect(claimTask(s, 'invite-friend', '2026-12-28', ctx({ inviteShared: true })).ok).toBe(false);
    }
    expect(claimTask(s, 'join-community', '2026-12-27', ctx({ joinedCommunity: true })).ok).toBe(true);
  });
});

describe('edit plan', () => {
  it('template rules win: free template forces watermark on and 720p, no logo slot', () => {
    const plan = buildEditPlan(templateById('clean-cut')!, 8, opts());
    expect(plan.watermark).toBe(true);
    expect(plan.exportPreset).toBe('720p');
    expect(plan.logoText).toBeUndefined();
    expect(plan.width).toBe(720);
    expect(plan.height).toBe(1280);
  });
  it('unlocked style template allows logo, no watermark and HD', () => {
    const plan = buildEditPlan(templateById('studio-frame')!, 8, opts());
    expect(plan.watermark).toBe(false);
    expect(plan.logoText).toBe('My Shop');
    expect(plan.exportPreset).toBe('1080p');
    expect(plan.width).toBe(1080);
    expect(plan.height).toBe(1920);
  });
  it('pacing and trim shape the output timeline and caption cues', () => {
    const plan = buildEditPlan(templateById('fast-social')!, 10, opts({ trimStartSec: 1, trimEndSec: 9 }));
    expect(plan.playbackRate).toBe(1.15);
    expect(plan.outputDurationSec).toBeCloseTo(8 / 1.15, 5);
    expect(plan.cues).toHaveLength(2);
    expect(plan.cues[0]?.text).toBe('FIRST LINE'); // uppercase caption style
    expect(captionAt(plan, 0.1)?.text).toBe('FIRST LINE');
    expect(captionAt(plan, plan.outputDurationSec - 0.1)?.text).toBe('SECOND LINE');
    expect(captionAt(plan, plan.outputDurationSec + 1)).toBeUndefined();
  });
  it('exportDims covers aspects', () => {
    expect(exportDims('1080p', '16:9')).toEqual({ width: 1920, height: 1080 });
    expect(exportDims('720p', '1:1')).toEqual({ width: 720, height: 720 });
  });
});
