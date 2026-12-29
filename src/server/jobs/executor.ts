import { areasOf } from '../services/ignoredAreas.js';
import type { TraceEvent } from '../../shared/explanation.js';
import type { Phase } from '../../shared/execution.js';
import { adviseUnstable } from '../capture/advice.js';
import { keepArtifact, saveDiagnosticFiles, type DiagnosticFile } from '../services/diagnostics.js';
import { profileAt } from '../capture/login.js';
import { allowedHosts, hostAllowed, testDataRequest } from '../services/executionPolicy.js';
import { NO_PROGRESS, type Progress } from './progress.js';
import { watchResources, type Usage } from './processTree.js';
import { gunzipSync, gzipSync } from 'node:zlib';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Config } from '../config.js';
import { withTx, type Db } from '../db/index.js';
import { carryOver, resolveBaseline, type Baseline, type Checkpoint } from '../services/baselines.js';
import type { ArtifactStore } from '../storage/artifacts.js';
import { DEVICE_SCALE_FACTOR } from '../capture/engine.js';
import type { PageSnapshot } from '../capture/snapshot.js';
import { explain, explainUnstable } from '../compare/pageDiff.js';
import { DEFAULT_STABILITY } from '../capture/stability.js';
import { withDefaults, type ProjectSettingsT } from '../routes/schemas.js';
import { compileStart, revisionOf } from '../scripts/builder.js';
import { rowValues, type ScenarioTable } from '../../shared/table.js';
import { ensureSdkPackage } from '../scripts/sdkPackage.js';
import { mapStrings, redactor, scrubText } from '../security/redact.js';
import { decryptSecret } from '../security/secrets.js';
import { comparisonFor, ownSettings, SETTINGS_COLUMNS, type Aside, type OwnLimits, type SettingsRow } from '../services/checkpointSettings.js';
import { pngSize } from '../services/dimensions.js';
import { startProblem } from '../services/startGroup.js';
import {
  errorOf, InfraError, ScriptError, TimeoutError, type CheckpointResult, type Diagnostics, type FromHost, type ReferenceAnswer, type ScenarioJob, type StartTimes, type ToHost, IDLE_EXIT,
} from './protocol.js';
import { networkMode, ScriptProcess, type HostPool } from './hostPool.js';

export { InfraError, ScriptError, TimeoutError, type Diagnostics } from './protocol.js';
export { redactor } from '../security/redact.js';

export interface RunItemRow {
  id: string;
  run_id: string;
  scenario_id: string;
  viewport: string;
  /** The row of the scenario's table. Empty when it has none. */
  row_key: string;
  browser_key: string;
  worker_id: string;
  /** The claim this execution works under. Results are refused once the item was claimed again, by whichever worker. */
  lease_id: string;
}

export interface ExecutionResult {
  captures: number;
  diagnostics: Diagnostics;
  usage: Usage | null;
}

interface Deps {
  db: Db;
  store: ArtifactStore;
  config: Config;
  /** Processes started in advance. Without it each scenario starts its own. */
  hosts?: HostPool;
  log: (msg: string) => void;
}

/** Time a script process gets to start, load the script and open a browser. */
const START_LIMIT_MS = 90_000;
/** The script process enforces its own time limit; this much later it is assumed to be stuck and is killed. */
const STUCK_MARGIN_MS = 3_000;
/** Time a failed script gets for a last screenshot and for closing its browser. */
const LAST_LOOK_MS = 10_000;

const SNAPSHOT_MIME = 'application/vnd.visual-regression.page+gzip';


/**
 * Executes one run item (scenario x viewport, and row if it has a table) in its own process and browser. Every capture is persisted before the
 * next checkpoint starts, so an aborted run keeps the results it already produced.
 *
 * Abort: the script process and its browser are killed at once. The caller treats the resulting error as a cancellation.
 */
