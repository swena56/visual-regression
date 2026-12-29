import { createHash } from 'node:crypto';
import { ZodError } from 'zod';
import { expandGroups, ScenarioStepsSchema, type ScenarioSteps, type Step } from '../../shared/steps.js';
import { codeUsesRow, usesRow } from '../../shared/table.js';

/**
 * Compiles visual steps into a plain ES module and reads them back.
 *
 * The generated file carries its own step model in a header, plus a hash of the body. On read:
 *   - header present, hash matches  -> visual (the builder owns this file)
 *   - header present, hash differs  -> someone edited the code; the builder is read-only
 *   - no header                     -> hand-written code
 * Custom code is never silently discarded: regenerating from the builder is an explicit action.
 */
export const BUILDER_HEADER = '// @vr-builder v1';

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

/** Resolves `{{baseUrl}}`, `{{env.NAME}}` and `{{row.column}}` placeholders into a JavaScript template literal. */
export function toExpr(value: string, placeholders = /\{\{(baseUrl|(?:env|row)\.[A-Za-z_][A-Za-z0-9_]*)\}\}/g): string {
  const re = new RegExp(placeholders);
  let out = '`';
  let last = 0;
  let m: RegExpExecArray | null;
  const escape = (s: string) => s.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
  while ((m = re.exec(value))) {
    out += escape(value.slice(last, m.index));
    out += m[1] === 'baseUrl' ? '${baseUrl}' : `\${${m[1].slice(0, 3)}[${JSON.stringify(m[1].slice(4))}]}`;
    last = m.index + m[0].length;
  }
  out += escape(value.slice(last));
  return out + '`';
}

const j = (v: unknown) => JSON.stringify(v);
/** A selector or text that is taken as it is, except for values of the scenario's table. */
const q = (v: string) => (usesRow(v) ? toExpr(v, /\{\{(row\.[A-Za-z_][A-Za-z0-9_]*)\}\}/g) : j(v));
const list = (v: string[]) => (v.some(usesRow) ? `[${v.map(q).join(', ')}]` : j(v));

const stepUsesRow = (step: Step) => step.type !== 'customJs' && Object.entries(step).some(([k, v]) => k !== 'note' && (Array.isArray(v) ? v.some(usesRow) : typeof v === 'string' && usesRow(v)));

/** Whether a step runs (and so needs `log` when optional). Disabled steps are written as comments. */
const runs = (step: Step) => !step.disabled;

