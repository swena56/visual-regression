import type { Step } from '../../shared/steps';
import type { AuthProfileView } from '../components/AuthProfiles';
import type { ScenarioRef } from '../studio/model';

export interface ProjectSummary { id: string; name: string; scenario_count: number; settings: Settings }
/** What is left out follows the project, or is the usual: light colours, one pixel per pixel. */
export interface ScreenSize { width: number; height: number; colorScheme?: 'light' | 'dark'; locale?: string; pixelRatio?: number }
export interface Settings {
  stepGroups?: Record<string, Step[]>;
  retentionDays?: number;
  defaultBranch: string; carryOverApprovals: boolean; replaceOutdatedRuns: boolean;
  environments: Record<string, { baseUrl: string; ignoreCertificateErrors?: boolean }>;
  viewports: Record<string, ScreenSize>;
  timezone: string; locale: string; frozenTime?: string; randomSeed?: number;
  comparison: { colorThreshold: number; maxMismatchPct: number; includeAntialiasing: boolean };
  stability: { frames: number; settleMs: number; maxAttempts: number; maxFramePairDiffPct: number };
  scriptTimeoutMs: number;
  seedCrypto: boolean; maxParallel?: number; previewHosts: string[];
  readiness: { waitFor: string[]; waitForHidden: string[]; waitForExpression?: string; networkIdleMs: number; timeoutMs: number };
  testData?: { path: string; method: 'POST' | 'PUT' | 'DELETE' | 'GET'; headers: Record<string, string> };
  network: { mode: 'open' | 'allowlist'; allowedHosts: string[] };
  diagnostics: { stepScreenshots: 'on-failure' | 'always' | 'off'; keepDays: number; redact: string[] };
  env: Record<string, string>;
  secretEnv?: Record<string, string>;
  authProfiles: Record<string, AuthProfileView>;
}
export interface ProjectDetail { id: string; name: string; settings: Settings; scenarios: ScenarioRef[]; archivedScenarios: ScenarioRef[]; archived_at: string | null }

/** What sets this screen apart, such as "dark · 2× · de-DE". Empty for an ordinary one. */
export const screenTraits = (v: Omit<ScreenSize, 'width' | 'height'>) => [v.colorScheme === 'dark' && 'dark', (v.pixelRatio ?? 1) !== 1 && `${v.pixelRatio}×`, v.locale].filter(Boolean).join(' · ');
