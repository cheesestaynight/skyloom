import type { Registry } from './registry.ts';

/** A brief is one short paragraph: the same 2000-character cap as a batch idea. */
export const MAX_BRIEF_CHARS = 2000;
/** Drafts are batches, so the same 100-idea ceiling as a batch call applies. */
export const MAX_DRAFT_COUNT = 100;

export type DraftKind = 'video' | 'image' | 'chain';

const clean = (s: string) => s.replace(/\s+/g, ' ').trim();

function tryJson(text: string): unknown | undefined {
  try { return JSON.parse(text); } catch { /* fall through to the bracket scan */ }
  const m = /\[[\s\S]*\]/.exec(text);
  if (!m) return undefined;
  try { return JSON.parse(m[0]); } catch { return undefined; }
}

/**
 * Turn an LLM reply into scene prompts. Prefers a JSON array (whole reply, or the
 * bracketed span inside a fenced/markdown reply); falls back to one prompt per line,
 * stripping list numbering, bullets and wrapping quotes. Over-long, empty and duplicate
 * lines are dropped, never silently kept; the result is capped at `count`.
 */
export function parseDraftIdeas(text: string, count: number): string[] {
  const out: string[] = [];
  const push = (s: string) => {
    const c = clean(s);
    if (c && c.length <= MAX_BRIEF_CHARS && !out.includes(c)) out.push(c);
  };
  const j = tryJson(text);
  if (Array.isArray(j)) {
    for (const x of j) if (typeof x === 'string') push(x);
    if (out.length > 0) return out.slice(0, count);
  }
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith('```')) continue;
    line = line.replace(/^(\d+[.)]\s*|[-*•]\s*)/, '').replace(/^["“”']+|["“”']+$/g, '').trim();
    push(line);
  }
  return out.slice(0, count);
}

const KIND_WORD: Record<DraftKind, string> = {
  video: 'video clip',
  image: 'still image',
  chain: 'still image that will be animated into a video clip',
};

/**
 * Ask the cheapest registered text provider to draft `count` scene prompts from a brief.
 * The text provider is the one the user already configured for Enhance Prompt
 * (openai-compat-text, e.g. Gemini Flash behind an OpenAI-compatible endpoint with the
 * user's own key) — drafting adds no new key and no new provider kind. The LLM only
 * proposes: nothing here quotes, enqueues or runs anything.
 */
export async function draftIdeas(registry: Registry, brief: string, count: number, kind: DraftKind = 'video', signal?: AbortSignal): Promise<string[]> {
  const { provider } = registry.cheapest({ kind: 'text', prompt: brief });
  const system = `You draft scene prompts for bulk AI ${KIND_WORD[kind]} generation. The user gives a brief in some language. Reply with ONLY a JSON array of exactly ${count} strings, no markdown, no other text. Each string is one self-contained, detailed scene prompt in the same language as the brief, suitable as a direct prompt for a video/image model. Keep each prompt under 200 characters.`;
  const out = await provider.run(
    { kind: 'text', prompt: brief, system, maxTokens: Math.min(4000, 200 + count * 150) },
    signal ?? new AbortController().signal,
  );
  const ideas = parseDraftIdeas(out.text ?? '', count);
  if (ideas.length === 0) throw new Error('The LLM returned no ideas. Try again with a clearer brief.');
  return ideas;
}