export async function executeRunItem(deps: Deps, item: RunItemRow, signal: AbortSignal, progress: Progress = NO_PROGRESS): Promise<ExecutionResult> {
  const { db, config } = deps;
  const row = (await db.query<{ base_url: string; environment: string; settings: unknown; script_path: string; baseline_branch: string; base_commits: string[] | null; start_group: string | null; data: ScenarioTable | null }>(
    `SELECT s.start_group, s.data, r.baseline_branch, r.base_commits, r.base_url, r.environment, p.settings, s.script_path
       FROM run_items i
       JOIN runs r ON r.id = i.run_id
       JOIN projects p ON p.id = r.project_id
       JOIN scenarios s ON s.id = i.scenario_id
      WHERE i.id = $1`,
    [item.id],
  )).rows[0];
  if (!row) throw new ScriptError('run item no longer exists');
  const settings = withDefaults(row.settings);
  const viewportSize = settings.viewports[item.viewport];
  if (!viewportSize) throw new ScriptError(`viewport "${item.viewport}" is not defined for this project`);
  const values = item.row_key && row.data ? rowValues(row.data, item.row_key) : null;
  if (item.row_key && !values) throw new ScriptError(`the scenario's table no longer has the row "${item.row_key}"`);

  const scriptFile = path.join(config.scriptsDir, row.script_path);
  // Content hash identifies the exact script revision that produced a capture.
  const script = await readFile(scriptFile).catch(() => null);
  if (!script) throw new ScriptError(`script file not found: ${row.script_path}`);
  await ensureSdkPackage(config.scriptsDir);
  let start: ScenarioJob['start'];
  if (row.start_group !== null) {
    const problem = startProblem(row.start_group, settings.stepGroups[row.start_group]);
    if (problem) throw new ScriptError(`cannot run the start script: ${problem}`);
    start = { group: row.start_group, source: compileStart(settings.stepGroups[row.start_group]) };
  }

  const secrets = decryptVariables(settings);
  // Sign-in credentials join the list once a script asks for them.
  const known = Object.values(secrets);
  let redactKnown = redactor(known);
  const redact = (s: string) => redactKnown(s);
  progress.redactWith((s) => scrubText(redact(s)));
  const recorder = new CheckpointRecorder(deps, item, settings, revisionOf(script, start?.source), redact, { branch: row.baseline_branch, baseCommits: row.base_commits });
  const hosts = allowedHosts(settings, row.base_url);
  /** The environment's own address, when this run is of a preview. An environment that was changed since is no preview. */
  const usual = hostAllowed(new URL(row.base_url).hostname, settings.previewHosts) ? settings.environments[row.environment]?.baseUrl : undefined;
  const job: ScenarioJob = {
    scriptFile,
    start,
    setup: {
      viewport: { name: item.viewport, ...viewportSize },
      timezone: settings.timezone,
      locale: settings.locale,
      frozenTime: settings.frozenTime,
      randomSeed: settings.randomSeed,
      seedCrypto: settings.seedCrypto,
    },
    baseUrl: row.base_url,
    ignoreCertificateErrors: settings.environments[row.environment]?.ignoreCertificateErrors ?? false,
    row: values,
    env: { ...settings.env, ...secrets, BASE_URL: row.base_url, ENVIRONMENT: row.environment, VIEWPORT: item.viewport },
    timeoutMs: settings.scriptTimeoutMs,
    policy: { ...DEFAULT_STABILITY, ...settings.stability },
    authProfiles: Object.fromEntries(Object.entries(settings.authProfiles).map(([name, { passwordCipher: _c, ...p }]) => [name, usual && usual !== row.base_url ? profileAt(p, usual, row.base_url) : p])),
    chromiumPath: config.chromiumPath,
    readiness: settings.readiness,
    allowedHosts: hosts,
    network: networkMode(config, hosts),
    testData: testDataRequest(settings, row.base_url, { ...settings.env, ...secrets }),
    stepScreenshots: settings.diagnostics.stepScreenshots !== 'off',
    redact: settings.diagnostics.redact,
  };
  const files: DiagnosticFile[] = [];
  let usage: Usage | null = null;
  const keepFiles = async () => {
    try { await saveDiagnosticFiles(deps, item, files, settings.diagnostics.keepDays); } catch (err) { deps.log(`${item.id}: diagnostic files could not be kept: ${(err as Error).message}`); }
  };
  try {
    const diagnostics = await runInProcess(deps, job, signal, progress, files, (u) => { usage = u; }, {
      credential: async (name) => {
        const profile = settings.authProfiles[name as string];
        if (!profile) throw new ScriptError(`auth profile "${String(name)}" is not defined for this project`);
        let secret: string;
        try {
          secret = decryptSecret(profile.passwordCipher);
        } catch {
          throw new ScriptError(`cannot decrypt credentials for profile "${String(name)}": check SECRET_KEY`);
        }
        known.push(...(profile.kind === 'cookies' ? (JSON.parse(secret) as { value: string }[]).map((c) => c.value) : [secret]));
        redactKnown = redactor(known);
        return secret;
      },
      reference: (key) => recorder.reference(key),
      record: (result) => recorder.record(result as CheckpointResult),
    }, (version) => { recorder.browserVersion = version; });
    progress.phase('finalizing');
    if (recorder.unstable || settings.diagnostics.stepScreenshots === 'always') await keepFiles();
    return { captures: recorder.count, diagnostics: redactAll(diagnostics, redact), usage };
  } catch (err) {
    if (!signal.aborted) { progress.phase('finalizing'); }
    if (err instanceof ScriptError && err.dom) files.push({ kind: 'dom', name: 'The page when it failed', bytes: Buffer.from(redact(err.dom)) });
    // Also for a problem of the infrastructure: what the page did last is often the only trace of it.
    if (!signal.aborted) await keepFiles();
    if (err instanceof ScriptError || err instanceof InfraError) {
      const message = scrubText(redact(err.message));
      if (err instanceof ScriptError && err.screenshot) await recorder.keepFailure(asBuffer(err.screenshot));
      const diagnostics = err.diagnostics && redactAll(err.diagnostics, redact);
      throw Object.assign(errorOf(err instanceof TimeoutError ? 'timeout' : err instanceof ScriptError ? 'script' : 'infra', message, diagnostics), { usage });
    }
    throw Object.assign(new InfraError((err as Error).message ?? String(err)), { usage });
  }
}

