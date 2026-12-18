import { useState } from 'react';
import { useHashRoute, useTheme, type Theme } from './lib/prefs';
import { ProjectsPage } from './pages/ProjectsPage';
import { RunsPage } from './pages/RunsPage';
import { ReviewPage } from './pages/ReviewPage';
import { ReferencesPage } from './pages/ReferencesPage';

const NAV = [
  { id: 'projects', label: 'Projects', hint: 'Scenarios, scripts, environments' },
  { id: 'runs', label: 'Test Runs', hint: 'Queue and execution status' },
  { id: 'review', label: 'Review Queue', hint: 'Compare and promote captures' },
  { id: 'references', label: 'Reference Library', hint: 'Baselines and history' },
] as const;

export function App() {
  const { path, params, navigate } = useHashRoute();
  const [theme, setTheme] = useTheme();
  const [reviewer, setReviewer] = useState(() => localStorage.getItem('vr.reviewer') ?? '');
  const active = NAV.find((n) => n.id === path)?.id ?? 'projects';

  return (
    <div className="flex h-full">
      <aside className="flex w-52 shrink-0 flex-col border-r border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="px-4 py-3 text-sm font-semibold tracking-tight">Visual Regression</div>
        <nav className="flex flex-col gap-0.5 px-2">
          {NAV.map((n) => (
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
          <label className="block">
            <span className="text-slate-500">Reviewer name</span>
            <input
              value={reviewer}
              onChange={(e) => { setReviewer(e.target.value); localStorage.setItem('vr.reviewer', e.target.value); }}
              placeholder="local-reviewer"
              className="mt-1 w-full rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700"
            />
          </label>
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
          <p className="text-[11px] text-slate-400">Phase 1: no sign-in yet. Bind to localhost only.</p>
        </div>
      </aside>
      <main className="min-w-0 flex-1 overflow-hidden">
        {active === 'projects' && <ProjectsPage navigate={navigate} />}
        {active === 'runs' && <RunsPage navigate={navigate} runId={params.get('id')} />}
        {active === 'review' && <ReviewPage initialRunId={params.get('runId')} navigate={navigate} />}
        {active === 'references' && <ReferencesPage />}
      </main>
    </div>
  );
}
