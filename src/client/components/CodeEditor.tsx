import { useEffect, useRef } from 'react';
import { configureMonaco, monaco } from '../lib/monaco';

interface Props {
  value: string;
  onChange?: (value: string) => void;
  onSave?: () => void;
  readOnly?: boolean;
  className?: string;
}

const isDark = () => document.documentElement.classList.contains('dark');

/** Monaco editor bound to a string value. Ctrl+S calls onSave; Ctrl+H (built-in) finds and replaces. */
export function CodeEditor({ value, onChange, onSave, readOnly = false, className = 'h-full w-full' }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const syncing = useRef(false);
  const latest = useRef({ onChange, onSave });
  latest.current = { onChange, onSave };

  useEffect(() => {
    let cancelled = false;
    let themeObserver: MutationObserver | undefined;
    configureMonaco().then(() => {
      if (cancelled || !host.current) return;
      const ed = monaco.editor.create(host.current, {
        value,
        language: 'javascript',
        readOnly,
        theme: isDark() ? 'vr-dark' : 'vs',
        automaticLayout: true,
        minimap: { enabled: false },
        fontSize: 13,
        tabSize: 2,
        wordWrap: 'on',
        scrollBeyondLastLine: false,
        renderWhitespace: 'selection',
      });
      ed.onDidChangeModelContent(() => {
        if (!syncing.current) latest.current.onChange?.(ed.getValue());
      });
      ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => latest.current.onSave?.());
      editor.current = ed;
      themeObserver = new MutationObserver(() => monaco.editor.setTheme(isDark() ? 'vr-dark' : 'vs'));
      themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    }).catch((e) => console.error('the code editor failed to load', e));
    return () => {
      cancelled = true;
      themeObserver?.disconnect();
      editor.current?.dispose();
      editor.current = null;
    };
    // The editor is created once; value and readOnly are synchronized below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const ed = editor.current;
    if (ed && ed.getValue() !== value) {
      syncing.current = true;
      ed.setValue(value);
      syncing.current = false;
    }
  }, [value]);

  useEffect(() => { editor.current?.updateOptions({ readOnly }); }, [readOnly]);

  return <div ref={host} className={className} />;
}