function decryptVariables(settings: ProjectSettingsT): Record<string, string> {
  return Object.fromEntries(Object.entries(settings.secretEnv).map(([name, cipher]) => {
    try {
      return [name, decryptSecret(cipher)];
    } catch {
      throw new ScriptError(`cannot decrypt the secret variable "${name}": check SECRET_KEY`);
    }
  }));
}

const redactAll = (d: Diagnostics, redact: (s: string) => string): Diagnostics => mapStrings(d, (s) => scrubText(redact(s)));

type Handlers = { credential: (a: unknown) => Promise<string>; reference: (a: unknown) => Promise<ReferenceAnswer>; record: (a: unknown) => Promise<null> };

/** Step screenshots kept of one scenario: the last ones, which lead up to the failure. */
const MAX_SHOTS = 30;

async function runInProcess(
  { config, hosts }: Deps, job: ScenarioJob, signal: AbortSignal, progress: Progress, files: DiagnosticFile[], onUsage: (u: Usage | null) => void, handlers: Handlers, onBrowser: (version: string) => void,
): Promise<Diagnostics> {
  const asked = Date.now();
  const passTurn = await hosts?.turn(signal);
  const turn = Date.now() - asked;
  let host: ScriptProcess;
  try {
    if (signal.aborted) throw new InfraError('cancelled before start');
    host = hosts ? hosts.take(job.network) : new ScriptProcess(config, job.network);
  } catch (err) { passTurn?.(); throw err; }
  const { child, sandboxed } = host;
  let watchdog: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const printed: string[] = [];
  let lastError = '';
  /** What the process told as it went, for when it is stopped before it can report. */
  const seen: TraceEvent[] = [];
  let started = Date.now();
  let version: string | undefined;
  const phases: Partial<Record<Phase, number>> = {};
  let start: StartTimes | undefined;
  let current: { phase: Phase; since: number } = { phase: 'preparing', since: asked };
  const enter = (phase: Phase) => {
    phases[current.phase] = (phases[current.phase] ?? 0) + Date.now() - current.since;
    current = { phase, since: Date.now() };
    progress.phase(phase);
  };
  const withPhases = (d: Diagnostics): Diagnostics => { enter('finalizing'); return { ...d, phases, ...(start ? { start } : {}) }; };
  const partial = (): Diagnostics => withPhases({ consoleErrors: [], failedRequests: [], pageErrors: [], logs: printed, events: seen, browserVersion: version, partial: true });
  child.stdout?.on('data', (b: Buffer) => { if (printed.length < 200) printed.push(...b.toString().split('\n').filter(Boolean)); });
  child.stderr?.on('data', (b: Buffer) => { lastError = (lastError + b.toString()).slice(-4000); });

  let resources: ReturnType<typeof watchResources> | undefined;
  try {
    return await new Promise<Diagnostics>((resolve, reject) => {
      const limit = (ms: number, message: string, kind: 'script' | 'infra' | 'timeout' = 'timeout') => {
        clearTimeout(watchdog);
        watchdog = setTimeout(() => reject(errorOf(kind, message, partial())), ms);
      };
      resources = watchResources(child.pid, { memoryMb: config.runMemoryMb, cpuSeconds: config.runCpuSeconds }, (why) => reject(new ScriptError(why, partial())));
      onAbort = () => reject(new InfraError('cancelled'));
      signal.addEventListener('abort', onAbort, { once: true });
      limit(START_LIMIT_MS, `the script did not start within ${START_LIMIT_MS / 1000} s; it may be stuck in code outside run()`);

      const answer = (m: ToHost) => host.send(m);
      if (host.proxy) {
        host.proxy.onBlocked = (name) => {
          const text = `blocked by the project's network policy: ${name}`;
          if (printed.length < 200) printed.push(text);
          progress.event('request', text);
        };
        host.proxy.allow(job.allowedHosts ?? []);
      }
      let heard = false;
      child.on('message', (m: FromHost) => {
        heard = true;
        if (m.type === 'browser') { version = m.version; onBrowser(m.version); }
        else if (m.type === 'running') { passTurn?.(); start = { ...(turn > 50 ? { turn } : {}), ...m.start }; started = Date.now(); enter('executing'); limit(job.timeoutMs + STUCK_MARGIN_MS, `scenario exceeded ${job.timeoutMs} ms`); }
        else if (m.type === 'failing') limit(LAST_LOOK_MS, m.message, m.kind);
        else if (m.type === 'phase') enter(m.phase);
        else if (m.type === 'event') { if (seen.length < 1000) seen.push({ at: Date.now() - started, kind: m.kind as TraceEvent['kind'], text: m.text }); progress.event(m.kind, m.text); }
        else if (m.type === 'shot') {
          files.push({ kind: 'step', name: m.name, atMs: m.at, bytes: asBuffer(m.image) });
          if (files.length > MAX_SHOTS) files.shift();
        }
        else if (m.type === 'request') {
          // Nothing may be recorded for a run that is over.
          if (signal.aborted) return;
          handlers[m.method](m.args).then(
            (value) => answer({ type: 'reply', id: m.id, ok: true, value }),
            (err) => {
              // The database or disk failed: end the item here, so a script that catches errors cannot hide it.
              if (!(err instanceof ScriptError)) reject(err instanceof InfraError ? err : new InfraError((err as Error).message));
              else answer({ type: 'reply', id: m.id, ok: false, kind: 'script', message: err.message });
            });
        } else {
          const diagnostics = withPhases({ ...m.diagnostics, logs: [...m.diagnostics.logs, ...printed] });
          if (!m.error) { resolve(diagnostics); return; }
          const err = errorOf(m.error.kind, m.error.message, diagnostics);
          if (err instanceof ScriptError) Object.assign(err, { screenshot: m.screenshot, dom: m.dom });
          reject(err);
        }
      });
      child.once('error', (err) => reject(new InfraError(`could not start the script process: ${err.message}`)));
      child.once('exit', (code, sig) => {
        if (host.warm && !heard && code === IDLE_EXIT) { reject(new InfraError('the browser kept ready for this scenario had ended')); return; }
        const memory = /heap out of memory/i.test(lastError);
        if (memory) reject(new ScriptError(`the script used more than ${config.scriptMemoryMb} MB of memory (SCRIPT_MEMORY_MB)`, partial()));
        // Killed from outside, most likely by the system running out of memory: worth another try.
        // bubblewrap passes the end of the process inside on as 128 + the signal.
        else if (sig === 'SIGKILL' || (sandboxed && code === 137)) reject(new InfraError('the script process was killed by the system', partial()));
        else if (sandboxed && /^bwrap: /m.test(lastError)) reject(new InfraError(`the sandbox could not be started: ${lastError.trim().slice(0, 500)}`, partial()));
        else reject(new ScriptError(sig ? `the script process crashed (${sig})` : `the script ended its own process (exit code ${code})`, partial()));
      });
      answer({ type: 'start', job, at: Date.now() });
    });
  } finally {
    clearTimeout(watchdog);
    passTurn?.();
    onUsage(resources?.stop() ?? null);
    if (onAbort) signal.removeEventListener('abort', onAbort);
    // A finished host exits by itself; anything else is killed. Browser profiles are in its folder, so they go with it.
    await host.dispose(signal.aborted ? 0 : 500);
    hosts?.release(job.network);
  }
}

