import Anthropic from '@anthropic-ai/sdk';
import sharp from 'sharp';
import type { ArtifactStore } from '../storage/artifacts.js';

/**
 * "UI clean-up prompt": turns a capture into a prompt a person can paste into a coding agent.
 *
 * Two modes:
 *  - template: built locally from capture metadata (no network, always available).
 *  - ai: the screenshot (and the diff image, when there is one) is sent to Claude, which looks at the UI
 *    and writes the prompt. Runs on the server only; nothing but the images and capture metadata is sent
 *    (never environment variables, sign-in profiles or stored passwords).
 */

export const UI_PROMPT_MODEL = 'claude-opus-5-5';

export interface UiPromptCapture {
  project_name: string; scenario_name: string; key: string; viewport: string; status: string;
  width: number | null; height: number | null; base_url: string | null; environment: string | null;
  reference_width?: number | null; reference_height?: number | null;
  alignment?: { y: number; height: number; kind: 'added' | 'removed' } | null;
  mismatch_pct: number | null; mismatch_pixels: number | null;
  regions: { x: number; y: number; width: number; height: number }[];
  mask_regions: { selector: string; x: number; y: number; width: number; height: number }[];
  current_sha256: string | null; reference_sha256: string | null; diff_sha256: string | null;
  review_comment: string | null;
  /** How the page was drawn. */
  screen?: { pixelRatio?: number; colorScheme?: string; locale?: string } | null;
}

export interface UiPromptResult {
  mode: 'template' | 'ai';
  prompt: string;
  model?: string;
  /** Set when AI mode was asked for but could not run, and the template was returned instead. */
  fallbackReason?: string;
}

/** Whether a Claude credential is configured. `ant auth login` profiles work too when AI_ASSIST=true. */
export function aiAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.AI_ASSIST === 'false') return false;
  return Boolean(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.AI_ASSIST === 'true');
}

function describeContext(c: UiPromptCapture): string {
  const lines = [
    `Project: ${c.project_name}`,
    `Scenario: ${c.scenario_name} / checkpoint "${c.key}"`,
    `Viewport: ${c.viewport}${c.width && c.height ? ` (${c.width}×${c.height} px screenshot)` : ''}`,
  ];
  if (c.screen?.colorScheme === 'dark') lines.push('Colour scheme: dark (prefers-color-scheme)');
  if ((c.screen?.pixelRatio ?? 1) !== 1) lines.push(`Pixel ratio: ${c.screen!.pixelRatio}. Divide positions and sizes in the screenshot by it to get CSS pixels.`);
  if (c.base_url) lines.push(`Page under test: ${c.base_url}${c.environment ? ` (environment "${c.environment}")` : ''}`);
  if (c.mismatch_pct !== null) {
    lines.push(`Visual comparison: ${c.mismatch_pixels?.toLocaleString('en-US') ?? '?'} changed pixels (${c.mismatch_pct.toFixed(3)}%) against the approved reference.`);
  } else if (!c.reference_sha256) {
    lines.push('There is no approved reference yet; this is the first capture of this checkpoint.');
  }
  if (c.width && c.height && c.reference_width && c.reference_height && (c.width !== c.reference_width || c.height !== c.reference_height)) {
    lines.push(`The page changed size: the approved reference is ${c.reference_width}×${c.reference_height} px. Regions below may lie in the part only one of the two has.`);
    if (c.alignment?.kind === 'added') lines.push(`${c.alignment.height} px of content were inserted at y=${c.alignment.y}.`);
    if (c.alignment?.kind === 'removed') {
      lines.push(`${c.alignment.height} px of content were removed at y=${c.alignment.y}. For regions below that point, subtract ${c.alignment.height} from y to find them in the screenshot.`);
    }
  }
  if (c.regions.length) {
    lines.push('Changed regions (x, y, width, height in screenshot pixels):');
    for (const r of c.regions.slice(0, 20)) lines.push(`  - ${r.x}, ${r.y}, ${r.width}×${r.height}`);
    if (c.regions.length > 20) lines.push(`  - …and ${c.regions.length - 20} more`);
  }
  if (c.mask_regions.length) {
    const sels = [...new Set(c.mask_regions.map((m) => m.selector))];
    lines.push(`Masked (excluded, painted as solid boxes; ignore them): ${sels.join(', ')}`);
  }
  if (c.review_comment) lines.push(`Reviewer comment: ${c.review_comment}`);
  return lines.join('\n');
}

