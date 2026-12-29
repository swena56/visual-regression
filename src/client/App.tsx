import { Fragment, useCallback, useEffect, useState } from 'react';
import { api, SIGNED_OUT_EVENT } from './lib/api';
import { ErrorBoundary } from './components/ErrorBoundary';
import { SignIn, type Session } from './components/SignIn';
import { DashboardPage } from './pages/DashboardPage';
import { AdminPage } from './pages/AdminPage';
import { ago, plural } from './lib/format';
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
import { statusLabel, Button, cx, Dialog, Field, IconButton, Input, Loading, Menu, Notice, Segmented } from './ui';

/** In the order of the work: what to look at, what it is made of, and what keeps it going. */
const NAV: { id: string; label: string; hint: string; icon: IconName; group: 'Work' | 'Library' | 'System' }[] = [
  { id: 'dashboard', label: 'Dashboard', hint: 'Project status, schedules, recent runs', icon: 'dashboard', group: 'Work' },
  { id: 'review', label: 'Review', hint: 'Compare and promote captures', icon: 'review', group: 'Work' },
  { id: 'runs', label: 'Runs', hint: 'Queue and execution status', icon: 'runs', group: 'Work' },
  { id: 'projects', label: 'Projects', hint: 'Scenarios, scripts, environments', icon: 'projects', group: 'Library' },
  { id: 'references', label: 'References', hint: 'Baselines and history', icon: 'references', group: 'Library' },
  { id: 'monitor', label: 'Monitor', hint: 'Workers, queue, what is running', icon: 'monitor', group: 'System' },
  { id: 'admin', label: 'Access', hint: 'Tokens, notifications, maintenance', icon: 'access', group: 'System' },
];

const THEMES: { id: Theme; label: string; icon: IconName }[] = [
  { id: 'system', label: 'System', icon: 'monitor' },
  { id: 'light', label: 'Light', icon: 'sun' },
  { id: 'dark', label: 'Dark', icon: 'moon' },
];

interface Jump {
  projects: { id: string; name: string; pending_review: number; review_run_id: string | null }[];
  recentRuns: { id: string; project_name: string; environment: string; outcome: string; created_at: string }[];
}