/** Looks up references and stores results for one run item. The only code that writes captures. */
class CheckpointRecorder {
  count = 0;
  unstable = false;
  browserVersion: string | null = null;
  private pending = new Map<number, { checkpoint: Checkpoint; base: Baseline | null; comparison: ProjectSettingsT['comparison']; limits: OwnLimits | null; aside: Aside | null }>();
  private nextToken = 1;

  constructor(
    private readonly deps: Deps, private readonly item: RunItemRow, private readonly settings: ProjectSettingsT,
    private readonly scriptRevision: string, private readonly redact: (s: string) => string,
    private readonly git: { branch: string; baseCommits: string[] | null },
  ) {}

  async reference(rawKey: unknown): Promise<ReferenceAnswer> {
    const { db, store } = this.deps;
    if (typeof rawKey !== 'string' || !rawKey.trim() || rawKey.length > 200) throw new ScriptError('capture() needs a checkpoint name of 1 to 200 characters');
    // Rows have checkpoints of their own. Names of rows have no dots.
    const key = this.item.row_key ? `${this.item.row_key}.${rawKey}` : rawKey;
    // Created on first use, then reused by key.
    const definition = (await db.query<SettingsRow & { id: string }>(
      `INSERT INTO capture_definitions (scenario_id, key) VALUES ($1, $2)
       ON CONFLICT (scenario_id, key) DO UPDATE SET key = EXCLUDED.key RETURNING id, ${SETTINGS_COLUMNS}`,
      [this.item.scenario_id, key])).rows[0];
    const captureDefinitionId = definition.id;
    const { limits, aside } = ownSettings(definition);
    const comparison = comparisonFor(this.settings, limits);
    const checkpoint = { captureDefinitionId, viewport: this.item.viewport, browserKey: this.item.browser_key };
    const base = await resolveBaseline(db, checkpoint, this.git.branch, this.git.baseCommits);
    // A retired page that is captured again is in use again, so its next disappearance must be reported. Only on its own branch.
    await db.query(
      `UPDATE reference_heads SET retired_at = NULL, retired_by = NULL
        WHERE capture_definition_id = $1 AND viewport = $2 AND browser_key = $3 AND branch = $4 AND retired_at IS NOT NULL`,
      [captureDefinitionId, this.item.viewport, this.item.browser_key, this.git.branch]);
    const ignored = await areasOf(db, captureDefinitionId, this.item.viewport);
    const token = this.nextToken++;
    this.pending.set(token, { checkpoint, base, comparison, limits, aside });
    const image = base?.sha256 ? await store.read(base.sha256).catch((err: Error) => {
      // Never treated as "no reference yet": approving the new image would then replace one nobody has seen fail.
      throw new InfraError(`the reference image of "${key}" (r${base.revision}) cannot be used: ${err.message}. Restore it from a backup, or roll the reference back`);
    }) : null;
    return { token, comparison, image, ignoreRegions: ignored.map(({ x, y, width, height }) => ({ x, y, width, height })) };
  }

