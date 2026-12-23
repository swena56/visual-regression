import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { beforeAll, describe, expect, it } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { ArtifactStore } from '../src/server/storage/artifacts.js';
import { aiAvailable, generateUiPrompt, templatePrompt, UI_PROMPT_MODEL, type UiPromptCapture } from '../src/server/services/uiPrompt.js';

let store: ArtifactStore;
let capture: UiPromptCapture;

beforeAll(async () => {
  store = new ArtifactStore(await mkdtemp(path.join(os.tmpdir(), 'vr-uiprompt-')));
  await store.init();
  // Tall image: must be scaled to fit the per-image limits before it is sent.
  const png = await sharp({ create: { width: 2400, height: 12000, channels: 3, background: '#eeeeee' } }).png().toBuffer();
  const diff = await sharp({ create: { width: 400, height: 300, channels: 3, background: '#ff00ff' } }).png().toBuffer();
  const cur = await store.put(png);
  const d = await store.put(diff);
  capture = {
    project_name: 'Demo Shop', scenario_name: 'Checkout', key: 'cart', viewport: 'desktop', status: 'visual_change',
    width: 2400, height: 12000, base_url: 'http://localhost:4040', environment: 'dev',
    mismatch_pct: 1.5, mismatch_pixels: 1234,
    regions: [{ x: 10, y: 20, width: 30, height: 40 }],
    mask_regions: [{ selector: '.timestamp', x: 0, y: 0, width: 10, height: 10 }],
    current_sha256: cur.sha256, reference_sha256: 'a'.repeat(64), diff_sha256: d.sha256, review_comment: 'button moved',
  };
});

/** Stands in for the SDK client and records the request it was sent. */
function fakeClient(reply: Partial<Anthropic.Beta.BetaMessage>) {
  const calls: any[] = [];
  const client = { beta: { messages: { create: async (params: unknown) => { calls.push(params); return { model: UI_PROMPT_MODEL, stop_reason: 'end_turn', content: [], ...reply }; } } } };
  return { client: client as unknown as Anthropic, calls };
}

describe('UI clean-up prompt', () => {
  it('builds a template prompt from capture details without any network call', async () => {
    const r = await generateUiPrompt(capture, 'template', { store });
    expect(r.mode).toBe('template');
    expect(r.prompt).toContain('Checkout / checkpoint "cart"');
    expect(r.prompt).toContain('10, 20, 30×40');
    expect(r.prompt).toContain('.timestamp');
    expect(r.prompt).toContain('button moved');
    expect(r.prompt).toBe(templatePrompt(capture));
  });

  it('sends the scaled screenshot and diff to Claude and returns its prompt', async () => {
    const { client, calls } = fakeClient({ content: [{ type: 'text', text: '1. Align the cart button.', citations: null } as any] });
    const r = await generateUiPrompt(capture, 'ai', { store, client });
    expect(r).toMatchObject({ mode: 'ai', prompt: '1. Align the cart button.', model: UI_PROMPT_MODEL });
    const req = calls[0];
    expect(req.model).toBe(UI_PROMPT_MODEL);
    expect(req.fallbacks).toBe('default');
    const images = req.messages[0].content.filter((b: any) => b.type === 'image');
    expect(images).toHaveLength(2);
    const meta = await sharp(Buffer.from(images[0].source.data, 'base64')).metadata();
    expect(meta.width).toBeLessThanOrEqual(1568);
    expect(meta.height).toBeLessThanOrEqual(7900);
  });

  it('falls back to the template when Claude declines', async () => {
    const { client } = fakeClient({ stop_reason: 'refusal' as any });
    const r = await generateUiPrompt(capture, 'ai', { store, client });
    expect(r.mode).toBe('template');
    expect(r.fallbackReason).toMatch(/declined/);
  });

  it('falls back to the template when there is no screenshot', async () => {
    const { client, calls } = fakeClient({});
    const r = await generateUiPrompt({ ...capture, current_sha256: null }, 'ai', { store, client });
    expect(r.mode).toBe('template');
    expect(calls).toHaveLength(0);
  });

  it('reports AI as available only with credentials or AI_ASSIST=true', () => {
    expect(aiAvailable({})).toBe(false);
    expect(aiAvailable({ ANTHROPIC_API_KEY: 'x' })).toBe(true);
    expect(aiAvailable({ AI_ASSIST: 'true' })).toBe(true);
    expect(aiAvailable({ ANTHROPIC_API_KEY: 'x', AI_ASSIST: 'false' })).toBe(false);
  });
});
