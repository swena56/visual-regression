import type { Page } from 'puppeteer';

const MAX_CHARS = 2_000_000;

/**
 * The page's HTML as it stands, to read, not to run: without scripts, without what was typed into fields, and without the
 * text of masked elements. Null when it cannot be read in time.
 */
export async function readDom(page: Page, masks: string[]): Promise<string | null> {
  const read = page.evaluate((sels, max) => {
    const hidden = new Set(sels.flatMap((s) => { try { return Array.from(document.querySelectorAll(s)); } catch { return []; } }));
    const marked: Element[] = [];
    for (const el of hidden) { el.setAttribute('data-vr-masked', ''); marked.push(el); }
    const copy = document.documentElement.cloneNode(true) as HTMLElement;
    for (const el of marked) el.removeAttribute('data-vr-masked');
    copy.querySelectorAll('script, noscript, .vr-mask, #vr-stabilizer').forEach((e) => e.remove());
    copy.querySelectorAll('[data-vr-masked]').forEach((e) => { e.textContent = '[masked]'; });
    copy.querySelectorAll('input, textarea').forEach((e) => { e.removeAttribute('value'); if (e.tagName === 'TEXTAREA') e.textContent = ''; });
    for (const e of Array.from(copy.querySelectorAll('*'))) {
      for (const a of Array.from(e.attributes)) {
        if (/^on/i.test(a.name)) e.removeAttribute(a.name);
        else if (a.value.startsWith('data:') && a.value.length > 200) e.setAttribute(a.name, `${a.value.slice(0, 40)}…`);
      }
    }
    return `<!doctype html>\n${copy.outerHTML}`.slice(0, max);
  }, masks, MAX_CHARS);
  read.catch(() => undefined);
  return Promise.race([read.catch(() => null), new Promise<null>((r) => { setTimeout(() => r(null), 3000).unref(); })]);
}
