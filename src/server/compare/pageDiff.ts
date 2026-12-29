import type { Area, ElementChange, Explanation, Severity, UnstableElement } from '../../shared/explanation.js';
import { STYLE_PROPS, type PageSnapshot, type SnapNode } from '../capture/snapshot.js';
import type { Alignment } from './compare.js';

/*
 * Explains a pixel difference by comparing the elements of both pages. It never decides whether a capture passes: that
 * is up to the pixels alone. Everything here depends only on its input, so the same two pages always read the same.
 */

const MAX_CHANGES = 40;
/** Positions are recorded to a tenth of a pixel; less than this is not a movement anyone can see. */
const MIN_SHIFT = 0.5;
/** Above this many pairs, siblings are matched in order instead of by their longest common subsequence. */
const MAX_LCS = 250_000;

interface Tree { nodes: SnapNode[]; styles: string[][]; kids: number[][]; words: string[] }

function treeOf(s: PageSnapshot): Tree {
  const kids: number[][] = s.nodes.map(() => []);
  s.nodes.forEach((n, i) => { if (n.p >= 0) kids[n.p].push(i); });
  // All text below an element, so that a list of similar cards is matched by what the cards say.
  const words = s.nodes.map((n) => n.text ?? '');
  for (let i = s.nodes.length - 1; i > 0; i--) {
    const p = s.nodes[i].p;
    if (p >= 0) words[p] = `${words[p]} ${words[i]}`.trim().slice(0, 300);
  }
  return { nodes: s.nodes, styles: s.styles, kids, words };
}

const LANDMARKS = new Set(['header', 'nav', 'footer', 'aside', 'form', 'dialog', 'table']);
const LANDMARK_ROLES = new Set(['banner', 'navigation', 'contentinfo', 'complementary', 'form', 'dialog', 'alertdialog', 'search', 'alert', 'menu', 'tablist', 'toolbar']);
const INTERACTIVE = new Set(['a', 'button', 'input', 'select', 'textarea', 'summary']);
const INTERACTIVE_ROLES = new Set(['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'textbox', 'combobox', 'slider']);
const isKey = (n: SnapNode) => INTERACTIVE.has(n.tag) || /^h[1-6]$/.test(n.tag) || (!!n.role && INTERACTIVE_ROLES.has(n.role));

/** The element as people would write it. */
function nameOf(n: SnapNode): string {
  if (n.comp) return n.comp;
  if (n.id) return `${n.tag}#${n.id}`;
  if (n.test) return `${n.tag}[${n.test[1]}]`;
  return n.cls ? `${n.tag}.${n.cls.split(' ')[0]}` : n.tag;
}

/**
 * The part of the page an element belongs to: the nearest component, otherwise the nearest landmark, otherwise the
 * nearest element with an id or test id. The same header on ten pages has one name.
 */
function componentOf(t: Tree, index: number): string {
  let landmark: SnapNode | undefined, named: SnapNode | undefined;
  for (let i = index; i > 0; i = t.nodes[i].p) {
    const n = t.nodes[i];
    if (n.comp || n.tag.includes('-')) return nameOf(n);
    if (!landmark && (LANDMARKS.has(n.tag) || (n.role && LANDMARK_ROLES.has(n.role)))) landmark = n;
    if (!named && (n.id || n.test) && n.tag !== 'main') named = n;
  }
  return landmark ? nameOf(landmark) : named ? nameOf(named) : 'page';
}

const quote = (s: string) => `“${s.length > 60 ? `${s.slice(0, 57)}…` : s}”`;

// ---------- Matching elements of both pages ----------

/** Longest common subsequence of two lists of keys, as index pairs. Common ends are taken off first. */
function common(a: string[], b: string[]): [number, number][] {
  const out: [number, number][] = [];
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) { out.push([start, start]); start++; }
  const tail: [number, number][] = [];
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) tail.push([--endA, --endB]);
  const n = endA - start, m = endB - start;
  if (n && m && n * m <= MAX_LCS) {
    const best = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) best[i][j] = a[start + i] === b[start + j] ? best[i + 1][j + 1] + 1 : Math.max(best[i + 1][j], best[i][j + 1]);
    for (let i = 0, j = 0; i < n && j < m;) {
      if (a[start + i] === b[start + j]) out.push([start + i++, start + j++]);
      else if (best[i + 1][j] >= best[i][j + 1]) i++; else j++;
    }
  } else if (n && m) {
    let j = start;
    for (let i = start; i < endA; i++) {
      const at = b.indexOf(a[i], j);
      if (at >= 0 && at < endB) { out.push([i, at]); j = at + 1; }
    }
  }
  return [...out, ...tail.reverse()];
}

