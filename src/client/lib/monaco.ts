// Only the core editor plus JavaScript (syntax and the TypeScript-based checking) are loaded. The full
// 'monaco-editor' entry also bundles CSS, HTML, JSON and ~80 tokenizers that scripts never use.
import 'monaco-editor/esm/vs/editor/edcore.main.js';
import 'monaco-editor/esm/vs/basic-languages/javascript/javascript.contribution.js';
import 'monaco-editor/esm/vs/language/typescript/monaco.contribution.js';
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api.js';
import editorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';
import tsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker';

(self as unknown as { MonacoEnvironment: unknown }).MonacoEnvironment = {
  getWorker(_id: string, label: string) {
    return label === 'typescript' || label === 'javascript' ? new tsWorker() : new editorWorker();
  },
};

import { getEnvNames } from './editorEnv';

let configured: Promise<void> | null = null;

/**
 * One-time Monaco setup: JavaScript/TypeScript checking, SDK and Puppeteer declarations for
 * autocomplete, and `env.` completion. Declarations come from the server so they match the SDK.
 */
export function configureMonaco(): Promise<void> {
  configured ??= (async () => {
    // The stock dark theme draws comments too faintly to read comfortably.
    monaco.editor.defineTheme('vr-dark', { base: 'vs-dark', inherit: true, rules: [{ token: 'comment', foreground: '7FB069' }], colors: {
      // The page's own dark colours (index.css), so that the editor does not stand out as a lighter block.
      'editor.background': '#111113', 'editorGutter.background': '#111113', 'editor.lineHighlightBorder': '#2b2b30', 'editorWidget.background': '#1f1f23',
    } });
    const lang = monaco.languages.typescript;
    const js = lang.javascriptDefaults;
    js.setCompilerOptions({
      target: lang.ScriptTarget.ESNext,
      module: lang.ModuleKind.ESNext,
      allowNonTsExtensions: true,
      allowJs: true,
      checkJs: true,
      lib: ['es2022', 'dom'],
    });
    js.setDiagnosticsOptions({ noSemanticValidation: false, noSyntaxValidation: false });

    const res = await fetch('/api/editor/types');
    if (res.ok) {
      const types = (await res.json()) as { sdk: string; puppeteer: string };
      js.addExtraLib(`declare module 'puppeteer' {\n${types.puppeteer}\n}`, 'file:///types/puppeteer.d.ts');
      // Wildcard: scripts import the SDK by a relative path that depends on where they live.
      js.addExtraLib(`declare module '*sdk/index.js' {\n${types.sdk}\n}`, 'file:///types/sdk.d.ts');
      js.addExtraLib(`declare module '@visual-regression/sdk' {\n${types.sdk}\n}`, 'file:///types/sdk-package.d.ts');
    }

    monaco.languages.registerCompletionItemProvider('javascript', {
      triggerCharacters: ['.'],
      provideCompletionItems(model, position) {
        const before = model.getValueInRange({
          startLineNumber: position.lineNumber, startColumn: 1,
          endLineNumber: position.lineNumber, endColumn: position.column,
        });
        if (!/\benv\.$/.test(before)) return { suggestions: [] };
        const word = model.getWordUntilPosition(position);
        const range = { startLineNumber: position.lineNumber, endLineNumber: position.lineNumber, startColumn: word.startColumn, endColumn: word.endColumn };
        return {
          suggestions: getEnvNames().map((n) => ({
            label: n, kind: monaco.languages.CompletionItemKind.Variable, insertText: n, range,
            detail: 'project environment variable',
          })),
        };
      },
    });
  })();
  return configured;
}

export { monaco };
