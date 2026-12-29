import type { Page } from 'puppeteer';
import { MAX_PAGES } from '../../shared/pages.js';
import { stepUrl } from '../../shared/urls.js';

const FILES = /\.(pdf|zip|gz|png|jpe?g|gif|svg|webp|ico|css|js|mjs|json|xml|txt|csv|docx?|xlsx?|pptx?|mp[34]|webm|exe|dmg)$/i;
/** Opening one of these in a later run would change something. */
const ACTS = /(log|sign)[-_ ]?(out|off)|unsubscribe|delete|remove/i;
const MAX_SITEMAPS = 5;

export interface FoundPages { pages: string[]; fromSitemap: number; fromLinks: number; /** More were found than are offered. */ more: boolean }

/** The same page with other data: ids and numbers in the path, and values in the query, do not count. */
const shape = (path: string) => {
  const u = new URL(path, 'http://x');
  const segments = u.pathname.split('/').map((s) => (/^\d+$|^[0-9a-f]{8}-[0-9a-f-]{27}$|^(?=.*\d)[0-9a-f]{12,}$/i.test(s) ? '#' : s)).join('/');
  return `${segments.replace(/\/$/, '')}?${[...new Set(u.searchParams.keys())].sort().join('&')}${u.hash}`;
};

/** Picks the pages worth offering from raw addresses, as paths under the base address, in the order found. */
export function pickPages(baseUrl: string, links: { url: string; text?: string }[], seen = new Set<string>()): string[] {
  const out: string[] = [];
  for (const { url, text } of links) {
    if (!URL.canParse(url)) continue;
    const u = new URL(url);
    // A fragment is a place on a page, except where an application uses it as its address.
    if (!/^#!?\//.test(u.hash)) u.hash = '';
    const path = stepUrl(baseUrl, u);
    if (!path.startsWith('/') || FILES.test(u.pathname) || ACTS.test(u.pathname + u.search + u.hash) || ACTS.test(text ?? '')) continue;
    const key = shape(path);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(path);
  }
  return out;
}

const locations = (xml: string) => [...xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]]+?)\s*(?:\]\]>)?\s*<\/loc>/gi)].map((m) => m[1].replaceAll('&amp;', '&'));

/** Pages from the start page's links and the site's own sitemap. Reads only those: no link is followed, nothing is clicked. */
export async function findPages(page: Page, baseUrl: string): Promise<FoundPages> {
  await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForNetworkIdle({ idleTime: 500, timeout: 5000 }).catch(() => undefined);
  const links = await page.$$eval('a[href]', (all) => (all as HTMLAnchorElement[]).slice(0, 5000).map((a) => ({ url: a.href, text: (a.textContent ?? '').trim().slice(0, 100) })));

  const read = async (url: string): Promise<string> => {
    const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 10_000 }).catch(() => null);
    const text = res?.ok() ? await res.text().catch(() => '') : '';
    return text.slice(0, 5_000_000);
  };
  // Of the application first, then of the whole host.
  let map = '';
  for (const url of new Set([`${baseUrl}/sitemap.xml`, new URL('/sitemap.xml', baseUrl).href])) {
    map = await read(url);
    if (/<(urlset|sitemapindex)[\s>]/i.test(map)) break;
    map = '';
  }
  let listed = locations(map);
  if (/<sitemapindex[\s>]/i.test(map)) {
    const parts = listed.filter((u) => URL.canParse(u) && new URL(u).origin === new URL(baseUrl).origin).slice(0, MAX_SITEMAPS);
    listed = [];
    for (const u of parts) listed.push(...locations(await read(u)));
  }
  const seen = new Set<string>();
  const start = pickPages(baseUrl, [{ url: `${baseUrl}/` }], seen);
  // What the start page links to is what matters most, so it survives the limit.
  const fromLinks = pickPages(baseUrl, links, seen);
  const fromSitemap = pickPages(baseUrl, listed.map((url) => ({ url })), seen);
  const all = [...start, ...fromLinks, ...fromSitemap];
  return { pages: all.slice(0, MAX_PAGES), fromSitemap: fromSitemap.length, fromLinks: fromLinks.length, more: all.length > MAX_PAGES };
}
