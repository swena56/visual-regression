import { z } from 'zod';
import { StepSchema } from '../../shared/steps.js';

export const ViewportSchema = z.object({
  width: z.number().int().min(160).max(7680),
  height: z.number().int().min(160).max(4320),
});

/** Reusable sign-in profile. The password is stored only as ciphertext (see security/secrets.ts). */
export const AuthProfileSchema = z.object({
  loginUrl: z.string().min(1).max(2000),
  usernameSelector: z.string().min(1).max(500),
  passwordSelector: z.string().min(1).max(500),
  submitSelector: z.string().min(1).max(500).optional(),
  successSelector: z.string().min(1).max(500).optional(),
  username: z.string().min(1).max(200),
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
  environments: z.record(z.string().min(1), z.object({ baseUrl: z.string().url() })).default({}),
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
    .default({}),
  stability: z
    .object({
      frames: z.number().int().min(2).max(10).default(3),
      settleMs: z.number().int().min(0).max(5000).default(150),
      maxAttempts: z.number().int().min(1).max(10).default(3),
      maxFramePairDiffPct: z.number().min(0).max(100).default(0),
      colorThreshold: z.number().min(0).max(1).default(0.1),
    })
    .default({}),
  timezone: z.string().min(1).default('UTC'),
  locale: z.string().min(2).default('en-US'),
  frozenTime: z.string().datetime().optional(),
  randomSeed: z.number().int().optional(),
  scriptTimeoutMs: z.number().int().min(1000).max(900_000).default(120_000),
  env: z.record(z.string(), z.string()).default({}),
  authProfiles: z.record(z.string().min(1).max(80), AuthProfileSchema).default({}),
  /** Reusable step sequences that can be inserted into any scenario of the project. */
  stepGroups: z.record(z.string().min(1).max(80), z.array(StepSchema).max(100)).default({}),
  /** Finished runs older than this are eligible for retention cleanup. Unset keeps everything. */
  retentionDays: z.number().int().min(1).max(3650).optional(),
}).passthrough();

export type ProjectSettingsT = z.infer<typeof ProjectSettings>;

export function withDefaults(raw: unknown): ProjectSettingsT {
  return ProjectSettings.parse(raw ?? {});
}