/** `label` is the step number shown in comments and logs: "3", or "3.2" for the second step of a linked group. */
function compileStep(step: Step, label: string): string {
  const head = `    // step ${label}: ${step.type}${step.note ? ` - ${step.note}` : ''}`;
  let body: string;
  switch (step.type) {
    case 'navigate': {
      const url = step.url.startsWith('/') ? `{{baseUrl}}${step.url}` : step.url;
      body = `await page.goto(${toExpr(url)}, { waitUntil: 'domcontentloaded' });`;
      break;
    }
    case 'click': body = `await page.locator(${q(step.selector)}).click();`; break;
    case 'type': body = `await page.locator(${q(step.selector)}).fill(${toExpr(step.text)});`; break;
    case 'select': body = `await page.select(${q(step.selector)}, ${toExpr(step.value)});`; break;
    case 'hover': body = `await page.locator(${q(step.selector)}).hover();`; break;
    case 'press': body = `await page.keyboard.press(${j(step.key)});`; break;
    case 'scroll':
      body = step.selector
        ? `await page.$eval(${q(step.selector)}, (el) => el.scrollIntoView({ block: 'center' }));`
        : `await page.evaluate((x, y) => window.scrollTo(x, y), ${step.x}, ${step.y});`;
      break;
    case 'waitForSelector': body = `await page.waitForSelector(${q(step.selector)}, { visible: true, timeout: ${step.timeoutMs} });`; break;
    case 'waitForState': body = `await page.waitForFunction(${q(step.expression)}, { timeout: ${step.timeoutMs} });`; break;
    case 'waitForReady': body = `await actions.waitForReady({ waitFor: ${list(step.waitFor)} });`; break;
    case 'authenticate': body = `await actions.login(${j(step.profile)});`; break;
    case 'mockResponse':
      body = `await actions.mockResponse({ urlIncludes: ${q(step.urlIncludes)}, status: ${step.status}, contentType: ${j(step.contentType)}, body: ${q(step.body)} });`;
      break;
    case 'mask': body = `await actions.mask(${list(step.selectors)});`; break;
    case 'assertVisible': body = `await page.waitForSelector(${q(step.selector)}, { visible: true, timeout: 15000 });`; break;
    case 'assertText':
      body = `{\n      const text = await page.$eval(${q(step.selector)}, (el) => el.textContent ?? '');\n`
        + `      if (!text.includes(${q(step.text)})) throw new Error(${q(`assertText failed for ${step.selector}: expected to contain `)} + ${q(step.text)});\n    }`;
      break;
    case 'capture': {
      const opts: string[] = [];
      if (step.fullPage) opts.push('fullPage: true');
      if (step.element) opts.push(`element: ${q(step.element)}`);
      if (step.mask.length) opts.push(`mask: ${list(step.mask)}`);
      body = `await capture(${j(step.key)}${opts.length ? `, { ${opts.join(', ')} }` : ''});`;
      break;
    }
    case 'customJs': {
      const code = step.code.split('\n').map((l) => `    ${l}`).join('\n');
      body = `// custom code\n${code}`;
      break;
    }
    case 'check':
      // Clicks only when the state differs, so running it twice leaves the box as asked.
      body = `{\n      const box = await page.waitForSelector(${q(step.selector)}, { visible: true, timeout: 15000 });\n`
        + `      if ((await box.evaluate((el) => el.checked === true)) !== ${step.checked}) await box.click();\n    }`;
      break;
    case 'wait': body = `await new Promise((resolve) => setTimeout(resolve, ${step.ms}));`; break;
    case 'setCookie': body = `await page.setCookie({ name: ${j(step.name)}, value: ${toExpr(step.value)}, url: baseUrl });`; break;
    case 'setStorage':
      body = `await page.evaluate((k, v) => window.${step.storage}Storage.setItem(k, v), ${j(step.key)}, ${toExpr(step.value)});`;
      break;
    case 'assertUrl':
      body = `{\n      const expected = ${toExpr(step.includes)};\n`
        + `      await page.waitForFunction((s) => location.href.includes(s), { timeout: ${step.timeoutMs} }, expected)\n`
        + `        .catch(() => { throw new Error(\`assertUrl failed: \${page.url()} does not contain \${expected}\`); });\n    }`;
      break;
    case 'useGroup':
      // Only reached for a disabled group step; enabled ones are expanded by compileBody.
      body = `// steps of group ${j(step.group)}`;
      break;
  }
  if (!runs(step)) {
    // Kept in the file (commented out) so the generated code still shows what the step would do.
    const commented = body.split('\n').map((l) => `// ${l.trimStart()}`).join('\n    ');
    return `${head} (disabled, skipped)\n    ${commented}`;
  }
  if ('optional' in step && step.optional) {
    // Optional: a failure is logged and the scenario carries on with the next step.
    const inner = body.split('\n').map((l) => `  ${l}`).join('\n');
    return `${head} (optional)\n    try {\n      ${inner.trimStart()}\n    } catch (err) {\n      log(${j(`optional step ${label} (${step.type}) skipped: `)} + (err instanceof Error ? err.message : String(err)));\n    }`;
  }
  return `${head}\n    ${body}`;
}

/**
 * Builds the module body (everything after the header lines). Linked groups (useGroup steps) are
 * written out with the group's current steps; the header's step model keeps only the link. `columns` are those of the
 * scenario's table, null when it has none. Without them, the steps' use of a table is not checked.
 */
export function compileBody(spec: ScenarioSteps, importPath: string, groups: Record<string, readonly Step[]> = {}, columns?: readonly string[] | null): string {
  const { steps: expanded, problems } = expandGroups(spec.steps, groups, columns);
  if (problems.length) {
    throw new ZodError(problems.map((p) => ({ code: 'custom' as const, path: ['steps', p.index, p.field], message: p.message })));
  }
  const parts: string[] = [];
  const counters = new Map<number, number>();
  spec.steps.forEach((step, index) => {
    if (step.type !== 'useGroup' || step.disabled) { parts.push(compileStep(step, String(index + 1))); return; }
    const inner = expanded.filter((e) => e.from?.index === index).map((e) => {
      const n = (counters.get(index) ?? 0) + 1;
      counters.set(index, n);
      return compileStep(e.step, `${index + 1}.${n}`);
    });
    parts.push([`    // step ${index + 1}: use group ${j(step.group)}${step.note ? ` - ${step.note}` : ''} (linked: rewritten when the group is saved)`, ...inner].join('\n'));
  });
  const running = expanded.map((e) => e.step).filter(runs);
  const extras: string[] = [];
  // Custom code may use anything a hand-written script gets; other scripts destructure only what they need.
  const custom = running.some((st) => st.type === 'customJs');
  if (custom) extras.push('viewport');
  if (custom || running.some((st) => 'optional' in st && st.optional)) extras.push('log');
  // Custom code only gets it when there is a table: without one, it uses the name for something of its own.
  if (running.some((st) => stepUsesRow(st) || (columns && st.type === 'customJs' && codeUsesRow(st.code)))) extras.push('row');
  const steps = parts.join('\n\n');
  return [
    `import { defineScenario } from ${j(importPath)};`,
    '',
    '// Generated by the visual scenario builder. Edits made here will switch the scenario to custom code.',
    'export default defineScenario({',
    `  name: ${j(spec.name)},`,
    `  tags: ${j(spec.tags)},`,
    `  viewports: ${j(spec.viewports)},`,
    `  async run({ page, capture, actions, baseUrl, env${extras.map((x) => `, ${x}`).join('')} }) {`,
    steps || '    // no steps yet',
    '  },',
    '});',
    '',
  ].join('\n');
}