/** A name given by a person. Elements with different ones are different elements; generated ids (":r1:", "field-17") say nothing. */
const lasting = (n: SnapNode) => n.test?.[1] ?? (n.id && /^[A-Za-z_-]+$/.test(n.id) ? n.id : '');

/** Pairs the children of two matched elements, strongest evidence first. */
function pairChildren(a: Tree, b: Tree, kidsA: number[], kidsB: number[]): [number, number][] {
  const pairs: [number, number][] = [];
  let restA = kidsA, restB = kidsB;
  const take = (found: [number, number][]) => {
    if (!found.length) return;
    pairs.push(...found);
    const usedA = new Set(found.map(([x]) => x)), usedB = new Set(found.map(([, y]) => y));
    restA = restA.filter((x) => !usedA.has(x));
    restB = restB.filter((y) => !usedB.has(y));
  };
  // Ids and test ids that are unique among the siblings on both sides.
  const byIdentity = (t: Tree, list: number[]) => {
    const seen = new Map<string, number | null>();
    for (const i of list) {
      const n = t.nodes[i];
      const key = n.id ? `#${n.id}` : n.test ? `=${n.test[1]}` : null;
      if (key) seen.set(`${n.tag}${key}`, seen.has(`${n.tag}${key}`) ? null : i);
    }
    return seen;
  };
  const idsB = byIdentity(b, restB);
  take([...byIdentity(a, restA)].flatMap(([key, x]) => { const y = idsB.get(key); return x !== null && y !== undefined && y !== null ? [[x, y] as [number, number]] : []; }));
  const keys: ((t: Tree, i: number) => string)[] = [
    (t, i) => `${t.nodes[i].tag}|${t.nodes[i].cls ?? ''}|${t.nodes[i].src ?? ''}|${t.words[i]}`,
    (t, i) => `${t.nodes[i].tag}|${lasting(t.nodes[i])}|${t.nodes[i].cls ?? ''}`,
    (t, i) => `${t.nodes[i].tag}|${lasting(t.nodes[i])}`,
  ];
  for (const key of keys) {
    if (!restA.length || !restB.length) break;
    const [la, lb] = [restA, restB];
    take(common(la.map((i) => key(a, i)), lb.map((i) => key(b, i))).map(([x, y]) => [la[x], lb[y]]));
  }
  return pairs.sort((p, q) => p[1] - q[1]);
}

// ---------- Describing what differs ----------

/** A change before it is placed on the canvas. `before` and `after` are its boxes in the reference and the current image. */
interface Found extends Omit<ElementChange, 'box'> { before: Area | null; after: Area | null; key?: boolean }

const area = (n: SnapNode): Area => ({ x: n.x, y: n.y, width: n.w, height: n.h });
function union(boxes: Area[]): Area {
  const x = Math.min(...boxes.map((b) => b.x)), y = Math.min(...boxes.map((b) => b.y));
  return { x, y, width: Math.max(...boxes.map((b) => b.x + b.width)) - x, height: Math.max(...boxes.map((b) => b.y + b.height)) - y };
}
/** Where an element is seen. A wrapper without a size of its own is as large as what is in it. */
function extent(t: Tree, i: number): Area {
  const n = t.nodes[i];
  if ((n.w > 0 && n.h > 0) || !t.kids[i].length) return area(n);
  return union(t.kids[i].map((k) => extent(t, k)));
}
/** Whether an element, or something in it, is interactive or a heading. */
const holdsKey = (t: Tree, i: number): boolean => isKey(t.nodes[i]) || t.kids[i].some((k) => holdsKey(t, k));

