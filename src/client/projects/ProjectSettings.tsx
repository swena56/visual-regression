import { useEffect, useState, type ReactNode } from 'react';
import { confirmDialog } from '../components/Dialogs';
import { CheckAddress } from '../components/CheckAddress';
import { api, ApiError } from '../lib/api';
import { plural } from '../lib/format';
import { Button, Check, Field, IconButton, Input, Popover, Select, Textarea } from '../ui';
import { screenTraits, type ProjectDetail, type ScreenSize, type Settings } from './types';

function Part({ title, hint, children }: { title: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <section className="grid gap-x-8 gap-y-3 border-b border-line py-6 first:pt-2 xl:grid-cols-[15rem_minmax(0,1fr)]">
      <div><h2 className="font-semibold">{title}</h2>{hint && <p className="mt-1 text-sm text-muted">{hint}</p>}</div>
      <div className="min-w-0 space-y-3">{children}</div>
    </section>
  );
}

/** One entry per line. */
const lines = (text: string) => text.split('\n').map((l) => l.trim()).filter(Boolean);
interface Running { ready: string; gone: string; expression: string; idle: string; readyS: string; path: string; method: string; headers: string; limited: boolean; hosts: string; previews: string; parallel: string; shots: string; keepDays: string; redact: string; seedCrypto: boolean }
const runningOf = (s: Settings): Running => ({
  ready: s.readiness.waitFor.join('\n'), gone: s.readiness.waitForHidden.join('\n'), expression: s.readiness.waitForExpression ?? '', idle: String(s.readiness.networkIdleMs), readyS: String(s.readiness.timeoutMs / 1000),
  path: s.testData?.path ?? '', method: s.testData?.method ?? 'POST', headers: Object.entries(s.testData?.headers ?? {}).map(([k, v]) => `${k}: ${v}`).join('\n'),
  limited: s.network.mode === 'allowlist', hosts: s.network.allowedHosts.join('\n'), previews: s.previewHosts.join('\n'), parallel: s.maxParallel ? String(s.maxParallel) : '',
  shots: s.diagnostics.stepScreenshots, keepDays: String(s.diagnostics.keepDays), redact: s.diagnostics.redact.join('\n'), seedCrypto: s.seedCrypto,
});

interface Screen { name: string; width: string; height: string; dark: boolean; ratio: string; locale: string }
const traitsOf = (s: Screen): Omit<ScreenSize, 'width' | 'height'> => ({
  ...(s.dark ? { colorScheme: 'dark' as const } : {}), ...(Number(s.ratio) !== 1 ? { pixelRatio: Number(s.ratio) } : {}), ...(s.locale.trim() ? { locale: s.locale.trim() } : {}),
});
const LIMITS = { frames: [2, 10], settleMs: [0, 5000], maxAttempts: [1, 10], timeoutS: [1, 900] } as const;
const inRange = (value: string, [min, max]: readonly [number, number], what: string) => {
  const n = Number(value);
  if (value.trim() === '' || !Number.isInteger(n) || n < min || n > max) throw new Error(`${what} must be a whole number from ${min} to ${max}`);
  return n;
};

