import { z } from 'zod';
import { rowProblems } from './table.js';

/**
 * Visual scenario steps. Shared by the server (validation and compilation to scripts) and the
 * client (builder UI). Values may reference `{{baseUrl}}`, `{{env.NAME}}` and, in a scenario with a table, `{{row.column}}`;
 * they are resolved at run time, never stored resolved.
 */
const selector = z.string().trim().min(1).max(500);
const timeout = z.number().int().min(100).max(120_000);
/** An optional step that fails is logged and skipped; the scenario continues. Not offered for capture steps. */
const optional = z.boolean().optional();
/**
 * Fields every step accepts. `note` is a one-line comment shown in the builder and written into the
 * generated code; a `disabled` step is kept in the scenario but skipped when it runs.
 */
/** Step group names: letters, numbers, spaces, dots, dashes and underscores. */
export const GROUP_NAME = /^[A-Za-z0-9 _.-]{1,80}$/;
/** Checkpoint keys: they name the reference and appear in lists, so they are kept short and plain. */
export const CheckpointKeySchema = z.string().trim().regex(/^[a-z0-9][a-z0-9._-]{0,79}$/i, 'use letters, digits, dot, dash or underscore');
const common = {
  note: z.string().trim().max(200).regex(/^[^\r\n]*$/, 'one line only').optional(),
  disabled: z.boolean().optional(),
};

export const StepSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('navigate'), ...common, optional, url: z.string().trim().min(1).max(2000) }),
  z.object({ type: z.literal('click'), ...common, optional, selector }),
  z.object({ type: z.literal('type'), ...common, optional, selector, text: z.string().max(2000) }),
  z.object({ type: z.literal('select'), ...common, optional, selector, value: z.string().max(500) }),
  z.object({ type: z.literal('hover'), ...common, optional, selector }),
  z.object({ type: z.literal('press'), ...common, optional, key: z.string().trim().min(1).max(40) }),
  z.object({ type: z.literal('scroll'), ...common, optional, selector: selector.optional(), x: z.number().int().default(0), y: z.number().int().default(0) }),
  z.object({ type: z.literal('waitForSelector'), ...common, optional, selector, timeoutMs: timeout.default(15_000) }),
  z.object({ type: z.literal('waitForState'), ...common, optional, expression: z.string().trim().min(1).max(2000), timeoutMs: timeout.default(15_000) }),
  z.object({ type: z.literal('waitForReady'), ...common, optional, waitFor: z.array(selector).max(20).default([]) }),
  z.object({ type: z.literal('authenticate'), ...common, optional, profile: z.string().trim().min(1).max(80) }),
  z.object({
    type: z.literal('mockResponse'), ...common,
    urlIncludes: z.string().trim().min(1).max(500),
    status: z.number().int().min(100).max(599).default(200),
    contentType: z.string().trim().min(1).max(100).default('application/json'),
    body: z.string().max(100_000).default(''),
  }),
  z.object({ type: z.literal('mask'), ...common, optional, selectors: z.array(selector).min(1).max(20) }),
  z.object({ type: z.literal('assertVisible'), ...common, optional, selector }),
  z.object({ type: z.literal('assertText'), ...common, optional, selector, text: z.string().max(2000) }),
  z.object({
    type: z.literal('capture'), ...common,
    key: CheckpointKeySchema,
    fullPage: z.boolean().default(false),
    element: selector.optional(),
    mask: z.array(selector).max(20).default([]),
  }),
  z.object({ type: z.literal('customJs'), ...common, optional, code: z.string().max(20_000) }),
  // Ticks or unticks a checkbox (or radio). Clicks only when the state differs, so it is safe to repeat.
  z.object({ type: z.literal('check'), ...common, optional, selector, checked: z.boolean().default(true) }),
  // A fixed pause. Prefer waiting for an element or state; this exists for animations with no signal.
  z.object({ type: z.literal('wait'), ...common, optional, ms: z.number().int().min(50).max(10_000).default(500) }),
  z.object({
    type: z.literal('setCookie'), ...common, optional,
    name: z.string().trim().min(1).max(200).regex(/^[^;,=\s]+$/, 'no spaces, semicolons, commas or ='),
    value: z.string().max(4000),
  }),
  z.object({
    type: z.literal('setStorage'), ...common, optional,
    storage: z.enum(['local', 'session']).default('local'),
    key: z.string().min(1).max(200),
    value: z.string().max(100_000),
  }),
  z.object({ type: z.literal('assertUrl'), ...common, optional, includes: z.string().trim().min(1).max(2000), timeoutMs: timeout.default(5000) }),
  // Linked step group: the group's current steps are written into the script when it is compiled,
  // and scenarios using a group are recompiled when the group is saved.
  z.object({ type: z.literal('useGroup'), ...common, group: z.string().regex(GROUP_NAME, 'not a valid group name') }),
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
  // Selectors start empty (not a placeholder like [data-testid="..."]) so validation flags them until filled in.
  { type: 'click', label: 'Click element', group: 'Interaction', defaults: { type: 'click', selector: '' } },
  { type: 'type', label: 'Enter text', group: 'Interaction', defaults: { type: 'type', selector: '', text: '' } },
  { type: 'select', label: 'Select option', group: 'Interaction', defaults: { type: 'select', selector: '', value: '' } },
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
  { type: 'check', label: 'Check or uncheck', group: 'Interaction', defaults: { type: 'check', selector: '', checked: true } },
  { type: 'wait', label: 'Wait fixed time', group: 'Waiting', defaults: { type: 'wait', ms: 500 } },
  { type: 'setCookie', label: 'Set cookie', group: 'Session', defaults: { type: 'setCookie', name: '', value: '' } },
  { type: 'setStorage', label: 'Set local or session storage', group: 'Session', defaults: { type: 'setStorage', storage: 'local', key: '', value: '' } },
  { type: 'assertUrl', label: 'Assert URL contains', group: 'Assertions', defaults: { type: 'assertUrl', includes: '', timeoutMs: 5000 } },
  { type: 'useGroup', label: 'Use step group (linked)', group: 'Groups', defaults: { type: 'useGroup', group: '' } },
  { type: 'customJs', label: 'Custom JavaScript', group: 'Advanced', defaults: { type: 'customJs', code: '// runs inside run({ page, ... })' } },
];

