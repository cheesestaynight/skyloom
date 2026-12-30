import { describe, expect, it } from 'vitest';
import { CAMERA_PRESETS, applyCameraToPrompt, cameraPrompt, finalPrompts, normalizeCameraSequence } from '../src/camera.ts';

describe('camera presets', () => {
  it('offers every requested angle and movement', () => {
    expect(CAMERA_PRESETS.map((p) => p.label)).toEqual([
      'Static', 'Slow push in', 'Pull out', 'Pan left', 'Pan right', 'Tracking subject',
      'Crane up', 'Crane down', 'Orbit', 'Low angle', 'High angle', 'Close-up face', 'Wide shot',
    ]);
    for (const p of CAMERA_PRESETS) expect(p.direction.length).toBeGreaterThan(10);
  });

  it('keeps selection order, repeats, and drops unknown ids', () => {
    expect(normalizeCameraSequence(['wide', 'nope', 'push-in', 'wide'])).toEqual(['wide', 'push-in', 'wide']);
  });

  it('single preset becomes one camera instruction', () => {
    expect(cameraPrompt(['static'])).toBe('Camera: static locked-off shot, camera completely still.');
    expect(cameraPrompt([])).toBe('');
  });

  it('multiple presets become an ordered sequence in one continuous shot', () => {
    const text = cameraPrompt(['wide', 'push-in', 'close-up-face']);
    expect(text).toContain('in order: 1) wide shot');
    expect(text).toContain('2) slow push-in');
    expect(text).toContain('3) close-up shot of the face');
    expect(text).toContain('One continuous shot');
    expect(text.indexOf('wide')).toBeLessThan(text.indexOf('push-in'));
  });

  it('inserts into the prompt and leaves it untouched with no selection', () => {
    expect(applyCameraToPrompt('A cat on a roof.', ['orbit'])).toBe(
      'A cat on a roof. Camera: orbit shot circling slowly around the subject, keeping the subject centered.');
    expect(applyCameraToPrompt('A cat on a roof', [])).toBe('A cat on a roof');
    expect(applyCameraToPrompt('', ['low-angle'])).toContain('low angle shot');
  });

  it('final prompts cover every idea in order', () => {
    const out = finalPrompts(['One', 'Two'], ['pan-left', 'crane-up']);
    expect(out).toHaveLength(2);
    expect(out[0]).toContain('One. Camera movement sequence');
    expect(out[1]).toContain('Two. Camera movement sequence');
  });
});
