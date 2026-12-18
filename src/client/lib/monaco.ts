import * as monaco from 'monaco-editor';
import editorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';
import tsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker';

(self as unknown as { MonacoEnvironment: unknown }).MonacoEnvironment = {
  getWorker(_id: string, label: string) {
    return label === 'typescript' || label === 'javascript' ? new tsWorker() : new editorWorker();
  },
};

let envNames: string[] = [];
/** Project environment variable names offered after `env.` in scripts. */
export function setEnvNames(names: string[]) {
  envNames = names;
}

let configured: Promise<void> | null = null;

/**
 * One-time Monaco setup: JavaScript/TypeScript checking, SDK and Puppeteer declarations for
 * autocomplete, and `env.` completion. Declarations come from the server so they match the SDK.
 */
export function configureMonaco(): Promise<void> {
  configured ??= (async () => {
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
          suggestions: envNames.map((n) => ({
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
