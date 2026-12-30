/** Flow-style motion and character locks. Pure prompt logic, no DOM. */
import { applyCameraToPrompt } from './camera.ts';

export interface LockOptions {
  traverse?: boolean;
  noTreadmill?: boolean;
  noDuplication?: boolean;
  characterCount?: number;
  headFixed?: boolean;
  headNote?: string;
  leftToRight?: boolean;
  referenceCount?: number;
}

export function lockPrompt(o: LockOptions): string {
  const c: string[] = [];
  if (o.traverse) c.push('Motion lock: the subject physically travels across the scene step by step, landing on a different distinct object or surface at each step, each previous object left behind');
  if (o.noTreadmill) c.push('No treadmill motion: never walk, hop or run in place, never repeat the same step on the same object, and the background must pass by as real forward travel happens');
  if (o.noDuplication) c.push('Character lock: no duplicated, cloned, mirrored or extra characters appear at any frame, and no character splits or merges');
  if (o.characterCount && o.characterCount > 0) c.push(`Exactly ${Math.floor(o.characterCount)} character${o.characterCount === 1 ? '' : 's'} in every frame, never more and never fewer`);
  if (o.headFixed) c.push(`Head shape lock: the head silhouette, size and proportions stay identical to the start frame in every frame, never growing, shrinking, stretching or deforming${o.headNote?.trim() ? ` (${o.headNote.trim()})` : ''}`);
  if (o.leftToRight) c.push('Position lock: the subject starts at the left side of the frame and ends at the right side of the frame, matching the locked start and end frames');
  if (o.referenceCount && o.referenceCount > 0) {
    const names = Array.from({ length: Math.min(14, o.referenceCount) }, (_, i) => `@Image${i + 1}`).join(', ');
    c.push(`Character references: ${names} show the same character; keep that exact face, head shape, outfit, colours and proportions in every frame, and use the @Image names in the prompt to say which reference controls what`);
  }
  return c.length ? `${c.join('. ')}.` : '';
}

export function applyLocksToPrompt(prompt: string, o: LockOptions): string {
  const lock = lockPrompt(o);
  const base = prompt.trim();
  if (!lock) return base;
  if (!base) return lock;
  return `${base.replace(/[.\\s]+$/, '')}. ${lock}`;
}

/** Final prompt: idea + camera sequence + locks, exactly as sent. */
export function composeFinalPrompt(idea: string, cameraSeq: readonly string[], locks: LockOptions): string {
  return applyLocksToPrompt(applyCameraToPrompt(idea, cameraSeq), locks);
}
export function composeFinalPrompts(ideas: readonly string[], cameraSeq: readonly string[], locks: LockOptions): string[] {
  return ideas.map((i) => composeFinalPrompt(i, cameraSeq, locks));
}