export function App() {
  const { path, params, navigate } = useHashRoute();
  const [theme, setTheme] = useTheme();
  const [reviewer, setReviewer] = useState(() => localStorage.getItem('vr.reviewer') ?? '');
  const [session, setSession] = useState<Session | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [navCollapsed, setNavCollapsed] = usePersisted<boolean>('vr.navCollapsed', false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  // What "Jump to…" can open besides the pages. Asked for when it opens; without an answer it still has the pages.
  const [jump, setJump] = useState<Jump | null>(null);
  useEffect(() => { if (paletteOpen) api<Jump>('/api/dashboard').then(setJump).catch(() => undefined); }, [paletteOpen]);
  const phone = useIsPhone();
  const wide = useIsWide();
  // Reviewing needs the width for the images, so the sidebar is narrow there unless someone widens it.
  const [reviewCollapsed, setReviewCollapsed] = usePersisted<boolean>('vr.navCollapsed.review', true);
  const onReview = path === 'review';
  const wantsCollapsed = onReview ? reviewCollapsed || navCollapsed : navCollapsed;
  const toggleNav = () => { if (onReview) setReviewCollapsed(!wantsCollapsed); if (!onReview || wantsCollapsed) setNavCollapsed(!wantsCollapsed); };
  // A tablet has no room for the wide sidebar next to a page with panes of its own.
  const collapsed = wantsCollapsed || !wide;

  const refreshSession = useCallback(() => {
    api<Session>('/api/session').then(setSession).catch((e: Error) => setNotice(e.message));
  }, []);
  useEffect(() => { refreshSession(); }, [refreshSession]);

  // How much waits for review, shown wherever someone is. A count that cannot be read is left out; the pages report problems.
  const [waiting, setWaiting] = useState(0);
  const [decisions, setDecisions] = useState(0);
  const onDecided = useCallback(() => setDecisions((n) => n + 1), []);
  const signedIn = !!session && (!session.authRequired || !!session.actor);
  useEffect(() => {
    if (!signedIn) return;
    let alive = true;
    const tick = () => {
      if (document.hidden) return;
      api<{ projects: { pending_review: number }[] }>('/api/dashboard').then((d) => { if (alive) setWaiting(d.projects.reduce((n, p) => n + p.pending_review, 0)); }).catch(() => undefined);
    };
    tick();
    const t = setInterval(tick, 60_000);
    return () => { alive = false; clearInterval(t); };
  }, [signedIn, path, decisions]);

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

  const badge = (id: string) => id === 'review' && waiting > 0;

  const paletteItems: PaletteItem[] = [
    ...(jump?.projects ?? []).filter((p) => p.pending_review > 0).map((p) => ({ id: `review-${p.id}`, label: `Review ${p.name}`, hint: `${plural(p.pending_review, 'checkpoint')} waiting`, run: () => navigate(`/review?runId=${p.review_run_id}`) })),
    ...visibleNav.map((n) => ({ id: `go-${n.id}`, label: `Go to ${n.label}`, hint: n.hint, run: () => navigate(`/${n.id}`) })),
    ...(jump?.projects ?? []).map((p) => ({ id: `project-${p.id}`, label: p.name, hint: 'Project', run: () => navigate(`/projects?id=${p.id}`) })),
    ...(jump?.recentRuns ?? []).map((r) => ({ id: `run-${r.id}`, label: `Run of ${r.project_name} on ${r.environment}`, hint: `${statusLabel(r.outcome)}, ${ago(r.created_at)}`, run: () => navigate(`/runs?id=${r.id}`) })),
    ...(wide ? [{ id: 'toggle-nav', label: collapsed ? 'Expand sidebar' : 'Collapse sidebar', run: toggleNav }] : []),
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
        <aside className={cx('flex shrink-0 flex-col border-r border-line bg-canvas', collapsed ? 'w-14' : 'w-56')}>
          <div className={cx('flex h-12 items-center gap-2', collapsed ? 'justify-center' : 'pl-4 pr-2')}>
            {!collapsed && <><img src="/favicon.svg" alt="" width={20} height={20} className="shrink-0" /><span className="min-w-0 flex-1 truncate font-semibold">Visual Regression</span></>}
            {wide ? <IconButton icon="sidebar" label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} onClick={toggleNav} />
              : <img src="/favicon.svg" alt="Visual Regression" width={22} height={22} />}
          </div>
          <nav aria-label="Main" className="flex flex-col gap-0.5 px-2">
            {visibleNav.map((n, i) => (
              <Fragment key={n.id}>
                {n.group !== visibleNav[i - 1]?.group && (collapsed ? i > 0 && <div className="mx-2 my-1.5 border-t border-line" />
                  : <div className={cx('px-2.5 pb-1 text-xs font-medium text-muted', i ? 'pt-4' : 'pt-1')}>{n.group}</div>)}
                <button onClick={() => navigate(`/${n.id}`)} title={collapsed ? n.label : n.hint} aria-label={!collapsed ? undefined : badge(n.id) ? `${n.label}, ${waiting} waiting` : n.label} aria-current={active === n.id ? 'page' : undefined}
                  className={cx('ctl relative flex h-8 items-center gap-2.5 rounded-md px-2.5', collapsed && 'justify-center', active === n.id ? 'bg-selected font-medium text-link' : 'text-muted hover:bg-hover hover:text-fg')}>
                  <Icon name={n.icon} />{!collapsed && <span className="flex-1 truncate text-left">{n.label}</span>}
                  {badge(n.id) && (collapsed ? <span aria-hidden className="absolute right-1.5 top-1 size-2 rounded-full bg-accent" />
                    : <span className="tabular rounded-full bg-accent px-1.5 text-xs font-medium text-white">{waiting > 99 ? '99+' : waiting}<span className="sr-only"> waiting</span></span>)}
                </button>
              </Fragment>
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

      <main className="flex bg-page min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {signedOut && <Notice tone="warn" role="alert" className="m-2" onDismiss={() => setSignedOut(false)} action={<Button size="sm" onClick={() => { setSignedOut(false); setNotice(null); refreshSession(); }}>Sign in</Button>}>Your sign-in has ended.</Notice>}
        {notice && !signedOut && <Notice tone="bad" onDismiss={() => setNotice(null)} className="m-2">{notice}</Notice>}
        <div className="min-h-0 flex-1">
          <ErrorBoundary key={diagnosing ?? active}>
          {active === 'dashboard' && <DashboardPage navigate={navigate} onError={onError} />}
          {active === 'projects' && <ProjectsPage navigate={navigate} initialProjectId={params.get('id')} initialScenarioId={params.get('scenario')} tab={params.get('tab')} create={params.get('new') === '1'} />}
          {active === 'admin' && isAdmin && <AdminPage open={!session.authRequired} onSignedIn={refreshSession} onError={onError} />}
          {active === 'monitor' && <MonitorPage navigate={navigate} />}
          {diagnosing && <DiagnosticsPage itemId={diagnosing} navigate={navigate} />}
          {active === 'runs' && !diagnosing && <RunsPage navigate={navigate} runId={params.get('id')} projectId={params.get('project')} />}
          {active === 'review' && <ReviewPage initialRunId={params.get('runId')} captureId={params.get('capture')} selectNew={params.get('new') === '1'} beforeRetry={params.get('before') === 'retry'} navigate={navigate} onDecided={onDecided} />}
          {active === 'references' && <ReferencesPage navigate={navigate} />}
          </ErrorBoundary>
        </div>
      </main>

      {phone && !immersive && (
        <nav aria-label="Main" className="flex shrink-0 border-t border-line bg-canvas pb-[env(safe-area-inset-bottom)]">
          {phoneTabs.map((n) => (
            <button key={n.id} onClick={() => navigate(`/${n.id}`)} aria-current={active === n.id ? 'page' : undefined}
              className={cx('flex h-14 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 text-xs', active === n.id ? 'font-medium text-link' : 'text-muted')}>
              <span className="relative"><Icon name={n.icon} size={20} />{badge(n.id) && <span aria-hidden className="absolute -right-1 -top-0.5 size-2 rounded-full bg-accent" />}</span>
              <span className="truncate">{n.label}</span>{badge(n.id) && <span className="sr-only">, {waiting} waiting</span>}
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