  async record(r: CheckpointResult): Promise<null> {
    const p = this.pending.get(r.token);
    if (!p) throw new ScriptError('unknown checkpoint');
    this.pending.delete(r.token);
    let cmp = r.comparison;
    let base = p.base;
    const { comparison } = p;
    let status: string;
    if (!r.report.stable) status = 'unstable';
    else if (!base?.sha256 || !cmp) status = 'missing_reference';
    else {
      const allowed = Math.floor((comparison.maxMismatchPct / 100) * cmp.current.width * cmp.current.height);
      // A size change is always reported, whatever the allowed difference.
      status = cmp.dimensionsMatch && cmp.mismatchPixels <= allowed ? 'passed' : 'visual_change';
    }
    const frame = asBuffer(r.frame);
    const currentSha = await this.keep(frame);
    const size = cmp?.current ?? pngSize(frame);
    if (this.git.branch === '' && this.settings.carryOverApprovals && (status === 'visual_change' || status === 'missing_reference')) {
      const carried = await withTx(this.deps.db, async (tx) => {
        // Only while this worker still holds the item, like the capture itself.
        const mine = await tx.query(`SELECT 1 FROM run_items WHERE id = $1 AND lease_id = $2 AND status = 'running' FOR SHARE`, [this.item.id, this.item.lease_id]);
        return mine.rowCount ? carryOver(tx, p.checkpoint, base, {
          sha256: currentSha, runId: this.item.run_id, scriptRevision: this.scriptRevision, browserVersion: this.browserVersion, environment: r.environment,
        }) : null;
      });
      if (carried) {
        base = carried;
        status = 'passed';
        // The comparison was with the previous reference; this capture is the new one.
        cmp = null;
      }
    }
    const snapshot = r.snapshot && mapStrings(r.snapshot, this.redact);
    const snapshotSha = snapshot && await this.keep(gzipSync(JSON.stringify(snapshot)), SNAPSHOT_MIME);
    const why = await this.explain(status, p.checkpoint.captureDefinitionId, base, cmp, snapshot);
    const unstable = status === 'unstable' && snapshot && r.later ? explainUnstable(snapshot, mapStrings(r.later, this.redact), r.report.changingRegions) : [];
    const advice = status !== 'unstable' ? undefined : adviseUnstable({
      pairs: r.report.pairs, elements: unstable, shifts: r.shifts.map((s) => ({ ...s, element: this.redact(s.element) })), fontsFailed: r.readiness.fontsFailed,
      clockFixed: this.settings.frozenTime !== undefined, randomFixed: this.settings.randomSeed !== undefined,
    });
    const diffSha = cmp && status === 'visual_change' ? await this.keep(asBuffer(cmp.diffPng)) : null;
    const exact = base?.source === 'carried-over' ? 0 : null;
    const written = await this.deps.db.query<{ id: string }>(
      `INSERT INTO captures (
         run_id, run_item_id, capture_definition_id, viewport, browser_key, status,
         reference_head_id, reference_revision, reference_sha256, current_sha256, diff_sha256,
         width, height, reference_width, reference_height, mismatch_pixels, mismatch_pct,
         raw_mismatch_pixels, regions, comparison, stability, duration_ms, mask_regions, browser_version, baseline, change_signature,
         snapshot_sha256, explanation, severity, component, aside, environment)
       SELECT i.run_id, i.id, $3, i.viewport, i.browser_key, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24,
              $25, $26, $27, $28, $29, $30
         FROM run_items i WHERE i.id = $1 AND i.lease_id = $2 AND i.status = 'running' RETURNING id`,
      [
        this.item.id, this.item.lease_id, p.checkpoint.captureDefinitionId, status,
        base?.headId ?? null, base?.revision ?? 0, cmp || base?.source === 'carried-over' ? base!.sha256 : null, currentSha, diffSha,
        size?.width ?? null, size?.height ?? null, cmp?.reference.width ?? null, cmp?.reference.height ?? null,
        cmp?.mismatchPixels ?? exact, cmp?.mismatchPct ?? exact, cmp?.rawMismatchPixels ?? exact,
        JSON.stringify(cmp?.regions ?? r.report.changingRegions),
        JSON.stringify({ ...comparison, ...cmp?.comparison, ...(p.limits ? { limits: { by: p.limits.by, reason: p.limits.reason } } : {}), ignoreRegions: r.ignoreRegions, maskSelectors: r.maskSelectors, mode: 'pixelmatch', alignment: cmp?.alignment ?? null }),
        JSON.stringify({
          stable: r.report.stable,
          attempts: r.report.attempts,
          policy: r.report.policy,
          reason: r.report.reason ? this.redact(r.report.reason) : null,
          deviceScaleFactor: DEVICE_SCALE_FACTOR,
          pairs: r.report.pairs.map((x) => ({ attempt: x.attempt, pair: x.pair, mismatchPct: x.mismatchPct, dimensionsMatch: x.dimensionsMatch })),
          changingRegions: r.report.changingRegions,
          elements: unstable,
          ...(advice ? { advice, shifts: r.shifts.slice(0, 10) } : {}),
          ...(r.readiness.fontsFailed.length ? { fontsFailed: r.readiness.fontsFailed } : {}),
          scriptRevision: this.scriptRevision,
        }),
        r.durationMs, JSON.stringify(r.maskRects), this.browserVersion, base?.source ?? null, status === 'visual_change' ? cmp?.signature ?? null : null,
        snapshotSha, why && JSON.stringify(why.explanation), why?.severity ?? null, why?.component ?? null, p.aside && JSON.stringify(p.aside), JSON.stringify(r.environment),
      ],
    );
    if (written.rowCount === 0) throw new InfraError('another worker took over this item');
    this.count++;
    if (status === 'unstable') {
      this.unstable = true;
      const e = r.report.evidence;
      const files: DiagnosticFile[] = [
        ...(e ? [
          { kind: 'frame_before' as const, name: `attempt ${e.attempt}, earlier frame`, bytes: asBuffer(e.before) },
          { kind: 'frame_after' as const, name: `attempt ${e.attempt}, later frame`, bytes: asBuffer(e.after) },
          { kind: 'frame_diff' as const, name: `attempt ${e.attempt}, difference`, bytes: asBuffer(e.diff) }] : []),
        ...(r.dom ? [{ kind: 'dom' as const, name: 'The page that did not settle', bytes: Buffer.from(this.redact(r.dom)) }] : []),
      ];
      await saveDiagnosticFiles(this.deps, this.item, files, this.settings.diagnostics.keepDays, written.rows[0].id)
        .catch((err: Error) => this.deps.log(`${this.item.id}: diagnostic files could not be kept: ${err.message}`));
    }
    return null;
  }

