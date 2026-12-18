import { useEffect, useState } from 'react';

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

/** Hash router: '#/review?runId=…' → { path: 'review', params }. */
export function useHashRoute(): { path: string; params: URLSearchParams; navigate: (to: string) => void } {
  const read = () => {
    const raw = window.location.hash.replace(/^#\/?/, '');
    const [path, query = ''] = raw.split('?');
    return { path: path || 'projects', params: new URLSearchParams(query) };
  };
  const [state, setState] = useState(read);
  useEffect(() => {
    const onHash = () => setState(read());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  return { ...state, navigate: (to: string) => { window.location.hash = to; } };
}
