import { z } from 'zod';
import { withTx, type Db, type Tx } from '../db/index.js';
import { StepSchema } from '../../shared/steps.js';
import { ValidationError } from '../services/references.js';

const pattern = z.string().min(1).max(300).refine((p) => { try { new RegExp(p); return true; } catch { return false; } }, 'is not a valid regular expression');
/** A host name, optionally with a leading "*.", or an address. Nothing else: these become switches of the browser. */
export const HostPattern = z.string().trim().toLowerCase().max(253).regex(/^(\*\.)?[a-z0-9]([a-z0-9.-]*[a-z0-9])?$|^\[[0-9a-f:.]+\]$/, 'use a host name such as cdn.example.com or *.example.com');

const isLocale = (tag: string) => { try { return Intl.getCanonicalLocales(tag).length === 1; } catch { return false; } };

/** A screen size, and what belongs to that screen: "desktop dark" is a size of its own, with its own references. */
export const ViewportSchema = z.object({
  width: z.number().int().min(160).max(7680),
  height: z.number().int().min(160).max(4320),
  /** The look the page is asked for (prefers-color-scheme). Light when left out. */
  colorScheme: z.enum(['light', 'dark']).optional(),
  /** Language and formats, in place of the project's. */
  locale: z.string().trim().max(40).refine(isLocale, 'use a language tag such as de-DE').optional(),
  /** Pixels of the image per pixel of the page, such as 2 for a high-density screen. */
  pixelRatio: z.number().min(1).max(3).optional(),
}).refine((v) => v.width * (v.pixelRatio ?? 1) <= 7680 && v.height * (v.pixelRatio ?? 1) <= 4320,
  { path: ['pixelRatio'], message: 'width and height times the pixel ratio must stay within 7680×4320' });

/**
 * Reusable sign-in profile.
 * - `form` (default): fills a login form. `passwordCipher` holds the encrypted password.
 * - `cookies`: restores a signed-in session from a pasted cURL command. `passwordCipher` holds the
 *   encrypted cookie list; only the cookie names and the URL are stored in the clear.
 */
export const AuthProfileSchema = z.object({
  kind: z.enum(['form', 'cookies']).default('form'),
  loginUrl: z.string().min(1).max(2000).default('/login'),
  usernameSelector: z.string().max(500).default(''),
  passwordSelector: z.string().max(500).default(''),
  submitSelector: z.string().min(1).max(500).optional(),
  successSelector: z.string().min(1).max(500).optional(),
  /** Visible only to people who are not signed in. Checked before every capture. Form profiles without one use their two fields. */
  signedOutSelector: z.string().min(1).max(500).optional(),
  username: z.string().max(200).default(''),
  /** cookies kind: the URL the cURL command requested; cookies are set for its host. */
  cookieUrl: z.string().max(4000).optional(),
  cookieNames: z.array(z.string().max(500)).max(300).optional(),
  passwordCipher: z.string().min(1),
});
export type AuthProfile = z.infer<typeof AuthProfileSchema>;

export const DEFAULT_VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 834, height: 1112 },
  mobile: { width: 390, height: 844 },
};

/**
 * Project-level settings. Scenario- and capture-level options override these at the call site.
 * Stored as JSON on projects.settings and validated on every read and write.
 */
