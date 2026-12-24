import { describe, expect, it } from 'vitest';
import { STYLE_PROPS, type PageSnapshot, type SnapNode } from '../src/server/capture/snapshot.js';
import { explain, explainUnstable, selectorOf, type PixelFacts } from '../src/server/compare/pageDiff.js';

type Spec = Partial<Omit<SnapNode, 'p' | 's' | 'nth'>> & { tag: string; css?: Partial<Record<(typeof STYLE_PROPS)[number], string>>; kids?: Spec[] };

/** Builds a snapshot from a nested description. */
function page(root: Spec): PageSnapshot {
  const s: PageSnapshot = { nodes: [], styles: [], truncated: false };
  const visit = (spec: Spec, p: number, nth: number) => {
    const { css, kids = [], ...n } = spec;
    s.styles.push(STYLE_PROPS.map((k) => css?.[k] ?? 'initial'));
    const me = s.nodes.push({ x: 0, y: 0, w: 100, h: 20, ...n, p, nth, s: s.styles.length - 1 }) - 1;
    const seen: Record<string, number> = {};
    for (const k of kids) visit(k, me, (seen[k.tag] = (seen[k.tag] ?? 0) + 1));
  };
  visit(root, -1, 1);
  return s;
}
const all = { x: 0, y: 0, width: 1000, height: 1000 };
const facts = (over: Partial<PixelFacts> = {}): PixelFacts => ({
  regions: [all], mismatchPct: 5, alignment: null, current: { width: 1000, height: 1000 }, reference: { width: 1000, height: 1000 }, ...over,
});
const body = (...kids: Spec[]): Spec => ({ tag: 'body', w: 1000, h: 1000, kids });
const summary = (r: ReturnType<typeof explain>) => r.explanation.changes.map((c) => `${c.kind} ${c.element}: ${c.detail}`);

describe('explaining a difference by the elements of the page', () => {
  it('names a changed text, and the element and component it is in', () => {
    const make = (text: string) => page(body({ tag: 'header', cls: 'site', kids: [{ tag: 'p', cls: 'banner', text }] }));
    const r = explain(make('Free shipping'), make('Spring sale'), facts());
    expect(summary(r)).toEqual(['text p.banner: text changed from “Free shipping” to “Spring sale”']);
    expect(r).toMatchObject({ severity: 'medium', component: 'header.site', explanation: { regions: [0], invisible: 0 } });
  });

  it('reports one inserted element and one shift, not every element below it', () => {
    const rows = (from: number) => Array.from({ length: 6 }, (_, i) => ({ tag: 'article', cls: 'card', text: `Card ${i}`, y: from + i * 30, h: 30 }));
    const r = explain(page(body(...rows(0))), page(body(...rows(0).slice(0, 2), { tag: 'aside', id: 'promo', text: 'New', y: 60, h: 50 }, ...rows(50).slice(2))), facts());
    expect(summary(r)).toEqual(['added aside#promo: added: “New”', 'moved article.card: moved 50 px down, together with 3 more after it']);
  });

  it('does not report children that only moved along with their container', () => {
    const make = (y: number) => page(body({ tag: 'section', id: 'box', y, h: 100, kids: [{ tag: 'p', y: y + 10, text: 'a' }, { tag: 'p', y: y + 40, text: 'b' }] }));
    expect(summary(explain(make(0), make(25), facts()))).toEqual(['moved section#box: moved 25 px down']);
  });

  it('reports an inherited colour where it starts, and a container that grew by what grew in it', () => {
    const make = (color: string, h: number) => page(body({ tag: 'main', h, css: { color }, kids: [{ tag: 'p', css: { color }, text: 'x', h: 20 }, { tag: 'img', src: 'https://x/a.png', y: 20, h: h - 20, css: { color } }] }));
    const r = explain(make('red', 100), make('blue', 140), facts());
    expect(summary(r)).toEqual(['style main: color red → blue', 'resized img: resized from 100×80 to 100×120']);
    expect(r.explanation.changes[0].styles).toEqual([{ property: 'color', from: 'red', to: 'blue' }]);
  });

  it('mentions the colour of a border only where there is one', () => {
    const make = (color: string, width: string) => page(body({ tag: 'p', text: 'x', css: { color, 'border-color': color, 'border-width': width } }));
    expect(summary(explain(make('red', '0px'), make('blue', '0px'), facts()))).toEqual(['style p: color red → blue']);
    expect(summary(explain(make('red', '1px'), make('blue', '1px'), facts()))).toEqual(['style p: color red → blue, border-color red → blue']);
  });

  it('rates a removed control as high and says so, also when it is inside something else', () => {
    const r = explain(page(body({ tag: 'div', cls: 'bar', kids: [{ tag: 'button', test: ['data-testid', 'pay'], text: 'Pay' }] })), page(body()), facts());
    expect(r.severity).toBe('high');
    expect(r.explanation.reason).toContain('control or heading was removed');
    expect(summary(r)).toEqual(['removed div.bar: removed: “Pay”']);
  });

  it('treats elements with different test ids as different elements, but not generated ids', () => {
    const one = (n: Partial<Spec>) => page(body({ tag: 'button', text: 'Go', ...n }));
    expect(explain(one({ test: ['data-testid', 'pay'] }), one({ test: ['data-testid', 'cancel'], text: 'Stop' }), facts()).explanation.changes.map((c) => c.kind).sort()).toEqual(['added', 'removed']);
    expect(summary(explain(one({ id: 'field-17' }), one({ id: 'field-18', text: 'Stop' }), facts()))).toEqual(['text button#field-18: text changed from “Go” to “Stop”']);
  });

  it('counts differences without changed pixels, and says when pixels changed without a difference in the page', () => {
    const make = (text: string) => page(body({ tag: 'p', y: 500, text }, { tag: 'canvas', id: 'chart', y: 0, h: 100 }));
    const r = explain(make('a'), make('b'), facts({ regions: [{ x: 8, y: 8, width: 16, height: 16 }], mismatchPct: 0.01 }));
    expect(summary(r)).toEqual(['rendering canvas#chart: the content of this canvas looks different']);
    expect(r).toMatchObject({ severity: 'low', explanation: { invisible: 1, regions: [0] } });
  });

  it('places elements correctly when a section was inserted above them', () => {
    const reference = page(body({ tag: 'p', id: 'a', y: 0, text: 'top' }, { tag: 'p', id: 'b', y: 100, text: 'old' }));
    const current = page(body({ tag: 'p', id: 'a', y: 0, text: 'top' }, { tag: 'p', id: 'b', y: 300, text: 'new' }));
    // Row 50 on: 200 rows only the current image has. The text sits at 300 in both once they are lined up.
    const r = explain(reference, current, facts({ alignment: { y: 50, height: 200, kind: 'added' }, regions: [{ x: 0, y: 296, width: 40, height: 24 }] }));
    expect(r.explanation.changes[0]).toMatchObject({ kind: 'text', element: 'p#b', box: { y: 300 } });
  });

  it('gives the same answer every time and stays fast on a large page', () => {
    const many = (n: number, extra: number) => page(body(...Array.from({ length: n }, (_, i) => ({ tag: 'li', cls: 'row', text: `row ${i + (i > n / 2 ? extra : 0)}`, y: i * 20 }))));
    const [a, b] = [many(2900, 0), many(2900, 1)];
    const started = performance.now();
    const first = explain(a, b, facts());
    expect(performance.now() - started).toBeLessThan(1500);
    expect(explain(a, b, facts())).toEqual(first);
    expect(first.explanation.changes.length).toBeLessThanOrEqual(40);
  });
});

