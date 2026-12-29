import { STEP_CATALOG, type Step, type StepType } from '../../shared/steps';
import type { ScenarioTable } from '../../shared/table';

/** Types and tables of the scenario studio. */
export interface ScenarioRef { id: string; name: string; script_path: string; tags: string[]; viewports: string[]; start_group: string | null;
  /** How many rows its table has, null without one, and the tags of those rows. */
  rows: number | null; row_tags: string[] }
export interface ProjectContext {
  projectId: string;
  stepGroups: Record<string, Step[]>;
  environments: Record<string, { baseUrl: string }>;
  viewports: Record<string, { width: number; height: number }>;
  authProfiles: Record<string, { loginUrl: string }>;
  env: Record<string, string>;
}

export interface Spec { name: string; tags: string[]; viewports: string[]; steps: Step[] }
export type Tab = 'builder' | 'code' | 'revisions';
export interface Revision { revision: number; mode: string; sha256: string; actor: string; comment: string; created_at: string }
export interface RefHead { id: string; key: string; viewport: string; current_revision: number; current_sha256: string | null }
export interface ScriptResponse { scriptPath: string; content: string; mode: 'visual' | 'code'; reason?: string; spec?: Spec; table: ScenarioTable | null }

type FieldKind = 'text' | 'number' | 'textarea' | 'list' | 'bool' | 'profile' | 'choice' | 'group';
export interface Field {
  key: string; label: string; kind: FieldKind; hint?: string; placeholder?: string;
  /** Empty input removes the value instead of storing an empty string. */
  optional?: boolean;
  /** A CSS selector (or a list of them): offers picking from the live page and checks matches. */
  selector?: boolean;
  /** Values for a 'choice' field: [value, label]. */
  options?: [string, string][];
}

export const FIELDS: Partial<Record<StepType, Field[]>> = {
  navigate: [{ key: 'url', label: 'URL', kind: 'text', placeholder: '{{baseUrl}}/', hint: 'Path starting with / uses the environment base URL. {{env.NAME}} is allowed.' }],
  click: [{ key: 'selector', label: 'Selector', kind: 'text', selector: true, placeholder: '[data-testid="checkout"]', hint: 'Prefer data-testid, e.g. [data-testid="checkout"]' }],
  type: [
    { key: 'selector', label: 'Selector', kind: 'text', selector: true, placeholder: 'input[name="email"]' },
    { key: 'text', label: 'Text', kind: 'text', hint: 'Sets the field value. {{env.NAME}} resolves at run time.' },
  ],
  select: [{ key: 'selector', label: 'Select element', kind: 'text', selector: true, placeholder: 'select[name="size"]' }, { key: 'value', label: 'Option value', kind: 'text' }],
  hover: [{ key: 'selector', label: 'Selector', kind: 'text', selector: true }],
  press: [{ key: 'key', label: 'Key', kind: 'text', hint: 'e.g. Enter, Tab, Escape, ArrowDown' }],
  scroll: [
    { key: 'selector', label: 'Element (optional)', kind: 'text', selector: true, optional: true, hint: 'Leave empty to scroll the window to x/y' },
    { key: 'x', label: 'X', kind: 'number', placeholder: '0' }, { key: 'y', label: 'Y', kind: 'number', placeholder: '0' },
  ],
  waitForSelector: [{ key: 'selector', label: 'Selector', kind: 'text', selector: true }, { key: 'timeoutMs', label: 'Timeout (ms)', kind: 'number', placeholder: '15000' }],
  waitForState: [
    { key: 'expression', label: 'JavaScript expression (true when ready)', kind: 'textarea', hint: 'e.g. window.__appReady === true' },
    { key: 'timeoutMs', label: 'Timeout (ms)', kind: 'number', placeholder: '15000' },
  ],
  waitForReady: [{ key: 'waitFor', label: 'Required selectors (one per line)', kind: 'list', selector: true }],
  authenticate: [{ key: 'profile', label: 'Sign-in profile', kind: 'profile' }],
  mockResponse: [
    { key: 'urlIncludes', label: 'URL contains', kind: 'text' },
    { key: 'status', label: 'Status', kind: 'number', placeholder: '200' },
    { key: 'contentType', label: 'Content type', kind: 'text' },
    { key: 'body', label: 'Body', kind: 'textarea' },
  ],
  mask: [{ key: 'selectors', label: 'Selectors to mask (one per line)', kind: 'list', selector: true }],
  assertVisible: [{ key: 'selector', label: 'Selector', kind: 'text', selector: true }],
  assertText: [{ key: 'selector', label: 'Selector', kind: 'text', selector: true }, { key: 'text', label: 'Must contain', kind: 'text' }],
  capture: [
    { key: 'key', label: 'Checkpoint key', kind: 'text', hint: 'Names the reference. If you change it, the references follow when you save.' },
    { key: 'fullPage', label: 'Full page', kind: 'bool' },
    { key: 'element', label: 'Element only (optional selector)', kind: 'text', selector: true, optional: true },
    { key: 'mask', label: 'Mask selectors (one per line)', kind: 'list', selector: true },
  ],
  customJs: [{ key: 'code', label: 'JavaScript (runs inside run())', kind: 'textarea', hint: 'Has page, capture, actions, baseUrl, env, viewport and log, as in a hand-written script.' }],
  check: [
    { key: 'selector', label: 'Checkbox or radio', kind: 'text', selector: true, placeholder: 'input[name="terms"]' },
    { key: 'checked', label: 'Ticked (untick to uncheck)', kind: 'bool', hint: 'Clicks only when the box is not already in this state.' },
  ],
  wait: [{ key: 'ms', label: 'Milliseconds', kind: 'number', placeholder: '500',
    hint: 'Prefer "Wait for element" or "Wait for application state": a fixed pause slows every run and can still be too short on a slow day.' }],
  setCookie: [
    { key: 'name', label: 'Name', kind: 'text' },
    { key: 'value', label: 'Value', kind: 'text', hint: 'Set for the environment address. {{env.NAME}} is allowed. Takes effect on the next page load.' },
  ],
  setStorage: [
    { key: 'storage', label: 'Storage', kind: 'choice', options: [['local', 'localStorage'], ['session', 'sessionStorage']] },
    { key: 'key', label: 'Key', kind: 'text' },
    { key: 'value', label: 'Value', kind: 'textarea', hint: 'Needs a page from the site to be open (navigate first). Navigate again if the app reads it only when it starts.' },
  ],
  assertUrl: [
    { key: 'includes', label: 'URL contains', kind: 'text', placeholder: '/checkout', hint: '{{baseUrl}} and {{env.NAME}} are allowed. Waits up to the timeout for the URL to change.' },
    { key: 'timeoutMs', label: 'Timeout (ms)', kind: 'number', placeholder: '5000' },
  ],
  useGroup: [{ key: 'group', label: 'Step group', kind: 'group', hint: 'Linked: when the group is saved again, scenarios that use it are rewritten with its new steps.' }],
};

