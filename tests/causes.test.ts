import { describe, expect, it } from 'vitest';
import { groupFailures, normalize, type Evidence } from '../src/shared/causes.js';

const bad = (id: string, error: string, diagnostics: Evidence['diagnostics'] = {}): Evidence => ({ id, failed: true, status: 'script_failure', error, diagnostics });
const good = (id: string, diagnostics: Evidence['diagnostics'] = {}): Evidence => ({ id, failed: false, status: 'done', error: null, diagnostics });

describe('failures with the same cause', () => {
  it('sees through numbers, ids, hosts and queries, but not through status codes and names', () => {
    expect(normalize('GET http://a.test:81/api/items/42?t=9 500')).toBe(normalize('GET https://b.test/api/items/7 500'));
    expect(normalize('GET http://a.test/api 500')).not.toBe(normalize('GET http://a.test/api 404'));
    expect(normalize('404 http://a.test/x')).not.toBe(normalize('500 http://a.test/x'));
    expect(normalize('waiting for selector `.cart` failed: 5000ms exceeded')).toBe(normalize('waiting for selector `.cart` failed: 9000ms exceeded'));
    expect(normalize('waiting for `.cart`')).not.toBe(normalize('waiting for `.menu`'));
  });

  it('finds the request behind different messages', () => {
    const api = { failedRequests: ['GET http://shop.test/api/products?page=1 500'] };
    const [c, ...rest] = groupFailures([bad('1', 'waiting for .list failed', api), bad('2', 'waiting for .cart failed', { failedRequests: ['GET http://shop.test/api/products?page=2 500'] }), bad('3', 'no price', api), good('4')]);
    expect(c).toMatchObject({ kind: 'request', items: ['1', '2', '3'], text: 'GET http://shop.test/api/products?page=1 500' });
    expect(rest).toEqual([]);
  });

  it('does not blame what also happens in scenarios that work', () => {
    const noise = { failedRequests: ['GET http://shop.test/favicon.ico 404'], pageErrors: ['TypeError: ads'] };
    const causes = groupFailures([bad('1', 'no .list', noise), bad('2', 'no .cart', noise), good('3', noise)]);
    expect(causes.map((c) => [c.kind, c.items])).toEqual([['error', ['1']], ['error', ['2']]]);
  });

  it('does not blame a clue only one failure has, and puts every failure in exactly one group', () => {
    const causes = groupFailures([
      bad('1', 'browser crashed or disconnected'), bad('2', 'browser crashed or disconnected'), bad('3', 'boom', { pageErrors: ['Error: only here'] }),
      bad('4', 'a', { pageErrors: ['Error: x\n  at y'], pageHttpErrors: ['503 http://shop.test/'] }), bad('5', 'b', { pageErrors: ['Error: x\n  at z'], pageHttpErrors: ['503 http://shop.test/'] }), bad('6', 'c', { pageErrors: ['Error: x'] }),
    ]);
    expect(causes.map((c) => [c.kind, c.text, c.items])).toEqual([
      ['exception', 'Error: x', ['4', '5', '6']], ['error', 'browser crashed or disconnected', ['1', '2']], ['error', 'boom', ['3']]]);
    expect(causes.flatMap((c) => c.items).sort()).toEqual(['1', '2', '3', '4', '5', '6']);
  });

  it('prefers the refused page over what follows from it, and copes with missing details', () => {
    const d = { pageHttpErrors: ['503 http://shop.test/'], pageErrors: ['Error: x'] };
    expect(groupFailures([bad('1', 'a', d), bad('2', 'b', d)])[0]).toMatchObject({ kind: 'http' });
    expect(groupFailures([{ id: '1', failed: true, status: 'infra_failure', error: null, diagnostics: null }])).toMatchObject([{ kind: 'error', text: 'infra_failure', items: ['1'] }]);
    expect(groupFailures([good('1')])).toEqual([]);
  });
});
