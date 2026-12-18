import type { Page } from 'puppeteer';

export interface SelectorCandidate {
  selector: string;
  strategy: 'data-testid' | 'aria-label' | 'id' | 'name' | 'href' | 'placeholder' | 'text-path' | 'path';
  count: number;
  unique: boolean;
}

export interface ElementInfo {
  tag: string;
  text: string;
  box: { x: number; y: number; width: number; height: number };
  candidates: SelectorCandidate[];
  /** Best candidate: the first unique one. Path selectors are unique by construction. */
  selector: string;
}

// The browser-side code is kept as a plain JavaScript string. Functions compiled by TypeScript or
// esbuild can pick up helper calls (for example __name) that do not exist in the page.
const INSPECT_SOURCE = String.raw`(function (x, y) {
  var hit = document.elementFromPoint(x, y);
  if (!hit || hit === document.documentElement) return null;
  var target = hit.closest('a,button,input,select,textarea,label,summary,[role="button"],[role="link"],[data-testid]') || hit;
  function esc(v) { return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"'); }
  var found = [];
  function add(selector, strategy) {
    var count = 0;
    try { count = document.querySelectorAll(selector).length; } catch (e) { return; }
    if (count === 0) return;
    for (var i = 0; i < found.length; i++) if (found[i].selector === selector) return;
    found.push({ selector: selector, strategy: strategy, count: count, unique: count === 1 });
  }
  function attr(n) { return target.getAttribute(n); }
  var tag = target.tagName.toLowerCase();
  var names = ['data-testid', 'data-test', 'data-cy'];
  for (var k = 0; k < names.length; k++) {
    var v = attr(names[k]);
    if (v) add('[' + names[k] + '="' + esc(v) + '"]', 'data-testid');
  }
  if (attr('aria-label')) add(tag + '[aria-label="' + esc(attr('aria-label')) + '"]', 'aria-label');
  if (target.id && !/^\d/.test(target.id)) add('#' + CSS.escape(target.id), 'id');
  if (attr('name')) add(tag + '[name="' + esc(attr('name')) + '"]', 'name');
  if (tag === 'a' && attr('href')) add('a[href="' + esc(attr('href')) + '"]', 'href');
  if (attr('placeholder')) add(tag + '[placeholder="' + esc(attr('placeholder')) + '"]', 'placeholder');
  add(pathOf(target), 'path');
  function pathOf(el) {
    var parts = [];
    var node = el;
    while (node && node.nodeType === 1 && node !== document.documentElement) {
      var t = node.tagName.toLowerCase();
      var parent = node.parentElement;
      var part = t;
      if (parent) {
        var same = Array.prototype.filter.call(parent.children, function (c) { return c.tagName === node.tagName; });
        if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(node) + 1) + ')';
      }
      parts.unshift(part);
      node = parent;
    }
    return ['html'].concat(parts).join(' > ');
  }
  var rect = target.getBoundingClientRect();
  var best = null;
  for (var j = 0; j < found.length; j++) if (found[j].unique) { best = found[j]; break; }
  if (!best) best = found[found.length - 1];
  return {
    tag: tag,
    text: (target.textContent || '').trim().slice(0, 80),
    box: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    candidates: found,
    selector: best.selector
  };
})`;

export async function inspectAtPoint(page: Page, x: number, y: number): Promise<ElementInfo | null> {
  return page.evaluate(`${INSPECT_SOURCE}(${Number(x)}, ${Number(y)})`) as Promise<ElementInfo | null>;
}

export async function inspect(page: Page, x: number, y: number): Promise<ElementInfo | null> {
  return inspectAtPoint(page, x, y);
}

const FOCUSED_SOURCE = String.raw`(function () {
  var el = document.activeElement;
  if (!el || el === document.body) return null;
  var parts = [];
  var node = el;
  while (node && node !== document.documentElement) {
    var parent = node.parentElement;
    var part = node.tagName.toLowerCase();
    if (parent) {
      var same = Array.prototype.filter.call(parent.children, function (c) { return c.tagName === node.tagName; });
      if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(node) + 1) + ')';
    }
    parts.unshift(part);
    node = parent;
  }
  return ['html'].concat(parts).join(' > ');
})`;

/** The element that currently has keyboard focus, as a path selector (for recording typing). */
export async function focusedSelector(page: Page): Promise<string | null> {
  return page.evaluate(`${FOCUSED_SOURCE}()`) as Promise<string | null>;
}
