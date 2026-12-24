import { Component, type ReactNode } from 'react';
import { Button, EmptyState } from '../ui';

/** A part of the app that is loaded on demand could not be fetched: after an upgrade its file has another name. */
const isMissingChunk = (err: Error) => /dynamically imported module|importing a module script|preload CSS/i.test(err.message);

/** Shows what went wrong in place of a page that failed to render, instead of leaving the window blank. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const missing = isMissingChunk(error);
    return (
      <div role="alert" className="p-6">
        <EmptyState title={missing ? 'This page could not be loaded' : 'Something went wrong on this page'}
          action={<Button variant="primary" onClick={() => window.location.reload()}>Reload</Button>}>
          {missing ? 'The server may have been updated or restarted. Reload to get the current version.' : `Reload to try again. The error was: ${error.message}`}
        </EmptyState>
      </div>
    );
  }
}
