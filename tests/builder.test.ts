import { describe, expect, it } from 'vitest';
import { compileSteps, readScript, toExpr } from '../src/server/scripts/builder.js';
import { ScenarioStepsSchema } from '../src/shared/steps.js';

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
});