describe('explaining a page that does not settle', () => {
  it('names the text that keeps changing, with a selector that matches only that element', () => {
    const make = (time: string) => page(body({ tag: 'p', cls: 'note', text: 'x' }, { tag: 'p', cls: 'note', y: 40, kids: [{ tag: 'span', cls: 'clock', y: 40, text: time }] }));
    expect(explainUnstable(make('10:00'), make('10:01'), [{ x: 0, y: 40, width: 50, height: 16 }])).toEqual([
      { element: 'span.clock', selector: 'span.clock', cause: 'its text changed from “10:00” to “10:01”', box: { x: 0, y: 40, width: 100, height: 20 } }]);
  });

  it('does not name the element around one that is already named', () => {
    const make = (time: string) => page(body({ tag: 'p', y: 40, w: 1000, kids: [{ tag: 'span', cls: 'clock', y: 40, text: time }] }));
    // The text was wider in one of the frames than the box is now.
    expect(explainUnstable(make('1'), make('2'), [{ x: 0, y: 40, width: 50, height: 16 }, { x: 160, y: 40, width: 16, height: 16 }]).map((u) => u.element)).toEqual(['span.clock']);
  });

  it('names a video by its position when only pixels change, and nothing outside the changing area', () => {
    const s = page(body({ tag: 'video', y: 0, h: 50 }, { tag: 'video', y: 50, h: 50 }));
    expect(explainUnstable(s, s, [{ x: 0, y: 56, width: 16, height: 16 }])).toMatchObject([{ selector: 'body > video:nth-of-type(2)', cause: 'a video is playing' }]);
  });

  it('prefers an id or a test id for the selector', () => {
    const s = page(body({ tag: 'div', id: 'ad' }, { tag: 'div', test: ['data-cy', 'x"y'] }, { tag: 'div' }));
    expect([1, 2, 3].map((i) => selectorOf(s, i))).toEqual(['#ad', '[data-cy="x\\"y"]', 'body > div:nth-of-type(3)']);
  });
});