/** Environments, screen sizes, what makes runs repeatable, branches, retention and step groups. */
export function ProjectSettings({ project, onSaved, onError }: { project: ProjectDetail; onSaved: () => void; onError: (m: string | null) => void }) {
  const [saved, setSaved] = useState(false);
  const [envs, setEnvs] = useState<{ name: string; baseUrl: string; anyCertificate: boolean }[]>([]);
  const [screens, setScreens] = useState<Screen[]>([]);
  const [timezone, setTimezone] = useState('UTC');
  const [locale, setLocale] = useState('en-US');
  const [steady, setSteady] = useState({ frames: '', settleMs: '', maxAttempts: '', timeoutS: '' });
  const [retention, setRetention] = useState<string>('');
  /** Frozen time as a datetime-local value, read as UTC. Blank means the real clock. */
  const [frozen, setFrozen] = useState('');
  const [seed, setSeed] = useState('');
  const [mismatch, setMismatch] = useState('0');
  const [threshold, setThreshold] = useState('0.1');
  const [antialiasing, setAntialiasing] = useState(false);
  const [vars, setVars] = useState<{ name: string; value: string }[]>([]);
  const [defaultBranch, setDefaultBranch] = useState('main');
  const [carryOver, setCarryOver] = useState(false);
  const [replaceOld, setReplaceOld] = useState(true);
  const [running, setRunning] = useState<Running>(() => runningOf(project.settings));
  const change = (c: Partial<Running>) => setRunning((r) => ({ ...r, ...c }));
  const [busy, setBusy] = useState(false);

  const { environments: e0, retentionDays, frozenTime: f0, randomSeed, comparison, defaultBranch: b0, carryOverApprovals, replaceOutdatedRuns } = project.settings;
  const { viewports: v0, timezone: tz0, locale: l0, stability: s0, scriptTimeoutMs: t0 } = project.settings;
  const stored = JSON.stringify([v0, tz0, l0, s0, t0, e0, retentionDays, f0, randomSeed, comparison, project.settings.env, b0, carryOverApprovals, replaceOutdatedRuns, runningOf(project.settings)]);
  useEffect(() => {
    setEnvs(Object.entries(project.settings.environments).map(([name, e]) => ({ name, baseUrl: e.baseUrl, anyCertificate: e.ignoreCertificateErrors ?? false })));
    setScreens(Object.entries(v0).map(([name, v]) => ({ name, width: String(v.width), height: String(v.height), dark: v.colorScheme === 'dark', ratio: String(v.pixelRatio ?? 1), locale: v.locale ?? '' })));
    setTimezone(tz0);
    setLocale(l0);
    setSteady({ frames: String(s0.frames), settleMs: String(s0.settleMs), maxAttempts: String(s0.maxAttempts), timeoutS: String(Math.round(t0 / 1000)) });
    setRetention(project.settings.retentionDays ? String(project.settings.retentionDays) : '');
    setFrozen(project.settings.frozenTime ? new Date(project.settings.frozenTime).toISOString().slice(0, 16) : '');
    setSeed(project.settings.randomSeed === undefined ? '' : String(project.settings.randomSeed));
    setMismatch(String(project.settings.comparison.maxMismatchPct));
    setThreshold(String(project.settings.comparison.colorThreshold));
    setAntialiasing(project.settings.comparison.includeAntialiasing);
    setVars(Object.entries(project.settings.env).map(([name, value]) => ({ name, value })));
    setDefaultBranch(project.settings.defaultBranch);
    setCarryOver(project.settings.carryOverApprovals);
    setReplaceOld(project.settings.replaceOutdatedRuns);
    setRunning(runningOf(project.settings));
    // Compared by content: loading the project again, for example after saving a secret, must not undo what is being typed here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id, stored]);

  const save = async () => {
    setBusy(true);
    setSaved(false);
    onError(null);
    try {
      const environments: Settings['environments'] = {};
      for (const e of envs) {
        if (!e.name.trim()) continue;
        if (environments[e.name.trim()]) throw new Error(`environment "${e.name}" appears twice`);
        environments[e.name.trim()] = { baseUrl: e.baseUrl.trim(), ...(e.anyCertificate ? { ignoreCertificateErrors: true } : {}) };
      }
      const viewports: Settings['viewports'] = {};
      for (const v of screens) {
        const name = v.name.trim();
        if (!name && !v.width.trim() && !v.height.trim()) continue;
        if (!name) throw new Error('give each screen size a name');
        if (viewports[name]) throw new Error(`screen size "${name}" appears twice`);
        viewports[name] = { width: inRange(v.width, [160, 7680], `the width of "${name}"`), height: inRange(v.height, [160, 4320], `the height of "${name}"`), ...traitsOf(v) };
      }
      if (!Object.keys(viewports).length) throw new Error('keep at least one screen size');
      const stability = {
        ...s0, frames: inRange(steady.frames, LIMITS.frames, 'matching frames'), settleMs: inRange(steady.settleMs, LIMITS.settleMs, 'the pause between frames'),
        maxAttempts: inRange(steady.maxAttempts, LIMITS.maxAttempts, 'attempts'),
      };
      const timeoutS = inRange(steady.timeoutS, LIMITS.timeoutS, 'the time limit');
      const days = retention.trim() === '' ? undefined : Number(retention);
      if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 3650)) throw new Error('retention must be a whole number of days, 1 to 3650');
      const seedValue = seed.trim() === '' ? undefined : Number(seed);
      if (seedValue !== undefined && !Number.isSafeInteger(seedValue)) throw new Error('random seed must be a whole number, or blank for real randomness');
      const allowance = Number(mismatch);
      if (mismatch.trim() === '' || !(allowance >= 0 && allowance <= 100)) throw new Error('allowed difference must be a percentage from 0 to 100');
      const colorThreshold = Number(threshold);
      if (threshold.trim() === '' || !(colorThreshold >= 0 && colorThreshold <= 1)) throw new Error('colour tolerance must be a number from 0 to 1');
      const env: Record<string, string> = {};
      for (const v of vars) {
        const name = v.name.trim();
        if (!name && !v.value) continue;
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`"${name}" is not a variable name: use letters, digits and underscores, not starting with a digit`);
        if (name in env) throw new Error(`variable "${name}" appears twice`);
        env[name] = v.value;
      }
      const headers: Record<string, string> = {};
      for (const l of lines(running.headers)) {
        const colon = l.indexOf(':');
        if (colon < 1) throw new Error(`"${l}" is not a header: write "Name: value"`);
        headers[l.slice(0, colon).trim()] = l.slice(colon + 1).trim();
      }
      const readySeconds = Number(running.readyS);
      if (!(readySeconds >= 0.5 && readySeconds <= 120)) throw new Error('the time to get ready must be 0.5 to 120 seconds');
      const { testData: _t, maxParallel: _m, ...kept } = project.settings;
      const execution = {
        seedCrypto: running.seedCrypto, previewHosts: lines(running.previews),
        readiness: { waitFor: lines(running.ready), waitForHidden: lines(running.gone), networkIdleMs: inRange(running.idle, [0, 10_000], 'the quiet time of the network'), timeoutMs: Math.round(readySeconds * 1000), ...(running.expression.trim() ? { waitForExpression: running.expression.trim() } : {}) },
        network: { mode: running.limited ? 'allowlist' : 'open', allowedHosts: lines(running.hosts) },
        diagnostics: { stepScreenshots: running.shots, keepDays: inRange(running.keepDays, [1, 365], 'the days to keep pictures'), redact: lines(running.redact) },
        ...(running.path.trim() ? { testData: { path: running.path.trim(), method: running.method, headers } } : {}),
        ...(running.parallel.trim() ? { maxParallel: inRange(running.parallel, [1, 100], 'scenarios at the same time') } : {}),
      };
      const storedTime = project.settings.frozenTime;
      // The field holds minutes only: keep the stored value, seconds included, unless it was changed.
      const frozenTime = !frozen ? undefined : storedTime && new Date(storedTime).toISOString().slice(0, 16) === frozen ? storedTime : `${frozen}:00.000Z`;
      // Sign-in profiles and step groups are managed by their own routes; the server keeps the stored ones.
      const { stepGroups: _g, retentionDays: _r, authProfiles: _a, frozenTime: _f, randomSeed: _s, ...rest } = kept as Settings & { authProfiles?: unknown };
      await api(`/api/projects/${project.id}/settings`, {
        method: 'PUT',
        body: {
          ...rest, ...execution, environments, viewports, env, stability, timezone: timezone.trim() || 'UTC', locale: locale.trim() || 'en-US',
          // Shown in whole seconds: an exact value set through the API stays unless it was changed here.
          scriptTimeoutMs: timeoutS === Math.round(t0 / 1000) ? t0 : timeoutS * 1000, comparison: { ...rest.comparison, maxMismatchPct: allowance, colorThreshold, includeAntialiasing: antialiasing },
          defaultBranch: defaultBranch.trim() || 'main', carryOverApprovals: carryOver, replaceOutdatedRuns: replaceOld,
          ...(frozenTime ? { frozenTime } : {}), ...(seedValue !== undefined ? { randomSeed: seedValue } : {}),
          ...(days !== undefined ? { retentionDays: days } : {}),
        },
      });
      onSaved();
      setSaved(true);
    } catch (err) {
      onError(err instanceof ApiError ? (err.body?.message ?? err.message) : (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const deleteGroup = async (name: string) => {
    if (!(await confirmDialog({ title: `Delete the step group "${name}"?`, message: 'Scenarios that already use its steps keep their copies.', confirmLabel: 'Delete group', danger: true }))) return;
    try { await api(`/api/projects/${project.id}/step-groups/${encodeURIComponent(name)}`, { method: 'DELETE' }); onSaved(); } catch (err) { onError(String(err)); }
  };

  const groups = Object.entries(project.settings.stepGroups ?? {});
  return (
    <div className="max-w-4xl" onChange={() => setSaved(false)} onClickCapture={() => setSaved(false)}>
      <Part title="Environments" hint="Where the site runs. Each run uses one of them.">
        {envs.map((e, i) => (
          <div key={i} className="space-y-2">
            <div className="flex gap-2">
              <Input aria-label={`Name of environment ${i + 1}`} value={e.name} onChange={(ev) => setEnvs(envs.map((x, j) => (j === i ? { ...x, name: ev.target.value } : x)))} placeholder="staging" className="w-28 shrink-0 sm:w-36" />
              <Input aria-label={`Address of ${e.name || 'the new environment'}`} value={e.baseUrl} onChange={(ev) => setEnvs(envs.map((x, j) => (j === i ? { ...x, baseUrl: ev.target.value } : x)))} placeholder="https://staging.example.com" className="flex-1" />
              <IconButton icon="trash" label={`Remove ${e.name || 'environment'}`} onClick={() => setEnvs(envs.filter((_, j) => j !== i))} />
            </div>
            {(e.anyCertificate || /^https:/i.test(e.baseUrl.trim())) && (
              <Check name={`anyCertificate-${i}`} checked={e.anyCertificate} onChange={(ev) => setEnvs(envs.map((x, j) => (j === i ? { ...x, anyCertificate: ev.target.checked } : x)))}
                label={`Ignore certificate errors${e.name ? ` in ${e.name}` : ''}`} hint="For a site with a self-signed certificate (ERR_CERT_AUTHORITY_INVALID). Only for a network you trust: nothing proves that it is the real site." />
            )}
            {/^https?:\/\/./i.test(e.baseUrl.trim()) && (
              <CheckAddress name={e.name} address={e.baseUrl} anyCertificate={e.anyCertificate} onAnyCertificate={() => setEnvs(envs.map((x, j) => (j === i ? { ...x, anyCertificate: true } : x)))} />
            )}
          </div>
        ))}
        <Button size="sm" icon="plus" onClick={() => setEnvs([...envs, { name: '', baseUrl: '', anyCertificate: false }])}>Add environment</Button>
        <Field label="Hosts for previews (optional)" hint="One per line, such as *.preview.example.com. A run may then test an address on them instead of the environment's own, from CI with --base-url. It sends sign-in details and secret variables there, so list only hosts of your own.">
          <Textarea name="previewHosts" rows={2} className="mono" value={running.previews} onChange={(e) => change({ previews: e.target.value })} spellCheck={false} />
        </Field>
      </Part>
      <Part title="Screen sizes" hint="Scenarios are captured at the sizes they list. For dark mode or another language, add a size such as “desktop dark”. References belong to a size's name.">
        {screens.map((v, i) => {
          const set = (change: Partial<Screen>) => setScreens(screens.map((x, j) => (j === i ? { ...x, ...change } : x)));
          return (
            <div key={i} className="flex flex-wrap items-center gap-2">
              <Input aria-label={`Name of screen size ${i + 1}`} value={v.name} onChange={(e) => set({ name: e.target.value })} placeholder="laptop" className="w-28 min-w-0 sm:w-36" />
              <Input aria-label={`Width of ${v.name || 'the new size'}`} value={v.width} onChange={(e) => set({ width: e.target.value })} inputMode="numeric" placeholder="1280" className="w-20" />
              <span aria-hidden className="text-muted">×</span>
              <Input aria-label={`Height of ${v.name || 'the new size'}`} value={v.height} onChange={(e) => set({ height: e.target.value })} inputMode="numeric" placeholder="800" className="w-20" />
              <Popover label={`Colours, density and language of ${v.name || 'the new size'}`} panel={() => (
                <div className="w-64 space-y-3 p-2">
                  <Field label="Colours"><Select value={v.dark ? 'dark' : 'light'} onChange={(e) => set({ dark: e.target.value === 'dark' })}><option value="light">Light</option><option value="dark">Dark</option></Select></Field>
                  <Field label="Pixel density" hint={Number(v.ratio) === 1 ? undefined : 'Pictures have more pixels, so they take longer and more space.'}>
                    <Select value={v.ratio} onChange={(e) => set({ ratio: e.target.value })}>{[...new Set(['1', '1.5', '2', '3', v.ratio])].map((r) => <option key={r} value={r}>{r}×</option>)}</Select>
                  </Field>
                  <Field label="Language" hint="Blank for the project's."><Input value={v.locale} onChange={(e) => set({ locale: e.target.value })} placeholder={locale} /></Field>
                </div>
              )}>{screenTraits(traitsOf(v)) || 'light · 1×'}</Popover>
              <IconButton icon="trash" label={`Remove ${v.name || 'screen size'}`} onClick={() => setScreens(screens.filter((_, j) => j !== i))} />
            </div>
          );
        })}
        <Button size="sm" icon="plus" onClick={() => setScreens([...screens, { name: '', width: '', height: '', dark: false, ratio: '1', locale: '' }])}>Add screen size</Button>
        <p className="text-sm text-muted">Changing a size makes its next captures differ from their references. Scenarios have to list a new size before they use it.</p>
      </Part>
      <Part title="Repeatable runs" hint="Fixed values make a page look the same on every run. Leave one blank to use the real clock or real randomness.">
        <div className="flex flex-wrap gap-4">
          <Field label="Fixed date and time (UTC)"><Input type="datetime-local" name="frozenTime" value={frozen} onChange={(e) => setFrozen(e.target.value)} /></Field>
          <Field label="Random seed"><Input name="randomSeed" value={seed} onChange={(e) => setSeed(e.target.value)} inputMode="numeric" placeholder="off" className="w-28" /></Field>
        </div>
        <div className="flex flex-wrap gap-4">
          <Field label="Time zone"><Input name="timezone" list="time-zones" value={timezone} onChange={(e) => setTimezone(e.target.value)} placeholder="UTC" className="w-52" /></Field>
          <datalist id="time-zones">{['UTC', ...Intl.supportedValuesOf('timeZone')].map((z) => <option key={z} value={z} />)}</datalist>
          <Field label="Locale"><Input name="locale" value={locale} onChange={(e) => setLocale(e.target.value)} placeholder="en-US" className="w-28" /></Field>
        </div>
        <Check name="seedCrypto" checked={running.seedCrypto} onChange={(e) => change({ seedCrypto: e.target.checked })} label="Use the seed for crypto.randomUUID() and getRandomValues() too" hint="Needs a random seed. Leave it off if the application uses them to sign in or to talk to its server." />
        <p className="text-sm text-muted">Changing the date, seed, time zone or locale can change how pages look, so existing references may need approving again.</p>
      </Part>
      <Part title="Comparison" hint="What counts as a change. Stricter is safer: every bit of tolerance can also hide a real change.">
        <div className="flex flex-wrap gap-4">
          <Field label="Allowed difference (%)"><Input name="maxMismatchPct" value={mismatch} onChange={(e) => setMismatch(e.target.value)} inputMode="decimal" className="w-28" /></Field>
          <Field label="Colour tolerance (0 to 1)"><Input name="colorThreshold" value={threshold} onChange={(e) => setThreshold(e.target.value)} inputMode="decimal" className="w-28" /></Field>
        </div>
        <Check name="includeAntialiasing" checked={antialiasing} onChange={(e) => setAntialiasing(e.target.checked)} label="Count smoothed edges as changes"
          hint="Off, pixels that differ only in how text and edges are smoothed are ignored." />
      </Part>
      <Part title="Variables" hint={<>Scripts read them as <code>env.NAME</code>. For passwords and keys use secret variables, under Sign-in &amp; secrets.</>}>
        {vars.map((v, i) => (
          <div key={i} className="flex gap-2">
            <Input aria-label="Variable name" value={v.name} onChange={(e) => setVars(vars.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} placeholder="FEATURE_FLAG" className="mono w-36 min-w-0 sm:w-52" />
            <Input aria-label={`Value of ${v.name || 'the new variable'}`} value={v.value} onChange={(e) => setVars(vars.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} placeholder="on" className="min-w-0 flex-1" />
            <IconButton icon="trash" label={`Remove ${v.name || 'variable'}`} onClick={() => setVars(vars.filter((_, j) => j !== i))} />
          </div>
        ))}
        <Button size="sm" icon="plus" onClick={() => setVars([...vars, { name: '', value: '' }])}>Add variable</Button>
      </Part>
      <Part title="Waiting for a steady page" hint="A screenshot counts once several frames in a row are the same. A page that never settles is reported as unstable.">
        <div className="flex flex-wrap gap-4">
          <Field label="Matching frames"><Input name="frames" value={steady.frames} onChange={(e) => setSteady({ ...steady, frames: e.target.value })} inputMode="numeric" className="w-28" /></Field>
          <Field label="Pause between (ms)"><Input name="settleMs" value={steady.settleMs} onChange={(e) => setSteady({ ...steady, settleMs: e.target.value })} inputMode="numeric" className="w-28" /></Field>
          <Field label="Attempts"><Input name="maxAttempts" value={steady.maxAttempts} onChange={(e) => setSteady({ ...steady, maxAttempts: e.target.value })} inputMode="numeric" className="w-28" /></Field>
          <Field label="Time limit per scenario (s)"><Input name="timeoutS" value={steady.timeoutS} onChange={(e) => setSteady({ ...steady, timeoutS: e.target.value })} inputMode="numeric" className="w-28" /></Field>
        </div>
      </Part>
      <Part title="Ready when" hint="What must be true before any screenshot is taken, besides loaded fonts and images. A scenario fails with the condition that was not met.">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="These are visible" hint="One CSS selector per line"><Textarea name="readyVisible" rows={2} className="mono" value={running.ready} onChange={(e) => change({ ready: e.target.value })} placeholder="[data-ready]" /></Field>
          <Field label="These are gone" hint="One CSS selector per line"><Textarea name="readyHidden" rows={2} className="mono" value={running.gone} onChange={(e) => change({ gone: e.target.value })} placeholder=".spinner" /></Field>
        </div>
        <Field label="This expression is true"><Input name="readyExpression" className="mono" value={running.expression} onChange={(e) => change({ expression: e.target.value })} placeholder="window.appReady === true" /></Field>
        <div className="flex flex-wrap gap-4">
          <Field label="Network quiet for (ms)"><Input name="readyIdle" value={running.idle} onChange={(e) => change({ idle: e.target.value })} inputMode="numeric" className="w-28" /></Field>
          <Field label="Wait at most (s)"><Input name="readySeconds" value={running.readyS} onChange={(e) => change({ readyS: e.target.value })} inputMode="decimal" className="w-28" /></Field>
        </div>
      </Part>
      <Part title="Test data" hint="A request sent before every scenario, so the application always starts with the same data. A scenario fails when the answer is an error.">
        <div className="flex flex-wrap gap-4">
          <Field label="Method"><Select name="testDataMethod" value={running.method} onChange={(e) => change({ method: e.target.value })}>{['POST', 'PUT', 'DELETE', 'GET'].map((m) => <option key={m}>{m}</option>)}</Select></Field>
          <Field label="Address, or a path of the environment" className="min-w-52 flex-1"><Input name="testDataPath" value={running.path} onChange={(e) => change({ path: e.target.value })} placeholder="none, or /test/reset" /></Field>
        </div>
        <Field label="Headers" hint="One per line. ${NAME} stands for a variable or a secret variable."><Textarea name="testDataHeaders" rows={2} className="mono" value={running.headers} onChange={(e) => change({ headers: e.target.value })} placeholder="Authorization: Bearer ${RESET_TOKEN}" /></Field>
        <p className="text-sm text-muted">Scenarios that run at the same time share this data. Limit them to one at a time below if they change it.</p>
      </Part>
      <Part title="Network and load" hint="Which hosts scenarios may reach, and how much this project runs at once.">
        <Check name="limitNetwork" checked={running.limited} onChange={(e) => change({ limited: e.target.checked })} label="Only let scenarios reach the environment's host and those below" hint="Everything else fails to load, such as analytics and ads. In a sandbox this also covers requests of the script itself; the Monitor page says whether there is one." />
        {running.limited && <Field label="Other hosts" hint="One per line, such as cdn.example.com or *.example.com"><Textarea name="allowedHosts" rows={3} className="mono" value={running.hosts} onChange={(e) => change({ hosts: e.target.value })} /></Field>}
        <Field label="Scenarios at the same time" className="w-52"><Input name="maxParallel" value={running.parallel} onChange={(e) => change({ parallel: e.target.value })} inputMode="numeric" placeholder="as many as fit" /></Field>
      </Part>
      <Part title="Diagnostics" hint="What is kept to find out why a scenario failed or a page did not settle.">
        <div className="flex flex-wrap gap-4">
          <Field label="A picture before each step"><Select name="stepScreenshots" value={running.shots} onChange={(e) => change({ shots: e.target.value })}><option value="on-failure">kept when it fails</option><option value="always">always kept</option><option value="off">never taken</option></Select></Field>
          <Field label="Keep pictures and HTML for (days)"><Input name="keepDays" value={running.keepDays} onChange={(e) => change({ keepDays: e.target.value })} inputMode="numeric" className="w-28" /></Field>
        </div>
        <Field label="Never record text that matches" hint="Regular expressions, one per line. Secrets and passwords of this project are always taken out. Pictures are covered by masks instead."><Textarea name="redact" rows={2} className="mono" value={running.redact} onChange={(e) => change({ redact: e.target.value })} placeholder="customer-\d+" /></Field>
      </Part>
      <Part title="Git branches" hint="Runs of other branches keep their own references, so approving a change there does not affect anyone else.">
        <Field label="Default branch" className="w-52"><Input name="defaultBranch" value={defaultBranch} onChange={(e) => setDefaultBranch(e.target.value)} className="mono" /></Field>
        <Check name="carryOverApprovals" checked={carryOver} onChange={(e) => setCarryOver(e.target.checked)} label="Carry approvals over after a merge"
          hint="When the default branch shows exactly the image someone approved on a branch in the last 90 days, accept it without asking again. When off, each change is approved once more after the merge." />
        <Check name="replaceOutdatedRuns" checked={replaceOld} onChange={(e) => setReplaceOld(e.target.checked)} label="Stop runs for outdated commits"
          hint="A run for another commit of the same branch cancels unfinished runs of the same scenarios. Never on the default branch." />
      </Part>
      <Part title="Clean-up" hint="Finished runs older than this are deleted. References are kept.">
        <Field label="Keep finished runs for (days)" className="w-52"><Input value={retention} onChange={(e) => setRetention(e.target.value)} inputMode="numeric" placeholder="keep everything" /></Field>
      </Part>
      {/* Below zero by the padding of the scrolling page, or the form would show through underneath. */}
      <div className="sticky -bottom-4 z-10 flex md:-bottom-6 items-center gap-3 border-b border-line bg-canvas py-3">
        <Button variant="primary" disabled={busy} onClick={save}>Save settings</Button>
        {saved && <span role="status" className="text-sm text-ok">Saved</span>}
      </div>
      <Part title="Step groups" hint="Steps shared by several scenarios. Changes here apply at once.">
        {groups.length === 0 && <p className="text-sm text-muted">None yet. Save steps as a group in a scenario.</p>}
        <ul>
          {groups.map(([name, steps]) => (
            <li key={name} className="flex items-center gap-2"><span className="flex-1">{name} <span className="text-sm text-muted">{plural(steps.length, 'step')}</span></span>
              <IconButton icon="trash" label={`Delete ${name}`} onClick={() => void deleteGroup(name)} /></li>
          ))}
        </ul>
      </Part>
    </div>
  );
}
