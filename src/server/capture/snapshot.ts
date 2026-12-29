import type { Page } from 'puppeteer';

/** Computed styles that are compared. Order matters: SnapNode.s points at a row of values in this order. */
export const STYLE_PROPS = [
  'color', 'background-color', 'background-image', 'font-family', 'font-size', 'font-weight', 'font-style', 'line-height', 'letter-spacing',
  'text-align', 'text-decoration-line', 'text-transform', 'white-space', 'padding', 'margin', 'border-width', 'border-style', 'border-color', 'border-radius',
  'box-shadow', 'opacity', 'display', 'position', 'flex-direction', 'justify-content', 'align-items', 'gap',
  'transform', 'z-index', 'overflow', 'object-fit', 'filter',
] as const;

/** One visible element. Short names, because there are thousands of these in a page. */
export interface SnapNode {
  /** Index of the parent, or -1 for the root. Parents come before their children. */
  p: number;
  tag: string;
  id?: string;
  /** Attribute and value of a test id, such as ["data-testid", "price"]. */
  test?: [string, string];
  /** data-component. */
  comp?: string;
  cls?: string;
  role?: string;
  /** Position among siblings of the same tag, as in :nth-of-type(). */
  nth: number;
  /** Index into `styles`. */
  s: number;
  /** Position in the image, in pixels of the page. `ratio` of the snapshot turns them into pixels of the image. */
  x: number; y: number; w: number; h: number;
  /** The element's own text, without that of its children. */
  text?: string;
  /** Address of an image, without its query. */
  src?: string;
}

export interface PageSnapshot {
  nodes: SnapNode[];
  styles: string[][];
  /** The page had more elements than are recorded. */
  truncated: boolean;
  /** Pixels of the image per pixel of the page. Left out when 1. */
  ratio?: number;
}

const MAX_NODES = 3000;

/**
 * Runs in the page. Written as text because the build may add helper calls to named functions, which the page lacks.
 * Never reads what was typed into a field, and nothing inside a masked element.
 */
const COLLECT = String.raw`((opts) => {
  const root = opts.element ? document.querySelector(opts.element) : document.body;
  if (!root) return null;
  const origin = opts.element ? root.getBoundingClientRect() : opts.fullPage ? { left: -window.scrollX, top: -window.scrollY } : { left: 0, top: 0 };
  const skip = new Set(['script', 'style', 'noscript', 'template', 'link', 'meta', 'title', 'head', 'br', 'wbr', 'source', 'track', 'param']);
  const testAttrs = ['data-testid', 'data-test-id', 'data-test', 'data-cy', 'data-qa'];
  const nodes = [], styles = [], known = new Map();
  let truncated = false;
  const round = (n) => Math.round(n * 10) / 10;
  const address = (u) => (u.startsWith('data:') ? 'data:' + u.length + ':' + u.slice(5, 45) : u.replace(/[?#].*$/, '')).slice(0, 300);
  const masked = (el) => opts.masks.some((m) => { try { return el.matches(m); } catch { return false; } });
  const visit = (el, parent) => {
    const tag = el.tagName.toLowerCase();
    if (skip.has(tag) || el.classList.contains('vr-mask')) return;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.opacity === '0') return;
    if (nodes.length >= opts.max) { truncated = true; return; }
    const isMasked = masked(el);
    let self = parent;
    // A hidden element can still have visible children, which then belong to its parent.
    if (cs.visibility === 'visible') {
      const values = opts.props.map((p) => {
        const v = cs.getPropertyValue(p);
        return v.includes('url(') ? v.replace(/url\("?([^")]*)"?\)/g, (_all, u) => 'url(' + address(u) + ')') : v;
      });
      const key = values.join('\u0001');
      let s = known.get(key);
      if (s === undefined) { s = styles.length; styles.push(values); known.set(key, s); }
      const r = el.getBoundingClientRect();
      let nth = 1;
      for (let e = el.previousElementSibling; e; e = e.previousElementSibling) if (e.tagName === el.tagName && !e.classList.contains('vr-mask')) nth++;
      const n = { p: parent, tag, nth, s, x: round(r.left - origin.left), y: round(r.top - origin.top), w: round(r.width), h: round(r.height) };
      if (el.id) n.id = String(el.id).slice(0, 120);
      const attr = testAttrs.find((a) => el.getAttribute(a));
      if (attr) n.test = [attr, el.getAttribute(attr).slice(0, 120)];
      const comp = el.getAttribute('data-component');
      if (comp) n.comp = comp.slice(0, 120);
      const cls = Array.from(el.classList).slice(0, 6).join(' ').slice(0, 200);
      if (cls) n.cls = cls;
      const role = el.getAttribute('role');
      if (role) n.role = role.slice(0, 40);
      if (!isMasked) {
        const isField = tag === 'input' || tag === 'textarea' || tag === 'select';
        const text = tag === 'input' && ['submit', 'button', 'reset'].includes(el.type) ? el.value
          : isField ? '' : Array.from(el.childNodes).filter((c) => c.nodeType === 3).map((c) => c.data).join(' ');
        const own = text.replace(/\s+/g, ' ').trim().slice(0, 200);
        if (own) n.text = own;
        if (tag === 'img') { const src = el.currentSrc || el.src; if (src) n.src = address(src); }
      }
      self = nodes.push(n) - 1;
    }
    if (isMasked || tag === 'svg' || tag === 'select' || tag === 'textarea') return;
    for (const child of (el.shadowRoot || el).children) visit(child, self);
    // Content passed into a web component stays under the component.
    if (el.shadowRoot) for (const child of el.children) visit(child, self);
  };
  visit(root, -1);
  return { nodes, styles, truncated };
})`;

/**
 * Records the visible elements of the page, positioned as in the screenshot that was just taken. Returns null when
 * the page cannot be read: a missing snapshot only means a change cannot be explained, so it never fails a capture.
 */
export async function takeSnapshot(page: Page, opts: { element?: string; fullPage?: boolean; masks: string[]; pixelRatio?: number }): Promise<PageSnapshot | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const arg = JSON.stringify({ element: opts.element ?? null, fullPage: opts.fullPage ?? false, masks: opts.masks, max: MAX_NODES, props: STYLE_PROPS });
    const read = page.evaluate(`${COLLECT}(${arg})`) as Promise<PageSnapshot | null>;
    read.catch(() => undefined);
    const found = await Promise.race([read, new Promise<null>((r) => { timer = setTimeout(() => r(null), 10_000); })]);
    return found && (opts.pixelRatio ?? 1) !== 1 ? { ...found, ratio: opts.pixelRatio } : found;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
