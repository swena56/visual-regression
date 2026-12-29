import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { confirmDialog } from '../components/Dialogs';
import { plural } from '../lib/format';
import { api, ApiError } from '../lib/api';
import { Button, Cell, EmptyState, Field, Input, Loading, Notice, PageHeader, Row, Select, Table } from '../ui';

interface Token { id: string; name: string; role: string; created_by: string; created_at: string; last_used_at: string | null; revoked_at: string | null; expires_at: string | null; expired: boolean; projects: string[] | null }
interface RetentionPreview {
  runs: number; artifacts: number; bytes: number;
  projects: { project: string; runs: number; oldest: string; newest: string }[];
  sampleRuns: { id: string; project: string; finishedAt: string }[];
}
interface Maintenance { task: 'backup' | 'retention' | 'diagnostics' | 'integrity'; enabled: boolean; intervalHours: number; keep?: number; copy?: 'none' | 'missing' | 'same_disk' | 'ok'; succeeded_at: string | null; error: string | null; result: string | null }
interface Notifications { enabled: boolean; runs: 'scheduled' | 'all'; format: 'json' | 'slack'; signed: boolean; last_sent: string | null; waiting: number; given_up: number; error: string | null }
const COPY = {
  none: <>Backups are kept in one place only. Set <code>BACKUP_COPY_DIR</code> to a folder on another disk or machine to get a copy of each.</>,
  missing: <>The folder in <code>BACKUP_COPY_DIR</code> is not there, so backups are not copied. Is the other disk connected?</>,
  same_disk: <>The folder in <code>BACKUP_COPY_DIR</code> is on the same disk as the backups, so losing that disk loses both.</>,
  ok: <>Each backup is copied to another disk.</>,
};
const TASKS: Record<Maintenance['task'], string> = { backup: 'Backup', retention: 'Clean-up', diagnostics: 'Removal of expired diagnostic files', integrity: 'Check of the reference images' };
interface Integrity { checked: number; broken: { headId: string; project: string; scenario: string; key: string; viewport: string; revision: number; problem: string }[] }
const ROLES = ['viewer', 'editor', 'reviewer', 'admin'] as const;
const msg = (e: unknown) => (e instanceof ApiError ? (e.body?.message ?? e.message) : String(e));
const when = (s: string | null) => (s ? new Date(s).toLocaleString() : '—');

const EXPIRY: [string, string][] = [['30', '30 days'], ['90', '90 days'], ['365', '1 year'], ['', 'never']];

