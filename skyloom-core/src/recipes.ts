import { validateReferenceImages } from './providers/falNanoBanana.ts';
import type { Aspect } from './types.ts';
import ideaToVideoJson from './recipes/idea-to-video.json' with { type: 'json' };
import productPhoto3AnglesJson from './recipes/product-photo-3-angles.json' with { type: 'json' };
import blogPost5ClipsJson from './recipes/blog-post-5-clips.json' with { type: 'json' };
import ideaToImageJson from './recipes/idea-to-image.json' with { type: 'json' };

/**
 * Preset recipes (step 6, report §B7): versioned JSON executed by the existing
 * runner. A recipe is a named mapping from a small webhook body to a BatchRequest
 * — the same validate + quote + cap path as a manual batch, never an auto-run.
 * No visual editor, no scheduler: those are steps 7/8.
 */
export type RecipeKind = 'video' | 'image' | 'chain';
export interface RecipeField { name: string; type: string; required: boolean; description: string }
export interface RecipeDefaults {
  durationSec: number;
  aspect: Aspect;
  resolution: '720p' | '1080p';
  budgetUsd: number;
  /** Image recipes only: images made per idea. */
  imagesPerIdea?: number;
}
export interface Recipe {
  id: string;
  version: number;
  name: string;
  description: string;
  kind: RecipeKind;
  defaults: RecipeDefaults;
  input: { fields: RecipeField[] };
}
/** The batch a recipe maps to: structurally a BatchRequest (the app type), kept here so core never imports app code. */
export interface RecipeBatchRequest {
  mode: RecipeKind;
  ideas: string[];
  durationSec: number;
  aspect: Aspect;
  resolution: '720p' | '1080p';
  expandWithText: boolean;
  budgetUsd: number;
  strategy: 'cheapest';
  imagesPerIdea?: number;
  referenceImages?: string[];
}

const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ASPECTS: Aspect[] = ['9:16', '16:9', '1:1'];
const KINDS: RecipeKind[] = ['video', 'image', 'chain'];
const FIELD_TYPES = ['string', 'string[]'];

/** Shape/version check for one recipe file (or any object claiming to be one). Returns the problem, or undefined when the recipe is well-formed. */
export function validateRecipe(data: unknown): string | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 'A recipe must be a JSON object.';
  const r = data as Record<string, unknown>;
  const keys = Object.keys(r).sort().join(',');
  if (keys !== 'defaults,description,id,input,kind,name,version') return 'The recipe has unknown or missing fields (needs: id, version, name, description, kind, defaults, input).';
  if (typeof r.id !== 'string' || !ID.test(r.id)) return 'Recipe id may only contain lowercase letters, numbers and hyphens (up to 40 characters).';
  if (!Number.isInteger(r.version) || (r.version as number) < 1) return 'Recipe version must be an integer of 1 or more.';
  if (typeof r.name !== 'string' || !r.name.trim() || r.name.length > 100) return 'A recipe needs a display name (up to 100 characters).';
  if (typeof r.description !== 'string' || !r.description.trim() || r.description.length > 500) return 'A recipe needs a description (up to 500 characters).';
  if (typeof r.kind !== 'string' || !KINDS.includes(r.kind as RecipeKind)) return 'Recipe kind is not valid.';
  const d = r.defaults as Record<string, unknown> | null;
  if (!d || typeof d !== 'object' || Array.isArray(d)) return 'Recipe defaults are not valid.';
  if (!Number.isFinite(d.durationSec) || (d.durationSec as number) < 1 || (d.durationSec as number) > 120) return 'Default clip length must be from 1 to 120 seconds.';
  if (typeof d.aspect !== 'string' || !ASPECTS.includes(d.aspect as Aspect)) return 'Default aspect ratio is not valid.';
  if (d.resolution !== '720p' && d.resolution !== '1080p') return 'Default resolution is not valid.';
  if (!Number.isFinite(d.budgetUsd) || (d.budgetUsd as number) < 0 || (d.budgetUsd as number) > 100_000) return 'Default budget is not valid.';
  if (d.imagesPerIdea !== undefined && (!Number.isInteger(d.imagesPerIdea) || (d.imagesPerIdea as number) < 1 || (d.imagesPerIdea as number) > 10)) return 'Default images per idea must be from 1 to 10.';
  if (r.kind === 'image' && d.imagesPerIdea === undefined) return 'An image recipe needs a default number of images per idea.';
  const input = r.input as Record<string, unknown> | null;
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).join(',') !== 'fields') return 'The recipe input contract is not valid.';
  if (!Array.isArray(input.fields) || input.fields.length === 0) return 'A recipe needs at least one input field.';
  const seen = new Set<string>();
  for (const f of input.fields as unknown[]) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) return 'An input field is not valid.';
    const field = f as Record<string, unknown>;
    if (Object.keys(field).sort().join(',') !== 'description,name,required,type') return 'An input field has unknown or missing fields (needs: name, type, required, description).';
    if (typeof field.name !== 'string' || !/^[a-zA-Z][a-zA-Z0-9]*$/.test(field.name)) return 'Input field name is not valid.';
    if (seen.has(field.name)) return `Input field "${field.name}" is duplicated.`;
    seen.add(field.name);
    if (typeof field.type !== 'string' || !FIELD_TYPES.includes(field.type)) return `The type of field "${field.name}" is not valid.`;
    if (typeof field.required !== 'boolean') return `Field "${field.name}" must say whether it is required.`;
    if (typeof field.description !== 'string' || !field.description.trim()) return `Field "${field.name}" needs a description.`;
  }
  return undefined;
}