const px = (n: number) => `${Math.round(Math.abs(n) * 10) / 10} px`;
function direction(dx: number, dy: number): string {
  return [Math.abs(dy) >= MIN_SHIFT && `${px(dy)} ${dy > 0 ? 'down' : 'up'}`, Math.abs(dx) >= MIN_SHIFT && `${px(dx)} ${dx > 0 ? 'right' : 'left'}`].filter(Boolean).join(' and ');
}

function compareTrees(a: Tree, b: Tree): Found[] {
  const out: Found[] = [];
  const styleMap = (t: Tree, i: number) => t.styles[t.nodes[i].s] ?? [];

  /** Reports the differences below a matched pair. Returns whether anything in it could have changed its height. */
  const visit = (x: number, y: number, parent: { dx: number; dy: number; dw: number; styles: Map<number, string> }): boolean => {
    const from = a.nodes[x], to = b.nodes[y];
    const start = out.length;
    const who = { element: nameOf(to), component: componentOf(b, y), before: area(from), after: area(to), key: isKey(to) };
    const dx = to.x - from.x, dy = to.y - from.y, dw = to.w - from.w, dh = to.h - from.h;

    if ((from.text ?? '') !== (to.text ?? '')) {
      out.push({ ...who, kind: 'text', detail: !from.text ? `text ${quote(to.text!)} appeared` : !to.text ? `text ${quote(from.text)} is gone` : `text changed from ${quote(from.text)} to ${quote(to.text)}` });
    }
    if ((from.src ?? '') !== (to.src ?? '')) out.push({ ...who, kind: 'image', detail: `shows another image: ${lastPart(to.src)} instead of ${lastPart(from.src)}` });

    // A colour set on the page reaches every element below; it is reported where it starts.
    const mine = new Map<number, string>();
    const [before, after] = [styleMap(a, x), styleMap(b, y)];
    const styles: { property: string; from: string; to: string }[] = [];
    STYLE_PROPS.forEach((property, p) => {
      if (before[p] === after[p]) return;
      // The colour of a border follows the text colour, also when there is no border to see.
      if ((property === 'border-color' || property === 'border-style') && noBorder(before) && noBorder(after)) return;
      const change = `${before[p]}\u0001${after[p]}`;
      mine.set(p, change);
      if (parent.styles.get(p) !== change) styles.push({ property, from: before[p] ?? '', to: after[p] ?? '' });
    });
    if (styles.length) {
      const shown = styles.slice(0, 3).map((s) => `${s.property} ${short(s.from)} → ${short(s.to)}`).join(', ');
      out.push({ ...who, kind: 'style', detail: shown + (styles.length > 3 ? ` and ${styles.length - 3} more` : ''), styles: styles.slice(0, 12) });
    }
    const own = out.length > start;

    const pairs = pairChildren(a, b, a.kids[x], b.kids[y]);
    const toB = new Map(pairs), pairedB = new Set(pairs.map(([, j]) => j));
    let affected = own;
    for (const i of a.kids[x]) {
      if (toB.has(i)) continue;
      const n = a.nodes[i];
      const isImportant = holdsKey(a, i);
      out.push({ kind: 'removed', element: nameOf(n), component: componentOf(a, i), detail: a.words[i] ? `removed: ${quote(a.words[i])}` : 'removed', before: extent(a, i), after: null, key: isImportant });
      affected = true;
    }
    for (const j of b.kids[y]) {
      if (pairedB.has(j)) continue;
      out.push({ kind: 'added', element: nameOf(b.nodes[j]), component: componentOf(b, j), detail: b.words[j] ? `added: ${quote(b.words[j])}` : 'added', before: null, after: extent(b, j), key: holdsKey(b, j) });
      affected = true;
    }
    for (const [i, j] of pairs) if (visit(i, j, { dx, dy, dw, styles: mine })) affected = true;
    reportMoves(pairs, dx, dy);

    // Taller because of its contents, or as wide as its container: not news about this element.
    const newWidth = Math.abs(dw) >= MIN_SHIFT && Math.abs(dw - parent.dw) >= MIN_SHIFT && !affected;
    const newHeight = Math.abs(dh) >= MIN_SHIFT && !affected;
    if (newWidth || newHeight) out.push({ ...who, kind: 'resized', detail: `resized from ${size(from)} to ${size(to)}` });
    return affected || Math.abs(dh) >= MIN_SHIFT;
  };

  /** Siblings that moved by the same distance, beyond the movement of their container, are one shift. */
  const reportMoves = (pairs: [number, number][], dx: number, dy: number) => {
    const shifts = new Map<string, [number, number][]>();
    for (const [i, j] of pairs) {
      const mx = b.nodes[j].x - a.nodes[i].x - dx, my = b.nodes[j].y - a.nodes[i].y - dy;
      if (Math.abs(mx) < MIN_SHIFT && Math.abs(my) < MIN_SHIFT) continue;
      // Without a size there is nothing to see, for example a wrapper with `display: contents`.
      if (!b.nodes[j].w || !b.nodes[j].h || !a.nodes[i].w || !a.nodes[i].h) continue;
      const key = `${Math.round(mx * 10)},${Math.round(my * 10)}`;
      shifts.set(key, [...(shifts.get(key) ?? []), [i, j]]);
    }
    for (const group of shifts.values()) {
      const [i, j] = group[0];
      const first = b.nodes[j];
      const what = group.length > 1 ? `moved ${direction(first.x - a.nodes[i].x - dx, first.y - a.nodes[i].y - dy)}, together with ${group.length - 1} more after it`
        : `moved ${direction(first.x - a.nodes[i].x - dx, first.y - a.nodes[i].y - dy)}`;
      out.push({ kind: 'moved', element: nameOf(first), component: componentOf(b, j), detail: what,
        before: union(group.map(([g]) => area(a.nodes[g]))), after: union(group.map(([, g]) => area(b.nodes[g]))) });
    }
  };

  if (a.nodes.length && b.nodes.length) visit(0, 0, { dx: 0, dy: 0, dw: 0, styles: new Map() });
  return out;
}