export function compileSteps(spec: ScenarioSteps, importPath: string, groups: Record<string, readonly Step[]> = {}, columns?: readonly string[] | null): string {
  const parsed = ScenarioStepsSchema.parse(spec);
  const body = compileBody(parsed, importPath, groups, columns);
  const model = Buffer.from(j(parsed), 'utf8').toString('base64');
  return `${BUILDER_HEADER}\n// @vr-steps ${model}\n// @vr-body-sha256 ${sha(body)}\n${body}`;
}

/** The step group a scenario starts with, as a module of its own. It has no imports, so it can run from any folder. */
export function compileStart(steps: readonly Step[]): string {
  return [
    '// Written from a step group. Runs before the scenario, in the same page.',
    `export default async function start({ page, capture, actions, baseUrl, env, viewport, log${steps.filter(runs).some((s) => stepUsesRow(s)) ? ', row' : ''} }) {`,
    steps.map((s, i) => compileStep(s, String(i + 1))).join('\n\n'),
    '}',
    '',
  ].join('\n');
}

/** Identifies exactly what ran: the script, and what it started with if anything. */
export function revisionOf(script: string | Buffer, start?: string): string {
  const hash = createHash('sha256').update(script);
  if (start !== undefined) hash.update('\0start\0').update(start);
  return hash.digest('hex');
}

export type ScriptReading =
  | { mode: 'visual'; spec: ScenarioSteps }
  | { mode: 'code'; reason: 'hand-written' | 'edited-after-generation' | 'unreadable-model' };

export function readScript(content: string): ScriptReading {
  if (!content.startsWith(`${BUILDER_HEADER}\n`)) return { mode: 'code', reason: 'hand-written' };
  const lines = content.split('\n');
  const modelLine = lines[1] ?? '';
  const hashLine = lines[2] ?? '';
  if (!modelLine.startsWith('// @vr-steps ') || !hashLine.startsWith('// @vr-body-sha256 ')) {
    return { mode: 'code', reason: 'unreadable-model' };
  }
  const body = lines.slice(3).join('\n');
  if (sha(body) !== hashLine.slice('// @vr-body-sha256 '.length).trim()) {
    return { mode: 'code', reason: 'edited-after-generation' };
  }
  try {
    const spec = ScenarioStepsSchema.parse(JSON.parse(Buffer.from(modelLine.slice('// @vr-steps '.length), 'base64').toString('utf8')));
    return { mode: 'visual', spec };
  } catch {
    return { mode: 'code', reason: 'unreadable-model' };
  }
}

/**
 * A generated script with a call to the global function `marker` on the comment line above every step that runs, so that the
 * steps can be followed. Line numbers stay the same. Null for a script the builder does not own.
 */
export function markSteps(content: string, marker: string): string | null {
  return readScript(content).mode === 'visual' ? markLines(content, marker) : null;
}

/** The same for code known to be generated. `prefix` tells the steps of a start script from the scenario's own. */
export function markLines(content: string, marker: string, prefix = ''): string {
  return content.split('\n').map((l) => {
    const m = /^ {4}\/\/ step (\d+(?:\.\d+)?): (.*)$/.exec(l);
    return m && !m[2].endsWith('(disabled, skipped)') ? `    await ${marker}(${j(`${prefix}${m[1]}: ${m[2].replace(/ \(linked: .*\)$/, '')}`)}); ${l.trim()}` : l;
  }).join('\n');
}

// ---------- Keeping hand-written code in the builder ----------

/** Names a script's run() receives, all of which a custom JavaScript step can use. */
const CONTEXT_NAMES = ['page', 'capture', 'actions', 'baseUrl', 'env', 'viewport', 'log', 'row'];

function skipQuoted(src: string, i: number): number {
  const q = src[i];
  for (i++; i < src.length; i++) {
    if (src[i] === '\\') { i++; continue; }
    if (src[i] === q) return i + 1;
    if (src[i] === '\n') return -1;
  }
  return -1;
}

function skipTemplate(src: string, i: number): number {
  for (i++; i < src.length; i++) {
    if (src[i] === '\\') { i++; continue; }
    if (src[i] === '`') return i + 1;
    if (src[i] === '$' && src[i + 1] === '{') {
      const end = skipBlock(src, i + 1);
      if (end < 0) return -1;
      i = end - 1;
    }
  }
  return -1;
}

