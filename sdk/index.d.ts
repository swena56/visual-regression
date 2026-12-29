import type { Page } from 'puppeteer';

export interface CaptureOptions {
  /** Selectors painted over before the screenshot (dynamic content). */
  mask?: string[];
  /** Selectors that must be visible before capturing. */
  waitFor?: string[];
  /** Selectors that must be gone or hidden before capturing, such as a spinner. */
  waitForHidden?: string[];
  /** A JavaScript expression that must be true in the page before capturing. */
  waitForExpression?: string;
  /** Capture the full scrollable page. */
  fullPage?: boolean;
  /** Capture a single element. */
  element?: string;
  /** Rectangles excluded from comparison, in pixels of the image: at pixel ratio 2, twice those of the page. */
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
    /** Waits for document, fonts, lazy images, then the project's conditions and these. */
    waitForReady(options?: { waitFor?: string[]; waitForHidden?: string[]; waitForExpression?: string; networkIdleMs?: number; timeoutMs?: number }): Promise<void>;
    /** Names what comes next, in the live log and in the diagnostics, where each step has a picture of the page. */
    step(name: string): Promise<void>;
    /** Masks elements for this and all later checkpoints in the run. Returns the number masked. */
    mask(selectors: string[]): Promise<number>;
    /** Signs in with a project auth profile. The password is resolved on the server and never shown to the script. */
    login(profileName: string): Promise<void>;
    /** Answers matching requests with a fixed response for the rest of the run. */
    mockResponse(mock: NetworkMock): Promise<void>;
  };
  /** Project environment variables, plus BASE_URL, ENVIRONMENT and VIEWPORT. */
  env: Record<string, string>;
  /** The values of the row this run is for, by column, when the scenario has a table. Asking for a column that is not there fails. */
  row: Record<string, string>;
  baseUrl: string;
  viewport: { name: string; width: number; height: number; colorScheme?: 'light' | 'dark'; locale?: string; pixelRatio?: number };
  log(message: string): void;
}

export interface ScenarioDefinition {
  name: string;
  tags?: string[];
  viewports?: string[];
  run(context: ScenarioContext): Promise<void>;
}

export function defineScenario(definition: ScenarioDefinition): ScenarioDefinition;