export const ProjectSettings = z.object({
  environments: z.record(z.string().min(1), z.object({
    baseUrl: z.string().url(),
    /** Open the site although nobody vouches for its certificate, such as a self-signed one. Holds for everything the browser loads. */
    ignoreCertificateErrors: z.boolean().optional(),
  })).default({}),
  viewports: z.record(z.string().min(1), ViewportSchema).default(DEFAULT_VIEWPORTS),
  comparison: z
    .object({
      colorThreshold: z.number().min(0).max(1).default(0.1),
      includeAntialiasing: z.boolean().default(false),
      /** Allowed changed-pixel share before a capture counts as a visual change. Default: any change. */
      maxMismatchPct: z.number().min(0).max(100).default(0),
      diffColor: z.tuple([z.number().int().min(0).max(255), z.number().int().min(0).max(255), z.number().int().min(0).max(255)])
        .default([255, 0, 0]),
    })
    .prefault({}),
  stability: z
    .object({
      frames: z.number().int().min(2).max(10).default(3),
      settleMs: z.number().int().min(0).max(5000).default(150),
      maxAttempts: z.number().int().min(1).max(10).default(3),
      maxFramePairDiffPct: z.number().min(0).max(100).default(0),
      colorThreshold: z.number().min(0).max(1).default(0.1),
    })
    .prefault({}),
  timezone: z.string().min(1).default('UTC'),
  locale: z.string().min(2).default('en-US'),
  frozenTime: z.string().datetime().optional(),
  randomSeed: z.number().int().optional(),
  /** Also derive crypto.randomUUID() and getRandomValues() from the seed. Off: some applications rely on real ones to talk to their server. */
  seedCrypto: z.boolean().default(false),
  /** When the application is ready for a screenshot. Applies to every checkpoint, on top of what a script asks for. */
  readiness: z.object({
    waitFor: z.array(z.string().min(1).max(500)).max(20).default([]),
    waitForHidden: z.array(z.string().min(1).max(500)).max(20).default([]),
    waitForExpression: z.string().trim().min(1).max(1000).optional(),
    networkIdleMs: z.number().int().min(0).max(10_000).default(0),
    timeoutMs: z.number().int().min(500).max(120_000).default(15_000),
  }).prefault({}),
  /** A request sent before every scenario, to put the application's data into a known state. Header values may use ${NAME} of a variable. */
  testData: z.object({
    path: z.string().trim().min(1).max(2000),
    method: z.enum(['POST', 'PUT', 'DELETE', 'GET']).default('POST'),
    headers: z.record(z.string().regex(/^[A-Za-z0-9-]+$/), z.string().max(2000)).default({}),
  }).optional(),
  /** Which hosts the browser may reach. The environment's own host always is. */
  network: z.object({ mode: z.enum(['open', 'allowlist']).default('open'), allowedHosts: z.array(HostPattern).max(100).default([]) }).prefault({}),
  /** Hosts a run may use instead of its environment's address. They receive the sign-in details and secret variables. */
  previewHosts: z.array(HostPattern).max(50).default([]),
  /** Scenario runs of this project at the same time, over all workers. Unset: as many as the workers take. */
  maxParallel: z.number().int().min(1).max(100).optional(),
  /** What is recorded about a scenario that fails or does not settle, and for how long. */
  diagnostics: z.object({
    stepScreenshots: z.enum(['on-failure', 'always', 'off']).default('on-failure'),
    keepDays: z.number().int().min(1).max(365).default(14),
    /** Regular expressions for text to take out of everything recorded, on top of known secrets and anything that looks like a credential. */
    redact: z.array(pattern).max(20).default([]),
  }).prefault({}),
  scriptTimeoutMs: z.number().int().min(1000).max(900_000).default(120_000),
  env: z.record(z.string(), z.string()).default({}),
  /** Secret variables, encrypted. Scripts see them next to `env`; the API only ever returns their names. */
  secretEnv: z.record(z.string(), z.string()).default({}),
  authProfiles: z.record(z.string().min(1).max(80), AuthProfileSchema).default({}),
  /** Reusable step sequences that can be inserted into any scenario of the project. */
  stepGroups: z.record(z.string().min(1).max(80), z.array(StepSchema).max(100)).default({}),
  /** Finished runs older than this are eligible for retention cleanup. Unset keeps everything. */
  retentionDays: z.number().int().min(1).max(3650).optional(),
  /** Runs of this branch, and runs without a branch, use the project's main references. Other branches get their own. */
  defaultBranch: z.string().trim().min(1).max(250).default('main'),
  /** After a merge, accept images on the default branch that are identical to ones approved on another branch. */
  carryOverApprovals: z.boolean().default(false),
  /** A run for a newer commit of a side branch cancels unfinished runs of the same selection for older ones. */
  replaceOutdatedRuns: z.boolean().default(true),
}).passthrough();

