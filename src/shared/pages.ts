import { openUrl, stepUrl } from './urls.js';

/**
 * "Add pages": a pasted list of pages becomes one scenario each. The browser uses these checks to show problems
 * while the list is typed; the server runs the same checks before it creates anything.
 */
export interface PageEntry { path: string; name?: string }
export interface CheckedPage { path: string; name: string; problem: string | null }

export const MAX_PAGES = 100;

/** One page per line: a path or full address, then optionally a comma and a name. Blank lines are skipped. */
export function parsePageLines(text: string): PageEntry[] {
  return text.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const comma = l.indexOf(',');
    const path = (comma < 0 ? l : l.slice(0, comma)).trim();
    const name = comma < 0 ? '' : l.slice(comma + 1).trim();
    return name ? { path, name } : { path };
  });
}

/** "/" is Home; "/products/new-items?x=1" is "Products / New items". */
export function nameFromPath(path: string): string {
  const parts = path.replace(/[?#].*$/, '').split('/').filter(Boolean).map((p) => {
    let text = p;
    try { text = decodeURIComponent(p); } catch { /* keep the raw text */ }
    text = text.replace(/[-_]+/g, ' ').trim();
    return text.charAt(0).toUpperCase() + text.slice(1);
  }).filter(Boolean);
  if (parts.length) return parts.join(' / ').slice(0, 120);
  const rest = path.replace(/^\/+/, '').replace(/^[?#]+\/?/, '').trim();
  return rest ? rest.slice(0, 120) : 'Home';
}

/** Turns each entry into the path a "Navigate to URL" step holds, with a name, or says what is wrong with it. */
export function checkPages(entries: PageEntry[], baseUrls: string[]): CheckedPage[] {
  const paths = new Map<string, number>();
  const names = new Map<string, number>();
  return entries.map((entry, i) => {
    let path = entry.path.trim();
    let problem: string | null = null;
    if (/^https?:\/\//i.test(path)) {
      const found = baseUrls.map((b) => { try { return stepUrl(b, openUrl(b, path)); } catch { return ''; } }).find((p) => p.startsWith('/'));
      if (found) path = found;
      else problem = 'this address is not part of any of the project\'s environments';
    } else if (/^[^/?#]*:/.test(path)) problem = 'use a path such as /products, or a full address that starts with http:// or https://';
    else if (path && !path.startsWith('/')) path = `/${path}`;
    const name = entry.name?.trim() || (problem ? '' : nameFromPath(path));

    if (!path) problem = 'the path is missing';
    else if (/\s/.test(path)) problem ??= 'a path cannot contain spaces; put a comma before the name';
    else if (path.length > 1500) problem ??= 'the path is too long';
    else if (name.length > 120) problem ??= 'the name is longer than 120 characters';
    else if (paths.has(path)) problem ??= `same page as entry ${paths.get(path)! + 1}`;
    else if (names.has(name.toLowerCase())) problem ??= `entry ${names.get(name.toLowerCase())! + 1} is also called "${name}"; add a different name after a comma`;
    if (!paths.has(path)) paths.set(path, i);
    if (!names.has(name.toLowerCase())) names.set(name.toLowerCase(), i);
    return { path, name, problem };
  });
}
