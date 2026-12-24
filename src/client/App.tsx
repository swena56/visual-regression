import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './lib/api';
import { SignIn, type Session } from './components/SignIn';
import { DashboardPage } from './pages/DashboardPage';
import { AdminPage } from './pages/AdminPage';
import { useHashRoute, usePersisted, useTheme, type Theme } from './lib/prefs';
import { ProjectsPage } from './pages/ProjectsPage';
import { RunsPage } from './pages/RunsPage';
import { ReviewPage } from './pages/ReviewPage';
import { ReferencesPage } from './pages/ReferencesPage';
import { Icon, type IconName } from './components/Icon';
import { CommandPalette, type PaletteItem } from './components/CommandPalette';
import { DialogHost } from './components/Dialogs';

const NAV: { id: string; label: string; hint: string; icon: IconName }[] = [
  { id: 'dashboard', label: 'Dashboard', hint: 'Project status, schedules, recent runs', icon: 'dashboard' },
  { id: 'projects', label: 'Projects', hint: 'Scenarios, scripts, environments', icon: 'projects' },
  { id: 'runs', label: 'Test Runs', hint: 'Queue and execution status', icon: 'runs' },
  { id: 'review', label: 'Review Queue', hint: 'Compare and promote captures', icon: 'review' },
  { id: 'references', label: 'Reference Library', hint: 'Baselines and history', icon: 'references' },
  { id: 'admin', label: 'Access', hint: 'API tokens and retention (administrators)', icon: 'access' },
];

const THEMES: { id: Theme; label: string; icon: IconName }[] = [
  { id: 'system', label: 'System', icon: 'monitor' },
  { id: 'light', label: 'Light', icon: 'sun' },
  { id: 'dark', label: 'Dark', icon: 'moon' },
];