function load(json: unknown, file: string): Recipe {
  const bad = validateRecipe(json);
  if (bad) throw new Error(`Recipe ${file} is not valid: ${bad}`);
  return json as Recipe;
}

const RECIPES: Recipe[] = [
  load(ideaToVideoJson, 'idea-to-video.json'),
  load(productPhoto3AnglesJson, 'product-photo-3-angles.json'),
  load(blogPost5ClipsJson, 'blog-post-5-clips.json'),
  load(ideaToImageJson, 'idea-to-image.json'),
];
{
  const ids = new Set<string>();
  for (const r of RECIPES) {
    if (ids.has(r.id)) throw new Error(`Duplicate recipe id: ${r.id}`);
    ids.add(r.id);
  }
}

export function listRecipes(): Recipe[] {
  return RECIPES.map((r) => ({ ...r, defaults: { ...r.defaults }, input: { fields: r.input.fields.map((f) => ({ ...f })) } }));
}
export function getRecipe(id: string): Recipe | undefined {
  return listRecipes().find((r) => r.id === id);
}

/** The three camera angles the product-photo recipe expands one photo into. */
export const PRODUCT_ANGLES = ['front angle', 'three-quarter angle', 'top-down angle'] as const;

function readIdeas(body: Record<string, unknown>, recipe: Recipe): { ideas: string[] } | { error: string } {
  const ideas = body.ideas;
  if (!Array.isArray(ideas) || ideas.length === 0) return { error: 'At least one idea is needed (field "ideas").' };
  if (ideas.length > 500) return { error: 'At most 500 ideas per call.' };
  for (const i of ideas) {
    if (typeof i !== 'string' || !i.trim() || i.length > 2000) return { error: 'Each idea needs text and can be at most 2000 characters.' };
  }
  return { ideas: (ideas as string[]).map((i) => i.trim()) };
}

function base(recipe: Recipe, ideas: string[]): RecipeBatchRequest {
  const d = recipe.defaults;
  return {
    mode: recipe.kind, ideas, durationSec: d.durationSec, aspect: d.aspect, resolution: d.resolution,
    expandWithText: false, budgetUsd: d.budgetUsd, strategy: 'cheapest',
    ...(recipe.kind === 'image' && d.imagesPerIdea !== undefined ? { imagesPerIdea: d.imagesPerIdea } : {}),
  };
}

/**
 * Map a webhook body to the batch the recipe runs. Unknown top-level fields are
 * rejected (they are usually n8n mapping typos). Returns the batch or the
 * error the webhook answers with 400. The batch still goes through
 * the service's validate + quote + cap check before anything is stored.
 */
export function mapRecipeInput(recipe: Recipe, body: unknown): { request: RecipeBatchRequest } | { error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'The webhook body must be a JSON object.' };
  const b = body as Record<string, unknown>;
  const allowed = new Set(recipe.input.fields.map((f) => f.name));
  for (const k of Object.keys(b)) {
    if (!allowed.has(k)) return { error: `Field "${k}" is not part of recipe ${recipe.id} (only accepts: ${[...allowed].join(', ')}).` };
  }
  for (const f of recipe.input.fields) {
    if (f.required && (b[f.name] === undefined || b[f.name] === null || b[f.name] === '')) return { error: `Missing required field "${f.name}".` };
  }
  if (recipe.id === 'product-photo-3-angles') {
    const photoUrl = b.photoUrl;
    if (typeof photoUrl !== 'string' || !photoUrl) return { error: 'Missing required field "photoUrl".' };
    const bad = validateReferenceImages([photoUrl]);
    if (bad) return { error: bad };
    const idea = typeof b.idea === 'string' && b.idea.trim() ? b.idea.trim() : 'product photo';
    if (idea.length > 2000) return { error: 'Product description can be at most 2000 characters.' };
    const ideas = PRODUCT_ANGLES.map((angle) => `${idea}, ${angle}`);
    return { request: { ...base(recipe, ideas), referenceImages: [photoUrl] } };
  }
  const got = readIdeas(b, recipe);
  if ('error' in got) return got;
  if (recipe.id === 'blog-post-5-clips' && got.ideas.length !== 5) return { error: 'This recipe needs exactly 5 ideas.' };
  return { request: base(recipe, got.ideas) };
}