/** Administrators only: API tokens and retention cleanup. The server enforces the role; this page just uses it. */
export function AdminPage({ open, onSignedIn, onError }: { open: boolean; onSignedIn: () => void; onError: (m: string) => void }) {
  const [tokens, setTokens] = useState<Token[] | null>(null);
  const [created, setCreated] = useState<{ name: string; token: string } | null>(null);
  const [name, setName] = useState('');
  const [role, setRole] = useState<(typeof ROLES)[number]>('editor');
  const [expires, setExpires] = useState('90');
  const [preview, setPreview] = useState<RetentionPreview | null>(null);
  const [only, setOnly] = useState('');
  const [projects, setProjects] = useState<{ id: string; name: string }[]>([]);
  const [integrity, setIntegrity] = useState<Integrity | 'checking' | null>(null);

  const load = useCallback(() => api<Token[]>('/api/tokens').then(setTokens).catch((e) => onError(msg(e))), [onError]);
  const [maintenance, setMaintenance] = useState<Maintenance[]>([]);
  const [notifications, setNotifications] = useState<Notifications | null>(null);
  const [test, setTest] = useState<{ sent: boolean; error: string | null } | 'sending' | null>(null);
  useEffect(() => {
    void load();
    api<{ id: string; name: string }[]>('/api/projects').then(setProjects).catch((e) => onError(msg(e)));
    api<Notifications>('/api/notifications').then(setNotifications).catch((e) => onError(msg(e)));
    api<Maintenance[]>('/api/maintenance').then(setMaintenance).catch((e) => onError(msg(e)));
  }, [load, onError]);

  /** Creating a token now makes everyone sign in, this browser included. */
  const first = open && tokens?.length === 0;
  const create = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const body = { name: name.trim(), role: first ? 'admin' : role, ...(expires ? { expiresInDays: Number(expires) } : {}), ...(only && !first && role !== 'admin' ? { projectIds: [only] } : {}) };
      const r = await api<Token & { token: string }>('/api/tokens', { body });
      setCreated({ name: r.name, token: r.token });
      setName('');
      if (first) {
        await api('/api/session', { body: { token: r.token } });
        onSignedIn();
      }
      await load();
    } catch (err) { onError(msg(err)); }
  };

  const revoke = async (t: Token) => {
    if (!(await confirmDialog({ title: `Revoke the token "${t.name}"?`, message: 'Anything using it stops working immediately.', confirmLabel: 'Revoke token', danger: true }))) return;
    try { await api(`/api/tokens/${t.id}`, { method: 'DELETE' }); await load(); } catch (err) { onError(msg(err)); }
  };

  const sendTest = async () => {
    setTest('sending');
    try { setTest(await api<{ sent: boolean; error: string | null }>('/api/notifications/test', { body: {} })); } catch (err) { setTest(null); onError(msg(err)); }
  };

  const checkImages = async () => {
    setIntegrity('checking');
    try { setIntegrity(await api<Integrity>('/api/maintenance/integrity', { body: {} })); } catch (err) { setIntegrity(null); onError(msg(err)); }
  };

  const retentionPreview = async () => {
    try { setPreview(await api<RetentionPreview>('/api/retention/preview', { body: {} })); } catch (err) { onError(msg(err)); }
  };

  const retentionApply = async () => {
    if (!preview) return;
    if (!(await confirmDialog({ title: `Delete ${plural(preview.runs, 'run')} and ${plural(preview.artifacts, 'image')}?`, message: 'This cannot be undone. Promoted-reference history is kept.', confirmLabel: 'Delete', danger: true }))) return;
    try {
      await api('/api/retention/apply', { body: {} });
      setPreview(null);
      await retentionPreview();
    } catch (err) { onError(msg(err)); }
  };

  return (
    <div className="h-full overflow-auto p-4 md:p-6">
      <div className="mx-auto max-w-5xl space-y-10">
        <PageHeader title="Access and maintenance" />

        <section className="space-y-4">
          <div><h2 className="text-lg font-semibold">API tokens</h2>
            <p className="mt-1 max-w-3xl text-sm text-muted">Tokens sign people and CI jobs in. A <b>viewer</b> reads results, an <b>editor</b> manages scenarios, runs and schedules, a <b>reviewer</b> approves captures and promotes references, and an <b>admin</b> manages tokens and retention.</p></div>
          <form onSubmit={create} className="flex flex-wrap items-end gap-3">
            <Field label="Name"><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="ci-storefront" className="w-52" /></Field>
            <Field label="Role"><Select value={first ? 'admin' : role} disabled={first} onChange={(e) => setRole(e.target.value as (typeof ROLES)[number])}>{ROLES.map((r) => <option key={r}>{r}</option>)}</Select></Field>
            <Field label="Expires after"><Select value={expires} onChange={(e) => setExpires(e.target.value)}>{EXPIRY.map(([v, label]) => <option key={v} value={v}>{label}</option>)}</Select></Field>
            {!first && role !== 'admin' && projects.length > 0 && <Field label="Projects"><Select value={only} onChange={(e) => setOnly(e.target.value)}><option value="">all</option>{projects.map((p) => <option key={p.id} value={p.id}>only {p.name}</option>)}</Select></Field>}
            <Button variant="primary" disabled={!name.trim()}>Create token</Button>
          </form>
          {first && <p className="max-w-3xl text-sm text-muted">The first token is an admin token. From then on everyone has to sign in, and this browser is signed in with it.</p>}
          {created && (
            <Notice tone="warn" action={<Button size="sm" onClick={() => setCreated(null)} className="text-fg">I have copied it</Button>}>
              <b>Token for "{created.name}". Copy it now; it is not shown again.</b>
              <code className="mono mt-1 block select-all break-all">{created.token}</code>
            </Notice>
          )}
          {!tokens ? <Loading what="tokens" /> : tokens.length === 0 ? <EmptyState title="No tokens yet">Anyone who can reach this server can use it. Create the first token to require sign-in.</EmptyState> : (
            <Table head={['Name', 'Role', 'Status', 'Last used', 'Expires', 'Created', <span key="a" className="sr-only">Actions</span>]}>
              {tokens.map((t) => (
                <Row key={t.id}>
                  <Cell className="font-medium">{t.name}</Cell>
                  <Cell label="Role">{t.role}{t.projects && <span className="block text-sm text-muted">only {t.projects.join(', ')}</span>}</Cell>
                  <Cell label="Status">{t.revoked_at ? <span className="text-bad">revoked</span> : t.expired ? <span className="text-warn">expired</span> : 'active'}</Cell>
                  <Cell label="Last used" className="text-muted">{when(t.last_used_at)}</Cell>
                  <Cell label="Expires" className="text-muted">{t.expires_at ? when(t.expires_at) : 'never'}</Cell>
                  <Cell label="Created" className="text-muted">{when(t.created_at)} by {t.created_by}</Cell>
                  <Cell className="md:w-px">{!t.revoked_at && <Button size="sm" variant="danger-quiet" onClick={() => revoke(t)} className="-ml-2 md:-my-1 md:ml-0">Revoke<span className="sr-only"> {t.name}</span></Button>}</Cell>
                </Row>
              ))}
            </Table>
          )}
        </section>

        <section className="space-y-3">
          <div><h2 className="text-lg font-semibold">Retention</h2>
            <p className="mt-1 max-w-3xl text-sm text-muted">Projects with a retention period delete finished runs older than that, and images nothing uses any more. Runs that a reference came from are kept. Set the period in a project's settings.</p></div>
          <div className="flex items-center gap-2">
            <Button onClick={retentionPreview}>Preview cleanup</Button>
            {preview && preview.runs + preview.artifacts > 0 && <Button variant="danger" onClick={retentionApply}>Delete now</Button>}
          </div>
          {preview && (preview.runs + preview.artifacts === 0 ? <p className="text-muted">Nothing to clean up.</p>
            : <p>Would delete {plural(preview.runs, 'run')} and {plural(preview.artifacts, 'image')}, about {(preview.bytes / 1e6).toFixed(1)} MB.</p>)}
          {preview && preview.projects.length > 0 && (
            <Table head={['Project', 'Runs', 'Finished between']}>
              {preview.projects.map((p) => <Row key={p.project}><Cell>{p.project}</Cell><Cell label="Runs">{p.runs}</Cell><Cell label="Finished between" className="text-muted">{when(p.oldest)} – {when(p.newest)}</Cell></Row>)}
            </Table>
          )}
        </section>

        {notifications && (
          <section aria-label="Notifications" className="space-y-3">
            <div><h2 className="text-lg font-semibold">Notifications</h2>
              <p className="mt-1 max-w-3xl text-sm text-muted">Messages to a webhook, such as a Slack channel, when a run needs attention, a schedule cannot start, or a backup or clean-up fails.</p></div>
            {!notifications.enabled ? <p className="text-muted">Off. Set <code>NOTIFY_WEBHOOK_URL</code> on the server to turn them on.</p> : (
              <>
                <p>On for {notifications.runs === 'all' ? 'all runs' : 'scheduled runs'}. <span className="text-muted">{notifications.last_sent ? `Last sent: ${when(notifications.last_sent)}` : 'Nothing sent yet'}</span></p>
                {notifications.error && <Notice tone="bad">{plural(notifications.waiting + notifications.given_up, 'message')} not delivered: {notifications.error}{notifications.waiting ? '. The server keeps trying.' : '.'}</Notice>}
                <Button onClick={sendTest} disabled={test === 'sending'}>Send a test message</Button>
                <div role="status">{test && test !== 'sending' && (test.sent ? <p>The receiver accepted the test message.</p> : <Notice tone="bad">The test message failed: {test.error}</Notice>)}</div>
              </>
            )}
          </section>
        )}

        <section aria-label="Automatic tasks" className="space-y-3">
          <h2 className="text-lg font-semibold">Automatic tasks</h2>
          <ul className="space-y-2">
            {maintenance.map((m) => (
              <li key={m.task}>
                <b>{TASKS[m.task]}</b>{' '}
                {m.enabled
                  ? <>every {plural(m.intervalHours, 'hour')}{m.keep ? `, keeping ${m.keep}` : ''}. <span className="text-muted">Last success: {when(m.succeeded_at)}{m.result ? ` (${m.result})` : ''}</span></>
                  : <span className="text-muted">is off. Set <code>{m.task === 'backup' ? 'BACKUP_DIR' : 'RETENTION_INTERVAL_HOURS'}</code> on the server to turn it on.</span>}
                {m.task === 'backup' && m.enabled && m.copy && <Notice tone={m.copy === 'ok' ? 'info' : 'warn'} className="mt-1">{COPY[m.copy]} <code>SECRET_KEY</code> is never in a backup: keep it somewhere else, or stored passwords are lost.</Notice>}
                {m.enabled && m.error && <Notice tone="bad" className="mt-1">The last attempt failed: {m.error}</Notice>}
              </li>
            ))}
          </ul>
          <Button onClick={checkImages} disabled={integrity === 'checking'}>{integrity === 'checking' ? 'Checking…' : 'Check the reference images now'}</Button>
          <div role="status">{integrity && integrity !== 'checking' && (integrity.broken.length === 0 ? <p>All {plural(integrity.checked, 'reference image')} are intact.</p> : (
            <Notice tone="bad"><b>{integrity.broken.length} of {plural(integrity.checked, 'reference image')} cannot be used.</b> Restore them from a backup, or roll the reference back. Until then, runs of these pages fail instead of comparing.
              <ul className="list-disc pl-5">{integrity.broken.slice(0, 50).map((b) => <li key={b.headId}>{b.project} / {b.scenario} / {b.key} [{b.viewport}] r{b.revision}: {b.problem}</li>)}</ul></Notice>))}</div>
          <p className="text-sm text-muted">Make a backup by hand with <code>npm run backup -- &lt;directory&gt;</code>. Restore with <code>npm run restore -- &lt;directory&gt;</code>.</p>
        </section>
      </div>
    </div>
  );
}
