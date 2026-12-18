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

export interface ScenarioContext {
  page: Page;
  capture(key: string, options?: CaptureOptions): Promise<void>;
  actions: {
    waitForReady(options?: { waitFor?: string[]; timeoutMs?: number }): Promise<void>;
    mask(selectors: string[]): Promise<number>;
  };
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