export interface ExpandedStep {
  step: Step;
  /** Set for steps that come from a linked group: the useGroup step's index and the group name. */
  from?: { index: number; group: string };
}
export interface ExpansionProblem { index: number; field: string; message: string }

/**
 * Replaces enabled useGroup steps with the group's steps. Reports a missing group, a group that itself
 * uses a group (groups do not nest), and checkpoint keys that collide once groups are expanded.
 * Disabled useGroup steps stay as they are (they compile to a comment). With `columns` (null: the scenario has no table) it also
 * reports steps that use a column which is not there.
 */
export function expandGroups(steps: readonly Step[], groups: Record<string, readonly Step[]>, columns?: readonly string[] | null): { steps: ExpandedStep[]; problems: ExpansionProblem[] } {
  const out: ExpandedStep[] = [];
  const problems: ExpansionProblem[] = [];
  const keys = new Map<string, string>();
  const claim = (key: string, owner: string, index: number, field: string) => {
    const prev = keys.get(key);
    if (prev !== undefined && prev !== owner) problems.push({ index, field, message: `checkpoint key "${key}" is also used by ${prev}` });
    else if (prev === undefined) keys.set(key, owner);
  };
  steps.forEach((step, index) => {
    if (step.type !== 'useGroup' || step.disabled) {
      out.push({ step });
      if (columns !== undefined && !step.disabled) problems.push(...rowProblems(step, columns).map((p) => ({ index, ...p })));
      if (step.type === 'capture') claim(step.key, `step ${index + 1}`, index, 'key');
      return;
    }
    const group = groups[step.group];
    if (!group) { problems.push({ index, field: 'group', message: step.group ? `no step group named "${step.group}"` : 'required' }); return; }
    if (group.some((g) => g.type === 'useGroup')) { problems.push({ index, field: 'group', message: `group "${step.group}" uses another group; groups cannot be nested` }); return; }
    for (const g of group) {
      out.push({ step: g, from: { index, group: step.group } });
      if (columns !== undefined && !g.disabled) problems.push(...rowProblems(g, columns).map((p) => ({ index, field: 'group', message: `group "${step.group}": ${p.message}` })));
      if (g.type === 'capture') claim(g.key, `step ${index + 1} (group "${step.group}")`, index, 'group');
    }
  });
  return { steps: out, problems };
}

/** Names of the groups a list of steps links to (enabled or not). */
export function groupsUsed(steps: readonly Step[]): string[] {
  return Array.from(new Set(steps.flatMap((s) => (s.type === 'useGroup' ? [s.group] : []))));
}

/** Whether a step type accepts the `optional` flag (capture and mockResponse do not). */
export function supportsOptional(type: StepType): boolean {
  const option = StepSchema.options.find((o) => o.shape.type.value === type);
  return !!option && 'optional' in option.shape;
}

