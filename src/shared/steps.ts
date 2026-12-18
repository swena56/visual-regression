import { z } from 'zod';

/**
 * Visual scenario steps. Shared by the server (validation and compilation to scripts) and the
 * client (builder UI). Values may reference `{{baseUrl}}` and `{{env.NAME}}`; they are resolved at
 * run time, never stored resolved.
 */
const selector = z.string().trim().min(1).max(500);
const timeout = z.number().int().min(100).max(120_000);

export const StepSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('navigate'), url: z.string().trim().min(1).max(2000) }),
  z.object({ type: z.literal('click'), selector }),
  z.object({ type: z.literal('type'), selector, text: z.string().max(2000) }),
  z.object({ type: z.literal('select'), selector, value: z.string().max(500) }),
  z.object({ type: z.literal('hover'), selector }),
  z.object({ type: z.literal('press'), key: z.string().trim().min(1).max(40) }),
  z.object({ type: z.literal('scroll'), selector: selector.optional(), x: z.number().int().default(0), y: z.number().int().default(0) }),
  z.object({ type: z.literal('waitForSelector'), selector, timeoutMs: timeout.default(15_000) }),
  z.object({ type: z.literal('waitForState'), expression: z.string().trim().min(1).max(2000), timeoutMs: timeout.default(15_000) }),
  z.object({ type: z.literal('waitForReady'), waitFor: z.array(selector).max(20).default([]) }),
  z.object({ type: z.literal('authenticate'), profile: z.string().trim().min(1).max(80) }),
  z.object({
    type: z.literal('mockResponse'),
    urlIncludes: z.string().trim().min(1).max(500),
    status: z.number().int().min(100).max(599).default(200),
    contentType: z.string().trim().min(1).max(100).default('application/json'),
    body: z.string().max(100_000).default(''),
  }),
  z.object({ type: z.literal('mask'), selectors: z.array(selector).min(1).max(20) }),
  z.object({ type: z.literal('assertVisible'), selector }),
  z.object({ type: z.literal('assertText'), selector, text: z.string().max(2000) }),
  z.object({
    type: z.literal('capture'),
    key: z.string().trim().regex(/^[a-z0-9][a-z0-9._-]{0,79}$/i, 'use letters, digits, dot, dash or underscore'),
    fullPage: z.boolean().default(false),
    element: selector.optional(),
    mask: z.array(selector).max(20).default([]),
  }),
  z.object({ type: z.literal('customJs'), code: z.string().max(20_000) }),
]);

export type Step = z.infer<typeof StepSchema>;
export type StepType = Step['type'];

export const ScenarioStepsSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    tags: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
    viewports: z.array(z.string().min(1)).min(1).default(['desktop']),
    steps: z.array(StepSchema).max(200),
  })
  .superRefine((v, ctx) => {
    const seen = new Set<string>();
    v.steps.forEach((s, i) => {
      if (s.type !== 'capture') return;
      if (seen.has(s.key)) ctx.addIssue({ code: 'custom', path: ['steps', i, 'key'], message: `duplicate checkpoint key "${s.key}"` });
      seen.add(s.key);
    });
  });

export type ScenarioSteps = z.infer<typeof ScenarioStepsSchema>;

/** Human-readable label and default values for each step type, used by the builder palette. */
export const STEP_CATALOG: { type: StepType; label: string; group: string; defaults: Step }[] = [
  { type: 'navigate', label: 'Navigate to URL', group: 'Navigation', defaults: { type: 'navigate', url: '{{baseUrl}}/' } },
  { type: 'click', label: 'Click element', group: 'Interaction', defaults: { type: 'click', selector: '[data-testid="..."]' } },
  { type: 'type', label: 'Enter text', group: 'Interaction', defaults: { type: 'type', selector: 'input[name="..."]', text: '' } },
  { type: 'select', label: 'Select option', group: 'Interaction', defaults: { type: 'select', selector: 'select', value: '' } },
  { type: 'hover', label: 'Hover element', group: 'Interaction', defaults: { type: 'hover', selector: '' } },
  { type: 'press', label: 'Press key', group: 'Interaction', defaults: { type: 'press', key: 'Enter' } },
  { type: 'scroll', label: 'Scroll to element or position', group: 'Interaction', defaults: { type: 'scroll', x: 0, y: 0 } },
  { type: 'waitForSelector', label: 'Wait for element', group: 'Waiting', defaults: { type: 'waitForSelector', selector: '', timeoutMs: 15000 } },
  { type: 'waitForState', label: 'Wait for application state', group: 'Waiting', defaults: { type: 'waitForState', expression: 'document.readyState === "complete"', timeoutMs: 15000 } },
  { type: 'waitForReady', label: 'Wait for visual stability', group: 'Waiting', defaults: { type: 'waitForReady', waitFor: [] } },
  { type: 'authenticate', label: 'Sign in with profile', group: 'Session', defaults: { type: 'authenticate', profile: 'default' } },
  { type: 'mockResponse', label: 'Mock network response', group: 'Network', defaults: { type: 'mockResponse', urlIncludes: '/api/', status: 200, contentType: 'application/json', body: '{}' } },
  { type: 'mask', label: 'Mask dynamic elements', group: 'Stability', defaults: { type: 'mask', selectors: ['.timestamp'] } },
  { type: 'assertVisible', label: 'Assert element visible', group: 'Assertions', defaults: { type: 'assertVisible', selector: '' } },
  { type: 'assertText', label: 'Assert text contains', group: 'Assertions', defaults: { type: 'assertText', selector: '', text: '' } },
  { type: 'capture', label: 'Capture checkpoint', group: 'Capture', defaults: { type: 'capture', key: 'checkpoint', fullPage: false, mask: [] } },
  { type: 'customJs', label: 'Custom JavaScript', group: 'Advanced', defaults: { type: 'customJs', code: '// runs inside run({ page, ... })' } },
];
