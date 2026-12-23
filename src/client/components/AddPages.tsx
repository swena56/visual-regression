import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { checkPages, MAX_PAGES, parsePageLines } from '../../shared/pages';
import { api, ApiError } from '../lib/api';
import { plural } from '../lib/format';

const field = 'rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700';

/** Splits a simple list (".time, .ad"). A selector with brackets may hold commas of its own, so it is kept whole. */
const selectorList = (text: string) => (/[([]/.test(text) ? [text] : text.split(',')).map((s) => s.trim()).filter(Boolean);
const validSelector = (s: string) => { try { document.createDocumentFragment().querySelector(s); return true; } catch { return false; } };

/** Paste a list of pages: each becomes a scenario, and a first run of them starts. */
export function AddPages({ projectId, environments, viewports, profiles, onAdded }: {
  projectId: string; environments: Record<string, { baseUrl: string }>; viewports: string[]; profiles: string[]; onAdded: (runId: string) => void;
}) {
  const envNames = Object.keys(environments);
  const [text, setText] = useState('/');
  const [vps, setVps] = useState<string[]>(() => {
    const usual = viewports.filter((v) => v === 'desktop' || v === 'mobile');
    return usual.length ? usual : viewports.slice(0, 1);
  });
  const [fullPage, setFullPage] = useState(true);
  const [profile, setProfile] = useState('');
  const [hide, setHide] = useState('');
  const [env, setEnv] = useState(envNames[0] ?? '');
  const [covered, setCovered] = useState<Map<string, string>>(new Map());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    // Only used to say in advance what will be skipped; the server decides again when pages are added.
    api<{ path: string; scenario: string }[]>(`/api/projects/${projectId}/pages`)
      .then((r) => { if (current) setCovered(new Map(r.map((c) => [c.path, c.scenario]))); }).catch(() => undefined);
    return () => { current = false; };
  }, [projectId]);

  const pages = useMemo(() => checkPages(parsePageLines(text), Object.values(environments).map((e) => e.baseUrl)), [text, environments]);
  const problems = pages.filter((p) => p.problem).length;
  const fresh = pages.filter((p) => !p.problem && !covered.has(p.path)).length;
  const badSelector = selectorList(hide).find((s) => !validSelector(s));
  const blocked = !envNames.length ? 'Add an environment in Project settings first.'
    : problems ? `Fix ${plural(problems, 'line')} first.`
      : pages.length > MAX_PAGES ? `Add at most ${MAX_PAGES} pages at a time.`
        : !vps.length ? 'Choose at least one screen size.'
          : badSelector ? `"${badSelector}" is not a valid CSS selector.`
            : pages.length > 0 && fresh === 0 ? 'The project already has all of these pages.' : null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ runId: string | null }>(`/api/projects/${projectId}/pages`, {
        body: { pages: parsePageLines(text), viewports: vps, fullPage, hide: selectorList(hide), environment: env, ...(profile ? { profile } : {}) },
      });
      if (r.runId) onAdded(r.runId);
      else setError('The project already has all of these pages.');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} aria-label="Add pages" className="mb-3 space-y-3 rounded-lg border border-slate-200 p-3 text-sm dark:border-slate-800">
      <div className="grid gap-3 lg:grid-cols-2">
        <label className="block text-xs">Pages, one per line. Add a name after a comma if you like.
          <textarea name="pages" value={text} onChange={(e) => setText(e.target.value)} rows={8} spellCheck={false}
            placeholder={'/\n/products, Product list\n/account'} className={`mono mt-1 block w-full ${field}`} />
        </label>
        <div className="text-xs">What will be added
          <ul className="mt-1 max-h-44 space-y-1 overflow-auto" aria-live="polite">
            {pages.map((p, i) => (
              <li key={i} className="flex gap-2">
                <span className="w-5 shrink-0 text-right text-slate-500">{i + 1}</span>
                <span className="min-w-0 break-words">
                  <span className="font-medium">{p.name}</span> <span className="mono text-slate-500">{p.path}</span>
                  {p.problem ? <span className="block text-red-700 dark:text-red-300">{p.problem}</span>
                    : covered.has(p.path) && <span className="block text-slate-500">already in “{covered.get(p.path)}”, will be skipped</span>}
                </span>
              </li>
            ))}
            {pages.length === 0 && <li className="text-slate-500">Nothing yet. Type a path such as /products.</li>}
          </ul>
        </div>
      </div>
      <div className="flex flex-wrap items-end gap-x-6 gap-y-3 text-xs">
        <fieldset><legend className="mb-1">Screen sizes</legend>
          <div className="flex gap-3">
            {viewports.map((v) => (
              <label key={v} className="flex items-center gap-1">
                <input type="checkbox" checked={vps.includes(v)} onChange={(e) => setVps((cur) => (e.target.checked ? [...cur, v] : cur.filter((x) => x !== v)))} />{v}
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset><legend className="mb-1">Capture</legend>
          <div className="flex gap-3">
            <label className="flex items-center gap-1"><input type="radio" name="area" checked={fullPage} onChange={() => setFullPage(true)} />full page</label>
            <label className="flex items-center gap-1"><input type="radio" name="area" checked={!fullPage} onChange={() => setFullPage(false)} />visible area only</label>
          </div>
        </fieldset>
        <label>Sign in as
          <select value={profile} onChange={(e) => setProfile(e.target.value)} className={`mt-1 block ${field}`}>
            <option value="" className="dark:bg-slate-900">no sign-in</option>
            {profiles.map((p) => <option key={p} className="dark:bg-slate-900">{p}</option>)}
          </select>
        </label>
        <label>Hide elements (CSS selectors, optional)
          <input name="hide" value={hide} onChange={(e) => setHide(e.target.value)} placeholder=".timestamp, .ad-banner" className={`mono mt-1 block w-60 ${field}`} />
        </label>
        {envNames.length > 1 && (
          <label>First run on
            <select value={env} onChange={(e) => setEnv(e.target.value)} className={`mt-1 block ${field}`}>
              {envNames.map((n) => <option key={n} className="dark:bg-slate-900">{n}</option>)}
            </select>
          </label>
        )}
      </div>
      {error && <p role="alert" className="text-xs text-red-700 dark:text-red-300">{error}</p>}
      <div className="flex items-center gap-3">
        <button disabled={busy || !!blocked || fresh === 0} className="rounded bg-blue-600 px-3 py-1.5 text-white disabled:opacity-40">
          {busy ? 'Adding…' : 'Add pages and run'}
        </button>
        <span className="text-xs text-slate-500">
          {blocked ?? (fresh > 0 ? `${plural(fresh, 'page')} × ${plural(vps.length, 'size')} = ${plural(fresh * vps.length, 'screenshot')}` : '')}
        </span>
      </div>
    </form>
  );
}
