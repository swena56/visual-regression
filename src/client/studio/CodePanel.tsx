import { lazy, Suspense, type ComponentProps } from 'react';

// Monaco is about 3 MB: load it only when a code view is opened, so the visual builder opens quickly.
const LazyCodeEditor = lazy(() => import('../components/CodeEditor').then((m) => ({ default: m.CodeEditor })));

/** The code editor, or plain text on a phone: Monaco does not support touch keyboards. */
export function CodePanel({ plain, ...props }: ComponentProps<typeof LazyCodeEditor> & { plain: boolean }) {
  if (plain) return <pre tabIndex={0} aria-label="Code" className="mono h-full overflow-auto p-3 text-sm">{props.value}</pre>;
  return <Suspense fallback={<p role="status" className="p-4 text-sm text-muted">Loading the editor…</p>}><LazyCodeEditor {...props} /></Suspense>;
}
