// Subset of Puppeteer's Page API used by scenario scripts. Used for editor autocomplete only.
export interface Locator<T> {
  click(): Promise<void>;
  fill(value: string): Promise<void>;
  hover(): Promise<void>;
  wait(): Promise<T>;
}

export interface Keyboard {
  press(key: string): Promise<void>;
  type(text: string, options?: { delay?: number }): Promise<void>;
  down(key: string): Promise<void>;
  up(key: string): Promise<void>;
}

export interface Page {
  goto(url: string, options?: { waitUntil?: 'load' | 'domcontentloaded' | 'networkidle0' | 'networkidle2'; timeout?: number }): Promise<unknown>;
  url(): string;
  title(): Promise<string>;
  content(): Promise<string>;
  locator(selector: string): Locator<unknown>;
  click(selector: string, options?: { delay?: number }): Promise<void>;
  type(selector: string, text: string, options?: { delay?: number }): Promise<void>;
  select(selector: string, ...values: string[]): Promise<string[]>;
  hover(selector: string): Promise<void>;
  focus(selector: string): Promise<void>;
  waitForSelector(selector: string, options?: { visible?: boolean; hidden?: boolean; timeout?: number }): Promise<unknown>;
  waitForFunction(pageFunction: string | (() => unknown), options?: { timeout?: number; polling?: number | 'raf' }): Promise<unknown>;
  waitForNavigation(options?: { waitUntil?: 'load' | 'domcontentloaded' | 'networkidle0'; timeout?: number }): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  $(selector: string): Promise<unknown | null>;
  $$(selector: string): Promise<unknown[]>;
  $eval<R>(selector: string, pageFunction: (el: any, ...args: any[]) => R | Promise<R>, ...args: any[]): Promise<R>;
  $$eval<R>(selector: string, pageFunction: (els: any[], ...args: any[]) => R | Promise<R>, ...args: any[]): Promise<R>;
  evaluate<R>(pageFunction: ((...args: any[]) => R | Promise<R>) | string, ...args: any[]): Promise<R>;
  screenshot(options?: { path?: string; fullPage?: boolean; type?: 'png' | 'jpeg' }): Promise<Uint8Array>;
  setViewport(viewport: { width: number; height: number; deviceScaleFactor?: number }): Promise<void>;
  setRequestInterception(value: boolean): Promise<void>;
  setExtraHTTPHeaders(headers: Record<string, string>): Promise<void>;
  setCookie(...cookies: { name: string; value: string; url?: string; domain?: string; path?: string }[]): Promise<void>;
  cookies(...urls: string[]): Promise<{ name: string; value: string }[]>;
  reload(options?: { waitUntil?: string }): Promise<unknown>;
  on(event: 'console' | 'pageerror' | 'request' | 'requestfailed' | 'response', handler: (arg: any) => void): Page;
  keyboard: Keyboard;
}
