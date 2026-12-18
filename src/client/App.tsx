import { useCallback, useEffect, useState } from 'react';
import { api } from './lib/api';
import { SignIn, type Session } from './components/SignIn';
import { DashboardPage } from './pages/DashboardPage';
import { AdminPage } from './pages/AdminPage';
import { useHashRoute, useTheme, type Theme } from './lib/prefs';
import { ProjectsPage } from './pages/ProjectsPage';
import { RunsPage } from './pages/RunsPage';
import { ReviewPage } from './pages/ReviewPage';
import { ReferencesPage } from './pages/ReferencesPage';

const NAV = [
  { id: 'dashboard', label: 'Dashboard', hint: 'Project status, schedules, recent runs' },
  { id: 'projects', label: 'Projects', hint: 'Scenarios, scripts, environments' },
  { id: 'runs', label: 'Test Runs', hint: 'Queue and execution status' },
  { id: 'review', label: 'Review Queue', hint: 'Compare and promote captures' },
  { id: 'references', label: 'Reference Library', hint: 'Baselines and history' },
  { id: 'admin', label: 'Access', hint: 'API tokens and retention (administrators)' },
] as const;

export function App() {
  const { path, params, navigate } = useHashRoute();
  const [theme, setTheme] = useTheme();
  const [reviewer, setReviewer] = useState(() => localStorage.getItem('vr.reviewer') ?? '');
  const [session, setSession] = useState<Session | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const refreshSession = useCallback(() => {
    api<Session>('/api/session').then(setSession).catch((e: Error) => setNotice(e.message));
  }, []);
  useEffect(() => { refreshSession(); }, [refreshSession]);
  const signOut = async () => {
    await api('/api/session', { method: 'DELETE' }).catch(() => undefined);
    refreshSession();
  };
  const active = NAV.find((n) => n.id === path)?.id ?? 'dashboard';
  const onError = (m: string) => setNotice(m);

  if (!session) return <div className="flex h-full items-center justify-center text-slate-500">{notice ?? 'Loading…'}</div>;
  if (session.authRequired && !session.actor) return <SignIn onSignedIn={refreshSession} />;
  const isAdmin = session.role === 'admin';
  const visibleNav = NAV.filter((n) => n.id !== 'admin' || isAdmin);

  return (
    <div className="flex h-full">
      <aside className="flex w-52 shrink-0 flex-col border-r border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="px-4 py-3 text-sm font-semibold tracking-tight">Visual Regression</div>
        <nav className="flex flex-col gap-0.5 px-2">
          {visibleNav.map((n) => (
            <button
              key={n.id}
              onClick={() => navigate(`/${n.id}`)}
              title={n.hint}
              className={`rounded-md px-3 py-1.5 text-left text-sm ${active === n.id
                ? 'bg-blue-600 text-white'
                : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'}`}
            >
              {n.label}
            </button>
          ))}
        </nav>
        <div className="mt-auto space-y-2 border-t border-slate-200 p-3 text-xs dark:border-slate-800">
          {session.authRequired ? (
            <div className="flex items-center justify-between">
              <span className="text-slate-500">Signed in as <b className="text-slate-700 dark:text-slate-200">{session.actor}</b> ({session.role})</span>
              <button onClick={signOut} className="underline text-slate-500">sign out</button>
            </div>
          ) : (
            <label className="block">
              <span className="text-slate-500">Reviewer name (open local mode)</span>
              <input
                value={reviewer}
                onChange={(e) => { setReviewer(e.target.value); localStorage.setItem('vr.reviewer', e.target.value); }}
                placeholder="local-reviewer"
                className="mt-1 w-full rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700"
              />
            </label>
          )}
          <label className="block">
            <span className="text-slate-500">Theme</span>
            <select
              value={theme}
              onChange={(e) => setTheme(e.target.value as Theme)}
              className="mt-1 w-full rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700 dark:bg-slate-900"
            >
              <option value="system">System</option>
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </select>
          </label>
          {!session.authRequired && <p className="text-[11px] text-amber-700 dark:text-amber-300">Open mode: no tokens exist yet. Create one on the Access page to require sign-in.</p>}
          {notice && <p className="text-[11px] text-red-600" onClick={() => setNotice(null)}>{notice}</p>}
        </div>
      </aside>
      <main className="min-w-0 flex-1 overflow-hidden">
        {active === 'dashboard' && <DashboardPage navigate={navigate} onError={onError} />}
        {active === 'projects' && <ProjectsPage navigate={navigate} />}
        {active === 'admin' && isAdmin && <AdminPage onError={onError} />}
        {active === 'runs' && <RunsPage navigate={navigate} runId={params.get('id')} />}
        {active === 'review' && <ReviewPage initialRunId={params.get('runId')} navigate={navigate} />}
        {active === 'references' && <ReferencesPage />}
      </main>
    </div>
  );
}