const BORDER_WIDTH = STYLE_PROPS.indexOf('border-width');
const noBorder = (styles: string[]) => /^(0px ?)+$/.test(styles[BORDER_WIDTH] ?? '');
const lastPart = (src?: string) => (!src ? 'no image' : src.startsWith('data:') ? 'an embedded image' : src.split('/').pop() || src);
const short = (s: string) => (s.length > 40 ? `${s.slice(0, 37)}…` : s || 'none');
const size = (n: SnapNode) => `${Math.round(n.w * 10) / 10}×${Math.round(n.h * 10) / 10}`;

// ---------- Relating changes to the pixels ----------

export interface PixelFacts {
  regions: Area[];
  mismatchPct: number;
  alignment: Alignment | null;
  current: { width: number; height: number };
  reference: { width: number; height: number };
}

const overlaps = (a: Area, b: Area) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const RANK: Record<ElementChange['kind'], number> = { removed: 0, added: 1, text: 2, image: 3, style: 4, resized: 5, rendering: 6, moved: 7 };
/** compareImages stops listing regions here, so with this many some are missing. */
const REGION_LIMIT = 50;

/** Moves a box to the canvas on which both images are lined up. */
function toCanvas(box: Area, side: 'reference' | 'current', al: Alignment | null): Area {
  const shifted = al && (al.kind === 'added') === (side === 'reference');
  if (!shifted) return box;
  if (box.y >= al.y) return { ...box, y: box.y + al.height };
  return box.y + box.height > al.y ? { ...box, height: box.height + al.height } : box;
}

/** A box of the page as one of its image. The sizes named in words stay those of the page, which are the ones in its styles. */
const onImage = (a: Area, { ratio = 1 }: PageSnapshot): Area => (ratio === 1 ? a : { x: a.x * ratio, y: a.y * ratio, width: a.width * ratio, height: a.height * ratio });

