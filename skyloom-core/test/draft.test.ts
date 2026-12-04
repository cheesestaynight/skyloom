import { describe, expect, it } from 'vitest';
import { Registry } from '../src/registry.ts';
import { NoProviderError } from '../src/types.ts';
import type { Provider } from '../src/types.ts';
import { draftIdeas, parseDraftIdeas } from '../src/draft.ts';

const textProvider = (text: string, id = 't'): Provider => ({
  id, label: `Text ${id}`, kinds: ['text'],
  estimate: () => 0,
  run: async () => ({ text }),
});

describe('parseDraftIdeas', () => {
  it('parses a plain JSON array', () => {
    expect(parseDraftIdeas('["a", "b", "c"]', 3)).toEqual(['a', 'b', 'c']);
  });
  it('finds the JSON array inside a fenced reply', () => {
    expect(parseDraftIdeas('Here you go:\n```json\n["a", "b"]\n```\nEnjoy!', 5)).toEqual(['a', 'b']);
  });
  it('falls back to one prompt per line, stripping numbering, bullets and quotes', () => {
    expect(parseDraftIdeas('1. "Cà phê phin"\n2. Bàn gỗ buổi sáng\n- Barista rót sữa', 5)).toEqual(['Cà phê phin', 'Bàn gỗ buổi sáng', 'Barista rót sữa']);
  });
  it('drops empty, over-long and duplicate lines, and caps at count', () => {
    expect(parseDraftIdeas(JSON.stringify(['a', 'a', 'x'.repeat(2001), '', 'b', 'c']), 2)).toEqual(['a', 'b']);
  });
  it('returns nothing for an empty reply', () => {
    expect(parseDraftIdeas('```\n```', 3)).toEqual([]);
    expect(parseDraftIdeas('', 3)).toEqual([]);
  });
});

describe('draftIdeas', () => {
  it('asks the cheapest text provider and returns its JSON ideas', async () => {
    const r = new Registry();
    r.register(textProvider(JSON.stringify(['a', 'b', 'c'])));
    expect(await draftIdeas(r, 'quán cà phê', 3)).toEqual(['a', 'b', 'c']);
  });
  it('uses the cheapest text provider when two are registered', async () => {
    const pricey: Provider = { id: 'p', label: 'P', kinds: ['text'], estimate: () => 100, run: async () => ({ text: '["pricey"]' }) };
    const cheap: Provider = { id: 'c', label: 'C', kinds: ['text'], estimate: () => 1, run: async () => ({ text: '["cheap"]' }) };
    const r = new Registry();
    r.register(pricey).register(cheap);
    expect(await draftIdeas(r, 'brief', 1)).toEqual(['cheap']);
  });
  it('throws NoProviderError with no text provider', async () => {
    const r = new Registry();
    await expect(draftIdeas(r, 'brief', 3)).rejects.toBeInstanceOf(NoProviderError);
  });
  it('throws when the LLM returns no usable idea', async () => {
    const r = new Registry();
    r.register(textProvider('```\n```'));
    await expect(draftIdeas(r, 'brief', 3)).rejects.toThrow(/không trả về ý tưởng/);
  });
  it('asks for image prompts in image mode', async () => {
    let system = '';
    const spy: Provider = {
      id: 's', label: 'S', kinds: ['text'], estimate: () => 0,
      run: async (call) => { if (call.kind === 'text') system = call.system ?? ''; return { text: '["a"]' }; },
    };
    const r = new Registry();
    r.register(spy);
    await draftIdeas(r, 'brief', 1, 'image');
    expect(system).toContain('still image');
  });
});