export type ProjectSettingsT = z.infer<typeof ProjectSettings>;

export function withDefaults(raw: unknown): ProjectSettingsT {
  return ProjectSettings.parse(raw ?? {});
}

/**
 * Settings about to be saved: checks each environment address and drops trailing slashes (steps add their own).
 * Kept apart from the schema on purpose. The schema also runs on every read, so a stricter rule there would lock
 * people out of projects saved before the rule existed.
 */
export function parseNewSettings(raw: unknown): ProjectSettingsT {
  checkRegion(raw as { timezone?: unknown; locale?: unknown } | null | undefined);
  const environments = (raw as { environments?: unknown } | null | undefined)?.environments;
  if (!environments || typeof environments !== 'object') return withDefaults(raw);
  const checked = Object.fromEntries(Object.entries(environments).map(([name, env]) => {
    const address = String((env as { baseUrl?: unknown } | null)?.baseUrl ?? '').trim();
    if (!/^https?:\/\//i.test(address) || !URL.canParse(address)) {
      throw new ValidationError(`environment "${name}" needs a full web address that starts with http:// or https://, `
        + `such as http://localhost:3000${address ? ` (got "${address}")` : ''}`);
    }
    return [name, { ...(env as object), baseUrl: address.replace(/\/+$/, '') }];
  }));
  return withDefaults({ ...(raw as object), environments: checked });
}

/** A misspelled time zone or locale would otherwise only show up as a failed run. */
function checkRegion(s: { timezone?: unknown; locale?: unknown } | null | undefined): void {
  const valid = (make: () => unknown) => { try { make(); return true; } catch { return false; } };
  if (typeof s?.timezone === 'string' && !valid(() => new Intl.DateTimeFormat('en-US', { timeZone: s.timezone as string }))) {
    throw new ValidationError(`"${s.timezone}" is not a time zone; use a name such as UTC or Europe/Berlin`);
  }
  if (typeof s?.locale === 'string' && !valid(() => Intl.getCanonicalLocales(s.locale as string))) {
    throw new ValidationError(`"${s.locale}" is not a locale; use a code such as en-US or de-DE`);
  }
}

/** Parts of the settings that have their own routes. A settings form never sends them, so they are carried over. */
export const MANAGED_SETTINGS = ['authProfiles', 'stepGroups', 'secretEnv'] as const;

/**
 * Changes a project's settings with the project row locked, so two people saving at once cannot undo each other.
 * `change` gets the stored settings and returns the new ones. Returns null when the project does not exist.
 */
export async function updateSettings(
  db: Db, projectId: string, change: (current: ProjectSettingsT) => ProjectSettingsT, then?: (tx: Tx) => Promise<void>,
): Promise<ProjectSettingsT | null> {
  return withTx(db, async (tx) => {
    const row = (await tx.query<{ settings: unknown }>('SELECT settings FROM projects WHERE id = $1 FOR UPDATE', [projectId])).rows[0];
    if (!row) return null;
    const next = change(withDefaults(row.settings));
    await tx.query('UPDATE projects SET settings = $2, updated_at = now() WHERE id = $1', [projectId, JSON.stringify(next)]);
    await then?.(tx);
    return next;
  });
}

/**
 * Settings as returned to clients: credentials are reported as set, never as ciphertext. Viewers see the names of
 * environment variables but not their values, which may have been used for secrets.
 */
export function publicSettings(settings: ProjectSettingsT, role: string) {
  return {
    ...settings,
    env: role === 'viewer' ? Object.fromEntries(Object.keys(settings.env).map((k) => [k, ''])) : settings.env,
    secretEnv: Object.fromEntries(Object.keys(settings.secretEnv).map((k) => [k, ''])),
    authProfiles: Object.fromEntries(Object.entries(settings.authProfiles).map(([name, { passwordCipher: _c, ...rest }]) => [name, { ...rest, passwordSet: true }])),
  };
}
