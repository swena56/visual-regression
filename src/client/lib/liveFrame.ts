import { useCallback, useEffect, useRef, useState } from 'react';
import { reviewerName } from './api';

/**
 * Polls the session's live frame without flicker. Each frame is downloaded and decoded off screen and
 * only then swapped into the visible image, so the picture never blanks or collapses between frames.
 * One request is in flight at a time; a few failed frames in a row (not just one) mean the view is lost.
 */
export function useLiveFrame(sessionId: string | null, intervalMs = 400) {
  const [src, setSrc] = useState<string | null>(null);
  const [lost, setLost] = useState(false);
  const kickRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    if (!sessionId) return;
    let stopped = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    let shown: string | null = null;
    let retired: string | null = null;
    setLost(false);
    setSrc(null);

    const schedule = (ms: number) => { clearTimeout(timer); timer = setTimeout(poll, ms); };
    async function poll() {
      if (stopped || inFlight) return;
      inFlight = true;
      try {
        const res = await fetch(`/api/recorder/sessions/${sessionId}/frame`, { cache: 'no-store', headers: { 'X-Reviewer': reviewerName() } });
        if (res.status === 404) failures = Infinity;
        if (!res.ok) throw new Error(`frame HTTP ${res.status}`);
        const url = URL.createObjectURL(await res.blob());
        const img = new Image();
        img.src = url;
        await img.decode().catch(() => undefined);
        if (stopped) { URL.revokeObjectURL(url); return; }
        // The frame before the one on screen is no longer referenced by any <img>; free it.
        if (retired) URL.revokeObjectURL(retired);
        retired = shown;
        shown = url;
        setSrc(url);
        failures = 0;
      } catch {
        failures++;
        if (failures >= 5) { setLost(true); return; }
      } finally {
        inFlight = false;
      }
      if (!stopped) schedule(intervalMs);
    }
    kickRef.current = () => { if (!inFlight) schedule(0); };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
      kickRef.current = () => undefined;
      for (const u of [shown, retired]) if (u) URL.revokeObjectURL(u);
    };
  }, [sessionId, intervalMs]);

  /** Fetches a frame now (after an action) instead of waiting for the next poll. */
  const refreshNow = useCallback(() => kickRef.current(), []);
  return { src, lost, refreshNow };
}
