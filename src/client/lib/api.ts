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

/** fetch, with a message people understand when there is no connection. A cancelled request keeps its own error. */
async function send(path: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(path, init);
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw err;
    throw new Error('the server cannot be reached; check your connection and try again');
  }
}

/** Sent when the server no longer accepts the sign-in, so the app can offer to sign in again. */
export const SIGNED_OUT_EVENT = 'vr:signed-out';

/** The answer as JSON, or null when it is something else, such as the error page of a proxy. */
function parse(text: string): { ok: boolean; data: any } {
  if (!text) return { ok: true, data: null };
  try { return { ok: true, data: JSON.parse(text) }; } catch { return { ok: false, data: null }; }
}

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const res = await send(path, {
    signal: opts.signal,
    method: opts.method ?? (opts.body === undefined ? 'GET' : 'POST'),
    headers: {
      Accept: 'application/json',
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      'X-Reviewer': reviewerName(),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  const { ok, data } = parse(text);
  // Signing in answers 401 to a wrong token, which says nothing about the session.
  if (res.status === 401 && path !== '/api/session') {
    window.dispatchEvent(new Event(SIGNED_OUT_EVENT));
    throw new ApiError(401, { message: 'Your sign-in has ended. Sign in again, in another tab if you have unsaved changes here, and retry' });
  }
  if (!res.ok) throw new ApiError(res.status, data ?? { message: `the server answered with an error (HTTP ${res.status})` });
  if (!ok) throw new ApiError(res.status, { message: 'the server sent an answer this app does not understand; reload the page' });
  return data as T;
}

export const artifactUrl = (sha: string | null | undefined) => (sha ? `/api/artifacts/${sha}` : null);
/** Scaled WebP copy for lists and thumbnails; the full image is fetched only when a capture is opened. */
export const thumbUrl = (sha: string | null | undefined, width = 192) => (sha ? `/api/artifacts/${sha}/thumb?w=${width}` : null);
