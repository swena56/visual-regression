import { useCallback, useEffect, useState } from 'react';

export type Theme = 'light' | 'dark' | 'system';

function apply(theme: Theme) {
  const dark = theme === 'dark' || (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.classList.toggle('dark', dark);
}

/** Theme preference persisted in localStorage and applied to <html class="dark">. */
export function useTheme(): [Theme, (t: Theme) => void] {
  const [theme, setTheme] = useState<Theme>(() => (localStorage.getItem('vr.theme') as Theme) || 'system');
  useEffect(() => {
    apply(theme);
    localStorage.setItem('vr.theme', theme);
    if (theme !== 'system') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => apply('system');
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [theme]);
  return [theme, setTheme];
}

const titleParts: (string | null | undefined)[] = [];
/** The title of the browser tab, which screen readers announce. Level 0 is the page, 1 what is open on it, 2 what is open in that. */
export function useTitle(level: 0 | 1 | 2, text: string | null | undefined) {
  useEffect(() => {
    const show = () => { document.title = [...[...titleParts].reverse().filter(Boolean), 'Visual Regression'].join(' · '); };
    titleParts[level] = text;
    show();
    return () => { titleParts[level] = null; show(); };
  }, [level, text]);
}

/** A value kept in localStorage as JSON (layout widths, collapsed panels, filters). Falls back to `initial` when missing or unreadable. */
export function usePersisted<T extends string | number | boolean>(key: string, initial: T): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(() => {
    const raw = localStorage.getItem(key);
    if (raw === null) return initial;
    try { return JSON.parse(raw) as T; } catch { return initial; }
  });
  const set = useCallback((v: T) => {
    setValue(v);
    localStorage.setItem(key, JSON.stringify(v));
  }, [key]);
  return [value, set];
}

export interface Navigate {
  /** With `replace`, the address changes without a new entry in the browser history. */
  (to: string, opts?: { replace?: boolean }): void;
}

/** Hash router: '#/review?runId=…' → { path: 'review', params }. */
export function useHashRoute(): { path: string; params: URLSearchParams; navigate: Navigate } {
  const read = () => {
    const raw = window.location.hash.replace(/^#\/?/, '');
    const [path, query = ''] = raw.split('?');
    return { path: path || 'dashboard', params: new URLSearchParams(query) };
  };
  const [state, setState] = useState(read);
  useEffect(() => {
    const onHash = () => setState(read());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const navigate = useCallback<Navigate>((to, opts) => {
    if (!opts?.replace) { window.location.hash = to; return; }
    // replaceState does not fire hashchange.
    window.history.replaceState(null, '', `#${to}`);
    setState(read());
  }, []);
  return { ...state, navigate };
}

/** Follows a media query, for differences that CSS alone cannot make. */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const onChange = () => setMatches(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}
/** Below 768 px: one pane at a time. */
export const useIsPhone = () => useMediaQuery('(max-width: 767px)');
/** 1280 px and up: room for a third column. */
export const useIsWide = () => useMediaQuery('(min-width: 1280px)');