/** The smallest element that lies under the middle of an area of the image. */
function elementAt(t: Tree, r: Area, side: 'reference' | 'current', al: Alignment | null, s: PageSnapshot): number {
  const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
  let best = 0, bestSize = Infinity;
  t.nodes.forEach((n, i) => {
    const b = toCanvas(onImage(area(n), s), side, al);
    if (cx < b.x || cx > b.x + b.width || cy < b.y || cy > b.y + b.height || !n.w || !n.h) return;
    // Later elements lie on top of earlier ones of the same size.
    if (n.w * n.h <= bestSize) { best = i; bestSize = n.w * n.h; }
  });
  return best;
}

export function explain(reference: PageSnapshot, current: PageSnapshot, facts: PixelFacts): { explanation: Explanation; severity: Severity; component: string | null } {
  const a = treeOf(reference), b = treeOf(current);
  const found = compareTrees(a, b).map((f) => {
    const boxes = [f.before && toCanvas(onImage(f.before, reference), 'reference', facts.alignment), f.after && toCanvas(onImage(f.after, current), 'current', facts.alignment)].filter((x): x is Area => !!x && x.width > 0 && x.height > 0);
    return { f, boxes };
  });
  const complete = facts.regions.length < REGION_LIMIT;
  const visible = found.filter(({ boxes }) => boxes.length > 0 && (!complete || boxes.some((box) => facts.regions.some((r) => overlaps(r, box)))));
  const changes = visible.map(({ f, boxes }): ElementChange & { key?: boolean } => {
    const { before: _b, after: _a, ...rest } = f;
    // Shown where it is now; something removed is shown where it was.
    return { ...rest, box: boxes[boxes.length - 1] };
  });

  // Pixels that changed where the page says nothing did.
  for (const r of facts.regions) {
    if (visible.some(({ boxes }) => boxes.some((box) => overlaps(box, r)))) continue;
    const i = elementAt(b, r, 'current', facts.alignment, current);
    const n = b.nodes[i];
    if (!n || changes.some((c) => c.kind === 'rendering' && c.element === nameOf(n) && overlaps(c.box, r))) continue;
    changes.push({ kind: 'rendering', element: nameOf(n), component: componentOf(b, i), box: { ...r },
      detail: ['img', 'canvas', 'video', 'iframe', 'svg', 'picture'].includes(n.tag) ? `the content of this ${n.tag} looks different` : 'looks different, though its text, size and styles are the same' });
  }

  const order = changes.map((c, i) => ({ c, i })).sort((p, q) => (RANK[p.c.kind] - (p.c.key ? 0.5 : 0)) - (RANK[q.c.kind] - (q.c.key ? 0.5 : 0)) || p.i - q.i).map(({ c }) => c);
  const { severity, reason } = rate(order, facts);
  const listed = order.slice(0, MAX_CHANGES);
  const regions = facts.regions.map((r) => {
    let best: number | null = null, bestScore = Infinity;
    listed.forEach((c, i) => {
      if (!overlaps(c.box, r)) return;
      // The most specific change, and a movement only when nothing else is there.
      const score = c.box.width * c.box.height * (c.kind === 'moved' ? 1e6 : 1);
      if (score < bestScore) { best = i; bestScore = score; }
    });
    return best;
  });
  return {
    severity,
    component: order[0]?.component ?? null,
    explanation: { reason, more: order.length - listed.length, invisible: found.length - visible.length, regions, changes: listed.map(({ key: _k, ...c }) => c) },
  };
}

/** Rules rather than a score, so that a reviewer can check them. The first one that applies wins. */
function rate(changes: (ElementChange & { key?: boolean })[], f: PixelFacts): { severity: Severity; reason: string } {
  const lost = changes.find((c) => c.kind === 'removed' && c.key);
  if (lost) return { severity: 'high', reason: `a control or heading was removed (${lost.element})` };
  if (f.current.width > f.reference.width) return { severity: 'high', reason: 'the page became wider than before' };
  if (f.mismatchPct >= 25) return { severity: 'high', reason: 'a quarter of the image or more changed' };
  if (changes.length && changes.every((c) => c.kind === 'rendering') && f.mismatchPct < 0.1) return { severity: 'low', reason: 'less than 0.1% of the pixels differ, and no element changed' };
  if (changes.some((c) => c.kind === 'moved' || c.kind === 'added' || c.kind === 'removed' || c.kind === 'resized')) return { severity: 'medium', reason: 'the layout changed' };
  return { severity: 'medium', reason: changes.some((c) => c.kind !== 'rendering') ? 'content or styles changed' : 'pixels changed without a change to an element' };
}