  /**
   * What differs in the page, for a reviewer. The reference's page is that of a capture of this checkpoint with the
   * identical image. Best effort: a capture is recorded with its result even when this fails.
   */
  private async explain(status: string, definitionId: string, base: Baseline | null, cmp: CheckpointResult['comparison'], current: PageSnapshot | null) {
    if (status !== 'visual_change' || !cmp || !base?.sha256 || !current) return null;
    try {
      const page = (await this.deps.db.query<{ sha: string }>(
        `SELECT snapshot_sha256 AS sha FROM captures WHERE capture_definition_id = $1 AND viewport = $2 AND current_sha256 = $3 AND snapshot_sha256 IS NOT NULL
          ORDER BY created_at DESC, id LIMIT 1`, [definitionId, this.item.viewport, base.sha256])).rows[0];
      if (!page) return null;
      const reference = JSON.parse(gunzipSync(await this.deps.store.read(page.sha)).toString('utf8')) as PageSnapshot;
      return explain(reference, current, { regions: cmp.regions, mismatchPct: cmp.mismatchPct, alignment: cmp.alignment, current: cmp.current, reference: cmp.reference });
    } catch (err) {
      this.deps.log(`${this.item.id}: the change could not be explained: ${(err as Error).message}`);
      return null;
    }
  }

  /** Keeps the screenshot of a failed script. Losing it must not hide the failure itself. */
  async keepFailure(png: Buffer): Promise<void> {
    try {
      await this.deps.db.query(`UPDATE run_items SET failure_sha256 = $3 WHERE id = $1 AND lease_id = $2 AND status = 'running'`,
        [this.item.id, this.item.lease_id, await this.keep(png)]);
    } catch (err) {
      this.deps.log(`${this.item.id}: the screenshot of the failure could not be kept: ${(err as Error).message}`);
    }
  }

  private keep(bytes: Buffer, mime = 'image/png'): Promise<string> {
    return keepArtifact(this.deps, bytes, mime);
  }
}

const asBuffer = (b: Uint8Array): Buffer => (Buffer.isBuffer(b) ? b : Buffer.from(b.buffer, b.byteOffset, b.byteLength));
