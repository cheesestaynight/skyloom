import { describe, expect, it } from 'vitest';
import { composeFinalPrompt, lockPrompt } from '../src/locks.ts';
import { compressionPlan, fitDimensions } from '../src/imageCompress.ts';

describe('motion and character locks', () => {
  it('builds strict clauses for traverse, treadmill, duplication, count, head and positions', () => {
    const t = lockPrompt({ traverse: true, noTreadmill: true, noDuplication: true, characterCount: 1, headFixed: true, headNote: 'right tip higher than the left', leftToRight: true });
    expect(t).toContain('different distinct object');
    expect(t).toContain('No treadmill');
    expect(t).toContain('no duplicated, cloned');
    expect(t).toContain('Exactly 1 character in every frame');
    expect(t).toContain('Head shape lock');
    expect(t).toContain('right tip higher than the left');
    expect(t).toContain('starts at the left side');
    expect(t).toContain('ends at the right side');
  });
  it('names references @Image1.. for character lock guidance', () => {
    expect(lockPrompt({ referenceCount: 3 })).toContain('@Image1, @Image2, @Image3');
    expect(lockPrompt({})).toBe('');
  });
  it('composes idea + camera + locks in preview order', () => {
    const t = composeFinalPrompt('A frog crosses leaves', ['tracking'], { noTreadmill: true, characterCount: 2 });
    expect(t.indexOf('frog')).toBeLessThan(t.indexOf('Camera:'));
    expect(t.indexOf('Camera:')).toBeLessThan(t.indexOf('No treadmill'));
    expect(t).toContain('Exactly 2 characters');
  });
});

describe('image compression plan', () => {
  it('fits dimensions preserving aspect', () => {
    expect(fitDimensions(4000, 2000, 2048)).toEqual({ width: 2048, height: 1024 });
    expect(fitDimensions(800, 600, 2048)).toEqual({ width: 800, height: 600 });
  });
  it('steps down size and quality', () => {
    const plan = compressionPlan();
    expect(plan[0]!.maxDim).toBeGreaterThan(plan.at(-1)!.maxDim);
    expect(plan[0]!.quality).toBeGreaterThan(plan.at(-1)!.quality);
  });
});
