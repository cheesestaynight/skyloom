import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

interface N8nNode { id: string; name: string; type: string; typeVersion: number | string; position: [number, number]; parameters: Record<string, unknown> }
interface N8nWorkflow { name: string; description?: string; active: boolean; nodes: N8nNode[]; connections: Record<string, { main: Array<Array<{ node: string; type: string; index: number }>> }>; settings?: Record<string, unknown> }

const load = async (): Promise<N8nWorkflow> =>
  JSON.parse(await readFile(new URL('../../n8n/skyloom-recipe-webhook.json', import.meta.url), 'utf8')) as N8nWorkflow;

describe('n8n recipe webhook workflow', () => {
  it('parses and wires a manual trigger into an HTTP POST node', async () => {
    const w = await load();
    expect(w.name).toContain('Skyloom');
    expect(w.active).toBe(false); // shipped inactive: the owner turns it on after filling in their URL + token
    const byType = (t: string) => w.nodes.find((n) => n.type === t);
    const trigger = byType('n8n-nodes-base.manualTrigger');
    const http = byType('n8n-nodes-base.httpRequest');
    expect(trigger).toBeTruthy();
    expect(http).toBeTruthy();
    expect(http!.parameters.method).toBe('POST');
    const url = String(http!.parameters.url);
    expect(url).toContain('/webhook/');
    expect(url).toContain('idea-to-video'); // the worked example recipe
    const headers = (http!.parameters.headerParameters as { parameters: Array<{ name: string; value: string }> }).parameters;
    const auth = headers.find((h) => h.name === 'Authorization');
    expect(auth?.value).toMatch(/^Bearer /);
    expect(auth?.value).toContain('PASTE_WEBHOOK_TOKEN_HERE'); // unmistakable placeholder, never a real token
    const body = String(http!.parameters.jsonBody);
    expect(body).toContain('"ideas"');
    expect(JSON.parse(body)).toMatchObject({ ideas: expect.any(Array) });
    const next = w.connections['Manual Trigger']?.main[0]?.[0];
    expect(next?.node).toBe(http!.name);
    expect(next?.type).toBe('main');
  });

  it('documents the placeholders, the recipe ids and the approval gate', async () => {
    const w = await load();
    const text = `${w.description ?? ''} ${JSON.stringify(w.nodes)}`;
    expect(text).toContain('skyloom.example.com'); // placeholder base URL, not a real host
    for (const id of ['idea-to-video', 'product-photo-3-angles', 'blog-post-5-clips', 'idea-to-image']) expect(text).toContain(id);
    expect(text).toMatch(/Chờ duyệt|awaiting-approval/); // the batch waits for approval, never auto-runs
    expect(text).toMatch(/401|404|400|429/); // the error codes an n8n user will hit
  });
});
