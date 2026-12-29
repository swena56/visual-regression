import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { checkPages, MAX_PAGES, parsePageLines } from '../../shared/pages';
import type { FailureAdvice } from '../../shared/advice';
import { api, ApiError } from '../lib/api';
import { plural } from '../lib/format';
import { Button, Check, Field, Input, Notice, Select, Textarea } from '../ui';


/** Splits a simple list (".time, .ad"). A selector with brackets may hold commas of its own, so it is kept whole. */
const selectorList = (text: string) => (/[([]/.test(text) ? [text] : text.split(',')).map((s) => s.trim()).filter(Boolean);
const validSelector = (s: string) => { try { document.createDocumentFragment().querySelector(s); return true; } catch { return false; } };

/** Paste a list of pages: each becomes a scenario, and a first run of them starts. */
export function AddPages({ projectId, environments, viewports, profiles, startGroups, onAdded }: {
  projectId: string; environments: Record<string, { baseUrl: string }>; viewports: string[]; profiles: string[]; startGroups: string[]; onAdded: (runId: string) => void;
}) {
  const envNames = Object.keys(environments);
  const [text, setText] = useState('/');
  const [vps, setVps] = useState<string[]>(() => {
    const usual = viewports.filter((v) => v === 'desktop' || v === 'mobile');
    return usual.length ? usual : viewports.slice(0, 1);
  });
  const [fullPage, setFullPage] = useState(true);
  const [profile, setProfile] = useState('');
  const [startGroup, setStartGroup] = useState('');
  const [hide, setHide] = useState('');
  const [env, setEnv] = useState(envNames[0] ?? '');
  const [covered, setCovered] = useState<Map<string, string>>(new Map());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [finding, setFinding] = useState(false);
  const [found, setFound] = useState<string | null>(null);

  /** Adds what the site links to and lists in its sitemap to the pages typed so far. */
  const find = async () => {
    setFinding(true); setFound(null); setError(null);
    try {
      const r = await api<{ ok: true; pages: string[]; more: boolean } | { ok: false; message: string; advice: FailureAdvice | null }>(`/api/projects/${projectId}/find-pages`, { body: { environment: env, ...(profile ? { profile } : {}) } });
      if (!r.ok) { setError([r.message, r.advice?.text].filter(Boolean).join('. ')); return; }
      const have = new Set([...parsePageLines(text).map((p) => p.path), ...covered.keys()]);
      const fresh = r.pages.filter((p) => !have.has(p));
      const room = fresh.slice(0, Math.max(0, MAX_PAGES - parsePageLines(text).length));
      if (room.length) setText((t) => [t.trimEnd(), ...room].filter(Boolean).join('\n'));
      setFound(`${room.length ? `Added ${plural(room.length, 'page')} to the list. Remove the ones you do not need.` : 'Found no other pages.'}${r.more || room.length < fresh.length ? ' There are more than fit.' : ''}`);
    } catch (err) { setError((err as Error).message); } finally { setFinding(false); }
  };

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
        body: { pages: parsePageLines(text), viewports: vps, fullPage, hide: selectorList(hide), environment: env, ...(profile ? { profile } : {}), ...(startGroup ? { startGroup } : {}) },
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
    <form onSubmit={submit} aria-label="Add pages" className="space-y-4 rounded-lg bg-surface p-4">
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" size="sm" disabled={finding || !env} onClick={find}>{finding ? 'Looking for pages…' : 'Find pages'}</Button>
        <span role="status" className="text-sm text-muted">{found ?? `Reads the start page's links and the sitemap${profile ? `, signed in as ${profile}` : ''}. Nothing is added until you say so.`}</span>
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Field label="Pages, one per line. Add a name after a comma if you like.">
          <Textarea name="pages" value={text} onChange={(e) => setText(e.target.value)} rows={7} spellCheck={false} placeholder={'/\n/products, Product list\n/account'} className="mono" />
        </Field>
        <div><span className="text-sm text-muted">What will be added</span>
          <ul className="mt-1 max-h-44 space-y-1 overflow-auto" aria-live="polite">
            {pages.map((p, i) => (
              <li key={i} className="flex gap-2">
                <span className="w-5 shrink-0 text-right text-muted">{i + 1}</span>
                <span className="min-w-0 break-words">
                  <span className="font-medium">{p.name}</span> <span className="mono text-sm text-muted">{p.path}</span>
                  {p.problem ? <span className="block text-sm text-bad">{p.problem}</span>
                    : covered.has(p.path) && <span className="block text-sm text-muted">already in “{covered.get(p.path)}”, will be skipped</span>}
                </span>
              </li>
            ))}
            {pages.length === 0 && <li className="text-muted">Nothing yet. Type a path such as /products.</li>}
          </ul>
        </div>
      </div>
      <div className="flex flex-wrap items-start gap-x-8 gap-y-3">
        <fieldset><legend className="mb-1 text-sm text-muted">Screen sizes</legend>
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {viewports.map((v) => <Check key={v} checked={vps.includes(v)} onChange={(e) => setVps((cur) => (e.target.checked ? [...cur, v] : cur.filter((x) => x !== v)))} label={v} />)}
          </div>
        </fieldset>
        <fieldset><legend className="mb-1 text-sm text-muted">Capture</legend>
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            <Check type="radio" name="area" checked={fullPage} onChange={() => setFullPage(true)} label="full page" />
            <Check type="radio" name="area" checked={!fullPage} onChange={() => setFullPage(false)} label="visible area only" />
          </div>
        </fieldset>
        <Field label="Sign in as"><Select value={profile} onChange={(e) => setProfile(e.target.value)}><option value="">no sign-in</option>{profiles.map((p) => <option key={p}>{p}</option>)}</Select></Field>
        {startGroups.length > 0 && <Field label="Start with"><Select value={startGroup} onChange={(e) => setStartGroup(e.target.value)}><option value="">nothing</option>{startGroups.map((g) => <option key={g}>{g}</option>)}</Select></Field>}
        <Field label="Hide elements (CSS selectors, optional)"><Input name="hide" value={hide} onChange={(e) => setHide(e.target.value)} placeholder=".timestamp, .ad-banner" className="mono w-60" /></Field>
        {envNames.length > 1 && <Field label="First run on"><Select value={env} onChange={(e) => setEnv(e.target.value)}>{envNames.map((n) => <option key={n}>{n}</option>)}</Select></Field>}
      </div>
      {error && <Notice tone="bad">{error}</Notice>}
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="primary" disabled={busy || !!blocked || fresh === 0}>{busy ? 'Adding…' : 'Add pages and run'}</Button>
        <span className="text-sm text-muted">{blocked ?? (fresh > 0 ? `${plural(fresh, 'page')} × ${plural(vps.length, 'size')} = ${plural(fresh * vps.length, 'screenshot')}` : '')}</span>
      </div>
    </form>
  );
}