export const catalogFor = (type: StepType) => STEP_CATALOG.find((c) => c.type === type)!;

export const SHORTCUTS = '↑↓ select · Shift/Ctrl+click or Shift+↑↓ select several · Alt+↑↓ move · Ctrl+D duplicate · Del delete · Ctrl+/ disable · Ctrl+Z undo · / add step · Enter edit';

export const DEFAULT_SPEC = (name: string): Spec => ({ name, tags: [], viewports: ['desktop'], steps: [] });

// Client-only step ids keep list rows and the selection stable across reorders and undo. They are never sent to the server.
export type Tagged = Step & { _id?: number };
let nextStepId = 1;
export const tag = (s: Step): Step => {
  const copy = JSON.parse(JSON.stringify(s)) as Tagged;
  copy._id = nextStepId++;
  return copy;
};
export const idOf = (s: Step) => (s as Tagged)._id as number;
export const strip = (s: Step): Step => { const { _id: _ignored, ...rest } = s as Tagged; return rest as Step; };
export const cleanSpec = (s: Spec): Spec => ({ ...s, steps: s.steps.map(strip) });

export const isEditable = (t: EventTarget | null) =>
  t instanceof HTMLElement && (t.isContentEditable || !!t.closest('input, textarea, select, .monaco-editor'));

/** One-line description of a step for the list. */
export function summary(st: Step): string {
  const cat = catalogFor(st.type).label;
  const sel = (s: string | undefined) => s || '…';
  switch (st.type) {
    case 'navigate': return `${cat}: ${st.url}`;
    case 'click': case 'hover': case 'assertVisible': return `${cat}: ${sel(st.selector)}`;
    case 'waitForSelector': return `${cat}: ${sel(st.selector)}`;
    case 'type': return `${cat}: ${sel(st.selector)} = "${st.text}"`;
    case 'select': return `${cat}: ${sel(st.selector)} = "${st.value}"`;
    case 'press': return `${cat}: ${st.key}`;
    case 'scroll': return st.selector ? `${cat}: ${st.selector}` : `${cat}: x=${st.x ?? 0}, y=${st.y ?? 0}`;
    case 'waitForState': return `${cat}: ${st.expression}`;
    case 'waitForReady': return st.waitFor?.length ? `${cat}: ${st.waitFor.join(', ')}` : cat;
    case 'authenticate': return `${cat}: ${st.profile}`;
    case 'mockResponse': return `${cat}: ${st.urlIncludes} → ${st.status ?? 200}`;
    case 'mask': return `${cat}: ${st.selectors.join(', ')}`;
    case 'assertText': return `${cat}: ${sel(st.selector)} contains "${st.text}"`;
    case 'capture': return `${cat}: ${st.key}${st.fullPage ? ' (full page)' : ''}${st.element ? ` of ${st.element}` : ''}`;
    case 'customJs': {
      const first = st.code.split('\n').map((l) => l.trim()).find(Boolean);
      return first ? `${cat}: ${first}` : cat;
    }
    case 'check': return `${st.checked === false ? 'Uncheck' : 'Check'}: ${sel(st.selector)}`;
    case 'wait': return `${cat}: ${st.ms ?? 500} ms`;
    case 'setCookie': return `${cat}: ${st.name || '…'}`;
    case 'setStorage': return `${cat}: ${st.storage ?? 'local'}Storage.${st.key || '…'}`;
    case 'assertUrl': return `${cat}: ${st.includes || '…'}`;
    case 'useGroup': return `Use group: ${st.group || '…'} (linked)`;
  }
}