function skipRegex(src: string, i: number): number {
  let inClass = false;
  for (i++; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') { i++; continue; }
    if (c === '\n') return -1;
    if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) {
      i++;
      while (/[a-z]/i.test(src[i] ?? '')) i++;
      return i;
    }
  }
  return -1;
}

/**
 * Given the index of an opening bracket, returns the index just past its matching close, or -1.
 * Skips strings, template literals (with nested ${...}), comments and regular expression literals.
 * A small scanner rather than a parser: no parser ships with the server, and scripts are plain modules.
 */
export function skipBlock(src: string, i: number): number {
  const open = src[i];
  const close = open === '(' ? ')' : open === '[' ? ']' : '}';
  // The last significant character: a "/" after an operator or opening bracket starts a regex, otherwise it divides.
  let prev = open;
  for (i++; i < src.length;) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '/' && src[i + 1] === '/') { const e = src.indexOf('\n', i); if (e < 0) return -1; i = e; continue; }
    if (c === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); if (e < 0) return -1; i = e + 2; continue; }
    let next: number;
    if (c === '"' || c === "'") next = skipQuoted(src, i);
    else if (c === '`') next = skipTemplate(src, i);
    else if (c === '/' && /[(,=:[!&|?{};+\-*%<>~^]/.test(prev)) next = skipRegex(src, i);
    else if (c === '(' || c === '[' || c === '{') next = skipBlock(src, i);
    else if (c === close) return i + 1;
    else if (c === ')' || c === ']' || c === '}') return -1;
    else { prev = c; i++; continue; }
    if (next < 0) return -1;
    i = next;
    prev = 'x';
  }
  return -1;
}

function dedent(code: string): string {
  const lines = code.replace(/\r\n/g, '\n').split('\n');
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => l.match(/^[ \t]*/)![0].length));
  return lines.map((l) => l.slice(Number.isFinite(indent) ? indent : 0)).join('\n');
}

/**
 * Reads the body of a script's `run()` so it can be kept as one custom JavaScript step. Refuses when
 * the script has code outside run() (helpers, other imports) that the step could not carry.
 */
export function extractRunBody(content: string): { code: string } | { error: string } {
  const m = /\basync\s+run\s*\(|\brun\s*:\s*async\s*(?:function\s*)?\(/.exec(content);
  if (!m) return { error: 'could not find an async run() function in the script' };
  const openParen = m.index + m[0].length - 1;
  const closeParen = skipBlock(content, openParen);
  if (closeParen < 0) return { error: 'could not read the parameters of run()' };
  const params = content.slice(openParen + 1, closeParen - 1).trim();
  let k = closeParen;
  while (/\s/.test(content[k] ?? '')) k++;
  if (content.startsWith('=>', k)) { k += 2; while (/\s/.test(content[k] ?? '')) k++; }
  if (content[k] !== '{') return { error: 'run() has no block body' };
  const end = skipBlock(content, k);
  if (end < 0) return { error: 'could not find the end of run() (unbalanced brackets?)' };

  // Anything at the top level besides the SDK import and the defineScenario call would be lost.
  const outside = (content.slice(0, m.index) + content.slice(end))
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((l) => l.replace(/\/\/.*$/, '').trim())
    .filter(Boolean);
  const lost = outside.filter((l) =>
    /^(import|const|let|var|function|async\s+function|class)\b/.test(l) && !/^import\s*\{\s*defineScenario\s*\}\s*from\s/.test(l));
  if (lost.length) {
    return { error: `the script has code outside run() that a custom JavaScript step cannot keep: ${lost.slice(0, 3).join(' | ')}` };
  }

  let code = dedent(content.slice(k + 1, end - 1));
  const plain = params.startsWith('{') && params.endsWith('}')
    && params.slice(1, -1).split(',').map((x) => x.trim()).filter(Boolean).every((x) => CONTEXT_NAMES.includes(x));
  if (params && !plain) {
    // run(ctx) or a destructuring with renames or defaults: rebuild it from the names the step receives.
    // `row` only for a script that mentions it, and without failing where the scenario has no table.
    const names = [...CONTEXT_NAMES.filter((n) => n !== 'row'), ...(/\brow\b/.test(params + code) ? ["row: typeof row === 'undefined' ? undefined : row"] : [])];
    code = `const __vrContext = { ${names.join(', ')} };\n{\n  const ${params} = __vrContext;\n${code.split('\n').map((l) => `  ${l}`).join('\n')}\n}`;
  }
  if (code.length > 20_000) return { error: 'run() is longer than one custom JavaScript step allows (20,000 characters)' };
  return { code };
}
