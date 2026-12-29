import { useEffect, useState } from 'react';
import { deployCommand, type AfterDeploy } from '../../shared/afterDeploy';
import type { Session } from '../components/SignIn';
import { api } from '../lib/api';
import { Button, buttonClass, Dialog, Field, Loading, Notice, Select } from '../ui';
import type { ProjectDetail } from './types';

const HERE = /^(localhost|127(\.\d+){3}|\[::1\])$/;

/** How to start this project's scenarios from the script that deploys the site: what to download, and the finished command. */
export function AfterDeployDialog({ project, environment, onClose }: { project: ProjectDetail; environment: string; onClose: () => void }) {
  const [about, setAbout] = useState<(AfterDeploy & { session: Session }) | null>(null);
  const [env, setEnv] = useState(environment);
  const [tag, setTag] = useState('');
  const [token, setToken] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  useEffect(() => {
    Promise.all([api<AfterDeploy>('/api/ci'), api<Session>('/api/session')]).then(([a, session]) => setAbout({ ...a, session }), (e: Error) => setError(e.message));
  }, []);

  const tags = [...new Set(project.scenarios.flatMap((s) => [...s.tags, ...s.row_tags]))].sort();
  const url = about?.url ?? window.location.origin;
  const command = deployCommand({ url, project: project.name, environment: env, tag, certificate: !!about?.certificate });
  const signIn = `export VR_TOKEN=${token ?? '<token>'}`;
  const createToken = async () => {
    setError(null);
    try {
      const name = `deploy ${project.name}`.slice(0, 60);
      setToken((await api<{ token: string }>('/api/tokens', { body: { name, role: 'editor', expiresInDays: 365, projectIds: [project.id] } })).token);
    } catch (err) { setError((err as Error).message); }
  };
  // Without HTTPS there is no clipboard; the text can still be selected.
  const copy = (text: string) => navigator.clipboard?.writeText(text).then(() => setCopied(text), () => setCopied(null));
  const code = (text: string, label: string) => (
    <div className="flex items-start gap-2">
      <code aria-label={label} className="mono min-w-0 flex-1 select-all whitespace-pre-wrap break-words rounded-md bg-surface px-2.5 py-1.5 text-sm">{text}</code>
      <Button size="sm" onClick={() => void copy(text)}>{copied === text ? 'Copied' : 'Copy'}<span className="sr-only"> {label.toLowerCase()}</span></Button>
    </div>
  );

  return (
    <Dialog title="Run after a deploy" size="lg" onClose={onClose} footer={<Button variant="primary" onClick={onClose}>Done</Button>}
      description="The script that deploys the site can start a run when it is done, and wait for the result. It needs Node 18 or newer on that machine.">
      {error && <Notice tone="bad" className="mb-4">{error}</Notice>}
      {!about ? !error && <Loading what="the instructions" /> : (
        <ol className="space-y-5">
          <li>
            <h3 className="font-medium">1. Download into the project of the site</h3>
            <p className="mt-0.5 text-sm text-muted">{about.certificate ? 'The script, and the certificate of this server, which no other machine trusts by itself. Neither is secret.' : 'It is not secret.'}</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <a href="/api/ci/runner" download className={buttonClass()}>vr-ci.mjs</a>
              {about.certificate && <a href="/api/ci/certificate" download className={buttonClass()}>vr-certificate.pem</a>}
            </div>
          </li>
          {about.session.authRequired && (
            <li>
              <h3 className="font-medium">2. Give the machine a token</h3>
              <p className="mb-2 mt-0.5 text-sm text-muted">Keep it out of the repository. It signs in as an editor of this project only, and ends after a year.</p>
              {token || about.session.role !== 'admin' ? code(signIn, 'Token') : <Button onClick={() => void createToken()}>Create token</Button>}
              {token && <p className="mt-1 text-sm text-warn">Copy it now; it is not shown again.</p>}
              {!token && about.session.role !== 'admin' && <p className="mt-1 text-sm text-muted">An administrator creates it here or under Admin.</p>}
            </li>
          )}
          <li>
            <h3 className="font-medium">{about.session.authRequired ? 3 : 2}. Add this to the end of the deploy script</h3>
            <div className="my-2 flex flex-wrap gap-3">
              <Field label="Environment"><Select value={env} onChange={(e) => setEnv(e.target.value)}>{Object.keys(project.settings.environments).map((n) => <option key={n}>{n}</option>)}</Select></Field>
              {tags.length > 0 && <Field label="Scenarios"><Select value={tag} onChange={(e) => setTag(e.target.value)}><option value="">all</option>{tags.map((t) => <option key={t} value={t}>tagged {t}</option>)}</Select></Field>}
            </div>
            {code(command, 'Command')}
            {HERE.test(new URL(url).hostname) && <Notice tone="warn" className="mt-2">You opened this page as {url}, which other machines cannot reach. Open it at this server’s address in the network, or replace it in the command.</Notice>}
            <p className="mt-2 text-sm text-muted">It ends with exit code 0 when everything looks as approved, 1 when something needs a look, and 2 when there is no result. The run is recorded for the checked-out commit. Branches other than {project.settings.defaultBranch} keep references of their own.</p>
          </li>
        </ol>
      )}
    </Dialog>
  );
}
