import type { Page } from 'puppeteer';

export interface CaptureOptions {
  /** Selectors painted over before the screenshot (dynamic content). */
  mask?: string[];
  /** Selectors that must be visible before capturing. */
  waitFor?: string[];
  /** Capture the full scrollable page. */
  fullPage?: boolean;
  /** Capture a single element. */
  element?: string;
  /** Image rectangles excluded from comparison. */
  ignoreRegions?: { x: number; y: number; width: number; height: number }[];
  timeoutMs?: number;
}

export interface NetworkMock {
  /** Matches any request whose URL contains this text. */
  urlIncludes: string;
  status?: number;
  contentType?: string;
  body?: string;
}

export interface ScenarioContext {
  page: Page;
  /** Records a named screenshot checkpoint. Stability checks run before the image is accepted. */
  capture(key: string, options?: CaptureOptions): Promise<void>;
  actions: {
    /** Waits for document, fonts, lazy images, then the given selectors. */
    waitForReady(options?: { waitFor?: string[]; timeoutMs?: number }): Promise<void>;
    /** Masks elements for this and all later checkpoints in the run. Returns the number masked. */
    mask(selectors: string[]): Promise<number>;
    /** Signs in with a project auth profile. The password is resolved on the server and never shown to the script. */
    login(profileName: string): Promise<void>;
    /** Answers matching requests with a fixed response for the rest of the run. */
    mockResponse(mock: NetworkMock): Promise<void>;
  };
  /** Project environment variables, plus BASE_URL, ENVIRONMENT and VIEWPORT. */
  env: Record<string, string>;
  baseUrl: string;
  viewport: { name: string; width: number; height: number };
  log(message: string): void;
}

export interface ScenarioDefinition {
  name: string;
  tags?: string[];
  viewports?: string[];
  run(context: ScenarioContext): Promise<void>;
}

export function defineScenario(definition: ScenarioDefinition): ScenarioDefinition;
