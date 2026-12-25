import type { TraceEvent } from './explanation.js';

/** What is known about a finished scenario run that can point to a cause. The stored diagnostics have these fields. */
export interface Evidence {
  id: string;
  failed: boolean;
  status: string;
  error: string | null;
  diagnostics?: {
    pageErrors?: string[]; failedRequests?: string[]; pageHttpErrors?: string[]; failedAt?: { step?: string }; events?: TraceEvent[];
  } | null;
}

export type CauseKind = 'http' | 'request' | 'exception' | 'error';
export interface FailureCause {
  /** The same for the same cause in another run, so it can be recognised again. */
  key: string;
  kind: CauseKind;
  /** The cause as it was first reported, for people. */
  text: string;
  /** The scenario runs that have it, and nothing that points at it more clearly. */
  items: string[];
}

/** Two messages that differ only in numbers, ids, addresses or measured times mean the same. */
export function normalize(text: string): string {
  return text.split('\n')[0]
    .replace(/https?:\/\/[^\s/"')]+/gi, '')
    .replace(/\?[^\s"')]*/g, '')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '#')
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{8,}\b/gi, '#')
    // Status codes tell a missing page from a broken server, so a number at the start or end of a request line stays.
    .replace(/\d+(?:\.\d+)?/g, (n, at: number, all: string) => (/^[1-5]\d\d$/.test(n) && (at === 0 || at + n.length === all.length) ? n : '#'))
    .replace(/\s+/g, ' ').trim().slice(0, 300);
}

/** The strongest first: a page the server refused explains a missing element, and not the other way round. */
const RANK: Record<CauseKind, number> = { http: 0, request: 1, exception: 2, error: 3 };

function clues(e: Evidence): { kind: CauseKind; text: string }[] {
  const d = e.diagnostics ?? {};
  return [
    ...(d.pageHttpErrors ?? []).map((text) => ({ kind: 'http' as const, text })),
    ...(d.failedRequests ?? []).filter((t) => !t.includes('net::ERR_ABORTED')).map((text) => ({ kind: 'request' as const, text })),
    ...(d.pageErrors ?? []).map((text) => ({ kind: 'exception' as const, text: text.split('\n')[0] })),
  ];
}

/**
 * Sorts the failures of one run by what they have in common. A clue counts as a cause only when several failures share it
 * and no scenario that worked has it too: a page that always logs an error is not why it fails today. Failures without
 * such a clue are grouped by their own message. Largest group first; every failure is in exactly one.
 */
export function groupFailures(all: Evidence[]): FailureCause[] {
  const failures = all.filter((e) => e.failed);
  const harmless = new Set(all.filter((e) => !e.failed && e.status === 'done').flatMap(clues).map((c) => `${c.kind}:${normalize(c.text)}`));
  const shared = new Map<string, FailureCause>();
  const own = new Map<string, FailureCause>();
  const add = (to: Map<string, FailureCause>, kind: CauseKind, text: string, id: string) => {
    const key = `${kind}:${normalize(text)}`;
    const c = to.get(key) ?? { key, kind, text: text.split('\n')[0].slice(0, 500), items: [] };
    if (!c.items.includes(id)) c.items.push(id);
    to.set(key, c);
  };
  for (const e of failures) {
    for (const c of clues(e)) if (!harmless.has(`${c.kind}:${normalize(c.text)}`)) add(shared, c.kind, c.text, e.id);
    add(own, 'error', e.error ?? e.status, e.id);
  }
  const out: FailureCause[] = [];
  const open = new Set(failures.map((e) => e.id));
  const candidates = [...shared.values(), ...own.values()];
  while (open.size) {
    let best: FailureCause | undefined;
    for (const c of candidates) {
      const items = c.items.filter((id) => open.has(id));
      // Alone, a clue is a guess; the scenario's own message is what is certain.
      if (!items.length || (c.kind !== 'error' && items.length < 2)) continue;
      if (!best || items.length > best.items.length || (items.length === best.items.length && RANK[c.kind] < RANK[best.kind])) best = { ...c, items };
    }
    if (!best) break;
    for (const id of best.items) open.delete(id);
    out.push(best);
  }
  return out;
}