/** A checkpoint key based on `base` that no capture step in `steps` uses yet: base, base-2, base-3, ... */
export function uniqueCheckpointKey(base: string, steps: readonly Step[]): string {
  const used = new Set(steps.flatMap((s) => (s.type === 'capture' ? [s.key] : [])));
  if (!used.has(base)) return base;
  const stem = base.replace(/-\d+$/, '');
  for (let n = 2; ; n++) {
    const candidate = `${stem}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
}

export interface SpecProblems {
  /** Problems with the scenario fields (name, tags, viewports) or the step list as a whole. */
  general: { field: string; message: string }[];
  /** Problems per step index, keyed by field name ('' when the problem is with the step itself). */
  steps: Record<number, Record<string, string[]>>;
  count: number;
}

/** Validates a builder spec and groups the problems by step and field, for inline display. */
export function specProblems(spec: unknown, groups?: Record<string, readonly Step[]>, columns?: readonly string[] | null): SpecProblems {
  const out: SpecProblems = { general: [], steps: {}, count: 0 };
  const r = ScenarioStepsSchema.safeParse(spec);
  if (r.success) {
    // Linked groups are checked only when the groups are known (in the builder, and when compiling).
    if (groups) {
      for (const p of expandGroups(r.data.steps, groups, columns).problems) {
        out.count++;
        const perStep = (out.steps[p.index] ??= {});
        (perStep[p.field] ??= []).push(p.message);
      }
    }
    return out;
  }
  for (const raw of r.error.issues) {
    out.count++;
    // zod's wording for an empty required string is long; the builder shows "required".
    const emptyString = raw.code === 'too_small' && raw.origin === 'string' && raw.minimum === 1;
    const missing = raw.code === 'invalid_type' && raw.message.endsWith('received undefined');
    const issue = emptyString || missing ? { ...raw, message: 'required' } : raw;
    const [head, index, field] = issue.path;
    if (head === 'steps' && typeof index === 'number') {
      const key = typeof field === 'string' ? field : '';
      const perStep = (out.steps[index] ??= {});
      (perStep[key] ??= []).push(issue.message);
    } else {
      out.general.push({ field: issue.path.join('.') || 'scenario', message: issue.message });
    }
  }
  // An empty field fails "required" and often a format rule too; only "required" helps, so keep just that.
  for (const perStep of Object.values(out.steps)) {
    for (const [field, messages] of Object.entries(perStep)) {
      if (messages.length > 1 && messages.includes('required')) {
        out.count -= messages.length - 1;
        perStep[field] = ['required'];
      }
    }
  }
  return out;
}

/**
 * Prepares a copy of a step group for insertion: any capture key that the scenario already uses (directly or
 * through a linked group) is renamed to the next free key (cart → cart-2). Returns the steps to insert and the
 * renames, so the editor can say what changed.
 */
export function withUniqueCheckpointKeys(
  newSteps: readonly Step[], existing: readonly Step[], groups: Record<string, readonly Step[]>,
): { steps: Step[]; renamed: [string, string][] } {
  const taken: Step[] = expandGroups(existing, groups).steps.map((e) => e.step);
  const renamed: [string, string][] = [];
  const steps = newSteps.map((s) => {
    if (s.type !== 'capture') return s;
    const key = uniqueCheckpointKey(s.key, taken);
    const out = key === s.key ? s : { ...s, key };
    if (key !== s.key) renamed.push([s.key, key]);
    taken.push(out);
    return out;
  });
  return { steps, renamed };
}

/** Checkpoint keys a linked group would add that the scenario already uses (directly or through another link). */
export function linkKeyCollisions(group: readonly Step[], existing: readonly Step[], groups: Record<string, readonly Step[]>): string[] {
  const used = new Set(expandGroups(existing, groups).steps.flatMap((e) => (e.step.type === 'capture' ? [e.step.key] : [])));
  return group.flatMap((s) => (s.type === 'capture' && used.has(s.key) ? [s.key] : []));
}

/**
 * The selectors a step depends on, for re-checking them on a live page. `one`: the step acts on a single
 * element, so the selector should match exactly one (with more, the first match is used, which breaks when
 * the page order changes). `some`: masks and readiness waits, where any number of matches is fine but none
 * usually means the selector is stale.
 */
export function selectorTargets(step: Step): { selector: string; expect: 'one' | 'some'; field: string }[] {
  switch (step.type) {
    case 'click': case 'type': case 'select': case 'hover': case 'check':
    case 'waitForSelector': case 'assertVisible': case 'assertText':
      return [{ selector: step.selector, expect: 'one', field: 'selector' }];
    case 'scroll':
      return step.selector ? [{ selector: step.selector, expect: 'one', field: 'selector' }] : [];
    case 'mask':
      return step.selectors.map((s) => ({ selector: s, expect: 'some' as const, field: 'selectors' }));
    case 'waitForReady':
      return step.waitFor.map((s) => ({ selector: s, expect: 'some' as const, field: 'waitFor' }));
    case 'capture':
      return [
        ...(step.element ? [{ selector: step.element, expect: 'one' as const, field: 'element' }] : []),
        ...step.mask.map((s) => ({ selector: s, expect: 'some' as const, field: 'mask' })),
      ];
    default:
      return [];
  }
}
