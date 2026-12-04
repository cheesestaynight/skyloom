import { describe, expect, it } from 'vitest';
import { getRecipe, listRecipes, mapRecipeInput, validateRecipe } from '../src/recipes.ts';
import type { Recipe } from '../src/recipes.ts';

const photo = 'https://example.com/product.jpg';
const dataUri = 'data:image/png;base64,iVBORw0KGgo=';

describe('bundled recipes', () => {
  it('ships exactly the four named recipes, versioned, with distinct kebab ids', () => {
    const rs = listRecipes();
    expect(rs.map((r) => r.id).sort()).toEqual(['blog-post-5-clips', 'idea-to-image', 'idea-to-video', 'product-photo-3-angles']);
    for (const r of rs) {
      expect(validateRecipe(r)).toBeUndefined();
      expect(r.version).toBeGreaterThanOrEqual(1);
      expect(r.name.trim()).toBeTruthy();
      expect(r.description.trim()).toBeTruthy();
    }
    expect(new Set(rs.map((r) => r.id)).size).toBe(4);
  });
  it('unknown ids resolve to nothing', () => {
    expect(getRecipe('no-such-recipe')).toBeUndefined();
    expect(getRecipe('Idea-To-Video')).toBeUndefined();
  });
});

describe('validateRecipe', () => {
  const good = (): Recipe => JSON.parse(JSON.stringify(getRecipe('idea-to-video')!)) as Recipe;
  it('rejects a bad version, kind, id, name and defaults', () => {
    expect(validateRecipe({ ...good(), version: 0 })).toMatch(/Phiên bản/);
    expect(validateRecipe({ ...good(), version: '1' })).toMatch(/Phiên bản/);
    expect(validateRecipe({ ...good(), kind: 'audio' })).toMatch(/Loại công thức/);
    expect(validateRecipe({ ...good(), id: 'Bad Id' })).toMatch(/Mã công thức/);
    expect(validateRecipe({ ...good(), name: ' ' })).toMatch(/tên hiển thị/);
    expect(validateRecipe({ ...good(), defaults: { ...good().defaults, durationSec: 0 } })).toMatch(/Độ dài/);
    expect(validateRecipe({ ...good(), defaults: { ...good().defaults, aspect: '4:3' } })).toMatch(/Tỉ lệ/);
    expect(validateRecipe({ ...good(), defaults: { ...good().defaults, budgetUsd: -1 } })).toMatch(/Ngân sách/);
  });
  it('rejects unknown or missing fields, and an image recipe without imagesPerIdea', () => {
    expect(validateRecipe({ ...good(), extra: 1 })).toMatch(/trường lạ/);
    const { description: _d, ...noDesc } = good();
    expect(validateRecipe(noDesc)).toMatch(/trường lạ|thiếu trường/);
    const img = JSON.parse(JSON.stringify(getRecipe('idea-to-image')!)) as Recipe;
    delete (img.defaults as { imagesPerIdea?: number }).imagesPerIdea;
    expect(validateRecipe(img)).toMatch(/số ảnh mặc định/);
    expect(validateRecipe(null)).toBeTruthy();
    expect(validateRecipe([])).toBeTruthy();
    expect(validateRecipe('idea-to-video')).toBeTruthy();
  });
  it('rejects a duplicate or mistyped input field', () => {
    const r = good();
    r.input.fields.push({ ...r.input.fields[0]! });
    expect(validateRecipe(r)).toMatch(/trùng/);
    const r2 = good();
    r2.input.fields[0]!.type = 'number';
    expect(validateRecipe(r2)).toMatch(/Kiểu của trường/);
  });
});

