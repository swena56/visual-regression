export class ApiError extends Error {
  constructor(public readonly status: number, public readonly body: any) {
    super(body?.message ?? body?.error ?? `HTTP ${status}`);
  }
  /** Conflict payload from the server (stale reviews, promotion problems). */
  get details(): any {
    return this.body?.details;
  }
}

export function reviewerName(): string {
  return localStorage.getItem('vr.reviewer') || 'local-reviewer';
}

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(path, {
    method: opts.method ?? (opts.body === undefined ? 'GET' : 'POST'),
    headers: {
      Accept: 'application/json',
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      'X-Reviewer': reviewerName(),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new ApiError(res.status, data);
  return data as T;
}

export const artifactUrl = (sha: string | null | undefined) => (sha ? `/api/artifacts/${sha}` : null);