// ---------- Pages that do not settle ----------

const MOVING: Record<string, string> = {
  video: 'a video is playing', canvas: 'a canvas keeps drawing', iframe: 'an embedded page keeps changing', marquee: 'the text scrolls', progress: 'a progress bar is moving',
};

/** A CSS selector for one element: as short as it can be while matching only that element in the recorded page. */
export function selectorOf(s: PageSnapshot, index: number): string {
  const ident = (v: string) => /^-?[A-Za-z_][\w-]*$/.test(v);
  const n = s.nodes[index];
  if (n.id && ident(n.id) && s.nodes.filter((o) => o.id === n.id).length === 1) return `#${n.id}`;
  if (n.test && s.nodes.filter((o) => o.test?.[1] === n.test![1]).length === 1) return `[${n.test[0]}=${JSON.stringify(n.test[1])}]`;
  for (const c of n.cls?.split(' ') ?? []) {
    if (ident(c) && s.nodes.filter((o) => o.tag === n.tag && o.cls?.split(' ').includes(c)).length === 1) return `${n.tag}.${c}`;
  }
  if (n.p < 0) return n.tag;
  return `${selectorOf(s, n.p)} > ${n.tag}:nth-of-type(${n.nth})`;
}

/**
 * Names the elements that keep a page from settling, from two snapshots taken shortly after each other and the areas
 * that kept changing. Only elements in those areas are named.
 */
/** Whether node `i` lies within node `outer` in the page's tree. */
function isInside(t: { nodes: SnapNode[] }, i: number, outer: number): boolean {
  for (let p = i; p > 0; p = t.nodes[p].p) if (p === outer) return true;
  return false;
}

export function explainUnstable(first: PageSnapshot, second: PageSnapshot, areas: Area[]): UnstableElement[] {
  const a = treeOf(first), b = treeOf(second);
  const out = new Map<string, UnstableElement>();
  const named: number[] = [];
  const add = (i: number, cause: string) => {
    named.push(i);
    const selector = selectorOf(second, i);
    if (!out.has(selector)) out.set(selector, { element: nameOf(b.nodes[i]), selector, cause, box: onImage(area(b.nodes[i]), second) });
  };
  const changed = compareTrees(a, b).filter((f) => f.kind !== 'moved' && f.after && areas.some((r) => overlaps(r, onImage(f.after!, second))));
  for (const f of changed) {
    const i = b.nodes.findIndex((n) => nameOf(n) === f.element && n.x === f.after!.x && n.y === f.after!.y && n.w === f.after!.width && n.h === f.after!.height);
    if (i > 0) add(i, f.kind === 'added' ? 'it appeared while the page was being captured' : f.kind === 'text' ? `its ${f.detail}` : f.kind === 'resized' ? `it was ${f.detail}` : `its appearance keeps changing: ${f.detail}`);
  }
  const covered = [...out.values()].map((u) => u.box);
  for (const r of areas) {
    if (covered.some((c) => overlaps(c, r))) continue;
    const i = elementAt(b, r, 'current', null, second);
    // Around an element already named, whose text can reach outside its box: masking this one would hide more than needed.
    if (i <= 0 || named.some((x) => isInside(b, x, i))) continue;
    const n = b.nodes[i];
    add(i, MOVING[n.tag] ?? (n.tag === 'img' ? (/\.(gif|webp|apng)$/i.test(n.src ?? '') ? 'the image is animated' : 'the image was still loading or keeps changing')
      : 'it is redrawn with different pixels each time, for example by an animation in script'));
  }
  return [...out.values()].slice(0, 5);
}