/** Deterministic prompt from metadata only. */
export function templatePrompt(c: UiPromptCapture): string {
  return [
    'Clean up the UI of the page described below. A screenshot from our visual regression tool is attached (or will be).',
    '',
    describeContext(c),
    '',
    'Please:',
    '1. Look at the screenshot and list visual problems: misalignment, inconsistent spacing or padding, uneven type sizes or weights, poor contrast, clipped or overflowing text, crowded or empty areas, inconsistent buttons, icons or border radii, and anything that looks broken at this viewport.',
    c.regions.length
      ? '2. Pay particular attention to the changed regions listed above: decide whether each change is an improvement, an intentional change, or a regression, and fix regressions.'
      : '2. Check the layout at this viewport width in particular.',
    '3. Fix the problems in the source with the smallest change that keeps the existing design language (colours, fonts, components). Do not redesign the page.',
    '4. Keep the elements our tests rely on: do not rename ids, data-testid attributes, or visible labels.',
    '5. Summarise each change and why, so the next visual run can be reviewed against it.',
  ].join('\n');
}

const SYSTEM = `You review screenshots of web pages for a visual regression testing tool and write prompts for a coding agent.
Given a screenshot (and sometimes a diff image where changed pixels are highlighted), find concrete UI problems a careful designer would fix: alignment, spacing rhythm, typography hierarchy, contrast and legibility, overflow and clipping, inconsistent components, awkward wrapping at this viewport, and visual regressions shown in the diff.
Solid single-colour boxes are masks the tool painted over dynamic content; never report them.
Reply with only the prompt, in Markdown, addressed to a coding agent that can edit the page's source but cannot see the screenshot. Start with one sentence of context, then a numbered list of specific fixes: say where each problem is on the page (section, element text, approximate position), what is wrong, and what the fix should achieve. Order by impact. Then add short constraints: keep the existing design language, keep ids, data-testid attributes and visible labels, make minimal changes. Do not invent source file names or framework details you cannot see.`;

/** Fits an image within the API's per-image limits: long side ≤ 7900 px, width ≤ 1568 px, JPEG to stay small. */
async function forModel(png: Buffer): Promise<string> {
  const out = await sharp(png)
    .resize({ width: 1568, height: 7900, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 85 })
    .toBuffer();
  return out.toString('base64');
}

export async function generateUiPrompt(
  c: UiPromptCapture,
  mode: 'template' | 'ai',
  deps: { store: ArtifactStore; client?: Anthropic },
): Promise<UiPromptResult> {
  if (mode === 'template') return { mode: 'template', prompt: templatePrompt(c) };
  if (!c.current_sha256) return { mode: 'template', prompt: templatePrompt(c), fallbackReason: 'this capture has no screenshot to analyse' };
  if (!deps.client && !aiAvailable()) {
    return { mode: 'template', prompt: templatePrompt(c), fallbackReason: 'no Claude credentials on the server (set ANTHROPIC_API_KEY, or AI_ASSIST=true after `ant auth login`)' };
  }

  const content: Anthropic.Beta.BetaContentBlockParam[] = [
    { type: 'text', text: 'Screenshot of the page as captured:' },
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: await forModel(await deps.store.read(c.current_sha256)) } },
  ];
  if (c.diff_sha256) {
    content.push(
      { type: 'text', text: 'Diff against the approved reference (changed pixels highlighted):' },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: await forModel(await deps.store.read(c.diff_sha256)) } },
    );
  }
  content.push({ type: 'text', text: `Capture details:\n${describeContext(c)}\n\nWrite the clean-up prompt.` });

  const client = deps.client ?? new Anthropic();
  const response = await client.beta.messages.create({
    model: UI_PROMPT_MODEL,
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    // On a policy decline the API retries on a suitable fallback model within the same call.
    fallbacks: 'default',
    thinking: { type: 'adaptive' },
    output_config: { effort: 'high' },
    system: SYSTEM,
    messages: [{ role: 'user', content }],
  });
  if (response.stop_reason === 'refusal') {
    return { mode: 'template', prompt: templatePrompt(c), fallbackReason: 'Claude declined to analyse this image' };
  }
  const text = response.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('').trim();
  if (!text) return { mode: 'template', prompt: templatePrompt(c), fallbackReason: 'Claude returned no text' };
  return { mode: 'ai', prompt: text, model: response.model };
}