export function App() {
  const { path, params, navigate } = useHashRoute();
  const [theme, setTheme] = useTheme();
  const [reviewer, setReviewer] = useState(() => localStorage.getItem('vr.reviewer') ?? '');
  const [session, setSession] = useState<Session | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [collapsed, setCollapsed] = usePersisted<boolean>('vr.navCollapsed', false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const settingsRef = useRef<HTMLDivElement>(null);

  const refreshSession = useCallback(() => {
    api<Session>('/api/session').then(setSession).catch((e: Error) => setNotice(e.message));
  }, []);
  useEffect(() => { refreshSession(); }, [refreshSession]);

  // Ctrl+K / Cmd+K toggles the command palette from anywhere.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setPaletteOpen((o) => !o); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Clicking outside the settings menu closes it.
  useEffect(() => {
    if (!settingsOpen) return;
    const onDown = (e: MouseEvent) => { if (!settingsRef.current?.contains(e.target as Node)) setSettingsOpen(false); };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [settingsOpen]);

  const signOut = async () => {
    await api('/api/session', { method: 'DELETE' }).catch(() => undefined);
    refreshSession();
  };
  const active = NAV.find((n) => n.id === path)?.id ?? 'dashboard';
  // Stable, because pages load their data again when it changes.
  const onError = useCallback((m: string) => setNotice(m), []);

  if (!session) return <div className="flex h-full items-center justify-center text-muted">{notice ?? 'Loading…'}</div>;
  if (session.authRequired && !session.actor) return <SignIn onSignedIn={refreshSession} sso={session.sso} />;
  const isAdmin = session.role === 'admin';
  const visibleNav = NAV.filter((n) => n.id !== 'admin' || isAdmin);
  const identity = session.authRequired ? session.actor ?? 'signed in' : reviewer || 'local-reviewer';

  const paletteItems: PaletteItem[] = [
    ...visibleNav.map((n) => ({ id: `go-${n.id}`, label: `Go to ${n.label}`, hint: n.hint, run: () => navigate(`/${n.id}`) })),
    { id: 'toggle-nav', label: collapsed ? 'Expand sidebar' : 'Collapse sidebar', run: () => setCollapsed(!collapsed) },
    ...THEMES.map((t) => ({ id: `theme-${t.id}`, label: `Theme: ${t.label.toLowerCase()}`, run: () => setTheme(t.id) })),
    { id: 'open-settings', label: 'Open settings menu', hint: 'Reviewer identity and theme', run: () => setSettingsOpen(true) },
  ];

  return (
    <div className="flex h-full bg-white text-slate-800 dark:bg-slate-950 dark:text-slate-100">
      <aside className={`flex shrink-0 flex-col border-r border-slate-200 bg-slate-50 transition-[width] duration-150 dark:border-slate-800 dark:bg-slate-900 ${collapsed ? 'w-14' : 'w-56'}`}>
        <div className="flex h-11 items-center gap-2 px-3">
          {!collapsed && (
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <img src="/favicon.svg" alt="" width={22} height={22} className="shrink-0" />
              <span className="truncate text-sm font-semibold tracking-tight">Visual Regression</span>
            </span>
          )}
          <button onClick={() => setCollapsed(!collapsed)} title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            className="rounded p-1 text-muted hover:bg-slate-200 dark:hover:bg-slate-800">
            <Icon name="sidebar" size={16} />
          </button>
        </div>
        <div className="px-2 pb-2">
          <button onClick={() => setPaletteOpen(true)} title="Command palette (Ctrl+K)"
            className={`flex w-full items-center gap-2 rounded-md border border-slate-200 bg-white px-2 py-1.5 text-xs text-muted hover:border-slate-300 dark:border-slate-700 dark:bg-slate-950 ${collapsed ? 'justify-center' : ''}`}>
            <Icon name="search" />
            {!collapsed && <><span className="flex-1 text-left">Jump to…</span><kbd className="mono rounded border border-slate-300 px-1 text-[11px] dark:border-slate-700">Ctrl K</kbd></>}
          </button>
        </div>
        <nav className="flex flex-col gap-0.5 px-2">
          {visibleNav.map((n) => (
            <button key={n.id} onClick={() => navigate(`/${n.id}`)} title={collapsed ? n.label : n.hint} aria-current={active === n.id ? 'page' : undefined}
              className={`flex items-center gap-2.5 rounded-md px-2 py-1.5 text-sm ${collapsed ? 'justify-center' : ''} ${active === n.id
                ? 'bg-blue-600 text-white'
                : 'text-slate-600 hover:bg-slate-200/70 dark:text-slate-300 dark:hover:bg-slate-800'}`}>
              <Icon name={n.icon} />
              {!collapsed && <span className="truncate">{n.label}</span>}
            </button>
          ))}
        </nav>

        <div ref={settingsRef} className="relative mt-auto border-t border-slate-200 p-2 dark:border-slate-800">
          {settingsOpen && (
            <div role="dialog" aria-label="Settings" className="absolute bottom-full left-2 right-2 mb-2 space-y-3 rounded-lg border border-slate-200 bg-white p-3 text-xs shadow-xl dark:border-slate-700 dark:bg-slate-900">
              <div>
                <div className="mb-1 font-medium text-muted">Identity</div>
                {session.authRequired ? (
                  <div className="flex items-center justify-between gap-2">
                    <span>Signed in as <b>{session.actor}</b> ({session.role})</span>
                    <button onClick={signOut} className="flex items-center gap-1 text-muted hover:text-slate-800 dark:hover:text-slate-200"><Icon name="logout" size={14} />Sign out</button>
                  </div>
                ) : (
                  <>
                    <label className="block">
                      <span className="text-muted">Reviewer name</span>
                      <input value={reviewer} onChange={(e) => { setReviewer(e.target.value); localStorage.setItem('vr.reviewer', e.target.value); }}
                        placeholder="local-reviewer" className="mt-1 w-full rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700" />
                    </label>
                    <p className="mt-1.5 text-[12px] text-amber-700 dark:text-amber-300">Open local mode, no tokens yet. Create one on the Access page to require sign-in.</p>
                  </>
                )}
              </div>
              <div>
                <div className="mb-1 font-medium text-muted">Appearance</div>
                <div role="radiogroup" aria-label="Theme" className="grid grid-cols-3 overflow-hidden rounded-md border border-slate-300 dark:border-slate-700">
                  {THEMES.map((t) => (
                    <button key={t.id} role="radio" aria-checked={theme === t.id} onClick={() => setTheme(t.id)}
                      className={`flex items-center justify-center gap-1 py-1.5 ${theme === t.id ? 'bg-blue-600 text-white' : 'hover:bg-slate-100 dark:hover:bg-slate-800'}`}>
                      <Icon name={t.icon} size={14} />{t.label}
                    </button>
                  ))}
                </div>
              </div>
              <p className="text-[12px] text-muted">Press Ctrl+K anywhere to jump to a page.</p>
            </div>
          )}
          <button onClick={() => setSettingsOpen((o) => !o)} aria-expanded={settingsOpen} title={`Settings · ${identity}`}
            className={`flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-sm text-slate-600 hover:bg-slate-200/70 dark:text-slate-300 dark:hover:bg-slate-800 ${collapsed ? 'justify-center' : ''}`}>
            <Icon name="settings" />
            {!collapsed && (
              <span className="min-w-0 flex-1 truncate text-left text-xs">
                <span className="block truncate font-medium text-slate-700 dark:text-slate-200">{identity}</span>
                <span className="block text-[12px] text-muted">{session.authRequired ? `${session.role ?? 'member'} · signed in` : 'open local mode'}</span>
              </span>
            )}
          </button>
        </div>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {notice && <div role="alert" className="flex justify-between border-b border-red-200 bg-red-50 px-3 py-1 text-xs text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-200"><span>{notice}</span><button onClick={() => setNotice(null)} aria-label="Dismiss"><Icon name="close" size={14} /></button></div>}
        <div className="min-h-0 flex-1">
          {active === 'dashboard' && <DashboardPage navigate={navigate} onError={onError} />}
          {active === 'projects' && <ProjectsPage navigate={navigate} initialProjectId={params.get('id')} initialScenarioId={params.get('scenario')} />}
          {active === 'admin' && isAdmin && <AdminPage onError={onError} />}
          {active === 'runs' && <RunsPage navigate={navigate} runId={params.get('id')} />}
          {active === 'review' && <ReviewPage initialRunId={params.get('runId')} selectNew={params.get('new') === '1'} navigate={navigate} />}
          {active === 'references' && <ReferencesPage navigate={navigate} />}
        </div>
      </main>

      {paletteOpen && <CommandPalette items={paletteItems} onClose={() => setPaletteOpen(false)} />}
      <DialogHost />
    </div>
  );
}
