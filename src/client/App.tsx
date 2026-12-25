import { useCallback, useEffect, useState } from 'react';
import { api, SIGNED_OUT_EVENT } from './lib/api';
import { ErrorBoundary } from './components/ErrorBoundary';
import { SignIn, type Session } from './components/SignIn';
import { DashboardPage } from './pages/DashboardPage';
import { AdminPage } from './pages/AdminPage';
import { modalOpen } from './lib/modal';
import { useHashRoute, useIsPhone, useIsWide, usePersisted, useTheme, useTitle, type Theme } from './lib/prefs';
import { ProjectsPage } from './pages/ProjectsPage';
import { RunsPage } from './pages/RunsPage';
import { MonitorPage } from './pages/MonitorPage';
import { DiagnosticsPage } from './pages/DiagnosticsPage';
import { ReviewPage } from './pages/ReviewPage';
import { ReferencesPage } from './pages/ReferencesPage';
import { Icon, type IconName } from './components/Icon';
import { CommandPalette, type PaletteItem } from './components/CommandPalette';
import { DialogHost } from './components/Dialogs';
import { Button, cx, Dialog, Field, IconButton, Input, Loading, Menu, Notice, Segmented } from './ui';

const NAV: { id: string; label: string; hint: string; icon: IconName }[] = [
  { id: 'dashboard', label: 'Dashboard', hint: 'Project status, schedules, recent runs', icon: 'dashboard' },
  { id: 'projects', label: 'Projects', hint: 'Scenarios, scripts, environments', icon: 'projects' },
  { id: 'runs', label: 'Runs', hint: 'Queue and execution status', icon: 'runs' },
  { id: 'review', label: 'Review', hint: 'Compare and promote captures', icon: 'review' },
  { id: 'references', label: 'References', hint: 'Baselines and history', icon: 'references' },
  { id: 'monitor', label: 'Monitor', hint: 'Workers, queue, what is running', icon: 'monitor' },
  { id: 'admin', label: 'Access', hint: 'Tokens, notifications, maintenance', icon: 'access' },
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
  const [navCollapsed, setNavCollapsed] = usePersisted<boolean>('vr.navCollapsed', false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const phone = useIsPhone();
  const wide = useIsWide();
  // A tablet has no room for the wide sidebar next to a page with panes of its own.
  const collapsed = navCollapsed || !wide;

  const refreshSession = useCallback(() => {
    api<Session>('/api/session').then(setSession).catch((e: Error) => setNotice(e.message));
  }, []);
  useEffect(() => { refreshSession(); }, [refreshSession]);

  // Offered, not forced: going to the sign-in page at once would drop unsaved edits.
  const [signedOut, setSignedOut] = useState(false);
  useEffect(() => {
    const onSignedOut = () => setSignedOut(true);
    window.addEventListener(SIGNED_OUT_EVENT, onSignedOut);
    return () => window.removeEventListener(SIGNED_OUT_EVENT, onSignedOut);
  }, []);

  // Ctrl+K / Cmd+K toggles the command palette from anywhere.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { 
        e.preventDefault();
        // Not over a dialog or the studio: jumping to another page would drop what is being edited there.
        setPaletteOpen((o) => !o && !modalOpen());
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const signOut = async () => {
    await api('/api/session', { method: 'DELETE' }).catch(() => undefined);
    refreshSession();
  };
  /** The diagnostics of a scenario belong to its run, and have no entry of their own. */
  const diagnosing = path === 'diagnostics' ? params.get('item') : null;
  const active = diagnosing ? 'runs' : NAV.find((n) => n.id === path)?.id ?? 'dashboard';
  useTitle(0, session?.authRequired && !session.actor ? 'Sign in' : NAV.find((n) => n.id === active)?.label);
  // Stable, because pages load their data again when it changes.
  const onError = useCallback((m: string) => setNotice(m), []);

  if (!session) return notice ? <div className="p-6"><Notice tone="bad" action={<Button size="sm" onClick={() => { setNotice(null); refreshSession(); }}>Try again</Button>}>The server did not answer: {notice}</Notice></div> : <Loading />;
  if (session.authRequired && !session.actor) return <SignIn onSignedIn={refreshSession} sso={session.sso} />;
  const isAdmin = session.role === 'admin';
  const visibleNav = NAV.filter((n) => n.id !== 'admin' || isAdmin);
  const identity = session.authRequired ? session.actor ?? 'signed in' : reviewer || 'local-reviewer';

  const paletteItems: PaletteItem[] = [
    ...visibleNav.map((n) => ({ id: `go-${n.id}`, label: `Go to ${n.label}`, hint: n.hint, run: () => navigate(`/${n.id}`) })),
    ...(wide ? [{ id: 'toggle-nav', label: collapsed ? 'Expand sidebar' : 'Collapse sidebar', run: () => setNavCollapsed(!navCollapsed) }] : []),
    ...THEMES.map((t) => ({ id: `theme-${t.id}`, label: `Theme: ${t.label.toLowerCase()}`, run: () => setTheme(t.id) })),
    { id: 'open-settings', label: 'Open settings', hint: 'Reviewer identity and theme', run: () => setSettingsOpen(true) },
  ];

  // An open capture needs the whole screen of a phone; its own bar has the way back.
  const immersive = phone && active === 'review' && params.has('capture');
  const phoneTabs = visibleNav.filter((n) => !['references', 'monitor', 'admin'].includes(n.id));
  const phoneMore = visibleNav.filter((n) => !phoneTabs.includes(n));

  return (
    <div className="flex h-full flex-col md:flex-row">
      {!phone && (
        <aside className={cx('flex shrink-0 flex-col bg-surface', collapsed ? 'w-14' : 'w-56')}>
          <div className={cx('flex h-12 items-center gap-2', collapsed ? 'justify-center' : 'pl-4 pr-2')}>
            {!collapsed && <><img src="/favicon.svg" alt="" width={20} height={20} className="shrink-0" /><span className="min-w-0 flex-1 truncate font-semibold">Visual Regression</span></>}
            {wide ? <IconButton icon="sidebar" label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} onClick={() => setNavCollapsed(!navCollapsed)} />
              : <img src="/favicon.svg" alt="Visual Regression" width={22} height={22} />}
          </div>
          <nav aria-label="Main" className="flex flex-col gap-0.5 px-2">
            {visibleNav.map((n) => (
              <button key={n.id} onClick={() => navigate(`/${n.id}`)} title={collapsed ? n.label : n.hint} aria-label={n.label} aria-current={active === n.id ? 'page' : undefined}
                className={cx('ctl flex h-8 items-center gap-2.5 rounded-md px-2.5', collapsed && 'justify-center', active === n.id ? 'bg-hover font-medium' : 'text-muted hover:bg-hover hover:text-fg')}>
                <Icon name={n.icon} />{!collapsed && <span className="truncate">{n.label}</span>}
              </button>
            ))}
          </nav>
          <div className="mt-auto flex flex-col gap-0.5 p-2">
            <button onClick={() => setPaletteOpen(true)} title="Jump to… (Ctrl+K)" aria-label={collapsed ? 'Jump to…' : undefined}
              className={cx('ctl flex h-8 items-center gap-2.5 rounded-md px-2.5 text-muted hover:bg-hover hover:text-fg', collapsed && 'justify-center')}>
              <Icon name="search" />{!collapsed && <><span className="flex-1 text-left">Jump to…</span><kbd className="text-xs">Ctrl K</kbd></>}
            </button>
            <button onClick={() => setSettingsOpen(true)} aria-haspopup="dialog" title={`Settings · ${identity}`} aria-label={`Settings, ${identity}`}
              className={cx('ctl flex h-8 items-center gap-2.5 rounded-md px-2.5 text-muted hover:bg-hover hover:text-fg', collapsed && 'justify-center')}>
              <Icon name="settings" />{!collapsed && <span className="truncate">{identity}</span>}
            </button>
          </div>
        </aside>
      )}

      <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {signedOut && <Notice tone="warn" role="alert" className="m-2" onDismiss={() => setSignedOut(false)} action={<Button size="sm" onClick={() => { setSignedOut(false); setNotice(null); refreshSession(); }}>Sign in</Button>}>Your sign-in has ended.</Notice>}
        {notice && !signedOut && <Notice tone="bad" onDismiss={() => setNotice(null)} className="m-2">{notice}</Notice>}
        <div className="min-h-0 flex-1">
          <ErrorBoundary key={diagnosing ?? active}>
          {active === 'dashboard' && <DashboardPage navigate={navigate} onError={onError} />}
          {active === 'projects' && <ProjectsPage navigate={navigate} initialProjectId={params.get('id')} initialScenarioId={params.get('scenario')} tab={params.get('tab')} />}
          {active === 'admin' && isAdmin && <AdminPage open={!session.authRequired} onSignedIn={refreshSession} onError={onError} />}
          {active === 'monitor' && <MonitorPage navigate={navigate} />}
          {diagnosing && <DiagnosticsPage itemId={diagnosing} navigate={navigate} />}
          {active === 'runs' && !diagnosing && <RunsPage navigate={navigate} runId={params.get('id')} />}
          {active === 'review' && <ReviewPage initialRunId={params.get('runId')} captureId={params.get('capture')} selectNew={params.get('new') === '1'} beforeRetry={params.get('before') === 'retry'} navigate={navigate} />}
          {active === 'references' && <ReferencesPage navigate={navigate} />}
          </ErrorBoundary>
        </div>
      </main>

      {phone && !immersive && (
        <nav aria-label="Main" className="flex shrink-0 border-t border-line bg-surface pb-[env(safe-area-inset-bottom)]">
          {phoneTabs.map((n) => (
            <button key={n.id} onClick={() => navigate(`/${n.id}`)} aria-current={active === n.id ? 'page' : undefined}
              className={cx('flex h-14 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 text-xs', active === n.id ? 'font-medium text-link' : 'text-muted')}>
              <Icon name={n.icon} size={20} /><span className="truncate">{n.label}</span>
            </button>
          ))}
          <div className="flex h-14 flex-1 items-center justify-center">
            <Menu label="More" iconOnly="more" items={[
              ...phoneMore.map((n) => ({ label: n.label, onSelect: () => navigate(`/${n.id}`), checked: active === n.id })), 'separator' as const,
              { label: 'Settings', onSelect: () => setSettingsOpen(true) },
            ]} />
          </div>
        </nav>
      )}

      {settingsOpen && (
        <Dialog title="Settings" onClose={() => setSettingsOpen(false)}>
          <div className="space-y-5">
            {session.authRequired ? (
              <div className="flex items-center justify-between gap-2">
                <span>Signed in as <b>{session.actor}</b> <span className="text-muted">({session.role})</span></span>
                <Button icon="logout" onClick={signOut}>Sign out</Button>
              </div>
            ) : (
              <Field label="Reviewer name" hint="Stored with your approvals. No one has to sign in yet: create a token on the Access page to require it.">
                <Input value={reviewer} placeholder="local-reviewer" onChange={(e) => { setReviewer(e.target.value); localStorage.setItem('vr.reviewer', e.target.value); }} />
              </Field>
            )}
            <div>
              <div className="mb-1 text-sm text-muted">Theme</div>
              <Segmented label="Theme" value={theme} onChange={setTheme} className="w-full"
                options={THEMES.map((t) => ({ id: t.id, label: <><Icon name={t.icon} size={14} />{t.label}</> }))} />
            </div>
          </div>
        </Dialog>
      )}
      {paletteOpen && <CommandPalette items={paletteItems} onClose={() => setPaletteOpen(false)} />}
      <DialogHost />
    </div>
  );
}
