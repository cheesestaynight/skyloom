/** Camera angle and movement presets for video creation. Pure logic, no DOM. */

export interface CameraPreset {
  id: string;
  label: string;
  /** Standard camera direction inserted into the prompt. */
  direction: string;
}

export const CAMERA_PRESETS: CameraPreset[] = [
  { id: 'static', label: 'Static', direction: 'static locked-off shot, camera completely still' },
  { id: 'push-in', label: 'Slow push in', direction: 'slow push-in dolly shot, camera moves gently closer to the subject' },
  { id: 'pull-out', label: 'Pull out', direction: 'slow pull-out dolly shot, camera moves back to reveal more of the scene' },
  { id: 'pan-left', label: 'Pan left', direction: 'smooth pan to the left, camera rotates horizontally left' },
  { id: 'pan-right', label: 'Pan right', direction: 'smooth pan to the right, camera rotates horizontally right' },
  { id: 'tracking', label: 'Tracking subject', direction: 'tracking shot following the subject, keeping the subject framed while it moves' },
  { id: 'crane-up', label: 'Crane up', direction: 'crane shot rising upward, camera lifts smoothly to a higher view' },
  { id: 'crane-down', label: 'Crane down', direction: 'crane shot descending downward, camera lowers smoothly toward the subject level' },
  { id: 'orbit', label: 'Orbit', direction: 'orbit shot circling slowly around the subject, keeping the subject centered' },
  { id: 'low-angle', label: 'Low angle', direction: 'low angle shot, camera below subject level looking up' },
  { id: 'high-angle', label: 'High angle', direction: 'high angle shot, camera above subject level looking down' },
  { id: 'close-up-face', label: 'Close-up face', direction: 'close-up shot of the face, face fills most of the frame' },
  { id: 'wide', label: 'Wide shot', direction: 'wide shot showing the full subject and the surrounding environment' },
];

const byId = new Map(CAMERA_PRESETS.map((p) => [p.id, p]));

/** Keep only known preset ids, preserving the order the user picked them in. Repeats are kept: a sequence may revisit a move. */
export function normalizeCameraSequence(ids: readonly string[]): string[] {
  return ids.filter((id) => byId.has(id));
}

/** One standard camera instruction for the whole sequence, or '' when nothing is selected. */
export function cameraPrompt(ids: readonly string[]): string {
  const seq = normalizeCameraSequence(ids).map((id) => byId.get(id)!.direction);
  if (seq.length === 0) return '';
  if (seq.length === 1) return `Camera: ${seq[0]}.`;
  return `Camera movement sequence, in order: ${seq.map((d, i) => `${i + 1}) ${d}`).join('; then ')}. One continuous shot, smooth transitions between moves, no cuts.`;
}

/** Insert the camera instruction into one idea/prompt. Empty selection leaves the prompt untouched. */
export function applyCameraToPrompt(prompt: string, ids: readonly string[]): string {
  const cam = cameraPrompt(ids);
  const base = prompt.trim();
  if (!cam) return base;
  if (!base) return cam;
  return `${base.replace(/[.\s]+$/, '')}. ${cam}`;
}

/** Final prompts for every idea line, in order, exactly as they will be sent. */
export function finalPrompts(ideas: readonly string[], ids: readonly string[]): string[] {
  return ideas.map((idea) => applyCameraToPrompt(idea, ids));
}