describe('mapRecipeInput', () => {
  const recipe = (id: string): Recipe => getRecipe(id)!;

  it('idea-to-video maps ideas to a chain batch with the recipe defaults', () => {
    const r = mapRecipeInput(recipe('idea-to-video'), { ideas: ['biển', 'núi'] });
    expect(r).toEqual({ request: {
      mode: 'chain', ideas: ['biển', 'núi'], durationSec: 8, aspect: '16:9', resolution: '1080p',
      expandWithText: false, budgetUsd: 5, strategy: 'cheapest',
    } });
  });
  it('idea-to-image maps ideas to an image batch, 1 image per idea by default', () => {
    const r = mapRecipeInput(recipe('idea-to-image'), { ideas: ['mèo', 'chó'] });
    expect(r).toMatchObject({ request: { mode: 'image', ideas: ['mèo', 'chó'], imagesPerIdea: 1 } });
  });
  it('blog-post-5-clips takes exactly 5 ideas, no more, no fewer', () => {
    const five = ['a', 'b', 'c', 'd', 'e'];
    expect(mapRecipeInput(recipe('blog-post-5-clips'), { ideas: five })).toMatchObject({ request: { mode: 'video', ideas: five } });
    expect(mapRecipeInput(recipe('blog-post-5-clips'), { ideas: five.slice(0, 4) })).toMatchObject({ error: expect.stringContaining('đúng 5') });
    expect(mapRecipeInput(recipe('blog-post-5-clips'), { ideas: [...five, 'f'] })).toMatchObject({ error: expect.stringContaining('đúng 5') });
  });
  it('product-photo-3-angles expands one photo into 3 angled chain ideas with the photo as reference', () => {
    const r = mapRecipeInput(recipe('product-photo-3-angles'), { photoUrl: photo, idea: 'bình gốm men xanh' });
    expect(r).toMatchObject({ request: {
      mode: 'chain', referenceImages: [photo],
      ideas: ['bình gốm men xanh — góc chính diện', 'bình gốm men xanh — góc ba phần tư', 'bình gốm men xanh — góc từ trên xuống'],
    } });
    const noIdea = mapRecipeInput(recipe('product-photo-3-angles'), { photoUrl: dataUri });
    expect(noIdea).toMatchObject({ request: { ideas: ['product photo — góc chính diện', 'product photo — góc ba phần tư', 'product photo — góc từ trên xuống'], referenceImages: [dataUri] } });
  });
  it('product-photo rejects a bad photo URL with the reference-image error', () => {
    expect(mapRecipeInput(recipe('product-photo-3-angles'), { photoUrl: 'http://example.com/p.jpg', idea: 'x' })).toMatchObject({ error: expect.stringContaining('https') });
    expect(mapRecipeInput(recipe('product-photo-3-angles'), { photoUrl: 'not a url' })).toMatchObject({ error: expect.any(String) });
    expect(mapRecipeInput(recipe('product-photo-3-angles'), { idea: 'x' })).toMatchObject({ error: expect.stringContaining('photoUrl') });
  });
  it('rejects unknown top-level fields, a non-object body, and bad ideas', () => {
    expect(mapRecipeInput(recipe('idea-to-video'), { ideas: ['a'], typo: 1 })).toMatchObject({ error: expect.stringContaining('typo') });
    expect(mapRecipeInput(recipe('idea-to-video'), { ideas: ['a'], durationSec: 5 })).toMatchObject({ error: expect.stringContaining('durationSec') });
    expect(mapRecipeInput(recipe('idea-to-video'), ['a'])).toMatchObject({ error: expect.stringContaining('đối tượng JSON') });
    expect(mapRecipeInput(recipe('idea-to-video'), null)).toMatchObject({ error: expect.stringContaining('đối tượng JSON') });
    expect(mapRecipeInput(recipe('idea-to-video'), { ideas: [] })).toMatchObject({ error: expect.stringContaining('ít nhất một ý tưởng') });
    expect(mapRecipeInput(recipe('idea-to-video'), { ideas: [''] })).toMatchObject({ error: expect.stringContaining('Mỗi ý tưởng') });
    expect(mapRecipeInput(recipe('idea-to-video'), { ideas: [42] })).toMatchObject({ error: expect.stringContaining('Mỗi ý tưởng') });
  });
});
