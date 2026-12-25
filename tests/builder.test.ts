import { describe, expect, it } from 'vitest';
import vm from 'node:vm';
import { compileSteps, extractRunBody, markSteps, readScript, toExpr } from '../src/server/scripts/builder.js';
import { linkKeyCollisions, ScenarioStepsSchema, STEP_CATALOG, specProblems, supportsOptional, uniqueCheckpointKey, withUniqueCheckpointKeys, type Step } from '../src/shared/steps.js';

const spec = {
  name: 'Checkout',
  tags: ['smoke'],
  viewports: ['desktop'],
  steps: [
    { type: 'navigate' as const, url: '/products' },
    { type: 'waitForReady' as const, waitFor: ['[data-testid="product-card"]'] },
    { type: 'mask' as const, selectors: ['.timestamp'] },
    { type: 'capture' as const, key: 'product-list', fullPage: false, mask: [] },
    { type: 'type' as const, selector: '#q', text: 'pass {{env.TOKEN}} `tick` ${x}' },
    { type: 'authenticate' as const, profile: 'default' },
    { type: 'capture' as const, key: 'after-login', fullPage: true, mask: ['.clock'] },
  ],
};

describe('visual builder compiler', () => {
  it('round-trips visual steps through the generated file', () => {
    const src = compileSteps(spec, '../../sdk/index.js');
    const read = readScript(src);
    expect(read.mode).toBe('visual');
    if (read.mode === 'visual') expect(read.spec.steps).toHaveLength(spec.steps.length);
  });

  it('marks a generated file as custom code once its body is edited', () => {
    const src = compileSteps(spec, '../../sdk/index.js');
    const edited = src.replace('await actions.waitForReady', 'await page.waitForTimeout(500); await actions.waitForReady');
    expect(readScript(edited)).toEqual({ mode: 'code', reason: 'edited-after-generation' });
  });

  it('treats hand-written scripts as code', () => {
    expect(readScript('export default {};')).toEqual({ mode: 'code', reason: 'hand-written' });
  });

  it('never writes secret values into scripts; login is resolved by name at run time', () => {
    const src = compileSteps({ ...spec, steps: [{ type: 'authenticate', profile: 'admin' }] }, '../x.js');
    expect(src).toContain('actions.login("admin")');
  });

  it('resolves placeholders as template literals with escaping', () => {
    expect(toExpr('a {{baseUrl}} b {{env.TOKEN}} `x` ${y}')).toBe('`a ${baseUrl} b ${env["TOKEN"]} \\`x\\` \\${y}`');
  });

  it('rejects duplicate checkpoint keys and invalid keys', () => {
    expect(() => ScenarioStepsSchema.parse({ name: 'x', steps: [
      { type: 'capture', key: 'a' }, { type: 'capture', key: 'a' }] })).toThrow(/duplicate/);
    expect(() => ScenarioStepsSchema.parse({ name: 'x', steps: [{ type: 'capture', key: 'bad key!' }] })).toThrow();
  });

  it('generated modules are syntactically valid JavaScript', async () => {
    const src = compileSteps(spec, '../../sdk/index.js');
    // Parse without executing: Function constructor rejects invalid syntax; an async-free wrap is enough.
    const body = src.split('\n').slice(3).join('\n').replace(/^import .*$/m, '').replace('export default', 'const __s = ');
    expect(() => new Function(body)).not.toThrow();
  });

  it('compiles optional steps into a logged try/catch, and leaves other scripts byte-for-byte unchanged', () => {
    const plain = compileSteps(spec, '../../sdk/index.js');
    expect(plain).toContain('async run({ page, capture, actions, baseUrl, env }) {');
    expect(plain).not.toContain('try {');

    const withOptional = { ...spec, steps: [{ type: 'click' as const, selector: '#cookie-accept', optional: true }, ...spec.steps] };
    const src = compileSteps(withOptional, '../../sdk/index.js');
    expect(src).toContain('async run({ page, capture, actions, baseUrl, env, log }) {');
    expect(src).toContain('// step 1: click (optional)');
    expect(src).toMatch(/try \{\n\s+await page\.locator\("#cookie-accept"\)\.click\(\);\n\s+\} catch \(err\) \{\n\s+log\("optional step 1 \(click\) skipped: "/);
    const reading = readScript(src);
    expect(reading.mode).toBe('visual');
    if (reading.mode === 'visual') expect(reading.spec.steps[0]).toMatchObject({ optional: true });
    const body = src.split('\n').slice(3).join('\n').replace(/^import .*$/m, '').replace('export default', 'const __s = ');
    expect(() => new Function(body)).not.toThrow();
  });

  it('does not allow a capture step to be optional', () => {
    const parsed = ScenarioStepsSchema.parse({ ...spec, steps: [{ type: 'capture', key: 'k', optional: true }] });
    expect(parsed.steps[0]).not.toHaveProperty('optional');
  });
});

describe('step notes and disabled steps', () => {
  const one = (step: Record<string, unknown>) => compileSteps({ ...spec, steps: [step as never] }, '../../sdk/index.js');

  it('writes a note into the step comment', () => {
    expect(one({ type: 'click', selector: '#buy', note: 'opens the cart' })).toContain('// step 1: click - opens the cart\n    await page.locator("#buy").click();');
  });

  it('rejects a note with a line break, so it cannot escape the comment', () => {
    expect(specProblems({ ...spec, steps: [{ type: 'click', selector: '#a', note: 'one\nawait evil()' }] }).steps[0]).toEqual({ note: ['one line only'] });
  });

  it('comments out a disabled step instead of running it', () => {
    const src = one({ type: 'assertText', selector: '#t', text: 'hi', disabled: true });
    expect(src).toContain('// step 1: assertText (disabled, skipped)');
    const body = src.split('\n').filter((l) => !l.trimStart().startsWith('//') && l.includes('page.$eval'));
    expect(body).toEqual([]);
    expect(readScript(src).mode).toBe('visual');
  });

  it('does not destructure log for an optional step that is disabled', () => {
    expect(one({ type: 'click', selector: '#a', optional: true, disabled: true })).not.toContain(', log }');
    expect(one({ type: 'click', selector: '#a', optional: true })).toContain(', log }');
  });

  it('compiles steps without notes or disabled flags exactly as before', () => {
    expect(one({ type: 'click', selector: '#a' })).toContain('    // step 1: click\n    await page.locator("#a").click();');
  });
});

describe('following the steps of a generated script', () => {
  it('reports each step that runs, without moving a line, and leaves hand-written code alone', () => {
    const src = compileSteps(ScenarioStepsSchema.parse({ ...spec, steps: [
      { type: 'navigate', url: '/', note: 'say "hi"' }, { type: 'wait', ms: 50, disabled: true }, { type: 'capture', key: 'end' },
    ] }), '@visual-regression/sdk');
    const marked = markSteps(src, 'mark')!;
    expect(marked.split('\n')).toHaveLength(src.split('\n').length);
    expect(marked.match(/mark\((".*?")\);/g)).toEqual(['mark("1: navigate - say \\"hi\\"");', 'mark("3: capture");']);
    // Nothing else differs.
    expect(marked.replace(/await mark\(".*"\); /g, '')).toBe(src);
    expect(markSteps(src.replace('await capture', 'await  capture'), 'mark')).toBeNull();
  });
});

describe('builder helpers', () => {
  it('knows which step types accept the optional flag', () => {
    expect(supportsOptional('click')).toBe(true);
    expect(supportsOptional('capture')).toBe(false);
    expect(supportsOptional('mockResponse')).toBe(false);
  });

  it('makes unique checkpoint keys', () => {
    const cap = (key: string) => ({ type: 'capture' as const, key, fullPage: false, mask: [] });
    expect(uniqueCheckpointKey('home', [])).toBe('home');
    expect(uniqueCheckpointKey('home', [cap('home')])).toBe('home-2');
    expect(uniqueCheckpointKey('home', [cap('home'), cap('home-2')])).toBe('home-3');
    // Duplicating "home-2" gives the next free number, not "home-2-2".
    expect(uniqueCheckpointKey('home-2', [cap('home'), cap('home-2')])).toBe('home-3');
  });

  it('groups validation problems by step and field', () => {
    const p = specProblems({
      name: '',
      tags: [],
      viewports: ['desktop'],
      steps: [
        { type: 'click', selector: '' },
        { type: 'capture', key: 'a', fullPage: false, mask: [] },
        { type: 'capture', key: 'a', fullPage: false, mask: [] },
        { type: 'waitForSelector', selector: '#x', timeoutMs: 0 },
      ],
    });
    expect(p.general).toEqual([{ field: 'name', message: 'required' }]);
    expect(p.steps[0]).toEqual({ selector: ['required'] });
    expect(p.steps[1]).toBeUndefined();
    expect(p.steps[2].key[0]).toMatch(/duplicate checkpoint key/);
    expect(Object.keys(p.steps[3])).toEqual(['timeoutMs']);
    expect(p.count).toBe(4);
  });

  it('treats an omitted number as its default', () => {
    expect(specProblems({ ...spec, steps: [{ type: 'waitForSelector', selector: '#x' }] }).count).toBe(0);
  });

  it('starts selector steps empty so they must be filled in', () => {
    const click = STEP_CATALOG.find((c) => c.type === 'click')!.defaults;
    expect(specProblems({ ...spec, steps: [click] }).steps[0]).toEqual({ selector: ['required'] });
  });
});

describe('phase 4: new step types, linked groups, keeping code', () => {
  const groups = {
    'sign in': [
      { type: 'navigate' as const, url: '/login' },
      { type: 'type' as const, selector: '#email', text: '{{env.USER}}' },
      { type: 'capture' as const, key: 'login-form', fullPage: false, mask: [] },
    ],
  };
  /** Parses (does not run) the generated module, so a syntax error fails the test. */
  const parses = (src: string) => {
    const body = src.replace(/^import .*$/m, '').replace('export default ', 'const scenario = ');
    const defineScenario = (x: unknown) => x;
    void defineScenario;
    new vm.Script(`(async () => { ${body} })`);
    return true;
  };
  const build = (steps: unknown[], g: Record<string, any> = groups) => compileSteps({ ...spec, steps: steps as never }, '../../sdk/index.js', g);

  it('compiles the new step types to valid code', () => {
    const src = build([
      { type: 'check', selector: '#terms', checked: true },
      { type: 'check', selector: '#news', checked: false },
      { type: 'wait', ms: 300 },
      { type: 'setCookie', name: 'consent', value: '{{env.CONSENT}}' },
      { type: 'setStorage', storage: 'session', key: 'tour', value: 'done' },
      { type: 'assertUrl', includes: '{{baseUrl}}/checkout' },
    ]);
    expect(parses(src)).toBe(true);
    expect(src).toContain('!== true) await box.click();');
    expect(src).toContain('!== false) await box.click();');
    expect(src).toContain('setTimeout(resolve, 300)');
    expect(src).toContain('await page.setCookie({ name: "consent", value: `${env["CONSENT"]}`, url: baseUrl });');
    expect(src).toContain('window.sessionStorage.setItem(k, v), "tour", `done`');
    expect(src).toContain('const expected = `${baseUrl}/checkout`;');
  });

  it('rejects a cookie name that would break the header', () => {
    expect(specProblems({ ...spec, steps: [{ type: 'setCookie', name: 'a b', value: '' }] }).steps[0]).toHaveProperty('name');
  });

  it('writes a linked group out with numbered sub-steps and keeps only the link in the model', () => {
    const src = build([{ type: 'navigate', url: '/' }, { type: 'useGroup', group: 'sign in' }, { type: 'capture', key: 'home', fullPage: false, mask: [] }]);
    expect(parses(src)).toBe(true);
    expect(src).toContain('// step 2: use group "sign in" (linked: rewritten when the group is saved)');
    expect(src).toContain('// step 2.1: navigate');
    expect(src).toContain('// step 2.3: capture');
    expect(src).toContain('await capture("login-form");');
    expect(src).toContain('// step 3: capture');
    const read = readScript(src);
    expect(read.mode).toBe('visual');
    if (read.mode === 'visual') expect(read.spec.steps[1]).toEqual({ type: 'useGroup', group: 'sign in' });
  });

  it('refuses a missing group and checkpoint keys that collide once groups are expanded', () => {
    const issues = (steps: unknown[]) => {
      try { build(steps); } catch (e) { return (e as { issues: { path: unknown[]; message: string }[] }).issues; }
      return [];
    };
    expect(issues([{ type: 'useGroup', group: 'nope' }])).toEqual([{ code: 'custom', path: ['steps', 0, 'group'], message: 'no step group named "nope"' }]);
    expect(issues([{ type: 'capture', key: 'login-form', fullPage: false, mask: [] }, { type: 'useGroup', group: 'sign in' }])[0].message)
      .toBe('checkpoint key "login-form" is also used by step 1');
    expect(issues([{ type: 'useGroup', group: 'sign in' }, { type: 'useGroup', group: 'sign in' }])[0].message).toMatch(/also used by step 1/);
    // The builder shows the same problems before saving.
    const p = specProblems({ ...spec, steps: [{ type: 'useGroup', group: 'nope' }] }, groups);
    expect(p.steps[0]).toEqual({ group: ['no step group named "nope"'] });
  });

  it('writes a disabled linked group as a comment and does not need the group to exist', () => {
    const src = build([{ type: 'useGroup', group: 'gone', disabled: true }], {});
    expect(src).toContain('(disabled, skipped)');
    expect(src).not.toContain('await capture');
  });

  it('gives custom code every context name a hand-written script has', () => {
    expect(build([{ type: 'customJs', code: 'log(viewport.name);' }])).toContain('async run({ page, capture, actions, baseUrl, env, viewport, log })');
  });

  it('keeps the run() body of a generated script that was edited by hand', () => {
    const edited = compileSteps(spec, '../../sdk/index.js').replace('await actions.waitForReady', 'await page.waitForTimeout(5); await actions.waitForReady');
    expect(readScript(edited).mode).toBe('code');
    const r = extractRunBody(edited);
    expect('code' in r).toBe(true);
    if (!('code' in r)) return;
    expect(r.code.startsWith('// step 1: navigate')).toBe(true);
    expect(r.code).toContain('await page.waitForTimeout(5);');
    const again = compileSteps({ ...spec, steps: [{ type: 'customJs', code: r.code }] }, '../../sdk/index.js');
    expect(parses(again)).toBe(true);
  });

  it('reads run() past braces inside strings, templates, comments and regular expressions', () => {
    const src = [
      "import { defineScenario } from './sdk/index.js';",
      'export default defineScenario({',
      "  name: 'x',",
      '  run: async (ctx) => {',
      "    const a = '}'; const b = \"{\"; // }",
      '    const c = `${ { k: 1 }.k } }`; /* } */',
      '    const d = /[}]/.test(a);',
      '    await ctx.page.goto(ctx.baseUrl);',
      '  },',
      '});',
    ].join('\n');
    const r = extractRunBody(src);
    expect(r).not.toHaveProperty('error');
    if (!('code' in r)) return;
    // run(ctx): the context object is rebuilt for the step.
    expect(r.code).toContain('const ctx = __vrContext;');
    expect(r.code).toContain('await ctx.page.goto(ctx.baseUrl);');
    expect(parses(compileSteps({ ...spec, steps: [{ type: 'customJs', code: r.code }] }, '../../sdk/index.js'))).toBe(true);
  });

  it('refuses to drop code outside run()', () => {
    const src = "import { defineScenario } from './sdk/index.js';\nimport fs from 'node:fs';\nconst helper = () => 1;\nexport default defineScenario({ name: 'x', async run({ page }) { await page.goto('/'); } });\n";
    const r = extractRunBody(src);
    expect(r).toHaveProperty('error');
    if ('error' in r) expect(r.error).toMatch(/outside run\(\)/);
  });
});

describe('problem messages', () => {
  it('reports only "required" for an empty field that also fails a format rule', () => {
    const p = specProblems({ ...spec, steps: [{ type: 'setCookie', name: '', value: '' }] });
    expect(p.steps[0]).toEqual({ name: ['required'] });
    expect(p.count).toBe(1);
  });
});

describe('inserting step groups', () => {
  const cap = (key: string): Step => ({ type: 'capture', key, fullPage: false, mask: [] } as Step);
  const groups: Record<string, Step[]> = { checkout: [cap('cart'), cap('payment')], header: [cap('nav')] };

  it('renames checkpoint keys of an inserted copy that the scenario already uses, including through links', () => {
    const existing: Step[] = [cap('cart'), { type: 'useGroup', group: 'header' } as Step];
    const { steps, renamed } = withUniqueCheckpointKeys([...groups.checkout, cap('nav'), cap('cart')], existing, groups);
    expect(steps.map((s) => (s.type === 'capture' ? s.key : s.type))).toEqual(['cart-2', 'payment', 'nav-2', 'cart-3']);
    expect(renamed).toEqual([['cart', 'cart-2'], ['nav', 'nav-2'], ['cart', 'cart-3']]);
    expect(ScenarioStepsSchema.safeParse({ name: 'x', tags: [], viewports: ['desktop'], steps: [...existing.slice(0, 1), ...steps] }).success).toBe(true);
  });

  it('leaves a copy alone when nothing collides, and reports keys a link would duplicate', () => {
    expect(withUniqueCheckpointKeys(groups.checkout, [cap('home')], groups).renamed).toEqual([]);
    expect(linkKeyCollisions(groups.checkout, [cap('payment')], groups)).toEqual(['payment']);
    expect(linkKeyCollisions(groups.checkout, [{ type: 'useGroup', group: 'checkout' } as Step], groups)).toEqual(['cart', 'payment']);
    expect(linkKeyCollisions(groups.header, [cap('home')], groups)).toEqual([]);
  });
});
